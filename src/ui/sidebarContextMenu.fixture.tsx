import { computed, mount, signal, Text, View } from "nsh";

import type { ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Sidebar } from "./Sidebar";
import type { WebStorageLike } from "./sidebarOrganization";
import type { AsyncStorageLike } from "./sidebarSnooze";

const backendData = new Map<string, string>();
const organizationStorage: WebStorageLike = {
  getItem: (key) => backendData.get(key) ?? null,
  setItem: (key, value) => {
    backendData.set(key, value);
  },
  removeItem: (key) => {
    backendData.delete(key);
  },
};

const snoozeData = new Map<string, string>();
const snoozeStorage: AsyncStorageLike = {
  getItem: (key) => snoozeData.get(key) ?? null,
  setItem: (key, value) => {
    snoozeData.set(key, value);
  },
  removeItem: (key) => {
    snoozeData.delete(key);
  },
};

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  createdAt: string,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
  overrides: Partial<ThreadShell> = {},
): ThreadShell {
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
    createdAt: updatedAt,
    updatedAt,
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/srv/work/app" },
    ...overrides,
  };
}

export function SidebarContextMenuFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const copiedText = signal("");
  const settingsTarget = signal("none");
  const resetCount = signal(0);

  const activeSummary = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const proj = registry.activeProjectId() ?? "none";
    const thr = registry.activeThreadId() ?? "none";
    return `${env}:${proj}:${thr}`;
  });

  const setup = async () => {
    (globalThis as {
      navigator?: { clipboard?: { writeText: (text: string) => Promise<void> } };
    }).navigator = {
      ...(globalThis as { navigator?: object }).navigator,
      clipboard: {
        writeText: async (text: string) => {
          copiedText.set(text);
        },
      },
    };
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7591,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7592,
      useTls: false,
      code: "invite-beta",
      deviceLabel: "Test",
    });

    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-a-work", "Work", "/srv/work/app", "2026-12-10T00:00:00Z"),
      makeProject("proj-a-docs", "Docs", "/srv/docs", "2026-12-09T00:00:00Z"),
    ]);
    storeA.threads.set([
      makeThread("alpha-thread", "proj-a-work", "Alpha Thread", "2026-12-23T10:00:00Z"),
      makeThread("alpha-second", "proj-a-work", "Alpha Second", "2026-12-23T09:00:00Z", {
        status: "running",
      }),
      makeThread("alpha-docs-thread", "proj-a-docs", "Docs Thread", "2026-12-23T08:00:00Z"),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-b-work", "Work", "/srv/work/app", "2026-12-11T00:00:00Z"),
    ]);
    storeB.threads.set([
      makeThread("beta-thread", "proj-b-work", "Beta Thread", "2026-12-23T11:00:00Z"),
    ]);

    registry.selectEnvironmentProjectThread("env-alpha", "proj-a-work", "alpha-thread");
    status.set("ready");
  };

  void setup().catch((error) => {
    status.set(`error:${error instanceof Error ? error.message : String(error)}`);
  });

  return (
    <View class="h-screen w-screen flex-row bg-background text-foreground">
      <View class="h-full shrink-0" style={{ width: 280 }}>
        <Sidebar
          registry={registry}
          onOpenPairing={() => undefined}
          onOpenProjectSettings={(projectId) => settingsTarget.set(projectId)}
          onResetSidebarWidth={() => resetCount.update((count) => count + 1)}
          organizationStorage={organizationStorage}
          snoozeStorage={snoozeStorage}
          nowProvider={() => Date.parse("2026-12-23T12:00:00Z")}
        />
      </View>
      <View class="flex-1 p-4 gap-2">
        <Text testID="fixture-status">{status()}</Text>
        <Text testID="fixture-active">{activeSummary()}</Text>
        <Text testID="fixture-copied">{`copied:${copiedText()}`}</Text>
        <Text testID="fixture-settings">{`settings:${settingsTarget()}`}</Text>
        <Text testID="fixture-reset">{`reset:${resetCount()}`}</Text>
      </View>
    </View>
  );
}

mount(() => <SidebarContextMenuFixture />);
