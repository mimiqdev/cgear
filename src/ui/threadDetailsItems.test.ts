import { expect, test } from "nsh/test";

import {
  THREAD_DETAILS_ITEMS,
  THREAD_DETAILS_STORAGE_KEY,
  groupThreadDetailsItems,
  groupVisibleThreadDetailsSections,
  isDefaultThreadDetailsVisibility,
  readThreadDetailsVisibility,
  resetThreadDetailsVisibility,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  writeThreadDetailsVisibility,
} from "./threadDetailsItems";
import type { WebStorageLike } from "./workspaceLayout";

function memoryStorage(initial?: Record<string, string>): WebStorageLike & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

test("default visibility matches expected T3-aligned defaults", () => {
  const visibility = resolveThreadDetailsVisibility();
  expect(visibility).toEqual({
    environment: true,
    workspace: true,
    scripts: true,
    branch: true,
    changes: true,
    repositories: true,
    automations: true,
    lineage: true,
    tasks: false,
    context: false,
  });
  expect(isDefaultThreadDetailsVisibility(visibility)).toBe(true);
});

test("setThreadDetailsItem stores only non-default choices and detects customization", () => {
  const hiddenEnv = setThreadDetailsItem({}, "environment", false);
  expect(hiddenEnv).toEqual({ environment: false });
  expect(isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(hiddenEnv))).toBe(false);

  const enabledTasks = setThreadDetailsItem(hiddenEnv, "tasks", true);
  expect(enabledTasks).toEqual({ environment: false, tasks: true });

  const restoredEnv = setThreadDetailsItem(enabledTasks, "environment", true);
  expect(restoredEnv).toEqual({ tasks: true });

  const allDefault = setThreadDetailsItem(restoredEnv, "tasks", false);
  expect(allDefault).toEqual({});
  expect(isDefaultThreadDetailsVisibility(resolveThreadDetailsVisibility(allDefault))).toBe(true);
});

test("storage round-trip persists overrides and clears key when reset", () => {
  const storage = memoryStorage();
  const next = setThreadDetailsItem(
    setThreadDetailsItem({}, "context", true),
    "changes",
    false,
  );
  writeThreadDetailsVisibility(next, storage);
  expect(storage.data.has(THREAD_DETAILS_STORAGE_KEY)).toBe(true);

  const read = readThreadDetailsVisibility(storage);
  expect(read).toEqual({ changes: false, context: true });
  expect(resolveThreadDetailsVisibility(read).context).toBe(true);
  expect(resolveThreadDetailsVisibility(read).changes).toBe(false);

  const reset = resetThreadDetailsVisibility(storage);
  expect(storage.data.has(THREAD_DETAILS_STORAGE_KEY)).toBe(false);
  expect(isDefaultThreadDetailsVisibility(reset)).toBe(true);
});

test("writeThreadDetailsVisibility removes storage key when overrides only match defaults", () => {
  const storage = memoryStorage({
    [THREAD_DETAILS_STORAGE_KEY]: JSON.stringify({ context: true }),
  });
  writeThreadDetailsVisibility({ context: false, environment: true }, storage);
  expect(storage.data.has(THREAD_DETAILS_STORAGE_KEY)).toBe(false);
});

test("readThreadDetailsVisibility falls back cleanly on invalid or throwing storage", () => {
  expect(readThreadDetailsVisibility(memoryStorage())).toEqual({});
  expect(
    readThreadDetailsVisibility(memoryStorage({ [THREAD_DETAILS_STORAGE_KEY]: "{not json" })),
  ).toEqual({});
  expect(
    readThreadDetailsVisibility(memoryStorage({ [THREAD_DETAILS_STORAGE_KEY]: "[]" })),
  ).toEqual({});
  expect(
    readThreadDetailsVisibility(memoryStorage({ [THREAD_DETAILS_STORAGE_KEY]: "\"str\"" })),
  ).toEqual({});
  expect(
    readThreadDetailsVisibility(
      memoryStorage({
        [THREAD_DETAILS_STORAGE_KEY]: JSON.stringify({
          environment: "yes",
          unknownKey: true,
          context: true,
        }),
      }),
    ),
  ).toEqual({ context: true });

  const throwingStorage: WebStorageLike = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  };
  expect(readThreadDetailsVisibility(throwingStorage)).toEqual({});
  expect(() => writeThreadDetailsVisibility({ context: true }, throwingStorage)).not.toThrow();
});

test("section grouping combines workspace and versionControl neighbors and isolates standalone items", () => {
  const groups = groupThreadDetailsItems(THREAD_DETAILS_ITEMS);
  expect(groups.map((g) => ({ group: g.group, title: g.title, ids: g.items.map((i) => i.id) }))).toEqual([
    { group: "workspace", title: "Workspace", ids: ["environment", "workspace", "scripts"] },
    { group: "versionControl", title: "Version Control", ids: ["branch", "changes", "repositories"] },
    { group: null, title: "Automations", ids: ["automations"] },
    { group: null, title: "Lineage", ids: ["lineage"] },
    { group: null, title: "Agent tasks", ids: ["tasks"] },
    { group: null, title: "Context window", ids: ["context"] },
  ]);

  const subset = groupVisibleThreadDetailsSections(["workspace", "branch", "lineage"]);
  expect(subset.map((g) => ({ group: g.group, ids: g.items.map((i) => i.id) }))).toEqual([
    { group: "workspace", ids: ["workspace"] },
    { group: "versionControl", ids: ["branch"] },
    { group: null, ids: ["lineage"] },
  ]);

  expect(groupVisibleThreadDetailsSections([])).toEqual([]);
});
