# 上游 API 接口契约

本文记录 Energy Ops Agent 与甲方业务系统之间的目标对接边界，以及本地 mock 上游实际实现的 HTTP 契约。甲方测试接口已经收回，当前只能使用本地 mock 上游验证；本文用于未来恢复接口时替换地址、令牌和字段映射，不代表甲方当前仍提供测试接口，也不代表本项目已连接真实电站。

## 1. 数据归属

| 数据 | 当前来源 | 说明 |
| --- | --- | --- |
| 资产台账：电站、设备对象、额定参数、协议映射 | 资产台账 API | 主服务只读，不复制为本地业务表 |
| 实时量、历史量、告警、测点质量 | SCADA / 传感器 API | 每次查询实时调用上游 |
| 功率预测、设备诊断、候选原因与证据 | 算法服务 API | 主服务补充 `stale` 标记，不自行编造概率 |
| 工单列表、详情、创建、指派、状态流转 | 工单系统 API | 审批通过后由主服务调用写接口 |
| 身份、角色、电站授权范围 | 本地 SQLite | 当前是演示身份，不是生产 SSO |
| SOP、检查规范、公开参考 | 本地 SQLite 知识库 | 甲方材料入库后供 `knowledge.search` 检索 |
| 审批提案、控制模拟记录、Agent 运行、审计链 | 本地 SQLite | 治理数据不放到上游 |

主服务启动后默认连接 `http://127.0.0.1:4327` 的本地 mock 上游。mock 上游使用 `server/fixtures/mock-upstream.json` 中的合成数据，状态保存在内存中，重启后会恢复为夹具初始状态；本地 SQLite 中的提案和审计不会随 mock 上游重启消失。

## 2. 配置方式

每个上游服务单独配置根地址和 Bearer 令牌。根地址应直接指向该服务的 API 前缀，主服务会在其后拼接下文列出的相对路径。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `ASSET_API_BASE_URL` | `http://127.0.0.1:4327/api/v1/assets` | 资产台账 API 根地址 |
| `ASSET_API_TOKEN` | `dev-asset-token` | 资产台账 Bearer 令牌 |
| `SCADA_API_BASE_URL` | `http://127.0.0.1:4327/api/v1/scada` | SCADA / 传感器 API 根地址 |
| `SCADA_API_TOKEN` | `dev-scada-token` | SCADA Bearer 令牌 |
| `ALGORITHM_API_BASE_URL` | `http://127.0.0.1:4327/api/v1/algorithms` | 算法服务 API 根地址 |
| `ALGORITHM_API_TOKEN` | `dev-algorithm-token` | 算法服务 Bearer 令牌 |
| `WORKORDER_API_BASE_URL` | `http://127.0.0.1:4327/api/v1/workorders` | 工单系统 API 根地址 |
| `WORKORDER_API_TOKEN` | `dev-workorder-token` | 工单系统 Bearer 令牌 |
| `UPSTREAM_TIMEOUT_MS` | `2500` | 单次上游请求超时，最小 100 ms |

mock 上游自身还读取 `UPSTREAM_PORT`（默认 `4327`）和 `UPSTREAM_SIMULATE`（设为 `false` 时关闭每 8 秒一次的合成遥测推进）。

以上默认地址和 `dev-*` 令牌只用于本地 mock 开发与当前演示。`NODE_ENV=production` 时，主服务要求八个 `*_API_BASE_URL` / `*_API_TOKEN` 环境变量全部显式配置，并将 LLM 密钥视为生产必填项；缺少任意一项会在启动前失败。由于甲方测试接口已收回，当前没有可替换的甲方根地址；未来恢复接口后，再替换这四个根地址和令牌以验证参数拼接与完整调用链。`/api/ready` 只检查这些配置是否存在和数据库是否可读，不会主动请求上游或任何真实设备。

## 3. 通用协议

### 3.1 请求头

每个上游请求都带：

```http
Authorization: Bearer <service-token>
Accept: application/json
X-Request-Id: <uuid>
```

写请求额外带：

```http
Content-Type: application/json
Idempotency-Key: <稳定幂等键>
If-Match: "<目标 row_version>"
```

`X-Request-Id` 优先透传主服务入口收到的同名请求头，否则由下游客户端生成。mock 上游会在响应中回显该值，便于串联两个服务的日志。

