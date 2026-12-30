import { describe, expect, test } from "nsh/test";

import type { ServerSettings } from "../contracts";
import type { SettingsSection } from "./settingsSearch";
import {
  ALL_MACHINES_SCOPE_VALUE,
  MIXED_SETTING_LABEL,
  allMachinesSelectLabel,
  computeMixedSettingKeys,
  environmentAxisSelectValue,
  hasMixedSettingKey,
  initialSettingsScope,
  resolveEffectiveSettingsScope,
  scopeFromEnvironmentAxisValue,
  scopeToStorageScope,
  sectionSupportsAllMachines,
  sectionSupportsProjectScope,
  singleMachineFallbackNotice,
  storageScopeToSettingsScope,
  type SettingsScopeEnvironment,
} from "./settingsScopeLogic";
import { ALL_MACHINES_SCOPE } from "./storageSettingsLogic";

const BASE_SETTINGS: ServerSettings = {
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

const ENV_A: SettingsScopeEnvironment = {
  environmentId: "env-a",
  displayName: "Studio Mac",
  connected: true,
};

const ENV_B: SettingsScopeEnvironment = {
  environmentId: "env-b",
  displayName: "Linux Box",
  connected: true,
};

const ENV_C: SettingsScopeEnvironment = {
  environmentId: "env-c",
  displayName: "Laptop",
  connected: false,
};

describe("settingsScopeLogic", () => {
  test("classifies all-machines support for every SettingsSection", () => {
    const allMachines: SettingsSection[] = ["storage", "usage", "general"];
    const singleOnly: SettingsSection[] = [
      "appearance",
      "keybindings",
      "providers",
      "workers",
      "mcp",
      "secrets",
      "projects",
      "environments",
      "scheduler",
      "diagnostics",
    ];
    for (const section of allMachines) {
      expect(sectionSupportsAllMachines(section)).toBe(true);
    }
    for (const section of singleOnly) {
      expect(sectionSupportsAllMachines(section)).toBe(false);
    }
  });

  test("classifies project scope support for every SettingsSection", () => {
    expect(sectionSupportsProjectScope("projects")).toBe(true);
    expect(sectionSupportsProjectScope("general")).toBe(true);
    expect(sectionSupportsProjectScope("scheduler")).toBe(true);
    expect(sectionSupportsProjectScope("appearance")).toBe(false);
    expect(sectionSupportsProjectScope("keybindings")).toBe(false);
    expect(sectionSupportsProjectScope("providers")).toBe(false);
    expect(sectionSupportsProjectScope("workers")).toBe(false);
    expect(sectionSupportsProjectScope("mcp")).toBe(false);
    expect(sectionSupportsProjectScope("secrets")).toBe(false);
    expect(sectionSupportsProjectScope("environments")).toBe(false);
    expect(sectionSupportsProjectScope("storage")).toBe(false);
    expect(sectionSupportsProjectScope("usage")).toBe(false);
    expect(sectionSupportsProjectScope("diagnostics")).toBe(false);
  });

  test("returns none when no environments are paired", () => {
    const result = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "general",
      [],
      null,
    );
    expect(result).toEqual({
      effectiveKind: "none",
      environmentId: null,
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    });
    expect(environmentAxisSelectValue({ kind: "all_machines" }, result)).toBeNull();
  });

  test("simplifies single paired environment without All machines chrome or fallback notice", () => {
    const onStorage = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "storage",
      [ENV_A],
      ENV_A.environmentId,
    );
    expect(onStorage).toEqual({
      effectiveKind: "machine",
      environmentId: "env-a",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    });

    const onProviders = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "providers",
      [ENV_A],
      ENV_A.environmentId,
    );
    expect(onProviders).toEqual({
      effectiveKind: "machine",
      environmentId: "env-a",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    });
    expect(environmentAxisSelectValue({ kind: "all_machines" }, onProviders)).toBe("env-a");

    const onProject = resolveEffectiveSettingsScope(
      { kind: "project", environmentId: "env-a", projectId: "proj-1" },
      "projects",
      [ENV_A],
      ENV_A.environmentId,
    );
    expect(onProject).toEqual({
      effectiveKind: "project",
      environmentId: "env-a",
      projectId: "proj-1",
      fallbackNotice: null,
      showAllMachinesOption: false,
    });
  });

  test("resolves all_machines on multi-machine capable sections with representative env", () => {
    for (const section of ["storage", "usage", "general"] as const) {
      const result = resolveEffectiveSettingsScope(
        { kind: "all_machines" },
        section,
        [ENV_A, ENV_B],
        "env-b",
      );
      expect(result).toEqual({
        effectiveKind: "all_machines",
        environmentId: "env-b",
        projectId: null,
        fallbackNotice: null,
        showAllMachinesOption: true,
      });
      expect(environmentAxisSelectValue({ kind: "all_machines" }, result)).toBe(
        ALL_MACHINES_SCOPE_VALUE,
      );
    }
  });

  test("falls back to single machine with notice when all_machines is active on single-machine-only section", () => {
    const sections: SettingsSection[] = [
      "providers",
      "mcp",
      "projects",
      "environments",
      "scheduler",
      "diagnostics",
    ];
    for (const section of sections) {
      const result = resolveEffectiveSettingsScope(
        { kind: "all_machines" },
        section,
        [ENV_C, ENV_A, ENV_B],
        null,
      );
      expect(result).toEqual({
        effectiveKind: "machine",
        environmentId: "env-a",
        projectId: null,
        fallbackNotice: singleMachineFallbackNotice("Studio Mac"),
        showAllMachinesOption: true,
      });
      expect(result.fallbackNotice).toBe(
        "Showing Studio Mac — this section applies to one machine at a time.",
      );
      // Sidebar still reflects the user's requested All machines scope.
      expect(environmentAxisSelectValue({ kind: "all_machines" }, result)).toBe(
        ALL_MACHINES_SCOPE_VALUE,
      );
    }

    // Device-local sections never emit a single-machine fallback notice.
    for (const section of ["appearance", "keybindings"] as const) {
      const result = resolveEffectiveSettingsScope(
        { kind: "all_machines" },
        section,
        [ENV_C, ENV_A, ENV_B],
        null,
      );
      expect(result.fallbackNotice).toBeNull();
    }
  });

  test("prefers activeEnvironmentId for single-machine fallback even when listed second", () => {
    const result = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "providers",
      [ENV_A, ENV_B],
      "env-b",
    );
    expect(result.effectiveKind).toBe("machine");
    expect(result.environmentId).toBe("env-b");
    expect(result.fallbackNotice).toBe(
      "Showing Linux Box — this section applies to one machine at a time.",
    );
  });

  test("falls back cleanly when requested machine or project environment is stale", () => {
    const staleMachine = resolveEffectiveSettingsScope(
      { kind: "machine", environmentId: "env-removed" },
      "general",
      [ENV_C, ENV_B],
      null,
    );
    expect(staleMachine).toEqual({
      effectiveKind: "machine",
      environmentId: "env-b",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: true,
    });

    const staleProject = resolveEffectiveSettingsScope(
      { kind: "project", environmentId: "env-removed", projectId: "proj-1" },
      "projects",
      [ENV_A, ENV_B],
      "env-a",
    );
    expect(staleProject).toEqual({
      effectiveKind: "machine",
      environmentId: "env-a",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: true,
    });
  });

  test("preserves project scope only on project-capable sections", () => {
    const onProjects = resolveEffectiveSettingsScope(
      { kind: "project", environmentId: "env-b", projectId: "proj-42" },
      "projects",
      [ENV_A, ENV_B],
      "env-a",
    );
    expect(onProjects).toEqual({
      effectiveKind: "project",
      environmentId: "env-b",
      projectId: "proj-42",
      fallbackNotice: null,
      showAllMachinesOption: true,
    });

    const onMcp = resolveEffectiveSettingsScope(
      { kind: "project", environmentId: "env-b", projectId: "proj-42" },
      "mcp",
      [ENV_A, ENV_B],
      "env-a",
    );
    expect(onMcp).toEqual({
      effectiveKind: "machine",
      environmentId: "env-b",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: true,
    });
  });

  test("computes mixed setting keys across connected environments", () => {
    expect(computeMixedSettingKeys({})).toEqual([]);
    expect(computeMixedSettingKeys({ "env-a": BASE_SETTINGS })).toEqual([]);
    expect(computeMixedSettingKeys({ "env-a": BASE_SETTINGS, "env-b": null })).toEqual([]);
    expect(
      computeMixedSettingKeys({
        "env-a": { ...BASE_SETTINGS },
        "env-b": { ...BASE_SETTINGS },
      }),
    ).toEqual([]);

    // Omitted optional nullable fields match explicit null.
    const withoutOptional: ServerSettings = {
      defaultRuntimeMode: BASE_SETTINGS.defaultRuntimeMode,
      defaultWorkspaceMode: BASE_SETTINGS.defaultWorkspaceMode,
      autoTitleEnabled: BASE_SETTINGS.autoTitleEnabled,
      keepAwakeWhileAgentsWork: BASE_SETTINGS.keepAwakeWhileAgentsWork,
      continueThreadsAfterServerUpdate: BASE_SETTINGS.continueThreadsAfterServerUpdate,
      allowPeerClientPairing: BASE_SETTINGS.allowPeerClientPairing,
      automaticGitFetchInterval: BASE_SETTINGS.automaticGitFetchInterval,
      piBin: BASE_SETTINGS.piBin,
      codexBin: BASE_SETTINGS.codexBin,
      agyBin: BASE_SETTINGS.agyBin,
      agyGeminiDir: BASE_SETTINGS.agyGeminiDir,
      customInstructions: BASE_SETTINGS.customInstructions,
    };
    expect(
      computeMixedSettingKeys({
        "env-a": withoutOptional,
        "env-b": BASE_SETTINGS,
      }),
    ).toEqual([]);

    const mixed = computeMixedSettingKeys({
      "env-a": BASE_SETTINGS,
      "env-b": {
        ...BASE_SETTINGS,
        defaultRuntimeMode: "full-access",
        automaticGitFetchInterval: 60_000,
      },
      "env-c": undefined,
    });
    expect(mixed).toEqual(["automaticGitFetchInterval", "defaultRuntimeMode"]);
    expect(hasMixedSettingKey(mixed, "defaultRuntimeMode")).toBe(true);
    expect(hasMixedSettingKey(mixed, "autoTitleEnabled")).toBe(false);
    expect(MIXED_SETTING_LABEL).toBe("Mixed across selected machines");
  });

  test("selects initial settings scope and converts cleanly with StorageScope", () => {
    expect(
      initialSettingsScope({
        initialSection: "storage",
        initialProjectId: null,
        activeEnvironmentId: "env-a",
        environments: [ENV_A, ENV_B],
      }),
    ).toEqual({ kind: "all_machines" });

    expect(
      initialSettingsScope({
        initialSection: "storage",
        initialProjectId: null,
        activeEnvironmentId: "env-a",
        environments: [ENV_A, ENV_C],
      }),
    ).toEqual({ kind: "machine", environmentId: "env-a" });

    expect(
      initialSettingsScope({
        initialSection: "general",
        initialProjectId: "proj-1",
        activeEnvironmentId: "env-a",
        environments: [ENV_A, ENV_B],
      }),
    ).toEqual({ kind: "project", environmentId: "env-a", projectId: "proj-1" });

    expect(
      initialSettingsScope({
        initialSection: "storage",
        initialProjectId: null,
        activeEnvironmentId: "env-a",
        environments: [ENV_A],
      }),
    ).toEqual({ kind: "machine", environmentId: "env-a" });

    expect(allMachinesSelectLabel(2)).toBe("All machines (2 connected)");
    expect(scopeFromEnvironmentAxisValue(ALL_MACHINES_SCOPE_VALUE)).toEqual({
      kind: "all_machines",
    });
    expect(scopeFromEnvironmentAxisValue("env-b")).toEqual({
      kind: "machine",
      environmentId: "env-b",
    });
    expect(scopeToStorageScope({ kind: "all_machines" })).toBe(ALL_MACHINES_SCOPE);
    expect(scopeToStorageScope({ kind: "machine", environmentId: "env-b" })).toBe("env-b");
    expect(
      scopeToStorageScope({ kind: "project", environmentId: "env-b", projectId: "p-1" }),
    ).toBe("env-b");
    expect(storageScopeToSettingsScope(ALL_MACHINES_SCOPE)).toEqual({ kind: "all_machines" });
    expect(storageScopeToSettingsScope("env-a")).toEqual({
      kind: "machine",
      environmentId: "env-a",
    });
  });
});
