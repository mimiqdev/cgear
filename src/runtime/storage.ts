import { readRoutes, routeTarget, type ConnectionRoute } from "./routes";
import { Storage } from "nsh";

import type {
  EnvironmentId,
  IsoDateTime,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ProviderOptionSelection,
  RuntimeMode,
  SessionId,
  ThreadId,
} from "../contracts";

/** Non-secret direct-IP environment connection profile (no token). */
export interface EnvironmentProfile {
  environmentId: EnvironmentId;
  displayName: string;
  routes: ConnectionRoute[];
  ignoredRouteUrls?: string[];
  host: string;
  port: number;
  useTls: boolean;
  sessionId: SessionId;
  maxRuntimeMode: RuntimeMode;
  serverPublicKey?: string;
}

/** Secret session credential stored separately from connection profiles. */
export interface EnvironmentCredential {
  sessionId: SessionId;
  token: string;
}

export type EnvironmentProfilePatch = Partial<
  Pick<
    EnvironmentProfile,
    "displayName" | "routes" | "ignoredRouteUrls" | "maxRuntimeMode" | "serverPublicKey"
  >
>;

/** Protection level claimed by a `CredentialStore` backend. */
export type CredentialProtection =
  | "os-protected"
  | "ephemeral-memory"
  | "plaintext"
  | "unavailable";

export interface CredentialStorageCapability {
  readonly available: boolean;
  readonly persistent: boolean;
  readonly protection: CredentialProtection;
  readonly backend: string;
  readonly reason?: string;
}

/**
 * Separated credential store contract (mirrors upstream
 * `packages/client-runtime/src/connection/credentialStore.ts`).
 */
export interface CredentialStore {
  readonly capability: CredentialStorageCapability;
  get(environmentId: EnvironmentId): Promise<EnvironmentCredential | null>;
  put(environmentId: EnvironmentId, credential: EnvironmentCredential): Promise<void>;
  remove(environmentId: EnvironmentId): Promise<void>;
  clear?(): Promise<void>;
}

/** Raised when an operation requires a credential store backend that is unavailable. */
export class CredentialStoreUnavailableError extends Error {
  readonly capability: CredentialStorageCapability;

  constructor(capability: CredentialStorageCapability, message?: string) {
    super(
      message ??
        capability.reason ??
        `Credential storage backend "${capability.backend}" is unavailable.`,
    );
    this.name = "CredentialStoreUnavailableError";
    this.capability = capability;
  }
}

export interface LoadedEnvironmentRecords {
  environments: SavedEnvironment[];
  profiles: EnvironmentProfile[];
  missingCredentialIds: EnvironmentId[];
}

/** Direct-IP client-side environment record (no T3 Connect / cloud fields). */
export interface SavedEnvironment extends EnvironmentProfile {
  token: string;
}

export interface LastSelection {
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
}

export type ThemePreference = "system" | "dark" | "light";

/** The look applied over the color mode: the neutral Clean theme or the C-Gear homage. */
export type ThemeStyle = "clean" | "cgear";

/** Default behavior when sending a message while a run is already active. */
export type FollowUpBehavior = "steer" | "queue";

export interface RecentModelEntry {
  instanceId: ProviderInstanceId;
  model: string;
  usedAt: IsoDateTime;
}

const ENVIRONMENTS_KEY = "cgear.environments";
const LAST_SELECTION_KEY = "cgear.lastSelection";
const DRAFTS_KEY = "cgear.drafts";
const THEME_KEY = "cgear.theme";
const THEME_STYLE_KEY = "cgear.themeStyle";
const FOLLOW_UP_BEHAVIOR_KEY = "cgear.followUpBehavior";
const COLLAPSED_PROJECTS_KEY = "cgear.collapsedProjects";
const RECENT_MODELS_KEY_PREFIX = "cgear.recentModels.";
const PROJECT_MODELS_KEY_PREFIX = "cgear.projectModels.";
const RUNTIME_MODE_KEY_PREFIX = "cgear.runtimeMode.";

export const MAX_RECENT_MODELS = 8;
export const DEFAULT_THEME: ThemePreference = "system";
export const DEFAULT_THEME_STYLE: ThemeStyle = "clean";
export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

const RUNTIME_MODES: ReadonlySet<string> = new Set<RuntimeMode>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);

const THEME_PREFERENCES: ReadonlySet<string> = new Set<ThemePreference>([
  "system",
  "dark",
  "light",
]);

