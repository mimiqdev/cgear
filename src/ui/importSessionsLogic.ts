import type {
  ExternalAgentProvider,
  ExternalAgentSessionSummary,
  ImportAgentSessionTarget,
} from "../contracts";

export type AgentSessionProviderFilter = "all" | ExternalAgentProvider;

export interface ProviderFilterOption {
  readonly key: AgentSessionProviderFilter;
  readonly label: string;
}

export const PROVIDER_FILTER_OPTIONS: readonly ProviderFilterOption[] = [
  { key: "all", label: "All" },
  { key: "codex", label: "Codex" },
  { key: "claude", label: "Claude" },
  { key: "antigravity", label: "Antigravity" },
];

export function sessionSelectionKey(
  session: Pick<ExternalAgentSessionSummary, "provider" | "sessionId">,
): string {
  return `${session.provider}:${session.sessionId}`;
}

export function providerDisplayLabel(provider: ExternalAgentProvider): string {
  switch (provider) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "antigravity":
      return "Antigravity";
  }
}

export function filterAgentSessions(
  sessions: readonly ExternalAgentSessionSummary[],
  provider: AgentSessionProviderFilter,
  query: string,
): ExternalAgentSessionSummary[] {
  const needle = query.trim().toLowerCase();
  const terms = needle === "" ? [] : needle.split(/\s+/).filter(Boolean);
  return sessions.filter((session) => {
    if (provider !== "all" && session.provider !== provider) {
      return false;
    }
    if (terms.length === 0) return true;
    const haystack =
      `${session.title} ${session.cwd} ${session.sessionId} ${session.provider}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function toggleSessionSelection(
  current: ReadonlySet<string>,
  session: ExternalAgentSessionSummary,
): Set<string> {
  if (session.alreadyImported) {
    return new Set(current);
  }
  const key = sessionSelectionKey(session);
  const next = new Set(current);
  if (next.has(key)) {
    next.delete(key);
  } else {
    next.add(key);
  }
  return next;
}

export function selectAllImportable(
  sessions: readonly ExternalAgentSessionSummary[],
  current: ReadonlySet<string>,
): Set<string> {
  const importable = sessions.filter((session) => !session.alreadyImported);
  const next = new Set(current);
  const allSelected =
    importable.length > 0 &&
    importable.every((session) => next.has(sessionSelectionKey(session)));
  if (allSelected) {
    for (const session of importable) {
      next.delete(sessionSelectionKey(session));
    }
  } else {
    for (const session of importable) {
      next.add(sessionSelectionKey(session));
    }
  }
  return next;
}

export function pruneSelection(
  sessions: readonly ExternalAgentSessionSummary[],
  current: ReadonlySet<string>,
): Set<string> {
  const validImportable = new Set(
    sessions
      .filter((session) => !session.alreadyImported)
      .map((session) => sessionSelectionKey(session)),
  );
  const next = new Set<string>();
  for (const key of current) {
    if (validImportable.has(key)) {
      next.add(key);
    }
  }
  return next;
}

export function selectedSessionsForImport(
  sessions: readonly ExternalAgentSessionSummary[],
  selectedKeys: ReadonlySet<string>,
): ImportAgentSessionTarget[] {
  const targets: ImportAgentSessionTarget[] = [];
  for (const session of sessions) {
    if (session.alreadyImported) continue;
    if (!selectedKeys.has(sessionSelectionKey(session))) continue;
    targets.push({
      provider: session.provider,
      sessionId: session.sessionId,
      sourcePath: session.sourcePath,
    });
  }
  return targets;
}

export function markSessionsImported(
  sessions: readonly ExternalAgentSessionSummary[],
  importedSessionIds: ReadonlySet<string>,
): ExternalAgentSessionSummary[] {
  return sessions.map((session) =>
    importedSessionIds.has(session.sessionId)
      ? { ...session, alreadyImported: true }
      : session,
  );
}

export function importButtonLabel(count: number, importing: boolean): string {
  if (importing) {
    return count === 1 ? "Importing 1 session…" : `Importing ${count} sessions…`;
  }
  if (count <= 0) return "Import sessions";
  return count === 1 ? "Import 1 session" : `Import ${count} sessions`;
}

export function formatSessionRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(parsed).toLocaleDateString();
}
