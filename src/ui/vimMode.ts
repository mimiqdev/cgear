import { Storage, signal, type Signal } from "nsh";

export const VIM_MODE_STORAGE_KEY = "cgear:vimModeEnabled";
export const VIM_WHICH_KEY_DELAY_MS = 250;
export const VIM_LAST_COMMAND_MS = 500;
export const VIM_MAX_COUNT = 99;

export type VimMode = "normal" | "insert" | "terminal";
export type VimPane = "sidebar" | "timeline" | "right";
export type VimPrefix = "g" | "[" | "]";
export type VimRightPanelTab = "changes" | "files" | "terminal";

export interface VimNormalState {
  readonly pendingPrefix: VimPrefix | null;
  readonly pendingCount: string;
}

export interface VimNormalContext {
  readonly activePane: VimPane;
  readonly sidebarOpen: boolean;
  readonly rightPanelOpen: boolean;
}

export type VimAction =
  | { readonly type: "none" }
  | { readonly type: "focusComposer" }
  | { readonly type: "switchPane"; readonly pane: VimPane }
  | { readonly type: "move"; readonly pane: VimPane; readonly delta: number }
  | {
      readonly type: "halfPage";
      readonly pane: VimPane;
      readonly direction: "down" | "up";
      readonly count: number;
    }
  | { readonly type: "jumpTop"; readonly pane: VimPane }
  | { readonly type: "jumpBottom"; readonly pane: VimPane }
  | { readonly type: "jumpTurn"; readonly direction: -1 | 1; readonly count: number }
  | { readonly type: "openPage"; readonly page: "pull-requests" | "issues" }
  | { readonly type: "openRightPanelTab"; readonly tab: VimRightPanelTab }
  | { readonly type: "openSettings" }
  | { readonly type: "toggleSidebar" }
  | { readonly type: "sidebarOpen"; readonly focusTimeline: boolean }
  | { readonly type: "sidebarNewThread" }
  | { readonly type: "timelineFind" }
  | { readonly type: "toggleCheatSheet" }
  | { readonly type: "cancel" };

export interface VimNormalResult {
  readonly nextState: VimNormalState;
  readonly action: VimAction;
  readonly commandLabel: string | null;
}

export interface WhichKeyEntry {
  readonly key: string;
  readonly label: string;
}

export interface WhichKeyGroup {
  readonly prefix: VimPrefix;
  readonly title: string;
  readonly entries: readonly WhichKeyEntry[];
}

export interface VimCheatSheetEntry {
  readonly keys: readonly string[];
  readonly label: string;
}

export interface VimCheatSheetSection {
  readonly id: string;
  readonly title: string;
  readonly entries: readonly VimCheatSheetEntry[];
}

export const EMPTY_VIM_NORMAL_STATE: VimNormalState = {
  pendingPrefix: null,
  pendingCount: "",
};

export const WHICH_KEY_GROUPS: Readonly<Record<VimPrefix, WhichKeyGroup>> = {
  g: {
    prefix: "g",
    title: "Go to",
    entries: [
      { key: "g", label: "Top" },
      { key: "p", label: "Pull Requests" },
      { key: "i", label: "Issues" },
      { key: "c", label: "Changes" },
      { key: "f", label: "Files" },
      { key: "t", label: "Terminal" },
      { key: "s", label: "Settings" },
      { key: "b", label: "Toggle Sidebar" },
    ],
  },
  "[": {
    prefix: "[",
    title: "Previous",
    entries: [{ key: "[", label: "Previous user turn" }],
  },
  "]": {
    prefix: "]",
    title: "Next",
    entries: [{ key: "]", label: "Next user turn" }],
  },
};

