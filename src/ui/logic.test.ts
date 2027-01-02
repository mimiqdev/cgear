import { manualRoute } from "../runtime/routes";
import { expect, test } from "nsh/test";

import type { ProviderModelInfo, ThreadShell, TurnItem } from "../contracts";
import type { SavedEnvironment } from "../runtime";
import { EnvironmentStore, RpcHttpError } from "../runtime";
import {
  MAX_HANDOFF_BUNDLE_BYTES,
  buildThreadTreeRows,
  canForkAsSideChat,
  checkpointStatusMeta,
  classifyDiffLines,
  classifyNonUserTimelineMessage,
  decodeModelValue,
  describeError,
  describePairingError,
  effectiveRuntimeModeCeiling,
  encodeModelValue,
  findModelInfo,
  formatLimitRecoveryNotice,
  isThreadUnreadEffective,
  modelsForInstance,
  formatBytes,
  formatPayload,
  handoffModeLabel,
  handoffStatusMeta,
  isQuestionRequest,
  modelSelectItems,
  parsePairingPayload,
  resolvePiModelSelection,
  resolveQueuedRunModelDisplay,
  runtimeModeAllowed,
  shortCommit,
  stripAnsi,
  thinkingLevelsForModel,
  primaryEffortOption,
  currentEffortValue,
  vcsChangeStatusLabel,
  vcsChangeStatusTone,
  vcsEntryRows,
  withThinkingLevel,
  defaultThinkingForModel,
  currentThinkingLevel,
} from "./logic";
import {
  buildThreadGroupPayload,
  collectExistingThreadGroups,
  filterThreadGroups,
  normalizeThreadGroupName,
  resolveThreadGroupColorPreset,
  resolveThreadGroupIcon,
} from "./ThreadGroupDialog";
import {
  buildEffectiveSnoozedKeySet,
  computeSidebarFilterCounts,
  resolveEffectiveSnoozedUntil,
} from "./sidebarSnooze";
import { canSwitchThreadWorkspaceMode } from "./branchToolbarLogic";
import { canSteerQueuedRun } from "./composerQueue";
import { summarizeWorkGroup } from "./Timeline";

const iso = "2026-01-01T10:00:00Z";

function thread(overrides: Partial<ThreadShell> & { id: string; title: string }): ThreadShell {
  return {
    projectId: "p1",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: iso,
    updatedAt: iso,
    archivedAt: null,
    ...overrides,
  };
}

test("thread tree rows nest child delegations and filter search/archived", () => {
  const parent = thread({ id: "t1", title: "Parent" });
  const child = thread({
    id: "t2",
    title: "Child",
    updatedAt: "2026-01-01T10:05:00Z",
    lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" },
  });
  const archived = thread({ id: "t3", title: "Archived", archivedAt: iso });
  const other = thread({ id: "t4", title: "Other" });

  const all = buildThreadTreeRows([parent, child, archived, other], "", false);
  expect(all.map((row) => [row.thread.id, row.depth])).toEqual([
    ["t1", 0],
    ["t2", 1],
    ["t4", 0],
  ]);

  const withArchived = buildThreadTreeRows([parent, child, archived, other], "", true);
  expect(withArchived.some((row) => row.thread.id === "t3")).toBe(true);

  const search = buildThreadTreeRows([parent, child, other], "child", false);
  expect(search.map((row) => [row.thread.id, row.depth])).toEqual([
    ["t1", 0],
    ["t2", 1],
  ]);
});

