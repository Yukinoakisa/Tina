import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Trash2, X } from 'lucide-react';
import {
  TINA_SYSTEM_BOT_ID,
  type Bot,
  type HarnessId,
  type ThinkingLevel,
} from '@tina/core';
import {
  filterVisibleHarnessesForUi,
  findModelDescriptor,
  getHarnessDisplayName,
  getModelEfforts,
  resolveEffortForModelSwitch,
} from '../lib/model-helpers.js';
import { useTinaStore } from '../store/useTinaStore.js';
import { ConfirmDialog } from './ConfirmDialog.js';

interface BotEditorModalProps {
  open: boolean;
  editingBot: Bot | null;
  onOpenChange: (open: boolean) => void;
}

function summarizePrompt(prompt: string): string | null {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

export function BotEditorModal({
  open,
  editingBot,
  onOpenChange,
}: BotEditorModalProps) {
  const { harnesses, createBot, updateBot, deleteBot } = useTinaStore();

  const [name, setName] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [harnessId, setHarnessId] = useState<string>('mock');
  const [modelId, setModelId] = useState<string>('');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>('medium');
  const [submitting, setSubmitting] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const selectableHarnesses = useMemo(() => {
    const visible = filterVisibleHarnessesForUi(harnesses);
    const list = visible.filter((h) => h.models.length > 0 || h.available);
    return list.length > 0 ? list : visible;
  }, [harnesses]);

  useEffect(() => {
    if (!open) return;

    const editingHarnessAvailable = Boolean(
      editingBot?.defaultHarnessId &&
        selectableHarnesses.some(
          (h) => String(h.id) === String(editingBot.defaultHarnessId) && h.available,
        ),
    );
    const preferredHarnessId = editingBot
      ? (editingHarnessAvailable ? editingBot.defaultHarnessId : null) ??
        selectableHarnesses.find((h) => h.available && h.id !== 'mock')?.id ??
        selectableHarnesses.find((h) => h.available)?.id ??
        selectableHarnesses[0]?.id ??
        'mock'
      : selectableHarnesses.find((h) => h.available && h.id !== 'mock')?.id ??
        selectableHarnesses.find((h) => h.available)?.id ??
        selectableHarnesses[0]?.id ??
        'mock';

    const harnessObj = harnesses.find((h) => String(h.id) === String(preferredHarnessId));
    const matchedModel = editingBot
      ? findModelDescriptor(harnessObj, editingBot.defaultModelId) ?? harnessObj?.models[0]
      : harnessObj?.models[0];
    const resolvedBaseModelId =
      matchedModel?.baseModelId ?? matchedModel?.id ?? editingBot?.defaultModelId ?? '';
    const reconciled = resolveEffortForModelSwitch(
      matchedModel,
      editingBot?.defaultThinkingLevel ?? 'medium',
    );

    if (editingBot) {
      setName(editingBot.name);
      setSystemPrompt(editingBot.systemPrompt ?? editingBot.description ?? '');
      setHarnessId(String(preferredHarnessId));
      setModelId(resolvedBaseModelId);
      setThinkingLevel(reconciled.thinkingLevel);
    } else {
      setName('');
      setSystemPrompt('');
      setHarnessId(String(preferredHarnessId));
      setModelId(resolvedBaseModelId);
      setThinkingLevel(reconciled.thinkingLevel);
    }
  }, [editingBot, open, harnesses, selectableHarnesses]);

  const selectedHarness = useMemo(
    () => harnesses.find((h) => String(h.id) === harnessId),
    [harnesses, harnessId],
  );

  const selectedModel = useMemo(
    () => findModelDescriptor(selectedHarness, modelId),
    [selectedHarness, modelId],
  );

  const selectedEfforts = useMemo(
    () => getModelEfforts(selectedModel),
    [selectedModel],
  );

  const handleHarnessChange = (nextHarnessId: string) => {
    const nextHarness = harnesses.find((h) => String(h.id) === nextHarnessId);
    if (nextHarness && !nextHarness.available) {
      return;
    }
    setHarnessId(nextHarnessId);
    const firstModel = nextHarness?.models[0];
    const nextModelId = firstModel?.baseModelId ?? firstModel?.id ?? '';
    setModelId(nextModelId);
    const reconciled = resolveEffortForModelSwitch(firstModel, thinkingLevel);
    setThinkingLevel(reconciled.thinkingLevel);
  };

  const handleModelChange = (nextModelId: string) => {
    setModelId(nextModelId);
    const modelObj = findModelDescriptor(selectedHarness, nextModelId);
    const reconciled = resolveEffortForModelSwitch(modelObj, thinkingLevel);
    setThinkingLevel(reconciled.thinkingLevel);
  };

  const isSystem = Boolean(editingBot?.isSystem || editingBot?.id === TINA_SYSTEM_BOT_ID);

  const handleSubmit = async () => {
    const cleanName = name.trim();
    if (!cleanName || submitting) return;

    setSubmitting(true);
    try {
      const cleanPrompt = systemPrompt.trim();
      const summary = summarizePrompt(cleanPrompt);
      const reconciled = resolveEffortForModelSwitch(selectedModel, thinkingLevel);
      const resolvedModelId = modelId.trim() ? reconciled.modelId : null;

      if (editingBot) {
        await updateBot({
          botId: editingBot.id,
          ...(isSystem ? {} : { name: cleanName }),
          description: summary,
          systemPrompt: cleanPrompt || null,
          defaultHarnessId: (harnessId || null) as HarnessId | null,
          defaultModelId: resolvedModelId,
          defaultThinkingLevel: reconciled.thinkingLevel,
        });
      } else {
        await createBot({
          name: cleanName,
          description: summary ?? undefined,
          systemPrompt: cleanPrompt || null,
          defaultHarnessId: (harnessId || null) as HarnessId | null,
          defaultModelId: resolvedModelId,
          defaultThinkingLevel: reconciled.thinkingLevel,
        });
      }
      onOpenChange(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!editingBot || isSystem || deleting) return;
    setDeleting(true);
    try {
      await deleteBot(editingBot.id);
      setDeleteConfirmOpen(false);
      onOpenChange(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[var(--scrim)] backdrop-blur-[2px]" />
        <Dialog.Popup
          data-testid="bot-editor-modal"
          className="fixed left-1/2 top-1/2 z-50 w-[min(480px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-[14px] bg-elevated p-5 text-ink shadow-[var(--shadow-popover)] space-y-4"
        >
          <div className="flex items-center justify-between">
            <Dialog.Title className="text-[14.5px] font-semibold text-ink">
              {editingBot ? `编辑机器人 · ${editingBot.name}` : '新建机器人'}
            </Dialog.Title>
            <Dialog.Close
              aria-label="关闭机器人编辑窗口"
              className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
            >
              <X size={16} strokeWidth={1.5} />
            </Dialog.Close>
          </div>

          <div className="space-y-3.5 text-[12.5px]">
            <label className="block space-y-1.5">
              <span className="font-medium text-ink-secondary">机器人名称</span>
              <input
                type="text"
                aria-label="机器人名称"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：代码审查员、前端专家"
                className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-3 py-2 text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-[var(--accent-ring)]"
              />
            </label>

            <label className="block space-y-1.5">
              <span className="font-medium text-ink-secondary">职责 / 人设提示词</span>
              <textarea
                aria-label="职责 / 人设提示词"
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                rows={4}
                placeholder="描述该机器人的核心职责、工作风格或约束要求…"
                className="w-full resize-y rounded-sm bg-[var(--bg-surface-soft)] px-3 py-2 leading-relaxed text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-[var(--accent-ring)]"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1.5">
                <span className="font-medium text-ink-secondary">默认引擎</span>
                <select
                  aria-label="默认引擎"
                  value={harnessId}
                  onChange={(e) => handleHarnessChange(e.target.value)}
                  className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-2 text-ink focus:outline-none"
                >
                  {selectableHarnesses.map((h) => (
                    <option key={h.id} value={h.id} disabled={!h.available}>
                      {getHarnessDisplayName(h)}
                      {h.available ? '' : ' (未安装)'}
                    </option>
                  ))}
                  {!selectableHarnesses.some((h) => String(h.id) === harnessId) && (
                    <option value={harnessId}>{harnessId}</option>
                  )}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="font-medium text-ink-secondary">默认模型</span>
                <select
                  aria-label="默认模型"
                  value={modelId}
                  onChange={(e) => handleModelChange(e.target.value)}
                  className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-2 text-ink focus:outline-none"
                >
                  {(selectedHarness?.models ?? []).length === 0 ? (
                    <option value="">默认模型</option>
                  ) : (
                    (selectedHarness?.models ?? []).map((m) => (
                      <option key={m.id} value={m.baseModelId ?? m.id}>
                        {m.displayName}
                      </option>
                    ))
                  )}
                </select>
              </label>
            </div>

            {selectedEfforts.length > 0 && (
              <div className="space-y-1.5">
                <span className="font-medium text-ink-secondary">默认思考深度</span>
                <div
                  role="group"
                  aria-label="默认思考深度"
                  data-testid="bot-editor-thinking-control"
                  className="flex flex-wrap gap-1.5"
                >
                  {selectedEfforts.map((opt) => {
                    const active = thinkingLevel === opt.level;
                    return (
                      <button
                        key={opt.level}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setThinkingLevel(opt.level as ThinkingLevel)}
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
          </div>

          <div className="flex items-center justify-between pt-2">
            {editingBot && !isSystem ? (
              <button
                type="button"
                onClick={() => setDeleteConfirmOpen(true)}
                className="inline-flex items-center gap-1 rounded-sm bg-[var(--status-error-soft)] px-2.5 py-1.5 text-[12px] font-medium text-danger"
              >
                <Trash2 size={14} strokeWidth={1.5} />
                <span>删除机器人</span>
              </button>
            ) : (
              <span />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="rounded-sm px-3 py-1.5 text-[12.5px] text-ink-secondary hover:bg-[var(--bg-hover)]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={name.trim().length === 0 || submitting}
                className="rounded-sm bg-[var(--action-primary-bg)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--action-primary-fg)] disabled:opacity-40"
              >
                {editingBot ? '保存修改' : '创建机器人'}
              </button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleting) {
            setDeleteConfirmOpen(false);
          }
        }}
        title={editingBot ? `删除机器人 · ${editingBot.name}` : '删除机器人'}
        description="删除该机器人将立即停止其正在运行的任务并删除关联会话，确定继续吗？"
        confirmLabel="确认删除"
        cancelLabel="取消"
        destructive
        loading={deleting}
        testId="delete-bot-confirm-dialog"
        confirmTestId="confirm-delete-bot-btn"
        cancelTestId="cancel-delete-bot-btn"
        onConfirm={handleConfirmDelete}
      />
    </Dialog.Root>
  );
}
