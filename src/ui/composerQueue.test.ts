import { Storage } from "nsh";
import { expect, test } from "nsh/test";

import type { ChatAttachment } from "../contracts";
import {
  PROMPT_MAX_INPUT_CHARS,
  PROMPT_WARN_INPUT_CHARS,
  QUEUE_PROMOTE_SHORTCUT_LABEL,
  QUEUE_VISIBLE_ROWS,
  appendRecoveredEditToDraft,
  buildQueuedImagePreviewItems,
  computeVisibleQueuedRows,
  getPromptLengthValidation,
  getQueuedContextState,
  getUserQueuedEntries,
  hydrateQueuedEditDrafts,
  isAutomaticQueuedRun,
  parseQueuedEditDrafts,
  persistQueuedEditDrafts,
  queuedEditChanged,
  queuedEditsStorageKey,
  reorderQueuedRunIdsForMove,
  resolveComposerSendHint,
  resolveQueuedEditDeparture,
} from "./composerQueue";

test("queuedEditChanged and departure recovery protect non-empty composer drafts", () => {
  expect(queuedEditChanged("hello", "  hello  ")).toBe(false);
  expect(queuedEditChanged("hello", "hello world")).toBe(true);

  expect(
    resolveQueuedEditDeparture({
      originalText: "original",
      editedText: "  original ",
      composerDraft: "",
    }),
  ).toBe("clean");
  expect(
    resolveQueuedEditDeparture({
      originalText: "original",
      editedText: "revised note",
      composerDraft: "   ",
    }),
  ).toBe("moved-to-composer");
  expect(
    resolveQueuedEditDeparture({
      originalText: "original",
      editedText: "revised note",
      composerDraft: "existing draft",
    }),
  ).toBe("draft-conflict");

  expect(appendRecoveredEditToDraft("", "  revised  ")).toBe("revised");
  expect(appendRecoveredEditToDraft("existing  ", "revised")).toBe("existing\n\nrevised");
});

test("computeVisibleQueuedRows collapses above threshold and pins active edited row", () => {
  const rows = [
    { run: { id: "r1" } },
    { run: { id: "r2" } },
    { run: { id: "r3" } },
    { run: { id: "r4" } },
  ];
  expect(QUEUE_VISIBLE_ROWS).toBe(3);

  const short = computeVisibleQueuedRows(rows.slice(0, 3), { showAll: false });
  expect(short.collapsible).toBe(false);
  expect(short.visible.map((r) => r.run.id)).toEqual(["r1", "r2", "r3"]);
  expect(short.hiddenCount).toBe(0);

  const collapsed = computeVisibleQueuedRows(rows, { showAll: false });
  expect(collapsed.collapsible).toBe(true);
  expect(collapsed.visible.map((r) => r.run.id)).toEqual(["r1", "r2"]);
  expect(collapsed.hiddenCount).toBe(2);
  expect(collapsed.effectiveShowAll).toBe(false);

  const pinned = computeVisibleQueuedRows(rows, { showAll: false, pinnedRunId: "r4" });
  expect(pinned.effectiveShowAll).toBe(true);
  expect(pinned.visible.length).toBe(4);
  expect(pinned.hiddenCount).toBe(0);
});

test("parseQueuedEditDrafts validates schema and drops clean or malformed entries", () => {
  expect(parseQueuedEditDrafts(null)).toEqual({});
  expect(parseQueuedEditDrafts("{bad-json")).toEqual({});
  expect(parseQueuedEditDrafts("[]")).toEqual({});

  const parsed = parseQueuedEditDrafts(
    JSON.stringify({
      r1: {
        runId: "r1",
        originalText: "old",
        text: "new",
        updatedAt: "2026-12-23T00:00:00Z",
      },
      r2: {
        runId: "r2",
        originalText: "same",
        text: "  same ",
        updatedAt: "2026-12-23T00:00:00Z",
      },
      mismatch: {
        runId: "other",
        originalText: "a",
        text: "b",
      },
      bad: "nope",
    }),
  );

  expect(Object.keys(parsed)).toEqual(["r1"]);
  expect(parsed.r1?.text).toBe("new");
});

test("persistQueuedEditDrafts and hydrateQueuedEditDrafts isolate per registry and context", async () => {
  await Storage.clear();
  const regA = {};
  const regB = {};
  const ctxKey = "env-a\0t-1";

  const persisted = await persistQueuedEditDrafts(regA, ctxKey, {
    "q-1": {
      runId: "q-1",
      originalText: "before",
      text: "after",
      updatedAt: "2026-12-23T12:00:00Z",
    },
    "q-clean": {
      runId: "q-clean",
      originalText: "same",
      text: "same",
      updatedAt: "2026-12-23T12:00:00Z",
    },
  });
  expect(persisted).toEqual({ written: true, durable: true });

  const raw = await Storage.getItem(queuedEditsStorageKey(ctxKey));
  expect(raw).not.toBeNull();
  expect(Object.keys(getQueuedContextState(regA, ctxKey).savedEditDrafts)).toEqual(["q-1"]);

  // Fresh registry hydrates persisted dirty draft without leaking clean entries.
  const hydrated = await hydrateQueuedEditDrafts(regB, ctxKey);
  expect(hydrated.updated).toBe(true);
  expect(hydrated.state.savedEditDrafts["q-1"]?.text).toBe("after");
  expect(hydrated.state.savedEditDrafts["q-clean"]).toBeUndefined();

  // Emptying removes the storage key cleanly.
  await persistQueuedEditDrafts(regB, ctxKey, {});
  expect(await Storage.getItem(queuedEditsStorageKey(ctxKey))).toBeNull();
});

