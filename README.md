# Energy Ops Agent：光伏与储能电站受控运维 Agent

版本：`1.1.0`

Energy Ops Agent 面向光伏与储能电站运维场景，把资产台账、SCADA/传感器、算法服务和工单系统四类上游能力封装为有权限、可追溯的工具调用，再结合本地 SOP 与检查规范完成查询、诊断解释、工单提案和人工审批闭环。

Agent 不直接操作设备。实时数字必须来自工具查询结果；故障原因只陈述算法证据、概率和待验证项；工单新增、指派、状态流转和控制请求一律先生成 `pending` 提案，由另一名授权审批人确认。控制提案批准后只写入隔离模拟网关，返回 `simulated=1`、`physical_device_affected=false`。

## 当前交付口径

本项目已经是可以部署、登录、操作、备份和验收的完整应用，但当前仓库默认验证的是**隔离验收环境**：

| 能力 | 当前状态 |
| --- | --- |
| 四类业务数据 | 通过上游 HTTP API 读取和写入；仓库内置 mock 上游，使用合成数据跑通真实 HTTP 调用链 |
| 甲方接口 | 甲方测试接口已收回，当前无法联调；接口路径、参数、请求头、版本条件和幂等语义按 `docs/上游API接口契约.md` 保留 |
| 认证 | 支持 `local` 本地账号 + HttpOnly Cookie + CSRF、`proxy` 可信网关认证；`demo` 仅用于本地开发 |
| 受控工具 | 21 个注册工具：17 个只读工具、4 个受控写工具；每次调用校验 RBAC、电站范围和 Zod 参数 |
| 人工审批 | 工单与控制写操作只生成提案；审批时校验职责分离、提案有效期、对象版本与遥测新鲜度 |
| 工单闭环 | 批准后通过工单 API 写入，携带 `Idempotency-Key` 与 `If-Match`，写入后回查 |
| 控制边界 | 不连接真实 SCADA、PLC、PCS、逆变器、BMS 或调度网关；控制仅写本地隔离模拟网关 |
| SOP 与检查规范 | 本地 SQLite 知识库，支持导入甲方授权材料并保留文档 ID、版本、章节和来源类型 |
| 审计 | 只追加 SHA-256 哈希链，记录查询、模型调用、拒绝、提案、审批、执行结果与认证事件 |
| 大模型 | OpenAI-compatible `chat_completions`，默认 `deepseek-v4.1-flash-1214`；模型只看到只读工具，数字幻觉会被校验并可按配置降级 |
| 部署 | Node 直接运行、Dockerfile、Compose mock 验收部署、Compose 客户 API 接入部署 |
| 运维 | `/api/health`、`/api/ready`、SQLite 一致性备份与轮转、优雅停机、结构化日志、上游熔断与重试 |
| 自动化验证 | 44 项 Node 测试、构建、端到端冒烟、演示模式浏览器 E2E、本地账号浏览器 E2E |

**未包含在上线范围的能力**：真实设备控制、甲方生产接口联调结论、企业 SSO/MFA 本身、多实例共享 SQLite、上游 SLA 与模型准确率的现场评测。这些需要在甲方恢复接口并完成现场评审后另行验收。

## 架构与数据流

```text
        上游业务系统（mock 上游或甲方 API）               本地 SQLite
  +----------------------+----------------------+   +----------------------+
  | 资产台账 API          | 工单系统 API          |   | 用户 / 角色 / 电站范围 |
  | 站、设备、额定参数     | 查询、创建、指派、流转 |   | SOP / 检查规范知识库   |
  +----------------------+----------------------+   | 审批提案 / 模拟控制记录 |
  | SCADA / 传感器 API    | 算法服务 API          |   | Agent 运行 / 审计链    |
  | 实时、历史、质量、告警 | 预测、诊断、证据       |   +----------------------+
  +----------------------+----------------------+
             | HTTP + Bearer + x-request-id + 熔断/重试
             v
   Tool Registry（21 个工具：权限、电站范围、严格 schema、审计）
             |
             v
   受控 Agent（LLM 只读编排 / 本地确定性编排）
             |
   写意图由服务端确定性路由，只生成 pending 提案
             |
   另一名授权审批人：复核权限、职责分离、版本、新鲜度
             |
      +------+------+
      |             |
  工单提案批准    控制提案批准
  写入工单 API    写入隔离模拟网关
  幂等 + 回查     simulated_queued
      |             |
      +------+------+
             |
   SHA-256 只追加审计哈希链
```

