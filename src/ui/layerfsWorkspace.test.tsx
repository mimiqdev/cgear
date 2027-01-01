import { describe, expect, open, test } from "nsh/test";

describe("LayerFS settings and workspace actions UI", () => {
  test("renders available state, refresh base, badge, remount, export, and mount error banner", async () => {
    const app = await open("./layerfsWorkspace.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1200,
    });
    try {
      await app.waitFor("id:settings-layerfs-status-badge");
      await app.waitUntil(() =>
        app.texts("id:settings-layerfs-status-badge").join(" ").includes("Available (v2.0.2, fuse-user)"),
      );

      // Restart note and path inputs are visible.
      expect(app.texts().join(" ")).toContain("Only path changes require a restart.");
      expect(app.shows("id:settings-layerfs-bin")).toBe(true);
      expect(app.shows("id:settings-layerfs-root")).toBe(true);

      // LayerFS backend button is enabled when available and selects LayerFS.
      await app.press("id:settings-workspace-backend-layerfs");
      await app.waitUntil(() =>
        app.texts("id:fixture-last-action").join(" ").includes("backend:layerfs"),
      );

      // Project status starts Not initialized, Initialize Base moves to Ready.
      await app.waitFor("id:settings-layerfs-project-status-proj-layerfs-1");
      await app.waitUntil(() =>
        app.texts("id:settings-layerfs-project-status-proj-layerfs-1").join(" ").includes("Not initialized"),
      );
      await app.press("id:settings-layerfs-init-proj-layerfs-1");
      await app.waitUntil(() =>
        app.texts("id:settings-layerfs-project-status-proj-layerfs-1").join(" ").includes("Ready (aabbccdd)"),
      );

      // Refresh Base triggers non-destructive refresh and reports short commit.
      await app.waitFor("id:settings-layerfs-refresh-proj-layerfs-1");
      await app.press("id:settings-layerfs-refresh-proj-layerfs-1");
      await app.waitUntil(() =>
        app.texts("id:settings-layerfs-refresh-feedback-proj-layerfs-1").join(" ").includes("fedcba98"),
      );

      // Compact Store runs compaction and reports reclaimed space.
      await app.waitFor("id:settings-layerfs-compact-store");
      await app.press("id:settings-layerfs-compact-store");
      await app.waitUntil(() =>
        app.texts("id:settings-layerfs-compact-feedback").join(" ").includes("freed 3.0 MiB"),
      );

      // Workspace badge + metadata summary render properly.
      expect(app.texts("id:layerfs-workspace-badge").join(" ")).toContain("LayerFS");
      expect(app.texts("id:layerfs-workspace-branch").join(" ")).toContain("topic/1/worker-1");
      expect(app.texts("id:layerfs-workspace-parent-branch").join(" ")).toContain("topic/1");
      expect(app.texts("id:layerfs-workspace-commit").join(" ")).toContain("@12345678");

      // Remount updates displayed short commit.
      await app.press("id:layerfs-action-remount");
      await app.waitUntil(() =>
        app.texts("id:layerfs-workspace-commit").join(" ").includes("@deadbeef"),
      );

      // Export Git Branch uses thread branch by default.
      await app.press("id:layerfs-action-export-git");
      await app.waitUntil(() =>
        app.texts("id:layerfs-workspace-feedback").join(" ").includes("feat/layerfs-ui"),
      );

      // Mount error banner surfaces recovery action without suggesting host checkout fallback.
      const bannerText = app.texts("id:layerfs-mount-error-banner").join(" ");
      expect(bannerText).toContain("LayerFS mount broken");
      expect(bannerText.toLowerCase()).toContain("never falls back");
      expect(app.shows("id:layerfs-mount-error-remount")).toBe(true);
    } finally {
      app.dispose();
    }
  });

  test("renders unavailable state and hides per-project refresh base", async () => {
    const app = await open("./layerfsWorkspace.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1200,
    });
    try {
      await app.waitFor("id:fixture-mode-unavailable");
      await app.press("id:fixture-mode-unavailable");
      await app.waitUntil(() =>
        app
          .texts("id:settings-layerfs-status-badge")
          .join(" ")
          .includes("Unavailable — layerfs binary not found on PATH"),
      );
      expect(app.shows("id:settings-layerfs-refresh-base-row")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("rejects fractional idle minutes and saves zero for this machine", async () => {
    const app = await open("./layerfsWorkspace.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1200,
    });
    try {
      await app.waitFor("id:settings-layerfs-idle-minutes");
      await app.clear("id:settings-layerfs-idle-minutes");
      await app.type("id:settings-layerfs-idle-minutes", "1.5");
      await app.press("id:settings-layerfs-save-paths");
      expect(app.texts().join(" ")).toContain("Enter a whole number of minutes");
      expect(app.texts("id:fixture-last-action").join(" ")).toBe("none");
      await app.clear("id:settings-layerfs-idle-minutes");
      await app.type("id:settings-layerfs-idle-minutes", "0");
      await app.press("id:settings-layerfs-save-paths");
      await app.waitUntil(() => app.texts("id:fixture-last-action").join(" ").endsWith(":0"));
      expect(app.value("id:settings-layerfs-idle-minutes")).toBe("0");
    } finally {
      app.dispose();
    }
  });

  test("restricts LayerFS controls in All Machines scope", async () => {
    const app = await open("./layerfsWorkspace.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1200,
    });
    try {
      await app.waitFor("id:fixture-mode-all-machines");
      await app.press("id:fixture-mode-all-machines");
      await app.waitFor("id:settings-layerfs-all-machines-notice");
      expect(app.texts("id:settings-layerfs-all-machines-notice").join(" ")).toContain(
        "Select a specific machine to configure the LayerFS workspace backend",
      );
      expect(app.shows("id:settings-layerfs-backend-options")).toBe(false);
      expect(app.shows("id:settings-layerfs-paths-row")).toBe(false);
      expect(app.shows("id:settings-layerfs-idle-minutes")).toBe(false);
      expect(app.shows("id:settings-layerfs-refresh-base-row")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("ignores stale savePaths completion after switching environments", async () => {
    const app = await open("./layerfsWorkspace.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1200,
    });
    try {
      await app.waitFor("id:settings-layerfs-save-paths");
      expect(app.value("id:settings-layerfs-idle-minutes")).toBe("45");
      await app.press("id:fixture-defer-save");
      await app.press("id:settings-layerfs-save-paths");
      await app.waitUntil(() =>
        app.texts("id:fixture-last-action").join(" ").startsWith("save:"),
      );

      // Switch to env B while env A's save is still pending.
      await app.press("id:fixture-switch-env-b");
      await app.waitUntil(() =>
        app.texts("id:fixture-last-action").join(" ").includes("switched:env-b"),
      );
      expect(app.value("id:settings-layerfs-bin")).toBe("/opt/env-b/layerfs");
      expect(app.value("id:settings-layerfs-idle-minutes")).toBe("0");

      // Now complete env A's stale save — must not overwrite env B's drafts or show success banner.
      await app.press("id:fixture-resolve-stale-save");
      await app.waitUntil(() =>
        app.texts("id:fixture-last-action").join(" ").includes("resolved:stale-save"),
      );
      await app.wait(30);
      expect(app.value("id:settings-layerfs-bin")).toBe("/opt/env-b/layerfs");
      expect(app.value("id:settings-layerfs-idle-minutes")).toBe("0");
      expect(app.texts("id:settings-layerfs-paths-row").join(" ")).not.toContain(
        "Saved LayerFS settings",
      );
    } finally {
      app.dispose();
    }
  });

  test("opens editable target branch prompt on branch_already_exists conflict", async () => {
    const app = await open("./layerfsWorkspace.fixture.tsx", {
      platform: "linux",
      width: 1100,
      height: 1200,
    });
    try {
      await app.waitFor("id:layerfs-action-export-git");
      await app.press("id:fixture-toggle-export-conflict");
      await app.press("id:layerfs-action-export-git");
      await app.waitFor("id:layerfs-export-prompt");
      expect(app.value("id:layerfs-export-branch-input")).toBe("feat/layerfs-ui");

      await app.clear("id:layerfs-export-branch-input");
      await app.type("id:layerfs-export-branch-input", "feat/layerfs-ui-alt");
      await app.press("id:layerfs-export-branch-confirm");
      await app.waitUntil(() =>
        app.texts("id:layerfs-workspace-feedback").join(" ").includes("feat/layerfs-ui-alt"),
      );
    } finally {
      app.dispose();
    }
  });
});
