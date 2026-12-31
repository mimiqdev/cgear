import type { EnvironmentId, ProjectId, ServerSettings } from "../contracts";
import { isDeviceLocalSection, type SettingsSection } from "./settingsSearch";
import { ALL_MACHINES_SCOPE, type StorageScope } from "./storageSettingsLogic";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/SettingsScopeContext.tsx
// - apps/web/src/components/settings/settingsScope.ts
// - apps/web/src/components/settings/settingsScopeAxis.ts
// - apps/web/src/components/settings/SettingsScopeNotice.tsx
// - apps/web/src/components/settings/scopedSettings.ts

export const ALL_MACHINES_SCOPE_VALUE = ALL_MACHINES_SCOPE;
export const MIXED_SETTING_LABEL = "Mixed across selected servers";

export type SettingsScope =
  | { readonly kind: "all_machines" }
  | { readonly kind: "machine"; readonly environmentId: EnvironmentId }
  | {
      readonly kind: "project";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    };

export interface SettingsScopeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly displayName: string;
  readonly connected?: boolean;
}

export type EffectiveSettingsScope =
  | {
      readonly effectiveKind: "all_machines";
      readonly environmentId: EnvironmentId | null;
      readonly projectId: null;
      readonly fallbackNotice: null;
      readonly showAllMachinesOption: true;
    }
  | {
      readonly effectiveKind: "machine";
      readonly environmentId: EnvironmentId;
      readonly projectId: null;
      readonly fallbackNotice: string | null;
      readonly showAllMachinesOption: boolean;
    }
  | {
      readonly effectiveKind: "project";
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly fallbackNotice: null;
      readonly showAllMachinesOption: boolean;
    }
  | {
      readonly effectiveKind: "none";
      readonly environmentId: null;
      readonly projectId: null;
      readonly fallbackNotice: null;
      readonly showAllMachinesOption: false;
    };

/**
 * Sections that can operate across all connected servers.
 * Single-server-only sections fall back to one representative server with a notice.
 */
export function sectionSupportsAllMachines(section: SettingsSection): boolean {
  switch (section) {
    case "general":
    case "storage":
      return true;
    case "appearance":
    case "keybindings":
    case "app":
    case "paired-servers":
    case "providers":
    case "mcp":
    case "secrets":
    case "workers":
    case "projects":
    case "access":
    case "scheduler":
    case "diagnostics":
    case "usage":
      return false;
  }
}

/** Sections that honor a selected project scope. */
export function sectionSupportsProjectScope(section: SettingsSection): boolean {
  switch (section) {
    case "projects":
    case "general":
    case "scheduler":
      return true;
    case "appearance":
    case "keybindings":
    case "app":
    case "paired-servers":
    case "providers":
    case "mcp":
    case "secrets":
    case "workers":
    case "access":
    case "storage":
    case "usage":
    case "diagnostics":
      return false;
  }
}

function pickRepresentativeEnvironment(
  environments: readonly SettingsScopeEnvironment[],
  activeEnvironmentId: EnvironmentId | null,
): SettingsScopeEnvironment | null {
  if (environments.length === 0) return null;
  if (activeEnvironmentId !== null) {
    const activeConnected = environments.find(
      (env) => env.environmentId === activeEnvironmentId && env.connected !== false,
    );
    if (activeConnected) return activeConnected;
  }
  const connected = environments.find((env) => env.connected !== false);
  if (connected) return connected;
  if (activeEnvironmentId !== null) {
    const active = environments.find((env) => env.environmentId === activeEnvironmentId);
    if (active) return active;
  }
  return environments[0] ?? null;
}

export function singleMachineFallbackNotice(displayName: string): string {
  return `Showing ${displayName} — this section applies to one server at a time.`;
}

export function allMachinesSelectLabel(connectedCount: number): string {
  return `All servers (${connectedCount} connected)`;
}

