import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ProjectShell,
  ThreadDetail,
  ThreadShell,
  ThreadTurnDiff,
  ThreadTurnRepositoryDiff,
} from "../contracts";
import type { CheckpointTurnDiffOptions } from "../runtime";
import { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";

const THREAD_IDS = ["t-multi", "t-empty", "t-truncated", "t-stale"] as const;

const API_DIFF =
  "diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -0,0 +1 @@\n+api change\n";
const WEB_DIFF =
  "diff --git a/src/web.ts b/src/web.ts\n--- a/src/web.ts\n+++ b/src/web.ts\n@@ -0,0 +1 @@\n+web change\n";
const RANGE_ONLY_DIFF =
  "diff --git a/src/range-only.ts b/src/range-only.ts\n--- a/src/range-only.ts\n+++ b/src/range-only.ts\n@@ -0,0 +1 @@\n+range only change\n";
const STALE_DIFF =
  "diff --git a/src/stale.ts b/src/stale.ts\n--- a/src/stale.ts\n+++ b/src/stale.ts\n@@ -0,0 +1 @@\n+stale thread change\n";
const TRUNCATED_API_DIFF =
  "diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -0,0 +1 @@\n+partial truncated change\n\n[truncated]";

const project: ProjectShell = {
  id: "proj-cp",
  title: "Checkpoint Project",
  workspaceRoot: "/tmp/checkpoint-project",
  defaultModelSelection: null,
  createdAt: "2026-12-23T00:00:00Z",
  updatedAt: "2026-12-23T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string): ThreadShell {
  return {
    id,
    projectId: "proj-cp",
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: "run-1",
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: `/tmp/${id}` },
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: (thread.id === "t-multi" ? ["m1", "m2"] : [thread.id.slice(2, 3) + "1"]).map((suffix, i) => ({
      id: "run-" + suffix, threadId: thread.id, ordinal: i === 0 ? 1 : 3,
      status: "completed" as const, providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection, runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode, createdBy: thread.createdBy, creationSource: thread.creationSource,
      requestedAt: thread.createdAt, startedAt: thread.createdAt, completedAt: thread.updatedAt, error: null,
    })),
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

function repository(
  name: string,
  repositoryPath: string,
  relativePath: string,
  diff: string,
): ThreadTurnRepositoryDiff {
  return { name, repositoryPath, relativePath, diff };
}

function multiRepositories(): ThreadTurnRepositoryDiff[] {
  return [
    repository("api", "/tmp/work/api", ".", API_DIFF),
    repository("web", "/tmp/work/web", "packages/web", WEB_DIFF),
  ];
}

function responseFor(
  threadId: string,
  options?: CheckpointTurnDiffOptions,
): ThreadTurnDiff {
  const from = options?.fromTurnCount ?? 0;
  const to = options?.toTurnCount ?? 2;
  if (threadId === "t-empty") {
    return {
      threadId,
      fromTurnCount: from,
      toTurnCount: to,
      diff: "",
      truncated: false,
      repositories: [
        repository("checkpoint-project", "/tmp/checkpoint-project", ".", ""),
      ],
    };
  }
  if (threadId === "t-truncated") {
    return {
      threadId,
      fromTurnCount: 0,
      toTurnCount: 2,
      diff: TRUNCATED_API_DIFF,
      truncated: true,
      repositories: [
        repository("api", "/tmp/work/api", ".", TRUNCATED_API_DIFF),
        repository("web", "/tmp/work/web", "packages/web", WEB_DIFF),
      ],
    };
  }
  if (threadId === "t-stale") {
    return {
      threadId,
      fromTurnCount: 0,
      toTurnCount: 1,
      diff: STALE_DIFF,
      truncated: false,
      repositories: [repository("stale", "/tmp/work/stale", ".", STALE_DIFF)],
    };
  }
  if (options?.fullThread === true) {
    return {
      threadId,
      fromTurnCount: 0,
      toTurnCount: 3,
      diff: `${API_DIFF}\n${WEB_DIFF}`,
      truncated: false,
      repositories: multiRepositories(),
    };
  }
  if (from === to) {
    return {
      threadId,
      fromTurnCount: from,
      toTurnCount: to,
      diff: "",
      truncated: false,
      repositories: [
        repository("checkpoint-project", "/tmp/checkpoint-project", ".", ""),
      ],
    };
  }
  if (from === 0 && to === 3) {
    return {
      threadId,
      fromTurnCount: 0,
      toTurnCount: 3,
      diff: RANGE_ONLY_DIFF,
      truncated: false,
      repositories: [
        repository("range", "/tmp/work/range", ".", RANGE_ONLY_DIFF),
      ],
    };
  }
  return {
    threadId,
    fromTurnCount: from,
    toTurnCount: to,
    diff: API_DIFF,
    truncated: false,
    repositories: [repository("api", "/tmp/work/api", ".", API_DIFF)],
  };
}

function CheckpointDiffRepositoriesFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const envId = signal<string | null>(null);
  const calls = signal(0);
  const heldCount = signal(0);
  const abortedCount = signal(0);
  const lastRequest = signal("none");

  let holdNext = false;
  const held: Array<{
    readonly threadId: string;
    readonly options: CheckpointTurnDiffOptions | undefined;
    readonly resolve: () => void;
  }> = [];

  const revision = signal(0);
  const activeInfo = computed(() => {
    revision();
    return `${ready() ? "ready" : "idle"}:${registry.activeThreadId() ?? "none"}:calls=${calls()}:held=${heldCount()}:aborted=${abortedCount()}:last=${lastRequest()}`;
  });

  const setup = async () => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7541,
      useTls: false,
      code: "pair-cp",
      deviceLabel: "Checkpoint Fixture",
    });
    envId.set(saved.environmentId);
    const internalConnections = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnections
      ?.get(saved.environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
    const store = registry.getStore(saved.environmentId)!;
    store.connectionState.set("connected");
    const threads = THREAD_IDS.map((threadId) => makeThread(threadId));
    store.applyShellMessage({
      type: "snapshot",
      seq: 10,
      projects: [project],
      threads,
    });
    for (const thread of threads) {
      store.applyThreadMessage(thread.id, {
        type: "snapshot",
        seq: 2,
        detail: makeDetail(thread),
      });
    }
    registry.selectEnvironmentProjectThread(saved.environmentId, "proj-cp", "t-multi");
    ready.set(true);
    revision.update((value) => value + 1);
  };

  registry.fetchCheckpointTurnDiff = async (
    _environmentId,
    threadId,
    options,
    signal,
  ): Promise<ThreadTurnDiff> => {
    calls.update((value) => value + 1);
    lastRequest.set(
      `${threadId}:${options?.fullThread === true ? "full" : `${options?.fromTurnCount ?? "?"}->${options?.toTurnCount ?? "?"}`}`,
    );
    revision.update((value) => value + 1);
    if (signal !== undefined) {
      let counted = false;
      signal.addEventListener?.("abort", () => {
        if (counted) return;
        counted = true;
        abortedCount.update((value) => value + 1);
        revision.update((value) => value + 1);
      });
    }
    const response = responseFor(threadId, options);
    if (holdNext) {
      holdNext = false;
      heldCount.update((value) => value + 1);
      revision.update((value) => value + 1);
      return await new Promise<ThreadTurnDiff>((resolve) => {
        held.push({
          threadId,
          options,
          resolve: () => resolve(response),
        });
      });
    }
    return response;
  };

  const selectThread = (threadId: string) => {
    const eid = envId();
    if (eid === null) return;
    registry.selectEnvironmentProjectThread(eid, "proj-cp", threadId);
    revision.update((value) => value + 1);
  };

  const armHold = () => {
    holdNext = true;
    revision.update((value) => value + 1);
  };

  const resolveHeld = () => {
    const next = held.shift();
    if (next === undefined) return;
    heldCount.update((value) => value - 1);
    revision.update((value) => value + 1);
    next.resolve();
  };

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 780 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-thread-multi" onPress={() => selectThread("t-multi")}>
          <Text class="text-xs">Multi</Text>
        </Button>
        <Button testID="fix-thread-empty" onPress={() => selectThread("t-empty")}>
          <Text class="text-xs">Empty</Text>
        </Button>
        <Button testID="fix-thread-truncated" onPress={() => selectThread("t-truncated")}>
          <Text class="text-xs">Truncated</Text>
        </Button>
        <Button testID="fix-thread-stale" onPress={() => selectThread("t-stale")}>
          <Text class="text-xs">Stale</Text>
        </Button>
        <Button testID="fix-hold-next" onPress={armHold}>
          <Text class="text-xs">Hold Next</Text>
        </Button>
        <Button testID="fix-resolve-held" onPress={resolveHeld}>
          <Text class="text-xs">Resolve Held</Text>
        </Button>
      </View>

      <Text testID="fix-active" class="text-xs font-mono text-muted-foreground">
        {activeInfo()}
      </Text>

      <View class="flex-1 min-h-0 border border-border rounded-md">
        <ChangesTab registry={registry} />
      </View>
    </View>
  );
}

mount(CheckpointDiffRepositoriesFixture);
