import { expect, test } from "nsh/test";

import type { TurnItem } from "../contracts";
import {
  activeMatch,
  buildSegmentKeyByItemId,
  createThreadFindState,
  findMatches,
  formatThreadFindCount,
  indexTurnItems,
  nextMatch,
  nextMatchIndex,
  prevMatch,
  prevMatchIndex,
  resolveTargetSegmentKey,
} from "./threadFindLogic";

const NOW = "2026-12-25T00:00:00Z";

function sampleItems(): TurnItem[] {
  return [
    {
      type: "user_message",
      id: "u1",
      threadId: "t1",
      runId: "r1",
      createdBy: "user",
      creationSource: "client",
      text: "Check the Orion deployment pipeline",
      attachments: [{ id: "a1", name: "orion-plan.md", mimeType: "text/markdown" }],
      createdAt: NOW,
    },
    {
      type: "tool_call",
      id: "tc1",
      threadId: "t1",
      runId: "r1",
      toolName: "shell",
      input: { title: "Inspect Orion config", command: "cat deploy/orion.toml" },
      output: "ORION_ENV=staging\nstatus=ok",
      status: "completed",
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
    {
      type: "assistant_message",
      id: "a1",
      threadId: "t1",
      runId: "r1",
      text: "The staging deploy is green and ready for promotion.",
      streaming: false,
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      type: "system_note",
      id: "s1",
      threadId: "t1",
      runId: "r2",
      message: "Plan updated: promote orion after canary checks.",
      level: "info",
      createdAt: NOW,
    },
  ];
}

test("indexes user prompts, tool calls, command outputs, assistant replies, and plans", () => {
  const items = sampleItems();
  const segmentKeys = buildSegmentKeyByItemId([
    { key: "u1", item: items[0]! },
    { key: "wg:tc1", items: [items[1]!] },
    { key: "a1", item: items[2]! },
    { key: "s1", item: items[3]! },
  ]);
  const entries = indexTurnItems(items, { segmentKeyByItemId: segmentKeys });

  const orionMatches = findMatches(entries, "ORION");
  expect(orionMatches.map((m) => m.itemId)).toEqual(["u1", "tc1", "s1"]);
  expect(orionMatches[0]?.occurrenceCount).toBe(2); // text + attachment name
  expect(resolveTargetSegmentKey(orionMatches[1]!, segmentKeys)).toBe("wg:tc1");

  const outputMatches = findMatches(entries, "staging");
  expect(outputMatches.map((m) => m.itemId)).toEqual(["tc1", "a1"]);
  expect(outputMatches.map((m) => m.segmentKey)).toEqual(["wg:tc1", "a1"]);

  const planMatches = findMatches(entries, "canary checks");
  expect(planMatches.map((m) => m.itemId)).toEqual(["s1"]);
});

test("wraps active index forward and backward and formats counters", () => {
  const entries = indexTurnItems(sampleItems());
  let state = createThreadFindState("orion", entries);
  expect(state.matches.length).toBe(3);
  expect(state.activeIndex).toBe(0);
  expect(formatThreadFindCount(state.activeIndex, state.matches.length, true)).toBe("1 / 3");

  state = nextMatch(state);
  expect(state.activeIndex).toBe(1);
  expect(activeMatch(state)?.itemId).toBe("tc1");
  expect(formatThreadFindCount(state.activeIndex, state.matches.length, true)).toBe("2 / 3");

  state = nextMatch(state);
  state = nextMatch(state);
  expect(state.activeIndex).toBe(0);

  state = prevMatch(state);
  expect(state.activeIndex).toBe(2);
  expect(activeMatch(state)?.itemId).toBe("s1");

  expect(nextMatchIndex(0, 0)).toBe(0);
  expect(prevMatchIndex(0, 0)).toBe(0);
  expect(formatThreadFindCount(0, 0, true)).toBe("0 results");
  expect(formatThreadFindCount(0, 0, false)).toBe("");
});

test("blank or unmatched query returns empty matches and null active match", () => {
  const entries = indexTurnItems(sampleItems());
  const blank = createThreadFindState("   ", entries);
  expect(blank.matches).toEqual([]);
  expect(blank.totalOccurrences).toBe(0);
  expect(activeMatch(blank)).toBeNull();

  const missing = createThreadFindState("no-such-token-xyz", entries);
  expect(missing.matches).toEqual([]);
  expect(missing.totalOccurrences).toBe(0);
  expect(activeMatch(missing)).toBeNull();
  expect(nextMatch(missing).activeIndex).toBe(0);
  expect(prevMatch(missing).activeIndex).toBe(0);
});

test("indexTurnItems caches unchanged tool call extraction by object reference", () => {
  let serializeCalls = 0;
  const toolInput = {
    title: "Run check",
    toJSON() {
      serializeCalls += 1;
      return { title: "Run check", payload: "cached" };
    },
  };
  const toolItem: TurnItem = {
    type: "tool_call",
    id: "tc-cache",
    threadId: "t1",
    runId: "r1",
    toolName: "shell",
    input: toolInput,
    output: "ok",
    status: "completed",
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
  };
  const streamingA: TurnItem = {
    type: "assistant_message",
    id: "a-stream",
    threadId: "t1",
    runId: "r1",
    text: "Hel",
    streaming: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  const streamingB: TurnItem = { ...streamingA, text: "Hello" };

  const first = indexTurnItems([toolItem, streamingA]);
  const second = indexTurnItems([toolItem, streamingB]);

  expect(serializeCalls).toBe(1);
  expect(first[0]?.normalizedText).toBe(second[0]?.normalizedText);
  expect(second[1]?.normalizedText).toBe("hello");
});