export function draftPrefix(environmentId: EnvironmentId): string {
  return `[${JSON.stringify(environmentId)},`;
}

export function draftKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return JSON.stringify([environmentId, threadId]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Reports the verified credential storage capability of NSH 0.12.0.
 *
 * NSH 0.12.0 (`7b4d3a7`) exposes only plaintext `Storage` (`localStorage` on
 * web, `storage.json` on native Linux) with no OS keyring/libsecret/KWallet/
 * Keychain module. Callers must not treat plaintext `Storage` as secure.
 */
export function detectNshCredentialStorageCapability(): CredentialStorageCapability {
  return {
    available: false,
    persistent: false,
    protection: "unavailable",
    backend: "none",
    reason:
      "NSH 0.12.0 exposes only plaintext Storage (localStorage on web, storage.json on native Linux); no OS keyring/libsecret/KWallet/Keychain API is available.",
  };
}

/** Fail-closed credential store used when no OS-protected backend exists. */
export function createUnavailableCredentialStore(
  capability: CredentialStorageCapability = detectNshCredentialStorageCapability(),
): CredentialStore {
  const unavailableCapability: CredentialStorageCapability = {
    ...capability,
    available: false,
    persistent: false,
    protection: "unavailable",
  };
  const fail = async (): Promise<never> => {
    throw new CredentialStoreUnavailableError(unavailableCapability);
  };
  return {
    capability: unavailableCapability,
    get: fail,
    put: fail,
    remove: fail,
    clear: fail,
  };
}

/** Ephemeral in-memory credential store (clones values; never writes to `Storage`). */
export function createMemoryCredentialStore(
  initial?: ReadonlyArray<readonly [EnvironmentId, EnvironmentCredential]>,
): CredentialStore {
  const entries = new Map<EnvironmentId, EnvironmentCredential>();
  if (initial !== undefined) {
    for (const [environmentId, credential] of initial) {
      const parsed = parseEnvironmentCredential(credential);
      if (parsed !== null) {
        entries.set(environmentId, { ...parsed });
      }
    }
  }
  const capability: CredentialStorageCapability = {
    available: true,
    persistent: false,
    protection: "ephemeral-memory",
    backend: "memory",
    reason: "In-memory credential store does not persist across application restarts.",
  };
  return {
    capability,
    async get(environmentId: EnvironmentId): Promise<EnvironmentCredential | null> {
      const entry = entries.get(environmentId);
      return entry === undefined ? null : { ...entry };
    },
    async put(environmentId: EnvironmentId, credential: EnvironmentCredential): Promise<void> {
      const parsed = parseEnvironmentCredential(credential);
      if (parsed === null) {
        throw new Error(`Invalid credential for environment ${environmentId}.`);
      }
      entries.set(environmentId, { ...parsed });
    },
    async remove(environmentId: EnvironmentId): Promise<void> {
      entries.delete(environmentId);
    },
    async clear(): Promise<void> {
      entries.clear();
    },
  };
}

export function profileOfEnvironment(environment: SavedEnvironment): EnvironmentProfile {
  const profile: EnvironmentProfile = {
    environmentId: environment.environmentId,
    displayName: environment.displayName,
    routes: environment.routes,
    ...(environment.ignoredRouteUrls ? { ignoredRouteUrls: environment.ignoredRouteUrls } : {}),
    host: environment.host.trim(),
    port: environment.port,
    useTls: environment.useTls,
    sessionId: environment.sessionId,
    maxRuntimeMode: environment.maxRuntimeMode,
  };
  if (environment.serverPublicKey !== undefined && environment.serverPublicKey.trim() !== "") {
    profile.serverPublicKey = environment.serverPublicKey.trim();
  }
  return profile;
}

export function credentialOfEnvironment(environment: SavedEnvironment): EnvironmentCredential {
  return {
    sessionId: environment.sessionId,
    token: environment.token,
  };
}

export function combineEnvironmentRecord(
  profile: EnvironmentProfile,
  credential: EnvironmentCredential,
): SavedEnvironment {
  return {
    ...profile,
    host: profile.host.trim(),
    sessionId: credential.sessionId,
    token: credential.token,
  };
}

export function parseEnvironmentProfile(value: unknown): EnvironmentProfile | null {
  if (!isRecord(value)) return null;
  const {
    environmentId,
    displayName,
    host,
    port,
    useTls,
    sessionId,
    maxRuntimeMode,
    serverPublicKey,
  } = value;
  if (
    typeof environmentId !== "string" ||
    environmentId.trim() === "" ||
    typeof displayName !== "string" ||
    typeof host !== "string" ||
    host.trim() === "" ||
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof useTls !== "boolean" ||
    typeof sessionId !== "string" ||
    sessionId.trim() === "" ||
    typeof maxRuntimeMode !== "string" ||
    !RUNTIME_MODES.has(maxRuntimeMode)
  ) {
    return null;
  }
  if (
    serverPublicKey !== undefined &&
    (typeof serverPublicKey !== "string" || serverPublicKey.trim() === "")
  ) {
    return null;
  }
  let routes: ConnectionRoute[];
  try {
    routes = readRoutes(value.routes, { host, port, useTls });
  } catch {
    return null;
  }
  const profile: EnvironmentProfile = {
    environmentId,
    displayName,
    routes,
    ...routeTarget(routes[0]),
    sessionId,
    maxRuntimeMode: maxRuntimeMode as RuntimeMode,
  };
  if (Array.isArray(value.ignoredRouteUrls)) {
    profile.ignoredRouteUrls = value.ignoredRouteUrls.filter(url => typeof url === "string");
  }
  if (typeof serverPublicKey === "string") {
    profile.serverPublicKey = serverPublicKey.trim();
  }
  return profile;
}

export function parseEnvironmentCredential(value: unknown): EnvironmentCredential | null {
  if (!isRecord(value)) return null;
  const { sessionId, token } = value;
  if (
    typeof sessionId !== "string" ||
    sessionId.trim() === "" ||
    typeof token !== "string" ||
    token.trim() === ""
  ) {
    return null;
  }
  return { sessionId, token };
}

/** Plaintext persistence only. NSH Storage does not protect these values at rest. */
export const plaintextCredentialStore: CredentialStore = {
  capability: {
    available: true,
    persistent: true,
    protection: "plaintext",
    backend: "nsh-storage",
    reason: "Pairing credentials are saved in plain text on this device. Only pair on a trusted device.",
  },
  async get(id) {
    return parseEnvironmentCredential(await readStorageJson(credentialKey(id)));
  },
  async put(id, value) {
    const credential = parseEnvironmentCredential(value);
    if (!credential) throw new Error("Invalid pairing credential.");
    await Storage.setItem(credentialKey(id), JSON.stringify(credential));
  },
  async remove(id) {
    await Storage.removeItem(credentialKey(id));
  },
};

function credentialKey(id: EnvironmentId): string {
  return "cgear.credential." + encodeURIComponent(id);
}

/** Deduplicates environment profiles by `environmentId`, keeping the latest entry at the first slot. */
export function dedupeEnvironmentProfiles(
  profiles: readonly EnvironmentProfile[],
): EnvironmentProfile[] {
  const result: EnvironmentProfile[] = [];
  const indexById = new Map<EnvironmentId, number>();
  for (const entry of profiles) {
    const normalized = profileOfEnvironment({ ...entry, token: "" });
    const existingIndex = indexById.get(normalized.environmentId);
    if (existingIndex === undefined) {
      indexById.set(normalized.environmentId, result.length);
      result.push(normalized);
    } else {
      result[existingIndex] = normalized;
    }
  }
  return result;
}

/** Deduplicates saved environments by `environmentId`, keeping the latest entry at the first slot. */
export function dedupeSavedEnvironments(
  environments: readonly SavedEnvironment[],
): SavedEnvironment[] {
  const result: SavedEnvironment[] = [];
  const indexById = new Map<EnvironmentId, number>();
  for (const entry of environments) {
    const normalized: SavedEnvironment = { ...entry, host: entry.host.trim() };
    const existingIndex = indexById.get(normalized.environmentId);
    if (existingIndex === undefined) {
      indexById.set(normalized.environmentId, result.length);
      result.push(normalized);
    } else {
      result[existingIndex] = normalized;
    }
  }
  return result;
}

function parseLastSelection(value: unknown): LastSelection {
  if (!isRecord(value)) {
    return { environmentId: null, projectId: null, threadId: null };
  }
  return {
    environmentId: typeof value.environmentId === "string" ? value.environmentId : null,
    projectId: typeof value.projectId === "string" ? value.projectId : null,
    threadId: typeof value.threadId === "string" ? value.threadId : null,
  };
}

function parseDrafts(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const drafts: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      drafts[key] = entry;
    }
  }
  return drafts;
}

