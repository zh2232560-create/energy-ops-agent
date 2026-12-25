import assert from "node:assert/strict";
import test from "node:test";
import { setLocalCredential } from "../server/auth.js";
import { loadConfig, validateConfig } from "../server/config.js";
import { buildMemoryApp, startTestServer } from "./helpers.js";

const PASSWORD = "DeliveryPass123!";

async function localRuntime(overrides = {}) {
  const config = loadConfig({
    NODE_ENV: "development",
    UPSTREAM_DATA_MODE: "mock",
    AUTH_MODE: "local",
    AUTH_COOKIE_SECURE: "false",
    RATE_LIMIT_ENABLED: "false",
    ...overrides,
  });
  const instance = await buildMemoryApp({ config });
  await setLocalCredential(instance.db, {
    userId: "u_manager",
    username: "delivery.manager",
    password: PASSWORD,
  });
  return instance;
}

const cookieFrom = (response) => String(response.headers.get("set-cookie") || "").split(";")[0];

test("本地账号：登录、Cookie/CSRF、登出撤销会话", async () => {
  const instance = await localRuntime();
  const client = await startTestServer(instance);
  try {
    const anonymous = await client.request("/api/session", { userId: null });
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.payload.error.code, "AUTH_REQUIRED");

    const wrong = await client.request("/api/auth/login", {
      method: "POST",
      userId: null,
      body: { username: "delivery.manager", password: "WrongPassword123!" },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.payload.error.code, "INVALID_CREDENTIALS");

    const login = await client.request("/api/auth/login", {
      method: "POST",
      userId: null,
      body: { username: "delivery.manager", password: PASSWORD },
    });
    assert.equal(login.status, 200);
    assert.equal(login.payload.user.id, "u_manager");
    assert.equal(login.payload.auth_method, "cookie");
    assert.equal(typeof login.payload.csrf_token, "string");
    const setCookie = String(login.headers.get("set-cookie") || "");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.doesNotMatch(setCookie, /Secure/i);
    const cookie = cookieFrom(login);
    const csrf = login.payload.csrf_token;

    const session = await client.request("/api/session", {
      userId: null,
      headers: { cookie },
    });
    assert.equal(session.status, 200);
    assert.equal(session.payload.user.id, "u_manager");
    assert.equal(session.payload.auth.mode, "local");
    assert.equal(session.payload.auth.method, "cookie");
    assert.equal(session.payload.auth.csrf_token, csrf);

    const missingCsrf = await client.request("/api/agent", {
      method: "POST",
      userId: null,
      headers: { cookie },
      body: { message: "查询宣城光伏 INV-A01 当前有功功率。" },
    });
    assert.equal(missingCsrf.status, 403);
    assert.equal(missingCsrf.payload.error.code, "CSRF_INVALID");

    const allowed = await client.request("/api/agent", {
      method: "POST",
      userId: null,
      headers: { cookie, "x-csrf-token": csrf },
      body: { message: "查询宣城光伏 INV-A01 当前有功功率。" },
    });
    assert.equal(allowed.status, 200);

    const logoutWithoutCsrf = await client.request("/api/auth/logout", {
      method: "POST",
      userId: null,
      headers: { cookie },
      body: {},
    });
    assert.equal(logoutWithoutCsrf.status, 403);

    const logout = await client.request("/api/auth/logout", {
      method: "POST",
      userId: null,
      headers: { cookie, "x-csrf-token": csrf },
      body: {},
    });
    assert.equal(logout.status, 200);
    assert.match(String(logout.headers.get("set-cookie") || ""), /Max-Age=0/i);

    const afterLogout = await client.request("/api/session", {
      userId: null,
      headers: { cookie },
    });
    assert.equal(afterLogout.status, 401);
    assert.equal(afterLogout.payload.error.code, "AUTH_SESSION_INVALID");
  } finally {
    await client.close();
  }
});

