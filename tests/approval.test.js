import assert from "node:assert/strict";
import test from "node:test";
import { buildTestRuntime, countRows, getUser } from "./helpers.js";

const workOrderInput = {
  station_id: "ST-PV-01",
  device_id: "d_inv_a01",
  title: "INV-A01 低功率异常现场复核",
  description: "核对 3# MPPT 采样、组串连接器与现场红外热像，完成后回填复测结果。",
  priority: "high",
  evidence_refs: ["DIAG-PV-20261225-01", "ALM-PV-2601"],
};

test("审批权限与职责分离：普通身份不可审批，申请人不可自批", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const operator = getUser(db, "u_operator");
  const manager = getUser(db, "u_manager");
  const auditor = getUser(db, "u_auditor");
  try {
    const created = await registry.execute("workorder.create", workOrderInput, {
      user: operator,
      source: "test",
    });
    const id = created.proposal.id;

    const noPermission = await registry.decideProposal(operator, id, "approve", "尝试自批");
    assert.equal(noPermission.ok, false);
    assert.equal(noPermission.error.code, "APPROVAL_PERMISSION_DENIED");

    const auditorDecision = await registry.decideProposal(auditor, id, "approve", "只读审计员尝试审批");
    assert.equal(auditorDecision.ok, false);
    assert.equal(auditorDecision.error.code, "APPROVAL_PERMISSION_DENIED");

    const own = await registry.execute("workorder.create", workOrderInput, {
      user: manager,
      source: "test",
    });
    const selfApproval = await registry.decideProposal(manager, own.proposal.id, "approve", "自批");
    assert.equal(selfApproval.ok, false);
    assert.equal(selfApproval.error.code, "SELF_APPROVAL_FORBIDDEN");

    const before = mock.state.workOrders.length;
    const approved = await registry.decideProposal(manager, id, "approve", "同意安排现场检查");
    assert.equal(approved.ok, true);
    assert.equal(approved.status, "executed");
    assert.equal(approved.result.status, "待接单");
    assert.equal(mock.state.workOrders.length, before + 1);
    assert.equal(
      mock.state.workOrders.find((order) => order.id === approved.result.work_order_id)?.status,
      "待接单",
    );

    const repeat = await registry.decideProposal(manager, id, "approve", "重复审批");
    assert.equal(repeat.ok, false);
    assert.equal(repeat.error.code, "PROPOSAL_NOT_PENDING");
  } finally {
    await runtime.close();
  }
});

test("审批时校验提案有效期与对象版本", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const operator = getUser(db, "u_operator");
  const manager = getUser(db, "u_manager");
  try {
    const expiredProposal = await registry.execute("workorder.create", workOrderInput, {
      user: operator,
      source: "test",
    });
    db.prepare("UPDATE approval_proposals SET expires_at = ? WHERE id = ?").run(
      new Date(Date.now() - 60_000).toISOString(),
      expiredProposal.proposal.id,
    );
    const expired = await registry.decideProposal(manager, expiredProposal.proposal.id, "approve", "过期测试");
    assert.equal(expired.ok, false);
    assert.equal(expired.error.code, "PROPOSAL_EXPIRED");
    assert.equal(
      db.prepare("SELECT status FROM approval_proposals WHERE id = ?").get(expiredProposal.proposal.id).status,
      "expired",
    );

    const versionProposal = await registry.execute("workorder.create", workOrderInput, {
      user: operator,
      source: "test",
    });
    mock.state.devices.find((item) => item.id === "d_inv_a01").row_version += 1;
    const ordersBefore = mock.state.workOrders.length;
    const versionChanged = await registry.decideProposal(
      manager,
      versionProposal.proposal.id,
      "approve",
      "版本变化测试",
    );
    assert.equal(versionChanged.ok, false);
    assert.equal(versionChanged.error.code, "TARGET_VERSION_CHANGED");
    assert.equal(mock.state.workOrders.length, ordersBefore);
  } finally {
    await runtime.close();
  }
});

