# Tina ADE — 系统工程架构设计

本文档记录 **Tina ADE** 的当前实装架构、数据模型、并发一致性保证、核心控制面机制、安全边界以及多引擎与外部消息管道设计。

---

## 1. 五层解耦架构

Tina 将桌面展现、本地传输、确定性控制面编排、三层持久化存储与多 CLI 引擎执行严格划分为五个解耦层次。

```mermaid
flowchart TB
  subgraph L1["Layer 1: 桌面表现层 (apps/desktop)"]
    UI["Electron Renderer (React 19 + Tailwind CSS v4 + Base UI + Streamdown/Shiki + @pierre/diffs)"]
    PRELOAD["Context-Isolated Preload Bridge (无感透传本地 Token 与原生能力)"]
    MAIN["Electron Main Process (Daemon 管理 / 系统通知 / 文件选择)"]
    UI <--> PRELOAD <--> MAIN
  end

  subgraph L2["Layer 2: 传输适配层"]
    UDS["Unix Domain Socket (~/.tina/run/daemon.sock, NDJSON JSON-RPC 2.0)"]
    HTTP["鉴权 HTTP/SSE/WS Server (127.0.0.1:17420, 严格 Origin + Bearer Token)"]
    WEBHOOK["Webhook Ingress (POST /ingress/webhook/:channelId)"]
  end

  subgraph L3["Layer 3: Daemon 控制面 (apps/daemon)"]
    ROUTER["确定性 (bot_id, item_id) 会话路由与异步派发调度"]
    QUEUE["FIFO 消息队列 + 全引擎通用原子中止插队"]
    HARDOPS["零 Token 确定性硬操作 (Stop / 模型切换 / 决策拍板 / Item CRUD)"]
    BREAKER["跨 Bot 转交全局安全护栏与熔断器"]
    GATEWAY["消息代理网关 (零 Token 预过滤 + 5s 防抖合并 + 后台分拣)"]
    CRON["内置 5 段时区 Cron 调度器"]
    PREVIEW["安全只读预览服务 (Worktree/Commit Diff + realpath 白名单文件读取)"]
  end

  subgraph L4["Layer 4: 三层存储层"]
    SQLITE["SQLite (WAL + Drizzle ORM) — 13 张关系表"]
    JSONL["Append-Only JSONL — 轮次、步骤时间线、中断快照、回退与分叉血缘"]
    MD["三层 Markdown 记忆 — Global / Bot / Project"]
  end

  subgraph L5["Layer 5: Harness 执行层"]
    DISC["本机 CLI 自动探测与模型/思考深度目录"]
    AGY["agy Adapter (ACP 优先 + stream-json 降级)"]
    DSH["dsh Adapter"]
    CODEX["codex Adapter"]
    CLAUDE["claude Adapter"]
    HANDOFF["跨引擎无损交接上下文构建器"]
  end

  MAIN <--> UDS
  UI -.-> HTTP
  UDS <--> ROUTER
  HTTP <--> ROUTER
  WEBHOOK --> GATEWAY
  ROUTER <--> QUEUE
  ROUTER <--> HARDOPS
  ROUTER <--> BREAKER
  GATEWAY --> ROUTER
  CRON --> ROUTER
  ROUTER <--> SQLITE
  ROUTER <--> JSONL
  ROUTER <--> MD
  PREVIEW <--> JSONL
  ROUTER <--> DISC
  DISC --> AGY & DSH & CODEX & CLAUDE
  ROUTER <--> HANDOFF
```

### 各层职责边界

1. **桌面表现层（`apps/desktop`）**：遵循微波炉原则，不持有业务真值，仅渲染 Daemon 下发的状态快照与实时事件流。包含默认 Warm Paper 亮色与 Graphite 暗色双主题、极简三栏主画布、按需呼出的多标签通用预览分栏、顶部居中 Toast、5 页签设置弹窗（外观 / Tina 总管 / 模型与引擎 / 消息代理 / 定时任务）与 macOS IME 合成期回车防护。
2. **传输适配层**：提供 Unix Domain Socket 与本地回环 HTTP/SSE/WebSocket 双通道，默认 HTTP 监听 `127.0.0.1:17420`，统一承载 JSON-RPC 2.0 请求、实时事件推送与本地 Webhook 入站。
3. **Daemon 控制面（`apps/daemon`）**：无头 Node.js / TypeScript 守护进程，负责所有状态机流转、`(bot_id, item_id)` 唯一会话路由、`item_events` 记录、异步派发与完工回调、FIFO 排队与立即插队、Git Worktree 隔离、Cron 调度、消息代理网关与安全鉴权。
4. **三层存储层**：
   - **SQLite（WAL）**：保存强一致性关系状态与原子不变量；
   - **Append-Only JSONL**：记录高频轮次内容、交替思考/工具调用步骤、中断快照、回退与分叉标记；
   - **纯文本 Markdown 记忆**：人类可读、可直接编辑、对 Git 友好的三层长期记忆。
