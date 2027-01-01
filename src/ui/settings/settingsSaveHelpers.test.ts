import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, ServerSettings } from "../../contracts";
import {
  DEFAULT_SERVER_SETTINGS,
  createSettingsEpochTracker,
  createSettingsWriteQueue,
  enqueueSingleEnvironmentSettingsSave,
  loadSettingsAcrossMachines,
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

  test("omits providers on unrelated saves even when baseline contains providers or defaults", async () => {
    const calls: Array<{ envId: EnvironmentId; settings: ServerSettings }> = [];
    const baselineA: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providers: { pi: { driver: "pi", enabled: true, command: "/opt/pi-a" } },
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
    expect("providers" in calls[0]!.settings).toBe(false);
    expect(saved.customInstructions).toBe("snapshot-a");

    // Even when saving against DEFAULT_SERVER_SETTINGS (before load / after failure),
    // `providers` must stay omitted so server-stored providers are never wiped.
    expect("providers" in DEFAULT_SERVER_SETTINGS).toBe(false);
    const defaultSave = await saveSettingsPatchOnEnvironment({
      registry: {
        saveServerSettings: async (envId, settings) => {
          calls.push({ envId, settings });
          return settings;
        },
      },
      environmentId: ENV_A,
      baseline: DEFAULT_SERVER_SETTINGS,
      patch: { autoTitleEnabled: false },
    });
    expect("providers" in calls[1]!.settings).toBe(false);
    expect(defaultSave.autoTitleEnabled).toBe(false);
  });

  test("saves patches across multiple machines and reports partial failures", async () => {
    const calls: Array<{ envId: EnvironmentId; settings: ServerSettings }> = [];
    const result = await saveSettingsPatchAcrossMachines({
      registry: {
        getServerSettings: async () => ({ ...DEFAULT_SERVER_SETTINGS }),
        saveServerSettings: async (envId, settings) => {
          calls.push({ envId, settings });
          if (envId === ENV_B) throw new Error("offline");
          return settings;
        },
      },
      targets: [ENV_A, ENV_B],
      baselineByEnv: {
        [ENV_A]: {
          ...DEFAULT_SERVER_SETTINGS,
          providers: { codex: { driver: "codex", enabled: true, command: "/usr/local/bin/codex" } },
        },
      },
      patch: { customInstructions: "shared" },
    });

    expect(result.total).toBe(2);
    expect(result.savedByEnv).toHaveLength(1);
    expect(result.savedByEnv[0]!.targetId).toBe(ENV_A);
    expect("providers" in result.savedByEnv[0]!.saved).toBe(false);
    expect(result.savedByEnv[0]!.saved.customInstructions).toBe("shared");
    expect(calls.every((call) => !("providers" in call.settings))).toBe(true);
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
      providers: { pi: { driver: "pi", enabled: true, command: "/opt/pi-a" } },
    };
    const activeB: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      autoTitleEnabled: true,
      providers: { pi: { driver: "pi", enabled: true, command: "/opt/pi-b" } },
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

  test("does not let an older in-flight bulk read overwrite newer saves or revert a subsequent save", async () => {
    const epochs = createSettingsEpochTracker();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: { ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true, customInstructions: null },
      [ENV_B]: { ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true, customInstructions: null },
    };
    const remoteState = new Map<EnvironmentId, ServerSettings>([
      [ENV_A, settingsByEnv[ENV_A]!],
      [ENV_B, settingsByEnv[ENV_B]!],
    ]);

    const deferredReads = new Map<EnvironmentId, (value: ServerSettings) => void>();
    const registry = {
      getServerSettings: (envId: EnvironmentId) =>
        new Promise<ServerSettings>((resolve) => {
          deferredReads.set(envId, resolve);
        }),
      saveServerSettings: async (envId: EnvironmentId, settings: ServerSettings) => {
        await Promise.resolve();
        remoteState.set(envId, settings);
        return settings;
      },
    };

    // Start an initial bulk read that stays in flight while a save runs.
    const bulkReadPromise = loadSettingsAcrossMachines({
      registry,
      targets: [ENV_A, ENV_B],
      epochs,
    });

    // Save autoTitleEnabled=false across both servers while bulk read is still pending.
    epochs.bumpMany([ENV_A, ENV_B]);
    const firstSave = await saveSettingsPatchAcrossMachines({
      registry,
      targets: [ENV_A, ENV_B],
      baselineByEnv: settingsByEnv,
      patch: { autoTitleEnabled: false },
    });
    epochs.bumpMany(firstSave.savedByEnv.map((entry) => entry.targetId));
    settingsByEnv = {
      ...settingsByEnv,
      ...Object.fromEntries(firstSave.savedByEnv.map((entry) => [entry.targetId, entry.saved])),
    };

    // Now the older in-flight bulk read resolves with stale autoTitleEnabled=true.
    deferredReads.get(ENV_A)!({ ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true });
    deferredReads.get(ENV_B)!({ ...DEFAULT_SERVER_SETTINGS, autoTitleEnabled: true });
    const bulkResult = await bulkReadPromise;

    expect(bulkResult.applied).toEqual({});
    expect(bulkResult.succeededIds).toEqual([]);
    expect(bulkResult.failedIds).toEqual([]);
    expect(bulkResult.staleIds).toEqual([ENV_A, ENV_B]);

    // Applying bulkResult mirrors SettingsPage: only applied entries overwrite cache.
    settingsByEnv = { ...settingsByEnv, ...bulkResult.applied };
    expect(settingsByEnv[ENV_A]!.autoTitleEnabled).toBe(false);
    expect(settingsByEnv[ENV_B]!.autoTitleEnabled).toBe(false);

    // A subsequent save preserves autoTitleEnabled=false instead of reverting it.
    epochs.bumpMany([ENV_A, ENV_B]);
    const secondSave = await saveSettingsPatchAcrossMachines({
      registry,
      targets: [ENV_A, ENV_B],
      baselineByEnv: settingsByEnv,
      patch: { customInstructions: "Keep concise" },
    });
    expect(secondSave.failures).toEqual([]);
    expect(remoteState.get(ENV_A)!.autoTitleEnabled).toBe(false);
    expect(remoteState.get(ENV_A)!.customInstructions).toBe("Keep concise");
    expect(remoteState.get(ENV_B)!.autoTitleEnabled).toBe(false);
    expect(remoteState.get(ENV_B)!.customInstructions).toBe("Keep concise");
  });

  test("ignores stale bulk read failures after a save bumps the environment epoch", async () => {
    const epochs = createSettingsEpochTracker();
    let rejectA!: (err: unknown) => void;
    let resolveB!: (settings: ServerSettings) => void;

    const bulkReadPromise = loadSettingsAcrossMachines({
      registry: {
        getServerSettings: (envId) =>
          envId === ENV_A
            ? new Promise<ServerSettings>((_, reject) => {
                rejectA = reject;
              })
            : new Promise<ServerSettings>((resolve) => {
                resolveB = resolve;
              }),
      },
      targets: [ENV_A, ENV_B],
      epochs,
    });

    // ENV_A gets saved while the read is in flight.
    epochs.bumpEnv(ENV_A);
    rejectA(new Error("timeout"));
    resolveB({
      ...DEFAULT_SERVER_SETTINGS,
      providers: { pi: { driver: "pi", enabled: true, command: "/opt/pi" } },
    });

    const result = await bulkReadPromise;
    expect(result.staleIds).toEqual([ENV_A]);
    expect(result.failedIds).toEqual([]);
    expect(result.succeededIds).toEqual([ENV_B]);
    expect(result.applied[ENV_B]!.providers?.pi?.command).toBe("/opt/pi");
  });

  test("sequential queued backend and LayerFS path saves preserve both fields", async () => {
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: { ...DEFAULT_SERVER_SETTINGS },
    };
    const calls: ServerSettings[] = [];

    const registry = {
      saveServerSettings: async (_envId: EnvironmentId, settings: ServerSettings) => {
        calls.push(settings);
        return settings;
      },
    };

    const first = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: ENV_A,
      getSettingsByEnv: () => settingsByEnv,
      patch: { defaultWorkspaceBackend: "layerfs" },
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      },
    });

    const second = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: ENV_A,
      getSettingsByEnv: () => settingsByEnv,
      patch: { layerfsBin: "/opt/layerfs", layerfsRoot: "/data/lfs", layerfsIdleUnmountMinutes: 0 },
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      },
    });

    const [savedFirst, savedSecond] = await Promise.all([first, second]);
    expect(calls).toHaveLength(2);
    expect(savedFirst?.defaultWorkspaceBackend).toBe("layerfs");
    expect(savedSecond?.defaultWorkspaceBackend).toBe("layerfs");
    expect(savedSecond?.layerfsBin).toBe("/opt/layerfs");
    expect(savedSecond?.layerfsRoot).toBe("/data/lfs");
    expect(savedSecond?.layerfsIdleUnmountMinutes).toBe(0);
  });

  test("fails closed when target environment settings are not cached instead of using another machine baseline", async () => {
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    const settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: { pi: { driver: "pi", enabled: true, command: "/opt/env-a/pi" } },
      },
    };
    let saveCalls = 0;

    await expect(
      enqueueSingleEnvironmentSettingsSave({
        enqueue,
        epochs,
        registry: {
          saveServerSettings: async (_envId, settings) => {
            saveCalls += 1;
            return settings;
          },
        },
        environmentId: ENV_B,
        getSettingsByEnv: () => settingsByEnv,
        patch: { layerfsBin: "/opt/env-b/layerfs" },
        onSaved: () => {
          throw new Error("onSaved must not be called when baseline is missing");
        },
      }),
    ).rejects.toThrow(
      "Settings for this machine are not loaded yet. Reload settings before saving.",
    );
    expect(saveCalls).toBe(0);
    expect(epochs.epochOf(ENV_B)).toBe(0);
  });

  test("rejects single-environment save when target environment settings failed to reload", async () => {
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    const settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: { pi: { driver: "pi", enabled: true, command: "/opt/env-a/pi" } },
      },
      [ENV_B]: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: { pi: { driver: "pi", enabled: true, command: "/opt/env-b/pi" } },
      },
    };
    let saveCalls = 0;

    await expect(
      enqueueSingleEnvironmentSettingsSave({
        enqueue,
        epochs,
        registry: {
          saveServerSettings: async (_envId, settings) => {
            saveCalls += 1;
            return settings;
          },
        },
        environmentId: ENV_B,
        getSettingsByEnv: () => settingsByEnv,
        getLoadError: () => "connection reset",
        patch: (baseline) => ({ ...baseline, autoTitleEnabled: false }),
        onSaved: () => {
          throw new Error("onSaved must not be called when settings load failed");
        },
      }),
    ).rejects.toThrow("failed to load (connection reset)");
    expect(saveCalls).toBe(0);
    expect(epochs.epochOf(ENV_B)).toBe(0);
  });

  test("saving orchestratorMode preserves unrelated settings and omits providers", async () => {
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultWorkspaceBackend: "layerfs",
        autoTitleEnabled: false,
        customInstructions: "Keep this instruction.",
        providers: {
          pi: { driver: "pi", enabled: true, command: "/opt/pi" },
        },
      },
    };
    const calls: ServerSettings[] = [];

    const saved = await enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry: {
        saveServerSettings: async (_envId: EnvironmentId, settings: ServerSettings) => {
          calls.push(settings);
          return settings;
        },
      },
      environmentId: ENV_A,
      getSettingsByEnv: () => settingsByEnv,
      patch: { orchestratorMode: "v2" },
      onSaved: (next) => {
        settingsByEnv = { ...settingsByEnv, [ENV_A]: next };
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.orchestratorMode).toBe("v2");
    expect(calls[0]?.defaultWorkspaceBackend).toBe("layerfs");
    expect(calls[0]?.autoTitleEnabled).toBe(false);
    expect(calls[0]?.customInstructions).toBe("Keep this instruction.");
    expect("providers" in (calls[0] ?? {})).toBe(false);
    expect(saved?.orchestratorMode).toBe("v2");
  });
});
