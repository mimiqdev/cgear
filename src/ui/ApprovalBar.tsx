import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";

import type {
  ApprovalDecision,
  DelegatedTaskRecord,
  RuntimeRequest,
  UserInputQuestion,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  describeError,
  dispatchChecked,
  formatPayload,
  isQuestionRequest,
  requestKindLabel,
  requestStatusMeta,
} from "./logic";
import { UiBadge, UiButton, UiErrorBanner } from "./primitives";

interface ChildPendingEntry {
  readonly task: DelegatedTaskRecord;
  readonly request: RuntimeRequest;
}

interface QuestionDraft {
  readonly selected: string[];
  readonly custom: string;
}

export interface ApprovalBarProps {
  registry: ClientRegistry;
}

export function ApprovalBar(props: ApprovalBarProps) {
  const childPending = signal<ChildPendingEntry[]>([]);

  const store = computed(() => props.registry.activeStore());
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const currentRequests = computed(() => detail()?.pendingRequests ?? []);
  const childAttention = computed(() => {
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
          `${task.childThreadId}:${task.hasPendingApproval ? "a" : ""}${
            task.hasPendingQuestion ? "q" : ""
          }`,
      )
      .sort()
      .join("|"),
  );
  const unloadedChildTasks = computed(() => {
    const loadedTaskIds = new Set(childPending().map((entry) => entry.task.taskId));
    return childAttention().filter((task) => !loadedTaskIds.has(task.taskId));
  });
  const hasAny = computed(
    () =>
      currentRequests().length > 0 ||
      childPending().length > 0 ||
      unloadedChildTasks().length > 0,
  );

  let lastChildSignature = "";
  effect(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const key = childAttentionKey();
    if (environmentId === null || key === "") {
      childPending.set([]);
      lastChildSignature = "";
      return;
    }
    const connection = props.registry.getConnection(environmentId);
    const wanted = new Set<string>();
    for (const task of untracked(() => childAttention())) {
      wanted.add(task.childThreadId);
    }
    for (const childThreadId of wanted) {
      connection?.supervisor.subscribeThread(childThreadId);
    }

    const collect = () => {
      const tasks = untracked(() => childAttention());
      const environmentStore = untracked(() => store());
      const entries: ChildPendingEntry[] = [];
      for (const task of tasks) {
        const childDetail = environmentStore?.getThreadDetail(task.childThreadId) ?? null;
        for (const request of childDetail?.pendingRequests ?? []) {
          entries.push({ task, request });
        }
      }
      const signature = entries
        .map((entry) => `${entry.task.taskId}:${entry.request.id}:${entry.request.status}`)
        .join("|");
      if (signature !== lastChildSignature) {
        lastChildSignature = signature;
        childPending.set(entries);
      }
    };

    collect();
    const timer = setInterval(collect, 200);
    return () => {
      clearInterval(timer);
      for (const childThreadId of wanted) {
        connection?.supervisor.unsubscribeThread(childThreadId);
      }
      lastChildSignature = "";
    };
  });

  return (
    <If when={hasAny()}>
      <View class="shrink-0 border-t border-border bg-muted/30">
        <Scroll style={{ maxHeight: 340 }} contentClass="gap-2 p-3">
          <Each of={currentRequests()} key={(request) => request.id}>
            {(request) => (
              <RequestCard
                registry={props.registry}
                request={request}
                threadId={detail()?.thread.id ?? ""}
                threadName={detail()?.thread.title ?? "Current thread"}
              />
            )}
          </Each>

          <Each
            of={childPending()}
            key={(entry) => `${entry.task.taskId}:${entry.request.id}`}
          >
            {(entry) => (
              <RequestCard
                registry={props.registry}
                request={() => entry().request}
                threadId={entry().task.childThreadId}
                threadName={entry().task.title}
                isChild
                onJump={() => props.registry.selectThread(entry().task.childThreadId)}
              />
            )}
          </Each>

          <Each of={unloadedChildTasks()} key={(task) => task.taskId}>
            {(task) => (
              <View class="flex-row items-center gap-2 rounded-lg border border-amber-500/40 bg-card px-3 py-2.5">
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
                  label="Open child thread"
                  onPress={() => props.registry.selectThread(task().childThreadId)}
                />
              </View>
            )}
          </Each>
        </Scroll>
      </View>
    </If>
  );
}

interface RequestCardProps {
  registry: ClientRegistry;
  request: Accessor<RuntimeRequest>;
  threadId: string;
  threadName: string;
  isChild?: boolean;
  onJump?: () => void;
}

