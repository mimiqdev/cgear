import { describe, expect, test } from "nsh/test";

import type { AcpAgentConfig, EnvironmentId, ServerSettings } from "../../contracts";
import {
  buildAcpAgentConfig,
  buildAcpAgentListForDelete,
  buildAcpAgentListForToggle,
  buildAcpAgentListForUpsert,
  createAcpAgentDraftFromConfig,
  createEmptyAcpAgentDraft,
  formatAcpCommandPreview,
  hasValidationErrors,
  parseAcpArgsText,
  parseAcpEnvLines,
  resolveScopedAcpAgentsState,
  validateAcpAgentDraft,
  validateAcpInstanceId,
} from "./acpAgentsHelpers";
import {
  DEFAULT_SERVER_SETTINGS,
  createSettingsEpochTracker,
  createSettingsWriteQueue,
  enqueueSingleEnvironmentSettingsSave,
} from "./settingsSaveHelpers";

const EXISTING: AcpAgentConfig[] = [
  {
    instanceId: "acp-omp",
    displayName: "OMP ACP",
    command: "/usr/local/bin/omp-acp",
    args: ["--acp"],
    defaultModel: "omp-1",
    enabled: true,
  },
  {
    instanceId: "acp-kimi",
    displayName: "Kimi ACP",
    command: "kimi-acp",
    args: [],
    enabled: false,
  },
];