export const VIM_CHEAT_SHEET_SECTIONS: readonly VimCheatSheetSection[] = [
  {
    id: "modes",
    title: "Modes & Help",
    entries: [
      { keys: ["i", "a"], label: "Focus composer (INSERT)" },
      { keys: ["Esc"], label: "Return to NORMAL / cancel chord / close sheet" },
      { keys: ["?"], label: "Toggle Vim cheat sheet" },
    ],
  },
  {
    id: "panes",
    title: "Pane Navigation",
    entries: [
      { keys: ["h", "Ctrl+h"], label: "Focus pane to the left" },
      { keys: ["l", "Ctrl+l"], label: "Focus pane to the right" },
      { keys: ["g", "b"], label: "Toggle sidebar" },
    ],
  },
  {
    id: "motion",
    title: "Movement & Scrolling",
    entries: [
      { keys: ["j", "k"], label: "Move cursor or scroll down / up (accepts 1–99 count)" },
      { keys: ["Ctrl+d", "Ctrl+u"], label: "Half-page scroll down / up" },
      { keys: ["g", "g"], label: "Jump to top of active pane" },
      { keys: ["G"], label: "Jump to bottom of active pane" },
    ],
  },
  {
    id: "sidebar",
    title: "Sidebar",
    entries: [
      { keys: ["Enter"], label: "Open thread under cursor" },
      { keys: ["o"], label: "Open thread and focus Timeline" },
      { keys: ["n"], label: "Create new thread" },
    ],
  },
  {
    id: "timeline",
    title: "Timeline",
    entries: [
      { keys: ["[", "["], label: "Jump to previous user turn" },
      { keys: ["]", "]"], label: "Jump to next user turn" },
      { keys: ["/"], label: "Open in-thread Find bar" },
    ],
  },
  {
    id: "goto",
    title: "Go To",
    entries: [
      { keys: ["g", "p"], label: "Pull Requests page" },
      { keys: ["g", "i"], label: "Issues page" },
      { keys: ["g", "c"], label: "Right panel → Changes" },
      { keys: ["g", "f"], label: "Right panel → Files" },
      { keys: ["g", "t"], label: "Right panel → Terminal" },
      { keys: ["g", "s"], label: "Open Settings dialog" },
    ],
  },
];

export function resolveVisibleVimPanes(
  sidebarOpen: boolean,
  rightPanelOpen: boolean,
): readonly VimPane[] {
  const panes: VimPane[] = [];
  if (sidebarOpen) panes.push("sidebar");
  panes.push("timeline");
  if (rightPanelOpen) panes.push("right");
  return panes;
}

export function resolveAdjacentVimPane(
  current: VimPane,
  direction: -1 | 1,
  sidebarOpen: boolean,
  rightPanelOpen: boolean,
): VimPane {
  const panes = resolveVisibleVimPanes(sidebarOpen, rightPanelOpen);
  const currentIndex = panes.indexOf(current);
  if (currentIndex === -1) return "timeline";
  const nextIndex = Math.max(0, Math.min(panes.length - 1, currentIndex + direction));
  return panes[nextIndex] ?? current;
}

function normalizeVimKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed === "") return "";
  const lower = trimmed.toLowerCase();
  if (lower === "esc" || lower === "escape") return "escape";
  if (lower === "return" || lower === "enter") return "enter";
  if (lower === "ctrl+h" || lower === "control+h") return "ctrl+h";
  if (lower === "ctrl+l" || lower === "control+l") return "ctrl+l";
  if (lower === "ctrl+d" || lower === "control+d") return "ctrl+d";
  if (lower === "ctrl+u" || lower === "control+u") return "ctrl+u";
  if (lower === "shift+g") return "G";
  if (lower === "shift+/") return "?";
  if (trimmed.length === 1) return trimmed;
  return lower;
}

