import { describe, expect, test } from "nsh/test";

import type {
  ProjectShell,
  ProviderInstanceDescriptor,
  TopicMemoryEntry,
  TopicShell,
} from "../contracts";
import {
  allowedWorkerCeilingModes,
  describeDelegationChange,
  filterVisibleTopics,
  formatEnvironmentChoiceLabel,
  formatLeadModeLabel,
  formatRuntimeCeilingLabel,
  isOptimisticLockConflict,
  isTopicLeadThread,
  listEligibleLeadModelOptions,
  loadLastUsedLeadModel,
  narrowRuntimeModeToCeiling,
  reconcileLeadModelSelection,
  resolveDefaultLeadEnvironmentId,
  resolveEffectiveProjectId,
  resolveTopicBoundProjectId,
  resolveTopicBoundProjectIds,
  resolveTopicEnforcementBadge,
  resolveTopicProjectsIndicator,
  saveLastUsedLeadModel,
  selectLeadProviderAndModel,
  slugifyTopicInput,
  sortSidebarTopics,
  sortTopicMemoryEntries,
  visibleUserProjects,
} from "./topicUiLogic";

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic_1",
    slug: "auth-migration",
    title: "Auth Migration",
    briefMd: "Migrate auth.",
    briefRevision: 1,
    leadThreadId: "th_lead_1",
    leadMode: "read_only",
    strictEnforcement: true,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 15,
    status: "active",
    revision: 1,
    projects: [],
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

