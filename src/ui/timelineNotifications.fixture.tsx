import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ChatAttachment,
  DelegatedTaskRecord,
  ProjectShell,
  RunRecord,
  ThreadDetail,
  ThreadShell,
  ThreadRelationship,
  TurnItem,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { Timeline, type QuotedSnippet } from "./Timeline";
import { ThreadRelationshipsControl } from "./ThreadRelationshipsControl";

type UserMessage = Extract<TurnItem, { type: "user_message" }>;

function makeThreadShell(
  id: string,
  title: string,
  itemCount: number,
  options: {
    parentThreadId?: string | null;
    relationshipToParent?: ThreadRelationship | null;
  } = {},
): ThreadShell {
  const now = "2026-12-23T00:00:00Z";
  return {
    id,
    projectId: "proj-tn",
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: {
      parentThreadId: options.parentThreadId ?? null,
      relationshipToParent: options.relationshipToParent ?? null,
      rootThreadId: options.parentThreadId ?? id,
    },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount,
    lastError: null,
    latestMessagePreview: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeDetail(
  thread: ThreadShell,
  items: TurnItem[],
  options: {
    runs?: RunRecord[];
    delegatedTasks?: DelegatedTaskRecord[];
    hasEarlierItems?: boolean;
    totalItemCount?: number;
    earliestLoadedItemId?: string;
  } = {},
): ThreadDetail {
  return {
    thread,
    runs: options.runs ?? [],
    items,
    pendingRequests: [],
    delegatedTasks: options.delegatedTasks ?? [],
    checkpoints: [],
    hasEarlierItems: options.hasEarlierItems ?? false,
    totalItemCount: options.totalItemCount ?? items.length,
    earliestLoadedItemId: options.earliestLoadedItemId ?? items[0]?.id,
    seq: 2,
  };
}

function makeUser(
  id: string,
  threadId: string,
  text: string,
  options: {
    createdBy?: UserMessage["createdBy"];
    creationSource?: UserMessage["creationSource"];
    senderThreadId?: string;
    notification?: UserMessage["notification"];
    runId?: string;
    createdAt?: string;
  } = {},
): UserMessage {
  return {
    type: "user_message",
    id,
    threadId,
    runId: options.runId ?? `run-${id}`,
    createdBy: options.createdBy ?? "user",
    creationSource: options.creationSource ?? "client",
    ...(options.senderThreadId === undefined ? {} : { senderThreadId: options.senderThreadId }),
    ...(options.notification ? { notification: options.notification } : {}),
    text,
    createdAt: options.createdAt ?? "2026-12-23T00:00:00Z",
  };
}

function makeSubagentReturn(
  id: string,
  threadId: string,
  childThreadId: string,
  text: string,
  createdAt: string,
): UserMessage {
  return makeUser(id, threadId, text, {
    createdBy: "agent",
    creationSource: "server",
    senderThreadId: childThreadId,
    notification: id === "n4"
      ? { kind: "delegated_question", title: "Chooser", taskId: "task-4", requestId: "req-q", requestKind: "user-input" }
      : { kind: "delegated_task", title: "Result " + id, taskIds: [`task-${id.slice(1)}`], parentRunId: "run-u1",
          status: id === "n2" ? "failed" : id === "n3" ? "cancelled" : "completed" },
    runId: `run-wake-${id}`,
    createdAt,
  });
}

function makeAssistant(
  id: string,
  threadId: string,
  text: string,
  createdAt: string,
): TurnItem {
  return {
    type: "assistant_message",
    id,
    threadId,
    runId: `run-${id}`,
    text,
    streaming: false,
    createdAt,
    updatedAt: createdAt,
  };
}

function makeDelegatedTask(
  taskId: string,
  childThreadId: string,
  title: string,
  options: {
    workState: DelegatedTaskRecord["workState"];
    status: DelegatedTaskRecord["status"];
    summary?: string;
    hasPendingQuestion?: boolean;
    hasPendingApproval?: boolean;
  },
): DelegatedTaskRecord {
  const now = "2026-12-23T00:00:00Z";
  return {
    taskId,
    parentThreadId: "t-parent",
    parentRunId: "run-parent",
    childThreadId,
    childRunId: `run-${childThreadId}`,
    title,
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workState: options.workState,
    status: options.status,
    ...(options.summary === undefined ? {} : { summary: options.summary }),
    hasPendingQuestion: options.hasPendingQuestion ?? false,
    hasPendingApproval: options.hasPendingApproval ?? false,
    createdAt: now,
    updatedAt: now,
    completedAt: options.status === "completed" || options.status === "failed" ? now : null,
  };
}

const project: ProjectShell = {
  id: "proj-tn",
  title: "Timeline Notifications Lab",
  workspaceRoot: "/tmp/tn-workspace",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

export function TimelineNotificationsFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const status = signal("idle");
  const quotes = signal<QuotedSnippet[]>([]);
  const requestedItemId = signal<string | null>(null);
  const subagentOpened = signal("none");

  const activeThreadId = computed(() => registry.activeThreadId() ?? "none");

  const init = async () => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7363,
      useTls: false,
      code: "code-tn",
      deviceLabel: "Timeline Notifications Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) {
      status.set("missing-store");
      return;
    }

    const parent = makeThreadShell("t-parent", "Parent Orchestrator", 9);
    const childIds = [
      ["t-child-1", "Audit Child"],
      ["t-child-2", "Broken Child"],
      ["t-child-3", "Stopped Child"],
      ["t-child-4", "Question Child"],
      ["t-child-5", "Plain Child"],
    ] as const;
    const children = childIds.map(([id, title]) =>
      makeThreadShell(id, title, 2, {
        parentThreadId: "t-parent",
        relationshipToParent: "subagent",
      }),
    );
    const single = makeThreadShell("t-single", "Single Manual Turn", 4);
    single.workspace = {
      mode: "worktree", backend: "git-worktree", rootPath: "/fixture/task", repositories: ["web"],
    };

    const parentItems: TurnItem[] = [
      makeUser("u1", "t-parent", "Please review the repository", {
        createdAt: "2026-12-23T00:00:01Z",
      }),
      makeSubagentReturn(
        "n1",
        "t-parent",
        "t-child-1",
        'Delegated task "Audit" [completed] (taskId: task-1, childThreadId: t-child-1):\nReport line one\nUnique searchable body alpha-detail-77\nTrailing line',
        "2026-12-23T00:00:02Z",
      ),
      makeSubagentReturn(
        "n2",
        "t-parent",
        "t-child-2",
        'Delegated task "Broken build" [failed] (taskId: task-2, childThreadId: t-child-2):\nCompiler failure detail failure-detail-88',
        "2026-12-23T00:00:03Z",
      ),
      makeSubagentReturn(
        "n3",
        "t-parent",
        "t-child-3",
        'Delegated task "Stopped job" [cancelled] (taskId: task-3, childThreadId: t-child-3):\nStopped by user cancelled-detail-99',
        "2026-12-23T00:00:04Z",
      ),
      makeSubagentReturn(
        "n4",
        "t-parent",
        "t-child-4",
        'Delegated task "Chooser" (taskId: task-4, childThreadId: t-child-4) has a pending question (requestId: req-q):\nPrompt: Choose option\nquestion-detail-11',
        "2026-12-23T00:00:05Z",
      ),
      makeAssistant(
        "a1",
        "t-parent",
        "Tracking four delegated returns.",
        "2026-12-23T00:00:06Z",
      ),
      makeUser(
        "u2",
        "t-parent",
        'Delegated task "Spoof" [failed] (taskId: fake, childThreadId: t-child-1)',
        {
          senderThreadId: "t-child-1",
          createdAt: "2026-12-23T00:00:07Z",
        },
      ),
      makeAssistant("a2", "t-parent", "Second human turn answered.", "2026-12-23T00:00:08Z"),
      makeSubagentReturn(
        "n5",
        "t-parent",
        "t-child-5",
        "Plain delegated update without the generated header.\nsecond line hidden-n5-22",
        "2026-12-23T00:00:09Z",
      ),
    ];

    const parentTasks = [
      makeDelegatedTask("task-1", "t-child-1", "Current title one", {
        workState: "failed",
        status: "failed",
        summary: "STALE-TASK-STATE-1",
        hasPendingQuestion: true,
      }),
      makeDelegatedTask("task-2", "t-child-2", "Current title two", {
        workState: "completed",
        status: "completed",
        summary: "STALE-TASK-STATE-2",
      }),
      makeDelegatedTask("task-3", "t-child-3", "Current title three", {
        workState: "working",
        status: "running",
      }),
      makeDelegatedTask("task-4", "t-child-4", "Current title four", {
        workState: "waiting_for_children",
        status: "running",
      }),
      makeDelegatedTask("task-5", "t-child-5", "Current title five", {
        workState: "completed",
        status: "completed",
        summary: "STALE-TASK-STATE-5",
      }),
    ];

    const childOneItems: TurnItem[] = [
      makeUser("child-1-task", "t-child-1", "Original MCP child task prompt", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: "t-parent",
        createdAt: "2026-12-23T00:00:01Z",
      }),
      makeAssistant(
        "child-1-answer",
        "t-child-1",
        "Child one finished audit.",
        "2026-12-23T00:00:02Z",
      ),
    ];

    const singleItems: TurnItem[] = [
      makeUser("t-single:continue", "t-single", "Internal continuation", {
        createdBy: "agent", creationSource: "mcp", runId: "run-import",
      }),
      makeUser("same-run", "t-single", "Real follow-up", {
        createdBy: "agent", creationSource: "mcp", runId: "run-import",
      }),
      makeUser("single-u1", "t-single", "Only manual turn", {
        createdAt: "2026-12-23T00:00:01Z",
      }),
      makeSubagentReturn(
        "single-n1",
        "t-single",
        "t-child-1",
        'Delegated task "One" [completed] (taskId: t1, childThreadId: t-child-1):\nfirst',
        "2026-12-23T00:00:02Z",
      ),
      makeSubagentReturn(
        "single-n2",
        "t-single",
        "t-child-2",
        'Delegated task "Two" [completed] (taskId: t2, childThreadId: t-child-2):\nsecond-compact-proof',
        "2026-12-23T00:00:03Z",
      ),
      makeAssistant("single-a1", "t-single", "Single reply", "2026-12-23T00:00:04Z"),
    ];

    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [project],
      threads: [parent, ...children, single],
    });
    store.applyThreadMessage("t-parent", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(parent, parentItems, { delegatedTasks: parentTasks }),
    });
    store.applyThreadMessage("t-child-1", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(children[0]!, childOneItems),
    });
    store.applyThreadMessage("t-single", {
      type: "snapshot",
      seq: 2,
      detail: {
        ...makeDetail(single, []),
        importSource: { environmentId: saved.environmentId, threadId: parent.id, continuationRunId: null },
      },
    });

    singleItems.forEach((item, index) => {
      store.applyThreadMessage("t-single", { type: "itemUpserted", item, seq: index + 3 });
    });
    registry.activeEnvironmentId.set(saved.environmentId);
    registry.activeProjectId.set("proj-tn");
    registry.activeThreadId.set("t-parent");
    ready.set(true);
    status.set("ready");
  };

  const selectThread = (threadId: string) => {
    registry.selectThread(threadId);
  };

  const displayQuotes = computed(() =>
    quotes()
      .map((quote) => quote.author)
      .join(","),
  );

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap items-center gap-1.5 border-b border-border/60 p-2">
        <Button testID="tn-init" onPress={() => void init()}>
          <Text>Init</Text>
        </Button>
        <Button testID="tn-go-parent" onPress={() => selectThread("t-parent")}>
          <Text>Parent</Text>
        </Button>
        <Button testID="tn-go-child" onPress={() => selectThread("t-child-1")}>
          <Text>Child</Text>
        </Button>
        <Button testID="tn-go-single" onPress={() => selectThread("t-single")}>
          <Text>Single</Text>
        </Button>
        <Button testID="tn-request-n2" onPress={() => requestedItemId.set("n2")}>
          <Text>Request n2</Text>
        </Button>
        <Text testID="tn-status">{`status:${status()}`}</Text>
        <Text testID="tn-active-thread">{`active:${activeThreadId()}`}</Text>
        <Text testID="tn-quotes">{`quotes:${displayQuotes()}`}</Text>
        <Text testID="tn-subagent-open">{`subagents:${subagentOpened()}`}</Text>
        <View class="flex-1" />
        <If when={ready()}>
          <ThreadRelationshipsControl
            registry={registry}
            onOpenSubagent={(id) => subagentOpened.set(id ?? "all")}
          />
        </If>
      </View>

      <If when={ready()}>
        <View class="flex-1 min-h-0">
          <Timeline
            registry={registry}
            onQuoteText={(quote) => quotes.update((list) => [...list, quote])}
            requestedItemId={requestedItemId()}
            onClearRequestedItem={() => requestedItemId.set(null)}
          />
        </View>
      </If>
    </View>
  );
}

mount(TimelineNotificationsFixture);
