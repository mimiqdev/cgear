import { mount, setColorScheme, setTheme, signal, Text, View } from "nsh";

import type {
  CommandReceipt,
  DelegatedTaskRecord,
  EnvironmentId,
  PendingAttentionItem,
  ProjectId,
  RuntimeRequest,
  ThreadDetail,
  ThreadId,
  ThreadShell,
  TopicShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { ApprovalBar } from "./ApprovalBar";
import { themeForStyle } from "./cgearTheme";
import {
  anchorAttention,
  followAttention,
  IDLE_ATTENTION_FOCUS,
  type AttentionFocusState,
  type AttentionView,
  type ScopedAttentionItem,
} from "./needsYouLogic";

const ENV_ID = "env-approval-card" as EnvironmentId;
const PROJECT_ID = "proj-cgear" as ProjectId;
const SCRATCH_ID = "proj-scratch" as ProjectId;
const LEAD_ID = "th-lead" as ThreadId;
const WORKER_ID = "th-worker-1" as ThreadId;
const AT = "2026-12-29T12:00:00Z";

export const MULTILINE_COMMAND =
  "git status --short &&\ncargo test --offline -p cgear-server -- --test-threads=1 &&\nnsh check";

const TOPIC: TopicShell = {
  id: "topic-approval",
  slug: "approval-redesign",
  title: "Approval Redesign",
  briefMd: "",
  briefRevision: 1,
  leadThreadId: LEAD_ID,
  scratchProjectId: SCRATCH_ID,
  leadMode: "read_only",
  strictEnforcement: false,
  workerRuntimeCeiling: "full-access",
  automationPaused: false,
  maxAutoTurnsPerHumanTurn: 15,
  status: "active",
  revision: 1,
  projects: [],
  createdAt: AT,
  updatedAt: AT,
};

function makeThread(id: string, title: string, projectId: ProjectId, worker: boolean): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    status: worker ? "waiting_approval" : "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: worker ? 1 : 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    providerInstanceId: "antigravity",
    modelSelection: { instanceId: "antigravity", model: "gemini-helium", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/tmp/w", branch: "main" },
    lineage: {
      parentThreadId: worker ? LEAD_ID : null,
      relationshipToParent: worker ? "subagent" : null,
      rootThreadId: worker ? LEAD_ID : id,
    },
    ...(worker ? { attachedTopicId: TOPIC.id } : {}),
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
  };
}

const LEAD_THREAD = makeThread(LEAD_ID, "Topic Lead", SCRATCH_ID, false);
const WORKER_THREAD = makeThread(WORKER_ID, "UI Redesign Worker", PROJECT_ID, true);

const MULTILINE_REQUEST: RuntimeRequest = {
  id: "req-cmd-1",
  threadId: WORKER_ID,
  runId: null,
  kind: "command",
  status: "pending",
  toolName: MULTILINE_COMMAND,
  prompt: MULTILINE_COMMAND,
  input: {
    CommandLine: MULTILINE_COMMAND,
    WaitMsBeforeAsync: 10000,
    toolSummary: "Verify git status, server tests, and NSH types",
  },
  createdAt: AT,
  resolvedAt: null,
};

const SECOND_REQUEST: RuntimeRequest = {
  id: "req-perm-2",
  threadId: WORKER_ID,
  runId: null,
  kind: "permission",
  status: "pending",
  toolName: "mcp_cgear_pull_request_create",
  prompt: "Open a draft pull request for Issue #212",
  input: {
    title: "feat(ui): redesign approval card",
    base: "main",
  },
  createdAt: "2026-12-29T12:00:05Z",
  resolvedAt: null,
};

const DELEGATED_TASK: DelegatedTaskRecord = {
  taskId: "task-worker-1",
  parentThreadId: LEAD_ID,
  parentRunId: "run-lead-1",
  childThreadId: WORKER_ID,
  childRunId: "run-worker-1",
  title: "UI Redesign Worker",
  modelSelection: { instanceId: "antigravity", model: "gemini-helium", options: [] },
  runtimeMode: "approval-required",
  interactionMode: "default",
  workState: "working",
  status: "running",
  hasPendingApproval: true,
  hasPendingQuestion: false,
  createdAt: AT,
  updatedAt: AT,
  completedAt: null,
};

const CMD_ATTENTION: PendingAttentionItem = {
  threadId: WORKER_ID,
  topicId: TOPIC.id,
  requestKind: "command",
  requestId: MULTILINE_REQUEST.id,
  title: "Command approval",
  createdAt: AT,
};

const PERM_ATTENTION: PendingAttentionItem = {
  threadId: WORKER_ID,
  topicId: TOPIC.id,
  requestKind: "permission",
  requestId: SECOND_REQUEST.id,
  title: "Permission",
  createdAt: "2026-12-29T12:00:05Z",
};

