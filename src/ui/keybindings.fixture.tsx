import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import { ClientRegistry } from "../runtime";
import { KeybindingsSettings } from "./KeybindingsSettings";
import {
  createKeybindingsStore,
  KEYBINDINGS_STORAGE_KEY,
  type KeybindingsStore,
} from "./keybindings";
import { Workspace } from "./Workspace";

function makeMemoryLayoutStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

export function KeybindingsFixture() {
  const mode = signal<"settings" | "workspace" | "both" | "remounting">("settings");
  const viewportWidth = signal<number>(1440);
  const storeRef = signal<KeybindingsStore>(createKeybindingsStore(undefined, { platform: "linux" }));
  const layoutStorage = makeMemoryLayoutStorage();
  const registry = new ClientRegistry();
  const escapeCancelResult = signal("none");
  const recordingFlag = signal(false);
  const rawStored = signal("(unset)");
  const settingsMounted = signal(true);
  const workspaceReady = signal(false);
  let escapeCancelFn: (() => boolean) | null = null;

  const initWorkspace = async () => {
    await registry.init();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7391,
      useTls: false,
      code: "a12",
      deviceLabel: "A12 Test",
    });
    const store = registry.getStore("env-a12")!;
    store.connectionState.set("connected");
    store.projects.set([
      {
        id: "proj-a12",
        title: "A12 Project",
        workspaceRoot: "/tmp/cgear-a12",
        defaultModelSelection: null,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        archivedAt: null,
      },
    ]);
    const makeThread = (id: string, title: string, updatedAt: string) => ({
      id,
      projectId: "proj-a12",
      title,
      createdBy: "user" as const,
      creationSource: "client" as const,
      providerInstanceId: "pi",
      modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      lineage: {
        parentThreadId: null,
        rootThreadId: id,
        relationshipToParent: null,
      },
      status: "idle" as const,
      activeRunId: null,
      latestRunId: null,
      activeProviderThreadId: null,
      pendingRequestCount: 0,
      itemCount: 0,
      lastError: null,
      latestMessagePreview: null,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt,
      archivedAt: null,
    });
    store.threads.set([
      makeThread("thr-a12-1", "Thread One", "2026-12-01T00:01:00Z"),
      makeThread("thr-a12-2", "Thread Two", "2026-12-01T00:02:00Z"),
    ]);
    registry.selectEnvironmentProjectThread("env-a12", "proj-a12", "thr-a12-1");
    registry.selectEnvironmentProjectThread("env-a12", "proj-a12", "thr-a12-2");
    workspaceReady.set(true);
    mode.set("workspace");
  };

  const remountSettings = () => {
    settingsMounted.set(false);
    const fresh = createKeybindingsStore(undefined, { platform: "linux" });
    storeRef.set(fresh);
    queueMicrotask(() => {
      settingsMounted.set(true);
    });
  };

  const readStorage = async () => {
    const val = await Storage.getItem(KEYBINDINGS_STORAGE_KEY);
    rawStored.set(val ?? "(null)");
  };

  const seedCorruptStorage = async () => {
    await Storage.setItem(KEYBINDINGS_STORAGE_KEY, "{not-valid-json");
    remountSettings();
  };

  const seedCustomCommandPalette = async () => {
    await Storage.setItem(
      KEYBINDINGS_STORAGE_KEY,
      JSON.stringify({
        overrides: {
          "commandPalette.toggle": { key: "mod+shift+p", when: "always" },
        },
      }),
    );
    await storeRef().hydrate();
  };

  const clearStorage = async () => {
    await Storage.removeItem(KEYBINDINGS_STORAGE_KEY);
    await storeRef().resetAll();
    rawStored.set("(null)");
  };

  return (
    <View class="flex-1 bg-background p-3 gap-2">
      <View class="flex-row flex-wrap items-center gap-2 border-b border-border pb-2">
        <Button testID="a12-mode-settings" onPress={() => mode.set("settings")}>
          <Text>Settings</Text>
        </Button>
        <Button
          testID="a12-mode-workspace"
          onPress={() => {
            if (!workspaceReady()) void initWorkspace();
            else mode.set("workspace");
          }}
        >
          <Text>Workspace</Text>
        </Button>
        <Button testID="a12-mode-both" onPress={() => mode.set("both")}>
          <Text>Both</Text>
        </Button>
        <Button testID="a12-remount" onPress={remountSettings}>
          <Text>Remount</Text>
        </Button>
        <Button testID="a12-read-storage" onPress={() => void readStorage()}>
          <Text>Read storage</Text>
        </Button>
        <Button testID="a12-seed-corrupt" onPress={() => void seedCorruptStorage()}>
          <Text>Seed corrupt</Text>
        </Button>
        <Button testID="a12-seed-custom-palette" onPress={() => void seedCustomCommandPalette()}>
          <Text>Seed palette</Text>
        </Button>
        <Button testID="a12-clear-storage" onPress={() => void clearStorage()}>
          <Text>Clear storage</Text>
        </Button>
        <Button
          testID="a12-test-escape-cancel"
          onPress={() => {
            const cancelled = escapeCancelFn ? escapeCancelFn() : false;
            escapeCancelResult.set(cancelled ? "cancelled" : "passed-through");
          }}
        >
          <Text>Test escape</Text>
        </Button>
        <Text testID="a12-recording-state">{`recording:${recordingFlag()}`}</Text>
        <Text testID="a12-escape-result">{`escape:${escapeCancelResult()}`}</Text>
        <Text testID="a12-active-thread">{`thread:${registry.activeThreadId() ?? "none"}`}</Text>
        <Text testID="a12-stored">{rawStored()}</Text>
      </View>

      <If when={(mode() === "settings" || mode() === "both") && settingsMounted()}>
        <View class="flex-1 min-h-0">
          <KeybindingsSettings
            store={storeRef()}
            platform="linux"
            onRecordingChange={(recording) => recordingFlag.set(recording)}
            registerEscapeCancel={(fn) => {
              escapeCancelFn = fn;
            }}
          />
        </View>
      </If>

      <If when={mode() === "workspace" || mode() === "both"}>
        <View class="flex-1 min-h-0">
          <Workspace
            registry={registry}
            storage={layoutStorage}
            keybindings={storeRef()}
            viewportWidthOverride={viewportWidth}
          />
        </View>
      </If>
    </View>
  );
}

mount(KeybindingsFixture);
