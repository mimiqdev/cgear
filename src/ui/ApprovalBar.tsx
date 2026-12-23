import type { Accessor, Signal } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator } from "nsh/base";

import type {
  ApprovalDecision,
  DelegatedTaskRecord,
  EnvironmentId,
  RuntimeMode,
  RuntimeRequest,
  ThreadDetail,
  ThreadId,
  TurnItem,
  UserInputQuestion,
} from "../contracts";
import { CommandRejectedError, RpcHttpError, type ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
import {
  describeError,
  formatPayload,
  isQuestionRequest,
  requestKindLabel,
  requestStatusMeta,
  runtimeModeAllowed,
  runtimeModeLabel,
} from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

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
      readonly payloadKey: string;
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
  readonly entries: Map<string, RequestAttemptState>;
}

const approvalTrackers = new WeakMap<ClientRegistry, ApprovalTracker>();

function getApprovalTracker(registry: ClientRegistry): ApprovalTracker {
  let tracker = approvalTrackers.get(registry);
  if (tracker === undefined) {
    tracker = {
      revision: signal(0),
      entries: new Map(),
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
  return `${environmentId}\0${threadId}\0${requestId}`;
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
    <View
      testID={props.testID}
      class="flex-row items-start gap-2 rounded-lg border px-2.5 py-2"
      classList={{
        "border-red-500/30 bg-red-500/10 text-red-700 dark:border-red-400/30 dark:text-red-300":
          props.tone === "error",
        "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:text-amber-300":
          props.tone === "warning",
      }}
    >
      <Text class="flex-1 text-xs leading-relaxed select-text">{props.message()}</Text>
      <If when={props.onRetry !== undefined && props.retryTestID !== undefined && props.canRetry?.() === true}>
        <UiButton
          size="xs"
          variant="secondary"
          label="Retry"
          disabled={props.retryDisabled?.() === true}
          onPress={() => props.onRetry?.()}
          testID={props.retryTestID}
        />
      </If>
    </View>
  );
}

export interface ApprovalBarProps {
  registry: ClientRegistry;
  threadId?: ThreadId | null;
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
  const hasAny = computed(
    () =>
      currentEntries().length > 0 ||
      childEntries().length > 0 ||
      unloadedChildTasks().length > 0,
  );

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
        connection?.supervisor.unsubscribeThread(childThreadId);
      }
    };
  });

  // Prune resolved non-in-flight attempt state for the currently viewed thread/children
  // so a request reopened later by a server delivery failure starts cleanly.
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
      const prefix = `${envId}\0`;
      const keysToDelete: string[] = [];
      for (const [key, state] of tracker.entries) {
        if (state.inFlight || !key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const sep = rest.indexOf("\0");
        if (sep === -1) continue;
        const threadId = rest.slice(0, sep);
        if (trackedThreads.has(threadId) && !activePendingKeys.has(key)) {
          keysToDelete.push(key);
        }
      }
      for (const key of keysToDelete) {
        deleteAttemptState(tracker, key);
      }
    });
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
      <View class="shrink-0 bg-background px-4 pt-2 pb-1">
        <View class="w-full self-center gap-1.5" style={{ maxWidth: 736 }}>
          <Scroll style={{ maxHeight: 280 }} contentClass="gap-1.5">
            <Each of={currentEntries()} key={(entry) => entry.key}>
              {(entry) => (
                <RequestCard
                  registry={props.registry}
                  tracker={tracker}
                  environmentId={entry().environmentId}
                  threadId={entry().threadId}
                  requestId={entry().request.id}
                  request={() => entry().request}
                  threadName={() => entry().threadName}
                  isTargetValid={() =>
                    isMainTargetValid(entry().environmentId, entry().threadId)
                  }
                />
              )}
            </Each>

            <Each of={childEntries()} key={(entry) => entry.key}>
              {(entry) => (
                <RequestCard
                  registry={props.registry}
                  tracker={tracker}
                  environmentId={entry().environmentId}
                  threadId={entry().threadId}
                  requestId={entry().request.id}
                  request={() => entry().request}
                  threadName={() => entry().threadName}
                  isChild
                  isTargetValid={() =>
                    isChildTargetValid(
                      entry().environmentId,
                      entry().taskId ?? "",
                      entry().threadId,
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

            <Each of={unloadedChildTasks()} key={(task) => `${activeEnvId() ?? ""}\0${task.taskId}`}>
              {(task) => {
                const envId = activeEnvId();
                return (
                  <View class="flex-row items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5">
                    <UiIcon
                      name="alertCircle"
                      class="size-4 shrink-0 tint-amber-600 dark:tint-amber-400"
                    />
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text class="text-xs font-medium text-foreground truncate">
                        {task().title}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        Child delegation has a pending request. Loading details…
                      </Text>
                    </View>
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Open child"
                      onPress={() => {
                        if (envId !== null && props.registry.activeEnvironmentId() === envId) {
                          props.registry.selectThread(task().childThreadId);
                        }
                      }}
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
  isTargetValid: () => boolean;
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

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const drafts = signal<Record<string, QuestionDraft>>({});
  const questionStep = signal(0);
  const feedbackOpen = signal(false);
  const feedbackText = signal("");
  const localError = signal<string | null>(null);

  const attemptState = computed<RequestAttemptState | null>(() => {
    props.tracker.revision();
    return props.tracker.entries.get(targetKey) ?? null;
  });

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
  const isLastStep = computed(() => {
    const total = totalQuestions();
    return total <= 1 || safeStep() >= total - 1;
  });
  const status = computed(() => requestStatusMeta(props.request().status));

  effect(() => {
    const total = totalQuestions();
    if (total === 0 && questionStep() !== 0) questionStep.set(0);
    else if (total > 0 && questionStep() >= total) questionStep.set(total - 1);
  });

  const draftFor = (questionId: string): QuestionDraft =>
    drafts()[questionId] ?? { selected: [], custom: "" };

  const updateDraft = (questionId: string, next: QuestionDraft) => {
    drafts.update((current) => ({ ...current, [questionId]: next }));
  };

  const hasAnswerFor = (question: UserInputQuestion): boolean => {
    const current = draftFor(question.id);
    if (question.allowCustomAnswer !== false && current.custom.trim() !== "") return true;
    return current.selected.length > 0;
  };

  const toggleOption = (question: UserInputQuestion, value: string) => {
    if (actionsDisabled()) return;
    const current = draftFor(question.id);
    if (question.multiSelect) {
      const selected = current.selected.includes(value)
        ? current.selected.filter((entry) => entry !== value)
        : [...current.selected, value];
      updateDraft(question.id, { selected, custom: current.custom });
    } else {
      updateDraft(question.id, { selected: [value], custom: "" });
      localError.set(null);
      if (safeStep() < totalQuestions() - 1) {
        questionStep.update((idx) => Math.min(idx + 1, totalQuestions() - 1));
      }
    }
  };

  const updateCustom = (questionId: string, text: string) => {
    const current = draftFor(questionId);
    updateDraft(questionId, {
      selected: text.trim() !== "" ? [] : current.selected,
      custom: text,
    });
  };

  const isOptionSelected = (question: UserInputQuestion, value: string): boolean => {
    const current = draftFor(question.id);
    if (question.allowCustomAnswer !== false && current.custom.trim() !== "") return false;
    return current.selected.includes(value);
  };

  const optionValue = (question: UserInputQuestion, optionIndex: number): string => {
    const option = question.options[optionIndex];
    return option?.value ?? option?.label ?? "";
  };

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

    const commandId =
      existing !== undefined &&
      existing.pendingCommandId !== null &&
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
      state.lastAttempt = attempt;
      state.pendingCommandId = commandId;
      state.pendingPayloadKey = attempt.payloadKey;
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
          state.error = classified.message;
          state.retryable = classified.retryable;
          state.stale = classified.stale;
          if (!classified.keepCommandId) {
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
        state.error = classified.message;
        state.retryable = classified.retryable;
        state.stale = classified.stale;
        if (!classified.keepCommandId) {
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
        const custom = current.custom.trim();
        let answer: string | string[] | null = null;
        if (question.allowCustomAnswer !== false && custom !== "") {
          answer = custom;
        } else if (question.multiSelect) {
          answer = current.selected.length > 0 ? current.selected : null;
        } else if (current.selected.length > 0) {
          answer = current.selected[0] ?? null;
        }
        const field = form()?.fields.get(question.id);
        if (answer === null && field?.required === false) continue;
        if (field && Array.isArray(answer) && (answer.length < field.min || answer.length > field.max)) {
          questionStep.set(idx);
          localError.set(answer.length < field.min
            ? `Choose at least ${field.min} options.` : `Choose at most ${field.max} options.`);
          return;
        }
        if (answer === null) {
          questionStep.set(idx);
          localError.set(`Answer "${question.header || question.question}" before submitting.`);
          return;
        }
        answers[question.id] = answer;
      }
    }
    await dispatchAttempt({
      kind: "answers",
      answers,
      payloadKey: answersPayloadKey(answers),
    });
  };

  const retryLastAttempt = () => {
    const last = attemptState()?.lastAttempt ?? null;
    if (last === null || !canRetryError()) return;
    void dispatchAttempt(last);
  };

  return (
    <View
      testID={`approval-card-${targetRequestId}`}
      class="gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5"
    >
      <View class="flex-row items-center gap-2">
        <UiIcon
          name="alertCircle"
          class="size-3.5 shrink-0 tint-amber-600 dark:tint-amber-400"
        />
        <Text class="text-xs font-semibold text-foreground">
          {requestKindLabel(props.request().kind)}
        </Text>
        <If when={props.isChild === true}>
          <UiBadge label={props.threadName()} tone="warning" />
        </If>
        <If when={props.request().toolName}>
          {(toolName) => (
            <Text class="truncate text-xs font-mono text-muted-foreground">
              {toolName()}
            </Text>
          )}
        </If>
        <View class="flex-1" />
        <If when={questionMode() && totalQuestions() > 1}>
          <Text
            testID={`question-stepper-${targetRequestId}`}
            class="shrink-0 rounded-full bg-background/70 px-2 py-0.5 text-xs font-mono text-foreground"
          >
            {`${safeStep() + 1} / ${totalQuestions()}`}
          </Text>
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
        <If when={props.isChild === true && props.onJump !== undefined}>
          <UiButton
            size="xs"
            variant="ghost"
            label="Open child"
            onPress={() => props.onJump?.()}
            testID="approval-open-child"
          />
        </If>
      </View>

      <If when={modeCeilingExceeded()}>
        <View testID={`approval-mode-limit-${targetRequestId}`}>
          <UiErrorBanner
            tone="warning"
            message={`This session (${runtimeModeLabel(callerMaxMode())}) cannot respond to a ${runtimeModeLabel(requestRuntimeMode())} request.`}
          />
        </View>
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
                  <Text class="text-sm text-foreground">{prompt()}</Text>
                )}
              </If>
              <Input
                value={draftFor("__fallback").custom}
                onChange={({ value }) => updateCustom("__fallback", value)}
                onSubmit={() => void submitAnswers()}
                placeholder="Type your answer…"
                disabled={actionsDisabled()}
                testID={`answer-fallback-${targetRequestId}`}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
            </View>
          </If>

          <If when={activeQuestion()}>
            {(question) => (
              <View class="gap-2">
                <View class="gap-0.5">
                  <If when={question().header !== ""}>
                    <Text class="text-xs font-medium text-muted-foreground">
                      {question().header}{form()?.fields.get(question().id)?.required === false ? " (optional)" : ""}
                    </Text>
                  </If>
                  <View selectable>
                    <Text class="text-sm text-foreground">{question().question}</Text>
                  </View>
                </View>

                <If when={question().options.length > 0}>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each
                      of={question().options}
                      key={(option) => `${question().id}:${option.value ?? option.label}`}
                    >
                      {(option, index) => (
                        <Button
                          disabled={actionsDisabled()}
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
                          class="flex-row items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition active:opacity-80 disabled:opacity-40"
                          classList={{
                            "border-primary bg-primary/15 text-foreground": isOptionSelected(
                              question(),
                              optionValue(question(), index()),
                            ),
                            "border-border/80 bg-background/80 text-foreground hover:bg-accent/70":
                              !isOptionSelected(
                                question(),
                                optionValue(question(), index()),
                              ),
                          }}
                        >
                          <View
                            class="size-3 shrink-0 border"
                            classList={{
                              "rounded-full": !question().multiSelect,
                              "rounded-sm": question().multiSelect,
                              "border-primary bg-primary": isOptionSelected(
                                question(),
                                optionValue(question(), index()),
                              ),
                              "border-muted-foreground": !isOptionSelected(
                                question(),
                                optionValue(question(), index()),
                              ),
                            }}
                          />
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
                              <Text class="text-xs text-muted-foreground">
                                {option().description}
                              </Text>
                            </If>
                          </View>
                        </Button>
                      )}
                    </Each>
                  </View>
                </If>

                <If when={question().allowCustomAnswer !== false}>
                  <Input
                    value={draftFor(question().id).custom}
                    onChange={({ value }) => updateCustom(question().id, value)}
                    placeholder="Or type a custom answer…"
                    disabled={actionsDisabled()}
                    testID={`answer-custom-${targetRequestId}-${question().id}`}
                    class="w-full rounded-md border border-input bg-background/90 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                </If>
              </View>
            )}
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

          <View class="flex-row items-center gap-2">
            <If when={totalQuestions() > 1}>
              <UiButton
                variant="secondary"
                size="xs"
                label="Previous"
                disabled={safeStep() <= 0 || busy() || awaitingSync()}
                onPress={() => {
                  localError.set(null);
                  questionStep.update((idx) => Math.max(0, idx - 1));
                }}
                testID={`question-prev-${targetRequestId}`}
              />
              <If when={!isLastStep()}>
                <UiButton
                  variant="secondary"
                  size="xs"
                  label="Next"
                  disabled={busy() || awaitingSync()}
                  onPress={() => {
                    localError.set(null);
                    questionStep.update((idx) =>
                      Math.min(totalQuestions() - 1, idx + 1),
                    );
                  }}
                  testID={`question-next-${targetRequestId}`}
                />
              </If>
              <View class="flex-row items-center gap-1 px-1">
                <Each of={questions()} key={(q) => `dot:${q.id}`}>
                  {(q, idx) => (
                    <View
                      class="size-1.5 rounded-full"
                      classList={{
                        "bg-primary": idx() === safeStep(),
                        "bg-amber-600/70": idx() !== safeStep() && hasAnswerFor(q()),
                        "bg-muted-foreground/30":
                          idx() !== safeStep() && !hasAnswerFor(q()),
                      }}
                    />
                  )}
                </Each>
              </View>
            </If>
            <View class="flex-1" />
            <If when={form() !== null}>
              <UiButton variant="ghost" size="xs" label="Cancel" disabled={actionsDisabled()}
                testID={`question-cancel-${targetRequestId}`} onPress={() => void respondApproval("cancel")} />
              <UiButton variant="secondary" size="xs" label="Decline" disabled={actionsDisabled()}
                testID={`question-decline-${targetRequestId}`} onPress={() => void respondApproval("decline")} />
            </If>
            <If when={isLastStep()}>
              <UiButton
                variant="primary"
                size="sm"
                label={busy() ? "Submitting…" : awaitingSync() ? "Submitted" : "Submit answer"}
                busy={busy()}
                disabled={actionsDisabled()}
                onPress={() => void submitAnswers()}
                testID={`submit-answer-${targetRequestId}`}
              />
            </If>
          </View>
        </View>
      </If>

      <If when={!questionMode()}>
        <View class="gap-2">
          <View class="gap-1">
            <If when={props.request().prompt}>
              {(prompt) => (
                <View selectable>
                  <Text class="text-sm text-foreground">{prompt()}</Text>
                </View>
              )}
            </If>
            <If when={props.request().reason}>
              {(reason) => (
                <Text class="text-xs text-muted-foreground select-text">{reason()}</Text>
              )}
            </If>
            <If when={form() === null && props.request().input !== undefined}>
              <View
                class="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5"
                selectable
              >
                <Scroll style={{ maxHeight: 110 }}>
                  <Text class="text-xs font-mono text-foreground">
                    {formatPayload(props.request().input)}
                  </Text>
                </Scroll>
              </View>
            </If>
          </View>

          <If when={feedbackOpen()}>
            <View class="flex-row items-center gap-1.5">
              <Input
                value={feedbackText()}
                onChange={({ value }) => feedbackText.set(value)}
                onSubmit={() => void respondApproval("decline")}
                placeholder="Optional feedback for decline…"
                autoFocus
                disabled={actionsDisabled()}
                testID={`feedback-${targetRequestId}`}
                class="h-7 flex-1 min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close feedback input"
                onPress={() => {
                  feedbackOpen.set(false);
                  feedbackText.set("");
                }}
              />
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

          <View class="flex-row items-center gap-1.5">
            <UiButton
              variant="primary"
              size="sm"
              label={busy() ? "Submitting…" : awaitingSync() ? "Submitted" : "Approve"}
              busy={busy()}
              disabled={actionsDisabled()}
              onPress={() => void respondApproval("accept")}
              testID={`approve-${targetRequestId}`}
            />
            <UiButton
              variant="secondary"
              size="sm"
              label="Decline"
              disabled={actionsDisabled()}
              onPress={() => void respondApproval("decline")}
              testID={`deny-${targetRequestId}`}
            />
            <UiButton
              variant="ghost"
              size="xs"
              label={feedbackOpen() ? "Hide note" : "Add note"}
              disabled={actionsDisabled()}
              onPress={() => feedbackOpen.update((v) => !v)}
              testID={`feedback-toggle-${targetRequestId}`}
            />
            <View class="flex-1" />
            <Menu
              placement="top"
              align="end"
              offset={4}
              popupClass="min-w-48 overflow-hidden rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-lg"
              trigger={
                <Button
                  disabled={actionsDisabled()}
                  accessibilityLabel="More approval options"
                  testID={`approval-more-${targetRequestId}`}
                  class="size-7 items-center justify-center rounded-md border border-border/70 bg-background/70 transition hover:bg-accent/80 active:opacity-80 disabled:opacity-40"
                >
                  <UiIcon name="ellipsis" class="size-3.5 shrink-0 tint-foreground" />
                </Button>
              }
            >
              <If when={canGrantPersistent("acceptForSession")}>
                <MenuItem
                  disabled={actionsDisabled()}
                  testID={`approval-accept-session-${targetRequestId}`}
                  onSelect={() => void respondApproval("acceptForSession")}
                  class="rounded-md px-2.5 py-1.5 text-xs text-foreground hover:bg-accent focus:bg-accent"
                >
                  <Text class="text-xs text-foreground">{form()?.options.get("acceptForSession") ?? "Always allow this session"}</Text>
                </MenuItem>
              </If>
              <If when={canGrantPersistent("acceptAlways")}>
                <MenuItem
                  disabled={actionsDisabled()}
                  testID={`approval-accept-always-${targetRequestId}`}
                  onSelect={() => void respondApproval("acceptAlways")}
                  class="rounded-md px-2.5 py-1.5 text-xs text-foreground hover:bg-accent focus:bg-accent"
                >
                  <Text class="text-xs text-foreground">{form()?.options.get("acceptAlways") ?? "Always allow"}</Text>
                </MenuItem>
              </If>
              <If when={canGrantPersistent("acceptAlways") || canGrantPersistent("acceptForSession")}>
                <MenuSeparator class="my-1 border-t border-border/60" />
              </If>
              <MenuItem
                disabled={actionsDisabled()}
                destructive
                testID={`approval-cancel-${targetRequestId}`}
                onSelect={() => void respondApproval("cancel")}
                class="rounded-md px-2.5 py-1.5 text-xs text-foreground hover:bg-accent focus:bg-accent data-destructive:text-red-600 dark:data-destructive:text-red-400"
              >
                <Text class="text-xs">Cancel</Text>
              </MenuItem>
            </Menu>
          </View>
        </View>
      </If>
    </View>
  );
}
