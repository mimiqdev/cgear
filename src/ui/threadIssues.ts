import type { IssueState, ThreadIssueLink } from "../contracts";

export interface ParsedIssueInput {
  readonly url?: string;
  readonly reference?: string;
  readonly repository?: string;
  readonly number?: number;
}

const POSITIVE_INT = /^[1-9]\d*$/;
const OWNER_REPO_REF = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#([1-9]\d*)$/;
const HASH_NUMBER_REF = /^#([1-9]\d*)$/;

/**
 * Parses a user-entered issue reference (`https://host/owner/repo/issues/123`,
 * `owner/repo#123`, `#123`, or `123`) into a `LinkIssueRequest` payload.
 * Rejects empty input, non-HTTP(S) schemes, and PR `/pull/` or `/pulls/` URLs.
 */
export function parseIssueInput(raw: string): ParsedIssueInput | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") return null;
    const segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    const kindIdx = segments.findIndex((s) => s === "issues" || s === "pull" || s === "pulls");
    if (kindIdx < 2) return null;
    if (segments[kindIdx] !== "issues") return null;
    const numStr = segments[kindIdx + 1];
    if (!numStr || !POSITIVE_INT.test(numStr)) return null;
    return {
      url: trimmed,
      repository: `${segments[kindIdx - 2]}/${segments[kindIdx - 1]}`,
      number: Number(numStr),
    };
  }

  const repoMatch = OWNER_REPO_REF.exec(trimmed);
  if (repoMatch) {
    return {
      reference: trimmed,
      repository: repoMatch[1]!,
      number: Number(repoMatch[2]!),
    };
  }

  const hashMatch = HASH_NUMBER_REF.exec(trimmed);
  if (hashMatch) {
    return {
      reference: trimmed,
      number: Number(hashMatch[1]!),
    };
  }

  if (POSITIVE_INT.test(trimmed)) {
    return {
      reference: `#${trimmed}`,
      number: Number(trimmed),
    };
  }

  return null;
}

export function issueLinkKey(link: Pick<ThreadIssueLink, "host" | "repository" | "number">): string {
  return `${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
}

export function deduplicateIssueLinks(links: readonly ThreadIssueLink[]): ThreadIssueLink[] {
  const seen = new Set<string>();
  const out: ThreadIssueLink[] = [];
  for (const link of links) {
    const key = issueLinkKey(link);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

export function issueStateLabel(state: IssueState): string {
  return state === "closed" ? "Closed" : "Open";
}

export function issueStateDotClass(state: IssueState): string {
  return state === "closed"
    ? "bg-purple-600 dark:bg-purple-400"
    : "bg-emerald-600 dark:bg-emerald-400";
}

export function issueStateIconClass(state: IssueState): string {
  return state === "closed"
    ? "size-3.5 shrink-0 tint-purple-600 dark:tint-purple-400"
    : "size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400";
}

export function issueStateBadgeClass(state: IssueState): string {
  return state === "closed"
    ? "border-purple-500/30 bg-purple-500/10 text-purple-700 dark:text-purple-300"
    : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
}

export function formatIssueChipLabel(link: Pick<ThreadIssueLink, "displayKey" | "number">): string {
  const key = link.displayKey.trim();
  return key !== "" ? key : `#${link.number}`;
}

export function formatIssueTooltip(link: Pick<ThreadIssueLink, "displayKey" | "number" | "title" | "state" | "repository">): string {
  const key = formatIssueChipLabel(link);
  const state = issueStateLabel(link.state);
  return link.title.trim() !== ""
    ? `${key} · ${state} — ${link.title}`
    : `${link.repository}${key} · ${state}`;
}

export function formatIssueTimestamp(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const date = new Date(ms);
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
