import { expect, test } from "nsh/test";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ProviderInstanceDescriptor,
} from "../contracts";
import {
  SETTINGS_SEARCH_ITEMS,
  computeProjectModelInheritance,
  nextSearchResultIndex,
  normalizeSettingsSearchQuery,
  projectResetScopeKey,
  resolveProviderDefaultModelLabel,
  searchSettingsItems,
  settingsScopeBadgeLabel,
  shouldApplyScopedModelResult,
  shouldClearSearchOnEscape,
} from "./settingsSearch";

function makeProvider(
  instanceId: string,
  displayName: string,
  models: Array<{ id: string; label?: string; isDefault?: boolean }>,
  options?: { enabled?: boolean; ready?: boolean },
): ProviderInstanceDescriptor {
  return {
    instanceId,
    driver: "pi",
    displayName,
    enabled: options?.enabled ?? true,
    status: options?.ready === false ? { type: "unavailable", reason: "missing" } : { type: "ready" },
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
    },
    models: models.map((m) => ({
      id: m.id,
      label: m.label,
      isDefault: m.isDefault ?? false,
      options: [],
    })),
  };
}

function makeProject(
  id: string,
  title: string,
  defaultModel: { instanceId: string; model: string } | null = null,
  archivedAt: string | null = null,
): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot: `/srv/${id}`,
    defaultModelSelection: defaultModel,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    archivedAt,
  };
}

test("normalizeSettingsSearchQuery trims, lowercases, and collapses whitespace", () => {
  expect(normalizeSettingsSearchQuery("  Auto   Compact\tIdle  ")).toBe(
    "auto compact idle",
  );
  expect(normalizeSettingsSearchQuery("   ")).toBe("");
});

test("searchSettingsItems returns empty for blank query and ranks exact title matches first", () => {
  expect(searchSettingsItems("")).toEqual([]);
  expect(searchSettingsItems("   ")).toEqual([]);

  const exact = searchSettingsItems("theme");
  expect(exact.length).toBeGreaterThan(0);
  expect(exact[0]!.item.id).toBe("theme");
  expect(exact[0]!.item.scope).toBe("device");

  const multiToken = searchSettingsItems("pi binary");
  expect(multiToken[0]!.item.id).toBe("path-pi");
  expect(multiToken[0]!.item.section).toBe("providers");
  expect(multiToken[0]!.item.scope).toBe("environment");

  const inheritHits = searchSettingsItems("inherit model");
  expect(inheritHits[0]!.item.id).toBe("project-default-model");
  expect(inheritHits[0]!.item.scope).toBe("project");
});

test("searchSettingsItems covers actual supported fields without fake legacy targets", () => {
  const ids = new Set(SETTINGS_SEARCH_ITEMS.map((item) => item.id));
  expect(ids.has("theme")).toBe(true);
  expect(ids.has("default-runtime-mode")).toBe(true);
  expect(ids.has("default-workspace-mode")).toBe(true);
  expect(ids.has("auto-title")).toBe(true);
  expect(ids.has("auto-compact-threshold")).toBe(true);
  expect(ids.has("auto-compact-idle")).toBe(true);
  expect(ids.has("custom-instructions")).toBe(true);
  expect(ids.has("project-default-model")).toBe(true);
  expect(ids.has("path-pi")).toBe(true);
  expect(ids.has("path-codex")).toBe(true);
  expect(ids.has("path-agy")).toBe(true);
  expect(ids.has("path-agy-gemini")).toBe(true);
  expect(ids.has("scheduled-task-runtime-mode")).toBe(true);
  expect(ids.has("scheduled-task-workspace-mode")).toBe(true);
  expect(searchSettingsItems("no-such-xyz-setting")).toEqual([]);
});

test("searchSettingsItems demotes secondary entries below primary matches", () => {
  const hits = searchSettingsItems("runtime mode");
  expect(hits[0]!.item.id).toBe("default-runtime-mode");
  expect(hits.some((h) => h.item.id === "scheduled-task-runtime-mode")).toBe(true);
  const secondaryIdx = hits.findIndex(
    (h) => h.item.id === "scheduled-task-runtime-mode",
  );
  expect(secondaryIdx).toBeGreaterThan(0);
});

test("nextSearchResultIndex wraps cleanly in both directions", () => {
  expect(nextSearchResultIndex(0, 1, 3)).toBe(1);
  expect(nextSearchResultIndex(2, 1, 3)).toBe(0);
  expect(nextSearchResultIndex(0, -1, 3)).toBe(2);
  expect(nextSearchResultIndex(1, -1, 3)).toBe(0);
  expect(nextSearchResultIndex(0, 1, 0)).toBe(0);
});

