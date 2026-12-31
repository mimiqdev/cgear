import { scriptPreviewRequest, type ScriptPreviewRequest } from "./previewTarget";
import { prCiColorClass, prCiSummary } from "./PullRequestPanel";
import type { Accessor, JSX, PressEvent } from "nsh";
import { batch, cleanup, computed, effect, lifecycle, setColorScheme, signal, Text, untracked, View } from "nsh";
import { Input, Menu, MenuItem, TitleBar } from "nsh/base";
import { isAvailable as isDesktopAvailable } from "nsh/desktop";
import {
  Alert,
  AlertDescription,
  Badge,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  Field,
  FieldLabel,
  Textarea,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectScript,
  ProjectScriptsSnapshot,
  WorktreeSetupSnapshot,
  ThreadId,
  ThreadIssueLink,
  ThreadGoal,
  ThreadGoalAction,
  ThreadGoalStatus,
  TokenUsage,
} from "../contracts";
import { isAuthHttpError, type ClientRegistry } from "../runtime";
import { keybindingsStore } from "./keybindings";
import { resolveCommandShortcutLabel } from "./commandPaletteLogic";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { showThreadArchivedUndoToast } from "./threadArchiveToast";
import type { ThreadDetailsPresentation } from "./threadDetailsLayout";
import {
  formatIssueChipLabel,
  formatIssueTooltip,
  issueLinkKey,
  issueStateDotClass,
} from "./threadIssues";
import { cgearChamferStyle } from "./cgearTheme";
import { HUD_MEDIUM_FONT_FAMILY } from "./fonts";
import { type IconName, UiIcon, UiIconButton, HoverDropdownMenuTrigger, HoverView } from "./icons";
import { describeError, dispatchChecked } from "./logic";
import { CompactSelect, SOFT_DANGER_BADGE_CLASS, UiButton, UiErrorBanner, UiField, UiToggle, UiTooltip } from "./primitives";
import { formatTokenCount, resolveLatestRunUsage } from "./tokenUsageFormat";
import type { TopicViewMode } from "../runtime/navigationHistory";
import { isTopicLeadThread, resolveEffectiveProjectId, resolveTopicBoundProjectId } from "./topicUiLogic";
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

export interface ChatHeaderProjectScriptActions {
  runScript: (script: ProjectScript) => void;
  openAddScriptEditor: () => void;
}