test("model and thinking helpers preserve selections safely", () => {
  const encoded = encodeModelValue("pi", "acme/model-a");
  expect(decodeModelValue(encoded)).toEqual({ instanceId: "pi", model: "acme/model-a" });
  expect(decodeModelValue("not-json")).toBeNull();

  const model: ProviderModelInfo = {
    id: "acme/model-a",
    label: "Model A",
    options: [
      {
        id: "thinking",
        values: ["off", "high", "xhigh"],
        default: "high",
      },
    ],
  };
  expect(thinkingLevelsForModel(model)).toEqual(["off", "high", "xhigh"]);
  expect(defaultThinkingForModel(model)).toBe("high");
  expect(thinkingLevelsForModel({ id: "plain", options: [] })).toEqual([]);
  expect(thinkingLevelsForModel(null)).toBeNull();
  expect(primaryEffortOption(null)).toBeNull();
  expect(currentEffortValue(null, { instanceId: "pi", model: "unknown-model" })).toBeNull();
  expect(currentEffortValue(model, { instanceId: "custom-instance", model: "acme/model-a" })).toEqual({
    optionId: "thinking",
    label: "Thinking",
    value: "high",
    values: ["off", "high", "xhigh"],
  });

  const base = { instanceId: "pi", model: "acme/model-a" };
  expect(currentThinkingLevel(base)).toBe("off");
  const updated = withThinkingLevel(base, "xhigh");
  expect(currentThinkingLevel(updated)).toBe("xhigh");
  expect(
    withThinkingLevel(updated, "high").options?.filter((entry) => entry.id === "thinking").length,
  ).toBe(1);

  const items = modelSelectItems(null, base);
  expect(items.length).toBe(1);
  expect(decodeModelValue(items[0]?.value ?? "")).toEqual(base);
});

test("runtime mode ceiling and status helpers", () => {
  const saved = {
    environmentId: "env-1",
    displayName: "Host",
    routes: [manualRoute("http://127.0.0.1:7319")],
    host: "127.0.0.1",
    port: 7319,
    useTls: false,
    sessionId: "s1",
    token: "t",
    maxRuntimeMode: "auto",
  } satisfies SavedEnvironment;
  const parent = thread({ id: "t1", title: "Parent", runtimeMode: "auto-accept-edits" });
  const child = thread({
    id: "t2",
    title: "Child",
    runtimeMode: "full-access",
    lineage: { parentThreadId: "t1", relationshipToParent: "subagent", rootThreadId: "t1" },
  });
  expect(effectiveRuntimeModeCeiling(saved, child, [parent, child])).toBe("auto-accept-edits");
  expect(effectiveRuntimeModeCeiling(saved, parent, [parent])).toBe("auto");
  expect(runtimeModeAllowed("approval-required", "auto")).toBe(true);
  expect(runtimeModeAllowed("full-access", "auto")).toBe(false);
});

test("pairing errors and payloads are explained clearly", () => {
  const inviteError = new RpcHttpError(401, "invite expired", {
    code: "invalid_invite",
    message: "invite expired",
    retryable: false,
  });
  expect(describePairingError(inviteError, "127.0.0.1", "7319", false)).toContain(
    "Pairing was rejected",
  );
  const notFound = new RpcHttpError(404, "not found", null);
  expect(describePairingError(notFound, "10.0.0.2", "7319", true)).toContain(
    "No pairing endpoint",
  );
  expect(describePairingError(new Error("fetch failed"), "10.0.0.2", "7319", false)).toContain(
    "Cannot reach cgear-server",
  );
  expect(describePairingError(new Error("Pairing code is required."), "127.0.0.1", "7319", false)).toBe(
    "Pairing code is required.",
  );
  expect(describeError(new Error("boom"))).toBe("boom");
  expect(formatPayload({ command: "ls" })).toContain('"command": "ls"');
  expect(formatPayload("x".repeat(20_000))).toContain("truncated");
});

test("question request detection covers user-input and structured questions", () => {
  expect(
    isQuestionRequest({
      id: "r1",
      threadId: "t1",
      runId: null,
      kind: "user-input",
      status: "pending",
      createdAt: iso,
      resolvedAt: null,
    }),
  ).toBe(true);
  expect(
    isQuestionRequest({
      id: "r2",
      threadId: "t1",
      runId: null,
      kind: "mcp-elicitation",
      status: "pending",
      createdAt: iso,
      resolvedAt: null,
    }),
  ).toBe(true);
  expect(
    isQuestionRequest({
      id: "r3",
      threadId: "t1",
      runId: null,
      kind: "command",
      status: "pending",
      createdAt: iso,
      resolvedAt: null,
    }),
  ).toBe(false);
});