test("resolveProviderDefaultModelLabel handles single, multi, fallback, and empty providers", () => {
  expect(resolveProviderDefaultModelLabel([])).toBe("Automatic (provider default)");
  expect(
    resolveProviderDefaultModelLabel([
      makeProvider("pi", "Pi", [{ id: "m1", label: "Pi default", isDefault: true }]),
    ]),
  ).toBe("Pi default");
  expect(
    resolveProviderDefaultModelLabel([
      makeProvider("pi", "Pi", [{ id: "m1", isDefault: true }]),
      makeProvider("codex", "Codex", [{ id: "c1", label: "Codex default", isDefault: true }]),
    ]),
  ).toBe("m1 · Pi");
  expect(
    resolveProviderDefaultModelLabel([
      makeProvider("pi", "Pi", [{ id: "m1", label: "Down" }], { ready: false }),
      makeProvider("codex", "Codex", [{ id: "c1", label: "Codex Ready", isDefault: true }]),
    ]),
  ).toBe("Codex Ready · Codex");
});

test("computeProjectModelInheritance accurately represents project and environment layers", () => {
  const providers = [
    makeProvider("pi", "Pi", [{ id: "default", label: "Pi default", isDefault: true }]),
  ];
  const inheritedProject = makeProject("p-inh", "Alpha", null);
  const overriddenProject = makeProject("p-ovr", "Beta", {
    instanceId: "pi",
    model: "fast",
  });
  const archivedOverride = makeProject(
    "p-arch",
    "Old Repo",
    { instanceId: "pi", model: "legacy" },
    "2026-12-10T00:00:00Z",
  );

  // Project scope: inherited
  const inh = computeProjectModelInheritance({
    projects: [inheritedProject, overriddenProject, archivedOverride],
    scopedProject: inheritedProject,
    providers,
    environmentName: "Studio",
  });
  expect(inh.mode).toBe("project");
  expect(inh.state).toBe("inherited");
  expect(inh.badgeLabel).toBe("Inherited");
  expect(inh.layers.map((l) => l.effective)).toEqual([false, false, true]);
  expect(inh.layers[1]!.value).toBe("No env-wide override");

  const local = computeProjectModelInheritance({
    projects: [inheritedProject],
    scopedProject: inheritedProject,
    providers,
    environmentName: "Studio",
    deviceSelection: { instanceId: "pi", model: "recent" },
  });
  expect(local.effectiveLabel).toContain("recent");
  expect(local.layers[2]!.label).toBe("Last used on this device");

  // Project scope: overridden
  const ovr = computeProjectModelInheritance({
    projects: [inheritedProject, overriddenProject, archivedOverride],
    scopedProject: overriddenProject,
    providers,
    environmentName: "Studio",
    formatModelLabel: () => "Pi fast",
  });
  expect(ovr.mode).toBe("project");
  expect(ovr.state).toBe("overridden");
  expect(ovr.badgeLabel).toBe("Overridden");
  expect(ovr.effectiveLabel).toBe("Pi fast");
  expect(ovr.layers.map((l) => l.effective)).toEqual([true, false, false]);

  // Environment scope: lists active overrides before archived ones
  const env = computeProjectModelInheritance({
    projects: [inheritedProject, archivedOverride, overriddenProject],
    scopedProject: null,
    providers,
    environmentName: "Studio",
    formatModelLabel: (sel) => `model:${sel.model}`,
  });
  expect(env.mode).toBe("environment");
  expect(env.state).toBe("has-overrides");
  expect(env.badgeLabel).toBe("2 overrides");
  expect(env.overridingProjects.map((entry) => entry.project.id)).toEqual([
    "p-ovr",
    "p-arch",
  ]);
  expect(env.overridingProjects[1]!.isArchived).toBe(true);
});

test("shouldApplyScopedModelResult and shouldClearSearchOnEscape enforce guards", () => {
  const captured = { gen: 2, envId: "env-a" as EnvironmentId };
  expect(shouldApplyScopedModelResult(true, 2, "env-a" as EnvironmentId, captured)).toBe(true);
  expect(shouldApplyScopedModelResult(false, 2, "env-a" as EnvironmentId, captured)).toBe(false);
  expect(shouldApplyScopedModelResult(true, 3, "env-a" as EnvironmentId, captured)).toBe(false);
  expect(shouldApplyScopedModelResult(true, 2, "env-b" as EnvironmentId, captured)).toBe(false);

  expect(projectResetScopeKey("env-a" as EnvironmentId, "proj-1" as ProjectId)).not.toBe(
    projectResetScopeKey("env-b" as EnvironmentId, "proj-1" as ProjectId),
  );

  // Project dirty-title Escape always wins on Projects section to protect A05.
  expect(shouldClearSearchOnEscape("theme", "projects", true)).toBe(false);
  expect(shouldClearSearchOnEscape("theme", "projects", false)).toBe(true);
  expect(shouldClearSearchOnEscape("theme", "general", true)).toBe(true);
  expect(shouldClearSearchOnEscape("   ", "general", false)).toBe(false);

  expect(settingsScopeBadgeLabel("device")).toBe("Device");
  expect(settingsScopeBadgeLabel("environment")).toBe("Environment");
  expect(settingsScopeBadgeLabel("project")).toBe("Project");
});
