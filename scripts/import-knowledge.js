import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDatabase } from "../server/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DOCUMENT_FIELDS = [
  "id",
  "title",
  "publisher",
  "doc_type",
  "version",
  "url",
  "accessed_at",
  "source_kind",
  "license_note",
  "summary",
];

const fail = (code, message) => {
  const error = new Error(message);
  error.code = code;
  throw error;
};

const assertText = (value, field, context) => {
  if (typeof value !== "string" || !value.trim()) fail("INVALID_KNOWLEDGE", `${context} 缺少 ${field}。`);
  return value.trim();
};

const assertId = (value, field, context) => {
  const text = assertText(value, field, context);
  if (!SAFE_ID.test(text)) fail("INVALID_KNOWLEDGE", `${context} 的 ${field} 含非法字符或过长。`);
  return text;
};

function normalizeDocument(raw, options, context) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("INVALID_KNOWLEDGE", `${context} 不是有效的文档对象。`);
  }
  const doc = {};
  for (const field of DOCUMENT_FIELDS) {
    if (field === "source_kind") continue;
    doc[field] = field === "id" ? assertId(raw[field], field, context) : assertText(raw[field], field, context);
  }
  doc.source_kind = raw.source_kind || options.sourceKind || "customer_material";
  if (options.allowOtherSourceKinds) {
    if (!["customer_material", "original_demo", "public_reference"].includes(doc.source_kind)) {
      fail("INVALID_KNOWLEDGE", `${context} 的 source_kind 不受支持。`);
    }
  } else if (doc.source_kind !== "customer_material") {
    fail("INVALID_KNOWLEDGE", `${context} 默认只允许导入 customer_material，禁止覆盖演示或公开资料。`);
  }
  doc.published_at = raw.published_at ? String(raw.published_at).trim() : null;
  return doc;
}

function normalizeChunks(rawChunks, doc, context) {
  if (!Array.isArray(rawChunks) || rawChunks.length === 0) {
    fail("INVALID_KNOWLEDGE", `${context} 没有知识分块。`);
  }
  return rawChunks.map((raw, index) => {
    const label = `${context} 分块 #${index + 1}`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      fail("INVALID_KNOWLEDGE", `${label} 不是有效对象。`);
    }
    const id = assertId(raw.id, "id", label);
    const documentId = assertText(raw.document_id ?? doc.id, "document_id", label);
    if (documentId !== doc.id) fail("INVALID_KNOWLEDGE", `${label} 的 document_id 与文档 ${doc.id} 不一致。`);
    const sourceKind = raw.source_kind || doc.source_kind;
    if (sourceKind !== doc.source_kind) fail("INVALID_KNOWLEDGE", `${label} 的 source_kind 与文档不一致。`);
    return {
      id,
      document_id: doc.id,
      section: assertText(raw.section, "section", label),
      heading: assertText(raw.heading, "heading", label),
      content: assertText(raw.content, "content", label),
      keywords: assertText(raw.keywords, "keywords", label),
      source_kind: sourceKind,
    };
  });
}

function parseFrontMatter(text, file) {
  const normalized = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) fail("INVALID_KNOWLEDGE", `${file} 缺少 front matter。`);
  const end = normalized.indexOf("\n---\n", 4);
  if (end < 0) fail("INVALID_KNOWLEDGE", `${file} 的 front matter 未闭合。`);
  const meta = {};
  for (const line of normalized.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) fail("INVALID_KNOWLEDGE", `${file} 的 front matter 行格式无效。`);
    meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: normalized.slice(end + 5) };
}

function parseMarkdown(file, options) {
  const { meta, body } = parseFrontMatter(fs.readFileSync(file, "utf8"), file);
  const doc = normalizeDocument(meta, options, file);
  const chunks = [];
  let heading = null;
  let buffer = [];
  const flush = () => {
    if (!heading) return;
    const content = buffer.join("\n").trim();
    if (!content) return;
    const index = chunks.length + 1;
    const section = String(index).padStart(2, "0");
    chunks.push({
      id: `${doc.id}-${section}`,
      document_id: doc.id,
      section,
      heading,
      content,
      keywords: meta.keywords || `${doc.title} ${heading}`,
      source_kind: doc.source_kind,
    });
  };
  for (const line of body.split("\n")) {
    const match = line.match(/^#{1,4}\s+(.+?)\s*$/);
    if (match) {
      flush();
      heading = match[1];
      buffer = [];
    } else if (heading) {
      buffer.push(line);
    }
  }
  flush();
  return { documents: [doc], knowledge_chunks: normalizeChunks(chunks, doc, file) };
}

function loadJsonFile(file, options) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail("INVALID_KNOWLEDGE", `${file} 不是合法 JSON：${error.message}`);
  }
  const documents = [];
  const chunks = [];
  if (Array.isArray(payload?.documents)) {
    for (const [index, rawDoc] of payload.documents.entries()) {
      const doc = normalizeDocument(rawDoc, options, `${file} documents[${index}]`);
      documents.push(doc);
      const ownChunks = Array.isArray(rawDoc.chunks)
        ? rawDoc.chunks
        : (payload.knowledge_chunks || []).filter((chunk) => chunk.document_id === doc.id);
      chunks.push(...normalizeChunks(ownChunks, doc, `${file} 文档 ${doc.id}`));
    }
  } else if (Array.isArray(payload)) {
    for (const [index, rawDoc] of payload.entries()) {
      const doc = normalizeDocument(rawDoc, options, `${file}[${index}]`);
      documents.push(doc);
      chunks.push(...normalizeChunks(rawDoc.chunks, doc, `${file} 文档 ${doc.id}`));
    }
  } else {
    fail("INVALID_KNOWLEDGE", `${file} 必须是 {documents, knowledge_chunks} 结构或文档数组。`);
  }
  return { documents, knowledge_chunks: chunks };
}

