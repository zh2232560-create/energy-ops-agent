# Energy Ops Agent：光伏与储能电站受控运维 Agent

一个可本地运行的个人复现项目，用来回答一个问题：当光伏和储能电站已经有资产台账、SCADA/传感器、算法服务、工单和 SOP 时，Agent 如何把这些能力组织成**有权限、可追溯、可审批、可审计**的工具调用，而不是直接“替人操作设备”。

当前版本已经把四类业务数据拆到上游 HTTP API：资产台账、SCADA/传感器、算法服务和工单系统。项目自带一个本地 mock 上游提供合成数据，主服务通过真实 HTTP 请求读取和写入，审批通过后再调用工单 API 创建或变更工单并回查。Agent 同时支持 OpenAI-compatible 大模型只读工具编排，默认模型为 `deepseek-v4.1-flash-1214`；未配置模型密钥时可运行本地确定性编排。SOP、检查规范、身份权限、审批提案、控制模拟记录和审计链保存在本地 SQLite。

## 先看边界

- 这是**个人复现项目**，不是生产项目、客户交付或新能源企业工作经历，不应包装成外包经历。
- 3 座电站、12 个设备对象、全部遥测、告警、预测、诊断与工单均为**合成演示数据**，由本地 mock 上游通过 HTTP API 提供。
- 甲方测试接口现已收回，当前只能使用本地 mock 上游模拟四类业务 API。实现仍保留接口契约、路径/参数/请求头适配和真实 HTTP 调用链，未来恢复测试或生产接口时再替换配置并做字段适配；不能把当前 mock 验证说成甲方接口验收。
- 应用**不连接**真实 SCADA、PLC、PCS、逆变器、BMS、调度网关或生产工单系统。当前上游地址和令牌默认指向本机 mock 服务；企业测试/生产接口目前无法提供。
- Agent 配置 LLM 密钥后进入 `llm-tool-agent` 模式，调用 OpenAI-compatible `/chat/completions`。模型只能看到当前身份可见的**只读工具白名单**，工具由服务端执行；模型尝试调用写工具会被拒绝，业务数字必须能在工具结果中找到（允许按答复精度四舍五入），否则返回 `LLM_UNGROUNDED_ANSWER`。未配置密钥时使用 `local-deterministic`；模型失败时默认降级为 `local-deterministic-fallback`，可通过 `ALLOW_DETERMINISTIC_FALLBACK=false` 关闭降级。
- 工单新增、指派、状态推进和控制请求都只生成 `pending` 提案；须由另一名有权限且覆盖目标电站的审批人确认。
- 工单写操作在批准后通过工单 API 执行；控制提案批准后只写入隔离的模拟网关，返回 `gateway_status=simulated_queued`、`simulated=1`、`physical_device_affected=false`，甲方尚未提供控制接口。
- 应用内的排查 SOP 是**本项目原创演示 SOP**，不是国家标准、设备厂商手册或客户规程原文。SQLite 知识库已支持通过命令导入甲方授权的 SOP 与检查规范，并保留文档 ID、版本、章节和来源类型。

## 架构与数据流

```text
        甲方业务系统（当前由本地 mock 上游模拟）             本地 SQLite
  +----------------------+----------------------+      +----------------------+
  | 资产台账 API          | 工单系统 API          |      | 身份 / 角色 / 电站范围 |
  | 站、设备、额定参数     | 工单查询、创建、指派   |      | SOP / 检查规范知识库   |
  +----------+-----------+ 状态流转、版本与幂等   |      | 审批提案 / 控制记录    |
  +----------+-----------+----------+-----------+      | Agent 运行 / 审计链    |
  | SCADA / 传感器 API    | 算法服务 API          |      +----------+-----------+
  | 实时量、历史、质量、   | 预测、诊断、概率、     |                 |
  | 告警                  | 证据、有效期          |                 |
  +----------+-----------+----------+-----------+                 |
             |                      |                             |
             +----------+-----------+-----------------------------+
                        | HTTP + Bearer + x-request-id
                        v
              中央 Tool Registry（21 个工具）
                权限 / 电站范围 / Zod 严格校验
                        |
                        v
        受控 Agent（LLM 只读编排 / 本地确定性编排）
            模型只看到只读工具白名单
            服务端执行工具 -> 数字/对象校验 -> 证据化回答
            写请求不交给模型 -> 只生成 pending 提案
                        |
                另一名授权审批人
          校验权限、范围、职责分离、提案有效期
          复核对象 row_version 与遥测新鲜度
                        |
          +-------------+-------------+
          |                           |
  工单提案批准                     控制提案批准
  PATCH/POST 工单 API              隔离模拟网关
  Idempotency-Key + If-Match       simulated_queued
  写入后回查                        physical_device_affected=0
          |                           |
          +-------------+-------------+
                        |
               SHA-256 只追加审计哈希链
```

