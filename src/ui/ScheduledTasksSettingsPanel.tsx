// Settings → Scheduled Tasks: lists, edits, triggers and creates scheduled prompts.
// State and actions live in the dialog-owned controller from scheduledTasksSettings.ts.

import type { ViewRef } from "nsh";
import { computed, Text, View } from "nsh";
import {
  Badge,
  Button,
  CardContent,
  FieldLabel,
  Input,
  Select,
  Separator,
  Spinner,
  Textarea,
} from "nsh-shadcn";

import type { EnvironmentId, RuntimeMode, ScheduledThreadStrategy, WorkspaceMode } from "../contracts";
import { RUNTIME_MODES } from "./logic";
import type { ScheduledTasksSettings } from "./scheduledTasksSettings";
import type { SettingsTargetId } from "./settingsSearch";
import {
  NoServerNotice,
  RUNTIME_MODE_ITEMS,
  SettingsField,
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  SettingsSwitch,
  TargetAnchor,
  ToneAlert,
  WORKSPACE_MODES,
  WORKSPACE_MODE_ITEMS,
  badgeToneClass,
  formatTimestamp,
} from "./SettingsPrimitives";
import { HoverButton, UiIcon } from "./icons";

const SCHEDULE_KIND_ITEMS = [
  { value: "cron", title: "Cron expression" },
  { value: "one-shot", title: "One-shot ISO" },
];

const SCHEDULED_THREAD_STRATEGY_ITEMS = [
  { value: "reuse", title: "Reuse thread" },
  { value: "new_thread", title: "New thread per run" },
];

function threadStrategyBadgeLabel(strategy: ScheduledThreadStrategy | undefined): string {
  return strategy === "new_thread" ? "New thread" : "Reuse thread";
}

const DEFAULT_OVERRIDE_VALUE = "__default__";

const OPTIONAL_RUNTIME_MODE_ITEMS = [
  { value: DEFAULT_OVERRIDE_VALUE, title: "Server default" },
  ...RUNTIME_MODE_ITEMS,
];

const OPTIONAL_WORKSPACE_MODE_ITEMS = [
  { value: DEFAULT_OVERRIDE_VALUE, title: "Server default" },
  ...WORKSPACE_MODE_ITEMS,
];

export interface ScheduledTasksSettingsPanelProps {
  tasks: ScheduledTasksSettings;
  environmentId: EnvironmentId | null;
  /** Shows the scope badge on the Prompt row while Settings is scoped to one project. */
  showPromptScopeBadge: boolean;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onRefresh: () => void;
  onOpenPairing?: () => void;
}

