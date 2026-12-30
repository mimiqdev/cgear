import { expect, test } from "nsh/test";

import {
  assistantCitationChipLabel,
  assistantCitationContextSnippet,
  collectAssistantCitations,
  createAssistantCitationFromMessage,
  extractAssistantCitationPreview,
  findExactCitationUtf16Range,
  formatAssistantCitationsForPrompt,
  formatPromptPreviewWithCitations,
  joinLeadingAssistantCitations,
  serializeAssistantCitation,
  splitLeadingAssistantCitations,
  splitTextWithAssistantCitations,
  withAssistantCitationComment,
} from "./assistantCitations";

const ENV_ID = "env-local";
const THREAD_ID = "thread-1";

function makeCitation(messageId: string, source: string, start: number, end: number, comment?: string) {
  const base = createAssistantCitationFromMessage({
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    messageId,
    messageText: source,
    rawStart: start,
    rawEnd: end,
  });
  if (base === null) throw new Error("expected valid citation");
  return comment === undefined ? base : withAssistantCitationComment(base, comment);
}

test("collectAssistantCitations extracts valid links and ignores code spans and fences", () => {
  const source = "Alpha beta gamma delta epsilon.";
  const first = makeCitation("msg-1", source, 6, 10, "Check this");
  const second = makeCitation("msg-2", source, 17, 22);
  const serializedFirst = serializeAssistantCitation(first);
  const serializedSecond = serializeAssistantCitation(second);

  const text = [
    serializedFirst,
    `Inline code \`${serializedSecond}\` should be ignored.`,
    "```md",
    serializedSecond,
    "```",
    serializedSecond,
  ].join("\n\n");

  const found = collectAssistantCitations(text);
  expect(found.length).toBe(2);
  expect(found[0]?.citation.messageId).toBe("msg-1");
  expect(found[0]?.citation.comment).toBe("Check this");
  expect(found[0]?.source).toBe(serializedFirst);
  expect(found[1]?.citation.messageId).toBe("msg-2");
  expect(found[1]?.source).toBe(serializedSecond);
});

test("collectAssistantCitations skips escaped links and malformed citation hrefs", () => {
  const source = "Hello world from assistant.";
  const valid = makeCitation("msg-1", source, 0, 5);
  const escaped = `\\${serializeAssistantCitation(valid)}`;
  const malformed = "[Assistant quote](cgear-citation://v1/only/two?text=hi)";
  expect(collectAssistantCitations(`${escaped}\n\n${malformed}`)).toEqual([]);
});

test("splitTextWithAssistantCitations marks leading and trailing flags around embeds", () => {
  const source = "First sentence. Second sentence.";
  const first = makeCitation("msg-1", source, 0, 15, "Why?");
  const second = makeCitation("msg-2", source, 16, 32);

  expect(splitTextWithAssistantCitations("")).toEqual([]);
  expect(splitTextWithAssistantCitations("Plain message")).toEqual([
    { kind: "text", text: "Plain message" },
  ]);

  const single = splitTextWithAssistantCitations(serializeAssistantCitation(first));
  expect(single.length).toBe(1);
  expect(single[0]?.kind).toBe("citation");
  if (single[0]?.kind === "citation") {
    expect(single[0].leading).toBe(true);
    expect(single[0].trailing).toBe(true);
    expect(single[0].citation.comment).toBe("Why?");
  }

  const mixed = splitTextWithAssistantCitations(
    `${serializeAssistantCitation(first)}\n\nPlease compare with:\n\n${serializeAssistantCitation(second)}\n\nThanks!`,
  );
  expect(mixed.map((segment) => segment.kind)).toEqual(["citation", "text", "citation", "text"]);
  if (mixed[0]?.kind === "citation") {
    expect(mixed[0].leading).toBe(true);
    expect(mixed[0].trailing).toBe(false);
  }
  if (mixed[2]?.kind === "citation") {
    expect(mixed[2].leading).toBe(false);
    expect(mixed[2].trailing).toBe(false);
  }
});

test("formatAssistantCitationsForPrompt prepends unique citations without duplicating existing ones", () => {
  const source = "One two three four five six.";
  const first = makeCitation("msg-1", source, 0, 3);
  const second = makeCitation("msg-2", source, 8, 13);
  const firstLink = serializeAssistantCitation(first);
  const secondLink = serializeAssistantCitation(second);

  const combined = formatAssistantCitationsForPrompt([first, second, first], "Explain both.");
  expect(combined).toBe(`${firstLink}\n\n${secondLink}\n\nExplain both.`);

  const deduped = formatAssistantCitationsForPrompt([first, second], `${firstLink}\n\nFollow up`);
  expect(deduped).toBe(`${secondLink}\n\n${firstLink}\n\nFollow up`);

  expect(formatAssistantCitationsForPrompt([first], "")).toBe(firstLink);
  expect(formatAssistantCitationsForPrompt([], "Body")).toBe("Body");
});

