import { TextView, type TextViewBlock, type TextViewDocument, type TextViewInline } from "nsh/base";
import { expect, test } from "nsh/test";

import {
  FILE_LINK_SCHEME,
  PR_LINK_SCHEME,
  classifyMarkdownLinkUrl,
  encodeFileLinkUrl,
  encodePullRequestLinkUrl,
  enhanceMarkdownDocument,
  isInlineCodeFilePath,
  parseFilePathWithPosition,
  parseIssueUrl,
  parsePullRequestUrl,
} from "./chatMarkdownLinks";

function collectLinks(doc: TextViewDocument): Array<{ url: string; text: string; innerTypes: string[] }> {
  const links: Array<{ url: string; text: string; innerTypes: string[] }> = [];

  const visitInlines = (nodes: readonly TextViewInline[]) => {
    for (const node of nodes) {
      if (node.type === "link") {
        links.push({
          url: node.url,
          text: node.content
            .map((child) => (child.type === "text" ? child.text : child.type === "code" ? child.code : ""))
            .join(""),
          innerTypes: node.content.map((child) => child.type),
        });
        continue;
      }
      if ("content" in node && Array.isArray(node.content)) {
        visitInlines(node.content);
      }
      if (node.type === "custom" && node.children !== undefined) {
        visitBlocks(node.children);
      }
    }
  };

  const visitBlocks = (blocks: readonly TextViewBlock[]) => {
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
        case "heading":
          visitInlines(block.content);
          break;
        case "blockquote":
          visitBlocks(block.children);
          break;
        case "list":
          for (const item of block.items) visitBlocks(item.children);
          break;
        case "table":
          for (const cell of block.head) visitInlines(cell.content);
          for (const row of block.rows ?? []) {
            for (const cell of row) visitInlines(cell.content);
          }
          break;
        case "details":
          visitInlines(block.summary);
          visitBlocks(block.children);
          break;
        case "custom":
          if (block.content !== undefined) visitInlines(block.content);
          if (block.children !== undefined) visitBlocks(block.children);
          break;
        case "codeBlock":
        case "math":
        case "rule":
          break;
      }
    }
  };

  visitBlocks(doc.blocks);
  for (const footnote of doc.footnotes ?? []) {
    visitBlocks(footnote.children);
  }
  return links;
}

test("parseFilePathWithPosition parses colon and hash line/column/range suffixes", () => {
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx")).toEqual({
    path: "src/ui/Sidebar.tsx",
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx:42")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 42,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx:42:7")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 42,
    column: 7,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx:10-20")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 10,
    endLine: 20,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx#L10")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 10,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx#L10C2")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 10,
    column: 2,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx#L10-L20")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 10,
    endLine: 20,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx#L10C2-L20C5")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 10,
    column: 2,
    endLine: 20,
  });
  expect(parseFilePathWithPosition("src/ui/Sidebar.tsx#L10-20")).toEqual({
    path: "src/ui/Sidebar.tsx",
    line: 10,
    endLine: 20,
  });
  expect(parseFilePathWithPosition("allocator.cc:217")).toEqual({
    path: "allocator.cc",
    line: 217,
  });
});

test("parseFilePathWithPosition handles file:// URIs, percent-encoding, and Windows drives", () => {
  expect(parseFilePathWithPosition("file:///Users/me/my%20repo/src/a.ts#L10-L20")).toEqual({
    path: "/Users/me/my repo/src/a.ts",
    line: 10,
    endLine: 20,
  });
  expect(parseFilePathWithPosition("file://localhost/tmp/file%20name.rs:12:4")).toEqual({
    path: "/tmp/file name.rs",
    line: 12,
    column: 4,
  });
  expect(parseFilePathWithPosition("file:///C:/Users/me/foo%20bar.ts#L10C2-L20C5")).toEqual({
    path: "C:/Users/me/foo bar.ts",
    line: 10,
    column: 2,
    endLine: 20,
  });
  expect(parseFilePathWithPosition("file:///Users/me/100%/report.md")).toEqual({
    path: "/Users/me/100%/report.md",
  });
  // Reject non-local file URI hosts.
  expect(parseFilePathWithPosition("file://evil.example/share/secret.txt")).toBeNull();
});