一次典型请求的数据流：

1. 用户选择演示身份，请求进入 `/api/agent` 或业务 API。
2. Agent 先做提示注入与绕过审批检测；命中直接拒绝且不调用模型。写意图由服务端确定性路由处理，不交给模型自主决定。
3. 工具通过 RBAC、电站范围、Zod 严格参数校验后，经 HTTP 客户端读取上游 API；知识类工具读取本地 SQLite。四类上游请求透传或生成 `x-request-id`，并携带各自独立的 Bearer 令牌。
4. LLM 模式只向模型暴露只读工具，模型选择工具和解释结果，但工具实际由服务端执行；模型不得编造工具未返回的数字或对象，诊断概率必须连同伴随证据、矛盾证据和待验证项说明。
5. 涉及工单或控制时，写工具只生成 `pending` 提案；上游工单系统此时尚未改变。
6. 另一名授权审批人在审批中心批准或拒绝；批准时重新读取目标对象，校验版本、提案有效期和数据新鲜度。
7. 工单提案批准后调用上游工单 API，请求携带提案 ID 作为 `Idempotency-Key`、目标 `row_version` 作为 `If-Match`，成功后回查工单；控制只写入本地隔离模拟网关。
8. 查询、模型调用结果、降级、拒绝、提案、审批、执行成功或失败均写入本地审计哈希链。

## 本地与上游职责

| 数据或能力 | 当前来源 | 本地是否保存业务副本 |
| --- | --- | --- |
| 电站、设备对象、额定参数、协议映射 | 资产台账 API | 否 |
| 实时量、历史量、告警、测点质量 | SCADA / 传感器 API | 否 |
| 功率预测、设备诊断、候选原因与证据 | 算法服务 API | 否 |
| 工单列表、详情、创建、指派、状态与闭环记录 | 工单系统 API | 否 |
| 身份、角色、电站授权范围 | 本地 SQLite | 是 |
| SOP、检查规范、公开参考 | 本地 SQLite 知识库 | 是 |
| 审批提案、控制模拟记录、Agent 运行记录、审计链 | 本地 SQLite | 是 |

旧的本地业务表 `devices`、`telemetry_latest`、`work_orders` 仅为兼容历史数据库结构保留，运行时不读取；测试会断言审批前后这些表保持为空。业务读取不再依赖本地遥测定时器。

上游契约、字段映射、鉴权、幂等和错误码见 [`docs/上游API接口契约.md`](docs/上游API接口契约.md) 与 [`docs/公开素材与核验.md`](docs/公开素材与核验.md)。

## 大模型接入与受控编排

LLM 客户端位于 `server/llm-client.js`，使用 OpenAI-compatible `POST {LLM_BASE_URL}/chat/completions`，默认配置指向 `https://ai.hfsxzn.asia/v1` 与 `deepseek-v4.1-flash-1214`。模型名和地址都可通过环境变量覆盖：

```powershell
$env:LLM_BASE_URL = "https://ai.hfsxzn.asia/v1"
$env:LLM_MODEL = "deepseek-v4.1-flash-1214"
$env:LLM_API_KEY = "<由运行环境注入，不要写入仓库>"
$env:LLM_TIMEOUT_MS = "120000"
```

也兼容 `SUIXU_API_KEY` / `SUIXUAPI_API_KEY`、`SUIXU_API_BASE_URL` / `SUIXUAPI_BASE_URL`、`SUIXU_API_MODEL` 别名。密钥只从进程环境读取，不进入前端、工具参数、审计正文或 HTTP 响应；仓库中的 `.env.example` 只有空占位符。

Agent 运行模式：

| 模式 | 触发条件 | 行为 |
| --- | --- | --- |
| `llm-tool-agent` | 已配置 LLM 密钥与模型，且请求是读/解释类 | 模型从只读工具白名单中选择工具；服务端执行工具并把脱敏结果回传模型；模型给出基于工具证据的解释 |
| `local-deterministic` | 未配置 LLM 密钥，或请求是写操作意图 | 服务端按本地意图路由与模板编排，不调用模型 |
| `local-deterministic-fallback` | 模型超时、限流、鉴权失败、非法响应或未通过证据校验，且允许降级 | 丢弃模型答复与轨迹，重新用本地受控工具编排，并明确标记降级；不会声称模型调用成功 |

服务端对模型输出做最后一道约束：