test("findExactCitationUtf16Range returns exact UTF-16 indices across whitespace differences", () => {
  const plain = "Intro\n\nTarget   phrase\nwith newline.\n\nOutro.";
  const range = findExactCitationUtf16Range(plain, {
    text: "Target phrase with newline.",
    prefix: "Intro ",
    suffix: " Outro.",
    start: 0,
    end: 1,
  });
  expect(range).not.toBeNull();
  expect(plain.slice(range!.start, range!.end)).toBe("Target   phrase\nwith newline.");

  const exactFast = findExactCitationUtf16Range(plain, {
    text: "Outro.",
    prefix: "",
    suffix: "",
    start: plain.indexOf("Outro."),
    end: plain.indexOf("Outro.") + "Outro.".length,
  });
  expect(exactFast).toEqual({
    start: plain.indexOf("Outro."),
    end: plain.indexOf("Outro.") + "Outro.".length,
  });

  // Ambiguous duplicate without disambiguating context returns null.
  expect(
    findExactCitationUtf16Range("repeat here and repeat there", {
      text: "repeat",
      prefix: "",
      suffix: "",
      start: 0,
      end: 1,
    }),
  ).toBeNull();

  // Context disambiguates the duplicate occurrence.
  const disambiguated = findExactCitationUtf16Range("repeat here and repeat there", {
    text: "repeat",
    prefix: "and ",
    suffix: " there",
    start: 0,
    end: 1,
  });
  expect(disambiguated).toEqual({ start: 16, end: 22 });
});

test("assistantCitationContextSnippet trims long CJK and ASCII context symmetrically", () => {
  expect(assistantCitationContextSnippet("", "prefix")).toBe("");
  expect(assistantCitationContextSnippet("short ", "prefix", 20)).toBe("short ");

  const longCjkPrefix = "你方便的话请确认一下当前方案，我直接新建 Issue 并派 ";
  const trimmedPrefix = assistantCitationContextSnippet(longCjkPrefix, "prefix", 20);
  expect(trimmedPrefix.endsWith("并派 ")).toBe(true);
  expect(trimmedPrefix).not.toContain("你方便");
  expect(trimmedPrefix.length).toBeLessThan(longCjkPrefix.length);

  const longCjkSuffix = " 来处理这个消息气泡里引用卡片溢出和右边缘截断的问题。";
  const trimmedSuffix = assistantCitationContextSnippet(longCjkSuffix, "suffix", 20);
  expect(trimmedSuffix.startsWith(" 来处理")).toBe(true);
  expect(trimmedSuffix).not.toContain("截断的问题");
  expect(trimmedSuffix.length).toBeLessThan(longCjkSuffix.length);

  // Surrogate pairs (emoji) are preserved intact.
  const emojiPrefix = "前缀🚀测试🔥内容 ";
  const emojiTrimmed = assistantCitationContextSnippet(emojiPrefix, "prefix", 10);
  expect(() => encodeURIComponent(emojiTrimmed)).not.toThrow();
});

test("queued/stashed citation preview helpers strip raw cgear-citation links and keep concise labels", () => {
  const source = "我们可以在 PR 中顺便把这些缺角边框也统一起来。";
  const commented = makeCitation("msg-10", source, 0, source.length, "顺手改完合并吧");
  const uncommented = makeCitation("msg-11", "Second quoted snippet here", 0, 26);

  const singlePrompt = `${serializeAssistantCitation(commented)}\n\n好的，开始吧`;
  const singlePreview = extractAssistantCitationPreview(singlePrompt);
  expect(singlePreview.citations.length).toBe(1);
  expect(assistantCitationChipLabel(singlePreview.citations[0]!)).toBe("顺手改完合并吧");
  expect(singlePreview.text).toBe("好的，开始吧");

  const multiPrompt = `${serializeAssistantCitation(commented)}\n\n${serializeAssistantCitation(uncommented)}\n\n请一起处理`;
  const multiPreview = extractAssistantCitationPreview(multiPrompt);
  expect(multiPreview.citations.length).toBe(2);
  expect(assistantCitationChipLabel(multiPreview.citations[1]!)).toBe("Second quoted snippet here");
  expect(multiPreview.text).toBe("请一起处理");

  const summary = formatPromptPreviewWithCitations(multiPrompt, 120, "Queued message");
  expect(summary).toBe("❝ 顺手改完合并吧 ❝ Second quoted snippet here 请一起处理");
  expect(summary).not.toContain("cgear-citation://");

  expect(formatPromptPreviewWithCitations("   \n  ", 80, "Empty draft")).toBe("Empty draft");
  expect(formatPromptPreviewWithCitations("Plain queued text", 80, "Queued message")).toBe(
    "Plain queued text",
  );
  const longText = "a".repeat(120);
  expect(formatPromptPreviewWithCitations(longText, 20, "").endsWith("…")).toBe(true);
});

