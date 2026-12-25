import crypto from "node:crypto";
import { ToolError } from "./tool-error.js";

const DEFAULT_TOKENS = {
  assets: "dev-asset-token",
  scada: "dev-scada-token",
  algorithms: "dev-algorithm-token",
  workorders: "dev-workorder-token",
};

export function defaultUpstreamConfig(env = process.env) {
  const root = `http://127.0.0.1:${Number(env.UPSTREAM_PORT) || 4327}`;
  return {
    baseUrls: {
      assets: env.ASSET_API_BASE_URL || `${root}/api/v1/assets`,
      scada: env.SCADA_API_BASE_URL || `${root}/api/v1/scada`,
      algorithms: env.ALGORITHM_API_BASE_URL || `${root}/api/v1/algorithms`,
      workorders: env.WORKORDER_API_BASE_URL || `${root}/api/v1/workorders`,
    },
    tokens: {
      assets: env.ASSET_API_TOKEN || DEFAULT_TOKENS.assets,
      scada: env.SCADA_API_TOKEN || DEFAULT_TOKENS.scada,
      algorithms: env.ALGORITHM_API_TOKEN || DEFAULT_TOKENS.algorithms,
      workorders: env.WORKORDER_API_TOKEN || DEFAULT_TOKENS.workorders,
    },
    timeoutMs: Math.max(100, Number(env.UPSTREAM_TIMEOUT_MS) || 2500),
    resilience: {
      failureThreshold: Math.max(1, Number(env.UPSTREAM_FAILURE_THRESHOLD) || 5),
      resetTimeoutMs: Math.max(100, Number(env.UPSTREAM_CIRCUIT_RESET_MS) || 30_000),
      maxRetries: Math.max(0, Math.min(5, Number(env.UPSTREAM_MAX_RETRIES) || 0)),
      retryBaseMs: Math.max(1, Number(env.UPSTREAM_RETRY_BASE_MS) || 200),
    },
  };
}

