import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Sidebar } from "./Sidebar";
import {
  projectIdentityKey,
  SIDEBAR_ORGANIZATION_STORAGE_KEY,
  type WebStorageLike,
} from "./sidebarOrganization";

const backingData = new Map<string, string>();
const memoryStorage: WebStorageLike = {
  getItem: (key) => backingData.get(key) ?? null,
  setItem: (key, value) => {
    backingData.set(key, value);
  },
  removeItem: (key) => {
    backingData.delete(key);
  },
};

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  createdAt: string,
  updatedAt = createdAt,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt,
    updatedAt,
    archivedAt: null,
  };
}

function makeThread(
  id: string,
  projectId: string,
  title: string,
  updatedAt: string,
  createdAt = updatedAt,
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
    createdAt,
    updatedAt,
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/srv/work/app" },
  };
}

export function SidebarOrganizationFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const sidebarKey = signal(0);
  const storedSnapshot = signal("");

  const syncSnapshot = () => {
    storedSnapshot.set(memoryStorage.getItem(SIDEBAR_ORGANIZATION_STORAGE_KEY) ?? "");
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
      makeProject("proj-a-work", "app", "/srv/work/app", "2026-12-10T00:00:00Z"),
      makeProject("proj-a-personal", "app", "/srv/personal/app", "2026-12-20T00:00:00Z"),
      makeProject("proj-a-docs", "docs", "/srv/docs", "2026-12-01T00:00:00Z"),
    ]);
    storeA.threads.set([
      makeThread("shared-thr", "proj-a-work", "Alpha Work Chat", "2026-12-22T01:00:00Z", "2026-12-12T00:00:00Z"),
      makeThread("thr-personal", "proj-a-personal", "Personal Chat", "2026-12-21T01:00:00Z", "2026-12-20T00:00:00Z"),
      makeThread("thr-docs", "proj-a-docs", "Docs Chat", "2026-12-23T09:00:00Z", "2026-12-02T00:00:00Z"),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-b-work", "app", "/srv/work/app", "2026-12-15T00:00:00Z"),
    ]);
    storeB.threads.set([
      makeThread("shared-thr", "proj-b-work", "Beta Work Chat", "2026-12-23T05:00:00Z"),
    ]);

    registry.selectEnvironmentProjectThread("env-alpha", "proj-a-work", "shared-thr");
    syncSnapshot();
    status.set("ready");
  };

  void setup().catch((err) => {
    status.set(`error:${err instanceof Error ? err.message : String(err)}`);
  });

  const remountSidebar = () => {
    syncSnapshot();
    sidebarKey.update((n) => n + 1);
  };

  const seedOverrideSplit = () => {
    memoryStorage.setItem(
      SIDEBAR_ORGANIZATION_STORAGE_KEY,
      JSON.stringify({
        projectGroupingMode: "repository_path",
        projectGroupingOverrides: {
          [projectIdentityKey("env-beta", "proj-b-work")]: "separate",
        },
        projectSortOrder: "updated_at",
        manualProjectOrder: [],
        collapsedGroups: {},
      }),
    );
    remountSidebar();
  };

  const clearPrefs = () => {
    backingData.clear();
    remountSidebar();
  };

  return (
    <View class="h-screen w-screen flex-row bg-background text-foreground">
      <View class="w-[280px] h-full shrink-0">
        <Each of={[sidebarKey()]} key={(k) => String(k)}>
          {() => (
            <Sidebar
              registry={registry}
              onOpenPairing={() => undefined}
              organizationStorage={memoryStorage}
            />
          )}
        </Each>
      </View>
      <View class="flex-1 p-4 gap-2">
        <Text testID="fixture-status">{status()}</Text>
        <Text testID="fixture-selection">{selectionSummary()}</Text>
        <Text testID="fixture-storage">{storedSnapshot()}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Button
            testID="fixture-remount"
            onPress={remountSidebar}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Remount</Text>
          </Button>
          <Button
            testID="fixture-read-storage"
            onPress={syncSnapshot}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Read Storage</Text>
          </Button>
          <Button
            testID="fixture-seed-override"
            onPress={seedOverrideSplit}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Seed Override</Text>
          </Button>
          <Button
            testID="fixture-clear-prefs"
            onPress={clearPrefs}
            class="rounded border border-border px-2 py-1"
          >
            <Text class="text-xs">Clear Prefs</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => <SidebarOrganizationFixture />);
