import { expect, test } from "nsh/test";

import type { ThreadGoal, ThreadHandoffRecord, ThreadShell } from "../contracts";
import {
  applyComposerCompletion,
  completionSearchKey,
  computeCompletionScrollOffset,
  detectComposerCompletionTrigger,
  dismissedCompletionToken,
  extendReplacementRangeForTrailingSpace,
  getAvailableSlashCommands,
  inferCursorAfterTextChange,
  resolveCompletionActiveIndex,
  type SlashCommandScopeContext,
} from "./composerCompletion";

function makeThread(
  overrides: Partial<
    Pick<
      ThreadShell,
      "status" | "activeRunId" | "pendingRequestCount" | "archivedAt" | "handoff" | "goal"
    >
  > = {},
) {
  return {
    status: "idle" as const,
    activeRunId: null,
    pendingRequestCount: 0,
    archivedAt: null,
    ...overrides,
  };
}

function makeGoal(status: ThreadGoal["status"], iterations = 2): ThreadGoal {
  return {
    objective: "Finish A28",
    status,
    iterations,
    updatedAt: "2026-12-23T00:00:00Z",
  };
}

function makeHandoff(status: ThreadHandoffRecord["status"]): ThreadHandoffRecord {
  return {
    id: "ho-1",
    threadId: "t-1",
    mode: "conversation-only",
    status,
    sourceEnvironmentId: "env-a",
    targetEnvironmentId: "env-b",
    targetProjectId: "proj-1",
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
  };
}

function makeScope(overrides: Partial<SlashCommandScopeContext> = {}): SlashCommandScopeContext {
  return {
    thread: makeThread(),
    runs: [],
    attachmentCount: 0,
    hasPendingQuote: false,
    effectiveRunningMode: "queue",
    ...overrides,
  };
}

test("detectComposerCompletionTrigger detects / commands and @ mentions at cursor and ignores paths/selections", () => {
  expect(detectComposerCompletionTrigger("/", 1)).toEqual({
    kind: "slash-command",
    mode: "command",
    query: "",
    rangeStart: 0,
    rangeEnd: 1,
    textAfterCursor: "",
  });

  // Leading whitespace and trailing draft text keep slash trigger valid at prompt start.
  expect(detectComposerCompletionTrigger("  /g keep this note", 4)).toEqual({
    kind: "slash-command",
    mode: "command",
    query: "g",
    rangeStart: 2,
    rangeEnd: 4,
    textAfterCursor: " keep this note",
  });

  // Mid-sentence slash is not executable by cgear-core.
  expect(detectComposerCompletionTrigger("please run /goal", 16)).toBeNull();
  // Filesystem paths with a second slash are ignored even when caret precedes it.
  expect(detectComposerCompletionTrigger("/src/index.ts", 4)).toBeNull();
  expect(detectComposerCompletionTrigger("/tmp/", 5)).toBeNull();

  // `/goal` argument completion only fires without extra trailing objective text.
  expect(detectComposerCompletionTrigger("/goal p", 7)).toEqual({
    kind: "slash-command",
    mode: "goal-arg",
    query: "p",
    rangeStart: 0,
    rangeEnd: 7,
    textAfterCursor: "",
  });
  expect(detectComposerCompletionTrigger("/goal ", 6)).toEqual({
    kind: "slash-command",
    mode: "goal-arg",
    query: "",
    rangeStart: 0,
    rangeEnd: 6,
    textAfterCursor: "",
  });
  expect(detectComposerCompletionTrigger("/goal pa ship it", 8)).toBeNull();
  expect(detectComposerCompletionTrigger("/goal fix/bug", 13)).toBeNull();

  // Mid-draft @ mention keeps prefix and suffix; full-width punctuation starts a new mention.
  expect(detectComposerCompletionTrigger("check @pro and review", 10)).toEqual({
    kind: "path",
    query: "pro",
    rangeStart: 6,
    rangeEnd: 10,
  });
  expect(detectComposerCompletionTrigger("请看，@src/ui", 10)).toEqual({
    kind: "path",
    query: "src/ui",
    rangeStart: 3,
    rangeEnd: 10,
  });

  // Line references and non-collapsed selections do not trigger completion.
  expect(detectComposerCompletionTrigger("@ChatComposer.tsx:12-20", 23)).toBeNull();
  expect(detectComposerCompletionTrigger("@pro", 4, { start: 1, end: 4 })).toBeNull();
});

