import { platform as nshPlatform } from "nsh";
import { isAvailable } from "nsh/desktop";
import processModule, { run as processRun, spawn as processSpawn, type ExitResult } from "process";

import type { EnvironmentId } from "../contracts";
import { base64UrlDecode, base64UrlEncode } from "./e2eCrypto";
import {
  CredentialStoreUnavailableError,
  loadEnvironmentProfiles,
  parseEnvironmentCredential,
  plaintextCredentialStore,
  type CredentialStorageCapability,
  type CredentialStore,
  type EnvironmentCredential,
} from "./storage";

export const MACOS_KEYCHAIN_SERVICE = "dev.cgear.app.credentials";
const SECURITY_BIN = "/usr/bin/security";
const DEFAULT_KEYCHAIN_TIMEOUT_MS = 10_000;
const MAX_SECURITY_LINE_BYTES = 4094;
const ERR_SEC_ITEM_NOT_FOUND = 44;
const KEYCHAIN_NOT_FOUND_PATTERN = /could not be found in the keychain/i;
const VALID_KEYCHAIN_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const VALID_SIGNAL_RE = /^[A-Z0-9]+$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface MacosKeychainAvailabilityDeps {
  desktopAvailable?: boolean;
  appPlatform?: string;
  osPlatform?: string;
}

export interface MacosKeychainCredentialStoreOptions {
  service?: string;
  run?: typeof processRun;
  spawn?: typeof processSpawn;
  timeoutMs?: number;
}

export interface CredentialMigrationResult {
  migrated: number;
  scrubbed: number;
}

