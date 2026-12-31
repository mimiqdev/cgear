import { effect, reduceMotion } from "nsh";

import type { ThreadId } from "../contracts";
import { TITLE_BAR_CONTROL_GAP } from "./desktopShell";
import { uiStorage } from "./nshPersistence";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/ui/sidebar.tsx (SIDEBAR_MOBILE_QUERY = max-width: 767px)
// - apps/web/src/rightPanelLayout.ts (RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY = max-width: 980px)
// - apps/web/src/components/preview/PreviewPanelShell.tsx (returnFocus, inert collapse)
// - apps/web/src/panelAnimations.ts (durationMs = 0 default, prefers-reduced-motion)
// - packages/contracts/src/settings.ts (MIN/MAX/DEFAULT_PANEL_ANIMATION_DURATION_MS)

export const SIDEBAR_WIDTH_STORAGE_KEY = "cgear.ui.sidebarWidth";
export const SIDEBAR_OPEN_STORAGE_KEY = "cgear.ui.sidebarOpen";
export const RIGHT_PANEL_WIDTH_STORAGE_KEY = "cgear.ui.rightPanelWidth";
export const RIGHT_PANEL_OPEN_STORAGE_KEY = "cgear.ui.rightPanelOpen";
export const PANEL_ANIMATION_DURATION_STORAGE_KEY = "cgear.ui.panelAnimationDurationMs";
export const RIGHT_PANEL_SURFACES_STORAGE_KEY = "cgear.ui.rightPanelSurfaces";

export const SIDEBAR_DEFAULT_WIDTH = 280;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_NARROW_BREAKPOINT = 768;

export const RIGHT_PANEL_DEFAULT_WIDTH = 540;
export const RIGHT_PANEL_MIN_WIDTH = 360;
export const RIGHT_PANEL_MAX_WIDTH_FRACTION = 0.7;
/** Below this, the sibling chat column's composer overflows. */
export const SIBLING_COLUMN_MIN_WIDTH = 360;
export const RIGHT_PANEL_FALLBACK_MAX_WIDTH = 1008;
export const INSPECTOR_NARROW_BREAKPOINT = 1000;

export const OVERLAY_MIN_WIDTH = 280;
export const OVERLAY_BACKDROP_MIN_GAP = 40;
export const OVERLAY_FULL_WIDTH_THRESHOLD = 460;

export const MIN_PANEL_ANIMATION_DURATION_MS = 0;
export const MAX_PANEL_ANIMATION_DURATION_MS = 400;
export const DEFAULT_PANEL_ANIMATION_DURATION_MS = 0;

export const MAX_CLOSED_SURFACES = 20;
export const MAX_PERSISTED_RIGHT_PANEL_CONTEXTS = 64;

export interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface FocusableElementLike {
  isConnected?: boolean;
  focus?: (options?: { preventScroll?: boolean }) => void;
  contains?: (other: unknown) => boolean;
  closest?: (selector: string) => unknown;
  matches?: (selector: string) => boolean;
  getClientRects?: () => ArrayLike<{ width: number; height: number }>;
  disabled?: boolean;
}

export type BuiltInRightPanelSurfaceKind =
  | "changes"
  | "files"
  | "subagents"
  | "terminal"
  | "preview"
  | "peers"
  | "pull-request"
  | "issue";

export type PersistedRightPanelSurface = {
  id: BuiltInRightPanelSurfaceKind;
  kind: BuiltInRightPanelSurfaceKind;
};

export type AnyRightPanelSurface =
  | PersistedRightPanelSurface
  | { id: `thread:${ThreadId}`; kind: "thread"; threadId: ThreadId };

export interface PersistedRightPanelSurfacesState {
  surfaces: PersistedRightPanelSurface[];
  activeSurfaceId: BuiltInRightPanelSurfaceKind;
  closedSurfaces: PersistedRightPanelSurface[];
}

export interface PersistedRightPanelSurfacesByContext {
  byContext: Record<string, PersistedRightPanelSurfacesState>;
}

export interface ThreadRightPanelSessionState {
  surfaces: AnyRightPanelSurface[];
  activeSurfaceId: string;
  closedSurfaces: AnyRightPanelSurface[];
}

export interface WorkspaceLayoutInput {
  viewportWidth: number | null;
  sidebarWidth: number;
  desktopSidebarOpen: boolean;
  mobileSidebarOpen: boolean;
  inspectorWidth: number;
  desktopInspectorOpen: boolean;
  overlayInspectorOpen: boolean;
  inspectorMaximized: boolean;
}

