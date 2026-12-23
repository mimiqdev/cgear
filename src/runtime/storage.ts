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

/** Direct-IP client-side environment record (no T3 Connect / cloud fields). */
export interface SavedEnvironment {
  environmentId: EnvironmentId;
  displayName: string;
  host: string;
  port: number;
  useTls: boolean;
  sessionId: SessionId;
  token: string;
  maxRuntimeMode: RuntimeMode;
}

export interface LastSelection {
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  threadId: ThreadId | null;
}

export type ThemePreference = "system" | "dark" | "light";

export interface RecentModelEntry {
  instanceId: ProviderInstanceId;
  model: string;
  usedAt: IsoDateTime;
}

const ENVIRONMENTS_KEY = "cgear.environments";
const LAST_SELECTION_KEY = "cgear.lastSelection";
const DRAFTS_KEY = "cgear.drafts";
const THEME_KEY = "cgear.theme";
const COLLAPSED_PROJECTS_KEY = "cgear.collapsedProjects";
const NOTIFICATIONS_ENABLED_KEY = "cgear.notificationsEnabled";
const RECENT_MODELS_KEY_PREFIX = "cgear.recentModels.";
const PROJECT_MODELS_KEY_PREFIX = "cgear.projectModels.";
const RUNTIME_MODE_KEY_PREFIX = "cgear.runtimeMode.";

export const MAX_RECENT_MODELS = 8;
export const DEFAULT_THEME: ThemePreference = "system";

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

export function draftKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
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

function parseSavedEnvironment(value: unknown): SavedEnvironment | null {
  if (!isRecord(value)) return null;
  const {
    environmentId,
    displayName,
    host,
    port,
    useTls,
    sessionId,
    token,
    maxRuntimeMode,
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
    typeof token !== "string" ||
    typeof maxRuntimeMode !== "string" ||
    !RUNTIME_MODES.has(maxRuntimeMode)
  ) {
    return null;
  }
  return {
    environmentId,
    displayName,
    host: host.trim(),
    port,
    useTls,
    sessionId,
    token,
    maxRuntimeMode: maxRuntimeMode as RuntimeMode,
  };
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

function parseNotificationsEnabled(value: unknown): boolean {
  return value === true;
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

async function readSavedEnvironments(): Promise<SavedEnvironment[]> {
  const parsed = await readStorageJson(ENVIRONMENTS_KEY);
  if (!Array.isArray(parsed)) return [];
  const environments: SavedEnvironment[] = [];
  for (const entry of parsed) {
    const saved = parseSavedEnvironment(entry);
    if (saved !== null) environments.push(saved);
  }
  return dedupeSavedEnvironments(environments);
}

async function writeSavedEnvironments(environments: SavedEnvironment[]): Promise<void> {
  await Storage.setItem(ENVIRONMENTS_KEY, JSON.stringify(environments));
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
    Storage.removeItem(projectModelsStorageKey(environmentId)),
    Storage.removeItem(runtimeModeStorageKey(environmentId)),
  ]);
}

export async function clearEnvironmentStorage(environmentId: EnvironmentId): Promise<void> {
  return enqueueMutation(() => clearEnvironmentStorageUnlocked(environmentId));
}

export async function loadSavedEnvironments(): Promise<SavedEnvironment[]> {
  return readSavedEnvironments();
}

export async function saveEnvironment(environment: SavedEnvironment): Promise<void> {
  return enqueueMutation(async () => {
    const environments = await readSavedEnvironments();
    const next = dedupeSavedEnvironments([...environments, environment]);
    await writeSavedEnvironments(next);
  });
}

async function clearDraftsForEnvironmentUnlocked(environmentId: EnvironmentId): Promise<void> {
  const drafts = await readDrafts();
  const prefix = `${environmentId}:`;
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
  return enqueueMutation(async () => {
    const environments = await readSavedEnvironments();
    const next = environments.filter((entry) => entry.environmentId !== environmentId);
    await writeSavedEnvironments(next);
    await clearDraftsForEnvironmentUnlocked(environmentId);
    await clearEnvironmentStorageUnlocked(environmentId);
    const selection = parseLastSelection(await readStorageJson(LAST_SELECTION_KEY));
    if (selection.environmentId === environmentId) {
      await Storage.setItem(
        LAST_SELECTION_KEY,
        JSON.stringify({ environmentId: null, projectId: null, threadId: null }),
      );
    }
  });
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

export async function loadCollapsedProjects(): Promise<Record<string, boolean>> {
  return parseCollapsedProjects(await readStorageJson(COLLAPSED_PROJECTS_KEY));
}

export async function saveCollapsedProjects(map: Record<string, boolean>): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify(map));
  });
}

export async function loadNotificationsEnabled(): Promise<boolean> {
  return parseNotificationsEnabled(await readStorageJson(NOTIFICATIONS_ENABLED_KEY));
}

export async function saveNotificationsEnabled(enabled: boolean): Promise<void> {
  return enqueueMutation(async () => {
    await Storage.setItem(NOTIFICATIONS_ENABLED_KEY, JSON.stringify(enabled));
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
  notificationsEnabled: NOTIFICATIONS_ENABLED_KEY,
} as const;
