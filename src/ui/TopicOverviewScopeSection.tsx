import type { Accessor } from "nsh";
import { computed, effect, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Button, Switch } from "nsh-shadcn";

import type {
  EnvironmentId,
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
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { CompactSelect, UiErrorBanner } from "./primitives";
import { TopicOverviewUsageSection } from "./TopicOverviewUsageSection";
import {
  formatLeadModeLabel,
  formatRuntimeCeilingLabel,
  type TopicEnforcementBadge,
} from "./topicUiLogic";

export interface TopicOverviewScopeSectionProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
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
  onChangeLinkProjectId: (value: string) => void;
  onLinkProject: () => void;
  onUpdateProjectBinding: (projectId: ProjectId, isPrimary: boolean, note: string) => void;
  onUnlinkProject: (projectId: ProjectId) => void;
  onUpdateTopicSetting: (patch: {
    leadMode?: TopicLeadMode;
    strictEnforcement?: boolean;
    workerRuntimeCeiling?: RuntimeMode;
    automationPaused?: boolean;
  }) => void;
  askGrants?: Accessor<readonly TopicAskGrant[]>;
  otherTopics?: Accessor<readonly TopicShell[]>;
  grantTargetTopicId?: Accessor<string>;
  onChangeGrantTargetTopicId?: (value: string) => void;
  onCreateAskGrant?: (targetTopicId: TopicId, scope: TopicAskGrantScope) => void;
  onRevokeAskGrant?: (grantId: TopicAskGrantId) => void;
}

export function TopicOverviewScopeSection(props: TopicOverviewScopeSectionProps) {
  return (
    <View class="min-w-0 flex flex-col gap-5 pb-10" testID="topic-scope-section">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Scope &amp; Sessions
        </Text>
      </View>

      <If when={props.scopeError() !== null}>
        <UiErrorBanner message={props.scopeError()} />
      </If>

      {/* Bound Projects — flat hairline-divided list */}
      <View class="min-w-0 flex flex-col gap-2">
        <View class="flex-row items-center gap-2">
          <Text class="text-xs font-medium text-foreground">Bound Projects</Text>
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
                const noteDraft = signal(binding().note);
                let lastSyncedNote = binding().note;
                effect(() => {
                  const serverNote = binding().note;
                  if (serverNote !== lastSyncedNote) {
                    lastSyncedNote = serverNote;
                    noteDraft.set(serverNote);
                  }
                });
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
                            <Button
                              variant="ghost"
                              size="xs"
                              label="Set Primary"
                              disabled={props.scopeBusy()}
                              class="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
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
                          <Button
                            variant="ghost"
                            size="xs"
                            label="Unlink"
                            disabled={props.scopeBusy()}
                            class="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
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
                            onChange={({ value }) => noteDraft.set(value)}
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
                            <Button
                              variant="outline"
                              size="xs"
                              label="Save"
                              disabled={props.scopeBusy()}
                              class="h-7 px-2.5 text-xs"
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
            <Button
              size="xs"
              variant="outline"
              label="Link Project"
              disabled={props.scopeBusy() || !props.linkProjectId()}
              class="h-7 px-2.5 text-xs"
              onPress={props.onLinkProject}
            />
          </View>
        </If>
      </View>

      {/* Topic Usage Summary — display only, honest boundaries */}
      <TopicOverviewUsageSection
        registry={props.registry}
        environmentId={props.environmentId}
        topicId={() => props.topic().id}
      />

      {/* Coordination Settings — flat aligned rows matching SettingsDialog rhythm */}
      <View class="min-w-0 flex flex-col border-t border-border/50 pt-5" testID="topic-coordination-settings">
        <Text class="pb-2 text-xs font-medium text-foreground">Coordination</Text>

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
            <Text class="text-xs font-medium text-foreground">Lead Enforcement</Text>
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
          class="min-w-0 flex flex-col gap-2 border-t border-border/50 pt-5"
          testID="topic-ask-grants-section"
        >
          <View class="flex-row items-center gap-2">
            <Text class="text-xs font-medium text-foreground">Cross-Topic Ask Access</Text>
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
                      <Button
                        variant="ghost"
                        size="xs"
                        label="Revoke"
                        disabled={props.scopeBusy()}
                        class="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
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
              <Button
                size="xs"
                variant="outline"
                label="Allow Always"
                disabled={props.scopeBusy() || !(props.grantTargetTopicId?.() ?? "")}
                class="h-7 px-2.5 text-xs"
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
    </View>
  );
}
