import { describe, expect, test } from "nsh/test";
import type { MenuItem } from "nsh/desktop";

import {
  buildApplicationMenu,
  computeTitleBarInsets,
  createDesktopMenuBridge,
  formatWindowTitle,
  installDesktopLifecycle,
  type DesktopLifecycleDeps,
  type DesktopMenuActions,
} from "./desktopShell";

type SubmenuItem = Extract<MenuItem, { label?: string }>;

function findSubmenu(menu: MenuItem[], label: string): SubmenuItem {
  const match = menu.find(
    (item): item is SubmenuItem => "label" in item && item.label === label,
  );
  if (!match) {
    throw new Error(`Missing top-level menu: ${label}`);
  }
  return match;
}

function createActionSpies(): { actions: DesktopMenuActions; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    actions: {
      checkForUpdates: () => calls.push("checkForUpdates"),
      openSettings: () => calls.push("openSettings"),
      openPairing: () => calls.push("openPairing"),
      newThread: () => calls.push("newThread"),
      addProject: () => calls.push("addProject"),
      openCommandPalette: () => calls.push("openCommandPalette"),
      toggleSidebar: () => calls.push("toggleSidebar"),
    },
  };
}

describe("computeTitleBarInsets", () => {
  test("reserves sidebar left inset when macOS traffic lights are shown and sidebar is expanded", () => {
    const insets = computeTitleBarInsets({ height: 40, left: 72, right: 0 }, false);
    expect(insets).toEqual({
      sidebarLeftInset: 80,
      headerLeftInset: 0,
      headerRightInset: 0,
      titleBarHeight: 40,
    });
  });

  test("reserves header left inset when macOS traffic lights are shown and sidebar is collapsed", () => {
    const insets = computeTitleBarInsets({ height: 40, left: 72, right: 0 }, true);
    expect(insets).toEqual({
      sidebarLeftInset: 0,
      headerLeftInset: 80,
      headerRightInset: 0,
      titleBarHeight: 40,
    });
  });

  test("reserves header right inset when Windows or Linux caption controls are on the right", () => {
    const insets = computeTitleBarInsets({ height: 36, left: 0, right: 138 }, false);
    expect(insets).toEqual({
      sidebarLeftInset: 0,
      headerLeftInset: 0,
      headerRightInset: 146,
      titleBarHeight: 36,
    });
  });

  test("returns zero insets for web and headless hosts", () => {
    expect(computeTitleBarInsets({ height: 0, left: 0, right: 0 }, false)).toEqual({
      sidebarLeftInset: 0,
      headerLeftInset: 0,
      headerRightInset: 0,
      titleBarHeight: 0,
    });
    expect(computeTitleBarInsets({ height: 40, left: 0, right: 0 }, true)).toEqual({
      sidebarLeftInset: 0,
      headerLeftInset: 0,
      headerRightInset: 0,
      titleBarHeight: 0,
    });
  });
});

describe("formatWindowTitle", () => {
  test("prefers non-empty thread title over project title", () => {
    expect(formatWindowTitle("  Fix title bar  ", "mmq-studio")).toBe("Fix title bar — c-gear");
  });

  test("falls back to trimmed project title when thread title is empty or missing", () => {
    expect(formatWindowTitle("   ", "  mmq-studio ")).toBe("mmq-studio — c-gear");
    expect(formatWindowTitle(null, "mmq-studio")).toBe("mmq-studio — c-gear");
  });

  test("falls back to app name when both titles are missing or whitespace", () => {
    expect(formatWindowTitle("", "")).toBe("c-gear");
    expect(formatWindowTitle("  ", "\t")).toBe("c-gear");
    expect(formatWindowTitle(undefined, null)).toBe("c-gear");
  });
});

