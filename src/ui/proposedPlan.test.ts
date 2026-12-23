import { expect, test } from "nsh/test";

import {
  buildCollapsedProposedPlanPreviewMarkdown,
  buildPlanCitationJumpKey,
  buildProposedPlanMarkdownFilename,
  canCollapseProposedPlan,
  displayedPlanMarkdown,
  EMPTY_FILE_SHA256,
  isPlanModeTurn,
  isWorkspaceFileNotFoundError,
  normalizePlanMarkdownForExport,
  planCodeFenceOpenAfterLine,
  proposedPlanStatusMeta,
  proposedPlanTitle,
  proposedPlanTitleMarkdown,
  splitAssistantMessagePlanSegments,
  validatePlanSavePath,
} from "./proposedPlan";

test("isPlanModeTurn uses authoritative run mode and avoids retroactively promoting default turns", () => {
  expect(isPlanModeTurn({ runId: "run-1" }, { interactionMode: "plan" }, "default")).toBe(true);
  expect(isPlanModeTurn({ runId: "run-1" }, { interactionMode: "default" }, "plan")).toBe(false);
  expect(isPlanModeTurn({ runId: "run-1" }, undefined, "plan")).toBe(false);
  expect(isPlanModeTurn({ runId: null }, undefined, "plan")).toBe(true);
  expect(isPlanModeTurn({ runId: null }, undefined, "default")).toBe(false);
});

test("splitAssistantMessagePlanSegments requires plan mode and standalone tags outside code fences", () => {
  const planText = [
    "Intro note.",
    "",
    "<proposed_plan>",
    "# Migrate Queue",
    "",
    "- Step 1",
    "- Step 2",
    "</proposed_plan>",
    "",
    "Outro note.",
  ].join("\n");

  // Default mode never parses <proposed_plan> tags.
  expect(
    splitAssistantMessagePlanSegments(planText, { isPlanMode: false, streaming: false }),
  ).toEqual([{ kind: "markdown", text: planText }]);

  // Ordinary Markdown in plan mode is never misclassified as a proposed plan.
  const ordinaryMarkdown = "# Plan\n\n1. Inspect files\n2. Write patch\n\nSummary\n- Done";
  expect(
    splitAssistantMessagePlanSegments(ordinaryMarkdown, { isPlanMode: true, streaming: false }),
  ).toEqual([{ kind: "markdown", text: ordinaryMarkdown }]);

  // Inline tag mentions stay literal Markdown.
  const inlineMention = "When presenting a plan, wrap it in `<proposed_plan>` and `</proposed_plan>`.";
  expect(
    splitAssistantMessagePlanSegments(inlineMention, { isPlanMode: true, streaming: false }),
  ).toEqual([{ kind: "markdown", text: inlineMention }]);

  // Tags inside fenced code blocks stay literal Markdown.
  const fencedExample = [
    "Example:",
    "```xml",
    "<proposed_plan>",
    "# Not a real plan",
    "</proposed_plan>",
    "```",
  ].join("\n");
  expect(
    splitAssistantMessagePlanSegments(fencedExample, { isPlanMode: true, streaming: false }),
  ).toEqual([{ kind: "markdown", text: fencedExample }]);

  // Valid plan mode block splits into markdown + proposed_plan + markdown.
  const parsed = splitAssistantMessagePlanSegments(planText, {
    isPlanMode: true,
    streaming: false,
  });
  expect(parsed).toEqual([
    { kind: "markdown", text: "Intro note.\n" },
    {
      kind: "proposed_plan",
      planIndex: 0,
      planMarkdown: "# Migrate Queue\n\n- Step 1\n- Step 2",
      closed: true,
      streaming: false,
      status: "active",
    },
    { kind: "markdown", text: "\nOutro note." },
  ]);
});

