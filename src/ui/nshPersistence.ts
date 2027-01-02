import { signal, Storage, type Accessor } from "nsh";

/** Synchronous key-value storage facade backed by an in-memory cache and async NSH `Storage`. */
export interface SyncStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Async NSH `Storage` contract (injectable for isolated unit tests). */
export interface NshStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  keys?(): Promise<string[]>;
  on?(
    event: "change",
    listener: (change: { key: string; value: string | null }) => void,
  ): () => void;
}

export interface HydrateUiStorageOptions {
  readonly keys?: readonly string[];
  readonly prefixes?: readonly string[];
  readonly force?: boolean;
}

export type UiStorageChangeListener = (key: string, value: string | null) => void;

export interface CachedNshStorage extends SyncStorageLike {
  /** Reads the backing store after pending writes to this key. Rejects on failure, returns null for absence. */
  readPersistedItem(key: string): Promise<string | null>;
  /** Increments whenever async hydration or an external `change` event updates a tracked key. */
  readonly revision: Accessor<number>;
  /** Monotonic version for local writes and external changes to `key` (0 if untouched). */
  keyVersion(key: string): number;
  /** Hydrates exact keys and/or prefix-matched keys from NSH `Storage`. */
  hydrate(options?: HydrateUiStorageOptions): Promise<void>;
  /** Hydrates the specified exact keys from NSH `Storage`. */
  hydrateKeys(keys: readonly string[], options?: { force?: boolean }): Promise<void>;
  /** Discovers and hydrates all keys matching any prefix via `Storage.keys()`. */
  hydratePrefixes(prefixes: readonly string[], options?: { force?: boolean }): Promise<void>;
  /** Subscribes to hydration and external changes for a key or predicate; returns unsubscribe. */
  subscribe(
    matcher: string | ((key: string) => boolean),
    listener: UiStorageChangeListener,
  ): () => void;
  /** Awaits all queued asynchronous write/remove operations. */
  flush(): Promise<void>;
  /** Detaches any active `Storage.on("change")` listener. */
  dispose(): void;
}

/** Known exact keys used by UI layout and preference helpers backed by `uiStorage`. */
export const UI_PERSISTENCE_KEYS = [
  "cgear.ui.sidebarWidth",
  "cgear.ui.sidebarOpen",
  "cgear.ui.rightPanelWidth",
  "cgear.ui.rightPanelOpen",
  "cgear.ui.panelAnimationDurationMs",
  "cgear.ui.rightPanelSurfaces",
  "cgear.ui.sidebar.organization",
  "cgear.ui.sidebar.settledExpanded",
  "cgear.ui.threadDetailsItems",
  "cgear.ui.threadDetailsVisibility",
  "cgear.ui.closedPanelViews",
] as const;

/** Known dynamic key prefixes used by UI preference and side-chat helpers backed by `uiStorage`. */
export const UI_PERSISTENCE_PREFIXES = [
  "cgear.ui.favoriteModels.",
  "cgear.ui.lastLeadModel.",
  "cgear.ui.dismissedTopicAlerts.",
  "cgear.side-chat-unconfirmed-fork",
] as const;

export function createDefaultNshStorageAdapter(): NshStorageAdapter | null {
  if (typeof Storage !== "object" || Storage === null) return null;
  if (
    typeof Storage.getItem !== "function" ||
    typeof Storage.setItem !== "function" ||
    typeof Storage.removeItem !== "function"
  ) {
    return null;
  }
  const adapter: NshStorageAdapter = {
    getItem: (key) => Storage.getItem(key),
    setItem: (key, value) => Storage.setItem(key, value),
    removeItem: (key) => Storage.removeItem(key),
  };
  if (typeof Storage.keys === "function") {
    adapter.keys = () => Storage.keys();
  }
  if (typeof Storage.on === "function") {
    adapter.on = (event, listener) =>
      Storage.on(event, (change) => {
        if (typeof change.key !== "string") return;
        listener({
          key: change.key,
          value: typeof change.value === "string" ? change.value : null,
        });
      });
  }
  return adapter;
}

