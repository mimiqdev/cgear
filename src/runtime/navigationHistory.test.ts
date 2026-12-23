import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import type { EnvironmentId, ProjectId, ThreadId, ThreadShell } from "../contracts";
import {
  createNavigationFocusMemory,
  createNavigationHistoryState,
  detectNavigationFocusHint,
  findNavigationStep,
  formatSkippedNavigationMessage,
  isEditableElementLike,
  parseNavigationHistory,
  pruneDeletedNavigationEntries,
  pruneNavigationForEnvironment,
  pushNavigationEntry,
  resolveNavigationShortcutAction,
  resolveNavigationTarget,
  serializeNavigationHistory,
  type FocusableHintElementLike,
  type NavigationTarget,
} from "./navigationHistory";
import { ClientRegistry } from "./registry";
import { saveEnvironment } from "./storage";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;
const PROJ_A1 = "proj-a1" as ProjectId;
const PROJ_A2 = "proj-a2" as ProjectId;
const PROJ_B1 = "proj-b1" as ProjectId;
const THR_A1 = "thr-a1" as ThreadId;
const THR_A2 = "thr-a2" as ThreadId;
const THR_A3 = "thr-a3" as ThreadId;
const THR_B1 = "thr-b1" as ThreadId;
const THR_B2 = "thr-b2" as ThreadId;

