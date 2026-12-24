import { expect, test } from "nsh/test";

import {
  activeSubmenuView,
  buildCommandPaletteItems,
  createPaletteSearchState,
  effectiveSearchQuery,
  foldSearchQuery,
  isActionsOnlyQuery,
  reducePaletteSearchState,
  scoreSearchTerms,
  splitCommandKeywords,
  type CommandPaletteAdapterEntry,
} from "./commandPaletteLogic";

interface SampleEntry extends CommandPaletteAdapterEntry {
  readonly actionTag: string;
}

test("splitCommandKeywords deduplicates tokens across multiple inputs", () => {
  expect(
    splitCommandKeywords("theme dark  light", null, undefined, "dark system  theme", ""),
  ).toEqual(["theme", "dark", "light", "system"]);
  expect(splitCommandKeywords(null, undefined, "   ")).toEqual([]);
});

test("buildCommandPaletteItems maps entries to native CommandItem shape and deduplicates ids", () => {
  const entries: SampleEntry[] = [
    {
      id: "action:disabled",
      label: "Disabled action",
      group: "Quick actions",
      disabled: true,
      actionTag: "d",
    },
    {
      id: "thread:1",
      label: "Fix layout",
      keywords: ["studio", "main"],
      group: "Threads (1)",
      checked: true,
      actionTag: "t1",
    },
    {
      id: "thread:1",
      label: "Duplicate id ignored",
      group: "Threads (1)",
      actionTag: "dup",
    },
    {
      id: "action:settings",
      label: "Open Settings",
      keywords: ["preferences"],
      group: "Quick actions",
      shortcut: "mod+,",
      actionTag: "settings",
    },
  ];

  const mapped = buildCommandPaletteItems(entries);
  expect(mapped.firstEnabledId).toBe("thread:1");
  expect(mapped.items).toEqual([
    {
      id: "action:disabled",
      label: "Disabled action",
      group: "Quick actions",
      disabled: true,
    },
    {
      id: "thread:1",
      label: "Fix layout",
      keywords: ["studio", "main"],
      group: "Threads (1)",
      checked: true,
    },
    {
      id: "action:settings",
      label: "Open Settings",
      keywords: ["preferences"],
      group: "Quick actions",
      shortcut: "mod+,",
    },
  ]);
  expect(mapped.byId.get("thread:1")?.actionTag).toBe("t1");
  expect(mapped.byId.get("action:settings")?.actionTag).toBe("settings");
  expect(mapped.byId.size).toBe(3);
});

test("buildCommandPaletteItems returns null firstEnabledId when empty or all disabled", () => {
  expect(buildCommandPaletteItems([]).firstEnabledId).toBeNull();
  expect(
    buildCommandPaletteItems([
      { id: "a", label: "A", disabled: true },
      { id: "b", label: "B", disabled: true },
    ]).firstEnabledId,
  ).toBeNull();
});

test("palette search state handles actions-only prefix, folding, and submenu stack", () => {
  expect(isActionsOnlyQuery(">theme")).toBe(true);
  expect(effectiveSearchQuery(">theme")).toBe("theme");
  expect(isActionsOnlyQuery("theme")).toBe(false);
  expect(foldSearchQuery("  Café   Menu ")).toBe("cafe menu");

  const prefix = scoreSearchTerms("open", "Open Settings");
  const subseq = scoreSearchTerms("oset", "Open Settings");
  expect(prefix).not.toBeNull();
  expect(subseq).not.toBeNull();
  expect(prefix!.quality).toBeGreaterThan(subseq!.quality);

  let state = createPaletteSearchState("theme");
  state = reducePaletteSearchState(state, {
    type: "push",
    view: { id: "change-theme", title: "Change theme" },
  });
  expect(activeSubmenuView(state)?.id).toBe("change-theme");
  expect(state.query).toBe("");
  state = reducePaletteSearchState(state, { type: "query", query: "dark" });
  expect(state.query).toBe("dark");
  state = reducePaletteSearchState(state, { type: "back" });
  expect(activeSubmenuView(state)).toBeNull();
  expect(state.query).toBe("theme");
});