5. **Harness 执行层**：自动探测本机 CLI 引擎与可用模型，将不同引擎的原生协议归一化为标准 `HarnessStreamEvent`，并支持同引擎会话续接与跨引擎无损交接。

---

## 2. SQLite（WAL + Drizzle ORM）13 表数据模型与一致性保证

全部关系表定义于 [`packages/core/src/db/schema.ts`](../packages/core/src/db/schema.ts)。连接初始化时自动应用以下 Pragmas：

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
```

### 2.1 核心 13 张表总览

| # | 表名 | 职责 | 关键约束与索引 |
| :-: | :--- | :--- | :--- |
| 1 | `projects` | 注册的本地 Git 项目及上下文路径 | `UNIQUE(root_path)` |
| 2 | `bots` | 内置总管（`bot_tina`）与专家 Bot 配置（人设、默认引擎/模型/思考深度） | `UNIQUE(slug)`，`bot_tina` 身份字段受保护不可篡改或删除 |
| 3 | `items` | 右栏待办任务实体（状态：`needs_you` / `failed` / `in_progress` / `waiting` / `done` / `cancelled`） | 乐观锁 `version` 字段；按 `status`、`project_id`、`owner_bot_id` 建索引 |
| 4 | `item_events` | 待办纯事件记录流与批示板时间线（9 类事件） | 关联 `item_id`、`author_bot_id`、`linked_session_id`；按 `(item_id, created_at)` 建索引 |
| 5 | `sessions` | 绑定 Bot、Item 及可选 Git Worktree 的隔离会话 | 部分唯一索引 `UNIQUE(bot_id, item_id)`（`kind = 'item_primary' AND item_id IS NOT NULL`） |
| 6 | `workers` | 对应会话的引擎子进程执行记录（PID、Worktree、耗时、退出码） | 按 `session_id`、`status` 建索引 |
| 7 | `approvals` | 归属于指定 Item 的 `Needs you` 决策卡（支持单选 `single` / 多选 `multi`） | `item_id NOT NULL`、`options_json`、`selected_option_ids_json`；按 `(item_id, status)` 建索引 |
| 8 | `bot_hops` | 跨 Bot 转交调用链与 Token 预算审计表 | `item_id NOT NULL`、记录 `hop_depth`、`cumulative_tokens` 与触发熔断时的 `approval_id` |
| 9 | `channels` | 外部消息代理渠道（`webhook`、`feishu_ws`） | 存储脱敏前配置与防抖时长 `debounce_ms`（默认 `5000`） |
| 10 | `filter_rules` | 零 Token 确定性预过滤规则（`drop` / `allow` / `route_bot` / `create_item`） | 按 `(channel_id, priority)` 排序执行，支持绑定 `target_bot_id` |
| 11 | `cron_jobs` | 内置 5 段时区定时任务及运行遥测（`last_run_at`、`next_run_at`、`last_status`、`last_error`） | 按 `enabled` 建索引，执行会话独立隔离不污染日常侧栏 |
| 12 | `usage_ledger` | 按会话、Worker、Bot、Item 与模型维度的 Token 及成本账本 | 按 `session_id`、`item_id`、`created_at` 建索引 |
| 13 | `settings` | 全局键值对配置（如全机器人统一的跨角色安全上限 `guardrails`） | `key` 主键 |

### 2.2 一致性不变量

- **Item 乐观锁**：更新待办时校验 `expectedVersion`，通过 `UPDATE items SET ..., version = version + 1 WHERE id = ? AND version = ?` 防止并发覆盖；版本冲突或决策已被其他窗口处理时返回 `JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT (-32002)`，前端优雅提示并自动刷新最新状态。
- **无竞态 `(bot_id, item_id)` 唯一会话**：基于 SQLite 部分唯一索引 `sessions_primary_bot_item_uniq` 配合 `INSERT ... ON CONFLICT DO NOTHING` + `SELECT`，保证并发派发同一 `(bot_id, item_id)` 必然收敛到同一个 `item_primary` 会话，同时仍允许显式分叉的 `item_fork` 会话。
- **会话永不自动归档**：无论任务结单、切换会话或长期运行，系统**永不自动归档任何会话**，用户与子 Bot 的历史对话随时可查看与继续交互。

---

## 3. 核心协同机制：Item 事件流、异步派发与方式 A 防复读

### 3.1 Item 纯 `item_events` 事件流与批示板

右栏待办不再充当冗余的聊天窗口副本，而是沉淀任务生命周期的**纯 `item_events` 事件流与批示板**。系统定义 9 类结构化事件：

| 事件类型（`ItemEventKind`） | 触发来源与展示形式 |
| :--- | :--- |
| `created` | 轻量系统行：待办创建 |
| `dispatched` | 左侧卡片：Tina 向子 Bot 派发任务，附带指向目标子 Bot 工作会话的跳转胶囊 |
| `progress` | 左侧卡片：子 Bot 或 Tina 的阶段性进展汇报 |
| `deliverable` | 左侧高亮交付物卡片（带强调色左边框）：子 Bot 完工自动回写的交付成果，附带工作会话跳转胶囊 |
| `owner_comment` | 右侧气泡：用户通过 `items.comment` 提交的批示/留言（支持拖拽与粘贴附件） |
| `tina_reply` | 左侧卡片：Tina 静默唤醒处理批示/决策/完工回调后的响应与总结 |
| `approval_created` | 轻量系统行：发起 `Needs you` 决策卡 |
| `approval_resolved` | 轻量系统行（带完成图标）：用户拍板记录 |
| `status_changed` | 轻量系统行：状态流转记录（如进入等待、异常失败、恢复进行中或已完成） |

- **一键跳转子 Bot 工作会话**：带有 `linkedSessionId` 的事件卡片自动按目标会话归属 Bot 渲染跳转胶囊，点击后在左侧侧栏展开对应 Bot 并将中栏切换至该工作会话。
- **静默唤醒推进**：
  - 用户在待办底部留言调用 `items.comment`：立即写入 `owner_comment` 并广播 `item.event_created`，随后在后台静默唤醒 Tina 结合完整事件流处理（支持对 `done` 态待办追加返工指令）；
  - 用户在待办内拍板 `Needs you` 卡片调用 `approvals.resolve`（支持单选与多选）：原子落盘决策、恢复待办状态并静默唤醒 Tina 继续推进。

### 3.2 异步派发、完工回调与终态防重

- **默认非阻塞异步派发**：`sessions.dispatch` 与 `bots.hop` 在创建/解析目标子 Bot 的 `(bot_id, item_id)` 会话并写入 `dispatched` 事件后立即返回，子 Bot 在后台独立执行，不阻塞 Tina 主会话或其他任务。
- **完工自动回写与回调唤醒**：子 Bot 后台执行完毕后，控制面自动将结果写入待办的 `deliverable` 事件（携带 `linkedSessionId`），并自动回调唤醒 Tina 进行汇总、验收或推进下一步。
- **防重复与防幽灵事件**：
  - 同一目标会话已有活跃派发或完全重复的派发事件时自动去重；
  - 当待办已进入 `done` 等终态后，拒绝再写入迟到或误触发的幽灵 `dispatched` 事件。

### 3.3 方式 A 防复读分工与内置 Tina 建单门槛

- **建单门槛约束**：内置 Tina 总管系统提示词明确区分「即时对话」与「建单追踪」——纯问答、方案探讨或随手一步即可完成的小活在主会话直接完成并回答，不建 Item；仅当需要派发专家 Bot、执行多步长周期工作流、等待外部输入/`Needs you` 决策或用户明确要求立项跟踪时才创建 Item。
- **主会话与右栏彻底解耦**：主会话不再对当前选中的右栏待办进行盲目消息同步，中栏保持简洁对话汇报，右栏专注事件记录与批示决策，避免相同内容在两栏反复复读。

---

## 4. 生成中 FIFO 排队、立即插队与步骤时间线

### 4.1 生成中 FIFO 排队与全引擎通用立即插队

- **默认 FIFO 排队**：当会话处于 `streaming` 状态时，前端输入框保持可用，发送消息走 `sessions.send`（`deliveryMode: 'queue'`）自动进入该会话的 FIFO 内存队列，并在输入框上方以无边框轻量化卡片展示；当前轮次自然结束后自动按顺序出队执行。
- **一键立即插队（`sessions.queueInterruptNow`）**：
  1. 触发全引擎通用的原子中止：取消当前 `AbortController` 并终止底层子进程组（`SIGTERM` → 宽限期 → `SIGKILL`）；
  2. **完整保留半截成果**：将已流出的部分回复文本、思考过程与工具调用（未完成工具显式标记为 `interrupted`）落盘至会话 JSONL，UI 展示 `已中断` 徽标；
  3. 从队列中原子摘除目标消息，**复用同一会话与已有上下文**立即发起新轮次；
  4. `HarnessAdapter` 接口同步预留 `supportsMidTurnSteer?: boolean` 与 `steer?()` 钩子，以便未来原生支持轮中引导的引擎无缝接入。

### 4.2 过程折叠与交替步骤时间线

- **结构化步骤落盘**：Daemon 在流式执行期间实时维护按真实时间顺序交替的 `TurnStep[]`（`thinking` ↔ `tools`），持久化到 JSONL 的 `turn_assistant` 记录中，同时兼容老版本日志自动合成回退步骤。
- **唯一外层 1 行折叠 + 粘性展开记忆**：前端 `TurnActivityStream` 将任意数量的思考与工具调用统一收敛到外层唯一 1 行摘要栏；点开后按真实先后顺序展示每一步思考内容与工具入参/出参详情，实时流式与落盘态共享基于 `sessionId:turnId:timeline` / `stepId` 的粘性展开状态，切换瞬间不闪烁、不意外折叠。

---

## 5. Append-Only JSONL 与三层 Markdown 记忆

### 5.1 Append-Only JSONL（非破坏式回退与分叉）

每个会话独享一个追加写日志文件 `~/.tina/transcripts/<session_id>.jsonl`（[`packages/core/src/transcript/jsonl.ts`](../packages/core/src/transcript/jsonl.ts)），记录类型涵盖 `session_header`、`turn_user`、`turn_assistant`、`tool_call`、`tool_result`、`model_switch`、`handoff`、`rewind_marker`、`fork_marker`、`approval_card` 与 `system_note`。

- **非破坏式回退（`sessions.rewind`）**：仅追加一条 `rewind_marker`，绝不截断历史字节；读取时由 `reconstructActiveTurns()` 顺序回放重建有效对话历史。
- **零污染分叉（`sessions.fork`）**：在父日志写入 `fork_marker`，创建 `item_fork` 子会话并拷贝截至目标轮次的活跃上下文，支持独立探索。

### 5.2 三层 Markdown 记忆

| 层级 | 路径 | 用途 |
| :--- | :--- | :--- |
| **Global** | `~/.tina/memory/global/MEMORY.md` | 跨项目个人偏好、代码规范与全局红线 |
| **Bot** | `~/.tina/memory/bots/<slug>/SOUL.md`<br>`~/.tina/memory/bots/<slug>/MEMORY.md` | 机器人角色设定、职责边界与领域经验沉淀 |
| **Project** | `<projectRoot>/.tina/context.md`（回退 `~/.tina/memory/projects/<projectId>/context.md`） | 项目构建约定、架构上下文与仓库规范 |

每轮启动前自动组装 `MemoryInjectionBundle` 注入提示词；支持消息悬停一键「记住」零 Token 写入长期记忆，以及任务结单时的确定性去重蒸馏回写。

---

## 6. 跨 Bot 全局护栏与熔断器

在 **设置 → Tina 总管** 中提供全机器人统一的协作安全上限（持久化于 `settings` 表），包含：
- **机器人间最大转交次数**（默认 `6`）；
- **单次任务 Token 预算上限**（默认 `120,000`）。

任意跨 Bot 转交（`bots.hop`）必须携带有效 `item_id`。一旦跳数或累计 Token 触碰阈值，控制面在拉起目标 Worker 前立即熔断：将 `bot_hops` 标记为 `tripped`，自动在该待办下创建 `circuit_breaker` 决策卡，将待办置为 `needs_you` 并广播 `bot_hop.tripped`（触发系统原生通知），交由用户决定继续追加预算、转回 Tina 或终止转交。

---

## 7. 本地安全架构

Tina 作为拥有本地代码读取与 CLI 调度能力的桌面控制面，实施纵深本地安全边界：

1. **严格 Origin 校验（禁用 `CORS: *`）**：
   - `HttpTransport`（[`apps/daemon/src/transport/http-server.ts`](../apps/daemon/src/transport/http-server.ts)）永不输出 `Access-Control-Allow-Origin: *`；
   - 仅允许无 `Origin`（本地 CLI / Electron 主进程）、回环地址（`http(s)://127.0.0.1:*` / `localhost:*` / `[::1]:*`）及 Electron 本地 `file://` / `null` 来源；任何第三方网站跨域探测均返回 `403 Forbidden`。
