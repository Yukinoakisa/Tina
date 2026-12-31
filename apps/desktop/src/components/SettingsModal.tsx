import { useEffect, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Switch } from '@base-ui/react/switch';
import {
  Activity,
  BookmarkPlus,
  BookOpen,
  Clock,
  Cpu,
  Moon,
  Palette,
  Plus,
  RefreshCw,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import {
  TINA_SYSTEM_BOT_ID,
  type ChannelType,
  type FilterRuleAction,
  type MemoryLayer,
} from '@tina/core';
import { useTinaStore, type SettingsTabId } from '../store/useTinaStore.js';

const NAV_ITEMS: Array<{
  id: SettingsTabId;
  label: string;
  icon: typeof Palette;
}> = [
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'harnesses', label: 'Harnesses & Models', icon: Cpu },
  { id: 'memory', label: 'Three-Layer Memory', icon: BookOpen },
  { id: 'usage', label: 'Usage & Guardrails', icon: Activity },
  { id: 'automation', label: 'Automation & Channels', icon: Clock },
];

export function SettingsModal() {
  const {
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setSettingsTab,
    theme,
    setTheme,
    accent,
    setAccent,
    harnesses,
    scanHarnesses,
    bots,
    projects,
    usageSummary,
    cronJobs,
    channels,
    filterRules,
    readMemory,
    writeMemory,
    rememberRedline,
    forgetMemory,
    createCronJob,
    toggleCronJob,
    deleteCronJob,
    createChannel,
    toggleChannel,
    deleteChannel,
    createFilterRule,
    deleteFilterRule,
    refreshUsageAndAutomation,
  } = useTinaStore();

  const [scanning, setScanning] = useState(false);

  // Memory tab state
  const [memoryLayer, setMemoryLayer] = useState<MemoryLayer>('global');
  const [memoryBotSlug, setMemoryBotSlug] = useState<string>('tina');
  const [memoryProjectId, setMemoryProjectId] = useState<string>('');
  const [memoryPath, setMemoryPath] = useState<string>('');
  const [memoryContent, setMemoryContent] = useState<string>('');
  const [redlineInput, setRedlineInput] = useState<string>('');
  const [forgetInput, setForgetInput] = useState<string>('');

  // Cron form state
  const [cronName, setCronName] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5');
  const [cronPrompt, setCronPrompt] = useState('');

  // Channel & filter rule form state
  const [channelName, setChannelName] = useState('');
  const [channelType, setChannelType] = useState<ChannelType>('feishu_ws');
  const [channelConfig, setChannelConfig] = useState('{}');
  const [ruleChannelId, setRuleChannelId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleAction, setRuleAction] = useState<FilterRuleAction>('route_bot');

  useEffect(() => {
    if (settingsOpen && (settingsTab === 'usage' || settingsTab === 'automation')) {
      void refreshUsageAndAutomation();
    }
  }, [settingsOpen, settingsTab, refreshUsageAndAutomation]);

  useEffect(() => {
    if (channels.length > 0 && !ruleChannelId) {
      setRuleChannelId(channels[0]!.id);
    }
  }, [channels, ruleChannelId]);

  useEffect(() => {
    if (projects.length > 0 && !memoryProjectId) {
      setMemoryProjectId(projects[0]!.id);
    }
  }, [projects, memoryProjectId]);

  const loadSelectedMemory = async () => {
    if (memoryLayer === 'project' && !memoryProjectId) {
      setMemoryPath('');
      setMemoryContent('');
      return;
    }
    try {
      const proj = projects.find((p) => p.id === memoryProjectId);
      const res = await readMemory({
        layer: memoryLayer,
        botSlug: memoryBotSlug,
        ...(memoryLayer === 'project' && proj
          ? { projectId: proj.id, projectRoot: proj.rootPath }
          : {}),
      });
      setMemoryPath(res.path);
      setMemoryContent(res.content);
    } catch {
      setMemoryPath('');
      setMemoryContent('');
    }
  };

  useEffect(() => {
    if (settingsOpen && settingsTab === 'memory') {
      void loadSelectedMemory();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsOpen, settingsTab, memoryLayer, memoryBotSlug, memoryProjectId]);

  const handleRescan = async () => {
    setScanning(true);
    try {
      await scanHarnesses(true);
    } finally {
      setScanning(false);
    }
  };

  const handleSaveMemory = async () => {
    const proj = projects.find((p) => p.id === memoryProjectId);
    await writeMemory({
      layer: memoryLayer,
      content: memoryContent,
      botSlug: memoryBotSlug,
      ...(memoryLayer === 'project' && proj
        ? { projectId: proj.id, projectRoot: proj.rootPath }
        : {}),
    });
  };

  const handleQuickRemember = async () => {
    const text = redlineInput.trim();
    if (!text) return;
    const targetLayer: Exclude<MemoryLayer, 'bot_soul'> =
      memoryLayer === 'bot_soul' ? 'bot_memory' : memoryLayer;
    const proj = projects.find((p) => p.id === memoryProjectId);
    await rememberRedline({
      layer: targetLayer,
      text,
      botSlug: memoryBotSlug,
      ...(targetLayer === 'project' && proj
        ? { projectId: proj.id, projectRoot: proj.rootPath }
        : {}),
    });
    setRedlineInput('');
    await loadSelectedMemory();
  };

  const handleQuickForget = async () => {
    const q = forgetInput.trim();
    if (!q) return;
    const targetLayer: Exclude<MemoryLayer, 'bot_soul'> =
      memoryLayer === 'bot_soul' ? 'bot_memory' : memoryLayer;
    const proj = projects.find((p) => p.id === memoryProjectId);
    await forgetMemory({
      layer: targetLayer,
      query: q,
      botSlug: memoryBotSlug,
      ...(targetLayer === 'project' && proj
        ? { projectId: proj.id, projectRoot: proj.rootPath }
        : {}),
    });
    setForgetInput('');
    await loadSelectedMemory();
  };

  const handleAddCron = async () => {
    if (!cronName.trim() || !cronExpr.trim() || !cronPrompt.trim()) return;
    await createCronJob({
      name: cronName.trim(),
      scheduleExpr: cronExpr.trim(),
      botId: TINA_SYSTEM_BOT_ID,
      promptTemplate: cronPrompt.trim(),
      enabled: true,
    });
    setCronName('');
    setCronPrompt('');
  };

  const handleAddChannel = async () => {
    if (!channelName.trim()) return;
    await createChannel({
      name: channelName.trim(),
      type: channelType,
      enabled: true,
      configJson: channelConfig.trim() || '{}',
      debounceMs: 5000,
    });
    setChannelName('');
  };

  const handleAddFilterRule = async () => {
    if (!ruleChannelId || !ruleName.trim()) return;
    await createFilterRule({
      channelId: ruleChannelId,
      name: ruleName.trim(),
      matchPattern: rulePattern.trim() || undefined,
      action: ruleAction,
      targetBotId: TINA_SYSTEM_BOT_ID,
    });
    setRuleName('');
    setRulePattern('');
  };

  return (
    <Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[var(--scrim)] backdrop-blur-[2px]" />
        <Dialog.Popup
          data-testid="settings-modal"
          className="fixed left-1/2 top-1/2 z-50 flex h-[min(640px,86vh)] w-[min(860px,92vw)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[14px] bg-elevated text-ink shadow-[var(--shadow-popover)]"
        >
          {/* Left Settings Category Navigation */}
          <nav className="flex w-[210px] shrink-0 flex-col bg-sidebar p-3 select-none">
            <div className="px-2 pb-3 pt-1">
              <Dialog.Title className="text-[14px] font-semibold tracking-tight text-ink">
                Settings
              </Dialog.Title>
            </div>
            <div className="space-y-0.5">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = settingsTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSettingsTab(item.id)}
                    className={`flex h-8 w-full items-center gap-2 rounded-sm px-2.5 text-left text-[12.5px] transition-colors ${
                      active
                        ? 'bg-[var(--bg-active)] font-medium text-ink'
                        : 'text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                    }`}
                  >
                    <Icon size={15} strokeWidth={1.5} />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </nav>

          {/* Right Settings Form Area */}
          <div className="flex min-w-0 flex-1 flex-col bg-canvas">
            <div className="flex h-12 shrink-0 items-center justify-between px-6">
              <h2 className="text-[14px] font-semibold text-ink">
                {NAV_ITEMS.find((n) => n.id === settingsTab)?.label}
              </h2>
              <Dialog.Close
                aria-label="Close settings"
                className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
              >
                <X size={16} strokeWidth={1.5} />
              </Dialog.Close>
            </div>
            <div className="tina-inset-divider" />

            <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
              {/* 1. Appearance */}
              {settingsTab === 'appearance' && (
                <div className="space-y-5">
                  <div className="space-y-2.5">
                    <div className="text-[13px] font-medium text-ink">Theme</div>
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setTheme('light')}
                        aria-pressed={theme === 'light'}
                        className={`flex items-center gap-3 rounded-md bg-surface p-3.5 text-left shadow-[var(--shadow-card)] transition-all ${
                          theme === 'light' ? 'ring-2 ring-accent' : ''
                        }`}
                      >
                        <Sun size={16} strokeWidth={1.5} />
                        <div>
                          <div className="text-[13px] font-medium text-ink">
                            Warm Paper
                          </div>
                          <div className="text-[11.5px] text-ink-muted">
                            Light default palette
                          </div>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => setTheme('dark')}
                        aria-pressed={theme === 'dark'}
                        className={`flex items-center gap-3 rounded-md bg-surface p-3.5 text-left shadow-[var(--shadow-card)] transition-all ${
                          theme === 'dark' ? 'ring-2 ring-accent' : ''
                        }`}
                      >
                        <Moon size={16} strokeWidth={1.5} />
                        <div>
                          <div className="text-[13px] font-medium text-ink">
                            Graphite
                          </div>
                          <div className="text-[11.5px] text-ink-muted">
                            Low-glare dark workspace
                          </div>
                        </div>
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <div className="text-[13px] font-medium text-ink">Accent Palette</div>
                    <div className="grid grid-cols-2 gap-3">
                      <button
                        type="button"
                        onClick={() => setAccent('slate')}
                        aria-pressed={accent === 'slate'}
                        className={`flex items-center gap-3 rounded-md bg-surface p-3.5 text-left shadow-[var(--shadow-card)] transition-all ${
                          accent === 'slate' ? 'ring-2 ring-accent' : ''
                        }`}
                      >
                        <span className="h-4 w-4 rounded-full bg-[#2563EB]" />
                        <div>
                          <div className="text-[13px] font-medium text-ink">
                            Slate Blue
                          </div>
                          <div className="font-mono text-[11px] text-ink-muted">
                            #2563EB / #60A5FA
                          </div>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => setAccent('terracotta')}
                        aria-pressed={accent === 'terracotta'}
                        className={`flex items-center gap-3 rounded-md bg-surface p-3.5 text-left shadow-[var(--shadow-card)] transition-all ${
                          accent === 'terracotta' ? 'ring-2 ring-accent' : ''
                        }`}
                      >
                        <span className="h-4 w-4 rounded-full bg-[#C96442]" />
                        <div>
                          <div className="text-[13px] font-medium text-ink">
                            Terracotta
                          </div>
                          <div className="font-mono text-[11px] text-ink-muted">
                            #C96442 / #E07D5B
                          </div>
                        </div>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* 2. Harnesses & Models */}
              {settingsTab === 'harnesses' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <p className="text-[12.5px] text-ink-secondary">
                      Read-only local discovery of installed CLI harnesses and models.
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleRescan()}
                      disabled={scanning}
                      className="inline-flex items-center gap-1.5 rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)] disabled:opacity-50"
                    >
                      <RefreshCw
                        size={14}
                        strokeWidth={1.5}
                        className={scanning ? 'animate-spin' : ''}
                      />
                      <span>{scanning ? 'Scanning...' : 'Refresh scan'}</span>
                    </button>
                  </div>

                  <div className="space-y-2.5">
                    {harnesses.map((h) => (
                      <div
                        key={h.id}
                        className="rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)] space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-[13px] font-medium text-ink">
                              {h.name}
                            </span>
                            {h.version && (
                              <span className="rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[11px] text-ink-secondary">
                                {h.version}
                              </span>
                            )}
                          </div>
                          <span
                            className={`rounded-xs px-1.5 py-0.5 text-[11px] font-medium ${
                              h.available
                                ? 'bg-[var(--status-done-soft)] text-done'
                                : 'bg-[var(--status-waiting-soft)] text-ink-muted'
                            }`}
                          >
                            {h.available ? 'Available' : 'Not installed'}
                          </span>
                        </div>

                        {h.binaryPath && (
                          <div className="truncate font-mono text-[11.5px] text-ink-muted">
                            {h.binaryPath}
                          </div>
                        )}

                        {h.models.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {h.models.map((m) => (
                              <span
                                key={m.id}
                                className="rounded-xs bg-[var(--bg-surface-soft)] px-2 py-0.5 font-mono text-[11px] text-ink-secondary"
                              >
                                {m.displayName}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 3. Three-Layer Memory */}
              {settingsTab === 'memory' && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center gap-2">
                    {(
                      [
                        ['global', 'Global MEMORY.md'],
                        ['bot_soul', 'Bot SOUL.md'],
                        ['bot_memory', 'Bot MEMORY.md'],
                        ['project', 'Project context.md'],
                      ] as const
                    ).map(([layer, label]) => (
                      <button
                        key={layer}
                        type="button"
                        onClick={() => setMemoryLayer(layer)}
                        className={`rounded-sm px-2.5 py-1 text-[12px] transition-colors ${
                          memoryLayer === layer
                            ? 'bg-[var(--action-primary-bg)] font-medium text-[var(--action-primary-fg)]'
                            : 'bg-surface text-ink-secondary hover:text-ink shadow-[var(--shadow-card)]'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {(memoryLayer === 'bot_soul' || memoryLayer === 'bot_memory') && (
                    <select
                      aria-label="Select bot for memory"
                      value={memoryBotSlug}
                      onChange={(e) => setMemoryBotSlug(e.target.value)}
                      className="rounded-sm bg-surface px-2.5 py-1.5 text-[12.5px] text-ink shadow-[var(--shadow-card)]"
                    >
                      {bots.map((b) => (
                        <option key={b.id} value={b.slug}>
                          {b.name} ({b.slug})
                        </option>
                      ))}
                    </select>
                  )}

                  {memoryLayer === 'project' && (
                    <select
                      aria-label="Select project for memory"
                      value={memoryProjectId}
                      onChange={(e) => setMemoryProjectId(e.target.value)}
                      className="rounded-sm bg-surface px-2.5 py-1.5 text-[12.5px] text-ink shadow-[var(--shadow-card)]"
                    >
                      {projects.length === 0 ? (
                        <option value="">No registered projects</option>
                      ) : (
                        projects.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))
                      )}
                    </select>
                  )}

                  {memoryPath && (
                    <div className="truncate font-mono text-[11px] text-ink-muted">
                      {memoryPath}
                    </div>
                  )}

                  <textarea
                    value={memoryContent}
                    onChange={(e) => setMemoryContent(e.target.value)}
                    rows={8}
                    placeholder="# Markdown memory..."
                    className="w-full rounded-md bg-surface p-3 font-mono text-[12.5px] leading-relaxed text-ink shadow-[var(--shadow-card)] focus:outline-none"
                  />

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => void handleSaveMemory()}
                      className="rounded-sm bg-[var(--action-primary-bg)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--action-primary-fg)]"
                    >
                      Save Markdown
                    </button>
                  </div>

                  {/* One-click remember redline + forget */}
                  {memoryLayer !== 'bot_soul' && (
                    <div className="grid grid-cols-1 gap-2.5 rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]">
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={redlineInput}
                          onChange={(e) => setRedlineInput(e.target.value)}
                          placeholder="Add a durable redline (auto-dated & deduplicated)..."
                          className="flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleQuickRemember()}
                          className="inline-flex items-center gap-1 rounded-sm bg-[var(--action-primary-bg)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)]"
                        >
                          <BookmarkPlus size={14} strokeWidth={1.5} />
                          <span>Remember</span>
                        </button>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={forgetInput}
                          onChange={(e) => setForgetInput(e.target.value)}
                          placeholder="Delete entries matching keyword..."
                          className="flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleQuickForget()}
                          className="inline-flex items-center gap-1 rounded-sm bg-[var(--status-error-soft)] px-2.5 py-1.5 text-[12px] font-medium text-danger"
                        >
                          <Trash2 size={14} strokeWidth={1.5} />
                          <span>Forget</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* 4. Usage & Guardrails */}
              {settingsTab === 'usage' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-3 gap-3">
                    <div className="rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]">
                      <div className="text-[11.5px] text-ink-muted">Total Tokens</div>
                      <div className="mt-1 text-[18px] font-semibold tabular-nums text-ink">
                        {usageSummary.totalTokens.toLocaleString()}
                      </div>
                    </div>
                    <div className="rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]">
                      <div className="text-[11.5px] text-ink-muted">Input / Output</div>
                      <div className="mt-1 text-[14px] font-medium tabular-nums text-ink">
                        {usageSummary.totalInputTokens.toLocaleString()} /{' '}
                        {usageSummary.totalOutputTokens.toLocaleString()}
                      </div>
                    </div>
                    <div className="rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]">
                      <div className="text-[11.5px] text-ink-muted">Estimated Cost</div>
                      <div className="mt-1 text-[18px] font-semibold tabular-nums text-ink">
                        ${usageSummary.totalCostUsd.toFixed(4)}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="text-[13px] font-medium text-ink">
                      Cross-Bot Circuit Breaker Thresholds
                    </div>
                    <p className="text-[12px] text-ink-secondary">
                      Every cross-Bot invocation requires an Item ID. Exceeding max hops or token budget automatically trips a Needs you approval card inside that Item.
                    </p>
                    <div className="space-y-1.5">
                      {bots.map((bot) => (
                        <div
                          key={bot.id}
                          className="flex items-center justify-between rounded-md bg-surface px-3.5 py-2.5 text-[12.5px] shadow-[var(--shadow-card)]"
                        >
                          <span className="font-medium text-ink">{bot.name}</span>
                          <span className="tabular-nums font-mono text-[12px] text-ink-secondary">
                            max {bot.maxHops} hops · {bot.tokenBudget.toLocaleString()} tokens
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* 5. Automation & Message Proxy Channels */}
              {settingsTab === 'automation' && (
                <div className="space-y-6">
                  {/* Cron Jobs */}
                  <section className="space-y-3">
                    <div className="text-[13px] font-medium text-ink">
                      Scheduled Cron Jobs
                    </div>
                    <div className="grid grid-cols-1 gap-2 rounded-md bg-surface p-3 shadow-[var(--shadow-card)]">
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={cronName}
                          onChange={(e) => setCronName(e.target.value)}
                          placeholder="Job name (e.g. Morning Digest)"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <input
                          type="text"
                          value={cronExpr}
                          onChange={(e) => setCronExpr(e.target.value)}
                          placeholder="Cron expression"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12px] text-ink focus:outline-none"
                        />
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={cronPrompt}
                          onChange={(e) => setCronPrompt(e.target.value)}
                          placeholder="Prompt template..."
                          className="flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleAddCron()}
                          className="inline-flex items-center gap-1 rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)]"
                        >
                          <Plus size={14} strokeWidth={1.5} />
                          <span>Add</span>
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      {cronJobs.map((job) => (
                        <div
                          key={job.id}
                          className="flex items-center justify-between gap-3 rounded-md bg-surface px-3.5 py-2.5 shadow-[var(--shadow-card)]"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-ink">
                              {job.name}
                            </div>
                            <div className="truncate font-mono text-[11.5px] text-ink-muted">
                              {job.scheduleExpr} · {job.promptTemplate}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <Switch.Root
                              checked={job.enabled}
                              onCheckedChange={() => void toggleCronJob(job)}
                              aria-label={`Toggle ${job.name}`}
                              className={`relative h-5 w-9 rounded-full transition-colors ${
                                job.enabled ? 'bg-accent' : 'bg-[var(--bg-active)]'
                              }`}
                            >
                              <Switch.Thumb className="block h-4 w-4 translate-x-0.5 rounded-full bg-white transition-transform data-[checked]:translate-x-4" />
                            </Switch.Root>
                            <button
                              type="button"
                              onClick={() => void deleteCronJob(job.id)}
                              aria-label={`Delete ${job.name}`}
                              className="text-ink-muted hover:text-danger"
                            >
                              <Trash2 size={14} strokeWidth={1.5} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>

                  <div className="tina-inset-divider" />

                  {/* Message Proxy Channels */}
                  <section className="space-y-3">
                    <div className="text-[13px] font-medium text-ink">
                      Message Proxy Channels
                    </div>
                    <div className="grid grid-cols-1 gap-2 rounded-md bg-surface p-3 shadow-[var(--shadow-card)]">
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={channelName}
                          onChange={(e) => setChannelName(e.target.value)}
                          placeholder="Channel name"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <select
                          value={channelType}
                          onChange={(e) => setChannelType(e.target.value as ChannelType)}
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink focus:outline-none"
                        >
                          <option value="feishu_ws">Official Feishu OpenAPI WebSocket</option>
                          <option value="webhook">Generic Webhook</option>
                          <option value="local_cli">Local CLI Pipe</option>
                        </select>
                      </div>
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={channelConfig}
                          onChange={(e) => setChannelConfig(e.target.value)}
                          placeholder='JSON config (e.g. {"appId":"..."})'
                          className="flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12px] text-ink focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleAddChannel()}
                          className="inline-flex items-center gap-1 rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)]"
                        >
                          <Plus size={14} strokeWidth={1.5} />
                          <span>Add</span>
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      {channels.map((ch) => (
                        <div
                          key={ch.id}
                          className="flex items-center justify-between gap-3 rounded-md bg-surface px-3.5 py-2.5 shadow-[var(--shadow-card)]"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-ink">
                              {ch.name}
                            </div>
                            <div className="text-[11.5px] text-ink-muted">
                              {ch.type} · debounce {ch.debounceMs}ms · {ch.status}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <Switch.Root
                              checked={ch.enabled}
                              onCheckedChange={() => void toggleChannel(ch)}
                              aria-label={`Toggle ${ch.name}`}
                              className={`relative h-5 w-9 rounded-full transition-colors ${
                                ch.enabled ? 'bg-accent' : 'bg-[var(--bg-active)]'
                              }`}
                            >
                              <Switch.Thumb className="block h-4 w-4 translate-x-0.5 rounded-full bg-white transition-transform data-[checked]:translate-x-4" />
                            </Switch.Root>
                            <button
                              type="button"
                              onClick={() => void deleteChannel(ch.id)}
                              aria-label={`Delete ${ch.name}`}
                              className="text-ink-muted hover:text-danger"
                            >
                              <Trash2 size={14} strokeWidth={1.5} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>

                    {/* Pre-filter Rules */}
                    {channels.length > 0 && (
                      <div className="space-y-2 pt-2">
                        <div className="text-[12.5px] font-medium text-ink-secondary">
                          Deterministic Pre-Filter Rules
                        </div>
                        <div className="flex flex-wrap gap-2 rounded-md bg-surface p-3 shadow-[var(--shadow-card)]">
                          <select
                            value={ruleChannelId}
                            onChange={(e) => setRuleChannelId(e.target.value)}
                            className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[12px] text-ink"
                          >
                            {channels.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={ruleName}
                            onChange={(e) => setRuleName(e.target.value)}
                            placeholder="Rule name"
                            className="min-w-[110px] flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[12px] text-ink focus:outline-none"
                          />
                          <input
                            type="text"
                            value={rulePattern}
                            onChange={(e) => setRulePattern(e.target.value)}
                            placeholder="Regex / keyword"
                            className="min-w-[110px] flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 font-mono text-[12px] text-ink focus:outline-none"
                          />
                          <select
                            value={ruleAction}
                            onChange={(e) =>
                              setRuleAction(e.target.value as FilterRuleAction)
                            }
                            className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[12px] text-ink"
                          >
                            <option value="route_bot">Route to Bot</option>
                            <option value="create_item">Create Item</option>
                            <option value="allow">Allow</option>
                            <option value="drop">Drop</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => void handleAddFilterRule()}
                            className="rounded-sm bg-[var(--action-primary-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--action-primary-fg)]"
                          >
                            Add rule
                          </button>
                        </div>

                        {filterRules.map((rule) => (
                          <div
                            key={rule.id}
                            className="flex items-center justify-between rounded-sm bg-surface px-3 py-2 text-[12px] shadow-[var(--shadow-card)]"
                          >
                            <span className="truncate text-ink">
                              {rule.name}{' '}
                              <span className="font-mono text-ink-muted">
                                ({rule.action}
                                {rule.matchPattern ? `: ${rule.matchPattern}` : ''})
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={() => void deleteFilterRule(rule.id)}
                              className="text-ink-muted hover:text-danger"
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              )}
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
