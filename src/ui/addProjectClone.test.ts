import { describe, expect, test } from "nsh/test";

import type { ProjectScript, ProjectShell } from "../contracts";
import {
  copyProjectScriptsToTarget,
  formatMissingRemoteMessage,
  formatSourceServerBadge,
  inferCloneRepoName,
  listCrossServerProjects,
  resolveSourceProjectClonePrefill,
  validateCloneBranchName,
  validateCloneDestinationName,
  validateCloneDestinationPath,
  validateGitCloneUrl,
  type CrossServerEnvironmentLike,
} from "./addProjectClone";

function makeProject(overrides: Partial<ProjectShell> & { id: string; title: string }): ProjectShell {
  return {
    workspaceRoot: `/srv/${overrides.title.toLowerCase()}`,
    defaultModelSelection: null,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    archivedAt: null,
    ...overrides,
  };
}

function makeEnv(
  environmentId: string,
  displayName: string,
  host: string,
  port: number,
  connectionState: "connected" | "disconnected",
  projects: readonly ProjectShell[],
): CrossServerEnvironmentLike {
  return {
    environmentId,
    saved: { displayName, host, port, useTls: false },
    store: {
      projects: () => projects,
      connectionState: () => connectionState,
    },
  };
}

const SAMPLE_SCRIPT: ProjectScript = {
  id: "settings:dev",
  name: "Dev",
  command: "npm run dev",
  icon: "play",
  runOnWorktreeCreate: false,
  source: "settings",
};

