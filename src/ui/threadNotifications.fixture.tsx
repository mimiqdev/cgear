import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ProjectShell, RuntimeRequest, ThreadDetail, ThreadShell } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Sidebar } from "./Sidebar";
import { threadIdentityKey, type WebStorageLike } from "./sidebarOrganization";
import { saveSnoozeState, type AsyncStorageLike } from "./sidebarSnooze";
import {
  THREAD_NOTIFICATIONS_STORAGE_KEY,
  type NotificationCapabilities,
  type NotificationPermissionState,
  type NotificationSoundKind,
  type SystemNotificationHandle,
  type SystemNotificationRequest,
} from "./threadNotifications";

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

const notifData = new Map<string, string>();
const notifStorage: AsyncStorageLike = {
  getItem: (key) => notifData.get(key) ?? null,
  setItem: (key, value) => {
    notifData.set(key, value);
  },
  removeItem: (key) => {
    notifData.delete(key);
  },
};

function makeProject(id: string, title: string, workspaceRoot: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-12-23T09:00:00.000Z",
    updatedAt: "2026-12-23T09:00:00.000Z",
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
    latestRunId: "run-1",
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: null,
    createdAt: "2026-12-23T10:00:00.000Z",
    updatedAt: "2026-12-23T10:00:00.000Z",
    archivedAt: null,
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/srv/work/app" },
    ...overrides,
  };
}

function makeDetail(thread: ThreadShell, requests: RuntimeRequest[]): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: requests,
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

