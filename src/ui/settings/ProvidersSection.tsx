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
  FieldLabel,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  ProviderInstanceDescriptor,
  ProviderSettingsEntry,
  ServerSettings,
} from "../../contracts";
import type { ClientRegistry } from "../../runtime";
import { normalizeWorkspacePath } from "../AddProjectDialog";
import { UiIcon } from "../icons";
import { describeError } from "../logic";
import { UiButton } from "../primitives";
import { ServerDirectoryBrowser } from "../ServerDirectoryBrowser";
import { ensureTrailingSeparator } from "../serverDirectoryBrowserLogic";
import {
  NoServerNotice,
  SettingsField,
  SettingsGroup,
  SettingsSectionHeading,
  SettingsSwitch,
  TargetAnchor,
  ToneAlert,
} from "../SettingsPrimitives";
import type { SettingsTargetId } from "../settingsSearch";
import { ProviderCard } from "./ProviderCard";
import {
  buildProvidersMapForDelete,
  buildProvidersMapForToggle,
  buildProvidersMapForUpsert,
  buildProviderSettingsEntry,
  buildUnifiedProviderRows,
  createEmptyAddProviderDraft,
  hasValidationErrors,
  validateProviderDraft,
  type ProviderDraft,
  type ProvidersConfigMap,
  type ProvidersUpdater,
  type ProviderValidationErrors,
  type UnifiedProviderRow,
} from "./providerSettingsHelpers";

export interface ProvidersSectionProps {
  registry?: ClientRegistry;
  activeEnvironmentId: EnvironmentId | null;
  isAllMachinesScope?: boolean;
  providersConfig: ProvidersConfigMap;
  settingsLoaded?: boolean;
  settingsError?: string | null;
  providers: readonly ProviderInstanceDescriptor[];
  providersRefreshingAll: boolean;
  refreshingProviderId: string | null;
  providersError: string | null;
  providersSuccess: string | null;
  settingsLoading: boolean;
  highlightedTargetId: SettingsTargetId | null;
  onTargetRef: (id: SettingsTargetId, el: ViewRef | null) => void;
  onRefreshAll: () => void;
  onRefreshProvider: (provider: ProviderInstanceDescriptor) => void;
  onSaveProviders: (update: ProvidersUpdater) => Promise<ServerSettings | null>;
  onRetryLoadSettings?: () => void;
  onOpenPairing?: () => void;
}

