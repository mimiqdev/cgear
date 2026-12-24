import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  CiCheckStatus,
  PullRequestActivityKind,
  PullRequestCheck,
  PullRequestInfo,
  PullRequestReviewState,
  PullRequestState,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { describeError, type Tone } from "./logic";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";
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

export interface PullRequestPanelProps {
  registry: ClientRegistry;
  onCreatePullRequest?: () => void;
}

type MainTab = "summary" | "code" | "artifacts" | "checks";
type SummaryActivityTab = "threads" | "comments" | "reviews" | "commits";

const ACTIVITY_TABS = ["comments", "reviews", "commits"] as const;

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

function segmentedTabClass(active: boolean): Record<string, boolean> {
  return {
    "bg-background text-foreground shadow-sm": active,
    "bg-transparent text-muted-foreground hover:text-foreground": !active,
  };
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

  let lastThreadScope = "";
  let previousPrUrl: string | undefined;
  let previousBranch: string | undefined;
  let prGeneration = 0;
  let ciLogsGeneration = 0;

  cleanup(() => {
    prGeneration += 1;
    ciLogsGeneration += 1;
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
  const pullRequest = computed(() => prSnapshot()?.pullRequest ?? null);

  const artifactsAvailable = computed(() => {
    const pr = pullRequest();
    return pr !== null && pr.forge === "github" && Boolean(pr.headSha);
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

  const resetUiState = () => {
    prGeneration += 1;
    ciLogsGeneration += 1;
    updatingReview.set(false);
    seenHead.set(undefined);
    prRefreshing.set(false);
    prActionError.set(null);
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

  effect(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const scope = JSON.stringify([envId, threadId]);
    if (scope !== lastThreadScope) {
      lastThreadScope = scope;
      previousPrUrl = undefined;
      previousBranch = undefined;
      resetUiState();
    }
  });

  effect(() => {
    const branch = prSnapshot()?.branch;
    const url = pullRequest()?.url;
    if (
      (previousBranch !== undefined && branch !== previousBranch) ||
      (previousPrUrl && previousPrUrl !== url)
    ) {
      resetUiState();
    }
    previousPrUrl = url;
    previousBranch = branch;
  });

  const refreshPullRequest = async (force = false) => {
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
    } catch (err) {
      if (
        generation === prGeneration &&
        reviewTarget()?.target.headSha === target.target.headSha
      ) {
        prActionError.set(describeError(err));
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
      ciRerunFeedback.set({
        ok: result.ok,
        message: result.summary || (result.ok ? "Triggered CI rerun." : "CI rerun failed."),
      });
    } catch (err) {
      if (generation !== prGeneration) return;
      ciRerunFeedback.set({ ok: false, message: describeError(err) });
    } finally {
      if (generation === prGeneration) ciRerunBusy.set(false);
    }
  };

  return (
    <View class="flex-1 min-h-0 flex-col bg-background" testID="pull-request-panel">
      <If when={pullRequest()}>
        {(pr) => {
          const stateBadge = () => prStateBadge(pr().state);
          const reviewBadge = () => prReviewBadge(pr().reviewState);
          const updatedLabel = () => formatRelativeTime(pr().updatedAt);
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
              {/* Header (PullRequestDetailHeaderBody style) */}
              <View class="shrink-0 gap-2 px-4 pt-3 pb-3">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-1.5">
                    <UiIcon
                      name="gitPullRequest"
                      class="size-4 shrink-0 tint-muted-foreground"
                    />
                    <UiBadge label={stateBadge().label} tone={stateBadge().tone} />
                    <Text class="shrink-0 text-xs font-mono font-medium text-muted-foreground">
                      {`#${pr().number}`}
                    </Text>
                    <If when={reviewBadge()}>
                      {(badge) => <UiBadge label={badge().label} tone={badge().tone} />}
                    </If>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-1">
                    <UiIconButton
                      icon="externalLink"
                      size="sm"
                      accessibilityLabel="Open pull request in browser"
                      onPress={() => openExternalUrl(pr().url)}
                      testID="pr-open-browser"
                    />
                    <UiIconButton
                      icon="refresh"
                      size="sm"
                      disabled={prRefreshing()}
                      accessibilityLabel="Refresh pull request"
                      onPress={() => void refreshPullRequest(true)}
                      testID="pr-refresh"
                    />
                  </View>
                </View>

                <Text class="text-base font-semibold leading-snug text-foreground select-text">
                  {pr().title}
                </Text>

                <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <If when={Boolean(pr().author)}>
                    <Text class="text-xs font-medium text-foreground/85">
                      {`@${pr().author}`}
                    </Text>
                  </If>
                  <If when={updatedLabel() !== ""}>
                    <Text class="text-xs text-muted-foreground">
                      {`updated ${updatedLabel()}`}
                    </Text>
                  </If>
                  <Text class="text-xs text-muted-foreground">
                    {`${pr().forge} · ${pr().repo}`}
                  </Text>
                  <If when={pr().isCrossRepository === true}>
                    <Text
                      testID="pr-source-repository"
                      class="min-w-0 truncate text-xs text-muted-foreground"
                    >
                      {`Fork · ${pr().headRepositoryNameWithOwner ?? pr().headRepositoryOwnerLogin ?? "Source unavailable"}`}
                    </Text>
                  </If>
                  <If when={pr().headSha}>
                    {(sha) => (
                      <Text
                        testID="pr-head-sha"
                        class="text-xs font-mono text-muted-foreground"
                        accessibilityLabel={`Pull request head ${sha()}`}
                      >
                        {sha().slice(0, 8)}
                      </Text>
                    )}
                  </If>
                </View>

                <View class="mt-1 flex-row flex-wrap items-center justify-between gap-2">
                  <Text
                    class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground"
                    accessibilityLabel={`${pr().baseBranch} receives changes from ${pr().headBranch}`}
                  >
                    {`${pr().baseBranch} ← ${pr().headBranch}`}
                  </Text>
                  <If when={hasDiffStat()}>
                    <View class="shrink-0 flex-row items-center gap-2">
                      <If when={pr().changedFiles !== undefined}>
                        <Text class="text-xs text-muted-foreground tabular-nums">
                          {`${pr().changedFiles} ${pr().changedFiles === 1 ? "file" : "files"}`}
                        </Text>
                      </If>
                      <If when={pr().additions !== undefined}>
                        <Text class="text-xs font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                          {`+${pr().additions}`}
                        </Text>
                      </If>
                      <If when={pr().deletions !== undefined}>
                        <Text class="text-xs font-mono tabular-nums text-rose-600 dark:text-rose-400">
                          {`-${pr().deletions}`}
                        </Text>
                      </If>
                    </View>
                  </If>
                </View>
              </View>

              <If when={reviewTarget()}>
                {(review) => (
                  <View class="shrink-0 flex-row items-center gap-2 border-t border-border/60 px-4 py-2">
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
                      <UiButton
                        size="xs"
                        variant="secondary"
                        label="Fast-forward worktree"
                        testID="pr-fast-forward"
                        busy={updatingReview()}
                        disabled={
                          updatingReview() ||
                          prRefreshing() ||
                          !!activeThread()?.activeRunId ||
                          isArchived()
                        }
                        onPress={() => void updateReview()}
                      />
                    </If>
                  </View>
                )}
              </If>

              <If when={unseenHead()}>
                <View
                  testID="pr-new-head"
                  class="shrink-0 flex-row items-center gap-2 border-t border-border/60 bg-muted/30 px-4 py-2"
                >
                  <Text role="status" class="flex-1 min-w-0 text-xs text-muted-foreground">
                    New commits available
                  </Text>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Load new commits"
                    testID="pr-load-head"
                    disabled={prRefreshing()}
                    onPress={() => void refreshPullRequest(true)}
                  />
                </View>
              </If>

              <If when={prActionError() !== null || ciRerunFeedback() !== null}>
                <View class="shrink-0 gap-2 border-t border-border/60 px-4 py-2">
                  <UiErrorBanner message={prActionError()} />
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
              <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-y border-border/60 px-4 py-2">
                <View class="flex-row flex-wrap items-center gap-0.5 rounded-lg bg-muted/60 p-0.5">
                  <Button
                    testID="pr-tab-summary"
                    selected={effectiveMainTab() === "summary"}
                    onPress={() => {
                      mainTab.set("summary");
                      ciLogsOpen.set(false);
                    }}
                    class="h-6 flex-row items-center justify-center rounded-md px-2.5 text-xs font-medium transition"
                    classList={segmentedTabClass(effectiveMainTab() === "summary")}
                  >
                    <Text class="text-xs font-medium">Summary</Text>
                  </Button>
                  <Button
                    testID="pr-tab-code"
                    selected={effectiveMainTab() === "code"}
                    onPress={() => {
                      mainTab.set("code");
                      ciLogsOpen.set(false);
                    }}
                    class="h-6 flex-row items-center justify-center rounded-md px-2.5 text-xs font-medium transition"
                    classList={segmentedTabClass(effectiveMainTab() === "code")}
                  >
                    <Text class="text-xs font-medium tabular-nums">{codeTabLabel()}</Text>
                  </Button>
                  <If when={artifactsAvailable()}>
                    <Button
                      testID="pr-tab-artifacts"
                      selected={effectiveMainTab() === "artifacts"}
                      onPress={() => {
                        mainTab.set("artifacts");
                        ciLogsOpen.set(false);
                      }}
                      class="h-6 flex-row items-center justify-center rounded-md px-2.5 text-xs font-medium transition"
                      classList={segmentedTabClass(effectiveMainTab() === "artifacts")}
                    >
                      <Text class="text-xs font-medium">Artifacts</Text>
                    </Button>
                  </If>
                </View>

                <Button
                  testID="pr-tab-checks"
                  selected={effectiveMainTab() === "checks"}
                  accessibilityLabel={`Checks: ${checksLabel()}`}
                  onPress={() => {
                    if (effectiveMainTab() === "checks") {
                      mainTab.set("summary");
                      ciLogsOpen.set(false);
                    } else {
                      mainTab.set("checks");
                    }
                  }}
                  class="h-6 flex-row items-center gap-1.5 rounded-md px-2 text-xs transition hover:bg-accent/70"
                  classList={{
                    "bg-accent/80 text-foreground": effectiveMainTab() === "checks",
                    "text-muted-foreground": effectiveMainTab() !== "checks",
                  }}
                >
                  <View
                    class="size-2 shrink-0 rounded-full"
                    classList={ciStatusDotClass(pr().ciStatus)}
                  />
                  <Text class="text-xs font-medium tabular-nums">{checksLabel()}</Text>
                </Button>
              </View>

              {/* Tab Content */}
              <View class="flex-1 min-h-0 flex-col px-4 py-3">
                <If when={effectiveMainTab() === "summary"}>
                  <View class="flex-1 min-h-0 flex-col gap-3">
                    {/* PR Description card */}
                    <View
                      testID="pr-summary-body"
                      class="shrink-0 overflow-hidden rounded-lg border border-border/60 bg-background/60"
                    >
                      <Button
                        onPress={() => descriptionOpen.set(!descriptionOpen())}
                        class="w-full flex-row items-center justify-between gap-2 bg-muted/25 px-3 py-1.5 transition hover:bg-muted/45"
                      >
                        <View class="flex-row items-center gap-1.5">
                          <UiIcon
                            name={descriptionOpen() ? "chevronDown" : "chevronRight"}
                            class="size-3 shrink-0 tint-muted-foreground"
                          />
                          <Text class="text-xs font-medium text-muted-foreground">Description</Text>
                        </View>
                      </Button>
                      <If when={descriptionOpen()}>
                        <Scroll
                          class="border-t border-border/50"
                          style={{ maxHeight: 220 }}
                          contentClass="px-3 py-2.5"
                        >
                          <If when={bodyText() !== ""}>
                            <TimelineMarkdown
                              markdown={bodyText()}
                              streaming={false}
                              compact
                              onLinkPress={openExternalUrl}
                            />
                          </If>
                          <If when={bodyText() === ""}>
                            <Text class="text-xs italic text-muted-foreground">
                              No description provided.
                            </Text>
                          </If>
                        </Scroll>
                      </If>
                    </View>

                    {/* Activity / Conversation sub-bar */}
                    <View class="shrink-0 flex-row flex-wrap items-center gap-0.5 rounded-lg bg-muted/50 p-0.5 self-start">
                      <If when={pr().forge === "github"}>
                        <Button
                          testID="pr-tab-threads"
                          selected={effectiveSummaryActivityTab() === "threads"}
                          onPress={() => summaryActivityTab.set("threads")}
                          class="h-6 flex-row items-center justify-center rounded-md px-2 text-xs font-medium transition"
                          classList={segmentedTabClass(effectiveSummaryActivityTab() === "threads")}
                        >
                          <Text class="text-xs font-medium">Threads</Text>
                        </Button>
                      </If>
                      <Each of={ACTIVITY_TABS} key={(kind) => kind}>
                        {(kind) => (
                          <Button
                            testID={`pr-tab-${kind()}`}
                            selected={effectiveSummaryActivityTab() === kind()}
                            onPress={() => summaryActivityTab.set(kind())}
                            class="h-6 flex-row items-center justify-center rounded-md px-2 text-xs font-medium transition"
                            classList={segmentedTabClass(effectiveSummaryActivityTab() === kind())}
                          >
                            <Text class="text-xs font-medium">
                              {kind()[0]!.toUpperCase() + kind().slice(1)}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>

                    <If
                      when={
                        effectiveSummaryActivityTab() === "threads" && pr().forge === "github"
                      }
                    >
                      <PullRequestDiscussions
                        registry={props.registry}
                        pr={pr()}
                        revision={activityRevision()}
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
                </If>

                <If when={effectiveMainTab() === "code"}>
                  <PullRequestCodeTab
                    registry={props.registry}
                    pr={pr()}
                    revision={activityRevision()}
                  />
                </If>

                <If when={effectiveMainTab() === "artifacts" && artifactsAvailable()}>
                  <PullRequestActivityList
                    registry={props.registry}
                    pr={pr()}
                    waitForHead={!!unseenHead()}
                    kind="artifacts"
                    revision={activityRevision()}
                  />
                </If>

                <If when={effectiveMainTab() === "checks"}>
                  <View class="flex-1 min-h-0 flex-col gap-2">
                    <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2 min-w-0">
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label="Back to Summary"
                          onPress={() => {
                            mainTab.set("summary");
                            ciLogsOpen.set(false);
                          }}
                        />
                        <Text class="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
                          {`${pr().checksPassed} passed, ${pr().checksFailed} failed, ${pr().checksPending} pending`}
                        </Text>
                      </View>
                      <View class="shrink-0 flex-row items-center gap-1.5">
                        <UiButton
                          size="xs"
                          variant="secondary"
                          label={
                            ciLogsLoading()
                              ? "Loading…"
                              : pr().forge === "forgejo"
                                ? "View CI tasks"
                                : "View CI Logs"
                          }
                          busy={ciLogsLoading()}
                          onPress={() => void loadCiLogs()}
                          testID="pr-view-ci-logs"
                        />
                        <If when={pr().forge === "github"}>
                          <UiButton
                            size="xs"
                            variant="primary"
                            label={ciRerunBusy() ? "Rerunning…" : "Rerun failed CI"}
                            busy={ciRerunBusy()}
                            onPress={() => void rerunFailedCi()}
                            testID="pr-rerun-ci"
                          />
                        </If>
                      </View>
                    </View>

                    <If when={ciLogsOpen()}>
                      <View class="flex-1 min-h-0 gap-1.5">
                        <View class="shrink-0 flex-row items-center justify-between gap-2">
                          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
                            {ciLogsSummary() || "CI Logs"}
                          </Text>
                          <UiButton
                            size="xs"
                            variant="ghost"
                            label="Back to checks"
                            onPress={() => ciLogsOpen.set(false)}
                          />
                        </View>
                        <UiErrorBanner message={ciLogsError()} />
                        <Scroll
                          testID="pr-ci-logs"
                          class="flex-1 min-h-0 rounded-lg border border-border/70 bg-muted/40"
                          contentClass="p-3"
                        >
                          <Text class="font-mono text-xs leading-relaxed text-foreground select-text">
                            {ciLogsLoading() ? "Fetching CI logs…" : ciLogsOutput()}
                          </Text>
                        </Scroll>
                      </View>
                    </If>

                    <If when={!ciLogsOpen()}>
                      <Scroll
                        class="flex-1 min-h-0 rounded-lg border border-border/60 bg-background/50"
                        contentClass="gap-1 p-2"
                      >
                        <If when={sortedChecks().length === 0}>
                          <View class="items-center py-6">
                            <Text class="text-xs text-muted-foreground">No checks reported.</Text>
                          </View>
                        </If>
                        <Each
                          of={sortedChecks()}
                          key={(check) => `${check.runId ?? ""}:${check.name}`}
                        >
                          {(check) => (
                            <View class="flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent/50">
                              <View
                                class="size-2 shrink-0 rounded-full"
                                classList={ciStatusDotClass(check().status)}
                              />
                              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                                {check().name}
                              </Text>
                              <Text class="shrink-0 text-xs font-mono text-muted-foreground">
                                {ciCheckStatusLabel(check())}
                              </Text>
                              <If
                                when={
                                  pr().forge === "github" &&
                                  (Boolean(check().runId) || check().status === "failing")
                                }
                              >
                                <UiButton
                                  size="xs"
                                  variant="ghost"
                                  label="Logs"
                                  onPress={() =>
                                    void loadCiLogs({
                                      ...(check().runId ? { runId: check().runId } : {}),
                                      checkName: check().name,
                                    })
                                  }
                                />
                              </If>
                              <If when={Boolean(check().detailsUrl)}>
                                <UiIconButton
                                  icon="externalLink"
                                  size="xs"
                                  accessibilityLabel={`Open ${check().name} details`}
                                  onPress={() => openExternalUrl(check().detailsUrl ?? "")}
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

      <If when={pullRequest() === null}>
        <View class="flex-1 min-h-0 items-center justify-center gap-3 p-6">
          <UiIcon name="gitPullRequest" class="size-6 tint-muted-foreground/60" />
          <Text class="text-center text-sm text-muted-foreground">
            No pull request is linked to this branch.
          </Text>
          <If when={props.onCreatePullRequest !== undefined}>
            <UiButton
              size="sm"
              variant="primary"
              label="Create pull request…"
              testID="pr-empty-create"
              onPress={() => props.onCreatePullRequest?.()}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
