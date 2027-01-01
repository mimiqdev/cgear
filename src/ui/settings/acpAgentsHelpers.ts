import type { AcpAgentConfig, EnvironmentId, ProviderStatus, ServerSettings } from "../../contracts";
import type { StatusMeta } from "../logic";

/**
 * Built-in provider instance IDs that custom ACP agents cannot collide with.
 * Matches `crates/cgear-server/src/acp_registry.rs`.
 */
export const RESERVED_ACP_INSTANCE_IDS: readonly string[] = [
  "pi",
  "codex",
  "antigravity",
  "claude",
];

const ACP_INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_ACP_INSTANCE_ID_LEN = 64;

export type AcpEnvEditMode = "keep" | "replace" | "clear";

export type AcpAgentsUpdater = (currentAgents: readonly AcpAgentConfig[]) => AcpAgentConfig[];

export interface ScopedAcpAgentsState {
  readonly acpAgents: readonly AcpAgentConfig[];
  readonly hasBaseline: boolean;
  readonly loadError: string | null;
  readonly canMutate: boolean;
}

/**
 * Resolves ACP agents strictly from the target environment's cached settings map
 * (never from a shared `settingsBase` fallback that could leak another machine's agents).
 */
export function resolveScopedAcpAgentsState(params: {
  environmentId: EnvironmentId | null;
  isAllMachinesScope: boolean;
  settingsByEnv: Readonly<Record<string, ServerSettings | null>>;
  settingsError: string | null;
  settingsLoading: boolean;
}): ScopedAcpAgentsState {
  if (params.environmentId === null || params.isAllMachinesScope) {
    return {
      acpAgents: [],
      hasBaseline: false,
      loadError: null,
      canMutate: false,
    };
  }
  const cached = params.settingsByEnv[params.environmentId] ?? null;
  const hasBaseline = cached !== null;
  return {
    acpAgents: cached?.acpAgents ?? [],
    hasBaseline,
    loadError: params.settingsError,
    canMutate: hasBaseline && params.settingsError === null && !params.settingsLoading,
  };
}

export interface AcpAgentDraft {
  instanceId: string;
  displayName: string;
  command: string;
  argsText: string;
  initialArgsText?: string;
  initialArgs?: readonly string[];
  defaultModel: string;
  enabled: boolean;
  envMode: AcpEnvEditMode;
  envText: string;
}

export interface AcpAgentValidationErrors {
  instanceId?: string;
  displayName?: string;
  command?: string;
  argsText?: string;
  defaultModel?: string;
  envText?: string;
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

export function createEmptyAcpAgentDraft(): AcpAgentDraft {
  return {
    instanceId: "",
    displayName: "",
    command: "",
    argsText: "",
    defaultModel: "",
    enabled: true,
    envMode: "replace",
    envText: "",
  };
}

/**
 * Builds an edit draft from a redacted `AcpAgentConfig`.
 * Never pre-populates `env` because `GET /api/settings` strips secrets;
 * defaults `envMode` to `"keep"` so saving omits `env` unless the user opts in.
 */
export function createAcpAgentDraftFromConfig(agent: AcpAgentConfig): AcpAgentDraft {
  const argsText = agent.args.join("\n");
  return {
    instanceId: agent.instanceId,
    displayName: agent.displayName,
    command: agent.command,
    argsText,
    initialArgsText: argsText,
    initialArgs: [...agent.args],
    defaultModel: agent.defaultModel ?? "",
    enabled: agent.enabled,
    envMode: "keep",
    envText: "",
  };
}

export function validateAcpInstanceId(
  raw: string,
  existingIds: readonly string[],
  mode: "add" | "edit",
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
  if (RESERVED_ACP_INSTANCE_IDS.includes(id)) {
    return `Instance ID "${id}" collides with a built-in provider.`;
  }
  if (mode === "add" && existingIds.some((existing) => existing.trim() === id)) {
    return `An ACP agent with instance ID "${id}" already exists.`;
  }
  return null;
}

export function parseAcpArgsText(raw: string): { args: string[]; error: string | null } {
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

export function parseAcpEnvLines(
  raw: string,
): { env: Record<string, string>; error: string | null } {
  const env: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) {
      return {
        env: {},
        error: `Line ${i + 1}: expected KEY=VALUE format.`,
      };
    }
    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1);
    if (key === "") {
      return {
        env: {},
        error: `Line ${i + 1}: environment variable key cannot be empty.`,
      };
    }
    if (/\s/.test(key) || hasControlChar(key)) {
      return {
        env: {},
        error: `Line ${i + 1}: invalid environment variable key "${key}".`,
      };
    }
    if (value.includes("\0")) {
      return {
        env: {},
        error: `Line ${i + 1}: value for "${key}" must not contain NUL bytes.`,
      };
    }
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      return {
        env: {},
        error: `Line ${i + 1}: duplicate environment variable "${key}".`,
      };
    }
    env[key] = value;
  }
  return { env, error: null };
}

