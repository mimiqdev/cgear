import { resolveWebStorage, type WebStorageLike } from "./workspaceLayout";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/chat/threadDetailsCardLayout.ts
// - apps/web/src/components/chat/chatCanvasLayout.ts
// - apps/web/src/components/chat/canvasStore.ts
// - apps/web/src/rightPanelStore.ts (threadPanelVisibilityByThreadKey)

export const THREAD_DETAILS_VISIBILITY_STORAGE_KEY = "cgear.ui.threadDetailsVisibility";
export const MAX_PERSISTED_THREAD_DETAILS_CONTEXTS = 64;

/** Matches T3 `--thread-details-panel-width: 17.5rem`. */
export const THREAD_DETAILS_CARD_WIDTH = 280;
/** Matches T3 `THREAD_DETAILS_CARD_GAP = 12`. */
export const THREAD_DETAILS_CARD_GAP = 12;
/** Matches T3 `DETAILS_CARD_CLEARANCE = 32`. */
export const THREAD_DETAILS_CARD_CLEARANCE = 32;
/** Matches T3 chat canvas side padding (`48px`). */
export const THREAD_DETAILS_CHAT_PADDING = 48;
/** Matches T3 `min-w-[40rem]` (`640px`). */
export const THREAD_DETAILS_MIN_CHAT_WIDTH = 640;
/** Matches C-Gear `Timeline`/`ChatComposer` `maxWidth: 736` (`46rem`, T3 `--chat-content-max-width`). */
export const THREAD_DETAILS_MAX_CHAT_WIDTH = 736;
/** Matches T3 minimum inline card height (`160px`). */
export const THREAD_DETAILS_MIN_CARD_HEIGHT = 160;
/** Fallback max card height when canvas height is unknown (e.g. headless tests). */
export const THREAD_DETAILS_FALLBACK_MAX_HEIGHT = 520;
/** Exact chat canvas width threshold (`280 + 12 + 32 + 48 + 640 = 1012px`). */
export const THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH =
  THREAD_DETAILS_CARD_WIDTH +
  THREAD_DETAILS_CARD_GAP +
  THREAD_DETAILS_CARD_CLEARANCE +
  THREAD_DETAILS_CHAT_PADDING +
  THREAD_DETAILS_MIN_CHAT_WIDTH;

export type ThreadDetailsPresentation = "inline" | "popover";

export interface ThreadDetailsVisibility {
  readonly inlineOpen: boolean;
  readonly popoverOpen: boolean;
}

export const DEFAULT_THREAD_DETAILS_VISIBILITY: ThreadDetailsVisibility = {
  inlineOpen: true,
  popoverOpen: false,
};

export interface ThreadDetailsLayoutInput {
  readonly canvasWidth: number | null;
  readonly canvasHeight: number | null;
  readonly inlineOpen: boolean;
}

export interface ThreadDetailsLayoutState {
  readonly mode: ThreadDetailsPresentation;
  readonly inlineVisible: boolean;
  readonly cardWidth: number;
  readonly cardGap: number;
  readonly cardMaxHeight: number;
  /**
   * Extra right padding to apply around the centered chat column while the
   * inline card is visible so the chat column shifts smoothly left before the
   * card can overlap it, and stays centered when the canvas is wide enough.
   */
  readonly chatLanePaddingRight: number;
}

export function threadDetailsContextKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

export function estimateChatCanvasWidth(options: {
  readonly viewportWidth: number | null;
  readonly sidebarOccupiedWidth: number;
  readonly inlineInspectorVisible: boolean;
  readonly displayedInspectorWidth: number;
}): number | null {
  const vw = options.viewportWidth;
  if (vw === null || !Number.isFinite(vw) || vw <= 0) return null;
  const sidebar = Number.isFinite(options.sidebarOccupiedWidth)
    ? Math.max(0, options.sidebarOccupiedWidth)
    : 0;
  const inspector =
    options.inlineInspectorVisible && Number.isFinite(options.displayedInspectorWidth)
      ? Math.max(0, options.displayedInspectorWidth)
      : 0;
  return Math.max(0, Math.round(vw - sidebar - inspector));
}

