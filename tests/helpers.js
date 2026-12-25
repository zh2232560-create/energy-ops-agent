import { openDatabase, parseUser } from "../server/db.js";
import { createServer } from "../server/index.js";
import { createOpsAgent } from "../server/agent.js";
import { startMockUpstream } from "../server/mock-upstream-server.js";
import { createToolRegistry } from "../server/tool-registry.js";
import { createUpstreamClient } from "../server/upstream-client.js";

function upstreamFor(mock, options = {}) {
  return createUpstreamClient({
    baseUrls: mock.urls,
    timeoutMs: options.timeoutMs,
  });
}

export async function buildMemoryApp({
  upstreamOptions,
  mockOptions,
  config,
  llm,
  env,
} = {}) {
  const mock = await startMockUpstream({ port: 0, ...mockOptions });
  let instance;
  try {
    instance = createServer({
      dbPath: ":memory:",
      staticDir: null,
      upstream: upstreamFor(mock, upstreamOptions),
      config,
      llm,
      env,
    });
  } catch (error) {
    await mock.close();
    throw error;
  }
  return {
    ...instance,
    mock,
    async close() {
      instance.close();
      await mock.close();
    },
  };
}

export async function buildTestRuntime({
  upstreamOptions,
  mockOptions,
  llm,
} = {}) {
  const mock = await startMockUpstream({ port: 0, ...mockOptions });
  const db = openDatabase(":memory:");
  const upstream = upstreamFor(mock, upstreamOptions);
  const registry = createToolRegistry(db, { upstream });
  const agent = createOpsAgent(db, registry, { llm });
  return {
    mock,
    db,
    upstream,
    registry,
    agent,
    async close() {
      db.close();
      await mock.close();
    },
  };
}

export function getUser(db, id) {
  return parseUser(db.prepare("SELECT * FROM users WHERE id = ?").get(id));
}

export function countRows(db, table) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

export async function startTestServer(instance) {
  const server = await new Promise((resolve, reject) => {
    const listening = instance.app.listen(0, "127.0.0.1", () => resolve(listening));
    listening.on("error", reject);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const request = async (
    path,
    {
      method = "GET",
      userId = "u_operator",
      body,
      rawBody,
      headers = {},
    } = {},
  ) => {
    const requestHeaders = new Headers(headers);
    if (userId !== null) requestHeaders.set("x-user-id", userId);
    if (body !== undefined || rawBody !== undefined) {
      if (!requestHeaders.has("content-type")) {
        requestHeaders.set("content-type", "application/json");
      }
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: requestHeaders,
      body:
        rawBody !== undefined
          ? rawBody
          : body === undefined
            ? undefined
            : JSON.stringify(body),
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    return { status: response.status, payload, text, headers: response.headers };
  };

  const close = async () => {
    await new Promise((resolve) => server.close(resolve));
    await instance.close();
  };

  return { request, close, baseUrl, instance };
}

