import { computed, effect, platform, signal, Text, View } from "nsh";
import { Alert, AlertDescription, Spinner } from "nsh-shadcn";

import type { EnvironmentId, RuntimeRequest } from "../contracts";
import type { ScopedAttentionItem } from "./needsYouLogic";
import type { ClientRegistry, RemoteThreadTarget } from "../runtime";
import { peerThreadKey } from "../runtime/environmentStore";
import type { LinkedConnectOutcome, LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import { UiIcon, UiIconButton } from "./icons";
import { UiBadge, UiButton } from "./primitives";
import { Timeline } from "./Timeline";

/** A thread on a linked host, opened read-only through the environment that links there. */
export interface RemoteThreadViewState {
  readonly target: RemoteThreadTarget & { readonly remoteEnvironmentId: EnvironmentId };
  readonly executionName: string;
  readonly viaName: string;
  readonly title: string;
  /** The request the user came to answer, kept so the connected thread opens on it. */
  readonly entry: ScopedAttentionItem;
}

export interface RemoteThreadViewProps {
  registry: ClientRegistry;
  state: RemoteThreadViewState;
  onClose: () => void;
  /** Called after this device connected to the execution host. */
  onConnected: (state: RemoteThreadViewState) => void;
  onPairWithCode: (prefill: LinkedPairingPrefill) => void;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
}

type ConnectPhase =
  | { readonly phase: "idle" }
  | { readonly phase: "connecting" }
  | { readonly phase: "done"; readonly outcome: Exclude<LinkedConnectOutcome, { type: "connected" }> };

function requestTitle(request: RuntimeRequest): string {
  switch (request.kind) {
    case "command":
      return request.toolName ? `Run ${request.toolName}` : "Command approval";
    case "file-change":
      return "File change approval";
    case "file-read":
      return "File read approval";
    case "permission":
      return "Permission request";
    case "user-input":
      return "Question for you";
    case "mcp-elicitation":
      return "Tool input request";
  }
}

export function RemoteThreadView(props: RemoteThreadViewProps) {
  const connect = signal<ConnectPhase>({ phase: "idle" });
  const viaStore = computed(() => props.registry.getStore(props.state.target.viaEnvironmentId));
  const key = computed(() => peerThreadKey(props.state.target.linkId, props.state.target.remoteThreadId));
  const detail = computed(
    () =>
      viaStore()?.getPeerThreadDetail(
        props.state.target.linkId,
        props.state.target.remoteThreadId,
      ) ?? null,
  );
  const relayError = computed(() => viaStore()?.peerThreadErrors()[key()] ?? null);
  const linkRevoked = computed(() => viaStore()?.isPeerLinkRevoked(props.state.target.linkId) ?? true);
  const pendingRequests = computed(() =>
    (detail()?.pendingRequests ?? []).filter((request) => request.status === "pending"),
  );
  const requestHandled = computed(() => {
    const id = props.state.entry.item.requestId;
    const current = detail();
    if (current === null) return false;
    return !current.pendingRequests.some((request) => request.id === id && request.status === "pending");
  });
  const title = computed(() => detail()?.thread.title || props.state.title);

  // Opening through the link subscribes to the relayed stream; it stays subscribed while shown.
  effect(() => {
    const target = props.state.target;
    props.registry.openRemoteThread(target);
    return () => {
      void props.registry.unsubscribePeerThread(target.viaEnvironmentId, target.linkId, target.remoteThreadId);
    };
  });

  const retryStream = () => {
    viaStore()?.setPeerThreadError(props.state.target.linkId, props.state.target.remoteThreadId, null);
    props.registry.openRemoteThread(props.state.target);
  };

  const connectToAct = async () => {
    if (connect().phase === "connecting") return;
    connect.set({ phase: "connecting" });
    const state = props.state;
    const outcome = await props.registry.connectLinkedEnvironment(state.target, `c-gear (${platform.os})`);
    if (outcome.type === "connected") {
      connect.set({ phase: "idle" });
      props.onConnected(state);
    } else {
      connect.set({ phase: "done", outcome });
    }
  };

  const relayMessage = computed(() => {
    const error = relayError();
    if (error === null) return null;
    if (error.code === "peer_link_revoked" || linkRevoked()) {
      return `${props.state.viaName} can no longer read from ${props.state.executionName}: the link was revoked.`;
    }
    if (error.code === "peer_unreachable" || error.code === "peer_disconnected") {
      return `${props.state.viaName} can't reach ${props.state.executionName} right now. What you see may be out of date.`;
    }
    return `Couldn't read this thread through ${props.state.viaName}: ${error.message}`;
  });

  return (
    <View class="flex-1 min-h-0" testID="remote-thread-view">
      <View
        class="h-11 shrink-0 flex-row items-center gap-2 border-b border-border px-3"
        style={{
          paddingLeft: 12 + (props.titleBarLeftInset ?? 0),
          paddingRight: 12 + (props.titleBarRightInset ?? 0),
        }}
      >
        <UiIcon name="eye" class="size-3.5 shrink-0 tint-muted-foreground" />
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Text class="min-w-0 shrink truncate text-sm font-medium text-foreground" testID="remote-thread-title">
            {title()}
          </Text>
          <View class="shrink-0"><UiBadge label="Read-only" tone="neutral" testID="remote-thread-readonly-badge" /></View>
          <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground" testID="remote-thread-origin">
            {`Runs on ${props.state.executionName} · viewed through ${props.state.viaName}`}
          </Text>
        </View>
        <View class="shrink-0">
        <UiIconButton
          icon="x"
          size="xs"
          accessibilityLabel="Close read-only thread"
          onPress={props.onClose}
          testID="remote-thread-close"
        />
        </View>
      </View>

      <If when={relayMessage()}>
        {(message) => (
          <Alert
            variant="destructive"
            testID="remote-thread-relay-error"
            class="flex shrink-0 flex-row items-center justify-between gap-2 rounded-none border-x-0 border-t-0 border-b px-3 py-1"
          >
            <UiIcon name="alertCircle" class="size-4 shrink-0 text-current" />
            <AlertDescription description={message()} class="flex-1 min-w-0 text-xs" />
            <If when={!linkRevoked()}>
              <UiButton size="xs" variant="secondary" label="Retry" onPress={retryStream} testID="remote-thread-relay-retry" />
            </If>
          </Alert>
        )}
      </If>

      <If
        when={detail() !== null}
        else={
          <View class="flex-1 flex-row items-center justify-center gap-2 p-8">
            <If when={relayMessage() === null}>
              <Spinner class="size-4 text-muted-foreground" accessibilityLabel="Loading remote thread" />
            </If>
            <Text class="text-xs text-muted-foreground">
              {relayMessage() === null
                ? `Loading ${props.state.executionName}'s thread through ${props.state.viaName}…`
                : "Nothing to show yet."}
            </Text>
          </View>
        }
      >
        <View class="flex-1 min-h-0">
          <Timeline registry={props.registry} threadId={props.state.target.remoteThreadId} remoteDetail={detail()} />
        </View>
      </If>

      <View class="shrink-0 w-full self-center px-5 pb-4" style={{ maxWidth: 780 }}>
        <View class="gap-2 rounded-lg border border-border bg-card p-3" testID="remote-thread-act-bar">
          <Each of={pendingRequests()} key={(request) => request.id}>
            {(request) => (
              <View
                class="gap-0.5 rounded-md border px-2.5 py-1.5"
                classList={{
                  "border-amber-500/40 bg-amber-500/8": request().id === props.state.entry.item.requestId,
                  "border-border": request().id !== props.state.entry.item.requestId,
                }}
                testID={`remote-thread-request-${request().id}`}
              >
                <View class="flex-row items-center gap-1.5">
                  <UiIcon name="lock" class="size-3 shrink-0 tint-amber-600 dark:tint-amber-400" />
                  <Text class="text-xs font-medium text-foreground">{requestTitle(request())}</Text>
                </View>
                <If when={request().prompt ?? request().reason}>
                  {(text: () => string) => <Text class="text-xs text-muted-foreground select-text">{text()}</Text>}
                </If>
              </View>
            )}
          </Each>
          <If when={requestHandled()}>
            <Text class="text-xs text-muted-foreground" testID="remote-thread-request-handled">
              This request was already handled, possibly on another device.
            </Text>
          </If>

          <If when={connect().phase === "idle"}>
            <View class="flex-row items-center gap-3">
              <Text class="flex-1 min-w-0 text-xs text-muted-foreground">
                {`To answer, connect this device to ${props.state.executionName}. Answers go only to ${props.state.executionName}.`}
              </Text>
              <UiButton size="sm" variant="primary" label="Connect to act" onPress={() => void connectToAct()} testID="remote-thread-connect" />
            </View>
          </If>
          <If when={connect().phase === "connecting"}>
            <View class="flex-row items-center gap-2" testID="remote-thread-connecting">
              <Spinner class="size-3.5 text-muted-foreground" accessibilityLabel="Connecting" />
              <Text class="text-xs text-muted-foreground">{`Connecting to ${props.state.executionName}…`}</Text>
            </View>
          </If>
          <ConnectOutcomeNotice
            phase={connect()}
            onRetry={() => void connectToAct()}
            onPairWithCode={props.onPairWithCode}
          />
        </View>
      </View>
    </View>
  );
}

function ConnectOutcomeNotice(props: {
  phase: ConnectPhase;
  onRetry: () => void;
  onPairWithCode: (prefill: LinkedPairingPrefill) => void;
}) {
  const outcome = computed(() => (props.phase.phase === "done" ? props.phase.outcome : null));
  const prefill = computed(() => {
    const current = outcome();
    return current !== null && current.type !== "revoked" ? current.prefill : null;
  });
  return (
    <If when={outcome()}>
      {(current) => (
        <View class="gap-2" testID={`remote-thread-connect-${current().type}`}>
          <View class="flex-row items-start gap-2">
            <UiIcon
              name={current().type === "unreachable" ? "globe" : current().type === "revoked" ? "unlink" : "lock"}
              class="mt-0.5 size-3.5 shrink-0 tint-muted-foreground"
            />
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-xs font-medium text-foreground">
                {current().type === "unreachable"
                  ? "Can't reach this host from this device"
                  : current().type === "revoked"
                    ? "Link no longer works"
                    : "Needs a pairing code"}
              </Text>
              <Text class="text-xs text-muted-foreground select-text">{current().message}</Text>
            </View>
          </View>
          <View class="flex-row justify-end gap-2">
            <If when={prefill()}>
              {(target) => (
                <UiButton
                  size="sm"
                  variant={current().type === "manual" ? "primary" : "secondary"}
                  label="Pair with code"
                  onPress={() => props.onPairWithCode(target())}
                  testID="remote-thread-pair-with-code"
                />
              )}
            </If>
            <If when={current().type !== "revoked"}>
              <UiButton
                size="sm"
                variant={current().type === "manual" ? "secondary" : "primary"}
                label="Try again"
                onPress={props.onRetry}
                testID="remote-thread-connect-retry"
              />
            </If>
          </View>
        </View>
      )}
    </If>
  );
}

