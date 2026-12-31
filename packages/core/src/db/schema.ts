import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * Recommended SQLite connection pragmas for Tina Daemon.
 * WAL mode enables concurrent readers alongside a serialized writer.
 */
export const SQLITE_PRAGMAS = [
  'PRAGMA journal_mode = WAL;',
  'PRAGMA foreign_keys = ON;',
  'PRAGMA busy_timeout = 5000;',
  'PRAGMA synchronous = NORMAL;',
] as const;

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    rootPath: text('root_path').notNull(),
    defaultBranch: text('default_branch').notNull().default('main'),
    gitRemote: text('git_remote'),
    contextPath: text('context_path').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [uniqueIndex('projects_root_path_uniq').on(table.rootPath)],
);

export const bots = sqliteTable(
  'bots',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    role: text('role').notNull().default('specialist'),
    description: text('description'),
    systemPrompt: text('system_prompt'),
    avatar: text('avatar'),
    defaultHarnessId: text('default_harness_id'),
    defaultModelId: text('default_model_id'),
    defaultThinkingLevel: text('default_thinking_level').notNull().default('medium'),
    soulPath: text('soul_path').notNull(),
    memoryPath: text('memory_path').notNull(),
    maxHops: integer('max_hops').notNull().default(6),
    tokenBudget: integer('token_budget').notNull().default(120000),
    isSystem: integer('is_system', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [uniqueIndex('bots_slug_uniq').on(table.slug)],
);

export const items = sqliteTable(
  'items',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    summary: text('summary'),
    status: text('status').notNull().default('in_progress'),
    priority: text('priority').notNull().default('normal'),
    ownerBotId: text('owner_bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'restrict' }),
    assigneeBotId: text('assignee_bot_id').references(() => bots.id, {
      onDelete: 'set null',
    }),
    parentItemId: text('parent_item_id'),
    sourceChannel: text('source_channel'),
    sourceRef: text('source_ref'),
    /** Optimistic lock version; UPDATE ... WHERE id = ? AND version = ? */
    version: integer('version').notNull().default(1),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    completedAt: text('completed_at'),
  },
  (table) => [
    index('items_status_idx').on(table.status),
    index('items_project_idx').on(table.projectId),
    index('items_owner_bot_idx').on(table.ownerBotId),
  ],
);

export const itemEvents = sqliteTable(
  'item_events',
  {
    id: text('id').primaryKey(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    authorRole: text('author_role').notNull().default('system'),
    authorBotId: text('author_bot_id').references(() => bots.id, {
      onDelete: 'set null',
    }),
    linkedSessionId: text('linked_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    content: text('content').notNull(),
    metadataJson: text('metadata_json'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('item_events_item_created_idx').on(table.itemId, table.createdAt),
  ],
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    botId: text('bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    itemId: text('item_id').references(() => items.id, {
      onDelete: 'cascade',
    }),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    kind: text('kind').notNull().default('item_primary'),
    title: text('title'),
    harnessId: text('harness_id'),
    modelId: text('model_id'),
    thinkingLevel: text('thinking_level').notNull().default('medium'),
    worktreePath: text('worktree_path'),
    branchName: text('branch_name'),
    repoPath: text('repo_path'),
    baseRef: text('base_ref'),
    jsonlPath: text('jsonl_path').notNull(),
    parentSessionId: text('parent_session_id'),
    forkFromTurnId: text('fork_from_turn_id'),
    externalSessionId: text('external_session_id'),
    handoffSummary: text('handoff_summary'),
    status: text('status').notNull().default('idle'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastActivityAt: text('last_activity_at'),
    archivedAt: text('archived_at'),
  },
  (table) => [
    /**
     * Deterministic session routing invariant:
     * At most one primary session exists per (bot_id, item_id), preventing
     * duplicate concurrent session creation under race conditions while still
     * permitting forked exploration sessions (kind = 'item_fork').
     */
    uniqueIndex('sessions_primary_bot_item_uniq')
      .on(table.botId, table.itemId)
      .where(sql`${table.kind} = 'item_primary' AND ${table.itemId} IS NOT NULL`),
    index('sessions_bot_idx').on(table.botId),
    index('sessions_item_idx').on(table.itemId),
  ],
);

export const workers = sqliteTable(
  'workers',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    botId: text('bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    itemId: text('item_id').references(() => items.id, {
      onDelete: 'set null',
    }),
    harnessId: text('harness_id').notNull(),
    modelId: text('model_id'),
    pid: integer('pid'),
    worktreePath: text('worktree_path'),
    branchName: text('branch_name'),
    repoPath: text('repo_path'),
    baseRef: text('base_ref'),
    status: text('status').notNull().default('queued'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    durationMs: integer('duration_ms'),
    exitCode: integer('exit_code'),
    errorMessage: text('error_message'),
  },
  (table) => [
    index('workers_session_idx').on(table.sessionId),
    index('workers_status_idx').on(table.status),
  ],
);

export const approvals = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    botId: text('bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().default('decision'),
    title: text('title').notNull(),
    prompt: text('prompt').notNull(),
    optionsJson: text('options_json').notNull().default('[]'),
    recommendedOptionId: text('recommended_option_id'),
    selectionMode: text('selection_mode').notNull().default('single'),
    selectedOptionId: text('selected_option_id'),
    selectedOptionIdsJson: text('selected_option_ids_json').notNull().default('[]'),
    userNote: text('user_note'),
    status: text('status').notNull().default('pending'),
    metadataJson: text('metadata_json'),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at'),
  },
  (table) => [
    index('approvals_item_status_idx').on(table.itemId, table.status),
  ],
);

export const botHops = sqliteTable(
  'bot_hops',
  {
    id: text('id').primaryKey(),
    itemId: text('item_id')
      .notNull()
      .references(() => items.id, { onDelete: 'cascade' }),
    fromBotId: text('from_bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    toBotId: text('to_bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    fromSessionId: text('from_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    toSessionId: text('to_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    hopDepth: integer('hop_depth').notNull().default(1),
    tokensUsed: integer('tokens_used').notNull().default(0),
    cumulativeTokens: integer('cumulative_tokens').notNull().default(0),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('pending'),
    approvalId: text('approval_id').references(() => approvals.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
    resolvedAt: text('resolved_at'),
  },
  (table) => [
    index('bot_hops_item_idx').on(table.itemId),
    index('bot_hops_status_idx').on(table.status),
  ],
);

export const channels = sqliteTable('channels', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  configJson: text('config_json').notNull().default('{}'),
  debounceMs: integer('debounce_ms').notNull().default(5000),
  status: text('status').notNull().default('disconnected'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const filterRules = sqliteTable(
  'filter_rules',
  {
    id: text('id').primaryKey(),
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    priority: integer('priority').notNull().default(100),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    matchPattern: text('match_pattern'),
    senderAllowlistJson: text('sender_allowlist_json'),
    chatAllowlistJson: text('chat_allowlist_json'),
    action: text('action').notNull().default('allow'),
    targetBotId: text('target_bot_id').references(() => bots.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('filter_rules_channel_priority_idx').on(table.channelId, table.priority),
  ],
);

export const cronJobs = sqliteTable(
  'cron_jobs',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    scheduleExpr: text('schedule_expr').notNull(),
    timezone: text('timezone').notNull().default('UTC'),
    botId: text('bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, {
      onDelete: 'set null',
    }),
    promptTemplate: text('prompt_template').notNull(),
    lastRunAt: text('last_run_at'),
    nextRunAt: text('next_run_at'),
    lastStatus: text('last_status').notNull().default('idle'),
    lastError: text('last_error'),
    lastSessionId: text('last_session_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [index('cron_jobs_enabled_idx').on(table.enabled)],
);

export const usageLedger = sqliteTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    workerId: text('worker_id').references(() => workers.id, {
      onDelete: 'set null',
    }),
    botId: text('bot_id')
      .notNull()
      .references(() => bots.id, { onDelete: 'cascade' }),
    itemId: text('item_id').references(() => items.id, {
      onDelete: 'set null',
    }),
    harnessId: text('harness_id').notNull(),
    modelId: text('model_id').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    estimatedCostUsd: real('estimated_cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('usage_ledger_session_idx').on(table.sessionId),
    index('usage_ledger_item_idx').on(table.itemId),
    index('usage_ledger_created_idx').on(table.createdAt),
  ],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/**
 * Idempotent SQLite DDL statements matching the Drizzle tables and indexes.
 * Used at daemon startup for both `:memory:` and persistent WAL databases.
 */
export const SQLITE_DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    git_remote TEXT,
    context_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS projects_root_path_uniq ON projects (root_path);`,

  `CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'specialist',
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    default_harness_id TEXT,
    default_model_id TEXT,
    default_thinking_level TEXT NOT NULL DEFAULT 'medium',
    soul_path TEXT NOT NULL,
    memory_path TEXT NOT NULL,
    max_hops INTEGER NOT NULL DEFAULT 6,
    token_budget INTEGER NOT NULL DEFAULT 120000,
    is_system INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bots_slug_uniq ON bots (slug);`,

  `CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    summary TEXT,
    status TEXT NOT NULL DEFAULT 'in_progress',
    priority TEXT NOT NULL DEFAULT 'normal',
    owner_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE RESTRICT,
    assignee_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    parent_item_id TEXT,
    source_channel TEXT,
    source_ref TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS items_status_idx ON items (status);`,
  `CREATE INDEX IF NOT EXISTS items_project_idx ON items (project_id);`,
  `CREATE INDEX IF NOT EXISTS items_owner_bot_idx ON items (owner_bot_id);`,

  `CREATE TABLE IF NOT EXISTS item_events (
    id TEXT PRIMARY KEY NOT NULL,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    author_role TEXT NOT NULL DEFAULT 'system',
    author_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    linked_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    content TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS item_events_item_created_idx ON item_events (item_id, created_at);`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'item_primary',
    title TEXT,
    harness_id TEXT,
    model_id TEXT,
    thinking_level TEXT NOT NULL DEFAULT 'medium',
    worktree_path TEXT,
    branch_name TEXT,
    repo_path TEXT,
    base_ref TEXT,
    jsonl_path TEXT NOT NULL,
    parent_session_id TEXT,
    fork_from_turn_id TEXT,
    external_session_id TEXT,
    handoff_summary TEXT,
    status TEXT NOT NULL DEFAULT 'idle',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_activity_at TEXT,
    archived_at TEXT
  );`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sessions_primary_bot_item_uniq
    ON sessions (bot_id, item_id)
    WHERE kind = 'item_primary' AND item_id IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS sessions_bot_idx ON sessions (bot_id);`,
  `CREATE INDEX IF NOT EXISTS sessions_item_idx ON sessions (item_id);`,

  `CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
    harness_id TEXT NOT NULL,
    model_id TEXT,
    pid INTEGER,
    worktree_path TEXT,
    branch_name TEXT,
    repo_path TEXT,
    base_ref TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    exit_code INTEGER,
    error_message TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS workers_session_idx ON workers (session_id);`,
  `CREATE INDEX IF NOT EXISTS workers_status_idx ON workers (status);`,

  `CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY NOT NULL,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL DEFAULT 'decision',
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    options_json TEXT NOT NULL DEFAULT '[]',
    recommended_option_id TEXT,
    selection_mode TEXT NOT NULL DEFAULT 'single',
    selected_option_id TEXT,
    selected_option_ids_json TEXT NOT NULL DEFAULT '[]',
    user_note TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    metadata_json TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS approvals_item_status_idx ON approvals (item_id, status);`,

  `CREATE TABLE IF NOT EXISTS bot_hops (
    id TEXT PRIMARY KEY NOT NULL,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    from_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    to_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    from_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    to_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    hop_depth INTEGER NOT NULL DEFAULT 1,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    cumulative_tokens INTEGER NOT NULL DEFAULT 0,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );`,
  `CREATE INDEX IF NOT EXISTS bot_hops_item_idx ON bot_hops (item_id);`,
  `CREATE INDEX IF NOT EXISTS bot_hops_status_idx ON bot_hops (status);`,

  `CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    debounce_ms INTEGER NOT NULL DEFAULT 5000,
    status TEXT NOT NULL DEFAULT 'disconnected',
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,

  `CREATE TABLE IF NOT EXISTS filter_rules (
    id TEXT PRIMARY KEY NOT NULL,
    channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    match_pattern TEXT,
    sender_allowlist_json TEXT,
    chat_allowlist_json TEXT,
    action TEXT NOT NULL DEFAULT 'allow',
    target_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS filter_rules_channel_priority_idx ON filter_rules (channel_id, priority);`,

  `CREATE TABLE IF NOT EXISTS cron_jobs (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    schedule_expr TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    prompt_template TEXT NOT NULL,
    last_run_at TEXT,
    next_run_at TEXT,
    last_status TEXT NOT NULL DEFAULT 'idle',
    last_error TEXT,
    last_session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS cron_jobs_enabled_idx ON cron_jobs (enabled);`,

  `CREATE TABLE IF NOT EXISTS usage_ledger (
    id TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    worker_id TEXT REFERENCES workers(id) ON DELETE SET NULL,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
    harness_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );`,
  `CREATE INDEX IF NOT EXISTS usage_ledger_session_idx ON usage_ledger (session_id);`,
  `CREATE INDEX IF NOT EXISTS usage_ledger_item_idx ON usage_ledger (item_id);`,
  `CREATE INDEX IF NOT EXISTS usage_ledger_created_idx ON usage_ledger (created_at);`,

  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,
] as const;

export const schema = {
  projects,
  bots,
  items,
  itemEvents,
  sessions,
  workers,
  approvals,
  botHops,
  channels,
  filterRules,
  cronJobs,
  usageLedger,
  settings,
} as const;

export type TinaSchema = typeof schema;

export type ProjectRow = typeof projects.$inferSelect;
export type NewProjectRow = typeof projects.$inferInsert;
export type BotRow = typeof bots.$inferSelect;
export type NewBotRow = typeof bots.$inferInsert;
export type ItemRow = typeof items.$inferSelect;
export type NewItemRow = typeof items.$inferInsert;
export type ItemEventRow = typeof itemEvents.$inferSelect;
export type NewItemEventRow = typeof itemEvents.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type WorkerRow = typeof workers.$inferSelect;
export type NewWorkerRow = typeof workers.$inferInsert;
export type ApprovalRow = typeof approvals.$inferSelect;
export type NewApprovalRow = typeof approvals.$inferInsert;
export type BotHopRow = typeof botHops.$inferSelect;
export type NewBotHopRow = typeof botHops.$inferInsert;
export type ChannelRow = typeof channels.$inferSelect;
export type NewChannelRow = typeof channels.$inferInsert;
export type FilterRuleRow = typeof filterRules.$inferSelect;
export type NewFilterRuleRow = typeof filterRules.$inferInsert;
export type CronJobRow = typeof cronJobs.$inferSelect;
export type NewCronJobRow = typeof cronJobs.$inferInsert;
export type UsageLedgerRow = typeof usageLedger.$inferSelect;
export type NewUsageLedgerRow = typeof usageLedger.$inferInsert;
export type SettingRow = typeof settings.$inferSelect;
export type NewSettingRow = typeof settings.$inferInsert;
