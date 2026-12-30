import { describe, expect, test } from "nsh/test";

import type { EnvironmentId, ServerSettings } from "../../contracts";
import {
  DEFAULT_SERVER_SETTINGS,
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
});
