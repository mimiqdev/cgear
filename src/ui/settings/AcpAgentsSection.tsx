import type { ViewRef } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import {
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldDescription,
  FieldLabel,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type {
  AcpAgentConfig,
  EnvironmentId,
  ProviderInstanceDescriptor,
  ServerSettings,
} from "../../contracts";
import { UiIcon } from "../icons";
import { describeError } from "../logic";
import { UiBadge, UiButton } from "../primitives";
import {
  SettingsField,
  SettingsGroup,
  SettingsSwitch,
  TargetAnchor,
  ToneAlert,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";
import {
  buildAcpAgentConfig,
  buildAcpAgentListForDelete,
  buildAcpAgentListForToggle,
  buildAcpAgentListForUpsert,
  createAcpAgentDraftFromConfig,
  createEmptyAcpAgentDraft,
  formatAcpCommandPreview,
  hasValidationErrors,
  providerStatusDetail,
  providerStatusMeta,
  validateAcpAgentDraft,
  type AcpAgentDraft,
  type AcpAgentValidationErrors,
  type AcpAgentsUpdater,
  type AcpEnvEditMode,
} from "./acpAgentsHelpers";

export interface AcpAgentsSectionProps {
  activeEnvironmentId: EnvironmentId | null;
  isAllMachinesScope?: boolean;
  acpAgents: readonly AcpAgentConfig[];
  acpSettingsLoaded?: boolean;
  settingsError?: string | null;
  providers: readonly ProviderInstanceDescriptor[];
  settingsLoading: boolean;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onSaveAcpAgents: (update: AcpAgentsUpdater) => Promise<ServerSettings | null>;
  onRetryLoadSettings?: () => void;
}

const ENV_MODE_OPTIONS: ReadonlyArray<{ value: AcpEnvEditMode; label: string }> = [
  { value: "keep", label: "Keep existing" },
  { value: "replace", label: "Replace" },
  { value: "clear", label: "Clear" },
];

export function AcpAgentsSection(props: AcpAgentsSectionProps) {
  const sectionError = signal<string | null>(null);
  const sectionSuccess = signal<string | null>(null);
  const togglingIds = signal<Record<string, boolean>>({});

  const formOpen = signal(false);
  const formMode = signal<"add" | "edit">("add");
  const draft = signal<AcpAgentDraft>(createEmptyAcpAgentDraft());
  const validationErrors = signal<AcpAgentValidationErrors>({});
  const formError = signal<string | null>(null);
  const formSaving = signal(false);

  const deleteTarget = signal<AcpAgentConfig | null>(null);
  const deleteError = signal<string | null>(null);
  const deleting = signal(false);

  let sectionGen = 0;
  let lastScopeKey: string | null = null;

  cleanup(() => {
    sectionGen += 1;
  });

  const isStale = (envId: EnvironmentId, gen: number) =>
    gen !== sectionGen ||
    props.isAllMachinesScope === true ||
    props.activeEnvironmentId !== envId;

  effect(() => {
    const envId = props.activeEnvironmentId;
    const allMachines = props.isAllMachinesScope === true;
    const scopeKey = allMachines ? "__all_machines__" : (envId ?? "__none__");
    if (scopeKey !== lastScopeKey) {
      lastScopeKey = scopeKey;
      const gen = ++sectionGen;
      queueMicrotask(() => {
        if (gen !== sectionGen) return;
        sectionError.set(null);
        sectionSuccess.set(null);
        togglingIds.set({});
        formOpen.set(false);
        formError.set(null);
        formSaving.set(false);
        validationErrors.set({});
        deleteTarget.set(null);
        deleteError.set(null);
        deleting.set(false);
      });
    }
  });

  const controlsDisabled = computed(
    () =>
      props.isAllMachinesScope === true ||
      props.activeEnvironmentId === null ||
      props.settingsLoading ||
      props.acpSettingsLoaded === false ||
      (props.settingsError ?? null) !== null,
  );

  const providerByInstanceId = computed(() => {
    const map = new Map<string, ProviderInstanceDescriptor>();
    for (const provider of props.providers) {
      map.set(provider.instanceId, provider);
    }
    return map;
  });

  const updateDraft = (patch: Partial<AcpAgentDraft>) => {
    draft.update((prev) => ({ ...prev, ...patch }));
    formError.set(null);
  };

  const openAddDialog = () => {
    if (controlsDisabled()) return;
    formMode.set("add");
    draft.set(createEmptyAcpAgentDraft());
    validationErrors.set({});
    formError.set(null);
    sectionError.set(null);
    sectionSuccess.set(null);
    formOpen.set(true);
  };

  const openEditDialog = (agent: AcpAgentConfig) => {
    if (controlsDisabled()) return;
    formMode.set("edit");
    draft.set(createAcpAgentDraftFromConfig(agent));
    validationErrors.set({});
    formError.set(null);
    sectionError.set(null);
    sectionSuccess.set(null);
    formOpen.set(true);
  };

  const closeFormDialog = () => {
    if (formSaving()) return;
    formOpen.set(false);
  };

  const submitForm = async () => {
    const envId = props.activeEnvironmentId;
    if (envId === null || controlsDisabled() || formSaving()) return;
    const mode = formMode();
    const currentDraft = draft();
    const checked = validateAcpAgentDraft(currentDraft, props.acpAgents, mode);
    validationErrors.set(checked.errors);
    if (hasValidationErrors(checked.errors)) return;

    const gen = sectionGen;
    const nextAgent = buildAcpAgentConfig(
      currentDraft,
      mode,
      checked.parsedArgs,
      checked.parsedEnv,
    );

    formSaving.set(true);
    formError.set(null);
    sectionError.set(null);
    sectionSuccess.set(null);
    try {
      const saved = await props.onSaveAcpAgents((currentAgents) =>
        buildAcpAgentListForUpsert(currentAgents, nextAgent, mode),
      );
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        formOpen.set(false);
        sectionSuccess.set(
          mode === "add"
            ? `Added ACP agent "${nextAgent.displayName}".`
            : `Updated ACP agent "${nextAgent.displayName}".`,
        );
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      formError.set(describeError(error));
    } finally {
      if (!isStale(envId, gen)) {
        formSaving.set(false);
      }
    }
  };

  const toggleAgentEnabled = async (agent: AcpAgentConfig, enabled: boolean) => {
    const envId = props.activeEnvironmentId;
    if (envId === null || controlsDisabled()) return;
    if (togglingIds()[agent.instanceId]) return;
    const gen = sectionGen;

    togglingIds.update((prev) => ({ ...prev, [agent.instanceId]: true }));
    sectionError.set(null);
    sectionSuccess.set(null);
    try {
      const saved = await props.onSaveAcpAgents((currentAgents) =>
        buildAcpAgentListForToggle(currentAgents, agent.instanceId, enabled),
      );
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        sectionSuccess.set(
          `${enabled ? "Enabled" : "Disabled"} ACP agent "${agent.displayName}".`,
        );
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      sectionError.set(describeError(error));
    } finally {
      if (!isStale(envId, gen)) {
        togglingIds.update((prev) => {
          if (!(agent.instanceId in prev)) return prev;
          const next = { ...prev };
          delete next[agent.instanceId];
          return next;
        });
      }
    }
  };

  const openDeleteDialog = (agent: AcpAgentConfig) => {
    if (controlsDisabled()) return;
    deleteError.set(null);
    deleteTarget.set(agent);
  };

  const closeDeleteDialog = () => {
    if (deleting()) return;
    deleteTarget.set(null);
    deleteError.set(null);
  };

  const confirmDelete = async () => {
    const envId = props.activeEnvironmentId;
    const target = deleteTarget();
    if (envId === null || target === null || controlsDisabled() || deleting()) return;
    const gen = sectionGen;

    deleting.set(true);
    deleteError.set(null);
    sectionError.set(null);
    sectionSuccess.set(null);
    try {
      const saved = await props.onSaveAcpAgents((currentAgents) =>
        buildAcpAgentListForDelete(currentAgents, target.instanceId),
      );
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        deleteTarget.set(null);
        sectionSuccess.set(`Deleted ACP agent "${target.displayName}".`);
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      deleteError.set(describeError(error));
    } finally {
      if (!isStale(envId, gen)) {
        deleting.set(false);
      }
    }
  };

  return (
    <TargetAnchor
      id="acp-agents"
      highlighted={props.highlightedTargetId === "acp-agents"}
      onTargetRef={props.onTargetRef}
    >
      <View testID="settings-acp-agents-section">
        <SettingsGroup
          label={`Custom ACP Agents (${props.acpAgents.length})`}
          description="Register external ACP v1 agents for this server. Environment variables are write-only and never returned by the server."
          action={
            <UiButton
              size="sm"
              variant="secondary"
              label="Add agent"
              disabled={controlsDisabled()}
              leading={<UiIcon name="plus" class="size-3.5 shrink-0 tint-foreground" />}
              onPress={openAddDialog}
              testID="settings-acp-add"
            />
          }
        >
          <If
            when={props.isAllMachinesScope !== true}
            else={
              <View class="px-6 py-4" testID="settings-acp-all-machines-notice">
                <ToneAlert
                  tone="info"
                  message="Select a single server above to configure custom ACP agents."
                />
              </View>
            }
          >
            <View>
              <View class="gap-3 px-6 pt-4 pb-2">
                <ToneAlert
                  tone="info"
                  message="Applying persisted ACP agents via Refresh or startup requires --allow-provider-path-refresh with --max-permission full-access on the host server."
                />
                <If when={props.settingsError}>
                  {(err) => (
                    <ToneAlert
                      tone="error"
                      message={`Failed to load server settings: ${err()}. Reload before editing ACP agents.`}
                      actionLabel={props.onRetryLoadSettings ? "Retry" : undefined}
                      onAction={props.onRetryLoadSettings}
                    />
                  )}
                </If>
                <If
                  when={
                    !props.settingsError &&
                    props.acpSettingsLoaded === false &&
                    !props.settingsLoading
                  }
                >
                  <ToneAlert
                    tone="warning"
                    message="Settings for this server are not loaded yet. Reload settings before modifying ACP agents."
                    actionLabel={props.onRetryLoadSettings ? "Reload" : undefined}
                    onAction={props.onRetryLoadSettings}
                  />
                </If>
                <ToneAlert message={sectionError()} />
                <ToneAlert message={sectionSuccess()} tone="success" />
              </View>

              <If
                when={props.acpAgents.length > 0}
                else={
                  <CardContent class="py-6">
                    <Text class="text-sm text-muted-foreground">
                      No custom ACP agents configured for this server.
                    </Text>
                  </CardContent>
                }
              >
                <Each of={props.acpAgents} key={(agent) => agent.instanceId}>
                  {(agent, index) => {
                    const liveProvider = () => providerByInstanceId().get(agent().instanceId) ?? null;
                    const busyToggle = () => togglingIds()[agent().instanceId] === true;
                    return (
                      <View testID={`settings-acp-row-${agent().instanceId}`}>
                        <If when={index() > 0}>
                          <Separator class="bg-border/50" />
                        </If>
                        <View class="flex-row items-center justify-between gap-4 px-6 py-4">
                          <View class="flex-1 min-w-0 gap-1">
                            <View class="flex-row flex-wrap items-center gap-2">
                              <UiIcon name="plug" class="size-4 shrink-0 tint-muted-foreground" />
                              <Text class="text-sm font-medium text-foreground truncate">
                                {agent().displayName}
                              </Text>
                              <Text class="font-mono text-xs text-muted-foreground">
                                {agent().instanceId}
                              </Text>
                              <If
                                when={liveProvider()}
                                else={<UiBadge label="Not registered" tone="neutral" />}
                              >
                                {(provider) => (
                                  <UiBadge
                                    label={providerStatusMeta(provider().status).label}
                                    tone={providerStatusMeta(provider().status).tone}
                                  />
                                )}
                              </If>
                              <If when={!agent().enabled}>
                                <UiBadge label="Disabled" tone="neutral" />
                              </If>
                            </View>
                            <Text class="font-mono text-xs text-muted-foreground truncate select-text">
                              {formatAcpCommandPreview(agent())}
                            </Text>
                            <View class="flex-row flex-wrap items-center gap-3">
                              <If when={agent().defaultModel}>
                                {(model) => (
                                  <Text class="font-mono text-xs text-muted-foreground">
                                    {`Default model: ${model()}`}
                                  </Text>
                                )}
                              </If>
                              <If when={liveProvider()}>
                                {(provider) => (
                                  <Text class="font-mono text-xs text-muted-foreground">
                                    {`${provider().models.length} ${provider().models.length === 1 ? "model" : "models"}`}
                                  </Text>
                                )}
                              </If>
                            </View>
                            <If when={liveProvider() && providerStatusDetail(liveProvider()!.status)}>
                              {(detail) => (
                                <Text class="text-xs text-amber-700 dark:text-amber-300 select-text">
                                  {detail()}
                                </Text>
                              )}
                            </If>
                          </View>

                          <View class="flex-row items-center gap-2 shrink-0">
                            <SettingsSwitch
                              checked={agent().enabled}
                              onChange={(checked) => {
                                if (!busyToggle()) void toggleAgentEnabled(agent(), checked);
                              }}
                              accessibilityLabel={`Enable ${agent().displayName}`}
                              testID={`settings-acp-toggle-${agent().instanceId}`}
                            />
                            <UiButton
                              size="sm"
                              variant="secondary"
                              label="Edit"
                              disabled={controlsDisabled() || busyToggle()}
                              leading={<UiIcon name="pencil" class="size-3.5 shrink-0 tint-foreground" />}
                              onPress={() => openEditDialog(agent())}
                              testID={`settings-acp-edit-${agent().instanceId}`}
                            />
                            <UiButton
                              size="sm"
                              variant="ghost"
                              label="Delete"
                              disabled={controlsDisabled() || busyToggle()}
                              leading={<UiIcon name="trash" class="size-3.5 shrink-0 tint-destructive" />}
                              onPress={() => openDeleteDialog(agent())}
                              testID={`settings-acp-delete-${agent().instanceId}`}
                            />
                          </View>
                        </View>
                      </View>
                    );
                  }}
                </Each>
              </If>
            </View>
          </If>
        </SettingsGroup>

        <Dialog
          open={formOpen()}
          onOpenChange={({ open }) => {
            if (!open) closeFormDialog();
          }}
        >
          <DialogContent
            showCloseButton={!formSaving()}
            class="sm:max-w-lg p-6 gap-0 overflow-hidden bg-popover"
          >
            <View
              testID="settings-acp-form-dialog"
              class="flex-col gap-4"
              style={{ height: 560 }}
            >
              <DialogHeader class="shrink-0">
                <DialogTitle
                  text={formMode() === "add" ? "Add ACP agent" : "Edit ACP agent"}
                />
                <DialogDescription text="Configure command launch details and write-only environment variables." />
              </DialogHeader>

              <Scroll class="flex-1 min-h-0" contentClass="gap-4 pr-1 pb-1">
                <ToneAlert message={formError()} />

                <If
                  when={formMode() === "add"}
                  else={
                    <View class="gap-1.5">
                      <FieldLabel label="Instance ID" />
                      <View class="h-9 justify-center rounded-md border border-border/60 bg-muted/40 px-3">
                        <Text
                          testID="settings-acp-field-instance-id-readonly"
                          class="font-mono text-sm text-muted-foreground"
                        >
                          {draft().instanceId}
                        </Text>
                      </View>
                      <FieldDescription label="Instance ID cannot be changed after creation." />
                    </View>
                  }
                >
                  <View class="gap-1">
                    <SettingsField
                      label="Instance ID"
                      value={draft().instanceId}
                      onChange={(value) => updateDraft({ instanceId: value })}
                      placeholder="e.g. acp-omp"
                      mono
                      hint="Letters, digits, '-' or '_' (starts with letter/digit; cannot be pi, codex, antigravity, or claude)."
                      testID="settings-acp-field-instance-id"
                    />
                    <If when={validationErrors().instanceId}>
                      {(msg) => (
                        <Text class="text-xs text-destructive" testID="settings-acp-err-instance-id">
                          {msg()}
                        </Text>
                      )}
                    </If>
                  </View>
                </If>

                <View class="gap-1">
                  <SettingsField
                    label="Display name"
                    value={draft().displayName}
                    onChange={(value) => updateDraft({ displayName: value })}
                    placeholder="e.g. OMP ACP"
                    testID="settings-acp-field-display-name"
                  />
                  <If when={validationErrors().displayName}>
                    {(msg) => (
                      <Text class="text-xs text-destructive" testID="settings-acp-err-display-name">
                        {msg()}
                      </Text>
                    )}
                  </If>
                </View>

                <View class="gap-1">
                  <SettingsField
                    label="Command"
                    value={draft().command}
                    onChange={(value) => updateDraft({ command: value })}
                    placeholder="/usr/local/bin/my-acp-agent"
                    mono
                    testID="settings-acp-field-command"
                  />
                  <If when={validationErrors().command}>
                    {(msg) => (
                      <Text class="text-xs text-destructive" testID="settings-acp-err-command">
                        {msg()}
                      </Text>
                    )}
                  </If>
                </View>

                <View class="gap-1">
                  <SettingsField
                    label="Arguments (optional)"
                    value={draft().argsText}
                    onChange={(value) => updateDraft({ argsText: value })}
                    placeholder={"--acp\n--verbose"}
                    multiline
                    minHeight={72}
                    mono
                    hint="One argument per line."
                    testID="settings-acp-field-args"
                  />
                  <If when={validationErrors().argsText}>
                    {(msg) => (
                      <Text class="text-xs text-destructive" testID="settings-acp-err-args">
                        {msg()}
                      </Text>
                    )}
                  </If>
                </View>

                <View class="gap-1">
                  <SettingsField
                    label="Default model (optional)"
                    value={draft().defaultModel}
                    onChange={(value) => updateDraft({ defaultModel: value })}
                    placeholder="Leave blank to use agent default"
                    mono
                    testID="settings-acp-field-default-model"
                  />
                  <If when={validationErrors().defaultModel}>
                    {(msg) => (
                      <Text class="text-xs text-destructive" testID="settings-acp-err-default-model">
                        {msg()}
                      </Text>
                    )}
                  </If>
                </View>

                <View class="flex-row items-center justify-between gap-4 rounded-md border border-border/50 bg-muted/20 px-3 py-2.5">
                  <View class="gap-0.5 flex-1 min-w-0">
                    <Text class="text-sm font-medium text-foreground">Enabled</Text>
                    <Text class="text-xs text-muted-foreground">
                      Disabled agents stay saved without probing or launching.
                    </Text>
                  </View>
                  <SettingsSwitch
                    checked={draft().enabled}
                    onChange={(enabled) => updateDraft({ enabled })}
                    accessibilityLabel="Enable ACP agent"
                    testID="settings-acp-field-enabled"
                  />
                </View>

                <View class="gap-2">
                  <FieldLabel label="Environment variables (write-only)" />
                  <If when={formMode() === "edit"}>
                    <View class="flex-row flex-wrap items-center gap-1.5" testID="settings-acp-env-mode">
                      <Each of={ENV_MODE_OPTIONS} key={(opt) => opt.value}>
                        {(opt) => (
                          <UiButton
                            size="sm"
                            variant={draft().envMode === opt().value ? "primary" : "secondary"}
                            label={opt().label}
                            disabled={formSaving()}
                            onPress={() => updateDraft({ envMode: opt().value })}
                            testID={`settings-acp-env-mode-${opt().value}`}
                          />
                        )}
                      </Each>
                    </View>
                  </If>
                  <If when={formMode() === "edit" && draft().envMode === "keep"}>
                    <FieldDescription label="Existing server-stored environment variables are hidden and preserved when saving." />
                  </If>
                  <If when={formMode() === "edit" && draft().envMode === "clear"}>
                    <FieldDescription label="All server-stored environment variables for this agent will be removed on save." />
                  </If>
                  <If when={draft().envMode === "replace"}>
                    <View class="gap-1">
                      <SettingsField
                        value={draft().envText}
                        onChange={(value) => updateDraft({ envText: value })}
                        placeholder={"API_KEY=your-secret\nLOG_LEVEL=info"}
                        multiline
                        minHeight={84}
                        mono
                        hint={
                          formMode() === "edit"
                            ? "One KEY=VALUE per line. Replaces all previously stored environment variables."
                            : "Optional. One KEY=VALUE per line. Saved write-only on the server."
                        }
                        testID="settings-acp-field-env"
                      />
                      <If when={validationErrors().envText}>
                        {(msg) => (
                          <Text class="text-xs text-destructive" testID="settings-acp-err-env">
                            {msg()}
                          </Text>
                        )}
                      </If>
                    </View>
                  </If>
                </View>
              </Scroll>

              <DialogFooter class="shrink-0">
                <UiButton
                  variant="secondary"
                  label="Cancel"
                  disabled={formSaving()}
                  onPress={closeFormDialog}
                  testID="settings-acp-form-cancel"
                />
                <UiButton
                  variant="primary"
                  label={
                    formSaving()
                      ? "Saving…"
                      : formMode() === "add"
                        ? "Add agent"
                        : "Save changes"
                  }
                  disabled={formSaving() || controlsDisabled()}
                  leading={formSaving() ? <Spinner class="size-3.5" /> : undefined}
                  onPress={() => void submitForm()}
                  testID="settings-acp-form-submit"
                />
              </DialogFooter>
            </View>
          </DialogContent>
        </Dialog>

        <Dialog
          open={deleteTarget() !== null}
          onOpenChange={({ open }) => {
            if (!open) closeDeleteDialog();
          }}
        >
          <DialogContent
            showCloseButton={!deleting()}
            class="sm:max-w-md p-6 gap-4 bg-popover"
          >
            <DialogHeader>
              <DialogTitle text="Delete ACP agent?" />
              <DialogDescription
                text={
                  deleteTarget()
                    ? `Remove "${deleteTarget()!.displayName}" (${deleteTarget()!.instanceId}) and any stored environment variables from this server.`
                    : ""
                }
              />
            </DialogHeader>
            <ToneAlert message={deleteError()} />
            <DialogFooter>
              <UiButton
                variant="secondary"
                label="Cancel"
                disabled={deleting()}
                onPress={closeDeleteDialog}
                testID="settings-acp-delete-cancel"
              />
              <UiButton
                variant="danger"
                label={deleting() ? "Deleting…" : "Delete agent"}
                disabled={deleting() || controlsDisabled()}
                leading={deleting() ? <Spinner class="size-3.5" /> : undefined}
                onPress={() => void confirmDelete()}
                testID="settings-acp-delete-confirm"
              />
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </View>
    </TargetAnchor>
  );
}
