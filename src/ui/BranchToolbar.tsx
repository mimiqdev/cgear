import {
  cleanup,
  computed,
  effect,
  keymap,
  lifecycle,
  Scroll,
  signal,
  untracked,
  Text,
  View,
  type InputRef,
  type ViewRef,
} from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  Popover,
  PopoverContent,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  GitBranchInfo,
  GitBranchesSnapshot,
  GitRefKind,
  ThreadId,
} from "../contracts";
import { CommandRejectedError, type ClientRegistry } from "../runtime";
import {
  branchListQueryKey,
  branchRefAccessibilityLabel,
  branchRefBadge,
  branchRefKey,
  branchRefUpstreamLabel,
  buildBranchListRequestOptions,
  canRequestBranchLoadMore,
  canSwitchThreadToWorktree,
  filterBranchesForView,
  formatBranchLoadError,
  isCurrentLocalBranch,
  mergeBranchSnapshot,
  moveBranchHighlightIndex,
  resolveBranchHighlightIndex,
  resolveCurrentBranchName,
  shouldRestoreBranchTriggerFocus,
  sortBranchesForDisplay,
} from "./branchToolbarLogic";
import { UiIcon, UiIconButton } from "./icons";
import { describeError, environmentById } from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";
import { WorktreeBaseDialog, type WorktreeTarget } from "./WorktreeBaseDialog";

interface BranchWorktreeTarget extends WorktreeTarget {
  readonly sourceThreadId: ThreadId;
}

export interface BranchToolbarProps {
  registry: ClientRegistry;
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
  const highlightedIndex = signal<number | null>(null);
  const imeComposing = signal(false);
  const newBranchOpen = signal(false);
  const newBranchName = signal("");
  const worktreeTargets = signal<BranchWorktreeTarget[]>([]);

  let generation = 0;
  let contextEpoch = 0;
  let actionGeneration = 0;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let focusRestoreTimer: ReturnType<typeof setTimeout> | null = null;
  let triggerRef: ViewRef | null = null;
  let searchInputRef: InputRef | null = null;
  const branchRowRefs = new Map<string, ViewRef>();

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
    branchRowRefs.clear();
    worktreeTargets.set([]);
    triggerRef = null;
    searchInputRef = null;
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

  const machineLabel = computed(() => {
    const env = savedEnvironment();
    if (env === null) return null;
    const display = env.displayName.trim();
    if (display !== "") return display;
    return `${env.host}:${env.port}`;
  });

  const isWorktree = computed(() => activeThread()?.workspace?.mode === "worktree");
  const workspaceModeLabel = computed(() => (isWorktree() ? "Worktree" : "Local"));
  const canSwitchToWorktree = computed(() =>
    canSwitchThreadToWorktree({
      thread: activeThread(),
      detail: detail(),
      activeThreadId: threadId(),
    }),
  );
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
    const env = environmentId();
    const thread = activeThread();
    if (env === null || thread === null || !canSwitchToWorktree()) return;
    worktreeTargets.set([
      {
        environmentId: env,
        projectId: thread.projectId,
        sourceThreadId: thread.id,
        context: worktreeContext(),
      },
    ]);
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

