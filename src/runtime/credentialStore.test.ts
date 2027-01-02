import { manualRoute } from "./routes";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import {
  PROTOCOL_VERSION,
  type EnvironmentDescriptor,
  type ProjectShell,
  type ThreadShell,
} from "../contracts";
import { ClientRegistry } from "./registry";
import {
  EnvironmentIdentityMismatchError,
  ProtocolVersionMismatchError,
  RpcWebSocket,
  type RpcWebSocketConnectOptions,
  type RpcWebSocketHandlers,
} from "./rpcClient";
import {
  combineEnvironmentRecord,
  createMemoryCredentialStore,
  createUnavailableCredentialStore,
  credentialOfEnvironment,
  CredentialStoreUnavailableError,
  dedupeEnvironmentProfiles,
  detectNshCredentialStorageCapability,
  loadEnvironmentProfiles,
  loadEnvironmentRecordsWithCredential,
  loadLastSelection,
  loadSavedEnvironments,
  parseEnvironmentCredential,
  parseEnvironmentProfile,
  plaintextCredentialStore,
  saveEnvironment,
  removeEnvironment,
  profileOfEnvironment,
  removeEnvironmentWithCredential,
  rotateEnvironmentCredential,
  saveEnvironmentProfile,
  saveEnvironmentWithCredential,
  saveLastSelection,
  setDraft,
  STORAGE_KEYS,
  updateEnvironmentProfile,
  type CredentialStore,
  type EnvironmentProfile,
  type SavedEnvironment,
} from "./storage";

class FakeConnection {
  writes: string[] = [];
  closeCode: number | null = null;
  closeReason: string | null = null;
  disposed = false;
  private queue: Array<string | null | Error> = [];
  private waiter: ((value: string | null) => void) | null = null;
  private rejecter: ((error: Error) => void) | null = null;
  private autoPong = true;

  push(frame: string | object | null): void {
    this.queue.push(typeof frame === "object" && frame !== null ? JSON.stringify(frame) : frame);
    this.flush();
  }

  private flush(): void {
    if (this.waiter === null && this.rejecter === null) return;
    if (this.queue.length === 0) return;
    const next = this.queue.shift();
    const resolve = this.waiter;
    const reject = this.rejecter;
    this.waiter = null;
    this.rejecter = null;
    if (next instanceof Error) reject?.(next);
    else resolve?.(next ?? null);
  }

  async read(): Promise<string | Uint8Array | null> {
    if (this.queue.length > 0) {
      const next = this.queue.shift();
      if (next instanceof Error) throw next;
      return next ?? null;
    }
    return new Promise((resolve, reject) => {
      this.waiter = resolve;
      this.rejecter = reject;
    });
  }

  async write(data: string | Uint8Array): Promise<void> {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    this.writes.push(text);
    if (this.autoPong) {
      const parsed = JSON.parse(text) as { type?: string; ts?: number };
      if (parsed.type === "ping" && typeof parsed.ts === "number") {
        const ts = parsed.ts;
        queueMicrotask(() => {
          this.push({ type: "pong", ts });
        });
      }
    }
  }

  async close(code?: number | null, reason?: string | null): Promise<void> {
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.push(null);
  }

  dispose(): void {
    this.disposed = true;
  }

  frames(): Array<Record<string, unknown>> {
    return this.writes.map((text) => JSON.parse(text) as Record<string, unknown>);
  }
}

