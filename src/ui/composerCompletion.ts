import type {
  RunRecord,
  ThreadGoal,
  ThreadGoalStatus,
  ThreadHandoffStatus,
  ThreadShell,
} from "../contracts";
import type { SelectionRange } from "./composerDraftState";
import { parseSideChatCommand, resolveSideChatDisabledReason } from "./sideChat";

export { parseSideChatCommand };

export type ComposerCompletionTriggerKind = "path" | "slash-command";
export type SlashCompletionMode = "command" | "goal-arg";
export type ComposerSlashCommandId =
  | "goal"
  | "goal-pause"
  | "goal-resume"
  | "goal-clear"
  | "compact"
  | "side"
  | "btw";

export interface PathCompletionTrigger {
  kind: "path";
  query: string;
  rangeStart: number;
  rangeEnd: number;
}

export interface SlashCompletionTrigger {
  kind: "slash-command";
  mode: SlashCompletionMode;
  query: string;
  rangeStart: number;
  rangeEnd: number;
  textAfterCursor: string;
}

export type ComposerCompletionTrigger = PathCompletionTrigger | SlashCompletionTrigger;

export interface ComposerSlashCommandItem {
  id: ComposerSlashCommandId;
  command: string;
  label: string;
  description: string;
  insertText: string;
  icon: "target" | "minimize2" | "messageSquare";
  scopeHint?: string;
  disabled?: boolean;
}

export interface SlashCommandScopeContext {
  thread: (Pick<
    ThreadShell,
    "status" | "activeRunId" | "pendingRequestCount" | "archivedAt" | "handoff" | "goal"
  > &
    Partial<Pick<ThreadShell, "sideChat" | "lineage">>) | null;
  runs: ReadonlyArray<Pick<RunRecord, "status">>;
  attachmentCount: number;
  hasPendingQuote: boolean;
  effectiveRunningMode: "steer" | "queue";
  sideChatAvailable?: boolean;
  sideChatDisabledReason?: string | null;
}

export interface ApplyCompletionResult {
  text: string;
  cursor: number;
}

const WHITESPACE_RE = /\s/;
const SCRIPT_PUNCTUATION_RE = /[，。！？、；：（）「」『』【】《》〈〉“”‘’]/u;
const LINE_REFERENCE_RE = /[^:]:\d+(?:-\d+)?[^\w/\\]*$/u;
const GOAL_ARG_BEFORE_CURSOR_RE = /^(\s*)\/goal\s+([a-z]*)$/i;
const ASCII_LETTERS_RE = /^[a-z]*$/i;

const LOCKED_HANDOFF_STATUSES: ReadonlySet<ThreadHandoffStatus> = new Set([
  "offered",
  "transferring",
  "released",
]);

function clampCursor(text: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return text.length;
  return Math.max(0, Math.min(text.length, Math.floor(cursor)));
}

function isTokenBoundaryChar(char: string): boolean {
  return WHITESPACE_RE.test(char) || SCRIPT_PUNCTUATION_RE.test(char);
}

/**
 * Matches upstream `isPathWord`: a second `/` or `\` anywhere in the
 * whitespace-delimited word means the user is typing a path such as `/src/a.ts`.
 */
function isPathWord(text: string, wordStart: number, cursor: number): boolean {
  let wordEnd = cursor;
  while (wordEnd < text.length && !WHITESPACE_RE.test(text[wordEnd] ?? "")) {
    wordEnd += 1;
  }
  return /[/\\]/.test(text.slice(wordStart + 1, wordEnd));
}

function isLineReferenceQuery(query: string): boolean {
  return LINE_REFERENCE_RE.test(query);
}

function isWhitespaceAt(text: string, index: number): boolean {
  return index >= 0 && index < text.length && WHITESPACE_RE.test(text[index] ?? "");
}

/**
 * Detects an active `@` file mention or `/` executable command trigger at the
 * current caret position. Returns `null` when a non-empty text range is selected.
 */
