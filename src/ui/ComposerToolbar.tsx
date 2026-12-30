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
import { CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS } from "./cgearTheme";
import {
  deserializeDraftToComposerDoc,
  hasComposerDocContent,
} from "./composerRichEditor";
import type { ComposerAttachmentsController } from "./composerAttachmentsController";
import type { ComposerQueueController } from "./composerQueueController";
import type { ComposerSendController } from "./composerSendController";
import type { ComposerStashController } from "./composerStashController";
import { UiIcon, UiIconButton, HoverButton } from "./icons";
import { ModelPicker } from "./ModelPicker";
import { UiButton } from "./primitives";
import { parseSideChatCommand } from "./sideChat";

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
  const steerSubmitDisabled = () =>
    props.send.busyAction() !== null ||
    props.attachments.pendingImages() > 0 ||
    props.send.promptLengthValidation().level === "error" ||
    (props.queue.effectiveRunningMode() === "steer"
      ? !hasComposerDocContent(deserializeDraftToComposerDoc(props.draft))
      : !props.send.hasContent());

  return (
    <View class="mt-2 min-w-0 flex-row flex-wrap items-center gap-1.5" testID="composer-toolbar">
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
            style={props.isCGear ? { borderRadius: 2 } : undefined}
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
            <HoverButton
              variant={props.stash.stashPanelOpen() ? "secondary" : "ghost"}
              size="xs"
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
              accessibilityState={{ selected: props.stash.stashPanelOpen() }}
              onPress={props.stash.toggleStashPanel}
              testID="composer-stash-draft"
              class={props.isCGear ? "h-7 gap-1 rounded-[2px] px-1.5" : "h-7 gap-1 rounded-md px-1.5"}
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
            </HoverButton>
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

      <View class="min-w-0 flex-1" />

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

      <If
        when={
          props.send.running() &&
          props.send.hasContent() &&
          props.queue.supportsActiveSteering()
        }
      >
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="outline"
              size="xs"
              leading={
                <UiIcon
                  name={props.queue.effectiveRunningMode() === "steer" ? "cornerUpRight" : "listPlus"}
                  class={
                    props.isCGear
                      ? "size-3 shrink-0 tint-foreground"
                      : "size-3 shrink-0 tint-muted-foreground"
                  }
                />
              }
              label={props.queue.effectiveRunningMode() === "steer" ? "Steer" : "Queue"}
              accessibilityLabel={
                props.queue.effectiveRunningMode() === "steer"
                  ? "Switch to queue mode"
                  : "Switch to steer mode"
              }
              onPress={() =>
                props.queue.runningSendMode.update((m) => (m === "steer" ? "queue" : "steer"))
              }
              testID="composer-run-mode-toggle"
              class={
                props.isCGear
                  ? "h-6 shrink-0 gap-1 rounded-[2px] border-border/85 bg-muted/45 px-2 text-xs font-medium text-foreground/85 shadow-none hover:bg-accent/75 hover:text-foreground"
                  : "h-6 shrink-0 gap-1 rounded-full border-border/70 bg-muted/50 px-2 text-xs font-medium text-muted-foreground hover:bg-accent/70 hover:text-foreground"
              }
            />
          }
        >
          <TooltipContent
            text={
              props.queue.effectiveRunningMode() === "steer"
                ? "Switch to queue mode"
                : "Switch to steer mode"
            }
          />
        </Tooltip>
      </If>

      <If when={props.send.running() && props.send.hasContent()}>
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
            class={props.isCGear ? "rounded-[2px] shadow-none" : undefined}
            testID="composer-force-stop"
          />
        </If>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiIconButton
              icon="square"
              iconMotion="pulse"
              size="sm"
              tone="danger"
              accessibilityLabel="Stop generation"
              disabled={props.send.busyAction() !== null}
              onPress={() => void props.queue.stopRun()}
              style={props.isCGear ? { borderRadius: 2 } : undefined}
              testID="composer-stop"
            />
          }
        >
          <TooltipContent text="Stop generation" />
        </Tooltip>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="default"
              size="icon-sm"
              disabled={steerSubmitDisabled()}
              accessibilityLabel={props.send.sendHint().primaryLabel}
              onPress={() => {
                if (
                  props.attachments.attachments().length === 0 &&
                  parseSideChatCommand(props.draft.trim()) !== null
                ) {
                  void props.send.runAction("send");
                  return;
                }
                void props.send.runAction(
                  props.queue.effectiveRunningMode() === "steer" ? "steer" : "queue",
                );
              }}
              testID={
                props.queue.effectiveRunningMode() === "steer"
                  ? "composer-steer"
                  : "composer-queue"
              }
              class={
                props.isCGear
                  ? `size-7 shrink-0 rounded-none ${CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS}`
                  : "size-7 shrink-0 rounded-full shadow-sm"
              }
              style={props.composerKeycapChamfer}
            >
              <UiIcon
                name={props.queue.effectiveRunningMode() === "steer" ? "cornerUpRight" : "listPlus"}
                class={
                  props.isCGear
                    ? steerSubmitDisabled()
                      ? "size-3.5 shrink-0 tint-muted-foreground"
                      : "size-3.5 shrink-0 tint-background"
                    : "size-3.5 shrink-0 tint-primary-foreground"
                }
              />
            </HoverButton>
          }
        >
          <TooltipContent text={props.send.sendHint().primaryLabel} />
        </Tooltip>
      </If>

      <If when={props.send.running() && !props.send.hasContent()}>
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
            class={props.isCGear ? "rounded-[2px] shadow-none" : undefined}
            testID="composer-force-stop"
          />
        </If>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="destructive"
              size="icon-sm"
              disabled={props.send.busyAction() !== null}
              accessibilityLabel="Stop generation"
              onPress={() => void props.queue.stopRun()}
              testID="composer-stop"
              class={
                props.isCGear
                  ? "size-7 shrink-0 rounded-none bg-red-600/90 shadow-none hover:bg-red-600 dark:bg-red-500/90 dark:hover:bg-red-500"
                  : "size-7 shrink-0 rounded-full bg-red-600/90 shadow-sm hover:bg-red-600 dark:bg-red-500/90 dark:hover:bg-red-500"
              }
              style={props.composerKeycapChamfer}
            >
              <UiIcon name="square" motion="pulse" class="size-3 shrink-0 tint-white" />
            </HoverButton>
          }
        >
          <TooltipContent text="Stop generation" />
        </Tooltip>
      </If>

      <If when={!props.send.running()}>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <HoverButton
              variant="default"
              size="icon-sm"
              disabled={!props.send.canSend()}
              accessibilityLabel={props.send.sendHint().primaryLabel}
              accessibilityState={{
                busy: props.send.busyAction() === "send",
                disabled: !props.send.canSend(),
              }}
              onPress={() => void props.send.runAction("send")}
              testID="composer-send"
              class={
                props.isCGear
                  ? `size-7 shrink-0 rounded-none ${CGEAR_MONOCHROME_PRIMARY_BUTTON_CLASS}`
                  : "size-7 shrink-0 rounded-full shadow-sm"
              }
              style={props.composerKeycapChamfer}
            >
              <If when={props.send.busyAction() === "send"}>
                <Spinner
                  class={
                    props.isCGear
                      ? "size-3.5 text-background"
                      : "size-3.5 text-primary-foreground"
                  }
                />
              </If>
              <If when={props.send.busyAction() !== "send"}>
                <UiIcon
                  name="arrowUp"
                  class={
                    props.isCGear
                      ? props.send.canSend()
                        ? "size-3.5 shrink-0 tint-background"
                        : "size-3.5 shrink-0 tint-muted-foreground"
                      : "size-3.5 shrink-0 tint-primary-foreground"
                  }
                />
              </If>
            </HoverButton>
          }
        >
          <TooltipContent text={props.send.sendHint().primaryLabel} />
        </Tooltip>
      </If>
    </View>
  );
}
