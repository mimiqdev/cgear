import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, IsoDateTime, ThreadId, ThreadPreviewState } from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { previewSyncKey, resolveSyncedPreview } from "./previewSync";

function makeState(overrides: Partial<ThreadPreviewState> = {}): ThreadPreviewState {
  return {
    threadId: "thr-preview-1" as ThreadId,
    active: true,
    tabId: "tab-abcd1234",
    url: "http://127.0.0.1:4173/app",
    title: "Demo App",
    viewportWidth: 1280,
    viewportHeight: 800,
    updatedAt: "2026-12-25T10:00:00Z" as IsoDateTime,
    ...overrides,
  };
}

describe("previewSync", () => {
  test("syncs valid loopback preview when session has preview:operate", () => {
    const state = makeState();
    const decision = resolveSyncedPreview(state, {
      hasPreviewOperate: true,
      host: "127.0.0.1",
      serverPort: 7319,
      lastAppliedKey: null,
    });
    expect(decision).not.toBeNull();
    expect(decision?.shouldOpen).toBe(true);
    expect(decision?.target.url).toBe("http://127.0.0.1:4173/app");
    expect(decision?.badgeLabel).toBe("Agent preview synced");
    expect(decision?.title).toBe("Demo App");

    const repeated = resolveSyncedPreview(state, {
      hasPreviewOperate: true,
      host: "127.0.0.1",
      serverPort: 7319,
      lastAppliedKey: previewSyncKey(state),
    });
    expect(repeated?.shouldOpen).toBe(false);
  });

  test("blocks sync without preview:operate scope, when inactive, or on forbidden target", () => {
    const state = makeState();
    expect(
      resolveSyncedPreview(state, {
        hasPreviewOperate: false,
        host: "127.0.0.1",
        serverPort: 7319,
        lastAppliedKey: null,
      }),
    ).toBeNull();

    expect(
      resolveSyncedPreview(makeState({ active: false }), {
        hasPreviewOperate: true,
        host: "127.0.0.1",
        serverPort: 7319,
        lastAppliedKey: null,
      }),
    ).toBeNull();

    expect(
      resolveSyncedPreview(makeState({ url: "http://127.0.0.1:7319/api/environment" }), {
        hasPreviewOperate: true,
        host: "127.0.0.1",
        serverPort: 7319,
        lastAppliedKey: null,
      }),
    ).toBeNull();

    expect(
      resolveSyncedPreview(makeState({ url: "http://169.254.169.254/latest/meta-data/" }), {
        hasPreviewOperate: true,
        host: "127.0.0.1",
        serverPort: 7319,
        lastAppliedKey: null,
      }),
    ).toBeNull();
  });

  test("EnvironmentStore applies ephemeral previewStateUpdated without sequence gating", () => {
    const store = new EnvironmentStore("env-preview-test" as EnvironmentId);
    const tid = "thr-preview-1" as ThreadId;
    const activeState = makeState({ threadId: tid });
    store.applyThreadMessage(tid, {
      type: "previewStateUpdated",
      seq: 0,
      state: activeState,
    });
    expect(store.getThreadPreviewState(tid)?.url).toBe("http://127.0.0.1:4173/app");

    store.applyThreadMessage(tid, {
      type: "previewStateUpdated",
      seq: 0,
      state: makeState({ threadId: tid, active: false, url: undefined, tabId: undefined }),
    });
    expect(store.getThreadPreviewState(tid)).toBeNull();
  });
});