function makeSocket(conn: FakeConnection, handlers?: RpcWebSocketHandlers): RpcWebSocket {
  const Constructor = RpcWebSocket as unknown as new (
    connection: unknown,
    handlers: RpcWebSocketHandlers,
  ) => RpcWebSocket;
  return new Constructor(conn, handlers ?? {});
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDescriptor(
  environmentId: string,
  name: string,
  listenAddr: string,
  protocolVersion: number = PROTOCOL_VERSION,
): EnvironmentDescriptor {
  return {
    environmentId,
    name,
    version: "0.1.0",
    protocolVersion,
    listenAddr,
    requiresPairing: true,
    providers: [],
  };
}

function makeProject(id: string, title: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot: `/tmp/${id}`,
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(id: string, projectId: string, title: string): ThreadShell {
  return {
    id,
    projectId,
    title,
    modelSelection: { instanceId: "pi-1", model: "synth-model" },
    runtimeMode: "auto",
    interactionMode: "default",
    workspaceMode: "local",
    branch: null,
    worktreePath: null,
    latestRunId: null,
    latestTurnState: null,
    activeRunId: null,
    pinned: false,
    archivedAt: null,
    goal: null,
    lineage: {
      parentThreadId: null,
      forkedFromRunId: null,
      rootThreadId: id,
    },
    linkOrigin: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    pendingRequestCount: 0,
    queuedRunCount: 0,
    queueHeld: false,
    lastSeq: 1,
    hasUnread: false,
  } as unknown as ThreadShell;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleEnvA: SavedEnvironment = {
  environmentId: "env-a",
  displayName: "Synthetic Host A",
  routes: [manualRoute("http://10.0.0.1:8081")],
  host: " 10.0.0.1 ",
  port: 8081,
  useTls: false,
  sessionId: "sess-a-1",
  token: "synth-tok-a-1",
  maxRuntimeMode: "auto",
};

test("NSH 0.12.0 credential capability reports unavailable and fails closed", async () => {
  await Storage.clear();

  const capability = detectNshCredentialStorageCapability();
  expect(capability.available).toBe(false);
  expect(capability.persistent).toBe(false);
  expect(capability.protection).toBe("unavailable");
  expect(capability.backend).toBe("none");
  expect(capability.reason?.includes("NSH 0.12.0")).toBe(true);
  expect(capability.reason?.includes("Storage")).toBe(true);

  const unavailable = createUnavailableCredentialStore();
  for (const op of [
    () => unavailable.get("env-a"),
    () => unavailable.put("env-a", { sessionId: "sess-1", token: "synth-tok" }),
    () => unavailable.remove("env-a"),
    () => unavailable.clear!(),
  ]) {
    let caught: unknown = null;
    try {
      await op();
    } catch (error) {
      caught = error;
    }
    expect(caught instanceof CredentialStoreUnavailableError).toBe(true);
  }

  let saveCaught: unknown = null;
  try {
    await saveEnvironmentWithCredential(sampleEnvA, unavailable);
  } catch (error) {
    saveCaught = error;
  }
  expect(saveCaught instanceof CredentialStoreUnavailableError).toBe(true);
  expect(await Storage.getItem(STORAGE_KEYS.environments)).toBeNull();

});

test("default plaintext credentials are separate from profiles and removed on forget", async () => {
  await Storage.clear();
  expect(new ClientRegistry().credentialStorageCapability.protection).toBe("plaintext");
  await saveEnvironment(sampleEnvA);
  const profiles = await Storage.getItem(STORAGE_KEYS.environments);
  expect(profiles?.includes(sampleEnvA.token)).toBe(false);
  expect((await loadSavedEnvironments())[0]).toEqual({ ...sampleEnvA, host: sampleEnvA.host.trim() });
  await removeEnvironment(sampleEnvA.environmentId);
  expect(await plaintextCredentialStore.get(sampleEnvA.environmentId)).toBeNull();
  expect(await loadEnvironmentProfiles()).toEqual([]);
});

test("profile and credential helpers clone, validate, and strip tokens", async () => {
  const profile = profileOfEnvironment(sampleEnvA);
  const credential = credentialOfEnvironment(sampleEnvA);
  expect(profile).toEqual({
    environmentId: "env-a",
    displayName: "Synthetic Host A",
    routes: sampleEnvA.routes,
    host: "10.0.0.1",
    port: 8081,
    useTls: false,
    sessionId: "sess-a-1",
    maxRuntimeMode: "auto",
  });
  expect("token" in profile).toBe(false);
  expect(credential).toEqual({ sessionId: "sess-a-1", token: "synth-tok-a-1" });
  expect(combineEnvironmentRecord(profile, credential)).toEqual({
    ...sampleEnvA,
    host: "10.0.0.1",
  });

  expect(parseEnvironmentCredential({ sessionId: "", token: "t" })).toBeNull();
  expect(parseEnvironmentCredential({ sessionId: "s", token: "   " })).toBeNull();
  expect(parseEnvironmentProfile({ ...profile, port: 0 })).toBeNull();
  expect(parseEnvironmentProfile({ ...profile, sessionId: " " })).toBeNull();

  const deduped = dedupeEnvironmentProfiles([
    profile,
    { ...profile, environmentId: "env-b", host: " 10.0.0.2 " },
    { ...profile, displayName: "Updated A", port: 9443, useTls: true },
  ]);
  expect(deduped).toEqual([
    { ...profile, displayName: "Updated A", port: 9443, useTls: true },
    { ...profile, environmentId: "env-b", host: "10.0.0.2" },
  ]);

  const memory = createMemoryCredentialStore([["env-a", credential]]);
  expect(memory.capability.protection).toBe("ephemeral-memory");
  expect(memory.capability.persistent).toBe(false);

  const read1 = await memory.get("env-a");
  expect(read1).toEqual(credential);
  read1!.token = "mutated";
  expect((await memory.get("env-a"))?.token).toBe("synth-tok-a-1");

  let invalidPutCaught = false;
  try {
    await memory.put("env-a", { sessionId: "s", token: " " });
  } catch {
    invalidPutCaught = true;
  }
  expect(invalidPutCaught).toBe(true);
});

test("separated storage never writes tokens to Storage and updates profile/credential independently", async () => {
  await Storage.clear();
  let putCalls = 0;
  let removeCalls = 0;
  const inner = createMemoryCredentialStore();
  const credentialStore: CredentialStore = {
    capability: inner.capability,
    get: (id) => inner.get(id),
    async put(id, cred) {
      putCalls += 1;
      await inner.put(id, cred);
    },
    async remove(id) {
      removeCalls += 1;
      await inner.remove(id);
    },
  };

  await saveEnvironmentWithCredential(sampleEnvA, credentialStore);

  const rawStorage = await Storage.getItem(STORAGE_KEYS.environments);
  expect(rawStorage !== null).toBe(true);
  expect(rawStorage!.includes("token")).toBe(false);
  expect(rawStorage!.includes("synth-tok-a-1")).toBe(false);
  expect((await loadSavedEnvironments()).length).toBe(0);
  expect(putCalls).toBe(1);

  // Even passing an object with an extra token field to saveEnvironmentProfile strips it.
  await saveEnvironmentProfile({ ...sampleEnvA, displayName: "Renamed A" } as EnvironmentProfile);
  const rawAfterProfile = await Storage.getItem(STORAGE_KEYS.environments);
  expect(rawAfterProfile!.includes("token")).toBe(false);
  expect(rawAfterProfile!.includes("synth-tok-a-1")).toBe(false);
  expect(putCalls).toBe(1);

  // updateEnvironmentProfile cannot touch credentials or sessionId.
  const updatedProfile = await updateEnvironmentProfile("env-a", {
    displayName: "Renamed A2",
    routes: [manualRoute("http://10.0.0.1:9001")],
    maxRuntimeMode: "full-access",
  });
  expect(updatedProfile.sessionId).toBe("sess-a-1");
  expect(updatedProfile.port).toBe(9001);
  expect(putCalls).toBe(1);
  expect(removeCalls).toBe(0);

  // rotateEnvironmentCredential updates sessionId + credential while keeping host/port/displayName.
  const rotated = await rotateEnvironmentCredential(
    "env-a",
    { sessionId: "sess-a-2", token: "synth-tok-a-2" },
    credentialStore,
  );
  expect(rotated).toEqual({
    environmentId: "env-a",
    displayName: "Renamed A2",
    routes: [manualRoute("http://10.0.0.1:9001")],
    host: "10.0.0.1",
    port: 9001,
    useTls: false,
    sessionId: "sess-a-2",
    token: "synth-tok-a-2",
    maxRuntimeMode: "full-access",
  });
  const rawAfterRotate = await Storage.getItem(STORAGE_KEYS.environments);
  expect(rawAfterRotate!.includes("synth-tok-a-2")).toBe(false);
  expect(putCalls).toBe(2);

  // Mismatched sessionId between profile and credential is reported as missing (fail-closed).
  await inner.put("env-a", { sessionId: "sess-stale", token: "synth-tok-stale" });
  const mismatched = await loadEnvironmentRecordsWithCredential(credentialStore);
  expect(mismatched.environments.length).toBe(0);
  expect(mismatched.profiles.length).toBe(1);
  expect(mismatched.missingCredentialIds).toEqual(["env-a"]);

  // Restore matching credential and test rollback on Storage failure for save and rotate.
  await inner.put("env-a", { sessionId: "sess-a-2", token: "synth-tok-a-2" });
  const originalSetItem = Storage.setItem.bind(Storage);
  Storage.setItem = async () => {
    throw new Error("disk full");
  };
  try {
    let saveFail = false;
    try {
      await saveEnvironmentWithCredential(
        {
          ...sampleEnvA,
          environmentId: "env-new",
          sessionId: "sess-new",
          token: "synth-tok-new",
        },
        credentialStore,
      );
    } catch (error) {
      saveFail = true;
      expect(String(error)).toContain("disk full");
    }
    expect(saveFail).toBe(true);
    expect(await inner.get("env-new")).toBeNull();

    let rotateFail = false;
    try {
      await rotateEnvironmentCredential(
        "env-a",
        { sessionId: "sess-a-3", token: "synth-tok-a-3" },
        credentialStore,
      );
    } catch (error) {
      rotateFail = true;
      expect(String(error)).toContain("disk full");
    }
    expect(rotateFail).toBe(true);
    expect(await inner.get("env-a")).toEqual({
      sessionId: "sess-a-2",
      token: "synth-tok-a-2",
    });
  } finally {
    Storage.setItem = originalSetItem;
  }

  // Removal deletes credential first: failure keeps profile intact (no orphaned secret).
  await setDraft("env-a", "t-1", "keep draft");
  await saveLastSelection({ environmentId: "env-a", projectId: "p-1", threadId: "t-1" });
  const failingRemoveStore: CredentialStore = {
    capability: inner.capability,
    get: (id) => inner.get(id),
    put: (id, cred) => inner.put(id, cred),
    async remove() {
      throw new Error("keyring locked");
    },
  };
  let removeFail = false;
  try {
    await removeEnvironmentWithCredential("env-a", failingRemoveStore);
  } catch (error) {
    removeFail = true;
    expect(String(error)).toContain("keyring locked");
  }
  expect(removeFail).toBe(true);
  expect((await loadEnvironmentProfiles()).length).toBe(1);
  expect((await loadLastSelection()).environmentId).toBe("env-a");

  const localSnooze = (environmentId: string) => ({
    environmentId, threadId: "same", snoozedAt: "2026-01-01T00:00:00Z", snoozedUntil: "2099-01-01T00:00:00Z",
  });
  const other = { [JSON.stringify(["env-b", "same"])]: localSnooze("env-b") };
  await Storage.setItem("cgear.ui.sidebar.snooze", JSON.stringify({
    shelfExpanded: true,
    entries: { ...other, [JSON.stringify(["env-a", "same"])]: localSnooze("env-a") },
  }));
  await removeEnvironmentWithCredential("env-a", credentialStore);
  expect(JSON.parse((await Storage.getItem("cgear.ui.sidebar.snooze"))!)).toEqual({
    shelfExpanded: true, entries: other,
  });
  expect(await inner.get("env-a")).toBeNull();
  expect((await loadEnvironmentProfiles()).length).toBe(0);
  expect((await loadLastSelection()).environmentId).toBeNull();
});

test("ClientRegistry with separated CredentialStore preserves failed re-pair rollback, reload, and connection recovery", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const originalConnect = RpcWebSocket.connect;
  const credentialStore = createMemoryCredentialStore();
  let failNextPut = false;
  const wrappedStore: CredentialStore = {
    capability: credentialStore.capability,
    get: (id) => credentialStore.get(id),
    async put(id, cred) {
      if (failNextPut) {
        failNextPut = false;
        throw new Error("keyring write denied");
      }
      await credentialStore.put(id, cred);
    },
    remove: (id) => credentialStore.remove(id),
  };

  const wsConnections: Array<{
    url: string;
    token: string;
    ticket: string | undefined;
    conn: FakeConnection;
  }> = [];
  const requests: Array<{ url: string; auth: string | null }> = [];

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    wsConnections.push({
      url: options.wsUrl,
      token: options.token,
      ticket: options.ticket,
      conn,
    });
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    requests.push({ url, auth: headers.get("authorization") });

    if (url === "http://10.0.0.1:8081/api/pairing/exchange") {
      return json({
        sessionId: "sess-a-1",
        accessToken: "synth-tok-a-1",
        environment: makeDescriptor("env-a", "Host A1", "10.0.0.1:8081"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url === "https://10.0.0.2:9443/api/pairing/exchange") {
      const body = JSON.parse(String(init?.body)) as { code: string };
      if (body.code === "wrong-env") {
        return json({
          sessionId: "sess-other",
          accessToken: "synth-tok-other",
          environment: makeDescriptor("env-other", "Other", "10.0.0.2:9443"),
          scopes: ["orchestration:read"],
          maxRuntimeMode: "auto",
          expiresAt: "2027-01-01T00:00:00Z",
        });
      }
      if (body.code === "bad-proto") {
        return json({
          sessionId: "sess-bad",
          accessToken: "synth-tok-bad",
          environment: makeDescriptor("env-a", "Host A Bad", "10.0.0.2:9443", PROTOCOL_VERSION + 1),
          scopes: ["orchestration:read"],
          maxRuntimeMode: "auto",
          expiresAt: "2027-01-01T00:00:00Z",
        });
      }
      return json({
        sessionId: "sess-a-2",
        accessToken: "synth-tok-a-2",
        environment: makeDescriptor("env-a", "Host A2", "10.0.0.2:9443"),
        scopes: ["orchestration:read", "orchestration:operate"],
        maxRuntimeMode: "full-access",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) {
      const isNew = url.startsWith("https://10.0.0.2:9443");
      return json(
        makeDescriptor(
          "env-a",
          isNew ? "Host A2" : "Host A1",
          isNew ? "10.0.0.2:9443" : "10.0.0.1:8081",
        ),
      );
    }
    if (url.endsWith("/api/ws-ticket")) {
      const auth = headers.get("authorization");
      return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: auth === "Bearer synth-tok-a-2" ? "ticket-2" : "ticket-1" });
    }
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const registry = new ClientRegistry({ credentialStore: wrappedStore });
    await registry.init();
    expect(registry.credentialStorageCapability.protection).toBe("ephemeral-memory");

    await registry.pairAndConnect({
      host: "10.0.0.1",
      port: 8081,
      useTls: false,
      code: "invite-1",
      deviceLabel: "Synth Desk",
    });
    await waitFor(() => wsConnections.length === 1 && registry.getStore("env-a")?.connectionState() === "connected");
    const store = registry.getStore("env-a")!;
    const firstConn = registry.getConnection("env-a")!;
    wsConnections[0]!.conn.push({
      type: "shellEvent",
      message: {
        type: "snapshot",
        seq: 7,
        projects: [makeProject("p-a", "Project A")],
        threads: [makeThread("t-a", "p-a", "Thread A")],
      },
    });
    await waitFor(() => store.projects().length === 1 && store.threads().length === 1);
    await registry.setDraft("env-a", "t-a", "kept across re-pair");
    registry.selectEnvironmentProjectThread("env-a", "p-a", "t-a");

    const rawAfterPair1 = await Storage.getItem(STORAGE_KEYS.environments);
    expect(rawAfterPair1!.includes("token")).toBe(false);
    expect(rawAfterPair1!.includes("synth-tok-a-1")).toBe(false);
    expect(await credentialStore.get("env-a")).toEqual({
      sessionId: "sess-a-1",
      token: "synth-tok-a-1",
    });

    // A16 identity mismatch & A17 protocol mismatch leave profile, credential, and live conn untouched.
    let mismatchCaught = false;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.2",
        port: 9443,
        useTls: true,
        code: "wrong-env",
        deviceLabel: "Synth Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      mismatchCaught = error instanceof EnvironmentIdentityMismatchError;
    }
    expect(mismatchCaught).toBe(true);

    let protoCaught = false;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.2",
        port: 9443,
        useTls: true,
        code: "bad-proto",
        deviceLabel: "Synth Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      protoCaught = error instanceof ProtocolVersionMismatchError;
    }
    expect(protoCaught).toBe(true);

    // Credential write failure leaves profile & live connection untouched.
    failNextPut = true;
    let putFailCaught = false;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.2",
        port: 9443,
        useTls: true,
        code: "invite-2",
        deviceLabel: "Synth Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      putFailCaught = String(error).includes("keyring write denied");
    }
    expect(putFailCaught).toBe(true);
    expect(registry.getConnection("env-a")).toBe(firstConn);
    expect((await credentialStore.get("env-a"))?.token).toBe("synth-tok-a-1");

    // Profile write failure rolls credential back to previous token & keeps live connection untouched.
    const originalSetItem = Storage.setItem.bind(Storage);
    Storage.setItem = async () => {
      throw new Error("disk full");
    };
    let diskFailCaught = false;
    try {
      await registry.pairAndConnect({
        host: "10.0.0.2",
        port: 9443,
        useTls: true,
        code: "invite-2",
        deviceLabel: "Synth Desk",
        expectedEnvironmentId: "env-a",
      });
    } catch (error) {
      diskFailCaught = String(error).includes("disk full");
    } finally {
      Storage.setItem = originalSetItem;
    }
    expect(diskFailCaught).toBe(true);
    expect(registry.getConnection("env-a")).toBe(firstConn);
    expect(firstConn.supervisor.isStopped).toBe(false);
    expect(await credentialStore.get("env-a")).toEqual({
      sessionId: "sess-a-1",
      token: "synth-tok-a-1",
    });

    // Successful re-pair updates profile & credential, preserves store/selection/draft, never leaks old token.
    await registry.pairAndConnect({
      host: "10.0.0.2",
      port: 9443,
      useTls: true,
      code: "invite-2",
      deviceLabel: "Synth Desk",
      expectedEnvironmentId: "env-a",
    });
    await waitFor(() => wsConnections.length === 2 && store.connectionState() === "connected");
    expect(registry.activeEnvironmentId()).toBe("env-a");
    expect(registry.activeProjectId()).toBe("p-a");
    expect(registry.activeThreadId()).toBe("t-a");
    expect(registry.getDraft("env-a", "t-a")).toBe("kept across re-pair");
    expect(
      requests
        .filter((r) => r.url.startsWith("https://10.0.0.2:9443"))
        .every((r) => r.auth !== "Bearer synth-tok-a-1"),
    ).toBe(true);
    const rawAfterPair2 = await Storage.getItem(STORAGE_KEYS.environments);
    expect(rawAfterPair2!.includes("token")).toBe(false);
    expect(rawAfterPair2!.includes("synth-tok-a-2")).toBe(false);
    expect(await credentialStore.get("env-a")).toEqual({
      sessionId: "sess-a-2",
      token: "synth-tok-a-2",
    });

    // A17 wakeup still pings and resubscribes with committed cursor.
    registry.notifyWakeup("network-online");
    await waitFor(
      () =>
        wsConnections[1]!.conn.frames().some((f) => f.type === "ping") &&
        wsConnections[1]!.conn
          .frames()
          .some((f) => f.type === "subscribeShell" && f.afterSeq === 7),
    );

    // Reload with a new ClientRegistry using the same credentialStore reconnects without re-pairing.
    await firstConn.supervisor.stop();
    await registry.getConnection("env-a")!.supervisor.stop();
    const reloaded = new ClientRegistry({ credentialStore: wrappedStore });
    await reloaded.init();
    await waitFor(() => reloaded.getStore("env-a")?.connectionState() === "connected");
    expect(reloaded.environments().length).toBe(1);
    expect(reloaded.missingCredentialEnvironmentIds()).toEqual([]);
    expect(wsConnections[2]!.url).toBe("wss://10.0.0.2:9443/api/ws");
    expect(wsConnections[2]!.token).toBe("synth-tok-a-2");
    expect(wsConnections[2]!.ticket).toBe("ticket-2");
    await reloaded.getConnection("env-a")!.supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});

test("clearEnvironmentCredential keeps profile, blocks reload reconnect, and guards stale pairing", async () => {
  await Storage.clear();
  const originalFetch = globalThis.fetch;
  const originalConnect = RpcWebSocket.connect;
  const credentialStore = createMemoryCredentialStore();
  const wsConnections: Array<{ url: string; token: string }> = [];
  const stalePair = deferred<Response>();

  RpcWebSocket.connect = async (options: RpcWebSocketConnectOptions) => {
    const conn = new FakeConnection();
    wsConnections.push({ url: options.wsUrl, token: options.token });
    return makeSocket(conn, options.handlers);
  };

  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "http://10.0.0.1:8081/api/pairing/exchange") {
      const body = JSON.parse(String(init?.body)) as { code: string };
      if (body.code === "stale") return stalePair.promise;
      return json({
        sessionId: "sess-a-1",
        accessToken: "synth-tok-a-1",
        environment: makeDescriptor("env-a", "Host A", "10.0.0.1:8081"),
        scopes: ["orchestration:read"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url === "http://10.0.0.2:8082/api/pairing/exchange") {
      return json({
        sessionId: "sess-b-1",
        accessToken: "synth-tok-b-1",
        environment: makeDescriptor("env-b", "Host B", "10.0.0.2:8082"),
        scopes: ["orchestration:read"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      });
    }
    if (url.endsWith("/api/environment")) {
      const isB = url.startsWith("http://10.0.0.2:8082");
      return json(
        makeDescriptor(
          isB ? "env-b" : "env-a",
          isB ? "Host B" : "Host A",
          isB ? "10.0.0.2:8082" : "10.0.0.1:8081",
        ),
      );
    }
    if (url.endsWith("/api/ws-ticket")) return json({ scopes: ["orchestration:read"], expiresAt: "2027-01-01T00:00:00Z", ticket: "synth-ticket" });
    if (url.endsWith("/api/providers") || url.endsWith("/api/peer-links")) return json([]);
    return new Response("not found", { status: 404 });
  };

  try {
    const registry = new ClientRegistry({ credentialStore });
    await registry.init();
    await registry.pairAndConnect({
      host: "10.0.0.1",
      port: 8081,
      useTls: false,
      code: "invite-a",
      deviceLabel: "Synth Desk",
    });
    await registry.pairAndConnect({
      host: "10.0.0.2",
      port: 8082,
      useTls: false,
      code: "invite-b",
      deviceLabel: "Synth Desk",
    });
    await waitFor(
      () =>
        registry.getStore("env-a")?.connectionState() === "connected" &&
        registry.getStore("env-b")?.connectionState() === "connected",
    );

    // Clearing an unknown environment does not record a phantom missing credential.
    await registry.clearEnvironmentCredential("env-unknown");
    expect(registry.missingCredentialEnvironmentIds()).toEqual([]);

    // Start a stale pairing attempt for env-a before clearing its credential.
    const stalePromise = registry.pairAndConnect({
      host: "10.0.0.1",
      port: 8081,
      useTls: false,
      code: "stale",
      deviceLabel: "Synth Desk",
      expectedEnvironmentId: "env-a",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    await registry.clearEnvironmentCredential("env-a");
    expect(await credentialStore.get("env-a")).toBeNull();
    expect(registry.getConnection("env-a")).toBeNull();
    expect(registry.missingCredentialEnvironmentIds()).toEqual(["env-a"]);
    expect((await loadEnvironmentProfiles()).map((p) => p.environmentId)).toEqual(["env-a", "env-b"]);
    // env-b stays connected and unaffected.
    expect(registry.getStore("env-b")?.connectionState()).toBe("connected");
    expect(await credentialStore.get("env-b")).toEqual({
      sessionId: "sess-b-1",
      token: "synth-tok-b-1",
    });

    stalePair.resolve(
      json({
        sessionId: "sess-stale",
        accessToken: "synth-tok-stale",
        environment: makeDescriptor("env-a", "Stale A", "10.0.0.1:8081"),
        scopes: ["orchestration:read"],
        maxRuntimeMode: "auto",
        expiresAt: "2027-01-01T00:00:00Z",
      }),
    );
    let staleRejected = false;
    try {
      await stalePromise;
    } catch (error) {
      staleRejected = String(error).includes("superseded");
    }
    expect(staleRejected).toBe(true);
    expect(await credentialStore.get("env-a")).toBeNull();

    // Reload: env-a stays in missingCredentialEnvironmentIds with no WS attempt; env-b connects.
    const wsBeforeReload = wsConnections.length;
    await registry.getConnection("env-b")!.supervisor.stop();
    const reloaded = new ClientRegistry({ credentialStore });
    await reloaded.init();
    await waitFor(() => reloaded.getStore("env-b")?.connectionState() === "connected");
    expect(reloaded.missingCredentialEnvironmentIds()).toEqual(["env-a"]);
    expect(reloaded.getConnection("env-a")).toBeNull();
    expect(reloaded.activeEnvironmentId()).toBe("env-b");
    expect(wsConnections.slice(wsBeforeReload).map((c) => c.url)).toEqual([
      "ws://10.0.0.2:8082/api/ws",
    ]);

    // forgetEnvironment removes profile even when only missing-credential profile remains.
    await reloaded.forgetEnvironment("env-a");
    expect(reloaded.missingCredentialEnvironmentIds()).toEqual([]);
    expect((await loadEnvironmentProfiles()).map((p) => p.environmentId)).toEqual(["env-b"]);
    await reloaded.getConnection("env-b")!.supervisor.stop();
  } finally {
    RpcWebSocket.connect = originalConnect;
    globalThis.fetch = originalFetch;
  }
});
