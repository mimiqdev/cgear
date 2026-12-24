import { expect, test } from "nsh/test";

import type { TerminalBuffer } from "../runtime/environmentStore";
import { EMPTY_TERMINAL_WRITE_CURSOR, planTerminalWrite } from "./terminalBufferSync";

function makeBuffer(overrides: Partial<TerminalBuffer> = {}): TerminalBuffer {
  const output = overrides.output ?? "";
  return {
    terminalId: "term-1",
    replay: {},
    displayed: output.length,
    sequence: output.length,
    sessionGeneration: "gen-1",
    retainedBytes: output.length,
    chunks: output ? [output] : [],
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
  const second = makeBuffer({ replay, output: "hello world\r\n" });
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

test("planTerminalWrite resets on ring-buffer eviction, backward sequence, and null buffer", () => {
  const replay = {};
  const full = makeBuffer({ replay, output: "0123456789", displayed: 10, sequence: 10 });
  const cursor = planTerminalWrite(EMPTY_TERMINAL_WRITE_CURSOR, full).nextCursor;

  // Evicted buffer: displayed advanced by 4 bytes, but output length only grew by 1 (3 trimmed).
  const evicted = makeBuffer({ replay, output: "3456789abcd", displayed: 14, sequence: 14 });
  const pEvict = planTerminalWrite(cursor, evicted);
  expect(pEvict.reset).toBe(true);
  expect(pEvict.data).toBe("3456789abcd");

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