function parseTheme(value: unknown): ThemePreference {
  if (typeof value === "string" && THEME_PREFERENCES.has(value)) {
    return value as ThemePreference;
  }
  return DEFAULT_THEME;
}

function parseCollapsedProjects(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) return {};
  const collapsed: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "boolean") {
      collapsed[key] = entry;
    }
  }
  return collapsed;
}

function parseOptionSelection(value: unknown): ProviderOptionSelection | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string") return null;
  if (typeof value.value !== "string" && typeof value.value !== "boolean") return null;
  return { id: value.id, value: value.value };
}

function parseModelSelection(value: unknown): ModelSelection | null {
  if (!isRecord(value)) return null;
  if (typeof value.instanceId !== "string" || typeof value.model !== "string") return null;
  const selection: ModelSelection = {
    instanceId: value.instanceId,
    model: value.model,
  };
  if (Array.isArray(value.options)) {
    const options: ProviderOptionSelection[] = [];
    for (const entry of value.options) {
      const parsed = parseOptionSelection(entry);
      if (parsed !== null) options.push(parsed);
    }
    selection.options = options;
  }
  return selection;
}

function cloneModelSelection(selection: ModelSelection): ModelSelection {
  const copy: ModelSelection = {
    instanceId: selection.instanceId,
    model: selection.model,
  };
  if (selection.options !== undefined) {
    copy.options = selection.options.map((option) => ({ id: option.id, value: option.value }));
  }
  return copy;
}

