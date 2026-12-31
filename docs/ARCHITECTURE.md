# Tina ADE — Engineering Architecture

This document defines the system architecture, data model, consistency guarantees, runtime protocols, and extension boundaries of **Tina ADE**.

---

## 1. Five-Layer Architecture

Tina strictly separates presentation, transport, deterministic control-plane orchestration, storage, and LLM CLI execution into five decoupled layers.

```mermaid
flowchart TB
  subgraph L1["Layer 1: Presentation (apps/desktop)"]
    UI["Electron Renderer (React 19 + Tailwind CSS v4 + Base UI)"]
    PRELOAD["Context-Isolated Preload Bridge"]
    MAIN["Electron Main Process"]
    UI <--> PRELOAD <--> MAIN
  end

  subgraph L2["Layer 2: Transport Adapter"]
    UDS["Unix Domain Socket (NDJSON JSON-RPC 2.0)"]
    HTTP["HTTP/SSE/WS Server (127.0.0.1:4210 / Future Relay)"]
  end

  subgraph L3["Layer 3: Daemon Control Plane (apps/daemon)"]
    ROUTER["Deterministic (bot_id, item_id) Session Router"]
    HARDOPS["Zero-Token Hard Ops (Stop, Model Switch, Approvals, Item CRUD)"]
    BREAKER["Cross-Bot Hop Circuit Breaker"]
    GATEWAY["Inbound Channel Gateway (Pre-Filter + 5s Debounce + Triage Bot)"]
    CRON["Built-in Cron Scheduler"]
    PREVIEW["Preview Resolver (Worktree Diff / Turn Diff / File)"]
  end

  subgraph L4["Layer 4: Three-Tier Storage"]
    SQLITE["SQLite (WAL + Drizzle ORM) — 11 Relational Tables"]
    JSONL["Append-Only JSONL — Turn Stream, Rewind & Fork Lineage"]
    MD["Three-Layer Markdown Memory — Global / Bot / Project"]
  end

  subgraph L5["Layer 5: Harness Execution Layer"]
    DISC["Local CLI Discovery & Model Catalog"]
    AGY["agy Adapter"]
    DSH["dsh Adapter"]
    CLAUDE["claude Adapter"]
    CODEX["codex Adapter"]
    HANDOFF["Cross-Engine Lossless Handoff Builder"]
  end

  MAIN <--> UDS
  UI -.-> HTTP
  UDS <--> ROUTER
  HTTP <--> ROUTER
  ROUTER <--> HARDOPS
  ROUTER <--> BREAKER
  GATEWAY --> ROUTER
  CRON --> ROUTER
  ROUTER <--> SQLITE
  ROUTER <--> JSONL
  ROUTER <--> MD
  PREVIEW <--> JSONL
  ROUTER <--> DISC
  DISC --> AGY & DSH & CLAUDE & CODEX
  ROUTER <--> HANDOFF
```

### Layer Responsibilities

1. **UI Layer (`apps/desktop`)**: Thin, reactive desktop workbench following the Microwave Principle. Holds zero business truth—renders snapshots and live event deltas from the daemon.
2. **Transport Adapter Layer**: Dual-channel RPC + event stream. Local desktop traffic defaults to a Unix Domain Socket (`~/.tina/run/daemon.sock`) for minimal latency, while HTTP JSON-RPC + SSE/WebSocket (`127.0.0.1:4210`) provides identical semantics for external tooling and seamless Phase 2 migration to an encrypted remote Relay.
3. **Daemon Control Plane (`apps/daemon`)**: Headless Node.js/TypeScript process owning all state transitions, session routing, zero-token deterministic commands, cross-bot safety boundaries, cron triggers, and inbound channel pipelines.
4. **Three-Tier Storage Layer**: Splits data by access pattern:
   - **SQLite (WAL)** for strongly structured relational state and atomic invariants.
   - **Append-only JSONL** for high-frequency turn streams, tool logs, and non-destructive rewind/fork history.
   - **Plain Markdown files** for human-readable, Git-friendly, editable long-term memory.
