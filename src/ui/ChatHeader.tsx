import { scriptPreviewRequest, type ScriptPreviewRequest } from "./previewTarget";
import { PullRequestDiscussions } from "./PullRequestDiscussions";
import { PullRequestActivityList } from "./PullRequestActivityList";
import type { PressEvent } from "nsh";
import { cleanup, computed, effect, lifecycle, Scroll, setColorScheme, signal, Text, View } from "nsh";
import { Button, Dialog, Input, Select, Menu, MenuItem, MenuSeparator } from "nsh/base";

import type {
  CiCheckStatus,
  EnvironmentId,
  ProjectScript,
  ProjectScriptsSnapshot,
  WorktreeSetupSnapshot,
  PullRequestCheck,
  PullRequestInfo,
  PullRequestActivityKind,
  PullRequestReviewState,
  PullRequestState,
  RunRecord,
  ThreadId,
  ThreadGoal,
  ThreadGoalAction,
  ThreadGoalStatus,
  TokenUsage,
} from "../contracts";
import { isAuthHttpError, type ClientRegistry } from "../runtime";
import { keybindingsStore } from "./keybindings";
import { resolveCommandShortcutLabel } from "./commandPalette";
import { ThreadRelationshipsControl } from "./ThreadRelationshipsControl";
import { type IconName, UiIcon, UiIconButton } from "./icons";
import { describeError, dispatchChecked, type Tone } from "./logic";
import { SelectTrigger, UiBadge, UiButton, UiErrorBanner, UiField, UiToggle } from "./primitives";
import {
  EMPTY_PROJECT_SCRIPT_DRAFT,
  PROJECT_SCRIPT_CONFLICT_MESSAGE,
  ProjectScriptEditorDialog,
  ScriptIcon,
  appendSettingsProjectScript,
  buildSaveProjectScriptsPayload,
  buildSettingsProjectScript,
  importRepositoryProjectScript,
  isProjectScriptsConflict,
  nextSettingsProjectScriptId,
  projectScriptDraftFrom,
  removeSettingsProjectScript,
  replaceSettingsProjectScript,
  repositoryProjectScripts,
  settingsProjectScripts,
  upsertSettingsProjectScriptByName,
  type ProjectScriptDraft,
  type ProjectScriptEditorRequest,
  type ProjectScriptEditorResult,
} from "./ProjectScriptEditor";

export interface ChatHeaderProps {
  registry: ClientRegistry;
  onOpenSubagent?: (threadId: ThreadId | null) => void;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  onOpenHandoff?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenScriptPreview?: (request: ScriptPreviewRequest) => void;
  onOpenTerminal?: (id: string) => void;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
}

function goalStatusLabel(status: ThreadGoalStatus): string {
  switch (status) {
    case "active":
      return "active";
    case "paused":
      return "paused";
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
  }
}