function parseRecentModels(value: unknown): RecentModelEntry[] {
  if (!Array.isArray(value)) return [];
  const parsed: RecentModelEntry[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { instanceId, model, usedAt } = entry;
    if (
      typeof instanceId !== "string" ||
      typeof model !== "string" ||
      typeof usedAt !== "string"
    ) {
      continue;
    }
    parsed.push({ instanceId, model, usedAt });
  }
  return normalizeRecentModels(parsed);
}

function normalizeRecentModels(entries: readonly RecentModelEntry[]): RecentModelEntry[] {
  const seen = new Set<string>();
  const result: RecentModelEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.instanceId}\u0000${entry.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
    if (result.length >= MAX_RECENT_MODELS) break;
  }
  return result;
}

function parseProjectModels(value: unknown): Record<ProjectId, ModelSelection> {
  if (!isRecord(value)) return {};
  const projects: Record<ProjectId, ModelSelection> = {};
  for (const [projectId, selection] of Object.entries(value)) {
    const parsed = parseModelSelection(selection);
    if (parsed !== null) projects[projectId] = parsed;
  }
  return projects;
}

function parseRuntimeMode(value: unknown): RuntimeMode | null {
  if (typeof value === "string" && RUNTIME_MODES.has(value)) {
    return value as RuntimeMode;
  }
  return null;
}

// Storage calls are ordered by the host, but read-modify-write mutations issued
// concurrently from JS could interleave. Serialize mutations through one chain.
let mutationChain: Promise<unknown> = Promise.resolve();

function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const run = mutationChain.then(operation, operation);
  mutationChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function readStorageJson(key: string): Promise<unknown> {
  const raw = await Storage.getItem(key);
  return parseJson(raw);
}

async function readEnvironmentProfiles(): Promise<EnvironmentProfile[]> {
  const parsed = await readStorageJson(ENVIRONMENTS_KEY);
  if (!Array.isArray(parsed)) return [];
  const profiles: EnvironmentProfile[] = [];
  for (const entry of parsed) {
    const profile = parseEnvironmentProfile(entry);
    if (profile !== null) profiles.push(profile);
  }
  return dedupeEnvironmentProfiles(profiles);
}

async function writeEnvironmentProfiles(profiles: readonly EnvironmentProfile[]): Promise<void> {
  const sanitized = dedupeEnvironmentProfiles(profiles);
  await Storage.setItem(ENVIRONMENTS_KEY, JSON.stringify(sanitized));
}

async function rollbackCredential(
  credentialStore: CredentialStore,
  environmentId: EnvironmentId,
  previousCredential: EnvironmentCredential | null,
): Promise<void> {
  try {
    if (previousCredential !== null) {
      await credentialStore.put(environmentId, previousCredential);
    } else {
      await credentialStore.remove(environmentId);
    }
  } catch (rollbackError) {
    console.error(
      `Failed to roll back credential for environment ${environmentId}:`,
      rollbackError,
    );
  }
}

