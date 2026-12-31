import { signal } from "nsh";
import { describe, expect, test } from "nsh/test";

import type { ThreadId } from "../contracts";
import {
  DEFAULT_BUILT_IN_SURFACE,
  DEFAULT_TOPIC_LEAD_SURFACE,
  SIDEBAR_TOGGLE_BUTTON_SIZE,
  SIDEBAR_TOGGLE_CONTENT_GAP,
  SIDEBAR_TOGGLE_LEFT_OFFSET,
  createRightPanelSessionCache,
  observePrefersReducedMotion,
  readPrefersReducedMotion,
  readRightPanelSurfacesForContext,
  resolveDefaultRightPanelSurface,
  resolveHeaderSidebarToggleClearance,
  resolveRightPanelSyncAction,
  resolveSettingsToggleAction,
  rightPanelContextKey,
  sanitizePersistedRightPanelSurfaces,
  settingsToggleLabel,
  toPersistedRightPanelSurfacesState,
  writeRightPanelSurfacesForContext,
  type WebStorageLike,
} from "./workspaceLayout";
import { TITLE_BAR_CONTROL_GAP, computeTitleBarInsets } from "./desktopShell";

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

describe("resolveHeaderSidebarToggleClearance", () => {
  test("covers sidebar open and collapsed across Web, macOS windowed, and macOS fullscreen", () => {
    const webInset = computeTitleBarInsets({ height: 0, left: 0, right: 0 }, true).headerLeftInset;
    const macWindowedInset = computeTitleBarInsets(
      { height: 40, left: 72, right: 0 },
      true,
    ).headerLeftInset;
    const macFullscreenInset = computeTitleBarInsets(
      { height: 40, left: 0, right: 0 },
      true,
    ).headerLeftInset;

    // Sidebar open: no toggle overlay, so no extra clearance on any host.
    expect(resolveHeaderSidebarToggleClearance(true, 0)).toEqual({
      titleBarLeftInset: 0,
      titleBarLeadingOffset: 0,
    });
    expect(resolveHeaderSidebarToggleClearance(true, macWindowedInset)).toEqual({
      titleBarLeftInset: 0,
      titleBarLeadingOffset: 0,
    });
    expect(resolveHeaderSidebarToggleClearance(true, macFullscreenInset)).toEqual({
      titleBarLeftInset: 0,
      titleBarLeadingOffset: 0,
    });

    // Sidebar collapsed on Web (headerLeftInset === 0): clears button [12, 40] + 12px gap.
    const expectedZeroInset =
      SIDEBAR_TOGGLE_LEFT_OFFSET + SIDEBAR_TOGGLE_BUTTON_SIZE + SIDEBAR_TOGGLE_CONTENT_GAP;
    expect(resolveHeaderSidebarToggleClearance(false, webInset)).toEqual({
      titleBarLeftInset: expectedZeroInset,
      titleBarLeadingOffset: expectedZeroInset,
    });
    expect(expectedZeroInset).toBe(52);
    expect(expectedZeroInset).toBeGreaterThanOrEqual(
      SIDEBAR_TOGGLE_LEFT_OFFSET + SIDEBAR_TOGGLE_BUTTON_SIZE,
    );

    // Sidebar collapsed on macOS fullscreen (headerLeftInset === 0): identical clearance.
    expect(resolveHeaderSidebarToggleClearance(false, macFullscreenInset)).toEqual({
      titleBarLeftInset: expectedZeroInset,
      titleBarLeadingOffset: expectedZeroInset,
    });

    // Sidebar collapsed on macOS windowed (headerLeftInset = 80, button [80, 108] + 12px gap).
    const macWindowed = resolveHeaderSidebarToggleClearance(false, macWindowedInset);
    expect(macWindowed).toEqual({
      titleBarLeftInset: 120,
      titleBarLeadingOffset: 48,
    });
    // Web / non-TitleBar edge matches TitleBar native inset (72) + leading offset (48).
    expect(macWindowed.titleBarLeftInset).toBe(
      macWindowedInset - TITLE_BAR_CONTROL_GAP + macWindowed.titleBarLeadingOffset,
    );
    expect(macWindowed.titleBarLeftInset).toBeGreaterThanOrEqual(
      macWindowedInset + SIDEBAR_TOGGLE_BUTTON_SIZE,
    );
  });

  test("treats non-finite or negative headerLeftInset as zero", () => {
    expect(resolveHeaderSidebarToggleClearance(false, Number.NaN)).toEqual({
      titleBarLeftInset: 52,
      titleBarLeadingOffset: 52,
    });
    expect(resolveHeaderSidebarToggleClearance(false, -10)).toEqual({
      titleBarLeftInset: 52,
      titleBarLeadingOffset: 52,
    });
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

describe("Reduced motion helpers", () => {
  test("readPrefersReducedMotion prefers native reduceMotion and falls back to matchMedia", () => {
    const g = globalThis as {
      window?: { matchMedia?: (query: string) => { matches?: boolean } };
    };
    const prevWindow = g.window;
    try {
      g.window = {
        matchMedia: (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }),
      };

      expect(readPrefersReducedMotion(() => false)).toBe(false);
      expect(readPrefersReducedMotion(() => true)).toBe(true);
      expect(readPrefersReducedMotion(null)).toBe(true);
      expect(
        readPrefersReducedMotion(() => {
          throw new Error("unavailable");
        }),
      ).toBe(true);

      g.window = undefined;
      expect(readPrefersReducedMotion(null)).toBe(false);
      expect(readPrefersReducedMotion(() => true)).toBe(true);
    } finally {
      g.window = prevWindow;
    }
  });

  test("observePrefersReducedMotion reacts to native reduceMotion signal and stops after unsubscribe", async () => {
    const native = signal(false);
    const changes: boolean[] = [];
    const stop = observePrefersReducedMotion((matches) => changes.push(matches), {
      nativeReduceMotion: native,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(changes).toEqual([]);

    native.set(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(changes).toEqual([true]);

    native.set(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(changes).toEqual([true]);

    stop();
    native.set(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(changes).toEqual([true]);
  });

  test("observePrefersReducedMotion falls back to window.matchMedia when native is unavailable", () => {
    const g = globalThis as {
      window?: {
        matchMedia?: (query: string) => {
          matches?: boolean;
          addEventListener?: (type: string, listener: (event: { matches?: boolean }) => void) => void;
          removeEventListener?: (type: string, listener: (event: { matches?: boolean }) => void) => void;
        };
      };
    };
    const prevWindow = g.window;
    const listeners: Array<(event: { matches?: boolean }) => void> = [];
    let removed = false;
    try {
      g.window = {
        matchMedia: () => ({
          matches: false,
          addEventListener: (_type, cb) => {
            listeners.push(cb);
          },
          removeEventListener: (_type, cb) => {
            const idx = listeners.indexOf(cb);
            if (idx >= 0) {
              listeners.splice(idx, 1);
              removed = true;
            }
          },
        }),
      };

      const changes: boolean[] = [];
      const stop = observePrefersReducedMotion((matches) => changes.push(matches), {
        nativeReduceMotion: null,
      });
      for (const cb of listeners) {
        cb({ matches: true });
      }
      expect(changes).toEqual([true]);
      stop();
      expect(removed).toBe(true);
    } finally {
      g.window = prevWindow;
    }
  });
});
