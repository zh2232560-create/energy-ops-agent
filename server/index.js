import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApp } from "./app.js";
import { createOpsAgent } from "./agent.js";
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
  const upstreamClient =
    upstream ??
    createUpstreamClient({
      baseUrls: defaultUpstreamConfig(env).baseUrls,
      tokens: defaultUpstreamConfig(env).tokens,
      timeoutMs: Math.max(100, Number(env.UPSTREAM_TIMEOUT_MS) || 2500),
    });
  const registry = createToolRegistry(db, { upstream: upstreamClient });
  const llmClient = llm ?? createLlmClient(runtimeConfig.llm, { fetchImpl });
  const agent = createOpsAgent(db, registry, { llm: llmClient });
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

  const instance = createServer({ config, env });
  const server = instance.app.listen(config.port, config.host, () => {
    console.log(`Energy Ops Agent v${config.version} listening on http://${config.host}:${config.port}`);
    console.log(
      JSON.stringify({
        event: "startup",
        mode: instance.agent.mode,
        llm_enabled: config.llm.enabled,
        llm_model: config.llm.enabled ? config.llm.model : null,
        node_env: config.nodeEnv,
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