test("splitAssistantMessagePlanSegments handles streaming, nested fences, empty, unclosed, and multiple plans", () => {
  // Streaming unclosed block renders as draft.
  const streamingOpen = "Working:\n<proposed_plan>\n# Live Plan\n\n- Drafting step 1";
  expect(
    splitAssistantMessagePlanSegments(streamingOpen, { isPlanMode: true, streaming: true }),
  ).toEqual([
    { kind: "markdown", text: "Working:" },
    {
      kind: "proposed_plan",
      planIndex: 0,
      planMarkdown: "# Live Plan\n\n- Drafting step 1",
      closed: false,
      streaming: true,
      status: "draft",
    },
  ]);

  // Completed unclosed tag stays literal Markdown.
  expect(
    splitAssistantMessagePlanSegments(streamingOpen, { isPlanMode: true, streaming: false }),
  ).toEqual([{ kind: "markdown", text: streamingOpen }]);

  // Completed empty tag stays literal Markdown.
  const emptyClosed = "<proposed_plan>\n   \n</proposed_plan>";
  expect(
    splitAssistantMessagePlanSegments(emptyClosed, { isPlanMode: true, streaming: false }),
  ).toEqual([{ kind: "markdown", text: emptyClosed }]);

  // Streaming empty tag shows empty draft card.
  expect(
    splitAssistantMessagePlanSegments(emptyClosed, { isPlanMode: true, streaming: true }),
  ).toEqual([
    {
      kind: "proposed_plan",
      planIndex: 0,
      planMarkdown: "",
      closed: true,
      streaming: true,
      status: "draft",
    },
  ]);

  // Nested closing tag inside a fenced code block does not close the plan early.
  const nestedFence = [
    "<proposed_plan>",
    "# Nested Example",
    "```xml",
    "</proposed_plan>",
    "```",
    "- Still inside plan",
    "</proposed_plan>",
  ].join("\n");
  expect(
    splitAssistantMessagePlanSegments(nestedFence, { isPlanMode: true, streaming: false }),
  ).toEqual([
    {
      kind: "proposed_plan",
      planIndex: 0,
      planMarkdown: "# Nested Example\n```xml\n</proposed_plan>\n```\n- Still inside plan",
      closed: true,
      streaming: false,
      status: "active",
    },
  ]);

  // Multiple plans preserve planIndex order.
  const multi = "<proposed_plan>\n# One\n</proposed_plan>\nBetween\n<proposed_plan>\n# Two\n</proposed_plan>";
  const multiSegs = splitAssistantMessagePlanSegments(multi, {
    isPlanMode: true,
    streaming: false,
  });
  expect(multiSegs.map((s) => (s.kind === "proposed_plan" ? s.planIndex : s.kind))).toEqual([
    0,
    "markdown",
    1,
  ]);
});

test("proposedPlanTitle and displayedPlanMarkdown decode entities, skip code fences, and strip title + summary", () => {
  expect(proposedPlanTitle("```bash\n# Not Title\n```\n\n## Real Plan Title\n")).toBe(
    "Real Plan Title",
  );
  expect(proposedPlanTitle("```bash\n# Unclosed fence\n")).toBeNull();
  expect(proposedPlanTitle("\t# Indented code\n\n## Indented Winner")).toBe("Indented Winner");
  expect(proposedPlanTitle("# Fix \\*.ts &amp; `a*b` in **R&amp;D**")).toBe(
    "Fix *.ts & a*b in R&D",
  );
  expect(proposedPlanTitle("# &#32;")).toBeNull();
  expect(proposedPlanTitleMarkdown("# **Bold** Title\n\nBody")).toBe("**Bold** Title");

  const withSummary = "# Ship B33\n\n## Summary\n\n- Step A\n- Step B\n";
  expect(displayedPlanMarkdown(withSummary).markdown).toBe("- Step A\n- Step B");

  const withSetextSummary = "# Ship B33\n\nSummary\n---\n\nBody line";
  expect(displayedPlanMarkdown(withSetextSummary).markdown).toBe("Body line");

  const withBomAndCr = "\uFEFF# CR Plan\r- One\r- Two";
  expect(proposedPlanTitle(withBomAndCr)).toBe("CR Plan");
  expect(displayedPlanMarkdown(withBomAndCr).markdown).toBe("- One\n- Two");
});

