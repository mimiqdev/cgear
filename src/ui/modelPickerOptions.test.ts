import { describe, expect, test } from "nsh/test";

import type {
  ProviderCapabilities,
  ProviderInstanceDescriptor,
  ProviderModelInfo,
} from "../contracts";
import {
  buildOptionScopeKey,
  isBooleanModelOption,
  parseBooleanOptionValue,
  resolveModelOptionsState,
  selectionForModelSwitch,
  validateLegacyEffortChange,
  validateModelOptionChange,
  validateRuntimeModeChange,
} from "./modelPickerOptions";

function makeCaps(
  overrides?: Partial<ProviderCapabilities["sessions"]>,
): ProviderCapabilities {
  return {
    sessions: {
      supportsModelSwitchInSession: true,
      supportsRuntimeModeSwitchInSession: true,
      canResumeAfterRestart: true,
      ...overrides,
    },
    turns: {
      supportsInterrupt: true,
      supportsActiveSteering: true,
      supportsQueuedMessages: true,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
    },
    tools: {
      emitsToolStarted: true,
      emitsToolCompleted: true,
      supportsMcpTools: true,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileChangeApproval: true,
      supportsStructuredQuestions: true,
    },
    runtimePolicyEnforcement: "native",
  };
}

function makeProvider(
  overrides?: Partial<ProviderInstanceDescriptor>,
): ProviderInstanceDescriptor {
  return {
    instanceId: "codex:1",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    status: { type: "ready" },
    capabilities: makeCaps(),
    models: [],
    ...overrides,
  };
}

