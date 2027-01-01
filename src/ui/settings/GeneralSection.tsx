import type { ViewRef } from "nsh";
import { Text, View } from "nsh";
import { NumberInput } from "nsh/base";
import { Badge, Separator, Spinner } from "nsh-shadcn";

import type {
  EnvironmentId,
  OrchestratorMode,
  ProjectId,
  ProjectShell,
  RuntimeMode,
  ServerSettings,
  WorkspaceBackendKind,
  WorkspaceMode,
} from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { UiIcon } from "../icons";
import { LayerfsSettingsSection } from "../LayerfsSettingsSection";
import { RUNTIME_MODES, runtimeModeDescription } from "../logic";
import { UiButton, UiSelect } from "../primitives";
import { hasMixedSettingKey } from "../settingsScopeLogic";
import {
  projectResetScopeKey,
  type ProjectModelInheritanceModel,
  type SettingsTargetId,
} from "../settingsSearch";
import {
  NoServerNotice,
  RUNTIME_MODE_ITEMS,
  SettingsField,
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeading,
  SettingsSwitch,
  ToneAlert,
  WORKSPACE_MODES,
  WORKSPACE_MODE_ITEMS,
  badgeToneClass,
  badgeVariantForTone,
} from "../SettingsPrimitives";

const AUTO_COMPACT_ITEMS = [
  { value: "off", title: "Off" },
  { value: "60000", title: "60k tokens" },
  { value: "100000", title: "100k tokens" },
  { value: "150000", title: "150k tokens" },
  { value: "200000", title: "200k tokens" },
];

function autoCompactValue(tokens: number | null): string {
  if (tokens === null || tokens <= 0) return "off";
  return String(tokens);
}

const AUTO_COMPACT_IDLE_ITEMS = [
  { value: "off", title: "Off" },
  { value: "5", title: "5 min" },
  { value: "15", title: "15 min" },
  { value: "30", title: "30 min" },
  { value: "60", title: "60 min" },
];

function autoCompactIdleValue(minutes: number | null): string {
  if (minutes === null || minutes <= 0) return "off";
  return String(minutes);
}

export interface GeneralSectionProps {
  activeEnvironmentId: EnvironmentId | null;
  isAllMachinesScope?: boolean;
  registry?: Pick<ClientRegistry, "getWorkspaceBackends" | "refreshProjectLayerfsBase">;
  projects?: readonly ProjectShell[];
  settingsBase?: ServerSettings;
  scopedProject: ProjectShell | null;
  settingsLoading: boolean;
  settingsError: string | null;
  generalError: string | null;
  generalSuccess: string | null;
  mixedSettingKeys: readonly (keyof ServerSettings)[];
  defaultRuntimeMode: RuntimeMode;
  defaultWorkspaceMode: WorkspaceMode;
  autoTitleEnabled: boolean;
  keepAwakeWhileAgentsWork: boolean;
  continueThreadsAfterServerUpdate: boolean;
  fetchDraft: number | null;
  autoCompactThresholdTokens: number | null;
  autoCompactIdleMinutes: number | null;
  customInstructions: string;
  instructionsSaving: boolean;
  modelInheritance: ProjectModelInheritanceModel;
  inheritanceExpanded: boolean;
  resettingModelKeys: Record<string, boolean>;
  modelInheritanceError: string | null;
  modelInheritanceSuccess: string | null;
  pendingModelReset: {
    envId: EnvironmentId;
    projectId: ProjectId;
    projectTitle: string;
  } | null;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onControlRef: (id: SettingsTargetId, el: { focus: () => void } | null) => void;
  onRetryLoadSettings: () => void;
  onChangeRuntimeMode: (mode: RuntimeMode) => void;
  onChangeWorkspaceMode: (mode: WorkspaceMode) => void;
  onChangeWorkspaceBackend?: (backend: WorkspaceBackendKind) => void;
  onChangeOrchestratorMode?: (mode: OrchestratorMode) => void;
  onSaveLayerfsPaths?: (patch: {
    layerfsBin: string | null;
    layerfsRoot: string | null;
    layerfsIdleUnmountMinutes: number;
  }) => Promise<ServerSettings | null>;
  onToggleAutoTitle: (checked: boolean) => void;
  onToggleKeepAwake: (checked: boolean) => void;
  onToggleContinueAfterRestart: (checked: boolean) => void;
  onChangeFetchDraft: (value: number | null) => void;
  onCommitFetchInterval: (candidate?: number | null) => void;
  onChangeAutoCompactThreshold: (tokens: number | null) => void;
  onChangeAutoCompactIdle: (minutes: number | null) => void;
  onToggleInheritanceExpanded: () => void;
  onResetProjectDefaultModel: (project: Pick<ProjectShell, "id" | "title">) => void;
  onOpenProjectInProjects: (projectId: ProjectId) => void;
  onChangeCustomInstructions: (value: string) => void;
  onSaveCustomInstructions: () => void;
  onOpenImportSessions: () => void;
  onOpenPairing?: () => void;
}

