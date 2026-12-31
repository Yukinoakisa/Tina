import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Switch } from '@base-ui/react/switch';
import {
  Bot as BotIcon,
  Check,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Moon,
  Palette,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import {
  GUARDRAIL_MAX_HOPS_MAX,
  GUARDRAIL_MAX_HOPS_MIN,
  GUARDRAIL_TOKEN_BUDGET_MAX,
  GUARDRAIL_TOKEN_BUDGET_MIN,
  TINA_SYSTEM_BOT_ID,
  type Channel,
  type ChannelType,
  type FilterRuleAction,
  type HarnessId,
  type IngressProcessResult,
  type ThinkingLevel,
} from '@tina/core';
import {
  filterVisibleHarnessesForUi,
  findModelDescriptor,
  getHarnessDisplayName,
  getModelEfforts,
  resolveEffortForModelSwitch,
} from '../lib/model-helpers.js';
import { useTinaStore, type SettingsTabId } from '../store/useTinaStore.js';

const NAV_ITEMS: Array<{
  id: SettingsTabId;
  label: string;
  icon: typeof Palette;
}> = [
  { id: 'appearance', label: '外观', icon: Palette },
  { id: 'tina', label: 'Tina 总管', icon: BotIcon },
  { id: 'harnesses', label: '模型与引擎', icon: Cpu },
  { id: 'channels', label: '消息代理', icon: Radio },
  { id: 'cron', label: '定时任务', icon: Clock },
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
    updateBot,
    globalSettings,
    updateGlobalSettings,
    cronJobs,
    channels,
    filterRules,
    ingressStats,
    toggleCronJob,
    deleteCronJob,
    createChannel,
    updateChannel,
    toggleChannel,
    deleteChannel,
    createFilterRule,
    updateFilterRule,
    deleteFilterRule,
    simulateIngressMessage,
    refreshUsageAndAutomation,
    setSelectedItemId,
    notify,
  } = useTinaStore();

  const [scanning, setScanning] = useState(false);

  // Tina coordinator settings state
  const tinaBot = useMemo(
    () =>
      bots.find(
        (b) => b.id === TINA_SYSTEM_BOT_ID || b.isSystem || b.isBuiltin,
      ) ?? null,
    [bots],
  );
  const [tinaHarnessId, setTinaHarnessId] = useState<string>('agy');
  const [tinaModelId, setTinaModelId] = useState<string>('');
  const [tinaThinkingLevel, setTinaThinkingLevel] = useState<ThinkingLevel>('medium');
  const [tinaSystemPrompt, setTinaSystemPrompt] = useState<string>('');
  const [savingTina, setSavingTina] = useState(false);

  // Global cross-bot guardrails state (unified across all bots)
  const [guardrailMaxHops, setGuardrailMaxHops] = useState<string>('6');
  const [guardrailTokenBudget, setGuardrailTokenBudget] = useState<string>('120000');
  const [guardrailErrors, setGuardrailErrors] = useState<{
    maxHops?: string;
    tokenBudget?: string;
  }>({});
  const [savingGuardrails, setSavingGuardrails] = useState(false);

  // Channel form state
  const [editingChannelId, setEditingChannelId] = useState<string | null>(null);
  const [channelName, setChannelName] = useState('');
  const [channelType, setChannelType] = useState<ChannelType>('webhook');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [editingHasSecret, setEditingHasSecret] = useState(false);
  const [feishuAppId, setFeishuAppId] = useState('');
  const [feishuAppSecret, setFeishuAppSecret] = useState('');
  const [editingHasAppSecret, setEditingHasAppSecret] = useState(false);
  const [debounceEnabled, setDebounceEnabled] = useState(true);
  const [debounceMs, setDebounceMs] = useState('5000');
  const [allowMentionsBot, setAllowMentionsBot] = useState(true);
  const [blockedConversations, setBlockedConversations] = useState('');
  const [allowedConversations, setAllowedConversations] = useState('');
  const [blockedKeywords, setBlockedKeywords] = useState('');

  // Filter rule form state
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleChannelId, setRuleChannelId] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [rulePattern, setRulePattern] = useState('');
  const [ruleAction, setRuleAction] = useState<FilterRuleAction>('drop');
  const [ruleTargetBotId, setRuleTargetBotId] = useState<string>(TINA_SYSTEM_BOT_ID);

  // Simulator state
  const [simChannelId, setSimChannelId] = useState('');
  const [simSender, setSimSender] = useState('alex');
  const [simConversation, setSimConversation] = useState('team-eng');
  const [simText, setSimText] = useState('');
  const [simMentionsBot, setSimMentionsBot] = useState(true);
  const [simLoading, setSimLoading] = useState(false);
  const [simResult, setSimResult] = useState<IngressProcessResult | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);

  const visibleHarnesses = useMemo(
    () => filterVisibleHarnessesForUi(harnesses),
    [harnesses],
  );

  // Sync Tina coordinator form when opening Settings or switching to Tina tab
  useEffect(() => {
    if (!settingsOpen || !tinaBot) return;
    const tinaDefaultAvailable = Boolean(
      tinaBot.defaultHarnessId &&
        visibleHarnesses.some(
          (h) => String(h.id) === String(tinaBot.defaultHarnessId) && h.available,
        ),
    );
    const defaultHarness =
      (tinaDefaultAvailable ? tinaBot.defaultHarnessId : null) ??
      visibleHarnesses.find((h) => h.available)?.id ??
      visibleHarnesses[0]?.id ??
      'agy';
    const harnessObj = harnesses.find((h) => h.id === defaultHarness);
    const matchedModel =
      findModelDescriptor(harnessObj, tinaBot.defaultModelId) ?? harnessObj?.models[0];
    setTinaHarnessId(String(defaultHarness));
    setTinaModelId(matchedModel?.baseModelId ?? matchedModel?.id ?? tinaBot.defaultModelId ?? '');
    setTinaThinkingLevel(tinaBot.defaultThinkingLevel ?? 'medium');
    setTinaSystemPrompt(tinaBot.systemPrompt ?? '');
  }, [settingsOpen, tinaBot, harnesses, visibleHarnesses]);

  useEffect(() => {
    if (!settingsOpen) return;
    setGuardrailMaxHops(String(globalSettings.guardrails.maxHops));
    setGuardrailTokenBudget(String(globalSettings.guardrails.tokenBudget));
    setGuardrailErrors({});
  }, [settingsOpen, globalSettings]);

  useEffect(() => {
    if (settingsOpen && (settingsTab === 'cron' || settingsTab === 'channels')) {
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

  const selectedTinaHarness = useMemo(
    () => harnesses.find((h) => String(h.id) === tinaHarnessId),
    [harnesses, tinaHarnessId],
  );

  const selectedTinaModel = useMemo(
    () => findModelDescriptor(selectedTinaHarness, tinaModelId),
    [selectedTinaHarness, tinaModelId],
  );

  const selectedTinaEfforts = useMemo(
    () => getModelEfforts(selectedTinaModel),
    [selectedTinaModel],
  );

  const handleTinaHarnessChange = (nextHarnessId: string) => {
    const nextHarness = harnesses.find((h) => String(h.id) === nextHarnessId);
    if (nextHarness && !nextHarness.available) {
      return;
    }
    setTinaHarnessId(nextHarnessId);
    const firstModel = nextHarness?.models[0];
    const nextModelId = firstModel?.baseModelId ?? firstModel?.id ?? '';
    setTinaModelId(nextModelId);
    const reconciled = resolveEffortForModelSwitch(firstModel, tinaThinkingLevel);
    setTinaThinkingLevel(reconciled.thinkingLevel);
  };

  const handleTinaModelChange = (nextModelId: string) => {
    setTinaModelId(nextModelId);
    const modelObj = findModelDescriptor(selectedTinaHarness, nextModelId);
    const reconciled = resolveEffortForModelSwitch(modelObj, tinaThinkingLevel);
    setTinaThinkingLevel(reconciled.thinkingLevel);
  };

  const handleSaveTinaConfig = async () => {
    if (!tinaBot) return;
    setSavingTina(true);
    try {
      const reconciled = resolveEffortForModelSwitch(
        selectedTinaModel,
        tinaThinkingLevel,
      );
      await updateBot({
        botId: tinaBot.id,
        defaultHarnessId: (tinaHarnessId || null) as HarnessId | null,
        defaultModelId: tinaModelId.trim() ? reconciled.modelId : null,
        defaultThinkingLevel: reconciled.thinkingLevel,
        systemPrompt: tinaSystemPrompt.trim() ? tinaSystemPrompt.trim() : null,
      });
    } finally {
      setSavingTina(false);
    }
  };

  const parseStrictInteger = (raw: string, min: number, max: number): number | null => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const value = Number(trimmed);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      return null;
    }
    return value;
  };

  const handleSaveGuardrails = async () => {
    const parsedMaxHops = parseStrictInteger(
      guardrailMaxHops,
      GUARDRAIL_MAX_HOPS_MIN,
      GUARDRAIL_MAX_HOPS_MAX,
    );
    const parsedTokenBudget = parseStrictInteger(
      guardrailTokenBudget,
      GUARDRAIL_TOKEN_BUDGET_MIN,
      GUARDRAIL_TOKEN_BUDGET_MAX,
    );

    const nextErrors: { maxHops?: string; tokenBudget?: string } = {};
    if (parsedMaxHops === null) {
      nextErrors.maxHops = `请输入 ${GUARDRAIL_MAX_HOPS_MIN} ~ ${GUARDRAIL_MAX_HOPS_MAX} 之间的整数`;
    }
    if (parsedTokenBudget === null) {
      nextErrors.tokenBudget = `请输入 ${GUARDRAIL_TOKEN_BUDGET_MIN.toLocaleString()} ~ ${GUARDRAIL_TOKEN_BUDGET_MAX.toLocaleString()} 之间的整数`;
    }

    if (nextErrors.maxHops || nextErrors.tokenBudget) {
      setGuardrailErrors(nextErrors);
      return;
    }

    setGuardrailErrors({});
    setSavingGuardrails(true);
    try {
      const updated = await updateGlobalSettings({
        guardrails: {
          maxHops: parsedMaxHops!,
          tokenBudget: parsedTokenBudget!,
        },
      });
      setGuardrailMaxHops(String(updated.guardrails.maxHops));
      setGuardrailTokenBudget(String(updated.guardrails.tokenBudget));
    } catch (err) {
      notify(
        err instanceof Error ? err.message : '保存协作安全上限失败',
        'error',
      );
    } finally {
      setSavingGuardrails(false);
    }
  };

  const handleRescan = async () => {
    setScanning(true);
    try {
      await scanHarnesses(true);
    } finally {
      setScanning(false);
    }
  };

  const resetChannelForm = () => {
    setEditingChannelId(null);
    setChannelName('');
    setChannelType('webhook');
    setWebhookSecret('');
    setEditingHasSecret(false);
    setFeishuAppId('');
    setFeishuAppSecret('');
    setEditingHasAppSecret(false);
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
    setWebhookSecret('');
    setEditingHasSecret(Boolean(cfg['hasSecret']));
    setFeishuAppId(typeof cfg['appId'] === 'string' ? cfg['appId'] : '');
    setFeishuAppSecret('');
    setEditingHasAppSecret(Boolean(cfg['hasAppSecret']));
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
    const safeDebounce =
      Number.isFinite(parsedDebounce) && parsedDebounce >= 0 ? parsedDebounce : 5000;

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

  const resetFilterRuleForm = () => {
    setEditingRuleId(null);
    setRuleName('');
    setRulePattern('');
    setRuleAction('drop');
    setRuleTargetBotId(bots.find((b) => !b.isSystem)?.id ?? TINA_SYSTEM_BOT_ID);
  };

  const handleEditFilterRule = (rule: (typeof filterRules)[number]) => {
    setEditingRuleId(rule.id);
    setRuleChannelId(rule.channelId);
    setRuleName(rule.name);
    setRulePattern(rule.matchPattern ?? '');
    setRuleAction(rule.action);
    setRuleTargetBotId(
      rule.targetBotId ?? bots.find((b) => !b.isSystem)?.id ?? TINA_SYSTEM_BOT_ID,
    );
  };

  const handleAddFilterRule = async () => {
    if (!ruleChannelId || !ruleName.trim()) return;
    const resolvedTargetBotId =
      ruleAction === 'route_bot'
        ? ruleTargetBotId || bots[0]?.id || TINA_SYSTEM_BOT_ID
        : null;

    if (editingRuleId) {
      await updateFilterRule({
        filterRuleId: editingRuleId,
        name: ruleName.trim(),
        matchPattern: rulePattern.trim() || null,
        action: ruleAction,
        targetBotId: resolvedTargetBotId,
      });
      resetFilterRuleForm();
      return;
    }

    await createFilterRule({
      channelId: ruleChannelId,
      name: ruleName.trim(),
      matchPattern: rulePattern.trim() || undefined,
      action: ruleAction,
      targetBotId: resolvedTargetBotId,
    });
    resetFilterRuleForm();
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
          className="fixed left-1/2 top-1/2 z-50 flex h-[min(660px,88vh)] w-[min(880px,94vw)] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[14px] bg-elevated text-ink shadow-[var(--shadow-popover)]"
        >
          {/* Left Settings Navigation: strictly 5 calm tabs */}
          <nav
            aria-label="Settings navigation"
            data-testid="settings-nav"
            className="flex w-[200px] shrink-0 flex-col bg-sidebar p-3 select-none"
          >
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
                    data-testid={`settings-tab-${item.id}`}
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

          {/* Right Settings Content Area */}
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
              {/* 1. 外观 */}
              {settingsTab === 'appearance' && (
                <div data-testid="settings-appearance-panel" className="space-y-5">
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

              {/* 2. Tina 总管 */}
              {settingsTab === 'tina' && (
                <div data-testid="settings-tina-panel" className="space-y-4">
                  <p className="text-[12.5px] text-ink-secondary">
                    Tina 是内置默认总管，不可删除。可在此配置她的默认引擎、默认模型与人设指令。
                  </p>

                  <div className="space-y-3.5 rounded-md bg-surface p-4 shadow-[var(--shadow-card)]">
                    <div className="grid grid-cols-2 gap-3">
                      <label className="block space-y-1.5">
                        <span className="text-[12px] font-medium text-ink-secondary">
                          默认引擎
                        </span>
                        <select
                          aria-label="Tina default engine"
                          value={tinaHarnessId}
                          onChange={(e) => handleTinaHarnessChange(e.target.value)}
                          className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink focus:outline-none"
                        >
                          {visibleHarnesses.map((h) => (
                            <option key={h.id} value={h.id} disabled={!h.available}>
                              {getHarnessDisplayName(h)}
                              {h.available ? '' : ' (未安装)'}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="block space-y-1.5">
                        <span className="text-[12px] font-medium text-ink-secondary">
                          默认模型
                        </span>
                        <select
                          aria-label="Tina default model"
                          value={tinaModelId}
                          onChange={(e) => handleTinaModelChange(e.target.value)}
                          className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12.5px] text-ink focus:outline-none"
                        >
                          {(selectedTinaHarness?.models ?? []).length === 0 ? (
                            <option value="">Default</option>
                          ) : (
                            (selectedTinaHarness?.models ?? []).map((m) => (
                              <option key={m.id} value={m.baseModelId ?? m.id}>
                                {m.displayName}
                              </option>
                            ))
                          )}
                        </select>
                      </label>
                    </div>

                    {selectedTinaEfforts.length > 0 && (
                      <div className="space-y-1.5">
                        <span className="text-[12px] font-medium text-ink-secondary">
                          默认思考深度
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {selectedTinaEfforts.map((opt) => {
                            const active = tinaThinkingLevel === opt.level;
                            return (
                              <button
                                key={opt.level}
                                type="button"
                                onClick={() =>
                                  setTinaThinkingLevel(opt.level as ThinkingLevel)
                                }
                                className={`rounded-sm px-2.5 py-1 text-[12px] transition-colors ${
                                  active
                                    ? 'bg-[var(--action-primary-bg)] font-medium text-[var(--action-primary-fg)]'
                                    : 'bg-[var(--bg-surface-soft)] text-ink-secondary hover:text-ink'
                                }`}
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <label className="block space-y-1.5">
                      <span className="text-[12px] font-medium text-ink-secondary">
                        人设指令 (System Prompt)
                      </span>
                      <textarea
                        aria-label="Tina system prompt"
                        value={tinaSystemPrompt}
                        onChange={(e) => setTinaSystemPrompt(e.target.value)}
                        rows={6}
                        placeholder="例如：优先用简洁中文汇报，动手改代码前先说明影响范围..."
                        className="w-full rounded-sm bg-[var(--bg-surface-soft)] p-3 text-[12.5px] leading-relaxed text-ink placeholder:text-ink-muted focus:outline-none"
                      />
                    </label>

                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        aria-label="Save Tina settings"
                        disabled={!tinaBot || savingTina}
                        onClick={() => void handleSaveTinaConfig()}
                        className="rounded-sm bg-[var(--action-primary-bg)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--action-primary-fg)] disabled:opacity-45"
                      >
                        {savingTina ? '保存中...' : '保存配置'}
                      </button>
                    </div>
                  </div>

                  {/* Unified cross-bot safety guardrails */}
                  <div
                    data-testid="settings-guardrails-section"
                    className="space-y-3.5 rounded-md bg-surface p-4 shadow-[var(--shadow-card)]"
                  >
                    <div className="space-y-1">
                      <h3 className="text-[13px] font-semibold text-ink">
                        协作安全上限（全部机器人统一）
                      </h3>
                      <p className="text-[12px] text-ink-muted">
                        统一约束所有机器人之间的跨角色转交次数与单次任务 Token 预算，超出上限时自动熔断并等待你的确认。
                      </p>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <label className="block space-y-1.5">
                        <span className="text-[12px] font-medium text-ink-secondary">
                          机器人间最大转交次数（{GUARDRAIL_MAX_HOPS_MIN}–{GUARDRAIL_MAX_HOPS_MAX}）
                        </span>
                        <input
                          type="number"
                          min={GUARDRAIL_MAX_HOPS_MIN}
                          max={GUARDRAIL_MAX_HOPS_MAX}
                          step={1}
                          aria-label="机器人间最大转交次数"
                          aria-invalid={Boolean(guardrailErrors.maxHops)}
                          data-testid="guardrail-max-hops-input"
                          value={guardrailMaxHops}
                          onChange={(e) => {
                            setGuardrailMaxHops(e.target.value);
                            if (guardrailErrors.maxHops) {
                              setGuardrailErrors((prev) => ({ ...prev, maxHops: undefined }));
                            }
                          }}
                          className={`w-full rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12.5px] tabular-nums text-ink focus:outline-none focus:ring-1 ${
                            guardrailErrors.maxHops
                              ? 'ring-1 ring-danger focus:ring-danger'
                              : 'focus:ring-[var(--accent-ring)]'
                          }`}
                        />
                        {guardrailErrors.maxHops && (
                          <div
                            role="alert"
                            data-testid="guardrail-max-hops-error"
                            className="text-[11.5px] text-danger"
                          >
                            {guardrailErrors.maxHops}
                          </div>
                        )}
                      </label>

                      <label className="block space-y-1.5">
                        <span className="text-[12px] font-medium text-ink-secondary">
                          单次任务 Token 预算上限（{GUARDRAIL_TOKEN_BUDGET_MIN.toLocaleString()}–{GUARDRAIL_TOKEN_BUDGET_MAX.toLocaleString()}）
                        </span>
                        <input
                          type="number"
                          min={GUARDRAIL_TOKEN_BUDGET_MIN}
                          max={GUARDRAIL_TOKEN_BUDGET_MAX}
                          step={1000}
                          aria-label="单次任务 Token 预算上限"
                          aria-invalid={Boolean(guardrailErrors.tokenBudget)}
                          data-testid="guardrail-token-budget-input"
                          value={guardrailTokenBudget}
                          onChange={(e) => {
                            setGuardrailTokenBudget(e.target.value);
                            if (guardrailErrors.tokenBudget) {
                              setGuardrailErrors((prev) => ({
                                ...prev,
                                tokenBudget: undefined,
                              }));
                            }
                          }}
                          className={`w-full rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 font-mono text-[12.5px] tabular-nums text-ink focus:outline-none focus:ring-1 ${
                            guardrailErrors.tokenBudget
                              ? 'ring-1 ring-danger focus:ring-danger'
                              : 'focus:ring-[var(--accent-ring)]'
                          }`}
                        />
                        {guardrailErrors.tokenBudget && (
                          <div
                            role="alert"
                            data-testid="guardrail-token-budget-error"
                            className="text-[11.5px] text-danger"
                          >
                            {guardrailErrors.tokenBudget}
                          </div>
                        )}
                      </label>
                    </div>

                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        data-testid="save-guardrails-btn"
                        aria-label="保存安全上限"
                        disabled={savingGuardrails}
                        onClick={() => void handleSaveGuardrails()}
                        className="rounded-sm bg-[var(--action-primary-bg)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--action-primary-fg)] disabled:opacity-45"
                      >
                        {savingGuardrails ? '保存中...' : '保存安全上限'}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* 3. 模型与引擎 */}
              {settingsTab === 'harnesses' && (
                <div data-testid="settings-harnesses-panel" className="space-y-4">
                  <div className="flex items-center justify-between">
                    <p className="text-[12.5px] text-ink-secondary">
                      只读探测本机已安装的 CLI 引擎与可用模型。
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
                    {visibleHarnesses.map((h) => (
                      <div
                        key={h.id}
                        className="rounded-md bg-surface p-3.5 shadow-[var(--shadow-card)] space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-[13px] font-medium text-ink">
                              {getHarnessDisplayName(h)}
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
                            {h.models.map((m) => {
                              const efforts = getModelEfforts(m);
                              return (
                                <span
                                  key={m.id}
                                  className="inline-flex items-center gap-1 rounded-xs bg-[var(--bg-surface-soft)] px-2 py-0.5 text-[11px] text-ink-secondary"
                                >
                                  <span>{m.displayName}</span>
                                  {efforts.length > 0 && (
                                    <span className="font-mono text-[10px] text-ink-muted">
                                      ({efforts.length})
                                    </span>
                                  )}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 4. 消息代理 */}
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
                          placeholder={
                            editingChannelId && editingHasSecret
                              ? '已配置密钥（留空保留原密钥）'
                              : 'Optional Bearer / X-Tina-Token secret (blank = local open)'
                          }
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
                            placeholder={
                              editingChannelId && editingHasAppSecret
                                ? '已配置 App Secret（留空保留原密钥）'
                                : 'Official Feishu appSecret'
                            }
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
                          aria-label="Filter rule action"
                          value={ruleAction}
                          onChange={(e) => {
                            const nextAction = e.target.value as FilterRuleAction;
                            setRuleAction(nextAction);
                            if (
                              nextAction === 'route_bot' &&
                              (!ruleTargetBotId || !bots.some((b) => b.id === ruleTargetBotId))
                            ) {
                              setRuleTargetBotId(
                                bots.find((b) => !b.isSystem)?.id ??
                                  bots[0]?.id ??
                                  TINA_SYSTEM_BOT_ID,
                              );
                            }
                          }}
                          className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[12px] text-ink"
                        >
                          <option value="drop">Drop (block)</option>
                          <option value="allow">Allow</option>
                          <option value="route_bot">Route to Bot</option>
                          <option value="create_item">Create Item</option>
                        </select>
                        {ruleAction === 'route_bot' && (
                          <select
                            aria-label="Target bot"
                            data-testid="filter-rule-target-bot-select"
                            value={ruleTargetBotId}
                            onChange={(e) => setRuleTargetBotId(e.target.value)}
                            className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[12px] text-ink"
                          >
                            {bots.map((bot) => (
                              <option key={bot.id} value={bot.id}>
                                {bot.name}
                                {bot.isSystem ? ' (Lead)' : ''}
                              </option>
                            ))}
                          </select>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleAddFilterRule()}
                          className="rounded-sm bg-[var(--action-primary-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--action-primary-fg)]"
                        >
                          {editingRuleId ? 'Save rule' : 'Add rule'}
                        </button>
                        {editingRuleId && (
                          <button
                            type="button"
                            onClick={resetFilterRuleForm}
                            className="rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
                          >
                            Cancel
                          </button>
                        )}
                      </div>

                      {filterRules.map((rule) => {
                        const targetBotName =
                          rule.action === 'route_bot' && rule.targetBotId
                            ? bots.find((b) => b.id === rule.targetBotId)?.name ?? rule.targetBotId
                            : null;
                        return (
                          <div
                            key={rule.id}
                            className="flex items-center justify-between gap-2 rounded-sm bg-surface px-3 py-2 text-[12px] shadow-[var(--shadow-card)]"
                          >
                            <span className="truncate text-ink">
                              {rule.name}{' '}
                              <span className="font-mono text-ink-muted">
                                ({rule.action}
                                {targetBotName ? ` -> ${targetBotName}` : ''}
                                {rule.matchPattern ? `: ${rule.matchPattern}` : ''})
                              </span>
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleEditFilterRule(rule)}
                                aria-label={`Edit rule ${rule.name}`}
                                className="text-[11.5px] text-ink-muted hover:text-ink"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() => void deleteFilterRule(rule.id)}
                                aria-label={`Delete rule ${rule.name}`}
                                className="text-ink-muted hover:text-danger"
                              >
                                <Trash2 size={13} strokeWidth={1.5} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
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

              {/* 5. 定时任务 (Minimal list only: toggle + delete, no manual create form) */}
              {settingsTab === 'cron' && (
                <div data-testid="settings-cron-panel" className="space-y-3">
                  {cronJobs.length === 0 ? (
                    <div
                      data-testid="cron-empty-state"
                      className="rounded-md bg-surface px-5 py-8 text-center shadow-[var(--shadow-card)] space-y-1.5"
                    >
                      <div className="text-[13px] font-medium text-ink">暂无定时任务</div>
                      <p className="text-[12px] text-ink-muted">
                        定时任务由 Tina 自动创建与管理，你可以在这里随时启用、暂停或删除已有任务。
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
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
                            className="flex items-center justify-between gap-3 rounded-md bg-surface px-4 py-3 shadow-[var(--shadow-card)]"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[13px] font-medium text-ink">
                                  {job.name}
                                </span>
                                <span
                                  className={`rounded-xs px-1.5 py-0.5 text-[10.5px] font-medium ${statusCls}`}
                                >
                                  {job.lastStatus}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11.5px] text-ink-muted">
                                <span className="font-mono">
                                  {job.scheduleExpr} · {job.timezone}
                                </span>
                                <span>
                                  上次运行：
                                  {job.lastRunAt
                                    ? new Date(job.lastRunAt).toLocaleString()
                                    : '尚未运行'}
                                </span>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2.5">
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
                                className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-muted hover:text-danger transition-colors"
                              >
                                <Trash2 size={14} strokeWidth={1.5} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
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
