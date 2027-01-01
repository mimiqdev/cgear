import type {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceDescriptor,
  ProviderSettingsEntry,
  ProviderStatus,
  ServerSettings,
} from "../../contracts";
import type { StatusMeta } from "../logic";

/**
 * Built-in provider instance IDs in display order.
 * Matches `crates/cgear-server/src/provider_config.rs`.
 */
export const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "pi",
  "codex",
  "antigravity",
  "claude",
];

const ACP_INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_ACP_INSTANCE_ID_LEN = 64;

export type ProviderEnvEditMode = "keep" | "replace" | "clear";

export type ProvidersConfigMap = Readonly<Record<string, ProviderSettingsEntry>>;

export type ProvidersUpdater = (
  current: ProvidersConfigMap,
) => Record<string, ProviderSettingsEntry>;

export interface ScopedProvidersState {
  readonly providersConfig: ProvidersConfigMap;
  readonly hasBaseline: boolean;
  readonly loadError: string | null;
  readonly canMutate: boolean;
}

/**
 * Resolves `ServerSettings.providers` strictly from the target environment's cached
 * settings map (never from a shared `settingsBase` fallback that could leak another machine).
 */
export function resolveScopedProvidersState(params: {
  environmentId: EnvironmentId | null;
  isAllMachinesScope: boolean;
  settingsByEnv: Readonly<Record<string, ServerSettings | null>>;
  settingsError: string | null;
  settingsLoading: boolean;
}): ScopedProvidersState {
  if (params.environmentId === null || params.isAllMachinesScope) {
    return {
      providersConfig: {},
      hasBaseline: false,
      loadError: null,
      canMutate: false,
    };
  }
  const cached = params.settingsByEnv[params.environmentId] ?? null;
  const hasBaseline = cached !== null;
  return {
    providersConfig: cached?.providers ?? {},
    hasBaseline,
    loadError: params.settingsError,
    canMutate: hasBaseline && params.settingsError === null && !params.settingsLoading,
  };
}

export function isBuiltinProviderId(instanceId: string): boolean {
  return BUILTIN_PROVIDER_IDS.includes(instanceId);
}

export function defaultDriverForBuiltin(instanceId: string): ProviderDriverKind {
  // driver-branch-ok: static mapping from built-in instanceId to its driver kind.
  switch (instanceId) {
    case "pi":
      return "pi";
    case "codex":
      return "codex";
    case "antigravity":
      return "antigravity";
    case "claude":
      return "claudeAgent";
    default:
      return "acp";
  }
}

export function defaultDisplayNameForBuiltin(instanceId: string): string {
  // driver-display-only: default display label for built-in provider instances.
  switch (instanceId) {
    case "pi":
      return "Pi";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "claude":
      return "Claude";
    default:
      return instanceId;
  }
}

export function defaultBinaryPlaceholder(instanceId: string): string {
  // driver-display-only: default executable placeholder for built-in provider forms.
  switch (instanceId) {
    case "pi":
      return "pi (auto-detected)";
    case "codex":
      return "codex (auto-detected)";
    case "antigravity":
      return "agy (auto-detected)";
    case "claude":
      return "claude (auto-detected)";
    default:
      return "/usr/local/bin/my-acp-agent";
  }
}

/**
 * Returns `true` when the provider driver exposes the `options.geminiDir` profile field.
 */
export function providerSupportsGeminiDir(driver: ProviderDriverKind): boolean {
  // driver-branch-ok: provider-specific CLI option schema (geminiDir applies only to Antigravity).
  return driver === "antigravity";
}

export interface UnifiedProviderRow {
  readonly instanceId: string;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isBuiltin: boolean;
  readonly isPersisted: boolean;
  readonly live: ProviderInstanceDescriptor | null;
  readonly config: ProviderSettingsEntry | null;
}

/**
 * Merges live registered provider descriptors with persisted `ServerSettings.providers`
 * into a single ordered list: built-ins first, then custom ACP instances sorted by ID.
 */
