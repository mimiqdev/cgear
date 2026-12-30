import type { Accessor, InputRef, ScrollRef, Signal, ViewRef } from "nsh";
import {
  cleanup,
  computed,
  effect,
  keymap,
  platform,
  Scroll,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Input,
  Kbd,
  Separator,
  Spinner,
} from "nsh-shadcn";

import type {
  ApprovalDecision,
  DelegatedTaskRecord,
  EnvironmentId,
  RuntimeMode,
  RuntimeRequest,
  ThreadDetail,
  ThreadId,
  TopicAskApprovalDecision,
  TurnItem,
  UserInputQuestion,
} from "../contracts";
import { CommandRejectedError, RpcHttpError, type ClientRegistry } from "../runtime";
import { resolveApprovalPresentation } from "./approvalPresentation";
import { statusMarkStyle } from "./cgearTheme";
import { UiIcon, UiIconButton, HoverView, HoverButton, HoverDropdownMenuTrigger } from "./icons";
import {
  attentionNotice,
  attentionViewKey,
  dispatchResummarize,
  formatAttentionKindLabel,
  holdsBackThreadRequests,
  nextAttentionItem,
  reconcileAttentionFocus,
  resummarizeAction,
  stepAttentionFocus,
  type AttentionFocusState,
  type AttentionKey,
  type AttentionView,
  type ScopedAttentionItem,
} from "./needsYouLogic";
import { SecretRequestCard } from "./SecretRequestCard";
import { extractPendingSecretRequests } from "./secretRequest";
import {
  describeError,
  isQuestionRequest,
  requestKindLabel,
  requestStatusMeta,
  runtimeModeAllowed,
  runtimeModeLabel,
} from "./logic";
import { UiBadge } from "./primitives";

const SHADCN_INPUT_CLASS =
  "w-full min-w-0 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30";

/** High-contrast monochrome primary action consistent across Clean & C-Gear themes in Dark & Light modes. */
const MONOCHROME_PRIMARY_BUTTON_CLASS =
  "border border-transparent bg-foreground text-background shadow-xs hover:bg-foreground/90 active:opacity-85 disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none disabled:opacity-100";

const SUBTLE_OUTLINE_BUTTON_CLASS =
  "border-border/80 bg-transparent text-foreground shadow-none hover:bg-accent/70 dark:bg-transparent dark:hover:bg-accent/60";

interface MergedTopicAttention {
  readonly index: number;
  readonly total: number;
  readonly stale: boolean;
  readonly isCrossThread: boolean;
  readonly threadTitle: string | null;
  readonly onStep: (delta: -1 | 1) => void;
  readonly onOpenContext: () => void;
}

interface CardEntry {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadName: string;
  readonly request: RuntimeRequest;
  readonly isChild: boolean;
  readonly taskId?: string;
}

// Codex emits only sanitized field and approval metadata in RuntimeRequest.input.
function mcpForm(request: RuntimeRequest) {
  const input = request.input;
  if (!input || typeof input !== "object" || !("serverName" in input) ||
      typeof input.serverName !== "string" || !("mode" in input) ||
      !["form", "openai/form", "openaiForm"].includes(String(input.mode))) return null;
  const options = new Map<string, string>();
  const fields = new Map<string, { required: boolean; min: number; max: number }>();
  if ("options" in input && Array.isArray(input.options)) {
    for (const item of input.options) {
      if (typeof item?.decision === "string" && typeof item.label === "string") {
        options.set(item.decision, item.label);
      }
    }
  }
  if ("fields" in input && Array.isArray(input.fields)) {
    for (const field of input.fields) {
      if (typeof field?.key !== "string") continue;
      fields.set(field.key, {
        required: field.required !== false,
        min: typeof field.minItems === "number" ? field.minItems : 0,
        max: typeof field.maxItems === "number" ? field.maxItems : Infinity,
      });
    }
  }
  return { options, fields };
}

interface QuestionDraft {
  readonly selected: string[];
  readonly custom: string;
}

interface QuestionDraftState {
  readonly answers: Record<string, QuestionDraft>;
  readonly step: number;
  readonly collapsedQuestionId: string | null;
}

const AUTO_ADVANCE_DELAY_MS = 200;

type PendingAttempt =
  | {
      readonly kind: "approval";
      readonly decision: ApprovalDecision;
      readonly feedback?: string;
      readonly payloadKey: string;
    }
  | {
      readonly kind: "answers";
      readonly answers: Record<string, unknown>;
      readonly payloadKey: string | null;
      readonly containsSecret?: boolean;
    };

interface RequestAttemptState {
  inFlight: boolean;
  awaitingSync: boolean;
  stale: boolean;
  error: string | null;
  retryable: boolean;
  lastAttempt: PendingAttempt | null;
  pendingCommandId: string | null;
  pendingPayloadKey: string | null;
  deliveryFailureAtOnAccept: string | null;
}

interface ApprovalTracker {
  readonly revision: Signal<number>;
  readonly focusedCardKey: Signal<string | null>;
  readonly entries: Map<string, RequestAttemptState>;
  readonly questionDrafts: Map<string, QuestionDraftState>;
}

const approvalTrackers = new WeakMap<ClientRegistry, ApprovalTracker>();

function getApprovalTracker(registry: ClientRegistry): ApprovalTracker {
  let tracker = approvalTrackers.get(registry);
  if (tracker === undefined) {
    tracker = {
      revision: signal(0),
      focusedCardKey: signal(null),
      entries: new Map(),
      questionDrafts: new Map(),
    };
    approvalTrackers.set(registry, tracker);
  }
  return tracker;
}

function requestTargetKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: string,
): string {
  return JSON.stringify([environmentId, threadId, requestId]);
}

function parseRequestTargetKey(
  key: string,
): { environmentId: EnvironmentId; threadId: ThreadId; requestId: string } | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string"
    ) {
      return {
        environmentId: parsed[0],
        threadId: parsed[1],
        requestId: parsed[2],
      };
    }
  } catch {
    // Ignore malformed key.
  }
  return null;
}

function emptyQuestionDraftState(): QuestionDraftState {
  return {
    answers: {},
    step: 0,
    collapsedQuestionId: null,
  };
}

function updateQuestionDraftState(
  tracker: ApprovalTracker,
  key: string,
  mutate: (state: QuestionDraftState) => QuestionDraftState,
): QuestionDraftState {
  const prev = tracker.questionDrafts.get(key) ?? emptyQuestionDraftState();
  const next = mutate(prev);
  tracker.questionDrafts.set(key, next);
  tracker.revision.update((value) => value + 1);
  return next;
}

function deleteQuestionDraftState(tracker: ApprovalTracker, key: string): void {
  if (tracker.questionDrafts.delete(key)) {
    tracker.revision.update((value) => value + 1);
  }
}

function isBlockedByOverlay(): boolean {
  const doc = (
    globalThis as unknown as {
      document?: {
        activeElement?: { closest?: (selector: string) => unknown } | null;
        querySelector?: (selector: string) => unknown;
      };
    }
  ).document;
  if (doc === undefined) return false;
  if (
    doc.activeElement?.closest?.(
      '[role="dialog"], [aria-modal="true"], [role="menu"], [role="combobox"], [data-slot$="popup"]',
    )
  ) {
    return true;
  }
  if (doc.querySelector?.('[role="dialog"], [aria-modal="true"], [role="menu"]')) {
    return true;
  }
  return false;
}

function emptyAttemptState(): RequestAttemptState {
  return {
    inFlight: false,
    awaitingSync: false,
    stale: false,
    error: null,
    retryable: false,
    lastAttempt: null,
    pendingCommandId: null,
    pendingPayloadKey: null,
    deliveryFailureAtOnAccept: null,
  };
}

function updateAttemptState(
  tracker: ApprovalTracker,
  key: string,
  mutate: (state: RequestAttemptState) => void,
): RequestAttemptState {
  const prev = tracker.entries.get(key);
  const next: RequestAttemptState = prev === undefined ? emptyAttemptState() : { ...prev };
  mutate(next);
  tracker.entries.set(key, next);
  tracker.revision.update((value) => value + 1);
  return next;
}

function deleteAttemptState(tracker: ApprovalTracker, key: string): void {
  if (tracker.entries.delete(key)) {
    tracker.revision.update((value) => value + 1);
  }
}

function deliveryFailureItemId(requestId: string): string {
  return `turn-item:runtime-request-delivery-failure:${requestId}`;
}

function findDeliveryFailureItem(
  detail: ThreadDetail | null,
  requestId: string,
): Extract<TurnItem, { type: "error" }> | null {
  if (detail === null) return null;
  const targetId = deliveryFailureItemId(requestId);
  for (let idx = detail.items.length - 1; idx >= 0; idx -= 1) {
    const item = detail.items[idx];
    if (item !== undefined && item.type === "error" && item.id === targetId) {
      return item;
    }
  }
  return null;
}

function isTerminalRequestRejectionMessage(message: string): boolean {
  return /already resolved|not found|does not belong to thread/i.test(message);
}

function isPermissionRejectionMessage(message: string): boolean {
  return /full-access|exceeds caller ceiling|fenced link origin|forbidden|unauthorized|revoked/i.test(
    message,
  );
}

function classifyDispatchFailure(error: unknown): {
  message: string;
  keepCommandId: boolean;
  retryable: boolean;
  stale: boolean;
} {
  if (error instanceof CommandRejectedError) {
    const message = error.message;
    const stale = isTerminalRequestRejectionMessage(message);
    if (error.receipt !== null) {
      return {
        message,
        keepCommandId: false,
        retryable:
          !stale &&
          error.rpcError?.retryable !== false &&
          !isPermissionRejectionMessage(message),
        stale,
      };
    }
    const code = (error.rpcError?.code ?? "").toLowerCase();
    const definitive =
      error.rpcError?.retryable === false ||
      code === "forbidden" ||
      code === "unauthorized" ||
      code === "session_revoked" ||
      code === "command_id_conflict" ||
      isPermissionRejectionMessage(message);
    return {
      message,
      keepCommandId: !definitive && !stale,
      retryable: !stale && !definitive,
      stale,
    };
  }
  if (error instanceof RpcHttpError) {
    const message = error.message;
    const stale = isTerminalRequestRejectionMessage(message);
    const isClientError =
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429;
    const isUncertain =
      error.status >= 500 || error.status === 408 || error.status === 429;
    if (stale) {
      return { message, keepCommandId: false, retryable: false, stale: true };
    }
    if (isClientError) {
      return {
        message,
        keepCommandId: false,
        retryable: error.rpcError?.retryable === true && !isPermissionRejectionMessage(message),
        stale: false,
      };
    }
    if (isUncertain) {
      const retryable = error.rpcError?.retryable !== false;
      return {
        message,
        keepCommandId: retryable,
        retryable,
        stale: false,
      };
    }
    return { message, keepCommandId: true, retryable: true, stale: false };
  }
  const message = describeError(error);
  const stale = isTerminalRequestRejectionMessage(message);
  return {
    message,
    keepCommandId: !stale && !isPermissionRejectionMessage(message),
    retryable: !stale && !isPermissionRejectionMessage(message),
    stale,
  };
}

function classifyRejectedReceipt(errorText: string | undefined): {
  message: string;
  keepCommandId: boolean;
  retryable: boolean;
  stale: boolean;
} {
  const message = errorText ?? "The server rejected the command.";
  const stale = isTerminalRequestRejectionMessage(message);
  return {
    message,
    keepCommandId: false,
    retryable: !stale && !isPermissionRejectionMessage(message),
    stale,
  };
}

function approvalPayloadKey(decision: ApprovalDecision, feedback: string | undefined): string {
  return JSON.stringify(["approval", decision, feedback ?? ""]);
}

