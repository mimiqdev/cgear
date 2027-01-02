import type { Accessor } from "nsh";
import { computed, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Switch } from "nsh-shadcn";

import type {
  ModelSelection,
  ProjectId,
  ProjectShell,
  RuntimeMode,
  TopicAskGrant,
  TopicAskGrantId,
  TopicAskGrantScope,
  TopicId,
  TopicLeadMode,
  TopicProjectBinding,
  TopicShell,
} from "../contracts";
import { UiIcon } from "./icons";
import { CompactSelect, UiButton, UiErrorBanner } from "./primitives";
import { buildAutoTurnBudgetItems, isTopicArchived } from "./topicOverviewHelpers";
import {
  formatLeadModeLabel,
  formatRuntimeCeilingLabel,
  type LeadModelOption,
  type TopicEnforcementBadge,
} from "./topicUiLogic";

export interface TopicOverviewScopeSectionProps {
  topic: Accessor<TopicShell>;
  boundProjects: Accessor<readonly TopicProjectBinding[]>;
  allUserProjects: Accessor<readonly ProjectShell[]>;
  unlinkedProjects: Accessor<readonly ProjectShell[]>;
  linkProjectId: Accessor<string>;
  scopeBusy: Accessor<boolean>;
  scopeError: Accessor<string | null>;
  enforcementBadge: Accessor<TopicEnforcementBadge>;
  effectiveWorkerCeiling: Accessor<RuntimeMode>;
  sessionCeiling: Accessor<RuntimeMode>;
  allowedCeilings: Accessor<readonly RuntimeMode[]>;
  leadModelOptions: Accessor<readonly LeadModelOption[]>;
  onChangeLinkProjectId: (value: string) => void;
  onLinkProject: () => void;
  projectNoteDrafts: Accessor<Readonly<Record<string, string>>>;
  onChangeProjectNoteDraft: (projectId: ProjectId, value: string) => void;
  onUpdateProjectBinding: (projectId: ProjectId, isPrimary: boolean, note: string) => void;
  onUnlinkProject: (projectId: ProjectId) => void;
  onUpdateTopicSetting: (patch: {
    leadMode?: TopicLeadMode;
    strictEnforcement?: boolean;
    workerRuntimeCeiling?: RuntimeMode;
    automationPaused?: boolean;
    autoDreamEnabled?: boolean;
    maxAutoTurnsPerHumanTurn?: number;
    defaultModelSelection?: ModelSelection;
    clearDefaultModel?: boolean;
  }) => void;
  askGrants?: Accessor<readonly TopicAskGrant[]>;
  otherTopics?: Accessor<readonly TopicShell[]>;
  grantTargetTopicId?: Accessor<string>;
  onChangeGrantTargetTopicId?: (value: string) => void;
  onCreateAskGrant?: (targetTopicId: TopicId, scope: TopicAskGrantScope) => void;
  onRevokeAskGrant?: (grantId: TopicAskGrantId) => void;

  // Session & Topic maintenance
  canRolloverLead: Accessor<boolean>;
  rolloverBusy: Accessor<boolean>;
  exportBusy: Accessor<boolean>;
  archiveBusy: Accessor<boolean>;
  restoreBusy: Accessor<boolean>;
  onRolloverSession: () => void;
  onExportMarkdown: () => void;
  onArchiveTopic: () => void;
  onRestoreTopic: () => void;
}