test("splitLeadingAssistantCitations preserves leading citations cleanly across inline edits", () => {
  const source = "Alpha beta gamma delta.";
  const first = makeCitation("msg-1", source, 0, 5, "First note");
  const second = makeCitation("msg-2", source, 11, 16);
  const serialized = formatAssistantCitationsForPrompt([first, second], "Original body");

  const split = splitLeadingAssistantCitations(serialized);
  expect(split.canEditBodySeparately).toBe(true);
  expect(split.citations.length).toBe(2);
  expect(split.body).toBe("Original body");

  // Reconstructing after editing the body preserves both serialized citation links verbatim.
  const rebuilt = joinLeadingAssistantCitations(split.rawPrefix, "Updated body");
  expect(rebuilt).toBe(
    `${serializeAssistantCitation(first)}\n\n${serializeAssistantCitation(second)}\n\nUpdated body`,
  );

  // Clearing body text preserves the serialized citations rather than dropping them.
  const keptOnly = joinLeadingAssistantCitations(split.rawPrefix, "");
  expect(keptOnly).toBe(`${serializeAssistantCitation(first)}\n\n${serializeAssistantCitation(second)}`);

  // Mid-text citations fall back to raw editing so citation ordering is never altered.
  const inline = `Before ${serializeAssistantCitation(first)} after`;
  const inlineSplit = splitLeadingAssistantCitations(inline);
  expect(inlineSplit.canEditBodySeparately).toBe(false);
  expect(inlineSplit.citations).toEqual([]);
  expect(inlineSplit.rawPrefix).toBe("");
  expect(inlineSplit.body).toBe(inline);
});

test("splitLeadingAssistantCitations preserves duplicate leading citations and exact separators", () => {
  const source = "Repeated quote target.";
  const first = makeCitation("msg-1", source, 0, 8, "Note A");
  const firstLink = serializeAssistantCitation(first);
  const duplicated = `${firstLink}\n${firstLink}\nOriginal body`;

  const split = splitLeadingAssistantCitations(duplicated);
  expect(split.canEditBodySeparately).toBe(true);
  expect(split.citations.length).toBe(2);
  expect(split.rawPrefix).toBe(`${firstLink}\n${firstLink}\n`);
  expect(split.body).toBe("Original body");

  // Editing the body preserves both identical citations and their original separator verbatim.
  expect(joinLeadingAssistantCitations(split.rawPrefix, "Edited body")).toBe(
    `${firstLink}\n${firstLink}\nEdited body`,
  );
  // Clearing the body trims only the trailing separator and keeps both citations.
  expect(joinLeadingAssistantCitations(split.rawPrefix, "")).toBe(`${firstLink}\n${firstLink}`);
  // Typing a body onto a citation-only message inserts a separator so the link stays valid.
  expect(joinLeadingAssistantCitations(firstLink, "Follow up")).toBe(`${firstLink}\n\nFollow up`);
});

test("collectAssistantCitations and splitLeadingAssistantCitations do not swallow unclosed brackets", () => {
  const source = "Quoted snippet here.";
  const valid = makeCitation("msg-9", source, 0, 6);
  const link = serializeAssistantCitation(valid);

  const multilineUnclosed = `[TODO\n${link}\n\nCheck this`;
  const collected = collectAssistantCitations(multilineUnclosed);
  expect(collected.length).toBe(1);
  expect(collected[0]?.source).toBe(link);
  expect(collected[0]?.start).toBe("[TODO\n".length);

  const split = splitLeadingAssistantCitations(multilineUnclosed);
  expect(split.canEditBodySeparately).toBe(false);
  expect(split.citations).toEqual([]);
  expect(split.rawPrefix).toBe("");
  expect(split.body).toBe(multilineUnclosed);

  const sameLineUnclosed = `[TODO ${link}`;
  const sameLineCollected = collectAssistantCitations(sameLineUnclosed);
  expect(sameLineCollected.length).toBe(1);
  expect(sameLineCollected[0]?.source).toBe(link);
  expect(splitLeadingAssistantCitations(sameLineUnclosed).canEditBodySeparately).toBe(false);
});