export function buildUnifiedProviderRows(
  liveProviders: readonly ProviderInstanceDescriptor[],
  providersConfig: ProvidersConfigMap,
): UnifiedProviderRow[] {
  const liveById = new Map<string, ProviderInstanceDescriptor>();
  for (const descriptor of liveProviders) {
    liveById.set(descriptor.instanceId, descriptor);
  }

  const allIds = new Set<string>();
  for (const id of BUILTIN_PROVIDER_IDS) {
    if (liveById.has(id) || Object.prototype.hasOwnProperty.call(providersConfig, id)) {
      allIds.add(id);
    }
  }
  for (const id of Object.keys(providersConfig)) {
    allIds.add(id);
  }
  for (const id of liveById.keys()) {
    allIds.add(id);
  }

  const sortedIds = [...allIds].sort((a, b) => {
    const aIdx = BUILTIN_PROVIDER_IDS.indexOf(a);
    const bIdx = BUILTIN_PROVIDER_IDS.indexOf(b);
    if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
    if (aIdx !== -1) return -1;
    if (bIdx !== -1) return 1;
    return a.localeCompare(b);
  });

  return sortedIds.map((instanceId) => {
    const live = liveById.get(instanceId) ?? null;
    const config = Object.prototype.hasOwnProperty.call(providersConfig, instanceId)
      ? providersConfig[instanceId]!
      : null;
    const isBuiltin = isBuiltinProviderId(instanceId);
    const driver = live?.driver ?? config?.driver ?? defaultDriverForBuiltin(instanceId);
    const displayName =
      config?.displayName?.trim() ||
      live?.displayName ||
      defaultDisplayNameForBuiltin(instanceId);
    const enabled = config?.enabled ?? live?.enabled ?? true;
    return {
      instanceId,
      driver,
      displayName,
      enabled,
      isBuiltin,
      isPersisted: config !== null,
      live,
      config,
    };
  });
}

export function providerStatusMeta(status: ProviderStatus): StatusMeta {
  switch (status.type) {
    case "ready":
      return { label: "Ready", tone: "success" };
    case "starting":
      return { label: "Starting", tone: "info" };
    case "unavailable":
      return { label: "Unavailable", tone: "warning" };
    case "error":
      return { label: "Error", tone: "danger" };
  }
}

export function providerStatusDetail(status: ProviderStatus): string | null {
  if (status.type === "unavailable") return status.reason;
  if (status.type === "error") return status.message;
  return null;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export interface ProviderDraft {
  instanceId: string;
  displayName: string;
  command: string;
  argsText: string;
  initialArgsText?: string;
  initialArgs?: readonly string[];
  defaultModel: string;
  geminiDir: string;
  enabled: boolean;
  envMode: ProviderEnvEditMode;
  envText: string;
}

export interface ProviderValidationErrors {
  instanceId?: string;
  displayName?: string;
  command?: string;
  argsText?: string;
  defaultModel?: string;
  geminiDir?: string;
  envText?: string;
}

export function createEmptyAddProviderDraft(): ProviderDraft {
  return {
    instanceId: "",
    displayName: "",
    command: "",
    argsText: "",
    defaultModel: "",
    geminiDir: "",
    enabled: true,
    envMode: "replace",
    envText: "",
  };
}

/**
 * Builds an inline card edit draft from a `UnifiedProviderRow`.
 * Never pre-populates `env` because `GET /api/settings` strips secrets;
 * defaults `envMode` to `"keep"` so saving omits `env` unless the user opts in.
 */
export function createProviderDraftFromRow(row: UnifiedProviderRow): ProviderDraft {
  const args = row.config?.args ?? [];
  const argsText = args.join("\n");
  return {
    instanceId: row.instanceId,
    displayName: row.config?.displayName ?? (row.isBuiltin ? "" : row.displayName),
    command: row.config?.command ?? "",
    argsText,
    initialArgsText: argsText,
    initialArgs: [...args],
    defaultModel: row.config?.defaultModel ?? "",
    geminiDir: row.config?.options?.geminiDir ?? "",
    enabled: row.enabled,
    envMode: "keep",
    envText: "",
  };
}

export function validateCustomInstanceId(
  raw: string,
  existingIds: readonly string[],
): string | null {
  const id = raw.trim();
  if (id === "") {
    return "Instance ID is required.";
  }
  if (id.length > MAX_ACP_INSTANCE_ID_LEN) {
    return `Instance ID must be at most ${MAX_ACP_INSTANCE_ID_LEN} characters.`;
  }
  if (!ACP_INSTANCE_ID_RE.test(id)) {
    return "Start with a letter or digit; use only ASCII letters, digits, '-' or '_'.";
  }
  if (isBuiltinProviderId(id)) {
    return `Instance ID "${id}" collides with a built-in provider.`;
  }
  if (existingIds.some((existing) => existing.trim() === id)) {
    return `A provider with instance ID "${id}" already exists.`;
  }
  return null;
}

export function parseProviderArgsText(raw: string): { args: string[]; error: string | null } {
  const args: string[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "") continue;
    if (trimmed.includes("\0")) {
      return { args: [], error: `Argument on line ${i + 1} must not contain NUL bytes.` };
    }
    args.push(trimmed);
  }
  return { args, error: null };
}

