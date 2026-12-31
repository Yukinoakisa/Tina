import {
  useCallback,
  useMemo,
  useRef,
  type CompositionEvent,
  type KeyboardEvent,
} from 'react';

/**
 * macOS Chromium/Electron IME post-composition guard window (ms).
 *
 * On macOS Chinese/Japanese IMEs (e.g. Pinyin committing English text via Enter),
 * Chromium/Electron can dispatch `compositionend` a few milliseconds BEFORE the
 * confirming `keydown(Enter)` event, causing `e.nativeEvent.isComposing` to read
 * `false` even though that Enter only committed the IME composition.
 * Guarding a short 50ms window after `compositionend` prevents accidental sends
 * while keeping normal Enter submission immediate.
 */
export const DEFAULT_IME_POST_COMPOSITION_WINDOW_MS = 50;

export interface ImeKeyEventLike {
  key?: string;
  keyCode?: number;
  which?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
    which?: number;
  };
}

/**
 * Pure check for whether a keyboard event is part of an active IME composition.
 */
export function isImeEventComposing(e: ImeKeyEventLike): boolean {
  const native = e.nativeEvent;
  if (native?.isComposing) return true;
  if (e.keyCode === 229 || native?.keyCode === 229) return true;
  if (e.which === 229 || native?.which === 229) return true;
  if (e.key === 'Process') return true;
  return false;
}

export interface UseImeGuardOptions {
  /** Guard window after `compositionend` in ms (default: 50ms). */
  postCompositionWindowMs?: number;
  /** Clock provider (defaults to `performance.now`). */
  now?: () => number;
}

export interface ImeGuard {
  onCompositionStart: (e?: CompositionEvent<HTMLElement>) => void;
  onCompositionEnd: (e?: CompositionEvent<HTMLElement>) => void;
  isComposing: (e: KeyboardEvent<HTMLElement> | ImeKeyEventLike) => boolean;
  shouldSubmitOnEnter: (
    e: KeyboardEvent<HTMLElement>,
    options?: { allowShift?: boolean },
  ) => boolean;
  compositionProps: {
    onCompositionStart: (e: CompositionEvent<HTMLElement>) => void;
    onCompositionEnd: (e: CompositionEvent<HTMLElement>) => void;
  };
}

const defaultNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

/**
 * Reusable IME composition guard for `<input>` and `<textarea>` elements that
 * submit on `Enter`. Handles:
 * 1. `e.nativeEvent.isComposing`
 * 2. `e.keyCode === 229` / `e.nativeEvent.keyCode === 229` / `e.key === 'Process'`
 * 3. `compositionstart` -> `keydown(Enter)` -> `compositionend`
 * 4. macOS Chromium/Electron `compositionend` -> confirming `keydown(Enter)` within 50ms
 */
export function useImeGuard(options?: UseImeGuardOptions): ImeGuard {
  const windowMs =
    options?.postCompositionWindowMs ?? DEFAULT_IME_POST_COMPOSITION_WINDOW_MS;
  const getNow = options?.now ?? defaultNow;

  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef<number>(-Infinity);

  const onCompositionStart = useCallback((_e?: CompositionEvent<HTMLElement>) => {
    composingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(
    (_e?: CompositionEvent<HTMLElement>) => {
      composingRef.current = false;
      lastCompositionEndAtRef.current = getNow();
    },
    [getNow],
  );

  const isComposing = useCallback(
    (e: KeyboardEvent<HTMLElement> | ImeKeyEventLike): boolean => {
      if (composingRef.current) return true;
      if (isImeEventComposing(e)) return true;
      const elapsed = getNow() - lastCompositionEndAtRef.current;
      if (elapsed >= 0 && elapsed < windowMs) {
        return true;
      }
      return false;
    },
    [getNow, windowMs],
  );

  const shouldSubmitOnEnter = useCallback(
    (
      e: KeyboardEvent<HTMLElement>,
      opts?: { allowShift?: boolean },
    ): boolean => {
      if (e.key !== 'Enter') return false;
      if (!opts?.allowShift && e.shiftKey) return false;
      if (isComposing(e)) return false;
      return true;
    },
    [isComposing],
  );

  const compositionProps = useMemo(
    () => ({
      onCompositionStart,
      onCompositionEnd,
    }),
    [onCompositionStart, onCompositionEnd],
  );

  return {
    onCompositionStart,
    onCompositionEnd,
    isComposing,
    shouldSubmitOnEnter,
    compositionProps,
  };
}