### 3.2 成功响应

统一包装：

```json
{
  "ok": true,
  "data": {}
}
```

创建工单返回 HTTP `201`，其余成功响应为 `200`。

### 3.3 错误响应

统一包装：

```json
{
  "ok": false,
  "error": {
    "code": "TARGET_VERSION_CHANGED",
    "message": "工单当前版本为 v3，请求版本已过期。"
  }
}
```

主服务将以下上游错误映射回调用方，且不会回退到本地假数据：

| 上游情况 | 主服务错误码 | HTTP 状态 |
| --- | --- | --- |
| 请求超时 | `UPSTREAM_TIMEOUT` | `504` |
| 网络不可达 | `UPSTREAM_UNAVAILABLE` | `502` |
| 非 JSON、缺少 `{ ok, data }` 包装或缺少约定数组/对象字段 | `UPSTREAM_INVALID_RESPONSE` | `502` |
| Bearer 鉴权失败 | `ASSET_AUTH_FAILED`、`SCADA_AUTH_FAILED`、`ALGORITHM_AUTH_FAILED`、`WORKORDER_AUTH_FAILED` | `502` |
| 对象不存在 | `OBJECT_NOT_FOUND`、`WORK_ORDER_NOT_FOUND` | `404` |
| 参数错误 | `INVALID_ARGUMENTS`、`OBJECT_MISMATCH` 等 | `400` |
| 版本冲突、非法状态流转、幂等键复用 | `TARGET_VERSION_CHANGED`、`INVALID_STATUS_TRANSITION`、`IDEMPOTENCY_KEY_REUSED` | `409` |
| 其他上游 5xx | 保留上游错误码，例如 `SCADA_MAINTENANCE` | `502` |

上游错误会在本地审计日志中记录为 `outcome=error`，并保留来源、请求 ID 和错误码。

## 4. 资产台账 API

根地址：`ASSET_API_BASE_URL`。

| 方法 | 相对路径 | 查询参数 | 响应 `data` |
| --- | --- | --- | --- |
| GET | `/stations` | 无 | `{ "stations": Station[] }` |
| GET | `/stations/:stationId` | 无 | `{ "station": Station }` |
| GET | `/stations/:stationId/devices` | 无 | `{ "devices": Device[] }` |
| GET | `/devices` | `code` 必填 | `{ "device": Device }`（按设备编码定位） |
| GET | `/devices/:deviceId` | 无 | `{ "device": Device }` |

`Station` 关键字段：

```json
{
  "id": "ST-PV-01",
  "code": "PV-XC-050",
  "name": "宣城丘陵光伏电站",
  "type": "集中式光伏",
  "location": "安徽 · 宣城",
  "capacity_mw": 50,
  "capacity_mwh": 0,
  "status": "运行",
  "description": "……",
  "row_version": 3
}
```

`Device` 关键字段：

```json
{
  "id": "d_inv_a01",
  "station_id": "ST-PV-01",
  "code": "INV-A01",
  "name": "1#区 A 逆变器",
  "type": "光伏逆变器",
  "parent_id": null,
  "rated_power_kw": 2500,
  "rated_energy_kwh": null,
  "manufacturer": "演示设备 A",
  "protocol": "SunSpec Modbus TCP（字段参考）",
  "reference_model": "SunSpec 701 / 714",
  "status": "告警",
  "row_version": 7,
  "metadata": { "mppt_channels": 12 }
}
```

映射到本地工具：

| 工具 | 调用接口 | 本地处理 |
| --- | --- | --- |
| `asset.list_stations` | `GET /stations` | 按当前身份的电站范围过滤并排序 |
| `asset.list_devices` | `GET /stations/:id`、`GET /stations/:id/devices`、`GET /stations/:id/realtime` | 校验电站范围；把 SCADA 最新测点按 `device_id` 合并为 `latest` |
| `asset.get_device` | `GET /devices/:id` 或 `GET /devices?code=`、`GET /stations/:stationId` | 校验设备所属电站在范围内；返回设备与所属电站 |
| `ops.dashboard` | 上述接口加站级实时、告警、预测、诊断 | 组合为电站概览，不落本地业务表 |

