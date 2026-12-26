import { computed, effect, signal, Text, View } from "nsh";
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
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  describeError,
  dispatchChecked,
  resolvePiModelSelection,
} from "./logic";
import { CompactSelect, UiErrorBanner } from "./primitives";
import {
  formatRuntimeCeilingLabel,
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

const CEILING_OPTIONS: readonly RuntimeMode[] = [
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
];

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
  const selectedProjectId = signal<string>("");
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

  const userProjects = computed(() =>
    visibleUserProjects(store()?.projects() ?? []),
  );

  effect(() => {
    if (props.open) {
      title.set("");
      briefMd.set("");
      const firstProject = userProjects()[0]?.id ?? "";
      selectedProjectId.set(firstProject);
      strictEnforcement.set(false);
      workerCeiling.set("full-access");
      error.set(null);
      busy.set(false);
    }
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

    const providers = targetStore.providers();
    const preferredProvider =
      providers.find(
        (p) =>
          p.enabled &&
          (strictEnforcement()
            ? p.capabilities.leadEnforcement === "enforced"
            : p.capabilities.leadEnforcement !== "unsupported"),
      ) ?? providers.find((p) => p.enabled);

    if (!preferredProvider) {
      error.set("No enabled provider is available for this Topic Lead.");
      return;
    }

    const defaultModel =
      resolvePiModelSelection(targetStore) ?? {
        instanceId: preferredProvider.instanceId,
        model:
          preferredProvider.models.find((m) => m.isDefault)?.id ??
          preferredProvider.models[0]?.id ??
          "default",
        options: [],
      };

    busy.set(true);
    error.set(null);
    try {
      const topicId = generateClientId("topic");
      const leadThreadId = generateClientId("thread");
      const scratchProjectId = generateClientId("proj");
      const boundProjectId = selectedProjectId().trim();
      await dispatchChecked(props.registry, targetEnvId, {
        type: "topicCreate",
        topicId,
        slug: slugifyTopicInput(cleanTitle),
        title: cleanTitle,
        briefMd: briefMd().trim(),
        leadThreadId,
        scratchProjectId,
        providerInstanceId: preferredProvider.instanceId,
        modelSelection: defaultModel,
        strictEnforcement: strictEnforcement(),
        workerRuntimeCeiling: workerCeiling(),
        maxAutoTurnsPerHumanTurn: 15,
        projects: boundProjectId
          ? [{ projectId: boundProjectId as ProjectId, isPrimary: true, note: "" }]
          : [],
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
          <DialogDescription text="Create a persistent Topic with a read-only Lead Coordinator, shared Brief, and versioned Memory." />
        </DialogHeader>

        <View class="flex flex-col gap-4">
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
            />
          </Field>

          <Field>
            <FieldLabel label="Brief (Markdown)" />
            <Textarea
              class="min-h-24 text-sm"
              placeholder="Goals, constraints, and scope for the Lead Coordinator..."
              value={briefMd()}
              onChange={({ value }) => briefMd.set(value)}
            />
          </Field>

          <Field>
            <FieldLabel label="Primary Project (optional)" />
            <CompactSelect
              value={selectedProjectId()}
              onValueChange={({ value }) => selectedProjectId.set(value ?? "")}
              items={[
                { value: "", title: "No bound project yet" },
                ...userProjects().map((project) => ({
                  value: project.id,
                  title: project.title,
                })),
              ]}
            />
          </Field>

          <Field>
            <FieldLabel label="Worker Execution Ceiling" />
            <CompactSelect
              value={workerCeiling()}
              onValueChange={({ value }) => {
                if (value) workerCeiling.set(value as RuntimeMode);
              }}
              items={CEILING_OPTIONS.map((mode) => ({
                value: mode,
                title: formatRuntimeCeilingLabel(mode),
              }))}
            />
          </Field>

          <View class="flex-row items-center justify-between rounded-md border border-border px-3 py-2">
            <View class="flex-1 flex-col gap-0.5 pr-3">
              <Text class="text-sm font-medium text-foreground">Strict Lead Enforcement</Text>
              <Text class="text-xs text-muted-foreground">
                Refuse advisory-only providers instead of running soft-gated Lead sessions.
              </Text>
            </View>
            <Switch
              checked={strictEnforcement()}
              onCheckedChange={({ checked }) => strictEnforcement.set(checked)}
            />
          </View>
        </View>

        <DialogFooter>
          <Button variant="outline" label="Cancel" disabled={busy()} onPress={props.onClose} />
          <Button
            label={busy() ? "Creating..." : "Create Topic"}
            disabled={busy() || title().trim().length === 0}
            onPress={() => void handleSubmit()}
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
