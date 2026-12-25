import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const nowIso = () => new Date().toISOString();
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const LOCAL_SEED = JSON.parse(
  fs.readFileSync(new URL("./fixtures/local-seed.json", import.meta.url), "utf8"),
);

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function openDatabase(dbPath = "data/energy-ops.sqlite") {
  const resolved = dbPath === ":memory:" ? dbPath : path.resolve(dbPath);
  if (resolved !== ":memory:") fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;");
  db.exec(SCHEMA);
  migrateDatabase(db);
  const empty = db.prepare("SELECT COUNT(*) AS count FROM users").get().count === 0;
  if (empty) seedLocalDatabase(db);
  return db;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  title TEXT NOT NULL,
  can_approve INTEGER NOT NULL DEFAULT 0,
  permissions_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'cookie',
  user_agent TEXT,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS stations (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  location TEXT NOT NULL,
  capacity_mw REAL NOT NULL,
  capacity_mwh REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  description TEXT NOT NULL,
  row_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS user_station_scopes (
  user_id TEXT NOT NULL REFERENCES users(id),
  station_id TEXT NOT NULL REFERENCES stations(id),
  PRIMARY KEY (user_id, station_id)
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL REFERENCES stations(id),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  parent_id TEXT,
  rated_power_kw REAL,
  rated_energy_kwh REAL,
  manufacturer TEXT,
  protocol TEXT NOT NULL,
  reference_model TEXT,
  status TEXT NOT NULL,
  row_version INTEGER NOT NULL DEFAULT 1,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS telemetry_latest (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id TEXT NOT NULL REFERENCES stations(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  metric TEXT NOT NULL,
  label TEXT NOT NULL,
  value REAL,
  value_text TEXT,
  unit TEXT NOT NULL DEFAULT '',
  quality TEXT NOT NULL,
  source_point TEXT NOT NULL,
  sunspec_model INTEGER,
  sunspec_point TEXT,
  observed_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  source_system TEXT NOT NULL,
  UNIQUE(device_id, metric)
);

CREATE TABLE IF NOT EXISTS telemetry_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  ts TEXT NOT NULL,
  quality TEXT NOT NULL DEFAULT 'good'
);
CREATE INDEX IF NOT EXISTS idx_history_device_metric_ts
  ON telemetry_history(device_id, metric, ts);

CREATE TABLE IF NOT EXISTS alarms (
  id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL REFERENCES stations(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  code TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  cleared_at TEXT,
  source_system TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS algorithm_results (
  id TEXT PRIMARY KEY,
  station_id TEXT NOT NULL REFERENCES stations(id),
  device_id TEXT REFERENCES devices(id),
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  model_name TEXT NOT NULL,
  model_version TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  confidence REAL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  station_id TEXT NOT NULL REFERENCES stations(id),
  device_id TEXT REFERENCES devices(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  row_version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS approval_proposals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  station_id TEXT NOT NULL REFERENCES stations(id),
  station_name TEXT,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_code TEXT,
  target_name TEXT,
  args_json TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  rationale TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  requested_by TEXT NOT NULL REFERENCES users(id),
  requested_at TEXT NOT NULL,
  required_permission TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  executed_at TEXT,
  result_json TEXT,
  target_version INTEGER,
  data_observed_at TEXT,
  execution_claimed_at TEXT,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_actions (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES approval_proposals(id),
  station_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  action TEXT NOT NULL,
  value_pct REAL,
  duration_min INTEGER NOT NULL,
  gateway_status TEXT NOT NULL,
  simulated INTEGER NOT NULL DEFAULT 1,
  rollback_plan TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  publisher TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  version TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT,
  accessed_at TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  license_note TEXT NOT NULL,
  summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id),
  section TEXT NOT NULL,
  heading TEXT NOT NULL,
  content TEXT NOT NULL,
  keywords TEXT NOT NULL,
  source_kind TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  message TEXT NOT NULL,
  mode TEXT NOT NULL,
  answer TEXT NOT NULL,
  trace_json TEXT NOT NULL,
  context_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  tool_name TEXT,
  station_id TEXT,
  target_type TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  result_summary TEXT NOT NULL DEFAULT '',
  request_id TEXT,
  trace_id TEXT,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TRIGGER IF NOT EXISTS audit_log_no_update
BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER IF NOT EXISTS audit_log_no_delete
BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
`;

function migrateDatabase(db) {
  const columns = new Set(
    db.prepare("PRAGMA table_info(approval_proposals)").all().map((row) => row.name),
  );
  const additions = [
    ["station_name", "TEXT"],
    ["target_code", "TEXT"],
    ["target_name", "TEXT"],
    ["execution_claimed_at", "TEXT"],
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) {
      db.exec(`ALTER TABLE approval_proposals ADD COLUMN ${name} ${type}`);
    }
  }

  // Existing single-file databases predate the upstream API split. Snapshot
  // display fields once during migration; runtime code never reads the legacy
  // business tables after this point.
  db.exec(`
    UPDATE approval_proposals
    SET station_name = COALESCE(
      station_name,
      (SELECT name FROM stations WHERE stations.id = approval_proposals.station_id)
    )
    WHERE station_name IS NULL;

    UPDATE approval_proposals
    SET target_code = COALESCE(
          target_code,
          CASE target_type WHEN 'device' THEN
            (SELECT code FROM devices WHERE devices.id = approval_proposals.target_id)
          WHEN 'work_order' THEN
            (SELECT code FROM work_orders WHERE work_orders.id = approval_proposals.target_id)
          END
        ),
        target_name = COALESCE(
          target_name,
          CASE target_type WHEN 'device' THEN
            (SELECT name FROM devices WHERE devices.id = approval_proposals.target_id)
          WHEN 'work_order' THEN
            (SELECT title FROM work_orders WHERE work_orders.id = approval_proposals.target_id)
          ELSE title END
        )
    WHERE target_code IS NULL OR target_name IS NULL;
  `);
}

function seedLocalDatabase(db) {
  const add = (table, data) => {
    const keys = Object.keys(data);
    const statement = db.prepare(
      `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    );
    statement.run(...keys.map((key) => data[key]));
  };

  db.exec("BEGIN");
  try {
    LOCAL_SEED.users.forEach((row) => add("users", row));
    // stations is retained as the local authorization directory because scopes
    // and proposals reference station IDs. Asset business reads still go to
    // the upstream API.
    LOCAL_SEED.stations.forEach((row) => add("stations", row));
    LOCAL_SEED.user_station_scopes.forEach((row) => add("user_station_scopes", row));
    LOCAL_SEED.documents.forEach((row) => add("documents", row));
    LOCAL_SEED.knowledge_chunks.forEach((row) => add("knowledge_chunks", row));

    const stationNames = Object.fromEntries(
      LOCAL_SEED.stations.map((row) => [row.id, row.name]),
    );
    for (const source of LOCAL_SEED.approval_proposals) {
      const isControl = source.tool_name === "control.request";
      add("approval_proposals", {
        ...source,
        station_name: stationNames[source.station_id] || source.station_id,
        requested_at: ago(isControl ? 6 : 11),
        expires_at: new Date(Date.now() + (isControl ? 24 : 45) * 60_000).toISOString(),
        execution_claimed_at: null,
      });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const systemActor = {
    actor_id: "system",
    actor_name: "系统初始化",
    actor_role: "system",
  };
  appendAudit(db, {
    ...systemActor,
    action: "database.seed",
    outcome: "allowed",
    result_summary: "初始化本地身份、电站授权范围、知识库、审批提案和审计链；业务数据由上游 API 提供。",
  });
  appendAudit(db, {
    ...systemActor,
    action: "proposal.seed",
    target_type: "approval_proposal",
    target_id: "AP-DEMO-001",
    outcome: "pending_approval",
    result_summary: "演示用待审批工单提案，目标数据来自本地 mock 上游。",
  });
  appendAudit(db, {
    ...systemActor,
    action: "proposal.seed",
    target_type: "approval_proposal",
    target_id: "AP-DEMO-002",
    outcome: "pending_approval",
    result_summary: "演示用高风险模拟控制提案。",
  });
}

export function appendAudit(db, event) {
  const ts = event.ts || nowIso();
  const paramsJson = stableJson(event.params || {});
  const metadataJson = stableJson(event.metadata || {});
  // A savepoint nests safely inside approval transactions while still giving
  // standalone calls an atomic unit for reading the chain head and appending.
  db.exec("SAVEPOINT audit_append");
  try {
    const previous = db
      .prepare("SELECT entry_hash FROM audit_log ORDER BY id DESC LIMIT 1")
      .get();
    const prevHash = previous?.entry_hash || "GENESIS";
    const material = [
      prevHash,
      ts,
      event.actor_id || "system",
      event.actor_name || "系统",
      event.actor_role || "system",
      event.action,
      event.tool_name || "",
      event.station_id || "",
      event.target_type || "",
      event.target_id || "",
      event.outcome,
      paramsJson,
      event.result_summary || "",
      event.request_id || "",
      event.trace_id || "",
      metadataJson,
    ].join("|");
    const entryHash = crypto.createHash("sha256").update(material).digest("hex");
    const result = db
      .prepare(
        `INSERT INTO audit_log (
          ts, actor_id, actor_name, actor_role, action, tool_name, station_id,
          target_type, target_id, outcome, params_json, result_summary,
          request_id, trace_id, prev_hash, entry_hash, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        event.actor_id || "system",
        event.actor_name || "系统",
        event.actor_role || "system",
        event.action,
        event.tool_name || null,
        event.station_id || null,
        event.target_type || null,
        event.target_id || null,
        event.outcome,
        paramsJson,
        event.result_summary || "",
        event.request_id || null,
        event.trace_id || null,
        prevHash,
        entryHash,
        metadataJson,
      );
    db.exec("RELEASE SAVEPOINT audit_append");
    return Number(result.lastInsertRowid);
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT audit_append");
    db.exec("RELEASE SAVEPOINT audit_append");
    throw error;
  }
}

export function verifyAuditChain(db) {
  const rows = db.prepare("SELECT * FROM audit_log ORDER BY id ASC").all();
  let prevHash = "GENESIS";
  for (const row of rows) {
    const material = [
      prevHash,
      row.ts,
      row.actor_id,
      row.actor_name,
      row.actor_role,
      row.action,
      row.tool_name || "",
      row.station_id || "",
      row.target_type || "",
      row.target_id || "",
      row.outcome,
      row.params_json,
      row.result_summary,
      row.request_id || "",
      row.trace_id || "",
      row.metadata_json,
    ].join("|");
    const expected = crypto.createHash("sha256").update(material).digest("hex");
    if (row.prev_hash !== prevHash || row.entry_hash !== expected) {
      return { valid: false, brokenAt: row.id, count: rows.length };
    }
    prevHash = row.entry_hash;
  }
  return { valid: true, count: rows.length, head: prevHash };
}

function seedDatabase(db) {
  const add = (table, data) => {
    const keys = Object.keys(data);
    const statement = db.prepare(
      `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
    );
    statement.run(...keys.map((key) => data[key]));
  };

  db.exec("BEGIN");
  try {
    const permissions = {
      operator: [
        "asset.read",
        "scada.read",
        "algorithm.read",
        "workorder.read",
        "workorder.create",
        "control.request",
        "knowledge.read",
        "approval.read",
      ],
      engineer: [
        "asset.read",
        "scada.read",
        "algorithm.read",
        "workorder.read",
        "workorder.create",
        "workorder.assign",
        "workorder.update",
        "control.request",
        "knowledge.read",
        "approval.read",
      ],
      manager: [
        "asset.read",
        "scada.read",
        "algorithm.read",
        "workorder.read",
        "workorder.create",
        "workorder.assign",
        "workorder.update",
        "control.request",
        "knowledge.read",
        "approval.read",
        "approval.decide",
        "audit.read",
      ],
      auditor: [
        "asset.read",
        "scada.read",
        "algorithm.read",
        "workorder.read",
        "knowledge.read",
        "approval.read",
        "audit.read",
      ],
    };
    const users = [
      ["u_operator", "张海港", "operator", "值班员", 0, permissions.operator],
      ["u_engineer", "陈砚", "engineer", "运维工程师", 0, permissions.engineer],
      ["u_manager", "周岚", "manager", "值长 / 审批人", 1, permissions.manager],
      ["u_deputy", "宋宁", "manager", "副值长 / 审批人", 1, permissions.manager],
      ["u_auditor", "林澈", "auditor", "只读审计员", 0, permissions.auditor],
    ];
    for (const [id, name, role, title, canApprove, perms] of users) {
      add("users", {
        id,
        name,
        role,
        title,
        can_approve: canApprove,
        permissions_json: JSON.stringify(perms),
      });
    }

    const stations = [
      {
        id: "ST-PV-01",
        code: "PV-XC-050",
        name: "宣城丘陵光伏电站",
        type: "集中式光伏",
        location: "安徽 · 宣城",
        capacity_mw: 50,
        capacity_mwh: 0,
        status: "运行",
        description: "山地集中式光伏，3 个逆变器分区，并网点配置环境监测与关口计量。",
        row_version: 3,
      },
      {
        id: "ST-ESS-01",
        code: "ESS-CZ-200",
        name: "滁州独立储能电站",
        type: "独立储能",
        location: "安徽 · 滁州",
        capacity_mw: 100,
        capacity_mwh: 200,
        status: "运行",
        description: "磷酸铁锂储能系统，20 个电池舱并联接入 110 kV 升压站。",
        row_version: 4,
      },
      {
        id: "ST-HYBRID-01",
        code: "PVB-LC-060",
        name: "巢湖光储一体站",
        type: "光储一体",
        location: "安徽 · 合肥",
        capacity_mw: 30,
        capacity_mwh: 60,
        status: "运行",
        description: "30 MWp 光伏与 60 MWh 储能共用并网点，用于午间移峰和傍晚支撑。",
        row_version: 2,
      },
    ];
    stations.forEach((station) => add("stations", station));

    const scopePairs = [
      ["u_operator", "ST-PV-01"],
      ["u_operator", "ST-ESS-01"],
      ["u_engineer", "ST-PV-01"],
      ["u_engineer", "ST-ESS-01"],
      ["u_engineer", "ST-HYBRID-01"],
      ["u_manager", "ST-PV-01"],
      ["u_manager", "ST-ESS-01"],
      ["u_manager", "ST-HYBRID-01"],
      ["u_deputy", "ST-PV-01"],
      ["u_deputy", "ST-ESS-01"],
      ["u_deputy", "ST-HYBRID-01"],
      ["u_auditor", "ST-PV-01"],
      ["u_auditor", "ST-ESS-01"],
      ["u_auditor", "ST-HYBRID-01"],
    ];
    scopePairs.forEach(([user_id, station_id]) =>
      add("user_station_scopes", { user_id, station_id }),
    );

    const devices = [
      {
        id: "d_inv_a01",
        station_id: "ST-PV-01",
        code: "INV-A01",
        name: "1#区 A 逆变器",
        type: "光伏逆变器",
        parent_id: null,
        rated_power_kw: 2500,
        rated_energy_kwh: null,
        manufacturer: "演示设备 A",
        protocol: "SunSpec Modbus TCP（字段参考）",
        reference_model: "SunSpec 701 / 714",
        status: "告警",
        row_version: 7,
        metadata_json: JSON.stringify({ mppt_channels: 12, commission_date: "2024-06-18" }),
      },
      {
        id: "d_inv_a02",
        station_id: "ST-PV-01",
        code: "INV-A02",
        name: "1#区 B 逆变器",
        type: "光伏逆变器",
        parent_id: null,
        rated_power_kw: 2500,
        rated_energy_kwh: null,
        manufacturer: "演示设备 A",
        protocol: "SunSpec Modbus TCP（字段参考）",
        reference_model: "SunSpec 701 / 714",
        status: "运行",
        row_version: 4,
        metadata_json: JSON.stringify({ mppt_channels: 12, commission_date: "2024-06-18" }),
      },
      {
        id: "d_str_a01_03",
        station_id: "ST-PV-01",
        code: "STR-A01-03",
        name: "A01 3# MPPT 组串",
        type: "组串",
        parent_id: "d_inv_a01",
        rated_power_kw: 210,
        rated_energy_kwh: null,
        manufacturer: "演示组件",
        protocol: "逆变器采样（字段参考 SunSpec 714）",
        reference_model: "SunSpec 714",
        status: "关注",
        row_version: 3,
        metadata_json: JSON.stringify({ modules_series: 24, strings_parallel: 2 }),
      },
      {
        id: "d_meter_pv",
        station_id: "ST-PV-01",
        code: "METER-PCC-01",
        name: "光伏并网关口表",
        type: "关口计量表",
        parent_id: null,
        rated_power_kw: 50000,
        rated_energy_kwh: null,
        manufacturer: "演示计量",
        protocol: "DL/T 645（模拟适配）",
        reference_model: "SunSpec 201（计量映射参考）",
        status: "运行",
        row_version: 2,
        metadata_json: JSON.stringify({ tariff_direction: "双向计量" }),
      },
      {
        id: "d_weather_pv",
        station_id: "ST-PV-01",
        code: "WX-01",
        name: "1#环境监测仪",
        type: "气象站",
        parent_id: null,
        rated_power_kw: null,
        rated_energy_kwh: null,
        manufacturer: "演示气象站",
        protocol: "Modbus RTU（模拟适配）",
        reference_model: "—",
        status: "运行",
        row_version: 2,
        metadata_json: JSON.stringify({ height_m: 3 }),
      },
      {
        id: "d_bat_01",
        station_id: "ST-ESS-01",
        code: "BAT-CL-01",
        name: "1#电池簇",
        type: "储能电池簇",
        parent_id: null,
        rated_power_kw: 5000,
        rated_energy_kwh: 10000,
        manufacturer: "演示储能 A",
        protocol: "CAN / Modbus TCP（字段参考 SunSpec 713）",
        reference_model: "SunSpec 713",
        status: "运行",
        row_version: 3,
        metadata_json: JSON.stringify({ cells_series: 416, chemistry: "LFP" }),
      },
      {
        id: "d_bat_02",
        station_id: "ST-ESS-01",
        code: "BAT-CL-02",
        name: "2#电池簇",
        type: "储能电池簇",
        parent_id: null,
        rated_power_kw: 5000,
        rated_energy_kwh: 10000,
        manufacturer: "演示储能 A",
        protocol: "CAN / Modbus TCP（字段参考 SunSpec 713）",
        reference_model: "SunSpec 713",
        status: "告警",
        row_version: 6,
        metadata_json: JSON.stringify({ cells_series: 416, chemistry: "LFP" }),
      },
      {
        id: "d_pcs_01",
        station_id: "ST-ESS-01",
        code: "PCS-01",
        name: "1#储能变流器",
        type: "储能变流器",
        parent_id: null,
        rated_power_kw: 5000,
        rated_energy_kwh: null,
        manufacturer: "演示电力电子",
        protocol: "SunSpec Modbus TCP（字段参考）",
        reference_model: "SunSpec 701 / 713",
        status: "运行",
        row_version: 2,
        metadata_json: JSON.stringify({ topology: "双簇并联" }),
      },
      {
        id: "d_bms_01",
        station_id: "ST-ESS-01",
        code: "BMS-01",
        name: "1#舱电池管理系统",
        type: "BMS",
        parent_id: null,
        rated_power_kw: null,
        rated_energy_kwh: null,
        manufacturer: "演示储能 A",
        protocol: "CAN / 私有协议适配层",
        reference_model: "SunSpec 713（容量字段映射）",
        status: "运行",
        row_version: 3,
        metadata_json: JSON.stringify({ managed_clusters: 2 }),
      },
      {
        id: "d_hvac_01",
        station_id: "ST-ESS-01",
        code: "HVAC-BAT-01",
        name: "1#电池舱空调",
        type: "暖通设备",
        parent_id: null,
        rated_power_kw: 35,
        rated_energy_kwh: null,
        manufacturer: "演示温控",
        protocol: "BACnet（模拟适配）",
        reference_model: "—",
        status: "关注",
        row_version: 2,
        metadata_json: JSON.stringify({ setpoint_c: 26 }),
      },
      {
        id: "d_inv_hy01",
        station_id: "ST-HYBRID-01",
        code: "HY-INV-01",
        name: "光储区 1#逆变器",
        type: "光伏逆变器",
        parent_id: null,
        rated_power_kw: 5000,
        rated_energy_kwh: null,
        manufacturer: "演示设备 A",
        protocol: "SunSpec Modbus TCP（字段参考）",
        reference_model: "SunSpec 701",
        status: "运行",
        row_version: 2,
        metadata_json: JSON.stringify({ mppt_channels: 16 }),
      },
      {
        id: "d_bat_hy01",
        station_id: "ST-HYBRID-01",
        code: "HY-BAT-01",
        name: "光储区 1#储能舱",
        type: "储能电池舱",
        parent_id: null,
        rated_power_kw: 15000,
        rated_energy_kwh: 30000,
        manufacturer: "演示储能 B",
        protocol: "SunSpec Modbus TCP（字段参考）",
        reference_model: "SunSpec 713",
        status: "运行",
        row_version: 2,
        metadata_json: JSON.stringify({ chemistry: "LFP" }),
      },
    ];
    devices.forEach((device) => add("devices", device));

    const observedAt = ago(1);
    const ingestAt = nowIso();
    const telemetry = [];
    const pushTelemetry = (
      deviceId,
      stationId,
      metric,
      label,
      value,
      unit,
      sourcePoint,
      sunspecModel,
      sunspecPoint,
      extra = {},
    ) => {
      telemetry.push({
        station_id: stationId,
        device_id: deviceId,
        metric,
        label,
        value,
        value_text: extra.value_text || null,
        unit,
        quality: extra.quality || "good",
        source_point: sourcePoint,
        sunspec_model: sunspecModel,
        sunspec_point: sunspecPoint,
        observed_at: extra.observed_at || observedAt,
        ingested_at: ingestAt,
        source_system: extra.source_system || "DEMO-SCADA-SIM",
      });
    };

    pushTelemetry("d_inv_a01", "ST-PV-01", "active_power_kw", "有功功率", 1642.8, "kW", "1#2:W", 701, "W");
    pushTelemetry("d_inv_a01", "ST-PV-01", "dc_power_kw", "直流功率", 1736.4, "kW", "1#2:DCW", 714, "DCW");
    pushTelemetry("d_inv_a01", "ST-PV-01", "efficiency_pct", "转换效率", 94.61, "%", "derived:W/DCW", null, null);
    pushTelemetry("d_inv_a01", "ST-PV-01", "temperature_c", "机内温度", 49.2, "°C", "1#2:TmpCab", null, null);
    pushTelemetry("d_inv_a01", "ST-PV-01", "operating_state", "运行状态", 4, "state", "1#2:St", 701, "St", { value_text: "并网运行" });
    pushTelemetry("d_inv_a01", "ST-PV-01", "dc_current_dispersion_pct", "MPPT 电流离散率", 12.8, "%", "derived:mppt_current", 714, "DCA");

    pushTelemetry("d_inv_a02", "ST-PV-01", "active_power_kw", "有功功率", 2287.5, "kW", "1#3:W", 701, "W");
    pushTelemetry("d_inv_a02", "ST-PV-01", "dc_power_kw", "直流功率", 2412.8, "kW", "1#3:DCW", 714, "DCW");
    pushTelemetry("d_inv_a02", "ST-PV-01", "efficiency_pct", "转换效率", 94.81, "%", "derived:W/DCW", null, null);
    pushTelemetry("d_inv_a02", "ST-PV-01", "temperature_c", "机内温度", 46.3, "°C", "1#3:TmpCab", null, null);
    pushTelemetry("d_inv_a02", "ST-PV-01", "operating_state", "运行状态", 4, "state", "1#3:St", 701, "St", { value_text: "并网运行" });

    pushTelemetry("d_str_a01_03", "ST-PV-01", "dc_current_a", "组串直流电流", 8.12, "A", "A01-MPPT03:DCA", 714, "DCA");
    pushTelemetry("d_str_a01_03", "ST-PV-01", "dc_power_kw", "组串直流功率", 42.7, "kW", "A01-MPPT03:DCW", 714, "DCW");
    pushTelemetry("d_str_a01_03", "ST-PV-01", "temperature_c", "接线盒温度", 53.8, "°C", "DEMO-PT100", null, null);

    pushTelemetry("d_meter_pv", "ST-PV-01", "active_power_kw", "并网有功功率", 16920.6, "kW", "METER:total_active", 201, "W");
    pushTelemetry("d_meter_pv", "ST-PV-01", "power_factor", "功率因数", 0.982, "PF", "METER:PF", 201, "PF");
    pushTelemetry("d_weather_pv", "ST-PV-01", "irradiance_wm2", "斜面辐照度", 742.5, "W/m²", "WX:GHI_POA", null, null);
    pushTelemetry("d_weather_pv", "ST-PV-01", "ambient_temp_c", "环境温度", 24.8, "°C", "WX:TempAir", null, null);

    pushTelemetry("d_bat_01", "ST-ESS-01", "soc_pct", "荷电状态 SoC", 49.6, "%", "BAT01:SoC", 713, "SoC");
    pushTelemetry("d_bat_01", "ST-ESS-01", "soh_pct", "健康状态 SoH", 96.2, "%", "BAT01:SoH", 713, "SoH");
    pushTelemetry("d_bat_01", "ST-ESS-01", "available_energy_kwh", "可用能量", 4772.1, "kWh", "BAT01:WHAvail", 713, "WHAvail");
    pushTelemetry("d_bat_01", "ST-ESS-01", "temp_max_c", "最高单体温度", 34.5, "°C", "BAT01:TempMax", null, null);
    pushTelemetry("d_bat_01", "ST-ESS-01", "temp_spread_c", "簇内温差", 2.4, "°C", "derived:TempSpread", null, null);
    pushTelemetry("d_bat_01", "ST-ESS-01", "charge_power_kw", "充电功率", 3120.4, "kW", "PCS01:W", 701, "W");
    pushTelemetry("d_bat_01", "ST-ESS-01", "operating_state", "运行状态", 2, "state", "BAT01:Sta", 713, "Sta", { value_text: "充电运行" });
    pushTelemetry("d_bat_01", "ST-ESS-01", "insulation_resistance_mohm", "绝缘电阻", 4950, "MΩ", "BAT01:IR", null, null);

    pushTelemetry("d_bat_02", "ST-ESS-01", "soc_pct", "荷电状态 SoC", 41.7, "%", "BAT02:SoC", 713, "SoC");
    pushTelemetry("d_bat_02", "ST-ESS-01", "soh_pct", "健康状态 SoH", 92.8, "%", "BAT02:SoH", 713, "SoH");
    pushTelemetry("d_bat_02", "ST-ESS-01", "available_energy_kwh", "可用能量", 3870.0, "kWh", "BAT02:WHAvail", 713, "WHAvail");
    pushTelemetry("d_bat_02", "ST-ESS-01", "temp_max_c", "最高单体温度", 42.6, "°C", "BAT02:TempMax", null, null);
    pushTelemetry("d_bat_02", "ST-ESS-01", "temp_spread_c", "簇内温差", 7.8, "°C", "derived:TempSpread", null, null);
    pushTelemetry("d_bat_02", "ST-ESS-01", "charge_power_kw", "充电功率", 410.7, "kW", "PCS01:W", 701, "W");
    pushTelemetry("d_bat_02", "ST-ESS-01", "operating_state", "运行状态", 3, "state", "BAT02:Sta", 713, "Sta", { value_text: "限流运行" });
    pushTelemetry("d_bat_02", "ST-ESS-01", "insulation_resistance_mohm", "绝缘电阻", 3810, "MΩ", "BAT02:IR", null, null);

    pushTelemetry("d_pcs_01", "ST-ESS-01", "active_power_kw", "交流侧充电功率", 3531.1, "kW", "PCS01:W", 701, "W");
    pushTelemetry("d_pcs_01", "ST-ESS-01", "reactive_power_kvar", "无功功率", 32.5, "kvar", "PCS01:Var", 701, "Var");
    pushTelemetry("d_pcs_01", "ST-ESS-01", "operating_state", "运行状态", 4, "state", "PCS01:St", 701, "St", { value_text: "并网运行" });
    pushTelemetry("d_bms_01", "ST-ESS-01", "insulation_alarm_bits", "绝缘告警位", 0, "bitfield", "BMS01:PrtAlrms", 714, "PrtAlrms");
    pushTelemetry("d_hvac_01", "ST-ESS-01", "supply_temp_c", "送风温度", 19.8, "°C", "HVAC01:SupplyTemp", null, null);
    pushTelemetry("d_hvac_01", "ST-ESS-01", "return_temp_c", "回风温度", 31.4, "°C", "HVAC01:ReturnTemp", null, null);
    pushTelemetry("d_hvac_01", "ST-ESS-01", "running_state", "运行状态", 1, "state", "HVAC01:Run", null, null, { value_text: "制冷运行" });

    pushTelemetry("d_inv_hy01", "ST-HYBRID-01", "active_power_kw", "有功功率", 4110.2, "kW", "HYINV01:W", 701, "W");
    pushTelemetry("d_inv_hy01", "ST-HYBRID-01", "operating_state", "运行状态", 4, "state", "HYINV01:St", 701, "St", { value_text: "并网运行" });
    pushTelemetry("d_bat_hy01", "ST-HYBRID-01", "soc_pct", "荷电状态 SoC", 63.4, "%", "HYBAT01:SoC", 713, "SoC");
    pushTelemetry("d_bat_hy01", "ST-HYBRID-01", "soh_pct", "健康状态 SoH", 98.1, "%", "HYBAT01:SoH", 713, "SoH");
    pushTelemetry("d_bat_hy01", "ST-HYBRID-01", "available_energy_kwh", "可用能量", 18658.1, "kWh", "HYBAT01:WHAvail", 713, "WHAvail");

    telemetry.forEach((row) => add("telemetry_latest", row));

    const historyRows = [];
    const addHistorySeries = (stationId, deviceId, metric, latest, steps, driftPerStep) => {
      for (let i = steps; i >= 0; i -= 1) {
        const wave = Math.sin((i + deviceId.length) * 0.74) * latest * 0.018;
        const value = Math.max(0, latest + wave - i * driftPerStep);
        historyRows.push({
          station_id: stationId,
          device_id: deviceId,
          metric,
          value: Number(value.toFixed(2)),
          ts: ago(i * 5),
          quality: "good",
        });
      }
    };
    addHistorySeries("ST-PV-01", "d_inv_a01", "active_power_kw", 1642.8, 24, -3.2);
    addHistorySeries("ST-PV-01", "d_inv_a02", "active_power_kw", 2287.5, 24, -1.1);
    addHistorySeries("ST-PV-01", "d_inv_a01", "temperature_c", 49.2, 24, 0.08);
    addHistorySeries("ST-PV-01", "d_meter_pv", "active_power_kw", 16920.6, 24, -21.5);
    addHistorySeries("ST-ESS-01", "d_bat_01", "soc_pct", 49.6, 24, -0.22);
    addHistorySeries("ST-ESS-01", "d_bat_02", "soc_pct", 41.7, 24, -0.18);
    addHistorySeries("ST-ESS-01", "d_bat_01", "temp_max_c", 34.5, 24, 0.04);
    addHistorySeries("ST-ESS-01", "d_bat_02", "temp_max_c", 42.6, 24, 0.17);
    addHistorySeries("ST-HYBRID-01", "d_inv_hy01", "active_power_kw", 4110.2, 24, -4.2);
    addHistorySeries("ST-HYBRID-01", "d_bat_hy01", "soc_pct", 63.4, 24, -0.15);
    historyRows.forEach((row) => add("telemetry_history", row));

    const alarms = [
      {
        id: "ALM-PV-2601",
        station_id: "ST-PV-01",
        device_id: "d_inv_a01",
        code: "PV_DC_DISPERSION_HIGH",
        severity: "major",
        title: "A01 逆变器直流侧电流离散率偏高",
        message: "12 路 MPPT 中 3# 通道电流偏离组内中位数，连续 3 个采样周期超过演示阈值。",
        status: "active",
        started_at: ago(18),
        cleared_at: null,
        source_system: "DEMO-SCADA-SIM",
      },
      {
        id: "ALM-ESS-2602",
        station_id: "ST-ESS-01",
        device_id: "d_bat_02",
        code: "BESS_TEMP_AND_SOC_DEVIATION",
        severity: "high",
        title: "2#电池簇温差与 SoC 偏差超阈值",
        message: "2#簇最高单体温度 42.6°C、簇内温差 7.8°C，SoC 较同舱 1#簇低 7.9 个百分点。",
        status: "active",
        started_at: ago(23),
        cleared_at: null,
        source_system: "DEMO-SCADA-SIM",
      },
      {
        id: "ALM-ESS-2603",
        station_id: "ST-ESS-01",
        device_id: "d_hvac_01",
        code: "HVAC_DELTA_T_LOW",
        severity: "warning",
        title: "1#电池舱空调回风温差偏低",
        message: "回风与送风温差 11.6°C，低于演示模型关注阈值 12°C；需结合滤网与风道检查。",
        status: "active",
        started_at: ago(31),
        cleared_at: null,
        source_system: "DEMO-BAS-SIM",
      },
    ];
    alarms.forEach((alarm) => add("alarms", alarm));

    const algorithmResults = [
      {
        id: "DIAG-PV-20261225-01",
        station_id: "ST-PV-01",
        device_id: "d_inv_a01",
        kind: "diagnosis",
        title: "INV-A01 低功率异常诊断",
        model_name: "PV-Health-Diag",
        model_version: "2.3.1-demo",
        generated_at: ago(7),
        valid_until: new Date(Date.now() + 18 * 60_000).toISOString(),
        confidence: 0.8,
        summary:
          "在辐照度 742.5 W/m² 的同站对比中，INV-A01 归一化功率较 INV-A02 低 28.4%，结合直流电流离散率与温度，优先排查组串局部遮挡或积灰。",
        payload_json: JSON.stringify({
          hypotheses: [
            {
              cause: "组串局部遮挡或积灰",
              probability: 0.56,
              evidence: [
                "直流侧电流离散率 12.8%，3# MPPT 通道明显偏低",
                "同辐照度下 A01 归一化功率较 A02 低 28.4%",
                "A01 机内温度 49.2°C，未出现热失控特征",
              ],
              contradicting: ["设备通信质量 good，采样时间未过期"],
              verify: ["经审批安排红外热成像、IV 曲线测试与遮挡复核"],
            },
            {
              cause: "MPPT 采样通道或连接器接触异常",
              probability: 0.25,
              evidence: ["3# 通道电流偏低但整机仍并网运行"],
              contradicting: ["其他 MPPT 通道趋势一致，尚不能排除接触电阻变化"],
              verify: ["停电窗口内检查 MC4 连接器与采样通道"],
            },
            {
              cause: "组件或组串电气故障",
              probability: 0.19,
              evidence: ["3# 组串直流电流 8.12 A，低于模型组内参考区间"],
              contradicting: ["组串温度仅轻度升高，未见绝缘告警"],
              verify: ["安排钳流表与绝缘电阻测试"],
            },
          ],
          probability_calibration: "演示模型未经现场统计校准，概率仅用于候选假设排序。",
          missing_data: ["未接入红外图像", "未接入逐串 IV 曲线"],
        }),
        evidence_refs_json: JSON.stringify([
          "SCADA:INV-A01:active_power_kw",
          "SCADA:INV-A01:dc_current_dispersion_pct",
          "ALARM:ALM-PV-2601",
          "PEER:INV-A02:active_power_kw",
        ]),
      },
      {
        id: "DIAG-ESS-20261225-01",
        station_id: "ST-ESS-01",
        device_id: "d_bat_02",
        kind: "diagnosis",
        title: "BAT-CL-02 温升与 SoC 偏差诊断",
        model_name: "BESS-Cell-Health-Diag",
        model_version: "1.8.0-demo",
        generated_at: ago(9),
        valid_until: new Date(Date.now() + 15 * 60_000).toISOString(),
        confidence: 0.82,
        summary:
          "2#电池簇在充电工况下同时出现温差与 SoC 偏差扩大，热管理局部换热不足和单体一致性下降均有可能；当前证据不足以确认单一根因。",
        payload_json: JSON.stringify({
          hypotheses: [
            {
              cause: "电池簇内单体一致性下降",
              probability: 0.49,
              evidence: [
                "2#簇 SoC 41.7%，较同舱 1#簇低 7.9 个百分点",
                "2#簇 SoH 92.8%，低于 1#簇的 96.2%",
                "限流运行状态下 2#簇充电功率仅 410.7 kW",
              ],
              contradicting: ["绝缘电阻 3810 MΩ，绝缘告警位为 0"],
              verify: ["调取单体电压极差与充电末端曲线，开展容量标定"],
            },
            {
              cause: "热管理或风道局部换热不足",
              probability: 0.33,
              evidence: [
                "2#簇最高单体温度 42.6°C，簇内温差 7.8°C",
                "同舱空调回风与送风温差 11.6°C，处于关注区间",
              ],
              contradicting: ["1#簇温度 34.5°C、温差 2.4°C，说明系统整体制冷仍在运行"],
              verify: ["检查 2#簇周边风道、滤网、风机电流与出风温度"],
            },
            {
              cause: "BMS 采样偏差或通信干扰",
              probability: 0.18,
              evidence: ["温度与 SoC 两组派生量同时异常"],
              contradicting: ["主通信质量 good，告警连续多个采样周期稳定出现"],
              verify: ["交叉核对 BMS 原始单体表与便携式温度测量"],
            },
          ],
          probability_calibration: "演示模型未经现场统计校准，概率仅用于候选假设排序。",
          missing_data: ["未接入单体电压明细", "未接入红外热像", "未接入历史检修记录明细"],
        }),
        evidence_refs_json: JSON.stringify([
          "SCADA:BAT-CL-02:soc_pct",
          "SCADA:BAT-CL-02:temp_max_c",
          "SCADA:HVAC-BAT-01:return_temp_c",
          "ALARM:ALM-ESS-2602",
          "PEER:BAT-CL-01:soc_pct",
        ]),
      },
      {
        id: "FCST-PV-20261225-01",
        station_id: "ST-PV-01",
        device_id: null,
        kind: "forecast",
        title: "宣城光伏电站未来 4 小时功率预测",
        model_name: "PV-Power-Forecast",
        model_version: "4.2.0-demo",
        generated_at: ago(12),
        valid_until: new Date(Date.now() + 3.5 * 3600_000).toISOString(),
        confidence: 0.87,
        summary: "预计未来 15 分钟站内有功出力小幅上升，随后受云量变化影响在 15.8–17.4 MW 区间波动。",
        payload_json: JSON.stringify({
          horizon_minutes: 240,
          points: [
            { minutes_ahead: 15, predicted_mw: 17.12, lower_mw: 16.4, upper_mw: 17.8 },
            { minutes_ahead: 60, predicted_mw: 16.86, lower_mw: 15.7, upper_mw: 18.0 },
            { minutes_ahead: 120, predicted_mw: 16.21, lower_mw: 14.8, upper_mw: 17.6 },
            { minutes_ahead: 180, predicted_mw: 15.74, lower_mw: 13.9, upper_mw: 17.5 },
            { minutes_ahead: 240, predicted_mw: 15.92, lower_mw: 13.7, upper_mw: 18.1 },
          ],
        }),
        evidence_refs_json: JSON.stringify(["SCADA:METER-PCC-01", "WEATHER:WX-01", "FORECAST:NWP-DEMO"]),
      },
      {
        id: "FCST-HYBRID-20261225-01",
        station_id: "ST-HYBRID-01",
        device_id: null,
        kind: "forecast",
        title: "巢湖光储站未来 2 小时功率预测",
        model_name: "PV-Power-Forecast",
        model_version: "4.2.0-demo",
        generated_at: ago(10),
        valid_until: new Date(Date.now() + 1.8 * 3600_000).toISOString(),
        confidence: 0.9,
        summary: "预计光伏出力维持 4.0–4.3 MW，储能按调度计划于 18:00 后转入放电。",
        payload_json: JSON.stringify({
          horizon_minutes: 120,
          points: [
            { minutes_ahead: 15, predicted_mw: 4.18, lower_mw: 3.95, upper_mw: 4.39 },
            { minutes_ahead: 60, predicted_mw: 4.06, lower_mw: 3.7, upper_mw: 4.35 },
            { minutes_ahead: 120, predicted_mw: 3.91, lower_mw: 3.5, upper_mw: 4.28 },
          ],
        }),
        evidence_refs_json: JSON.stringify(["SCADA:HY-INV-01", "WEATHER:DEMO", "FORECAST:NWP-DEMO"]),
      },
    ];
    algorithmResults.forEach((row) => add("algorithm_results", row));

    const workOrders = [
      {
        id: "wo_pv_fan",
        code: "WO-20261225-001",
        station_id: "ST-PV-01",
        device_id: "d_inv_a02",
        title: "A02 逆变器散热风扇异响巡检",
        description: "巡检发现 2# 风扇启动噪声偏高，检查轴承与风道积尘，处理前保持现地观察。",
        priority: "medium",
        status: "处理中",
        assignee: "陈砚",
        evidence_refs_json: JSON.stringify(["INSPECTION:WO-SOURCE-1"]),
        created_by: "u_manager",
        created_at: ago(185),
        updated_at: ago(48),
        closed_at: null,
        row_version: 2,
      },
      {
        id: "wo_ess_hvac_done",
        code: "WO-20261224-003",
        station_id: "ST-ESS-01",
        device_id: "d_hvac_01",
        title: "1#电池舱空调滤网清洁",
        description: "按季度维护计划清洁滤网并复测送风温度。",
        priority: "low",
        status: "已完成",
        assignee: "陈砚",
        evidence_refs_json: JSON.stringify(["PLAN:Q4-PM"]),
        created_by: "u_manager",
        created_at: ago(1620),
        updated_at: ago(1320),
        closed_at: ago(1320),
        row_version: 3,
      },
      {
        id: "wo_hybrid_inspect",
        code: "WO-20261225-004",
        station_id: "ST-HYBRID-01",
        device_id: "d_inv_hy01",
        title: "光储区逆变器例行红外测温",
        description: "按月度巡检计划开展端子与直流汇流箱红外测温。",
        priority: "low",
        status: "待接单",
        assignee: null,
        evidence_refs_json: JSON.stringify(["PLAN:MONTHLY-IR"]),
        created_by: "u_manager",
        created_at: ago(70),
        updated_at: ago(70),
        closed_at: null,
        row_version: 1,
      },
    ];
    workOrders.forEach((row) => add("work_orders", row));

    const proposals = [
      {
        id: "AP-DEMO-001",
        title: "为 BAT-CL-02 创建热管理与一致性联合检查工单",
        tool_name: "workorder.create",
        station_id: "ST-ESS-01",
        target_type: "device",
        target_id: "d_bat_02",
        args_json: JSON.stringify({
          station_id: "ST-ESS-01",
          device_id: "d_bat_02",
          title: "BAT-CL-02 温差与 SoC 偏差联合检查",
          description:
            "核对单体电压与温度明细，检查 2#簇风道、滤网与出风温度，复核 BMS 采样；作业前执行储能现场风险交底。",
          priority: "high",
          evidence_refs: ["DIAG-ESS-20261225-01", "ALM-ESS-2602", "ALM-ESS-2603"],
        }),
        risk_level: "medium",
        rationale: "诊断模型提示热管理与一致性两类假设并存，现场检查可用于补充证据并收敛候选原因。",
        evidence_json: JSON.stringify(["DIAG-ESS-20261225-01", "ALM-ESS-2602", "ALM-ESS-2603"]),
        requested_by: "u_engineer",
        requested_at: ago(11),
        required_permission: "approval.decide",
        status: "pending",
        decided_by: null,
        decided_at: null,
        decision_note: null,
        executed_at: null,
        result_json: null,
        target_version: 6,
        data_observed_at: observedAt,
        expires_at: new Date(Date.now() + 45 * 60_000).toISOString(),
      },
      {
        id: "AP-DEMO-002",
        title: "将 INV-A01 有功功率上限设为额定值的 70%",
        tool_name: "control.request",
        station_id: "ST-PV-01",
        target_type: "device",
        target_id: "d_inv_a01",
        args_json: JSON.stringify({
          device_id: "d_inv_a01",
          action: "set_power_limit",
          value_pct: 70,
          duration_min: 30,
          reason: "在组串异常排查期间，申请临时限制出力以降低直流侧偏载风险。",
          evidence_refs: ["DIAG-PV-20261225-01", "ALM-PV-2601"],
        }),
        risk_level: "high",
        rationale: "控制类写操作。此演示环境仅写入隔离模拟网关，不会连接或操作真实设备。",
        evidence_json: JSON.stringify(["DIAG-PV-20261225-01", "ALM-PV-2601"]),
        requested_by: "u_operator",
        requested_at: ago(6),
        required_permission: "approval.decide",
        status: "pending",
        decided_by: null,
        decided_at: null,
        decision_note: null,
        executed_at: null,
        result_json: null,
        target_version: 7,
        data_observed_at: observedAt,
        expires_at: new Date(Date.now() + 24 * 60_000).toISOString(),
      },
    ];
    proposals.forEach((row) => add("approval_proposals", row));

    const documents = [
      {
        id: "DOC-DEMO-PV-SOP",
        title: "光伏逆变器低功率与组串异常排查 SOP",
        publisher: "本项目原创演示规程",
        doc_type: "演示 SOP",
        version: "v1.0-demo",
        url: "",
        published_at: "2026-12-25",
        accessed_at: nowIso(),
        source_kind: "original_demo",
        license_note: "为本项目原创编写，仅用于展示受控 Agent 如何引用内部规程，不代表任何客户或标准原文。",
        summary: "规定先核验数据质量、再比较同站对象、引用模型证据并经受控工单闭环的演示流程。",
      },
      {
        id: "DOC-DEMO-BESS-SOP",
        title: "储能电池簇温差与 SoC 偏差排查 SOP",
        publisher: "本项目原创演示规程",
        doc_type: "演示 SOP",
        version: "v1.0-demo",
        url: "",
        published_at: "2026-12-25",
        accessed_at: nowIso(),
        source_kind: "original_demo",
        license_note: "为本项目原创编写，仅用于展示受控 Agent 如何引用内部规程，不代表任何客户或标准原文。",
        summary: "规定并行验证热管理与电池一致性假设、按风险升级并禁止 Agent 自行下发控制。",
      },
      {
        id: "DOC-DEMO-WO-SOP",
        title: "运维工单审批与闭环演示 SOP",
        publisher: "本项目原创演示规程",
        doc_type: "演示 SOP",
        version: "v1.0-demo",
        url: "",
        published_at: "2026-12-25",
        accessed_at: nowIso(),
        source_kind: "original_demo",
        license_note: "为本项目原创编写，仅用于演示。",
        summary: "定义申请、审批、执行、验收与模型反馈的审计字段及职责分离要求。",
      },
      {
        id: "SUNSPEC-701",
        title: "SunSpec Model 701 — DER AC Measurement",
        publisher: "SunSpec Alliance",
        doc_type: "公开数据模型",
        version: "models/master（2026-12-25 核验）",
        url: "https://github.com/sunspec/models/blob/master/json/model_701.json",
        published_at: "",
        accessed_at: nowIso(),
        source_kind: "public_reference",
        license_note: "公开模型定义；此处仅引用字段名、单位和含义，运行数据为合成值。",
        summary: "DER 交流量测模型，包含 St、Alrm、W、VA、Var、PF、A 等点位。",
      },
      {
        id: "SUNSPEC-713",
        title: "SunSpec Model 713 — DER Storage Capacity",
        publisher: "SunSpec Alliance",
        doc_type: "公开数据模型",
        version: "models/master（2026-12-25 核验）",
        url: "https://github.com/sunspec/models/blob/master/json/model_713.json",
        published_at: "",
        accessed_at: nowIso(),
        source_kind: "public_reference",
        license_note: "公开模型定义；此处仅引用字段和公式，运行数据为合成值。",
        summary: "DER 储能容量模型，包含 WHRtg、WHAvail、SoC、SoH、Sta。",
      },
      {
        id: "SUNSPEC-714",
        title: "SunSpec Model 714 — DER DC Measurement",
        publisher: "SunSpec Alliance",
        doc_type: "公开数据模型",
        version: "models/master（2026-12-25 核验）",
        url: "https://github.com/sunspec/models/blob/master/json/model_714.json",
        published_at: "",
        accessed_at: nowIso(),
        source_kind: "public_reference",
        license_note: "公开模型定义；此处仅引用字段，运行数据为合成值。",
        summary: "DER 直流测量模型，包含 DCA、DCW、DCWhInj、DCWhAbs、PrtAlrms。",
      },
      {
        id: "NREL-O&M-2018",
        title: "Best Practices for Operation and Maintenance of Photovoltaic and Energy Storage Systems, 3rd Edition",
        publisher: "NREL / Sandia / SunSpec Alliance",
        doc_type: "公开行业指南",
        version: "NREL/TP-7A40-73822",
        url: "https://www.osti.gov/biblio/1489002",
        published_at: "2018-12-21",
        accessed_at: nowIso(),
        source_kind: "public_reference",
        license_note: "仅引用 OSTI 公开元数据与摘要，不复制报告全文。",
        summary: "面向光伏及光储系统运维，目标是降低 O&M 成本、提高有效性并让运维成本更可预测。",
      },
      {
        id: "GB-T-40090-2021",
        title: "GB/T 40090-2021 储能电站运行维护规程",
        publisher: "国家市场监督管理总局 / 国家标准化管理委员会",
        doc_type: "国家标准（题录）",
        version: "GB/T 40090-2021",
        url: "https://openstd.samr.gov.cn/bzgk/std/newGbInfo",
        published_at: "2021-04-30",
        accessed_at: nowIso(),
        source_kind: "public_reference",
        license_note: "仅登记题录与公开范围信息，未复制标准正文；应用内处置规则为原创演示 SOP。",
        summary: "面向储能电站运行、维护与故障处理的推荐性国家标准题录，不替代正式授权文本和站内规程。",
      },
    ];
    documents.forEach((row) => add("documents", row));

    const chunks = [
      {
        id: "K-PV-01",
        document_id: "DOC-DEMO-PV-SOP",
        section: "4.1",
        heading: "先核验数据质量",
        content: "任何功率偏低结论生成前，必须确认采样时间未过期、通信质量为 good、同一设备存在连续历史点；数据过期或质量异常时只能提出通信检查，不得解释为设备故障。",
        keywords: "光伏 逆变器 功率低 数据质量 通信 过期 组串",
        source_kind: "original_demo",
      },
      {
        id: "K-PV-02",
        document_id: "DOC-DEMO-PV-SOP",
        section: "4.2",
        heading: "同辐照同容量对象对比",
        content: "对比相邻逆变器时应同时核对辐照度、额定容量和运行状态，优先使用归一化功率；不得仅凭单台瞬时功率低于额定值判定故障。",
        keywords: "光伏 逆变器 辐照度 相邻 归一化 功率 对比 组串 遮挡 积灰",
        source_kind: "original_demo",
      },
      {
        id: "K-PV-03",
        document_id: "DOC-DEMO-PV-SOP",
        section: "4.3",
        heading: "证据不足时的候选原因",
        content: "模型输出必须并列展示各候选原因、支持证据、矛盾证据和待验证项。没有红外图像、IV 曲线或现场测量时，不得将积灰、组件故障等候选原因表述为已确认根因。",
        keywords: "光伏 诊断 根因 概率 证据 红外 IV 曲线 遮挡 积灰 故障",
        source_kind: "original_demo",
      },
      {
        id: "K-PV-04",
        document_id: "DOC-DEMO-PV-SOP",
        section: "4.4",
        heading: "现场检查与工单闭环",
        content: "现场检查应通过已审批工单安排，优先执行红外测温、钳流表测量与 IV 曲线测试；完成后回填复测功率、处理措施、更换物料与是否关闭模型告警，形成可审计闭环。",
        keywords: "光伏 工单 巡检 红外 复测 闭环 消缺",
        source_kind: "original_demo",
      },
      {
        id: "K-ESS-01",
        document_id: "DOC-DEMO-BESS-SOP",
        section: "5.1",
        heading: "确认量测质量与安全告警",
        content: "分析储能电池簇前，先核对 SoC、SoH、温差、绝缘电阻和运行状态的采样时间与质量。出现烟感、可燃气体、明火、绝缘急剧下降或温升失控等信号时，应走现场应急程序，不由 Agent 继续远程排查。",
        keywords: "储能 电池簇 SoC SoH 温差 绝缘 热失控 应急 告警",
        source_kind: "original_demo",
      },
      {
        id: "K-ESS-02",
        document_id: "DOC-DEMO-BESS-SOP",
        section: "5.2",
        heading: "并列验证电池与热管理假设",
        content: "SoC 偏差与温差同时出现时，应并列检查单体一致性、热管理风道和 BMS 采样偏差。将同舱邻簇、空调送风/回风温度与原始 BMS 采样交叉核对，当前证据不足时保留多个候选假设。",
        keywords: "储能 电池簇 一致性 热管理 空调 BMS 采样 SoC 温差 根因",
        source_kind: "original_demo",
      },
      {
        id: "K-ESS-03",
        document_id: "DOC-DEMO-BESS-SOP",
        section: "5.3",
        heading: "检修与降出力审批",
        content: "涉及停止充电、限制出力、切换运行方式或可能影响电池安全的操作，必须形成含目标、参数、时限、证据和回滚方案的高风险提案，由未发起申请的授权审批人确认；Agent 不得自动批准或直接下发。",
        keywords: "储能 控制 停止充电 限功率 审批 授权 回滚 风险",
        source_kind: "original_demo",
      },
      {
        id: "K-WO-01",
        document_id: "DOC-DEMO-WO-SOP",
        section: "6.1",
        heading: "提案与职责分离",
        content: "Agent 只能提交待审批提案。申请人、审批人和执行人应有清晰身份记录；审批人必须具备目标电站的范围权限，且不得批准自己发起的提案。",
        keywords: "工单 审批 提案 职责分离 权限 自批 审计",
        source_kind: "original_demo",
      },
      {
        id: "K-WO-02",
        document_id: "DOC-DEMO-WO-SOP",
        section: "6.2",
        heading: "批准前复核与闭环证据",
        content: "批准时应重新检查对象版本、权限、提案有效期与数据新鲜度。工单关闭必须补充现场测量、处理记录、复测结果与模型反馈，供后续准确率评估和案例检索。",
        keywords: "工单 审批 过期 版本 数据新鲜度 闭环 复测 反馈",
        source_kind: "original_demo",
      },
      {
        id: "K-SUN-701",
        document_id: "SUNSPEC-701",
        section: "DERMeasureAC",
        heading: "交流有功与状态字段",
        content: "SunSpec 701 的总有功功率 W 以 W 为单位，官方说明发电为正、吸收为负；St 表示运行状态，Alrm 为活动告警位域，另有 VA、Var、PF、A 等交流量。",
        keywords: "SunSpec 701 有功功率 正负 方向 发电 吸收 状态 告警",
        source_kind: "public_reference",
      },
      {
        id: "K-SUN-713",
        document_id: "SUNSPEC-713",
        section: "DERStorageCapacity",
        heading: "SoC、SoH 与可用能量",
        content: "SunSpec 713 给出额定能量 WHRtg、可用能量 WHAvail、SoC、SoH 和状态 Sta，并明确公式：WHAvail = WHRtg * SoC * SoH。",
        keywords: "SunSpec 713 储能 SoC SoH 额定能量 可用能量 WHRtg WHAvail 公式",
        source_kind: "public_reference",
      },
      {
        id: "K-SUN-714",
        document_id: "SUNSPEC-714",
        section: "DERDCMeasurement",
        heading: "直流测量字段",
        content: "SunSpec 714 定义 DCA、DCW、DCWhInj、DCWhAbs 与端口告警位域 PrtAlrms，可用于组织逆变器直流侧时序遥测语义。",
        keywords: "SunSpec 714 直流 电流 功率 告警 逆变器 组串",
        source_kind: "public_reference",
      },
      {
        id: "K-NREL-01",
        document_id: "NREL-O&M-2018",
        section: "Abstract",
        heading: "光伏与储能运维指南的目标",
        content: "NREL/TP-7A40-73822 的公开摘要指出，指南旨在降低光伏及光储系统运维成本、提高运维有效性，并通过更标准化的规划与交付提升成本和性能的可预测性。",
        keywords: "NREL 光伏 储能 运维 O&M 成本 标准化 可靠性",
        source_kind: "public_reference",
      },
      {
        id: "K-GB-40090",
        document_id: "GB-T-40090-2021",
        section: "题录说明",
        heading: "标准使用边界",
        content: "GB/T 40090-2021《储能电站运行维护规程》为本系统提供中文标准题录背景。本演示系统不复制标准正文，不将原创演示 SOP 冒充该国标条款；生产部署应导入获授权的正式标准、设备手册和站内规程。",
        keywords: "GB/T 40090 储能 运维 规程 标准 使用边界",
        source_kind: "public_reference",
      },
    ];
    chunks.forEach((row) => add("knowledge_chunks", row));

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const systemActor = {
    actor_id: "system",
    actor_name: "系统初始化",
    actor_role: "system",
  };
  appendAudit(db, {
    ...systemActor,
    action: "database.seed",
    outcome: "allowed",
    result_summary: "初始化 3 座合成演示电站、12 个设备对象、遥测、算法结果、工单和知识库。",
  });
  appendAudit(db, {
    ...systemActor,
    action: "proposal.seed",
    target_type: "approval_proposal",
    target_id: "AP-DEMO-001",
    outcome: "pending_approval",
    result_summary: "演示用待审批工单提案。",
  });
  appendAudit(db, {
    ...systemActor,
    action: "proposal.seed",
    target_type: "approval_proposal",
    target_id: "AP-DEMO-002",
    outcome: "pending_approval",
    result_summary: "演示用高风险模拟控制提案。",
  });
}

export function parseUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    title: row.title,
    can_approve: Boolean(row.can_approve),
    permissions: JSON.parse(row.permissions_json),
  };
}

export function appendSimulatedTelemetry(db) {
  const latestRows = db
    .prepare(
      `SELECT * FROM telemetry_latest
       WHERE metric IN ('active_power_kw','soc_pct','temp_max_c','irradiance_wm2')
         AND device_id IN ('d_inv_a01','d_inv_a02','d_bat_01','d_bat_02','d_meter_pv','d_weather_pv')`,
    )
    .all();
  const ts = nowIso();
  const update = db.prepare(
    "UPDATE telemetry_latest SET value = ?, observed_at = ?, ingested_at = ? WHERE device_id = ? AND metric = ?",
  );
  const insert = db.prepare(
    "INSERT INTO telemetry_history (station_id, device_id, metric, value, ts, quality) VALUES (?, ?, ?, ?, ?, 'good')",
  );
  db.exec("BEGIN");
  try {
    for (const row of latestRows) {
      if (row.value == null) continue;
      const amplitude = row.metric === "soc_pct" ? 0.04 : Math.max(0.05, Math.abs(row.value) * 0.0015);
      const drift = row.device_id === "d_bat_02" && row.metric === "temp_max_c" ? 0.025 : 0;
      const next = Math.max(
        0,
        Math.min(
          row.metric === "soc_pct" ? 100 : 100000,
          row.value + (Math.random() - 0.5) * 2 * amplitude + drift,
        ),
      );
      const rounded = Number(next.toFixed(2));
      update.run(rounded, ts, ts, row.device_id, row.metric);
      insert.run(row.station_id, row.device_id, row.metric, rounded, ts);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
