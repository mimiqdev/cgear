import { cleanup, computed, effect, Image, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton } from "nsh/base";

import type { EnvironmentId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  buildConnectionDiagnostics,
  copyDiagnosticsText,
  formatDiagnosticsReport,
  isDiagnosticScopeCurrent,
  redactDiagnosticText,
  summarizeAuthorizedSession,
  type DiagnosticHopResult,
  type DiagnosticSessionSummary,
} from "./connectionDiagnosticsLogic";
import { ICONS } from "./icons";
import { describeError } from "./logic";
import { UiBadge, UiButton, UiErrorBanner, UiStat } from "./primitives";

export interface ConnectionDiagnosticsProps {
  registry: ClientRegistry;
  /** Target environment to diagnose; switching clears all transient state and guards async writes. */
  environmentId: EnvironmentId | null;
  /** Optional callback to open pairing / re-pair UI for auth errors or missing credentials. */
  onOpenPairing?: () => void;
}

const HOP_MARK: Readonly<Record<DiagnosticHopResult, string>> = {
  ok: "✓",
  failed: "✕",
  unchecked: "–",
};

const HOP_NOTE: Readonly<Record<DiagnosticHopResult, string>> = {
  ok: "",
  failed: "Failed",
  unchecked: "Not checked",
};

function DiagnosticRow(props: {
  label: string;
  value: string;
  mono?: boolean;
  testID?: string;
}) {
  return (
    <View
      testID={props.testID}
      class="flex-row items-center justify-between gap-4 border-b border-border/50 px-3.5 py-2 last:border-b-0"
    >
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text
        class="min-w-0 flex-1 text-right text-xs font-medium text-foreground select-text truncate"
        classList={{ "font-mono": props.mono === true }}
      >
        {props.value}
      </Text>
    </View>
  );
}

/**
 * Independently mountable connection diagnostics panel for one environment.
 * Reads real state strictly from `ClientRegistry`, redacts credentials from all
 * rendered text and copied reports, and avoids mocking process/resource metrics.
 */