export function detectComposerCompletionTrigger(
  text: string,
  cursorInput: number,
  selection?: SelectionRange | null,
): ComposerCompletionTrigger | null {
  if (selection !== undefined && selection !== null && selection.start !== selection.end) {
    return null;
  }
  const cursor = clampCursor(text, cursorInput);
  const beforeCursor = text.slice(0, cursor);

  // Check `/goal <subcommand>` argument completion first (only when at prompt start
  // and no extra objective text follows the argument word).
  const goalArgMatch = GOAL_ARG_BEFORE_CURSOR_RE.exec(beforeCursor);
  if (goalArgMatch !== null) {
    const leadingWs = goalArgMatch[1] ?? "";
    const argQuery = goalArgMatch[2] ?? "";
    let wordEnd = cursor;
    while (wordEnd < text.length && !WHITESPACE_RE.test(text[wordEnd] ?? "")) {
      wordEnd += 1;
    }
    const restOfWord = text.slice(cursor, wordEnd);
    const afterWord = text.slice(wordEnd);
    if (ASCII_LETTERS_RE.test(restOfWord) && afterWord.trim() === "") {
      return {
        kind: "slash-command",
        mode: "goal-arg",
        query: argQuery,
        rangeStart: leadingWs.length,
        rangeEnd: wordEnd,
        textAfterCursor: afterWord,
      };
    }
    return null;
  }

  // Scan back to the start of the current whitespace-delimited token for `/` commands.
  let wsTokenStart = cursor;
  while (wsTokenStart > 0 && !isWhitespaceAt(text, wsTokenStart - 1)) {
    wsTokenStart -= 1;
  }
  const wsToken = text.slice(wsTokenStart, cursor);
  if (wsToken.startsWith("/")) {
    if (isPathWord(text, wsTokenStart, cursor)) return null;
    if (text.slice(0, wsTokenStart).trim() !== "") return null;
    return {
      kind: "slash-command",
      mode: "command",
      query: wsToken.slice(1),
      rangeStart: wsTokenStart,
      rangeEnd: cursor,
      textAfterCursor: text.slice(cursor),
    };
  }

  // Scan back to whitespace or full-width punctuation for `@` file mentions.
  let mentionTokenStart = cursor;
  while (mentionTokenStart > 0 && !isTokenBoundaryChar(text[mentionTokenStart - 1] ?? "")) {
    mentionTokenStart -= 1;
  }
  const mentionToken = text.slice(mentionTokenStart, cursor);
  if (mentionToken.startsWith("@")) {
    const query = mentionToken.slice(1);
    if (query.includes("@") || isLineReferenceQuery(query)) return null;
    return {
      kind: "path",
      query,
      rangeStart: mentionTokenStart,
      rangeEnd: cursor,
    };
  }

  return null;
}

/**
 * Matches upstream `extendReplacementRangeForTrailingSpace`: swallows one space
 * immediately after `rangeEnd` when `replacement` already ends with a space.
 */
export function extendReplacementRangeForTrailingSpace(
  text: string,
  rangeEnd: number,
  replacement: string,
): number {
  if (!replacement.endsWith(" ")) return rangeEnd;
  return text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
}

/**
 * Replaces `[trigger.rangeStart, adjustedEnd)` with `insertText` while preserving
 * both the leading and trailing draft text.
 */
export function applyComposerCompletion(
  text: string,
  trigger: Pick<ComposerCompletionTrigger, "rangeStart" | "rangeEnd">,
  insertText: string,
): ApplyCompletionResult {
  const safeStart = Math.max(0, Math.min(text.length, trigger.rangeStart));
  const rawEnd = Math.max(safeStart, Math.min(text.length, trigger.rangeEnd));
  const safeEnd = extendReplacementRangeForTrailingSpace(text, rawEnd, insertText);
  const nextText = `${text.slice(0, safeStart)}${insertText}${text.slice(safeEnd)}`;
  return {
    text: nextText,
    cursor: safeStart + insertText.length,
  };
}

/**
 * Infers the post-edit caret position when `onChange` arrives before
 * `onSelectionChange` (or in headless tests that only emit `onChange`).
 */
