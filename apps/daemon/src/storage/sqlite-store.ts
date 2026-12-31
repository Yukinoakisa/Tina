import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { and, asc, desc, eq, gte, isNotNull, ne, sql } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  approvals,
  botHops,
  bots,
  channels,
  cronJobs,
  DEFAULT_BOT_HOP_MAX_DEPTH,
  DEFAULT_BOT_HOP_TOKEN_BUDGET,
  DEFAULT_CHANNEL_DEBOUNCE_MS,
  filterRules,
  GUARDRAIL_MAX_HOPS_MAX,
  GUARDRAIL_MAX_HOPS_MIN,
  GUARDRAIL_TOKEN_BUDGET_MAX,
  GUARDRAIL_TOKEN_BUDGET_MIN,
  itemEvents,
  items,
  projects,
  resolveBotMemoryPaths,
  resolveProjectMemoryPaths,
  schema,
  sessions,
  settings,
  SQLITE_DDL_STATEMENTS,
  SQLITE_PRAGMAS,
  TINA_SYSTEM_BOT_ID,
  TINA_SYSTEM_BOT_SLUG,
  TinaError,
  usageLedger,
  workers,
  type Approval,
  type ApprovalKind,
  type ApprovalOption,
  type ApprovalRow,
  type ApprovalSelectionMode,
  type ApprovalStatus,
  type Bot,
  type BotHop,
  type BotHopRow,
  type BotHopStatus,
  type BotRole,
  type BotRow,
  type Channel,
  type ChannelRow,
  type ChannelStatus,
  type ChannelType,
  type CronJob,
  type CronJobRow,
  type CronRunStatus,
  type FilterRule,
  type FilterRuleAction,
  type FilterRuleRow,
  type GlobalGuardrailSettings,
  type GlobalSettings,
  type HarnessId,
  type Item,
  type ItemEvent,
  type ItemEventAuthorRole,
  type ItemEventKind,
  type ItemEventRow,
  type ItemPriority,
  type ItemRow,
  type ItemStatus,
  type Project,
  type ProjectRow,
  type Session,
  type SessionKind,
  type SessionRow,
  type SessionStatus,
  type ThinkingLevel,
  type TinaSchema,
  type UsageLedgerEntry,
  type UsageLedgerRow,
  type Worker,
  type WorkerRow,
  type WorkerStatus,
} from '@tina/core';

export interface TinaStoreOptions {
  dbPath: string;
  dataDir: string;
  transcriptsDir: string;
}

export class TinaStore {
  readonly sqlite: Database.Database;
  readonly db: BetterSQLite3Database<TinaSchema>;
  private readonly dataDir: string;
  private readonly transcriptsDir: string;

  constructor(options: TinaStoreOptions) {
    this.dataDir = options.dataDir;
    this.transcriptsDir = options.transcriptsDir;

    if (options.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    }

    this.sqlite = new Database(options.dbPath);
    for (const pragma of SQLITE_PRAGMAS) {
      this.sqlite.exec(pragma);
    }
    for (const ddl of SQLITE_DDL_STATEMENTS) {
      this.sqlite.exec(ddl);
    }
    this.ensureSchemaMigrations();

    this.db = drizzle(this.sqlite, { schema });
    this.seedSystemCoordinatorBot();
  }

