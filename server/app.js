import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { createOpsAgent } from "./agent.js";
import { getUpstreamRequirements, loadConfig } from "./config.js";
import { parseUser } from "./db.js";
import { createToolRegistry } from "./tool-registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATIC_DIR = path.resolve(__dirname, "..", "dist");

const statusForToolError = (code) => {
  if (["PERMISSION_DENIED", "STATION_OUT_OF_SCOPE", "APPROVAL_PERMISSION_DENIED", "SELF_APPROVAL_FORBIDDEN"].includes(code)) return 403;
  if (["OBJECT_NOT_FOUND", "PROPOSAL_NOT_FOUND", "WORK_ORDER_NOT_FOUND"].includes(code)) return 404;
  if (["INVALID_ARGUMENTS", "INVALID_ASSIGNEE", "ASSIGNEE_OUT_OF_SCOPE", "OBJECT_MISMATCH", "CONTROL_TARGET_NOT_ALLOWED"].includes(code)) return 400;
  if (["PROPOSAL_NOT_PENDING", "PROPOSAL_EXPIRED", "PROPOSAL_IN_EXECUTION", "TARGET_VERSION_CHANGED", "DATA_STALE", "INVALID_STATUS_TRANSITION"].includes(code)) return 409;
  if (code === "UPSTREAM_TIMEOUT") return 504;
  if (
    [
      "UPSTREAM_UNAVAILABLE",
      "UPSTREAM_INVALID_RESPONSE",
      "UPSTREAM_HTTP_ERROR",
      "ASSET_AUTH_FAILED",
      "SCADA_AUTH_FAILED",
      "ALGORITHM_AUTH_FAILED",
      "WORKORDER_AUTH_FAILED",
    ].includes(code)
  ) return 502;
  return 500;
};

const sendToolResult = (res, result) => {
  if (result.ok) return res.json(result);
  return res.status(result.httpStatus || statusForToolError(result.error?.code)).json({
    ok: false,
    status: result.status || "error",
    error: result.error || { code: "UNKNOWN_ERROR", message: "未知错误" },
  });
};

