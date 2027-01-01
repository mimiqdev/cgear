// Bottom toolbar (attach, stash toggle, permission pill, ModelPicker, steer/queue,
// stop/force-stop/send controls) for ChatComposer.

import { Text, View } from "nsh";
import { Spinner, Tooltip, TooltipContent } from "nsh-shadcn";

import type {
  ModelSelection,
  ProviderInstanceId,
  ProviderModelOption,
  RuntimeMode,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import type { ComposerAttachmentsController } from "./composerAttachmentsController";
import type { ComposerQueueController } from "./composerQueueController";
import type { ComposerSendController } from "./composerSendController";
import type { ComposerStashController } from "./composerStashController";
import { UiIcon, UiIconButton } from "./icons";
import { ModelPicker } from "./ModelPicker";
import { UiButton } from "./primitives";

export interface ComposerToolbarProps {
  registry: ClientRegistry;
  attachments: ComposerAttachmentsController;
  stash: ComposerStashController;
  queue: ComposerQueueController;
  send: ComposerSendController;
  draft: string;
  isCGear: boolean;
  composerKeycapChamfer: { borderRadius?: number; clipPath?: string } | undefined;
  showRuntimeWarning: boolean;
  runtimeWarningLabel: string | null;
  modelSelection: ModelSelection | null;
  modelPickerDisabled: boolean;
  effortOptionId: string | undefined;
  effortValues: string[] | undefined;
  effortValue: string | undefined;
  modelOptions: readonly ProviderModelOption[] | undefined;
  selectedOptions: Record<string, unknown>;
  runtimeMode: RuntimeMode;
  allowedRuntimeModes: RuntimeMode[];
  onSelectModel: (instanceId: ProviderInstanceId, modelId: string) => void;
  onSelectEffort: (value: string | null) => void;
  onChangeModelOption: (optionId: string, value: unknown) => void;
  onSelectRuntimeMode: (mode: string | null) => void;
}

export function ComposerToolbar(props: ComposerToolbarProps) {
  const submitAction = () => props.send.resolveSubmitAction();
  const isSteerAction = () => submitAction() === "steer";
  const steerSubmitDisabled = () => !props.send.canSend();
  const inlineModeHint = () =>
    props.send.promptLengthValidation().level !== "error" &&
    props.send.sendHint().blockedReason === null
      ? props.send.sendHint().modeHint
      : null;

  return (
    <View
      class="mt-2 -mx-1.5 min-w-0 flex-row flex-wrap items-center gap-2"
      testID="composer-toolbar"
    >
      <Tooltip
        side="top"
        delayDuration={400}
        trigger={
          <UiIconButton
            icon="paperclip"
            size="sm"
            active={props.attachments.attachPanelOpen()}
            accessibilityLabel={
              props.attachments.attachments().length > 0
                ? `Attach files (${props.attachments.attachments().length} attached)`
                : "Attach files"
            }
            onPress={() => props.attachments.attachPanelOpen.update((open) => !open)}
            testID="composer-attach"
          />
        }
      >
        <TooltipContent text="Attach files" />
      </Tooltip>
      <If when={props.stash.stashedDrafts().length > 0 || props.stash.stashPanelOpen()}>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiButton
              variant={props.stash.stashPanelOpen() ? "secondary" : "ghost"}
              selected={props.stash.stashPanelOpen()}
              size="sm"
              leading={
                <UiIcon
                  name="bookmark"
                  class={
                    props.stash.stashPanelOpen()
                      ? "size-3.5 shrink-0 tint-foreground"
                      : "size-3.5 shrink-0 tint-muted-foreground"
                  }
                />
              }
              accessibilityLabel={
                props.stash.stashPanelOpen() ? "Hide stashed drafts" : "Show stashed drafts"
              }
              onPress={props.stash.toggleStashPanel}
              testID="composer-stash-draft"
              class="gap-1 px-1.5"
            >
              <If when={props.stash.stashedDrafts().length > 0}>
                <Text
                  testID="composer-stash-count"
                  class="text-xs font-mono tabular-nums"
                  classList={{
                    "text-foreground": props.stash.stashPanelOpen(),
                    "text-muted-foreground": !props.stash.stashPanelOpen(),
                  }}
                >
                  {`${props.stash.stashedDrafts().length}`}
                </Text>
              </If>
            </UiButton>
          }
        >
          <TooltipContent
            text={props.stash.stashPanelOpen() ? "Hide stashed drafts" : "Stashed drafts"}
          />
        </Tooltip>
      </If>
      <If when={props.showRuntimeWarning}>
        <If when={props.runtimeWarningLabel}>
          {(label) => (
            <View
              testID="composer-permission-pill"
              class="h-6 shrink-0 flex-row items-center gap-1 px-1"
            >
              <UiIcon
                name="shield"
                class="size-3 shrink-0 tint-amber-600 dark:tint-amber-400"
              />
              <Text class="text-xs font-medium text-amber-700 dark:text-amber-300">
                {label()}
              </Text>
            </View>
          )}
        </If>
      </If>

      <View class="min-w-0 flex-1 flex-row items-center overflow-hidden">
        <If when={inlineModeHint()}>
          {(hint) => (
            <Text
              testID="composer-send-hint"
              class="min-w-0 truncate text-xs text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              {hint()}
            </Text>
          )}
        </If>
      </View>

      <View class="ml-auto min-w-0 max-w-full flex-row items-center justify-end gap-2">
        <ModelPicker
        registry={props.registry}
        selection={props.modelSelection}
        onSelect={props.onSelectModel}
        disabled={props.modelPickerDisabled}
        effortOptionId={props.effortOptionId}
        effortValues={props.effortValues}
        effortValue={props.effortValue}
        onSelectEffort={(val) => props.onSelectEffort(val)}
        modelOptions={props.modelOptions}
        selectedOptions={props.selectedOptions}
        onChangeModelOption={props.onChangeModelOption}
        runtimeMode={props.runtimeMode}
        allowedRuntimeModes={props.allowedRuntimeModes}
        onSelectRuntimeMode={(mode) => props.onSelectRuntimeMode(mode)}
      />

      <If when={props.send.targetRunning() && props.send.hasContent()}>
        <If
          when={
            props.send.isLeadRecipient() &&
            props.queue.activeRunningRunId() !== null &&
            props.queue.stopRequestedForRunId() === props.queue.activeRunningRunId()
          }
        >
          <UiButton
            size="xs"
            variant="danger"
            label={props.queue.forceStopping() ? "Stopping…" : "Force stop"}
            disabled={props.queue.forceStopping()}
            busy={props.queue.forceStopping()}
            accessibilityLabel="Force stop generation"
            onPress={() => void props.queue.forceStopRun()}
            testID="composer-force-stop"
          />
        </If>
        <View class="flex-row items-center gap-1">
          <Tooltip
            side="top"
            delayDuration={400}
            trigger={
              <UiButton
                variant="primary"
                size="sm"
                disabled={steerSubmitDisabled()}
                leading={
                  <UiIcon
                    name={isSteerAction() ? "cornerUpRight" : "listPlus"}
                    class={
                      steerSubmitDisabled()
                        ? "size-3.5 shrink-0 tint-muted-foreground"
                        : "size-3.5 shrink-0 text-current"
                    }
                  />
                }
                label={isSteerAction() ? "Steer" : "Queue"}
                accessibilityLabel={props.send.sendHint().primaryLabel}
                onPress={() => void props.send.runAction(submitAction())}
                testID={isSteerAction() ? "composer-steer" : "composer-queue"}
                class="px-2.5"
              />
            }
          >
            <TooltipContent text={props.send.sendHint().primaryLabel} />
          </Tooltip>
          <If when={props.send.targetSupportsActiveSteering()}>
            <Tooltip
              side="top"
              delayDuration={400}
              trigger={
                <UiButton
                  variant="secondary"
                  size="sm"
                  accessibilityLabel={
                    props.send.targetRunningMode() === "steer"
                      ? "Switch to queue mode"
                      : "Switch to steer mode"
                  }
                  onPress={() =>
                    props.queue.runningSendMode.update((m) => (m === "steer" ? "queue" : "steer"))
                  }
                  testID="composer-run-mode-toggle"
                  class="w-7 px-0"
                >
                  <UiIcon
                    name="arrowRightLeft"
                    class="size-3.5 shrink-0 tint-muted-foreground"
                  />
                </UiButton>
              }
            >
              <TooltipContent
                text={
                  props.send.targetRunningMode() === "steer"
                    ? "Switch to queue mode"
                    : "Switch to steer mode"
                }
              />
            </Tooltip>
          </If>
        </View>
      </If>

      <If
        when={
          props.send.isLeadRecipient() &&
          props.send.running() &&
          !props.send.hasContent()
        }
      >
        <If
          when={
            props.queue.activeRunningRunId() !== null &&
            props.queue.stopRequestedForRunId() === props.queue.activeRunningRunId()
          }
        >
          <UiButton
            size="xs"
            variant="danger"
            label={props.queue.forceStopping() ? "Stopping…" : "Force stop"}
            disabled={props.queue.forceStopping()}
            busy={props.queue.forceStopping()}
            accessibilityLabel="Force stop generation"
            onPress={() => void props.queue.forceStopRun()}
            testID="composer-force-stop"
          />
        </If>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiButton
              variant="danger"
              size="sm"
              disabled={props.send.busyAction() !== null}
              accessibilityLabel="Stop generation"
              onPress={() => void props.queue.stopRun()}
              testID="composer-stop"
              class="w-10 px-0"
            >
              <UiIcon name="square" motion="pulse" class="size-3 shrink-0 text-current" />
            </UiButton>
          }
        >
          <TooltipContent text="Stop generation" />
        </Tooltip>
      </If>

      <If
        when={
          !props.send.targetRunning() ||
          (!props.send.isLeadRecipient() && !props.send.hasContent())
        }
      >
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiButton
              variant="primary"
              size="sm"
              disabled={!props.send.canSend()}
              busy={props.send.busyAction() === "send"}
              accessibilityLabel={props.send.sendHint().primaryLabel}
              onPress={() => void props.send.runAction("send")}
              testID="composer-send"
              class="w-10 px-0"
            >
              <If when={props.send.busyAction() === "send"}>
                <Spinner class="size-3.5 text-current" />
              </If>
              <If when={props.send.busyAction() !== "send"}>
                <UiIcon
                  name="arrowUp"
                  class={
                    props.send.canSend()
                      ? "size-3.5 shrink-0 text-current"
                      : "size-3.5 shrink-0 tint-muted-foreground"
                  }
                />
              </If>
            </UiButton>
          }
        >
          <TooltipContent text={props.send.sendHint().primaryLabel} />
        </Tooltip>
      </If>
      </View>
    </View>
  );
}
