import { describe, expect, test } from "nsh/test";

import type { TerminalId } from "../contracts";
import {
  EMPTY_TERMINAL_OUTPUT_CURSOR,
  MAX_TERMINALS_PER_GROUP,
  TERMINAL_LAYOUTS_STORAGE_KEY,
  TERMINAL_PANE_KEYBOARD_STEP,
  TERMINAL_PANE_MIN_FRACTION,
  TERMINAL_PANE_MIN_SIZE,
  TERMINAL_PANE_RESIZE_SCALE,
  activateGroupInLayout,
  activateTerminalInLayout,
  addTerminalAsNewGroup,
  addTerminalToActiveGroup,
  adjacentVisibleTerminalId,
  adjustTerminalPaneFractions,
  canSplitActiveGroup,
  cycleTerminalInLayout,
  createEmptyTerminalLayout,
  hasCustomTerminalPaneFractions,
  normalizeTerminalLayout,
  planTerminalOutputSync,
  readTerminalLayout,
  reconcileTerminalLayout,
  removeTerminalFromLayout,
  sanitizeTerminalLayout,
  terminalGroupLabel,
  terminalIdsInCycleOrder,
  terminalLabel,
  terminalPaneFractions,
  terminalPaneFractionsFromSizes,
  terminalPaneKeyAction,
  terminalPaneResizeKeyAction,
  terminalPaneSizes,
  terminalSidebarNavigation,
  terminalThreadKey,
  updateTerminalGroupPaneFractions,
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

describe("terminal pane resizing", () => {
  test("stores, sanitizes, reverts, and remaps custom pane proportions across layout changes", () => {
    const storage = memoryStorage();
    let state = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-1");
    state = addTerminalToActiveGroup(state, "term-2", "horizontal");
    expect(TERMINAL_PANE_RESIZE_SCALE).toBe(1000);
    expect(TERMINAL_PANE_MIN_SIZE).toBe(100);
    expect(TERMINAL_PANE_MIN_FRACTION).toBe(0.1);

    const initialGroup = state.terminalGroups[0]!;
    expect(hasCustomTerminalPaneFractions(initialGroup)).toBe(false);
    expect(terminalPaneFractions(initialGroup)).toEqual([0.5, 0.5]);
    expect(terminalPaneSizes(initialGroup)).toEqual([500, 500]);

    state = updateTerminalGroupPaneFractions(state, "group-term-1", [0.7, 0.3]);
    expect(state.terminalGroups[0]?.paneFractions).toEqual([0.7, 0.3]);
    expect(hasCustomTerminalPaneFractions(state.terminalGroups[0]!)).toBe(true);
    expect(terminalPaneSizes(state.terminalGroups[0]!)).toEqual([700, 300]);
    expect(terminalPaneFractionsFromSizes([700, 300])).toEqual([0.7, 0.3]);
    expect(terminalPaneFractionsFromSizes([300, 300])).toBeUndefined();
    expect(terminalPaneFractionsFromSizes([-1, 300])).toBeUndefined();
    expect(terminalPaneFractionsFromSizes([300])).toBeUndefined();

    // Equal fractions are normalized back to the default shape.
    const equal = updateTerminalGroupPaneFractions(state, "group-term-1", [0.5, 0.5]);
    expect(equal.terminalGroups[0]?.paneFractions).toBeUndefined();
    expect(hasCustomTerminalPaneFractions(equal.terminalGroups[0]!)).toBe(false);

    writeTerminalLayout(storage, "env-a", "thread-a", state);
    expect(readTerminalLayout(storage, "env-a", "thread-a")).toEqual(state);

    // Splitting a resized group preserves existing proportions and gives the new pane 1/3.
    const withThird = addTerminalToActiveGroup(state, "term-3", "horizontal");
    expect(withThird.terminalGroups[0]?.terminalIds).toEqual([
      id("term-1"),
      id("term-2"),
      id("term-3"),
    ]);
    const fractions3 = withThird.terminalGroups[0]?.paneFractions;
    expect(fractions3).toHaveLength(3);
    const sum3 = fractions3!.reduce((sum, value) => sum + value, 0);
    expect(sum3).toBeCloseTo(1, 5);
    expect(fractions3![0]! / fractions3![1]!).toBeCloseTo(0.7 / 0.3, 3);
    expect(fractions3![2]!).toBeCloseTo(1 / 3, 5);

    const expectedRatio = fractions3![0]! / (fractions3![0]! + fractions3![2]!);
    const withoutMiddle = removeTerminalFromLayout(withThird, "term-2");
    const fractions2 = withoutMiddle.terminalGroups[0]?.paneFractions;
    expect(fractions2).toHaveLength(2);
    expect(fractions2![0]!).toBeCloseTo(expectedRatio, 4);
    expect(fractions2!.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 5);

    const reconciled = reconcileTerminalLayout(withThird, ["term-1", "term-3"]);
    const reconciledFractions = reconciled.terminalGroups[0]?.paneFractions;
    expect(reconciledFractions).toHaveLength(2);
    expect(reconciledFractions![0]!).toBeCloseTo(expectedRatio, 4);

    const single = removeTerminalFromLayout(withoutMiddle, "term-3");
    expect(single.terminalGroups[0]?.paneFractions).toBeUndefined();
    expect(hasCustomTerminalPaneFractions(single.terminalGroups[0]!)).toBe(false);

    // Corrupt ratios clamp to the usable floor or fall back to equal panes.
    const clamped = sanitizeTerminalLayout({
      terminalIds: ["term-1", "term-2"],
      terminalGroups: [{ id: "g", terminalIds: ["term-1", "term-2"], paneFractions: [0.01, 0.99] }],
      activeTerminalId: "term-1",
      activeTerminalGroupId: "g",
    });
    expect(clamped.terminalGroups[0]?.paneFractions).toEqual([0.1, 0.9]);
    const invalid = sanitizeTerminalLayout({
      terminalIds: ["term-1", "term-2"],
      terminalGroups: [{ id: "g", terminalIds: ["term-1", "term-2"], paneFractions: [0, 1] }],
      activeTerminalId: "term-1",
      activeTerminalGroupId: "g",
    });
    expect(invalid.terminalGroups[0]?.paneFractions).toBeUndefined();
    const wrongLength = sanitizeTerminalLayout({
      terminalIds: ["term-1", "term-2"],
      terminalGroups: [{ id: "g", terminalIds: ["term-1", "term-2"], paneFractions: [0.7] }],
      activeTerminalId: "term-1",
      activeTerminalGroupId: "g",
    });
    expect(wrongLength.terminalGroups[0]?.paneFractions).toBeUndefined();
    const nonNumber = sanitizeTerminalLayout({
      terminalIds: ["term-1", "term-2"],
      terminalGroups: [{ id: "g", terminalIds: ["term-1", "term-2"], paneFractions: [0.7, "0.3"] }],
      activeTerminalId: "term-1",
      activeTerminalGroupId: "g",
    });
    expect(nonNumber.terminalGroups[0]?.paneFractions).toBeUndefined();
  });

  test("adjusts active pane proportions by keyboard steps and protects IME/modifier events", () => {
    const group = { terminalIds: [id("term-1"), id("term-2")] };
    const grown = adjustTerminalPaneFractions(group, id("term-1"), "grow");
    expect(grown).not.toBeNull();
    expect(grown![0]).toBeCloseTo(0.5 + TERMINAL_PANE_KEYBOARD_STEP, 6);
    expect(grown![1]).toBeCloseTo(0.5 - TERMINAL_PANE_KEYBOARD_STEP, 6);
    const shrunk = adjustTerminalPaneFractions(group, id("term-1"), "shrink");
    expect(shrunk![0]).toBeCloseTo(0.5 - TERMINAL_PANE_KEYBOARD_STEP, 6);
    expect(shrunk![1]).toBeCloseTo(0.5 + TERMINAL_PANE_KEYBOARD_STEP, 6);

    const lastPane = adjustTerminalPaneFractions(group, id("term-2"), "grow");
    expect(lastPane![1]).toBeCloseTo(0.55, 6);
    expect(lastPane![0]).toBeCloseTo(0.45, 6);

    const atMin = { terminalIds: [id("term-1"), id("term-2")], paneFractions: [0.9, 0.1] };
    expect(adjustTerminalPaneFractions(atMin, id("term-1"), "grow")).toBeNull();
    expect(adjustTerminalPaneFractions(atMin, id("term-2"), "shrink")).toBeNull();
    expect(adjustTerminalPaneFractions(atMin, id("missing"), "grow")).toBeNull();
    expect(adjustTerminalPaneFractions(group, id("term-1"), "grow", 0)).toBeNull();
    expect(adjustTerminalPaneFractions(group, id("term-1"), "grow", Number.NaN)).toBeNull();
    expect(adjustTerminalPaneFractions(
      { terminalIds: [id("term-1")] },
      id("term-1"),
      "grow",
    )).toBeNull();

    const third = {
      terminalIds: [id("term-1"), id("term-2"), id("term-3")],
      paneFractions: [0.1, 0.5, 0.4],
    };
    const middleGrow = adjustTerminalPaneFractions(third, id("term-2"), "grow");
    expect(middleGrow![1]).toBeCloseTo(0.55, 6);
    expect(middleGrow![2]).toBeCloseTo(0.35, 6);
    const blocked = { ...third, paneFractions: [0.1, 0.8, 0.1] };
    expect(adjustTerminalPaneFractions(blocked, id("term-2"), "grow")).toBeNull();

    const plain = (key: string) => ({
      key,
      isComposing: false,
      repeat: false,
      defaultPrevented: false,
      modifiers: { control: false, alt: false, shift: true, platform: false, altGraph: false },
    });
    expect(terminalPaneResizeKeyAction(plain("ArrowRight"), "horizontal")).toBe("grow");
    expect(terminalPaneResizeKeyAction(plain("ArrowLeft"), "horizontal")).toBe("shrink");
    expect(terminalPaneResizeKeyAction(plain("ArrowDown"), "vertical")).toBe("grow");
    expect(terminalPaneResizeKeyAction(plain("ArrowUp"), "vertical")).toBe("shrink");
    expect(terminalPaneResizeKeyAction(plain("ArrowDown"), "horizontal")).toBeNull();
    expect(terminalPaneResizeKeyAction(plain("ArrowRight"), "vertical")).toBeNull();
    expect(terminalPaneResizeKeyAction(plain("a"), "horizontal")).toBeNull();
    for (const unsafe of [
      { ...plain("ArrowRight"), isComposing: true },
      { ...plain("ArrowRight"), repeat: true },
      { ...plain("ArrowRight"), defaultPrevented: true },
      { ...plain("ArrowRight"), modifiers: { ...plain("ArrowRight").modifiers, shift: false } },
      { ...plain("ArrowRight"), modifiers: { ...plain("ArrowRight").modifiers, control: true } },
      { ...plain("ArrowRight"), modifiers: { ...plain("ArrowRight").modifiers, alt: true } },
      { ...plain("ArrowRight"), modifiers: { ...plain("ArrowRight").modifiers, platform: true } },
      { ...plain("ArrowRight"), modifiers: { ...plain("ArrowRight").modifiers, altGraph: true } },
      { ...plain("Dead") },
      { ...plain("Process") },
      { ...plain("Unidentified") },
      { ...plain("") },
    ]) {
      expect(terminalPaneResizeKeyAction(unsafe, "horizontal")).toBeNull();
    }
  });
});

describe("terminal output synchronization", () => {
  test("only a replay restores an evicted alternate screen entry", () => {
    const term = id("term-1");
    const base = { replay: {}, displayed: 3, output: "alt", alternateScreen: 1049 };
    const first = planTerminalOutputSync(EMPTY_TERMINAL_OUTPUT_CURSOR, term, base);
    expect(first.chunks).toEqual(["\x1b[?1049halt"]);
    expect(planTerminalOutputSync(first.cursor, term, { ...base, displayed: 4, output: "alt!" }).chunks).toEqual(["!"]);
    expect(planTerminalOutputSync(EMPTY_TERMINAL_OUTPUT_CURSOR, term, { ...base, alternateScreen: 999 }).chunks).toEqual(["alt"]);
  });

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

describe("terminal keyboard navigation helpers", () => {
  test("cycles all groups in T3 display order and wraps in both directions", () => {
    let state = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-1");
    state = addTerminalToActiveGroup(state, "term-2", "horizontal");
    state = addTerminalAsNewGroup(state, "term-3");
    state = addTerminalToActiveGroup(state, "term-4", "vertical");
    expect(terminalIdsInCycleOrder(state)).toEqual([
      id("term-1"),
      id("term-2"),
      id("term-3"),
      id("term-4"),
    ]);

    const expectedNext = new Map([
      ["term-1", "term-2"],
      ["term-2", "term-3"],
      ["term-3", "term-4"],
      ["term-4", "term-1"],
    ]);
    const expectedPrevious = new Map([
      ["term-1", "term-4"],
      ["term-2", "term-1"],
      ["term-3", "term-2"],
      ["term-4", "term-3"],
    ]);
    for (const terminalId of ["term-1", "term-2", "term-3", "term-4"]) {
      expect(
        cycleTerminalInLayout(state, id(terminalId), "next"),
      ).toBe(id(expectedNext.get(terminalId)!));
      expect(
        cycleTerminalInLayout(state, id(terminalId), "previous"),
      ).toBe(id(expectedPrevious.get(terminalId)!));
    }
    expect(cycleTerminalInLayout(createEmptyTerminalLayout(), id("term-1"), "next")).toBeNull();
    expect(cycleTerminalInLayout(state, id("missing"), "next")).toBeNull();

    // Group display rank follows its earliest terminal in terminalIds while members keep group order.
    const reordered = {
      ...state,
      terminalIds: [id("term-4"), id("term-3"), id("term-2"), id("term-1")],
    };
    expect(terminalIdsInCycleOrder(reordered)).toEqual([
      id("term-3"),
      id("term-4"),
      id("term-1"),
      id("term-2"),
    ]);
  });

  test("moves only across visible panes in the active group", () => {
    let state = addTerminalAsNewGroup(createEmptyTerminalLayout(), "term-1");
    state = addTerminalToActiveGroup(state, "term-2", "horizontal");
    state = addTerminalToActiveGroup(state, "term-3", "horizontal");
    state = addTerminalAsNewGroup(state, "term-4");
    state = activateGroupInLayout(state, "group-term-1");
    state = activateTerminalInLayout(state, "term-2");

    expect(adjacentVisibleTerminalId(state, id("term-1"), "next")).toBe(id("term-2"));
    expect(adjacentVisibleTerminalId(state, id("term-2"), "next")).toBe(id("term-3"));
    expect(adjacentVisibleTerminalId(state, id("term-3"), "next")).toBe(id("term-1"));
    expect(adjacentVisibleTerminalId(state, id("term-1"), "previous")).toBe(id("term-3"));
    expect(adjacentVisibleTerminalId(state, id("term-4"), "next")).toBe(id("term-1"));
    expect(adjacentVisibleTerminalId(state, id("term-4"), "previous")).toBe(id("term-3"));
    expect(adjacentVisibleTerminalId(createEmptyTerminalLayout(), id("term-1"), "next")).toBeNull();
  });

  test("maps pane keys without consuming IME, repeats, modifiers or consumed events", () => {
    const plain = (key: string) => ({
      key,
      isComposing: false,
      repeat: false,
      defaultPrevented: false,
      modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false },
    });
    expect(terminalPaneKeyAction(plain("ArrowLeft"), "horizontal")).toEqual({
      kind: "pane",
      target: "previous",
    });
    expect(terminalPaneKeyAction(plain("ArrowRight"), "horizontal")).toEqual({
      kind: "pane",
      target: "next",
    });
    expect(terminalPaneKeyAction(plain("ArrowUp"), "vertical")).toEqual({
      kind: "pane",
      target: "previous",
    });
    expect(terminalPaneKeyAction(plain("ArrowDown"), "vertical")).toEqual({
      kind: "pane",
      target: "next",
    });
    expect(terminalPaneKeyAction(plain("ArrowUp"), "horizontal")).toBeNull();
    expect(terminalPaneKeyAction(plain("Home"), "horizontal")).toEqual({
      kind: "pane",
      target: "first",
    });
    expect(terminalPaneKeyAction(plain("End"), "vertical")).toEqual({
      kind: "pane",
      target: "last",
    });
    expect(terminalPaneKeyAction(plain("Enter"), "horizontal")).toEqual({ kind: "enter" });
    expect(terminalPaneKeyAction(plain(" "), "horizontal")).toEqual({ kind: "enter" });
    expect(terminalPaneKeyAction(plain("a"), "horizontal")).toBeNull();
    expect(terminalPaneKeyAction(plain("Escape"), "horizontal")).toBeNull();

    for (const unsafe of [
      { ...plain("ArrowLeft"), isComposing: true },
      { ...plain("ArrowLeft"), repeat: true },
      { ...plain("ArrowLeft"), defaultPrevented: true },
      { ...plain("ArrowLeft"), modifiers: { control: true } },
      { ...plain("ArrowLeft"), modifiers: { alt: true } },
      { ...plain("ArrowLeft"), modifiers: { shift: true } },
      { ...plain("ArrowLeft"), modifiers: { platform: true } },
      { ...plain("ArrowLeft"), modifiers: { altGraph: true } },
      { ...plain("Dead"), modifiers: plain("x").modifiers },
      { ...plain("Process"), modifiers: plain("x").modifiers },
      { ...plain("Unidentified"), modifiers: plain("x").modifiers },
      { ...plain(""), modifiers: plain("x").modifiers },
    ]) {
      expect(terminalPaneKeyAction(unsafe, "horizontal")).toBeNull();
    }

    expect(terminalSidebarNavigation(plain("ArrowUp"))).toBe("previous");
    expect(terminalSidebarNavigation(plain("ArrowDown"))).toBe("next");
    expect(terminalSidebarNavigation(plain("Home"))).toBe("first");
    expect(terminalSidebarNavigation(plain("End"))).toBe("last");
    expect(terminalSidebarNavigation(plain("ArrowLeft"))).toBeNull();
    expect(terminalSidebarNavigation({ ...plain("ArrowDown"), isComposing: true })).toBeNull();
    expect(terminalSidebarNavigation({ ...plain("ArrowDown"), repeat: true })).toBeNull();
    expect(terminalSidebarNavigation({ ...plain("ArrowDown"), defaultPrevented: true })).toBeNull();
    expect(
      terminalSidebarNavigation({ ...plain("ArrowDown"), modifiers: { control: true } }),
    ).toBeNull();
    expect(
      terminalSidebarNavigation({ ...plain("ArrowDown"), modifiers: { platform: true } }),
    ).toBeNull();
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
