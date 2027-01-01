import {
  batch,
  cleanup,
  computed,
  effect,
  lifecycle,
  signal,
  untracked,
  Text,
  View,
} from "nsh";
import { Combobox, Input, Menu, MenuItem, MenuSeparator, type ComboboxRef } from "nsh/base";
import {
  Alert,
  AlertDescription,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  Empty,
  EmptyDescription,
  EmptyHeader,
  Separator,
  Spinner,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  GitBranchInfo,
  GitBranchesSnapshot,
  GitRefKind,
  ProjectId,
  ThreadId,
  WorkspaceMode,
} from "../contracts";
import { CommandRejectedError, type ClientRegistry } from "../runtime";
import {
  BRANCH_COMBOBOX_GROUP,
  branchListQueryKey,
  branchRefBadge,
  branchRefKey,
  branchRefUpstreamLabel,
  buildBranchComboboxItems,
  buildBranchListRequestOptions,
  canRequestBranchLoadMore,
  canSwitchThreadWorkspaceMode,
  filterBranchesForView,
  formatBranchLoadError,
  isCurrentLocalBranch,
  mergeBranchSnapshot,
  resolveCurrentBranchName,
  resolveSelectedBaseBranchKeys,
  resolveSelectedBranchKeys,
  shouldKeepBranchComboboxOpenOnSelect,
  shouldRestoreBranchTriggerFocus,
  sortBranchesForDisplay,
} from "./branchToolbarLogic";
import { HoverDropdownMenuTrigger, HoverView, UiIcon, UiIconButton } from "./icons";
import { LayerfsWorkspaceBadge } from "./LayerfsWorkspaceActions";
import { isLayerfsWorkspace } from "./layerfsWorkspaceLogic";
import { describeError, environmentById, resolvePiModelSelection } from "./logic";
import {
  clearPendingWorktree,
  displayBaseRefName,
  formatPendingPullRequestLabel,
  getPendingWorktree,
  qualifiedBranchRef,
  setPendingWorktree,
  updatePendingWorktreeBaseRef,
} from "./pendingWorktree";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";
import {
  formatTargetServerLabel,
  hasChildThreadsFor,
  isSessionOperable,
  isThreadTargetMutable,
  resolveAvailableTargetProjects,
  resolveAvailableTargetServers,
  resolveContextStripVisibility,
} from "./threadTargetStripLogic";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";
import { WorktreeBaseDialog, type WorktreeTarget } from "./WorktreeBaseDialog";

interface BranchWorktreeTarget extends WorktreeTarget {
  readonly sourceThreadId: ThreadId;
}

export interface BranchToolbarProps {
  registry: ClientRegistry;
  onChangeServer?: (nextEnvironmentId: EnvironmentId) => void;
  onChangeProject?: (nextProjectId: ProjectId | null) => void;
  retargeting?: boolean;
}

interface FailedBranchLoad {
  readonly key: string;
  readonly append: boolean;
  readonly cursor: number;
}

const REF_KIND_OPTIONS: ReadonlyArray<{ value: GitRefKind; label: string; testID: string }> = [
  { value: "all", label: "All", testID: "branch-filter-all" },
  { value: "local", label: "Local", testID: "branch-filter-local" },
  { value: "remote", label: "Remote", testID: "branch-filter-remote" },
];

const COMBOBOX_ROOT_CLASS =
  "h-6 min-w-0 flex-row items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition hover:bg-accent/70 hover:text-foreground focus-within:bg-accent/50 focus-within:text-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring";
const COMBOBOX_INPUT_CLASS =
  "h-6 w-full min-w-0 flex-1 shrink bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50";
const COMBOBOX_POPUP_CLASS =
  "w-72 overflow-hidden rounded-lg border border-border/80 bg-popover text-popover-foreground shadow-lg";
const COMBOBOX_LIST_CLASS = "max-h-[220px] p-1";
const COMBOBOX_ITEM_CLASS =
  "group relative flex w-full cursor-default flex-col items-stretch rounded-md px-2 py-1 text-left text-xs font-normal outline-hidden select-none transition hover:bg-accent/60 focus:bg-accent focus:text-foreground selected:bg-accent/60 selected:text-foreground disabled:pointer-events-none disabled:opacity-50";
const COMBOBOX_GROUP_CLASS = "px-1.5 pb-1 pt-0.5 text-xs font-medium text-muted-foreground";
const COMBOBOX_FOOTER_CLASS = "flex-col gap-1.5 border-t border-border/60 p-1.5";
const WORKSPACE_MENU_POPUP_CLASS =
  "z-50 w-56 overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg transition duration-150 ease-[cubic-bezier(0.25,0.1,0.25,1)] origin-bottom";
const WORKSPACE_MENU_STARTING_CLASS = "opacity-0 scale-95 translate-y-1";
const WORKSPACE_MENU_ENDING_CLASS = "opacity-0 scale-95";
const WORKSPACE_MENU_ITEM_CLASS =
  "relative flex h-7 cursor-default flex-row items-center gap-2 rounded-sm px-2 py-1 text-xs outline-hidden select-none transition hover:bg-accent focus:bg-accent focus:text-accent-foreground disabled:pointer-events-none disabled:opacity-50";

