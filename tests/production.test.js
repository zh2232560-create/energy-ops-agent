import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "../server/index.js";
import { loadConfig, validateConfig } from "../server/config.js";
import { buildMemoryApp, startTestServer } from "./helpers.js";

const SECRETS = [
  "prod-llm-secret",
  "prod-asset-secret",
  "prod-scada-secret",
  "prod-algorithm-secret",
  "prod-workorder-secret",
];

function productionEnv(overrides = {}) {
  return {
    NODE_ENV: "production",
    UPSTREAM_DATA_MODE: "mock",
    AUTH_MODE: "demo",
    AUTH_ALLOW_DEMO_HEADER: "true",
    AUTH_COOKIE_SECURE: "false",
    LLM_API_KEY: SECRETS[0],
    ENERGY_DB_PATH: ":memory:",
    ASSET_API_BASE_URL: "https://asset.example.invalid/api/v1/assets",
    ASSET_API_TOKEN: SECRETS[1],
    SCADA_API_BASE_URL: "https://scada.example.invalid/api/v1/scada",
    SCADA_API_TOKEN: SECRETS[2],
    ALGORITHM_API_BASE_URL: "https://algorithm.example.invalid/api/v1/algorithms",
    ALGORITHM_API_TOKEN: SECRETS[3],
    WORKORDER_API_BASE_URL: "https://workorder.example.invalid/api/v1/workorders",
    WORKORDER_API_TOKEN: SECRETS[4],
    ...overrides,
  };
}

const assertNoSecrets = (text) => {
  for (const secret of SECRETS) {
    assert.equal(text.includes(secret), false);
  }
};

test("生产配置要求四类上游根地址和令牌逐项显式配置", () => {
  const env = productionEnv({
    SCADA_API_BASE_URL: "",
    WORKORDER_API_TOKEN: "",
  });
  const config = loadConfig(env);
  const validation = validateConfig(config, env);
  assert.equal(validation.ok, false);
  assert.ok(validation.errors.some((item) => item.includes("SCADA_API_BASE_URL")));
  assert.ok(validation.errors.some((item) => item.includes("WORKORDER_API_TOKEN")));

  assert.throws(
    () => createServer({ config, env, dbPath: ":memory:", staticDir: null }),
    (error) =>
      error.code === "INVALID_PRODUCTION_CONFIG" &&
      error.message.includes("SCADA_API_BASE_URL"),
  );

  const complete = productionEnv();
  assert.equal(validateConfig(loadConfig(complete), complete).ok, true);
});

test("健康与就绪接口暴露运行状态但不泄露密钥", async () => {
  const env = productionEnv();
  const config = loadConfig(env);
  const instance = await buildMemoryApp({ config, env });
  const client = await startTestServer(instance);
  try {
    const health = await client.request("/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.payload.service, "energy-ops-agent");
    assert.equal(health.payload.ok, true);
    assert.equal(health.payload.llm_model, "deepseek-v4.1-flash-1214");
    assert.equal(health.payload.physical_control_enabled, false);
    assert.equal(health.payload.simulation_only ?? health.payload.simulated, true);
    assertNoSecrets(health.text);
    assert.ok(/^req_[0-9a-f-]+$/i.test(health.headers.get("x-request-id")));

    const ready = await client.request("/api/ready");
    assert.equal(ready.status, 200);
    assert.equal(ready.payload.ok, true);
    assert.equal(ready.payload.service, "energy-ops-agent");
    assert.equal(ready.payload.status, "ready");
    assert.equal(ready.payload.checks.database.ok, true);
    assert.equal(ready.payload.checks.llm.configured, true);
    assert.equal(ready.payload.checks.upstream.all_configured, true);
    assert.equal(ready.payload.checks.upstream.requirements.length, 4);
    assertNoSecrets(ready.text);
  } finally {
    await client.close();
  }
});

test("request ID 回写并贯穿上游请求与审计记录", async () => {
  const env = productionEnv();
  const instance = await buildMemoryApp({ config: loadConfig(env), env });
  const client = await startTestServer(instance);
  try {
    const requestId = "req_prod_trace_20261225";
    const session = await client.request("/api/session", {
      headers: { "x-request-id": requestId },
    });
    assert.equal(session.status, 200);
    assert.equal(session.headers.get("x-request-id"), requestId);

    assert.ok(instance.mock.requestLog.length > 0);
    assert.ok(
      instance.mock.requestLog.every((entry) => entry.request_id === requestId),
    );
    assert.ok(
      instance.mock.requestLog.every((entry) => entry.has_authorization === true),
    );

    const audit = instance.db
      .prepare(
        "SELECT request_id FROM audit_log WHERE action = 'tool.call' AND tool_name = 'asset.list_stations' ORDER BY id DESC LIMIT 1",
      )
      .get();
    assert.equal(audit.request_id, requestId);
  } finally {
    await client.close();
  }
});

test("安全响应头、统一非法 JSON 错误且不返回堆栈或密钥", async () => {
  const env = productionEnv();
  const instance = await buildMemoryApp({ config: loadConfig(env), env });
  const client = await startTestServer(instance);
  try {
    const response = await client.request("/api/agent", {
      method: "POST",
      headers: { "x-request-id": "req_bad_json" },
      rawBody: '{"message":',
    });
    assert.equal(response.status, 400);
    assert.equal(response.payload.ok, false);
    assert.equal(response.payload.request_id, "req_bad_json");
    assert.equal(response.payload.error.code, "INVALID_JSON");
    assert.equal(response.headers.get("x-request-id"), "req_bad_json");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(
      response.headers.get("content-security-policy"),
      /default-src 'self'/,
    );
    assert.doesNotMatch(response.text, /stack|at\s+\w+\s*\(/i);
    assertNoSecrets(response.text);

    const unknown = await client.request("/api/session", {
      userId: "u_not_exists",
      headers: { "x-request-id": "req_unknown_user" },
    });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.payload.error.code, "UNKNOWN_USER");
    assert.doesNotMatch(unknown.text, /stack|at\s+\w+\s*\(/i);
    assertNoSecrets(unknown.text);
  } finally {
    await client.close();
  }
});

test("Agent 与审批限流返回 429 和 Retry-After", async () => {
  const config = loadConfig({
    RATE_LIMIT_ENABLED: "true",
    RATE_LIMIT_WINDOW_MS: "60000",
    AGENT_RATE_LIMIT_MAX: "1",
    APPROVAL_RATE_LIMIT_MAX: "1",
  });
  const instance = await buildMemoryApp({ config });
  const client = await startTestServer(instance);
  try {
    const first = await client.request("/api/agent", {
      method: "POST",
      userId: "u_operator",
      body: { message: "查询 INV-A01 当前有功功率" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("x-ratelimit-limit"), "1");
    assert.equal(first.headers.get("x-ratelimit-remaining"), "0");

    const second = await client.request("/api/agent", {
      method: "POST",
      userId: "u_operator",
      body: { message: "查询 INV-A01 当前有功功率" },
    });
    assert.equal(second.status, 429);
    assert.equal(second.payload.error.code, "RATE_LIMITED");
    assert.equal(second.headers.get("x-ratelimit-limit"), "1");
    assert.ok(Number(second.headers.get("retry-after")) >= 1);
  } finally {
    await client.close();
  }
});
