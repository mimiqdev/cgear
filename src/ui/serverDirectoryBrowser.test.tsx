import { describe, expect, open, test } from "nsh/test";

describe("ServerDirectoryBrowser integration", () => {
  test("AddProjectDialog Folder path auto-loads directories, navigates, skips redundant RPCs, and submits normalized path", async () => {
    const app = await open("./serverDirectoryBrowser.fixture.tsx", {
      platform: "linux",
      width: 1200,
      height: 800,
    });
    try {
      await app.press("id:switch-to-add-project");
      await app.waitFor("id:add-project-dialog");
      await app.waitFor("id:add-project-browse-list");
      await app.waitFor("text:projects");

      // Title input and old Browse toggle are removed; list has generous height (not squeezed).
      expect(app.shows("id:add-project-title")).toBe(false);
      expect(app.shows("id:add-project-browse")).toBe(false);
      const listLayout = app.layout("id:add-project-browse-list");
      expect(listLayout).not.toBeNull();
      expect(listLayout!.height).toBeGreaterThanOrEqual(240);

      // Git badge renders for git repositories and only one initial default-dir call fired.
      expect(app.texts()).toContain("git");
      expect(app.texts("id:browse-calls")[0]).toBe("__default__");

      // Clicking a directory navigates immediately and appends trailing slash.
      await app.press("text:projects");
      await app.waitUntil(() => app.value("id:add-project-path") === "/Users/dev/projects/");
      await app.waitFor("text:web-app");
      expect(app.texts("id:browse-call-count")[0]).toBe("2");

      // Typing a partial filter inside the same directory filters in place without a new RPC.
      await app.type("id:add-project-path", "web");
      await app.wait(220);
      expect(app.texts("id:browse-call-count")[0]).toBe("2");
      expect(app.texts()).toContain("web-app");

      // Submitting trims trailing slashes and derives project title from folder basename.
      await app.clear("id:add-project-path");
      await app.type("id:add-project-path", "/Users/dev/projects/");
      await app.waitUntil(() => app.value("id:add-project-path") === "/Users/dev/projects/");
      await app.press("id:add-project-submit");
      await app.waitUntil(
        () => app.texts("id:submitted-projects")[0] === "projects|/Users/dev/projects",
      );
    } finally {
      app.dispose();
    }
  });

  test("AddProjectDialog Clone URL Browse picks destination directory and returns cleanly", async () => {
    const app = await open("./serverDirectoryBrowser.fixture.tsx", {
      platform: "linux",
      width: 1200,
      height: 800,
    });
    try {
      await app.press("id:switch-to-add-project");
      await app.waitFor("id:add-project-dialog");
      await app.press("id:add-project-tab-clone");
      await app.waitFor("id:add-project-clone-browse");
      await app.press("id:add-project-clone-browse");
      await app.waitFor("id:add-project-clone-browse-list");
      expect(app.texts()).toContain("Select where to clone");
      await app.waitFor("text:projects");

      await app.press("text:projects");
      await app.waitUntil(
        () => app.value("id:add-project-clone-browse-input") === "/Users/dev/projects/",
      );
      await app.press("id:add-project-clone-browse-confirm");
      await app.waitFor("id:add-project-clone-destination");
      expect(app.value("id:add-project-clone-destination")).toBe("/Users/dev/projects");

      // Re-opening and clicking Back leaves cloneDestination untouched.
      await app.press("id:add-project-clone-browse");
      await app.waitFor("id:add-project-clone-browse-back");
      await app.press("id:add-project-clone-browse-back");
      await app.waitFor("id:add-project-clone-destination");
      expect(app.value("id:add-project-clone-destination")).toBe("/Users/dev/projects");
    } finally {
      app.dispose();
    }
  });

  test("AddProjectDialog shows inline retry on browse error and recovers", async () => {
    const app = await open("./serverDirectoryBrowser.fixture.tsx", {
      platform: "linux",
      width: 1200,
      height: 800,
    });
    try {
      await app.press("id:arm-browse-error");
      await app.press("id:switch-to-add-project");
      await app.waitFor("id:add-project-dialog");
      await app.waitUntil(() =>
        app.texts().some((t) => t.includes("Simulated browse failure")),
      );
      await app.press("text:Retry");
      await app.waitUntil(() =>
        !app.texts().some((t) => t.includes("Simulated browse failure")),
      );
      await app.waitFor("text:projects");
    } finally {
      app.dispose();
    }
  });

  test("ProvidersSection Antigravity profile dir Browse opens dialog and writes selected folder", async () => {
    const app = await open("./serverDirectoryBrowser.fixture.tsx", {
      platform: "linux",
      width: 1200,
      height: 800,
    });
    try {
      await app.press("id:switch-to-providers");
      await app.waitFor("id:settings-provider-expand-antigravity");
      await app.press("id:settings-provider-expand-antigravity");
      await app.waitFor("id:settings-path-agy-gemini-browse");
      await app.press("id:settings-path-agy-gemini-browse");
      await app.waitFor("id:settings-agy-gemini-browse-dialog");
      // Starts inside the configured ~/.gemini directory, can navigate up (..) to /Users/dev, then into projects.
      await app.waitFor("text:antigravity");
      await app.press("text:..");
      await app.waitUntil(
        () => app.value("id:settings-agy-gemini-browse-input") === "/Users/dev/",
      );
      await app.waitFor("text:projects");
      await app.press("text:projects");
      await app.waitUntil(
        () => app.value("id:settings-agy-gemini-browse-input") === "/Users/dev/projects/",
      );
      await app.press("id:settings-agy-gemini-browse-confirm");
      await app.waitFor("id:settings-agy-gemini-browse-dialog", { state: "gone" });
      await app.waitFor("id:settings-provider-save-antigravity");
      await app.press("id:settings-provider-save-antigravity");
      await app.waitUntil(() => app.texts("id:agy-dir-value")[0] === "/Users/dev/projects");
    } finally {
      app.dispose();
    }
  });

  test("deleting and retyping trailing slash within debounce cancels stale parent request", async () => {
    const app = await open("./serverDirectoryBrowser.fixture.tsx", {
      platform: "linux",
      width: 1200,
      height: 800,
    });
    try {
      await app.press("id:switch-to-add-project");
      await app.waitFor("id:add-project-dialog");
      await app.waitFor("text:projects");

      await app.press("text:projects");
      await app.waitUntil(() => app.value("id:add-project-path") === "/Users/dev/projects/");
      await app.waitFor("text:web-app");
      expect(app.texts("id:browse-call-count")[0]).toBe("2");

      await app.keyboard.press("backspace");
      expect(app.value("id:add-project-path")).toBe("/Users/dev/projects");
      await app.type("id:add-project-path", "/");
      expect(app.value("id:add-project-path")).toBe("/Users/dev/projects/");

      // Wait past the 120ms debounce window; the cancelled parent request must not fire.
      await app.wait(250);
      expect(app.texts("id:browse-call-count")[0]).toBe("2");
      expect(app.texts()).toContain("/Users/dev/projects");
      expect(app.texts()).toContain("web-app");
    } finally {
      app.dispose();
    }
  });

  test("Tab does not complete stale Home entries while target directory browse is pending", async () => {
    const app = await open("./serverDirectoryBrowser.fixture.tsx", {
      platform: "linux",
      width: 1200,
      height: 800,
    });
    try {
      await app.press("id:hold-work-browse");
      await app.press("id:switch-to-add-project");
      await app.waitFor("id:add-project-dialog");
      await app.waitFor("text:projects");
      expect(app.texts()).toContain("/Users/dev");

      await app.clear("id:add-project-path");
      await app.type("id:add-project-path", "/work/pro");
      expect(app.value("id:add-project-path")).toBe("/work/pro");
      await app.waitFor("text:Loading folders…");

      // While debouncing, Tab must not complete Home's /Users/dev/projects/.
      await app.keyboard.press("tab");
      expect(app.value("id:add-project-path")).toBe("/work/pro");

      // Wait until /work browse RPC is actively in flight, re-focus input, then press Tab again.
      await app.waitUntil(() => app.texts("id:held-browse-count")[0] === "1");
      await app.keyboard.press("shift+tab");
      await app.keyboard.press("tab");
      expect(app.value("id:add-project-path")).toBe("/work/pro");

      // Once /work resolves, re-focus input and Tab completes /work/projects/.
      await app.waitFor("text:projects");
      await app.keyboard.press("shift+tab");
      await app.keyboard.press("tab");
      await app.waitUntil(() => app.value("id:add-project-path") === "/work/projects/");
      await app.waitFor("text:demo");
    } finally {
      app.dispose();
    }
  });
});
