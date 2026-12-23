import { Storage } from "nsh";
import { setDraft, getDraft, clearDraftsForEnvironment } from "../runtime/storage";
import { expect, test } from "nsh/test";

import {
  type ComposerStashEntry,
  appendSentHistory,
  canStashComposerAttachments,
  clampSelectionRange,
  clearOrphanedPendingImages,
  composerContextKey,
  composerStorageKey,
  createImeCompositionTracker,
  formatStashRestoreNotice,
  getComposerSnapshot,
  isImeComposingKeyEvent,
  parseComposerList,
  parseComposerStashEntries,
  parseSelectionRange,
  partitionStashAttachments,
  persistComposerStash,
  planStashRestore,
  stashEntrySnippet,
  toStashedAttachment,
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
  const entry: ComposerStashEntry = {
    id: "st-1",
    createdAt: "2026-12-23T00:00:00Z",
    prompt: "only-in-reg1",
    attachments: [],
    droppedImageNames: [],
    unreadableImageNames: [],
  };
  snap1.stashedDrafts = [entry];
  snap1.attachments = [
    { id: "att-1", name: "a.pdf", mimeType: "application/pdf" },
  ];
  snap1.focused = true;

  const snap2 = getComposerSnapshot(reg2, key);
  expect(snap2.stashedDrafts).toEqual([]);
  expect(snap2.attachments).toEqual([]);
  expect(snap2.focused).toBe(false);
});