export function TopicOverviewScopeSection(props: TopicOverviewScopeSectionProps) {
  const budgetItems = computed(() =>
    buildAutoTurnBudgetItems(props.topic().maxAutoTurnsPerHumanTurn),
  );
  const currentDefaultModelValue = computed(() => {
    const sel = props.topic().defaultModelSelection;
    if (!sel) return "";
    const match = props
      .leadModelOptions()
      .find((opt) => opt.instanceId === sel.instanceId && opt.modelId === sel.model);
    return match?.value ?? "";
  });
  const archived = computed(() => isTopicArchived(props.topic()));

  return (
    <View
      class="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-6 pb-12"
      testID="topic-scope-section"
    >
      <If when={props.scopeError() !== null}>
        <UiErrorBanner message={props.scopeError()} />
      </If>

      {/* Bound Projects — full management */}
      <View class="min-w-0 flex flex-col gap-2.5 border-b border-border/60 pb-6">
        <View class="flex-row items-center gap-2">
          <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Bound Projects
          </Text>
          <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
            {`${props.boundProjects().length}`}
          </Text>
        </View>

        <If when={props.boundProjects().length === 0}>
          <Text class="py-1 text-xs text-muted-foreground">
            No projects linked yet.
          </Text>
        </If>

        <If when={props.boundProjects().length > 0}>
          <View class="min-w-0 flex flex-col" testID="topic-bound-projects-list">
            <Each of={props.boundProjects()} key={(b) => b.projectId}>
              {(binding, idx) => {
                const projTitle = computed(
                  () =>
                    props.allUserProjects().find((p) => p.id === binding().projectId)?.title ??
                    binding().projectId,
                );
                const isMulti = computed(() => props.boundProjects().length >= 2);
                const noteDraft = computed(
                  () => props.projectNoteDrafts()[binding().projectId] ?? binding().note,
                );
                const noteDirty = computed(() => noteDraft().trim() !== binding().note.trim());
                return (
                  <View class="min-w-0 flex-col">
                    <If when={idx() > 0}>
                      <View class="h-px bg-border/40" />
                    </If>
                    <View class="-mx-2 flex flex-col gap-2 rounded-md px-2 py-2.5 transition-colors hover:bg-accent/25">
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="flex-row items-center gap-2 min-w-0 flex-1">
                          <UiIcon name="folder" class="size-3.5 shrink-0 tint-muted-foreground" />
                          <Text class="truncate text-xs font-medium text-foreground">
                            {projTitle()}
                          </Text>
                          <If when={binding().isPrimary}>
                            <View class="shrink-0 rounded bg-primary/10 px-1.5 py-0.5">
                              <Text class="text-[10px] font-medium leading-none text-primary">
                                Primary
                              </Text>
                            </View>
                          </If>
                        </View>
                        <View class="flex-row items-center gap-1 shrink-0">
                          <If when={isMulti() && !binding().isPrimary}>
                            <UiButton
                              variant="ghost"
                              size="xs"
                              label="Set Primary"
                              disabled={props.scopeBusy()}
                              class="px-2 text-[11px]"
                              testID={`topic-overview-set-primary-${binding().projectId}`}
                              onPress={() =>
                                props.onUpdateProjectBinding(
                                  binding().projectId,
                                  true,
                                  noteDraft(),
                                )
                              }
                            />
                          </If>
                          <UiButton
                            variant="ghost"
                            size="xs"
                            label="Unlink"
                            disabled={props.scopeBusy()}
                            class="px-2 text-[11px] hover:text-destructive"
                            onPress={() => props.onUnlinkProject(binding().projectId)}
                          />
                        </View>
                      </View>
                      <If when={isMulti()}>
                        <View class="flex-row items-center gap-1.5 pl-5">
                          <Input
                            class="h-7 flex-1 rounded-md border border-border/50 bg-muted/25 px-2.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:bg-background"
                            placeholder="One-line repo role (e.g. Backend API, Web UI)…"
                            value={noteDraft()}
                            disabled={props.scopeBusy()}
                            testID={`topic-overview-project-note-${binding().projectId}`}
                            onChange={({ value }) =>
                              props.onChangeProjectNoteDraft(binding().projectId, value)
                            }
                            onSubmit={() => {
                              if (noteDirty() && !props.scopeBusy()) {
                                props.onUpdateProjectBinding(
                                  binding().projectId,
                                  binding().isPrimary,
                                  noteDraft(),
                                );
                              }
                            }}
                          />
                          <If when={noteDirty()}>
                            <UiButton
                              variant="primary"
                              size="xs"
                              label="Save"
                              disabled={props.scopeBusy()}
                              class="h-7 px-2.5"
                              testID={`topic-overview-save-note-${binding().projectId}`}
                              onPress={() =>
                                props.onUpdateProjectBinding(
                                  binding().projectId,
                                  binding().isPrimary,
                                  noteDraft(),
                                )
                              }
                            />
                          </If>
                        </View>
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={props.unlinkedProjects().length > 0}>
          <View class="flex-row flex-wrap items-center gap-2 pt-1.5">
            <CompactSelect
              size="sm"
              class="w-56"
              value={props.linkProjectId()}
              onValueChange={({ value }) => props.onChangeLinkProjectId(value ?? "")}
              items={[
                { value: "", title: "Select project to link..." },
                ...props.unlinkedProjects().map((p) => ({ value: p.id, title: p.title })),
              ]}
            />
            <UiButton
              size="xs"
              variant="secondary"
              label="Link Project"
              disabled={props.scopeBusy() || !props.linkProjectId()}
              class="h-7 px-2.5"
              onPress={props.onLinkProject}
            />
          </View>
        </If>
      </View>

      {/* Coordination Settings */}
      <View
        class="min-w-0 flex flex-col border-b border-border/60 pb-4"
        testID="topic-coordination-settings"
      >
        <Text class="pb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Coordination &amp; Enforcement
        </Text>

        {/* Lead Mode */}
        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Lead Mode</Text>
            <Text class="text-[11px] leading-relaxed text-muted-foreground">
              {props.topic().leadMode === "full"
                ? "Full Coordinator: runs in the bound primary project with Lead runtime permissions and MCP orchestration."
                : "Read-only Coordinator: runs in topic scratch with read-only gating and delegates edits to Workers."}
            </Text>
          </View>
          <View class="shrink-0">
            <CompactSelect
              size="sm"
              class="w-40"
              value={props.topic().leadMode}
              disabled={props.scopeBusy()}
              onValueChange={({ value }) => {
                if (value === "read_only" || value === "full") {
                  props.onUpdateTopicSetting({ leadMode: value });
                }
              }}
              items={[
                { value: "read_only", title: formatLeadModeLabel("read_only") },
                { value: "full", title: formatLeadModeLabel("full") },
              ]}
            />
          </View>
        </View>

        <View class="h-px bg-border/40" />

        {/* Lead Enforcement */}
        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Strict Enforcement</Text>
            <Text
              class="text-[11px] leading-relaxed"
              classList={{
                "text-destructive":
                  props.topic().leadMode !== "full" && props.enforcementBadge().strictConflict,
                "text-muted-foreground":
                  props.topic().leadMode === "full" || !props.enforcementBadge().strictConflict,
              }}
            >
              {props.topic().leadMode === "full"
                ? "Only applies to Read-only Coordinator mode."
                : `Current provider gating: ${props.enforcementBadge().label}`}
            </Text>
          </View>
          <View class="shrink-0">
            <Switch
              checked={props.topic().strictEnforcement}
              disabled={props.scopeBusy() || props.topic().leadMode === "full"}
              testID="topic-settings-strict-enforcement"
              onCheckedChange={({ checked }) =>
                props.onUpdateTopicSetting({ strictEnforcement: checked })
              }
            />
          </View>
        </View>

        <View class="h-px bg-border/40" />

        {/* Worker Execution Ceiling */}
        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Worker Execution Ceiling</Text>
            <Text class="text-[11px] leading-relaxed text-muted-foreground">
              {props.effectiveWorkerCeiling() !== props.topic().workerRuntimeCeiling
                ? `Configured: ${formatRuntimeCeilingLabel(props.topic().workerRuntimeCeiling)} (capped by session ceiling: ${formatRuntimeCeilingLabel(props.sessionCeiling())}).`
                : "Maximum runtime permission granted to delegated Workers."}
            </Text>
          </View>
          <View class="shrink-0">
            <CompactSelect
              size="sm"
              class="w-40"
              value={props.effectiveWorkerCeiling()}
              onValueChange={({ value }) => {
                if (value) {
                  props.onUpdateTopicSetting({ workerRuntimeCeiling: value as RuntimeMode });
                }
              }}
              items={props.allowedCeilings().map((mode) => ({
                value: mode,
                title: formatRuntimeCeilingLabel(mode),
              }))}
            />
          </View>
        </View>

        <View class="h-px bg-border/40" />

        {/* Auto-advance Budget */}
        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Auto-advance Budget</Text>
            <Text class="text-[11px] leading-relaxed text-muted-foreground">
              Maximum autonomous Lead turns allowed per human message before pausing.
            </Text>
          </View>
          <View class="shrink-0">
            <CompactSelect
              size="sm"
              class="w-40"
              value={String(props.topic().maxAutoTurnsPerHumanTurn)}
              disabled={props.scopeBusy()}
              onValueChange={({ value }) => {
                const parsed = Number.parseInt(value ?? "", 10);
                if (Number.isFinite(parsed) && parsed > 0) {
                  props.onUpdateTopicSetting({ maxAutoTurnsPerHumanTurn: parsed });
                }
              }}
              items={budgetItems()}
            />
          </View>
        </View>

        <If when={props.leadModelOptions().length > 0}>
          <View class="h-px bg-border/40" />
          <View class="flex-row items-center justify-between gap-4 py-3">
            <View class="min-w-0 flex-1 flex-col gap-0.5">
              <Text class="text-xs font-medium text-foreground">Default Lead Model</Text>
              <Text class="text-[11px] leading-relaxed text-muted-foreground">
                Default provider and model used for new Lead sessions in this Topic.
              </Text>
            </View>
            <View class="shrink-0">
              <CompactSelect
                size="sm"
                class="w-48"
                value={currentDefaultModelValue()}
                disabled={props.scopeBusy()}
                onValueChange={({ value }) => {
                  if (!value) {
                    props.onUpdateTopicSetting({ clearDefaultModel: true });
                    return;
                  }
                  const opt = props.leadModelOptions().find((o) => o.value === value);
                  if (opt) {
                    props.onUpdateTopicSetting({
                      defaultModelSelection: {
                        instanceId: opt.instanceId,
                        model: opt.modelId,
                        options: [],
                      },
                    });
                  }
                }}
                items={[
                  { value: "", title: "Provider default" },
                  ...props.leadModelOptions().map((opt) => ({
                    value: opt.value,
                    title: opt.title,
                  })),
                ]}
              />
            </View>
          </View>
        </If>

        <View class="h-px bg-border/40" />

        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Auto-Dreaming</Text>
            <Text class="text-[11px] leading-relaxed text-muted-foreground">
              Let Pi consolidate memory while idle, at most once a day after 5 Workers finish or 10 human turns.
            </Text>
          </View>
          <Switch
            testID="topic-settings-auto-dream"
            accessibilityLabel="Auto-Dreaming"
            checked={props.topic().autoDreamEnabled}
            disabled={props.scopeBusy()}
            onCheckedChange={({ checked }) => props.onUpdateTopicSetting({ autoDreamEnabled: checked })}
          />
        </View>
        <View class="h-px bg-border/40" />

        {/* Automation Paused */}
        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Automation Paused</Text>
            <Text class="text-[11px] leading-relaxed text-muted-foreground">
              Pause automatic wakeups while keeping manual Lead chat active.
            </Text>
          </View>
          <View class="shrink-0">
            <Switch
              checked={props.topic().automationPaused}
              disabled={props.scopeBusy()}
              onCheckedChange={({ checked }) =>
                props.onUpdateTopicSetting({ automationPaused: checked })
              }
            />
          </View>
        </View>
      </View>

      {/* Cross-Topic Ask Permissions */}
      <If when={props.askGrants !== undefined}>
        <View
          class="min-w-0 flex flex-col gap-2 border-b border-border/60 pb-6"
          testID="topic-ask-grants-section"
        >
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Cross-Topic Ask Access
            </Text>
            <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
              {`${(props.askGrants?.() ?? []).filter((g) => !g.revokedAt && (g.scope === "always" || !g.consumedAt)).length}`}
            </Text>
          </View>
          <Text class="text-[11px] leading-relaxed text-muted-foreground">
            Control which other Topics in this environment this Lead is allowed to ask read-only questions. Revoking takes effect immediately.
          </Text>

          <If
            when={
              (props.askGrants?.() ?? []).filter(
                (g) => !g.revokedAt && (g.scope === "always" || !g.consumedAt),
              ).length === 0
            }
          >
            <Text class="py-1 text-xs text-muted-foreground">
              No active grants. First ask to another Topic will prompt for approval in Needs You.
            </Text>
          </If>

          <View class="min-w-0 flex flex-col" testID="topic-ask-grants-list">
            <Each
              of={(props.askGrants?.() ?? []).filter(
                (g) => !g.revokedAt && (g.scope === "always" || !g.consumedAt),
              )}
              key={(g) => g.id}
            >
              {(grant, idx) => {
                const targetTitle = computed(
                  () =>
                    (props.otherTopics?.() ?? []).find((t) => t.id === grant().targetTopicId)
                      ?.title ?? grant().targetTopicId,
                );
                return (
                  <View class="min-w-0 flex-col">
                    <If when={idx() > 0}>
                      <View class="h-px bg-border/40" />
                    </If>
                    <View
                      class="flex-row items-center justify-between gap-2 py-2"
                      testID={`topic-ask-grant-row-${grant().targetTopicId}`}
                    >
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Text class="truncate text-xs font-medium text-foreground">
                          {targetTitle()}
                        </Text>
                        <View class="shrink-0 rounded bg-muted px-1.5 py-0.5">
                          <Text class="text-[10px] font-medium leading-none text-muted-foreground">
                            {grant().scope === "always" ? "Always" : "Once"}
                          </Text>
                        </View>
                      </View>
                      <UiButton
                        variant="danger"
                        size="xs"
                        label="Revoke"
                        disabled={props.scopeBusy()}
                        class="px-2.5"
                        testID={`topic-ask-grant-revoke-${grant().id}`}
                        onPress={() => props.onRevokeAskGrant?.(grant().id)}
                      />
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>

          <If
            when={
              props.onCreateAskGrant !== undefined &&
              (props.otherTopics?.() ?? []).filter((t) => t.status !== "archived").length > 0
            }
          >
            <View class="flex-row flex-wrap items-center gap-2 pt-1">
              <CompactSelect
                size="sm"
                class="w-56"
                value={props.grantTargetTopicId?.() ?? ""}
                onValueChange={({ value }) => props.onChangeGrantTargetTopicId?.(value ?? "")}
                items={[
                  { value: "", title: "Allow asking Topic..." },
                  ...(props.otherTopics?.() ?? [])
                    .filter((t) => t.status !== "archived")
                    .map((t) => ({ value: t.id, title: t.title })),
                ]}
              />
              <UiButton
                size="xs"
                variant="secondary"
                label="Allow Always"
                disabled={props.scopeBusy() || !(props.grantTargetTopicId?.() ?? "")}
                class="h-7 px-2.5"
                testID="topic-ask-grant-add-always"
                onPress={() => {
                  const target = props.grantTargetTopicId?.() ?? "";
                  if (target) props.onCreateAskGrant?.(target, "always");
                }}
              />
            </View>
          </If>
        </View>
      </If>

      {/* Maintenance & Lifecycle */}
      <View class="min-w-0 flex flex-col gap-1" testID="topic-maintenance-section">
        <Text class="pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Session &amp; Maintenance
        </Text>

        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Rollover Lead Session</Text>
            <Text class="text-[11px] text-muted-foreground">
              Start a fresh Lead session epoch while preserving Topic Brief and Memory.
            </Text>
          </View>
          <UiButton
            variant="secondary"
            size="xs"
            leading={<UiIcon name="rotateCcw" class="size-3 shrink-0 tint-foreground" />}
            label={props.rolloverBusy() ? "Rolling over…" : "Rollover Session"}
            disabled={!props.canRolloverLead() || props.rolloverBusy()}
            class="h-7 px-2.5"
            testID="topic-rollover-session"
            onPress={props.onRolloverSession}
          />
        </View>

        <View class="h-px bg-border/40" />

        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">Export Markdown</Text>
            <Text class="text-[11px] text-muted-foreground">
              {props.boundProjects().length === 0
                ? "Bind a project to export Topic Brief and Memory as Markdown."
                : "Write Topic Brief and Memory snapshot to the primary bound project."}
            </Text>
          </View>
          <UiButton
            variant="secondary"
            size="xs"
            leading={<UiIcon name="download" class="size-3 shrink-0 tint-foreground" />}
            label={
              props.exportBusy()
                ? "Exporting..."
                : props.boundProjects().length === 0
                  ? "Bind a project"
                  : "Export Markdown"
            }
            disabled={props.exportBusy() || props.boundProjects().length === 0}
            class="h-7 px-2.5"
            testID="topic-overview-export-md"
            onPress={props.onExportMarkdown}
          />
        </View>

        <View class="h-px bg-border/40" />

        <View class="flex-row items-center justify-between gap-4 py-3">
          <View class="min-w-0 flex-1 flex-col gap-0.5">
            <Text class="text-xs font-medium text-foreground">
              {archived() ? "Restore Topic" : "Archive Topic"}
            </Text>
            <Text class="text-[11px] text-muted-foreground">
              {archived()
                ? "Return this Topic and its Lead session to active view."
                : "Hide this Topic from active lists without deleting history."}
            </Text>
          </View>
          <If
            when={archived()}
            else={
              <UiButton
                variant="secondary"
                size="xs"
                leading={<UiIcon name="archive" class="size-3 shrink-0 tint-foreground" />}
                label={props.archiveBusy() ? "Archiving..." : "Archive Topic"}
                disabled={props.archiveBusy()}
                class="h-7 px-2.5"
                testID="topic-overview-archive"
                onPress={props.onArchiveTopic}
              />
            }
          >
            <UiButton
              variant="secondary"
              size="xs"
              label={props.restoreBusy() ? "Restoring..." : "Restore Topic"}
              disabled={props.restoreBusy()}
              class="h-7 px-2.5"
              testID="topic-settings-restore"
              onPress={props.onRestoreTopic}
            />
          </If>
        </View>
      </View>
    </View>
  );
}
