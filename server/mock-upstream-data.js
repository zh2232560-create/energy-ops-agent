import fs from "node:fs";

const FIXTURE_URL = new URL("./fixtures/mock-upstream.json", import.meta.url);

const ISO_FIELDS = {
  telemetry_latest: ["observed_at", "ingested_at"],
  telemetry_history: ["ts"],
  alarms: ["started_at", "cleared_at"],
  algorithm_results: ["generated_at", "valid_until"],
  workOrders: ["created_at", "updated_at", "closed_at"],
};

const USER_NAMES = {
  u_operator: "张海港",
  u_engineer: "陈砚",
  u_manager: "周岚",
  u_deputy: "宋宁",
  u_auditor: "林澈",
};

const safeJson = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

export function loadMockFixture() {
  return JSON.parse(fs.readFileSync(FIXTURE_URL, "utf8"));
}

export function createMockState(fixture = loadMockFixture(), { now = Date.now() } = {}) {
  const state = structuredClone(fixture);
  state.workOrders = state.work_orders || [];
  delete state.work_orders;
  state.idempotency = new Map();
  state.faults = [];
  state.nextHistoryId =
    Math.max(0, ...(state.telemetry_history || []).map((row) => Number(row.id) || 0)) + 1;

  shiftFixtureTimes(state, now);
  return state;
}

function shiftFixtureTimes(state, now) {
  const timestamps = [];
  for (const [table, fields] of Object.entries(ISO_FIELDS)) {
    for (const row of state[table] || []) {
      for (const field of fields) {
        // valid_until is a forward-looking validity window, not "now".
        // Anchoring on it would shift observed_at into the past and make
        // fresh telemetry look stale.
        if (table === "algorithm_results" && field === "valid_until") continue;
        const value = Date.parse(row[field] || "");
        if (Number.isFinite(value)) timestamps.push(value);
      }
    }
  }
  const newest = timestamps.length ? Math.max(...timestamps) : now;
  const shift = now - newest;
  for (const [table, fields] of Object.entries(ISO_FIELDS)) {
    for (const row of state[table] || []) {
      for (const field of fields) {
        const value = Date.parse(row[field] || "");
        if (Number.isFinite(value)) row[field] = new Date(value + shift).toISOString();
      }
    }
  }
}

export function serializeDevice(row) {
  if (!row) return null;
  const { metadata_json: metadataJson, ...rest } = row;
  return { ...rest, metadata: safeJson(metadataJson, {}) };
}

export function serializeTelemetry(row, state) {
  if (!row) return null;
  const device = state.devices.find((item) => item.id === row.device_id);
  return {
    ...row,
    device_code: device?.code || null,
    device_name: device?.name || null,
    device_type: device?.type || null,
    station_id: row.station_id || device?.station_id || null,
  };
}

export function serializeAlarm(row, state) {
  if (!row) return null;
  const device = state.devices.find((item) => item.id === row.device_id);
  return {
    ...row,
    device_code: device?.code || null,
    device_name: device?.name || null,
  };
}

export function serializeAlgorithmResult(row, state) {
  if (!row) return null;
  const device = state.devices.find((item) => item.id === row.device_id);
  const { payload_json: payloadJson, evidence_refs_json: evidenceJson, ...rest } = row;
  return {
    ...rest,
    device_code: device?.code || null,
    device_name: device?.name || null,
    payload: safeJson(payloadJson, {}),
    evidence_refs: safeJson(evidenceJson, []),
  };
}

export function serializeWorkOrder(row, state) {
  if (!row) return null;
  const station = state.stations.find((item) => item.id === row.station_id);
  const device = state.devices.find((item) => item.id === row.device_id);
  const { evidence_refs_json: evidenceJson, ...rest } = row;
  return {
    ...rest,
    station_name: station?.name || null,
    device_code: device?.code || null,
    device_name: device?.name || null,
    creator_name: USER_NAMES[row.created_by] || row.created_by,
    evidence_refs: safeJson(evidenceJson, []),
  };
}

export function advanceMockTelemetry(state, now = Date.now()) {
  const ts = new Date(now).toISOString();
  const targetIds = new Set([
    "d_inv_a01",
    "d_inv_a02",
    "d_bat_01",
    "d_bat_02",
    "d_meter_pv",
    "d_weather_pv",
  ]);
  const metrics = new Set(["active_power_kw", "soc_pct", "temp_max_c", "irradiance_wm2"]);

  for (const row of state.telemetry_latest) {
    if (!targetIds.has(row.device_id) || !metrics.has(row.metric) || row.value == null) continue;
    const amplitude = row.metric === "soc_pct" ? 0.04 : Math.max(0.05, Math.abs(row.value) * 0.0015);
    const drift = row.device_id === "d_bat_02" && row.metric === "temp_max_c" ? 0.025 : 0;
    const ceiling = row.metric === "soc_pct" ? 100 : 100000;
    const next = Math.max(0, Math.min(ceiling, row.value + Math.sin(now / 9000 + row.id) * amplitude + drift));
    row.value = Number(next.toFixed(2));
    row.observed_at = ts;
    row.ingested_at = ts;
    state.telemetry_history.push({
      id: state.nextHistoryId++,
      station_id: row.station_id,
      device_id: row.device_id,
      metric: row.metric,
      value: row.value,
      ts,
      quality: "good",
    });
  }

  if (state.telemetry_history.length > 500) {
    state.telemetry_history.splice(0, state.telemetry_history.length - 500);
  }
}