5. **Harness Execution Layer**: Auto-discovers locally installed coding CLIs, adapts their structured streaming protocols into `HarnessStreamEvent`, and bridges heterogeneous engines via lossless handoff contexts.

---

## 2. SQLite (WAL + Drizzle ORM) 11-Table Schema & Consistency

All relational state is defined in [`packages/core/src/db/schema.ts`](../packages/core/src/db/schema.ts) using `drizzle-orm/sqlite-core`. Every connection initializes with:

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
```

### 2.1 Core Tables Overview

| # | Table | Purpose | Key Invariants |
| :-: | :--- | :--- | :--- |
| 1 | `projects` | Registered local Git repositories & project metadata | `UNIQUE(root_path)` |
| 2 | `bots` | Coordinator (`tina`), specialist, and triage Bot definitions | `UNIQUE(slug)`, per-bot `max_hops` & `token_budget` |
| 3 | `items` | Task/requirement units displayed in the right-hand Items board | Optimistic lock `version` integer; indexed by `status`, `project_id`, `owner_bot_id` |
| 4 | `sessions` | Isolated conversation contexts bound to Bots, Items, and optional Git worktrees | Partial unique index `UNIQUE(bot_id, item_id)` where `kind = 'item_primary' AND item_id IS NOT NULL` |
| 5 | `workers` | Active or historical harness subprocess executions tied to a session | Tracks `pid`, `harness_id`, `model_id`, `worktree_path`, exit status |
| 6 | `bot_hops` | Audit and budget tracking for cross-Bot invocations | `item_id NOT NULL`, `hop_depth`, `cumulative_tokens`, optional `approval_id` |
| 7 | `approvals` | Item-scoped `Needs you` decision cards | `item_id NOT NULL`, option payload, user resolution & note |
| 8 | `channels` | Inbound message channel configurations (`feishu_ws`, `webhook`, `local_cli`) | Configurable `debounce_ms` (default `5000`) |
| 9 | `filter_rules` | Deterministic pre-filter rules executed before any LLM invocation | Ordered by `(channel_id, priority)` |
| 10 | `cron_jobs` | Built-in recurring automation jobs targeting a Bot & optional Project | Standard 5-field cron expression + timezone |
| 11 | `usage_ledger` | Per-turn token & cost accounting across sessions, Bots, Items, and models | Indexed by `session_id`, `item_id`, `created_at` |

### 2.2 Consistency Guarantees

- **Optimistic Locking on `items`**: Every mutation RPC (`item.update`) requires `expectedVersion`. The daemon executes:
  ```sql
  UPDATE items
  SET ..., version = version + 1, updated_at = ?
  WHERE id = ? AND version = ?;
  ```
  If `changes === 0`, the daemon returns `JsonRpcErrorCode.OPTIMISTIC_LOCK_CONFLICT (-32002)` so neither concurrent sub-bots nor UI edits silently overwrite one another.
- **Race-Free Primary Session Uniqueness**: Creating or resolving a session for `(bot_id, item_id)` relies on SQLite's partial unique index `sessions_primary_bot_item_uniq` (`kind = 'item_primary' AND item_id IS NOT NULL`) with `INSERT ... ON CONFLICT DO NOTHING` followed by `SELECT`. Concurrent dispatches to the same `(bot_id, item_id)` always converge on the exact same session row while still allowing explicit `item_fork` sessions.

---

## 3. Append-Only JSONL Transcripts & Turn-Level Rewind / Fork

Every session owns a single append-only NDJSON transcript file under `~/.tina/transcripts/<session_id>.jsonl` (`packages/core/src/transcript/jsonl.ts`).

### 3.1 Entry Types

Each line is a self-contained JSON record (`TranscriptEntry`):
- `session_header` — links `botId`, `itemId`, and optional `parentSessionId` / `forkFromTurnId`
- `turn_user` / `turn_assistant` — user prompt, assistant response, optional reasoning trace, harness/model metadata, and optional turn `commitSha`
- `tool_call` / `tool_result` — structured tool invocations and compact output summaries
- `model_switch` / `handoff` — explicit records of in-session model or engine transitions
- `rewind_marker` — non-destructive rollback pointer (`targetTurnId`, `reason`)
- `fork_marker` — branch pointer recording child `childSessionId`
- `approval_card` / `system_note` — decision snapshots and control-plane notices

### 3.2 Non-Destructive Rewind

Rewinding a session to turn `T_k` **never truncates or rewrites historical bytes**. Instead:
1. The daemon appends a `rewind_marker` pointing to `targetTurnId = T_k`.
2. Any reader calling `reconstructActiveTurns(entries)` walks the log sequentially and slices active turns back to `T_k` whenever a `rewind_marker` is encountered.
3. Subsequent turns append normally after the marker, preserving a full audit trail and allowing rollback recovery if needed.

### 3.3 Zero-Copy Fork

Forking a session at turn `T_k`:
1. Appends a `fork_marker` (`fromTurnId = T_k`, `childSessionId = S_new`) to the parent JSONL.
2. Creates a new `sessions` row with `kind = 'item_fork'`, `parentSessionId = S_parent`, `forkFromTurnId = T_k`, and an optional isolated Git worktree checked out at the parent turn's commit.
3. Initializes `S_new.jsonl` with a `session_header` and a compact copy of the active turns up to `T_k`, so the forked session is immediately self-contained for any Harness adapter.

---

## 4. Three-Layer Markdown Memory

Long-term memory is stored as plain, human-editable Markdown files rather than opaque vector blobs (`packages/core/src/memory/paths.ts`):

| Layer | Path | Scope & Purpose |
| :--- | :--- | :--- |
| **Global** | `~/.tina/memory/global/MEMORY.md` | Cross-project user preferences, coding standards, and global redlines |
| **Bot** | `~/.tina/memory/bots/<slug>/SOUL.md`<br>`~/.tina/memory/bots/<slug>/MEMORY.md` | Bot persona, responsibilities, and accumulated domain lessons |
| **Project** | `<projectRoot>/.tina/context.md` (fallback `~/.tina/memory/projects/<projectId>/context.md`) | Repository conventions, build commands, and architecture notes |

### Lifecycle

1. **Startup Auto-Injection**: Before launching a turn, the daemon reads the applicable Global, Bot (`SOUL.md` + `MEMORY.md`), and Project (`context.md`) files into a `MemoryInjectionBundle` and injects them into the harness bootstrap prompt.
2. **Explicit Redline Capture**: Hovering any message in the UI offers a one-click **"Remember redline"** action that appends a curated bullet directly to Global or Bot memory with zero LLM cost.
3. **End-of-Turn / Item-Done Distillation**: When a session completes an Item or reaches a configurable turn boundary, an asynchronous background distillation task summarizes durable lessons (preferences, recurring pitfalls, repo conventions) and merges them back into the appropriate Markdown layer without blocking the foreground UI.

---

## 5. Deterministic `(bot_id, item_id)` Routing & Zero-Token Hard Ops

### 5.1 Deterministic Session Routing

- **Coordinator Main Stream**: Tina has a persistent `bot_main` session for open-ended conversation. When Tina classifies an incoming message or spawns work belonging to an `Item`, the daemon syncs that message into the Item's primary session (`item.message_synced` event) so the right-hand Item thread remains the complete source of truth.
- **Specialist Isolation**: Every dispatch from Tina (or another Bot) to a specialist Bot MUST specify `(bot_id, item_id)`. The router deterministically resolves `sessions` via `UNIQUE(bot_id, item_id)` for `kind = 'item_primary'`, ensuring the specialist accumulates focused context for that Item without leaking unrelated tasks.

### 5.2 Zero-Token Control Plane Hard Capabilities

Deterministic state and lifecycle actions bypass LLMs completely—executing directly inside the daemon in milliseconds at **zero token cost**:

- **Atomic Stop (`session.stop`)**: Cancels the active turn's `AbortController`, terminates the worker process group (`SIGTERM` → grace timeout → `SIGKILL`), records `session.aborted` in both JSONL and the event bus, and transitions the worker status cleanly to `cancelled`.
- **Hot Model & Thinking Switch (`session.switchModel`)**: Updates session routing columns directly and records a `model_switch` entry.
- **Item CRUD & Transitions (`item.create`, `item.update`)**: Direct transactional SQLite writes guarded by `items.version`.
- **Approval Resolution (`approval.resolve`)**: Records the user's decision on a `Needs you` card and wakes the suspended session or hop.
- **Routing, Memory Redlines, Cron & Filter Rules**: All handled deterministically via JSON-RPC.

---

## 6. Cross-Bot Invocation Hard Circuit Breaker

Specialist Bots may delegate sub-tasks to other specialist Bots, but unbounded agent-to-agent chatter can burn tokens or loop indefinitely. Tina enforces three hard invariants at the daemon control plane:

1. **Mandatory `item_id`**: Any cross-bot invocation without a valid `item_id` is rejected immediately (`INVALID_PARAMS`). Every hop is logged in `bot_hops` under that Item.
2. **Hop Depth Threshold**: Each hop increments `hop_depth` relative to the root Item chain. If `hop_depth > bot.maxHops` (default `4`), the circuit trips before spawning the target worker.
3. **Cumulative Token Budget Threshold**: The daemon aggregates `usage_ledger` tokens across all hops for the Item. If `cumulative_tokens >= bot.tokenBudget` (default `120,000`), the circuit trips.

### Trip Behavior

When either threshold is exceeded:
- The `bot_hops` row transitions to `status = 'tripped'`.
- The daemon automatically inserts a pending `approvals` row (`kind = 'circuit_breaker'`) scoped to the `item_id`, transitions the Item to `status = 'needs_you'`, and emits `bot_hop.tripped`.
- In the UI, the Item rises to the top `Needs you` group in the right pane. Clicking the Item shows the exact hop chain, token burn, and one-click options (**Continue with +budget**, **Redirect to Tina**, or **Stop hop**).

---

## 7. On-Demand Preview Split Pane

Instead of pinning a permanent Diff tab into the right-hand Items column, Tina decouples artifacts from task management through an **on-demand Preview Split Pane**:

- **Hidden by Default**: Keeps the three-pane workspace calm and spacious.
- **Unified Trigger Contract (`PreviewTarget`)**: Clicking a diff badge, file path, image/Markdown link, or external URL inside either the center conversation or a right-hand Item thread slides out the resizable preview pane between the chat and Items board.
- **Three Native Renderers**:
  1. `kind: 'diff'` — Rendered via `@pierre/diffs` (virtualized Shiki-highlighted Unified/Split views). Strictly bound to either the **active session's Git worktree** (`scope: 'worktree'`) or a **specific turn/commit** (`scope: 'turn' | 'commit'`), keeping every session's changes completely independent from other sessions and from the global Items board.
  2. `kind: 'file'` — Local source code (Shiki), Markdown preview, or image viewer with line-range highlighting.
  3. `kind: 'url'` — Embedded sandboxed webview preview with open-in-browser escape hatch.

---

## 8. Generic Message Gateway Pipeline

Tina supports external inbound messages without hard-coding fragile or unofficial client hacks. All inbound channels follow a three-stage pipeline configured quietly inside Settings:

```mermaid
flowchart LR
  IN1["Official Feishu OpenAPI WebSocket"] --> NORM["Channel Adapter Normalizer"]
  IN2["Generic Local Webhook (/webhooks/:channelId)"] --> NORM
  NORM --> FILTER["Stage 1: Hard-Coded Pre-Filter (filter_rules, Zero Token)"]
  FILTER -- drop --> DROP["Discarded"]
  FILTER -- pass --> DEBOUNCE["Stage 2: 5-Second Debounce Coalescer (per chat/thread)"]
  DEBOUNCE --> TRIAGE["Stage 3: Lightweight Built-In Triage Bot"]
  TRIAGE --> ROUTE["Route to Existing Item / Create New Item / Notify Tina"]
