import { manualRoute } from "./routes";
import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import {
  clearDraftsForEnvironment,
  clearEnvironmentStorage,
  getDraft,
  loadDrafts,
  loadFollowUpBehavior,
  loadLastModelForProject,
  loadLastRuntimeMode,
  loadLastSelection,
  loadRecentModels,
  loadSavedEnvironments,
  loadTheme,
  mergeDraftsSnapshot,
  recordRecentModel,
  removeEnvironment,
  saveEnvironment,
  saveFollowUpBehavior,
  saveLastModelForProject,
  saveLastRuntimeMode,
  saveLastSelection,
  saveTheme,
  setDraft,
  type SavedEnvironment,
} from "./storage";

const savedEnv: SavedEnvironment = {
  environmentId: "env-1",
  displayName: "Host",
  routes: [manualRoute("http://127.0.0.1:8080")],
  host: "127.0.0.1",
  port: 8080,
  useTls: false,
  sessionId: "sess-1",
  token: "tok-1",
  maxRuntimeMode: "full-access",
};

test("storage persists environments, selection, and per-environment drafts", async () => {
  await Storage.clear();
  await saveEnvironment(savedEnv);
  expect((await loadSavedEnvironments()).length).toBe(1);

  await saveLastSelection({ environmentId: "env-1", projectId: "p1", threadId: "t1" });
  const selection = await loadLastSelection();
  expect(selection.environmentId).toBe("env-1");
  expect(selection.projectId).toBe("p1");
  expect(selection.threadId).toBe("t1");

  await setDraft("env-1", "t1", "unsent");
  await setDraft("env-1", "t2", "another");
  await setDraft("env-2", "t1", "other env");
  expect(await getDraft("env-1", "t1")).toBe("unsent");
  expect((await loadDrafts())[JSON.stringify(["env-1", "t2"])]).toBe("another");

  await clearDraftsForEnvironment("env-1");
  expect(await getDraft("env-1", "t1")).toBe("");
  expect(await getDraft("env-2", "t1")).toBe("other env");

  await removeEnvironment("env-1");
  expect((await loadSavedEnvironments()).length).toBe(0);
  expect((await loadLastSelection()).environmentId).toBeNull();
  expect(await getDraft("env-1", "t2")).toBe("");
});

test("mergeDraftsSnapshot applies only dirty keys without clobbering unrelated drafts", async () => {
  await Storage.clear();
  await setDraft("env-1", "t1", "one");
  await setDraft("env-1", "t2", "two");
  await setDraft("env-1", "t3", "three");

  await mergeDraftsSnapshot({
    [JSON.stringify(["env-1", "t2"])]: "updated",
    [JSON.stringify(["env-1", "t3"])]: "",
    [JSON.stringify(["env-1", "t4"])]: "four",
  });

  const drafts = await loadDrafts();
  expect(drafts[JSON.stringify(["env-1", "t1"])]).toBe("one");
  expect(drafts[JSON.stringify(["env-1", "t2"])]).toBe("updated");
  expect(drafts[JSON.stringify(["env-1", "t3"])]).toBeUndefined();
  expect(drafts[JSON.stringify(["env-1", "t4"])]).toBe("four");
});

test("preferences persist theme, recent models, and per-environment settings", async () => {
  await Storage.clear();
  expect(await loadTheme()).toBe("system");
  await saveTheme("light");
  expect(await loadTheme()).toBe("light");

  expect(await loadFollowUpBehavior()).toBe("steer");
  await saveFollowUpBehavior("queue");
  expect(await loadFollowUpBehavior()).toBe("queue");

  expect(await loadRecentModels("env-1")).toEqual([]);
  expect(await loadLastRuntimeMode("env-1")).toBeNull();
  expect(await loadLastModelForProject("env-1", "p1")).toBeNull();

  for (let i = 0; i < 10; i++) {
    await recordRecentModel("env-1", "pi", `model-${i}`);
  }
  let recent = await loadRecentModels("env-1");
  expect(recent.length).toBe(8);
  expect(recent[0]?.model).toBe("model-9");
  expect(recent[7]?.model).toBe("model-2");
  expect(typeof recent[0]?.usedAt).toBe("string");

  // Duplicate moves to front and does not grow the list.
  recent = await recordRecentModel("env-1", "pi", "model-5");
  expect(recent.length).toBe(8);
  expect(recent[0]?.model).toBe("model-5");
  expect(recent.filter((entry) => entry.model === "model-5").length).toBe(1);
  expect(recent.some((entry) => entry.model === "model-1")).toBe(false);

  // Same model on another provider instance is a distinct entry.
  recent = await recordRecentModel("env-1", "codex", "model-5");
  expect(recent.length).toBe(8);
  expect(recent[0]?.instanceId).toBe("codex");
  expect(recent.some((entry) => entry.instanceId === "pi" && entry.model === "model-5")).toBe(true);

  const selection = {
    instanceId: "pi",
    model: "gpt",
    options: [{ id: "effort", value: "high" }],
  };
  await saveLastModelForProject("env-1", "p1", selection);
  expect(await loadLastModelForProject("env-1", "p1")).toEqual(selection);
  expect(await loadLastModelForProject("env-1", "p2")).toBeNull();

  await saveLastRuntimeMode("env-1", "auto");
  expect(await loadLastRuntimeMode("env-1")).toBe("auto");

  // Safe parse falls back to defaults on corrupt storage.
  await Storage.setItem("cgear.theme", "{not-json");
  expect(await loadTheme()).toBe("system");
  await saveTheme("dark");

  await Storage.setItem("cgear.followUpBehavior", JSON.stringify("invalid"));
  expect(await loadFollowUpBehavior()).toBe("steer");
  await Storage.setItem("cgear.followUpBehavior", "{not-json");
  expect(await loadFollowUpBehavior()).toBe("steer");
  await saveFollowUpBehavior("queue");

  await recordRecentModel("env-2", "pi", "other");
  await saveLastRuntimeMode("env-2", "full-access");
  await clearEnvironmentStorage("env-1");
  expect(await loadRecentModels("env-1")).toEqual([]);
  expect(await loadLastModelForProject("env-1", "p1")).toBeNull();
  expect(await loadLastRuntimeMode("env-1")).toBeNull();
  expect((await loadRecentModels("env-2"))[0]?.model).toBe("other");
  expect(await loadLastRuntimeMode("env-2")).toBe("full-access");
  expect(await loadTheme()).toBe("dark");
  expect(await loadFollowUpBehavior()).toBe("queue");
});
