import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ProjectShell,
  ThreadDetail,
  ThreadShell,
  ThreadTurnDiff,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";
import { RightPanel } from "./RightPanel";

const THREAD_IDS = ["t-review", "t-other"] as const;

function makeThread(id: string): ThreadShell {
  const projectId = "proj-review";
  return {
    id,
    projectId,
    title: id === "t-review" ? "Review A" : "Review B",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: id === "t-review" ? "run-m1" : null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    workspace: {
      mode: "shared",
      backend: "git-worktree",
      rootPath: id === "t-review" ? "/tmp/review-project" : "/tmp/other-project",
    },
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  const runs =
    thread.id === "t-review"
      ? [
          {
            id: "run-m1",
            threadId: thread.id,
            ordinal: 1,
            status: "completed" as const,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdBy: thread.createdBy,
            creationSource: thread.creationSource,
            requestedAt: thread.createdAt,
            startedAt: thread.createdAt,
            completedAt: thread.updatedAt,
            error: null,
          },
        ]
      : [];
  return {
    thread,
    runs,
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

const ROOT_SHARED_DIFF =
  "diff --git a/src/shared.ts b/src/shared.ts\n--- a/src/shared.ts\n+++ b/src/shared.ts\n@@ -0,0 +1 @@\n+root shared line\n";
const WEB_SHARED_DIFF =
  "diff --git a/src/shared.ts b/src/shared.ts\n--- a/src/shared.ts\n+++ b/src/shared.ts\n@@ -0,0 +1 @@\n+web shared line\n";

const CHECKPOINT_RESPONSE: ThreadTurnDiff = {
  threadId: "t-review",
  fromTurnCount: 0,
  toTurnCount: 1,
  diff: `${ROOT_SHARED_DIFF}\n${WEB_SHARED_DIFF}`,
  truncated: false,
  repositories: [
    {
      name: "api",
      repositoryPath: "/work/api",
      relativePath: ".",
      diff: ROOT_SHARED_DIFF,
    },
    {
      name: "web",
      repositoryPath: "/work/web",
      relativePath: "packages/web",
      diff: WEB_SHARED_DIFF,
    },
  ],
};

function ReviewCommitAnnotationsFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const revision = signal(0);
  const diffCalls = signal(0);
  const heldCount = signal(0);
  const lastDiffRequest = signal("none");
  const savedEnvA = signal<string | null>(null);
  const savedEnvB = signal<string | null>(null);
  const panelOpen = signal(true);
  const rightPanelShell = signal(false);
  const openedFiles = signal<string[]>([]);
  const readCalls = signal<string[]>([]);
  const heldReads = signal(0);
  const requestedFile = signal<{ path: string; line?: number } | null>(null);
  const workFileContent = signal(
    "const first = 1;\nconst changed = 2;\nconst third = 3;\nconst fourth = 4;\n",
  );

  let holdNextDiff = false;
  let holdNextRead = false;
  const held: Array<() => Promise<void>> = [];
  const heldReadResolvers: Array<() => void> = [];

  const activeInfo = computed(() => {
    revision();
    return `${ready() ? "ready" : "idle"}:${registry.activeThreadId() ?? "none"}:diffCalls=${diffCalls()}:hold=${heldCount()}:last=${lastDiffRequest()}:env=${registry.activeEnvironmentId() ?? "none"}`;
  });

  const stopSupervisor = async (environmentId: string) => {
    const internalConnections = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnections
      ?.get(environmentId)
      ?.supervisor.stop({ preserveStoreState: true });
  };

  const seedStores = (
    environmentA: string,
    environmentB: string,
  ) => {
    const project: ProjectShell = {
      id: "proj-review",
      title: "Review Project",
      workspaceRoot: "/tmp/review-project",
      defaultModelSelection: null,
      createdAt: "2026-12-23T00:00:00Z",
      updatedAt: "2026-12-23T00:00:00Z",
      archivedAt: null,
    };
    const threads = THREAD_IDS.map((threadId) => makeThread(threadId));
    for (const environmentId of [environmentA, environmentB]) {
      const store = registry.getStore(environmentId)!;
      store.connectionState.set("connected");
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
    }
    savedEnvA.set(environmentA);
    savedEnvB.set(environmentB);
    registry.selectEnvironmentProjectThread(environmentA, "proj-review", "t-review");
    ready.set(true);
    revision.update((value) => value + 1);
  };

  const setup = async () => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7621,
      useTls: false,
      code: "pair-review",
      deviceLabel: "Review Fixture",
    });
    const savedSecond = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7622,
      useTls: false,
      code: "pair-review-b",
      deviceLabel: "Review Fixture B",
    });
    await stopSupervisor(saved.environmentId);
    await stopSupervisor(savedSecond.environmentId);
    seedStores(saved.environmentId, savedSecond.environmentId);
  };

  const setupReopen = async () => {
    await registry.init();
    const environments = registry.environments().map((entry) => entry.environmentId);
    const environmentA =
      environments.find((entry) => entry === "env-review") ??
      environments[0];
    const environmentB =
      environments.find((entry) => entry === "env-review-b") ??
      environments.find((entry) => entry !== environmentA) ??
      environmentA;
    if (environmentA === undefined) return;
    await stopSupervisor(environmentA);
    await stopSupervisor(environmentB);
    seedStores(environmentA, environmentB);
  };

  const originalFetchVcsDiff = registry.fetchVcsDiff.bind(registry);
  registry.fetchVcsDiff = async (
    environmentId,
    threadId,
    path,
    staged,
    signal,
    options,
  ) => {
    diffCalls.update((value) => value + 1);
    lastDiffRequest.set(
      JSON.stringify({
        threadId,
        path,
        staged,
        scope: options?.scope ?? null,
        targetRef: options?.targetRef ?? null,
        baseRef: options?.baseRef ?? null,
        ignoreWhitespace: options?.ignoreWhitespace ?? null,
      }),
    );
    revision.update((value) => value + 1);
    if (holdNextDiff) {
      holdNextDiff = false;
      heldCount.update((value) => value + 1);
      revision.update((value) => value + 1);
      return await new Promise((resolve, reject) => {
        held.push(async () => {
          try {
            resolve(
              await originalFetchVcsDiff(
                environmentId,
                threadId,
                path,
                staged,
                signal,
                options,
              ),
            );
          } catch (error) {
            reject(error);
          }
        });
      });
    }
    return await originalFetchVcsDiff(
      environmentId,
      threadId,
      path,
      staged,
      signal,
      options,
    );
  };

  registry.fetchCheckpointTurnDiff = async () => CHECKPOINT_RESPONSE;

  registry.listFiles = async (_environmentId, _threadId, dir) => {
    if (dir === undefined) {
      return [
        { path: "src", name: "src", isDir: true, sizeBytes: 0 },
        { path: "src/work.ts", name: "work.ts", isDir: false, sizeBytes: 64 },
      ];
    }
    if (dir === "src") {
      return [
        { path: "src/work.ts", name: "work.ts", isDir: false, sizeBytes: 64 },
      ];
    }
    return [];
  };

  registry.readFile = async (_environmentId, _threadId, path, signal) => {
    readCalls.update((list) => [...list, path]);
    if (holdNextRead) {
      holdNextRead = false;
      heldReads.update((value) => value + 1);
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted === true) {
          reject(new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
        heldReadResolvers.push(resolve);
      });
    }
    const content = path === "src/work.ts" ? workFileContent() : undefined;
    if (content === undefined) throw new Error(`file not found: ${path}`);
    return {
      exists: true,
      path,
      content,
      sha256: `sha:${path}:${content.length}`,
      sizeBytes: content.length,
      binary: false,
      truncated: false,
    };
  };

  const handleOpenFile = (path: string, line?: number) => {
    openedFiles.update((list) => [
      ...list,
      line === undefined ? path : `${path}@${line}`,
    ]);
    requestedFile.set(line === undefined ? { path } : { path, line });
  };

  const selectThread = (threadId: string) => {
    const env = registry.activeEnvironmentId();
    if (env === null) return;
    revision();
    registry.selectEnvironmentProjectThread(env, "proj-review", threadId);
    revision.update((value) => value + 1);
  };

  const selectEnvironment = (environmentId: string | null) => {
    if (environmentId === null) return;
    revision();
    registry.selectEnvironmentProjectThread(environmentId, "proj-review", "t-review");
    revision.update((value) => value + 1);
  };

  return (
    <View class="flex-1 bg-background p-2 gap-2" style={{ height: 780 }}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Button testID="fix-setup" onPress={() => void setup()}>
          <Text class="text-xs">Setup</Text>
        </Button>
        <Button testID="fix-setup-reopen" onPress={() => void setupReopen()}>
          <Text class="text-xs">Reopen</Text>
        </Button>
        <Button testID="fix-env-a" onPress={() => selectEnvironment(savedEnvA())}>
          <Text class="text-xs">Env A</Text>
        </Button>
        <Button testID="fix-env-b" onPress={() => selectEnvironment(savedEnvB())}>
          <Text class="text-xs">Env B</Text>
        </Button>
        <Button testID="fix-thread-a" onPress={() => selectThread("t-review")}>
          <Text class="text-xs">Thread A</Text>
        </Button>
        <Button testID="fix-thread-b" onPress={() => selectThread("t-other")}>
          <Text class="text-xs">Thread B</Text>
        </Button>
        <Button
          testID="fix-toggle-panel"
          onPress={() => panelOpen.update((open) => !open)}
        >
          <Text class="text-xs">Toggle Panel</Text>
        </Button>
        <Button
          testID="fix-shell-right"
          onPress={() => rightPanelShell.update((value) => !value)}
        >
          <Text class="text-xs">Right Panel</Text>
        </Button>
        <Button
          testID="fix-hold-read"
          onPress={() => {
            holdNextRead = true;
          }}
        >
          <Text class="text-xs">Hold Read</Text>
        </Button>
        <Button
          testID="fix-release-read"
          onPress={() => {
            const resolve = heldReadResolvers.shift();
            if (resolve === undefined) return;
            heldReads.update((value) => value - 1);
            resolve();
          }}
        >
          <Text class="text-xs">Release Read</Text>
        </Button>
        <Button
          testID="fix-drift-work"
          onPress={() =>
            workFileContent.set(
              "const first = 1;\nconst changed = 999;\nconst third = 3;\nconst fourth = 4;\n",
            )
          }
        >
          <Text class="text-xs">Drift File</Text>
        </Button>
        <Button
          testID="fix-restore-work"
          onPress={() =>
            workFileContent.set(
              "const first = 1;\nconst changed = 2;\nconst third = 3;\nconst fourth = 4;\n",
            )
          }
        >
          <Text class="text-xs">Restore File</Text>
        </Button>
        <Button
          testID="fix-hold-diff"
          onPress={() => {
            holdNextDiff = true;
          }}
        >
          <Text class="text-xs">Hold Diff</Text>
        </Button>
        <Button
          testID="fix-resolve-diff"
          onPress={() => {
            const next = held.shift();
            if (next === undefined) return;
            heldCount.update((value) => value - 1);
            revision.update((value) => value + 1);
            void next();
          }}
        >
          <Text class="text-xs">Resolve Diff</Text>
        </Button>
      </View>

      <Text testID="fix-active" class="text-xs font-mono text-muted-foreground">
        {activeInfo()}
      </Text>
      <Text testID="fix-opened-files" class="text-xs font-mono text-muted-foreground">
        {`opened:${openedFiles().join(",")}`}
      </Text>
      <Text testID="fix-read-calls" class="text-xs font-mono text-muted-foreground">
        {`${readCalls().join(",")}:held=${heldReads()}`}
      </Text>

      <View class="flex-1 min-h-0 border border-border rounded-md">
        <If when={panelOpen()}>
          <If when={!rightPanelShell()}>
            <ChangesTab registry={registry} onOpenFile={handleOpenFile} />
          </If>
          <If when={rightPanelShell()}>
            <RightPanel
              registry={registry}
              requestedFilePath={requestedFile()?.path ?? null}
              requestedFileLine={requestedFile()?.line}
              onClearRequestedFile={() => requestedFile.set(null)}
              onOpenFile={handleOpenFile}
            />
          </If>
        </If>
        <If when={!panelOpen()}>
          <View class="flex-1 items-center justify-center">
            <Text testID="fix-panel-hidden" class="text-xs text-muted-foreground">
              Panel hidden
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

mount(ReviewCommitAnnotationsFixture);
