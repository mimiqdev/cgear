import { isAvailable } from "nsh/desktop";
import processModule, { run as processRun, spawn as processSpawn, type ExitResult } from "process";

import type { EnvironmentId } from "../contracts";
import { base64UrlDecode, base64UrlEncode } from "./e2eCrypto";
import {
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
const ERR_SEC_ITEM_NOT_FOUND = 44;
const KEYCHAIN_NOT_FOUND_PATTERN = /could not be found in the keychain/i;
const VALID_KEYCHAIN_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,256}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface MacosKeychainAvailabilityDeps {
  desktopAvailable?: boolean;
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
  return osPlatform === "macos";
}

function assertValidIdentifier(value: string, label: string): string {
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
    throw new Error("Failed to decode credential from macOS Keychain.");
  }
}

function redactSecrets(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret !== "" && out.includes(secret)) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}

function redactError(error: unknown, secrets: readonly string[]): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = redactSecrets(raw, secrets);
  if (error instanceof Error && redacted === error.message) {
    return error;
  }
  return new Error(redacted);
}

function formatPutError(
  environmentId: EnvironmentId,
  result: ExitResult,
  secrets: readonly string[],
): string {
  const details: string[] = [];
  if (result.errorCode) details.push(result.errorCode);
  if (result.error) details.push(redactSecrets(result.error, secrets));
  if (result.signal) details.push(`signal ${result.signal}`);
  if (result.code !== undefined && result.code !== null) {
    details.push(`exit code ${result.code}`);
  }
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Failed to store credential for environment ${environmentId} in macOS Keychain${suffix}.`;
}

function formatRunError(
  action: string,
  environmentId: EnvironmentId,
  code: number | null | undefined,
  signal: string | null | undefined,
): string {
  const details: string[] = [];
  if (signal) details.push(`signal ${signal}`);
  if (code !== undefined && code !== null) details.push(`exit code ${code}`);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Failed to ${action} credential for environment ${environmentId} in macOS Keychain${suffix}.`;
}

/**
 * OS-protected macOS Keychain `CredentialStore` backed by `/usr/bin/security`.
 *
 * Writes use `security -i` with the base64url-encoded credential sent solely
 * over stdin so secrets never appear in process `argv` or `ps` output.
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
        throw new Error(`Invalid credential for environment ${validId}.`);
      }

      const encoded = encodeCredential(parsed);
      const commandLine = `add-generic-password -U -s ${service} -a ${validId} -w ${encoded}\n`;
      const secrets = [encoded, parsed.token, parsed.sessionId];

      const child = spawnFn(SECURITY_BIN, ["-i"], { stdin: "pipe", timeoutMs });
      let exited = false;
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
          throw new Error(formatPutError(validId, result, secrets));
        }
      } catch (error) {
        if (!exited) {
          try {
            child.kill();
          } catch {
            // Best-effort cleanup before dispose.
          }
        }
        throw redactError(error, secrets);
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
        throw new Error(formatRunError("read", validId, output.code, output.signal));
      }
      const trimmed = output.stdout.trim();
      if (trimmed === "") {
        throw new Error("Failed to decode credential from macOS Keychain.");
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
      throw new Error(formatRunError("remove", validId, output.code, output.signal));
    },
  };
}

/**
 * One-time idempotent migration from legacy plaintext `Storage` into Keychain.
 *
 * Writes to Keychain before removing plaintext so a failed write never loses
 * a saved credential. Stale plaintext copies already present in Keychain are
 * scrubbed.
 */
export async function migratePlaintextCredentialsToKeychain(
  keychainStore: CredentialStore,
  plaintextStore: CredentialStore = plaintextCredentialStore,
): Promise<CredentialMigrationResult> {
  const profiles = await loadEnvironmentProfiles();
  let migrated = 0;
  let scrubbed = 0;

  for (const profile of profiles) {
    const legacy = await plaintextStore.get(profile.environmentId);
    if (legacy === null) continue;

    const existing = await keychainStore.get(profile.environmentId);
    if (existing === null) {
      await keychainStore.put(profile.environmentId, legacy);
      await plaintextStore.remove(profile.environmentId);
      migrated += 1;
    } else {
      await plaintextStore.remove(profile.environmentId);
      scrubbed += 1;
    }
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