async function commitProfileAndCredentialUnlocked(
  profile: EnvironmentProfile,
  credential: EnvironmentCredential,
  credentialStore: CredentialStore,
): Promise<SavedEnvironment> {
  const previousCredential = await credentialStore.get(profile.environmentId);
  await credentialStore.put(profile.environmentId, credential);
  try {
    const profiles = await readEnvironmentProfiles();
    await writeEnvironmentProfiles([...profiles, profile]);
  } catch (error) {
    await rollbackCredential(credentialStore, profile.environmentId, previousCredential);
    throw error;
  }
  return combineEnvironmentRecord(profile, credential);
}

export const SIDEBAR_SNOOZE_STORAGE_KEY = "cgear.ui.sidebar.snooze";

const forgetListeners = new Set<(environmentId: EnvironmentId) => void>();

export function onEnvironmentForgotten(listener: (environmentId: EnvironmentId) => void) {
  forgetListeners.add(listener);
  return () => { forgetListeners.delete(listener); };
}

export function writeSnoozePreferences(value: string): Promise<void> {
  return enqueueMutation(() => Storage.setItem(SIDEBAR_SNOOZE_STORAGE_KEY, value));
}

async function cleanupEnvironmentLocalStateUnlocked(
  environmentId: EnvironmentId,
): Promise<void> {
  for (const listener of forgetListeners) listener(environmentId);
  const snoozes = await readStorageJson(SIDEBAR_SNOOZE_STORAGE_KEY);
  if (isRecord(snoozes) && isRecord(snoozes.entries)) {
    let changed = false;
    for (const [key, record] of Object.entries(snoozes.entries)) {
      if (isRecord(record) && record.environmentId === environmentId) {
        delete snoozes.entries[key];
        changed = true;
      }
    }
    if (changed) await Storage.setItem(SIDEBAR_SNOOZE_STORAGE_KEY, JSON.stringify(snoozes));
  }
  await clearDraftsForEnvironmentUnlocked(environmentId);
  await clearEnvironmentStorageUnlocked(environmentId);
  const selection = parseLastSelection(await readStorageJson(LAST_SELECTION_KEY));
  if (selection.environmentId === environmentId) {
    await Storage.setItem(
      LAST_SELECTION_KEY,
      JSON.stringify({ environmentId: null, projectId: null, threadId: null }),
    );
  }
}

export async function loadEnvironmentProfiles(): Promise<EnvironmentProfile[]> {
  return readEnvironmentProfiles();
}

export async function saveEnvironmentProfile(profile: EnvironmentProfile): Promise<void> {
  const parsed = parseEnvironmentProfile(profile);
  if (parsed === null) {
    throw new Error("Invalid environment profile.");
  }
  return enqueueMutation(async () => {
    const profiles = await readEnvironmentProfiles();
    await writeEnvironmentProfiles([...profiles, parsed]);
  });
}

/** Updates non-secret connection profile metadata without touching credentials or `sessionId`. */
export async function updateEnvironmentProfile(
  environmentId: EnvironmentId,
  patch: EnvironmentProfilePatch,
): Promise<EnvironmentProfile> {
  return enqueueMutation(async () => {
    const profiles = await readEnvironmentProfiles();
    const index = profiles.findIndex((entry) => entry.environmentId === environmentId);
    if (index === -1) {
      throw new Error(`Environment ${environmentId} is not saved.`);
    }
    const current = profiles[index]!;
    const serverPublicKey =
      "serverPublicKey" in patch ? patch.serverPublicKey : current.serverPublicKey;
    const updated = parseEnvironmentProfile({
      environmentId: current.environmentId,
      sessionId: current.sessionId,
      displayName: patch.displayName ?? current.displayName,
      routes: patch.routes ?? current.routes,
      ignoredRouteUrls: patch.ignoredRouteUrls ?? current.ignoredRouteUrls,
      host: current.host,
      port: current.port,
      useTls: current.useTls,
      maxRuntimeMode: patch.maxRuntimeMode ?? current.maxRuntimeMode,
      ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
    });
    if (updated === null) {
      throw new Error(`Invalid profile update for environment ${environmentId}.`);
    }
    const next = [...profiles];
    next[index] = updated;
    await writeEnvironmentProfiles(next);
    return updated;
  });
}

/**
 * Loads non-secret profiles from `Storage` and joins each with its credential
 * from `credentialStore`. Profiles with missing or mismatched `sessionId`
 * credentials are reported in `missingCredentialIds` instead of dropped.
 */