甲方若以 `metadata_json` 返回设备扩展信息，需在主服务适配层解析为对象；mock 上游已在序列化时完成这一步。

## 5. SCADA / 传感器 API

根地址：`SCADA_API_BASE_URL`。

| 方法 | 相对路径 | 查询参数 | 响应 `data` |
| --- | --- | --- | --- |
| GET | `/devices/:deviceId/realtime` | `metrics` 可选，逗号分隔 | `RealtimeEnvelope` |
| GET | `/stations/:stationId/realtime` | `metrics` 可选，逗号分隔 | `RealtimeEnvelope` |
| GET | `/devices/:deviceId/history` | `metric` 必填；`window_minutes` 默认 120，范围 5..1440 | 历史序列对象 |
| GET | `/devices/:deviceId/alarms` | `status=active` 返回活动告警；缺省或 `all` 返回全部 | 告警对象 |
| GET | `/stations/:stationId/alarms` | 同上 | 告警对象 |

实时响应：

```json
{
  "measurements": [
    {
      "id": 1,
      "station_id": "ST-PV-01",
      "device_id": "d_inv_a01",
      "device_code": "INV-A01",
      "device_name": "1#区 A 逆变器",
      "device_type": "光伏逆变器",
      "metric": "active_power_kw",
      "label": "有功功率",
      "value": 1642.8,
      "value_text": null,
      "unit": "kW",
      "quality": "good",
      "source_point": "1#2:W",
      "sunspec_model": 701,
      "sunspec_point": "W",
      "observed_at": "2026-12-25T05:10:00.000Z",
      "ingested_at": "2026-12-25T05:11:00.000Z",
      "source_system": "DEMO-SCADA-SIM"
    }
  ],
  "simulated": true,
  "source_system": "DEMO-SCADA-SIM",
  "queried_at": "2026-12-25T05:11:05.000Z"
}
```

历史响应：

```json
{
  "metric": "active_power_kw",
  "window_minutes": 120,
  "points": [
    { "metric": "active_power_kw", "value": 1700.26, "ts": "2026-12-25T03:11:00.000Z", "quality": "good" }
  ],
  "simulated": true,
  "source_system": "DEMO-SCADA-SIM"
}
```

告警响应：

```json
{
  "alarms": [
    {
      "id": "ALM-PV-2601",
      "station_id": "ST-PV-01",
      "device_id": "d_inv_a01",
      "device_code": "INV-A01",
      "device_name": "1#区 A 逆变器",
      "code": "PV_DC_DISPERSION_HIGH",
      "severity": "major",
      "title": "A01 逆变器直流侧电流离散率偏高",
      "message": "……",
      "status": "active",
      "started_at": "2026-12-25T04:53:00.000Z",
      "cleared_at": null,
      "source_system": "DEMO-SCADA-SIM"
    }
  ],
  "simulated": true,
  "source_systems": ["DEMO-SCADA-SIM", "DEMO-BAS-SIM"]
}
```

映射到本地工具：

| 工具 | 调用接口 | 本地处理 |
| --- | --- | --- |
| `scada.get_realtime` | 设备或站级实时接口 | 校验电站范围；保留 `quality`、`observed_at`、`source_point`、`source_system` |
| `scada.get_history` | 设备历史接口 | 校验范围；上游按时间升序返回 |
| `scada.get_active_alarms` | 设备或站级告警接口 | 校验范围；默认只请求活动告警 |

实时数字只来自这些响应。Agent 解释中的功率、温度、SoC、状态和告警时间不得自行生成。

## 6. 算法服务 API

根地址：`ALGORITHM_API_BASE_URL`。

| 方法 | 相对路径 | 响应 `data` |
| --- | --- | --- |
| GET | `/devices/:deviceId/diagnoses` | `{ "found": true, "result": AlgorithmResult }` 或 `{ "found": false, "result": null }` |
| GET | `/stations/:stationId/diagnoses` | `{ "diagnoses": AlgorithmResult[] }` |
| GET | `/stations/:stationId/forecasts` | `{ "found": true, "forecast": AlgorithmResult }` 或 `{ "found": false, "forecast": null }` |

诊断结果关键字段：