2. **32 字节随机本地认证 Token 与 `0600` 权限落盘**：
   - Daemon 启动时生成 32 字节随机 hex Token，原子写入 `~/.tina/run/daemon.json` 并强制设置 POSIX `0600` 权限（目录 `0700`）；
   - `/rpc`、`/events`（SSE）与 `/ws`（WebSocket）均通过常量时间比较（`crypto.timingSafeEqual`）强校验 Token，无 Token 或错误 Token 一律返回 `401`；
   - `/health` 仅返回 `{ ok, service, version, instanceId, startedAt }` 最小存活信息，绝不暴露 Token；
   - Electron 主进程读取 `daemon.json` 并通过 `preload` 无感透传给渲染层，用户无需手动管理凭据。
3. **`preview.readFile` `realpath` 白名单与敏感路径隔离**：
   - 所有目标路径与基准目录统一先经 `resolveRealPathSafe()` 解析真实路径后再执行边界判定，彻底消除 macOS `/tmp` ↔ `/private/tmp`、`/var` ↔ `/private/var` 软链导致的误报拦截；
   - 相对路径严格限定在当前会话的 Worktree / 项目根目录内；绝对路径（如 Markdown 中的 `file://` 交付物链接）交由服务端统一白名单策略校验（覆盖已注册项目目录、活跃 Worktree 与受管 `worktreesDir`、会话/Worker 仓库目录、Daemon 工作区根、附件目录及显式会话/待办附件），支持跨项目与主仓 ↔ Worktree 合法预览；
   - 强制黑名单（`forbiddenRoots` + `forbiddenDirectDirs`）100% 拦截 `/etc`、`/private/etc`、`/proc`、`/sys`、`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/.tina` 敏感数据目录（`state/tina.db`、`run/daemon.json`、`transcripts`、`memory` 及直属文件）以及任何指向白名单外的 symlink 逃逸。
