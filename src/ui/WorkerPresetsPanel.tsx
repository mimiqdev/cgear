import { computed, effect, signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  FieldLabel,
  Input,
  Separator,
  Spinner,
  Switch,
  Textarea,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  InteractionMode,
  ModelSelection,
  RuntimeMode,
  WorkerPreset,
  WorkerPresetInput,
  WorkspaceMode,
} from "../contracts";
import type { ClientRegistry, EnvironmentStore } from "../runtime";
import { UiIcon } from "./icons";
import { UiButton, UiSelect } from "./primitives";
import {
  currentEffortValue,
  decodeModelValue,
  describeError,
  encodeModelValue,
  findModelInfoForSelection,
  modelLabelForSelection,
  modelSelectItems,
  RUNTIME_MODES,
  runtimeModeLabel,
  withModelOption,
} from "./logic";
import { copyPresetName, workerPresetSummary } from "./workerPresetsLogic";

// C-Gear-specific: T3 Code has no Worker role presets (issue #129). Layout follows
// SecretsSettingsPanel (Card list + standard-density editor Dialog).

export interface WorkerPresetsPanelProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
}

const UNSET = "__unset__";

const MODEL_UNSET_ITEM = { value: UNSET, title: "Lead chooses" };

const CAP_ITEMS = [
  { value: UNSET, title: "No extra cap" },
  ...RUNTIME_MODES.map((mode) => ({ value: mode, title: runtimeModeLabel(mode) })),
];

const INTERACTION_ITEMS = [
  { value: UNSET, title: "Lead chooses" },
  { value: "default", title: "Act" },
  { value: "plan", title: "Plan first" },
];

const ISOLATION_ITEMS = [
  { value: UNSET, title: "Lead chooses" },
  { value: "shared", title: "Shared workspace" },
  { value: "worktree", title: "Isolated git worktree" },
];

