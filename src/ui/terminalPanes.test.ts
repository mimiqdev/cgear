import { describe, expect, test } from "nsh/test";

import type { TerminalId } from "../contracts";
import {
  EMPTY_TERMINAL_OUTPUT_CURSOR,
  MAX_TERMINALS_PER_GROUP,
  activateGroupInLayout,
  activateTerminalInLayout,
  addTerminalAsNewGroup,
  addTerminalToActiveGroup,
  canSplitActiveGroup,
  createEmptyTerminalLayout,
  normalizeTerminalLayout,
  planTerminalOutputSync,
  readTerminalLayout,
  reconcileTerminalLayout,
  removeTerminalFromLayout,
  sanitizeTerminalLayout,
  TERMINAL_LAYOUTS_STORAGE_KEY,
  terminalGroupLabel,
  terminalLabel,
  terminalThreadKey,
  visibleTerminalIds,
  writeTerminalLayout,
  type TerminalStorageLike,
} from "./terminalPanes";
import {
  TERMINAL_ANSI_PALETTES,
  TERMINAL_FALLBACK_COLORS,
  terminalPaletteForScheme,
} from "./terminalTheme";

const id = (value: string) => value as TerminalId;

function memoryStorage(): TerminalStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe("terminal pane layout", () => {
  test("creates groups, splits horizontally and vertically, and caps groups at four panes", () => {
    let state = createEmptyTerminalLayout();
    expect(canSplitActiveGroup(state)).toBe(false);

    state = addTerminalAsNewGroup(state, "term-1");
    expect(state.terminalIds).toEqual([id("term-1")]);
    expect(state.terminalGroups).toEqual([
      { id: "group-term-1", terminalIds: [id("term-1")] },
    ]);
    expect(state.activeTerminalId).toBe(id("term-1"));
    expect(state.activeTerminalGroupId).toBe("group-term-1");
    expect(canSplitActiveGroup(state)).toBe(true);

    state = addTerminalToActiveGroup(state, "term-2", "horizontal");
    expect(state.terminalGroups).toEqual([
      { id: "group-term-1", terminalIds: [id("term-1"), id("term-2")] },
    ]);
    expect(state.activeTerminalId).toBe(id("term-2"));
    expect(visibleTerminalIds(state)).toEqual([id("term-1"), id("term-2")]);

    state = addTerminalToActiveGroup(state, "term-3", "vertical");
    expect(state.terminalGroups).toEqual([
      {
        id: "group-term-1",
        terminalIds: [id("term-1"), id("term-2"), id("term-3")],
        splitDirection: "vertical",
      },
    ]);

    state = addTerminalToActiveGroup(state, "term-4", "horizontal");
    expect(state.terminalGroups[0]?.terminalIds).toEqual([
      id("term-1"),
      id("term-2"),
      id("term-3"),
      id("term-4"),
    ]);
    expect(state.terminalGroups[0]?.splitDirection).toBeUndefined();
    expect(MAX_TERMINALS_PER_GROUP).toBe(4);
    expect(canSplitActiveGroup(state)).toBe(false);

    const capped = addTerminalToActiveGroup(state, "term-5", "horizontal");
    expect(capped.terminalIds).not.toContain(id("term-5"));
    expect(capped.terminalGroups[0]?.terminalIds).toHaveLength(4);

    const newGroup = addTerminalAsNewGroup(state, "term-5");
    expect(newGroup.terminalIds).toEqual([
      id("term-1"),
      id("term-2"),
      id("term-3"),
      id("term-4"),
      id("term-5"),
    ]);
    expect(newGroup.terminalGroups).toEqual([
      {
        id: "group-term-1",
        terminalIds: [id("term-1"), id("term-2"), id("term-3"), id("term-4")],
      },
      { id: "group-term-5", terminalIds: [id("term-5")] },
    ]);
    expect(newGroup.activeTerminalId).toBe(id("term-5"));
    expect(newGroup.activeTerminalGroupId).toBe("group-term-5");
    expect(canSplitActiveGroup(newGroup)).toBe(true);
    expect(visibleTerminalIds(newGroup)).toEqual([id("term-5")]);

    newGroup.terminalGroups[1]!.splitDirection = "vertical";
    const stacked = addTerminalToActiveGroup(newGroup, "term-6", "vertical");
    expect(stacked.terminalGroups[1]).toEqual({
      id: "group-term-5",
      terminalIds: [id("term-5"), id("term-6")],
      splitDirection: "vertical",
    });
    expect(visibleTerminalIds(stacked)).toEqual([id("term-5"), id("term-6")]);
    expect(terminalGroupLabel(stacked.terminalGroups[1]!)).toBe("Stacked");
    expect(terminalGroupLabel(stacked.terminalGroups[0]!)).toBe("Side by side");
    expect(terminalGroupLabel({ id: "solo", terminalIds: [id("term-1")] })).toBe("Single");
  });

  test("activates panes and groups and keeps a valid active pane after closes", () => {
    let state = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-1");
    state = addTerminalToActiveGroup(state, "term-2", "horizontal");
    state = addTerminalAsNewGroup(state, "term-3");
    expect(state.activeTerminalId).toBe(id("term-3"));

    state = activateGroupInLayout(state, "group-term-1");
    expect(state.activeTerminalId).toBe(id("term-1"));
    expect(state.activeTerminalGroupId).toBe("group-term-1");

    state = activateTerminalInLayout(state, "term-2");
    expect(state.activeTerminalId).toBe(id("term-2"));
    expect(state.activeTerminalGroupId).toBe("group-term-1");
    expect(activateTerminalInLayout(state, "missing").activeTerminalId).toBe(id("term-2"));

    const closedActive = removeTerminalFromLayout(state, "term-2");
    expect(closedActive.activeTerminalId).toBe(id("term-1"));
    expect(closedActive.activeTerminalGroupId).toBe("group-term-1");
    expect(closedActive.terminalIds).toEqual([id("term-1"), id("term-3")]);
    expect(closedActive.terminalGroups).toEqual([
      { id: "group-term-1", terminalIds: [id("term-1")] },
      { id: "group-term-3", terminalIds: [id("term-3")] },
    ]);

    const closedGroup = removeTerminalFromLayout(closedActive, "term-1");
    expect(closedGroup.terminalIds).toEqual([id("term-3")]);
    expect(closedGroup.activeTerminalId).toBe(id("term-3"));
    expect(closedGroup.activeTerminalGroupId).toBe("group-term-3");
    expect(removeTerminalFromLayout(closedGroup, "term-3")).toEqual(
      createEmptyTerminalLayout(),
    );
  });

  test("reconciles persisted layout with server terminal ids and drops stale panes", () => {
    let persisted = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-1");
    persisted = addTerminalToActiveGroup(persisted, "term-2", "vertical");
    persisted = addTerminalAsNewGroup(persisted, "term-9");

    const reconciled = reconcileTerminalLayout(persisted, ["term-2", "term-3"]);
    expect(reconciled.terminalIds).toEqual([id("term-2"), id("term-3")]);
    expect(reconciled.terminalGroups).toEqual([
      { id: "group-term-1", terminalIds: [id("term-2")], splitDirection: "vertical" },
      { id: "group-term-3", terminalIds: [id("term-3")] },
    ]);
    expect(reconciled.activeTerminalId).toBe(id("term-2"));
    expect(visibleTerminalIds(reconciled)).toEqual([id("term-2")]);

    expect(reconcileTerminalLayout(persisted, [])).toEqual(createEmptyTerminalLayout());

    const fresh = reconcileTerminalLayout(createEmptyTerminalLayout(), [
      "term-a",
      "term-b",
      "term-a",
    ]);
    expect(fresh.terminalIds).toEqual([id("term-a"), id("term-b")]);
    expect(fresh.terminalGroups).toEqual([
      { id: "group-term-a", terminalIds: [id("term-a")] },
      { id: "group-term-b", terminalIds: [id("term-b")] },
    ]);
    expect(fresh.activeTerminalId).toBe(id("term-a"));
  });
});