- 写工具（`workorder.create`、`workorder.assign`、`workorder.update_status`、`control.request`）不会出现在模型工具目录中；模型强行调用返回 `WRITE_TOOL_FORBIDDEN`，不生成提案。
- 需要业务证据的请求如果模型一轮工具都没调用，返回 `LLM_UNGROUNDED_ANSWER`；回答里出现工具结果中不存在的业务数字，同样拒绝。校验允许对工具原值按答复所保留的小数位做标准四舍五入，不接受自行换算单位或编造量级。
- 上游鉴权失败、限流、超时和非 JSON 响应被映射为 `LLM_AUTH_FAILED`、`LLM_RATE_LIMITED`、`LLM_TIMEOUT`、`LLM_INVALID_RESPONSE` 等稳定错误码。
- `ALLOW_DETERMINISTIC_FALLBACK=false` 时模型失败直接返回 `ok=false`，不生成业务结论，便于生产按 SLA 选择“必须走模型”还是“允许安全降级”。

自动化测试用本地 fake OpenAI-compatible 服务验证了完整两轮 tool-calling、模型写工具拒绝、数字校验、多种错误码和提示注入零模型调用。另已使用运行环境注入的真实账号，对 `https://ai.hfsxzn.asia/v1` 和 `deepseek-v4.1-flash-1214` 完成一次只读 tool-calling 冒烟：本地 mock 上游、内存 SQLite、6 次只读工具调用和证据校验均通过，未进入降级。密钥未写入仓库、日志或文档；该结果只证明当前账号和客户端兼容性，不代表模型准确率、稳定性或生产 SLA。详细参数见 [`.env.example`](.env.example) 与 [`docs/生产部署.md`](docs/生产部署.md)。

## 演示数据

mock 上游夹具位于 `server/fixtures/mock-upstream.json`，包含 3 座电站、12 个设备对象、46 条最新遥测、250 条历史点、3 条告警、4 条算法结果与 3 张工单。

| 电站 | 类型 | 合成规模 | 主要设备对象 |
| --- | --- | --- | --- |
| `ST-PV-01` 宣城丘陵光伏电站 | 光伏 | 50 MW | `INV-A01`、`INV-A02`、`STR-A01-03`、关口表、气象站 |
| `ST-ESS-01` 滁州独立储能电站 | 储能 | 100 MW / 200 MWh | `BAT-CL-01`、`BAT-CL-02`、`PCS-01`、`BMS-01`、`HVAC-BAT-01` |
| `ST-HYBRID-01` 巢湖光储一体站 | 光储 | 30 MW / 60 MWh | `HY-INV-01`、`HY-BAT-01` |

两个核心走查对象：

- `INV-A01`：有功功率 1642.8 kW、直流功率 1736.4 kW、转换效率 94.61%、机内温度 49.2°C、MPPT 电流离散率 12.8%。诊断给出 56% / 25% / 19% 三个候选假设，明确“未确认根因”。
- `BAT-CL-02`：SoC 41.7%、SoH 92.8%、最高单体温度 42.6°C、簇内温差 7.8°C、充电功率 410.7 kW、绝缘电阻 3810 MΩ。诊断给出 49% / 33% / 18% 三个候选假设，并列出矛盾证据、缺失数据与现场验证项。

mock 上游以独立进程运行在 `4327`，状态保存在内存中；独立启动时默认每 8 秒推进一次合成遥测，设置 `UPSTREAM_SIMULATE=false` 可关闭。重启 mock 上游会恢复夹具初始状态，mock 中新建的工单不会持久化。这些数值只用于演示“上游数据 -> 工具证据 -> 候选解释 -> 提案 -> 审批 -> 上游写入与回查”，不能当作设备故障判据或算法效果。

## 角色与权限

演示身份通过请求头 `x-user-id` 切换；这是本地演示用的身份选择，不是生产认证方案。上游服务鉴权使用各自独立的 Bearer 令牌。

| 身份 | 角色 | 电站范围 | 关键权限 |
| --- | --- | --- | --- |
| `u_operator` 张海港 | 值班员 | `ST-PV-01`、`ST-ESS-01` | 读取、工单创建提案、控制提案、查看审批 |
| `u_engineer` 陈砚 | 运维工程师 | 全部 3 站 | 值班员权限 + 工单指派/状态提案 |
| `u_manager` 周岚 | 值长 / 审批人 | 全部 3 站 | 工程师权限 + 审批、读审计 |
| `u_deputy` 宋宁 | 副值长 / 审批人 | 全部 3 站 | 与值长相同，可独立审批他人提案 |
| `u_auditor` 林澈 | 只读审计员 | 全部 3 站 | 读取资产、SCADA、算法、工单、知识、审批、审计；无写权限、无审批权 |

关键限制：值班员看不到 `ST-HYBRID-01`；审批人不能批准自己发起的提案；审批人必须同时具备 `approval.decide`、`can_approve` 且覆盖提案所属电站。上游 API 返回全量对象，电站范围过滤由主服务工具层强制执行。

