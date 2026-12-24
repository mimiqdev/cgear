import { Clipboard, cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Select,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
} from "nsh-shadcn";

import type {
  CiCheckStatus,
  PullRequestActivityKind,
  PullRequestCheck,
  PullRequestInfo,
  PullRequestReviewState,
  PullRequestState,
  ThreadPullRequestLink,
} from "../contracts";
import type {
  ClientRegistry,
  PullRequestMergeMethod,
  PullRequestReviewVerdict,
} from "../runtime";
import { classifyMarkdownLinkUrl } from "./chatMarkdownLinks";
import { FileQuickPreviewDialog, type FileQuickPreviewTarget } from "./FileQuickPreviewDialog";
import { resolveChevronRotateDeg } from "./iconMotion";
import { UiIcon, UiIconButton, type IconName } from "./icons";
import { describeError, type Tone } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { UiBadge, UiErrorBanner, UiTooltip } from "./primitives";
import { PullRequestActivityList } from "./PullRequestActivityList";
import { PullRequestCodeTab } from "./PullRequestCodeTab";
import { PullRequestDiscussions } from "./PullRequestDiscussions";

export function prCiSummary(pr: PullRequestInfo): string | null {
  if (pr.ciStatus === "none") return null;
  if (pr.ciStatus === "failing") return `✗ ${pr.checksFailed || 1}`;
  if (pr.ciStatus === "pending") return `● ${pr.checksPending || 1}`;
  if (pr.ciStatus === "passing") return `✓ ${pr.checksPassed || 1}`;
  return "·";
}

