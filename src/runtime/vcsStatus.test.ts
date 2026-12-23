import { expect, test } from "nsh/test";
import { VcsBranchStreams, PullRequestStreams, VcsStatusStreams } from "./vcsStatus";

function transport() {
  const calls: string[] = [];
  return {
    calls,
    async subscribeVcsStatus(thread: string, id: string) { calls.push(`+${thread}/${id}`); },
    async unsubscribeVcsStatus(thread: string, id: string) { calls.push(`-${thread}/${id}`); },
  };
}

function frame(subscriptionId: string, threadId = "t") {
  return {
    type: "vcsStatus" as const, threadId, subscriptionId,
    snapshot: {
      status: { rootPath: "/repo", branch: "main", hasPrimaryRemote: false, isDefaultRef: true, hasUpstream: false, aheadOfDefaultCount: 0, ahead: 0, behind: 0, entries: [] },
      branches: { current: "main", isRepo: true, refsRevision: 1, hasPrimaryRemote: false, branches: [] },
      checkpoints: [],
    },
  };
}

test("VCS viewers share a subscription, replay the latest value and release once", () => {
  const stream = new VcsStatusStreams();
  const socket = transport();
  const events: string[] = [];
  const first = stream.watch("t", value => events.push(value?.status.branch ?? "fallback"));
  stream.connect(socket);
  stream.connect(socket);
  stream.apply(frame("1", "other"));
  stream.apply(frame("1"));
  const second = stream.watch("t", value => events.push(value?.branches.current ?? "offline"));
  first();
  first();
  expect(socket.calls).toEqual(["+t/1"]);
  stream.apply({ ...frame("1"), snapshot: null });
  second();
  second();
  stream.apply(frame("1"));
  expect(events).toEqual(["main", "main", "offline"]);
  expect(socket.calls).toEqual(["+t/1", "-t/1"]);
});

test("VCS reconnect drops old frames, late disconnects and forgotten targets", () => {
  const stream = new VcsStatusStreams();
  const old = transport();
  const current = transport();
  const events: string[] = [];
  stream.connect(old);
  const release = stream.watch("t", value => events.push(value?.status.branch ?? "fallback"));
  stream.connect(current);
  stream.disconnect(old);
  stream.apply(frame("1"));
  stream.apply(frame("2"));
  stream.reset();
  stream.connect(old);
  stream.apply(frame("2"));
  release();
  expect(events).toEqual(["fallback", "main", "fallback"]);
  expect(old.calls).toEqual(["+t/1"]);
  expect(current.calls).toEqual(["+t/2"]);
});

test("PR reconnect rejects late frames and releases only the current subscription", () => {
  const streams = new PullRequestStreams();
  const calls: string[] = [];
  const transport = () => ({
    async subscribePullRequest(thread: string, id: string) { calls.push("+" + thread + id); },
    async unsubscribePullRequest(thread: string, id: string) { calls.push("-" + thread + id); },
  });
  const snapshot = { branch: "main", fetchedAt: "2026-12-24T00:00:00Z" };
  const update = { type: "pullRequestStatus" as const, threadId: "t", subscriptionId: "1", snapshot };
  const events: string[] = [];
  streams.connect(transport());
  const release = streams.watch("t", value => events.push(value?.branch ?? "offline"));
  streams.apply(update);
  streams.connect(transport());
  streams.apply(update);
  streams.apply({ ...update, subscriptionId: "2", snapshot: { ...snapshot, branch: "next" } });
  release();
  release();
  expect(events).toEqual(["main", "offline", "next"]);
  expect(calls).toEqual(["+t1", "+t2", "-t2"]);
});

test("branch-only viewers ignore stale ids across reconnect and release the last listener", () => {
  const stream = new VcsBranchStreams();
  const socket = transport();
  const wire = { subscribeVcsBranch: socket.subscribeVcsStatus, unsubscribeVcsBranch: socket.unsubscribeVcsStatus };
  const seen: string[] = [];
  stream.connect(wire);
  const release = stream.watch("t", value => seen.push(value ? value.current ?? "detached" : "offline"));
  const send = (subscriptionId: string, current: string | null) =>
    stream.apply({ type: "vcsBranch", threadId: "t", subscriptionId, snapshot: { isRepo: true, current } });
  send("1", "main");
  stream.disconnect(wire);
  stream.connect(wire);
  send("1", "stale");
  send("2", null);
  release();
  send("2", "late");
  expect(seen).toEqual(["main", "offline", "detached"]);
  expect(socket.calls).toEqual(["+t/1", "+t/2", "-t/2"]);
});

test("passive refs observers deduplicate accepted revisions and never request remote polling", () => {
  const stream = new VcsStatusStreams();
  const socket = transport();
  stream.connect(socket);
  const seen: number[] = [];
  const release = stream.observeRefs("t", revision => seen.push(revision));
  expect(socket.calls).toEqual([]);
  const stop = stream.watch("t", () => {});
  const emit = (revision: number, id = "1") => {
    const value = frame(id);
    stream.apply({ ...value, snapshot: { ...value.snapshot,
      branches: { ...value.snapshot.branches, refsRevision: revision } } });
  };
  emit(8, "expired");
  emit(8);
  emit(8);
  stream.apply({ ...frame("1"), snapshot: null });
  emit(8);
  emit(3);
  expect(seen).toEqual([8, 3]);
  stop();
  expect(socket.calls).toEqual(["+t/1", "-t/1"]);
  emit(9);
  release();
  stream.watch("t", () => {});
  emit(1, "2");
  expect(seen).toEqual([8, 3]);
});
