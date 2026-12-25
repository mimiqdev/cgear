import { describe, expect, test } from "nsh/test";

import {
  inferCloneRepoName,
  validateCloneBranchName,
  validateCloneDestinationName,
  validateCloneDestinationPath,
  validateGitCloneUrl,
} from "./addProjectClone";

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
});
