import { expect, test } from "nsh/test";
import type { TurnItemId } from "../contracts";
import { EnvironmentStore, onThreadRemoved } from "../runtime/environmentStore";
import {
  planRestore,
  RESTORED_ANCHOR_GUARD_MS,
  resolveRestore,
  TimelineReadingSession,
  TimelineReadingStore,
  type ReadingScope,
} from "./timelineReadingState";

const id = (value: string): TurnItemId => value as TurnItemId;

const at = (itemId: string, offset = 0) => ({ itemId: id(itemId), offset });

const scope = (threadId: string, environmentId = "env-1", embedded = false): ReadingScope => ({
  environmentId,
  threadId,
  embedded,
});

const a = scope("a");
const b = scope("b");

/** Opens a thread and completes its restore, as the component does. */
function open(session: TimelineReadingSession, target: ReadingScope) {
  const begun = session.begin(target, false);
  const plan = session.pendingRestore()!;
  session.finishRestore(plan.kind === "anchor" ? plan.itemId : null, 0);
  return begun;
}

function readMidHistory(session: TimelineReadingSession, target: ReadingScope, itemId: string) {
  session.record(target, { atBottom: false, hasItems: true, anchor: at(itemId) });
}

test("captures the anchor and restores it after switching away and back", () => {
  const session = new TimelineReadingSession(new TimelineReadingStore());
  expect(open(session, a).plan).toEqual({ kind: "bottom" });
  readMidHistory(session, a, "a-3");
  open(session, b);
  expect(open(session, a).plan).toEqual({ kind: "anchor", ...at("a-3") });
});

test("restores the offset inside the anchor row", () => {
  const session = new TimelineReadingSession(new TimelineReadingStore());
  open(session, a);
  session.record(a, { atBottom: false, hasItems: true, anchor: at("a-3", 140) });
  open(session, b);
  const { plan } = open(session, a);
  expect(plan).toEqual({ kind: "anchor", ...at("a-3", 140) });
  const loaded = { detailReady: true, itemCount: 9, rowIndexOf: () => 2 };
  expect(resolveRestore({ kind: "anchor", ...at("a-3", 140) }, loaded)).toEqual({
    kind: "anchor",
    index: 2,
    ...at("a-3", 140),
  });
});

test("returns to the bottom when the reader left at the bottom", () => {
  const session = new TimelineReadingSession(new TimelineReadingStore());
  open(session, a);
  readMidHistory(session, a, "a-3");
  session.record(a, { atBottom: true, hasItems: true });
  open(session, b);
  expect(open(session, a).plan).toEqual({ kind: "bottom" });
});

test("restores expanded work groups and delegation notifications per thread", () => {
  const session = new TimelineReadingSession(new TimelineReadingStore());
  open(session, a);
  session.saveExpansion({ [id("tool-1")]: true }, { [id("dg-1")]: true });
  expect(open(session, b).saved.expandedWorkItems).toEqual({});
  const restored = open(session, a).saved;
  expect(restored.expandedWorkItems).toEqual({ [id("tool-1")]: true });
  expect(restored.expandedDelegations).toEqual({ [id("dg-1")]: true });
});

test("late events after a switch overwrite neither thread", () => {
  const store = new TimelineReadingStore();
  const session = new TimelineReadingSession(store);
  open(session, a);
  readMidHistory(session, a, "a-3");

  // The active thread already changed, the component has not rebound yet.
  expect(session.isTracking(b)).toBe(false);
  session.record(b, { atBottom: true, hasItems: true });
  expect(store.get(a)!.anchor).toEqual(at("a-3"));
  expect(store.get(b)).toBeNull();

  // Rebound, restore still pending: clamped scroll events are not the reader's.
  store.update(b, { atBottom: false, anchor: at("b-7") });
  session.begin(b, false);
  session.record(b, { atBottom: true, hasItems: true });
  session.record(a, { atBottom: true, hasItems: true });
  expect(store.get(b)!.atBottom).toBe(false);
  expect(store.get(b)!.anchor).toEqual(at("b-7"));
  expect(store.get(a)!.atBottom).toBe(false);
});

test("does not record before the thread has items or after unmount", () => {
  const store = new TimelineReadingStore();
  const session = new TimelineReadingSession(store);
  open(session, a);
  session.record(a, { atBottom: false, hasItems: false });
  expect(store.get(a)).toBeNull();
  session.end();
  session.record(a, { atBottom: false, hasItems: true });
  expect(store.get(a)).toBeNull();
});

