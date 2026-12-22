import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import type {
  EnvironmentDescriptor,
  ProjectShell,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "./environmentStore";
import { EnvironmentSupervisor, retryDelayMs, RETRY_MAX_DELAY_MS } from "./supervisor";
import {
  clearDraftsForEnvironment,
  getDraft,
  loadDrafts,
  loadLastSelection,
  loadSavedEnvironments,
  removeEnvironment,
  saveEnvironment,
  saveLastSelection,
  setDraft,
  type SavedEnvironment,
} from "./storage";

const project: ProjectShell = {
  id: "p1",
  title: "Project",
  workspaceRoot: "/tmp/p1",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeThread(id: string, projectId = "p1"): ThreadShell {
  return {
    id,
    projectId,
    title: `Thread ${id}`,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "test" },
    runtimeMode: "approval-required",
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
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 0,
  };
}

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-1",
  name: "Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:8080",
  requiresPairing: true,
  providers: [],
};

const savedEnv: SavedEnvironment = {
  environmentId: "env-1",
  displayName: "Host",
  host: "127.0.0.1",
  port: 8080,
  useTls: false,
  sessionId: "sess-1",
  token: "tok-1",
  maxRuntimeMode: "full-access",
};

test("shell snapshot and deltas dedupe by seq", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [t1] });
  expect(store.shellSeq()).toBe(10);
  expect(store.projects().length).toBe(1);
  expect(store.threads().length).toBe(1);

  const t2 = makeThread("t2");
  store.applyShellMessage({ type: "threadUpserted", seq: 11, thread: t2 });
  expect(store.shellSeq()).toBe(11);
  expect(store.threads().length).toBe(2);

  // Duplicate seq is ignored.
  store.applyShellMessage({
    type: "threadUpserted",
    seq: 11,
    thread: { ...t2, title: "stale" },
  });
  expect(store.threads()[1]?.title).toBe("Thread t2");

  store.applyShellMessage({ type: "threadRemoved", seq: 12, threadId: "t1" });
  expect(store.threads().length).toBe(1);
  expect(store.shellSeq()).toBe(12);

  // Stale snapshot is ignored.
  store.applyShellMessage({ type: "snapshot", seq: 5, projects: [], threads: [] });
  expect(store.projects().length).toBe(1);
  expect(store.shellSeq()).toBe(12);
});

test("thread stream applies snapshot and streaming text deltas", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 5,
    detail: makeDetail(t1),
  });
  expect(store.getThreadSeq("t1")).toBe(5);
  expect(store.activeThreadDetail()?.thread.id).toBe("t1");

  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 6,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "Hel",
    isReasoning: false,
  });
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 7,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "lo",
    isReasoning: false,
  });
  const detail = store.activeThreadDetail();
  expect(detail?.items.length).toBe(1);
  const item = detail?.items[0];
  expect(item?.type).toBe("assistant_message");
  if (item?.type === "assistant_message") {
    expect(item.text).toBe("Hello");
    expect(item.streaming).toBe(true);
  }

  // Ephemeral text deltas share the latest persisted seq and must append.
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 7,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "!",
    isReasoning: false,
  });
  // Stale delta seq (< currentSeq) is still ignored.
  store.applyThreadMessage("t1", {
    type: "textDelta",
    seq: 6,
    threadId: "t1",
    runId: "r1",
    itemId: "i1",
    delta: "stale",
    isReasoning: false,
  });
  if (store.activeThreadDetail()?.items[0]?.type === "assistant_message") {
    expect((store.activeThreadDetail()?.items[0] as { text: string }).text).toBe("Hello!");
  }

  // Stale snapshot for this thread ignored.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 4,
    detail: makeDetail(t1),
  });
  expect(store.getThreadSeq("t1")).toBe(7);
  expect(store.activeThreadDetail()?.items.length).toBe(1);
});

test("late events for an old thread do not overwrite the newly selected thread", () => {
  const store = new EnvironmentStore("env-1");
  const t1 = makeThread("t1");
  const t2 = makeThread("t2");
  store.applyShellMessage({ type: "snapshot", seq: 1, projects: [project], threads: [t1, t2] });
  store.setActiveThread("t1");
  store.applyThreadMessage("t1", { type: "snapshot", seq: 1, detail: makeDetail(t1) });

  store.setActiveThread("t2");
  store.applyThreadMessage("t2", {
    type: "snapshot",
    seq: 2,
    detail: makeDetail(t2),
  });
  expect(store.activeThreadDetail()?.thread.id).toBe("t2");

  // A late snapshot from t1 arrives after t2 was selected.
  store.applyThreadMessage("t1", {
    type: "snapshot",
    seq: 9,
    detail: makeDetail({ ...t1, title: "Late t1" }),
  });
  expect(store.activeThreadDetail()?.thread.id).toBe("t2");
  expect(store.getThreadDetail("t1")?.thread.title).toBe("Late t1");
});