test("控制提案批准后只写隔离模拟网关，并校验实时数据新鲜度", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const manager = getUser(db, "u_manager");
  try {
    const approved = await registry.decideProposal(manager, "AP-DEMO-002", "approve", "同意模拟验证");
    assert.equal(approved.ok, true);
    assert.equal(approved.result.gateway_status, "simulated_queued");
    assert.equal(approved.result.simulated, true);
    assert.equal(approved.result.physical_device_affected, false);

    const action = db.prepare("SELECT * FROM control_actions WHERE proposal_id = 'AP-DEMO-002'").get();
    assert.equal(action.gateway_status, "simulated_queued");
    assert.equal(action.simulated, 1);
    assert.equal(action.approved_by, "u_manager");
    assert.equal(action.requested_by, "u_operator");

    const operator = getUser(db, "u_operator");
    const pending = await registry.execute(
      "control.request",
      {
        device_id: "d_bat_02",
        action: "stop_charge",
        value_pct: null,
        duration_min: 20,
        reason: "BAT-CL-02 温差扩大，申请在模拟网关中临时停止充电并等待现场核验。",
        evidence_refs: ["DIAG-ESS-20261225-01", "ALM-ESS-2602"],
      },
      { user: operator, source: "test" },
    );
    assert.equal(pending.ok, true);
    for (const row of mock.state.telemetry_latest.filter((item) => item.device_id === "d_bat_02")) {
      row.observed_at = new Date(Date.now() - 20 * 60_000).toISOString();
    }

    const stale = await registry.decideProposal(manager, pending.proposal.id, "approve", "数据过期测试");
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, "DATA_STALE");
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM control_actions WHERE proposal_id = ?").get(pending.proposal.id).count,
      0,
    );
  } finally {
    await runtime.close();
  }
});

test("工单指派与状态流转经审批执行，完成后不可再次指派或流转", async () => {
  const runtime = await buildTestRuntime();
  const { db, registry, mock } = runtime;
  const engineer = getUser(db, "u_engineer");
  const manager = getUser(db, "u_manager");
  try {
    const invalid = await registry.execute(
      "workorder.update_status",
      {
        work_order_id: "wo_hybrid_inspect",
        status: "待验收",
        note: "试图跳过处理阶段直接进入待验收，应被状态机拒绝。",
      },
      { user: engineer, source: "test" },
    );
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, "INVALID_STATUS_TRANSITION");

    const assign = await registry.execute(
      "workorder.assign",
      {
        work_order_id: "wo_hybrid_inspect",
        assignee_id: "u_engineer",
        note: "按月度巡检计划指派给陈砚执行现场红外测温。",
      },
      { user: engineer, source: "test" },
    );
    assert.equal(assign.ok, true);
    const assigned = await registry.decideProposal(manager, assign.proposal.id, "approve", "同意指派");
    assert.equal(assigned.ok, true);
    assert.equal(assigned.result.assignee, "陈砚");
    assert.equal(assigned.result.status, "处理中");

    for (const status of ["待验收", "已完成"]) {
      const proposal = await registry.execute(
        "workorder.update_status",
        {
          work_order_id: "wo_hybrid_inspect",
          status,
          note:
            status === "待验收"
              ? "现场已完成端子与直流汇流箱红外测温，回填温度数据并申请验收。"
              : "验收通过，复测无异常，处理措施与测温记录已归档。",
        },
        { user: engineer, source: "test" },
      );
      assert.equal(proposal.ok, true, `${status} proposal should be pending`);
      const approved = await registry.decideProposal(manager, proposal.proposal.id, "approve", `同意${status}`);
      assert.equal(approved.ok, true);
      assert.equal(approved.result.status, status);
    }
    const closed = mock.state.workOrders.find((item) => item.id === "wo_hybrid_inspect");
    assert.equal(closed.status, "已完成");
    assert.ok(closed.closed_at);
    assert.match(closed.description, /闭环记录/);

    const reassignClosed = await registry.execute(
      "workorder.assign",
      {
        work_order_id: "wo_hybrid_inspect",
        assignee_id: "u_engineer",
        note: "已完成工单不应再次指派负责人。",
      },
      { user: engineer, source: "test" },
    );
    assert.equal(reassignClosed.ok, false);
    assert.equal(reassignClosed.error.code, "INVALID_STATUS_TRANSITION");

    const reopen = await registry.execute(
      "workorder.update_status",
      {
        work_order_id: "wo_hybrid_inspect",
        status: "处理中",
        note: "已完成工单不应被重新打开处理。",
      },
      { user: engineer, source: "test" },
    );
    assert.equal(reopen.ok, false);
    assert.equal(reopen.error.code, "INVALID_STATUS_TRANSITION");
  } finally {
    await runtime.close();
  }
});

