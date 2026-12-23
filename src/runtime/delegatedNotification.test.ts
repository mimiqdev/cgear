import { expect, test } from "nsh/test";
import type { TurnItem } from "../contracts";
import { projectDelegatedNotification } from "./delegatedNotification";
import { deriveTimelineMinimapItems } from "../ui/timelineMinimap";

const wake: Extract<TurnItem, { type: "user_message" }> = {
  type: "user_message", id: "wake", threadId: "parent", runId: "auto", createdAt: "2026-12-23",
  createdBy: "agent", creationSource: "server", senderThreadId: "child",
  text: 'Delegated task "Audit" [completed] full result',
  notification: { kind: "delegated_task", title: "Audit", taskIds: ["task"], parentRunId: "first", status: "completed" },
};
const human = { ...wake, createdBy: "user" as const, creationSource: "client" as const,
  id: "user", runId: "first" };

test("notification projection retains origin and omits raw input without rewriting history", () => {
  const projected = projectDelegatedNotification(wake);
  expect(projected?.source).toEqual(wake.notification);
  expect(projected?.senderThreadId).toBe("child");
  expect(JSON.stringify(projected).includes("full result")).toBe(false);
  expect(wake.text.includes("full result")).toBe(true);
  expect(projectDelegatedNotification(human)).toBe(null);
  expect(projectDelegatedNotification({ ...wake, creationSource: "mcp" })).toBe(null);
  const { notification, ...other } = wake;
  expect(projectDelegatedNotification(other)).toBe(null);
});

test("minimap skips notifications, automatic runs and steers but retains human text and indices", () => {
  const rows = deriveTimelineMinimapItems([
    human, { ...human, id: "steer" }, wake, { ...human, id: "later", runId: "auto" },
    { type: "assistant_message", id: "answer", runId: "auto", threadId: "parent",
      text: "Report", streaming: false, createdAt: wake.createdAt, updatedAt: wake.createdAt },
    { ...human, id: "new", runId: null },
  ]);
  expect(rows.map(row => row.itemIndex)).toEqual([0, 5]);
  expect(rows[0]?.userText).toBe(wake.text);
  expect(rows[0]?.assistantText).toBe("Report");
});
