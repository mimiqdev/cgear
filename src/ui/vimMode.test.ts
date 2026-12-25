import { expect, test } from "nsh/test";
import {
  createVimModeStore,
  EMPTY_VIM_NORMAL_STATE,
  processVimNormalKey,
  resolveAdjacentVimPane,
  VIM_CHEAT_SHEET_SECTIONS,
  VIM_MODE_STORAGE_KEY,
  vimModeLabel,
  WHICH_KEY_GROUPS,
  type VimNormalContext,
  type VimStorageAdapter,
} from "./vimMode";

const allOpen: VimNormalContext = {
  activePane: "timeline",
  sidebarOpen: true,
  rightPanelOpen: true,
};

function createMemoryStorage(initial: Record<string, string> = {}): VimStorageAdapter & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => {
      data.set(key, value);
    },
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("count prefix accumulates digits and clamps to 99", () => {
  const r1 = processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "0", allOpen);
  expect(r1.nextState).toEqual(EMPTY_VIM_NORMAL_STATE);
  expect(r1.action).toEqual({ type: "none" });

  const r2 = processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "3", allOpen);
  expect(r2.nextState).toEqual({ pendingPrefix: null, pendingCount: "3" });

  const r3 = processVimNormalKey(r2.nextState, "0", allOpen);
  expect(r3.nextState).toEqual({ pendingPrefix: null, pendingCount: "30" });

  const r4 = processVimNormalKey(r3.nextState, "5", allOpen);
  expect(r4.nextState).toEqual({ pendingPrefix: null, pendingCount: "99" });

  const move = processVimNormalKey(r4.nextState, "j", allOpen);
  expect(move.nextState).toEqual(EMPTY_VIM_NORMAL_STATE);
  expect(move.action).toEqual({ type: "move", pane: "timeline", delta: 99 });
  expect(move.commandLabel).toBe("99j");
});

test("single-key normal actions handle movement, scrolling, composer, and help", () => {
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "i", allOpen).action).toEqual({
    type: "focusComposer",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "a", allOpen).action).toEqual({
    type: "focusComposer",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "j", allOpen).action).toEqual({
    type: "move",
    pane: "timeline",
    delta: 1,
  });
  expect(
    processVimNormalKey({ pendingPrefix: null, pendingCount: "4" }, "k", allOpen).action,
  ).toEqual({
    type: "move",
    pane: "timeline",
    delta: -4,
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "ctrl+d", allOpen).action).toEqual({
    type: "halfPage",
    pane: "timeline",
    direction: "down",
    count: 1,
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "ctrl+u", allOpen).action).toEqual({
    type: "halfPage",
    pane: "timeline",
    direction: "up",
    count: 1,
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "G", allOpen).action).toEqual({
    type: "jumpBottom",
    pane: "timeline",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "?", allOpen).action).toEqual({
    type: "toggleCheatSheet",
  });
});

test("pane switching skips collapsed sidebar and closed right panel", () => {
  expect(resolveAdjacentVimPane("sidebar", 1, true, true)).toBe("timeline");
  expect(resolveAdjacentVimPane("timeline", 1, true, true)).toBe("right");
  expect(resolveAdjacentVimPane("timeline", -1, false, true)).toBe("timeline");
  expect(resolveAdjacentVimPane("timeline", 1, true, false)).toBe("timeline");
  expect(resolveAdjacentVimPane("right", -1, true, true)).toBe("timeline");

  const leftClosed = processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "h", {
    activePane: "timeline",
    sidebarOpen: false,
    rightPanelOpen: true,
  });
  expect(leftClosed.action).toEqual({ type: "none" });

  const rightOpen = processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "ctrl+l", {
    activePane: "timeline",
    sidebarOpen: false,
    rightPanelOpen: true,
  });
  expect(rightOpen.action).toEqual({ type: "switchPane", pane: "right" });
});

