import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createUpstreamClient } from "../server/upstream-client.js";
import { buildTestRuntime, countRows, getUser } from "./helpers.js";

const workOrderInput = {
  station_id: "ST-PV-01",
  device_id: "d_inv_a01",
  title: "INV-A01 上游数据链路复核",
  description: "核对上游工单创建、审批执行和回查链路，并归档本次验证证据。",
  priority: "medium",
  evidence_refs: ["DIAG-PV-20261225-01"],
};

test("业务数据来自上游 HTTP API，变化立即可见且不读取本地 legacy 业务表", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    const device = mock.state.devices.find((item) => item.id === "d_inv_a01");
    const power = mock.state.telemetry_latest.find(
      (item) => item.device_id === "d_inv_a01" && item.metric === "active_power_kw",
    );
    const diagnosis = mock.state.algorithm_results.find(
      (item) => item.device_id === "d_inv_a01" && item.kind === "diagnosis",
    );
    const order = mock.state.workOrders.find((item) => item.id === "wo_pv_fan");

    device.name = "上游实时台账名称";
    power.value = 1777.7;
    diagnosis.summary = "上游算法服务刚刚更新的候选解释。";
    order.title = "上游工单系统刚刚更新的标题";

    const [asset, realtime, diagnosisResult, workOrder] = await Promise.all([
      registry.execute("asset.get_device", { device_id: "d_inv_a01" }, { user: operator, source: "test" }),
      registry.execute("scada.get_realtime", { device_id: "d_inv_a01" }, { user: operator, source: "test" }),
      registry.execute(
        "algorithm.get_diagnosis",
        { device_id: "d_inv_a01" },
        { user: operator, source: "test" },
      ),
      registry.execute("workorder.get", { work_order_id: "wo_pv_fan" }, { user: operator, source: "test" }),
    ]);

    assert.equal(asset.ok, true);
    assert.equal(asset.result.device.name, "上游实时台账名称");
    assert.equal(
      realtime.result.measurements.find((item) => item.metric === "active_power_kw").value,
      1777.7,
    );
    assert.equal(diagnosisResult.result.result.summary, "上游算法服务刚刚更新的候选解释。");
    assert.equal(workOrder.result.work_order.title, "上游工单系统刚刚更新的标题");

    assert.equal(countRows(db, "devices"), 0);
    assert.equal(countRows(db, "telemetry_latest"), 0);
    assert.equal(countRows(db, "work_orders"), 0);
  } finally {
    await runtime.close();
  }
});

test("审批前上游无工单，批准后创建并可回查；瞬时故障后可安全重试", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const operator = getUser(db, "u_operator");
  const manager = getUser(db, "u_manager");
  try {
    const before = mock.state.workOrders.length;
    const proposal = await registry.execute("workorder.create", workOrderInput, {
      user: operator,
      source: "test",
    });
    assert.equal(proposal.ok, true);
    assert.equal(mock.state.workOrders.length, before);

    mock.injectFault({
      method: "POST",
      pathIncludes: "/api/v1/workorders",
      status: 503,
      code: "WORKORDER_UPSTREAM_DOWN",
      message: "工单系统短时不可用。",
    });
    const failed = await registry.decideProposal(manager, proposal.proposal.id, "approve", "同意创建");
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, "WORKORDER_UPSTREAM_DOWN");
    assert.equal(mock.state.workOrders.length, before);
    const pending = db
      .prepare("SELECT status, execution_claimed_at FROM approval_proposals WHERE id = ?")
      .get(proposal.proposal.id);
    assert.deepEqual({ ...pending }, { status: "pending", execution_claimed_at: null });

    const approved = await registry.decideProposal(manager, proposal.proposal.id, "approve", "重试创建");
    assert.equal(approved.ok, true);
    assert.equal(approved.status, "executed");
    assert.equal(mock.state.workOrders.length, before + 1);
    assert.equal(approved.result.upstream_row_version, 1);

    const fetched = await registry.execute(
      "workorder.get",
      { work_order_id: approved.result.work_order_id },
      { user: operator, source: "test" },
    );
    assert.equal(fetched.ok, true);
    assert.equal(fetched.result.work_order.status, "待接单");
    assert.deepEqual(fetched.result.work_order.evidence_refs, workOrderInput.evidence_refs);
  } finally {
    await runtime.close();
  }
});

