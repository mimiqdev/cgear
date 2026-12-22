import { computed, effect, setColorScheme, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";

import type { RunRecord, ThreadGoalAction, ThreadGoalStatus, TokenUsage } from "../contracts";
import type { ClientRegistry, ThemePreference } from "../runtime";
import {
  connectionMeta,
  currentEffortValue,
  describeError,
  environmentById,
  findModelInfoForSelection,
  formatHostPort,
  modelLabelForSelection,
  runtimeModeLabel,
  thinkingLabel,
  threadStatusMeta,
  type Tone,
} from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

export interface ChatHeaderProps {
  registry: ClientRegistry;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  onOpenHandoff?: () => void;
  onOpenCommandPalette?: () => void;
}

const THEME_CYCLE: readonly ThemePreference[] = ["system", "dark", "light"];

function themeLabel(theme: ThemePreference): string {
  switch (theme) {
    case "system":
      return "Theme: Auto";
    case "dark":
      return "Theme: Dark";
    case "light":
      return "Theme: Light";
  }
}

function goalStatusMeta(status: ThreadGoalStatus): {
  label: string;
  tone: Tone;
} {
  switch (status) {
    case "active":
      return { label: "Goal · Active", tone: "info" };
    case "paused":
      return { label: "Goal · Paused", tone: "warning" };
    case "completed":
      return { label: "Goal · Completed", tone: "success" };
    case "cancelled":
      return { label: "Goal · Cancelled", tone: "neutral" };
  }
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

export function ChatHeader(props: ChatHeaderProps) {
  const editingTitle = signal(false);
  const titleDraft = signal("");
  const actionBusy = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  let lastThreadId: string | null = null;

  const store = computed(() => props.registry.activeStore());
  const environments = computed(() => props.registry.environments());
  const activeEnvironment = computed(() =>
    environmentById(environments(), props.registry.activeEnvironmentId()),
  );
  const activeEnvironmentHost = computed(() => {
    const environment = activeEnvironment();
    return environment === null ? null : formatHostPort(environment);
  });
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const connectionStatus = computed(() => connectionMeta(connectionState()));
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
  const project = computed(() => {
    const thread = activeThread();
    if (thread === null) return null;
    return store()?.projects().find((entry) => entry.id === thread.projectId) ?? null;
  });
  const parentId = computed(() => activeThread()?.lineage.parentThreadId ?? null);
  const parentThread = computed(() => {
    const id = parentId();
    if (id === null) return null;
    return threads().find((thread) => thread.id === id) ?? null;
  });
  const delegationText = computed(() => {
    const thread = activeThread();
    const id = thread?.lineage.parentThreadId ?? null;
    if (thread === null || id === null) return null;
    const origin = parentThread()?.title ?? `thread ${id.slice(0, 8)}`;
    if (thread.lineage.relationshipToParent === "subagent") {
      return `Subagent delegated from ${origin}`;
    }
    if (thread.lineage.relationshipToParent === "fork") {
      return `Forked from ${origin}`;
    }
    return `Delegated from ${origin}`;
  });
  const status = computed(() => {
    const thread = activeThread();
    return thread === null ? null : threadStatusMeta(thread.status);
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
  const theme = computed(() => props.registry.theme());
  const modelSummary = computed(() => {
    const thread = activeThread();
    if (thread === null) return "";
    return modelLabelForSelection(store(), thread.modelSelection);
  });
  const thinkingSummary = computed(() => {
    const thread = activeThread();
    if (thread === null) return null;
    const effort = currentEffortValue(
      findModelInfoForSelection(store(), thread.modelSelection),
      thread.modelSelection,
    );
    return effort === null ? null : thinkingLabel(effort.value);
  });

  effect(() => {
    setColorScheme(props.registry.theme());
  });

  effect(() => {
    const threadId = props.registry.activeThreadId();
    if (threadId !== lastThreadId) {
      lastThreadId = threadId;
      editingTitle.set(false);
      titleDraft.set("");
      actionError.set(null);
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

  const cycleTheme = () => {
    const current = theme();
    const idx = THEME_CYCLE.indexOf(current);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length] ?? "system";
    setColorScheme(next);
    void props.registry.setTheme(next).catch((themeError) => {
      actionError.set(describeError(themeError));
    });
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
    <View class="shrink-0 border-b border-border/80 bg-background">
      <View class="gap-1.5 px-4 py-2">
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <If when={project() !== null}>
              <Text class="text-xs text-muted-foreground truncate">
                {project()?.title}
              </Text>
              <Text class="text-xs text-muted-foreground/60">/</Text>
            </If>
            <If when={parentId() !== null}>
              <Button
                onPress={goToParent}
                accessibilityLabel="Go to parent thread"
                class="rounded-sm px-1 hover:bg-accent"
              >
                <Text class="text-xs text-muted-foreground">
                  {parentThread()?.title ?? "Parent thread"}
                </Text>
              </Button>
              <Text class="text-xs text-muted-foreground/60">/</Text>
            </If>

            <If when={editingTitle() && activeThread() !== null}>
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <Input
                  value={titleDraft()}
                  onChange={({ value }) => titleDraft.set(value)}
                  onSubmit={() => void commitRename()}
                  autoFocus
                  submitBehavior="submit"
                  placeholder="Thread title"
                  testID="header-rename-input"
                  class="flex-1 min-w-0 rounded-md border border-ring bg-background px-2 py-0.5 text-sm font-semibold text-foreground"
                />
                <UiButton
                  size="xs"
                  variant="primary"
                  label="Save"
                  busy={actionBusy() === "rename"}
                  disabled={actionBusy() !== null}
                  onPress={() => void commitRename()}
                  testID="header-rename-save"
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="Cancel"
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
                  class="min-w-0 rounded-sm px-1 py-0.5 hover:bg-accent"
                >
                  <Text class="truncate text-sm font-semibold text-foreground">
                    {activeThread()?.title}
                  </Text>
                </Button>
              </If>
              <If when={activeThread() === null}>
                <Text class="text-sm font-semibold text-foreground truncate">mmq-studio</Text>
              </If>
            </If>

            <If when={isPinned()}>
              <UiBadge label="Pinned" tone="accent" testID="header-pinned" />
            </If>
            <If when={status() !== null}>
              <UiBadge label={status()?.label ?? ""} tone={status()?.tone} />
            </If>
            <If when={branch()}>
              {(branchName) => (
                <UiBadge label={branchName()} tone="neutral" mono testID="header-branch" />
              )}
            </If>
            <If when={linkOrigin()}>
              {(origin) => (
                <UiBadge
                  label={origin().fenced ? "Linked · fenced" : "Linked"}
                  tone={origin().fenced ? "warning" : "info"}
                  testID="header-link-origin"
                />
              )}
            </If>
            <If when={handoff()}>
              {(record) => (
                <UiBadge
                  label="Handoff"
                  tone={
                    record().status === "failed"
                      ? "danger"
                      : record().status === "released" || record().status === "adopted"
                        ? "success"
                        : "warning"
                  }
                  testID="header-handoff"
                />
              )}
            </If>
            <If when={(activeThread()?.archivedAt ?? null) !== null}>
              <UiBadge label="Archived" tone="neutral" />
            </If>
          </View>

          <UiButton
            size="xs"
            variant="ghost"
            label={themeLabel(theme())}
            accessibilityLabel="Cycle color theme"
            onPress={cycleTheme}
            testID="header-theme-toggle"
          />
          <UiButton
            size="xs"
            variant="secondary"
            label="⌘K"
            mono
            accessibilityLabel="Open command palette"
            onPress={() => props.onOpenCommandPalette?.()}
            testID="header-command-palette"
          />

          <View class="flex-row items-center gap-2 rounded-md border border-border/80 bg-card px-2 py-1 shadow-sm">
            <View class="gap-0 min-w-0">
              <Text class="text-xs font-medium text-foreground truncate">
                {activeEnvironment()?.displayName ?? "No server"}
              </Text>
              <If when={activeEnvironmentHost()}>
                {(host) => (
                  <Text class="text-xs font-mono text-muted-foreground">{host()}</Text>
                )}
              </If>
            </View>
            <If when={activeEnvironment() !== null}>
              <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
            </If>
          </View>
          <UiButton
            size="sm"
            variant={props.inspectorOpen === true ? "primary" : "secondary"}
            selected={props.inspectorOpen === true}
            label={props.inspectorOpen === true ? "Hide inspector" : "Inspector"}
            accessibilityLabel="Toggle inspector panel"
            onPress={() => props.onToggleInspector?.()}
            testID="toggle-inspector"
          />
        </View>

        <If when={goal()}>
          {(currentGoal) => (
            <View
              testID="header-goal-bar"
              class="flex-row flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1.5"
            >
              <UiBadge
                label={goalStatusMeta(currentGoal().status).label}
                tone={goalStatusMeta(currentGoal().status).tone}
                testID="header-goal-status"
              />
              <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                {currentGoal().objective}
              </Text>
              <Text class="shrink-0 text-xs font-mono text-muted-foreground">
                {`iter ${currentGoal().iterations}`}
              </Text>
              <If when={currentGoal().status === "active"}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Pause"
                  disabled={actionBusy() !== null}
                  busy={actionBusy() === "goal"}
                  onPress={() => void updateGoal({ type: "pause" })}
                  testID="header-goal-pause"
                />
              </If>
              <If when={currentGoal().status === "paused"}>
                <UiButton
                  size="xs"
                  variant="primary"
                  label="Resume"
                  disabled={actionBusy() !== null}
                  busy={actionBusy() === "goal"}
                  onPress={() => void updateGoal({ type: "resume" })}
                  testID="header-goal-resume"
                />
              </If>
              <UiButton
                size="xs"
                variant="ghost"
                label="Clear"
                disabled={actionBusy() !== null}
                busy={actionBusy() === "goal"}
                onPress={() => void updateGoal({ type: "clear" })}
                testID="header-goal-clear"
              />
            </View>
          )}
        </If>

        <If when={activeThread() !== null}>
          <View class="flex-row flex-wrap items-center gap-2">
            <If when={delegationText() !== null}>
              <UiButton
                size="xs"
                variant="secondary"
                label="Back to parent"
                onPress={goToParent}
                testID="back-to-parent"
              />
              <Text class="text-xs text-muted-foreground">{delegationText()}</Text>
            </If>
            <View class="flex-1" />
            <Text class="text-xs font-mono text-muted-foreground">{modelSummary()}</Text>
            <If when={thinkingSummary() !== null}>
              <Text class="text-xs text-muted-foreground">
                {`· ${thinkingSummary()}`}
              </Text>
            </If>
            <Text class="text-xs text-muted-foreground">
              {`· ${runtimeModeLabel(activeThread()?.runtimeMode ?? "approval-required")}`}
            </Text>
            <If when={latestUsage()}>
              {(usage) => (
                <UiBadge
                  label={`${formatTokenCount(usage().totalTokens)} tok`}
                  tone="neutral"
                  mono
                  testID="header-token-usage"
                />
              )}
            </If>
            <UiButton
              size="xs"
              variant="ghost"
              label="Rename"
              disabled={actionBusy() !== null}
              onPress={beginRename}
              testID="header-rename-button"
            />
            <UiButton
              size="xs"
              variant={isPinned() ? "primary" : "secondary"}
              label={isPinned() ? "Unpin" : "Pin"}
              busy={actionBusy() === "pin"}
              disabled={actionBusy() !== null}
              onPress={() => void togglePin()}
              testID="header-pin-button"
            />
            <UiButton
              size="xs"
              variant="secondary"
              label="Fork"
              busy={actionBusy() === "fork"}
              disabled={actionBusy() !== null}
              onPress={() => void forkCurrentThread()}
              testID="header-fork-button"
            />
            <UiButton
              size="xs"
              variant="secondary"
              label="Handoff"
              accessibilityLabel="Open thread handoff dialog"
              onPress={() => props.onOpenHandoff?.()}
              testID="open-handoff"
            />
          </View>
          <If when={handoff()?.status === "released"}>
            <View
              testID="header-readonly-banner"
              class="flex-row items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5"
            >
              <UiBadge label="Read-only" tone="warning" />
              <Text class="flex-1 text-xs text-amber-800 dark:text-amber-200">
                {`This thread was released to ${handoff()?.targetEnvironmentId ?? "another host"} and is read-only on this host.`}
              </Text>
            </View>
          </If>
        </If>

        <UiErrorBanner message={actionError()} />
      </View>
    </View>
  );
}