test("VCS, diff, checkpoint, bundle, and handoff helpers format workspace state", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1536)).toBe("1.5 KiB");
  expect(formatBytes(MAX_HANDOFF_BUNDLE_BYTES)).toBe("50 MiB");
  expect(shortCommit("abcdef1234567890")).toBe("abcdef12");
  expect(shortCommit(undefined)).toBe("—");

  expect(vcsChangeStatusLabel("modified")).toBe("Modified");
  expect(vcsChangeStatusTone("conflicted")).toBe("danger");
  expect(checkpointStatusMeta("captured")).toEqual({ label: "Captured", tone: "success" });
  expect(checkpointStatusMeta("pending")).toEqual({ label: "Pending", tone: "warning" });
  expect(handoffStatusMeta("released")).toEqual({ label: "Released", tone: "warning" });
  expect(handoffModeLabel("conversation-only")).toBe("Conversation only");

  const rows = vcsEntryRows({
    rootPath: "/tmp/p",
    branch: "main",
    headCommit: "abcdef",
    hasPrimaryRemote: true, isDefaultRef: true, hasUpstream: true, upstreamRef: "origin/main", aheadOfDefaultCount: 0,
    ahead: 1,
    behind: 2,
    entries: [
      { path: "a.ts", staged: true, unstaged: true, status: "modified" },
      { path: "b.ts", staged: false, unstaged: true, status: "untracked" },
      { path: "c.ts", staged: true, unstaged: false, status: "added" },
    ],
  });
  expect(rows.map((row) => [row.key, row.staged])).toEqual([
    ["unstaged:a.ts", false],
    ["staged:a.ts", true],
    ["unstaged:b.ts", false],
    ["staged:c.ts", true],
  ]);

  const lines = classifyDiffLines(
    "diff --git a/a.ts b/a.ts\nindex 1..2\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n same\n",
  );
  expect(lines.map((line) => line.kind)).toEqual([
    "meta",
    "meta",
    "meta",
    "meta",
    "hunk",
    "del",
    "add",
    "context",
  ]);

  expect(stripAnsi("\u001b[31mred\u001b[0m normal")).toBe("red normal");
});

test("composer model lookup is scoped to the selected instance and respects empty catalogs", () => {
  const store = new EnvironmentStore("catalog-test");
  store.setModels("one", [{ id: "shared", label: "One" }]);
  store.setModels("two", [{ id: "shared", label: "Two" }]);
  expect(findModelInfo(store, "two", "shared")?.label).toBe("Two");
  store.setModels("two", []);
  expect(findModelInfo(store, "two", "shared")).toBeNull();
  store.setProviders([]);
  expect(modelsForInstance(store, "one")).toEqual([]);
});

test("parsePairingPayload extracts code, serverPublicKey, and endpoint fields from JSON", () => {
  expect(parsePairingPayload("PLAIN-CODE")).toBeNull();
  expect(parsePairingPayload("{not-json")).toBeNull();
  expect(
    parsePairingPayload(
      JSON.stringify({
        code: " INV-123 ",
        serverPublicKey: " KEY-XYZ ",
        host: "192.168.1.10",
        port: 7319,
        useTls: true,
      }),
    ),
  ).toEqual({
    code: "INV-123",
    serverPublicKey: "KEY-XYZ",
    host: "192.168.1.10",
    port: 7319,
    useTls: true,
  });
});

test("thread group helpers normalize, collect, filter, and resolve presets", () => {
  expect(normalizeThreadGroupName("   ")).toBeNull();
  expect(normalizeThreadGroupName("  Release Prep  ")).toBe("Release Prep");
  expect(normalizeThreadGroupName("a".repeat(81))).toBeNull();

  expect(
    buildThreadGroupPayload({ id: "g1", name: "  API  ", icon: "server", color: "blue" }),
  ).toEqual({ id: "g1", name: "API", icon: "server", color: "blue" });
  expect(buildThreadGroupPayload({ id: "", name: "API" })).toBeNull();

  expect(resolveThreadGroupColorPreset("emerald").id).toBe("emerald");
  expect(resolveThreadGroupColorPreset("unknown").id).toBe("slate");
  expect(resolveThreadGroupIcon("server")).toBe("server");
  expect(resolveThreadGroupIcon("missing-icon")).toBeNull();

  const map = new Map<string, ThreadShell[]>([
    [
      "env-1",
      [
        thread({ id: "t1", title: "A", group: { id: "g1", name: "Backend" } }),
        thread({
          id: "t2",
          title: "B",
          group: { id: "g1", name: "Backend", icon: "server", color: "blue" },
        }),
        thread({ id: "t3", title: "C", group: { id: "g2", name: "Frontend" } }),
      ],
    ],
  ]);

  const groups = collectExistingThreadGroups(map);
  expect(groups.map((entry) => [entry.group.id, entry.memberCount, entry.group.icon])).toEqual([
    ["g1", 2, "server"],
    ["g2", 1, undefined],
  ]);
  expect(filterThreadGroups(groups, "front").map((entry) => entry.group.id)).toEqual(["g2"]);
  expect(filterThreadGroups(groups, "").length).toBe(2);
});

