import type { PressEvent } from "nsh";
import { cleanup, computed, effect, setColorScheme, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";

import type {
  CiCheckStatus,
  PullRequestInfo,
  RunRecord,
  ThreadGoal,
  ThreadGoalAction,
  ThreadGoalStatus,
  TokenUsage,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { ICONS, UiIcon, UiIconButton } from "./icons";
import { describeError, dispatchChecked } from "./logic";
import { UiErrorBanner } from "./primitives";

export interface ChatHeaderProps {
  registry: ClientRegistry;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  onOpenHandoff?: () => void;
  onOpenCommandPalette?: () => void;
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
  let lastThreadId: string | null = null;
  let renameDismissed = false;
  let titleClickTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTitleClickTimer = () => {
    if (titleClickTimer !== null) {
      clearTimeout(titleClickTimer);
      titleClickTimer = null;
    }
  };

  cleanup(() => {
    clearTitleClickTimer();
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
  const prSnapshot = computed(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    return props.registry.getThreadPullRequest(envId, threadId);
  });
  const pullRequest = computed(() => prSnapshot()?.pullRequest ?? null);

  const refreshPullRequest = async (force = false) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    try {
      await props.registry.fetchThreadPullRequest(envId, threadId, force);
    } catch {
      // Non-fatal: workspaces without a remote or offline gh should not block chat.
    }
  };

  effect(() => {
    setColorScheme(props.registry.theme());
  });

  effect(() => {
    const threadId = props.registry.activeThreadId();
    const envId = props.registry.activeEnvironmentId();
    if (threadId !== lastThreadId) {
      lastThreadId = threadId;
      clearTitleClickTimer();
      renameDismissed = false;
      editingTitle.set(false);
      titleDraft.set("");
      actionError.set(null);
      if (envId !== null && threadId !== null) {
        void refreshPullRequest(false);
      }
    }
  });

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

  const openThreadMenu = (at?: { x: number; y: number }) => {
    const thread = activeThread();
    if (thread === null) return;
    menuOpen.set(true);
    const items: MenuItem[] = [
      {
        label: "Rename",
        icon: ICONS.pencil,
        disabled: actionBusy() !== null,
        onSelect: beginRename,
      },
      {
        label: isPinned() ? "Unpin" : "Pin",
        icon: ICONS.pin,
        disabled: actionBusy() !== null,
        onSelect: () => void togglePin(),
      },
      {
        label: "Fork thread",
        icon: ICONS.gitFork,
        disabled: actionBusy() !== null,
        onSelect: () => void forkCurrentThread(),
      },
      {
        label: "Handoff to peer",
        icon: ICONS.arrowRightLeft,
        onSelect: () => props.onOpenHandoff?.(),
      },
      {
        label: isArchived() ? "Restore" : "Archive",
        icon: ICONS.archive,
        disabled: actionBusy() !== null,
        onSelect: () => void toggleArchive(),
      },
      { type: "separator" },
      {
        label: "Command Palette",
        shortcut: "mod+k",
        icon: ICONS.command,
        onSelect: () => props.onOpenCommandPalette?.(),
      },
    ];
    try {
      const pending = Menu.popup(items, at);
      void pending.finally(() => menuOpen.set(false));
    } catch {
      menuOpen.set(false);
    }
  };

  const handleTitlePress = (event: PressEvent) => {
    if (event.clickCount >= 2) {
      clearTitleClickTimer();
      beginRename();
      return;
    }
    const at = { x: event.pagePosition.x, y: event.pagePosition.y + 6 };
    if (event.clickCount === 0) {
      openThreadMenu(at);
      return;
    }
    clearTitleClickTimer();
    titleClickTimer = setTimeout(() => {
      titleClickTimer = null;
      openThreadMenu(at);
    }, 200);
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

  return (
    <View class="shrink-0 border-b border-border/60 bg-background">
      <View class="h-[52px] shrink-0 flex-row items-center gap-2 px-4">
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
                <View
                  role="button"
                  accessibilityState={{ expanded: menuOpen() }}
                  accessibilityLabel={`Thread actions for ${thread().title}`}
                  testID="header-title-button"
                  onPress={handleTitlePress}
                  onContextMenu={(event) => openThreadMenu(event.pagePosition)}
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
              )}
            </If>
            <If when={activeThread() === null}>
              <Text class="truncate text-sm font-medium text-foreground">mmq-studio</Text>
            </If>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1.5">
          <If when={pullRequest()}>
            {(pr) => {
              const ciText = prCiSummary(pr());
              return (
                <Button
                  onPress={() => openExternalUrl(pr().url)}
                  accessibilityLabel={`Open pull request #${pr().number}: ${pr().title}`}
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
                  <If when={ciText !== null}>
                    <Text
                      testID="header-pr-ci"
                      class="text-xs font-mono"
                      classList={prCiColorClass(pr().ciStatus)}
                    >
                      {ciText}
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

          <UiIconButton
            icon="command"
            size="sm"
            accessibilityLabel="Open command palette"
            onPress={() => props.onOpenCommandPalette?.()}
            testID="header-command-palette"
          />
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

      <If when={actionError() !== null}>
        <View class="border-t border-border/50 px-4 py-1.5">
          <UiErrorBanner message={actionError()} />
        </View>
      </If>
    </View>
  );
}
