import type { Accessor, JSX, ListRef } from "nsh";
import { batch, cleanup, Clipboard, computed, effect, lifecycle, List, Scroll, signal, Text, untracked, View } from "nsh";
import {
  Button as BaseButton,
  type DiffAnnotation,
  type DiffLayout,
  type DiffViewRef,
  ResizablePanel,
  ResizablePanelGroup,
  Tree,
  type TreeEntry,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Spinner,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
  toast,
} from "nsh-shadcn";

import type {
  CheckpointRecord,
  GitBranchesSnapshot,
  GitCommitSummary,
  GitDiffScope,
  GitFilePatch,
  ReviewDiffFileContentsInput,
  GitStackedAction,
  GitStatusSnapshot,
  ThreadTurnDiff,
  VcsDiffSnapshot,
  VcsStatusSnapshot,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { expandReviewPatch } from "./reviewContents";
import { completeReviewMetadata, readReviewWindow, ReviewPatchCache, type ReviewFileWindow } from "./reviewFileWindow";
import { resolveChevronRotateDeg } from "./iconMotion";
import { HoverButton, UiIcon, UiIconButton } from "./icons";
import {
  canStartBackgroundChangesRefresh,
  CHANGES_AUTO_REFRESH_INTERVAL_MS,
  isChangesRefreshVisible,
  nextChangesAutoRefreshDelay,
  sameCheckpoints,
  sameGitBranches,
  sameGitStatus,
  type ChangesLifecycleState,
  type ChangesRefreshMode,
} from "./changesRefresh";
import {
  ChangesDiffListRow,
  vcsStatusClassList,
  vcsStatusLetter,
} from "./changesDiffList";
import {
  checkpointRollbackBlockReason,
  classifyGitErrorMessage,
  createChangesGitActions,
  sanitizeGitMessage,
  STACKED_ACTION_ITEMS,
  stackedActionLabel,
  stackedStepLabel,
} from "./changesGitActions";
import {
  createChangesReviewController,
  DRAFT_ANNOTATION_ID,
} from "./changesReviewController";
import {
  ChangesReviewPanel,
  ReviewAnnotationCard,
  ReviewComposer,
} from "./changesReviewPanel";
import {
  ALL_REPOSITORIES_KEY,
  checkpointRepositoryDiffView,
  checkpointRepositoryItems,
  checkpointRepositoryTriggerLabel,
  checkpointRepositoryTruncationMessage,
  checkpointRootFolderName,
  reconcileCheckpointRepositoryKey,
} from "./checkpointDiffRepositories";
import {
  checkpointStatusMeta,
  describeError,
  dispatchChecked,
  formatClock,
  shortCommit,
  vcsEntryRows,
  type VcsEntryRow,
} from "./logic";
import {
  parseReviewPatchSections,
  reviewWorkspacePaths,
  type ReviewAnnotationContext,
} from "./reviewDiff";
import {
  buildChangesDiffModel,
  toNshTreeItems,
  type ChangesDiffFileEntry,
  type RawPatchSectionInput,
} from "./changesDiffModel";
import { reviewDiffSourceKey } from "./reviewSession";
import {
  buildPrDiffTree,
  formatDiffFileStatus,
} from "./pullRequestDiff";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";
import {
  COMPACT_INPUT_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  COMPACT_TABS_LIST_CLASS,
  COMPACT_TABS_TRIGGER_CLASS,
  CompactSelect,
  GHOST_TOOLBAR_BUTTON_CLASS,
  UiBadge,
  UiButton,
  UiErrorBanner,
  UiTooltip,
} from "./primitives";

export interface ChangesTabProps {
  registry: ClientRegistry;
  onChangedFileCount?: (count: number) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenTopicOverview?: () => void;
}

const TRAILING_TRUNCATED_MARKER_RE = /(?:\r?\n){1,2}\[truncated\]\s*$/;

const WORKING_TREE_COMPARE_VALUE = "__working__";
const AUTOMATIC_BASE_REF_VALUE = "__automatic__";
const REVIEW_COMMITS_LIMIT = 100;

type CheckpointDiffMode = "full_thread" | "turn_range" | "refs";

const CHECKPOINT_MODE_ITEMS: ReadonlyArray<{ value: CheckpointDiffMode; label: string; testID: string }> = [
  { value: "full_thread", label: "Full thread", testID: "checkpoint-mode-full-thread" },
  { value: "turn_range", label: "Turn range", testID: "checkpoint-mode-turn-range" },
  { value: "refs", label: "Ref compare", testID: "checkpoint-mode-refs" },
];

const DIFF_SCOPE_ITEMS: ReadonlyArray<{ value: GitDiffScope; title: string }> = [
  { value: "working", title: "Uncommitted" },
  { value: "branch_base", title: "Changes" },
  { value: "staged", title: "Staged" },
  { value: "unstaged", title: "Unstaged" },
  { value: "commit", title: "Commits" },
  { value: "checkpoint", title: "Checkpoints" },
];

function diffScopeLabel(scope: GitDiffScope): string {
  switch (scope) {
    case "working":
      return "Uncommitted";
    case "staged":
      return "Staged";
    case "unstaged":
      return "Unstaged";
    case "branch_base":
      return "Changes";
    case "commit":
      return "Commits";
    case "checkpoint":
      return "Checkpoints";
  }
}

function isFileListScope(scope: GitDiffScope): boolean {
  return scope === "working" || scope === "staged" || scope === "unstaged";
}

function isNotAGitRepoError(message: string | null | undefined): boolean {
  if (message === null || message === undefined) return false;
  return /not_a_git_repo|not a git repository/i.test(message);
}

function isStatusNotRepo(snapshot: GitStatusSnapshot | null): boolean {
  if (snapshot === null) return false;
  const raw = snapshot as unknown as { isRepo?: boolean; errorKind?: string };
  return raw.isRepo === false || raw.errorKind === "not_a_git_repo";
}

function stripTruncatedMarker(patch: string): string {
  return patch.replace(TRAILING_TRUNCATED_MARKER_RE, "");
}

export function ChangesTab(props: ChangesTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeThread = computed(() => {
    const id = threadId();
    if (id === null) return null;
    const currentStore = store();
    if (currentStore === null) return null;
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === id) return detail.thread;
    return currentStore.threads().find((thread) => thread.id === id) ?? null;
  });
  const activeTopic = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.getTopicByLeadThreadId(tid);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: threadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: store()?.projects(),
      fallbackProjectId: null,
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && effectiveProjectId() === null);
  const threadBusy = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return (
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      thread.activeRunId !== null
    );
  });
  const threadHasActiveRun = computed(() => {
    const id = threadId();
    const currentStore = store();
    if (id === null || currentStore === null) return false;
    const detail = currentStore.activeThreadDetail();
    if (detail === null || detail.thread.id !== id) return false;
    return detail.runs.some((run) => run.status === "queued" || run.status === "running");
  });
  const status = signal<GitStatusSnapshot | null>(null);
  const notAGitRepo = signal(false);
  const checkpoints = signal<CheckpointRecord[]>([]);
  const branches = signal<GitBranchesSnapshot | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const actionError = signal<string | null>(null);

  const diffScope = signal<GitDiffScope>("working");
  const ignoreWhitespace = signal(false);
  const splitView = signal(false);
  const wrapText = signal(true);
  const splitWrapText = signal(false);
  const effectiveWrapText = computed(() =>
    splitView() ? splitWrapText() : wrapText(),
  );
  const hideTestFiles = signal(false);
  const expandedPaths = signal<ReadonlySet<string>>(new Set());
  const fileTreeOpen = signal(false);
  const fileTreeFilterQuery = signal("");
  const collapsedTreeDirs = signal<ReadonlySet<string>>(new Set());
  const selectedTreeId = signal<string | null>(null);
  const diffPaneSize = signal(660);
  const treePaneSize = signal(220);
  const gitDrawerOpen = signal(false);

  const commits = signal<GitCommitSummary[]>([]);
  const commitsLoading = signal(false);
  const commitsError = signal<string | null>(null);
  const commitsTruncated = signal(false);
  const selectedCommitSha = signal<string | null>(null);
  const branchBaseRef = signal<string | null>(null);
  const branchBaseRefs = signal<GitBranchesSnapshot | null>(null);
  const branchBaseRefsLoading = signal(false);

  const checkpointMode = signal<CheckpointDiffMode>("full_thread");
  const checkpointFromTurn = signal<number>(0);
  const checkpointToTurn = signal<number>(0);
  const selectedCheckpointRef = signal<string | null>(null);
  const checkpointCompareRef = signal<string>(WORKING_TREE_COMPARE_VALUE);
  const checkpointTurnDiff = signal<ThreadTurnDiff | null>(null);
  const checkpointRepositoryKey = signal<string | null>(null);

  const allFilesKey = "review-all";
  const completingReview = signal(false);
  const selectedKey = signal<string | null>(allFilesKey);
  const patchCache = new ReviewPatchCache();
  const reviewWindow = signal<ReviewFileWindow | null>(null);
  const diff = signal<GitFilePatch | VcsDiffSnapshot | null>(null);
  const diffLoadedKey = signal<string | null>(null);
  const loadedWorkingDiffRepo = signal<string | null>(null);
  const diffLoading = signal(false);
  const diffError = signal<string | null>(null);
  const detectedBaseRef = signal<string | null>(null);

  let generation = 0;
  let diffGeneration = 0;
  let activeDiffController: AbortController | null = null;
  let activeDiffKeyBox: { key: string; readonly originalKey: string; provisionalBranch: boolean } | null = null;
  let commitsGeneration = 0;
  let activeCommitsController: AbortController | null = null;
  let branchBaseRefsGeneration = 0;
  let diffListRef: ListRef | null = null;
  const diffViewRefsByPath = new Map<string, DiffViewRef>();

  let mounted = true;
  let lifecycleState: ChangesLifecycleState = lifecycle();
  let autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRefresh: {
    readonly mode: ChangesRefreshMode;
    readonly controller: AbortController;
  } | null = null;
  let lastRefreshCompletedAt = 0;
  let receivingVcs = false;
  let lastRepoScopeKey: string | null = null;
  let switchSettling = false;
  let pendingSwitchSnapshot: VcsStatusSnapshot | null = null;
  const CHANGES_THREAD_SWITCH_REFRESH_DELAY_MS = 120;

  const repoScopeKeyForThread = (env: string | null, tid: string | null): string | null => {
    if (env === null || tid === null) return null;
    const currentStore = untracked(() => store());
    const thread = currentStore?.threads().find((entry) => entry.id === tid);
    const threadRoot = thread?.workspace?.rootPath;
    if (typeof threadRoot === "string" && threadRoot !== "") {
      return JSON.stringify([env, threadRoot]);
    }
    if (thread !== undefined) {
      const pid = resolveEffectiveProjectId({
        thread,
        topicByLeadThread: currentStore?.getTopicByLeadThreadId(tid) ?? null,
        projects: currentStore?.projects(),
        fallbackProjectId: null,
      });
      if (pid !== null) {
        const project = currentStore?.projects().find((entry) => entry.id === pid);
        if (project !== undefined && project.workspaceRoot !== "") {
          return JSON.stringify([env, project.workspaceRoot]);
        }
      }
    }
    return null;
  };

  const rows = computed(() => vcsEntryRows(status()));
  const unstagedRows = computed(() => rows().filter((row) => !row.staged));
  const stagedRows = computed(() => rows().filter((row) => row.staged));
  const visibleUnstagedRows = computed(() =>
    diffScope() === "staged" ? [] : unstagedRows(),
  );
  const visibleStagedRows = computed(() =>
    diffScope() === "unstaged" ? [] : stagedRows(),
  );
  const visibleRows = computed(() =>
    diffScope() === "staged"
      ? visibleStagedRows()
      : diffScope() === "unstaged"
        ? visibleUnstagedRows()
        : rows(),
  );
  const showingFileList = computed(() => isFileListScope(diffScope()));
  const workspaceRoot = computed(() => {
    const fromThread = activeThread()?.workspace?.rootPath;
    if (typeof fromThread === "string" && fromThread !== "") return fromThread;
    return status()?.rootPath ?? "";
  });
  const currentBranchName = (): string | null => {
    const fromStatus = status()?.branch;
    if (fromStatus !== undefined && fromStatus !== "") return fromStatus;
    const fromBranches = branches()?.current;
    if (fromBranches !== undefined && fromBranches !== "") return fromBranches;
    return null;
  };
  const currentBranch = computed(currentBranchName);

  const gitActions = createChangesGitActions({
    registry: props.registry,
    environmentId,
    threadId,
    status,
    notAGitRepo,
    branches,
    checkpoints,
    activeThread,
    threadHasActiveRun,
    rows,
    stagedRows,
    currentBranch,
    workspaceRoot,
    selectedKey,
    actionError,
    isMounted: () => mounted,
    refresh: () => refresh(),
    resetCommits: () => resetCommits(),
    clearSelectedDiff: () => clearSelectedDiff(),
  });
  const {
    rollbackGate,
    rollbackThreadReason,
    branchError,
    branchBusy,
    newBranchOpen,
    newBranchName,
    gitOpBusy,
    gitOpFeedback,
    commitMessage,
    commitBusy,
    gitProgress,
    hookLine,
    elapsedSeconds,
    stackedAction,
    stageAll,
    fileSelectionOpen,
    prTitle,
    prBase,
    retryAction,
    stackedResult,
    stagingKey,
    discardingKey,
    confirmDiscardKey,
    pendingPush,
    pendingRollback,
    rollingBackId,
    rollbackError,
    rollbackSuccess,
    commitFileCandidates,
    selectedCommitPaths,
    explicitCommitSelectionEmpty,
    allCommitFilesSelected,
    hasFeatureSelection,
    pendingRollbackLiveCheckpoint,
    pendingRollbackBusy,
    pendingRollbackBlockReason,
    handleGitInit,
    handleGitPull,
    confirmDefaultPush,
    handleGitPush,
    toggleStage,
    switchBranch,
    createBranch,
    requestDiscard,
    cancelDiscard,
    confirmDiscard,
    toggleFileSelection,
    setCommitFileSelected,
    toggleAllCommitFiles,
    runStackedAction,
    requestRollback,
    cancelRollback,
    confirmRollback,
  } = gitActions;
  const checkpointRepositoryView = computed(() =>
    checkpointRepositoryDiffView(
      checkpointTurnDiff(),
      checkpointRepositoryKey(),
      checkpointRootFolderName(status()?.rootPath ?? null),
    ),
  );
  const checkpointRepositoryOptions = computed(() =>
    checkpointRepositoryItems(checkpointRepositoryView()),
  );
  const checkpointRepositoryLabel = computed(() =>
    checkpointRepositoryTriggerLabel(checkpointRepositoryView()),
  );
  const buildDiffRequestKey = (
    scope: GitDiffScope,
    options: {
      readonly path?: string;
      readonly staged?: boolean;
      readonly targetRef?: string;
      readonly baseRef?: string;
      readonly checkpointSegment?: "full_thread" | "turn_range" | "refs";
      readonly fromTurnCount?: number;
      readonly toTurnCount?: number;
    } = {},
  ): string | null => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return null;
    const turnRange = options.checkpointSegment === "turn_range";
    return reviewDiffSourceKey({
      environmentId: env,
      threadId: tid,
      scope,
      path: options.path ?? null,
      staged: options.staged === true,
      targetRef: options.targetRef ?? null,
      baseRef: options.baseRef ?? null,
      checkpointMode:
        scope === "checkpoint" ? (options.checkpointSegment ?? null) : null,
      branch:
        scope === "branch_base" || isFileListScope(scope)
          ? currentBranchName()
          : null,
      fromTurnCount: turnRange ? (options.fromTurnCount ?? null) : null,
      toTurnCount: turnRange ? (options.toTurnCount ?? null) : null,
      ignoreWhitespace: ignoreWhitespace(),
    });
  };
  const expectedDiffKey = computed(() => {
    const scope = diffScope();
    if (environmentId() === null || threadId() === null) return null;
    if (isFileListScope(scope)) {
      const key = selectedKey();
      if (key === null) return null;
      if (key === allFilesKey) return buildDiffRequestKey(scope, {});
      const separator = key.indexOf(":");
      const path = separator === -1 ? key : key.slice(separator + 1);
      return buildDiffRequestKey(scope, {
        path,
        staged: key.startsWith("staged:"),
      });
    }
    if (scope === "branch_base") {
      const base = branchBaseRef();
      return buildDiffRequestKey(scope, base !== null ? { baseRef: base } : {});
    }
    if (scope === "commit") {
      const sha = selectedCommitSha();
      if (sha === null) return null;
      return buildDiffRequestKey(scope, { targetRef: sha });
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      return buildDiffRequestKey("checkpoint", { checkpointSegment: "full_thread" });
    }
    if (mode === "turn_range") {
      return buildDiffRequestKey("checkpoint", {
        checkpointSegment: "turn_range",
        fromTurnCount: checkpointFromTurn(),
        toTurnCount: checkpointToTurn(),
      });
    }
    const target = selectedCheckpointRef();
    if (target === null) return null;
    const compare = checkpointCompareRef();
    return buildDiffRequestKey("checkpoint", {
      checkpointSegment: "refs",
      targetRef: target,
      ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== target
        ? { baseRef: compare }
        : {}),
    });
  });
  const diffIsCurrent = computed(() => {
    const current = diff();
    const loadedKey = diffLoadedKey();
    if (current === null || loadedKey === null) return false;
    if (loadedKey === expectedDiffKey()) return true;
    if (diffScope() !== "working" || selectedKey() !== allFilesKey) return false;
    const loadedRepo = loadedWorkingDiffRepo();
    if (loadedRepo === null) return false;
    const currentRepo = repoScopeKeyForThread(environmentId(), threadId());
    return currentRepo !== null && currentRepo === loadedRepo;
  });
  const displayDiff = computed<GitFilePatch | VcsDiffSnapshot | null>(() => {
    if (!diffIsCurrent()) return null;
    const base = diff();
    if (base === null) return null;
    if (diffScope() === "checkpoint" && checkpointMode() !== "refs") {
      const turnDiff = checkpointTurnDiff();
      if (turnDiff === null) return base;
      const view = checkpointRepositoryView();
      return {
        scope: "checkpoint",
        staged: false,
        ignoreWhitespace: ignoreWhitespace(),
        patch: view.patch,
        truncated: view.truncated,
        binary: false,
      };
    }
    return base;
  });
  const expandedPatch = signal<string | null>(null);
  const expanding = signal(false);
  const expansionError = signal<string | null>(null);
  let expansionController: AbortController | null = null;
  const expandableFile = computed<ReviewDiffFileContentsInput | null>(() => {
    const base = displayDiff();
    if (!base || base.truncated || base.binary) return null;
    const scope = diffScope();
    if (isFileListScope(scope) && selectedKey() !== allFilesKey) {
      const paths = reviewWorkspacePaths(base.patch);
      if (!paths || (base.path !== paths.newPath && base.path !== paths.oldPath)) return null;
      return { ...paths, scope, headRef: null, baseRef: null,
        changeType: paths.oldPath === paths.newPath ? "change" : "rename-changed" };
    }
    const w = reviewWindow();
    if (!w || w.key !== expectedDiffKey() || completingReview() ||
        !/^@@ /m.test(base.patch.split("\ndiff --git ", 1)[0] ?? "")) return null;
    const file = w.metadata.files?.[w.start];
    if (!file || file.binary || file.changeType === "new" || file.changeType === "deleted") return null;
    return {
      scope: w.metadata.scope, headRef: w.metadata.headRef ?? null, baseRef: w.metadata.mergeBase ?? null,
      oldPath: file.previousPath ?? file.path, newPath: file.path, changeType: file.changeType,
    };
  });
  const toggleExpansion = async () => {
    if (expandedPatch() !== null) {
      expandedPatch.set(null);
      return;
    }
    const env = environmentId(), tid = threadId(), w = reviewWindow();
    const file = expandableFile(), base = displayDiff();
    if (!env || !tid || !file || !base || expanding()) return;
    const controller = new AbortController();
    expansionController = controller;
    expansionError.set(null);
    expanding.set(true);
    const current = () => mounted && !controller.signal.aborted && w === reviewWindow() &&
      base === displayDiff() && env === environmentId() && tid === threadId();
    try {
      const contents = await props.registry.fetchReviewFileContents(env, tid, file, controller.signal);
      if (current()) expandedPatch.set(expandReviewPatch(base.patch, contents,
        "ignoreWhitespace" in base ? base.ignoreWhitespace : false));
    } catch (error) {
      if (current()) expansionError.set(sanitizeGitMessage(describeError(error)));
    } finally {
      if (expansionController === controller) {
        expansionController = null;
        expanding.set(false);
      }
    }
  };
  const rawReviewPatchSections = computed(() => {
    if (!diffIsCurrent()) return [];
    const base = diff();
    if (base === null) return [];
    if (diffScope() === "checkpoint" && checkpointMode() !== "refs") {
      const turnDiff = checkpointTurnDiff();
      if (turnDiff === null) {
        return [{ patch: base.patch, fallbackPath: base.path ?? null }];
      }
      return checkpointRepositoryView().shownSections.map((section) => ({
        patch: section.diff,
        repositoryKey: section.key,
        repositoryName: section.name,
        repositoryRelativePath: section.relativePath,
      }));
    }
    return [{ patch: expandedPatch() ?? base.patch, fallbackPath: base.path ?? null }];
  });
  const changesModel = computed(() => {
    const scope = diffScope();
    const currentDiff = diffIsCurrent() ? (diff() as Partial<VcsDiffSnapshot> | null) : null;
    const w = reviewWindow();
    const windowFiles =
      w?.key === expectedDiffKey()
        ? (w.metadata.files ?? currentDiff?.files ?? null)
        : (currentDiff?.files ?? null);
    const statusRowsForList =
      isFileListScope(scope) && selectedKey() === allFilesKey && !diffLoading()
        ? visibleRows()
        : null;
    return buildChangesDiffModel({
      sections: rawReviewPatchSections(),
      metadataFiles: windowFiles,
      statusRows: statusRowsForList,
      hideTestFiles: hideTestFiles(),
      filterQuery: fileTreeFilterQuery(),
      includeCombinedPatch: false,
    });
  });
  const reviewPatchSections = computed(() => changesModel().reviewSections);
  const reviewDiffLines = computed(() =>
    parseReviewPatchSections(reviewPatchSections()),
  );
  const showDiffStats = computed(() => {
    if (changesModel().visibleEntries.length === 0) return false;
    if (
      diffScope() === "checkpoint" &&
      checkpointMode() !== "refs" &&
      checkpointRepositoryView().isEmpty
    ) {
      return false;
    }
    return true;
  });
  const diffStats = computed(() => ({
    additions: changesModel().totalAdditions,
    deletions: changesModel().totalDeletions,
  }));
  const diffEntriesByPath = computed(() => {
    const map = new Map<string, ChangesDiffFileEntry>();
    for (const entry of changesModel().visibleEntries) {
      map.set(entry.path, entry);
    }
    return map;
  });
  const statusRowsByPath = computed(() => {
    const map = new Map<string, VcsEntryRow[]>();
    for (const row of visibleRows()) {
      const list = map.get(row.path);
      if (list) list.push(row);
      else map.set(row.path, [row]);
    }
    return map;
  });
  const builtTree = computed(() => buildPrDiffTree(changesModel().treeFiles));
  const treeItems = computed(() => toNshTreeItems(builtTree().items));
  const expandedTreeDirList = computed(() => {
    const collapsed = collapsedTreeDirs();
    return builtTree().dirIds.filter((id) => !collapsed.has(id));
  });
  const allTreeDirsCollapsed = computed(() => {
    const dirs = builtTree().dirIds;
    if (dirs.length === 0) return false;
    const collapsed = collapsedTreeDirs();
    return dirs.every((id) => collapsed.has(id));
  });
  const allDiffFilesCollapsed = computed(() => {
    const visible = changesModel().visibleEntries;
    if (visible.length === 0) return false;
    const expanded = expandedPaths();
    return visible.every((entry) => !expanded.has(entry.path));
  });
  const selectedStaged = computed(
    () => selectedKey()?.startsWith("staged:") === true,
  );
  const selectedPath = computed(() => {
    const key = selectedKey();
    if (key === null) return null;
    const separator = key.indexOf(":");
    return separator === -1 ? key : key.slice(separator + 1);
  });
  const diffBaseRef = computed(() => {
    const patch = diff();
    if (patch === null) return null;
    const snapshot = patch as Partial<VcsDiffSnapshot>;
    return typeof snapshot.baseRef === "string" && snapshot.baseRef !== ""
      ? snapshot.baseRef
      : null;
  });
  const reviewSectionByPath = computed(() => {
    const map = new Map<string, RawPatchSectionInput>();
    const entries = changesModel().visibleEntries;
    const sections = changesModel().reviewSections;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const section = sections[i];
      if (entry && section) map.set(entry.path, section);
    }
    return map;
  });
  const diffViewLayout = computed<DiffLayout>(() => (splitView() ? "split" : "unified"));
  const branchItems = computed(() => {
    const snapshot = branches();
    const items = (snapshot?.branches ?? []).map((branch) => ({
      value: branch.name,
      title: branch.name,
    }));
    const current = currentBranch();
    if (current !== null && !items.some((item) => item.value === current)) {
      items.unshift({ value: current, title: current });
    }
    return items;
  });
  const branchBaseRefItems = computed(() => {
    const snapshot = branchBaseRefs() ?? branches();
    const current = currentBranch();
    const items: Array<{ value: string; title: string }> = [
      { value: AUTOMATIC_BASE_REF_VALUE, title: "Automatic" },
    ];
    const seen = new Set<string>();
    for (const branch of snapshot?.branches ?? []) {
      if (branch.name === "" || seen.has(branch.name)) continue;
      if (branch.name === current && !branch.isRemote) continue;
      seen.add(branch.name);
      items.push({ value: branch.name, title: branch.name });
    }
    const selected = branchBaseRef();
    if (selected !== null && !seen.has(selected)) {
      items.push({ value: selected, title: selected });
    }
    return items;
  });
  const commitItems = computed(() =>
    commits().map((entry) => ({
      value: entry.sha,
      title: `${entry.shortSha} — ${entry.subject}`,
    })),
  );
  const selectedCommit = computed(() => {
    const sha = selectedCommitSha();
    if (sha === null) return null;
    return commits().find((entry) => entry.sha === sha) ?? null;
  });
  const capturedCheckpoints = computed(() =>
    checkpoints().filter((entry) => entry.status === "captured"),
  );
  const checkpointItems = computed(() =>
    capturedCheckpoints().map((entry) => ({
      value: entry.gitRef,
      title: `${entry.gitRef} (${formatClock(entry.createdAt)})`,
    })),
  );
  // The server indexes checkpoints by terminal run ordinal. Missing captures
  // leave holes and must never renumber a later run.
  const checkpointTurns = computed(() => {
    const detail = store()?.activeThreadDetail();
    if (!detail || detail.thread.id !== threadId()) return [];
    const byRun = new Map(capturedCheckpoints().map((cp) => [cp.runId, cp] as const));
    return detail.runs.flatMap((run) => {
      const cp = byRun.get(run.id);
      if (!cp || run.ordinal <= 0 || run.status === "queued" || run.status === "running") return [];
      return [{ ordinal: run.ordinal, createdAt: cp.createdAt }];
    }).sort((a, b) => a.ordinal - b.ordinal);
  });
  const lastCheckpointTurn = computed(() => {
    const turns = checkpointTurns();
    return turns[turns.length - 1]?.ordinal ?? 0;
  });
  const checkpointTurnItems = computed(() => [
    { value: "0", title: "Turn 0 (base)" },
    ...checkpointTurns().map(({ ordinal, createdAt }) => ({
      value: String(ordinal),
      title: `Turn ${ordinal} (${formatClock(createdAt)})`,
    })),
  ]);
  const checkpointCompareItems = computed(() => {
    const target = selectedCheckpointRef();
    return [
      { value: WORKING_TREE_COMPARE_VALUE, title: "Working Tree" },
      ...capturedCheckpoints()
        .filter((entry) => entry.gitRef !== target)
        .map((entry) => ({
          value: entry.gitRef,
          title: `${entry.gitRef} (${formatClock(entry.createdAt)})`,
        })),
    ];
  });
  const hasDiffSelection = computed(() => {
    const scope = diffScope();
    if (isFileListScope(scope)) return selectedKey() !== null;
    if (scope === "branch_base") return true;
    if (scope === "commit") return selectedCommitSha() !== null;
    if (checkpointMode() === "refs") return selectedCheckpointRef() !== null;
    return capturedCheckpoints().length > 0;
  });
  const diffHeaderTitle = computed(() => {
    const scope = diffScope();
    if (isFileListScope(scope)) return selectedKey() === allFilesKey ? "All changes" : selectedPath() ?? "";
    if (scope === "branch_base") {
      const base = branchBaseRef() ?? detectedBaseRef() ?? diffBaseRef();
      return base !== null ? `HEAD vs ${base}` : "Branch vs Base";
    }
    if (scope === "commit") {
      const commit = selectedCommit();
      return commit !== null
        ? `${commit.shortSha} — ${commit.subject}`
        : shortCommit(selectedCommitSha());
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      const td = checkpointTurnDiff();
      const total = lastCheckpointTurn();
      const to = td !== null ? td.toTurnCount : total;
      return `Full thread (turns 0 → ${to})`;
    }
    if (mode === "turn_range") {
      return `Turns ${checkpointFromTurn()} → ${checkpointToTurn()}`;
    }
    const target = selectedCheckpointRef() ?? "";
    const compare = checkpointCompareRef();
    return compare !== WORKING_TREE_COMPARE_VALUE
      ? `${compare} → ${target}`
      : `${target} vs Working Tree`;
  });
  const diffHeaderBadge = computed(() => {
    const scope = diffScope();
    if (isFileListScope(scope)) {
      if (selectedKey() === allFilesKey) return diffScopeLabel(scope);
      if (scope === "working") return selectedStaged() ? "Staged · Working" : "Unstaged · Working";
      return selectedStaged() ? "Staged" : "Unstaged";
    }
    return diffScopeLabel(scope);
  });

  const activeReviewContext = computed<ReviewAnnotationContext | null>(() => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return null;
    const scope = diffScope();
    const checkpointRepositoryFilterActive =
      scope === "checkpoint" && checkpointMode() !== "refs";
    const selectedSection = checkpointRepositoryFilterActive
      ? checkpointRepositoryView().selectedSection
      : null;
    const repositoryKey = selectedSection?.key ?? null;
    const repositoryName = selectedSection?.name ?? null;
    const repositoryRelativePath = selectedSection?.relativePath ?? null;
    const root = workspaceRoot();
    const whitespace = ignoreWhitespace();
    const branch = currentBranch() ?? "";
    const baseContext = {
      environmentId: env,
      threadId: tid,
      scope,
      repositoryKey,
      repositoryName,
      repositoryRelativePath,
    };
    if (scope === "working" || scope === "staged" || scope === "unstaged") {
      return {
        ...baseContext,
        key: JSON.stringify(["review-v1", env, tid, root, scope, branch, whitespace]),
        label: diffScopeLabel(scope),
        targetRef: null,
        baseRef: null,
      };
    }
    if (scope === "branch_base") {
      const chosenBase = branchBaseRef() ?? "";
      const base = branchBaseRef() ?? detectedBaseRef() ?? "";
      return {
        ...baseContext,
        key: JSON.stringify([
          "review-v1",
          env,
          tid,
          root,
          scope,
          branch,
          chosenBase,
          base,
          whitespace,
        ]),
        label: base === "" ? "Branch vs Base" : `Branch vs Base · ${base}`,
        targetRef: branch === "" ? null : branch,
        baseRef: base === "" ? null : base,
      };
    }
    if (scope === "commit") {
      const sha = selectedCommitSha();
      const commit = selectedCommit();
      const label =
        commit !== null
          ? `Commit ${commit.shortSha} — ${commit.subject}`
          : sha !== null
            ? `Commit ${shortCommit(sha)}`
            : "Commit";
      return {
        ...baseContext,
        key: JSON.stringify(["review-v1", env, tid, root, scope, sha ?? "", whitespace]),
        label,
        targetRef: sha,
        baseRef: null,
      };
    }
    const mode = checkpointMode();
    if (mode === "refs") {
      const target = selectedCheckpointRef() ?? "";
      const compare = checkpointCompareRef();
      const compareLabel =
        compare === WORKING_TREE_COMPARE_VALUE ? "Working Tree" : compare;
      return {
        ...baseContext,
        key: JSON.stringify([
          "review-v1",
          env,
          tid,
          root,
          "checkpoint",
          "refs",
          target,
          compare,
          whitespace,
        ]),
        label: `Checkpoint · ${target === "" ? "None" : target} vs ${compareLabel}`,
        targetRef: target === "" ? null : target,
        baseRef: compare === WORKING_TREE_COMPARE_VALUE ? null : compare,
      };
    }
    if (mode === "turn_range") {
      const from = checkpointFromTurn();
      const to = checkpointToTurn();
      return {
        ...baseContext,
        key: JSON.stringify([
          "review-v1",
          env,
          tid,
          root,
          "checkpoint",
          "turn_range",
          from,
          to,
          whitespace,
        ]),
        label: `Checkpoint · Turns ${from} → ${to}`,
        targetRef: `${from}..${to}`,
        baseRef: null,
      };
    }
    const to = checkpointTurnDiff()?.toTurnCount ?? lastCheckpointTurn();
    return {
      ...baseContext,
      key: JSON.stringify([
        "review-v1",
        env,
        tid,
        root,
        "checkpoint",
        "full_thread",
        to,
        whitespace,
      ]),
      label: `Checkpoint · Full thread (turns 0 → ${to})`,
      targetRef: null,
      baseRef: null,
    };
  });
  const reviewListKey = computed(
    () =>
      `${activeReviewContext()?.key ?? ""}\u0000${checkpointRepositoryKey() ?? ""}\u0000${selectedKey() ?? ""}`,
  );
  // Key the virtualized List on repo/scope/selection rather than threadId so
  // switching threads inside the same working tree reuses the existing List
  // instance instead of tearing down and remounting every visible row.
  const changesListKey = computed(() =>
    JSON.stringify([
      environmentId(),
      workspaceRoot(),
      diffScope(),
      checkpointRepositoryKey() ?? "",
      selectedKey() ?? "",
    ]),
  );

  const review = createChangesReviewController({
    registry: props.registry,
    dispatchCommand: (env, command) => dispatchChecked(props.registry, env, command),
    environmentId,
    threadId,
    threadBusy,
    actionError,
    activeReviewContext,
    diff,
    diffLoadedKey,
    diffLoading,
    diffError,
    diffIsCurrent,
    hasDiffSelection,
    reviewDiffLines,
    diffEntriesByPath,
    visibleEntries: () => changesModel().visibleEntries,
    expandedPaths,
    reviewListKey,
    isMounted: () => mounted,
    onOpenFile: props.onOpenFile,
    scrollToFileIndex: (index, options) => diffListRef?.scrollToIndex({ index, ...options }),
    getDiffViewRef: (filePath) => diffViewRefsByPath.get(filePath),
    getAllDiffViewRefs: () => diffViewRefsByPath.values(),
  });
  const {
    reviewDrawerOpen,
    commentTarget,
    commentDraft,
    composerAutoFocus,
    composerFocusRequest,
    resolvedActiveAnnotations,
    resolvedAnnotationById,
    fileCommentCounts,
    detachedDraft,
    hasReviewBar,
    revealDraft,
    resetCommentTarget,
    abortSourceOpen,
    changeCommentDraft,
    openComposerFromRange,
    openComposerFromDiffLine,
    handleFileLineSelectionChange,
    openComposerSource,
    cancelComment,
    addAnnotation,
    openFileCommentComposer,
  } = review;

  const registerFileDiffView = (filePath: string, ref: DiffViewRef) => {
    diffViewRefsByPath.set(filePath, ref);
    if (commentTarget()?.line.filePath === filePath) {
      untracked(revealDraft);
    }
  };

  const unregisterFileDiffView = (filePath: string) => {
    diffViewRefsByPath.delete(filePath);
  };

  const toggleDiffFileExpanded = (filePath: string) => {
    selectedTreeId.set(`file:${filePath}`);
    const next = new Set(expandedPaths());
    if (next.has(filePath)) next.delete(filePath);
    else next.add(filePath);
    expandedPaths.set(next);
  };

  const toggleAllDiffFiles = () => {
    const visible = changesModel().visibleEntries;
    if (visible.length === 0) return;
    if (allDiffFilesCollapsed()) {
      expandedPaths.set(new Set(visible.map((entry) => entry.path)));
    } else {
      expandedPaths.set(new Set());
    }
  };

  const toggleAllTreeDirs = () => {
    const dirs = builtTree().dirIds;
    if (dirs.length === 0) return;
    if (allTreeDirsCollapsed()) {
      collapsedTreeDirs.set(new Set());
    } else {
      collapsedTreeDirs.set(new Set(dirs));
    }
  };

  const handleTreeExpandedChange = (expanded: string[]) => {
    const expandedSet = new Set(expanded);
    const nextCollapsed = new Set<string>();
    for (const id of builtTree().dirIds) {
      if (!expandedSet.has(id)) nextCollapsed.add(id);
    }
    collapsedTreeDirs.set(nextCollapsed);
  };

  const jumpToFile = (filePath: string) => {
    selectedTreeId.set(`file:${filePath}`);
    if (!expandedPaths().has(filePath)) {
      const next = new Set(expandedPaths());
      next.add(filePath);
      expandedPaths.set(next);
    }
    const index = changesModel().visibleEntries.findIndex((entry) => entry.path === filePath);
    if (index !== -1) {
      diffListRef?.scrollToIndex({ index, viewPosition: 0 });
    }
  };

  const handleTreeActivate = (id: string) => {
    if (id.startsWith("file:")) {
      jumpToFile(id.slice("file:".length));
      return;
    }
    if (id.startsWith("dir:")) {
      const next = new Set(collapsedTreeDirs());
      if (next.has(id)) next.delete(id);
      else next.add(id);
      collapsedTreeDirs.set(next);
    }
  };

  const copyFilePath = (path: string) => {
    void Clipboard.writeText(path).then(
      () => toast.success("File path copied"),
      () => toast.error("Failed to copy file path."),
    );
  };

  const abortActiveDiffRequest = () => {
    completingReview.set(false);
    expansionController?.abort();
    expansionController = null;
    expanding.set(false);
    expandedPatch.set(null);
    expansionError.set(null);
    if (activeDiffController !== null) {
      activeDiffController.abort();
      activeDiffController = null;
    }
  };

  const clearSelectedDiff = () => {
    abortActiveDiffRequest();
    selectedKey.set(null);
    reviewWindow.set(null);
    diff.set(null);
    diffLoadedKey.set(null);
    checkpointTurnDiff.set(null);
    checkpointRepositoryKey.set(null);
    diffError.set(null);
    resetCommentTarget();
    diffGeneration += 1;
    diffLoading.set(false);
  };

  const resetCommits = () => {
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    commitsGeneration += 1;
    commits.set([]);
    commitsLoading.set(false);
    commitsError.set(null);
    commitsTruncated.set(false);
    selectedCommitSha.set(null);
  };

  const loadBranchBaseRefs = async () => {
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const mine = ++branchBaseRefsGeneration;
    branchBaseRefsLoading.set(true);
    try {
      const snapshot = await props.registry.listVcsBranches(env, tid, undefined, {
        refKind: "all",
        limit: 500,
      });
      if (
        mine !== branchBaseRefsGeneration ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      branchBaseRefs.set(snapshot);
    } catch {
      // Automatic base comparison remains usable when ref listing fails.
    } finally {
      if (mine === branchBaseRefsGeneration) branchBaseRefsLoading.set(false);
    }
  };

  const loadScopedDiff = async (
    scope: GitDiffScope,
    options?: {
      path?: string;
      staged?: boolean;
      targetRef?: string;
      baseRef?: string;
      provisionalBranch?: boolean;
    },
    page?: { window: ReviewFileWindow; start: number; previous: number[] },
  ) => {
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const requestKey = buildDiffRequestKey(scope, {
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.staged !== undefined ? { staged: options.staged } : {}),
      ...(options?.targetRef !== undefined ? { targetRef: options.targetRef } : {}),
      ...(options?.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
      ...(scope === "checkpoint" ? { checkpointSegment: "refs" as const } : {}),
    });
    const allFiles = isFileListScope(scope) && options?.path === undefined;
    const trackedFirst = allFiles && scope !== "staged" && !page;
    const deferred = allFiles || scope === "commit" || scope === "branch_base";
    const prior = untracked(() => reviewWindow());
    if (page && (prior !== page.window || page.window.key !== requestKey)) return;
    if (prior?.key !== requestKey) reviewWindow.set(null);
    abortActiveDiffRequest();
    const mine = ++diffGeneration;
    const controller = new AbortController();
    activeDiffController = controller;
    const keyBox =
      requestKey !== null
        ? {
            key: requestKey,
            originalKey: requestKey,
            provisionalBranch: options?.provisionalBranch === true,
          }
        : null;
    activeDiffKeyBox = keyBox;
    diff.set(null);
    diffLoadedKey.set(null);
    diffError.set(null);
    abortSourceOpen();
    resetCommentTarget();
    diffLoading.set(true);
    try {
      let patch = page?.window.metadata ?? await props.registry.fetchVcsDiff(
        env,
        tid,
        options?.path ?? "",
        options?.staged ?? false,
        controller.signal,
        {
          scope,
          metadataOnly: deferred,
          trackedOnly: trackedFirst,
          includeFileFingerprints: deferred,
          ...(options?.targetRef !== undefined ? { targetRef: options.targetRef } : {}),
          ...(options?.baseRef !== undefined ? { baseRef: options.baseRef } : {}),
          ignoreWhitespace: ignoreWhitespace(),
        },
      );
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid ||
        keyBox === null ||
        expectedDiffKey() !== keyBox.key
      ) {
        return;
      }
      if (deferred) {
        const metadata = patch;
        const priorPath = prior?.key === keyBox.key ? prior.metadata.files?.[prior.start]?.path : undefined;
        const start = page?.start ?? (priorPath ? Math.max(0, metadata.files?.findIndex(f => f.path === priorPath) ?? 0) : 0);
        const result = await readReviewWindow(props.registry, env, tid, metadata, start, controller.signal, patchCache);
        if (mine !== diffGeneration || controller.signal.aborted || !mounted ||
            environmentId() !== env || threadId() !== tid || expectedDiffKey() !== keyBox.key) return;
        patch = result.snapshot;
        reviewWindow.set({ key: keyBox.key, metadata, start, end: result.end, previous: page?.previous ?? [] });
        if (trackedFirst && metadata.incomplete) {
          completingReview.set(true);
          if (result.end > start) {
            diff.set(patch);
            diffLoadedKey.set(keyBox.key);
            loadedWorkingDiffRepo.set(
              scope === "working" && selectedKey() === allFilesKey
                ? repoScopeKeyForThread(env, tid)
                : null,
            );
            diffLoading.set(false);
          }
          const current = () => mine === diffGeneration && !controller.signal.aborted && mounted &&
            environmentId() === env && threadId() === tid && expectedDiffKey() === keyBox.key;
          const response = await props.registry.fetchVcsDiff(env, tid, "", false, controller.signal, {
            scope, metadataOnly: true, includeFileFingerprints: true,
            completionToken: metadata.completionToken, completionDelta: true,
            ignoreWhitespace: metadata.ignoreWhitespace,
          });
          if (!current()) return;
          const full = completeReviewMetadata(metadata, response);
          if (response.completionMode === "unchanged" && result.end > start) {
            reviewWindow.set({ key: keyBox.key, metadata: full, start, end: result.end, previous: [] });
            return;
          }
          const fullStart = priorPath ? Math.max(0, full.files?.findIndex(f => f.path === priorPath) ?? 0) : 0;
          const replacement = await readReviewWindow(props.registry, env, tid, full, fullStart, controller.signal, patchCache);
          if (!current()) return;
          patch = replacement.snapshot;
          reviewWindow.set({ key: keyBox.key, metadata: full, start: fullStart, end: replacement.end, previous: [] });
        }
      }
      if (scope === "branch_base") {
        const snapshot = page?.window.metadata ?? reviewWindow()?.metadata ?? patch;
        detectedBaseRef.set(
          typeof snapshot.baseRef === "string" && snapshot.baseRef !== ""
            ? snapshot.baseRef
            : null,
        );
      }
      diff.set(patch);
      diffLoadedKey.set(keyBox.key);
      loadedWorkingDiffRepo.set(
        scope === "working" && selectedKey() === allFilesKey
          ? repoScopeKeyForThread(env, tid)
          : null,
      );
    } catch (fetchError) {
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      diffError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeDiffController === controller) {
        activeDiffController = null;
        activeDiffKeyBox = null;
      }
      if (mine === diffGeneration) {
        completingReview.set(false);
        diffLoading.set(false);
      }
    }
  };

  const visibleWindow = computed(() => {
    const w = reviewWindow();
    return w?.key === expectedDiffKey() && (w?.metadata.files?.length ?? 0) > 1 ? w : null;
  });
  const windowItems = computed(() => (visibleWindow()?.metadata.files ?? []).map((file, index) => ({
    value: String(index),
    title: file.path + (file.binary ? " · binary" : `  +${file.additions} −${file.deletions}`),
  })));
  const moveWindow = (start: number, back = false) => {
    const w = visibleWindow();
    if (!w || diffLoading() || completingReview() || start < 0 || start >= windowItems().length || w.start === start) return;
    const previous = back ? w.previous.slice(0, -1) : [...w.previous.slice(-63), w.start];
    const options = w.metadata.scope === "commit"
      ? { targetRef: w.metadata.targetRef }
      : w.metadata.scope === "branch_base" ? { baseRef: branchBaseRef() ?? undefined } : undefined;
    void loadScopedDiff(w.metadata.scope, options, { window: w, start, previous });
  };

  const loadCheckpointTurnDiff = async (
    mode: "full_thread" | "turn_range",
    range?: { fromTurnCount: number; toTurnCount: number },
  ) => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const fromTurnCount =
      mode === "turn_range" ? (range?.fromTurnCount ?? checkpointFromTurn()) : null;
    const toTurnCount =
      mode === "turn_range" ? (range?.toTurnCount ?? checkpointToTurn()) : null;
    const requestKey = buildDiffRequestKey("checkpoint", {
      checkpointSegment: mode,
      ...(mode === "turn_range"
        ? {
            fromTurnCount: fromTurnCount ?? 0,
            toTurnCount: toTurnCount ?? 0,
          }
        : {}),
    });
    abortActiveDiffRequest();
    const mine = ++diffGeneration;
    const controller = new AbortController();
    activeDiffController = controller;
    diff.set(null);
    diffLoadedKey.set(null);
    diffError.set(null);
    abortSourceOpen();
    resetCommentTarget();
    diffLoading.set(true);
    try {
      const turnDiff = await props.registry.fetchCheckpointTurnDiff(
        env,
        tid,
        mode === "full_thread"
          ? { fullThread: true, ignoreWhitespace: ignoreWhitespace() }
          : {
              fromTurnCount: fromTurnCount ?? 0,
              toTurnCount: toTurnCount ?? 0,
              ignoreWhitespace: ignoreWhitespace(),
            },
        controller.signal,
      );
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid ||
        requestKey === null ||
        expectedDiffKey() !== requestKey
      ) {
        return;
      }
      checkpointTurnDiff.set(turnDiff);
      checkpointRepositoryKey.set(
        reconcileCheckpointRepositoryKey(
          turnDiff,
          checkpointRepositoryKey(),
          checkpointRootFolderName(status()?.rootPath ?? null),
        ),
      );
      diff.set({
        scope: "checkpoint",
        staged: false,
        ignoreWhitespace: ignoreWhitespace(),
        patch: turnDiff.diff,
        truncated: turnDiff.truncated,
        binary: false,
      });
      diffLoadedKey.set(requestKey);
    } catch (fetchError) {
      if (
        mine !== diffGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      checkpointTurnDiff.set(null);
      checkpointRepositoryKey.set(null);
      diffError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeDiffController === controller) activeDiffController = null;
      if (mine === diffGeneration) diffLoading.set(false);
    }
  };

  const reloadActiveDiff = () => {
    const scope = diffScope();
    if (isFileListScope(scope)) {
      if (visibleRows().length === 0) {
        abortActiveDiffRequest();
        reviewWindow.set(null);
        diff.set(null);
        diffLoadedKey.set(null);
        diffError.set(null);
        diffLoading.set(false);
        return;
      }
      if (selectedKey() !== allFilesKey) {
        selectedKey.set(allFilesKey);
      }
      void loadScopedDiff(scope);
      return;
    }
    if (scope === "branch_base") {
      const base = branchBaseRef();
      void loadScopedDiff("branch_base", base !== null ? { baseRef: base } : undefined);
      return;
    }
    if (scope === "commit") {
      const sha = selectedCommitSha();
      if (sha !== null) {
        void loadScopedDiff("commit", { targetRef: sha });
      }
      return;
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      if (capturedCheckpoints().length > 0) {
        void loadCheckpointTurnDiff("full_thread");
      }
      return;
    }
    if (mode === "turn_range") {
      if (capturedCheckpoints().length > 0) {
        void loadCheckpointTurnDiff("turn_range", {
          fromTurnCount: checkpointFromTurn(),
          toTurnCount: checkpointToTurn(),
        });
      }
      return;
    }
    const cpRef = selectedCheckpointRef();
    if (cpRef !== null) {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: cpRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== cpRef
          ? { baseRef: compare }
          : {}),
      });
    }
  };

  const loadCommits = async (reloadDiff: boolean) => {
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    const mine = ++commitsGeneration;
    const controller = new AbortController();
    activeCommitsController = controller;
    commitsLoading.set(true);
    commitsError.set(null);
    try {
      const snapshot = await props.registry.listVcsCommits(
        env,
        tid,
        REVIEW_COMMITS_LIMIT + 1,
        controller.signal,
      );
      if (
        mine !== commitsGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      const truncated = snapshot.commits.length > REVIEW_COMMITS_LIMIT;
      const visibleCommits = truncated
        ? snapshot.commits.slice(0, REVIEW_COMMITS_LIMIT)
        : snapshot.commits;
      commitsTruncated.set(truncated);
      commits.set(visibleCommits);
      const currentSha = selectedCommitSha();
      const stillValid =
        currentSha !== null &&
        visibleCommits.some((entry) => entry.sha === currentSha);
      const nextSha = stillValid ? currentSha : (visibleCommits[0]?.sha ?? null);
      selectedCommitSha.set(nextSha);
      if (diffScope() === "commit") {
        if (nextSha !== null && (reloadDiff || nextSha !== currentSha)) {
          void loadScopedDiff("commit", { targetRef: nextSha });
        } else if (nextSha === null) {
          abortActiveDiffRequest();
          diff.set(null);
          diffLoadedKey.set(null);
          diffError.set(null);
          diffGeneration += 1;
          diffLoading.set(false);
        }
      }
    } catch (fetchError) {
      if (
        mine !== commitsGeneration ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return;
      }
      commitsError.set(sanitizeGitMessage(describeError(fetchError)));
    } finally {
      if (activeCommitsController === controller) activeCommitsController = null;
      if (mine === commitsGeneration) commitsLoading.set(false);
    }
  };

  const setScope = (next: GitDiffScope) => {
    if (diffScope() === next) return;
    diffScope.set(next);
    expandedPaths.set(new Set());
    fileTreeFilterQuery.set("");
    collapsedTreeDirs.set(new Set());
    selectedTreeId.set(null);
    resetCommentTarget();
    diffError.set(null);

    if (isFileListScope(next)) {
      selectedKey.set(allFilesKey);
      const nextRows =
        next === "staged"
          ? stagedRows()
          : next === "unstaged"
            ? unstagedRows()
            : rows();
      if (nextRows.length === 0) {
        abortActiveDiffRequest();
        reviewWindow.set(null);
        diff.set(null);
        diffLoadedKey.set(null);
        diffLoading.set(false);
        return;
      }
      void loadScopedDiff(next);
      return;
    }

    if (next === "branch_base") {
      void loadBranchBaseRefs();
      const base = branchBaseRef();
      void loadScopedDiff("branch_base", base !== null ? { baseRef: base } : undefined);
      return;
    }

    if (next === "commit") {
      if (commits().length > 0) {
        const nextSha = selectedCommitSha() ?? commits()[0]?.sha ?? null;
        selectedCommitSha.set(nextSha);
        if (nextSha !== null) {
          void loadScopedDiff("commit", { targetRef: nextSha });
        }
      }
      void loadCommits(commits().length === 0);
      return;
    }

    const available = capturedCheckpoints();
    const currentRef = selectedCheckpointRef();
    const stillValid =
      currentRef !== null && available.some((entry) => entry.gitRef === currentRef);
    const nextRef = stillValid ? currentRef : (available[0]?.gitRef ?? null);
    selectedCheckpointRef.set(nextRef);
    if (checkpointCompareRef() === nextRef) {
      checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
    }
    const count = lastCheckpointTurn();
    if (checkpointToTurn() === 0 || checkpointToTurn() > count) {
      checkpointToTurn.set(count);
    }
    if (checkpointFromTurn() > checkpointToTurn()) {
      checkpointFromTurn.set(0);
    }
    if (available.length === 0) {
      diff.set(null);
      diffLoadedKey.set(null);
      checkpointTurnDiff.set(null);
      checkpointRepositoryKey.set(null);
      return;
    }
    const mode = checkpointMode();
    if (mode === "full_thread") {
      void loadCheckpointTurnDiff("full_thread");
    } else if (mode === "turn_range") {
      void loadCheckpointTurnDiff("turn_range", {
        fromTurnCount: checkpointFromTurn(),
        toTurnCount: checkpointToTurn(),
      });
    } else if (nextRef !== null) {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: nextRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== nextRef
          ? { baseRef: compare }
          : {}),
      });
    } else {
      diff.set(null);
      diffLoadedKey.set(null);
    }
  };

  const setCheckpointMode = (next: CheckpointDiffMode) => {
    if (checkpointMode() === next) return;
    checkpointMode.set(next);
    diffError.set(null);
    if (diffScope() !== "checkpoint") return;
    const available = capturedCheckpoints();
    if (available.length === 0) {
      diff.set(null);
      diffLoadedKey.set(null);
      checkpointTurnDiff.set(null);
      checkpointRepositoryKey.set(null);
      return;
    }
    if (next === "full_thread") {
      void loadCheckpointTurnDiff("full_thread");
      return;
    }
    if (next === "turn_range") {
      const count = lastCheckpointTurn();
      const to = checkpointToTurn() === 0 || checkpointToTurn() > count ? count : checkpointToTurn();
      const from = checkpointFromTurn() > to ? 0 : checkpointFromTurn();
      checkpointFromTurn.set(from);
      checkpointToTurn.set(to);
      void loadCheckpointTurnDiff("turn_range", { fromTurnCount: from, toTurnCount: to });
      return;
    }
    const currentRef = selectedCheckpointRef() ?? available[0]?.gitRef ?? null;
    selectedCheckpointRef.set(currentRef);
    if (currentRef !== null) {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: currentRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== currentRef
          ? { baseRef: compare }
          : {}),
      });
    }
  };

  const selectCheckpointFromTurn = (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) return;
    checkpointFromTurn.set(parsed);
    let to = checkpointToTurn();
    if (parsed > to) {
      to = parsed;
      checkpointToTurn.set(to);
    }
    if (diffScope() === "checkpoint" && checkpointMode() === "turn_range") {
      void loadCheckpointTurnDiff("turn_range", { fromTurnCount: parsed, toTurnCount: to });
    }
  };

  const selectCheckpointToTurn = (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) return;
    checkpointToTurn.set(parsed);
    let from = checkpointFromTurn();
    if (from > parsed) {
      from = parsed;
      checkpointFromTurn.set(from);
    }
    if (diffScope() === "checkpoint" && checkpointMode() === "turn_range") {
      void loadCheckpointTurnDiff("turn_range", { fromTurnCount: from, toTurnCount: parsed });
    }
  };

  const toggleIgnoreWhitespace = () => {
    ignoreWhitespace.update((value) => !value);
    if (hasDiffSelection()) {
      reloadActiveDiff();
    }
  };

  const selectCommit = (sha: string) => {
    if (selectedCommitSha() === sha) return;
    if (!commits().some((entry) => entry.sha === sha)) return;
    selectedCommitSha.set(sha);
    if (diffScope() === "commit") {
      void loadScopedDiff("commit", { targetRef: sha });
    }
  };

  const selectBranchBaseRef = (value: string) => {
    const next = value === AUTOMATIC_BASE_REF_VALUE ? null : value;
    if (branchBaseRef() === next) return;
    branchBaseRef.set(next);
    if (diffScope() === "branch_base") {
      void loadScopedDiff("branch_base", next !== null ? { baseRef: next } : undefined);
    }
  };

  const selectCheckpoint = (gitRef: string) => {
    if (selectedCheckpointRef() === gitRef) return;
    selectedCheckpointRef.set(gitRef);
    if (checkpointCompareRef() === gitRef) {
      checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
    }
    if (diffScope() === "checkpoint") {
      const compare = checkpointCompareRef();
      void loadScopedDiff("checkpoint", {
        targetRef: gitRef,
        ...(compare !== WORKING_TREE_COMPARE_VALUE && compare !== gitRef
          ? { baseRef: compare }
          : {}),
      });
    }
  };

  const selectCheckpointCompare = (compareRef: string) => {
    if (checkpointCompareRef() === compareRef) return;
    checkpointCompareRef.set(compareRef);
    const target = selectedCheckpointRef();
    if (diffScope() === "checkpoint" && target !== null) {
      void loadScopedDiff("checkpoint", {
        targetRef: target,
        ...(compareRef !== WORKING_TREE_COMPARE_VALUE && compareRef !== target
          ? { baseRef: compareRef }
          : {}),
      });
    }
  };

  const selectCheckpointRepository = (value: string) => {
    const next = value === ALL_REPOSITORIES_KEY ? null : value;
    if (checkpointRepositoryKey() === next) return;
    if (
      next !== null &&
      !checkpointRepositoryView().repositorySections.some(
        (section) => section.key === next,
      )
    ) {
      return;
    }
    checkpointRepositoryKey.set(next);
    abortSourceOpen();
    resetCommentTarget();
    detachedDraft.set(null);
    diffError.set(null);
  };

  const refreshKeyOf = (env: string, tid: string) => `${env}\u0000${tid}`;

  function clearAutoRefreshTimer() {
    if (autoRefreshTimer !== null) {
      clearTimeout(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  function backgroundRefreshMutationBusy(): boolean {
    return gitActions.mutationBusy();
  }

  function ensureAutoRefreshScheduled(delay = CHANGES_AUTO_REFRESH_INTERVAL_MS) {
    if (!mounted || needsBoundProject() || receivingVcs || autoRefreshTimer !== null || activeRefresh !== null) return;
    if (!isChangesRefreshVisible(lifecycleState)) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const key = refreshKeyOf(env, tid);
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      if (!mounted || !isChangesRefreshVisible(lifecycleState)) return;
      const currentEnv = environmentId();
      const currentTid = threadId();
      if (currentEnv === null || currentTid === null) return;
      if (refreshKeyOf(currentEnv, currentTid) !== key) return;
      void refresh("background");
    }, Math.max(0, delay));
  }

  async function refresh(mode: ChangesRefreshMode = "manual", pushed?: VcsStatusSnapshot): Promise<boolean> {
    if (!mounted || needsBoundProject()) return false;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return false;
    if (
      mode === "background" &&
      !canStartBackgroundChangesRefresh({
        lifecycle: lifecycleState,
        refreshInFlight: activeRefresh !== null,
        mutationBusy: backgroundRefreshMutationBusy(),
      })
    ) {
      ensureAutoRefreshScheduled(CHANGES_AUTO_REFRESH_INTERVAL_MS);
      return false;
    }
    clearAutoRefreshTimer();
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
    }
    const mine = ++generation;
    const controller = new AbortController();
    const active = { mode, controller } as const;
    activeRefresh = active;
    if (mode === "manual") {
      loading.set(true);
      error.set(null);
    }
    const parallelDiffBox = untracked((): { provisionalBranch: boolean } | null => {
      if (mode !== "manual" || pushed) return null;
      const scope = diffScope();
      const provisionalBranch = currentBranchName() === null;
      if (isFileListScope(scope)) {
        if (selectedKey() !== allFilesKey) selectedKey.set(allFilesKey);
        void loadScopedDiff(scope, { provisionalBranch });
        return { provisionalBranch };
      }
      if (scope === "branch_base") {
        const base = branchBaseRef();
        void loadScopedDiff("branch_base", {
          ...(base !== null ? { baseRef: base } : {}),
          provisionalBranch,
        });
        return { provisionalBranch };
      }
      return null;
    });
    const startDiffInParallel = parallelDiffBox !== null;
    const provisionalDiffKey =
      parallelDiffBox?.provisionalBranch === true ? activeDiffKeyBox?.originalKey ?? null : null;
    let branchFetchError: string | null = null;
    const branchesPromise = pushed ? Promise.resolve(pushed.branches) : Promise.resolve()
      .then(() => props.registry.listVcsBranches(env, tid, controller.signal))
      .catch((fetchError) => {
        if (controller.signal.aborted) return null;
        const msg = describeError(fetchError);
        if (!isNotAGitRepoError(msg)) branchFetchError = msg;
        return null;
      });
    try {
      const [nextStatus, nextCheckpoints, nextBranches] = pushed
        ? [pushed.status, pushed.checkpoints, pushed.branches] as const
        : await Promise.all([
        props.registry.fetchVcsStatus(env, tid, controller.signal),
        props.registry.fetchCheckpoints(env, tid, controller.signal),
        branchesPromise,
      ]);
      if (
        mine !== generation ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return false;
      }
      // A mutation or rollback confirmation may have started after this poll.
      if (mode === "background" && backgroundRefreshMutationBusy()) return false;
      if (pushed) props.registry.observeVcsBranch(env, tid, nextStatus);
      lastRefreshCompletedAt = Date.now();
      if (isStatusNotRepo(nextStatus)) {
        if (startDiffInParallel) {
          abortActiveDiffRequest();
          diff.set(null);
          diffLoadedKey.set(null);
          diffLoading.set(false);
        }
        const hadRepo = status() !== null || !notAGitRepo();
        if (hadRepo) status.set(null);
        if (!notAGitRepo()) notAGitRepo.set(true);
        if (mode === "manual" || !sameCheckpoints(checkpoints(), nextCheckpoints)) {
          checkpoints.set(nextCheckpoints);
        }
        if (branches() !== null) branches.set(null);
        branchError.set(null);
        if (mode === "manual" || error() !== null) error.set(null);
        return true;
      }
      const wasNotAGitRepo = notAGitRepo();
      if (wasNotAGitRepo) notAGitRepo.set(false);
      const previousStatus = status();
      const branchHeadChanged =
        previousStatus !== null &&
        (previousStatus.branch !== nextStatus.branch ||
          previousStatus.headCommit !== nextStatus.headCommit);
      if (wasNotAGitRepo || !sameGitStatus(previousStatus, nextStatus)) {
        status.set(nextStatus);
      }
      if (provisionalDiffKey !== null && previousStatus === null) {
        const resolvedKey = expectedDiffKey();
        if (resolvedKey !== null && resolvedKey !== provisionalDiffKey) {
          if (activeDiffKeyBox?.key === provisionalDiffKey && activeDiffKeyBox.provisionalBranch) {
            activeDiffKeyBox.key = resolvedKey;
            activeDiffKeyBox.provisionalBranch = false;
          }
          const currentWindow = reviewWindow();
          if (currentWindow?.key === provisionalDiffKey) {
            reviewWindow.set({ ...currentWindow, key: resolvedKey });
          }
          if (diffLoadedKey() === provisionalDiffKey) {
            diffLoadedKey.set(resolvedKey);
          }
        }
      }
      const refsMoved = nextBranches?.refsRevision !== undefined &&
        nextBranches.refsRevision !== branches()?.refsRevision;
      const checkpointsChanged = !sameCheckpoints(checkpoints(), nextCheckpoints);
      if (mode === "manual" || checkpointsChanged) {
        checkpoints.set(nextCheckpoints);
      }
      if (mode === "manual") {
        branches.set(nextBranches);
        branchError.set(branchFetchError);
      } else if (
        nextBranches !== null &&
        (branches() === null || !sameGitBranches(branches(), nextBranches))
      ) {
        branches.set(nextBranches);
      }
      if (error() !== null) error.set(null);

      if (diffScope() === "commit") {
        if (mode === "manual") {
          void loadCommits(true);
        } else if (branchHeadChanged && !commitsLoading() && commits().length > 0) {
          resetCommits();
          clearSelectedDiff();
        }
      } else if (diffScope() === "branch_base") {
        if (mode === "manual") {
          void loadBranchBaseRefs();
          if (!startDiffInParallel) reloadActiveDiff();
        } else if (refsMoved) {
          void loadBranchBaseRefs();
        }
      } else if (diffScope() === "checkpoint") {
        const captured = nextCheckpoints.filter((entry) => entry.status === "captured");
        const currentRef = selectedCheckpointRef();
        const nextRef =
          currentRef !== null && captured.some((entry) => entry.gitRef === currentRef)
            ? currentRef
            : (captured[0]?.gitRef ?? null);
        if (nextRef !== currentRef) {
          selectedCheckpointRef.set(nextRef);
          if (mode === "background") clearSelectedDiff();
        }
        if (checkpointToTurn() > lastCheckpointTurn()) {
          checkpointToTurn.set(lastCheckpointTurn());
        }
        if (checkpointFromTurn() > checkpointToTurn()) {
          checkpointFromTurn.set(0);
        }
        if (mode === "manual" && captured.length > 0) {
          reloadActiveDiff();
        }
      } else if (mode === "manual") {
        if (!startDiffInParallel) {
          reloadActiveDiff();
        } else if (isFileListScope(diffScope()) && visibleRows().length === 0) {
          abortActiveDiffRequest();
          reviewWindow.set(null);
          diff.set(null);
          diffLoadedKey.set(null);
          diffError.set(null);
          diffLoading.set(false);
        }
      }

      if (mode === "background" && isFileListScope(diffScope())) {
        if (branchHeadChanged || !sameGitStatus(previousStatus, nextStatus)) {
          reloadActiveDiff();
        }
      }
      return true;
    } catch (fetchError) {
      if (
        mine !== generation ||
        controller.signal.aborted ||
        !mounted ||
        environmentId() !== env ||
        threadId() !== tid
      ) {
        return false;
      }
      if (mode === "manual") {
        const msg = describeError(fetchError);
        if (isNotAGitRepoError(msg)) {
          if (status() !== null) status.set(null);
          if (!notAGitRepo()) notAGitRepo.set(true);
          branches.set(null);
          branchError.set(null);
          error.set(null);
        } else {
          error.set(msg);
        }
      }
      return false;
    } finally {
      if (mine === generation) {
        if (activeRefresh === active) activeRefresh = null;
        if (mode === "manual") loading.set(false);
        if (mounted) ensureAutoRefreshScheduled(CHANGES_AUTO_REFRESH_INTERVAL_MS);
      }
    }
  }

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const unbound = needsBoundProject();
    clearAutoRefreshTimer();
    abortActiveDiffRequest();
    abortSourceOpen();
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    const nextRepoScopeKey = unbound ? null : repoScopeKeyForThread(env, tid);
    const sameWorkingRepo =
      !unbound &&
      nextRepoScopeKey !== null &&
      lastRepoScopeKey !== null &&
      nextRepoScopeKey === lastRepoScopeKey &&
      untracked(diffScope) === "working" &&
      untracked(status) !== null;
    lastRepoScopeKey = nextRepoScopeKey;
    pendingSwitchSnapshot = null;
    switchSettling = !unbound && env !== null && tid !== null;
    lastRefreshCompletedAt = 0;
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    branchBaseRefsGeneration += 1;
    const resetReviewSignals = review.resetForThreadSwitch(env, tid);
    batch(() => {
      if (!sameWorkingRepo) {
        if (untracked(status) !== null) status.set(null);
        if (untracked(notAGitRepo)) notAGitRepo.set(false);
        if (untracked(branches) !== null) branches.set(null);
        if (untracked(commits).length > 0) commits.set([]);
        if (untracked(commitsTruncated)) commitsTruncated.set(false);
        if (untracked(diff) !== null) diff.set(null);
        if (untracked(diffLoadedKey) !== null) diffLoadedKey.set(null);
        if (untracked(loadedWorkingDiffRepo) !== null) loadedWorkingDiffRepo.set(null);
        if (untracked(detectedBaseRef) !== null) detectedBaseRef.set(null);
      } else if (
        untracked(selectedKey) === allFilesKey &&
        untracked(diff) !== null &&
        untracked(diffLoadedKey) !== null
      ) {
        // Re-key the cached working-tree diff onto the new thread in the same
        // repo so diffIsCurrent() stays true and changesModel() does not
        // recompute 2,000+ entries synchronously during the click frame.
        const nextWorkingKey = untracked(() => buildDiffRequestKey("working", {}));
        if (nextWorkingKey !== null && untracked(diffLoadedKey) !== nextWorkingKey) {
          diffLoadedKey.set(nextWorkingKey);
        }
        if (untracked(loadedWorkingDiffRepo) !== nextRepoScopeKey) {
          loadedWorkingDiffRepo.set(nextRepoScopeKey);
        }
      }
      if (untracked(checkpoints).length > 0) checkpoints.set([]);
      if (untracked(loading)) loading.set(false);
      if (untracked(error) !== null) error.set(null);
      if (untracked(actionError) !== null) actionError.set(null);
      if (untracked(diffScope) !== "working") diffScope.set("working");
      if (untracked(commitsLoading)) commitsLoading.set(false);
      if (untracked(commitsError) !== null) commitsError.set(null);
      if (untracked(selectedCommitSha) !== null) selectedCommitSha.set(null);
      if (untracked(branchBaseRef) !== null) branchBaseRef.set(null);
      if (untracked(branchBaseRefs) !== null) branchBaseRefs.set(null);
      if (untracked(branchBaseRefsLoading)) branchBaseRefsLoading.set(false);
      if (untracked(checkpointMode) !== "full_thread") checkpointMode.set("full_thread");
      if (untracked(checkpointFromTurn) !== 0) checkpointFromTurn.set(0);
      if (untracked(checkpointToTurn) !== 0) checkpointToTurn.set(0);
      if (untracked(selectedCheckpointRef) !== null) selectedCheckpointRef.set(null);
      if (untracked(checkpointCompareRef) !== WORKING_TREE_COMPARE_VALUE) {
        checkpointCompareRef.set(WORKING_TREE_COMPARE_VALUE);
      }
      if (untracked(checkpointTurnDiff) !== null) checkpointTurnDiff.set(null);
      if (untracked(checkpointRepositoryKey) !== null) checkpointRepositoryKey.set(null);
      if (untracked(hideTestFiles)) hideTestFiles.set(false);
      if (untracked(expandedPaths).size > 0) expandedPaths.set(new Set());
      if (untracked(fileTreeOpen)) fileTreeOpen.set(false);
      if (untracked(fileTreeFilterQuery) !== "") fileTreeFilterQuery.set("");
      if (untracked(collapsedTreeDirs).size > 0) collapsedTreeDirs.set(new Set());
      if (untracked(selectedTreeId) !== null) selectedTreeId.set(null);
      if (untracked(gitDrawerOpen)) gitDrawerOpen.set(false);
      if (untracked(selectedKey) !== allFilesKey) selectedKey.set(allFilesKey);
      if (untracked(reviewWindow) !== null) reviewWindow.set(null);
      if (untracked(diffError) !== null) diffError.set(null);
      if (untracked(diffLoading)) diffLoading.set(false);
      gitActions.resetForThreadSwitch();
      resetReviewSignals();
    });
    gitActions.bumpGenerations();
    patchCache.clear();
    if (env !== null && tid !== null && !unbound) {
      const switchGen = generation;
      review.hydrateForThread(env, tid);
      // Defer the thread-switch VCS refresh slightly so Timeline and Sidebar
      // paint first without competing with a large repository diff rebuild.
      const switchRefreshTimer = setTimeout(() => {
        switchSettling = false;
        const buffered = pendingSwitchSnapshot;
        pendingSwitchSnapshot = null;
        if (
          !mounted ||
          generation !== switchGen ||
          environmentId() !== env ||
          threadId() !== tid
        ) {
          return;
        }
        if (buffered !== null) {
          void refresh("background", buffered);
        } else {
          void refresh(sameWorkingRepo ? "background" : "manual");
        }
      }, CHANGES_THREAD_SWITCH_REFRESH_DELAY_MS);
      cleanup(() => {
        clearTimeout(switchRefreshTimer);
      });
    }
  });

  review.bindSubscriptionEffect();

  cleanup(() => {
    mounted = false;
    clearAutoRefreshTimer();
    abortActiveDiffRequest();
    if (activeCommitsController !== null) {
      activeCommitsController.abort();
      activeCommitsController = null;
    }
    generation += 1;
    diffGeneration += 1;
    commitsGeneration += 1;
    branchBaseRefsGeneration += 1;
    gitActions.dispose();
    review.dispose();
    if (activeRefresh !== null) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
  });

  gitActions.bindEffects();

  review.bindContextEffects();

  // Resubscribe after foreground mutations and confirmation dialogs so the
  // first snapshot cannot overwrite a newer manual read with pre-action state.
  effect(() => {
    const current = store();
    const tid = threadId();
    const env = environmentId();
    if (!current || !tid || !env || needsBoundProject() || !isChangesRefreshVisible(lifecycle()) ||
        loading() || backgroundRefreshMutationBusy()) return;
    const release = untracked(() => current.vcsStatusStreams.watch(tid, snapshot => {
      if (!mounted || tid !== threadId() || env !== environmentId() || store() !== current) return;
      if (!snapshot) {
        receivingVcs = false;
        ensureAutoRefreshScheduled();
        return;
      }
      if (loading() || backgroundRefreshMutationBusy() || !isChangesRefreshVisible(lifecycleState)) return;
      receivingVcs = true;
      clearAutoRefreshTimer();
      if (switchSettling) {
        pendingSwitchSnapshot = snapshot;
        return;
      }
      if (activeRefresh?.mode === "background") {
        generation += 1;
        activeRefresh.controller.abort();
        activeRefresh = null;
      }
      void refresh("background", snapshot);
    }));
    return () => {
      receivingVcs = false;
      release();
      untracked(() => ensureAutoRefreshScheduled());
    };
  });

  // Keep HTTP recovery active until the first snapshot and during disconnects.
  effect(() => {
    const state = lifecycle();
    const wasHidden = lifecycleState === "background";
    lifecycleState = state;
    if (state === "background") {
      untracked(() => {
        clearAutoRefreshTimer();
        if (activeRefresh !== null && activeRefresh.mode === "background") {
          generation += 1;
          activeRefresh.controller.abort();
          activeRefresh = null;
        }
      });
      return;
    }
    if (!wasHidden) return;
    untracked(() => {
      if (!mounted) return;
      const env = environmentId();
      const tid = threadId();
      if (env === null || tid === null || needsBoundProject()) return;
      const delay = nextChangesAutoRefreshDelay({
        now: Date.now(),
        lastCompletedAt: lastRefreshCompletedAt,
        intervalMs: CHANGES_AUTO_REFRESH_INTERVAL_MS,
      });
      if (delay === 0 && activeRefresh === null) {
        clearAutoRefreshTimer();
        void refresh("background");
      } else {
        ensureAutoRefreshScheduled(delay);
      }
    });
  });

  effect(() => {
    const count = status()?.entries.length ?? 0;
    props.onChangedFileCount?.(count);
  });

  const selectFile = async (row: VcsEntryRow) => {
    const scope = diffScope();
    if (!isFileListScope(scope)) return;
    confirmDiscardKey.set(null);
    selectedKey.set(row.key);
    await loadScopedDiff(scope, { path: row.path, staged: row.staged });
  };

  review.bindEscapeEffect();

  const renderDiffAnnotation = (value: DiffAnnotation) => {
    if (value.id === DRAFT_ANNOTATION_ID) {
      return (
        <ReviewComposer
          target={commentTarget}
          draft={commentDraft}
          autoFocus={composerAutoFocus}
          focusRequest={composerFocusRequest}
          onDraftChange={changeCommentDraft}
          onCancel={cancelComment}
          onSubmit={() => addAnnotation(false)}
          onQuote={() => addAnnotation(true)}
          onOpenSource={openComposerSource}
        />
      );
    }
    const entry = resolvedAnnotationById().get(value.id);
    if (!entry) return <View />;
    return <ReviewAnnotationCard entry={entry} review={review} />;
  };

  const renderTreeItem = (entry: TreeEntry) => {
    const isFile = entry.id.startsWith("file:");
    const filePath = isFile ? entry.id.slice("file:".length) : null;
    const fileMeta = filePath !== null ? diffEntriesByPath().get(filePath) : undefined;
    const statusMeta = fileMeta ? formatDiffFileStatus(fileMeta.status) : null;
    const isDirCollapsed = !isFile && collapsedTreeDirs().has(entry.id);
    const indentPx = entry.depth * 12;

    return (
      <View
        testID={filePath !== null ? `vcs-tree-file-${filePath}` : undefined}
        style={{ paddingLeft: 6 + indentPx }}
        class="h-7 w-full flex-row items-center gap-1.5 pr-2"
      >
        <If
          when={isFile}
          else={
            <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <UiIcon
                name={isDirCollapsed ? "chevronRight" : "chevronDown"}
                class="size-3 shrink-0 tint-muted-foreground/70"
              />
              <UiIcon
                name={isDirCollapsed ? "folder" : "folderOpen"}
                class="size-3.5 shrink-0 tint-muted-foreground"
              />
              <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {entry.label}
              </Text>
            </View>
          }
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <If when={statusMeta !== null}>
              <UiBadge label={statusMeta!.badge} tone={statusMeta!.tone} mono />
            </If>
            <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
              {entry.label}
            </Text>
            <If when={fileMeta !== undefined}>
              <View class="shrink-0 flex-row items-center gap-1">
                <If when={fileMeta!.additions > 0}>
                  <Text class="font-mono text-[10px] tabular-nums text-emerald-600 dark:text-emerald-400">
                    {`+${fileMeta!.additions}`}
                  </Text>
                </If>
                <If when={fileMeta!.deletions > 0}>
                  <Text class="font-mono text-[10px] tabular-nums text-rose-600 dark:text-rose-400">
                    {`-${fileMeta!.deletions}`}
                  </Text>
                </If>
              </View>
            </If>
          </View>
        </If>
      </View>
    );
  };

  const showWindowPagination = computed(() => {
    const w = visibleWindow();
    if (w === null) return false;
    return w.end - w.start < windowItems().length;
  });

  const emptyChangesDescription = computed(() => {
    const scope = diffScope();
    if (scope === "staged") return "No staged changes.";
    if (scope === "unstaged") return "No unstaged changes.";
    if (scope === "working") return "No uncommitted changes.";
    if (scope === "commit") {
      return selectedCommitSha() === null
        ? "Select a commit to inspect its diff."
        : "No changes in this commit.";
    }
    if (scope === "checkpoint") {
      return capturedCheckpoints().length === 0
        ? "No captured checkpoints available to diff."
        : "No net changes in this selection.";
    }
    return "No changes compared to base branch.";
  });

  return (
    <View class="h-full min-h-0 flex-col bg-background">
      <If when={needsBoundProject()}>
        <View
          class="flex-1 min-h-0 items-center justify-center px-6 py-8"
          testID="vcs-topic-unbound-empty"
        >
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="gitBranch" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="Bind a project to this Topic" class="text-sm font-medium" />
              <EmptyDescription
                description="Bind a project to this Topic to inspect workspace changes and diffs."
                class="text-xs"
              />
            </EmptyHeader>
            <If when={props.onOpenTopicOverview !== undefined}>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open Overview"
                  onPress={() => props.onOpenTopicOverview?.()}
                  testID="vcs-topic-unbound-open-overview"
                  class="h-7 px-3 text-xs"
                />
              </EmptyContent>
            </If>
          </Empty>
        </View>
      </If>

      <If when={!needsBoundProject() && notAGitRepo()}>
        <View
          class="flex-1 min-h-0 items-center justify-center px-6 py-8"
          testID="vcs-not-a-repo"
        >
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="gitBranch" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="Not a Git repository" class="text-sm font-medium" />
              <EmptyDescription
                description="Initialize Git in this workspace to track changes, inspect diffs, and commit work."
                class="text-xs"
              />
            </EmptyHeader>
            <EmptyContent>
              <Button
                size="sm"
                variant="default"
                label={gitOpBusy() === "init" ? "Initializing…" : "Initialize Git repository"}
                disabled={gitOpBusy() !== null}
                onPress={() => void handleGitInit()}
                testID="vcs-init-repo"
                class="h-7 px-3 text-xs"
              >
                <If when={gitOpBusy() === "init"}>
                  <Spinner class="size-3" />
                </If>
              </Button>
              <If when={gitOpFeedback() !== null}>
                <View class="w-full" style={{ maxWidth: 320 }} testID="vcs-git-op-feedback">
                  <UiErrorBanner
                    tone={gitOpFeedback()?.tone}
                    message={gitOpFeedback()?.message}
                  />
                </View>
              </If>
            </EmptyContent>
          </Empty>
        </View>
      </If>

      <If when={!needsBoundProject() && !notAGitRepo()}>
        {/* T3 DiffPanel single-row top bar */}
        <View
          class="shrink-0 h-10 border-b border-border/60 px-3 flex-row items-center justify-between gap-2"
          testID="vcs-diff-toolbar"
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <CompactSelect
              items={[...DIFF_SCOPE_ITEMS]}
              value={diffScope()}
              size="xs"
              onValueChange={({ value }) => {
                if (value !== null) setScope(value as GitDiffScope);
              }}
              accessibilityLabel="Diff scope"
              testID="vcs-scope-select"
              class="min-w-[96px] max-w-[132px]"
            />
            <If when={diffScope() === "branch_base"}>
              <View
                class="min-w-0 flex-1 flex-row items-center gap-1.5"
                testID="vcs-base-ref-row"
              >
                <If when={currentBranch() !== null}>
                  <Text class="min-w-0 max-w-[100px] truncate font-mono text-xs text-muted-foreground">
                    {currentBranch() ?? ""}
                  </Text>
                  <Text class="shrink-0 text-xs text-muted-foreground/60">→</Text>
                </If>
                <CompactSelect
                  items={[...branchBaseRefItems()]}
                  value={branchBaseRef() ?? AUTOMATIC_BASE_REF_VALUE}
                  size="xs"
                  onValueChange={({ value }) => {
                    if (value !== null) selectBranchBaseRef(value);
                  }}
                  disabled={
                    branchBaseRefsLoading() && branchBaseRefItems().length <= 1
                  }
                  accessibilityLabel={`Base reference: ${branchBaseRef() ?? "Automatic"}`}
                  testID="vcs-base-ref-select"
                  class="min-w-[84px] max-w-[140px] font-mono"
                />
                <If when={diffBaseRef() !== null && branchBaseRef() === null}>
                  <Text
                    testID="vcs-base-ref-detected"
                    class="shrink-0 font-mono text-[11px] text-muted-foreground/75"
                  >
                    {diffBaseRef() ?? ""}
                  </Text>
                </If>
              </View>
            </If>
            <If when={diffScope() !== "branch_base" && changesModel().allEntries.length > 0}>
              <Text
                testID="vcs-file-count"
                class="shrink-0 text-xs text-muted-foreground tabular-nums"
              >
                {`${changesModel().visibleEntries.length} ${changesModel().visibleEntries.length === 1 ? "file" : "files"}`}
              </Text>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1">
            <If when={showDiffStats()}>
              <View
                testID="vcs-diff-stats"
                accessibilityLabel={`${diffStats().additions} additions, ${diffStats().deletions} deletions`}
                class="mr-1 shrink-0 flex-row items-center gap-1.5"
              >
                <Text class="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
                  {`+${diffStats().additions}`}
                </Text>
                <Text class="font-mono text-xs tabular-nums text-rose-600 dark:text-rose-400">
                  {`-${diffStats().deletions}`}
                </Text>
              </View>
            </If>

            <UiTooltip
              text={loading() || diffLoading() ? "Refreshing diff…" : "Refresh diff"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="refresh"
                  iconMotion={loading() || diffLoading() ? "spin" : undefined}
                  size="xs"
                  accessibilityLabel={loading() ? "Refreshing changes" : "Refresh changes"}
                  disabled={loading()}
                  onPress={() => void refresh()}
                  testID="vcs-refresh"
                />
              }
            />

            <If when={changesModel().visibleEntries.length > 0}>
              <UiTooltip
                text={allDiffFilesCollapsed() ? "Expand all files" : "Collapse all files"}
                side="bottom"
                trigger={
                  <UiIconButton
                    icon={allDiffFilesCollapsed() ? "chevronsUpDown" : "chevronsDownUp"}
                    size="xs"
                    accessibilityLabel={
                      allDiffFilesCollapsed() ? "Expand all files" : "Collapse all files"
                    }
                    onPress={toggleAllDiffFiles}
                    testID="vcs-toggle-all-files"
                  />
                }
              />
            </If>

            {/* T3 Stacked | Split segmented toggle */}
            <View class={COMPACT_SEGMENT_TRACK_CLASS}>
              <UiTooltip
                text="Stacked diff view"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="rows3"
                    size="xs"
                    segment
                    active={!splitView()}
                    accessibilityLabel="Stacked diff view"
                    onPress={() => splitView.set(false)}
                    testID="diff-layout-unified"
                  />
                }
              />
              <UiTooltip
                text="Split diff view"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="columns"
                    size="xs"
                    segment
                    active={splitView()}
                    accessibilityLabel="Split diff view"
                    onPress={() => splitView.set(true)}
                    testID="diff-split-toggle"
                  />
                }
              />
            </View>

            <UiTooltip
              text={effectiveWrapText() ? "Disable line wrapping" : "Enable line wrapping"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="wrapText"
                  size="xs"
                  active={effectiveWrapText()}
                  accessibilityLabel={
                    effectiveWrapText() ? "Disable line wrapping" : "Enable line wrapping"
                  }
                  onPress={() => {
                    if (splitView()) splitWrapText.update((value) => !value);
                    else wrapText.update((value) => !value);
                  }}
                  testID="vcs-wrap-toggle"
                />
              }
            />

            <UiTooltip
              text={ignoreWhitespace() ? "Show whitespace changes" : "Hide whitespace changes"}
              side="bottom"
              trigger={
                <UiIconButton
                  icon="pilcrow"
                  size="xs"
                  active={ignoreWhitespace()}
                  accessibilityLabel={
                    ignoreWhitespace() ? "Show whitespace changes" : "Hide whitespace changes"
                  }
                  onPress={toggleIgnoreWhitespace}
                  testID="diff-ignore-whitespace"
                />
              }
            />

            <If when={changesModel().testFileCount > 0}>
              <UiTooltip
                text={hideTestFiles() ? "Show test files" : "Hide test files"}
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="flaskConicalOff"
                    size="xs"
                    active={hideTestFiles()}
                    accessibilityLabel={hideTestFiles() ? "Show test files" : "Hide test files"}
                    onPress={() => hideTestFiles.update((v) => !v)}
                    testID="vcs-hide-tests-toggle"
                  />
                }
              />
            </If>

            <If when={changesModel().allEntries.length > 0}>
              <UiTooltip
                text={fileTreeOpen() ? "Hide file tree" : "Show file tree"}
                side="bottom"
                align="end"
                trigger={
                  <UiIconButton
                    icon="folderTree"
                    size="xs"
                    active={fileTreeOpen()}
                    accessibilityLabel={fileTreeOpen() ? "Hide file tree" : "Show file tree"}
                    onPress={() => fileTreeOpen.update((open) => !open)}
                    testID="vcs-tree-toggle"
                  />
                }
              />
            </If>

            <UiTooltip
              text={gitDrawerOpen() ? "Hide Git actions" : "Git branch, commit & checkpoints"}
              side="bottom"
              align="end"
              trigger={
                <UiIconButton
                  icon="gitBranch"
                  size="xs"
                  active={gitDrawerOpen()}
                  accessibilityLabel={
                    gitDrawerOpen() ? "Hide Git actions" : "Show Git actions"
                  }
                  onPress={() => gitDrawerOpen.update((open) => !open)}
                  testID="vcs-git-drawer-toggle"
                />
              }
            />
          </View>
        </View>

        {/* Optional Commit picker */}
        <If when={diffScope() === "commit"}>
          <View class="shrink-0 border-b border-border/60 px-3 py-1.5 gap-1">
            <View class="flex-row items-center gap-2">
              <Text class="shrink-0 text-xs text-muted-foreground">Commit</Text>
              <View class="flex-1 min-w-0">
                <CompactSelect
                  items={commitItems()}
                  value={selectedCommitSha()}
                  size="xs"
                  placeholder={
                    commitsLoading() && commitItems().length === 0
                      ? "Loading commits…"
                      : "No commits found"
                  }
                  onValueChange={({ value }) => {
                    if (value !== null) selectCommit(value);
                  }}
                  disabled={commitsLoading() || commitItems().length === 0}
                  accessibilityLabel="Select commit to diff"
                  testID="vcs-commit-select"
                  class="w-full font-mono"
                />
              </View>
            </View>
            <If when={commitsTruncated()}>
              <Text
                class="text-[11px] text-muted-foreground/70"
                testID="vcs-commits-truncated"
              >
                {`Showing the latest ${REVIEW_COMMITS_LIMIT} commits.`}
              </Text>
            </If>
            <If when={commitsError() !== null}>
              <UiErrorBanner message={commitsError()} />
            </If>
          </View>
        </If>

        {/* Optional Checkpoint controls */}
        <If when={diffScope() === "checkpoint"}>
          <View class="shrink-0 border-b border-border/60 px-3 py-1.5 gap-1.5">
            <Tabs
              value={checkpointMode()}
              onValueChange={({ value }) => {
                if (value === "full_thread" || value === "turn_range" || value === "refs") {
                  setCheckpointMode(value);
                }
              }}
            >
              <TabsList accessibilityLabel="Checkpoint diff mode" class={`${COMPACT_TABS_LIST_CLASS} self-start`}>
                <Each of={CHECKPOINT_MODE_ITEMS} key={(item) => item.value}>
                  {(item) => (
                    <TabsTrigger
                      value={item().value}
                      label={item().label}
                      testID={item().testID}
                      class={COMPACT_TABS_TRIGGER_CLASS}
                    />
                  )}
                </Each>
              </TabsList>
            </Tabs>
            <If
              when={
                checkpointMode() !== "refs" &&
                checkpointRepositoryView().selectorVisible
              }
            >
              <View
                class="flex-row items-center gap-1.5"
                testID="vcs-checkpoint-repository-row"
              >
                <Text class="shrink-0 text-xs text-muted-foreground">Repository</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={[...checkpointRepositoryOptions()]}
                    value={
                      checkpointRepositoryView().selectedKey ?? ALL_REPOSITORIES_KEY
                    }
                    size="xs"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpointRepository(value);
                    }}
                    accessibilityLabel={`Repository: ${checkpointRepositoryLabel()}`}
                    testID="vcs-checkpoint-repository-select"
                    class="w-full"
                  />
                </View>
              </View>
            </If>
            <If when={checkpointMode() === "full_thread"}>
              <Text class="text-xs text-muted-foreground" testID="checkpoint-full-thread-summary">
                {capturedCheckpoints().length === 0
                  ? "No captured checkpoints yet."
                  : `Showing full thread changes through turn ${checkpointTurnDiff()?.toTurnCount ?? lastCheckpointTurn()}.`}
              </Text>
            </If>
            <If when={checkpointMode() === "turn_range"}>
              <View class="flex-row items-center gap-1.5">
                <Text class="shrink-0 text-xs text-muted-foreground">From</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={checkpointTurnItems()}
                    value={String(checkpointFromTurn())}
                    size="xs"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpointFromTurn(value);
                    }}
                    disabled={checkpointTurns().length === 0}
                    accessibilityLabel="From turn ordinal"
                    testID="vcs-checkpoint-from-turn"
                    class="w-full font-mono"
                  />
                </View>
                <Text class="shrink-0 text-xs text-muted-foreground">To</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={checkpointTurnItems()}
                    value={String(checkpointToTurn())}
                    size="xs"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpointToTurn(value);
                    }}
                    disabled={checkpointTurns().length === 0}
                    accessibilityLabel="To turn ordinal"
                    testID="vcs-checkpoint-to-turn"
                    class="w-full font-mono"
                  />
                </View>
              </View>
            </If>
            <If when={checkpointMode() === "refs"}>
              <View class="flex-row items-center gap-1.5">
                <Text class="shrink-0 text-xs text-muted-foreground">Target</Text>
                <View class="flex-1 min-w-0">
                  <CompactSelect
                    items={checkpointItems()}
                    value={selectedCheckpointRef()}
                    size="xs"
                    placeholder="No captured checkpoints"
                    onValueChange={({ value }) => {
                      if (value !== null) selectCheckpoint(value);
                    }}
                    disabled={checkpointItems().length === 0}
                    accessibilityLabel="Select checkpoint to diff"
                    testID="vcs-checkpoint-select"
                    class="w-full font-mono"
                  />
                </View>
              </View>
              <If when={checkpointItems().length > 0}>
                <View class="flex-row items-center gap-1.5">
                  <Text class="shrink-0 text-xs text-muted-foreground">Compare</Text>
                  <View class="flex-1 min-w-0">
                    <CompactSelect
                      items={checkpointCompareItems()}
                      value={checkpointCompareRef()}
                      size="xs"
                      onValueChange={({ value }) => {
                        if (value !== null) selectCheckpointCompare(value);
                      }}
                      accessibilityLabel="Select checkpoint comparison target"
                      testID="vcs-checkpoint-compare-select"
                      class="w-full"
                    />
                  </View>
                </View>
              </If>
            </If>
          </View>
        </If>

        {/* Collapsible Git Actions & Commit Drawer (closed by default to match T3 DiffPanel) */}
        <If when={gitDrawerOpen()}>
          <View
            testID="vcs-git-drawer"
            class="shrink-0 border-b border-border/60 bg-muted/20"
          >
            <View
              class="h-9 border-b border-border/50 px-3 flex-row items-center gap-1.5"
              testID="vcs-branch-bar"
            >
              <UiIcon name="gitBranch" class="size-3.5 shrink-0 tint-muted-foreground" />
              <View testID="vcs-branch" class="min-w-0 flex-row items-center">
                <CompactSelect
                  items={branchItems()}
                  value={currentBranch()}
                  size="xs"
                  placeholder="detached"
                  onValueChange={({ value }) => {
                    if (value !== null) void switchBranch(value);
                  }}
                  disabled={branchBusy() || (loading() && currentBranch() === null)}
                  accessibilityLabel="Current git branch"
                  testID="vcs-branch-select"
                  class="min-w-[72px] max-w-[156px] font-mono"
                />
              </View>
              <Text
                testID="vcs-tracking"
                class="min-w-0 truncate text-[11px] font-mono text-muted-foreground/70"
                accessibilityLabel={status()?.hasUpstream
                  ? `${status()?.upstreamRef}: ${status()?.ahead} ahead, ${status()?.behind} behind`
                  : undefined}
              >
                {!status()?.branch ? "" : status()?.hasUpstream
                  ? `↑${status()?.ahead} ↓${status()?.behind}`
                  : (status()?.aheadOfDefaultCount ?? 0) > 0
                    ? `+${status()?.aheadOfDefaultCount} vs base`
                    : status()?.hasPrimaryRemote ? "No upstream" : "Local"}
              </Text>
              <View class="flex-1" />
              <HoverButton
                size="xs"
                variant="ghost"
                leading={
                  <If
                    when={gitOpBusy() === "pull"}
                    else={<UiIcon name="arrowDown" class="size-3 shrink-0 text-current" />}
                  >
                    <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-muted-foreground" />
                  </If>
                }
                label={gitOpBusy() === "pull" ? "Pulling…" : "Pull"}
                accessibilityLabel="Pull latest changes"
                disabled={gitOpBusy() !== null || status() === null}
                onPress={() => void handleGitPull()}
                testID="vcs-pull"
                class={`h-6 px-2 text-xs font-medium ${GHOST_TOOLBAR_BUTTON_CLASS}`}
              />
              <HoverButton
                size="xs"
                variant="ghost"
                leading={
                  <If
                    when={gitOpBusy() === "push"}
                    else={<UiIcon name="arrowUp" class="size-3 shrink-0 text-current" />}
                  >
                    <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-muted-foreground" />
                  </If>
                }
                label={gitOpBusy() === "push" ? "Pushing…" : "Push"}
                accessibilityLabel="Push commits to remote"
                disabled={gitOpBusy() !== null || status() === null}
                onPress={() => void handleGitPush(false)}
                testID="vcs-push"
                class={`h-6 px-2 text-xs font-medium ${GHOST_TOOLBAR_BUTTON_CLASS}`}
              />
              <UiTooltip
                text={newBranchOpen() ? "Cancel new branch" : "New branch"}
                side="bottom"
                align="end"
                trigger={
                  <UiIconButton
                    icon="plus"
                    size="xs"
                    active={newBranchOpen()}
                    accessibilityLabel={newBranchOpen() ? "Cancel new branch" : "Create a new git branch"}
                    disabled={branchBusy()}
                    onPress={() => {
                      newBranchOpen.update((open) => !open);
                      newBranchName.set("");
                      branchError.set(null);
                    }}
                    testID="vcs-new-branch-toggle"
                  />
                }
              />
            </View>

            <If when={newBranchOpen()}>
              <View class="flex-row items-center gap-1.5 border-b border-border/50 px-3 py-1.5">
                <Input
                  value={newBranchName()}
                  onChange={({ value }) => newBranchName.set(value)}
                  onSubmit={() => void createBranch()}
                  placeholder="New branch name"
                  accessibilityLabel="New branch name"
                  testID="vcs-new-branch-input"
                  class={`flex-1 min-w-0 font-mono ${COMPACT_INPUT_CLASS}`}
                />
                <UiButton
                  size="xs"
                  variant="primary"
                  label={branchBusy() ? "Creating…" : "Create"}
                  disabled={branchBusy() || newBranchName().trim() === ""}
                  onPress={() => void createBranch()}
                  testID="vcs-new-branch-submit"
                  class="h-7 px-2.5"
                />
              </View>
            </If>

            <If when={branchError() !== null}>
              <View class="px-3 pt-1.5">
                <UiErrorBanner message={branchError()} />
              </View>
            </If>

            <If when={gitOpFeedback() !== null}>
              <View class="gap-1 px-3 pt-1.5" testID="vcs-git-op-feedback">
                <UiErrorBanner
                  tone={gitOpFeedback()?.tone}
                  message={gitOpFeedback()?.message}
                  actionLabel={
                    gitOpFeedback()?.action === "push_set_upstream"
                      ? "Push & set upstream"
                      : undefined
                  }
                  onAction={
                    gitOpFeedback()?.action === "push_set_upstream"
                      ? () => void handleGitPush(true)
                      : undefined
                  }
                />
              </View>
            </If>

            <Scroll
              class="shrink-0"
              style={{ maxHeight: 280 }}
              contentClass="gap-2 p-3"
            >
              <If when={status() !== null}>
                <Card class="gap-0 rounded-md border-border/60 bg-background py-0 shadow-none">
                  <CardContent class="gap-1.5 p-2">
                    <View class="flex-row items-center gap-2">
                      <Text class="flex-1 text-xs font-medium text-muted-foreground">Commit & Push</Text>
                      <View class="flex-row items-center gap-1.5">
                        <Switch
                          checked={stageAll()}
                          size="sm"
                          disabled={commitBusy() || fileSelectionOpen()}
                          onCheckedChange={({ checked }) => {
                            if (!fileSelectionOpen()) stageAll.set(checked);
                          }}
                          accessibilityLabel="Stage all changes before committing"
                          testID="vcs-commit-stage-all"
                        />
                        <Text class="text-xs text-muted-foreground">Stage all</Text>
                      </View>
                    </View>
                    <View
                      class="gap-1 rounded-md bg-muted/65 p-1.5"
                      testID="vcs-commit-files"
                    >
                      <Collapsible
                        open={fileSelectionOpen()}
                        onOpenChange={() => toggleFileSelection()}
                      >
                        <View class="flex-row items-center gap-1.5">
                          <CollapsibleTrigger
                            accessibilityLabel={
                              fileSelectionOpen()
                                ? "Hide explicit file selection"
                                : "Select files to commit"
                            }
                            testID="vcs-commit-files-toggle"
                            class="flex-1 min-w-0 h-6 flex-row items-center gap-1.5 rounded-md px-1 transition hover:bg-accent/60 active:opacity-80 disabled:opacity-40"
                          >
                            <UiIcon
                              name="chevronRight"
                              rotateDeg={() => resolveChevronRotateDeg(fileSelectionOpen())}
                              class="size-3 shrink-0 tint-muted-foreground"
                            />
                            <Text class="text-xs font-medium text-muted-foreground">
                              Files to commit
                            </Text>
                            <Text
                              class="text-xs font-mono text-muted-foreground/70"
                              testID="vcs-commit-files-count"
                            >
                              {fileSelectionOpen()
                                ? `${selectedCommitPaths().length} of ${commitFileCandidates().length} selected`
                                : `${commitFileCandidates().length} files`}
                            </Text>
                          </CollapsibleTrigger>
                          <If when={fileSelectionOpen() && commitFileCandidates().length > 0}>
                            <Button
                              size="xs"
                              variant="ghost"
                              label={allCommitFilesSelected() ? "Clear" : "Select all"}
                              disabled={commitBusy()}
                              onPress={toggleAllCommitFiles}
                              testID="vcs-commit-files-all"
                              class="h-6 px-2 text-xs"
                            />
                          </If>
                        </View>
                        <CollapsibleContent contentClass="gap-1 pt-1">
                          <Text
                            class="px-1 text-[11px] text-muted-foreground/80"
                            testID="vcs-commit-files-note"
                          >
                            Selected files commit their full working tree version, including staged and unstaged changes. Folders and conflicted files are excluded.
                          </Text>
                          <If when={commitFileCandidates().length === 0}>
                            <Text
                              class="px-1 py-1 text-xs text-muted-foreground"
                              testID="vcs-commit-files-empty"
                            >
                              No selectable files in Git status.
                            </Text>
                          </If>
                          <If when={commitFileCandidates().length > 0}>
                            <Scroll
                              class="shrink-0"
                              style={{ maxHeight: 112 }}
                              contentClass="gap-0.5 py-0.5"
                            >
                              <Each of={commitFileCandidates()} key={(file) => file.path}>
                                {(file) => {
                                  const checked = computed(() =>
                                    selectedCommitPaths().includes(file().path),
                                  );
                                  return (
                                    <View class="h-7 w-full flex-row items-center gap-2 rounded-md px-1 hover:bg-accent/50">
                                      <Checkbox
                                        checked={checked()}
                                        disabled={commitBusy()}
                                        onCheckedChange={({ checked: next }) =>
                                          setCommitFileSelected(file().path, next)
                                        }
                                        accessibilityLabel={`Include ${file().path} in commit`}
                                        testID={`vcs-commit-file-${file().path}`}
                                      />
                                      <BaseButton
                                        disabled={commitBusy()}
                                        onPress={() => setCommitFileSelected(file().path, !checked())}
                                        class="flex-1 min-w-0 flex-row items-center gap-1.5"
                                      >
                                        <Text
                                          class="w-3 shrink-0 text-xs font-mono font-semibold"
                                          classList={vcsStatusClassList(file().status)}
                                        >
                                          {vcsStatusLetter(file().status)}
                                        </Text>
                                        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                                          {file().path}
                                        </Text>
                                        <If when={file().oldPath !== undefined}>
                                          <Text
                                            class="shrink-0 truncate text-xs font-mono text-muted-foreground/70"
                                            style={{ maxWidth: 88 }}
                                          >
                                            {`← ${file().oldPath ?? ""}`}
                                          </Text>
                                        </If>
                                      </BaseButton>
                                    </View>
                                  );
                                }}
                              </Each>
                            </Scroll>
                            <If when={explicitCommitSelectionEmpty()}>
                              <Text
                                class="px-1 text-xs text-amber-700 dark:text-amber-300"
                                testID="vcs-commit-files-required"
                              >
                                Select at least one file to commit.
                              </Text>
                            </If>
                          </If>
                        </CollapsibleContent>
                      </Collapsible>
                    </View>
                    <Input
                      value={commitMessage()}
                      onChange={({ value }) => commitMessage.set(value)}
                      onSubmit={() => void runStackedAction()}
                      placeholder="Commit message"
                      accessibilityLabel="Commit message"
                      testID="vcs-commit-input"
                      class={`w-full min-w-0 ${COMPACT_INPUT_CLASS}`}
                    />
                    <If when={stackedAction() === "commit_push_pr"}>
                      <View class="flex-row items-center gap-1.5">
                        <Input
                          value={prTitle()}
                          onChange={({ value }) => prTitle.set(value)}
                          placeholder="PR title (optional)"
                          accessibilityLabel="Pull request title"
                          testID="vcs-commit-pr-title"
                          class={`flex-1 min-w-0 ${COMPACT_INPUT_CLASS}`}
                        />
                        <Input
                          value={prBase()}
                          onChange={({ value }) => prBase.set(value)}
                          placeholder="Base branch"
                          accessibilityLabel="Pull request base branch"
                          testID="vcs-commit-pr-base"
                          class={`w-28 shrink-0 font-mono ${COMPACT_INPUT_CLASS}`}
                        />
                      </View>
                    </If>
                    <View class="flex-row items-center gap-1.5">
                      <CompactSelect
                        items={[...STACKED_ACTION_ITEMS]}
                        value={stackedAction()}
                        size="xs"
                        onValueChange={({ value }) => {
                          if (value !== null) stackedAction.set(value as GitStackedAction);
                        }}
                        disabled={commitBusy()}
                        accessibilityLabel="Git stacked action"
                        testID="vcs-stacked-action-select"
                        class="min-w-[116px] max-w-[172px]"
                      />
                      <View class="flex-1" />
                      <UiButton
                        size="xs"
                        variant="primary"
                        leading={
                          commitBusy() ? (
                            <UiIcon
                              name="refresh"
                              motion="spin"
                              class="size-3 shrink-0 tint-sky-700 dark:tint-sky-300"
                            />
                          ) : undefined
                        }
                        label={stackedActionLabel(stackedAction(), commitBusy())}
                        disabled={
                          commitBusy() ||
                          commitMessage().trim() === "" ||
                          explicitCommitSelectionEmpty()
                        }
                        onPress={() => void runStackedAction()}
                        testID="vcs-commit-submit"
                        class="px-3"
                      />
                    </View>
                    <If when={hasFeatureSelection()}>
                      <Button
                        size="xs"
                        variant="secondary"
                        label={stackedActionLabel(stackedAction(), false) + " on new branch"}
                        disabled={commitBusy() || gitOpBusy() !== null || commitMessage().trim() === "" || explicitCommitSelectionEmpty()}
                        onPress={() => void runStackedAction(false, undefined, true)}
                        testID="vcs-commit-feature"
                        class="h-6 px-2 text-xs"
                      />
                    </If>
                    <If when={commitBusy()}>
                      <View class="flex-row items-center gap-2" testID="vcs-stacked-progress">
                        <UiIcon name="refresh" motion="spin" class="size-3 shrink-0 tint-muted-foreground" />
                        <Text class="text-xs text-muted-foreground" role="status">{gitProgress()}</Text>
                        <Text class="text-xs font-mono text-muted-foreground">{`${elapsedSeconds()}s`}</Text>
                      </View>
                      <If when={hookLine() !== ""}>
                        <Text testID="vcs-hook-output" class="text-xs text-muted-foreground font-mono truncate">
                          {hookLine()}
                        </Text>
                      </If>
                    </If>
                    <If when={stackedResult() !== null}>
                      <Alert
                        variant={stackedResult()?.ok === false ? "destructive" : "default"}
                        class={
                          stackedResult()?.ok === true
                            ? "border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5"
                            : "border-red-500/30 bg-red-500/10 px-2 py-1.5"
                        }
                        testID="vcs-stacked-result"
                      >
                        <AlertDescription class="gap-1">
                          <If when={retryAction() !== null}>
                            <Text class="text-xs text-foreground">
                              {`Committed ${retryAction()?.resume?.commit.slice(0, 10)} on ${retryAction()?.expectedBranch}. Retry without committing again.`}
                            </Text>
                            <Button
                              testID="vcs-stacked-retry"
                              label={retryAction()?.resume?.step === "push" ? "Retry push" : "Retry PR"}
                              size="xs"
                              variant="secondary"
                              disabled={commitBusy() || currentBranch() !== retryAction()?.expectedBranch}
                              onPress={() => void runStackedAction(true)}
                              class="h-6 self-start px-2 text-xs"
                            />
                          </If>
                          <Each of={stackedResult()?.steps ?? []} key="index">
                            {(step) => (
                              <View class="flex-row items-start gap-1.5">
                                <UiIcon
                                  name={step().ok ? "check" : "x"}
                                  class={`mt-0.5 size-3 shrink-0 ${
                                    step().ok
                                      ? "tint-emerald-600 dark:tint-emerald-400"
                                      : "tint-red-600 dark:tint-red-400"
                                  }`}
                                />
                                <Text class="flex-1 min-w-0 text-xs text-foreground select-text">
                                  {`${stackedStepLabel(step().step)}: ${
                                    step().ok
                                      ? sanitizeGitMessage(step().summary)
                                      : classifyGitErrorMessage(
                                          step().errorKind,
                                          step().stderr || step().summary,
                                        )
                                  }`}
                                </Text>
                              </View>
                            )}
                          </Each>
                          <If when={stackedResult()?.ok === false && (stackedResult()?.steps.length ?? 0) === 0}>
                            <Text class="text-xs text-red-700 dark:text-red-300 select-text">
                              {classifyGitErrorMessage(
                                stackedResult()?.errorKind,
                                stackedResult()?.error,
                              )}
                            </Text>
                          </If>
                          <If when={stackedResult()?.pullRequest !== undefined}>
                            <Text class="text-xs font-mono text-emerald-700 dark:text-emerald-300 select-text">
                              {`PR #${stackedResult()?.pullRequest?.number ?? ""} — ${stackedResult()?.pullRequest?.title ?? ""}`}
                            </Text>
                          </If>
                        </AlertDescription>
                      </Alert>
                    </If>
                  </CardContent>
                </Card>
              </If>

              <View class="gap-0.5">
                <View class="flex-row items-center gap-2 px-1">
                  <Text class="flex-1 text-xs font-medium text-muted-foreground">
                    {`Checkpoints (${checkpoints().length})`}
                  </Text>
                  <If when={rollbackGate() !== null}>
                    <Badge
                      variant="outline"
                      label={rollbackGate()?.badge ?? ""}
                      testID="checkpoints-status-badge"
                      class="h-4 border-amber-500/30 bg-amber-500/10 px-1.5 text-[10px] text-amber-700 dark:text-amber-300"
                    />
                  </If>
                </View>
                <If when={rollbackSuccess() !== null}>
                  <View class="px-1 pt-0.5" testID="checkpoint-rollback-success">
                    <UiErrorBanner tone="success" message={rollbackSuccess()} />
                  </View>
                </If>
                <If when={checkpoints().length === 0}>
                  <Text class="px-1 text-xs text-muted-foreground/70">
                    No checkpoints captured yet.
                  </Text>
                </If>
                <Each of={checkpoints()} key={(checkpoint) => checkpoint.id}>
                  {(checkpoint) => {
                    const meta = computed(() => checkpointStatusMeta(checkpoint().status));
                    const busy = computed(() => rollingBackId() === checkpoint().id);
                    const blockReason = computed(() =>
                      checkpointRollbackBlockReason(
                        checkpoint(),
                        rollbackThreadReason(),
                        rollingBackId(),
                      ),
                    );
                    const rollbackDisabled = computed(() => busy() || blockReason() !== null);
                    const helperReason = computed(() => {
                      if (busy()) return null;
                      return blockReason();
                    });
                    return (
                      <View class="gap-0.5 rounded-md px-1 py-1 hover:bg-accent/40">
                        <View class="flex-row items-center gap-2">
                          <View
                            class="size-1.5 shrink-0 rounded-full"
                            classList={{
                              "bg-emerald-500": checkpoint().status === "captured",
                              "bg-amber-500": checkpoint().status === "pending",
                              "bg-red-500": checkpoint().status === "failed",
                            }}
                          />
                          <UiTooltip
                            text={checkpoint().gitRef}
                            side="top"
                            trigger={
                              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                                {(() => {
                                  const parts = checkpoint().gitRef.split("/").filter(Boolean);
                                  const tail = parts[parts.length - 1] ?? checkpoint().gitRef;
                                  const prev = parts.length >= 2 ? parts[parts.length - 2] : "";
                                  if (/^\d+$/.test(tail)) return `Turn ${tail}`;
                                  return prev ? `${shortCommit(prev)} · ${shortCommit(tail)}` : shortCommit(tail);
                                })()}
                              </Text>
                            }
                          />
                          <Text class="shrink-0 text-[11px] tabular-nums text-muted-foreground/70">
                            {formatClock(checkpoint().createdAt)}
                          </Text>
                          <UiIconButton
                            icon="rotateCcw"
                            size="xs"
                            accessibilityLabel={
                              blockReason() !== null
                                ? `Rollback checkpoint ${checkpoint().gitRef} disabled: ${blockReason()}`
                                : `Rollback checkpoint ${checkpoint().gitRef}`
                            }
                            disabled={rollbackDisabled()}
                            onPress={() => requestRollback(checkpoint())}
                            testID={`checkpoint-rollback-${checkpoint().id}`}
                          />
                        </View>
                        <Text class="pl-3.5 text-[11px] text-muted-foreground/70">
                          {`${meta().label} · Run ${shortCommit(checkpoint().runId)}`}
                        </Text>
                        <If when={checkpoint().error !== undefined}>
                          <Text class="pl-3.5 text-xs text-red-700 dark:text-red-300 select-text">
                            {checkpoint().error}
                          </Text>
                        </If>
                        <If when={busy()}>
                          <View class="flex-row items-center gap-1.5 pl-3.5">
                            <Spinner class="size-3 text-muted-foreground" />
                            <Text class="text-xs text-muted-foreground/70">Rolling back…</Text>
                          </View>
                        </If>
                        <If when={helperReason() !== null}>
                          <Text
                            class="pl-3.5 text-[11px] text-muted-foreground/60"
                            testID={`checkpoint-rollback-reason-${checkpoint().id}`}
                          >
                            {helperReason() ?? ""}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </View>
        </If>

        {/* Status / error / pagination / hidden-test notices */}
        <If when={error() !== null || actionError() !== null || diffError() !== null}>
          <View class="shrink-0 gap-1 border-b border-border/60 px-3 py-1.5">
            <UiErrorBanner message={error()} />
            <UiErrorBanner message={actionError()} />
            <UiErrorBanner message={diffError()} />
          </View>
        </If>

        <If when={completingReview()}>
          <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/50 bg-muted/30 px-3 py-1">
            <Spinner class="size-3 text-muted-foreground" />
            <Text role="status" class="text-[11px] text-muted-foreground" testID="vcs-review-completing">
              Showing tracked changes. Checking untracked files…
            </Text>
          </View>
        </If>

        <If when={displayDiff()?.truncated === true}>
          <View class="shrink-0 border-b border-border/50 px-3 py-1.5" testID="vcs-diff-truncated">
            <Alert
              variant="default"
              class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 px-2.5 py-1"
            >
              <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription
                description={
                  diffScope() === "checkpoint" && checkpointMode() !== "refs"
                    ? (checkpointRepositoryTruncationMessage(
                        checkpointRepositoryView(),
                      ) ?? "This preview exceeds the size limit. Changes shown are incomplete.")
                    : "This preview exceeds the size limit. Changes shown are incomplete."
                }
                class="text-xs text-amber-800 dark:text-amber-300"
              />
            </Alert>
          </View>
        </If>

        <If when={showWindowPagination()}>
          <View class="shrink-0 flex-row items-center gap-1 border-b border-border/50 px-3 py-1" testID="vcs-review-window">
            <Button
              label="Prev"
              size="xs"
              variant="ghost"
              testID="vcs-review-prev"
              disabled={completingReview() || diffLoading() || !visibleWindow()?.start}
              onPress={() => moveWindow(visibleWindow()?.previous.at(-1) ?? 0, true)}
              class="h-6 px-2 text-xs"
            />
            <View class="flex-1 min-w-0">
              <CompactSelect
                items={windowItems()}
                value={String(visibleWindow()?.start ?? 0)}
                size="xs"
                placeholder={`Files ${(visibleWindow()?.start ?? 0) + 1}–${visibleWindow()?.end} of ${windowItems().length}`}
                onValueChange={({ value }) => {
                  if (value !== null) moveWindow(Number(value));
                }}
                disabled={completingReview() || diffLoading()}
                accessibilityLabel="Choose first file in review"
                testID="vcs-review-file-select"
                class="w-full"
              />
            </View>
            <Button
              label="Next"
              size="xs"
              variant="ghost"
              testID="vcs-review-next"
              disabled={completingReview() || diffLoading() || (visibleWindow()?.end ?? 0) >= windowItems().length}
              onPress={() => moveWindow(visibleWindow()?.end ?? 0)}
              class="h-6 px-2 text-xs"
            />
          </View>
        </If>

        <If when={changesModel().hiddenTestFileCount > 0 && changesModel().visibleEntries.length > 0}>
          <View class="shrink-0 flex-row items-center gap-2 border-b border-border/50 bg-muted/20 px-3 py-1">
            <Text class="text-xs text-muted-foreground">
              {`${changesModel().hiddenTestFileCount} test ${changesModel().hiddenTestFileCount === 1 ? "file" : "files"} hidden`}
            </Text>
            <Button
              testID="vcs-show-hidden-tests"
              size="xs"
              variant="ghost"
              label="Show test files"
              onPress={() => hideTestFiles.set(false)}
              class="h-5 px-1.5 text-xs text-primary hover:underline"
            />
          </View>
        </If>

        {/* Main T3 DiffPanel body: virtualized file list + lazy per-file DiffView + resizable File Tree */}
        <View class="flex-1 min-h-0 flex-col" testID="vcs-diff-viewer">
          <If when={(loading() && status() === null) || (diffLoading() && changesModel().allEntries.length === 0)}>
            <View class="flex-1 flex-row items-center justify-center gap-2 py-8">
              <Spinner class="size-4 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Loading diff…</Text>
            </View>
          </If>

          <If
            when={
              !diffLoading() &&
              !(loading() && status() === null) &&
              changesModel().allEntries.length === 0
            }
          >
            <Empty class="flex-1 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon"><UiIcon name="fileCode" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                <EmptyDescription
                  description={emptyChangesDescription()}
                  testID={
                    diffScope() === "checkpoint" && checkpointMode() !== "refs"
                      ? "vcs-checkpoint-empty"
                      : "vcs-changes-empty"
                  }
                  class="text-xs"
                />
              </EmptyHeader>
            </Empty>
          </If>

          <If when={changesModel().allEntries.length > 0}>
            <ResizablePanelGroup
              axis="horizontal"
              class="flex-1 min-h-0"
              handleClass="bg-border/70 group-hover:bg-ring group-active:bg-primary"
              onResize={({ sizes }) => {
                if (sizes[0] !== undefined) diffPaneSize.set(sizes[0]);
                if (sizes[1] !== undefined) treePaneSize.set(sizes[1]);
              }}
            >
              <ResizablePanel size={diffPaneSize()} minSize={240} class="min-w-0 flex-col">
                <If when={changesModel().visibleEntries.length === 0}>
                  <Empty class="flex-1 py-8">
                    <EmptyHeader>
                      <EmptyMedia variant="icon"><UiIcon name="search" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                      <EmptyTitle title="No matching files" class="text-xs font-medium" />
                      <EmptyDescription
                        description={
                          changesModel().hiddenTestFileCount > 0 && fileTreeFilterQuery().trim() === ""
                            ? `${changesModel().hiddenTestFileCount} test ${changesModel().hiddenTestFileCount === 1 ? "file" : "files"} hidden.`
                            : "No files match your filter."
                        }
                        class="text-xs"
                      />
                    </EmptyHeader>
                    <EmptyContent>
                      <Button
                        size="xs"
                        variant="outline"
                        label={fileTreeFilterQuery().trim() !== "" ? "Clear filter" : "Show test files"}
                        onPress={() => {
                          if (fileTreeFilterQuery().trim() !== "") fileTreeFilterQuery.set("");
                          else hideTestFiles.set(false);
                        }}
                        class="h-6 px-2 text-xs"
                      />
                    </EmptyContent>
                  </Empty>
                </If>

                <If when={changesModel().visibleEntries.length > 0}>
                  <Each of={[changesListKey()]} key={(key) => key}>
                    {() => (
                      <List
                        ref={(node) => {
                          diffListRef = node;
                        }}
                        each={changesModel().visibleEntries}
                        keyExtractor={(entry) => entry.path}
                        estimatedItemSize={32}
                        contentStyle={{ alignItems: "stretch" }}
                        testID={splitView() ? "vcs-diff-split-rows" : "vcs-diff-unified-rows"}
                        class="flex-1 min-h-0 w-full"
                      >
                        {(entry) => (
                          <ChangesDiffListRow
                            entry={entry}
                            reviewSection={() => reviewSectionByPath().get(entry().path) ?? null}
                            isExpanded={() => expandedPaths().has(entry().path)}
                            diffScope={diffScope}
                            matchingRows={() =>
                              isFileListScope(diffScope())
                                ? (statusRowsByPath().get(entry().path) ?? [])
                                : []
                            }
                            commentCount={() => fileCommentCounts().get(entry().path) ?? 0}
                            confirmDiscardKey={confirmDiscardKey}
                            discardingKey={discardingKey}
                            stagingKey={stagingKey}
                            hasOnOpenFile={() => props.onOpenFile !== undefined}
                            diffViewLayout={diffViewLayout}
                            ignoreWhitespace={ignoreWhitespace}
                            softWrap={effectiveWrapText}
                            resolvedAnnotations={resolvedActiveAnnotations}
                            commentTarget={commentTarget}
                            activeContextKey={() => activeReviewContext()?.key ?? null}
                            renderAnnotation={renderDiffAnnotation}
                            onToggleFile={toggleDiffFileExpanded}
                            onCommentFile={openFileCommentComposer}
                            onCopyPath={copyFilePath}
                            onOpenFile={(filePath) => props.onOpenFile?.(filePath)}
                            onOpenCommentsDrawer={(filePath) => {
                              jumpToFile(filePath);
                              reviewDrawerOpen.set(true);
                            }}
                            onToggleStage={(row) => void toggleStage(row)}
                            onRequestDiscard={requestDiscard}
                            onConfirmDiscard={(row) => void confirmDiscard(row)}
                            onCancelDiscard={cancelDiscard}
                            onRegisterDiffView={registerFileDiffView}
                            onUnregisterDiffView={unregisterFileDiffView}
                            onOpenComposerFromRange={openComposerFromRange}
                            onOpenComposerFromDiffLine={openComposerFromDiffLine}
                            onLineSelectionChange={handleFileLineSelectionChange}
                          />
                        )}
                      </List>
                    )}
                  </Each>
                </If>
              </ResizablePanel>

              <ResizablePanel
                size={treePaneSize()}
                minSize={180}
                visible={fileTreeOpen()}
                class="min-w-0 flex-col border-l border-border/60 bg-background"
              >
                <If when={fileTreeOpen()}>
                  <View class="flex-1 min-h-0 flex-col">
                    <View class="h-8 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/60 px-2.5">
                      <Text class="text-xs font-medium text-muted-foreground">Files</Text>
                      <If when={builtTree().dirIds.length > 0}>
                        <UiTooltip
                          text={allTreeDirsCollapsed() ? "Expand folders" : "Collapse folders"}
                          side="bottom"
                          align="end"
                          trigger={
                            <UiIconButton
                              icon={allTreeDirsCollapsed() ? "chevronsUpDown" : "chevronsDownUp"}
                              size="xs"
                              accessibilityLabel={
                                allTreeDirsCollapsed() ? "Expand folders" : "Collapse folders"
                              }
                              onPress={toggleAllTreeDirs}
                            />
                          }
                        />
                      </If>
                    </View>
                    <View class="shrink-0 border-b border-border/50 px-2 py-1.5">
                      <Input
                        testID="vcs-tree-filter"
                        value={fileTreeFilterQuery()}
                        onChange={({ value }) => fileTreeFilterQuery.set(value)}
                        placeholder="Filter files…"
                        accessibilityLabel="Filter changed files"
                        class="h-7 w-full text-xs"
                      />
                    </View>
                    <Tree
                      items={treeItems()}
                      expanded={expandedTreeDirList()}
                      selected={selectedTreeId()}
                      onExpandedChange={({ expanded }) => handleTreeExpandedChange(expanded)}
                      onSelectedChange={({ selected }) => selectedTreeId.set(selected)}
                      onItemPress={({ id, clicks }) => {
                        if (clicks < 2) handleTreeActivate(id);
                      }}
                      onAction={({ id }) => handleTreeActivate(id)}
                      accessibilityLabel="Changed files tree"
                      testID="vcs-file-tree"
                      class="flex-1 min-h-0"
                      listClass="p-1"
                      itemClass="rounded-md transition hover:bg-accent/60 selected:bg-accent/80 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                      renderItem={renderTreeItem}
                    />
                  </View>
                </If>
              </ResizablePanel>
            </ResizablePanelGroup>
          </If>
        </View>

        {/* Compact Review Comments bar — shown when comments, composer, or notices exist */}
        <If when={hasReviewBar()}>
          <ChangesReviewPanel review={review} onJumpToFile={jumpToFile} />
        </If>
      </If>
      <Dialog
        open={pendingPush() !== null}
        accessibilityLabel="Confirm default branch action"
        testID="vcs-default-dialog"
        onOpenChange={({ open }) => { if (!open) pendingPush.set(null); }}
      >
        <DialogContent class="max-w-md gap-3 p-5">
          <DialogHeader>
            <DialogTitle text={`${pendingPush()?.label} on ${pendingPush()?.branch}?`} />
            <DialogDescription
              text={
                pendingPush()?.feature
                  ? "This is the default branch. You can commit on a new branch named from your commit message."
                  : "This is the default branch. To keep changes separate, cancel and switch branches first."
              }
            />
          </DialogHeader>
          <If when={pendingPush()?.feature !== undefined}>
            <Button
              size="sm"
              label="Check out feature branch & continue"
              variant="default"
              testID="vcs-default-feature"
              disabled={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef || commitBusy() || gitOpBusy() !== null}
              onPress={() => confirmDefaultPush(true)}
            />
          </If>
          <If when={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef}>
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description="Branch changed. Cancel and review the new target." />
            </Alert>
          </If>
          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              label="Cancel"
              testID="vcs-default-cancel"
              onPress={() => pendingPush.set(null)}
            />
            <Button
              size="sm"
              label="Continue"
              variant={pendingPush()?.feature ? "secondary" : "default"}
              testID="vcs-default-confirm"
              disabled={pendingPush()?.branch !== currentBranch() || !status()?.isDefaultRef || commitBusy() || gitOpBusy() !== null}
              onPress={() => confirmDefaultPush()}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={pendingRollback() !== null}
        testID="checkpoint-rollback-dialog"
        accessibilityLabel="Confirm checkpoint rollback"
        onOpenChange={({ open }) => {
          if (!open) cancelRollback();
        }}
      >
        <DialogContent
          showCloseButton={!pendingRollbackBusy()}
          class="max-w-md gap-3 p-5"
        >
          <DialogHeader>
            <DialogTitle text="Roll back to checkpoint?" />
            <DialogDescription
              text={`${pendingRollback()?.checkpoint.gitRef ?? ""} · Run ${pendingRollback()?.checkpoint.runId ?? ""}`}
              class="font-mono text-xs"
            />
          </DialogHeader>

          <View class="gap-1.5" testID="checkpoint-rollback-warning">
            <Text class="text-xs leading-relaxed text-foreground">
              {`Workspace files will be restored to this checkpoint, which may undo changes made after Run ${pendingRollback()?.checkpoint.runId ?? ""}.`}
            </Text>
            <Text class="text-xs leading-relaxed text-muted-foreground">
              Native session history after this target may also be rolled back if supported by the active provider session. Local timeline history records are preserved.
            </Text>
          </View>

          <If when={!pendingRollbackBusy() && pendingRollbackBlockReason() !== null}>
            <View testID="checkpoint-rollback-blocked-reason">
              <UiErrorBanner
                tone="warning"
                message={pendingRollbackBlockReason()}
              />
            </View>
          </If>

          <If when={rollbackError() !== null}>
            <View testID="checkpoint-rollback-error">
              <UiErrorBanner message={rollbackError()} />
            </View>
          </If>

          <DialogFooter>
            <Button
              size="sm"
              variant="ghost"
              label="Cancel"
              disabled={pendingRollbackBusy()}
              onPress={cancelRollback}
              testID="checkpoint-rollback-cancel"
            />
            <Button
              size="sm"
              variant="destructive"
              label={pendingRollbackBusy() ? "Rolling back…" : "Confirm rollback"}
              disabled={
                pendingRollbackBusy() ||
                pendingRollbackLiveCheckpoint() === null ||
                pendingRollbackBlockReason() !== null
              }
              onPress={() => void confirmRollback()}
              testID="checkpoint-rollback-confirm"
            >
              <If when={pendingRollbackBusy()}>
                <Spinner class="size-3" />
              </If>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