4. **渠道密钥脱敏与防覆盖**：
   - `channels.list` / `get` / `create` / `update` 返回前统一剥离明文 `secret` / `appSecret`，仅返回 `hasSecret` / `hasAppSecret` 布尔标记；
   - 编辑渠道时不填密钥字段将自动保留 SQLite 中原已保存的密钥，防止局部编辑意外清空凭据。
5. **优雅停机（Graceful Shutdown）**：收到退出信号后按「停 Cron 与入站渠道 → 原子中止全部活跃运行与子进程树 → 强制关闭 HTTP/WS/SSE 与 Unix Socket → 清理 `daemon.json` 并关闭 SQLite」顺序在有界超时内干净退出。

---

## 8. 通用预览分栏与统一链接路由

- **按需呼出、与会话解耦**：预览分栏支持多标签页（切换左侧会话时不强行关闭预览），按 `Esc` 遵循 `确认弹窗 > 命令面板 > 机器人编辑 > 设置弹窗 > 预览分栏` 的优先级逐层关闭。
- **三类原生渲染器**：
  1. `diff`：基于 `@pierre/diffs` 的单栏/双栏 Diff 视图，`preview.readDiff` 同时合并已跟踪修改（`git diff HEAD`）与未跟踪新文件，并支持精确单次 `commitSha` 查看；
  2. `file`：Shiki 亮/暗语法高亮代码视图、Markdown 视图、图片视图，以及 **HTML 安全沙箱 `iframe` 网页预览（`sandbox="allow-scripts allow-forms"`）↔ 源码视图切换 + 系统浏览器打开**；
  3. `url`：嵌入式网页预览与外部浏览器打开入口。