interface SubscriptionEntry {
  readonly exactKey: string | null;
  readonly matches: (key: string) => boolean;
  readonly listener: UiStorageChangeListener;
}

/**
 * Creates a synchronous write-through cache layered over async NSH `Storage`.
 *
 * Reads return immediately from the in-memory cache (zero sync blocking or
 * flicker), writes update the cache synchronously and serialize async
 * `Storage.setItem` / `Storage.removeItem` calls in order, and per-key
 * monotonic versions prevent stale hydration results from clobbering newer
 * local edits.
 */
export function createCachedNshStorage(
  adapterOverride?: NshStorageAdapter | null,
): CachedNshStorage {
  const adapter = adapterOverride === undefined ? createDefaultNshStorageAdapter() : adapterOverride;
  const cache = new Map<string, string | null>();
  const versions = new Map<string, number>();
  const hydratedKeys = new Set<string>();
  const trackedPrefixes = new Set<string>();
  const subscriptions = new Set<SubscriptionEntry>();
  const revisionSignal = signal(0);
  const pendingWrites = new Set<Promise<void>>();
  const writeChains = new Map<string, Promise<void>>();
  let unsubscribeChange: (() => void) | null = null;
  let disposed = false;

  const bumpVersion = (key: string): number => {
    const next = (versions.get(key) ?? 0) + 1;
    versions.set(key, next);
    return next;
  };

  const isTrackedKey = (key: string): boolean => {
    if (cache.has(key) || hydratedKeys.has(key)) return true;
    for (const prefix of trackedPrefixes) {
      if (key.startsWith(prefix)) return true;
    }
    for (const entry of subscriptions) {
      if (entry.exactKey === key) return true;
    }
    return false;
  };

  const notify = (key: string, value: string | null): void => {
    revisionSignal.update((rev) => rev + 1);
    for (const entry of [...subscriptions]) {
      if (!entry.matches(key)) continue;
      try {
        entry.listener(key, value);
      } catch {
        // Isolate subscriber failures from storage state updates.
      }
    }
  };

  const ensureChangeSubscription = (): void => {
    if (disposed || unsubscribeChange !== null || adapter === null || typeof adapter.on !== "function") {
      return;
    }
    try {
      const off = adapter.on("change", (change) => {
        if (disposed || !change || typeof change.key !== "string") return;
        const key = change.key;
        if (!isTrackedKey(key)) return;
        const nextValue = typeof change.value === "string" ? change.value : null;
        if (cache.has(key) && cache.get(key) === nextValue) return;
        bumpVersion(key);
        cache.set(key, nextValue);
        hydratedKeys.add(key);
        notify(key, nextValue);
      });
      unsubscribeChange = typeof off === "function" ? off : null;
    } catch {
      unsubscribeChange = null;
    }
  };

  const enqueueMutation = (key: string, run: () => Promise<void>): void => {
    if (adapter === null) return;
    const previous = writeChains.get(key) ?? Promise.resolve();
    const task = previous.then(run, run).then(
      () => undefined,
      () => undefined,
    );
    writeChains.set(key, task);
    pendingWrites.add(task);
    void task.finally(() => {
      pendingWrites.delete(task);
      if (writeChains.get(key) === task) {
        writeChains.delete(key);
      }
    });
  };

  const hydrateOne = async (key: string, force: boolean): Promise<void> => {
    if (adapter === null || disposed) return;
    if (!force && hydratedKeys.has(key)) return;
    const startVersion = versions.get(key) ?? 0;
    const hadValue = cache.has(key);
    const previousValue = cache.get(key) ?? null;
    let raw: string | null;
    try {
      const loaded = await adapter.getItem(key);
      raw = typeof loaded === "string" ? loaded : null;
    } catch {
      return;
    }
    if (disposed) return;
    hydratedKeys.add(key);
    // Do not overwrite local writes or external changes made while getItem was in flight.
    if ((versions.get(key) ?? 0) !== startVersion) return;
    cache.set(key, raw);
    const changed = hadValue ? previousValue !== raw : raw !== null;
    if (changed) {
      notify(key, raw);
    }
  };

  const hydrate = async (options?: HydrateUiStorageOptions): Promise<void> => {
    if (adapter === null || disposed) return;
    ensureChangeSubscription();
    const force = options?.force === true;
    const keySet = new Set<string>(options?.keys ?? []);
    const prefixes = options?.prefixes ?? [];
    for (const prefix of prefixes) {
      trackedPrefixes.add(prefix);
    }
    if (prefixes.length > 0 && typeof adapter.keys === "function") {
      try {
        const allKeys = await adapter.keys();
        if (Array.isArray(allKeys)) {
          for (const key of allKeys) {
            if (typeof key !== "string") continue;
            if (prefixes.some((prefix) => key.startsWith(prefix))) {
              keySet.add(key);
            }
          }
        }
      } catch {
        // Proceed with any explicit keys even if listing fails.
      }
    }
    if (keySet.size === 0) return;
    await Promise.all([...keySet].map((key) => hydrateOne(key, force)));
  };

  return {
    revision: revisionSignal,
    keyVersion(key: string): number {
      return versions.get(key) ?? 0;
    },
    getItem(key: string): string | null {
      ensureChangeSubscription();
      return cache.get(key) ?? null;
    },
    async readPersistedItem(key: string): Promise<string | null> {
      if (adapter === null || disposed) throw new Error("NSH storage unavailable.");
      await writeChains.get(key);
      return adapter.getItem(key);
    },
    setItem(key: string, value: string): void {
      ensureChangeSubscription();
      bumpVersion(key);
      cache.set(key, value);
      hydratedKeys.add(key);
      enqueueMutation(key, () => adapter!.setItem(key, value));
    },
    removeItem(key: string): void {
      ensureChangeSubscription();
      bumpVersion(key);
      cache.set(key, null);
      hydratedKeys.add(key);
      enqueueMutation(key, () => adapter!.removeItem(key));
    },
    hydrate,
    hydrateKeys(keys: readonly string[], options?: { force?: boolean }): Promise<void> {
      return hydrate({ keys, force: options?.force });
    },
    hydratePrefixes(prefixes: readonly string[], options?: { force?: boolean }): Promise<void> {
      return hydrate({ prefixes, force: options?.force });
    },
    subscribe(
      matcher: string | ((key: string) => boolean),
      listener: UiStorageChangeListener,
    ): () => void {
      ensureChangeSubscription();
      const entry: SubscriptionEntry = {
        exactKey: typeof matcher === "string" ? matcher : null,
        matches: typeof matcher === "string" ? (key) => key === matcher : matcher,
        listener,
      };
      subscriptions.add(entry);
      return () => {
        subscriptions.delete(entry);
      };
    },
    async flush(): Promise<void> {
      while (pendingWrites.size > 0) {
        await Promise.all([...pendingWrites]);
      }
    },
    dispose(): void {
      disposed = true;
      if (unsubscribeChange !== null) {
        try {
          unsubscribeChange();
        } catch {
          // Best-effort cleanup.
        }
        unsubscribeChange = null;
      }
      subscriptions.clear();
    },
  };
}

/** Shared cross-platform UI persistence store backed by NSH `Storage`. */
export const uiStorage: CachedNshStorage = createCachedNshStorage();

/** Hydrates all known UI layout and preference keys from NSH `Storage`. */
export function hydrateUiStorage(): Promise<void> {
  return uiStorage.hydrate({
    keys: UI_PERSISTENCE_KEYS,
    prefixes: UI_PERSISTENCE_PREFIXES,
  });
}
