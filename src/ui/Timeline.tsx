import type { Accessor, ScrollEvent, ViewRef } from "nsh";
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Collapsible, TextView } from "nsh/base";

import type { TurnItem } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  formatClock,
  formatPayload,
  requestKindLabel,
  requestStatusMeta,
  toolStatusMeta,
} from "./logic";
import { UiBadge, UiButton } from "./primitives";

export interface TimelineProps {
  registry: ClientRegistry;
}

type UserMessageItem = Extract<TurnItem, { type: "user_message" }>;
type AssistantMessageItem = Extract<TurnItem, { type: "assistant_message" }>;
type ReasoningItem = Extract<TurnItem, { type: "reasoning" }>;
type ToolCallItem = Extract<TurnItem, { type: "tool_call" }>;
type RuntimeRequestItem = Extract<TurnItem, { type: "runtime_request" }>;
type ErrorItem = Extract<TurnItem, { type: "error" }>;
type SystemNoteItem = Extract<TurnItem, { type: "system_note" }>;

export function Timeline(props: TimelineProps) {
  const stickToBottom = signal(true);
  let bottomAnchor: ViewRef | undefined;
  let lastThreadId: string | null = null;

  const store = computed(() => props.registry.activeStore());
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const thread = computed(() => {
    const currentDetail = detail();
    if (currentDetail !== null) return currentDetail.thread;
    const activeThreadId = props.registry.activeThreadId();
    if (activeThreadId === null) return null;
    return store()?.threads().find((entry) => entry.id === activeThreadId) ?? null;
  });
  const items = computed(() => detail()?.items ?? []);

  effect(() => {
    const activeThreadId = props.registry.activeThreadId();
    if (activeThreadId !== lastThreadId) {
      lastThreadId = activeThreadId;
      stickToBottom.set(true);
    }
  });

  effect(() => {
    // Follow the latest output as it streams in while the reader rests at the bottom.
    const list = items();
    if (list.length > 0 && stickToBottom()) {
      bottomAnchor?.reveal({ vertical: "end", animated: false });
    }
  });

  const handleScroll = (event: ScrollEvent) => {
    const distanceFromBottom =
      event.contentSize.height - (event.offset.y + event.size.height);
    stickToBottom.set(distanceFromBottom <= 32);
  };

  const jumpToLatest = () => {
    stickToBottom.set(true);
    bottomAnchor?.reveal({ vertical: "end", animated: true });
  };

  return (
    <View class="flex-1 min-h-0 relative">
      <Scroll
        class="flex-1 min-h-0"
        contentClass="grow px-5 py-4"
        onScroll={handleScroll}
        scrollEventThrottle={60}
        testID="timeline-scroll"
      >
        <View class="w-full max-w-3xl self-center gap-4">
          <If when={thread()?.status === "interrupted"}>
            <View class="flex-row items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
              <UiBadge label="Interrupted" tone="warning" />
              <View class="flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  This run was interrupted
                </Text>
                <Text class="text-xs text-muted-foreground">
                  The previous response stopped before completion. Send a new message below to
                  continue this thread.
                </Text>
              </View>
            </View>
          </If>

          <If
            when={
              thread()?.status === "error" &&
              thread()?.lastError !== null &&
              (thread()?.lastError ?? "") !== ""
            }
          >
            <View class="flex-row items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5">
              <UiBadge label="Error" tone="danger" />
              <Text class="flex-1 text-sm text-red-800 dark:text-red-200 select-text">
                {thread()?.lastError}
              </Text>
            </View>
          </If>

          <If when={items().length === 0}>
            <View class="items-center gap-1 rounded-xl border border-dashed border-border px-4 py-10">
              <Text class="text-sm font-medium text-foreground">No messages yet</Text>
              <Text class="text-xs text-muted-foreground">
                Send a message below to start the conversation. Approvals and questions from
                child delegations also appear here inline.
              </Text>
            </View>
          </If>

          <Each of={items()} key={(item) => item.id}>
            {(item) => <TimelineItem item={item} />}
          </Each>

          <View ref={bottomAnchor} style={{ height: 1 }} />
        </View>
      </Scroll>

      <If when={!stickToBottom() && items().length > 0}>
        <View class="absolute bottom-3 right-4">
          <UiButton
            size="xs"
            variant="secondary"
            label="Jump to latest"
            onPress={jumpToLatest}
            testID="timeline-jump-latest"
          />
        </View>
      </If>
    </View>
  );
}

function TimelineItem(props: { item: Accessor<TurnItem> }) {
  return (
    <>
      <If when={props.item().type === "user_message"}>
        <UserMessageRow item={props.item as Accessor<UserMessageItem>} />
      </If>
      <If when={props.item().type === "assistant_message"}>
        <AssistantMessageRow item={props.item as Accessor<AssistantMessageItem>} />
      </If>
      <If when={props.item().type === "reasoning"}>
        <ReasoningRow item={props.item as Accessor<ReasoningItem>} />
      </If>
      <If when={props.item().type === "tool_call"}>
        <ToolCallRow item={props.item as Accessor<ToolCallItem>} />
      </If>
      <If when={props.item().type === "runtime_request"}>
        <RuntimeRequestRow item={props.item as Accessor<RuntimeRequestItem>} />
      </If>
      <If when={props.item().type === "error"}>
        <ErrorRow item={props.item as Accessor<ErrorItem>} />
      </If>
      <If when={props.item().type === "system_note"}>
        <SystemNoteRow item={props.item as Accessor<SystemNoteItem>} />
      </If>
    </>
  );
}

