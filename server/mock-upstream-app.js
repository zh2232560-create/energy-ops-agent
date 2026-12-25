import crypto from "node:crypto";
import express from "express";
import { z } from "zod";
import {
  advanceMockTelemetry,
  createMockState,
  loadMockFixture,
  readMockStateFile,
  restoreMockState,
  serializeAlarm,
  serializeAlgorithmResult,
  serializeDevice,
  serializeTelemetry,
  serializeWorkOrder,
  writeMockStateFile,
} from "./mock-upstream-data.js";

const DEFAULT_TOKENS = {
  assets: "dev-asset-token",
  scada: "dev-scada-token",
  algorithms: "dev-algorithm-token",
  workorders: "dev-workorder-token",
};

const createWorkOrderSchema = z
  .object({
    station_id: z.string().min(1),
    device_id: z.string().min(1).nullable().optional(),
    title: z.string().min(4).max(100),
    description: z.string().min(10).max(2000),
    priority: z.enum(["low", "medium", "high"]),
    evidence_refs: z.array(z.string().min(1)).min(1).max(30),
    created_by: z.string().min(1),
  })
  .strict();

const assignWorkOrderSchema = z
  .object({
    assignee_id: z.string().min(1),
    assignee_name: z.string().min(1),
    row_version: z.number().int().min(1),
  })
  .strict();

const updateWorkOrderSchema = z
  .object({
    status: z.enum(["处理中", "待验收", "已完成"]),
    note: z.string().min(8).max(1000),
    row_version: z.number().int().min(1),
  })
  .strict();

const nowIso = () => new Date().toISOString();