describe("addProjectClone helpers", () => {
  test("accepts valid git clone URLs", () => {
    expect(validateGitCloneUrl("https://github.com/org/repo.git")).toEqual({
      ok: true,
      url: "https://github.com/org/repo.git",
    });
    expect(validateGitCloneUrl("http://127.0.0.1:3000/org/repo.git")).toEqual({
      ok: true,
      url: "http://127.0.0.1:3000/org/repo.git",
    });
    expect(validateGitCloneUrl("ssh://git@github.com/org/repo.git")).toEqual({
      ok: true,
      url: "ssh://git@github.com/org/repo.git",
    });
    expect(validateGitCloneUrl("git@github.com:org/repo.git")).toEqual({
      ok: true,
      url: "git@github.com:org/repo.git",
    });
    expect(validateGitCloneUrl("file:///tmp/fixtures/demo.git")).toEqual({
      ok: true,
      url: "file:///tmp/fixtures/demo.git",
    });
  });

  test("rejects option injection, invalid schemes, and whitespace", () => {
    expect(validateGitCloneUrl("").ok).toBe(false);
    expect(validateGitCloneUrl("-u/bin/sh").ok).toBe(false);
    expect(validateGitCloneUrl("--upload-pack=evil").ok).toBe(false);
    expect(validateGitCloneUrl("ext::sh -c id").ok).toBe(false);
    expect(validateGitCloneUrl("ftp://example.com/repo.git").ok).toBe(false);
    expect(validateGitCloneUrl("javascript:alert(1)").ok).toBe(false);
    expect(validateGitCloneUrl("/local/bare.git").ok).toBe(false);
    expect(validateGitCloneUrl("git@-host:org/repo.git").ok).toBe(false);
    expect(validateGitCloneUrl("git@host:-repo.git").ok).toBe(false);
    expect(validateGitCloneUrl("https://example.com/repo.git --evil").ok).toBe(false);
    expect(validateGitCloneUrl("file://relative/path.git").ok).toBe(false);
  });

  test("infers repository folder names from URLs", () => {
    expect(inferCloneRepoName("https://github.com/org/my-repo.git")).toBe("my-repo");
    expect(inferCloneRepoName("https://github.com/org/my-repo/")).toBe("my-repo");
    expect(inferCloneRepoName("git@github.com:org/c-gear.git")).toBe("c-gear");
    expect(inferCloneRepoName("file:///tmp/fixtures/sample.git")).toBe("sample");
    expect(inferCloneRepoName("https://github.com/org/..")).toBe("");
    expect(inferCloneRepoName("")).toBe("");
  });

  test("validates destination names, paths, and branch names", () => {
    expect(validateCloneDestinationName("my-repo")).toBeNull();
    expect(validateCloneDestinationName("")).toBeNull();
    expect(validateCloneDestinationName("..")).not.toBeNull();
    expect(validateCloneDestinationName(".")).not.toBeNull();
    expect(validateCloneDestinationName("a/b")).not.toBeNull();
    expect(validateCloneDestinationName("-repo")).not.toBeNull();

    expect(validateCloneDestinationPath("/home/dev/projects/demo")).toBeNull();
    expect(validateCloneDestinationPath("/home/dev/../escape")).not.toBeNull();

    expect(validateCloneBranchName("main")).toBeNull();
    expect(validateCloneBranchName("feat/clone-url")).toBeNull();
    expect(validateCloneBranchName("--evil")).not.toBeNull();
    expect(validateCloneBranchName("bad..branch")).not.toBeNull();
    expect(validateCloneBranchName("branch.lock")).not.toBeNull();
  });

  test("lists active projects from other connected servers with host:port badges", () => {
    const serverA = makeEnv("env-a", "mac-studio", "10.0.0.2", 3773, "connected", [
      makeProject({ id: "p-1", title: "Alpha" }),
      makeProject({ id: "p-2", title: "Shared" }),
      makeProject({ id: "p-arch", title: "Archived", archivedAt: "2026-12-29T00:00:00.000Z" }),
    ]);
    const serverB = makeEnv("env-b", "linux-box", "10.0.0.5", 3773, "connected", [
      makeProject({ id: "p-target", title: "shared" }),
    ]);
    const serverOffline = makeEnv("env-c", "offline-box", "10.0.0.9", 3773, "disconnected", [
      makeProject({ id: "p-off", title: "Unreachable" }),
    ]);

    expect(listCrossServerProjects([serverA, serverB, serverOffline], null)).toEqual([]);

    const candidates = listCrossServerProjects([serverA, serverB, serverOffline], "env-b");
    expect(candidates.map((c) => c.project.title)).toEqual(["Alpha", "Shared"]);
    expect(candidates[0]!.sourceServerLabel).toBe(
      formatSourceServerBadge("mac-studio", "http://10.0.0.2:3773"),
    );
    expect(candidates[0]!.alreadyOnTargetByTitle).toBe(false);
    expect(candidates[1]!.alreadyOnTargetByTitle).toBe(true);
  });

  test("auto-fills clone metadata for git repos and returns clear message when remote is missing", () => {
    const filled = resolveSourceProjectClonePrefill(
      "  Alpha  ",
      "mac-studio (10.0.0.2:3773)",
      {
        isGitRepo: true,
        remoteName: "origin",
        remoteUrl: "https://github.com/org/alpha.git",
        defaultBranch: "main",
      },
      [SAMPLE_SCRIPT],
    );
    expect(filled).toEqual({
      ok: true,
      url: "https://github.com/org/alpha.git",
      name: "Alpha",
      branch: "main",
      scripts: [SAMPLE_SCRIPT],
    });

    const nonGit = resolveSourceProjectClonePrefill(
      "Notes",
      "mac-studio (10.0.0.2:3773)",
      {
        isGitRepo: false,
        remoteName: null,
        remoteUrl: null,
        defaultBranch: null,
      },
      [],
    );
    expect(nonGit).toEqual({
      ok: false,
      message: formatMissingRemoteMessage("mac-studio (10.0.0.2:3773)"),
      scripts: [],
    });

    const noRemote = resolveSourceProjectClonePrefill(
      "LocalRepo",
      "mac-studio (10.0.0.2:3773)",
      {
        isGitRepo: true,
        remoteName: null,
        remoteUrl: "   ",
        defaultBranch: "main",
      },
      [SAMPLE_SCRIPT],
    );
    expect(noRemote.ok).toBe(false);
    if (!noRemote.ok) {
      expect(noRemote.message).toBe(
        "No Git remote URL found on mac-studio (10.0.0.2:3773) — enter a Git URL manually.",
      );
    }
  });

  test("copies project scripts to target using current revision and handles errors cleanly", async () => {
    let savedArgs: unknown = null;
    const okClient = {
      async getProjectScriptSettings(envId: string, projectId: string) {
        expect(envId).toBe("env-b");
        expect(projectId).toBe("p-new");
        return { revision: "rev-0", scripts: [] };
      },
      async saveProjectScriptSettings(envId: string, projectId: string, request: { expectedRevision: string; scripts: ProjectScript[] }) {
        savedArgs = { envId, projectId, request };
        return { revision: "rev-1", scripts: request.scripts };
      },
    };

    expect(await copyProjectScriptsToTarget(okClient, "env-b", "p-new", [])).toEqual({
      copiedCount: 0,
      error: null,
    });
    expect(savedArgs).toBeNull();

    expect(await copyProjectScriptsToTarget(okClient, "env-b", "p-new", [SAMPLE_SCRIPT])).toEqual({
      copiedCount: 1,
      error: null,
    });
    expect(savedArgs).toEqual({
      envId: "env-b",
      projectId: "p-new",
      request: { expectedRevision: "rev-0", scripts: [SAMPLE_SCRIPT] },
    });

    const failClient = {
      async getProjectScriptSettings() {
        throw new Error("permission denied");
      },
      async saveProjectScriptSettings() {
        throw new Error("unreachable");
      },
    };
    expect(await copyProjectScriptsToTarget(failClient, "env-b", "p-new", [SAMPLE_SCRIPT])).toEqual({
      copiedCount: 0,
      error: "permission denied",
    });
  });
});
