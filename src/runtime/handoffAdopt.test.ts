import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import type { EnvironmentDescriptor, ProjectShell, ThreadDetail, ThreadShell } from "../contracts";
import { adoptThreadHandoff, RpcHttpError } from "./rpcClient";
import { ClientRegistry } from "./registry";

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-local",
  name: "Local Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:8080",
  requiresPairing: true,
  providers: [],
};

const project: ProjectShell = {
  id: "proj-1",
  title: "Demo",
  workspaceRoot: "/tmp/demo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

function makeFencedThread(overrides?: Partial<ThreadShell>): ThreadShell {
  return {
    id: "t-fenced",
    projectId: "proj-1",
    title: "Fenced Thread",
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t-fenced" },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 1,
    lastError: null,
    latestMessagePreview: "hello",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:01:00Z",
    archivedAt: null,
    linkOrigin: {
      sourceEnvironmentId: "env-remote",
      linkId: "link-limited",
      fenced: true,
    },
    handoff: {
      id: "handoff-1",
      threadId: "t-fenced",
      mode: "conversation-only",
      status: "adopted",
      sourceEnvironmentId: "env-remote",
      targetEnvironmentId: "env-local",
      targetProjectId: "proj-1",
      createdAt: "2026-01-01T00:00:30Z",
      updatedAt: "2026-01-01T00:01:00Z",
    },
    ...overrides,
  };
}

function makeDetail(thread: ThreadShell, seq = 5): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [
      {
        type: "user_message",
        id: "item-1",
        threadId: thread.id,
        runId: null,
        createdBy: "user",
        creationSource: "client",
        text: "hello",
        createdAt: "2026-01-01T00:00:10Z",
      },
    ],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq,
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("adoptThreadHandoff posts linkId and validates ThreadShell response", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  const adopted = makeFencedThread({
    id: "t/fenced",
    updatedAt: "2026-01-01T00:02:00Z",
    linkOrigin: {
      sourceEnvironmentId: "env-remote",
      linkId: "link-limited",
      fenced: false,
    },
  });
  let badShape = false;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: headers.Authorization ?? null,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    if (badShape) return json({ ok: true });
    return json(adopted);
  };
  try {
    const result = await adoptThreadHandoff(
      "http://127.0.0.1:8080/",
      "tok-1",
      "t/fenced",
      "link-limited",
    );
    expect(result.linkOrigin?.fenced).toBe(false);
    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:8080/api/threads/t%2Ffenced/handoff/adopt",
      method: "POST",
      auth: "Bearer tok-1",
      body: { linkId: "link-limited" },
    });

    badShape = true;
    let threw = false;
    try {
      await adoptThreadHandoff("http://127.0.0.1:8080", "tok-1", "t-fenced", "link-limited");
    } catch (error) {
      threw = true;
      expect(String(error)).toContain("Invalid handoff adopt response");
    }
    expect(threw).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registry.adoptHandoff reconciles shell and detail without bumping stream seqs", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  let adoptHandler: () => Response = () =>
    json(
      {
        code: "forbidden",
        message: "Only full-access sessions can adopt a fenced thread",
        retryable: false,
      },
      403,
    );

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/pairing/exchange")) {
      return json({
        sessionId: "sess-1",
        accessToken: "tok-1",
        environment: envDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/ws-ticket")) {
      return json({ code: "unauthorized", message: "nope", retryable: false }, 401);
    }
    if (url.endsWith("/api/threads/t-fenced/handoff/adopt")) {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      expect(body).toEqual({ linkId: "link-limited" });
      return adoptHandler();
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const registry = new ClientRegistry();
    await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 8080,
      useTls: false,
      code: "invite-1",
      deviceLabel: "Desktop",
    });

    const store = registry.getStore("env-local")!;
    const fenced = makeFencedThread();
    store.applyShellMessage({ type: "snapshot", seq: 10, projects: [project], threads: [fenced] });
    store.setActiveThread("t-fenced");
    store.applyThreadMessage("t-fenced", {
      type: "snapshot",
      seq: 5,
      detail: makeDetail(fenced, 5),
    });

    // 403 rejection leaves thread fenced.
    let caught: unknown = null;
    try {
      await registry.adoptHandoff("env-local", "t-fenced", "link-limited");
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof RpcHttpError).toBe(true);
    expect((caught as RpcHttpError).status).toBe(403);
    expect(store.threads()[0]?.linkOrigin?.fenced).toBe(true);
    expect(store.activeThreadDetail()?.thread.linkOrigin?.fenced).toBe(true);

    // 200 reconciles both threads list and activeThreadDetail without bumping seq.
    const unfenced = makeFencedThread({
      updatedAt: "2026-01-01T00:02:00Z",
      linkOrigin: {
        sourceEnvironmentId: "env-remote",
        linkId: "link-limited",
        fenced: false,
      },
    });
    adoptHandler = () => json(unfenced);
    const updated = await registry.adoptHandoff("env-local", "t-fenced", "link-limited");
    expect(updated.linkOrigin?.fenced).toBe(false);
    expect(store.threads()[0]?.linkOrigin?.fenced).toBe(false);
    expect(store.activeThreadDetail()?.thread.linkOrigin?.fenced).toBe(false);
    expect(store.shellSeq()).toBe(10);
    expect(store.getThreadSeq("t-fenced")).toBe(5);

    // Subsequent WS events at seq + 1 still apply cleanly.
    const reoffered = makeFencedThread({
      updatedAt: "2026-01-01T00:03:00Z",
      title: "WS Updated",
      linkOrigin: {
        sourceEnvironmentId: "env-remote",
        linkId: "link-limited",
        fenced: false,
      },
      handoff: {
        ...fenced.handoff!,
        id: "handoff-2",
        status: "offered",
        updatedAt: "2026-01-01T00:03:00Z",
      },
    });
    store.applyShellMessage({ type: "threadUpserted", seq: 11, thread: reoffered });
    store.applyThreadMessage("t-fenced", { type: "threadUpdated", seq: 6, thread: reoffered });
    expect(store.shellSeq()).toBe(11);
    expect(store.getThreadSeq("t-fenced")).toBe(6);
    expect(store.threads()[0]?.handoff?.status).toBe("offered");
    expect(store.activeThreadDetail()?.thread.title).toBe("WS Updated");

    // Idempotent/stale adopt response must not regress newer WS state.
    const staleRepeat = await registry.adoptHandoff("env-local", "t-fenced", "link-limited");
    expect(staleRepeat.updatedAt).toBe("2026-01-01T00:02:00Z");
    expect(store.threads()[0]?.handoff?.status).toBe("offered");
    expect(store.activeThreadDetail()?.thread.title).toBe("WS Updated");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
