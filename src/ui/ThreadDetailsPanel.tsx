import { cleanup, computed, effect, type JSX, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Popover } from "nsh/base";

import type {
  CiCheckStatus,
  ProjectScript,
  PullRequestInfo,
  PullRequestState,
  RunRecord,
  ScheduledTaskRecord,
  TaskFolderInspection,
  ThreadDetail,
  ThreadId,
  TokenUsage,
  VcsBranchSnapshot,
  VcsStatusSnapshot,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import {
  connectionMeta,
  findModelInfoForSelection,
  formatClock,
  formatHostPort,
  modelLabelForSelection,
  runtimeModeLabel,
  shortCommit,
} from "./logic";
import { ScriptIcon } from "./ProjectScriptEditor";
import { isPlanModeTurn, proposedPlanTitle, splitAssistantMessagePlanSegments } from "./proposedPlan";
import { isSubagentStatusActive, summarizeSubagents } from "./subagents";
import {
  THREAD_DETAILS_ITEMS,
  groupVisibleThreadDetailsSections,
  isDefaultThreadDetailsVisibility,
  readThreadDetailsVisibility,
  resetThreadDetailsVisibility,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  writeThreadDetailsVisibility,
  type ThreadDetailsItemId,
  type ThreadDetailsStoredVisibility,
} from "./threadDetailsItems";

export interface ThreadDetailsPanelProps {
  registry: ClientRegistry;
  onOpenSubagent: (id: ThreadId | null) => void;
  onOpenPullRequest?: () => void;
  onOpenChanges?: () => void;
  onRunProjectScript?: (script: ProjectScript) => void;
  onOpenProjectScripts?: () => void;
}

interface ParsedPlanTask {
  readonly id: string;
  readonly text: string;
  readonly completed: boolean;
}

interface ParsedPlanChecklist {
  readonly title: string | null;
  readonly items: readonly ParsedPlanTask[];
  readonly doneCount: number;
}

const rowClass =
  "min-h-8 w-full flex-row items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent/80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const compactRowClass =
  "min-h-7 w-full flex-row items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-accent/80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function isLocalHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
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

function prStateLabel(state: PullRequestState): string {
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

function prStateIconClass(state: PullRequestState): string {
  switch (state) {
    case "open":
      return "size-3.5 shrink-0 tint-emerald-600 dark:tint-emerald-400";
    case "draft":
      return "size-3.5 shrink-0 tint-muted-foreground";
    case "merged":
      return "size-3.5 shrink-0 tint-violet-600 dark:tint-violet-400";
    case "closed":
      return "size-3.5 shrink-0 tint-red-600 dark:tint-red-400";
  }
}

function prCiSummary(pr: PullRequestInfo): string | null {
  if (pr.ciStatus === "none") return null;
  if (pr.ciStatus === "failing") return `✗ ${pr.checksFailed || 1}`;
  if (pr.ciStatus === "pending") return `● ${pr.checksPending || 1}`;
  if (pr.ciStatus === "passing") return `✓ ${pr.checksPassed || 1}`;
  return "·";
}

function prCiToneClass(status: CiCheckStatus): Record<string, boolean> {
  return {
    "text-emerald-600 dark:text-emerald-400": status === "passing",
    "text-red-600 dark:text-red-400": status === "failing",
    "text-amber-600 dark:text-amber-400": status === "pending",
    "text-muted-foreground": status === "neutral" || status === "none",
  };
}

function connectionDotClass(state: string): string {
  switch (state) {
    case "connected":
      return "bg-emerald-500";
    case "connecting":
    case "reconnecting":
      return "bg-amber-500";
    case "auth_error":
      return "bg-red-500";
    default:
      return "bg-muted-foreground/50";
  }
}

function extractChecklistFromPlan(markdown: string): ParsedPlanChecklist {
  const title = proposedPlanTitle(markdown);
  const lines = markdown.split(/\r\n?|\n/);
  const items: ParsedPlanTask[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/);
    if (!match) continue;
    items.push({
      id: `task-${i}`,
      completed: match[1]!.toLowerCase() === "x",
      text: match[2]!,
    });
  }
  const doneCount = items.filter((item) => item.completed).length;
  return { title, items, doneCount };
}

function extractLatestPlanChecklist(detail: ThreadDetail | null): ParsedPlanChecklist | null {
  if (!detail) return null;
  const runById = new Map<string, RunRecord>();
  for (const run of detail.runs) {
    runById.set(run.id, run);
  }
  for (let i = detail.items.length - 1; i >= 0; i -= 1) {
    const item = detail.items[i]!;
    if (item.type !== "assistant_message") continue;
    const run = item.runId !== null ? runById.get(item.runId) : undefined;
    if (!isPlanModeTurn(item, run, detail.thread.interactionMode)) continue;
    const segments = splitAssistantMessagePlanSegments(item.text, {
      isPlanMode: true,
      streaming: item.streaming,
    });
    for (let j = segments.length - 1; j >= 0; j -= 1) {
      const segment = segments[j]!;
      if (segment.kind !== "proposed_plan") continue;
      const parsed = extractChecklistFromPlan(segment.planMarkdown);
      if (parsed.items.length > 0 || parsed.title !== null) return parsed;
    }
  }
  return null;
}

function scheduleLabel(task: ScheduledTaskRecord): string {
  if (task.cronExpression && task.cronExpression.trim() !== "") {
    return task.cronExpression.trim();
  }
  if (task.runAt) {
    return formatClock(task.runAt);
  }
  return "Scheduled";
}

function sectionHeader(
  title: string,
  action?: () => JSX.Element,
) {
  return (
    <View class="mb-0.5 min-h-6 flex-row items-center justify-between gap-2 px-2">
      <Text class="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
        {title}
      </Text>
      {action ? action() : null}
    </View>
  );
}

export function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const registry = props.registry;
  const open = signal(false);
  const customizing = signal(false);
  const previousExpanded = signal(false);
  const tasksExpanded = signal(false);

  const storedVisibility = signal<ThreadDetailsStoredVisibility>(readThreadDetailsVisibility());
  const visibility = computed(() => resolveThreadDetailsVisibility(storedVisibility()));
  const isDefaultVisibility = computed(() => isDefaultThreadDetailsVisibility(visibility()));

  const toggleItem = (id: ThreadDetailsItemId) => {
    const current = visibility();
    const next = setThreadDetailsItem(storedVisibility(), id, !current[id]);
    storedVisibility.set(next);
    writeThreadDetailsVisibility(next);
  };

  const resetVisibility = () => {
    storedVisibility.set({});
    resetThreadDetailsVisibility();
  };

  // Close transient sub-views when changing environment or thread.
  effect(() => {
    registry.activeEnvironmentId();
    registry.activeThreadId();
    open.set(false);
    customizing.set(false);
    previousExpanded.set(false);
    tasksExpanded.set(false);
  });

  // Reset customization view whenever popover closes.
  effect(() => {
    if (!open()) customizing.set(false);
  });

  // --- Base active entities ---
  const store = computed(() => registry.activeStore());
  const activeEnvironment = computed(() => {
    const envId = registry.activeEnvironmentId();
    if (envId === null) return null;
    return registry.environments().find((env) => env.environmentId === envId) ?? null;
  });
  const detail = computed(() => {
    const s = store();
    const tid = registry.activeThreadId();
    if (!s || !tid) return null;
    return s.getThreadDetail(tid);
  });
  const activeThread = computed(() => {
    const s = store();
    const tid = registry.activeThreadId();
    if (!s || !tid) return null;
    const d = detail();
    if (d && d.thread.id === tid) return d.thread;
    return s.threads().find((t) => t.id === tid) ?? null;
  });
  const activeProject = computed(() => {
    const s = store();
    const projectId = activeThread()?.projectId ?? registry.activeProjectId();
    if (!s || !projectId) return null;
    return s.projects().find((p) => p.id === projectId) ?? null;
  });

  // --- Lazy project scripts ---
  const projectScripts = signal<ProjectScript[]>([]);
  effect(() => {
    const isOpen = open();
    const showScripts = visibility().scripts;
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    projectScripts.set([]);
    if (!isOpen || !showScripts || !envId || !tid) return;
    const controller = new AbortController();
    void registry
      .listProjectScripts(envId, tid, controller.signal)
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        projectScripts.set(snapshot.scripts ?? []);
      })
      .catch(() => {
        if (!controller.signal.aborted) projectScripts.set([]);
      });
    cleanup(() => controller.abort());
  });

  // --- Lazy VCS branch stream ---
  const liveBranch = signal<VcsBranchSnapshot | null>(null);
  effect(() => {
    const isOpen = open();
    const showBranch = visibility().branch;
    const s = store();
    const tid = registry.activeThreadId();
    liveBranch.set(null);
    if (!isOpen || !showBranch || !s || !tid) return;
    const release = untracked(() =>
      s.vcsBranchStreams.watch(tid, (snapshot) => {
        liveBranch.set(snapshot);
      }),
    );
    cleanup(() => release());
  });

  // --- Lazy VCS status stream ---
  const liveStatus = signal<VcsStatusSnapshot | null>(null);
  effect(() => {
    const isOpen = open();
    const showChanges = visibility().changes;
    const s = store();
    const tid = registry.activeThreadId();
    liveStatus.set(null);
    if (!isOpen || !showChanges || !s || !tid) return;
    const release = untracked(() =>
      s.vcsStatusStreams.watch(tid, (snapshot) => {
        liveStatus.set(snapshot);
      }),
    );
    cleanup(() => release());
  });

  // --- Lazy scheduled tasks ---
  const scheduledTasks = signal<ScheduledTaskRecord[]>([]);
  let scheduleRequestSeq = 0;
  effect(() => {
    const isOpen = open();
    const showAutomations = visibility().automations;
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    const pid = activeThread()?.projectId ?? registry.activeProjectId();
    const seq = ++scheduleRequestSeq;
    scheduledTasks.set([]);
    if (!isOpen || !showAutomations || !envId || !tid) return;
    void registry
      .listScheduledTasks(envId)
      .then((tasks) => {
        if (seq !== scheduleRequestSeq) return;
        const filtered = tasks.filter(
          (task) => task.threadId === tid || (task.threadId === null && pid !== null && task.projectId === pid),
        );
        scheduledTasks.set(filtered);
      })
      .catch(() => {
        if (seq === scheduleRequestSeq) scheduledTasks.set([]);
      });
  });

  // --- Task-folder cleanup inspection (preserved from ThreadRelationshipsControl) ---
  const inspecting = signal(false);
  const report = signal<TaskFolderInspection | null>(null);
  const failed = signal(false);
  let inspection: AbortController | null = null;
  effect(() => {
    open();
    registry.activeEnvironmentId();
    registry.activeThreadId();
    report.set(null);
    failed.set(false);
    inspecting.set(false);
    cleanup(() => {
      inspection?.abort();
      inspection = null;
    });
  });
  const inspect = async () => {
    const env = registry.activeEnvironmentId();
    const id = registry.activeThreadId();
    if (!env || !id || !open() || inspecting()) return;
    const controller = new AbortController();
    inspection = controller;
    const current = () =>
      inspection === controller &&
      open() &&
      registry.activeEnvironmentId() === env &&
      registry.activeThreadId() === id;
    inspecting.set(true);
    report.set(null);
    failed.set(false);
    try {
      const result = await registry.inspectTaskFolder(env, id, controller.signal);
      if (current()) report.set(result);
    } catch {
      if (current()) failed.set(true);
    } finally {
      if (current()) inspecting.set(false);
    }
  };
  const reasons = computed(() => {
    const result = report();
    if (!result) return [];
    return [
      ...result.blockers,
      ...result.checkouts.flatMap((row) =>
        row.blockers.map((reason) => `${row.path === "." ? "Project root" : row.path} · ${reason}`),
      ),
    ];
  });

  // --- Derived section data ---
  const envInfo = computed(() => {
    const env = activeEnvironment();
    const s = store();
    if (!env || !s) return null;
    const connState = s.connectionState();
    const meta = connectionMeta(connState);
    return {
      name: s.descriptor()?.name || env.displayName,
      endpoint: formatHostPort(env),
      kindLabel: isLocalHost(env.host) ? "Local" : "Remote",
      connectionState: connState,
      connectionLabel: meta.label,
    };
  });

  const workspaceInfo = computed(() => {
    const thread = activeThread();
    const project = activeProject();
    if (!thread && !project) return null;
    const ws = thread?.workspace;
    const path = ws?.rootPath ?? project?.workspaceRoot ?? null;
    if (!path && !project?.title) return null;
    return {
      projectName: project?.title ?? null,
      modeLabel: ws ? (ws.mode === "worktree" ? "Worktree" : "Local") : null,
      path,
    };
  });

  const prSnapshot = computed(() => {
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    if (!envId || !tid) return null;
    return registry.getThreadPullRequest(envId, tid);
  });
  const pullRequest = computed(() => prSnapshot()?.pullRequest ?? null);

  const branchInfo = computed(() => {
    const thread = activeThread();
    const branchSnap = liveBranch();
    const branchName =
      branchSnap?.current ??
      thread?.workspace?.branch ??
      prSnapshot()?.branch ??
      null;
    const baseCommit = thread?.workspace?.baseCommit ?? null;
    const pr = pullRequest();
    if (!branchName && !baseCommit && !pr) return null;
    return {
      branchName,
      baseCommitShort: baseCommit ? shortCommit(baseCommit) : null,
      pr,
    };
  });

  const changesSummary = computed(() => {
    const snap = liveStatus();
    if (!snap) return null;
    const entries = snap.status.entries;
    const count = entries.length;
    const stagedCount = entries.filter((entry) => entry.staged).length;
    const conflictedCount = entries.filter((entry) => entry.status === "conflicted").length;
    const parts: string[] = [];
    if (count === 0) {
      parts.push("Clean");
    } else {
      parts.push(count === 1 ? "1 changed file" : `${count} changed files`);
      if (stagedCount > 0) parts.push(`${stagedCount} staged`);
      if (conflictedCount > 0) parts.push(`${conflictedCount} conflicted`);
    }
    const syncParts: string[] = [];
    if (snap.status.ahead > 0) syncParts.push(`↑${snap.status.ahead}`);
    if (snap.status.behind > 0) syncParts.push(`↓${snap.status.behind}`);
    return {
      count,
      summary: parts.join(" · "),
      sync: syncParts.join(" "),
    };
  });

  const repositories = computed(() => {
    const thread = activeThread();
    if (!open() || !thread) return [];
    return thread.workspace?.repositories ?? [];
  });

  const agents = computed(() =>
    summarizeSubagents(open() ? store() : null, registry.activeThreadId()),
  );
  const previousCount = computed(() => agents().totalCount - agents().runningCount);
  const related = computed(() => {
    const s = store();
    const id = registry.activeThreadId();
    if (!open() || !s || !id) return [];
    const threads = s.threads();
    const current = s.getThreadDetail(id)?.thread ?? threads.find((t) => t.id === id);
    const parent = threads.find((t) => t.id === current?.lineage.parentThreadId);
    const forks = threads.filter(
      (t) => t.lineage.parentThreadId === id && t.lineage.relationshipToParent === "fork",
    );
    return parent ? [parent, ...forks] : forks;
  });

  const planChecklist = computed(() => extractLatestPlanChecklist(detail()));
  const activeGoal = computed(() => activeThread()?.goal ?? null);
  const hasTasksData = computed(() => activeGoal() !== null || planChecklist() !== null);

  const latestUsage = computed<TokenUsage | null>(() => {
    const runs = detail()?.runs ?? [];
    let latest: RunRecord | null = null;
    for (const run of runs) {
      if (run.usage === undefined) continue;
      if (latest === null || run.ordinal >= latest.ordinal) latest = run;
    }
    return latest?.usage ?? null;
  });

  const contextInfo = computed(() => {
    const thread = activeThread();
    const s = store();
    if (!thread) return null;
    const provider = s?.providers().find((p) => p.instanceId === thread.providerInstanceId) ?? null;
    const modelLabel = modelLabelForSelection(s, thread.modelSelection);
    const modelInfo = findModelInfoForSelection(s, thread.modelSelection);
    const maxTokens =
      modelInfo?.contextWindow !== undefined && modelInfo.contextWindow > 0
        ? modelInfo.contextWindow
        : null;
    const usage = latestUsage();
    const usedTokens = usage ? usage.totalTokens : null;
    const usedPercent =
      maxTokens !== null && usedTokens !== null
        ? Math.round(Math.max(0, Math.min(100, (usedTokens / maxTokens) * 100)))
        : null;
    return {
      providerName: provider?.displayName ?? thread.providerInstanceId,
      modelLabel,
      runtimeMode: runtimeModeLabel(thread.runtimeMode),
      interactionMode: thread.interactionMode === "plan" ? "Plan" : null,
      usage,
      maxTokens,
      usedTokens,
      usedPercent,
    };
  });

  // Determine which enabled items actually have data so dividers only sit between visible sections.
  const activeSections = computed(() => {
    const vis = visibility();
    const ids: ThreadDetailsItemId[] = [];
    if (vis.environment && envInfo() !== null) ids.push("environment");
    if (vis.workspace && workspaceInfo() !== null) ids.push("workspace");
    if (vis.scripts && projectScripts().length > 0) ids.push("scripts");
    if (vis.branch && branchInfo() !== null) ids.push("branch");
    if (vis.changes && changesSummary() !== null) ids.push("changes");
    if (vis.repositories && repositories().length > 0) ids.push("repositories");
    if (vis.automations && scheduledTasks().length > 0) ids.push("automations");
    if (vis.lineage && (related().length > 0 || agents().totalCount > 0)) ids.push("lineage");
    if (vis.tasks && hasTasksData()) ids.push("tasks");
    if (vis.context && contextInfo() !== null) ids.push("context");
    return groupVisibleThreadDetailsSections(ids);
  });

  const showAgent = (id: ThreadId | null) => {
    open.set(false);
    props.onOpenSubagent(id);
  };

  const renderEnvironment = () => (
    <If when={envInfo()}>
      {(info) => (
        <View class={compactRowClass} testID="thread-details-environment">
          <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {info().name}
            </Text>
            <Text class="shrink-0 text-xs text-muted-foreground">{info().kindLabel}</Text>
          </View>
          <View class="shrink-0 flex-row items-center gap-1">
            <View
              accessibilityLabel={info().connectionLabel}
              class={`size-1.5 rounded-full ${connectionDotClass(info().connectionState)}`}
            />
            <Text class="text-xs font-mono text-muted-foreground">{info().endpoint}</Text>
          </View>
        </View>
      )}
    </If>
  );

  const renderWorkspace = () => (
    <If when={workspaceInfo()}>
      {(info) => (
        <View class="gap-0.5 px-2 py-1" testID="thread-details-workspace">
          <View class="flex-row items-center gap-2">
            <UiIcon
              name={info().modeLabel === "Worktree" ? "gitFork" : "folder"}
              class="size-3.5 shrink-0 tint-muted-foreground"
            />
            <If when={info().projectName}>
              {(name) => (
                <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {name()}
                </Text>
              )}
            </If>
            <If when={info().modeLabel}>
              {(mode) => (
                <View class="shrink-0 rounded-full border border-border/70 bg-muted/60 px-1.5 py-0.5">
                  <Text class="text-xs leading-none font-medium text-muted-foreground">{mode()}</Text>
                </View>
              )}
            </If>
          </View>
          <If when={info().path}>
            {(path) => (
              <Text class="pl-5.5 truncate font-mono text-xs text-muted-foreground select-text">
                {path()}
              </Text>
            )}
          </If>
        </View>
      )}
    </If>
  );

  const renderScripts = () => (
    <If when={projectScripts().length > 0}>
      <View class="gap-0.5 pt-0.5" testID="thread-details-scripts">
        <View class="flex-row items-center justify-between gap-1 px-2">
          <Text class="text-xs text-muted-foreground">Scripts</Text>
          <If when={props.onOpenProjectScripts !== undefined}>
            <Button
              testID="thread-details-edit-scripts"
              accessibilityLabel="Edit project scripts"
              class="size-5 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              onPress={() => {
                open.set(false);
                props.onOpenProjectScripts?.();
              }}
            >
              <UiIcon name="pencil" class="size-3 tint-muted-foreground" />
            </Button>
          </If>
        </View>
        <Each of={projectScripts()} key={(s) => s.id}>
          {(script) => (
            <Button
              testID={`thread-details-script-${script().id}`}
              class={compactRowClass}
              disabled={props.onRunProjectScript === undefined}
              onPress={() => {
                open.set(false);
                props.onRunProjectScript?.(script());
              }}
            >
              <ScriptIcon icon={script().icon} class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {script().name}
              </Text>
              <Text class="max-w-28 shrink-0 truncate font-mono text-xs text-muted-foreground">
                {script().source}
              </Text>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );

  const renderBranch = () => (
    <If when={branchInfo()}>
      {(info) => (
        <View class="gap-0.5" testID="thread-details-branch">
          <If when={info().branchName}>
            {(branch) => (
              <View class={compactRowClass}>
                <UiIcon name="gitBranch" class="size-3.5 shrink-0 tint-muted-foreground" />
                <Text class="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground select-text">
                  {branch()}
                </Text>
                <If when={info().baseCommitShort}>
                  {(base) => (
                    <Text class="shrink-0 font-mono text-xs text-muted-foreground">{base()}</Text>
                  )}
                </If>
              </View>
            )}
          </If>
          <If when={info().pr}>
            {(pr) => (
              <Button
                testID="thread-details-pr"
                class={rowClass}
                disabled={props.onOpenPullRequest === undefined}
                onPress={() => {
                  open.set(false);
                  props.onOpenPullRequest?.();
                }}
              >
                <UiIcon name="gitPullRequest" class={prStateIconClass(pr().state)} />
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="truncate text-xs font-medium text-foreground">
                    {pr().title}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <Text class="shrink-0 font-mono text-xs text-muted-foreground">{`#${pr().number}`}</Text>
                    <Text class="shrink-0 text-xs text-muted-foreground">
                      {prStateLabel(pr().state)}
                    </Text>
                    <If when={prCiSummary(pr())}>
                      {(ci) => (
                        <Text class="shrink-0 text-xs font-medium" classList={prCiToneClass(pr().ciStatus)}>
                          {ci()}
                        </Text>
                      )}
                    </If>
                  </View>
                </View>
              </Button>
            )}
          </If>
        </View>
      )}
    </If>
  );

  const renderChanges = () => (
    <If when={changesSummary()}>
      {(info) => (
        <Button
          testID="thread-details-changes"
          class={compactRowClass}
          disabled={props.onOpenChanges === undefined}
          onPress={() => {
            open.set(false);
            props.onOpenChanges?.();
          }}
        >
          <UiIcon name="fileCode" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text
            class="min-w-0 flex-1 truncate text-xs"
            classList={{
              "font-medium text-foreground": info().count > 0,
              "text-muted-foreground": info().count === 0,
            }}
          >
            {info().summary}
          </Text>
          <If when={info().sync !== ""}>
            <Text class="shrink-0 font-mono text-xs text-muted-foreground">{info().sync}</Text>
          </If>
        </Button>
      )}
    </If>
  );

  const renderRepositories = () => (
    <If when={repositories().length > 0}>
      <View class="gap-1 px-2 py-1" testID="thread-repositories">
        <Text class="text-xs font-medium text-muted-foreground">
          {`Isolated repositories (${repositories().length})`}
        </Text>
        <Button
          class={rowClass}
          testID="task-folder-inspect"
          disabled={inspecting()}
          onPress={() => void inspect()}
        >
          <UiIcon name="gitFork" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs text-foreground">
            {inspecting()
              ? "Checking…"
              : failed()
                ? "Retry check"
                : report()
                  ? "Check again"
                  : "Check cleanup blockers"}
          </Text>
        </Button>
        <If when={failed()}>
          <Text role="alert" class="text-xs text-destructive">
            Could not inspect this task folder.
          </Text>
        </If>
        <If when={report() !== null}>
          <View role="status" testID="task-folder-report" class="gap-1">
            <Text class="text-xs text-muted-foreground">
              {reasons().length
                ? "Reasons to keep this folder"
                : "No blockers found in local checks"}
            </Text>
            <Each of={reasons()} key={(reason) => reason}>
              {(reason) => <Text class="text-xs text-foreground select-text">{reason()}</Text>}
            </Each>
            <Text class="text-xs text-muted-foreground">
              Local snapshot only. No files removed.
            </Text>
          </View>
        </If>
        <Each of={repositories()} key={(path) => path}>
          {(path) => <Text class="font-mono text-xs text-foreground select-text">{path()}</Text>}
        </Each>
      </View>
    </If>
  );

  const renderAutomations = () => (
    <If when={scheduledTasks().length > 0}>
      <View class="gap-0.5" testID="thread-details-automations">
        <View class="mb-0.5 min-h-6 flex-row items-center justify-between gap-2 px-2">
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
            {`Automations (${scheduledTasks().length})`}
          </Text>
        </View>
        <Each of={scheduledTasks()} key={(t) => t.id}>
          {(task) => (
            <View class={compactRowClass} testID={`thread-details-automation-${task().id}`}>
              <UiIcon name="clock" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {task().name}
              </Text>
              <If when={task().lastError !== null}>
                <View class="size-1.5 shrink-0 rounded-full bg-red-500" />
              </If>
              <Text
                class="shrink-0 font-mono text-xs"
                classList={{
                  "text-muted-foreground": task().enabled,
                  "text-muted-foreground/60": !task().enabled,
                }}
              >
                {task().enabled ? scheduleLabel(task()) : "Paused"}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );

  const renderLineage = () => (
    <View class="gap-0.5" testID="thread-lineage">
      <View class="mb-0.5 min-h-6 flex-row items-center px-2">
        <Text class="flex-1 text-xs font-medium text-muted-foreground">
          {agents().runningCount ? `Lineage · ${agents().runningCount} running` : "Lineage"}
        </Text>
        <If when={agents().totalCount > 0}>
          <Button
            testID="lineage-subagents"
            accessibilityLabel="Open subagents in panel"
            class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            onPress={() => showAgent(null)}
          >
            <Text class="text-xs font-medium text-foreground">
              {`Subagents (${agents().totalCount})`}
            </Text>
            <UiIcon name="panelRight" class="size-3 tint-muted-foreground" />
          </Button>
        </If>
      </View>
      <Each of={related()} key={(t) => t.id}>
        {(thread) => (
          <Button
            testID={`lineage-thread-${thread().id}`}
            class={compactRowClass}
            onPress={() => {
              open.set(false);
              registry.selectThread(thread().id);
            }}
          >
            <UiIcon name="gitFork" class="size-3.5 shrink-0 tint-muted-foreground" />
            <Text class="min-w-0 flex-1 truncate text-xs text-foreground">{thread().title}</Text>
            <Text class="shrink-0 text-xs text-muted-foreground">
              {thread().lineage.parentThreadId === registry.activeThreadId() ? "Fork" : "Parent"}
            </Text>
          </Button>
        )}
      </Each>
      <Each of={["active", "previous"]} key={(group) => group}>
        {(group) => (
          <View>
            <If when={group() === "previous" && previousCount() > 0}>
              <Button
                testID="lineage-previous"
                class={compactRowClass}
                accessibilityState={{ expanded: previousExpanded() }}
                onPress={() => previousExpanded.set(!previousExpanded())}
              >
                <UiIcon
                  name={previousExpanded() ? "chevronDown" : "chevronRight"}
                  class="size-3 shrink-0 tint-muted-foreground"
                />
                <Text class="text-xs text-muted-foreground">
                  {`Previous agents (${previousCount()})`}
                </Text>
              </Button>
            </If>
            <Each
              of={
                group() === "previous" && !previousExpanded()
                  ? []
                  : agents().entries.filter(
                      (entry) => isSubagentStatusActive(entry.status) === (group() === "active"),
                    )
              }
              key={(entry) => entry.id}
            >
              {(agent) => (
                <Button
                  class={compactRowClass}
                  testID={`lineage-agent-${agent().id}`}
                  onPress={() => showAgent(agent().id)}
                >
                  <View
                    class="size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                    classList={{
                      "bg-emerald-500": group() === "active",
                      "bg-amber-500": agent().attentionKind !== null,
                    }}
                  />
                  <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                    {agent().title}
                  </Text>
                  <Text class="shrink-0 text-xs text-muted-foreground">
                    {agent().progressLabel}
                  </Text>
                </Button>
              )}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );

  const renderTasks = () => {
    const summary = computed(() => {
      const plan = planChecklist();
      const goal = activeGoal();
      if (!plan && !goal) return null;
      const total = plan?.items.length ?? 0;
      const done = plan?.doneCount ?? 0;
      const currentTask = plan?.items.find((item) => !item.completed) ?? null;
      const visibleItems = plan
        ? tasksExpanded()
          ? plan.items
          : currentTask
            ? [currentTask]
            : []
        : [];
      return { plan, goal, total, done, currentTask, visibleItems };
    });
    return (
      <If when={summary()}>
        {(s) => (
          <View class="gap-1" testID="thread-details-tasks">
            {sectionHeader("Tasks", () => (
              <If when={s().total > 0}>
                <Button
                  accessibilityState={{ expanded: tasksExpanded() }}
                  class="flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  onPress={() => tasksExpanded.set(!tasksExpanded())}
                >
                  <Text
                    class="font-mono text-xs"
                    classList={{
                      "text-emerald-600 dark:text-emerald-400": s().done === s().total,
                      "text-muted-foreground": s().done < s().total,
                    }}
                  >
                    {`${s().done}/${s().total}`}
                  </Text>
                  <UiIcon
                    name={tasksExpanded() ? "chevronDown" : "chevronRight"}
                    class="size-3 tint-muted-foreground"
                  />
                </Button>
              </If>
            ))}
            <If when={s().goal}>
              {(g) => (
                <View class="flex-row items-start gap-2 px-2 py-0.5">
                  <UiIcon name="target" class="mt-0.5 size-3.5 shrink-0 tint-muted-foreground" />
                  <Text class="min-w-0 flex-1 text-xs text-foreground">{g().objective}</Text>
                  <Text class="shrink-0 font-mono text-xs text-muted-foreground">{g().status}</Text>
                </View>
              )}
            </If>
            <If when={s().plan !== null && s().plan?.title !== null && s().total === 0}>
              <Text class="px-2 py-0.5 text-xs text-foreground">{s().plan?.title ?? ""}</Text>
            </If>
            <If when={s().total > 0 && !tasksExpanded() && s().currentTask === null}>
              <Text class="px-2 py-0.5 text-xs text-muted-foreground">All done</Text>
            </If>
            <Each of={s().visibleItems} key={(item) => item.id}>
              {(item) => (
                <View class="flex-row items-start gap-2 px-2 py-0.5">
                  <View class="mt-0.5 size-3.5 shrink-0 items-center justify-center">
                    <If when={item().completed}>
                      <UiIcon name="check" class="size-3 tint-emerald-600 dark:tint-emerald-400" />
                    </If>
                    <If when={!item().completed}>
                      <View class="size-2.5 rounded-full border border-muted-foreground/50" />
                    </If>
                  </View>
                  <Text
                    class="min-w-0 flex-1 text-xs"
                    classList={{
                      "text-muted-foreground": item().completed,
                      "text-foreground": !item().completed,
                    }}
                  >
                    {item().text}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        )}
      </If>
    );
  };

  const renderContext = () => (
    <If when={contextInfo()}>
      {(info) => (
        <View class="gap-1.5 px-2 py-1" testID="thread-details-context">
          <View class="flex-row items-center gap-2">
            <UiIcon name="sparkles" class="size-3.5 shrink-0 tint-muted-foreground" />
            <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {info().modelLabel}
            </Text>
            <Text class="shrink-0 text-xs text-muted-foreground">{info().providerName}</Text>
          </View>
          <View class="flex-row items-center justify-between gap-2 pl-5.5">
            <Text class="text-xs text-muted-foreground">{info().runtimeMode}</Text>
            <If when={info().interactionMode}>
              {(mode) => <Text class="text-xs font-medium text-primary">{mode()}</Text>}
            </If>
          </View>
          <If when={info().usedTokens !== null}>
            <View class="gap-1 pl-5.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-muted-foreground">Context</Text>
                <Text
                  class="font-mono text-xs font-medium"
                  classList={{
                    "text-red-600 dark:text-red-400": (info().usedPercent ?? 0) >= 90,
                    "text-amber-600 dark:text-amber-400":
                      (info().usedPercent ?? 0) >= 80 && (info().usedPercent ?? 0) < 90,
                    "text-foreground": (info().usedPercent ?? 0) < 80,
                  }}
                >
                  {info().maxTokens !== null
                    ? `${formatTokenCount(info().usedTokens ?? 0)} / ${formatTokenCount(info().maxTokens!)}`
                    : `${formatTokenCount(info().usedTokens ?? 0)} tok`}
                </Text>
              </View>
              <If when={info().usedPercent !== null}>
                <View class="h-1 w-full overflow-hidden rounded-full bg-muted">
                  <View
                    class="h-full rounded-full"
                    classList={{
                      "bg-red-500": (info().usedPercent ?? 0) >= 90,
                      "bg-amber-500": (info().usedPercent ?? 0) >= 80 && (info().usedPercent ?? 0) < 90,
                      "bg-muted-foreground": (info().usedPercent ?? 0) < 80,
                    }}
                    style={{ width: `${Math.max(4, info().usedPercent ?? 0)}%` }}
                  />
                </View>
              </If>
              <If when={info().usage !== null}>
                <Text class="font-mono text-xs text-muted-foreground">
                  {info().usage!.cacheReadTokens > 0
                    ? `in ${formatTokenCount(info().usage!.inputTokens)} (${formatTokenCount(info().usage!.cacheReadTokens)} cached) · out ${formatTokenCount(info().usage!.outputTokens)}`
                    : `in ${formatTokenCount(info().usage!.inputTokens)} · out ${formatTokenCount(info().usage!.outputTokens)}`}
                </Text>
              </If>
            </View>
          </If>
        </View>
      )}
    </If>
  );

  const renderItem = (id: ThreadDetailsItemId) => {
    switch (id) {
      case "environment":
        return renderEnvironment();
      case "workspace":
        return renderWorkspace();
      case "scripts":
        return renderScripts();
      case "branch":
        return renderBranch();
      case "changes":
        return renderChanges();
      case "repositories":
        return renderRepositories();
      case "automations":
        return renderAutomations();
      case "lineage":
        return renderLineage();
      case "tasks":
        return renderTasks();
      case "context":
        return renderContext();
    }
  };

  return (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => open.set(next)}
      placement="bottom"
      align="end"
      offset={6}
      popupClass="w-80 overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-xl"
      trigger={
        <Button
          testID="header-thread-details"
          accessibilityLabel="Toggle thread details panel"
          selected={open()}
          class="size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          classList={{ "bg-accent": open() }}
        >
          <UiIcon name="squareMenu" class="size-4 tint-muted-foreground" />
        </Button>
      }
    >
      <View class="overflow-hidden">
        <View class="flex-row items-center justify-between border-b border-border/50 px-3 py-2">
          <Text class="text-xs font-medium text-muted-foreground">
            {customizing() ? "Show in thread details" : "Thread details"}
          </Text>
          <Button
            testID="thread-details-customize"
            accessibilityLabel="Choose what to show"
            selected={customizing()}
            class="size-6 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            classList={{ "bg-accent": customizing() }}
            onPress={() => customizing.set(!customizing())}
          >
            <UiIcon name="slidersHorizontal" class="size-3.5 tint-muted-foreground" />
          </Button>
        </View>

        <Scroll style={{ maxHeight: 460 }}>
          <If when={customizing()}>
            <View class="gap-0.5 p-1.5" testID="thread-details-customize-menu">
              <Each of={THREAD_DETAILS_ITEMS} key={(item) => item.id}>
                {(item) => (
                  <Button
                    testID={`thread-details-toggle-${item().id}`}
                    accessibilityState={{ checked: visibility()[item().id] }}
                    class={compactRowClass}
                    onPress={() => toggleItem(item().id)}
                  >
                    <View
                      class="size-4 shrink-0 items-center justify-center rounded border"
                      classList={{
                        "border-primary bg-primary": visibility()[item().id],
                        "border-border bg-background": !visibility()[item().id],
                      }}
                    >
                      <If when={visibility()[item().id]}>
                        <UiIcon name="check" class="size-2.5 tint-primary-foreground" />
                      </If>
                    </View>
                    <Text class="min-w-0 flex-1 truncate text-xs text-foreground">
                      {item().label}
                    </Text>
                  </Button>
                )}
              </Each>
              <View class="mt-1 border-t border-border/50 pt-1">
                <Button
                  testID="thread-details-reset"
                  disabled={isDefaultVisibility()}
                  class={compactRowClass}
                  onPress={resetVisibility}
                >
                  <UiIcon name="rotateCcw" class="size-3.5 shrink-0 tint-muted-foreground" />
                  <Text
                    class="text-xs"
                    classList={{
                      "text-muted-foreground/50": isDefaultVisibility(),
                      "text-foreground": !isDefaultVisibility(),
                    }}
                  >
                    Reset to default
                  </Text>
                </Button>
              </View>
            </View>
          </If>

          <If when={!customizing()}>
            <View>
              <Each of={activeSections()} key={(section) => section.key}>
                {(section, index) => (
                  <View
                    class="px-1.5 py-1.5"
                    classList={{ "border-t border-border/50": index() > 0 }}
                  >
                    <View class="gap-0.5">
                      <Each of={section().items} key={(item) => item.id}>
                        {(item) => renderItem(item().id)}
                      </Each>
                    </View>
                  </View>
                )}
              </Each>

              <If when={activeSections().length === 0}>
                <View class="p-1.5">
                  <Button
                    testID="thread-details-empty-customize"
                    class={rowClass}
                    onPress={() => customizing.set(true)}
                  >
                    <UiIcon name="slidersHorizontal" class="size-3.5 shrink-0 tint-muted-foreground" />
                    <Text class="text-xs font-medium text-muted-foreground">
                      Choose what to show
                    </Text>
                  </Button>
                </View>
              </If>
            </View>
          </If>
        </Scroll>
      </View>
    </Popover>
  );
}
