// Queued messages strip, inline edit/model selector, undo/recovery banners for ChatComposer.

import { Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Attachment,
  AttachmentContent,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
  ButtonGroup,
  Card,
  Kbd,
  Spinner,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type { ChatAttachment } from "../contracts";
import type { ClientRegistry } from "../runtime";
import {
  assistantCitationChipLabel,
  extractAssistantCitationPreview,
  formatAssistantCitationsForPrompt,
  splitLeadingAssistantCitations,
} from "./assistantCitations";
import { classifyMediaKind, mediaKindIconName } from "./attachmentMedia";
import { cgearChamferFrameStyles, statusMarkStyle } from "./cgearTheme";
import { isImageAttachment } from "./composerAttachments";
import type { ComposerAttachmentsController } from "./composerAttachmentsController";
import { isImeComposingKeyEvent } from "./composerDraftState";
import { QUEUE_PROMOTE_SHORTCUT_LABEL, canSteerQueuedRun } from "./composerQueue";
import type {
  ComposerQueueController,
  QueuedRunEntry,
  QueuedSavedDraftEntry,
} from "./composerQueueController";
import { UiIcon, UiIconButton } from "./icons";
import { decodeModelValue, resolveQueuedRunModelDisplay } from "./logic";
import { CompactSelect, UiButton } from "./primitives";

export interface ComposerQueuedStripProps {
  registry: ClientRegistry;
  queue: ComposerQueueController;
  attachments: ComposerAttachmentsController;
  currentComposerKey: () => string | null;
  isCGear: boolean;
  queuedAttachmentClass: string;
  cgearAttachmentMediaClass: string | undefined;
}

export function ComposerQueuedStrip(props: ComposerQueuedStripProps) {
  const themeStyle = () => (props.isCGear ? "cgear" : "clean");
  const cardChamfer = () => cgearChamferFrameStyles(themeStyle(), 8).outer;
  const chipChamfer = () => cgearChamferFrameStyles(themeStyle(), 4).outer;
  const editInputChamfer = () => cgearChamferFrameStyles(themeStyle(), 5).outer;

  return (
    <If
      when={
        props.queue.queuedEntries().length > 0 ||
        (props.queue.queueHeld() && props.queue.allQueuedEntries().length > 0) ||
        props.queue.queueUndoOffer() !== null ||
        props.queue.queueRecoveryNotice() !== null ||
        props.queue.queueError() !== null
      }
    >
      <Card
        testID="composer-queued-strip"
        style={cardChamfer()}
        class={
          props.isCGear
            ? "gap-1.5 rounded-none border border-border/85 bg-muted/30 px-2.5 py-2 shadow-none"
            : "gap-1.5 rounded-xl border-border/70 bg-muted/30 px-2.5 py-2 shadow-none"
        }
      >
        <If when={props.queue.queueError()}>
          {(qErr) => (
            <Alert
              variant="destructive"
              testID="composer-queue-error"
              class="flex flex-row items-center gap-2 rounded-lg border-red-500/35 bg-red-500/10 px-2 py-1"
            >
              <UiIcon name="alertCircle" class="size-4 shrink-0 text-current" />
              <AlertDescription
                description={qErr()}
                class="flex-1 min-w-0 text-xs text-red-700 dark:text-red-300"
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Dismiss queue error"
                testID="queued-error-dismiss"
                onPress={() => {
                  const key = props.currentComposerKey();
                  if (key !== null) props.queue.setQueueError(key, null);
                }}
              />
            </Alert>
          )}
        </If>

        <If when={props.queue.queueUndoOffer() !== null}>
          <Alert
            role="status"
            testID="queued-edit-undo-banner"
            class="flex flex-row items-center gap-2 rounded-lg border-border/70 bg-background/80 px-2 py-1"
          >
            <UiIcon name="check" class="size-4 shrink-0 text-current" />
            <AlertDescription
              description="Queued message updated."
              class="flex-1 min-w-0 text-xs text-foreground"
            />
            <UiButton
              size="xs"
              variant="secondary"
              label="Undo"
              disabled={props.queue.busyQueuedRunId() !== null}
              testID="queued-edit-undo"
              onPress={() => void props.queue.undoQueuedEdit()}
            />
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Dismiss undo notice"
              testID="queued-edit-undo-dismiss"
              onPress={() => {
                const key = props.currentComposerKey();
                if (key !== null) props.queue.setQueueUndoOffer(key, null);
              }}
            />
          </Alert>
        </If>

        <If when={props.queue.queueRecoveryNotice()}>
          {(notice) => (
            <Alert
              role="status"
              testID="queued-recovery-notice"
              class="flex flex-row items-start gap-2 rounded-lg px-2 py-1.5"
              classList={{
                "border-amber-500/35 bg-amber-500/10": notice().tone === "warning",
                "border-border/70 bg-background/80": notice().tone === "info",
              }}
            >
              <UiIcon
                name={notice().tone === "warning" ? "alertTriangle" : "info"}
                class={
                  notice().tone === "warning"
                    ? "size-4 shrink-0 translate-y-0.5 text-amber-700 dark:text-amber-300"
                    : "size-4 shrink-0 translate-y-0.5 text-muted-foreground"
                }
              />
              <View class="min-w-0 flex-1 gap-0.5">
                <AlertTitle title={notice().title} class="text-xs font-medium text-foreground" />
                <AlertDescription
                  description={notice().description}
                  class="text-xs text-muted-foreground"
                />
              </View>
              <If when={notice().kind === "draft-conflict"}>
                <UiButton
                  size="xs"
                  variant="secondary"
                  label="Append"
                  testID="queued-recovery-append"
                  onPress={props.queue.appendRecoveredQueuedEdit}
                />
              </If>
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Dismiss queue notice"
                testID="queued-recovery-dismiss"
                onPress={() => {
                  const key = props.currentComposerKey();
                  if (key !== null) props.queue.setQueueRecoveryNotice(key, null);
                }}
              />
            </Alert>
          )}
        </If>

        <If when={props.queue.queueHeld()}>
          <Alert
            testID="composer-queue-paused-banner"
            class="flex flex-row items-center justify-between gap-2 rounded-lg border-amber-500/25 bg-amber-500/10 px-2 py-1"
          >
            <View class="flex-row items-center gap-1.5">
              <View
                class="size-1.5 shrink-0 rounded-full bg-amber-500"
                style={statusMarkStyle(themeStyle(), 6)}
              />
              <AlertTitle title="Queue paused" class="text-xs font-medium text-foreground" />
            </View>
            <UiButton
              variant="secondary"
              size="xs"
              leading={<UiIcon name="play" class="size-3 shrink-0 tint-foreground" />}
              label="Resume queue"
              accessibilityLabel="Resume queue"
              disabled={props.queue.busyQueuedRunId() !== null}
              testID="queued-resume-all"
              onPress={() => void props.queue.resumeQueuedRuns()}
            />
          </Alert>
        </If>

        <If when={props.queue.queuedSavedDraftEntries().length > 0}>
          <View class="gap-1">
            <Each
              of={props.queue.queuedSavedDraftEntries()}
              key={(item: QueuedSavedDraftEntry) => item.runId}
            >
              {(item) => (
                <Alert
                  testID={`queued-saved-draft-${item().runId}`}
                  class="flex flex-row items-center gap-1.5 rounded-lg border-amber-500/30 bg-amber-500/10 px-2 py-1"
                >
                  <AlertDescription
                    description={`Unsaved edit: ${item().preview}`}
                    class="min-w-0 flex-1 truncate text-xs text-foreground"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label="Resume edit"
                    disabled={props.queue.busyQueuedRunId() !== null}
                    testID={`queued-resume-edit-${item().runId}`}
                    onPress={() =>
                      props.queue.startEditQueuedRun(item().runId, item().saved.originalText)
                    }
                  />
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="Discard"
                    disabled={props.queue.busyQueuedRunId() !== null}
                    testID={`queued-discard-edit-${item().runId}`}
                    onPress={() => props.queue.discardSavedQueuedEdit(item().runId)}
                  />
                </Alert>
              )}
            </Each>
          </View>
        </If>

        <If when={props.queue.queuedEntries().length > 0}>
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <UiIcon name="listPlus" class="size-3 shrink-0 tint-muted-foreground" />
              <Text class="text-xs font-medium text-muted-foreground">
                {`Queued (${props.queue.queuedEntries().length})`}
              </Text>
            </View>
            <If when={props.queue.canPromoteHeadQueued()}>
              <Kbd key={QUEUE_PROMOTE_SHORTCUT_LABEL} class="h-4 px-1 font-mono text-[10px]" />
            </If>
          </View>
        </If>

        <View class="gap-0.5">
          <Each of={props.queue.queuedVisible().visible} key={(entry: QueuedRunEntry) => entry.run.id}>
            {(entry, index) => (
              <View class="gap-1 rounded-lg px-1.5 py-1 hover:bg-accent/40">
                <View class="flex-row items-center gap-1.5">
                  <If when={props.queue.editingQueuedRunId() === entry().run.id}>
                    {() => {
                      const splitEdit = () =>
                        splitLeadingAssistantCitations(props.queue.editingQueuedText());
                      const editableValue = () =>
                        splitEdit().canEditBodySeparately
                          ? splitEdit().body
                          : props.queue.editingQueuedText();
                      const updateBody = (nextValue: string) => {
                        const current = splitEdit();
                        const combined = current.canEditBodySeparately
                          ? formatAssistantCitationsForPrompt(current.citations, nextValue)
                          : nextValue;
                        props.queue.updateEditingQueuedText(entry().run.id, combined);
                      };
                      return (
                        <View class="flex-1 min-w-0 flex-col gap-1">
                          <If when={splitEdit().canEditBodySeparately && splitEdit().citations.length > 0}>
                            <View
                              testID={`queued-edit-citations-${entry().run.id}`}
                              class="flex-row flex-wrap items-center gap-1"
                            >
                              <Each
                                of={splitEdit().citations}
                                key={(cit, idx) => `${cit.messageId}:${cit.start}:${idx}`}
                              >
                                {(cit) => (
                                  <View
                                    style={chipChamfer()}
                                    class={
                                      props.isCGear
                                        ? "max-w-52 flex-row items-center gap-1 rounded-none border border-border/75 bg-background/85 px-1.5 py-0.5"
                                        : "max-w-52 flex-row items-center gap-1 rounded-sm border border-border/70 bg-background/85 px-1.5 py-0.5"
                                    }
                                  >
                                    <UiIcon
                                      name="quote"
                                      class="size-2.5 shrink-0 tint-muted-foreground"
                                    />
                                    <Text class="min-w-0 truncate text-[11px] text-muted-foreground">
                                      {assistantCitationChipLabel(cit(), 36)}
                                    </Text>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </If>
                          <View class="flex-row items-center gap-1.5">
                            <Input
                              value={editableValue()}
                              onChange={({ value }) => updateBody(value)}
                              onCompositionChange={({ composing, text }) => {
                                const { ended } = props.queue.queuedEditIme.update({ composing, text });
                                if (ended) {
                                  props.queue.updateEditingQueuedText(
                                    entry().run.id,
                                    untracked(() => props.queue.editingQueuedText()),
                                  );
                                }
                              }}
                              onSubmit={() => {
                                if (props.queue.queuedEditIme.isComposing()) return;
                                void props.queue.saveEditQueuedRun(entry().run.id);
                              }}
                              onKeyDown={(event) => {
                                if (
                                  isImeComposingKeyEvent(event, props.queue.queuedEditIme.isComposing())
                                ) {
                                  return;
                                }
                                if (event.key === "Escape") props.queue.cancelEditQueuedRun();
                              }}
                              autoFocus
                              autoCapitalize="sentences"
                              autoCorrect={false}
                              submitBehavior="submit"
                              disabled={props.queue.busyQueuedRunId() !== null}
                              testID={`queued-edit-input-${entry().run.id}`}
                              style={editInputChamfer()}
                              class={
                                props.isCGear
                                  ? "h-6 flex-1 min-w-0 rounded-none border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                                  : "h-6 flex-1 min-w-0 rounded-md border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
                              }
                            />
                            <If when={props.queue.busyQueuedRunId() === entry().run.id}>
                              <View class="shrink-0 flex-row items-center gap-1">
                                <Spinner class="size-3 text-muted-foreground" />
                                <Text class="text-xs text-muted-foreground">Saving…</Text>
                              </View>
                            </If>
                            <UiIconButton
                              icon="check"
                              size="xs"
                              tone="primary"
                              accessibilityLabel="Save queued message"
                              disabled={
                                props.queue.busyQueuedRunId() !== null ||
                                props.queue.editingQueuedText().trim() === ""
                              }
                              testID={`queued-edit-save-${entry().run.id}`}
                              onPress={() => void props.queue.saveEditQueuedRun(entry().run.id)}
                            />
                            <UiIconButton
                              icon="x"
                              size="xs"
                              accessibilityLabel="Cancel editing queued message"
                              disabled={props.queue.busyQueuedRunId() !== null}
                              testID={`queued-edit-cancel-${entry().run.id}`}
                              onPress={props.queue.cancelEditQueuedRun}
                            />
                          </View>
                        </View>
                      );
                    }}
                  </If>
                  <If when={props.queue.editingQueuedRunId() !== entry().run.id}>
                    <View class="flex-1 min-w-0 flex-row flex-wrap items-center gap-1.5">
                      <If when={extractAssistantCitationPreview(entry().rawText).citations.length > 0}>
                        <Each
                          of={extractAssistantCitationPreview(entry().rawText).citations}
                          key={(cit, idx) => `${cit.messageId}:${cit.start}:${idx}`}
                        >
                          {(cit, idx) => (
                            <View
                              testID={`queued-citation-chip-${entry().run.id}-${idx()}`}
                              style={chipChamfer()}
                              class={
                                props.isCGear
                                  ? "max-w-44 shrink-0 flex-row items-center gap-1 rounded-none border border-border/75 bg-background/85 px-1.5 py-0.5"
                                  : "max-w-44 shrink-0 flex-row items-center gap-1 rounded-sm border border-border/70 bg-background/85 px-1.5 py-0.5"
                              }
                            >
                              <UiIcon
                                name="quote"
                                class="size-2.5 shrink-0 tint-muted-foreground"
                              />
                              <Text class="min-w-0 truncate text-[11px] text-muted-foreground">
                                {assistantCitationChipLabel(cit(), 36)}
                              </Text>
                            </View>
                          )}
                        </Each>
                      </If>
                      <If
                        when={
                          extractAssistantCitationPreview(entry().rawText).citations.length === 0 ||
                          extractAssistantCitationPreview(entry().rawText).text !== ""
                        }
                      >
                        <Text
                          class={
                            extractAssistantCitationPreview(entry().rawText).citations.length > 0
                              ? "min-w-0 flex-1 truncate text-xs text-foreground"
                              : "flex-1 min-w-0 truncate text-xs text-foreground"
                          }
                        >
                          {extractAssistantCitationPreview(entry().rawText).citations.length > 0
                            ? extractAssistantCitationPreview(entry().rawText).text
                            : entry().preview}
                        </Text>
                      </If>
                    </View>
                    <If when={entry().run.followsThreadSelection === false}>
                      <Text
                        testID={`queued-model-badge-${entry().run.id}`}
                        class="shrink-0 max-w-28 truncate font-mono text-[11px] text-muted-foreground/80"
                      >
                        {
                          resolveQueuedRunModelDisplay(entry().run, props.registry.activeStore())
                            .label
                        }
                      </Text>
                    </If>
                    <If when={props.queue.busyQueuedRunId() === entry().run.id}>
                      <View class="shrink-0 flex-row items-center gap-1">
                        <Spinner class="size-3 text-muted-foreground" />
                        <Text class="text-xs text-muted-foreground">Working…</Text>
                      </View>
                    </If>
                    <If when={props.queue.queuedEntries().length >= 2 && !entry().resultRecovery}>
                      <ButtonGroup accessibilityLabel="Reorder queued message">
                        <Tooltip
                          side="top"
                          delayDuration={400}
                          trigger={
                            <UiIconButton
                              icon="chevronUp"
                              size="xs"
                              accessibilityLabel="Move queued message up"
                              disabled={props.queue.busyQueuedRunId() !== null || index() === 0}
                              testID={`queued-up-${entry().run.id}`}
                              onPress={() => void props.queue.moveQueuedRun(entry().run.id, -1)}
                            />
                          }
                        >
                          <TooltipContent text="Move up" />
                        </Tooltip>
                        <Tooltip
                          side="top"
                          delayDuration={400}
                          trigger={
                            <UiIconButton
                              icon="chevronDown"
                              size="xs"
                              accessibilityLabel="Move queued message down"
                              disabled={
                                props.queue.busyQueuedRunId() !== null ||
                                index() === props.queue.queuedEntries().length - 1
                              }
                              testID={`queued-down-${entry().run.id}`}
                              onPress={() => void props.queue.moveQueuedRun(entry().run.id, 1)}
                            />
                          }
                        >
                          <TooltipContent text="Move down" />
                        </Tooltip>
                      </ButtonGroup>
                    </If>
                    <If when={props.queue.activeRunningRunId() === null}>
                      <Tooltip
                        side="top"
                        delayDuration={400}
                        trigger={
                          <UiIconButton
                            icon="play"
                            size="xs"
                            accessibilityLabel="Start now"
                            disabled={props.queue.busyQueuedRunId() !== null}
                            testID={`queued-start-${entry().run.id}`}
                            onPress={() => void props.queue.startQueuedNow(entry().run.id)}
                          />
                        }
                      >
                        <TooltipContent text="Start now" />
                      </Tooltip>
                    </If>
                    <If
                      when={canSteerQueuedRun({
                        activeRunningRunId: props.queue.activeRunningRunId(),
                        supportsActiveSteering: props.queue.supportsActiveSteering(),
                        rawText: entry().rawText,
                        hasAttachments: entry().attachments.length > 0,
                        resultRecovery: entry().resultRecovery,
                      })}
                    >
                      <UiButton
                        variant="secondary"
                        size="xs"
                        leading={
                          <UiIcon
                            name="cornerUpRight"
                            class="size-3 shrink-0 tint-foreground"
                          />
                        }
                        label="Steer now"
                        accessibilityLabel="Steer now"
                        disabled={props.queue.busyQueuedRunId() !== null}
                        testID={`queued-steer-${entry().run.id}`}
                        onPress={() => void props.queue.steerQueuedNow(entry().run.id)}
                      />
                    </If>
                    <If when={!entry().resultRecovery}>
                      <Tooltip
                        side="top"
                        delayDuration={400}
                        trigger={
                          <UiIconButton
                            icon="pencil"
                            size="xs"
                            accessibilityLabel="Edit queued message"
                            disabled={props.queue.busyQueuedRunId() !== null}
                            testID={`queued-edit-${entry().run.id}`}
                            onPress={() =>
                              props.queue.startEditQueuedRun(entry().run.id, entry().rawText)
                            }
                          />
                        }
                      >
                        <TooltipContent text="Edit" />
                      </Tooltip>
                    </If>
                    <Tooltip
                      side="top"
                      delayDuration={400}
                      trigger={
                        <UiIconButton
                          icon="x"
                          size="xs"
                          accessibilityLabel="Cancel queued message"
                          disabled={props.queue.busyQueuedRunId() !== null}
                          testID={`composer-cancel-queued-${entry().run.id}`}
                          onPress={() => void props.queue.cancelQueuedRun(entry().run.id)}
                        />
                      }
                    >
                      <TooltipContent text="Remove" />
                    </Tooltip>
                  </If>
                </View>
                <If when={props.queue.editingQueuedRunId() === entry().run.id}>
                  <View class="flex-row flex-wrap items-center justify-between gap-2 pl-0.5 pt-0.5">
                    <View class="flex-row items-center gap-1.5 min-w-0">
                      <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                        Model:
                      </Text>
                      <CompactSelect
                        size="xs"
                        items={props.queue.queuedEditModelSelectItems()}
                        value={props.queue.queuedEditModelValue()}
                        placeholder={props.queue.queuedEditModelLabel()}
                        disabled={props.queue.busyQueuedRunId() !== null}
                        onValueChange={({ value }) => {
                          if (value === null || value === "__follow_thread__") {
                            props.queue.editingQueuedModelSelection.set(null);
                            return;
                          }
                          const decoded = decodeModelValue(value);
                          if (decoded !== null) {
                            props.queue.editingQueuedModelSelection.set({
                              instanceId: decoded.instanceId,
                              model: decoded.model,
                            });
                          }
                        }}
                        accessibilityLabel="Queued message model"
                        testID={`queued-edit-model-${entry().run.id}`}
                        class="max-w-48"
                      />
                    </View>
                    <Text testID="queued-edit-hint" class="text-[11px] text-muted-foreground">
                      Enter to save · Esc to cancel
                    </Text>
                  </View>
                </If>
                <If when={entry().attachments.length > 0}>
                  <AttachmentGroup class="flex-row flex-wrap items-center gap-1.5 pl-0.5">
                    <Each of={entry().attachments} key={(att: ChatAttachment) => att.id}>
                      {(att) => (
                        <>
                          <If when={isImageAttachment(att())}>
                            <Attachment size="xs" state="done" class={props.queuedAttachmentClass}>
                              <If when={props.attachments.resolveAttachmentPreviewSrc(att()) !== null}>
                                <AttachmentMedia
                                  variant="image"
                                  src={props.attachments.resolveAttachmentPreviewSrc(att()) ?? ""}
                                  alt={att().name}
                                  class={props.cgearAttachmentMediaClass}
                                />
                              </If>
                              <If when={props.attachments.resolveAttachmentPreviewSrc(att()) === null}>
                                <AttachmentMedia
                                  variant="icon"
                                  class={props.cgearAttachmentMediaClass}
                                >
                                  <UiIcon name="file" class="size-3.5 shrink-0 tint-muted-foreground" />
                                </AttachmentMedia>
                              </If>
                              <AttachmentContent>
                                <AttachmentTitle text={att().name} />
                              </AttachmentContent>
                              <AttachmentTrigger
                                accessibilityLabel={`Preview ${att().name}`}
                                testID={`queued-preview-image-${entry().run.id}-${att().id}`}
                                onPress={() =>
                                  props.attachments.openQueuedImagePreview(entry().run.id, att().id)
                                }
                              />
                            </Attachment>
                          </If>
                          <If when={!isImageAttachment(att())}>
                            <Attachment size="xs" state="done" class={props.queuedAttachmentClass}>
                              <AttachmentMedia
                                variant="icon"
                                class={props.cgearAttachmentMediaClass}
                              >
                                <UiIcon
                                  name={mediaKindIconName(
                                    classifyMediaKind(att().mimeType, att().name),
                                  )}
                                  class="size-3.5 shrink-0 tint-muted-foreground"
                                />
                              </AttachmentMedia>
                              <AttachmentContent>
                                <AttachmentTitle text={att().name} />
                              </AttachmentContent>
                              <AttachmentTrigger
                                accessibilityLabel={`Preview ${att().name}`}
                                testID={`queued-preview-file-${entry().run.id}-${att().id}`}
                                onPress={() =>
                                  props.attachments.openQueuedImagePreview(entry().run.id, att().id)
                                }
                              />
                            </Attachment>
                          </If>
                        </>
                      )}
                    </Each>
                  </AttachmentGroup>
                </If>
              </View>
            )}
          </Each>
        </View>

        <If when={props.queue.queuedVisible().collapsible}>
          <View class="flex-row justify-end">
            <UiButton
              variant="ghost"
              size="xs"
              label={
                props.queue.queuedVisible().effectiveShowAll
                  ? "Show fewer"
                  : `Show all ${props.queue.queuedEntries().length} queued`
              }
              accessibilityLabel={
                props.queue.queuedVisible().effectiveShowAll
                  ? "Show fewer queued messages"
                  : `Show all ${props.queue.queuedEntries().length} queued messages`
              }
              testID="queued-toggle-show-all"
              onPress={() => props.queue.queueShowAll.update((v) => !v)}
              class="px-1.5"
            />
          </View>
        </If>
      </Card>
    </If>
  );
}