export function resolveThreadDetailsLayout(
  input: ThreadDetailsLayoutInput,
): ThreadDetailsLayoutState {
  const width =
    input.canvasWidth !== null && Number.isFinite(input.canvasWidth) && input.canvasWidth > 0
      ? input.canvasWidth
      : null;
  const height =
    input.canvasHeight !== null && Number.isFinite(input.canvasHeight) && input.canvasHeight > 0
      ? input.canvasHeight
      : null;

  const availableCardHeight =
    height !== null
      ? Math.floor(height - THREAD_DETAILS_CARD_GAP * 2)
      : THREAD_DETAILS_FALLBACK_MAX_HEIGHT;

  const fitsWidth = width !== null && width >= THREAD_DETAILS_INLINE_MIN_CANVAS_WIDTH;
  const fitsHeight = availableCardHeight >= THREAD_DETAILS_MIN_CARD_HEIGHT;
  const mode: ThreadDetailsPresentation = fitsWidth && fitsHeight ? "inline" : "popover";
  const inlineVisible = mode === "inline" && input.inlineOpen;

  let chatLanePaddingRight = 0;
  if (inlineVisible && width !== null) {
    const reserve =
      THREAD_DETAILS_CARD_WIDTH + THREAD_DETAILS_CARD_GAP + THREAD_DETAILS_CARD_CLEARANCE;
    chatLanePaddingRight = Math.max(
      0,
      Math.min(reserve, Math.ceil(THREAD_DETAILS_MAX_CHAT_WIDTH + 2 * reserve - width)),
    );
  }

  return {
    mode,
    inlineVisible,
    cardWidth: THREAD_DETAILS_CARD_WIDTH,
    cardGap: THREAD_DETAILS_CARD_GAP,
    cardMaxHeight: Math.max(THREAD_DETAILS_MIN_CARD_HEIGHT, availableCardHeight),
    chatLanePaddingRight,
  };
}

export function selectThreadDetailsVisibility(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  contextKey: string | null,
): ThreadDetailsVisibility {
  if (contextKey === null) return DEFAULT_THREAD_DETAILS_VISIBILITY;
  return byContext[contextKey] ?? DEFAULT_THREAD_DETAILS_VISIBILITY;
}

export function updateThreadDetailsVisibilityMap(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  contextKey: string | null,
  updater: (current: ThreadDetailsVisibility) => ThreadDetailsVisibility,
): Record<string, ThreadDetailsVisibility> {
  if (contextKey === null) return byContext as Record<string, ThreadDetailsVisibility>;
  const current = byContext[contextKey] ?? DEFAULT_THREAD_DETAILS_VISIBILITY;
  const next = updater(current);
  if (
    next.inlineOpen === current.inlineOpen &&
    next.popoverOpen === current.popoverOpen
  ) {
    return byContext as Record<string, ThreadDetailsVisibility>;
  }
  if (next.inlineOpen && !next.popoverOpen) {
    if (!(contextKey in byContext)) {
      return byContext as Record<string, ThreadDetailsVisibility>;
    }
    const { [contextKey]: _removed, ...rest } = byContext;
    return rest;
  }
  return { ...byContext, [contextKey]: next };
}

export function setThreadDetailsOpen(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  contextKey: string | null,
  presentation: ThreadDetailsPresentation,
  open: boolean,
): Record<string, ThreadDetailsVisibility> {
  return updateThreadDetailsVisibilityMap(byContext, contextKey, (current) =>
    presentation === "inline"
      ? { ...current, inlineOpen: open }
      : { ...current, popoverOpen: open },
  );
}

