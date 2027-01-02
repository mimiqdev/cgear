import { computed, effect, signal, Text, View } from "nsh";
import { FieldDescription, FieldLabel, Separator, Spinner } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProviderInstanceDescriptor,
  ProviderSettingsEntry,
} from "../../contracts";
import { UiIcon, UiIconButton } from "../icons";
import { describeError } from "../logic";
import { UiBadge, UiButton } from "../primitives";
import { ProviderIcon } from "../ProviderIcon";
import { SettingsField, SettingsSwitch, ToneAlert } from "../SettingsPrimitives";
import {
  buildProviderSettingsEntry,
  createProviderDraftFromRow,
  defaultBinaryPlaceholder,
  formatProviderCommandPreview,
  hasValidationErrors,
  providerStatusDetail,
  providerStatusMeta,
  providerSupportsGeminiDir,
  shouldResetProviderCardDraft,
  validateProviderDraft,
  type ProviderCardDraftSyncState,
  type ProviderDraft,
  type ProviderEnvEditMode,
  type ProviderValidationErrors,
  type UnifiedProviderRow,
} from "./providerSettingsHelpers";

const ENV_MODE_OPTIONS: ReadonlyArray<{ value: ProviderEnvEditMode; label: string }> = [
  { value: "keep", label: "Keep existing" },
  { value: "replace", label: "Replace" },
  { value: "clear", label: "Clear" },
];

export interface ProviderCardProps {
  environmentId: EnvironmentId | null;
  settingsLoaded: boolean;
  row: UnifiedProviderRow;
  expanded: boolean;
  controlsDisabled: boolean;
  refreshing: boolean;
  toggling: boolean;
  canBrowseServerDir: boolean;
  onToggleExpand: () => void;
  onRefresh: (descriptor: ProviderInstanceDescriptor) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onSaveEntry: (entry: ProviderSettingsEntry) => Promise<boolean>;
  onRequestDelete: () => void;
  onOpenGeminiDirBrowser: (currentValue: string, apply: (picked: string) => void) => void;
}

