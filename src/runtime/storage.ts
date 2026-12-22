import { Storage } from "nsh";

import type {
  EnvironmentId,
  ProjectId,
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

const ENVIRONMENTS_KEY = "mmq.environments";
const LAST_SELECTION_KEY = "mmq.lastSelection";
const DRAFTS_KEY = "mmq.drafts";

const RUNTIME_MODES: ReadonlySet<string> = new Set<RuntimeMode>([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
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
    typeof displayName !== "string" ||
    typeof host !== "string" ||
    typeof port !== "number" ||
    !Number.isFinite(port) ||
    typeof useTls !== "boolean" ||
    typeof sessionId !== "string" ||
    typeof token !== "string" ||
    typeof maxRuntimeMode !== "string" ||
    !RUNTIME_MODES.has(maxRuntimeMode)
  ) {
    return null;
  }
  return {
    environmentId,
    displayName,
    host,
    port,
    useTls,
    sessionId,
    token,
    maxRuntimeMode: maxRuntimeMode as RuntimeMode,
  };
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
  return environments;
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

export async function loadSavedEnvironments(): Promise<SavedEnvironment[]> {
  return readSavedEnvironments();
}

export async function saveEnvironment(environment: SavedEnvironment): Promise<void> {
  return enqueueMutation(async () => {
    const environments = await readSavedEnvironments();
    const index = environments.findIndex(
      (entry) => entry.environmentId === environment.environmentId,
    );
    if (index === -1) {
      environments.push(environment);
    } else {
      environments[index] = environment;
    }
    await writeSavedEnvironments(environments);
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

/** Keys used by persisted client state; exported for diagnostics and tests. */
export const STORAGE_KEYS = {
  environments: ENVIRONMENTS_KEY,
  lastSelection: LAST_SELECTION_KEY,
  drafts: DRAFTS_KEY,
} as const;