test("parseFilePathWithPosition rejects empty, roots, URLs, elided paths, hosts, and env vars", () => {
  const rejected = [
    "",
    "   ",
    "/",
    "~/",
    "./",
    "../",
    "file:///",
    "http://example.com/foo.ts",
    "https://github.com/owner/repo/pull/44",
    "mailto:user@example.com",
    "javascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.com/123",
    "src/.../foo.ts",
    "…",
    "src/…/foo.ts",
    "127.0.0.1:7319",
    "127.0.0.1:7319/api",
    "example.com:8080",
    "example.com:8080/src/foo.ts",
    "localhost:3000",
    "localhost:3000/health",
    "$VAR/foo",
    "$HOME/.zshrc",
    "1.2.3",
    "v1.2.3",
  ];
  for (const input of rejected) {
    expect(parseFilePathWithPosition(input)).toBeNull();
  }
});

test("isInlineCodeFilePath classifies file spans and rejects commands, hosts, versions, and elided paths", () => {
  const accepted = [
    "Makefile",
    "Dockerfile",
    "AGENTS.md",
    ".gitignore",
    ".env",
    "src/ui/Sidebar.tsx",
    "src/ui/Sidebar.tsx:42",
    "src/ui/Sidebar.tsx#L10-L20",
    "/tmp/foo.ts#L5-L9",
    "/Users/me/project/README",
    "/workspace/crates/cgear-core/Cargo.toml",
    "~/notes/todo.md",
    "./scripts/check-repo.mjs",
    "../shared/types.ts:15",
    "Sidebar.tsx:42",
    "src/app/(group)/[id]/+page.svelte",
    "/Users/me/My Documents/notes.md",
  ];
  for (const code of accepted) {
    expect(isInlineCodeFilePath(code)).toBe(true);
  }

  const rejected = [
    "",
    "127.0.0.1:7319",
    "example.com:8080",
    "localhost:3000",
    "npm run test",
    "cargo test --offline",
    "foo.bar()",
    "console.log",
    "v1.2.3",
    "1.2.3",
    "src/.../foo.ts",
    "src/…/foo.ts",
    "$HOME/.zshrc",
    "https://github.com/acme/studio",
    "/usr/bin/python3 -m venv .venv",
    "src/ui/",
    "/",
    "~/",
    "./",
    "../",
    ".com",
  ];
  for (const code of rejected) {
    expect(isInlineCodeFilePath(code)).toBe(false);
  }
});

test("parsePullRequestUrl parses GitHub, GitLab, and Forgejo PR/MR URLs and rejects non-PR URLs", () => {
  expect(parsePullRequestUrl("https://github.com/acme/studio/pull/44")).toEqual({
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    host: "github.com",
    label: "acme/studio#44",
  });
  expect(parsePullRequestUrl("https://github.com/acme/studio/pull/44/files#diff-abc")).toEqual({
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    host: "github.com",
    label: "acme/studio#44",
  });
  expect(
    parsePullRequestUrl("https://github.com/acme/studio/pull/44/commits/abcdef1234567#issuecomment-99"),
  ).toEqual({
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    host: "github.com",
    label: "acme/studio#44",
  });
  expect(parsePullRequestUrl("https://github.com/acme/studio/pull/44#discussion_r12345")).toEqual({
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    host: "github.com",
    label: "acme/studio#44",
  });
  expect(parsePullRequestUrl("https://gitlab.com/group/sub/app/-/merge_requests/12/diffs#note_7")).toEqual({
    number: 12,
    repo: "group/sub/app",
    url: "https://gitlab.com/group/sub/app/-/merge_requests/12",
    host: "gitlab.com",
    label: "group/sub/app!12",
  });
  expect(parsePullRequestUrl("https://codeberg.org/team/app/pulls/12")).toEqual({
    number: 12,
    repo: "team/app",
    url: "https://codeberg.org/team/app/pulls/12",
    host: "codeberg.org",
    label: "team/app#12",
  });

  // Non-PR URLs must return null.
  expect(parsePullRequestUrl("https://github.com/acme/studio/issues/12")).toBeNull();
  expect(parsePullRequestUrl("https://github.com/acme/studio/blob/main/src/index.ts")).toBeNull();
  expect(parsePullRequestUrl("https://github.com/acme/studio/tree/main")).toBeNull();
  expect(parsePullRequestUrl("https://github.com/acme/studio/pull/0")).toBeNull();
  expect(parsePullRequestUrl("https://github.com/acme/studio/pull/new")).toBeNull();
  expect(parsePullRequestUrl("javascript:alert(1)")).toBeNull();
});