test("Bearer 会话免 CSRF，登出后令牌失效", async () => {
  const instance = await localRuntime();
  const client = await startTestServer(instance);
  try {
    const login = await client.request("/api/auth/login", {
      method: "POST",
      userId: null,
      headers: { "x-auth-response-mode": "bearer" },
      body: { username: "delivery.manager", password: PASSWORD },
    });
    assert.equal(login.status, 200);
    assert.equal(login.payload.auth_method, "bearer");
    assert.equal(typeof login.payload.token, "string");
    assert.equal(login.headers.get("set-cookie"), null);

    const authorization = `Bearer ${login.payload.token}`;
    const allowed = await client.request("/api/agent", {
      method: "POST",
      userId: null,
      headers: { authorization },
      body: { message: "查询宣城光伏 INV-A01 当前有功功率。" },
    });
    assert.equal(allowed.status, 200);

    const logout = await client.request("/api/auth/logout", {
      method: "POST",
      userId: null,
      headers: { authorization },
      body: {},
    });
    assert.equal(logout.status, 200);

    const revoked = await client.request("/api/session", {
      userId: null,
      headers: { authorization },
    });
    assert.equal(revoked.status, 401);
    assert.equal(revoked.payload.error.code, "AUTH_SESSION_INVALID");
  } finally {
    await client.close();
  }
});

test("可信身份代理校验共享密钥并采用网关注入的用户", async () => {
  const sharedSecret = "proxy-shared-secret-at-least-24-chars";
  const config = loadConfig({
    NODE_ENV: "development",
    UPSTREAM_DATA_MODE: "mock",
    AUTH_MODE: "proxy",
    AUTH_PROXY_SHARED_SECRET: sharedSecret,
    RATE_LIMIT_ENABLED: "false",
  });
  const instance = await buildMemoryApp({ config });
  const client = await startTestServer(instance);
  try {
    const denied = await client.request("/api/session", { userId: null });
    assert.equal(denied.status, 401);
    assert.equal(denied.payload.error.code, "PROXY_AUTH_INVALID");

    const allowed = await client.request("/api/session", {
      userId: null,
      headers: {
        "x-auth-proxy-secret": sharedSecret,
        "x-auth-proxy-user": "u_manager",
      },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.payload.user.id, "u_manager");
    assert.equal(allowed.payload.auth.mode, "proxy");
    assert.deepEqual(allowed.payload.users.map((item) => item.id), ["u_manager"]);
  } finally {
    await client.close();
  }
});

test("生产环境默认禁止演示身份头，除非显式开启隔离验收开关", () => {
  const base = {
    NODE_ENV: "production",
    UPSTREAM_DATA_MODE: "mock",
    AUTH_MODE: "demo",
    LLM_API_KEY: "test-only-llm-key",
    ENERGY_DB_PATH: ":memory:",
    ASSET_API_BASE_URL: "https://asset.example.invalid/api/v1/assets",
    ASSET_API_TOKEN: "test-asset-token",
    SCADA_API_BASE_URL: "https://scada.example.invalid/api/v1/scada",
    SCADA_API_TOKEN: "test-scada-token",
    ALGORITHM_API_BASE_URL: "https://algorithm.example.invalid/api/v1/algorithms",
    ALGORITHM_API_TOKEN: "test-algorithm-token",
    WORKORDER_API_BASE_URL: "https://workorder.example.invalid/api/v1/workorders",
    WORKORDER_API_TOKEN: "test-workorder-token",
  };
  const denied = validateConfig(loadConfig(base), base);
  assert.equal(denied.ok, false);
  assert.ok(denied.errors.some((item) => item.includes("x-user-id")));

  const explicit = {
    ...base,
    AUTH_MODE: "demo",
    AUTH_ALLOW_DEMO_HEADER: "true",
    AUTH_COOKIE_SECURE: "false",
  };
  assert.equal(validateConfig(loadConfig(explicit), explicit).ok, true);
});