test("server-backed snooze, unread, side chat, limit recovery, and queued model helpers", () => {
  const nowMs = Date.parse("2026-12-24T12:00:00Z");
  const serverSnoozed = thread({
    id: "t-snz",
    title: "Snoozed on server",
    snoozedUntil: "2026-12-24T14:00:00Z",
  });
  const expiredSnoozed = thread({
    id: "t-exp",
    title: "Expired",
    snoozedUntil: "2026-12-24T11:00:00Z",
  });
  const waiting = thread({
    id: "t-wait",
    title: "Waiting approval",
    status: "waiting_approval",
    snoozedUntil: "2026-12-24T14:00:00Z",
  });

  expect(resolveEffectiveSnoozedUntil(serverSnoozed, undefined, nowMs)).toBe(
    "2026-12-24T14:00:00Z",
  );
  expect(resolveEffectiveSnoozedUntil(expiredSnoozed, undefined, nowMs)).toBeNull();
  expect(resolveEffectiveSnoozedUntil(waiting, undefined, nowMs)).toBeNull();

  const keys = buildEffectiveSnoozedKeySet(
    new Map([["env-1", [serverSnoozed, expiredSnoozed, waiting]]]),
    {},
    nowMs,
  );
  expect(keys.size).toBe(1);
  expect(
    computeSidebarFilterCounts(
      [
        { environmentId: "env-1", thread: serverSnoozed },
        { environmentId: "env-1", thread: expiredSnoozed },
      ],
      {},
      nowMs,
    ).snoozed,
  ).toBe(1);

  const visited = { lastActivityAt: "2026-01-01T00:05:00.000Z", lastVisitedAt: "2026-01-01T00:05:00.000Z" };
  const unseen = { lastActivityAt: "2026-01-01T00:05:00.001Z", lastVisitedAt: "2026-01-01T00:05:00.000Z" };
  expect(isThreadUnreadEffective(thread({ id: "u1", title: "U", unreadOverride: true }), true)).toBe(
    true,
  );
  expect(isThreadUnreadEffective(thread({ id: "u2", title: "U", ...unseen }), false)).toBe(true);
  expect(isThreadUnreadEffective(thread({ id: "u3", title: "U", ...unseen }), true)).toBe(false);
  expect(isThreadUnreadEffective(thread({ id: "u4", title: "U", ...visited }), false)).toBe(false);
  expect(
    isThreadUnreadEffective(
      thread({ id: "u5", title: "U", lastActivityAt: "2026-01-01T00:05:00.000Z" }),
      false,
    ),
  ).toBe(true);
  expect(isThreadUnreadEffective(thread({ id: "u6", title: "U" }), false)).toBe(false);

  expect(canForkAsSideChat(thread({ id: "f1", title: "Normal" }))).toBe(true);
  expect(canForkAsSideChat(thread({ id: "f2", title: "Side", sideChat: true }))).toBe(false);
  expect(
    canForkAsSideChat(
      thread({
        id: "f3",
        title: "Subagent",
        lineage: { parentThreadId: "p", relationshipToParent: "subagent", rootThreadId: "p" },
      }),
    ),
  ).toBe(false);

  const treeRows = buildThreadTreeRows(
    [
      thread({ id: "parent", title: "Parent" }),
      thread({
        id: "side-child",
        title: "Side chat",
        sideChat: true,
        lineage: { parentThreadId: "parent", relationshipToParent: "fork", rootThreadId: "parent" },
      }),
      thread({
        id: "fork-child",
        title: "Fork",
        lineage: { parentThreadId: "parent", relationshipToParent: "fork", rootThreadId: "parent" },
      }),
    ],
    "",
    true,
  );
  expect(treeRows.map((row) => row.thread.id)).toEqual(["parent", "fork-child"]);

  const recoveryUpcoming = formatLimitRecoveryNotice(
    {
      failedRunId: "r1",
      resumeAt: "2026-12-24T12:05:30Z",
      retryCount: 2,
      reason: "429 rate limit exceeded",
    },
    nowMs,
  );
  expect(recoveryUpcoming.title).toBe("Usage limit reached");
  expect(recoveryUpcoming.reason).toBe("429 rate limit exceeded");
  expect(recoveryUpcoming.countdownLabel).toBe("in 5m 30s");
  expect(recoveryUpcoming.retryBadge).toBe("Retry #2");
  expect(recoveryUpcoming.readyToResume).toBe(false);

  const recoveryReady = formatLimitRecoveryNotice(
    {
      failedRunId: "r1",
      resumeAt: "2026-12-24T11:59:00Z",
      retryCount: 0,
      reason: "Quota exhausted",
    },
    nowMs,
  );
  expect(recoveryReady.readyToResume).toBe(true);
  expect(recoveryReady.resumeLabel).toBe("Waiting to retry");
  expect(recoveryReady.retryBadge).toBeNull();

  const store = new EnvironmentStore("queue-model-test");
  store.setModels("pi", [{ id: "claude-4", label: "Claude 4" }]);
  expect(
    resolveQueuedRunModelDisplay(
      { followsThreadSelection: true, modelSelection: { instanceId: "pi", model: "claude-4" } },
      store,
    ),
  ).toEqual({ followsThread: true, label: "Follows thread" });
  expect(
    resolveQueuedRunModelDisplay(
      { followsThreadSelection: false, modelSelection: { instanceId: "pi", model: "claude-4" } },
      store,
    ),
  ).toEqual({ followsThread: false, label: "Claude 4" });
});

