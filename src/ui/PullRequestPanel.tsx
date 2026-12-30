// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx, PullRequestDetailLayout.tsx,
//  PullRequestDetailCrumbs.tsx, PullRequestDetailActions.tsx, PullRequestActionsMenu.tsx)
import { Clipboard, cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  CiCheckStatus,
  GlobalPullRequestEntry,
  ProjectId,
  ProjectShell,
  PullRequestCheck,
  PullRequestInfo,
  PullRequestState,
  ThreadPullRequestLink,
} from "../contracts";
import type { ClientRegistry, PullRequestMergeMethod } from "../runtime";
import { classifyMarkdownLinkUrl } from "./chatMarkdownLinks";
import { FileQuickPreviewDialog, type FileQuickPreviewTarget } from "./FileQuickPreviewDialog";
import { HoverBaseButton, UiIcon, UiIconButton, type IconName, HoverButton, HoverDropdownMenuTrigger } from "./icons";
import { prCiBadge, prReviewBadge, prStateBadge } from "./inboxLogic";
import { describeError } from "./logic";
import { UiBadge, UiButton, UiErrorBanner, UiTooltip } from "./primitives";
import { PullRequestActivityList } from "./PullRequestActivityList";
import { PullRequestChecksPopover } from "./PullRequestChecksPopover";
import { PullRequestCodeTab } from "./PullRequestCodeTab";
import { PullRequestComposer } from "./PullRequestComposer";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";
import {
  PullRequestTimelineTab,
  type PullRequestTimelineStats,
} from "./PullRequestTimelineTab";
import type { PullRequestSortOrder } from "./pullRequestTimeline";
import { TopicBoundPullRequestsList } from "./TopicBoundInboxLists";
import {
  isTopicLeadThread,
  resolveEffectiveProjectId,
  resolveTopicBoundProjectIds,
} from "./topicUiLogic";

export { prCiBadge, prReviewBadge, prStateBadge };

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
  readonly projectId?: ProjectId;
  readonly nonce: number;
}

export interface PullRequestPanelProps {
  registry: ClientRegistry;
  onCreatePullRequest?: () => void;
  targetPullRequest?: TargetPullRequestRequest | null;
  onClearTargetPullRequest?: () => void;
  onOpenTopicOverview?: () => void;
}