test("applyComposerCompletion inserts at cursor, preserves surrounding draft, and avoids double spaces", () => {
  expect(extendReplacementRangeForTrailingSpace("/g rest", 2, "/goal ")).toBe(3);
  expect(extendReplacementRangeForTrailingSpace("/g.rest", 2, "/goal ")).toBe(2);
  expect(extendReplacementRangeForTrailingSpace("/goal p ", 7, "/goal pause")).toBe(7);

  // Slash command before existing draft swallows one space and keeps the rest.
  const slashTrigger = detectComposerCompletionTrigger("/g keep my objective", 2)!;
  expect(applyComposerCompletion("/g keep my objective", slashTrigger, "/goal ")).toEqual({
    text: "/goal keep my objective",
    cursor: 6,
  });

  // /compact preserves trailing summary note.
  const compactTrigger = detectComposerCompletionTrigger("/c keep auth decisions", 2)!;
  expect(applyComposerCompletion("/c keep auth decisions", compactTrigger, "/compact ")).toEqual({
    text: "/compact keep auth decisions",
    cursor: 9,
  });

  // /goal pause replaces the partial argument without adding a stray trailing space.
  const goalArgTrigger = detectComposerCompletionTrigger("/goal pa", 8)!;
  expect(applyComposerCompletion("/goal pa", goalArgTrigger, "/goal pause")).toEqual({
    text: "/goal pause",
    cursor: 11,
  });

  // Mid-draft @ file mention preserves both prefix and suffix.
  const mentionTrigger = detectComposerCompletionTrigger("check @pro and review", 10)!;
  expect(applyComposerCompletion("check @pro and review", mentionTrigger, "@probe1.txt ")).toEqual({
    text: "check @probe1.txt and review",
    cursor: 18,
  });
});

test("getAvailableSlashCommands exposes only executable /goal and /compact commands for the current scope", () => {
  const slash = (text: string) => {
    const t = detectComposerCompletionTrigger(text, text.length);
    if (t === null || t.kind !== "slash-command") {
      throw new Error(`Expected slash trigger for: ${text}`);
    }
    return t;
  };

  // Idle thread without goal: only /goal and /compact (no fabricated skills or commands).
  expect(getAvailableSlashCommands(makeScope(), slash("/")).map((c) => c.id)).toEqual([
    "goal",
    "compact",
  ]);

  // Active goal: /goal, /compact, /goal pause, /goal clear (no /goal resume).
  expect(
    getAvailableSlashCommands(makeScope({ thread: makeThread({ goal: makeGoal("active") }) }), slash("/")).map(
      (c) => c.id,
    ),
  ).toEqual(["goal", "compact", "goal-pause", "goal-clear"]);

  // Paused goal: /goal, /compact, /goal resume, /goal clear (no /goal pause).
  expect(
    getAvailableSlashCommands(makeScope({ thread: makeThread({ goal: makeGoal("paused") }) }), slash("/")).map(
      (c) => c.id,
    ),
  ).toEqual(["goal", "compact", "goal-resume", "goal-clear"]);

  // Completed goal: /goal, /compact, /goal clear.
  expect(
    getAvailableSlashCommands(
      makeScope({ thread: makeThread({ goal: makeGoal("completed") }) }),
      slash("/"),
    ).map((c) => c.id),
  ).toEqual(["goal", "compact", "goal-clear"]);

  // Argument mode after `/goal `: only matching subcommands; unknown objective word returns [].
  expect(
    getAvailableSlashCommands(
      makeScope({ thread: makeThread({ goal: makeGoal("active") }) }),
      slash("/goal "),
    ).map((c) => c.id),
  ).toEqual(["goal-pause", "goal-clear"]);
  expect(
    getAvailableSlashCommands(
      makeScope({ thread: makeThread({ goal: makeGoal("active") }) }),
      slash("/goal p"),
    ).map((c) => c.id),
  ).toEqual(["goal-pause"]);
  expect(
    getAvailableSlashCommands(
      makeScope({ thread: makeThread({ goal: makeGoal("active") }) }),
      slash("/goal fix"),
    ),
  ).toEqual([]);

  // Running thread in queue mode: /goal works, /compact is hidden.
  expect(
    getAvailableSlashCommands(
      makeScope({
        thread: makeThread({ status: "running", activeRunId: "r-1", goal: makeGoal("active") }),
        effectiveRunningMode: "queue",
      }),
      slash("/"),
    ).map((c) => c.id),
  ).toEqual(["goal", "goal-pause", "goal-clear"]);

  // Running thread in steer mode: composer would dispatch runSteer, so no slash commands are offered.
  expect(
    getAvailableSlashCommands(
      makeScope({
        thread: makeThread({ status: "running", activeRunId: "r-1", goal: makeGoal("active") }),
        effectiveRunningMode: "steer",
      }),
      slash("/"),
    ),
  ).toEqual([]);

  // Pending requests and queued runs block /compact while keeping /goal available.
  expect(
    getAvailableSlashCommands(
      makeScope({ thread: makeThread({ pendingRequestCount: 1 }) }),
      slash("/"),
    ).map((c) => c.id),
  ).toEqual(["goal"]);
  expect(
    getAvailableSlashCommands(makeScope({ runs: [{ status: "queued" }] }), slash("/")).map(
      (c) => c.id,
    ),
  ).toEqual(["goal"]);

  // Attachments, pending quote, archived thread, and locked handoff statuses block all slash commands.
  expect(getAvailableSlashCommands(makeScope({ attachmentCount: 1 }), slash("/"))).toEqual([]);
  expect(getAvailableSlashCommands(makeScope({ hasPendingQuote: true }), slash("/"))).toEqual([]);
  expect(
    getAvailableSlashCommands(
      makeScope({ thread: makeThread({ archivedAt: "2026-12-23T00:00:00Z" }) }),
      slash("/"),
    ),
  ).toEqual([]);
  for (const status of ["offered", "transferring", "released"] as const) {
    expect(
      getAvailableSlashCommands(
        makeScope({ thread: makeThread({ handoff: makeHandoff(status) }) }),
        slash("/"),
      ),
    ).toEqual([]);
  }
  // Adopted / cancelled / failed handoffs stay unlocked.
  for (const status of ["adopted", "cancelled", "failed"] as const) {
    expect(
      getAvailableSlashCommands(
        makeScope({ thread: makeThread({ handoff: makeHandoff(status) }) }),
        slash("/"),
      ).map((c) => c.id),
    ).toEqual(["goal", "compact"]);
  }

  // Ranking favors exact / prefix matches and returns [] for unknown commands.
  expect(getAvailableSlashCommands(makeScope(), slash("/com")).map((c) => c.id)).toEqual([
    "compact",
  ]);
  expect(getAvailableSlashCommands(makeScope(), slash("/unknown"))).toEqual([]);
});

