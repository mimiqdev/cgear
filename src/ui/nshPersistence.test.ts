import { describe, expect, test } from "nsh/test";

import {
  createCachedNshStorage,
  UI_PERSISTENCE_KEYS,
  UI_PERSISTENCE_PREFIXES,
  type NshStorageAdapter,
} from "./nshPersistence";
import { createUnconfirmedSideChatForks } from "./sideChat";
import {
  DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
  loadSidebarOrganizationPreferences,
  saveSidebarOrganizationPreferences,
  SIDEBAR_ORGANIZATION_STORAGE_KEY,
} from "./sidebarOrganization";
import {
  loadSettledShelfExpanded,
  saveSettledShelfExpanded,
  SETTLED_SHELF_EXPANDED_STORAGE_KEY,
} from "./sidebarThreadSections";
import {
  readThreadDetailsVisibility,
  THREAD_DETAILS_STORAGE_KEY,
  writeThreadDetailsVisibility,
} from "./threadDetailsItems";
import {
  loadDismissedTopicAlerts,
  saveDismissedTopicAlerts,
} from "./topicOverviewHelpers";
import { loadLastUsedLeadModel, saveLastUsedLeadModel } from "./topicUiLogic";
import {
  readInitialRightPanelOpen,
  readInitialRightPanelWidth,
  readInitialSidebarOpen,
  readInitialSidebarWidth,
  RIGHT_PANEL_OPEN_STORAGE_KEY,
  RIGHT_PANEL_WIDTH_STORAGE_KEY,
  SIDEBAR_OPEN_STORAGE_KEY,
  SIDEBAR_WIDTH_STORAGE_KEY,
  writeRightPanelOpen,
  writeRightPanelWidth,
  writeSidebarOpen,
  writeSidebarWidth,
} from "./workspaceLayout";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeNshStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const listeners = new Set<(change: { key: string; value: string | null }) => void>();
  const ops: string[] = [];

  const emit = (key: string, value: string | null) => {
    for (const listener of [...listeners]) {
      listener({ key, value });
    }
  };

  const adapter: NshStorageAdapter = {
    async getItem(key) {
      ops.push(`get:${key}`);
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      ops.push(`set:${key}=${value}`);
      data.set(key, value);
    },
    async removeItem(key) {
      ops.push(`rm:${key}`);
      data.delete(key);
    },
    async keys() {
      ops.push("keys");
      return [...data.keys()];
    },
    on(_event, listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return { adapter, data, ops, emit, listenerCount: () => listeners.size };
}

describe("nshPersistence createCachedNshStorage", () => {
  test("hydrates exact keys and prefix-matched dynamic keys without notifying for absent keys", async () => {
    const fake = createFakeNshStorage({
      [SIDEBAR_WIDTH_STORAGE_KEY]: "340",
      "cgear.ui.favoriteModels.env_1": JSON.stringify(["model:2:pim1"]),
      "cgear.ui.lastLeadModel.env_1": JSON.stringify({ instanceId: "codex", model: "gpt-5" }),
      "cgear.environments": "ignored-non-ui-key",
    });
    const store = createCachedNshStorage(fake.adapter);
    const events: Array<[string, string | null]> = [];
    store.subscribe(() => true, (key, value) => events.push([key, value]));

    expect(store.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    expect(store.revision()).toBe(0);

    await store.hydrate({
      keys: UI_PERSISTENCE_KEYS,
      prefixes: UI_PERSISTENCE_PREFIXES,
    });

    expect(store.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("340");
    expect(store.getItem("cgear.ui.favoriteModels.env_1")).toBe(JSON.stringify(["model:2:pim1"]));
    expect(store.getItem("cgear.ui.lastLeadModel.env_1")).toBe(
      JSON.stringify({ instanceId: "codex", model: "gpt-5" }),
    );
    expect(store.getItem("cgear.environments")).toBeNull();
    expect(events.map(([k]) => k).sort()).toEqual([
      "cgear.ui.favoriteModels.env_1",
      "cgear.ui.lastLeadModel.env_1",
      SIDEBAR_WIDTH_STORAGE_KEY,
    ]);
    expect(store.revision()).toBe(3);

    store.dispose();
  });

  test("writes synchronously to cache and serializes async mutations in order", async () => {
    const gate = deferred<void>();
    let releaseFirst = true;
    const calls: string[] = [];
    const data = new Map<string, string>();
    const adapter: NshStorageAdapter = {
      async getItem(key) {
        return data.get(key) ?? null;
      },
      async setItem(key, value) {
        calls.push(`set:${value}`);
        if (releaseFirst) {
          releaseFirst = false;
          await gate.promise;
        }
        data.set(key, value);
      },
      async removeItem(key) {
        calls.push("rm");
        data.delete(key);
      },
    };
    const store = createCachedNshStorage(adapter);

    store.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "260");
    expect(store.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("260");
    store.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    expect(store.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    store.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "380");
    expect(store.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("380");

    // Second and third mutations must wait behind the first in-flight write.
    await Promise.resolve();
    expect(calls).toEqual(["set:260"]);

    gate.resolve();
    await store.flush();
    expect(calls).toEqual(["set:260", "rm", "set:380"]);
    expect(data.get(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("380");
  });

  test("stale hydration read never overwrites a local write made while getItem is pending", async () => {
    const pendingRead = deferred<string | null>();
    const adapter: NshStorageAdapter = {
      getItem: () => pendingRead.promise,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const store = createCachedNshStorage(adapter);
    const seen: Array<string | null> = [];
    store.subscribe(SIDEBAR_WIDTH_STORAGE_KEY, (_k, value) => seen.push(value));

    const hydrating = store.hydrateKeys([SIDEBAR_WIDTH_STORAGE_KEY]);
    store.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "400");
    pendingRead.resolve("240");
    await hydrating;

    expect(store.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("400");
    expect(seen).toEqual([]);
    expect(store.revision()).toBe(0);
  });

  test("syncs external Storage change events for tracked keys and prefixes while suppressing self-echoes", async () => {
    const fake = createFakeNshStorage({
      [SIDEBAR_OPEN_STORAGE_KEY]: "true",
    });
    const store = createCachedNshStorage(fake.adapter);
    await store.hydrate({
      keys: [SIDEBAR_OPEN_STORAGE_KEY],
      prefixes: ["cgear.ui.favoriteModels."],
    });

    const events: Array<[string, string | null]> = [];
    store.subscribe(() => true, (key, value) => events.push([key, value]));

    // Self-echo with identical value is a no-op.
    fake.emit(SIDEBAR_OPEN_STORAGE_KEY, "true");
    expect(events).toEqual([]);

    // External update to a tracked exact key applies and notifies.
    fake.emit(SIDEBAR_OPEN_STORAGE_KEY, "false");
    expect(store.getItem(SIDEBAR_OPEN_STORAGE_KEY)).toBe("false");

    // Brand-new dynamic key under a tracked prefix applies and notifies.
    fake.emit("cgear.ui.favoriteModels.env_new", JSON.stringify(["m1"]));
    expect(store.getItem("cgear.ui.favoriteModels.env_new")).toBe(JSON.stringify(["m1"]));

    // Unrelated key outside tracked keys/prefixes is ignored.
    fake.emit("cgear.environments", "secret");
    expect(store.getItem("cgear.environments")).toBeNull();

    expect(events).toEqual([
      [SIDEBAR_OPEN_STORAGE_KEY, "false"],
      ["cgear.ui.favoriteModels.env_new", JSON.stringify(["m1"])],
    ]);

    store.dispose();
    expect(fake.listenerCount()).toBe(0);
    fake.emit(SIDEBAR_OPEN_STORAGE_KEY, "true");
    expect(store.getItem(SIDEBAR_OPEN_STORAGE_KEY)).toBe("false");
  });

  test("handles missing or failing adapters gracefully", async () => {
    const nullStore = createCachedNshStorage(null);
    nullStore.setItem("k", "v");
    expect(nullStore.getItem("k")).toBe("v");
    nullStore.removeItem("k");
    expect(nullStore.getItem("k")).toBeNull();
    await nullStore.hydrate({ keys: ["k"], prefixes: ["p."] });
    await nullStore.flush();

    const failingAdapter: NshStorageAdapter = {
      getItem: async () => {
        throw new Error("read failed");
      },
      setItem: async () => {
        throw new Error("write failed");
      },
      removeItem: async () => {
        throw new Error("remove failed");
      },
      keys: async () => {
        throw new Error("keys failed");
      },
    };
    const failingStore = createCachedNshStorage(failingAdapter);
    await failingStore.hydrate({ keys: ["k"], prefixes: ["p."] });
    failingStore.setItem("k", "v");
    expect(failingStore.getItem("k")).toBe("v");
    failingStore.removeItem("k");
    expect(failingStore.getItem("k")).toBeNull();
    await failingStore.flush();
  });

  test("round-trips layout, sidebar, topic, details, and side-chat helpers through cached NSH Storage", async () => {
    const fake = createFakeNshStorage();
    const store = createCachedNshStorage(fake.adapter);

    writeSidebarWidth(332, store);
    writeSidebarOpen(false, store);
    writeRightPanelWidth(610, store);
    writeRightPanelOpen(false, store);
    saveSidebarOrganizationPreferences(
      {
        ...DEFAULT_SIDEBAR_ORGANIZATION_PREFERENCES,
        threadListMode: "projects",
        projectSortOrder: "manual",
      },
      store,
    );
    saveSettledShelfExpanded(true, store);
    writeThreadDetailsVisibility({ context: true }, store);
    saveLastUsedLeadModel(
      "env_1",
      { instanceId: "codex", model: "gpt-5.4", options: [] },
      store,
    );
    saveDismissedTopicAlerts("topic_1", new Set(["task-1:failed"]), store);
    const forks = createUnconfirmedSideChatForks(store);
    forks.write(
      { environmentId: "env_1", threadId: "parent_1" },
      { targetThreadId: "side_1", commandId: "cmd_1" },
    );

    await store.flush();

    // Simulate a Desktop App restart with a brand-new cache hydrating from persisted NSH Storage.
    const restarted = createCachedNshStorage(fake.adapter);
    await restarted.hydrate({
      keys: UI_PERSISTENCE_KEYS,
      prefixes: UI_PERSISTENCE_PREFIXES,
    });

    expect(readInitialSidebarWidth(restarted)).toBe(332);
    expect(readInitialSidebarOpen(restarted)).toBe(false);
    expect(readInitialRightPanelWidth(restarted)).toBe(610);
    expect(readInitialRightPanelOpen(restarted)).toBe(false);
    expect(loadSidebarOrganizationPreferences(restarted).threadListMode).toBe("projects");
    expect(loadSidebarOrganizationPreferences(restarted).projectSortOrder).toBe("manual");
    expect(loadSettledShelfExpanded(restarted)).toBe(true);
    expect(readThreadDetailsVisibility(restarted)).toEqual({ context: true });
    expect(loadLastUsedLeadModel("env_1", restarted)).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
      options: [],
    });
    expect([...loadDismissedTopicAlerts("topic_1", restarted)]).toEqual(["task-1:failed"]);
    expect(
      createUnconfirmedSideChatForks(restarted).read({
        environmentId: "env_1",
        threadId: "parent_1",
      }),
    ).toEqual({ targetThreadId: "side_1", commandId: "cmd_1" });

    expect(fake.data.has(SIDEBAR_WIDTH_STORAGE_KEY)).toBe(true);
    expect(fake.data.has(SIDEBAR_OPEN_STORAGE_KEY)).toBe(true);
    expect(fake.data.has(RIGHT_PANEL_WIDTH_STORAGE_KEY)).toBe(true);
    expect(fake.data.has(RIGHT_PANEL_OPEN_STORAGE_KEY)).toBe(true);
    expect(fake.data.has(SIDEBAR_ORGANIZATION_STORAGE_KEY)).toBe(true);
    expect(fake.data.has(SETTLED_SHELF_EXPANDED_STORAGE_KEY)).toBe(true);
    expect(fake.data.has(THREAD_DETAILS_STORAGE_KEY)).toBe(true);
  });
});