function answersPayloadKey(answers: Record<string, unknown>): string {
  return JSON.stringify(["answers", answers]);
}

interface RequestErrorRowProps {
  message: Accessor<string>;
  tone: "error" | "warning";
  testID: string;
  retryTestID?: string;
  canRetry?: Accessor<boolean>;
  onRetry?: () => void;
  retryDisabled?: Accessor<boolean>;
}

function RequestErrorRow(props: RequestErrorRowProps) {
  return (
    <Alert
      variant={props.tone === "error" ? "destructive" : "default"}
      testID={props.testID}
      class="flex flex-row items-center gap-2 rounded-lg px-2.5 py-1.5"
      classList={{
        "border-red-500/30 bg-red-500/10 text-red-700 dark:border-red-400/30 dark:text-red-300":
          props.tone === "error",
        "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300":
          props.tone === "warning",
      }}
    >
      <UiIcon
        name={props.tone === "error" ? "alertCircle" : "alertTriangle"}
        class="size-4 shrink-0 text-current"
      />
      <AlertDescription
        description={props.message()}
        class="flex-1 min-w-0 text-xs leading-relaxed select-text"
        classList={{
          "text-red-700 dark:text-red-300": props.tone === "error",
          "text-amber-800 dark:text-amber-300": props.tone === "warning",
        }}
      />
      <If when={props.onRetry !== undefined && props.retryTestID !== undefined && props.canRetry?.() === true}>
        <Button
          size="xs"
          variant="outline"
          label="Retry"
          disabled={props.retryDisabled?.() === true}
          onPress={() => props.onRetry?.()}
          testID={props.retryTestID}
          class="h-6 shrink-0 px-2 text-xs"
        />
      </If>
    </Alert>
  );
}

export interface ApprovalBarProps {
  registry: ClientRegistry;
  threadId?: ThreadId | null;
  attentionFocus?: Accessor<AttentionFocusState>;
  attentionView?: Accessor<AttentionView | null>;
  onSelectAttentionItem?: (entry: ScopedAttentionItem) => void;
  onReturnToLead?: () => void;
  onDismissAttentionNotice?: () => void;
}

