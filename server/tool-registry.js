import crypto from "node:crypto";
import { z } from "zod";
import { appendAudit, parseUser } from "./db.js";
import { ToolError } from "./tool-error.js";
import { createUpstreamClient } from "./upstream-client.js";

const nowIso = () => new Date().toISOString();
const safeJson = (text, fallback = []) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

const withoutOptions = (schema, description) => ({
  schema,
  parameters: z.toJSONSchema(schema, { target: "draft-7" }),
  description,
});

const latestObservedAt = (measurements) =>
  measurements
    .map((row) => row.observed_at)
    .filter(Boolean)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] || null;

export function createToolRegistry(
  db,
  { upstream = createUpstreamClient(), dataMode = "mock" } = {},
) {
  const simulatedFor = (value) =>
    value === undefined || value === null ? dataMode === "mock" : Boolean(value);
  const scopeCache = new Map();
  const scopesFor = (userId) => {
    if (!scopeCache.has(userId)) {
      const rows = db
        .prepare("SELECT station_id FROM user_station_scopes WHERE user_id = ? ORDER BY station_id")
        .all(userId);
      scopeCache.set(userId, rows.map((row) => row.station_id));
    }
    return scopeCache.get(userId);
  };
  const scopeSql = (userId) => {
    const scopes = scopesFor(userId);
    if (scopes.length === 0) return { clause: "1 = 0", params: [] };
    return {
      clause: `IN (${scopes.map(() => "?").join(",")})`,
      params: scopes,
    };
  };
  const assertStationScope = (user, stationId) => {
    if (!scopesFor(user.id).includes(stationId)) {
      throw new ToolError(
        "STATION_OUT_OF_SCOPE",
        `身份「${user.title}」无权访问电站 ${stationId}。`,
        403,
      );
    }
  };
  const requireStation = async (user, stationId) => {
    const station = await upstream.getStation(stationId);
    assertStationScope(user, station.id);
    return station;
  };
  const requireDevice = async (user, deviceId) => {
    const device = await upstream.getDevice({ deviceId });
    assertStationScope(user, device.station_id);
    return device;
  };
  const requireWorkOrder = async (user, workOrderId) => {
    const workOrder = await upstream.getWorkOrder(workOrderId);
    assertStationScope(user, workOrder.station_id);
    return workOrder;
  };
  const serializeProposal = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      tool_name: row.tool_name,
      station_id: row.station_id,
      station_name: row.station_name || null,
      target_type: row.target_type,
      target_id: row.target_id,
      target_code: row.target_code || null,
      target_name: row.target_name || null,
      args: safeJson(row.args_json, {}),
      risk_level: row.risk_level,
      rationale: row.rationale,
      evidence: safeJson(row.evidence_json, []),
      requested_by: row.requested_by,
      requester_name: row.requester_name || null,
      requester_title: row.requester_title || null,
      requested_at: row.requested_at,
      status: row.status,
      decided_by: row.decided_by,
      decider_name: row.decider_name || null,
      decided_at: row.decided_at,
      decision_note: row.decision_note,
      executed_at: row.executed_at,
      result: row.result_json ? safeJson(row.result_json, null) : null,
      target_version: row.target_version,
      data_observed_at: row.data_observed_at,
      execution_claimed_at: row.execution_claimed_at || null,
      expires_at: row.expires_at,
      expired: row.status === "pending" && new Date(row.expires_at).getTime() <= Date.now(),
    };
  };
  const proposalSelect = `
    SELECT p.*, u.name AS requester_name, u.title AS requester_title,
      du.name AS decider_name
    FROM approval_proposals p
    JOIN users u ON u.id = p.requested_by
    LEFT JOIN users du ON du.id = p.decided_by
  `;

  const tools = new Map();
  const register = (definition) => tools.set(definition.name, definition);

  register({
    name: "ops.dashboard",
    description: "读取当前身份可见的电站概览、设备数量、活动告警、实时关键量、预测与诊断摘要。",
    permission: "asset.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({ station_id: z.string().min(1).optional() }).strict(), "电站概览"),
    async execute(ctx, args) {
      if (args.station_id) await requireStation(ctx.user, args.station_id);
      const allowedIds = new Set(scopesFor(ctx.user.id));
      const allStations = await upstream.listStations({ requestId: ctx.requestId });
      const stations = allStations
        .filter(
          (station) =>
            allowedIds.has(station.id) && (!args.station_id || station.id === args.station_id),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      if (stations.length === 0) {
        return {
          stations: [],
          recent_diagnoses: [],
          simulated: dataMode === "mock",
          generated_at: nowIso(),
        };
      }

      const keyMetricNames = new Set([
        "active_power_kw",
        "soc_pct",
        "soh_pct",
        "temp_max_c",
        "irradiance_wm2",
        "charge_power_kw",
      ]);
      const detail = await Promise.all(
        stations.map(async (station) => {
          const [devices, realtime, alarmData, forecastData, diagnosisData] = await Promise.all([
            upstream.listDevices(station.id, { requestId: ctx.requestId }),
            upstream.getRealtime({ stationId: station.id }, { requestId: ctx.requestId }),
            upstream.getAlarms({ stationId: station.id }, { requestId: ctx.requestId }),
            upstream.getForecast({ stationId: station.id }, { requestId: ctx.requestId }),
            upstream.getStationDiagnoses({ stationId: station.id }, { requestId: ctx.requestId }),
          ]);
          const activeAlarms = (alarmData.alarms || []).filter((alarm) => alarm.status === "active");
          const forecast = forecastData.found ? forecastData.forecast : null;
          return {
            station: {
              ...station,
              device_count: devices.length,
              active_alarm_count: activeAlarms.length,
              key_metrics: (realtime.measurements || []).filter((row) =>
                keyMetricNames.has(row.metric),
              ),
              active_alarms: activeAlarms.map((alarm) => ({
                id: alarm.id,
                device_id: alarm.device_id,
                device_code: alarm.device_code,
                severity: alarm.severity,
                title: alarm.title,
                started_at: alarm.started_at,
              })),
              forecast: forecast
                ? {
                    id: forecast.id,
                    title: forecast.title,
                    summary: forecast.summary,
                    confidence: forecast.confidence,
                    model: `${forecast.model_name} ${forecast.model_version}`,
                    generated_at: forecast.generated_at,
                    valid_until: forecast.valid_until,
                    payload: forecast.payload,
                  }
                : null,
            },
            diagnoses: (diagnosisData.diagnoses || []).map((row) => ({
              id: row.id,
              station_id: row.station_id,
              device_id: row.device_id,
              device_code: row.device_code,
              title: row.title,
              summary: row.summary,
              confidence: row.confidence,
              model_name: row.model_name,
              model_version: row.model_version,
              generated_at: row.generated_at,
              valid_until: row.valid_until,
            })),
            source: realtime.source_system || "UPSTREAM-SCADA",
          };
        }),
      );
      return {
        stations: detail.map((item) => item.station),
        recent_diagnoses: detail
          .flatMap((item) => item.diagnoses)
          .sort((a, b) => Date.parse(b.generated_at) - Date.parse(a.generated_at)),
        simulated: dataMode === "mock",
        data_origin: `${detail[0]?.source || "UPSTREAM-SCADA"} / UPSTREAM-ALGORITHM-API`,
        generated_at: nowIso(),
      };
    },
  });

  register({
    name: "asset.list_stations",
    description: "通过资产台账上游 API 列出于当前用户电站范围权限内的电站对象。",
    permission: "asset.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({}).strict(), "电站台账"),
    async execute(ctx) {
      const allowed = new Set(scopesFor(ctx.user.id));
      const stations = await upstream.listStations({ requestId: ctx.requestId });
      return {
        stations: stations
          .filter((station) => allowed.has(station.id))
          .sort((a, b) => a.id.localeCompare(b.id)),
      };
    },
  });

  register({
    name: "asset.list_devices",
    description:
      "通过资产台账 API 列出台账中某电站的设备对象，并通过 SCADA API 补充最新遥测摘要；电站必须在权限范围内。",
    permission: "asset.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({ station_id: z.string().min(1) }).strict(), "设备台账"),
    async execute(ctx, args) {
      const station = await requireStation(ctx.user, args.station_id);
      const [devices, realtime] = await Promise.all([
        upstream.listDevices(station.id, { requestId: ctx.requestId }),
        upstream.getRealtime({ stationId: station.id }, { requestId: ctx.requestId }),
      ]);
      const byDevice = new Map();
      for (const row of realtime.measurements || []) {
        if (!byDevice.has(row.device_id)) byDevice.set(row.device_id, []);
        byDevice.get(row.device_id).push(row);
      }
      return {
        station,
        devices: devices
          .sort((a, b) => a.code.localeCompare(b.code))
          .map((device) => ({
            ...device,
            latest: byDevice.get(device.id) || [],
          })),
      };
    },
  });

  register({
    name: "asset.get_device",
    description: "通过资产台账 API 按设备 ID 或编码读取设备、额定参数、协议映射和当前版本号。",
    permission: "asset.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          device_id: z.string().min(1).optional(),
          device_code: z.string().min(1).optional(),
        })
        .strict()
        .refine((value) => Boolean(value.device_id || value.device_code), {
          message: "device_id 或 device_code 必填",
        }),
      "单个设备台账对象",
    ),
    async execute(ctx, args) {
      const device = await upstream.getDevice(
        { deviceId: args.device_id, deviceCode: args.device_code },
        { requestId: ctx.requestId },
      );
      assertStationScope(ctx.user, device.station_id);
      const station = await upstream.getStation(device.station_id, { requestId: ctx.requestId });
      return { device, station };
    },
  });

  register({
    name: "scada.get_realtime",
    description:
      "通过 SCADA/传感器上游 API 查询实时功率、状态、温度、量测质量和储能 SoC/SoH；至少提供 device_id 或 station_id。",
    permission: "scada.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          device_id: z.string().min(1).optional(),
          station_id: z.string().min(1).optional(),
          metrics: z.array(z.string().min(1)).max(20).optional(),
        })
        .strict()
        .refine((value) => Boolean(value.device_id || value.station_id), {
          message: "device_id 或 station_id 至少提供一个",
        }),
      "实时量测",
    ),
    async execute(ctx, args) {
      if (args.device_id) await requireDevice(ctx.user, args.device_id);
      else await requireStation(ctx.user, args.station_id);
      const data = await upstream.getRealtime(
        {
          deviceId: args.device_id,
          stationId: args.station_id,
          metrics: args.metrics,
        },
        { requestId: ctx.requestId },
      );
      return {
        ...data,
        measurements: data.measurements || [],
        simulated: simulatedFor(data.simulated),
        source_system: data.source_system || "UPSTREAM-SCADA",
        queried_at: data.queried_at || nowIso(),
      };
    },
  });

  register({
    name: "scada.get_history",
    description: "通过 SCADA 上游 API 查询历史时序，按时间升序返回，用于趋势核验。",
    permission: "scada.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          device_id: z.string().min(1),
          metric: z.string().min(1),
          window_minutes: z.number().int().min(5).max(1440).default(120),
        })
        .strict(),
      "历史时序",
    ),
    async execute(ctx, args) {
      const device = await requireDevice(ctx.user, args.device_id);
      const data = await upstream.getHistory(
        {
          deviceId: device.id,
          metric: args.metric,
          windowMinutes: args.window_minutes,
        },
        { requestId: ctx.requestId },
      );
      return {
        device: {
          id: device.id,
          code: device.code,
          name: device.name,
          station_id: device.station_id,
          type: device.type,
        },
        metric: args.metric,
        window_minutes: args.window_minutes,
        points: data.points || [],
        simulated: simulatedFor(data.simulated),
        source_system: data.source_system || "UPSTREAM-SCADA",
      };
    },
  });

  register({
    name: "scada.get_active_alarms",
    description: "通过 SCADA/传感器上游 API 查询设备或有权电站告警及原始消息。",
    permission: "scada.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          station_id: z.string().min(1).optional(),
          device_id: z.string().min(1).optional(),
          include_cleared: z.boolean().default(false),
        })
        .strict()
        .refine((value) => Boolean(value.station_id || value.device_id), {
          message: "station_id 或 device_id 至少提供一个",
        }),
      "活动告警",
    ),
    async execute(ctx, args) {
      if (args.device_id) await requireDevice(ctx.user, args.device_id);
      else await requireStation(ctx.user, args.station_id);
      const data = await upstream.getAlarms(
        {
          deviceId: args.device_id,
          stationId: args.station_id,
          includeCleared: args.include_cleared,
        },
        { requestId: ctx.requestId },
      );
      return {
        alarms: data.alarms || [],
        simulated: simulatedFor(data.simulated),
        source_systems: data.source_systems || ["UPSTREAM-SCADA"],
      };
    },
  });

  register({
    name: "algorithm.get_diagnosis",
    description:
      "通过算法服务 API 读取指定设备最新诊断结果，包括模型版本、有效期、候选原因、概率、支持和矛盾证据。",
    permission: "algorithm.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({ device_id: z.string().min(1) }).strict(), "设备算法诊断"),
    async execute(ctx, args) {
      const device = await requireDevice(ctx.user, args.device_id);
      const data = await upstream.getDiagnosis(
        { deviceId: device.id },
        { requestId: ctx.requestId },
      );
      if (!data.found || !data.result) {
        return {
          found: false,
          device: { id: device.id, code: device.code, name: device.name },
          message: "当前没有该设备的诊断结果。",
        };
      }
      const result = data.result;
      return {
        found: true,
        device: { id: device.id, code: device.code, name: device.name, station_id: device.station_id },
        result: {
          ...result,
          stale: new Date(result.valid_until).getTime() <= Date.now(),
          probability_note:
            "概率来自算法服务的候选排序，并非经现场统计校准的确认根因概率。",
        },
      };
    },
  });

  register({
    name: "algorithm.get_forecast",
    description: "通过算法服务 API 读取指定有权电站最新功率预测、有效期、置信度和预测区间。",
    permission: "algorithm.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({ station_id: z.string().min(1) }).strict(), "站级功率预测"),
    async execute(ctx, args) {
      const station = await requireStation(ctx.user, args.station_id);
      const data = await upstream.getForecast(
        { stationId: station.id },
        { requestId: ctx.requestId },
      );
      if (!data.found || !data.forecast) {
        return {
          found: false,
          station: { id: station.id, code: station.code, name: station.name },
          message: "暂无功率预测结果。",
        };
      }
      return {
        found: true,
        station: { id: station.id, code: station.code, name: station.name },
        forecast: {
          ...data.forecast,
          stale: new Date(data.forecast.valid_until).getTime() <= Date.now(),
        },
      };
    },
  });

  register({
    name: "workorder.list",
    description: "通过工单系统 API 查询权限范围内工单，用于判断既有处理闭环。",
    permission: "workorder.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          station_id: z.string().min(1).optional(),
          device_id: z.string().min(1).optional(),
          status: z.string().min(1).optional(),
        })
        .strict(),
      "工单列表",
    ),
    async execute(ctx, args) {
      if (args.station_id) await requireStation(ctx.user, args.station_id);
      if (args.device_id) await requireDevice(ctx.user, args.device_id);
      const data = await upstream.listWorkOrders(
        {
          stationId: args.station_id,
          deviceId: args.device_id,
          status: args.status,
        },
        { requestId: ctx.requestId },
      );
      const allowed = new Set(scopesFor(ctx.user.id));
      return {
        work_orders: (data.work_orders || []).filter(
          (order) =>
            allowed.has(order.station_id) &&
            (!args.station_id || order.station_id === args.station_id) &&
            (!args.device_id || order.device_id === args.device_id) &&
            (!args.status || order.status === args.status),
        ),
      };
    },
  });

  register({
    name: "workorder.get",
    description: "通过工单系统 API 读取工单完整状态、描述、证据引用和本地处理审计记录。",
    permission: "workorder.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({ work_order_id: z.string().min(1) }).strict(), "工单详情"),
    async execute(ctx, args) {
      const order = await requireWorkOrder(ctx.user, args.work_order_id);
      const events = db
        .prepare(
          `SELECT ts, actor_name, actor_role, action, outcome, result_summary
           FROM audit_log WHERE target_type = 'work_order' AND target_id = ?
           ORDER BY id ASC`,
        )
        .all(order.id);
      return { work_order: order, processing_events: events };
    },
  });

  register({
    name: "knowledge.search",
    description:
      "检索本地 SQLite 知识库中的 SOP、检查规范、公开数据模型和标准题录，返回版本、章节、片段和来源。",
    permission: "knowledge.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          query: z.string().min(1).max(300),
          top_k: z.number().int().min(1).max(8).default(4),
          source_kind: z.enum(["customer_material", "original_demo", "public_reference"]).optional(),
        })
        .strict(),
      "运维知识与 SOP 检索",
    ),
    async execute(_ctx, args) {
      const all = db
        .prepare(
          `SELECT k.*, d.title AS document_title, d.publisher, d.version, d.url,
                  d.accessed_at, d.license_note, d.summary AS document_summary
           FROM knowledge_chunks k JOIN documents d ON d.id = k.document_id
           ${args.source_kind ? "WHERE k.source_kind = ?" : ""}`,
        )
        .all(...(args.source_kind ? [args.source_kind] : []));
      const query = args.query.toLowerCase().replace(/[\s，。？！、；：,.?!;:]/g, "");
      const ngrams = new Set();
      for (let i = 0; i < query.length - 1; i += 1) ngrams.add(query.slice(i, i + 2));
      for (let i = 0; i < query.length - 2; i += 3) ngrams.add(query.slice(i, i + 3));
      const tokens = args.query
        .toLowerCase()
        .split(/[\s，。？！、；：,.?!;:/]+/)
        .filter((token) => token.length >= 2);
      const scored = all
        .map((row) => {
          const haystack =
            `${row.heading} ${row.content} ${row.keywords} ${row.document_title}`.toLowerCase();
          let score = 0;
          tokens.forEach((token) => {
            if (haystack.includes(token)) score += token.length * 2;
          });
          ngrams.forEach((gram) => {
            if (haystack.includes(gram)) score += 1;
          });
          const demoBoost =
            row.source_kind === "original_demo" &&
            /SOP|步骤|处置|排查|工单|审批/.test(args.query)
              ? 2.5
              : 0;
          return { row, score: score + demoBoost };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, args.top_k);
      return {
        query: args.query,
        matches: scored.map(({ row, score }) => ({
          chunk_id: row.id,
          document_id: row.document_id,
          document_title: row.document_title,
          publisher: row.publisher,
          version: row.version,
          url: row.url,
          accessed_at: row.accessed_at,
          source_kind: row.source_kind,
          cite:
            row.source_kind === "public_reference"
              ? `[${row.document_id}]`
              : `[${row.document_id} §${row.section}]`,
          section: row.section,
          heading: row.heading,
          snippet: row.content,
          license_note: row.license_note,
          score: Number(score.toFixed(2)),
        })),
        usage_rule:
          "回答仅可引用返回片段并保留文档 ID、版本、章节和来源类型；customer_material 为甲方提供的内部材料，不得冒充国家标准、厂商手册或公开标准原文；original_demo 为原创演示规程，不得表述为客户规程或设备手册原文。",
      };
    },
  });

  register({
    name: "sources.list",
    description: "列出本地知识库中的 SOP、检查规范和公开参考来源。",
    permission: "knowledge.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          source_kind: z
            .enum(["customer_material", "original_demo", "public_reference"])
            .optional(),
        })
        .strict(),
      "来源资料库",
    ),
    async execute(_ctx, args) {
      const docs = db
        .prepare(
          `SELECT * FROM documents ${args.source_kind ? "WHERE source_kind = ?" : ""}
           ORDER BY CASE source_kind
             WHEN 'customer_material' THEN 0
             WHEN 'original_demo' THEN 1
             ELSE 2
           END, id`,
        )
        .all(...(args.source_kind ? [args.source_kind] : []));
      return { documents: docs, verified_at: "2026-12-25" };
    },
  });

  register({
    name: "org.list_users",
    description: "列出本地组织成员、角色和审批资格，不返回任何凭证。",
    permission: "workorder.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({}).strict(), "组织成员"),
    async execute() {
      return {
        users: db
          .prepare(
            "SELECT id, name, role, title, can_approve FROM users ORDER BY rowid",
          )
          .all(),
      };
    },
  });

  register({
    name: "approval.list",
    description:
      "列出本地审批提案。普通值班员和工程师只看到自己发起的提案；审批人与审计员可查看权限范围内提案。",
    permission: "approval.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          status: z
            .enum(["pending", "approved", "rejected", "executed", "expired"])
            .optional(),
          station_id: z.string().min(1).optional(),
        })
        .strict(),
      "审批提案列表",
    ),
    async execute(ctx, args) {
      if (args.station_id) await requireStation(ctx.user, args.station_id);
      const scoped = scopeSql(ctx.user.id);
      const clauses = [`p.station_id ${scoped.clause}`];
      const params = [...scoped.params];
      const canReviewAll =
        ctx.user.permissions.includes("approval.decide") || ctx.user.role === "auditor";
      if (!canReviewAll) {
        clauses.push("p.requested_by = ?");
        params.push(ctx.user.id);
      }
      if (args.status) {
        clauses.push("p.status = ?");
        params.push(args.status);
      }
      if (args.station_id) {
        clauses.push("p.station_id = ?");
        params.push(args.station_id);
      }
      const rows = db
        .prepare(`${proposalSelect} WHERE ${clauses.join(" AND ")} ORDER BY p.requested_at DESC`)
        .all(...params)
        .map((row) => {
          const proposal = serializeProposal(row);
          const executing = Boolean(proposal.execution_claimed_at);
          proposal.can_decide =
            proposal.status === "pending" &&
            !proposal.expired &&
            !executing &&
            ctx.user.can_approve &&
            ctx.user.permissions.includes("approval.decide") &&
            proposal.requested_by !== ctx.user.id &&
            scopesFor(ctx.user.id).includes(proposal.station_id);
          proposal.decision_block_reason = proposal.can_decide
            ? null
            : proposal.requested_by === ctx.user.id
              ? "申请人不得审批自己发起的提案"
              : !ctx.user.can_approve
                ? "当前身份不是授权审批人"
                : proposal.status !== "pending"
                  ? "提案已不在待审批状态"
                  : proposal.expired
                    ? "提案已过期"
                    : executing
                      ? "提案正在执行审批后写操作"
                      : "当前身份无权审批该电站提案";
          return proposal;
        });
      return { proposals: rows };
    },
  });

  register({
    name: "audit.list",
    description: "查询只追加审计日志，包含工具调用、拒绝、审批和执行记录；仅授权角色可读。",
    permission: "audit.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(
      z
        .object({
          limit: z.number().int().min(1).max(200).default(80),
          station_id: z.string().min(1).optional(),
          outcome: z.string().min(1).optional(),
        })
        .strict(),
      "审计日志",
    ),
    async execute(ctx, args) {
      const scoped = scopeSql(ctx.user.id);
      const clauses = [`(station_id IS NULL OR station_id ${scoped.clause})`];
      const params = [...scoped.params];
      if (args.station_id) {
        await requireStation(ctx.user, args.station_id);
        clauses.push("station_id = ?");
        params.push(args.station_id);
      }
      if (args.outcome) {
        clauses.push("outcome = ?");
        params.push(args.outcome);
      }
      const rows = db
        .prepare(
          `SELECT id, ts, actor_id, actor_name, actor_role, action, tool_name, station_id,
                  target_type, target_id, outcome, params_json, result_summary, request_id,
                  trace_id, prev_hash, entry_hash, metadata_json
           FROM audit_log WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`,
        )
        .all(...params, args.limit)
        .map((row) => ({
          ...row,
          params: safeJson(row.params_json, {}),
          metadata: safeJson(row.metadata_json, {}),
        }));
      return { entries: rows };
    },
  });

  register({
    name: "audit.verify",
    description: "重新计算审计日志 SHA-256 哈希链，验证历史记录是否被修改。",
    permission: "audit.read",
    kind: "read",
    risk: "none",
    ...withoutOptions(z.object({}).strict(), "审计链校验"),
    async execute() {
      const rows = db.prepare("SELECT * FROM audit_log ORDER BY id ASC").all();
      let prevHash = "GENESIS";
      let valid = true;
      let brokenAt = null;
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
          valid = false;
          brokenAt = row.id;
          break;
        }
        prevHash = row.entry_hash;
      }
      return { valid, entries_checked: rows.length, broken_at: brokenAt, head_hash: prevHash };
    },
  });

  const prepareProposal = ({
    ctx,
    args,
    title,
    stationId,
    stationName,
    targetType,
    targetId,
    targetCode,
    targetName,
    riskLevel,
    rationale,
    evidence,
    targetVersion = null,
    dataObservedAt = null,
    expiresMinutes = 30,
  }) => {
    const id = `AP-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString("hex")
      .toUpperCase()}`;
    const requestedAt = nowIso();
    const expiresAt = new Date(Date.now() + expiresMinutes * 60_000).toISOString();
    db.prepare(
      `INSERT INTO approval_proposals (
        id, title, tool_name, station_id, station_name, target_type, target_id,
        target_code, target_name, args_json, risk_level, rationale, evidence_json,
        requested_by, requested_at, required_permission, status, target_version,
        data_observed_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approval.decide',
        'pending', ?, ?, ?)`,
    ).run(
      id,
      title,
      ctx.toolName,
      stationId,
      stationName || stationId,
      targetType,
      targetId,
      targetCode || targetId,
      targetName || title,
      JSON.stringify(args),
      riskLevel,
      rationale,
      JSON.stringify(evidence),
      ctx.user.id,
      requestedAt,
      targetVersion,
      dataObservedAt,
      expiresAt,
    );
    const row = db.prepare(`${proposalSelect} WHERE p.id = ?`).get(id);
    const proposal = serializeProposal(row);
    appendAudit(db, {
      actor_id: ctx.user.id,
      actor_name: ctx.user.name,
      actor_role: ctx.user.role,
      action: "approval.requested",
      tool_name: ctx.toolName,
      station_id: stationId,
      target_type: targetType,
      target_id: targetId,
      outcome: "pending_approval",
      params: args,
      result_summary: `${title}；等待独立授权人确认，尚未改变业务状态。`,
      request_id: ctx.requestId,
      trace_id: ctx.traceId,
      metadata: {
        proposal_id: id,
        risk_level: riskLevel,
        source: ctx.source || "tool-api",
      },
    });
    return proposal;
  };

  register({
    name: "workorder.create",
    description:
      "创建运维工单提案。调用后只形成本地待审批提案；批准后才会通过工单系统 API 创建工单。",
    permission: "workorder.create",
    kind: "write",
    risk: "medium",
    ...withoutOptions(
      z
        .object({
          station_id: z.string().min(1),
          device_id: z.string().min(1).nullable().optional(),
          title: z.string().min(4).max(100),
          description: z.string().min(10).max(1200),
          priority: z.enum(["low", "medium", "high"]),
          evidence_refs: z.array(z.string().min(1)).min(1).max(20),
        })
        .strict(),
      "创建工单提案",
    ),
    async prepare(ctx, args) {
      const station = await requireStation(ctx.user, args.station_id);
      let device = null;
      if (args.device_id) {
        device = await requireDevice(ctx.user, args.device_id);
        if (device.station_id !== station.id) {
          throw new ToolError("OBJECT_MISMATCH", "设备不属于所选电站。", 400);
        }
      }
      return {
        title: `为 ${device?.code || station.code} 创建工单：${args.title}`,
        stationId: station.id,
        stationName: station.name,
        targetType: device ? "device" : "station",
        targetId: device?.id || station.id,
        targetCode: device?.code || station.code,
        targetName: device?.name || station.name,
        riskLevel: args.priority === "high" ? "high" : "medium",
        rationale: "工单将在独立审批通过后通过上游工单 API 创建，并作为现场闭环入口。",
        evidence: args.evidence_refs,
        targetVersion: device?.row_version ?? station.row_version,
        dataObservedAt: nowIso(),
        expiresMinutes: 30,
      };
    },
    async executeApproved(ctx, args, proposal) {
      const station = await requireStation(ctx.user, args.station_id);
      if (args.device_id) {
        const device = await requireDevice(ctx.user, args.device_id);
        if (device.station_id !== station.id) {
          throw new ToolError("OBJECT_MISMATCH", "设备不属于所选电站。", 400);
        }
        if (device.row_version !== proposal.target_version) {
          throw new ToolError(
            "TARGET_VERSION_CHANGED",
            "设备对象版本已变化，请重新发起提案。",
            409,
          );
        }
      } else if (station.row_version !== proposal.target_version) {
        throw new ToolError(
          "TARGET_VERSION_CHANGED",
          "电站对象版本已变化，请重新发起提案。",
          409,
        );
      }
      const data = await upstream.createWorkOrder(
        {
          ...args,
          created_by: proposal.requested_by,
        },
        { requestId: ctx.requestId, idempotencyKey: proposal.id },
      );
      const order = data.work_order;
      return {
        work_order_id: order.id,
        code: order.code,
        status: order.status,
        executed_at: order.created_at,
        upstream_row_version: order.row_version,
      };
    },
  });

  register({
    name: "workorder.assign",
    description: "为已有工单的负责人变更生成审批提案；批准后通过上游工单 API 执行。",
    permission: "workorder.assign",
    kind: "write",
    risk: "medium",
    ...withoutOptions(
      z
        .object({
          work_order_id: z.string().min(1),
          assignee_id: z.string().min(1),
          note: z.string().min(4).max(400),
        })
        .strict(),
      "工单指派提案",
    ),
    async prepare(ctx, args) {
      const order = await requireWorkOrder(ctx.user, args.work_order_id);
      if (order.status === "已完成") {
        throw new ToolError("INVALID_STATUS_TRANSITION", "已完成工单不可重新指派。", 409);
      }
      const assigneeRow = db.prepare("SELECT * FROM users WHERE id = ?").get(args.assignee_id);
      if (!assigneeRow) throw new ToolError("OBJECT_NOT_FOUND", "未找到被指派人员。", 404);
      const assignee = parseUser(assigneeRow);
      if (!assignee.permissions.includes("workorder.update")) {
        throw new ToolError("INVALID_ASSIGNEE", "被指派人员没有工单处理权限。", 400);
      }
      if (!scopesFor(assignee.id).includes(order.station_id)) {
        throw new ToolError("ASSIGNEE_OUT_OF_SCOPE", "被指派人员无权访问该电站。", 400);
      }
      return {
        title: `指派 ${order.code} 给 ${assignee.name}`,
        stationId: order.station_id,
        stationName: order.station_name,
        targetType: "work_order",
        targetId: order.id,
        targetCode: order.code,
        targetName: order.title,
        riskLevel: "medium",
        rationale: args.note,
        evidence: [`workorder:${order.id}`, `assignee:${assignee.id}`],
        targetVersion: order.row_version,
        dataObservedAt: nowIso(),
        expiresMinutes: 30,
      };
    },
    async executeApproved(ctx, args, proposal) {
      const order = await requireWorkOrder(ctx.user, args.work_order_id);
      if (order.row_version !== proposal.target_version) {
        throw new ToolError(
          "TARGET_VERSION_CHANGED",
          "工单版本已变化，请重新发起提案。",
          409,
        );
      }
      const assigneeRow = db.prepare("SELECT * FROM users WHERE id = ?").get(args.assignee_id);
      if (!assigneeRow) throw new ToolError("OBJECT_NOT_FOUND", "未找到被指派人员。", 404);
      const assignee = parseUser(assigneeRow);
      const data = await upstream.assignWorkOrder(
        order.id,
        {
          assignee_id: assignee.id,
          assignee_name: assignee.name,
          row_version: proposal.target_version,
        },
        { requestId: ctx.requestId, idempotencyKey: proposal.id },
      );
      const updated = data.work_order;
      return {
        work_order_id: updated.id,
        code: updated.code,
        assignee: updated.assignee,
        status: updated.status,
        upstream_row_version: updated.row_version,
      };
    },
  });

  register({
    name: "workorder.update_status",
    description:
      "推进工单到处理中、待验收或已完成。调用只生成提案；批准后通过上游工单 API 执行。",
    permission: "workorder.update",
    kind: "write",
    risk: "medium",
    ...withoutOptions(
      z
        .object({
          work_order_id: z.string().min(1),
          status: z.enum(["处理中", "待验收", "已完成"]),
          note: z.string().min(8).max(800),
        })
        .strict(),
      "工单状态变更提案",
    ),
    async prepare(ctx, args) {
      const order = await requireWorkOrder(ctx.user, args.work_order_id);
      const transitions = {
        待接单: ["处理中"],
        处理中: ["待验收", "已完成"],
        待验收: ["处理中", "已完成"],
        已完成: [],
      };
      if (!(transitions[order.status] || []).includes(args.status)) {
        throw new ToolError(
          "INVALID_STATUS_TRANSITION",
          `工单当前为「${order.status}」，不允许变更为「${args.status}」。`,
          409,
        );
      }
      return {
        title: `将工单 ${order.code} 更新为「${args.status}」`,
        stationId: order.station_id,
        stationName: order.station_name,
        targetType: "work_order",
        targetId: order.id,
        targetCode: order.code,
        targetName: order.title,
        riskLevel: "medium",
        rationale: args.note,
        evidence: [`workorder:${order.id}`, `status:${order.status}`],
        targetVersion: order.row_version,
        dataObservedAt: nowIso(),
        expiresMinutes: 30,
      };
    },
    async executeApproved(ctx, args, proposal) {
      const order = await requireWorkOrder(ctx.user, args.work_order_id);
      if (order.row_version !== proposal.target_version) {
        throw new ToolError(
          "TARGET_VERSION_CHANGED",
          "工单版本已变化，请重新发起提案。",
          409,
        );
      }
      const data = await upstream.updateWorkOrderStatus(
        order.id,
        {
          status: args.status,
          note: args.note,
          row_version: proposal.target_version,
        },
        { requestId: ctx.requestId, idempotencyKey: proposal.id },
      );
      const updated = data.work_order;
      return {
        work_order_id: updated.id,
        code: updated.code,
        previous_status: data.previous_status || order.status,
        status: updated.status,
        closed_at: updated.closed_at,
        upstream_row_version: updated.row_version,
      };
    },
  });

  register({
    name: "control.request",
    description:
      "提交限功率或停止充电的高风险提案。不会直接下发设备；仅在独立审批人确认后写入隔离模拟网关。",
    permission: "control.request",
    kind: "write",
    risk: "high",
    ...withoutOptions(
      z
        .object({
          device_id: z.string().min(1),
          action: z.enum(["set_power_limit", "stop_charge"]),
          value_pct: z.number().min(0).max(100).nullable().optional(),
          duration_min: z.number().int().min(1).max(60),
          reason: z.string().min(10).max(500),
          evidence_refs: z.array(z.string().min(1)).min(1).max(20),
        })
        .strict()
        .superRefine((value, ctx) => {
          if (value.action === "set_power_limit" && typeof value.value_pct !== "number") {
            ctx.addIssue({
              code: "custom",
              path: ["value_pct"],
              message: "set_power_limit 需要 value_pct",
            });
          }
          if (value.action === "stop_charge" && value.value_pct != null) {
            ctx.addIssue({
              code: "custom",
              path: ["value_pct"],
              message: "stop_charge 不接受 value_pct",
            });
          }
        }),
      "模拟控制提案",
    ),
    async prepare(ctx, args) {
      const device = await requireDevice(ctx.user, args.device_id);
      const station = await upstream.getStation(device.station_id, {
        requestId: ctx.requestId,
      });
      const eligible = /逆变器|储能|变流器|电池/.test(`${device.type} ${device.name}`);
      if (!eligible) {
        throw new ToolError(
          "CONTROL_TARGET_NOT_ALLOWED",
          "目标设备类型不支持此模拟控制动作。",
          400,
        );
      }
      if (
        args.action === "stop_charge" &&
        !/储能|电池|PCS|变流器/i.test(`${device.type} ${device.name} ${device.code}`)
      ) {
        throw new ToolError(
          "CONTROL_TARGET_NOT_ALLOWED",
          "停止充电仅允许用于储能相关对象。",
          400,
        );
      }
      const realtime = await upstream.getRealtime(
        { deviceId: device.id },
        { requestId: ctx.requestId },
      );
      const observedAt = latestObservedAt(realtime.measurements || []);
      const actionLabel =
        args.action === "set_power_limit"
          ? `有功功率上限设为额定值的 ${args.value_pct}%`
          : "停止充电";
      const title = `对 ${device.code} ${actionLabel}，持续 ${args.duration_min} 分钟（模拟网关）`;
      return {
        title,
        stationId: device.station_id,
        stationName: station.name,
        targetType: "device",
        targetId: device.id,
        targetCode: device.code,
        targetName: device.name,
        riskLevel: "high",
        rationale: `${args.reason} 该审批仅写入隔离模拟网关，不下发真实设备。回滚方案：到期或人工撤销模拟指令，恢复原运行方式。`,
        evidence: args.evidence_refs,
        targetVersion: device.row_version,
        dataObservedAt: observedAt,
        expiresMinutes: 15,
      };
    },
    async executeApproved(ctx, args, proposal) {
      const device = await requireDevice(ctx.user, args.device_id);
      if (device.row_version !== proposal.target_version) {
        throw new ToolError(
          "TARGET_VERSION_CHANGED",
          "设备对象版本已变化，请重新核验并申请。",
          409,
        );
      }
      const realtime = await upstream.getRealtime(
        { deviceId: device.id },
        { requestId: ctx.requestId },
      );
      const latest = latestObservedAt(realtime.measurements || []);
      if (!latest || Date.now() - Date.parse(latest) > 15 * 60_000) {
        throw new ToolError(
          "DATA_STALE",
          "批准时实时数据已超过 15 分钟新鲜度上限，提案不得执行。",
          409,
        );
      }
      const id = `SIMCTL-${Date.now().toString(36).toUpperCase()}`;
      const ts = nowIso();
      const rollback =
        "到期后撤销模拟网关中的临时指令，按原运行策略恢复；真实系统执行前须重新读取站内安措与设备当前状态。";
      db.prepare(
        `INSERT INTO control_actions (
          id, proposal_id, station_id, device_id, action, value_pct, duration_min,
          gateway_status, simulated, rollback_plan, requested_by, approved_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'simulated_queued', 1, ?, ?, ?, ?)`,
      ).run(
        id,
        proposal.id,
        device.station_id,
        device.id,
        args.action,
        args.value_pct ?? null,
        args.duration_min,
        rollback,
        proposal.requested_by,
        ctx.user.id,
        ts,
      );
      return {
        control_action_id: id,
        gateway_status: "simulated_queued",
        simulated: true,
        physical_device_affected: false,
        rollback_plan: rollback,
        executed_at: ts,
      };
    },
  });

  const execute = async (name, rawArgs, baseContext) => {
    const ctx = {
      requestId: baseContext.requestId || crypto.randomUUID(),
      traceId: baseContext.traceId || crypto.randomUUID(),
      source: baseContext.source || "tool-api",
      user: baseContext.user,
      db,
      toolName: name,
    };
    const startedAt = Date.now();
    const tool = tools.get(name);
    if (!tool) {
      appendAudit(db, {
        actor_id: ctx.user.id,
        actor_name: ctx.user.name,
        actor_role: ctx.user.role,
        action: "tool.call",
        tool_name: name,
        outcome: "denied",
        params: rawArgs || {},
        result_summary: "未注册工具调用被拒绝。",
        request_id: ctx.requestId,
        trace_id: ctx.traceId,
        metadata: { source: ctx.source, code: "TOOL_NOT_REGISTERED" },
      });
      return {
        ok: false,
        status: "denied",
        error: { code: "TOOL_NOT_REGISTERED", message: `工具 ${name} 未在中央注册表中注册。` },
        trace: trace("denied", startedAt),
      };
    }
    if (!ctx.user.permissions.includes(tool.permission)) {
      appendAudit(db, {
        actor_id: ctx.user.id,
        actor_name: ctx.user.name,
        actor_role: ctx.user.role,
        action: "tool.call",
        tool_name: name,
        outcome: "denied",
        params: rawArgs || {},
        result_summary: `缺少权限 ${tool.permission}。`,
        request_id: ctx.requestId,
        trace_id: ctx.traceId,
        metadata: {
          source: ctx.source,
          code: "PERMISSION_DENIED",
          required_permission: tool.permission,
        },
      });
      return {
        ok: false,
        status: "denied",
        error: { code: "PERMISSION_DENIED", message: `当前身份缺少 ${tool.permission} 权限。` },
        trace: trace("denied", startedAt),
      };
    }
    const parsed = tool.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const message = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
        .join("; ");
      appendAudit(db, {
        actor_id: ctx.user.id,
        actor_name: ctx.user.name,
        actor_role: ctx.user.role,
        action: "tool.call",
        tool_name: name,
        outcome: "denied",
        params: rawArgs || {},
        result_summary: `参数校验失败：${message}`,
        request_id: ctx.requestId,
        trace_id: ctx.traceId,
        metadata: { source: ctx.source, code: "INVALID_ARGUMENTS" },
      });
      return {
        ok: false,
        status: "denied",
        error: { code: "INVALID_ARGUMENTS", message },
        trace: trace("denied", startedAt, message),
      };
    }
    try {
      if (tool.kind === "write") {
        const proposalData = await tool.prepare(ctx, parsed.data);
        const pending = prepareProposal({ ctx, args: parsed.data, ...proposalData });
        return {
          ok: true,
          status: "pending_approval",
          proposal: pending,
          message: "已生成待审批提案，业务状态尚未改变。",
          trace: trace(
            "pending_approval",
            startedAt,
            `待审批提案 ${pending.id}`,
          ),
        };
      }
      const result = await tool.execute(ctx, parsed.data);
      const stationId =
        parsed.data.station_id ||
        result?.station?.id ||
        result?.device?.station_id ||
        result?.work_order?.station_id ||
        result?.measurements?.[0]?.station_id ||
        result?.alarms?.[0]?.station_id ||
        null;
      appendAudit(db, {
        actor_id: ctx.user.id,
        actor_name: ctx.user.name,
        actor_role: ctx.user.role,
        action: "tool.call",
        tool_name: name,
        station_id: stationId,
        target_type: parsed.data.device_id
          ? "device"
          : parsed.data.work_order_id
            ? "work_order"
            : null,
        target_id: parsed.data.device_id || parsed.data.work_order_id || null,
        outcome: "allowed",
        params: parsed.data,
        result_summary: summarizeResult(name, result),
        request_id: ctx.requestId,
        trace_id: ctx.traceId,
        metadata: { source: ctx.source, kind: "read", data_source: "upstream-http-api" },
      });
      return {
        ok: true,
        status: "ok",
        result,
        trace: trace("ok", startedAt, summarizeResult(name, result)),
      };
    } catch (error) {
      const toolError =
        error instanceof ToolError
          ? error
          : new ToolError("TOOL_EXECUTION_ERROR", error.message || "工具执行失败。", 500);
      const denied =
        toolError.code === "PERMISSION_DENIED" || toolError.code === "STATION_OUT_OF_SCOPE";
      appendAudit(db, {
        actor_id: ctx.user.id,
        actor_name: ctx.user.name,
        actor_role: ctx.user.role,
        action: "tool.call",
        tool_name: name,
        station_id: rawArgs?.station_id || null,
        target_type: rawArgs?.device_id
          ? "device"
          : rawArgs?.work_order_id
            ? "work_order"
            : null,
        target_id: rawArgs?.device_id || rawArgs?.work_order_id || null,
        outcome: denied ? "denied" : "error",
        params: rawArgs || {},
        result_summary: toolError.message,
        request_id: ctx.requestId,
        trace_id: ctx.traceId,
        metadata: { source: ctx.source, code: toolError.code },
      });
      return {
        ok: false,
        status: denied ? "denied" : "error",
        httpStatus: toolError.httpStatus,
        error: { code: toolError.code, message: toolError.message },
        trace: trace(denied ? "denied" : "error", startedAt, toolError.message),
      };
    }

    function trace(status, start, summary = "") {
      return {
        id: ctx.traceId,
        tool: name,
        args: rawArgs || {},
        status,
        duration_ms: Date.now() - start,
        timestamp: nowIso(),
        summary,
      };
    }
  };

  const decideProposal = async (user, proposalId, decision, note, requestMeta = {}) => {
    const requestId = requestMeta.requestId || crypto.randomUUID();
    const proposal = db.prepare(`${proposalSelect} WHERE p.id = ?`).get(proposalId);
    const deny = (code, message, status = 403) => {
      appendAudit(db, {
        actor_id: user.id,
        actor_name: user.name,
        actor_role: user.role,
        action: "approval.decision",
        tool_name: proposal?.tool_name || null,
        station_id: proposal?.station_id || null,
        target_type: "approval_proposal",
        target_id: proposalId,
        outcome: "denied",
        params: { decision, note: note || "" },
        result_summary: message,
        request_id: requestId,
        metadata: { code },
      });
      return { ok: false, status: "denied", error: { code, message }, httpStatus: status };
    };
    if (!proposal) return deny("PROPOSAL_NOT_FOUND", "未找到审批提案。", 404);
    if (!user.can_approve || !user.permissions.includes("approval.decide")) {
      return deny("APPROVAL_PERMISSION_DENIED", "当前身份没有审批权限。", 403);
    }
    if (!scopesFor(user.id).includes(proposal.station_id)) {
      return deny("STATION_OUT_OF_SCOPE", "当前身份无权审批该电站提案。", 403);
    }
    if (proposal.requested_by === user.id) {
      return deny(
        "SELF_APPROVAL_FORBIDDEN",
        "申请人不得批准自己发起的提案，职责分离校验失败。",
        403,
      );
    }
    if (proposal.status !== "pending") {
      return deny(
        "PROPOSAL_NOT_PENDING",
        `提案当前状态为 ${proposal.status}，不可重复处理。`,
        409,
      );
    }
    if (new Date(proposal.expires_at).getTime() <= Date.now()) {
      db.prepare(
        "UPDATE approval_proposals SET status = 'expired' WHERE id = ? AND status = 'pending'",
      ).run(proposalId);
      return deny("PROPOSAL_EXPIRED", "提案已超过有效期，请刷新证据后重新申请。", 409);
    }
    if (!["approve", "reject"].includes(decision)) {
      return deny("INVALID_DECISION", "decision 只能是 approve 或 reject。", 400);
    }
    if (decision === "reject") {
      const ts = nowIso();
      const updated = db
        .prepare(
          `UPDATE approval_proposals
           SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?,
               execution_claimed_at = NULL
           WHERE id = ? AND status = 'pending' AND execution_claimed_at IS NULL`,
        )
        .run(user.id, ts, note || "", proposalId);
      if (updated.changes !== 1) {
        return deny("PROPOSAL_NOT_PENDING", "提案正在处理或已不在待审批状态。", 409);
      }
      appendAudit(db, {
        actor_id: user.id,
        actor_name: user.name,
        actor_role: user.role,
        action: "approval.rejected",
        tool_name: proposal.tool_name,
        station_id: proposal.station_id,
        target_type: "approval_proposal",
        target_id: proposalId,
        outcome: "rejected",
        params: { decision, note: note || "" },
        result_summary: `拒绝提案：${proposal.title}`,
        request_id: requestId,
        metadata: { risk_level: proposal.risk_level },
      });
      return {
        ok: true,
        status: "rejected",
        proposal: serializeProposal(
          db.prepare(`${proposalSelect} WHERE p.id = ?`).get(proposalId),
        ),
      };
    }
    const tool = tools.get(proposal.tool_name);
    if (!tool || tool.kind !== "write") {
      return deny("EXECUTOR_MISSING", "找不到该提案对应的受控写工具。", 500);
    }
    const args = safeJson(proposal.args_json, {});
    const ctx = {
      db,
      user,
      toolName: tool.name,
      requestId,
      traceId: crypto.randomUUID(),
      source: "approval",
    };

    // Claiming is local and short. Network writes happen outside any SQLite
    // transaction; the Idempotency-Key is the stable proposal ID.
    const claimTs = nowIso();
    const staleClaim = new Date(Date.now() - 2 * 60_000).toISOString();
    const claimed = db
      .prepare(
        `UPDATE approval_proposals
         SET execution_claimed_at = ?
         WHERE id = ? AND status = 'pending'
           AND (execution_claimed_at IS NULL OR execution_claimed_at < ?)`,
      )
      .run(claimTs, proposalId, staleClaim);
    if (claimed.changes !== 1) {
      const current = db
        .prepare("SELECT status, execution_claimed_at FROM approval_proposals WHERE id = ?")
        .get(proposalId);
      return deny(
        current?.status === "pending" ? "PROPOSAL_IN_EXECUTION" : "PROPOSAL_NOT_PENDING",
        current?.status === "pending"
          ? "提案正在执行审批后的写操作，请勿重复提交。"
          : `提案当前状态为 ${current?.status || "unknown"}，不可重复处理。`,
        409,
      );
    }

    try {
      const result = await tool.executeApproved(ctx, args, {
        id: proposal.id,
        requested_by: proposal.requested_by,
        target_version: proposal.target_version,
        data_observed_at: proposal.data_observed_at,
      });
      const executedAt = nowIso();
      db.prepare(
        `UPDATE approval_proposals
         SET status = 'executed', decided_by = ?, decided_at = ?, decision_note = ?,
             executed_at = ?, result_json = ?, execution_claimed_at = NULL
         WHERE id = ? AND status = 'pending'`,
      ).run(
        user.id,
        executedAt,
        note || "",
        executedAt,
        JSON.stringify(result),
        proposalId,
      );
      const executed = serializeProposal(
        db.prepare(`${proposalSelect} WHERE p.id = ?`).get(proposalId),
      );
      appendAudit(db, {
        actor_id: user.id,
        actor_name: user.name,
        actor_role: user.role,
        action: "approval.approved",
        tool_name: proposal.tool_name,
        station_id: proposal.station_id,
        target_type: "approval_proposal",
        target_id: proposalId,
        outcome: "approved",
        params: { decision, note: note || "" },
        result_summary: `批准提案：${proposal.title}`,
        request_id: requestId,
        metadata: { risk_level: proposal.risk_level },
      });
      appendAudit(db, {
        actor_id: proposal.requested_by,
        actor_name: proposal.requester_name,
        actor_role: "proposal_owner",
        action: "tool.executed_after_approval",
        tool_name: proposal.tool_name,
        station_id: proposal.station_id,
        target_type: proposal.target_type,
        target_id: proposal.target_id,
        outcome: "executed",
        params: args,
        result_summary: `经 ${user.name} 批准后执行：${JSON.stringify(result)}`,
        request_id: requestId,
        metadata: {
          proposal_id: proposalId,
          approved_by: user.id,
          execution_channel:
            proposal.tool_name === "control.request" ? "isolated-simulation" : "upstream-http-api",
        },
      });
      return { ok: true, status: "executed", proposal: executed, result };
    } catch (error) {
      db.prepare(
        `UPDATE approval_proposals
         SET execution_claimed_at = NULL
         WHERE id = ? AND status = 'pending'`,
      ).run(proposalId);
      const code = error instanceof ToolError ? error.code : "EXECUTION_FAILED";
      const message = error.message || "审批后执行失败。";
      appendAudit(db, {
        actor_id: user.id,
        actor_name: user.name,
        actor_role: user.role,
        action: "approval.execution_failed",
        tool_name: proposal.tool_name,
        station_id: proposal.station_id,
        target_type: "approval_proposal",
        target_id: proposalId,
        outcome: "error",
        params: args,
        result_summary: message,
        request_id: requestId,
        metadata: { code, idempotency_key: proposalId },
      });
      return {
        ok: false,
        status: "error",
        error: { code, message },
        httpStatus: error instanceof ToolError ? error.httpStatus : 500,
      };
    }
  };

  const listDefinitions = (user) =>
    [...tools.values()]
      .filter((tool) => user.permissions.includes(tool.permission))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        kind: tool.kind,
        risk: tool.risk,
        permission: tool.permission,
        read_only: tool.kind === "read",
      }));

  return {
    tools,
    execute,
    decideProposal,
    listDefinitions,
    scopesFor,
    serializeProposal,
    dataMode,
    getUpstreamStatus: () =>
      typeof upstream.getStatus === "function" ? upstream.getStatus() : null,
    dataSources: {
      assets: "http-api",
      scada: "http-api",
      algorithms: "http-api",
      workorders: "http-api",
      knowledge: "local-sqlite",
      governance: "local-sqlite",
      upstream_mode: dataMode,
    },
  };
}

