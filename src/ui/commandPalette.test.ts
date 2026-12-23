import { expect, test } from "nsh/test";

import type { EnvironmentId, ProjectId, ThreadId, ThreadShell } from "../contracts";
import {
  CrossEnvMessageSearchCoordinator,
  activeSubmenuView,
  applyShownOrder,
  attributeSearchHits,
  buildNestedSearchSuggestions,
  buildPaletteSettingsItems,
  clampEnabledIndex,
  createKeystrokeDeduper,
  createPaletteSearchState,
  foldSearchQuery,
  formatMessageSectionLabel,
  getThreadActionAvailability,
  isActionsOnlyQuery,
  isMessagePhraseMatch,
  nextEnabledRowIndex,
  nextShownOrder,
  reducePaletteSearchState,
  resolveCommandShortcutLabel,
  resolveMessageSearchTargets,
  restoreFocusTarget,
  scoreSearchTerms,
  shouldRestoreFocusOnClose,
} from "./commandPalette";
import { buildEffectiveKeybindingRules } from "./keybindings";

function makeThread(overrides: Partial<ThreadShell> = {}): ThreadShell {
  return {
    id: (overrides.id ?? "thr-1") as ThreadId,
    projectId: (overrides.projectId ?? "proj-1") as ProjectId,
    title: overrides.title ?? "Sample thread",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      rootThreadId: (overrides.id ?? "thr-1") as ThreadId,
      relationshipToParent: null,
    },
    status: overrides.status ?? "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:01:00Z",
    archivedAt: overrides.archivedAt ?? null,
    pinnedAt: overrides.pinnedAt,
    workspace: overrides.workspace,
  };
}

test("foldSearchQuery normalizes diacritics, casing, and whitespace", () => {
  expect(foldSearchQuery("  Café   Résumé\tMode ")).toBe("cafe resume mode");
  expect(isActionsOnlyQuery(">pin")).toBe(true);
  expect(isActionsOnlyQuery("pin")).toBe(false);
});

test("scoreSearchTerms ranks exact > prefix > word-start > substring > combined > subsequence", () => {
  const exact = scoreSearchTerms("theme", "Theme")!;
  const prefix = scoreSearchTerms("theme", "Theme picker")!;
  const wordStart = scoreSearchTerms("theme", "Change theme")!;
  const substring = scoreSearchTerms("theme", "Rethemed")!;
  const combined = scoreSearchTerms("theme dark", "Appearance", "dark mode theme")!;
  const subseq = scoreSearchTerms("thm", "Theme")!;

  expect(exact.wholeName).toBe(true);
  expect(exact.quality).toBeGreaterThan(prefix.quality);
  expect(prefix.quality).toBeGreaterThan(wordStart.quality);
  expect(wordStart.quality).toBeGreaterThan(substring.quality);
  expect(substring.quality).toBeGreaterThan(combined.quality);
  expect(combined.quality).toBeGreaterThan(subseq.quality);
  expect(scoreSearchTerms("zzz", "Theme", "appearance")).toBe(null);
});

test("reducePaletteSearchState pushes submenus and restores parent query on back", () => {
  let state = createPaletteSearchState("theme");
  state = reducePaletteSearchState(state, {
    type: "push",
    view: { id: "change-theme", title: "Change theme" },
  });
  expect(state.query).toBe("");
  expect(activeSubmenuView(state)?.id).toBe("change-theme");

  state = reducePaletteSearchState(state, { type: "query", query: "dark" });
  state = reducePaletteSearchState(state, {
    type: "push",
    view: { id: "nested", title: "Nested", initialQuery: "init" },
  });
  expect(state.query).toBe("init");
  expect(state.views.length).toBe(2);

  state = reducePaletteSearchState(state, { type: "back" });
  expect(state.query).toBe("dark");
  expect(activeSubmenuView(state)?.id).toBe("change-theme");

  state = reducePaletteSearchState(state, { type: "back" });
  expect(state.query).toBe("theme");
  expect(activeSubmenuView(state)).toBe(null);
});