test("storage persists environments, selection, and per-environment drafts", async () => {
  await Storage.clear();
  await saveEnvironment(savedEnv);
  expect((await loadSavedEnvironments()).length).toBe(1);

  await saveLastSelection({ environmentId: "env-1", projectId: "p1", threadId: "t1" });
  const selection = await loadLastSelection();
  expect(selection.environmentId).toBe("env-1");
  expect(selection.projectId).toBe("p1");
  expect(selection.threadId).toBe("t1");

  await setDraft("env-1", "t1", "unsent");
  await setDraft("env-1", "t2", "another");
  await setDraft("env-2", "t1", "other env");
  expect(await getDraft("env-1", "t1")).toBe("unsent");
  expect((await loadDrafts())["env-1:t2"]).toBe("another");

  await clearDraftsForEnvironment("env-1");
  expect(await getDraft("env-1", "t1")).toBe("");
  expect(await getDraft("env-2", "t1")).toBe("other env");

  await removeEnvironment("env-1");
  expect((await loadSavedEnvironments()).length).toBe(0);
  expect((await loadLastSelection()).environmentId).toBeNull();
  expect(await getDraft("env-1", "t2")).toBe("");
});

test("retry delay ladder is jittered and capped", () => {
  expect(retryDelayMs(0, 0)).toBe(500);
  expect(retryDelayMs(0, 1)).toBe(1000);
  expect(retryDelayMs(1, 0)).toBe(1000);
  expect(retryDelayMs(20, 1)).toBe(RETRY_MAX_DELAY_MS);
  expect(retryDelayMs(20, 0)).toBe(RETRY_MAX_DELAY_MS / 2);
  expect(typeof AbortSignal.timeout).toBe("function");
});

test("supervisor enters auth_error on 401 ticket without retrying", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ code: "unauthorized", message: "Device revoked", retryable: false }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const store = new EnvironmentStore("env-auth");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-auth",
      target: { host: "127.0.0.1", port: 1, useTls: false },
      token: "bad-token",
      store,
    });
    supervisor.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Device revoked");
    expect(calls).toBe(1);
    supervisor.retryNow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(1);
    await supervisor.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("supervisor retries a transient failure then stops on auth failure", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "internal", message: "boom", retryable: true }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ code: "forbidden", message: "Revoked", retryable: false }),
      { status: 403, headers: { "content-type": "application/json" } },
    );
  };
  try {
    const store = new EnvironmentStore("env-retry");
    const supervisor = new EnvironmentSupervisor({
      environmentId: "env-retry",
      target: { host: "127.0.0.1", port: 1, useTls: false },
      token: "tok",
      store,
    });
    const startedAt = performance.now();
    supervisor.start();
    expect(store.connectionState()).toBe("connecting");
    await new Promise((resolve) => setTimeout(resolve, 1400));
    const elapsed = performance.now() - startedAt;
    expect(calls).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(store.connectionState()).toBe("auth_error");
    expect(store.lastError()).toBe("Revoked");
    await supervisor.stop();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry pairs, dispatches with generated commandId, and forgets", async () => {
  await Storage.clear();
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    const body = rawBody === "" ? null : JSON.parse(rawBody);
    requests.push({ url, method, auth: headers.Authorization ?? null, body });
    if (url.endsWith("/api/pairing/exchange")) {
      return new Response(
        JSON.stringify({
          sessionId: "sess-1",
          accessToken: "tok-1",
          environment: envDescriptor,
          scopes: ["orchestration:read", "orchestration:operate"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/ws-ticket")) {
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "nope", retryable: false }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/api/rpc/dispatch")) {
      const command = body as { commandId: string; type: string };
      return new Response(
        JSON.stringify({
          commandId: command.commandId,
          aggregateKind: "project",
          aggregateId: "p1",
          commandType: command.type,
          acceptedAt: "2026-01-01T00:00:00Z",
          resultSequence: 1,
          status: "accepted",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const { ClientRegistry } = await import("./registry");
    const registry = new ClientRegistry();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-123",
      deviceLabel: "Laptop",
    });
    expect(saved.environmentId).toBe("env-1");
    expect(registry.environments().length).toBe(1);
    expect(registry.activeEnvironmentId()).toBe("env-1");

    const receipt = await registry.dispatchCommand("env-1", {
      type: "projectCreate",
      projectId: "p2",
      title: "New",
      workspaceRoot: "/tmp/p2",
    });
    expect(receipt.status).toBe("accepted");
    const dispatchRequest = requests.find((request) => request.url.endsWith("/api/rpc/dispatch"));
    expect(dispatchRequest?.auth).toBe("Bearer tok-1");
    const dispatchedBody = dispatchRequest?.body as { commandId?: string } | undefined;
    expect(typeof dispatchedBody?.commandId).toBe("string");
    expect((dispatchedBody?.commandId ?? "").length).toBeGreaterThan(10);
    expect(receipt.commandId).toBe(dispatchedBody?.commandId);

    await registry.setDraft("env-1", "t1", "draft text");
    expect(registry.getDraft("env-1", "t1")).toBe("draft text");
    await registry.forgetEnvironment("env-1");
    expect(registry.environments().length).toBe(0);
    expect(registry.activeEnvironmentId()).toBeNull();
    expect(registry.getDraft("env-1", "t1")).toBe("");
    expect((await loadSavedEnvironments()).length).toBe(0);
    expect((await loadDrafts())["env-1:t1"]).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});
