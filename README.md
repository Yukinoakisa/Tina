# Tina ADE

> **Bot 第一公民、按任务隔离的本地优先智能体开发环境（Bot-first, Item-isolated Agentic Development Environment）。**

Tina 是一款面向开发者的本地优先桌面端 ADE（Agentic Development Environment）：以内置总管机器人 **Tina** 为唯一协作枢纽，统筹多名具备独立人设与职责的专家机器人（Bot）。每个需要持续追踪或委派的任务（**Item**）按 `(bot_id, item_id)` 确定性隔离其工作会话、Git Worktree 与 JSONL 聊天记录，让过程、交付物、代码变更与人工拍板（`Needs you`）井然有序地沉淀在同一个极简工作台中。

---

## 核心设计理念

### 1. 微波炉原则（The Microwave Principle）
复杂的编排工程属于后台 Daemon，前台桌面画布永远保持安静克制：
- **极简三栏主画布**（左栏机器人与会话、中栏纯净对话、右栏待办事件流），所有后台能力（外观、Tina 总管与全局安全护栏、模型与引擎探测、消息代理、定时任务）收敛于左下角唯一 **设置（⌘,）** 的 5 个页签中。
- **按需呼出的通用预览分栏**：默认完全隐藏；仅当点击代码变更芯片、本地 `file://` 文件链接、反引号路径、附件或网页预览芯片时才平滑滑出，支持多标签切换与 `Esc` / `×` 关闭。

### 2. 核心范式与领域模型
- **Bot 第一公民 + `(bot_id, item_id)` 唯一隔离会话**：每个 Bot 拥有独立的人设（`SOUL.md`）、长期记忆（`MEMORY.md`）与主会话，且对同一 `(bot_id, item_id)` 确定性复用唯一 `item_primary` 工作会话。**任何会话永不自动归档**，全部历史对话始终可查阅与续接（归档态仅保留给历史/显式操作）。
- **Item 纯 `item_events` 事件记录流与批示板**：
  - 右栏待办按 `需要你` → `异常失败` → `进行中` → `等待中` → `已完成`（默认折叠）分组呈现；
  - 点开任意待办即在原位展开按时间排序的 **`item_events` 事件流**，原生支持 9 类事件：`created`、`dispatched`、`progress`、`deliverable`、`owner_comment`、`tina_reply`、`approval_created`、`approval_resolved`、`status_changed`；
  - 带有 `linkedSessionId` 的事件卡片自动渲染一键跳转胶囊（`查看/前往 <Bot名> 工作会话`），直达对应子 Bot 的真实执行上下文；
  - 在待办底部留言调用 `items.comment` 立即落盘 `owner_comment` 并静默唤醒 Tina 推进（即使待办处于 `done` 状态也可继续追评返工）；
  - 待办内嵌 `Needs you` 决策卡支持**单选与多选**，用户拍板（`approvals.resolve`）后自动写回决策事件并静默唤醒 Tina 继续推进。
- **异步派发与完工回调**：
  - `sessions.dispatch` 与跨 Bot 转交 `bots.hop` 默认非阻塞异步返回，子 Bot 在后台独立执行，完工后自动向待办写入 `deliverable` 事件并回调唤醒 Tina 验收汇总；
  - 控制面内置幂等与终态防护，杜绝重复派发以及待办标记 `done` 后出现幽灵 `dispatched` 事件。
- **方式 A 防复读分工 + 内置 Tina 建单门槛**：
  - **严格建单门槛**：纯问答、概念讨论或随手一步能完成的小活，Tina 在主会话直接回复，**绝不滥建 Item**；仅在需要派发子 Bot、多步长周期验收、外部等待/`Needs you` 决策或用户明确立项时才创建 Item；
  - **主会话与右栏解耦**：中栏主会话与右栏待办不再盲目同步互刷，主会话专注简短确认与汇报，长周期进展与交付物沉淀在待办事件流中，彻底避免复读。

---

## 核心特性一览

### 桌面端交互与渲染体验（`apps/desktop`）
- **Warm Paper 亮色 + Graphite 暗色双主题**：默认柔和护眼的 Warm Paper 浅色主题，支持随时切换 Graphite 深色主题与 Slate Blue / Terracotta 强调色；全中文极简桌面交互与顶部居中 Toast（绝不遮挡任何栏底部输入框与发送按钮）。
- **生成中 FIFO 排队 + 一键立即插队**：
  - 模型生成期间输入框永不禁用，按 `Enter` 自动进入 FIFO 待发队列并展示轻量化排队卡片；
  - 点击 **立即插队** 触发全引擎通用原子中止：安全终止当前进程组 → 保留半截已生成内容与工具状态落盘 JSONL（标为 `已中断`）→ 复用当前会话无缝续接新消息；底层 `HarnessAdapter` 同步预留 `supportsMidTurnSteer` / `steer()` 接口。
