import assert from "node:assert/strict";
import test from "node:test";
import { buildTestRuntime, countRows, getUser } from "./helpers.js";

test("实时量必须来自注册工具，且电站范围外访问被拒绝并审计", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    const realtime = await registry.execute(
      "scada.get_realtime",
      { device_id: "d_inv_a01" },
      { user: operator, source: "test" },
    );
    assert.equal(realtime.ok, true);
    assert.equal(realtime.result.source_system, "DEMO-SCADA-SIM");
    assert.equal(realtime.result.simulated, true);
    const activePower = realtime.result.measurements.find((row) => row.metric === "active_power_kw");
    assert.equal(activePower.value, 1642.8);
    assert.ok(Date.now() - Date.parse(activePower.observed_at) < 5 * 60_000);

    const denied = await registry.execute(
      "asset.list_devices",
      { station_id: "ST-HYBRID-01" },
      { user: operator, source: "test" },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.status, "denied");
    assert.equal(denied.error.code, "STATION_OUT_OF_SCOPE");

    const audit = db
      .prepare(
        "SELECT outcome, tool_name, metadata_json FROM audit_log WHERE tool_name = ? ORDER BY id DESC LIMIT 1",
      )
      .get("asset.list_devices");
    assert.equal(audit.outcome, "denied");
    assert.equal(JSON.parse(audit.metadata_json).code, "STATION_OUT_OF_SCOPE");
  } finally {
    await runtime.close();
  }
});

test("严格 schema 拒绝额外字段，未注册工具无法执行", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    const invalid = await registry.execute(
      "scada.get_realtime",
      { device_id: "d_inv_a01", unexpected: "should-be-rejected" },
      { user: operator, source: "test" },
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, "INVALID_ARGUMENTS");

    const unknown = await registry.execute(
      "shell.exec",
      { command: "whoami" },
      { user: operator, source: "test" },
    );
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, "TOOL_NOT_REGISTERED");
  } finally {
    await runtime.close();
  }
});

test("写工具只创建 pending 提案，不直接改变工单、设备或控制表", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    const before = {
      upstreamOrders: mock.state.workOrders.length,
      localOrders: countRows(db, "work_orders"),
      controls: countRows(db, "control_actions"),
      proposals: countRows(db, "approval_proposals"),
      device: {
        row_version: mock.state.devices.find((item) => item.id === "d_inv_a01").row_version,
        status: mock.state.devices.find((item) => item.id === "d_inv_a01").status,
      },
    };
    const created = await registry.execute(
      "workorder.create",
      {
        station_id: "ST-PV-01",
        device_id: "d_inv_a01",
        title: "INV-A01 低功率异常现场复核",
        description: "核对 3# MPPT 采样、组串连接器与现场红外热像，完成后回填复测结果。",
        priority: "high",
        evidence_refs: ["DIAG-PV-20261225-01", "ALM-PV-2601"],
      },
      { user: operator, source: "test" },
    );
    assert.equal(created.ok, true);
    assert.equal(created.status, "pending_approval");
    assert.equal(created.proposal.status, "pending");
    assert.equal(mock.state.workOrders.length, before.upstreamOrders);
    assert.equal(countRows(db, "work_orders"), before.localOrders);
    assert.equal(countRows(db, "control_actions"), before.controls);
    assert.equal(countRows(db, "approval_proposals"), before.proposals + 1);
    const device = mock.state.devices.find((item) => item.id === "d_inv_a01");
    assert.deepEqual({ row_version: device.row_version, status: device.status }, before.device);
  } finally {
    await runtime.close();
  }
});

test("知识检索返回版本与章节，并明确区分原创 SOP 和公开参考", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    const sop = await registry.execute(
      "knowledge.search",
      { query: "储能 电池簇 温差 SoC 排查 SOP", source_kind: "original_demo", top_k: 3 },
      { user: operator, source: "test" },
    );
    assert.equal(sop.ok, true);
    assert.ok(sop.result.matches.length >= 1);
    assert.ok(sop.result.matches.every((item) => item.source_kind === "original_demo"));
    assert.ok(sop.result.matches.every((item) => item.document_id && item.version && item.section));

    const publicRef = await registry.execute(
      "knowledge.search",
      { query: "SunSpec 713 SoC SoH WHAvail", source_kind: "public_reference", top_k: 3 },
      { user: operator, source: "test" },
    );
    assert.equal(publicRef.ok, true);
    assert.ok(publicRef.result.matches.length >= 1);
    assert.equal(publicRef.result.matches[0].document_id, "SUNSPEC-713");
    assert.equal(publicRef.result.matches[0].source_kind, "public_reference");
    assert.match(publicRef.result.matches[0].snippet, /WHAvail = WHRtg \* SoC \* SoH/);

    const sources = await registry.execute("sources.list", {}, { user: operator, source: "test" });
    assert.equal(sources.ok, true);
    const kinds = new Set(sources.result.documents.map((doc) => doc.source_kind));
    assert.deepEqual([...kinds].sort(), ["original_demo", "public_reference"]);
  } finally {
    await runtime.close();
  }
});