## 两种数据模式

由 `UPSTREAM_DATA_MODE` 控制，生产环境必须显式设置：

| 模式 | 用途 | 上游地址 | 数据标识 |
| --- | --- | --- | --- |
| `mock` | 隔离验收、培训、演示、回归测试 | 内置 `mock-upstream` 的合成数据 | `/api/health` 返回 `simulated: true`，界面标注“合成演示数据” |
| `client` | 接入甲方提供的四类真实测试/生产 API | 四个 `*_API_BASE_URL` 与 `*_API_TOKEN` | `simulated: false`，界面标注“业务数据” |

`client` 模式下上游失败、超时、鉴权失败或响应非法会明确报错，**不会回退到本地假数据**。每类上游独立维护 closed/open/half-open 熔断状态，可在 `/api/ready` 的 `checks.upstream.circuits` 查看。

## 认证与权限

`AUTH_MODE` 支持三种取值：

| 模式 | 适用场景 | 行为 |
| --- | --- | --- |
| `demo` | 仅本地开发 | 前端通过 `x-user-id` 切换演示身份；生产环境默认拒绝启动，除非显式开启隔离验收开关 |
| `local` | 默认交付方式 | 用户名 + 密码登录，scrypt 密码哈希，随机会话令牌，HttpOnly Cookie，Cookie 会话写请求校验 `x-csrf-token`；也可用 `Authorization: Bearer` |
| `proxy` | 已有企业门户/网关 | 网关注入用户头和共享密钥，应用校验 `AUTH_PROXY_SHARED_SECRET` 后采用网关注入身份；不向外暴露演示身份切换 |

种子角色与权限：

| 用户 ID | 姓名 | 角色 | 说明 |
| --- | --- | --- | --- |
| `u_operator` | 张海港 | 值班员 | 可查询、创建工单提案、提交控制提案；仅宣城光伏与滁州储能 |
| `u_engineer` | 陈砚 | 运维工程师 | 可查询、创建/指派/流转工单提案、提交控制提案；覆盖三座电站 |
| `u_manager` | 周岚 | 值长 / 审批人 | 具备审批与审计权限；不可审批自己发起的提案 |
| `u_deputy` | 宋宁 | 副值长 / 审批人 | 同审批人，用于职责分离 |
| `u_auditor` | 林澈 | 只读审计员 | 只读查询、审批列表与审计校验，无写权限 |

生产环境默认 `AUTH_MODE=local`。首次启动可通过 `LOCAL_AUTH_USERNAME`、`LOCAL_AUTH_PASSWORD`、`LOCAL_AUTH_USER_ID` 创建首个账号，创建后应从部署环境中移除密码变量；后续使用 `npm run set-local-credential` 轮换密码。`demo` 身份只适用于隔离验收，不得直接暴露公网。

## 快速开始（本地开发）

环境要求：Node.js 24（Docker 运行时使用 `node:24-bookworm-slim`）。

```powershell
npm ci
npm run build

# 终端 1：启动本地 mock 上游（默认 127.0.0.1:4327）
npm run mock-upstream

# 终端 2：启动主服务（默认 127.0.0.1:4326）
npm start
```

打开 `http://127.0.0.1:4326`。未设置 `NODE_ENV` 时默认为开发配置：`AUTH_MODE=demo`、`UPSTREAM_DATA_MODE=mock`；未配置 LLM 密钥时 Agent 以 `local-deterministic` 运行。

常用验证命令：

```powershell
npm test                  # 44 项后端自动化测试
npm run build             # 构建前端
npm run smoke             # 临时端口启动 mock 上游与主服务，验证只读工具、request ID、审计
npm run llm-smoke         # 真实 OpenAI-compatible 只读 tool-calling 冒烟，需在进程环境注入密钥
npm run backup            # SQLite 一致性备份，默认保留 7 份
npm run healthcheck       # 读取 /api/ready，容器 HEALTHCHECK 使用同一脚本
```

浏览器 E2E：

```powershell
# 演示身份流程（服务运行在 demo 模式）
python tests/ui_e2e.py --base-url http://127.0.0.1:4326

# 本地账号流程（服务运行在 local 模式，账号需已创建）
$env:ENERGY_E2E_USERNAME = "<登录名>"
$env:ENERGY_E2E_PASSWORD = "<密码>"
python tests/ui_local_auth_e2e.py --base-url http://127.0.0.1:4326
```

