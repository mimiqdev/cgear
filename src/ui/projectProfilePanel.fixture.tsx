import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { CommandReceipt, EnvironmentId, ProjectId, ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry, type OrchestrationCommandInput } from "../runtime";
import { SettingsDialog } from "./SettingsDialog";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  overrides?: Partial<ProjectShell>,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-12-20T09:00:00Z",
    updatedAt: "2026-12-23T10:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeThread(id: string, projectId: string, title: string): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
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
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/work/repo" },
  };
}

export function ProjectProfilePanelFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const open = signal(false);
  const initialSection = signal<string | undefined>("projects");
  const initialProjectId = signal<ProjectId | null>(null);
  const copiedLog = signal("");
  const slowAlphaMode = signal<"off" | "save-fail" | "delete-ok">("off");
  const slowEvents = signal<string[]>([]);

  const origDispatch = registry.dispatchCommand.bind(registry);
  registry.dispatchCommand = async (
    envId: EnvironmentId,
    command: OrchestrationCommandInput,
  ): Promise<CommandReceipt> => {
    const mode = slowAlphaMode();
    if (envId === "env-alpha" && command.type === "projectUpdate" && mode === "save-fail") {
      slowEvents.update((list) => [...list, "alpha-save-started"]);
      await new Promise((resolve) => setTimeout(resolve, 260));
      slowEvents.update((list) => [...list, "alpha-save-settled"]);
      throw new Error("alpha slow boom");
    }
    if (envId === "env-alpha" && command.type === "projectDelete" && mode === "delete-ok") {
      slowEvents.update((list) => [...list, "alpha-delete-started"]);
      await new Promise((resolve) => setTimeout(resolve, 260));
      slowEvents.update((list) => [...list, "alpha-delete-settled"]);
      return origDispatch(envId, command);
    }
    return origDispatch(envId, command);
  };

  const selectionSummary = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const proj = registry.activeProjectId() ?? "none";
    const thr = registry.activeThreadId() ?? "none";
    return `sel:${env}:${proj}:${thr}`;
  });

  const setup = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7381,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7382,
      useTls: false,
      code: "invite-beta",
      deviceLabel: "Test",
    });

    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("shared-proj", "Repo", "/work/repo"),
      makeProject("alpha-dup", "Repo", "/alt/repo"),
      makeProject("alpha-unlisted", "Unlisted", "/srv/unlisted", {
        defaultModelSelection: { instanceId: "pi", model: "removed-model" },
      }),
      makeProject("alpha-arch", "Legacy", "/srv/legacy", {
        archivedAt: "2026-12-21T00:00:00Z",
      }),
    ]);
    storeA.threads.set([
      makeThread("thr-a1", "shared-proj", "Alpha Repo Thread"),
      makeThread("thr-a2", "alpha-dup", "Alpha Dup Thread"),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("shared-proj", "Repo", "/work/repo"),
      makeProject("beta-only", "Beta App", "/beta/app"),
    ]);
    storeB.threads.set([makeThread("thr-b1", "shared-proj", "Beta Repo Thread")]);

    registry.selectEnvironmentProjectThread("env-alpha", "shared-proj", "thr-a1");
    status.set("ready");
  };

  void setup().catch((err) => {
    status.set(`error:${err instanceof Error ? err.message : String(err)}`);
  });

  const openWith = (projId: ProjectId | null) => {
    initialSection.set("projects");
    initialProjectId.set(projId);
    open.set(true);
  };

  const echoRenameAlphaShared = () => {
    const storeA = registry.getStore("env-alpha");
    if (storeA === null) return;
    storeA.projects.update((list) =>
      list.map((p) =>
        p.id === "shared-proj"
          ? { ...p, title: "Renamed Repo", updatedAt: "2026-12-23T12:00:00Z" }
          : p,
      ),
    );
  };

  const setClipboardMissing = () => {
    (globalThis as { navigator?: unknown }).navigator = undefined;
  };

  const setClipboardWorking = () => {
    (globalThis as { navigator?: unknown }).navigator = {
      clipboard: {
        writeText: async (text: string) => {
          copiedLog.set(`copied:${text}`);
        },
      },
    };
  };

  return (
    <View class="h-screen w-screen bg-background text-foreground p-4 gap-3">
      <Text testID="fixture-status">{status()}</Text>
      <Text testID="fixture-selection">{selectionSummary()}</Text>
      <Text testID="fixture-open">{open() ? "dialog:open" : "dialog:closed"}</Text>
      <Text testID="fixture-copied">{copiedLog()}</Text>
      <Text testID="fixture-slow-events">{slowEvents().join(",")}</Text>

      <View class="flex-row flex-wrap gap-2">
        <Button testID="fixture-open-all" onPress={() => openWith(null)}>
          <Text class="text-xs">Open All</Text>
        </Button>
        <Button testID="fixture-open-shared" onPress={() => openWith("shared-proj")}>
          <Text class="text-xs">Open Shared</Text>
        </Button>
        <Button testID="fixture-open-unlisted" onPress={() => openWith("alpha-unlisted")}>
          <Text class="text-xs">Open Unlisted</Text>
        </Button>
        <Button testID="fixture-open-missing" onPress={() => openWith("missing-proj")}>
          <Text class="text-xs">Open Missing</Text>
        </Button>
        <Button testID="fixture-close" onPress={() => open.set(false)}>
          <Text class="text-xs">Close</Text>
        </Button>
        <Button testID="fixture-slow-save" onPress={() => slowAlphaMode.set("save-fail")}>
          <Text class="text-xs">Slow Save</Text>
        </Button>
        <Button testID="fixture-slow-delete" onPress={() => slowAlphaMode.set("delete-ok")}>
          <Text class="text-xs">Slow Delete</Text>
        </Button>
        <Button testID="fixture-echo-rename" onPress={echoRenameAlphaShared}>
          <Text class="text-xs">Echo Rename</Text>
        </Button>
        <Button testID="fixture-clipboard-missing" onPress={setClipboardMissing}>
          <Text class="text-xs">Clipboard Missing</Text>
        </Button>
        <Button testID="fixture-clipboard-ok" onPress={setClipboardWorking}>
          <Text class="text-xs">Clipboard OK</Text>
        </Button>
      </View>

      <SettingsDialog
        registry={registry}
        open={open()}
        onOpenChange={(next) => open.set(next)}
        initialSection={initialSection()}
        initialProjectId={initialProjectId()}
      />
    </View>
  );
}

mount(() => <ProjectProfilePanelFixture />);