test("classifyNonUserTimelineMessage classifies non-user user_message items", () => {
  expect(
    classifyNonUserTimelineMessage({
      createdBy: "user",
      creationSource: "client",
      text: "Continue where you left off.",
    }),
  ).toBeNull();

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "Continue where you left off.",
    }),
  ).toEqual({
    kind: "restart",
    badge: "CG",
    icon: null,
    title: "C-Gear restarted and resumed this turn",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "system",
      creationSource: "server",
      text: "Note: cgear-server restarted. Continue where you left off. Your last turn was cut short.",
    }),
  ).toEqual({
    kind: "restart",
    badge: "CG",
    icon: null,
    title: "C-Gear restarted and resumed this turn",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "Update on pull request #42 (https://example.com/pr/42), which C-Gear is watching for you:\nCI passed.",
    }),
  ).toEqual({
    kind: "pr_watch",
    badge: null,
    icon: "gitPullRequest",
    title: "Update on pull request #42 (https://example.com/pr/42), which C-Gear is watching for you:",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "Checks updated on PR #9, which T3 Code is watching for you.",
    }),
  ).toEqual({
    kind: "pr_watch",
    badge: null,
    icon: "gitPullRequest",
    title: "Checks updated on PR #9, which T3 Code is watching for you.",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "scheduler",
      text: "\nRun nightly audit\nMore details",
    }),
  ).toEqual({
    kind: "scheduled_task",
    badge: null,
    icon: "clock",
    title: "Run nightly audit",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "[Triggered by schedule: Daily digest]\nSummarize commits.",
    }),
  ).toEqual({
    kind: "scheduled_task",
    badge: null,
    icon: "clock",
    title: "[Triggered by schedule: Daily digest]",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "scheduler",
      text: "   ",
    }),
  ).toEqual({
    kind: "scheduled_task",
    badge: null,
    icon: "clock",
    title: "Scheduled task",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "Goal objective: Ship feature\nCheck all tests.",
    }),
  ).toEqual({
    kind: "goal",
    badge: "CG",
    icon: null,
    title: "C-Gear continued goal iteration",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "Active goal: Verify all\n\nContinue working toward the active goal.",
    }),
  ).toEqual({
    kind: "goal",
    badge: "CG",
    icon: null,
    title: "C-Gear continued goal iteration",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: "thread-parent",
      text: "Please review src/ui/Timeline.tsx\nDetails below.",
    }),
  ).toEqual({
    kind: "agent_message",
    badge: null,
    icon: "messageSquare",
    title: "Please review src/ui/Timeline.tsx",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "mcp",
      text: "",
    }),
  ).toEqual({
    kind: "agent_message",
    badge: null,
    icon: "messageSquare",
    title: "Message from another agent",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "system",
      creationSource: "server",
      text: "Background notice\nSecond line",
    }),
  ).toEqual({
    kind: "system",
    badge: "CG",
    icon: null,
    title: "Background notice",
  });

  expect(
    classifyNonUserTimelineMessage({
      createdBy: "agent",
      creationSource: "server",
      text: "\n   ",
    }),
  ).toEqual({
    kind: "system",
    badge: "CG",
    icon: null,
    title: "Sent by C-Gear",
  });
});