export function ConnectionDiagnostics(props: ConnectionDiagnosticsProps) {
  let scopeGeneration = 0;
  let lastScope: string | undefined;
  let disposed = false;
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

  const snapshotTick = signal(0);
  const detailsExpandedOverride = signal<boolean | null>(null);
  const refreshing = signal(false);
  const checkingSession = signal(false);
  const clearingCredential = signal(false);
  const confirmingClearCredential = signal(false);
  const copied = signal(false);
  const actionError = signal<string | null>(null);
  const actionNotice = signal<string | null>(null);
  const sessionSummary = signal<DiagnosticSessionSummary | null>(null);
  const sessionCheckError = signal<string | null>(null);
  const sessionCheckedAt = signal<string | null>(null);

  const clearCopyTimer = () => {
    if (copyResetTimer !== null) {
      clearTimeout(copyResetTimer);
      copyResetTimer = null;
    }
  };

  const resetTransientState = () => {
    clearCopyTimer();
    detailsExpandedOverride.set(null);
    refreshing.set(false);
    checkingSession.set(false);
    clearingCredential.set(false);
    confirmingClearCredential.set(false);
    copied.set(false);
    actionError.set(null);
    actionNotice.set(null);
    sessionSummary.set(null);
    sessionCheckError.set(null);
    sessionCheckedAt.set(null);
  };

  const savedEnvironment = computed(() => {
    const envId = props.environmentId;
    if (envId === null) return null;
    return props.registry.environments().find((entry) => entry.environmentId === envId) ?? null;
  });

  effect(() => {
    const scope = JSON.stringify([props.environmentId, savedEnvironment()?.sessionId]);
    if (lastScope !== scope) {
      lastScope = scope;
      scopeGeneration += 1;
      untracked(() => resetTransientState());
    }
  });

  cleanup(() => {
    disposed = true;
    scopeGeneration += 1;
    clearCopyTimer();
  });

  const missingCredential = computed(() => {
    const envId = props.environmentId;
    if (envId === null) return false;
    return props.registry.missingCredentialEnvironmentIds().includes(envId);
  });

  const liveConnection = computed(() => {
    snapshotTick();
    const envId = props.environmentId;
    if (envId === null) return null;
    // Subscribe to reactive environment/store signals so connect/forget updates re-run.
    props.registry.environments();
    props.registry.storesByEnvironment();
    return props.registry.getConnection(envId);
  });

  const model = computed(() => {
    snapshotTick();
    const envId = props.environmentId;
    const saved = savedEnvironment();
    const connection = liveConnection();
    const store = connection?.store ?? null;
    // Read store signals before reading supervisor getters so transitions re-evaluate.
    const connectionState = store !== null ? store.connectionState() : null;
    const lastError = store !== null ? store.lastError() : null;
    const descriptor = store !== null ? store.descriptor() : null;
    const providers = store !== null ? store.providers() : [];
    const projects = store !== null ? store.projects() : [];
    const threads = store !== null ? store.threads() : [];
    const supervisor = connection?.supervisor ?? null;

    return buildConnectionDiagnostics({
      environmentId: envId,
      saved,
      missingCredential: missingCredential(),
      connectionState,
      lastError,
      descriptor,
      providers,
      projectCount: projects.length,
      threadCount: threads.length,
      protocolError: supervisor?.protocolError ?? null,
      isProtocolBlocked: supervisor?.isProtocolBlocked ?? false,
      isStopped: supervisor?.isStopped ?? false,
      credentialStorageCapability: props.registry.credentialStorageCapability,
    });
  });

  const detailsExpanded = computed(() => {
    const override = detailsExpandedOverride();
    if (override !== null) return override;
    return model().hasIssue;
  });

  const toggleDetails = () => {
    detailsExpandedOverride.set(!detailsExpanded());
  };

  const captureScope = () => ({
    generation: scopeGeneration,
    environmentId: props.environmentId,
  });

  const currentSecretToken = (): string | null => {
    return savedEnvironment()?.token ?? null;
  };

  const handleRefresh = async () => {
    const scope = captureScope();
    const envId = scope.environmentId;
    if (envId === null || refreshing()) return;
    const currentModel = model();
    actionError.set(null);
    actionNotice.set(null);
    snapshotTick.update((tick) => tick + 1);

    if (!currentModel.canRefreshProviders) {
      actionNotice.set("Diagnostics snapshot refreshed.");
      return;
    }

    refreshing.set(true);
    const token = currentSecretToken();
    try {
      await props.registry.refreshProviders(envId);
      if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        return;
      }
      snapshotTick.update((tick) => tick + 1);
      actionNotice.set("Snapshot and provider status refreshed.");
    } catch (error) {
      if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        return;
      }
      actionError.set(redactDiagnosticText(describeError(error), token));
    } finally {
      if (isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        refreshing.set(false);
      }
    }
  };

  const handleRetry = () => {
    const scope = captureScope();
    const envId = scope.environmentId;
    if (envId === null) return;
    const currentModel = model();
    actionError.set(null);
    actionNotice.set(null);
    if (!currentModel.canRetry) {
      if (currentModel.retryDisabledReason !== null) {
        actionError.set(currentModel.retryDisabledReason);
      }
      return;
    }
    props.registry.retryEnvironment(envId);
    snapshotTick.update((tick) => tick + 1);
    actionNotice.set(
      currentModel.condition === "protocol_blocked"
        ? "Re-probing /api/environment to check protocol compatibility."
        : "Retry requested for this environment.",
    );
  };

  const handleCheckSession = async () => {
    const scope = captureScope();
    const envId = scope.environmentId;
    if (envId === null || checkingSession()) return;
    const currentModel = model();
    if (!currentModel.canCheckSession) return;
    const token = currentSecretToken();

    checkingSession.set(true);
    sessionCheckError.set(null);
    actionError.set(null);
    actionNotice.set(null);
    try {
      const sessions = await props.registry.listAuthorizedSessions(envId);
      if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        return;
      }
      const summary = summarizeAuthorizedSession(sessions, currentModel.sessionId, token);
      sessionSummary.set(summary);
      sessionCheckedAt.set(new Date().toISOString());
    } catch (error) {
      if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        return;
      }
      sessionSummary.set(null);
      sessionCheckError.set(redactDiagnosticText(describeError(error), token));
    } finally {
      if (isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        checkingSession.set(false);
      }
    }
  };

  const handleCopy = async () => {
    const scope = captureScope();
    const token = currentSecretToken();
    const currentModel = model();
    const report = formatDiagnosticsReport(currentModel, sessionSummary());
    actionError.set(null);
    actionNotice.set(null);
    const result = await copyDiagnosticsText(report, token);
    if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
      return;
    }
    if (!result.ok) {
      copied.set(false);
      actionError.set(result.error ?? "Failed to copy diagnostics.");
      return;
    }
    copied.set(!result.requested);
    actionNotice.set(result.requested
      ? "Copy requested. This device cannot confirm the clipboard update."
      : "Diagnostics copied (credentials redacted).");
    clearCopyTimer();
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      if (!disposed) copied.set(false);
    }, 1800);
  };

  const handleClearCredential = async () => {
    const scope = captureScope();
    const envId = scope.environmentId;
    if (envId === null || clearingCredential()) return;
    const sessionId = model().sessionId ?? undefined;
    const token = currentSecretToken();
    clearingCredential.set(true);
    actionError.set(null);
    actionNotice.set(null);
    try {
      await props.registry.clearEnvironmentCredential(envId, sessionId);
      if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        return;
      }
      confirmingClearCredential.set(false);
      sessionSummary.set(null);
      sessionCheckError.set(null);
      snapshotTick.update((tick) => tick + 1);
      actionNotice.set("Stored credential cleared. Re-pair to reconnect this environment.");
    } catch (error) {
      if (!isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        return;
      }
      actionError.set(redactDiagnosticText(describeError(error), token));
    } finally {
      if (isDiagnosticScopeCurrent(scope, scopeGeneration, props.environmentId, disposed)) {
        clearingCredential.set(false);
      }
    }
  };

  const openPairing = () => {
    props.onOpenPairing?.();
  };

  return (
    <View testID="diagnostics-panel" class="gap-2">
      <If
        when={props.environmentId !== null}
        else={
          <View class="gap-2.5 rounded-xl border border-border/70 bg-card p-4">
            <Text class="text-sm font-medium text-foreground">No active server selected</Text>
            <Text class="text-xs text-muted-foreground">
              Pair or select a cgear-server environment to inspect live connection diagnostics and
              recovery actions.
            </Text>
            <If when={props.onOpenPairing !== undefined}>
              <View class="flex-row">
                <UiButton
                  size="sm"
                  variant="primary"
                  label="Pair a server"
                  onPress={openPairing}
                  testID="settings-empty-pair"
                />
              </View>
            </If>
          </View>
        }
      >
        <View class="gap-2">
          <View class="flex-row items-center justify-between gap-2 px-1">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Active Server Diagnostics
              </Text>
              <Text class="text-xs text-muted-foreground">
                Live snapshot of the currently selected cgear-server environment.
              </Text>
            </View>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <UiBadge
                testID="diagnostics-status-badge"
                label={model().statusLabel}
                tone={model().statusTone}
              />
              <UiButton
                size="xs"
                variant="secondary"
                label="Refresh"
                busy={refreshing()}
                accessibilityLabel="Refresh diagnostics"
                onPress={() => void handleRefresh()}
                testID="diagnostics-refresh"
              >
                <Image src={ICONS.refresh} class="size-3 tint-muted-foreground" />
              </UiButton>
              <UiButton
                size="xs"
                variant="secondary"
                label={copied() ? "Copied" : "Copy"}
                accessibilityLabel="Copy redacted diagnostics"
                onPress={() => void handleCopy()}
                testID="diagnostics-copy"
              >
                <Image
                  src={copied() ? ICONS.check : ICONS.copy}
                  class="size-3 tint-muted-foreground"
                />
              </UiButton>
            </View>
          </View>

          <View class="overflow-hidden rounded-xl border border-border/70 bg-card">
            <View class="flex-row items-stretch gap-2.5 p-3.5">
              <View testID="diagnostics-stat-providers" class="flex-1">
                <UiStat label="Providers" value={String(model().providerCount)} mono />
              </View>
              <View testID="diagnostics-stat-projects" class="flex-1">
                <UiStat label="Projects" value={String(model().projectCount)} mono />
              </View>
              <View testID="diagnostics-stat-threads" class="flex-1">
                <UiStat label="Threads" value={String(model().threadCount)} mono />
              </View>
            </View>

            {/* Diagnosis summary & step-by-step direct-IP checks */}
            <View testID="diagnostics-summary" class="gap-2 border-t border-border/50 px-3.5 py-2.5">
              <View class="flex-row items-start justify-between gap-3">
                <Text
                  testID="diagnostics-headline"
                  class="flex-1 text-xs leading-relaxed select-text"
                  classList={{
                    "text-red-700 dark:text-red-300":
                      model().condition === "auth_error" ||
                      model().condition === "protocol_blocked" ||
                      model().condition === "missing_credential",
                    "text-amber-800 dark:text-amber-300":
                      model().condition === "reconnecting" ||
                      model().condition === "provider_issue",
                    "text-emerald-700 dark:text-emerald-300": model().condition === "connected",
                    "text-muted-foreground":
                      model().condition === "connecting" ||
                      model().condition === "disconnected" ||
                      model().condition === "unregistered",
                  }}
                >
                  {model().headline}
                </Text>
                <BaseButton
                  testID="diagnostics-details-toggle"
                  onPress={toggleDetails}
                  accessibilityLabel="Toggle connection check details"
                  accessibilityState={{ expanded: detailsExpanded() }}
                  class="shrink-0 flex-row items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Text class="text-xs font-medium">Details</Text>
                  <Image
                    src={detailsExpanded() ? ICONS.chevronDown : ICONS.chevronRight}
                    class="size-3 tint-muted-foreground"
                  />
                </BaseButton>
              </View>

              <If when={detailsExpanded()}>
                <View testID="diagnostics-details" class="gap-2.5 pt-1">
                  <View testID="diagnostics-hops" class="gap-1">
                    <Each of={model().hops} key={(hop) => hop.id}>
                      {(hop) => (
                        <View
                          testID={`diagnostics-hop-${hop().id}`}
                          class="flex-row items-center gap-2"
                        >
                          <Text
                            class="w-3.5 text-center font-mono text-xs"
                            classList={{
                              "text-emerald-700 dark:text-emerald-300": hop().result === "ok",
                              "text-red-700 dark:text-red-300": hop().result === "failed",
                              "text-muted-foreground": hop().result === "unchecked",
                            }}
                          >
                            {HOP_MARK[hop().result]}
                          </Text>
                          <Text
                            class="flex-1 min-w-0 text-xs truncate"
                            classList={{
                              "text-foreground": hop().result === "ok",
                              "text-red-700 dark:text-red-300": hop().result === "failed",
                              "text-muted-foreground": hop().result === "unchecked",
                            }}
                          >
                            {hop().label}
                          </Text>
                          <If when={hop().detail !== undefined || HOP_NOTE[hop().result] !== ""}>
                            <Text
                              class="shrink-0 font-mono text-[11px]"
                              classList={{
                                "text-red-700 dark:text-red-300": hop().result === "failed",
                                "text-muted-foreground": hop().result !== "failed",
                              }}
                            >
                              {hop().detail ?? HOP_NOTE[hop().result]}
                            </Text>
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>

                  <If when={model().steps.length > 0}>
                    <View
                      testID="diagnostics-steps"
                      class="gap-1 rounded-lg border border-border/50 bg-muted/30 px-2.5 py-2"
                    >
                      <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        What to try
                      </Text>
                      <Each of={model().steps} key={(step) => step}>
                        {(step, index) => (
                          <Text class="text-xs text-muted-foreground leading-relaxed select-text">
                            {index() + 1}. {step()}
                          </Text>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              {/* Executable recovery actions */}
              <View testID="diagnostics-actions" class="flex-row flex-wrap items-center gap-2 pt-0.5">
                <If when={model().canRetry || model().retryDisabledReason !== null}>
                  <UiButton
                    size="xs"
                    variant={
                      model().condition === "protocol_blocked" ||
                      model().condition === "reconnecting" ||
                      model().condition === "disconnected"
                        ? "primary"
                        : "secondary"
                    }
                    label="Retry connection"
                    disabled={!model().canRetry}
                    onPress={handleRetry}
                    testID="diagnostics-retry"
                  />
                </If>
                <If when={model().canCheckSession}>
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Check session"
                    busy={checkingSession()}
                    onPress={() => void handleCheckSession()}
                    testID="diagnostics-check-session"
                  />
                </If>
                <If when={props.onOpenPairing !== undefined}>
                  <UiButton
                    size="xs"
                    variant={model().shouldSuggestRePair ? "primary" : "secondary"}
                    label="Re-pair server"
                    onPress={openPairing}
                    testID="diagnostics-repair"
                  />
                </If>
                <If when={model().canClearCredential && !confirmingClearCredential()}>
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="Clear credential"
                    disabled={clearingCredential()}
                    onPress={() => confirmingClearCredential.set(true)}
                    testID="diagnostics-clear-credential"
                  />
                </If>
                <If when={model().canClearCredential && confirmingClearCredential()}>
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-xs text-muted-foreground">Clear stored token?</Text>
                    <UiButton
                      size="xs"
                      variant="danger"
                      label="Confirm clear"
                      busy={clearingCredential()}
                      onPress={() => void handleClearCredential()}
                      testID="diagnostics-clear-credential-confirm"
                    />
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Cancel"
                      disabled={clearingCredential()}
                      onPress={() => confirmingClearCredential.set(false)}
                      testID="diagnostics-clear-credential-cancel"
                    />
                  </View>
                </If>
              </View>
            </View>

            {/* Feedback banners */}
            <If when={actionError() !== null}>
              <View role="alert" testID="diagnostics-action-error" class="border-t border-border/50 px-3.5 py-2">
                <UiErrorBanner message={actionError()} />
              </View>
            </If>
            <If when={actionNotice() !== null}>
              <View role="status" testID="diagnostics-action-notice" class="border-t border-border/50 px-3.5 py-2">
                <UiErrorBanner message={actionNotice()} tone="info" />
              </View>
            </If>

            {/* Preserved legacy diagnostic rows + real protocol/auth/storage rows */}
            <View class="border-t border-border/50">
              <Each of={model().rows} key={(row) => row.key}>
                {(row) => (
                  <DiagnosticRow
                    testID={row().testID}
                    label={row().label}
                    value={row().value}
                    mono={row().mono}
                  />
                )}
              </Each>
            </View>

            <If when={model().credentialStorageNote !== null}>
              <View
                testID="diagnostics-storage-note"
                class="border-t border-border/50 bg-muted/20 px-3.5 py-2"
              >
                <Text class="text-[11px] text-muted-foreground leading-relaxed select-text">
                  {model().credentialStorageNote}
                </Text>
              </View>
            </If>

            {/* On-demand real session verification result */}
            <If
              when={
                sessionSummary() !== null ||
                sessionCheckError() !== null ||
                checkingSession()
              }
            >
              <View
                testID="diagnostics-session-check"
                class="gap-1.5 border-t border-border/50 px-3.5 py-2.5"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Session Verification
                  </Text>
                  <If when={sessionCheckedAt() !== null}>
                    <Text class="font-mono text-[11px] text-muted-foreground">
                      {sessionCheckedAt()}
                    </Text>
                  </If>
                </View>
                <If when={checkingSession()}>
                  <Text class="text-xs text-muted-foreground">Checking authorized session…</Text>
                </If>
                <If when={sessionCheckError() !== null}>
                  <View role="alert" testID="diagnostics-session-error">
                    <UiErrorBanner message={sessionCheckError()} />
                  </View>
                </If>
                <If when={sessionSummary()}>
                  {(summary) => (
                    <View class="gap-1">
                      <If
                        when={summary().found}
                        else={
                          <Text
                            testID="diagnostics-session-status"
                            class="text-xs text-amber-800 dark:text-amber-300"
                          >
                            Current session ID was not found in the server session list.
                          </Text>
                        }
                      >
                        <Text testID="diagnostics-session-status" class="text-xs text-foreground select-text">
                          {summary().label ?? "Unnamed session"} ·{" "}
                          {summary().revokedAt !== null
                            ? `Revoked (${summary().revokedAt})`
                            : "Active"}
                        </Text>
                        <Text
                          testID="diagnostics-session-scopes"
                          class="font-mono text-[11px] text-muted-foreground select-text"
                        >
                          Scopes: {summary().scopes.join(", ") || "none"}
                        </Text>
                      </If>
                    </View>
                  )}
                </If>
              </View>
            </If>

            {/* Real provider status list */}
            <If when={model().providerEntries.length > 0}>
              <View testID="diagnostics-providers" class="border-t border-border/50">
                <View class="px-3.5 pt-2.5 pb-1">
                  <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Providers
                  </Text>
                </View>
                <Each of={model().providerEntries} key={(provider) => provider.instanceId}>
                  {(provider) => (
                    <View
                      testID={`diagnostics-provider-${provider().instanceId}`}
                      class="gap-1 border-b border-border/50 px-3.5 py-2 last:border-b-0"
                    >
                      <View class="flex-row items-center justify-between gap-3">
                        <Text class="min-w-0 flex-1 text-xs font-medium text-foreground truncate">
                          {provider().displayName}{" "}
                          <Text class="font-mono text-[11px] text-muted-foreground">
                            ({provider().driver})
                          </Text>
                        </Text>
                        <UiBadge label={provider().statusLabel} tone={provider().statusTone} />
                      </View>
                      <If when={provider().detail !== null}>
                        <Text class="text-[11px] text-muted-foreground select-text">
                          {provider().detail}
                        </Text>
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* Last error banner (redacted) */}
            <If when={model().lastError !== null}>
              <View role="alert" testID="diagnostics-error-banner" class="border-t border-border/50 px-3.5 py-2.5">
                <UiErrorBanner message={model().lastError} />
              </View>
            </If>

            {/* Honest capability boundary: do not mock process tree / CPU / RSS / traces */}
            <View
              testID="diagnostics-unsupported-notice"
              class="border-t border-border/50 bg-muted/20 px-3.5 py-2"
            >
              <Text class="text-[11px] text-muted-foreground leading-relaxed">
                Process controls, resource history and logs are unavailable on this server.
              </Text>
            </View>
          </View>
        </View>
      </If>
    </View>
  );
}
