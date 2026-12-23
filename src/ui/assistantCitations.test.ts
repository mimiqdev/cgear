import { describe, expect, test } from "nsh/test";

import type { TurnItem } from "../contracts";
import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  assistantCitationCommentChanged,
  assistantCitationContextKey,
  assistantCitationLabel,
  assistantCitationToPendingQuote,
  assistantCitationToPlainText,
  assistantCitationsShareSource,
  createAssistantCitationFromMessage,
  createAssistantCitationFromSelection,
  createAssistantTextSelector,
  decodeAssistantCitationSourceTestId,
  encodeAssistantCitationSourceTestId,
  findAssistantCitationText,
  formatAssistantCitationHref,
  isValidAssistantCitation,
  parseAssistantCitationHref,
  pruneCitationsForEnvironment,
  resolveAssistantCitationCommentDismissal,
  resolveAssistantCitationSourceStatus,
  serializeAssistantCitation,
  validateAssistantCitationComment,
  withAssistantCitationComment,
} from "./assistantCitations";

function makeAssistantItem(id: string, threadId: string, text: string): TurnItem {
  return {
    type: "assistant_message",
    id,
    threadId,
    runId: "r-1",
    text,
    streaming: false,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
  };
}

describe("assistantCitations pure logic", () => {
  test("creates selectors with context, handles whitespace normalization, and preserves surrogate pairs", () => {
    const source = `Intro ${"x".repeat(40)} 😀 target   value 😀 ${"y".repeat(40)}`;
    const start = source.indexOf("target");
    const end = start + "target   value".length;
    const selector = createAssistantTextSelector(source, start, end);
    expect(selector).not.toBeNull();
    expect(selector!.text).toBe("target   value");
    expect(selector!.prefix.length).toBeLessThanOrEqual(ASSISTANT_CITATION_CONTEXT_LENGTH);
    expect(selector!.suffix.length).toBeLessThanOrEqual(ASSISTANT_CITATION_CONTEXT_LENGTH);
    expect(selector!.prefix.endsWith("😀 ")).toBe(true);
    expect(selector!.suffix.startsWith(" 😀")).toBe(true);

    // Rejects whitespace-only and empty selections.
    expect(createAssistantTextSelector("   \n\t ", 0, 4)).toBeNull();
    expect(createAssistantTextSelector("hello", 2, 2)).toBeNull();

    // Caps long selections at 8,000 chars instead of 400.
    const longText = `${"a".repeat(500)}😀${"b".repeat(8000)}`;
    const citation = createAssistantCitationFromMessage({
      environmentId: "env-1",
      threadId: "t-1",
      messageId: "a-1",
      messageText: longText,
    });
    expect(citation).not.toBeNull();
    expect(citation!.text.length).toBe(ASSISTANT_CITATION_MAX_TEXT_LENGTH);
    expect(citation!.text.length).toBeGreaterThan(400);
  });

  test("disambiguates repeated excerpts with context and rejects ambiguous ties", () => {
    const text = "alpha target beta ... gamma target delta";
    const secondStart = text.lastIndexOf("target");
    const citation = createAssistantCitationFromSelection({
      environmentId: "env-1",
      threadId: "t-1",
      messageId: "a-1",
      selectedText: "target",
      sourceText: text,
      rawStart: secondStart,
      rawEnd: secondStart + "target".length,
    });
    expect(citation).not.toBeNull();
    expect(citation!.prefix).toContain("gamma ");
    expect(citation!.suffix).toContain(" delta");

    const found = findAssistantCitationText(text, citation!);
    expect(found).toEqual({ start: secondStart, end: secondStart + "target".length });

    // Tie with matching prefix/suffix returns null rather than guessing.
    expect(
      findAssistantCitationText("dup word dup word", {
        text: "word",
        prefix: "dup ",
        suffix: "",
      }),
    ).toBeNull();

    // Single unique occurrence still resolves even if surrounding text shifted.
    expect(
      findAssistantCitationText("shifted unique quote text", {
        text: "unique quote",
        prefix: "old prefix ",
        suffix: " old suffix",
      }),
    ).toEqual({ start: 8, end: 20 });

    // Rendered markdown selection without exact raw match falls back cleanly.
    const renderedFallback = createAssistantCitationFromSelection({
      environmentId: "env-1",
      threadId: "t-1",
      messageId: "a-1",
      selectedText: "Bold phrase here",
      sourceText: "Before **Bold** phrase here after",
    });
    expect(renderedFallback).not.toBeNull();
    expect(renderedFallback!.messageId).toBe("a-1");
    expect(renderedFallback!.text).toBe("Bold phrase here");
  });

  test("serializes and parses cgear-citation hrefs strictly without external URL helpers", () => {
    const base = createAssistantCitationFromMessage({
      environmentId: "env:1/a",
      threadId: "thread:2 (main)",
      messageId: "msg-3!'*",
      messageText: "Line 1\nLine 2 😀 with & ? = symbols",
    })!;
    const withComment = withAssistantCitationComment(base, "  Please double-check this!  ");
    expect(withComment.comment).toBe("Please double-check this!");

    const href = formatAssistantCitationHref(withComment);
    expect(href.startsWith("cgear-citation://v1/")).toBe(true);
    expect(parseAssistantCitationHref(href)).toEqual(withComment);
    expect(serializeAssistantCitation(withComment)).toBe(`[Assistant quote](${href})`);

    // Invalid protocol, hash, duplicate keys, missing keys, bad offsets rejected.
    expect(parseAssistantCitationHref("https://example.com")).toBeNull();
    expect(parseAssistantCitationHref(`${href}#frag`)).toBeNull();
    expect(parseAssistantCitationHref(`${href}&text=dup`)).toBeNull();
    expect(parseAssistantCitationHref("cgear-citation://v1/a/b/c?text=hi&start=abc&end=2&prefix=&suffix=")).toBeNull();
    expect(isValidAssistantCitation({ ...withComment, end: withComment.start })).toBe(false);
    expect(isValidAssistantCitation({ ...withComment, environmentId: "" })).toBe(false);
  });

  test("validates comments, dismissal semantics, labels, and ChatComposer pendingQuote projection", () => {
    const citation = createAssistantCitationFromMessage({
      environmentId: "env-1",
      threadId: "t-1",
      messageId: "a-1",
      messageText: "Quoted answer text.",
    })!;

    expect(assistantCitationToPlainText(citation)).toBe("Quoted answer text.");
    expect(assistantCitationToPendingQuote(citation)).toEqual({
      text: "Quoted answer text.",
      author: "Assistant",
    });

    const commented = withAssistantCitationComment(citation, "Explain why");
    expect(assistantCitationToPlainText(commented)).toBe(
      "Quoted answer text.\nComment: Explain why",
    );
    expect(assistantCitationToPendingQuote(commented)).toEqual({
      text: "Quoted answer text.\nComment: Explain why",
      author: "Assistant",
    });
    expect(assistantCitationLabel(commented)).toBe("Explain why");
    expect(assistantCitationsShareSource(citation, commented)).toBe(true);

    // Clearing comment strips the field.
    const cleared = withAssistantCitationComment(commented, "   ");
    expect(cleared.comment).toBeUndefined();

    // Over-length validation and dismissal decisions.
    const tooLong = "c".repeat(ASSISTANT_CITATION_MAX_COMMENT_LENGTH + 1);
    expect(validateAssistantCitationComment(tooLong).valid).toBe(false);
    expect(validateAssistantCitationComment("ok").valid).toBe(true);
    expect(assistantCitationCommentChanged("  hi ", "hi")).toBe(false);
    expect(assistantCitationCommentChanged("hi!", "hi")).toBe(true);
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "escape-key",
        draft: "changed",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "close" });
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: "changed",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "commit", comment: "changed" });
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: tooLong,
        savedComment: undefined,
      }),
    ).toEqual({ kind: "keep-open" });
  });

  test("encodes source testIDs, isolates contexts, prunes environments, and classifies source status", () => {
    const encoded = encodeAssistantCitationSourceTestId("env:1", "thread/2", "msg:3");
    expect(decodeAssistantCitationSourceTestId(encoded)).toEqual({
      environmentId: "env:1",
      threadId: "thread/2",
      messageId: "msg:3",
    });
    expect(decodeAssistantCitationSourceTestId("random-testid")).toBeNull();
    expect(decodeAssistantCitationSourceTestId("assistant-source:a:b")).toBeNull();

    const keyA = assistantCitationContextKey("env-1", "t-a")!;
    const keyB = assistantCitationContextKey("env-2", "t-b")!;
    const citA = createAssistantCitationFromMessage({
      environmentId: "env-1",
      threadId: "t-a",
      messageId: "a-1",
      messageText: "Alpha reply with **bold** detail.",
    })!;
    const citB = createAssistantCitationFromMessage({
      environmentId: "env-2",
      threadId: "t-b",
      messageId: "b-1",
      messageText: "Beta reply.",
    })!;
    const pruned = pruneCitationsForEnvironment({ [keyA]: citA, [keyB]: citB }, "env-1");
    expect(keyA in pruned).toBe(false);
    expect(pruned[keyB]).toEqual(citB);

    const item = makeAssistantItem("a-1", "t-a", "Alpha reply with **bold** detail.");
    expect(resolveAssistantCitationSourceStatus(citA, [item], false)).toBe("available");
    expect(
      resolveAssistantCitationSourceStatus(citA, [makeAssistantItem("a-1", "t-a", "Edited text")], false),
    ).toBe("changed");
    expect(resolveAssistantCitationSourceStatus(citA, [], true)).toBe("cross-page");
    expect(resolveAssistantCitationSourceStatus(citA, [], false)).toBe("missing");
  });
});