class ApiError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function createMockUpstream({
  fixture = loadMockFixture(),
  tokens = {},
  now = Date.now(),
  logger = null,
  statePath = null,
} = {}) {
  const state = createMockState(fixture, { now });
  const persisted = readMockStateFile(statePath);
  if (persisted) {
    try {
      restoreMockState(state, persisted);
      // Restored telemetry would otherwise stay stale until the next tick,
      // making control proposals fail the freshness check right after restart.
      advanceMockTelemetry(state, now);
    } catch (error) {
      throw new Error(`mock 上游状态文件结构无效：${statePath}（${error.message}）`);
    }
  }
  const saveState = () => writeMockStateFile(statePath, state);
  const serviceTokens = { ...DEFAULT_TOKENS, ...tokens };
  const requestLog = [];
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));

  app.use((req, res, next) => {
    const requestId = req.get("x-request-id") || crypto.randomUUID();
    res.set("x-request-id", requestId);
    requestLog.push({
      method: req.method,
      url: req.originalUrl,
      request_id: requestId,
      has_authorization: Boolean(req.get("authorization")),
      has_idempotency_key: Boolean(req.get("idempotency-key")),
      has_if_match: Boolean(req.get("if-match")),
    });
    if (logger) logger(`${req.method} ${req.originalUrl} request_id=${requestId}`);
    return next();
  });

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "energy-ops-mock-upstream",
      simulated: true,
      time: new Date().toISOString(),
    });
  });

  app.use("/api/v1/assets", requireBearer(serviceTokens.assets, "ASSET_AUTH_FAILED"));
  app.use("/api/v1/scada", requireBearer(serviceTokens.scada, "SCADA_AUTH_FAILED"));
  app.use("/api/v1/algorithms", requireBearer(serviceTokens.algorithms, "ALGORITHM_AUTH_FAILED"));
  app.use("/api/v1/workorders", requireBearer(serviceTokens.workorders, "WORKORDER_AUTH_FAILED"));
  app.use(injectedFault);

  app.get("/api/v1/assets/stations", (_req, res) => {
    sendOk(res, { stations: [...state.stations].sort((a, b) => a.id.localeCompare(b.id)) });
  });

  app.get("/api/v1/assets/stations/:stationId", (req, res) => {
    sendOk(res, { station: requireStation(state, req.params.stationId) });
  });

  app.get("/api/v1/assets/stations/:stationId/devices", (req, res) => {
    requireStation(state, req.params.stationId);
    const devices = state.devices
      .filter((item) => item.station_id === req.params.stationId)
      .sort((a, b) => a.code.localeCompare(b.code))
      .map(serializeDevice);
    sendOk(res, { devices });
  });

  app.get("/api/v1/assets/devices", (req, res) => {
    const code = String(req.query.code || "").trim();
    if (!code) throw new ApiError("CODE_REQUIRED", "code 查询参数必填。", 400);
    const device = state.devices.find((item) => item.code.toLowerCase() === code.toLowerCase());
    if (!device) throw new ApiError("OBJECT_NOT_FOUND", `未找到设备编码 ${code}。`, 404);
    sendOk(res, { device: serializeDevice(device) });
  });

  app.get("/api/v1/assets/devices/:deviceId", (req, res) => {
    const device = state.devices.find((item) => item.id === req.params.deviceId);
    if (!device) throw new ApiError("OBJECT_NOT_FOUND", `未找到设备 ${req.params.deviceId}。`, 404);
    sendOk(res, { device: serializeDevice(device) });
  });

  app.get("/api/v1/scada/devices/:deviceId/realtime", (req, res) => {
    requireDevice(state, req.params.deviceId);
    const metrics = parseMetrics(req.query.metrics);
    const measurements = state.telemetry_latest
      .filter((row) => row.device_id === req.params.deviceId && (!metrics || metrics.has(row.metric)))
      .sort((a, b) => a.metric.localeCompare(b.metric))
      .map((row) => serializeTelemetry(row, state));
    sendOk(res, realtimeEnvelope(measurements));
  });

  app.get("/api/v1/scada/stations/:stationId/realtime", (req, res) => {
    requireStation(state, req.params.stationId);
    const metrics = parseMetrics(req.query.metrics);
    const measurements = state.telemetry_latest
      .filter(
        (row) =>
          row.station_id === req.params.stationId && (!metrics || metrics.has(row.metric)),
      )
      .map((row) => serializeTelemetry(row, state))
      .sort((a, b) => {
        const byCode = String(a.device_code).localeCompare(String(b.device_code));
        return byCode || a.metric.localeCompare(b.metric);
      });
    sendOk(res, realtimeEnvelope(measurements));
  });

  app.get("/api/v1/scada/devices/:deviceId/history", (req, res) => {
    requireDevice(state, req.params.deviceId);
    const metric = String(req.query.metric || "").trim();
    if (!metric) throw new ApiError("METRIC_REQUIRED", "metric 查询参数必填。", 400);
    const windowMinutes = clamp(Number(req.query.window_minutes) || 120, 5, 1440);
    const cutoff = Date.now() - windowMinutes * 60_000;
    const points = state.telemetry_history
      .filter(
        (row) =>
          row.device_id === req.params.deviceId &&
          row.metric === metric &&
          Date.parse(row.ts) >= cutoff,
      )
      .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
      .slice(-300)
      .map(({ metric: rowMetric, value, ts, quality }) => ({
        metric: rowMetric,
        value,
        ts,
        quality,
      }));
    sendOk(res, {
      metric,
      window_minutes: windowMinutes,
      points,
      simulated: true,
      source_system: "DEMO-SCADA-SIM",
    });
  });

  app.get("/api/v1/scada/devices/:deviceId/alarms", (req, res) => {
    requireDevice(state, req.params.deviceId);
    const includeCleared = req.query.status !== "active";
    const alarms = state.alarms
      .filter(
        (row) =>
          row.device_id === req.params.deviceId &&
          (includeCleared || row.status === "active"),
      )
      .sort(compareAlarm)
      .map((row) => serializeAlarm(row, state));
    sendOk(res, {
      alarms,
      simulated: true,
      source_systems: ["DEMO-SCADA-SIM", "DEMO-BAS-SIM"],
    });
  });

  app.get("/api/v1/scada/stations/:stationId/alarms", (req, res) => {
    requireStation(state, req.params.stationId);
    const includeCleared = req.query.status !== "active";
    const alarms = state.alarms
      .filter(
        (row) =>
          row.station_id === req.params.stationId &&
          (includeCleared || row.status === "active"),
      )
      .sort(compareAlarm)
      .map((row) => serializeAlarm(row, state));
    sendOk(res, {
      alarms,
      simulated: true,
      source_systems: ["DEMO-SCADA-SIM", "DEMO-BAS-SIM"],
    });
  });

  app.get("/api/v1/algorithms/devices/:deviceId/diagnoses", (req, res) => {
    requireDevice(state, req.params.deviceId);
    const rows = state.algorithm_results
      .filter((row) => row.device_id === req.params.deviceId && row.kind === "diagnosis")
      .sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at));
    const row = rows[0];
    if (!row) {
      sendOk(res, { found: false, result: null });
      return;
    }
    sendOk(res, {
      found: true,
      result: serializeAlgorithmResult(row, state),
    });
  });

  app.get("/api/v1/algorithms/stations/:stationId/diagnoses", (req, res) => {
    requireStation(state, req.params.stationId);
    const diagnoses = state.algorithm_results
      .filter((row) => row.station_id === req.params.stationId && row.kind === "diagnosis")
      .sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at))
      .map((row) => serializeAlgorithmResult(row, state));
    sendOk(res, { diagnoses });
  });

  app.get("/api/v1/algorithms/stations/:stationId/forecasts", (req, res) => {
    requireStation(state, req.params.stationId);
    const row = state.algorithm_results
      .filter((item) => item.station_id === req.params.stationId && item.kind === "forecast")
      .sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at))[0];
    sendOk(res, {
      found: Boolean(row),
      forecast: row ? serializeAlgorithmResult(row, state) : null,
    });
  });

  app.get("/api/v1/workorders", (req, res) => {
    const { station_id: stationId, device_id: deviceId, status } = req.query;
    const workOrders = state.workOrders
      .filter(
        (row) =>
          (!stationId || row.station_id === stationId) &&
          (!deviceId || row.device_id === deviceId) &&
          (!status || row.status === status),
      )
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
      .map((row) => serializeWorkOrder(row, state));
    sendOk(res, { work_orders: workOrders });
  });

  app.get("/api/v1/workorders/:workOrderId", (req, res) => {
    const row = findWorkOrder(state, req.params.workOrderId);
    sendOk(res, { work_order: serializeWorkOrder(row, state) });
  });

  app.post("/api/v1/workorders", (req, res) => {
    const write = beginIdempotentWrite(state, req, res, req.body);
    if (write.replayed) return;

    const parsed = parseBody(createWorkOrderSchema, req.body);
    const station = requireStation(state, parsed.station_id);
    if (parsed.device_id) {
      const device = requireDevice(state, parsed.device_id);
      if (device.station_id !== station.id) {
        throw new ApiError("OBJECT_MISMATCH", "设备不属于所选电站。", 400);
      }
    }

    const ts = nowIso();
    const date = ts.slice(0, 10).replaceAll("-", "");
    const sameDayCount = state.workOrders.filter(
      (item) => String(item.created_at).slice(0, 10).replaceAll("-", "") === date,
    ).length;
    const row = {
      id: `wo_${crypto.randomUUID()}`,
      code: `WO-${date}-${String(sameDayCount + 1).padStart(3, "0")}`,
      station_id: parsed.station_id,
      device_id: parsed.device_id || null,
      title: parsed.title,
      description: parsed.description,
      priority: parsed.priority,
      status: "待接单",
      assignee: null,
      evidence_refs_json: JSON.stringify(parsed.evidence_refs),
      created_by: parsed.created_by,
      created_at: ts,
      updated_at: ts,
      closed_at: null,
      row_version: 1,
    };
    state.workOrders.push(row);
    const data = { work_order: serializeWorkOrder(row, state) };
    write.remember(data, 201);
    saveState();
    sendOk(res, data, 201);
  });

  app.patch("/api/v1/workorders/:workOrderId/assign", (req, res) => {
    const write = beginIdempotentWrite(state, req, res, req.body);
    if (write.replayed) return;
    const row = findWorkOrder(state, req.params.workOrderId);
    if (row.status === "已完成") {
      throw new ApiError("INVALID_STATUS_TRANSITION", "已完成工单不可重新指派。", 409);
    }
    assertRowVersion(req, row, req.body?.row_version);
    const parsed = parseBody(assignWorkOrderSchema, req.body);
    const previousStatus = row.status;
    row.assignee = parsed.assignee_name;
    if (row.status === "待接单") row.status = "处理中";
    row.updated_at = nowIso();
    row.row_version += 1;
    const data = {
      work_order: serializeWorkOrder(row, state),
      previous_status: previousStatus,
      assignee_id: parsed.assignee_id,
    };
    write.remember(data);
    saveState();
    sendOk(res, data);
  });

  app.patch("/api/v1/workorders/:workOrderId/status", (req, res) => {
    const write = beginIdempotentWrite(state, req, res, req.body);
    if (write.replayed) return;
    const row = findWorkOrder(state, req.params.workOrderId);
    assertRowVersion(req, row, req.body?.row_version);
    const parsed = parseBody(updateWorkOrderSchema, req.body);
    const transitions = {
      待接单: ["处理中"],
      处理中: ["待验收", "已完成"],
      待验收: ["处理中", "已完成"],
      已完成: [],
    };
    if (!(transitions[row.status] || []).includes(parsed.status)) {
      throw new ApiError(
        "INVALID_STATUS_TRANSITION",
        `工单当前为「${row.status}」，不允许变更为「${parsed.status}」。`,
        409,
      );
    }
    const previousStatus = row.status;
    const ts = nowIso();
    row.status = parsed.status;
    row.description = `${row.description}\n[闭环记录 ${ts}] ${parsed.note}`;
    row.updated_at = ts;
    row.closed_at = parsed.status === "已完成" ? ts : row.closed_at;
    row.row_version += 1;
    const data = {
      work_order: serializeWorkOrder(row, state),
      previous_status: previousStatus,
    };
    write.remember(data);
    saveState();
    sendOk(res, data);
  });

  app.use("/api", (_req, _res) => {
    throw new ApiError("API_NOT_FOUND", "上游接口不存在。", 404);
  });

  app.use((error, _req, res, _next) => {
    const status =
      error instanceof ApiError
        ? error.status
        : error instanceof SyntaxError && error.status === 400
          ? 400
          : 500;
    res.status(status).json({
      ok: false,
      error: {
        code: error.code || (status === 400 ? "INVALID_JSON" : "UPSTREAM_INTERNAL_ERROR"),
        message:
          error instanceof ApiError || status === 400
            ? error.message
            : "mock 上游发生内部错误。",
      },
    });
  });

  return {
    app,
    state,
    requestLog,
    statePath,
    tick: () => {
      advanceMockTelemetry(state, Date.now());
      saveState();
    },
    flush: saveState,
    injectFault(fault) {
      state.faults.push({ method: "GET", ...fault });
    },
  };

  function injectedFault(req, res, next) {
    const index = state.faults.findIndex(
      (fault) =>
        (!fault.method || fault.method === req.method) &&
        (!fault.pathIncludes || req.path.includes(fault.pathIncludes)),
    );
    if (index < 0) return next();
    const [fault] = state.faults.splice(index, 1);
    const respond = () => {
      if (fault.delayMs) return next(new ApiError(fault.code || "UPSTREAM_TIMEOUT", fault.message || "上游延迟响应。", fault.status || 504));
      res.status(fault.status || 500).json({
        ok: false,
        error: {
          code: fault.code || "UPSTREAM_FAULT",
          message: fault.message || "模拟的上游服务故障。",
        },
      });
    };
    if (fault.delayMs) {
      setTimeout(respond, fault.delayMs);
      return;
    }
    respond();
  }
}