export function toggleThreadDetailsOpen(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  contextKey: string | null,
  presentation: ThreadDetailsPresentation,
): Record<string, ThreadDetailsVisibility> {
  return updateThreadDetailsVisibilityMap(byContext, contextKey, (current) =>
    presentation === "inline"
      ? { ...current, inlineOpen: !current.inlineOpen }
      : { ...current, popoverOpen: !current.popoverOpen },
  );
}

/**
 * Matches T3 `ThreadDetailsCard`: when the derived mode turns inline while the
 * popover is open, seamlessly promote it into the docked inline card so it
 * doesn't vanish or reopen as a stale popover later.
 */
export function promotePopoverToInline(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  contextKey: string | null,
): Record<string, ThreadDetailsVisibility> {
  return updateThreadDetailsVisibilityMap(byContext, contextKey, (current) =>
    current.popoverOpen ? { inlineOpen: true, popoverOpen: false } : current,
  );
}

/**
 * Matches T3 `rightPanelStore.updateThread`: opening the right panel dismisses
 * a transient details popover; closing the right panel promotes an open popover
 * back to inline.
 */
export function syncThreadDetailsWithInspectorTransition(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  contextKey: string | null,
  wasInspectorOpen: boolean,
  isInspectorOpen: boolean,
): Record<string, ThreadDetailsVisibility> {
  if (!wasInspectorOpen && isInspectorOpen) {
    return updateThreadDetailsVisibilityMap(byContext, contextKey, (current) =>
      current.popoverOpen ? { ...current, popoverOpen: false } : current,
    );
  }
  if (wasInspectorOpen && !isInspectorOpen) {
    return updateThreadDetailsVisibilityMap(byContext, contextKey, (current) =>
      current.popoverOpen && !current.inlineOpen ? { ...current, inlineOpen: true } : current,
    );
  }
  return byContext as Record<string, ThreadDetailsVisibility>;
}

export function sanitizePersistedThreadDetailsVisibility(
  raw: unknown,
): Record<string, ThreadDetailsVisibility> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const entries: [string, ThreadDetailsVisibility][] = [];
  for (const key of Object.keys(raw)) {
    if (key === "") continue;
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const candidate = value as { inlineOpen?: unknown };
    if (candidate.inlineOpen === false) {
      entries.push([key, { inlineOpen: false, popoverOpen: false }]);
    }
  }
  return Object.fromEntries(entries.slice(-MAX_PERSISTED_THREAD_DETAILS_CONTEXTS));
}

export function readPersistedThreadDetailsVisibility(
  storage?: WebStorageLike,
): Record<string, ThreadDetailsVisibility> {
  const target = storage ?? resolveWebStorage();
  if (target === undefined) return {};
  try {
    const raw = target.getItem(THREAD_DETAILS_VISIBILITY_STORAGE_KEY);
    if (raw === null) return {};
    return sanitizePersistedThreadDetailsVisibility(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writePersistedThreadDetailsVisibility(
  byContext: Readonly<Record<string, ThreadDetailsVisibility>>,
  storage?: WebStorageLike,
): void {
  const target = storage ?? resolveWebStorage();
  if (target === undefined) return;
  // Only store threads where inlineOpen is false (inlineOpen: true is the default; popoverOpen is ephemeral).
  const persistedEntries = Object.entries(byContext)
    .filter(([, value]) => !value.inlineOpen)
    .slice(-MAX_PERSISTED_THREAD_DETAILS_CONTEXTS)
    .map(([key]) => [key, { inlineOpen: false, popoverOpen: false }] as const);
  try {
    if (persistedEntries.length === 0 && typeof target.removeItem === "function") {
      target.removeItem(THREAD_DETAILS_VISIBILITY_STORAGE_KEY);
      return;
    }
    target.setItem(
      THREAD_DETAILS_VISIBILITY_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(persistedEntries)),
    );
  } catch {
    // Ignore storage quota or privacy errors.
  }
}