describe("acpAgentsHelpers", () => {
  test("validates instanceId format, length, reserved built-ins, and duplicates", () => {
    expect(validateAcpInstanceId("", [], "add")).not.toBeNull();
    expect(validateAcpInstanceId("   ", [], "add")).not.toBeNull();
    expect(validateAcpInstanceId("-leading-dash", [], "add")).not.toBeNull();
    expect(validateAcpInstanceId("bad space", [], "add")).not.toBeNull();
    expect(validateAcpInstanceId("bad.dot", [], "add")).not.toBeNull();
    expect(validateAcpInstanceId("a".repeat(65), [], "add")).not.toBeNull();

    for (const reserved of ["pi", "codex", "antigravity", "claude"]) {
      expect(validateAcpInstanceId(reserved, [], "add")).toContain("collides");
    }

    expect(validateAcpInstanceId("acp-omp", ["acp-omp"], "add")).toContain("already exists");
    expect(validateAcpInstanceId("acp-omp", ["acp-omp"], "edit")).toBeNull();
    expect(validateAcpInstanceId("acp_custom-2", ["acp-omp"], "add")).toBeNull();
  });

  test("parses and validates KEY=VALUE env lines", () => {
    expect(parseAcpEnvLines("")).toEqual({ env: {}, error: null });
    expect(parseAcpEnvLines("\n  \n")).toEqual({ env: {}, error: null });

    const parsed = parseAcpEnvLines("API_KEY=abc=123=\nEMPTY_VAL=\n  MODE=strict ");
    expect(parsed.error).toBeNull();
    expect(parsed.env).toEqual({
      API_KEY: "abc=123=",
      EMPTY_VAL: "",
      MODE: "strict ",
    });

    expect(parseAcpEnvLines("MISSING_EQUALS").error).toContain("Line 1");
    expect(parseAcpEnvLines("=no-key").error).toContain("empty");
    expect(parseAcpEnvLines("BAD KEY=val").error).toContain("invalid");
    expect(parseAcpEnvLines("FOO=1\nFOO=2").error).toContain("duplicate");
    expect(parseAcpEnvLines("FOO=a\0b").error).toContain("NUL");
  });

  test("parses args one per line and rejects NUL bytes", () => {
    expect(parseAcpArgsText("")).toEqual({ args: [], error: null });
    expect(parseAcpArgsText(" --acp \n\n--config /tmp/a b.json\n")).toEqual({
      args: ["--acp", "--config /tmp/a b.json"],
      error: null,
    });
    expect(parseAcpArgsText("ok\nbad\0arg").error).toContain("line 2");
  });

  test("edit draft defaults to keep mode and omits env on save", () => {
    const draft = createAcpAgentDraftFromConfig(EXISTING[0]!);
    expect(draft.envMode).toBe("keep");
    expect(draft.envText).toBe("");
    expect(draft.argsText).toBe("--acp");

    const checked = validateAcpAgentDraft(
      { ...draft, displayName: "OMP v2" },
      EXISTING,
      "edit",
    );
    expect(hasValidationErrors(checked.errors)).toBe(false);

    const payload = buildAcpAgentConfig(
      { ...draft, displayName: "OMP v2" },
      "edit",
      checked.parsedArgs,
      checked.parsedEnv,
    );
    expect("env" in payload).toBe(false);
    expect(payload.displayName).toBe("OMP v2");
    expect(payload.instanceId).toBe("acp-omp");
  });

  test("edit payload sends empty object when cleared and parsed map when replaced", () => {
    const base = createAcpAgentDraftFromConfig(EXISTING[0]!);

    const cleared = buildAcpAgentConfig(
      { ...base, envMode: "clear" },
      "edit",
      ["--acp"],
      null,
    );
    expect("env" in cleared).toBe(true);
    expect(cleared.env).toEqual({});

    const replaceDraft = {
      ...base,
      envMode: "replace" as const,
      envText: "TOKEN=next-secret\nREGION=us",
    };
    const checked = validateAcpAgentDraft(replaceDraft, EXISTING, "edit");
    expect(hasValidationErrors(checked.errors)).toBe(false);

    const replaced = buildAcpAgentConfig(
      replaceDraft,
      "edit",
      checked.parsedArgs,
      checked.parsedEnv,
    );
    expect(replaced.env).toEqual({ TOKEN: "next-secret", REGION: "us" });
  });

  test("add payload omits env when empty and validates required fields", () => {
    const empty = createEmptyAcpAgentDraft();
    const invalid = validateAcpAgentDraft(empty, EXISTING, "add");
    expect(invalid.errors.instanceId).toBeDefined();
    expect(invalid.errors.displayName).toBeDefined();
    expect(invalid.errors.command).toBeDefined();

    const validNoEnv = {
      ...empty,
      instanceId: "acp-new",
      displayName: "New ACP",
      command: "/usr/bin/new-acp",
      defaultModel: "   ",
    };
    const checked = validateAcpAgentDraft(validNoEnv, EXISTING, "add");
    expect(hasValidationErrors(checked.errors)).toBe(false);
    const built = buildAcpAgentConfig(validNoEnv, "add", checked.parsedArgs, checked.parsedEnv);
    expect("env" in built).toBe(false);
    expect(built.defaultModel).toBeNull();
    expect(built.enabled).toBe(true);

    const withEnv = buildAcpAgentConfig(
      { ...validNoEnv, envText: "KEY=val" },
      "add",
      [],
      { KEY: "val" },
    );
    expect(withEnv.env).toEqual({ KEY: "val" });
  });

  test("upsert, toggle, and delete preserve untouched agents without adding env", () => {
    const toggled = buildAcpAgentListForToggle(EXISTING, "acp-omp", false);
    expect(toggled[0]!.enabled).toBe(false);
    expect("env" in toggled[0]!).toBe(false);
    expect("env" in toggled[1]!).toBe(false);
    expect(toggled[1]!.enabled).toBe(false);

    const added: AcpAgentConfig = {
      instanceId: "acp-third",
      displayName: "Third",
      command: "third-acp",
      args: ["--stdio"],
      enabled: true,
    };
    const upserted = buildAcpAgentListForUpsert(EXISTING, added, "add");
    expect(upserted).toHaveLength(3);

    const replaced = buildAcpAgentListForUpsert(
      upserted,
      { ...added, displayName: "Third v2" },
      "edit",
    );
    expect(replaced).toHaveLength(3);
    expect(replaced[2]!.displayName).toBe("Third v2");

    const deleted = buildAcpAgentListForDelete(replaced, "acp-omp");
    expect(deleted.map((a) => a.instanceId)).toEqual(["acp-kimi", "acp-third"]);
    expect(formatAcpCommandPreview(added)).toBe("third-acp --stdio");
    expect(formatAcpCommandPreview(EXISTING[1]!)).toBe("kimi-acp");
  });

  test("preserves original args verbatim on edit when argsText is unchanged", () => {
    const weirdArgsAgent: AcpAgentConfig = {
      instanceId: "acp-weird",
      displayName: "Weird Args",
      command: "weird-acp",
      args: ["  --flag  ", "", "trailing "],
      enabled: true,
    };
    const draft = createAcpAgentDraftFromConfig(weirdArgsAgent);
    const unchanged = validateAcpAgentDraft(
      { ...draft, displayName: "Weird Args v2" },
      [weirdArgsAgent],
      "edit",
    );
    expect(hasValidationErrors(unchanged.errors)).toBe(false);
    expect(unchanged.parsedArgs).toEqual(["  --flag  ", "", "trailing "]);

    const changed = validateAcpAgentDraft(
      { ...draft, argsText: " --next \n\n--arg" },
      [weirdArgsAgent],
      "edit",
    );
    expect(hasValidationErrors(changed.errors)).toBe(false);
    expect(changed.parsedArgs).toEqual(["--next", "--arg"]);
  });

  test("back-to-back queued toggles with delayed saves preserve both changes", async () => {
    const envA = "env-a" as EnvironmentId;
    const enqueue = createSettingsWriteQueue();
    const epochs = createSettingsEpochTracker();
    let settingsByEnv: Record<string, ServerSettings | null> = {
      [envA]: {
        ...DEFAULT_SERVER_SETTINGS,
        acpAgents: [
          { ...EXISTING[0]!, enabled: true },
          { ...EXISTING[1]!, enabled: true },
        ],
      },
    };
    const releases: Array<() => void> = [];
    const entered: Array<() => void> = [];
    const waitEntered = [
      new Promise<void>((resolve) => {
        entered.push(resolve);
      }),
      new Promise<void>((resolve) => {
        entered.push(resolve);
      }),
    ];
    const seenSaves: AcpAgentConfig[][] = [];

    const registry = {
      saveServerSettings: async (_envId: EnvironmentId, settings: ServerSettings) => {
        const idx = seenSaves.length;
        seenSaves.push(settings.acpAgents ?? []);
        entered[idx]?.();
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return settings;
      },
    };

    const toggleA = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: envA,
      getSettingsByEnv: () => settingsByEnv,
      patch: (baseline) => ({
        acpAgents: buildAcpAgentListForToggle(baseline.acpAgents ?? [], "acp-omp", false),
      }),
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [envA]: saved };
      },
    });

    const toggleB = enqueueSingleEnvironmentSettingsSave({
      enqueue,
      epochs,
      registry,
      environmentId: envA,
      getSettingsByEnv: () => settingsByEnv,
      patch: (baseline) => ({
        acpAgents: buildAcpAgentListForToggle(baseline.acpAgents ?? [], "acp-kimi", false),
      }),
      onSaved: (saved) => {
        settingsByEnv = { ...settingsByEnv, [envA]: saved };
      },
    });

    await waitEntered[0]!;
    expect(releases).toHaveLength(1);
    releases[0]!();

    await waitEntered[1]!;
    expect(releases).toHaveLength(2);
    releases[1]!();

    const [, savedB] = await Promise.all([toggleA, toggleB]);
    expect(seenSaves[0]!.map((a) => [a.instanceId, a.enabled])).toEqual([
      ["acp-omp", false],
      ["acp-kimi", true],
    ]);
    expect(savedB?.acpAgents?.map((a) => [a.instanceId, a.enabled])).toEqual([
      ["acp-omp", false],
      ["acp-kimi", false],
    ]);
  });

  test("never leaks env A agents into env B when B reload fails and blocks mutations", () => {
    const envA = "env-a" as EnvironmentId;
    const envB = "env-b" as EnvironmentId;
    const settingsByEnv: Record<string, ServerSettings | null> = {
      [envA]: { ...DEFAULT_SERVER_SETTINGS, acpAgents: [EXISTING[0]!] },
      [envB]: { ...DEFAULT_SERVER_SETTINGS, acpAgents: [EXISTING[1]!] },
    };

    const failedB = resolveScopedAcpAgentsState({
      environmentId: envB,
      isAllMachinesScope: false,
      settingsByEnv,
      settingsError: "network timeout",
      settingsLoading: false,
    });
    expect(failedB.acpAgents.map((a) => a.instanceId)).toEqual(["acp-kimi"]);
    expect(failedB.hasBaseline).toBe(true);
    expect(failedB.loadError).toBe("network timeout");
    expect(failedB.canMutate).toBe(false);

    const uncachedC = resolveScopedAcpAgentsState({
      environmentId: "env-c" as EnvironmentId,
      isAllMachinesScope: false,
      settingsByEnv,
      settingsError: "offline",
      settingsLoading: false,
    });
    expect(uncachedC.acpAgents).toEqual([]);
    expect(uncachedC.hasBaseline).toBe(false);
    expect(uncachedC.canMutate).toBe(false);
  });
});