export function prCiColorClass(status: CiCheckStatus): Record<string, boolean> {
  return {
    "text-emerald-600 dark:text-emerald-400": status === "passing",
    "text-red-600 dark:text-red-400": status === "failing",
    "text-amber-600 dark:text-amber-400": status === "pending",
    "text-muted-foreground": status === "neutral" || status === "none",
  };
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

function prStateVisual(state: PullRequestState): {
  label: string;
  icon: IconName;
  iconTintClass: string;
  numberTextClass: string;
  badgeClass: string;
} {
  switch (state) {
    case "open":
      return {
        label: "Open",
        icon: "gitPullRequest",
        iconTintClass: "tint-emerald-600 dark:tint-emerald-400",
        numberTextClass: "text-emerald-600 dark:text-emerald-400",
        badgeClass:
          "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
      };
    case "merged":
      return {
        label: "Merged",
        icon: "gitMerge",
        iconTintClass: "tint-violet-600 dark:tint-violet-400",
        numberTextClass: "text-violet-600 dark:text-violet-400",
        badgeClass:
          "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300",
      };
    case "closed":
      return {
        label: "Closed",
        icon: "gitPullRequest",
        iconTintClass: "tint-rose-600 dark:tint-rose-400",
        numberTextClass: "text-rose-600 dark:text-rose-400",
        badgeClass:
          "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
      };
    case "draft":
      return {
        label: "Draft",
        icon: "gitPullRequest",
        iconTintClass: "tint-muted-foreground",
        numberTextClass: "text-muted-foreground",
        badgeClass: "border-border bg-muted text-muted-foreground",
      };
  }
}

function ciStatusVisual(status: CiCheckStatus): {
  icon: IconName;
  iconTintClass: string;
  textClass: string;
} {
  switch (status) {
    case "passing":
      return {
        icon: "checkCircle",
        iconTintClass: "tint-emerald-600 dark:tint-emerald-400",
        textClass: "text-emerald-700 dark:text-emerald-300",
      };
    case "failing":
      return {
        icon: "xCircle",
        iconTintClass: "tint-rose-600 dark:tint-rose-400",
        textClass: "text-rose-700 dark:text-rose-300",
      };
    case "pending":
      return {
        icon: "clock",
        iconTintClass: "tint-amber-600 dark:tint-amber-400",
        textClass: "text-amber-700 dark:text-amber-300",
      };
    case "neutral":
    case "none":
      return {
        icon: "clock",
        iconTintClass: "tint-muted-foreground",
        textClass: "text-muted-foreground",
      };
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

export function ciStatusDotClass(status: CiCheckStatus): Record<string, boolean> {
  return {
    "bg-emerald-500": status === "passing",
    "bg-red-500": status === "failing",
    "bg-amber-500": status === "pending",
    "bg-muted-foreground/60": status === "neutral" || status === "none",
  };
}

export function ciCheckStatusLabel(check: PullRequestCheck): string {
  if (check.conclusion && check.conclusion.trim() !== "") return check.conclusion;
  switch (check.status) {
    case "passing":
      return "passed";
    case "failing":
      return "failed";
    case "pending":
      return "pending";
    case "neutral":
      return "neutral";
    case "none":
      return "none";
  }
}

export function sortChecks(checks: PullRequestCheck[]): PullRequestCheck[] {
  const rank = (status: CiCheckStatus): number => {
    switch (status) {
      case "failing":
        return 0;
      case "pending":
        return 1;
      case "passing":
        return 2;
      case "neutral":
        return 3;
      case "none":
        return 4;
    }
  };
  return checks.slice().sort((a, b) => rank(a.status) - rank(b.status));
}

export function openExternalUrl(url: string): void {
  if (url === "") return;
  const win = (globalThis as { open?: (u: string, target?: string, features?: string) => unknown })
    .open;
  if (typeof win === "function") {
    win(url, "_blank", "noopener,noreferrer");
  }
}

export interface TargetPullRequestRequest {
  readonly reference: string;
  readonly url?: string;
  readonly nonce: number;
}

export interface PullRequestPanelProps {
  registry: ClientRegistry;
  onCreatePullRequest?: () => void;
  targetPullRequest?: TargetPullRequestRequest | null;
  onClearTargetPullRequest?: () => void;
}

function isHttpUrl(url: string | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

function normalizePrUrl(url: string | undefined): string {
  if (!url) return "";
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function parseNumericPrReference(reference: string): number | null {
  const match = /^#?(\d+)$/.exec(reference.trim());
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function extractPrNumberFromReference(reference: string): number | null {
  const numeric = parseNumericPrReference(reference);
  if (numeric !== null) return numeric;
  const urlMatch = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/i.exec(reference.trim());
  if (!urlMatch) return null;
  const num = Number(urlMatch[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function pullRequestMatchesTarget(
  pr: PullRequestInfo | null,
  target: TargetPullRequestRequest,
): boolean {
  if (pr === null) return false;
  const prUrl = normalizePrUrl(pr.url);
  const targetUrl = normalizePrUrl(target.url);
  const refUrl = normalizePrUrl(target.reference);
  if (prUrl !== "" && (prUrl === targetUrl || prUrl === refUrl)) {
    return true;
  }
  if (targetUrl !== "" && prUrl !== "" && targetUrl !== prUrl) {
    return false;
  }
  const refNum = parseNumericPrReference(target.reference);
  return refNum !== null && pr.number === refNum;
}

type MainTab = "summary" | "code" | "artifacts" | "checks";
type SummaryActivityTab = "threads" | "comments" | "reviews" | "commits";

const ACTIVITY_TABS = ["comments", "reviews", "commits"] as const;

const MERGE_METHOD_ITEMS: { value: PullRequestMergeMethod; title: string }[] = [
  { value: "squash", title: "Squash" },
  { value: "merge", title: "Merge" },
  { value: "rebase", title: "Rebase" },
];

const REVIEW_VERDICT_OPTIONS: { value: PullRequestReviewVerdict; label: string }[] = [
  { value: "comment", label: "Comment" },
  { value: "approve", label: "Approve" },
  { value: "request-changes", label: "Request changes" },
];

function watchStatusBadgeLabel(link: ThreadPullRequestLink | undefined): string | null {
  if (!link?.watch) return null;
  return link.watch.until === "merged" ? "Watching until merged" : "Watching checks";
}

function mergeMethodLabel(method: PullRequestMergeMethod): string {
  switch (method) {
    case "squash":
      return "Squash";
    case "merge":
      return "Merge";
    case "rebase":
      return "Rebase";
  }
}

function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return "";
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function checksStatusLineText(pr: PullRequestInfo): string {
  if (pr.checksFailed > 0) return `${pr.checksFailed} failed`;
  if (pr.checksPending > 0) return `${pr.checksPending} pending`;
  if (pr.checksPassed > 0) return `${pr.checksPassed} passed`;
  if (pr.checks.length > 0) return `${pr.checks.length} checks`;
  return "No checks";
}

export function PullRequestPanel(props: PullRequestPanelProps) {
  const mainTab = signal<MainTab>("summary");
  const summaryActivityTab = signal<SummaryActivityTab>("threads");
  const descriptionOpen = signal(true);
  const activityRevision = signal(0);
  const prRefreshing = signal(false);
  const prActionError = signal<string | null>(null);
  const ciLogsOpen = signal(false);
  const ciLogsLoading = signal(false);
  const ciLogsOutput = signal("");
  const ciLogsSummary = signal("");
  const ciLogsError = signal<string | null>(null);
  const ciRerunBusy = signal(false);
  const ciRerunFeedback = signal<{ ok: boolean; message: string } | null>(null);
  const seenHead = signal<string | undefined>(undefined);
  const updatingReview = signal(false);

  const linkedPullRequests = signal<ThreadPullRequestLink[]>([]);
  const watchBusyKey = signal<string | null>(null);
  const reviewFormOpen = signal(false);
  const reviewVerdict = signal<PullRequestReviewVerdict>("comment");
  const reviewBody = signal("");
  const reviewSubmitting = signal(false);
  const commentFormOpen = signal(false);
  const commentBody = signal("");
  const commentSubmitting = signal(false);
  const mergeMethod = signal<PullRequestMergeMethod>("squash");
  const mergeConfirmArmed = signal(false);
  const mergeBusy = signal(false);
  const prActionFeedback = signal<{ ok: boolean; message: string } | null>(null);
  const resolvedTargetPr = signal<PullRequestInfo | null>(null);
  const targetLoading = signal(false);
  const targetError = signal<string | null>(null);
  const quickPreviewFile = signal<FileQuickPreviewTarget | null>(null);
  const copiedKey = signal<"sha" | "branch" | null>(null);

  let lastThreadScope = "";
  let lastTargetKey = "";
  let previousPrUrl: string | undefined;
  let previousBranch: string | undefined;
  let prGeneration = 0;
  let linkedPrGeneration = 0;
  let ciLogsGeneration = 0;
  let targetGeneration = 0;
  let targetAbort: AbortController | undefined;
  let mergeConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let copiedKeyTimer: ReturnType<typeof setTimeout> | null = null;

  const abortTargetLookup = () => {
    targetGeneration += 1;
    targetAbort?.abort();
    targetAbort = undefined;
  };

  const clearMergeConfirmTimer = () => {
    if (mergeConfirmTimer !== null) {
      clearTimeout(mergeConfirmTimer);
      mergeConfirmTimer = null;
    }
  };

  const clearCopiedKeyTimer = () => {
    if (copiedKeyTimer !== null) {
      clearTimeout(copiedKeyTimer);
      copiedKeyTimer = null;
    }
  };

  cleanup(() => {
    prGeneration += 1;
    linkedPrGeneration += 1;
    ciLogsGeneration += 1;
    abortTargetLookup();
    clearMergeConfirmTimer();
    clearCopiedKeyTimer();
  });

  const store = computed(() => props.registry.activeStore());
  const threads = computed(() => store()?.threads() ?? []);
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const activeThread = computed(() => {
    const threadId = props.registry.activeThreadId();
    if (threadId === null) return null;
    const currentDetail = detail();
    if (currentDetail !== null && currentDetail.thread.id === threadId) {
      return currentDetail.thread;
    }
    return threads().find((thread) => thread.id === threadId) ?? null;
  });
  const isArchived = computed(() => (activeThread()?.archivedAt ?? null) !== null);

  const prSnapshot = computed(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    return props.registry.getThreadPullRequest(envId, threadId);
  });
  const pullRequest = computed(() => resolvedTargetPr() ?? prSnapshot()?.pullRequest ?? null);

  const viewingLinkedPr = computed(
    () =>
      props.targetPullRequest != null &&
      (resolvedTargetPr() !== null || targetLoading() || targetError() !== null),
  );

  const targetBannerLabel = computed(() => {
    if (targetLoading()) return "Resolving PR…";
    const resolved = resolvedTargetPr();
    if (resolved !== null) return `Viewing PR #${resolved.number}`;
    const target = props.targetPullRequest;
    const refNum = target ? extractPrNumberFromReference(target.reference) : null;
    return refNum !== null ? `PR #${refNum}` : "Linked PR";
  });

  const isForeignLinkedPr = computed(() => resolvedTargetPr() !== null);

  const artifactsAvailable = computed(() => {
    const pr = pullRequest();
    return !isForeignLinkedPr() && pr !== null && pr.forge === "github" && Boolean(pr.headSha);
  });

  const effectiveMainTab = computed<MainTab>(() => {
    const tab = mainTab();
    if (tab === "artifacts" && !artifactsAvailable()) return "summary";
    return tab;
  });

  const effectiveSummaryActivityTab = computed<SummaryActivityTab>(() => {
    const tab = summaryActivityTab();
    if (tab === "threads" && pullRequest()?.forge !== "github") return "comments";
    return tab;
  });

  const unseenHead = computed(() => {
    const pr = pullRequest();
    return pr?.state === "open" && seenHead() && pr.headSha !== seenHead() ? pr.headSha : undefined;
  });

  effect(() => {
    const sha = pullRequest()?.headSha;
    if (!sha || !seenHead()) seenHead.set(sha);
  });

  const reviewTarget = computed(() => {
    const snapshot = prSnapshot();
    const pr = snapshot?.pullRequest;
    const workspace = activeThread()?.workspace;
    const branch = snapshot?.branch;
    const localSha = snapshot?.reviewLocalSha;
    if (
      !pr?.headSha ||
      !localSha ||
      !branch ||
      workspace?.mode !== "worktree" ||
      workspace.branch !== branch ||
      workspace.repositories?.length ||
      unseenHead()
    ) {
      return null;
    }
    return { branch, localSha, target: { url: pr.url, headSha: pr.headSha } };
  });

  const sortedChecks = computed(() => sortChecks(pullRequest()?.checks ?? []));
  const firstFailingCheck = computed(
    () => sortedChecks().find((check) => check.status === "failing") ?? null,
  );

  const resetUiState = (options?: { keepTarget?: boolean }) => {
    prGeneration += 1;
    ciLogsGeneration += 1;
    if (!options?.keepTarget) {
      abortTargetLookup();
      lastTargetKey = "";
      resolvedTargetPr.set(null);
      targetLoading.set(false);
      targetError.set(null);
    }
    clearMergeConfirmTimer();
    updatingReview.set(false);
    seenHead.set(undefined);
    prRefreshing.set(false);
    prActionError.set(null);
    prActionFeedback.set(null);
    watchBusyKey.set(null);
    reviewFormOpen.set(false);
    reviewVerdict.set("comment");
    reviewBody.set("");
    reviewSubmitting.set(false);
    commentFormOpen.set(false);
    commentBody.set("");
    commentSubmitting.set(false);
    mergeConfirmArmed.set(false);
    mergeBusy.set(false);
    mainTab.set("summary");
    summaryActivityTab.set("threads");
    descriptionOpen.set(true);
    ciLogsOpen.set(false);
    ciLogsLoading.set(false);
    ciLogsOutput.set("");
    ciLogsSummary.set("");
    ciLogsError.set(null);
    ciRerunBusy.set(false);
    ciRerunFeedback.set(null);
  };

  const loadLinkedPullRequests = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) {
      linkedPullRequests.set([]);
      return;
    }
    const mine = ++linkedPrGeneration;
    try {
      const response = await props.registry.fetchThreadPullRequests(envId, threadId);
      if (mine !== linkedPrGeneration) return;
      linkedPullRequests.set(response.pullRequests);
    } catch {
      // Non-fatal: keep existing pills if background refresh fails.
    }
  };

  effect(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const scope = JSON.stringify([envId, threadId]);
    if (scope !== lastThreadScope) {
      lastThreadScope = scope;
      previousPrUrl = undefined;
      previousBranch = undefined;
      linkedPullRequests.set([]);
      resetUiState();
      untracked(() => void loadLinkedPullRequests());
    }
  });

  const activeLinkedPr = computed(() => {
    const pr = pullRequest();
    if (pr === null) return undefined;
    return linkedPullRequests().find(
      (link) =>
        link.number === pr.number &&
        (link.url === pr.url || link.repository.toLowerCase() === pr.repo.toLowerCase()),
    );
  });

  const toggleWatch = async (target: {
    number: number;
    url: string;
    repository: string;
    watching: boolean;
  }) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null || watchBusyKey() !== null || isArchived()) return;
    const key = `${target.repository}#${target.number}`;
    watchBusyKey.set(key);
    prActionError.set(null);
    prActionFeedback.set(null);
    try {
      if (target.watching) {
        await props.registry.unwatchThreadPullRequest(envId, threadId, {
          url: target.url,
          repository: target.repository,
          number: target.number,
        });
        const message = `Stopped watching #${target.number}.`;
        prActionFeedback.set({ ok: true, message });
        toast.success(message);
      } else {
        await props.registry.watchThreadPullRequest(envId, threadId, {
          url: target.url,
          repository: target.repository,
          number: target.number,
          until: "checks",
        });
        const message = `Watching #${target.number} for changes.`;
        prActionFeedback.set({ ok: true, message });
        toast.success(message);
      }
      await loadLinkedPullRequests();
    } catch (err) {
      const message = describeError(err);
      prActionError.set(message);
      toast.error(message);
    } finally {
      if (watchBusyKey() === key) watchBusyKey.set(null);
    }
  };

  const submitReview = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const pr = pullRequest();
    if (envId === null || threadId === null || pr === null || reviewSubmitting() || isArchived()) {
      return;
    }
    const verdict = reviewVerdict();
    const body = reviewBody().trim();
    if (verdict === "approve" && !pr.headSha) {
      prActionError.set("Approving requires a PR head commit SHA. Refresh and try again.");
      return;
    }
    if (verdict !== "approve" && body === "") {
      prActionError.set("Write a review summary before submitting.");
      return;
    }
    const generation = prGeneration;
    reviewSubmitting.set(true);
    prActionError.set(null);
    prActionFeedback.set(null);
    try {
      await props.registry.reviewThreadPullRequest(envId, threadId, {
        number: pr.number,
        repository: pr.repo,
        url: pr.url,
        verdict,
        ...(pr.headSha ? { expectedHeadSha: pr.headSha } : {}),
        ...(body !== "" ? { body } : {}),
      });
      if (generation !== prGeneration) return;
      reviewBody.set("");
      reviewFormOpen.set(false);
      const message = verdict === "request-changes" ? "Changes requested." : "Review submitted.";
      prActionFeedback.set({ ok: true, message });
      toast.success(message);
      activityRevision.set(activityRevision() + 1);
      await loadLinkedPullRequests();
    } catch (err) {
      if (generation === prGeneration) {
        const message = describeError(err);
        prActionError.set(message);
        toast.error(message);
      }
    } finally {
      if (generation === prGeneration) reviewSubmitting.set(false);
    }
  };

  const submitComment = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const pr = pullRequest();
    const body = commentBody().trim();
    if (
      envId === null ||
      threadId === null ||
      pr === null ||
      body === "" ||
      commentSubmitting() ||
      isArchived()
    ) {
      return;
    }
    const generation = prGeneration;
    commentSubmitting.set(true);
    prActionError.set(null);
    prActionFeedback.set(null);
    try {
      await props.registry.respondThreadPullRequest(envId, threadId, {
        number: pr.number,
        repository: pr.repo,
        url: pr.url,
        body,
      });
      if (generation !== prGeneration) return;
      commentBody.set("");
      commentFormOpen.set(false);
      prActionFeedback.set({ ok: true, message: "Comment posted." });
      toast.success("Comment posted.");
      activityRevision.set(activityRevision() + 1);
    } catch (err) {
      if (generation === prGeneration) {
        const message = describeError(err);
        prActionError.set(message);
        toast.error(message);
      }
    } finally {
      if (generation === prGeneration) commentSubmitting.set(false);
    }
  };

  const triggerMerge = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const pr = pullRequest();
    if (
      envId === null ||
      threadId === null ||
      pr === null ||
      pr.state !== "open" ||
      mergeBusy() ||
      isArchived()
    ) {
      return;
    }
    if (!mergeConfirmArmed()) {
      mergeConfirmArmed.set(true);
      clearMergeConfirmTimer();
      mergeConfirmTimer = setTimeout(() => {
        mergeConfirmTimer = null;
        mergeConfirmArmed.set(false);
      }, 4_000);
      return;
    }
    clearMergeConfirmTimer();
    mergeConfirmArmed.set(false);
    const generation = prGeneration;
    mergeBusy.set(true);
    prActionError.set(null);
    prActionFeedback.set(null);
    try {
      const result = await props.registry.mergeThreadPullRequest(envId, threadId, {
        number: pr.number,
        repository: pr.repo,
        url: pr.url,
        method: mergeMethod(),
        ...(pr.headSha ? { expectedHeadSha: pr.headSha } : {}),
      });
      if (generation !== prGeneration) return;
      const message = result.note ?? `Merged #${pr.number} (${mergeMethodLabel(mergeMethod())}).`;
      prActionFeedback.set({ ok: true, message });
      toast.success(message);
      activityRevision.set(activityRevision() + 1);
      await loadLinkedPullRequests();
    } catch (err) {
      if (generation === prGeneration) {
        const message = describeError(err);
        prActionError.set(message);
        toast.error(message);
      }
    } finally {
      if (generation === prGeneration) mergeBusy.set(false);
    }
  };

  const resolveTargetPullRequest = async (target: TargetPullRequestRequest) => {
    const envId = props.registry.activeEnvironmentId();
    const projectId = untracked(
      () => activeThread()?.projectId ?? props.registry.activeProjectId(),
    );
    if (envId === null || projectId === null) {
      abortTargetLookup();
      resolvedTargetPr.set(null);
      targetLoading.set(false);
      targetError.set("No active project to resolve pull request.");
      return;
    }
    abortTargetLookup();
    const mine = targetGeneration;
    const controller = new AbortController();
    targetAbort = controller;
    targetLoading.set(true);
    targetError.set(null);
    try {
      const info = await props.registry.resolveProjectPullRequest(
        envId,
        projectId,
        target.reference,
        controller.signal,
      );
      if (mine !== targetGeneration || controller.signal.aborted) return;
      resolvedTargetPr.set(info);
      if (info.headSha) seenHead.set(info.headSha);
    } catch (err) {
      if (mine !== targetGeneration || controller.signal.aborted) return;
      targetError.set(describeError(err));
    } finally {
      if (targetAbort === controller) targetAbort = undefined;
      if (mine === targetGeneration) targetLoading.set(false);
    }
  };

  const clearTargetPullRequest = () => {
    abortTargetLookup();
    lastTargetKey = "";
    resolvedTargetPr.set(null);
    targetLoading.set(false);
    targetError.set(null);
    props.onClearTargetPullRequest?.();
  };

  effect(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const projectId = activeThread()?.projectId ?? props.registry.activeProjectId();
    const target = props.targetPullRequest ?? null;
    const key =
      target === null
        ? ""
        : JSON.stringify([
            envId,
            threadId,
            projectId,
            target.reference,
            target.url ?? "",
            target.nonce,
          ]);
    if (key === lastTargetKey) return;
    lastTargetKey = key;
    untracked(() => {
      if (target === null) {
        abortTargetLookup();
        resolvedTargetPr.set(null);
        targetLoading.set(false);
        targetError.set(null);
        return;
      }
      if (pullRequestMatchesTarget(prSnapshot()?.pullRequest ?? null, target)) {
        abortTargetLookup();
        resolvedTargetPr.set(null);
        targetLoading.set(false);
        targetError.set(null);
        return;
      }
      resolvedTargetPr.set(null);
      void resolveTargetPullRequest(target);
    });
  });

  effect(() => {
    const branch = prSnapshot()?.branch;
    const url = pullRequest()?.url;
    if (
      (previousBranch !== undefined && branch !== previousBranch) ||
      (previousPrUrl && previousPrUrl !== url)
    ) {
      resetUiState({ keepTarget: true });
    }
    previousPrUrl = url;
    previousBranch = branch;
  });

  const refreshPullRequest = async (force = false) => {
    const target = props.targetPullRequest ?? null;
    if (target !== null && viewingLinkedPr()) {
      const generation = prGeneration;
      if (force) {
        prRefreshing.set(true);
        prActionError.set(null);
      }
      try {
        await resolveTargetPullRequest(target);
        if (force && generation === prGeneration) {
          activityRevision.set(activityRevision() + 1);
        }
      } finally {
        if (force && generation === prGeneration) prRefreshing.set(false);
      }
      return;
    }
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    const generation = prGeneration;
    if (force) {
      prRefreshing.set(true);
      prActionError.set(null);
    }
    try {
      const snapshot = await props.registry.fetchThreadPullRequest(envId, threadId, force);
      if (force && generation === prGeneration) {
        activityRevision.set(activityRevision() + 1);
        const head = snapshot?.pullRequest?.headSha;
        if (head && pullRequest()?.headSha === head) seenHead.set(head);
        await loadLinkedPullRequests();
      }
    } catch (err) {
      if (force && generation === prGeneration) prActionError.set(describeError(err));
    } finally {
      if (force && generation === prGeneration) prRefreshing.set(false);
    }
  };

  const updateReview = async () => {
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    const target = reviewTarget();
    if (
      !env ||
      !tid ||
      !target ||
      updatingReview() ||
      prRefreshing() ||
      activeThread()?.activeRunId ||
      isArchived() ||
      target.localSha === target.target.headSha
    ) {
      return;
    }
    const generation = prGeneration;
    updatingReview.set(true);
    prActionError.set(null);
    try {
      await props.registry.fastForwardReview(env, tid, target);
      toast.success("Worktree fast-forwarded to PR head.");
    } catch (err) {
      if (
        generation === prGeneration &&
        reviewTarget()?.target.headSha === target.target.headSha
      ) {
        const message = describeError(err);
        prActionError.set(message);
        toast.error(message);
      }
    } finally {
      if (generation === prGeneration) updatingReview.set(false);
    }
  };

  const loadCiLogs = async (options?: { runId?: string; checkName?: string }) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    const mine = ++ciLogsGeneration;
    const targetCheck = options ?? firstFailingCheck();
    mainTab.set("checks");
    ciLogsOpen.set(true);
    ciLogsLoading.set(true);
    ciLogsError.set(null);
    ciRerunFeedback.set(null);
    try {
      const response = await props.registry.fetchPullRequestCiLogs(envId, threadId, {
        ...(targetCheck?.runId ? { runId: targetCheck.runId } : {}),
        ...(targetCheck && "checkName" in targetCheck && targetCheck.checkName
          ? { checkName: targetCheck.checkName }
          : targetCheck && "name" in targetCheck && targetCheck.name
            ? { checkName: targetCheck.name }
            : {}),
      });
      if (mine !== ciLogsGeneration) return;
      ciLogsOutput.set(response.output || "(No log output returned.)");
      ciLogsSummary.set(response.summary);
      if (!response.ok) {
        ciLogsError.set(response.summary || "Unable to fetch CI logs.");
      }
    } catch (err) {
      if (mine !== ciLogsGeneration) return;
      ciLogsError.set(describeError(err));
    } finally {
      if (mine === ciLogsGeneration) {
        ciLogsLoading.set(false);
      }
    }
  };

  const rerunFailedCi = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null || ciRerunBusy() || pullRequest()?.forge !== "github") {
      return;
    }
    const generation = prGeneration;
    const failing = firstFailingCheck();
    ciRerunBusy.set(true);
    ciRerunFeedback.set(null);
    prActionError.set(null);
    try {
      const result = await props.registry.rerunPullRequestCi(envId, threadId, {
        failedOnly: true,
        ...(failing?.runId ? { runId: failing.runId } : {}),
      });
      if (generation !== prGeneration) return;
      const message = result.summary || (result.ok ? "Triggered CI rerun." : "CI rerun failed.");
      ciRerunFeedback.set({ ok: result.ok, message });
      if (result.ok) toast.success(message);
      else toast.error(message);
    } catch (err) {
      if (generation !== prGeneration) return;
      const message = describeError(err);
      ciRerunFeedback.set({ ok: false, message });
      toast.error(message);
    } finally {
      if (generation === prGeneration) ciRerunBusy.set(false);
    }
  };

  const copyToClipboard = (text: string, message: string, key?: "sha" | "branch") => {
    void Clipboard.writeText(text).then(
      () => {
        if (key !== undefined) {
          clearCopiedKeyTimer();
          copiedKey.set(key);
          copiedKeyTimer = setTimeout(() => {
            copiedKeyTimer = null;
            if (copiedKey() === key) copiedKey.set(null);
          }, 2000);
        }
        toast.success(message);
      },
      () => toast.error("Failed to copy to clipboard."),
    );
  };

  const handleDescriptionLinkPress = (url: string) => {
    const target = classifyMarkdownLinkUrl(url);
    if (target === null) return;
    switch (target.kind) {
      case "file": {
        const trimmed = target.path.trim();
        if (trimmed === "") return;
        quickPreviewFile.set({
          path: trimmed,
          ...(target.line !== undefined ? { line: target.line } : {}),
          ...(target.endLine !== undefined ? { endLine: target.endLine } : {}),
          ...(target.column !== undefined ? { column: target.column } : {}),
        });
        return;
      }
      case "pullRequest":
        void resolveTargetPullRequest({
          reference: target.reference,
          ...(target.url !== undefined ? { url: target.url } : {}),
          nonce: Date.now(),
        });
        return;
      case "external":
        openExternalUrl(target.url);
        return;
      default:
        return;
    }
  };

  const readWorkspaceFile = (path: string) => {
    const envId = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    if (envId === null || tid === null) {
      return Promise.reject(new Error("Workspace thread is unavailable."));
    }
    return props.registry.readFile(envId, tid, path, undefined, { allowMissing: true });
  };

  return (
    <View class="flex-1 min-h-0 flex-col bg-background" testID="pull-request-panel">
      {/* Linked PR resolving/error banner (once resolved, navigation integrates directly into the PR crumb bar) */}
      <If when={viewingLinkedPr() && (targetLoading() || targetError() !== null)}>
        <View
          testID="pr-linked-banner"
          class="shrink-0 gap-1.5 border-b border-border/60 bg-muted/35 px-4 py-2"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <If
                when={targetLoading()}
                else={
                  <UiIcon
                    name="gitPullRequest"
                    class="size-3.5 shrink-0 tint-muted-foreground"
                  />
                }
              >
                <Spinner class="size-3.5 shrink-0" accessibilityLabel="Resolving pull request" />
              </If>
              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {targetBannerLabel()}
              </Text>
            </View>
            <Button
              size="xs"
              variant="ghost"
              label="Back to thread PR"
              testID="pr-linked-back"
              class="h-6 shrink-0 px-2 text-xs"
              onPress={clearTargetPullRequest}
            />
          </View>
          <If when={targetError() !== null}>
            <Alert
              variant="destructive"
              class="flex-row items-center justify-between gap-2 px-2.5 py-2"
            >
              <AlertDescription
                description={targetError()}
                class="min-w-0 flex-1 text-xs leading-relaxed select-text"
              />
              <If when={isHttpUrl(props.targetPullRequest?.url)}>
                <Button
                  size="xs"
                  variant="outline"
                  label="Open in browser"
                  testID="pr-linked-open-browser"
                  class="h-6 shrink-0 px-2 text-xs"
                  onPress={() => openExternalUrl(props.targetPullRequest?.url ?? "")}
                />
              </If>
            </Alert>
          </If>
        </View>
      </If>

      {/* Linked PR pills strip (visible whenever this thread has linked PRs) */}
      <If when={linkedPullRequests().length > 0}>
        <View
          testID="pr-linked-list"
          class="shrink-0 flex-row flex-wrap items-center gap-1.5 border-b border-border/60 bg-muted/20 px-3 py-1.5"
        >
          <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">Linked</Text>
          <Each of={linkedPullRequests()} key={(link) => `${link.host}/${link.repository}#${link.number}`}>
            {(link) => {
              const watching = () => Boolean(link().watch);
              const watchLabel = () => watchStatusBadgeLabel(link());
              const key = () => `${link().repository}#${link().number}`;
              return (
                <View
                  testID={`pr-linked-pill-${link().number}`}
                  class="flex-row items-center gap-1 rounded-full border border-border/70 bg-background px-2 py-0.5"
                >
                  <BaseButton
                    onPress={() => openExternalUrl(link().url)}
                    accessibilityLabel={`Open linked pull request #${link().number}`}
                    class="flex-row items-center gap-1"
                  >
                    <Text class="text-xs font-mono font-medium text-foreground">
                      {`#${link().number}`}
                    </Text>
                  </BaseButton>
                  <If when={watchLabel()}>
                    {(label) => (
                      <UiBadge
                        label={label()}
                        tone="info"
                        testID={`pr-watch-badge-${link().number}`}
                      />
                    )}
                  </If>
                  <Button
                    size="xs"
                    variant="ghost"
                    label={watching() ? "Unwatch" : "Watch"}
                    disabled={isArchived() || watchBusyKey() !== null}
                    testID={`pr-watch-toggle-${link().number}`}
                    class="h-5 px-1.5 text-[11px]"
                    onPress={() =>
                      void toggleWatch({
                        number: link().number,
                        url: link().url,
                        repository: link().repository,
                        watching: watching(),
                      })
                    }
                  >
                    <If when={watchBusyKey() === key()}>
                      <Spinner class="size-2.5" accessibilityLabel="Updating watch state" />
                    </If>
                  </Button>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={pullRequest()}>
        {(pr) => {
          const stateVisual = () => prStateVisual(pr().state);
          const ciVisual = () => ciStatusVisual(pr().ciStatus);
          const reviewBadge = () => prReviewBadge(pr().reviewState);
          const activeWatchLabel = () => watchStatusBadgeLabel(activeLinkedPr());
          const activeWatching = () => Boolean(activeLinkedPr()?.watch);
          const activeWatchKey = () => `${pr().repo}#${pr().number}`;
          const updatedLabel = () => formatRelativeTime(pr().updatedAt);
          const canMerge = () => pr().state === "open" && !isArchived() && !mergeBusy();
          const hasDiffStat = () =>
            pr().changedFiles !== undefined ||
            pr().additions !== undefined ||
            pr().deletions !== undefined;
          const codeTabLabel = () =>
            pr().changedFiles !== undefined ? `Code (${pr().changedFiles})` : "Code";
          const checksLabel = () => checksStatusLineText(pr());
          const bodyText = () => pr().body?.trim() ?? "";
          return (
            <View class="flex-1 min-h-0 flex-col">
              {/* Header (T3 PullRequestDetailCrumbs + PullRequestDetailHeaderBody style) */}
              <View class="shrink-0 px-4 pt-3 pb-3.5">
                {/* Top crumb & actions row */}
                <View
                  testID={viewingLinkedPr() ? "pr-linked-banner" : undefined}
                  class="flex-row items-center justify-between gap-2"
                >
                  <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-1.5">
                    <If when={viewingLinkedPr()}>
                      <UiTooltip
                        text="Back to thread PR"
                        side="bottom"
                        align="start"
                        trigger={
                          <UiIconButton
                            icon="arrowLeft"
                            size="xs"
                            accessibilityLabel="Back to thread PR"
                            onPress={clearTargetPullRequest}
                            testID="pr-linked-back"
                          />
                        }
                      />
                    </If>
                    <UiIcon
                      name={stateVisual().icon}
                      class={`size-3.5 shrink-0 ${stateVisual().iconTintClass}`}
                    />
                    <Text class="min-w-0 truncate text-xs font-medium text-muted-foreground">
                      {pr().repo}
                    </Text>
                    <UiTooltip
                      text="Open on host"
                      side="bottom"
                      trigger={
                        <BaseButton
                          onPress={() => openExternalUrl(pr().url)}
                          accessibilityLabel={`Open pull request #${pr().number} on host`}
                          class="flex-row items-center gap-0.5 rounded px-0.5 hover:underline"
                        >
                          <Text
                            class={`text-xs font-mono font-semibold ${stateVisual().numberTextClass}`}
                          >
                            {`#${pr().number}`}
                          </Text>
                        </BaseButton>
                      }
                    />
                    <Badge
                      variant="outline"
                      label={stateVisual().label}
                      class={`h-5 px-1.5 text-[11px] font-medium ${stateVisual().badgeClass}`}
                    />
                    <If when={reviewBadge()}>
                      {(badge) => <UiBadge label={badge().label} tone={badge().tone} />}
                    </If>
                    <If when={activeWatchLabel()}>
                      {(badgeLabel) => (
                        <UiBadge label={badgeLabel()} tone="info" testID="pr-header-watch-badge" />
                      )}
                    </If>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-0.5">
                    <UiTooltip
                      text={activeWatching() ? "Stop watching" : "Watch PR"}
                      side="bottom"
                      trigger={
                        <UiIconButton
                          icon={activeWatching() ? "eyeOff" : "eye"}
                          size="xs"
                          active={activeWatching()}
                          disabled={isArchived() || watchBusyKey() !== null}
                          accessibilityLabel={
                            activeWatching() ? "Stop watching pull request" : "Watch pull request"
                          }
                          onPress={() =>
                            void toggleWatch({
                              number: pr().number,
                              url: pr().url,
                              repository: pr().repo,
                              watching: activeWatching(),
                            })
                          }
                          testID="pr-header-watch-toggle"
                        />
                      }
                    />
                    <UiTooltip
                      text="Refresh PR"
                      side="bottom"
                      align="end"
                      trigger={
                        <UiIconButton
                          icon="refresh"
                          iconMotion={prRefreshing() ? "spin" : undefined}
                          size="xs"
                          disabled={prRefreshing()}
                          accessibilityLabel="Refresh pull request"
                          onPress={() => void refreshPullRequest(true)}
                          testID="pr-refresh"
                        />
                      }
                    />
                    <UiTooltip
                      text="Open in browser"
                      side="bottom"
                      align="end"
                      trigger={
                        <UiIconButton
                          icon="externalLink"
                          size="xs"
                          accessibilityLabel="Open pull request in browser"
                          onPress={() => openExternalUrl(pr().url)}
                          testID="pr-open-browser"
                        />
                      }
                    />
                  </View>
                </View>

                {/* PR Title */}
                <Text class="mt-2 text-base font-semibold leading-snug text-foreground select-text">
                  {pr().title}
                </Text>

                {/* Author, timestamp & copyable head SHA */}
                <View class="mt-1.5 flex-row flex-wrap items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <If when={Boolean(pr().author)}>
                      <Text class="text-xs font-medium text-foreground/80">
                        {`@${pr().author}`}
                      </Text>
                    </If>
                    <If when={Boolean(pr().author) && updatedLabel() !== ""}>
                      <Text class="text-xs text-muted-foreground/60">·</Text>
                    </If>
                    <If when={updatedLabel() !== ""}>
                      <Text class="text-xs text-muted-foreground">
                        {`updated ${updatedLabel()}`}
                      </Text>
                    </If>
                    <If when={pr().isCrossRepository === true}>
                      <Text
                        testID="pr-source-repository"
                        class="min-w-0 truncate text-xs text-muted-foreground"
                      >
                        {`· Fork ${pr().headRepositoryNameWithOwner ?? pr().headRepositoryOwnerLogin ?? "source"}`}
                      </Text>
                    </If>
                  </View>
                  <If when={pr().headSha}>
                    {(sha) => (
                      <UiTooltip
                        text={`Copy ${sha()}`}
                        side="bottom"
                        align="end"
                        trigger={
                          <BaseButton
                            onPress={() => copyToClipboard(sha(), "Commit SHA copied", "sha")}
                            accessibilityLabel={`Copy pull request head ${sha()}`}
                            class="shrink-0 flex-row items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 transition hover:bg-muted"
                          >
                            <If when={copiedKey() === "sha"}>
                              <UiIcon
                                name="check"
                                motion="pop"
                                class="size-3 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                              />
                            </If>
                            <Text
                              testID="pr-head-sha"
                              class="text-[11px] font-mono text-muted-foreground select-text"
                            >
                              {sha().slice(0, 8)}
                            </Text>
                          </BaseButton>
                        }
                      />
                    )}
                  </If>
                </View>

                {/* Base <- Head branch & diffstat */}
                <View class="mt-3 flex-row items-center justify-between gap-3">
                  <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <Text
                      class="shrink-0 rounded bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                      accessibilityLabel={`Base branch ${pr().baseBranch}`}
                    >
                      {pr().baseBranch}
                    </Text>
                    <UiIcon
                      name="arrowLeft"
                      class="size-3 shrink-0 tint-muted-foreground/70"
                    />
                    <UiTooltip
                      text={`Copy ${pr().headBranch}`}
                      side="bottom"
                      align="start"
                      trigger={
                        <BaseButton
                          onPress={() => copyToClipboard(pr().headBranch, "Branch name copied", "branch")}
                          accessibilityLabel={`Copy head branch ${pr().headBranch}`}
                          class="min-w-0 shrink flex-row items-center gap-1 rounded bg-muted/50 px-1.5 py-0.5 transition hover:bg-muted"
                        >
                          <Text class="truncate font-mono text-[11px] text-foreground/80">
                            {pr().headBranch}
                          </Text>
                          <If when={copiedKey() === "branch"}>
                            <UiIcon
                              name="check"
                              motion="pop"
                              class="size-3 shrink-0 tint-emerald-600 dark:tint-emerald-400"
                            />
                          </If>
                        </BaseButton>
                      }
                    />
                  </View>
                  <If when={hasDiffStat()}>
                    <View class="shrink-0 flex-row items-center gap-2">
                      <If when={pr().changedFiles !== undefined}>
                        <View class="flex-row items-center gap-1">
                          <UiIcon
                            name="fileDiff"
                            class="size-3.5 shrink-0 tint-muted-foreground"
                          />
                          <Text class="text-xs text-muted-foreground tabular-nums">
                            {`${pr().changedFiles} ${pr().changedFiles === 1 ? "file" : "files"}`}
                          </Text>
                        </View>
                      </If>
                      <View class="flex-row items-center gap-1.5">
                        <If when={pr().additions !== undefined}>
                          <Text class="text-xs font-mono font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                            {`+${pr().additions}`}
                          </Text>
                        </If>
                        <If when={pr().deletions !== undefined}>
                          <Text class="text-xs font-mono font-medium tabular-nums text-rose-600 dark:text-rose-400">
                            {`-${pr().deletions}`}
                          </Text>
                        </If>
                      </View>
                    </View>
                  </If>
                </View>
              </View>

              <If when={reviewTarget()}>
                {(review) => (
                  <View class="shrink-0 flex-row items-center gap-2 border-t border-border/60 px-3 py-1.5">
                    <Text
                      role="status"
                      testID="pr-review-local"
                      class="flex-1 min-w-0 truncate text-xs text-muted-foreground"
                    >
                      {review().localSha === review().target.headSha
                        ? "Worktree at PR head"
                        : `Worktree ${review().localSha.slice(0, 10)} → ${review().target.headSha.slice(0, 10)}`}
                    </Text>
                    <If when={review().localSha !== review().target.headSha}>
                      <Button
                        size="xs"
                        variant="secondary"
                        label="Fast-forward worktree"
                        testID="pr-fast-forward"
                        disabled={
                          updatingReview() ||
                          prRefreshing() ||
                          !!activeThread()?.activeRunId ||
                          isArchived()
                        }
                        class="h-6 px-2 text-xs"
                        onPress={() => void updateReview()}
                      >
                        <If when={updatingReview()}>
                          <Spinner class="size-3" accessibilityLabel="Fast-forwarding worktree" />
                        </If>
                      </Button>
                    </If>
                  </View>
                )}
              </If>

              <If when={unseenHead()}>
                <View
                  testID="pr-new-head"
                  class="shrink-0 flex-row items-center gap-2 border-t border-border/60 bg-muted/30 px-3 py-1.5"
                >
                  <Text role="status" class="flex-1 min-w-0 text-xs text-muted-foreground">
                    New commits available
                  </Text>
                  <Button
                    size="xs"
                    variant="secondary"
                    label="Load new commits"
                    testID="pr-load-head"
                    disabled={prRefreshing()}
                    class="h-6 px-2 text-xs"
                    onPress={() => void refreshPullRequest(true)}
                  />
                </View>
              </If>

              {/* Remote PR Actions bar: Review, Comment, Merge (branch-bound to the thread's checked-out PR) */}
              <If when={!isForeignLinkedPr()}>
              <View
                testID="pr-actions-section"
                class="shrink-0 gap-1.5 border-t border-border/60 px-3 py-1.5"
              >
                <View class="flex-row flex-wrap items-center justify-between gap-1.5">
                  <View class="flex-row items-center gap-1">
                    <Button
                      size="xs"
                      variant={reviewFormOpen() ? "default" : "outline"}
                      label="Review"
                      disabled={isArchived()}
                      testID="pr-review-toggle"
                      class="h-6 px-2 text-xs"
                      onPress={() => {
                        const nextOpen = !reviewFormOpen();
                        reviewFormOpen.set(nextOpen);
                        if (nextOpen) commentFormOpen.set(false);
                      }}
                    />
                    <Button
                      size="xs"
                      variant={commentFormOpen() ? "default" : "outline"}
                      label="Comment"
                      disabled={isArchived()}
                      testID="pr-comment-toggle"
                      class="h-6 px-2 text-xs"
                      onPress={() => {
                        const nextOpen = !commentFormOpen();
                        commentFormOpen.set(nextOpen);
                        if (nextOpen) reviewFormOpen.set(false);
                      }}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      label={activeWatching() ? "Unwatch" : "Watch"}
                      disabled={isArchived() || watchBusyKey() !== null}
                      testID="pr-actions-watch-toggle"
                      class="h-6 px-2 text-xs"
                      onPress={() =>
                        void toggleWatch({
                          number: pr().number,
                          url: pr().url,
                          repository: pr().repo,
                          watching: activeWatching(),
                        })
                      }
                    >
                      <If when={watchBusyKey() === activeWatchKey()}>
                        <Spinner class="size-3" accessibilityLabel="Updating watch state" />
                      </If>
                    </Button>
                  </View>
                  <View class="flex-row items-center gap-1.5">
                    <View testID="pr-merge-method">
                      <Select
                        size="sm"
                        items={MERGE_METHOD_ITEMS}
                        value={mergeMethod()}
                        disabled={!canMerge()}
                        onValueChange={({ value }) => {
                          if (value === "squash" || value === "merge" || value === "rebase") {
                            mergeMethod.set(value);
                            mergeConfirmArmed.set(false);
                            clearMergeConfirmTimer();
                          }
                        }}
                        accessibilityLabel="Merge method"
                        class="h-6 w-24 text-xs"
                      />
                    </View>
                    <Button
                      size="xs"
                      variant={mergeConfirmArmed() ? "destructive" : "default"}
                      label={
                        mergeBusy()
                          ? "Merging…"
                          : mergeConfirmArmed()
                            ? "Confirm merge?"
                            : pr().state === "merged"
                              ? "Merged"
                              : "Merge"
                      }
                      disabled={!canMerge()}
                      testID="pr-merge-submit"
                      class="h-6 px-2.5 text-xs"
                      onPress={() => void triggerMerge()}
                    >
                      <If when={mergeBusy()}>
                        <Spinner class="size-3" accessibilityLabel="Merging pull request" />
                      </If>
                    </Button>
                  </View>
                </View>

                <If when={reviewFormOpen()}>
                  <Card
                    testID="pr-review-form"
                    class="gap-0 rounded-lg border-border/60 bg-muted/25 py-0 shadow-none"
                  >
                    <CardContent class="gap-2 p-2">
                      <View class="flex-row flex-wrap items-center gap-1">
                        <Each of={REVIEW_VERDICT_OPTIONS} key={(opt) => opt.value}>
                          {(opt) => (
                            <Button
                              size="xs"
                              variant={reviewVerdict() === opt().value ? "default" : "outline"}
                              label={opt().label}
                              disabled={
                                reviewSubmitting() ||
                                (opt().value === "approve" && !pr().headSha)
                              }
                              testID={`pr-review-verdict-${opt().value}`}
                              class="h-6 px-2 text-xs"
                              onPress={() => reviewVerdict.set(opt().value)}
                            />
                          )}
                        </Each>
                      </View>
                      <Textarea
                        testID="pr-review-body"
                        value={reviewBody()}
                        onChange={({ value }) => reviewBody.set(value)}
                        placeholder={
                          reviewVerdict() === "approve"
                            ? "Summarize your review (optional)"
                            : "Summarize your review"
                        }
                        disabled={reviewSubmitting()}
                        class="min-h-14 w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
                      />
                      <View class="flex-row items-center justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          label="Cancel"
                          disabled={reviewSubmitting()}
                          class="h-6 px-2 text-xs"
                          onPress={() => reviewFormOpen.set(false)}
                        />
                        <Button
                          size="xs"
                          variant="default"
                          label={reviewSubmitting() ? "Submitting…" : "Submit review"}
                          disabled={
                            reviewSubmitting() ||
                            (reviewVerdict() === "approve"
                              ? !pr().headSha
                              : reviewBody().trim() === "")
                          }
                          testID="pr-review-submit"
                          class="h-6 px-2.5 text-xs"
                          onPress={() => void submitReview()}
                        >
                          <If when={reviewSubmitting()}>
                            <Spinner class="size-3" accessibilityLabel="Submitting review" />
                          </If>
                        </Button>
                      </View>
                    </CardContent>
                  </Card>
                </If>

                <If when={commentFormOpen()}>
                  <Card
                    testID="pr-comment-form"
                    class="gap-0 rounded-lg border-border/60 bg-muted/25 py-0 shadow-none"
                  >
                    <CardContent class="gap-2 p-2">
                      <Textarea
                        testID="pr-comment-body"
                        value={commentBody()}
                        onChange={({ value }) => commentBody.set(value)}
                        placeholder="Leave a comment…"
                        disabled={commentSubmitting()}
                        class="min-h-14 w-full rounded-md border border-input bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground"
                      />
                      <View class="flex-row items-center justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          label="Cancel"
                          disabled={commentSubmitting()}
                          class="h-6 px-2 text-xs"
                          onPress={() => commentFormOpen.set(false)}
                        />
                        <Button
                          size="xs"
                          variant="default"
                          label={commentSubmitting() ? "Posting…" : "Post comment"}
                          disabled={commentSubmitting() || commentBody().trim() === ""}
                          testID="pr-comment-submit"
                          class="h-6 px-2.5 text-xs"
                          onPress={() => void submitComment()}
                        >
                          <If when={commentSubmitting()}>
                            <Spinner class="size-3" accessibilityLabel="Posting comment" />
                          </If>
                        </Button>
                      </View>
                    </CardContent>
                  </Card>
                </If>
              </View>
              </If>

              <If
                when={
                  prActionError() !== null ||
                  prActionFeedback() !== null ||
                  ciRerunFeedback() !== null
                }
              >
                <View class="shrink-0 gap-1.5 border-t border-border/60 px-3 py-1.5">
                  <UiErrorBanner message={prActionError()} />
                  <If when={prActionFeedback()}>
                    {(fb) => (
                      <UiErrorBanner
                        message={fb().message}
                        tone={fb().ok ? "success" : "error"}
                      />
                    )}
                  </If>
                  <If when={ciRerunFeedback()}>
                    {(fb) => (
                      <UiErrorBanner
                        message={fb().message}
                        tone={fb().ok ? "success" : "error"}
                      />
                    )}
                  </If>
                </View>
              </If>

              {/* T3 Segmented Tab Bar (PullRequestDetailTabBar style) */}
              <View class="shrink-0 flex-row items-center justify-between gap-2 border-y border-border/60 px-4 py-2">
                <View
                  role="tablist"
                  accessibilityLabel="Pull request sections"
                  class="flex-row items-center gap-0.5 rounded-lg bg-muted/60 p-0.5"
                >
                  <Button
                    size="xs"
                    variant="ghost"
                    label="Summary"
                    testID="pr-tab-summary"
                    accessibilityState={{ selected: effectiveMainTab() === "summary" }}
                    onPress={() => {
                      mainTab.set("summary");
                      ciLogsOpen.set(false);
                    }}
                    class={`h-6 rounded-md px-2.5 text-xs ${
                      effectiveMainTab() === "summary"
                        ? "bg-background text-foreground font-medium shadow-xs hover:bg-background"
                        : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                    }`}
                  />
                  <Button
                    size="xs"
                    variant="ghost"
                    label={codeTabLabel()}
                    testID="pr-tab-code"
                    accessibilityState={{ selected: effectiveMainTab() === "code" }}
                    onPress={() => {
                      mainTab.set("code");
                      ciLogsOpen.set(false);
                    }}
                    class={`h-6 rounded-md px-2.5 text-xs tabular-nums ${
                      effectiveMainTab() === "code"
                        ? "bg-background text-foreground font-medium shadow-xs hover:bg-background"
                        : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                    }`}
                  />
                  <If when={artifactsAvailable()}>
                    <Button
                      size="xs"
                      variant="ghost"
                      label="Artifacts"
                      testID="pr-tab-artifacts"
                      accessibilityState={{ selected: effectiveMainTab() === "artifacts" }}
                      onPress={() => {
                        mainTab.set("artifacts");
                        ciLogsOpen.set(false);
                      }}
                      class={`h-6 rounded-md px-2.5 text-xs ${
                        effectiveMainTab() === "artifacts"
                          ? "bg-background text-foreground font-medium shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                      }`}
                    />
                  </If>
                </View>

                <Button
                  size="xs"
                  variant={effectiveMainTab() === "checks" ? "secondary" : "ghost"}
                  testID="pr-tab-checks"
                  accessibilityState={{ selected: effectiveMainTab() === "checks" }}
                  accessibilityLabel={`Checks: ${checksLabel()}`}
                  onPress={() => {
                    if (effectiveMainTab() === "checks") {
                      mainTab.set("summary");
                      ciLogsOpen.set(false);
                    } else {
                      mainTab.set("checks");
                    }
                  }}
                  class="h-6 shrink-0 gap-1.5 rounded-md px-2 text-xs"
                >
                  <UiIcon
                    name={pr().ciStatus === "pending" ? "refresh" : ciVisual().icon}
                    motion={pr().ciStatus === "pending" ? "spin" : undefined}
                    class={`size-3.5 shrink-0 ${ciVisual().iconTintClass}`}
                  />
                  <Text class={`text-xs font-medium tabular-nums ${ciVisual().textClass}`}>
                    {checksLabel()}
                  </Text>
                </Button>
              </View>

              {/* Tab Content */}
              <View class="flex-1 min-h-0 flex-col">
                <If when={effectiveMainTab() === "summary"}>
                  <If
                    when={!isForeignLinkedPr()}
                    else={
                      <Scroll class="flex-1 min-h-0" contentClass="px-4 pt-3 pb-6 gap-4">
                        {/* Borderless T3 PullRequestSection for Description — full height, zero clipping */}
                        <View testID="pr-summary-body" class="gap-2">
                          <Collapsible
                            open={descriptionOpen()}
                            onOpenChange={({ open }) => descriptionOpen.set(open)}
                          >
                            <CollapsibleTrigger class="flex-row items-center gap-1.5 py-1 transition hover:opacity-80">
                              <Text class="text-xs font-medium text-muted-foreground">
                                Description
                              </Text>
                              <UiIcon
                                name="chevronRight"
                                rotateDeg={() => resolveChevronRotateDeg(descriptionOpen())}
                                class="size-3.5 shrink-0 tint-muted-foreground/70"
                              />
                            </CollapsibleTrigger>
                            <CollapsibleContent class="pt-1.5">
                              <If when={bodyText() !== ""}>
                                <TimelineMarkdown
                                  markdown={bodyText()}
                                  streaming={false}
                                  compact
                                  defaultRepo={pr().repo}
                                  onLinkPress={handleDescriptionLinkPress}
                                />
                              </If>
                              <If when={bodyText() === ""}>
                                <Text class="text-xs italic text-muted-foreground">
                                  No description provided.
                                </Text>
                              </If>
                            </CollapsibleContent>
                          </Collapsible>
                        </View>

                        {/* Quiet inline footer note for non-checked-out linked PRs */}
                        <View
                          testID="pr-linked-summary-note"
                          class="flex-row flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3"
                        >
                          <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                            Discussion threads are available when this branch is checked out.
                          </Text>
                          <Button
                            size="xs"
                            variant="ghost"
                            label="Open on host"
                            testID="pr-linked-summary-open-browser"
                            class="h-6 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                            onPress={() => openExternalUrl(pr().url)}
                          >
                            <UiIcon
                              name="externalLink"
                              class="size-3 shrink-0 tint-muted-foreground"
                            />
                          </Button>
                        </View>
                      </Scroll>
                    }
                  >
                    <View class="flex-1 min-h-0 flex-col">
                      {/* Borderless collapsible Description section */}
                      <View
                        testID="pr-summary-body"
                        class="shrink-0 border-b border-border/60 px-4 py-2"
                      >
                        <Collapsible
                          open={descriptionOpen()}
                          onOpenChange={({ open }) => descriptionOpen.set(open)}
                        >
                          <CollapsibleTrigger class="flex-row items-center gap-1.5 py-0.5 transition hover:opacity-80">
                            <Text class="text-xs font-medium text-muted-foreground">
                              Description
                            </Text>
                            <UiIcon
                              name="chevronRight"
                              rotateDeg={() => resolveChevronRotateDeg(descriptionOpen())}
                              class="size-3.5 shrink-0 tint-muted-foreground/70"
                            />
                          </CollapsibleTrigger>
                          <CollapsibleContent class="pt-1.5">
                            <Scroll style={{ maxHeight: 300 }} contentClass="pb-1">
                              <If when={bodyText() !== ""}>
                                <TimelineMarkdown
                                  markdown={bodyText()}
                                  streaming={false}
                                  compact
                                  defaultRepo={pr().repo}
                                  onLinkPress={handleDescriptionLinkPress}
                                />
                              </If>
                              <If when={bodyText() === ""}>
                                <Text class="text-xs italic text-muted-foreground">
                                  No description provided.
                                </Text>
                              </If>
                            </Scroll>
                          </CollapsibleContent>
                        </Collapsible>
                      </View>

                      {/* Activity / Conversation sub-bar */}
                      <View class="flex-1 min-h-0 flex-col gap-2 px-4 pt-2 pb-2">
                        <Tabs
                          value={effectiveSummaryActivityTab()}
                          onValueChange={({ value }) => {
                            if (
                              value === "threads" ||
                              value === "comments" ||
                              value === "reviews" ||
                              value === "commits"
                            ) {
                              summaryActivityTab.set(value);
                            }
                          }}
                          class="shrink-0"
                        >
                          <TabsList
                            variant="line"
                            accessibilityLabel="Pull request activity"
                            class="h-7 w-full justify-start gap-0.5 border-b border-border/50 bg-transparent p-0"
                          >
                            <If when={pr().forge === "github"}>
                              <TabsTrigger
                                value="threads"
                                label="Threads"
                                testID="pr-tab-threads"
                                class="h-7 px-2 text-xs"
                              />
                            </If>
                            <Each of={ACTIVITY_TABS} key={(kind) => kind}>
                              {(kind) => (
                                <TabsTrigger
                                  value={kind()}
                                  label={kind()[0]!.toUpperCase() + kind().slice(1)}
                                  testID={`pr-tab-${kind()}`}
                                  class="h-7 px-2 text-xs"
                                />
                              )}
                            </Each>
                          </TabsList>
                        </Tabs>

                        <If
                          when={
                            effectiveSummaryActivityTab() === "threads" && pr().forge === "github"
                          }
                        >
                          <PullRequestDiscussions
                            registry={props.registry}
                            pr={pr()}
                            revision={activityRevision()}
                            disabled={isArchived()}
                          />
                        </If>
                        <If when={effectiveSummaryActivityTab() !== "threads"}>
                          <PullRequestActivityList
                            registry={props.registry}
                            pr={pr()}
                            waitForHead={
                              effectiveSummaryActivityTab() === "commits" && !!unseenHead()
                            }
                            kind={effectiveSummaryActivityTab() as PullRequestActivityKind}
                            revision={activityRevision()}
                          />
                        </If>
                      </View>
                    </View>
                  </If>
                </If>

                <If when={effectiveMainTab() === "code"}>
                  <View class="flex-1 min-h-0 flex-col">
                    <PullRequestCodeTab
                      registry={props.registry}
                      pr={pr()}
                      revision={activityRevision()}
                    />
                  </View>
                </If>

                <If when={effectiveMainTab() === "artifacts" && artifactsAvailable()}>
                  <View class="flex-1 min-h-0 flex-col px-3 py-2">
                    <PullRequestActivityList
                      registry={props.registry}
                      pr={pr()}
                      waitForHead={!!unseenHead()}
                      kind="artifacts"
                      revision={activityRevision()}
                    />
                  </View>
                </If>

                <If when={effectiveMainTab() === "checks"}>
                  <View class="flex-1 min-h-0 flex-col gap-2 px-4 py-2.5">
                    <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-1.5">
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <Button
                          size="xs"
                          variant="ghost"
                          label="Back to Summary"
                          class="h-6 px-2 text-xs"
                          onPress={() => {
                            mainTab.set("summary");
                            ciLogsOpen.set(false);
                          }}
                        />
                        <Text class="min-w-0 truncate text-[11px] text-muted-foreground tabular-nums">
                          {`${pr().checksPassed} passed, ${pr().checksFailed} failed, ${pr().checksPending} pending`}
                        </Text>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <Button
                          size="xs"
                          variant="outline"
                          label={
                            ciLogsLoading()
                              ? "Loading…"
                              : pr().forge === "forgejo"
                                ? "View CI tasks"
                                : "View CI Logs"
                          }
                          disabled={ciLogsLoading()}
                          onPress={() => void loadCiLogs()}
                          testID="pr-view-ci-logs"
                          class="h-6 px-2 text-xs"
                        >
                          <If when={ciLogsLoading()}>
                            <Spinner class="size-3" accessibilityLabel="Loading CI logs" />
                          </If>
                        </Button>
                        <If when={pr().forge === "github"}>
                          <Button
                            size="xs"
                            variant="default"
                            label={ciRerunBusy() ? "Rerunning…" : "Rerun failed CI"}
                            disabled={ciRerunBusy()}
                            onPress={() => void rerunFailedCi()}
                            testID="pr-rerun-ci"
                            class="h-6 px-2 text-xs"
                          >
                            <If when={ciRerunBusy()}>
                              <Spinner class="size-3" accessibilityLabel="Rerunning CI" />
                            </If>
                          </Button>
                        </If>
                      </View>
                    </View>

                    <If when={ciLogsOpen()}>
                      <View class="flex-1 min-h-0 gap-1.5">
                        <View class="shrink-0 flex-row items-center justify-between gap-2">
                          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
                            {ciLogsSummary() || "CI Logs"}
                          </Text>
                          <Button
                            size="xs"
                            variant="ghost"
                            label="Back to checks"
                            class="h-6 px-2 text-xs"
                            onPress={() => ciLogsOpen.set(false)}
                          />
                        </View>
                        <UiErrorBanner message={ciLogsError()} />
                        <Scroll
                          testID="pr-ci-logs"
                          class="flex-1 min-h-0 rounded-lg border border-border/70 bg-muted/40"
                          contentClass="p-2.5"
                        >
                          <If
                            when={ciLogsLoading()}
                            else={
                              <Text class="font-mono text-xs leading-relaxed text-foreground select-text">
                                {ciLogsOutput()}
                              </Text>
                            }
                          >
                            <View class="flex-row items-center gap-2">
                              <Spinner class="size-3.5" accessibilityLabel="Fetching CI logs" />
                              <Text class="font-mono text-xs text-muted-foreground">Fetching CI logs…</Text>
                            </View>
                          </If>
                        </Scroll>
                      </View>
                    </If>

                    <If when={!ciLogsOpen()}>
                      <Scroll
                        class="flex-1 min-h-0 rounded-lg border border-border/60 bg-background/50"
                        contentClass="gap-1 p-1.5"
                      >
                        <If when={sortedChecks().length === 0}>
                          <Empty class="border-0 py-6">
                            <EmptyHeader class="gap-1">
                              <EmptyTitle title="No checks reported" class="text-xs font-medium" />
                            </EmptyHeader>
                          </Empty>
                        </If>
                        <Each
                          of={sortedChecks()}
                          key={(check) => `${check.runId ?? ""}:${check.name}`}
                        >
                          {(check) => (
                            <View class="flex-row items-center gap-2 rounded-md px-2 py-1 hover:bg-accent/50">
                              <If
                                when={check().status === "pending"}
                                else={
                                  <View
                                    class="size-2 shrink-0 rounded-full"
                                    classList={ciStatusDotClass(check().status)}
                                  />
                                }
                              >
                                <UiIcon
                                  name="refresh"
                                  motion="spin"
                                  class="size-3 shrink-0 tint-amber-600 dark:tint-amber-400"
                                />
                              </If>
                              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                                {check().name}
                              </Text>
                              <UiBadge
                                label={ciCheckStatusLabel(check())}
                                tone={
                                  check().status === "passing"
                                    ? "success"
                                    : check().status === "failing"
                                      ? "danger"
                                      : check().status === "pending"
                                        ? "warning"
                                        : "neutral"
                                }
                                mono
                              />
                              <If
                                when={
                                  pr().forge === "github" &&
                                  (Boolean(check().runId) || check().status === "failing")
                                }
                              >
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  label="Logs"
                                  class="h-5 px-1.5 text-[11px]"
                                  onPress={() =>
                                    void loadCiLogs({
                                      ...(check().runId ? { runId: check().runId } : {}),
                                      checkName: check().name,
                                    })
                                  }
                                />
                              </If>
                              <If when={Boolean(check().detailsUrl)}>
                                <UiTooltip
                                  text="Open check details"
                                  side="bottom"
                                  align="end"
                                  trigger={
                                    <UiIconButton
                                      icon="externalLink"
                                      size="xs"
                                      accessibilityLabel={`Open ${check().name} details`}
                                      onPress={() => openExternalUrl(check().detailsUrl ?? "")}
                                    />
                                  }
                                />
                              </If>
                            </View>
                          )}
                        </Each>
                      </Scroll>
                    </If>
                  </View>
                </If>
              </View>
            </View>
          );
        }}
      </If>

      <If when={pullRequest() === null && !targetLoading() && targetError() === null}>
        <If when={prActionError() !== null || prActionFeedback() !== null}>
          <View class="shrink-0 gap-1.5 border-b border-border/60 px-3 py-1.5">
            <UiErrorBanner message={prActionError()} />
            <If when={prActionFeedback()}>
              {(fb) => (
                <UiErrorBanner
                  message={fb().message}
                  tone={fb().ok ? "success" : "error"}
                />
              )}
            </If>
          </View>
        </If>
        <Empty class="flex-1 border-0 p-6">
          <EmptyHeader class="gap-2">
            <EmptyMedia variant="icon" class="size-9 rounded-md">
              <UiIcon name="gitPullRequest" class="size-4 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle title="No pull request linked" class="text-sm font-medium" />
            <EmptyDescription
              description="No pull request is linked to this branch."
              class="text-xs"
            />
          </EmptyHeader>
          <If when={props.onCreatePullRequest !== undefined}>
            <EmptyContent>
              <Button
                size="sm"
                variant="default"
                label="Create pull request…"
                testID="pr-empty-create"
                class="h-7 px-3 text-xs"
                onPress={() => props.onCreatePullRequest?.()}
              />
            </EmptyContent>
          </If>
        </Empty>
      </If>
      <FileQuickPreviewDialog
        target={quickPreviewFile()}
        workspaceRoot={activeThread()?.workspace?.rootPath ?? null}
        readFile={readWorkspaceFile}
        onClose={() => quickPreviewFile.set(null)}
        onOpenInPanel={() => {
          quickPreviewFile.set(null);
          mainTab.set("code");
        }}
      />
    </View>
  );
}
