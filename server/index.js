import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApp } from "./app.js";
import { createOpsAgent } from "./agent.js";
import { setLocalCredential } from "./auth.js";
import {
  getUpstreamRequirements,
  loadConfig,
  publicConfig,
  validateConfig,
} from "./config.js";
import { openDatabase } from "./db.js";
import { createLlmClient } from "./llm-client.js";
import { createToolRegistry } from "./tool-registry.js";
import { createUpstreamClient, defaultUpstreamConfig } from "./upstream-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createServer({
  dbPath,
  staticDir = path.resolve(__dirname, "..", "dist"),
  upstream,
  config,
  llm,
  fetchImpl,
  env = process.env,
} = {}) {
  const runtimeConfig = config ?? loadConfig(env);
  if (runtimeConfig.production) {
    const validation = validateConfig(runtimeConfig, env);
    if (!validation.ok) {
      const error = new Error(`生产配置无效：${validation.errors.join(" ")}`);
      error.code = "INVALID_PRODUCTION_CONFIG";
      throw error;
    }
  }
  const resolvedDbPath =
    dbPath ?? runtimeConfig.dbPath ?? path.resolve(__dirname, "..", "data", "energy-ops.sqlite");
  const db = openDatabase(resolvedDbPath);
  try {
    if (runtimeConfig.production && runtimeConfig.auth?.mode === "local") {
      const credentialCount = db
        .prepare("SELECT COUNT(*) AS count FROM local_credentials")
        .get().count;
      if (credentialCount === 0) {
        const error = new Error(
          "生产环境 AUTH_MODE=local 但尚未创建本地登录凭据；请先设置 LOCAL_AUTH_USERNAME、LOCAL_AUTH_PASSWORD、LOCAL_AUTH_USER_ID 后运行 npm run set-local-credential。",
        );
        error.code = "LOCAL_AUTH_NOT_PROVISIONED";
        throw error;
      }
    }
    const upstreamDefaults = defaultUpstreamConfig(env);
    const upstreamClient =
      upstream ??
      createUpstreamClient({
        baseUrls: upstreamDefaults.baseUrls,
        tokens: upstreamDefaults.tokens,
        timeoutMs: upstreamDefaults.timeoutMs,
        resilience: runtimeConfig.upstreamResilience,
      });
    const dataMode = runtimeConfig.upstreamDataMode === "client" ? "client" : "mock";
    const registry = createToolRegistry(db, { upstream: upstreamClient, dataMode });
    const llmClient = llm ?? createLlmClient(runtimeConfig.llm, { fetchImpl });
    const agent = createOpsAgent(db, registry, { llm: llmClient, dataMode });
    const app = createApp({
      db,
      registry,
      agent,
      staticDir,
      config: runtimeConfig,
      upstreamRequirements: getUpstreamRequirements(env),
    });
    return {
      app,
      db,
      registry,
      agent,
      llm: llmClient,
      upstream: upstreamClient,
      config: publicConfig(runtimeConfig),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function bootstrapLocalCredential(config, env) {
  if (!(config.production && config.auth?.mode === "local")) return;
  const username = String(env.LOCAL_AUTH_USERNAME || "").trim();
  const password = String(env.LOCAL_AUTH_PASSWORD || "");
  if (!username && !password) return;
  const userId = String(env.LOCAL_AUTH_USER_ID || "u_manager").trim();
  const dbPath =
    config.dbPath || path.resolve(__dirname, "..", "data", "energy-ops.sqlite");
  const db = openDatabase(dbPath);
  try {
    const credentialCount = db
      .prepare("SELECT COUNT(*) AS count FROM local_credentials")
      .get().count;
    if (credentialCount === 0) {
      const created = await setLocalCredential(db, { userId, username, password });
      console.log(JSON.stringify({ event: "auth.bootstrap", ...created }));
      console.warn(
        "本地初始账号已创建。请从部署环境中移除 LOCAL_AUTH_PASSWORD，后续使用 set-local-credential 轮换密码。",
      );
    }
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const env = process.env;
  const config = loadConfig(env);
  const validation = validateConfig(config, env);
  for (const warning of validation.warnings) console.warn(`[config warning] ${warning}`);
  for (const error of validation.errors) console.error(`[config error] ${error}`);
  if (!validation.ok) {
    console.error("Configuration is invalid; the server will not start.");
    process.exit(1);
  }

  try {
    await bootstrapLocalCredential(config, env);
  } catch (error) {
    console.error(`Local auth bootstrap failed: ${error.message}`);
    process.exit(1);
  }
  let instance;
  try {
    instance = createServer({ config, env });
  } catch (error) {
    console.error(`Server initialization failed: ${error.message}`);
    process.exit(1);
  }
  const server = instance.app.listen(config.port, config.host, () => {
    console.log(`Energy Ops Agent v${config.version} listening on http://${config.host}:${config.port}`);
    console.log(
      JSON.stringify({
        event: "startup",
        mode: instance.agent.mode,
        llm_enabled: config.llm.enabled,
        llm_model: config.llm.enabled ? config.llm.model : null,
        node_env: config.nodeEnv,
        auth_mode: config.auth.mode,
        upstream_data_mode: config.upstreamDataMode,
        rate_limit_enabled: config.rateLimit.enabled,
      }),
    );
    console.log(
      "Business data is read from upstream HTTP APIs. Business requests use the configured upstream adapters; no real control system is connected.",
    );
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ event: "shutdown", signal }));
    const force = setTimeout(() => {
      console.error("Graceful shutdown timed out; forcing exit.");
      process.exit(1);
    }, config.shutdownTimeoutMs);
    force.unref?.();
    server.close(() => {
      clearTimeout(force);
      instance.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