export function loadKnowledgeSource(sourcePath, options = {}) {
  const resolved = path.resolve(sourcePath);
  if (!fs.existsSync(resolved)) fail("KNOWLEDGE_SOURCE_NOT_FOUND", `知识源不存在：${resolved}`);
  const files = fs.statSync(resolved).isDirectory()
    ? fs.readdirSync(resolved).filter((name) => /\.(json|md)$/i.test(name)).sort().map((name) => path.join(resolved, name))
    : [resolved];
  if (files.length === 0) fail("INVALID_KNOWLEDGE", "目录中没有 .json 或 .md 知识文件。");

  const documents = [];
  const chunks = [];
  for (const file of files) {
    if (/\.json$/i.test(file)) {
      const loaded = loadJsonFile(file, options);
      documents.push(...loaded.documents);
      chunks.push(...loaded.knowledge_chunks);
    } else {
      const loaded = parseMarkdown(file, options);
      documents.push(...loaded.documents);
      chunks.push(...loaded.knowledge_chunks);
    }
  }

  const docIds = new Set();
  const chunkIds = new Set();
  for (const doc of documents) {
    if (docIds.has(doc.id)) fail("DUPLICATE_KNOWLEDGE_ID", `文档 ID 重复：${doc.id}`);
    docIds.add(doc.id);
  }
  for (const chunk of chunks) {
    if (!docIds.has(chunk.document_id)) fail("INVALID_KNOWLEDGE", `分块 ${chunk.id} 引用了不存在的文档。`);
    if (chunkIds.has(chunk.id)) fail("DUPLICATE_KNOWLEDGE_ID", `分块 ID 重复：${chunk.id}`);
    chunkIds.add(chunk.id);
  }
  return { documents, knowledge_chunks: chunks };
}

export function importKnowledge(db, sourcePath, options = {}) {
  const payload = loadKnowledgeSource(sourcePath, options);
  const replace = Boolean(options.replace);
  const insertDocument = db.prepare(
    `INSERT INTO documents
      (id, title, publisher, doc_type, version, url, published_at, accessed_at, source_kind, license_note, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateDocument = db.prepare(
    `UPDATE documents SET title = ?, publisher = ?, doc_type = ?, version = ?, url = ?,
       published_at = ?, accessed_at = ?, source_kind = ?, license_note = ?, summary = ?
     WHERE id = ?`,
  );
  const insertChunk = db.prepare(
    `INSERT INTO knowledge_chunks (id, document_id, section, heading, content, keywords, source_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const findDocument = db.prepare("SELECT id, source_kind FROM documents WHERE id = ?");
  const findChunk = db.prepare("SELECT id, document_id FROM knowledge_chunks WHERE id = ?");
  const deleteChunks = db.prepare("DELETE FROM knowledge_chunks WHERE document_id = ?");

  let replaced = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const doc of payload.documents) {
      const existing = findDocument.get(doc.id);
      if (existing) {
        if (!replace) fail("KNOWLEDGE_DOCUMENT_EXISTS", `文档已存在：${doc.id}。如需更新请显式传入 --replace。`);
        if (existing.source_kind !== "customer_material" && !options.allowProtectedReplace) {
          fail("KNOWLEDGE_PROTECTED_SOURCE", `拒绝覆盖演示或公开资料：${doc.id}。`);
        }
        deleteChunks.run(doc.id);
        replaced += 1;
      }
    }
    for (const chunk of payload.knowledge_chunks) {
      const existingChunk = findChunk.get(chunk.id);
      if (existingChunk && existingChunk.document_id !== chunk.document_id) {
        fail("KNOWLEDGE_CHUNK_EXISTS", `分块 ID 已被其他文档占用：${chunk.id}`);
      }
    }
    for (const doc of payload.documents) {
      const existing = findDocument.get(doc.id);
      if (existing) {
        updateDocument.run(
          doc.title,
          doc.publisher,
          doc.doc_type,
          doc.version,
          doc.url,
          doc.published_at,
          doc.accessed_at,
          doc.source_kind,
          doc.license_note,
          doc.summary,
          doc.id,
        );
      } else {
        insertDocument.run(
          doc.id,
          doc.title,
          doc.publisher,
          doc.doc_type,
          doc.version,
          doc.url,
          doc.published_at,
          doc.accessed_at,
          doc.source_kind,
          doc.license_note,
          doc.summary,
        );
      }
    }
    for (const chunk of payload.knowledge_chunks) {
      insertChunk.run(
        chunk.id,
        chunk.document_id,
        chunk.section,
        chunk.heading,
        chunk.content,
        chunk.keywords,
        chunk.source_kind,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return {
    documents: payload.documents.length,
    chunks: payload.knowledge_chunks.length,
    replaced,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const sourceArg = args.find((item) => !item.startsWith("--"));
  const dbIndex = args.indexOf("--db");
  const dbArg = dbIndex >= 0 ? args[dbIndex + 1] : undefined;
  const sourceIndex = args.indexOf("--source-kind");
  const sourceKind = sourceIndex >= 0 ? args[sourceIndex + 1] : "customer_material";
  if (!sourceArg) {
    console.error(
      "Usage: node scripts/import-knowledge.js <file-or-directory> [--db <path>] [--source-kind customer_material] [--replace]",
    );
    process.exit(1);
  }
  const dbPath = dbArg || process.env.ENERGY_DB_PATH || path.join(ROOT, "data", "energy-ops.sqlite");
  const db = openDatabase(dbPath);
  try {
    const result = importKnowledge(db, sourceArg, {
      replace: args.includes("--replace"),
      sourceKind,
    });
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error.code || "IMPORT_FAILED", message: error.message }));
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