test("pane-scoped keys only trigger in their matching pane", () => {
  const sidebarCtx: VimNormalContext = {
    activePane: "sidebar",
    sidebarOpen: true,
    rightPanelOpen: true,
  };
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "enter", sidebarCtx).action).toEqual({
    type: "sidebarOpen",
    focusTimeline: false,
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "o", sidebarCtx).action).toEqual({
    type: "sidebarOpen",
    focusTimeline: true,
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "n", sidebarCtx).action).toEqual({
    type: "sidebarNewThread",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "/", sidebarCtx).action).toEqual({
    type: "none",
  });

  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "/", allOpen).action).toEqual({
    type: "timelineFind",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "o", allOpen).action).toEqual({
    type: "none",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "n", allOpen).action).toEqual({
    type: "none",
  });
  expect(processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "enter", allOpen).action).toEqual({
    type: "none",
  });
});

test("g, [, and ] prefix chords resolve and cancel cleanly", () => {
  const gStart = processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "g", allOpen);
  expect(gStart.nextState).toEqual({ pendingPrefix: "g", pendingCount: "" });
  expect(gStart.action).toEqual({ type: "none" });

  expect(processVimNormalKey(gStart.nextState, "g", allOpen).action).toEqual({
    type: "jumpTop",
    pane: "timeline",
  });
  expect(processVimNormalKey(gStart.nextState, "p", allOpen).action).toEqual({
    type: "openPage",
    page: "pull-requests",
  });
  expect(processVimNormalKey(gStart.nextState, "i", allOpen).action).toEqual({
    type: "openPage",
    page: "issues",
  });
  expect(processVimNormalKey(gStart.nextState, "c", allOpen).action).toEqual({
    type: "openRightPanelTab",
    tab: "changes",
  });
  expect(processVimNormalKey(gStart.nextState, "f", allOpen).action).toEqual({
    type: "openRightPanelTab",
    tab: "files",
  });
  expect(processVimNormalKey(gStart.nextState, "t", allOpen).action).toEqual({
    type: "openRightPanelTab",
    tab: "terminal",
  });
  expect(processVimNormalKey(gStart.nextState, "s", allOpen).action).toEqual({
    type: "openSettings",
  });
  expect(processVimNormalKey(gStart.nextState, "b", allOpen).action).toEqual({
    type: "toggleSidebar",
  });

  const unknown = processVimNormalKey(gStart.nextState, "x", allOpen);
  expect(unknown.nextState).toEqual(EMPTY_VIM_NORMAL_STATE);
  expect(unknown.action).toEqual({ type: "none" });

  const esc = processVimNormalKey(gStart.nextState, "Escape", allOpen);
  expect(esc.nextState).toEqual(EMPTY_VIM_NORMAL_STATE);
  expect(esc.action).toEqual({ type: "cancel" });

  const prevStart = processVimNormalKey({ pendingPrefix: null, pendingCount: "2" }, "[", allOpen);
  expect(prevStart.nextState).toEqual({ pendingPrefix: "[", pendingCount: "2" });
  expect(processVimNormalKey(prevStart.nextState, "[", allOpen).action).toEqual({
    type: "jumpTurn",
    direction: -1,
    count: 2,
  });

  const nextStart = processVimNormalKey(EMPTY_VIM_NORMAL_STATE, "]", allOpen);
  expect(processVimNormalKey(nextStart.nextState, "]", allOpen).action).toEqual({
    type: "jumpTurn",
    direction: 1,
    count: 1,
  });
});