  private ensureSchemaMigrations(): void {
    const ensureColumns = (table: string, columns: Array<{ name: string; def: string }>) => {
      const existing = new Set(
        (this.sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>).map(
          (col) => col.name,
        ),
      );
      for (const col of columns) {
        if (!existing.has(col.name)) {
          this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.def};`);
        }
      }
    };

    ensureColumns('bots', [
      { name: 'system_prompt', def: 'TEXT' },
    ]);
    ensureColumns('sessions', [
      { name: 'repo_path', def: 'TEXT' },
      { name: 'base_ref', def: 'TEXT' },
      { name: 'handoff_summary', def: 'TEXT' },
      { name: 'archived_at', def: 'TEXT' },
    ]);
    ensureColumns('workers', [
      { name: 'branch_name', def: 'TEXT' },
      { name: 'repo_path', def: 'TEXT' },
      { name: 'base_ref', def: 'TEXT' },
    ]);
    ensureColumns('cron_jobs', [
      { name: 'last_error', def: 'TEXT' },
      { name: 'last_session_id', def: 'TEXT' },
    ]);
  }

  close(): void {
    this.sqlite.close();
  }

  getJournalMode(): string {
    const res = this.sqlite.pragma('journal_mode', { simple: true });
    return String(res).toLowerCase();
  }

  private seedSystemCoordinatorBot(): void {
    const existing = this.db
      .select()
      .from(bots)
      .where(eq(bots.id, TINA_SYSTEM_BOT_ID))
      .get();

    if (existing) return;

    const now = new Date().toISOString();
    const memPaths = resolveBotMemoryPaths(TINA_SYSTEM_BOT_SLUG, this.dataDir);
    this.db
      .insert(bots)
      .values({
        id: TINA_SYSTEM_BOT_ID,
        slug: TINA_SYSTEM_BOT_SLUG,
        name: 'Tina',
        role: 'coordinator',
        description: 'Built-in coordinator Bot of Tina ADE',
        systemPrompt: null,
        avatar: null,
        defaultHarnessId: 'agy',
        defaultModelId: null,
        defaultThinkingLevel: 'medium',
        soulPath: memPaths.soulFile,
        memoryPath: memPaths.memoryFile,
        maxHops: DEFAULT_BOT_HOP_MAX_DEPTH,
        tokenBudget: DEFAULT_BOT_HOP_TOKEN_BUDGET,
        isSystem: true,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
  }

  // ---------------------------------------------------------------------------
  // Projects
  // ---------------------------------------------------------------------------

  createProject(input: {
    id?: string;
    name: string;
    rootPath: string;
    defaultBranch?: string;
    gitRemote?: string | null;
  }): Project {
    const id = input.id ?? makeId('proj');
    const now = new Date().toISOString();
    const contextPath = resolveProjectMemoryPaths(id, {
      projectRoot: input.rootPath,
      dataDir: this.dataDir,
    }).contextFile;

    try {
      this.db
        .insert(projects)
        .values({
          id,
          name: input.name,
          rootPath: input.rootPath,
          defaultBranch: input.defaultBranch ?? 'main',
          gitRemote: input.gitRemote ?? null,
          contextPath,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } catch (err) {
      throw mapSqliteError(err, `Project root path already exists: ${input.rootPath}`);
    }

    const row = this.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created project');
    return mapProject(row);
  }

  getProject(projectId: string): Project | null {
    const row = this.db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId))
      .get();
    return row ? mapProject(row) : null;
  }

  listProjects(): Project[] {
    return this.db
      .select()
      .from(projects)
      .orderBy(desc(projects.updatedAt))
      .all()
      .map(mapProject);
  }

  updateProject(input: {
    projectId: string;
    name?: string;
    defaultBranch?: string;
    gitRemote?: string | null;
  }): Project {
    const existing = this.getProject(input.projectId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Project not found: ${input.projectId}`);
    }

    const now = new Date().toISOString();
    this.db
      .update(projects)
      .set({
        name: input.name ?? existing.name,
        defaultBranch: input.defaultBranch ?? existing.defaultBranch,
        gitRemote: input.gitRemote === undefined ? existing.gitRemote : input.gitRemote,
        updatedAt: now,
      })
      .where(eq(projects.id, input.projectId))
      .run();

    const updated = this.getProject(input.projectId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated project');
    return updated;
  }

  deleteProject(projectId: string): boolean {
    const res = this.db.delete(projects).where(eq(projects.id, projectId)).run();
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Global Settings (KV store for unified cross-bot guardrails)
  // ---------------------------------------------------------------------------

  getSetting(key: string): string | null {
    const row = this.db.select().from(settings).where(eq(settings.key, key)).get();
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .insert(settings)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value, updatedAt: now },
      })
      .run();
  }

  getStoredGuardrailOverrides(): { maxHops?: number; tokenBudget?: number } {
    const rawMaxHops = this.getSetting('guardrails.max_hops');
    const rawTokenBudget = this.getSetting('guardrails.token_budget');
    const parsedMaxHops = parseStoredGuardrailInt(
      rawMaxHops,
      GUARDRAIL_MAX_HOPS_MIN,
      GUARDRAIL_MAX_HOPS_MAX,
    );
    const parsedTokenBudget = parseStoredGuardrailInt(
      rawTokenBudget,
      GUARDRAIL_TOKEN_BUDGET_MIN,
      GUARDRAIL_TOKEN_BUDGET_MAX,
    );

    return {
      ...(parsedMaxHops !== null ? { maxHops: parsedMaxHops } : {}),
      ...(parsedTokenBudget !== null ? { tokenBudget: parsedTokenBudget } : {}),
    };
  }

  getGlobalSettings(): GlobalSettings {
    const overrides = this.getStoredGuardrailOverrides();
    return {
      guardrails: {
        maxHops: overrides.maxHops ?? DEFAULT_BOT_HOP_MAX_DEPTH,
        tokenBudget: overrides.tokenBudget ?? DEFAULT_BOT_HOP_TOKEN_BUDGET,
      },
    };
  }

  updateGlobalSettings(input: {
    guardrails?: Partial<GlobalGuardrailSettings>;
  }): GlobalSettings {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TinaError('VALIDATION_ERROR', 'Invalid settings update payload');
    }

    if (input.guardrails !== undefined) {
      if (
        input.guardrails === null ||
        typeof input.guardrails !== 'object' ||
        Array.isArray(input.guardrails)
      ) {
        throw new TinaError('VALIDATION_ERROR', 'guardrails must be an object');
      }

      const nextMaxHops =
        input.guardrails.maxHops !== undefined
          ? validateGuardrailInt(
              input.guardrails.maxHops,
              'maxHops',
              GUARDRAIL_MAX_HOPS_MIN,
              GUARDRAIL_MAX_HOPS_MAX,
            )
          : undefined;
      const nextTokenBudget =
        input.guardrails.tokenBudget !== undefined
          ? validateGuardrailInt(
              input.guardrails.tokenBudget,
              'tokenBudget',
              GUARDRAIL_TOKEN_BUDGET_MIN,
              GUARDRAIL_TOKEN_BUDGET_MAX,
            )
          : undefined;

      if (nextMaxHops !== undefined) {
        this.setSetting('guardrails.max_hops', String(nextMaxHops));
      }
      if (nextTokenBudget !== undefined) {
        this.setSetting('guardrails.token_budget', String(nextTokenBudget));
      }
    }
    return this.getGlobalSettings();
  }

  // ---------------------------------------------------------------------------
  // Bots
  // ---------------------------------------------------------------------------

  private generateUniqueBotSlug(name: string): string {
    const asciiBase = name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);

    const hasNonAscii = /[^\x20-\x7e]/.test(name);

    if (asciiBase && !hasNonAscii) {
      if (!this.getBotBySlug(asciiBase)) {
        return asciiBase;
      }
      for (let i = 2; i < 1000; i += 1) {
        const candidate = `${asciiBase}-${i}`;
        if (!this.getBotBySlug(candidate)) {
          return candidate;
        }
      }
    }

    const prefix = asciiBase ? `${asciiBase.slice(0, 20)}-` : 'bot-';
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const suffix = crypto.randomBytes(3).toString('hex');
      const candidate = `${prefix}${suffix}`;
      if (!this.getBotBySlug(candidate)) {
        return candidate;
      }
    }
    return `bot-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
  }

  createBot(input: {
    id?: string;
    slug?: string;
    name: string;
    role?: BotRole;
    description?: string | null;
    systemPrompt?: string | null;
    avatar?: string | null;
    defaultHarnessId?: HarnessId | null;
    defaultModelId?: string | null;
    defaultThinkingLevel?: ThinkingLevel;
    maxHops?: number;
    tokenBudget?: number;
  }): Bot {
    const cleanName = validateBotName(input.name);
    const id = input.id ?? makeId('bot');
    const now = new Date().toISOString();
    const resolvedSlug =
      input.slug !== undefined
        ? validateBotSlug(input.slug)
        : this.generateUniqueBotSlug(cleanName);
    const memPaths = resolveBotMemoryPaths(resolvedSlug, this.dataDir);
    const globalGuardrails = this.getGlobalSettings().guardrails;

    try {
      this.db
        .insert(bots)
        .values({
          id,
          slug: resolvedSlug,
          name: cleanName,
          role: input.role ?? 'specialist',
          description: input.description ?? null,
          systemPrompt: input.systemPrompt ?? null,
          avatar: input.avatar ?? null,
          defaultHarnessId: input.defaultHarnessId ?? null,
          defaultModelId: input.defaultModelId ?? null,
          defaultThinkingLevel: input.defaultThinkingLevel ?? 'medium',
          soulPath: memPaths.soulFile,
          memoryPath: memPaths.memoryFile,
          maxHops: input.maxHops ?? globalGuardrails.maxHops,
          tokenBudget: input.tokenBudget ?? globalGuardrails.tokenBudget,
          isSystem: false,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } catch (err) {
      throw mapSqliteError(err, `Bot slug already exists: ${resolvedSlug}`);
    }

    const row = this.db.select().from(bots).where(eq(bots.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created bot');
    return mapBot(row);
  }

  getBot(botId: string): Bot | null {
    const row = this.db.select().from(bots).where(eq(bots.id, botId)).get();
    return row ? mapBot(row) : null;
  }

  getBotBySlug(slug: string): Bot | null {
    const row = this.db.select().from(bots).where(eq(bots.slug, slug)).get();
    return row ? mapBot(row) : null;
  }

  listBots(): Bot[] {
    return this.db
      .select()
      .from(bots)
      .orderBy(desc(bots.isSystem), asc(bots.name))
      .all()
      .map(mapBot);
  }

  updateBot(input: {
    botId: string;
    name?: string;
    description?: string | null;
    systemPrompt?: string | null;
    defaultHarnessId?: HarnessId | null;
    defaultModelId?: string | null;
    defaultThinkingLevel?: ThinkingLevel;
    maxHops?: number;
    tokenBudget?: number;
  }): Bot {
    const existing = this.getBot(input.botId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Bot not found: ${input.botId}`);
    }

    const rawInput = input as Record<string, unknown>;
    const isProtectedSystemBot =
      existing.isSystem ||
      existing.id === TINA_SYSTEM_BOT_ID ||
      existing.slug === TINA_SYSTEM_BOT_SLUG;

    if (isProtectedSystemBot) {
      if (
        rawInput['name'] !== undefined ||
        rawInput['slug'] !== undefined ||
        rawInput['isSystem'] !== undefined ||
        rawInput['isBuiltin'] !== undefined
      ) {
        throw new TinaError(
          'FORBIDDEN',
          'Built-in coordinator Bot Tina core identity fields (name, slug, isSystem) cannot be modified',
        );
      }
    }

    if (rawInput['slug'] !== undefined) {
      validateBotSlug(rawInput['slug']);
    }

    const nextName =
      input.name !== undefined ? validateBotName(input.name) : existing.name;

    const now = new Date().toISOString();
    this.db
      .update(bots)
      .set({
        name: nextName,
        description:
          input.description === undefined ? existing.description : input.description,
        systemPrompt:
          input.systemPrompt === undefined ? existing.systemPrompt ?? null : input.systemPrompt,
        defaultHarnessId:
          input.defaultHarnessId === undefined
            ? existing.defaultHarnessId
            : input.defaultHarnessId,
        defaultModelId:
          input.defaultModelId === undefined
            ? existing.defaultModelId
            : input.defaultModelId,
        defaultThinkingLevel:
          input.defaultThinkingLevel ?? existing.defaultThinkingLevel,
        maxHops: input.maxHops ?? existing.maxHops,
        tokenBudget: input.tokenBudget ?? existing.tokenBudget,
        updatedAt: now,
      })
      .where(eq(bots.id, input.botId))
      .run();

    const updated = this.getBot(input.botId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated bot');
    return updated;
  }

  deleteBot(botId: string): boolean {
    const existing = this.getBot(botId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Bot not found: ${botId}`);
    }
    if (
      existing.isSystem ||
      existing.id === TINA_SYSTEM_BOT_ID ||
      existing.slug === TINA_SYSTEM_BOT_SLUG
    ) {
      throw new TinaError(
        'FORBIDDEN',
        'Built-in coordinator Bot Tina cannot be deleted',
      );
    }

    const res = this.db.delete(bots).where(eq(bots.id, botId)).run();
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Items (strict optimistic locking on `version`)
  // ---------------------------------------------------------------------------

  createItem(input: {
    id?: string;
    title: string;
    summary?: string | null;
    projectId?: string | null;
    ownerBotId?: string;
    assigneeBotId?: string | null;
    parentItemId?: string | null;
    status?: ItemStatus;
    priority?: ItemPriority;
    sourceChannel?: string | null;
    sourceRef?: string | null;
  }): Item {
    const trimmedTitle = typeof input.title === 'string' ? input.title.trim() : '';
    if (!trimmedTitle) {
      throw new TinaError('VALIDATION_ERROR', 'Item title cannot be empty');
    }

    const id = input.id ?? makeId('item');
    const now = new Date().toISOString();
    const ownerBotId = input.ownerBotId ?? TINA_SYSTEM_BOT_ID;

    this.db
      .insert(items)
      .values({
        id,
        projectId: input.projectId ?? null,
        title: trimmedTitle,
        summary: input.summary ?? null,
        status: input.status ?? 'in_progress',
        priority: input.priority ?? 'normal',
        ownerBotId,
        assigneeBotId: input.assigneeBotId ?? null,
        parentItemId: input.parentItemId ?? null,
        sourceChannel: input.sourceChannel ?? null,
        sourceRef: input.sourceRef ?? null,
        version: 1,
        createdAt: now,
        updatedAt: now,
        completedAt: input.status === 'done' ? now : null,
      })
      .run();

    const row = this.db.select().from(items).where(eq(items.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created item');
    return mapItem(row);
  }

  getItem(itemId: string): Item | null {
    const row = this.db.select().from(items).where(eq(items.id, itemId)).get();
    return row ? mapItem(row) : null;
  }

  listItems(filter?: { projectId?: string; status?: ItemStatus }): Item[] {
    const conditions = [];
    if (filter?.projectId) {
      conditions.push(eq(items.projectId, filter.projectId));
    }
    if (filter?.status) {
      conditions.push(eq(items.status, filter.status));
    }

    const query =
      conditions.length > 0
        ? this.db
            .select()
            .from(items)
            .where(and(...conditions))
            .orderBy(desc(items.updatedAt))
        : this.db.select().from(items).orderBy(desc(items.updatedAt));

    return query.all().map(mapItem);
  }

  updateItem(input: {
    itemId: string;
    expectedVersion: number;
    title?: string;
    summary?: string | null;
    status?: ItemStatus;
    priority?: ItemPriority;
    assigneeBotId?: string | null;
  }): Item {
    const existing = this.getItem(input.itemId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }

    const now = new Date().toISOString();
    const nextStatus = input.status ?? existing.status;
    const completedAt =
      nextStatus === 'done'
        ? existing.completedAt ?? now
        : input.status !== undefined
          ? null
          : existing.completedAt;

    const result = this.db
      .update(items)
      .set({
        title: input.title ?? existing.title,
        summary: input.summary === undefined ? existing.summary : input.summary,
        status: nextStatus,
        priority: input.priority ?? existing.priority,
        assigneeBotId:
          input.assigneeBotId === undefined
            ? existing.assigneeBotId
            : input.assigneeBotId,
        version: sql`${items.version} + 1`,
        updatedAt: now,
        completedAt,
      })
      .where(
        and(eq(items.id, input.itemId), eq(items.version, input.expectedVersion)),
      )
      .run();

    if (result.changes === 0) {
      const current = this.getItem(input.itemId);
      throw new TinaError(
        'CONFLICT',
        `Optimistic lock conflict on item ${input.itemId}: expected version ${input.expectedVersion}, actual version ${current?.version ?? 'unknown'}`,
        {
          itemId: input.itemId,
          expectedVersion: input.expectedVersion,
          actualVersion: current?.version ?? null,
        },
      );
    }

    const updated = this.getItem(input.itemId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated item');
    return updated;
  }

  deleteItem(itemId: string): boolean {
    const res = this.db.delete(items).where(eq(items.id, itemId)).run();
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Item Events (append-only chronological timeline per Item)
  // ---------------------------------------------------------------------------

  createItemEvent(input: {
    id?: string;
    itemId: string;
    kind: ItemEventKind;
    authorRole?: ItemEventAuthorRole;
    authorBotId?: string | null;
    linkedSessionId?: string | null;
    content: string;
    metadata?: Record<string, unknown> | null;
    createdAt?: string;
  }): ItemEvent {
    const existingItem = this.getItem(input.itemId);
    if (!existingItem) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }

    const resolvedAuthorBotId =
      input.authorBotId && this.getBot(input.authorBotId) ? input.authorBotId : null;
    const resolvedLinkedSessionId =
      input.linkedSessionId && this.getSession(input.linkedSessionId)
        ? input.linkedSessionId
        : null;

    if (input.kind === 'dispatched') {
      const existingEvents = this.listItemEvents(input.itemId);
      if (resolvedLinkedSessionId) {
        const duplicate = existingEvents.find(
          (ev) =>
            ev.kind === 'dispatched' &&
            ev.linkedSessionId === resolvedLinkedSessionId,
        );
        if (duplicate) {
          return duplicate;
        }
      }
      if (existingItem.status === 'done') {
        const existingDispatched = [...existingEvents]
          .reverse()
          .find((ev) => ev.kind === 'dispatched');
        if (existingDispatched) {
          return existingDispatched;
        }
        throw new TinaError(
          'CONFLICT',
          `Cannot append dispatched event to completed item ${input.itemId}; reopen the item first`,
        );
      }
    }

    if (input.kind === 'deliverable') {
      const workerId =
        typeof input.metadata?.['workerId'] === 'string'
          ? input.metadata['workerId'].trim()
          : '';
      if (workerId) {
        const existingEvents = this.listItemEvents(input.itemId);
        const duplicate = existingEvents.find(
          (ev) =>
            ev.kind === 'deliverable' &&
            ev.metadata?.['workerId'] === workerId,
        );
        if (duplicate) {
          return duplicate;
        }
      }
    }

    const id = input.id ?? makeId('ievt');
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.db
      .insert(itemEvents)
      .values({
        id,
        itemId: input.itemId,
        kind: input.kind,
        authorRole: input.authorRole ?? 'system',
        authorBotId: resolvedAuthorBotId,
        linkedSessionId: resolvedLinkedSessionId,
        content: input.content,
        metadataJson:
          input.metadata !== undefined && input.metadata !== null
            ? JSON.stringify(input.metadata)
            : null,
        createdAt,
      })
      .run();

    const row = this.db.select().from(itemEvents).where(eq(itemEvents.id, id)).get();
    if (!row) {
      throw new TinaError('INTERNAL_ERROR', 'Failed to load created item event');
    }
    return mapItemEvent(row);
  }

  listItemEvents(itemId: string): ItemEvent[] {
    return this.db
      .select()
      .from(itemEvents)
      .where(eq(itemEvents.itemId, itemId))
      .orderBy(asc(itemEvents.createdAt), sql`rowid ASC`)
      .all()
      .map(mapItemEvent);
  }

  listItemEventAttachmentPaths(): string[] {
    const rows = this.db
      .select({ metadataJson: itemEvents.metadataJson })
      .from(itemEvents)
      .where(isNotNull(itemEvents.metadataJson))
      .all();

    const paths: string[] = [];
    for (const row of rows) {
      if (!row.metadataJson) continue;
      const meta = safeJsonParse<Record<string, unknown> | null>(row.metadataJson, null);
      const attachments = meta?.['attachments'];
      if (!Array.isArray(attachments)) continue;
      for (const att of attachments) {
        if (
          att &&
          typeof att === 'object' &&
          typeof (att as { path?: unknown }).path === 'string'
        ) {
          const p = (att as { path: string }).path.trim();
          if (p) paths.push(p);
        }
      }
    }
    return paths;
  }

  // ---------------------------------------------------------------------------
  // Sessions (deterministic primary session per (bot_id, item_id))
  // ---------------------------------------------------------------------------

  upsertPrimarySession(
    botId: string,
    itemId: string,
    options?: {
      projectId?: string | null;
      title?: string | null;
      harnessId?: HarnessId | null;
      modelId?: string | null;
      thinkingLevel?: ThinkingLevel;
      worktreePath?: string | null;
      branchName?: string | null;
      repoPath?: string | null;
      baseRef?: string | null;
    },
  ): { session: Session; created: boolean } {
    const bot = this.getBot(botId);
    if (!bot) throw new TinaError('NOT_FOUND', `Bot not found: ${botId}`);
    const item = this.getItem(itemId);
    if (!item) throw new TinaError('NOT_FOUND', `Item not found: ${itemId}`);

    const candidateId = makeId('sess');
    const now = new Date().toISOString();
    const jsonlPath = path.join(this.transcriptsDir, `${candidateId}.jsonl`);

    const insertResult = this.db
      .insert(sessions)
      .values({
        id: candidateId,
        botId,
        itemId,
        projectId: options?.projectId ?? item.projectId ?? null,
        kind: 'item_primary',
        title: options?.title ?? `${bot.name} · ${item.title}`,
        harnessId: options?.harnessId ?? bot.defaultHarnessId ?? 'mock',
        modelId: options?.modelId ?? bot.defaultModelId ?? null,
        thinkingLevel: options?.thinkingLevel ?? bot.defaultThinkingLevel ?? 'medium',
        worktreePath: options?.worktreePath ?? null,
        branchName: options?.branchName ?? null,
        repoPath: options?.repoPath ?? null,
        baseRef: options?.baseRef ?? null,
        jsonlPath,
        parentSessionId: null,
        forkFromTurnId: null,
        externalSessionId: null,
        handoffSummary: null,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: null,
      })
      .onConflictDoNothing()
      .run();

    const row = this.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.botId, botId),
          eq(sessions.itemId, itemId),
          eq(sessions.kind, 'item_primary'),
          isNotNull(sessions.itemId),
        ),
      )
      .get();

    if (!row) {
      throw new TinaError(
        'INTERNAL_ERROR',
        `Failed to resolve primary session for (${botId}, ${itemId})`,
      );
    }

    return {
      session: mapSession(row),
      created: insertResult.changes > 0,
    };
  }

  createSession(input: {
    id?: string;
    botId: string;
    itemId?: string | null;
    projectId?: string | null;
    kind: SessionKind;
    title?: string | null;
    harnessId?: HarnessId | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel;
    worktreePath?: string | null;
    branchName?: string | null;
    repoPath?: string | null;
    baseRef?: string | null;
    parentSessionId?: string | null;
    forkFromTurnId?: string | null;
    externalSessionId?: string | null;
    handoffSummary?: string | null;
  }): Session {
    const id = input.id ?? makeId('sess');
    const now = new Date().toISOString();
    const jsonlPath = path.join(this.transcriptsDir, `${id}.jsonl`);

    this.db
      .insert(sessions)
      .values({
        id,
        botId: input.botId,
        itemId: input.itemId ?? null,
        projectId: input.projectId ?? null,
        kind: input.kind,
        title: input.title ?? null,
        harnessId: input.harnessId ?? null,
        modelId: input.modelId ?? null,
        thinkingLevel: input.thinkingLevel ?? 'medium',
        worktreePath: input.worktreePath ?? null,
        branchName: input.branchName ?? null,
        repoPath: input.repoPath ?? null,
        baseRef: input.baseRef ?? null,
        jsonlPath,
        parentSessionId: input.parentSessionId ?? null,
        forkFromTurnId: input.forkFromTurnId ?? null,
        externalSessionId: input.externalSessionId ?? null,
        handoffSummary: input.handoffSummary ?? null,
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        lastActivityAt: now,
        archivedAt: null,
      })
      .run();

    const row = this.db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created session');
    return mapSession(row);
  }

  getSession(sessionId: string): Session | null {
    const row = this.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get();
    return row ? mapSession(row) : null;
  }

  listSessions(filter?: {
    botId?: string;
    itemId?: string;
    includeArchived?: boolean;
    kind?: SessionKind;
  }): Session[] {
    const conditions = [];
    if (filter?.botId) conditions.push(eq(sessions.botId, filter.botId));
    if (filter?.itemId) conditions.push(eq(sessions.itemId, filter.itemId));
    if (filter?.kind) conditions.push(eq(sessions.kind, filter.kind));
    if (filter?.includeArchived === false) {
      conditions.push(ne(sessions.status, 'archived'));
    }

    const query =
      conditions.length > 0
        ? this.db
            .select()
            .from(sessions)
            .where(and(...conditions))
            .orderBy(desc(sessions.updatedAt))
        : this.db.select().from(sessions).orderBy(desc(sessions.updatedAt));

    return query.all().map(mapSession);
  }

  updateSession(input: {
    sessionId: string;
    title?: string | null;
    harnessId?: HarnessId | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel;
    worktreePath?: string | null;
    branchName?: string | null;
    repoPath?: string | null;
    baseRef?: string | null;
    externalSessionId?: string | null;
    handoffSummary?: string | null;
    status?: SessionStatus;
    lastActivityAt?: string | null;
    archivedAt?: string | null;
  }): Session {
    const existing = this.getSession(input.sessionId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Session not found: ${input.sessionId}`);
    }

    let nextTitle: string | null | undefined = input.title;
    if (typeof input.title === 'string') {
      const trimmed = input.title.trim();
      if (trimmed.length === 0) {
        throw new TinaError('VALIDATION_ERROR', 'Session title cannot be empty');
      }
      nextTitle = trimmed;
    }

    const now = new Date().toISOString();
    const nextStatus = input.status ?? existing.status;
    const nextArchivedAt =
      input.archivedAt !== undefined
        ? input.archivedAt
        : nextStatus === 'archived'
          ? existing.archivedAt ?? now
          : existing.archivedAt ?? null;

    this.db
      .update(sessions)
      .set({
        title: nextTitle === undefined ? existing.title : nextTitle,
        harnessId:
          input.harnessId === undefined ? existing.harnessId : input.harnessId,
        modelId: input.modelId === undefined ? existing.modelId : input.modelId,
        thinkingLevel: input.thinkingLevel ?? existing.thinkingLevel,
        worktreePath:
          input.worktreePath === undefined
            ? existing.worktreePath
            : input.worktreePath,
        branchName:
          input.branchName === undefined ? existing.branchName : input.branchName,
        repoPath: input.repoPath === undefined ? existing.repoPath ?? null : input.repoPath,
        baseRef: input.baseRef === undefined ? existing.baseRef ?? null : input.baseRef,
        externalSessionId:
          input.externalSessionId === undefined
            ? existing.externalSessionId
            : input.externalSessionId,
        handoffSummary:
          input.handoffSummary === undefined
            ? existing.handoffSummary ?? null
            : input.handoffSummary,
        status: nextStatus,
        lastActivityAt:
          input.lastActivityAt === undefined
            ? existing.lastActivityAt
            : input.lastActivityAt,
        archivedAt: nextArchivedAt,
        updatedAt: now,
      })
      .where(eq(sessions.id, input.sessionId))
      .run();

    const updated = this.getSession(input.sessionId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated session');
    return updated;
  }

  deleteSession(sessionId: string): boolean {
    const res = this.db.delete(sessions).where(eq(sessions.id, sessionId)).run();
    return res.changes > 0;
  }

  clearWorktreeReferences(worktreePaths: readonly string[]): {
    updatedSessions: Session[];
    updatedWorkerCount: number;
  } {
    const normalizedTargets = new Set<string>();
    for (const raw of worktreePaths) {
      if (!raw || !raw.trim()) continue;
      normalizedTargets.add(raw);
      normalizedTargets.add(path.resolve(raw));
    }
    if (normalizedTargets.size === 0) {
      return { updatedSessions: [], updatedWorkerCount: 0 };
    }

    const now = new Date().toISOString();
    const updatedSessions: Session[] = [];
    const allSessions = this.listSessions({ includeArchived: true });
    for (const sess of allSessions) {
      if (!sess.worktreePath) continue;
      if (
        normalizedTargets.has(sess.worktreePath) ||
        normalizedTargets.has(path.resolve(sess.worktreePath))
      ) {
        this.db
          .update(sessions)
          .set({
            worktreePath: null,
            branchName: null,
            updatedAt: now,
          })
          .where(eq(sessions.id, sess.id))
          .run();
        const refreshed = this.getSession(sess.id);
        if (refreshed) updatedSessions.push(refreshed);
      }
    }

    let updatedWorkerCount = 0;
    const allWorkers = this.listWorkers();
    for (const wrk of allWorkers) {
      if (!wrk.worktreePath) continue;
      if (
        normalizedTargets.has(wrk.worktreePath) ||
        normalizedTargets.has(path.resolve(wrk.worktreePath))
      ) {
        this.db
          .update(workers)
          .set({
            worktreePath: null,
            branchName: null,
          })
          .where(eq(workers.id, wrk.id))
          .run();
        updatedWorkerCount += 1;
      }
    }

    return { updatedSessions, updatedWorkerCount };
  }

  // ---------------------------------------------------------------------------
  // Workers
  // ---------------------------------------------------------------------------

  createWorker(input: {
    id?: string;
    sessionId: string;
    botId: string;
    itemId?: string | null;
    harnessId: HarnessId;
    modelId?: string | null;
    pid?: number | null;
    worktreePath?: string | null;
    branchName?: string | null;
    repoPath?: string | null;
    baseRef?: string | null;
    status?: WorkerStatus;
  }): Worker {
    const id = input.id ?? makeId('wrk');
    const now = new Date().toISOString();

    this.db
      .insert(workers)
      .values({
        id,
        sessionId: input.sessionId,
        botId: input.botId,
        itemId: input.itemId ?? null,
        harnessId: input.harnessId,
        modelId: input.modelId ?? null,
        pid: input.pid ?? null,
        worktreePath: input.worktreePath ?? null,
        branchName: input.branchName ?? null,
        repoPath: input.repoPath ?? null,
        baseRef: input.baseRef ?? null,
        status: input.status ?? 'running',
        startedAt: now,
        finishedAt: null,
        durationMs: null,
        exitCode: null,
        errorMessage: null,
      })
      .run();

    const row = this.db.select().from(workers).where(eq(workers.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created worker');
    return mapWorker(row);
  }

  getWorker(workerId: string): Worker | null {
    const row = this.db.select().from(workers).where(eq(workers.id, workerId)).get();
    return row ? mapWorker(row) : null;
  }

  listWorkers(filter?: { sessionId?: string; status?: WorkerStatus }): Worker[] {
    const conditions = [];
    if (filter?.sessionId) conditions.push(eq(workers.sessionId, filter.sessionId));
    if (filter?.status) conditions.push(eq(workers.status, filter.status));

    const query =
      conditions.length > 0
        ? this.db
            .select()
            .from(workers)
            .where(and(...conditions))
            .orderBy(desc(workers.startedAt))
        : this.db.select().from(workers).orderBy(desc(workers.startedAt));

    return query.all().map(mapWorker);
  }

  updateWorker(input: {
    workerId: string;
    pid?: number | null;
    worktreePath?: string | null;
    branchName?: string | null;
    repoPath?: string | null;
    baseRef?: string | null;
    status?: WorkerStatus;
    finishedAt?: string | null;
    durationMs?: number | null;
    exitCode?: number | null;
    errorMessage?: string | null;
  }): Worker {
    const existing = this.getWorker(input.workerId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Worker not found: ${input.workerId}`);
    }

    const finishedAt =
      input.finishedAt === undefined ? existing.finishedAt : input.finishedAt;
    const computedDuration =
      input.durationMs !== undefined
        ? input.durationMs
        : finishedAt
          ? Math.max(0, Date.parse(finishedAt) - Date.parse(existing.startedAt))
          : existing.durationMs;

    this.db
      .update(workers)
      .set({
        pid: input.pid === undefined ? existing.pid : input.pid,
        worktreePath:
          input.worktreePath === undefined ? existing.worktreePath : input.worktreePath,
        branchName:
          input.branchName === undefined ? existing.branchName ?? null : input.branchName,
        repoPath: input.repoPath === undefined ? existing.repoPath ?? null : input.repoPath,
        baseRef: input.baseRef === undefined ? existing.baseRef ?? null : input.baseRef,
        status: input.status ?? existing.status,
        finishedAt,
        durationMs: computedDuration,
        exitCode: input.exitCode === undefined ? existing.exitCode : input.exitCode,
        errorMessage:
          input.errorMessage === undefined
            ? existing.errorMessage
            : input.errorMessage,
      })
      .where(eq(workers.id, input.workerId))
      .run();

    const updated = this.getWorker(input.workerId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated worker');
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Bot Hops
  // ---------------------------------------------------------------------------

  createBotHop(input: {
    id?: string;
    itemId: string;
    fromBotId: string;
    toBotId: string;
    fromSessionId: string;
    toSessionId?: string | null;
    hopDepth: number;
    tokensUsed?: number;
    cumulativeTokens: number;
    reason: string;
    status?: BotHopStatus;
    approvalId?: string | null;
  }): BotHop {
    const id = input.id ?? makeId('hop');
    const now = new Date().toISOString();

    this.db
      .insert(botHops)
      .values({
        id,
        itemId: input.itemId,
        fromBotId: input.fromBotId,
        toBotId: input.toBotId,
        fromSessionId: input.fromSessionId,
        toSessionId: input.toSessionId ?? null,
        hopDepth: input.hopDepth,
        tokensUsed: input.tokensUsed ?? 0,
        cumulativeTokens: input.cumulativeTokens,
        reason: input.reason,
        status: input.status ?? 'pending',
        approvalId: input.approvalId ?? null,
        createdAt: now,
        resolvedAt: null,
      })
      .run();

    const row = this.db.select().from(botHops).where(eq(botHops.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created bot hop');
    return mapBotHop(row);
  }

  updateBotHop(input: {
    hopId: string;
    toSessionId?: string | null;
    tokensUsed?: number;
    cumulativeTokens?: number;
    status?: BotHopStatus;
    approvalId?: string | null;
    resolvedAt?: string | null;
  }): BotHop {
    const existing = this.db
      .select()
      .from(botHops)
      .where(eq(botHops.id, input.hopId))
      .get();
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Bot hop not found: ${input.hopId}`);
    }

    this.db
      .update(botHops)
      .set({
        toSessionId:
          input.toSessionId === undefined ? existing.toSessionId : input.toSessionId,
        tokensUsed: input.tokensUsed ?? existing.tokensUsed,
        cumulativeTokens: input.cumulativeTokens ?? existing.cumulativeTokens,
        status: input.status ?? existing.status,
        approvalId:
          input.approvalId === undefined ? existing.approvalId : input.approvalId,
        resolvedAt:
          input.resolvedAt === undefined ? existing.resolvedAt : input.resolvedAt,
      })
      .where(eq(botHops.id, input.hopId))
      .run();

    const updated = this.db
      .select()
      .from(botHops)
      .where(eq(botHops.id, input.hopId))
      .get();
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated bot hop');
    return mapBotHop(updated);
  }

  listBotHops(itemId?: string): BotHop[] {
    const query = itemId
      ? this.db
          .select()
          .from(botHops)
          .where(eq(botHops.itemId, itemId))
          .orderBy(asc(botHops.createdAt))
      : this.db.select().from(botHops).orderBy(asc(botHops.createdAt));

    return query.all().map(mapBotHop);
  }

  getItemHopStats(itemId: string): {
    completedOrActiveHops: number;
    totalHops: number;
    hopTokens: number;
    ledgerTokens: number;
    effectiveTokens: number;
  } {
    const hops = this.listBotHops(itemId);
    const completedOrActiveHops = hops.filter(
      (h) => h.status !== 'tripped' && h.status !== 'cancelled',
    ).length;
    const hopTokens = hops.reduce((sum, h) => sum + h.tokensUsed, 0);
    const usage = this.getUsageSummary({ itemId });
    const ledgerTokens = usage.totalTokens;

    return {
      completedOrActiveHops,
      totalHops: hops.length,
      hopTokens,
      ledgerTokens,
      effectiveTokens: Math.max(hopTokens, ledgerTokens),
    };
  }

  // ---------------------------------------------------------------------------
  // Approvals (Needs you cards)
  // ---------------------------------------------------------------------------

  createApproval(input: {
    id?: string;
    itemId: string;
    sessionId?: string | null;
    botId?: string;
    kind?: ApprovalKind;
    title: string;
    prompt: string;
    options: ApprovalOption[];
    recommendedOptionId?: string | null;
    selectionMode?: ApprovalSelectionMode;
    metadata?: Record<string, unknown> | null;
  }): Approval {
    const item = this.getItem(input.itemId);
    if (!item) {
      throw new TinaError('NOT_FOUND', `Item not found: ${input.itemId}`);
    }

    const id = input.id ?? makeId('appr');
    const now = new Date().toISOString();

    this.db
      .insert(approvals)
      .values({
        id,
        itemId: input.itemId,
        sessionId: input.sessionId ?? null,
        botId: input.botId ?? TINA_SYSTEM_BOT_ID,
        kind: input.kind ?? 'decision',
        title: input.title,
        prompt: input.prompt,
        optionsJson: JSON.stringify(input.options),
        recommendedOptionId: input.recommendedOptionId ?? null,
        selectionMode: input.selectionMode ?? 'single',
        selectedOptionId: null,
        selectedOptionIdsJson: '[]',
        userNote: null,
        status: 'pending',
        metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
        createdAt: now,
        resolvedAt: null,
      })
      .run();

    const row = this.db.select().from(approvals).where(eq(approvals.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created approval');
    return mapApproval(row);
  }

  getApproval(approvalId: string): Approval | null {
    const row = this.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId))
      .get();
    return row ? mapApproval(row) : null;
  }

  listApprovals(filter?: { itemId?: string; status?: ApprovalStatus }): Approval[] {
    const conditions = [];
    if (filter?.itemId) conditions.push(eq(approvals.itemId, filter.itemId));
    if (filter?.status) conditions.push(eq(approvals.status, filter.status));

    const query =
      conditions.length > 0
        ? this.db
            .select()
            .from(approvals)
            .where(and(...conditions))
            .orderBy(desc(approvals.createdAt))
        : this.db.select().from(approvals).orderBy(desc(approvals.createdAt));

    return query.all().map(mapApproval);
  }

  resolveApproval(input: {
    approvalId: string;
    selectedOptionId?: string;
    selectedOptionIds?: string[];
    userNote?: string | null;
  }): Approval {
    const existing = this.getApproval(input.approvalId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Approval not found: ${input.approvalId}`);
    }
    if (existing.status !== 'pending') {
      throw new TinaError(
        'CONFLICT',
        `Approval ${input.approvalId} is already ${existing.status}`,
      );
    }

    const selectedIds =
      input.selectedOptionIds && input.selectedOptionIds.length > 0
        ? input.selectedOptionIds
        : input.selectedOptionId
          ? [input.selectedOptionId]
          : [];

    if (existing.selectionMode === 'single' && selectedIds.length > 1) {
      throw new TinaError(
        'VALIDATION_ERROR',
        `Approval ${input.approvalId} only accepts a single selection`,
      );
    }

    const now = new Date().toISOString();
    this.db
      .update(approvals)
      .set({
        selectedOptionId: selectedIds[0] ?? null,
        selectedOptionIdsJson: JSON.stringify(selectedIds),
        userNote: input.userNote ?? null,
        status: 'resolved',
        resolvedAt: now,
      })
      .where(eq(approvals.id, input.approvalId))
      .run();

    const updated = this.getApproval(input.approvalId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load resolved approval');
    return updated;
  }

  cancelApproval(approvalId: string, reason?: string): Approval {
    const existing = this.getApproval(approvalId);
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Approval not found: ${approvalId}`);
    }
    const now = new Date().toISOString();
    this.db
      .update(approvals)
      .set({
        status: 'cancelled',
        userNote: reason ?? existing.userNote,
        resolvedAt: now,
      })
      .where(eq(approvals.id, approvalId))
      .run();

    const updated = this.getApproval(approvalId);
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load cancelled approval');
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Channels
  // ---------------------------------------------------------------------------

  createChannel(input: {
    id?: string;
    name: string;
    type: ChannelType;
    enabled?: boolean;
    configJson?: string;
    debounceMs?: number;
  }): Channel {
    const id = input.id ?? makeId('chn');
    const now = new Date().toISOString();
    const enabled = input.enabled ?? true;
    const initialStatus: ChannelStatus =
      input.type === 'webhook' && enabled ? 'connected' : 'disconnected';

    this.db
      .insert(channels)
      .values({
        id,
        name: input.name,
        type: input.type,
        enabled,
        configJson: input.configJson ?? '{}',
        debounceMs: input.debounceMs ?? DEFAULT_CHANNEL_DEBOUNCE_MS,
        status: initialStatus,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const row = this.db.select().from(channels).where(eq(channels.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created channel');
    return mapChannel(row);
  }

  getChannel(channelId: string): Channel | null {
    const row = this.db
      .select()
      .from(channels)
      .where(eq(channels.id, channelId))
      .get();
    return row ? mapChannel(row) : null;
  }

  listChannels(): Channel[] {
    return this.db
      .select()
      .from(channels)
      .orderBy(asc(channels.name))
      .all()
      .map(mapChannel);
  }

  updateChannel(input: {
    channelId: string;
    name?: string;
    enabled?: boolean;
    configJson?: string;
    debounceMs?: number;
    status?: ChannelStatus;
    lastError?: string | null;
  }): Channel {
    const existing = this.db
      .select()
      .from(channels)
      .where(eq(channels.id, input.channelId))
      .get();
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Channel not found: ${input.channelId}`);
    }

    const mergedConfigJson =
      input.configJson !== undefined
        ? mergeChannelConfigPreservingSecrets(existing.configJson, input.configJson)
        : existing.configJson;

    const now = new Date().toISOString();
    this.db
      .update(channels)
      .set({
        name: input.name ?? existing.name,
        enabled: input.enabled ?? existing.enabled,
        configJson: mergedConfigJson,
        debounceMs: input.debounceMs ?? existing.debounceMs,
        status: input.status ?? existing.status,
        lastError: input.lastError === undefined ? existing.lastError : input.lastError,
        updatedAt: now,
      })
      .where(eq(channels.id, input.channelId))
      .run();

    const updated = this.db
      .select()
      .from(channels)
      .where(eq(channels.id, input.channelId))
      .get();
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated channel');
    return mapChannel(updated);
  }

  deleteChannel(channelId: string): boolean {
    const res = this.db.delete(channels).where(eq(channels.id, channelId)).run();
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Filter Rules
  // ---------------------------------------------------------------------------

  createFilterRule(input: {
    id?: string;
    channelId: string;
    name: string;
    priority?: number;
    enabled?: boolean;
    matchPattern?: string | null;
    senderAllowlistJson?: string | null;
    chatAllowlistJson?: string | null;
    action?: FilterRuleAction;
    targetBotId?: string | null;
  }): FilterRule {
    const trimmedName = typeof input.name === 'string' ? input.name.trim() : '';
    if (!trimmedName) {
      throw new TinaError('VALIDATION_ERROR', '过滤规则名称不能为空');
    }
    const trimmedPattern =
      typeof input.matchPattern === 'string' ? input.matchPattern.trim() : '';
    if (!trimmedPattern) {
      throw new TinaError('VALIDATION_ERROR', '过滤规则匹配表达式不能为空');
    }

    const nextAction = input.action ?? 'allow';
    const nextTargetBotId = input.targetBotId ?? null;
    const nextSenderAllowlist = input.senderAllowlistJson ?? null;
    const nextChatAllowlist = input.chatAllowlistJson ?? null;

    const existingRules = this.listFilterRules(input.channelId);
    const hasDuplicate = existingRules.some(
      (r) =>
        (r.matchPattern ?? '').trim() === trimmedPattern &&
        r.action === nextAction &&
        (r.targetBotId ?? null) === nextTargetBotId &&
        (r.senderAllowlistJson ?? null) === nextSenderAllowlist &&
        (r.chatAllowlistJson ?? null) === nextChatAllowlist,
    );
    if (hasDuplicate) {
      throw new TinaError('VALIDATION_ERROR', '同一渠道下已存在完全相同的过滤规则');
    }

    const id = input.id ?? makeId('flt');
    const now = new Date().toISOString();

    this.db
      .insert(filterRules)
      .values({
        id,
        channelId: input.channelId,
        name: trimmedName,
        priority: input.priority ?? 100,
        enabled: input.enabled ?? true,
        matchPattern: trimmedPattern,
        senderAllowlistJson: nextSenderAllowlist,
        chatAllowlistJson: nextChatAllowlist,
        action: nextAction,
        targetBotId: nextTargetBotId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const row = this.db
      .select()
      .from(filterRules)
      .where(eq(filterRules.id, id))
      .get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created filter rule');
    return mapFilterRule(row);
  }

  listFilterRules(channelId?: string): FilterRule[] {
    const query = channelId
      ? this.db
          .select()
          .from(filterRules)
          .where(eq(filterRules.channelId, channelId))
          .orderBy(asc(filterRules.priority))
      : this.db.select().from(filterRules).orderBy(asc(filterRules.priority));
    return query.all().map(mapFilterRule);
  }

  updateFilterRule(input: {
    filterRuleId: string;
    name?: string;
    priority?: number;
    enabled?: boolean;
    matchPattern?: string | null;
    senderAllowlistJson?: string | null;
    chatAllowlistJson?: string | null;
    action?: FilterRuleAction;
    targetBotId?: string | null;
  }): FilterRule {
    const existing = this.db
      .select()
      .from(filterRules)
      .where(eq(filterRules.id, input.filterRuleId))
      .get();
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Filter rule not found: ${input.filterRuleId}`);
    }

    const nextName =
      input.name === undefined ? existing.name : input.name.trim();
    if (!nextName) {
      throw new TinaError('VALIDATION_ERROR', '过滤规则名称不能为空');
    }

    const rawNextPattern =
      input.matchPattern === undefined ? existing.matchPattern : input.matchPattern;
    const nextPattern =
      typeof rawNextPattern === 'string' ? rawNextPattern.trim() : '';
    if (!nextPattern) {
      throw new TinaError('VALIDATION_ERROR', '过滤规则匹配表达式不能为空');
    }

    const nextAction = input.action ?? (existing.action as FilterRuleAction);
    const nextTargetBotId =
      input.targetBotId === undefined ? existing.targetBotId : input.targetBotId;
    const nextSenderAllowlist =
      input.senderAllowlistJson === undefined
        ? existing.senderAllowlistJson
        : input.senderAllowlistJson;
    const nextChatAllowlist =
      input.chatAllowlistJson === undefined
        ? existing.chatAllowlistJson
        : input.chatAllowlistJson;

    const siblingRules = this.listFilterRules(existing.channelId);
    const hasDuplicate = siblingRules.some(
      (r) =>
        r.id !== existing.id &&
        (r.matchPattern ?? '').trim() === nextPattern &&
        r.action === nextAction &&
        (r.targetBotId ?? null) === (nextTargetBotId ?? null) &&
        (r.senderAllowlistJson ?? null) === (nextSenderAllowlist ?? null) &&
        (r.chatAllowlistJson ?? null) === (nextChatAllowlist ?? null),
    );
    if (hasDuplicate) {
      throw new TinaError('VALIDATION_ERROR', '同一渠道下已存在完全相同的过滤规则');
    }

    const now = new Date().toISOString();
    this.db
      .update(filterRules)
      .set({
        name: nextName,
        priority: input.priority ?? existing.priority,
        enabled: input.enabled ?? existing.enabled,
        matchPattern: nextPattern,
        senderAllowlistJson: nextSenderAllowlist,
        chatAllowlistJson: nextChatAllowlist,
        action: nextAction,
        targetBotId: nextTargetBotId,
        updatedAt: now,
      })
      .where(eq(filterRules.id, input.filterRuleId))
      .run();

    const updated = this.db
      .select()
      .from(filterRules)
      .where(eq(filterRules.id, input.filterRuleId))
      .get();
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated filter rule');
    return mapFilterRule(updated);
  }

  deleteFilterRule(filterRuleId: string): boolean {
    const res = this.db
      .delete(filterRules)
      .where(eq(filterRules.id, filterRuleId))
      .run();
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Cron Jobs
  // ---------------------------------------------------------------------------

  createCronJob(input: {
    id?: string;
    name: string;
    scheduleExpr: string;
    timezone?: string;
    botId?: string;
    projectId?: string | null;
    promptTemplate: string;
    enabled?: boolean;
  }): CronJob {
    const id = input.id ?? makeId('cron');
    const now = new Date().toISOString();

    this.db
      .insert(cronJobs)
      .values({
        id,
        name: input.name,
        enabled: input.enabled ?? true,
        scheduleExpr: input.scheduleExpr,
        timezone: input.timezone ?? 'UTC',
        botId: input.botId ?? TINA_SYSTEM_BOT_ID,
        projectId: input.projectId ?? null,
        promptTemplate: input.promptTemplate,
        lastRunAt: null,
        nextRunAt: null,
        lastStatus: 'idle',
        lastError: null,
        lastSessionId: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const row = this.db.select().from(cronJobs).where(eq(cronJobs.id, id)).get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load created cron job');
    return mapCronJob(row);
  }

  getCronJob(cronJobId: string): CronJob | null {
    const row = this.db
      .select()
      .from(cronJobs)
      .where(eq(cronJobs.id, cronJobId))
      .get();
    return row ? mapCronJob(row) : null;
  }

  listCronJobs(): CronJob[] {
    return this.db
      .select()
      .from(cronJobs)
      .orderBy(asc(cronJobs.name))
      .all()
      .map(mapCronJob);
  }

  updateCronJob(input: {
    cronJobId: string;
    name?: string;
    scheduleExpr?: string;
    timezone?: string;
    botId?: string;
    projectId?: string | null;
    promptTemplate?: string;
    enabled?: boolean;
    lastRunAt?: string | null;
    nextRunAt?: string | null;
    lastStatus?: CronRunStatus;
    lastError?: string | null;
    lastSessionId?: string | null;
  }): CronJob {
    const existing = this.db
      .select()
      .from(cronJobs)
      .where(eq(cronJobs.id, input.cronJobId))
      .get();
    if (!existing) {
      throw new TinaError('NOT_FOUND', `Cron job not found: ${input.cronJobId}`);
    }

    const now = new Date().toISOString();
    this.db
      .update(cronJobs)
      .set({
        name: input.name ?? existing.name,
        scheduleExpr: input.scheduleExpr ?? existing.scheduleExpr,
        timezone: input.timezone ?? existing.timezone,
        botId: input.botId ?? existing.botId,
        projectId:
          input.projectId === undefined ? existing.projectId : input.projectId,
        promptTemplate: input.promptTemplate ?? existing.promptTemplate,
        enabled: input.enabled ?? existing.enabled,
        lastRunAt:
          input.lastRunAt === undefined ? existing.lastRunAt : input.lastRunAt,
        nextRunAt:
          input.nextRunAt === undefined ? existing.nextRunAt : input.nextRunAt,
        lastStatus: input.lastStatus ?? existing.lastStatus,
        lastError:
          input.lastError === undefined ? existing.lastError : input.lastError,
        lastSessionId:
          input.lastSessionId === undefined
            ? existing.lastSessionId
            : input.lastSessionId,
        updatedAt: now,
      })
      .where(eq(cronJobs.id, input.cronJobId))
      .run();

    const updated = this.db
      .select()
      .from(cronJobs)
      .where(eq(cronJobs.id, input.cronJobId))
      .get();
    if (!updated) throw new TinaError('INTERNAL_ERROR', 'Failed to load updated cron job');
    return mapCronJob(updated);
  }

  deleteCronJob(cronJobId: string): boolean {
    const res = this.db.delete(cronJobs).where(eq(cronJobs.id, cronJobId)).run();
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Usage Ledger
  // ---------------------------------------------------------------------------

  recordUsage(input: {
    id?: string;
    sessionId: string;
    workerId?: string | null;
    botId: string;
    itemId?: string | null;
    harnessId: HarnessId;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    estimatedCostUsd?: number;
    durationMs?: number;
  }): UsageLedgerEntry {
    const id = input.id ?? makeId('usg');
    const now = new Date().toISOString();

    this.db
      .insert(usageLedger)
      .values({
        id,
        sessionId: input.sessionId,
        workerId: input.workerId ?? null,
        botId: input.botId,
        itemId: input.itemId ?? null,
        harnessId: input.harnessId,
        modelId: input.modelId,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cacheReadTokens: input.cacheReadTokens ?? 0,
        cacheWriteTokens: input.cacheWriteTokens ?? 0,
        estimatedCostUsd: input.estimatedCostUsd ?? 0,
        durationMs: input.durationMs ?? 0,
        createdAt: now,
      })
      .run();

    const row = this.db
      .select()
      .from(usageLedger)
      .where(eq(usageLedger.id, id))
      .get();
    if (!row) throw new TinaError('INTERNAL_ERROR', 'Failed to load usage entry');
    return mapUsage(row);
  }

  getUsageSummary(filter?: {
    sessionId?: string;
    itemId?: string;
    botId?: string;
    since?: string;
  }): {
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCostUsd: number;
    entries: UsageLedgerEntry[];
  } {
    const conditions = [];
    if (filter?.sessionId) {
      conditions.push(eq(usageLedger.sessionId, filter.sessionId));
    }
    if (filter?.itemId) {
      conditions.push(eq(usageLedger.itemId, filter.itemId));
    }
    if (filter?.botId) {
      conditions.push(eq(usageLedger.botId, filter.botId));
    }
    if (filter?.since) {
      conditions.push(gte(usageLedger.createdAt, filter.since));
    }

    const query =
      conditions.length > 0
        ? this.db
            .select()
            .from(usageLedger)
            .where(and(...conditions))
            .orderBy(desc(usageLedger.createdAt))
        : this.db.select().from(usageLedger).orderBy(desc(usageLedger.createdAt));

    const entries = query.all().map(mapUsage);
    const totalInputTokens = entries.reduce((sum, e) => sum + e.inputTokens, 0);
    const totalOutputTokens = entries.reduce((sum, e) => sum + e.outputTokens, 0);
    const totalCostUsd = entries.reduce((sum, e) => sum + e.estimatedCostUsd, 0);

    return {
      totalInputTokens,
      totalOutputTokens,
      totalTokens: totalInputTokens + totalOutputTokens,
      totalCostUsd,
      entries,
    };
  }
}

const BOT_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function validateGuardrailInt(
  value: unknown,
  fieldName: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Invalid ${fieldName}: expected integer between ${min} and ${max}`,
    );
  }
  return value;
}

function parseStoredGuardrailInt(
  raw: string | null,
  min: number,
  max: number,
): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function validateBotName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new TinaError('VALIDATION_ERROR', 'Bot name cannot be empty or whitespace');
  }
  return name.trim();
}

function validateBotSlug(slug: unknown): string {
  if (typeof slug !== 'string') {
    throw new TinaError('VALIDATION_ERROR', 'Invalid bot slug: expected string');
  }
  const trimmed = slug.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !BOT_SLUG_PATTERN.test(trimmed)
  ) {
    throw new TinaError(
      'VALIDATION_ERROR',
      `Invalid bot slug "${slug}": must match /^[a-z0-9][a-z0-9_-]{0,63}$/`,
    );
  }
  return trimmed;
}

const CHANNEL_SECRET_KEYS = ['secret', 'appSecret'] as const;

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as Record<string, unknown>) };
    }
  } catch {
    // Ignore malformed JSON.
  }
  return {};
}

function isUnchangedOrPlaceholderSecret(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^[•*]+$/.test(trimmed) || trimmed === '[REDACTED]') return true;
  return false;
}

function mergeChannelConfigPreservingSecrets(
  existingConfigJson: string,
  incomingConfigJson: string,
): string {
  const existingCfg = parseJsonObject(existingConfigJson);
  const nextCfg = parseJsonObject(incomingConfigJson);

  for (const key of CHANNEL_SECRET_KEYS) {
    const clearFlagKey = key === 'secret' ? 'clearSecret' : 'clearAppSecret';
    if (nextCfg[clearFlagKey] === true) {
      delete nextCfg[key];
    } else if (isUnchangedOrPlaceholderSecret(nextCfg[key])) {
      const prev = existingCfg[key];
      if (typeof prev === 'string' && prev.trim().length > 0) {
        nextCfg[key] = prev;
      } else {
        delete nextCfg[key];
      }
    } else {
      nextCfg[key] = String(nextCfg[key]).trim();
    }
    delete nextCfg[clearFlagKey];
  }

  delete nextCfg['hasSecret'];
  delete nextCfg['hasAppSecret'];
  return JSON.stringify(nextCfg);
}

/**
 * Redacts plaintext channel credentials (`secret`, `appSecret`) before sending
 * a `Channel` object across RPC boundaries.
 */
export function redactChannelSecrets(channel: Channel): Channel {
  const cfg = parseJsonObject(channel.configJson);
  const hasSecret =
    typeof cfg['secret'] === 'string' && cfg['secret'].trim().length > 0;
  const hasAppSecret =
    typeof cfg['appSecret'] === 'string' && cfg['appSecret'].trim().length > 0;

  delete cfg['secret'];
  delete cfg['appSecret'];

  if (hasSecret) {
    cfg['hasSecret'] = true;
  } else if (channel.type === 'webhook') {
    cfg['hasSecret'] = false;
  }

  if (hasAppSecret) {
    cfg['hasAppSecret'] = true;
  } else if (channel.type === 'feishu_ws') {
    cfg['hasAppSecret'] = false;
  }

  return {
    ...channel,
    configJson: JSON.stringify(cfg),
  };
}

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function mapSqliteError(err: unknown, conflictMessage: string): Error {
  if (err instanceof Error && /UNIQUE constraint failed/i.test(err.message)) {
    return new TinaError('CONFLICT', conflictMessage);
  }
  return err instanceof Error ? err : new TinaError('INTERNAL_ERROR', String(err));
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.rootPath,
    defaultBranch: row.defaultBranch,
    gitRemote: row.gitRemote,
    contextPath: row.contextPath,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapBot(row: BotRow): Bot {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    role: row.role as BotRole,
    description: row.description,
    systemPrompt: row.systemPrompt ?? null,
    avatar: row.avatar,
    defaultHarnessId: row.defaultHarnessId as HarnessId | null,
    defaultModelId: row.defaultModelId,
    defaultThinkingLevel: row.defaultThinkingLevel as ThinkingLevel,
    soulPath: row.soulPath,
    memoryPath: row.memoryPath,
    maxHops: row.maxHops,
    tokenBudget: row.tokenBudget,
    isSystem: row.isSystem,
    isBuiltin: row.isSystem,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapItem(row: ItemRow): Item {
  return {
    id: row.id,
    projectId: row.projectId,
    title: row.title,
    summary: row.summary,
    status: row.status as ItemStatus,
    priority: row.priority as ItemPriority,
    ownerBotId: row.ownerBotId,
    assigneeBotId: row.assigneeBotId,
    parentItemId: row.parentItemId,
    sourceChannel: row.sourceChannel,
    sourceRef: row.sourceRef,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
  };
}

function mapItemEvent(row: ItemEventRow): ItemEvent {
  return {
    id: row.id,
    itemId: row.itemId,
    kind: row.kind as ItemEventKind,
    authorRole: row.authorRole as ItemEventAuthorRole,
    authorBotId: row.authorBotId ?? null,
    linkedSessionId: row.linkedSessionId ?? null,
    content: row.content,
    metadata: row.metadataJson
      ? safeJsonParse<Record<string, unknown> | null>(row.metadataJson, null)
      : null,
    createdAt: row.createdAt,
  };
}

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    botId: row.botId,
    itemId: row.itemId,
    projectId: row.projectId,
    kind: row.kind as SessionKind,
    title: row.title,
    harnessId: row.harnessId as HarnessId | null,
    modelId: row.modelId,
    thinkingLevel: row.thinkingLevel as ThinkingLevel,
    worktreePath: row.worktreePath,
    branchName: row.branchName,
    repoPath: row.repoPath,
    baseRef: row.baseRef,
    jsonlPath: row.jsonlPath,
    parentSessionId: row.parentSessionId,
    forkFromTurnId: row.forkFromTurnId,
    externalSessionId: row.externalSessionId,
    handoffSummary: row.handoffSummary,
    status: row.status as SessionStatus,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastActivityAt: row.lastActivityAt,
    archivedAt: row.archivedAt,
  };
}

function mapWorker(row: WorkerRow): Worker {
  return {
    id: row.id,
    sessionId: row.sessionId,
    botId: row.botId,
    itemId: row.itemId,
    harnessId: row.harnessId as HarnessId,
    modelId: row.modelId,
    pid: row.pid,
    worktreePath: row.worktreePath,
    branchName: row.branchName,
    repoPath: row.repoPath,
    baseRef: row.baseRef,
    status: row.status as WorkerStatus,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    durationMs: row.durationMs,
    exitCode: row.exitCode,
    errorMessage: row.errorMessage,
  };
}

function mapBotHop(row: BotHopRow): BotHop {
  return {
    id: row.id,
    itemId: row.itemId,
    fromBotId: row.fromBotId,
    toBotId: row.toBotId,
    fromSessionId: row.fromSessionId,
    toSessionId: row.toSessionId,
    hopDepth: row.hopDepth,
    tokensUsed: row.tokensUsed,
    cumulativeTokens: row.cumulativeTokens,
    reason: row.reason,
    status: row.status as BotHopStatus,
    approvalId: row.approvalId,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

function mapApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    itemId: row.itemId,
    sessionId: row.sessionId,
    botId: row.botId,
    kind: row.kind as ApprovalKind,
    title: row.title,
    prompt: row.prompt,
    options: safeJsonParse<ApprovalOption[]>(row.optionsJson, []),
    recommendedOptionId: row.recommendedOptionId,
    selectionMode: row.selectionMode as ApprovalSelectionMode,
    selectedOptionId: row.selectedOptionId,
    selectedOptionIds: safeJsonParse<string[]>(row.selectedOptionIdsJson, []),
    userNote: row.userNote,
    status: row.status as ApprovalStatus,
    metadata: row.metadataJson
      ? safeJsonParse<Record<string, unknown> | null>(row.metadataJson, null)
      : null,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

function mapChannel(row: ChannelRow): Channel {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ChannelType,
    enabled: row.enabled,
    configJson: row.configJson,
    debounceMs: row.debounceMs,
    status: row.status as ChannelStatus,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapFilterRule(row: FilterRuleRow): FilterRule {
  return {
    id: row.id,
    channelId: row.channelId,
    name: row.name,
    priority: row.priority,
    enabled: row.enabled,
    matchPattern: row.matchPattern,
    senderAllowlistJson: row.senderAllowlistJson,
    chatAllowlistJson: row.chatAllowlistJson,
    action: row.action as FilterRuleAction,
    targetBotId: row.targetBotId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapCronJob(row: CronJobRow): CronJob {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    scheduleExpr: row.scheduleExpr,
    timezone: row.timezone,
    botId: row.botId,
    projectId: row.projectId,
    promptTemplate: row.promptTemplate,
    lastRunAt: row.lastRunAt,
    nextRunAt: row.nextRunAt,
    lastStatus: row.lastStatus as CronRunStatus,
    lastError: row.lastError,
    lastSessionId: row.lastSessionId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapUsage(row: UsageLedgerRow): UsageLedgerEntry {
  return {
    id: row.id,
    sessionId: row.sessionId,
    workerId: row.workerId,
    botId: row.botId,
    itemId: row.itemId,
    harnessId: row.harnessId as HarnessId,
    modelId: row.modelId,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    estimatedCostUsd: row.estimatedCostUsd,
    durationMs: row.durationMs,
    createdAt: row.createdAt,
  };
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
