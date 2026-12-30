import { computed, effect, signal, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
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
  Textarea,
  toast,
} from "nsh-shadcn";

import type { EnvironmentId, SavedSecretSummary } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import { UiButton } from "./primitives";
import { describeError } from "./logic";
import { deriveEnvVarFromName, isValidEnvVarName } from "./pastedSecretDetection";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/routes/_chat.settings.secrets.tsx
// - apps/web/src/components/settings/SecretsSettings.tsx

export interface SecretsSettingsPanelProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  open: boolean;
}

const SHADCN_MASKED_INPUT_CLASS =
  "shrink h-9 flex-1 min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

function formatUpdatedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function SecretsSettingsPanel(props: SecretsSettingsPanelProps) {
  const secrets = signal<SavedSecretSummary[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const deletingId = signal<string | null>(null);

  const dialogOpen = signal(false);
  const editingSecret = signal<SavedSecretSummary | null>(null);
  const formName = signal("");
  const formEnvVar = signal("");
  const formEnvVarEdited = signal(false);
  const formValue = signal("");
  const formDescription = signal("");
  const formRevealed = signal(false);
  const formSaving = signal(false);
  const formError = signal<string | null>(null);

  let loadToken = 0;

  const canOperate = computed(() =>
    props.environmentId !== null
      ? props.registry.hasSessionScope(props.environmentId, "orchestration:operate")
      : false,
  );

  const loadSecrets = async (envId: EnvironmentId) => {
    const token = ++loadToken;
    loading.set(true);
    loadError.set(null);
    try {
      const response = await props.registry.listSavedSecrets(envId);
      if (token !== loadToken) return;
      secrets.set(response.secrets);
    } catch (err) {
      if (token !== loadToken) return;
      loadError.set(describeError(err));
    } finally {
      if (token === loadToken) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const envId = props.environmentId;
    const isOpen = props.open;
    if (!isOpen) return;
    if (envId === null) {
      secrets.set([]);
      loadError.set(null);
      return;
    }
    void loadSecrets(envId);
  });

  const resetForm = (existing: SavedSecretSummary | null = null) => {
    editingSecret.set(existing);
    formName.set(existing?.name ?? "");
    formEnvVar.set(existing?.envVar ?? "");
    formEnvVarEdited.set(existing !== null);
    formValue.set("");
    formDescription.set(existing?.description ?? "");
    formRevealed.set(false);
    formError.set(null);
  };

  const openAddDialog = () => {
    resetForm(null);
    dialogOpen.set(true);
  };

  const openEditDialog = (item: SavedSecretSummary) => {
    resetForm(item);
    dialogOpen.set(true);
  };

  const closeDialog = () => {
    if (formSaving()) return;
    formValue.set("");
    formRevealed.set(false);
    dialogOpen.set(false);
  };

  const handleSave = async () => {
    const envId = props.environmentId;
    if (envId === null || formSaving()) return;

    const existing = editingSecret();
    const name = formName().trim();
    const envVar = formEnvVar().trim();
    const description = formDescription().trim();
    const rawValue = formValue();

    if (name === "") {
      formError.set("Secret name is required.");
      return;
    }
    if (envVar === "" || !isValidEnvVarName(envVar)) {
      formError.set(
        "Environment variable must start with a letter or underscore and contain only letters, digits, and underscores.",
      );
      return;
    }
    if (existing === null && rawValue.trim() === "") {
      formError.set("Secret value is required.");
      return;
    }

    formSaving.set(true);
    formError.set(null);
    try {
      const saved = await props.registry.saveSecret(envId, {
        ...(existing ? { id: existing.id } : {}),
        name,
        envVar,
        ...(description !== "" ? { description } : {}),
        ...(rawValue !== "" ? { value: rawValue } : {}),
      });
      // Wipe plaintext from UI state immediately after saving.
      formValue.set("");
      formRevealed.set(false);
      secrets.update((current) => {
        const idx = current.findIndex((entry) => entry.id === saved.id);
        if (idx === -1) {
          return [...current, saved].sort((a, b) => a.name.localeCompare(b.name));
        }
        const next = [...current];
        next[idx] = saved;
        return next.sort((a, b) => a.name.localeCompare(b.name));
      });
      dialogOpen.set(false);
      toast.success(existing ? `Updated secret "${saved.name}"` : `Saved secret "${saved.name}"`);
    } catch (err) {
      formError.set(describeError(err));
    } finally {
      formSaving.set(false);
    }
  };

  const handleDelete = async (item: SavedSecretSummary) => {
    const envId = props.environmentId;
    if (envId === null || deletingId() !== null) return;
    deletingId.set(item.id);
    loadError.set(null);
    try {
      await props.registry.deleteSavedSecret(envId, item.id);
      secrets.update((current) => current.filter((entry) => entry.id !== item.id));
      toast.success(`Deleted secret "${item.name}"`);
    } catch (err) {
      loadError.set(describeError(err));
    } finally {
      deletingId.set(null);
    }
  };

  return (
    <View testID="settings-secrets-panel" class="gap-4">
      <Card class="gap-0 overflow-hidden border border-border/50 bg-card/50 pb-0 shadow-none">
        <CardHeader class="pb-4">
          <CardTitle title={`Saved Secrets (${secrets().length})`} />
          <CardDescription description="Encrypted at rest with AES-256-GCM using a server-local key (0600). Plaintext values are never returned to clients." />
          <CardAction>
            <UiButton
              variant="primary"
              size="sm"
              label="Add secret"
              leading={<UiIcon name="plus" class="size-3.5" />}
              disabled={props.environmentId === null || !canOperate()}
              onPress={openAddDialog}
              testID="secrets-add-button"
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
                  <UiIcon name="lock" class="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle title="No environment connected" />
                <EmptyDescription description="Connect to an environment to manage its encrypted secrets vault." />
              </EmptyHeader>
            </Empty>
          </CardContent>
        </If>

        <If when={props.environmentId !== null && loading() && secrets().length === 0}>
          <View class="flex-row items-center justify-center gap-2 py-8">
            <Spinner class="size-4" />
            <Text class="text-xs text-muted-foreground">Loading saved secrets…</Text>
          </View>
        </If>

        <If when={props.environmentId !== null && !loading() && secrets().length === 0 && loadError() === null}>
          <CardContent class="py-8">
            <Empty class="border border-dashed border-border/50 py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <UiIcon name="keyRound" class="size-5 text-muted-foreground" />
                </EmptyMedia>
                <EmptyTitle title="No saved secrets yet" />
                <EmptyDescription description="Save API keys and tokens here to reuse them in secret requests and redact them from chat drafts." />
              </EmptyHeader>
              <If when={canOperate()}>
                <EmptyContent>
                  <UiButton
                    size="sm"
                    variant="secondary"
                    label="Add your first secret"
                    onPress={openAddDialog}
                    testID="secrets-empty-add-button"
                  />
                </EmptyContent>
              </If>
            </Empty>
          </CardContent>
        </If>

        <If when={secrets().length > 0}>
          <View>
            <Each of={secrets()} key={(item) => item.id}>
              {(item) => (
                <View
                  testID={`saved-secret-row-${item().id}`}
                  class="flex-row flex-wrap items-center justify-between gap-3 border-b border-border/50 px-6 py-3.5 last:border-b-0"
                >
                    <View class="min-w-0 flex-1 gap-1">
                      <View class="flex-row flex-wrap items-center gap-2">
                        <UiIcon name="keyRound" class="size-3.5 shrink-0 text-muted-foreground" />
                        <Text class="text-sm font-medium text-foreground truncate">
                          {item().name}
                        </Text>
                        <Badge
                          label={item().envVar}
                          variant="secondary"
                          class="font-mono text-[11px]"
                        />
                        <Badge
                          label={item().preview}
                          variant="outline"
                          class="font-mono text-[11px] text-muted-foreground"
                        />
                      </View>
                      <If when={Boolean(item().description)}>
                        <Text class="text-xs text-muted-foreground truncate">
                          {item().description}
                        </Text>
                      </If>
                      <Text class="text-[11px] text-muted-foreground/80">
                        Updated {formatUpdatedAt(item().updatedAt)}
                      </Text>
                    </View>

                    <If when={canOperate()}>
                      <View class="flex-row items-center gap-1.5 shrink-0">
                        <UiButton
                          size="xs"
                          variant="ghost"
                          label="Edit"
                          disabled={deletingId() !== null}
                          onPress={() => openEditDialog(item())}
                          testID={`saved-secret-edit-${item().id}`}
                        />
                        <UiButton
                          size="xs"
                          variant="danger"
                          label={deletingId() === item().id ? "Deleting…" : "Delete"}
                          leading={
                            deletingId() === item().id ? (
                              <Spinner class="size-3" />
                            ) : (
                              <UiIcon name="trash" class="size-3 text-current" />
                            )
                          }
                          disabled={deletingId() !== null}
                          onPress={() => void handleDelete(item())}
                          testID={`saved-secret-delete-${item().id}`}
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
          if (!open) closeDialog();
        }}
      >
        <DialogContent class="sm:max-w-md p-6 gap-4 bg-popover">
          <DialogHeader>
            <DialogTitle text={editingSecret() ? "Update secret" : "Add secret"} />
            <DialogDescription text="Values are encrypted at rest on the active server. Only metadata and a masked preview are returned after saving." />
          </DialogHeader>

          <View class="gap-3">
            <View class="gap-1.5">
              <FieldLabel label="Name" />
              <Input
                value={formName()}
                disabled={formSaving()}
                placeholder="OpenAI API Key"
                onChange={({ value }) => {
                  formName.set(value);
                  if (!formEnvVarEdited()) {
                    formEnvVar.set(value.trim() === "" ? "" : deriveEnvVarFromName(value, ""));
                  }
                  if (formError() !== null) formError.set(null);
                }}
                testID="secret-dialog-name"
              />
            </View>

            <View class="gap-1.5">
              <FieldLabel label="Environment variable" />
              <Input
                value={formEnvVar()}
                disabled={formSaving()}
                placeholder="OPENAI_API_KEY"
                class="font-mono"
                onChange={({ value }) => {
                  formEnvVarEdited.set(true);
                  formEnvVar.set(value);
                  if (formError() !== null) formError.set(null);
                }}
                testID="secret-dialog-env-var"
              />
            </View>

            <View class="gap-1.5">
              <FieldLabel
                label={editingSecret() ? "New value (leave blank to keep current)" : "Value"}
              />
              <View class="flex-row items-center gap-1.5">
                <BaseInput
                  masked={!formRevealed()}
                  value={formValue()}
                  disabled={formSaving()}
                  placeholder={editingSecret() ? editingSecret()!.preview : "sk-…"}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  onChange={({ value }) => {
                    formValue.set(value);
                    if (formError() !== null) formError.set(null);
                  }}
                  class={SHADCN_MASKED_INPUT_CLASS}
                  testID="secret-dialog-value"
                />
                <UiIconButton
                  icon={formRevealed() ? "eyeOff" : "eye"}
                  size="sm"
                  disabled={formSaving()}
                  accessibilityLabel={formRevealed() ? "Hide secret value" : "Show secret value"}
                  onPress={() => formRevealed.update((v) => !v)}
                  testID="secret-dialog-toggle-value"
                />
              </View>
            </View>

            <View class="gap-1.5">
              <FieldLabel label="Description (optional)" />
              <Textarea
                value={formDescription()}
                disabled={formSaving()}
                placeholder="Where this credential is used…"
                class="min-h-16"
                onChange={({ value }) => formDescription.set(value)}
                testID="secret-dialog-description"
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
              onPress={closeDialog}
              testID="secret-dialog-cancel"
            />
            <UiButton
              variant="primary"
              label={formSaving() ? "Saving…" : editingSecret() ? "Update secret" : "Save secret"}
              leading={formSaving() ? <Spinner class="size-3.5" /> : undefined}
              disabled={formSaving()}
              onPress={() => void handleSave()}
              testID="secret-dialog-save"
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