export async function loadEnvironmentRecordsWithCredential(
  credentialStore: CredentialStore,
): Promise<LoadedEnvironmentRecords> {
  const profiles = await readEnvironmentProfiles();
  const environments: SavedEnvironment[] = [];
  const missingCredentialIds: EnvironmentId[] = [];
  for (const profile of profiles) {
    let rawCredential: EnvironmentCredential | null;
    try {
      rawCredential = await credentialStore.get(profile.environmentId);
    } catch (error) {
      if (error instanceof CredentialStoreUnavailableError) {
        throw error;
      }
      console.warn(`Failed to read credential for environment ${profile.environmentId}.`);
      missingCredentialIds.push(profile.environmentId);
      continue;
    }
    const credential =
      rawCredential === null ? null : parseEnvironmentCredential(rawCredential);
    if (credential !== null && credential.sessionId === profile.sessionId) {
      environments.push(combineEnvironmentRecord(profile, credential));
    } else {
      missingCredentialIds.push(profile.environmentId);
    }
  }
  return { environments, profiles, missingCredentialIds };
}

/**
 * Persists credential in `credentialStore` and non-secret profile (without
 * `token`) in `Storage`. Rolls back the credential if the profile write fails.
 */
export async function saveEnvironmentWithCredential(
  environment: SavedEnvironment,
  credentialStore: CredentialStore,
): Promise<SavedEnvironment> {
  const profile = parseEnvironmentProfile(profileOfEnvironment(environment));
  const credential = parseEnvironmentCredential(credentialOfEnvironment(environment));
  if (profile === null) {
    throw new Error("Invalid environment profile.");
  }
  if (credential === null) {
    throw new Error(`Invalid credential for environment ${profile.environmentId}.`);
  }
  return enqueueMutation(() =>
    commitProfileAndCredentialUnlocked(profile, credential, credentialStore),
  );
}

/**
 * Rotates an existing environment's credential and updates its `sessionId` in
 * the profile without modifying host/port/TLS/displayName/maxRuntimeMode.
 */
export async function rotateEnvironmentCredential(
  environmentId: EnvironmentId,
  credential: EnvironmentCredential,
  credentialStore: CredentialStore,
): Promise<SavedEnvironment> {
  const parsedCredential = parseEnvironmentCredential(credential);
  if (parsedCredential === null) {
    throw new Error(`Invalid credential for environment ${environmentId}.`);
  }
  return enqueueMutation(async () => {
    const profiles = await readEnvironmentProfiles();
    const existing = profiles.find((entry) => entry.environmentId === environmentId);
    if (existing === undefined) {
      throw new Error(`Environment ${environmentId} is not saved.`);
    }
    const updatedProfile: EnvironmentProfile = {
      ...existing,
      sessionId: parsedCredential.sessionId,
    };
    return commitProfileAndCredentialUnlocked(
      updatedProfile,
      parsedCredential,
      credentialStore,
    );
  });
}

/**
 * Removes credential first (fail-closed against orphaned secrets), then removes
 * the profile, drafts, per-environment preferences, and matching selection.
 */
export async function removeEnvironmentWithCredential(
  environmentId: EnvironmentId,
  credentialStore: CredentialStore,
): Promise<void> {
  return enqueueMutation(async () => {
    await credentialStore.remove(environmentId);
    const profiles = await readEnvironmentProfiles();
    const next = profiles.filter((entry) => entry.environmentId !== environmentId);
    await writeEnvironmentProfiles(next);
    await cleanupEnvironmentLocalStateUnlocked(environmentId);
  });
}

async function readDrafts(): Promise<Record<string, string>> {
  return parseDrafts(await readStorageJson(DRAFTS_KEY));
}

async function writeDrafts(drafts: Record<string, string>): Promise<void> {
  await Storage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
}

export function recentModelsStorageKey(environmentId: EnvironmentId): string {
  return `${RECENT_MODELS_KEY_PREFIX}${environmentId}`;
}

export function projectModelsStorageKey(environmentId: EnvironmentId): string {
  return `${PROJECT_MODELS_KEY_PREFIX}${environmentId}`;
}

export function runtimeModeStorageKey(environmentId: EnvironmentId): string {
  return `${RUNTIME_MODE_KEY_PREFIX}${environmentId}`;
}