- **统一单行过程折叠与交替步骤时间线**：
  - 无论单轮包含多少次思考与工具调用，外层始终合并收起为**唯一 1 行摘要栏**；
  - 点开后内层按真实时间顺序展开交替步骤时间线（思考 ↔ 工具调用），支持粘性展开记忆，实时流式与落盘回放无缝衔接。
- **商业级 Markdown、代码高亮与统一链接路由**：
  - 基于 `streamdown` + `shiki` 双主题代码块高亮，支持横向滚动的 GFM 表格（内置一键复制为 Markdown / CSV）；
  - 外链 `http(s)://` 直接调用系统默认浏览器打开；
  - 本地 `file://` 链接自动解码 UTF-8/中文路径并进入通用预览分栏——HTML 文件默认安全沙箱 `网页预览`，支持一键切换 `源码` 或 `在默认浏览器打开`；
  - 完整适配 macOS 中文输入法（IME）合成期回车防护，杜绝选字回车误发送；960px 四栏窄窗下预览芯片与表格均严格防裁切。
- **通用预览分栏（`@pierre/diffs`）**：
  - 支持 Git 工作区 Diff / 单次提交 Diff（单栏/双栏切换，同时涵盖已跟踪修改与未跟踪新文件）、本地源码/Markdown/HTML/图片预览及网页预览，与会话切换解耦。
- **系统级原生通知**：出现新的 `Needs you` 决策卡或跨 Bot 熔断时弹出系统原生通知，点击直达对应待办详情。

### 多引擎调度、定时任务与消息代理（`apps/daemon`）
- **四引擎自动探测与无损跨引擎交接**：
  - 自动探测本机已安装的 CLI 引擎与可用模型，支持 **`agy`（ACP 协议优先 + `stream-json` 降级）**、**`dsh`**、**`codex`**、**`claude`**（内置测试用 `mock` 引擎在日常 UI 中默认隐藏）；
  - 同一会话内支持同引擎热切模型/思考深度，以及跨引擎无损交接（自动携带 JSONL 活跃轮次、Git 工作区状态与三层 Markdown 记忆）。
- **Real Git Worktree 隔离**：按 `tina/<itemId>-<slug>` 自动创建隔离工作树，清理时默认保留未合并分支并自动同步清理会话/Worker 引用。
- **三层可编辑 Markdown 记忆**：全局 `MEMORY.md`、Bot 级 `SOUL.md` / `MEMORY.md`、项目级 `.tina/context.md`，自动注入上下文并支持零成本一键记录偏好/规范与结单蒸馏。
- **内置 5 段时区 Cron 调度**：支持标准 5 段 Cron 表达式与 IANA 时区（如 `Asia/Shanghai`、`UTC`），设置页签以极简列表展示上次运行、下次运行时间、失败原因及启停/删除控制（由 Tina 统一创建与维护）。
- **通用消息代理管道（Webhook + 飞书长连接）**：
  - **本地 HTTP Webhook**：`POST http://127.0.0.1:17420/ingress/webhook/<channelId>`，支持可选 `Authorization: Bearer` / `X-Tina-Token` 密钥鉴权；
  - **官方飞书开放平台（国内版）WebSocket 长连接（`feishu_ws`）**：仅需官方 `appId` 与 `appSecret`，出站长连接无需公网 IP；
  - **三段式低噪管道**：零 Token 确定性预过滤（支持 `drop` / `allow` / `route_bot` / `create_item`、`@我` 强制放行、群聊黑白名单、关键字屏蔽与 `messageId` 去重）→ 默认 5 秒防抖合并 → 后台静默分拣（`忽略` / `更新待办` / `新建待办`），并内置设置页模拟器验证规则。