test("上游 PATCH 使用版本条件与幂等键：版本递增、重放不重复写入、旧版本返回 409", async () => {
  const runtime = await buildTestRuntime();
  const { db, mock, upstream } = runtime;
  try {
    const order = mock.state.workOrders.find((item) => item.id === "wo_hybrid_inspect");
    const initialVersion = order.row_version;
    const body = {
      assignee_id: "u_engineer",
      assignee_name: "陈砚",
      row_version: initialVersion,
    };
    const first = await upstream.assignWorkOrder(order.id, body, {
      idempotencyKey: "test-assign-idempotent-key",
    });
    assert.equal(first.work_order.row_version, initialVersion + 1);
    assert.equal(first.work_order.status, "处理中");

    const replay = await upstream.assignWorkOrder(order.id, body, {
      idempotencyKey: "test-assign-idempotent-key",
    });
    assert.deepEqual(replay, first);
    assert.equal(order.row_version, initialVersion + 1);

    await assert.rejects(
      upstream.assignWorkOrder(
        order.id,
        { ...body, assignee_id: "u_manager", assignee_name: "周岚" },
        { idempotencyKey: "test-assign-idempotent-key" },
      ),
      (error) => error.code === "IDEMPOTENCY_KEY_REUSED" && error.httpStatus === 409,
    );
    await assert.rejects(
      upstream.updateWorkOrderStatus(
        order.id,
        { status: "待验收", note: "使用过期版本推进状态，应被上游拒绝。", row_version: initialVersion },
        { idempotencyKey: "test-status-stale-version" },
      ),
      (error) => error.code === "TARGET_VERSION_CHANGED" && error.httpStatus === 409,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM work_orders").get().count, 0);
  } finally {
    await runtime.close();
  }
});

test("上游超时、服务错误、鉴权失败和非法响应均明确报错且不回退假数据", async () => {
  const runtime = await buildTestRuntime({ upstreamOptions: { timeoutMs: 100 } });
  const { db, registry, mock } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    mock.injectFault({
      method: "GET",
      pathIncludes: "/devices/d_inv_a01/realtime",
      status: 503,
      code: "SCADA_MAINTENANCE",
      message: "SCADA 网关维护中。",
    });
    const serviceError = await registry.execute(
      "scada.get_realtime",
      { device_id: "d_inv_a01" },
      { user: operator, source: "test" },
    );
    assert.equal(serviceError.ok, false);
    assert.equal(serviceError.error.code, "SCADA_MAINTENANCE");
    assert.equal(serviceError.httpStatus, 502);
    assert.equal(serviceError.result, undefined);

    mock.injectFault({
      method: "GET",
      pathIncludes: "/devices/d_inv_a01/realtime",
      delayMs: 180,
    });
    const timeout = await registry.execute(
      "scada.get_realtime",
      { device_id: "d_inv_a01" },
      { user: operator, source: "test" },
    );
    assert.equal(timeout.ok, false);
    assert.equal(timeout.error.code, "UPSTREAM_TIMEOUT");
    assert.equal(timeout.httpStatus, 504);

    const wrongToken = createUpstreamClient({
      baseUrls: mock.urls,
      tokens: { assets: "wrong-token" },
      timeoutMs: 500,
    });
    await assert.rejects(wrongToken.listStations(), (error) => error.code === "ASSET_AUTH_FAILED");

    let responseMode = "bad-json";
    const malformed = http.createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(responseMode === "bad-json" ? "not-json" : JSON.stringify({ ok: true, data: {} }));
    });
    await new Promise((resolve) => malformed.listen(0, "127.0.0.1", resolve));
    const malformedRoot = `http://127.0.0.1:${malformed.address().port}`;
    const baseUrls = {
      assets: `${malformedRoot}/assets`,
      scada: `${malformedRoot}/scada`,
      algorithms: `${malformedRoot}/algorithms`,
      workorders: `${malformedRoot}/workorders`,
    };
    const invalidClient = createUpstreamClient({ baseUrls, timeoutMs: 500 });
    await assert.rejects(
      invalidClient.listStations(),
      (error) => error.code === "UPSTREAM_INVALID_RESPONSE" && error.httpStatus === 502,
    );
    responseMode = "missing-array";
    await assert.rejects(
      invalidClient.listStations(),
      (error) => error.code === "UPSTREAM_INVALID_RESPONSE" && error.httpStatus === 502,
    );
    await new Promise((resolve) => malformed.close(resolve));

    const errors = db
      .prepare("SELECT tool_name, outcome, metadata_json FROM audit_log WHERE tool_name = ? AND outcome = 'error'")
      .all("scada.get_realtime");
    assert.equal(errors.length, 2);
    assert.ok(errors.some((row) => JSON.parse(row.metadata_json).code === "SCADA_MAINTENANCE"));
    assert.ok(errors.some((row) => JSON.parse(row.metadata_json).code === "UPSTREAM_TIMEOUT"));
  } finally {
    await runtime.close();
  }
});

