import { expect, test } from "nsh/test";

import { EnvironmentStore } from "./environmentStore";

test("terminal replay replaces snapshots, ignores duplicates and rejects gaps across generations", () => {
  const store = new EnvironmentStore("env-1");
  const apply = (data: string, sequence: number, replace = false, sessionGeneration = "a") =>
    store.applyTerminalOutput({ type: "terminalOutput", terminalId: "t", data, sequence, replace, sessionGeneration });
  expect(apply("中文", 6, true)).toBe(true);
  expect(apply("中文", 6, true)).toBe(true);
  expect(apply("🦀", 10)).toBe(true);
  expect(apply("🦀", 10)).toBe(true);
  expect(apply("!", 13)).toBe(false);
  expect(apply("!", 11, false, "b")).toBe(false);
  expect(store.getTerminalBuffer("t")?.output).toBe("中文🦀");
  expect(store.terminalReplayOptions("t").afterSequence).toBe(10);
  expect(apply("", 0, true, "b")).toBe(true);
  expect(store.getTerminalBuffer("t")?.output).toBe("");
  const text = "x".repeat(262142);
  expect(apply("🦀" + text, 262146, true, "b")).toBe(true);
  expect(store.getTerminalBuffer("t")?.output === text).toBe(true);
  expect(store.getTerminalBuffer("t")?.retainedBytes).toBe(262142);
  store.clearTerminalBuffer("t");
  expect(store.terminalReplayOptions("t").afterSequence).toBeUndefined();
});

test("terminal replay suppresses split control tails without changing the byte cursor", () => {
  const store = new EnvironmentStore("env");
  const base = { type: "terminalOutput" as const, terminalId: "t", sessionGeneration: "t" };
  store.applyTerminalOutput({ ...base, replace: true, data: "title", sequence: 50, continuation: "osc" });
  expect(store.getTerminalBuffer("t")?.output).toBe("");
  expect(store.applyTerminalOutput({ ...base, replace: false, data: "more\x07ok", sequence: 57 })).toBe(true);
  expect(store.getTerminalBuffer("t")?.output).toBe("ok");
  expect(store.terminalReplayOptions("t").afterSequence).toBe(57);
  const text = "\x1b[31m" + "x".repeat(262141);
  store.applyTerminalOutput({ ...base, replace: true, data: text, sequence: text.length });
  expect(store.getTerminalBuffer("t")?.retainedBytes).toBe(262141);
  expect(store.getTerminalBuffer("t")?.output.startsWith("x")).toBe(true);
  store.applyTerminalOutput({ ...base, replace: true, data: "abc\x1b\\🦀", sequence: 19, continuation: "stringControl" });
  expect(store.getTerminalBuffer("t")?.output).toBe("🦀");
  store.applyTerminalOutput({ ...base, replace: true, data: "31\x1b[1mnew", sequence: 19, continuation: "csi" });
  expect(store.getTerminalBuffer("t")?.output).toBe("\x1b[1mnew");
});

test("terminal replay retains the active screen across split server and local cuts", () => {
  const store = new EnvironmentStore("env");
  const base = { type: "terminalOutput" as const, terminalId: "t", sessionGeneration: "t" };
  store.applyTerminalOutput({ ...base, replace: true, data: "4", sequence: 50, continuation: "csi", privateModes: "?10" });
  const blank = store.getTerminalBuffer("t")!;
  expect(blank.output).toBe("");
  store.applyTerminalOutput({ ...base, replace: false, data: "9halt", sequence: 55 });
  const alt = store.getTerminalBuffer("t")!;
  expect(alt.alternateScreen).toBe(1049);
  expect(alt.replay === blank.replay).toBe(false);
  expect(alt.output).toBe("alt");
  const exit = "\x1b[?1049l" + "x".repeat(262141);
  store.applyTerminalOutput({ ...base, replace: false, data: exit, sequence: 55 + exit.length });
  expect(store.getTerminalBuffer("t")?.alternateScreen).toBeUndefined();
  expect(store.getTerminalBuffer("t")?.retainedBytes).toBe(262141);
  const text = "\x1b[?25;47h" + "a".repeat(262144);
  store.applyTerminalOutput({ ...base, replace: true, data: text, sequence: text.length });
  expect(store.getTerminalBuffer("t")?.alternateScreen).toBe(47);
  expect(store.terminalReplayOptions("t").afterSequence).toBe(text.length);
});
