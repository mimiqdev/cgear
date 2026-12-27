import { describe, expect, test } from "nsh/test";

import type { PendingAttentionItem, ThreadShell } from "../contracts";
import {
  attentionItemKey,
  computeFourDimTopicStatus,
  filterAttentionByTopic,
  formatAttentionKindLabel,
  parseCgearThreadLink,
  reconcileAttentionFocus,
  remoteAttentionBlocker,
  resolveCgearThreadLink,
  stepAttentionFocus,
  type ScopedAttentionItem,
} from "./needsYouLogic";

function makeScoped(
  envId: string,
  threadId: string,
  requestKind: PendingAttentionItem["requestKind"],
  requestId: string,
  topicId?: string,
): ScopedAttentionItem {
  const item: PendingAttentionItem = {
    threadId,
    ...(topicId !== undefined ? { topicId } : {}),
    requestKind,
    requestId,
    title: `${requestKind}:${requestId}`,
    createdAt: "2026-12-26T10:00:00Z",
  };
  return {
    key: attentionItemKey(envId, item),
    environmentId: envId,
    environmentName: "Local",
    stale: false,
    item,
  };
}

describe("needsYouLogic", () => {
  test("peer attention requires the execution host and a synchronized Worker", () => {
    const item = makeScoped("A", "worker", "command", "req", "topic");
    expect(remoteAttentionBlocker(item, null)).toBe(null);
    item.item.targetEnvironmentId = "B";
    expect(remoteAttentionBlocker(item, null)?.includes("Pair")).toBe(true);
    const store = { connectionState: () => "connected", threads: () => [{ id: "worker" }] };
    expect(remoteAttentionBlocker(item, { ...store, connectionState: () => "reconnecting" })?.includes("Reconnect")).toBe(true);
    expect(remoteAttentionBlocker(item, { ...store, threads: () => [] })?.includes("unavailable")).toBe(true);
    expect(remoteAttentionBlocker(item, store)).toBe(null);
  });

  test("reconcileAttentionFocus anchors by stable identity across multi-device concurrent mutations", () => {
    const a = makeScoped("env_1", "th_w1", "command", "req_1", "topic_1");
    const b = makeScoped("env_1", "th_w2", "secret_request", "sec_2", "topic_1");
    const c = makeScoped("env_1", "th_w3", "user_input", "q_3", "topic_1");

    // User is focused on B (index 1).
    const initial = reconcileAttentionFocus([a, b, c], b.key);
    expect(initial.focused?.key).toBe(b.key);
    expect(initial.focusedIndex).toBe(1);
    expect(initial.shouldReturnToLead).toBe(false);

    // Another device resolves A while user is typing in B -> B shifts to index 0, focus stays on B!
    const afterRemoteResolveA = reconcileAttentionFocus([b, c], b.key);
    expect(afterRemoteResolveA.focused?.key).toBe(b.key);
    expect(afterRemoteResolveA.focusedIndex).toBe(0);
    expect(afterRemoteResolveA.shouldReturnToLead).toBe(false);

    // Another device resolves B -> focus moves cleanly to C.
    const afterRemoteResolveB = reconcileAttentionFocus([c], b.key);
    expect(afterRemoteResolveB.focused?.key).toBe(c.key);
    expect(afterRemoteResolveB.focusedIndex).toBe(0);
    expect(afterRemoteResolveB.shouldReturnToLead).toBe(false);

    // Final item C resolved -> list drains to empty -> signals return to Lead!
    const afterAllResolved = reconcileAttentionFocus([], c.key);
    expect(afterAllResolved.focused).toBeNull();
    expect(afterAllResolved.shouldReturnToLead).toBe(true);
  });

  test("stepAttentionFocus wraps cleanly forward and backward", () => {
    const a = makeScoped("env_1", "th_w1", "command", "req_1", "topic_1");
    const b = makeScoped("env_1", "th_w2", "secret_request", "sec_2", "topic_1");

    const next = stepAttentionFocus([a, b], a.key, 1);
    expect(next.focused?.key).toBe(b.key);
    expect(next.focusedIndex).toBe(1);

    const wrappedNext = stepAttentionFocus([a, b], b.key, 1);
    expect(wrappedNext.focused?.key).toBe(a.key);
    expect(wrappedNext.focusedIndex).toBe(0);

    const wrappedPrev = stepAttentionFocus([a, b], a.key, -1);
    expect(wrappedPrev.focused?.key).toBe(b.key);
    expect(wrappedPrev.focusedIndex).toBe(1);
  });

  test("computeFourDimTopicStatus keeps automation, execution, attentionCount, and connection orthogonal", () => {
    const status = computeFourDimTopicStatus({
      topic: { automationPaused: true },
      leadThread: { status: "idle" },
      workerThreads: [{ status: "running" }],
      attentionCount: 2,
      isConnected: false,
    });
    expect(status).toEqual({
      automation: "paused",
      execution: "running",
      attentionCount: 2,
      connection: "stale",
    });
  });

  test("parseCgearThreadLink and resolveCgearThreadLink reject hallucinated or archived thread IDs", () => {
    expect(parseCgearThreadLink("cgear://thread/th_real_1")).toBe("th_real_1");
    expect(parseCgearThreadLink("cgear://thread/th_real_1?foo=bar")).toBe("th_real_1");
    expect(parseCgearThreadLink("https://example.com/thread/1")).toBeNull();
    expect(parseCgearThreadLink("cgear://thread/")).toBeNull();
    expect(parseCgearThreadLink("cgear://thread/a/b")).toBeNull();

    const activeThreadNull = { id: "th_real_1", archivedAt: null } as unknown as ThreadShell;
    const activeThreadUndef = { id: "th_real_2" } as ThreadShell;
    const archivedThread = { id: "th_arch_1", archivedAt: "2026-12-26T00:00:00Z" } as ThreadShell;
    expect(
      resolveCgearThreadLink("cgear://thread/th_real_1", [activeThreadNull, archivedThread])?.id,
    ).toBe("th_real_1");
    expect(
      resolveCgearThreadLink("cgear://thread/th_real_2", [activeThreadUndef, archivedThread])?.id,
    ).toBe("th_real_2");
    expect(resolveCgearThreadLink("cgear://thread/th_hallucinated", [activeThreadNull])).toBeNull();
    expect(
      resolveCgearThreadLink("cgear://thread/th_arch_1", [activeThreadNull, archivedThread]),
    ).toBeNull();
  });

  test("filterAttentionByTopic and formatAttentionKindLabel work as expected", () => {
    const a = makeScoped("env_1", "th_w1", "secret_request", "s1", "topic_1");
    const b = makeScoped("env_1", "th_w2", "automation_paused", "p1", "topic_2");
    expect(filterAttentionByTopic([a, b], { environmentId: "env_1", topicId: "topic_1" }).map((x) => x.key)).toEqual([
      a.key,
    ]);
    expect(formatAttentionKindLabel("secret_request")).toBe("Secret");
    expect(formatAttentionKindLabel("summary_interrupted")).toBe("Summary interrupted");
  });
});