test("store persists enabled setting, delays which-key, and auto-clears lastCommand", async () => {
  const storage = createMemoryStorage({ [VIM_MODE_STORAGE_KEY]: "true" });
  const store = createVimModeStore({
    storage,
    whichKeyDelayMs: 25,
    lastCommandMs: 30,
  });

  expect(store.enabled()).toBe(false);
  await store.hydrate();
  expect(store.enabled()).toBe(true);

  await store.setEnabled(false);
  expect(store.enabled()).toBe(false);
  expect(storage.data.get(VIM_MODE_STORAGE_KEY)).toBe("false");

  await store.toggleEnabled();
  expect(store.enabled()).toBe(true);
  expect(storage.data.get(VIM_MODE_STORAGE_KEY)).toBe("true");

  // Starting a chord should NOT immediately flash whichKeyOpen.
  store.handleNormalKey("g", allOpen);
  expect(store.pendingPrefix()).toBe("g");
  expect(store.whichKeyOpen()).toBe(false);

  // Fast chord completion cancels the card before it opens.
  store.handleNormalKey("p", allOpen);
  expect(store.pendingPrefix()).toBeNull();
  expect(store.whichKeyOpen()).toBe(false);
  expect(store.lastCommand()).toBe("gp");

  // lastCommand clears after timeout.
  await wait(50);
  expect(store.lastCommand()).toBeNull();

  // Slow chord opens whichKeyOpen after delay, then Escape closes it immediately.
  store.handleNormalKey("g", allOpen);
  await wait(45);
  expect(store.whichKeyOpen()).toBe(true);

  store.handleNormalKey("Escape", allOpen);
  expect(store.whichKeyOpen()).toBe(false);
  expect(store.pendingPrefix()).toBeNull();

  // ? opens cheat sheet; Escape without pending prefix closes it.
  store.handleNormalKey("?", allOpen);
  expect(store.cheatSheetOpen()).toBe(true);
  store.handleNormalKey("Escape", allOpen);
  expect(store.cheatSheetOpen()).toBe(false);

  store.dispose();
});

test("handleNormalKey is a no-op when disabled or in insert/terminal mode", async () => {
  const storage = createMemoryStorage();
  const store = createVimModeStore({ storage, whichKeyDelayMs: 25, lastCommandMs: 30 });

  expect(store.handleNormalKey("j", allOpen)).toEqual({ type: "none" });
  expect(store.lastCommand()).toBeNull();

  await store.setEnabled(true);
  store.mode.set("insert");
  expect(store.handleNormalKey("g", allOpen)).toEqual({ type: "none" });
  expect(store.pendingPrefix()).toBeNull();

  store.mode.set("terminal");
  expect(store.handleNormalKey("Escape", allOpen)).toEqual({ type: "none" });
  expect(store.handleNormalKey("ctrl+d", allOpen)).toEqual({ type: "none" });
  expect(store.lastCommand()).toBeNull();

  // Turning off clears pending state and closes cheat sheet.
  store.mode.set("normal");
  store.handleNormalKey("g", allOpen);
  store.cheatSheetOpen.set(true);
  await store.setEnabled(false);
  expect(store.pendingPrefix()).toBeNull();
  expect(store.pendingCount()).toBe("");
  expect(store.whichKeyOpen()).toBe(false);
  expect(store.cheatSheetOpen()).toBe(false);

  store.dispose();
});

test("metadata exports cover all prefixes, cheat sheet sections, and mode labels", () => {
  expect(Object.keys(WHICH_KEY_GROUPS)).toEqual(["g", "[", "]"]);
  expect(WHICH_KEY_GROUPS.g.entries.length).toBeGreaterThanOrEqual(8);
  expect(VIM_CHEAT_SHEET_SECTIONS.length).toBeGreaterThanOrEqual(5);
  expect(vimModeLabel("normal", "timeline")).toBe("NORMAL · Timeline");
  expect(vimModeLabel("normal", "sidebar")).toBe("NORMAL · Sidebar");
  expect(vimModeLabel("normal", "right")).toBe("NORMAL · Right Panel");
  expect(vimModeLabel("insert", "timeline")).toBe("INSERT · Composer");
  expect(vimModeLabel("terminal", "right")).toBe("TERMINAL · PTY");
});
