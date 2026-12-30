import type { Accessor } from "nsh";
import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardContent,
  Spinner,
} from "nsh-shadcn";

import type {
  EnvironmentId,
  SavedSecretSummary,
  SecretRequestRespondResponse,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { cgearChamferFrameStyles } from "./cgearTheme";
import { UiIcon, UiIconButton } from "./icons";
import { UiButton, UiSelect } from "./primitives";
import {
  buildMultiFieldSubmission,
  extractUrlHost,
  formatSecretTtl,
  sanitizeSecretRequestUrl,
  secretRequestFailureMessage,
  secretRequestKindLabel,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestStatusMeta,
  type SecretRequestItem,
} from "./secretRequest";

export interface SecretRequestCardProps {
  registry: ClientRegistry;
  environmentId: Accessor<EnvironmentId | null>;
  item: Accessor<SecretRequestItem>;
  /** Optional custom link handler; falls back to `globalThis.open` for safe http(s) URLs. */
  onLinkPress?: (url: string) => void;
  /** Optional suffix for testIDs when rendered in a secondary surface (e.g. ApprovalBar). */
  testIDSuffix?: string;
}

function openSafeExternalUrl(url: string, onLinkPress?: (url: string) => void): void {
  const safe = sanitizeSecretRequestUrl(url);
  if (safe === null) return;
  if (onLinkPress !== undefined) {
    onLinkPress(safe);
    return;
  }
  const win = (
    globalThis as { open?: (u: string, target?: string, features?: string) => unknown }
  ).open;
  if (typeof win === "function") {
    win(safe, "_blank", "noopener,noreferrer");
  }
}

export function SecretRequestCard(props: SecretRequestCardProps) {
  const statusMeta = computed(() => secretRequestStatusMeta(props.item().status));

  return (
    <If
      when={props.item().status === "pending"}
      else={
        <ResolvedSecretRequestRow
          item={props.item}
          statusLabel={() => statusMeta().label}
          testIDSuffix={props.testIDSuffix}
        />
      }
    >
      <PendingSecretRequestCard
        registry={props.registry}
        environmentId={props.environmentId}
        item={props.item}
        onLinkPress={props.onLinkPress}
        testIDSuffix={props.testIDSuffix}
      />
    </If>
  );
}

function ResolvedSecretRequestRow(props: {
  item: Accessor<SecretRequestItem>;
  statusLabel: Accessor<string>;
  testIDSuffix?: string;
}) {
  const saved = computed(() => props.item().status === "saved");
  const testID = computed(() =>
    `secret-request-resolved-${props.item().requestId}${props.testIDSuffix ?? ""}`,
  );

  return (
    <View
      testID={testID()}
      class="flex-row items-center gap-2 rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5"
    >
      <UiIcon
        name={saved() ? "check" : "minus"}
        class={saved() ? "size-3.5 text-emerald-500 shrink-0" : "size-3.5 text-muted-foreground shrink-0"}
      />
      <Text class="text-xs text-muted-foreground truncate flex-1">
        {props.item().label} · {props.statusLabel()}
      </Text>
    </View>
  );
}

function PendingSecretRequestCard(props: SecretRequestCardProps) {
  const value = signal("");
  const fieldValues = signal<Record<string, string>>({});
  const fieldRevealed = signal<Record<string, boolean>>({});
  const revealed = signal(false);
  const submitting = signal(false);
  const error = signal<string | null>(null);
  const savedSecrets = signal<SavedSecretSummary[]>([]);
  const selectedSecretId = signal("");
  let inFlight = false;

  const fields = computed(() => props.item().fields ?? []);
  const isMultiField = computed(() => fields().length > 0);

  cleanup(() => {
    value.set("");
    fieldValues.set({});
    fieldRevealed.set({});
    revealed.set(false);
  });

  effect(() => {
    const envId = props.environmentId();
    if (envId === null || isMultiField()) {
      return;
    }
    let cancelled = false;
    void props.registry
      .listSavedSecrets(envId)
      .then((res) => {
        if (cancelled) return;
        savedSecrets.set(res.secrets);
      })
      .catch(() => {
        if (!cancelled) savedSecrets.set([]);
      });
    return () => {
      cancelled = true;
    };
  });

  const savedSecretItems = computed(() =>
    savedSecrets().map((s) => ({
      value: s.id,
      title: `${s.name} (${s.envVar} · ${s.preview})`,
    })),
  );

  const requestId = computed(() => props.item().requestId);
  const kindLabel = computed(() => secretRequestKindLabel(props.item().kind));
  const privacyLabel = computed(() => secretRequestPrivacyLabel(props.item().delivery));
  const privacyNote = computed(() =>
    secretRequestPrivacyNote(props.item().delivery, props.item().ttlSeconds),
  );
  const ttlLabel = computed(() => formatSecretTtl(props.item().ttlSeconds));
  const safeUrl = computed(() => sanitizeSecretRequestUrl(props.item().url));
  const canSubmitManual = computed(() => {
    if (submitting()) return false;
    if (!isMultiField()) return value().trim() !== "";
    return fields().every((f) => f.optional === true || (fieldValues()[f.name] ?? "").trim() !== "");
  });
  const canSubmitSaved = computed(() => !submitting() && selectedSecretId() !== "");

  const updateFieldValue = (name: string, next: string) => {
    fieldValues.set({ ...fieldValues(), [name]: next });
    if (error() !== null) error.set(null);
  };

  const toggleFieldReveal = (name: string) => {
    const current = fieldRevealed();
    fieldRevealed.set({ ...current, [name]: !current[name] });
  };

  const sendResponse = async (
    action: "submit" | "cancel" | "saved",
  ): Promise<SecretRequestRespondResponse | null> => {
    const envId = props.environmentId();
    if (envId === null) {
      error.set("No active server connection.");
      return null;
    }
    if (inFlight) return null;

    const currentItem = props.item();
    const typed = value();
    const multiSnapshot = { ...fieldValues() };
    const chosenId = selectedSecretId();
    let multiPayload: Record<string, string> | null = null;

    if (action === "submit") {
      if (isMultiField()) {
        const validated = buildMultiFieldSubmission(fields(), multiSnapshot);
        if (!validated.ok) {
          error.set(validated.error);
          return null;
        }
        multiPayload = validated.values;
      } else if (typed.trim() === "") {
        error.set("Secret value must not be empty.");
        return null;
      }
    }
    if (action === "saved" && chosenId === "") {
      error.set("Select a saved secret first.");
      return null;
    }

    inFlight = true;
    submitting.set(true);
    error.set(null);
    // Clear input state immediately on submit so plaintext does not linger in memory/DOM.
    if (action === "submit") {
      value.set("");
      fieldValues.set({});
      fieldRevealed.set({});
      revealed.set(false);
    }

    try {
      const payload =
        action === "saved"
          ? { action: "submit" as const, savedSecretId: chosenId }
          : action === "submit"
            ? multiPayload !== null
              ? { action: "submit" as const, values: multiPayload }
              : { action: "submit" as const, value: typed }
            : { action: "cancel" as const };
      return await props.registry.respondSecretRequest(
        envId,
        currentItem.threadId,
        currentItem.requestId,
        payload,
      );
    } catch (err) {
      error.set(secretRequestFailureMessage(err));
      return null;
    } finally {
      inFlight = false;
      submitting.set(false);
    }
  };

  const suffix = props.testIDSuffix ?? "";
  const themeStyle = () => props.registry.themeStyle();
  const isCGear = () => themeStyle() === "cgear";

  return (
    <Card
      testID={`secret-request-card-${requestId()}${suffix}`}
      style={cgearChamferFrameStyles(themeStyle(), 8).outer}
      class={
        isCGear()
          ? "gap-0 overflow-hidden rounded-none border border-amber-500/35 bg-card p-1 shadow-none"
          : "gap-0 overflow-hidden rounded-xl border border-amber-500/35 bg-card p-1 shadow-none"
      }
    >
      <View class="flex-row min-h-9 min-w-0 flex-wrap items-center gap-2 px-2.5 py-1.5">
        <UiIcon name="keyRound" class="size-4 shrink-0 text-amber-500" />
        <Text class="flex-1 min-w-0 truncate text-sm font-medium text-foreground">
          {props.item().label}
        </Text>
        <If when={kindLabel() !== null}>
          <Badge
            label={kindLabel() ?? ""}
            variant="secondary"
            style={cgearChamferFrameStyles(themeStyle(), 4).outer}
            class={
              isCGear()
                ? "h-5 rounded-none border border-border/60 px-1.5 text-xs font-medium"
                : "h-5 rounded-full border border-border/60 px-1.5 text-xs font-medium"
            }
          />
        </If>
        <View
          style={cgearChamferFrameStyles(themeStyle(), 4).outer}
          class={
            isCGear()
              ? "flex-row items-center gap-1 rounded-none border border-border/60 bg-muted/50 px-2 py-0.5"
              : "flex-row items-center gap-1 rounded-full border border-border/60 bg-muted/50 px-2 py-0.5"
          }
        >
          <UiIcon name="shieldCheck" class="size-3 shrink-0 text-muted-foreground" />
          <Text class="text-xs text-muted-foreground">
            {privacyLabel()}
          </Text>
        </View>
      </View>

      <CardContent
        style={cgearChamferFrameStyles(themeStyle(), 6).outer}
        class={
          isCGear()
            ? "gap-2.5 rounded-none border border-border bg-background px-2.5 py-2.5"
            : "gap-2.5 rounded-lg border border-border bg-background px-2.5 py-2.5"
        }
      >
        <View class="gap-1">
          <Text class="text-sm text-muted-foreground select-text">
            {props.item().reason}
          </Text>
          <If when={safeUrl() !== null}>
            {() => {
              const href = safeUrl()!;
              return (
                <View
                  role="link"
                  focusable
                  accessibilityLabel={`Open ${href}`}
                  onPress={() => openSafeExternalUrl(href, props.onLinkPress)}
                  class="self-start flex-row items-center gap-1"
                >
                  <Text class="text-xs font-medium text-foreground underline">
                    {extractUrlHost(href)}
                  </Text>
                  <UiIcon name="externalLink" class="size-3 text-muted-foreground" />
                </View>
              );
            }}
          </If>
          <Text class="text-xs text-muted-foreground/80">
            {privacyNote()} Expires in {ttlLabel()}.
          </Text>
        </View>

        <If when={!isMultiField() && savedSecrets().length > 0}>
          <View class="flex-row min-w-0 flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2 py-1.5">
            <UiIcon name="lock" class="size-3.5 shrink-0 text-muted-foreground" />
            <View class="flex-1 min-w-40">
              <UiSelect
                items={savedSecretItems()}
                value={selectedSecretId()}
                disabled={submitting()}
                themeStyle={themeStyle()}
                placeholder="Use a saved secret…"
                accessibilityLabel="Select a saved secret from vault"
                onValueChange={({ value: next }) => {
                  selectedSecretId.set(next ?? "");
                  if (error() !== null) error.set(null);
                }}
                testID={`secret-request-vault-select-${requestId()}${suffix}`}
              />
            </View>
            <UiButton
              variant="secondary"
              size="sm"
              label={submitting() ? "Sending…" : "Use saved"}
              disabled={!canSubmitSaved()}
              testID={`secret-request-use-saved-${requestId()}${suffix}`}
              onPress={() => void sendResponse("saved")}
            />
          </View>
        </If>

        <If
          when={isMultiField()}
          else={
            <View
              class="flex-row min-w-0 flex-wrap items-center gap-1.5"
              onKeyDown={(event) => {
                if (event.key === "Escape" && !submitting()) {
                  void sendResponse("cancel");
                }
              }}
            >
              <View class="flex-1 min-w-44 flex-row items-center gap-1">
                <BaseInput
                  testID={`secret-request-input-${requestId()}${suffix}`}
                  masked={!revealed()}
                  value={value()}
                  disabled={submitting()}
                  placeholder={props.item().placeholder ?? "Enter secret value…"}
                  accessibilityLabel={props.item().label}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  submitBehavior="submit"
                  onChange={({ value: next }) => {
                    value.set(next);
                    if (error() !== null) error.set(null);
                  }}
                  onSubmit={() => {
                    if (canSubmitManual()) void sendResponse("submit");
                  }}
                  class="shrink h-8 flex-1 min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/40 disabled:opacity-50 dark:bg-input/30"
                />
                <UiIconButton
                  icon={revealed() ? "eyeOff" : "eye"}
                  size="xs"
                  disabled={submitting()}
                  testID={`secret-request-toggle-${requestId()}${suffix}`}
                  accessibilityLabel={revealed() ? "Hide secret value" : "Show secret value"}
                  onPress={() => revealed.set(!revealed())}
                />
              </View>

              <View class="flex-row items-center gap-1.5">
                <UiButton
                  variant="primary"
                  size="sm"
                  label={submitting() ? "Saving…" : "Save securely"}
                  leading={submitting() ? <Spinner class="size-3.5" /> : undefined}
                  disabled={!canSubmitManual()}
                  testID={`secret-request-submit-${requestId()}${suffix}`}
                  onPress={() => void sendResponse("submit")}
                />
                <UiButton
                  variant="ghost"
                  size="sm"
                  label="Cancel"
                  disabled={submitting()}
                  testID={`secret-request-cancel-${requestId()}${suffix}`}
                  onPress={() => void sendResponse("cancel")}
                />
              </View>
            </View>
          }
        >
          <View
            class="gap-2"
            onKeyDown={(event) => {
              if (event.key === "Escape" && !submitting()) {
                void sendResponse("cancel");
              }
            }}
          >
            <Each of={fields()} key={(f) => f.name}>
              {(field) => {
                const isSecretField = computed(() => field().secret !== false);
                const isRevealed = computed(() => fieldRevealed()[field().name] === true);
                const displayLabel = computed(
                  () => (field().label ?? field().name).trim() || field().name,
                );
                return (
                  <View class="gap-1">
                    <Text class="text-xs font-medium text-foreground">
                      {displayLabel()}
                      {field().optional === true ? " (optional)" : ""}
                    </Text>
                    <View class="flex-row items-center gap-1">
                      <BaseInput
                        testID={`secret-request-field-${requestId()}-${field().name}${suffix}`}
                        masked={isSecretField() && !isRevealed()}
                        value={fieldValues()[field().name] ?? ""}
                        disabled={submitting()}
                        placeholder={field().placeholder ?? `Enter ${displayLabel()}…`}
                        accessibilityLabel={displayLabel()}
                        autoCapitalize="none"
                        autoCorrect={false}
                        autoComplete="off"
                        onChange={({ value: next }) => updateFieldValue(field().name, next)}
                        onSubmit={() => {
                          if (canSubmitManual()) void sendResponse("submit");
                        }}
                        class="shrink h-8 flex-1 min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[2px] focus-visible:ring-ring/40 disabled:opacity-50 dark:bg-input/30"
                      />
                      <If when={isSecretField()}>
                        <UiIconButton
                          icon={isRevealed() ? "eyeOff" : "eye"}
                          size="xs"
                          disabled={submitting()}
                          testID={`secret-request-field-toggle-${requestId()}-${field().name}${suffix}`}
                          accessibilityLabel={
                            isRevealed() ? `Hide ${displayLabel()}` : `Show ${displayLabel()}`
                          }
                          onPress={() => toggleFieldReveal(field().name)}
                        />
                      </If>
                    </View>
                  </View>
                );
              }}
            </Each>
            <View class="flex-row items-center justify-end gap-1.5">
              <UiButton
                variant="primary"
                size="sm"
                label={submitting() ? "Saving…" : "Save securely"}
                leading={submitting() ? <Spinner class="size-3.5" /> : undefined}
                disabled={!canSubmitManual()}
                testID={`secret-request-submit-${requestId()}${suffix}`}
                onPress={() => void sendResponse("submit")}
              />
              <UiButton
                variant="ghost"
                size="sm"
                label="Cancel"
                disabled={submitting()}
                testID={`secret-request-cancel-${requestId()}${suffix}`}
                onPress={() => void sendResponse("cancel")}
              />
            </View>
          </View>
        </If>

        <If when={error() !== null}>
          <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 rounded-lg px-2.5 py-2">
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={error() ?? ""} class="text-xs" />
          </Alert>
        </If>
      </CardContent>
    </Card>
  );
}