function RequestCard(props: RequestCardProps) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const drafts = signal<Record<string, QuestionDraft>>({});

  const questionMode = computed(() => isQuestionRequest(props.request()));
  const questions = computed(() => props.request().questions ?? []);
  const status = computed(() => requestStatusMeta(props.request().status));

  const draftFor = (questionId: string): QuestionDraft =>
    drafts()[questionId] ?? { selected: [], custom: "" };

  const updateDraft = (questionId: string, next: QuestionDraft) => {
    drafts.update((current) => ({ ...current, [questionId]: next }));
  };

  const toggleOption = (question: UserInputQuestion, value: string) => {
    const current = draftFor(question.id);
    if (question.multiSelect) {
      const selected = current.selected.includes(value)
        ? current.selected.filter((entry) => entry !== value)
        : [...current.selected, value];
      updateDraft(question.id, { selected, custom: current.custom });
    } else {
      updateDraft(question.id, { selected: [value], custom: "" });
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

  const respondApproval = async (decision: ApprovalDecision) => {
    if (busy()) return;
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId === null) {
      error.set("No active environment.");
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runtimeRequestRespond",
        threadId: props.threadId,
        requestId: props.request().id,
        decision,
        answeredBy: "user",
      });
    } catch (respondError) {
      error.set(describeError(respondError));
    } finally {
      busy.set(false);
    }
  };

  const submitAnswers = async () => {
    if (busy()) return;
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId === null) {
      error.set("No active environment.");
      return;
    }
    const request = props.request();
    const questionList = request.questions ?? [];
    let answers: Record<string, unknown>;
    if (questionList.length === 0) {
      const text = draftFor("__fallback").custom.trim();
      if (text === "") {
        error.set("Type an answer before submitting.");
        return;
      }
      answers = { value: text };
    } else {
      answers = {};
      for (const question of questionList) {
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
        if (answer === null) {
          error.set(`Answer "${question.header || question.question}" before submitting.`);
          return;
        }
        answers[question.id] = answer;
      }
    }
    busy.set(true);
    error.set(null);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runtimeRequestRespond",
        threadId: props.threadId,
        requestId: request.id,
        answers,
        answeredBy: "user",
      });
    } catch (respondError) {
      error.set(describeError(respondError));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View
      class="gap-2 rounded-lg border bg-card px-3 py-2.5"
      classList={{
        "border-amber-500/40": props.request().status === "pending",
        "border-border": props.request().status !== "pending",
      }}
    >
      <View class="flex-row flex-wrap items-center gap-2">
        <UiBadge
          label={props.isChild ? "Child delegation" : "Current thread"}
          tone={props.isChild ? "warning" : "info"}
        />
        <Text class="flex-1 min-w-0 text-xs text-muted-foreground truncate">
          {`Thread: ${props.threadName}`}
        </Text>
        <If when={props.isChild === true && props.onJump !== undefined}>
          <UiButton
            size="xs"
            variant="secondary"
            label="Open child thread"
            onPress={() => props.onJump?.()}
            testID="approval-open-child"
          />
        </If>
      </View>

      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-sm font-semibold text-foreground">
          {requestKindLabel(props.request().kind)}
        </Text>
        <UiBadge label={status().label} tone={status().tone} />
      </View>

      <If when={questionMode()}>
        <View class="gap-2">
          <If when={questions().length === 0}>
            <View class="gap-1">
              <Text class="text-xs font-medium text-muted-foreground">Your answer</Text>
              <Input
                value={draftFor("__fallback").custom}
                onChange={({ value }) => updateCustom("__fallback", value)}
                placeholder="Type your answer…"
                testID={`answer-fallback-${props.request().id}`}
                class="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
              />
            </View>
          </If>

          <Each of={questions()} key={(question) => question.id}>
            {(question) => (
              <View class="gap-2 rounded-md border border-border bg-background/80 p-2.5">
                <View class="gap-0.5">
                  <Text class="text-xs font-medium text-muted-foreground">
                    {question().header}
                  </Text>
                  <View selectable>
                    <Text class="text-sm text-foreground">{question().question}</Text>
                  </View>
                </View>

                <If when={question().options.length > 0}>
                  <View class="gap-1">
                    <Each
                      of={question().options}
                      key={(option) => option.value ?? option.label}
                    >
                      {(option, index) => (
                        <Button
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
                          class="flex-row items-start gap-2 rounded-md border px-2.5 py-2 text-left hover:bg-accent"
                          classList={{
                            "border-primary bg-primary/10": isOptionSelected(
                              question(),
                              optionValue(question(), index()),
                            ),
                            "border-border bg-card": !isOptionSelected(
                              question(),
                              optionValue(question(), index()),
                            ),
                          }}
                        >
                          <View
                            class="mt-0.5 size-3.5 shrink-0 border border-muted-foreground"
                            classList={{
                              "rounded-full": !question().multiSelect,
                              "rounded-sm": question().multiSelect,
                              "border-primary bg-primary": isOptionSelected(
                                question(),
                                optionValue(question(), index()),
                              ),
                            }}
                          />
                          <View class="flex-1 min-w-0 gap-0.5">
                            <Text class="text-sm font-medium text-foreground">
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
                    multiline
                    testID={`answer-custom-${props.request().id}-${question().id}`}
                    class="min-h-10 w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                  />
                </If>
              </View>
            )}
          </Each>

          <UiErrorBanner message={error()} />

          <View class="flex-row flex-wrap items-center gap-2">
            <UiButton
              variant="primary"
              size="sm"
              label={busy() ? "Submitting…" : "Submit answer"}
              busy={busy()}
              disabled={busy()}
              onPress={() => void submitAnswers()}
              testID={`submit-answer-${props.request().id}`}
            />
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
            <If when={props.request().toolName}>
              {(toolName) => (
                <Text class="text-xs text-muted-foreground">{`Tool: ${toolName()}`}</Text>
              )}
            </If>
            <If when={props.request().input !== undefined}>
              <View class="rounded-md border border-border bg-muted/50 p-2" selectable>
                <Text class="text-xs font-mono text-foreground">
                  {formatPayload(props.request().input)}
                </Text>
              </View>
            </If>
          </View>

          <UiErrorBanner message={error()} />

          <View class="flex-row flex-wrap items-center gap-2">
            <UiButton
              variant="secondary"
              size="sm"
              label="Deny"
              style={{ flex: 1, minWidth: 96 }}
              disabled={busy()}
              onPress={() => void respondApproval("decline")}
              testID={`deny-${props.request().id}`}
            />
            <UiButton
              variant="primary"
              size="sm"
              label={busy() ? "Submitting…" : "Approve"}
              style={{ flex: 1, minWidth: 96 }}
              busy={busy()}
              disabled={busy()}
              onPress={() => void respondApproval("accept")}
              testID={`approve-${props.request().id}`}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
