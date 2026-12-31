import { describe, expect, test } from "nsh/test";

import type { ThreadId } from "../contracts";
import {
  DEFAULT_BUILT_IN_SURFACE,
  DEFAULT_TOPIC_LEAD_SURFACE,
  createRightPanelSessionCache,
  readRightPanelSurfacesForContext,
  resolveDefaultRightPanelSurface,
  resolveRightPanelSyncAction,
  resolveSettingsToggleAction,
  rightPanelContextKey,
  sanitizePersistedRightPanelSurfaces,
  settingsToggleLabel,
  toPersistedRightPanelSurfacesState,
  writeRightPanelSurfacesForContext,
  type WebStorageLike,
} from "./workspaceLayout";

function createMemoryStorage(): WebStorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

describe("Right panel default surface", () => {
  test("resolveDefaultRightPanelSurface returns subagents for Topic Lead and changes otherwise", () => {
    expect(resolveDefaultRightPanelSurface(true)).toEqual({
      id: "subagents",
      kind: "subagents",
    });
    expect(resolveDefaultRightPanelSurface(true)).toEqual(DEFAULT_TOPIC_LEAD_SURFACE);
    expect(resolveDefaultRightPanelSurface(false)).toEqual({
      id: "changes",
      kind: "changes",
    });
    expect(resolveDefaultRightPanelSurface(false)).toEqual(DEFAULT_BUILT_IN_SURFACE);
  });

  test("sanitizePersistedRightPanelSurfaces respects explicit default surface", () => {
    const leadFallback = resolveDefaultRightPanelSurface(true);
    expect(sanitizePersistedRightPanelSurfaces(null, leadFallback)).toEqual({
      surfaces: [{ id: "subagents", kind: "subagents" }],
      activeSurfaceId: "subagents",
      closedSurfaces: [],
    });
    expect(
      sanitizePersistedRightPanelSurfaces({ surfaces: [], activeSurfaceId: "changes" }, leadFallback),
    ).toEqual({
      surfaces: [{ id: "subagents", kind: "subagents" }],
      activeSurfaceId: "subagents",
      closedSurfaces: [],
    });

    const regularFallback = resolveDefaultRightPanelSurface(false);
    expect(sanitizePersistedRightPanelSurfaces(null, regularFallback)).toEqual({
      surfaces: [{ id: "changes", kind: "changes" }],
      activeSurfaceId: "changes",
      closedSurfaces: [],
    });
  });

  test("toPersistedRightPanelSurfacesState uses explicit fallback when only ephemeral thread tabs exist", () => {
    const threadSurface = {
      id: "thread:th_worker_1" as `thread:${ThreadId}`,
      kind: "thread" as const,
      threadId: "th_worker_1" as ThreadId,
    };
    expect(
      toPersistedRightPanelSurfacesState(
        {
          surfaces: [threadSurface],
          activeSurfaceId: threadSurface.id,
          closedSurfaces: [],
        },
        resolveDefaultRightPanelSurface(true),
      ),
    ).toEqual({
      surfaces: [{ id: "subagents", kind: "subagents" }],
      activeSurfaceId: "subagents",
      closedSurfaces: [],
    });
    expect(
      toPersistedRightPanelSurfacesState(
        {
          surfaces: [threadSurface],
          activeSurfaceId: threadSurface.id,
          closedSurfaces: [],
        },
        resolveDefaultRightPanelSurface(false),
      ),
    ).toEqual({
      surfaces: [{ id: "changes", kind: "changes" }],
      activeSurfaceId: "changes",
      closedSurfaces: [],
    });
  });

  test("session cache and storage default Topic Lead threads to subagents while preserving persisted tabs", () => {
    const storage = createMemoryStorage();
    const cache = createRightPanelSessionCache(storage);
    const leadKey = rightPanelContextKey("env_1", "th_lead_1");
    const workerKey = rightPanelContextKey("env_1", "th_worker_1");
    const persistedLeadKey = rightPanelContextKey("env_1", "th_lead_persisted");

    expect(cache.has(leadKey)).toBe(false);
    expect(cache.load(leadKey, resolveDefaultRightPanelSurface(true))).toEqual({
      surfaces: [{ id: "subagents", kind: "subagents" }],
      activeSurfaceId: "subagents",
      closedSurfaces: [],
    });
    expect(cache.load(workerKey, resolveDefaultRightPanelSurface(false))).toEqual({
      surfaces: [{ id: "changes", kind: "changes" }],
      activeSurfaceId: "changes",
      closedSurfaces: [],
    });

    // Persisted tabs on a Topic Lead thread stay untouched.
    writeRightPanelSurfacesForContext(
      persistedLeadKey,
      {
        surfaces: [{ id: "files", kind: "files" }, { id: "changes", kind: "changes" }],
        activeSurfaceId: "changes",
        closedSurfaces: [],
      },
      storage,
      resolveDefaultRightPanelSurface(true),
    );
    expect(cache.has(persistedLeadKey)).toBe(true);
    expect(
      readRightPanelSurfacesForContext(
        persistedLeadKey,
        storage,
        resolveDefaultRightPanelSurface(true),
      ),
    ).toEqual({
      surfaces: [{ id: "files", kind: "files" }, { id: "changes", kind: "changes" }],
      activeSurfaceId: "changes",
      closedSurfaces: [],
    });
    expect(cache.load(persistedLeadKey, resolveDefaultRightPanelSurface(true))).toEqual({
      surfaces: [{ id: "files", kind: "files" }, { id: "changes", kind: "changes" }],
      activeSurfaceId: "changes",
      closedSurfaces: [],
    });

    // Explicit save marks the context as persisted for subsequent loads.
    cache.save(
      leadKey,
      {
        surfaces: [{ id: "changes", kind: "changes" }],
        activeSurfaceId: "changes",
        closedSurfaces: [],
      },
      resolveDefaultRightPanelSurface(true),
    );
    expect(cache.has(leadKey)).toBe(true);
    expect(cache.load(leadKey, resolveDefaultRightPanelSurface(true))).toEqual({
      surfaces: [{ id: "changes", kind: "changes" }],
      activeSurfaceId: "changes",
      closedSurfaces: [],
    });
  });

  test("untouched default state upgrades from changes to subagents without premature storage writes", () => {
    const storage = createMemoryStorage();
    const cache = createRightPanelSessionCache(storage);
    const newLeadKey = rightPanelContextKey("env_1", "th_new_lead");

    // Step 1: Newly created Topic Lead is selected before the Topic arrives in store (shellHydrated is already true).
    const onSelect = resolveRightPanelSyncAction({
      contextChanged: true,
      hadPersistedState: cache.has(newLeadKey),
      userMutated: false,
      loadedIsTopicLead: false,
      isTopicLead: false,
    });
    expect(onSelect).toEqual({ load: "context", shouldSave: false });
    expect(cache.has(newLeadKey)).toBe(false);

    // Step 2: Initial render of untouched default does not persist changes.
    expect(
      resolveRightPanelSyncAction({
        contextChanged: false,
        hadPersistedState: false,
        userMutated: false,
        loadedIsTopicLead: false,
        isTopicLead: false,
      }),
    ).toEqual({ load: "none", shouldSave: false });
    expect(cache.has(newLeadKey)).toBe(false);

    // Step 3: Topic arrives in store — untouched default upgrades cleanly to subagents without locking changes.
    expect(
      resolveRightPanelSyncAction({
        contextChanged: false,
        hadPersistedState: false,
        userMutated: false,
        loadedIsTopicLead: false,
        isTopicLead: true,
      }),
    ).toEqual({ load: "default", shouldSave: false });
    expect(cache.load(newLeadKey, resolveDefaultRightPanelSurface(true))).toEqual({
      surfaces: [{ id: "subagents", kind: "subagents" }],
      activeSurfaceId: "subagents",
      closedSurfaces: [],
    });
    expect(cache.has(newLeadKey)).toBe(false);

    // Step 4: Explicit user mutation persists the state and prevents subsequent default upgrades.
    expect(
      resolveRightPanelSyncAction({
        contextChanged: false,
        hadPersistedState: false,
        userMutated: true,
        loadedIsTopicLead: false,
        isTopicLead: true,
      }),
    ).toEqual({ load: "none", shouldSave: true });

    // Step 5: Already persisted threads never upgrade their saved tabs.
    expect(
      resolveRightPanelSyncAction({
        contextChanged: false,
        hadPersistedState: true,
        userMutated: false,
        loadedIsTopicLead: false,
        isTopicLead: true,
      }),
    ).toEqual({ load: "none", shouldSave: true });
  });
});

describe("Settings toggle helpers", () => {
  test("toggles between opening and closing Settings", () => {
    expect(resolveSettingsToggleAction(false)).toBe("open");
    expect(resolveSettingsToggleAction(true)).toBe("close");
  });

  test("returns contextual accessibility label for Settings trigger", () => {
    expect(settingsToggleLabel(false)).toBe("Settings");
    expect(settingsToggleLabel(true)).toBe("Close settings");
  });
});
