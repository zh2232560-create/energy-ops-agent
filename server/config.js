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

const parseCookieSecure = (value) => {
  const normalized = String(value ?? "auto").trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return "auto";
};

const parseAuthMode = (env, production) => {
  const configured = firstValue(env.AUTH_MODE)?.toLowerCase();
  if (configured) return configured;
  return production ? "local" : "demo";
};

const parseTrustProxy = (value) => {
  const raw = firstValue(value);
  if (!raw) return false;
  const normalized = raw.toLowerCase();
  if (normalized === "false" || normalized === "0") return false;
  if (normalized === "true") return true;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
};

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
  const upstreamDataMode =
    firstValue(env.UPSTREAM_DATA_MODE)?.toLowerCase() || (production ? "" : "mock");
  const authMode = parseAuthMode(env, production);

  return {
    nodeEnv,
    production,
    version: firstValue(env.APP_VERSION) || "1.1.0",
    host: firstValue(env.HOST, env.SERVER_HOST) || "127.0.0.1",
    port: positiveInt(env.PORT, 4326, { min: 1, max: 65535 }),
    dbPath: firstValue(env.ENERGY_DB_PATH) || "",
    shutdownTimeoutMs: positiveInt(env.SHUTDOWN_TIMEOUT_MS, 10_000, { min: 1000, max: 60_000 }),
    logRequests: String(env.LOG_REQUESTS || "true").toLowerCase() !== "false",
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    upstreamDataMode,
    auth: {
      mode: authMode,
      allowDemoHeader: String(env.AUTH_ALLOW_DEMO_HEADER || "false").toLowerCase() === "true",
      cookieName: firstValue(env.AUTH_COOKIE_NAME) || "energy_ops_session",
      cookieSecure: parseCookieSecure(env.AUTH_COOKIE_SECURE),
      sessionTtlHours: positiveInt(env.AUTH_SESSION_TTL_HOURS, 12, { min: 1, max: 720 }),
      proxyUserHeader: (firstValue(env.AUTH_PROXY_USER_HEADER) || "x-auth-proxy-user").toLowerCase(),
      proxySecretHeader: (firstValue(env.AUTH_PROXY_SECRET_HEADER) || "x-auth-proxy-secret").toLowerCase(),
      proxySharedSecret: firstValue(env.AUTH_PROXY_SHARED_SECRET) || "",
    },
    rateLimit: {
      enabled: String(env.RATE_LIMIT_ENABLED || "true").toLowerCase() !== "false",
      windowMs: positiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000, { min: 1000, max: 3_600_000 }),
      agentMax: positiveInt(env.AGENT_RATE_LIMIT_MAX, 30, { min: 1, max: 10_000 }),
      approvalMax: positiveInt(env.APPROVAL_RATE_LIMIT_MAX, 60, { min: 1, max: 10_000 }),
      loginMax: positiveInt(env.LOGIN_RATE_LIMIT_MAX, 10, { min: 1, max: 1000 }),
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
    upstreamResilience: {
      failureThreshold: positiveInt(env.UPSTREAM_FAILURE_THRESHOLD, 5, { min: 1, max: 100 }),
      resetTimeoutMs: positiveInt(env.UPSTREAM_CIRCUIT_RESET_MS, 30_000, { min: 100, max: 600_000 }),
      maxRetries: positiveInt(env.UPSTREAM_MAX_RETRIES, 0, { min: 0, max: 5 }),
      retryBaseMs: positiveInt(env.UPSTREAM_RETRY_BASE_MS, 200, { min: 1, max: 10_000 }),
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
    trust_proxy: config.trustProxy || false,
    upstream_data_mode: config.upstreamDataMode || null,
    auth: {
      mode: config.auth?.mode || "demo",
      allow_demo_header: Boolean(config.auth?.allowDemoHeader),
      session_ttl_hours: config.auth?.sessionTtlHours || 12,
      cookie_secure: config.auth?.cookieSecure ?? "auto",
    },
    rate_limit: {
      enabled: config.rateLimit.enabled,
      window_ms: config.rateLimit.windowMs,
      agent_max: config.rateLimit.agentMax,
      approval_max: config.rateLimit.approvalMax,
      login_max: config.rateLimit.loginMax,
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
    upstream_resilience: {
      failure_threshold: config.upstreamResilience?.failureThreshold ?? 5,
      reset_timeout_ms: config.upstreamResilience?.resetTimeoutMs ?? 30_000,
      max_retries: config.upstreamResilience?.maxRetries ?? 0,
      retry_base_ms: config.upstreamResilience?.retryBaseMs ?? 200,
    },
  };
}

export function validateConfig(config, env = process.env) {
  const errors = [];
  const warnings = [];

  if (config.llm.wireApi !== "chat_completions") {
    errors.push("LLM_WIRE_API 当前仅支持 chat_completions。");
  }
  if (!["demo", "local", "proxy"].includes(config.auth?.mode)) {
    errors.push("AUTH_MODE 仅支持 demo、local、proxy。");
  }
  if (!["mock", "client"].includes(config.upstreamDataMode)) {
    errors.push(
      config.upstreamDataMode === ""
        ? "生产环境必须显式配置 UPSTREAM_DATA_MODE=mock 或 client。"
        : "UPSTREAM_DATA_MODE 仅支持 mock（本地模拟上游）或 client（甲方业务 API）。",
    );
  }
  const upstreamUrlEnvs = [
    ["ASSET_API_BASE_URL", env.ASSET_API_BASE_URL],
    ["SCADA_API_BASE_URL", env.SCADA_API_BASE_URL],
    ["ALGORITHM_API_BASE_URL", env.ALGORITHM_API_BASE_URL],
    ["WORKORDER_API_BASE_URL", env.WORKORDER_API_BASE_URL],
  ];
  for (const [name, value] of upstreamUrlEnvs) {
    const raw = firstValue(value);
    if (!raw) continue;
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      errors.push(`${name} 不是合法的 URL。`);
      continue;
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      errors.push(`${name} 仅支持 http 或 https 协议。`);
    }
    if (config.production && parsed.protocol === "http:" && parsed.hostname !== "mock-upstream") {
      warnings.push(`${name} 在生产环境使用明文 HTTP，请确认处于受控内网或验收环境。`);
    }
  }
  if (config.production || config.upstreamDataMode === "client") {
    const requirementContext = config.production ? "生产环境" : "client 模式";
    const requirements = [
      ["资产台账", "ASSET_API_BASE_URL", "ASSET_API_TOKEN"],
      ["SCADA", "SCADA_API_BASE_URL", "SCADA_API_TOKEN"],
      ["算法服务", "ALGORITHM_API_BASE_URL", "ALGORITHM_API_TOKEN"],
      ["工单系统", "WORKORDER_API_BASE_URL", "WORKORDER_API_TOKEN"],
    ];
    for (const [service, baseEnv, tokenEnv] of requirements) {
      if (!firstValue(env[baseEnv])) {
        errors.push(`${requirementContext}必须为${service}显式配置 ${baseEnv}。`);
      }
      if (!firstValue(env[tokenEnv])) {
        errors.push(`${requirementContext}必须为${service}显式配置 ${tokenEnv}。`);
      }
    }
  }
  if (config.production) {
    if (!config.llm.enabled) {
      errors.push("生产环境必须配置 LLM_API_KEY（或 SUIXU_API_KEY）以启用目标模型。");
    }
    if (!env.ENERGY_DB_PATH) {
      warnings.push("未配置 ENERGY_DB_PATH，数据库将写入应用目录下的 data/。");
    }
    if (env.ALLOW_DETERMINISTIC_FALLBACK === "false" && !config.llm.enabled) {
      errors.push("关闭确定性降级时也必须配置 LLM。");
    }
    if (config.auth?.mode === "demo" && !config.auth.allowDemoHeader) {
      errors.push(
        "生产环境禁止使用可伪造的演示身份头 x-user-id；仅隔离验收时可显式设置 AUTH_ALLOW_DEMO_HEADER=true。",
      );
    }
    if (config.auth?.mode === "proxy" && (!config.auth.proxySharedSecret || config.auth.proxySharedSecret.length < 24)) {
      errors.push("AUTH_MODE=proxy 时必须配置至少 24 个字符的 AUTH_PROXY_SHARED_SECRET。");
    }
    if (config.auth?.mode === "local" && config.auth.cookieSecure === false) {
      warnings.push("生产环境已关闭安全 Cookie；请仅在受控 HTTP 验收环境使用，正式环境应启用 HTTPS。");
    }
    if (config.auth?.mode === "demo" && config.auth.allowDemoHeader) {
      warnings.push("生产环境已显式启用演示身份头 x-user-id，仅可用于隔离验收，不得暴露到公网。");
    }
    if (config.upstreamDataMode === "mock") {
      warnings.push("当前为模拟上游模式（UPSTREAM_DATA_MODE=mock）：业务数据来自本地合成数据，不得表述为真实电站或甲方生产数据。");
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