test("inferCursorAfterTextChange tracks mid-draft edits, repeated characters, and full fills", () => {
  // Typing "@g " after "hello " (caret at 6) moves caret to 9 ("hello @g |world").
  expect(inferCursorAfterTextChange("hello world", "hello @g world", { start: 6, end: 6 })).toBe(9);
  // Typing " @g" before " world" (caret at 5) moves caret to 8 ("hello @g| world").
  expect(inferCursorAfterTextChange("hello world", "hello @g world", { start: 5, end: 5 })).toBe(8);
  expect(inferCursorAfterTextChange("hello @ world", "hello  world", { start: 7, end: 7 })).toBe(6);
  expect(inferCursorAfterTextChange("old draft", "@probe", { start: 9, end: 9 })).toBe(6);
  expect(inferCursorAfterTextChange("aaa", "aaaa", { start: 1, end: 1 })).toBe(2);
  expect(inferCursorAfterTextChange("aaaa", "aaa", { start: 2, end: 2 })).toBe(1);
});

test("resolveCompletionActiveIndex, dismissedCompletionToken, and computeCompletionScrollOffset behave deterministically", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  expect(
    resolveCompletionActiveIndex({
      items,
      highlightedId: "b",
      currentSearchKey: "slash:command:0:",
      highlightedSearchKey: "slash:command:0:",
    }),
  ).toBe(1);
  // Resets to 0 when the search key changes or item disappears.
  expect(
    resolveCompletionActiveIndex({
      items,
      highlightedId: "b",
      currentSearchKey: "slash:command:0:g",
      highlightedSearchKey: "slash:command:0:",
    }),
  ).toBe(0);
  expect(
    resolveCompletionActiveIndex({
      items: [],
      highlightedId: "b",
      currentSearchKey: "slash:command:0:g",
      highlightedSearchKey: "slash:command:0:g",
    }),
  ).toBe(-1);

  const trigger = detectComposerCompletionTrigger("/g", 2)!;
  expect(completionSearchKey(trigger)).toBe("slash:command:0:g");
  expect(dismissedCompletionToken("/g", 2, trigger)).not.toBe(
    dismissedCompletionToken("/g", 1, trigger),
  );

  // Scrolling down reveals row 7; scrolling back up reveals row 0.
  expect(computeCompletionScrollOffset({ index: 7, currentOffset: 0 })).toBe(62);
  expect(computeCompletionScrollOffset({ index: 3, currentOffset: 62 })).toBe(62);
  expect(computeCompletionScrollOffset({ index: 1, currentOffset: 62 })).toBe(30);
  expect(computeCompletionScrollOffset({ index: 0, currentOffset: 30 })).toBe(0);
});
