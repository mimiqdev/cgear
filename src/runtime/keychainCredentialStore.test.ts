import { manualRoute } from "./routes";
import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import type { ChildProcess, CommandOutput, ExitResult, RunOptions, SpawnOptions } from "process";

import { base64UrlEncode } from "./e2eCrypto";
import {
  createDefaultCredentialStore,
  createMacosKeychainCredentialStore,
  isMacosKeychainAvailable,
  MACOS_KEYCHAIN_SERVICE,
  migratePlaintextCredentialsToKeychain,
} from "./keychainCredentialStore";
import { ClientRegistry } from "./registry";
import {
  createMemoryCredentialStore,
  CredentialStoreUnavailableError,
  detectNshCredentialStorageCapability,
  loadEnvironmentProfiles,
  loadEnvironmentRecordsWithCredential,
  plaintextCredentialStore,
  saveEnvironmentProfile,
  type CredentialStore,
  type EnvironmentCredential,
  type EnvironmentProfile,
} from "./storage";

interface FakeChildRecord {
  command: string;
  args: string[];
  options: SpawnOptions | null | undefined;
  writes: string[];
  ended: boolean;
  killed: boolean;
  disposed: boolean;
}

function makeFakeSpawn(
  exitResult: ExitResult,
  options?: {
    onWrite?: (text: string) => void;
    stderrText?: string;
    records?: FakeChildRecord[];
  },
) {
  const records = options?.records ?? [];
  const spawn = (
    command: string,
    args?: string[] | null,
    spawnOptions?: SpawnOptions | null,
  ): ChildProcess => {
    const record: FakeChildRecord = {
      command,
      args: args ? [...args] : [],
      options: spawnOptions,
      writes: [],
      ended: false,
      killed: false,
      disposed: false,
    };
    records.push(record);

    const listeners: {
      stdout: Array<(text: string) => void>;
      stderr: Array<(text: string) => void>;
      exit: Array<(result: ExitResult) => void>;
    } = { stdout: [], stderr: [], exit: [] };

    const child = {
      get pid() {
        return 4242;
      },
      on(event: string, handler: unknown) {
        if (event === "stdout") listeners.stdout.push(handler as (text: string) => void);
        if (event === "stderr") listeners.stderr.push(handler as (text: string) => void);
        if (event === "exit") listeners.exit.push(handler as (result: ExitResult) => void);
        return child;
      },
      write(text: string) {
        record.writes.push(text);
        options?.onWrite?.(text);
      },
      end() {
        record.ended = true;
        queueMicrotask(() => {
          if (options?.stderrText) {
            for (const handler of listeners.stderr) handler(options.stderrText);
          }
          for (const handler of listeners.exit) handler(exitResult);
        });
      },
      kill() {
        record.killed = true;
      },
      dispose() {
        record.disposed = true;
      },
      [Symbol.dispose]() {
        record.disposed = true;
      },
    };
    return child as unknown as ChildProcess;
  };
  return { spawn, records };
}

function makeFakeRun(handler: (command: string, args: string[], options?: RunOptions | null) => CommandOutput) {
  const calls: Array<{ command: string; args: string[]; options?: RunOptions | null }> = [];
  const run = async (
    command: string,
    args?: string[] | null,
    options?: RunOptions | null,
  ): Promise<CommandOutput> => {
    const argv = args ? [...args] : [];
    calls.push({ command, args: argv, options });
    return handler(command, argv, options);
  };
  return { run, calls };
}

function sampleProfile(environmentId: string, sessionId = "sess-1"): EnvironmentProfile {
  return {
    environmentId,
    displayName: `Host ${environmentId}`,
    routes: [manualRoute("http://10.0.0.10:8081")],
    host: "10.0.0.10",
    port: 8081,
    useTls: false,
    sessionId,
    maxRuntimeMode: "auto",
  };
}

