import { expect, test } from "nsh/test";

import {
  FILES_VIEW_STATE_LIMIT,
  forgetFilesViewEnvironment,
  recallFilesViewState,
  rememberFilesViewState,
  type FilesViewState,
} from "./filesViewState";

function viewState(overrides: Partial<FilesViewState> = {}): FilesViewState {
  return {
    expandedDirs: ["src", "src/ui"],
    selectedTreeId: "src/ui/FilesTab.tsx",
    searchQuery: "needle",
    searchMode: "content",
    entryMode: "all",
    caseSensitive: true,
    wholeWord: false,
    regex: false,
    searchShown: true,
    highlightKey: "content:src/a.ts:12:3",
    highlightIndex: 3,
    collapsedSearchGroups: ["src/b.ts"],
    visibleMatchCount: 400,
    ...overrides,
  };
}

test("Files view state is kept per environment and thread", () => {
  forgetFilesViewEnvironment("env-a");
  forgetFilesViewEnvironment("env-b");
  rememberFilesViewState("env-a", "thread-1", viewState({ searchQuery: "a1" }));
  rememberFilesViewState("env-b", "thread-1", viewState({ searchQuery: "b1" }));
  rememberFilesViewState("env-a", "thread-2", viewState({ expandedDirs: ["docs"] }));

  expect(recallFilesViewState("env-a", "thread-1")?.searchQuery).toBe("a1");
  expect(recallFilesViewState("env-b", "thread-1")?.searchQuery).toBe("b1");
  expect(recallFilesViewState("env-a", "thread-2")?.expandedDirs).toEqual(["docs"]);
  expect(recallFilesViewState("env-b", "thread-2")).toBeNull();
});

test("forgetting an environment drops only its Files view state", () => {
  rememberFilesViewState("env-a", "thread-1", viewState());
  rememberFilesViewState("env-b", "thread-1", viewState());
  forgetFilesViewEnvironment("env-a");

  expect(recallFilesViewState("env-a", "thread-1")).toBeNull();
  expect(recallFilesViewState("env-b", "thread-1")).not.toBeNull();
  forgetFilesViewEnvironment("env-b");
});

test("returning to an untouched Files view clears the saved state", () => {
  rememberFilesViewState("env-a", "thread-1", viewState());
  rememberFilesViewState(
    "env-a",
    "thread-1",
    viewState({
      expandedDirs: [],
      selectedTreeId: null,
      searchQuery: "",
      searchMode: "files",
      caseSensitive: false,
      searchShown: false,
    }),
  );
  expect(recallFilesViewState("env-a", "thread-1")).toBeNull();
});

test("Files view state evicts the least recently saved thread past the limit", () => {
  forgetFilesViewEnvironment("env-cap");
  for (let index = 0; index < FILES_VIEW_STATE_LIMIT; index += 1) {
    rememberFilesViewState("env-cap", `thread-${index}`, viewState());
  }
  // Saving thread-0 again makes thread-1 the oldest.
  rememberFilesViewState("env-cap", "thread-0", viewState({ searchQuery: "fresh" }));
  rememberFilesViewState("env-cap", "thread-new", viewState());

  expect(recallFilesViewState("env-cap", "thread-0")?.searchQuery).toBe("fresh");
  expect(recallFilesViewState("env-cap", "thread-1")).toBeNull();
  expect(recallFilesViewState("env-cap", "thread-2")).not.toBeNull();
  expect(recallFilesViewState("env-cap", "thread-new")).not.toBeNull();
  forgetFilesViewEnvironment("env-cap");
});

test("Files view state and session keys isolate by effective projectId", () => {
  forgetFilesViewEnvironment("env-lead");
  rememberFilesViewState("env-lead", "th-lead", viewState({ searchQuery: "repo-a" }), "proj-a");
  rememberFilesViewState("env-lead", "th-lead", viewState({ searchQuery: "repo-b" }), "proj-b");

  expect(recallFilesViewState("env-lead", "th-lead", "proj-a")?.searchQuery).toBe("repo-a");
  expect(recallFilesViewState("env-lead", "th-lead", "proj-b")?.searchQuery).toBe("repo-b");
  expect(recallFilesViewState("env-lead", "th-lead", "proj-c")).toBeNull();
  forgetFilesViewEnvironment("env-lead");
});