test("collapse detection, preview truncation, closing fence repair, and export filename", () => {
  const bareCrLong = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join(
    "\r",
  );
  expect(canCollapseProposedPlan(bareCrLong)).toBe(true);
  const preview = buildCollapsedProposedPlanPreviewMarkdown(bareCrLong, { maxLines: 10 });
  expect(preview).toContain("- Step 10");
  expect(preview).not.toContain("- Step 11");
  expect(preview.endsWith("\n\n...")).toBe(true);

  const fencedLong = [
    "# Code Plan",
    "```ts",
    ...Array.from({ length: 14 }, (_, i) => `const line${i} = ${i};`),
    "```",
  ].join("\n");
  expect(planCodeFenceOpenAfterLine(fencedLong, 4)).toBe("```");
  const fencedPreview = buildCollapsedProposedPlanPreviewMarkdown(fencedLong, { maxLines: 5 });
  expect(fencedPreview).toContain("```\n\n...");

  expect(buildProposedPlanMarkdownFilename("# Fix Auth (v2)!")).toBe("fix-auth-v2.md");
  expect(buildProposedPlanMarkdownFilename("# 计划卡片实现")).toBe("计划卡片实现.md");
  expect(buildProposedPlanMarkdownFilename("# CON")).toBe("con-plan.md");
  expect(buildProposedPlanMarkdownFilename("No heading")).toBe("plan.md");
  expect(normalizePlanMarkdownForExport("# Plan\r\n- A   \r\n\r\n")).toBe("# Plan\n- A\n");
  expect(EMPTY_FILE_SHA256).toBe(
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("validatePlanSavePath, not-found detection, status meta, and citation jump key", () => {
  expect(validatePlanSavePath("docs/plans/b33.md")).toEqual({
    valid: true,
    normalizedPath: "docs/plans/b33.md",
  });
  expect(validatePlanSavePath("./plans//b33.md")).toEqual({
    valid: true,
    normalizedPath: "plans/b33.md",
  });
  expect(validatePlanSavePath("   ").valid).toBe(false);
  expect(validatePlanSavePath("/etc/passwd").valid).toBe(false);
  expect(validatePlanSavePath("C:\\plan.md").valid).toBe(false);
  expect(validatePlanSavePath("../outside.md").valid).toBe(false);
  expect(validatePlanSavePath("plans/").valid).toBe(false);
  expect(validatePlanSavePath("a\0b.md").valid).toBe(false);

  expect(isWorkspaceFileNotFoundError({ status: 404, message: "not found" })).toBe(true);
  expect(isWorkspaceFileNotFoundError(new Error("failed to stat foo.md: No such file"))).toBe(true);
  expect(isWorkspaceFileNotFoundError({ status: 403, message: "forbidden" })).toBe(false);
  expect(isWorkspaceFileNotFoundError({ status: 400, message: "symlink not found" })).toBe(false);
  expect(isWorkspaceFileNotFoundError({ status: 500, message: "not found in cache" })).toBe(false);
  expect(isWorkspaceFileNotFoundError(new Error("network offline"))).toBe(false);

  expect(proposedPlanStatusMeta("draft")).toEqual({ label: "Draft", tone: "info" });
  expect(proposedPlanStatusMeta("active")).toEqual({ label: "Active", tone: "accent" });
  expect(proposedPlanStatusMeta("completed")).toEqual({ label: "Completed", tone: "success" });
  expect(proposedPlanStatusMeta("superseded")).toEqual({ label: "Superseded", tone: "neutral" });

  expect(
    buildPlanCitationJumpKey(
      {
        citation: {
          version: 1,
          environmentId: "env-1",
          threadId: "t-1",
          messageId: "m-1",
          text: "Step 1",
          start: 0,
          end: 6,
          prefix: "",
          suffix: "",
        },
        activation: 3,
      },
      "env-1",
      "t-1",
      "m-1",
    ),
  ).toBe("env-1:t-1:m-1:3");
  expect(
    buildPlanCitationJumpKey(
      {
        citation: {
          version: 1,
          environmentId: "env-1",
          threadId: "t-1",
          messageId: "m-2",
          text: "Step 1",
          start: 0,
          end: 6,
          prefix: "",
          suffix: "",
        },
        activation: 1,
      },
      "env-1",
      "t-1",
      "m-1",
    ),
  ).toBeNull();
});
