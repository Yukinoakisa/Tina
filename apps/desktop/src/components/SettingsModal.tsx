import { useEffect, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Switch } from '@base-ui/react/switch';
import {
  Activity,
  BookmarkPlus,
  BookOpen,
  Check,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Moon,
  Palette,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import {
  TINA_SYSTEM_BOT_ID,
  type Channel,
  type ChannelType,
  type CronJob,
  type FilterRuleAction,
  type IngressProcessResult,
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
  { id: 'cron', label: 'Cron Jobs', icon: Clock },
  { id: 'channels', label: 'Message Proxy', icon: Radio },
];

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
  'Asia/Tokyo',
];

function parseChannelCfg(configJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(configJson || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function SettingsModal() {
  const {
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setSettingsTab,
    daemonHttpUrl,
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
    ingressStats,
    readMemory,
    writeMemory,
    rememberRedline,
    forgetMemory,
    createCronJob,
    updateCronJob,
    toggleCronJob,
    deleteCronJob,
    triggerCronJob,
    createChannel,
    updateChannel,
    toggleChannel,
    deleteChannel,
    createFilterRule,
    deleteFilterRule,
    simulateIngressMessage,
    refreshUsageAndAutomation,
    setActiveSessionId,
    setSelectedItemId,
    notify,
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
  const [editingCronId, setEditingCronId] = useState<string | null>(null);
  const [cronName, setCronName] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5');
  const [cronTimezone, setCronTimezone] = useState('Asia/Shanghai');
  const [cronBotId, setCronBotId] = useState<string>(TINA_SYSTEM_BOT_ID);
  const [cronPrompt, setCronPrompt] = useState('');
  const [triggeringCronId, setTriggeringCronId] = useState<string | null>(null);

  // Channel form state
  const [editingChannelId, setEditingChannelId] = useState<string | null>(null);
  const [channelName, setChannelName] = useState('');
  const [channelType, setChannelType] = useState<ChannelType>('webhook');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [feishuAppId, setFeishuAppId] = useState('');
  const [feishuAppSecret, setFeishuAppSecret] = useState('');
  const [debounceEnabled, setDebounceEnabled] = useState(true);
  const [debounceMs, setDebounceMs] = useState('5000');
  const [allowMentionsBot, setAllowMentionsBot] = useState(true);
  const [blockedConversations, setBlockedConversations] = useState('');
  const [allowedConversations, setAllowedConversations] = useState('');
  const [blockedKeywords, setBlockedKeywords] = useState('');

  // Filter rule form state
  const [ruleChannelId, setRuleChannelId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleAction, setRuleAction] = useState<FilterRuleAction>('drop');

  // Simulator state
  const [simChannelId, setSimChannelId] = useState('');
  const [simSender, setSimSender] = useState('alex');
  const [simConversation, setSimConversation] = useState('team-eng');
  const [simText, setSimText] = useState('');
  const [simMentionsBot, setSimMentionsBot] = useState(true);
  const [simLoading, setSimLoading] = useState(false);
  const [simResult, setSimResult] = useState<IngressProcessResult | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);

  useEffect(() => {
    if (
      settingsOpen &&
      (settingsTab === 'usage' || settingsTab === 'cron' || settingsTab === 'channels')
    ) {
      void refreshUsageAndAutomation();
    }
  }, [settingsOpen, settingsTab, refreshUsageAndAutomation]);

  useEffect(() => {
    if (channels.length > 0) {
      if (!ruleChannelId || !channels.some((c) => c.id === ruleChannelId)) {
        setRuleChannelId(channels[0]!.id);
      }
      if (!simChannelId || !channels.some((c) => c.id === simChannelId)) {
        setSimChannelId(channels[0]!.id);
      }
    }
  }, [channels, ruleChannelId, simChannelId]);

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

  const resetCronForm = () => {
    setEditingCronId(null);
    setCronName('');
    setCronExpr('0 9 * * 1-5');
    setCronTimezone('Asia/Shanghai');
    setCronBotId(TINA_SYSTEM_BOT_ID);
    setCronPrompt('');
  };

  const handleSaveCron = async () => {
    if (!cronName.trim() || !cronExpr.trim() || !cronPrompt.trim()) return;
    if (editingCronId) {
      await updateCronJob({
        cronJobId: editingCronId,
        name: cronName.trim(),
        scheduleExpr: cronExpr.trim(),
        timezone: cronTimezone,
        botId: cronBotId,
        promptTemplate: cronPrompt.trim(),
      });
    } else {
      await createCronJob({
        name: cronName.trim(),
        scheduleExpr: cronExpr.trim(),
        timezone: cronTimezone,
        botId: cronBotId,
        promptTemplate: cronPrompt.trim(),
        enabled: true,
      });
    }
    resetCronForm();
  };

  const startEditCron = (job: CronJob) => {
    setEditingCronId(job.id);
    setCronName(job.name);
    setCronExpr(job.scheduleExpr);
    setCronTimezone(job.timezone || 'UTC');
    setCronBotId(job.botId);
    setCronPrompt(job.promptTemplate);
  };

  const handleTriggerCron = async (cronJobId: string) => {
    setTriggeringCronId(cronJobId);
    try {
      await triggerCronJob(cronJobId);
    } finally {
      setTriggeringCronId(null);
    }
  };

  const resetChannelForm = () => {
    setEditingChannelId(null);
    setChannelName('');
    setChannelType('webhook');
    setWebhookSecret('');
    setFeishuAppId('');
    setFeishuAppSecret('');
    setDebounceEnabled(true);
    setDebounceMs('5000');
    setAllowMentionsBot(true);
    setBlockedConversations('');
    setAllowedConversations('');
    setBlockedKeywords('');
  };

  const startEditChannel = (ch: Channel) => {
    const cfg = parseChannelCfg(ch.configJson);
    const toCsv = (val: unknown) => (Array.isArray(val) ? val.join(', ') : '');
    setEditingChannelId(ch.id);
    setChannelName(ch.name);
    setChannelType(ch.type);
    setWebhookSecret(typeof cfg['secret'] === 'string' ? cfg['secret'] : '');
    setFeishuAppId(typeof cfg['appId'] === 'string' ? cfg['appId'] : '');
    setFeishuAppSecret(typeof cfg['appSecret'] === 'string' ? cfg['appSecret'] : '');
    setDebounceEnabled(cfg['debounceEnabled'] !== false);
    setDebounceMs(String(ch.debounceMs ?? 5000));
    setAllowMentionsBot(cfg['allowMentionsBot'] !== false);
    setBlockedConversations(toCsv(cfg['blockedConversations']));
    setAllowedConversations(toCsv(cfg['allowedConversations']));
    setBlockedKeywords(toCsv(cfg['blockedKeywords']));
  };

  const handleSaveChannel = async () => {
    if (!channelName.trim()) return;
    const splitList = (raw: string) =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    const cfg: Record<string, unknown> = {
      debounceEnabled,
      allowMentionsBot,
      blockedConversations: splitList(blockedConversations),
      allowedConversations: splitList(allowedConversations),
      blockedKeywords: splitList(blockedKeywords),
    };
    if (channelType === 'webhook' && webhookSecret.trim()) {
      cfg['secret'] = webhookSecret.trim();
    }
    if (channelType === 'feishu_ws') {
      if (feishuAppId.trim()) cfg['appId'] = feishuAppId.trim();
      if (feishuAppSecret.trim()) cfg['appSecret'] = feishuAppSecret.trim();
      cfg['domain'] = 'feishu';
    }

    const parsedDebounce = Number.parseInt(debounceMs, 10);
    const safeDebounce = Number.isFinite(parsedDebounce) && parsedDebounce >= 0 ? parsedDebounce : 5000;

    if (editingChannelId) {
      await updateChannel({
        channelId: editingChannelId,
        name: channelName.trim(),
        configJson: JSON.stringify(cfg),
        debounceMs: safeDebounce,
      });
    } else {
      await createChannel({
        name: channelName.trim(),
        type: channelType,
        enabled: true,
        configJson: JSON.stringify(cfg),
        debounceMs: safeDebounce,
      });
    }
    resetChannelForm();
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

  const handleSimulateIngress = async () => {
    if (!simChannelId || !simText.trim()) return;
    setSimLoading(true);
    setCopiedDraft(false);
    try {
      const res = await simulateIngressMessage({
        channelId: simChannelId,
        conversationId: simConversation.trim() || 'sim-chat',
        conversationName: simConversation.trim() || 'Simulated Chat',
        senderId: simSender.trim() || 'sim-user',
        senderName: simSender.trim() || 'Tester',
        text: simText.trim(),
        mentionsBot: simMentionsBot,
        bypassDebounce: true,
      });
      if (res) {
        setSimResult(res);
      }
    } finally {
      setSimLoading(false);
    }
  };

  const handleCopyText = async (text: string, label: string, markDraft = false) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      if (markDraft) {
        setCopiedDraft(true);
      }
      notify(`Copied ${label}`, 'success');
    } catch {
      notify(`Unable to copy ${label}`, 'warning');
    }
  };

  return (
    <Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[var(--scrim)] backdrop-blur-[2px]" />
        <Dialog.Popup
          data-testid="settings-modal"
          className="fixed left-1/2 top-1/2 z-50 flex h-[min(680px,88vh)] w-[min(900px,94vw)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[14px] bg-elevated text-ink shadow-[var(--shadow-popover)]"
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

              {/* 5. Built-in Cron Jobs */}
              {settingsTab === 'cron' && (
                <div data-testid="settings-cron-panel" className="space-y-4">
                  <p className="text-[12.5px] text-ink-secondary">
                    Resident 5-field cron scheduler (`min hour dom month dow`) with IANA timezone conversion and one-click manual test execution.
                  </p>

                  <div className="grid grid-cols-1 gap-2.5 rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        aria-label="Cron job name"
                        value={cronName}
                        onChange={(e) => setCronName(e.target.value)}
                        placeholder="Job name (e.g. Morning Digest)"
                        className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                      />
                      <input
                        type="text"
                        aria-label="Cron schedule expression"
                        value={cronExpr}
                        onChange={(e) => setCronExpr(e.target.value)}
                        placeholder="0 9 * * 1-5"
                        className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12px] text-ink focus:outline-none"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        aria-label="Cron timezone"
                        value={cronTimezone}
                        onChange={(e) => setCronTimezone(e.target.value)}
                        className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12px] text-ink focus:outline-none"
                      >
                        {COMMON_TIMEZONES.map((tz) => (
                          <option key={tz} value={tz}>
                            {tz}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Cron target bot"
                        value={cronBotId}
                        onChange={(e) => setCronBotId(e.target.value)}
                        className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12px] text-ink focus:outline-none"
                      >
                        {bots.map((b) => (
                          <option key={b.id} value={b.id}>
                            Bot: {b.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        aria-label="Cron prompt template"
                        value={cronPrompt}
                        onChange={(e) => setCronPrompt(e.target.value)}
                        placeholder="Prompt template executed when triggered..."
                        className="flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                      />
                      {editingCronId && (
                        <button
                          type="button"
                          onClick={resetCronForm}
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
                        >
                          Cancel
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleSaveCron()}
                        className="inline-flex items-center gap-1 rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)]"
                      >
                        <Plus size={14} strokeWidth={1.5} />
                        <span>{editingCronId ? 'Save' : 'Add Job'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2">
                    {cronJobs.length === 0 && (
                      <div className="rounded-md bg-surface p-4 text-center text-[12.5px] text-ink-muted shadow-[var(--shadow-card)]">
                        No scheduled cron jobs yet.
                      </div>
                    )}
                    {cronJobs.map((job) => {
                      const statusCls =
                        job.lastStatus === 'succeeded'
                          ? 'bg-[var(--status-done-soft)] text-done'
                          : job.lastStatus === 'failed'
                            ? 'bg-[var(--status-error-soft)] text-danger'
                            : job.lastStatus === 'running'
                              ? 'bg-[var(--status-running-soft)] text-running'
                              : 'bg-[var(--status-waiting-soft)] text-ink-muted';
                      return (
                        <div
                          key={job.id}
                          data-testid={`cron-job-${job.id}`}
                          className="rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)] space-y-2"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[13px] font-medium text-ink">
                                  {job.name}
                                </span>
                                <span className={`rounded-xs px-1.5 py-0.5 text-[10.5px] font-medium ${statusCls}`}>
                                  {job.lastStatus}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[11.5px] text-ink-muted">
                                {job.scheduleExpr} · {job.timezone}
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => void handleTriggerCron(job.id)}
                                disabled={triggeringCronId === job.id}
                                aria-label={`Test ${job.name}`}
                                className="inline-flex h-7 items-center gap-1 rounded-sm bg-[var(--bg-surface-soft)] px-2 text-[11.5px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink disabled:opacity-50"
                              >
                                <Play size={12} strokeWidth={1.5} />
                                <span>
                                  {triggeringCronId === job.id ? 'Running...' : 'Test now'}
                                </span>
                              </button>
                              <button
                                type="button"
                                onClick={() => startEditCron(job)}
                                aria-label={`Edit ${job.name}`}
                                className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                              >
                                <Pencil size={13} strokeWidth={1.5} />
                              </button>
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
                                className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-muted hover:text-danger"
                              >
                                <Trash2 size={14} strokeWidth={1.5} />
                              </button>
                            </div>
                          </div>

                          <div className="text-[12px] text-ink-secondary">
                            {job.promptTemplate}
                          </div>

                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-ink-muted">
                            {job.lastRunAt && (
                              <span className="font-mono">
                                Last run: {new Date(job.lastRunAt).toLocaleString()}
                              </span>
                            )}
                            {job.nextRunAt && job.enabled && (
                              <span className="font-mono">
                                Next: {new Date(job.nextRunAt).toLocaleString()}
                              </span>
                            )}
                            {job.lastSessionId && (
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveSessionId(job.lastSessionId!);
                                  setSettingsOpen(false);
                                }}
                                className="inline-flex items-center gap-1 text-accent hover:underline"
                              >
                                <ExternalLink size={11} strokeWidth={1.5} />
                                <span>Open session</span>
                              </button>
                            )}
                            {job.lastError && (
                              <span className="text-danger">{job.lastError}</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 6. Message Proxy Channels, Pre-filter & Simulator */}
              {settingsTab === 'channels' && (
                <div data-testid="settings-channels-panel" className="space-y-5">
                  <p className="text-[12.5px] text-ink-secondary">
                    Inbound messages pass through a zero-token pre-filter + 5-second debounce coalescer and silent background triage—never cluttering the left sidebar.
                  </p>

                  {/* Live Ingress Statistics Strip */}
                  <div
                    data-testid="ingress-stats-bar"
                    className="grid grid-cols-4 gap-2 text-center"
                  >
                    {(
                      [
                        ['Passed', ingressStats.passed],
                        ['Blocked', ingressStats.blocked],
                        ['Deduped / Merged', `${ingressStats.deduped} / ${ingressStats.merged}`],
                        ['New / Updated / Ignored', `${ingressStats.createdItem} / ${ingressStats.updatedItem} / ${ingressStats.ignored}`],
                      ] as const
                    ).map(([label, val]) => (
                      <div
                        key={label}
                        className="rounded-md bg-surface px-2.5 py-2 shadow-[var(--shadow-card)]"
                      >
                        <div className="text-[10.5px] text-ink-muted">{label}</div>
                        <div className="mt-0.5 font-mono text-[13px] font-semibold tabular-nums text-ink">
                          {val}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Channel Create / Edit Form */}
                  <section className="space-y-2.5">
                    <div className="text-[13px] font-medium text-ink">
                      {editingChannelId ? 'Edit Inbound Channel' : 'Add Inbound Channel'}
                    </div>
                    <div className="grid grid-cols-1 gap-2 rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]">
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="text"
                          aria-label="Channel name"
                          value={channelName}
                          onChange={(e) => setChannelName(e.target.value)}
                          placeholder="Channel name (e.g. Ops Alerts)"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <select
                          aria-label="Channel type"
                          value={channelType}
                          disabled={Boolean(editingChannelId)}
                          onChange={(e) => setChannelType(e.target.value as ChannelType)}
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12px] text-ink focus:outline-none"
                        >
                          <option value="webhook">Generic Local HTTP Webhook</option>
                          <option value="feishu_ws">Official Feishu OpenAPI WebSocket</option>
                        </select>
                      </div>

                      {channelType === 'webhook' ? (
                        <input
                          type="password"
                          aria-label="Webhook secret"
                          value={webhookSecret}
                          onChange={(e) => setWebhookSecret(e.target.value)}
                          placeholder="Optional Bearer / X-Tina-Token secret (blank = local open)"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                      ) : (
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="text"
                            aria-label="Feishu App ID"
                            value={feishuAppId}
                            onChange={(e) => setFeishuAppId(e.target.value)}
                            placeholder="Official Feishu appId (cli_...)"
                            className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-muted focus:outline-none"
                          />
                          <input
                            type="password"
                            aria-label="Feishu App Secret"
                            value={feishuAppSecret}
                            onChange={(e) => setFeishuAppSecret(e.target.value)}
                            placeholder="Official Feishu appSecret"
                            className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12px] text-ink placeholder:text-ink-muted focus:outline-none"
                          />
                        </div>
                      )}

                      <div className="grid grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={blockedConversations}
                          onChange={(e) => setBlockedConversations(e.target.value)}
                          placeholder="Blocked chats (csv)"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[11.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <input
                          type="text"
                          value={allowedConversations}
                          onChange={(e) => setAllowedConversations(e.target.value)}
                          placeholder="Allowed chats (csv)"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[11.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <input
                          type="text"
                          value={blockedKeywords}
                          onChange={(e) => setBlockedKeywords(e.target.value)}
                          placeholder="Blocked keywords (csv)"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[11.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink-secondary">
                          <label className="inline-flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={debounceEnabled}
                              onChange={(e) => setDebounceEnabled(e.target.checked)}
                            />
                            <span>Debounce</span>
                            <input
                              type="number"
                              min={0}
                              step={500}
                              value={debounceMs}
                              onChange={(e) => setDebounceMs(e.target.value)}
                              className="w-16 rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[11.5px] text-ink"
                            />
                            <span className="text-[11px] text-ink-muted">ms</span>
                          </label>
                          <label className="inline-flex items-center gap-1.5">
                            <input
                              type="checkbox"
                              checked={allowMentionsBot}
                              onChange={(e) => setAllowMentionsBot(e.target.checked)}
                            />
                            <span>@me force-allow</span>
                          </label>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {editingChannelId && (
                            <button
                              type="button"
                              onClick={resetChannelForm}
                              className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[12px] text-ink-secondary"
                            >
                              Cancel
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleSaveChannel()}
                            className="inline-flex items-center gap-1 rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)]"
                          >
                            <Plus size={14} strokeWidth={1.5} />
                            <span>{editingChannelId ? 'Save' : 'Add Channel'}</span>
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Active Channels List */}
                    <div className="space-y-1.5">
                      {channels.map((ch) => {
                        const webhookUrl = `${daemonHttpUrl}/ingress/webhook/${ch.id}`;
                        return (
                          <div
                            key={ch.id}
                            data-testid={`channel-card-${ch.id}`}
                            className="rounded-md bg-surface px-3.5 py-2.5 shadow-[var(--shadow-card)] space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate text-[13px] font-medium text-ink">
                                    {ch.name}
                                  </span>
                                  <span className="rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-ink-muted">
                                    {ch.type}
                                  </span>
                                  <span className="text-[11px] text-ink-muted">
                                    {ch.status}
                                  </span>
                                </div>
                                {ch.type === 'webhook' && (
                                  <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-ink-muted">
                                    <span className="truncate">POST {webhookUrl}</span>
                                    <button
                                      type="button"
                                      onClick={() => void handleCopyText(webhookUrl, 'Webhook URL')}
                                      title="Copy Webhook URL"
                                      className="shrink-0 text-ink-secondary hover:text-ink"
                                    >
                                      <Copy size={11} strokeWidth={1.5} />
                                    </button>
                                  </div>
                                )}
                                {ch.lastError && (
                                  <div className="text-[11px] text-danger">{ch.lastError}</div>
                                )}
                              </div>

                              <div className="flex shrink-0 items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => startEditChannel(ch)}
                                  aria-label={`Edit ${ch.name}`}
                                  className="text-ink-muted hover:text-ink"
                                >
                                  <Pencil size={13} strokeWidth={1.5} />
                                </button>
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
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  {/* Pre-filter Rules */}
                  {channels.length > 0 && (
                    <section className="space-y-2">
                      <div className="text-[12.5px] font-medium text-ink-secondary">
                        Deterministic Pre-Filter Rules
                      </div>
                      <div className="flex flex-wrap gap-2 rounded-md bg-surface p-3 shadow-[var(--shadow-card)]">
                        <select
                          aria-label="Filter rule channel"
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
                          <option value="drop">Drop (block)</option>
                          <option value="allow">Allow</option>
                          <option value="route_bot">Route to Bot</option>
                          <option value="create_item">Create Item</option>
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
                            aria-label={`Delete rule ${rule.name}`}
                            className="text-ink-muted hover:text-danger"
                          >
                            <Trash2 size={13} strokeWidth={1.5} />
                          </button>
                        </div>
                      ))}
                    </section>
                  )}

                  {/* Simulate Inbound Message Test Panel */}
                  {channels.length > 0 && (
                    <section
                      data-testid="ingress-simulator"
                      className="space-y-2.5 rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)]"
                    >
                      <div className="text-[13px] font-medium text-ink">
                        Simulate Inbound Message
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        <select
                          aria-label="Simulate channel"
                          value={simChannelId}
                          onChange={(e) => setSimChannelId(e.target.value)}
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5 text-[12px] text-ink"
                        >
                          {channels.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          aria-label="Simulate sender"
                          value={simSender}
                          onChange={(e) => setSimSender(e.target.value)}
                          placeholder="Sender"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5 text-[12px] text-ink focus:outline-none"
                        />
                        <input
                          type="text"
                          aria-label="Simulate conversation"
                          value={simConversation}
                          onChange={(e) => setSimConversation(e.target.value)}
                          placeholder="Conversation ID"
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5 text-[12px] text-ink focus:outline-none"
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          aria-label="Simulated message text"
                          value={simText}
                          onChange={(e) => setSimText(e.target.value)}
                          placeholder="Type a test inbound message (e.g. Please investigate login timeout)..."
                          className="flex-1 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                        />
                        <label className="inline-flex shrink-0 items-center gap-1 text-[12px] text-ink-secondary">
                          <input
                            type="checkbox"
                            checked={simMentionsBot}
                            onChange={(e) => setSimMentionsBot(e.target.checked)}
                          />
                          <span>@me</span>
                        </label>
                        <button
                          type="button"
                          onClick={() => void handleSimulateIngress()}
                          disabled={simLoading || !simText.trim()}
                          className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)] disabled:opacity-40"
                        >
                          <Send size={13} strokeWidth={1.5} />
                          <span>{simLoading ? 'Testing...' : 'Send Test'}</span>
                        </button>
                      </div>

                      {simResult && (
                        <div
                          data-testid="ingress-simulator-result"
                          className="rounded-sm bg-[var(--bg-surface-soft)] p-3 text-[12px] space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold text-ink">
                                Prefilter: {simResult.prefilter.action}
                              </span>
                              {simResult.triage && (
                                <span className="rounded-xs bg-surface px-1.5 py-0.5 font-mono text-[11px] font-medium text-accent shadow-[var(--shadow-card)]">
                                  {simResult.triage.decision}
                                </span>
                              )}
                            </div>
                            {simResult.triage?.itemId && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedItemId(simResult.triage!.itemId);
                                  setSettingsOpen(false);
                                }}
                                className="inline-flex items-center gap-1 text-[11.5px] font-medium text-accent hover:underline"
                              >
                                <ExternalLink size={12} strokeWidth={1.5} />
                                <span>Open Item ({simResult.triage.itemId})</span>
                              </button>
                            )}
                          </div>
                          <div className="text-ink-secondary">
                            {simResult.triage?.reason ?? simResult.prefilter.reason}
                          </div>
                          {simResult.triage?.replyDraft && (
                            <div className="flex items-start justify-between gap-2 rounded-xs bg-surface p-2 shadow-[var(--shadow-card)]">
                              <div className="min-w-0">
                                <div className="text-[10.5px] font-medium uppercase tracking-wide text-ink-muted">
                                  Plain-text Reply Draft
                                </div>
                                <div className="mt-0.5 text-[12px] text-ink">
                                  {simResult.triage.replyDraft}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() =>
                                  void handleCopyText(
                                    simResult.triage!.replyDraft!,
                                    'reply draft',
                                    true,
                                  )
                                }
                                aria-label="Copy reply draft"
                                className="inline-flex shrink-0 items-center gap-1 rounded-xs bg-[var(--bg-surface-soft)] px-2 py-1 text-[11.5px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
                              >
                                {copiedDraft ? (
                                  <Check size={12} strokeWidth={1.75} className="text-done" />
                                ) : (
                                  <Copy size={12} strokeWidth={1.5} />
                                )}
                                <span>{copiedDraft ? 'Copied' : 'Copy draft'}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  )}
                </div>
              )}
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