export function parseProviderEnvLines(
  raw: string,
): { env: Record<string, string>; error: string | null } {
  const env: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) {
      return { env: {}, error: `Line ${i + 1}: expected KEY=VALUE format.` };
    }
    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1);
    if (key === "") {
      return { env: {}, error: `Line ${i + 1}: environment variable key cannot be empty.` };
    }
    if (/\s/.test(key) || hasControlChar(key)) {
      return { env: {}, error: `Line ${i + 1}: invalid environment variable key "${key}".` };
    }
    if (value.includes("\0")) {
      return { env: {}, error: `Line ${i + 1}: value for "${key}" must not contain NUL bytes.` };
    }
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      return { env: {}, error: `Line ${i + 1}: duplicate environment variable "${key}".` };
    }
    env[key] = value;
  }
  return { env, error: null };
}

export function validateProviderDraft(
  draft: ProviderDraft,
  params: {
    mode: "add" | "edit";
    isBuiltin: boolean;
    supportsGeminiDir: boolean;
    existingIds?: readonly string[];
  },
): {
  errors: ProviderValidationErrors;
  parsedArgs: string[];
  parsedEnv: Record<string, string> | null;
} {
  const errors: ProviderValidationErrors = {};

  if (params.mode === "add") {
    const idErr = validateCustomInstanceId(draft.instanceId, params.existingIds ?? []);
    if (idErr !== null) errors.instanceId = idErr;
  }

  const displayName = draft.displayName.trim();
  if (!params.isBuiltin) {
    if (displayName === "") {
      errors.displayName = "Display name is required.";
    } else if (hasControlChar(displayName)) {
      errors.displayName = "Display name must not contain control characters.";
    }
  } else if (displayName !== "" && hasControlChar(displayName)) {
    errors.displayName = "Display name must not contain control characters.";
  }

  const command = draft.command.trim();
  if (!params.isBuiltin && command === "") {
    errors.command = "Command path or executable name is required.";
  } else if (command !== "") {
    if (hasControlChar(command)) {
      errors.command = "Command must not contain control characters.";
    } else if (command.startsWith("-")) {
      errors.command = "Command must not start with '-'.";
    }
  }

  let parsedArgs: string[];
  if (
    params.mode === "edit" &&
    draft.initialArgs !== undefined &&
    draft.initialArgsText !== undefined &&
    draft.argsText === draft.initialArgsText
  ) {
    parsedArgs = [...draft.initialArgs];
  } else {
    const parsed = parseProviderArgsText(draft.argsText);
    if (parsed.error !== null) errors.argsText = parsed.error;
    parsedArgs = parsed.args;
  }

  if (draft.defaultModel.includes("\0")) {
    errors.defaultModel = "Default model must not contain NUL bytes.";
  }

  if (params.supportsGeminiDir && draft.geminiDir !== "" && hasControlChar(draft.geminiDir)) {
    errors.geminiDir = "Gemini directory must not contain control characters.";
  }

  let parsedEnv: Record<string, string> | null = null;
  if (draft.envMode === "replace") {
    const parsed = parseProviderEnvLines(draft.envText);
    if (parsed.error !== null) {
      errors.envText = parsed.error;
    } else {
      parsedEnv = parsed.env;
    }
  }

  return { errors, parsedArgs, parsedEnv };
}