export function ProvidersSection(props: ProvidersSectionProps) {
  const expandedIds = signal<Record<string, boolean>>({});
  const togglingIds = signal<Record<string, boolean>>({});
  const actionError = signal<string | null>(null);
  const actionSuccess = signal<string | null>(null);

  const addOpen = signal(false);
  const addDraft = signal<ProviderDraft>(createEmptyAddProviderDraft());
  const addErrors = signal<ProviderValidationErrors>({});
  const addError = signal<string | null>(null);
  const addSaving = signal(false);

  const deleteTarget = signal<UnifiedProviderRow | null>(null);
  const deleteError = signal<string | null>(null);
  const deleting = signal(false);

  const browseOpen = signal(false);
  const browseDraft = signal("");
  const browseResolvedPath = signal<string | null>(null);
  let browseApply: ((picked: string) => void) | null = null;

  let sectionGen = 0;
  let lastScopeKey: string | null = null;

  cleanup(() => {
    sectionGen += 1;
    browseApply = null;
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
        expandedIds.set({});
        actionError.set(null);
        actionSuccess.set(null);
        togglingIds.set({});
        addOpen.set(false);
        addError.set(null);
        addSaving.set(false);
        addErrors.set({});
        deleteTarget.set(null);
        deleteError.set(null);
        deleting.set(false);
      });
    }
  });

  effect(() => {
    const target = props.highlightedTargetId;
    if (target === "path-pi") {
      expandedIds.update((prev) => ({ ...prev, pi: true }));
    } else if (target === "path-codex") {
      expandedIds.update((prev) => ({ ...prev, codex: true }));
    } else if (target === "path-agy" || target === "path-agy-gemini") {
      expandedIds.update((prev) => ({ ...prev, antigravity: true }));
    }
  });

  const controlsDisabled = computed(
    () =>
      props.isAllMachinesScope === true ||
      props.activeEnvironmentId === null ||
      props.settingsLoading ||
      props.settingsLoaded === false ||
      (props.settingsError ?? null) !== null,
  );

  const canBrowseServerDir = computed(() => {
    const registry = props.registry;
    const envId = props.activeEnvironmentId;
    if (!registry || envId === null) return false;
    const entry = registry
      .allEnvironmentEntries()
      .find((candidate) => candidate.environmentId === envId);
    return entry?.store.connectionState() === "connected";
  });

  const rows = computed(() =>
    buildUnifiedProviderRows(props.providers, props.providersConfig),
  );

  const pickedProfileDir = computed(
    () =>
      normalizeWorkspacePath(browseDraft()) ||
      normalizeWorkspacePath(browseResolvedPath() ?? ""),
  );

  const toggleExpand = (instanceId: string) => {
    expandedIds.update((prev) => ({ ...prev, [instanceId]: !prev[instanceId] }));
  };

  const openProfileDirBrowser = (currentValue: string, apply: (picked: string) => void) => {
    if (!canBrowseServerDir()) return;
    const current = currentValue.trim();
    browseApply = apply;
    browseDraft.set(current !== "" ? ensureTrailingSeparator(current) : "");
    browseResolvedPath.set(null);
    browseOpen.set(true);
  };

  const closeProfileDirBrowser = () => {
    browseOpen.set(false);
    browseApply = null;
  };

  const confirmProfileDirBrowser = () => {
    const picked = pickedProfileDir();
    if (picked === "") return;
    browseApply?.(picked);
    closeProfileDirBrowser();
  };

  const saveProviderEntry = async (
    row: UnifiedProviderRow,
    entry: ProviderSettingsEntry,
  ): Promise<boolean> => {
    const envId = props.activeEnvironmentId;
    if (envId === null || controlsDisabled()) return false;
    const gen = sectionGen;
    actionError.set(null);
    actionSuccess.set(null);
    const saved = await props.onSaveProviders((current) =>
      buildProvidersMapForUpsert(current, row.instanceId, entry, {
        preserveEnabled: true,
      }),
    );
    if (isStale(envId, gen)) return false;
    if (saved !== null) {
      actionSuccess.set(`Saved "${row.displayName}".`);
      return true;
    }
    return false;
  };

  const toggleProviderEnabled = async (row: UnifiedProviderRow, enabled: boolean) => {
    const envId = props.activeEnvironmentId;
    if (envId === null || controlsDisabled()) return;
    if (togglingIds()[row.instanceId]) return;
    const gen = sectionGen;

    togglingIds.update((prev) => ({ ...prev, [row.instanceId]: true }));
    actionError.set(null);
    actionSuccess.set(null);
    try {
      const saved = await props.onSaveProviders((current) =>
        buildProvidersMapForToggle(current, row, enabled),
      );
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        actionSuccess.set(`${enabled ? "Enabled" : "Disabled"} "${row.displayName}".`);
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      actionError.set(describeError(error));
    } finally {
      if (!isStale(envId, gen)) {
        togglingIds.update((prev) => {
          if (!(row.instanceId in prev)) return prev;
          const next = { ...prev };
          delete next[row.instanceId];
          return next;
        });
      }
    }
  };

  const openAddDialog = () => {
    if (controlsDisabled()) return;
    addDraft.set(createEmptyAddProviderDraft());
    addErrors.set({});
    addError.set(null);
    actionError.set(null);
    actionSuccess.set(null);
    addOpen.set(true);
  };

  const closeAddDialog = () => {
    if (addSaving()) return;
    addOpen.set(false);
  };

  const updateAddDraft = (patch: Partial<ProviderDraft>) => {
    addDraft.update((prev) => ({ ...prev, ...patch }));
    addError.set(null);
  };

  const submitAddProvider = async () => {
    const envId = props.activeEnvironmentId;
    if (envId === null || controlsDisabled() || addSaving()) return;
    const current = addDraft();
    const checked = validateProviderDraft(current, {
      mode: "add",
      isBuiltin: false,
      supportsGeminiDir: false,
      existingIds: rows().map((row) => row.instanceId),
    });
    addErrors.set(checked.errors);
    if (hasValidationErrors(checked.errors)) return;

    const instanceId = current.instanceId.trim();
    const entry = buildProviderSettingsEntry(current, {
      driver: "acp",
      mode: "add",
      parsedArgs: checked.parsedArgs,
      parsedEnv: checked.parsedEnv,
    });
    const gen = sectionGen;

    addSaving.set(true);
    addError.set(null);
    actionError.set(null);
    actionSuccess.set(null);
    try {
      const saved = await props.onSaveProviders((existing) =>
        buildProvidersMapForUpsert(existing, instanceId, entry),
      );
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        addOpen.set(false);
        expandedIds.update((prev) => ({ ...prev, [instanceId]: true }));
        actionSuccess.set(`Added provider "${entry.displayName ?? instanceId}".`);
      }
    } catch (error) {
      if (isStale(envId, gen)) return;
      addError.set(describeError(error));
    } finally {
      if (!isStale(envId, gen)) {
        addSaving.set(false);
      }
    }
  };

  const openDeleteDialog = (row: UnifiedProviderRow) => {
    if (controlsDisabled() || row.isBuiltin) return;
    deleteError.set(null);
    deleteTarget.set(row);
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
    actionError.set(null);
    actionSuccess.set(null);
    try {
      const saved = await props.onSaveProviders((existing) =>
        buildProvidersMapForDelete(existing, target.instanceId),
      );
      if (isStale(envId, gen)) return;
      if (saved !== null) {
        deleteTarget.set(null);
        actionSuccess.set(`Deleted provider "${target.displayName}".`);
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
    <View class="gap-5" testID="settings-section-providers">
      <SettingsSectionHeading
        title="Providers"
        description="Configure built-in and custom ACP providers, manage write-only environment variables, and refresh model catalogs."
        actionLabel={props.providersRefreshingAll ? "Refreshing…" : "Refresh all"}
        actionBusy={props.providersRefreshingAll}
        actionDisabled={props.providersRefreshingAll || props.activeEnvironmentId === null}
        onAction={props.onRefreshAll}
        actionTestID="settings-providers-refresh-all"
      />

      <If
        when={props.activeEnvironmentId !== null}
        else={<NoServerNotice onOpenPairing={props.onOpenPairing} />}
      >
        <View class="gap-4">
          <ToneAlert message={props.providersError} />
          <ToneAlert message={props.providersSuccess} tone="success" />
          <ToneAlert message={actionError()} />
          <ToneAlert message={actionSuccess()} tone="success" />

          <If when={props.isAllMachinesScope === true}>
            <View testID="settings-providers-all-machines-notice">
              <ToneAlert
                tone="info"
                message="Select a single server above to edit provider configuration."
              />
            </View>
          </If>

          <If when={props.isAllMachinesScope !== true && props.settingsError}>
            {(err) => (
              <ToneAlert
                tone="error"
                message={`Failed to load server settings: ${err()}. Reload before editing providers.`}
                actionLabel={props.onRetryLoadSettings ? "Retry" : undefined}
                onAction={props.onRetryLoadSettings}
              />
            )}
          </If>

          <If
            when={
              props.isAllMachinesScope !== true &&
              !props.settingsError &&
              props.settingsLoaded === false &&
              !props.settingsLoading
            }
          >
            <ToneAlert
              tone="warning"
              message="Settings for this server are not loaded yet. Reload settings before modifying providers."
              actionLabel={props.onRetryLoadSettings ? "Reload" : undefined}
              onAction={props.onRetryLoadSettings}
            />
          </If>

          <TargetAnchor
            id="providers-registered"
            highlighted={
              props.highlightedTargetId === "providers-registered" ||
              props.highlightedTargetId === "acp-agents"
            }
            onTargetRef={props.onTargetRef}
          >
            <SettingsGroup
              label={`Providers (${rows().length})`}
              description="Expand any provider to customize its command, arguments, write-only environment variables, and default model."
              action={
                <UiButton
                  size="sm"
                  variant="secondary"
                  label="Add Provider"
                  disabled={controlsDisabled()}
                  leading={<UiIcon name="plus" class="size-3.5 shrink-0 tint-foreground" />}
                  onPress={openAddDialog}
                  testID="settings-provider-add"
                />
              }
            >
              <View class="px-5 pt-3 pb-1">
                <ToneAlert
                  tone="info"
                  message="Applying persisted command, args, env, or custom ACP entries on Refresh or startup requires --allow-provider-path-refresh with --max-permission full-access on the host server."
                />
              </View>

              <If
                when={rows().length > 0}
                else={
                  <CardContent class="py-6">
                    <Text class="text-sm text-muted-foreground">
                      No providers reported yet. Refresh or add a custom ACP provider.
                    </Text>
                  </CardContent>
                }
              >
                <Each of={rows()} key={(row) => row.instanceId}>
                  {(row, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator class="bg-border/50" />
                      </If>
                      <ProviderCard
                        environmentId={props.activeEnvironmentId}
                        settingsLoaded={props.settingsLoaded !== false}
                        row={row()}
                        expanded={expandedIds()[row().instanceId] === true}
                        controlsDisabled={controlsDisabled()}
                        refreshing={props.refreshingProviderId === row().instanceId}
                        toggling={togglingIds()[row().instanceId] === true}
                        canBrowseServerDir={canBrowseServerDir()}
                        onToggleExpand={() => toggleExpand(row().instanceId)}
                        onRefresh={props.onRefreshProvider}
                        onToggleEnabled={(enabled) => void toggleProviderEnabled(row(), enabled)}
                        onSaveEntry={(entry) => saveProviderEntry(row(), entry)}
                        onRequestDelete={() => openDeleteDialog(row())}
                        onOpenGeminiDirBrowser={openProfileDirBrowser}
                      />
                    </View>
                  )}
                </Each>
              </If>
            </SettingsGroup>
          </TargetAnchor>
        </View>
      </If>

      <Dialog
        open={addOpen()}
        onOpenChange={({ open }) => {
          if (!open) closeAddDialog();
        }}
      >
        <DialogContent
          showCloseButton={!addSaving()}
          class="sm:max-w-lg p-6 gap-0 overflow-hidden bg-popover"
        >
          <View
            testID="settings-provider-add-dialog"
            class="flex-col gap-4"
            style={{ height: 540 }}
          >
            <DialogHeader class="shrink-0">
              <DialogTitle text="Add Provider (ACP)" />
              <DialogDescription text="Register a custom ACP v1 provider with optional args and write-only environment variables." />
            </DialogHeader>

            <Scroll class="flex-1 min-h-0" contentClass="gap-4 pr-1 pb-1">
              <ToneAlert message={addError()} />

              <View class="gap-1">
                <SettingsField
                  label="Instance ID"
                  value={addDraft().instanceId}
                  onChange={(value) => updateAddDraft({ instanceId: value })}
                  placeholder="e.g. acp-omp"
                  mono
                  hint="Letters, digits, '-' or '_' (starts with letter/digit; cannot be pi, codex, antigravity, or claude)."
                  testID="settings-provider-add-instance-id"
                />
                <If when={addErrors().instanceId}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>

              <View class="gap-1">
                <SettingsField
                  label="Display name"
                  value={addDraft().displayName}
                  onChange={(value) => updateAddDraft({ displayName: value })}
                  placeholder="e.g. OMP ACP"
                  testID="settings-provider-add-display-name"
                />
                <If when={addErrors().displayName}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>

              <View class="gap-1">
                <SettingsField
                  label="Command"
                  value={addDraft().command}
                  onChange={(value) => updateAddDraft({ command: value })}
                  placeholder="/usr/local/bin/my-acp-agent"
                  mono
                  testID="settings-provider-add-command"
                />
                <If when={addErrors().command}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>

              <View class="gap-1">
                <SettingsField
                  label="Arguments (optional)"
                  value={addDraft().argsText}
                  onChange={(value) => updateAddDraft({ argsText: value })}
                  placeholder={"--acp\n--verbose"}
                  multiline
                  minHeight={64}
                  mono
                  hint="One argument per line."
                  testID="settings-provider-add-args"
                />
                <If when={addErrors().argsText}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>

              <View class="gap-1">
                <SettingsField
                  label="Default model (optional)"
                  value={addDraft().defaultModel}
                  onChange={(value) => updateAddDraft({ defaultModel: value })}
                  placeholder="Leave blank to use provider default"
                  mono
                  testID="settings-provider-add-default-model"
                />
                <If when={addErrors().defaultModel}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>

              <View class="flex-row items-center justify-between gap-4 rounded-md border border-border/50 bg-muted/20 px-3 py-2.5">
                <View class="gap-0.5 flex-1 min-w-0">
                  <Text class="text-sm font-medium text-foreground">Enabled</Text>
                  <Text class="text-xs text-muted-foreground">
                    Disabled providers stay saved without probing or launching.
                  </Text>
                </View>
                <SettingsSwitch
                  checked={addDraft().enabled}
                  onChange={(enabled) => updateAddDraft({ enabled })}
                  accessibilityLabel="Enable new provider"
                  testID="settings-provider-add-enabled"
                />
              </View>

              <View class="gap-1">
                <FieldLabel label="Environment variables (optional, write-only)" />
                <SettingsField
                  value={addDraft().envText}
                  onChange={(value) => updateAddDraft({ envText: value })}
                  placeholder={"API_KEY=secret://keyring/api-key\nLOG_LEVEL=info"}
                  multiline
                  minHeight={72}
                  mono
                  hint="One KEY=VALUE per line. Saved write-only on the server."
                  testID="settings-provider-add-env"
                />
                <If when={addErrors().envText}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>
            </Scroll>

            <DialogFooter class="shrink-0">
              <UiButton
                variant="secondary"
                label="Cancel"
                disabled={addSaving()}
                onPress={closeAddDialog}
                testID="settings-provider-add-cancel"
              />
              <UiButton
                variant="primary"
                label={addSaving() ? "Adding…" : "Add Provider"}
                disabled={addSaving() || controlsDisabled()}
                leading={addSaving() ? <Spinner class="size-3.5" /> : undefined}
                onPress={() => void submitAddProvider()}
                testID="settings-provider-add-submit"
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
            <DialogTitle text="Delete provider?" />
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
              testID="settings-provider-delete-cancel"
            />
            <UiButton
              variant="danger"
              label={deleting() ? "Deleting…" : "Delete provider"}
              disabled={deleting() || controlsDisabled()}
              leading={deleting() ? <Spinner class="size-3.5" /> : undefined}
              onPress={() => void confirmDelete()}
              testID="settings-provider-delete-confirm"
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <If when={props.registry}>
        {(registry) => (
          <Dialog
            open={browseOpen()}
            onOpenChange={({ open }) => {
              if (!open) closeProfileDirBrowser();
            }}
          >
            <DialogContent
              showCloseButton={true}
              class="sm:max-w-xl p-6 gap-0 overflow-hidden bg-popover"
            >
              <View
                testID="settings-agy-gemini-browse-dialog"
                class="flex-col gap-3"
                style={{ height: 500 }}
              >
                <DialogHeader class="shrink-0">
                  <DialogTitle text="Antigravity profile directory" />
                  <DialogDescription text="Select the profile directory on the active server." />
                </DialogHeader>

                <ServerDirectoryBrowser
                  registry={registry()}
                  environmentId={props.activeEnvironmentId}
                  value={browseDraft()}
                  onChange={browseDraft.set}
                  onResolvedPathChange={browseResolvedPath.set}
                  onSubmit={confirmProfileDirBrowser}
                  autoFocus={browseOpen()}
                  placeholder="~/.gemini/"
                  headerLabel="Directories"
                  showGitBadge={false}
                  inputTestID="settings-agy-gemini-browse-input"
                  listTestID="settings-agy-gemini-browse-list"
                  homeButtonTestID="settings-agy-gemini-browse-home"
                  refreshButtonTestID="settings-agy-gemini-browse-refresh"
                  inputAccessibilityLabel="Antigravity profile directory"
                />

                <DialogFooter class="shrink-0">
                  <UiButton
                    variant="secondary"
                    label="Cancel"
                    onPress={closeProfileDirBrowser}
                    testID="settings-agy-gemini-browse-cancel"
                  />
                  <UiButton
                    variant="primary"
                    label="Select folder"
                    disabled={pickedProfileDir() === ""}
                    onPress={confirmProfileDirBrowser}
                    testID="settings-agy-gemini-browse-confirm"
                  />
                </DialogFooter>
              </View>
            </DialogContent>
          </Dialog>
        )}
      </If>
    </View>
  );
}