export function WorkerPresetsPanel(props: WorkerPresetsPanelProps) {
  const presets = signal<WorkerPreset[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const busyId = signal<string | null>(null);

  const dialogOpen = signal(false);
  const editing = signal<WorkerPreset | null>(null);
  const formName = signal("");
  const formResponsibility = signal("");
  const formModel = signal<ModelSelection | null>(null);
  const formCap = signal<RuntimeMode | null>(null);
  const formInteraction = signal<InteractionMode | null>(null);
  const formIsolation = signal<WorkspaceMode | null>(null);
  const formBlind = signal(false);
  const formSaving = signal(false);
  const formError = signal<string | null>(null);

  const confirmDelete = signal<WorkerPreset | null>(null);

  let loadToken = 0;

  const envStore = computed<EnvironmentStore | null>(() =>
    props.environmentId === null ? null : props.registry.getStore(props.environmentId),
  );

  const canOperate = computed(() =>
    props.environmentId !== null
      ? props.registry.hasSessionScope(props.environmentId, "orchestration:operate")
      : false,
  );

  const sortByName = (items: WorkerPreset[]) =>
    [...items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const loadPresets = async (envId: EnvironmentId) => {
    const token = ++loadToken;
    loading.set(true);
    loadError.set(null);
    try {
      const items = await props.registry.listWorkerPresets(envId);
      if (token !== loadToken) return;
      presets.set(sortByName(items));
    } catch (err) {
      if (token !== loadToken) return;
      loadError.set(describeError(err));
    } finally {
      if (token === loadToken) loading.set(false);
    }
  };

  effect(() => {
    const envId = props.environmentId;
    if (!props.open) return;
    if (envId === null) {
      presets.set([]);
      loadError.set(null);
      return;
    }
    void loadPresets(envId);
  });

  const upsertLocal = (saved: WorkerPreset) => {
    presets.update((current) => sortByName([...current.filter((p) => p.id !== saved.id), saved]));
  };

  const modelItems = computed(() => [
    MODEL_UNSET_ITEM,
    ...modelSelectItems(envStore(), formModel()),
  ]);

  const effort = computed(() => {
    const selection = formModel();
    if (selection === null) return null;
    return currentEffortValue(findModelInfoForSelection(envStore(), selection), selection);
  });

  const openEditor = (existing: WorkerPreset | null) => {
    editing.set(existing);
    formName.set(existing?.name ?? "");
    formResponsibility.set(existing?.responsibility ?? "");
    formModel.set(existing?.modelSelection ?? null);
    formCap.set(existing?.runtimeCeiling ?? null);
    formInteraction.set(existing?.interactionMode ?? null);
    formIsolation.set(existing?.isolation ?? null);
    formBlind.set(existing?.blind ?? false);
    formError.set(null);
    dialogOpen.set(true);
  };

  const closeEditor = () => {
    if (formSaving()) return;
    dialogOpen.set(false);
  };

  const formInput = (): WorkerPresetInput => {
    const input: WorkerPresetInput = {
      name: formName().trim(),
      responsibility: formResponsibility().trim(),
      blind: formBlind(),
    };
    const model = formModel();
    if (model !== null) input.modelSelection = model;
    const cap = formCap();
    if (cap !== null) input.runtimeCeiling = cap;
    const interaction = formInteraction();
    if (interaction !== null) input.interactionMode = interaction;
    const isolation = formIsolation();
    if (isolation !== null) input.isolation = isolation;
    return input;
  };

  const handleSave = async () => {
    const envId = props.environmentId;
    if (envId === null || formSaving()) return;
    const input = formInput();
    if (input.name === "") {
      formError.set("Preset name is required.");
      return;
    }
    formSaving.set(true);
    formError.set(null);
    try {
      const existing = editing();
      const saved = existing
        ? await props.registry.updateWorkerPreset(envId, existing.id, input)
        : await props.registry.createWorkerPreset(envId, input);
      upsertLocal(saved);
      dialogOpen.set(false);
      toast.success(existing ? `Updated preset "${saved.name}"` : `Saved preset "${saved.name}"`);
    } catch (err) {
      formError.set(describeError(err));
    } finally {
      formSaving.set(false);
    }
  };

  const handleCopy = async (preset: WorkerPreset) => {
    const envId = props.environmentId;
    if (envId === null || busyId() !== null) return;
    busyId.set(preset.id);
    loadError.set(null);
    try {
      const input: WorkerPresetInput = {
        name: copyPresetName(
          preset.name,
          presets().map((p) => p.name),
        ),
        responsibility: preset.responsibility,
        blind: preset.blind,
      };
      if (preset.modelSelection) input.modelSelection = preset.modelSelection;
      if (preset.runtimeCeiling) input.runtimeCeiling = preset.runtimeCeiling;
      if (preset.interactionMode) input.interactionMode = preset.interactionMode;
      if (preset.isolation) input.isolation = preset.isolation;
      const saved = await props.registry.createWorkerPreset(envId, input);
      upsertLocal(saved);
      toast.success(`Copied to "${saved.name}"`);
    } catch (err) {
      loadError.set(describeError(err));
    } finally {
      busyId.set(null);
    }
  };

  const handleDelete = async () => {
    const envId = props.environmentId;
    const preset = confirmDelete();
    if (envId === null || preset === null || busyId() !== null) return;
    busyId.set(preset.id);
    loadError.set(null);
    try {
      await props.registry.deleteWorkerPreset(envId, preset.id);
      presets.update((current) => current.filter((p) => p.id !== preset.id));
      confirmDelete.set(null);
      toast.success(`Deleted preset "${preset.name}"`);
    } catch (err) {
      loadError.set(describeError(err));
      confirmDelete.set(null);
    } finally {
      busyId.set(null);
    }
  };

  return (
    <View testID="settings-worker-presets-panel" class="gap-4">
      <Card class="gap-0 overflow-hidden border border-border/50 bg-card/50 pb-0 shadow-none">
        <CardHeader class="pb-4">
          <CardTitle title={`Worker presets (${presets().length})`} />
          <CardDescription description="Reusable roles a Topic Lead can pick when it delegates. A preset only narrows what the Lead already may do; it grants no access of its own. Editing changes future Workers only." />
          <CardAction>
            <UiButton
              variant="primary"
              size="sm"
              label="Add preset"
              leading={<UiIcon name="plus" class="size-3.5" />}
              disabled={props.environmentId === null || !canOperate()}
              onPress={() => openEditor(null)}
              testID="worker-presets-add-button"
            />
          </CardAction>
        </CardHeader>

        <Separator class="bg-border/50" />

        <If when={loadError() !== null}>
          <View class="px-6 pt-4">
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={loadError() ?? ""} />
            </Alert>
          </View>
        </If>

        <If when={props.environmentId === null}>
          <CardContent class="py-8">
            <Empty class="border border-dashed border-border/50 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <UiIcon name="bot" class="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle title="No environment connected" />
                <EmptyDescription description="Connect to an environment to manage its Worker presets." />
              </EmptyHeader>
            </Empty>
          </CardContent>
        </If>

        <If when={props.environmentId !== null && loading() && presets().length === 0}>
          <View class="flex-row items-center justify-center gap-2 py-8">
            <Spinner class="size-4" />
            <Text class="text-xs text-muted-foreground">Loading Worker presets…</Text>
          </View>
        </If>

        <If
          when={
            props.environmentId !== null &&
            !loading() &&
            presets().length === 0 &&
            loadError() === null
          }
        >
          <CardContent class="py-8">
            <Empty class="border border-dashed border-border/50 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <UiIcon name="bot" class="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle title="No Worker presets yet" />
                <EmptyDescription description="Save roles such as a test runner or a read-only reviewer, then ask the Lead to use them by name." />
              </EmptyHeader>
              <If when={canOperate()}>
                <EmptyContent>
                  <UiButton
                    size="sm"
                    variant="secondary"
                    label="Add your first preset"
                    onPress={() => openEditor(null)}
                    testID="worker-presets-empty-add-button"
                  />
                </EmptyContent>
              </If>
            </Empty>
          </CardContent>
        </If>

        <If when={presets().length > 0}>
          <View>
            <Each of={presets()} key={(item) => item.id}>
              {(item) => (
                <View
                  testID={`worker-preset-row-${item().id}`}
                  class="flex-row flex-wrap items-center justify-between gap-3 border-b border-border/50 px-6 py-3.5 last:border-b-0"
                >
                    <View class="min-w-0 flex-1 gap-1">
                      <View class="flex-row flex-wrap items-center gap-2">
                        <UiIcon name="bot" class="size-3.5 shrink-0 text-muted-foreground" />
                        <Text class="text-sm font-medium text-foreground truncate">
                          {item().name}
                        </Text>
                        <Each
                          of={workerPresetSummary(
                            item(),
                            item().modelSelection
                              ? modelLabelForSelection(envStore(), item().modelSelection ?? null)
                              : null,
                          )}
                          key={(label) => label}
                        >
                          {(label) => (
                            <Badge label={label()} variant="secondary" class="text-[11px]" />
                          )}
                        </Each>
                      </View>
                      <If when={item().responsibility !== ""}>
                        <Text class="text-xs text-muted-foreground truncate">
                          {item().responsibility}
                        </Text>
                      </If>
                      <Text class="text-[11px] text-muted-foreground/80">
                        Revision {item().revision}
                      </Text>
                    </View>

                    <If when={canOperate()}>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label="Edit"
                          disabled={busyId() !== null}
                          onPress={() => openEditor(item())}
                          testID={`worker-preset-edit-${item().id}`}
                        />
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label={busyId() === item().id && confirmDelete() === null ? "Copying…" : "Copy"}
                          disabled={busyId() !== null}
                          onPress={() => void handleCopy(item())}
                          testID={`worker-preset-copy-${item().id}`}
                        />
                        <UiButton
                          size="xs"
                          variant="danger"
                          label="Delete"
                          leading={<UiIcon name="trash" class="size-3 text-current" />}
                          disabled={busyId() !== null}
                          onPress={() => confirmDelete.set(item())}
                          testID={`worker-preset-delete-${item().id}`}
                        />
                      </View>
                    </If>
                  </View>
                )}
            </Each>
          </View>
        </If>
      </Card>

      <Dialog
        open={dialogOpen()}
        onOpenChange={({ open }) => {
          if (!open) closeEditor();
        }}
      >
        <DialogContent class="sm:max-w-lg p-6 gap-4 bg-popover">
          <DialogHeader>
            <DialogTitle text={editing() ? "Edit Worker preset" : "Add Worker preset"} />
            <DialogDescription text="Settings left to the Lead come from each delegation. The repository always comes from the current Topic." />
          </DialogHeader>

          <View class="gap-3">
            <View class="gap-1.5">
              <FieldLabel label="Name" />
              <Input
                value={formName()}
                disabled={formSaving()}
                placeholder="Linux tester"
                onChange={({ value }) => {
                  formName.set(value);
                  if (formError() !== null) formError.set(null);
                }}
                testID="worker-preset-dialog-name"
              />
            </View>

            <View class="gap-1.5">
              <FieldLabel label="Responsibility" />
              <Textarea
                value={formResponsibility()}
                disabled={formSaving()}
                placeholder="Run the test suite, report failures with logs, and do not change application code."
                class="min-h-20"
                onChange={({ value }) => formResponsibility.set(value)}
                testID="worker-preset-dialog-responsibility"
              />
            </View>

            <View class="flex-row flex-wrap gap-3">
              <View class="min-w-[200px] flex-1 gap-1.5">
                <FieldLabel label="Model" />
                <UiSelect
                  items={modelItems()}
                  value={(() => {
                    const selection = formModel();
                    return selection === null
                      ? UNSET
                      : encodeModelValue(selection.instanceId, selection.model);
                  })()}
                  disabled={formSaving()}
                  onValueChange={({ value }) => {
                    if (value === null || value === UNSET) {
                      formModel.set(null);
                      return;
                    }
                    const decoded = decodeModelValue(value);
                    if (decoded !== null) {
                      formModel.set({ instanceId: decoded.instanceId, model: decoded.model });
                    }
                  }}
                  accessibilityLabel="Preset model"
                  testID="worker-preset-dialog-model"
                />
              </View>
              <If when={effort() !== null}>
                <View class="w-[160px] gap-1.5">
                  <FieldLabel label={effort()?.label ?? "Thinking"} />
                  <UiSelect
                    items={(effort()?.values ?? []).map((value) => ({ value, title: value }))}
                    value={effort()?.value ?? ""}
                    disabled={formSaving()}
                    onValueChange={({ value }) => {
                      const selection = formModel();
                      const state = effort();
                      if (value === null || selection === null || state === null) return;
                      formModel.set(withModelOption(selection, state.optionId, value));
                    }}
                    accessibilityLabel="Preset thinking level"
                    testID="worker-preset-dialog-effort"
                  />
                </View>
              </If>
            </View>

            <View class="flex-row flex-wrap gap-3">
              <View class="min-w-[160px] flex-1 gap-1.5">
                <FieldLabel label="Permission cap" />
                <UiSelect
                  items={CAP_ITEMS}
                  value={formCap() ?? UNSET}
                  disabled={formSaving()}
                  onValueChange={({ value }) => {
                    formCap.set(
                      value === null || value === UNSET ? null : (value as RuntimeMode),
                    );
                  }}
                  accessibilityLabel="Preset permission cap"
                  testID="worker-preset-dialog-cap"
                />
              </View>
              <View class="min-w-[140px] flex-1 gap-1.5">
                <FieldLabel label="Mode" />
                <UiSelect
                  items={INTERACTION_ITEMS}
                  value={formInteraction() ?? UNSET}
                  disabled={formSaving()}
                  onValueChange={({ value }) => {
                    formInteraction.set(
                      value === null || value === UNSET ? null : (value as InteractionMode),
                    );
                  }}
                  accessibilityLabel="Preset interaction mode"
                  testID="worker-preset-dialog-interaction"
                />
              </View>
              <View class="min-w-[180px] flex-1 gap-1.5">
                <FieldLabel label="Workspace" />
                <UiSelect
                  items={ISOLATION_ITEMS}
                  value={formIsolation() ?? UNSET}
                  disabled={formSaving()}
                  onValueChange={({ value }) => {
                    formIsolation.set(
                      value === null || value === UNSET ? null : (value as WorkspaceMode),
                    );
                  }}
                  accessibilityLabel="Preset workspace isolation"
                  testID="worker-preset-dialog-isolation"
                />
              </View>
            </View>

            <View class="flex-row items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">Blind reviewer</Text>
                <Text class="text-xs text-muted-foreground">
                  Fresh context with no access to other threads. The Lead cannot turn this off.
                </Text>
              </View>
              <Switch
                checked={formBlind()}
                disabled={formSaving()}
                onCheckedChange={({ checked }) => formBlind.set(checked)}
                accessibilityLabel="Blind reviewer"
                testID="worker-preset-dialog-blind"
              />
            </View>

            <If when={formError() !== null}>
              <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertDescription description={formError() ?? ""} />
              </Alert>
            </If>
          </View>

          <DialogFooter class="flex-row justify-end gap-2">
            <UiButton
              variant="secondary"
              label="Cancel"
              disabled={formSaving()}
              onPress={closeEditor}
              testID="worker-preset-dialog-cancel"
            />
            <UiButton
              variant="primary"
              label={formSaving() ? "Saving…" : editing() ? "Save changes" : "Save preset"}
              leading={formSaving() ? <Spinner class="size-3.5" /> : undefined}
              disabled={formSaving()}
              onPress={() => void handleSave()}
              testID="worker-preset-dialog-save"
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={confirmDelete() !== null}
        onOpenChange={({ open }) => {
          if (!open && busyId() === null) confirmDelete.set(null);
        }}
      >
        <DialogContent class="sm:max-w-md p-6 gap-4 bg-popover">
          <DialogHeader>
            <DialogTitle text={`Delete "${confirmDelete()?.name ?? ""}"?`} />
            <DialogDescription text="The Lead can no longer pick this preset. Workers already started keep the settings they ran with." />
          </DialogHeader>
          <DialogFooter class="flex-row justify-end gap-2">
            <UiButton
              variant="secondary"
              label="Cancel"
              disabled={busyId() !== null}
              onPress={() => confirmDelete.set(null)}
              testID="worker-preset-delete-cancel"
            />
            <UiButton
              variant="danger"
              label={busyId() !== null ? "Deleting…" : "Delete preset"}
              leading={busyId() !== null ? <Spinner class="size-3.5" /> : undefined}
              disabled={busyId() !== null}
              onPress={() => void handleDelete()}
              testID="worker-preset-delete-confirm"
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