test("put passes credentials only via stdin to security -i and always disposes child", async () => {
  const credential: EnvironmentCredential = {
    sessionId: "sess-keychain-1",
    token: "secret-tok-never-in-argv-!@#$",
  };
  const { spawn, records } = makeFakeSpawn({ code: 0 });
  const { run } = makeFakeRun(() => ({ code: 0, stdout: "", stderr: "" }));
  const store = createMacosKeychainCredentialStore({ run, spawn, timeoutMs: 5000 });

  expect(store.capability).toEqual({
    available: true,
    persistent: true,
    protection: "os-protected",
    backend: "macos-keychain",
  });

  await store.put("env-mac.1:host", credential);
  expect(records.length).toBe(1);
  const rec = records[0]!;
  expect(rec.command).toBe("/usr/bin/security");
  expect(rec.args).toEqual(["-i"]);
  expect(rec.options).toEqual({ stdin: "pipe", timeoutMs: 5000 });
  expect(rec.args.join(" ").includes(credential.token)).toBe(false);
  expect(rec.args.join(" ").includes(credential.sessionId)).toBe(false);
  expect(rec.ended).toBe(true);
  expect(rec.disposed).toBe(true);

  const expectedEncoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(credential)));
  expect(rec.writes).toEqual([
    `add-generic-password -U -s ${MACOS_KEYCHAIN_SERVICE} -a env-mac.1:host -w ${expectedEncoded}\n`,
  ]);
  expect(/^[A-Za-z0-9_-]+$/.test(expectedEncoded)).toBe(true);
});

test("put fails closed without leaking secrets and cleans up child on failure", async () => {
  const credential: EnvironmentCredential = {
    sessionId: "sess-secret-id",
    token: "super-secret-token-value",
  };
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(credential)));

  const failedExit = makeFakeSpawn(
    { code: 36, error: `keychain denied ${credential.token} ${encoded}`, errorCode: "EACCES" },
    { stderrText: `error echoing ${credential.token}` },
  );
  const storeExit = createMacosKeychainCredentialStore({
    spawn: failedExit.spawn,
    run: makeFakeRun(() => ({ code: 0, stdout: "", stderr: "" })).run,
  });

  let exitErr: unknown = null;
  try {
    await storeExit.put("env-fail", credential);
  } catch (error) {
    exitErr = error;
  }
  expect(exitErr instanceof Error).toBe(true);
  const exitMsg = String(exitErr);
  expect(exitMsg).toBe("Error: macOS Keychain write failed (exit code 36)");
  expect(exitMsg.includes(credential.token)).toBe(false);
  expect(exitMsg.includes(credential.sessionId)).toBe(false);
  expect(exitMsg.includes(encoded)).toBe(false);
  expect(failedExit.records[0]!.disposed).toBe(true);

  const throwingWrite = makeFakeSpawn(
    { code: 0 },
    {
      onWrite: () => {
        throw new Error(`write failed for ${credential.token}`);
      },
    },
  );
  const storeWrite = createMacosKeychainCredentialStore({
    spawn: throwingWrite.spawn,
    run: makeFakeRun(() => ({ code: 0, stdout: "", stderr: "" })).run,
  });

  let writeErr: unknown = null;
  try {
    await storeWrite.put("env-write-fail", credential);
  } catch (error) {
    writeErr = error;
  }
  expect(writeErr instanceof Error).toBe(true);
  expect(String(writeErr)).toBe("Error: macOS Keychain write failed");
  expect(String(writeErr).includes(credential.token)).toBe(false);
  expect(throwingWrite.records[0]!.killed).toBe(true);
  expect(throwingWrite.records[0]!.disposed).toBe(true);

  let invalidCredErr = false;
  try {
    await storeExit.put("env-bad-cred", { sessionId: " ", token: "tok" });
  } catch {
    invalidCredErr = true;
  }
  expect(invalidCredErr).toBe(true);
});

test("put enforces the 4094-byte security -i interactive line limit", async () => {
  const { spawn, records } = makeFakeSpawn({ code: 0 });
  const { run } = makeFakeRun(() => ({ code: 0, stdout: "", stderr: "" }));
  const store = createMacosKeychainCredentialStore({ run, spawn });

  const envId = "env-line";
  const prefix = `add-generic-password -U -s ${MACOS_KEYCHAIN_SERVICE} -a ${envId} -w `;
  const baseJson = JSON.stringify({ sessionId: "s", token: "" });
  const maxBytesForEncoded = 4094 - prefix.length;
  // Base64url expands every 3 bytes to 4 chars; choose a token that pushes the line past 4094 bytes.
  const exactTokenLen = Math.floor((maxBytesForEncoded * 3) / 4) - baseJson.length;
  const tooLongToken = "x".repeat(exactTokenLen + 3);
  const tooLongCred: EnvironmentCredential = { sessionId: "s", token: tooLongToken };
  const tooLongLine =
    prefix + base64UrlEncode(new TextEncoder().encode(JSON.stringify(tooLongCred)));
  expect(new TextEncoder().encode(tooLongLine).byteLength > 4094).toBe(true);

  let caught: unknown = null;
  try {
    await store.put(envId, tooLongCred);
  } catch (error) {
    caught = error;
  }
  expect(caught instanceof Error).toBe(true);
  expect(String(caught)).toBe(
    "Error: macOS Keychain write failed (credential exceeds 4094-byte limit)",
  );
  expect(records.length).toBe(0);

  // A payload strictly under 4094 bytes succeeds.
  const fitCred: EnvironmentCredential = { sessionId: "s", token: "y".repeat(exactTokenLen - 4) };
  const fitLine = prefix + base64UrlEncode(new TextEncoder().encode(JSON.stringify(fitCred)));
  expect(new TextEncoder().encode(fitLine).byteLength <= 4094).toBe(true);
  await store.put(envId, fitCred);
  expect(records.length).toBe(1);
});