```

### Stage Details

1. **Pluggable Inbound Adapters**:
   - **Official Feishu OpenAPI WebSocket Long Connection (`feishu_ws`)**: Connects using official Feishu OpenAPI credentials and event subscription over outbound WebSocket—requiring no public ingress URL and zero reverse-engineered dependencies.
   - **Generic Webhook (`webhook`)**: Exposes `POST /webhooks/:channelId` on the daemon for GitHub webhooks, CI alerts, Slack/Discord bridges, or custom scripts.
   - Tina deliberately avoids bidirectional chat-card synchronization to keep state authority strictly inside Tina's local workspace.
2. **Hard-Coded Pre-Filter + 5-Second Debounce Coalescing**:
   - `filter_rules` evaluate sender allowlists, chat allowlists, and regex match patterns in priority order with **zero LLM tokens**.
   - Passing messages are buffered per `(channel_id, thread_key)` for `channel.debounceMs` (default `5000ms`), merging rapid multi-bubble bursts into one coherent payload.
3. **Lightweight Built-In Triage Bot**:
   - Classifies the coalesced burst against active Items and Bot responsibilities: either appending to an existing Item thread, opening a new Item under Tina, or quietly ignoring noise.

---

## 9. Harness Auto-Discovery, Hot Model Switch & Cross-Engine Handoff

### 9.1 Local Discovery & Structured Adapters

At startup (and on demand via `harness.discover`), the daemon scans `PATH` and standard installation directories for supported local coding CLIs, probing version and available models:

| Harness ID | Adapter Target | Protocol Integration |
| :--- | :--- | :--- |
| `agy` | `agy` CLI | Structured streaming protocol + native session resume |
| `dsh` | `dsh` CLI | Structured streaming protocol + worktree-aware execution |
| `claude` | Claude Code CLI (`claude`) | Structured NDJSON streaming + native session resume |
| `codex` | OpenAI Codex CLI (`codex`) | Structured JSONL event stream + sandbox/worktree flags |

Every adapter implements `HarnessAdapter` (`packages/core/src/harness/adapter.ts`) and normalizes output into `HarnessStreamEvent` (`turn_started`, `text_delta`, `reasoning_delta`, `tool_start`, `tool_output`, `tool_end`, `usage`, `turn_completed`, `error`, `aborted`).

### 9.2 In-Session Hot Model Switching

- **Same Harness, Different Model/Thinking Level**: When `harnessId` stays the same and `capabilities.hotModelSwitch` is true, the daemon updates `sessions.model_id` / `sessions.thinking_level` and resumes the existing `external_session_id` natively with zero context loss.
- **Cross-Engine Lossless Handoff**: When the user switches from Harness A (e.g., `claude`) to Harness B (e.g., `codex` or `agy`) inside the same Tina session:
  1. The daemon keeps the same Tina `session_id`, `worktree_path`, and append-only JSONL file.
  2. It constructs a `CrossEngineHandoffContext` containing:
     - Active turn history reconstructed from `sessions.jsonlPath` (respecting any prior `rewind_marker`),
     - Current Git branch and `git status` / diff summary from `worktree_path`,
     - Fresh `MemoryInjectionBundle` (Global + Bot + Project Markdown memory).
  3. It appends a `handoff` entry to the JSONL log, clears the stale `external_session_id`, and starts the next turn on Harness B with the structured handoff payload—giving the user seamless cross-engine continuity without starting over.