export interface ChatHeaderProps {
  registry: ClientRegistry;
  onOpenSubagent?: (threadId: ThreadId | null) => void;
  onOpenPullRequest?: () => void;
  onOpenIssue?: (link: ThreadIssueLink) => void;
  onOpenChanges?: () => void;
  createPrRequestNonce?: number;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  threadDetailsPresentation?: ThreadDetailsPresentation;
  threadDetailsOpen?: boolean;
  onToggleThreadDetailsInline?: () => void;
  onThreadDetailsPopoverOpenChange?: (open: boolean) => void;
  onRegisterProjectScriptActions?: (actions: ChatHeaderProjectScriptActions | null) => void;
  onOpenHandoff?: () => void;
  onOpenCommandPalette?: () => void;
  onOpenScriptPreview?: (request: ScriptPreviewRequest) => void;
  onOpenTerminal?: (id: string) => void;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
  titleBarLeadingOffset?: number;
  topicViewMode?: Accessor<TopicViewMode>;
  onChangeTopicViewMode?: (mode: TopicViewMode) => void;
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

function formatAdoptHandoffError(error: unknown): string {
  const detail = describeError(error);
  const needsPermissionNote =
    isAuthHttpError(error) && !/full[- ]access/i.test(detail);
  const suffix = needsPermissionNote ? " (full-access permission required)" : "";
  return `Could not make it a normal thread: ${detail}${suffix}`;
}

export function ChatHeader(props: ChatHeaderProps) {
  const editingTitle = signal(false);
  const titleDraft = signal("");
  const titleHovered = signal(false);
  const menuOpen = signal(false);
  const scriptsMenuOpen = signal(false);
  const actionBusy = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const adoptConfirming = signal(false);
  const adoptBusy = signal(false);
  const adoptError = signal<string | null>(null);

  const createPrDialogOpen = signal(false);
  const createPrHead = signal<string | null>(null);
  const confirmPrHead = signal<string | null>(null);
  const createPrTitle = signal("");
  const createPrBody = signal("");
  const createPrBase = signal("");
  const createPrDraft = signal(false);
  const activeTopicCtx = computed(() => props.registry.getActiveTopicContext());
  const activeTopicInfo = computed(() => {
    const ctx = activeTopicCtx();
    return ctx !== null ? { environmentId: ctx.environmentId, topic: ctx.topic } : null;
  });
  const activeTopicAttentionCount = computed(() => {
    const ctx = activeTopicCtx();
    if (ctx === null) return 0;
    return props.registry.getTopicPendingAttention(ctx.environmentId, ctx.topic.id).length;
  });
  const activeTopicConnectionStale = computed(() => {
    const ctx = activeTopicCtx();
    if (ctx === null) return false;
    const store = props.registry.getStore(ctx.environmentId);
    return store !== null && store.connectionState() !== "connected";
  });
  const showTopicControlsBar = computed(() => {
    const ctx = activeTopicCtx();
    if (ctx === null) return false;
    return (
      ctx.isViewingWorker === true ||
      activeTopicAttentionCount() > 0 ||
      activeTopicConnectionStale()
    );
  });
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
  const activeTopic = computed(() => {
    const threadId = props.registry.activeThreadId();
    if (threadId === null) return null;
    return store()?.getTopicByLeadThreadId(threadId) ?? null;
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: props.registry.activeThreadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: projects(),
      fallbackProjectId: props.registry.activeProjectId(),
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && effectiveProjectId() === null);
  const hasNoProject = computed(() => effectiveProjectId() === null);
  const standaloneBreadcrumbLabel = computed(() => {
    const envs = props.registry.environments();
    if (envs.length > 1) {
      const envId = props.registry.activeEnvironmentId();
      const matched = envs.find((entry) => entry.environmentId === envId);
      if (matched !== undefined && matched.displayName.trim() !== "") {
        return matched.displayName;
      }
    }
    return "General";
  });
  const activeProject = computed(() => {
    const projectId = effectiveProjectId();
    if (projectId === null) return null;
    return projects().find((entry) => entry.id === projectId) ?? null;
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
  const latestUsage = computed<TokenUsage | null>(() =>
    resolveLatestRunUsage(detail()?.runs ?? []),
  );
  const isPinned = computed(() => (activeThread()?.pinnedAt ?? null) !== null);
  const isArchived = computed(() => {
    const thread = activeThread();
    const topicInfo = activeTopicInfo();
    if (topicInfo !== null && thread !== null && topicInfo.topic.leadThreadId === thread.id) {
      return topicInfo.topic.status === "archived" || Boolean(topicInfo.topic.archivedAt);
    }
    return (thread?.archivedAt ?? null) !== null;
  });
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
    if (hasNoProject()) return null;
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    return props.registry.getThreadPullRequest(envId, threadId);
  });
  const pullRequest = computed(() => prSnapshot()?.pullRequest ?? null);

  const refreshPullRequest = async (force = false) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null || hasNoProject()) return;
    try {
      await props.registry.fetchThreadPullRequest(envId, threadId, force);
    } catch {
      // Non-fatal on background load: workspaces without a remote or offline gh should not block chat.
    }
  };