/**
 * Constructs a `ProviderSettingsEntry` for `PUT /api/settings`.
 * - Edit + `"keep"`: omits `env` so the server preserves stored secrets.
 * - Edit + `"clear"`: sets `env: {}` so the server clears stored secrets.
 * - Edit + `"replace"`: sets `env` to the parsed map.
 * - Add: omits `env` when empty; sets `env` when non-empty.
 */
export function buildProviderSettingsEntry(
  draft: ProviderDraft,
  params: {
    driver: ProviderDriverKind;
    mode: "add" | "edit";
    parsedArgs: string[];
    parsedEnv: Record<string, string> | null;
  },
): ProviderSettingsEntry {
  const displayName = draft.displayName.trim();
  const command = draft.command.trim();
  const defaultModel = draft.defaultModel.trim();
  const geminiDir = draft.geminiDir.trim();

  const entry: ProviderSettingsEntry = {
    driver: params.driver,
    enabled: draft.enabled,
    displayName: displayName === "" ? null : displayName,
    command: command === "" ? null : command,
    args: params.parsedArgs,
    defaultModel: defaultModel === "" ? null : defaultModel,
  };

  if (providerSupportsGeminiDir(params.driver) && geminiDir !== "") {
    entry.options = { geminiDir };
  }

  if (params.mode === "edit") {
    if (draft.envMode === "clear") {
      entry.env = {};
    } else if (draft.envMode === "replace") {
      entry.env = params.parsedEnv ?? {};
    }
    return entry;
  }

  if (params.parsedEnv !== null && Object.keys(params.parsedEnv).length > 0) {
    entry.env = params.parsedEnv;
  }
  return entry;
}

export interface ProviderCardDraftSyncState {
  readonly environmentId: EnvironmentId | null;
  readonly settingsLoaded: boolean;
  readonly expanded: boolean;
}

/**
 * Determines when an inline provider card draft must reset to avoid leaking
 * secrets/edits across environments or letting an unloaded blank draft clobber
 * the first loaded settings baseline.
 */
export function shouldResetProviderCardDraft(
  prev: ProviderCardDraftSyncState | null,
  next: ProviderCardDraftSyncState,
): boolean {
  if (prev === null) return true;
  if (prev.environmentId !== next.environmentId) return true;
  if (!prev.settingsLoaded && next.settingsLoaded) return true;
  if (!prev.expanded && next.expanded) return true;
  return false;
}

export function buildProvidersMapForUpsert(
  current: ProvidersConfigMap,
  instanceId: string,
  entry: ProviderSettingsEntry,
  options?: { readonly preserveEnabled?: boolean },
): Record<string, ProviderSettingsEntry> {
  const existing = current[instanceId];
  const resolvedEntry: ProviderSettingsEntry =
    options?.preserveEnabled && existing
      ? { ...entry, enabled: existing.enabled }
      : entry;
  return {
    ...current,
    [instanceId]: resolvedEntry,
  };
}

export function buildProvidersMapForToggle(
  current: ProvidersConfigMap,
  row: Pick<UnifiedProviderRow, "instanceId" | "driver">,
  enabled: boolean,
): Record<string, ProviderSettingsEntry> {
  const existing = current[row.instanceId];
  const nextEntry: ProviderSettingsEntry = existing
    ? { ...existing, enabled }
    : { driver: row.driver, enabled };
  return {
    ...current,
    [row.instanceId]: nextEntry,
  };
}

export function buildProvidersMapForDelete(
  current: ProvidersConfigMap,
  instanceId: string,
): Record<string, ProviderSettingsEntry> {
  const next: Record<string, ProviderSettingsEntry> = { ...current };
  delete next[instanceId];
  return next;
}

export function formatProviderCommandPreview(row: UnifiedProviderRow): string | null {
  const cmd = row.config?.command?.trim();
  if (!cmd) return null;
  const args = row.config?.args ?? [];
  return args.length === 0 ? cmd : `${cmd} ${args.join(" ")}`;
}

export function hasValidationErrors(errors: ProviderValidationErrors): boolean {
  return Object.values(errors).some((msg) => msg !== undefined);
}
