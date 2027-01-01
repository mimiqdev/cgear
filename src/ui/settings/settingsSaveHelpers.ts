import type { EnvironmentId, ServerSettings } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { describeError } from "../logic";

export const DEFAULT_SERVER_SETTINGS: ServerSettings = {
  defaultRuntimeMode: "approval-required",
  defaultWorkspaceMode: "shared",
  defaultWorkspaceBackend: "git-worktree",
  orchestratorMode: "v1",
  autoTitleEnabled: true,
  keepAwakeWhileAgentsWork: true,
  continueThreadsAfterServerUpdate: true,
  allowPeerClientPairing: true,
  automaticGitFetchInterval: 30_000,
  layerfsBin: null,
  layerfsRoot: null,
  layerfsIdleUnmountMinutes: 45,
  customInstructions: null,
  autoCompactThresholdTokens: null,
  autoCompactIdleMinutes: null,
};

export function normalizeOptionalString(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export interface MultiMachineSaveResult {
  readonly savedByEnv: ReadonlyArray<{
    readonly targetId: EnvironmentId;
    readonly saved: ServerSettings;
  }>;
  readonly failures: readonly string[];
  readonly total: number;
}

export function createSettingsWriteQueue() {
  let queue: Promise<void> = Promise.resolve();
  return (task: () => Promise<void>): Promise<void> => {
    const next = queue.then(task, task);
    queue = next;
    return next;
  };
}

export interface SettingsEpochTracker {
  readonly bumpEnv: (envId: EnvironmentId) => number;
  readonly bumpMany: (envIds: readonly EnvironmentId[]) => number;
  readonly capture: (envIds: readonly EnvironmentId[]) => Map<EnvironmentId, number>;
  readonly epochOf: (envId: EnvironmentId) => number;
  readonly canApplyRead: (envId: EnvironmentId, capturedEpoch: number) => boolean;
}

/**
 * Tracks a monotonically increasing epoch per environment, bumped on every save
 * start and completion so earlier in-flight reads cannot overwrite newer saves.
 */
export function createSettingsEpochTracker(): SettingsEpochTracker {
  let counter = 0;
  const envEpochs = new Map<EnvironmentId, number>();

  return {
    bumpEnv: (envId) => {
      const next = ++counter;
      envEpochs.set(envId, next);
      return next;
    },
    bumpMany: (envIds) => {
      const next = ++counter;
      for (const envId of envIds) {
        envEpochs.set(envId, next);
      }
      return next;
    },
    capture: (envIds) => {
      const snapshot = new Map<EnvironmentId, number>();
      for (const envId of envIds) {
        snapshot.set(envId, envEpochs.get(envId) ?? 0);
      }
      return snapshot;
    },
    epochOf: (envId) => envEpochs.get(envId) ?? 0,
    canApplyRead: (envId, capturedEpoch) => (envEpochs.get(envId) ?? 0) === capturedEpoch,
  };
}

export interface BulkSettingsReadResult {
  readonly applied: Readonly<Record<string, ServerSettings>>;
  readonly succeededIds: readonly EnvironmentId[];
  readonly failedIds: readonly EnvironmentId[];
  readonly staleIds: readonly EnvironmentId[];
}

export async function loadSettingsAcrossMachines(params: {
  registry: Pick<ClientRegistry, "getServerSettings">;
  targets: readonly EnvironmentId[];
  epochs: SettingsEpochTracker;
}): Promise<BulkSettingsReadResult> {
  const captured = params.epochs.capture(params.targets);
  const settled = await Promise.allSettled(
    params.targets.map(async (targetId) => ({
      targetId,
      settings: await params.registry.getServerSettings(targetId),
    })),
  );

  const applied: Record<string, ServerSettings> = {};
  const succeededIds: EnvironmentId[] = [];
  const failedIds: EnvironmentId[] = [];
  const staleIds: EnvironmentId[] = [];
  for (let i = 0; i < settled.length; i++) {
    const targetId = params.targets[i]!;
    const result = settled[i]!;
    if (!params.epochs.canApplyRead(targetId, captured.get(targetId) ?? 0)) {
      staleIds.push(targetId);
      continue;
    }
    if (result.status === "fulfilled") {
      applied[targetId] = result.value.settings;
      succeededIds.push(targetId);
    } else {
      failedIds.push(targetId);
    }
  }
  return { applied, succeededIds, failedIds, staleIds };
}

export async function resolveEnvironmentSettingsBaseline(params: {
  registry: Pick<ClientRegistry, "getServerSettings">;
  environmentId: EnvironmentId;
  settingsByEnv: Readonly<Record<string, ServerSettings | null>>;
  activeBaseline: ServerSettings;
  isActiveEnvironment: boolean;
}): Promise<ServerSettings> {
  const cached = params.settingsByEnv[params.environmentId];
  if (cached) return cached;
  if (params.isActiveEnvironment) return params.activeBaseline;
  return params.registry.getServerSettings(params.environmentId);
}

function mergeSettingsPatchForSave(
  baseline: ServerSettings,
  patch: Partial<ServerSettings>,
): ServerSettings {
  const payload: ServerSettings = { ...baseline, ...patch };
  // Never resend cached or default `providers` on unrelated saves so server-side
  // provider configs and write-only secrets are never overwritten or erased.
  if (!Object.prototype.hasOwnProperty.call(patch, "providers")) {
    delete payload.providers;
  }
  return payload;
}

export async function saveSettingsPatchAcrossMachines(params: {
  registry: Pick<ClientRegistry, "getServerSettings" | "saveServerSettings">;
  targets: readonly EnvironmentId[];
  baselineByEnv: Readonly<Record<string, ServerSettings | null>>;
  patch: Partial<ServerSettings>;
}): Promise<MultiMachineSaveResult> {
  const settled = await Promise.allSettled(
    params.targets.map(async (targetId) => {
      const baseline =
        params.baselineByEnv[targetId] ??
        (await params.registry.getServerSettings(targetId));
      const saved = await params.registry.saveServerSettings(
        targetId,
        mergeSettingsPatchForSave(baseline, params.patch),
      );
      return { targetId, saved };
    }),
  );

  const savedByEnv: Array<{ targetId: EnvironmentId; saved: ServerSettings }> = [];
  const failures: string[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") {
      savedByEnv.push(result.value);
    } else {
      failures.push(describeError(result.reason));
    }
  }
  return { savedByEnv, failures, total: settled.length };
}

