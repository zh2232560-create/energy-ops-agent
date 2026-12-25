import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { importKnowledge } from "../scripts/import-knowledge.js";
import { backupSqlite } from "../scripts/backup-sqlite.js";
import { runHealthcheck } from "../scripts/healthcheck.js";
import { openDatabase, verifyAuditChain } from "../server/db.js";
import {
  buildMemoryApp,
  buildTestRuntime,
  getUser,
  startTestServer,
} from "./helpers.js";

const customerDocument = (id, title = "甲方光伏检查规范") => ({
  id,
  title,
  publisher: "甲方运维部",
  doc_type: "检查规范",
  version: "v2.0",
  url: `internal://${id}`,
  accessed_at: "2026-12-25",
  source_kind: "customer_material",
  license_note: "仅限甲方内部受控使用，测试夹具。",
  summary: "用于验证甲方材料导入、检索与受保护来源边界。",
});

const customerChunk = (documentId, content = "组件清洗后应复测 IV 曲线并记录组串电流偏差。") => ({
  id: `${documentId}-03`,
  document_id: documentId,
  section: "03",
  heading: "组件清洗后的复测要求",
  content,
  keywords: "光伏 组件 清洗 复测 组串电流 检查规范",
  source_kind: "customer_material",
});

test("JSON 与 Markdown 可按受控来源导入并检索，重复或受保护覆盖被拒绝", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "energy-ops-knowledge-"));
  const runtime = await buildTestRuntime();
  const { db, registry } = runtime;
  const operator = getUser(db, "u_operator");
  try {
    const jsonFile = path.join(temp, "customer-sop.json");
    const markdownFile = path.join(temp, "customer-bess-check.md");
    const documentId = "DOC-CUSTOMER-PV-CHECK";
    fs.writeFileSync(
      jsonFile,
      JSON.stringify({
        documents: [customerDocument(documentId)],
        knowledge_chunks: [customerChunk(documentId)],
      }),
      "utf8",
    );
    fs.writeFileSync(
      markdownFile,
      [
        "---",
        "id: DOC-CUSTOMER-BESS-CHECK",
        "title: 甲方储能舱巡检规范",
        "publisher: 甲方运维部",
        "doc_type: 检查规范",
        "version: v1.4",
        "url: internal://DOC-CUSTOMER-BESS-CHECK",
        "accessed_at: 2026-12-25",
        "source_kind: customer_material",
        "license_note: 仅限甲方内部受控使用，测试夹具。",
        "summary: 验证 Markdown 章节切块与知识检索。",
        "keywords: 储能舱 温差 巡检 风机 复测",
        "---",
        "",
        "# 储能舱温差巡检",
        "",
        "检查电池舱风机、滤网和出风温度，记录簇内最大温差。",
        "",
        "# 复测闭环",
        "",
        "处置完成后复测温差与 SoC，并在工单中回填证据。",
        "",
      ].join("\n"),
      "utf8",
    );

    const jsonResult = importKnowledge(db, jsonFile);
    const markdownResult = importKnowledge(db, markdownFile);
    assert.deepEqual(jsonResult, { documents: 1, chunks: 1, replaced: 0 });
    assert.deepEqual(markdownResult, { documents: 1, chunks: 2, replaced: 0 });

    const search = await registry.execute(
      "knowledge.search",
      {
        query: "组件清洗 复测 组串电流",
        source_kind: "customer_material",
        top_k: 4,
      },
      { user: operator, source: "test" },
    );
    assert.equal(search.ok, true);
    const match = search.result.matches.find(
      (item) => item.document_id === documentId,
    );
    assert.ok(match);
    assert.equal(match.version, "v2.0");
    assert.equal(match.section, "03");
    assert.equal(match.source_kind, "customer_material");
    assert.equal(match.cite, `[${documentId} §03]`);
    assert.match(search.result.usage_rule, /不得冒充国家标准/);

    const markdownSearch = await registry.execute(
      "knowledge.search",
      {
        query: "储能舱 温差 巡检 风机",
        source_kind: "customer_material",
        top_k: 6,
      },
      { user: operator, source: "test" },
    );
    assert.ok(
      markdownSearch.result.matches.some(
        (item) =>
          item.document_id === "DOC-CUSTOMER-BESS-CHECK" &&
          item.cite === "[DOC-CUSTOMER-BESS-CHECK §01]",
      ),
    );

    const sources = await registry.execute(
      "sources.list",
      { source_kind: "customer_material" },
      { user: operator, source: "test" },
    );
    assert.deepEqual(
      sources.result.documents.map((item) => item.id).sort(),
      ["DOC-CUSTOMER-BESS-CHECK", documentId],
    );

    assert.throws(
      () => importKnowledge(db, jsonFile),
      (error) => error.code === "KNOWLEDGE_DOCUMENT_EXISTS",
    );
    assert.equal(
      db
        .prepare("SELECT COUNT(*) AS count FROM documents WHERE id = ?")
        .get(documentId).count,
      1,
    );

    const replaced = importKnowledge(db, jsonFile, { replace: true });
    assert.deepEqual(replaced, { documents: 1, chunks: 1, replaced: 1 });

    const protectedFile = path.join(temp, "protected.json");
    fs.writeFileSync(
      protectedFile,
      JSON.stringify({
        documents: [customerDocument("DOC-DEMO-PV-SOP", "尝试覆盖演示资料")],
        knowledge_chunks: [customerChunk("DOC-DEMO-PV-SOP", "不应写入。")],
      }),
      "utf8",
    );
    assert.throws(
      () => importKnowledge(db, protectedFile, { replace: true }),
      (error) => error.code === "KNOWLEDGE_PROTECTED_SOURCE",
    );
    assert.equal(verifyAuditChain(db).valid, true);
  } finally {
    await runtime.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("SQLite 一致性备份可打开、审计链有效并按保留数轮转", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "energy-ops-backup-"));
  const dbPath = path.join(temp, "energy-ops.sqlite");
  const backupDir = path.join(temp, "backups");
  const db = openDatabase(dbPath);
  try {
    assert.equal(verifyAuditChain(db).valid, true);
    const first = backupSqlite({
      dbPath,
      backupDir,
      keep: 2,
      now: new Date("2026-12-25T01:00:00.001Z"),
    });
    const second = backupSqlite({
      dbPath,
      backupDir,
      keep: 2,
      now: new Date("2026-12-25T01:00:01.001Z"),
    });
    const third = backupSqlite({
      dbPath,
      backupDir,
      keep: 2,
      now: new Date("2026-12-25T01:00:02.001Z"),
    });
    assert.equal(first.kept, 1);
    assert.equal(second.kept, 2);
    assert.equal(third.kept, 2);
    assert.equal(third.removed.length, 1);

    const files = fs
      .readdirSync(backupDir)
      .filter((name) => name.endsWith(".sqlite"));
    assert.equal(files.length, 2);
    for (const name of files) {
      const restored = new DatabaseSync(path.join(backupDir, name), {
        readOnly: true,
      });
      try {
        assert.equal(restored.prepare("SELECT 1 AS ok").get().ok, 1);
        assert.equal(verifyAuditChain(restored).valid, true);
      } finally {
        restored.close();
      }
    }
  } finally {
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("健康探针读取 /api/ready 并返回服务名", async () => {
  const instance = await buildMemoryApp();
  const client = await startTestServer(instance);
  try {
    const result = await runHealthcheck({
      url: `${client.baseUrl}/api/ready`,
      timeoutMs: 2000,
    });
    assert.deepEqual(result, {
      ok: true,
      http_status: 200,
      status: "ready",
      service: "energy-ops-agent",
    });
  } finally {
    await client.close();
  }
});