export function createUpstreamClient(options = {}) {
  // Read resilience defaults from an env object when a caller passes one so
  // tests never depend on the ambient process environment.
  const defaults = defaultUpstreamConfig(options.env);
  const resilienceInput = { ...defaults.resilience, ...(options.resilience || {}) };
  const resilience = {
    failureThreshold: Math.max(1, Number(resilienceInput.failureThreshold) || 5),
    resetTimeoutMs: Math.max(100, Number(resilienceInput.resetTimeoutMs) || 30_000),
    maxRetries: Math.max(0, Math.min(5, Number(resilienceInput.maxRetries) || 0)),
    retryBaseMs: Math.max(1, Number(resilienceInput.retryBaseMs) || 200),
  };
  const config = {
    baseUrls: { ...defaults.baseUrls, ...(options.baseUrls || {}) },
    tokens: { ...defaults.tokens, ...(options.tokens || {}) },
    timeoutMs: Math.max(100, Number(options.timeoutMs) || defaults.timeoutMs),
    resilience,
  };
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now || (() => Date.now());
  const circuits = new Map();

  const circuitFor = (service) => {
    if (!circuits.has(service)) {
      circuits.set(service, {
        state: "closed",
        failures: 0,
        opened_at: null,
        next_attempt_at: null,
        last_error_code: null,
        last_error_at: null,
      });
    }
    return circuits.get(service);
  };

  const assertCircuitAllows = (service) => {
    const circuit = circuitFor(service);
    if (circuit.state !== "open") return;
    if (now() < Date.parse(circuit.next_attempt_at)) {
      throw new ToolError(
        "UPSTREAM_CIRCUIT_OPEN",
        `${service} 上游熔断中，暂不发起请求，请稍后重试。`,
        503,
      );
    }
    // Allow one probe request through; a failure re-opens the circuit.
    circuit.state = "half_open";
  };

  const recordSuccess = (service) => {
    const circuit = circuitFor(service);
    circuit.state = "closed";
    circuit.failures = 0;
    circuit.opened_at = null;
    circuit.next_attempt_at = null;
  };

  const recordFailure = (service, error) => {
    const circuit = circuitFor(service);
    const timestamp = now();
    circuit.failures += 1;
    circuit.last_error_code = error?.code || "UPSTREAM_ERROR";
    circuit.last_error_at = new Date(timestamp).toISOString();
    if (circuit.state === "half_open" || circuit.failures >= resilience.failureThreshold) {
      circuit.state = "open";
      circuit.opened_at = new Date(timestamp).toISOString();
      circuit.next_attempt_at = new Date(timestamp + resilience.resetTimeoutMs).toISOString();
    }
  };

  const performRequest = async (
    service,
    path,
    { method = "GET", query, body, requestId, idempotencyKey, rowVersion } = {},
  ) => {
    const url = new URL(`${config.baseUrls[service].replace(/\/$/, "")}${path}`);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
    const headers = {
      authorization: `Bearer ${config.tokens[service]}`,
      "x-request-id": requestId || crypto.randomUUID(),
      accept: "application/json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    if (rowVersion != null) headers["if-match"] = `"${rowVersion}"`;

    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        const timeoutError = new ToolError(
          "UPSTREAM_TIMEOUT",
          `${service} 上游接口超过 ${config.timeoutMs} ms 未响应。`,
          504,
        );
        timeoutError.retryable = true;
        timeoutError.circuitFailure = true;
        throw timeoutError;
      }
      const networkError = new ToolError(
        "UPSTREAM_UNAVAILABLE",
        `${service} 上游接口不可达：${error?.message || "网络错误"}。`,
        502,
      );
      networkError.retryable = true;
      networkError.circuitFailure = true;
      throw networkError;
    }

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      const invalidJson = new ToolError(
        "UPSTREAM_INVALID_RESPONSE",
        `${service} 上游接口返回了非 JSON 响应。`,
        502,
      );
      invalidJson.circuitFailure = true;
      throw invalidJson;
    }

    if (!response.ok) {
      const code = payload?.error?.code || "UPSTREAM_HTTP_ERROR";
      const message =
        payload?.error?.message || `${service} 上游接口返回 HTTP ${response.status}。`;
      const mappedStatus =
        code === "TARGET_VERSION_CHANGED" ||
        code === "INVALID_STATUS_TRANSITION" ||
        code === "IDEMPOTENCY_KEY_REUSED"
          ? 409
          : response.status === 404
            ? 404
            : response.status === 400
              ? 400
              : 502;
      const httpError = new ToolError(code, message, mappedStatus);
      httpError.upstreamStatus = response.status;
      httpError.retryable = response.status >= 500 || response.status === 429;
      httpError.circuitFailure = response.status >= 500;
      throw httpError;
    }
    if (!payload || payload.ok !== true || !("data" in payload)) {
      const invalidEnvelope = new ToolError(
        "UPSTREAM_INVALID_RESPONSE",
        `${service} 上游接口响应不符合约定的 { ok, data } 包装。`,
        502,
      );
      invalidEnvelope.circuitFailure = true;
      throw invalidEnvelope;
    }
    return payload.data;
  };

  const request = async (service, path, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const idempotentReplaySafe = ["GET", "HEAD", "OPTIONS"].includes(method) || Boolean(options.idempotencyKey);
    const maxAttempts = idempotentReplaySafe ? resilience.maxRetries + 1 : 1;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      assertCircuitAllows(service);
      try {
        const data = await performRequest(service, path, options);
        recordSuccess(service);
        return data;
      } catch (error) {
        lastError = error;
        if (error?.circuitFailure) recordFailure(service, error);
        const canRetry = attempt < maxAttempts && Boolean(error?.retryable);
        if (!canRetry) throw error;
        await sleep(resilience.retryBaseMs * 2 ** (attempt - 1));
      }
    }
    throw lastError;
  };

  const getStatus = () => ({
    policy: {
      failure_threshold: resilience.failureThreshold,
      reset_timeout_ms: resilience.resetTimeoutMs,
      max_retries: resilience.maxRetries,
      retry_base_ms: resilience.retryBaseMs,
    },
    services: Object.fromEntries(
      Object.keys(config.baseUrls).map((service) => [service, { ...circuitFor(service) }]),
    ),
  });

  return {
    config: {
      baseUrls: { ...config.baseUrls },
      timeoutMs: config.timeoutMs,
      resilience: { ...resilience },
    },
    getStatus,
    async listStations({ requestId } = {}) {
      const data = await request("assets", "/stations", { requestId });
      return requireArray(data?.stations, "assets/stations");
    },
    async getStation(stationId, { requestId } = {}) {
      const data = await request("assets", `/stations/${encodeURIComponent(stationId)}`, { requestId });
      return requireObject(data?.station, "assets/station");
    },
    async listDevices(stationId, { requestId } = {}) {
      const data = await request(
        "assets",
        `/stations/${encodeURIComponent(stationId)}/devices`,
        { requestId },
      );
      return requireArray(data?.devices, "assets/devices");
    },
    async getDevice({ deviceId, deviceCode }, { requestId } = {}) {
      const data = deviceId
        ? await request("assets", `/devices/${encodeURIComponent(deviceId)}`, { requestId })
        : await request("assets", "/devices", { query: { code: deviceCode }, requestId });
      return requireObject(data?.device, "assets/device");
    },
    async getRealtime({ deviceId, stationId, metrics }, { requestId } = {}) {
      if (deviceId) {
        return request("scada", `/devices/${encodeURIComponent(deviceId)}/realtime`, {
          query: { metrics: metrics?.join(",") },
          requestId,
        });
      }
      return request("scada", `/stations/${encodeURIComponent(stationId)}/realtime`, {
        query: { metrics: metrics?.join(",") },
        requestId,
      });
    },
    async getHistory({ deviceId, metric, windowMinutes }, { requestId } = {}) {
      return request("scada", `/devices/${encodeURIComponent(deviceId)}/history`, {
        query: { metric, window_minutes: windowMinutes },
        requestId,
      });
    },
    async getAlarms({ deviceId, stationId, includeCleared }, { requestId } = {}) {
      const path = deviceId
        ? `/devices/${encodeURIComponent(deviceId)}/alarms`
        : `/stations/${encodeURIComponent(stationId)}/alarms`;
      return request("scada", path, {
        query: { status: includeCleared ? "all" : "active" },
        requestId,
      });
    },
    async getDiagnosis({ deviceId }, { requestId } = {}) {
      return request(
        "algorithms",
        `/devices/${encodeURIComponent(deviceId)}/diagnoses`,
        { requestId },
      );
    },
    async getStationDiagnoses({ stationId }, { requestId } = {}) {
      return request(
        "algorithms",
        `/stations/${encodeURIComponent(stationId)}/diagnoses`,
        { requestId },
      );
    },
    async getForecast({ stationId }, { requestId } = {}) {
      return request(
        "algorithms",
        `/stations/${encodeURIComponent(stationId)}/forecasts`,
        { requestId },
      );
    },
    async listWorkOrders(filters = {}, { requestId } = {}) {
      return request("workorders", "", {
        query: {
          station_id: filters.stationId,
          device_id: filters.deviceId,
          status: filters.status,
        },
        requestId,
      });
    },
    async getWorkOrder(workOrderId, { requestId } = {}) {
      const data = await request(
        "workorders",
        `/${encodeURIComponent(workOrderId)}`,
        { requestId },
      );
      return requireObject(data?.work_order, "workorders/work_order");
    },
    async createWorkOrder(body, { requestId, idempotencyKey } = {}) {
      return request("workorders", "", {
        method: "POST",
        body,
        requestId,
        idempotencyKey,
      });
    },
    async assignWorkOrder(workOrderId, body, { requestId, idempotencyKey } = {}) {
      return request(
        "workorders",
        `/${encodeURIComponent(workOrderId)}/assign`,
        {
          method: "PATCH",
          body: { ...body, row_version: body.row_version },
          requestId,
          idempotencyKey,
          rowVersion: body.row_version,
        },
      );
    },
    async updateWorkOrderStatus(workOrderId, body, { requestId, idempotencyKey } = {}) {
      return request(
        "workorders",
        `/${encodeURIComponent(workOrderId)}/status`,
        {
          method: "PATCH",
          body,
          requestId,
          idempotencyKey,
          rowVersion: body.row_version,
        },
      );
    },
  };
}

function requireArray(value, label) {
  if (!Array.isArray(value)) {
    throw new ToolError("UPSTREAM_INVALID_RESPONSE", `${label} 响应缺少数组字段。`, 502);
  }
  return value;
}

function requireObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ToolError("UPSTREAM_INVALID_RESPONSE", `${label} 响应缺少对象字段。`, 502);
  }
  return value;
}