test("parseIssueUrl parses GitHub and Forgejo issue URLs and rejects non-issue URLs", () => {
  expect(parseIssueUrl("https://github.com/acme/studio/issues/12")).toEqual({
    number: 12,
    host: "github.com",
    repository: "acme/studio",
    url: "https://github.com/acme/studio/issues/12",
    label: "acme/studio#12",
  });
  expect(
    parseIssueUrl("https://github.com/acme/studio/issues/196#issuecomment-42"),
  ).toEqual({
    number: 196,
    host: "github.com",
    repository: "acme/studio",
    url: "https://github.com/acme/studio/issues/196",
    label: "acme/studio#196",
  });
  expect(parseIssueUrl("https://codeberg.org/team/app/issues/7?tab=activity")).toEqual({
    number: 7,
    host: "codeberg.org",
    repository: "team/app",
    url: "https://codeberg.org/team/app/issues/7",
    label: "team/app#7",
  });

  expect(parseIssueUrl("https://github.com/acme/studio/pull/44")).toBeNull();
  expect(parseIssueUrl("https://github.com/acme/studio/issues/0")).toBeNull();
  expect(parseIssueUrl("https://github.com/acme/studio/issues/new")).toBeNull();
  expect(parseIssueUrl("https://github.com/acme/studio/issues/12/extra")).toBeNull();
  expect(parseIssueUrl("javascript:alert(1)")).toBeNull();
});

test("classifyMarkdownLinkUrl handles all ChatLinkTarget kinds and rejects unsafe schemes", () => {
  // Unsafe schemes
  expect(classifyMarkdownLinkUrl("javascript:alert(1)")).toBeNull();
  expect(classifyMarkdownLinkUrl("vbscript:msgbox(1)")).toBeNull();
  expect(classifyMarkdownLinkUrl("data:text/html,hi")).toBeNull();
  expect(classifyMarkdownLinkUrl("blob:https://example.com/id")).toBeNull();
  expect(classifyMarkdownLinkUrl("   JaVaScRiPt:alert(1)")).toBeNull();

  // Encoded cgear-file: round-trip
  const fileHref = encodeFileLinkUrl({ path: "src/ui/Sidebar.tsx", line: 42, column: 7 });
  expect(fileHref.startsWith(FILE_LINK_SCHEME)).toBe(true);
  expect(classifyMarkdownLinkUrl(fileHref)).toEqual({
    kind: "file",
    path: "src/ui/Sidebar.tsx",
    rawPath: "src/ui/Sidebar.tsx:42:7",
    line: 42,
    column: 7,
  });

  // Encoded cgear-pr: round-trip
  const prHref = encodePullRequestLinkUrl({
    reference: "https://github.com/acme/studio/pull/44",
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    label: "acme/studio#44",
  });
  expect(prHref.startsWith(PR_LINK_SCHEME)).toBe(true);
  expect(classifyMarkdownLinkUrl(prHref)).toEqual({
    kind: "pullRequest",
    reference: "https://github.com/acme/studio/pull/44",
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    label: "acme/studio#44",
  });

  // Anchor
  expect(classifyMarkdownLinkUrl("#section-overview")).toEqual({
    kind: "anchor",
    url: "#section-overview",
  });

  // Direct PR URL
  expect(classifyMarkdownLinkUrl("https://github.com/acme/studio/pull/44/files")).toEqual({
    kind: "pullRequest",
    reference: "https://github.com/acme/studio/pull/44",
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    label: "acme/studio#44",
  });

  // Direct issue URL
  expect(classifyMarkdownLinkUrl("https://github.com/acme/studio/issues/196#issuecomment-1")).toEqual({
    kind: "issue",
    number: 196,
    host: "github.com",
    repository: "acme/studio",
    url: "https://github.com/acme/studio/issues/196",
    label: "acme/studio#196",
  });

  // External HTTP(S) URL
  expect(classifyMarkdownLinkUrl("https://docs.example.com/guide?page=2")).toEqual({
    kind: "external",
    url: "https://docs.example.com/guide?page=2",
    host: "docs.example.com",
  });

  // File URL & raw local path
  expect(classifyMarkdownLinkUrl("file:///tmp/demo%20file.ts#L5-L9")).toEqual({
    kind: "file",
    path: "/tmp/demo file.ts",
    rawPath: "file:///tmp/demo%20file.ts#L5-L9",
    line: 5,
    endLine: 9,
  });
  expect(classifyMarkdownLinkUrl("src/ui/Sidebar.tsx:10-20")).toEqual({
    kind: "file",
    path: "src/ui/Sidebar.tsx",
    rawPath: "src/ui/Sidebar.tsx:10-20",
    line: 10,
    endLine: 20,
  });
});

