import { expect, test } from "nsh/test";

import type { ProjectScript } from "../contracts";
import { RpcHttpError } from "../runtime";
import {
  EMPTY_PROJECT_SCRIPT_DRAFT,
  PROJECT_SCRIPT_COMMAND_MAX_LENGTH,
  PROJECT_SCRIPT_CONFLICT_MESSAGE,
  PROJECT_SCRIPT_ID_MAX_LENGTH,
  PROJECT_SCRIPT_NAME_MAX_LENGTH,
  appendSettingsProjectScript,
  buildSaveProjectScriptsPayload,
  buildSettingsProjectScript,
  importRepositoryProjectScript,
  isProjectScriptsConflict,
  nextSettingsProjectScriptId,
  projectScriptDraftFrom,
  removeSettingsProjectScript,
  replaceSettingsProjectScript,
  repositoryProjectScripts,
  settingsProjectScripts,
  validateProjectScriptDraft,
} from "./ProjectScriptEditor";

function repoScript(overrides?: Partial<ProjectScript>): ProjectScript {
  return {
    id: "t3:verify",
    name: "Verify",
    command: "bun test",
    icon: "test",
    source: "t3",
    runOnWorktreeCreate: true,
    async: false,
    runOnSettle: true,
    stopOnSettle: true,
    previewUrl: "http://localhost:5173",
    autoOpenPreview: true,
    ...overrides,
  };
}

test("new settings ids use the prefix, keep an ASCII safe suffix, and stay unique", () => {
  expect(nextSettingsProjectScriptId("Run Tests", [])).toBe("settings:run-tests");
  expect(
    nextSettingsProjectScriptId("Run Tests", ["settings:run-tests", "settings:run-tests-2"]),
  ).toBe("settings:run-tests-3");
  expect(nextSettingsProjectScriptId("!!!", [])).toBe("settings:script");
  expect(nextSettingsProjectScriptId("构建 项目", [])).toBe("settings:script");

  const existing = [nextSettingsProjectScriptId("é".repeat(200), [])];
  const id = nextSettingsProjectScriptId("x".repeat(200), existing);
  expect(id.startsWith("settings:")).toBe(true);
  expect(id.length).toBeLessThanOrEqual(PROJECT_SCRIPT_ID_MAX_LENGTH);
  expect(id.slice("settings:".length)).toMatch(/^[a-z0-9-]+$/);
  expect(existing.includes(id)).toBe(false);

  const first = nextSettingsProjectScriptId("A".repeat(200), []);
  const second = nextSettingsProjectScriptId("A".repeat(200), [first]);
  expect(first.length).toBeLessThanOrEqual(PROJECT_SCRIPT_ID_MAX_LENGTH);
  expect(second.length).toBeLessThanOrEqual(PROJECT_SCRIPT_ID_MAX_LENGTH);
  expect(second).not.toBe(first);
});

test("draft validation trims name and command and rejects empty, overlong, and NUL values", () => {
  const emptyName = validateProjectScriptDraft({ ...EMPTY_PROJECT_SCRIPT_DRAFT, name: "   ", command: "true" });
  expect(emptyName.ok).toBe(false);
  expect(emptyName.error).toContain("Name");

  const emptyCommand = validateProjectScriptDraft({ ...EMPTY_PROJECT_SCRIPT_DRAFT, name: "Test", command: " \n " });
  expect(emptyCommand.ok).toBe(false);
  expect(emptyCommand.error).toContain("Command");

  expect(
    validateProjectScriptDraft({
      ...EMPTY_PROJECT_SCRIPT_DRAFT,
      name: "a".repeat(PROJECT_SCRIPT_NAME_MAX_LENGTH + 1),
      command: "true",
    }).ok,
  ).toBe(false);
  expect(
    validateProjectScriptDraft({
      ...EMPTY_PROJECT_SCRIPT_DRAFT,
      name: "Test",
      command: "a".repeat(PROJECT_SCRIPT_COMMAND_MAX_LENGTH + 1),
    }).ok,
  ).toBe(false);

  expect(
    validateProjectScriptDraft({
      ...EMPTY_PROJECT_SCRIPT_DRAFT,
      name: "Bad\0Name",
      command: "true",
    }).error,
  ).toContain("NUL");
  expect(
    validateProjectScriptDraft({
      ...EMPTY_PROJECT_SCRIPT_DRAFT,
      name: "Test",
      command: "echo \0bad",
    }).error,
  ).toContain("NUL");

  const valid = validateProjectScriptDraft({
    ...EMPTY_PROJECT_SCRIPT_DRAFT,
    name: "  Run Tests  ",
    command: "  bun test  ",
    previewUrl: "  http://localhost:5173  ",
  });
  expect(valid).toEqual({
    ok: true,
    name: "Run Tests",
    command: "bun test",
    previewUrl: "http://localhost:5173",
    error: null,
  });

  expect(
    validateProjectScriptDraft({
      ...EMPTY_PROJECT_SCRIPT_DRAFT,
      name: "a".repeat(PROJECT_SCRIPT_NAME_MAX_LENGTH),
      command: "a".repeat(PROJECT_SCRIPT_COMMAND_MAX_LENGTH),
    }).ok,
  ).toBe(true);
});