test("parseComposerStashEntries strictly validates schema and clears orphaned pendingImageCount", () => {
  expect(parseComposerStashEntries(null)).toEqual([]);
  expect(parseComposerStashEntries("")).toEqual([]);
  expect(parseComposerStashEntries("not-json")).toEqual([]);
  expect(parseComposerStashEntries("{}")).toEqual([]);
  // Legacy plain string arrays are rejected (current schema only).
  expect(parseComposerStashEntries(JSON.stringify(["legacy-text"]))).toEqual([]);

  const raw = JSON.stringify([
    // Valid entry with mixed attachments and orphaned pendingImageCount
    {
      id: "st-ok",
      createdAt: "2026-12-23T12:00:00Z",
      prompt: "  keep leading indent",
      environmentId: "env-a",
      attachments: [
        { id: "doc-1", name: "report.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
        { id: "ws-1", name: "App.tsx", mimeType: "text/typescript", kind: "workspace-file", filePath: "src/App.tsx" },
        { id: "img-1", name: "shot.png", mimeType: "image/png", kind: "image", dataBase64: "AAAA" },
        // Invalid attachments dropped silently
        { id: "bad-doc", name: "x.pdf", mimeType: "application/pdf", kind: "document" },
        { id: "bad-ws", name: "x.ts", mimeType: "text/typescript", kind: "workspace-file" },
        { id: "bad-img", name: "x.png", mimeType: "image/png", kind: "image" },
      ],
      droppedImageNames: ["huge.png"],
      unreadableImageNames: [],
      pendingImageCount: 2,
    },
    // Empty entry dropped
    {
      id: "st-empty",
      createdAt: "2026-12-23T12:00:00Z",
      prompt: "   ",
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
    },
    // Malformed entry dropped
    { id: 123, prompt: "bad" },
  ]);

  const parsed = parseComposerStashEntries(raw);
  expect(parsed.length).toBe(1);
  expect(parsed[0]!.id).toBe("st-ok");
  expect(parsed[0]!.prompt).toBe("  keep leading indent");
  expect(parsed[0]!.environmentId).toBe("env-a");
  expect(parsed[0]!.attachments.length).toBe(3);
  expect(parsed[0]!.pendingImageCount).toBe(0);
  expect(parsed[0]!.droppedImageNames).toEqual(["huge.png"]);
  expect(parsed[0]!.unreadableImageNames).toEqual([
    "image 1 (not saved before reload)",
    "image 2 (not saved before reload)",
  ]);

  const unchanged = clearOrphanedPendingImages({
    id: "st-clean",
    createdAt: "2026-12-23T12:00:00Z",
    prompt: "ok",
    attachments: [],
    droppedImageNames: [],
    unreadableImageNames: [],
  });
  expect(unchanged.unreadableImageNames).toEqual([]);
});

test("partitionStashAttachments enforces inline base64 budget while keeping uploaded docs", () => {
  const { kept, droppedImageNames } = partitionStashAttachments(
    [
      { id: "d1", name: "spec.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
      { id: "i1", name: "small.png", mimeType: "image/png", kind: "image", dataBase64: "123456" },
      { id: "i2", name: "big.png", mimeType: "image/png", kind: "image", dataBase64: "1234567890" },
      { id: "i3", name: "tiny.png", mimeType: "image/png", kind: "image", dataBase64: "12" },
    ],
    10,
  );
  expect(kept.map((item) => item.id)).toEqual(["d1", "i1", "i3"]);
  expect(droppedImageNames).toEqual(["big.png"]);
});

test("canStashComposerAttachments blocks preparing, uploading, failed, and unuploaded documents", () => {
  const doc = { id: "d1", name: "notes.pdf", mimeType: "application/pdf" };
  const img = { id: "i1", name: "shot.png", mimeType: "image/png", dataBase64: "AAAA" };
  const ws = { id: "w1", name: "a.ts", mimeType: "text/typescript", filePath: "src/a.ts" };

  expect(canStashComposerAttachments([img], { i1: { status: "ready", source: "inline-image" } }, 1).ok).toBe(false);
  expect(canStashComposerAttachments([doc], { d1: { status: "uploading" } }, 0).ok).toBe(false);
  expect(canStashComposerAttachments([doc], { d1: { status: "failed", reason: "disk full" } }, 0).ok).toBe(false);
  expect(
    canStashComposerAttachments(
      [{ id: "d2", name: "inline.pdf", mimeType: "application/pdf", dataBase64: "JVBERi" }],
      { d2: { status: "ready", source: "inline-image" } },
      0,
    ).ok,
  ).toBe(false);
  expect(
    canStashComposerAttachments(
      [doc, img, ws],
      {
        d1: { status: "ready", source: "uploaded" },
        i1: { status: "ready", source: "inline-image" },
        w1: { status: "ready", source: "workspace" },
      },
      0,
    ).ok,
  ).toBe(true);
});

test("stashEntrySnippet summarizes text and attachment-only entries", () => {
  const base = { id: "s", createdAt: "2026-12-23T00:00:00Z", droppedImageNames: [], unreadableImageNames: [] };
  expect(stashEntrySnippet({ ...base, prompt: "first\n  line", attachments: [] })).toBe("first line");
  expect(stashEntrySnippet({ ...base, prompt: "a".repeat(120), attachments: [] }).endsWith("…")).toBe(true);
  expect(stashEntrySnippet({
    ...base,
    prompt: "",
    attachments: [{ id: "f1", name: "a.pdf", mimeType: "application/pdf", kind: "document", uploaded: true }],
  })).toBe("(1 file)");
  expect(stashEntrySnippet({
    ...base,
    prompt: "",
    attachments: [{ id: "i1", name: "a.png", mimeType: "image/png", kind: "image", uploaded: true }],
  })).toBe("(1 image)");
  expect(stashEntrySnippet({
    ...base,
    prompt: "",
    attachments: [
      { id: "f1", name: "a.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
      { id: "i1", name: "a.png", mimeType: "image/png", kind: "image", uploaded: true },
    ],
  })).toBe("(2 attachments)");
  expect(stashEntrySnippet({ ...base, prompt: "", attachments: [] })).toBe("(empty)");
});

test("planStashRestore merges text, preserves uploading/failed attachments, deduplicates, skips expired, and caps capacity", () => {
  const entry: ComposerStashEntry = {
    id: "st-1",
    createdAt: "2026-12-23T00:00:00Z",
    prompt: "  restored body",
    environmentId: "env-a",
    attachments: [
      { id: "srv-ok", name: "valid.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
      { id: "srv-dup", name: "dup.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
      { id: "srv-exp", name: "gone.pdf", mimeType: "application/pdf", kind: "document", uploaded: true },
      { id: "ws-new", name: "index.ts", mimeType: "text/typescript", kind: "workspace-file", filePath: "src/index.ts" },
      { id: "img-over", name: "extra.png", mimeType: "image/png", kind: "image", dataBase64: "BBBB" },
    ],
    droppedImageNames: ["huge.png"],
    unreadableImageNames: ["bad.png"],
  };
  const plan = planStashRestore({
    entry,
    currentDraft: "existing line   ",
    currentAttachments: [
      { id: "local-fail", name: "retry.pdf", mimeType: "application/pdf" },
      { id: "srv-dup", name: "dup.pdf", mimeType: "application/pdf" },
    ],
    currentStatuses: {
      "local-fail": { status: "failed", reason: "500" },
      "srv-dup": { status: "ready", source: "uploaded" },
    },
    pendingImages: 1,
    expiredAttachmentIds: new Set(["srv-exp"]),
    maxAttachments: 5,
  });

  expect(plan.mergedPrompt).toBe("existing line\n\n  restored body");
  expect(plan.promptChanged).toBe(true);
  // maxAttachments=5, existing=2, pending=1 -> remaining capacity = 2 (srv-ok, ws-new accepted; img-over overflow)
  expect(plan.attachmentsToAdd.map((a) => a.id)).toEqual(["srv-ok", "ws-new"]);
  expect(plan.statusesToAdd["srv-ok"]).toEqual({ status: "ready", source: "uploaded" });
  expect(plan.statusesToAdd["ws-new"]).toEqual({ status: "ready", source: "workspace" });
  expect(plan.duplicateNames).toEqual(["dup.pdf"]);
  expect(plan.expiredNames).toEqual(["gone.pdf"]);
  expect(plan.overflowNames).toEqual(["extra.png"]);
  expect(plan.droppedNames).toEqual(["huge.png"]);
  expect(plan.unreadableNames).toEqual(["bad.png"]);

  const notice = formatStashRestoreNotice(plan, { maxAttachments: 5 });
  expect(notice?.tone).toBe("warning");
  expect(notice?.description?.includes("gone.pdf")).toBe(true);
  expect(notice?.description?.includes("extra.png")).toBe(true);
  expect(notice?.description?.includes("huge.png")).toBe(true);
  expect(notice?.description?.includes("bad.png")).toBe(true);

  const nonDurableOnly = formatStashRestoreNotice(
    { droppedNames: [], unreadableNames: [], overflowNames: [], expiredNames: [] },
    { nonDurable: true },
  );
  expect(nonDurableOnly?.title).toBe("Restored prompt may reappear in the stash");
});

test("toStashedAttachment maps workspace, uploaded, and inline attachments cleanly", () => {
  expect(
    toStashedAttachment(
      { id: "w", name: "a.ts", mimeType: "text/typescript", filePath: "src/a.ts" },
      { status: "ready", source: "workspace" },
    )?.kind,
  ).toBe("workspace-file");
  expect(
    toStashedAttachment(
      { id: "d", name: "a.pdf", mimeType: "application/pdf", sizeBytes: 12 },
      { status: "ready", source: "uploaded" },
    ),
  ).toEqual({
    id: "d",
    name: "a.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    kind: "document",
    uploaded: true,
  });
  expect(
    toStashedAttachment(
      { id: "i", name: "a.png", mimeType: "image/png", dataBase64: "AAA" },
      { status: "ready", source: "inline-image" },
    )?.dataBase64,
  ).toBe("AAA");
  expect(
    toStashedAttachment(
      { id: "d2", name: "a.pdf", mimeType: "application/pdf" },
      { status: "failed", reason: "boom" },
    ),
  ).toBeNull();
});

test("persistComposerStash round-trips structured entries via Storage", async () => {
  const reg = {};
  const key = composerContextKey("env-stash", "t-1");
  const entries: ComposerStashEntry[] = [
    {
      id: "st-p1",
      createdAt: "2026-12-23T12:00:00Z",
      prompt: "hello",
      environmentId: "env-stash",
      attachments: [
        { id: "att-1", name: "notes.md", mimeType: "text/markdown", kind: "document", uploaded: true },
      ],
      droppedImageNames: [],
      unreadableImageNames: [],
    },
  ];
  const saved = await persistComposerStash(reg, key, entries);
  expect(saved).toEqual({ written: true, durable: true });
  const reloaded = parseComposerStashEntries(
    await Storage.getItem(composerStorageKey("stash", key)),
  );
  expect(reloaded).toEqual(entries);
  await persistComposerStash(reg, key, []);
  expect(await Storage.getItem(composerStorageKey("stash", key))).toBeNull();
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
