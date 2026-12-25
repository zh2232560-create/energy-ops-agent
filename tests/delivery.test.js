import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, validateConfig } from "../server/config.js";
import { startMockUpstream } from "../server/mock-upstream-server.js";
import { createUpstreamClient } from "../server/upstream-client.js";
import { buildMemoryApp, startTestServer } from "./helpers.js";

test("client 数据模式下会话、健康检查和 Agent 均不标记为模拟数据", async () => {
  const config = loadConfig({
    NODE_ENV: "development",
    UPSTREAM_DATA_MODE: "client",
    AUTH_MODE: "demo",
    RATE_LIMIT_ENABLED: "false",
  });
  const instance = await buildMemoryApp({ config });
  const client = await startTestServer(instance);
  try {
    const health = await client.request("/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.payload.upstream_data_mode, "client");
    assert.equal(health.payload.simulated, false);
    assert.equal(health.payload.physical_control_enabled, false);

    const session = await client.request("/api/session");
    assert.equal(session.status, 200);
    assert.equal(session.payload.environment.upstream_data_mode, "client");
    assert.equal(session.payload.environment.simulated, false);
    assert.equal(session.payload.environment.physical_control_enabled, false);

    const result = await client.request("/api/agent", {
      method: "POST",
      body: { message: "查看宣城光伏未来 4 小时功率预测和当前实时出力。" },
    });
    assert.equal(result.status, 200);
    assert.equal(result.payload.context.data_mode, "client");
    assert.equal(result.payload.context.simulated, false);
  } finally {
    await client.close();
  }
});

test("client 模式在非生产环境也拒绝缺失的上游地址和令牌", () => {
  const env = {
    NODE_ENV: "development",
    UPSTREAM_DATA_MODE: "client",
  };
  const result = validateConfig(loadConfig(env), env);
  assert.equal(result.ok, false);
  for (const name of [
    "ASSET_API_BASE_URL",
    "ASSET_API_TOKEN",
    "SCADA_API_BASE_URL",
    "SCADA_API_TOKEN",
    "ALGORITHM_API_BASE_URL",
    "ALGORITHM_API_TOKEN",
    "WORKORDER_API_BASE_URL",
    "WORKORDER_API_TOKEN",
  ]) {
    assert.ok(result.errors.some((item) => item.includes(name)), `expected error for ${name}`);
  }
});

test("mock 上游状态文件在重启后保留工单和幂等结果", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "energy-ops-mock-state-"));
  const statePath = path.join(directory, "state.json");
  const input = {
    station_id: "ST-PV-01",
    device_id: "d_inv_a01",
    title: "重启持久化验证工单",
    description: "验证 mock 上游容器重启后工单与幂等记录仍可恢复。",
    priority: "medium",
    evidence_refs: ["DIAG-PV-PERSIST-01"],
    created_by: "u_operator",
  };

  let first;
  let second;
  try {
    first = await startMockUpstream({ statePath });
    const firstClient = createUpstreamClient({ baseUrls: first.urls });
    const created = await firstClient.createWorkOrder(input, {
      idempotencyKey: "persist-create-order-v1",
    });
    assert.equal(created.work_order.title, input.title);
    const createdId = created.work_order.id;
    await first.close();
    first = null;

    assert.equal(fs.existsSync(statePath), true);
    second = await startMockUpstream({ statePath });
    const restartedAt = Date.now();
    const restored = second.state.workOrders.find((item) => item.id === createdId);
    assert.ok(restored);
    assert.equal(restored.title, input.title);
    const freshTelemetry = second.state.telemetry_latest.find(
      (row) => row.device_id === "d_inv_a01" && row.metric === "active_power_kw",
    );
    assert.ok(freshTelemetry);
    assert.ok(
      Date.parse(freshTelemetry.observed_at) >= restartedAt - 5_000,
      "restored mock telemetry should be refreshed at startup",
    );

    const secondClient = createUpstreamClient({ baseUrls: second.urls });
    const replay = await secondClient.createWorkOrder(input, {
      idempotencyKey: "persist-create-order-v1",
    });
    assert.equal(replay.work_order.id, createdId);
    assert.equal(
      second.state.workOrders.filter((item) => item.title === input.title).length,
      1,
    );
  } finally {
    if (first) await first.close();
    if (second) await second.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("上游连续失败触发熔断，等待窗口后探测成功并恢复", async () => {
  const mock = await startMockUpstream();
  try {
    mock.injectFault({
      method: "GET",
      pathIncludes: "/api/v1/assets/stations",
      status: 503,
      code: "ASSET_DOWN_1",
      message: "资产服务首次故障。",
    });
    mock.injectFault({
      method: "GET",
      pathIncludes: "/api/v1/assets/stations",
      status: 503,
      code: "ASSET_DOWN_2",
      message: "资产服务第二次故障。",
    });
    let clock = 1_000_000;
    const client = createUpstreamClient({
      baseUrls: mock.urls,
      timeoutMs: 500,
      now: () => clock,
      resilience: {
        failureThreshold: 2,
        resetTimeoutMs: 100,
        maxRetries: 0,
        retryBaseMs: 1,
      },
    });

    await assert.rejects(client.listStations(), (error) => error.code === "ASSET_DOWN_1");
    await assert.rejects(client.listStations(), (error) => error.code === "ASSET_DOWN_2");
    assert.equal(client.getStatus().services.assets.state, "open");

    await assert.rejects(
      client.listStations(),
      (error) => error.code === "UPSTREAM_CIRCUIT_OPEN" && error.httpStatus === 503,
    );

    clock += 101;
    const stations = await client.listStations();
    assert.ok(stations.length > 0);
    assert.equal(client.getStatus().services.assets.state, "closed");
  } finally {
    await mock.close();
  }
});