function makeMemory(overrides: Partial<TopicMemoryEntry> = {}): TopicMemoryEntry {
  return {
    id: "tmem_1",
    topicId: "topic_1",
    slug: "entry-1",
    kind: "fact",
    summary: "body",
    injectionScope: "on_demand",
    content: "body",
    status: "active",
    locked: false,
    author: "user",
    revision: 1,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

describe("topicUiLogic", () => {
  test("slugifyTopicInput normalizes titles and falls back for non-ascii", () => {
    expect(slugifyTopicInput("  Topic + Lead Agent!  ")).toBe("topic-lead-agent");
    expect(slugifyTopicInput("中文主题")).toMatch(/^topic-[a-z0-9]+$/);
  });

  test("filterVisibleTopics separates active and archived topics", () => {
    const active = makeTopic({ id: "t1", status: "active" });
    const archived = makeTopic({ id: "t2", status: "archived", archivedAt: "2026-12-26T11:00:00Z" });
    expect(filterVisibleTopics([active, archived], false).map((t) => t.id)).toEqual(["t1"]);
    expect(filterVisibleTopics([active, archived], true).map((t) => t.id)).toEqual(["t2"]);
  });

  test("visibleUserProjects returns all projects", () => {
    const projects: ProjectShell[] = [
      {
        id: "p1",
        title: "cgear",
        workspaceRoot: "/repo/cgear",
        defaultModelSelection: null,
        archivedAt: null,
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ];
    expect(visibleUserProjects(projects).map((p) => p.id)).toEqual(["p1"]);
  });

  test("resolveTopicEnforcementBadge flags strict conflict on advisory and unsupported", () => {
    expect(resolveTopicEnforcementBadge("enforced", true).strictConflict).toBe(false);
    expect(resolveTopicEnforcementBadge("advisory", false).strictConflict).toBe(false);
    expect(resolveTopicEnforcementBadge("advisory", true).strictConflict).toBe(true);
    expect(resolveTopicEnforcementBadge("unsupported", false).strictConflict).toBe(true);
  });

  test("sortTopicMemoryEntries prioritizes active and locked entries first", () => {
    const sorted = sortTopicMemoryEntries([
      makeMemory({ id: "m1", slug: "sup", status: "superseded", locked: true, updatedAt: "2026-12-26T12:00:00Z" }),
      makeMemory({ id: "m2", slug: "unlocked", status: "active", locked: false, updatedAt: "2026-12-26T12:00:00Z" }),
      makeMemory({ id: "m3", slug: "locked", status: "active", locked: true, updatedAt: "2026-12-25T10:00:00Z" }),
    ]);
    expect(sorted.map((e) => e.id)).toEqual(["m3", "m2", "m1"]);
  });

  test("formatRuntimeCeilingLabel and isOptimisticLockConflict", () => {
    expect(formatRuntimeCeilingLabel("full-access")).toBe("Full access");
    expect(isOptimisticLockConflict("expectedBriefRevision mismatch: expected 2")).toBe(true);
    expect(isOptimisticLockConflict("network offline")).toBe(false);
  });

  test("selectLeadProviderAndModel matches providerInstanceId and modelSelection.instanceId without falling back to disabled Pi", () => {
    const makeProvider = (
      instanceId: string,
      enabled: boolean,
      leadEnforcement: "enforced" | "advisory" | "unsupported",
      modelId: string,
    ): ProviderInstanceDescriptor => ({
      instanceId,
      driver: instanceId === "codex" ? "codex" : instanceId === "pi" ? "pi" : "antigravity",
      displayName: instanceId,
      enabled,
      status: { type: "ready" },
      capabilities: {
        sessions: {
          supportsModelSwitchInSession: true,
          supportsRuntimeModeSwitchInSession: true,
          canResumeAfterRestart: true,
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
        leadEnforcement,
      },
      models: [{ id: modelId, label: modelId, isDefault: true, options: [] }],
    });

    const piDisabled = makeProvider("pi", false, "enforced", "pi-default");
    const codexEnforced = makeProvider("codex", true, "enforced", "gpt-5.4");
    const agyAdvisory = makeProvider("agy", true, "advisory", "gemini-neon");

    const res = selectLeadProviderAndModel([piDisabled, codexEnforced], {}, true);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.providerInstanceId).toBe("codex");
      expect(res.modelSelection.instanceId).toBe("codex");
      expect(res.modelSelection.model).toBe("gpt-5.4");
    }

    // Strict mode must refuse when only advisory providers are enabled.
    const strictFail = selectLeadProviderAndModel([agyAdvisory], {}, true);
    expect(strictFail.ok).toBe(false);

    // Non-strict mode accepts advisory provider with matching model instanceId.
    const nonStrict = selectLeadProviderAndModel([agyAdvisory], {}, false);
    expect(nonStrict.ok).toBe(true);
    if (nonStrict.ok) {
      expect(nonStrict.providerInstanceId).toBe("agy");
      expect(nonStrict.modelSelection.instanceId).toBe("agy");
      expect(nonStrict.modelSelection.model).toBe("gemini-neon");
    }

    // Enabled enforced provider with error status and empty models must be skipped in favor of ready provider.
    const piBroken: ProviderInstanceDescriptor = {
      ...piDisabled,
      enabled: true,
      status: { type: "error", message: "binary missing" },
      models: [],
    };
    const skipBroken = selectLeadProviderAndModel([piBroken, codexEnforced], {}, true);
    expect(skipBroken.ok).toBe(true);
    if (skipBroken.ok) {
      expect(skipBroken.providerInstanceId).toBe("codex");
      expect(skipBroken.modelSelection.instanceId).toBe("codex");
      expect(skipBroken.modelSelection.model).toBe("gpt-5.4");
    }

    // Only broken provider available must fail cleanly instead of selecting it.
    const onlyBroken = selectLeadProviderAndModel([piBroken], {}, false);
    expect(onlyBroken.ok).toBe(false);
  });

  test("narrowRuntimeModeToCeiling and allowedWorkerCeilingModes clamp to session ceiling", () => {
    expect(narrowRuntimeModeToCeiling("full-access", "auto")).toBe("auto");
    expect(narrowRuntimeModeToCeiling("approval-required", "auto")).toBe("approval-required");
    expect(allowedWorkerCeilingModes("auto-accept-edits")).toEqual([
      "approval-required",
      "auto-accept-edits",
    ]);
  });

  test("sortSidebarTopics keeps stable createdAt order regardless of updatedAt mutations", () => {
    const older = makeTopic({
      id: "topic_old",
      createdAt: "2026-12-26T08:00:00Z",
      updatedAt: "2026-12-26T20:00:00Z",
    });
    const newer = makeTopic({
      id: "topic_new",
      createdAt: "2026-12-26T12:00:00Z",
      updatedAt: "2026-12-26T12:00:00Z",
    });
    expect(sortSidebarTopics([older, newer]).map((t) => t.id)).toEqual([
      "topic_new",
      "topic_old",
    ]);
  });

  test("resolveDefaultLeadEnvironmentId prefers primary project env, then local, then active", () => {
    const envs = [
      { environmentId: "env_remote", host: "10.0.0.12" },
      { environmentId: "env_local", host: "127.0.0.1" },
      { environmentId: "env_remote_2", host: "192.168.1.40" },
    ];

    expect(
      resolveDefaultLeadEnvironmentId({
        environments: envs,
        primaryProjectEnvironmentId: "env_remote_2",
        activeEnvironmentId: "env_local",
      }),
    ).toBe("env_remote_2");

    // Unbound topic falls back to local environment even if a remote env is active.
    expect(
      resolveDefaultLeadEnvironmentId({
        environments: envs,
        primaryProjectEnvironmentId: null,
        activeEnvironmentId: "env_remote",
      }),
    ).toBe("env_local");

    // When no local environment exists, fall back to active environment.
    expect(
      resolveDefaultLeadEnvironmentId({
        environments: [envs[0]!, envs[2]!],
        primaryProjectEnvironmentId: null,
        activeEnvironmentId: "env_remote_2",
      }),
    ).toBe("env_remote_2");

    expect(formatEnvironmentChoiceLabel({ displayName: "Dev Box", host: "localhost" })).toBe(
      "Dev Box (Local)",
    );
    expect(formatEnvironmentChoiceLabel({ displayName: "Build", host: "10.0.0.12" })).toBe(
      "Build",
    );
    // Colliding display names include host:port for disambiguation.
    const dupEnvs = [
      { displayName: "Build", host: "10.0.0.12", port: 7319 },
      { displayName: "Build", host: "10.0.0.13", port: 7320 },
    ];
    expect(formatEnvironmentChoiceLabel(dupEnvs[0]!, dupEnvs)).toBe("Build (10.0.0.12:7319)");
    expect(formatEnvironmentChoiceLabel(dupEnvs[1]!, dupEnvs)).toBe("Build (10.0.0.13:7320)");
  });

  test("isTopicLeadThread matches lead threads only", () => {
    const topic = makeTopic({ leadThreadId: "th_lead_1" });
    expect(isTopicLeadThread({ threadId: null, topicByLeadThread: topic })).toBe(false);
    expect(isTopicLeadThread({ threadId: "th_lead_1", topicByLeadThread: topic })).toBe(true);
    expect(
      isTopicLeadThread({
        threadId: "th_worker_1",
        topicByLeadThread: null,
      }),
    ).toBe(false);
    expect(
      isTopicLeadThread({
        threadId: "th_normal_1",
        topicByLeadThread: null,
      }),
    ).toBe(false);
  });

  test("resolveTopicBoundProjectId and resolveEffectiveProjectId resolve primary, fallback, and unbound projects", () => {
    const projects: ProjectShell[] = [
      {
        id: "proj_scratch_1",
        title: "Scratch",
        workspaceRoot: "/tmp/scratch",
        defaultModelSelection: null,
        archivedAt: null,
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        id: "proj_a",
        title: "Repo A",
        workspaceRoot: "/repo/a",
        defaultModelSelection: null,
        archivedAt: null,
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        id: "proj_b",
        title: "Repo B",
        workspaceRoot: "/repo/b",
        defaultModelSelection: null,
        archivedAt: null,
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ];

    const primaryTopic = makeTopic({
      projects: [
        { topicId: "topic_1", projectId: "proj_a", isPrimary: false, note: "", addedAt: "2026-12-26T10:00:00Z" },
        { topicId: "topic_1", projectId: "proj_b", isPrimary: true, note: "", addedAt: "2026-12-26T10:00:00Z" },
      ],
    });
    const noPrimaryTopic = makeTopic({
      projects: [
        { topicId: "topic_1", projectId: "proj_a", isPrimary: false, note: "", addedAt: "2026-12-26T10:00:00Z" },
        { topicId: "topic_1", projectId: "proj_b", isPrimary: false, note: "", addedAt: "2026-12-26T10:00:00Z" },
      ],
    });
    const unboundTopic = makeTopic({ projects: [] });

    expect(resolveTopicBoundProjectId(primaryTopic, projects)).toBe("proj_b");
    expect(resolveTopicBoundProjectId(noPrimaryTopic, projects)).toBe("proj_a");
    expect(resolveTopicBoundProjectId(unboundTopic, projects)).toBe(null);

    expect(
      resolveTopicBoundProjectIds(
        makeTopic({
          projects: [
            { topicId: "topic_1", projectId: "proj_a", isPrimary: false, note: "", addedAt: "2026-12-26T10:00:00Z" },
            { topicId: "topic_1", projectId: "proj_missing", isPrimary: false, note: "", addedAt: "2026-12-26T10:00:00Z" },
            { topicId: "topic_1", projectId: "proj_b", isPrimary: true, note: "", addedAt: "2026-12-26T10:00:00Z" },
            { topicId: "topic_1", projectId: "proj_a", isPrimary: false, note: "", addedAt: "2026-12-26T10:00:00Z" },
          ],
        }),
        projects,
      ),
    ).toEqual(["proj_b", "proj_a"]);
    expect(resolveTopicBoundProjectIds(unboundTopic, projects)).toEqual([]);

    expect(
      resolveEffectiveProjectId({
        thread: { id: "th_lead_1", projectId: "proj_scratch_1" },
        topics: [primaryTopic],
        projects,
        fallbackProjectId: "proj_scratch_1",
      }),
    ).toBe("proj_b");
    expect(
      resolveEffectiveProjectId({
        thread: { id: "th_lead_1", projectId: "proj_scratch_1" },
        topics: [noPrimaryTopic],
        projects,
      }),
    ).toBe("proj_a");
    expect(
      resolveEffectiveProjectId({
        thread: { id: "th_lead_1", projectId: "proj_scratch_1" },
        topics: [unboundTopic],
        projects,
        fallbackProjectId: "proj_scratch_1",
      }),
    ).toBe(null);
    expect(
      resolveEffectiveProjectId({
        thread: { id: "th_worker_1", projectId: "proj_a" },
        topics: [primaryTopic],
        projects,
      }),
    ).toBe("proj_a");
    expect(
      resolveEffectiveProjectId({
        thread: null,
        topics: [primaryTopic],
        projects,
        fallbackProjectId: null,
      }),
    ).toBe(null);
    expect(
      resolveEffectiveProjectId({
        thread: null,
        topics: [primaryTopic],
        projects,
        fallbackProjectId: "proj_a",
      }),
    ).toBe("proj_a");
  });

  test("formatLeadModeLabel and selectLeadProviderAndModel support full mode", () => {
    expect(formatLeadModeLabel("read_only")).toBe("Read-only");
    expect(formatLeadModeLabel("full")).toBe("Full");

    const unsupported: ProviderInstanceDescriptor = {
      instanceId: "pi",
      driver: "pi",
      displayName: "pi",
      enabled: true,
      status: { type: "ready" },
      capabilities: {
        sessions: {
          supportsModelSwitchInSession: true,
          supportsRuntimeModeSwitchInSession: true,
          canResumeAfterRestart: true,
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
        leadEnforcement: "unsupported",
      },
      models: [{ id: "m1", label: "M1", isDefault: true, options: [] }],
    };
    const roResult = selectLeadProviderAndModel([unsupported], {}, true, "read_only");
    expect(roResult.ok).toBe(false);

    const fullResult = selectLeadProviderAndModel([unsupported], {}, true, "full");
    expect(fullResult).toEqual({
      ok: true,
      providerInstanceId: "pi",
      modelSelection: { instanceId: "pi", model: "m1", options: [] },
    });
    expect(
      listEligibleLeadModelOptions([unsupported], {}, true, "full").map((o) => o.modelId),
    ).toEqual(["m1"]);
  });

  test("lead model options, preferences, and reconciliation handle env switch and strict mode", () => {
    const makeProvider = (
      instanceId: string,
      displayName: string,
      leadEnforcement: "enforced" | "advisory" | "unsupported",
      models: Array<{ id: string; label?: string; isDefault?: boolean }>,
    ): ProviderInstanceDescriptor => ({
      instanceId,
      driver: instanceId === "codex" ? "codex" : instanceId === "pi" ? "pi" : "antigravity",
      displayName,
      enabled: true,
      status: { type: "ready" },
      capabilities: {
        sessions: {
          supportsModelSwitchInSession: true,
          supportsRuntimeModeSwitchInSession: true,
          canResumeAfterRestart: true,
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
        leadEnforcement,
      },
      models: models.map((m) => ({
        id: m.id,
        label: m.label ?? m.id,
        isDefault: m.isDefault,
        options: [],
      })),
    });

    const codex = makeProvider("codex", "Codex", "enforced", [
      { id: "gpt-5.4", isDefault: true },
      { id: "gpt-5.4-mini" },
    ]);
    const agy = makeProvider("agy", "Antigravity", "advisory", [
      { id: "gemini-neon", isDefault: true },
    ]);
    const unsupported = makeProvider("raw", "Unsupported", "unsupported", [{ id: "x" }]);

    // Eligible options exclude unsupported always and advisory in strict mode.
    expect(
      listEligibleLeadModelOptions([codex, agy, unsupported], {}, false).map((o) => o.modelId),
    ).toEqual(["gpt-5.4", "gpt-5.4-mini", "gemini-neon"]);
    expect(
      listEligibleLeadModelOptions([codex, agy, unsupported], {}, true).map((o) => o.modelId),
    ).toEqual(["gpt-5.4", "gpt-5.4-mini"]);
    expect(
      listEligibleLeadModelOptions([codex, agy, unsupported], {}, true, "full").map(
        (o) => o.modelId,
      ),
    ).toEqual(["gpt-5.4", "gpt-5.4-mini", "gemini-neon", "x"]);

    // Colliding display labels on the same provider are disambiguated with model IDs.
    const collidingPi = makeProvider("pi", "Pi", "enforced", [
      { id: "verify/lab/pro", label: "Pro" },
      { id: "other/pro", label: "Pro" },
      { id: "unique-id", label: "Unique" },
    ]);
    expect(
      listEligibleLeadModelOptions([collidingPi], {}, true).map((o) => o.label),
    ).toEqual(["Pro (verify/lab/pro)", "Pro (other/pro)", "Unique"]);

    // Preferred model overrides default when eligible and preserves compatible options.
    const codexWithOpt: ProviderInstanceDescriptor = {
      ...codex,
      models: [
        {
          id: "gpt-5.4",
          label: "gpt-5.4",
          isDefault: true,
          options: [{ id: "effort", values: ["low", "high"], default: "low" }],
        },
        { id: "gpt-5.4-mini", label: "gpt-5.4-mini", options: [] },
      ],
    };
    const withOptions = selectLeadProviderAndModel([codexWithOpt], {}, true, "read_only", {
      preferredModel: {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [
          { id: "effort", value: "high" },
          { id: "stale_opt", value: true },
        ],
      },
    });
    expect(withOptions.ok && withOptions.modelSelection.options).toEqual([
      { id: "effort", value: "high" },
    ]);

    // Disallowed option values for a valid option ID must also be stripped.
    const withInvalidValue = selectLeadProviderAndModel([codexWithOpt], {}, true, "read_only", {
      preferredModel: {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [{ id: "effort", value: "extreme" }],
      },
    });
    expect(withInvalidValue.ok && withInvalidValue.modelSelection.options).toEqual([]);

    // Explicit current selection in reconcileLeadModelSelection uses the same option-value validation.
    const reconciledInvalid = reconcileLeadModelSelection(
      {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [
          { id: "effort", value: "high" },
          { id: "effort", value: "invalid" },
          { id: "unknown", value: true },
        ],
      },
      [codexWithOpt],
      {},
      true,
      "read_only",
    );
    expect(reconciledInvalid.ok && reconciledInvalid.modelSelection.options).toEqual([
      { id: "effort", value: "high" },
    ]);

    // Preferred model overrides default when eligible; last-used overrides recent.
    const preferred = selectLeadProviderAndModel([codex, agy], {}, false, "read_only", {
      preferredModel: { instanceId: "agy", model: "gemini-neon", options: [] },
      lastUsedLeadModel: { instanceId: "codex", model: "gpt-5.4-mini", options: [] },
    });
    expect(preferred.ok && preferred.modelSelection.model).toBe("gemini-neon");

    // In strict mode, advisory preferred model is skipped and last-used enforced model wins.
    const strictPref = selectLeadProviderAndModel([codex, agy], {}, true, "read_only", {
      preferredModel: { instanceId: "agy", model: "gemini-neon", options: [] },
      lastUsedLeadModel: { instanceId: "codex", model: "gpt-5.4-mini", options: [] },
    });
    expect(strictPref.ok && strictPref.modelSelection.model).toBe("gpt-5.4-mini");

    // Switching to an environment where the previously selected model does not exist resets cleanly.
    const remotePi = makeProvider("pi", "Pi", "enforced", [{ id: "deepseek-flash", isDefault: true }]);
    const switched = reconcileLeadModelSelection(
      { instanceId: "codex", model: "gpt-5.4-mini", options: [] },
      [remotePi],
      {},
      true,
      "read_only",
    );
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.providerInstanceId).toBe("pi");
      expect(switched.modelSelection.model).toBe("deepseek-flash");
    }

    // Keeping a valid model across environment switch preserves it.
    const kept = reconcileLeadModelSelection(
      { instanceId: "codex", model: "gpt-5.4-mini", options: [] },
      [codex],
      {},
      true,
      "read_only",
    );
    expect(kept.ok && kept.modelSelection.model).toBe("gpt-5.4-mini");

    // Memory-backed storage persists last-used Lead model per environment.
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
    };
    saveLastUsedLeadModel(
      "env_a",
      { instanceId: "codex", model: "gpt-5.4-mini", options: [] },
      fakeStorage,
    );
    expect(loadLastUsedLeadModel("env_a", fakeStorage)).toEqual({
      instanceId: "codex",
      model: "gpt-5.4-mini",
      options: [],
    });
    expect(loadLastUsedLeadModel("env_b", fakeStorage)).toBeNull();
  });
});

describe("resolveTopicProjectsIndicator", () => {
  test("hides the indicator for zero or one bound project", () => {
    expect(resolveTopicProjectsIndicator(0)).toBe(null);
    expect(resolveTopicProjectsIndicator(1)).toBe(null);
  });

  test("shows the count and an explicit label for two or more", () => {
    expect(resolveTopicProjectsIndicator(2)).toEqual({ count: "2", label: "2 bound projects" });
    expect(resolveTopicProjectsIndicator(12)).toEqual({ count: "12", label: "12 bound projects" });
  });
});

describe("describeDelegationChange", () => {
  test("names the constraint and both revisions, and says a withdrawn rule no longer applies", () => {
    expect(
      describeDelegationChange({ kind: "constraint_revised", slug: "api-v2", fromRevision: 1, toRevision: 3 }),
    ).toBe("Constraint api-v2 revised (rev 1 → 3)");
    expect(describeDelegationChange({ kind: "constraint_withdrawn", slug: "api-v1", fromRevision: 2 })).toBe(
      "Constraint api-v1 withdrawn (was rev 2)",
    );
    expect(describeDelegationChange({ kind: "correction_added", itemId: "item_1" })).toBe(
      "New message to the Lead",
    );
  });
});