export function resolveEffectiveSettingsScope(
  requestedScope: SettingsScope,
  section: SettingsSection,
  environments: readonly SettingsScopeEnvironment[],
  activeEnvironmentId: EnvironmentId | null,
): EffectiveSettingsScope {
  if (environments.length === 0) {
    return {
      effectiveKind: "none",
      environmentId: null,
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    };
  }

  // When only one environment is paired, resolve directly to it without All servers chrome.
  if (environments.length === 1) {
    const only = environments[0]!;
    if (
      requestedScope.kind === "project" &&
      requestedScope.environmentId === only.environmentId &&
      sectionSupportsProjectScope(section)
    ) {
      return {
        effectiveKind: "project",
        environmentId: only.environmentId,
        projectId: requestedScope.projectId,
        fallbackNotice: null,
        showAllMachinesOption: false,
      };
    }
    return {
      effectiveKind: "machine",
      environmentId: only.environmentId,
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    };
  }

  const representative = pickRepresentativeEnvironment(environments, activeEnvironmentId)!;
  const connectedCount = environments.filter((env) => env.connected !== false).length;
  const canShowAllServers = sectionSupportsAllMachines(section) && connectedCount >= 2;

  if (requestedScope.kind === "all_machines") {
    if (canShowAllServers) {
      return {
        effectiveKind: "all_machines",
        environmentId: representative.environmentId,
        projectId: null,
        fallbackNotice: null,
        showAllMachinesOption: true,
      };
    }
    return {
      effectiveKind: "machine",
      environmentId: representative.environmentId,
      projectId: null,
      fallbackNotice:
        isDeviceLocalSection(section) || sectionSupportsAllMachines(section)
          ? null
          : singleMachineFallbackNotice(representative.displayName),
      showAllMachinesOption: false,
    };
  }

  const requestedEnv = environments.find(
    (env) => env.environmentId === requestedScope.environmentId,
  );
  const targetEnv = requestedEnv ?? representative;

  if (
    requestedScope.kind === "project" &&
    requestedEnv !== undefined &&
    sectionSupportsProjectScope(section)
  ) {
    return {
      effectiveKind: "project",
      environmentId: targetEnv.environmentId,
      projectId: requestedScope.projectId,
      fallbackNotice: null,
      showAllMachinesOption: canShowAllServers,
    };
  }

  return {
    effectiveKind: "machine",
    environmentId: targetEnv.environmentId,
    projectId: null,
    fallbackNotice: null,
    showAllMachinesOption: canShowAllServers,
  };
}

export function initialSettingsScope(options: {
  readonly initialSection: SettingsSection | null;
  readonly initialProjectId: ProjectId | null;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly environments: readonly SettingsScopeEnvironment[];
}): SettingsScope {
  const { initialSection, initialProjectId, activeEnvironmentId, environments } = options;
  const hasEnv = (id: EnvironmentId | null): id is EnvironmentId =>
    id !== null && environments.some((env) => env.environmentId === id);

  if (initialProjectId !== null && hasEnv(activeEnvironmentId)) {
    return {
      kind: "project",
      environmentId: activeEnvironmentId,
      projectId: initialProjectId,
    };
  }

  if (environments.length === 1) {
    return {
      kind: "machine",
      environmentId: environments[0]!.environmentId,
    };
  }

  const connectedCount = environments.filter((env) => env.connected !== false).length;
  if (initialSection === "storage" && connectedCount > 1) {
    return { kind: "all_machines" };
  }

  if (hasEnv(activeEnvironmentId)) {
    return { kind: "machine", environmentId: activeEnvironmentId };
  }

  if (environments.length > 1) {
    return { kind: "all_machines" };
  }

  return { kind: "all_machines" };
}

export function environmentAxisSelectValue(
  requestedScope: SettingsScope,
  effectiveScope: EffectiveSettingsScope,
): string | null {
  if (effectiveScope.effectiveKind === "none") return null;
  if (!effectiveScope.showAllMachinesOption) return effectiveScope.environmentId;
  if (requestedScope.kind === "all_machines") return ALL_MACHINES_SCOPE_VALUE;
  return effectiveScope.environmentId;
}

export function scopeFromEnvironmentAxisValue(value: string): SettingsScope {
  if (value === ALL_MACHINES_SCOPE_VALUE) {
    return { kind: "all_machines" };
  }
  return { kind: "machine", environmentId: value };
}