test("get round-trips encoded credentials, maps not-found to null, and fails closed on errors", async () => {
  const credential: EnvironmentCredential = {
    sessionId: "sess-unicode-1",
    token: "tok-with-quotes-\"'-and-utf8-✓",
  };
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(credential)));

  let mode: "ok" | "code44" | "stderrNotFound" | "locked" | "corrupt" | "empty" = "ok";
  const { run, calls } = makeFakeRun((_command, _args, _options) => {
    if (mode === "ok") return { code: 0, stdout: `${encoded}\n`, stderr: "" };
    if (mode === "code44") return { code: 44, stdout: "", stderr: "" };
    if (mode === "stderrNotFound") {
      return {
        code: 1,
        stdout: "",
        stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
      };
    }
    if (mode === "locked") {
      return {
        code: 36,
        stdout: `partial-${credential.token}`,
        stderr: "User interaction is not allowed.",
      };
    }
    if (mode === "empty") return { code: 0, stdout: "   \n", stderr: "" };
    return { code: 0, stdout: "%%%not-base64url%%%\n", stderr: "" };
  });

  const store = createMacosKeychainCredentialStore({ run, service: "dev.cgear.test.credentials" });
  expect(await store.get("env-rt")).toEqual(credential);
  expect(calls[0]!.command).toBe("/usr/bin/security");
  expect(calls[0]!.args).toEqual([
    "find-generic-password",
    "-s",
    "dev.cgear.test.credentials",
    "-a",
    "env-rt",
    "-w",
  ]);

  mode = "code44";
  expect(await store.get("env-missing")).toBeNull();

  mode = "stderrNotFound";
  expect(await store.get("env-missing-stderr")).toBeNull();

  mode = "locked";
  let lockedErr: unknown = null;
  try {
    await store.get("env-locked");
  } catch (error) {
    lockedErr = error;
  }
  expect(lockedErr instanceof Error).toBe(true);
  expect(String(lockedErr)).toBe("Error: macOS Keychain read failed (exit code 36)");
  expect(String(lockedErr).includes(credential.token)).toBe(false);

  for (const badMode of ["corrupt", "empty"] as const) {
    mode = badMode;
    let decodeErr = false;
    try {
      await store.get("env-bad");
    } catch {
      decodeErr = true;
    }
    expect(decodeErr).toBe(true);
  }
});

test("remove succeeds on exit 0 and 44 and rejects otherwise", async () => {
  let exitCode = 0;
  const { run, calls } = makeFakeRun(() => ({ code: exitCode, stdout: "", stderr: "" }));
  const store = createMacosKeychainCredentialStore({ run });

  await store.remove("env-del");
  expect(calls[0]!.args).toEqual([
    "delete-generic-password",
    "-s",
    MACOS_KEYCHAIN_SERVICE,
    "-a",
    "env-del",
  ]);

  exitCode = 44;
  await store.remove("env-del-missing");

  exitCode = 36;
  let caught = false;
  try {
    await store.remove("env-del-locked");
  } catch (error) {
    caught = true;
    expect(String(error)).toBe("Error: macOS Keychain delete failed (exit code 36)");
  }
  expect(caught).toBe(true);
});