describe("modelPickerOptions", () => {
  test("resolves defaults, marks default choice, and deduplicates options and values", () => {
    const model: ProviderModelInfo = {
      id: "m1",
      options: [
        {
          id: "reasoningEffort",
          values: ["low", "high", "low", "max"],
          default: "high",
        },
        {
          id: "reasoningEffort",
          values: ["ignored"],
          default: "ignored",
        },
        {
          id: "fastMode",
          values: [true, false],
        },
        {
          id: "emptyOpt",
          values: [],
        },
      ],
    };

    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: {
        instanceId: "codex:1",
        model: "m1",
        options: [{ id: "emptyOpt", value: "stale-val" }],
      },
      activeModelInfo: model,
      activeProvider: makeProvider(),
    });

    expect(state.options.length).toBe(2);
    const effort = state.options[0]!;
    expect(effort.values).toEqual(["low", "high", "max"]);
    expect(effort.hasValidDefault).toBe(true);
    expect(effort.defaultValue).toBe("high");
    expect(effort.currentValue).toBe("high");
    expect(effort.choices.find((c) => c.value === "high")?.isDefault).toBe(true);
    expect(effort.choices.find((c) => c.value === "high")?.selected).toBe(true);
    expect(effort.choices.find((c) => c.value === "low")?.isDefault).toBe(false);
    expect(state.effortSuffix).toBe("High");

    const fastMode = state.options[1]!;
    expect(fastMode.kind).toBe("boolean");
    // fastMode defaults to off when no explicit default is declared, even if `true` is first.
    expect(fastMode.checked).toBe(false);
    expect(fastMode.currentValue).toBe(false);
    expect(fastMode.hasValidDefault).toBe(false);

    expect(state.savedUnknownOptions).toEqual([
      {
        key: "emptyOpt",
        label: "Empty Opt",
        display: "stale-val",
        reason: "empty-values",
      },
    ]);
  });

  test("ignores invalid defaults and falls back cleanly", () => {
    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: { instanceId: "codex:1", model: "m1" },
      activeModelInfo: {
        id: "m1",
        options: [
          {
            id: "effort",
            values: ["low", "medium"],
            default: "ultra",
          },
        ],
      },
      activeProvider: makeProvider(),
    });

    const opt = state.options[0]!;
    expect(opt.hasValidDefault).toBe(false);
    expect(opt.defaultValue).toBeNull();
    expect(opt.currentValue).toBe("low");
    expect(opt.choices.every((c) => !c.isDefault)).toBe(true);
    expect(state.effortSuffix).toBe("Low");
  });

  test("handles string boolean options without coercing arbitrary strings to true", () => {
    const stringBoolOption = {
      id: "fastMode",
      values: ["false", "true"],
      default: "false",
    };
    expect(isBooleanModelOption(stringBoolOption)).toBe(true);
    expect(parseBooleanOptionValue("TRUE")).toBe(true);
    expect(parseBooleanOptionValue(" false ")).toBe(false);
    expect(parseBooleanOptionValue("turbo")).toBeNull();

    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: {
        instanceId: "codex:1",
        model: "m1",
        options: [{ id: "fastMode", value: "turbo" }],
      },
      activeModelInfo: { id: "m1", options: [stringBoolOption] },
      activeProvider: makeProvider(),
    });

    const fast = state.options[0]!;
    expect(fast.savedValueInvalid).toBe(true);
    expect(fast.savedValueDisplay).toBe("turbo");
    expect(fast.checked).toBe(false);
    expect(fast.hasValidDefault).toBe(true);
    expect(fast.defaultValue).toBe("false");

    const updated = validateModelOptionChange(state, state.scopeKey, "fastMode", true);
    expect(updated).toEqual({ optionId: "fastMode", value: "true" });
  });

  test("marks stale select option values invalid without highlighting a bogus active button", () => {
    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: {
        instanceId: "codex:1",
        model: "m1",
        options: [
          { id: "reasoningEffort", value: "ultra" },
          { id: "legacyFlag", value: "keep-me" },
        ],
      },
      activeModelInfo: {
        id: "m1",
        options: [
          { id: "reasoningEffort", values: ["low", "high"], default: "low" },
        ],
      },
      activeProvider: makeProvider(),
    });

    const effort = state.options[0]!;
    expect(effort.savedValueInvalid).toBe(true);
    expect(effort.savedValueDisplay).toBe("ultra");
    expect(effort.currentValue).toBeNull();
    expect(effort.choices.every((c) => !c.selected)).toBe(true);
    expect(effort.choices.find((c) => c.value === "low")?.isDefault).toBe(true);
    expect(state.effortSuffix).toBeNull();

    // Selecting the valid default repairs the invalid saved value.
    expect(
      validateModelOptionChange(state, state.scopeKey, "reasoningEffort", "low"),
    ).toEqual({ optionId: "reasoningEffort", value: "low" });
    expect(
      validateModelOptionChange(state, state.scopeKey, "reasoningEffort", "ultra"),
    ).toBeNull();

    expect(state.savedUnknownOptions).toEqual([
      {
        key: "legacyFlag",
        label: "Legacy Flag",
        display: "keep-me",
        reason: "unknown",
      },
    ]);
  });

  test("treats unavailable non-alias models as read-only and blocks stale fallback props", () => {
    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: {
        instanceId: "codex:1",
        model: "removed-model",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "legacyFlag", value: "keep-me" },
        ],
      },
      activeModelInfo: null,
      activeProvider: makeProvider(),
      propModelOptions: [{ id: "reasoningEffort", values: ["low", "high"] }],
      propEffortOptionId: "reasoningEffort",
      propEffortValues: ["low", "high"],
      propEffortValue: "high",
    });

    expect(state.modelIsUnavailable).toBe(true);
    expect(state.options).toEqual([]);
    expect(state.legacyEffort).toBeNull();
    expect(state.effortSuffix).toBeNull();
    expect(state.savedUnknownOptions.map((s) => `${s.key}=${s.display}`)).toEqual([
      "reasoningEffort=high",
      "legacyFlag=keep-me",
    ]);
    expect(state.savedUnknownOptions.every((s) => s.reason === "model-unavailable")).toBe(true);
    expect(
      validateModelOptionChange(state, state.scopeKey, "reasoningEffort", "low"),
    ).toBeNull();
  });

  test("allows fallback props for runtime default aliases missing from catalog", () => {
    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: { instanceId: "antigravity", model: "antigravity-default" },
      activeModelInfo: null,
      activeProvider: makeProvider({ instanceId: "antigravity", driver: "antigravity" }),
      propEffortOptionId: "thought_level",
      propEffortValues: ["low", "high"],
      propEffortValue: "high",
    });

    expect(state.modelIsUnavailable).toBe(false);
    expect(state.legacyEffort?.id).toBe("thought_level");
    expect(state.legacyEffort?.currentValue).toBe("high");
    expect(state.effortSuffix).toBe("High");
    expect(validateLegacyEffortChange(state, state.scopeKey, "low")).toBe("low");
    expect(validateLegacyEffortChange(state, state.scopeKey, "max")).toBeNull();
  });

  test("treats exact catalog model with omitted options as authoritative empty", () => {
    // Rust serde omits empty Vec<ProviderModelOption> over the wire.
    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: {
        instanceId: "codex:1",
        model: "no-opts",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
      activeModelInfo: { id: "no-opts" },
      activeProvider: makeProvider(),
      propEffortOptionId: "reasoningEffort",
      propEffortValues: ["low", "high"],
      propEffortValue: "high",
    });

    expect(state.hasAuthoritativeModelOptions).toBe(true);
    expect(state.options).toEqual([]);
    expect(state.legacyEffort).toBeNull();
    expect(state.effortSuffix).toBeNull();
    expect(state.savedUnknownOptions).toEqual([
      {
        key: "reasoningEffort",
        label: "Effort",
        display: "high",
        reason: "unknown",
      },
    ]);
  });

  test("handles effort and variant option IDs in trigger suffix and duplicate selection entries", () => {
    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: {
        instanceId: "pi:1",
        model: "m1",
        options: [
          { id: "variant", value: "low" },
          { id: "variant", value: "xhigh" },
        ],
      },
      activeModelInfo: {
        id: "m1",
        options: [{ id: "variant", values: ["low", "xhigh"], default: "low" }],
      },
      activeProvider: makeProvider({ instanceId: "pi:1", driver: "pi" }),
    });

    expect(state.options[0]?.currentValue).toBe("xhigh");
    expect(state.effortSuffix).toBe("Extra high");
  });

  test("surfaces provider status and session capability flags", () => {
    const disabled = resolveModelOptionsState({
      environmentId: "env-a",
      selection: { instanceId: "codex:1", model: "m1" },
      activeModelInfo: { id: "m1", options: [] },
      activeProvider: makeProvider({
        enabled: false,
        capabilities: makeCaps({
          supportsModelSwitchInSession: false,
          supportsRuntimeModeSwitchInSession: false,
        }),
      }),
    });
    expect(disabled.providerIsUnavailable).toBe(true);
    expect(disabled.providerNotice).toContain("Provider disabled");
    expect(disabled.modelSwitchRequiresRestart).toBe(true);
    expect(disabled.runtimeModeSwitchRequiresRestart).toBe(true);

    const errored = resolveModelOptionsState({
      environmentId: "env-a",
      selection: { instanceId: "codex:1", model: "m1" },
      activeModelInfo: { id: "m1", options: [] },
      activeProvider: makeProvider({
        status: { type: "error", message: "boom" },
      }),
    });
    expect(errored.providerNotice).toBe("Provider error: boom");
  });

  test("isolates callbacks across scope changes and enforces allowed runtime modes", () => {
    const scopeA = buildOptionScopeKey("env-a", { instanceId: "codex:1", model: "m1" });
    const scopeB = buildOptionScopeKey("env-a", { instanceId: "codex", model: "1:m1" });
    expect(scopeA).not.toBe(scopeB);

    const state = resolveModelOptionsState({
      environmentId: "env-a",
      selection: { instanceId: "codex", model: "1:m1" },
      activeModelInfo: {
        id: "1:m1",
        options: [{ id: "reasoningEffort", values: ["low", "high"] }],
      },
      activeProvider: makeProvider({ instanceId: "codex" }),
    });

    // Stale callback from previous instance/model scope must be dropped.
    expect(validateModelOptionChange(state, scopeA, "reasoningEffort", "high")).toBeNull();
    expect(validateModelOptionChange(state, scopeB, "reasoningEffort", "high")).toEqual({
      optionId: "reasoningEffort",
      value: "high",
    });

    // Runtime mode validation rejects blocked or unknown values.
    expect(validateRuntimeModeChange("auto", ["approval-required", "auto"])).toBe("auto");
    expect(
      validateRuntimeModeChange("full-access", ["approval-required", "auto"]),
    ).toBeNull();
    expect(validateRuntimeModeChange("bogus", ["approval-required"])).toBeNull();
    expect(validateRuntimeModeChange(null, ["approval-required"])).toBeNull();
  });
});

