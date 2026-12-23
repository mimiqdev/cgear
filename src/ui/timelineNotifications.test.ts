import { describe, expect, test } from "nsh/test";

import type {
  Actor,
  ChatAttachment,
  CreationSource,
  RunId,
  ThreadId,
  TurnItem,
} from "../contracts";
import { deriveTimelineMinimapItems } from "./timelineMinimap";
import {
  delegationNotificationPreview,
  deriveDelegationNotification,
  groupConsecutiveDelegationNotifications,
  isSubagentReturnMessage,
  planWakeFolds,
} from "./timelineNotifications";

type UserMessage = Extract<TurnItem, { type: "user_message" }>;

function makeUser(
  id: string,
  options: {
    text?: string;
    createdBy?: Actor;
    creationSource?: CreationSource;
    senderThreadId?: ThreadId | undefined;
    runId?: RunId | null;
    attachments?: ChatAttachment[];
  } = {},
): UserMessage {
  return {
    type: "user_message",
    id,
    threadId: "thread-parent",
    runId: options.runId === undefined ? `run-${id}` : options.runId,
    createdBy: options.createdBy ?? "user",
    creationSource: options.creationSource ?? "client",
    ...(options.senderThreadId === undefined
      ? {}
      : { senderThreadId: options.senderThreadId }),
    text: options.text ?? `text-${id}`,
    ...(options.attachments === undefined ? {} : { attachments: options.attachments }),
    createdAt: "2026-12-23T00:00:00Z",
  };
}

function makeReturn(
  id: string,
  text = `Delegated task "${id}" [completed] (taskId: task-${id}, childThreadId: child-${id}):\nfull body ${id}`,
  childThreadId: ThreadId = `child-${id}`,
): UserMessage {
  return makeUser(id, {
    text,
    createdBy: "agent",
    creationSource: "server",
    senderThreadId: childThreadId,
  });
}

function makeAssistant(id: string, text: string): TurnItem {
  return {
    type: "assistant_message",
    id,
    threadId: "thread-parent",
    runId: `run-${id}`,
    text,
    streaming: false,
    createdAt: "2026-12-23T00:00:01Z",
    updatedAt: "2026-12-23T00:00:01Z",
  };
}

function makeReasoning(id: string, text: string): TurnItem {
  return {
    type: "reasoning",
    id,
    threadId: "thread-parent",
    runId: `run-${id}`,
    text,
    streaming: false,
    createdAt: "2026-12-23T00:00:01Z",
    updatedAt: "2026-12-23T00:00:01Z",
  };
}

describe("timelineNotifications", () => {
  test("detects delegated returns only from reliable metadata, never from text", () => {
    const delegated = makeReturn("n1", "plain text without any delegation wording");

    expect(isSubagentReturnMessage(delegated)).toBe(true);
    expect(isSubagentReturnMessage(makeReturn("n2", ""))).toBe(true);
    expect(
      isSubagentReturnMessage(
        makeUser("attachments-only", {
          text: "",
          createdBy: "agent",
          creationSource: "server",
          senderThreadId: "child-a",
          attachments: [{ id: "att-1", name: "report.pdf", mimeType: "application/pdf" }],
        }),
      ),
    ).toBe(true);

    const nonReturns: TurnItem[] = [
      // Human text that looks exactly like a delegated task header stays a user message.
      makeUser("spoof-human", {
        text: 'Delegated task "Spoof" [failed] (taskId: task-x, childThreadId: child-x)',
      }),
      // Human message carrying sender metadata is still not an agent/server return.
      makeUser("spoof-user", {
        text: 'Delegated task "Spoof" [failed]',
        createdBy: "user",
        creationSource: "server",
        senderThreadId: "child-x",
      }),
      // The original MCP task dispatched to a child thread keeps its user message row.
      makeUser("mcp-child-prompt", {
        text: "Do the delegated task",
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: "thread-parent",
      }),
      // Server-authored agent messages without a sender thread (goal, schedule, PR, usage).
      makeUser("server-agent-no-sender", {
        text: "Continue working toward the goal",
        createdBy: "agent",
        creationSource: "server",
      }),
      makeUser("provider-agent-with-sender", {
        text: "Provider synthetic prompt",
        createdBy: "agent",
        creationSource: "provider",
        senderThreadId: "child-x",
      }),
      makeUser("empty-sender", {
        text: "Empty sender metadata",
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: "   ",
      }),
      makeAssistant("assistant", "Assistant text"),
      makeReasoning("reasoning", "Thinking"),
    ];

    for (const item of nonReturns) {
      expect(isSubagentReturnMessage(item)).toBe(false);
      expect(deriveDelegationNotification(item)).toBeNull();
    }
  });

  test("derives a structured notification while preserving the original text and attachments", () => {
    const attachments: ChatAttachment[] = [
      { id: "att-1", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 12 },
    ];
    const item = makeUser("n1", {
      text: 'Delegated task "Audit" [failed] (taskId: task-1, childThreadId: child-a):\n\n  first detail line\nsecond **detail** line',
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: "child-a",
      attachments,
      runId: "run-wake-1",
    });

    const before = JSON.stringify(item);
    expect(delegationNotificationPreview(item.text)).toBe(
      'Delegated task "Audit" [failed] (taskId: task-1, childThreadId: child-a):',
    );
    expect(delegationNotificationPreview(" \n\t\n")).toBe("Agent returned with no text.");

    expect(deriveDelegationNotification(item)).toEqual({
      id: "n1",
      threadId: "thread-parent",
      runId: "run-wake-1",
      childThreadId: "child-a",
      createdAt: "2026-12-23T00:00:00Z",
      text: item.text,
      preview:
        'Delegated task "Audit" [failed] (taskId: task-1, childThreadId: child-a):',
      attachments,
    });
    expect(JSON.stringify(item)).toBe(before);
  });

  test("groups only consecutive delegated returns without mutating source items", () => {
    const u1 = makeUser("u1", { text: "Human prompt" });
    const n1 = makeReturn("n1");
    const n2 = makeReturn("n2");
    const assistant = makeAssistant("a1", "Reply");
    const n3 = makeReturn("n3");
    const reasoning = makeReasoning("r1", "Thinking");
    const n4 = makeReturn("n4");
    const n5 = makeReturn("n5");
    const items: TurnItem[] = [u1, n1, n2, assistant, n3, reasoning, n4, n5];
    const before = JSON.stringify(items);

    const groups = groupConsecutiveDelegationNotifications(items);
    expect(groups.map((group) => group.key)).toEqual([
      "delegation-group:n1",
      "delegation-group:n3",
      "delegation-group:n4",
    ]);
    expect(groups.map((group) => group.notifications.map((entry) => entry.id))).toEqual([
      ["n1", "n2"],
      ["n3"],
      ["n4", "n5"],
    ]);
    expect(groups[0]!.notifications[1]!.childThreadId).toBe("child-n2");
    expect(JSON.stringify(items)).toBe(before);
  });

  test("excludes delegated returns from manual minimap turns and keeps assistant previews across them", () => {
    const u1 = makeUser("u1", { text: "Please audit the repo" });
    const n1 = makeReturn("n1");
    const n2 = makeReturn("n2");
    const a1 = makeAssistant("a1", "Final audit report");
    const u2 = makeUser("u2", { text: "Next question" });
    const a2 = makeAssistant("a2", "Second reply");
    const items: TurnItem[] = [u1, n1, n2, a1, u2, a2];
    const before = JSON.stringify(items);

    const turns = deriveTimelineMinimapItems(items);
    expect(turns).toEqual([
      {
        id: "u1",
        itemIndex: 0,
        userText: "Please audit the repo",
        assistantText: "Final audit report",
      },
      {
        id: "u2",
        itemIndex: 4,
        userText: "Next question",
        assistantText: "Second reply",
      },
    ]);

    const singleHumanTurn: TurnItem[] = [
      makeUser("only-human", { text: "Only one manual turn" }),
      makeReturn("return-1"),
      makeReturn("return-2"),
      makeReturn("return-3"),
      makeAssistant("answer", "One answer"),
    ];
    const singleTurns = deriveTimelineMinimapItems(singleHumanTurn);
    expect(singleTurns).toHaveLength(1);
    expect(singleTurns[0]!.id).toBe("only-human");
    expect(singleTurns[0]!.assistantText).toBe("One answer");
    expect(JSON.stringify(items)).toBe(before);
  });
});