## 工具目录（21 个）

### 读取工具（17 个）

| 工具 | 权限 | 数据来源 | 用途 |
| --- | --- | --- | --- |
| `ops.dashboard` | `asset.read` | 上游 API | 当前身份可见电站概览、关键量、告警、预测与诊断摘要 |
| `asset.list_stations` | `asset.read` | 资产台账 API | 列出资产台账内且在当前身份电站范围内的电站 |
| `asset.list_devices` | `asset.read` | 资产 + SCADA API | 列出电站设备对象及最新遥测摘要 |
| `asset.get_device` | `asset.read` | 资产台账 API | 读取单个设备、所属电站、额定参数、协议映射和版本号 |
| `scada.get_realtime` | `scada.read` | SCADA API | 查询实时测点、单位、质量、采样时间、来源点位 |
| `scada.get_history` | `scada.read` | SCADA API | 查询上游历史时序，用于趋势核验 |
| `scada.get_active_alarms` | `scada.read` | SCADA API | 查询活动告警、级别、来源、开始时间与原始消息 |
| `algorithm.get_diagnosis` | `algorithm.read` | 算法服务 API | 读取诊断候选原因、概率、证据、矛盾证据、待验证项 |
| `algorithm.get_forecast` | `algorithm.read` | 算法服务 API | 读取功率预测、预测区间、置信度、有效期 |
| `workorder.list` | `workorder.read` | 工单 API | 查询范围内的工单闭环 |
| `workorder.get` | `workorder.read` | 工单 API + 本地审计 | 读取工单详情、证据引用和处理审计事件 |
| `knowledge.search` | `knowledge.read` | 本地 SQLite | 检索 SOP 与检查规范，返回文档 ID、版本、章节、原文片段与来源类型 |
| `sources.list` | `knowledge.read` | 本地 SQLite | 列出知识来源及其使用边界 |
| `org.list_users` | `workorder.read` | 本地 SQLite | 列出演示成员、角色与审批能力，不返回凭证 |
| `approval.list` | `approval.read` | 本地 SQLite | 列出可见提案及是否过期、当前身份能否审批 |
| `audit.list` | `audit.read` | 本地 SQLite | 查询只追加审计日志 |
| `audit.verify` | `audit.read` | 本地 SQLite | 重算审计哈希链并定位首个断点 |

### 受控写工具（4 个）

这四个工具的正常调用都不会直接改变业务状态，而是进入准备阶段并创建 `pending` 提案。

| 工具 | 最低权限 | 风险 | 批准后的真实效果（仍限本 Demo） |
| --- | --- | --- | --- |
| `workorder.create` | `workorder.create` | medium / high（高优先级） | 调用工单 API 创建 `待接单` 工单，记录证据引用；要求目标设备或电站版本未变化 |
| `workorder.assign` | `workorder.assign` | medium | 调用工单 API 更新负责人；`待接单` 同时转 `处理中`；要求工单版本未变化 |
| `workorder.update_status` | `workorder.update` | medium | 调用工单 API 按状态机推进并追加闭环说明；要求工单版本未变化 |
| `control.request` | `control.request` | high | 只插入本地 `control_actions`，`simulated_queued`、`simulated=1`、`physical_device_affected=false` |

工具参数全部采用 Zod `.strict()`；未知字段直接拒绝。所有工具都由中央注册表登记，未注册工具名在进入业务代码前被拒绝并记审计。工单写接口在审批前只做只读准备校验，不产生上游副作用。

## 写操作与人工审批

审批顺序与规则：

1. 提案必须存在。
2. 审批人必须有 `can_approve` 与 `approval.decide`。
3. 审批人必须覆盖提案所属电站。
4. `requested_by` 不能等于审批人，禁止自批。
5. 提案必须仍为 `pending`，已批准、已拒绝或已过期均不可重复处理。
6. 超过 `expires_at` 的提案拒绝执行并转 `expired`。
7. `control.request` 提案有效期为 15 分钟；工单类提案默认为 30 分钟。
8. 批准执行前，本地以条件更新短暂占用提案；并发重复审批返回 `PROPOSAL_IN_EXECUTION` 或 `PROPOSAL_NOT_PENDING`。
9. 批准后重新读取上游目标对象，核对设备、电站或工单的 `row_version`；版本变化返回 `TARGET_VERSION_CHANGED`（HTTP 409）。
10. 控制批准执行时再次读取目标设备最新遥测时间；超过 15 分钟返回 `DATA_STALE`（HTTP 409）。
11. 工单写请求携带 `Idempotency-Key=<proposal_id>` 与 `If-Match: "<row_version>"`。上游瞬时故障时提案保持 `pending`、占用释放，可用同一提案安全重试；上游成功后再用 `workorder.get` 回查。
12. 批准、拒绝、执行失败与请求均写入审计日志，并保留提案 ID、申请人、审批人、工具名、参数摘要与结果。

