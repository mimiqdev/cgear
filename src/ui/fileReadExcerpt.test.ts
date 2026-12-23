import { test, expect } from "nsh/test";
import { excerptPath, fileReadExcerpt } from "./fileReadExcerpt";

const read = { status: "completed" as const, toolName: "read", input: { path: "/repo/hello.ts" } };

test("Pi content and continuation use the real range and omit the footer from code", () => {
  const note = "[Showing lines 5-6 of 12. Use offset=7 to continue.]";
  expect(fileReadExcerpt({ ...read, output: { content: [{ type: "text", text: "a\r\nb\r\n\r\n" + note }] } }))
    .toEqual({ path: "/repo/hello.ts", startLine: 5, lines: ["a", "b"], note });
  expect(excerptPath("/repo/hello.ts", "/repo/")).toBe("hello.ts");
  expect(excerptPath("/repo-two/hello.ts", "/repo")).toBe("/repo-two/hello.ts");
  expect(fileReadExcerpt({ ...read, output: "1: source\n" })?.startLine).toBe(null);
});

test("numbered and structured excerpts validate line counts and boundaries", () => {
  const output = "Read file /repo/hello.ts, lines 7-8\n7: x\n8: y";
  expect(fileReadExcerpt({ ...read, output })?.lines).toEqual(["x", "y"]);
  expect(fileReadExcerpt({ ...read, output: output.replace("8:", "9:") })).toBe(null);
  const file = { filePath: "/repo/hello.ts", startLine: 20, numLines: 2, content: "x\n" };
  expect(fileReadExcerpt({ ...read, output: { type: "text", file } })?.lines).toEqual(["x", ""]);
  expect(fileReadExcerpt({ ...read, output: { type: "text", file: { ...file, numLines: 3 } } })).toBe(null);
});

test("generic output retained for commands, binary, failed, mixed and unbounded reads", () => {
  for (const output of ["x\0y", "x\n".repeat(2001), { content: [{ type: "image" }] }]) {
    expect(fileReadExcerpt({ ...read, output })).toBe(null);
  }
  expect(fileReadExcerpt({ ...read, toolName: "bash", output: "foo" })).toBe(null);
  expect(fileReadExcerpt({ ...read, status: "failed", output: "foo" })).toBe(null);
});