function formatGoalMeta(goal: ThreadGoal): string {
  return `${goalStatusLabel(goal.status)} · iter ${goal.iterations}`;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${Math.max(0, Math.round(count))}`;
}

function prCiSummary(pr: PullRequestInfo): string | null {
  if (pr.ciStatus === "none") return null;
  if (pr.ciStatus === "failing") return `✗ ${pr.checksFailed || 1}`;
  if (pr.ciStatus === "pending") return `● ${pr.checksPending || 1}`;
  if (pr.ciStatus === "passing") return `✓ ${pr.checksPassed || 1}`;
  return "·";
}

function prCiColorClass(status: CiCheckStatus): Record<string, boolean> {
  return {
    "text-emerald-600 dark:text-emerald-400": status === "passing",
    "text-red-600 dark:text-red-400": status === "failing",
    "text-amber-600 dark:text-amber-400": status === "pending",
    "text-muted-foreground": status === "neutral" || status === "none",
  };
}

function prStateBadge(state: PullRequestState): { label: string; tone: Tone } {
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

function prReviewBadge(state: PullRequestReviewState): { label: string; tone: Tone } | null {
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

function prCiBadge(status: CiCheckStatus): { label: string; tone: Tone } | null {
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

function ciStatusDotClass(status: CiCheckStatus): Record<string, boolean> {
  return {
    "bg-emerald-500": status === "passing",
    "bg-red-500": status === "failing",
    "bg-amber-500": status === "pending",
    "bg-muted-foreground/60": status === "neutral" || status === "none",
  };
}

function ciCheckStatusLabel(check: PullRequestCheck): string {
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

function sortChecks(checks: PullRequestCheck[]): PullRequestCheck[] {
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

function formatAdoptHandoffError(error: unknown): string {
  const detail = describeError(error);
  const needsPermissionNote =
    isAuthHttpError(error) && !/full[- ]access/i.test(detail);
  const suffix = needsPermissionNote ? " (full-access permission required)" : "";
  return `Could not make it a normal thread: ${detail}${suffix}`;
}

function openExternalUrl(url: string): void {
  if (url === "") return;
  const win = (globalThis as { open?: (u: string, target?: string, features?: string) => unknown })
    .open;
  if (typeof win === "function") {
    win(url, "_blank", "noopener,noreferrer");
  }
}

export function ChatHeader(props: ChatHeaderProps) {
  const editingTitle = signal(false);
  const titleDraft = signal("");
  const titleHovered = signal(false);
  const menuOpen = signal(false);
  const actionBusy = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const adoptConfirming = signal(false);
  const adoptBusy = signal(false);
  const adoptError = signal<string | null>(null);

  const prDialogOpen = signal(false);
  const activityKind = signal<PullRequestActivityKind | "threads" | null>(null);
  const activityRevision = signal(0);
  const activityTabs = ["comments", "reviews", "commits"] as const;
  effect(() => {
    if (!prDialogOpen()) activityKind.set(null);
  });
  const prRefreshing = signal(false);
  const prActionError = signal<string | null>(null);
  const ciLogsOpen = signal(false);
  const ciLogsLoading = signal(false);
  const ciLogsOutput = signal("");
  const ciLogsSummary = signal("");
  const ciLogsError = signal<string | null>(null);
  const ciRerunBusy = signal(false);
  const ciRerunFeedback = signal<{ ok: boolean; message: string } | null>(null);

  const createPrDialogOpen = signal(false);
  const createPrHead = signal<string | null>(null);
  const confirmPrHead = signal<string | null>(null);
  const createPrTitle = signal("");
  const createPrBody = signal("");
  const createPrBase = signal("");
  const createPrDraft = signal(false);
  const createPrBusy = signal(false);
  const createPrError = signal<string | null>(null);

  const mergeForkDialogOpen = signal(false);
  const mergeForkSummary = signal("");
  const mergeForkSourceRunId = signal("latest");
  const mergeForkBusy = signal(false);
  const mergeForkError = signal<string | null>(null);

  const projectScripts = signal<ProjectScript[]>([]);
  const scriptsRevision = signal("");
  const worktreeSetup = signal<WorktreeSetupSnapshot | null>(null);
  const retryingSetup = signal(false);
  const scriptsLoading = signal(false);
  const scriptsBusy = signal(false);
  const scriptsSaving = signal(false);
  const scriptEditor = signal<ProjectScriptEditorRequest | null>(null);
  const scriptNotice = signal<{ ok: boolean; message: string } | null>(null);

  let lastThreadScope = "";
  let lastScriptScope = "";
  let prGeneration = 0;
  const scriptsRefresh = signal(0);
  let scriptsGeneration = 0;
  let scriptsSaveGeneration = 0;
  let scriptEditorToken = 0;
  const scriptWarnings = signal<string[]>([]);
  let scriptNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let renameDismissed = false;
  let titleClickTimer: ReturnType<typeof setTimeout> | null = null;
  let ciLogsGeneration = 0;
  let adoptGeneration = 0;

  const clearTitleClickTimer = () => {
    if (titleClickTimer !== null) {
      clearTimeout(titleClickTimer);
      titleClickTimer = null;
    }
  };

  const clearScriptNoticeTimer = () => {
    if (scriptNoticeTimer !== null) {
      clearTimeout(scriptNoticeTimer);
      scriptNoticeTimer = null;
    }
  };

  const showScriptNotice = (ok: boolean, message: string) => {
    clearScriptNoticeTimer();
    scriptNotice.set({ ok, message });
    scriptNoticeTimer = setTimeout(() => {
      scriptNoticeTimer = null;
      scriptNotice.set(null);
    }, 3500);
  };

  cleanup(() => {
    scriptsGeneration++;
    scriptsSaveGeneration++;
    scriptEditorToken++;
    clearTitleClickTimer();
    clearScriptNoticeTimer();
  });

  const store = computed(() => props.registry.activeStore());
  const projects = computed(() => store()?.projects() ?? []);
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
  const activeProject = computed(() => {
    const projectId = activeThread()?.projectId ?? props.registry.activeProjectId();
    if (projectId === null) return null;
    return projects().find((project) => project.id === projectId) ?? null;
  });
  const parentId = computed(() => activeThread()?.lineage.parentThreadId ?? null);
  const isForkThread = computed(
    () =>
      activeThread()?.lineage.relationshipToParent === "fork" &&
      activeThread()?.lineage.parentThreadId !== null,
  );
  const parentThread = computed(() => {
    const id = parentId();
    if (id === null) return null;
    return threads().find((thread) => thread.id === id) ?? null;
  });
  const goal = computed(() => activeThread()?.goal ?? null);
  const latestUsage = computed<TokenUsage | null>(() => {
    const runs = detail()?.runs ?? [];
    let latest: RunRecord | null = null;
    for (const run of runs) {
      if (run.usage === undefined) continue;
      if (latest === null || run.ordinal >= latest.ordinal) latest = run;
    }
    return latest?.usage ?? null;
  });
  const isPinned = computed(() => (activeThread()?.pinnedAt ?? null) !== null);
  const isArchived = computed(() => (activeThread()?.archivedAt ?? null) !== null);
  const handoff = computed(() => activeThread()?.handoff ?? null);
  const linkOrigin = computed(() => activeThread()?.linkOrigin ?? null);
  const isOriginFenced = computed(() => linkOrigin()?.fenced === true);
  const fencedOriginLabel = computed(() => {
    const origin = linkOrigin();
    if (origin === null) return "";
    const matched = (store()?.peerLinks() ?? []).find((link) => link.id === origin.linkId);
    if (matched !== undefined && matched.peerName.trim() !== "") return matched.peerName;
    return origin.sourceEnvironmentId;
  });
  const canAdoptOrigin = computed(() => {
    const envId = props.registry.activeEnvironmentId();
    if (envId === null) return false;
    return (
      props.registry.environments().find((env) => env.environmentId === envId)
        ?.maxRuntimeMode === "full-access"
    );
  });
  const prSnapshot = computed(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    return props.registry.getThreadPullRequest(envId, threadId);
  });
  const pullRequest = computed(() => prSnapshot()?.pullRequest ?? null);
  const seenHead = signal<string | undefined>(undefined);
  const unseenHead = computed(() => {
    const pr = pullRequest();
    return pr?.state === "open" && seenHead() && pr.headSha !== seenHead() ? pr.headSha : undefined;
  });
  effect(() => {
    const sha = prDialogOpen() ? pullRequest()?.headSha : undefined;
    if (!sha || !seenHead()) seenHead.set(sha);
  });
  const updatingReview = signal(false);
  const reviewTarget = computed(() => {
    const snapshot = prSnapshot();
    const pr = snapshot?.pullRequest;
    const workspace = activeThread()?.workspace;
    const branch = snapshot?.branch;
    const localSha = snapshot?.reviewLocalSha;
    if (!pr?.headSha || !localSha || !branch || workspace?.mode !== "worktree" ||
        workspace.branch !== branch || workspace.repositories?.length || unseenHead()) return null;
    return { branch, localSha, target: { url: pr.url, headSha: pr.headSha } };
  });
  const updateReview = async () => {
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    const target = reviewTarget();
    if (!env || !tid || !target || updatingReview() || prRefreshing() ||
        activeThread()?.activeRunId || isArchived() || target.localSha === target.target.headSha) return;
    const generation = prGeneration;
    updatingReview.set(true);
    prActionError.set(null);
    try {
      await props.registry.fastForwardReview(env, tid, target);
    } catch (err) {
      if (generation === prGeneration && prDialogOpen() &&
          reviewTarget()?.target.headSha === target.target.headSha) prActionError.set(describeError(err));
    } finally {
      if (generation === prGeneration) updatingReview.set(false);
    }
  };
  const sortedChecks = computed(() => sortChecks(pullRequest()?.checks ?? []));
  const firstFailingCheck = computed(
    () => sortedChecks().find((check) => check.status === "failing") ?? null,
  );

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
        if (prDialogOpen() && head && pullRequest()?.headSha === head) seenHead.set(head);
      }
    } catch (err) {
      if (force && generation === prGeneration) prActionError.set(describeError(err));
      // Non-fatal on background load: workspaces without a remote or offline gh should not block chat.
    } finally {
      if (force && generation === prGeneration) prRefreshing.set(false);
    }
  };

  const resetPrUiState = () => {
    prGeneration += 1;
    updatingReview.set(false);
    seenHead.set(undefined);
    createPrBusy.set(false);
    prRefreshing.set(false);
    ciLogsGeneration += 1;
    prDialogOpen.set(false);
    prActionError.set(null);
    ciLogsOpen.set(false);
    ciLogsLoading.set(false);
    ciLogsOutput.set("");
    ciLogsSummary.set("");
    ciLogsError.set(null);
    ciRerunBusy.set(false);
    ciRerunFeedback.set(null);
    createPrDialogOpen.set(false);
    createPrError.set(null);
  };

  const mergeForkTurnItems = computed(() => {
    const items: Array<{ value: string; title: string }> = [
      { value: "latest", title: "Latest (entire fork)" },
    ];
    const currentDetail = detail();
    const thread = activeThread();
    if (currentDetail === null || thread === null || currentDetail.thread.id !== thread.id) {
      return items;
    }
    const assistantByRun = new Map<string, string>();
    for (const item of currentDetail.items) {
      if (item.type === "assistant_message" && item.runId !== null) {
        const trimmed = item.text.trim();
        if (trimmed !== "") assistantByRun.set(item.runId, trimmed);
      }
    }
    const completedRuns = currentDetail.runs.filter(
      (run) => run.status === "completed" && assistantByRun.has(run.id),
    );
    for (const run of completedRuns) {
      const reply = assistantByRun.get(run.id) ?? "";
      const snippet = reply.replace(/\s+/g, " ").slice(0, 48);
      items.push({
        value: run.id,
        title: `Turn ${run.ordinal}: ${snippet}${reply.length > 48 ? "…" : ""}`,
      });
    }
    return items;
  });

  const mergeForkTurnLabel = computed(() => {
    const selected = mergeForkSourceRunId();
    return (
      mergeForkTurnItems().find((item) => item.value === selected)?.title ??
      "Latest (entire fork)"
    );
  });

  const resetMergeForkState = () => {
    mergeForkDialogOpen.set(false);
    mergeForkSummary.set("");
    mergeForkSourceRunId.set("latest");
    mergeForkBusy.set(false);
    mergeForkError.set(null);
  };

  const openMergeForkDialog = () => {
    mergeForkSummary.set("");
    mergeForkSourceRunId.set("latest");
    mergeForkError.set(null);
    mergeForkDialogOpen.set(true);
  };

  const submitMergeFork = async () => {
    const envId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    const targetParentId = parentId();
    if (envId === null || thread === null || targetParentId === null || mergeForkBusy()) return;
    const summary = mergeForkSummary().trim();
    const selectedRunId = mergeForkSourceRunId();
    const sourcePoint = selectedRunId !== "latest" ? { sourceRunId: selectedRunId } : undefined;
    mergeForkBusy.set(true);
    mergeForkError.set(null);
    try {
      const receipt = await props.registry.mergeForkThread(
        envId,
        thread.id,
        targetParentId,
        summary || undefined,
        sourcePoint,
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected the merge fork command.");
      }
      resetMergeForkState();
      props.registry.selectThread(targetParentId);
    } catch (err) {
      mergeForkError.set(describeError(err));
    } finally {
      mergeForkBusy.set(false);
    }
  };

  const openPrDialog = () => {
    prActionError.set(null);
    ciRerunFeedback.set(null);
    ciLogsError.set(null);
    prDialogOpen.set(true);
  };

  const openCreatePrDialog = () => {
    prDialogOpen.set(false);
    createPrError.set(null);
    createPrHead.set(prSnapshot()?.branch ?? null);
    confirmPrHead.set(null);
    createPrTitle.set(activeThread()?.title ?? "");
    createPrBody.set("");
    createPrBase.set("");
    createPrDraft.set(false);
    createPrDialogOpen.set(true);
  };

  const loadCiLogs = async (options?: { runId?: string; checkName?: string }) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    const mine = ++ciLogsGeneration;
    const targetCheck = options ?? firstFailingCheck();
    activityKind.set(null);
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
    if (envId === null || threadId === null || ciRerunBusy() || pullRequest()?.forge !== "github") return;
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

  const submitCreatePr = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const title = createPrTitle().trim();
    if (envId === null || threadId === null || createPrBusy()) return;
    if (title === "") {
      createPrError.set("Enter a pull request title.");
      return;
    }
    const body = createPrBody().trim();
    const base = createPrBase().trim();
    const draft = createPrDraft();
    const generation = prGeneration;
    createPrBusy.set(true);
    createPrError.set(null);
    try {
      const status = await props.registry.fetchVcsStatus(envId, threadId);
      if (generation !== prGeneration || !createPrDialogOpen() ||
          props.registry.activeEnvironmentId() !== envId || props.registry.activeThreadId() !== threadId) return;
      const head = status.branch;
      if (!head || (createPrHead() && createPrHead() !== head)) {
        createPrError.set("Check out the intended branch and reopen this form.");
        return;
      }
      if (title !== createPrTitle().trim() || body !== createPrBody().trim() ||
          base !== createPrBase().trim() || draft !== createPrDraft()) {
        createPrError.set("Details changed. Review your edits and submit again.");
        return;
      }
      if (base === head) {
        createPrError.set("Choose a different base branch.");
        return;
      }
      createPrHead.set(head);
      if (status.isDefaultRef && confirmPrHead() !== head) {
        confirmPrHead.set(head);
        return;
      }
      confirmPrHead.set(null);
      await props.registry.createPullRequest(envId, threadId, {
        title, head, draft,
        ...(body !== "" ? { body } : {}),
        ...(base !== "" ? { base } : {}),
      });
      if (generation !== prGeneration) return;
      createPrDialogOpen.set(false);
      prDialogOpen.set(true);
    } catch (err) {
      if (generation === prGeneration) createPrError.set(describeError(err));
    } finally {
      if (generation === prGeneration) createPrBusy.set(false);
    }
  };

  effect(() => {
    setColorScheme(props.registry.theme());
  });

  effect(() => {
    const threadId = props.registry.activeThreadId();
    const envId = props.registry.activeEnvironmentId();
    const scope = JSON.stringify([envId, threadId]);
    if (scope !== lastThreadScope) {
      lastThreadScope = scope;
      menuOpen.set(false);
      clearTitleClickTimer();
      clearScriptNoticeTimer();
      scriptNotice.set(null);
      renameDismissed = false;
      editingTitle.set(false);
      titleDraft.set("");
      actionError.set(null);
      adoptGeneration += 1;
      adoptConfirming.set(false);
      adoptBusy.set(false);
      adoptError.set(null);
      resetPrUiState();
      resetMergeForkState();
      if (envId !== null && threadId !== null) {
        void refreshPullRequest(false);
      }
    }
  });

  const remoteAvailable = computed(() => !!prSnapshot()?.forge);
  effect(() => {
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    const streams = store()?.pullRequestStreams;
    if (!streams || !env || !tid || lifecycle() === "background" || !remoteAvailable()) return;
    cleanup(streams.watch(tid, snapshot => {
      if (snapshot) props.registry.applyPullRequestStatus(env, tid, snapshot);
    }));
  });

  let previousPrUrl: string | undefined;
  let previousBranch: string | undefined;
  effect(() => {
    const branch = prSnapshot()?.branch;
    const url = pullRequest()?.url;
    if ((previousBranch !== undefined && branch !== previousBranch) ||
        (previousPrUrl && previousPrUrl !== url)) resetPrUiState();
    previousPrUrl = url;
    previousBranch = branch;
  });

  effect(() => {
    if (!isOriginFenced()) {
      adoptConfirming.set(false);
      adoptError.set(null);
    }
  });

  const scriptThreadScope = computed(() => JSON.stringify([
    props.registry.activeEnvironmentId(),
    props.registry.activeThreadId(),
    activeThread()?.workspace?.rootPath ?? null,
  ]));
  const scriptsScope = computed(() => JSON.stringify([scriptThreadScope(), scriptsRefresh()]));
  const settingsScripts = computed(() => settingsProjectScripts(projectScripts()));
  const repositoryScripts = computed(() => repositoryProjectScripts(projectScripts()));
  const settingsScriptNames = computed(
    () => new Set(settingsScripts().map((script) => script.name.trim().toLowerCase())),
  );
  const showScriptMenu = computed(
    () =>
      props.registry.activeEnvironmentId() !== null &&
      props.registry.activeThreadId() !== null &&
      activeThread() !== null,
  );

  const applyScriptsSnapshot = (snapshot: ProjectScriptsSnapshot) => {
    projectScripts.set(snapshot.scripts ?? []);
    scriptWarnings.set(snapshot.warnings ?? []);
    worktreeSetup.set(snapshot.setup ?? null);
    scriptsRevision.set(snapshot.revision);
    scriptsLoading.set(false);
  };

  const isCurrentScriptThread = (
    envId: EnvironmentId,
    threadId: ThreadId,
    scopeKey: string,
  ) =>
    scriptThreadScope() === scopeKey &&
    props.registry.activeEnvironmentId() === envId &&
    props.registry.activeThreadId() === threadId;

  const isCurrentEditorRequest = (request: ProjectScriptEditorRequest) => {
    const current = scriptEditor();
    return current !== null && current.token === request.token &&
      isCurrentScriptThread(request.environmentId, request.threadId, request.scopeKey);
  };

  effect(() => {
    const scope = scriptThreadScope();
    if (scope === lastScriptScope) return;
    lastScriptScope = scope;
    scriptsSaveGeneration += 1;
    scriptEditorToken += 1;
    scriptsSaving.set(false);
    scriptsBusy.set(false);
    scriptEditor.set(null);
  });

  effect(() => {
    scriptsScope();
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const mine = ++scriptsGeneration;
    projectScripts.set([]);
    scriptWarnings.set([]);
    scriptsRevision.set("");
    worktreeSetup.set(null);
    retryingSetup.set(false);
    scriptsLoading.set(true);
    scriptsBusy.set(false);
    if (envId === null || threadId === null) {
      scriptsLoading.set(false);
      return;
    }
    void props.registry.listProjectScripts(envId, threadId).then(snapshot => {
      if (mine !== scriptsGeneration) return;
      applyScriptsSnapshot(snapshot);
      scriptsLoading.set(false);
    }).catch(() => {
      if (mine === scriptsGeneration) {
        scriptWarnings.set(["Unable to load project scripts."]);
        scriptsLoading.set(false);
      }
    });
  });

  const setupFailed = computed(() =>
    worktreeSetup()?.status === "failed" || worktreeSetup()?.status === "background_failed",
  );

  effect(() => {
    const setup = worktreeSetup();
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    if (!setup || setupFailed() || env === null || tid === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void props.registry.getWorktreeSetup(env, tid, controller.signal).then(next => {
        if (!controller.signal.aborted && worktreeSetup() === setup) worktreeSetup.set(next);
      }).catch(() => {
        if (!controller.signal.aborted && worktreeSetup() === setup) worktreeSetup.set({ ...setup });
      });
    }, 1000);
    cleanup(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });

  const retrySetup = async () => {
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    const setup = worktreeSetup();
    if (!setup || !setupFailed() || retryingSetup() || env === null || tid === null) return;
    const generation = scriptsGeneration;
    retryingSetup.set(true);
    try {
      const next = await props.registry.retryWorktreeSetup(env, tid, {
        attempt: setup.attempt, expectedRevision: scriptsRevision(),
      });
      if (generation === scriptsGeneration) worktreeSetup.set(next);
    } catch (error) {
      if (generation === scriptsGeneration) {
        showScriptNotice(false, describeError(error));
        scriptsRefresh.update(n => n + 1);
      }
    } finally {
      if (generation === scriptsGeneration) retryingSetup.set(false);
    }
  };

  const runProjectScript = async (script: ProjectScript) => {
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    if (env === null || tid === null || scriptsBusy() || scriptsSaving() ||
        !projectScripts().includes(script)) return;
    const preview = script.autoOpenPreview && script.previewUrl
      ? scriptPreviewRequest(props.registry, script.previewUrl) : null;
    const generation = scriptsGeneration;
    const current = () => generation === scriptsGeneration &&
      env === props.registry.activeEnvironmentId() && tid === props.registry.activeThreadId();
    scriptsBusy.set(true);
    try {
      const snapshot = await props.registry.listProjectScripts(env, tid);
      if (!current()) return;
      applyScriptsSnapshot(snapshot);
      const fresh = snapshot.scripts.find(entry => entry.id === script.id);
      if (!fresh || fresh.name !== script.name || fresh.command !== script.command ||
          fresh.source !== script.source || !!fresh.stopOnSettle !== !!script.stopOnSettle ||
          fresh.autoOpenPreview !== script.autoOpenPreview ||
          fresh.previewUrl !== script.previewUrl) {
        showScriptNotice(false, "Project scripts changed. Review the updated menu before running.");
        return;
      }
      const terminal = await props.registry.runProjectScript(env, tid, {
        script: fresh,
      });
      // The server may have reused a shell. Leaving this thread must never close it.
      if (!current()) return;
      props.onOpenTerminal?.(terminal.id);
      if (fresh.autoOpenPreview && fresh.previewUrl) {
        if (!preview || !props.onOpenScriptPreview ||
            scriptPreviewRequest(props.registry, fresh.previewUrl)?.key !== preview.key) {
          showScriptNotice(false, "Script sent. Preview unavailable. Check the address, connection and preview permission.");
          return;
        }
        props.onOpenScriptPreview(preview);
      }
      showScriptNotice(true, `Sent “${fresh.name}” to terminal.`);
    } catch (error) {
      if (current()) showScriptNotice(false, describeError(error));
    } finally {
      if (current()) scriptsBusy.set(false);
    }
  };

  const openScriptEditor = (request: Omit<ProjectScriptEditorRequest, "token">) => {
    scriptEditorToken += 1;
    scriptEditor.set({ ...request, token: scriptEditorToken });
  };

  const closeScriptEditor = () => {
    scriptEditorToken += 1;
    scriptEditor.set(null);
  };

  const openAddScriptEditor = () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null || scriptsSaving()) return;
    openScriptEditor({
      mode: "add",
      scriptId: null,
      initial: EMPTY_PROJECT_SCRIPT_DRAFT,
      environmentId: envId,
      threadId,
      scopeKey: scriptThreadScope(),
    });
  };

  const openEditScriptEditor = (script: ProjectScript) => {
    if (script.source !== "settings" || scriptsSaving()) return;
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    openScriptEditor({
      mode: "edit",
      scriptId: script.id,
      initial: projectScriptDraftFrom(script),
      environmentId: envId,
      threadId,
      scopeKey: scriptThreadScope(),
    });
  };

  const persistSettingsScripts = async (
    envId: EnvironmentId,
    threadId: ThreadId,
    scopeKey: string,
    nextSettings: ProjectScript[],
    successMessage: string,
  ): Promise<ProjectScriptEditorResult> => {
    if (scriptsSaving()) {
      return { ok: false, message: "Another project script change is saving. Try again." };
    }
    if (!isCurrentScriptThread(envId, threadId, scopeKey)) {
      return {
        ok: false,
        message: "The active thread changed. Reopen project scripts from the active thread.",
      };
    }
    const saveToken = ++scriptsSaveGeneration;
    const expectedRevision = scriptsRevision();
    scriptsSaving.set(true);
    scriptsGeneration += 1;
    scriptsLoading.set(false);
    try {
      const saved = await props.registry.saveProjectScripts(
        envId,
        threadId,
        buildSaveProjectScriptsPayload(expectedRevision, nextSettings),
      );
      if (!isCurrentScriptThread(envId, threadId, scopeKey)) {
        return {
          ok: false,
          message: "The active thread changed. Reopen project scripts from the active thread.",
        };
      }
      let snapshot: ProjectScriptsSnapshot;
      try {
        snapshot = await props.registry.listProjectScripts(envId, threadId);
      } catch (reloadError) {
        if (!isCurrentScriptThread(envId, threadId, scopeKey)) {
          return {
            ok: false,
            message: "The active thread changed. Reopen project scripts from the active thread.",
          };
        }
        scriptsGeneration += 1;
        scriptsRevision.set(saved.revision);
        // The checkout may have changed while saving. Do not offer stale commands.
        projectScripts.set(saved.scripts);
        scriptWarnings.set([`Could not reload project scripts: ${describeError(reloadError)}`]);
        showScriptNotice(false, "Project scripts were saved, but the updated list could not be loaded.");
        return { ok: true };
      }
      if (!isCurrentScriptThread(envId, threadId, scopeKey)) {
        return {
          ok: false,
          message: "The active thread changed. Reopen project scripts from the active thread.",
        };
      }
      scriptsGeneration += 1;
      applyScriptsSnapshot(snapshot);
      if (successMessage !== "") showScriptNotice(true, successMessage);
      return { ok: true };
    } catch (error) {
      if (!isCurrentScriptThread(envId, threadId, scopeKey)) {
        return {
          ok: false,
          message: "The active thread changed. Reopen project scripts from the active thread.",
        };
      }
      if (isProjectScriptsConflict(error)) {
        return { ok: false, conflict: true, message: PROJECT_SCRIPT_CONFLICT_MESSAGE };
      }
      return { ok: false, message: describeError(error) };
    } finally {
      if (saveToken === scriptsSaveGeneration) scriptsSaving.set(false);
    }
  };

  const saveScriptFromEditor = async (
    draft: ProjectScriptDraft,
    request: ProjectScriptEditorRequest,
  ): Promise<ProjectScriptEditorResult> => {
    if (!isCurrentEditorRequest(request)) {
      return {
        ok: false,
        message: "The active thread changed. Reopen project scripts from the active thread.",
      };
    }
    if (scriptsSaving()) {
      return { ok: false, message: "Another project script change is saving. Try again." };
    }
    const currentSettings = settingsScripts();
    let built: ProjectScript;
    let nextSettings: ProjectScript[] | null;
    try {
      if (request.mode === "edit") {
        const scriptId = request.scriptId;
        if (scriptId === null) return { ok: false, message: "Script not found." };
        built = buildSettingsProjectScript(scriptId, draft);
        nextSettings = replaceSettingsProjectScript(currentSettings, scriptId, built);
        if (nextSettings === null) return { ok: false, message: "Script not found." };
      } else if (request.importFromRepository === true) {
        const imported = upsertSettingsProjectScriptByName(projectScripts(), currentSettings, draft);
        if (!imported.ok) return { ok: false, message: imported.error };
        built = imported.script;
        nextSettings = imported.scripts;
      } else {
        const scriptId = nextSettingsProjectScriptId(
          draft.name,
          projectScripts().map((script) => script.id),
        );
        built = buildSettingsProjectScript(scriptId, draft);
        nextSettings = appendSettingsProjectScript(currentSettings, built);
      }
    } catch (error) {
      return { ok: false, message: describeError(error) };
    }
    return persistSettingsScripts(
      request.environmentId,
      request.threadId,
      request.scopeKey,
      nextSettings,
      request.mode === "edit" ? `Saved “${built.name}”.` : `Added “${built.name}”.`,
    );
  };

  const deleteScriptFromEditor = async (
    request: ProjectScriptEditorRequest,
  ): Promise<ProjectScriptEditorResult> => {
    if (!isCurrentEditorRequest(request)) {
      return {
        ok: false,
        message: "The active thread changed. Reopen project scripts from the active thread.",
      };
    }
    if (request.scriptId === null) return { ok: false, message: "Script not found." };
    if (scriptsSaving()) {
      return { ok: false, message: "Another project script change is saving. Try again." };
    }
    const currentSettings = settingsScripts();
    const deletedName =
      currentSettings.find((script) => script.id === request.scriptId)?.name ??
      request.initial.name;
    const nextSettings = removeSettingsProjectScript(currentSettings, request.scriptId);
    if (nextSettings === null) return { ok: false, message: "Script not found." };
    return persistSettingsScripts(
      request.environmentId,
      request.threadId,
      request.scopeKey,
      nextSettings,
      `Deleted “${deletedName}”.`,
    );
  };

  const reloadScriptsFromEditor = async (
    request: ProjectScriptEditorRequest,
  ): Promise<ProjectScriptEditorResult> => {
    if (!isCurrentEditorRequest(request)) {
      return {
        ok: false,
        message: "The active thread changed. Reopen project scripts from the active thread.",
      };
    }
    try {
      const snapshot = await props.registry.listProjectScripts(
        request.environmentId,
        request.threadId,
      );
      if (!isCurrentEditorRequest(request)) {
        return {
          ok: false,
          message: "The active thread changed. Reopen project scripts from the active thread.",
        };
      }
      scriptsGeneration += 1;
      applyScriptsSnapshot(snapshot);
      return { ok: true };
    } catch (error) {
      if (!isCurrentEditorRequest(request)) {
        return {
          ok: false,
          message: "The active thread changed. Reopen project scripts from the active thread.",
        };
      }
      return { ok: false, message: describeError(error) };
    }
  };

  const importRepositoryScript = async (repositoryScript: ProjectScript) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null || scriptsSaving()) return;
    const scopeKey = scriptThreadScope();
    const initial = projectScriptDraftFrom(repositoryScript);
    const imported = importRepositoryProjectScript(
      projectScripts(),
      settingsScripts(),
      repositoryScript,
    );
    if (!imported.ok || initial.runOnSettle || initial.runOnWorktreeCreate) {
      openScriptEditor({
        mode: "add",
        scriptId: null,
        initial,
        environmentId: envId,
        threadId,
        scopeKey,
        initialError: imported.ok ? null : imported.error,
        importFromRepository: true,
      });
      return;
    }
    const result = await persistSettingsScripts(
      envId,
      threadId,
      scopeKey,
      imported.scripts,
      `Imported “${imported.script.name}”.`,
    );
    if (result.ok || !isCurrentScriptThread(envId, threadId, scopeKey)) return;
    openScriptEditor({
      mode: "add",
      scriptId: null,
      initial,
      environmentId: envId,
      threadId,
      scopeKey,
      initialError: result.message,
      initialConflict: result.conflict === true,
      importFromRepository: true,
    });
  };

  const goToParent = () => {
    const id = parentId();
    if (id !== null) props.registry.selectThread(id);
  };

  const beginRename = () => {
    const thread = activeThread();
    if (thread === null) return;
    clearTitleClickTimer();
    renameDismissed = false;
    actionError.set(null);
    titleDraft.set(thread.title);
    editingTitle.set(true);
  };

  const cancelRename = () => {
    renameDismissed = true;
    editingTitle.set(false);
    titleDraft.set("");
  };

  const commitRename = async () => {
    if (renameDismissed || !editingTitle() || actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) {
      editingTitle.set(false);
      return;
    }
    const nextTitle = titleDraft().trim();
    if (nextTitle === "" || nextTitle === thread.title) {
      editingTitle.set(false);
      titleDraft.set("");
      return;
    }
    actionError.set(null);
    actionBusy.set("rename");
    try {
      const receipt = await props.registry.renameThread(environmentId, thread.id, nextTitle);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected the rename.");
      }
      editingTitle.set(false);
    } catch (renameError) {
      actionError.set(describeError(renameError));
    } finally {
      actionBusy.set(null);
    }
  };

  const togglePin = async () => {
    if (actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) return;
    actionError.set(null);
    actionBusy.set("pin");
    try {
      const receipt = await props.registry.togglePinThread(
        environmentId,
        thread.id,
        !isPinned(),
      );
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected the pin update.");
      }
    } catch (pinError) {
      actionError.set(describeError(pinError));
    } finally {
      actionBusy.set(null);
    }
  };

  const forkCurrentThread = async () => {
    if (actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) return;
    actionError.set(null);
    actionBusy.set("fork");
    try {
      await props.registry.forkThread(environmentId, thread.id);
    } catch (forkError) {
      actionError.set(describeError(forkError));
    } finally {
      actionBusy.set(null);
    }
  };

  const createProjectFromCurrentThread = async () => {
    if (actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) return;
    actionError.set(null);
    actionBusy.set("create-project");
    try {
      const response = await props.registry.createProjectFromThread(environmentId, thread.id);
      props.registry.selectEnvironmentProjectThread(
        environmentId,
        response.project.id,
        null,
      );
    } catch (createError) {
      actionError.set(describeError(createError));
    } finally {
      actionBusy.set(null);
    }
  };

  const toggleArchive = async () => {
    if (actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) return;
    actionError.set(null);
    actionBusy.set("archive");
    try {
      if (thread.archivedAt !== null) {
        await dispatchChecked(props.registry, environmentId, {
          type: "threadUnarchive",
          threadId: thread.id,
        });
      } else {
        await dispatchChecked(props.registry, environmentId, {
          type: "threadArchive",
          threadId: thread.id,
        });
      }
    } catch (archiveError) {
      actionError.set(describeError(archiveError));
    } finally {
      actionBusy.set(null);
    }
  };

  type ThreadAction = { label: string; icon: IconName; disabled?: boolean; onSelect: () => void };
  const threadActions = computed<ThreadAction[]>(() => [
    {
      label: "Rename",
      icon: "pencil",
      disabled: actionBusy() !== null,
      onSelect: beginRename,
    },
    {
      label: isPinned() ? "Unpin" : "Pin",
      icon: "pin",
      disabled: actionBusy() !== null,
      onSelect: () => void togglePin(),
    },
    {
      label: "Fork thread",
      icon: "gitFork",
      disabled: actionBusy() !== null,
      onSelect: () => void forkCurrentThread(),
    },
    ...(isForkThread()
      ? [
          {
            label: "Merge fork back to parent…",
            icon: "cornerUpRight" as const,
            disabled: actionBusy() !== null || mergeForkBusy(),
            onSelect: openMergeForkDialog,
          },
        ]
      : []),
    {
      label: "Handoff to peer",
      icon: "arrowRightLeft",
      onSelect: () => props.onOpenHandoff?.(),
    },
    {
      label: "Create pull request…",
      icon: "gitPullRequest",
      disabled: actionBusy() !== null,
      onSelect: () => openCreatePrDialog(),
    },
    {
      label: "Create project from thread",
      icon: "folderOpen",
      disabled: actionBusy() !== null,
      onSelect: () => void createProjectFromCurrentThread(),
    },
    {
      label: isArchived() ? "Restore" : "Archive",
      icon: "archive",
      disabled: actionBusy() !== null,
      onSelect: () => void toggleArchive(),
    },
    {
      label: "Command Palette",
      icon: "command",
      onSelect: () => props.onOpenCommandPalette?.(),
    },
  ]);

  const scheduleTitleMenu = () => {
    clearTitleClickTimer();
    titleClickTimer = setTimeout(() => {
      titleClickTimer = null;
      if (!editingTitle()) menuOpen.set(true);
    }, 200);
  };

  const handleTitlePress = (event: PressEvent) => {
    if (event.clickCount === 2) {
      clearTitleClickTimer();
      menuOpen.set(false);
      beginRename();
      return;
    }
    if (event.clickCount === 0) {
      menuOpen.set(true);
      return;
    }
    scheduleTitleMenu();
  };

  const confirmAdoptOrigin = async () => {
    if (adoptBusy()) return;
    const envId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    const origin = thread?.linkOrigin ?? null;
    if (envId === null || thread === null || origin === null || !origin.fenced) return;
    const mine = ++adoptGeneration;
    adoptBusy.set(true);
    adoptError.set(null);
    try {
      await props.registry.adoptHandoff(envId, thread.id, origin.linkId);
      if (mine !== adoptGeneration) return;
      adoptConfirming.set(false);
    } catch (err) {
      if (mine !== adoptGeneration) return;
      adoptError.set(formatAdoptHandoffError(err));
    } finally {
      if (mine === adoptGeneration) adoptBusy.set(false);
    }
  };

  const updateGoal = async (action: ThreadGoalAction) => {
    if (actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) return;
    actionError.set(null);
    actionBusy.set("goal");
    try {
      const receipt = await props.registry.updateThreadGoal(environmentId, thread.id, action);
      if (receipt.status !== "accepted") {
        throw new Error(receipt.error ?? "The server rejected the goal update.");
      }
    } catch (goalError) {
      actionError.set(describeError(goalError));
    } finally {
      actionBusy.set(null);
    }
  };

  const headerPaddingStyle = () => {
    const left = props.titleBarLeftInset ?? 0;
    const right = props.titleBarRightInset ?? 0;
    if (left <= 0 && right <= 0) return undefined;
    return {
      ...(left > 0 ? { paddingLeft: left } : {}),
      ...(right > 0 ? { paddingRight: right } : {}),
    };
  };

  return (
    <View class="shrink-0 border-b border-border/60 bg-background">
      <View
        desktop={{ windowDrag: true }}
        style={headerPaddingStyle()}
        class="h-[52px] shrink-0 flex-row items-center gap-2 px-4"
      >
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <If when={activeProject()}>
            {(project) => (
              <View class="shrink flex-row items-center gap-2 min-w-0">
                <View class="min-w-0 shrink flex-row items-center gap-1.5">
                  <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                  <Text
                    testID="header-project-name"
                    class="truncate text-sm text-muted-foreground"
                  >
                    {project().title}
                  </Text>
                </View>
                <Text class="shrink-0 text-sm text-muted-foreground/50">/</Text>
              </View>
            )}
          </If>

          <If when={parentId() !== null}>
            <View class="shrink-0 flex-row items-center gap-2">
              <Button
                onPress={goToParent}
                accessibilityLabel="Go to parent thread"
                testID="back-to-parent"
                class="rounded-sm px-1 py-0.5 hover:bg-accent/60"
              >
                <Text class="truncate text-sm text-muted-foreground hover:text-foreground">
                  {`← ${parentThread()?.title ?? "Parent"}`}
                </Text>
              </Button>
              <Text class="shrink-0 text-sm text-muted-foreground/50">/</Text>
            </View>
          </If>

          <If when={editingTitle() && activeThread() !== null}>
            <Input
              value={titleDraft()}
              onChange={({ value }) => titleDraft.set(value)}
              onSubmit={() => void commitRename()}
              onBlur={() => void commitRename()}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === "Escape") {
                  cancelRename();
                }
              }}
              autoFocus
              selectTextOnFocus
              submitBehavior="submit"
              placeholder="Thread title"
              accessibilityLabel="Thread title"
              testID="header-rename-input"
              class="h-7 flex-1 min-w-0 rounded-sm bg-transparent px-1 text-sm font-medium text-foreground ring-1 ring-inset ring-ring/50 focus:ring-ring"
            />
          </If>

          <If when={!editingTitle()}>
            <If when={activeThread()}>
              {(thread) => (
                <Menu
                  open={menuOpen()}
                  onOpenChange={({ open }) => {
                    clearTitleClickTimer();
                    if (open) scheduleTitleMenu();
                    else menuOpen.set(false);
                  }}
                  popupClass="w-64 rounded-lg border border-border bg-popover p-1 shadow-lg"
                  trigger={
                    <View
                      role="button"
                      accessibilityState={{ expanded: menuOpen() }}
                      accessibilityLabel={`Thread actions for ${thread().title}`}
                      testID="header-title-button"
                      onPress={handleTitlePress}
                      focusable
                      onContextMenu={() => menuOpen.set(true)}
                      onMouseEnter={() => titleHovered.set(true)}
                      onMouseLeave={() => titleHovered.set(false)}
                      class="min-w-0 shrink flex-row items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-accent/60 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <Text class="truncate text-sm font-medium text-foreground">
                        {thread().title}
                      </Text>
                      <UiIcon
                        name="chevronDown"
                        class={
                          titleHovered() || menuOpen()
                            ? "size-3.5 shrink-0 tint-muted-foreground opacity-100 transition-opacity"
                            : "size-3.5 shrink-0 tint-muted-foreground opacity-45 transition-opacity"
                        }
                      />
                    </View>
                  }
                >
                  <Each of={threadActions()} key={(item) => item.icon}>
                    {(item) => (
                      <MenuItem
                        testID={`thread-action-${item().icon}`}
                        accessibilityLabel={item().label}
                        disabled={item().disabled}
                        onSelect={() => item().onSelect()}
                        class="flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent focus:bg-accent disabled:opacity-50"
                      >
                        <UiIcon name={item().icon} class="size-4 tint-muted-foreground" />
                        <Text class="flex-1 text-sm text-foreground">{item().label}</Text>
                        <If when={item().icon === "command"}>
                          <Text class="text-xs text-muted-foreground">{resolveCommandShortcutLabel(keybindingsStore.rules(), "commandPalette.toggle") ?? ""}</Text>
                        </If>
                      </MenuItem>
                    )}
                  </Each>
                </Menu>
              )}
            </If>
            <If when={activeThread() === null}>
              <Text class="truncate text-sm font-medium text-foreground">c-gear</Text>
            </If>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={pullRequest()}>
            {(pr) => {
              const ciText = computed(() => prCiSummary(pr()));
              return (
                <Button
                  onPress={openPrDialog}
                  accessibilityLabel={`Inspect pull request #${pr().number}: ${pr().title}`}
                  testID="header-pr-link"
                  class="h-7 shrink-0 flex-row items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 hover:bg-accent/70 active:opacity-80"
                >
                  <UiIcon
                    name="gitPullRequest"
                    class="size-3 shrink-0 tint-muted-foreground"
                  />
                  <Text
                    class="text-xs font-mono font-medium"
                    classList={{
                      "text-emerald-600 dark:text-emerald-400": pr().state === "open",
                      "text-purple-600 dark:text-purple-400": pr().state === "merged",
                      "text-red-600 dark:text-red-400": pr().state === "closed",
                      "text-muted-foreground": pr().state === "draft",
                    }}
                  >
                    {`#${pr().number}`}
                  </Text>
                  <If when={ciText() !== null}>
                    <Text
                      testID="header-pr-ci"
                      class="text-xs font-mono"
                      classList={prCiColorClass(pr().ciStatus)}
                    >
                      {ciText()}
                    </Text>
                  </If>
                </Button>
              );
            }}
          </If>

          <If when={latestUsage()}>
            {(usage) => (
              <Text
                testID="header-token-usage"
                class="mr-0.5 shrink-0 text-xs font-mono text-muted-foreground/80"
              >
                {`${formatTokenCount(usage().totalTokens)} tok`}
              </Text>
            )}
          </If>

          <If when={showScriptMenu()}>
            <Menu align="end" popupClass="w-72 rounded-lg border border-border bg-popover p-1 shadow-lg"
              trigger={
                <Button class="size-7 items-center justify-center rounded-md hover:bg-accent"
                  disabled={scriptsBusy() || scriptsSaving()} accessibilityLabel="Run project script"
                  testID="header-project-scripts">
                  <UiIcon name="play" class="size-4 tint-foreground" />
                </Button>
              }>
              <If when={scriptsLoading() && projectScripts().length === 0}>
                <Text class="px-2 py-1.5 text-xs text-muted-foreground">Loading project scripts…</Text>
              </If>
              <Each of={projectScripts()} key={script => script.id}>
                {script => (
                  <MenuItem testID={`project-script-${script().id}`} onSelect={() => void runProjectScript(script())}
                    class="flex-row items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent">
                    <ScriptIcon icon={script().icon} class="size-4 tint-muted-foreground" />
                    <View class="flex-1 min-w-0">
                      <Text class="text-sm truncate text-foreground">{script().name}</Text>
                      <Text class="text-xs truncate text-muted-foreground">{script().command}</Text>
                      <If when={script().runOnWorktreeCreate || !!script().runOnSettle}>
                        <Text class="text-xs truncate text-muted-foreground">
                          {[script().runOnWorktreeCreate && "Setup", script().runOnSettle && "Settlement"].filter(Boolean).join(" · ")}
                        </Text>
                      </If>
                      <If when={!!script().autoOpenPreview && !!script().previewUrl}>
                        <Text class="text-xs truncate text-muted-foreground">{`Preview · ${script().previewUrl}`}</Text>
                      </If>
                    </View>
                    <Text class="text-xs text-muted-foreground">{script().source}</Text>
                  </MenuItem>
                )}
              </Each>
              <If when={settingsScripts().length > 0}>
                <MenuSeparator class="my-1 h-px bg-border" />
                <Each of={settingsScripts()} key={script => script.id}>
                  {script => (
                    <MenuItem testID={`project-script-edit-${script().id}`}
                      accessibilityLabel={`Edit ${script().name}`}
                      disabled={scriptsSaving()}
                      onSelect={() => openEditScriptEditor(script())}
                      class="flex-row items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent disabled:opacity-50">
                      <UiIcon name="pencil" class="size-4 tint-muted-foreground" />
                      <Text class="flex-1 min-w-0 truncate text-sm text-foreground">
                        {`Edit ${script().name}`}
                      </Text>
                    </MenuItem>
                  )}
                </Each>
              </If>
              <If when={repositoryScripts().length > 0}>
                <MenuSeparator class="my-1 h-px bg-border" />
                <Text class="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                  From repository
                </Text>
                <Each of={repositoryScripts()} key={script => script.id}>
                  {script => (
                    <MenuItem testID={`project-script-import-${script().id}`}
                      accessibilityLabel={`Import ${script().name}`}
                      disabled={scriptsSaving()}
                      onSelect={() => void importRepositoryScript(script())}
                      class="flex-row items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent disabled:opacity-50">
                      <ScriptIcon icon={script().icon} class="size-4 tint-muted-foreground" />
                      <View class="flex-1 min-w-0">
                        <Text class="text-sm truncate text-foreground">{script().name}</Text>
                        <Text class="text-xs truncate text-muted-foreground">{script().command}</Text>
                      </View>
                      <Text class="text-xs text-muted-foreground">
                        {settingsScriptNames().has(script().name.trim().toLowerCase())
                          ? "Overwrite"
                          : "Import"}
                      </Text>
                    </MenuItem>
                  )}
                </Each>
              </If>
              <MenuSeparator class="my-1 h-px bg-border" />
              <MenuItem testID="project-script-add" accessibilityLabel="Add project script"
                disabled={scriptsSaving()} onSelect={openAddScriptEditor}
                class="flex-row items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent disabled:opacity-50">
                <UiIcon name="plus" class="size-4 tint-muted-foreground" />
                <Text class="flex-1 text-sm text-foreground">Add project script</Text>
              </MenuItem>
              <If when={scriptWarnings().length > 0}>
                <View>
                  <MenuSeparator class="my-1 h-px bg-border" />
                  <Text role="alert" class="p-2 text-xs text-destructive">{scriptWarnings().join("\n")}</Text>
                  <MenuItem testID="project-script-retry" onSelect={() => scriptsRefresh.update(n => n + 1)}
                    class="px-2 py-1.5 rounded-md hover:bg-accent">
                    <Text class="text-sm text-foreground">Reload project scripts</Text>
                  </MenuItem>
                </View>
              </If>
            </Menu>
          </If>
          <If when={activeThread() !== null && props.onOpenHandoff !== undefined}>
            <UiIconButton
              icon="arrowRightLeft"
              size="sm"
              accessibilityLabel="Handoff to peer"
              onPress={() => props.onOpenHandoff?.()}
              testID="header-open-handoff"
            />
          </If>
          <UiIconButton
            icon="command"
            size="sm"
            accessibilityLabel="Open command palette"
            onPress={() => props.onOpenCommandPalette?.()}
            testID="header-command-palette"
          />
          <If when={activeThread() !== null && props.onOpenSubagent !== undefined}>
            <ThreadRelationshipsControl
              registry={props.registry}
              onOpenSubagent={(id) => props.onOpenSubagent?.(id)}
            />
          </If>
          <UiIconButton
            icon="panelRight"
            size="sm"
            active={props.inspectorOpen === true}
            accessibilityLabel="Toggle inspector panel"
            onPress={() => props.onToggleInspector?.()}
            testID="toggle-inspector"
          />
        </View>
      </View>

      <If when={goal()}>
        {(currentGoal) => (
          <View
            testID="header-goal-bar"
            class="flex-row items-center gap-2 border-t border-border/50 bg-muted/25 px-4 py-1.5"
          >
            <UiIcon name="target" class="size-3 shrink-0 tint-muted-foreground" />
            <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
              {currentGoal().objective}
            </Text>
            <Text
              testID="header-goal-status"
              class="shrink-0 text-xs font-mono text-muted-foreground"
            >
              {formatGoalMeta(currentGoal())}
            </Text>
            <If when={currentGoal().status === "active"}>
              <UiIconButton
                icon="pause"
                size="xs"
                accessibilityLabel="Pause goal"
                disabled={actionBusy() !== null}
                onPress={() => void updateGoal({ type: "pause" })}
                testID="header-goal-pause"
              />
            </If>
            <If when={currentGoal().status === "paused"}>
              <UiIconButton
                icon="play"
                size="xs"
                accessibilityLabel="Resume goal"
                disabled={actionBusy() !== null}
                onPress={() => void updateGoal({ type: "resume" })}
                testID="header-goal-resume"
              />
            </If>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Clear goal"
              disabled={actionBusy() !== null}
              onPress={() => void updateGoal({ type: "clear" })}
              testID="header-goal-clear"
            />
          </View>
        )}
      </If>

      <If when={handoff()?.status === "released"}>
        <View
          testID="header-readonly-banner"
          class="flex-row items-center gap-2 border-t border-amber-500/25 bg-amber-500/10 px-4 py-1.5"
        >
          <Text class="shrink-0 text-xs font-medium text-amber-800 dark:text-amber-200">
            Read-only
          </Text>
          <Text class="flex-1 min-w-0 truncate text-xs text-amber-800/90 dark:text-amber-200/90">
            {`Released to ${handoff()?.targetEnvironmentId ?? "another host"}.`}
          </Text>
        </View>
      </If>

      <If when={isOriginFenced()}>
        <View
          testID="header-fenced-banner"
          class="gap-1.5 border-t border-amber-500/25 bg-amber-500/10 px-4 py-2"
        >
          <View class="flex-row flex-wrap items-center gap-2">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-xs font-medium text-amber-900 dark:text-amber-100">
                This thread was moved here over a limited link
              </Text>
              <Text class="text-xs text-amber-800/90 dark:text-amber-200/90">
                {`Its agent can change only what ${fencedOriginLabel()} started here and cannot use this machine's links, until you make it a normal thread.`}
              </Text>
            </View>
            <If when={!adoptConfirming()}>
              <View class="shrink-0 flex-row items-center gap-2">
                <If when={!canAdoptOrigin()}>
                  <Text
                    testID="header-adopt-permission-hint"
                    class="text-xs text-amber-800/90 dark:text-amber-200/90"
                  >
                    Full-access required
                  </Text>
                </If>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Make it a normal thread"
                  disabled={!canAdoptOrigin() || adoptBusy()}
                  onPress={() => {
                    adoptError.set(null);
                    adoptConfirming.set(true);
                  }}
                  testID="header-adopt-open"
                />
              </View>
            </If>
          </View>
          <If when={adoptConfirming()}>
            <View
              testID="header-adopt-confirm-panel"
              class="flex-row flex-wrap items-center gap-2 rounded-md border border-border/70 bg-background/90 px-2.5 py-2"
            >
              <Text class="flex-1 min-w-0 text-xs text-foreground">
                {`Remove the limited-link restriction from ${fencedOriginLabel()}? This thread will be allowed to use this machine's peer links and be handed off again.`}
              </Text>
              <UiButton
                size="xs"
                variant="primary"
                label={adoptBusy() ? "Updating…" : "Confirm"}
                busy={adoptBusy()}
                disabled={adoptBusy()}
                onPress={() => void confirmAdoptOrigin()}
                testID="header-adopt-confirm"
              />
              <UiButton
                size="xs"
                variant="ghost"
                label="Cancel"
                disabled={adoptBusy()}
                onPress={() => {
                  adoptConfirming.set(false);
                  adoptError.set(null);
                }}
                testID="header-adopt-cancel"
              />
            </View>
          </If>
          <If when={adoptError() !== null}>
            <View testID="header-adopt-error">
              <UiErrorBanner message={adoptError()} />
            </View>
          </If>
        </View>
      </If>

      <If when={worktreeSetup()}>
        {setup => (
          <View class="border-t border-border/50 px-4 py-1.5 gap-1" testID="worktree-setup">
            <Text role={setupFailed() ? "alert" : "status"} class="text-xs text-foreground">
              {setup().status === "background_failed" ? "Worktree ready, setup script failed"
                : setupFailed() ? "Worktree setup failed"
                : setup().status === "background" ? "Setup running in background" : "Setting up worktree…"}
            </Text>
            <If when={setup().error}>
              <Text class="text-xs text-destructive">{setup().error}</Text>
            </If>
            <View class="flex-row flex-wrap gap-1">
              <If when={!!setup().terminalId && !!props.onOpenTerminal}>
                <UiButton label="Open terminal" size="xs" variant="secondary" testID="worktree-setup-terminal"
                  onPress={() => props.onOpenTerminal?.(setup().terminalId!)} />
              </If>
              <If when={setupFailed() && !isArchived() && !activeThread()?.settledAt}>
                <UiButton label="Retry setup" size="xs" variant="secondary" testID="worktree-setup-retry"
                  disabled={retryingSetup() || scriptsSaving() || !!activeThread()?.activeRunId}
                  onPress={() => void retrySetup()} />
              </If>
            </View>
          </View>
        )}
      </If>

      <If when={scriptNotice()}>
        {(notice) => (
          <View
            testID="header-script-notice"
            class="border-t border-border/50 px-4 py-1.5"
          >
            <UiErrorBanner
              message={notice().message}
              tone={notice().ok ? "success" : "error"}
            />
          </View>
        )}
      </If>

      <If when={actionError() !== null}>
        <View class="border-t border-border/50 px-4 py-1.5">
          <UiErrorBanner message={actionError()} />
        </View>
      </If>

      <Dialog
        open={prDialogOpen()}
        animation="fade"
        role="dialog"
        testID="pr-dialog"
        accessibilityLabel="Pull request and CI checks"
        onOpenChange={({ open }) => {
          prDialogOpen.set(open);
          if (!open) {
            ciLogsOpen.set(false);
          }
        }}
        backdropClass="bg-black/40"
        class="m-auto w-full max-w-2xl rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <View class="gap-3 p-5" style={{ height: 480 }}>
          <If when={pullRequest()}>
            {(pr) => {
              const stateBadge = () => prStateBadge(pr().state);
              const reviewBadge = () => prReviewBadge(pr().reviewState);
              const ciBadge = () => prCiBadge(pr().ciStatus);
              return (
                <View class="flex-1 min-h-0 gap-3">
                  <View class="shrink-0 flex-row items-start justify-between gap-2">
                    <View class="flex-1 min-w-0 gap-1">
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <UiIcon
                          name="gitPullRequest"
                          class="size-4 shrink-0 tint-muted-foreground"
                        />
                        <Text class="shrink-0 text-sm font-mono font-medium text-muted-foreground">
                          {`#${pr().number}`}
                        </Text>
                        <Text class="flex-1 min-w-0 truncate text-sm font-semibold text-foreground">
                          {pr().title}
                        </Text>
                      </View>
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <UiBadge label={stateBadge().label} tone={stateBadge().tone} />
                        <If when={reviewBadge()}>
                          {(badge) => <UiBadge label={badge().label} tone={badge().tone} />}
                        </If>
                        <If when={ciBadge()}>
                          {(badge) => <UiBadge label={badge().label} tone={badge().tone} />}
                        </If>
                        <Text class="text-xs font-mono text-muted-foreground">
                          {`${pr().headBranch} → ${pr().baseBranch}`}
                        </Text>
                        <If when={pr().isCrossRepository === true}>
                          <Text testID="pr-source-repository" class="min-w-0 truncate text-xs text-muted-foreground">
                            {`Fork · ${pr().headRepositoryNameWithOwner ?? pr().headRepositoryOwnerLogin ?? "Source unavailable"}`}
                          </Text>
                        </If>
                        <If when={pr().headSha}>
                          {(sha) => <Text testID="pr-head-sha" class="text-xs font-mono text-muted-foreground"
                            accessibilityLabel={`Pull request head ${sha()}`}>{sha().slice(0, 8)}</Text>}
                        </If>
                      </View>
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
                      <UiIconButton
                        icon="x"
                        size="sm"
                        accessibilityLabel="Close pull request dialog"
                        onPress={() => prDialogOpen.set(false)}
                      />
                    </View>
                  </View>

                  <If when={reviewTarget()}>{review => (
                    <View class="shrink-0 flex-row items-center gap-2">
                      <Text role="status" testID="pr-review-local" class="flex-1 text-xs text-muted-foreground truncate">
                        {review().localSha === review().target.headSha
                          ? "Worktree at PR head"
                          : `Worktree ${review().localSha.slice(0, 10)} → ${review().target.headSha.slice(0, 10)}`}
                      </Text>
                      <If when={review().localSha !== review().target.headSha}>
                        <UiButton size="xs" variant="secondary" label="Fast-forward worktree" testID="pr-fast-forward"
                          busy={updatingReview()} disabled={updatingReview() || prRefreshing() ||
                            !!activeThread()?.activeRunId || isArchived()} onPress={() => void updateReview()} />
                      </If>
                    </View>
                  )}</If>
                  <If when={unseenHead()}>
                    <View testID="pr-new-head" class="shrink-0 flex-row items-center gap-2">
                      <Text role="status" class="flex-1 text-xs text-muted-foreground">New commits available</Text>
                      <UiButton size="xs" variant="secondary" label="Load new commits" testID="pr-load-head"
                        disabled={prRefreshing()} onPress={() => void refreshPullRequest(true)} />
                    </View>
                  </If>
                  <View class="shrink-0 flex-row items-center justify-between gap-2 border-y border-border/60 py-2">
                    <Text class="min-w-0 truncate text-xs text-muted-foreground">
                      {`${pr().forge} · ${pr().repo} · ${pr().checksPassed} passed, ${pr().checksFailed} failed, ${pr().checksPending} pending`}
                    </Text>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <UiButton
                        size="xs"
                        variant="secondary"
                        label={ciLogsLoading() ? "Loading…" : pr().forge === "forgejo" ? "View CI tasks" : "View CI Logs"}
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

                  <UiErrorBanner message={prActionError()} />
                  <If when={ciRerunFeedback()}>
                    {(fb) => (
                      <UiErrorBanner
                        message={fb().message}
                        tone={fb().ok ? "success" : "error"}
                      />
                    )}
                  </If>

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
                    <View class="shrink-0 flex-row flex-wrap gap-1">
                      <UiButton size="xs" label="Checks" testID="pr-tab-checks"
                        variant={activityKind() === null ? "secondary" : "ghost"}
                        onPress={() => activityKind.set(null)} />
                      <If when={pr().forge === "github"}>
                        <UiButton size="xs" label="Threads" testID="pr-tab-threads"
                          variant={activityKind() === "threads" ? "secondary" : "ghost"}
                          onPress={() => activityKind.set("threads")} />
                      </If>
                      <If when={pr().forge === "github" && !!pr().headSha}>
                        <UiButton size="xs" label="Artifacts" testID="pr-tab-artifacts"
                          variant={activityKind() === "artifacts" ? "secondary" : "ghost"}
                          onPress={() => activityKind.set("artifacts")} />
                      </If>
                      <Each of={activityTabs} key={(kind) => kind}>
                        {(kind) => (
                          <UiButton size="xs" label={kind()[0]!.toUpperCase() + kind().slice(1)}
                            variant={activityKind() === kind() ? "secondary" : "ghost"}
                            testID={`pr-tab-${kind()}`} onPress={() => activityKind.set(kind())} />
                        )}
                      </Each>
                    </View>
                    <If when={prDialogOpen() && activityKind() === "threads" && pr().forge === "github"}>
                      <PullRequestDiscussions registry={props.registry} pr={pr()} revision={activityRevision()} />
                    </If>
                    <If when={prDialogOpen() && activityKind() !== null && activityKind() !== "threads"}>
                      <PullRequestActivityList registry={props.registry} pr={pr()}
                        waitForHead={(activityKind() === "commits" || activityKind() === "artifacts") && !!unseenHead()}
                        kind={activityKind() as PullRequestActivityKind} revision={activityRevision()} />
                    </If>
                  </If>
                  <If when={!ciLogsOpen() && activityKind() === null}>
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
                            <If when={pr().forge === "github" && (Boolean(check().runId) || check().status === "failing")}>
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
              );
            }}
          </If>

          <If when={pullRequest() === null}>
            <View class="flex-1 items-center justify-center gap-3">
              <Text class="text-sm text-muted-foreground">
                No pull request is linked to this branch.
              </Text>
              <View class="flex-row items-center gap-2">
                <UiButton
                  size="sm"
                  variant="primary"
                  label="Create pull request…"
                  onPress={openCreatePrDialog}
                />
                <UiButton
                  size="sm"
                  variant="ghost"
                  label="Close"
                  onPress={() => prDialogOpen.set(false)}
                />
              </View>
            </View>
          </If>
        </View>
      </Dialog>

      <Dialog
        open={createPrDialogOpen()}
        animation="fade"
        role="dialog"
        testID="create-pr-dialog"
        accessibilityLabel="Create pull request"
        closeOnEscape={!createPrBusy()}
        onOpenChange={({ open }) => { if (!createPrBusy()) createPrDialogOpen.set(open); }}
        backdropClass="bg-black/40"
        class="m-auto w-full max-w-lg rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <View class="gap-3 p-5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">Create pull request</Text>
            <UiIconButton
              icon="x"
              size="sm"
              accessibilityLabel="Close create pull request dialog"
              disabled={createPrBusy()}
              onPress={() => createPrDialogOpen.set(false)}
            />
          </View>

          <UiField
            label="Title"
            value={createPrTitle()}
            onChange={(value) => createPrTitle.set(value)}
            placeholder="feat: describe your change"
            testID="create-pr-title"
          />

          <If when={createPrHead()}>
            <Text testID="create-pr-head" class="text-xs font-mono text-muted-foreground">{`From ${createPrHead()}`}</Text>
          </If>
          <UiField
            label="Base branch (optional)"
            value={createPrBase()}
            onChange={(value) => createPrBase.set(value)}
            placeholder="main"
            mono
            testID="create-pr-base"
          />

          <UiField
            label="Description (optional)"
            value={createPrBody()}
            onChange={(value) => createPrBody.set(value)}
            placeholder="Summary of changes and verification…"
            multiline
            testID="create-pr-body"
          />

          <View class="flex-row items-center justify-between pt-1">
            <UiToggle
              checked={createPrDraft()}
              onChange={(checked) => createPrDraft.set(checked)}
              label="Draft PR"
              accessibilityLabel="Create as draft pull request"
            />
            <View class="flex-row items-center gap-2">
              <UiButton
                size="sm"
                variant="ghost"
                label="Cancel"
                disabled={createPrBusy()}
                onPress={() => createPrDialogOpen.set(false)}
              />
              <UiButton
                size="sm"
                variant="primary"
                label={createPrBusy() ? "Working…" : confirmPrHead() ? "Confirm create PR" : "Create PR"}
                busy={createPrBusy()}
                onPress={() => void submitCreatePr()}
                testID="create-pr-submit"
              />
            </View>
          </View>

          <If when={confirmPrHead()}>
            <Text role="alert" testID="create-pr-default-warning" class="text-sm text-amber-600 dark:text-amber-400">
              {`${confirmPrHead()} is the default branch. Confirm to use it as the source of this pull request.`}
            </Text>
          </If>
          <UiErrorBanner message={createPrError()} />
        </View>
      </Dialog>

      <Dialog
        open={mergeForkDialogOpen()}
        animation="fade"
        role="dialog"
        testID="merge-fork-dialog"
        accessibilityLabel="Merge fork back to parent"
        onOpenChange={({ open }) => {
          mergeForkDialogOpen.set(open);
          if (!open) mergeForkError.set(null);
        }}
        backdropClass="bg-black/40"
        class="m-auto w-full max-w-lg rounded-xl border border-border bg-card text-card-foreground shadow-xl"
      >
        <View class="gap-3 p-5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">
              Merge fork back to parent
            </Text>
            <UiIconButton
              icon="x"
              size="sm"
              accessibilityLabel="Close merge fork dialog"
              onPress={() => mergeForkDialogOpen.set(false)}
            />
          </View>

          <Text class="text-xs leading-relaxed text-muted-foreground">
            {`A structured summary of this fork's findings will be appended to ${
              parentThread()?.title ? `"${parentThread()!.title}"` : "the parent thread"
            }.`}
          </Text>

          <View class="gap-1 min-w-0">
            <Text class="text-xs font-medium text-muted-foreground">Merge up to turn</Text>
            <Select
              items={mergeForkTurnItems()}
              value={mergeForkSourceRunId()}
              onChange={({ value }) => {
                if (value !== null) mergeForkSourceRunId.set(value);
              }}
              accessibilityLabel="Merge up to turn"
              testID="merge-fork-source-turn"
              trigger={
                <SelectTrigger
                  label={mergeForkTurnLabel()}
                  minWidth={220}
                  maxWidth={440}
                />
              }
              popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
              itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
            />
          </View>

          <View class="gap-1 min-w-0">
            <Text class="text-xs font-medium text-muted-foreground">Summary (optional)</Text>
            <Input
              testID="merge-fork-summary"
              value={mergeForkSummary()}
              onChange={({ value }) => mergeForkSummary.set(value)}
              placeholder="Optional custom summary (leave blank to summarize latest assistant reply)…"
              multiline
              submitBehavior="newline"
              autoCapitalize="none"
              autoCorrect={false}
              style={{ minHeight: 96 }}
              class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
            />
          </View>

          <UiErrorBanner message={mergeForkError()} />

          <View class="flex-row items-center justify-end gap-2 pt-1">
            <UiButton
              size="sm"
              variant="ghost"
              label="Cancel"
              disabled={mergeForkBusy()}
              onPress={() => mergeForkDialogOpen.set(false)}
            />
            <UiButton
              size="sm"
              variant="primary"
              label={mergeForkBusy() ? "Merging…" : "Merge to parent"}
              busy={mergeForkBusy()}
              onPress={() => void submitMergeFork()}
              testID="merge-fork-submit"
            />
          </View>
        </View>
      </Dialog>

      <ProjectScriptEditorDialog
        canPreview={url => !!props.onOpenScriptPreview && scriptPreviewRequest(props.registry, url) !== null}
        request={scriptEditor()}
        scripts={projectScripts()}
        busy={scriptsSaving()}
        onSubmit={(draft, request) => saveScriptFromEditor(draft, request)}
        onDelete={(request) => deleteScriptFromEditor(request)}
        onReload={(request) => reloadScriptsFromEditor(request)}
        onClose={closeScriptEditor}
      />
    </View>
  );
}