function requireBearer(expected, errorCode) {
  return (req, _res, next) => {
    const token = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token || token !== expected) {
      return next(new ApiError(errorCode, "上游 API 鉴权失败。", 401));
    }
    return next();
  };
}

function sendOk(res, data, status = 200) {
  res.status(status).json({ ok: true, data });
}

function requireStation(state, stationId) {
  const station = state.stations.find((item) => item.id === stationId);
  if (!station) throw new ApiError("OBJECT_NOT_FOUND", `未找到电站 ${stationId}。`, 404);
  return station;
}

function requireDevice(state, deviceId) {
  const device = state.devices.find((item) => item.id === deviceId);
  if (!device) throw new ApiError("OBJECT_NOT_FOUND", `未找到设备 ${deviceId}。`, 404);
  return device;
}

function findWorkOrder(state, workOrderId) {
  const row = state.workOrders.find(
    (item) => item.id === workOrderId || item.code === workOrderId,
  );
  if (!row) throw new ApiError("WORK_ORDER_NOT_FOUND", `未找到工单 ${workOrderId}。`, 404);
  return row;
}

function parseBody(schema, body) {
  const parsed = schema.safeParse(body || {});
  if (parsed.success) return parsed.data;
  const message = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
    .join("; ");
  throw new ApiError("INVALID_ARGUMENTS", message, 400);
}