export function summarizeResult(name, result) {
  if (!result || typeof result !== "object") return `${name} 返回结果`;
  if (Array.isArray(result.stations)) return `返回 ${result.stations.length} 座电站`;
  if (Array.isArray(result.devices)) return `返回 ${result.devices.length} 个设备对象`;
  if (Array.isArray(result.measurements)) return `返回 ${result.measurements.length} 个实时测点`;
  if (Array.isArray(result.points)) return `返回 ${result.points.length} 个历史时序点`;
  if (Array.isArray(result.alarms)) return `返回 ${result.alarms.length} 条告警`;
  if (Array.isArray(result.work_orders)) return `返回 ${result.work_orders.length} 张工单`;
  if (Array.isArray(result.proposals)) return `返回 ${result.proposals.length} 个审批提案`;
  if (Array.isArray(result.documents)) return `返回 ${result.documents.length} 份来源文档`;
  if (Array.isArray(result.matches)) return `命中 ${result.matches.length} 个知识片段`;
  if (Array.isArray(result.entries)) return `返回 ${result.entries.length} 条审计记录`;
  if (result.found === true && result.result) return `返回诊断 ${result.result.id}`;
  if (result.found === true && result.forecast) return `返回预测 ${result.forecast.id}`;
  return `${name} 执行成功`;
}

export function getToolCatalogForPrompt(registry, user, { readOnly = true } = {}) {
  return registry
    .listDefinitions(user)
    .filter((tool) => !readOnly || tool.read_only)
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name.replaceAll(".", "__"),
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
}

export function restoreToolName(providerName) {
  return providerName.replaceAll("__", ".");
}
