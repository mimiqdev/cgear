import { describe, expect, test } from "nsh/test";
import type { ExitResult } from "process";

import type { EnvironmentId } from "../contracts";
import type { PairAndConnectInput } from "./registry";
import type { SavedEnvironment } from "./storage";
import {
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
  for (let i = 0; i < 6; i++) {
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
    missingCredentialEnvironmentIds: () => missingIds,
    async pairAndConnect(input) {
      pairCalls.push(input);
      if (options?.onPair) return options.onPair(input);
      const saved: SavedEnvironment = {
        environmentId: input.expectedEnvironmentId ?? "env_local",
        displayName: "Local",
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
        cmd: "cgear",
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
        cmd: "cgear",
        args: ["serve", "--host", "127.0.0.1", "--port", "7319"],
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
});
