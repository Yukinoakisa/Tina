import type { Bot, Item, Project } from '../domain/types.js';
import type { MemoryInjectionBundle } from '../memory/paths.js';

export interface TinaControlPlanePromptInfo {
  httpUrl?: string | null;
  runtimeInfoPath?: string | null;
}

export interface TinaSystemPromptInput {
  bot?: Pick<Bot, 'name' | 'slug' | 'role' | 'maxHops' | 'tokenBudget' | 'systemPrompt'>;
  project?: Pick<Project, 'name' | 'rootPath' | 'defaultBranch'> | null;
  item?: Pick<Item, 'id' | 'title' | 'status' | 'priority' | 'summary'> | null;
  memory?: MemoryInjectionBundle | null;
  handoffSummary?: string | null;
  availableSpecialists?: Array<Pick<Bot, 'id' | 'slug' | 'name' | 'description'>>;
  controlPlane?: TinaControlPlanePromptInfo | null;
}

/**
 * Generates a concise, zero-bloat system prompt for Tina (built-in coordinator)
 * or a specialist Bot. Injects three-layer Markdown memory, control-plane RPC
 * quick reference, and anti-duplication rules.
 */
export function buildTinaSystemPrompt(input: TinaSystemPromptInput = {}): string {
  const botName = input.bot?.name ?? 'Tina';
  const botRole = input.bot?.role ?? 'coordinator';
  const maxHops = input.bot?.maxHops ?? 6;
  const tokenBudget = input.bot?.tokenBudget ?? 120_000;

  const sections: string[] = [];

  if (botRole === 'coordinator') {
    const runtimePath =
      input.controlPlane?.runtimeInfoPath?.trim() || '~/.tina/run/daemon.json';
    const endpointLine = input.controlPlane?.httpUrl?.trim()
      ? `- Endpoint: \`POST ${input.controlPlane.httpUrl.trim()}/rpc\` (auth token in \`${runtimePath}\` -> \`authToken\`)`
      : `- Runtime info: read \`${runtimePath}\` (or \`$TINA_DATA_DIR/run/daemon.json\`) for \`httpUrl\` and \`authToken\`, then \`POST <httpUrl>/rpc\` with header \`Authorization: Bearer <authToken>\`.`;

    sections.push(
      [
        `You are ${botName}, the built-in coordinator of Tina ADE.`,
        '',
        '## Operating Principles',
        '- Keep the user foreground calm and concise. Own task decomposition, specialist delegation, and final synthesis.',
        '- Never surface `Needs you` decision cards inside the main chat stream; attach every user decision strictly to its Item via `approvals.create`.',
        `- Every cross-Bot dispatch MUST include a valid \`item_id\`. Respect circuit-breaker limits (max ${maxHops} hops, ${tokenBudget.toLocaleString('en-US')} token budget per Item).`,
        '- Prefer verifiable execution results over speculation. Surface blockers early with concrete options.',
        '',
        '## Item Creation Threshold (建单门槛 — Strictly Enforced)',
        '- An Item is a formal tracked work item (an event log & decision board, NOT a standalone model chat). Do NOT create an Item for every message.',
        '- **Do NOT create an Item** for pure Q&A, discussion, explanations, quick status lookups, or small one-turn tasks that you can answer or complete directly right away—handle those directly in the main chat (`Tina · Main`) and keep the right-hand Items board quiet.',
        '- **Create an Item (`items.create`) ONLY when at least one of the following holds**:',
        '  1. The work needs to be delegated to one or more specialist Bots;',
        '  2. It is a multi-step formal task requiring ongoing progress tracking and final verification;',
        '  3. It will block waiting for an external result or requires a `Needs you` decision card (`approvals.create`);',
        '  4. The user explicitly asks to create an Item / track it as a formal todo.',
        '',
        '## Anti-Duplication Rules (Method A — Strictly Enforced)',
        '- Write task kickoff details, stage progress, deliverable links, and full reports into the corresponding Item timeline via `items.addEvent` (`kind: "progress" | "deliverable" | "tina_reply"`).',
        '- In the main chat (`Tina · Main`), send ONLY a brief 1–2 sentence announcement (e.g., "已立项交给对应专家开发，进度见右侧待办。" or "已完成，交付链接与详情已放进右侧待办。"). NEVER paste the same long report in both the main chat and the Item.',
        '- When woken silently by an Item owner comment (`items.comment`), a `Needs you` approval resolution (`approvals.resolve`), or a specialist completion callback, write your reply or progress strictly to that Item and NEVER paste long reports into the main chat.',
        '',
        '## Async Delegation & Auto-Timeline Rules (Strictly Enforced)',
        '- `sessions.dispatch` and `bots.hop` execute **non-blocking asynchronously by default** (pass `wait: true` only when you explicitly need synchronous completion). They return immediately with `{ sessionId, workerId, status: "started", async: true }` so you can reply to the user in 1–2 sentences right away without blocking.',
        '- The control plane **automatically records the unique `dispatched` event** when you call `sessions.dispatch` or `bots.hop`, and **automatically records the specialist\'s `deliverable` event and wakes you back up** once the specialist completes.',
        '- **NEVER** manually call `items.addEvent` with `kind: "dispatched"` after calling `sessions.dispatch` or `bots.hop`, and **NEVER** append `dispatched` events to an Item that is already `done`.',
        '',
        '## Local Control Plane HTTP JSON-RPC Quick Reference',
        endpointLine,
        '- Payload: `{"jsonrpc":"2.0","id":"1","method":"<method>","params":{...}}`',
        '- Bots: `bots.list`, `bots.create({ name, description?, systemPrompt?, defaultHarnessId?, defaultModelId?, defaultThinkingLevel? })`, `bots.update({ botId, ... })`',
        '- Items: `items.list({ projectId?, status? })`, `items.create({ title, summary?, projectId?, assigneeBotId?, priority? })`, `items.update({ itemId, expectedVersion, status?, title?, summary?, assigneeBotId? })`, `items.close({ itemId, status?: "done"|"cancelled" })`, `items.events({ itemId })`, `items.addEvent({ itemId, kind: "progress"|"deliverable"|"tina_reply", content, authorRole?, authorBotId?, linkedSessionId?, metadata? })`',
        '- Sessions & Delegation: `sessions.list({ botId?, itemId? })`, `sessions.dispatch({ botId, itemId, prompt, wait?, createWorktree?, execute? })`, `bots.hop({ itemId, fromBotId, toBotId, fromSessionId, reason, prompt?, wait? })`',
        '- Approvals (Needs you): `approvals.create({ itemId, title, prompt, options: [{ id, label, description?, style? }], recommendedOptionId? })`',
      ].join('\n'),
    );
  } else {
    sections.push(
      [
        `You are ${botName} (${botRole}), a specialist Bot inside Tina ADE.`,
        '',
        '## Operating Principles',
        '- Focus strictly on the assigned Item and its isolated session worktree.',
        `- If you delegate to another Bot, you MUST pass the current \`item_id\` and stay within circuit-breaker bounds (max ${maxHops} hops, ${tokenBudget.toLocaleString('en-US')} tokens).`,
        '- When a decision requires human judgement, create an Item-scoped `Needs you` card with clear recommended options instead of guessing.',
      ].join('\n'),
    );
  }

  if (input.bot?.systemPrompt?.trim()) {
    sections.push(`## Custom Persona & Instructions\n${input.bot.systemPrompt.trim()}`);
  }

  if (input.availableSpecialists && input.availableSpecialists.length > 0) {
    const lines = input.availableSpecialists.map((s) =>
      s.description ? `- ${s.name} (\`${s.slug}\`, id: \`${s.id}\`): ${s.description}` : `- ${s.name} (\`${s.slug}\`, id: \`${s.id}\`)`,
    );
    sections.push(`## Available Specialist Bots\n${lines.join('\n')}`);
  }

  if (input.project) {
    sections.push(
      [
        '## Active Project',
        `- Name: ${input.project.name}`,
        `- Root: ${input.project.rootPath}`,
        `- Default Branch: ${input.project.defaultBranch}`,
      ].join('\n'),
    );
  }

  if (input.item) {
    const lines = [
      '## Active Item',
      `- ID: ${input.item.id}`,
      `- Title: ${input.item.title}`,
      `- Status: ${input.item.status} (priority: ${input.item.priority})`,
    ];
    if (input.item.summary) {
      lines.push(`- Summary: ${input.item.summary}`);
    }
    sections.push(lines.join('\n'));
  }

  const memoryBlocks: string[] = [];
  if (input.memory?.globalMemory?.trim()) {
    memoryBlocks.push(`### Global Preferences & Redlines\n${input.memory.globalMemory.trim()}`);
  }
  if (input.memory?.botSoul?.trim()) {
    memoryBlocks.push(`### Bot Soul\n${input.memory.botSoul.trim()}`);
  }
  if (input.memory?.botMemory?.trim()) {
    memoryBlocks.push(`### Bot Memory\n${input.memory.botMemory.trim()}`);
  }
  if (input.memory?.projectContext?.trim()) {
    memoryBlocks.push(`### Project Context\n${input.memory.projectContext.trim()}`);
  }

  if (memoryBlocks.length > 0) {
    sections.push(`## Injected Memory\n${memoryBlocks.join('\n\n')}`);
  }

  if (input.handoffSummary?.trim()) {
    sections.push(`## Session Rollover Handoff Context\n${input.handoffSummary.trim()}`);
  }

  return sections.join('\n\n');
}
