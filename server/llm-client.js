import crypto from "node:crypto";

export class LlmError extends Error {
  constructor(code, message, { httpStatus = 502, retryable = false } = {}) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryable = retryable;
  }
}

const clip = (value, max = 300) => {
  const text = String(value || "").replaceAll(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
};

export function createLlmClient(config = {}, { fetchImpl = fetch } = {}) {
  const enabled = Boolean(config.enabled && config.apiKey && config.baseUrl && config.model);
  const model = config.model || "";
  const baseUrl = String(config.baseUrl || "").replace(/\/+$/, "");
  const wireApi = config.wireApi || "chat_completions";
  const timeoutMs = Number(config.timeoutMs) || 120_000;

  const chat = async ({
    messages,
    tools,
    toolChoice = "auto",
    requestId,
    maxTokens = config.maxTokens,
    temperature = config.temperature,
  }) => {
    if (!enabled) {
      throw new LlmError("LLM_NOT_CONFIGURED", "尚未配置可用的 LLM 服务。", {
        httpStatus: 503,
      });
    }
    if (wireApi !== "chat_completions") {
      throw new LlmError("LLM_WIRE_API_UNSUPPORTED", "当前只支持 OpenAI-compatible chat_completions。", {
        httpStatus: 500,
      });
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new LlmError("LLM_INVALID_REQUEST", "LLM 请求缺少 messages。", {
        httpStatus: 500,
      });
    }

    const body = {
      model,
      messages,
      stream: false,
      temperature,
      max_tokens: maxTokens,
    };
    if (Array.isArray(tools) && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = toolChoice;
    }

    let response;
    try {
      response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
          "x-request-id": requestId || crypto.randomUUID(),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError" || error?.name === "AbortError") {
        throw new LlmError("LLM_TIMEOUT", `LLM 接口超过 ${timeoutMs} ms 未响应。`, {
          httpStatus: 504,
          retryable: true,
        });
      }
      throw new LlmError("LLM_UNAVAILABLE", `LLM 接口不可达：${clip(error?.message || "网络错误")}`, {
        httpStatus: 502,
        retryable: true,
      });
    }

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new LlmError("LLM_INVALID_RESPONSE", "LLM 返回了非 JSON 响应。", {
        httpStatus: 502,
      });
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new LlmError("LLM_AUTH_FAILED", "LLM 鉴权失败，请检查服务密钥。", {
          httpStatus: 502,
        });
      }
      if (response.status === 429) {
        throw new LlmError("LLM_RATE_LIMITED", "LLM 服务限流，请稍后重试。", {
          httpStatus: 429,
          retryable: true,
        });
      }
      const upstreamMessage =
        payload?.error?.message || payload?.message || `HTTP ${response.status}`;
      throw new LlmError(
        "LLM_UNAVAILABLE",
        `LLM 服务返回错误：${clip(upstreamMessage)}`,
        {
          httpStatus: response.status >= 500 ? 502 : response.status,
          retryable: response.status >= 500 || response.status === 408,
        },
      );
    }

    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
    const message = choice?.message;
    if (!choice || !message || typeof message !== "object") {
      throw new LlmError("LLM_INVALID_RESPONSE", "LLM 响应缺少 choices[0].message。", {
        httpStatus: 502,
      });
    }
    if (message.content != null && typeof message.content !== "string") {
      throw new LlmError("LLM_INVALID_RESPONSE", "LLM 响应的 message.content 不是文本。", {
        httpStatus: 502,
      });
    }
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (!message.content && toolCalls.length === 0) {
      throw new LlmError("LLM_INVALID_RESPONSE", "LLM 未返回文本内容或工具调用。", {
        httpStatus: 502,
      });
    }

    return {
      model: payload.model || model,
      id: payload.id || null,
      message: {
        role: "assistant",
        content: message.content ?? null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: choice.finish_reason || null,
      usage: normalizeUsage(payload.usage),
    };
  };

  return {
    enabled,
    mode: enabled ? "llm-tool-agent" : "local-deterministic",
    config: {
      enabled,
      baseUrl,
      model,
      wireApi,
      timeoutMs,
      maxToolRounds: Number(config.maxToolRounds) || 6,
      allowFallback: config.allowFallback !== false,
    },
    chat,
  };
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object") return null;
  const numberOrNull = (input) => (Number.isFinite(Number(input)) ? Number(input) : null);
  return {
    prompt_tokens: numberOrNull(value.prompt_tokens),
    completion_tokens: numberOrNull(value.completion_tokens),
    total_tokens: numberOrNull(value.total_tokens),
  };
}