export function validateAcpAgentDraft(
  draft: AcpAgentDraft,
  existingAgents: readonly AcpAgentConfig[],
  mode: "add" | "edit",
): {
  errors: AcpAgentValidationErrors;
  parsedArgs: string[];
  parsedEnv: Record<string, string> | null;
} {
  const errors: AcpAgentValidationErrors = {};
  const existingIds = existingAgents.map((agent) => agent.instanceId);

  const idErr = validateAcpInstanceId(draft.instanceId, existingIds, mode);
  if (idErr !== null) errors.instanceId = idErr;

  const displayName = draft.displayName.trim();
  if (displayName === "") {
    errors.displayName = "Display name is required.";
  } else if (hasControlChar(displayName)) {
    errors.displayName = "Display name must not contain control characters.";
  }

  const command = draft.command.trim();
  if (command === "") {
    errors.command = "Command path or executable name is required.";
  } else if (hasControlChar(command)) {
    errors.command = "Command must not contain control characters.";
  } else if (command.startsWith("-")) {
    errors.command = "Command must not start with '-'.";
  }

  let parsedArgs: string[];
  if (
    mode === "edit" &&
    draft.initialArgs !== undefined &&
    draft.initialArgsText !== undefined &&
    draft.argsText === draft.initialArgsText
  ) {
    parsedArgs = [...draft.initialArgs];
  } else {
    const parsed = parseAcpArgsText(draft.argsText);
    if (parsed.error !== null) errors.argsText = parsed.error;
    parsedArgs = parsed.args;
  }

  if (draft.defaultModel.includes("\0")) {
    errors.defaultModel = "Default model must not contain NUL bytes.";
  }

  let parsedEnv: Record<string, string> | null = null;
  if (draft.envMode === "replace") {
    const parsed = parseAcpEnvLines(draft.envText);
    if (parsed.error !== null) {
      errors.envText = parsed.error;
    } else {
      parsedEnv = parsed.env;
    }
  }

  return { errors, parsedArgs, parsedEnv };
}

/**
 * Constructs an `AcpAgentConfig` for `PUT /api/settings`.
 * - Edit + `"keep"`: omits `env` so the server preserves stored secrets.
 * - Edit + `"clear"`: sets `env: {}` so the server clears stored secrets.
 * - Edit + `"replace"`: sets `env` to the parsed map.
 * - Add: omits `env` when empty; sets `env` when non-empty.
 */
export function buildAcpAgentConfig(
  draft: AcpAgentDraft,
  mode: "add" | "edit",
  parsedArgs: string[],
  parsedEnv: Record<string, string> | null,
): AcpAgentConfig {
  const defaultModel = draft.defaultModel.trim();
  const base: AcpAgentConfig = {
    instanceId: draft.instanceId.trim(),
    displayName: draft.displayName.trim(),
    command: draft.command.trim(),
    args: parsedArgs,
    defaultModel: defaultModel === "" ? null : defaultModel,
    enabled: draft.enabled,
  };

  if (mode === "edit") {
    if (draft.envMode === "clear") {
      base.env = {};
    } else if (draft.envMode === "replace") {
      base.env = parsedEnv ?? {};
    }
    return base;
  }

  if (parsedEnv !== null && Object.keys(parsedEnv).length > 0) {
    base.env = parsedEnv;
  }
  return base;
}

export function buildAcpAgentListForUpsert(
  agents: readonly AcpAgentConfig[],
  next: AcpAgentConfig,
  mode: "add" | "edit",
): AcpAgentConfig[] {
  if (mode === "edit") {
    return agents.map((agent) =>
      agent.instanceId === next.instanceId ? next : agent,
    );
  }
  return [...agents, next];
}

export function buildAcpAgentListForToggle(
  agents: readonly AcpAgentConfig[],
  instanceId: string,
  enabled: boolean,
): AcpAgentConfig[] {
  return agents.map((agent) =>
    agent.instanceId === instanceId ? { ...agent, enabled } : agent,
  );
}

export function buildAcpAgentListForDelete(
  agents: readonly AcpAgentConfig[],
  instanceId: string,
): AcpAgentConfig[] {
  return agents.filter((agent) => agent.instanceId !== instanceId);
}

export function formatAcpCommandPreview(agent: AcpAgentConfig): string {
  if (agent.args.length === 0) return agent.command;
  return `${agent.command} ${agent.args.join(" ")}`;
}

export function hasValidationErrors(errors: AcpAgentValidationErrors): boolean {
  return Object.values(errors).some((msg) => msg !== undefined);
}