function makeThread(
  id: ThreadId,
  projectId: ProjectId,
  title: string,
): ThreadShell {
  const now = "2026-12-23T12:00:00Z";
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeProject(id: ProjectId, title: string) {
  const now = "2026-12-23T12:00:00Z";
  return {
    id,
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

test("pure navigation stack dedupes, truncates forward, bounds max entries, and skips deleted targets", () => {
  const t1: NavigationTarget = { environmentId: ENV_A, projectId: PROJ_A1, threadId: THR_A1 };
  const t2: NavigationTarget = { environmentId: ENV_A, projectId: PROJ_A1, threadId: THR_A2 };
  const t3: NavigationTarget = { environmentId: ENV_B, projectId: PROJ_B1, threadId: THR_B1 };
  const t4: NavigationTarget = { environmentId: ENV_B, projectId: PROJ_B1, threadId: THR_B2 };

  let state = createNavigationHistoryState(t1);
  state = pushNavigationEntry(state, t1);
  expect(state.entries.length).toBe(1);
  state = pushNavigationEntry(state, t2);
  state = pushNavigationEntry(state, t3);
  state = pushNavigationEntry(state, t4);
  expect(state.index).toBe(3);

  // When t3 is deleted and t2 is moved to PROJ_A2, going back skips t3 and normalizes t2.
  const step = findNavigationStep(
    state,
    "back",
    (entry) => {
      if (entry.environmentId === ENV_A) {
        return resolveNavigationTarget(entry, {
          shellReady: true,
          projects: [{ id: PROJ_A1 }, { id: PROJ_A2 }],
          threads: [
            { id: THR_A1, projectId: PROJ_A1 },
            { id: THR_A2, projectId: PROJ_A2 },
          ],
        });
      }
      return resolveNavigationTarget(entry, {
        shellReady: true,
        projects: [{ id: PROJ_B1 }],
        threads: [{ id: THR_B2, projectId: PROJ_B1 }],
      });
    },
    t4,
  );
  expect(step).not.toBeNull();
  expect(step?.index).toBe(1);
  expect(step?.skipped).toBe(1);
  expect(step?.skippedTargets).toEqual([t3]);
  expect(step?.entry).toEqual({ environmentId: ENV_A, projectId: PROJ_A2, threadId: THR_A2 });

  // Avoid a no-op step onto the currently displayed entry after skipping a deleted target.
  const dupState = {
    entries: [t1, t2, t3, t2],
    index: 3,
  };
  const nonDupStep = findNavigationStep(
    dupState,
    "back",
    (entry) => {
      if (entry.threadId === THR_A3 || entry.threadId === THR_B1) {
        return { status: "missing-thread", target: entry };
      }
      return { status: "valid", target: entry };
    },
    t2,
  );
  expect(nonDupStep?.index).toBe(0);
  expect(nonDupStep?.entry).toEqual(t1);
  expect(nonDupStep?.skipped).toBe(2);

  // Prune deleted targets adjusts index accurately.
  const pruned = pruneDeletedNavigationEntries(state, (entry) =>
    entry.threadId === THR_B1
      ? { status: "missing-thread", target: entry }
      : { status: "valid", target: entry },
  );
  expect(pruned.removedCount).toBe(1);
  expect(pruned.state.entries.length).toBe(3);
  expect(pruned.state.index).toBe(2);

  // Prune single environment drops only its entries.
  const envPruned = pruneNavigationForEnvironment(state, ENV_B);
  expect(envPruned.entries).toEqual([t1, t2]);
  expect(envPruned.index).toBe(1);

  // Truncate + cap.
  let capped = createNavigationHistoryState(t1);
  for (let i = 0; i < 6; i += 1) {
    capped = pushNavigationEntry(capped, i % 2 === 0 ? t2 : t1, 3);
  }
  expect(capped.entries.length).toBe(3);
  expect(capped.index).toBe(2);
});

test("pending shell snapshot stays navigable and serialization recovers safely", () => {
  const target: NavigationTarget = { environmentId: ENV_A, projectId: PROJ_A1, threadId: THR_A1 };
  expect(
    resolveNavigationTarget(target, { shellReady: false, projects: [], threads: [] }).status,
  ).toBe("pending");
  expect(resolveNavigationTarget(target, null).status).toBe("missing-environment");
  expect(
    resolveNavigationTarget(
      { environmentId: ENV_A, projectId: PROJ_A1, threadId: null },
      { shellReady: true, projects: [], threads: [] },
    ).status,
  ).toBe("missing-project");

  const original = {
    entries: [
      target,
      { environmentId: ENV_B, projectId: PROJ_B1, threadId: THR_B1 },
    ],
    index: 1,
  };
  const encoded = serializeNavigationHistory(original);
  expect(parseNavigationHistory(encoded)).toEqual(original);
  expect(parseNavigationHistory("{not-json")).toEqual({ entries: [], index: -1 });
  expect(
    parseNavigationHistory(
      JSON.stringify({
        entries: [{ bad: true }, target, { environmentId: "" }],
        index: 1,
      }),
    ),
  ).toEqual({ entries: [target], index: 0 });
  expect(formatSkippedNavigationMessage(0)).toBeNull();
  expect(formatSkippedNavigationMessage(1)).toBe("Skipped 1 deleted destination.");
  expect(formatSkippedNavigationMessage(3)).toBe("Skipped 3 deleted destinations.");
});

test("shortcut resolution and focus memory respect dialogs, overlays, and editables", () => {
  const baseCtx = {
    dialogOpen: false,
    overlayOpen: false,
    citationEditorOpen: false,
    isEditable: false,
  };
  expect(resolveNavigationShortcutAction({ metaKey: true, key: "[" }, baseCtx)).toBe("back");
  expect(resolveNavigationShortcutAction({ ctrlKey: true, key: "]" }, baseCtx)).toBe("forward");
  expect(resolveNavigationShortcutAction({ altKey: true, key: "ArrowLeft" }, baseCtx)).toBe("back");
  expect(resolveNavigationShortcutAction({ altKey: true, key: "ArrowRight" }, baseCtx)).toBe("forward");

  // Alt+Arrow stays free for word navigation inside editable inputs.
  expect(
    resolveNavigationShortcutAction(
      { altKey: true, key: "ArrowLeft" },
      { ...baseCtx, isEditable: true },
    ),
  ).toBeNull();
  // Mod+[/] still works in editables when no modal blocks it.
  expect(
    resolveNavigationShortcutAction(
      { metaKey: true, key: "[" },
      { ...baseCtx, isEditable: true },
    ),
  ).toBe("back");
  // Blocked when dialogs, overlays, citation editor, shift, or defaultPrevented.
  expect(
    resolveNavigationShortcutAction({ metaKey: true, key: "[" }, { ...baseCtx, dialogOpen: true }),
  ).toBeNull();
  expect(
    resolveNavigationShortcutAction({ altKey: true, key: "ArrowLeft" }, { ...baseCtx, overlayOpen: true }),
  ).toBeNull();
  expect(
    resolveNavigationShortcutAction({ metaKey: true, key: "]" }, { ...baseCtx, citationEditorOpen: true }),
  ).toBeNull();
  expect(
    resolveNavigationShortcutAction({ metaKey: true, shiftKey: true, key: "[" }, baseCtx),
  ).toBeNull();
  expect(
    resolveNavigationShortcutAction({ metaKey: true, key: "[", defaultPrevented: true }, baseCtx),
  ).toBeNull();

  // Focus hint detection and bounded LRU memory.
  const inputEl: FocusableHintElementLike = {
    tagName: "TEXTAREA",
    getAttribute: (name) => (name === "data-testid" ? "composer-input" : null),
    parentElement: null,
  };
  expect(isEditableElementLike(inputEl)).toBe(true);
  expect(detectNavigationFocusHint(inputEl)).toEqual({
    area: "composer",
    testId: "composer-input",
  });

  const panelParent: FocusableHintElementLike = {
    tagName: "DIV",
    getAttribute: (name) => (name === "data-testid" ? "workspace-inspector-panel" : null),
    parentElement: null,
  };
  const nestedBtn: FocusableHintElementLike = {
    tagName: "BUTTON",
    getAttribute: (name) => (name === "data-testid" ? "inspector-tab-files" : null),
    parentElement: panelParent,
  };
  expect(detectNavigationFocusHint(nestedBtn)).toEqual({
    area: "inspector",
    testId: "inspector-tab-files",
  });

  const memory = createNavigationFocusMemory(2);
  const t1: NavigationTarget = { environmentId: ENV_A, projectId: PROJ_A1, threadId: THR_A1 };
  const t2: NavigationTarget = { environmentId: ENV_A, projectId: PROJ_A1, threadId: THR_A2 };
  const t3: NavigationTarget = { environmentId: ENV_B, projectId: PROJ_B1, threadId: THR_B1 };
  memory.remember(t1, { area: "composer", testId: "composer-input" });
  memory.remember(t2, { area: "inspector", testId: "inspector-tab-files" });
  memory.remember(t3, { area: "sidebar", testId: "sidebar-nav-back" });
  expect(memory.get(t1)).toBeNull();
  expect(memory.get(t2)).toEqual({ area: "inspector", testId: "inspector-tab-files" });
  memory.deleteEnvironment(ENV_B);
  expect(memory.get(t3)).toBeNull();
});

test("ClientRegistry navigates across environments, skips deleted threads/projects, and restores surviving history on forget", async () => {
  await Storage.clear();
  await saveEnvironment({
    environmentId: ENV_A,
    displayName: "Env A",
    host: "127.0.0.1",
    port: 7391,
    useTls: false,
    sessionId: "sess-a",
    token: "tok-a",
    maxRuntimeMode: "full-access",
  });
  await saveEnvironment({
    environmentId: ENV_B,
    displayName: "Env B",
    host: "127.0.0.1",
    port: 7392,
    useTls: false,
    sessionId: "sess-b",
    token: "tok-b",
    maxRuntimeMode: "full-access",
  });

  const registry = new ClientRegistry();
  await registry.init();
  const storeA = registry.getStore(ENV_A)!;
  const storeB = registry.getStore(ENV_B)!;

  storeA.applyShellMessage({
    type: "snapshot",
    seq: 1,
    projects: [makeProject(PROJ_A1, "Alpha 1"), makeProject(PROJ_A2, "Alpha 2")],
    threads: [
      makeThread(THR_A1, PROJ_A1, "A1"),
      makeThread(THR_A2, PROJ_A1, "A2"),
      makeThread(THR_A3, PROJ_A2, "A3"),
    ],
  });
  storeB.applyShellMessage({
    type: "snapshot",
    seq: 1,
    projects: [makeProject(PROJ_B1, "Beta 1")],
    threads: [makeThread(THR_B1, PROJ_B1, "B1"), makeThread(THR_B2, PROJ_B1, "B2")],
  });

  registry.selectEnvironmentProjectThread(ENV_A, PROJ_A1, THR_A1);
  registry.selectEnvironmentProjectThread(ENV_A, PROJ_A1, THR_A2);
  registry.selectEnvironmentProjectThread(ENV_B, PROJ_B1, THR_B1);
  registry.selectEnvironmentProjectThread(ENV_B, PROJ_B1, THR_B2);

  // Delete THR_B1 (in Env B) and PROJ_A2 (with THR_A3) — deleting THR_B1 must be skipped cleanly.
  storeB.applyShellMessage({ type: "threadRemoved", seq: 2, threadId: THR_B1 });
  expect(registry.getNavigationEntryAt("back")).toEqual({
    environmentId: ENV_A,
    projectId: PROJ_A1,
    threadId: THR_A2,
  });

  expect(registry.goBack()).toBe(true);
  expect(registry.activeEnvironmentId()).toBe(ENV_A);
  expect(registry.activeProjectId()).toBe(PROJ_A1);
  expect(registry.activeThreadId()).toBe(THR_A2);
  expect(registry.lastNavigationEvent()?.skipped).toBe(1);
  expect(registry.lastNavigationEvent()?.skippedTargets).toEqual([
    { environmentId: ENV_B, projectId: PROJ_B1, threadId: THR_B1 },
  ]);

  // Forward skips deleted THR_B1 and returns to THR_B2 in Env B.
  expect(registry.goForward()).toBe(true);
  expect(registry.activeEnvironmentId()).toBe(ENV_B);
  expect(registry.activeThreadId()).toBe(THR_B2);
  expect(registry.lastNavigationEvent()?.skipped).toBe(1);

  // Delete remaining THR_B2 and verify canGoForward is false when nothing navigable lies ahead.
  registry.selectEnvironmentProjectThread(ENV_A, PROJ_A1, THR_A1);
  registry.selectEnvironmentProjectThread(ENV_A, PROJ_A2, THR_A3);
  storeA.applyShellMessage({ type: "projectRemoved", seq: 2, projectId: PROJ_A2 });
  expect(registry.canGoForward()).toBe(false);
  expect(registry.goBack()).toBe(true);
  expect(registry.activeEnvironmentId()).toBe(ENV_A);
  expect(registry.activeThreadId()).toBe(THR_A1);
  expect(registry.canGoForward()).toBe(false);

  // Explicitly prune deleted targets removes the dead entries cleanly.
  const prunedCount = registry.pruneDeletedNavigationTargets();
  expect(prunedCount).toBeGreaterThanOrEqual(2);

  // Cross-environment forget restores the surviving history entry instead of blanking to (env, null, null).
  registry.selectEnvironmentProjectThread(ENV_B, PROJ_B1, THR_B2);
  expect(registry.activeEnvironmentId()).toBe(ENV_B);
  expect(registry.activeThreadId()).toBe(THR_B2);

  await registry.forgetEnvironment(ENV_B);
  expect(registry.activeEnvironmentId()).toBe(ENV_A);
  expect(registry.activeProjectId()).toBe(PROJ_A1);
  expect(registry.activeThreadId()).toBe(THR_A1);
  expect(registry.lastNavigationEvent()?.to.environmentId).toBe(ENV_A);

  await registry.forgetEnvironment(ENV_A);
  expect(registry.canGoBack()).toBe(false);
  expect(registry.canGoForward()).toBe(false);
  expect(registry.lastNavigationEvent()).toBeNull();
});
