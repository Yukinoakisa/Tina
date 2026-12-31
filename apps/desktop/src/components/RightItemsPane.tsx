import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Image as ImageIcon,
  Paperclip,
  Plus,
  Upload,
  X,
} from 'lucide-react';
import {
  TINA_SYSTEM_BOT_ID,
  type Approval,
  type Item,
  type ItemEvent,
  type ItemStatus,
} from '@tina/core';
import { useImeGuard } from '../lib/ime-guard.js';
import { useTinaStore } from '../store/useTinaStore.js';
import { MarkdownContent } from './MarkdownContent.js';

interface ItemComposerAttachment {
  name: string;
  path: string;
  kind: 'image' | 'file';
  size?: number;
  mimeType?: string;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_MB_LABEL = '20 MB';

function classifyFile(name: string, mimeType?: string): 'image' | 'file' {
  if (mimeType?.startsWith('image/')) return 'image';
  return IMAGE_EXT_RE.test(name) ? 'image' : 'file';
}

function isAbsoluteLocalPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.startsWith('\\\\')
  );
}

function extractLocalFilePath(file: File): string | null {
  const fromBridge = window.tina?.getPathForFile?.(file);
  if (fromBridge && isAbsoluteLocalPath(fromBridge.trim())) {
    return fromBridge.trim();
  }
  const legacyPath = (file as File & { path?: unknown }).path;
  if (typeof legacyPath === 'string' && isAbsoluteLocalPath(legacyPath.trim())) {
    return legacyPath.trim();
  }
  return null;
}

function hasDraggedFiles(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  if (dt.files && dt.files.length > 0) return true;
  return Array.from(dt.types ?? []).includes('Files');
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = res.indexOf(',');
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function formatEventTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function extractEventAttachments(
  event: ItemEvent,
): Array<{ path: string; mimeType?: string }> {
  const raw = event.metadata?.['attachments'];
  if (!Array.isArray(raw)) return [];
  const out: Array<{ path: string; mimeType?: string }> = [];
  for (const entry of raw) {
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { path?: unknown }).path === 'string'
    ) {
      const p = (entry as { path: string }).path.trim();
      const mimeType =
        typeof (entry as { mimeType?: unknown }).mimeType === 'string'
          ? (entry as { mimeType: string }).mimeType
          : undefined;
      if (p) out.push({ path: p, ...(mimeType ? { mimeType } : {}) });
    }
  }
  return out;
}

function statusBadge(status: ItemStatus): { label: string; className: string } {
  switch (status) {
    case 'needs_you':
      return {
        label: '需要你',
        className: 'bg-[var(--status-needs-you-soft)] text-needs-you',
      };
    case 'in_progress':
      return {
        label: '进行中',
        className: 'bg-[var(--status-running-soft)] text-running',
      };
    case 'waiting':
      return {
        label: '等待中',
        className: 'bg-[var(--status-waiting-soft)] text-waiting',
      };
    case 'done':
      return {
        label: '已完成',
        className: 'bg-[var(--status-done-soft)] text-done',
      };
    case 'failed':
      return {
        label: '异常失败',
        className: 'bg-[var(--status-error-soft)] text-danger',
      };
    case 'cancelled':
      return {
        label: '已取消',
        className: 'bg-[var(--status-waiting-soft)] text-ink-muted',
      };
  }
}

/**
 * Pure right-hand Items Pane: Event Stream & Owner Decision/Comment Board.
 * - List view: Project filter + New Item + grouped Needs you / In progress / Waiting / Done.
 * - Detail view: Chronological `item_events` timeline (lightweight system lines,
 *   right-aligned owner comments, left-aligned Tina/Bot Markdown cards with one-click
 *   jump capsules to specialist work sessions, plus Item-scoped `Needs you` decision cards).
 * - Bottom composer invokes `items.comment` to write `owner_comment` immediately and
 *   silently wake Tina (works even when the Item is `done`).
 */