type MainTab = "summary" | "timeline" | "code" | "artifacts";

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
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const diff = Math.max(0, Date.now() - time);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function PullRequestPanel(props: PullRequestPanelProps) {
  const mainTab = signal<MainTab>("summary");
  const timelineOrder = signal<PullRequestSortOrder>("newest");
  const timelineStats = signal<PullRequestTimelineStats>({
    commentCount: 0,
    commitCount: 0,
    loading: false,
    error: false,
  });
  const condensed = signal(false);
  const checksRevealNonce = signal(0);
  const activityRevision = signal(0);

  const prRefreshing = signal(false);
  const prActionError = signal<string | null>(null);
  const prActionFeedback = signal<{ ok: boolean; message: string } | null>(null);
  const ciLogsOpen = signal(false);
  const ciLogsLoading = signal(false);
  const ciLogsOutput = signal("");
  const ciLogsSummary = signal("");
  const ciLogsError = signal<string | null>(null);
  const ciRerunBusy = signal(false);
  const seenHead = signal<string | undefined>(undefined);
  const updatingReview = signal(false);

  const linkedPullRequests = signal<ThreadPullRequestLink[]>([]);
  const watchBusyKey = signal<string | null>(null);
  const mergeMethod = signal<PullRequestMergeMethod>("squash");
  const mergeConfirmArmed = signal(false);
  const mergeBusy = signal(false);

  const resolvedTargetPr = signal<PullRequestInfo | null>(null);
  const selectedTopicPr = signal<TargetPullRequestRequest | null>(null);
  const targetLoading = signal(false);
  const targetError = signal<string | null>(null);
  const quickPreviewFile = signal<FileQuickPreviewTarget | null>(null);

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

  cleanup(() => {
    clearMergeConfirmTimer();
    abortTargetLookup();
  });

  const envId = computed(() => props.registry.activeEnvironmentId());
  const activeStore = computed(() => {
    const env = envId();
    return env !== null ? (props.registry.getStore(env) ?? null) : null;
  });
  const activeThread = computed(() => {
    const threadId = props.registry.activeThreadId();
    if (threadId === null) return null;
    const threads = activeStore()?.threads() ?? [];
    return threads.find((thread) => thread.id === threadId) ?? null;
  });
  const activeTopic = computed(() => {
    const threadId = props.registry.activeThreadId();
    const store = activeStore();
    if (threadId === null || store === null) return null;
    return store.getTopicByLeadThreadId(threadId);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: props.registry.activeThreadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const boundProjects = computed<ProjectShell[]>(() => {
    if (!isTopicLead()) return [];
    const projects = activeStore()?.projects() ?? [];
    const ids = resolveTopicBoundProjectIds(activeTopic(), projects);
    const byId = new Map(projects.map((project) => [project.id, project]));
    return ids
      .map((id) => byId.get(id))
      .filter((project): project is ProjectShell => project !== undefined);
  });
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: activeStore()?.projects(),
      fallbackProjectId: props.registry.activeProjectId(),
    }),
  );
  const activeTarget = computed<TargetPullRequestRequest | null>(
    () => props.targetPullRequest ?? selectedTopicPr(),
  );
  const targetProjectId = computed<ProjectId | null>(() => {
    if (!isTopicLead()) return effectiveProjectId();
    const targetPid = activeTarget()?.projectId;
    if (targetPid && boundProjects().some((project) => project.id === targetPid)) {
      return targetPid;
    }
    return effectiveProjectId();
  });
  const effectiveProjectRoot = computed(() => {
    const pid = targetProjectId();
    if (pid === null) return null;
    return activeStore()?.projects().find((entry) => entry.id === pid)?.workspaceRoot ?? null;
  });
  const needsBoundProject = computed(() => isTopicLead() && boundProjects().length === 0);
  const isArchived = computed(() => (activeThread()?.archivedAt ?? null) !== null);
  const showTopicPrList = computed(
    () =>
      isTopicLead() &&
      !needsBoundProject() &&
      activeTarget() === null &&
      envId() !== null,
  );

  const prSnapshot = computed(() => {
    if (needsBoundProject() || isTopicLead()) return null;
    const env = envId();
    const threadId = props.registry.activeThreadId();
    if (env === null || threadId === null) return null;
    return props.registry.getThreadPullRequest(env, threadId);
  });
  const pullRequest = computed(() =>
    showTopicPrList() ? null : (resolvedTargetPr() ?? prSnapshot()?.pullRequest ?? null),
  );

  const viewingLinkedPr = computed(
    () =>
      activeTarget() !== null &&
      (resolvedTargetPr() !== null || targetLoading() || targetError() !== null),
  );
  const isForeignLinkedPr = computed(() => resolvedTargetPr() !== null);
  const isTopicPrimaryBoundPr = computed(
    () =>
      !needsBoundProject() &&
      isTopicLead() &&
      resolvedTargetPr() !== null &&
      targetProjectId() !== null &&
      targetProjectId() === effectiveProjectId(),
  );
  // Backend merge/review/respond operate on the thread's effective (primary) workspace root,
  // so allow mutations on own-branch PRs and primary bound-project PRs on Topic Leads,
  // while keeping non-primary bound-repo PRs and foreign linked PRs read-only.
  const canMutatePr = computed(() => !isForeignLinkedPr() || isTopicPrimaryBoundPr());
  const readOnlyProjectId = computed(() =>
    !needsBoundProject() && isTopicLead() && viewingLinkedPr() ? targetProjectId() : null,
  );

  const targetBannerLabel = computed(() => {
    if (targetLoading()) return "Resolving PR…";
    const resolved = resolvedTargetPr();
    if (resolved !== null) return `Viewing PR #${resolved.number}`;
    const target = activeTarget();
    const refNum = target ? extractPrNumberFromReference(target.reference) : null;
    return refNum !== null ? `PR #${refNum}` : "Linked PR";
  });

  const artifactsAvailable = computed(() => {
    const pr = pullRequest();
    return pr !== null && pr.forge === "github" && Boolean(pr.headSha);
  });

  const effectiveMainTab = computed<MainTab>(() => {
    const tab = mainTab();
    if (tab === "artifacts" && !artifactsAvailable()) return "summary";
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
      isForeignLinkedPr() ||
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
    condensed.set(false);
    updatingReview.set(false);
    seenHead.set(undefined);
    prRefreshing.set(false);
    prActionError.set(null);
    prActionFeedback.set(null);
    watchBusyKey.set(null);
    mergeConfirmArmed.set(false);
    mergeBusy.set(false);
    mainTab.set("summary");
    ciLogsOpen.set(false);
    ciLogsLoading.set(false);
    ciLogsOutput.set("");
    ciLogsSummary.set("");
    ciLogsError.set(null);
    ciRerunBusy.set(false);
  };

  const loadLinkedPullRequests = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const generation = ++linkedPrGeneration;
    if (envId === null || threadId === null || needsBoundProject()) {
      linkedPullRequests.set([]);
      return;
    }
    try {
      const response = await props.registry.fetchThreadPullRequests(envId, threadId);
      if (generation !== linkedPrGeneration) return;
      linkedPullRequests.set(response.pullRequests);
    } catch {
      if (generation !== linkedPrGeneration) return;
      linkedPullRequests.set([]);
    }
  };

  const resolveTargetPullRequest = async (target: TargetPullRequestRequest) => {
    const envId = props.registry.activeEnvironmentId();
    const projectId =
      target.projectId &&
      (!isTopicLead() || boundProjects().some((project) => project.id === target.projectId))
        ? target.projectId
        : effectiveProjectId();
    abortTargetLookup();
    const generation = targetGeneration;
    if (envId === null || projectId === null) {
      resolvedTargetPr.set(null);
      targetLoading.set(false);
      targetError.set(
        needsBoundProject() ? null : "No active project available to resolve pull request.",
      );
      return;
    }
    const abort = new AbortController();
    targetAbort = abort;
    targetLoading.set(true);
    targetError.set(null);
    try {
      const resolved = await props.registry.resolveProjectPullRequest(
        envId,
        projectId,
        target.reference,
        abort.signal,
      );
      if (generation !== targetGeneration || abort.signal.aborted) return;
      resetUiState({ keepTarget: true });
      resolvedTargetPr.set(resolved);
      seenHead.set(resolved.headSha);
      activityRevision.update((value) => value + 1);
    } catch (err) {
      if (generation !== targetGeneration || abort.signal.aborted) return;
      resolvedTargetPr.set(null);
      targetError.set(describeError(err));
    } finally {
      if (generation === targetGeneration) {
        targetAbort = undefined;
        targetLoading.set(false);
      }
    }
  };

  const handleSelectTopicPr = (pr: GlobalPullRequestEntry) => {
    selectedTopicPr.set({
      reference: `#${pr.number}`,
      url: pr.url,
      projectId: pr.projectId,
      nonce: Date.now(),
    });
  };

  const clearTargetPullRequest = () => {
    abortTargetLookup();
    lastTargetKey = "";
    selectedTopicPr.set(null);
    resolvedTargetPr.set(null);
    targetLoading.set(false);
    targetError.set(null);
    condensed.set(false);
    if (props.targetPullRequest != null) {
      props.onClearTargetPullRequest?.();
    }
  };

  const refreshPullRequest = async (force = false) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    const target = activeTarget();
    if (viewingLinkedPr() && target !== null) {
      const generation = ++prGeneration;
      prRefreshing.set(true);
      try {
        await resolveTargetPullRequest(target);
        if (generation !== prGeneration) return;
        activityRevision.update((value) => value + 1);
      } finally {
        if (generation === prGeneration) prRefreshing.set(false);
      }
      return;
    }
    if (needsBoundProject() || isTopicLead()) {
      return;
    }
    const generation = ++prGeneration;
    prRefreshing.set(true);
    try {
      const snapshot = await props.registry.fetchThreadPullRequest(envId, threadId, force);
      if (generation !== prGeneration || needsBoundProject()) return;
      seenHead.set(snapshot?.pullRequest?.headSha);
      if (force) activityRevision.update((value) => value + 1);
      void loadLinkedPullRequests();
    } catch (err) {
      if (generation !== prGeneration || needsBoundProject()) return;
      prActionError.set(describeError(err));
    } finally {
      if (generation === prGeneration) prRefreshing.set(false);
    }
  };

  effect(() => {
    if (!needsBoundProject()) return;
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    untracked(() => {
      if (
        envId !== null &&
        threadId !== null &&
        props.registry.getThreadPullRequest(envId, threadId) !== null
      ) {
        props.registry.clearThreadPullRequest(envId, threadId);
      }
      linkedPullRequests.set([]);
      prActionError.set(null);
      prRefreshing.set(false);
    });
  });

  effect(() => {
    const env = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const projectId = effectiveProjectId();
    const topicLead = isTopicLead();
    const boundKey = topicLead ? boundProjects().map((p) => p.id).join(",") : "";
    const unbound = needsBoundProject();
    const scope = `${env ?? ""}:${threadId ?? ""}:${projectId ?? ""}:${boundKey}`;
    if (scope === lastThreadScope) return;
    lastThreadScope = scope;
    previousBranch = undefined;
    previousPrUrl = undefined;
    linkedPullRequests.set([]);
    selectedTopicPr.set(null);
    resetUiState();
    untracked(() => {
      if (env !== null && threadId !== null && !unbound) {
        if (!topicLead) {
          void refreshPullRequest(false);
        }
        void loadLinkedPullRequests();
      }
    });
  });

  effect(() => {
    const target = activeTarget();
    const env = props.registry.activeEnvironmentId();
    const projectId = target?.projectId ?? effectiveProjectId();
    const key = target
      ? `${env ?? ""}:${projectId ?? ""}:${target.nonce}:${target.reference}:${target.url ?? ""}`
      : "";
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
      untracked(() => {
        ciLogsGeneration += 1;
        ciLogsOpen.set(false);
        ciLogsLoading.set(false);
        ciLogsOutput.set("");
        ciLogsSummary.set("");
        ciLogsError.set(null);
        seenHead.set(pullRequest()?.headSha);
        prActionError.set(null);
        prActionFeedback.set(null);
        mergeConfirmArmed.set(false);
        clearMergeConfirmTimer();
      });
    }
    previousBranch = branch;
    previousPrUrl = url;
  });

  const activeLinkedPr = computed(() => {
    const pr = pullRequest();
    if (!pr) return undefined;
    return linkedPullRequests().find(
      (link) => link.number === pr.number && link.repository === pr.repo,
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
    if (
      needsBoundProject() ||
      envId === null ||
      threadId === null ||
      isArchived() ||
      watchBusyKey() !== null
    ) {
      return;
    }
    const key = `${target.repository}#${target.number}`;
    const generation = ++prGeneration;
    watchBusyKey.set(key);
    prActionError.set(null);
    prActionFeedback.set(null);
    try {
      if (target.watching) {
        await props.registry.unwatchThreadPullRequest(envId, threadId, {
          number: target.number,
          url: target.url,
          repository: target.repository,
        });
      } else {
        await props.registry.watchThreadPullRequest(envId, threadId, {
          number: target.number,
          url: target.url,
          repository: target.repository,
          until: "merged",
        });
      }
      if (generation !== prGeneration) return;
      await loadLinkedPullRequests();
      if (generation !== prGeneration) return;
      const watchMsg = target.watching
        ? `Stopped watching #${target.number}.`
        : `Watching #${target.number} until merged.`;
      prActionFeedback.set({ ok: true, message: watchMsg });
      toast.success(watchMsg);
    } catch (err) {
      if (generation !== prGeneration) return;
      const errMsg = describeError(err);
      prActionError.set(errMsg);
      toast.error(errMsg);
    } finally {
      if (generation === prGeneration) watchBusyKey.set(null);
    }
  };

  const triggerMerge = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const pr = pullRequest();
    if (envId === null || threadId === null || pr === null || isArchived() || mergeBusy()) return;
    if (!mergeConfirmArmed()) {
      mergeConfirmArmed.set(true);
      clearMergeConfirmTimer();
      mergeConfirmTimer = setTimeout(() => {
        mergeConfirmTimer = null;
        mergeConfirmArmed.set(false);
      }, 6000);
      return;
    }
    clearMergeConfirmTimer();
    mergeConfirmArmed.set(false);
    const generation = ++prGeneration;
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
      const mergeMsg = result.note ?? `Merged #${pr.number} (${mergeMethodLabel(mergeMethod())}).`;
      prActionFeedback.set({ ok: true, message: mergeMsg });
      toast.success(mergeMsg);
      await refreshPullRequest(true);
    } catch (err) {
      if (generation !== prGeneration) return;
      const errMsg = describeError(err);
      prActionError.set(errMsg);
      toast.error(errMsg);
    } finally {
      if (generation === prGeneration) mergeBusy.set(false);
    }
  };

  const updateReview = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const review = reviewTarget();
    if (!envId || !threadId || !review || updatingReview()) return;
    const generation = ++prGeneration;
    updatingReview.set(true);
    prActionError.set(null);
    try {
      await props.registry.fastForwardReview(envId, threadId, review);
      if (generation !== prGeneration) return;
      toast.success("Worktree fast-forwarded to PR head.");
      await refreshPullRequest(true);
    } catch (err) {
      if (generation === prGeneration) {
        const errMsg = describeError(err);
        prActionError.set(errMsg);
        toast.error(errMsg);
      }
    } finally {
      if (generation === prGeneration) updatingReview.set(false);
    }
  };

  const loadCiLogs = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (needsBoundProject() || envId === null || threadId === null) return;
    const generation = ++ciLogsGeneration;
    const failing = firstFailingCheck();
    ciLogsLoading.set(true);
    ciLogsError.set(null);
    ciLogsOpen.set(true);
    try {
      const result = await props.registry.fetchPullRequestCiLogs(envId, threadId, {
        ...(failing?.runId ? { runId: failing.runId } : {}),
      });
      if (generation !== ciLogsGeneration) return;
      ciLogsSummary.set(result.summary || "");
      ciLogsOutput.set(result.output || "No CI log output returned.");
      if (!result.ok) {
        ciLogsError.set(result.summary || "Unable to fetch CI logs.");
      }
    } catch (err) {
      if (generation !== ciLogsGeneration) return;
      ciLogsError.set(describeError(err));
    } finally {
      if (generation === ciLogsGeneration) ciLogsLoading.set(false);
    }
  };

  const rerunFailedCi = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (needsBoundProject() || envId === null || threadId === null || ciRerunBusy()) return;
    const generation = ++prGeneration;
    const failing = firstFailingCheck();
    ciRerunBusy.set(true);
    prActionError.set(null);
    try {
      const result = await props.registry.rerunPullRequestCi(envId, threadId, {
        failedOnly: true,
        ...(failing?.runId ? { runId: failing.runId } : {}),
      });
      if (generation !== prGeneration) return;
      const message = result.summary || (result.ok ? "Triggered CI rerun." : "CI rerun failed.");
      if (result.ok) toast.success(message);
      else toast.error(message);
    } catch (err) {
      if (generation !== prGeneration) return;
      toast.error(describeError(err));
    } finally {
      if (generation === prGeneration) ciRerunBusy.set(false);
    }
  };

  const copyToClipboard = (text: string, message: string) => {
    void Clipboard.writeText(text).then(
      () => toast.success(message),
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
          ...(targetProjectId() ? { projectId: targetProjectId()! } : {}),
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
    if (isTopicLead()) {
      const projectId = targetProjectId();
      if (projectId === null) {
        return Promise.reject(new Error("Bind a project to this Topic to preview files."));
      }
      return props.registry.readProjectFile(envId, projectId, path, undefined, {
        allowMissing: true,
      });
    }
    return props.registry.readFile(envId, tid, path, undefined, { allowMissing: true });
  };

  const handleScrollTopChange = (scrollTop: number) => {
    if (condensed()) {
      if (scrollTop < 8) condensed.set(false);
    } else if (scrollTop > 88) {
      condensed.set(true);
    }
  };

  return (
    <View class="relative flex-1 min-h-0 flex-col bg-background" testID="pull-request-panel">
      {/* Resolving / failed linked PR notice */}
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
                  <UiIcon name="gitPullRequest" class="size-3.5 shrink-0 tint-muted-foreground" />
                }
              >
                <Spinner class="size-3.5 shrink-0" accessibilityLabel="Resolving pull request" />
              </If>
              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {targetBannerLabel()}
              </Text>
            </View>
            <HoverButton
              size="xs"
              variant="ghost"
              testID={isTopicLead() ? "pr-back-to-list" : "pr-linked-back"}
              class="h-6 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              onPress={clearTargetPullRequest}
            >
              <UiIcon name="arrowLeft" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="text-xs font-medium text-foreground">
                {isTopicLead() ? "Pull Requests" : "Back to thread PR"}
              </Text>
            </HoverButton>
          </View>
          <If when={targetError() !== null}>
            <Alert
              variant="destructive"
              class="flex flex-row items-center justify-between gap-2 px-2.5 py-2"
            >
              <AlertDescription
                description={targetError()}
                class="min-w-0 flex-1 text-xs leading-relaxed select-text"
              />
              <If when={isHttpUrl(activeTarget()?.url)}>
                <Button
                  size="xs"
                  variant="outline"
                  label="Open in browser"
                  testID="pr-linked-open-browser"
                  class="h-6 shrink-0 px-2 text-xs"
                  onPress={() => openExternalUrl(activeTarget()?.url ?? "")}
                />
              </If>
            </Alert>
          </If>
        </View>
      </If>

      <If when={pullRequest()}>
        {(pr) => {
          const stateVisual = () => prStateVisual(pr().state);
          const reviewBadge = () => prReviewBadge(pr().reviewState);
          const activeWatching = () => Boolean(activeLinkedPr()?.watch);
          const updatedLabel = () => formatRelativeTime(pr().updatedAt);
          const showMergeButton = () =>
            canMutatePr() && pr().state === "open" && !isArchived();
          const canMerge = () => showMergeButton() && !mergeBusy();
          const hasDiffStat = () =>
            pr().changedFiles !== undefined ||
            pr().additions !== undefined ||
            pr().deletions !== undefined;
          const codeTabLabel = () =>
            pr().changedFiles !== undefined ? `Code (${pr().changedFiles})` : "Code";

          return (
            <View class="relative flex-1 min-h-0 flex-col">
              {/* T3 PullRequestDetailPanel header */}
              <View class="shrink-0 border-b border-border/60">
                {/* Row 1: PullRequestDetailCrumbs + Primary Action + Actions Menu */}
                <View
                  testID={viewingLinkedPr() ? "pr-linked-banner" : undefined}
                  class="flex-row items-center justify-between gap-2 px-4 pt-2.5 pb-1"
                >
                  <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <If when={viewingLinkedPr()}>
                      <If
                        when={isTopicLead()}
                        else={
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
                        }
                      >
                        <HoverButton
                          variant="ghost"
                          size="xs"
                          onPress={clearTargetPullRequest}
                          testID="pr-back-to-list"
                          accessibilityLabel="Back to Pull Requests"
                          class="h-6 shrink-0 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                        >
                          <UiIcon name="arrowLeft" class="size-3 shrink-0 tint-muted-foreground" />
                          <Text class="text-xs font-medium text-foreground">Pull Requests</Text>
                        </HoverButton>
                      </If>
                    </If>

                    <If
                      when={!condensed()}
                      else={
                        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                          <BaseButton
                            onPress={() => openExternalUrl(pr().url)}
                            accessibilityLabel={`Open pull request #${pr().number} on host`}
                            class="shrink-0 flex-row items-center gap-0.5 hover:underline"
                          >
                            <Text
                              class={`text-xs font-mono font-semibold ${stateVisual().numberTextClass}`}
                            >
                              {`#${pr().number}`}
                            </Text>
                          </BaseButton>
                          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                            {pr().title}
                          </Text>
                        </View>
                      }
                    >
                      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                        <Text class="min-w-0 truncate text-xs font-medium text-muted-foreground">
                          {pr().repo}
                        </Text>
                        <UiTooltip
                          text="Open on host"
                          side="bottom"
                          trigger={
                            <HoverBaseButton
                              onPress={() => openExternalUrl(pr().url)}
                              accessibilityLabel={`Open pull request #${pr().number} on host`}
                              class="shrink-0 flex-row items-center gap-0.5 rounded px-0.5 hover:underline"
                            >
                              <Text
                                class={`text-xs font-mono font-semibold ${stateVisual().numberTextClass}`}
                              >
                                {`#${pr().number}`}
                              </Text>
                              <UiIcon
                                name="externalLink"
                                class={`size-2.5 shrink-0 ${stateVisual().iconTintClass}`}
                              />
                            </HoverBaseButton>
                          }
                        />
                      </View>
                    </If>
                  </View>

                  {/* Right controls: Primary action/state badge + Refresh + Overflow Menu */}
                  <View class="shrink-0 flex-row items-center gap-1">
                    <If
                      when={showMergeButton()}
                      else={
                        <View
                          class={`h-6 flex-row items-center gap-1 rounded-full border px-2 ${stateVisual().badgeClass}`}
                        >
                          <UiIcon
                            name={stateVisual().icon}
                            class={`size-3 shrink-0 ${stateVisual().iconTintClass}`}
                          />
                          <Text class="text-xs font-medium">{stateVisual().label}</Text>
                        </View>
                      }
                    >
                      <UiButton
                        size="xs"
                        variant={mergeConfirmArmed() ? "danger" : "success"}
                        leading={
                          mergeBusy() ? (
                            <Spinner class="size-3" accessibilityLabel="Merging pull request" />
                          ) : undefined
                        }
                        label={
                          mergeBusy()
                            ? "Merging…"
                            : mergeConfirmArmed()
                              ? `Confirm ${mergeMethodLabel(mergeMethod())}?`
                              : `${mergeMethodLabel(mergeMethod())} & merge`
                        }
                        disabled={!canMerge()}
                        busy={mergeBusy()}
                        testID="pr-merge-submit"
                        class="px-2.5"
                        onPress={() => void triggerMerge()}
                      />
                    </If>

                    <UiTooltip
                      text="Refresh PR"
                      side="bottom"
                      align="end"
                      trigger={
                        <UiIconButton
                          icon="refresh"
                          size="xs"
                          disabled={prRefreshing()}
                          accessibilityLabel="Refresh pull request"
                          onPress={() => void refreshPullRequest(true)}
                          testID="pr-refresh"
                        />
                      }
                    />

                    <DropdownMenu
                      trigger={
                        <HoverDropdownMenuTrigger
                          variant="ghost"
                          size="icon-xs"
                          testID="pr-actions-menu"
                          accessibilityLabel="Pull request actions"
                          class="size-6 items-center justify-center rounded-md bg-transparent transition hover:bg-accent/80 active:opacity-80"
                        >
                          <UiIcon name="ellipsis" class="size-3.5 shrink-0 tint-muted-foreground" />
                        </HoverDropdownMenuTrigger>
                      }
                    >
                      <If when={!needsBoundProject()}>
                        <DropdownMenuItem
                          label={activeWatching() ? "Stop watching PR" : "Watch PR until merged"}
                          disabled={isArchived() || watchBusyKey() !== null}
                          onSelect={() =>
                            void toggleWatch({
                              number: pr().number,
                              url: pr().url,
                              repository: pr().repo,
                              watching: activeWatching(),
                            })
                          }
                        />
                      </If>
                      <DropdownMenuItem
                        label="Copy PR link"
                        onSelect={() => copyToClipboard(pr().url, "PR link copied")}
                      />
                      <DropdownMenuItem
                        label="Open on host"
                        onSelect={() => openExternalUrl(pr().url)}
                      />
                      <If when={canMutatePr() && pr().state === "open"}>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel label="Merge method" />
                        <DropdownMenuRadioItem
                          label="Squash and merge"
                          checked={mergeMethod() === "squash"}
                          onSelect={() => {
                            mergeMethod.set("squash");
                            mergeConfirmArmed.set(false);
                            clearMergeConfirmTimer();
                          }}
                        />
                        <DropdownMenuRadioItem
                          label="Create a merge commit"
                          checked={mergeMethod() === "merge"}
                          onSelect={() => {
                            mergeMethod.set("merge");
                            mergeConfirmArmed.set(false);
                            clearMergeConfirmTimer();
                          }}
                        />
                        <DropdownMenuRadioItem
                          label="Rebase and merge"
                          checked={mergeMethod() === "rebase"}
                          onSelect={() => {
                            mergeMethod.set("rebase");
                            mergeConfirmArmed.set(false);
                            clearMergeConfirmTimer();
                          }}
                        />
                      </If>
                    </DropdownMenu>
                  </View>
                </View>

                {/* Row 2: Expandable / Condensed PullRequestDetailHeaderBody */}
                <If
                  when={!condensed()}
                  else={
                    <View class="flex-row items-center justify-between gap-2 px-4 pt-0.5 pb-2">
                      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                        <If when={Boolean(pr().author)}>
                          <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                            {`@${pr().author}`}
                          </Text>
                        </If>
                        <If when={updatedLabel() !== ""}>
                          <Text class="shrink-0 text-[11px] text-muted-foreground/80">
                            {updatedLabel()}
                          </Text>
                        </If>
                        <Text class="shrink-0 text-[11px] text-muted-foreground/50">|</Text>
                        <Text class="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/80">
                          {`${pr().baseBranch} ← ${pr().headBranch}`}
                        </Text>
                      </View>
                      <If when={hasDiffStat()}>
                        <View class="shrink-0 flex-row items-center gap-1.5">
                          <If when={pr().changedFiles !== undefined}>
                            <Text class="text-[11px] text-muted-foreground tabular-nums">
                              {`${pr().changedFiles}`}
                            </Text>
                          </If>
                          <If when={pr().additions !== undefined}>
                            <Text class="font-mono text-[11px] tabular-nums text-emerald-600 dark:text-emerald-400">
                              {`+${pr().additions}`}
                            </Text>
                          </If>
                          <If when={pr().deletions !== undefined}>
                            <Text class="font-mono text-[11px] tabular-nums text-rose-600 dark:text-rose-400">
                              {`-${pr().deletions}`}
                            </Text>
                          </If>
                        </View>
                      </If>
                    </View>
                  }
                >
                  <View class="px-4 pt-1 pb-3.5">
                    <Text class="text-base font-semibold leading-snug text-foreground select-text">
                      {pr().title}
                    </Text>

                    {/* Meta row: author + updated + review decision + copyable SHA */}
                    <View class="mt-2 flex-row flex-wrap items-center justify-between gap-2">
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
                        <If when={reviewBadge() !== null}>
                          <UiBadge label={reviewBadge()!.label} tone={reviewBadge()!.tone} />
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
                                onPress={() => copyToClipboard(sha(), "Commit SHA copied")}
                                accessibilityLabel={`Copy pull request head ${sha()}`}
                                class="shrink-0 rounded bg-muted/60 px-1.5 py-0.5 transition hover:bg-muted"
                              >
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

                    {/* Branch & diff stat row */}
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
                              onPress={() => copyToClipboard(pr().headBranch, "Branch name copied")}
                              accessibilityLabel={`Copy head branch ${pr().headBranch}`}
                              class="min-w-0 shrink rounded bg-muted/50 px-1.5 py-0.5 transition hover:bg-muted"
                            >
                              <Text class="truncate font-mono text-[11px] text-foreground/80">
                                {pr().headBranch}
                              </Text>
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
                </If>

                <If when={reviewTarget()}>
                  {(review) => (
                    <View class="flex-row items-center gap-2 border-t border-border/60 px-4 py-1.5">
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
                    class="flex-row items-center gap-2 border-t border-border/60 bg-amber-500/10 px-4 py-1.5"
                  >
                    <Text role="status" class="flex-1 min-w-0 text-xs text-amber-800 dark:text-amber-200">
                      New commits were pushed.
                    </Text>
                    <Button
                      size="xs"
                      variant="outline"
                      label="Load new commits"
                      testID="pr-load-head"
                      disabled={prRefreshing()}
                      class="h-6 px-2 text-xs"
                      onPress={() => void refreshPullRequest(true)}
                    />
                  </View>
                </If>

                <If when={prActionError() !== null || prActionFeedback() !== null}>
                  <View class="gap-1.5 border-t border-border/60 px-4 py-1.5">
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

                {/* Row 3: T3 PullRequestDetailTabBar (Summary | Timeline | Code | Artifacts) */}
                <View class="flex-row items-center justify-between gap-2 border-t border-border/60 px-4 py-2">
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
                        condensed.set(false);
                      }}
                      class={`h-6 rounded-md px-2.5 text-xs ${
                        effectiveMainTab() === "summary"
                          ? "bg-background font-medium text-foreground shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                      }`}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      label="Timeline"
                      testID="pr-tab-timeline"
                      accessibilityState={{ selected: effectiveMainTab() === "timeline" }}
                      onPress={() => {
                        mainTab.set("timeline");
                        condensed.set(false);
                      }}
                      class={`h-6 rounded-md px-2.5 text-xs ${
                        effectiveMainTab() === "timeline"
                          ? "bg-background font-medium text-foreground shadow-xs hover:bg-background"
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
                        condensed.set(false);
                      }}
                      class={`h-6 rounded-md px-2.5 text-xs tabular-nums ${
                        effectiveMainTab() === "code"
                          ? "bg-background font-medium text-foreground shadow-xs hover:bg-background"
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
                          condensed.set(false);
                        }}
                        class={`h-6 rounded-md px-2.5 text-xs ${
                          effectiveMainTab() === "artifacts"
                            ? "bg-background font-medium text-foreground shadow-xs hover:bg-background"
                            : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                        }`}
                      />
                    </If>
                  </View>

                  {/* Right contextual slot matching T3 PullRequestDetailPanel */}
                  <If when={effectiveMainTab() === "summary"}>
                    <PullRequestChecksPopover
                      pr={pr()}
                      onOpenExternal={openExternalUrl}
                      onViewChecksSection={() => checksRevealNonce.update((n) => n + 1)}
                    />
                  </If>

                  <If when={effectiveMainTab() === "timeline"}>
                    <View class="shrink-0 flex-row items-center gap-2">
                      <View class="flex-row items-center gap-2 text-xs text-muted-foreground">
                        <View class="flex-row items-center gap-1">
                          <UiIcon
                            name="messageSquare"
                            class="size-3 shrink-0 tint-muted-foreground"
                          />
                          <Text class="text-[11px] tabular-nums text-muted-foreground">
                            {timelineStats().loading
                              ? "…"
                              : timelineStats().error
                                ? "-"
                                : String(timelineStats().commentCount)}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-1">
                          <UiIcon
                            name="gitCommit"
                            class="size-3 shrink-0 tint-muted-foreground"
                          />
                          <Text class="text-[11px] tabular-nums text-muted-foreground">
                            {timelineStats().loading
                              ? "…"
                              : timelineStats().error
                                ? "-"
                                : String(timelineStats().commitCount)}
                          </Text>
                        </View>
                      </View>
                      <HoverButton
                        size="xs"
                        variant="ghost"
                        testID="pr-timeline-sort"
                        accessibilityLabel={
                          timelineOrder() === "newest"
                            ? "Show oldest activity first"
                            : "Show newest activity first"
                        }
                        onPress={() =>
                          timelineOrder.update((prev) =>
                            prev === "newest" ? "oldest" : "newest",
                          )
                        }
                        class="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                      >
                        <UiIcon
                          name="arrowUpDown"
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                        <Text class="text-xs text-muted-foreground">
                          {timelineOrder() === "newest" ? "Newest first" : "Oldest first"}
                        </Text>
                      </HoverButton>
                    </View>
                  </If>
                </View>
              </View>

              {/* Tab Content */}
              <View class="flex-1 min-h-0 flex-col">
                <If when={effectiveMainTab() === "summary"}>
                  <PullRequestSummaryTab
                    registry={props.registry}
                    pr={pr()}
                    revision={activityRevision()}
                    projectId={readOnlyProjectId()}
                    linked={isForeignLinkedPr()}
                    isArchived={isArchived()}
                    checksRevealNonce={checksRevealNonce}
                    ciLogsOpen={ciLogsOpen}
                    ciLogsLoading={ciLogsLoading}
                    ciLogsOutput={ciLogsOutput}
                    ciLogsSummary={ciLogsSummary}
                    ciLogsError={ciLogsError}
                    ciRerunBusy={ciRerunBusy}
                    onLoadCiLogs={() => void loadCiLogs()}
                    onRerunCi={() => void rerunFailedCi()}
                    onOpenExternal={openExternalUrl}
                    onLinkPress={handleDescriptionLinkPress}
                    onScrollTopChange={handleScrollTopChange}
                  />
                </If>

                <If when={effectiveMainTab() === "timeline"}>
                  <PullRequestTimelineTab
                    registry={props.registry}
                    pr={pr()}
                    revision={activityRevision()}
                    projectId={readOnlyProjectId()}
                    linked={isForeignLinkedPr()}
                    order={timelineOrder}
                    onLinkPress={handleDescriptionLinkPress}
                    onScrollTopChange={handleScrollTopChange}
                    onStatsChange={(stats) => timelineStats.set(stats)}
                  />
                </If>

                <If when={effectiveMainTab() === "code"}>
                  <View class="flex-1 min-h-0 flex-col">
                    <PullRequestCodeTab
                      registry={props.registry}
                      pr={pr()}
                      revision={activityRevision()}
                      projectId={readOnlyProjectId()}
                      linked={isForeignLinkedPr()}
                      onLinkPress={handleDescriptionLinkPress}
                      onScrollTopChange={handleScrollTopChange}
                    />
                  </View>
                </If>

                <If when={effectiveMainTab() === "artifacts" && artifactsAvailable()}>
                  <View class="flex-1 min-h-0 flex-col px-4 py-3">
                    <PullRequestActivityList
                      registry={props.registry}
                      pr={pr()}
                      waitForHead={!!unseenHead()}
                      kind="artifacts"
                      revision={activityRevision()}
                      projectId={readOnlyProjectId()}
                      linked={isForeignLinkedPr()}
                    />
                  </View>
                </If>
              </View>

              {/* T3 Floating bottom-right Comment / Review composer */}
              <If when={canMutatePr() && !isArchived()}>
                <PullRequestComposer
                  registry={props.registry}
                  pr={pr()}
                  disabled={isArchived()}
                  onSubmitted={() => void refreshPullRequest(true)}
                />
              </If>
            </View>
          );
        }}
      </If>

      <If when={showTopicPrList()}>
        <TopicBoundPullRequestsList
          registry={props.registry}
          environmentId={envId()!}
          boundProjects={boundProjects()}
          onSelectPullRequest={handleSelectTopicPr}
        />
      </If>

      <If when={!showTopicPrList() && pullRequest() === null && !targetLoading() && targetError() === null}>
        <If when={prActionError() !== null || prActionFeedback() !== null}>
          <View class="shrink-0 gap-1.5 border-b border-border/60 px-4 py-2">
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
        <If
          when={needsBoundProject()}
          else={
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
          }
        >
          <Empty class="flex-1 border-0 p-6" testID="pr-topic-unbound-empty">
            <EmptyHeader class="gap-2">
              <EmptyMedia variant="icon" class="size-9 rounded-md">
                <UiIcon name="gitPullRequest" class="size-4 tint-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle title="Bind a project to this Topic" class="text-sm font-medium" />
              <EmptyDescription
                description="Bind a project to this Topic to view pull requests."
                class="text-xs"
              />
            </EmptyHeader>
            <If when={props.onOpenTopicOverview !== undefined}>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open Overview"
                  testID="pr-topic-unbound-open-overview"
                  class="h-7 px-3 text-xs"
                  onPress={() => props.onOpenTopicOverview?.()}
                />
              </EmptyContent>
            </If>
          </Empty>
        </If>
      </If>

      <FileQuickPreviewDialog
        target={quickPreviewFile()}
        workspaceRoot={
          isTopicLead()
            ? effectiveProjectRoot()
            : (activeThread()?.workspace?.rootPath ?? null)
        }
        needsBoundProject={needsBoundProject()}
        onOpenTopicOverview={props.onOpenTopicOverview}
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