export function ThreadNotificationsFixture() {
  const registry = new ClientRegistry();
  const status = signal("initializing");
  const mountKey = signal(0);
  const nowMs = signal(Date.parse("2026-12-23T10:05:00.000Z"));
  const focused = signal(false);
  const permission = signal<NotificationPermissionState>("denied");
  const requestCount = signal(0);
  const unlockCount = signal(0);
  const soundLog = signal<NotificationSoundKind[]>([]);
  const systemLog = signal<Array<{ title: string; body: string; closed: boolean }>>([]);
  const badge = signal(0);
  const storedRaw = signal("");
  const activeThreadLabel = computed(() => registry.activeThreadId() ?? "none");

  const mockHandles: Array<{ index: number; onClick?: () => void }> = [];

  const capabilities: NotificationCapabilities = {
    getPermission: () => permission(),
    requestPermission: async () => {
      requestCount.set(requestCount() + 1);
      const current = permission();
      if (current === "granted") return "granted";
      if (current === "insecure" || current === "unsupported") return current;
      permission.set("granted");
      return "granted";
    },
    showSystemNotification: (req: SystemNotificationRequest): SystemNotificationHandle => {
      const idx = systemLog().length;
      systemLog.set([...systemLog(), { title: req.title, body: req.body, closed: false }]);
      const entry: { index: number; onClick?: () => void } = { index: idx };
      mockHandles.push(entry);
      return {
        close: () => {
          systemLog.set(
            systemLog().map((item, i) => (i === idx ? { ...item, closed: true } : item)),
          );
        },
        onClick: (handler) => {
          entry.onClick = handler;
        },
      };
    },
    unlockAudio: () => {
      unlockCount.set(unlockCount() + 1);
    },
    playSound: (kind, shouldPlay) => {
      if (!shouldPlay()) return false;
      soundLog.set([...soundLog(), kind]);
      return true;
    },
    setBadge: (count) => {
      badge.set(count);
    },
    isWindowFocused: () => focused(),
    focusWindow: () => {
      focused.set(true);
    },
    isWindows: () => false,
  };

  const setup = async () => {
    await Storage.clear();
    notifData.clear();
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7491,
      useTls: false,
      code: "invite-alpha",
      deviceLabel: "Test",
    });

    // No WebSocket server runs on the fake test port; stop the background retry loop
    // so connectionState stays deterministically "connected" during the UI test.
    const internalConnections = (
      registry as unknown as {
        connections?: Map<
          string,
          { supervisor: { stop: (opts?: { preserveStoreState?: boolean }) => Promise<void> } }
        >;
      }
    ).connections;
    await internalConnections?.get("env-alpha")?.supervisor.stop({ preserveStoreState: true });

    const store = registry.getStore("env-alpha")!;
    store.connectionState.set("connected");
    store.projects.set([makeProject("proj-1", "Work", "/srv/work/app")]);
    store.threads.set([
      makeThread("thr-active", "proj-1", "Active Thread"),
      makeThread("thr-bg", "proj-1", "Background Task", { status: "running" }),
      makeThread("thr-snoozed", "proj-1", "Snoozed Task", { status: "running" }),
    ]);

    await saveSnoozeState({
      entries: {
        [threadIdentityKey("env-alpha", "thr-snoozed")]: {
          environmentId: "env-alpha",
          threadId: "thr-snoozed",
          snoozedAt: "2026-12-23T10:00:00.000Z",
          snoozedUntil: "2026-12-23T12:00:00.000Z",
        },
      },
      shelfExpanded: false,
    });

    registry.selectEnvironmentProjectThread("env-alpha", "proj-1", "thr-active");
    mountKey.set(mountKey() + 1);
    status.set("ready");
  };

  void setup();

  const updateBg = (
    overrides: Partial<ThreadShell>,
    options?: { unread?: boolean; inputRequest?: RuntimeRequest },
  ) => {
    const store = registry.getStore("env-alpha")!;
    store.connectionState.set("connected");
    const current = store.threads().map((t) => (t.id === "thr-bg" ? { ...t, ...overrides } : t));
    const updated = current.find((t) => t.id === "thr-bg")!;
    if (options?.inputRequest) {
      store.applyThreadMessage("thr-bg", {
        type: "snapshot",
        detail: makeDetail(updated, [options.inputRequest]),
        seq: Math.floor(nowMs() / 1000) + 10,
      });
    }
    store.threads.set(current);
    if (options?.unread === true) {
      store.unreadThreadIds.set({ ...store.unreadThreadIds(), "thr-bg": true });
    } else if (options?.unread === false) {
      store.markThreadRead("thr-bg");
    }
  };

  const completeSnoozed = () => {
    const store = registry.getStore("env-alpha")!;
    store.connectionState.set("connected");
    nowMs.set(Date.parse("2026-12-23T10:10:00.000Z"));
    store.threads.set(
      store.threads().map((t) =>
        t.id === "thr-snoozed"
          ? {
              ...t,
              status: "idle",
              updatedAt: "2026-12-23T10:10:00.000Z",
            }
          : t,
      ),
    );
  };

  const failSnoozed = () => {
    const store = registry.getStore("env-alpha")!;
    store.connectionState.set("connected");
    nowMs.set(Date.parse("2026-12-23T10:15:00.000Z"));
    store.threads.set(
      store.threads().map((t) =>
        t.id === "thr-snoozed"
          ? {
              ...t,
              status: "error",
              lastError: "boom",
              updatedAt: "2026-12-23T10:15:00.000Z",
            }
          : t,
      ),
    );
  };

  const readStored = () => {
    storedRaw.set(notifData.get(THREAD_NOTIFICATIONS_STORAGE_KEY) ?? "");
  };

  return (
    <View class="h-full w-full flex-row bg-background">
      <View style={{ width: 290, height: 740 }}>
        <Each of={[mountKey()]} key={(k) => String(k)}>
          {() => (
            <Sidebar
              registry={registry}
              organizationStorage={orgStorage}
              notificationStorage={notifStorage}
              notificationCapabilities={capabilities}
              nowProvider={() => nowMs()}
              onOpenPairing={() => undefined}
            />
          )}
        </Each>
      </View>
      <View class="flex-1 p-3 gap-2">
        <Text testID="fixture-status">{status()}</Text>
        <Text testID="fixture-active">{`active:${activeThreadLabel()}`}</Text>
        <Text testID="fixture-conn">{`conn:${registry.allEnvironmentEntries().map((e) => `${e.environmentId}:${e.store.connectionState()}`).join(",")}`}</Text>
        <Text testID="fixture-permission">{`perm:${permission()}`}</Text>
        <Text testID="fixture-req-count">{`reqs:${requestCount()}`}</Text>
        <Text testID="fixture-unlock-count">{`unlocks:${unlockCount()}`}</Text>
        <Text testID="fixture-sounds">{`sounds:${soundLog().join(",")}`}</Text>
        <Text testID="fixture-badge">{`badge:${badge()}`}</Text>
        <Text testID="fixture-system">
          {`sys:${systemLog()
            .map((s) => `${s.title}:${s.body}:${s.closed ? "closed" : "open"}`)
            .join("|")}`}
        </Text>
        <Text testID="fixture-stored">{`stored:${storedRaw()}`}</Text>

        <View class="flex-row flex-wrap gap-1.5">
          <Button
            testID="fixture-perm-grant"
            onPress={() => permission.set("granted")}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Allow perm</Text>
          </Button>
          <Button
            testID="fixture-toggle-focus"
            onPress={() => focused.set(!focused())}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Toggle focus</Text>
          </Button>
          <Button
            testID="fixture-bg-complete"
            onPress={() => updateBg({ status: "idle", latestRunId: "run-1" }, { unread: true })}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Complete bg</Text>
          </Button>
          <Button
            testID="fixture-bg-input"
            onPress={() =>
              updateBg(
                { status: "waiting_approval", latestRunId: "run-2", pendingRequestCount: 1 },
                {
                  unread: true,
                  inputRequest: {
                    id: "req-u1",
                    threadId: "thr-bg",
                    runId: "run-2",
                    kind: "user-input",
                    status: "pending",
                    createdAt: "2026-12-23T10:06:00.000Z",
                    resolvedAt: null,
                  },
                },
              )
            }
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Input bg</Text>
          </Button>
          <Button
            testID="fixture-snoozed-complete"
            onPress={completeSnoozed}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Complete snoozed</Text>
          </Button>
          <Button
            testID="fixture-snoozed-fail"
            onPress={failSnoozed}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Fail snoozed</Text>
          </Button>
          <Button
            testID="fixture-read-stored"
            onPress={readStored}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Read stored</Text>
          </Button>
          <Button
            testID="fixture-click-last-sys"
            onPress={() => mockHandles[mockHandles.length - 1]?.onClick?.()}
            class="rounded border px-2 py-1"
          >
            <Text class="text-xs">Click last sys</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

mount(() => <ThreadNotificationsFixture />);
