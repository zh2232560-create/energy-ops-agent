import crypto from "node:crypto";
import { createOpsAgent } from "../server/agent.js";
import { loadConfig } from "../server/config.js";
import { openDatabase, parseUser } from "../server/db.js";
import { createLlmClient } from "../server/llm-client.js";
import { startMockUpstream } from "../server/mock-upstream-server.js";
import { createToolRegistry } from "../server/tool-registry.js";
import { createUpstreamClient } from "../server/upstream-client.js";

const config = loadConfig(process.env);
if (!config.llm.enabled) {
  console.error(
    JSON.stringify({
      ok: false,
      error_code: "LLM_NOT_CONFIGURED",
      message: "请通过进程环境注入 LLM_API_KEY。",
    }),
  );
  process.exit(1);
}

let mock;
let db;
try {
  mock = await startMockUpstream({ port: 0 });
  db = openDatabase(":memory:");
  const upstream = createUpstreamClient({ baseUrls: mock.urls });
  const registry = createToolRegistry(db, { upstream });
  const llm = createLlmClient(config.llm);
  const agent = createOpsAgent(db, registry, { llm });
  const user = parseUser(db.prepare("SELECT * FROM users WHERE id = ?").get("u_operator"));
  const requestId = `req_llm_smoke_${crypto.randomUUID()}`;
  const result = await agent.run(
    user,
    "查询 INV-A01 的实时功率、活动告警和候选诊断原因",
    { requestId },
  );
  const ok = Boolean(
    result.ok === true &&
      result.mode === "llm-tool-agent" &&
      result.llm?.attempted === true &&
      result.llm?.ok === true &&
      Array.isArray(result.tool_trace) &&
      result.tool_trace.length > 0,
  );
  console.log(
    JSON.stringify(
      {
        ok,
        mode: result.mode,
        configured_model: config.llm.model,
        returned_model: result.context?.llm?.model || result.llm?.model || null,
        wire_api: config.llm.wireApi,
        tool_calls: Array.isArray(result.tool_trace) ? result.tool_trace.length : 0,
        answer_chars: typeof result.answer === "string" ? result.answer.length : 0,
        llm_attempted: result.llm?.attempted ?? null,
        llm_ok: result.llm?.ok ?? null,
        fallback: result.llm?.fallback ?? null,
        error_code: result.llm?.error_code || null,
      },
      null,
      2,
    ),
  );
  if (!ok) process.exitCode = 1;
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      error_code: error?.code || "LLM_SMOKE_FAILED",
      http_status: error?.httpStatus ?? null,
    }),
  );
  process.exitCode = 1;
} finally {
  db?.close();
  await mock?.close();
}
