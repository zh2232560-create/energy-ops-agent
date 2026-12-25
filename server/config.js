const DEFAULT_LLM_BASE_URL = "https://ai.hfsxzn.asia/v1";
const DEFAULT_LLM_MODEL = "deepseek-v4.1-flash-1214";

const positiveInt = (value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
};

const nonNegativeNumber = (value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
};

const firstValue = (...values) => values.find((value) => typeof value === "string" && value.trim())?.trim();

export function loadConfig(env = process.env) {
  const nodeEnv = String(env.NODE_ENV || "development").toLowerCase();
  const production = nodeEnv === "production";
  const llmApiKey = firstValue(env.LLM_API_KEY, env.SUIXU_API_KEY, env.SUIXUAPI_API_KEY) || "";
  const llmBaseUrl =
    firstValue(env.LLM_BASE_URL, env.SUIXU_API_BASE_URL, env.SUIXUAPI_BASE_URL) ||
    DEFAULT_LLM_BASE_URL;
  const llmModel = firstValue(env.LLM_MODEL, env.SUIXU_API_MODEL) || DEFAULT_LLM_MODEL;
  const configuredLlmModel = Boolean(llmApiKey && llmBaseUrl && llmModel);
  const allowDeterministicFallback =
    String(env.ALLOW_DETERMINISTIC_FALLBACK || "true").toLowerCase() !== "false";

  return {
    nodeEnv,
    production,
    version: firstValue(env.APP_VERSION) || "1.0.0",
    host: firstValue(env.HOST, env.SERVER_HOST) || "127.0.0.1",
    port: positiveInt(env.PORT, 4326, { min: 1, max: 65535 }),
    dbPath: firstValue(env.ENERGY_DB_PATH) || "",
    shutdownTimeoutMs: positiveInt(env.SHUTDOWN_TIMEOUT_MS, 10_000, { min: 1000, max: 60_000 }),
    logRequests: String(env.LOG_REQUESTS || "true").toLowerCase() !== "false",
    rateLimit: {
      enabled: String(env.RATE_LIMIT_ENABLED || "true").toLowerCase() !== "false",
      windowMs: positiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, { min: 1000, max: 3_600_000 }),
      agentMax: positiveInt(env.AGENT_RATE_LIMIT_MAX, 30, { min: 1, max: 10_000 }),
      approvalMax: positiveInt(env.APPROVAL_RATE_LIMIT_MAX, 60, { min: 1, max: 10_000 }),
    },
    llm: {
      enabled: configuredLlmModel,
      baseUrl: llmBaseUrl.replace(/\/+$/, ""),
      apiKey: llmApiKey,
      model: llmModel,
      wireApi: firstValue(env.LLM_WIRE_API) || "chat_completions",
      timeoutMs: positiveInt(env.LLM_TIMEOUT_MS, 120_000, { min: 500, max: 180_000 }),
      maxTokens: positiveInt(env.LLM_MAX_TOKENS, 1200, { min: 128, max: 8192 }),
      temperature: nonNegativeNumber(env.LLM_TEMPERATURE, 0.1, { min: 0, max: 2 }),
      maxToolRounds: positiveInt(env.LLM_MAX_TOOL_ROUNDS, 6, { min: 1, max: 12 }),
      allowFallback: allowDeterministicFallback,
    },
  };
}

export function publicConfig(config) {
  return {
    node_env: config.nodeEnv,
    production: config.production,
    version: config.version,
    host: config.host,
    port: config.port,
    db_configured: Boolean(config.dbPath),
    log_requests: config.logRequests,
    rate_limit: {
      enabled: config.rateLimit.enabled,
      window_ms: config.rateLimit.windowMs,
      agent_max: config.rateLimit.agentMax,
      approval_max: config.rateLimit.approvalMax,
    },
    llm: {
      enabled: config.llm.enabled,
      base_url: config.llm.baseUrl,
      model: config.llm.model,
      wire_api: config.llm.wireApi,
      timeout_ms: config.llm.timeoutMs,
      max_tool_rounds: config.llm.maxToolRounds,
      allow_fallback: config.llm.allowFallback,
    },
  };
}

export function validateConfig(config, env = process.env) {
  const errors = [];
  const warnings = [];

  if (config.llm.wireApi !== "chat_completions") {
    errors.push("LLM_WIRE_API 当前仅支持 chat_completions。");
  }
  if (config.production) {
    if (!config.llm.enabled) {
      errors.push("生产环境必须配置 LLM_API_KEY（或 SUIXU_API_KEY）以启用目标模型。");
    }
    const requirements = [
      ["资产台账", "ASSET_API_BASE_URL", "ASSET_API_TOKEN"],
      ["SCADA", "SCADA_API_BASE_URL", "SCADA_API_TOKEN"],
      ["算法服务", "ALGORITHM_API_BASE_URL", "ALGORITHM_API_TOKEN"],
      ["工单系统", "WORKORDER_API_BASE_URL", "WORKORDER_API_TOKEN"],
    ];
    for (const [service, baseEnv, tokenEnv] of requirements) {
      if (!firstValue(env[baseEnv])) {
        errors.push(`生产环境必须为${service}显式配置 ${baseEnv}。`);
      }
      if (!firstValue(env[tokenEnv])) {
        errors.push(`生产环境必须为${service}显式配置 ${tokenEnv}。`);
      }
    }
    if (!env.ENERGY_DB_PATH) {
      warnings.push("未配置 ENERGY_DB_PATH，数据库将写入应用目录下的 data/。");
    }
    if (env.ALLOW_DETERMINISTIC_FALLBACK === "false" && !config.llm.enabled) {
      errors.push("关闭确定性降级时也必须配置 LLM。");
    }
  } else if (!config.llm.enabled) {
    warnings.push("未配置 LLM 密钥，Agent 将使用 local-deterministic 模式。");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export function getUpstreamRequirements(env = process.env) {
  return [
    ["资产台账", "ASSET_API_BASE_URL", "ASSET_API_TOKEN"],
    ["SCADA", "SCADA_API_BASE_URL", "SCADA_API_TOKEN"],
    ["算法服务", "ALGORITHM_API_BASE_URL", "ALGORITHM_API_TOKEN"],
    ["工单系统", "WORKORDER_API_BASE_URL", "WORKORDER_API_TOKEN"],
  ].map(([service, baseEnv, tokenEnv]) => ({
    service,
    base_url: Boolean(firstValue(env[baseEnv])),
    token: Boolean(firstValue(env[tokenEnv])),
  }));
}
