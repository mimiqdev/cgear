import { describe, expect, test } from "nsh/test";

import type { ExternalAgentSessionSummary } from "../contracts";
import {
  filterAgentSessions,
  formatSessionRelativeTime,
  importButtonLabel,
  markSessionsImported,
  pruneSelection,
  selectAllImportable,
  selectedSessionsForImport,
  sessionSelectionKey,
  toggleSessionSelection,
} from "./importSessionsLogic";

const SAMPLE_SESSIONS: ExternalAgentSessionSummary[] = [
  {
    sessionId: "codex-1",
    provider: "codex",
    title: "Refactor auth middleware",
    cwd: "/workspace/cgear",
    updatedAt: "2026-12-25T07:55:00.000Z",
    messageCount: 8,
    sourcePath: "/home/dev/.codex/sessions/codex-1.jsonl",
    alreadyImported: false,
  },
  {
    sessionId: "claude-1",
    provider: "claude",
    title: "Debug websocket reconnect",
    cwd: "/workspace/api",
    updatedAt: "2026-12-25T06:00:00.000Z",
    messageCount: 14,
    sourcePath: "/home/dev/.claude/projects/api/claude-1.jsonl",
    alreadyImported: true,
  },
  {
    sessionId: "agy-1",
    provider: "antigravity",
    title: "Add import dialog UI",
    cwd: "/workspace/cgear",
    updatedAt: "2026-12-24T08:00:00.000Z",
    messageCount: 5,
    sourcePath: "/home/dev/.gemini/antigravity/brain/agy-1/transcript.jsonl",
    alreadyImported: false,
  },
];

describe("importSessionsLogic", () => {
  test("filters by provider and multi-term search query", () => {
    expect(filterAgentSessions(SAMPLE_SESSIONS, "all", "")).toHaveLength(3);
    expect(filterAgentSessions(SAMPLE_SESSIONS, "codex", "").map((s) => s.sessionId)).toEqual([
      "codex-1",
    ]);
    expect(filterAgentSessions(SAMPLE_SESSIONS, "all", "cgear dialog").map((s) => s.sessionId)).toEqual([
      "agy-1",
    ]);
    expect(filterAgentSessions(SAMPLE_SESSIONS, "claude", "cgear")).toEqual([]);
  });

  test("ignores already-imported sessions during individual and bulk selection", () => {
    const afterImportedClick = toggleSessionSelection(new Set(), SAMPLE_SESSIONS[1]!);
    expect(afterImportedClick.size).toBe(0);

    const selected = toggleSessionSelection(new Set(), SAMPLE_SESSIONS[0]!);
    expect(selected.has(sessionSelectionKey(SAMPLE_SESSIONS[0]!))).toBe(true);

    const bulk = selectAllImportable(SAMPLE_SESSIONS, new Set());
    expect(bulk.size).toBe(2);
    expect(bulk.has("codex:codex-1")).toBe(true);
    expect(bulk.has("antigravity:agy-1")).toBe(true);
    expect(bulk.has("claude:claude-1")).toBe(false);

    const toggledOff = selectAllImportable(SAMPLE_SESSIONS, bulk);
    expect(toggledOff.size).toBe(0);
  });

  test("prunes stale or newly imported keys and builds import targets", () => {
    const selected = new Set(["codex:codex-1", "antigravity:agy-1", "codex:missing"]);
    const updated = markSessionsImported(SAMPLE_SESSIONS, new Set(["codex-1"]));
    const pruned = pruneSelection(updated, selected);
    expect([...pruned]).toEqual(["antigravity:agy-1"]);

    const targets = selectedSessionsForImport(updated, pruned);
    expect(targets).toEqual([
      {
        provider: "antigravity",
        sessionId: "agy-1",
        sourcePath: "/home/dev/.gemini/antigravity/brain/agy-1/transcript.jsonl",
      },
    ]);
  });

  test("formats button labels and relative timestamps", () => {
    expect(importButtonLabel(0, false)).toBe("Import sessions");
    expect(importButtonLabel(1, false)).toBe("Import 1 session");
    expect(importButtonLabel(3, false)).toBe("Import 3 sessions");
    expect(importButtonLabel(2, true)).toBe("Importing 2 sessions…");

    const now = Date.parse("2026-12-25T08:00:00.000Z");
    expect(formatSessionRelativeTime("2026-12-25T07:59:30.000Z", now)).toBe("just now");
    expect(formatSessionRelativeTime("2026-12-25T07:55:00.000Z", now)).toBe("5m ago");
    expect(formatSessionRelativeTime("2026-12-25T06:00:00.000Z", now)).toBe("2h ago");
    expect(formatSessionRelativeTime("2026-12-24T08:00:00.000Z", now)).toBe("1d ago");
  });
});
