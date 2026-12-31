import { Scroll, Text, View, computed, signal } from "nsh";
import { Alert, AlertDescription, Badge } from "nsh-shadcn";

import type {
  DelegatedAcceptanceState,
  EnvironmentId,
  TopicAskApprovalDecision,
  TopicHandoffApprovalDecision,
  TopicId,
} from "../contracts";
import type { ClientRegistry } from "../runtime/registry";
import { CGearHexField } from "./CGearHexField";
import { UiIcon } from "./icons";
import {
  dispatchAcceptanceDecision,
  dispatchResummarize,
  filterAttentionByTopic,
  formatAcceptanceReworkBadge,
  formatAttentionKindLabel,
  isHighAttentionKind,
  linkedAttentionTarget,
  remoteAttentionBlocker,
  resummarizeAction,
  type ScopedAttentionItem,
} from "./needsYouLogic";
import { SOFT_DANGER_BADGE_CLASS, SOFT_WARNING_BADGE_CLASS, UiButton } from "./primitives";

export interface NeedsYouPageProps {
  registry: ClientRegistry;
  topicFilter?: { environmentId: EnvironmentId; topicId: TopicId; title?: string } | null;
  onClearTopicFilter?: () => void;
  onOpenAttentionItem: (entry: ScopedAttentionItem) => void;
  onBackToChat: () => void;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
}