test("a mixed cohort opens the list and never masquerades as one child or a human", () => {
  const item: UserMessage = {
    ...makeUser("cohort", { createdBy: "agent", creationSource: "server" }),
    notification: { kind: "delegated_task", title: "2 delegated tasks",
      taskIds: ["one", "two"], parentRunId: "original", status: "failed" },
  };
  const row = deriveDelegationNotification(item);
  expect(row?.childThreadId).toBeNull();
  expect(row?.preview).toBe("2 delegated tasks");
  expect(row?.badge?.tone).toBe("danger");
  expect(deriveTimelineMinimapItems([item])).toHaveLength(0);
  expect(deriveDelegationNotification({ ...item, createdBy: "user" })).toBeNull();
});

test("completed wakes fold only into the uninterrupted owner of every task", () => {
  const parent = makeUser("parent");
  const wake: UserMessage = {
    ...makeReturn("wake"), senderThreadId: undefined,
    notification: { kind: "delegated_task", parentRunId: "run-parent", taskIds: ["a", "b"],
      status: "completed", title: "Two tasks" },
  };
  const answer = makeAssistant("wake", "Answer");
  answer.id = "answer";
  const run = { threadId: parent.threadId, status: "completed", createdBy: "agent", creationSource: "server" } as const;
  const tasks = ["a", "b"].map(taskId => ({
    taskId, parentThreadId: parent.threadId, parentRunId: "run-parent", childThreadId: taskId,
  }));
  const runs = new Map([["run-wake", run]]);
  const items = [parent, wake, answer];
  const folded = planWakeFolds(items, runs, tasks);
  expect(folded.folded.has(wake.id)).toBe(true);
  expect(folded.targetByRunId.get("run-wake")).toBe("run-parent");
  expect(folded.atAnchor.get("parent")?.[0]?.id).toBe(wake.id);
  for (const list of [[wake, answer], [parent, wake], [parent, makeUser("next"), wake, answer],
    [parent, wake, makeUser("next"), answer], [parent, makeAssistant("unrelated", "Other"), wake, answer]]) {
    expect(planWakeFolds(list, runs, tasks).folded.size).toBe(0);
  }
  expect(planWakeFolds(items, runs, tasks.slice(1)).folded.size).toBe(0);
  expect(planWakeFolds(items, runs, tasks.map(t => ({ ...t, parentThreadId: "elsewhere" }))).folded.size).toBe(0);
  for (const status of ["queued", "running", "failed", "interrupted", "cancelled"] as const) {
    expect(planWakeFolds(items, new Map([["run-wake", { ...run, status }]]), tasks).folded.size).toBe(0);
  }
  if (wake.notification?.kind === "delegated_task") wake.notification.status = "failed";
  expect(planWakeFolds(items, runs, tasks).folded.size).toBe(0);
});
