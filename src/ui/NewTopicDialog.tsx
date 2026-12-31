import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Switch,
  Textarea,
  toast,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  RuntimeMode,
  TopicLeadMode,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  decodeModelValue,
  describeError,
  dispatchChecked,
  encodeModelValue,
  environmentById,
} from "./logic";
import { uiStorage } from "./nshPersistence";
import { CompactSelect, UiButton, UiErrorBanner } from "./primitives";
import { ProviderIcon } from "./ProviderIcon";
import {
  allowedWorkerCeilingModes,
  formatEnvironmentChoiceLabel,
  formatLeadModeLabel,
  formatRuntimeCeilingLabel,
  listEligibleLeadModelOptions,
  loadLastUsedLeadModel,
  narrowRuntimeModeToCeiling,
  reconcileLeadModelSelection,
  resolveDefaultLeadEnvironmentId,
  saveLastUsedLeadModel,
  slugifyTopicInput,
  visibleUserProjects,
} from "./topicUiLogic";

export interface NewTopicDialogProps {
  registry: ClientRegistry;
  open: boolean;
  environmentId: EnvironmentId | null;
  initialProject?: { environmentId: EnvironmentId; projectId: ProjectId } | null;
  onClose: () => void;
  onCreated?: (input: { environmentId: EnvironmentId; topicId: string; leadThreadId: string }) => void;
}

function generateClientId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