async function clearEnvironmentStorageUnlocked(environmentId: EnvironmentId): Promise<void> {
  await Promise.all([
    Storage.removeItem(recentModelsStorageKey(environmentId)),
    Storage.removeItem(modelPreferencesKey(environmentId)),
    Storage.removeItem(projectModelsStorageKey(environmentId)),
    Storage.removeItem(runtimeModeStorageKey(environmentId)),
  ]);
}

export async function clearEnvironmentStorage(environmentId: EnvironmentId): Promise<void> {
  return enqueueMutation(() => clearEnvironmentStorageUnlocked(environmentId));
}

export async function loadSavedEnvironments(): Promise<SavedEnvironment[]> {
  return (await loadEnvironmentRecordsWithCredential(plaintextCredentialStore)).environments;
}

export async function saveEnvironment(environment: SavedEnvironment): Promise<void> {
  await saveEnvironmentWithCredential(environment, plaintextCredentialStore);
}

export function readFileSession(key: string): Promise<string | null> {
  return mutationChain.then(() => Storage.getItem(key));
}

export function writeFileSession(key: string, value: string | null): Promise<void> {
  return enqueueMutation(() => value === null ? Storage.removeItem(key) : Storage.setItem(key, value));
}

async function clearDraftsForEnvironmentUnlocked(environmentId: EnvironmentId): Promise<void> {
  const drafts = await readDrafts();
  const prefix = draftPrefix(environmentId);
  const composerPrefixes = ["stash", "history", "selection", "queuedEdits"].map(
    kind => `cgear.composer.${kind}.${prefix}`,
  );
  composerPrefixes.push(`cgear.files.session.${prefix}`);
  const keys = await Storage.keys();
  await Promise.all(keys.filter(key => composerPrefixes.some(start => key.startsWith(start)))
    .map(key => Storage.removeItem(key)));
  let changed = false;
  for (const key of Object.keys(drafts)) {
    if (key.startsWith(prefix)) {
      delete drafts[key];
      changed = true;
    }
  }
  if (changed) {
    await writeDrafts(drafts);
  }
}

export async function removeEnvironment(environmentId: EnvironmentId): Promise<void> {
  await removeEnvironmentWithCredential(environmentId, plaintextCredentialStore);
}

export async function loadLastSelection(): Promise<LastSelection> {
  return parseLastSelection(await readStorageJson(LAST_SELECTION_KEY));
}

export async function saveLastSelection(selection: LastSelection): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(LAST_SELECTION_KEY, JSON.stringify(selection));
  });
}

export async function loadDrafts(): Promise<Record<string, string>> {
  return readDrafts();
}

export async function getDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<string> {
  const drafts = await readDrafts();
  return drafts[draftKey(environmentId, threadId)] ?? "";
}

/** Merges a patch of modified draft entries into the latest persisted drafts snapshot. */
export async function mergeDraftsSnapshot(
  patch: Readonly<Record<string, string>>,
): Promise<void> {
  const entries = Object.entries(patch);
  if (entries.length === 0) return;
  return enqueueMutation(async () => {
    const drafts = await readDrafts();
    for (const [key, text] of entries) {
      if (text === "") {
        delete drafts[key];
      } else {
        drafts[key] = text;
      }
    }
    await writeDrafts(drafts);
  });
}

export async function setDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  text: string,
): Promise<void> {
  return enqueueMutation(async () => {
    const drafts = await readDrafts();
    const key = draftKey(environmentId, threadId);
    if (text === "") {
      delete drafts[key];
    } else {
      drafts[key] = text;
    }
    await writeDrafts(drafts);
  });
}

export async function clearDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Promise<void> {
  return setDraft(environmentId, threadId, "");
}

export async function clearDraftsForEnvironment(environmentId: EnvironmentId): Promise<void> {
  return enqueueMutation(() => clearDraftsForEnvironmentUnlocked(environmentId));
}

// --- user preferences ------------------------------------------------------

export async function loadTheme(): Promise<ThemePreference> {
  return parseTheme(await readStorageJson(THEME_KEY));
}

export async function saveTheme(theme: ThemePreference): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(THEME_KEY, JSON.stringify(theme));
  });
}

export async function loadThemeStyle(): Promise<ThemeStyle> {
  const value = await readStorageJson(THEME_STYLE_KEY);
  return value === "cgear" || value === "clean" ? value : DEFAULT_THEME_STYLE;
}

export async function saveThemeStyle(style: ThemeStyle): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(THEME_STYLE_KEY, JSON.stringify(style));
  });
}