export function scopeToStorageScope(scope: SettingsScope): StorageScope {
  if (scope.kind === "all_machines") return ALL_MACHINES_SCOPE;
  return scope.environmentId;
}

export function effectiveScopeToStorageScope(
  effectiveScope: EffectiveSettingsScope,
): StorageScope {
  if (effectiveScope.effectiveKind === "all_machines") return ALL_MACHINES_SCOPE;
  return effectiveScope.environmentId ?? ALL_MACHINES_SCOPE;
}

export function storageScopeToSettingsScope(scope: StorageScope): SettingsScope {
  if (scope === ALL_MACHINES_SCOPE) return { kind: "all_machines" };
  return { kind: "machine", environmentId: scope };
}

function normalizeSettingValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

function settingValuesEqual(a: unknown, b: unknown): boolean {
  const left = normalizeSettingValue(a);
  const right = normalizeSettingValue(b);
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => settingValuesEqual(item, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  for (const key of keys) {
    if (!settingValuesEqual(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

/**
 * Detects which ServerSettings keys differ across the provided environments.
 * Null/undefined entries (unloaded or offline environments) are skipped.
 * Optional nullable keys treat `undefined` and `null` as equivalent.
 */
export function computeMixedSettingKeys(
  settingsByEnv: Readonly<Record<string, ServerSettings | null | undefined>>,
): (keyof ServerSettings)[] {
  const entries = Object.values(settingsByEnv).filter(
    (entry): entry is ServerSettings => entry !== null && entry !== undefined,
  );
  if (entries.length < 2) return [];

  const keys = new Set<keyof ServerSettings>();
  for (const entry of entries) {
    for (const key of Object.keys(entry) as (keyof ServerSettings)[]) {
      keys.add(key);
    }
  }

  const first = entries[0]!;
  const mixed: (keyof ServerSettings)[] = [];
  for (const key of keys) {
    const baseline = first[key];
    if (entries.some((entry) => !settingValuesEqual(baseline, entry[key]))) {
      mixed.push(key);
    }
  }
  mixed.sort();
  return mixed;
}

export function hasMixedSettingKey(
  mixedKeys: readonly (keyof ServerSettings)[],
  key: keyof ServerSettings,
): boolean {
  return mixedKeys.includes(key);
}

export interface AllServersSettingsSyncStatus {
  readonly state: "loading" | "partial" | "synced" | "mixed";
  readonly loadedCount: number;
  readonly totalCount: number;
  readonly mixedKeys: (keyof ServerSettings)[];
}

/**
 * Computes sync/mixed status strictly across currently connected environments
 * whose latest read succeeded, ignoring offline and failed entries.
 */
export function computeAllServersSettingsSyncStatus(params: {
  readonly settingsByEnv: Readonly<Record<string, ServerSettings | null | undefined>>;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly loading: boolean;
  readonly failedEnvironmentIds?: ReadonlySet<EnvironmentId>;
}): AllServersSettingsSyncStatus {
  const connectedSettings: Record<string, ServerSettings> = {};
  let loadedCount = 0;
  let failedCount = 0;
  for (const envId of params.connectedEnvironmentIds) {
    if (params.failedEnvironmentIds?.has(envId)) {
      failedCount += 1;
      continue;
    }
    const entry = params.settingsByEnv[envId];
    if (entry !== null && entry !== undefined) {
      connectedSettings[envId] = entry;
      loadedCount += 1;
    }
  }
  const totalCount = params.connectedEnvironmentIds.length;
  const mixedKeys = computeMixedSettingKeys(connectedSettings);
  if (mixedKeys.length > 0) {
    return { state: "mixed", loadedCount, totalCount, mixedKeys };
  }
  if (loadedCount < totalCount) {
    return {
      state: params.loading && failedCount === 0 ? "loading" : "partial",
      loadedCount,
      totalCount,
      mixedKeys,
    };
  }
  return { state: "synced", loadedCount, totalCount, mixedKeys };
}