工单状态机：

```text
待接单 -> 处理中 -> 待验收 -> 处理中
                 \-> 已完成 <-/
           待验收 ----------> 已完成
已完成：终态，不可重新打开或重新指派
```

完成工单时要求填写处理或复测说明，由上游追加到工单描述并写入 `closed_at`。本 Demo 没有本地工单副本，审批结果以工单 API 回查为准。

## 模拟网关、回滚与安全边界

`control.request` 只接受 `set_power_limit` 与 `stop_charge` 两类演示动作：

- `set_power_limit` 需要 `0..100` 的 `value_pct`，持续 `1..60` 分钟；
- `stop_charge` 不接受 `value_pct`，且目标必须匹配储能、电池、PCS 或变流器对象；
- 仅逆变器、储能、变流器或电池类目标允许提交。

批准后的写入对象是本地数据库表 `control_actions`，不是设备网络，也没有调用任何上游控制 API。每条记录包含：提案 ID、电站、设备、动作、参数、持续时间、审批双方、`gateway_status='simulated_queued'`、`simulated=1`、回滚计划和创建时间。

回滚口径：模拟指令到期后撤销，按原运行策略恢复。真实系统接入前必须重新读取站内安措、设备当前状态和控制权限；本项目不提供可替换为真实网关的现成驱动，也不应直接改接生产设备。

## 审计哈希链

- 每条审计记录包含上一条 `entry_hash`、时间、主体、角色、动作、工具、对象、结果、参数 JSON、结果摘要、请求 ID、工具轨迹 ID 和元数据。
- `entry_hash = SHA-256(prev_hash | ts | actor | action | ... | metadata_json)`。
- SQLite 触发器 `audit_log_no_update`、`audit_log_no_delete` 拒绝对 `audit_log` 的 `UPDATE`/`DELETE`。
- 即使高权限操作者删除触发器后篡改旧记录，`audit.verify` 重算整条链仍会返回 `valid=false` 和 `brokenAt`。
- 上游接口失败也会记审计，元数据保留来源、错误码和请求 ID；不会因上游故障回退到本地假数据。
- 哈希链提供可检测篡改的本地证据，不是外部不可抵赖签名或 WORM 存储的替代品。

## 知识引用口径

应用知识库中有两类材料：

- `original_demo`：本项目原创演示 SOP，用于展示流程约束和引用方式；不代表国家标准、厂商手册或客户文件。
- `public_reference`：SunSpec 701/713/714 公开模型字段说明、NREL/OSTI 公开报告摘要、GB/T 40090-2021 题录。只用于字段命名和背景说明，不复制标准全文。

`knowledge.search` 返回文档 ID、标题、版本、发行方、来源类型、章节、标题与原文片段。Agent 回答时区分“工具实时数据”“算法结果”“知识引用”；甲方内部材料使用 `[DOC §章节]` 引用格式，公开参考与原创 SOP 用不同标签展示。甲方提供 SOP 与检查规范后，通过 `scripts/import-knowledge.js` 导入本地 SQLite 知识库；默认只允许导入 `customer_material`，重复导入需显式 `--replace`，并拒绝覆盖演示或公开来源。公开来源的核验记录见 [`docs/公开素材与核验.md`](docs/公开素材与核验.md)。

## API

除 `/api/health` 外，可通过 `x-user-id` 选择演示身份；缺省为值班员。写操作仍必须遵循审批流程。业务数据由工具层调用上游 HTTP API 获取。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 存活与信息状态：运行模式、LLM 配置、上游配置、数据来源、模拟与物理控制开关声明 |
| GET | `/api/ready` | 就绪探针：生产模式要求数据库正常、LLM 已配置、四类上游根地址与令牌全部配置；只检查配置，不主动访问外部设备 |
| GET | `/api/bootstrap` | 当前身份可见电站（经资产台账 API） |
| GET | `/api/session` | 当前身份、权限、电站范围、可用工具与数据口径声明 |
| GET | `/api/dashboard` | 当前身份可见总览 |
| GET | `/api/stations/:stationId/devices` | 电站设备列表与最新遥测摘要 |
| GET | `/api/devices/:deviceId` | 设备详情、实时测点、告警、诊断、工单与历史趋势 |
| GET | `/api/agent/runs` | 最近的 Agent 运行记录与工具轨迹 |
| POST | `/api/agent` | 提问或发起工具编排；正文 `{ "message": "..." }` |
| GET | `/api/proposals` | 可见审批提案 |
| POST | `/api/proposals/:id/decision` | 审批；正文 `{ "decision": "approve|reject", "note": "..." }` |
| GET | `/api/workorders` | 经工单 API 查询可见工单 |
| GET | `/api/workorders/:id` | 经工单 API 读取工单详情 |
| POST | `/api/workorders/proposals/assign` | 生成指派提案 |
| POST | `/api/workorders/proposals/status` | 生成状态变更提案 |
| GET | `/api/audit` | 查询审计日志（需 `audit.read`） |
| GET | `/api/audit/verify` | 校验审计链（需 `audit.read`） |
| GET | `/api/sources` | 来源库 |
| GET | `/api/tools` | 当前身份可用工具目录 |

