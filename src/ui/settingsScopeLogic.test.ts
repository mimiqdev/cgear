import { describe, expect, test } from "nsh/test";

import type { ServerSettings } from "../contracts";
import type { SettingsSection } from "./settingsSearch";
import {
  ALL_MACHINES_SCOPE_VALUE,
  MIXED_SETTING_LABEL,
  allMachinesSelectLabel,
  computeAllServersSettingsSyncStatus,
  computeMixedSettingKeys,
  effectiveScopeToStorageScope,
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
import {
  ALL_MACHINES_SCOPE,
  resolveEffectiveStorageScope,
  type MachineStorageState,
} from "./storageSettingsLogic";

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
  test("classifies all-servers support for every SettingsSection", () => {
    const allServers: SettingsSection[] = ["storage", "general"];
    const singleOnly: SettingsSection[] = [
      "appearance",
      "keybindings",
      "app",
      "paired-servers",
      "providers",
      "workers",
      "mcp",
      "secrets",
      "projects",
      "access",
      "scheduler",
      "diagnostics",
      "usage",
    ];
    for (const section of allServers) {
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
    expect(sectionSupportsProjectScope("app")).toBe(false);
    expect(sectionSupportsProjectScope("paired-servers")).toBe(false);
    expect(sectionSupportsProjectScope("providers")).toBe(false);
    expect(sectionSupportsProjectScope("workers")).toBe(false);
    expect(sectionSupportsProjectScope("mcp")).toBe(false);
    expect(sectionSupportsProjectScope("secrets")).toBe(false);
    expect(sectionSupportsProjectScope("access")).toBe(false);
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

  test("resolves all_machines on multi-server capable sections with >= 2 connected servers", () => {
    for (const section of ["storage", "general"] as const) {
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

    // Fewer than 2 connected servers hides the All servers option and resolves to a single server.
    const oneConnected = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "general",
      [ENV_A, ENV_C],
      "env-a",
    );
    expect(oneConnected).toEqual({
      effectiveKind: "machine",
      environmentId: "env-a",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    });
    expect(environmentAxisSelectValue({ kind: "all_machines" }, oneConnected)).toBe("env-a");
  });

  test("falls back to single server with notice when all_machines is active on single-server-only section", () => {
    const sections: SettingsSection[] = [
      "providers",
      "workers",
      "mcp",
      "secrets",
      "projects",
      "access",
      "scheduler",
      "diagnostics",
      "usage",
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
        showAllMachinesOption: false,
      });
      expect(result.fallbackNotice).toBe(
        "Showing Studio Mac — this section applies to one server at a time.",
      );
      // Picker displays the resolved single server instead of All servers.
      expect(environmentAxisSelectValue({ kind: "all_machines" }, result)).toBe("env-a");
    }

    // Device-local CLIENT sections never emit a single-server fallback notice.
    for (const section of ["appearance", "keybindings", "app", "paired-servers"] as const) {
      const result = resolveEffectiveSettingsScope(
        { kind: "all_machines" },
        section,
        [ENV_C, ENV_A, ENV_B],
        null,
      );
      expect(result.fallbackNotice).toBeNull();
      expect(result.showAllMachinesOption).toBe(false);
    }
  });

  test("prefers activeEnvironmentId for single-server fallback even when listed second", () => {
    const result = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "providers",
      [ENV_A, ENV_B],
      "env-b",
    );
    expect(result.effectiveKind).toBe("machine");
    expect(result.environmentId).toBe("env-b");
    expect(result.fallbackNotice).toBe(
      "Showing Linux Box — this section applies to one server at a time.",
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
      showAllMachinesOption: false,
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
      showAllMachinesOption: false,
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
      showAllMachinesOption: false,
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
      showAllMachinesOption: false,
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
    expect(MIXED_SETTING_LABEL).toBe("Mixed across selected servers");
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

    expect(allMachinesSelectLabel(2)).toBe("All servers (2 connected)");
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

  test("aligns displayed target and Storage cleanup target when active server is offline under All servers", () => {
    const offlineA: SettingsScopeEnvironment = {
      environmentId: "env-a",
      displayName: "Studio Mac",
      connected: false,
    };
    const onlineB: SettingsScopeEnvironment = {
      environmentId: "env-b",
      displayName: "Linux Box",
      connected: true,
    };

    const effective = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "storage",
      [offlineA, onlineB],
      "env-a",
    );
    expect(effective).toEqual({
      effectiveKind: "machine",
      environmentId: "env-b",
      projectId: null,
      fallbackNotice: null,
      showAllMachinesOption: false,
    });

    const storageMachines: MachineStorageState[] = [
      {
        environmentId: "env-a",
        displayName: "Studio Mac",
        hostPort: "http://127.0.0.1:7319",
        connected: false,
        status: "offline",
        summary: null,
        error: null,
      },
      {
        environmentId: "env-b",
        displayName: "Linux Box",
        hostPort: "http://127.0.0.1:7320",
        connected: true,
        status: "ready",
        summary: null,
        error: null,
      },
    ];
    const scopePassedToStorage = effectiveScopeToStorageScope(effective);
    expect(scopePassedToStorage).toBe("env-b");
    expect(resolveEffectiveStorageScope(scopePassedToStorage, storageMachines)).toBe("env-b");
    expect(resolveEffectiveStorageScope(ALL_MACHINES_SCOPE, storageMachines)).toBe("env-b");

    // When two servers remain online and the active server is offline, All servers stays active
    // and the representative online server is still preferred over the offline host.
    const onlineC: SettingsScopeEnvironment = {
      environmentId: "env-c",
      displayName: "Build VPS",
      connected: true,
    };
    const effectiveMulti = resolveEffectiveSettingsScope(
      { kind: "all_machines" },
      "storage",
      [offlineA, onlineB, onlineC],
      "env-a",
    );
    expect(effectiveMulti.effectiveKind).toBe("all_machines");
    expect(effectiveMulti.environmentId).toBe("env-b");
    expect(effectiveScopeToStorageScope(effectiveMulti)).toBe(ALL_MACHINES_SCOPE);
  });

  test("computes All servers sync status only across online succeeded reads", () => {
    // Loading before both connected servers respond does not report synced.
    expect(
      computeAllServersSettingsSyncStatus({
        settingsByEnv: { "env-a": BASE_SETTINGS },
        connectedEnvironmentIds: ["env-a", "env-b"],
        loading: true,
      }),
    ).toEqual({
      state: "loading",
      loadedCount: 1,
      totalCount: 2,
      mixedKeys: [],
    });

    // A failed read is reported as partial instead of synced, even if a stale cache value exists.
    expect(
      computeAllServersSettingsSyncStatus({
        settingsByEnv: {
          "env-a": BASE_SETTINGS,
          "env-b": { ...BASE_SETTINGS, autoTitleEnabled: false },
        },
        connectedEnvironmentIds: ["env-a", "env-b"],
        loading: false,
        failedEnvironmentIds: new Set(["env-b"]),
      }),
    ).toEqual({
      state: "partial",
      loadedCount: 1,
      totalCount: 2,
      mixedKeys: [],
    });

    // Stale offline entries do not trigger mixed status when connected servers match.
    expect(
      computeAllServersSettingsSyncStatus({
        settingsByEnv: {
          "env-a": BASE_SETTINGS,
          "env-b": { ...BASE_SETTINGS },
          "env-c": { ...BASE_SETTINGS, defaultRuntimeMode: "full-access" },
        },
        connectedEnvironmentIds: ["env-a", "env-b"],
        loading: false,
      }),
    ).toEqual({
      state: "synced",
      loadedCount: 2,
      totalCount: 2,
      mixedKeys: [],
    });

    // Connected succeeded servers with differing values report mixed.
    expect(
      computeAllServersSettingsSyncStatus({
        settingsByEnv: {
          "env-a": BASE_SETTINGS,
          "env-b": { ...BASE_SETTINGS, autoTitleEnabled: false },
        },
        connectedEnvironmentIds: ["env-a", "env-b"],
        loading: false,
      }),
    ).toEqual({
      state: "mixed",
      loadedCount: 2,
      totalCount: 2,
      mixedKeys: ["autoTitleEnabled"],
    });
  });
});