function parseVimCount(pendingCount: string): number {
  if (pendingCount === "") return 1;
  const parsed = Number.parseInt(pendingCount, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return Math.min(VIM_MAX_COUNT, parsed);
}

function formatCountLabel(pendingCount: string, suffix: string): string {
  return pendingCount === "" ? suffix : `${pendingCount}${suffix}`;
}

export function processVimNormalKey(
  state: VimNormalState,
  rawKey: string,
  context: VimNormalContext,
): VimNormalResult {
  const key = normalizeVimKey(rawKey);
  if (key === "") {
    return { nextState: state, action: { type: "none" }, commandLabel: null };
  }

  if (key === "escape") {
    return {
      nextState: EMPTY_VIM_NORMAL_STATE,
      action: { type: "cancel" },
      commandLabel: null,
    };
  }

  // Handle pending multi-key chord prefixes first.
  if (state.pendingPrefix !== null) {
    const prefix = state.pendingPrefix;
    const count = parseVimCount(state.pendingCount);
    const label = (second: string) => formatCountLabel(state.pendingCount, `${prefix}${second}`);

    if (prefix === "g") {
      switch (key) {
        case "g":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "jumpTop", pane: context.activePane },
            commandLabel: label("g"),
          };
        case "p":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "openPage", page: "pull-requests" },
            commandLabel: "gp",
          };
        case "i":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "openPage", page: "issues" },
            commandLabel: "gi",
          };
        case "c":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "openRightPanelTab", tab: "changes" },
            commandLabel: "gc",
          };
        case "f":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "openRightPanelTab", tab: "files" },
            commandLabel: "gf",
          };
        case "t":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "openRightPanelTab", tab: "terminal" },
            commandLabel: "gt",
          };
        case "s":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "openSettings" },
            commandLabel: "gs",
          };
        case "b":
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "toggleSidebar" },
            commandLabel: "gb",
          };
        default:
          return {
            nextState: EMPTY_VIM_NORMAL_STATE,
            action: { type: "none" },
            commandLabel: null,
          };
      }
    }

    if (prefix === "[" && key === "[") {
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "jumpTurn", direction: -1, count },
        commandLabel: label("["),
      };
    }

    if (prefix === "]" && key === "]") {
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "jumpTurn", direction: 1, count },
        commandLabel: label("]"),
      };
    }

    return {
      nextState: EMPTY_VIM_NORMAL_STATE,
      action: { type: "none" },
      commandLabel: null,
    };
  }

  // Count prefix accumulation (1-9 starts, 0-9 appends, clamped to 99).
  if (/^[0-9]$/.test(key)) {
    if (key === "0" && state.pendingCount === "") {
      return { nextState: state, action: { type: "none" }, commandLabel: null };
    }
    const raw = `${state.pendingCount}${key}`;
    const clamped = Math.min(VIM_MAX_COUNT, Number.parseInt(raw, 10));
    return {
      nextState: {
        pendingPrefix: null,
        pendingCount: String(clamped),
      },
      action: { type: "none" },
      commandLabel: null,
    };
  }

  // Prefix starters.
  if (key === "g" || key === "[" || key === "]") {
    return {
      nextState: {
        pendingPrefix: key,
        pendingCount: state.pendingCount,
      },
      action: { type: "none" },
      commandLabel: null,
    };
  }

  const count = parseVimCount(state.pendingCount);

  switch (key) {
    case "i":
    case "a":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "focusComposer" },
        commandLabel: key,
      };
    case "h":
    case "ctrl+h": {
      const target = resolveAdjacentVimPane(
        context.activePane,
        -1,
        context.sidebarOpen,
        context.rightPanelOpen,
      );
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: target === context.activePane ? { type: "none" } : { type: "switchPane", pane: target },
        commandLabel: key === "ctrl+h" ? "Ctrl+h" : "h",
      };
    }
    case "l":
    case "ctrl+l": {
      const target = resolveAdjacentVimPane(
        context.activePane,
        1,
        context.sidebarOpen,
        context.rightPanelOpen,
      );
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: target === context.activePane ? { type: "none" } : { type: "switchPane", pane: target },
        commandLabel: key === "ctrl+l" ? "Ctrl+l" : "l",
      };
    }
    case "j":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "move", pane: context.activePane, delta: count },
        commandLabel: formatCountLabel(state.pendingCount, "j"),
      };
    case "k":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "move", pane: context.activePane, delta: -count },
        commandLabel: formatCountLabel(state.pendingCount, "k"),
      };
    case "ctrl+d":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "halfPage", pane: context.activePane, direction: "down", count },
        commandLabel: formatCountLabel(state.pendingCount, "Ctrl+d"),
      };
    case "ctrl+u":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "halfPage", pane: context.activePane, direction: "up", count },
        commandLabel: formatCountLabel(state.pendingCount, "Ctrl+u"),
      };
    case "G":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "jumpBottom", pane: context.activePane },
        commandLabel: formatCountLabel(state.pendingCount, "G"),
      };
    case "enter":
      if (context.activePane !== "sidebar") {
        return { nextState: EMPTY_VIM_NORMAL_STATE, action: { type: "none" }, commandLabel: null };
      }
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "sidebarOpen", focusTimeline: false },
        commandLabel: "Enter",
      };
    case "o":
      if (context.activePane !== "sidebar") {
        return { nextState: EMPTY_VIM_NORMAL_STATE, action: { type: "none" }, commandLabel: null };
      }
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "sidebarOpen", focusTimeline: true },
        commandLabel: "o",
      };
    case "n":
      if (context.activePane !== "sidebar") {
        return { nextState: EMPTY_VIM_NORMAL_STATE, action: { type: "none" }, commandLabel: null };
      }
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "sidebarNewThread" },
        commandLabel: "n",
      };
    case "/":
      if (context.activePane !== "timeline") {
        return { nextState: EMPTY_VIM_NORMAL_STATE, action: { type: "none" }, commandLabel: null };
      }
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "timelineFind" },
        commandLabel: "/",
      };
    case "?":
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "toggleCheatSheet" },
        commandLabel: "?",
      };
    default:
      return {
        nextState: EMPTY_VIM_NORMAL_STATE,
        action: { type: "none" },
        commandLabel: null,
      };
  }
}