- **统一链接路由**：正文（中栏对话与右栏待办事件流）中 `http(s)://` 外链直接走系统默认浏览器打开，本地 `file://` 链接进入预览分栏。

---

## 9. 通用消息代理管道与内置 Cron 调度

### 9.1 消息代理管道

```mermaid
flowchart LR
  IN1["官方飞书开放平台（国内版）WebSocket 长连接"] --> NORM["渠道适配器归一化"]
  IN2["本地 HTTP Webhook (POST /ingress/webhook/:channelId)"] --> NORM
  NORM --> FILTER["阶段 1：零 Token 确定性预过滤 (filter_rules + 黑白名单 + 去重)"]
  FILTER -- drop / dedupe --> DROP["拦截丢弃 / 去重忽略"]
  FILTER -- allow / route_bot / create_item --> DEBOUNCE["阶段 2：5 秒防抖合并 (按渠道+会话聚合连发消息)"]
  DEBOUNCE --> TRIAGE["阶段 3：后台静默分拣 (TriageRouter)"]
  TRIAGE --> ROUTE["忽略 / 更新已有待办 / 新建待办 / 路由至指定 Bot"]
```

- **本地 HTTP Webhook**：暴露 `POST http://127.0.0.1:17420/ingress/webhook/<channelId>`，支持可选 `Authorization: Bearer` 或 `X-Tina-Token` 密钥鉴权，启用后即显示「运行中 / 就绪」。
- **官方飞书开放平台（国内版）WebSocket 长连接**：基于官方 `appId` + `appSecret` 主动建立出站长连接，无需公网入口，不做双向卡片同步以保持状态权威完全留在本地 Tina。
- **确定性过滤规则**：支持 `drop`（拦截丢弃）、`allow`（直接放行）、`route_bot`（路由至指定机器人）与 `create_item`（自动建待办），配合 `@我` 强制放行与内置测试模拟器即时验证效果。