function UserMessageRow(props: { item: Accessor<UserMessageItem> }) {
  return (
    <View class="gap-1">
      <View class="flex-row items-center gap-2 px-1">
        <Text class="text-xs font-medium text-muted-foreground">
          {props.item().createdBy === "user"
            ? "You"
            : props.item().senderThreadId !== undefined
              ? "Delegated agent"
              : "Agent"}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatClock(props.item().createdAt)}
        </Text>
      </View>
      <View class="rounded-xl border border-border bg-muted/60 px-4 py-3" selectable>
        <Text class="text-sm leading-relaxed text-foreground">{props.item().text}</Text>
      </View>
    </View>
  );
}

function AssistantMessageRow(props: { item: Accessor<AssistantMessageItem> }) {
  const streaming = computed(() => props.item().streaming);
  return (
    <View class="gap-1">
      <View class="flex-row items-center gap-2 px-1">
        <Text class="text-xs font-medium text-muted-foreground">Assistant</Text>
        <If when={streaming()}>
          <Text class="text-xs text-sky-700 dark:text-sky-300">Streaming…</Text>
        </If>
        <If when={!streaming()}>
          <Text class="text-xs text-muted-foreground">
            {formatClock(props.item().updatedAt)}
          </Text>
        </If>
      </View>
      <View class="rounded-xl border border-border bg-card px-4 py-3">
        <TextView
          markdown={props.item().text}
          options={{ streaming: streaming(), preserveLineBreaks: true }}
          streamingCaret={
            streaming() ? <View class="ml-0.5 h-4 w-2 rounded-sm bg-primary" /> : undefined
          }
          selectable
          onLinkPress={() => undefined}
          class="text-sm text-foreground"
          classes={{
            paragraph: "text-sm leading-relaxed",
            codeBlock: "rounded-md border border-border bg-muted",
            code: "rounded bg-muted px-1 py-0.5 text-xs",
            heading1: "text-xl",
            heading2: "text-lg",
            heading3: "text-base",
          }}
        />
      </View>
    </View>
  );
}

function ReasoningRow(props: { item: Accessor<ReasoningItem> }) {
  const open = signal(props.item().streaming);
  const streaming = computed(() => props.item().streaming);
  return (
    <View class="rounded-lg border border-border/70 bg-muted/30">
      <Collapsible
        open={open()}
        reveal
        content={
          <View class="border-t border-border/60 px-3 py-2">
            <TextView
              markdown={props.item().text}
              options={{ streaming: streaming(), preserveLineBreaks: true }}
              selectable
              onLinkPress={() => undefined}
              class="text-xs text-muted-foreground"
              classes={{
                paragraph: "text-xs leading-relaxed",
                codeBlock: "rounded-md border border-border bg-muted",
                code: "rounded bg-muted px-1 py-0.5 text-xs",
              }}
            />
          </View>
        }
      >
        <View
          role="button"
          accessibilityState={{ expanded: open() }}
          onPress={() => open.update((value) => !value)}
          class="flex-row items-center gap-2 px-3 py-2 active:opacity-70"
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {streaming() ? "Thinking…" : "Thought process"}
          </Text>
          <Text class="flex-1 text-xs text-muted-foreground truncate">
            {streaming() ? "Receiving reasoning…" : "Review the model's reasoning"}
          </Text>
          <Text class="text-xs text-muted-foreground">{open() ? "Hide" : "Show"}</Text>
        </View>
      </Collapsible>
    </View>
  );
}

function ToolCallRow(props: { item: Accessor<ToolCallItem> }) {
  const open = signal(false);
  const status = computed(() => toolStatusMeta(props.item().status));
  const inputText = computed(() => formatPayload(props.item().input));
  const outputText = computed(() => formatPayload(props.item().output));
  const hasDetails = computed(
    () =>
      inputText().trim() !== "" ||
      outputText().trim() !== "" ||
      props.item().exitCode !== undefined,
  );
  const summary = computed(() => {
    const exitCode = props.item().exitCode;
    if (exitCode !== undefined) return `Exit code: ${exitCode}`;
    if (props.item().status === "inProgress") return "Running tool…";
    if (props.item().status === "pending") return "Waiting to start";
    return status().label;
  });

  return (
    <View class="rounded-lg border border-border bg-card">
      <Collapsible
        open={open()}
        reveal
        content={
          <View class="border-t border-border/60 gap-2 px-3 py-2">
            <If when={inputText().trim() !== ""}>
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">Arguments</Text>
                <View class="rounded-md border border-border bg-muted/50 p-2" selectable>
                  <Text class="text-xs font-mono text-foreground">{inputText()}</Text>
                </View>
              </View>
            </If>
            <If when={outputText().trim() !== ""}>
              <View class="gap-1">
                <Text class="text-xs font-medium text-muted-foreground">Output</Text>
                <View class="rounded-md border border-border bg-muted/50 p-2" selectable>
                  <Text class="text-xs font-mono text-foreground">{outputText()}</Text>
                </View>
              </View>
            </If>
            <If when={!hasDetails()}>
              <Text class="text-xs text-muted-foreground">
                This tool call has no arguments or output to show.
              </Text>
            </If>
          </View>
        }
      >
        <View
          role="button"
          accessibilityState={{ expanded: open() }}
          onPress={() => open.update((value) => !value)}
          class="flex-row items-center gap-2 px-3 py-2 active:opacity-70"
        >
          <Text class="text-xs font-semibold text-foreground">{props.item().toolName}</Text>
          <UiBadge label={status().label} tone={status().tone} />
          <Text class="flex-1 text-xs text-muted-foreground truncate">{summary()}</Text>
          <Text class="text-xs text-muted-foreground">{open() ? "Hide" : "Details"}</Text>
        </View>
      </Collapsible>
    </View>
  );
}