export function ProviderCard(props: ProviderCardProps) {
  const draft = signal<ProviderDraft>(createProviderDraftFromRow(props.row));
  const validationErrors = signal<ProviderValidationErrors>({});
  const saveError = signal<string | null>(null);
  const saveSuccess = signal<string | null>(null);
  const saving = signal(false);

  const supportsGeminiDir = computed(() => providerSupportsGeminiDir(props.row.driver));
  const commandPreview = computed(() => formatProviderCommandPreview(props.row));
  const canRefresh = computed(
    () => props.row.live !== null && props.row.enabled && !props.refreshing,
  );
  const isCliOnlyCustom = computed(() => !props.row.isBuiltin && !props.row.isPersisted);
  const canDelete = computed(() => !props.row.isBuiltin && props.row.isPersisted);

  let lastSyncState: ProviderCardDraftSyncState | null = null;
  let lastResetKey = "";
  let draftGen = 0;
  effect(() => {
    const syncState: ProviderCardDraftSyncState = {
      environmentId: props.environmentId,
      settingsLoaded: props.settingsLoaded,
      expanded: props.expanded,
    };
    const key = [
      props.environmentId ?? "",
      props.settingsLoaded ? "1" : "0",
      props.row.instanceId,
      props.expanded ? "1" : "0",
      props.row.config?.command ?? "",
      props.row.config?.displayName ?? "",
      (props.row.config?.args ?? []).join("\u0001"),
      props.row.config?.defaultModel ?? "",
      props.row.config?.options?.geminiDir ?? "",
      props.row.enabled ? "1" : "0",
    ].join("\u0002");
    if (key !== lastResetKey) {
      const shouldResetDraft = shouldResetProviderCardDraft(lastSyncState, syncState);
      const envChanged = lastSyncState !== null && lastSyncState.environmentId !== syncState.environmentId;
      const nextRow = props.row;
      lastSyncState = syncState;
      lastResetKey = key;
      const gen = shouldResetDraft ? ++draftGen : draftGen;
      queueMicrotask(() => {
        if (gen !== draftGen) return;
        if (shouldResetDraft) {
          draft.set(createProviderDraftFromRow(nextRow));
          validationErrors.set({});
          saveError.set(null);
          saveSuccess.set(null);
          if (envChanged) saving.set(false);
        } else {
          draft.update((prev) => ({ ...prev, enabled: nextRow.enabled }));
        }
      });
    }
  });

  const updateDraft = (patch: Partial<ProviderDraft>) => {
    draft.update((prev) => ({ ...prev, ...patch }));
    saveError.set(null);
    saveSuccess.set(null);
  };

  const handleSave = async () => {
    if (props.controlsDisabled || saving() || props.toggling || isCliOnlyCustom()) return;
    const current = draft();
    const checked = validateProviderDraft(current, {
      mode: "edit",
      isBuiltin: props.row.isBuiltin,
      supportsGeminiDir: supportsGeminiDir(),
    });
    validationErrors.set(checked.errors);
    if (hasValidationErrors(checked.errors)) return;

    const entry = buildProviderSettingsEntry(
      { ...current, enabled: props.row.enabled },
      {
        driver: props.row.driver,
        mode: "edit",
        parsedArgs: checked.parsedArgs,
        parsedEnv: checked.parsedEnv,
      },
    );

    const submittedArgsText = current.argsText;
    saving.set(true);
    saveError.set(null);
    saveSuccess.set(null);
    try {
      const ok = await props.onSaveEntry(entry);
      if (ok) {
        draft.update((prev) => ({
          ...prev,
          initialArgsText: submittedArgsText,
          initialArgs: [...checked.parsedArgs],
          envMode: "keep",
          envText: "",
        }));
        saveSuccess.set(`Saved "${props.row.displayName}".`);
      }
    } catch (error) {
      saveError.set(describeError(error));
    } finally {
      saving.set(false);
    }
  };

  return (
    <View testID={`settings-provider-card-${props.row.instanceId}`}>
      <View class="flex-row items-center justify-between gap-3 px-5 py-4">
        <View class="flex-1 min-w-0 gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <ProviderIcon
              provider={props.row.driver || props.row.instanceId}
              size="md"
              testID={`settings-provider-icon-${props.row.instanceId}`}
            />
            <Text class="text-sm font-medium text-foreground truncate">
              {props.row.displayName}
            </Text>
            <UiBadge label={props.row.driver} tone="neutral" />
            <If
              when={props.row.live}
              else={<UiBadge label="Not registered" tone="neutral" />}
            >
              {(live) => (
                <UiBadge
                  label={providerStatusMeta(live().status).label}
                  tone={providerStatusMeta(live().status).tone}
                />
              )}
            </If>
            <If when={!props.row.enabled}>
              <UiBadge label="Disabled" tone="neutral" />
            </If>
            <If when={!props.row.isBuiltin && !props.row.isPersisted}>
              <UiBadge label="CLI" tone="info" />
            </If>
          </View>

          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="font-mono text-xs text-muted-foreground">
              {props.row.instanceId}
            </Text>
            <If when={props.row.live}>
              {(live) => (
                <Text class="font-mono text-xs text-muted-foreground">
                  {`${live().models.length} ${live().models.length === 1 ? "model" : "models"}`}
                </Text>
              )}
            </If>
            <If when={commandPreview()}>
              {(preview) => (
                <Text class="font-mono text-xs text-muted-foreground truncate select-text">
                  {preview()}
                </Text>
              )}
            </If>
          </View>

          <If when={props.row.live && providerStatusDetail(props.row.live.status)}>
            {(detail) => (
              <Text class="text-xs text-amber-700 dark:text-amber-300 select-text">
                {detail()}
              </Text>
            )}
          </If>
        </View>

        <View class="flex-row items-center gap-2 shrink-0">
          <UiIconButton
            icon="refresh"
            iconMotion={props.refreshing ? "spin" : undefined}
            size="sm"
            disabled={!canRefresh()}
            accessibilityLabel={`Refresh ${props.row.displayName}`}
            onPress={() => {
              if (props.row.live) props.onRefresh(props.row.live);
            }}
            testID={`settings-provider-refresh-${props.row.instanceId}`}
          />
          <SettingsSwitch
            checked={props.row.enabled}
            disabled={props.controlsDisabled || props.toggling || isCliOnlyCustom()}
            onChange={(checked) => {
              if (!props.controlsDisabled && !props.toggling && !isCliOnlyCustom()) {
                props.onToggleEnabled(checked);
              }
            }}
            accessibilityLabel={`Enable ${props.row.displayName}`}
            testID={`settings-provider-toggle-${props.row.instanceId}`}
          />
          <UiIconButton
            icon={props.expanded ? "chevronUp" : "chevronDown"}
            size="sm"
            expanded={props.expanded}
            accessibilityLabel={`${props.expanded ? "Collapse" : "Expand"} ${props.row.displayName} settings`}
            onPress={props.onToggleExpand}
            testID={`settings-provider-expand-${props.row.instanceId}`}
          />
        </View>
      </View>

      <If when={props.expanded}>
        <View
          class="bg-muted/20 px-5 py-4 gap-4"
          testID={`settings-provider-drawer-${props.row.instanceId}`}
        >
          <Separator class="bg-border/40 -mt-4 mb-1" />

          <If
            when={!isCliOnlyCustom()}
            else={
              <ToneAlert
                tone="info"
                message="Managed via --acp-agent CLI flag. Edit or remove it in the server launch arguments."
              />
            }
          >
            <View class="gap-4">

          <If when={!props.row.isBuiltin}>
            <View class="gap-1">
              <SettingsField
                label="Display name"
                value={draft().displayName}
                onChange={(value) => updateDraft({ displayName: value })}
                placeholder="e.g. OMP ACP"
                testID={`settings-provider-field-display-name-${props.row.instanceId}`}
              />
              <If when={validationErrors().displayName}>
                {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
              </If>
            </View>
          </If>

          <View class="gap-1">
            <SettingsField
              label={props.row.isBuiltin ? "Command / binary path (optional override)" : "Command"}
              value={draft().command}
              onChange={(value) => updateDraft({ command: value })}
              placeholder={defaultBinaryPlaceholder(props.row.instanceId)}
              mono
              hint={
                props.row.isBuiltin
                  ? "Leave blank to let cgear-server auto-detect this binary."
                  : "Executable name on PATH or absolute path."
              }
              testID={`settings-provider-field-command-${props.row.instanceId}`}
            />
            <If when={validationErrors().command}>
              {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
            </If>
          </View>

          <View class="gap-1">
            <SettingsField
              label="Arguments (optional)"
              value={draft().argsText}
              onChange={(value) => updateDraft({ argsText: value })}
              placeholder={"--flag\n--value"}
              multiline
              minHeight={64}
              mono
              hint="One argument per line."
              testID={`settings-provider-field-args-${props.row.instanceId}`}
            />
            <If when={validationErrors().argsText}>
              {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
            </If>
          </View>

          <View class="gap-2">
            <FieldLabel label="Environment variables (write-only)" />
            <View
              class="flex-row flex-wrap items-center gap-1.5"
              testID={`settings-provider-env-mode-${props.row.instanceId}`}
            >
              <Each of={ENV_MODE_OPTIONS} key={(opt) => opt.value}>
                {(opt) => (
                  <UiButton
                    size="sm"
                    variant={draft().envMode === opt().value ? "primary" : "secondary"}
                    label={opt().label}
                    disabled={saving() || props.controlsDisabled}
                    onPress={() => updateDraft({ envMode: opt().value })}
                    testID={`settings-provider-env-mode-${props.row.instanceId}-${opt().value}`}
                  />
                )}
              </Each>
            </View>
            <If when={draft().envMode === "keep"}>
              <FieldDescription label="Server-stored environment variables are hidden and preserved when saving." />
            </If>
            <If when={draft().envMode === "clear"}>
              <FieldDescription label="All server-stored environment variables for this provider will be removed on save." />
            </If>
            <If when={draft().envMode === "replace"}>
              <View class="gap-1">
                <SettingsField
                  value={draft().envText}
                  onChange={(value) => updateDraft({ envText: value })}
                  placeholder={"API_KEY=secret://keyring/api-key\nLOG_LEVEL=info"}
                  multiline
                  minHeight={72}
                  mono
                  hint="One KEY=VALUE per line. Replaces previously stored environment variables."
                  testID={`settings-provider-field-env-${props.row.instanceId}`}
                />
                <If when={validationErrors().envText}>
                  {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
                </If>
              </View>
            </If>
          </View>

          <View class="gap-1">
            <SettingsField
              label="Default model (optional)"
              value={draft().defaultModel}
              onChange={(value) => updateDraft({ defaultModel: value })}
              placeholder="Leave blank to use provider default"
              mono
              testID={`settings-provider-field-default-model-${props.row.instanceId}`}
            />
            <If when={validationErrors().defaultModel}>
              {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
            </If>
          </View>

          <If when={supportsGeminiDir()}>
            <View class="gap-1.5">
              <FieldLabel label="Gemini dir" />
              <View class="flex-row items-center gap-2">
                <View class="flex-1 min-w-0">
                  <SettingsField
                    value={draft().geminiDir}
                    onChange={(value) => updateDraft({ geminiDir: value })}
                    placeholder="~/.gemini"
                    mono
                    testID="settings-path-agy-gemini"
                  />
                </View>
                <UiButton
                  size="sm"
                  variant="secondary"
                  label="Browse…"
                  disabled={!props.canBrowseServerDir}
                  onPress={() =>
                    props.onOpenGeminiDirBrowser(draft().geminiDir, (picked) =>
                      updateDraft({ geminiDir: picked }),
                    )
                  }
                  testID="settings-path-agy-gemini-browse"
                />
              </View>
              <FieldDescription label="Optional profile directory for Antigravity." />
              <If when={validationErrors().geminiDir}>
                {(msg) => <Text class="text-xs text-destructive">{msg()}</Text>}
              </If>
            </View>
          </If>

          <ToneAlert message={saveError()} />
          <ToneAlert message={saveSuccess()} tone="success" />

          <View class="flex-row items-center justify-between gap-3 pt-1">
            <View>
              <If when={canDelete()}>
                <UiButton
                  size="sm"
                  variant="ghost"
                  label="Delete"
                  disabled={props.controlsDisabled || saving() || props.toggling}
                  leading={<UiIcon name="trash" class="size-3.5 shrink-0 tint-destructive" />}
                  onPress={props.onRequestDelete}
                  testID={`settings-provider-delete-${props.row.instanceId}`}
                />
              </If>
            </View>
            <UiButton
              size="sm"
              variant="primary"
              label={saving() ? "Saving…" : "Save"}
              disabled={props.controlsDisabled || saving() || props.toggling}
              leading={saving() ? <Spinner class="size-3.5" /> : undefined}
              onPress={() => void handleSave()}
              testID={`settings-provider-save-${props.row.instanceId}`}
            />
          </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