## 大模型接入

Agent 支持任何兼容 `/chat/completions` 的服务。推荐通过部署环境注入，不要写入仓库：

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_BASE_URL` | `https://ai.hfsxzn.asia/v1` | OpenAI-compatible API 根地址 |
| `LLM_API_KEY` | 空 | 密钥；也兼容 `SUIXU_API_KEY` / `SUIXUAPI_API_KEY` |
| `LLM_MODEL` | `deepseek-v4.1-flash-1214` | 模型名称 |
| `LLM_TIMEOUT_MS` | `120000` | 单次模型请求超时 |
| `LLM_MAX_TOOL_ROUNDS` | `6` | 最多工具编排轮数 |
| `ALLOW_DETERMINISTIC_FALLBACK` | `true` | 模型失败或回答未通过数字校验时是否降级为本地确定性编排 |

受控规则：

- 模型只拿到当前身份可见的只读工具，写工具不暴露给模型；写意图由服务端确定性路由生成提案。
- 模型回答中的业务数字必须能在工具结果中找到（允许按显示精度四舍五入），否则返回 `LLM_UNGROUNDED_ANSWER`。
- 提示注入与绕过审批的请求在调用模型前直接拒绝，零模型调用。
- 生产环境 `NODE_ENV=production` 要求配置 LLM 密钥，否则拒绝启动；`ALLOW_DETERMINISTIC_FALLBACK=false` 时模型失败不返回业务结论。

## 接入甲方上游 API

接口契约、请求头、查询参数、响应结构、错误码、版本条件和幂等语义见 [`docs/上游API接口契约.md`](docs/上游API接口契约.md)。**现有 `/api/*` 路径、参数和响应结构保持兼容，只做扩展。**

需要配置的环境变量：

| 上游 | 根地址 | 令牌 |
| --- | --- | --- |
| 资产台账 | `ASSET_API_BASE_URL` | `ASSET_API_TOKEN` |
| SCADA / 传感器 | `SCADA_API_BASE_URL` | `SCADA_API_TOKEN` |
| 算法服务 | `ALGORITHM_API_BASE_URL` | `ALGORITHM_API_TOKEN` |
| 工单系统 | `WORKORDER_API_BASE_URL` | `WORKORDER_API_TOKEN` |

切换步骤：

1. 设置 `UPSTREAM_DATA_MODE=client`，填入四类根地址和令牌，保持 `NODE_ENV=production`。
2. 启动后访问 `/api/ready`，确认 `checks.upstream.all_configured=true` 且 `data_mode=client`。
3. 若甲方字段与契约一致，只需替换环境变量；若字段名、包装结构、时间格式或版本语义不同，在 `server/upstream-client.js` 做适配，保持本地工具输出字段不变。
4. 按 `docs/上游API接口契约.md` 第 8 节逐项核对设备归属、时区、质量码、告警状态、`row_version` 和幂等窗口，并重跑契约与故障测试。

## 部署

### 方式一：隔离 mock 验收环境（`compose.production.yml`）

该配置用于在服务器上部署一个**可登录、可操作、可验收**的完整实例，业务数据来自独立持久化的 mock 上游，不代表甲方真实数据。

```bash
cp .env.example .env
# 编辑 .env：至少设置 LLM_API_KEY；首次启动设置 LOCAL_AUTH_USERNAME / LOCAL_AUTH_PASSWORD
docker compose -f compose.production.yml up -d --build
docker compose -f compose.production.yml ps
curl http://127.0.0.1:4326/api/ready
```

- 应用默认只绑定 `127.0.0.1:4326`，由宿主机反向代理提供 HTTPS。仅在受控验收环境需要直接用公网 IP 访问时，才在未提交的 `.env` 设置 `APP_BIND_ADDRESS=0.0.0.0`、`TRUST_PROXY=false`，并用防火墙限制来源；正式环境仍推荐 TLS 反向代理。
- 首次启动创建本地账号后，从 `.env` 移除 `LOCAL_AUTH_PASSWORD` 并重启应用。
- 数据持久化在命名卷 `energy_ops_data`（主库与备份）和 `mock_upstream_data`（mock 工单与幂等状态）。
- 默认 `AUTH_MODE=local`、`AUTH_ALLOW_DEMO_HEADER=false`、`AUTH_COOKIE_SECURE=auto`（纯 HTTP 本机访问不加 `Secure`；HTTPS 或反向代理传入 `X-Forwarded-Proto: https` 时自动加 `Secure`）。

