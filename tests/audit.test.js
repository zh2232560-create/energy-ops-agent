import assert from "node:assert/strict";
import test from "node:test";
import { appendAudit, openDatabase, verifyAuditChain } from "../server/db.js";

test("审计日志拒绝 UPDATE 与 DELETE，且正常哈希链校验通过", () => {
  const db = openDatabase(":memory:");
  try {
    assert.equal(verifyAuditChain(db).valid, true);
    const before = db.prepare("SELECT COUNT(*) AS count FROM audit_log").get().count;

    assert.throws(
      () => db.prepare("UPDATE audit_log SET result_summary = 'tampered' WHERE id = 1").run(),
      /append-only/,
    );
    assert.throws(
      () => db.prepare("DELETE FROM audit_log WHERE id = 1").run(),
      /append-only/,
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM audit_log").get().count, before);
  } finally {
    db.close();
  }
});

test("移除触发器后篡改历史记录会被哈希链发现", () => {
  const db = openDatabase(":memory:");
  try {
    appendAudit(db, {
      actor_id: "u_operator",
      actor_name: "张海港",
      actor_role: "operator",
      action: "test.event",
      outcome: "allowed",
      result_summary: "原始审计记录",
    });
    assert.equal(verifyAuditChain(db).valid, true);

    db.exec("DROP TRIGGER audit_log_no_update");
    db.prepare("UPDATE audit_log SET result_summary = '被篡改的审计记录' WHERE id = 2").run();

    const verification = verifyAuditChain(db);
    assert.equal(verification.valid, false);
    assert.equal(verification.brokenAt, 2);
  } finally {
    db.close();
  }
});