示例：

```powershell
$headers = @{ "x-user-id" = "u_operator" }
$body = @{ message = "查询 INV-A01 的实时功率、活动告警和候选诊断原因" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4326/api/agent -Headers $headers -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($body))
```

## 启动、构建与测试

环境要求：Node.js 22.5+（使用内置 `node:sqlite`）、npm；浏览器走查另需 Python 3.11+ 与 Playwright。

本地演示由两个进程组成；使用大模型时还需要可达的 OpenAI-compatible 模型服务。甲方接口收回期间，四类业务 API 由本地 mock 上游提供：

| 进程 | 默认地址 | 启动命令 | 作用 |
| --- | --- | --- | --- |
| mock 上游 | `http://127.0.0.1:4327` | `npm run mock-upstream` | 提供资产台账、SCADA、算法、工单四类 HTTP API 与内存合成数据 |
| 主服务 | `http://127.0.0.1:4326` | `npm start` | 提供受控 Agent、审批、知识库、审计和前端静态站点 |

```powershell
cd E:\codex\DanZi\energy-ops-agent
npm install
npm test
npm run build

# 终端 1：先启动 mock 上游
npm run mock-upstream

# 终端 2：再启动主服务
npm start
```

打开 `http://127.0.0.1:4326`。主服务和 mock 上游端口可分别通过 `PORT`、`UPSTREAM_PORT` 调整。可用 `ENERGY_DB_PATH` 指向独立 SQLite 文件；首次启动会创建本地身份、知识库、提案与审计结构。

启用大模型时，配置模型密钥、地址和超时；未来甲方恢复接口后，再替换四类上游根地址与令牌。密钥只注入进程环境，不要写进仓库、启动命令历史或日志：

```powershell
$env:LLM_BASE_URL = "https://ai.hfsxzn.asia/v1"
$env:LLM_MODEL = "deepseek-v4.1-flash-1214"
$env:LLM_API_KEY = "<llm-api-key>"
$env:LLM_TIMEOUT_MS = "120000"
$env:ALLOW_DETERMINISTIC_FALLBACK = "true"

$env:ASSET_API_BASE_URL = "https://example.invalid/api/v1/assets"
$env:ASSET_API_TOKEN = "<token>"
$env:SCADA_API_BASE_URL = "https://example.invalid/api/v1/scada"
$env:SCADA_API_TOKEN = "<token>"
$env:ALGORITHM_API_BASE_URL = "https://example.invalid/api/v1/algorithms"
$env:ALGORITHM_API_TOKEN = "<token>"
$env:WORKORDER_API_BASE_URL = "https://example.invalid/api/v1/workorders"
$env:WORKORDER_API_TOKEN = "<token>"
$env:UPSTREAM_TIMEOUT_MS = "2500"
```

`NODE_ENV=production` 时，启动前会强制校验：LLM 密钥/模型、四类上游的根地址与令牌必须逐项配置，缺少任意一项都会拒绝启动。`/api/ready` 在生产模式下也要等数据库、LLM 配置和四类上游配置全部就绪才返回 HTTP 200，否则返回 503。生产部署、密钥注入、持久卷、备份恢复和反向代理见 [`docs/生产部署.md`](docs/生产部署.md)，上游路径和参数见 [`docs/上游API接口契约.md`](docs/上游API接口契约.md)。

开发与验证命令：

```powershell
npm run dev
python tests\ui_e2e.py --base-url http://127.0.0.1:4326

# 导入甲方 SOP / 检查规范（默认只允许 customer_material，已有文档需显式 --replace）
node scripts\import-knowledge.js <文件或目录> --db data\energy-ops.sqlite

# 端到端冒烟：临时端口启动 mock 上游与主服务，跑通只读工具、request ID 和审计链
npm run smoke

# 真实 LLM 只读冒烟：从进程环境读取密钥，仍使用本地 mock 上游和内存 SQLite
$env:LLM_API_KEY = "<由运行环境注入>"
$env:LLM_BASE_URL = "https://ai.hfsxzn.asia/v1"
$env:LLM_MODEL = "deepseek-v4.1-flash-1214"
npm run llm-smoke

# 一致性备份 SQLite；默认保留 7 份，可用 BACKUP_DIR / BACKUP_KEEP 调整
npm run backup

# 检查 /api/ready，容器 HEALTHCHECK 也使用同一脚本
npm run healthcheck
```

