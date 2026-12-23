import { Storage } from "nsh";
import { setDraft, getDraft, clearDraftsForEnvironment } from "../runtime/storage";
import { expect, test } from "nsh/test";

import {
  appendSentHistory,
  clampSelectionRange,
  composerContextKey,
  composerStorageKey,
  createImeCompositionTracker,
  getComposerSnapshot,
  isImeComposingKeyEvent,
  parseComposerList,
  parseSelectionRange,
} from "./composerDraftState";

test("composerContextKey avoids collisions across delimiters and identical thread IDs", () => {
  const a = composerContextKey("env:1", "t:2");
  const b = composerContextKey("env", "1:t:2");
  const c = composerContextKey("env-alpha", "t-shared");
  const d = composerContextKey("env-beta", "t-shared");
  const e = composerContextKey("env\0a", "b");
  const f = composerContextKey("env", "a\0b");

  expect(a).not.toBe(b);
  expect(c).not.toBe(d);
  expect(e).not.toBe(f);
  expect(composerStorageKey("stash", a)).toBe(`cgear.composer.stash.${a}`);
  expect(composerStorageKey("history", c)).toBe(`cgear.composer.history.${c}`);
  expect(composerStorageKey("selection", d)).toBe(`cgear.composer.selection.${d}`);
});

test("parseComposerList and parseSelectionRange reject malformed payloads safely", () => {
  expect(parseComposerList(null)).toEqual([]);
  expect(parseComposerList("")).toEqual([]);
  expect(parseComposerList("not-json")).toEqual([]);
  expect(parseComposerList("{}")).toEqual([]);
  expect(parseComposerList(JSON.stringify(["ok", "", 42, null, "keep"]))).toEqual([
    "ok",
    "keep",
  ]);

  expect(parseSelectionRange(null)).toBeNull();
  expect(parseSelectionRange("bad")).toBeNull();
  expect(parseSelectionRange("[]")).toBeNull();
  expect(parseSelectionRange(JSON.stringify({ start: -1, end: 3 }))).toBeNull();
  expect(parseSelectionRange(JSON.stringify({ start: 5, end: 2 }))).toEqual({
    start: 5,
    end: 5,
  });
  expect(parseSelectionRange(JSON.stringify({ start: 3 }))).toEqual({
    start: 3,
    end: 3,
  });
  expect(parseSelectionRange(JSON.stringify({ start: 2.9, end: 7.8 }))).toEqual({
    start: 2,
    end: 7,
  });
});

test("clampSelectionRange bounds caret and selection to draft length", () => {
  expect(clampSelectionRange(null, 10)).toEqual({ start: 10, end: 10 });
  expect(clampSelectionRange({ start: 20, end: 25 }, 8)).toEqual({ start: 8, end: 8 });
  expect(clampSelectionRange({ start: -3, end: 4 }, 8)).toEqual({ start: 0, end: 4 });
  expect(clampSelectionRange({ start: 6, end: 2 }, 8)).toEqual({ start: 6, end: 6 });
  expect(clampSelectionRange({ start: 1, end: 5 }, 0)).toEqual({ start: 0, end: 0 });
});

test("isImeComposingKeyEvent guards Enter during IME composition even without isComposing", () => {
  expect(isImeComposingKeyEvent({ key: "Enter" }, false)).toBe(false);
  expect(isImeComposingKeyEvent({ key: "Enter", isComposing: true }, false)).toBe(true);
  expect(isImeComposingKeyEvent({ key: "Enter", keyCode: 229 }, false)).toBe(true);
  expect(isImeComposingKeyEvent({ key: "Process" }, false)).toBe(true);
  // Safari-style: browser clears isComposing and omits 229 while composition is active.
  expect(isImeComposingKeyEvent({ key: "Enter", isComposing: false }, true)).toBe(true);
  expect(isImeComposingKeyEvent({ key: "Escape", isComposing: false }, true)).toBe(true);
});

test("createImeCompositionTracker tracks start, update, end, and reset deterministically", () => {
  const tracker = createImeCompositionTracker();
  expect(tracker.isComposing()).toBe(false);
  expect(tracker.text()).toBe("");

  expect(tracker.update({ composing: true, text: "ni" })).toEqual({ ended: false });
  expect(tracker.isComposing()).toBe(true);
  expect(tracker.text()).toBe("ni");

  expect(tracker.update({ composing: true, text: "nihao" })).toEqual({ ended: false });
  expect(tracker.text()).toBe("nihao");

  expect(tracker.update({ composing: false, text: "" })).toEqual({ ended: true });
  expect(tracker.isComposing()).toBe(false);
  expect(tracker.text()).toBe("");

  // Duplicate end event does not report ended again.
  expect(tracker.update({ composing: false, text: "" })).toEqual({ ended: false });

  tracker.update({ composing: true, text: "zhong" });
  tracker.reset();
  expect(tracker.isComposing()).toBe(false);
  expect(tracker.text()).toBe("");
});

test("appendSentHistory trims blanks and caps entries to maxEntries", () => {
  expect(appendSentHistory(["one"], "   ", 3)).toEqual(["one"]);
  expect(appendSentHistory(["one", "two", "three"], " four ", 3)).toEqual([
    "two",
    "three",
    "four",
  ]);
});

test("getComposerSnapshot isolates state per registry instance", () => {
  const reg1 = {};
  const reg2 = {};
  const key = composerContextKey("env-alpha", "t-shared");
  const snap1 = getComposerSnapshot(reg1, key);
  snap1.stashedDrafts = ["only-in-reg1"];
  snap1.focused = true;

  const snap2 = getComposerSnapshot(reg2, key);
  expect(snap2.stashedDrafts).toEqual([]);
  expect(snap2.focused).toBe(false);
});

test("forget clears only the exact environment's drafts, history, stash and selection", async () => {
  const kinds = ["stash", "history", "selection"] as const;
  const first = composerContextKey("env", "1:t:2");
  const second = composerContextKey("env:1", "t:2");
  await setDraft("env", "1:t:2", "first");
  await setDraft("env:1", "t:2", "second");
  for (const kind of kinds) {
    await Storage.setItem(composerStorageKey(kind, first), "a");
    await Storage.setItem(composerStorageKey(kind, second), "b");
  }
  await clearDraftsForEnvironment("env");
  expect(await getDraft("env", "1:t:2")).toBe("");
  expect(await getDraft("env:1", "t:2")).toBe("second");
  for (const kind of kinds) {
    expect(await Storage.getItem(composerStorageKey(kind, first))).toBeNull();
    expect(await Storage.getItem(composerStorageKey(kind, second))).toBe("b");
  }
  await clearDraftsForEnvironment("env:1");
});