export interface VimStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const defaultVimStorage: VimStorageAdapter = {
  getItem: (key) => Storage.getItem(key),
  setItem: (key, value) => Storage.setItem(key, value),
};

export interface VimModeStoreOptions {
  readonly storage?: VimStorageAdapter;
  readonly whichKeyDelayMs?: number;
  readonly lastCommandMs?: number;
}

export interface VimModeStore {
  readonly enabled: Signal<boolean>;
  readonly mode: Signal<VimMode>;
  readonly activePane: Signal<VimPane>;
  readonly pendingPrefix: Signal<VimPrefix | null>;
  readonly pendingCount: Signal<string>;
  readonly lastCommand: Signal<string | null>;
  readonly whichKeyOpen: Signal<boolean>;
  readonly cheatSheetOpen: Signal<boolean>;
  readonly hydrate: () => Promise<void>;
  readonly setEnabled: (next: boolean) => Promise<void>;
  readonly toggleEnabled: () => Promise<void>;
  readonly handleNormalKey: (key: string, context: VimNormalContext) => VimAction;
  readonly clearPending: () => void;
  readonly flashCommand: (label: string) => void;
  readonly dispose: () => void;
}

export function createVimModeStore(options: VimModeStoreOptions = {}): VimModeStore {
  const storage = options.storage ?? defaultVimStorage;
  const whichKeyDelayMs = options.whichKeyDelayMs ?? VIM_WHICH_KEY_DELAY_MS;
  const lastCommandMs = options.lastCommandMs ?? VIM_LAST_COMMAND_MS;

  const enabled = signal(false);
  const mode = signal<VimMode>("normal");
  const activePane = signal<VimPane>("timeline");
  const pendingPrefix = signal<VimPrefix | null>(null);
  const pendingCount = signal("");
  const lastCommand = signal<string | null>(null);
  const whichKeyOpen = signal(false);
  const cheatSheetOpen = signal(false);

  let whichKeyTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCommandTimer: ReturnType<typeof setTimeout> | null = null;
  let hydrated = false;
  let userToggled = false;

  const clearWhichKeyTimer = () => {
    if (whichKeyTimer !== null) {
      clearTimeout(whichKeyTimer);
      whichKeyTimer = null;
    }
  };

  const clearLastCommandTimer = () => {
    if (lastCommandTimer !== null) {
      clearTimeout(lastCommandTimer);
      lastCommandTimer = null;
    }
  };

  const clearPending = () => {
    clearWhichKeyTimer();
    pendingPrefix.set(null);
    pendingCount.set("");
    whichKeyOpen.set(false);
  };

  const flashCommand = (label: string) => {
    clearLastCommandTimer();
    lastCommand.set(label);
    lastCommandTimer = setTimeout(() => {
      lastCommandTimer = null;
      if (lastCommand() === label) {
        lastCommand.set(null);
      }
    }, lastCommandMs);
  };

  const scheduleWhichKey = (prefix: VimPrefix) => {
    clearWhichKeyTimer();
    whichKeyOpen.set(false);
    whichKeyTimer = setTimeout(() => {
      whichKeyTimer = null;
      if (enabled() && mode() === "normal" && pendingPrefix() === prefix) {
        whichKeyOpen.set(true);
      }
    }, whichKeyDelayMs);
  };

  const hydrate = async () => {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = await storage.getItem(VIM_MODE_STORAGE_KEY);
      if (userToggled) return;
      enabled.set(raw === "true" || raw === "1");
    } catch {
      // Keep disabled default if Storage is unavailable.
    }
  };

  const setEnabled = async (next: boolean) => {
    userToggled = true;
    hydrated = true;
    enabled.set(next);
    if (!next) {
      clearPending();
      clearLastCommandTimer();
      lastCommand.set(null);
      cheatSheetOpen.set(false);
      mode.set("normal");
    }
    try {
      await storage.setItem(VIM_MODE_STORAGE_KEY, next ? "true" : "false");
    } catch {
      // Non-fatal: keep in-memory state consistent for this session.
    }
  };

  const toggleEnabled = () => setEnabled(!enabled());

  const handleNormalKey = (key: string, context: VimNormalContext): VimAction => {
    if (!enabled() || mode() !== "normal") return { type: "none" };
    const prevPrefix = pendingPrefix();
    const prevCount = pendingCount();
    const result = processVimNormalKey(
      { pendingPrefix: prevPrefix, pendingCount: prevCount },
      key,
      context,
    );

    pendingCount.set(result.nextState.pendingCount);
    pendingPrefix.set(result.nextState.pendingPrefix);

    if (result.nextState.pendingPrefix !== null) {
      if (result.nextState.pendingPrefix !== prevPrefix) {
        scheduleWhichKey(result.nextState.pendingPrefix);
      }
    } else {
      clearWhichKeyTimer();
      whichKeyOpen.set(false);
    }

    if (result.commandLabel !== null) {
      flashCommand(result.commandLabel);
    }

    if (result.action.type === "switchPane") {
      activePane.set(result.action.pane);
    } else if (result.action.type === "toggleCheatSheet") {
      cheatSheetOpen.update((open) => !open);
    } else if (result.action.type === "cancel") {
      // Only close the cheat sheet when Escape didn't cancel an active prefix/count.
      if (prevPrefix === null && prevCount === "" && cheatSheetOpen()) {
        cheatSheetOpen.set(false);
      }
    }

    return result.action;
  };

  const dispose = () => {
    clearWhichKeyTimer();
    clearLastCommandTimer();
  };

  return {
    enabled,
    mode,
    activePane,
    pendingPrefix,
    pendingCount,
    lastCommand,
    whichKeyOpen,
    cheatSheetOpen,
    hydrate,
    setEnabled,
    toggleEnabled,
    handleNormalKey,
    clearPending,
    flashCommand,
    dispose,
  };
}

export function vimModeLabel(mode: VimMode, activePane: VimPane): string {
  switch (mode) {
    case "insert":
      return "INSERT · Composer";
    case "terminal":
      return "TERMINAL · PTY";
    case "normal": {
      switch (activePane) {
        case "sidebar":
          return "NORMAL · Sidebar";
        case "timeline":
          return "NORMAL · Timeline";
        case "right":
          return "NORMAL · Right Panel";
      }
    }
  }
}

export const vimModeStore = createVimModeStore();
