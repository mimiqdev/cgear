import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import {
  Button,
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
  ProjectId,
  RuntimeMode,
  TopicLeadMode,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  describeError,
  dispatchChecked,
  environmentById,
} from "./logic";
import { CompactSelect, UiErrorBanner } from "./primitives";
import {
  allowedWorkerCeilingModes,
  formatLeadModeLabel,
  formatRuntimeCeilingLabel,
  narrowRuntimeModeToCeiling,
  selectLeadProviderAndModel,
  slugifyTopicInput,
  visibleUserProjects,
} from "./topicUiLogic";

export interface NewTopicDialogProps {
  registry: ClientRegistry;
  open: boolean;
  environmentId: EnvironmentId | null;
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
  const selectedProjects = signal<Array<{ projectId: ProjectId; isPrimary: boolean; note: string }>>(
    [],
  );
  const leadMode = signal<TopicLeadMode>("read_only");
  const strictEnforcement = signal(false);
  const workerCeiling = signal<RuntimeMode>("full-access");
  const busy = signal(false);
  const error = signal<string | null>(null);

  const envId = computed<EnvironmentId | null>(
    () => props.environmentId ?? props.registry.activeEnvironmentId(),
  );

  const store = computed(() => {
    const id = envId();
    return id ? props.registry.getStore(id) : null;
  });

  const sessionCeiling = computed<RuntimeMode>(
    () => environmentById(props.registry.environments(), envId())?.maxRuntimeMode ?? "full-access",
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

  let wasOpen = false;
  effect(() => {
    const isOpen = props.open;
    if (isOpen && !wasOpen) {
      title.set("");
      briefMd.set("");
      const firstProject = untracked(userProjects)[0]?.id ?? "";
      selectedProjects.set(
        firstProject ? [{ projectId: firstProject as ProjectId, isPrimary: true, note: "" }] : [],
      );
      leadMode.set("read_only");
      strictEnforcement.set(false);
      workerCeiling.set(narrowRuntimeModeToCeiling("full-access", untracked(sessionCeiling)));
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

    const selection = selectLeadProviderAndModel(
      targetStore.providers(),
      targetStore.modelsByProvider(),
      strictEnforcement(),
      leadMode(),
    );
    if (!selection.ok) {
      error.set(selection.error);
      return;
    }

    busy.set(true);
    error.set(null);
    try {
      const topicId = generateClientId("topic");
      const leadThreadId = generateClientId("thread");
      const scratchProjectId = generateClientId("proj");
      const projectsPayload = selectedProjects().map((p) => ({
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
        scratchProjectId,
        providerInstanceId: selection.providerInstanceId,
        modelSelection: selection.modelSelection,
        leadMode: leadMode(),
        strictEnforcement: strictEnforcement(),
        workerRuntimeCeiling: effectiveWorkerCeiling(),
        maxAutoTurnsPerHumanTurn: 15,
        projects: projectsPayload,
      });
      props.registry.selectEnvironmentProjectThread(
        targetEnvId,
        scratchProjectId,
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

        <Scroll style={{ maxHeight: 280 }} contentClass="flex flex-col gap-4 pr-1">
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
                  const selected = computed(() =>
                    selectedProjects().find((entry) => entry.projectId === project().id),
                  );
                  const isMulti = computed(() => selectedProjects().length >= 2);
                  return (
                    <View class="flex flex-col gap-1.5 rounded-md px-2 py-1.5 hover:bg-accent/40">
                      <View class="flex-row items-center justify-between gap-2">
                        <View
                          role="button"
                          focusable
                          testID={`new-topic-project-${project().id}`}
                          onPress={() => {
                            const cur = selectedProjects();
                            const exists = cur.some((e) => e.projectId === project().id);
                            if (exists) {
                              const next = cur.filter((e) => e.projectId !== project().id);
                              if (next.length === 1) {
                                next[0] = { ...next[0]!, isPrimary: true };
                              }
                              selectedProjects.set(next);
                            } else {
                              selectedProjects.set([
                                ...cur,
                                {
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
                          <Button
                            variant={selected()?.isPrimary ? "default" : "outline"}
                            size="xs"
                            label={selected()?.isPrimary ? "Primary" : "Set Primary"}
                            testID={`new-topic-primary-${project().id}`}
                            class="h-6 px-2 text-[11px]"
                            onPress={() => {
                              selectedProjects.set(
                                selectedProjects().map((e) => ({
                                  ...e,
                                  isPrimary: e.projectId === project().id,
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
                            selectedProjects.set(
                              selectedProjects().map((e) =>
                                e.projectId === project().id ? { ...e, note: value } : e,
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
              onCheckedChange={({ checked }) => strictEnforcement.set(checked)}
            />
          </View>
        </Scroll>

        <DialogFooter>
          <Button variant="outline" label="Cancel" disabled={busy()} onPress={props.onClose} />
          <Button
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