describe("terminal layout persistence", () => {
  test("stores layouts per environment and thread and sanitizes corrupt data", () => {
    const storage = memoryStorage();
    let state = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-1");
    state = addTerminalToActiveGroup(state, "term-2", "vertical");
    writeTerminalLayout(storage, "env-a", "thread-a", state);

    expect(readTerminalLayout(storage, "env-a", "thread-a")).toEqual(state);
    expect(readTerminalLayout(storage, "env-a", "thread-b")).toEqual(
      createEmptyTerminalLayout(),
    );
    expect(readTerminalLayout(storage, "env-b", "thread-a")).toEqual(
      createEmptyTerminalLayout(),
    );
    expect(storage.data.has(TERMINAL_LAYOUTS_STORAGE_KEY)).toBe(true);
    expect(terminalThreadKey("env-a", "thread-a")).not.toBe(
      terminalThreadKey("env-a", "thread-b"),
    );

    const second = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-7");
    writeTerminalLayout(storage, "env-a", "thread-b", second);
    expect(readTerminalLayout(storage, "env-a", "thread-a")).toEqual(state);
    expect(readTerminalLayout(storage, "env-a", "thread-b")).toEqual(second);

    writeTerminalLayout(storage, "env-a", "thread-a", createEmptyTerminalLayout());
    expect(readTerminalLayout(storage, "env-a", "thread-a")).toEqual(
      createEmptyTerminalLayout(),
    );
    expect(readTerminalLayout(storage, "env-a", "thread-b")).toEqual(second);

    storage.setItem(TERMINAL_LAYOUTS_STORAGE_KEY, "{bad json");
    expect(readTerminalLayout(storage, "env-a", "thread-b")).toEqual(
      createEmptyTerminalLayout(),
    );

    const malformed = sanitizeTerminalLayout({
      terminalIds: ["term-1", "term-1", " ", "term-2"],
      terminalGroups: [
        { id: "g1", terminalIds: ["term-1", "missing", "term-1"], splitDirection: "vertical" },
        { id: "g1", terminalIds: ["term-2"], splitDirection: "horizontal" },
      ],
      activeTerminalId: "missing",
      activeTerminalGroupId: "g1",
    });
    expect(malformed).toEqual({
      terminalIds: [id("term-1"), id("term-2")],
      terminalGroups: [
        { id: "g1", terminalIds: [id("term-1")], splitDirection: "vertical" },
        { id: "g1-2", terminalIds: [id("term-2")] },
      ],
      activeTerminalId: id("term-1"),
      activeTerminalGroupId: "g1",
    });
    expect(normalizeTerminalLayout(createEmptyTerminalLayout())).toEqual(
      createEmptyTerminalLayout(),
    );
  });
});