export interface WorkspaceLayoutState {
  compact: boolean;
  inlineSidebarVisible: boolean;
  mobileSidebarVisible: boolean;
  sidebarOccupiedWidth: number;
  rightPanelMaxWidth: number;
  displayedInspectorWidth: number;
  inspectorFits: boolean;
  inspectorMode: "inline" | "overlay";
  inlineInspectorVisible: boolean;
  overlayInspectorVisible: boolean;
  inspectorVisible: boolean;
  effectiveInspectorMaximized: boolean;
  chatColumnMaximizedAway: boolean;
  overlaySidebarWidth: number;
  overlayInspectorWidth: number;
}

export type EscapeOverlayAction =
  | "close-mobile-sidebar"
  | "close-inspector-overlay"
  | "none"
  | "interrupt-candidate";

const BUILT_IN_SURFACE_KINDS: ReadonlySet<string> = new Set<BuiltInRightPanelSurfaceKind>([
  "changes",
  "files",
  "subagents",
  "terminal",
  "preview",
  "peers",
  "pull-request",
  "issue",
]);

export const DEFAULT_BUILT_IN_SURFACE: PersistedRightPanelSurface = {
  id: "changes",
  kind: "changes",
};

export const DEFAULT_TOPIC_LEAD_SURFACE: PersistedRightPanelSurface = {
  id: "subagents",
  kind: "subagents",
};

export function resolveDefaultRightPanelSurface(
  isTopicLead: boolean,
): PersistedRightPanelSurface {
  return isTopicLead ? DEFAULT_TOPIC_LEAD_SURFACE : DEFAULT_BUILT_IN_SURFACE;
}

export interface RightPanelSyncActionInput {
  readonly contextChanged: boolean;
  readonly hadPersistedState: boolean;
  readonly userMutated: boolean;
  readonly loadedIsTopicLead: boolean;
  readonly isTopicLead: boolean;
}

export interface RightPanelSyncAction {
  readonly load: "context" | "default" | "none";
  readonly shouldSave: boolean;
}

/**
 * Decides whether RightPanel should reload context state, upgrade an untouched
 * default surface when Topic Lead status changes, persist current state, or wait.
 */
export function resolveRightPanelSyncAction(
  input: RightPanelSyncActionInput,
): RightPanelSyncAction {
  if (input.contextChanged) {
    return {
      load: "context",
      shouldSave: false,
    };
  }
  if (
    !input.hadPersistedState &&
    !input.userMutated &&
    input.isTopicLead !== input.loadedIsTopicLead
  ) {
    return {
      load: "default",
      shouldSave: false,
    };
  }
  return {
    load: "none",
    shouldSave: input.hadPersistedState || input.userMutated,
  };
}

export function resolveWebStorage(): WebStorageLike | undefined {
  return uiStorage;
}

export function bindWorkspaceLayoutStorage(targets: {
  setSidebarWidth: (width: number) => void;
  setSidebarOpen: (open: boolean) => void;
  setRightPanelWidth: (width: number) => void;
  setRightPanelOpen: (open: boolean) => void;
  setPanelAnimationDurationMs: (ms: number) => void;
}): () => void {
  const unsubs = [
    uiStorage.subscribe(SIDEBAR_WIDTH_STORAGE_KEY, () => {
      targets.setSidebarWidth(readInitialSidebarWidth());
    }),
    uiStorage.subscribe(SIDEBAR_OPEN_STORAGE_KEY, () => {
      targets.setSidebarOpen(readInitialSidebarOpen());
    }),
    uiStorage.subscribe(RIGHT_PANEL_WIDTH_STORAGE_KEY, () => {
      targets.setRightPanelWidth(readInitialRightPanelWidth());
    }),
    uiStorage.subscribe(RIGHT_PANEL_OPEN_STORAGE_KEY, () => {
      targets.setRightPanelOpen(readInitialRightPanelOpen());
    }),
    uiStorage.subscribe(PANEL_ANIMATION_DURATION_STORAGE_KEY, () => {
      targets.setPanelAnimationDurationMs(readInitialPanelAnimationDurationMs());
    }),
  ];
  return () => {
    for (const unsubscribe of unsubs) unsubscribe();
  };
}

function resolveStorage(override?: WebStorageLike): WebStorageLike | undefined {
  return override ?? resolveWebStorage();
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));
}

export function clampRightPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return RIGHT_PANEL_DEFAULT_WIDTH;
  return Math.max(RIGHT_PANEL_MIN_WIDTH, Math.round(width));
}

export function clampPanelAnimationDurationMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_PANEL_ANIMATION_DURATION_MS;
  return Math.round(
    Math.min(MAX_PANEL_ANIMATION_DURATION_MS, Math.max(MIN_PANEL_ANIMATION_DURATION_MS, ms)),
  );
}

export function readInitialSidebarWidth(storage?: WebStorageLike): number {
  const target = resolveStorage(storage);
  if (target === undefined) return SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = target.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw === null) return SIDEBAR_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

export function writeSidebarWidth(width: number, storage?: WebStorageLike): void {
  const target = resolveStorage(storage);
  if (target === undefined) return;
  try {
    target.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)));
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

export function clearSidebarWidth(storage?: WebStorageLike): void {
  const target = resolveStorage(storage);
  if (target === undefined || typeof target.removeItem !== "function") return;
  try {
    target.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function readInitialRightPanelWidth(storage?: WebStorageLike): number {
  const target = resolveStorage(storage);
  if (target === undefined) return RIGHT_PANEL_DEFAULT_WIDTH;
  try {
    const raw = target.getItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
    if (raw === null) return RIGHT_PANEL_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampRightPanelWidth(parsed) : RIGHT_PANEL_DEFAULT_WIDTH;
  } catch {
    return RIGHT_PANEL_DEFAULT_WIDTH;
  }
}

export function writeRightPanelWidth(width: number, storage?: WebStorageLike): void {
  const target = resolveStorage(storage);
  if (target === undefined) return;
  try {
    target.setItem(RIGHT_PANEL_WIDTH_STORAGE_KEY, String(clampRightPanelWidth(width)));
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

export function clearRightPanelWidth(storage?: WebStorageLike): void {
  const target = resolveStorage(storage);
  if (target === undefined || typeof target.removeItem !== "function") return;
  try {
    target.removeItem(RIGHT_PANEL_WIDTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function readBooleanPreference(
  key: string,
  fallback: boolean,
  storage?: WebStorageLike,
): boolean {
  const target = resolveStorage(storage);
  if (target === undefined) return fallback;
  try {
    const raw = target.getItem(key);
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeBooleanPreference(key: string, value: boolean, storage?: WebStorageLike): void {
  const target = resolveStorage(storage);
  if (target === undefined) return;
  try {
    target.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

export function readInitialSidebarOpen(storage?: WebStorageLike): boolean {
  return readBooleanPreference(SIDEBAR_OPEN_STORAGE_KEY, true, storage);
}

export function writeSidebarOpen(open: boolean, storage?: WebStorageLike): void {
  writeBooleanPreference(SIDEBAR_OPEN_STORAGE_KEY, open, storage);
}

export function readInitialRightPanelOpen(storage?: WebStorageLike): boolean {
  return readBooleanPreference(RIGHT_PANEL_OPEN_STORAGE_KEY, true, storage);
}

export function writeRightPanelOpen(open: boolean, storage?: WebStorageLike): void {
  writeBooleanPreference(RIGHT_PANEL_OPEN_STORAGE_KEY, open, storage);
}

export function readInitialPanelAnimationDurationMs(storage?: WebStorageLike): number {
  const target = resolveStorage(storage);
  if (target === undefined) return DEFAULT_PANEL_ANIMATION_DURATION_MS;
  try {
    const raw = target.getItem(PANEL_ANIMATION_DURATION_STORAGE_KEY);
    if (raw === null) return DEFAULT_PANEL_ANIMATION_DURATION_MS;
    const parsed = Number(raw);
    return Number.isFinite(parsed)
      ? clampPanelAnimationDurationMs(parsed)
      : DEFAULT_PANEL_ANIMATION_DURATION_MS;
  } catch {
    return DEFAULT_PANEL_ANIMATION_DURATION_MS;
  }
}

export function writePanelAnimationDurationMs(ms: number, storage?: WebStorageLike): void {
  const target = resolveStorage(storage);
  if (target === undefined) return;
  try {
    target.setItem(PANEL_ANIMATION_DURATION_STORAGE_KEY, String(clampPanelAnimationDurationMs(ms)));
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

export function resolvePanelAnimation(
  durationMs: number,
  prefersReducedMotion: boolean,
): { active: boolean; durationMs: number } {
  const clamped = clampPanelAnimationDurationMs(durationMs);
  return {
    active: clamped > 0 && !prefersReducedMotion,
    durationMs: clamped,
  };
}

export function isBuiltInRightPanelSurface(
  surface: unknown,
): surface is PersistedRightPanelSurface {
  if (typeof surface !== "object" || surface === null) return false;
  const candidate = surface as { id?: unknown; kind?: unknown };
  return (
    typeof candidate.kind === "string" &&
    BUILT_IN_SURFACE_KINDS.has(candidate.kind) &&
    candidate.id === candidate.kind
  );
}

function dedupeBuiltInSurfaces(items: unknown): PersistedRightPanelSurface[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: PersistedRightPanelSurface[] = [];
  for (const item of items) {
    if (!isBuiltInRightPanelSurface(item)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, kind: item.kind });
  }
  return out;
}

export function rightPanelContextKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

/**
 * Only built-in surfaces are persisted, per environment/thread context. Ephemeral
 * `thread:<subagentId>` tabs remain strictly thread-scoped in memory so A41
 * subagent isolation cannot leak across parent threads or sessions.
 */
export function sanitizePersistedRightPanelSurfaces(
  raw: unknown,
  defaultSurface: PersistedRightPanelSurface = DEFAULT_BUILT_IN_SURFACE,
): PersistedRightPanelSurfacesState {
  if (typeof raw !== "object" || raw === null) {
    return {
      surfaces: [defaultSurface],
      activeSurfaceId: defaultSurface.id,
      closedSurfaces: [],
    };
  }
  const candidate = raw as {
    surfaces?: unknown;
    activeSurfaceId?: unknown;
    closedSurfaces?: unknown;
  };
  const surfaces = dedupeBuiltInSurfaces(candidate.surfaces);
  const effectiveSurfaces = surfaces.length > 0 ? surfaces : [defaultSurface];
  const openIds = new Set<string>(effectiveSurfaces.map((entry) => entry.id));
  const activeSurfaceId =
    typeof candidate.activeSurfaceId === "string" && openIds.has(candidate.activeSurfaceId)
      ? (candidate.activeSurfaceId as BuiltInRightPanelSurfaceKind)
      : effectiveSurfaces[0]!.id;
  const closedSurfaces = dedupeBuiltInSurfaces(candidate.closedSurfaces)
    .filter((entry) => !openIds.has(entry.id))
    .slice(-MAX_CLOSED_SURFACES);
  return { surfaces: effectiveSurfaces, activeSurfaceId, closedSurfaces };
}

export function sanitizePersistedRightPanelSurfacesByContext(
  raw: unknown,
): PersistedRightPanelSurfacesByContext {
  if (typeof raw !== "object" || raw === null) return { byContext: {} };
  const candidate = (raw as { byContext?: unknown }).byContext;
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return { byContext: {} };
  }
  const entries: [string, PersistedRightPanelSurfacesState][] = [];
  for (const key of Object.keys(candidate)) {
    if (key === "") continue;
    const value = (candidate as Record<string, unknown>)[key];
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    entries.push([key, sanitizePersistedRightPanelSurfaces(value)]);
  }
  return {
    byContext: Object.fromEntries(entries.slice(-MAX_PERSISTED_RIGHT_PANEL_CONTEXTS)),
  };
}

export function toPersistedRightPanelSurfacesState(
  state: ThreadRightPanelSessionState,
  defaultSurface: PersistedRightPanelSurface = DEFAULT_BUILT_IN_SURFACE,
): PersistedRightPanelSurfacesState {
  const builtInOpen = dedupeBuiltInSurfaces(state.surfaces);
  const openSurfaces = builtInOpen.length > 0 ? builtInOpen : [defaultSurface];
  const openIds = new Set<string>(openSurfaces.map((entry) => entry.id));
  const activeSurfaceId = openIds.has(state.activeSurfaceId)
    ? (state.activeSurfaceId as BuiltInRightPanelSurfaceKind)
    : openSurfaces[0]!.id;
  const closedSurfaces = dedupeBuiltInSurfaces(state.closedSurfaces)
    .filter((entry) => !openIds.has(entry.id))
    .slice(-MAX_CLOSED_SURFACES);
  return {
    surfaces: openSurfaces,
    activeSurfaceId,
    closedSurfaces,
  };
}

function readPersistedRightPanelSurfacesByContextFromTarget(
  target: WebStorageLike,
): PersistedRightPanelSurfacesByContext {
  try {
    const raw = target.getItem(RIGHT_PANEL_SURFACES_STORAGE_KEY);
    if (raw === null) return { byContext: {} };
    return sanitizePersistedRightPanelSurfacesByContext(JSON.parse(raw));
  } catch {
    return { byContext: {} };
  }
}

export function readPersistedRightPanelSurfacesByContext(
  storage?: WebStorageLike,
): PersistedRightPanelSurfacesByContext {
  const target = resolveStorage(storage);
  if (target === undefined) return { byContext: {} };
  return readPersistedRightPanelSurfacesByContextFromTarget(target);
}

export function readRightPanelSurfacesForContext(
  contextKey: string | null,
  storage?: WebStorageLike,
  defaultSurface: PersistedRightPanelSurface = DEFAULT_BUILT_IN_SURFACE,
): PersistedRightPanelSurfacesState {
  if (contextKey === null) return sanitizePersistedRightPanelSurfaces(null, defaultSurface);
  const persisted = readPersistedRightPanelSurfacesByContext(storage);
  return persisted.byContext[contextKey] ?? sanitizePersistedRightPanelSurfaces(null, defaultSurface);
}

export function writeRightPanelSurfacesForContext(
  contextKey: string | null,
  state: ThreadRightPanelSessionState,
  storage?: WebStorageLike,
  defaultSurface: PersistedRightPanelSurface = DEFAULT_BUILT_IN_SURFACE,
): void {
  if (contextKey === null) return;
  const target = resolveStorage(storage);
  if (target === undefined) return;
  const persisted = readPersistedRightPanelSurfacesByContextFromTarget(target);
  const entries = Object.entries(persisted.byContext).filter(([key]) => key !== contextKey);
  entries.push([contextKey, toPersistedRightPanelSurfacesState(state, defaultSurface)]);
  const payload: PersistedRightPanelSurfacesByContext = {
    byContext: Object.fromEntries(entries.slice(-MAX_PERSISTED_RIGHT_PANEL_CONTEXTS)),
  };
  try {
    target.setItem(RIGHT_PANEL_SURFACES_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

export function readWindowInnerWidth(): number | null {
  const maybeWindow = (globalThis as { window?: { innerWidth?: unknown } }).window;
  if (
    maybeWindow !== undefined &&
    typeof maybeWindow.innerWidth === "number" &&
    Number.isFinite(maybeWindow.innerWidth) &&
    maybeWindow.innerWidth > 0
  ) {
    return maybeWindow.innerWidth;
  }
  return null;
}

export function resolveEffectiveViewportWidth(
  nshWidth: number,
  windowInnerWidth: number | null,
): number | null {
  if (Number.isFinite(nshWidth) && nshWidth > 0) return nshWidth;
  if (windowInnerWidth !== null && Number.isFinite(windowInnerWidth) && windowInnerWidth > 0) {
    return windowInnerWidth;
  }
  return null;
}

export function resolveRightPanelMaxWidth(
  viewportWidth: number | null,
  occupiedSidebarWidth: number,
): number {
  if (viewportWidth === null || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return RIGHT_PANEL_FALLBACK_MAX_WIDTH;
  }
  const occupied = Number.isFinite(occupiedSidebarWidth) ? Math.max(0, occupiedSidebarWidth) : 0;
  return Math.max(
    RIGHT_PANEL_MIN_WIDTH,
    Math.min(
      Math.floor(viewportWidth * RIGHT_PANEL_MAX_WIDTH_FRACTION),
      viewportWidth - occupied - SIBLING_COLUMN_MIN_WIDTH,
    ),
  );
}

export function resolveOverlaySidebarWidth(
  viewportWidth: number | null,
  preferredWidth: number,
): number {
  const clampedPreferred = clampSidebarWidth(preferredWidth);
  if (viewportWidth === null || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return clampedPreferred;
  }
  if (viewportWidth <= SIDEBAR_MIN_WIDTH + OVERLAY_BACKDROP_MIN_GAP) {
    return Math.max(180, Math.min(viewportWidth, clampedPreferred));
  }
  return Math.min(clampedPreferred, viewportWidth - OVERLAY_BACKDROP_MIN_GAP);
}

export function resolveOverlayInspectorWidth(
  viewportWidth: number | null,
  preferredWidth: number,
  maximized: boolean,
): number {
  const clampedPreferred = clampRightPanelWidth(preferredWidth);
  if (viewportWidth === null || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return clampedPreferred;
  }
  if (maximized || viewportWidth < OVERLAY_FULL_WIDTH_THRESHOLD) {
    return Math.round(viewportWidth);
  }
  const available = Math.max(OVERLAY_MIN_WIDTH, Math.round(viewportWidth - OVERLAY_BACKDROP_MIN_GAP));
  return Math.min(clampedPreferred, available);
}

export function doesInspectorFitInline(
  viewportWidth: number | null,
  occupiedSidebarWidth: number,
  preferredInspectorWidth: number,
): boolean {
  if (viewportWidth === null || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return true;
  }
  const occupied = Number.isFinite(occupiedSidebarWidth) ? Math.max(0, occupiedSidebarWidth) : 0;
  const preferred = clampRightPanelWidth(preferredInspectorWidth);
  return (
    viewportWidth >=
    Math.max(INSPECTOR_NARROW_BREAKPOINT, occupied + preferred + SIBLING_COLUMN_MIN_WIDTH)
  );
}

export function computeWorkspaceLayout(input: WorkspaceLayoutInput): WorkspaceLayoutState {
  const vw =
    input.viewportWidth !== null && Number.isFinite(input.viewportWidth) && input.viewportWidth > 0
      ? input.viewportWidth
      : null;
  const sidebarWidth = clampSidebarWidth(input.sidebarWidth);
  const inspectorWidth = clampRightPanelWidth(input.inspectorWidth);
  const compact = vw !== null && vw < SIDEBAR_NARROW_BREAKPOINT;

  const inlineSidebarVisible = !compact && input.desktopSidebarOpen;
  const mobileSidebarVisible = compact && input.mobileSidebarOpen;
  const sidebarOccupiedWidth = inlineSidebarVisible ? sidebarWidth : 0;

  const rightPanelMaxWidth = resolveRightPanelMaxWidth(vw, sidebarOccupiedWidth);
  const displayedInspectorWidth = Math.min(inspectorWidth, rightPanelMaxWidth);
  const inspectorFits = doesInspectorFitInline(vw, sidebarOccupiedWidth, inspectorWidth);
  const inspectorMode: "inline" | "overlay" = inspectorFits ? "inline" : "overlay";

  const inlineInspectorVisible = inspectorMode === "inline" && input.desktopInspectorOpen;
  const overlayInspectorVisible = inspectorMode === "overlay" && input.overlayInspectorOpen;
  const inspectorVisible = inlineInspectorVisible || overlayInspectorVisible;
  const effectiveInspectorMaximized = inspectorVisible && input.inspectorMaximized;
  const chatColumnMaximizedAway = inlineInspectorVisible && effectiveInspectorMaximized;

  return {
    compact,
    inlineSidebarVisible,
    mobileSidebarVisible,
    sidebarOccupiedWidth,
    rightPanelMaxWidth,
    displayedInspectorWidth,
    inspectorFits,
    inspectorMode,
    inlineInspectorVisible,
    overlayInspectorVisible,
    inspectorVisible,
    effectiveInspectorMaximized,
    chatColumnMaximizedAway,
    overlaySidebarWidth: resolveOverlaySidebarWidth(vw, sidebarWidth),
    overlayInspectorWidth: resolveOverlayInspectorWidth(
      vw,
      inspectorWidth,
      effectiveInspectorMaximized,
    ),
  };
}

/**
 * Resolve Escape handling priority so dismissing an active overlay never
 * interrupts a running thread underneath it.
 */
export function resolveEscapeOverlayAction(state: {
  mobileSidebarVisible: boolean;
  overlayInspectorVisible: boolean;
  dialogOpen: boolean;
  citationEditorOpen: boolean;
}): EscapeOverlayAction {
  if (state.dialogOpen || state.citationEditorOpen) return "none";
  if (state.mobileSidebarVisible) return "close-mobile-sidebar";
  if (state.overlayInspectorVisible) return "close-inspector-overlay";
  return "interrupt-candidate";
}

export function readPrefersReducedMotion(
  nativeReduceMotion?: (() => boolean) | null,
): boolean {
  const readNative =
    nativeReduceMotion === undefined
      ? typeof reduceMotion === "function"
        ? reduceMotion
        : undefined
      : nativeReduceMotion ?? undefined;
  if (typeof readNative === "function") {
    try {
      return Boolean(readNative());
    } catch {
      // Fall through to matchMedia fallback.
    }
  }
  const win = (
    globalThis as {
      window?: {
        matchMedia?: (query: string) => { matches?: boolean };
      };
    }
  ).window;
  if (win === undefined || typeof win.matchMedia !== "function") return false;
  try {
    return win.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

export function observePrefersReducedMotion(
  onChange: (matches: boolean) => void,
  options?: { nativeReduceMotion?: (() => boolean) | null },
): () => void {
  const readNative =
    options?.nativeReduceMotion === undefined
      ? typeof reduceMotion === "function"
        ? reduceMotion
        : undefined
      : options.nativeReduceMotion ?? undefined;
  if (typeof readNative === "function") {
    let active = true;
    let hasInitial = false;
    let last = false;
    try {
      effect(() => {
        if (!active) return;
        const next = Boolean(readNative());
        if (!hasInitial) {
          hasInitial = true;
          last = next;
          return;
        }
        if (next === last) return;
        last = next;
        onChange(next);
      });
      return () => {
        active = false;
      };
    } catch {
      // Fall through to matchMedia listener when reactive effects are unavailable.
    }
  }
  const win = (
    globalThis as {
      window?: {
        matchMedia?: (query: string) => {
          matches?: boolean;
          addEventListener?: (type: string, listener: (event: { matches?: boolean }) => void) => void;
          removeEventListener?: (type: string, listener: (event: { matches?: boolean }) => void) => void;
        };
      };
    }
  ).window;
  if (win === undefined || typeof win.matchMedia !== "function") {
    return () => undefined;
  }
  try {
    const query = win.matchMedia("(prefers-reduced-motion: reduce)");
    if (
      typeof query.addEventListener !== "function" ||
      typeof query.removeEventListener !== "function"
    ) {
      return () => undefined;
    }
    const listener = (event: { matches?: boolean }) => {
      onChange(Boolean(event.matches));
    };
    query.addEventListener("change", listener);
    return () => query.removeEventListener?.("change", listener);
  } catch {
    return () => undefined;
  }
}

export function captureDomActiveElement(): FocusableElementLike | null {
  const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
  if (doc === undefined || doc === null) return null;
  const active = doc.activeElement;
  if (typeof active !== "object" || active === null) return null;
  return active as FocusableElementLike;
}

export function queryDomTestIdElement(testId: string): FocusableElementLike | null {
  const doc = (
    globalThis as { document?: { querySelector?: (selector: string) => unknown } }
  ).document;
  if (doc === undefined || typeof doc.querySelector !== "function") return null;
  try {
    const found = doc.querySelector(`[data-testid="${testId}"]`);
    if (typeof found !== "object" || found === null) return null;
    return found as FocusableElementLike;
  } catch {
    return null;
  }
}

export function isElementFocusableOutside(
  element: FocusableElementLike | null | undefined,
  container?: FocusableElementLike | null,
): boolean {
  if (element === null || element === undefined) return false;
  if (element.isConnected === false) return false;
  if (element.disabled === true) return false;
  if (typeof element.focus !== "function") return false;
  if (container !== null && container !== undefined && typeof container.contains === "function") {
    try {
      if (container.contains(element)) return false;
    } catch {
      return false;
    }
  }
  if (typeof element.closest === "function") {
    try {
      if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    } catch {
      // Ignore selector errors on non-standard hosts.
    }
  }
  if (typeof element.getClientRects === "function") {
    try {
      const rects = element.getClientRects();
      let hasArea = false;
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i];
        if (rect !== undefined && rect.width > 0 && rect.height > 0) {
          hasArea = true;
          break;
        }
      }
      if (!hasArea) return false;
    } catch {
      // Ignore measurement errors on headless hosts.
    }
  }
  return true;
}

export function restoreWorkspaceFocus(options: {
  origin?: FocusableElementLike | null;
  container?: FocusableElementLike | null;
  fallbackTestId?: string;
  editor?: { focus: () => void } | null;
  preferEditor?: boolean;
}): "origin" | "fallback" | "editor" | "none" {
  const tryOrigin = (): boolean => {
    const origin = options.origin;
    if (!isElementFocusableOutside(origin, options.container)) return false;
    try {
      origin!.focus?.({ preventScroll: true });
      const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
      if (doc === undefined || doc.activeElement === origin) return true;
      return false;
    } catch {
      return false;
    }
  };
  const tryFallback = (): boolean => {
    if (options.fallbackTestId === undefined) return false;
    const target = queryDomTestIdElement(options.fallbackTestId);
    if (!isElementFocusableOutside(target, options.container)) return false;
    try {
      target!.focus?.({ preventScroll: true });
      const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
      if (doc === undefined || doc.activeElement === target) return true;
      return false;
    } catch {
      return false;
    }
  };
  const tryEditor = (): boolean => {
    if (options.editor === null || options.editor === undefined) return false;
    try {
      options.editor.focus();
      return true;
    } catch {
      return false;
    }
  };

  if (options.preferEditor) {
    if (tryEditor()) return "editor";
    if (tryOrigin()) return "origin";
    if (tryFallback()) return "fallback";
    return "none";
  }
  if (tryOrigin()) return "origin";
  if (tryFallback()) return "fallback";
  if (tryEditor()) return "editor";
  return "none";
}

export function createRightPanelSessionCache(storage?: WebStorageLike) {
  const byContext = new Map<string, ThreadRightPanelSessionState>();

  const has = (contextKey: string | null): boolean => {
    if (contextKey === null) return false;
    if (byContext.has(contextKey)) return true;
    const persisted = readPersistedRightPanelSurfacesByContext(storage);
    return Object.prototype.hasOwnProperty.call(persisted.byContext, contextKey);
  };

  const load = (
    contextKey: string | null,
    defaultSurface: PersistedRightPanelSurface = DEFAULT_BUILT_IN_SURFACE,
  ): ThreadRightPanelSessionState => {
    if (contextKey !== null) {
      const cached = byContext.get(contextKey);
      if (cached !== undefined) {
        return {
          surfaces: [...cached.surfaces],
          activeSurfaceId: cached.activeSurfaceId,
          closedSurfaces: [...cached.closedSurfaces],
        };
      }
    }
    const persisted = readRightPanelSurfacesForContext(contextKey, storage, defaultSurface);
    return {
      surfaces: [...persisted.surfaces],
      activeSurfaceId: persisted.activeSurfaceId,
      closedSurfaces: [...persisted.closedSurfaces],
    };
  };

  const save = (
    contextKey: string | null,
    state: ThreadRightPanelSessionState,
    defaultSurface: PersistedRightPanelSurface = DEFAULT_BUILT_IN_SURFACE,
  ): void => {
    const snapshot: ThreadRightPanelSessionState = {
      surfaces: [...state.surfaces],
      activeSurfaceId: state.activeSurfaceId,
      closedSurfaces: [...state.closedSurfaces],
    };
    if (contextKey !== null) {
      byContext.delete(contextKey);
      byContext.set(contextKey, snapshot);
      if (byContext.size > MAX_PERSISTED_RIGHT_PANEL_CONTEXTS) {
        const oldest = byContext.keys().next().value;
        if (oldest !== undefined) byContext.delete(oldest);
      }
    }
    writeRightPanelSurfacesForContext(contextKey, snapshot, storage, defaultSurface);
  };

  const clear = (): void => {
    byContext.clear();
  };

  return { has, load, save, clear };
}

export const SIDEBAR_TOGGLE_BUTTON_SIZE = 28;
export const SIDEBAR_TOGGLE_LEFT_OFFSET = 12;
export const SIDEBAR_TOGGLE_CONTENT_GAP = 12;

export interface HeaderSidebarToggleClearance {
  /** Leading padding for headers positioned from the pane edge (Web and page headers). */
  titleBarLeftInset: number;
  /** Leading padding inside desktop `<TitleBar>`'s inner row (after native traffic lights). */
  titleBarLeadingOffset: number;
}

/**
 * Compute leading clearance so headers never overlap the floating collapsed-sidebar
 * toggle button (`workspace-show-sidebar`).
 */
export function resolveHeaderSidebarToggleClearance(
  sidebarOpen: boolean,
  headerLeftInset: number,
): HeaderSidebarToggleClearance {
  if (sidebarOpen) {
    return { titleBarLeftInset: 0, titleBarLeadingOffset: 0 };
  }
  const inset = Number.isFinite(headerLeftInset) && headerLeftInset > 0 ? headerLeftInset : 0;
  const trailingClearance = SIDEBAR_TOGGLE_BUTTON_SIZE + SIDEBAR_TOGGLE_CONTENT_GAP;
  if (inset > 0) {
    return {
      titleBarLeftInset: inset + trailingClearance,
      titleBarLeadingOffset: TITLE_BAR_CONTROL_GAP + trailingClearance,
    };
  }
  const cleared = SIDEBAR_TOGGLE_LEFT_OFFSET + trailingClearance;
  return {
    titleBarLeftInset: cleared,
    titleBarLeadingOffset: cleared,
  };
}

export function resolveSettingsToggleAction(settingsOpen: boolean): "open" | "close" {
  return settingsOpen ? "close" : "open";
}

export function settingsToggleLabel(settingsOpen: boolean): string {
  return settingsOpen ? "Close settings" : "Settings";
}
