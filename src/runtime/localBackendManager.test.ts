import { manualRoute } from "./routes";
import { describe, expect, test } from "nsh/test";
import type { ExitResult } from "process";

import type { EnvironmentId } from "../contracts";
import { createCachedNshStorage } from "../ui/nshPersistence";
import { DEFAULT_LOCAL_BACKEND_CONFIG, LOCAL_BACKEND_CONFIG_KEY } from "./localBackendConfig";
import type { PairAndConnectInput } from "./registry";
import type { SavedEnvironment } from "./storage";
import {
  DEFAULT_MAX_LOG_LINE_LENGTH,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_TRUSTED_CGEAR_PATHS,
  KEEP_RUNNING_ON_QUIT_STORAGE_KEY,
  LocalBackendManager,
  redactLocalBackendLog,
  type ChildProcessLike,
  type LocalBackendDeps,
  type LocalBackendProcessRunResult,
  type LocalBackendRegistry,
} from "./localBackendManager";

class FakeChild implements ChildProcessLike {
  readonly pid: number;
  killed = 0;
  disposed = 0;
  private stdoutHandlers: Array<(text: string) => void> = [];
  private stderrHandlers: Array<(text: string) => void> = [];
  private exitHandlers: Array<(result: ExitResult) => void> = [];

  constructor(pid: number) {
    this.pid = pid;
  }

  on(event: "stdout" | "stderr", handler: (text: string) => void): ChildProcessLike;
  on(event: "exit", handler: (result: ExitResult) => void): ChildProcessLike;
  on(
    event: "stdout" | "stderr" | "exit",
    handler: ((text: string) => void) | ((result: ExitResult) => void),
  ): ChildProcessLike {
    if (event === "stdout") this.stdoutHandlers.push(handler as (text: string) => void);
    else if (event === "stderr") this.stderrHandlers.push(handler as (text: string) => void);
    else this.exitHandlers.push(handler as (result: ExitResult) => void);
    return this;
  }

  emitStdout(line: string): void {
    for (const h of this.stdoutHandlers) h(line);
  }

  emitStderr(line: string): void {
    for (const h of this.stderrHandlers) h(line);
  }

  emitExit(result: ExitResult): void {
    for (const h of [...this.exitHandlers]) h(result);
  }

  kill(): void {
    this.killed += 1;
  }

  dispose(): void {
    this.disposed += 1;
  }
}

class FakeClock {
  nowMs = 1_000_000;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.nowMs + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    this.timers.delete(handle as unknown as number);
  };

  now = (): number => this.nowMs;

  pendingDelays(): number[] {
    return [...this.timers.values()]
      .map((entry) => entry.fireAt - this.nowMs)
      .sort((a, b) => a - b);
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    for (let guard = 0; guard < 200; guard++) {
      let nextKey: number | null = null;
      let nextFire = Infinity;
      for (const [key, entry] of this.timers) {
        if (entry.fireAt <= target && entry.fireAt < nextFire) {
          nextFire = entry.fireAt;
          nextKey = key;
        }
      }
      if (nextKey === null) break;
      const entry = this.timers.get(nextKey)!;
      this.timers.delete(nextKey);
      this.nowMs = entry.fireAt;
      entry.fn();
      await flushMicrotasks();
    }
    this.nowMs = target;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
}

function createFakeStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    map,
    async getItem(key: string): Promise<string | null> {
      return map.get(key) ?? null;
    },
    async removeItem(key: string) { map.delete(key); },
    async setItem(key: string, value: string): Promise<void> {
      map.set(key, value);
    },
  };
}

function createFakeRegistry(options?: {
  environments?: SavedEnvironment[];
  missingIds?: EnvironmentId[];
  onPair?: (input: PairAndConnectInput) => Promise<SavedEnvironment>;
}) {
  const envs: SavedEnvironment[] = [...(options?.environments ?? [])];
  const missingIds: EnvironmentId[] = [...(options?.missingIds ?? [])];
  const pairCalls: PairAndConnectInput[] = [];
  let initCalls = 0;

  const registry: LocalBackendRegistry = {
    async init() {
      initCalls += 1;
    },
    environments: () => envs,
    fetchAdvertisedEndpoints: async () => ({ endpoints: [] }),
    missingCredentialEnvironmentIds: () => missingIds,
    async pairAndConnect(input) {
      pairCalls.push(input);
      if (options?.onPair) return options.onPair(input);
      const saved: SavedEnvironment = {
        environmentId: input.expectedEnvironmentId ?? "env_local",
        displayName: "Local",
        routes: [manualRoute(`http://${input.host}:${input.port}`)],
        host: input.host,
        port: input.port,
        useTls: input.useTls,
        sessionId: "sess_1",
        maxRuntimeMode: "full-access",
        token: "tok_secret",
        ...(input.serverPublicKey !== undefined
          ? { serverPublicKey: input.serverPublicKey }
          : {}),
      };
      envs.push(saved);
      return saved;
    },
  };

  return { registry, envs, pairCalls, getInitCalls: () => initCalls };
}

