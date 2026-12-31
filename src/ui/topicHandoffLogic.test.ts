import { describe, expect, test } from "nsh/test";

import type {
  IsoDateTime,
  ThreadId,
  TopicHandoffId,
  TopicId,
  TurnItem,
  TurnItemId,
} from "../contracts";
import { formatAttentionKindLabel, isHighAttentionKind } from "./needsYouLogic";
import { isSubagentReturnMessage, isVisibleWhileRunQueued } from "./timelineNotifications";
import {
  deriveTopicHandoffCard,
  formatDeliverableAttribution,
  formatTopicHandoffStatusBadge,
  resolveTopicHandoffJumpThreadId,
  trimHandoffPreview,
} from "./topicHandoffLogic";

const NOW = "2026-12-31T10:00:00.000Z" as IsoDateTime;
const SRC_TOPIC = "topic_src" as TopicId;
const DST_TOPIC = "topic_dst" as TopicId;
const HANDOFF_ID = "tqh_123" as TopicHandoffId;

describe("topicHandoffLogic", () => {
  test("derives outgoing, incoming, and auto-reply cards with directional headers", () => {
    const outgoing: TurnItem = {
      type: "user_message",
      id: "item_out" as TurnItemId,
      threadId: "thread_src" as ThreadId,
      runId: null,
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: "thread_dst" as ThreadId,
      notification: {
        kind: "topic_handoff_outgoing",
        handoffId: HANDOFF_ID,
        sourceTopicId: SRC_TOPIC,
        sourceTopicTitle: "Alpha",
        targetTopicId: DST_TOPIC,
        targetTopicTitle: "Beta",
        senderAgent: "Release Lead",
        taskBrief: "Publish release notes",
        expectedOutput: "PR URL",
        status: "dispatched",
        hopDepth: 1,
        rootHandoffId: HANDOFF_ID,
        createdAt: NOW,
      },
      text: "Release Lead -> Beta",
      attachments: [],
      createdAt: NOW,
    };

    const outCard = deriveTopicHandoffCard(outgoing);
    expect(outCard).not.toBeNull();
    expect(outCard?.headerTitle).toBe("Release Lead -> Beta");
    expect(outCard?.statusBadge.label).toBe("Dispatched");
    expect(outCard?.jumpTargetTopicId).toBe(DST_TOPIC);
    expect(isSubagentReturnMessage(outgoing)).toBe(false);
    expect(isVisibleWhileRunQueued(outgoing)).toBe(true);

    const incoming: TurnItem = {
      ...outgoing,
      id: "item_in" as TurnItemId,
      threadId: "thread_dst" as ThreadId,
      senderThreadId: "thread_src" as ThreadId,
      notification: {
        kind: "topic_handoff_incoming",
        handoffId: HANDOFF_ID,
        sourceTopicId: SRC_TOPIC,
        sourceTopicTitle: "Alpha",
        targetTopicId: DST_TOPIC,
        targetTopicTitle: "Beta",
        senderAgent: "Release Lead",
        taskBrief: "Publish release notes",
        expectedOutput: "PR URL",
        hopDepth: 1,
        rootHandoffId: HANDOFF_ID,
        createdAt: NOW,
      },
    };

    const inCard = deriveTopicHandoffCard(incoming);
    expect(inCard).not.toBeNull();
    expect(inCard?.headerTitle).toBe("From Alpha : Release Lead");
    expect(inCard?.sourceTopicId).toBe(SRC_TOPIC);
    expect(inCard?.jumpTargetTopicId).toBe(SRC_TOPIC);
    expect(isSubagentReturnMessage(incoming)).toBe(false);
    expect(isVisibleWhileRunQueued(incoming)).toBe(true);

    const reply: TurnItem = {
      ...outgoing,
      id: "item_rep" as TurnItemId,
      notification: {
        kind: "topic_handoff_reply",
        handoffId: HANDOFF_ID,
        sourceTopicId: SRC_TOPIC,
        sourceTopicTitle: "Alpha",
        targetTopicId: DST_TOPIC,
        targetTopicTitle: "Beta",
        replySummary: "Opened PR #42",
        deliverables: [
          {
            label: "Release Notes PR",
            reference: "https://example.com/pr/42",
            sourceTopicId: SRC_TOPIC,
            sourceTopicTitle: "Alpha",
          },
        ],
        truncated: false,
        repliedAt: NOW,
        acceptanceRequired: true,
      },
    };

    const repCard = deriveTopicHandoffCard(reply);
    expect(repCard).not.toBeNull();
    expect(repCard?.headerTitle).toBe("From Beta : Replied");
    expect(repCard?.acceptanceRequired).toBe(true);
    expect(repCard?.statusBadge.label).toBe("Acceptance required");
    expect(repCard?.deliverables.length).toBe(1);
    expect(formatDeliverableAttribution(repCard!.deliverables[0]!, "Beta")).toBe("From Alpha");
    expect(isSubagentReturnMessage(reply)).toBe(false);
    expect(isVisibleWhileRunQueued(reply)).toBe(true);

    const humanMessage: TurnItem = {
      ...outgoing,
      id: "item_human" as TurnItemId,
      createdBy: "user",
      creationSource: "client",
      senderThreadId: undefined,
      notification: undefined,
    };
    expect(isVisibleWhileRunQueued(humanMessage)).toBe(false);
  });

  test("formats all handoff statuses and trims long previews", () => {
    expect(formatTopicHandoffStatusBadge("pending_approval")).toEqual({
      label: "Pending approval",
      tone: "warning",
    });
    expect(formatTopicHandoffStatusBadge("dispatched").tone).toBe("neutral");
    expect(formatTopicHandoffStatusBadge("replied").tone).toBe("success");
    expect(formatTopicHandoffStatusBadge("rejected").tone).toBe("danger");
    expect(formatTopicHandoffStatusBadge("failed").tone).toBe("danger");

    expect(trimHandoffPreview("short", 10)).toBe("short");
    expect(trimHandoffPreview("abcdefghijklmno", 10)).toBe("abcdefghij…");
  });

  test("skips archived topics when resolving jump target", () => {
    const activeTopics = [
      { id: DST_TOPIC, leadThreadId: "thread_dst" as ThreadId, status: "active" as const },
    ];
    const archivedTopics = [
      { id: DST_TOPIC, leadThreadId: "thread_dst" as ThreadId, status: "archived" as const },
    ];
    expect(resolveTopicHandoffJumpThreadId({ jumpTargetTopicId: DST_TOPIC }, activeTopics)).toBe(
      "thread_dst",
    );
    expect(resolveTopicHandoffJumpThreadId({ jumpTargetTopicId: DST_TOPIC }, archivedTopics)).toBe(
      null,
    );
  });

  test("registers topic_handoff_approval as high-attention Needs You item", () => {
    expect(formatAttentionKindLabel("topic_handoff_approval")).toBe("Cross-Topic handoff");
    expect(isHighAttentionKind("topic_handoff_approval")).toBe(true);
  });
});