test("keeps embedded and main views of one thread apart", () => {
  const store = new TimelineReadingStore();
  const main = new TimelineReadingSession(store);
  const embedded = new TimelineReadingSession(store);
  const side = scope("a", "env-1", true);
  open(main, a);
  open(embedded, side);
  readMidHistory(main, a, "a-3");
  readMidHistory(embedded, side, "a-9");
  expect(store.get(a)!.anchor).toEqual(at("a-3"));
  expect(store.get(side)!.anchor).toEqual(at("a-9"));
});

test("evicts the least recently used thread beyond the limit", () => {
  const store = new TimelineReadingStore(2);
  store.update(a, { atBottom: false });
  store.update(b, { atBottom: false });
  store.get(a);
  store.update(scope("c"), { atBottom: false });
  expect(store.size).toBe(2);
  expect(store.get(b)).toBeNull();
  expect(store.get(a)).not.toBeNull();
});

test("clears removed threads and forgotten environments only", () => {
  const store = new TimelineReadingStore();
  const sideA = scope("a", "env-1", true);
  const otherA = scope("a", "env-2");
  for (const entry of [a, sideA, b, otherA]) store.update(entry, { atBottom: false });
  store.forgetThread("env-1", "a");
  expect(store.get(a)).toBeNull();
  expect(store.get(sideA)).toBeNull();
  expect(store.get(b)).not.toBeNull();
  expect(store.get(otherA)).not.toBeNull();
  store.forgetEnvironment("env-1");
  expect(store.get(b)).toBeNull();
  expect(store.get(otherA)).not.toBeNull();
});

test("explicit targets take precedence over the saved position", () => {
  const store = new TimelineReadingStore();
  store.update(a, { atBottom: false, anchor: at("a-3") });
  expect(planRestore(store.get(a), true)).toEqual({ kind: "target" });
  const session = new TimelineReadingSession(store);
  expect(session.begin(a, true).plan).toEqual({ kind: "target" });
  expect(session.pendingRestore()).toBeNull();
  // A target that arrives just after the switch cancels the restore.
  session.begin(a, false);
  session.cancelRestore();
  expect(session.pendingRestore()).toBeNull();
});

test("waits for detail, then falls back to the bottom once for a missing anchor", () => {
  const plan = { kind: "anchor", ...at("gone") } as const;
  const rowIndexOf = (itemId: TurnItemId) => (itemId === id("here") ? 4 : -1);
  expect(resolveRestore(plan, { detailReady: false, itemCount: 0, rowIndexOf })).toEqual({
    kind: "wait",
  });
  expect(resolveRestore(plan, { detailReady: true, itemCount: 0, rowIndexOf })).toEqual({
    kind: "wait",
  });
  expect(resolveRestore(plan, { detailReady: true, itemCount: 9, rowIndexOf })).toEqual({
    kind: "bottom",
  });
  expect(
    resolveRestore(
      { kind: "anchor", ...at("here") },
      { detailReady: true, itemCount: 9, rowIndexOf },
    ),
  ).toEqual({ kind: "anchor", index: 4, ...at("here") });
});

test("reports a restored anchor dropped by a fresh snapshot only once", () => {
  const store = new TimelineReadingStore();
  store.update(a, { atBottom: false, anchor: at("a-3") });
  const session = new TimelineReadingSession(store);
  open(session, a);
  expect(session.takeDroppedAnchor(a, () => true, 10)).toBe(false);
  expect(session.takeDroppedAnchor(b, () => false, 10)).toBe(false);
  expect(session.takeDroppedAnchor(a, () => false, 10)).toBe(true);
  expect(session.takeDroppedAnchor(a, () => false, 10)).toBe(false);

  open(session, a);
  expect(session.takeDroppedAnchor(a, () => false, RESTORED_ANCHOR_GUARD_MS + 1)).toBe(false);
});

test("reports threads the server shell removes", () => {
  const removed: string[] = [];
  const stop = onThreadRemoved((environmentId, threadId) => {
    removed.push(`${environmentId}:${threadId}`);
  });
  new EnvironmentStore("env-1").applyShellMessage({ type: "threadRemoved", seq: 1, threadId: "a" });
  stop();
  expect(removed).toEqual(["env-1:a"]);
});
