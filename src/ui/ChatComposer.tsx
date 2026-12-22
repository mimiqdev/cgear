import type { InputRef } from "nsh";
import { computed, effect, signal, Text, View } from "nsh";
import { Input, Select } from "nsh/base";

import type { ModelSelection, RuntimeMode } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  PI_THINKING_LEVELS,
  RUNTIME_MODES,
  decodeModelValue,
  defaultThinkingForModel,
  describeError,
  dispatchChecked,
  effectiveRuntimeModeCeiling,
  encodeModelValue,
  environmentById,
  findModelInfo,
  findModelInfoForSelection,
  modelLabelForSelection,
  modelSelectItems,
  runtimeModeAllowed,
  runtimeModeLabel,
  thinkingLabel,
  thinkingLevelsForModel,
  withThinkingLevel,
} from "./logic";
import { SelectTrigger, UiButton, UiErrorBanner } from "./primitives";

export interface ChatComposerProps {
  registry: ClientRegistry;
}

export function ChatComposer(props: ChatComposerProps) {
  const draft = signal("");
  const busyAction = signal<string | null>(null);
  const error = signal<string | null>(null);
  let composerInput: InputRef | undefined;

  const store = computed(() => props.registry.activeStore());
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const threads = computed(() => store()?.threads() ?? []);
  const activeThread = computed(() => {
    const threadId = props.registry.activeThreadId();
    if (threadId === null) return null;
    const currentDetail = detail();
    if (currentDetail !== null && currentDetail.thread.id === threadId) {
      return currentDetail.thread;
    }
    return threads().find((thread) => thread.id === threadId) ?? null;
  });
  const environments = computed(() => props.registry.environments());
  const savedEnvironment = computed(() =>
    environmentById(environments(), props.registry.activeEnvironmentId()),
  );

  effect(() => {
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    error.set(null);
    if (environmentId === null || threadId === null) {
      draft.set("");
      return;
    }
    draft.set(props.registry.getDraft(environmentId, threadId));
  });

  const modelSelection = computed(() => activeThread()?.modelSelection ?? null);
  const modelItems = computed(() => modelSelectItems(store(), modelSelection()));
  const modelValue = computed(() => {
    const selection = modelSelection();
    if (selection === null) return "";
    return encodeModelValue(selection.instanceId, selection.model);
  });
  const modelInfo = computed(() => findModelInfoForSelection(store(), modelSelection()));
  const thinkingValue = computed(() => {
    const selection = modelSelection();
    if (selection === null) return "off";
    const explicit = selection.options?.find((entry) => entry.id === "thinking");
    if (explicit !== undefined && typeof explicit.value === "string") return explicit.value;
    return defaultThinkingForModel(modelInfo()) ?? "off";
  });
  const thinkingItems = computed(() => {
    const allowed = thinkingLevelsForModel(modelInfo());
    const current = thinkingValue();
    return PI_THINKING_LEVELS.map((level) => {
      const unsupported = allowed !== null && !allowed.includes(level);
      const disabled = unsupported && level !== current;
      return {
        value: level,
        title: unsupported ? `${thinkingLabel(level)} (not supported)` : thinkingLabel(level),
        disabled,
      };
    });
  });
  const runtimeCeiling = computed(() =>
    effectiveRuntimeModeCeiling(savedEnvironment(), activeThread(), threads()),
  );
  const runtimeValue = computed<RuntimeMode>(
    () => activeThread()?.runtimeMode ?? "approval-required",
  );
  const runtimeItems = computed(() => {
    const ceiling = runtimeCeiling();
    return RUNTIME_MODES.map((mode) => {
      const allowed = runtimeModeAllowed(mode, ceiling);
      return {
        value: mode,
        title: allowed
          ? runtimeModeLabel(mode)
          : `${runtimeModeLabel(mode)} (blocked by session limit)`,
        disabled: !allowed,
      };
    });
  });
  const running = computed(() => {
    const thread = activeThread();
    if (thread === null) return false;
    return thread.status === "running" || thread.status === "waiting_approval";
  });

  const changeDraft = (value: string) => {
    draft.set(value);
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (environmentId !== null && threadId !== null) {
      void props.registry
        .setDraft(environmentId, threadId, value)
        .catch((persistError) => error.set(describeError(persistError)));
    }
  };

  const clearComposer = () => {
    draft.set("");
    composerInput?.commitComposition();
    const environmentId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (environmentId !== null && threadId !== null) {
      void props.registry.clearDraft(environmentId, threadId).catch(() => undefined);
    }
  };

  const updateThread = async (patch: {
    modelSelection?: ModelSelection;
    runtimeMode?: RuntimeMode;
  }) => {
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    error.set(null);
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "threadUpdate",
        threadId: thread.id,
        ...patch,
      });
    } catch (updateError) {
      error.set(describeError(updateError));
    }
  };

  const changeModel = (value: string | null) => {
    if (value === null) return;
    const parsed = decodeModelValue(value);
    if (parsed === null) return;
    const thread = activeThread();
    if (thread === null) return;
    const info = findModelInfo(store(), parsed.instanceId, parsed.model);
    const allowed = thinkingLevelsForModel(info);
    const previousExplicit = thread.modelSelection.options?.find(
      (entry) => entry.id === "thinking",
    );
    const previousThinking = thinkingValue();
    let thinking: string | null = null;
    if (
      previousExplicit !== undefined &&
      (allowed === null || allowed.includes(previousThinking))
    ) {
      thinking = previousThinking;
    } else {
      thinking = defaultThinkingForModel(info);
    }
    let selection: ModelSelection = {
      instanceId: parsed.instanceId,
      model: parsed.model,
    };
    if (thinking !== null) selection = withThinkingLevel(selection, thinking);
    void updateThread({ modelSelection: selection });
  };

  const changeThinking = (value: string | null) => {
    if (value === null) return;
    const thread = activeThread();
    if (thread === null) return;
    void updateThread({ modelSelection: withThinkingLevel(thread.modelSelection, value) });
  };

  const changeRuntimeMode = (value: string | null) => {
    if (value === null) return;
    const mode = RUNTIME_MODES.find((entry) => entry === value);
    if (mode === undefined) return;
    void updateThread({ runtimeMode: mode });
  };

  const runAction = async (kind: "send" | "steer" | "queue") => {
    if (busyAction() !== null) return;
    const text = draft().trim();
    if (text === "") return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    error.set(null);
    busyAction.set(kind);
    try {
      if (kind === "send") {
        await dispatchChecked(props.registry, environmentId, {
          type: "runSendMessage",
          threadId: thread.id,
          runId: crypto.randomUUID(),
          text,
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: false,
        });
      } else if (kind === "steer") {
        const targetRunId =
          thread.activeRunId ??
          detail()?.runs.find((run) => run.status === "running")?.id ??
          null;
        if (targetRunId === null) {
          throw new Error("There is no active run to steer.");
        }
        await dispatchChecked(props.registry, environmentId, {
          type: "runSteer",
          threadId: thread.id,
          targetRunId,
          text,
          createdBy: "user",
          creationSource: "client",
        });
      } else {
        await dispatchChecked(props.registry, environmentId, {
          type: "runSendMessage",
          threadId: thread.id,
          runId: crypto.randomUUID(),
          text,
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: true,
        });
      }
      clearComposer();
    } catch (actionError) {
      error.set(describeError(actionError));
    } finally {
      busyAction.set(null);
    }
  };

  const stopRun = async () => {
    if (busyAction() !== null) return;
    const environmentId = props.registry.activeEnvironmentId();
    const thread = activeThread();
    if (environmentId === null || thread === null) return;
    const runId =
      thread.activeRunId ?? detail()?.runs.find((run) => run.status === "running")?.id ?? null;
    if (runId === null) return;
    error.set(null);
    busyAction.set("stop");
    try {
      await dispatchChecked(props.registry, environmentId, {
        type: "runInterrupt",
        threadId: thread.id,
        runId,
        reason: "Stopped by user.",
      });
    } catch (stopError) {
      error.set(describeError(stopError));
    } finally {
      busyAction.set(null);
    }
  };

  const submitFromKeyboard = () => {
    if (busyAction() !== null || draft().trim() === "") return;
    if (running()) void runAction("queue");
    else void runAction("send");
  };

  return (
    <View class="shrink-0 border-t border-border bg-background p-3">
      <View class="gap-2 rounded-xl border border-border bg-card p-3">
        <Input
          ref={composerInput}
          value={draft()}
          onChange={({ value }) => changeDraft(value)}
          onSubmit={() => submitFromKeyboard()}
          placeholder={running() ? "Queue a follow-up message…" : "Send a message…"}
          multiline
          submitBehavior="submit"
          autoCapitalize="sentences"
          autoCorrect={false}
          testID="composer-input"
          class="w-full text-sm text-foreground placeholder:text-muted-foreground"
          style={{ minHeight: 52, maxHeight: 140 }}
        />

        <UiErrorBanner message={error()} />

        <View class="flex-row flex-wrap items-center gap-2">
          <Select
            items={modelItems()}
            value={modelValue()}
            onChange={({ value }) => changeModel(value)}
            accessibilityLabel="Model"
            trigger={
              <SelectTrigger
                label={modelLabelForSelection(store(), modelSelection())}
                minWidth={136}
                maxWidth={220}
              />
            }
            popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
            groupClass="px-2 pb-1 pt-2 text-xs text-muted-foreground"
          />
          <Select
            items={thinkingItems()}
            value={thinkingValue()}
            onChange={({ value }) => changeThinking(value)}
            accessibilityLabel="Thinking level"
            trigger={
              <SelectTrigger
                label={`Thinking: ${thinkingLabel(thinkingValue())}`}
                minWidth={128}
                maxWidth={180}
              />
            }
            popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
          />
          <Select
            items={runtimeItems()}
            value={runtimeValue()}
            onChange={({ value }) => changeRuntimeMode(value)}
            accessibilityLabel="Thread permission"
            trigger={
              <SelectTrigger
                label={runtimeModeLabel(runtimeValue())}
                minWidth={140}
                maxWidth={200}
              />
            }
            popupClass="rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
            itemClass="rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground disabled:opacity-50"
          />

          <View class="flex-1" />

          <View class="flex-row flex-wrap items-center gap-2">
            <If when={running()}>
              <UiButton
                size="sm"
                variant="secondary"
                label="Stop"
                disabled={busyAction() !== null}
                onPress={() => void stopRun()}
                testID="composer-stop"
              />
              <UiButton
                size="sm"
                variant="secondary"
                label="Steer"
                disabled={busyAction() !== null || draft().trim() === ""}
                busy={busyAction() === "steer"}
                onPress={() => void runAction("steer")}
                testID="composer-steer"
              />
              <UiButton
                size="sm"
                variant="primary"
                label="Queue"
                disabled={busyAction() !== null || draft().trim() === ""}
                busy={busyAction() === "queue"}
                onPress={() => void runAction("queue")}
                testID="composer-queue"
              />
            </If>
            <If when={!running()}>
              <UiButton
                size="sm"
                variant="primary"
                label="Send"
                disabled={busyAction() !== null || draft().trim() === ""}
                busy={busyAction() === "send"}
                onPress={() => void runAction("send")}
                testID="composer-send"
              />
            </If>
          </View>
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <Text class="text-xs text-muted-foreground">
            {running()
              ? "Enter queues a follow-up · Shift+Enter adds a new line"
              : "Enter sends · Shift+Enter adds a new line"}
          </Text>
          <View class="flex-1" />
          <If when={runtimeCeiling() !== "full-access"}>
            <Text class="text-xs text-muted-foreground">
              {`Session limit: ${runtimeModeLabel(runtimeCeiling())}`}
            </Text>
          </If>
        </View>
      </View>
    </View>
  );
}
