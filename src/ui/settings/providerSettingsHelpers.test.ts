import { describe, expect, test } from "nsh/test";

import type {
  EnvironmentId,
  ProviderCapabilities,
  ProviderInstanceDescriptor,
  ProviderSettingsEntry,
  ServerSettings,
} from "../../contracts";
import {
  buildProvidersMapForDelete,
  buildProvidersMapForToggle,
  buildProvidersMapForUpsert,
  buildProviderSettingsEntry,
  buildUnifiedProviderRows,
  createEmptyAddProviderDraft,
  createProviderDraftFromRow,
  hasValidationErrors,
  providerSupportsGeminiDir,
  resolveScopedProvidersState,
  shouldResetProviderCardDraft,
  validateProviderDraft,
} from "./providerSettingsHelpers";
import {
  DEFAULT_SERVER_SETTINGS,
  createSettingsEpochTracker,
  createSettingsWriteQueue,
  enqueueSingleEnvironmentSettingsSave,
} from "./settingsSaveHelpers";

const ENV_A = "env-a" as EnvironmentId;
const ENV_B = "env-b" as EnvironmentId;

const DUMMY_CAPS = {
  sessions: {
    supportsModelSwitchInSession: false,
    supportsRuntimeModeSwitchInSession: false,
    canResumeAfterRestart: false,
  },
  turns: {
    supportsInterrupt: true,
    supportsActiveSteering: false,
    steeringAppliedAck: false,
    supportsQueuedMessages: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
    streamsToolOutput: false,
  },
  tools: {
    emitsToolStarted: true,
    emitsToolCompleted: true,
    supportsMcpTools: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileChangeApproval: false,
    supportsStructuredQuestions: false,
  },
  runtimePolicyEnforcement: "client-boundary",
} as ProviderCapabilities;

function makeLive(
  instanceId: string,
  driver: ProviderInstanceDescriptor["driver"],
  displayName: string,
  enabled = true,
): ProviderInstanceDescriptor {
  return {
    instanceId: instanceId as ProviderInstanceDescriptor["instanceId"],
    driver,
    displayName,
    enabled,
    status: enabled ? { type: "ready" } : { type: "unavailable", reason: "disabled" },
    capabilities: DUMMY_CAPS,
    models: [],
  };
}

