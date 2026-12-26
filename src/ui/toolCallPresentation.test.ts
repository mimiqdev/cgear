import { expect, test } from "nsh/test";

import {
  classifyToolCallItem,
  extractRawToolCommand,
  extractReadableToolOutput,
  extractToolCallPaths,
  extractToolCommandPreview,
  formatDisplayFilePath,
  resolveToolCallPresentation,
} from "./toolCallPresentation";

test("multiline heredoc shell command collapses to concise single-line header with line count", () => {
  const script = [
    "node - <<'EOF'",
    'const fs = require("fs");',
    'console.log("line 3");',
    'console.log("line 4");',
    "EOF",
  ].join("\n");

  const presentation = resolveToolCallPresentation({
    toolName: script,
    input: {
      CommandLine: script,
      WaitMsBeforeAsync: 10000,
      toolSummary: "Run live CDP verification",
    },
    status: "completed",
  });

  expect(presentation.label).toBe("Command");
  expect(presentation.detail).toBe("Run live CDP verification");
  expect(presentation.detailMono).toBe(false);
  expect(presentation.lineCountHint).toBe("5 lines");
  expect(presentation.rawCommand).toBe(script);
  expect(presentation.commandLineCount).toBe(5);
  expect(presentation.extraInput).toBeNull();
  expect(classifyToolCallItem({ toolName: script, input: { CommandLine: script } })).toBe("command");
});

test("multiline command without toolSummary shows first line in mono and line count hint", () => {
  const script = "python3 -c '\nimport sqlite3\nprint(1)\n'";
  const presentation = resolveToolCallPresentation({
    toolName: script,
    input: { CommandLine: script, cwd: "/tmp/demo" },
    status: "completed",
  });

  expect(presentation.label).toBe("Command");
  expect(presentation.detail).toBe("python3 -c '");
  expect(presentation.detailMono).toBe(true);
  expect(presentation.lineCountHint).toBe("4 lines");
  expect(presentation.extraInput).toEqual({ cwd: "/tmp/demo" });
  expect(extractToolCommandPreview({ CommandLine: script }, script)).toBe("python3 -c '");
  expect(extractRawToolCommand({ CommandLine: script }, script)).toBe(script);
});

test("single-line bash command preserves standard tool label and has no line count hint", () => {
  const presentation = resolveToolCallPresentation({
    toolName: "bash",
    input: { command: "git status -s" },
    status: "completed",
  });

  expect(presentation.label).toBe("bash");
  expect(presentation.detail).toBe("git status -s");
  expect(presentation.detailMono).toBe(true);
  expect(presentation.lineCountHint).toBeNull();
  expect(presentation.commandLineCount).toBe(1);
});

test("Antigravity file read/edit and MCP tool calls render clean labels and paths", () => {
  const readPres = resolveToolCallPresentation({
    toolName: "File ../../../../../tmp/t3code/apps/web/src/components/chat/WorkLog.tsx",
    input: { Path: "/tmp/t3code/apps/web/src/components/chat/WorkLog.tsx", StartLine: 1, EndLine: 50 },
    status: "completed",
  });
  expect(readPres.label).toBe("Read");
  expect(readPres.detail).toBe("/tmp/t3code/apps/web/src/components/chat/WorkLog.tsx:1-50");
  expect(readPres.detailMono).toBe(true);
  expect(extractToolCallPaths({ Path: "/tmp/t3code/apps/web/src/components/chat/WorkLog.tsx" })).toEqual([
    "/tmp/t3code/apps/web/src/components/chat/WorkLog.tsx",
  ]);

  const editPres = resolveToolCallPresentation({
    toolName: "File src/ui/Timeline.tsx",
    input: { Path: "/repo/src/ui/Timeline.tsx", Edits: [{ Target: "a", Replacement: "b" }] },
    status: "completed",
  });
  expect(editPres.label).toBe("Edit");
  expect(editPres.detail).toBe("/repo/src/ui/Timeline.tsx");

  const mcpPres = resolveToolCallPresentation({
    toolName: "MCP Tool tool_call",
    input: {
      ServerName: "cgear",
      ToolName: "tool_call",
      Arguments: { name: "watch_pull_request", arguments: { url: "https://github.com/a/b/pull/1" } },
    },
    status: "completed",
  });
  expect(mcpPres.label).toBe("MCP · cgear");
  expect(mcpPres.detail).toBe("watch_pull_request");
  expect(mcpPres.detailMono).toBe(true);
});

test("extractReadableToolOutput unwraps command output envelopes and keeps structured JSON objects", () => {
  expect(
    extractReadableToolOutput({
      exit_code: 0,
      output: "line 1\r\nline 2\r\n",
    }),
  ).toBe("line 1\nline 2\n");

  expect(
    extractReadableToolOutput({
      exitCode: 1,
      stdout: "ok\n",
      stderr: "boom\n",
    }),
  ).toBe("ok\n\n[stderr]\nboom");

  expect(
    extractReadableToolOutput({
      tools: [{ name: "watch_pull_request" }],
    }),
  ).toBeNull();
});

test("formatDisplayFilePath strips workspace root and middle-elides deep hash paths preserving filename", () => {
  expect(
    formatDisplayFilePath(
      "/home/mrtoniliu/.t3/projects/mmq-studio/src/ui/Timeline.tsx",
      "/home/mrtoniliu/.t3/projects/mmq-studio",
    ),
  ).toBe("src/ui/Timeline.tsx");

  expect(
    formatDisplayFilePath(
      "/home/mrtoniliu/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/cf15f1a4-0c13-440f-9168-129180721f0e/verify-tool-call-expanded.png",
      "/home/mrtoniliu/.t3/projects/mmq-studio",
    ),
  ).toBe("~/…/verify-tool-call-expanded.png");

  expect(
    formatDisplayFilePath(
      "/tmp/t3code/apps/web/src/components/chat/TimelineWorkEntryRow.tsx",
      "/home/mrtoniliu/.t3/projects/mmq-studio",
    ),
  ).toBe("/…/chat/TimelineWorkEntryRow.tsx");

  const readOnlyPath = resolveToolCallPresentation(
    {
      toolName: "File /home/mrtoniliu/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/cf15f1a4-0c13-440f-9168-129180721f0e/verify-tool-call-expanded.png",
      input: {
        Path: "/home/mrtoniliu/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/cf15f1a4-0c13-440f-9168-129180721f0e/verify-tool-call-expanded.png",
      },
      status: "completed",
    },
    "/home/mrtoniliu/.t3/projects/mmq-studio",
  );
  expect(readOnlyPath.detail).toBe("~/…/verify-tool-call-expanded.png");
  expect(readOnlyPath.hideRedundantInput).toBe(true);
});