export function NewTopicDialog(props: NewTopicDialogProps) {
  const title = signal("");
  const briefMd = signal("");
  const leadEnvId = signal<EnvironmentId | null>(null);
  // Explicit user choice kept separate from derived defaults so switching the primary
  // project updates the derived Lead model until the user picks one manually.
  const explicitLeadModel = signal<ModelSelection | null>(null);
  const selectedProjects = signal<
    Array<{ environmentId: EnvironmentId; projectId: ProjectId; isPrimary: boolean; note: string }>
  >([]);
  const leadMode = signal<TopicLeadMode>("read_only");
  const strictEnforcement = signal(false);
  const workerCeiling = signal<RuntimeMode>("full-access");
  const busy = signal(false);
  const error = signal<string | null>(null);

  const environments = computed(() => props.registry.environments());

  const envId = computed<EnvironmentId | null>(() => {
    const chosen = leadEnvId();
    const list = environments();
    if (chosen !== null && list.some((entry) => entry.environmentId === chosen)) {
      return chosen;
    }
    return resolveDefaultLeadEnvironmentId({
      environments: list,
      primaryProjectEnvironmentId: props.initialProject?.environmentId ?? null,
      activeEnvironmentId: props.environmentId ?? props.registry.activeEnvironmentId(),
    });
  });

  const store = computed(() => {
    const id = envId();
    return id ? props.registry.getStore(id) : null;
  });

  const sessionCeiling = computed<RuntimeMode>(
    () => environmentById(environments(), envId())?.maxRuntimeMode ?? "full-access",
  );

  const allowedCeilings = computed<RuntimeMode[]>(() =>
    allowedWorkerCeilingModes(sessionCeiling()),
  );

  const effectiveWorkerCeiling = computed<RuntimeMode>(() =>
    narrowRuntimeModeToCeiling(workerCeiling(), sessionCeiling()),
  );

  const userProjects = computed(() =>
    visibleUserProjects(store()?.projects() ?? []),
  );

  const primaryProjectModel = computed<ModelSelection | null>(() => {
    const activeEnv = envId();
    const scoped = selectedProjects().filter((entry) => entry.environmentId === activeEnv);
    const primary = scoped.find((entry) => entry.isPrimary) ?? scoped[0];
    if (!primary) return null;
    const match = userProjects().find((p) => p.id === primary.projectId);
    return match?.defaultModelSelection ?? null;
  });

  const leadModelOptions = computed(() => {
    const targetStore = store();
    if (!targetStore) return [];
    return listEligibleLeadModelOptions(
      targetStore.providers(),
      targetStore.modelsByProvider(),
      strictEnforcement(),
      leadMode(),
    );
  });

  const resolveLeadSelection = (
    targetEnvId: EnvironmentId | null,
    current: ModelSelection | null,
    strict: boolean,
    mode: TopicLeadMode,
  ) => {
    const targetStore = targetEnvId ? props.registry.getStore(targetEnvId) : null;
    if (!targetStore) {
      return { ok: false as const, error: "Connect to an environment before creating a Topic." };
    }
    const recentModels = targetEnvId ? props.registry.getRecentModels(targetEnvId) : [];
    const lastUsedLeadModel = loadLastUsedLeadModel(targetEnvId);
    const preferredModel = untracked(primaryProjectModel);
    return reconcileLeadModelSelection(
      current,
      targetStore.providers(),
      targetStore.modelsByProvider(),
      strict,
      mode,
      {
        preferredModel,
        lastUsedLeadModel,
        recentModels,
      },
    );
  };

  const effectiveLeadSelection = computed(() => {
    uiStorage.revision();
    const targetEnvId = envId();
    const targetStore = store();
    if (!targetEnvId || !targetStore) {
      return { ok: false as const, error: "Connect to an environment before creating a Topic." };
    }
    return reconcileLeadModelSelection(
      explicitLeadModel(),
      targetStore.providers(),
      targetStore.modelsByProvider(),
      strictEnforcement(),
      leadMode(),
      {
        preferredModel: primaryProjectModel(),
        lastUsedLeadModel: loadLastUsedLeadModel(targetEnvId),
        recentModels: props.registry.getRecentModels(targetEnvId),
      },
    );
  });

  const effectiveLeadModelValue = computed<string | null>(() => {
    const resolved = effectiveLeadSelection();
    if (!resolved.ok) return null;
    return encodeModelValue(resolved.providerInstanceId, resolved.modelSelection.model);
  });

  const leadModelDriverByValue = computed(() => {
    const map = new Map<string, string>();
    for (const option of leadModelOptions()) {
      map.set(option.value, option.driver);
    }
    return map;
  });

  const activeLeadModelDriver = computed<string | null>(() => {
    const val = effectiveLeadModelValue();
    if (val === null) return null;
    const fromOption = leadModelDriverByValue().get(val);
    if (fromOption !== undefined) return fromOption;
    const resolved = effectiveLeadSelection();
    if (!resolved.ok) return null;
    const matched = store()?.providers().find((p) => p.instanceId === resolved.providerInstanceId);
    return matched?.driver ?? resolved.providerInstanceId;
  });

  const envSelectItems = computed(() => {
    const list = environments();
    return list.map((env) => ({
      value: env.environmentId,
      title: formatEnvironmentChoiceLabel(env, list),
    }));
  });

  const handleSelectLeadEnv = (nextEnvId: EnvironmentId) => {
    if (nextEnvId === envId()) return;
    leadEnvId.set(nextEnvId);
    const nextStore = props.registry.getStore(nextEnvId);
    const nextProjects = visibleUserProjects(nextStore?.projects() ?? []);
    const nextProjectIds = new Set(nextProjects.map((p) => p.id));
    // Project bindings are scoped by (environmentId, projectId); clear cross-env bindings.
    const retained = selectedProjects().filter(
      (entry) => entry.environmentId === nextEnvId && nextProjectIds.has(entry.projectId),
    );
    if (retained.length === 1 && !retained[0]!.isPrimary) {
      retained[0] = { ...retained[0]!, isPrimary: true };
    }
    selectedProjects.set(retained);

    const explicit = explicitLeadModel();
    if (explicit !== null) {
      const reconciled = resolveLeadSelection(
        nextEnvId,
        explicit,
        strictEnforcement(),
        leadMode(),
      );
      explicitLeadModel.set(
        reconciled.ok &&
          reconciled.modelSelection.instanceId === explicit.instanceId &&
          reconciled.modelSelection.model === explicit.model
          ? reconciled.modelSelection
          : null,
      );
    }
    workerCeiling.set(
      narrowRuntimeModeToCeiling(
        workerCeiling(),
        environmentById(environments(), nextEnvId)?.maxRuntimeMode ?? "full-access",
      ),
    );
    error.set(null);
  };

  let wasOpen = false;
  effect(() => {
    const isOpen = props.open;
    if (isOpen && !wasOpen) {
      title.set("");
      briefMd.set("");
      const list = untracked(environments);
      const initialProject = untracked(() => props.initialProject ?? null);
      const activeEnv = untracked(() => props.environmentId ?? props.registry.activeEnvironmentId());
      const defaultEnvId = resolveDefaultLeadEnvironmentId({
        environments: list,
        primaryProjectEnvironmentId: initialProject?.environmentId ?? null,
        activeEnvironmentId: activeEnv,
      });
      leadEnvId.set(defaultEnvId);

      const defaultStore = defaultEnvId ? props.registry.getStore(defaultEnvId) : null;
      const available = visibleUserProjects(defaultStore?.projects() ?? []);
      const matchInitial =
        initialProject !== null &&
        initialProject.environmentId === defaultEnvId &&
        available.some((p) => p.id === initialProject.projectId);
      if (matchInitial && defaultEnvId !== null) {
        selectedProjects.set([
          {
            environmentId: defaultEnvId,
            projectId: initialProject!.projectId,
            isPrimary: true,
            note: "",
          },
        ]);
      } else {
        const firstProject = available[0]?.id ?? "";
        selectedProjects.set(
          firstProject && defaultEnvId !== null
            ? [
                {
                  environmentId: defaultEnvId,
                  projectId: firstProject as ProjectId,
                  isPrimary: true,
                  note: "",
                },
              ]
            : [],
        );
      }

      leadMode.set("read_only");
      strictEnforcement.set(false);
      const defaultCeiling =
        environmentById(list, defaultEnvId)?.maxRuntimeMode ?? "full-access";
      workerCeiling.set(narrowRuntimeModeToCeiling("full-access", defaultCeiling));
      explicitLeadModel.set(null);
      error.set(null);
      busy.set(false);
    }
    wasOpen = isOpen;
  });

  const handleSubmit = async () => {
    const targetEnvId = envId();
    const targetStore = store();
    if (!targetEnvId || !targetStore) {
      error.set("Connect to an environment before creating a Topic.");
      return;
    }
    const cleanTitle = title().trim();
    if (!cleanTitle) {
      error.set("Topic title is required.");
      return;
    }

    const selection = effectiveLeadSelection();
    if (!selection.ok) {
      error.set(selection.error);
      return;
    }

    busy.set(true);
    error.set(null);
    try {
      const topicId = generateClientId("topic");
      const leadThreadId = generateClientId("thread");
      const validIds = new Set(userProjects().map((p) => p.id));
      const projectsPayload = selectedProjects()
        .filter((p) => p.environmentId === targetEnvId && validIds.has(p.projectId))
        .map((p) => ({
          projectId: p.projectId,
          isPrimary: p.isPrimary,
          note: p.note.trim(),
        }));
      await dispatchChecked(props.registry, targetEnvId, {
        type: "topicCreate",
        topicId,
        slug: slugifyTopicInput(cleanTitle),
        title: cleanTitle,
        briefMd: briefMd().trim(),
        leadThreadId,
        providerInstanceId: selection.providerInstanceId,
        modelSelection: selection.modelSelection,
        leadMode: leadMode(),
        strictEnforcement: strictEnforcement(),
        workerRuntimeCeiling: effectiveWorkerCeiling(),
        maxAutoTurnsPerHumanTurn: 15,
        projects: projectsPayload,
      });
      saveLastUsedLeadModel(targetEnvId, selection.modelSelection);
      const effectiveProjectId =
        projectsPayload.find((p) => p.isPrimary)?.projectId ??
        projectsPayload[0]?.projectId ??
        null;
      props.registry.selectEnvironmentProjectThread(
        targetEnvId,
        effectiveProjectId,
        leadThreadId,
      );
      toast.success(`Created Topic "${cleanTitle}"`);
      props.onCreated?.({ environmentId: targetEnvId, topicId, leadThreadId });
      props.onClose();
    } catch (err) {
      error.set(describeError(err));
    } finally {
      busy.set(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={({ open }) => {
        if (!open && !busy()) props.onClose();
      }}
    >
      <DialogContent class="max-w-lg p-6 gap-4">
        <DialogHeader>
          <DialogTitle text="New Topic" />
          <DialogDescription text="Create a persistent Topic with a Lead Coordinator, shared Brief, and versioned Memory." />
        </DialogHeader>

        <Scroll style={{ maxHeight: 360 }} contentClass="flex flex-col gap-4 pr-1">
          <If when={error() !== null}>
            <UiErrorBanner message={error()} />
          </If>

          <Field>
            <FieldLabel label="Title" />
            <Input
              class="h-9 text-sm"
              placeholder="e.g. Direct-IP Auth Migration"
              value={title()}
              onChange={({ value }) => title.set(value)}
              onSubmit={() => void handleSubmit()}
              testID="new-topic-title-input"
            />
          </Field>

          <Field>
            <FieldLabel label="Brief (Markdown)" />
            <Textarea
              class="min-h-24 text-sm"
              placeholder="Goals, constraints, and scope for the Lead Coordinator..."
              value={briefMd()}
              onChange={({ value }) => briefMd.set(value)}
              testID="new-topic-brief-input"
            />
          </Field>

          <View class="flex flex-col gap-1.5 rounded-md border border-border/80 bg-muted/20 p-2.5">
            <View class="flex-row items-start gap-2.5">
              <View class="flex-1 min-w-0 flex-col gap-1">
                <Text class="text-[11px] font-medium text-foreground">
                  Lead Runtime Environment
                </Text>
                <CompactSelect
                  size="sm"
                  class="w-full"
                  value={envId()}
                  placeholder="No environment"
                  disabled={envSelectItems().length === 0}
                  accessibilityLabel="Lead Runtime Environment"
                  testID="new-topic-lead-env-select"
                  items={envSelectItems()}
                  onValueChange={({ value }) => {
                    if (value) handleSelectLeadEnv(value as EnvironmentId);
                  }}
                />
              </View>

              <View class="flex-1 min-w-0 flex-col gap-1">
                <Text class="text-[11px] font-medium text-foreground">
                  Lead Model (optional)
                </Text>
                <CompactSelect
                  size="sm"
                  class="w-full"
                  value={effectiveLeadModelValue()}
                  placeholder="No eligible model"
                  disabled={leadModelOptions().length === 0}
                  accessibilityLabel="Lead Model"
                  testID="new-topic-lead-model-select"
                  leading={
                    <If when={activeLeadModelDriver() !== null}>
                      <ProviderIcon provider={activeLeadModelDriver()} size="xs" />
                    </If>
                  }
                  renderItemLeading={(entry) => (
                    <ProviderIcon
                      provider={leadModelDriverByValue().get(entry.value) ?? entry.value}
                      size="xs"
                    />
                  )}
                  items={leadModelOptions().map((option) => ({
                    value: option.value,
                    title: option.title,
                  }))}
                  onValueChange={({ value }) => {
                    if (!value) return;
                    const decoded = decodeModelValue(value);
                    if (!decoded) return;
                    explicitLeadModel.set({
                      instanceId: decoded.instanceId,
                      model: decoded.model,
                      options: [],
                    });
                    error.set(null);
                  }}
                />
              </View>
            </View>
            <Text class="text-[11px] text-muted-foreground">
              Sets where the Lead session runs. Delegated Workers can still target other machines.
            </Text>
            <If when={!effectiveLeadSelection().ok}>
              <Text class="text-[11px] text-destructive" testID="new-topic-lead-model-warning">
                {!effectiveLeadSelection().ok ? (effectiveLeadSelection() as { ok: false; error: string }).error : ""}
              </Text>
            </If>
          </View>

          <Field>
            <FieldLabel
              label={
                selectedProjects().length >= 2
                  ? `Bound Projects (${selectedProjects().length} — choose Primary & role notes)`
                  : "Projects (optional — select multiple for multi-repo Topics)"
              }
            />
            <View class="flex flex-col gap-1.5 rounded-md border border-border p-2">
              <If when={userProjects().length === 0}>
                <Text class="text-xs text-muted-foreground">No user projects available yet.</Text>
              </If>
              <Each of={userProjects()} key={(p) => p.id}>
                {(project) => {
                  const selected = computed(() => {
                    const activeEnv = envId();
                    return selectedProjects().find(
                      (entry) =>
                        entry.environmentId === activeEnv && entry.projectId === project().id,
                    );
                  });
                  const isMulti = computed(() => selectedProjects().length >= 2);
                  return (
                    <View class="flex flex-col gap-1.5 rounded-md px-2 py-1.5 hover:bg-accent/40">
                      <View class="flex-row items-center justify-between gap-2">
                        <View
                          role="button"
                          focusable
                          testID={`new-topic-project-${project().id}`}
                          onPress={() => {
                            const activeEnv = envId();
                            if (activeEnv === null) return;
                            const cur = selectedProjects();
                            const exists = cur.some(
                              (e) =>
                                e.environmentId === activeEnv && e.projectId === project().id,
                            );
                            if (exists) {
                              const next = cur.filter(
                                (e) =>
                                  !(
                                    e.environmentId === activeEnv && e.projectId === project().id
                                  ),
                              );
                              if (next.length === 1) {
                                next[0] = { ...next[0]!, isPrimary: true };
                              }
                              selectedProjects.set(next);
                            } else {
                              selectedProjects.set([
                                ...cur,
                                {
                                  environmentId: activeEnv,
                                  projectId: project().id,
                                  isPrimary: cur.length === 0,
                                  note: "",
                                },
                              ]);
                            }
                          }}
                          class="flex-1 min-w-0 flex-row items-center gap-2"
                        >
                          <Text class="font-mono text-xs text-muted-foreground">
                            {selected() !== undefined ? "[x]" : "[ ]"}
                          </Text>
                          <Text class="truncate text-sm text-foreground">{project().title}</Text>
                        </View>
                        {/* Progressive disclosure: Primary toggle appears only when >= 2 projects are bound */}
                        <If when={isMulti() && selected() !== undefined}>
                          <UiButton
                            variant={selected()?.isPrimary ? "primary" : "secondary"}
                            selected={selected()?.isPrimary}
                            size="xs"
                            label={selected()?.isPrimary ? "Primary" : "Set Primary"}
                            testID={`new-topic-primary-${project().id}`}
                            onPress={() => {
                              const activeEnv = envId();
                              selectedProjects.set(
                                selectedProjects().map((e) => ({
                                  ...e,
                                  isPrimary:
                                    e.environmentId === activeEnv && e.projectId === project().id,
                                })),
                              );
                            }}
                          />
                        </If>
                      </View>
                      {/* Progressive disclosure: one-line role note appears only when >= 2 projects are bound */}
                      <If when={isMulti() && selected() !== undefined}>
                        <Input
                          class="h-7 text-xs"
                          placeholder="One-line repo role (e.g. Backend API, Web UI)…"
                          value={selected()?.note ?? ""}
                          testID={`new-topic-note-${project().id}`}
                          onChange={({ value }) => {
                            const activeEnv = envId();
                            selectedProjects.set(
                              selectedProjects().map((e) =>
                                e.environmentId === activeEnv && e.projectId === project().id
                                  ? { ...e, note: value }
                                  : e,
                              ),
                            );
                          }}
                        />
                      </If>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Field>

          <Field>
            <FieldLabel label="Lead Mode" />
            <CompactSelect
              value={leadMode()}
              onValueChange={({ value }) => {
                if (value === "read_only" || value === "full") {
                  leadMode.set(value);
                }
              }}
              items={[
                { value: "read_only", title: formatLeadModeLabel("read_only") },
                { value: "full", title: formatLeadModeLabel("full") },
              ]}
            />
          </Field>

          <Field>
            <FieldLabel label="Worker Execution Ceiling" />
            <CompactSelect
              value={effectiveWorkerCeiling()}
              onValueChange={({ value }) => {
                if (value) workerCeiling.set(value as RuntimeMode);
              }}
              items={allowedCeilings().map((mode) => ({
                value: mode,
                title: formatRuntimeCeilingLabel(mode),
              }))}
            />
          </Field>

          <View class="flex-row items-center justify-between rounded-md border border-border px-3 py-2">
            <View class="flex-1 flex-col gap-0.5 pr-3">
              <Text class="text-sm font-medium text-foreground">Strict Lead Enforcement</Text>
              <Text class="text-xs text-muted-foreground">
                {leadMode() === "full"
                  ? "Only applies to Read-only Coordinator mode."
                  : "Refuse advisory-only providers instead of running soft-gated Lead sessions."}
              </Text>
            </View>
            <Switch
              checked={strictEnforcement()}
              disabled={leadMode() === "full"}
              onCheckedChange={({ checked }) => {
                strictEnforcement.set(checked);
                const explicit = explicitLeadModel();
                if (explicit !== null) {
                  const reconciled = resolveLeadSelection(
                    envId(),
                    explicit,
                    checked,
                    leadMode(),
                  );
                  explicitLeadModel.set(
                    reconciled.ok &&
                      reconciled.modelSelection.instanceId === explicit.instanceId &&
                      reconciled.modelSelection.model === explicit.model
                      ? reconciled.modelSelection
                      : null,
                  );
                }
              }}
            />
          </View>
        </Scroll>

        <DialogFooter>
          <UiButton variant="secondary" label="Cancel" disabled={busy()} onPress={props.onClose} />
          <UiButton
            variant="primary"
            label={busy() ? "Creating..." : "Create Topic"}
            disabled={busy() || title().trim().length === 0}
            onPress={() => void handleSubmit()}
            testID="new-topic-submit"
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
