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
  };
}

export function createUpstreamClient(options = {}) {
  const defaults = defaultUpstreamConfig();
  const config = {
    baseUrls: { ...defaults.baseUrls, ...(options.baseUrls || {}) },
    tokens: { ...defaults.tokens, ...(options.tokens || {}) },
    timeoutMs: Math.max(100, Number(options.timeoutMs) || defaults.timeoutMs),
  };

  const request = async (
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
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new ToolError(
          "UPSTREAM_TIMEOUT",
          `${service} 上游接口超过 ${config.timeoutMs} ms 未响应。`,
          504,
        );
      }
      throw new ToolError(
        "UPSTREAM_UNAVAILABLE",
        `${service} 上游接口不可达：${error?.message || "网络错误"}。`,
        502,
      );
    }

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new ToolError(
        "UPSTREAM_INVALID_RESPONSE",
        `${service} 上游接口返回了非 JSON 响应。`,
        502,
      );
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
      throw new ToolError(code, message, mappedStatus);
    }
    if (!payload || payload.ok !== true || !("data" in payload)) {
      throw new ToolError(
        "UPSTREAM_INVALID_RESPONSE",
        `${service} 上游接口响应不符合约定的 { ok, data } 包装。`,
        502,
      );
    }
    return payload.data;
  };

  return {
    config: {
      baseUrls: { ...config.baseUrls },
      timeoutMs: config.timeoutMs,
    },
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