test("build preserves script options and round-trips an existing script", () => {
  const draft = projectScriptDraftFrom(repoScript());
  expect(draft).toMatchObject({
    name: "Verify",
    command: "bun test",
    icon: "test",
    runOnWorktreeCreate: true,
    waitForSetup: true,
    runOnSettle: true,
    stopOnSettle: true,
    previewUrl: "http://localhost:5173",
    autoOpenPreview: true,
  });
  const built = buildSettingsProjectScript("settings:verify", draft);
  expect(built).toEqual({
    id: "settings:verify",
    name: "Verify",
    command: "bun test",
    icon: "test",
    source: "settings",
    runOnWorktreeCreate: true,
    async: false,
    runOnSettle: true,
    stopOnSettle: true,
    previewUrl: "http://localhost:5173",
    autoOpenPreview: true,
  });

  const minimal = buildSettingsProjectScript(
    "settings:minimal",
    { ...EMPTY_PROJECT_SCRIPT_DRAFT, name: "Minimal", command: "true" },
  );
  expect(minimal).toEqual({
    id: "settings:minimal",
    name: "Minimal",
    command: "true",
    icon: "play",
    source: "settings",
    runOnWorktreeCreate: false,
  });
  expect("async" in minimal).toBe(false);
  expect("previewUrl" in minimal).toBe(false);
});

test("settings list helpers only expose and persist settings scripts", () => {
  const repo = repoScript();
  const settings: ProjectScript = {
    id: "settings:lint",
    name: "Lint",
    command: "bun run lint",
    icon: "lint",
    source: "settings",
    runOnWorktreeCreate: false,
  };
  const merged = [repo, settings];
  expect(settingsProjectScripts(merged)).toEqual([settings]);
  expect(repositoryProjectScripts(merged)).toEqual([repo]);

  const payload = buildSaveProjectScriptsPayload("rev-1", [
    repo,
    settings,
  ]);
  expect(payload).toEqual({
    expectedRevision: "rev-1",
    scripts: [
      { ...repo, source: "settings" },
      { ...settings, source: "settings" },
    ],
  });

  const updated = { ...settings, command: "bun run lint:fix" };
  expect(replaceSettingsProjectScript([settings], settings.id, updated)).toEqual([updated]);
  expect(replaceSettingsProjectScript([], settings.id, updated)).toBeNull();
  expect(removeSettingsProjectScript([settings], settings.id)).toEqual([]);
  expect(removeSettingsProjectScript([settings], "missing")).toBeNull();
});

test("importing a repository declaration overwrites a same-name setting and keeps other options", () => {
  const existing: ProjectScript = {
    id: "settings:verify",
    name: "Verify",
    command: "old command",
    icon: "play",
    source: "settings",
    runOnWorktreeCreate: false,
  };
  const other: ProjectScript = {
    id: "settings:lint",
    name: "Lint",
    command: "bun run lint",
    icon: "lint",
    source: "settings",
    runOnWorktreeCreate: false,
  };
  const repo = repoScript({ name: " verify ", command: "bun test --watch" });
  const merged = [existing, other, repo];
  const result = importRepositoryProjectScript([existing, other], [existing, other], repo);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.script.id).toBe("settings:verify");
  expect(result.script.source).toBe("settings");
  expect(result.script.command).toBe("bun test --watch");
  expect(result.script.icon).toBe("test");
  expect(result.script.async).toBe(false);
  expect(result.script.runOnSettle).toBe(true);
  expect(result.script.stopOnSettle).toBe(true);
  expect(result.script.previewUrl).toBe("http://localhost:5173");
  expect(result.script.autoOpenPreview).toBe(true);
  expect(result.scripts).toEqual([result.script, other]);

  const fresh = importRepositoryProjectScript([other, repo], [other], repo);
  expect(fresh.ok).toBe(true);
  if (!fresh.ok) return;
  expect(fresh.script.id).toBe("settings:verify");
  expect(fresh.scripts).toEqual([other, fresh.script]);

  const collision = importRepositoryProjectScript(merged, [
    other,
    { ...existing, id: "settings:verify-2", name: "Something else" },
  ], repo);
  expect(collision.ok).toBe(true);
  if (!collision.ok) return;
  expect(collision.script.id).not.toBe("settings:verify-2");
  expect(collision.script.id.startsWith("settings:")).toBe(true);
});

test("409 conflicts are recognized separately from ordinary save failures", () => {
  expect(isProjectScriptsConflict(new RpcHttpError(409, "revision changed"))).toBe(true);
  expect(
    isProjectScriptsConflict(
      new RpcHttpError(409, "revision changed", {
        code: "conflict",
        message: "revision changed",
        retryable: false,
      }),
    ),
  ).toBe(true);
  expect(isProjectScriptsConflict(new RpcHttpError(500, "server error"))).toBe(false);
  expect(isProjectScriptsConflict(new RpcHttpError(400, "bad request"))).toBe(false);
  expect(isProjectScriptsConflict(new Error("offline"))).toBe(false);
  expect(PROJECT_SCRIPT_CONFLICT_MESSAGE.toLowerCase()).toContain("reload");
});

test("saving transfers only the claimed roles and leaves stop flags and repository declarations alone", () => {
  const holder = repoScript({ source: "settings", id: "settings:old", name: "Old" });
  const repo = repoScript();
  const setup = repoScript({ source: "settings", id: "settings:new", runOnSettle: false });
  expect(appendSettingsProjectScript([holder, repo], setup)).toEqual([
    { ...holder, runOnWorktreeCreate: false }, repo, setup,
  ]);
  const settle = { ...setup, runOnWorktreeCreate: false, runOnSettle: true };
  expect(replaceSettingsProjectScript([holder, setup], setup.id, settle)).toEqual([
    { ...holder, runOnSettle: false }, settle,
  ]);
  expect(importRepositoryProjectScript([holder, setup], [holder, setup], repo)).toEqual({
    ok: true, script: { ...repo, id: setup.id, source: "settings" },
    scripts: [
      { ...holder, runOnWorktreeCreate: false, runOnSettle: false },
      { ...repo, id: setup.id, source: "settings" },
    ],
  });
});