test("automatic queued runs stay out of the user queue and keep fixed reorder slots", () => {
  expect(isAutomaticQueuedRun({ createdBy: "agent", creationSource: "server" })).toBe(true);
  expect(isAutomaticQueuedRun({ createdBy: "agent", creationSource: "mcp" })).toBe(false);
  expect(isAutomaticQueuedRun({ createdBy: "agent", creationSource: "client" })).toBe(false);
  expect(isAutomaticQueuedRun({ createdBy: "user", creationSource: "server" })).toBe(false);
  expect(isAutomaticQueuedRun({ createdBy: "system", creationSource: "server" })).toBe(false);

  const entries = [
    { run: { id: "a1", createdBy: "agent", creationSource: "server" } },
    { run: { id: "u1", createdBy: "user", creationSource: "client" } },
    { run: { id: "a2", createdBy: "agent", creationSource: "server" } },
    { run: { id: "u2", createdBy: "user", creationSource: "client" } },
    { run: { id: "a3", createdBy: "agent", creationSource: "server" } },
  ];
  expect(getUserQueuedEntries(entries).map((entry) => entry.run.id)).toEqual(["u1", "u2"]);

  // Full run-id list is preserved; automatic slots stay at indices 0, 2 and 4.
  expect(reorderQueuedRunIdsForMove(entries, "u1", 1)).toEqual([
    "a1",
    "u2",
    "a2",
    "u1",
    "a3",
  ]);
  expect(reorderQueuedRunIdsForMove(entries, "u2", -1)).toEqual([
    "a1",
    "u2",
    "a2",
    "u1",
    "a3",
  ]);
  expect(reorderQueuedRunIdsForMove(entries, "a1", 1)).toBeNull();
  expect(reorderQueuedRunIdsForMove(entries, "u1", -1)).toBeNull();
  expect(reorderQueuedRunIdsForMove(entries, "u2", 1)).toBeNull();

  const interleaved = [
    { run: { id: "u1", createdBy: "user", creationSource: "client" } },
    { run: { id: "a1", createdBy: "agent", creationSource: "server" } },
    { run: { id: "u2", createdBy: "user", creationSource: "client" } },
    { run: { id: "a2", createdBy: "agent", creationSource: "server" } },
  ];
  expect(reorderQueuedRunIdsForMove(interleaved, "u2", -1)).toEqual([
    "u2",
    "a1",
    "u1",
    "a2",
  ]);
});

test("buildQueuedImagePreviewItems filters to supported raster images and preserves unavailable items", () => {
  const attachments: ChatAttachment[] = [
    { id: "img-1", name: "a.png", mimeType: "image/png", sizeBytes: 10 },
    { id: "doc-1", name: "spec.pdf", mimeType: "application/pdf", sizeBytes: 200 },
    { id: "ws-1", name: "pic.png", mimeType: "image/png", filePath: "assets/pic.png" },
    { id: "img-2", name: "b.webp", mimeType: "image/webp" },
  ];
  const items = buildQueuedImagePreviewItems(attachments, (att) =>
    att.id === "img-1" ? "http://host/att/img-1" : null,
  );
  expect(items).toEqual([
    { id: "img-1", src: "http://host/att/img-1", name: "a.png", mimeType: "image/png", sizeBytes: 10 },
    { id: "img-2", src: null, name: "b.webp", mimeType: "image/webp" },
  ]);
});

test("getPromptLengthValidation and resolveComposerSendHint match runtime send modes", () => {
  expect(getPromptLengthValidation("hello").level).toBe("ok");
  expect(getPromptLengthValidation("a".repeat(PROMPT_WARN_INPUT_CHARS)).level).toBe("warning");
  const over = getPromptLengthValidation("a".repeat(PROMPT_MAX_INPUT_CHARS + 2));
  expect(over.level).toBe("error");
  expect(over.excess).toBe(2);
  expect(over.message).toContain("2 characters over");

  const steerWithAtt = resolveComposerSendHint({
    running: true,
    effectiveRunningMode: "steer",
    supportsActiveSteering: true,
    hasText: true,
    hasAttachments: true,
    pendingImages: 0,
    attachmentBlockReason: null,
    promptLengthError: null,
    queueHeld: false,
    queuedCount: 1,
    canPromoteHead: true,
  });
  expect(steerWithAtt.primaryAction).toBe("steer");
  expect(steerWithAtt.placeholder).toContain("Queue");
  expect(steerWithAtt.blockedReason).toContain("Steering only sends text");
  expect(steerWithAtt.modeHint).toContain("switch to Queue");

  const queueMode = resolveComposerSendHint({
    running: true,
    effectiveRunningMode: "queue",
    supportsActiveSteering: true,
    hasText: true,
    hasAttachments: false,
    pendingImages: 0,
    attachmentBlockReason: null,
    promptLengthError: null,
    queueHeld: false,
    queuedCount: 2,
    canPromoteHead: true,
  });
  expect(queueMode.primaryAction).toBe("queue");
  expect(queueMode.placeholder).toContain("Queue a follow-up");
  expect(queueMode.modeHint).toContain(QUEUE_PROMOTE_SHORTCUT_LABEL);

  const paused = resolveComposerSendHint({
    running: false,
    effectiveRunningMode: "steer",
    supportsActiveSteering: true,
    hasText: false,
    hasAttachments: false,
    pendingImages: 0,
    attachmentBlockReason: null,
    promptLengthError: null,
    queueHeld: true,
    queuedCount: 1,
    canPromoteHead: false,
  });
  expect(paused.primaryAction).toBe("send");
  expect(paused.modeHint).toContain("Queue paused");
});
