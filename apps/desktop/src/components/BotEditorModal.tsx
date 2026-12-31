import { useEffect, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Trash2, X } from 'lucide-react';
import { TINA_SYSTEM_BOT_ID, type Bot, type HarnessId } from '@tina/core';
import { useTinaStore } from '../store/useTinaStore.js';

interface BotEditorModalProps {
  open: boolean;
  editingBot: Bot | null;
  onOpenChange: (open: boolean) => void;
}

export function BotEditorModal({
  open,
  editingBot,
  onOpenChange,
}: BotEditorModalProps) {
  const { harnesses, createBot, updateBot, deleteBot } = useTinaStore();

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [harnessId, setHarnessId] = useState<string>('mock');
  const [maxHops, setMaxHops] = useState('6');
  const [tokenBudget, setTokenBudget] = useState('120000');

  useEffect(() => {
    if (editingBot) {
      setName(editingBot.name);
      setSlug(editingBot.slug);
      setDescription(editingBot.description ?? '');
      setHarnessId(editingBot.defaultHarnessId ?? 'mock');
      setMaxHops(String(editingBot.maxHops));
      setTokenBudget(String(editingBot.tokenBudget));
    } else {
      setName('');
      setSlug('');
      setDescription('');
      setHarnessId(harnesses.find((h) => h.available)?.id ?? 'mock');
      setMaxHops('6');
      setTokenBudget('120000');
    }
  }, [editingBot, open, harnesses]);

  const isSystem = Boolean(editingBot?.isSystem || editingBot?.id === TINA_SYSTEM_BOT_ID);

  const handleSubmit = async () => {
    const cleanName = name.trim();
    if (!cleanName) return;

    const parsedHops = Math.max(1, Number.parseInt(maxHops, 10) || 6);
    const parsedBudget = Math.max(1000, Number.parseInt(tokenBudget, 10) || 120000);

    if (editingBot) {
      await updateBot({
        botId: editingBot.id,
        name: cleanName,
        description: description.trim() || null,
        defaultHarnessId: (harnessId || null) as HarnessId | null,
        maxHops: parsedHops,
        tokenBudget: parsedBudget,
      });
    } else {
      const derivedSlug =
        slug.trim() ||
        cleanName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') ||
        `bot-${Date.now()}`;
      await createBot({
        slug: derivedSlug,
        name: cleanName,
        description: description.trim() || undefined,
        defaultHarnessId: (harnessId || null) as HarnessId | null,
        maxHops: parsedHops,
        tokenBudget: parsedBudget,
      });
    }
    onOpenChange(false);
  };

  const handleDelete = async () => {
    if (!editingBot || isSystem) return;
    await deleteBot(editingBot.id);
    onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-[var(--scrim)] backdrop-blur-[2px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-[14px] bg-elevated p-5 text-ink shadow-[var(--shadow-popover)] space-y-4">
          <div className="flex items-center justify-between">
            <Dialog.Title className="text-[14px] font-semibold text-ink">
              {editingBot ? `Edit ${editingBot.name}` : 'New Specialist Bot'}
            </Dialog.Title>
            <Dialog.Close
              aria-label="Close bot editor"
              className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
            >
              <X size={16} strokeWidth={1.5} />
            </Dialog.Close>
          </div>

          <div className="space-y-3 text-[12.5px]">
            <label className="block space-y-1">
              <span className="text-ink-secondary">Name</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Builder, Reviewer"
                className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-3 py-1.5 text-ink focus:outline-none"
              />
            </label>

            {!editingBot && (
              <label className="block space-y-1">
                <span className="text-ink-secondary">Slug (memory folder)</span>
                <input
                  type="text"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="builder"
                  className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-3 py-1.5 font-mono text-ink focus:outline-none"
                />
              </label>
            )}

            <label className="block space-y-1">
              <span className="text-ink-secondary">Description</span>
              <input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Short specialist responsibility"
                className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-3 py-1.5 text-ink focus:outline-none"
              />
            </label>

            <div className="grid grid-cols-3 gap-2">
              <label className="block space-y-1">
                <span className="text-ink-secondary">Harness</span>
                <select
                  value={harnessId}
                  onChange={(e) => setHarnessId(e.target.value)}
                  className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5 text-ink focus:outline-none"
                >
                  {harnesses.map((h) => (
                    <option key={h.id} value={h.id}>
                      {h.id}
                    </option>
                  ))}
                  {!harnesses.some((h) => h.id === 'mock') && (
                    <option value="mock">mock</option>
                  )}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-ink-secondary">Max hops</span>
                <input
                  type="number"
                  value={maxHops}
                  onChange={(e) => setMaxHops(e.target.value)}
                  className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5 font-mono text-ink focus:outline-none"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-ink-secondary">Token budget</span>
                <input
                  type="number"
                  value={tokenBudget}
                  onChange={(e) => setTokenBudget(e.target.value)}
                  className="w-full rounded-sm bg-[var(--bg-surface-soft)] px-2 py-1.5 font-mono text-ink focus:outline-none"
                />
              </label>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            {editingBot && !isSystem ? (
              <button
                type="button"
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-1 rounded-sm bg-[var(--status-error-soft)] px-2.5 py-1.5 text-[12px] font-medium text-danger"
              >
                <Trash2 size={14} strokeWidth={1.5} />
                <span>Delete Bot</span>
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
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={name.trim().length === 0}
                className="rounded-sm bg-[var(--action-primary-bg)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--action-primary-fg)] disabled:opacity-40"
              >
                {editingBot ? 'Save' : 'Create Bot'}
              </button>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