describe("providerSettingsHelpers", () => {
  test("merges built-ins first, then custom ACP instances sorted by ID", () => {
    const live = [
      makeLive("codex", "codex", "Codex"),
      makeLive("acp-zeta", "acp", "Zeta ACP"),
      makeLive("pi", "pi", "Pi"),
    ];
    const config: Record<string, ProviderSettingsEntry> = {
      "acp-alpha": {
        driver: "acp",
        enabled: false,
        displayName: "Alpha ACP",
        command: "/usr/bin/alpha-acp",
      },
      claude: {
        driver: "claudeAgent",
        enabled: true,
        command: "/usr/bin/claude",
      },
      pi: {
        driver: "pi",
        enabled: true,
        command: "/opt/pi",
      },
    };

    const rows = buildUnifiedProviderRows(live, config);
    expect(rows.map((r) => r.instanceId)).toEqual([
      "pi",
      "codex",
      "claude",
      "acp-alpha",
      "acp-zeta",
    ]);
    expect(rows[0]!.isBuiltin).toBe(true);
    expect(rows[0]!.isPersisted).toBe(true);
    expect(rows[1]!.isPersisted).toBe(false);
    expect(rows[3]!.enabled).toBe(false);
    expect(rows[3]!.live).toBeNull();
    expect(rows[4]!.isBuiltin).toBe(false);
    expect(rows[4]!.isPersisted).toBe(false);
  });

  test("geminiDir option is exposed only for antigravity", () => {
    expect(providerSupportsGeminiDir("antigravity")).toBe(true);
    expect(providerSupportsGeminiDir("pi")).toBe(false);
    expect(providerSupportsGeminiDir("codex")).toBe(false);
    expect(providerSupportsGeminiDir("claudeAgent")).toBe(false);
    expect(providerSupportsGeminiDir("acp")).toBe(false);
  });

  test("preserves redacted env semantics (keep omits, replace sets, clear sends {}) for built-in and custom", () => {
    const rows = buildUnifiedProviderRows(
      [makeLive("pi", "pi", "Pi")],
      {
        pi: {
          driver: "pi",
          enabled: true,
          command: "/opt/pi",
          args: ["--foo", "  bar  "],
        },
        "acp-omp": {
          driver: "acp",
          enabled: true,
          displayName: "OMP",
          command: "/usr/bin/omp-acp",
          args: ["--acp"],
        },
      },
    );

    const piDraft = createProviderDraftFromRow(rows[0]!);
    expect(piDraft.envMode).toBe("keep");
    expect(piDraft.envText).toBe("");

    const piKeepChecked = validateProviderDraft(piDraft, {
      mode: "edit",
      isBuiltin: true,
      supportsGeminiDir: false,
    });
    expect(hasValidationErrors(piKeepChecked.errors)).toBe(false);
    // Unmodified args retain exact original whitespace.
    expect(piKeepChecked.parsedArgs).toEqual(["--foo", "  bar  "]);
    const piKeepEntry = buildProviderSettingsEntry(piDraft, {
      driver: "pi",
      mode: "edit",
      parsedArgs: piKeepChecked.parsedArgs,
      parsedEnv: piKeepChecked.parsedEnv,
    });
    expect("env" in piKeepEntry).toBe(false);

    const piClearEntry = buildProviderSettingsEntry(
      { ...piDraft, envMode: "clear" },
      { driver: "pi", mode: "edit", parsedArgs: [], parsedEnv: null },
    );
    expect(piClearEntry.env).toEqual({});

    const acpDraft = createProviderDraftFromRow(rows[1]!);
    const acpReplaceChecked = validateProviderDraft(
      { ...acpDraft, envMode: "replace", envText: "API_KEY=secret=1\nLOG_LEVEL=debug" },
      { mode: "edit", isBuiltin: false, supportsGeminiDir: false },
    );
    expect(hasValidationErrors(acpReplaceChecked.errors)).toBe(false);
    const acpReplaceEntry = buildProviderSettingsEntry(
      { ...acpDraft, envMode: "replace" },
      {
        driver: "acp",
        mode: "edit",
        parsedArgs: acpReplaceChecked.parsedArgs,
        parsedEnv: acpReplaceChecked.parsedEnv,
      },
    );
    expect(acpReplaceEntry.env).toEqual({
      API_KEY: "secret=1",
      LOG_LEVEL: "debug",
    });
  });

  test("validates custom add draft and blocks collisions with built-in IDs", () => {
    const draft = createEmptyAddProviderDraft();
    const checked = validateProviderDraft(
      {
        ...draft,
        instanceId: "pi",
        displayName: "Bad",
        command: "-flag",
        envText: "NO_EQUALS",
      },
      {
        mode: "add",
        isBuiltin: false,
        supportsGeminiDir: false,
        existingIds: ["acp-existing"],
      },
    );
    expect(checked.errors.instanceId).toContain("built-in");
    expect(checked.errors.command).toContain("'-'");
    expect(checked.errors.envText).toContain("KEY=VALUE");
  });

  test("resolveScopedProvidersState guards mutations on error, unloaded baseline, and all-machines scope", () => {
    const unloaded = resolveScopedProvidersState({
      environmentId: ENV_A,
      isAllMachinesScope: false,
      settingsByEnv: {},
      settingsError: null,
      settingsLoading: false,
    });
    expect(unloaded.canMutate).toBe(false);
    expect(unloaded.hasBaseline).toBe(false);

    const errored = resolveScopedProvidersState({
      environmentId: ENV_A,
      isAllMachinesScope: false,
      settingsByEnv: { [ENV_A]: { ...DEFAULT_SERVER_SETTINGS } },
      settingsError: "boom",
      settingsLoading: false,
    });
    expect(errored.canMutate).toBe(false);

    const allMachines = resolveScopedProvidersState({
      environmentId: ENV_A,
      isAllMachinesScope: true,
      settingsByEnv: { [ENV_A]: { ...DEFAULT_SERVER_SETTINGS } },
      settingsError: null,
      settingsLoading: false,
    });
    expect(allMachines.canMutate).toBe(false);
    expect(allMachines.providersConfig).toEqual({});

    const ready = resolveScopedProvidersState({
      environmentId: ENV_A,
      isAllMachinesScope: false,
      settingsByEnv: {
        [ENV_A]: {
          ...DEFAULT_SERVER_SETTINGS,
          providers: { pi: { driver: "pi", enabled: false } },
        },
        [ENV_B]: {
          ...DEFAULT_SERVER_SETTINGS,
          providers: { codex: { driver: "codex", enabled: false } },
        },
      },
      settingsError: null,
      settingsLoading: false,
    });
    expect(ready.canMutate).toBe(true);
    expect(Object.keys(ready.providersConfig)).toEqual(["pi"]);
  });

  test("queued updater transform composes concurrent toggle and upsert without clobbering", async () => {
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          pi: { driver: "pi", enabled: true, command: "/opt/pi" },
        },
      },
    };
    const registry = {
      saveServerSettings: async (_envId: EnvironmentId, settings: ServerSettings) => {
        await Promise.resolve();
        return settings;
      },
    };

    const first = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: ENV_A,
      getSettingsByEnv: () => settingsByEnv,
      patch: (baseline) => ({
        providers: buildProvidersMapForToggle(
          baseline.providers ?? {},
          { instanceId: "pi", driver: "pi" },
          false,
        ),
      }),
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
      patch: (baseline) => ({
        providers: buildProvidersMapForUpsert(baseline.providers ?? {}, "acp-new", {
          driver: "acp",
          enabled: true,
          displayName: "New ACP",
          command: "/usr/bin/new-acp",
        }),
      }),
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      },
    });

    await Promise.all([first, second]);
    const finalProviders = settingsByEnv[ENV_A]!.providers!;
    expect(finalProviders.pi!.enabled).toBe(false);
    expect(finalProviders.pi!.command).toBe("/opt/pi");
    expect(finalProviders["acp-new"]!.command).toBe("/usr/bin/new-acp");

    const afterDelete = buildProvidersMapForDelete(finalProviders, "acp-new");
    expect("acp-new" in afterDelete).toBe(false);
    expect(afterDelete.pi!.enabled).toBe(false);
  });

  test("shouldResetProviderCardDraft resets on env switch, first baseline load, and expand", () => {
    // Initial mount always resets.
    expect(
      shouldResetProviderCardDraft(null, {
        environmentId: ENV_A,
        settingsLoaded: false,
        expanded: false,
      }),
    ).toBe(true);

    // Same env, still loaded, stays expanded -> preserve in-progress user draft.
    expect(
      shouldResetProviderCardDraft(
        { environmentId: ENV_A, settingsLoaded: true, expanded: true },
        { environmentId: ENV_A, settingsLoaded: true, expanded: true },
      ),
    ).toBe(false);

    // Cross-environment switch -> must reset draft so Server A secrets never leak to Server B.
    expect(
      shouldResetProviderCardDraft(
        { environmentId: ENV_A, settingsLoaded: true, expanded: true },
        { environmentId: ENV_B, settingsLoaded: true, expanded: true },
      ),
    ).toBe(true);

    // First valid baseline load (false -> true) -> must reset so blank draft never clobbers loaded settings.
    expect(
      shouldResetProviderCardDraft(
        { environmentId: ENV_A, settingsLoaded: false, expanded: true },
        { environmentId: ENV_A, settingsLoaded: true, expanded: true },
      ),
    ).toBe(true);

    // Expanding a collapsed card -> resets draft from latest config.
    expect(
      shouldResetProviderCardDraft(
        { environmentId: ENV_A, settingsLoaded: true, expanded: false },
        { environmentId: ENV_A, settingsLoaded: true, expanded: true },
      ),
    ).toBe(true);
  });

  test("queued toggle(false) followed by card save(command) preserves enabled: false", async () => {
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [ENV_A]: {
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          pi: { driver: "pi", enabled: true, command: "/old/pi" },
        },
      },
    };
    const registry = {
      saveServerSettings: async (_envId: EnvironmentId, settings: ServerSettings) => {
        await Promise.resolve();
        return settings;
      },
    };

    const toggleSave = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: ENV_A,
      getSettingsByEnv: () => settingsByEnv,
      patch: (baseline) => ({
        providers: buildProvidersMapForToggle(
          baseline.providers ?? {},
          { instanceId: "pi", driver: "pi" },
          false,
        ),
      }),
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      },
    });

    // Simulate card Save capturing stale enabled: true from before the toggle resolved.
    const staleCardEntry: ProviderSettingsEntry = {
      driver: "pi",
      enabled: true,
      command: "/new/pi",
    };
    const cardSave = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: ENV_A,
      getSettingsByEnv: () => settingsByEnv,
      patch: (baseline) => ({
        providers: buildProvidersMapForUpsert(baseline.providers ?? {}, "pi", staleCardEntry, {
          preserveEnabled: true,
        }),
      }),
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [ENV_A]: saved };
      },
    });

    await Promise.all([toggleSave, cardSave]);
    const finalPi = settingsByEnv[ENV_A]!.providers!.pi!;
    expect(finalPi.enabled).toBe(false);
    expect(finalPi.command).toBe("/new/pi");
  });
});