  const activeHighlightIndex = computed(() =>
    resolveBranchHighlightIndex({
      requested: highlightedIndex(),
      branches: branchList(),
      currentBranch: currentBranch(),
    }),
  );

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
      if (append && snap.isRepo &&
          (branches()?.current !== snap.current || branches()?.refsRevision !== snap.refsRevision)) {
        // A changed ref set or checkout invalidates positional cursors.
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

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    contextEpoch += 1;
    actionGeneration += 1;
    generation += 1;
    clearSearchTimer();
    open.set(false);
    searchQuery.set("");
    refKind.set("local");
    highlightedIndex.set(null);
    imeComposing.set(false);
    loadingMore.set(false);
    loading.set(false);
    newBranchOpen.set(false);
    newBranchName.set("");
    clearTarget();
    actionError.set(null);
    loadError.set(null);
    failedLoad.set(null);
    loadedKey.set(null);
    branches.set(null);
    hasGitRepo.set(false);
    busy.set(false);
    branchRowRefs.clear();
    if (env === null || tid === null) {
      return;
    }
    void loadBranches(env, tid, {
      showSpinner: false,
      refKind: "local",
      query: "",
    });
  });

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const current = store();
    if (!env || !tid || !current || !open() || busy() || newBranchOpen()) return;
    const epoch = contextEpoch;
    return current.vcsStatusStreams.observeRefs(tid, revision => {
      if (!isCurrentContext(env, tid, epoch) || current !== store() || !open() ||
          busy() || newBranchOpen() || imeComposing() || branches()?.refsRevision === revision) return;
      clearSearchTimer();
      loadingMore.set(false);
      highlightedIndex.set(null);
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
    if (!env || !tid || !current || !initialized() || busy() || lifecycle() === "background") return;
    const epoch = contextEpoch;
    return untracked(() => current.vcsBranchStreams.watch(tid, snapshot => {
      if (!snapshot || !isCurrentContext(env, tid, epoch) || current !== store() || busy()) return;
      if (branches()?.isRepo === snapshot.isRepo && currentBranch() === snapshot.current) return;
      clearSearchTimer();
      loadingMore.set(false);
      void loadBranches(env, tid, { showSpinner: loading() });
    }));
  });

  effect(() => {
    if (!open()) return;
    const timer = setTimeout(() => {
      if (open()) searchInputRef?.focus();
    }, 0);
    cleanup(() => clearTimeout(timer));
  });

  effect(() => {
    if (!open()) return;
    const unbinders = [
      keymap.bind(
        "escape",
        () => handleOpenChange(false, "escape"),
        { when: "always", overFocused: true, repeat: false },
      ),
    ];
    if (!newBranchOpen()) {
      unbinders.push(
        keymap.bind(
          "down",
          () => {
            if (imeComposing()) return;
            moveHighlight(1);
          },
          { when: "always", overFocused: true },
        ),
        keymap.bind(
          "up",
          () => {
            if (imeComposing()) return;
            moveHighlight(-1);
          },
          { when: "always", overFocused: true },
        ),
      );
    }
    cleanup(() => {
      for (const unbind of unbinders) unbind();
    });
  });

  const handleSearchChange = (value: string) => {
    if (busy()) return;
    if (occupied()) {
      clearTarget();
      actionError.set(null);
    }
    searchQuery.set(value);
    highlightedIndex.set(null);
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

  const moveHighlight = (delta: number) => {
    const list = branchList();
    if (list.length === 0) return;
    const next = moveBranchHighlightIndex(
      activeHighlightIndex(),
      delta,
      list.length,
    );
    if (next < 0) return;
    highlightedIndex.set(next);
    const branch = list[next];
    if (branch === undefined) return;
    const key = branchRefKey(branch);
    queueMicrotask(() => {
      if (!open()) return;
      branchRowRefs.get(key)?.reveal({ vertical: "nearest", animated: false });
    });
  };

  const selectHighlightedBranch = () => {
    if (imeComposing() || busy() || loading() || loadingMore()) return;
    const list = branchList();
    const index = activeHighlightIndex();
    const branch = index >= 0 ? list[index] : undefined;
    if (branch !== undefined) void switchBranch(branch);
  };

  const handleSelectRefKind = (next: GitRefKind) => {
    if (refKind() === next || busy()) return;
    refKind.set(next);
    highlightedIndex.set(null);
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
    clearSearchTimer();
    if (nextOpen) {
      open.set(true);
      clearTarget();
      actionError.set(null);
      loadError.set(null);
      failedLoad.set(null);
      highlightedIndex.set(null);
      imeComposing.set(false);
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
    highlightedIndex.set(null);
    imeComposing.set(false);
    clearTarget();
    actionError.set(null);
    loadError.set(null);
    failedLoad.set(null);
    if (wasOpen && shouldRestoreBranchTriggerFocus(reason)) {
      const trigger = triggerRef;
      clearFocusRestoreTimer();
      focusRestoreTimer = setTimeout(() => {
        focusRestoreTimer = null;
        if (
          !open() &&
          environmentId() === focusEnv &&
          threadId() === focusTid
        ) {
          trigger?.focus();
        }
      }, 0);
    }
  };

  // C-Gear binds running sessions to a checkout. Offer navigation only when
  // exactly one visible project thread owns that path in this environment.
  const occupiedThread = computed(() => {
    const path = occupied()?.worktreePath;
    const source = activeThread();
    if (!source || !path || source.workspace?.rootPath === path) return null;
    const owners = threads().filter(t =>
      t.id !== source.id && t.projectId === source.projectId && t.archivedAt === null &&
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
    const current = () => token === targetGeneration && open() && isCurrentContext(env, tid, epoch);
    try {
      const snapshot = await props.registry.listVcsBranches(env, target.id, undefined, {
        refKind: "local", query: branch.name, cursor: 0, limit: 1,
      });
      if (!current()) return;
      if (occupiedThread()?.id !== target.id || !snapshot.isRepo || snapshot.current !== branch.name) {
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
      actionError.set(`Already checked out at ${branch.worktreePath}. Refresh if the worktree has moved.`);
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

  return (
    <If when={machineLabel() !== null || activeThread() !== null}>
      <View
        testID="branch-toolbar"
        class="w-full self-center flex-row items-center justify-between gap-2 px-2 pt-1.5"
        style={{ maxWidth: 736 }}
      >
        <View class="min-w-0 flex-row items-center gap-2">
          <If when={machineLabel()}>
            {(label) => (
              <View class="min-w-0 flex-row items-center gap-1">
                <UiIcon name="server" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="truncate text-xs text-muted-foreground" style={{ maxWidth: 160 }}>
                  {label()}
                </Text>
              </View>
            )}
          </If>

          <If when={machineLabel() !== null && activeThread() !== null}>
            <Separator orientation="vertical" class="h-3 bg-border/70" />
          </If>

          <If when={activeThread() !== null}>
            <If
              when={canSwitchToWorktree()}
              else={
                <View class="shrink-0 flex-row items-center gap-1">
                  <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="text-xs text-muted-foreground">{workspaceModeLabel()}</Text>
                </View>
              }
            >
              <Tooltip
                side="top"
                delayDuration={400}
                trigger={
                  <Button
                    variant="ghost"
                    size="xs"
                    accessibilityLabel="Local workspace, switch to Worktree"
                    onPress={openWorktreeDialog}
                    testID="composer-workspace-mode"
                    class="h-6 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 text-xs font-normal text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80"
                  >
                    <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
                    <Text class="text-xs text-muted-foreground">Local</Text>
                    <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
                  </Button>
                }
              >
                <TooltipContent text="Switch to Worktree" />
              </Tooltip>
            </If>
          </If>
        </View>

        <If when={showBranchSwitcher()}>
          <Popover
            open={open()}
            onOpenChange={({ open: nextOpen }) =>
              handleOpenChange(nextOpen, nextOpen ? undefined : "pressOutside")
            }
            side="top"
            align="end"
            sideOffset={6}
            trigger={
              <View
                ref={(el) => {
                  triggerRef = el;
                }}
                role="button"
                focusable
                accessibilityState={{ expanded: open() }}
                accessibilityLabel={
                  currentBranch() !== null
                    ? `Current branch ${currentBranch()}, switch branch`
                    : "Select branch"
                }
                testID="branch-toolbar-trigger"
                class="h-6 min-w-0 flex-row items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition hover:bg-accent/70 hover:text-foreground active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                style={{ maxWidth: 240 }}
              >
                <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
                <Text class="min-w-0 truncate text-xs text-muted-foreground">
                  {currentBranch() ??
                    (loadError() !== null ? "Retry branches" : "Select branch")}
                </Text>
                <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
              </View>
            }
          >
            <PopoverContent class="w-72 overflow-hidden rounded-lg border-border/80 bg-popover p-1.5 text-popover-foreground shadow-lg">
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2 px-1.5 pt-0.5">
                <View class="flex-row items-center gap-1.5">
                  <Text class="text-xs font-medium text-muted-foreground">
                    {loading() ? "Branches · Loading…" : "Branches"}
                  </Text>
                  <If when={loading()}>
                    <Spinner class="size-3 text-muted-foreground" />
                  </If>
                </View>
                <View class="flex-row items-center gap-1">
                  <View class="flex-row items-center rounded border border-border/70 p-0.5">
                    <Each of={REF_KIND_OPTIONS} key={(item) => item.value}>
                      {(item) => {
                        const active = () => refKind() === item().value;
                        return (
                          <Button
                            variant={active() ? "secondary" : "ghost"}
                            size="xs"
                            label={item().label}
                            disabled={busy()}
                            accessibilityState={{ selected: active(), disabled: busy() }}
                            accessibilityLabel={`Show ${item().label.toLowerCase()} branches`}
                            onPress={() => handleSelectRefKind(item().value)}
                            testID={item().testID}
                            class="h-5 rounded-sm px-1.5 text-[11px] font-medium"
                            classList={{
                              "bg-accent text-foreground": active(),
                              "bg-transparent text-muted-foreground": !active(),
                            }}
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
              </View>

              <View class="flex-row items-center gap-1.5 rounded-md border border-input bg-background px-2">
                <UiIcon name="search" class="size-3 shrink-0 tint-muted-foreground" />
                <Input
                  ref={(el) => {
                    searchInputRef = el;
                  }}
                  value={searchQuery()}
                  disabled={busy()}
                  onChange={({ value }) => handleSearchChange(value)}
                  onCompositionChange={({ composing }) =>
                    imeComposing.set(composing)
                  }
                  onSubmit={() => selectHighlightedBranch()}
                  placeholder="Filter branches…"
                  autoFocus
                  submitBehavior="submit"
                  autoCapitalize="none"
                  autoCorrect={false}
                  testID="branch-search"
                  class="h-7 flex-1 min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
                />
                <If when={searchQuery().trim() !== ""}>
                  <UiIconButton
                    icon="x"
                    size="xs"
                    disabled={busy()}
                    accessibilityLabel="Clear branch filter"
                    onPress={() => handleSearchChange("")}
                  />
                </If>
              </View>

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

              <If when={branchList().length === 0 && loadError() === null}>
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

              <If when={branchList().length > 0}>
                <Scroll style={{ maxHeight: 220 }} contentClass="gap-0.5">
                  <Each
                    of={branchList()}
                    key={(branch) => branchRefKey(branch)}
                  >
                    {(branch, index) => {
                      const itemKey = branchRefKey(branch());
                      const isCurrent = () =>
                        isCurrentLocalBranch(branch(), currentBranch());
                      const isHighlighted = () =>
                        activeHighlightIndex() === index();
                      const badge = () => branchRefBadge(branch(), currentBranch());
                      const upstream = () => branchRefUpstreamLabel(branch());
                      const badgeTestID = () =>
                        badge().kind === "current"
                          ? `branch-current-badge-${branch().name}`
                          : `branch-source-badge-${badge().kind}-${branch().name}`;
                      return (
                        <Button
                          ref={(el) => {
                            if (el === null || el === undefined) {
                              branchRowRefs.delete(itemKey);
                            } else {
                              branchRowRefs.set(itemKey, el);
                            }
                          }}
                          variant="ghost"
                          size="sm"
                          disabled={busy() || loading() || loadingMore()}
                          accessibilityState={{
                            selected: isCurrent(),
                            disabled: busy() || loading() || loadingMore(),
                          }}
                          accessibilityLabel={branchRefAccessibilityLabel(
                            branch(),
                            currentBranch(),
                          )}
                          onPress={() => void switchBranch(branch())}
                          onMouseEnter={() => highlightedIndex.set(index())}
                          onFocusIn={() => highlightedIndex.set(index())}
                          testID={`branch-toolbar-option-${branch().name}`}
                          class="h-auto min-h-7 w-full flex-row items-center justify-start gap-2 rounded-md px-2 py-1 text-left text-xs font-normal"
                          classList={{
                            "bg-accent text-foreground ring-1 ring-inset ring-ring":
                              isHighlighted(),
                            "bg-accent/60 text-foreground":
                              !isHighlighted() && isCurrent(),
                            "text-foreground/90":
                              !isHighlighted() && !isCurrent(),
                          }}
                        >
                          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                            <UiIcon
                              name="gitBranch"
                              class="size-3 shrink-0 tint-muted-foreground"
                            />
                            <View class="min-w-0 flex-1 flex-col">
                              <Text class="min-w-0 truncate text-xs font-medium">
                                {branch().name}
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
                              mono={branch().isRemote === true}
                              testID={badgeTestID()}
                            />
                          </View>
                        </Button>
                      );
                    }}
                  </Each>
                </Scroll>
              </If>

              <If when={hasMoreBranches()}>
                <View class="flex-row items-center justify-between gap-2 px-1.5 py-0.5">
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
                      label={checkingTarget() ? "Checking worktree…" : `Open thread · ${occupiedThread()?.title ?? ""}`}
                      disabled={checkingTarget() || busy() || loading() || loadingMore()}
                      onPress={() => void openOccupiedThread()}
                      testID="branch-open-owner"
                    />
                  </If>
                </View>
              </If>

              <Separator class="my-0.5 bg-border/60" />

              <If when={!newBranchOpen()}>
                <Button
                  variant="ghost"
                  size="xs"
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
                  class="h-7 w-full justify-start gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                />
              </If>

              <If when={newBranchOpen()}>
                <View class="flex-row items-center gap-1 px-1 py-0.5">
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
            </View>
            </PopoverContent>
          </Popover>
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
            onClose={() => worktreeTargets.set([])}
            onCreate={async (command) => {
              const owner = target();
              const current = () =>
                worktreeTargets()[0] === owner && owner.context === worktreeContext();
              if (!current()) return;
              const receipt = await props.registry.dispatchCommand(owner.environmentId, command);
              if (!current()) return;
              if (receipt.status !== "accepted") {
                throw new CommandRejectedError(null, receipt);
              }
              const unsentDraft = props.registry.getDraft(
                owner.environmentId,
                owner.sourceThreadId,
              );
              if (unsentDraft !== "") {
                void props.registry
                  .setDraft(owner.environmentId, command.threadId, unsentDraft)
                  .catch(() => undefined);
                void props.registry
                  .clearDraft(owner.environmentId, owner.sourceThreadId)
                  .catch(() => undefined);
              }
              worktreeTargets.set([]);
              props.registry.selectEnvironmentProjectThread(
                owner.environmentId,
                owner.projectId,
                command.threadId,
              );
            }}
          />
        )}
      </Each>
    </If>
  );
}
