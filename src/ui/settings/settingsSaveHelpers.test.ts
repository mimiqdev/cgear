import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, ServerSettings } from "../../contracts";
import {
  DEFAULT_SERVER_SETTINGS,
  createSettingsWriteQueue,
  resolveEnvironmentSettingsBaseline,
  saveSettingsPatchAcrossMachines,
  saveSettingsPatchOnEnvironment,
  shouldApplySettingsSaveToForm,
} from "./settingsSaveHelpers";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;

describe("settingsSaveHelpers", () => {
  test("guards form write-back by both generation and environment ID", () => {
    expect(
      shouldApplySettingsSaveToForm({
        capturedGeneration: 2,
        currentGeneration: 2,
        capturedEnvironmentId: ENV_A,
        currentEnvironmentId: ENV_A,
      }),
    ).toBe(true);

    // Switched to another server mid-save.
    expect(
      shouldApplySettingsSaveToForm({
        capturedGeneration: 2,
        currentGeneration: 3,
        capturedEnvironmentId: ENV_A,
        currentEnvironmentId: ENV_B,
      }),
    ).toBe(false);

    // Switched A -> B -> A mid-save (generation advanced even though ID matches).
    expect(
      shouldApplySettingsSaveToForm({
        capturedGeneration: 2,
        currentGeneration: 4,
        capturedEnvironmentId: ENV_A,
        currentEnvironmentId: ENV_A,
      }),
    ).toBe(false);
  });

  test("applies captured patch onto captured baseline without reading mutable state", async () => {
    const calls: Array<{ envId: EnvironmentId; settings: ServerSettings }> = [];
    const baselineA: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      piBin: "/opt/pi-a",
      customInstructions: "old-a",
    };

    const saved = await saveSettingsPatchOnEnvironment({
      registry: {
        saveServerSettings: async (envId, settings) => {
          calls.push({ envId, settings });
          return settings;
        },
      },
      environmentId: ENV_A,
      baseline: baselineA,
      patch: { customInstructions: "snapshot-a" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.envId).toBe(ENV_A);
    expect(saved.piBin).toBe("/opt/pi-a");
    expect(saved.customInstructions).toBe("snapshot-a");
  });

  test("saves patches across multiple machines and reports partial failures", async () => {
    const result = await saveSettingsPatchAcrossMachines({
      registry: {
        getServerSettings: async () => ({ ...DEFAULT_SERVER_SETTINGS }),
        saveServerSettings: async (envId, settings) => {
          if (envId === ENV_B) throw new Error("offline");
          return settings;
        },
      },
      targets: [ENV_A, ENV_B],
      baselineByEnv: {
        [ENV_A]: { ...DEFAULT_SERVER_SETTINGS, codexBin: "/usr/local/bin/codex" },
      },
      patch: { customInstructions: "shared" },
    });

    expect(result.total).toBe(2);
    expect(result.savedByEnv).toHaveLength(1);
    expect(result.savedByEnv[0]!.targetId).toBe(ENV_A);
    expect(result.savedByEnv[0]!.saved.codexBin).toBe("/usr/local/bin/codex");
    expect(result.savedByEnv[0]!.saved.customInstructions).toBe("shared");
    expect(result.failures).toHaveLength(1);
  });

  test("preserves both fields across back-to-back queued single-env saves", async () => {
    const enqueue = createSettingsWriteQueue();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: { ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true, customInstructions: null },
    };
    let settingsBase: ServerSettings = settingsByEnv[ENV_A]!;
    const remoteState = new Map<EnvironmentId, ServerSettings>([[ENV_A, settingsBase]]);
    const registry = {
      getServerSettings: async (envId: EnvironmentId) => remoteState.get(envId)!,
      saveServerSettings: async (envId: EnvironmentId, settings: ServerSettings) => {
        await Promise.resolve();
        remoteState.set(envId, settings);
        return settings;
      },
    };

    const first = enqueue(async () => {
      const baseline = await resolveEnvironmentSettingsBaseline({
        registry,
        environmentId: ENV_A,
        settingsByEnv,
        activeBaseline: settingsBase,
        isActiveEnvironment: true,
      });
      const saved = await saveSettingsPatchOnEnvironment({
        registry,
        environmentId: ENV_A,
        baseline,
        patch: { autoTitleEnabled: false },
      });
      settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      settingsBase = saved;
    });

    const second = enqueue(async () => {
      const baseline = await resolveEnvironmentSettingsBaseline({
        registry,
        environmentId: ENV_A,
        settingsByEnv,
        activeBaseline: settingsBase,
        isActiveEnvironment: true,
      });
      const saved = await saveSettingsPatchOnEnvironment({
        registry,
        environmentId: ENV_A,
        baseline,
        patch: { customInstructions: "Keep replies concise." },
      });
      settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      settingsBase = saved;
    });

    await Promise.all([first, second]);

    expect(remoteState.get(ENV_A)!.autoTitleEnabled).toBe(false);
    expect(remoteState.get(ENV_A)!.customInstructions).toBe("Keep replies concise.");
  });

  test("preserves both fields across back-to-back queued multi-machine saves", async () => {
    const enqueue = createSettingsWriteQueue();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: { ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true, customInstructions: "old-a" },
      [ENV_B]: { ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true, customInstructions: "old-b" },
    };
    const remoteState = new Map<EnvironmentId, ServerSettings>([
      [ENV_A, settingsByEnv[ENV_A]!],
      [ENV_B, settingsByEnv[ENV_B]!],
    ]);
    const registry = {
      getServerSettings: async (envId: EnvironmentId) => remoteState.get(envId)!,
      saveServerSettings: async (envId: EnvironmentId, settings: ServerSettings) => {
        await Promise.resolve();
        remoteState.set(envId, settings);
        return settings;
      },
    };

    const queuePatch = (patch: Partial<ServerSettings>) =>
      enqueue(async () => {
        const result = await saveSettingsPatchAcrossMachines({
          registry,
          targets: [ENV_A, ENV_B],
          baselineByEnv: settingsByEnv,
          patch,
        });
        const next = { ...settingsByEnv };
        for (const entry of result.savedByEnv) next[entry.targetId] = entry.saved;
        settingsByEnv = next;
      });

    await Promise.all([
      queuePatch({ autoTitleEnabled: false }),
      queuePatch({ customInstructions: "shared-instructions" }),
    ]);

    expect(remoteState.get(ENV_A)!.autoTitleEnabled).toBe(false);
    expect(remoteState.get(ENV_A)!.customInstructions).toBe("shared-instructions");
    expect(remoteState.get(ENV_B)!.autoTitleEnabled).toBe(false);
    expect(remoteState.get(ENV_B)!.customInstructions).toBe("shared-instructions");
  });

  test("reads target environment cache rather than active baseline after switching servers", async () => {
    const savedA: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoTitleEnabled: false,
      piBin: "/opt/pi-a",
    };
    const activeB: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoTitleEnabled: true,
      piBin: "/opt/pi-b",
    };

    const resolved = await resolveEnvironmentSettingsBaseline({
      registry: {
        getServerSettings: async () => {
          throw new Error("should not fetch when cached");
        },
      },
      environmentId: ENV_A,
      settingsByEnv: { [ENV_A]: savedA, [ENV_B]: activeB },
      activeBaseline: activeB,
      isActiveEnvironment: false,
    });

    expect(resolved).toEqual(savedA);

    const fetched = await resolveEnvironmentSettingsBaseline({
      registry: {
        getServerSettings: async () => savedA,
      },
      environmentId: ENV_A,
      settingsByEnv: { [ENV_B]: activeB },
      activeBaseline: activeB,
      isActiveEnvironment: false,
    });

    expect(fetched).toEqual(savedA);
  });
});