```json
{
  "id": "DIAG-PV-20261225-01",
  "station_id": "ST-PV-01",
  "device_id": "d_inv_a01",
  "device_code": "INV-A01",
  "kind": "diagnosis",
  "title": "INV-A01 低功率异常诊断",
  "model_name": "PV-Health-Diag",
  "model_version": "2.3.1-demo",
  "generated_at": "2026-12-25T05:04:00.000Z",
  "valid_until": "2026-12-25T05:29:00.000Z",
  "confidence": 0.8,
  "summary": "……",
  "payload": {
    "hypotheses": [
      {
        "cause": "组串局部遮挡或积灰",
        "probability": 0.56,
        "evidence": ["……"],
        "contradicting": ["……"],
        "verify": ["……"]
      }
    ],
    "probability_calibration": "……",
    "missing_data": ["……"]
  },
  "evidence_refs": ["SCADA:INV-A01:active_power_kw", "……"]
}
```

预测结果在 `forecast.payload` 中提供 `horizon_minutes` 和 `points`：

```json
{
  "horizon_minutes": 240,
  "points": [
    { "minutes_ahead": 15, "predicted_mw": 17.12, "lower_mw": 16.4, "upper_mw": 17.8 }
  ]
}
```

本地工具 `algorithm.get_diagnosis` 与 `algorithm.get_forecast` 根据 `valid_until` 计算 `stale`。Agent 必须把 `hypotheses[].probability` 表述为算法候选排序，并同时引用支持证据、矛盾证据和待验证项，不能表述为已确认根因。

## 7. 工单系统 API

根地址：`WORKORDER_API_BASE_URL`。

| 方法 | 相对路径 | 用途 | 响应 `data` |
| --- | --- | --- | --- |
| GET | `/` | 查询工单 | `{ "work_orders": WorkOrder[] }` |
| GET | `/:workOrderId` | 读取工单详情，支持 ID 或编码 | `{ "work_order": WorkOrder }` |
| POST | `/` | 创建工单 | HTTP 201，`{ "work_order": WorkOrder }` |
| PATCH | `/:workOrderId/assign` | 指派负责人 | `{ "work_order": WorkOrder, "previous_status": "…", "assignee_id": "…" }` |
| PATCH | `/:workOrderId/status` | 推进状态并追加闭环说明 | `{ "work_order": WorkOrder, "previous_status": "…" }` |

列表查询参数：`station_id`、`device_id`、`status`，均可选。

`WorkOrder` 关键字段：

```json
{
  "id": "wo_pv_fan",
  "code": "WO-20261225-001",
  "station_id": "ST-PV-01",
  "station_name": "宣城丘陵光伏电站",
  "device_id": "d_inv_a02",
  "device_code": "INV-A02",
  "device_name": "2#区 B 逆变器",
  "title": "A02 逆变器散热风扇异响巡检",
  "description": "……",
  "priority": "medium",
  "status": "处理中",
  "assignee": "陈砚",
  "creator_name": "周岚",
  "created_by": "u_manager",
  "evidence_refs": ["INSPECTION:WO-SOURCE-1"],
  "created_at": "2026-12-25T02:06:00.000Z",
  "updated_at": "2026-12-25T04:23:00.000Z",
  "closed_at": null,
  "row_version": 2
}
```

### 7.1 创建工单

`POST /` 请求体：

```json
{
  "station_id": "ST-PV-01",
  "device_id": "d_inv_a01",
  "title": "……",
  "description": "……",
  "priority": "medium",
  "evidence_refs": ["DIAG-PV-20261225-01"],
  "created_by": "u_operator"
}
```

约束：`title` 4..100 字符，`description` 10..2000 字符，`priority` 为 `low|medium|high`，`evidence_refs` 至少 1 条；设备必须属于所选电站。

### 7.2 指派工单

`PATCH /:id/assign` 请求体：

```json
{
  "assignee_id": "u_engineer",
  "assignee_name": "陈砚",
  "row_version": 2
}
```

已完成工单不可重新指派；`待接单` 工单指派后进入 `处理中`。

### 7.3 状态流转

`PATCH /:id/status` 请求体：

```json
{
  "status": "待验收",
  "note": "现场复测完成，提交验收。",
  "row_version": 3
}
```

允许的状态机：

