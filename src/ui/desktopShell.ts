import {
  Application,
  Menu,
  Window,
  isAvailable,
  type MenuItem,
  type TitleBarArea,
  type WindowRef,
} from "nsh/desktop";

export const ZERO_TITLE_BAR: TitleBarArea = { height: 0, left: 0, right: 0 };
export const TITLE_BAR_CONTROL_GAP = 8;

export interface TitleBarInsets {
  sidebarLeftInset: number;
  headerLeftInset: number;
  headerRightInset: number;
  titleBarHeight: number;
}

export interface DesktopMenuActions {
  checkForUpdates?: () => void;
  openSettings: () => void;
  openPairing: () => void;
  newThread: () => void;
  addProject: () => void;
  openCommandPalette: () => void;
  toggleSidebar: () => void;
  restartLocalServer?: () => void;
  openLocalServerSettings?: () => void;
}

export interface DesktopMenuBridgeOptions {
  includeLocalServer?: boolean;
}

export interface DesktopMenuBridge {
  readonly actions: DesktopMenuActions;
  register: (actions: DesktopMenuActions) => () => void;
}

export interface DesktopLifecycleDeps {
  isAvailable: boolean;
  application: Pick<typeof Application, "setQuitMode" | "on">;
  menu: Pick<typeof Menu, "setApplicationMenu">;
  windowGet: (id: string) => Pick<WindowRef, "focus"> | null;
}

export interface InstallDesktopLifecycleOptions {
  actions: DesktopMenuActions;
  setMainWindowOpen: (open: boolean) => void;
  onQuit?: () => void | Promise<void>;
  deps?: DesktopLifecycleDeps;
}

function positiveInset(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function computeTitleBarInsets(
  titleBar: TitleBarArea,
  sidebarCollapsed: boolean,
): TitleBarInsets {
  const left = positiveInset(titleBar.left);
  const right = positiveInset(titleBar.right);
  const height = positiveInset(titleBar.height);

  if (left === 0 && right === 0) {
    return {
      sidebarLeftInset: 0,
      headerLeftInset: 0,
      headerRightInset: 0,
      titleBarHeight: 0,
    };
  }

  const macLeftInset = left > 0 ? left + TITLE_BAR_CONTROL_GAP : 0;
  return {
    sidebarLeftInset: sidebarCollapsed ? 0 : macLeftInset,
    headerLeftInset: sidebarCollapsed ? macLeftInset : 0,
    headerRightInset: right > 0 ? right + TITLE_BAR_CONTROL_GAP : 0,
    titleBarHeight: height,
  };
}

export function formatWindowTitle(
  threadTitle?: string | null,
  projectTitle?: string | null,
): string {
  const thread = threadTitle?.trim() ?? "";
  if (thread !== "") return `${thread} — c-gear`;

  const project = projectTitle?.trim() ?? "";
  if (project !== "") return `${project} — c-gear`;

  return "c-gear";
}

export function buildApplicationMenu(actions: DesktopMenuActions): MenuItem[] {
  const localServerItems: MenuItem[] = [];
  if (actions.restartLocalServer !== undefined) {
    localServerItems.push({
      label: "Restart Local Server",
      onSelect: () => actions.restartLocalServer?.(),
    });
  }
  if (actions.openLocalServerSettings !== undefined) {
    localServerItems.push({
      label: "Local Server Settings / Logs…",
      onSelect: () => actions.openLocalServerSettings?.(),
    });
  }
  return [
    {
      label: "c-gear",
      submenu: [
        { role: "about" },
        { label: "Check for Updates…", onSelect: () => actions.checkForUpdates?.() },
        { type: "separator" },
        { label: "Settings…", shortcut: "mod+,", onSelect: () => actions.openSettings() },
        {
          label: "Pair Environment…",
          shortcut: "mod+shift+p",
          onSelect: () => actions.openPairing(),
        },
        ...(localServerItems.length > 0
          ? [{ label: "Local Server", submenu: localServerItems }]
          : []),
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "showAll" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        { label: "New Thread", shortcut: "mod+n", onSelect: () => actions.newThread() },
        { label: "Add Project…", shortcut: "mod+o", onSelect: () => actions.addProject() },
        { type: "separator" },
        { role: "close" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Command Palette…",
          shortcut: "mod+k",
          onSelect: () => actions.openCommandPalette(),
        },
        { label: "Toggle Sidebar", shortcut: "mod+b", onSelect: () => actions.toggleSidebar() },
        { type: "separator" },
        { role: "minimize" },
        { role: "zoom" },
        { role: "toggleFullScreen" },
      ],
    },
  ];
}

export function createDesktopMenuBridge(
  options?: DesktopMenuBridgeOptions,
): DesktopMenuBridge {
  let registered: DesktopMenuActions | null = null;
  const actions: DesktopMenuActions = {
    checkForUpdates: () => registered?.checkForUpdates?.(),
    openSettings: () => registered?.openSettings(),
    openPairing: () => registered?.openPairing(),
    newThread: () => registered?.newThread(),
    addProject: () => registered?.addProject(),
    openCommandPalette: () => registered?.openCommandPalette(),
    toggleSidebar: () => registered?.toggleSidebar(),
    ...(options?.includeLocalServer === true
      ? {
          restartLocalServer: () => registered?.restartLocalServer?.(),
          openLocalServerSettings: () => registered?.openLocalServerSettings?.(),
        }
      : {}),
  };
  return {
    actions,
    register(nextActions: DesktopMenuActions): () => void {
      registered = nextActions;
      return () => {
        if (registered === nextActions) registered = null;
      };
    },
  };
}

export function installDesktopLifecycle(
  options: InstallDesktopLifecycleOptions,
): () => void {
  const deps: DesktopLifecycleDeps = options.deps ?? {
    isAvailable,
    application: Application,
    menu: Menu,
    windowGet: (id) => Window.get(id),
  };

  if (!deps.isAvailable) {
    return () => {};
  }

  deps.application.setQuitMode("platform");
  const unlistenReopen = deps.application.on("reopen", () => {
    options.setMainWindowOpen(true);
    deps.windowGet("main")?.focus();
  });
  const unlistenQuit =
    options.onQuit !== undefined
      ? deps.application.on("quit", () => options.onQuit?.())
      : null;
  deps.menu.setApplicationMenu(buildApplicationMenu(options.actions));

  return () => {
    unlistenReopen();
    unlistenQuit?.();
    deps.menu.setApplicationMenu(null);
  };
}
