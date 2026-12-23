import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  DelegatedTaskRecord,
  ThreadDetail,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { SubagentsTab } from "./SubagentsTab";
import { SubagentCancelTracker } from "./subagents";

const NOW = "2026-12-23T10:00:00Z";

function makeThread(
  id: string,
  title: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id,
    projectId: "proj-1",
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "codex",
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  parentThreadId: string,
  childThreadId: string,
  overrides: Partial<DelegatedTaskRecord> = {},
): DelegatedTaskRecord {
  return {
    taskId,
    parentThreadId,
    parentRunId: "p-run-1",
    childThreadId,
    childRunId: `${childThreadId}-run-1`,
    title: `Task ${taskId}`,
    modelSelection: {
      instanceId: "codex",
      model: "gpt-6",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workState: "working",
    status: "running",
    hasPendingQuestion: false,
    hasPendingApproval: false,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
    ...overrides,
  };
}

function makeDetail(
  thread: ThreadShell,
  delegatedTasks: DelegatedTaskRecord[] = [],
): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks,
    checkpoints: [],
    seq: 2,
  };
}

export function SubagentsFixture() {
  const registry = new ClientRegistry();
  const tracker = new SubagentCancelTracker();
  const ready = signal(false);
  const selectedSubagentId = signal<ThreadId | null>(null);
  const lastOpenedMain = signal("none");
  const lastOpenedParent = signal("none");
  const useCustomParentCb = signal(false);
  const envAId = signal<string | null>(null);
  const envBId = signal<string | null>(null);

  const init = async () => {
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7361,
      useTls: false,
      code: "sub-a",
      deviceLabel: "Subagents Fixture A",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7362,
      useTls: false,
      code: "sub-b",
      deviceLabel: "Subagents Fixture B",
    });
    envAId.set(savedA.environmentId);
    envBId.set(savedB.environmentId);

    const storeA = registry.getStore(savedA.environmentId)!;
    const parent1 = makeThread("parent-1", "Parent One", {
      workspace: { mode: "shared", backend: "git-worktree", rootPath: "/repo", branch: "main" },
    });
    const parent2 = makeThread("parent-2", "Parent Two");
    const childA = makeThread("child-a", "Approval Helper", {
      status: "waiting_approval",
      activeRunId: "child-a-run-1",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      workspace: { mode: "worktree", backend: "git-worktree", rootPath: "/wt/a", branch: "wt/a" },
      updatedAt: "2026-12-23T10:02:00Z",
    });
    const grand1 = makeThread("grand-1", "Nested Checker", {
      status: "running",
      activeRunId: "grand-1-run-1",
      lineage: { parentThreadId: "child-a", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      modelSelection: {
        instanceId: "codex",
        model: "gpt-6",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      updatedAt: "2026-12-23T10:03:00Z",
    });
    const childBare = makeThread("child-bare", "Follow-up Helper", {
      status: "running",
      activeRunId: "child-bare-run-2",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      updatedAt: "2026-12-23T10:01:00Z",
    });
    const childDone = makeThread("child-done", "Completed Helper", {
      status: "idle",
      lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
      updatedAt: "2026-12-23T10:04:00Z",
    });
    const childOther = makeThread("child-other", "Other Thread Worker", {
      status: "running",
      activeRunId: "child-other-run-1",
      lineage: { parentThreadId: "parent-2", relationshipToParent: "subagent", rootThreadId: "parent-2" },
    });

    storeA.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [
        {
          id: "proj-1",
          title: "demo",
          workspaceRoot: "/repo",
          defaultModelSelection: null,
          createdAt: NOW,
          updatedAt: NOW,
          archivedAt: null,
        },
      ],
      threads: [parent1, parent2, childA, grand1, childBare, childDone, childOther],
    });
    storeA.applyThreadMessage("parent-1", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(parent1, [
        makeTask("task-a", "parent-1", "child-a", {
          title: "Approval Helper",
          role: "reviewer",
          hasPendingApproval: true,
          updatedAt: "2026-12-23T10:02:00Z",
        }),
        makeTask("task-done", "parent-1", "child-done", {
          title: "Completed Helper",
          status: "completed",
          workState: "result_available",
          wakePolicy: "settled_only",
          completedAt: "2026-12-23T10:04:00Z",
          updatedAt: "2026-12-23T10:04:00Z",
        }),
      ]),
    });
    storeA.applyThreadMessage("child-a", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(childA, [
        makeTask("task-grand", "child-a", "grand-1", {
          title: "Nested Checker",
          modelSelection: {
            instanceId: "codex",
            model: "gpt-6",
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          updatedAt: "2026-12-23T10:03:00Z",
        }),
      ]),
    });
    storeA.applyThreadMessage("grand-1", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(grand1),
    });
    storeA.applyThreadMessage("child-bare", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(childBare),
    });
    storeA.applyThreadMessage("child-done", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(childDone),
    });
    storeA.applyThreadMessage("parent-2", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(parent2, [
        makeTask("task-other", "parent-2", "child-other", {
          title: "Other Thread Worker",
        }),
      ]),
    });

    const storeB = registry.getStore(savedB.environmentId)!;
    const bParent = makeThread("b-parent", "Env B Parent");
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [],
      threads: [bParent],
    });
    storeB.applyThreadMessage("b-parent", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(bParent),
    });

    registry.activeEnvironmentId.set(savedA.environmentId);
    registry.activeThreadId.set("parent-1");
    ready.set(true);
  };

  const settleTaskA = () => {
    const id = envAId();
    if (id === null) return;
    const storeA = registry.getStore(id)!;
    storeA.applyThreadMessage("parent-1", {
      type: "delegatedTaskUpdated",
      seq: 3,
      task: makeTask("task-a", "parent-1", "child-a", {
        title: "Approval Helper",
        role: "reviewer",
        status: "cancelled",
        workState: "cancelled",
        hasPendingApproval: false,
        completedAt: "2026-12-23T10:05:00Z",
        updatedAt: "2026-12-23T10:05:00Z",
      }),
    });
  };

  const settleBare = () => {
    const id = envAId();
    if (id === null) return;
    const storeA = registry.getStore(id)!;
    storeA.applyThreadMessage("child-bare", {
      type: "threadUpdated",
      seq: 3,
      thread: makeThread("child-bare", "Follow-up Helper", {
        status: "interrupted",
        activeRunId: null,
        lineage: { parentThreadId: "parent-1", relationshipToParent: "subagent", rootThreadId: "parent-1" },
        updatedAt: "2026-12-23T10:05:00Z",
      }),
    });
  };

  return (
    <View class="flex-1 flex-col bg-background">
      <View class="flex-row flex-wrap items-center gap-1.5 border-b border-border/60 p-2">
        <Button testID="fx-init" onPress={() => void init()}>
          <Text>Init</Text>
        </Button>
        <Button
          testID="fx-switch-parent-2"
          onPress={() => {
            selectedSubagentId.set(null);
            registry.activeThreadId.set("parent-2");
          }}
        >
          <Text>Parent2</Text>
        </Button>
        <Button
          testID="fx-switch-parent-1"
          onPress={() => {
            selectedSubagentId.set(null);
            registry.activeThreadId.set("parent-1");
          }}
        >
          <Text>Parent1</Text>
        </Button>
        <Button
          testID="fx-switch-env-b"
          onPress={() => {
            const b = envBId();
            if (b === null) return;
            selectedSubagentId.set(null);
            registry.activeEnvironmentId.set(b);
            registry.activeThreadId.set("b-parent");
          }}
        >
          <Text>EnvB</Text>
        </Button>
        <Button
          testID="fx-switch-env-a"
          onPress={() => {
            const a = envAId();
            if (a === null) return;
            selectedSubagentId.set(null);
            registry.activeEnvironmentId.set(a);
            registry.activeThreadId.set("parent-1");
          }}
        >
          <Text>EnvA</Text>
        </Button>
        <Button
          testID="fx-settle-task-a"
          onPress={settleTaskA}
        >
          <Text>SettleA</Text>
        </Button>
        <Button
          testID="fx-settle-bare"
          onPress={settleBare}
        >
          <Text>SettleBare</Text>
        </Button>
        <Button
          testID="fx-toggle-parent-cb"
          onPress={() => useCustomParentCb.update((v) => !v)}
        >
          <Text>ToggleParentCb</Text>
        </Button>
        <Button
          testID="fx-select-grand-pane"
          onPress={() => selectedSubagentId.set("grand-1")}
        >
          <Text>OpenGrand</Text>
        </Button>
        <Button
          testID="fx-select-list"
          onPress={() => selectedSubagentId.set(null)}
        >
          <Text>List</Text>
        </Button>
        <Text testID="fx-last-main">{`main:${lastOpenedMain()}`}</Text>
        <Text testID="fx-last-parent">{`parent:${lastOpenedParent()}`}</Text>
      </View>

      <If when={ready()}>
        <View class="flex-1 min-h-0">
          <SubagentsTab
            registry={registry}
            selectedSubagentId={selectedSubagentId()}
            onSelectSubagent={(id) => selectedSubagentId.set(id)}
            onOpenInMainView={(id) => {
              lastOpenedMain.set(id);
              registry.activeThreadId.set(id);
            }}
            onOpenParent={
              useCustomParentCb()
                ? (id) => lastOpenedParent.set(id)
                : undefined
            }
            cancelTracker={tracker}
          />
        </View>
      </If>
    </View>
  );
}

mount(SubagentsFixture);