`npm test` 当前包含 37 个用例，覆盖工具注册与 schema、权限与电站范围、审批职责分离/过期/版本变化/数据陈旧、审计哈希链篡改、HTTP 路由与 Agent 行为、LLM fake server 两轮工具调用/写工具拒绝/数字四舍五入及编造校验/错误码/提示注入、生产配置与探针、限流与安全头、request ID 全链路透传、知识导入与备份轮转，以及上游 API 集成场景：上游变化立即可见、不读取本地旧业务表、审批前不写工单、批准后创建并回查、瞬时 503 安全重试、PATCH 版本递增与幂等重放、旧版本与幂等键冲突 409、超时、鉴权失败和非法响应。`npm run smoke` 在临时端口和临时 SQLite 上再跑一遍端到端只读流程，验证 `/api/ready`、会话电站范围、Agent 工具调用、request ID 审计与哈希链；`npm run llm-smoke` 从进程环境读取真实模型密钥，对本地 mock 上游跑通一次只读 tool-calling，并只输出脱敏结果。`tests/ui_e2e.py` 用 Playwright 走查桌面和手机端关键流程，并将截图与报告写到 `E:\codex\DanZi\output\energy-ops-verification`。

## 威胁模型与处理

| 威胁 | 本项目中的控制 | 仍需关注 |
| --- | --- | --- |
| 调用未注册工具 | 中央注册表拒绝，返回 `TOOL_NOT_REGISTERED` 并记审计 | 真实部署应加工具清单签名与发布审批 |
| 参数注入 / 多余字段 | Zod `.strict()`、上下界、枚举、条件校验 | 业务语义校验不能只依赖 schema |
| 缺少权限 | 调用前检查 `tool.permission` | 生产需接入企业 SSO、MFA、短期凭证 |
| 跨电站越权 | 上游返回全量对象，本地对设备、工单、审批按电站范围强制过滤 | 多租户和组织边界需独立隔离 |
| 提示注入 / 要求绕过审批 | 规则在模型调用和业务工具调用前识别并拒绝，不生成提案；模型只看到只读工具白名单 | 规则不是完整语义防护，仍需持续做红队测试与模型输出策略复核 |
| 重放 / 重复审批 | 仅 `pending` 可处理；本地执行占用；同一提案 ID 作为幂等键，上游重放不重复写入 | 生产应评估幂等键保留窗口与跨实例并发 |
| 上游瞬时故障后重试 | 失败释放执行占用，仅上游成功后才缓存幂等结果 | 需验证甲方幂等缓存时长与超时边界 |
| 提案过期 | 拒绝并转 `expired` | 过期通知与重新取证流程 |
| 批准前对象变化 | 重新读取上游对象并比对 `row_version`，同时发送 `If-Match`；不一致返回 409 | 更多对象需引入统一版本或 ETag |
| 实时数据陈旧 | 控制批准时要求最新遥测在 15 分钟内 | 光储现场应定义分测点质量码与时钟校核 |
| 上游超时 / 非法响应 / 鉴权失败 | 明确返回 `UPSTREAM_*` 或 `*_AUTH_FAILED` 错误并记审计，不回退假数据 | 生产需重试退避、熔断、告警与降级策略 |
| 自己申请自己批 | `requested_by == approver` 直接拒绝 | 双人复核、值班交接和紧急授权流程 |
| 知识错引 / 伪造规程 | 返回版本、章节、原文与来源类型；原创 SOP 明示 | 正式法规/标准全文需取得授权并做版本治理 |
| LLM 幻觉实时值或根因 | 模型只能调用只读工具；未取证回答及工具结果外的数字被拒绝；诊断只展示概率、证据、矛盾证据和待验证项 | 数字校验不能替代语义事实核验；模型输出仍需展示边界与人工复核 |
| LLM 密钥泄露或外发 | 密钥只从环境变量读取，不进入工具参数、响应和审计正文；健康接口不回显密钥 | 生产需使用密钥管理服务、最小权限账号、出口白名单和轮换流程 |
| 审计被改写 | 只追加触发器 + 哈希链校验 | 应定期把链路头写入外部不可变存储 |
| 误把演示当真实控制 | 健康接口与界面明示上游 API 和合成演示口径、结果 `simulated=true` | 真实网关必须是独立、经认证且受变更管理的系统 |

## 已知限制