describe("buildApplicationMenu", () => {
  test("builds standard desktop menus with macOS roles, shortcuts, and wired callbacks", () => {
    const { actions, calls } = createActionSpies();
    const menu = buildApplicationMenu(actions);

    expect(menu.map((item) => ("label" in item ? item.label : ""))).toEqual([
      "c-gear",
      "File",
      "Edit",
      "View",
    ]);

    const appMenu = findSubmenu(menu, "c-gear").submenu ?? [];
    expect(appMenu).toMatchObject([
      { role: "about" },
      { label: "Check for Updates…" },
      { type: "separator" },
      { label: "Settings…", shortcut: "mod+," },
      { label: "Pair Environment…", shortcut: "mod+shift+p" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "showAll" },
      { type: "separator" },
      { role: "quit" },
    ]);

    const fileMenu = findSubmenu(menu, "File").submenu ?? [];
    expect(fileMenu).toMatchObject([
      { label: "New Thread", shortcut: "mod+n" },
      { label: "Add Project…", shortcut: "mod+o" },
      { type: "separator" },
      { role: "close" },
    ]);

    const editMenu = findSubmenu(menu, "Edit").submenu ?? [];
    expect(editMenu).toEqual([
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ]);

    const viewMenu = findSubmenu(menu, "View").submenu ?? [];
    expect(viewMenu).toMatchObject([
      { label: "Command Palette…", shortcut: "mod+k" },
      { label: "Toggle Sidebar", shortcut: "mod+b" },
      { type: "separator" },
      { role: "minimize" },
      { role: "zoom" },
      { role: "toggleFullScreen" },
    ]);

    for (const item of [...appMenu, ...fileMenu, ...viewMenu]) {
      if (item && typeof item === "object" && "onSelect" in item && typeof item.onSelect === "function") {
        item.onSelect();
      }
    }

    expect(calls).toEqual([
      "checkForUpdates",
      "openSettings",
      "openPairing",
      "newThread",
      "addProject",
      "openCommandPalette",
      "toggleSidebar",
    ]);
  });

  test("ignores missing optional checkForUpdates handler", () => {
    const { actions, calls } = createActionSpies();
    const { checkForUpdates: _omitted, ...withoutUpdates } = actions;
    const menu = buildApplicationMenu(withoutUpdates);
    const appMenu = findSubmenu(menu, "c-gear").submenu ?? [];
    const checkItem = appMenu.find(
      (item): item is SubmenuItem =>
        item !== null && typeof item === "object" && "label" in item && item.label === "Check for Updates…",
    );
    if (!checkItem || typeof checkItem.onSelect !== "function") {
      throw new Error("Missing Check for Updates menu callback");
    }
    checkItem.onSelect();
    expect(calls).toEqual([]);
  });

  test("desktop menu bridge forwards actions and clears only the matching registration", () => {
    const bridge = createDesktopMenuBridge();
    bridge.actions.openSettings();

    const first = createActionSpies();
    const second = createActionSpies();
    const unregisterFirst = bridge.register(first.actions);
    bridge.actions.newThread();
    expect(first.calls).toEqual(["newThread"]);

    const unregisterSecond = bridge.register(second.actions);
    unregisterFirst();
    bridge.actions.toggleSidebar();
    expect(first.calls).toEqual(["newThread"]);
    expect(second.calls).toEqual(["toggleSidebar"]);

    unregisterSecond();
    bridge.actions.openPairing();
    expect(second.calls).toEqual(["toggleSidebar"]);
  });
});

