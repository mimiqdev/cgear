import { expect, test } from "nsh/test";

import type { ThreadId } from "../contracts";
import {
  clampPanelAnimationDurationMs,
  clampRightPanelWidth,
  clampSidebarWidth,
  clearRightPanelWidth,
  clearSidebarWidth,
  computeWorkspaceLayout,
  createRightPanelSessionCache,
  DEFAULT_PANEL_ANIMATION_DURATION_MS,
  MAX_PANEL_ANIMATION_DURATION_MS,
  PANEL_ANIMATION_DURATION_STORAGE_KEY,
  readInitialPanelAnimationDurationMs,
  readInitialRightPanelOpen,
  readInitialRightPanelWidth,
  readInitialSidebarOpen,
  readInitialSidebarWidth,
  resolveEffectiveViewportWidth,
  resolveEscapeOverlayAction,
  resolveOverlayInspectorWidth,
  resolveOverlaySidebarWidth,
  resolvePanelAnimation,
  resolveRightPanelMaxWidth,
  restoreWorkspaceFocus,
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_FALLBACK_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  RIGHT_PANEL_OPEN_STORAGE_KEY,
  RIGHT_PANEL_SURFACES_STORAGE_KEY,
  RIGHT_PANEL_WIDTH_STORAGE_KEY,
  readRightPanelSurfacesForContext,
  rightPanelContextKey,
  sanitizePersistedRightPanelSurfaces,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_OPEN_STORAGE_KEY,
  SIDEBAR_WIDTH_STORAGE_KEY,
  writePanelAnimationDurationMs,
  writeRightPanelOpen,
  writeRightPanelSurfacesForContext,
  writeRightPanelWidth,
  writeSidebarOpen,
  writeSidebarWidth,
  type FocusableElementLike,
  type WebStorageLike,
} from "./workspaceLayout";

function createMemoryStorage(initial: Record<string, string> = {}): WebStorageLike & {
  dump: () => Record<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    dump: () => Object.fromEntries(data.entries()),
  };
}

function createThrowingStorage(): WebStorageLike {
  return {
    getItem: () => {
      throw new Error("storage blocked");
    },
    setItem: () => {
      throw new Error("quota exceeded");
    },
    removeItem: () => {
      throw new Error("storage blocked");
    },
  };
}

test("clamps sidebar, right panel, and panel animation preferences safely", () => {
  expect(clampSidebarWidth(100)).toBe(SIDEBAR_MIN_WIDTH);
  expect(clampSidebarWidth(900)).toBe(SIDEBAR_MAX_WIDTH);
  expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
  expect(clampSidebarWidth(312.6)).toBe(313);

  expect(clampRightPanelWidth(120)).toBe(RIGHT_PANEL_MIN_WIDTH);
  expect(clampRightPanelWidth(640.4)).toBe(640);
  expect(clampRightPanelWidth(Number.POSITIVE_INFINITY)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);

  expect(clampPanelAnimationDurationMs(-50)).toBe(0);
  expect(clampPanelAnimationDurationMs(999)).toBe(MAX_PANEL_ANIMATION_DURATION_MS);
  expect(clampPanelAnimationDurationMs(Number.NaN)).toBe(DEFAULT_PANEL_ANIMATION_DURATION_MS);
  expect(resolvePanelAnimation(0, false)).toEqual({ active: false, durationMs: 0 });
  expect(resolvePanelAnimation(180, false)).toEqual({ active: true, durationMs: 180 });
  expect(resolvePanelAnimation(180, true)).toEqual({ active: false, durationMs: 180 });
});