```text
待接单 -> 处理中 -> 待验收 -> 处理中
                 \-> 已完成 <-/
           待验收 ----------> 已完成
```

`note` 8..1000 字符，上游会把它追加到 `description` 作为闭环记录；进入 `已完成` 时写入 `closed_at`。`已完成` 为终态。

### 7.4 并发控制与幂等

- 写接口必须提供 `Idempotency-Key`；主服务固定使用审批提案 ID，使审批后的重试保持同一幂等键。
- 指派和状态变更必须提供目标当前 `row_version`。主服务同时把它写入请求体并转换为 `If-Match: "<row_version>"`。
- 上游比较当前版本；`row_version` 或 `If-Match` 任一不一致即返回 HTTP `409`、错误码 `TARGET_VERSION_CHANGED`。
- 同一个 `Idempotency-Key` 与相同方法、路径、请求体重放时，上游返回首次成功结果并带 `Idempotent-Replayed: true`，不重复写入。
- 同一个 `Idempotency-Key` 用于不同请求时返回 HTTP `409`、错误码 `IDEMPOTENCY_KEY_REUSED`。
- 只有上游写入成功后才缓存幂等结果。瞬时 5xx 或超时导致失败时，提案执行占用会被释放，同一提案可安全重试。

主服务的审批流保证：调用写接口前，上游工单状态尚未改变；批准后创建或修改工单，再通过 `workorder.get` 回查。网络写入不放在 SQLite 事务内，避免持锁等待上游。

## 8. 替换为甲方接口

接入顺序建议：

1. 待甲方恢复接口后，取得四类接口的测试环境根地址、令牌、字段字典和错误码表；当前先在本地 mock 契约上维护适配层。
2. 在启动主服务前设置四个 `*_API_BASE_URL`、四个 `*_API_TOKEN` 和 `UPSTREAM_TIMEOUT_MS`，不要提交真实令牌。
3. 若甲方响应字段与本文一致，直接替换环境变量即可。
4. 若路径、包装、字段名或时间格式不同，由甲方 API 网关做一层 BFF 适配，或在 `server/upstream-client.js` 中逐接口映射，并保持本地工具的输出字段不变。
5. 用 `tests/upstream.test.js` 的故障场景重跑：对象变化立即可见、审批前不写工单、批准后回查、瞬时 503 重试、版本冲突 409、幂等重放、超时、鉴权失败、非法响应。
6. 对甲方接口补充契约测试，重点核对：设备所属电站、时间戳时区、测点质量码枚举、告警状态、工单 `row_version` 递增规则、幂等键保留窗口。

当前客户端假定：`row_version` 为从 1 开始的整数；时间字段为可被 `Date.parse` 解析的 ISO 8601 字符串；实时测点 `value` 为数值或 `null`；设备与电站的 `id` 稳定不变。若甲方使用字符串 ETag 或不同时间格式，需要先在适配层转换。

## 9. 尚未提供的接口

甲方尚未提供控制接口。本项目也不会把控制请求伪装成上游调用：

- `control.request` 仅在审批通过后写入本地 SQLite 的 `control_actions`。
- 结果固定为 `gateway_status=simulated_queued`、`simulated=1`、`physical_device_affected=false`。
- 主服务没有可下发真实设备的控制驱动。
- 未来接入真实控制接口时，必须单独定义设备状态复核、安措校验、指令签名、回执对账、超时撤销和回滚接口，不能复用当前模拟记录作为生产执行器。

## 10. 本地联调示例

启动 mock 上游和主服务：

```powershell
cd E:\codex\DanZi\energy-ops-agent
npm run mock-upstream
# 另一个终端
npm start
```

直接读取 mock 上游：

```powershell
$headers = @{ Authorization = "Bearer dev-scada-token"; "x-request-id" = "demo-req-001" }
Invoke-RestMethod -Uri "http://127.0.0.1:4327/api/v1/scada/devices/d_inv_a01/realtime" -Headers $headers
```

通过主服务查询：

```powershell
$headers = @{ "x-user-id" = "u_operator" }
Invoke-RestMethod -Uri "http://127.0.0.1:4326/api/devices/d_inv_a01" -Headers $headers
```

这些示例只访问本机合成数据，不会连接或控制任何真实设备。
