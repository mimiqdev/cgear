import { describe, expect, test } from "nsh/test";

import { canSteerQueuedRun, isResultRecoveryInput, resolveQueuedPromotion } from "./composerQueue";

const head = { rawText: "Re-summarize request", attachments: [], resultRecovery: true };

describe("queued re-summarize requests", () => {
  test("are recognised from their server-written input", () => {
    expect(isResultRecoveryInput({ notification: { kind: "result_recovery" } })).toBe(true);
    expect(isResultRecoveryInput({ notification: { kind: "delegated_task" } })).toBe(false);
    expect(isResultRecoveryInput({})).toBe(false);
    expect(isResultRecoveryInput(undefined)).toBe(false);
  });

  test("cannot be steered by button or shortcut, only started", () => {
    const active = { activeRunningRunId: "run_active", supportsActiveSteering: true };
    expect(canSteerQueuedRun({ ...active, rawText: head.rawText, resultRecovery: true })).toBe(false);
    expect(resolveQueuedPromotion({ ...active, head })).toBe(null);
    expect(resolveQueuedPromotion({ ...active, activeRunningRunId: null, head })).toBe("start");
    expect(resolveQueuedPromotion({ ...active, head: { ...head, resultRecovery: false } })).toBe("steer");
    expect(resolveQueuedPromotion({ ...active, head: null })).toBe(null);
  });
});