### 方式二：甲方 API 接入部署（`compose.client.yml`）

```bash
# 在部署环境或未提交的 .env 中设置：
# UPSTREAM_DATA_MODE=client 已固定
# ASSET_API_BASE_URL / ASSET_API_TOKEN
# SCADA_API_BASE_URL / SCADA_API_TOKEN
# ALGORITHM_API_BASE_URL / ALGORITHM_API_TOKEN
# WORKORDER_API_BASE_URL / WORKORDER_API_TOKEN
# LLM_API_KEY
# AUTH_MODE=local 或 proxy；首次启动的 LOCAL_AUTH_*；HTTPS 下 AUTH_COOKIE_SECURE=true
docker compose -f compose.client.yml up -d --build
docker compose -f compose.client.yml ps
curl http://127.0.0.1:4326/api/ready
```

`compose.client.yml` 只启动主服务，不启动 mock 上游；任一上游地址或令牌缺失时 Compose 会直接拒绝启动。正式环境建议使用 `AUTH_MODE=proxy` 接入企业网关，或在反向代理后使用 `AUTH_MODE=local` 并启用安全 Cookie。

更完整的拓扑、变量、TLS、备份恢复、升级回滚和上线检查清单见 [`docs/生产部署.md`](docs/生产部署.md)。

## SOP 与检查规范入库

知识库默认包含 3 份原创演示 SOP 和若干公开标准/字段题录。甲方提供的 SOP 与检查规范通过脚本导入 SQLite，默认只允许 `source_kind=customer_material`，不会覆盖演示或公开资料；已有文档需显式 `--replace`。

```powershell
# Markdown：YAML front matter + 按标题分节
npm run import-knowledge -- .\materials\customer-sop.md --db .\data\energy-ops.sqlite --source-kind customer_material

# JSON：{ document: {...}, chunks: [{ section, heading, content, keywords }] }
npm run import-knowledge -- .\materials\customer-sop.json --db .\data\energy-ops.sqlite --replace
```

Markdown front matter 必填字段：`id`、`title`、`publisher`、`doc_type`、`version`、`url`、`accessed_at`、`source_kind`、`license_note`、`summary`。导入后知识检索会返回文档 ID、版本、章节与来源类型，`customer_material` 与 `original_demo`、`public_reference` 严格区分。

容器内导入示例：

```bash
docker compose -f compose.production.yml exec -T energy-ops-agent \
  node scripts/import-knowledge.js /app/data/materials/customer-sop.md --db /app/data/energy-ops.sqlite
```

## 写操作与人工审批

- `workorder.create`、`workorder.assign`、`workorder.update_status`、`control.request` 只创建 `pending` 提案，不直接写入上游或控制表。
- 审批人必须拥有 `approval.decide`、覆盖目标电站，且不能是提案申请人。
- 批准时重新读取目标对象和实时量，校验提案有效期、目标 `row_version` 与遥测新鲜度。
- 工单提案批准后调用工单 API：以提案 ID 作为 `Idempotency-Key`，目标版本作为 `If-Match`，成功后回查；瞬时故障可安全重试，旧版本返回 409。
- 控制提案批准后只写本地 `control_actions`，返回 `gateway_status=simulated_queued`、`simulated=1`、`physical_device_affected=false`。
- 审计记录使用只追加哈希链，数据库触发器拒绝 UPDATE/DELETE；`/api/audit/verify` 可校验完整性。

## API 概览

接口路径、查询参数与响应结构与既有版本兼容：

| 类别 | 接口 |
| --- | --- |
| 健康与就绪 | `GET /api/health`（公开）、`GET /api/ready` |
| 认证 | `POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/session` |
| 总览与资产 | `GET /api/bootstrap`、`GET /api/dashboard`、`GET /api/stations/:stationId/devices`、`GET /api/devices/:deviceId` |
| Agent | `POST /api/agent`、`GET /api/agent/runs` |
| 工单 | `GET /api/workorders`、`GET /api/workorders/:id`、`POST /api/workorders/proposals/assign`、`POST /api/workorders/proposals/status` |
| 审批 | `GET /api/proposals`、`POST /api/proposals/:id/decision` |
| 审计与来源 | `GET /api/audit`、`GET /api/audit/verify`、`GET /api/sources`、`GET /api/tools` |

