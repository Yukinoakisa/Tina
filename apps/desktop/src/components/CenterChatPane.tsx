import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { Popover } from '@base-ui/react/popover';
import {
  AlertCircle,
  Archive,
  ArrowUp,
  BookmarkPlus,
  Check,
  ChevronDown,
  FileCode2,
  GitBranch,
  GitCompareArrows,
  Globe,
  Image as ImageIcon,
  Link2,
  PanelLeftOpen,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  Square,
  Upload,
  X,
} from 'lucide-react';
import type {
  HarnessId,
  HarnessModelDescriptor,
  HarnessModelEffortOption,
  ThinkingLevel,
} from '@tina/core';
import { extractPreviewChips, type MessagePreviewChip } from '../lib/content-parser.js';
import { useImeGuard } from '../lib/ime-guard.js';
import {
  filterVisibleHarnessesForUi,
  findModelDescriptor,
  getHarnessDisplayName,
  getModelEfforts,
  modelMatchesId,
  resolveActiveEffort,
  resolveEffortForModelSwitch,
  resolveOutgoingModelPayload,
} from '../lib/model-helpers.js';
import { useTinaStore } from '../store/useTinaStore.js';
import { MarkdownContent } from './MarkdownContent.js';
import { QueuedMessagesCard } from './QueuedMessagesCard.js';
import {
  LiveTurnActivity,
  PersistedTurnActivity,
} from './TurnActivityStream.js';

interface ComposerAttachment {
  name: string;
  path: string;
  kind: 'image' | 'file';
  size?: number;
  mimeType?: string;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|avif|heic)$/i;

function classifyFile(name: string, mimeType?: string): 'image' | 'file' {
  if (mimeType?.startsWith('image/')) return 'image';
  return IMAGE_EXT_RE.test(name) ? 'image' : 'file';
}