test("rejects invalid environmentId and service values before invoking security", async () => {
  let invoked = false;
  const store = createMacosKeychainCredentialStore({
    run: async () => {
      invoked = true;
      return { code: 0, stdout: "", stderr: "" };
    },
    spawn: () => {
      invoked = true;
      throw new Error("should not run");
    },
  });

  const invalidIds = [
    "",
    "env with spaces",
    "env'quote",
    'env"double',
    "env\nnewline",
    "env\rcr",
    "env;delete-generic-password",
    "env\u0000nul",
    "a".repeat(257),
  ];

  for (const id of invalidIds) {
    for (const op of [
      () => store.get(id),
      () => store.put(id, { sessionId: "s", token: "t" }),
      () => store.remove(id),
    ]) {
      let rejected = false;
      try {
        await op();
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
    }
  }
  expect(invoked).toBe(false);

  let badService = false;
  try {
    createMacosKeychainCredentialStore({ service: "bad service;name" });
  } catch {
    badService = true;
  }
  expect(badService).toBe(true);
});

test("migratePlaintextCredentialsToKeychain migrates, scrubs, stays idempotent, and preserves plaintext on failure", async () => {
  await Storage.clear();
  await saveEnvironmentProfile(sampleProfile("env-migrate", "sess-m"));
  await saveEnvironmentProfile(sampleProfile("env-existing", "sess-e"));
  await saveEnvironmentProfile(sampleProfile("env-empty", "sess-n"));

  await plaintextCredentialStore.put("env-migrate", { sessionId: "sess-m", token: "tok-m" });
  await plaintextCredentialStore.put("env-existing", { sessionId: "sess-e", token: "tok-e-old" });

  const keychainBacking = createMemoryCredentialStore([
    ["env-existing", { sessionId: "sess-e", token: "tok-e-keychain" }],
  ]);
  const callOrder: string[] = [];
  let failPut = false;
  const keychainStore: CredentialStore = {
    capability: {
      available: true,
      persistent: true,
      protection: "os-protected",
      backend: "macos-keychain",
    },
    get: (id) => keychainBacking.get(id),
    async put(id, cred) {
      callOrder.push(`keychain.put:${id}`);
      if (failPut) throw new Error("keychain locked");
      await keychainBacking.put(id, cred);
    },
    remove: (id) => keychainBacking.remove(id),
  };

  const trackedPlaintext: CredentialStore = {
    capability: plaintextCredentialStore.capability,
    get: (id) => plaintextCredentialStore.get(id),
    put: (id, cred) => plaintextCredentialStore.put(id, cred),
    async remove(id) {
      callOrder.push(`plaintext.remove:${id}`);
      await plaintextCredentialStore.remove(id);
    },
  };

  const first = await migratePlaintextCredentialsToKeychain(keychainStore, trackedPlaintext);
  expect(first).toEqual({ migrated: 1, scrubbed: 1 });
  expect(callOrder.indexOf("keychain.put:env-migrate")).toBeLessThan(
    callOrder.indexOf("plaintext.remove:env-migrate"),
  );
  expect(await keychainBacking.get("env-migrate")).toEqual({ sessionId: "sess-m", token: "tok-m" });
  expect(await keychainBacking.get("env-existing")).toEqual({
    sessionId: "sess-e",
    token: "tok-e-keychain",
  });
  expect(await plaintextCredentialStore.get("env-migrate")).toBeNull();
  expect(await plaintextCredentialStore.get("env-existing")).toBeNull();

  // Second run is a clean idempotent no-op.
  const second = await migratePlaintextCredentialsToKeychain(keychainStore, trackedPlaintext);
  expect(second).toEqual({ migrated: 0, scrubbed: 0 });

  // Failed Keychain put preserves legacy plaintext credential.
  await saveEnvironmentProfile(sampleProfile("env-keep", "sess-k"));
  await plaintextCredentialStore.put("env-keep", { sessionId: "sess-k", token: "tok-k" });
  failPut = true;
  let caught = false;
  try {
    await migratePlaintextCredentialsToKeychain(keychainStore, trackedPlaintext);
  } catch (error) {
    caught = true;
    expect(String(error)).toContain("keychain locked");
  }
  expect(caught).toBe(true);
  expect(await plaintextCredentialStore.get("env-keep")).toEqual({
    sessionId: "sess-k",
    token: "tok-k",
  });
  expect(await keychainBacking.get("env-keep")).toBeNull();
  expect((await loadEnvironmentProfiles()).length).toBe(4);
});

test("migration overwrites stale Keychain sessionId, verifies write before scrub, and isolates per-profile failures", async () => {
  await Storage.clear();
  await saveEnvironmentProfile(sampleProfile("env-stale", "sess-new"));
  await saveEnvironmentProfile(sampleProfile("env-mismatch", "sess-current"));
  await saveEnvironmentProfile(sampleProfile("env-verify-fail", "sess-vf"));
  await saveEnvironmentProfile(sampleProfile("env-fail-first", "sess-ff"));
  await saveEnvironmentProfile(sampleProfile("env-ok-after", "sess-oa"));

  await plaintextCredentialStore.put("env-stale", { sessionId: "sess-new", token: "tok-new" });
  await plaintextCredentialStore.put("env-mismatch", { sessionId: "sess-other", token: "tok-other" });
  await plaintextCredentialStore.put("env-verify-fail", { sessionId: "sess-vf", token: "tok-vf" });
  await plaintextCredentialStore.put("env-fail-first", { sessionId: "sess-ff", token: "tok-ff" });
  await plaintextCredentialStore.put("env-ok-after", { sessionId: "sess-oa", token: "tok-oa" });

  const backing = createMemoryCredentialStore([
    ["env-stale", { sessionId: "sess-old", token: "tok-old" }],
    ["env-mismatch", { sessionId: "sess-older", token: "tok-older" }],
  ]);
  const trace: string[] = [];
  let wroteVerifyFail = false;

  const store: CredentialStore = {
    capability: {
      available: true,
      persistent: true,
      protection: "os-protected",
      backend: "macos-keychain",
    },
    async get(id) {
      trace.push(`get:${id}`);
      if (id === "env-verify-fail" && wroteVerifyFail) {
        return { sessionId: "sess-vf", token: "tok-truncated" };
      }
      if (id === "env-fail-first") {
        throw new Error("keychain locked for env-fail-first");
      }
      return backing.get(id);
    },
    async put(id, cred) {
      trace.push(`put:${id}`);
      if (id === "env-verify-fail") wroteVerifyFail = true;
      await backing.put(id, cred);
    },
    remove: (id) => backing.remove(id),
  };

  let migrationError: unknown = null;
  try {
    await migratePlaintextCredentialsToKeychain(store, plaintextCredentialStore);
  } catch (error) {
    migrationError = error;
  }
  expect(migrationError instanceof Error).toBe(true);

  // Stale Keychain sessionId was overwritten, verified via get(), and plaintext scrubbed.
  const putIdx = trace.indexOf("put:env-stale");
  const verifyIdx = trace.indexOf("get:env-stale", putIdx + 1);
  expect(putIdx).toBeGreaterThan(-1);
  expect(verifyIdx).toBeGreaterThan(putIdx);
  expect(await backing.get("env-stale")).toEqual({ sessionId: "sess-new", token: "tok-new" });
  expect(await plaintextCredentialStore.get("env-stale")).toBeNull();

  // When neither Keychain nor plaintext matches profile.sessionId, plaintext is left untouched.
  expect(await plaintextCredentialStore.get("env-mismatch")).toEqual({
    sessionId: "sess-other",
    token: "tok-other",
  });
  expect(await backing.get("env-mismatch")).toEqual({
    sessionId: "sess-older",
    token: "tok-older",
  });

  // When post-write get() verification mismatches, plaintext is NOT scrubbed.
  expect(await plaintextCredentialStore.get("env-verify-fail")).toEqual({
    sessionId: "sess-vf",
    token: "tok-vf",
  });

  // Failure on env-fail-first did NOT stop env-ok-after from migrating and scrubbing.
  expect(await plaintextCredentialStore.get("env-fail-first")).toEqual({
    sessionId: "sess-ff",
    token: "tok-ff",
  });
  expect(await backing.get("env-ok-after")).toEqual({ sessionId: "sess-oa", token: "tok-oa" });
  expect(await plaintextCredentialStore.get("env-ok-after")).toBeNull();
});

test("ClientRegistry isolates per-profile credential read failures while propagating CredentialStoreUnavailableError", async () => {
  await Storage.clear();
  await saveEnvironmentProfile(sampleProfile("env-a", "sess-a"));
  await saveEnvironmentProfile(sampleProfile("env-b", "sess-b"));

  const backing = createMemoryCredentialStore([
    ["env-b", { sessionId: "sess-b", token: "tok-b" }],
  ]);
  const flakyStore: CredentialStore = {
    capability: backing.capability,
    async get(id) {
      if (id === "env-a") {
        throw new Error("macOS Keychain read failed (exit code 36)");
      }
      return backing.get(id);
    },
    put: (id, cred) => backing.put(id, cred),
    remove: (id) => backing.remove(id),
  };

  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const registry = new ClientRegistry({ credentialStore: flakyStore });
    await registry.init();
    expect(registry.initialized()).toBe(true);
    expect(registry.environments().map((e) => e.environmentId)).toEqual(["env-b"]);
    expect(registry.missingCredentialEnvironmentIds()).toEqual(["env-a"]);
    await registry.getConnection("env-b")?.supervisor.stop();
  } finally {
    console.warn = origWarn;
  }

  const unavailableStore: CredentialStore = {
    capability: detectNshCredentialStorageCapability(),
    async get() {
      throw new CredentialStoreUnavailableError(detectNshCredentialStorageCapability());
    },
    async put() {
      throw new CredentialStoreUnavailableError(detectNshCredentialStorageCapability());
    },
    async remove() {
      throw new CredentialStoreUnavailableError(detectNshCredentialStorageCapability());
    },
  };
  let unavailableCaught = false;
  try {
    await loadEnvironmentRecordsWithCredential(unavailableStore);
  } catch (error) {
    unavailableCaught = error instanceof CredentialStoreUnavailableError;
  }
  expect(unavailableCaught).toBe(true);
});

