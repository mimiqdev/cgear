import { expect, test } from "nsh/test";

import { EnvironmentStore, type TerminalBuffer, type TerminalDeltaEntry } from "../runtime/environmentStore";
import { EMPTY_TERMINAL_WRITE_CURSOR, planTerminalWrite } from "./terminalBufferSync";

function makeBuffer(overrides: Partial<TerminalBuffer> = {}): TerminalBuffer {
  const output = overrides.output ?? "";
  const deltas: readonly TerminalDeltaEntry[] = overrides.deltas ?? [];
  return {
    terminalId: "term-1",
    replay: {},
    displayed: output.length,
    sequence: output.length,
    sessionGeneration: "gen-1",
    retainedBytes: output.length,
    chunks: output ? [output] : [],
    deltas,
    deltaBytes: deltas.reduce((sum, entry) => sum + (entry.sequence - entry.fromSequence), 0),
    output,
    exitCode: null,
    exited: false,
    ...overrides,
  };
}

test("planTerminalWrite resets on initial snapshot and writes only incremental deltas", () => {
  const replay = {};
  const first = makeBuffer({ replay, output: "hello " });
  const p1 = planTerminalWrite(EMPTY_TERMINAL_WRITE_CURSOR, first);
  expect(p1.reset).toBe(true);
  expect(p1.data).toBe("hello ");

  // Same snapshot is a no-op.
  const pSame = planTerminalWrite(p1.nextCursor, first);
  expect(pSame.reset).toBe(false);
  expect(pSame.data).toBe("");

  // Normal append emits only the delta.
  const second = makeBuffer({
    replay,
    output: "hello world\r\n",
    deltas: [{ fromSequence: 6, sequence: 13, data: "world\r\n" }],
  });
  const p2 = planTerminalWrite(p1.nextCursor, second);
  expect(p2.reset).toBe(false);
  expect(p2.data).toBe("world\r\n");
});

test("planTerminalWrite resets when switching terminals, changing generation, or replacing replay", () => {
  const replay1 = {};
  const base = makeBuffer({ terminalId: "term-1", sessionGeneration: "gen-1", replay: replay1, output: "abc" });
  const initial = planTerminalWrite(EMPTY_TERMINAL_WRITE_CURSOR, base);

  // Switch to another terminal session.
  const other = makeBuffer({ terminalId: "term-2", sessionGeneration: "gen-1", replay: {}, output: "xyz" });
  const pSwitch = planTerminalWrite(initial.nextCursor, other);
  expect(pSwitch.reset).toBe(true);
  expect(pSwitch.data).toBe("xyz");

  // Same terminal, new sessionGeneration.
  const newGen = makeBuffer({ terminalId: "term-1", sessionGeneration: "gen-2", replay: replay1, output: "abc123" });
  const pGen = planTerminalWrite(initial.nextCursor, newGen);
  expect(pGen.reset).toBe(true);
  expect(pGen.data).toBe("abc123");

  // Same terminal/gen/length, new replay object identity (server replace frame).
  const replaced = makeBuffer({ terminalId: "term-1", sessionGeneration: "gen-1", replay: {}, output: "def" });
  const pReplace = planTerminalWrite(initial.nextCursor, replaced);
  expect(pReplace.reset).toBe(true);
  expect(pReplace.data).toBe("def");
});

test("planTerminalWrite resets on evicted-gap cursor, backward sequence, and null buffer", () => {
  const replay = {};
  const full = makeBuffer({ replay, output: "0123456789", displayed: 10, sequence: 10 });
  const cursor = planTerminalWrite(EMPTY_TERMINAL_WRITE_CURSOR, full).nextCursor;

  // Cursor fell behind the evicted delta window: must reset + replay.
  const evictedGap = makeBuffer({
    replay,
    output: "56789abcdef",
    displayed: 16,
    sequence: 16,
    deltas: [{ fromSequence: 12, sequence: 16, data: "cdef" }],
  });
  const pEvict = planTerminalWrite(cursor, evictedGap);
  expect(pEvict.reset).toBe(true);
  expect(pEvict.data).toBe("56789abcdef");

  // Backward sequence.
  const backward = makeBuffer({ replay, output: "0123456789", displayed: 10, sequence: 5 });
  const pBack = planTerminalWrite(cursor, backward);
  expect(pBack.reset).toBe(true);
  expect(pBack.data).toBe("0123456789");

  // Clearing to null resets once, then stays idle.
  const pNull = planTerminalWrite(cursor, null);
  expect(pNull.reset).toBe(true);
  expect(pNull.data).toBe("");
  const pNullAgain = planTerminalWrite(pNull.nextCursor, null);
  expect(pNullAgain.reset).toBe(false);
  expect(pNullAgain.data).toBe("");
});

test("1000 PTY chunks streaming past 256 KiB append incrementally with zero resets and no chunks.join()", () => {
  const store = new EnvironmentStore("env-1");
  const base = {
    type: "terminalOutput" as const,
    terminalId: "term-1",
    sessionGeneration: "gen-1",
  };
  let seq = 0;
  const seed = "S".repeat(256 * 1024);
  seq += seed.length;
  store.applyTerminalOutput({ ...base, replace: true, data: seed, sequence: seq });

  const initialBuffer = store.getTerminalBuffer("term-1")!;
  const initialPlan = planTerminalWrite(EMPTY_TERMINAL_WRITE_CURSOR, initialBuffer);
  expect(initialPlan.reset).toBe(true);
  expect(initialPlan.data.length).toBe(256 * 1024);

  let cursor = initialPlan.nextCursor;
  let resets = 0;
  let materializedReads = 0;
  let prevBuf = initialBuffer;

  for (let i = 0; i < 1000; i += 1) {
    // Guard against applyTerminalOutput touching the previous buffer's lazy output getter.
    Object.defineProperty(prevBuf, "output", {
      configurable: true,
      get() {
        materializedReads += 1;
        return "";
      },
    });
    const chunk = `[line-${String(i).padStart(4, "0")}] ${"x".repeat(500)}\r\n`;
    seq += chunk.length;
    expect(
      store.applyTerminalOutput({ ...base, replace: false, data: chunk, sequence: seq }),
    ).toBe(true);
    const buf = store.getTerminalBuffer("term-1")!;
    Object.defineProperty(buf, "output", {
      configurable: true,
      get() {
        materializedReads += 1;
        return "";
      },
    });
    const plan = planTerminalWrite(cursor, buf);
    if (plan.reset) resets += 1;
    expect(plan.data).toBe(chunk);
    cursor = plan.nextCursor;
    prevBuf = buf;
  }

  expect(resets).toBe(0);
  expect(materializedReads).toBe(0);

  // A new generation still triggers a clean reset + full snapshot replay.
  const nextGenChunk = "NEW-GEN";
  store.applyTerminalOutput({
    ...base,
    sessionGeneration: "gen-2",
    replace: true,
    data: nextGenChunk,
    sequence: nextGenChunk.length,
  });
  const resetPlan = planTerminalWrite(cursor, store.getTerminalBuffer("term-1")!);
  expect(resetPlan.reset).toBe(true);
  expect(resetPlan.data).toBe(nextGenChunk);
});
