import { computed, effect, setColorScheme, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  CiCheckStatus,
  PullRequestInfo,
  PullRequestReviewState,
  RunRecord,
  ThreadGoal,
  ThreadGoalAction,
  ThreadGoalStatus,
  TokenUsage,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { describeError } from "./logic";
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

function prReviewLabel(review: PullRequestReviewState): string | null {
  switch (review) {
    case "approved":
      return "Approved";
    case "changes_requested":
      return "Changes";
    case "review_required":
      return "Review";
    case "commented":
      return "Commented";
    case "none":
      return null;
  }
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
  const actionBusy = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  let lastThreadId: string | null = null;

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
  const branch = computed(() => activeThread()?.workspace?.branch ?? null);
  const linkOrigin = computed(() => activeThread()?.linkOrigin ?? null);
  const handoff = computed(() => activeThread()?.handoff ?? null);
  const prSnapshot = computed(() => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return null;
    return props.registry.getThreadPullRequest(envId, threadId);
  });
  const pullRequest = computed(() => prSnapshot()?.pullRequest ?? null);
  const prRefreshing = signal(false);

  const refreshPullRequest = async (force = false) => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (envId === null || threadId === null) return;
    prRefreshing.set(true);
    try {
      await props.registry.fetchThreadPullRequest(envId, threadId, force);
    } catch {
      // Non-fatal: workspaces without a remote or offline gh should not block chat.
    } finally {
      prRefreshing.set(false);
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
    actionError.set(null);
    titleDraft.set(thread.title);
    editingTitle.set(true);
  };

  const cancelRename = () => {
    editingTitle.set(false);
    titleDraft.set("");
  };

  const commitRename = async () => {
    if (actionBusy() !== null) return;
    const thread = activeThread();
    const environmentId = props.registry.activeEnvironmentId();
    if (thread === null || environmentId === null) return;
    const nextTitle = titleDraft().trim();
    if (nextTitle === "") {
      actionError.set("Thread title cannot be empty.");
      return;
    }
    if (nextTitle === thread.title) {
      cancelRename();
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
      <View class="h-11 shrink-0 flex-row items-center gap-2 px-4">
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          <If when={parentId() !== null}>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <Button
                onPress={goToParent}
                accessibilityLabel="Go to parent thread"
                testID="back-to-parent"
                class="rounded-sm px-1 py-0.5 hover:bg-accent/80"
              >
                <Text class="text-xs text-muted-foreground hover:text-foreground">
                  {`← ${parentThread()?.title ?? "Parent"}`}
                </Text>
              </Button>
              <Text class="text-xs text-muted-foreground/50">/</Text>
            </View>
          </If>

          <If when={editingTitle() && activeThread() !== null}>
            <View class="flex-1 min-w-0 flex-row items-center gap-1">
              <Input
                value={titleDraft()}
                onChange={({ value }) => titleDraft.set(value)}
                onSubmit={() => void commitRename()}
                onKeyDown={(event) => {
                  if (!event.isComposing && event.key === "Escape") {
                    cancelRename();
                  }
                }}
                autoFocus
                submitBehavior="submit"
                placeholder="Thread title"
                accessibilityLabel="Thread title"
                testID="header-rename-input"
                class="h-7 flex-1 min-w-0 rounded-md border border-ring bg-background px-2 text-sm font-medium text-foreground"
              />
              <UiIconButton
                icon="check"
                size="xs"
                tone="primary"
                accessibilityLabel="Save thread title"
                disabled={actionBusy() !== null}
                onPress={() => void commitRename()}
                testID="header-rename-save"
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Cancel rename"
                onPress={cancelRename}
                testID="header-rename-cancel"
              />
            </View>
          </If>

          <If when={!editingTitle()}>
            <If when={activeThread() !== null}>
              <Button
                onPress={beginRename}
                accessibilityLabel="Rename thread"
                testID="header-title-button"
                class="min-w-0 shrink rounded-sm px-1 py-0.5 hover:bg-accent/70"
              >
                <Text class="truncate text-sm font-medium text-foreground">
                  {activeThread()?.title}
                </Text>
              </Button>
            </If>
            <If when={activeThread() === null}>
              <Text class="truncate text-sm font-medium text-foreground">mmq-studio</Text>
            </If>

            <If when={branch()}>
              {(branchName) => (
                <View
                  testID="header-branch"
                  class="shrink-0 flex-row items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5"
                >
                  <UiIcon name="gitBranch" class="size-3 shrink-0 tint-muted-foreground" />
                  <Text class="truncate text-xs font-mono text-muted-foreground">
                    {branchName()}
                  </Text>
                </View>
              )}
            </If>

            <If when={pullRequest()}>
              {(pr) => {
                const ciText = prCiSummary(pr());
                const reviewText = prReviewLabel(pr().reviewState);
                return (
                  <View
                    testID="header-pr-badge"
                    class="shrink-0 flex-row items-center gap-1 rounded-md border border-border/60 bg-muted/40 px-1.5 py-0.5"
                  >
                    <Button
                      onPress={() => openExternalUrl(pr().url)}
                      accessibilityLabel={`Open pull request #${pr().number}: ${pr().title}`}
                      testID="header-pr-link"
                      class="flex-row items-center gap-1 rounded-sm hover:opacity-80"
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
                      <If when={reviewText !== null}>
                        <Text
                          testID="header-pr-review"
                          class="text-xs"
                          classList={{
                            "text-emerald-600 dark:text-emerald-400":
                              pr().reviewState === "approved",
                            "text-red-600 dark:text-red-400":
                              pr().reviewState === "changes_requested",
                            "text-muted-foreground":
                              pr().reviewState !== "approved" &&
                              pr().reviewState !== "changes_requested",
                          }}
                        >
                          {reviewText}
                        </Text>
                      </If>
                    </Button>
                    <UiIconButton
                      icon="refresh"
                      size="xs"
                      accessibilityLabel="Refresh pull request status"
                      disabled={prRefreshing()}
                      onPress={() => void refreshPullRequest(true)}
                      testID="header-pr-refresh"
                    />
                  </View>
                );
              }}
            </If>

            <If when={isPinned()}>
              <Text
                testID="header-pinned"
                class="shrink-0 rounded-sm bg-muted/50 px-1.5 py-0.5 text-xs text-muted-foreground"
              >
                Pinned
              </Text>
            </If>
            <If when={linkOrigin()}>
              {(origin) => (
                <Text
                  testID="header-link-origin"
                  class="shrink-0 rounded-sm px-1.5 py-0.5 text-xs"
                  classList={{
                    "bg-amber-500/12 text-amber-700 dark:text-amber-300": origin().fenced,
                    "bg-sky-500/12 text-sky-700 dark:text-sky-300": !origin().fenced,
                  }}
                >
                  {origin().fenced ? "Linked · fenced" : "Linked"}
                </Text>
              )}
            </If>
            <If when={handoff()}>
              {(record) => (
                <Text
                  testID="header-handoff"
                  class="shrink-0 rounded-sm px-1.5 py-0.5 text-xs"
                  classList={{
                    "bg-red-500/12 text-red-700 dark:text-red-300":
                      record().status === "failed",
                    "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300":
                      record().status === "released" || record().status === "adopted",
                    "bg-amber-500/12 text-amber-700 dark:text-amber-300":
                      record().status !== "failed" &&
                      record().status !== "released" &&
                      record().status !== "adopted",
                  }}
                >
                  Handoff
                </Text>
              )}
            </If>
          </If>
        </View>

        <View class="shrink-0 flex-row items-center gap-1">
          <If when={latestUsage()}>
            {(usage) => (
              <Text
                testID="header-token-usage"
                class="mr-1 shrink-0 text-xs font-mono text-muted-foreground"
              >
                {`${formatTokenCount(usage().totalTokens)} tok`}
              </Text>
            )}
          </If>
          <If when={activeThread() !== null}>
            <UiIconButton
              icon="pin"
              size="sm"
              active={isPinned()}
              accessibilityLabel={isPinned() ? "Unpin thread" : "Pin thread"}
              disabled={actionBusy() !== null}
              onPress={() => void togglePin()}
              testID="header-pin-button"
            />
            <UiIconButton
              icon="gitFork"
              size="sm"
              accessibilityLabel="Fork thread"
              disabled={actionBusy() !== null}
              onPress={() => void forkCurrentThread()}
              testID="header-fork-button"
            />
            <UiIconButton
              icon="arrowRightLeft"
              size="sm"
              accessibilityLabel="Open thread handoff dialog"
              onPress={() => props.onOpenHandoff?.()}
              testID="open-handoff"
            />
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