export function ScheduledTasksSettingsPanel(props: ScheduledTasksSettingsPanelProps) {
  const tasks = props.tasks;

  const projectItems = computed(() =>
    tasks.projects().map((project) => ({ value: project.id, title: project.title })),
  );

  const selectedProjectLabel = computed(() => {
    const id = tasks.draft.projectId();
    if (id === null) return "Select project";
    return tasks.projects().find((project) => project.id === id)?.title ?? id;
  });

  const projectTitleFor = (projectId: string | null): string => {
    if (projectId === null) return "Topic";
    return tasks.projects().find((project) => project.id === projectId)?.title ?? projectId;
  };

  return (
    <View class="gap-5">
      <SettingsSectionHeading
        title="Scheduled Tasks"
        description="Automate recurring cron prompts or one-shot runs on the active server."
        actionLabel={tasks.loading() ? "Loading…" : "Refresh"}
        actionBusy={tasks.loading()}
        actionDisabled={tasks.loading() || props.environmentId === null}
        onAction={props.onRefresh}
        actionTestID="settings-tasks-refresh"
      />

      <If
        when={props.environmentId !== null}
        else={<NoServerNotice onOpenPairing={props.onOpenPairing} />}
      >
        <View class="gap-5">
          <ToneAlert message={tasks.error()} />
          <ToneAlert message={tasks.success()} tone="success" />

          <TargetAnchor
            id="scheduled-tasks"
            highlighted={props.highlightedTargetId === "scheduled-tasks"}
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label={`Tasks (${tasks.tasks().length})`}
              description="Enable, trigger immediately, or delete scheduled prompts."
            >
              <If
                when={tasks.tasks().length > 0}
                else={
                  <CardContent class="py-6">
                    <Text class="text-sm text-muted-foreground">
                      {tasks.loading()
                        ? "Loading scheduled tasks…"
                        : "No scheduled tasks yet. Create one below."}
                    </Text>
                  </CardContent>
                }
              >
                <Each of={tasks.tasks()} key={(task) => task.id}>
                  {(task, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator />
                      </If>
                      <View class="gap-3 px-6 py-4">
                        <View class="flex-row items-start justify-between gap-4">
                          <View class="flex-1 min-w-0 gap-1.5">
                            <View class="flex-row flex-wrap items-center gap-2">
                              <Text class="text-sm font-medium text-foreground truncate">
                                {task().name}
                              </Text>
                              <Badge
                                label={projectTitleFor(task().projectId)}
                                variant="secondary"
                              />
                              <If when={task().cronExpression}>
                                {(cron) => (
                                  <Badge
                                    label={cron()}
                                    variant="outline"
                                    class={`font-mono ${badgeToneClass("info")}`}
                                  />
                                )}
                              </If>
                              <If when={!task().cronExpression}>
                                <If when={task().runAt}>
                                  {(runAt) => (
                                    <Badge
                                      label={`At ${formatTimestamp(runAt())}`}
                                      variant="outline"
                                      class={badgeToneClass("info")}
                                    />
                                  )}
                                </If>
                              </If>
                              <Badge
                                label={threadStrategyBadgeLabel(task().threadStrategy)}
                                variant="secondary"
                              />
                              <If when={task().runtimeMode}>
                                {(mode) => (
                                  <Badge
                                    label={mode()}
                                    variant="secondary"
                                    class="font-mono"
                                  />
                                )}
                              </If>
                              <If when={task().workspaceMode}>
                                {(mode) => (
                                  <Badge
                                    label={mode()}
                                    variant="secondary"
                                    class="font-mono"
                                  />
                                )}
                              </If>
                            </View>
                            <Text class="text-sm text-foreground/90 select-text">
                              {task().prompt}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {`Last run: ${formatTimestamp(task().lastRunAt)} · Next run: ${formatTimestamp(task().nextRunAt)}`}
                            </Text>
                            <If when={task().lastError}>
                              {(err) => (
                                <Text class="text-xs text-destructive select-text">
                                  {`Last error: ${err()}`}
                                </Text>
                              )}
                            </If>
                          </View>
                          <View class="shrink-0 flex-row items-center gap-2">
                            <HoverButton
                              size="icon-sm"
                              variant={tasks.editingId() === task().id ? "secondary" : "ghost"}
                              accessibilityLabel={`Edit ${task().name}`}
                              onPress={() => tasks.toggleEdit(task())}
                              testID={`schedule-edit-${task().id}`}
                            ><UiIcon name="squarePen" class="size-3.5 shrink-0 text-current" /></HoverButton>
                            <SettingsSwitch
                              checked={task().enabled}
                              onChange={(checked) => void tasks.toggleEnabled(task(), checked)}
                              accessibilityLabel={`Toggle ${task().name}`}
                              testID={`settings-task-toggle-${task().id}`}
                            />
                          </View>
                        </View>

                        <View class="flex-row items-center gap-2">
                          <Button
                            size="sm"
                            variant="outline"
                            label={tasks.runningId() === task().id ? "Running…" : "Run now"}
                            disabled={tasks.runningId() !== null}
                            leading={
                              tasks.runningId() === task().id ? (
                                <Spinner class="size-3.5" />
                              ) : undefined
                            }
                            onPress={() => void tasks.runNow(task())}
                            testID={`settings-task-run-${task().id}`}
                          />
                          <Button
                            size="sm"
                            variant="destructive"
                            label={tasks.busyId() === task().id ? "Deleting…" : "Delete"}
                            disabled={tasks.busyId() !== null}
                            leading={
                              tasks.busyId() === task().id ? (
                                <Spinner class="size-3.5" />
                              ) : undefined
                            }
                            onPress={() => void tasks.remove(task())}
                            testID={`settings-task-delete-${task().id}`}
                          />
                        </View>

                        <If when={tasks.editingId() === task().id}>
                          <View class="mt-1 gap-3 rounded-lg border border-border bg-muted/30 p-4">
                            <View class="flex-row flex-wrap items-start gap-3">
                              <View class="flex-1 min-w-0 gap-1.5">
                                <FieldLabel label="Task name" />
                                <Input
                                  value={tasks.edit.name()}
                                  onChange={({ value }) => tasks.edit.name.set(value)}
                                  placeholder="e.g. Daily repo triage"
                                  testID={`schedule-edit-name-${task().id}`}
                                />
                              </View>
                              <View class="gap-1.5">
                                <FieldLabel label="Schedule mode" />
                                <Select
                                  items={SCHEDULE_KIND_ITEMS}
                                  value={tasks.edit.scheduleKind()}
                                  onValueChange={({ value }) => {
                                    if (value === "cron" || value === "one-shot") {
                                      tasks.edit.scheduleKind.set(value);
                                    }
                                  }}
                                  accessibilityLabel="Edit schedule mode"
                                  class="w-[172px]"
                                />
                              </View>
                            </View>

                            <View class="gap-1.5">
                              <FieldLabel
                                label={
                                  tasks.edit.scheduleKind() === "cron"
                                    ? "Cron expression"
                                    : "Run at (ISO timestamp)"
                                }
                              />
                              <Input
                                value={tasks.edit.scheduleValue()}
                                onChange={({ value }) => tasks.edit.scheduleValue.set(value)}
                                placeholder={
                                  tasks.edit.scheduleKind() === "cron"
                                    ? "0 9 * * *"
                                    : "2026-12-24T09:00:00Z"
                                }
                                class="font-mono"
                                testID={`schedule-edit-value-${task().id}`}
                              />
                            </View>

                            <View class="flex-row flex-wrap items-start gap-3">
                              <View class="gap-1.5">
                                <FieldLabel label="Thread strategy" />
                                <Select
                                  items={SCHEDULED_THREAD_STRATEGY_ITEMS}
                                  value={tasks.edit.threadStrategy()}
                                  onValueChange={({ value }) => {
                                    if (value === "reuse" || value === "new_thread") {
                                      tasks.edit.threadStrategy.set(value);
                                    }
                                  }}
                                  accessibilityLabel="Edit thread strategy"
                                  class="w-[180px]"
                                />
                              </View>
                              <View class="gap-1.5">
                                <FieldLabel label="Runtime mode" />
                                <Select
                                  items={OPTIONAL_RUNTIME_MODE_ITEMS}
                                  value={tasks.edit.runtimeMode() ?? DEFAULT_OVERRIDE_VALUE}
                                  onValueChange={({ value }) => {
                                    if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                                      tasks.edit.runtimeMode.set(null);
                                    } else if (RUNTIME_MODES.includes(value as RuntimeMode)) {
                                      tasks.edit.runtimeMode.set(value as RuntimeMode);
                                    }
                                  }}
                                  accessibilityLabel="Edit runtime mode"
                                  class="w-[196px]"
                                />
                              </View>
                              <View class="gap-1.5">
                                <FieldLabel label="Workspace mode" />
                                <Select
                                  items={OPTIONAL_WORKSPACE_MODE_ITEMS}
                                  value={tasks.edit.workspaceMode() ?? DEFAULT_OVERRIDE_VALUE}
                                  onValueChange={({ value }) => {
                                    if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                                      tasks.edit.workspaceMode.set(null);
                                    } else if (
                                      WORKSPACE_MODES.includes(value as WorkspaceMode)
                                    ) {
                                      tasks.edit.workspaceMode.set(value as WorkspaceMode);
                                    }
                                  }}
                                  accessibilityLabel="Edit workspace mode"
                                  class="w-[196px]"
                                />
                              </View>
                            </View>

                            <View class="gap-1.5">
                              <FieldLabel label="Prompt" />
                              <Textarea
                                value={tasks.edit.prompt()}
                                onChange={({ value }) => tasks.edit.prompt.set(value)}
                                placeholder="Summarize failing checks and open PRs…"
                                class="min-h-[84px]"
                                testID={`schedule-edit-prompt-${task().id}`}
                              />
                            </View>

                            <View class="flex-row items-center justify-end gap-2 pt-1">
                              <Button
                                size="default"
                                variant="ghost"
                                label="Cancel"
                                disabled={tasks.edit.saving()}
                                onPress={() => tasks.editingId.set(null)}
                              />
                              <Button
                                size="default"
                                variant="default"
                                label={tasks.edit.saving() ? "Saving…" : "Save changes"}
                                disabled={tasks.edit.saving()}
                                leading={tasks.edit.saving() ? <Spinner class="size-3.5" /> : undefined}
                                onPress={() => void tasks.saveEdit(task())}
                                testID={`schedule-edit-save-${task().id}`}
                              />
                            </View>
                          </View>
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
              </If>
            </SettingsGroup>
          </TargetAnchor>

          <TargetAnchor
            id="scheduled-task-new"
            highlighted={props.highlightedTargetId === "scheduled-task-new"}
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label="New Scheduled Task"
              description="Schedule a prompt using a cron expression or a single ISO timestamp."
            >
              <SettingsRow
                title="Project"
                description="Project context for the scheduled run."
                control={
                  <Select
                    items={projectItems()}
                    value={tasks.draft.projectId()}
                    onValueChange={({ value }) => tasks.draft.projectId.set(value)}
                    disabled={projectItems().length === 0}
                    placeholder={selectedProjectLabel()}
                    accessibilityLabel="Task project"
                    testID="settings-task-new-project"
                    class="w-[220px]"
                  />
                }
              />
              <SettingsRow
                title="Task name"
                description="Shown in the task list and notifications."
                control={
                  <View style={{ width: 248 }}>
                    <Input
                      value={tasks.draft.name()}
                      onChange={({ value }) => tasks.draft.name.set(value)}
                      placeholder="e.g. Daily repo triage"
                      testID="settings-task-new-name"
                    />
                  </View>
                }
              />
              <SettingsRow
                title="Schedule mode"
                description="Choose a recurring cron expression or a one-shot timestamp."
                control={
                  <Select
                    items={SCHEDULE_KIND_ITEMS}
                    value={tasks.draft.scheduleKind()}
                    onValueChange={({ value }) => {
                      if (value === "cron" || value === "one-shot") {
                        tasks.draft.scheduleKind.set(value);
                      }
                    }}
                    accessibilityLabel="Schedule mode"
                    testID="settings-task-new-schedule-kind"
                    class="w-[180px]"
                  />
                }
              />
              <SettingsRow
                title={
                  tasks.draft.scheduleKind() === "cron"
                    ? "Cron expression"
                    : "Run at (ISO timestamp)"
                }
                description={
                  tasks.draft.scheduleKind() === "cron"
                    ? "Five-field cron expression in UTC."
                    : "ISO-8601 timestamp for the one-shot run."
                }
                control={
                  <View style={{ width: 228 }}>
                    <Input
                      value={tasks.draft.scheduleValue()}
                      onChange={({ value }) => tasks.draft.scheduleValue.set(value)}
                      placeholder={
                        tasks.draft.scheduleKind() === "cron"
                          ? "0 9 * * *"
                          : "2026-12-24T09:00:00Z"
                      }
                      class="font-mono"
                      testID="settings-task-new-schedule-value"
                    />
                  </View>
                }
              />
              <SettingsRow
                title="Thread strategy"
                description="Reuse the same thread across runs or create a fresh thread each time."
                control={
                  <Select
                    items={SCHEDULED_THREAD_STRATEGY_ITEMS}
                    value={tasks.draft.threadStrategy()}
                    onValueChange={({ value }) => {
                      if (value === "reuse" || value === "new_thread") {
                        tasks.draft.threadStrategy.set(value);
                      }
                    }}
                    accessibilityLabel="Task thread strategy"
                    testID="settings-task-new-thread-strategy"
                    class="w-[220px]"
                  />
                }
              />
              <SettingsRow
                targetId="scheduled-task-runtime-mode"
                scope="project-or-environment"
                showScopeBadge
                highlighted={props.highlightedTargetId === "scheduled-task-runtime-mode"}
                onTargetRef={props.onTargetRef}
                title="Runtime mode"
                description="Optional permission mode override for scheduled runs."
                control={
                  <Select
                    items={OPTIONAL_RUNTIME_MODE_ITEMS}
                    value={tasks.draft.runtimeMode() ?? DEFAULT_OVERRIDE_VALUE}
                    onValueChange={({ value }) => {
                      if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                        tasks.draft.runtimeMode.set(null);
                      } else if (RUNTIME_MODES.includes(value as RuntimeMode)) {
                        tasks.draft.runtimeMode.set(value as RuntimeMode);
                      }
                    }}
                    accessibilityLabel="Task runtime mode"
                    testID="settings-task-new-runtime-mode"
                    class="w-[220px]"
                  />
                }
              />
              <SettingsRow
                targetId="scheduled-task-workspace-mode"
                scope="project-or-environment"
                showScopeBadge
                highlighted={props.highlightedTargetId === "scheduled-task-workspace-mode"}
                onTargetRef={props.onTargetRef}
                title="Workspace mode"
                description="Optional workspace isolation override for scheduled runs."
                control={
                  <Select
                    items={OPTIONAL_WORKSPACE_MODE_ITEMS}
                    value={tasks.draft.workspaceMode() ?? DEFAULT_OVERRIDE_VALUE}
                    onValueChange={({ value }) => {
                      if (value === null || value === DEFAULT_OVERRIDE_VALUE) {
                        tasks.draft.workspaceMode.set(null);
                      } else if (WORKSPACE_MODES.includes(value as WorkspaceMode)) {
                        tasks.draft.workspaceMode.set(value as WorkspaceMode);
                      }
                    }}
                    accessibilityLabel="Task workspace mode"
                    testID="settings-task-new-workspace-mode"
                    class="w-[220px]"
                  />
                }
              />
              <SettingsRow
                targetId="scheduled-task-prompt"
                scope="environment"
                showScopeBadge={props.showPromptScopeBadge}
                highlighted={props.highlightedTargetId === "scheduled-task-prompt"}
                onTargetRef={props.onTargetRef}
                title="Prompt"
                description="What the agent should do when the task runs."
              >
                <View class="gap-3">
                  <SettingsField
                    onInputRef={(el) => props.onControlRef("scheduled-task-prompt", el)}
                    value={tasks.draft.prompt()}
                    onChange={tasks.draft.prompt.set}
                    placeholder="Summarize failing checks and open PRs…"
                    multiline
                    minHeight={84}
                    testID="settings-task-new-prompt"
                  />
                  <View class="flex-row items-center justify-end gap-2">
                    <Button
                      variant="default"
                      size="default"
                      label={tasks.creating() ? "Creating…" : "Create task"}
                      disabled={tasks.creating()}
                      leading={tasks.creating() ? <Spinner class="size-3.5" /> : undefined}
                      onPress={() => void tasks.create()}
                      testID="settings-task-create"
                    />
                  </View>
                </View>
              </SettingsRow>
            </SettingsGroup>
          </TargetAnchor>
        </View>
      </If>
    </View>
  );
}
