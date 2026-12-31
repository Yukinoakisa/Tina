# Tina ADE

> **Bot-first, item-isolated Agentic Development Environment.**

Tina is a local-first desktop Agentic Development Environment (ADE) built around a single coordinator Bot (**Tina**) orchestrating specialized coding and research Bots. Every task (**Item**) deterministically isolates its work per Bot in its own Git worktree and JSONL transcript, while results, decisions, and diffs flow cleanly back to one calm workspace.

---

## Design Philosophy — The Microwave Principle

Complex engineering belongs inside the daemon, not on the canvas. Tina keeps the foreground radically quiet and places all configuration (Cron schedules, Message Proxy channels, harness discovery, three-layer Markdown memory, usage ledgers, and circuit breakers) behind a single **Settings** entry.

### Core Capabilities (Phase 1 Complete)

- **Minimal Three-Pane Workbench (`apps/desktop`)**:
  - **Left Pane — Bots & Sessions**: Only Bots and their isolated sessions, with a quiet **Settings** entry anchored at the bottom. Background services like the Message Proxy never clutter the left sidebar.
  - **Center Pane — Pure Conversation + Bottom Composer**: Borderless conversation stream (`streamdown` + `shiki`) with a floating bottom composer (Harness, Model, and Thinking Depth pickers live inside the composer), plus a restrained **Rollover** action in Tina's Home header.
  - **Right Pane — Pure Items Board**: Grouped by `Needs you` → `In progress` → `Waiting` → `Done`. Clicking an Item opens its dedicated left/right bubble thread in place—including Item-scoped `Needs you` decision cards.
- **On-Demand Preview Split Pane (`@pierre/diffs`)**:
  - Hidden by default. Clicking an auto-attached structured Diff summary chip (`N files · +X -Y`), local file/Markdown/image link, or URL slides out a unified multi-tab preview pane.
  - `preview.readDiff` supports live worktree diffs (tracked edits + synthesized untracked new files) and exact single-commit diffs (`commitSha`).
- **Real Git Worktree Isolation**:
  - Creates isolated Git worktrees on `tina/<itemId>-<slug>` branches with collision resolution so parallel Workers never overwrite one another.
  - Safe cleanup removes worktree directories and prunes Git metadata while **preserving unmerged branches by default**.
- **Three-Layer Markdown Memory & Home Rollover**:
  - Automatically injects Global `MEMORY.md`, Bot `SOUL.md` & `MEMORY.md`, and Project `.tina/context.md` into specialist and worker prompts.
  - Closing an Item (`items.close` / marking `done`) archives child sessions (preserving JSONL history), safely cleans managed worktrees, and runs a zero-LLM deterministic memory distiller with date-prefixed deduplicated write-back.
  - Tina Home supports automatic (`maxTurns` / `maxTokens`) and manual (`sessions.rollover`) rollover, archiving the old Home session and carrying active Items into a fresh Home session.
- **Built-in Cron Scheduler (`apps/daemon/src/scheduler`)**:
  - Standard 5-field cron expressions (`min hour dom month dow`) with IANA timezone conversion (`Asia/Shanghai`, `UTC`, `America/Los_Angeles`, etc.), persisted run telemetry, and one-click manual **Test now** (`cronJobs.trigger`).
- **Generic Message Proxy Gateway (`apps/daemon/src/ingress`)**:
  - **Generic Local HTTP Webhook** (`POST /ingress/webhook/:channelId`) with optional `Authorization: Bearer` / `X-Tina-Token` secret verification.
  - **Official Feishu OpenAPI WebSocket Long Connection** (`feishu_ws`, outbound connection via official `appId` + `appSecret`, no public IP required, zero external card bidirectional sync).
  - **Stage 1 (Zero-Token Pre-filter + 5s Debounce Coalescer)**: Conversation blacklists/whitelists, keyword rules, `@me` force-allow, bounded `messageId` deduplication, and rapid burst coalescing.
  - **Stage 2 (Silent Background Triage)**: Routes into `IGNORE`, `UPDATE_ITEM`, or `NEW_ITEM` (writing directly into the right-pane Item thread) with a copyable plain-text reply draft and a built-in Settings simulator.