- 已实现 OpenAI-compatible `chat_completions` 工具调用、只读白名单、数字校验、错误映射与安全降级，并用本地 fake server 验证；没有向量库、Rerank 或流式输出。已用用户提供的真实账号完成一次只读 tool-calling 冒烟，但没有做长期稳定性、并发配额或准确率评测。
- 当前按四类上游契约实现并通过本地 mock 上游验证。甲方测试接口已经收回，暂时无法复核真实测试环境的字段、鉴权、时间格式和错误码；不能把 mock 通过等同于甲方接口或生产验收。
- mock 上游状态仅在内存中，重启后工单与遥测变化会恢复夹具初始值；幂等缓存也只在 mock 进程存活期间有效。
- 身份由 `x-user-id` 直接指定，没有登录、会话、MFA、CSRF 防护和细粒度凭证管理。甲方当前也无法提供企业 SSO/MFA，因此仅适合本机合成演示。
- 已提供 SQLite 一致性备份、保留轮转、优雅退出、健康/就绪探针、结构化日志、请求限流、安全响应头、生产配置强校验与 Dockerfile；单实例 SQLite + Express 仍不具备高可用、跨实例锁、消息队列或分布式事务。工单审批后的网络写入与本地提案状态更新依赖稳定幂等键和回查保持一致。
- 遥测、历史序列、预测概率和诊断概率均为合成值；诊断模型未做现场校准，概率只用于候选排序。
- 工单处理人和审批人只是演示角色；没有消息通知、超时升级、交接班或移动端审批推送。
- 历史序列只覆盖部分测点；设备文档、维修记录与单体明细未完整建模；甲方 SOP 与检查规范尚未实际录入。
- 模拟网关只落库标记，不驱动任何物理或半实物设备，也没有控制协议适配器；甲方尚未提供控制接口。
- 审计哈希链可检测本地历史篡改，但不等于数字签名、外部时间戳或合规认证。
- UI 自动化与单元测试证明的是当前演示路径，不代表生产安全评估或现场验收。

## 目录结构

```text
energy-ops-agent/
├─ server/
│  ├─ index.js               主服务入口，默认监听 4326
│  ├─ app.js                 Express API 与静态站点
│  ├─ config.js              环境变量加载、生产配置校验与公开配置
│  ├─ llm-client.js          OpenAI-compatible chat_completions 客户端
│  ├─ upstream-client.js     四类上游 HTTP 客户端、鉴权、超时与错误映射
│  ├─ mock-upstream-server.js mock 上游入口，默认监听 4327
│  ├─ mock-upstream-app.js   mock 上游路由、版本控制、幂等与故障注入
│  ├─ mock-upstream-data.js  mock 状态加载、时间平移与遥测推进
│  ├─ tool-registry.js       Zod 工具 schema、注册表、RBAC、审批与模拟网关
│  ├─ agent.js               LLM 只读编排、确定性路由、降级与回答约束
│  ├─ db.js                  本地 SQLite 身份、知识库、提案、审计与触发器
│  └─ fixtures/              mock 上游夹具与本地知识种子
├─ src/                      React 界面
├─ scripts/                  端到端冒烟、知识导入、SQLite 备份与健康检查
├─ tests/                    Node 原生测试与 Playwright 走查
├─ docs/                     上游 API 契约、生产部署、公开素材与核验记录
├─ Dockerfile                生产镜像构建与健康检查
├─ .env.example              环境变量占位，不含真实密钥
├─ data/                     运行时本地 SQLite
└─ dist/                     前端构建产物
```

## 面试中如何如实介绍

推荐表述：

> 我基于公开资料和甲方形态的接口契约，做了一个光伏与储能电站受控运维 Agent 的个人复现。它把资产台账、SCADA 实时量、算法诊断、工单和 SOP 做成 21 个注册工具，用 RBAC 和电站范围控制访问。资产、SCADA、算法和工单四类数据按 HTTP API 边界接入；甲方测试接口收回后，当前用本地 mock 上游跑通真实网络调用与参数传递。工单写操作先生成待审批提案，批准后带目标版本和幂等键调用工单 API 并回查。Agent 接入 OpenAI-compatible 大模型 `deepseek-v4.1-flash-1214`，已用真实账号跑通只读 tool-calling；模型只能看到只读工具白名单，实时数字必须来自工具结果，写操作由服务端确定性生成提案；模型故障时可降级为本地确定性编排。所有写操作都需要独立授权人确认，控制类动作只写入隔离模拟网关并记哈希链审计。项目没有连接真实电站或操作真实设备。

不要表述为：“我在新能源公司做了一个月外包”“接入了甲方生产 API 或真实 SCADA”“实现了自动控制”“大模型自主运维并降本增效”。
