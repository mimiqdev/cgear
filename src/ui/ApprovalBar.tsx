import type { Accessor } from "nsh";
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Input, Menu, MenuItem, MenuSeparator } from "nsh/base";

import type {
  ApprovalDecision,
  DelegatedTaskRecord,
  RuntimeRequest,
  ThreadId,
  UserInputQuestion,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon, UiIconButton } from "./icons";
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
  threadId?: ThreadId | null;
}

export function ApprovalBar(props: ApprovalBarProps) {
  const childPending = signal<ChildPendingEntry[]>([]);

  const store = computed(() => props.registry.activeStore());
  const detail = computed(() =>
    props.threadId !== undefined
      ? props.threadId !== null
        ? (store()?.getThreadDetail(props.threadId) ?? null)
        : null
      : (store()?.activeThreadDetail() ?? null),
  );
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
      <View class="shrink-0 bg-background px-4 pt-2 pb-1">
        <View class="w-full self-center gap-1.5" style={{ maxWidth: 736 }}>
          <Scroll style={{ maxHeight: 280 }} contentClass="gap-1.5">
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
                    onPress={() => props.registry.selectThread(task().childThreadId)}
                  />
                </View>
              )}
            </Each>
          </Scroll>
        </View>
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
  const questionStep = signal(0);
  const feedbackOpen = signal(false);
  const feedbackText = signal("");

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
    const current = draftFor(question.id);
    if (question.multiSelect) {
      const selected = current.selected.includes(value)
        ? current.selected.filter((entry) => entry !== value)
        : [...current.selected, value];
      updateDraft(question.id, { selected, custom: current.custom });
    } else {
      updateDraft(question.id, { selected: [value], custom: "" });
      error.set(null);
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

  const respondApproval = async (decision: ApprovalDecision) => {
    if (busy()) return;
    const environmentId = props.registry.activeEnvironmentId();
    if (environmentId === null) {
      error.set("No active environment.");
      return;
    }
    const note = feedbackText().trim();
    busy.set(true);
    error.set(null);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runtimeRequestRespond",
        threadId: props.threadId,
        requestId: props.request().id,
        decision,
        ...(note !== "" ? { feedback: note } : {}),
        answeredBy: "user",
      });
      feedbackOpen.set(false);
      feedbackText.set("");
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
        if (answer === null) {
          questionStep.set(idx);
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
      testID={`approval-card-${props.request().id}`}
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
          <UiBadge label={props.threadName} tone="warning" />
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
            testID={`question-stepper-${props.request().id}`}
            class="shrink-0 rounded-full bg-background/70 px-2 py-0.5 text-xs font-mono text-foreground"
          >
            {`${safeStep() + 1} / ${totalQuestions()}`}
          </Text>
        </If>
        <If when={props.request().status !== "pending"}>
          <UiBadge label={status().label} tone={status().tone} />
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
                testID={`answer-fallback-${props.request().id}`}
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
                      {question().header}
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
                          class="flex-row items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition active:opacity-80"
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
                    testID={`answer-custom-${props.request().id}-${question().id}`}
                    class="w-full rounded-md border border-input bg-background/90 px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                  />
                </If>
              </View>
            )}
          </If>

          <UiErrorBanner message={error()} />

          <View class="flex-row items-center gap-2">
            <If when={totalQuestions() > 1}>
              <UiButton
                variant="secondary"
                size="xs"
                label="Previous"
                disabled={safeStep() <= 0 || busy()}
                onPress={() => {
                  error.set(null);
                  questionStep.update((idx) => Math.max(0, idx - 1));
                }}
                testID={`question-prev-${props.request().id}`}
              />
              <If when={!isLastStep()}>
                <UiButton
                  variant="secondary"
                  size="xs"
                  label="Next"
                  disabled={busy()}
                  onPress={() => {
                    error.set(null);
                    questionStep.update((idx) =>
                      Math.min(totalQuestions() - 1, idx + 1),
                    );
                  }}
                  testID={`question-next-${props.request().id}`}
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
            <If when={isLastStep()}>
              <UiButton
                variant="primary"
                size="sm"
                label={busy() ? "Submitting…" : "Submit answer"}
                busy={busy()}
                disabled={busy()}
                onPress={() => void submitAnswers()}
                testID={`submit-answer-${props.request().id}`}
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
            <If when={props.request().input !== undefined}>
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
                testID={`feedback-${props.request().id}`}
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

          <UiErrorBanner message={error()} />

          <View class="flex-row items-center gap-1.5">
            <UiButton
              variant="primary"
              size="sm"
              label={busy() ? "Submitting…" : "Approve"}
              busy={busy()}
              disabled={busy()}
              onPress={() => void respondApproval("accept")}
              testID={`approve-${props.request().id}`}
            />
            <UiButton
              variant="secondary"
              size="sm"
              label="Decline"
              disabled={busy()}
              onPress={() => void respondApproval("decline")}
              testID={`deny-${props.request().id}`}
            />
            <UiButton
              variant="ghost"
              size="xs"
              label={feedbackOpen() ? "Hide note" : "Add note"}
              disabled={busy()}
              onPress={() => feedbackOpen.update((v) => !v)}
              testID={`feedback-toggle-${props.request().id}`}
            />
            <View class="flex-1" />
            <Menu
              placement="top"
              align="end"
              offset={4}
              popupClass="min-w-48 overflow-hidden rounded-lg border border-border/80 bg-popover p-1 text-popover-foreground shadow-lg"
              trigger={
                <Button
                  disabled={busy()}
                  accessibilityLabel="More approval options"
                  testID={`approval-more-${props.request().id}`}
                  class="size-7 items-center justify-center rounded-md border border-border/70 bg-background/70 transition hover:bg-accent/80 active:opacity-80 disabled:opacity-40"
                >
                  <UiIcon name="ellipsis" class="size-3.5 shrink-0 tint-foreground" />
                </Button>
              }
            >
              <MenuItem
                disabled={busy()}
                onSelect={() => void respondApproval("acceptForSession")}
                class="rounded-md px-2.5 py-1.5 text-xs text-foreground hover:bg-accent focus:bg-accent"
              >
                <Text class="text-xs text-foreground">Always allow this session</Text>
              </MenuItem>
              <MenuItem
                disabled={busy()}
                onSelect={() => void respondApproval("acceptAlways")}
                class="rounded-md px-2.5 py-1.5 text-xs text-foreground hover:bg-accent focus:bg-accent"
              >
                <Text class="text-xs text-foreground">Always allow</Text>
              </MenuItem>
              <MenuSeparator class="my-1 border-t border-border/60" />
              <MenuItem
                disabled={busy()}
                destructive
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
