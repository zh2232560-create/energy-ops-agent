import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "../server/index.js";
import { loadConfig } from "../server/config.js";
import { startMockUpstream } from "../server/mock-upstream-server.js";
import { createUpstreamClient } from "../server/upstream-client.js";

const listen = (app) =>
  new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.on("error", reject);
  });

const closeServer = (server) =>
  new Promise((resolve) => {
    if (!server?.listening) return resolve();
    server.close(resolve);
  });

const jsonRequest = async (baseUrl, route, { method = "GET", userId, body, requestId } = {}) => {
  const headers = { accept: "application/json" };
  if (userId) headers["x-user-id"] = userId;
  if (requestId) headers["x-request-id"] = requestId;
  if (body !== undefined) headers["content-type"] = "application/json; charset=utf-8";
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  return { status: response.status, payload, requestId: response.headers.get("x-request-id") };
};

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "energy-ops-smoke-"));
const dbPath = path.join(tempDir, "energy-ops.sqlite");
let mock;
let instance;
let httpServer;

try {
  mock = await startMockUpstream({ port: 0 });
  const env = {
    NODE_ENV: "development",
    PORT: "0",
    HOST: "127.0.0.1",
    ENERGY_DB_PATH: dbPath,
    LOG_REQUESTS: "false",
    ASSET_API_BASE_URL: mock.urls.assets,
    ASSET_API_TOKEN: "dev-asset-token",
    SCADA_API_BASE_URL: mock.urls.scada,
    SCADA_API_TOKEN: "dev-scada-token",
    ALGORITHM_API_BASE_URL: mock.urls.algorithms,
    ALGORITHM_API_TOKEN: "dev-algorithm-token",
    WORKORDER_API_BASE_URL: mock.urls.workorders,
    WORKORDER_API_TOKEN: "dev-workorder-token",
  };
  const upstream = createUpstreamClient({
    baseUrls: mock.urls,
    tokens: {
      assets: env.ASSET_API_TOKEN,
      scada: env.SCADA_API_TOKEN,
      algorithms: env.ALGORITHM_API_TOKEN,
      workorders: env.WORKORDER_API_TOKEN,
    },
  });
  instance = createServer({
    dbPath,
    staticDir: null,
    upstream,
    config: loadConfig(env),
    env,
  });
  httpServer = await listen(instance.app);
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const ready = await jsonRequest(baseUrl, "/api/ready");
  if (ready.status !== 200 || !ready.payload?.ok) {
    throw new Error(`ready 检查失败，HTTP ${ready.status}`);
  }

  const sessionId = "smoke-session-001";
  const session = await jsonRequest(baseUrl, "/api/session", {
    userId: "u_operator",
    requestId: sessionId,
  });
  if (session.status !== 200 || !session.payload?.ok || session.payload.stations.length !== 2) {
    throw new Error(`session 冒烟失败，HTTP ${session.status}`);
  }
  if (session.requestId !== sessionId) {
    throw new Error("session 未回写 x-request-id");
  }

  const agentId = "smoke-agent-001";
  const agent = await jsonRequest(baseUrl, "/api/agent", {
    method: "POST",
    userId: "u_operator",
    requestId: agentId,
    body: { message: "查询 INV-A01 的实时功率、活动告警和候选诊断原因" },
  });
  if (agent.status !== 200 || !agent.payload?.ok || agent.payload.answer.length < 50) {
    throw new Error(`Agent 只读冒烟失败，HTTP ${agent.status}`);
  }
  if (agent.payload.mode !== "local-deterministic" || agent.payload.tool_trace.length < 3) {
    throw new Error("Agent 未按预期的本地受控工具编排运行");
  }
  if (agent.requestId !== agentId) {
    throw new Error("Agent 未回写 x-request-id");
  }

  const audit = await jsonRequest(baseUrl, "/api/audit?limit=200", { userId: "u_auditor" });
  if (audit.status !== 200 || !audit.payload?.ok) {
    throw new Error(`审计查询冒烟失败，HTTP ${audit.status}`);
  }
  const sessionAuditCount = audit.payload.result.entries.filter(
    (entry) => entry.request_id === sessionId,
  ).length;
  const agentAuditCount = audit.payload.result.entries.filter(
    (entry) => entry.request_id === agentId,
  ).length;
  if (sessionAuditCount < 1 || agentAuditCount < 1) {
    throw new Error("request ID 未贯穿到审计记录");
  }

  const verify = await jsonRequest(baseUrl, "/api/audit/verify", { userId: "u_auditor" });
  if (verify.status !== 200 || verify.payload?.result?.valid !== true) {
    throw new Error("审计哈希链校验失败");
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        ready: ready.payload.status,
        session_stations: session.payload.stations.length,
        agent_mode: agent.payload.mode,
        agent_tool_calls: agent.payload.tool_trace.length,
        request_id_traced: true,
        audit_valid: verify.payload.result.valid,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error?.message || "smoke failed" }));
  process.exitCode = 1;
} finally {
  await closeServer(httpServer);
  instance?.close();
  await mock?.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
}