test("enhanceMarkdownDocument wraps inline code file paths and skips non-file code spans", () => {
  const md = [
    "Files: `src/ui/Sidebar.tsx`, `src/ui/Sidebar.tsx:42`, `/tmp/foo.ts#L5-L9`, `Dockerfile`, `.gitignore`, `AGENTS.md`.",
    "",
    "Plain code: `127.0.0.1:7319`, `npm run test`, `foo.bar()`, `v1.2.3`, `src/.../foo.ts`.",
  ].join("\n");

  const doc = TextView.parse(md);
  const enhanced = enhanceMarkdownDocument(doc);

  expect(TextView.plainText(enhanced)).toBe(TextView.plainText(doc));

  const links = collectLinks(enhanced);
  expect(links.map((link) => link.text)).toEqual([
    "src/ui/Sidebar.tsx",
    "src/ui/Sidebar.tsx:42",
    "/tmp/foo.ts#L5-L9",
    "Dockerfile",
    ".gitignore",
    "AGENTS.md",
  ]);
  for (const link of links) {
    expect(link.innerTypes).toEqual(["code"]);
    expect(link.url.startsWith(FILE_LINK_SCHEME)).toBe(true);
  }

  expect(classifyMarkdownLinkUrl(links[1]!.url)).toEqual({
    kind: "file",
    path: "src/ui/Sidebar.tsx",
    rawPath: "src/ui/Sidebar.tsx:42",
    line: 42,
  });
  expect(classifyMarkdownLinkUrl(links[2]!.url)).toEqual({
    kind: "file",
    path: "/tmp/foo.ts",
    rawPath: "/tmp/foo.ts:5-9",
    line: 5,
    endLine: 9,
  });
});

test("enhanceMarkdownDocument links prose PR references and bare file paths with English and Chinese punctuation", () => {
  const md = [
    "见 src/ui/Sidebar.tsx:42，还有 PR #44。",
    "",
    "Also check (crates/cgear-server/src/http_ws.rs:120), acme/studio#99, and Pull Request #12!",
  ].join("\n");

  const doc = TextView.parse(md);
  const enhanced = enhanceMarkdownDocument(doc, { defaultRepo: "acme/studio" });

  expect(TextView.plainText(enhanced)).toBe(TextView.plainText(doc));

  const links = collectLinks(enhanced);
  expect(links.map((link) => link.text)).toEqual([
    "src/ui/Sidebar.tsx:42",
    "PR #44",
    "crates/cgear-server/src/http_ws.rs:120",
    "acme/studio#99",
    "Pull Request #12",
  ]);

  expect(classifyMarkdownLinkUrl(links[0]!.url)).toEqual({
    kind: "file",
    path: "src/ui/Sidebar.tsx",
    rawPath: "src/ui/Sidebar.tsx:42",
    line: 42,
  });
  expect(classifyMarkdownLinkUrl(links[1]!.url)).toEqual({
    kind: "pullRequest",
    reference: "https://github.com/acme/studio/pull/44",
    number: 44,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/44",
    label: "PR #44",
  });
  expect(classifyMarkdownLinkUrl(links[2]!.url)).toEqual({
    kind: "file",
    path: "crates/cgear-server/src/http_ws.rs",
    rawPath: "crates/cgear-server/src/http_ws.rs:120",
    line: 120,
  });
  expect(classifyMarkdownLinkUrl(links[3]!.url)).toEqual({
    kind: "pullRequest",
    reference: "https://github.com/acme/studio/pull/99",
    number: 99,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/99",
    label: "acme/studio#99",
  });
  expect(classifyMarkdownLinkUrl(links[4]!.url)).toEqual({
    kind: "pullRequest",
    reference: "https://github.com/acme/studio/pull/12",
    number: 12,
    repo: "acme/studio",
    url: "https://github.com/acme/studio/pull/12",
    label: "Pull Request #12",
  });
});