function RuntimeRequestRow(props: { item: Accessor<RuntimeRequestItem> }) {
  const status = computed(() => requestStatusMeta(props.item().status));
  const questions = computed(() => props.item().questions ?? []);

  return (
    <View
      class="gap-2 rounded-lg border px-3 py-2.5"
      classList={{
        "border-amber-500/40 bg-amber-500/10": props.item().status === "pending",
        "border-emerald-500/30 bg-emerald-500/10":
          props.item().status === "approved" || props.item().status === "answered",
        "border-red-500/30 bg-red-500/10": props.item().status === "denied",
        "border-border bg-muted/40": props.item().status === "cancelled",
      }}
    >
      <View class="flex-row items-center gap-2">
        <Text class="text-xs font-medium text-foreground">
          {requestKindLabel(props.item().kind)}
        </Text>
        <UiBadge label={status().label} tone={status().tone} />
        <Text class="flex-1 text-xs text-muted-foreground">
          {formatClock(props.item().createdAt)}
        </Text>
      </View>
      <If when={props.item().prompt}>
        {(prompt) => <Text class="text-sm text-foreground select-text">{prompt()}</Text>}
      </If>
      <If when={props.item().reason}>
        {(reason) => <Text class="text-xs text-muted-foreground select-text">{reason()}</Text>}
      </If>
      <Each of={questions()} key={(question) => question.id}>
        {(question) => (
          <View class="gap-1 rounded-md border border-border bg-background/70 px-2.5 py-2">
            <Text class="text-xs font-medium text-muted-foreground">
              {question().header}
            </Text>
            <Text class="text-sm text-foreground select-text">{question().question}</Text>
            <If when={question().options.length > 0}>
              <View class="gap-1">
                <Each of={question().options} key={(option) => option.value ?? option.label}>
                  {(option) => (
                    <Text class="text-xs text-muted-foreground">
                      {option().description !== ""
                        ? `${option().label} — ${option().description}`
                        : option().label}
                    </Text>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </Each>
      <If when={props.item().decision !== undefined}>
        <Text class="text-xs text-muted-foreground">{`Decision: ${props.item().decision}`}</Text>
      </If>
      <If when={props.item().answers !== undefined}>
        <View class="gap-1">
          <Text class="text-xs font-medium text-muted-foreground">Answer</Text>
          <Text class="text-xs font-mono text-foreground select-text">
            {formatPayload(props.item().answers)}
          </Text>
        </View>
      </If>
    </View>
  );
}

function ErrorRow(props: { item: Accessor<ErrorItem> }) {
  return (
    <View
      class="gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5"
      role="alert"
    >
      <View class="flex-row items-center gap-2">
        <UiBadge label="Error" tone="danger" />
        <If when={props.item().code}>
          {(code) => <Text class="text-xs text-muted-foreground">{code()}</Text>}
        </If>
        <Text class="flex-1 text-xs text-muted-foreground">
          {formatClock(props.item().createdAt)}
        </Text>
      </View>
      <Text class="text-sm text-red-800 dark:text-red-200 select-text">
        {props.item().message}
      </Text>
      <If when={props.item().retryable}>
        <Text class="text-xs text-muted-foreground">This failure may be retryable.</Text>
      </If>
    </View>
  );
}

function SystemNoteRow(props: { item: Accessor<SystemNoteItem> }) {
  return (
    <View
      class="rounded-md border px-3 py-2"
      classList={{
        "border-border bg-muted/40": props.item().level === "info",
        "border-amber-500/30 bg-amber-500/10": props.item().level === "warning",
        "border-red-500/30 bg-red-500/10": props.item().level === "error",
      }}
    >
      <Text class="text-xs font-medium text-muted-foreground">
        {props.item().level === "info"
          ? "Note"
          : props.item().level === "warning"
            ? "Warning"
            : "System error"}
        {` · ${formatClock(props.item().createdAt)}`}
      </Text>
      <Text class="text-sm text-foreground select-text">{props.item().message}</Text>
    </View>
  );
}
