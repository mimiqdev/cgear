import { describe, expect, open, test } from "nsh/test";

describe("WorkspaceEmpty project quick actions", () => {
  test("shows New thread and New topic buttons with active project copy and pre-selects the active project", async () => {
    const app = await open("./workspaceEmpty.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:empty-workspace-new-thread");
      await app.waitFor("id:empty-workspace-new-topic");
      expect(app.texts()).toContain("Select a thread in Beta App");
      expect(app.texts()).toContain(
        "Start a thread or topic in Beta App, or choose one from the sidebar.",
      );
      expect(app.enabled("id:empty-workspace-new-thread")).toBe(true);
      expect(app.enabled("id:empty-workspace-new-topic")).toBe(true);

      await app.press("id:empty-workspace-new-thread");
      expect(app.texts("id:fixture-thread-target")).toContain("env-empty-test:proj-beta");

      await app.press("id:empty-workspace-new-topic");
      await app.waitFor("id:new-topic-project-proj-beta");
      expect(app.texts("id:new-topic-project-proj-beta")).toContain("[x]Beta App");
      expect(app.texts("id:new-topic-project-proj-alpha")).toContain("[ ]Alpha Core");
    } finally {
      app.dispose();
    }
  });

  test("creates a standalone thread instead of guessing the first project when no project is selected", async () => {
    const app = await open("./workspaceEmpty.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:empty-workspace-new-thread");
      await app.press("id:fixture-select-none");
      expect(app.texts()).toContain("Select a thread");
      expect(app.texts()).toContain("Start a thread or topic, or choose one from the sidebar.");

      await app.press("id:empty-workspace-new-thread");
      expect(app.texts("id:fixture-thread-target")).toContain("env-empty-test:standalone");

      await app.press("id:empty-workspace-new-topic");
      await app.waitFor("id:new-topic-project-proj-alpha");
      expect(app.texts("id:new-topic-project-proj-alpha")).toContain("[x]Alpha Core");
      expect(app.texts("id:new-topic-project-proj-beta")).toContain("[ ]Beta App");
    } finally {
      app.dispose();
    }
  });

  test("enables New thread for a connected server even when zero projects exist", async () => {
    const app = await open("./workspaceEmpty.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:fixture-clear-projects");
      await app.press("id:fixture-clear-projects");
      await app.waitFor("id:empty-workspace-new-thread");
      expect(app.texts()).toContain("No projects yet");
      expect(app.enabled("id:empty-workspace-new-thread")).toBe(true);

      await app.press("id:empty-workspace-new-thread");
      expect(app.texts("id:fixture-thread-target")).toContain("env-empty-test:standalone");
    } finally {
      app.dispose();
    }
  });

  test("disables both quick actions when disconnected or session is read-only", async () => {
    const app = await open("./workspaceEmpty.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:empty-workspace-new-thread");
      expect(app.enabled("id:empty-workspace-new-thread")).toBe(true);
      expect(app.enabled("id:empty-workspace-new-topic")).toBe(true);

      await app.press("id:fixture-disconnect");
      expect(app.enabled("id:empty-workspace-new-thread")).toBe(false);
      expect(app.enabled("id:empty-workspace-new-topic")).toBe(false);
      expect(app.texts("id:fixture-thread-target")).toContain("none");
      expect(app.count("id:new-topic-title-input")).toBe(0);

      await app.press("id:fixture-readonly");
      expect(app.enabled("id:empty-workspace-new-thread")).toBe(false);
      expect(app.enabled("id:empty-workspace-new-topic")).toBe(false);
    } finally {
      app.dispose();
    }
  });
});