test("enhanceMarkdownDocument handles PR #N without defaultRepo and leaves code blocks and existing links untouched", () => {
  const md = [
    "Review PR #7 and [existing src/ui/Sidebar.tsx:10](https://example.com/custom).",
    "",
    "```ts",
    "// PR #99 and acme/studio#88 inside src/ui/Sidebar.tsx:42",
    "const path = \"src/ui/App.tsx\";",
    "```",
    "",
    "Skip URL https://example.com/src/ui/Sidebar.tsx and elided src/.../foo.ts and 127.0.0.1:7319.",
    "",
    "> Quote with `Makefile` and src/ui/Timeline.tsx#L10-L20.",
    "",
    "- List item with acme/studio#5",
    "",
    "| File | Note |",
    "| --- | --- |",
    "| `Dockerfile` | see PR #3 |",
  ].join("\n");

  const doc = TextView.parse(md);
  const enhanced = enhanceMarkdownDocument(doc);

  // Critical invariant: plain text must remain byte-for-byte identical.
  expect(TextView.plainText(enhanced)).toBe(TextView.plainText(doc));

  const links = collectLinks(enhanced);
  expect(links.map((link) => link.text)).toEqual([
    "PR #7",
    "existing src/ui/Sidebar.tsx:10",
    "https://example.com/src/ui/Sidebar.tsx",
    "Makefile",
    "src/ui/Timeline.tsx#L10-L20",
    "acme/studio#5",
    "Dockerfile",
    "PR #3",
  ]);

  expect(classifyMarkdownLinkUrl(links[0]!.url)).toEqual({
    kind: "pullRequest",
    reference: "#7",
    number: 7,
    label: "PR #7",
  });
  expect(links[1]!.url).toBe("https://example.com/custom");
  // GFM autolinked URL must remain an untouched external link.
  expect(links[2]!.url).toBe("https://example.com/src/ui/Sidebar.tsx");
  expect(classifyMarkdownLinkUrl(links[4]!.url)).toEqual({
    kind: "file",
    path: "src/ui/Timeline.tsx",
    rawPath: "src/ui/Timeline.tsx:10-20",
    line: 10,
    endLine: 20,
  });

  // Code block must remain completely unchanged.
  const codeBlock = enhanced.blocks.find((block) => block.type === "codeBlock");
  const origCodeBlock = doc.blocks.find((block) => block.type === "codeBlock");
  expect(codeBlock).toEqual(origCodeBlock);
});

test("enhanceMarkdownDocument traverses headings, formatting, footnotes, and route paths without breaking plainText", () => {
  const md = [
    "## Check src/(group)/page.tsx:15",
    "",
    "See **src/ui/Sidebar.tsx:9** and note[^1].",
    "",
    "[^1]: Footnote references `src/ui/ChatHeader.tsx:3` and acme/studio#21.",
  ].join("\n");

  const doc = TextView.parse(md);
  const enhanced = enhanceMarkdownDocument(doc);

  expect(TextView.plainText(enhanced)).toBe(TextView.plainText(doc));

  const links = collectLinks(enhanced);
  expect(links.map((link) => link.text)).toEqual([
    "src/(group)/page.tsx:15",
    "src/ui/Sidebar.tsx:9",
    "src/ui/ChatHeader.tsx:3",
    "acme/studio#21",
  ]);
  expect(classifyMarkdownLinkUrl(links[0]!.url)).toEqual({
    kind: "file",
    path: "src/(group)/page.tsx",
    rawPath: "src/(group)/page.tsx:15",
    line: 15,
  });
});