export function inferCursorAfterTextChange(
  prevText: string,
  nextText: string,
  prevSelection: SelectionRange | null,
): number {
  if (prevText === nextText) {
    return clampCursor(nextText, prevSelection?.end ?? nextText.length);
  }
  // Prefer a single contiguous insertion/deletion right at the previous collapsed
  // caret (handles repeated characters and leading spaces such as typing " @g" before " world").
  if (prevSelection !== null && prevSelection.start === prevSelection.end) {
    const delta = nextText.length - prevText.length;
    const prevCaret = clampCursor(prevText, prevSelection.start);
    const candidate = clampCursor(nextText, prevCaret + delta);
    if (
      delta > 0 &&
      prevText.slice(0, prevCaret) === nextText.slice(0, prevCaret) &&
      prevText.slice(prevCaret) === nextText.slice(candidate)
    ) {
      return candidate;
    }
    if (
      delta < 0 &&
      prevText.slice(0, candidate) === nextText.slice(0, candidate) &&
      prevText.slice(prevCaret) === nextText.slice(candidate)
    ) {
      return candidate;
    }
  }

  const minLen = Math.min(prevText.length, nextText.length);
  let prefix = 0;
  while (prefix < minLen && prevText[prefix] === nextText[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return nextText.length - suffix;
}

function formatGoalStatusDescription(goal: ThreadGoal | undefined): string {
  if (goal === undefined) {
    return "Set a goal objective (or send bare /goal for status)";
  }
  const statusLabel: Record<ThreadGoalStatus, string> = {
    active: `active, ${goal.iterations} iterations`,
    paused: "paused",
    completed: "completed",
    cancelled: "cancelled",
  };
  return `Set a new goal (current: ${statusLabel[goal.status]})`;
}

function scoreMatch(value: string, query: string): number | null {
  if (value === query) return 0;
  if (value.startsWith(query)) return 2;
  const boundaryIdx = value.indexOf(query);
  if (boundaryIdx > 0 && /[\s\-_/]/.test(value[boundaryIdx - 1] ?? "")) {
    return 4;
  }
  if (boundaryIdx !== -1) return 6;
  return null;
}

/**
 * Returns only real, backend-executable `/goal` and `/compact` commands allowed
 * in the current thread scope and composer state (matching `cgear-core`
 * `orchestrator.rs` rules verbatim).
 */
export function getAvailableSlashCommands(
  context: SlashCommandScopeContext,
  trigger: SlashCompletionTrigger,
): ComposerSlashCommandItem[] {
  const { thread, runs, attachmentCount, hasPendingQuote, effectiveRunningMode } = context;
  if (thread === null) return [];
  if (thread.archivedAt !== null) return [];
  if (thread.handoff !== undefined && LOCKED_HANDOFF_STATUSES.has(thread.handoff.status)) {
    return [];
  }
  // `orchestrator.rs` skips slash parsing when attachments are present, and
  // `ChatComposer` prepends `> ...` when a quote is active.
  if (attachmentCount > 0 || hasPendingQuote) return [];

  const isRunning = thread.status === "running" || thread.status === "waiting_approval";
  const hasQueuedOrRunningRun = runs.some(
    (run) => run.status === "running" || run.status === "queued",
  );
  // While running in steer mode, sending dispatches `runSteer`, which does not
  // execute `/goal` commands and is rejected by the backend for slash commands.
  const canExecuteGoal = !(isRunning && effectiveRunningMode === "steer");
  const canCompact =
    !isRunning &&
    thread.activeRunId === null &&
    thread.pendingRequestCount === 0 &&
    !hasQueuedOrRunningRun;

  const goal = thread.goal;
  const goalSubcommands: ComposerSlashCommandItem[] = [];
  const hasGoalArgTrailingText =
    trigger.mode === "goal-arg" && trigger.textAfterCursor.trim() !== "";

  if (canExecuteGoal && !hasGoalArgTrailingText) {
    if (goal?.status === "active") {
      goalSubcommands.push(
        {
          id: "goal-pause",
          command: "goal pause",
          label: "/goal pause",
          description: "Pause the active goal",
          insertText: "/goal pause",
          icon: "target",
          scopeHint: "Active",
        },
        {
          id: "goal-clear",
          command: "goal clear",
          label: "/goal clear",
          description: "Clear the active goal",
          insertText: "/goal clear",
          icon: "target",
          scopeHint: "Active",
        },
      );
    } else if (goal?.status === "paused") {
      goalSubcommands.push(
        {
          id: "goal-resume",
          command: "goal resume",
          label: "/goal resume",
          description: "Resume the paused goal",
          insertText: "/goal resume",
          icon: "target",
          scopeHint: "Paused",
        },
        {
          id: "goal-clear",
          command: "goal clear",
          label: "/goal clear",
          description: "Clear the paused goal",
          insertText: "/goal clear",
          icon: "target",
          scopeHint: "Paused",
        },
      );
    } else if (goal?.status === "completed" || goal?.status === "cancelled") {
      goalSubcommands.push({
        id: "goal-clear",
        command: "goal clear",
        label: "/goal clear",
        description: `Clear the ${goal.status} goal`,
        insertText: "/goal clear",
        icon: "target",
        scopeHint: goal.status === "completed" ? "Done" : "Cancelled",
      });
    }
  }

  if (trigger.mode === "goal-arg") {
    const argQuery = trigger.query.trim().toLowerCase();
    if (argQuery === "") return goalSubcommands;
    return goalSubcommands
      .map((item, order) => {
        const argName = item.command.slice("goal ".length).toLowerCase();
        const score = scoreMatch(argName, argQuery);
        return score === null ? null : { item, score, order };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .sort((a, b) => a.score - b.score || a.order - b.order)
      .map((entry) => entry.item);
  }

  const catalog: ComposerSlashCommandItem[] = [];
  const inferredSideChatDisabled =
    context.sideChatDisabledReason !== undefined
      ? context.sideChatDisabledReason
      : thread.lineage !== undefined || thread.sideChat !== undefined
        ? resolveSideChatDisabledReason({
            sideChat: thread.sideChat,
            lineage: thread.lineage ?? {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: "",
            },
            archivedAt: thread.archivedAt,
          })
        : null;
  const showSideChatCommands =
    context.sideChatAvailable === true ||
    (context.sideChatAvailable === undefined && inferredSideChatDisabled === null);
  if (showSideChatCommands) {
    const isDisabled = inferredSideChatDisabled !== null;
    catalog.push(
      {
        id: "side",
        command: "side",
        label: "/side",
        description:
          inferredSideChatDisabled ?? "Start a side chat beside this thread",
        insertText: "/side ",
        icon: "messageSquare",
        scopeHint: isDisabled ? undefined : "Local",
        ...(isDisabled ? { disabled: true } : {}),
      },
      {
        id: "btw",
        command: "btw",
        label: "/btw",
        description:
          inferredSideChatDisabled ??
          "Alias for /side — ask a quick side question",
        insertText: "/btw ",
        icon: "messageSquare",
        scopeHint: isDisabled ? undefined : "Local",
        ...(isDisabled ? { disabled: true } : {}),
      },
    );
  }
  if (canExecuteGoal) {
    catalog.push({
      id: "goal",
      command: "goal",
      label: "/goal",
      description: formatGoalStatusDescription(goal),
      insertText: "/goal ",
      icon: "target",
      scopeHint: goal?.status === "active" ? "Active" : goal?.status === "paused" ? "Paused" : undefined,
    });
  }
  if (canCompact) {
    catalog.push({
      id: "compact",
      command: "compact",
      label: "/compact",
      description: "Compact context (optional summary note)",
      insertText: "/compact ",
      icon: "minimize2",
      scopeHint: "Idle",
    });
  }
  catalog.push(...goalSubcommands);

  const normalizedQuery = trigger.query.trim().replace(/^\/+/, "").toLowerCase();
  if (normalizedQuery === "") return catalog;

  return catalog
    .map((item, order) => {
      const cmdScore = scoreMatch(item.command.toLowerCase(), normalizedQuery);
      const descScore = scoreMatch(item.description.toLowerCase(), normalizedQuery);
      const best =
        cmdScore !== null && descScore !== null
          ? Math.min(cmdScore, descScore + 20)
          : cmdScore !== null
            ? cmdScore
            : descScore !== null
              ? descScore + 20
              : null;
      return best === null ? null : { item, score: best, order };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => a.score - b.score || a.order - b.order)
    .map((entry) => entry.item);
}

export function completionSearchKey(trigger: ComposerCompletionTrigger | null): string | null {
  if (trigger === null) return null;
  if (trigger.kind === "slash-command") {
    return `slash:${trigger.mode}:${trigger.rangeStart}:${trigger.query.trim().toLowerCase()}`;
  }
  return `path:${trigger.rangeStart}:${trigger.query.trim().toLowerCase()}`;
}

export function dismissedCompletionToken(
  text: string,
  cursor: number,
  trigger: ComposerCompletionTrigger | null,
): string | null {
  if (trigger === null) return null;
  return `${text}\0${cursor}\0${trigger.kind}:${trigger.rangeStart}`;
}

/**
 * Matches upstream `resolveComposerMenuActiveItemId`: keeps the highlighted item
 * stable while the search key matches, otherwise falls back to the first item.
 */
export function resolveCompletionActiveIndex(input: {
  items: ReadonlyArray<{ id: string }>;
  highlightedId: string | null;
  currentSearchKey: string | null;
  highlightedSearchKey: string | null;
}): number {
  if (input.items.length === 0) return -1;
  if (
    input.currentSearchKey !== null &&
    input.currentSearchKey === input.highlightedSearchKey &&
    input.highlightedId !== null
  ) {
    const idx = input.items.findIndex((item) => item.id === input.highlightedId);
    if (idx !== -1) return idx;
  }
  return 0;
}

/**
 * Keeps the active menu row inside the scrollable completion viewport when
 * stepping upward or downward with arrow keys.
 */
export function computeCompletionScrollOffset(input: {
  index: number;
  currentOffset: number;
  rowHeight?: number;
  rowGap?: number;
  viewportHeight?: number;
}): number {
  if (input.index < 0) return 0;
  const rowHeight = input.rowHeight ?? 28;
  const rowGap = input.rowGap ?? 2;
  const viewportHeight = input.viewportHeight ?? 176;
  const step = rowHeight + rowGap;
  const rowTop = input.index * step;
  const rowBottom = rowTop + rowHeight;
  if (rowTop < input.currentOffset) {
    return Math.max(0, rowTop);
  }
  if (rowBottom > input.currentOffset + viewportHeight) {
    return Math.max(0, rowBottom - viewportHeight);
  }
  return Math.max(0, input.currentOffset);
}