export function ApprovalBar(props: ApprovalBarProps) {
  const tracker = getApprovalTracker(props.registry);

  const activeEnvId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => {
    const envId = activeEnvId();
    return envId !== null ? props.registry.getStore(envId) : null;
  });
  const detail = computed(() =>
    props.threadId !== undefined
      ? props.threadId !== null
        ? (store()?.getThreadDetail(props.threadId) ?? null)
        : null
      : (store()?.activeThreadDetail() ?? null),
  );
  const currentEntries = computed<CardEntry[]>(() => {
    const envId = activeEnvId();
    const currentDetail = detail();
    if (envId === null || currentDetail === null) return [];
    const threadId = currentDetail.thread.id;
    const threadName = currentDetail.thread.title || "Current thread";
    return currentDetail.pendingRequests.map((request) => ({
      key: requestTargetKey(envId, threadId, request.id),
      environmentId: envId,
      threadId,
      threadName,
      request,
      isChild: false,
    }));
  });
  const childAttention = computed<DelegatedTaskRecord[]>(() => {
    const currentDetail = detail();
    if (currentDetail === null) return [];
    return currentDetail.delegatedTasks.filter(
      (task) => task.hasPendingApproval || task.hasPendingQuestion,
    );
  });
  const childAttentionKey = computed(() =>
    childAttention()
      .map(
        (task) =>
          `${task.taskId}:${task.childThreadId}:${task.hasPendingApproval ? "a" : ""}${
            task.hasPendingQuestion ? "q" : ""
          }`,
      )
      .sort()
      .join("|"),
  );
  const childEntries = computed<CardEntry[]>(() => {
    const envId = activeEnvId();
    const environmentStore = store();
    if (envId === null || environmentStore === null) return [];
    const entries: CardEntry[] = [];
    for (const task of childAttention()) {
      const childDetail = environmentStore.getThreadDetail(task.childThreadId);
      if (childDetail === null) continue;
      for (const request of childDetail.pendingRequests) {
        entries.push({
          key: `${envId}\0child\0${task.taskId}\0${task.childThreadId}\0${request.id}`,
          environmentId: envId,
          threadId: task.childThreadId,
          threadName: task.title,
          request,
          isChild: true,
          taskId: task.taskId,
        });
      }
    }
    return entries;
  });
  const unloadedChildTasks = computed<DelegatedTaskRecord[]>(() => {
    const environmentStore = store();
    if (environmentStore === null) return [];
    return childAttention().filter(
      (task) => environmentStore.getThreadDetail(task.childThreadId) === null,
    );
  });
  const pendingSecretRequests = computed(() => {
    const currentDetail = detail();
    if (currentDetail === null) return [];
    return extractPendingSecretRequests(currentDetail.items);
  });
  const activeTopicCtx = computed(() =>
    props.threadId === undefined ? props.registry.getActiveTopicContext() : null,
  );
  const topicAttentionView = computed(() =>
    props.threadId === undefined ? (props.attentionView?.() ?? null) : null,
  );
  const topicAttentionState = computed(() => props.attentionFocus?.() ?? null);
  const topicAttentionItems = computed<readonly ScopedAttentionItem[]>(
    () => topicAttentionView()?.items ?? [],
  );
  const topicAttentionFocus = computed(() => {
    const view = topicAttentionView();
    const state = topicAttentionState();
    const current = view !== null && state?.viewKey === attentionViewKey(view);
    return reconcileAttentionFocus(
      topicAttentionItems(),
      current ? (state?.anchor?.key ?? null) : null,
    );
  });
  const showTopicSwitcher = computed(() => topicAttentionFocus().focused !== null);
  const holdsBackRequests = computed(() => {
    const state = topicAttentionState();
    return state !== null && holdsBackThreadRequests(state, topicAttentionView());
  });
  const notice = computed(() => {
    const state = topicAttentionState();
    return state === null ? null : attentionNotice(state, topicAttentionView());
  });
  function openNextRequest(): void {
    const next = nextAttentionItem(topicAttentionItems(), topicAttentionState()?.anchor ?? null);
    if (next !== null) {
      props.onSelectAttentionItem?.(next);
    } else {
      // Only the thread itself reports the successor so far: reveal its cards.
      props.onDismissAttentionNotice?.();
    }
  }
  const resumingTopicFromBar = signal(false);
  async function handleResumeTopicFromBar(): Promise<void> {
    const ctx = activeTopicCtx();
    if (ctx === null || resumingTopicFromBar()) return;
    resumingTopicFromBar.set(true);
    try {
      await props.registry.dispatchCommand(ctx.environmentId, {
        type: "topicUpdate",
        commandId: `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        topicId: ctx.topic.id,
        expectedRevision: ctx.topic.revision,
        automationPaused: false,
      });
    } finally {
      resumingTopicFromBar.set(false);
    }
  }
  const resummarizingFromBar = signal(false);
  // Keyed to the item so the reason never carries over to another card.
  const resummarizeError = signal<{ key: AttentionKey; message: string } | null>(null);
  const focusedResummarize = computed(() => {
    const focused = topicAttentionFocus().focused;
    return focused === null ? null : resummarizeAction(focused);
  });
  async function handleResummarizeFromBar(): Promise<void> {
    const focused = topicAttentionFocus().focused;
    if (focused === null || resummarizingFromBar()) return;
    resummarizingFromBar.set(true);
    resummarizeError.set(null);
    const message = await dispatchResummarize(
      (environmentId, command) => props.registry.dispatchCommand(environmentId, command),
      focused,
      (environmentId) => props.registry.refreshShell(environmentId),
    );
    resummarizeError.set(message === null ? null : { key: focused.key, message });
    resummarizingFromBar.set(false);
  }
  const answeringAskFromBar = signal(false);
  async function handleTopicAskFromBar(decision: TopicAskApprovalDecision): Promise<void> {
    const focused = topicAttentionFocus().focused;
    const ask = focused?.item.topicAsk;
    if (!focused || !ask || answeringAskFromBar()) return;
    answeringAskFromBar.set(true);
    resummarizeError.set(null);
    try {
      await props.registry.respondTopicAskApproval(
        focused.environmentId,
        ask.sourceTopicId,
        ask.askId,
        decision,
      );
    } catch (err) {
      resummarizeError.set({
        key: focused.key,
        message: describeError(err),
      });
    } finally {
      answeringAskFromBar.set(false);
    }
  }
  // Subscribe to delegated child threads that report pending requests.
  effect(() => {
    const environmentId = activeEnvId();
    const key = childAttentionKey();
    if (environmentId === null || key === "") return;
    const connection = props.registry.getConnection(environmentId);
    const wanted = new Set<string>();
    for (const task of untracked(() => childAttention())) {
      wanted.add(task.childThreadId);
    }
    for (const childThreadId of wanted) {
      connection?.supervisor.subscribeThread(childThreadId);
    }
    return () => {
      for (const childThreadId of wanted) {
        // Never unsubscribe a thread that just became the active main canvas thread.
        if (
          props.registry.activeEnvironmentId() === environmentId &&
          props.registry.activeThreadId() === childThreadId
        ) {
          continue;
        }
        connection?.supervisor.unsubscribeThread(childThreadId);
      }
    };
  });

  // Prune resolved non-in-flight attempt and question-draft state for loaded threads
  // so resolved requests discard drafts while other threads/environments retain theirs.
  effect(() => {
    const envId = activeEnvId();
    const currentDetail = detail();
    const mainEntries = currentEntries();
    const delegatedEntries = childEntries();
    const environmentStore = store();
    if (envId === null || currentDetail === null || environmentStore === null) return;

    const trackedThreads = new Set<ThreadId>([currentDetail.thread.id]);
    for (const task of childAttention()) {
      if (environmentStore.getThreadDetail(task.childThreadId) !== null) {
        trackedThreads.add(task.childThreadId);
      }
    }
    const activePendingKeys = new Set<string>();
    for (const entry of mainEntries) {
      if (entry.request.status === "pending") activePendingKeys.add(entry.key);
    }
    for (const entry of delegatedEntries) {
      if (entry.request.status === "pending") {
        activePendingKeys.add(requestTargetKey(entry.environmentId, entry.threadId, entry.request.id));
      }
    }

    untracked(() => {
      const shouldPrune = (key: string): boolean => {
        const parsed = parseRequestTargetKey(key);
        if (parsed === null || parsed.environmentId !== envId) return false;
        if (tracker.entries.get(key)?.inFlight) return false;
        if (trackedThreads.has(parsed.threadId)) {
          return !activePendingKeys.has(key);
        }
        const loaded = environmentStore.getThreadDetail(parsed.threadId);
        if (loaded === null) return false;
        const live = loaded.pendingRequests.find((entry) => entry.id === parsed.requestId);
        return live === undefined || live.status !== "pending";
      };

      const attemptKeysToDelete: string[] = [];
      for (const key of tracker.entries.keys()) {
        if (shouldPrune(key)) attemptKeysToDelete.push(key);
      }
      for (const key of attemptKeysToDelete) {
        deleteAttemptState(tracker, key);
      }

      const draftKeysToDelete: string[] = [];
      for (const key of tracker.questionDrafts.keys()) {
        if (shouldPrune(key)) draftKeysToDelete.push(key);
      }
      for (const key of draftKeysToDelete) {
        deleteQuestionDraftState(tracker, key);
      }

      const focusedKey = tracker.focusedCardKey();
      if (focusedKey !== null && shouldPrune(focusedKey)) {
        tracker.focusedCardKey.set(null);
      }
    });
  });

  const themeStyle = computed(() => props.registry.themeStyle());
  const stepFocusedAttention = (delta: -1 | 1): void => {
    const next = stepAttentionFocus(
      topicAttentionItems(),
      topicAttentionFocus().focusedKey,
      delta,
    );
    if (next.focused !== null) {
      props.onSelectAttentionItem?.(next.focused);
    }
  };

  // When the Topic attention switcher is anchored on a specific item in the currently
  // displayed thread, scope visible cards and shortcut ownership to that exact item.
  const anchoredSameThreadItem = computed(() => {
    if (!showTopicSwitcher()) return null;
    const focused = topicAttentionFocus().focused;
    const currentDetail = detail();
    if (focused === null || currentDetail === null) return null;
    if (focused.item.threadId !== currentDetail.thread.id) return null;
    return focused.item;
  });
  const visibleCurrentEntries = computed<CardEntry[]>(() => {
    const anchored = anchoredSameThreadItem();
    const all = currentEntries();
    if (holdsBackRequests()) return [];
    if (anchored === null) return all;
    if (anchored.requestKind === "secret_request") return [];
    // Never fall back to unrelated cards during the transient window between
    // thread requestUpdated and shell attentionUpdated; wait for attention reconciliation.
    return all.filter((entry) => entry.request.id === anchored.requestId);
  });
  const visibleChildEntries = computed<CardEntry[]>(() => {
    if (holdsBackRequests()) return [];
    const all = childEntries();
    if (!showTopicSwitcher()) return all;
    const focused = topicAttentionFocus().focused;
    if (focused === null) return [];
    if (focused.item.threadId === detail()?.thread.id) return [];
    return all.filter(
      (entry) =>
        entry.threadId === focused.item.threadId &&
        entry.request.id === focused.item.requestId,
    );
  });
  const visiblePendingSecretRequests = computed(() => {
    const anchored = anchoredSameThreadItem();
    const all = pendingSecretRequests();
    if (holdsBackRequests()) return [];
    if (anchored === null) return all;
    if (anchored.requestKind !== "secret_request") return [];
    return all.filter((item) => item.requestId === anchored.requestId);
  });
  const mergedTopicAttentionKey = computed<string | null>(() => {
    if (!showTopicSwitcher()) return null;
    const focused = topicAttentionFocus().focused;
    if (focused === null) return null;
    if (
      focused.item.requestKind === "automation_paused" ||
      focused.item.requestKind === "summary_interrupted" ||
      focused.item.requestKind === "secret_request" ||
      focused.item.requestKind === "topic_ask_approval"
    ) {
      return null;
    }
    const matchCurrent = visibleCurrentEntries().find(
      (entry) =>
        entry.threadId === focused.item.threadId &&
        entry.request.id === focused.item.requestId,
    );
    if (matchCurrent !== undefined) {
      return requestTargetKey(
        matchCurrent.environmentId,
        matchCurrent.threadId,
        matchCurrent.request.id,
      );
    }
    const matchChild = visibleChildEntries().find(
      (entry) =>
        entry.threadId === focused.item.threadId &&
        entry.request.id === focused.item.requestId,
    );
    if (matchChild !== undefined) {
      return requestTargetKey(
        matchChild.environmentId,
        matchChild.threadId,
        matchChild.request.id,
      );
    }
    return null;
  });
  const showStandaloneTopicSwitcher = computed(
    () => showTopicSwitcher() && mergedTopicAttentionKey() === null,
  );
  const visibleUnloadedChildTasks = computed<DelegatedTaskRecord[]>(() => {
    if (holdsBackRequests()) return [];
    const all = unloadedChildTasks();
    if (!showTopicSwitcher()) return all;
    if (mergedTopicAttentionKey() !== null) return [];
    const focusedThreadId = topicAttentionFocus().focused?.item.threadId;
    return all.filter((task) => task.childThreadId !== focusedThreadId);
  });
  const hasAny = computed(
    () =>
      showTopicSwitcher() ||
      notice() !== null ||
      visibleCurrentEntries().length > 0 ||
      visibleChildEntries().length > 0 ||
      visibleUnloadedChildTasks().length > 0 ||
      visiblePendingSecretRequests().length > 0,
  );
  const mergedTopicAttentionFor = (entry: CardEntry): MergedTopicAttention | null => {
    const key = requestTargetKey(entry.environmentId, entry.threadId, entry.request.id);
    if (mergedTopicAttentionKey() !== key) return null;
    const focus = topicAttentionFocus();
    const focused = focus.focused;
    if (focused === null) return null;
    return {
      index: focus.focusedIndex,
      total: topicAttentionItems().length,
      stale: focused.stale === true,
      isCrossThread: focused.item.threadId !== detail()?.thread.id,
      threadTitle: focused.threadTitle ?? null,
      onStep: stepFocusedAttention,
      onOpenContext: () => props.onSelectAttentionItem?.(focused),
    };
  };

  const activeShortcutCardKey = computed<string | null>(() => {
    const anchored = anchoredSameThreadItem();
    const envId = activeEnvId();
    if (anchored !== null && envId !== null) {
      if (anchored.requestKind === "secret_request") return null;
      const anchoredKey = requestTargetKey(envId, anchored.threadId, anchored.requestId);
      const matchingMain = visibleCurrentEntries().find(
        (entry) =>
          entry.key === anchoredKey &&
          isQuestionRequest(entry.request) &&
          entry.request.status === "pending" &&
          (entry.request.questions?.length ?? 0) > 0,
      );
      return matchingMain !== undefined ? anchoredKey : null;
    }
    const candidates: string[] = [];
    for (const entry of visibleCurrentEntries()) {
      if (
        isQuestionRequest(entry.request) &&
        entry.request.status === "pending" &&
        (entry.request.questions?.length ?? 0) > 0
      ) {
        candidates.push(entry.key);
      }
    }
    for (const entry of visibleChildEntries()) {
      if (
        isQuestionRequest(entry.request) &&
        entry.request.status === "pending" &&
        (entry.request.questions?.length ?? 0) > 0
      ) {
        candidates.push(
          requestTargetKey(entry.environmentId, entry.threadId, entry.request.id),
        );
      }
    }
    if (candidates.length === 0) return null;
    const focused = tracker.focusedCardKey();
    if (focused !== null && candidates.includes(focused)) return focused;
    // After the presented request vanishes, digits must not move to another card by themselves.
    const anchorKey = topicAttentionState()?.anchor?.key;
    if (
      anchorKey !== undefined &&
      !topicAttentionItems().some((item) => item.key === anchorKey) &&
      topicAttentionView()?.resolvedHere.has(anchorKey) !== true
    ) {
      return null;
    }
    return candidates[0] ?? null;
  });

  const isMainTargetValid = (environmentId: EnvironmentId, threadId: ThreadId): boolean => {
    if (props.registry.activeEnvironmentId() !== environmentId) return false;
    const currentDetail = detail();
    return currentDetail !== null && currentDetail.thread.id === threadId;
  };

  const isChildTargetValid = (
    environmentId: EnvironmentId,
    taskId: string,
    childThreadId: ThreadId,
  ): boolean => {
    if (props.registry.activeEnvironmentId() !== environmentId) return false;
    return childAttention().some(
      (task) => task.taskId === taskId && task.childThreadId === childThreadId,
    );
  };

  return (
    <If when={hasAny()}>
      <View class="min-w-0 shrink-0 bg-background px-4 pt-2 pb-1">
        <View class="w-full min-w-0 self-center gap-1.5" style={{ maxWidth: 736 }}>
          <If when={showStandaloneTopicSwitcher()}>
            <View
              testID="approval-topic-switcher"
              class="min-w-0 flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1.5 rounded-xl border border-border/75 bg-card px-3 py-2 shadow-xs"
            >
              <View
                testID="approval-topic-switcher-left"
                class="flex-1 min-w-[176px] flex-row items-center gap-1.5"
              >
                <View
                  class="size-2 shrink-0 rounded-full"
                  classList={{
                    "bg-amber-500": topicAttentionFocus().focused?.stale !== true,
                    "bg-muted-foreground/50": topicAttentionFocus().focused?.stale === true,
                  }}
                  style={statusMarkStyle(themeStyle(), 8)}
                />
                <Text
                  testID="approval-topic-switcher-kind"
                  class="shrink-0 text-xs font-semibold text-foreground"
                >
                  {topicAttentionFocus().focused !== null
                    ? formatAttentionKindLabel(topicAttentionFocus().focused!.item.requestKind)
                    : "Needs You"}
                </Text>
                <Text class="shrink-0 text-xs text-muted-foreground/60">·</Text>
                <Text
                  testID="approval-topic-switcher-title"
                  class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
                >
                  {topicAttentionFocus().focused?.item.requestKind === "topic_ask_approval" &&
                  topicAttentionFocus().focused?.item.topicAsk !== undefined
                    ? `${topicAttentionFocus().focused!.item.topicAsk!.sourceTopicTitle} → ${topicAttentionFocus().focused!.item.topicAsk!.targetTopicTitle}`
                    : topicAttentionFocus().focused?.threadTitle ??
                      topicAttentionFocus().focused?.item.title ??
                      "Topic attention"}
                </Text>
                <If when={topicAttentionFocus().focused?.stale === true}>
                  <View class="shrink-0 rounded border border-border/70 bg-muted/50 px-1.5 py-0.5">
                    <Text class="text-[10px] font-medium leading-none text-muted-foreground">
                      Stale
                    </Text>
                  </View>
                </If>
              </View>
              <View
                testID="approval-topic-switcher-actions"
                class="shrink-0 flex-row items-center gap-1"
              >
                <If
                  when={
                    topicAttentionFocus().focused?.item.requestKind === "automation_paused" &&
                    topicAttentionFocus().focused?.stale !== true
                  }
                >
                  <Button
                    variant="default"
                    size="xs"
                    label="Resume"
                    disabled={resumingTopicFromBar()}
                    testID="approval-bar-resume-topic"
                    class={`h-6 px-2.5 text-[11px] font-medium ${MONOCHROME_PRIMARY_BUTTON_CLASS}`}
                    onPress={() => void handleResumeTopicFromBar()}
                  />
                </If>
                <If when={focusedResummarize() !== null}>
                  <Button
                    variant="default"
                    size="xs"
                    label={focusedResummarize()?.label ?? ""}
                    disabled={focusedResummarize()?.disabled === true || resummarizingFromBar()}
                    testID="approval-bar-resummarize"
                    class={`h-6 px-2.5 text-[11px] font-medium ${MONOCHROME_PRIMARY_BUTTON_CLASS}`}
                    onPress={() => void handleResummarizeFromBar()}
                  />
                </If>
                <If
                  when={
                    topicAttentionFocus().focused?.item.requestKind === "topic_ask_approval" &&
                    topicAttentionFocus().focused?.item.topicAsk !== undefined &&
                    topicAttentionFocus().focused?.stale !== true
                  }
                >
                  <Button
                    variant="default"
                    size="xs"
                    label="Allow once"
                    disabled={answeringAskFromBar()}
                    testID="approval-bar-ask-allow-once"
                    class={`h-6 px-2.5 text-[11px] font-medium ${MONOCHROME_PRIMARY_BUTTON_CLASS}`}
                    onPress={() => void handleTopicAskFromBar("allow_once")}
                  />
                  <Button
                    variant="outline"
                    size="xs"
                    label="Always"
                    disabled={answeringAskFromBar()}
                    testID="approval-bar-ask-allow-always"
                    class={`h-6 px-2 text-[11px] font-medium ${SUBTLE_OUTLINE_BUTTON_CLASS}`}
                    onPress={() => void handleTopicAskFromBar("allow_always")}
                  />
                  <Button
                    variant="ghost"
                    size="xs"
                    label="Deny"
                    disabled={answeringAskFromBar()}
                    testID="approval-bar-ask-deny"
                    class="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                    onPress={() => void handleTopicAskFromBar("deny")}
                  />
                </If>
                <If when={topicAttentionItems().length > 1}>
                  <HoverButton
                    variant="ghost"
                    size="icon-xs"
                    accessibilityLabel="Previous attention request"
                    testID="approval-switcher-prev"
                    class="size-6 text-muted-foreground hover:text-foreground"
                    onPress={() => stepFocusedAttention(-1)}
                  ><UiIcon name="chevronLeft" class="size-3 shrink-0 text-current" /></HoverButton>
                </If>
                <Text
                  testID="approval-switcher-counter"
                  class="px-1 font-mono text-[11px] tabular-nums text-muted-foreground"
                >
                  {`${topicAttentionFocus().focusedIndex + 1} / ${topicAttentionItems().length}`}
                </Text>
                <If when={topicAttentionItems().length > 1}>
                  <HoverButton
                    variant="ghost"
                    size="icon-xs"
                    accessibilityLabel="Next attention request"
                    testID="approval-switcher-next"
                    class="size-6 text-muted-foreground hover:text-foreground"
                    onPress={() => stepFocusedAttention(1)}
                  ><UiIcon name="chevronRight" class="size-3 shrink-0 text-current" /></HoverButton>
                </If>
                <If
                  when={
                    topicAttentionFocus().focused !== null &&
                    topicAttentionFocus().focused!.item.threadId !== detail()?.thread.id
                  }
                >
                  <Button
                    variant="ghost"
                    size="xs"
                    label="View context"
                    testID="approval-switcher-open-context"
                    class="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    onPress={() => {
                      const focused = topicAttentionFocus().focused;
                      if (focused !== null) {
                        props.onSelectAttentionItem?.(focused);
                      }
                    }}
                  />
                </If>
              </View>
              <If
                when={
                  topicAttentionFocus().focused?.item.requestKind === "topic_ask_approval" &&
                  topicAttentionFocus().focused?.item.topicAsk !== undefined
                }
              >
                <View
                  testID="approval-bar-ask-preview"
                  class="w-full min-w-0 flex-col gap-0.5 border-t border-border/50 pt-1.5"
                >
                  <Text class="text-xs leading-relaxed text-foreground">
                    {topicAttentionFocus().focused?.item.topicAsk?.questionPreview ?? ""}
                  </Text>
                  <If when={topicAttentionFocus().focused?.item.topicAsk?.targetPaused === true}>
                    <Text class="text-[11px] text-muted-foreground">
                      Target Topic is paused — this question will queue until it resumes.
                    </Text>
                  </If>
                </View>
              </If>
            </View>
          </If>
          <If when={notice() !== null}>
            <View
              testID="approval-attention-notice"
              class="min-w-0 flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card px-3 py-2 shadow-xs"
            >
              <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
                <View
                  class="size-2 shrink-0 rounded-full bg-emerald-500"
                  style={statusMarkStyle(themeStyle(), 8)}
                />
                <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                  {notice() === "all_handled" ? "All requests handled" : "Request handled"}
                </Text>
              </View>
              <View class="shrink-0 flex-row items-center gap-1">
                <If when={notice() === "next_request"}>
                  <Button
                    variant="outline"
                    size="xs"
                    label="Next request"
                    testID="approval-notice-next"
                    class={`h-6 px-2 text-[11px] ${SUBTLE_OUTLINE_BUTTON_CLASS}`}
                    onPress={openNextRequest}
                  />
                </If>
                <If when={notice() === "all_handled"}>
                  <Button
                    variant="outline"
                    size="xs"
                    label="Return to Lead"
                    testID="approval-notice-return-to-lead"
                    class={`h-6 px-2 text-[11px] ${SUBTLE_OUTLINE_BUTTON_CLASS}`}
                    onPress={() => props.onReturnToLead?.()}
                  />
                  <UiIconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel="Dismiss handled requests notice"
                    testID="approval-notice-dismiss"
                    onPress={() => props.onDismissAttentionNotice?.()}
                  />
                </If>
              </View>
            </View>
          </If>
          <If when={resummarizeError()?.key === topicAttentionFocus().focusedKey}>
            <Text testID="approval-bar-resummarize-error" class="px-2.5 text-[11px] text-destructive">
              {resummarizeError()?.message ?? ""}
            </Text>
          </If>
          <Scroll style={{ maxHeight: 340 }} contentClass="gap-1.5">
            <Each of={visiblePendingSecretRequests()} key={(item) => `${activeEnvId() ?? ""}\0secret\0${item.requestId}`}>
              {(item) => (
                <SecretRequestCard
                  registry={props.registry}
                  environmentId={activeEnvId}
                  item={item}
                  testIDSuffix="-bar"
                />
              )}
            </Each>
            <Each of={visibleCurrentEntries()} key={(entry) => entry.key}>
              {(entry) => (
                <RequestCard
                  registry={props.registry}
                  tracker={tracker}
                  environmentId={entry().environmentId}
                  threadId={entry().threadId}
                  requestId={entry().request.id}
                  request={() => entry().request}
                  threadName={() => entry().threadName}
                  topicAttention={() => mergedTopicAttentionFor(entry())}
                  isTargetValid={() =>
                    isMainTargetValid(entry().environmentId, entry().threadId)
                  }
                  isShortcutOwner={() =>
                    activeShortcutCardKey() ===
                    requestTargetKey(
                      entry().environmentId,
                      entry().threadId,
                      entry().request.id,
                    )
                  }
                />
              )}
            </Each>

            <Each of={visibleChildEntries()} key={(entry) => entry.key}>
              {(entry) => (
                <RequestCard
                  registry={props.registry}
                  tracker={tracker}
                  environmentId={entry().environmentId}
                  threadId={entry().threadId}
                  requestId={entry().request.id}
                  request={() => entry().request}
                  threadName={() => entry().threadName}
                  topicAttention={() => mergedTopicAttentionFor(entry())}
                  isChild
                  isTargetValid={() =>
                    isChildTargetValid(
                      entry().environmentId,
                      entry().taskId ?? "",
                      entry().threadId,
                    )
                  }
                  isShortcutOwner={() =>
                    activeShortcutCardKey() ===
                    requestTargetKey(
                      entry().environmentId,
                      entry().threadId,
                      entry().request.id,
                    )
                  }
                  onJump={() => {
                    if (props.registry.activeEnvironmentId() === entry().environmentId) {
                      props.registry.selectThread(entry().threadId);
                    }
                  }}
                />
              )}
            </Each>

            <Each of={visibleUnloadedChildTasks()} key={(task) => `${activeEnvId() ?? ""}\0${task.taskId}`}>
              {(task) => {
                const envId = activeEnvId();
                return (
                  <View class="min-w-0 flex-row flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-card px-3 py-2 shadow-xs">
                    <View class="flex-1 min-w-0 flex-row items-center gap-2">
                      <View
                        class="size-2 shrink-0 rounded-full bg-amber-500"
                        style={statusMarkStyle(themeStyle(), 8)}
                      />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="truncate text-xs font-medium text-foreground">
                          {task().title}
                        </Text>
                        <Text class="truncate text-[11px] text-muted-foreground">
                          Child delegation has a pending request. Loading details…
                        </Text>
                      </View>
                    </View>
                    <Button
                      size="xs"
                      variant="ghost"
                      label="View context"
                      onPress={() => {
                        if (envId !== null && props.registry.activeEnvironmentId() === envId) {
                          props.registry.selectThread(task().childThreadId);
                        }
                      }}
                      class="h-6 shrink-0 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    />
                  </View>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </View>
    </If>
  );
}

interface RequestCardProps {
  registry: ClientRegistry;
  tracker: ApprovalTracker;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  requestId: string;
  request: Accessor<RuntimeRequest>;
  threadName: Accessor<string>;
  topicAttention?: Accessor<MergedTopicAttention | null>;
  isTargetValid: () => boolean;
  isShortcutOwner: Accessor<boolean>;
  isChild?: boolean;
  onJump?: () => void;
}

function RequestCard(props: RequestCardProps) {
  // Capture immutable identity for this mounted card so switching environments
  // or threads can never redirect an in-flight or pending answer.
  const targetEnvironmentId = props.environmentId;
  const targetThreadId = props.threadId;
  const targetRequestId = props.requestId;
  const targetKey = requestTargetKey(targetEnvironmentId, targetThreadId, targetRequestId);
  const macPlatform = platform.os === "macos";

  let disposed = false;
  let autoAdvanceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingFocusQuestionId: string | null = null;
  let activeOptionRefs: Array<ViewRef | undefined> = [];
  let activeCustomInputRef: InputRef | undefined;
  let activeRenderedQuestionId: string | null = null;
  let questionScrollRef: ScrollRef | undefined;
  let focusedOptionIndex = 0;

  const clearAutoAdvance = () => {
    if (autoAdvanceTimer !== null) {
      clearTimeout(autoAdvanceTimer);
      autoAdvanceTimer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    clearAutoAdvance();
    const secretIds = (untracked(() => props.request().questions) ?? [])
      .filter((q) => q.isSecret === true)
      .map((q) => q.id);
    if (secretIds.length > 0) {
      updateQuestionDraftState(props.tracker, targetKey, (state) => {
        const nextAnswers = { ...state.answers };
        for (const id of secretIds) {
          delete nextAnswers[id];
        }
        return { ...state, answers: nextAnswers };
      });
    }
    if (untracked(() => props.tracker.focusedCardKey()) === targetKey) {
      props.tracker.focusedCardKey.set(null);
    }
  });

  const feedbackOpen = signal(false);
  const moreMenuOpen = signal(false);
  const feedbackText = signal("");
  const detailsOpenOverride = signal<boolean | null>(null);
  const localError = signal<string | null>(null);
  const optionsFocusWithin = signal(false);
  const customInputFocused = signal(false);
  const revealedSecretQuestions = signal<Record<string, boolean>>({});
  const optimisticSingleSelect = signal<{
    questionId: string;
    optionValue: string;
  } | null>(null);

  const isSecretQuestionRevealed = (questionId: string): boolean =>
    revealedSecretQuestions()[questionId] === true;
  const toggleSecretQuestionReveal = (questionId: string) => {
    const current = revealedSecretQuestions();
    revealedSecretQuestions.set({ ...current, [questionId]: !current[questionId] });
  };

  const themeStyle = computed(() => props.registry.themeStyle());
  const topicAttention = computed(() => props.topicAttention?.() ?? null);
  const presentation = computed(() => resolveApprovalPresentation(props.request()));
  const detailsOpen = computed(() => {
    const override = detailsOpenOverride();
    return override !== null ? override : presentation().defaultDetailsOpen;
  });
  const isStaleAttention = computed(() => topicAttention()?.stale === true);
  const sourceThreadLabel = computed<string | null>(() => {
    const merged = topicAttention();
    if (merged !== null && merged.isCrossThread) {
      const title = (merged.threadTitle ?? props.threadName()).trim();
      return title !== "" ? title : null;
    }
    if (props.isChild === true) {
      const title = props.threadName().trim();
      return title !== "" ? title : null;
    }
    return null;
  });

  const attemptState = computed<RequestAttemptState | null>(() => {
    props.tracker.revision();
    return props.tracker.entries.get(targetKey) ?? null;
  });

  const questionDraftState = computed<QuestionDraftState>(() => {
    props.tracker.revision();
    return props.tracker.questionDrafts.get(targetKey) ?? emptyQuestionDraftState();
  });

  const drafts = computed(() => questionDraftState().answers);
  const questionStep = computed(() => questionDraftState().step);
  const collapsedQuestionId = computed(() => questionDraftState().collapsedQuestionId);

  const targetDetail = computed(() =>
    props.registry.getStore(targetEnvironmentId)?.getThreadDetail(targetThreadId) ?? null,
  );
  const deliveryFailure = computed(() =>
    findDeliveryFailureItem(targetDetail(), targetRequestId),
  );

  // If the server reopened this request after an accepted command failed during
  // provider delivery, clear `awaitingSync` so the user can explicitly retry.
  effect(() => {
    const failure = deliveryFailure();
    const state = attemptState();
    if (
      failure !== null &&
      state !== null &&
      state.awaitingSync &&
      failure.createdAt !== state.deliveryFailureAtOnAccept
    ) {
      updateAttemptState(props.tracker, targetKey, (current) => {
        current.awaitingSync = false;
      });
      props.registry.forgetLocalResolution(targetEnvironmentId, targetThreadId, targetRequestId);
    }
  });

  const callerMaxMode = computed<RuntimeMode>(() => {
    const saved =
      props.registry.environments().find((entry) => entry.environmentId === targetEnvironmentId) ??
      props.registry.getConnection(targetEnvironmentId)?.saved ??
      null;
    return saved?.maxRuntimeMode ?? "approval-required";
  });
  const requestRuntimeMode = computed<RuntimeMode>(() => {
    const req = props.request();
    const detail = targetDetail();
    if (req.runId !== null) {
      const run = detail?.runs.find((entry) => entry.id === req.runId);
      if (run !== undefined) return run.runtimeMode;
    }
    return detail?.thread.runtimeMode ?? "approval-required";
  });
  const modeCeilingExceeded = computed(
    () => !runtimeModeAllowed(requestRuntimeMode(), callerMaxMode()),
  );
  const form = computed(() => mcpForm(props.request()));
  const canGrantPersistent = (decision: ApprovalDecision) =>
    callerMaxMode() === "full-access" && (form()?.options.has(decision) ?? true);

  const isPending = computed(() => props.request().status === "pending");
  const busy = computed(() => attemptState()?.inFlight === true);
  const awaitingSync = computed(() => attemptState()?.awaitingSync === true);
  const stale = computed(() => attemptState()?.stale === true);
  const actionsDisabled = computed(
    () => busy() || awaitingSync() || stale() || !isPending() || modeCeilingExceeded(),
  );
  const displayError = computed(() => localError() ?? attemptState()?.error ?? null);
  const canRetryError = computed(
    () =>
      localError() === null &&
      attemptState()?.retryable === true &&
      attemptState()?.lastAttempt !== null &&
      !actionsDisabled(),
  );

  const questionMode = computed(() => isQuestionRequest(props.request()));
  const questions = computed(() => props.request().questions ?? []);
  const totalQuestions = computed(() => questions().length);
  const safeStep = computed(() => {
    const total = totalQuestions();
    if (total === 0) return 0;
    return Math.min(Math.max(0, questionStep()), total - 1);
  });
  const activeQuestion = computed<UserInputQuestion | null>(() => {
    const list = questions();
    if (list.length === 0) return null;
    return list[safeStep()] ?? null;
  });
  const activeQuestionList = computed<UserInputQuestion[]>(() => {
    const current = activeQuestion();
    return current === null ? [] : [current];
  });
  const isCollapsed = computed(() => {
    const collapsedId = collapsedQuestionId();
    const active = activeQuestion();
    return collapsedId !== null && active !== null && collapsedId === active.id;
  });
  const isLastStep = computed(() => {
    const total = totalQuestions();
    return total <= 1 || safeStep() >= total - 1;
  });
  const status = computed(() => requestStatusMeta(props.request().status));
  const shortcutOptionCount = computed(() => {
    if (!props.isShortcutOwner() || !questionMode() || actionsDisabled() || isCollapsed()) {
      return 0;
    }
    const active = activeQuestion();
    if (active === null) return 0;
    return Math.min(active.options.length, 9);
  });
  const shortcutBadgePrefix = computed(() => {
    if (shortcutOptionCount() <= 0 || !customInputFocused()) return "";
    return macPlatform ? "⌥" : "Alt+";
  });

  effect(() => {
    const total = totalQuestions();
    const rawStep = questionStep();
    if (total === 0 && rawStep !== 0) {
      updateQuestionDraftState(props.tracker, targetKey, (state) => ({ ...state, step: 0 }));
    } else if (total > 0 && rawStep >= total) {
      updateQuestionDraftState(props.tracker, targetKey, (state) => ({
        ...state,
        step: total - 1,
      }));
    }
  });

  // Clear pending auto-advance when the active question changes, actions become
  // disabled, or the card collapses.
  effect(() => {
    const activeId = activeQuestion()?.id ?? null;
    const disabled = actionsDisabled();
    const collapsed = isCollapsed();
    if (disabled || collapsed || activeId === null) {
      clearAutoAdvance();
      optimisticSingleSelect.set(null);
      return;
    }
    return () => {
      clearAutoAdvance();
    };
  });

  const draftFor = (questionId: string): QuestionDraft =>
    drafts()[questionId] ?? { selected: [], custom: "" };

  const updateDraft = (questionId: string, next: QuestionDraft) => {
    updateQuestionDraftState(props.tracker, targetKey, (state) => ({
      ...state,
      answers: { ...state.answers, [questionId]: next },
    }));
  };

  // Clear optimistic single-select state once the draft reflects it or the question changes.
  effect(() => {
    const pending = optimisticSingleSelect();
    const active = activeQuestion();
    if (pending === null) return;
    if (active === null || active.multiSelect || active.id !== pending.questionId) {
      optimisticSingleSelect.set(null);
      return;
    }
    const current = draftFor(active.id);
    if (current.custom.trim() === "" && current.selected.includes(pending.optionValue)) {
      optimisticSingleSelect.set(null);
    }
  });

  const targetFocusIndexFor = (question: UserInputQuestion): number => {
    const current = draftFor(question.id);
    if (question.allowCustomAnswer === false || current.custom.trim() === "") {
      for (let idx = 0; idx < question.options.length; idx += 1) {
        const val = question.options[idx]?.value ?? question.options[idx]?.label ?? "";
        if (current.selected.includes(val)) return idx;
      }
    }
    return 0;
  };

  const focusActiveQuestionTarget = (question: UserInputQuestion) => {
    if (disposed || actionsDisabled() || isCollapsed()) return;
    if (activeRenderedQuestionId !== question.id) return;
    if (question.options.length > 0) {
      const targetIdx = targetFocusIndexFor(question);
      focusedOptionIndex = targetIdx;
      const target = activeOptionRefs[targetIdx] ?? activeOptionRefs[0];
      target?.focus();
    } else if (question.allowCustomAnswer !== false) {
      activeCustomInputRef?.focus();
    }
  };

  const setQuestionStep = (nextStep: number, focusTarget = false) => {
    const total = totalQuestions();
    if (total === 0) return;
    const clamped = Math.min(Math.max(0, nextStep), total - 1);
    clearAutoAdvance();
    optimisticSingleSelect.set(null);
    localError.set(null);
    const nextQuestion = questions()[clamped] ?? null;
    if (focusTarget && nextQuestion !== null) {
      if (activeRenderedQuestionId === nextQuestion.id) {
        pendingFocusQuestionId = null;
        queueMicrotask(() => {
          if (disposed) return;
          focusActiveQuestionTarget(nextQuestion);
        });
      } else {
        pendingFocusQuestionId = nextQuestion.id;
      }
    }
    updateQuestionDraftState(props.tracker, targetKey, (state) => ({
      ...state,
      step: clamped,
    }));
    questionScrollRef?.scrollTo({ y: 0, animated: false });
  };

  const toggleCollapsed = () => {
    const active = activeQuestion();
    if (active === null) return;
    const willCollapse = !isCollapsed();
    if (willCollapse) {
      clearAutoAdvance();
      optimisticSingleSelect.set(null);
    }
    updateQuestionDraftState(props.tracker, targetKey, (state) => ({
      ...state,
      collapsedQuestionId: willCollapse ? active.id : null,
    }));
  };

  const allowsCustomInput = (question: UserInputQuestion): boolean =>
    question.allowCustomAnswer !== false || question.options.length === 0;

  const hasAnswerFor = (question: UserInputQuestion): boolean => {
    const current = draftFor(question.id);
    if (allowsCustomInput(question)) {
      const hasCustom =
        question.isSecret === true
          ? current.custom.length > 0
          : current.custom.trim() !== "";
      if (hasCustom) return true;
    }
    return current.selected.length > 0;
  };

  const toggleOption = (question: UserInputQuestion, value: string) => {
    if (actionsDisabled()) return;
    const current = draftFor(question.id);
    if (question.multiSelect) {
      const wasCustomActive =
        question.allowCustomAnswer !== false && current.custom.trim() !== "";
      const baseSelected = wasCustomActive ? [] : current.selected;
      const selected = baseSelected.includes(value)
        ? baseSelected.filter((entry) => entry !== value)
        : [...baseSelected, value];
      updateDraft(question.id, { selected, custom: "" });
      localError.set(null);
      return;
    }

    const originStep = safeStep();
    const originQuestionId = question.id;
    const shouldAutoAdvance = originStep < totalQuestions() - 1;
    const hadQuestionFocus = optionsFocusWithin() || customInputFocused();
    updateDraft(question.id, { selected: [value], custom: "" });
    localError.set(null);
    clearAutoAdvance();
    if (!shouldAutoAdvance) {
      optimisticSingleSelect.set(null);
      return;
    }
    optimisticSingleSelect.set({ questionId: originQuestionId, optionValue: value });
    autoAdvanceTimer = setTimeout(() => {
      autoAdvanceTimer = null;
      if (disposed || actionsDisabled() || isCollapsed()) return;
      if (activeQuestion()?.id !== originQuestionId || safeStep() !== originStep) return;
      setQuestionStep(originStep + 1, hadQuestionFocus);
    }, AUTO_ADVANCE_DELAY_MS);
  };

  const updateCustom = (questionId: string, text: string) => {
    const current = draftFor(questionId);
    if (text.trim() !== "") {
      clearAutoAdvance();
      optimisticSingleSelect.set(null);
    }
    updateDraft(questionId, {
      selected: text.trim() !== "" ? [] : current.selected,
      custom: text,
    });
  };

  const isOptionSelected = (question: UserInputQuestion, value: string): boolean => {
    const optimistic = optimisticSingleSelect();
    if (
      !question.multiSelect &&
      optimistic !== null &&
      optimistic.questionId === question.id &&
      optimistic.optionValue === value
    ) {
      return true;
    }
    const current = draftFor(question.id);
    if (question.allowCustomAnswer !== false && current.custom.trim() !== "") return false;
    return current.selected.includes(value);
  };

  const optionValue = (question: UserInputQuestion, optionIndex: number): string => {
    const option = question.options[optionIndex];
    return option?.value ?? option?.label ?? "";
  };

  const selectOptionByIndex = (optionIndex: number) => {
    if (actionsDisabled() || isCollapsed()) return;
    const active = activeQuestion();
    if (active === null) return;
    if (optionIndex < 0 || optionIndex >= active.options.length) return;
    toggleOption(active, optionValue(active, optionIndex));
  };

  // Bind arrow navigation only while focus is inside this question's options group
  // (never inside text inputs or outside the card), moving focus without selecting.
  effect(() => {
    const withinOptions = optionsFocusWithin();
    const inCustom = customInputFocused();
    const active = activeQuestion();
    if (!withinOptions || inCustom || active === null || actionsDisabled() || isCollapsed()) {
      return;
    }

    const unbinders = [
      keymap.bind(
        "down",
        () => {
          if (isBlockedByOverlay()) return;
          const current = activeQuestion();
          if (current === null || current.options.length === 0) return;
          const nextIdx = (focusedOptionIndex + 1) % current.options.length;
          focusedOptionIndex = nextIdx;
          activeOptionRefs[nextIdx]?.focus();
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "up",
        () => {
          if (isBlockedByOverlay()) return;
          const current = activeQuestion();
          if (current === null || current.options.length === 0) return;
          const count = current.options.length;
          const nextIdx = (focusedOptionIndex - 1 + count) % count;
          focusedOptionIndex = nextIdx;
          activeOptionRefs[nextIdx]?.focus();
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "right",
        () => {
          if (isBlockedByOverlay()) return;
          if (safeStep() < totalQuestions() - 1) {
            setQuestionStep(safeStep() + 1, true);
          }
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "left",
        () => {
          if (isBlockedByOverlay()) return;
          if (safeStep() > 0) {
            setQuestionStep(safeStep() - 1, true);
          }
        },
        { when: "notEditing" },
      ),
    ];

    return () => {
      for (const unbind of unbinders) {
        unbind();
      }
    };
  });

  // Bind 1-9 (or Alt+1-9 / Ctrl+1-9 while typing in the custom answer box) for
  // the single active shortcut-owning question card.
  effect(() => {
    const count = shortcutOptionCount();
    const inCustom = customInputFocused();
    if (count <= 0) return;

    const unbinders: Array<() => void> = [];
    if (inCustom) {
      for (let i = 1; i <= count; i += 1) {
        const digit = i;
        const onShortcut = () => {
          if (isBlockedByOverlay()) return;
          selectOptionByIndex(digit - 1);
        };
        unbinders.push(keymap.bind(`alt+${digit}`, onShortcut, { when: "always", repeat: false }));
        if (macPlatform) {
          unbinders.push(
            keymap.bind(`ctrl+${digit}`, onShortcut, { when: "always", repeat: false }),
          );
        }
      }
    } else {
      for (let i = 1; i <= count; i += 1) {
        const digit = i;
        unbinders.push(
          keymap.bind(
            String(digit),
            () => {
              if (isBlockedByOverlay()) return;
              selectOptionByIndex(digit - 1);
            },
            { when: "notEditing", repeat: false },
          ),
        );
      }
    }

    return () => {
      for (const unbind of unbinders) {
        unbind();
      }
    };
  });

  const canDispatchNow = (): boolean => {
    if (disposed) return false;
    if (!props.isTargetValid()) return false;
    if (props.registry.activeEnvironmentId() !== targetEnvironmentId) return false;
    const store = props.registry.getStore(targetEnvironmentId);
    const detail = store?.getThreadDetail(targetThreadId) ?? null;
    const liveRequest = detail?.pendingRequests.find((entry) => entry.id === targetRequestId);
    if (liveRequest === undefined || liveRequest.status !== "pending") return false;
    if (modeCeilingExceeded()) return false;
    return true;
  };

  const dispatchAttempt = async (attempt: PendingAttempt) => {
    const existing = props.tracker.entries.get(targetKey);
    if (existing?.inFlight || existing?.awaitingSync || existing?.stale) return;
    if (!canDispatchNow()) return;
    if (
      attempt.kind === "approval" &&
      (attempt.decision === "acceptForSession" || attempt.decision === "acceptAlways") &&
      !canGrantPersistent(attempt.decision)
    ) {
      localError.set(
        `Persistent approval requires full-access (current session: ${runtimeModeLabel(callerMaxMode())}).`,
      );
      return;
    }

    const containsSecret = attempt.kind === "answers" && attempt.containsSecret === true;
    const commandId =
      !containsSecret &&
      existing !== undefined &&
      existing.pendingCommandId !== null &&
      attempt.payloadKey !== null &&
      existing.pendingPayloadKey === attempt.payloadKey
        ? existing.pendingCommandId
        : crypto.randomUUID();
    const deliveryFailureAtSubmit = findDeliveryFailureItem(
      props.registry.getStore(targetEnvironmentId)?.getThreadDetail(targetThreadId) ?? null,
      targetRequestId,
    )?.createdAt ?? null;

    localError.set(null);
    updateAttemptState(props.tracker, targetKey, (state) => {
      state.inFlight = true;
      state.error = null;
      state.retryable = false;
      // Never retain secret-bearing payloads in retry state or serialized payload keys.
      state.lastAttempt = containsSecret ? null : attempt;
      state.pendingCommandId = containsSecret ? null : commandId;
      state.pendingPayloadKey = containsSecret ? null : attempt.payloadKey;
    });

    try {
      const command =
        attempt.kind === "approval"
          ? {
              type: "runtimeRequestRespond" as const,
              commandId,
              threadId: targetThreadId,
              requestId: targetRequestId,
              decision: attempt.decision,
              ...(attempt.feedback !== undefined ? { feedback: attempt.feedback } : {}),
              answeredBy: "user" as const,
            }
          : {
              type: "runtimeRequestRespond" as const,
              commandId,
              threadId: targetThreadId,
              requestId: targetRequestId,
              answers: attempt.answers,
              answeredBy: "user" as const,
            };

      const receipt = await props.registry.dispatchCommand(targetEnvironmentId, command);
      if (receipt.status !== "accepted") {
        const classified = classifyRejectedReceipt(receipt.error);
        updateAttemptState(props.tracker, targetKey, (state) => {
          state.inFlight = false;
          state.error = containsSecret
            ? `${classified.message} Re-enter your secret answer to try again.`
            : classified.message;
          state.retryable = containsSecret ? false : classified.retryable;
          state.stale = classified.stale;
          if (containsSecret || !classified.retryable) {
            state.lastAttempt = null;
          }
          if (containsSecret || !classified.keepCommandId) {
            state.pendingCommandId = null;
            state.pendingPayloadKey = null;
          }
        });
        return;
      }

      updateAttemptState(props.tracker, targetKey, (state) => {
        state.inFlight = false;
        state.awaitingSync = true;
        state.error = null;
        state.retryable = false;
        state.lastAttempt = null;
        state.pendingCommandId = null;
        state.pendingPayloadKey = null;
        state.deliveryFailureAtOnAccept = deliveryFailureAtSubmit;
      });
      if (!disposed) {
        feedbackOpen.set(false);
        feedbackText.set("");
      }
    } catch (respondError) {
      const classified = classifyDispatchFailure(respondError);
      updateAttemptState(props.tracker, targetKey, (state) => {
        state.inFlight = false;
        state.error = containsSecret
          ? `${classified.message} Re-enter your secret answer to try again.`
          : classified.message;
        state.retryable = containsSecret ? false : classified.retryable;
        state.stale = classified.stale;
        if (containsSecret || !classified.retryable) {
          state.lastAttempt = null;
        }
        if (containsSecret || !classified.keepCommandId) {
          state.pendingCommandId = null;
          state.pendingPayloadKey = null;
        }
      });
    }
  };

  const respondApproval = async (decision: ApprovalDecision) => {
    const note = feedbackText().trim();
    const feedback = note !== "" ? note : undefined;
    await dispatchAttempt({
      kind: "approval",
      decision,
      ...(feedback !== undefined ? { feedback } : {}),
      payloadKey: approvalPayloadKey(decision, feedback),
    });
  };

  const submitAnswers = async () => {
    const existing = props.tracker.entries.get(targetKey);
    if (existing?.inFlight || existing?.awaitingSync || existing?.stale) return;
    if (!canDispatchNow()) return;

    const request = props.request();
    const questionList = request.questions ?? [];
    let answers: Record<string, unknown>;
    let containsSecret = false;
    if (questionList.length === 0) {
      const text = draftFor("__fallback").custom.trim();
      if (text === "") {
        localError.set("Type an answer before submitting.");
        return;
      }
      answers = { value: text };
    } else {
      answers = {};
      for (let idx = 0; idx < questionList.length; idx += 1) {
        const question = questionList[idx];
        if (question === undefined) continue;
        const current = draftFor(question.id);
        const isSecret = question.isSecret === true;
        // Preserve leading/trailing whitespace verbatim for secret answers.
        const custom = isSecret ? current.custom : current.custom.trim();
        let answer: string | string[] | null = null;
        if (allowsCustomInput(question) && custom !== "") {
          answer = custom;
        } else if (question.multiSelect) {
          answer = current.selected.length > 0 ? current.selected : null;
        } else if (current.selected.length > 0) {
          answer = current.selected[0] ?? null;
        }
        const field = form()?.fields.get(question.id);
        if (answer === null && field?.required === false) continue;
        if (field && Array.isArray(answer) && (answer.length < field.min || answer.length > field.max)) {
          setQuestionStep(idx, true);
          localError.set(answer.length < field.min
            ? `Choose at least ${field.min} options.` : `Choose at most ${field.max} options.`);
          return;
        }
        if (answer === null) {
          setQuestionStep(idx, true);
          localError.set(`Answer "${question.header || question.question}" before submitting.`);
          return;
        }
        answers[question.id] = answer;
      }
      const secretIds = questionList
        .filter((q) => q.isSecret === true)
        .map((q) => q.id);
      if (secretIds.length > 0) {
        containsSecret = true;
        updateQuestionDraftState(props.tracker, targetKey, (state) => {
          const nextAnswers = { ...state.answers };
          for (const id of secretIds) {
            delete nextAnswers[id];
          }
          return { ...state, answers: nextAnswers };
        });
        revealedSecretQuestions.set({});
      }
    }
    await dispatchAttempt({
      kind: "answers",
      answers,
      payloadKey: containsSecret ? null : answersPayloadKey(answers),
      containsSecret,
    });
  };

  const retryLastAttempt = () => {
    const last = attemptState()?.lastAttempt ?? null;
    if (last === null || !canRetryError()) return;
    void dispatchAttempt(last);
  };

  return (
    <Card
      testID={`approval-card-${targetRequestId}`}
      onFocusIn={() => {
        props.tracker.focusedCardKey.set(targetKey);
      }}
      class="min-w-0 gap-0 overflow-hidden rounded-xl border border-border/75 bg-card py-0 shadow-xs"
    >
      <View class="min-w-0 flex-row flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-2">
        <View
          testID={`approval-header-left-${targetRequestId}`}
          class="flex-1 min-w-[176px] flex-row items-center gap-1.5"
        >
          <View
            class="size-2 shrink-0 rounded-full"
            classList={{
              "bg-amber-500": isPending() && !isStaleAttention(),
              "bg-emerald-500":
                props.request().status === "approved" || props.request().status === "answered",
              "bg-red-500": props.request().status === "denied",
              "bg-muted-foreground/50":
                props.request().status === "cancelled" || (isPending() && isStaleAttention()),
            }}
            style={statusMarkStyle(themeStyle(), 8)}
          />
          <Text
            testID={`approval-kind-${targetRequestId}`}
            class="shrink-0 text-xs font-semibold text-foreground"
          >
            {requestKindLabel(props.request().kind)}
          </Text>
          <If when={sourceThreadLabel() !== null}>
            <Text class="shrink-0 text-xs text-muted-foreground/60">·</Text>
            <Text
              testID={`approval-thread-name-${targetRequestId}`}
              class="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            >
              {sourceThreadLabel() ?? ""}
            </Text>
          </If>
          <If when={!questionMode() && presentation().toolBadge !== null}>
            <View
              testID={`approval-tool-badge-${targetRequestId}`}
              class="max-w-36 shrink rounded border border-border/70 bg-muted/60 px-1.5 py-0.5"
            >
              <Text class="truncate font-mono text-[10px] leading-none text-muted-foreground">
                {presentation().toolBadge ?? ""}
              </Text>
            </View>
          </If>
          <If when={isStaleAttention()}>
            <View class="shrink-0 rounded border border-border/70 bg-muted/50 px-1.5 py-0.5">
              <Text class="text-[10px] font-medium leading-none text-muted-foreground">Stale</Text>
            </View>
          </If>
        </View>

        <View
          testID={`approval-header-actions-${targetRequestId}`}
          class="shrink-0 flex-row items-center gap-1"
        >
          <If when={questionMode() && totalQuestions() > 1}>
            <View
              testID={`question-stepper-${targetRequestId}`}
              class="shrink-0 rounded border border-border/70 bg-muted/50 px-1.5 py-0.5"
            >
              <Text class="font-mono text-[10px] leading-none tabular-nums text-muted-foreground">
                {`${safeStep() + 1} / ${totalQuestions()}`}
              </Text>
            </View>
          </If>
          <If when={questionMode() && totalQuestions() > 0}>
            <HoverButton
              variant="ghost"
              size="icon-xs"
              accessibilityLabel={
                isCollapsed()
                  ? "Show the question and its options"
                  : "Hide the question and its options"
              }
              accessibilityState={{ expanded: !isCollapsed() }}
              onPress={toggleCollapsed}
              testID={`question-toggle-${targetRequestId}`}
              class="size-6 text-muted-foreground hover:text-foreground"
            ><UiIcon name={isCollapsed() ? "chevronDown" : "chevronUp"} class="size-3 shrink-0 text-current" /></HoverButton>
          </If>
          <If when={awaitingSync() && isPending()}>
            <UiBadge
              label="Submitted"
              tone="info"
              testID={`approval-status-${targetRequestId}`}
            />
          </If>
          <If when={!isPending()}>
            <UiBadge
              label={status().label}
              tone={status().tone}
              testID={`approval-status-${targetRequestId}`}
            />
          </If>
          <If when={topicAttention() !== null}>
            <If when={(topicAttention()?.total ?? 0) > 1}>
              <HoverButton
                variant="ghost"
                size="icon-xs"
                accessibilityLabel="Previous attention request"
                testID="approval-switcher-prev"
                class="size-6 text-muted-foreground hover:text-foreground"
                onPress={() => topicAttention()?.onStep(-1)}
              ><UiIcon name="chevronLeft" class="size-3 shrink-0 text-current" /></HoverButton>
            </If>
            <Text
              testID="approval-switcher-counter"
              class="px-1 font-mono text-[11px] tabular-nums text-muted-foreground"
            >
              {`${(topicAttention()?.index ?? 0) + 1} / ${topicAttention()?.total ?? 1}`}
            </Text>
            <If when={(topicAttention()?.total ?? 0) > 1}>
              <HoverButton
                variant="ghost"
                size="icon-xs"
                accessibilityLabel="Next attention request"
                testID="approval-switcher-next"
                class="size-6 text-muted-foreground hover:text-foreground"
                onPress={() => topicAttention()?.onStep(1)}
              ><UiIcon name="chevronRight" class="size-3 shrink-0 text-current" /></HoverButton>
            </If>
          </If>
          <If when={topicAttention()?.isCrossThread === true}>
            <Button
              size="xs"
              variant="ghost"
              label="View context"
              onPress={() => topicAttention()?.onOpenContext()}
              testID="approval-switcher-open-context"
              class="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            />
          </If>
          <If
            when={
              topicAttention()?.isCrossThread !== true &&
              props.isChild === true &&
              props.onJump !== undefined
            }
          >
            <Button
              size="xs"
              variant="ghost"
              label="View context"
              onPress={() => props.onJump?.()}
              testID="approval-open-child"
              class="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            />
          </If>
        </View>
      </View>

      <Separator class="bg-border/60" />

      <CardContent class="min-w-0 gap-2.5 px-3 py-2.5">
        <If when={modeCeilingExceeded()}>
          <Alert
            variant="default"
            testID={`approval-mode-limit-${targetRequestId}`}
            class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5"
          >
            <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription
              description={`This session (${runtimeModeLabel(callerMaxMode())}) cannot respond to a ${runtimeModeLabel(requestRuntimeMode())} request.`}
              class="text-xs text-amber-800 dark:text-amber-200"
            />
          </Alert>
        </If>

        <If when={deliveryFailure() !== null && displayError() === null}>
          <RequestErrorRow
            message={() => {
              const failure = deliveryFailure();
              if (failure === null) return "";
              return failure.retryable
                ? `${failure.message} Choose an action to retry.`
                : failure.message;
            }}
            tone="error"
            testID={`approval-delivery-error-${targetRequestId}`}
          />
        </If>

        <If when={questionMode()}>
          <View class="gap-2">
            <If when={questions().length === 0}>
              <View class="gap-1">
                <If when={props.request().prompt}>
                  {(prompt) => (
                    <Text class="text-xs font-medium text-foreground">{prompt()}</Text>
                  )}
                </If>
                <Input
                  value={draftFor("__fallback").custom}
                  onChange={({ value }) => updateCustom("__fallback", value)}
                  onSubmit={() => void submitAnswers()}
                  placeholder="Type your answer…"
                  disabled={actionsDisabled()}
                  testID={`answer-fallback-${targetRequestId}`}
                  class="h-8 text-xs"
                />
              </View>
            </If>

          <Each of={activeQuestionList()} key={(q) => q.id}>
            {(question) => {
              const rowQuestion = untracked(() => question());
              const rowQuestionId = rowQuestion.id;
              const rowOptionRefs: Array<ViewRef | undefined> = [];
              let rowCustomRef: InputRef | undefined;
              let rowDisposed = false;

              activeRenderedQuestionId = rowQuestionId;
              activeOptionRefs = rowOptionRefs;
              activeCustomInputRef = rowCustomRef;
              focusedOptionIndex = Math.min(
                focusedOptionIndex,
                Math.max(0, rowQuestion.options.length - 1),
              );

              if (pendingFocusQuestionId === rowQuestionId) {
                pendingFocusQuestionId = null;
                queueMicrotask(() => {
                  if (rowDisposed || disposed) return;
                  focusActiveQuestionTarget(question());
                });
              }

              cleanup(() => {
                rowDisposed = true;
                if (activeRenderedQuestionId === rowQuestionId) {
                  activeRenderedQuestionId = null;
                  activeOptionRefs = [];
                  activeCustomInputRef = undefined;
                  optionsFocusWithin.set(false);
                  customInputFocused.set(false);
                }
              });

              return (
                <View class="gap-2">
                  <View class="gap-0.5">
                    <If when={question().header !== ""}>
                      <Text class="text-xs font-medium text-muted-foreground">
                        {question().header}{form()?.fields.get(question().id)?.required === false ? " (optional)" : ""}
                      </Text>
                    </If>
                    <View selectable>
                      <Text
                        class={
                          isCollapsed()
                            ? "truncate text-xs text-muted-foreground"
                            : "text-sm text-foreground"
                        }
                      >
                        {question().question}
                      </Text>
                    </View>
                  </View>

                  <If when={!isCollapsed()}>
                    <Scroll
                      ref={(el) => {
                        questionScrollRef = el;
                      }}
                      style={{ maxHeight: 200 }}
                      contentClass="gap-2"
                    >
                      <If when={question().options.length > 0}>
                        <View
                          role="group"
                          onFocusIn={() => optionsFocusWithin.set(true)}
                          onFocusOut={() => optionsFocusWithin.set(false)}
                          class="flex-row flex-wrap gap-1.5"
                        >
                          <Each
                            of={question().options}
                            key={(option) => `${question().id}:${option.value ?? option.label}`}
                          >
                            {(option, index) => (
                              <BaseButton
                                ref={(el) => {
                                  rowOptionRefs[index()] = el;
                                }}
                                testID={`answer-option-${targetRequestId}-${question().id}-${index()}`}
                                disabled={actionsDisabled()}
                                onFocusIn={() => {
                                  focusedOptionIndex = index();
                                }}
                                onPress={() =>
                                  toggleOption(
                                    question(),
                                    optionValue(question(), index()),
                                  )
                                }
                                selected={isOptionSelected(
                                  question(),
                                  optionValue(question(), index()),
                                )}
                                accessibilityState={{
                                  selected: isOptionSelected(
                                    question(),
                                    optionValue(question(), index()),
                                  ),
                                }}
                                class="flex-row items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs shadow-xs transition active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                                classList={{
                                  "border-foreground/50 bg-accent/80 text-foreground": isOptionSelected(
                                    question(),
                                    optionValue(question(), index()),
                                  ),
                                  "border-border/80 bg-background/85 text-foreground hover:bg-accent/70":
                                    !isOptionSelected(
                                      question(),
                                      optionValue(question(), index()),
                                    ),
                                }}
                              >
                                <View
                                  class="size-3.5 shrink-0 items-center justify-center border"
                                  classList={{
                                    "rounded-full": !question().multiSelect,
                                    "rounded-[4px]": question().multiSelect,
                                    "border-foreground bg-foreground": isOptionSelected(
                                      question(),
                                      optionValue(question(), index()),
                                    ),
                                    "border-muted-foreground/60 bg-background": !isOptionSelected(
                                      question(),
                                      optionValue(question(), index()),
                                    ),
                                  }}
                                >
                                  <If when={isOptionSelected(question(), optionValue(question(), index())) && !question().multiSelect}>
                                    <View class="size-1.5 rounded-full bg-background" />
                                  </If>
                                  <If when={isOptionSelected(question(), optionValue(question(), index())) && question().multiSelect}>
                                    <UiIcon name="check" class="size-2.5 shrink-0 tint-background" />
                                  </If>
                                </View>
                                <View class="min-w-0 gap-0.5">
                                  <Text class="text-xs font-medium text-foreground">
                                    {option().label}
                                  </Text>
                                  <If
                                    when={
                                      option().description !== "" &&
                                      option().description !== option().label
                                    }
                                  >
                                    <Text class="text-[11px] text-muted-foreground">
                                      {option().description}
                                    </Text>
                                  </If>
                                </View>
                                <If when={shortcutOptionCount() > 0 && index() < 9}>
                                  <Kbd
                                    key={`${shortcutBadgePrefix()}${index() + 1}`}
                                    testID={`answer-shortcut-${targetRequestId}-${question().id}-${index()}`}
                                    class="shrink-0 h-4 px-1 font-mono text-[10px] leading-none"
                                  />
                                </If>
                              </BaseButton>
                            )}
                          </Each>
                        </View>
                      </If>

                      <If when={allowsCustomInput(question())}>
                        <View class="flex-row items-center gap-1">
                          <BaseInput
                            ref={(el) => {
                              rowCustomRef = el;
                              if (activeRenderedQuestionId === rowQuestionId) {
                                activeCustomInputRef = el;
                              }
                            }}
                            masked={question().isSecret === true && !isSecretQuestionRevealed(question().id)}
                            value={draftFor(question().id).custom}
                            autoCapitalize={question().isSecret === true ? "none" : undefined}
                            autoCorrect={question().isSecret === true ? false : undefined}
                            autoComplete={question().isSecret === true ? "off" : undefined}
                            onFocus={() => customInputFocused.set(true)}
                            onBlur={() => {
                              if (activeRenderedQuestionId === rowQuestionId) {
                                customInputFocused.set(false);
                              }
                            }}
                            onChange={({ value }) => updateCustom(question().id, value)}
                            onSubmit={() => {
                              if (!isLastStep() && hasAnswerFor(question())) {
                                setQuestionStep(safeStep() + 1, true);
                              } else if (isLastStep()) {
                                void submitAnswers();
                              }
                            }}
                            placeholder={
                              question().isSecret === true
                                ? "Enter secret answer…"
                                : "Or type a custom answer…"
                            }
                            disabled={actionsDisabled()}
                            testID={`answer-custom-${targetRequestId}-${question().id}`}
                            class={`${SHADCN_INPUT_CLASS} flex-1`}
                          />
                          <If when={question().isSecret === true}>
                            <HoverButton
                              variant="ghost"
                              size="icon-xs"
                              disabled={actionsDisabled()}
                              testID={`answer-secret-toggle-${targetRequestId}-${question().id}`}
                              accessibilityLabel={
                                isSecretQuestionRevealed(question().id)
                                  ? "Hide secret answer"
                                  : "Show secret answer"
                              }
                              onPress={() => toggleSecretQuestionReveal(question().id)}
                            ><UiIcon name={isSecretQuestionRevealed(question().id) ? "eyeOff" : "eye"} class="size-3 shrink-0 text-current" /></HoverButton>
                          </If>
                        </View>
                      </If>
                    </Scroll>
                  </If>
                </View>
              );
            }}
          </Each>

          <If when={displayError() !== null}>
            <RequestErrorRow
              message={() => displayError() ?? ""}
              tone="error"
              testID={`approval-error-${targetRequestId}`}
              retryTestID={`approval-retry-${targetRequestId}`}
              canRetry={canRetryError}
              onRetry={retryLastAttempt}
              retryDisabled={actionsDisabled}
            />
          </If>

          <View class="flex-row items-center gap-1.5">
            <If when={totalQuestions() > 1}>
              <Button
                variant="outline"
                size="xs"
                label="Previous"
                disabled={safeStep() <= 0 || busy() || awaitingSync()}
                onPress={() => setQuestionStep(safeStep() - 1, true)}
                testID={`question-prev-${targetRequestId}`}
                class="h-6 px-2 text-xs"
              />
              <If when={!isLastStep()}>
                <Button
                  variant="outline"
                  size="xs"
                  label="Next"
                  disabled={busy() || awaitingSync()}
                  onPress={() => setQuestionStep(safeStep() + 1, true)}
                  testID={`question-next-${targetRequestId}`}
                  class="h-6 px-2 text-xs"
                />
              </If>
              <View class="flex-row items-center gap-1 px-1">
                <Each of={questions()} key={(q) => `dot:${q.id}`}>
                  {(q, idx) => (
                    <BaseButton
                      testID={`question-dot-${targetRequestId}-${idx()}`}
                      accessibilityLabel={`Question ${idx() + 1}`}
                      selected={idx() === safeStep()}
                      disabled={busy() || awaitingSync()}
                      onPress={() => setQuestionStep(idx(), true)}
                      class="size-2.5 items-center justify-center rounded-full focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
                    >
                      <View
                        class="size-1.5 rounded-full"
                        classList={{
                          "bg-primary": idx() === safeStep(),
                          "bg-amber-600/70": idx() !== safeStep() && hasAnswerFor(q()),
                          "bg-muted-foreground/30":
                            idx() !== safeStep() && !hasAnswerFor(q()),
                        }}
                      />
                    </BaseButton>
                  )}
                </Each>
              </View>
            </If>
            <View class="flex-1" />
            <If when={form() !== null}>
              <Button
                variant="ghost"
                size="xs"
                label="Cancel"
                disabled={actionsDisabled()}
                testID={`question-cancel-${targetRequestId}`}
                onPress={() => void respondApproval("cancel")}
                class="h-6 px-2 text-xs"
              />
              <Button
                variant="outline"
                size="xs"
                label="Decline"
                disabled={actionsDisabled()}
                testID={`question-decline-${targetRequestId}`}
                onPress={() => void respondApproval("decline")}
                class="h-6 px-2 text-xs"
              />
            </If>
            <If when={isLastStep()}>
              <Button
                variant="default"
                size="sm"
                label={busy() ? "Submitting…" : awaitingSync() ? "Submitted" : "Submit answer"}
                disabled={actionsDisabled()}
                onPress={() => void submitAnswers()}
                testID={`submit-answer-${targetRequestId}`}
                class={`h-7 gap-1.5 px-3 text-xs font-medium ${MONOCHROME_PRIMARY_BUTTON_CLASS}`}
                leading={busy() ? <Spinner class="size-3" /> : undefined}
              />
            </If>
          </View>
        </View>
      </If>

      <If when={!questionMode()}>
        <View class="min-w-0 gap-2.5">
          <View class="min-w-0 gap-1.5">
            <If when={presentation().summary !== null}>
              <Text
                testID={`approval-summary-${targetRequestId}`}
                class={
                  presentation().commandText !== null
                    ? "truncate text-xs text-muted-foreground select-text"
                    : "text-xs font-medium text-foreground select-text"
                }
              >
                {presentation().summary ?? ""}
              </Text>
            </If>
            <If when={presentation().commandText !== null}>
              <View
                testID={`approval-command-${targetRequestId}`}
                class="min-w-0 rounded-lg border border-border/60 bg-muted/45 px-2.5 py-2"
                selectable
              >
                <Scroll style={{ maxHeight: 140 }}>
                  <Text class="font-mono text-xs leading-relaxed text-foreground">
                    {presentation().commandText ?? ""}
                  </Text>
                </Scroll>
              </View>
            </If>
            <If when={presentation().contextNote !== null}>
              <Text
                testID={`approval-context-${targetRequestId}`}
                class="font-mono text-[11px] text-muted-foreground select-text"
              >
                {presentation().contextNote ?? ""}
              </Text>
            </If>
            <If when={presentation().reason !== null}>
              <Text
                testID={`approval-reason-${targetRequestId}`}
                class="text-xs text-muted-foreground select-text"
              >
                {presentation().reason ?? ""}
              </Text>
            </If>
            <If when={form() === null && presentation().detailsPayload !== null}>
              <View class="min-w-0 gap-1.5">
                <HoverView
                  role="button"
                  focusable
                  accessibilityState={{ expanded: detailsOpen() }}
                  testID={`approval-parameters-toggle-${targetRequestId}`}
                  onPress={() => detailsOpenOverride.set(!detailsOpen())}
                  class="self-start flex-row items-center gap-1 rounded px-1 py-0.5 text-muted-foreground transition hover:bg-accent/60 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <UiIcon
                    name={detailsOpen() ? "chevronDown" : "chevronRight"}
                    class="size-3 shrink-0 tint-muted-foreground"
                  />
                  <Text class="text-[11px] font-medium text-muted-foreground">
                    {presentation().detailsKeyCount > 0
                      ? `Parameters (${presentation().detailsKeyCount})`
                      : "Parameters"}
                  </Text>
                </HoverView>
                <If when={detailsOpen()}>
                  <View
                    testID={`approval-parameters-${targetRequestId}`}
                    class="min-w-0 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2"
                    selectable
                  >
                    <Scroll style={{ maxHeight: 140 }}>
                      <Text class="font-mono text-[11px] leading-relaxed text-muted-foreground">
                        {presentation().detailsPayload ?? ""}
                      </Text>
                    </Scroll>
                  </View>
                </If>
              </View>
            </If>
          </View>

          <If when={feedbackOpen()}>
            <View class="min-w-0 flex-row items-center gap-1.5">
              <BaseInput
                value={feedbackText()}
                onChange={({ value }) => feedbackText.set(value)}
                onSubmit={() => void respondApproval("decline")}
                placeholder="Optional feedback for decline…"
                autoFocus
                disabled={actionsDisabled()}
                testID={`feedback-${targetRequestId}`}
                class="h-7 flex-1 min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30"
              />
              <HoverButton
                variant="ghost"
                size="icon-xs"
                accessibilityLabel="Close feedback input"
                onPress={() => {
                  feedbackOpen.set(false);
                  feedbackText.set("");
                }}
                class="size-6 text-muted-foreground hover:text-foreground"
              ><UiIcon name="x" class="size-3 shrink-0 text-current" /></HoverButton>
            </View>
          </If>

          <If when={displayError() !== null}>
            <RequestErrorRow
              message={() => displayError() ?? ""}
              tone="error"
              testID={`approval-error-${targetRequestId}`}
              retryTestID={`approval-retry-${targetRequestId}`}
              canRetry={canRetryError}
              onRetry={retryLastAttempt}
              retryDisabled={actionsDisabled}
            />
          </If>

          <View class="min-w-0 flex-row flex-wrap items-center gap-1.5">
            <Button
              variant="default"
              size="sm"
              label={busy() ? "Submitting…" : awaitingSync() ? "Submitted" : "Approve"}
              disabled={actionsDisabled()}
              onPress={() => void respondApproval("accept")}
              testID={`approve-${targetRequestId}`}
              class={`h-7 gap-1.5 px-3 text-xs font-medium ${MONOCHROME_PRIMARY_BUTTON_CLASS}`}
              leading={busy() ? <Spinner class="size-3" /> : undefined}
            />
            <Button
              variant="outline"
              size="sm"
              label="Decline"
              disabled={actionsDisabled()}
              onPress={() => void respondApproval("decline")}
              testID={`deny-${targetRequestId}`}
              class={`h-7 px-2.5 text-xs font-medium ${SUBTLE_OUTLINE_BUTTON_CLASS}`}
            />
            <Button
              variant="ghost"
              size="xs"
              label={feedbackOpen() ? "Hide note" : "Add note"}
              disabled={actionsDisabled()}
              onPress={() => feedbackOpen.update((v) => !v)}
              testID={`feedback-toggle-${targetRequestId}`}
              class="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
            />
            <View class="flex-1" />
            <DropdownMenu
              open={moreMenuOpen()}
              onOpenChange={({ open }) => {
                if (open && actionsDisabled()) return;
                moreMenuOpen.set(open);
              }}
              side="top"
              align="end"
              sideOffset={4}
              contentClass="min-w-48"
              trigger={
                <HoverDropdownMenuTrigger
                  variant="ghost"
                  size="icon-sm"
                  accessibilityLabel="More approval options"
                  testID={`approval-more-${targetRequestId}`}
                  class="size-7 text-muted-foreground hover:bg-accent/70 hover:text-foreground"
                  classList={{ "pointer-events-none opacity-50": actionsDisabled() }}
                >
                  <UiIcon name="ellipsis" class="size-3.5 shrink-0 text-current" />
                </HoverDropdownMenuTrigger>
              }
            >
              <If when={canGrantPersistent("acceptForSession")}>
                <DropdownMenuItem
                  label={form()?.options.get("acceptForSession") ?? "Always allow this session"}
                  disabled={actionsDisabled()}
                  testID={`approval-accept-session-${targetRequestId}`}
                  onSelect={() => void respondApproval("acceptForSession")}
                />
              </If>
              <If when={canGrantPersistent("acceptAlways")}>
                <DropdownMenuItem
                  label={form()?.options.get("acceptAlways") ?? "Always allow"}
                  disabled={actionsDisabled()}
                  testID={`approval-accept-always-${targetRequestId}`}
                  onSelect={() => void respondApproval("acceptAlways")}
                />
              </If>
              <If when={canGrantPersistent("acceptAlways") || canGrantPersistent("acceptForSession")}>
                <DropdownMenuSeparator />
              </If>
              <DropdownMenuItem
                label="Cancel"
                variant="destructive"
                disabled={actionsDisabled()}
                testID={`approval-cancel-${targetRequestId}`}
                onSelect={() => void respondApproval("cancel")}
              />
            </DropdownMenu>
          </View>
        </View>
      </If>
      </CardContent>
    </Card>
  );
}