describe("terminal output synchronization", () => {
  test("distinguishes sliding history from same-length replacement and clears", () => {
    const replay = {};
    const term = id("term-1");
    const initial = planTerminalOutputSync(EMPTY_TERMINAL_OUTPUT_CURSOR, term,
      { replay, displayed: 5, output: "hello" });
    expect(initial.reset).toBe(true);
    expect(initial.chunks).toEqual(["hello"]);
    const slide = planTerminalOutputSync(initial.cursor, term, { replay, displayed: 7, output: "llo🦀" });
    expect(slide.reset).toBe(false);
    expect(slide.chunks).toEqual(["🦀"]);
    const same = planTerminalOutputSync(slide.cursor, term, { replay, displayed: 7, output: "llo🦀" });
    expect(same.chunks).toEqual([]);
    const replaced = planTerminalOutputSync(slide.cursor, term, { replay: {}, displayed: 5, output: "other" });
    expect(replaced.reset).toBe(true);
    expect(replaced.chunks).toEqual(["other"]);
    expect(planTerminalOutputSync(initial.cursor, id("term-2"), { replay, displayed: 5, output: "fresh" }).reset).toBe(true);
    expect(planTerminalOutputSync(initial.cursor, term, { replay, displayed: 16, output: "tail" }).reset).toBe(true);
    expect(planTerminalOutputSync(initial.cursor, term, null).reset).toBe(true);
  });

  test("derives stable labels from numeric terminal suffixes", () => {
    expect(terminalLabel(id("term-12"), 0)).toBe("Terminal 12");
    expect(terminalLabel(id("opaque-id"), 0)).toBe("Terminal 1");
    expect(terminalLabel(id("opaque-id"), 2)).toBe("Terminal 3");
  });
});

describe("terminal theme palette", () => {
  test("maps light and dark palettes with fallbacks and token overrides", () => {
    expect(TERMINAL_ANSI_PALETTES.light).toHaveLength(16);
    expect(TERMINAL_ANSI_PALETTES.dark).toHaveLength(16);
    expect(TERMINAL_ANSI_PALETTES.light[0]).toBe("#000000");
    expect(TERMINAL_ANSI_PALETTES.dark[1]).toBe("#cd3131");

    const light = terminalPaletteForScheme("light");
    expect(light).toEqual({
      foreground: TERMINAL_FALLBACK_COLORS.light.foreground,
      background: TERMINAL_FALLBACK_COLORS.light.background,
      ansi: [...TERMINAL_ANSI_PALETTES.light],
    });
    const dark = terminalPaletteForScheme("dark", "#111111", "#222222");
    expect(dark.foreground).toBe("#111111");
    expect(dark.background).toBe("#222222");
    expect(dark.ansi).toEqual([...TERMINAL_ANSI_PALETTES.dark]);
    const blank = terminalPaletteForScheme("dark", "  ", "");
    expect(blank.foreground).toBe(TERMINAL_FALLBACK_COLORS.dark.foreground);
    expect(blank.background).toBe(TERMINAL_FALLBACK_COLORS.dark.background);
  });
});