### 本地安全架构
- **严格 Origin 校验**：彻底禁用 `Access-Control-Allow-Origin: *`，仅放行回环来源（`127.0.0.1` / `localhost` / `[::1]`）、Electron 本地 `file://` / `null` 来源以及无 `Origin` 的本地进程调用，跨站请求直接返回 `403`。
- **32 字节随机本地认证 Token**：Daemon 每次启动自动生成 32 字节高熵随机 Token，以 `0600` 权限落盘至 `~/.tina/run/daemon.json`；`/rpc`、`/events`、`/ws` 全链路强制校验，`/health` 仅返回最小存活状态不暴露凭据，Electron `preload` 无感透传。
- **`preview.readFile` 安全沙箱**：统一使用 `realpath` 规范化路径（兼容 macOS `/tmp` ↔ `/private/tmp` 软链与跨已注册项目/Worktree 的合法 `file://` 绝对路径），同时 100% 拦截 `/etc`、`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.kube`、`~/.tina` 敏感目录（含 `daemon.json`、`tina.db`、transcripts、memory）以及任何指向白名单外的 symlink 逃逸。
- **渠道密钥脱敏与防覆盖**：所有渠道列表/读取接口均脱敏密钥（仅返回 `hasSecret` / `hasAppSecret`），局部更新渠道配置时留空不覆盖已保存密钥。

---

## 五层架构概览

```mermaid
flowchart TB
  L1["1. Desktop UI 层 — Electron + React 19 + Tailwind CSS v4 + Base UI"]
  L2["2. 传输适配层 — Unix Socket JSON-RPC 2.0 + 鉴权 HTTP/SSE/WS (127.0.0.1:17420) + Webhook Ingress"]
  L3["3. Daemon 控制面 — (bot_id, item_id) 路由 / 异步派发与回调 / 队列与插队 / Worktree / Cron / 消息代理 / 跨 Bot 熔断"]
  L4["4. 三层存储层 — SQLite WAL (13 张表) + Append-Only JSONL + 三层 Markdown 记忆"]
  L5["5. Harness 执行层 — 自动探测 CLI 适配器 (agy ACP/stream-json, dsh, codex, claude) + 跨引擎交接"]

  L1 <--> L2
  L2 <--> L3
  L3 <--> L4
  L3 <--> L5
```

完整的 13 表 SQLite Schema、乐观锁与唯一性约束、`item_events` 状态流转、异步派发回调机制、排队与立即插队实现、安全边界与消息管道设计，请参阅 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 仓库目录结构

```text
Tina/
├── package.json                 # Workspace 脚本与环境约束 (Node >= 22, pnpm >= 10)
├── pnpm-workspace.yaml          # Monorepo 包定义
├── scripts/dev.mjs              # 一键启动脚本 (Daemon + Desktop)
├── docs/
│   └── ARCHITECTURE.md          # 完整系统工程架构设计文档
├── packages/
│   └── core/                    # @tina/core — 领域模型、13 表 Drizzle SQLite Schema、
│                                # JSON-RPC/事件协议、HarnessAdapter、记忆与 JSONL 工具
└── apps/
    ├── daemon/                  # @tina/daemon — 无头 Node/TS 控制面守护进程
    │                            # (会话路由、异步派发、Worktree、Cron、消息代理、预览沙箱)
    └── desktop/                 # @tina/desktop — Electron + React 19 + Vite + Tailwind v4
                                 # + Base UI 极简三栏桌面端工作台与原生通知
```

---

## 快速开始

### 环境要求

- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10.0.0`（推荐使用 `pnpm@11`，亦可通过 `corepack pnpm` 自动匹配）

### 安装、构建与启动

```bash
# 1. 安装依赖
pnpm install

# 2. 编译全部工作区包 (@tina/core, @tina/daemon, @tina/desktop)
pnpm build

# 3. 开发模式一键启动 Daemon + Desktop
pnpm dev

# 或启动编译后的 Daemon + Electron 桌面应用
pnpm start
```

### 常用开发与验证命令

```bash
# 全仓类型检查
pnpm typecheck

# 运行全仓单元测试与集成测试
pnpm test

# 分别单独启动 Daemon 或 Desktop 开发服务
pnpm dev:daemon
pnpm dev:desktop
```

### 测试覆盖现状

全仓自动化测试当前覆盖 **43 个测试文件 / 152 条测试用例**，全部通过：

| 包 | 测试文件数 | 测试用例数 | 覆盖范围 |
| :--- | :---: | :---: | :--- |
| `@tina/core` | 1 | 9 | 13 表 SQLite Schema/DDL、JSONL 重放与步骤重建、记忆路径、Tina 提示词与交接协议 |
| `@tina/daemon` | 23 | 78 | 控制面路由、`item_events` 与异步派发回调、FIFO 排队与插队、四引擎适配器、Worktree/Diff、Cron、消息代理与安全加固 |
| `@tina/desktop` | 19 | 65 | 三栏与四栏响应布局、过程折叠时间线、Markdown/表格/`file://` 预览、多选决策卡、排队插队、IME 防护、断线重连与中文设置弹窗 |

---

## 开源协议

MIT © [Yukinoakisa](LICENSE)