test("switch restores supported model traits and rejects stale or foreign instance values", () => {
  const info: ProviderModelInfo = {
    id: "target", label: "Target", options: [
      { id: "fastMode", values: [true, false] },
      { id: "serviceTier", values: ["priority", "standard"], default: "standard" },
      { id: "thinking", values: ["low", "high"], default: "low" },
    ],
  };
  const from = {
    instanceId: "pi", model: "other",
    options: [{ id: "fastMode", value: true }, { id: "thinking", value: "high" }],
  };
  const saved = { instanceId: "pi", model: "target", options: [
    { id: "serviceTier", value: "priority" }, { id: "thinking", value: "removed" },
    { id: "obsolete", value: true },
  ] };
  expect(selectionForModelSwitch("pi", "target", info, from, saved).options).toEqual([
    { id: "fastMode", value: false }, { id: "serviceTier", value: "priority" },
    { id: "thinking", value: "low" },
  ]);
  expect(selectionForModelSwitch("pi", "target", info, from, null).options).toEqual([
    { id: "fastMode", value: true }, { id: "serviceTier", value: "standard" },
    { id: "thinking", value: "high" },
  ]);
  expect(selectionForModelSwitch("other", "target", info, from, saved).options).toEqual([
    { id: "fastMode", value: false }, { id: "serviceTier", value: "standard" },
    { id: "thinking", value: "low" },
  ]);
  expect(selectionForModelSwitch("pi", "target", { id: "target" }, from, saved).options).toBe(undefined);
});