test("createDefaultCredentialStore selects macOS Keychain only on macOS desktop", () => {
  expect(isMacosKeychainAvailable({ desktopAvailable: true, osPlatform: "macos" })).toBe(true);
  expect(
    isMacosKeychainAvailable({ desktopAvailable: true, osPlatform: "macos", appPlatform: "macos" }),
  ).toBe(true);
  expect(
    isMacosKeychainAvailable({ desktopAvailable: true, osPlatform: "macos", appPlatform: "linux" }),
  ).toBe(false);
  expect(
    isMacosKeychainAvailable({ desktopAvailable: true, osPlatform: "linux", appPlatform: "macos" }),
  ).toBe(false);
  expect(isMacosKeychainAvailable({ desktopAvailable: true, osPlatform: "linux" })).toBe(false);
  expect(isMacosKeychainAvailable({ desktopAvailable: false, osPlatform: "macos" })).toBe(false);

  const macStore = createDefaultCredentialStore({ desktopAvailable: true, osPlatform: "macos" });
  expect(macStore.capability.backend).toBe("macos-keychain");
  expect(macStore.capability.protection).toBe("os-protected");

  const linuxStore = createDefaultCredentialStore({ desktopAvailable: true, osPlatform: "linux" });
  expect(linuxStore.capability.backend).toBe("nsh-storage");
  expect(linuxStore.capability.protection).toBe("plaintext");

  const webStore = createDefaultCredentialStore({ desktopAvailable: false, osPlatform: "macos" });
  expect(webStore.capability.backend).toBe("nsh-storage");
  expect(webStore.capability.protection).toBe("plaintext");
});

