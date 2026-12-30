// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/pullRequestList.logic.ts,
//  apps/web/src/components/issue/issuesSearch.logic.ts)
import type {
  CiCheckStatus,
  GlobalIssueEntry,
  GlobalIssueListResponse,
  GlobalPullRequestEntry,
  GlobalPullRequestListResponse,
  GlobalPullRequestListState,
  InboxProjectError,
  IssueState,
  PullRequestReviewState,
  PullRequestState,
} from "../contracts";
import type { Tone } from "./logic";

export type InboxGroupMode = "none" | "project" | "status";
export type InboxSortMode = "updated" | "number";
export type InboxIssueStateFilter = "open" | "closed" | "all";

export const ALL_PROJECTS_SENTINEL = "__all__";

export interface InboxGroup<T> {
  readonly key: string;
  readonly label: string;
  readonly items: readonly T[];
}

export function normalizeInboxQuery(query: string): string {
  return query.trim().toLowerCase();
}

function parseTimestampMs(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatInboxRelativeTime(iso: string | undefined, nowMs: number = Date.now()): string {
  const ms = parseTimestampMs(iso);
  if (ms === 0) return "";
  const diff = Math.max(0, nowMs - ms);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return iso!.slice(0, 10);
}

export function matchesPullRequestState(
  state: PullRequestState,
  filter: GlobalPullRequestListState,
): boolean {
  if (filter === "all") return true;
  if (filter === "open") return state === "open" || state === "draft";
  return state === filter;
}

export function matchesPullRequestSearch(
  entry: GlobalPullRequestEntry,
  query: string,
): boolean {
  const q = normalizeInboxQuery(query);
  if (q === "") return true;
  const haystack = [
    `#${entry.number}`,
    entry.title,
    entry.repository,
    entry.projectTitle,
    entry.headBranch,
    entry.baseBranch,
    entry.author ?? "",
    ...entry.linkedThreads.map((t) => t.title),
  ]
    .join(" ")
    .toLowerCase();
  return q.split(/\s+/).every((term) => haystack.includes(term));
}

export function filterAndSortPullRequests(
  entries: readonly GlobalPullRequestEntry[],
  options: {
    state: GlobalPullRequestListState;
    projectId: string | null;
    query: string;
    sort?: InboxSortMode;
  },
): GlobalPullRequestEntry[] {
  const sort = options.sort ?? "updated";
  const filtered = entries.filter(
    (entry) =>
      matchesPullRequestState(entry.state, options.state) &&
      (options.projectId === null || entry.projectId === options.projectId) &&
      matchesPullRequestSearch(entry, options.query),
  );
  return filtered.sort((a, b) => {
    if (sort === "number") {
      return b.number - a.number;
    }
    const diff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    return diff !== 0 ? diff : b.number - a.number;
  });
}

function pullRequestStatusGroupLabel(state: PullRequestState): string {
  switch (state) {
    case "open":
      return "Open";
    case "draft":
      return "Draft";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
  }
}

const PR_STATUS_ORDER: readonly PullRequestState[] = ["open", "draft", "merged", "closed"];

export function groupPullRequests(
  entries: readonly GlobalPullRequestEntry[],
  mode: InboxGroupMode,
): InboxGroup<GlobalPullRequestEntry>[] {
  if (mode === "none") {
    return entries.length === 0 ? [] : [{ key: "all", label: "Pull Requests", items: entries }];
  }
  const map = new Map<string, { label: string; items: GlobalPullRequestEntry[] }>();
  for (const entry of entries) {
    const key = mode === "project" ? entry.projectId : entry.state;
    const label =
      mode === "project" ? entry.projectTitle : pullRequestStatusGroupLabel(entry.state);
    const bucket = map.get(key);
    if (bucket) {
      bucket.items.push(entry);
    } else {
      map.set(key, { label, items: [entry] });
    }
  }
  if (mode === "status") {
    return PR_STATUS_ORDER.flatMap((state) => {
      const bucket = map.get(state);
      return bucket ? [{ key: state, label: bucket.label, items: bucket.items }] : [];
    });
  }
  return [...map.entries()]
    .sort((a, b) => a[1].label.localeCompare(b[1].label))
    .map(([key, bucket]) => ({ key, label: bucket.label, items: bucket.items }));
}

export function matchesIssueState(
  state: IssueState,
  filter: InboxIssueStateFilter,
): boolean {
  return filter === "all" || state === filter;
}

export function matchesIssueSearch(
  entry: GlobalIssueEntry,
  query: string,
): boolean {
  const q = normalizeInboxQuery(query);
  if (q === "") return true;
  const haystack = [
    entry.displayKey,
    `#${entry.number}`,
    entry.title,
    entry.repository,
    entry.projectTitle,
    entry.author ?? "",
    ...entry.labels,
    ...entry.assignees,
    ...entry.linkedThreads.map((t) => t.title),
  ]
    .join(" ")
    .toLowerCase();
  return q.split(/\s+/).every((term) => haystack.includes(term));
}

export function filterAndSortIssues(
  entries: readonly GlobalIssueEntry[],
  options: {
    state: InboxIssueStateFilter;
    projectId: string | null;
    query: string;
    sort?: InboxSortMode;
  },
): GlobalIssueEntry[] {
  const sort = options.sort ?? "updated";
  const filtered = entries.filter(
    (entry) =>
      matchesIssueState(entry.state, options.state) &&
      (options.projectId === null || entry.projectId === options.projectId) &&
      matchesIssueSearch(entry, options.query),
  );
  return filtered.sort((a, b) => {
    if (sort === "number") {
      return b.number - a.number;
    }
    const diff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    return diff !== 0 ? diff : b.number - a.number;
  });
}

export function groupIssues(
  entries: readonly GlobalIssueEntry[],
  mode: InboxGroupMode,
): InboxGroup<GlobalIssueEntry>[] {
  if (mode === "none") {
    return entries.length === 0 ? [] : [{ key: "all", label: "Issues", items: entries }];
  }
  const map = new Map<string, { label: string; items: GlobalIssueEntry[] }>();
  for (const entry of entries) {
    const key = mode === "project" ? entry.projectId : entry.state;
    const label =
      mode === "project"
        ? entry.projectTitle
        : entry.state === "open"
          ? "Open"
          : "Closed";
    const bucket = map.get(key);
    if (bucket) {
      bucket.items.push(entry);
    } else {
      map.set(key, { label, items: [entry] });
    }
  }
  if (mode === "status") {
    return (["open", "closed"] as const).flatMap((state) => {
      const bucket = map.get(state);
      return bucket ? [{ key: state, label: bucket.label, items: bucket.items }] : [];
    });
  }
  return [...map.entries()]
    .sort((a, b) => a[1].label.localeCompare(b[1].label))
    .map(([key, bucket]) => ({ key, label: bucket.label, items: bucket.items }));
}

export function formatInboxEmptyMessage(options: {
  kind: "pull-requests" | "issues";
  state: string;
  query: string;
  projectTitle: string | null;
  hasErrors: boolean;
}): { title: string; description: string } {
  const noun = options.kind === "pull-requests" ? "pull requests" : "issues";
  const hasQuery = options.query.trim() !== "";
  if (hasQuery) {
    return {
      title: `No matching ${noun}`,
      description: `No ${noun} matched "${options.query.trim()}". Try clearing or broadening the search.`,
    };
  }
  if (options.projectTitle !== null) {
    return {
      title: `No ${options.state === "all" ? "" : `${options.state} `}${noun}`,
      description: options.hasErrors
        ? `Could not load ${noun} for ${options.projectTitle}. See the error banner above.`
        : `No ${options.state === "all" ? "" : `${options.state} `}${noun} found in ${options.projectTitle}.`,
    };
  }
  return {
    title: `No ${options.state === "all" ? "" : `${options.state} `}${noun}`,
    description: options.hasErrors
      ? `Some projects failed to load ${noun}. Check the error banner above or verify GitHub/Forgejo authentication.`
      : `Add a project with a GitHub or Forgejo remote to browse ${noun} across your workspace.`,
  };
}

export function formatInboxErrorsSummary(errors: readonly InboxProjectError[]): string | null {
  if (errors.length === 0) return null;
  if (errors.length === 1) {
    const err = errors[0]!;
    return `${err.projectTitle}: ${err.message}`;
  }
  return `${errors.length} projects failed to refresh: ${errors
    .map((err) => `${err.projectTitle} (${err.message})`)
    .join(" · ")}`;
}

export function buildPullRequestThreadPrompt(pr: GlobalPullRequestEntry): string {
  const parts = [
    `Review pull request ${pr.repository}#${pr.number}: ${pr.title}`,
    `URL: ${pr.url}`,
    `Branches: ${pr.headBranch} -> ${pr.baseBranch}`,
  ];
  if (pr.author) parts.push(`Author: @${pr.author}`);
  return parts.join("\n");
}

export function buildIssueThreadPrompt(issue: GlobalIssueEntry): string {
  const parts = [
    `Work on issue ${issue.repository}${issue.displayKey}: ${issue.title}`,
    `URL: ${issue.url}`,
  ];
  if (issue.labels.length > 0) parts.push(`Labels: ${issue.labels.join(", ")}`);
  if (issue.author) parts.push(`Author: @${issue.author}`);
  return parts.join("\n");
}

export function prEntryKey(entry: Pick<GlobalPullRequestEntry, "projectId" | "host" | "repository" | "number">): string {
  return `${entry.projectId}:${entry.host}:${entry.repository}#${entry.number}`;
}

export function issueEntryKey(entry: Pick<GlobalIssueEntry, "projectId" | "host" | "repository" | "number">): string {
  return `${entry.projectId}:${entry.host}:${entry.repository}#${entry.number}`;
}

export function parseProjectFilterValue(value: string | null | undefined): string | null {
  if (!value || value === ALL_PROJECTS_SENTINEL) return null;
  return value;
}

export function projectFilterSelectValue(projectId: string | null): string {
  return projectId ?? ALL_PROJECTS_SENTINEL;
}

export function prStateBadge(state: PullRequestState): { label: string; tone: Tone } {
  switch (state) {
    case "open":
      return { label: "Open", tone: "success" };
    case "draft":
      return { label: "Draft", tone: "neutral" };
    case "merged":
      return { label: "Merged", tone: "accent" };
    case "closed":
      return { label: "Closed", tone: "danger" };
  }
}

export function prReviewBadge(state: PullRequestReviewState): { label: string; tone: Tone } | null {
  switch (state) {
    case "approved":
      return { label: "Approved", tone: "success" };
    case "changes_requested":
      return { label: "Changes requested", tone: "danger" };
    case "review_required":
      return { label: "Review required", tone: "warning" };
    case "commented":
      return { label: "Commented", tone: "info" };
    case "none":
      return null;
  }
}

export function prCiBadge(status: CiCheckStatus): { label: string; tone: Tone } | null {
  switch (status) {
    case "passing":
      return { label: "CI passing", tone: "success" };
    case "failing":
      return { label: "CI failing", tone: "danger" };
    case "pending":
      return { label: "CI pending", tone: "warning" };
    case "neutral":
      return { label: "CI neutral", tone: "neutral" };
    case "none":
      return null;
  }
}

function repoItemDedupeKey(item: {
  host: string;
  repository: string;
  number: number;
}): string {
  return `${item.host.toLowerCase()}:${item.repository.toLowerCase()}#${item.number}`;
}

export function mergeAndDedupeIssues(
  responses: readonly GlobalIssueListResponse[],
): GlobalIssueListResponse {
  const byKey = new Map<string, GlobalIssueEntry>();
  const errors: InboxProjectError[] = [];
  let truncated = false;
  for (const response of responses) {
    if (response.truncated) truncated = true;
    errors.push(...response.errors);
    for (const issue of response.issues) {
      const key = repoItemDedupeKey(issue);
      const existing = byKey.get(key);
      if (
        !existing ||
        parseTimestampMs(issue.updatedAt) > parseTimestampMs(existing.updatedAt)
      ) {
        byKey.set(key, issue);
      }
    }
  }
  const issues = [...byKey.values()].sort((a, b) => {
    const diff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    return diff !== 0 ? diff : b.number - a.number;
  });
  return { issues, errors, truncated };
}

export function mergeAndDedupePullRequests(
  responses: readonly GlobalPullRequestListResponse[],
): GlobalPullRequestListResponse {
  const byKey = new Map<string, GlobalPullRequestEntry>();
  const errors: InboxProjectError[] = [];
  let truncated = false;
  for (const response of responses) {
    if (response.truncated) truncated = true;
    errors.push(...response.errors);
    for (const pr of response.pullRequests) {
      const key = repoItemDedupeKey(pr);
      const existing = byKey.get(key);
      if (
        !existing ||
        parseTimestampMs(pr.updatedAt) > parseTimestampMs(existing.updatedAt)
      ) {
        byKey.set(key, pr);
      }
    }
  }
  const pullRequests = [...byKey.values()].sort((a, b) => {
    const diff = parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt);
    return diff !== 0 ? diff : b.number - a.number;
  });
  return { pullRequests, errors, truncated };
}