test("empty threads are eligible for Local <-> Worktree workspace mode switching", () => {
  const emptyShared = thread({
    id: "t-empty",
    title: "New thread",
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/repo" },
    itemCount: 0,
    activeRunId: null,
    latestRunId: null,
  });

  expect(
    canSwitchThreadWorkspaceMode({
      thread: emptyShared,
      detail: null,
      activeThreadId: "t-empty",
    }),
  ).toBe(true);

  expect(
    canSwitchThreadWorkspaceMode({
      thread: emptyShared,
      detail: { thread: { id: "t-empty" }, runs: [], items: [] },
      activeThreadId: "t-empty",
    }),
  ).toBe(true);

  expect(
    canSwitchThreadWorkspaceMode({
      thread: thread({
        id: "t-no-ws",
        title: "New thread",
        itemCount: 0,
        activeRunId: null,
        latestRunId: null,
      }),
      detail: null,
      activeThreadId: "t-no-ws",
    }),
  ).toBe(true);

  // Stale detail from a previously selected thread must not block switching.
  expect(
    canSwitchThreadWorkspaceMode({
      thread: emptyShared,
      detail: { thread: { id: "t-other" }, runs: [{}], items: [{}] },
      activeThreadId: "t-empty",
    }),
  ).toBe(true);

  // An empty worktree thread can switch back to Local or pick a different base branch.
  const worktreeThread: ThreadShell = {
    ...emptyShared,
    workspace: { mode: "worktree", backend: "git-worktree", rootPath: "/wt", branch: "feat/x" },
  };
  expect(
    canSwitchThreadWorkspaceMode({
      thread: worktreeThread,
      detail: { thread: { id: "t-empty" }, runs: [], items: [] },
      activeThreadId: "t-empty",
    }),
  ).toBe(true);

  // Side chat threads cannot switch workspace mode.
  expect(
    canSwitchThreadWorkspaceMode({
      thread: { ...emptyShared, sideChat: true },
      detail: null,
      activeThreadId: "t-empty",
    }),
  ).toBe(false);

  // Threads with runs or items are locked.
  expect(
    canSwitchThreadWorkspaceMode({
      thread: { ...emptyShared, itemCount: 1 },
      detail: null,
      activeThreadId: "t-empty",
    }),
  ).toBe(false);
  expect(
    canSwitchThreadWorkspaceMode({
      thread: { ...emptyShared, activeRunId: "r1" },
      detail: null,
      activeThreadId: "t-empty",
    }),
  ).toBe(false);
  expect(
    canSwitchThreadWorkspaceMode({
      thread: { ...emptyShared, latestRunId: "r1" },
      detail: null,
      activeThreadId: "t-empty",
    }),
  ).toBe(false);
  expect(
    canSwitchThreadWorkspaceMode({
      thread: emptyShared,
      detail: { thread: { id: "t-empty" }, runs: [{}], items: [] },
      activeThreadId: "t-empty",
    }),
  ).toBe(false);
  expect(
    canSwitchThreadWorkspaceMode({
      thread: emptyShared,
      detail: { thread: { id: "t-empty" }, runs: [], items: [{}] },
      activeThreadId: "t-empty",
    }),
  ).toBe(false);

  // Missing thread or activeThreadId.
  expect(
    canSwitchThreadWorkspaceMode({ thread: null, detail: null, activeThreadId: "t-empty" }),
  ).toBe(false);
  expect(
    canSwitchThreadWorkspaceMode({ thread: emptyShared, detail: null, activeThreadId: null }),
  ).toBe(false);
});