test("ClientRegistry migrates plaintext credentials on init when store is os-protected and survives migration errors", async () => {
  await Storage.clear();
  await saveEnvironmentProfile(sampleProfile("env-boot", "sess-boot"));
  await plaintextCredentialStore.put("env-boot", {
    sessionId: "sess-boot",
    token: "tok-boot",
  });

  const backing = createMemoryCredentialStore();
  const osStore: CredentialStore = {
    capability: {
      available: true,
      persistent: true,
      protection: "os-protected",
      backend: "macos-keychain",
    },
    get: (id) => backing.get(id),
    put: (id, cred) => backing.put(id, cred),
    remove: (id) => backing.remove(id),
  };

  const registry = new ClientRegistry({ credentialStore: osStore });
  await registry.init();
  expect(await backing.get("env-boot")).toEqual({ sessionId: "sess-boot", token: "tok-boot" });
  expect(await plaintextCredentialStore.get("env-boot")).toBeNull();
  expect(registry.environments().length).toBe(1);
  await registry.getConnection("env-boot")?.supervisor.stop();

  // Boot still completes if Keychain throws during migration.
  await Storage.clear();
  await saveEnvironmentProfile(sampleProfile("env-err", "sess-err"));
  await plaintextCredentialStore.put("env-err", { sessionId: "sess-err", token: "tok-err" });
  const failingOsStore: CredentialStore = {
    capability: osStore.capability,
    get: async () => null,
    put: async () => {
      throw new Error("keychain unavailable");
    },
    remove: async () => undefined,
  };
  const origWarn = console.warn;
  let warned = false;
  console.warn = () => {
    warned = true;
  };
  try {
    const resilient = new ClientRegistry({ credentialStore: failingOsStore });
    await resilient.init();
    expect(resilient.initialized()).toBe(true);
    expect(resilient.missingCredentialEnvironmentIds()).toEqual(["env-err"]);
    expect(warned).toBe(true);
    expect(await plaintextCredentialStore.get("env-err")).toEqual({
      sessionId: "sess-err",
      token: "tok-err",
    });
  } finally {
    console.warn = origWarn;
  }
});