const pick = (source, allowed) =>
  Object.fromEntries(Object.entries(source).filter(([key, value]) => allowed.includes(key) && value !== undefined && value !== ""));

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function createApp({
  db,
  registry = createToolRegistry(db),
  agent = createOpsAgent(db, registry),
  staticDir = DEFAULT_STATIC_DIR,
  config = loadConfig(),
  upstreamRequirements = getUpstreamRequirements(),
}) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const incoming = req.get("x-request-id");
    req.requestId = incoming && REQUEST_ID_PATTERN.test(incoming)
      ? incoming
      : `req_${crypto.randomUUID()}`;
    res.set({
      "x-request-id": req.requestId,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    next();
  });
  app.use((req, res, next) => {
    if (!config.logRequests) return next();
    const startedAt = Date.now();
    res.on("finish", () => {
      console.log(
        JSON.stringify({
          level: "info",
          event: "http_request",
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Date.now() - startedAt,
          request_id: req.requestId,
          user_id: req.user?.id || null,
        }),
      );
    });
    return next();
  });
  app.use(express.json({ limit: "32kb" }));

  const rateBuckets = new Map();
  const rateLimit = (scope, max) => (req, res, next) => {
    const settings = config.rateLimit || {};
    if (settings.enabled === false) return next();
    const now = Date.now();
    const windowMs = Number(settings.windowMs) || 60_000;
    const limit = Number(max) || 60;
    if (rateBuckets.size > 10_000) {
      for (const [key, bucket] of rateBuckets) {
        if (bucket.resetAt <= now) rateBuckets.delete(key);
      }
    }
    const key = `${scope}:${req.user?.id || "anonymous"}:${req.ip}`;
    let bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      rateBuckets.set(key, bucket);
    }
    bucket.count += 1;
    res.set("x-ratelimit-limit", String(limit));
    res.set("x-ratelimit-remaining", String(Math.max(0, limit - bucket.count)));
    if (bucket.count > limit) {
      res.set("retry-after", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({
        ok: false,
        error: { code: "RATE_LIMITED", message: "请求过于频繁，请稍后重试。" },
      });
    }
    return next();
  };

  const resolveUser = (req, res, next) => {
    const userId = req.get("x-user-id") || req.body?.user_id || req.query.user_id || "u_operator";
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(String(userId));
    if (!row) {
      return res.status(401).json({
        ok: false,
        error: { code: "UNKNOWN_USER", message: "未知的演示身份，请重新选择。" },
      });
    }
    req.user = parseUser(row);
    return next();
  };

  const tool = (name, argsBuilder) => async (req, res) => {
    const args = typeof argsBuilder === "function" ? argsBuilder(req) : argsBuilder || {};
    const result = await registry.execute(name, args, {
      user: req.user,
      source: "web-api",
      requestId: req.requestId,
    });
    return sendToolResult(res, result);
  };

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      service: "energy-ops-agent",
      version: config.version || "1.0.0",
      mode: agent.mode,
      llm_enabled: Boolean(agent.llm?.enabled),
      llm_model: agent.llm?.model || config.llm?.model || null,
      llm_mode: agent.llm?.enabled ? "llm-tool-agent" : "local-deterministic",
      upstream_configured: upstreamRequirements.every((item) => item.base_url && item.token),
      data_profile: "upstream-http-api",
      simulated: true,
      physical_control_enabled: false,
      control_mode: "isolated-simulation",
      data_sources: registry.dataSources,
      time: new Date().toISOString(),
    });
  });

  app.get("/api/ready", (_req, res) => {
    let database;
    try {
      db.prepare("SELECT 1 AS ok").get();
      database = { ok: true, engine: "sqlite" };
    } catch {
      database = { ok: false, engine: "sqlite" };
    }
    const llmConfigured = Boolean(agent.llm?.enabled);
    const upstreamConfigured = upstreamRequirements.every(
      (item) => item.base_url && item.token,
    );
    const ready =
      database.ok &&
      (!config.production || (llmConfigured && upstreamConfigured));
    res.status(ready ? 200 : 503).json({
      ok: ready,
      service: "energy-ops-agent",
      status: ready ? "ready" : "not_ready",
      checks: {
        database,
        llm: {
          configured: llmConfigured,
          model: agent.llm?.model || config.llm?.model || null,
          fallback_enabled: agent.llm?.fallback_enabled !== false,
        },
        upstream: {
          requirements: upstreamRequirements,
          all_configured: upstreamConfigured,
          note: "就绪检查仅反映本地配置与数据库状态，不主动访问外部服务或真实设备。",
        },
      },
      time: new Date().toISOString(),
    });
  });

  app.use("/api", resolveUser);

  app.get(
    "/api/bootstrap",
    tool("asset.list_stations"),
  );

  // Bootstrap needs the user and directory as well as scoped stations. Keep
  // that composition here while every underlying read still goes through a tool.
  app.get("/api/session", async (req, res) => {
    const toolContext = {
      user: req.user,
      source: "web-api",
      requestId: req.requestId,
    };
    const [stations, users] = await Promise.all([
      registry.execute("asset.list_stations", {}, toolContext),
      registry.execute("org.list_users", {}, toolContext),
    ]);
    if (!stations.ok) return sendToolResult(res, stations);
    res.json({
      ok: true,
      user: req.user,
      users: users.ok ? users.result.users : [],
      stations: stations.result.stations,
      tools: registry.listDefinitions(req.user).map((item) => ({
        name: item.name,
        description: item.description,
        parameters: item.parameters,
        kind: item.kind,
        risk: item.risk,
        permission: item.permission,
        read_only: item.read_only,
      })),
      agent_mode: agent.mode,
      data_notice:
        "业务数据通过上游 HTTP API 获取：资产台账、SCADA/传感器、算法服务、工单系统；默认连接本地 mock 上游（合成数据），非真实电站、非现场采集；未连接任何真实控制系统。SOP 与检查规范保存在本地 SQLite 知识库。",
      data_sources: registry.dataSources,
    });
  });

  app.get(
    "/api/dashboard",
    tool("ops.dashboard", (req) => pick(req.query, ["station_id"])),
  );

  app.get(
    "/api/stations/:stationId/devices",
    tool("asset.list_devices", (req) => ({ station_id: req.params.stationId })),
  );

  app.get("/api/devices/:deviceId", async (req, res) => {
    const deviceId = req.params.deviceId;
    const base = { user: req.user, source: "web-api", requestId: req.requestId };
    const detail = await registry.execute("asset.get_device", { device_id: deviceId }, base);
    if (!detail.ok) return sendToolResult(res, detail);
    const device = detail.result.device;
    const isStorage = /电池|储能|PCS|BMS/i.test(`${device.type} ${device.code}`);
    const metrics = isStorage ? ["temp_max_c", "soc_pct"] : ["active_power_kw", "temperature_c"];
    const [realtime, alarms, diagnosis, orders, historyA, historyB] = await Promise.all([
      registry.execute("scada.get_realtime", { device_id: deviceId }, base),
      registry.execute("scada.get_active_alarms", { device_id: deviceId }, base),
      registry.execute("algorithm.get_diagnosis", { device_id: deviceId }, base),
      registry.execute("workorder.list", { device_id: deviceId }, base),
      registry.execute("scada.get_history", { device_id: deviceId, metric: metrics[0], window_minutes: 120 }, base),
      registry.execute("scada.get_history", { device_id: deviceId, metric: metrics[1], window_minutes: 120 }, base),
    ]);
    if (!realtime.ok) return sendToolResult(res, realtime);
    return res.json({
      ok: true,
      device,
      station: detail.result.station,
      realtime: realtime.result,
      alarms: alarms.ok ? alarms.result.alarms : [],
      diagnosis: diagnosis.ok ? diagnosis.result : { found: false },
      work_orders: orders.ok ? orders.result.work_orders : [],
      histories: [historyA, historyB].filter((item) => item.ok).map((item) => item.result),
      data_notice:
        "业务数据通过上游 HTTP API 读取（当前为本地 mock 上游合成数据）；协议与 SunSpec 字段仅作数据建模参考，未连接真实设备。",
    });
  });

  app.post("/api/agent", rateLimit("agent", config.rateLimit?.agentMax || 30), async (req, res) => {
    const message = String(req.body?.message || "").trim();
    if (!message) {
      return res.status(400).json({
        ok: false,
        error: { code: "EMPTY_MESSAGE", message: "请输入要查询或办理的运维任务。" },
      });
    }
    if (message.length > 2000) {
      return res.status(400).json({
        ok: false,
        error: { code: "MESSAGE_TOO_LONG", message: "消息不能超过 2000 个字符。" },
      });
    }
    const result = await agent.run(req.user, message, { requestId: req.requestId });
    return res.status(result.ok === false ? result.http_status || 502 : 200).json(result);
  });

  app.get("/api/agent/runs", (req, res) => {
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
    res.json({ ok: true, runs: agent.listRuns(req.user, limit) });
  });

  app.get(
    "/api/proposals",
    tool("approval.list", (req) => pick(req.query, ["status", "station_id"])),
  );

  app.post(
    "/api/proposals/:id/decision",
    rateLimit("approval", config.rateLimit?.approvalMax || 60),
    async (req, res) => {
    const decision = String(req.body?.decision || "");
    const note = String(req.body?.note || "").slice(0, 500);
    const result = await registry.decideProposal(
      req.user,
      req.params.id,
      decision,
      note,
      { requestId: req.requestId },
    );
    return sendToolResult(res, result);
    },
  );

  app.get(
    "/api/workorders",
    tool("workorder.list", (req) => pick(req.query, ["station_id", "device_id", "status"])),
  );

  app.get(
    "/api/workorders/:id",
    tool("workorder.get", (req) => ({ work_order_id: req.params.id })),
  );

  // Work-order mutations are proposals, never direct writes. These thin
  // endpoints let the work-order detail view invoke the central registry so
  // permissions, Zod schemas, target versions and auditing stay identical.
  app.post("/api/workorders/proposals/assign", async (req, res) => {
    const result = await registry.execute(
      "workorder.assign",
      {
        work_order_id: req.body?.work_order_id,
        assignee_id: req.body?.assignee_id,
        note: req.body?.note,
      },
      { user: req.user, source: "web-api", requestId: req.requestId },
    );
    return sendToolResult(res, result);
  });

  app.post("/api/workorders/proposals/status", async (req, res) => {
    const result = await registry.execute(
      "workorder.update_status",
      {
        work_order_id: req.body?.work_order_id,
        status: req.body?.status,
        note: req.body?.note,
      },
      { user: req.user, source: "web-api", requestId: req.requestId },
    );
    return sendToolResult(res, result);
  });

  app.get(
    "/api/audit",
    tool("audit.list", (req) =>
      pick(
        { ...req.query, limit: req.query.limit ? Number(req.query.limit) : undefined },
        ["limit", "station_id", "outcome"],
      ),
    ),
  );

  app.get(
    "/api/audit/verify",
    tool("audit.verify", {}),
  );

  app.get(
    "/api/sources",
    tool("sources.list", (req) => pick(req.query, ["source_kind"])),
  );

  app.get(
    "/api/tools",
    async (req, res) => {
      res.json({
        ok: true,
        tools: registry.listDefinitions(req.user).map((item) => ({
          name: item.name,
          description: item.description,
          parameters: item.parameters,
          kind: item.kind,
          risk: item.risk,
          permission: item.permission,
          read_only: item.read_only,
        })),
      });
    },
  );

  app.use("/api", (_req, res) => {
    res.status(404).json({
      ok: false,
      error: { code: "API_NOT_FOUND", message: "接口不存在。" },
    });
  });

  if (staticDir && fs.existsSync(path.join(staticDir, "index.html"))) {
    app.use(express.static(staticDir));
    app.use((req, res, next) => {
      if (req.method !== "GET") return next();
      return res.sendFile(path.join(staticDir, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res
        .status(503)
        .type("text/plain; charset=utf-8")
        .send("前端尚未构建。请在 energy-ops-agent 目录运行 npm run build 后重启。");
    });
  }

  app.use((error, req, res, _next) => {
    const invalidJson = error instanceof SyntaxError && error.status === 400;
    res.status(invalidJson ? 400 : 500).json({
      ok: false,
      request_id: req.requestId,
      error: {
        code: invalidJson ? "INVALID_JSON" : "SERVER_ERROR",
        message: invalidJson ? "请求体不是有效的 JSON。" : "服务器内部错误。",
      },
    });
  });

  return app;
}