export function GeneralSection(props: GeneralSectionProps) {
  return (
    <View class="gap-5" testID="settings-section-general">
      <SettingsSectionHeading
        title="General"
        description="Server-wide defaults for runtime mode, workspace isolation, compaction, git polling, and instructions."
      />

      <If
        when={props.activeEnvironmentId !== null}
        else={<NoServerNotice onOpenPairing={props.onOpenPairing} />}
      >
        <View class="gap-5">
          <ToneAlert
            message={props.settingsError}
            actionLabel="Retry"
            onAction={props.onRetryLoadSettings}
          />
          <ToneAlert message={props.generalError} />
          <ToneAlert message={props.generalSuccess} tone="success" />

          <SettingsGroup
            label="Server Defaults"
            description={
              props.settingsLoading
                ? "Loading defaults from the active server…"
                : "Environment-wide defaults applied to newly created threads on this server."
            }
          >
            <SettingsRow
              targetId="default-runtime-mode"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "defaultRuntimeMode")}
              highlighted={props.highlightedTargetId === "default-runtime-mode"}
              onTargetRef={props.onTargetRef}
              title="Default runtime mode"
              description={runtimeModeDescription(props.defaultRuntimeMode)}
              control={
                <UiSelect
                  items={RUNTIME_MODE_ITEMS}
                  value={props.defaultRuntimeMode}
                  onValueChange={({ value }) => {
                    if (value !== null && RUNTIME_MODES.includes(value as RuntimeMode)) {
                      props.onChangeRuntimeMode(value as RuntimeMode);
                    }
                  }}
                  accessibilityLabel="Default runtime mode"
                  testID="settings-default-runtime-mode"
                  class="w-[220px]"
                />
              }
            />
            <SettingsRow
              targetId="default-workspace-mode"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "defaultWorkspaceMode")}
              highlighted={props.highlightedTargetId === "default-workspace-mode"}
              onTargetRef={props.onTargetRef}
              title="Default workspace mode"
              description="Choose whether threads share the checkout or create an isolated git worktree."
              control={
                <UiSelect
                  items={WORKSPACE_MODE_ITEMS}
                  value={props.defaultWorkspaceMode}
                  onValueChange={({ value }) => {
                    if (value !== null && WORKSPACE_MODES.includes(value as WorkspaceMode)) {
                      props.onChangeWorkspaceMode(value as WorkspaceMode);
                    }
                  }}
                  accessibilityLabel="Default workspace mode"
                  testID="settings-default-workspace-mode"
                  class="w-[220px]"
                />
              }
            />
            <SettingsRow
              targetId="auto-title"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "autoTitleEnabled")}
              highlighted={props.highlightedTargetId === "auto-title"}
              onTargetRef={props.onTargetRef}
              title="Automatic thread titles"
              description="Automatically generate concise titles for new threads."
              control={
                <SettingsSwitch
                  checked={props.autoTitleEnabled}
                  onChange={props.onToggleAutoTitle}
                  accessibilityLabel="Auto title enabled"
                  testID="settings-auto-title"
                />
              }
            />
            <SettingsRow
              targetId="keep-awake"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "keepAwakeWhileAgentsWork")}
              highlighted={props.highlightedTargetId === "keep-awake"}
              onTargetRef={props.onTargetRef}
              title="Keep awake while agents work"
              description="Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep."
              control={
                <SettingsSwitch
                  checked={props.keepAwakeWhileAgentsWork}
                  onChange={props.onToggleKeepAwake}
                  accessibilityLabel="Keep awake while agents work"
                  testID="settings-keep-awake"
                />
              }
            />
            <SettingsRow
              targetId="continue-threads-after-restart"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(
                props.mixedSettingKeys,
                "continueThreadsAfterServerUpdate",
              )}
              highlighted={props.highlightedTargetId === "continue-threads-after-restart"}
              onTargetRef={props.onTargetRef}
              title="Continue threads after server restart"
              description="Automatically resume threads whose active turn was interrupted by a server restart."
              control={
                <SettingsSwitch
                  checked={props.continueThreadsAfterServerUpdate}
                  onChange={props.onToggleContinueAfterRestart}
                  accessibilityLabel="Continue threads after server restart"
                  testID="settings-continue-threads-after-restart"
                />
              }
            />
            <SettingsRow
              targetId="git-fetch-interval"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "automaticGitFetchInterval")}
              highlighted={props.highlightedTargetId === "git-fetch-interval"}
              onTargetRef={props.onTargetRef}
              title="Git fetch interval"
              description="Refresh remote branches while Changes is open. Set to 0 to disable background fetch."
              control={
                <View class="flex-row items-center gap-2">
                  <NumberInput
                    ref={(el) => props.onControlRef("git-fetch-interval", el)}
                    value={props.fetchDraft}
                    min={0}
                    step={5}
                    testID="settings-fetch-seconds"
                    accessibilityLabel="Git fetch interval in seconds"
                    onChange={({ value }) => {
                      props.onChangeFetchDraft(value);
                      if (
                        value !== null &&
                        Number.isFinite(value) &&
                        Number.isInteger(value) &&
                        value >= 0
                      ) {
                        props.onCommitFetchInterval(value);
                      }
                    }}
                    onSubmit={({ value }) => props.onCommitFetchInterval(value)}
                    onBlur={() => props.onCommitFetchInterval()}
                    class="h-9 w-36 flex-row items-center overflow-hidden rounded-md border border-input bg-background shadow-none focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 disabled:opacity-50"
                    inputClass="min-w-0 flex-1 bg-transparent px-2 text-center font-mono text-sm text-foreground placeholder:text-muted-foreground outline-none"
                    decrementButtonClass="h-full w-8 shrink-0 items-center justify-center border-r border-input hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                    incrementButtonClass="h-full w-8 shrink-0 items-center justify-center border-l border-input hover:bg-accent active:bg-accent/80 disabled:opacity-35"
                    decrementButton={
                      <Text class="text-sm font-medium leading-none text-foreground">−</Text>
                    }
                    incrementButton={<UiIcon name="plus" class="size-3.5 tint-foreground" />}
                  />
                  <Text class="text-xs text-muted-foreground">seconds</Text>
                </View>
              }
            />
            <SettingsRow
              targetId="auto-compact-threshold"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "autoCompactThresholdTokens")}
              highlighted={props.highlightedTargetId === "auto-compact-threshold"}
              onTargetRef={props.onTargetRef}
              title="Auto-compact threshold"
              description="Automatically compact idle threads once cumulative token usage crosses this threshold."
              control={
                <UiSelect
                  items={AUTO_COMPACT_ITEMS}
                  value={autoCompactValue(props.autoCompactThresholdTokens)}
                  onValueChange={({ value }) => {
                    if (value === null) return;
                    if (value === "off") {
                      props.onChangeAutoCompactThreshold(null);
                      return;
                    }
                    const parsed = Number(value);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      props.onChangeAutoCompactThreshold(parsed);
                    }
                  }}
                  accessibilityLabel="Auto-compact threshold"
                  testID="settings-auto-compact-threshold"
                  class="w-[168px]"
                />
              }
            />
            <SettingsRow
              targetId="auto-compact-idle"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "autoCompactIdleMinutes")}
              highlighted={props.highlightedTargetId === "auto-compact-idle"}
              onTargetRef={props.onTargetRef}
              title="Auto-compact idle window"
              description="Wait this long after the latest completed turn before auto-compacting an idle thread."
              control={
                <UiSelect
                  items={AUTO_COMPACT_IDLE_ITEMS}
                  value={autoCompactIdleValue(props.autoCompactIdleMinutes)}
                  onValueChange={({ value }) => {
                    if (value === null) return;
                    if (value === "off") {
                      props.onChangeAutoCompactIdle(null);
                      return;
                    }
                    const parsed = Number(value);
                    if (Number.isFinite(parsed) && parsed > 0) {
                      props.onChangeAutoCompactIdle(parsed);
                    }
                  }}
                  accessibilityLabel="Auto-compact idle window"
                  testID="settings-auto-compact-idle"
                  class="w-[168px]"
                />
              }
            />
          </SettingsGroup>

          <If when={props.settingsBase !== undefined && props.onChangeWorkspaceBackend !== undefined}>
            <LayerfsSettingsSection
              registry={props.registry}
              activeEnvironmentId={props.activeEnvironmentId}
              isAllMachinesScope={props.isAllMachinesScope}
              projects={props.projects ?? []}
              settingsBase={props.settingsBase!}
              settingsLoading={props.settingsLoading}
              showScopeBadge={props.scopedProject !== null}
              mixedBackend={hasMixedSettingKey(props.mixedSettingKeys, "defaultWorkspaceBackend")}
              mixedOrchestratorMode={hasMixedSettingKey(props.mixedSettingKeys, "orchestratorMode")}
              onChangeDefaultBackend={props.onChangeWorkspaceBackend!}
              onChangeOrchestratorMode={props.onChangeOrchestratorMode}
              onSaveLayerfsPaths={
                props.onSaveLayerfsPaths ?? (async () => null)
              }
            />
          </If>

          <SettingsGroup
            label="Project Model Overrides"
            description="New threads use the project model first, then the last model used for this project on this device, then the provider default."
          >
            <SettingsRow
              targetId="project-default-model"
              scope="project"
              showScopeBadge
              highlighted={props.highlightedTargetId === "project-default-model"}
              onTargetRef={props.onTargetRef}
              testID="settings-project-model-inheritance"
              title={
                props.scopedProject !== null
                  ? `Default model (${props.scopedProject.title})`
                  : "Default model"
              }
              description={
                props.scopedProject !== null
                  ? `Effective: ${props.modelInheritance.effectiveLabel}`
                  : props.modelInheritance.overridingProjects.length > 0
                    ? `Provider default: ${props.modelInheritance.providerDefaultLabel} · ${props.modelInheritance.overridingProjects.length} ${props.modelInheritance.overridingProjects.length === 1 ? "project override" : "project overrides"}`
                    : `Provider default: ${props.modelInheritance.providerDefaultLabel}`
              }
              control={
                <View class="flex-row items-center gap-2">
                  <Badge
                    label={props.modelInheritance.badgeLabel}
                    variant={badgeVariantForTone(props.modelInheritance.badgeTone)}
                    class={badgeToneClass(props.modelInheritance.badgeTone)}
                    testID="settings-project-model-badge"
                  />
                  <UiButton
                    ref={(el) => props.onControlRef("project-default-model", el)}
                    size="sm"
                    variant="secondary"
                    label={props.inheritanceExpanded ? "Hide sources" : "Sources"}
                    onPress={props.onToggleInheritanceExpanded}
                    accessibilityLabel="Show default model inheritance details"
                    testID="settings-inheritance-toggle-default-model"
                  />
                  <If
                    when={
                      props.scopedProject !== null &&
                      props.scopedProject.defaultModelSelection !== null
                    }
                  >
                    <UiButton
                      size="sm"
                      variant="ghost"
                      label={
                        props.resettingModelKeys[
                          projectResetScopeKey(
                            props.activeEnvironmentId!,
                            props.scopedProject!.id,
                          )
                        ]
                          ? "Resetting…"
                          : "Reset to inherit"
                      }
                      disabled={
                        props.resettingModelKeys[
                          projectResetScopeKey(
                            props.activeEnvironmentId!,
                            props.scopedProject!.id,
                          )
                        ] === true
                      }
                      leading={
                        props.resettingModelKeys[
                          projectResetScopeKey(
                            props.activeEnvironmentId!,
                            props.scopedProject!.id,
                          )
                        ] === true ? (
                          <Spinner class="size-3.5" />
                        ) : undefined
                      }
                      onPress={() => {
                        if (props.scopedProject !== null) {
                          props.onResetProjectDefaultModel(props.scopedProject);
                        }
                      }}
                      testID="settings-project-model-reset"
                    />
                  </If>
                  <If when={props.scopedProject !== null}>
                    <UiButton
                      size="sm"
                      variant="secondary"
                      label="Open in Projects"
                      onPress={() => {
                        if (props.scopedProject !== null) {
                          props.onOpenProjectInProjects(props.scopedProject.id);
                        }
                      }}
                      testID="settings-project-model-open-projects"
                    />
                  </If>
                </View>
              }
            >
              <If
                when={
                  props.modelInheritanceError !== null || props.modelInheritanceSuccess !== null
                }
              >
                <View class="gap-2">
                  <ToneAlert
                    message={props.modelInheritanceError}
                    actionLabel={
                      props.pendingModelReset !== null &&
                      props.pendingModelReset.envId === props.activeEnvironmentId
                        ? "Retry"
                        : undefined
                    }
                    onAction={() => {
                      if (props.pendingModelReset !== null) {
                        props.onResetProjectDefaultModel({
                          id: props.pendingModelReset.projectId,
                          title: props.pendingModelReset.projectTitle,
                        });
                      }
                    }}
                  />
                  <ToneAlert message={props.modelInheritanceSuccess} tone="success" />
                </View>
              </If>

              <If when={props.inheritanceExpanded}>
                <View
                  testID="settings-inheritance-panel-default-model"
                  class="gap-2.5 rounded-lg border border-border/50 bg-muted/20 p-3.5"
                >
                  <View class="gap-1">
                    <Each of={props.modelInheritance.layers} key={(layer) => layer.key}>
                      {(layer) => (
                        <View
                          class="flex-row items-center justify-between gap-3 rounded-md px-2.5 py-1.5"
                          classList={{
                            "bg-accent/70": layer().effective,
                          }}
                        >
                          <Text
                            class="min-w-0 truncate text-xs"
                            classList={{
                              "font-medium text-foreground": layer().effective,
                              "text-muted-foreground": !layer().effective,
                            }}
                          >
                            {layer().label}
                          </Text>
                          <View class="shrink-0 flex-row items-center gap-2">
                            <Text
                              class="text-xs font-mono"
                              classList={{
                                "font-medium text-foreground": layer().effective,
                                "text-muted-foreground": !layer().effective,
                              }}
                            >
                              {layer().value}
                            </Text>
                            <If when={layer().effective}>
                              <Badge
                                label="Active"
                                variant="outline"
                                class="border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:text-emerald-300"
                              />
                            </If>
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>

                  <If when={props.modelInheritance.mode === "environment"}>
                    <Separator class="bg-border/50" />
                    <View class="gap-1.5">
                      <Text class="px-2 text-xs font-medium text-muted-foreground">
                        Overridden by
                      </Text>
                      <If
                        when={props.modelInheritance.overridingProjects.length > 0}
                        else={
                          <Text class="px-2 text-xs text-muted-foreground">
                            No projects override the default model on this environment.
                          </Text>
                        }
                      >
                        <Each
                          of={props.modelInheritance.overridingProjects}
                          key={(entry) => entry.project.id}
                        >
                          {(entry) => (
                            <View
                              testID={`settings-override-row-${entry().project.id}`}
                              class="flex-row items-center justify-between gap-2 rounded-md px-2 py-1"
                            >
                              <View class="flex-1 min-w-0 flex-row items-center gap-2">
                                <UiButton
                                  size="xs"
                                  variant="ghost"
                                  label={entry().project.title}
                                  onPress={() =>
                                    props.onOpenProjectInProjects(entry().project.id)
                                  }
                                  testID={`settings-override-open-${entry().project.id}`}
                                  class="px-0 underline-offset-4 hover:underline"
                                />
                                <If when={entry().isArchived}>
                                  <Badge label="Archived" variant="secondary" />
                                </If>
                                <Text class="truncate font-mono text-xs text-muted-foreground">
                                  {entry().modelLabel}
                                </Text>
                              </View>
                              <UiButton
                                size="sm"
                                variant="ghost"
                                label={
                                  props.resettingModelKeys[
                                    projectResetScopeKey(
                                      props.activeEnvironmentId!,
                                      entry().project.id,
                                    )
                                  ]
                                    ? "Resetting…"
                                    : "Reset"
                                }
                                disabled={
                                  props.resettingModelKeys[
                                    projectResetScopeKey(
                                      props.activeEnvironmentId!,
                                      entry().project.id,
                                    )
                                  ] === true
                                }
                                onPress={() =>
                                  props.onResetProjectDefaultModel(entry().project)
                                }
                                testID={`settings-override-reset-${entry().project.id}`}
                              />
                            </View>
                          )}
                        </Each>
                      </If>
                    </View>
                  </If>
                </View>
              </If>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup label="Custom Instructions">
            <SettingsRow
              targetId="custom-instructions"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              mixed={hasMixedSettingKey(props.mixedSettingKeys, "customInstructions")}
              highlighted={props.highlightedTargetId === "custom-instructions"}
              onTargetRef={props.onTargetRef}
              title="Custom instructions"
              description="Optional instructions prepended to agent sessions on this server."
            >
              <View class="gap-3">
                <SettingsField
                  onInputRef={(el) => props.onControlRef("custom-instructions", el)}
                  value={props.customInstructions}
                  onChange={props.onChangeCustomInstructions}
                  placeholder="Optional instructions prepended to agent sessions on this server…"
                  multiline
                  minHeight={104}
                  testID="settings-custom-instructions"
                />
                <View class="flex-row items-center justify-end gap-2">
                  <UiButton
                    variant="primary"
                    size="md"
                    label={props.instructionsSaving ? "Saving…" : "Save instructions"}
                    disabled={props.instructionsSaving || props.settingsLoading}
                    leading={props.instructionsSaving ? <Spinner class="size-3.5" /> : undefined}
                    onPress={props.onSaveCustomInstructions}
                    testID="settings-save-instructions"
                  />
                </View>
              </View>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup label="Session Import">
            <SettingsRow
              targetId="import-cli-sessions"
              scope="environment"
              showScopeBadge={props.scopedProject !== null}
              highlighted={props.highlightedTargetId === "import-cli-sessions"}
              onTargetRef={props.onTargetRef}
              title="Import CLI agent sessions"
              description="Read-only scan of local Codex, Claude Code, and Antigravity transcripts."
            >
              <View class="flex-row items-center justify-end">
                <UiButton
                  variant="secondary"
                  size="md"
                  label="Import CLI sessions…"
                  disabled={props.activeEnvironmentId === null}
                  onPress={props.onOpenImportSessions}
                  testID="settings-open-import-sessions"
                />
              </View>
            </SettingsRow>
          </SettingsGroup>
        </View>
      </If>
    </View>
  );
}
