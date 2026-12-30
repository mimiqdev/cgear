import { expect, test } from "nsh/test";
import {
  applyWorkspaceLocationChange,
  DEFAULT_WORKSPACE_VIEW,
  findNavigationStep,
  pushNavigationEntry,
  resolveWorkspaceLocation,
  type EnvironmentNavigationSnapshot,
  type NavigationHistoryState,
  type WorkspaceLocation,
} from "./navigationHistory";

const lead: WorkspaceLocation = {
  ...DEFAULT_WORKSPACE_VIEW,
  environmentId: "env",
  projectId: "scratch",
  threadId: "lead",
};

const viewOf = (location: WorkspaceLocation) => ({
  page: location.page,
  topicView: location.topicView,
  needsYouTopic: location.needsYouTopic,
});

const move = (current: WorkspaceLocation, change: Parameters<typeof applyWorkspaceLocationChange>[2]) =>
  applyWorkspaceLocationChange(current, viewOf(current), change)!;

test("opening another thread resets the Topic view unless the move names one", () => {
  const overview = move(lead, { topicView: "overview" });
  expect(overview.topicView).toBe("overview");
  expect(move(overview, { threadId: "worker" }).topicView).toBe("chat");
  expect(move(overview, { page: "issues" }).topicView).toBe("overview");
  expect(move(lead, { threadId: "other-lead", topicView: "overview" }).topicView).toBe("overview");
});

test("the Needs You filter lives only on the Needs You page", () => {
  const filtered = move(lead, {
    page: "needs-you",
    needsYouTopic: { environmentId: "env", topicId: "topic" },
  });
  expect(filtered.needsYouTopic?.topicId).toBe("topic");
  // Opening a Worker from the filtered page keeps the filter only in the history entry.
  const worker = move(filtered, { page: "chat", threadId: "worker", projectId: "scratch" });
  expect(worker.needsYouTopic).toBe(null);
  // Reopening Needs You from elsewhere starts unfiltered; staying on the page keeps it.
  expect(move(worker, { page: "needs-you" }).needsYouTopic).toBe(null);
  expect(move(filtered, { threadId: "worker" }).needsYouTopic?.topicId).toBe("topic");
});

test("switching environments without a selection clears project and thread", () => {
  const next = move(lead, { environmentId: "env-2", page: "all-topics" });
  expect(next).toEqual({ ...DEFAULT_WORKSPACE_VIEW, page: "all-topics", environmentId: "env-2", projectId: null, threadId: null });
});

const snapshot: EnvironmentNavigationSnapshot = {
  shellReady: true,
  projects: [{ id: "scratch" }],
  threads: [{ id: "lead", projectId: "scratch" }],
};

test("a deleted thread skips Chat entries but keeps page entries reachable", () => {
  const deletedChat: WorkspaceLocation = { ...lead, threadId: "deleted" };
  expect(resolveWorkspaceLocation(deletedChat, snapshot).status).toBe("missing-thread");

  const deletedBehindPage: WorkspaceLocation = { ...deletedChat, page: "pull-requests" };
  const resolved = resolveWorkspaceLocation(deletedBehindPage, snapshot);
  expect(resolved.status).toBe("valid");
  expect(resolved.target).toEqual({ ...deletedBehindPage, threadId: null });

  let history: NavigationHistoryState = { entries: [], index: -1 };
  for (const entry of [deletedBehindPage, deletedChat, lead]) {
    history = pushNavigationEntry(history, entry);
  }
  const back = findNavigationStep(
    history,
    "back",
    (entry) => resolveWorkspaceLocation(entry, snapshot),
    lead,
  );
  expect(back?.index).toBe(0);
  expect(back?.skipped).toBe(1);
  expect(back?.entry.page).toBe("pull-requests");
});

test("history treats the same thread on different pages or views as separate entries", () => {
  let history: NavigationHistoryState = { entries: [], index: -1 };
  history = pushNavigationEntry(history, lead);
  history = pushNavigationEntry(history, { ...lead, topicView: "overview" });
  history = pushNavigationEntry(history, { ...lead, page: "needs-you" });
  history = pushNavigationEntry(history, { ...lead, page: "needs-you" });
  expect(history.entries.length).toBe(3);
});

test("home page stays reachable with a deleted thread and clears Needs You filters", () => {
  const filtered = move(lead, {
    page: "needs-you",
    needsYouTopic: { environmentId: "env", topicId: "topic" },
  });
  const home = move(filtered, { page: "home" });
  expect(home.page).toBe("home");
  expect(home.needsYouTopic).toBe(null);

  const deletedBehindHome: WorkspaceLocation = { ...home, threadId: "deleted" };
  const resolved = resolveWorkspaceLocation(deletedBehindHome, snapshot);
  expect(resolved.status).toBe("valid");
  expect(resolved.target).toEqual({ ...deletedBehindHome, threadId: null });

  const backToChat = move(home, { page: "chat" });
  expect(backToChat.page).toBe("chat");
  expect(backToChat.threadId).toBe(lead.threadId);
});