test("persists and recovers layout preferences across valid, corrupt, and blocked storage", () => {
  const storage = createMemoryStorage();
  expect(readInitialSidebarWidth(storage)).toBe(SIDEBAR_DEFAULT_WIDTH);
  expect(readInitialSidebarOpen(storage)).toBe(true);
  expect(readInitialRightPanelWidth(storage)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  expect(readInitialRightPanelOpen(storage)).toBe(true);
  expect(readInitialPanelAnimationDurationMs(storage)).toBe(DEFAULT_PANEL_ANIMATION_DURATION_MS);

  writeSidebarWidth(340, storage);
  writeSidebarOpen(false, storage);
  writeRightPanelWidth(620, storage);
  writeRightPanelOpen(false, storage);
  writePanelAnimationDurationMs(160, storage);

  expect(readInitialSidebarWidth(storage)).toBe(340);
  expect(readInitialSidebarOpen(storage)).toBe(false);
  expect(readInitialRightPanelWidth(storage)).toBe(620);
  expect(readInitialRightPanelOpen(storage)).toBe(false);
  expect(readInitialPanelAnimationDurationMs(storage)).toBe(160);

  clearSidebarWidth(storage);
  clearRightPanelWidth(storage);
  expect(readInitialSidebarWidth(storage)).toBe(SIDEBAR_DEFAULT_WIDTH);
  expect(readInitialRightPanelWidth(storage)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);

  const corrupt = createMemoryStorage({
    [SIDEBAR_WIDTH_STORAGE_KEY]: "oops",
    [SIDEBAR_OPEN_STORAGE_KEY]: "maybe",
    [RIGHT_PANEL_WIDTH_STORAGE_KEY]: "not-a-number",
    [RIGHT_PANEL_OPEN_STORAGE_KEY]: "",
    [PANEL_ANIMATION_DURATION_STORAGE_KEY]: "NaN",
    [RIGHT_PANEL_SURFACES_STORAGE_KEY]: "{bad json",
  });
  expect(readInitialSidebarWidth(corrupt)).toBe(SIDEBAR_DEFAULT_WIDTH);
  expect(readInitialSidebarOpen(corrupt)).toBe(true);
  expect(readInitialRightPanelWidth(corrupt)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  expect(readInitialRightPanelOpen(corrupt)).toBe(true);
  expect(readInitialPanelAnimationDurationMs(corrupt)).toBe(DEFAULT_PANEL_ANIMATION_DURATION_MS);
  expect(readRightPanelSurfacesForContext("env-corrupt:thread", corrupt)).toEqual({
    surfaces: [{ id: "changes", kind: "changes" }],
    activeSurfaceId: "changes",
    closedSurfaces: [],
  });

  const blocked = createThrowingStorage();
  expect(() => writeSidebarWidth(300, blocked)).not.toThrow();
  expect(() => writeSidebarOpen(false, blocked)).not.toThrow();
  expect(() => writeRightPanelWidth(500, blocked)).not.toThrow();
  expect(() => writeRightPanelOpen(false, blocked)).not.toThrow();
  expect(() => writePanelAnimationDurationMs(120, blocked)).not.toThrow();
  expect(() => clearSidebarWidth(blocked)).not.toThrow();
  expect(() => clearRightPanelWidth(blocked)).not.toThrow();
  expect(readInitialSidebarWidth(blocked)).toBe(SIDEBAR_DEFAULT_WIDTH);
});

test("bidirectional resize math preserves chat reachability and user preferences", () => {
  const step = (
    viewportWidth: number,
    overrides: Partial<Parameters<typeof computeWorkspaceLayout>[0]> = {},
  ) =>
    computeWorkspaceLayout({
      viewportWidth,
      sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
      desktopSidebarOpen: true,
      mobileSidebarOpen: false,
      inspectorWidth: RIGHT_PANEL_DEFAULT_WIDTH,
      desktopInspectorOpen: true,
      overlayInspectorOpen: false,
      inspectorMaximized: false,
      ...overrides,
    });

  // 1440: inline sidebar (280) + inline inspector (540) + chat (620)
  const w1440 = step(1440);
  expect(w1440.compact).toBe(false);
  expect(w1440.inlineSidebarVisible).toBe(true);
  expect(w1440.inspectorMode).toBe("inline");
  expect(w1440.inlineInspectorVisible).toBe(true);
  expect(w1440.displayedInspectorWidth).toBe(540);
  expect(1440 - w1440.sidebarOccupiedWidth - w1440.displayedInspectorWidth).toBe(620);

  // 1024: inspector auto-switches to overlay and collapses (chat = 744)
  const w1024 = step(1024);
  expect(w1024.compact).toBe(false);
  expect(w1024.inlineSidebarVisible).toBe(true);
  expect(w1024.inspectorMode).toBe("overlay");
  expect(w1024.inlineInspectorVisible).toBe(false);
  expect(w1024.overlayInspectorVisible).toBe(false);
  expect(1024 - w1024.sidebarOccupiedWidth).toBe(744);

  // 768: desktop sidebar still fits (chat = 488)
  const w768 = step(768);
  expect(w768.compact).toBe(false);
  expect(w768.inlineSidebarVisible).toBe(true);
  expect(w768.inspectorMode).toBe("overlay");
  expect(768 - w768.sidebarOccupiedWidth).toBe(488);

  // 390: compact mode hides inline sidebar so chat keeps full 390px
  const w390 = step(390);
  expect(w390.compact).toBe(true);
  expect(w390.inlineSidebarVisible).toBe(false);
  expect(w390.mobileSidebarVisible).toBe(false);
  expect(w390.sidebarOccupiedWidth).toBe(0);
  expect(w390.inspectorMode).toBe("overlay");
  expect(w390.overlayInspectorWidth).toBe(390);

  // Mobile sidebar overlay leaves a tappable backdrop at 390px
  const w390Sidebar = step(390, { mobileSidebarOpen: true });
  expect(w390Sidebar.inlineSidebarVisible).toBe(false);
  expect(w390Sidebar.mobileSidebarVisible).toBe(true);
  expect(w390Sidebar.overlaySidebarWidth).toBe(280);

  // Narrow inspector overlay on 1024px does not squeeze chat column
  const w1024Overlay = step(1024, { overlayInspectorOpen: true });
  expect(w1024Overlay.overlayInspectorVisible).toBe(true);
  expect(w1024Overlay.inlineInspectorVisible).toBe(false);
  expect(w1024Overlay.overlayInspectorWidth).toBe(540);
  expect(w1024Overlay.chatColumnMaximizedAway).toBe(false);

  // Wider sidebar reduces rightPanelMaxWidth and clamps displayed inspector width
  const w1200WideSidebar = step(1200, { sidebarWidth: 420, inspectorWidth: 600 });
  expect(w1200WideSidebar.rightPanelMaxWidth).toBe(420);
  expect(w1200WideSidebar.displayedInspectorWidth).toBe(420);
  expect(w1200WideSidebar.inspectorMode).toBe("overlay");

  // User who closed desktop inspector keeps it closed when returning to 1440px
  const w1440Closed = step(1440, { desktopInspectorOpen: false });
  expect(w1440Closed.inspectorVisible).toBe(false);
  expect(w1440Closed.chatColumnMaximizedAway).toBe(false);

  // Fallback max width when viewport width is unavailable
  expect(resolveRightPanelMaxWidth(null, 280)).toBe(RIGHT_PANEL_FALLBACK_MAX_WIDTH);
  expect(resolveEffectiveViewportWidth(0, 1280)).toBe(1280);
  expect(resolveEffectiveViewportWidth(900, 1280)).toBe(900);
  expect(resolveEffectiveViewportWidth(0, null)).toBeNull();
  expect(resolveOverlaySidebarWidth(240, 280)).toBe(240);
  expect(resolveOverlayInspectorWidth(768, 540, true)).toBe(768);
});

test("escape priority closes topmost overlay before interrupting a running thread", () => {
  expect(
    resolveEscapeOverlayAction({
      mobileSidebarVisible: true,
      overlayInspectorVisible: true,
      dialogOpen: true,
      citationEditorOpen: false,
    }),
  ).toBe("none");

  expect(
    resolveEscapeOverlayAction({
      mobileSidebarVisible: false,
      overlayInspectorVisible: true,
      dialogOpen: false,
      citationEditorOpen: true,
    }),
  ).toBe("none");

  expect(
    resolveEscapeOverlayAction({
      mobileSidebarVisible: true,
      overlayInspectorVisible: true,
      dialogOpen: false,
      citationEditorOpen: false,
    }),
  ).toBe("close-mobile-sidebar");

  expect(
    resolveEscapeOverlayAction({
      mobileSidebarVisible: false,
      overlayInspectorVisible: true,
      dialogOpen: false,
      citationEditorOpen: false,
    }),
  ).toBe("close-inspector-overlay");

  expect(
    resolveEscapeOverlayAction({
      mobileSidebarVisible: false,
      overlayInspectorVisible: false,
      dialogOpen: false,
      citationEditorOpen: false,
    }),
  ).toBe("interrupt-candidate");
});

test("right panel surface persistence keeps A41 subagent tabs strictly thread-scoped", () => {
  const storage = createMemoryStorage();
  const subA = "thr_sub_a" as ThreadId;
  const subB = "thr_sub_b" as ThreadId;
  const cache = createRightPanelSessionCache(storage);

  cache.save("env1:parentA", {
    surfaces: [
      { id: "changes", kind: "changes" },
      { id: "files", kind: "files" },
      { id: `thread:${subA}`, kind: "thread", threadId: subA },
    ],
    activeSurfaceId: `thread:${subA}`,
    closedSurfaces: [
      { id: "terminal", kind: "terminal" },
      { id: `thread:${subB}`, kind: "thread", threadId: subB },
    ],
  });

  // Same thread context inside memory retains subagent tab & closed history.
  const sameThread = cache.load("env1:parentA");
  expect(sameThread.surfaces.map((s) => s.id)).toEqual(["changes", "files", `thread:${subA}`]);
  expect(sameThread.activeSurfaceId).toBe(`thread:${subA}`);
  expect(sameThread.closedSurfaces.map((s) => s.id)).toEqual(["terminal", `thread:${subB}`]);

  // Persistent storage never leaks thread:<subagentId> tabs across threads or reloads.
  const persisted = readRightPanelSurfacesForContext("env1:parentA", storage);
  expect(persisted.surfaces.map((s) => s.id)).toEqual(["changes", "files"]);
  expect(persisted.activeSurfaceId).toBe("changes");
  expect(persisted.closedSurfaces.map((s) => s.id)).toEqual(["terminal"]);

  // A different thread context is isolated: no foreign tabs, active id, or closed history.
  const otherThread = cache.load("env1:parentB");
  expect(otherThread.surfaces.map((s) => s.id)).toEqual(["changes"]);
  expect(otherThread.activeSurfaceId).toBe("changes");
  expect(otherThread.closedSurfaces).toEqual([]);

  // The same thread id in another environment has its own persisted layout.
  const otherEnvironment = readRightPanelSurfacesForContext(
    rightPanelContextKey("env2", "parentA"),
    storage,
  );
  expect(otherEnvironment.surfaces.map((s) => s.id)).toEqual(["changes"]);
  expect(otherEnvironment.closedSurfaces).toEqual([]);
  writeRightPanelSurfacesForContext(
    rightPanelContextKey("env2", "parentA"),
    {
      surfaces: [
        { id: "terminal", kind: "terminal" },
        { id: "files", kind: "files" },
      ],
      activeSurfaceId: "terminal",
      closedSurfaces: [{ id: "peers", kind: "peers" }],
    },
    storage,
  );
  expect(
    readRightPanelSurfacesForContext("env1:parentA", storage).surfaces.map((s) => s.id),
  ).toEqual(["changes", "files"]);
  expect(
    readRightPanelSurfacesForContext(
      rightPanelContextKey("env2", "parentA"),
      storage,
    ),
  ).toEqual({
    surfaces: [
      { id: "terminal", kind: "terminal" },
      { id: "files", kind: "files" },
    ],
    activeSurfaceId: "terminal",
    closedSurfaces: [{ id: "peers", kind: "peers" }],
  });

  // Direct sanitization drops duplicates, unknown kinds, and closed tabs already open.
  const sanitized = sanitizePersistedRightPanelSurfaces({
    surfaces: [
      { id: "files", kind: "files" },
      { id: "files", kind: "files" },
      { id: "unknown", kind: "unknown" },
      { id: `thread:${subA}`, kind: "thread", threadId: subA },
    ],
    activeSurfaceId: "files",
    closedSurfaces: [
      { id: "files", kind: "files" },
      { id: "peers", kind: "peers" },
      { id: "peers", kind: "peers" },
    ],
  });
  expect(sanitized).toEqual({
    surfaces: [{ id: "files", kind: "files" }],
    activeSurfaceId: "files",
    closedSurfaces: [{ id: "peers", kind: "peers" }],
  });

  writeRightPanelSurfacesForContext(
    "env1:subOnly",
    {
      surfaces: [{ id: `thread:${subA}`, kind: "thread", threadId: subA }],
      activeSurfaceId: `thread:${subA}`,
      closedSurfaces: [],
    },
    storage,
  );
  expect(
    readRightPanelSurfacesForContext("env1:subOnly", storage).surfaces,
  ).toEqual([{ id: "changes", kind: "changes" }]);
});

test("restoreWorkspaceFocus prefers valid origin, skips contained or detached nodes, and falls back to editor", () => {
  let focusedName: string | null = null;
  const makeNode = (name: string, opts: Partial<FocusableElementLike> = {}): FocusableElementLike => ({
    isConnected: true,
    disabled: false,
    focus: () => {
      focusedName = name;
    },
    ...opts,
  });

  const panelContainer: FocusableElementLike = {
    contains: (el) => el === insideNode,
  };
  const insideNode = makeNode("inside");
  const detachedNode = makeNode("detached", { isConnected: false });
  const originNode = makeNode("origin");
  const editor = {
    focus: () => {
      focusedName = "editor";
    },
  };

  expect(
    restoreWorkspaceFocus({
      origin: originNode,
      container: panelContainer,
      editor,
    }),
  ).toBe("origin");
  expect(focusedName).toBe("origin");

  focusedName = null;
  expect(
    restoreWorkspaceFocus({
      origin: insideNode,
      container: panelContainer,
      editor,
    }),
  ).toBe("editor");
  expect(focusedName).toBe("editor");

  focusedName = null;
  expect(
    restoreWorkspaceFocus({
      origin: detachedNode,
      container: panelContainer,
      editor,
    }),
  ).toBe("editor");
  expect(focusedName).toBe("editor");
});