function assertRowVersion(req, row, bodyVersion) {
  const ifMatch = req.get("if-match");
  const headerVersion = ifMatch == null ? null : Number(String(ifMatch).replace(/^["']|["']$/g, ""));
  const declaredVersion = Number.isInteger(bodyVersion) ? bodyVersion : headerVersion;
  if (
    !Number.isInteger(declaredVersion) ||
    declaredVersion !== row.row_version ||
    (headerVersion != null && headerVersion !== row.row_version)
  ) {
    throw new ApiError(
      "TARGET_VERSION_CHANGED",
      `工单当前版本为 v${row.row_version}，请求版本已过期。`,
      409,
    );
  }
}

function parseMetrics(value) {
  if (!value) return null;
  const parts = Array.isArray(value) ? value : String(value).split(",");
  const metrics = new Set(parts.map((item) => String(item).trim()).filter(Boolean));
  return metrics.size ? metrics : null;
}

function realtimeEnvelope(measurements) {
  return {
    measurements,
    simulated: true,
    source_system: "DEMO-SCADA-SIM",
    note: "mock 上游生成的合成量测，字段语义参考 SunSpec，非现场采集。",
    queried_at: nowIso(),
  };
}

function compareAlarm(a, b) {
  const order = { high: 1, major: 2, warning: 3 };
  return (
    (order[a.severity] || 9) - (order[b.severity] || 9) ||
    Date.parse(b.started_at) - Date.parse(a.started_at)
  );
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function beginIdempotentWrite(state, req, res, body) {
  const key = String(req.get("idempotency-key") || "").trim();
  if (!key) {
    throw new ApiError("IDEMPOTENCY_KEY_REQUIRED", "写操作必须提供 Idempotency-Key。", 400);
  }
  const fingerprint = stableJson({
    method: req.method,
    path: req.originalUrl.split("?")[0],
    body: body || {},
  });
  const existing = state.idempotency.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new ApiError("IDEMPOTENCY_KEY_REUSED", "同一个幂等键不能用于不同请求。", 409);
    }
    res.set("idempotent-replayed", "true");
    sendOk(res, existing.data, existing.status);
    return { replayed: true };
  }
  return {
    replayed: false,
    remember(data, status = 200) {
      state.idempotency.set(key, { fingerprint, data, status });
    },
  };
}