function formatBytes(size?: number): string | null {
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = res.indexOf(',');
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_MB_LABEL = '20 MB';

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

export function CenterChatPane() {
  const {
    theme,
    projects,
    activeSession,
    activeBot,
    selectedItem,
    sidebarCollapsed,
    setSidebarCollapsed,
    turnsBySessionId,
    streamingBySessionId,
    queueBySessionId,
    harnesses,
    createSession,
    sendMessage,
    stopSession,
    removeQueuedMessage,
    interruptNowQueuedMessage,
    forkSession,
    rewindSession,
    rememberRedline,
    switchSessionModel,
    switchSessionHarness,
    openPreview,
    notify,
  } = useTinaStore();

  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [activeProviderTab, setActiveProviderTab] = useState<string>('');
  const [syncWithSelectedItem, setSyncWithSelectedItem] = useState(true);
  const [focusedComposer, setFocusedComposer] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const composerIme = useImeGuard();

  const turns = activeSession ? turnsBySessionId[activeSession.id] ?? [] : [];
  const streaming = activeSession ? streamingBySessionId[activeSession.id] : undefined;
  const sessionQueue = activeSession ? queueBySessionId[activeSession.id] ?? [] : [];
  const activeSessionBaseDir = useMemo(() => {
    if (!activeSession) return undefined;
    if (activeSession.worktreePath) return activeSession.worktreePath;
    if (activeSession.repoPath) return activeSession.repoPath;
    if (activeSession.projectId) {
      return projects.find((p) => p.id === activeSession.projectId)?.rootPath;
    }
    return undefined;
  }, [activeSession, projects]);
  const isStreaming =
    Boolean(streaming?.active) || activeSession?.status === 'streaming';
  const isArchived = activeSession?.status === 'archived';
  const hasOutgoingContent = draft.trim().length > 0 || attachments.length > 0;

  // Auto-grow composer textarea up to 200px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  // Auto-scroll to bottom on new turns or streaming deltas (reasoning, tools, text)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    turns.length,
    streaming?.active,
    streaming?.text,
    streaming?.reasoning,
    streaming?.toolCalls.length,
    streaming?.steps.length,
  ]);

  const currentHarnessId = (activeSession?.harnessId ?? 'mock') as HarnessId;
  const currentModelId = activeSession?.modelId ?? 'default';
  const currentThinking: ThinkingLevel = activeSession?.thinkingLevel ?? 'medium';

  const currentHarness = useMemo(
    () => harnesses.find((h) => h.id === currentHarnessId),
    [harnesses, currentHarnessId],
  );

  const activeModelDescriptor = useMemo(
    () => findModelDescriptor(currentHarness, currentModelId),
    [currentHarness, currentModelId],
  );

  const activeModelEfforts = useMemo(
    () => getModelEfforts(activeModelDescriptor),
    [activeModelDescriptor],
  );

  const activeEffort = useMemo(
    () => resolveActiveEffort(activeModelDescriptor, currentModelId, currentThinking),
    [activeModelDescriptor, currentModelId, currentThinking],
  );

  const currentHarnessName = useMemo(
    () => getHarnessDisplayName(currentHarness, currentHarnessId),
    [currentHarness, currentHarnessId],
  );

  const currentModelLabel = useMemo(() => {
    if (activeModelDescriptor) {
      return activeModelDescriptor.displayName;
    }
    return currentModelId;
  }, [activeModelDescriptor, currentModelId]);

  const providerHarnesses = useMemo(() => {
    return filterVisibleHarnessesForUi(harnesses).filter(
      (h) => h.models.length > 0 || h.available,
    );
  }, [harnesses]);

  // Keep active provider tab synced with current harness when opening popover
  useEffect(() => {
    if (modelPopoverOpen) {
      const hasCurrent = providerHarnesses.some((h) => String(h.id) === String(currentHarnessId));
      if (hasCurrent) {
        setActiveProviderTab(String(currentHarnessId));
      } else if (providerHarnesses.length > 0) {
        setActiveProviderTab(String(providerHarnesses[0]!.id));
      }
    }
  }, [modelPopoverOpen, currentHarnessId, providerHarnesses]);

  const effectiveProviderTab = useMemo(() => {
    if (
      activeProviderTab &&
      providerHarnesses.some((h) => String(h.id) === activeProviderTab)
    ) {
      return activeProviderTab;
    }
    if (providerHarnesses.some((h) => String(h.id) === String(currentHarnessId))) {
      return String(currentHarnessId);
    }
    return providerHarnesses[0] ? String(providerHarnesses[0].id) : '';
  }, [activeProviderTab, providerHarnesses, currentHarnessId]);

  const activeProviderHarness = useMemo(
    () => providerHarnesses.find((h) => String(h.id) === effectiveProviderTab),
    [providerHarnesses, effectiveProviderTab],
  );

  const searchFilteredHarnesses = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return [];
    return providerHarnesses
      .map((h) => {
        const groupLabel = getHarnessDisplayName(h).toLowerCase();
        return {
          ...h,
          models: h.models.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              (m.baseModelId ?? '').toLowerCase().includes(q) ||
              m.displayName.toLowerCase().includes(q) ||
              groupLabel.includes(q) ||
              h.name.toLowerCase().includes(q) ||
              String(h.id).toLowerCase().includes(q),
          ),
        };
      })
      .filter((h) => h.models.length > 0);
  }, [providerHarnesses, modelSearch]);

  const appendAttachments = (incoming: ComposerAttachment[]) => {
    if (incoming.length === 0) return;
    const accepted: ComposerAttachment[] = [];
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

    // Browser / non-Electron mode cannot expose real local absolute paths
    notify('仅桌面端支持本地文件路径附加与预览，请在 Tina 桌面应用中使用此功能', 'warning');
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length > 0) {
      const mapped: ComposerAttachment[] = [];
      for (const file of files) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          notify(`文件超过 ${MAX_ATTACHMENT_MB_LABEL} 上限，无法附加：${file.name}`, 'warning');
          continue;
        }
        const filePath = extractLocalFilePath(file);
        if (!filePath) {
          notify('仅桌面端支持本地文件路径附加与预览，请在 Tina 桌面应用中使用此功能', 'warning');
          continue;
        }
        const kind = classifyFile(file.name, file.type || undefined);
        mapped.push({
          name: file.name,
          path: filePath,
          kind,
          size: file.size,
          ...(file.type ? { mimeType: file.type } : {}),
        });
      }
      appendAttachments(mapped);
    }
    e.target.value = '';
  };

  const handleDragEnter = (e: DragEvent<HTMLElement>) => {
    if (isArchived || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleDragOver = (e: DragEvent<HTMLElement>) => {
    if (isArchived || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: DragEvent<HTMLElement>) => {
    if (isArchived || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLElement>) => {
    if (isArchived || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);

    const droppedFiles = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (droppedFiles.length === 0) return;

    const mapped: ComposerAttachment[] = [];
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
      const kind = classifyFile(file.name, file.type || undefined);
      mapped.push({
        name: file.name || filePath.split('/').pop() || filePath,
        path: filePath,
        kind,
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
          notify(
            `文件超过 ${MAX_ATTACHMENT_MB_LABEL} 上限，无法附加：${fallbackName}`,
            'warning',
          );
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

  const handleSend = async () => {
    if (!activeSession || isArchived) return;
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;

    const linkedItemId =
      selectedItem && syncWithSelectedItem ? selectedItem.id : null;

    setDraft('');
    const outgoingAttachments = attachments;
    setAttachments([]);

    const promptText =
      trimmed ||
      outgoingAttachments.map((a) => `Attached ${a.kind}: ${a.name}`).join('\n');

    const outgoingModel = resolveOutgoingModelPayload(
      activeModelDescriptor,
      currentModelId,
      currentThinking,
    );

    await sendMessage({
      sessionId: activeSession.id,
      prompt: promptText,
      linkedItemId,
      attachments:
        outgoingAttachments.length > 0
          ? outgoingAttachments.map((a) => ({
              path: a.path,
              ...(a.mimeType ? { mimeType: a.mimeType } : {}),
            }))
          : undefined,
      harnessId: currentHarnessId,
      modelId: outgoingModel.modelId,
      ...(outgoingModel.thinkingLevel
        ? { thinkingLevel: outgoingModel.thinkingLevel }
        : {}),
      deliveryMode: 'queue',
    });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composerIme.shouldSubmitOnEnter(e)) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleSelectModel = async (
    harnessId: HarnessId,
    model: HarnessModelDescriptor,
  ) => {
    if (!activeSession) return;
    const targetHarness = harnesses.find((h) => h.id === harnessId);
    if (!targetHarness?.available) return;
    setModelPopoverOpen(false);
    setModelSearch('');

    const desiredLevel = activeEffort?.level ?? currentThinking;
    const reconciled = resolveEffortForModelSwitch(model, desiredLevel);

    if (harnessId !== activeSession.harnessId) {
      await switchSessionHarness(
        activeSession.id,
        harnessId,
        reconciled.modelId,
        reconciled.thinkingLevel,
      );
    } else {
      await switchSessionModel(
        activeSession.id,
        reconciled.modelId,
        reconciled.thinkingLevel,
      );
    }
  };

  const handleSelectEffort = async (option: HarnessModelEffortOption) => {
    if (!activeSession) return;
    const nextModelId =
      option.resolvedModelId ??
      activeModelDescriptor?.baseModelId ??
      activeModelDescriptor?.id ??
      currentModelId;
    await switchSessionModel(
      activeSession.id,
      nextModelId,
      option.level as ThinkingLevel,
    );
  };

  const renderPreviewChipIcon = (chip: MessagePreviewChip) => {
    if (chip.target.kind === 'diff') {
      return <GitCompareArrows size={14} strokeWidth={1.5} className="text-accent" />;
    }
    if (chip.target.kind === 'file') {
      return <FileCode2 size={14} strokeWidth={1.5} className="text-ink-secondary" />;
    }
    return <Globe size={14} strokeWidth={1.5} className="text-ink-secondary" />;
  };

  const renderModelRow = (harnessId: HarnessId, available: boolean, m: HarnessModelDescriptor) => {
    const selected =
      harnessId === currentHarnessId && modelMatchesId(m, currentModelId);
    const efforts = getModelEfforts(m);
    const effortHint =
      efforts.length > 1
        ? `${efforts[0]!.label}–${efforts[efforts.length - 1]!.label}`
        : efforts.length === 1
          ? efforts[0]!.label
          : null;

    return (
      <button
        key={`${harnessId}:${m.id}`}
        type="button"
        disabled={!available}
        onClick={() => void handleSelectModel(harnessId, m)}
        className={`flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left transition-colors ${
          !available
            ? 'cursor-not-allowed opacity-45 text-ink-muted'
            : selected
              ? 'bg-[var(--bg-active)] text-ink font-medium'
              : 'text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink'
        }`}
      >
        <span className="truncate">{m.displayName}</span>
        <span className="flex shrink-0 items-center gap-1.5">
          {effortHint && (
            <span className="rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 text-[10.5px] font-normal text-ink-muted">
              {effortHint}
            </span>
          )}
          {selected && (
            <Check size={14} strokeWidth={1.75} className="shrink-0 text-accent" />
          )}
        </span>
      </button>
    );
  };

  return (
    <main
      data-testid="center-chat-pane"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-canvas"
    >
      {/* Gentle Drag & Drop overlay */}
      {isDraggingFiles && (
        <div
          data-testid="file-drop-overlay"
          className="pointer-events-none absolute inset-3 z-30 flex flex-col items-center justify-center gap-2 rounded-[14px] border-2 border-dashed border-accent bg-[var(--bg-canvas)]/90 backdrop-blur-[2px]"
        >
          <Upload size={22} strokeWidth={1.6} className="text-accent" />
          <p className="text-[13.5px] font-medium text-ink">
            Drop files or images to attach
          </p>
          <p className="text-[12px] text-ink-muted">
            Release to add directly to your message
          </p>
        </div>
      )}

      {/* Ultra-minimal top header: Bot / Session title only (no Rollover button) */}
      <header
        className={`tina-drag-region flex h-[var(--titlebar-h)] min-w-0 shrink-0 items-center justify-between overflow-hidden pr-5 ${
          sidebarCollapsed ? 'pl-[84px]' : 'pl-5'
        }`}
      >
        <div className="tina-no-drag flex min-w-0 items-center gap-2">
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Expand sidebar"
              title="Expand sidebar (⌘\)"
              className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
            >
              <PanelLeftOpen size={16} strokeWidth={1.5} />
            </button>
          )}
          <span className="text-[12.5px] font-medium text-ink-muted shrink-0">
            {activeBot?.name ?? 'Tina'}
          </span>
          <span className="text-[12px] text-ink-muted/50">/</span>
          <h1 className="truncate text-[13.5px] font-medium tracking-tight text-ink">
            {activeSession?.title ?? 'Workspace'}
          </h1>
          {isArchived && (
            <span className="shrink-0 rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 text-[11px] font-normal text-ink-muted">
              Archived
            </span>
          )}
        </div>
      </header>

      {/* Clear read-only notice & quick New Session CTA when browsing an archived session */}
      {isArchived && activeSession && (
        <div
          data-testid="archived-session-banner"
          role="status"
          className="shrink-0 px-6 pb-2"
        >
          <div className="mx-auto flex max-w-[var(--chat-max-w)] items-center justify-between gap-3 rounded-md bg-[var(--bg-surface-soft)] px-3.5 py-2 text-[12.5px] text-ink-secondary">
            <div className="flex min-w-0 items-center gap-2">
              <Archive size={14} strokeWidth={1.5} className="shrink-0 text-ink-muted" />
              <span className="truncate">
                Archived session · Read-only history
              </span>
            </div>
            <button
              type="button"
              data-testid="new-session-from-archived-btn"
              onClick={() => void createSession(activeSession.botId)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-sm bg-[var(--action-primary-bg)] px-2.5 py-1 text-[12px] font-medium text-[var(--action-primary-fg)] hover:opacity-90 transition-opacity"
            >
              <Plus size={13} strokeWidth={1.75} />
              <span>New session from here</span>
            </button>
          </div>
        </div>
      )}

      {/* Pure Conversation Stream (max 720px centered) */}
      <div
        ref={scrollRef}
        data-testid="center-chat-scroll"
        className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden tina-scroll-gutter-both px-6 py-4 select-text"
      >
        <div className="mx-auto flex w-full min-w-0 max-w-[var(--chat-max-w)] flex-col gap-5 pb-4">
          {activeSession?.handoffSummary && (
            <div
              data-testid="rollover-handoff-banner"
              className="min-w-0 max-w-full rounded-md bg-[var(--bg-surface-soft)] px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-secondary whitespace-pre-wrap break-words"
            >
              {activeSession.handoffSummary}
            </div>
          )}

          {turns.length === 0 && !streaming && (
            <div className="py-16 text-center space-y-2">
              <p className="text-[15px] font-medium text-ink">
                {activeBot?.name ?? 'Tina'} is ready
              </p>
              <p className="text-[13px] text-ink-muted">
                Start a conversation, drop files or images, or open an Item on the right.
              </p>
            </div>
          )}

          {turns.map((turn, idx) => {
            const key = `${turn.turnId}-${turn.role}-${idx}`;
            const chips = activeSession
              ? extractPreviewChips({
                  content: turn.content,
                  sessionId: activeSession.id,
                  turnId: turn.turnId,
                  worktreePath: activeSession.worktreePath,
                  baseDir: activeSessionBaseDir,
                  commitSha: turn.commitSha,
                  diffSummary: turn.diffSummary,
                  attachments: turn.attachments,
                })
              : [];

            if (turn.role === 'system') {
              const isError = turn.level === 'error';
              return (
                <div
                  key={key}
                  role={isError ? 'alert' : 'status'}
                  data-testid={isError ? 'session-error-note' : 'session-system-note'}
                  data-level={turn.level ?? 'info'}
                  className={`flex min-w-0 max-w-full items-start gap-2.5 rounded-md border-l-2 px-3.5 py-2.5 text-[12.5px] leading-relaxed ${
                    isError
                      ? 'border-danger bg-[var(--status-error-soft)] text-danger'
                      : 'border-accent bg-[var(--bg-surface-soft)] text-ink-secondary'
                  }`}
                >
                  <AlertCircle size={15} strokeWidth={1.75} className="mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-[11.5px] font-semibold tracking-tight">
                      {isError ? 'Execution error' : 'System notice'}
                    </div>
                    <p className="whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed">
                      {turn.content}
                    </p>
                  </div>
                </div>
              );
            }

            if (turn.role === 'user') {
              return (
                <div key={key} className="group flex w-full min-w-0 max-w-full flex-col items-end gap-1.5">
                  <div className="max-w-[78%] min-w-0 rounded-[14px] rounded-br-[4px] bg-[var(--bg-bubble-user)] px-4 py-2.5 text-[14px] leading-[1.65] text-ink whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                    {turn.content}
                  </div>
                  {chips.length > 0 && (
                    <div className="flex max-w-[78%] min-w-0 flex-wrap justify-end gap-1.5">
                      {chips.map((chip) => (
                        <button
                          key={chip.id}
                          type="button"
                          onClick={() => openPreview(chip.target, chip.inlinePatch)}
                          className="inline-flex items-center gap-1.5 rounded-sm bg-surface px-2.5 py-1 text-[12px] text-ink-secondary shadow-[var(--shadow-card)] hover:text-ink transition-colors"
                        >
                          {renderPreviewChipIcon(chip)}
                          <span className="max-w-[200px] truncate">{chip.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            }

            return (
              <article
                key={key}
                data-testid={`assistant-turn-${turn.turnId}`}
                className="group flex w-full min-w-0 max-w-full flex-col gap-2"
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2 text-[12px] text-ink-muted">
                    <span className="truncate font-medium text-ink-secondary">
                      {activeBot?.name ?? 'Tina'}
                    </span>
                    {turn.modelId && (
                      <span className="truncate font-mono text-[11px]">{turn.modelId}</span>
                    )}
                    {turn.interrupted ? (
                      <span
                        data-testid={`turn-interrupted-badge-${turn.turnId}`}
                        className="rounded-xs bg-[var(--bg-surface-soft)] px-1.5 py-0.5 text-[11px] text-ink-muted"
                      >
                        已中断
                      </span>
                    ) : turn.aborted ? (
                      <span className="rounded-xs bg-[var(--status-error-soft)] px-1.5 py-0.5 text-[11px] text-danger">
                        Stopped
                      </span>
                    ) : null}
                  </div>

                  {/* Lightweight hover action bar: Fork / Rewind / Remember */}
                  {activeSession && (
                    <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 flex items-center gap-1 transition-opacity">
                      <button
                        type="button"
                        onClick={() => void forkSession(activeSession.id, turn.turnId)}
                        title="Fork from this turn"
                        className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                      >
                        <GitBranch size={13} strokeWidth={1.5} />
                        <span>Fork</span>
                      </button>
                      {!isArchived && (
                        <button
                          type="button"
                          onClick={() => void rewindSession(activeSession.id, turn.turnId)}
                          title="Rewind to this turn"
                          className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                        >
                          <RotateCcw size={13} strokeWidth={1.5} />
                          <span>Rewind</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void rememberRedline({
                            layer: 'bot_memory',
                            botSlug: activeBot?.slug ?? 'tina',
                            text: turn.content.slice(0, 240),
                          })
                        }
                        title="Remember as redline"
                        className="inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-muted hover:bg-[var(--bg-hover)] hover:text-ink"
                      >
                        <BookmarkPlus size={13} strokeWidth={1.5} />
                        <span>Remember</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Chronological per-step collapsible timeline */}
                <PersistedTurnActivity
                  sessionId={activeSession?.id}
                  turnId={turn.turnId}
                  turnKey={turn.turnId}
                  steps={turn.steps}
                  reasoning={turn.reasoning}
                  thinkingTokens={turn.thinkingTokens}
                  thinkingDurationMs={turn.thinkingDurationMs}
                  toolCalls={turn.toolCalls}
                  timestamp={turn.timestamp}
                  aborted={turn.aborted}
                  interrupted={turn.interrupted}
                />

                {/* Borderless, bubbleless AI Markdown body (with quiet placeholder if completed reply is empty) */}
                {(() => {
                  const hasSteps = Boolean(
                    (turn.steps && turn.steps.length > 0) ||
                      turn.reasoning?.trim() ||
                      (turn.thinkingTokens && turn.thinkingTokens > 0) ||
                      (turn.toolCalls && turn.toolCalls.length > 0),
                  );
                  const isEmptyCompletedReply =
                    !turn.aborted &&
                    !turn.interrupted &&
                    turn.content.trim().length === 0 &&
                    !hasSteps;

                  if (isEmptyCompletedReply) {
                    return (
                      <p
                        data-testid={`empty-reply-placeholder-${turn.turnId}`}
                        className="text-[12.5px] italic text-ink-muted"
                      >
                        （模型未返回内容）
                      </p>
                    );
                  }

                  return (
                    <MarkdownContent
                      content={turn.content}
                      theme={theme}
                      sessionId={activeSession?.id}
                      baseDir={activeSessionBaseDir}
                    />
                  );
                })()}

                {/* Interactive Diff / File / URL cards that slide out the Preview Split Pane */}
                {chips.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {chips.map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        data-testid={chip.diffStats ? `diff-summary-chip-${turn.turnId}` : undefined}
                        onClick={() => openPreview(chip.target, chip.inlinePatch)}
                        className="inline-flex items-center gap-2 rounded-md bg-surface px-3 py-1.5 text-left text-[12.5px] text-ink shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors"
                      >
                        {renderPreviewChipIcon(chip)}
                        <span
                          className={`max-w-[220px] truncate font-medium ${
                            chip.diffStats ? 'font-mono text-[12px] tabular-nums' : ''
                          }`}
                        >
                          {chip.label}
                        </span>
                        {chip.subtitle && (
                          <span className="max-w-[180px] truncate text-[11px] text-ink-muted">
                            {chip.subtitle}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            );
          })}

          {/* Live streaming buffer: unified collapsible thinking & tool summary + streaming markdown */}
          {streaming?.active && (
            <article
              data-testid="live-streaming-turn"
              className="flex w-full min-w-0 max-w-full flex-col gap-2"
            >
              <div className="flex min-w-0 items-center gap-2 text-[12px] text-ink-muted">
                <span className="truncate font-medium text-ink-secondary">
                  {activeBot?.name ?? 'Tina'}
                </span>
              </div>
              <LiveTurnActivity
                sessionId={activeSession?.id}
                streaming={streaming}
              />
              {streaming.text && (
                <MarkdownContent
                  content={streaming.text}
                  isAnimating
                  theme={theme}
                  sessionId={activeSession?.id}
                />
              )}
            </article>
          )}
        </div>
      </div>

      {/* Mainstream Rounded Bottom Composer or Read-Only Archived Footer (max 720px centered) */}
      <div
        data-testid="center-chat-composer-shell"
        className="shrink-0 min-w-0 px-6 pb-4 pt-1"
      >
        <div className="mx-auto w-full min-w-0 max-w-[var(--chat-max-w)] space-y-1.5">
          {isArchived && activeSession ? (
            <div
              data-testid="archived-session-readonly-footer"
              className="flex items-center justify-between gap-3 rounded-[14px] bg-[var(--bg-surface-soft)] px-4 py-3 text-[12.5px] text-ink-muted"
            >
              <span>
                This archived session is read-only. Start a fresh session to keep chatting with{' '}
                {activeBot?.name ?? 'Tina'}.
              </span>
              <button
                type="button"
                onClick={() => void createSession(activeSession.botId)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-sm bg-surface px-2.5 py-1 text-[12px] font-medium text-ink shadow-[var(--shadow-card)] hover:bg-[var(--bg-elevated)] transition-colors"
              >
                <Plus size={13} strokeWidth={1.75} />
                <span>New session</span>
              </button>
            </div>
          ) : (
            <>
              {/* Lightweight pending queue card anchored cleanly above the composer */}
              {activeSession && (
                <QueuedMessagesCard
                  queue={sessionQueue}
                  onInterruptNow={(queueId) =>
                    void interruptNowQueuedMessage(activeSession.id, queueId)
                  }
                  onRemove={(queueId) =>
                    void removeQueuedMessage(activeSession.id, queueId)
                  }
                />
              )}

              {selectedItem && (
            <div className="flex items-center justify-between px-2 text-[11.5px] text-ink-muted">
              <span className="flex items-center gap-1.5 truncate">
                <Link2 size={12} strokeWidth={1.5} className="text-accent shrink-0" />
                <span className="truncate">
                  {syncWithSelectedItem
                    ? `Syncing messages to Item: ${selectedItem.title}`
                    : `Item open on right: ${selectedItem.title}`}
                </span>
              </span>
              <button
                type="button"
                onClick={() => setSyncWithSelectedItem((v) => !v)}
                className="shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink"
              >
                {syncWithSelectedItem ? 'Pause sync' : 'Link to Item'}
              </button>
            </div>
          )}

          <div
            data-testid="center-chat-composer"
            className="min-w-0 max-w-full rounded-[14px] bg-surface p-2.5 transition-shadow"
            style={{
              boxShadow: focusedComposer
                ? 'var(--shadow-composer-focus)'
                : 'var(--shadow-composer)',
            }}
          >
            {/* Hidden native file input fallback for non-Electron environments */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              aria-label="Choose files to attach"
              data-testid="attachment-file-input"
              onChange={handleFileInputChange}
              className="hidden"
            />

            {/* Attachments chips strip */}
            {attachments.length > 0 && (
              <div
                data-testid="composer-attachments"
                className="mb-2 flex flex-wrap gap-1.5 px-1"
              >
                {attachments.map((att) => {
                  const formattedSize = formatBytes(att.size);
                  return (
                    <span
                      key={att.path}
                      title={att.path}
                      data-testid="composer-attachment-chip"
                      className="inline-flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2 py-0.5 text-[12px] text-ink-secondary"
                    >
                      {att.kind === 'image' ? (
                        <ImageIcon size={12} strokeWidth={1.5} className="text-accent shrink-0" />
                      ) : (
                        <Paperclip size={12} strokeWidth={1.5} className="shrink-0" />
                      )}
                      <span className="max-w-[180px] truncate">{att.name}</span>
                      {formattedSize && (
                        <span className="text-[10.5px] text-ink-muted tabular-nums">
                          {formattedSize}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setAttachments((prev) => prev.filter((a) => a.path !== att.path))
                        }
                        aria-label={`Remove ${att.name}`}
                        className="text-ink-muted hover:text-ink"
                      >
                        <X size={12} strokeWidth={1.5} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            {/* Auto-growing multiline input (never disabled while streaming) */}
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              onCompositionStart={composerIme.onCompositionStart}
              onCompositionEnd={composerIme.onCompositionEnd}
              onPaste={handlePaste}
              onFocus={() => setFocusedComposer(true)}
              onBlur={() => setFocusedComposer(false)}
              rows={2}
              placeholder={
                isStreaming
                  ? `生成中可继续输入，按 Enter 加入排队...`
                  : `Message ${activeBot?.name ?? 'Tina'}...`
              }
              aria-label="Message composer"
              className="w-full resize-none bg-transparent px-1.5 py-1 text-[14px] leading-[1.6] text-ink placeholder:text-ink-muted focus:outline-none"
            />

            {/* Bottom toolbar */}
            <div className="flex items-end justify-between gap-2 pt-1.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                {/* Native file/image picker trigger */}
                <button
                  type="button"
                  onClick={() => void handlePickFilesClick()}
                  title="Attach files or images"
                  aria-label="Attach file"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
                >
                  <Plus size={16} strokeWidth={1.5} />
                </button>

                {/* Provider-grouped Harness + Model hot-switch Popover (Base UI) */}
                <Popover.Root
                  open={modelPopoverOpen}
                  onOpenChange={setModelPopoverOpen}
                >
                  <Popover.Trigger
                    aria-label="Select harness and model"
                    className="inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-sm px-2 text-[12px] text-ink-secondary hover:bg-[var(--bg-hover)] hover:text-ink transition-colors"
                  >
                    <span className="shrink-0 font-medium text-ink">{currentHarnessName}</span>
                    <span className="shrink-0 text-ink-muted">·</span>
                    <span className="max-w-[160px] truncate">{currentModelLabel}</span>
                    <ChevronDown size={13} strokeWidth={1.5} className="shrink-0 text-ink-muted" />
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner side="top" align="start" sideOffset={8}>
                      <Popover.Popup
                        data-testid="model-picker-popover"
                        className="z-50 w-[360px] rounded-lg bg-elevated p-2.5 text-[12.5px] text-ink shadow-[var(--shadow-popover)]"
                      >
                        <div className="mb-2 flex items-center gap-1.5 rounded-sm bg-[var(--bg-surface-soft)] px-2.5 py-1.5">
                          <Search size={14} strokeWidth={1.5} className="text-ink-muted" />
                          <input
                            type="text"
                            value={modelSearch}
                            onChange={(e) => setModelSearch(e.target.value)}
                            placeholder="Search models..."
                            aria-label="Search models"
                            className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted focus:outline-none"
                          />
                        </div>

                        {modelSearch.trim() ? (
                          <div
                            data-testid="model-search-results"
                            className="max-h-[260px] overflow-y-auto space-y-2.5"
                          >
                            {searchFilteredHarnesses.length === 0 ? (
                              <div className="py-6 text-center text-[12px] text-ink-muted">
                                No matching models
                              </div>
                            ) : (
                              searchFilteredHarnesses.map((h) => (
                                <div key={h.id} className="space-y-0.5">
                                  <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-medium text-ink-muted">
                                    <span>{getHarnessDisplayName(h)}</span>
                                    <span className={h.available ? 'text-done' : 'text-ink-muted'}>
                                      {h.available ? h.version ?? 'ready' : 'not installed'}
                                    </span>
                                  </div>
                                  {h.models.map((m) =>
                                    renderModelRow(h.id, h.available, m),
                                  )}
                                </div>
                              ))
                            )}
                          </div>
                        ) : (
                          <div className="space-y-2">
                            {/* Provider / Harness Tabs */}
                            <div
                              role="tablist"
                              aria-label="Model providers"
                              data-testid="model-provider-tabs"
                              className="flex flex-wrap items-center gap-1 rounded-sm bg-[var(--bg-surface-soft)] p-1"
                            >
                              {providerHarnesses.map((h) => {
                                const tabId = String(h.id);
                                const isActiveTab = tabId === effectiveProviderTab;
                                return (
                                  <button
                                    key={tabId}
                                    type="button"
                                    role="tab"
                                    aria-selected={isActiveTab}
                                    onClick={() => setActiveProviderTab(tabId)}
                                    className={`inline-flex items-center gap-1.5 rounded-[5px] px-2 py-1 text-[11.5px] transition-colors ${
                                      isActiveTab
                                        ? 'bg-surface font-medium text-ink shadow-[var(--shadow-card)]'
                                        : 'text-ink-muted hover:text-ink-secondary'
                                    }`}
                                  >
                                    <span
                                      className={`h-1.5 w-1.5 rounded-full ${
                                        h.available ? 'bg-done' : 'bg-ink-muted/40'
                                      }`}
                                    />
                                    <span>{getHarnessDisplayName(h)}</span>
                                  </button>
                                );
                              })}
                            </div>

                            {/* Models in selected Provider group */}
                            {activeProviderHarness && (
                              <div
                                data-testid="model-provider-list"
                                className="max-h-[240px] overflow-y-auto space-y-0.5"
                              >
                                <div className="flex items-center justify-between px-2 py-0.5 text-[11px] text-ink-muted">
                                  <span>{getHarnessDisplayName(activeProviderHarness)}</span>
                                  <span
                                    className={
                                      activeProviderHarness.available
                                        ? 'text-done'
                                        : 'text-ink-muted'
                                    }
                                  >
                                    {activeProviderHarness.available
                                      ? activeProviderHarness.version ?? 'ready'
                                      : 'not installed'}
                                  </span>
                                </div>
                                {activeProviderHarness.models.map((m) =>
                                  renderModelRow(
                                    activeProviderHarness.id,
                                    activeProviderHarness.available,
                                    m,
                                  ),
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>

                {/* Dynamic Thinking Depth selector (hidden automatically when model has no efforts) */}
                {activeModelEfforts.length > 0 && (
                  <div
                    role="group"
                    aria-label="Thinking depth"
                    data-testid="thinking-depth-control"
                    className="inline-flex min-h-7 max-w-full flex-wrap items-center rounded-sm bg-[var(--bg-surface-soft)] p-0.5"
                  >
                    {activeModelEfforts.map((opt) => {
                      const active = activeEffort?.level === opt.level;
                      return (
                        <button
                          key={opt.level}
                          type="button"
                          aria-pressed={active}
                          onClick={() => void handleSelectEffort(opt)}
                          className={`h-6 whitespace-nowrap rounded-[4px] ${
                            activeModelEfforts.length >= 5 ? 'px-1.5' : 'px-2'
                          } text-[11.5px] transition-colors ${
                            active
                              ? 'bg-surface font-medium text-ink shadow-[var(--shadow-card)]'
                              : 'text-ink-muted hover:text-ink-secondary'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* High-contrast monochrome Send / Queue Send + Atomic Stop buttons */}
              {isStreaming && activeSession ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="stop-generation-btn"
                    onClick={() => void stopSession(activeSession.id)}
                    aria-label="Stop generation"
                    title="停止生成"
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] transition-all ${
                      hasOutgoingContent
                        ? 'bg-[var(--bg-surface-soft)] text-ink hover:bg-[var(--status-error-soft)] hover:text-danger'
                        : 'bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90'
                    }`}
                  >
                    <Square size={12} strokeWidth={2} className="fill-current" />
                  </button>
                  {hasOutgoingContent && (
                    <button
                      type="button"
                      data-testid="queue-send-btn"
                      onClick={() => void handleSend()}
                      aria-label="Queue message"
                      title="排队发送 (Enter)"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] hover:opacity-90 transition-opacity"
                    >
                      <ArrowUp size={16} strokeWidth={1.75} />
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="send-message-btn"
                  onClick={() => void handleSend()}
                  disabled={!activeSession || !hasOutgoingContent}
                  aria-label="Send message"
                  title="Send message (Enter)"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] bg-[var(--action-primary-bg)] text-[var(--action-primary-fg)] disabled:opacity-30 hover:opacity-90 transition-opacity"
                >
                  <ArrowUp size={16} strokeWidth={1.75} />
                </button>
              )}
            </div>
          </div>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
