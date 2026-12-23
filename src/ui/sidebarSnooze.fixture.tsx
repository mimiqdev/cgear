import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectShell, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Sidebar } from "./Sidebar";
import { threadIdentityKey, type WebStorageLike } from "./sidebarOrganization";
import { saveSnoozeState, SIDEBAR_SNOOZE_STORAGE_KEY } from "./sidebarSnooze";

const orgData = new Map<string, string>();
const orgStorage: WebStorageLike = {
  getItem: (key) => orgData.get(key) ?? null,
  setItem: (key, value) => {
    orgData.set(key, value);
  },
  removeItem: (key) => {
    orgData.delete(key);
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

export function SidebarSnoozeFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const mountKey = signal(0);
  const storedRaw = signal("");

  const readStored = async () => {
    storedRaw.set((await Storage.getItem(SIDEBAR_SNOOZE_STORAGE_KEY)) ?? "");
  };

  const setup = async () => {
    await Storage.clear();
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7491,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test",
    });
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7492,
      useTls: false,
      code: "invite-beta",
      deviceLabel: "Test",
    });

    const storeA = registry.getStore("env-alpha")!;
    storeA.connectionState.set("connected");
    storeA.projects.set([
      makeProject("proj-a-work", "Work", "/srv/work/app", "2026-12-10T00:00:00Z"),
    ]);
    storeA.threads.set([
      makeThread("shared-thr", "proj-a-work", "Alpha Shared", "2026-12-23T10:00:00Z", {
        pinnedAt: "2026-12-23T10:00:00Z",
      }),
      makeThread("thr-run", "proj-a-work", "Alpha Running", "2026-12-23T09:00:00Z", {
        status: "running",
      }),
      makeThread("thr-arch", "proj-a-work", "Alpha Archived", "2026-12-23T08:00:00Z", {
        archivedAt: "2026-12-23T08:30:00Z",
      }),
      makeThread("thr-approval", "proj-a-work", "Alpha Approval", "2026-12-23T07:00:00Z", {
        status: "waiting_approval",
      }),
    ]);

    const storeB = registry.getStore("env-beta")!;
    storeB.connectionState.set("connected");
    storeB.projects.set([
      makeProject("proj-b-work", "Work", "/srv/work/app", "2026-12-11T00:00:00Z"),
    ]);
    storeB.threads.set([
      makeThread("shared-thr", "proj-b-work", "Beta Shared", "2026-12-23T11:00:00Z"),
    ]);

    registry.selectEnvironmentProjectThread("env-alpha", "proj-a-work", "shared-thr");
    mountKey.set(mountKey() + 1);
    status.set("ready");
  };

  void setup();

  const seedShortExpiry = async () => {
    const now = Date.now();
    await saveSnoozeState({
      entries: {
        [threadIdentityKey("env-alpha", "thr-run")]: {
          environmentId: "env-alpha",
          threadId: "thr-run",
          snoozedAt: new Date(now).toISOString(),
          snoozedUntil: new Date(now + 220).toISOString(),
        },
      },
      shelfExpanded: false,
    });
    mountKey.set(mountKey() + 1);
  };

  return (
    <View class="h-full w-full flex-row bg-background">
      <View style={{ width: 290, height: 740 }}>
        <Each of={[mountKey()]} key={(k) => String(k)}>
          {() => (
            <Sidebar
              registry={registry}
              organizationStorage={orgStorage}
              onOpenPairing={() => undefined}
            />
          )}
        </Each>
      </View>
      <View class="flex-1 p-3 gap-2">
        <Text testID="fixture-status">{status()}</Text>
        <Text testID="fixture-stored">{`stored:${storedRaw()}`}</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Button
            testID="fixture-remount"
            onPress={() => mountKey.set(mountKey() + 1)}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Remount</Text>
          </Button>
          <Button
            testID="fixture-read-storage"
            onPress={() => void readStored()}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Read storage</Text>
          </Button>
          <Button
            testID="fixture-seed-expiry"
            onPress={() => void seedShortExpiry()}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Seed short expiry</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => <SidebarSnoozeFixture />);