function okEnvResponse(environmentId = "env_local", serverPublicKey = "pub_key_123"): Response {
  return new Response(
    JSON.stringify({
      environmentId,
      name: "c-gear",
      version: "0.1.0",
      protocolVersion: 1,
      listenAddr: "127.0.0.1:7319",
      requiresPairing: true,
      serverPublicKey,
      providers: [],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function okInviteResult(
  code = "ABCD-1234-EFGH-5678",
  environmentId = "env_local",
  serverPublicKey = "pub_key_123",
): LocalBackendProcessRunResult {
  return {
    code: 0,
    signal: null,
    stdout: JSON.stringify({
      id: "pair_1",
      code,
      environmentId,
      serverPublicKey,
      expiresAt: "2030-01-01T00:00:00.000Z",
    }),
    stderr: "",
  };
}

function baseDeps(overrides: Partial<LocalBackendDeps> & { clock?: FakeClock }): LocalBackendDeps {
  const clock = overrides.clock ?? new FakeClock();
  return {
    desktopAvailable: true,
    platform: "macos",
    spawn: () => {
      throw new Error("unexpected spawn");
    },
    run: async () => {
      throw new Error("unexpected run");
    },
    fetch: (async () => {
      throw new Error("connection refused");
    }) as typeof globalThis.fetch,
    storage: createFakeStorage(),
    configStorage: createCachedNshStorage(createFakeStorage()),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    ...overrides,
  };
}

describe("redactLocalBackendLog", () => {
  test("redacts bearer tokens, authorization headers, pairing codes, and secret fields", () => {
    expect(redactLocalBackendLog("Authorization: Bearer abc.def_123")).toBe(
      "Authorization: [REDACTED]",
    );
    expect(redactLocalBackendLog("using Bearer supersecret-token-value")).toBe(
      "using Bearer [REDACTED]",
    );
    expect(redactLocalBackendLog("invite code is ABCD-1234-EF56-7890 ok")).toBe(
      "invite code is [REDACTED_CODE] ok",
    );
    expect(redactLocalBackendLog('{"code":"secret","token":"tok123","ok":true}')).toBe(
      '{"code":"[REDACTED]","token":"[REDACTED]","ok":true}',
    );
    expect(redactLocalBackendLog("/api/ws?ticket=abc123&v=1")).toBe(
      "/api/ws?ticket=[REDACTED]&v=1",
    );
  });
});

describe("LocalBackendManager", () => {
  test("is a safe unsupported no-op on non-desktop hosts", async () => {
    let spawnCalls = 0;
    let runCalls = 0;
    let fetchCalls = 0;
    const fakeReg = createFakeRegistry();
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        desktopAvailable: false,
        spawn: () => {
          spawnCalls += 1;
          return new FakeChild(1);
        },
        run: async () => {
          runCalls += 1;
          return okInviteResult();
        },
        fetch: (async () => {
          fetchCalls += 1;
          return okEnvResponse();
        }) as typeof globalThis.fetch,
      }),
    });

    expect(manager.isSupported).toBe(false);
    expect(manager.status()).toBe("unsupported");

    await manager.start();
    await manager.restart();
    await manager.stop();
    await manager.handleAppQuit();

    expect(manager.status()).toBe("unsupported");
    expect(spawnCalls).toBe(0);
    expect(runCalls).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(fakeReg.pairCalls.length).toBe(0);
  });

  test("probes and adopts an already-running local server and pairs with pinned E2E key", async () => {
    const fakeReg = createFakeRegistry();
    let spawnCalls = 0;
    const runCalls: Array<{ cmd: string; args: string[] }> = [];
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () => okEnvResponse("env_existing", "pub_existing")) as typeof globalThis.fetch,
        spawn: () => {
          spawnCalls += 1;
          return new FakeChild(100);
        },
        run: async (cmd, args) => {
          runCalls.push({ cmd, args });
          return okInviteResult("AAAA-BBBB-CCCC-DDDD", "env_existing", "pub_existing");
        },
      }),
    });

    await manager.start();

    expect(spawnCalls).toBe(0);
    expect(manager.status()).toBe("running");
    expect(manager.adopted()).toBe(true);
    expect(manager.pid()).toBeNull();
    expect(manager.environmentId()).toBe("env_existing");
    expect(runCalls).toEqual([
      {
        cmd: DEFAULT_TRUSTED_CGEAR_PATHS[0],
        args: ["invite", "--json", "--ttl-secs", "60", "--label", "c-gear Desktop"],
      },
    ]);
    expect(fakeReg.pairCalls).toEqual([
      {
        host: "127.0.0.1",
        port: 7319,
        useTls: false,
        code: "AAAA-BBBB-CCCC-DDDD",
        deviceLabel: "c-gear Desktop",
        deviceOs: "macos",
        deviceType: "desktop",
        serverPublicKey: "pub_existing",
        expectedEnvironmentId: "env_existing",
      },
    ]);
    expect(
      manager.logs().some((entry) => entry.text.includes("AAAA-BBBB-CCCC-DDDD")),
    ).toBe(false);
  });

  test("skips re-pairing when already saved with matching environmentId and pinned key", async () => {
    const fakeReg = createFakeRegistry({
      environments: [
        {
          environmentId: "env_saved",
          displayName: "Local",
          routes: [manualRoute("http://127.0.0.1:7319")],
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          sessionId: "sess_existing",
          maxRuntimeMode: "full-access",
          token: "tok_existing",
          serverPublicKey: "pub_saved",
        },
      ],
    });
    let runCalls = 0;
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () => okEnvResponse("env_saved", "pub_saved")) as typeof globalThis.fetch,
        run: async () => {
          runCalls += 1;
          return okInviteResult();
        },
      }),
    });

    await manager.start();

    expect(manager.status()).toBe("running");
    expect(manager.adopted()).toBe(true);
    expect(runCalls).toBe(0);
    expect(fakeReg.pairCalls.length).toBe(0);
  });

  test("spawns cgear serve, polls until ready, captures logs, and pairs with E2E pin", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry();
    const children: FakeChild[] = [];
    const spawnCalls: Array<{ cmd: string; args: string[]; lines: boolean | null | undefined }> = [];
    let probeCount = 0;

    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 200,
      readinessTimeoutMs: 5_000,
      deps: baseDeps({
        clock,
        spawn: (cmd, args, opts) => {
          spawnCalls.push({ cmd, args, lines: opts?.lines });
          const child = new FakeChild(4242);
          children.push(child);
          return child;
        },
        fetch: (async () => {
          probeCount += 1;
          if (probeCount < 3) {
            throw new Error("ECONNREFUSED");
          }
          return okEnvResponse("env_spawned", "pub_spawned");
        }) as typeof globalThis.fetch,
        run: async () => okInviteResult("1111-2222-3333-4444", "env_spawned", "pub_spawned"),
      }),
    });

    const startPromise = manager.start();
    await flushMicrotasks();
    expect(spawnCalls).toEqual([
      {
        cmd: DEFAULT_TRUSTED_CGEAR_PATHS[0],
        args: ["serve", "--host", "127.0.0.1", "--port", "7319", "--max-permission", "full-access", "--ready-json"],
        lines: true,
      },
    ]);
    children[0]!.emitStdout("listening with Bearer secret-token-abc");
    await clock.advanceBy(200);
    await clock.advanceBy(200);
    await startPromise;

    expect(manager.status()).toBe("running");
    expect(manager.adopted()).toBe(false);
    expect(manager.pid()).toBe(4242);
    expect(manager.environmentId()).toBe("env_spawned");
    expect(fakeReg.pairCalls.length).toBe(1);
    expect(fakeReg.pairCalls[0]?.serverPublicKey).toBe("pub_spawned");
    expect(
      manager.logs().some((entry) => entry.text.includes("Bearer [REDACTED]")),
    ).toBe(true);
    expect(
      manager.logs().some((entry) => entry.text.includes("secret-token-abc")),
    ).toBe(false);
  });

  test("fails closed without pairing when cgear invite --json omits serverPublicKey", async () => {
    const fakeReg = createFakeRegistry();
    const child = new FakeChild(777);
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () => okEnvResponse("env_local", "pub_real")) as typeof globalThis.fetch,
        spawn: () => child,
        run: async () => ({
          code: 0,
          signal: null,
          stdout: JSON.stringify({
            id: "pair_1",
            code: "DEAD-BEEF-CAFE-BABE",
            environmentId: "env_local",
          }),
          stderr: "",
        }),
      }),
    });

    await manager.start();

    expect(manager.status()).toBe("error");
    expect(manager.lastError()).toContain("serverPublicKey");
    expect(fakeReg.pairCalls.length).toBe(0);
    expect(
      manager.logs().some((entry) => entry.text.includes("DEAD-BEEF-CAFE-BABE")),
    ).toBe(false);
  });

  test("fails closed on environmentId mismatch between HTTP probe and authoritative invite", async () => {
    const fakeReg = createFakeRegistry();
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () => okEnvResponse("env_rogue", "pub_rogue")) as typeof globalThis.fetch,
        run: async () => okInviteResult("1234-5678-9ABC-DEF0", "env_real", "pub_real"),
      }),
    });

    await manager.start();

    expect(manager.status()).toBe("error");
    expect(manager.lastError()).toContain("identity mismatch");
    expect(fakeReg.pairCalls.length).toBe(0);
  });

  test("bounds log buffer size to maxLogLines", async () => {
    const child = new FakeChild(909);
    const fakeReg = createFakeRegistry({
      environments: [
        {
          environmentId: "env_log",
          displayName: "Local",
          routes: [manualRoute("http://127.0.0.1:7319")],
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          sessionId: "sess_1",
          maxRuntimeMode: "full-access",
          token: "tok",
          serverPublicKey: "pub_log",
        },
      ],
    });
    let ready = false;
    const clock = new FakeClock();
    const manager = new LocalBackendManager(fakeReg.registry, {
      maxLogLines: 5,
      readinessIntervalMs: 100,
      deps: baseDeps({
        clock,
        spawn: () => child,
        fetch: (async () => {
          if (!ready) throw new Error("down");
          return okEnvResponse("env_log", "pub_log");
        }) as typeof globalThis.fetch,
      }),
    });

    const p = manager.start();
    await flushMicrotasks();
    for (let i = 1; i <= 10; i++) {
      child.emitStdout(`line-${i}`);
    }
    ready = true;
    await clock.advanceBy(100);
    await p;

    const logs = manager.logs();
    expect(logs.length).toBe(5);
    expect(logs.map((entry) => entry.text)).toEqual([
      "line-6",
      "line-7",
      "line-8",
      "line-9",
      "line-10",
    ]);
  });

  test("restarts crashed managed child with bounded exponential backoff up to error ceiling", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry({
      environments: [
        {
          environmentId: "env_crash",
          displayName: "Local",
          routes: [manualRoute("http://127.0.0.1:7319")],
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          sessionId: "sess_1",
          maxRuntimeMode: "full-access",
          token: "tok",
          serverPublicKey: "pub_crash",
        },
      ],
    });
    const children: FakeChild[] = [];
    let isUp = false;

    const manager = new LocalBackendManager(fakeReg.registry, {
      initialBackoffMs: 500,
      maxBackoffMs: 10_000,
      maxRestartAttempts: 5,
      healthyUptimeResetMs: 30_000,
      readinessIntervalMs: 10_000,
      readinessTimeoutMs: 60_000,
      deps: baseDeps({
        clock,
        spawn: () => {
          const child = new FakeChild(1000 + children.length);
          children.push(child);
          return child;
        },
        fetch: (async () => {
          if (!isUp) throw new Error("down");
          return okEnvResponse("env_crash", "pub_crash");
        }) as typeof globalThis.fetch,
      }),
    });

    void manager.start();
    await flushMicrotasks();
    expect(children.length).toBe(1);

    const expectedDelays = [500, 1000, 2000, 4000, 8000];
    for (let i = 0; i < expectedDelays.length; i++) {
      children[i]!.emitExit({ code: 1, signal: null });
      await flushMicrotasks();
      expect(manager.status()).toBe("restarting");
      expect(manager.restartAttempt()).toBe(i + 1);
      expect(clock.pendingDelays()).toContain(expectedDelays[i]!);
      await clock.advanceBy(expectedDelays[i]!);
      expect(children.length).toBe(i + 2);
    }

    // 6th crash exceeds maxRestartAttempts (5) and transitions to error.
    children[5]!.emitExit({ code: 1, signal: null });
    await flushMicrotasks();
    expect(manager.status()).toBe("error");
    expect(manager.restartAttempt()).toBe(6);

    // Confirm no further auto-restart fires.
    await clock.advanceBy(60_000);
    expect(children.length).toBe(6);

    // Now test healthy uptime resets restartAttempt.
    isUp = true;
    await manager.restart();
    expect(manager.status()).toBe("running");
    expect(manager.restartAttempt()).toBe(0);
  });

  test("quit lifecycle respects keepRunningOnQuit and leaves adopted servers untouched", async () => {
    const storage = createFakeStorage();
    const fakeReg = createFakeRegistry({
      environments: [
        {
          environmentId: "env_q",
          displayName: "Local",
          routes: [manualRoute("http://127.0.0.1:7319")],
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          sessionId: "sess_1",
          maxRuntimeMode: "full-access",
          token: "tok",
          serverPublicKey: "pub_q",
        },
      ],
    });
    const clock = new FakeClock();
    const children: FakeChild[] = [];
    let isUp = false;

    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 100,
      deps: baseDeps({
        clock,
        storage,
        spawn: () => {
          const child = new FakeChild(2000 + children.length);
          children.push(child);
          return child;
        },
        fetch: (async () => {
          if (!isUp) throw new Error("down");
          return okEnvResponse("env_q", "pub_q");
        }) as typeof globalThis.fetch,
      }),
    });

    // Default keepRunningOnQuit = false kills managed child on quit.
    const start1 = manager.start();
    await flushMicrotasks();
    isUp = true;
    await clock.advanceBy(100);
    await start1;
    expect(manager.keepRunningOnQuit()).toBe(false);
    await manager.handleAppQuit();
    expect(children[0]!.killed).toBe(1);
    expect(children[0]!.disposed).toBe(1);
    expect(manager.status()).toBe("stopped");

    // keepRunningOnQuit = true persists in Storage and detaches without killing.
    await manager.setKeepRunningOnQuit(true);
    expect(storage.map.get(KEEP_RUNNING_ON_QUIT_STORAGE_KEY)).toBe("true");
    isUp = false;
    const start2 = manager.start();
    await flushMicrotasks();
    isUp = true;
    await clock.advanceBy(100);
    await start2;
    await manager.handleAppQuit();
    expect(children[1]!.killed).toBe(0);
    expect(manager.status()).toBe("stopped");

    // Adopted server is never killed even with keepRunningOnQuit = false.
    await manager.setKeepRunningOnQuit(false);
    await manager.start();
    expect(manager.adopted()).toBe(true);
    await manager.handleAppQuit();
    expect(children[1]!.killed).toBe(0);
  });

  test("rejects adoption probe missing serverPublicKey and fails closed", async () => {
    const fakeReg = createFakeRegistry();
    let spawnCalls = 0;
    let runCalls = 0;
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () =>
          new Response(
            JSON.stringify({
              environmentId: "env_unpinned",
              name: "c-gear",
              version: "0.1.0",
              protocolVersion: 1,
              listenAddr: "127.0.0.1:7319",
              requiresPairing: true,
              providers: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as typeof globalThis.fetch,
        spawn: () => {
          spawnCalls += 1;
          return new FakeChild(1);
        },
        run: async () => {
          runCalls += 1;
          return okInviteResult();
        },
      }),
    });

    await manager.start();

    expect(manager.status()).toBe("error");
    expect(manager.adopted()).toBe(false);
    expect(manager.lastError()).toContain("serverPublicKey");
    expect(spawnCalls).toBe(0);
    expect(runCalls).toBe(0);
    expect(fakeReg.pairCalls.length).toBe(0);
  });

  test("rejects spawn readiness probe missing serverPublicKey and stops child without retry", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry();
    const children: FakeChild[] = [];
    let probeCount = 0;
    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 100,
      deps: baseDeps({
        clock,
        spawn: () => {
          const child = new FakeChild(3000 + children.length);
          const origKill = child.kill.bind(child);
          child.kill = () => {
            origKill();
            child.emitExit({ code: null, signal: "SIGTERM" });
          };
          children.push(child);
          return child;
        },
        fetch: (async () => {
          probeCount += 1;
          if (probeCount === 1) throw new Error("ECONNREFUSED");
          return new Response(
            JSON.stringify({
              environmentId: "env_missing_key",
              protocolVersion: 1,
              requiresPairing: true,
              serverPublicKey: "   ",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof globalThis.fetch,
      }),
    });

    await manager.start();

    expect(manager.status()).toBe("error");
    expect(manager.lastError()).toContain("serverPublicKey");
    expect(children.length).toBe(1);
    expect(children[0]!.killed).toBe(1);
    expect(clock.pendingDelays()).toEqual([]);
  });

  test("does not reuse unpinned saved loopback profile and triggers pinned re-pair", async () => {
    const fakeReg = createFakeRegistry({
      environments: [
        {
          environmentId: "env_unpinned_saved",
          displayName: "Local",
          routes: [manualRoute("http://127.0.0.1:7319")],
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          sessionId: "sess_old",
          maxRuntimeMode: "full-access",
          token: "tok_old",
        },
      ],
    });
    let runCalls = 0;
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () =>
          okEnvResponse("env_unpinned_saved", "pub_pinned_new")) as typeof globalThis.fetch,
        run: async () => {
          runCalls += 1;
          return okInviteResult("BBBB-CCCC-DDDD-EEEE", "env_unpinned_saved", "pub_pinned_new");
        },
      }),
    });

    await manager.start();

    expect(manager.status()).toBe("running");
    expect(runCalls).toBe(1);
    expect(fakeReg.pairCalls.length).toBe(1);
    expect(fakeReg.pairCalls[0]?.serverPublicKey).toBe("pub_pinned_new");
    expect(fakeReg.pairCalls[0]?.expectedEnvironmentId).toBe("env_unpinned_saved");
  });

  test("readiness timeout schedules a single retry even when kill synchronously emits exit", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry();
    const children: FakeChild[] = [];
    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 100,
      readinessTimeoutMs: 250,
      initialBackoffMs: 500,
      maxRestartAttempts: 3,
      deps: baseDeps({
        clock,
        spawn: () => {
          const child = new FakeChild(4000 + children.length);
          const origKill = child.kill.bind(child);
          child.kill = () => {
            origKill();
            child.emitExit({ code: null, signal: "SIGTERM" });
          };
          children.push(child);
          return child;
        },
        fetch: (async () => {
          throw new Error("ECONNREFUSED");
        }) as typeof globalThis.fetch,
      }),
    });

    const p = manager.start();
    await flushMicrotasks();
    await clock.advanceBy(250);
    await p;

    expect(children.length).toBe(1);
    expect(children[0]!.killed).toBe(1);
    expect(manager.status()).toBe("restarting");
    expect(manager.restartAttempt()).toBe(1);
    expect(clock.pendingDelays()).toEqual([500]);

    await clock.advanceBy(500);
    expect(children.length).toBe(2);
    expect(manager.pid()).toBe(children[1]!.pid);
  });

  test("pairing failure schedules a single retry even when kill synchronously emits exit", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry({
      onPair: async () => {
        throw new Error("temporary network hiccup");
      },
    });
    const children: FakeChild[] = [];
    let probeCount = 0;
    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 100,
      initialBackoffMs: 500,
      maxRestartAttempts: 3,
      deps: baseDeps({
        clock,
        spawn: () => {
          const child = new FakeChild(4100 + children.length);
          const origKill = child.kill.bind(child);
          child.kill = () => {
            origKill();
            child.emitExit({ code: null, signal: "SIGTERM" });
          };
          children.push(child);
          return child;
        },
        fetch: (async () => {
          probeCount += 1;
          if (probeCount === 1) throw new Error("ECONNREFUSED");
          return okEnvResponse("env_pair_fail", "pub_pf");
        }) as typeof globalThis.fetch,
        run: async () => okInviteResult("1111-2222-3333-4444", "env_pair_fail", "pub_pf"),
      }),
    });

    await manager.start();

    expect(children.length).toBe(1);
    expect(children[0]!.killed).toBe(1);
    expect(manager.status()).toBe("restarting");
    expect(manager.restartAttempt()).toBe(1);
    expect(clock.pendingDelays()).toEqual([500]);
  });

  test("stop during delayed preference load or in-flight invite cancels cleanly", async () => {
    let resolveStorage!: (value: string | null) => void;
    let spawnCalls = 0;
    const delayedStorage = {
      getItem: () =>
        new Promise<string | null>((resolve) => {
          resolveStorage = resolve;
        }),
      setItem: async () => {},
    };
    const fakeReg1 = createFakeRegistry();
    const manager1 = new LocalBackendManager(fakeReg1.registry, {
      deps: baseDeps({
        storage: delayedStorage,
        spawn: () => {
          spawnCalls += 1;
          return new FakeChild(5001);
        },
      }),
    });

    const startPromise = manager1.start();
    await flushMicrotasks();
    await manager1.stop();
    resolveStorage("false");
    await startPromise;

    expect(manager1.status()).toBe("stopped");
    expect(spawnCalls).toBe(0);

    // Cancel during in-flight invite bootstrap.
    let resolveInvite: ((result: LocalBackendProcessRunResult) => void) | null = null;
    let markInviteStarted!: () => void;
    const inviteStarted = new Promise<void>((resolve) => {
      markInviteStarted = resolve;
    });
    const fakeReg2 = createFakeRegistry();
    const manager2 = new LocalBackendManager(fakeReg2.registry, {
      deps: baseDeps({
        fetch: (async () => okEnvResponse("env_cancel", "pub_cancel")) as typeof globalThis.fetch,
        run: () =>
          new Promise<LocalBackendProcessRunResult>((resolve) => {
            resolveInvite = resolve;
            markInviteStarted();
          }),
      }),
    });

    const start2 = manager2.start();
    await inviteStarted;
    await manager2.stop();
    resolveInvite!(okInviteResult("CCCC-DDDD-EEEE-FFFF", "env_cancel", "pub_cancel"));
    await start2;

    expect(manager2.status()).toBe("stopped");
    expect(manager2.environmentId()).toBeNull();
    expect(fakeReg2.pairCalls.length).toBe(0);
  });

  test("setKeepRunningOnQuit reverts signal and surfaces error when storage rejects", async () => {
    const failingStorage = {
      getItem: async () => null,
      setItem: async () => {
        throw new Error("disk full");
      },
    };
    const fakeReg = createFakeRegistry();
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({ storage: failingStorage }),
    });

    expect(manager.keepRunningOnQuit()).toBe(false);
    let caught: unknown = null;
    try {
      await manager.setKeepRunningOnQuit(true);
    } catch (error) {
      caught = error;
    }

    expect(caught instanceof Error).toBe(true);
    expect(manager.keepRunningOnQuit()).toBe(false);
    expect(manager.lastError()).toContain("disk full");
    expect(manager.logs().some((entry) => entry.text.includes("disk full"))).toBe(true);
  });

  test("resolves first available trusted absolute binary path and pins it for serve and invite", async () => {
    const fakeReg = createFakeRegistry();
    const spawnPaths: string[] = [];
    const runPaths: string[] = [];
    const child = new FakeChild(6060);

    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        spawn: (cmd) => {
          spawnPaths.push(cmd);
          if (cmd === "asset:/bin/cgear" || cmd === "/opt/homebrew/bin/cgear") {
            const err = new Error(`spawn ${cmd} ENOENT`) as Error & {
              code: string;
            };
            err.code = "ENOENT";
            throw err;
          }
          return child;
        },
        fetch: (() => {
          let probeCount = 0;
          return async () => {
            probeCount += 1;
            if (probeCount === 1) throw new Error("ECONNREFUSED");
            return okEnvResponse("env_pinned_bin", "pub_bin");
          };
        })() as typeof globalThis.fetch,
        run: async (cmd) => {
          runPaths.push(cmd);
          return okInviteResult("9999-8888-7777-6666", "env_pinned_bin", "pub_bin");
        },
      }),
    });

    await manager.start();

    expect(spawnPaths).toEqual([
      "asset:/bin/cgear",
      "/opt/homebrew/bin/cgear",
      "/usr/local/bin/cgear",
    ]);
    expect(runPaths).toEqual(["/usr/local/bin/cgear"]);
    expect(manager.status()).toBe("running");

    // Non-absolute / non-asset binary paths are rejected.
    expect(
      () => new LocalBackendManager(fakeReg.registry, { binaryPath: "cgear", deps: baseDeps({}) }),
    ).toThrow("absolute path");
    expect(
      () =>
        new LocalBackendManager(fakeReg.registry, {
          binaryPath: "asset:/../bin/cgear",
          deps: baseDeps({}),
        }),
    ).toThrow("asset:/");
    expect(
      () =>
        new LocalBackendManager(fakeReg.registry, {
          binaryPath: "asset:/",
          deps: baseDeps({}),
        }),
    ).toThrow("asset:/");
  });

  test("truncates overly long log lines to DEFAULT_MAX_LOG_LINE_LENGTH", async () => {
    const fakeReg = createFakeRegistry({
      environments: [
        {
          environmentId: "env_long",
          displayName: "Local",
          routes: [manualRoute("http://127.0.0.1:7319")],
          host: "127.0.0.1",
          port: 7319,
          useTls: false,
          sessionId: "sess_1",
          maxRuntimeMode: "full-access",
          token: "tok",
          serverPublicKey: "pub_long",
        },
      ],
    });
    const child = new FakeChild(7070);
    const clock = new FakeClock();
    let ready = false;
    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 100,
      deps: baseDeps({
        clock,
        spawn: () => child,
        fetch: (async () => {
          if (!ready) throw new Error("down");
          return okEnvResponse("env_long", "pub_long");
        }) as typeof globalThis.fetch,
      }),
    });

    const p = manager.start();
    await flushMicrotasks();
    child.emitStdout("x".repeat(DEFAULT_MAX_LOG_LINE_LENGTH + 500));
    ready = true;
    await clock.advanceBy(100);
    await p;

    const longEntry = manager.logs().find((entry) => entry.stream === "stdout");
    expect(longEntry).toBeDefined();
    expect(longEntry!.text.length).toBe(DEFAULT_MAX_LOG_LINE_LENGTH);
  });

  test("stale pairing failure after retry does not terminate replacement child", async () => {
    const clock = new FakeClock();
    const children: FakeChild[] = [];
    let rejectFirstPair: ((err: Error) => void) | null = null;
    let markFirstPairStarted!: () => void;
    const firstPairStarted = new Promise<void>((resolve) => {
      markFirstPairStarted = resolve;
    });
    let pairAttempt = 0;

    const fakeReg = createFakeRegistry();
    const originalPair = fakeReg.registry.pairAndConnect.bind(fakeReg.registry);
    fakeReg.registry.pairAndConnect = async (input) => {
      pairAttempt += 1;
      if (pairAttempt === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirstPair = reject;
          markFirstPairStarted();
        });
      }
      return originalPair(input);
    };

    let probeCalls = 0;
    const manager = new LocalBackendManager(fakeReg.registry, {
      initialBackoffMs: 200,
      maxBackoffMs: 1_000,
      readinessIntervalMs: 50,
      deps: baseDeps({
        clock,
        spawn: () => {
          const child = new FakeChild(8000 + children.length);
          children.push(child);
          return child;
        },
        fetch: (async () => {
          probeCalls += 1;
          // Initial adoption probes fail so both attempts spawn a child.
          if (probeCalls === 1 || probeCalls === 3) {
            throw new Error("ECONNREFUSED");
          }
          return okEnvResponse("env_retry_iso", "pub_retry_iso");
        }) as typeof globalThis.fetch,
        run: async () =>
          okInviteResult("1111-2222-3333-4444", "env_retry_iso", "pub_retry_iso"),
      }),
    });

    const firstStart = manager.start();
    await firstPairStarted;
    expect(children.length).toBe(1);

    // First child crashes while its pairing promise is still pending; retry spawns replacement.
    children[0]!.emitExit({ code: 1 });
    await clock.advanceBy(200);
    await flushMicrotasks();

    expect(children.length).toBe(2);
    expect(manager.status()).toBe("running");
    expect(manager.pid()).toBe(8001);

    // Now the stale pairing attempt from child #1 rejects — must NOT kill child #2.
    rejectFirstPair!(new Error("stale pairing network timeout"));
    await firstStart;
    await flushMicrotasks();

    expect(children[1]!.killed).toBe(0);
    expect(manager.status()).toBe("running");
    expect(manager.pid()).toBe(8001);
  });

  test("cancelling during invite ENOENT fallback stops trying subsequent binaries", async () => {
    const fakeReg = createFakeRegistry();
    const triedPaths: string[] = [];
    let rejectFirstRun: ((err: Error) => void) | null = null;
    let markFirstRunStarted!: () => void;
    const firstRunStarted = new Promise<void>((resolve) => {
      markFirstRunStarted = resolve;
    });

    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        fetch: (async () =>
          okEnvResponse("env_invite_cancel", "pub_invite_cancel")) as typeof globalThis.fetch,
        run: (cmd) => {
          triedPaths.push(cmd);
          return new Promise((_resolve, reject) => {
            rejectFirstRun = reject;
            markFirstRunStarted();
          });
        },
      }),
    });

    const startPromise = manager.start();
    await firstRunStarted;
    expect(triedPaths).toEqual([DEFAULT_TRUSTED_CGEAR_PATHS[0]]);

    await manager.stop();
    const enoent = new Error("spawn ENOENT") as Error & { code: string };
    enoent.code = "ENOENT";
    rejectFirstRun!(enoent);
    await startPromise;

    expect(triedPaths).toEqual([DEFAULT_TRUSTED_CGEAR_PATHS[0]]);
    expect(manager.status()).toBe("stopped");
  });

  test("DEFAULT_PROBE_TIMEOUT_MS is 10000 and waitForReadiness caps probe timeout to remaining deadline", async () => {
    expect(DEFAULT_PROBE_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_TRUSTED_CGEAR_PATHS).toEqual([
      "asset:/bin/cgear",
      "/opt/homebrew/bin/cgear",
      "/usr/local/bin/cgear",
      "/usr/bin/cgear",
    ]);

    const clock = new FakeClock();
    const fakeReg = createFakeRegistry();
    const child = new FakeChild(9100);
    const origKill = child.kill.bind(child);
    child.kill = () => {
      origKill();
      child.emitExit({ code: null, signal: "SIGTERM" });
    };
    const observedProbeDelays: number[][] = [];
    let fetchAttempt = 0;

    const manager = new LocalBackendManager(fakeReg.registry, {
      probeTimeoutMs: 10_000,
      readinessTimeoutMs: 2_500,
      readinessIntervalMs: 100,
      maxRestartAttempts: 1,
      deps: baseDeps({
        clock,
        spawn: () => child,
        fetch: (async (_url, init) => {
          fetchAttempt += 1;
          if (fetchAttempt === 1) {
            // Initial adoption probe fails immediately.
            throw new Error("ECONNREFUSED");
          }
          // Inside waitForReadiness, record active timeout timers before aborting.
          observedProbeDelays.push(clock.pendingDelays());
          await new Promise<never>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          });
          throw new Error("unreachable");
        }) as typeof globalThis.fetch,
      }),
    });

    const p = manager.start();
    await flushMicrotasks();
    // The probe timeout inside waitForReadiness must be capped at 2_500ms, not 10_000ms.
    expect(observedProbeDelays[0]).toEqual([2_500]);
    await clock.advanceBy(2_500);
    await p;

    expect(child.killed).toBe(1);
    expect(manager.status()).toBe("restarting");
  });

  test("probes /healthz first and falls back to /api/environment only on 404", async () => {
    const requestedUrls1: string[] = [];
    const fakeReg1 = createFakeRegistry();
    const manager1 = new LocalBackendManager(fakeReg1.registry, {
      deps: baseDeps({
        fetch: (async (input) => {
          requestedUrls1.push(String(input));
          return new Response(
            JSON.stringify({
              ok: true,
              environmentId: "env_healthz",
              name: "c-gear",
              version: "0.1.0",
              protocolVersion: 1,
              serverPublicKey: "pub_healthz",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof globalThis.fetch,
        run: async () => okInviteResult("AAAA-BBBB-CCCC-DDDD", "env_healthz", "pub_healthz"),
      }),
    });

    await manager1.start();
    expect(requestedUrls1).toEqual(["http://127.0.0.1:7319/healthz"]);
    expect(manager1.status()).toBe("running");
    expect(manager1.environmentId()).toBe("env_healthz");

    // 404 on /healthz falls back to /api/environment.
    const requestedUrls2: string[] = [];
    const fakeReg2 = createFakeRegistry();
    const manager2 = new LocalBackendManager(fakeReg2.registry, {
      deps: baseDeps({
        fetch: (async (input) => {
          const url = String(input);
          requestedUrls2.push(url);
          if (url.endsWith("/healthz")) {
            return new Response("Not Found", { status: 404 });
          }
          return okEnvResponse("env_fallback", "pub_fallback");
        }) as typeof globalThis.fetch,
        run: async () => okInviteResult("EEEE-FFFF-1111-2222", "env_fallback", "pub_fallback"),
      }),
    });

    await manager2.start();
    expect(requestedUrls2).toEqual([
      "http://127.0.0.1:7319/healthz",
      "http://127.0.0.1:7319/api/environment",
    ]);
    expect(manager2.status()).toBe("running");
    expect(manager2.environmentId()).toBe("env_fallback");

    // 500 on /healthz does NOT fall back to /api/environment.
    const requestedUrls3: string[] = [];
    const fakeReg3 = createFakeRegistry();
    const child3 = new FakeChild(9200);
    const origKill3 = child3.kill.bind(child3);
    child3.kill = () => {
      origKill3();
      child3.emitExit({ code: null, signal: "SIGTERM" });
    };
    const manager3 = new LocalBackendManager(fakeReg3.registry, {
      deps: baseDeps({
        spawn: () => child3,
        fetch: (async (input) => {
          requestedUrls3.push(String(input));
          return new Response("err", { status: 500 });
        }) as typeof globalThis.fetch,
      }),
    });
    void manager3.start();
    await flushMicrotasks();
    expect(requestedUrls3.every((u) => u.endsWith("/healthz"))).toBe(true);
    await manager3.stop();
  });

  test("resolves readiness immediately from --ready-json stdout line without waiting for poll interval", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry();
    const child = new FakeChild(9300);
    let fetchCount = 0;

    const manager = new LocalBackendManager(fakeReg.registry, {
      readinessIntervalMs: 10_000,
      readinessTimeoutMs: 30_000,
      deps: baseDeps({
        clock,
        spawn: () => child,
        fetch: (async () => {
          fetchCount += 1;
          throw new Error("ECONNREFUSED");
        }) as typeof globalThis.fetch,
        run: async () => okInviteResult("1234-ABCD-5678-EF90", "env_ready_json", "pub_ready_json"),
      }),
    });

    const startPromise = manager.start();
    await flushMicrotasks();
    expect(manager.status()).toBe("starting");
    expect(fetchCount).toBe(2); // 1 adoption probe + 1 initial readiness probe

    // Emit structured ready event while sleeping on the 10s poll timer — no clock advance!
    child.emitStdout(
      JSON.stringify({
        type: "ready",
        host: "127.0.0.1",
        port: 7319,
        environmentId: "env_ready_json",
        serverPublicKey: "pub_ready_json",
        version: "0.1.0",
      }),
    );
    await startPromise;

    expect(manager.status()).toBe("running");
    expect(manager.environmentId()).toBe("env_ready_json");
    expect(fetchCount).toBe(2);
    expect(fakeReg.pairCalls.length).toBe(1);
    expect(fakeReg.pairCalls[0]?.serverPublicKey).toBe("pub_ready_json");
    expect(fakeReg.pairCalls[0]?.expectedEnvironmentId).toBe("env_ready_json");
  });

  test("aborts stalled response.json() body at probe timeout instead of hanging in starting", async () => {
    const clock = new FakeClock();
    const fakeReg = createFakeRegistry();
    const child = new FakeChild(9150);
    const origKill = child.kill.bind(child);
    child.kill = () => {
      origKill();
      child.emitExit({ code: null, signal: "SIGTERM" });
    };
    const signals: AbortSignal[] = [];
    let calls = 0;

    const manager = new LocalBackendManager(fakeReg.registry, {
      probeTimeoutMs: 1_000,
      readinessTimeoutMs: 1_000,
      readinessIntervalMs: 100,
      maxRestartAttempts: 1,
      deps: baseDeps({
        clock,
        spawn: () => child,
        fetch: (async (_url, init) => {
          calls += 1;
          if (calls === 1) throw new Error("ECONNREFUSED");
          if (init?.signal) signals.push(init.signal);
          // Return headers immediately, then stall body parsing forever.
          return {
            ok: true,
            status: 200,
            body: null,
            json: () => new Promise<unknown>(() => {}),
          } as unknown as Response;
        }) as typeof globalThis.fetch,
      }),
    });

    const startPromise = manager.start();
    await flushMicrotasks();
    expect(manager.status()).toBe("starting");
    expect(signals.length).toBe(1);
    expect(signals[0]!.aborted).toBe(false);

    await clock.advanceBy(1_000);
    await startPromise;

    expect(signals[0]!.aborted).toBe(true);
    expect(child.killed).toBe(1);
    expect(manager.status()).toBe("restarting");
  });

  test("fails closed on invalid --ready-json events missing/mismatched fields", async () => {
    const invalidPayloads = [
      { type: "ready", host: "127.0.0.1", port: 7319, environmentId: "env_bad", version: "0.1.0" },
      { type: "ready", host: "127.0.0.1", port: 7319, serverPublicKey: "pub_bad", version: "0.1.0" },
      {
        type: "ready",
        host: "127.0.0.1",
        environmentId: "env_bad",
        serverPublicKey: "pub_bad",
        version: "0.1.0",
      },
      {
        type: "ready",
        host: "127.0.0.1",
        port: 9999,
        environmentId: "env_bad",
        serverPublicKey: "pub_bad",
        version: "0.1.0",
      },
      {
        type: "ready",
        port: 7319,
        environmentId: "env_bad",
        serverPublicKey: "pub_bad",
        version: "0.1.0",
      },
      {
        type: "ready",
        host: "0.0.0.0",
        port: 7319,
        environmentId: "env_bad",
        serverPublicKey: "pub_bad",
        version: "0.1.0",
      },
    ];
    const expectedSubstrings = [
      "serverPublicKey",
      "environmentId",
      "missing required port",
      "port mismatch",
      "missing required host",
      "host mismatch",
    ];

    for (let i = 0; i < invalidPayloads.length; i++) {
      const clock = new FakeClock();
      const fakeReg = createFakeRegistry();
      const child = new FakeChild(9400 + i);
      const origKill = child.kill.bind(child);
      child.kill = () => {
        origKill();
        child.emitExit({ code: null, signal: "SIGTERM" });
      };
      const manager = new LocalBackendManager(fakeReg.registry, {
        readinessIntervalMs: 10_000,
        deps: baseDeps({
          clock,
          spawn: () => child,
          fetch: (async () => {
            throw new Error("ECONNREFUSED");
          }) as typeof globalThis.fetch,
        }),
      });

      const p = manager.start();
      await flushMicrotasks();
      child.emitStdout(JSON.stringify(invalidPayloads[i]));
      await p;

      expect(manager.status()).toBe("error");
      expect(manager.lastError()).toContain(expectedSubstrings[i]!);
      expect(child.killed).toBe(1);
      expect(fakeReg.pairCalls.length).toBe(0);
    }
  });

  test("falls back from asset:/bin/cgear on ERR_ACCESS_DENIED and pins resolved path", async () => {
    const fakeReg = createFakeRegistry();
    const spawnPaths: string[] = [];
    const runPaths: string[] = [];
    const child = new FakeChild(9500);

    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        spawn: (cmd) => {
          spawnPaths.push(cmd);
          if (cmd === "asset:/bin/cgear") {
            const err = new Error("process execution denied: ERR_ACCESS_DENIED") as Error & {
              code: string;
            };
            err.code = "ERR_ACCESS_DENIED";
            throw err;
          }
          return child;
        },
        fetch: (() => {
          let calls = 0;
          return async () => {
            calls += 1;
            if (calls === 1) throw new Error("ECONNREFUSED");
            return new Response(
              JSON.stringify({
                ok: true,
                environmentId: "env_denied_fb",
                name: "c-gear",
                version: "0.1.0",
                protocolVersion: 1,
                serverPublicKey: "pub_denied_fb",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
        })() as typeof globalThis.fetch,
        run: async (cmd) => {
          runPaths.push(cmd);
          return okInviteResult("ABCD-EFGH-1234-5678", "env_denied_fb", "pub_denied_fb");
        },
      }),
    });

    await manager.start();

    expect(spawnPaths).toEqual(["asset:/bin/cgear", "/opt/homebrew/bin/cgear"]);
    expect(runPaths).toEqual(["/opt/homebrew/bin/cgear"]);
    expect(manager.status()).toBe("running");
  });
});

describe("managed server launch settings", () => {
  test("a storage read error blocks launch until Start can restore the saved permission ceiling", async () => {
    const saved = { ...DEFAULT_LOCAL_BACKEND_CONFIG, maxPermission: "approval-required" };
    const disk = createFakeStorage({ [LOCAL_BACKEND_CONFIG_KEY]: JSON.stringify(saved) });
    let reads = 0;
    let probes = 0;
    const launches: string[][] = [];
    const manager = new LocalBackendManager(createFakeRegistry().registry, {
      deps: baseDeps({
        configStorage: createCachedNshStorage({
          ...disk,
          async getItem(key) {
            if (++reads === 1) throw new Error("storage unavailable");
            return disk.getItem(key);
          },
        }),
        fetch: async () => {
          if (++probes === 1) throw new Error("down");
          return okEnvResponse();
        },
        spawn: (_, args) => {
          launches.push(args);
          return new FakeChild(7123);
        },
        run: async () => okInviteResult(),
      }),
    });

    await manager.start();
    expect(manager.status()).toBe("error");
    expect(manager.lastError()).toContain("Could not read local server settings");
    expect(manager.lastError()).toContain("storage unavailable");
    expect(probes).toBe(0);
    expect(launches).toHaveLength(0);

    await manager.start();
    expect(reads).toBe(2);
    expect(manager.status()).toBe("running");
    expect(manager.lastError()).toBeNull();
    expect(launches).toEqual([[
      "serve", "--host", "127.0.0.1", "--port", "7319", "--max-permission",
      "approval-required", "--ready-json",
    ]]);
  });

  test("save while stopped persists to a fresh cache and restores a custom IPv6 endpoint before probing", async () => {
    const disk = createFakeStorage();
    const fakeReg = createFakeRegistry();
    const first = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({ configStorage: createCachedNshStorage(disk) }),
    });
    const config = {
      ...DEFAULT_LOCAL_BACKEND_CONFIG,
      bindMode: "custom", customIp: "fd00::2", port: 1024, maxPermission: "approval-required",
    } as const;
    await first.saveLaunchConfig(config);
    expect(first.status()).toBe("stopped");
    expect(first.port).toBe(1024);

    const urls: string[] = [];
    const second = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        configStorage: createCachedNshStorage(disk),
        fetch: async url => { urls.push(String(url)); return okEnvResponse(); },
        run: async () => okInviteResult(),
      }),
    });
    await second.start();
    expect(second.launchConfig()).toEqual(config);
    expect(urls).toEqual(["http://[fd00::2]:1024/healthz"]);
    expect(fakeReg.pairCalls[0]?.host).toBe("fd00::2");
    expect(second.adopted()).toBe(true);
    await second.saveLaunchConfig(DEFAULT_LOCAL_BACKEND_CONFIG);
    expect(second.host).toBe("fd00::2");
    expect(second.port).toBe(1024);
    expect(urls.length).toBe(1);
    await second.stop();
    expect(second.port).toBe(7319);
  });

  test("Save & Restart replaces the child, checks the bind address and pairs on the new loopback port", async () => {
    const fakeReg = createFakeRegistry();
    const children: FakeChild[] = [];
    const launches: string[][] = [];
    const urls: string[] = [];
    const manager = new LocalBackendManager(fakeReg.registry, {
      deps: baseDeps({
        spawn: (_, args) => {
          launches.push(args);
          const child = new FakeChild(7000 + children.length);
          child.kill = () => {
            child.killed++;
            child.emitExit({ code: null, signal: "SIGTERM" });
          };
          children.push(child);
          const host = args[args.indexOf("--host") + 1];
          const port = Number(args[args.indexOf("--port") + 1]);
          void Promise.resolve().then(() => child.emitStdout(JSON.stringify({
            type: "ready", host, port, environmentId: "env_local", serverPublicKey: "pub_key_123",
          })));
          return child;
        },
        fetch: async url => { urls.push(String(url)); throw new Error("down"); },
        run: async () => okInviteResult(),
      }),
    });
    await manager.start();
    await manager.saveLaunchConfig({
      ...manager.launchConfig(), bindMode: "all", port: 8008, allowProviderPathRefresh: true,
    });
    expect(children[0]!.killed).toBe(1);
    expect(launches[1]).toEqual([
      "serve", "--host", "0.0.0.0", "--port", "8008", "--max-permission",
      "full-access", "--allow-provider-path-refresh", "--ready-json",
    ]);
    expect(manager.status()).toBe("running");
    expect(manager.pid()).toBe(7001);
    expect(manager.snapshot().host).toBe("0.0.0.0");
    expect(urls[urls.length - 1]).toBe("http://127.0.0.1:8008/healthz");
    expect(fakeReg.pairCalls[1]?.host).toBe("127.0.0.1");
    expect(fakeReg.pairCalls[1]?.port).toBe(8008);
  });

  test("bad storage restores safe defaults and a failed write leaves the working child alone", async () => {
    const disk = createFakeStorage({ [LOCAL_BACKEND_CONFIG_KEY]: '{"bindMode":"all","port":1}' });
    const child = new FakeChild(9933);
    let probes = 0;
    const manager = new LocalBackendManager(createFakeRegistry().registry, {
      deps: baseDeps({
        configStorage: createCachedNshStorage({
          ...disk, setItem: async () => { throw new Error("disk full"); },
        }),
        spawn: () => child,
        fetch: async () => {
          if (++probes === 1) throw new Error("down");
          return okEnvResponse();
        },
        run: async () => okInviteResult(),
      }),
    });
    await manager.start();
    expect(manager.host).toBe("127.0.0.1");
    await expect(manager.saveLaunchConfig({ ...manager.launchConfig(), bindMode: "all" }))
      .rejects.toThrow("Could not save");
    expect(manager.launchConfig()).toEqual(DEFAULT_LOCAL_BACKEND_CONFIG);
    expect(manager.status()).toBe("running");
    expect(child.killed).toBe(0);
  });
});