test("queued run Steer button visibility follows active steering capability and content", () => {
  expect(
    canSteerQueuedRun({
      activeRunningRunId: "r-active",
      supportsActiveSteering: true,
      rawText: "Focus on the failing test",
    }),
  ).toBe(true);

  expect(
    canSteerQueuedRun({
      activeRunningRunId: null,
      supportsActiveSteering: true,
      rawText: "Focus on the failing test",
    }),
  ).toBe(false);

  expect(
    canSteerQueuedRun({
      activeRunningRunId: "r-active",
      supportsActiveSteering: false,
      rawText: "Focus on the failing test",
    }),
  ).toBe(false);

  expect(
    canSteerQueuedRun({
      activeRunningRunId: "r-active",
      supportsActiveSteering: true,
      rawText: "   \n  ",
    }),
  ).toBe(false);

  expect(
    canSteerQueuedRun({
      activeRunningRunId: "r-active",
      supportsActiveSteering: true,
      rawText: "See attached screenshot",
      hasAttachments: true,
    }),
  ).toBe(false);
});

test("workGroupSummary tracks tool failures without altering the group summary", () => {
  const baseTool = (
    overrides: Partial<Extract<TurnItem, { type: "tool_call" }>> & { id: string; toolName: string },
  ): Extract<TurnItem, { type: "tool_call" }> => ({
    type: "tool_call",
    threadId: "t1",
    runId: "r1",
    status: "completed",
    input: {},
    output: null,
    startedAt: iso,
    completedAt: iso,
    updatedAt: iso,
    ...overrides,
  });

  const allPassed = summarizeWorkGroup([
    baseTool({ id: "tc1", toolName: "read", input: { path: "src/a.ts" } }),
    baseTool({ id: "tc2", toolName: "bash", input: { command: "echo ok" }, exitCode: 0 }),
  ]);
  expect(allPassed.running).toBe(false);
  expect(allPassed.hasFailure).toBe(false);
  expect(allPassed.summary).toBe("Explored 1 file, ran 1 command");

  const oneFailed = summarizeWorkGroup([
    baseTool({ id: "tc1", toolName: "read", input: { path: "src/a.ts" } }),
    baseTool({
      id: "tc2",
      toolName: "bash",
      input: { command: "false" },
      status: "failed",
      exitCode: 1,
    }),
    baseTool({ id: "tc3", toolName: "read", input: { path: "src/b.ts" } }),
  ]);
  expect(oneFailed.running).toBe(false);
  expect(oneFailed.hasFailure).toBe(true);
  expect(oneFailed.summary).toBe("Explored 2 files, ran 1 command");

  const nonZeroExitOnly = summarizeWorkGroup([
    baseTool({
      id: "tc4",
      toolName: "bash",
      input: { command: "grep missing file.txt" },
      status: "completed",
      exitCode: 1,
    }),
  ]);
  expect(nonZeroExitOnly.running).toBe(false);
  expect(nonZeroExitOnly.hasFailure).toBe(true);
  expect(nonZeroExitOnly.summary).toBe("Ran 1 command");
});

test("resolvePiModelSelection skips disabled pi and falls back to enabled provider", () => {
  const store = new EnvironmentStore("fallback-model-test");
  store.providers.set([
    {
      instanceId: "pi",
      driver: "pi",
      displayName: "Pi",
      enabled: false,
      status: { type: "unavailable", reason: "disabled" },
      capabilities: {} as never,
      models: [{ id: "pi-model", isDefault: true }],
    },
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      status: { type: "ready" },
      capabilities: {} as never,
      models: [{ id: "gpt-5-codex", isDefault: true }],
    },
  ]);
  store.setModels("pi", [{ id: "pi-model", isDefault: true }]);
  store.setModels("codex", [{ id: "gpt-5-codex", isDefault: true }]);

  expect(resolvePiModelSelection(store)).toEqual({
    instanceId: "codex",
    model: "gpt-5-codex",
  });

  // When every provider is disabled, do not pick a disabled provider's model catalog.
  store.providers.set([
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: false,
      status: { type: "unavailable", reason: "disabled" },
      capabilities: {} as never,
      models: [{ id: "gpt-5-codex", isDefault: true }],
    },
  ]);
  expect(resolvePiModelSelection(store)).toEqual({
    instanceId: "pi",
    model: "default",
  });
});
