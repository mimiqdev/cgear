import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  CommandReceipt,
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadSearchResult,
  ThreadShell,
  TurnItemId,
} from "../contracts";
import { ClientRegistry, type OrchestrationCommandInput } from "../runtime";
import { CommandPalette } from "./CommandPalette";
import type { CommandPaletteSettingsTarget } from "./commandPalette";
import { createKeybindingsStore } from "./keybindings";

function makeProject(
  id: string,
  title: string,
  defaultModel: { instanceId: string; model: string; options: [] } | null = null,
): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot: `/tmp/cgear-a07/${id}`,
    defaultModelSelection: defaultModel,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
  return {
    id: id as ThreadId,
    projectId: projectId as ProjectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: null,
      rootThreadId: id as ThreadId,
      relationshipToParent: null,
    },
    status: overrides.status ?? "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 2,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-20T00:00:00Z",
    archivedAt: overrides.archivedAt ?? null,
    pinnedAt: overrides.pinnedAt,
    workspace: overrides.workspace,
  };
}

export function CommandPaletteFixture() {
  const registry = new ClientRegistry();
  const keybindings = createKeybindingsStore(
    {
      getItem: async () =>
        JSON.stringify({
          overrides: {
            "settings.toggle": { key: "mod+shift+o", when: "always" },
            "commandPalette.toggle": { key: "mod+shift+p", when: "always" },
          },
        }),
      setItem: async () => {},
      removeItem: async () => {},
    },
    { platform: "linux" },
  );

  const open = signal(false);
  const ready = signal(false);
  const failBetaSearch = signal(false);
  const staleRaceMode = signal(false);
  const eventLog = signal<string[]>([]);
  const focusRestoredCount = signal(0);
  const triggerRef: { current: { focus?: () => void; isConnected?: boolean } | null } = {
    current: null,
  };

  const pushLog = (entry: string) => {
    eventLog.update((list) => [...list.slice(-14), entry]);
  };

  const origDispatch = registry.dispatchCommand.bind(registry);
  registry.dispatchCommand = async (
    envId: EnvironmentId,
    command: OrchestrationCommandInput,
  ): Promise<CommandReceipt> => {
    if (command.type === "threadCreate") {
      pushLog(`create:${envId}:${command.projectId}:${command.modelSelection.model}`);
    } else if (command.type === "threadUpdate") {
      pushLog(`update:${envId}:${command.threadId}:pinned=${String(command.pinned)}`);
    } else if (command.type === "threadArchive") {
      pushLog(`archive:${envId}:${command.threadId}`);
    } else if (command.type === "threadUnarchive") {
      pushLog(`unarchive:${envId}:${command.threadId}`);
    } else if (command.type === "threadFork") {
      pushLog(`fork:${envId}:${command.sourceThreadId}`);
    } else if (command.type === "threadDelete") {
      pushLog(`delete:${envId}:${command.threadId}`);
    }
    return origDispatch(envId, command);
  };

  registry.searchThreads = async (
    envId: EnvironmentId,
    query: string,
    _options,
    signalAbort,
  ): Promise<ThreadSearchResult> => {
    pushLog(`search:${envId}:${query}`);
    if (staleRaceMode() && query === "old") {
      await new Promise((resolve) => setTimeout(resolve, 180));
      return {
        query,
        hits: [
          {
            threadId: "thr-stale" as ThreadId,
            projectId: "proj-alpha" as ProjectId,
            threadTitle: "STALE RESULT",
            itemId: "item-stale" as TurnItemId,
            snippet: "must never appear",
            updatedAt: "2026-12-20T00:00:00Z",
          },
        ],
      };
    }
    if (signalAbort?.aborted) {
      throw new Error("aborted");
    }
    if (envId === "env-beta" && failBetaSearch()) {
      throw new Error("beta unreachable");
    }
    if (envId === "env-alpha") {
      return {
        query,
        hits: [
          {
            threadId: "thr-alpha-1" as ThreadId,
            projectId: "proj-alpha" as ProjectId,
            threadTitle: "Alpha Search Hit",
            itemId: "item-alpha-42" as TurnItemId,
            snippet: `Alpha matched ${query}`,
            updatedAt: "2026-12-20T02:00:00Z",
          },
        ],
      };
    }
    return {
      query,
      hits: [
        {
          threadId: "thr-beta-1" as ThreadId,
          projectId: "proj-beta" as ProjectId,
          threadTitle: "Beta Search Hit",
          itemId: "item-beta-99" as TurnItemId,
          snippet: `Beta matched ${query}`,
          updatedAt: "2026-12-20T01:00:00Z",
        },
      ],
    };
  };

  const setup = async () => {
    await keybindings.hydrate();
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7591,
      useTls: false,
      code: "alpha",
      deviceLabel: "Alpha",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7592,
      useTls: false,
      code: "beta",
      deviceLabel: "Beta",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7593,
      useTls: false,
      code: "gamma",
      deviceLabel: "Gamma",
    });
    // This fixture drives connectivity explicitly and has no WS endpoint.
    // A background reconnect must not overwrite the seeded search state.
    for (const id of ["env-alpha", "env-beta", "env-gamma"]) {
      await registry.getConnection(id)?.supervisor.stop({ preserveStoreState: true });
    }
    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-alpha", "Alpha Repo", {
        instanceId: "pi",
        model: "alpha-default-model",
        options: [],
      }),
    ]);
    storeA.threads.set([
      makeThread("thr-alpha-1", "proj-alpha", "Alpha One", {
        pinnedAt: "2026-12-20T00:00:00Z",
        workspace: {
          mode: "worktree",
          backend: "git-worktree",
          rootPath: "/tmp/wt-alpha",
          branch: "feat/a07-palette",
        },
      }),
      makeThread("thr-alpha-2", "proj-alpha", "Alpha Running", {
        status: "running",
      }),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-beta", "Beta Repo", {
        instanceId: "pi",
        model: "beta-default-model",
        options: [],
      }),
    ]);
    storeB.threads.set([
      makeThread("thr-beta-1", "proj-beta", "Beta One"),
    ]);

    const storeC = registry.getStore("env-gamma")!;
    storeC.connectionState.set("disconnected");
    storeC.projects.set([makeProject("proj-gamma", "Gamma Repo", null)]);

    registry.selectEnvironmentProjectThread("env-alpha", "proj-alpha", "thr-alpha-1");
    ready.set(true);
  };

  void setup();

  return (
    <View class="h-full w-full flex-col gap-2 bg-background p-4 text-foreground">
      <View class="flex-row flex-wrap items-center gap-2">
        <Button
          ref={(el) => {
            triggerRef.current = el as { focus?: () => void; isConnected?: boolean } | null;
          }}
          testID="a07-open-palette"
          onPress={() => open.set(true)}
          onFocusIn={() => focusRestoredCount.update((n) => n + 1)}
          class="rounded border border-border px-3 py-1 text-xs"
        >
          <Text>Open Palette</Text>
        </Button>
        <Button
          testID="a07-toggle-fail-beta"
          onPress={() => failBetaSearch.update((v) => !v)}
          class="rounded border border-border px-3 py-1 text-xs"
        >
          <Text>{`FailBeta:${String(failBetaSearch())}`}</Text>
        </Button>
        <Button
          testID="a07-toggle-stale-race"
          onPress={() => staleRaceMode.update((v) => !v)}
          class="rounded border border-border px-3 py-1 text-xs"
        >
          <Text>{`StaleRace:${String(staleRaceMode())}`}</Text>
        </Button>
        <Button
          testID="a07-select-running"
          onPress={() =>
            registry.selectEnvironmentProjectThread("env-alpha", "proj-alpha", "thr-alpha-2")
          }
          class="rounded border border-border px-3 py-1 text-xs"
        >
          <Text>Select Running</Text>
        </Button>
        <Button
          testID="a07-select-idle"
          onPress={() =>
            registry.selectEnvironmentProjectThread("env-alpha", "proj-alpha", "thr-alpha-1")
          }
          class="rounded border border-border px-3 py-1 text-xs"
        >
          <Text>Select Idle</Text>
        </Button>
      </View>

      <Text testID="a07-ready">{`ready:${String(ready())}`}</Text>
      <Text testID="a07-theme">{`theme:${registry.theme()}`}</Text>
      <Text testID="a07-focus-count">{`focus:${focusRestoredCount()}`}</Text>
      <Text testID="a07-active">{`active:${registry.activeEnvironmentId() ?? "none"}:${registry.activeProjectId() ?? "none"}:${registry.activeThreadId() ?? "none"}`}</Text>
      <View class="flex-col gap-0.5">
        <Each of={eventLog()} key={(entry, idx) => `${idx}:${entry}`}>
          {(entry) => <Text class="text-xs font-mono">{entry()}</Text>}
        </Each>
      </View>

      <CommandPalette
        registry={registry}
        keybindings={keybindings}
        open={open()}
        onOpenChange={(next) => open.set(next)}
        searchDebounceMs={10}
        returnFocusTo={() => ({
          isConnected: true,
          focus: () => {
            focusRestoredCount.update((n) => n + 1);
            triggerRef.current?.focus?.();
          },
        })}
        onOpenPairing={() => pushLog("open-pairing")}
        onToggleInspector={() => pushLog("toggle-inspector")}
        onOpenSettings={() => pushLog("open-settings")}
        onOpenAddProject={() => pushLog("open-add-project")}
        onCreateScratchProject={() => pushLog("create-scratch")}
        onOpenSettingsTarget={(target: CommandPaletteSettingsTarget) =>
          pushLog(`setting:${target.section}:${target.targetId}:${target.environmentId ?? "none"}`)
        }
        onSelectSearchHit={(envId, projectId, threadId, itemId) => {
          pushLog(`jump:${envId}:${projectId}:${threadId}:${itemId ?? "null"}`);
          registry.selectEnvironmentProjectThread(envId, projectId, threadId);
        }}
      />
    </View>
  );
}

mount(CommandPaletteFixture);
