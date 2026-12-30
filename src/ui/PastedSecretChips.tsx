import { signal, Text, View } from "nsh";
import {
  Alert,
  AlertDescription,
  Badge,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldLabel,
  Input,
  Spinner,
  toast,
} from "nsh-shadcn";

import type { EnvironmentId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { describeError } from "./logic";
import {
  deriveEnvVarFromName,
  ephemeralSecretFilePlaceholder,
  filledSecretRequestPlaceholder,
  isValidEnvVarName,
  redactedPlaceholderForKind,
  savedSecretPlaceholderForName,
  type DetectedPastedSecret,
} from "./pastedSecretDetection";
import { UiButton } from "./primitives";
import type { SecretRequestItem } from "./secretRequest";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/chat/PastedSecretChips.tsx
// - apps/web/src/components/chat/AddSecretDialog.tsx

export interface PastedSecretChipsProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  secrets: readonly DetectedPastedSecret[];
  /** Optional single-field pending secret request on the current thread for one-click fill. */
  pendingSecretRequest?: SecretRequestItem | null;
  onRedact: (
    targets: readonly DetectedPastedSecret[],
    replacementFor: (secret: DetectedPastedSecret) => string,
  ) => boolean | void;
}

export function PastedSecretChips(props: PastedSecretChipsProps) {
  const activeSecret = signal<DetectedPastedSecret | null>(null);
  const nameInput = signal("");
  const envVarInput = signal("");
  const envVarEdited = signal(false);
  const saving = signal(false);
  const workingId = signal<string | null>(null);
  const saveError = signal<string | null>(null);
  const redactionWarning = signal<string | null>(null);

  const openSaveDialog = (secret: DetectedPastedSecret) => {
    activeSecret.set(secret);
    nameInput.set(secret.suggestedName);
    envVarInput.set(secret.suggestedEnvVar);
    envVarEdited.set(false);
    saveError.set(null);
  };

  const closeSaveDialog = () => {
    if (saving()) return;
    activeSecret.set(null);
    saveError.set(null);
  };

  const handleSaveToEphemeralFile = async (secret: DetectedPastedSecret) => {
    const envId = props.environmentId;
    if (envId === null || workingId() !== null) return;
    workingId.set(secret.id);
    redactionWarning.set(null);
    try {
      const stored = await props.registry.storeEphemeralSecretFile(envId, {
        value: secret.value,
      });
      const redacted =
        props.onRedact([secret], () => ephemeralSecretFilePlaceholder(stored.filePath)) !== false;
      if (redacted) {
        toast.success("Saved to expiring 0600 file and redacted draft");
      } else {
        const msg =
          "Saved to expiring 0600 file, but draft changed while saving — check your draft to ensure no secret text remains.";
        redactionWarning.set(msg);
        toast.warning(msg);
      }
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      workingId.set(null);
    }
  };

  const handleFillPendingRequest = async (secret: DetectedPastedSecret) => {
    const envId = props.environmentId;
    const pending = props.pendingSecretRequest ?? null;
    if (envId === null || pending === null || workingId() !== null) return;
    workingId.set(secret.id);
    redactionWarning.set(null);
    try {
      await props.registry.respondSecretRequest(
        envId,
        pending.threadId,
        pending.requestId,
        { action: "submit", value: secret.value },
      );
      const redacted =
        props.onRedact([secret], () => filledSecretRequestPlaceholder(pending.label)) !== false;
      if (redacted) {
        toast.success(`Submitted to "${pending.label}" and redacted draft`);
      } else {
        const msg = `Submitted to "${pending.label}", but draft changed while sending — check your draft to ensure no secret text remains.`;
        redactionWarning.set(msg);
        toast.warning(msg);
      }
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      workingId.set(null);
    }
  };

  const handleSaveAndRedact = async () => {
    const target = activeSecret();
    const envId = props.environmentId;
    if (target === null || envId === null || saving()) return;

    const name = nameInput().trim();
    const envVar = envVarInput().trim();
    if (name === "") {
      saveError.set("Secret name is required.");
      return;
    }
    if (!isValidEnvVarName(envVar)) {
      saveError.set(
        "Environment variable must start with a letter or underscore and contain only letters, digits, and underscores.",
      );
      return;
    }

    saving.set(true);
    saveError.set(null);
    redactionWarning.set(null);
    try {
      const saved = await props.registry.saveSecret(envId, {
        name,
        envVar,
        value: target.value,
      });
      const redacted =
        props.onRedact([target], () => savedSecretPlaceholderForName(saved.name)) !== false;
      activeSecret.set(null);
      if (redacted) {
        toast.success(`Saved "${saved.name}" to vault and redacted draft`);
      } else {
        const msg = `Saved "${saved.name}" to vault, but draft changed while saving — check your draft to ensure no secret text remains.`;
        redactionWarning.set(msg);
        toast.warning(msg);
      }
    } catch (err) {
      saveError.set(describeError(err));
    } finally {
      saving.set(false);
    }
  };

  return (
    <View
      testID="pasted-secret-chips"
      class="mb-2 gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-2"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <UiIcon name="keyRound" class="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <Text class="text-xs font-medium text-amber-800 dark:text-amber-300">
            {props.secrets.length === 1
              ? "Possible secret detected in draft"
              : `${props.secrets.length} possible secrets detected in draft`}
          </Text>
        </View>
        <If when={props.secrets.length > 1}>
          <UiButton
            size="xs"
            variant="secondary"
            label="Redact all"
            onPress={() =>
              props.onRedact(props.secrets, (s) => redactedPlaceholderForKind(s.kind))
            }
            testID="pasted-secret-redact-all"
          />
        </If>
      </View>

      <View class="flex-row flex-wrap items-center gap-1.5">
        <Each of={props.secrets} key={(item) => item.id}>
          {(item) => (
            <View
              testID={`pasted-secret-chip-${item().kind}`}
              class="flex-row flex-wrap items-center gap-1.5 rounded-md border border-amber-500/35 bg-background/80 px-2 py-1"
            >
              <Badge
                label={item().label}
                variant="outline"
                class="h-4 border-amber-500/40 px-1.5 text-[10px] font-medium text-amber-800 dark:text-amber-300"
              />
              <Text class="font-mono text-[11px] text-muted-foreground">
                {item().preview}
              </Text>
              <UiButton
                size="xs"
                variant="ghost"
                label="Redact"
                onPress={() =>
                  props.onRedact([item()], (s) => redactedPlaceholderForKind(s.kind))
                }
                class="h-5 px-1.5 text-[11px]"
                testID={`pasted-secret-redact-${item().kind}`}
              />
              <If when={props.environmentId !== null && (props.pendingSecretRequest ?? null) !== null}>
                <UiButton
                  size="xs"
                  variant="primary"
                  label={workingId() === item().id ? "Sending…" : `Fill ${props.pendingSecretRequest?.label ?? "request"}`}
                  disabled={workingId() !== null}
                  onPress={() => void handleFillPendingRequest(item())}
                  class="h-5 px-1.5 text-[11px]"
                  testID={`pasted-secret-fill-pending-${item().kind}`}
                />
              </If>
              <If when={props.environmentId !== null}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={workingId() === item().id ? "Saving…" : "Save to Temp File"}
                  disabled={workingId() !== null}
                  onPress={() => void handleSaveToEphemeralFile(item())}
                  class="h-5 px-1.5 text-[11px]"
                  testID={`pasted-secret-ephemeral-${item().kind}`}
                />
              </If>
              <If when={props.environmentId !== null}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Save to Secrets & Redact"
                  onPress={() => openSaveDialog(item())}
                  class="h-5 px-1.5 text-[11px]"
                  testID={`pasted-secret-save-${item().kind}`}
                />
              </If>
            </View>
          )}
        </Each>
      </View>

      <If when={redactionWarning() !== null}>
        <Alert
          variant="default"
          testID="pasted-secret-redaction-warning"
          class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5"
        >
          <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description={redactionWarning() ?? ""}
            class="text-xs text-amber-900 dark:text-amber-200"
          />
        </Alert>
      </If>

      <Dialog
        open={activeSecret() !== null}
        onOpenChange={({ open }) => {
          if (!open) closeSaveDialog();
        }}
      >
        <DialogContent class="sm:max-w-md p-6 gap-4 bg-popover">
          <DialogHeader>
            <DialogTitle text="Save to Secrets & Redact" />
            <DialogDescription text="Encrypt this value in the server vault and replace it in your draft with a safe [secret:NAME] placeholder." />
          </DialogHeader>

          <If when={activeSecret() !== null}>
            <View class="gap-3">
              <View class="flex-row items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
                <UiIcon name="lock" class="size-3.5 shrink-0 text-muted-foreground" />
                <Text class="font-mono text-xs text-muted-foreground">
                  {activeSecret()!.preview}
                </Text>
              </View>

              <View class="gap-1.5">
                <FieldLabel label="Name" />
                <Input
                  value={nameInput()}
                  disabled={saving()}
                  placeholder="OpenAI API Key"
                  onChange={({ value }) => {
                    nameInput.set(value);
                    if (!envVarEdited()) {
                      envVarInput.set(
                        value.trim() === "" ? "" : deriveEnvVarFromName(value, ""),
                      );
                    }
                    if (saveError() !== null) saveError.set(null);
                  }}
                  testID="pasted-secret-dialog-name"
                />
              </View>

              <View class="gap-1.5">
                <FieldLabel label="Environment variable" />
                <Input
                  value={envVarInput()}
                  disabled={saving()}
                  placeholder="OPENAI_API_KEY"
                  class="font-mono"
                  onChange={({ value }) => {
                    envVarEdited.set(true);
                    envVarInput.set(value);
                    if (saveError() !== null) saveError.set(null);
                  }}
                  testID="pasted-secret-dialog-env-var"
                />
              </View>

              <If when={saveError() !== null}>
                <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3">
                  <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription description={saveError() ?? ""} />
                </Alert>
              </If>
            </View>
          </If>

          <DialogFooter class="flex-row justify-end gap-2">
            <UiButton
              variant="secondary"
              label="Cancel"
              disabled={saving()}
              onPress={closeSaveDialog}
              testID="pasted-secret-dialog-cancel"
            />
            <UiButton
              variant="primary"
              label={saving() ? "Saving…" : "Save & Redact"}
              leading={saving() ? <Spinner class="size-3.5" /> : undefined}
              disabled={saving()}
              busy={saving()}
              onPress={() => void handleSaveAndRedact()}
              testID="pasted-secret-dialog-confirm"
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
