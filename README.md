# Tina ADE

> **Bot-first, item-isolated Agentic Development Environment.**

Tina is a local-first desktop Agentic Development Environment (ADE) built around a single coordinator Bot (**Tina**) orchestrating specialized coding and research Bots. Every task (**Item**) deterministically isolates its work per Bot, while results, decisions, and diffs flow cleanly back to one calm workspace.

---

## Design Philosophy — The Microwave Principle

Complex engineering belongs inside the daemon, not on the canvas. Tina keeps the foreground radically quiet and places all configuration (message channels, cron schedules, harness discovery, three-layer memory, usage ledgers, and circuit breakers) behind a single **Settings** entry.

### Workspace Layout

- **Left Pane — Bots & Sessions**: Only Bots and their isolated sessions, with a quiet **Settings** entry anchored at the bottom.
- **Center Pane — Pure Conversation + Bottom Composer**: Clean, borderless conversation stream with a floating multi-line composer at the bottom (Harness, Model, and Thinking Depth pickers live inside the composer). `Needs you` approval cards never interrupt the main stream.
- **Right Pane — Pure Items Board**: Dedicated solely to Items (`Needs you` → `In progress` → `Waiting` → `Done`). Clicking any Item opens its dedicated left/right bubble thread in place—including its scoped `Needs you` decision cards. Messages sent in the main chat that belong to an Item sync automatically into that Item's thread.
- **On-Demand Preview Split Pane**: Hidden by default. Clicking a code diff, local file/Markdown/image, or URL in any session slides out a unified, resizable preview pane (`diff` via `@pierre/diffs`, `file` viewer, or `url` webview). Diffs bind strictly to the active session's Git worktree or turn commit—never mixed globally into the Items board.
- **Visual System**: Default **Warm Paper** light mode with one-click toggle to **Graphite** dark mode, plus restrained **Slate Blue** (default) and **Terracotta** accent palettes. Hierarchy relies on subtle tonal planes and whitespace rather than dense wireframe borders.

---

## Five-Layer Architecture

```mermaid
flowchart TB
  L1["1. Desktop UI Layer — Electron + React 19 + Tailwind CSS v4 + Base UI"]
  L2["2. Transport Adapter Layer — Unix Socket JSON-RPC 2.0 + HTTP/SSE/WS"]
  L3["3. Daemon Control Plane — Deterministic Router, Zero-Token Hard Ops, Circuit Breaker, Cron, Channel Gateway"]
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
├── tsconfig.base.json           # Shared strict TypeScript configuration
├── docs/
│   └── ARCHITECTURE.md          # Full system engineering design specification
├── packages/
│   └── core/                    # @tina/core — domain types, Drizzle SQLite schema,
│                                # JSON-RPC/SSE contracts, HarnessAdapter, memory & JSONL helpers
└── apps/
    ├── daemon/                  # @tina/daemon — headless Node/TS control-plane daemon
    │                            # (Unix Socket + HTTP/SSE transport & service container)
    └── desktop/                 # @tina/desktop — Electron + React 19 + Vite + Tailwind v4
                                 # + Base UI desktop client with Warm Paper / Graphite tokens
```

---

## Local Development

### Prerequisites

- **Node.js** `>= 22.0.0`
- **pnpm** `>= 10.0.0`

### Commands

```bash
# Install dependencies
pnpm install

# Run strict TypeScript typecheck across all packages
pnpm typecheck

# Run unit tests
pnpm test

# Build all packages
pnpm build

# Start headless daemon in watch mode
pnpm dev:daemon

# Start desktop renderer dev server
pnpm dev:desktop
```

---

## Roadmap

- **M1 — Foundation & Engineering Blueprint** *(current)*
  - Monorepo scaffold (`@tina/core`, `@tina/daemon`, `@tina/desktop`), 11-table Drizzle SQLite WAL schema, JSON-RPC 2.0 + SSE contracts, `HarnessAdapter` interfaces, Warm Paper / Graphite design tokens, and full architecture specification.
- **M2 — Local Control Plane & Harness Runtime**
  - SQLite WAL migration runner with optimistic locking, deterministic `(bot_id, item_id)` session router, append-only JSONL store with rewind/fork, three-layer Markdown memory injection/distillation, structured adapters for `agy`, `dsh`, `claude`, and `codex`, atomic zero-token cancellation, and cross-bot circuit breaker.
- **M3 — Full Desktop Experience & Preview Split Pane**
  - Live Electron IPC ↔ Daemon socket bridge, streaming Markdown (`streamdown` + `shiki`), in-place Item threads with `Needs you` resolution cards, on-demand Preview Split Pane (`@pierre/diffs` worktree/turn diff, file & URL preview), command palette (`⌘K`), and Settings workbench.
- **M4 — Inbound Channels, Automation & Relay**
  - Official Feishu OpenAPI WebSocket channel adapter, generic local Webhook ingress with hard-coded pre-filter + 5-second debounce coalescing + triage Bot, built-in Cron scheduler, and optional encrypted remote Relay for multi-machine access.

---

## License

MIT © [Yukinoakisa](LICENSE)