export function BranchToolbar(props: BranchToolbarProps) {
  const open = signal(false);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const loadedKey = signal<string | null>(null);
  const hasGitRepo = signal(false);
  const loading = signal(false);
  const loadingMore = signal(false);
  const busy = signal(false);
  const occupied = signal<GitBranchInfo | null>(null);
  const checkingTarget = signal(false);
  let targetGeneration = 0;
  const clearTarget = () => {
    targetGeneration++;
    occupied.set(null);
    checkingTarget.set(false);
  };
  const actionError = signal<string | null>(null);
  const loadError = signal<string | null>(null);
  const failedLoad = signal<FailedBranchLoad | null>(null);
  const searchQuery = signal("");
  const refKind = signal<GitRefKind>("local");
  const newBranchOpen = signal(false);
  const newBranchName = signal("");
  const workspaceMenuOpen = signal(false);
  const serverMenuOpen = signal(false);
  const projectMenuOpen = signal(false);
  const switchingWorkspace = signal(false);
  const worktreeTargets = signal<BranchWorktreeTarget[]>([]);

  let generation = 0;
  let contextEpoch = 0;
  let actionGeneration = 0;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let focusRestoreTimer: ReturnType<typeof setTimeout> | null = null;
  let comboboxRef: ComboboxRef | null = null;
  let keepOpenForPendingSelect = false;

  const clearSearchTimer = () => {
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
  };

  const clearFocusRestoreTimer = () => {
    if (focusRestoreTimer !== null) {
      clearTimeout(focusRestoreTimer);
      focusRestoreTimer = null;
    }
  };

  cleanup(() => {
    targetGeneration++;
    clearSearchTimer();
    clearFocusRestoreTimer();
    worktreeTargets.set([]);
    comboboxRef = null;
  });

  const store = computed(() => props.registry.activeStore());
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const threads = computed(() => store()?.threads() ?? []);
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const savedEnvironment = computed(() =>
    environmentById(props.registry.environments(), environmentId()),
  );
  const activeThread = computed(() => {
    const tid = threadId();
    if (tid === null) return null;
    const currentDetail = detail();
    if (currentDetail !== null && currentDetail.thread.id === tid) {
      return currentDetail.thread;
    }
    return threads().find((thread) => thread.id === tid) ?? null;
  });
  const activeTopic = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.getTopicByLeadThreadId(tid);
  });
  const topicForThread = computed(() => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return null;
    return props.registry.getTopicForThread(env, tid);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: threadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const isTopicWorker = computed(() => {
    const tid = threadId();
    const topic = topicForThread();
    return tid !== null && topic !== null && topic.leadThreadId !== tid;
  });
  const isSideChat = computed(() => activeThread()?.sideChat === true);
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: store()?.projects(),
      fallbackProjectId: null,
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && effectiveProjectId() === null);
  const skipBranches = computed(() => needsBoundProject() || effectiveProjectId() === null);

  const allEntries = computed(() => props.registry.allEnvironmentEntries());
  const availableServers = computed(() => resolveAvailableTargetServers(allEntries()));
  const availableProjects = computed(() => resolveAvailableTargetProjects(store()));
  const activeProjectLabel = computed(() => {
    const pid = effectiveProjectId();
    if (pid === null) return "No project";
    return availableProjects().find((project) => project.id === pid)?.title ?? "No project";
  });
  const hasChildThreads = computed(() => {
    const tid = threadId();
    return tid !== null && hasChildThreadsFor(threads(), tid);
  });
  const currentEnvOperable = computed(() => isSessionOperable(store()?.sessionScopes() ?? []));
  const isTargetMutable = computed(() =>
    isThreadTargetMutable({
      thread: activeThread(),
      detail: detail(),
      activeThreadId: threadId(),
      isTopicLead: isTopicLead(),
      isTopicWorker: isTopicWorker(),
      hasChildThreads: hasChildThreads(),
      isSideChat: isSideChat(),
      readOnly: !currentEnvOperable(),
      busy: props.retargeting === true,
    }),
  );

  const machineLabel = computed(() => {
    const env = savedEnvironment();
    if (env === null) return null;
    return formatTargetServerLabel(
      env,
      allEntries().map((entry) => entry.saved),
    );
  });

  const stripVisibility = computed(() =>
    resolveContextStripVisibility({
      hasActiveThread: activeThread() !== null,
      effectiveProjectId: effectiveProjectId(),
      isTopicLead: isTopicLead(),
      isTopicWorker: isTopicWorker(),
      isSideChat: isSideChat(),
      totalServerCount: allEntries().length,
      availableServerCount: availableServers().length,
      isTargetMutable: isTargetMutable(),
      canRetargetServer: props.onChangeServer !== undefined,
      canRetargetProject: props.onChangeProject !== undefined,
      hasServerLabel: machineLabel() !== null,
    }),
  );

  const isWorktree = computed(() => activeThread()?.workspace?.mode === "worktree");
  const isLayerfs = computed(() => isLayerfsWorkspace(activeThread()?.workspace));
  const pendingWorktree = computed(() => getPendingWorktree(environmentId(), threadId()));
  const canSwitchWorkspaceMode = computed(() =>
    !isTopicLead() &&
    !isLayerfs() &&
    canSwitchThreadWorkspaceMode({
      thread: activeThread(),
      detail: detail(),
      activeThreadId: threadId(),
    }),
  );
  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const pending = pendingWorktree();
    if (
      env !== null &&
      tid !== null &&
      pending !== null &&
      (!canSwitchWorkspaceMode() || isWorktree())
    ) {
      clearPendingWorktree(env, tid);
    }
  });
  const effectiveIsWorktree = computed(() => isWorktree() || pendingWorktree() !== null);
  const workspaceModeLabel = computed(() =>
    isWorktree() ? "Worktree" : pendingWorktree() !== null ? "New worktree" : "Local",
  );
  const isSelectingWorktreeBase = computed(
    () => canSwitchWorkspaceMode() && !isWorktree() && pendingWorktree() !== null,
  );
  const pendingBaseLabel = computed(() => {
    const pending = pendingWorktree();
    if (pending === null) return null;
    if (pending.pullRequest !== undefined) {
      return formatPendingPullRequestLabel(pending.pullRequest);
    }
    if (pending.branch?.kind === "existing") {
      return pending.branch.name;
    }
    return displayBaseRefName(pending.baseRef);
  });
  const worktreeContext = () =>
    JSON.stringify([
      props.registry.activeEnvironmentId(),
      props.registry.activeProjectId(),
      props.registry.activeThreadId(),
    ]);
  effect(() => {
    const target = worktreeTargets()[0];
    if (target && target.context !== worktreeContext()) worktreeTargets.set([]);
  });
  const openWorktreeDialog = () => {
    workspaceMenuOpen.set(false);
    const env = environmentId();
    const thread = activeThread();
    if (
      env === null ||
      thread === null ||
      thread.projectId === null ||
      !canSwitchWorkspaceMode() ||
      switchingWorkspace()
    ) {
      return;
    }
    worktreeTargets.set([
      {
        environmentId: env,
        projectId: thread.projectId,
        sourceThreadId: thread.id,
        context: worktreeContext(),
      },
    ]);
  };

  const replaceEmptyThreadWith = async (
    env: EnvironmentId,
    projectId: string,
    sourceThreadId: ThreadId,
    nextThreadId: ThreadId,
  ) => {
    const unsentDraft = props.registry.getDraft(env, sourceThreadId);
    if (unsentDraft !== "") {
      void props.registry
        .setDraft(env, nextThreadId, unsentDraft)
        .catch(() => undefined);
      void props.registry
        .clearDraft(env, sourceThreadId)
        .catch(() => undefined);
    }
    props.registry.selectEnvironmentProjectThread(env, projectId, nextThreadId);
    // Clean up the replaced unused stub thread so switching Local <-> Worktree
    // never leaves orphaned empty "New thread" rows in the sidebar.
    void props.registry
      .deleteThread(env, sourceThreadId, { onlyIfUnused: true })
      .catch(() => undefined);
  };

  const switchWorkspaceMode = async (nextMode: WorkspaceMode) => {
    workspaceMenuOpen.set(false);
    const env = environmentId();
    const thread = activeThread();
    const envStore = store();
    if (
      env === null ||
      thread === null ||
      thread.projectId === null ||
      envStore === null ||
      !canSwitchWorkspaceMode() ||
      switchingWorkspace()
    ) {
      return;
    }
    if ((nextMode === "worktree") === isWorktree()) return;
    const expectedContext = worktreeContext();
    const nextThreadId = crypto.randomUUID();
    const modelSelection =
      thread.modelSelection ??
      props.registry.getPreferredModelForProject(env, thread.projectId) ??
      resolvePiModelSelection(envStore);
    switchingWorkspace.set(true);
    try {
      const receipt = await props.registry.dispatchCommand(env, {
        type: "threadCreate",
        commandId: crypto.randomUUID(),
        threadId: nextThreadId,
        projectId: thread.projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: thread.runtimeMode ?? "full-access",
        interactionMode: thread.interactionMode ?? "default",
        createdBy: "user",
        creationSource: "client",
        workspaceMode: nextMode,
      });
      if (receipt.status !== "accepted") {
        throw new CommandRejectedError(null, receipt);
      }
      if (worktreeContext() !== expectedContext) return;
      await replaceEmptyThreadWith(env, thread.projectId, thread.id, nextThreadId);
    } catch (error) {
      toast.error(describeError(error));
    } finally {
      switchingWorkspace.set(false);
    }
  };

  const currentBranch = computed(() =>
    resolveCurrentBranchName({
      snapshot: branches(),
      threadBranch: activeThread()?.workspace?.branch,
    }),
  );

  const currentQueryKey = computed(() =>
    branchListQueryKey(refKind(), searchQuery()),
  );

  const branchList = computed<GitBranchInfo[]>(() => {
    const filtered = filterBranchesForView(branches()?.branches ?? [], {
      refKind: refKind(),
      query: searchQuery(),
    });
    return sortBranchesForDisplay(filtered, currentBranch());
  });

  const comboboxData = computed(() =>
    buildBranchComboboxItems(branchList(), BRANCH_COMBOBOX_GROUP),
  );

  const selectedBranchKeys = computed(() => {
    if (isSelectingWorktreeBase()) {
      const pending = pendingWorktree();
      if (pending?.pullRequest !== undefined || pending?.branch?.kind === "existing") {
        return [];
      }
      const targetRef =
        pending?.baseRef ??
        (currentBranch() !== null ? `refs/heads/${currentBranch()}` : null);
      return resolveSelectedBaseBranchKeys(branchList(), targetRef);
    }
    return resolveSelectedBranchKeys(branchList(), currentBranch());
  });

  const hasMoreBranches = computed(
    () =>
      loadedKey() === currentQueryKey() &&
      loadError() === null &&
      branches()?.hasMore === true &&
      branches()?.nextCursor !== undefined,
  );

  const canLoadMoreNow = computed(() =>
    canRequestBranchLoadMore({
      snapshot: branches(),
      loadedKey: loadedKey(),
      currentKey: currentQueryKey(),
      loadError: loadError(),
      loading: loading(),
      loadingMore: loadingMore(),
      busy: busy(),
    }),
  );

  const hasBranchContext = computed(() => hasGitRepo() || loadError() !== null);

  const showBranchSwitcher = computed(
    () => activeThread() !== null && hasBranchContext(),
  );

  const comboboxPlaceholder = computed(() => {
    if (isSelectingWorktreeBase()) {
      if (open()) return "Filter base branches…";
      return pendingBaseLabel() ?? currentBranch() ?? "Select base branch";
    }
    if (open()) return "Filter branches…";
    return currentBranch() ?? (loadError() !== null ? "Retry branches" : "Select branch");
  });

  const isCurrentContext = (env: EnvironmentId, tid: ThreadId, epoch: number) =>
    epoch === contextEpoch && environmentId() === env && threadId() === tid;

  const loadBranches = async (
    env: EnvironmentId,
    tid: ThreadId,
    opts?: {
      showSpinner?: boolean;
      refKind?: GitRefKind;
      query?: string;
      cursor?: number;
      append?: boolean;
    },
  ) => {
    if (skipBranches()) return;
    const epoch = contextEpoch;
    if (!isCurrentContext(env, tid, epoch)) return;
    if (untracked(() => occupied()) !== null) {
      clearTarget();
      actionError.set(null);
    }
    const mine = ++generation;
    const showSpinner = opts?.showSpinner ?? false;
    const append = opts?.append ?? false;
    const kind = opts?.refKind ?? refKind();
    const query = (opts?.query ?? searchQuery()).trim();
    const cursor = opts?.cursor ?? 0;
    const key = branchListQueryKey(kind, query);
    if (append) {
      loadingMore.set(true);
    } else if (showSpinner) {
      loading.set(true);
    }
    try {
      const snap = await props.registry.listVcsBranches(env, tid, undefined, {
        ...buildBranchListRequestOptions({ refKind: kind, query, cursor }),
      });
      if (mine !== generation || !isCurrentContext(env, tid, epoch)) return;
      if (
        append &&
        snap.isRepo &&
        (branches()?.current !== snap.current || branches()?.refsRevision !== snap.refsRevision)
      ) {
        loadingMore.set(false);
        await loadBranches(env, tid, { refKind: kind, query, showSpinner: true });
        return;
      }
      branches.set(append && snap.isRepo ? mergeBranchSnapshot(branches(), snap) : snap);
      loadedKey.set(key);
      hasGitRepo.set(snap.isRepo);
      loadError.set(null);
      failedLoad.set(null);
    } catch (loadFailure) {
      if (mine !== generation || !isCurrentContext(env, tid, epoch)) return;
      loadError.set(formatBranchLoadError(loadFailure));
      failedLoad.set({ key, append, cursor });
    } finally {
      if (mine === generation && isCurrentContext(env, tid, epoch)) {
        if (append) loadingMore.set(false);
        if (showSpinner) loading.set(false);
      }
    }
  };

  let lastBranchRepoKey: string | null = null;
  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const unbound = skipBranches();
    contextEpoch += 1;
    actionGeneration += 1;
    generation += 1;
    keepOpenForPendingSelect = false;
    clearSearchTimer();
    const thread = activeThread();
    const nextRoot = unbound ? undefined : thread?.workspace?.rootPath;
    const effectivePid = unbound ? null : effectiveProjectId();
    const projectRoot =
      !unbound && effectivePid !== null && (nextRoot === undefined || nextRoot === "")
        ? untracked(() => store())?.projects().find((p) => p.id === effectivePid)?.workspaceRoot
        : undefined;
    const resolvedRoot = typeof nextRoot === "string" && nextRoot !== "" ? nextRoot : (projectRoot ?? "");
    const nextRepoKey = !unbound && env !== null && resolvedRoot !== "" ? JSON.stringify([env, resolvedRoot]) : null;
    const sameRepo =
      nextRepoKey !== null &&
      lastBranchRepoKey !== null &&
      nextRepoKey === lastBranchRepoKey &&
      untracked(branches) !== null;
    lastBranchRepoKey = nextRepoKey;
    batch(() => {
      if (untracked(open)) open.set(false);
      if (untracked(workspaceMenuOpen)) workspaceMenuOpen.set(false);
      if (untracked(serverMenuOpen)) serverMenuOpen.set(false);
      if (untracked(projectMenuOpen)) projectMenuOpen.set(false);
      if (untracked(switchingWorkspace)) switchingWorkspace.set(false);
      if (untracked(searchQuery) !== "") searchQuery.set("");
      if (untracked(refKind) !== "local") refKind.set("local");
      if (untracked(loadingMore)) loadingMore.set(false);
      if (untracked(loading)) loading.set(false);
      if (untracked(newBranchOpen)) newBranchOpen.set(false);
      if (untracked(newBranchName) !== "") newBranchName.set("");
      clearTarget();
      if (untracked(actionError) !== null) actionError.set(null);
      if (untracked(loadError) !== null) loadError.set(null);
      if (untracked(failedLoad) !== null) failedLoad.set(null);
      if (!sameRepo) {
        if (untracked(loadedKey) !== null) loadedKey.set(null);
        if (untracked(branches) !== null) branches.set(null);
        if (untracked(hasGitRepo)) hasGitRepo.set(false);
      }
      if (untracked(busy)) busy.set(false);
    });
    if (env === null || tid === null || unbound) {
      return;
    }
    const epoch = contextEpoch;
    const timer = setTimeout(() => {
      if (!isCurrentContext(env, tid, epoch)) return;
      void loadBranches(env, tid, {
        showSpinner: false,
        refKind: "local",
        query: "",
      });
    }, 80);
    cleanup(() => clearTimeout(timer));
  });

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const current = store();
    if (!env || !tid || !current || skipBranches() || !open() || busy() || newBranchOpen()) return;
    const epoch = contextEpoch;
    return current.vcsStatusStreams.observeRefs(tid, (revision) => {
      if (
        !isCurrentContext(env, tid, epoch) ||
        current !== store() ||
        !open() ||
        busy() ||
        newBranchOpen() ||
        branches()?.refsRevision === revision
      ) {
        return;
      }
      clearSearchTimer();
      loadingMore.set(false);
      void loadBranches(env, tid, { showSpinner: loading() });
    });
  });

  // Observe only the checkout while the inspector is closed. A fresh
  // subscription after a mutation or foreground transition covers missed changes.
  const initialized = computed(() => branches() !== null || loadError() !== null);
  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const current = store();
    if (!env || !tid || !current || skipBranches() || !initialized() || busy() || lifecycle() === "background") {
      return;
    }
    const epoch = contextEpoch;
    return untracked(() =>
      current.vcsBranchStreams.watch(tid, (snapshot) => {
        if (!snapshot || !isCurrentContext(env, tid, epoch) || current !== store() || busy()) {
          return;
        }
        if (branches()?.isRepo === snapshot.isRepo && currentBranch() === snapshot.current) {
          return;
        }
        clearSearchTimer();
        loadingMore.set(false);
        void loadBranches(env, tid, { showSpinner: loading() });
      }),
    );
  });

  const handleSearchChange = (value: string) => {
    if (busy() || value === searchQuery()) return;
    if (occupied()) {
      clearTarget();
      actionError.set(null);
    }
    searchQuery.set(value);
    loadError.set(null);
    failedLoad.set(null);
    clearSearchTimer();
    const env = environmentId();
    const tid = threadId();
    const epoch = contextEpoch;
    if (env === null || tid === null) return;
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (!isCurrentContext(env, tid, epoch)) return;
      void loadBranches(env, tid, {
        showSpinner: true,
        refKind: refKind(),
        query: value,
      });
    }, 150);
  };

  const handleSelectRefKind = (next: GitRefKind) => {
    if (refKind() === next || busy()) return;
    refKind.set(next);
    clearTarget();
    actionError.set(null);
    loadError.set(null);
    failedLoad.set(null);
    clearSearchTimer();
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    void loadBranches(env, tid, {
      showSpinner: true,
      refKind: next,
      query: searchQuery(),
    });
  };

  const handleLoadMore = () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (
      !canRequestBranchLoadMore({
        snapshot: branches(),
        loadedKey: loadedKey(),
        currentKey: currentQueryKey(),
        loadError: loadError(),
        loading: loading(),
        loadingMore: loadingMore(),
        busy: busy(),
      })
    ) {
      return;
    }
    const nextCursor = branches()?.nextCursor;
    if (nextCursor === undefined) return;
    void loadBranches(env, tid, {
      refKind: refKind(),
      query: searchQuery(),
      cursor: nextCursor,
      append: true,
    });
  };

  const handleRefresh = () => {
    clearSearchTimer();
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy() || loading() || loadingMore()) {
      return;
    }
    loadError.set(null);
    failedLoad.set(null);
    void loadBranches(env, tid, {
      showSpinner: true,
      refKind: refKind(),
      query: searchQuery(),
      cursor: 0,
    });
  };

  const handleRetryLoad = () => {
    clearSearchTimer();
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy() || loading() || loadingMore()) {
      return;
    }
    const key = currentQueryKey();
    const failed = failedLoad();
    loadError.set(null);
    failedLoad.set(null);
    if (failed !== null && failed.key === key && failed.append) {
      void loadBranches(env, tid, {
        refKind: refKind(),
        query: searchQuery(),
        cursor: failed.cursor,
        append: true,
      });
      return;
    }
    void loadBranches(env, tid, {
      showSpinner: true,
      refKind: refKind(),
      query: searchQuery(),
      cursor: 0,
    });
  };

  const handleOpenChange = (nextOpen: boolean, reason?: string) => {
    if (!nextOpen && reason === "select" && keepOpenForPendingSelect) {
      keepOpenForPendingSelect = false;
      return;
    }
    keepOpenForPendingSelect = false;
    clearSearchTimer();
    if (nextOpen) {
      open.set(true);
      clearTarget();
      actionError.set(null);
      loadError.set(null);
      failedLoad.set(null);
      const env = environmentId();
      const tid = threadId();
      if (env !== null && tid !== null) {
        void loadBranches(env, tid, {
          showSpinner: true,
          refKind: refKind(),
          query: searchQuery(),
        });
      }
      return;
    }
    const wasOpen = open();
    const focusEnv = environmentId();
    const focusTid = threadId();
    open.set(false);
    newBranchOpen.set(false);
    newBranchName.set("");
    searchQuery.set("");
    clearTarget();
    actionError.set(null);
    loadError.set(null);
    failedLoad.set(null);
    if (wasOpen && shouldRestoreBranchTriggerFocus(reason)) {
      const ref = comboboxRef;
      clearFocusRestoreTimer();
      focusRestoreTimer = setTimeout(() => {
        focusRestoreTimer = null;
        if (!open() && environmentId() === focusEnv && threadId() === focusTid) {
          ref?.focus();
        }
      }, 0);
    }
  };

  // C-Gear binds running sessions to a checkout. Offer navigation only when
  // exactly one visible project thread owns that path in this environment.
  const occupiedThread = computed(() => {
    const path = occupied()?.worktreePath;
    const source = activeThread();
    const projectId = effectiveProjectId();
    if (!source || !path || projectId === null || source.workspace?.rootPath === path) return null;
    const owners = threads().filter(
      (t) =>
        t.id !== source.id &&
        t.projectId === projectId &&
        t.archivedAt === null &&
        t.workspace?.rootPath === path,
    );
    return owners.length === 1 ? owners[0]! : null;
  });

  const openOccupiedThread = async () => {
    const branch = occupied();
    const target = occupiedThread();
    const env = environmentId();
    const tid = threadId();
    if (!open() || !branch || !target || !env || !tid || busy() || checkingTarget()) return;
    const epoch = contextEpoch;
    const token = ++targetGeneration;
    checkingTarget.set(true);
    const current = () =>
      token === targetGeneration && open() && isCurrentContext(env, tid, epoch);
    try {
      const snapshot = await props.registry.listVcsBranches(env, target.id, undefined, {
        refKind: "local",
        query: branch.name,
        cursor: 0,
        limit: 1,
      });
      if (!current()) return;
      if (
        occupiedThread()?.id !== target.id ||
        !snapshot.isRepo ||
        snapshot.current !== branch.name
      ) {
        clearTarget();
        actionError.set("Worktree changed. Refresh the branch list before opening it.");
        return;
      }
      handleOpenChange(false, "select");
      props.registry.selectEnvironmentProjectThread(env, target.projectId, target.id);
    } catch (error) {
      if (current()) actionError.set(describeError(error));
    } finally {
      if (current()) checkingTarget.set(false);
    }
  };

  const switchBranch = async (branch: GitBranchInfo) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null || busy()) return;
    const epoch = contextEpoch;
    if (isCurrentLocalBranch(branch, currentBranch())) {
      handleOpenChange(false, "select");
      return;
    }
    if (!branch.isRemote && branch.worktreePath) {
      clearTarget();
      occupied.set(branch);
      actionError.set(
        `Already checked out at ${branch.worktreePath}. Refresh if the worktree has moved.`,
      );
      return;
    }
    const actionToken = ++actionGeneration;
    busy.set(true);
    clearTarget();
    actionError.set(null);
    try {
      await props.registry.checkoutVcsBranch(env, tid, branch.name, false);
      if (!isCurrentContext(env, tid, epoch) || actionToken !== actionGeneration) {
        return;
      }
      handleOpenChange(false, "select");
      await loadBranches(env, tid, {
        showSpinner: false,
        refKind: refKind(),
        query: "",
      });
    } catch (checkoutError) {
      if (!isCurrentContext(env, tid, epoch) || actionToken !== actionGeneration) {
        return;
      }
      actionError.set(describeError(checkoutError));
    } finally {
      if (isCurrentContext(env, tid, epoch) && actionToken === actionGeneration) {
        busy.set(false);
      }
    }
  };

  const handleComboboxChange = (value: string[]) => {
    if (busy() || loading() || loadingMore()) return;
    const pickedKey = value[0];
    if (pickedKey === undefined) return;
    const branch = comboboxData().byKey.get(pickedKey);
    if (!branch) return;
    if (isSelectingWorktreeBase()) {
      const env = environmentId();
      const tid = threadId();
      if (env !== null && tid !== null) {
        updatePendingWorktreeBaseRef(env, tid, qualifiedBranchRef(branch));
      }
      handleOpenChange(false, "select");
      return;
    }
    keepOpenForPendingSelect = shouldKeepBranchComboboxOpenOnSelect(branch, currentBranch());
    void switchBranch(branch);
  };

  const createBranch = async () => {
    const env = environmentId();
    const tid = threadId();
    const name = newBranchName().trim();
    if (env === null || tid === null || busy()) return;
    if (name === "") {
      actionError.set("Enter a branch name.");
      return;
    }
    const epoch = contextEpoch;
    const actionToken = ++actionGeneration;
    busy.set(true);
    clearTarget();
    actionError.set(null);
    try {
      await props.registry.checkoutVcsBranch(env, tid, name, true);
      if (!isCurrentContext(env, tid, epoch) || actionToken !== actionGeneration) {
        return;
      }
      newBranchOpen.set(false);
      newBranchName.set("");
      handleOpenChange(false, "select");
      await loadBranches(env, tid, {
        showSpinner: false,
        refKind: refKind(),
        query: "",
      });
    } catch (createError) {
      if (!isCurrentContext(env, tid, epoch) || actionToken !== actionGeneration) {
        return;
      }
      actionError.set(describeError(createError));
    } finally {
      if (isCurrentContext(env, tid, epoch) && actionToken === actionGeneration) {
        busy.set(false);
      }
    }
  };

  const renderBranchOption = (key: string) => {
    const branch = untracked(() => comboboxData().byKey.get(key));
    if (!branch) return <View class="h-0" />;
    const badge = () => branchRefBadge(branch, currentBranch());
    const upstream = () => branchRefUpstreamLabel(branch);
    const badgeTestID = () =>
      badge().kind === "current"
        ? `branch-current-badge-${branch.name}`
        : `branch-source-badge-${badge().kind}-${branch.name}`;
    return (
      <View
        testID={`branch-toolbar-option-${branch.name}`}
        class="w-full min-w-0 flex-row items-center gap-1.5"
      >
        <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
        <View class="min-w-0 flex-1 flex-col">
          <Text class="min-w-0 truncate text-xs font-medium text-foreground">
            {branch.name}
          </Text>
          <If when={upstream()}>
            {(value) => (
              <Text class="truncate text-[10px] leading-tight text-muted-foreground">
                {`tracks ${value()}`}
              </Text>
            )}
          </If>
        </View>
        <UiBadge
          label={badge().label}
          tone={badge().tone}
          mono={branch.isRemote === true}
          testID={badgeTestID()}
        />
      </View>
    );
  };

  return (
    <If when={stripVisibility().showStrip}>
      <View
        testID="branch-toolbar"
        class="w-full self-center flex-row items-center justify-between gap-2 px-2 pt-1.5"
        style={{ maxWidth: 736 }}
      >
        <View class="min-w-0 flex-row items-center gap-2">
          <If when={stripVisibility().showServerPicker}>
            <DropdownMenu
              open={serverMenuOpen()}
              onOpenChange={({ open: nextOpen }) => {
                if (nextOpen && props.retargeting === true) return;
                serverMenuOpen.set(nextOpen);
              }}
              side="top"
              align="start"
              sideOffset={6}
              contentClass="w-56 overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              trigger={
                <HoverDropdownMenuTrigger
                  variant="ghost"
                  size="sm"
                  accessibilityLabel={`Server: ${machineLabel() ?? ""}, change server`}
                  testID="composer-server-picker"
                  class="h-6 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 text-xs font-normal text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80"
                  classList={{ "pointer-events-none opacity-50": props.retargeting === true }}
                >
                  <If
                    when={props.retargeting === true}
                    else={
                      <UiIcon
                        name="server"
                        class="size-3 shrink-0 tint-muted-foreground"
                      />
                    }
                  >
                    <Spinner class="size-3 shrink-0 text-muted-foreground" />
                  </If>
                  <Text class="truncate text-xs text-muted-foreground" style={{ maxWidth: 160 }}>
                    {machineLabel() ?? ""}
                  </Text>
                  <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
                </HoverDropdownMenuTrigger>
              }
            >
              <DropdownMenuLabel
                label="Server"
                class="px-2 py-1 text-[11px] font-medium text-muted-foreground"
              />
              <Each of={availableServers()} key={(server) => server.environmentId}>
                {(server) => {
                  const selected = () => server().environmentId === environmentId();
                  return (
                    <DropdownMenuItem
                      testID={`composer-server-option-${server().environmentId}`}
                      disabled={props.retargeting === true}
                      class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                      onSelect={() => {
                        serverMenuOpen.set(false);
                        if (server().environmentId === environmentId()) return;
                        props.onChangeServer?.(server().environmentId);
                      }}
                    >
                      <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
                      <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                        {server().label}
                      </Text>
                      <If when={selected()}>
                        <UiIcon name="check" class="size-3.5 shrink-0 tint-primary" />
                      </If>
                    </DropdownMenuItem>
                  );
                }}
              </Each>
            </DropdownMenu>
          </If>

          <If when={stripVisibility().showServerIndicator}>
            <View
              testID="composer-server-indicator"
              class="min-w-0 flex-row items-center gap-1"
            >
              <UiIcon name="server" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="truncate text-xs text-muted-foreground" style={{ maxWidth: 160 }}>
                {machineLabel() ?? ""}
              </Text>
            </View>
          </If>

          <If
            when={
              (stripVisibility().showServerPicker || stripVisibility().showServerIndicator) &&
              (stripVisibility().showProjectPicker ||
                stripVisibility().showProjectIndicator ||
                stripVisibility().showGitControls)
            }
          >
            <Separator orientation="vertical" class="h-3 bg-border/70" />
          </If>

          <If when={stripVisibility().showProjectPicker}>
            <DropdownMenu
              open={projectMenuOpen()}
              onOpenChange={({ open: nextOpen }) => {
                if (nextOpen && props.retargeting === true) return;
                projectMenuOpen.set(nextOpen);
              }}
              side="top"
              align="start"
              sideOffset={6}
              contentClass="w-60 overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              trigger={
                <HoverDropdownMenuTrigger
                  variant="ghost"
                  size="sm"
                  accessibilityLabel={`Project: ${activeProjectLabel()}, change project`}
                  testID="composer-project-picker"
                  class="h-6 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 text-xs font-normal text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80"
                  classList={{ "pointer-events-none opacity-50": props.retargeting === true }}
                >
                  <If
                    when={props.retargeting === true}
                    else={
                      <UiIcon
                        name="folder"
                        class="size-3 shrink-0 tint-muted-foreground"
                      />
                    }
                  >
                    <Spinner class="size-3 shrink-0 text-muted-foreground" />
                  </If>
                  <Text class="truncate text-xs text-muted-foreground" style={{ maxWidth: 180 }}>
                    {activeProjectLabel()}
                  </Text>
                  <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
                </HoverDropdownMenuTrigger>
              }
            >
              <DropdownMenuLabel
                label="Project"
                class="px-2 py-1 text-[11px] font-medium text-muted-foreground"
              />
              <DropdownMenuItem
                testID="composer-project-option-none"
                disabled={props.retargeting === true}
                class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                onSelect={() => {
                  projectMenuOpen.set(false);
                  if (effectiveProjectId() === null) return;
                  props.onChangeProject?.(null);
                }}
              >
                <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="min-w-0 flex-1 truncate text-xs text-foreground">No project</Text>
                <If when={effectiveProjectId() === null}>
                  <UiIcon name="check" class="size-3.5 shrink-0 tint-primary" />
                </If>
              </DropdownMenuItem>
              <If when={availableProjects().length > 0}>
                <DropdownMenuSeparator class="my-1" />
              </If>
              <Each of={availableProjects()} key={(project) => project.id}>
                {(project) => {
                  const selected = () => project().id === effectiveProjectId();
                  return (
                    <DropdownMenuItem
                      testID={`composer-project-option-${project().id}`}
                      disabled={props.retargeting === true}
                      class="h-7 gap-2 rounded-sm px-2 py-1 text-xs"
                      onSelect={() => {
                        projectMenuOpen.set(false);
                        if (project().id === effectiveProjectId()) return;
                        props.onChangeProject?.(project().id);
                      }}
                    >
                      <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                      <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                        {project().title}
                      </Text>
                      <If when={selected()}>
                        <UiIcon name="check" class="size-3.5 shrink-0 tint-primary" />
                      </If>
                    </DropdownMenuItem>
                  );
                }}
              </Each>
            </DropdownMenu>
          </If>

          <If when={stripVisibility().showProjectIndicator}>
            <View
              testID="composer-project-indicator"
              class="min-w-0 flex-row items-center gap-1"
            >
              <UiIcon name="folder" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="truncate text-xs text-muted-foreground">No project</Text>
            </View>
          </If>

          <If
            when={
              stripVisibility().showProjectPicker && stripVisibility().showGitControls
            }
          >
            <Separator orientation="vertical" class="h-3 bg-border/70" />
          </If>

          <If when={stripVisibility().showGitControls}>
            <If
              when={canSwitchWorkspaceMode()}
              else={
                <View
                  testID="composer-workspace-mode-locked"
                  class="shrink-0 flex-row items-center gap-1"
                >
                  <If
                    when={isLayerfs()}
                    else={
                      <>
                        <UiIcon
                          name={effectiveIsWorktree() ? "gitBranch" : "folder"}
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                        <Text class="text-xs text-muted-foreground">{workspaceModeLabel()}</Text>
                      </>
                    }
                  >
                    <LayerfsWorkspaceBadge
                      workspace={activeThread()?.workspace}
                      testID="composer-layerfs-badge"
                    />
                  </If>
                </View>
              }
            >
              <Menu
                open={workspaceMenuOpen()}
                onOpenChange={({ open: nextOpen }) => workspaceMenuOpen.set(nextOpen)}
                presentation="popover"
                placement="top"
                align="start"
                offset={6}
                popupClass={WORKSPACE_MENU_POPUP_CLASS}
                popupStartingClass={WORKSPACE_MENU_STARTING_CLASS}
                popupEndingClass={WORKSPACE_MENU_ENDING_CLASS}
                trigger={
                  <HoverView
                    role="button"
                    focusable
                    accessibilityLabel={`Workspace: ${workspaceModeLabel()}, change workspace mode`}
                    testID="composer-workspace-mode"
                    class="h-6 shrink-0 cursor-pointer flex-row items-center gap-1 rounded-md px-1.5 text-xs font-normal text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80"
                  >
                    <If
                      when={switchingWorkspace()}
                      else={
                        <UiIcon
                          name={effectiveIsWorktree() ? "gitBranch" : "folder"}
                          class="size-3 shrink-0 tint-muted-foreground"
                        />
                      }
                    >
                      <Spinner class="size-3 shrink-0 text-muted-foreground" />
                    </If>
                    <Text class="text-xs text-muted-foreground">{workspaceModeLabel()}</Text>
                    <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
                  </HoverView>
                }
              >
                <View class="p-1">
                  <Text class="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    Workspace
                  </Text>
                  <MenuItem
                    testID="workspace-mode-local"
                    disabled={switchingWorkspace()}
                    class={WORKSPACE_MENU_ITEM_CLASS}
                    onSelect={() => {
                      workspaceMenuOpen.set(false);
                      const env = environmentId();
                      const tid = threadId();
                      if (
                        env !== null &&
                        tid !== null &&
                        !isWorktree() &&
                        pendingWorktree() !== null
                      ) {
                        clearPendingWorktree(env, tid);
                        return;
                      }
                      void switchWorkspaceMode("shared");
                    }}
                  >
                    <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">Local</Text>
                    <If when={!effectiveIsWorktree()}>
                      <UiIcon name="check" class="size-3.5 shrink-0 tint-primary" />
                    </If>
                  </MenuItem>
                  <MenuItem
                    testID="workspace-mode-worktree"
                    disabled={switchingWorkspace()}
                    class={WORKSPACE_MENU_ITEM_CLASS}
                    onSelect={() => {
                      workspaceMenuOpen.set(false);
                      const env = environmentId();
                      const tid = threadId();
                      if (
                        env === null ||
                        tid === null ||
                        !canSwitchWorkspaceMode() ||
                        switchingWorkspace()
                      ) {
                        return;
                      }
                      if (isWorktree() || pendingWorktree() !== null) return;
                      const cur = currentBranch();
                      setPendingWorktree(env, tid, {
                        baseRef: cur !== null ? `refs/heads/${cur}` : null,
                      });
                    }}
                  >
                    <UiIcon name="gitBranch" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                      New worktree
                    </Text>
                    <If when={effectiveIsWorktree()}>
                      <UiIcon name="check" class="size-3.5 shrink-0 tint-primary" />
                    </If>
                  </MenuItem>
                  <MenuSeparator class="my-1 h-px bg-border/60" />
                  <MenuItem
                    testID="workspace-mode-worktree-custom"
                    disabled={switchingWorkspace()}
                    class={WORKSPACE_MENU_ITEM_CLASS}
                    onSelect={openWorktreeDialog}
                  >
                    <UiIcon name="gitFork" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                      From branch or PR…
                    </Text>
                  </MenuItem>
                </View>
              </Menu>
            </If>
          </If>
        </View>

        <If when={stripVisibility().showGitControls && showBranchSwitcher()}>
          <Combobox
            ref={(el) => {
              comboboxRef = el;
            }}
            items={comboboxData().items}
            value={selectedBranchKeys()}
            open={open()}
            query={searchQuery()}
            filterable={false}
            loading={loading()}
            disabled={busy()}
            placeholder={comboboxPlaceholder()}
            presentation="popover"
            placement="top"
            align="end"
            offset={6}
            testID="branch-toolbar-trigger"
            inputTestID="branch-search"
            accessibilityLabel={
              isSelectingWorktreeBase()
                ? pendingBaseLabel() !== null
                  ? `Worktree base ${pendingBaseLabel()}, change base branch`
                  : currentBranch() !== null
                    ? `Worktree base ${currentBranch()}, change base branch`
                    : "Select base branch"
                : currentBranch() !== null
                  ? `Current branch ${currentBranch()}, switch branch`
                  : "Select branch"
            }
            onChange={({ value }) => handleComboboxChange(value)}
            onQueryChange={({ query }) => handleSearchChange(query)}
            onOpenChange={({ open: nextOpen, reason }) => handleOpenChange(nextOpen, reason)}
            class={COMBOBOX_ROOT_CLASS}
            style={{ maxWidth: 240, minWidth: 112 }}
            inputClass={COMBOBOX_INPUT_CLASS}
            popupClass={COMBOBOX_POPUP_CLASS}
            listClass={COMBOBOX_LIST_CLASS}
            itemClass={COMBOBOX_ITEM_CLASS}
            groupClass={COMBOBOX_GROUP_CLASS}
            footerClass={COMBOBOX_FOOTER_CLASS}
            prefix={
              <UiIcon
                name={open() ? "search" : "gitBranch"}
                class="size-3 shrink-0 tint-muted-foreground"
              />
            }
            suffix={
              <If when={open() && searchQuery().trim() !== ""}>
                <HoverView
                  role="button"
                  focusable
                  accessibilityLabel="Clear branch filter"
                  onPress={() => handleSearchChange("")}
                  class="size-4 shrink-0 items-center justify-center rounded-sm transition hover:bg-accent/80 active:opacity-80"
                >
                  <UiIcon name="x" class="size-3 shrink-0 tint-muted-foreground" />
                </HoverView>
              </If>
            }
            triggerButton={
              <View class="size-4 shrink-0 items-center justify-center rounded-sm">
                <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
              </View>
            }
            renderGroup={({ title }) => (
              <View class="flex-row items-center gap-1.5">
                <Text class="text-xs font-medium text-muted-foreground">
                  {loading() ? `${title} · Loading…` : title}
                </Text>
                <If when={loading()}>
                  <Spinner class="size-3 text-muted-foreground" />
                </If>
              </View>
            )}
            renderItem={(entry) => renderBranchOption(entry.value)}
            empty={
              <If when={loadError() === null}>
                <Empty class="gap-1 border-0 py-3">
                  <EmptyHeader class="gap-0.5">
                    <EmptyDescription
                      description={
                        loading() || branches() === null
                          ? "Loading branches…"
                          : "No matching branches."
                      }
                      class="text-xs"
                    />
                  </EmptyHeader>
                </Empty>
              </If>
            }
            footer={
              <View class="flex-col gap-1.5">
                <If when={loadError() !== null}>
                  <Alert
                    variant="destructive"
                    testID="branch-list-error"
                    class="flex flex-row items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2 py-1.5"
                  >
                    <AlertDescription
                      description={loadError() ?? ""}
                      class="flex flex-1 min-w-0 text-xs leading-relaxed text-red-700 dark:text-red-300"
                    />
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Retry"
                      disabled={busy() || loading() || loadingMore()}
                      onPress={handleRetryLoad}
                      testID="branch-list-retry"
                    />
                  </Alert>
                </If>

                <If when={hasMoreBranches()}>
                  <View class="flex-row items-center justify-between gap-2 px-1 py-0.5">
                    <Text class="text-xs text-muted-foreground">
                      {`Showing ${branchList().length} of ${Math.max(
                        branchList().length,
                        branches()?.totalCount ?? branchList().length,
                      )}`}
                    </Text>
                    <UiButton
                      size="xs"
                      variant="ghost"
                      label={loadingMore() ? "Loading…" : "Load more"}
                      disabled={!canLoadMoreNow()}
                      onPress={handleLoadMore}
                      testID="branch-load-more"
                    />
                  </View>
                </If>

                <If when={actionError() !== null}>
                  <View testID="branch-action-error">
                    <UiErrorBanner message={actionError()} />
                    <If when={occupiedThread() !== null}>
                      <UiButton
                        size="xs"
                        variant="ghost"
                        label={
                          checkingTarget()
                            ? "Checking worktree…"
                            : `Open thread · ${occupiedThread()?.title ?? ""}`
                        }
                        disabled={checkingTarget() || busy() || loading() || loadingMore()}
                        onPress={() => void openOccupiedThread()}
                        testID="branch-open-owner"
                      />
                    </If>
                  </View>
                </If>

                <View class="flex-row items-center justify-between gap-2 px-0.5">
                  <View class="flex-row items-center rounded border border-border/70 p-0.5">
                    <Each of={REF_KIND_OPTIONS} key={(item) => item.value}>
                      {(item) => {
                        const active = () => refKind() === item().value;
                        return (
                          <UiButton
                            variant={active() ? "secondary" : "ghost"}
                            selected={active()}
                            size="xs"
                            label={item().label}
                            disabled={busy()}
                            accessibilityLabel={`Show ${item().label.toLowerCase()} branches`}
                            onPress={() => handleSelectRefKind(item().value)}
                            testID={item().testID}
                            class="h-5 rounded-sm px-1.5 text-[11px] font-medium"
                          />
                        );
                      }}
                    </Each>
                  </View>
                  <UiIconButton
                    icon="refresh"
                    size="xs"
                    disabled={busy() || loading() || loadingMore()}
                    accessibilityLabel="Refresh local branches"
                    onPress={handleRefresh}
                    testID="branch-refresh"
                  />
                </View>

                <Separator class="bg-border/60" />

                <If
                  when={!isSelectingWorktreeBase()}
                  else={
                    <Text
                      testID="branch-toolbar-worktree-base-hint"
                      class="px-1 py-0.5 text-[11px] leading-snug text-muted-foreground"
                    >
                      Worktree will branch from here when you send your first message.
                    </Text>
                  }
                >
                  <If when={!newBranchOpen()}>
                    <UiButton
                      variant="ghost"
                      size="sm"
                      label="New branch"
                      disabled={busy()}
                      onPress={() => {
                        clearTarget();
                        actionError.set(null);
                        newBranchOpen.set(true);
                      }}
                      leading={
                        <UiIcon name="plus" class="size-3 shrink-0 tint-muted-foreground" />
                      }
                      testID="branch-toolbar-new-toggle"
                      class="w-full justify-start px-2"
                    />
                  </If>

                  <If when={newBranchOpen()}>
                    <View class="flex-row items-center gap-1 px-0.5 py-0.5">
                      <Input
                        value={newBranchName()}
                        disabled={busy()}
                        onChange={({ value }) => newBranchName.set(value)}
                        onSubmit={() => void createBranch()}
                        placeholder="feature/my-branch"
                        autoFocus
                        autoCapitalize="none"
                        autoCorrect={false}
                        submitBehavior="submit"
                        testID="branch-toolbar-new-input"
                        class="h-7 flex-1 min-w-0 rounded-md border border-input bg-background px-2 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                      />
                      <UiButton
                        size="xs"
                        variant="primary"
                        label={busy() ? "…" : "Create"}
                        disabled={busy()}
                        onPress={() => void createBranch()}
                        testID="branch-toolbar-new-submit"
                      />
                      <UiIconButton
                        icon="x"
                        size="xs"
                        accessibilityLabel="Cancel new branch"
                        onPress={() => {
                          newBranchOpen.set(false);
                          newBranchName.set("");
                          clearTarget();
                          actionError.set(null);
                        }}
                      />
                    </View>
                  </If>
                </If>
              </View>
            }
          />
        </If>
      </View>
      <Each
        of={worktreeTargets()}
        key={(target) =>
          JSON.stringify([target.environmentId, target.projectId, target.sourceThreadId])
        }
      >
        {(target) => (
          <WorktreeBaseDialog
            registry={props.registry}
            target={target()}
            submitLabel={!isWorktree() ? "Apply" : undefined}
            description={
              !isWorktree()
                ? "Choose the branch or pull request for this new worktree. It will be created when you send your first message."
                : undefined
            }
            onClose={() => worktreeTargets.set([])}
            onCreate={async (command) => {
              const owner = target();
              const current = () =>
                worktreeTargets()[0] === owner && owner.context === worktreeContext();
              if (!current()) return;
              if (!isWorktree()) {
                setPendingWorktree(owner.environmentId, owner.sourceThreadId, {
                  baseRef: command.worktreeBaseRef ?? null,
                  ...(command.worktreeBranch !== undefined
                    ? { branch: command.worktreeBranch }
                    : {}),
                  ...(command.worktreePullRequest !== undefined
                    ? { pullRequest: command.worktreePullRequest }
                    : {}),
                  ...(command.worktreeRepositories !== undefined &&
                  command.worktreeRepositories.length > 0
                    ? { repositories: command.worktreeRepositories }
                    : {}),
                });
                worktreeTargets.set([]);
                return;
              }
              const receipt = await props.registry.dispatchCommand(owner.environmentId, command);
              if (!current()) return;
              if (receipt.status !== "accepted") {
                throw new CommandRejectedError(null, receipt);
              }
              worktreeTargets.set([]);
              await replaceEmptyThreadWith(
                owner.environmentId,
                owner.projectId,
                owner.sourceThreadId,
                command.threadId,
              );
            }}
          />
        )}
      </Each>
    </If>
  );
}