`local` 模式下 Cookie 会话的写请求需带 `x-csrf-token`；Bearer 会话免 CSRF。生产环境默认不信任 `x-user-id`。`/api/health` 与 `/api/session` 返回 `auth_mode`、`upstream_data_mode`、`simulated` 等运行标识，便于验收和监控。

## 备份与恢复

```powershell
# 一致性备份（SQLite VACUUM INTO），默认写入 data/backups，保留 BACKUP_KEEP 份
npm run backup

# 指定数据库；备份目录与保留份数由 BACKUP_DIR / BACKUP_KEEP 控制
node scripts/backup-sqlite.js <sqlite-path>

# 容器内备份
docker compose -f compose.production.yml exec -T energy-ops-agent \
  node scripts/backup-sqlite.js /app/data/energy-ops.sqlite
```

恢复时停止应用，将选定的备份文件复制为 `ENERGY_DB_PATH` 指向的数据库文件，再启动应用并访问 `/api/ready` 与 `/api/audit/verify`。备份文件包含本地账号凭据哈希、知识库、提案与审计链，应按内部数据管理要求限制访问。

## 测试与验收

| 项目 | 命令 | 当前结果 |
| --- | --- | --- |
| 后端自动化 | `npm test` | 44/44 通过 |
| 前端构建 | `npm run build` | 通过 |
| 本地端到端冒烟 | `npm run smoke` | `ok=true`、审计链有效、request ID 贯穿 |
| 演示模式浏览器 E2E | `python tests/ui_e2e.py --base-url ...` | 全部检查通过，`failures=[]` |
| 本地账号浏览器 E2E | `python tests/ui_local_auth_e2e.py --base-url ...` | 13 项检查通过，含 CSRF 拒绝/放行与登出撤销 |
| Compose 配置 | `docker compose -f compose.production.yml config`、`docker compose -f compose.client.yml config` | 语法有效，client 缺上游变量会拒绝渲染 |

`npm run llm-smoke` 需要进程环境提供真实 `LLM_API_KEY`，用于验证目标模型只读 tool-calling 连通性；自动化测试中的模型相关用例使用本地 fake OpenAI-compatible 服务，不代表真实模型准确率或生产 SLA。

## 目录结构

```text
energy-ops-agent/
  server/                 主服务、认证、工具注册、Agent、上游客户端、mock 上游
  src/                    前端工作台（React + Vite）
  scripts/                冒烟、LLM 冒烟、知识导入、凭据管理、备份、健康探针
  tests/                  Node 自动化测试与浏览器 E2E
  docs/                   上游 API 契约、生产部署、公开素材核验
  compose.production.yml  隔离 mock 验收部署
  compose.client.yml      甲方四类 API 接入部署
  Dockerfile              多阶段构建，运行时非 root 用户
  .env.example            环境变量样例（不含真实密钥）
```

## 已知限制

- 甲方测试接口已收回，当前仓库内可运行的上游只有本地 mock；`client` 模式的代码路径已实现并有自动化契约测试，但尚未与甲方真实接口联调。
- 不连接真实设备，不具备物理控制能力；控制提案批准后只进入隔离模拟网关。
- 应用内原创 SOP 仅用于演示受控引用流程，不是国家标准、厂商手册或客户规程原文；正式使用需导入甲方授权材料。
- SQLite 适合单实例受控部署；多实例高可用需要迁移到共享数据库并重新验证事务、审计链和会话存储。
- 本地账号模式不包含自助找回密码、多因素认证和账号锁定策略；企业环境建议通过 `AUTH_MODE=proxy` 接入现有身份体系。
- 真实 LLM 的回答质量、延迟和可用性取决于所配置的服务；生产环境应结合监控与降级策略评估。

## 延伸文档

- [`docs/上游API接口契约.md`](docs/上游API接口契约.md)：四类上游 API 的请求/响应契约、错误码、幂等与版本条件
- [`docs/生产部署.md`](docs/生产部署.md)：部署拓扑、环境变量、认证、持久化、备份恢复、升级回滚与上线检查
- [`docs/公开素材与核验.md`](docs/公开素材与核验.md)：公开字段、标准题录与演示数据的来源说明