export function NeedsYouPage(props: NeedsYouPageProps) {
  // A request on a host this client is not connected to opens read-only through the link.
  const attentionOpenHint = (entry: ScopedAttentionItem): string => {
    const blocker = remoteAttentionBlocker(
      entry,
      props.registry.getStore(entry.item.targetEnvironmentId ?? entry.environmentId),
    );
    if (blocker === null) {
      if (entry.item.requestKind === "acceptance_decision") {
        return entry.item.topicId !== undefined ? "Review in Overview →" : "Open Worker →";
      }
      return "Open in Chat →";
    }
    const linked = linkedAttentionTarget(entry, props.registry.getStore(entry.environmentId)?.peerLinks() ?? []);
    return linked === null ? blocker : `View read-only · runs on ${linked.link.peerName} →`;
  };
  const resumingKey = signal<string | null>(null);
  const errorMessage = signal<string | null>(null);
  const resummarizingKey = signal<string | null>(null);
  const answeringAskKey = signal<string | null>(null);
  const answeringHandoffKey = signal<string | null>(null);
  const decidingAcceptanceKey = signal<string | null>(null);

  const allItems = computed<ScopedAttentionItem[]>(() => props.registry.getAllPendingAttention());
  const visibleItems = computed<ScopedAttentionItem[]>(() =>
    filterAttentionByTopic(
      allItems(),
      props.topicFilter
        ? { environmentId: props.topicFilter.environmentId, topicId: props.topicFilter.topicId }
        : null,
    ),
  );
  const hasStaleItems = computed(() => visibleItems().some((entry) => entry.stale));

  async function handleResumePausedTopic(entry: ScopedAttentionItem): Promise<void> {
    if (entry.item.topicId === undefined || resumingKey() !== null) return;
    resumingKey.set(entry.key);
    errorMessage.set(null);
    try {
      const store = props.registry.getStore(entry.environmentId);
      const topic = store?.topics().find((t) => t.id === entry.item.topicId);
      await props.registry.dispatchCommand(entry.environmentId, {
        type: "topicUpdate",
        commandId: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        topicId: entry.item.topicId,
        ...(topic !== undefined ? { expectedRevision: topic.revision } : {}),
        automationPaused: false,
      });
    } catch (err) {
      errorMessage.set(err instanceof Error ? err.message : String(err));
    } finally {
      resumingKey.set(null);
    }
  }

  async function handleResummarize(entry: ScopedAttentionItem): Promise<void> {
    if (resummarizingKey() !== null) return;
    resummarizingKey.set(entry.key);
    errorMessage.set(null);
    const error = await dispatchResummarize(
      (environmentId, command) => props.registry.dispatchCommand(environmentId, command),
      entry,
      (environmentId) => props.registry.refreshShell(environmentId),
    );
    errorMessage.set(error);
    resummarizingKey.set(null);
  }

  async function handleTopicAskDecision(
    entry: ScopedAttentionItem,
    decision: TopicAskApprovalDecision,
  ): Promise<void> {
    const ask = entry.item.topicAsk;
    if (!ask || answeringAskKey() !== null) return;
    answeringAskKey.set(entry.key);
    errorMessage.set(null);
    try {
      await props.registry.respondTopicAskApproval(
        entry.environmentId,
        ask.sourceTopicId,
        ask.askId,
        decision,
      );
    } catch (err) {
      errorMessage.set(err instanceof Error ? err.message : String(err));
    } finally {
      answeringAskKey.set(null);
    }
  }

  async function handleTopicHandoffDecision(
    entry: ScopedAttentionItem,
    decision: TopicHandoffApprovalDecision,
  ): Promise<void> {
    const handoff = entry.item.topicHandoff;
    if (!handoff || answeringHandoffKey() !== null) return;
    answeringHandoffKey.set(entry.key);
    errorMessage.set(null);
    try {
      await props.registry.respondTopicHandoffApproval(
        entry.environmentId,
        handoff.sourceTopicId,
        handoff.handoffId,
        decision,
      );
    } catch (err) {
      errorMessage.set(err instanceof Error ? err.message : String(err));
    } finally {
      answeringHandoffKey.set(null);
    }
  }

  async function handleAcceptanceDecision(
    entry: ScopedAttentionItem,
    state: Exclude<DelegatedAcceptanceState, "pending">,
  ): Promise<void> {
    if (decidingAcceptanceKey() !== null) return;
    decidingAcceptanceKey.set(entry.key);
    errorMessage.set(null);
    const error = await dispatchAcceptanceDecision(
      (environmentId, command) => props.registry.dispatchCommand(environmentId, command),
      entry,
      state,
      (environmentId) => props.registry.refreshShell(environmentId),
    );
    errorMessage.set(error);
    decidingAcceptanceKey.set(null);
  }

  return (
    <View testID="needs-you-page" class="flex-1 min-h-0 flex-col bg-background">
      {/* Compact desktop IDE pane header (h-11) */}
      <View
        class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/70 px-4"
        style={{
          paddingLeft: (props.titleBarLeftInset ?? 0) + 16,
          paddingRight: (props.titleBarRightInset ?? 0) + 16,
        }}
      >
        <View class="flex-row items-center gap-2 min-w-0">
          <UiIcon
            name="bell"
            class={
              visibleItems().length > 0
                ? "size-4 shrink-0 tint-destructive"
                : "size-4 shrink-0 tint-muted-foreground"
            }
          />
          <Text class="text-sm font-semibold text-foreground">Needs You</Text>
          <Badge
            variant={visibleItems().length > 0 ? "outline" : "secondary"}
            class={visibleItems().length > 0 ? SOFT_DANGER_BADGE_CLASS : undefined}
            label={`${visibleItems().length}`}
          />
          <If when={props.topicFilter !== null && props.topicFilter !== undefined}>
            <View class="flex-row items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5">
              <Text class="text-[11px] text-muted-foreground">
                {`Topic: ${props.topicFilter?.title ?? props.topicFilter?.topicId ?? ""}`}
              </Text>
              <UiButton
                variant="ghost"
                size="xs"
                label="Clear"
                class="h-4 px-1 text-[10px]"
                testID="needs-you-clear-filter"
                onPress={() => props.onClearTopicFilter?.()}
              />
            </View>
          </If>
        </View>
        <UiButton
          variant="ghost"
          size="xs"
          label="Back to Chat"
          testID="needs-you-back-to-chat"
          onPress={() => props.onBackToChat()}
        />
      </View>

      <If when={hasStaleItems()}>
        <Alert
          testID="needs-you-stale-banner"
          class="shrink-0 rounded-none border-x-0 border-t-0 border-b border-border bg-muted/50 px-4 py-1.5"
        >
          <AlertDescription
            description="One or more servers are disconnected; items marked Stale may already be resolved."
            class="text-xs text-muted-foreground"
          />
        </Alert>
      </If>

      <If when={errorMessage() !== null}>
        <Alert
          variant="destructive"
          class="shrink-0 rounded-none border-x-0 border-t-0 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5"
        >
          <AlertDescription description={errorMessage() ?? ""} class="text-xs" />
        </Alert>
      </If>

      <Scroll class="flex-1 min-h-0" contentStyle={{ padding: 16 }}>
        <View class="mx-auto w-full max-w-[780px] flex-col gap-2">
          <If when={visibleItems().length === 0 && props.registry.themeStyle() === "cgear"}>
            <CGearHexField registry={props.registry} quiet />
          </If>
          <If when={visibleItems().length === 0}>
            <View
              testID="needs-you-empty"
              class="flex-col items-center justify-center gap-2 rounded-lg border border-border/60 bg-card/40 px-6 py-10"
            >
              <Text class="text-sm font-medium text-foreground">All caught up</Text>
              <Text class="text-xs text-muted-foreground">
                No approvals, acceptances, secrets, paused Topics, or interrupted summaries need your attention.
              </Text>
            </View>
          </If>

          <Each of={visibleItems()} key={(entry) => entry.key}>
            {(entry) => (
              <View
                testID={`needs-you-item-${entry().item.requestId}`}
                class="flex-row items-center gap-2 rounded-lg border border-border/70 bg-card px-3.5 py-2.5 hover:border-border hover:bg-accent/30"
              >
                <View
                  role="button"
                  focusable
                  testID={`needs-you-open-${entry().item.requestId}`}
                  onPress={() => props.onOpenAttentionItem(entry())}
                  class="flex-1 min-w-0 flex-col gap-1.5"
                >
                  <View class="flex-row items-center gap-1.5 min-w-0">
                    <Badge
                      variant={
                        isHighAttentionKind(entry().item.requestKind) ? "outline" : "secondary"
                      }
                      class={
                        isHighAttentionKind(entry().item.requestKind)
                          ? SOFT_DANGER_BADGE_CLASS
                          : undefined
                      }
                      label={formatAttentionKindLabel(entry().item.requestKind)}
                    />
                    <If when={formatAcceptanceReworkBadge(entry().item) !== null}>
                      <Badge
                        variant="outline"
                        class={
                          entry().item.acceptanceDecision?.stopReason !== undefined
                            ? SOFT_DANGER_BADGE_CLASS
                            : undefined
                        }
                        label={formatAcceptanceReworkBadge(entry().item) ?? ""}
                      />
                    </If>
                    <If when={entry().topicTitle !== undefined}>
                      <Badge variant="outline" label={entry().topicTitle ?? ""} />
                    </If>
                    <If when={entry().projectTitle !== undefined}>
                      <Badge variant="secondary" label={entry().projectTitle ?? ""} />
                    </If>
                    <If when={entry().stale}>
                      <Badge variant="outline" label="Stale" />
                    </If>
                    <Text class="truncate text-xs font-medium text-foreground">
                      {entry().item.title}
                    </Text>
                  </View>

                  <If when={(entry().item.summary ?? "").trim() !== ""}>
                    <Text class="text-xs text-muted-foreground">
                      {entry().item.summary ?? ""}
                    </Text>
                  </If>

                  <If
                    when={
                      entry().item.requestKind === "topic_handoff_approval" &&
                      entry().item.topicHandoff !== undefined
                    }
                  >
                    <View
                      testID={`needs-you-handoff-details-${entry().item.requestId}`}
                      class="flex-col gap-1 border-t border-border/50 pt-1.5"
                    >
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Badge
                          variant="secondary"
                          label={`From: ${entry().item.topicHandoff!.senderAgent}`}
                        />
                        <If when={entry().item.topicHandoff!.targetPaused === true}>
                          <Badge
                            variant="outline"
                            class={SOFT_WARNING_BADGE_CLASS}
                            label="Target paused — queues until resumed"
                          />
                        </If>
                      </View>
                      <If when={entry().item.topicHandoff!.expectedOutputPreview.trim() !== ""}>
                        <Text class="text-[11px] text-muted-foreground">
                          {`Expected output: ${entry().item.topicHandoff!.expectedOutputPreview}`}
                        </Text>
                      </If>
                    </View>
                  </If>

                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground/75">
                      {`${entry().threadTitle ?? entry().item.threadId} · ${entry().environmentName}`}
                    </Text>
                    <Text class="shrink-0 text-[11px] text-muted-foreground/65" testID="needs-you-open-hint">
                      {attentionOpenHint(entry())}
                    </Text>
                  </View>
                </View>

                <If
                  when={
                    entry().item.requestKind === "automation_paused" &&
                    entry().item.topicId !== undefined &&
                    !entry().stale
                  }
                >
                  <UiButton
                    variant="secondary"
                    size="xs"
                    label="Resume"
                    disabled={resumingKey() === entry().key}
                    testID={`needs-you-resume-${entry().item.topicId ?? ""}`}
                    onPress={() => void handleResumePausedTopic(entry())}
                  />
                </If>
                <If when={resummarizeAction(entry()) !== null}>
                  <UiButton
                    variant="secondary"
                    size="xs"
                    label={resummarizeAction(entry())?.label ?? ""}
                    disabled={
                      resummarizeAction(entry(), resummarizingKey() !== null)?.disabled === true
                    }
                    testID={`needs-you-resummarize-${entry().item.requestId}`}
                    onPress={() => void handleResummarize(entry())}
                  />
                </If>
                <If
                  when={
                    entry().item.requestKind === "topic_ask_approval" &&
                    entry().item.topicAsk !== undefined &&
                    !entry().stale
                  }
                >
                  <View class="shrink-0 flex-row items-center gap-1">
                    <UiButton
                      variant="primary"
                      size="xs"
                      label="Allow once"
                      disabled={answeringAskKey() === entry().key}
                      testID={`needs-you-ask-allow-once-${entry().item.requestId}`}
                      onPress={() => void handleTopicAskDecision(entry(), "allow_once")}
                    />
                    <UiButton
                      variant="secondary"
                      size="xs"
                      label="Always allow"
                      disabled={answeringAskKey() === entry().key}
                      testID={`needs-you-ask-allow-always-${entry().item.requestId}`}
                      onPress={() => void handleTopicAskDecision(entry(), "allow_always")}
                    />
                    <UiButton
                      variant="danger"
                      size="xs"
                      label="Deny"
                      disabled={answeringAskKey() === entry().key}
                      testID={`needs-you-ask-deny-${entry().item.requestId}`}
                      onPress={() => void handleTopicAskDecision(entry(), "deny")}
                    />
                  </View>
                </If>
                <If
                  when={
                    entry().item.requestKind === "topic_handoff_approval" &&
                    entry().item.topicHandoff !== undefined &&
                    !entry().stale
                  }
                >
                  <View class="shrink-0 flex-row items-center gap-1">
                    <UiButton
                      variant="primary"
                      size="xs"
                      label="Allow once"
                      disabled={answeringHandoffKey() === entry().key}
                      testID={`needs-you-handoff-allow-once-${entry().item.requestId}`}
                      onPress={() => void handleTopicHandoffDecision(entry(), "allow_once")}
                    />
                    <UiButton
                      variant="secondary"
                      size="xs"
                      label="Always allow"
                      disabled={answeringHandoffKey() === entry().key}
                      testID={`needs-you-handoff-allow-always-${entry().item.requestId}`}
                      onPress={() => void handleTopicHandoffDecision(entry(), "allow_always")}
                    />
                    <UiButton
                      variant="danger"
                      size="xs"
                      label="Deny"
                      disabled={answeringHandoffKey() === entry().key}
                      testID={`needs-you-handoff-deny-${entry().item.requestId}`}
                      onPress={() => void handleTopicHandoffDecision(entry(), "deny")}
                    />
                  </View>
                </If>
                <If
                  when={
                    entry().item.requestKind === "acceptance_decision" &&
                    entry().item.acceptanceDecision !== undefined &&
                    !entry().stale
                  }
                >
                  <View class="shrink-0 flex-row items-center gap-1">
                    <UiButton
                      variant="success"
                      size="xs"
                      label="Accept"
                      disabled={
                        decidingAcceptanceKey() === entry().key ||
                        !entry().item.acceptanceDecision!.canAccept
                      }
                      testID={`needs-you-accept-${entry().item.requestId}`}
                      onPress={() => void handleAcceptanceDecision(entry(), "accepted")}
                    />
                    <UiButton
                      variant="secondary"
                      size="xs"
                      label="Request changes"
                      disabled={decidingAcceptanceKey() === entry().key}
                      testID={`needs-you-changes-${entry().item.requestId}`}
                      onPress={() => void handleAcceptanceDecision(entry(), "changes_requested")}
                    />
                    <UiButton
                      variant="ghost"
                      size="xs"
                      label="Mark blocked"
                      disabled={decidingAcceptanceKey() === entry().key}
                      testID={`needs-you-blocked-${entry().item.requestId}`}
                      onPress={() => void handleAcceptanceDecision(entry(), "blocked")}
                    />
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