test("buildNestedSearchSuggestions flattens children without flooding on parent stem", () => {
  const parents = [
    {
      key: "change-theme",
      title: "Change theme",
      children: [
        {
          key: "dark",
          title: "Dark",
          detail: "Always dark",
          keywords: "theme appearance dark",
          disabled: false,
          run: () => {},
        },
        {
          key: "light",
          title: "Light",
          detail: "Always light",
          keywords: "theme appearance light",
          disabled: false,
          run: () => {},
        },
      ],
    },
    {
      key: "new-thread-in",
      title: "New thread in…",
      children: [
        {
          key: "proj-acme",
          title: "Acme",
          detail: "Alpha",
          keywords: "acme alpha",
          disabled: false,
          run: () => {},
        },
      ],
    },
  ];

  // Query naming only the parent submenu stem should not list every child.
  expect(buildNestedSearchSuggestions(parents, "change th", new Set())).toEqual([]);
  expect(buildNestedSearchSuggestions(parents, "new thread", new Set())).toEqual([]);

  // Specific child query returns flattened row with prefix/name split.
  const darkHits = buildNestedSearchSuggestions(parents, "dark", new Set());
  expect(darkHits.length).toBe(1);
  expect(darkHits[0]!.prefix).toBe("Change theme: ");
  expect(darkHits[0]!.name).toBe("Dark");

  const acmeHits = buildNestedSearchSuggestions(parents, "acme", new Set());
  expect(acmeHits.length).toBe(1);
  expect(acmeHits[0]!.title).toBe("New thread in Acme");

  // Duplicate top-level titles are skipped.
  expect(
    buildNestedSearchSuggestions(parents, "dark", new Set(["Change theme: Dark"])),
  ).toEqual([]);
});

test("buildPaletteSettingsItems respects environment availability and ranks exact titles", () => {
  const withoutEnv = buildPaletteSettingsItems("runtime mode", false);
  expect(withoutEnv.some((item) => item.id === "default-runtime-mode")).toBe(false);

  const withEnv = buildPaletteSettingsItems("runtime mode", true);
  expect(withEnv[0]!.id).toBe("default-runtime-mode");
  expect(withEnv[0]!.scopeLabel).toBe("Environment");

  const themeHits = buildPaletteSettingsItems("theme", false);
  expect(themeHits[0]!.id).toBe("theme");
  expect(themeHits[0]!.scopeLabel).toBe("Device");
});