export async function saveSettingsPatchOnEnvironment(params: {
  registry: Pick<ClientRegistry, "saveServerSettings">;
  environmentId: EnvironmentId;
  baseline: ServerSettings;
  patch: Partial<ServerSettings>;
}): Promise<ServerSettings> {
  return params.registry.saveServerSettings(
    params.environmentId,
    mergeSettingsPatchForSave(params.baseline, params.patch),
  );
}

export function enqueueSingleEnvironmentSettingsSave(params: {
  enqueue: (task: () => Promise<void>) => Promise<void>;
  epochs: SettingsEpochTracker;
  registry: Pick<ClientRegistry, "saveServerSettings">;
  environmentId: EnvironmentId;
  getSettingsByEnv: () => Readonly<Record<string, ServerSettings | null>>;
  getLoadError?: () => string | null;
  patch: Partial<ServerSettings> | ((baseline: ServerSettings) => Partial<ServerSettings>);
  onSaved: (saved: ServerSettings) => void;
}): Promise<ServerSettings | null> {
  return new Promise((resolve, reject) => {
    void params.enqueue(async () => {
      try {
        const loadError = params.getLoadError?.() ?? null;
        if (loadError !== null) {
          throw new Error(
            `Settings for this machine failed to load (${loadError}). Reload settings before saving.`,
          );
        }
        const baseline = params.getSettingsByEnv()[params.environmentId];
        if (!baseline) {
          throw new Error(
            "Settings for this machine are not loaded yet. Reload settings before saving.",
          );
        }
        params.epochs.bumpEnv(params.environmentId);
        const resolvedPatch =
          typeof params.patch === "function" ? params.patch(baseline) : params.patch;
        const saved = await saveSettingsPatchOnEnvironment({
          registry: params.registry,
          environmentId: params.environmentId,
          baseline,
          patch: resolvedPatch,
        });
        params.onSaved(saved);
        resolve(saved);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export function shouldApplySettingsSaveToForm(params: {
  capturedGeneration: number;
  currentGeneration: number;
  capturedEnvironmentId: EnvironmentId;
  currentEnvironmentId: EnvironmentId | null;
}): boolean {
  return (
    params.capturedGeneration === params.currentGeneration &&
    params.capturedEnvironmentId === params.currentEnvironmentId
  );
}