const SUMMARY_INTERRUPTED_ATTENTION: PendingAttentionItem = {
  threadId: LEAD_ID,
  topicId: TOPIC.id,
  requestKind: "summary_interrupted",
  requestId: "task-summary-1",
  title: "Summary interrupted",
  summary: "Worker completed while Lead summary was interrupted",
  interruptedSummary: {
    childRunId: "run-child-1",
  },
  createdAt: "2026-12-29T12:00:10Z",
};

const TOPIC_ASK_APPROVAL_ATTENTION: PendingAttentionItem = {
  threadId: LEAD_ID,
  topicId: TOPIC.id,
  requestKind: "topic_ask_approval",
  requestId: "tqa-preview-1",
  title: "Allow Alpha to ask Beta?",
  summary: "What API contract did Beta finalize for pagination?",
  topicAsk: {
    askId: "tqa-preview-1",
    sourceTopicId: TOPIC.id,
    sourceTopicTitle: "Alpha",
    targetTopicId: "topic-beta",
    targetTopicTitle: "Beta",
    questionPreview: "What API contract did Beta finalize for pagination?",
    targetPaused: true,
  },
  createdAt: "2026-12-29T12:00:15Z",
};

export default function ApprovalCardFixture() {
  const store = new EnvironmentStore(ENV_ID);
  const registry = new ClientRegistry();
  const inner = registry as unknown as {
    connections: Map<EnvironmentId, unknown>;
    environments: { set(value: unknown[]): void };
    initialized: { set(value: boolean): void };
  };
  const internals = store as unknown as {
    threadDetails: Map<ThreadId, ThreadDetail>;
    detailsRevision: { update(next: (revision: number) => number): void };
  };
  const saved = {
    environmentId: ENV_ID,
    displayName: "Local Host",
    host: "127.0.0.1",
    port: 9,
    scheme: "http",
    sessionId: "sess-1",
    token: "tok-1",
    maxRuntimeMode: "full-access",
    scopes: ["orchestration:read", "orchestration:operate"],
    expiresAt: "2027-12-29T00:00:00Z",
    lastConnectedAt: null,
  };

  store.connectionState.set("connected");
  store.shellHydrated.set(true);
  store.projects.set([
    {
      id: SCRATCH_ID,
      title: "Scratch",
      workspaceRoot: "/tmp/w",
      projectKind: "topic_scratch",
      defaultModelSelection: null,
      archivedAt: null,
      createdAt: AT,
      updatedAt: AT,
    },
    {
      id: PROJECT_ID,
      title: "cgear",
      workspaceRoot: "/tmp/w",
      projectKind: "user",
      defaultModelSelection: null,
      archivedAt: null,
      createdAt: AT,
      updatedAt: AT,
    },
  ]);
  store.threads.set([LEAD_THREAD, WORKER_THREAD]);
  store.topics.set([TOPIC]);

  const dispatchedCount = signal(0);
  const lastDecision = signal("none");
  const contextClicks = signal(0);
  const attentionFocus = signal<AttentionFocusState>(IDLE_ATTENTION_FOCUS);

  inner.environments.set([saved]);
  inner.connections.set(ENV_ID, {
    environmentId: ENV_ID,
    saved,
    store,
    supervisor: new Proxy(
      {
        dispatchCommand: async (command: { type: string; decision?: string }) => {
          dispatchedCount.update((c) => c + 1);
          if (command.type === "runtimeRequestRespond" && command.decision) {
            lastDecision.set(command.decision);
          } else {
            lastDecision.set(command.type);
          }
          return {
            commandId: "cmd-1",
            aggregateKind: "thread",
            aggregateId: WORKER_ID,
            commandType: command.type,
            acceptedAt: AT,
            resultSequence: 1,
            status: "accepted",
          } satisfies CommandReceipt;
        },
      },
      { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) },
    ),
  });
  inner.initialized.set(true);
  registry.init = async () => undefined;
  registry.respondTopicAskApproval = async (_env, _topic, _ask, decision) => {
    dispatchedCount.update((c) => c + 1);
    lastDecision.set(`ask:${decision}`);
    return {
      id: "tqa-preview-1",
      sourceTopicId: TOPIC.id,
      sourceTopicTitle: "Alpha",
      sourceThreadId: LEAD_ID,
      sourceRunId: "run-1",
      targetTopicId: "topic-beta",
      targetTopicTitle: "Beta",
      targetThreadId: "th-beta",
      question: "What API contract did Beta finalize for pagination?",
      status: decision === "deny" ? "denied" : "queued",
      answerTruncated: false,
      createdAt: AT,
      updatedAt: AT,
    };
  };

  const setDetails = (leadTasks: DelegatedTaskRecord[], workerRequests: RuntimeRequest[]) => {
    internals.threadDetails.set(LEAD_ID, {
      thread: LEAD_THREAD,
      runs: [],
      items: [],
      pendingRequests: [],
      delegatedTasks: leadTasks,
      checkpoints: [],
      seq: 1,
    });
    internals.threadDetails.set(WORKER_ID, {
      thread: WORKER_THREAD,
      runs: [],
      items: [],
      pendingRequests: workerRequests,
      delegatedTasks: [],
      checkpoints: [],
      seq: 1,
    });
    internals.detailsRevision.update((r) => r + 1);
  };

  const attentionView = (): AttentionView | null => {
    const activeThreadId = registry.activeThreadId();
    if (activeThreadId === null) return null;
    const items = registry.getTopicPendingAttention(ENV_ID, TOPIC.id);
    const detail = store.getThreadDetail(activeThreadId);
    return {
      environmentId: ENV_ID,
      topicId: TOPIC.id,
      threadId: activeThreadId,
      isViewingWorker: activeThreadId === WORKER_ID,
      live: true,
      items,
      threadRequestIds: (detail?.pendingRequests ?? []).map((r) => r.id),
      resolvedHere: new Set(),
    };
  };

  const syncFocus = (explicit?: ScopedAttentionItem) => {
    const view = attentionView();
    const base = explicit !== undefined ? anchorAttention(explicit) : attentionFocus();
    attentionFocus.set(followAttention(base, view));
  };

  const loadScenario = (
    mode: "same-thread" | "child-on-lead" | "summary-interrupted" | "topic-ask-approval",
  ) => {
    if (mode === "same-thread") {
      setDetails([DELEGATED_TASK], [MULTILINE_REQUEST, SECOND_REQUEST]);
      store.pendingAttention.set([CMD_ATTENTION, PERM_ATTENTION]);
      registry.selectEnvironmentProjectThread(ENV_ID, PROJECT_ID, WORKER_ID);
      attentionFocus.set(IDLE_ATTENTION_FOCUS);
      syncFocus();
    } else if (mode === "child-on-lead") {
      setDetails([DELEGATED_TASK], [MULTILINE_REQUEST, SECOND_REQUEST]);
      store.pendingAttention.set([CMD_ATTENTION, PERM_ATTENTION]);
      registry.selectEnvironmentProjectThread(ENV_ID, SCRATCH_ID, LEAD_ID);
      attentionFocus.set(IDLE_ATTENTION_FOCUS);
      syncFocus();
    } else if (mode === "topic-ask-approval") {
      setDetails([], []);
      store.pendingAttention.set([TOPIC_ASK_APPROVAL_ATTENTION]);
      registry.selectEnvironmentProjectThread(ENV_ID, SCRATCH_ID, LEAD_ID);
      attentionFocus.set(IDLE_ATTENTION_FOCUS);
      syncFocus();
    } else {
      setDetails([], []);
      store.pendingAttention.set([SUMMARY_INTERRUPTED_ATTENTION]);
      registry.selectEnvironmentProjectThread(ENV_ID, SCRATCH_ID, LEAD_ID);
      attentionFocus.set(IDLE_ATTENTION_FOCUS);
      syncFocus();
    }
  };

  loadScenario("same-thread");

  const applyStyle = (style: "clean" | "cgear", appearance: "dark" | "light") => {
    registry.themeStyle.set(style);
    setTheme(themeForStyle(style));
    setColorScheme(appearance);
  };

  const btn = (testID: string, onPress: () => void) => (
    <View role="button" focusable testID={testID} onPress={onPress} class="px-1 py-0.5">
      <Text class="text-[10px]">{testID}</Text>
    </View>
  );

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row flex-wrap items-center gap-1 border-b border-border/50 px-2 py-1">
        {btn("scenario-same-thread", () => loadScenario("same-thread"))}
        {btn("scenario-child-on-lead", () => loadScenario("child-on-lead"))}
        {btn("scenario-summary-interrupted", () => loadScenario("summary-interrupted"))}
        {btn("scenario-topic-ask-approval", () => loadScenario("topic-ask-approval"))}
        {btn("theme-cgear-dark", () => applyStyle("cgear", "dark"))}
        {btn("theme-cgear-light", () => applyStyle("cgear", "light"))}
        {btn("theme-clean-dark", () => applyStyle("clean", "dark"))}
        {btn("theme-clean-light", () => applyStyle("clean", "light"))}
        <Text testID="dispatched-count" class="text-[10px]">
          {() => String(dispatchedCount())}
        </Text>
        <Text testID="last-decision" class="text-[10px]">
          {() => lastDecision()}
        </Text>
        <Text testID="context-clicks" class="text-[10px]">
          {() => String(contextClicks())}
        </Text>
      </View>
      <View class="flex-1" />
      <ApprovalBar
        registry={registry}
        attentionFocus={attentionFocus}
        attentionView={attentionView}
        onSelectAttentionItem={(entry) => {
          contextClicks.update((c) => c + 1);
          const targetProject = entry.item.threadId === WORKER_ID ? PROJECT_ID : SCRATCH_ID;
          registry.selectEnvironmentProjectThread(ENV_ID, targetProject, entry.item.threadId);
          syncFocus(entry);
        }}
      />
    </View>
  );
}

mount(ApprovalCardFixture);