export function RightItemsPane() {
  const {
    theme,
    projects,
    bots,
    sessions,
    items,
    approvals,
    itemEventsByItemId,
    itemWakeStatusByItemId,
    itemErrorsByItemId,
    selectedItemId,
    selectedItem,
    setSelectedItemId,
    projectFilterId,
    setProjectFilterId,
    createItem,
    commentOnItem,
    openBotSession,
    resolveApproval,
    openPreview,
    notify,
  } = useTinaStore();

  const [doneExpanded, setDoneExpanded] = useState(false);
  const [creatingItem, setCreatingItem] = useState(false);
  const [newItemTitle, setNewItemTitle] = useState('');
  const [itemDraftsById, setItemDraftsById] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<ItemComposerAttachment[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [multiSelectByApprovalId, setMultiSelectByApprovalId] = useState<
    Record<string, string[]>
  >({});
  const [approvalNotice, setApprovalNotice] = useState<string | null>(null);

  const itemThreadRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const approvalNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const itemComposerIme = useImeGuard();
  const newItemIme = useImeGuard();

  const botNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of bots) {
      map.set(bot.id, bot.name);
    }
    return map;
  }, [bots]);

  const sessionById = useMemo(() => {
    const map = new Map<string, (typeof sessions)[number]>();
    for (const s of sessions) {
      map.set(s.id, s);
    }
    return map;
  }, [sessions]);

  const filteredItems = useMemo(() => {
    if (!projectFilterId) return items;
    return items.filter((i) => i.projectId === projectFilterId);
  }, [items, projectFilterId]);

  const grouped = useMemo(() => {
    const needsYou: Item[] = [];
    const failed: Item[] = [];
    const inProgress: Item[] = [];
    const waiting: Item[] = [];
    const done: Item[] = [];

    for (const item of filteredItems) {
      if (item.status === 'needs_you') {
        needsYou.push(item);
      } else if (item.status === 'failed') {
        failed.push(item);
      } else if (item.status === 'in_progress') {
        inProgress.push(item);
      } else if (item.status === 'waiting') {
        waiting.push(item);
      } else {
        done.push(item);
      }
    }
    return { needsYou, failed, inProgress, waiting, done };
  }, [filteredItems]);

  const activeItemEvents = selectedItemId
    ? itemEventsByItemId[selectedItemId] ?? []
    : [];
  const activeWakeState = selectedItemId
    ? itemWakeStatusByItemId[selectedItemId]
    : undefined;
  const isTinaWaking = activeWakeState?.status === 'running';
  const activeItemError = selectedItemId
    ? itemErrorsByItemId[selectedItemId]
    : undefined;
  const itemDraft = selectedItemId ? (itemDraftsById[selectedItemId] ?? '') : '';
  const hasItemDraft = itemDraft.trim().length > 0;

  useEffect(() => {
    const el = itemThreadRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeItemEvents.length, isTinaWaking]);

  // Clear pending attachments & transient notices when switching between Items
  useEffect(() => {
    setAttachments([]);
    setIsDraggingFiles(false);
    setApprovalNotice(null);
    if (approvalNoticeTimerRef.current) {
      clearTimeout(approvalNoticeTimerRef.current);
      approvalNoticeTimerRef.current = null;
    }
    dragDepthRef.current = 0;
  }, [selectedItemId]);

  useEffect(() => {
    return () => {
      if (approvalNoticeTimerRef.current) {
        clearTimeout(approvalNoticeTimerRef.current);
      }
    };
  }, []);

  const showApprovalNotice = (message: string) => {
    setApprovalNotice(message);
    if (approvalNoticeTimerRef.current) {
      clearTimeout(approvalNoticeTimerRef.current);
    }
    approvalNoticeTimerRef.current = setTimeout(() => {
      setApprovalNotice(null);
      approvalNoticeTimerRef.current = null;
    }, 6000);
  };

  const selectedItemProjectRoot = useMemo(() => {
    if (!selectedItem?.projectId) return undefined;
    return projects.find((p) => p.id === selectedItem.projectId)?.rootPath;
  }, [projects, selectedItem]);

  const activeItemApprovals = useMemo(() => {
    if (!selectedItemId) return [];
    return approvals.filter((a) => a.itemId === selectedItemId);
  }, [approvals, selectedItemId]);

  const resolveBotNameForEvent = (event: ItemEvent): string => {
    if (event.authorBotId && botNameById.has(event.authorBotId)) {
      return botNameById.get(event.authorBotId)!;
    }
    if (event.linkedSessionId) {
      const sess = sessionById.get(event.linkedSessionId);
      if (sess && botNameById.has(sess.botId)) {
        return botNameById.get(sess.botId)!;
      }
    }
    const metaBotName = event.metadata?.['botName'];
    if (typeof metaBotName === 'string' && metaBotName.trim()) {
      return metaBotName.trim();
    }
    if (event.authorRole === 'tina' || event.authorBotId === TINA_SYSTEM_BOT_ID) {
      return 'Tina';
    }
    return '子 Bot';
  };

  /**
   * Resolves the target specialist Bot name for a `linkedSessionId` jump capsule
   * (and `dispatched` card header). Always prioritizes the owner Bot of the target
   * linked session or explicit `metadata.targetBotId` over `event.authorBotId` so
   * a dispatch authored by Tina targeting Jace never mislabels the capsule as Tina.
   */
  const resolveTargetSessionBotName = (event: ItemEvent): string => {
    if (event.linkedSessionId) {
      const sess = sessionById.get(event.linkedSessionId);
      if (sess && botNameById.has(sess.botId)) {
        return botNameById.get(sess.botId)!;
      }
    }
    const metaTargetBotId = event.metadata?.['targetBotId'];
    if (typeof metaTargetBotId === 'string' && botNameById.has(metaTargetBotId)) {
      return botNameById.get(metaTargetBotId)!;
    }
    const metaTargetBotName = event.metadata?.['targetBotName'];
    if (typeof metaTargetBotName === 'string' && metaTargetBotName.trim()) {
      return metaTargetBotName.trim();
    }
    const metaBotId = event.metadata?.['botId'];
    if (typeof metaBotId === 'string' && botNameById.has(metaBotId)) {
      return botNameById.get(metaBotId)!;
    }
    const metaBotName = event.metadata?.['botName'];
    if (typeof metaBotName === 'string' && metaBotName.trim()) {
      return metaBotName.trim();
    }
    if (
      event.authorBotId &&
      event.authorBotId !== TINA_SYSTEM_BOT_ID &&
      botNameById.has(event.authorBotId)
    ) {
      return botNameById.get(event.authorBotId)!;
    }
    if (event.authorBotId && botNameById.has(event.authorBotId)) {
      return botNameById.get(event.authorBotId)!;
    }
    return '子 Bot';
  };

  const appendAttachments = (incoming: ItemComposerAttachment[]) => {
    if (incoming.length === 0) return;
    const accepted: ItemComposerAttachment[] = [];
    for (const item of incoming) {
      if (!item.path || !isAbsoluteLocalPath(item.path)) {
        notify('仅桌面端支持本地文件路径附加与预览，请在 Tina 桌面应用中使用此功能', 'warning');
        continue;
      }
      if (typeof item.size === 'number' && item.size > MAX_ATTACHMENT_BYTES) {
        notify(`文件超过 ${MAX_ATTACHMENT_MB_LABEL} 上限，无法附加：${item.name}`, 'warning');
        continue;
      }
      accepted.push(item);
    }
    if (accepted.length === 0) return;
    setAttachments((prev) => {
      const next = [...prev];
      for (const item of accepted) {
        if (!next.some((existing) => existing.path === item.path)) {
          next.push(item);
        }
      }
      return next;
    });
  };

  const handlePickFilesClick = async () => {
    if (window.tina?.pickFiles) {
      try {
        const picked = await window.tina.pickFiles();
        if (picked && picked.length > 0) {
          appendAttachments(
            picked.map((f) => ({
              name: f.name,
              path: f.path,
              kind: f.kind,
              size: f.size,
              mimeType: f.mimeType,
            })),
          );
        }
      } catch {
        // Ignore dialog cancellation / IPC errors.
      }
      return;
    }
    notify('仅桌面端支持本地文件路径附加与预览，请在 Tina 桌面应用中使用此功能', 'warning');
  };

  const handleDragEnter = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);

    const droppedFiles = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (droppedFiles.length === 0) return;

    const mapped: ItemComposerAttachment[] = [];
    for (const file of droppedFiles) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        notify(`文件超过 ${MAX_ATTACHMENT_MB_LABEL} 上限，无法附加：${file.name}`, 'warning');
        continue;
      }
      const filePath = extractLocalFilePath(file);
      if (!filePath) {
        notify('仅桌面端支持本地文件路径附加与预览，请在 Tina 桌面应用中使用此功能', 'warning');
        continue;
      }
      mapped.push({
        name: file.name || filePath.split('/').pop() || filePath,
        path: filePath,
        kind: classifyFile(file.name, file.type || undefined),
        size: file.size,
        ...(file.type ? { mimeType: file.type } : {}),
      });
    }
    appendAttachments(mapped);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const clipboardData = e.clipboardData;
    if (!clipboardData) return;

    const imageFiles: File[] = [];
    if (clipboardData.items) {
      for (const item of Array.from(clipboardData.items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0 && clipboardData.files) {
      for (const file of Array.from(clipboardData.files)) {
        if (file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name)) {
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0) return;

    const pastedText = clipboardData.getData('text/plain');
    if (!pastedText) {
      e.preventDefault();
    }

    void (async () => {
      for (const file of imageFiles) {
        const fallbackName = file.name || `pasted-image-${Date.now()}.png`;
        if (file.size > MAX_ATTACHMENT_BYTES) {
          notify(`文件超过 ${MAX_ATTACHMENT_MB_LABEL} 上限，无法附加：${fallbackName}`, 'warning');
          continue;
        }
        const mimeType = file.type || 'image/png';
        if (window.tina?.saveClipboardImage) {
          try {
            const dataBase64 = await readFileAsBase64(file);
            const saved = await window.tina.saveClipboardImage({
              dataBase64,
              mimeType,
              fileName: fallbackName,
            });
            if (saved) {
              appendAttachments([saved]);
              continue;
            }
          } catch {
            // Fall back to direct local path check below.
          }
        }
        const resolvedPath = extractLocalFilePath(file);
        if (!resolvedPath) {
          notify('仅桌面端支持本地文件路径附加与预览，请在 Tina 桌面应用中使用此功能', 'warning');
          continue;
        }
        appendAttachments([
          {
            name: fallbackName,
            path: resolvedPath,
            kind: 'image',
            size: file.size,
            mimeType,
          },
        ]);
      }
    })();
  };

  const handleCreateItem = async () => {
    const title = newItemTitle.trim();
    if (!title) return;
    await createItem({
      title,
      projectId: projectFilterId ?? projects[0]?.id ?? null,
    });
    setNewItemTitle('');
    setCreatingItem(false);
  };

  const handleSendItemComment = async () => {
    if (!selectedItem) return;
    const text = itemDraft.trim();
    if (!text) return;
    const outgoingAttachments = attachments.map((a) => ({
      path: a.path,
      ...(a.mimeType ? { mimeType: a.mimeType } : {}),
    }));
    const targetItemId = selectedItem.id;
    setItemDraftsById((prev) => {
      if (!(targetItemId in prev)) return prev;
      const next = { ...prev };
      delete next[targetItemId];
      return next;
    });
    setAttachments([]);
    await commentOnItem(
      targetItemId,
      text,
      outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
    );
  };

  const handleItemKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (itemComposerIme.shouldSubmitOnEnter(e)) {
      e.preventDefault();
      void handleSendItemComment();
    }
  };

  const toggleMultiOption = (approvalId: string, optionId: string) => {
    setMultiSelectByApprovalId((prev) => {
      const current = prev[approvalId] ?? [];
      const exists = current.includes(optionId);
      const next = exists
        ? current.filter((id) => id !== optionId)
        : [...current, optionId];
      return { ...prev, [approvalId]: next };
    });
  };

  const handleDecisionClick = async (approval: Approval, optionId: string) => {
    setResolvingId(approval.id);
    try {
      const result = await resolveApproval({
        approvalId: approval.id,
        selectedOptionId: optionId,
      });
      if (result && !result.ok && result.message) {
        showApprovalNotice(result.message);
      }
    } catch (err) {
      showApprovalNotice(
        err instanceof Error
          ? err.message
          : '该决策已被其他窗口处理，已为你刷新最新状态',
      );
    } finally {
      setResolvingId(null);
    }
  };

  const handleMultiDecisionSubmit = async (approval: Approval) => {
    const selectedIds = multiSelectByApprovalId[approval.id] ?? [];
    if (selectedIds.length === 0) return;
    setResolvingId(approval.id);
    try {
      const result = await resolveApproval({
        approvalId: approval.id,
        selectedOptionId: selectedIds[0],
        selectedOptionIds: selectedIds,
      });
      if (result?.ok) {
        setMultiSelectByApprovalId((prev) => {
          const next = { ...prev };
          delete next[approval.id];
          return next;
        });
      } else if (result && !result.ok && result.message) {
        showApprovalNotice(result.message);
      }
    } catch (err) {
      showApprovalNotice(
        err instanceof Error
          ? err.message
          : '该决策已被其他窗口处理，已为你刷新最新状态',
      );
    } finally {
      setResolvingId(null);
    }
  };

  // =========================================================================
  // In-Place Item Event Stream & Comment Board View
  // =========================================================================
  if (selectedItem) {
    const badge = statusBadge(selectedItem.status);

    return (
      <aside
        data-testid="right-items-pane"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-right text-ink"
      >
        {isDraggingFiles && (
          <div className="pointer-events-none absolute inset-2 z-20 flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed border-accent bg-[var(--bg-right)]/90 text-accent backdrop-blur-[2px]">
            <Upload size={20} strokeWidth={1.6} />
            <span className="text-[12.5px] font-medium">松开以附加文件到待办批示</span>
          </div>
        )}

        <header className="flex h-[var(--titlebar-h)] min-w-0 shrink-0 items-center justify-between gap-2 px-3.5">
          <button
            type="button"
            onClick={() => setSelectedItemId(null)}
            aria-label="Back to Items"
            className="inline-flex min-w-0 items-center gap-1.5 rounded-sm px-1.5 py-1 text-[12.5px] font-medium text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <ArrowLeft size={15} strokeWidth={1.5} className="shrink-0" />
            <span className="shrink-0">待办</span>
          </button>
          <span
            className={`shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}
          >
            {badge.label}
          </span>
        </header>

        <div className="shrink-0 min-w-0 px-4 pb-2.5">
          <h2 className="break-words [overflow-wrap:anywhere] text-[14px] font-semibold leading-snug text-ink">
            {selectedItem.title}
          </h2>
          {selectedItem.summary && (
            <p className="mt-0.5 whitespace-pre-line break-words [overflow-wrap:anywhere] text-[12px] text-ink-secondary">
              {selectedItem.summary}
            </p>
          )}
        </div>
        <div className="tina-inset-divider" />

        {approvalNotice && (
          <div
            data-testid="approval-conflict-notice"
            role="status"
            className="mx-3.5 mt-2.5 flex items-start justify-between gap-2 rounded-md border border-[var(--status-needs-you-soft)] bg-[var(--status-needs-you-soft)] px-2.5 py-2 text-[12px] text-ink"
          >
            <div className="flex min-w-0 items-start gap-1.5">
              <AlertCircle size={14} strokeWidth={1.6} className="mt-0.5 shrink-0 text-needs-you" />
              <span className="leading-snug">{approvalNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setApprovalNotice(null)}
              aria-label="关闭提示"
              className="shrink-0 rounded-xs p-0.5 text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
            >
              <X size={13} strokeWidth={1.5} />
            </button>
          </div>
        )}

        {/* Chronological Item Event Stream + Needs You Decision Cards */}
        <div
          ref={itemThreadRef}
          data-testid="item-detail-thread"
          className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden tina-scroll-gutter px-3.5 py-3 space-y-2.5 select-text"
        >
          {activeItemEvents.length === 0 &&
            activeItemApprovals.length === 0 &&
            !activeItemError &&
            !isTinaWaking && (
              <div className="rounded-md bg-[var(--bg-bubble-ai)] p-3 text-[12.5px] leading-relaxed text-ink-secondary shadow-[var(--shadow-card)]">
                该待办暂无事件记录。在下方留言或下达调整指令，将由 Tina 接手处理。
              </div>
            )}

          {activeItemEvents.map((event) => {
            const timeLabel = formatEventTime(event.createdAt);

            // 1. Minimal lightweight system lines for `created`, `status_changed`, `approval_created`, `approval_resolved`
            if (
              event.kind === 'created' ||
              event.kind === 'status_changed' ||
              event.kind === 'approval_created' ||
              event.kind === 'approval_resolved'
            ) {
              const isResolved = event.kind === 'approval_resolved';
              return (
                <div
                  key={event.id}
                  data-testid={`item-event-${event.id}`}
                  data-event-kind={event.kind}
                  className="flex items-start gap-2 px-1 py-0.5 text-[11.5px] leading-relaxed text-ink-muted"
                >
                  {isResolved ? (
                    <CheckCircle2
                      size={13}
                      strokeWidth={1.75}
                      className="mt-0.5 shrink-0 text-done"
                    />
                  ) : (
                    <span className="mt-[6px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--border-strong)]" />
                  )}
                  <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    <span className={isResolved ? 'text-ink-secondary' : ''}>
                      {event.content}
                    </span>
                    {timeLabel && (
                      <span className="ml-1.5 text-[10.5px] text-ink-muted/75 tabular-nums">
                        {timeLabel}
                      </span>
                    )}
                  </div>
                </div>
              );
            }

            // 2. Owner comment: right-aligned soft bubble + clickable attachments
            if (event.kind === 'owner_comment') {
              const eventAttachments = extractEventAttachments(event);
              return (
                <div
                  key={event.id}
                  data-testid={`item-event-${event.id}`}
                  data-event-kind="owner_comment"
                  className="flex w-full min-w-0 max-w-full flex-col items-end gap-1"
                >
                  <div
                    data-role="owner"
                    className="max-w-[88%] min-w-0 rounded-[12px] rounded-br-[4px] bg-[var(--bg-bubble-user)] px-3 py-2 text-[13px] leading-relaxed text-ink whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
                  >
                    {event.content}
                  </div>
                  {eventAttachments.length > 0 && (
                    <div className="flex max-w-[88%] min-w-0 flex-wrap justify-end gap-1">
                      {eventAttachments.map((att) => {
                        const fileName = att.path.split('/').pop() || att.path;
                        const isImg = classifyFile(fileName, att.mimeType) === 'image';
                        const isAbsAttPath = isAbsoluteLocalPath(att.path);
                        return (
                          <button
                            key={att.path}
                            type="button"
                            onClick={() =>
                              openPreview({
                                kind: 'file',
                                path: att.path,
                                ...(!isAbsAttPath && selectedItemProjectRoot
                                  ? { baseDir: selectedItemProjectRoot }
                                  : {}),
                                mimeType: att.mimeType,
                                title: fileName,
                              })
                            }
                            className="inline-flex max-w-full min-w-0 items-center gap-1 overflow-hidden rounded-sm bg-[var(--bg-surface-soft)] px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
                          >
                            {isImg ? (
                              <ImageIcon size={11} strokeWidth={1.5} className="shrink-0" />
                            ) : (
                              <FileCode2 size={11} strokeWidth={1.5} className="shrink-0" />
                            )}
                            <span className="min-w-0 max-w-[160px] truncate">{fileName}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {timeLabel && (
                    <span className="px-1 text-[10px] text-ink-muted tabular-nums">
                      {timeLabel}
                    </span>
                  )}
                </div>
              );
            }

            // 3. Left-aligned Tina / Bot event cards (`tina_reply`, `progress`, `deliverable`, `dispatched`)
            const authorBotName = resolveBotNameForEvent(event);
            const targetSessionBotName = resolveTargetSessionBotName(event);
            const isDeliverable = event.kind === 'deliverable';
            const isDispatched = event.kind === 'dispatched';
            const kindTag =
              event.kind === 'tina_reply'
                ? 'Tina'
                : event.kind === 'deliverable'
                  ? `交付物 · ${authorBotName}`
                  : event.kind === 'dispatched'
                    ? `派发 · ${targetSessionBotName}`
                    : `进展 · ${authorBotName}`;

            return (
              <div
                key={event.id}
                data-testid={`item-event-${event.id}`}
                data-event-kind={event.kind}
                className="flex w-full min-w-0 max-w-full flex-col items-start gap-1"
              >
                <div className="flex items-center gap-1.5 px-1 text-[10.5px] text-ink-muted">
                  <span className="font-medium text-ink-secondary">{kindTag}</span>
                  {timeLabel && <span className="tabular-nums">{timeLabel}</span>}
                </div>

                <div
                  data-role={event.authorRole}
                  className={`w-full max-w-[94%] min-w-0 overflow-hidden rounded-[12px] rounded-bl-[4px] bg-[var(--bg-bubble-ai)] px-3 py-2 text-ink shadow-[var(--shadow-card)] ${
                    isDeliverable ? 'border-l-2 border-accent' : ''
                  }`}
                >
                  <MarkdownContent
                    content={event.content}
                    theme={theme}
                    sessionId={event.linkedSessionId ?? undefined}
                    baseDir={
                      (event.linkedSessionId
                        ? sessionById.get(event.linkedSessionId)?.worktreePath
                        : undefined) ?? selectedItemProjectRoot
                    }
                    compact
                  />

                  {event.linkedSessionId && (
                    <div className="mt-2 flex max-w-full min-w-0 items-center pt-1">
                      <button
                        type="button"
                        data-testid={`jump-bot-session-${event.linkedSessionId}`}
                        onClick={() => void openBotSession(event.linkedSessionId!)}
                        className="inline-flex max-w-full min-w-0 items-center gap-1 overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-soft)] px-2.5 py-1 text-[11.5px] font-medium text-ink-secondary hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
                      >
                        <span className="min-w-0 truncate">
                          {isDispatched
                            ? `查看 ${targetSessionBotName} 工作会话`
                            : `前往 ${targetSessionBotName} 工作会话`}
                        </span>
                        <ArrowUpRight size={12} strokeWidth={1.75} className="shrink-0" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {/* Needs you decision cards render EXCLUSIVELY inside the opened Item thread */}
          {activeItemApprovals.map((approval) => {
            const isPending = approval.status === 'pending';
            const isMulti =
              approval.selectionMode === 'multi' ||
              approval.selectionMode === 'multiple';
            const selectedMultiIds = multiSelectByApprovalId[approval.id] ?? [];
            const resolvedIds =
              approval.selectedOptionIds && approval.selectedOptionIds.length > 0
                ? approval.selectedOptionIds
                : approval.selectedOptionId
                  ? [approval.selectedOptionId]
                  : [];
            const resolvedLabelText =
              resolvedIds.length > 0
                ? resolvedIds
                    .map(
                      (id) =>
                        approval.options.find((o) => o.id === id)?.label ?? id,
                    )
                    .join('、')
                : approval.status;

            return (
              <div
                key={approval.id}
                data-testid={`needs-you-card-${approval.id}`}
                data-selection-mode={approval.selectionMode}
                className="rounded-md bg-surface p-3 shadow-[var(--shadow-card)] border-l-2 border-needs-you space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-needs-you">
                    <span>需要你</span>
                    {isPending && isMulti && (
                      <span className="rounded-xs bg-[var(--status-needs-you-soft)] px-1.5 py-0.5 text-[10px] font-medium">
                        可多选
                      </span>
                    )}
                  </span>
                  {!isPending && (
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] ${
                        approval.status === 'cancelled' ? 'text-ink-muted' : 'text-done'
                      }`}
                    >
                      <CheckCircle2 size={12} strokeWidth={1.75} />
                      {approval.status === 'cancelled' ? '已取消' : '已处理'}
                    </span>
                  )}
                </div>

                <div className="space-y-1">
                  <p className="break-words [overflow-wrap:anywhere] text-[13px] font-medium text-ink">
                    {approval.title}
                  </p>
                  <p className="whitespace-pre-line break-words [overflow-wrap:anywhere] text-[12.5px] leading-relaxed text-ink-secondary">
                    {approval.prompt}
                  </p>
                </div>

                {isPending ? (
                  isMulti ? (
                    <div className="space-y-2 pt-0.5">
                      <div className="flex flex-col gap-1.5">
                        {approval.options.map((opt) => {
                          const checked = selectedMultiIds.includes(opt.id);
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="checkbox"
                              aria-checked={checked}
                              data-testid={`needs-you-option-${approval.id}-${opt.id}`}
                              disabled={resolvingId === approval.id}
                              onClick={() => toggleMultiOption(approval.id, opt.id)}
                              className={`flex w-full items-center gap-2 rounded-sm border px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:opacity-50 ${
                                checked
                                  ? 'border-accent bg-[var(--accent-soft)] font-medium text-ink'
                                  : 'border-transparent bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                              }`}
                            >
                              <span
                                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                                  checked
                                    ? 'border-accent bg-accent text-white'
                                    : 'border-[var(--border-strong)] bg-surface'
                                }`}
                              >
                                {checked && <Check size={11} strokeWidth={2.25} />}
                              </span>
                              <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                                {opt.label}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="text-[11px] text-ink-muted tabular-nums">
                          已选 {selectedMultiIds.length} 项
                        </span>
                        <button
                          type="button"
                          data-testid={`needs-you-submit-${approval.id}`}
                          disabled={
                            selectedMultiIds.length === 0 || resolvingId === approval.id
                          }
                          onClick={() => void handleMultiDecisionSubmit(approval)}
                          className="rounded-sm bg-[var(--action-primary-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--action-primary-fg)] transition-opacity hover:opacity-90 disabled:opacity-40"
                        >
                          确认提交
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {approval.options.map((opt) => {
                        const isRecommended =
                          opt.id === approval.recommendedOptionId ||
                          opt.style === 'primary';
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={resolvingId === approval.id}
                            onClick={() => void handleDecisionClick(approval, opt.id)}
                            className={`rounded-sm px-2.5 py-1.5 text-[12px] font-medium transition-opacity disabled:opacity-50 ${
                              isRecommended
                                ? 'bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90'
                                : opt.style === 'danger'
                                  ? 'bg-[var(--status-error-soft)] text-danger hover:opacity-90'
                                  : 'bg-[var(--bg-surface-soft)] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  )
                ) : (
                  <div className="rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5 text-[12px] text-ink-secondary">
                    已选择：
                    <span className="font-medium text-ink">
                      {resolvedLabelText}
                    </span>
                  </div>
                )}
              </div>
            );
          })}

          {/* Calm silent-wake status indicator while Tina processes the comment/decision */}
          {isTinaWaking && (
            <div
              data-testid="item-tina-wake-indicator"
              className="flex items-center gap-2 px-1.5 py-1 text-[12px] text-ink-muted"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-running" />
              <span>Tina 正在处理…</span>
            </div>
          )}

          {activeItemError && (
            <div
              role="alert"
              data-testid="item-error-note"
              data-level="error"
              className="flex items-start gap-2 rounded-md border-l-2 border-danger bg-[var(--status-error-soft)] px-3 py-2 text-[12px] leading-relaxed text-danger"
            >
              <AlertCircle size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="text-[11px] font-semibold tracking-tight">
                  处理异常
                </div>
                <p className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed">
                  {activeItemError}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Item comment / instruction composer (always available, even for `done` Items) */}
        <div className="shrink-0 min-w-0 p-3 space-y-1.5">
          {attachments.length > 0 && (
            <div
              data-testid="item-composer-attachments"
              className="flex max-w-full min-w-0 flex-wrap gap-1 px-0.5"
            >
              {attachments.map((att) => (
                <span
                  key={att.path}
                  className="inline-flex max-w-full min-w-0 items-center gap-1 overflow-hidden rounded-sm bg-surface px-2 py-0.5 text-[11px] text-ink-secondary shadow-[var(--shadow-card)]"
                >
                  {att.kind === 'image' ? (
                    <ImageIcon size={11} strokeWidth={1.5} className="shrink-0" />
                  ) : (
                    <FileCode2 size={11} strokeWidth={1.5} className="shrink-0" />
                  )}
                  <span className="min-w-0 max-w-[140px] truncate">{att.name}</span>
                  <button
                    type="button"
                    aria-label={`移除附件 ${att.name}`}
                    onClick={() =>
                      setAttachments((prev) => prev.filter((a) => a.path !== att.path))
                    }
                    className="ml-0.5 shrink-0 rounded-xs text-ink-muted hover:text-ink"
                  >
                    <X size={11} strokeWidth={1.75} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex items-end gap-1.5 rounded-[11px] bg-surface p-2 shadow-[var(--shadow-card)]">
            <button
              type="button"
              data-testid="item-attach-btn"
              onClick={() => void handlePickFilesClick()}
              title="附加文件"
              aria-label="附加文件"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              <Paperclip size={14} strokeWidth={1.6} />
            </button>
            <textarea
              value={itemDraft}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (!selectedItemId) return;
                setItemDraftsById((prev) => ({ ...prev, [selectedItemId]: nextVal }));
              }}
              onKeyDown={handleItemKeyDown}
              onPaste={handlePaste}
              onCompositionStart={itemComposerIme.onCompositionStart}
              onCompositionEnd={itemComposerIme.onCompositionEnd}
              rows={2}
              placeholder="对这个待办留言或下达调整指令，将由 Tina 接手处理…"
              aria-label="对这个待办留言或下达调整指令"
              className="max-h-28 flex-1 resize-none overflow-hidden bg-transparent px-1 py-0.5 text-[12.5px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none"
            />
            <button
              type="button"
              data-testid="item-send-btn"
              onClick={() => void handleSendItemComment()}
              disabled={!hasItemDraft}
              aria-label="发送待办批示"
              title="发送给 Tina 处理 (Enter)"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] disabled:opacity-30 hover:opacity-90 transition-opacity"
            >
              <ArrowUp size={14} strokeWidth={1.75} />
            </button>
          </div>
        </div>
      </aside>
    );
  }

  // =========================================================================
  // Pure Items List View (NO Diff tab, NO inline decision options on list cards)
  // =========================================================================
  const renderItemCard = (item: Item) => {
    const badge = statusBadge(item.status);
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => setSelectedItemId(item.id)}
        className="w-full min-w-0 max-w-full overflow-hidden rounded-md bg-surface p-3 text-left shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors space-y-1"
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
            {item.title}
          </span>
          <span
            className={`shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}
          >
            {badge.label}
          </span>
        </div>
        {item.summary && (
          <p className="line-clamp-2 whitespace-pre-line break-words [overflow-wrap:anywhere] text-[12px] text-ink-secondary">
            {item.summary}
          </p>
        )}
      </button>
    );
  };

  return (
    <aside
      data-testid="right-items-pane"
      className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-right text-ink select-none"
    >
      {/* Pure Items header: title + Project filter + New Item button */}
      <header className="flex h-[var(--titlebar-h)] min-w-0 shrink-0 items-center justify-between gap-2 px-4">
        <span
          data-testid="right-items-heading"
          className="shrink-0 text-[13.5px] font-semibold tracking-tight text-ink"
        >
          待办
        </span>

        <div className="flex items-center gap-1.5">
          {projects.length > 0 && (
            <select
              aria-label="Filter items by project"
              value={projectFilterId ?? ''}
              onChange={(e) => setProjectFilterId(e.target.value || null)}
              className="h-7 max-w-[130px] rounded-sm bg-[var(--bg-surface-soft)] px-2 text-[12px] text-ink-secondary focus:outline-none"
            >
              <option value="">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => setCreatingItem((v) => !v)}
            title="新建待办"
            aria-label="New Item"
            className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
          >
            <Plus size={16} strokeWidth={1.5} />
          </button>
        </div>
      </header>

      {creatingItem && (
        <div className="shrink-0 px-3.5 pb-2.5">
          <div className="flex items-center gap-1.5 rounded-md bg-surface p-2 shadow-[var(--shadow-card)]">
            <input
              type="text"
              value={newItemTitle}
              onChange={(e) => setNewItemTitle(e.target.value)}
              onCompositionStart={newItemIme.onCompositionStart}
              onCompositionEnd={newItemIme.onCompositionEnd}
              onKeyDown={(e) => {
                if (newItemIme.shouldSubmitOnEnter(e, { allowShift: true })) {
                  e.preventDefault();
                  void handleCreateItem();
                }
                if (e.key === 'Escape') setCreatingItem(false);
              }}
              placeholder="输入待办标题…"
              className="flex-1 bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
              autoFocus
            />
            <button
              type="button"
              onClick={() => void handleCreateItem()}
              disabled={!newItemTitle.trim()}
              className="rounded-xs bg-[var(--action-primary-bg)] px-2 py-1 text-[11.5px] font-medium text-[var(--action-primary-fg)] disabled:opacity-40"
            >
              添加
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden tina-scroll-gutter px-3.5 pb-4 pt-1 space-y-4">
        {/* 1. Needs you (always pinned at top) */}
        {grouped.needsYou.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-semibold tracking-wide text-needs-you">
              <span>需要你</span>
              <span className="tabular-nums">{grouped.needsYou.length}</span>
            </div>
            <div className="space-y-2">{grouped.needsYou.map(renderItemCard)}</div>
          </section>
        )}

        {/* 2. Failed (always visible prominently, never buried inside collapsed Done) */}
        {grouped.failed.length > 0 && (
          <section data-testid="items-group-failed" className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-semibold tracking-wide text-danger">
              <span>异常失败</span>
              <span className="tabular-nums">{grouped.failed.length}</span>
            </div>
            <div className="space-y-2">{grouped.failed.map(renderItemCard)}</div>
          </section>
        )}

        {/* 3. In progress */}
        {grouped.inProgress.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-medium tracking-wide text-ink-muted">
              <span>进行中</span>
              <span className="tabular-nums">{grouped.inProgress.length}</span>
            </div>
            <div className="space-y-2">{grouped.inProgress.map(renderItemCard)}</div>
          </section>
        )}

        {/* 4. Waiting */}
        {grouped.waiting.length > 0 && (
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1 text-[11px] font-medium tracking-wide text-ink-muted">
              <span>等待中</span>
              <span className="tabular-nums">{grouped.waiting.length}</span>
            </div>
            <div className="space-y-2">{grouped.waiting.map(renderItemCard)}</div>
          </section>
        )}

        {/* 5. Done (collapsed by default with count) */}
        {grouped.done.length > 0 && (
          <section className="space-y-2">
            <button
              type="button"
              onClick={() => setDoneExpanded((v) => !v)}
              className="flex w-full items-center justify-between rounded-sm px-1 py-0.5 text-[11px] font-medium tracking-wide text-ink-muted hover:text-ink-secondary"
            >
              <span className="inline-flex items-center gap-1">
                {doneExpanded ? (
                  <ChevronDown size={13} strokeWidth={1.5} />
                ) : (
                  <ChevronRight size={13} strokeWidth={1.5} />
                )}
                <span>已完成</span>
              </span>
              <span className="tabular-nums">{grouped.done.length}</span>
            </button>
            {doneExpanded && (
              <div className="space-y-2">{grouped.done.map(renderItemCard)}</div>
            )}
          </section>
        )}

        {filteredItems.length === 0 && (
          <div className="py-12 text-center text-[12.5px] text-ink-muted">
            暂无待办，点击右上角 + 可快速创建。
          </div>
        )}
      </div>
    </aside>
  );
}