export async function loadFollowUpBehavior(): Promise<FollowUpBehavior> {
  const value = await readStorageJson(FOLLOW_UP_BEHAVIOR_KEY);
  return value === "steer" || value === "queue" ? value : DEFAULT_FOLLOW_UP_BEHAVIOR;
}

export async function saveFollowUpBehavior(mode: FollowUpBehavior): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(FOLLOW_UP_BEHAVIOR_KEY, JSON.stringify(mode));
  });
}

export async function loadCollapsedProjects(): Promise<Record<string, boolean>> {
  return parseCollapsedProjects(await readStorageJson(COLLAPSED_PROJECTS_KEY));
}

export async function saveCollapsedProjects(map: Record<string, boolean>): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify(map));
  });
}

/** Prepends a model usage record to an MRU list, deduping and capping at 8 entries. */
export function mergeRecentModelEntry(
  entries: readonly RecentModelEntry[],
  entry: RecentModelEntry,
): RecentModelEntry[] {
  const filtered = entries.filter(
    (existing) => !(existing.instanceId === entry.instanceId && existing.model === entry.model),
  );
  return normalizeRecentModels([entry, ...filtered]);
}

function modelPreferencesKey(environmentId: EnvironmentId): string {
  return `cgear.modelPreferences.${environmentId}`;
}

export async function loadModelPreferences(environmentId: EnvironmentId): Promise<ModelSelection[]> {
  const items = await readStorageJson(modelPreferencesKey(environmentId));
  if (!Array.isArray(items)) return [];
  return items.map(parseModelSelection).filter((item): item is ModelSelection => item !== null);
}

export function saveModelPreference(environmentId: EnvironmentId, selection: ModelSelection): Promise<void> {
  const snapshot = cloneModelSelection(selection);
  return enqueueMutation(async () => {
    const existing = await loadModelPreferences(environmentId);
    const other = existing.filter(item =>
      item.instanceId !== snapshot.instanceId || item.model !== snapshot.model);
    await Storage.setItem(modelPreferencesKey(environmentId), JSON.stringify([...other, snapshot]));
  });
}

export async function loadRecentModels(
  environmentId: EnvironmentId,
): Promise<RecentModelEntry[]> {
  return parseRecentModels(await readStorageJson(recentModelsStorageKey(environmentId)));
}

export async function recordRecentModel(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  model: string,
): Promise<RecentModelEntry[]> {
  return enqueueMutation(async () => {
    const key = recentModelsStorageKey(environmentId);
    const existing = parseRecentModels(await readStorageJson(key));
    const entry: RecentModelEntry = {
      instanceId,
      model,
      usedAt: new Date().toISOString(),
    };
    const next = mergeRecentModelEntry(existing, entry);
    await Storage.setItem(key, JSON.stringify(next));
    return next;
  });
}

export async function loadProjectModels(
  environmentId: EnvironmentId,
): Promise<Record<ProjectId, ModelSelection>> {
  return parseProjectModels(await readStorageJson(projectModelsStorageKey(environmentId)));
}

export async function loadLastModelForProject(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): Promise<ModelSelection | null> {
  const projects = await loadProjectModels(environmentId);
  return projects[projectId] ?? null;
}

export async function saveLastModelForProject(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  selection: ModelSelection,
): Promise<void> {
  return enqueueMutation(async () => {
    const key = projectModelsStorageKey(environmentId);
    const projects = parseProjectModels(await readStorageJson(key));
    projects[projectId] = cloneModelSelection(selection);
    await Storage.setItem(key, JSON.stringify(projects));
  });
}

export async function loadLastRuntimeMode(
  environmentId: EnvironmentId,
): Promise<RuntimeMode | null> {
  return parseRuntimeMode(await readStorageJson(runtimeModeStorageKey(environmentId)));
}

export async function saveLastRuntimeMode(
  environmentId: EnvironmentId,
  mode: RuntimeMode,
): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(runtimeModeStorageKey(environmentId), JSON.stringify(mode));
  });
}

/** Keys used by persisted client state; exported for diagnostics and tests. */
export const STORAGE_KEYS = {
  environments: ENVIRONMENTS_KEY,
  lastSelection: LAST_SELECTION_KEY,
  drafts: DRAFTS_KEY,
  theme: THEME_KEY,
  collapsedProjects: COLLAPSED_PROJECTS_KEY,
} as const;