describe("installDesktopLifecycle", () => {
  test("no-ops when desktop APIs are unavailable", () => {
    let quitModeCalls = 0;
    let onCalls = 0;
    let menuCalls = 0;
    const { actions } = createActionSpies();
    const deps: DesktopLifecycleDeps = {
      isAvailable: false,
      application: {
        setQuitMode: () => {
          quitModeCalls += 1;
        },
        on: () => {
          onCalls += 1;
          return () => {};
        },
      },
      menu: {
        setApplicationMenu: () => {
          menuCalls += 1;
        },
      },
      windowGet: () => null,
    };

    const dispose = installDesktopLifecycle({
      actions,
      setMainWindowOpen: () => {},
      deps,
    });
    dispose();

    expect(quitModeCalls).toBe(0);
    expect(onCalls).toBe(0);
    expect(menuCalls).toBe(0);
  });

  test("configures platform quit mode, reopen focus handler, application menu, and cleanup", () => {
    const quitModes: string[] = [];
    const menuUpdates: Array<readonly (MenuItem | null | undefined | false)[] | null> = [];
    const openChanges: boolean[] = [];
    const requestedWindowIds: string[] = [];
    let focusCalls = 0;
    let unlistenCalls = 0;
    let reopenHandler: (() => void | Promise<void>) | null = null;
    const { actions } = createActionSpies();

    const deps: DesktopLifecycleDeps = {
      isAvailable: true,
      application: {
        setQuitMode: (mode) => {
          quitModes.push(mode);
        },
        on: ((event: string, listener: () => void | Promise<void>) => {
          if (event === "reopen") reopenHandler = listener;
          return () => {
            unlistenCalls += 1;
          };
        }) as DesktopLifecycleDeps["application"]["on"],
      },
      menu: {
        setApplicationMenu: (items) => {
          menuUpdates.push(items);
        },
      },
      windowGet: (id) => {
        requestedWindowIds.push(id);
        return {
          focus: () => {
            focusCalls += 1;
          },
        };
      },
    };

    const dispose = installDesktopLifecycle({
      actions,
      setMainWindowOpen: (open) => openChanges.push(open),
      deps,
    });

    expect(quitModes).toEqual(["platform"]);
    expect(menuUpdates.length).toBe(1);
    expect(menuUpdates[0]).not.toBeNull();
    expect(reopenHandler).not.toBeNull();

    reopenHandler!();
    expect(openChanges).toEqual([true]);
    expect(requestedWindowIds).toEqual(["main"]);
    expect(focusCalls).toBe(1);

    dispose();
    expect(unlistenCalls).toBe(1);
    expect(menuUpdates[1]).toBeNull();
  });

  test("wires optional quit listener and Local Server submenu items", () => {
    const calls: string[] = [];
    let unlistenCalls = 0;
    let quitHandler: (() => void | Promise<void>) | null = null;
    const bridge = createDesktopMenuBridge({ includeLocalServer: true });
    bridge.register({
      ...createActionSpies().actions,
      restartLocalServer: () => calls.push("restartLocalServer"),
      openLocalServerSettings: () => calls.push("openLocalServerSettings"),
    });

    const menu = buildApplicationMenu(bridge.actions);
    const appMenu = findSubmenu(menu, "c-gear").submenu ?? [];
    const localServerItem = appMenu.find(
      (item): item is SubmenuItem =>
        item !== null && item !== undefined && item !== false && "label" in item && item.label === "Local Server",
    );
    expect(localServerItem).toBeDefined();
    for (const sub of localServerItem!.submenu ?? []) {
      if (sub && typeof sub === "object" && "onSelect" in sub && typeof sub.onSelect === "function") {
        sub.onSelect();
      }
    }
    expect(calls).toEqual(["restartLocalServer", "openLocalServerSettings"]);

    const deps: DesktopLifecycleDeps = {
      isAvailable: true,
      application: {
        setQuitMode: () => {},
        on: ((event: string, listener: () => void | Promise<void>) => {
          if (event === "quit") quitHandler = listener;
          return () => {
            unlistenCalls += 1;
          };
        }) as DesktopLifecycleDeps["application"]["on"],
      },
      menu: { setApplicationMenu: () => {} },
      windowGet: () => null,
    };

    let quitCalls = 0;
    const dispose = installDesktopLifecycle({
      actions: bridge.actions,
      setMainWindowOpen: () => {},
      onQuit: () => {
        quitCalls += 1;
      },
      deps,
    });
    expect(quitHandler).not.toBeNull();
    quitHandler!();
    expect(quitCalls).toBe(1);

    dispose();
    expect(unlistenCalls).toBe(2);
  });
});
