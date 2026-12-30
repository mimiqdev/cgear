import type { EnvironmentId, ServerSettings } from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { describeError } from "../logic";

export const DEFAULT_SERVER_SETTINGS: ServerSettings = {
  defaultRuntimeMode: "approval-required",
  defaultWorkspaceMode: "shared",
  autoTitleEnabled: true,
  keepAwakeWhileAgentsWork: true,
  continueThreadsAfterServerUpdate: true,
  allowPeerClientPairing: true,
  automaticGitFetchInterval: 30_000,
  piBin: null,
  codexBin: null,
  agyBin: null,
  agyGeminiDir: null,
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
      const saved = await params.registry.saveServerSettings(targetId, {
        ...baseline,
        ...params.patch,
      });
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
  return params.registry.saveServerSettings(params.environmentId, {
    ...params.baseline,
    ...params.patch,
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
