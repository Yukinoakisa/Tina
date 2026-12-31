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
    avatar: text('avatar'),
    defaultHarnessId: text('default_harness_id'),
    defaultModelId: text('default_model_id'),
    defaultThinkingLevel: text('default_thinking_level').notNull().default('medium'),
    soulPath: text('soul_path').notNull(),
    memoryPath: text('memory_path').notNull(),
    maxHops: integer('max_hops').notNull().default(4),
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
    jsonlPath: text('jsonl_path').notNull(),
    parentSessionId: text('parent_session_id'),
    forkFromTurnId: text('fork_from_turn_id'),
    externalSessionId: text('external_session_id'),
    status: text('status').notNull().default('idle'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastActivityAt: text('last_activity_at'),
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
    status: text('status').notNull().default('queued'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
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
    selectedOptionId: text('selected_option_id'),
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

export const schema = {
  projects,
  bots,
  items,
  sessions,
  workers,
  approvals,
  botHops,
  channels,
  filterRules,
  cronJobs,
  usageLedger,
} as const;

export type TinaSchema = typeof schema;

export type ProjectRow = typeof projects.$inferSelect;
export type NewProjectRow = typeof projects.$inferInsert;
export type BotRow = typeof bots.$inferSelect;
export type NewBotRow = typeof bots.$inferInsert;
export type ItemRow = typeof items.$inferSelect;
export type NewItemRow = typeof items.$inferInsert;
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