test("enhanceMarkdownDocument and classifyMarkdownLinkUrl recognize subagent thread and task references", () => {
  const md = [
    "Delegated to `thread_e974b8c3-8677-43df-9f66-cee1d0fa9f6a` (task_99ea7cca-9a34-4bdc-806f-c185d535e33f).",
    "",
    "Also inspect thread_2a3c0702-78e3-43d3-9465-6b5904e4f369 and [Worker B](thread_994a5d7c-b9be-4e5e-9805-92f312a10c1b).",
    "",
    "```text",
    "thread_11111111-2222-3333-4444-555555555555",
    "```",
  ].join("\n");

  const doc = TextView.parse(md);
  const enhanced = enhanceMarkdownDocument(doc);

  expect(TextView.plainText(enhanced)).toBe(TextView.plainText(doc));

  const links = collectLinks(enhanced);
  expect(links.map((link) => link.text)).toEqual([
    "thread_e974b8c3-8677-43df-9f66-cee1d0fa9f6a",
    "task_99ea7cca-9a34-4bdc-806f-c185d535e33f",
    "thread_2a3c0702-78e3-43d3-9465-6b5904e4f369",
    "Worker B",
  ]);
  expect(classifyMarkdownLinkUrl(links[0]!.url)).toEqual({
    kind: "thread",
    threadId: "thread_e974b8c3-8677-43df-9f66-cee1d0fa9f6a",
    label: "thread_e974b8c3-8677-43df-9f66-cee1d0fa9f6a",
  });
  expect(classifyMarkdownLinkUrl(links[1]!.url)).toEqual({
    kind: "task",
    taskId: "task_99ea7cca-9a34-4bdc-806f-c185d535e33f",
    label: "task_99ea7cca-9a34-4bdc-806f-c185d535e33f",
  });
  expect(classifyMarkdownLinkUrl(links[2]!.url)).toEqual({
    kind: "thread",
    threadId: "thread_2a3c0702-78e3-43d3-9465-6b5904e4f369",
    label: "thread_2a3c0702-78e3-43d3-9465-6b5904e4f369",
  });
  expect(classifyMarkdownLinkUrl(links[3]!.url)).toEqual({
    kind: "thread",
    threadId: "thread_994a5d7c-b9be-4e5e-9805-92f312a10c1b",
    label: "thread_994a5d7c-b9be-4e5e-9805-92f312a10c1b",
  });
  expect(classifyMarkdownLinkUrl("conversation://cf15f1a4-0c13-440f-9168-129180721f0e")).toEqual({
    kind: "thread",
    threadId: "cf15f1a4-0c13-440f-9168-129180721f0e",
    label: "cf15f1a4-0c13-440f-9168-129180721f0e",
  });
});

test("classifyMarkdownLinkUrl routes valid /api/attachments/<id> links as attachments and rejects malformed paths", () => {
  expect(
    classifyMarkdownLinkUrl("/api/attachments/att-550e8400-e29b-41d4-a716-446655440000-html"),
  ).toEqual({
    kind: "attachment",
    attachmentId: "att-550e8400-e29b-41d4-a716-446655440000-html",
    url: "/api/attachments/att-550e8400-e29b-41d4-a716-446655440000-html",
  });
  expect(classifyMarkdownLinkUrl("/api/attachments/att-123-png")).toEqual({
    kind: "attachment",
    attachmentId: "att-123-png",
    url: "/api/attachments/att-123-png",
  });

  for (const bad of [
    "/api/attachments/../secret",
    "/api/attachments/.bad-id",
    "/api/attachments/att-123-html?token=evil",
    "/api/attachments/att-123-html#section",
    "/api/attachments/att-123-html/extra",
    "/api/attachments/",
    "/api/attachments",
  ]) {
    expect(classifyMarkdownLinkUrl(bad)).toBeNull();
  }
});
