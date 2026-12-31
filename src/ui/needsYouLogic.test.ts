import { describe, expect, test } from "nsh/test";

import type { PendingAttentionItem, ThreadShell } from "../contracts";
import {
  anchorAttention,
  attentionItemKey,
  attentionNotice,
  computeFourDimTopicStatus,
  linkedAttentionTarget,
  filterAttentionByTopic,
  followAttention,
  holdsBackThreadRequests,
  IDLE_ATTENTION_FOCUS,
  nextAttentionItem,
  formatAcceptanceReworkBadge,
  formatAttentionKindLabel,
  isHighAttentionKind,
  dispatchAcceptanceDecision,
  dispatchResummarize,
  resummarizeAction,
  parseCgearThreadLink,
  reconcileAttentionFocus,
  remoteAttentionBlocker,
  resolveCgearThreadLink,
  stepAttentionFocus,
  type AttentionView,
  type ScopedAttentionItem,
} from "./needsYouLogic";
import {
  commandResolvesAttention,
  withoutResolutions,
  withResolutions,
} from "../runtime/attentionResolution";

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

  test("a peer request opens read-only only through an active link to its host", () => {
    const item = makeScoped("A", "worker", "command", "req", "topic");
    const link = (id: string, peer: string, revokedAt?: string) => ({
      id, peerEnvironmentId: peer, peerName: peer, peerBaseUrl: "http://b:1", maxRuntimeMode: "full-access" as const,
      accessTokenHint: "x", createdAt: "2026-12-26T10:00:00Z", ...(revokedAt ? { revokedAt } : {}),
    });
    expect(linkedAttentionTarget(item, [link("l1", "B")])).toBe(null);
    item.item.targetEnvironmentId = "B";
    expect(linkedAttentionTarget(item, [link("l0", "C"), link("l1", "B", "2026-12-27T00:00:00Z")])).toBe(null);
    expect(linkedAttentionTarget(item, [link("l1", "B", "2026-12-27T00:00:00Z"), link("l2", "B")])).toEqual({
      viaEnvironmentId: "A",
      link: link("l2", "B"),
      remoteThreadId: "worker",
    });
  });

  test("reconcileAttentionFocus follows identity and never substitutes another request", () => {
    const a = makeScoped("env_1", "th_w1", "command", "req_1", "topic_1");
    const b = makeScoped("env_1", "th_w2", "secret_request", "sec_2", "topic_1");

    expect(reconcileAttentionFocus([a, b], b.key).focusedIndex).toBe(1);
    expect(reconcileAttentionFocus([b], b.key).focusedIndex).toBe(0);
    expect(reconcileAttentionFocus([a], b.key).focused).toBeNull();
    expect(reconcileAttentionFocus([a], null).focused).toBeNull();
  });

  const own = makeScoped("env_1", "th_w1", "command", "req_1", "topic_1");
  const other = makeScoped("env_1", "th_w2", "command", "req_2", "topic_1");
  const successor = makeScoped("env_1", "th_w1", "command", "req_3", "topic_1");

  function view(items: ScopedAttentionItem[], patch: Partial<AttentionView> = {}): AttentionView {
    return {
      environmentId: "env_1",
      topicId: "topic_1",
      threadId: "th_w1",
      isViewingWorker: true,
      live: true,
      items,
      threadRequestIds: [],
      resolvedHere: new Set(),
      ...patch,
    };
  }
  const lead = { threadId: "th_lead", isViewingWorker: false };

  test("a remote resolution with others remaining holds position and offers the next request", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([other, own]));
    expect(start.anchor?.key).toBe(own.key);
    expect(attentionNotice(start, view([other, own], { threadRequestIds: ["req_1"] }))).toBeNull();

    const after = view([other]);
    const next = followAttention(start, after);
    expect(next).toBe(start);
    expect(holdsBackThreadRequests(next, after)).toBe(true);
    expect(attentionNotice(next, after)).toBe("next_request");
    expect(nextAttentionItem(after.items, next.anchor)?.key).toBe(other.key);
  });

  test("resolving the last request reports all handled for a Worker until dismissed or superseded", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own]));
    const drained = followAttention(start, view([]));
    expect(drained.anchor).toBe(start.anchor);
    // The thread may still list the resolved request for a moment.
    expect(attentionNotice(drained, view([], { threadRequestIds: ["req_1"] }))).toBe("all_handled");
    expect(attentionNotice({ ...drained, anchor: null }, view([]))).toBeNull();
    // Rapid follow-up attention withdraws the claim.
    const again = followAttention(drained, view([other]));
    expect(attentionNotice(again, view([other]))).toBe("next_request");
    expect(attentionNotice(followAttention(again, view([])), view([]))).toBe("all_handled");
  });

  test("a same-thread successor stays held back until the user opens it", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own]));
    // Thread detail can report the successor before the attention list does.
    const early = view([], { threadRequestIds: ["req_3"] });
    const waiting = followAttention(start, early);
    expect(waiting).toBe(start);
    expect(holdsBackThreadRequests(waiting, early)).toBe(true);
    expect(attentionNotice(waiting, early)).toBe("next_request");

    const after = view([successor], { threadRequestIds: ["req_3"] });
    const next = followAttention(waiting, after);
    expect(next).toBe(start);
    expect(holdsBackThreadRequests(next, after)).toBe(true);
    expect(attentionNotice(next, after)).toBe("next_request");

    const opened = followAttention(anchorAttention(successor), after);
    expect(holdsBackThreadRequests(opened, after)).toBe(false);
    expect(attentionNotice(opened, after)).toBeNull();
  });

  test("changing thread, Topic or environment clears the notice", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own]));
    for (const patch of [lead, { threadId: "th_w9" }, { topicId: "topic_2" }, { environmentId: "env_2" }]) {
      const moved = view([], patch);
      const next = followAttention(start, moved);
      expect(attentionNotice(next, moved)).toBeNull();
      expect(attentionNotice(followAttention(next, view([])), view([]))).toBeNull();
    }
    expect(followAttention(start, null)).toBe(IDLE_ATTENTION_FOCUS);
  });

  test("explicit navigation survives adoption even if the request is already gone", () => {
    const opened = followAttention(anchorAttention(own), view([]));
    expect(attentionNotice(opened, view([]))).toBe("all_handled");
  });

  test("a stale or disconnected environment never claims requests were handled", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own]));
    const offline = view([], { live: false });
    const held = followAttention(start, offline);
    expect(held).toBe(start);
    expect(attentionNotice(held, offline)).toBeNull();
    expect(holdsBackThreadRequests(held, offline)).toBe(true);
    expect(attentionNotice(held, view([own]))).toBeNull();
  });

  test("a request resolved by this client advances to the thread's next one", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own]));
    const resolvedHere = new Set([own.key]);
    const after = view([other, successor], { resolvedHere });
    const next = followAttention(start, after);
    expect(next.anchor?.key).toBe(successor.key);
    expect(attentionNotice(next, after)).toBeNull();

    // The thread reports the successor before the list does: its card shows, with no notice.
    const early = view([other], { resolvedHere, threadRequestIds: ["req_3"] });
    const waiting = followAttention(start, early);
    expect(holdsBackThreadRequests(waiting, early)).toBe(false);
    expect(attentionNotice(waiting, early)).toBeNull();
  });

  test("a local resolution with only other threads waiting stays put, except the Lead switcher moves on", () => {
    const resolvedHere = new Set([own.key]);
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own, other]));
    const after = view([other], { resolvedHere });
    const next = followAttention(start, after);
    expect(next).toBe(start);
    expect(attentionNotice(next, after)).toBe("next_request");

    const third = makeScoped("env_1", "th_w3", "command", "req_4", "topic_1");
    const preview = followAttention(IDLE_ATTENTION_FOCUS, view([other, third], lead));
    const moved = view([third], { ...lead, resolvedHere: new Set([other.key]) });
    expect(followAttention(preview, moved).anchor?.key).toBe(third.key);
  });

  test("a request arriving after the list was seen empty is shown, whoever resolved the old one", () => {
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([own]));
    const drained = followAttention(start, view([]));
    const after = view([successor]);
    const next = followAttention(drained, after);
    expect(next.anchor?.key).toBe(successor.key);
    expect(holdsBackThreadRequests(next, after)).toBe(false);
    expect(attentionNotice(next, after)).toBeNull();

    // An offline empty list proves nothing.
    const offline = followAttention(start, view([], { live: false }));
    expect(followAttention(offline, after)).toBe(start);
  });

  test("only accepted, matching commands resolve an attention identity", () => {
    const item = own.item;
    const respond = {
      type: "runtimeRequestRespond",
      commandId: "c",
      threadId: "th_w1",
      requestId: "req_1",
      answeredBy: "user",
    } as const;
    expect(commandResolvesAttention(respond, item)).toBe(true);
    expect(commandResolvesAttention({ ...respond, threadId: "th_w2" }, item)).toBe(false);
    expect(commandResolvesAttention(respond, { ...item, requestKind: "secret_request" })).toBe(false);

    let resolved: ReadonlySet<string> = new Set();
    for (let index = 0; index < 70; index += 1) resolved = withResolutions(resolved, [`k${index}`]);
    expect([resolved.size, resolved.has("k5"), resolved.has("k69")]).toEqual([64, false, true]);
    expect(withoutResolutions(resolved, (key) => key === "k69").has("k69")).toBe(false);
  });

  test("views without their own anchored request get no all-handled notice", () => {
    for (const patch of [{}, lead]) {
      const start = followAttention(IDLE_ATTENTION_FOCUS, view([other], patch));
      expect(start.anchor?.key).toBe(other.key);
      const drained = view([], patch);
      const next = followAttention(start, drained);
      expect(next.anchor).toBeNull();
      expect(attentionNotice(next, drained)).toBeNull();
    }
  });

  test("a resolved preview is not replaced, but the viewed Worker's own request takes over", () => {
    const third = makeScoped("env_1", "th_w3", "command", "req_4", "topic_1");
    const start = followAttention(IDLE_ATTENTION_FOCUS, view([other, third], lead));
    const after = view([third], lead);
    const next = followAttention(start, after);
    expect(next).toBe(start);
    expect(reconcileAttentionFocus(after.items, next.anchor!.key).focused).toBeNull();
    expect(holdsBackThreadRequests(next, after)).toBe(false);
    expect(attentionNotice(next, after)).toBe("next_request");

    const preview = followAttention(IDLE_ATTENTION_FOCUS, view([other]));
    expect(followAttention(preview, view([other, own])).anchor?.key).toBe(own.key);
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
    expect(formatAttentionKindLabel("topic_ask_approval")).toBe("Cross-Topic ask");
  });

  test("re-summarize is offered per result, disabled while pending, and reports refusals", async () => {
    const entry = makeScoped("env_1", "th_lead", "summary_interrupted", "task_1", "topic_1");
    expect(resummarizeAction(entry)).toBeNull();
    entry.item.interruptedSummary = { childRunId: "run_child" };
    expect(resummarizeAction(entry)).toEqual({ label: "Re-summarize", disabled: false });
    expect(resummarizeAction({ ...entry, stale: true })).toBeNull();

    const sent: unknown[] = [];
    expect(resummarizeAction(entry, true)).toEqual({ label: "Re-summarize", disabled: true });

    const refreshed: string[] = [];
    const refresh = async (environmentId: string) => {
      refreshed.push(environmentId);
    };
    const refused = await dispatchResummarize(async (environmentId, command) => {
      sent.push([environmentId, command.threadId, command.results]);
      return {
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        commandType: command.type,
        acceptedAt: "2026-12-27T00:00:00Z",
        resultSequence: 1,
        status: "rejected",
        error: "stale result",
      };
    }, entry, refresh);
    expect(refused).toBe("stale result");
    expect(refreshed).toEqual(["env_1"]);
    expect(sent).toEqual([["env_1", "th_lead", [{ taskId: "task_1", childRunId: "run_child" }]]]);

    // A transport failure refreshes too, and a failing refresh keeps the original reason.
    const failed = await dispatchResummarize(
      async () => {
        throw new Error("offline");
      },
      entry,
      async () => {
        throw new Error("also offline");
      },
    );
    expect(failed).toBe("offline");

    const accepted = await dispatchResummarize(
      async (_environmentId, command) => ({
        commandId: command.commandId,
        aggregateKind: "thread",
        aggregateId: command.threadId,
        commandType: command.type,
        acceptedAt: "2026-12-27T00:00:00Z",
        resultSequence: 2,
        status: "accepted",
      }),
      entry,
      refresh,
    );
    expect(accepted).toBe(null);
    expect(refreshed).toEqual(["env_1"]);

    entry.item.interruptedSummary = { childRunId: "run_child", recoveryRunId: "run_recovery" };
    expect(resummarizeAction(entry)).toEqual({ label: "Re-summarizing…", disabled: true });
  });

  test("acceptance_decision labels, high-attention tier, exact resolution matching, and dispatch", async () => {
    expect(formatAttentionKindLabel("acceptance_decision")).toBe("Acceptance");
    expect(isHighAttentionKind("acceptance_decision")).toBe(true);

    const entry = makeScoped(
      "env_1",
      "th_worker",
      "acceptance_decision",
      "acceptance:task_1:run_1:rev_a",
      "topic_1",
    );
    entry.item.acceptanceDecision = {
      taskId: "task_1",
      childRunId: "run_1",
      revision: "rev_a",
      canAccept: true,
      missingCount: 0,
    };

    // Runtime request dismissal/response must never resolve an acceptance decision.
    expect(
      commandResolvesAttention(
        {
          type: "threadUserInputDismiss",
          commandId: "c1",
          threadId: "th_worker",
          requestId: entry.item.requestId,
        },
        entry.item,
      ),
    ).toBe(false);

    // Only the matching task, run, and revision resolves the item.
    expect(
      commandResolvesAttention(
        {
          type: "delegatedTaskRecordAcceptance",
          commandId: "c2",
          taskId: "task_1",
          childRunId: "run_1",
          revision: "rev_stale",
          state: "accepted",
          actor: "user",
        },
        entry.item,
      ),
    ).toBe(false);
    expect(
      commandResolvesAttention(
        {
          type: "delegatedTaskRecordAcceptance",
          commandId: "c3",
          taskId: "task_1",
          childRunId: "run_1",
          revision: "rev_a",
          state: "accepted",
          actor: "user",
        },
        entry.item,
      ),
    ).toBe(true);

    const sent: unknown[] = [];
    const refreshed: string[] = [];
    const refused = await dispatchAcceptanceDecision(
      async (environmentId, command) => {
        sent.push([environmentId, command.taskId, command.childRunId, command.revision, command.state, command.actor]);
        return {
          commandId: command.commandId,
          aggregateKind: "thread",
          aggregateId: "th_lead",
          commandType: command.type,
          acceptedAt: "2026-12-31T00:00:00Z",
          resultSequence: 1,
          status: "rejected",
          error: "Stale decision",
        };
      },
      entry,
      "accepted",
      async (environmentId) => {
        refreshed.push(environmentId);
      },
    );
    expect(refused).toBe("Stale decision");
    expect(refreshed).toEqual(["env_1"]);
    expect(sent).toEqual([["env_1", "task_1", "run_1", "rev_a", "accepted", "user"]]);
  });

  test("formats rework badges for halted and multi-attempt acceptance items", () => {
    const baseItem = {
      threadId: "th_w",
      requestKind: "acceptance_decision" as const,
      requestId: "acceptance:t1:r1",
      title: "Rework limit reached: Report",
      createdAt: "2026-12-31T00:00:00Z",
    };
    expect(
      formatAcceptanceReworkBadge({
        ...baseItem,
        acceptanceDecision: {
          taskId: "t1",
          childRunId: "r1",
          canAccept: false,
          attempt: 1,
          reworkAttemptsUsed: 0,
          maxReworkAttempts: 3,
        },
      }),
    ).toBe(null);
    expect(
      formatAcceptanceReworkBadge({
        ...baseItem,
        acceptanceDecision: {
          taskId: "t1",
          childRunId: "r1",
          canAccept: false,
          attempt: 2,
          reworkAttemptsUsed: 1,
          maxReworkAttempts: 3,
        },
      }),
    ).toBe("Attempt 2 · 1/3");
    expect(
      formatAcceptanceReworkBadge({
        ...baseItem,
        acceptanceDecision: {
          taskId: "t1",
          childRunId: "r1",
          canAccept: false,
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 2,
          stopReason: "budget_exhausted",
        },
      }),
    ).toBe("Rework limit 2/2");
    expect(
      formatAcceptanceReworkBadge({
        ...baseItem,
        acceptanceDecision: {
          taskId: "t1",
          childRunId: "r1",
          canAccept: false,
          attempt: 3,
          reworkAttemptsUsed: 2,
          maxReworkAttempts: 5,
          noProgressStreak: 2,
          stopReason: "no_progress",
        },
      }),
    ).toBe("No progress");
  });
});
