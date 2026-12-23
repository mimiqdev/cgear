import { describe, expect, test } from "nsh/test";

import {
  extractTerminalLinks,
  formatTerminalLinkLabel,
  isSafeTerminalHttpUrl,
  normalizeWorkspaceRelativePath,
} from "./terminalLinks";

function summaries(line: string) {
  return extractTerminalLinks(line).map((link) => ({
    kind: link.kind,
    text: link.text,
    ...(link.kind === "url"
      ? { url: link.url }
      : { path: link.path, line: link.line, column: link.column }),
  }));
}

describe("terminal link extraction", () => {
  test("extracts only valid http(s) URLs with balanced trailing punctuation", () => {
    expect(summaries("see https://example.com/foo(bar).")).toEqual([
      {
        kind: "url",
        text: "https://example.com/foo(bar)",
        url: "https://example.com/foo(bar)",
      },
    ]);
    expect(summaries("(https://example.com)")).toEqual([
      { kind: "url", text: "https://example.com", url: "https://example.com" },
    ]);
    expect(summaries("**https://example.com**")).toEqual([
      { kind: "url", text: "https://example.com", url: "https://example.com" },
    ]);
    expect(summaries("[docs](https://example.com/a?b=1#c) more")).toEqual([
      {
        kind: "url",
        text: "https://example.com/a?b=1#c",
        url: "https://example.com/a?b=1#c",
      },
    ]);
    expect(summaries("on http://[::1]:3000/")).toEqual([
      { kind: "url", text: "http://[::1]:3000/", url: "http://[::1]:3000/" },
    ]);
    expect(summaries("https://example.com/a。次")).toEqual([
      { kind: "url", text: "https://example.com/a", url: "https://example.com/a" },
    ]);
    expect(summaries("HTTP://EXAMPLE.COM/path")).toEqual([
      { kind: "url", text: "HTTP://EXAMPLE.COM/path", url: "HTTP://EXAMPLE.COM/path" },
    ]);

    expect(summaries("javascript:alert(1)")).toEqual([]);
    expect(summaries("data:text/plain,hi")).toEqual([]);
    expect(summaries("file:///repo/a.ts:3")).toEqual([]);
    expect(summaries("ftp://example.com/a")).toEqual([]);
    expect(summaries("https://")).toEqual([]);
    expect(summaries("https://user:pass@example.com/a")).toEqual([]);
    expect(summaries("https://example.com:badport/a")).toEqual([]);
    expect(isSafeTerminalHttpUrl("https://example.com/a")).toBe(true);
    expect(isSafeTerminalHttpUrl(" https://example.com")).toBe(false);
    expect(isSafeTerminalHttpUrl("javascript:alert(1)")).toBe(false);
  });

  test("extracts safe workspace-relative file paths with line positions", () => {
    expect(summaries("Edit src/app.ts:42:7 then run")).toEqual([
      { kind: "file", text: "src/app.ts:42:7", path: "src/app.ts", line: 42, column: 7 },
    ]);
    expect(summaries("src/app.ts:42")).toEqual([
      { kind: "file", text: "src/app.ts:42", path: "src/app.ts", line: 42, column: undefined },
    ]);
    expect(summaries("./src/app.ts:12")).toEqual([
      { kind: "file", text: "./src/app.ts:12", path: "src/app.ts", line: 12, column: undefined },
    ]);
    expect(summaries("src/app.ts(42,7)")).toEqual([
      { kind: "file", text: "src/app.ts(42,7)", path: "src/app.ts", line: 42, column: 7 },
    ]);
    expect(summaries("src/app.ts on line 3")).toEqual([
      { kind: "file", text: "src/app.ts on line 3", path: "src/app.ts", line: 3, column: undefined },
    ]);
    expect(summaries("open 'my dir/a.ts:12'")).toEqual([
      { kind: "file", text: "my dir/a.ts:12", path: "my dir/a.ts", line: 12, column: undefined },
    ]);
    expect(summaries("src/app/(home)/[[...slug]]/page.tsx:9")).toEqual([
      {
        kind: "file",
        text: "src/app/(home)/[[...slug]]/page.tsx:9",
        path: "src/app/(home)/[[...slug]]/page.tsx",
        line: 9,
        column: undefined,
      },
    ]);
    expect(summaries("گزارش‌ها/界.md:3")).toEqual([
      { kind: "file", text: "گزارش‌ها/界.md:3", path: "گزارش‌ها/界.md", line: 3, column: undefined },
    ]);
    expect(summaries("src/README.md")).toEqual([
      { kind: "file", text: "src/README.md", path: "src/README.md", line: undefined, column: undefined },
    ]);
    expect(summaries("see a.ts:7 now")).toEqual([
      { kind: "file", text: "a.ts:7", path: "a.ts", line: 7, column: undefined },
    ]);
    expect(summaries('  File "main.py", line 12, in f')).toEqual([
      { kind: "file", text: "main.py:12", path: "main.py", line: 12, column: undefined },
    ]);
    expect(summaries("src/a.ts:3:7 - error")).toEqual([
      { kind: "file", text: "src/a.ts:3:7", path: "src/a.ts", line: 3, column: 7 },
    ]);
    expect(summaries("src/a.ts:12:const x = 1")).toEqual([
      { kind: "file", text: "src/a.ts:12", path: "src/a.ts", line: 12, column: undefined },
    ]);
    expect(summaries("src/a.ts:const x = 1")).toEqual([
      { kind: "file", text: "src/a.ts", path: "src/a.ts", line: undefined, column: undefined },
    ]);
    expect(summaries("src/a.ts(3,7): error")).toEqual([
      { kind: "file", text: "src/a.ts(3,7)", path: "src/a.ts", line: 3, column: 7 },
    ]);
    expect(summaries("a.ts:3:7: error")).toEqual([
      { kind: "file", text: "a.ts:3:7", path: "a.ts", line: 3, column: 7 },
    ]);
    expect(summaries("a.cs(3,7): error")).toEqual([
      { kind: "file", text: "a.cs(3,7)", path: "a.cs", line: 3, column: 7 },
    ]);
    expect(summaries("./run.sh: line 3: foo")).toEqual([
      { kind: "file", text: "./run.sh: line 3", path: "run.sh", line: 3, column: undefined },
    ]);
    expect(summaries("run.sh: line 3: foo")).toEqual([
      { kind: "file", text: "run.sh: line 3", path: "run.sh", line: 3, column: undefined },
    ]);
    expect(summaries("routes/$id.tsx")).toEqual([
      { kind: "file", text: "routes/$id.tsx", path: "routes/$id.tsx", line: undefined, column: undefined },
    ]);
    expect(summaries("Edit src/main.ts.")).toEqual([
      { kind: "file", text: "src/main.ts", path: "src/main.ts", line: undefined, column: undefined },
    ]);
    expect(summaries("(@scope/pkg/src/a.ts, docs/b.md)")).toEqual([
      {
        kind: "file",
        text: "@scope/pkg/src/a.ts",
        path: "@scope/pkg/src/a.ts",
        line: undefined,
        column: undefined,
      },
      { kind: "file", text: "docs/b.md", path: "docs/b.md", line: undefined, column: undefined },
    ]);
    expect(summaries("Node.js is fast")).toEqual([]);
    expect(summaries("README.md")).toEqual([]);
    expect(summaries("README")).toEqual([]);
    expect(summaries("open 'not a path'")).toEqual([]);
  });

  test("rejects unsafe or invalid path candidates", () => {
    for (const line of [
      "/etc/passwd:1",
      "~/secret.ts:1",
      "../secret.ts:1",
      "src/../secret.ts:1",
      "C:\\repo\\a.ts:3",
      "src\\a.ts:3",
      "//host/share/a.ts:3",
      "file:///repo/a.ts:3",
      "s3://bucket/key.ts:3",
      "src/app.ts:0",
      "src/app.ts:42:0",
      "src//app.ts:42",
    ]) {
      expect(summaries(line)).toEqual([]);
    }
    expect(summaries("https://example.com/path.ts:3")).toEqual([
      {
        kind: "url",
        text: "https://example.com/path.ts:3",
        url: "https://example.com/path.ts:3",
      },
    ]);
    expect(normalizeWorkspaceRelativePath("./src/a.ts")).toBe("src/a.ts");
    expect(normalizeWorkspaceRelativePath("my dir/a.ts")).toBe("my dir/a.ts");
    expect(normalizeWorkspaceRelativePath("src/.hidden")).toBe("src/.hidden");
    expect(normalizeWorkspaceRelativePath("../src/a.ts")).toBeNull();
    expect(normalizeWorkspaceRelativePath("/src/a.ts")).toBeNull();
    expect(normalizeWorkspaceRelativePath("C:/src/a.ts")).toBeNull();
    expect(normalizeWorkspaceRelativePath("src\\a.ts")).toBeNull();
    expect(normalizeWorkspaceRelativePath("~/src/a.ts")).toBeNull();
    expect(normalizeWorkspaceRelativePath("")).toBeNull();
  });

  test("formats link labels without changing their targets", () => {
    const [url] = extractTerminalLinks("https://example.com/a");
    expect(formatTerminalLinkLabel(url!)).toBe("https://example.com/a");
    const [file] = extractTerminalLinks("src/app.ts:42:7");
    expect(formatTerminalLinkLabel(file!)).toBe("src/app.ts:42:7");
    const [plain] = extractTerminalLinks("src/app.ts");
    expect(formatTerminalLinkLabel(plain!)).toBe("src/app.ts");
  });
});