test("CrossEnvMessageSearchCoordinator attributes hits per env, isolates failures, and drops stale responses", () => {
  const coordinator = new CrossEnvMessageSearchCoordinator();
  const targets = resolveMessageSearchTargets([
    { environmentId: "env-a" as EnvironmentId, environmentName: "Alpha", connectionState: "connected" },
    { environmentId: "env-b" as EnvironmentId, environmentName: "Beta", connectionState: "connected" },
    { environmentId: "env-c" as EnvironmentId, environmentName: "Gamma", connectionState: "disconnected" },
  ]);
  expect(targets.connected.length).toBe(2);
  expect(targets.offline.length).toBe(1);

  const gen1 = coordinator.begin("deploy key", targets);
  expect(gen1.snapshot.loading).toBe(true);
  expect(gen1.snapshot.offlineCount).toBe(1);

  // Start a newer query before gen1 resolves — gen1 signals must abort and late results must be dropped.
  const gen2 = coordinator.begin("deploy", targets);
  expect(gen1.targets[0]!.signal.aborted).toBe(true);
  expect(gen1.targets[1]!.signal.aborted).toBe(true);

  const stale = coordinator.recordSuccess(
    gen1.generation,
    gen1.query,
    "env-a" as EnvironmentId,
    "Alpha",
    [
      {
        threadId: "thr-stale" as ThreadId,
        projectId: "proj-1" as ProjectId,
        threadTitle: "Stale hit",
        snippet: "old deploy key",
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ],
    gen1.targets[0]!.signal,
  );
  expect(stale).toBe(null);

  // env-a succeeds with phrase match, env-b fails — env-a's hit MUST survive.
  const afterA = coordinator.recordSuccess(
    gen2.generation,
    gen2.query,
    "env-a" as EnvironmentId,
    "Alpha",
    [
      {
        threadId: "thr-alpha" as ThreadId,
        projectId: "proj-a" as ProjectId,
        threadTitle: "Alpha deploy",
        itemId: "item-1",
        snippet: "Rotate deploy certificate today",
        updatedAt: "2026-12-02T00:00:00Z",
      },
    ],
    gen2.targets[0]!.signal,
  )!;
  expect(afterA.hits.length).toBe(1);
  expect(afterA.hits[0]!.environmentId).toBe("env-a");
  expect(afterA.hits[0]!.environmentName).toBe("Alpha");
  expect(afterA.loading).toBe(true);

  const afterBError = coordinator.recordError(
    gen2.generation,
    gen2.query,
    "env-b" as EnvironmentId,
    "Beta",
    "timeout",
    gen2.targets[1]!.signal,
  )!;
  expect(afterBError.settled).toBe(true);
  expect(afterBError.failedCount).toBe(1);
  expect(afterBError.offlineCount).toBe(1);
  expect(afterBError.hits.length).toBe(1);
  expect(afterBError.hits[0]!.threadId).toBe("thr-alpha");
  expect(
    formatMessageSectionLabel({
      query: "deploy",
      count: afterBError.hits.length,
      loading: afterBError.loading,
      failedCount: afterBError.failedCount,
      offlineCount: afterBError.offlineCount,
      envCount: 3,
    }),
  ).toBe("Messages (1 · 1 failed · 1 offline)");

  // Cancel invalidates gen2 as well.
  coordinator.cancel();
  expect(
    coordinator.recordSuccess(
      gen2.generation,
      gen2.query,
      "env-b" as EnvironmentId,
      "Beta",
      [],
    ),
  ).toBe(null);
});

test("attributeSearchHits detects phrase matches and nextShownOrder locks order on interaction", () => {
  expect(isMessagePhraseMatch("exact phrase", "contains an Exact Phrase here")).toBe(true);
  const hitsA = attributeSearchHits("env-a" as EnvironmentId, "Alpha", "build", [
    {
      threadId: "t1" as ThreadId,
      projectId: "p1" as ProjectId,
      threadTitle: "One",
      snippet: "build succeeded",
      updatedAt: "2026-12-01T00:00:00Z",
    },
    {
      threadId: "t1" as ThreadId,
      projectId: "p1" as ProjectId,
      threadTitle: "One duplicate",
      snippet: "build duplicate",
      updatedAt: "2026-12-02T00:00:00Z",
    },
  ]);
  expect(hitsA.length).toBe(1);

  const initial = nextShownOrder(null, "build", ["k-a", "k-b"], true);
  // Slower env introduces k-0 which would rank higher; lock keeps k-a, k-b first and appends k-0.
  const locked = nextShownOrder(initial, "build", ["k-0", "k-a", "k-b"], true);
  expect(locked.keys).toEqual(["k-a", "k-b", "k-0"]);

  const ordered = applyShownOrder(
    [
      { ...hitsA[0]!, key: "k-0" },
      { ...hitsA[0]!, key: "k-a" },
      { ...hitsA[0]!, key: "k-b" },
    ],
    locked,
  );
  expect(ordered.map((h) => h.key)).toEqual(["k-a", "k-b", "k-0"]);
});

test("navigation helpers skip disabled rows and handle all-disabled lists", () => {
  const rows = [
    { key: "r0", disabled: true },
    { key: "r1", disabled: false },
    { key: "r2", disabled: true },
    { key: "r3", disabled: false },
  ];
  expect(clampEnabledIndex(rows, 0)).toBe(1);
  expect(nextEnabledRowIndex(rows, 1, 1)).toBe(3);
  expect(nextEnabledRowIndex(rows, 3, 1)).toBe(1);
  expect(nextEnabledRowIndex(rows, 1, -1)).toBe(3);
  expect(nextEnabledRowIndex([{ key: "only", disabled: true }], 0, 1)).toBe(-1);
});

test("createKeystrokeDeduper blocks double-fires for the same key press", async () => {
  const deduper = createKeystrokeDeduper();
  const sharedEvent = { key: "ArrowDown" };
  expect(deduper.shouldHandle("ArrowDown", sharedEvent)).toBe(true);
  expect(deduper.shouldHandle("ArrowDown", sharedEvent)).toBe(false);
  expect(deduper.shouldHandle("ArrowDown", { key: "ArrowDown" })).toBe(false);
  expect(deduper.shouldHandle("ArrowUp", { key: "ArrowUp" })).toBe(true);

  await Promise.resolve();
  expect(deduper.shouldHandle("ArrowDown", { key: "ArrowDown" })).toBe(true);
});

test("getThreadActionAvailability reflects running, branch, disconnected, and busy states", () => {
  expect(
    getThreadActionAvailability({ thread: null, connected: true, busy: false }).canPin,
  ).toBe(false);

  const runningNoBranch = makeThread({ status: "running" });
  const runningAvail = getThreadActionAvailability({
    thread: runningNoBranch,
    connected: true,
    busy: false,
  });
  expect(runningAvail.canPin).toBe(true);
  expect(runningAvail.canDelete).toBe(false);
  expect(runningAvail.canCopyBranch).toBe(false);
  expect(runningAvail.deleteDisabledReason).toContain("Stop the running thread");

  const idleWithBranch = makeThread({
    status: "idle",
    pinnedAt: "2026-12-01T00:00:00Z",
    archivedAt: "2026-12-01T00:00:00Z",
    workspace: {
      mode: "worktree",
      backend: "git-worktree",
      rootPath: "/tmp/wt",
      branch: "feat/palette",
    },
  });
  const idleAvail = getThreadActionAvailability({
    thread: idleWithBranch,
    connected: true,
    busy: false,
  });
  expect(idleAvail.isPinned).toBe(true);
  expect(idleAvail.isArchived).toBe(true);
  expect(idleAvail.canDelete).toBe(true);
  expect(idleAvail.canCopyBranch).toBe(true);
  expect(idleAvail.branch).toBe("feat/palette");

  const offlineAvail = getThreadActionAvailability({
    thread: idleWithBranch,
    connected: false,
    busy: false,
  });
  expect(offlineAvail.canPin).toBe(false);
  expect(offlineAvail.canCopyId).toBe(true);
});

test("resolveCommandShortcutLabel prefers custom A12 bindings and ignores unassigned", () => {
  const rules = buildEffectiveKeybindingRules(
    {
      "settings.toggle": { key: "mod+shift+o", when: "always" },
      "commandPalette.toggle": { key: "", when: "always" },
    },
    "linux",
  );
  expect(resolveCommandShortcutLabel(rules, "settings.toggle", "linux")).toBe("Ctrl+Shift+O");
  expect(resolveCommandShortcutLabel(rules, "commandPalette.toggle", "linux")).toBe(null);
});

test("focus restoration respects suppressFocusRestore and disconnected targets", () => {
  let focused = 0;
  expect(shouldRestoreFocusOnClose({ suppressFocusRestore: true, hasTarget: true })).toBe(false);
  expect(shouldRestoreFocusOnClose({ suppressFocusRestore: false, hasTarget: true })).toBe(true);
  expect(restoreFocusTarget({ isConnected: false, focus: () => { focused += 1; } })).toBe(false);
  expect(restoreFocusTarget({ isConnected: true, focus: () => { focused += 1; } })).toBe(true);
  expect(focused).toBe(1);
});