test("上游接口正确传递筛选参数、请求 ID、鉴权、幂等键与版本条件", async () => {
  const runtime = await buildTestRuntime();
  const { upstream, mock } = runtime;
  try {
    await upstream.getRealtime(
      {
        deviceId: "d_inv_a01",
        metrics: ["active_power_kw", "irradiance_wm2"],
      },
      { requestId: "req_upstream_params_001" },
    );
    await upstream.getHistory(
      {
        deviceId: "d_inv_a01",
        metric: "active_power_kw",
        windowMinutes: 45,
      },
      { requestId: "req_upstream_params_001" },
    );
    await upstream.getAlarms(
      { deviceId: "d_inv_a01", includeCleared: false },
      { requestId: "req_upstream_params_001" },
    );
    await upstream.listWorkOrders(
      {
        stationId: "ST-PV-01",
        deviceId: "d_inv_a01",
        status: "处理中",
      },
      { requestId: "req_upstream_params_001" },
    );

    const created = await upstream.createWorkOrder(
      {
        ...workOrderInput,
        created_by: "u_operator",
      },
      {
        requestId: "req_upstream_params_001",
        idempotencyKey: "create-order-v1",
      },
    );
    assert.equal(created.work_order.status, "待接单");

    const order = mock.state.workOrders.find(
      (item) => item.id === "wo_hybrid_inspect",
    );
    await upstream.assignWorkOrder(
      order.id,
      {
        assignee_id: "u_engineer",
        assignee_name: "陈砚",
        row_version: order.row_version,
      },
      {
        requestId: "req_upstream_params_001",
        idempotencyKey: "assign-order-v1",
      },
    );

    const matching = mock.requestLog.filter(
      (entry) => entry.request_id === "req_upstream_params_001",
    );
    assert.ok(matching.length >= 6);
    assert.ok(matching.every((entry) => entry.has_authorization === true));

    const parse = (entry) => new URL(entry.url, mock.root);
    const realtime = matching.find(
      (entry) =>
        entry.method === "GET" &&
        entry.url.includes("/api/v1/scada/devices/d_inv_a01/realtime"),
    );
    assert.equal(
      parse(realtime).searchParams.get("metrics"),
      "active_power_kw,irradiance_wm2",
    );

    const history = matching.find((entry) => entry.url.includes("/history"));
    assert.equal(parse(history).searchParams.get("metric"), "active_power_kw");
    assert.equal(parse(history).searchParams.get("window_minutes"), "45");

    const alarms = matching.find((entry) => entry.url.includes("/alarms"));
    assert.equal(parse(alarms).searchParams.get("status"), "active");

    const list = matching.find(
      (entry) =>
        entry.method === "GET" && parse(entry).pathname === "/api/v1/workorders",
    );
    assert.equal(parse(list).searchParams.get("station_id"), "ST-PV-01");
    assert.equal(parse(list).searchParams.get("device_id"), "d_inv_a01");
    assert.equal(parse(list).searchParams.get("status"), "处理中");

    const create = matching.find(
      (entry) =>
        entry.method === "POST" && parse(entry).pathname === "/api/v1/workorders",
    );
    assert.equal(create.has_idempotency_key, true);
    assert.equal(create.has_if_match, false);

    const assign = matching.find(
      (entry) =>
        entry.method === "PATCH" &&
        entry.url.includes(`/api/v1/workorders/${order.id}/assign`),
    );
    assert.equal(assign.has_idempotency_key, true);
    assert.equal(assign.has_if_match, true);
  } finally {
    await runtime.close();
  }
});