  const resetPrUiState = () => {
    prGeneration += 1;
    createPrBusy.set(false);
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

  const openCreatePrDialog = () => {
    createPrError.set(null);
    createPrHead.set(prSnapshot()?.branch ?? null);
    confirmPrHead.set(null);
    createPrTitle.set(activeThread()?.title ?? "");
    createPrBody.set("");
    createPrBase.set("");
    createPrDraft.set(false);
    createPrDialogOpen.set(true);
  };

  let lastCreatePrNonce = props.createPrRequestNonce ?? 0;
  effect(() => {
    const nonce = props.createPrRequestNonce ?? 0;
    if (nonce > lastCreatePrNonce) {
      lastCreatePrNonce = nonce;
      untracked(() => openCreatePrDialog());
    }
  });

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
      props.onOpenPullRequest?.();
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
    const projectId = effectiveProjectId();
    const unbound = hasNoProject();
    const scope = JSON.stringify([envId, threadId, projectId]);
    if (scope !== lastThreadScope) {
      lastThreadScope = scope;
      clearTitleClickTimer();
      clearScriptNoticeTimer();
      renameDismissed = false;
      adoptGeneration += 1;
      batch(() => {
        if (untracked(menuOpen)) menuOpen.set(false);
        if (untracked(scriptsMenuOpen)) scriptsMenuOpen.set(false);
        if (untracked(scriptNotice) !== null) scriptNotice.set(null);
        if (untracked(editingTitle)) editingTitle.set(false);
        if (untracked(titleDraft) !== "") titleDraft.set("");
        if (untracked(actionError) !== null) actionError.set(null);
        if (untracked(adoptConfirming)) adoptConfirming.set(false);
        if (untracked(adoptBusy)) adoptBusy.set(false);
        if (untracked(adoptError) !== null) adoptError.set(null);
        resetPrUiState();
        resetMergeForkState();
      });
      if (envId !== null && threadId !== null && !unbound) {
        const timer = setTimeout(() => {
          if (
            props.registry.activeEnvironmentId() === envId &&
            props.registry.activeThreadId() === threadId &&
            effectiveProjectId() === projectId
          ) {
            void refreshPullRequest(false);
          }
        }, 0);
        cleanup(() => clearTimeout(timer));
      }
    }
  });

  const remoteAvailable = computed(() => !!prSnapshot()?.forge);
  effect(() => {
    const env = props.registry.activeEnvironmentId();
    const tid = props.registry.activeThreadId();
    const _pid = effectiveProjectId();
    const streams = store()?.pullRequestStreams;
    if (!streams || !env || !tid || hasNoProject() || lifecycle() === "background" || !remoteAvailable()) return;
    cleanup(streams.watch(tid, snapshot => {
      if (snapshot && effectiveProjectId() === _pid) {
        props.registry.applyPullRequestStatus(env, tid, snapshot);
      }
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
    effectiveProjectId(),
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
    const unbound = needsBoundProject();
    const noProject = hasNoProject();
    const mine = ++scriptsGeneration;
    batch(() => {
      if (untracked(projectScripts).length > 0) projectScripts.set([]);
      if (untracked(scriptWarnings).length > 0) scriptWarnings.set([]);
      if (untracked(scriptsRevision) !== "") scriptsRevision.set("");
      if (untracked(worktreeSetup) !== null) worktreeSetup.set(null);
      if (untracked(retryingSetup)) retryingSetup.set(false);
      if (untracked(scriptsBusy)) scriptsBusy.set(false);
      const nextLoading = envId !== null && threadId !== null && !noProject;
      if (untracked(scriptsLoading) !== nextLoading) scriptsLoading.set(nextLoading);
    });
    if (envId === null || threadId === null) {
      return;
    }
    if (unbound) {
      scriptWarnings.set(["Bind a project to this Topic to use project scripts."]);
      return;
    }
    if (noProject) {
      return;
    }
    const timer = setTimeout(() => {
      if (mine !== scriptsGeneration) return;
      void props.registry.listProjectScripts(envId, threadId).then(snapshot => {
        if (mine !== scriptsGeneration) return;
        batch(() => {
          applyScriptsSnapshot(snapshot);
        });
      }).catch(() => {
        if (mine === scriptsGeneration) {
          batch(() => {
            scriptWarnings.set(["Unable to load project scripts."]);
            scriptsLoading.set(false);
          });
        }
      });
    }, 0);
    cleanup(() => clearTimeout(timer));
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
        !projectScripts().some((entry) => entry.id === script.id)) return;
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

  effect(() => {
    const register = props.onRegisterProjectScriptActions;
    if (register === undefined) return;
    register({
      runScript: (script) => {
        void runProjectScript(script);
      },
      openAddScriptEditor,
    });
    cleanup(() => register(null));
  });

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
      toast.success("Forked thread created");
    } catch (forkError) {
      const message = describeError(forkError);
      actionError.set(message);
      toast.error(message);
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
    const topicInfo = activeTopicInfo();
    actionError.set(null);
    actionBusy.set("archive");
    try {
      if (topicInfo !== null && topicInfo.topic.leadThreadId === thread.id) {
        if (topicInfo.topic.status !== "archived" && !topicInfo.topic.archivedAt) {
          await dispatchChecked(props.registry, topicInfo.environmentId, {
            type: "topicArchive",
            topicId: topicInfo.topic.id,
          });
        } else {
          await dispatchChecked(props.registry, topicInfo.environmentId, {
            type: "topicUpdate",
            topicId: topicInfo.topic.id,
            expectedRevision: topicInfo.topic.revision,
            status: "active",
          });
        }
        return;
      }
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
        showThreadArchivedUndoToast({
          registry: props.registry,
          environmentId,
          threadId: thread.id,
          title: thread.title,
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

  const titleBarInnerPaddingStyle = () => {
    const leading = props.titleBarLeadingOffset ?? 0;
    if (leading <= 0) return undefined;
    return { paddingLeft: leading };
  };

  const HeaderRow = (rowProps: { children?: JSX.Element }) => (
    <If
      when={isDesktopAvailable}
      else={
        <View
          style={headerPaddingStyle()}
          class="h-11 shrink-0 flex-row items-center gap-3 px-4"
        >
          {rowProps.children}
        </View>
      }
    >
      <TitleBar class="h-11 shrink-0 flex-row items-center">
        <View
          style={titleBarInnerPaddingStyle()}
          class="h-full flex-1 min-w-0 flex-row items-center gap-3 px-4"
        >
          {rowProps.children}
        </View>
      </TitleBar>
    </If>
  );

  return (
    <View class="shrink-0 border-b border-border/60 bg-background">
      <HeaderRow>
        <View class="flex-1 min-w-0 flex-row items-center gap-2.5 overflow-hidden">
          <If when={activeProject()}>
            {(project) => (
              <View class="shrink min-w-0 max-w-[160px] flex-row items-center gap-2.5 overflow-hidden">
                <View class="min-w-0 shrink flex-row items-center gap-1.5 overflow-hidden">
                  <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                  <Text
                    testID="header-project-name"
                    class="min-w-0 shrink truncate text-xs text-muted-foreground"
                  >
                    {project().title}
                  </Text>
                </View>
                <Text class="shrink-0 text-xs text-muted-foreground/50">/</Text>
              </View>
            )}
          </If>
          <If when={!activeProject() && activeThread() !== null && !isTopicLead()}>
            <View class="shrink min-w-0 max-w-[160px] flex-row items-center gap-2.5 overflow-hidden">
              <View class="min-w-0 shrink flex-row items-center gap-1.5 overflow-hidden">
                <UiIcon
                  name={props.registry.environments().length > 1 ? "server" : "messageSquare"}
                  class="size-3.5 shrink-0 tint-muted-foreground"
                />
                <Text
                  testID="header-standalone-scope"
                  class="min-w-0 shrink truncate text-xs text-muted-foreground"
                >
                  {standaloneBreadcrumbLabel()}
                </Text>
              </View>
              <Text class="shrink-0 text-xs text-muted-foreground/50">/</Text>
            </View>
          </If>

          <If when={parentId() !== null}>
            <View class="shrink-0 flex-row items-center gap-2.5">
              <UiButton
                variant="ghost"
                size="xs"
                label={`← ${parentThread()?.title ?? "Parent"}`}
                onPress={goToParent}
                accessibilityLabel="Go to parent thread"
                testID="back-to-parent"
                class="px-1.5"
              />
              <Text class="shrink-0 text-xs text-muted-foreground/50">/</Text>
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
              class="h-7 flex-1 min-w-0 rounded-sm bg-transparent px-1 text-xs font-medium text-foreground ring-1 ring-inset ring-ring/50 focus:ring-ring"
            />
          </If>

          <If when={!editingTitle()}>
            <If when={activeThread()}>
              {(thread) => (
                <Menu
                  open={menuOpen()}
                  placement="bottom"
                  align="start"
                  offset={4}
                  onOpenChange={({ open }) => {
                    clearTitleClickTimer();
                    if (open) scheduleTitleMenu();
                    else menuOpen.set(false);
                  }}
                  popupClass="w-60 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                  class="min-w-0 shrink"
                  trigger={
                    <HoverView
                      role="button"
                      accessibilityState={{ expanded: menuOpen() }}
                      accessibilityLabel={`Thread actions for ${thread().title}`}
                      testID="header-title-button"
                      onPress={handleTitlePress}
                      focusable
                      onContextMenu={() => menuOpen.set(true)}
                      onMouseEnter={() => titleHovered.set(true)}
                      onMouseLeave={() => titleHovered.set(false)}
                      class="h-7 min-w-0 shrink flex-row items-center gap-1 overflow-hidden rounded-sm px-1.5 hover:bg-accent/60 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <If when={thread().status === "running"}>
                        <UiIcon
                          name="sparkles"
                          motion="breathe"
                          class="size-3 shrink-0 tint-sky-500"
                        />
                      </If>
                      <Text class="min-w-0 shrink truncate text-xs font-medium text-foreground">
                        {thread().title}
                      </Text>
                      <UiIcon
                        name="chevronDown"
                        class={
                          titleHovered() || menuOpen()
                            ? "size-3 shrink-0 tint-muted-foreground opacity-100 transition-opacity"
                            : "size-3 shrink-0 tint-muted-foreground opacity-45 transition-opacity"
                        }
                      />
                    </HoverView>
                  }
                >
                  <Each of={threadActions()} key={(item) => item.icon}>
                    {(item) => (
                      <MenuItem
                        testID={`thread-action-${item().icon}`}
                        accessibilityLabel={item().label}
                        disabled={item().disabled}
                        onSelect={() => item().onSelect()}
                        class="flex h-7 w-full cursor-default flex-row items-center gap-2 rounded-sm px-2 py-1 text-xs outline-none hover:bg-accent focus:bg-accent disabled:pointer-events-none disabled:opacity-50"
                      >
                        <View class="flex-1 min-w-0 flex-row items-center gap-2">
                          <UiIcon name={item().icon} class="size-3.5 shrink-0 tint-muted-foreground" />
                          <Text class="flex-1 truncate text-xs text-foreground">{item().label}</Text>
                          <If when={item().icon === "command"}>
                            <Text class="ml-auto text-[11px] tracking-widest text-muted-foreground">
                              {resolveCommandShortcutLabel(keybindingsStore.rules(), "commandPalette.toggle") ?? ""}
                            </Text>
                          </If>
                        </View>
                      </MenuItem>
                    )}
                  </Each>
                </Menu>
              )}
            </If>
            <If when={activeThread() === null}>
              <Text class="truncate text-xs font-medium text-foreground">c-gear</Text>
            </If>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={pullRequest()}>
            {(pr) => {
              const ciText = computed(() => prCiSummary(pr()));
              return (
                <UiButton
                  variant="ghost"
                  size="xs"
                  onPress={() => props.onOpenPullRequest?.()}
                  accessibilityLabel={`Inspect pull request #${pr().number}: ${pr().title}`}
                  testID="header-pr-link"
                  class="px-1.5"
                >
                  <View class="flex-row items-center gap-1">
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
                  </View>
                </UiButton>
              );
            }}
          </If>

          <If when={(activeThread()?.issues?.length ?? 0) > 0}>
            <Each of={activeThread()?.issues ?? []} key={(issue) => issueLinkKey(issue)}>
              {(issue) => (
                <UiTooltip
                  text={formatIssueTooltip(issue())}
                  side="bottom"
                  trigger={
                    <UiButton
                      variant="ghost"
                      size="xs"
                      onPress={() => props.onOpenIssue?.(issue())}
                      accessibilityLabel={`Inspect issue ${formatIssueChipLabel(issue())}: ${issue().title}`}
                      testID={`header-issue-chip-${issue().number}`}
                      class="px-1.5"
                    >
                      <View class="flex-row items-center gap-1">
                        <View class={`size-1.5 shrink-0 rounded-full ${issueStateDotClass(issue().state)}`} />
                        <Text class="text-xs font-mono font-medium text-foreground">
                          {formatIssueChipLabel(issue())}
                        </Text>
                      </View>
                    </UiButton>
                  }
                />
              )}
            </Each>
          </If>

          <If when={activeTopicInfo()}>
            <View
              style={cgearChamferStyle(props.registry.themeStyle(), 5)}
              class={
                props.registry.themeStyle() === "cgear"
                  ? "mr-1 shrink-0 flex-row items-center rounded-none bg-muted/60 p-0.5"
                  : "mr-1 shrink-0 flex-row items-center rounded-md bg-muted/60 p-0.5"
              }
            >
              <UiButton
                variant={(props.topicViewMode?.() ?? "chat") === "chat" ? "secondary" : "ghost"}
                selected={(props.topicViewMode?.() ?? "chat") === "chat"}
                size="xs"
                chamferPx={props.registry.themeStyle() === "cgear" ? 4 : undefined}
                label="Chat"
                testID="topic-view-toggle-chat"
                class="h-5 px-2 text-[11px]"
                onPress={() => props.onChangeTopicViewMode?.("chat")}
              />
              <UiButton
                variant={(props.topicViewMode?.() ?? "chat") === "overview" ? "secondary" : "ghost"}
                selected={(props.topicViewMode?.() ?? "chat") === "overview"}
                size="xs"
                chamferPx={props.registry.themeStyle() === "cgear" ? 4 : undefined}
                label="Overview"
                testID="topic-view-toggle-overview"
                class="h-5 px-2 text-[11px]"
                onPress={() => props.onChangeTopicViewMode?.("overview")}
              />
            </View>
          </If>

          <If when={latestUsage()}>
            {(usage) => (
              <Text
                testID="header-token-usage"
                class="mr-1 shrink-0 text-[11px] font-medium tabular-nums text-muted-foreground/80"
                style={{ fontFamily: HUD_MEDIUM_FONT_FAMILY, fontVariant: ["tabular-nums"] }}
              >
                {`${formatTokenCount(usage().totalTokens)} tok`}
              </Text>
            )}
          </If>

          <If when={showScriptMenu()}>
            <UiTooltip
              text="Run project script"
              side="bottom"
              open={scriptsMenuOpen() ? false : null}
              trigger={
                <DropdownMenu
                  open={scriptsMenuOpen()}
                  onOpenChange={({ open }) => {
                    if (open && (scriptsBusy() || scriptsSaving())) return;
                    scriptsMenuOpen.set(open);
                  }}
                  align="end"
                  sideOffset={4}
                  contentClass="w-72 rounded-lg border-border bg-popover p-1 text-popover-foreground shadow-lg"
                  trigger={
                    <HoverDropdownMenuTrigger
                      variant="ghost"
                      size="icon-sm"
                      accessibilityLabel="Run project script"
                      testID="header-project-scripts"
                      class="size-7 rounded-md"
                      classList={{ "opacity-40": scriptsBusy() || scriptsSaving() }}
                    >
                      <UiIcon
                        name="workflow"
                        hover={scriptsBusy() || scriptsSaving() ? false : undefined}
                        class="size-3.5 shrink-0 tint-foreground"
                      />
                    </HoverDropdownMenuTrigger>
                  }
                >
              <If when={scriptsLoading() && projectScripts().length === 0}>
                <Text class="px-2 py-1.5 text-xs text-muted-foreground">Loading project scripts…</Text>
              </If>
              <Each of={projectScripts()} key={script => script.id}>
                {script => (
                  <DropdownMenuItem
                    testID={`project-script-${script().id}`}
                    accessibilityLabel={script().name}
                    onSelect={() => void runProjectScript(script())}
                    class="h-auto gap-2 rounded-sm px-2 py-1.5"
                  >
                    <View class="flex-1 min-w-0 flex-row items-center gap-2">
                      <ScriptIcon icon={script().icon} class="size-3.5 shrink-0 tint-muted-foreground" />
                      <View class="flex-1 min-w-0">
                        <Text class="text-xs truncate text-foreground">{script().name}</Text>
                        <Text class="text-[11px] truncate text-muted-foreground">{script().command}</Text>
                        <If when={script().runOnWorktreeCreate || !!script().runOnSettle}>
                          <Text class="text-[11px] truncate text-muted-foreground">
                            {[script().runOnWorktreeCreate && "Setup", script().runOnSettle && "Settlement"].filter(Boolean).join(" · ")}
                          </Text>
                        </If>
                        <If when={!!script().autoOpenPreview && !!script().previewUrl}>
                          <Text class="text-[11px] truncate text-muted-foreground">{`Preview · ${script().previewUrl}`}</Text>
                        </If>
                      </View>
                      <Text class="shrink-0 text-[10px] text-muted-foreground/75">
                        {script().source}
                      </Text>
                    </View>
                  </DropdownMenuItem>
                )}
              </Each>
              <If when={settingsScripts().length > 0}>
                <DropdownMenuSeparator class="my-1" />
                <Each of={settingsScripts()} key={script => script.id}>
                  {script => (
                    <DropdownMenuItem
                      testID={`project-script-edit-${script().id}`}
                      accessibilityLabel={`Edit ${script().name}`}
                      disabled={scriptsSaving() || hasNoProject()}
                      onSelect={() => openEditScriptEditor(script())}
                      class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <UiIcon name="pencil" class="size-3.5 shrink-0 tint-muted-foreground" />
                        <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
                          {`Edit ${script().name}`}
                        </Text>
                      </View>
                    </DropdownMenuItem>
                  )}
                </Each>
              </If>
              <If when={repositoryScripts().length > 0}>
                <DropdownMenuSeparator class="my-1" />
                <DropdownMenuLabel
                  label="From repository"
                  class="px-2 py-1 text-[11px] font-medium text-muted-foreground"
                />
                <Each of={repositoryScripts()} key={script => script.id}>
                  {script => (
                    <DropdownMenuItem
                      testID={`project-script-import-${script().id}`}
                      accessibilityLabel={`Import ${script().name}`}
                      disabled={scriptsSaving() || hasNoProject()}
                      onSelect={() => void importRepositoryScript(script())}
                      class="h-auto gap-2 rounded-sm px-2 py-1.5"
                    >
                      <View class="flex-1 min-w-0 flex-row items-center gap-2">
                        <ScriptIcon icon={script().icon} class="size-3.5 shrink-0 tint-muted-foreground" />
                        <View class="flex-1 min-w-0">
                          <Text class="text-xs truncate text-foreground">{script().name}</Text>
                          <Text class="text-[11px] truncate text-muted-foreground">{script().command}</Text>
                        </View>
                        <Text class="shrink-0 text-[11px] text-muted-foreground">
                          {settingsScriptNames().has(script().name.trim().toLowerCase())
                            ? "Overwrite"
                            : "Import"}
                        </Text>
                      </View>
                    </DropdownMenuItem>
                  )}
                </Each>
              </If>
              <DropdownMenuSeparator class="my-1" />
              <DropdownMenuItem
                testID="project-script-add"
                accessibilityLabel="Add project script"
                disabled={scriptsSaving() || hasNoProject()}
                onSelect={openAddScriptEditor}
                class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
              >
                <UiIcon name="plus" class="size-3.5 shrink-0 text-muted-foreground" />
                <Text class="text-xs text-foreground">Add project script</Text>
              </DropdownMenuItem>
              <If when={scriptWarnings().length > 0}>
                <View>
                  <DropdownMenuSeparator class="my-1" />
                  <Alert
                    variant="destructive"
                    class="flex flex-row rounded-md border-red-500/30 bg-red-500/10 px-2 py-1.5"
                  >
                    <AlertDescription
                      description={scriptWarnings().join("\n")}
                      class="flex min-w-0 flex-1 text-xs text-red-700 dark:text-red-300"
                    />
                  </Alert>
                  <DropdownMenuItem
                    testID="project-script-retry"
                    label="Reload project scripts"
                    onSelect={() => scriptsRefresh.update(n => n + 1)}
                    class="mt-1 h-7 rounded-sm px-2 py-1 text-xs"
                  />
                </View>
              </If>
                </DropdownMenu>
              }
            />
          </If>
          <If when={activeThread() !== null && props.onOpenHandoff !== undefined}>
            <UiTooltip
              text="Handoff to peer"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="arrowRightLeft"
                  size="sm"
                  accessibilityLabel="Handoff to peer"
                  onPress={() => props.onOpenHandoff?.()}
                  testID="header-open-handoff"
                />
              }
            />
          </If>
          <UiTooltip
            text="Command palette"
            side="bottom"
            trigger={
              <UiIconButton
                icon="command"
                size="sm"
                accessibilityLabel="Open command palette"
                onPress={() => props.onOpenCommandPalette?.()}
                testID="header-command-palette"
              />
            }
          />
          <If when={activeThread() !== null && props.onOpenSubagent !== undefined}>
            <ThreadDetailsPanel
              registry={props.registry}
              presentation={props.threadDetailsPresentation}
              open={props.threadDetailsOpen}
              onToggleInline={props.onToggleThreadDetailsInline}
              onPopoverOpenChange={props.onThreadDetailsPopoverOpenChange}
              onOpenSubagent={(id) => props.onOpenSubagent?.(id)}
              onOpenPullRequest={props.onOpenPullRequest}
              onOpenIssue={props.onOpenIssue}
              onOpenChanges={props.onOpenChanges}
              onRunProjectScript={(script) => void runProjectScript(script)}
              onOpenProjectScripts={openAddScriptEditor}
            />
          </If>
          <UiTooltip
            text="Toggle inspector"
            side="bottom"
            align={props.inspectorOpen === true ? "center" : "end"}
            trigger={
              <UiIconButton
                icon="panelRight"
                size="sm"
                active={props.inspectorOpen === true}
                accessibilityLabel="Toggle inspector panel"
                onPress={() => props.onToggleInspector?.()}
                testID="toggle-inspector"
              />
            }
          />
        </View>
      </HeaderRow>

      <If when={showTopicControlsBar() ? activeTopicInfo() : null}>
        {(info) => (
          <View
            testID="header-topic-controls"
            class="flex-row flex-wrap items-center gap-1.5 border-t border-border/50 bg-muted/20 px-4 py-1"
          >
            <If when={activeTopicCtx()?.isViewingWorker === true}>
              <UiButton
                variant="ghost"
                size="xs"
                label={`← ${info().topic.title}`}
                testID="topic-worker-breadcrumb"
                class="max-w-[200px] min-w-0 shrink truncate px-2 text-[11px] font-medium"
                onPress={() => {
                  props.registry.selectEnvironmentProjectThread(
                    info().environmentId,
                    resolveTopicBoundProjectId(info().topic),
                    info().topic.leadThreadId,
                  );
                  props.onChangeTopicViewMode?.("chat");
                }}
              />
            </If>

            <If when={activeTopicAttentionCount() > 0}>
              <Badge
                variant="outline"
                label={`${activeTopicAttentionCount()} Needs You`}
                class={`shrink-0 ${SOFT_DANGER_BADGE_CLASS}`}
              />
            </If>

            <If when={activeTopicConnectionStale()}>
              <Badge variant="outline" label="Stale" class="shrink-0" />
            </If>
          </View>
        )}
      </If>

      <If when={goal()}>
        {(currentGoal) => (
          <View
            testID="header-goal-bar"
            class="flex-row items-center gap-2 border-t border-border/50 bg-muted/25 px-4 py-1"
          >
            <UiIcon
              name="target"
              motion={currentGoal().status === "active" ? "breathe" : undefined}
              class={
                currentGoal().status === "active"
                  ? "size-3 shrink-0 tint-sky-500"
                  : "size-3 shrink-0 tint-muted-foreground"
              }
            />
            <Text class="flex-1 min-w-0 truncate text-xs text-foreground">
              {currentGoal().objective}
            </Text>
            <Text
              testID="header-goal-status"
              class="shrink-0 font-mono text-[11px] text-muted-foreground"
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
          class="flex-row items-center gap-2 border-t border-amber-500/25 bg-amber-500/10 px-4 py-1"
        >
          <View class="shrink-0 flex-row items-center gap-1">
            <View class="size-1.5 shrink-0 rounded-full bg-amber-500" />
            <Text class="text-[11px] font-medium text-amber-800 dark:text-amber-200">
              Read-only
            </Text>
          </View>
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
        open={createPrDialogOpen()}
        onOpenChange={({ open }) => {
          if (!createPrBusy()) createPrDialogOpen.set(open);
        }}
      >
        <DialogContent
          showCloseButton={!createPrBusy()}
          testID="create-pr-dialog"
          accessibilityLabel="Create pull request"
          class="w-full max-w-lg gap-3 p-5"
        >
          <DialogHeader>
            <DialogTitle text="Create pull request" />
          </DialogHeader>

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

          <DialogFooter class="flex-row items-center justify-between pt-1 sm:justify-between">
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
          </DialogFooter>

          <If when={confirmPrHead()}>
            <Alert
              testID="create-pr-default-warning"
              class="flex flex-row rounded-lg border-amber-500/30 bg-amber-500/10 px-2.5 py-2"
            >
              <AlertDescription
                description={`${confirmPrHead()} is the default branch. Confirm to use it as the source of this pull request.`}
                class="flex min-w-0 flex-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300"
              />
            </Alert>
          </If>
          <UiErrorBanner message={createPrError()} />
        </DialogContent>
      </Dialog>

      <Dialog
        open={mergeForkDialogOpen()}
        onOpenChange={({ open }) => {
          mergeForkDialogOpen.set(open);
          if (!open) mergeForkError.set(null);
        }}
      >
        <DialogContent
          testID="merge-fork-dialog"
          accessibilityLabel="Merge fork back to parent"
          class="w-full max-w-lg gap-3 p-5"
        >
          <DialogHeader>
            <DialogTitle text="Merge fork back to parent" />
            <DialogDescription
              text={`A structured summary of this fork's findings will be appended to ${
                parentThread()?.title ? `"${parentThread()!.title}"` : "the parent thread"
              }.`}
            />
          </DialogHeader>

          <Field class="gap-1 min-w-0">
            <FieldLabel
              label="Merge up to turn"
              class="text-xs font-medium text-muted-foreground"
            />
            <CompactSelect
              size="sm"
              items={mergeForkTurnItems()}
              value={mergeForkSourceRunId()}
              onValueChange={({ value }) => {
                if (value !== null) mergeForkSourceRunId.set(value);
              }}
              accessibilityLabel="Merge up to turn"
              testID="merge-fork-source-turn"
              class="w-full"
            />
          </Field>

          <Field class="gap-1 min-w-0">
            <FieldLabel
              label="Summary (optional)"
              class="text-xs font-medium text-muted-foreground"
            />
            <Textarea
              testID="merge-fork-summary"
              value={mergeForkSummary()}
              onChange={({ value }) => mergeForkSummary.set(value)}
              placeholder="Optional custom summary (leave blank to summarize latest assistant reply)…"
              style={{ minHeight: 96 }}
              class="w-full text-xs"
            />
          </Field>

          <UiErrorBanner message={mergeForkError()} />

          <DialogFooter class="flex-row items-center justify-end gap-2 pt-1">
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
          </DialogFooter>
        </DialogContent>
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