function readAppPlatform(): string | undefined {
  try {
    const value: unknown = nshPlatform?.os;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function readOsPlatform(): string | undefined {
  try {
    const value: unknown = processModule?.platform;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Returns true when running on macOS desktop where `/usr/bin/security` can
 * back OS-protected Keychain storage.
 */
export function isMacosKeychainAvailable(deps?: MacosKeychainAvailabilityDeps): boolean {
  const desktopAvailable = deps?.desktopAvailable ?? isAvailable;
  if (!desktopAvailable) return false;
  const osPlatform = deps?.osPlatform ?? readOsPlatform();
  if (osPlatform !== "macos") return false;
  const appPlatform =
    deps?.appPlatform ?? (deps?.osPlatform !== undefined ? deps.osPlatform : readAppPlatform());
  return appPlatform === "macos";
}

function assertValidIdentifier(value: string, label: "environmentId" | "service"): string {
  if (typeof value !== "string" || !VALID_KEYCHAIN_IDENTIFIER_RE.test(value)) {
    throw new Error(`Invalid ${label} for macOS Keychain credential store.`);
  }
  return value;
}

function encodeCredential(credential: EnvironmentCredential): string {
  return base64UrlEncode(textEncoder.encode(JSON.stringify(credential)));
}

function decodeCredential(encoded: string): EnvironmentCredential {
  try {
    const bytes = base64UrlDecode(encoded);
    const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
    const credential = parseEnvironmentCredential(parsed);
    if (credential === null) {
      throw new Error("invalid shape");
    }
    return credential;
  } catch {
    throw new Error("macOS Keychain read failed (invalid credential payload)");
  }
}

function formatFixedError(
  operation: "write" | "read" | "delete",
  code: number | null | undefined,
  signal: string | null | undefined,
  errorCode?: string | null,
  hasProcessError?: boolean,
): string {
  const prefix = `macOS Keychain ${operation} failed`;
  if (typeof code === "number" && Number.isInteger(code)) {
    return `${prefix} (exit code ${code})`;
  }
  if (typeof signal === "string" && VALID_SIGNAL_RE.test(signal)) {
    return `${prefix} (signal ${signal})`;
  }
  if (errorCode === "ETIMEDOUT") {
    return `${prefix} (timed out)`;
  }
  if (hasProcessError) {
    return `${prefix} (process error)`;
  }
  return prefix;
}

function credentialsEqual(a: EnvironmentCredential, b: EnvironmentCredential): boolean {
  return a.sessionId === b.sessionId && a.token === b.token;
}

/**
 * OS-protected macOS Keychain `CredentialStore` backed by `/usr/bin/security`.
 *
 * Writes use `security -i` with the base64url-encoded credential sent solely
 * over stdin so secrets never appear in process `argv` or `ps` output.
 * Lines are capped at 4,094 bytes before `\n` to avoid Apple's `readline.c`
 * 4,096-byte buffer boundary quirk.
 */
export function createMacosKeychainCredentialStore(
  options?: MacosKeychainCredentialStoreOptions,
): CredentialStore {
  const service = assertValidIdentifier(options?.service ?? MACOS_KEYCHAIN_SERVICE, "service");
  const runFn = options?.run ?? processRun;
  const spawnFn = options?.spawn ?? processSpawn;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_KEYCHAIN_TIMEOUT_MS;

  const capability: CredentialStorageCapability = {
    available: true,
    persistent: true,
    protection: "os-protected",
    backend: "macos-keychain",
  };

  return {
    capability,

    async put(environmentId: EnvironmentId, credential: EnvironmentCredential): Promise<void> {
      const validId = assertValidIdentifier(environmentId, "environmentId");
      const parsed = parseEnvironmentCredential(credential);
      if (parsed === null) {
        throw new Error("Invalid credential for macOS Keychain credential store.");
      }

      const encoded = encodeCredential(parsed);
      const lineWithoutNewline = `add-generic-password -U -s ${service} -a ${validId} -w ${encoded}`;
      if (textEncoder.encode(lineWithoutNewline).byteLength > MAX_SECURITY_LINE_BYTES) {
        throw new Error("macOS Keychain write failed (credential exceeds 4094-byte limit)");
      }
      const commandLine = `${lineWithoutNewline}\n`;

      const child = spawnFn(SECURITY_BIN, ["-i"], { stdin: "pipe", timeoutMs });
      let exited = false;
      let writeError: Error | null = null;
      try {
        // Drain output streams without buffering so nothing sensitive is retained or logged.
        child.on("stdout", () => {});
        child.on("stderr", () => {});
        const exitPromise = new Promise<ExitResult>((resolve) => {
          child.on("exit", (result) => {
            exited = true;
            resolve(result);
          });
        });
        child.write(commandLine);
        child.end();
        const result = await exitPromise;
        if (result.error || result.code !== 0) {
          writeError = new Error(
            formatFixedError(
              "write",
              result.code,
              result.signal,
              result.errorCode,
              Boolean(result.error),
            ),
          );
          throw writeError;
        }
      } catch (error) {
        if (!exited) {
          try {
            child.kill();
          } catch {
            // Best-effort cleanup before dispose.
          }
        }
        if (writeError !== null && error === writeError) {
          throw writeError;
        }
        throw new Error("macOS Keychain write failed");
      } finally {
        child.dispose();
      }
    },

    async get(environmentId: EnvironmentId): Promise<EnvironmentCredential | null> {
      const validId = assertValidIdentifier(environmentId, "environmentId");
      const output = await runFn(
        SECURITY_BIN,
        ["find-generic-password", "-s", service, "-a", validId, "-w"],
        { timeoutMs },
      );
      if (
        output.code === ERR_SEC_ITEM_NOT_FOUND ||
        KEYCHAIN_NOT_FOUND_PATTERN.test(output.stderr)
      ) {
        return null;
      }
      if (output.code !== 0) {
        throw new Error(formatFixedError("read", output.code, output.signal));
      }
      const trimmed = output.stdout.trim();
      if (trimmed === "") {
        throw new Error("macOS Keychain read failed (invalid credential payload)");
      }
      return decodeCredential(trimmed);
    },

    async remove(environmentId: EnvironmentId): Promise<void> {
      const validId = assertValidIdentifier(environmentId, "environmentId");
      const output = await runFn(
        SECURITY_BIN,
        ["delete-generic-password", "-s", service, "-a", validId],
        { timeoutMs },
      );
      if (output.code === 0 || output.code === ERR_SEC_ITEM_NOT_FOUND) {
        return;
      }
      throw new Error(formatFixedError("delete", output.code, output.signal));
    },
  };
}

/**
 * One-time idempotent migration from legacy plaintext `Storage` into Keychain.
 *
 * Isolates failures per profile so one bad Keychain item never blocks other
 * profiles from migrating. Writes are verified via `get()` before removing
 * plaintext, and stale Keychain entries whose `sessionId` does not match the
 * profile are overwritten when plaintext matches the profile.
 */
export async function migratePlaintextCredentialsToKeychain(
  keychainStore: CredentialStore,
  plaintextStore: CredentialStore = plaintextCredentialStore,
): Promise<CredentialMigrationResult> {
  const profiles = await loadEnvironmentProfiles();
  let migrated = 0;
  let scrubbed = 0;
  let firstError: unknown = null;
  let hasError = false;

  for (const profile of profiles) {
    try {
      const legacy = await plaintextStore.get(profile.environmentId);
      if (legacy === null) continue;

      const existing = await keychainStore.get(profile.environmentId);
      if (existing !== null && existing.sessionId === profile.sessionId) {
        await plaintextStore.remove(profile.environmentId);
        scrubbed += 1;
        continue;
      }

      if (legacy.sessionId !== profile.sessionId) {
        continue;
      }

      await keychainStore.put(profile.environmentId, legacy);
      const verified = await keychainStore.get(profile.environmentId);
      if (verified === null || !credentialsEqual(verified, legacy)) {
        throw new Error("macOS Keychain verification failed after write.");
      }
      await plaintextStore.remove(profile.environmentId);
      migrated += 1;
    } catch (error) {
      if (error instanceof CredentialStoreUnavailableError) {
        throw error;
      }
      if (!hasError) {
        firstError = error;
        hasError = true;
      }
    }
  }

  if (hasError) {
    throw firstError instanceof Error
      ? firstError
      : new Error("macOS Keychain credential migration failed.");
  }

  return { migrated, scrubbed };
}

/**
 * Returns an OS-protected macOS Keychain store on macOS desktop, or falls back
 * to `plaintextCredentialStore` on Web, Linux, and other hosts.
 */
export function createDefaultCredentialStore(
  deps?: MacosKeychainAvailabilityDeps,
): CredentialStore {
  if (isMacosKeychainAvailable(deps)) {
    return createMacosKeychainCredentialStore();
  }
  return plaintextCredentialStore;
}