- **Native Desktop Notifications**:
  - Electron native OS notifications fire on new `Needs you` approvals and cross-Bot circuit breaker trips; clicking focuses the window and opens the exact Item thread.

---

## Five-Layer Architecture

```mermaid
flowchart TB
  L1["1. Desktop UI Layer — Electron + React 19 + Tailwind CSS v4 + Base UI"]
  L2["2. Transport Adapter Layer — Unix Socket JSON-RPC 2.0 + HTTP/SSE/WS + Webhook Ingress"]
  L3["3. Daemon Control Plane — Router, Worktree Manager, Cron Engine, Ingress Gateway, Circuit Breaker"]
  L4["4. Three-Tier Storage Layer — SQLite WAL (11 Tables) + Append-Only JSONL + 3-Layer Markdown Memory"]
  L5["5. Harness Execution Layer — Auto-Discovered CLI Adapters (agy, dsh, claude, codex) + Cross-Engine Handoff"]

  L1 <--> L2
  L2 <--> L3
  L3 <--> L4
  L3 <--> L5
```

For full engineering details—including the 11-table Drizzle schema, optimistic locking, append-only JSONL rewind/fork, three-layer memory injection, cross-bot circuit breaking, and generic inbound message pipelines—see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Monorepo Structure

```text
Tina/
├── package.json                 # Workspace root scripts & engine constraints (Node >= 22)
├── pnpm-workspace.yaml          # Workspace package definitions
├── scripts/dev.mjs              # One-command local launcher (Daemon + Desktop)
├── docs/
│   └── ARCHITECTURE.md          # Full system engineering design specification
├── packages/
│   └── core/                    # @tina/core — domain types, Drizzle SQLite schema,
│                                # JSON-RPC/SSE contracts, HarnessAdapter, memory & JSONL helpers
└── apps/
    ├── daemon/                  # @tina/daemon — headless Node/TS control-plane daemon
    │                            # (worktrees, cron engine, ingress gateway, RPC/SSE/WS)
    └── desktop/                 # @tina/desktop — Electron + React 19 + Vite + Tailwind v4
                                 # + Base UI desktop workbench & native notifications
```

---

## Quick Start

### Prerequisites

- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10.0.0`

### Install, Build & Run

```bash
# 1. Install dependencies
pnpm install

# 2. Build all packages (@tina/core, @tina/daemon, @tina/desktop)
pnpm build

# 3. Start Daemon + Desktop renderer together in development mode
pnpm dev

# Or launch the compiled Daemon + Electron desktop app
pnpm start
```

### Individual Commands

```bash
# Typecheck all packages
pnpm typecheck

# Run the full unit & integration test suite
pnpm test

# Run daemon or desktop dev servers independently
pnpm dev:daemon
pnpm dev:desktop
```

### Configuring Inbound Channels

1. Open **Settings → Message Proxy**.
2. **Generic Webhook**: Select *Generic Local HTTP Webhook*, set an optional secret, and POST JSON payloads (`{ "text": "...", "senderId": "...", "conversationId": "...", "mentionsBot": true }`) to `POST http://127.0.0.1:17420/ingress/webhook/<channelId>` with `Authorization: Bearer <secret>` (or `X-Tina-Token: <secret>`).
3. **Official Feishu OpenAPI WebSocket**: Select *Official Feishu OpenAPI WebSocket*, enter your official Feishu app `appId` and `appSecret`, and enable the channel. Tina establishes an outbound long connection to official Feishu OpenAPI servers without requiring a public IP.
4. Use the built-in **Simulate Inbound Message** panel in Settings to verify pre-filter rules, triage routing (`IGNORE` / `UPDATE_ITEM` / `NEW_ITEM`), and plain-text reply drafts immediately.

---

## License

MIT © [Yukinoakisa](LICENSE)