### 9.2 内置 5 段时区 Cron 调度

- 解析标准 5 段 Cron 表达式（`分 时 日 月 周`），通过 `Intl.DateTimeFormat` 按 IANA 时区精确计算与匹配触发时间，持久化 `lastRunAt`、`nextRunAt`、`lastStatus` 与 `lastError`。
- Cron 执行会话与用户日常对话严格隔离，不污染左侧侧栏；删除正在运行的 Cron 任务时会先安全中止关联执行；设置页签仅提供极简列表与启停/删除开关，由 Tina 统一创建和维护定时任务。

---

## 10. 四引擎探测、ACP 集成与跨引擎无损交接

### 10.1 本地引擎自动探测与协议适配

Daemon 启动时（及在设置中点击「重新扫描」）自动扫描 `PATH` 与常见安装位置，探测各 CLI 引擎版本、可用性与模型/思考深度清单：

| Harness ID | 目标 CLI | 协议集成与特性 |
| :--- | :--- | :--- |
| `agy` | `agy` CLI | **ACP（Agent Client Protocol）优先**，不支持时自动降级至 `stream-json`；支持原生会话恢复与模型/思考深度解析 |
| `dsh` | `dsh` CLI | 结构化流式事件解析与 Worktree 感知执行 |
| `codex` | OpenAI Codex CLI (`codex`) | 结构化 JSONL 事件流、工具执行追踪与沙箱/Worktree 参数适配 |
| `claude` | Claude Code CLI (`claude`) | 结构化 NDJSON 流式输出、工具调用解析与原生会话恢复 |

所有适配器实现 [`HarnessAdapter`](../packages/core/src/harness/adapter.ts)，统一输出 `HarnessStreamEvent`（`turn_started`、`text_delta`、`reasoning_delta`、`tool_call`、`tool_result`、`usage`、`turn_completed`、`error`、`aborted`）。

### 10.2 热切模型与跨引擎无损交接

- **同引擎热切**：在当前会话切换同引擎下的模型或思考深度时，直接更新会话路由并复用 `external_session_id`，零上下文损失。
- **跨引擎无损交接**：在同一会话从引擎 A 切换至引擎 B 时，保留原 Tina `session_id`、`worktree_path` 与 JSONL 日志，自动构建 `CrossEngineHandoffContext`（包含按 `rewind_marker` 重建的活跃对话轮次、当前 Git 分支与变更摘要、最新三层 Markdown 记忆），追加 `handoff` 记录并清除旧引擎外部会话 ID，无缝在引擎 B 上续跑。
