import type { Bounds, InputRef, JSX, ViewRef } from "nsh";
import { cleanup, computed, effect, Overlay, platform, signal, Text, View, windowSize } from "nsh";
import { Dialog, Input, Popover, type Align, type Placement } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  CardContent,
  Separator,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import type { ThemeStyle } from "../runtime";
import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  assistantCitationCommentChanged,
  assistantCitationContextSnippet,
  assistantCitationExcerptPreview,
  assistantCitationLabel,
  serializeAssistantCitation,
  validateAssistantCitationComment,
  type AssistantCitation,
  type AssistantCitationSourceStatus,
} from "./assistantCitations";
import {
  CGEAR_DIALOG_DROP_SHADOW,
  CGEAR_POPOVER_DROP_SHADOW,
  cgearChamferFrameStyles,
} from "./cgearTheme";
import { UiIcon, UiIconButton, HoverView } from "./icons";
import { formatKeybindingLabel } from "./keybindings";
import { UiBadge, UiButton } from "./primitives";

/** Matches T3 citation reveal pulse + hold + fade window (~2.6s). */
export const ASSISTANT_CITATION_HIGHLIGHT_TOTAL_MS = 2_600;

function flattenText(text: string): string {
  return text.replace(/\s+/g, " ");
}

function sourceStatusBadge(
  status: AssistantCitationSourceStatus,
): { label: string; tone: "neutral" | "warning" | "danger" | "info" } | null {
  switch (status) {
    case "available":
      return null;
    case "cross-page":
      return { label: "Earlier page", tone: "info" };
    case "changed":
      return { label: "Source changed", tone: "warning" };
    case "missing":
      return { label: "Source unavailable", tone: "danger" };
  }
}

export interface AssistantCitationCommentEditorProps {
  citation: AssistantCitation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (comment: string) => void;
  onSaveAndSend?: (comment: string) => void;
  onCancel?: () => void;
  onRestoreFocus?: () => void;
  mode?: "dialog" | "popover";
  anchor?: ViewRef | null;
  anchorBounds?: Bounds | null;
  trigger?: JSX.Element;
  placement?: Placement;
  align?: Align;
  themeStyle?: ThemeStyle;
}

export function AssistantCitationCommentEditor(props: AssistantCitationCommentEditorProps) {
  const draft = signal(props.citation.comment ?? "");
  const confirmingDiscard = signal(false);
  let lastSessionKey: string | null = null;
  let commentInputRef: InputRef | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearScheduledFocus = () => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  };

  const scheduleCommentInputFocus = (expectedKey: string) => {
    clearScheduledFocus();
    const applyFocus = () => {
      if (disposed || lastSessionKey !== expectedKey) return;
      commentInputRef?.focus();
    };
    queueMicrotask(applyFocus);
    focusTimer = setTimeout(() => {
      focusTimer = null;
      applyFocus();
    }, 0);
  };

  cleanup(() => {
    disposed = true;
    clearScheduledFocus();
  });

  const themeStyle = computed<ThemeStyle>(() => props.themeStyle ?? "clean");
  const isCGear = computed(() => themeStyle() === "cgear");
  const chamferFrame = computed(() => cgearChamferFrameStyles(themeStyle(), 7));
  const popoverWidth = computed(() => Math.max(260, Math.min(340, windowSize().width - 16)));
  const dialogMaxWidth = computed(() => Math.max(260, Math.min(512, windowSize().width - 16)));

  const sessionKey = computed(() =>
    props.open ? `${serializeAssistantCitation(props.citation)}` : "",
  );

  effect(() => {
    const key = sessionKey();
    if (key === "") {
      lastSessionKey = null;
      clearScheduledFocus();
      confirmingDiscard.set(false);
      return;
    }
    if (key !== lastSessionKey) {
      lastSessionKey = key;
      draft.set(props.citation.comment ?? "");
      confirmingDiscard.set(false);
      scheduleCommentInputFocus(key);
    }
  });

  const validation = computed(() => validateAssistantCitationComment(draft()));
  const showCounter = computed(
    () => draft().length >= ASSISTANT_CITATION_MAX_COMMENT_LENGTH - 500,
  );
  const excerpt = computed(() => assistantCitationExcerptPreview(props.citation.text, 180));
  const isPopover = computed(() => props.mode === "popover");
  const useBoundsOverlay = computed(
    () =>
      isPopover() &&
      props.open &&
      props.anchorBounds !== undefined &&
      props.anchorBounds !== null,
  );

  const handleOutsidePress = () => {
    if (assistantCitationCommentChanged(draft(), props.citation.comment)) {
      if (validation().valid) {
        props.onSave(draft());
        finishClose();
      } else {
        confirmingDiscard.set(true);
      }
      return;
    }
    finishClose();
  };

  const finishClose = () => {
    confirmingDiscard.set(false);
    props.onOpenChange(false);
    props.onRestoreFocus?.();
  };

  const finishCancel = () => {
    confirmingDiscard.set(false);
    if (props.onCancel !== undefined) {
      props.onCancel();
      props.onRestoreFocus?.();
    } else {
      props.onOpenChange(false);
      props.onRestoreFocus?.();
    }
  };

  const requestCancel = () => {
    if (confirmingDiscard()) {
      confirmingDiscard.set(false);
      return;
    }
    if (assistantCitationCommentChanged(draft(), props.citation.comment)) {
      confirmingDiscard.set(true);
      return;
    }
    finishCancel();
  };

  const discardChanges = () => {
    draft.set(props.citation.comment ?? "");
    finishCancel();
  };

  const keepEditing = () => {
    confirmingDiscard.set(false);
  };

  const saveComment = () => {
    if (!validation().valid) return;
    props.onSave(draft());
    finishClose();
  };

  const saveAndSendComment = () => {
    if (!validation().valid || props.onSaveAndSend === undefined) return;
    props.onSaveAndSend(draft());
    finishClose();
  };

  const sendShortcutLabel = formatKeybindingLabel(
    "mod+enter",
    platform.os === "macos" ? "macos" : undefined,
  ).replace("Enter", "↵");

  const renderEditorBody = (compact: boolean) => (
    <View
      testID="citation-comment-frame"
      class={isCGear() ? "w-full border border-input bg-popover text-popover-foreground" : "w-full"}
      style={chamferFrame().outer}
    >
      <View
        class="w-full gap-0"
        style={chamferFrame().inner}
        testID="citation-comment-editor"
      >
        <If when={!compact}>
          <View
            class={
              isCGear()
                ? "flex-row items-center justify-between gap-2 border-b border-border/75 px-3 py-2"
                : "flex-row items-center justify-between gap-2 border-b border-border/50 px-3 py-2"
            }
          >
            <View class="min-w-0 flex-1 flex-row items-center gap-2">
              <UiIcon name="quote" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="truncate text-sm font-medium text-foreground">
                {props.citation.comment ? "Edit citation comment" : "Add comment to citation"}
              </Text>
            </View>
            <Tooltip
              side="bottom"
              delayDuration={400}
              trigger={
                <UiIconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel="Close citation comment editor"
                  onPress={requestCancel}
                  style={isCGear() ? { borderRadius: 2 } : undefined}
                  testID="citation-comment-close"
                />
              }
            >
              <TooltipContent text="Close" />
            </Tooltip>
          </View>
        </If>

        <View
          class={
            isCGear()
              ? "border-b border-border/75 bg-muted/40 px-3 py-2"
              : "border-b border-border/50 bg-muted/35 px-3 py-2"
          }
        >
          <View
            class={
              isCGear()
                ? "border-l-2 border-foreground/55 pl-2.5"
                : "border-l-2 border-foreground/25 pl-2"
            }
          >
            <Text
              class="line-clamp-2 text-[11px] leading-snug text-muted-foreground"
              testID="citation-comment-excerpt"
            >
              {excerpt()}
            </Text>
          </View>
        </View>

        <Input
          ref={(el) => {
            commentInputRef = el;
          }}
          value={draft()}
          onChange={({ value }) => {
            confirmingDiscard.set(false);
            draft.set(value);
          }}
          onSubmit={saveComment}
          onKeyDown={(event) => {
            if (event.isComposing) return;
            // NSH Web blurs Input inside Popover on the first Escape before Popover.onCancel fires.
            if (event.key === "Escape") {
              requestCancel();
              return;
            }
            if (
              event.key === "Enter" &&
              (event.modifiers.platform || event.modifiers.control) &&
              props.onSaveAndSend !== undefined
            ) {
              saveAndSendComment();
            }
          }}
          placeholder="Add an optional comment…"
          multiline
          submitBehavior="submit"
          autoFocus
          accessibilityLabel="Comment on selected text"
          testID="citation-comment-input"
          class={
            compact
              ? "min-h-[60px] max-h-36 w-full rounded-none border-0 bg-transparent px-3 py-2.5 text-[13px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/80 focus:border-0 focus:ring-0 focus-visible:ring-0"
              : "min-h-20 max-h-48 w-full rounded-none border-0 bg-transparent px-3 py-2.5 text-[13px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/80 focus:border-0 focus:ring-0 focus-visible:ring-0"
          }
        />

        <View
          class={
            isCGear()
              ? "flex-row items-center justify-between gap-2 border-t border-border/75 bg-muted/25 px-2.5 py-1.5"
              : "flex-row items-center justify-between gap-2 border-t border-border/50 bg-muted/20 px-2.5 py-1.5"
          }
          classList={{ "flex-wrap": validation().error !== null }}
        >
          <View class="min-w-0 flex-1 flex-row items-center">
            <If when={confirmingDiscard()}>
              <Badge
                variant="outline"
                testID="citation-comment-discard-prompt"
                label="Discard your comment?"
                class={
                  isCGear()
                    ? "max-w-full rounded-[2px] border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-normal leading-tight text-amber-800 dark:text-amber-300"
                    : "max-w-full border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-normal leading-tight text-amber-800 dark:text-amber-300"
                }
              />
            </If>
            <If when={!confirmingDiscard() && validation().error !== null}>
              <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                <Alert
                  variant="destructive"
                  testID="citation-comment-error"
                  class="min-w-0 flex-1 border-0 bg-transparent p-0 shadow-none"
                >
                  <AlertDescription
                    description={validation().error ?? ""}
                    class="text-[10px] leading-tight text-red-700 dark:text-red-300"
                  />
                </Alert>
                <If when={showCounter()}>
                  <Text
                    testID="citation-comment-count"
                    class="shrink-0 font-mono text-[10px] tabular-nums text-red-700 dark:text-red-300"
                  >
                    {`${validation().length} / ${ASSISTANT_CITATION_MAX_COMMENT_LENGTH}`}
                  </Text>
                </If>
              </View>
            </If>
            <If when={!confirmingDiscard() && validation().error === null && showCounter()}>
              <Text
                testID="citation-comment-count"
                class="truncate font-mono text-[10px] tabular-nums text-muted-foreground"
              >
                {`${validation().length} / ${ASSISTANT_CITATION_MAX_COMMENT_LENGTH}`}
              </Text>
            </If>
            <If when={!confirmingDiscard() && validation().error === null && !showCounter()}>
              <Text
                class={
                  isCGear()
                    ? "truncate font-mono text-[10px] text-muted-foreground/80"
                    : "truncate text-[10px] text-muted-foreground/75"
                }
              >
                {props.onSaveAndSend !== undefined
                  ? `↵ Save · ${sendShortcutLabel} Send`
                  : "↵ Save · Esc Cancel"}
              </Text>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1">
            <If when={confirmingDiscard()}>
              <UiButton
                variant="danger"
                size="xs"
                label="Discard"
                onPress={discardChanges}
                class={isCGear() ? "rounded-[2px] shadow-none" : undefined}
                testID="citation-comment-discard"
              />
              <UiButton
                variant="secondary"
                size="xs"
                label="Keep editing"
                onPress={keepEditing}
                class={isCGear() ? "rounded-[2px] border-border/85 bg-transparent shadow-none" : undefined}
                testID="citation-comment-keep"
              />
            </If>
            <If when={!confirmingDiscard()}>
              <UiButton
                variant="ghost"
                size="xs"
                label="Cancel"
                onPress={requestCancel}
                class={isCGear() ? "rounded-[2px]" : undefined}
                testID="citation-comment-cancel"
              />
              <UiButton
                variant={
                  props.onSaveAndSend !== undefined && validation().valid
                    ? "secondary"
                    : "primary"
                }
                size="xs"
                label={validation().valid ? "Save" : "Shorten comment"}
                disabled={!validation().valid}
                onPress={saveComment}
                class={
                  isCGear() && props.onSaveAndSend !== undefined && validation().valid
                    ? "rounded-[2px] border-border/85 bg-transparent shadow-none hover:bg-accent/70 dark:bg-transparent dark:hover:bg-accent/60"
                    : undefined
                }
                testID="citation-comment-save"
              />
              <If when={props.onSaveAndSend !== undefined && validation().valid}>
                <UiButton
                  variant="primary"
                  size="xs"
                  label="Send"
                  onPress={saveAndSendComment}
                  class="px-2.5"
                  testID="citation-comment-send"
                />
              </If>
            </If>
          </View>
        </View>
      </View>
    </View>
  );

  return (
    <>
      <If when={isPopover()}>
        <Popover
          open={props.open && !useBoundsOverlay()}
          anchor={props.anchor}
          trigger={props.trigger}
          placement={props.placement ?? "top"}
          align={props.align ?? "end"}
          offset={6}
          margin={8}
          closeOnEscape={false}
          closeOnPressOutside
          onCancel={requestCancel}
          onOpenChange={({ open, reason }) => {
            if (open) {
              props.onOpenChange(true);
              return;
            }
            if (reason === "cancel") {
              requestCancel();
              return;
            }
            handleOutsidePress();
          }}
          testID="citation-comment-popover"
          popupClass={
            isCGear()
              ? "border-0 bg-transparent p-0 text-popover-foreground shadow-none"
              : "overflow-hidden rounded-xl border border-border/80 bg-popover p-0 text-popover-foreground shadow-xl"
          }
          popupStyle={{
            width: popoverWidth(),
            ...(isCGear() ? { filter: CGEAR_POPOVER_DROP_SHADOW } : {}),
          }}
        >
          {renderEditorBody(true)}
        </Popover>
        <If when={useBoundsOverlay()}>
          <Overlay
            anchor={props.anchorBounds!}
            placement="bottom"
            align="start"
            offset={6}
            margin={8}
            onPressOutside={handleOutsidePress}
            onCancel={requestCancel}
          >
            <View
              testID="citation-comment-overlay"
              class={
                isCGear()
                  ? "bg-transparent p-0 text-popover-foreground"
                  : "overflow-hidden rounded-xl border border-border/80 bg-popover p-0 text-popover-foreground shadow-xl"
              }
              style={{
                width: popoverWidth(),
                ...(isCGear() ? { filter: CGEAR_POPOVER_DROP_SHADOW } : {}),
              }}
            >
              {renderEditorBody(true)}
            </View>
          </Overlay>
        </If>
      </If>
      <If when={!isPopover()}>
        <Dialog
          open={props.open}
          animation="fade"
          role="dialog"
          accessibilityLabel="Edit citation comment"
          closeOnEscape={false}
          closeOnBackdropPress={false}
          onCancel={requestCancel}
          backdropClass="bg-black/55"
          testID="citation-comment-dialog"
          class={
            isCGear()
              ? "m-auto w-full border-0 bg-transparent p-0 text-popover-foreground shadow-none"
              : "m-auto w-full overflow-hidden rounded-xl border border-border/80 bg-popover p-0 text-popover-foreground shadow-2xl"
          }
          style={{
            maxWidth: dialogMaxWidth(),
            ...(isCGear() ? { filter: CGEAR_DIALOG_DROP_SHADOW } : {}),
          }}
        >
          {renderEditorBody(false)}
        </Dialog>
      </If>
    </>
  );
}

export interface AssistantCitationChipProps {
  citation: AssistantCitation;
  sourceStatus?: AssistantCitationSourceStatus;
  editorOpen: boolean;
  editorAnchorBounds?: Bounds | null;
  onEditorOpenChange: (open: boolean) => void;
  onJumpToSource: (citation: AssistantCitation) => void;
  onSaveComment: (comment: string) => void;
  onSaveAndSendComment?: (comment: string) => void;
  onCancelComment?: () => void;
  onCopyCitation?: (text: string) => Promise<unknown> | null | void;
  onRemove: () => void;
  onRestoreFocus?: () => void;
  themeStyle?: ThemeStyle;
  testID?: string;
}

export function AssistantCitationChip(props: AssistantCitationChipProps) {
  const isCGear = computed(() => props.themeStyle === "cgear");
  const copied = signal(false);
  const chipRef = signal<ViewRef | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let copyGeneration = 0;
  let disposed = false;

  const clearCopyTimer = () => {
    if (copyTimer !== null) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    copyGeneration += 1;
    clearCopyTimer();
  });

  const label = computed(() => assistantCitationLabel(props.citation));
  const statusBadge = computed(() =>
    props.sourceStatus !== undefined ? sourceStatusBadge(props.sourceStatus) : null,
  );
  const hasComment = computed(() => Boolean(props.citation.comment?.trim()));

  const copyCitation = () => {
    const serialized = serializeAssistantCitation(props.citation);
    clearCopyTimer();
    copied.set(false);
    const generation = ++copyGeneration;
    const result = props.onCopyCitation?.(serialized);
    if (result === null || result === undefined) return;
    void Promise.resolve(result).then(
      () => {
        if (disposed || generation !== copyGeneration) return;
        copied.set(true);
        toast.success("Citation copied");
        copyTimer = setTimeout(() => {
          copyTimer = null;
          if (!disposed) copied.set(false);
        }, 1600);
      },
      () => undefined,
    );
  };

  return (
    <View
      ref={(node) => chipRef.set(node ?? null)}
      class={
        isCGear()
          ? "flex-row items-center gap-0.5 rounded-[2px] border border-border/85 bg-muted/45 px-1.5 py-0.5"
          : "flex-row items-center gap-0.5 rounded-lg border border-border/70 bg-muted/45 px-1.5 py-0.5"
      }
      style={{ maxWidth: 320 }}
      testID={props.testID ?? "assistant-citation-chip"}
    >
      <UiButton
        variant="ghost"
        size="xs"
        onPress={() => props.onJumpToSource(props.citation)}
        accessibilityLabel={`View cited assistant text: ${label()}`}
        testID="citation-chip-jump"
        leading={<UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />}
        class={
          isCGear()
            ? "min-w-0 flex-1 justify-start rounded-[2px] px-1 py-0.5"
            : "min-w-0 flex-1 justify-start rounded-sm px-1 py-0.5"
        }
        contentClass="relative flex-1 min-w-0 flex-row items-center justify-start gap-1"
      >
        <Text
          class="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
          testID="citation-chip-label"
        >
          {label()}
        </Text>
      </UiButton>

      <If when={hasComment()}>
        <UiBadge label="Comment" tone="accent" testID="citation-chip-comment-badge" />
      </If>
      <If when={statusBadge()}>
        {(badge) => (
          <UiBadge
            label={badge().label}
            tone={badge().tone}
            testID="citation-chip-status"
          />
        )}
      </If>

      <AssistantCitationCommentEditor
        mode="popover"
        anchor={chipRef()}
        anchorBounds={props.editorAnchorBounds}
        placement="top"
        align="end"
        citation={props.citation}
        open={props.editorOpen}
        themeStyle={props.themeStyle}
        onOpenChange={props.onEditorOpenChange}
        onSave={props.onSaveComment}
        onSaveAndSend={props.onSaveAndSendComment}
        onCancel={props.onCancelComment}
        onRestoreFocus={props.onRestoreFocus}
        trigger={
          <Tooltip
            side="top"
            delayDuration={400}
            trigger={
              <HoverView
                role="button"
                focusable
                accessibilityState={{ expanded: props.editorOpen }}
                accessibilityLabel={hasComment() ? "Edit citation comment" : "Add comment to citation"}
                testID="citation-chip-edit-comment"
                class="size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <UiIcon name="pencil" class="size-3 shrink-0 tint-muted-foreground" />
              </HoverView>
            }
          >
            <TooltipContent text={hasComment() ? "Edit comment" : "Add comment"} />
          </Tooltip>
        }
      />

      <If when={props.onCopyCitation !== undefined}>
        <Tooltip
          side="top"
          delayDuration={400}
          trigger={
            <UiIconButton
              icon={copied() ? "check" : "copy"}
              size="xs"
              accessibilityLabel={copied() ? "Citation copied" : "Copy citation"}
              onPress={copyCitation}
              testID="citation-chip-copy"
            />
          }
        >
          <TooltipContent text={copied() ? "Copied" : "Copy citation"} />
        </Tooltip>
      </If>
      <Tooltip
        side="top"
        delayDuration={400}
        trigger={
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Remove citation"
            onPress={props.onRemove}
            testID="citation-chip-remove"
          />
        }
      >
        <TooltipContent text="Remove citation" />
      </Tooltip>
    </View>
  );
}

export interface PendingAssistantCitationsBarProps {
  citations: readonly AssistantCitation[];
  sourceStatuses?: Record<string, AssistantCitationSourceStatus>;
  activeEditorIndex?: number | null;
  activeEditorAnchorBounds?: Bounds | null;
  removeOnCancelIndex?: number | null;
  onActiveEditorIndexChange?: (index: number | null) => void;
  onJumpToSource: (citation: AssistantCitation) => void;
  onSaveComment: (index: number, comment: string) => void;
  onSaveAndSendComment?: (index: number, comment: string) => void;
  onCopyCitation?: (text: string) => Promise<unknown> | null | void;
  onRemove: (index: number) => void;
  onRestoreFocus?: () => void;
  themeStyle?: ThemeStyle;
}

export function PendingAssistantCitationsBar(props: PendingAssistantCitationsBarProps) {
  const isCGear = computed(() => props.themeStyle === "cgear");
  const internalOpenIndex = signal<number | null>(null);
  const openIndex = computed(() =>
    props.activeEditorIndex !== undefined ? props.activeEditorIndex : internalOpenIndex(),
  );
  const setOpenIndex = (next: number | null) => {
    if (props.onActiveEditorIndexChange !== undefined) {
      props.onActiveEditorIndexChange(next);
    } else {
      internalOpenIndex.set(next);
    }
  };

  return (
    <If when={props.citations.length > 0}>
      <View class="shrink-0 px-5 pb-1" testID="citation-bar-container">
        <Card
          class={
            isCGear()
              ? "w-full self-center flex-row flex-wrap items-center gap-1.5 rounded-[2px] border-border/80 bg-muted/25 px-2 py-1.5 shadow-none"
              : "w-full self-center flex-row flex-wrap items-center gap-1.5 rounded-xl border-border/60 bg-muted/25 px-2 py-1.5 shadow-none"
          }
          style={{ maxWidth: 736 }}
          testID="assistant-citations-bar"
        >
          <Each
            of={props.citations}
            key={(citation, idx) => `${idx}:${citation.environmentId}:${citation.threadId}:${citation.messageId}:${citation.start}:${citation.end}`}
          >
            {(citation, idx) => (
              <AssistantCitationChip
                citation={citation()}
                themeStyle={props.themeStyle}
                sourceStatus={props.sourceStatuses?.[serializeAssistantCitation(citation())]}
                editorOpen={openIndex() === idx()}
                editorAnchorBounds={
                  openIndex() === idx() ? props.activeEditorAnchorBounds ?? null : null
                }
                onEditorOpenChange={(open) => setOpenIndex(open ? idx() : null)}
                onJumpToSource={props.onJumpToSource}
                onSaveComment={(comment) => props.onSaveComment(idx(), comment)}
                onSaveAndSendComment={
                  props.onSaveAndSendComment !== undefined
                    ? (comment) => props.onSaveAndSendComment?.(idx(), comment)
                    : undefined
                }
                onCancelComment={
                  props.removeOnCancelIndex === idx()
                    ? () => {
                        if (openIndex() === idx()) setOpenIndex(null);
                        props.onRemove(idx());
                      }
                    : undefined
                }
                onCopyCitation={props.onCopyCitation}
                onRemove={() => {
                  if (openIndex() === idx()) setOpenIndex(null);
                  props.onRemove(idx());
                }}
                onRestoreFocus={props.onRestoreFocus}
                testID={`assistant-citation-chip-${idx()}`}
              />
            )}
          </Each>
        </Card>
      </View>
    </If>
  );
}

export interface PendingAssistantCitationBarProps {
  citation: AssistantCitation;
  sourceStatus: AssistantCitationSourceStatus;
  editorOpen: boolean;
  onEditorOpenChange: (open: boolean) => void;
  onJumpToSource: (citation: AssistantCitation) => void;
  onSaveComment: (comment: string) => void;
  onCopyCitation?: (text: string) => Promise<unknown> | null | void;
  onRemove: () => void;
  onRestoreFocus?: () => void;
  themeStyle?: ThemeStyle;
}

/**
 * Single-citation wrapper kept compatible with Workspace.tsx until multi-citation wiring lands.
 */
export function PendingAssistantCitationBar(props: PendingAssistantCitationBarProps) {
  return (
    <View class="shrink-0 px-5 pb-1" testID="citation-bar-container">
      <View class="w-full self-center flex-row items-center" style={{ maxWidth: 736 }}>
        <AssistantCitationChip
          citation={props.citation}
          themeStyle={props.themeStyle}
          sourceStatus={props.sourceStatus}
          editorOpen={props.editorOpen}
          onEditorOpenChange={props.onEditorOpenChange}
          onJumpToSource={props.onJumpToSource}
          onSaveComment={props.onSaveComment}
          onCopyCitation={props.onCopyCitation}
          onRemove={props.onRemove}
          onRestoreFocus={props.onRestoreFocus}
          testID="assistant-citation-chip"
        />
      </View>
    </View>
  );
}

export interface AssistantCitationEmbedProps {
  citation: AssistantCitation;
  leading: boolean;
  trailing: boolean;
  onJumpToCitation?: (citation: AssistantCitation) => void;
  testID?: string;
}

export function AssistantCitationEmbed(props: AssistantCitationEmbedProps) {
  const wholeResponse = computed(
    () => props.citation.prefix === "" && props.citation.suffix === "",
  );
  const prefixPreview = computed(() =>
    assistantCitationContextSnippet(props.citation.prefix, "prefix", 20),
  );
  const suffixPreview = computed(() =>
    assistantCitationContextSnippet(props.citation.suffix, "suffix", 20),
  );
  const label = computed(() => {
    const { comment: _comment, ...quoted } = props.citation;
    return `Go to quoted response: ${assistantCitationLabel(quoted)}`;
  });

  return (
    <View
      testID={props.testID ?? "assistant-citation-embed"}
      class="w-full min-w-0 max-w-full"
      classList={{
        "mt-2": !props.leading,
        "mb-2": !props.trailing,
      }}
    >
      <View
        role="button"
        focusable
        onPress={() => props.onJumpToCitation?.(props.citation)}
        accessibilityLabel={label()}
        testID="assistant-citation-embed-link"
        class="w-full min-w-0 max-w-full cursor-pointer overflow-hidden rounded-lg border border-foreground/10 bg-black/5 px-2.5 py-1.5 text-left transition-colors hover:bg-black/10 active:opacity-85 focus-visible:ring-2 focus-visible:ring-ring dark:bg-black/35 dark:hover:bg-black/50"
      >
        <View class="min-w-0 max-w-full border-l-2 border-foreground/25 pl-2">
          <If when={wholeResponse()}>
            <Text
              testID="assistant-citation-embed-text"
              class="min-w-0 max-w-full whitespace-normal line-clamp-3 text-xs leading-relaxed text-muted-foreground"
            >
              {flattenText(props.citation.text)}
            </Text>
          </If>
          <If when={!wholeResponse()}>
            <Text
              testID="assistant-citation-embed-text"
              class="min-w-0 max-w-full whitespace-normal line-clamp-3 text-xs leading-relaxed text-muted-foreground"
            >
              {prefixPreview() !== "" ? `…${prefixPreview()}` : ""}
              <Text
                testID="assistant-citation-embed-highlight"
                class="rounded-sm bg-foreground/15 px-0.5 font-medium text-foreground"
              >
                {flattenText(props.citation.text)}
              </Text>
              {suffixPreview() !== "" ? `${suffixPreview()}…` : ""}
            </Text>
          </If>
        </View>
      </View>
      <If when={Boolean(props.citation.comment?.trim())}>
        <Text
          testID="assistant-citation-embed-comment"
          class="mt-1.5 min-w-0 max-w-full whitespace-normal text-sm leading-relaxed text-message-foreground select-text"
        >
          {props.citation.comment ?? ""}
        </Text>
      </If>
    </View>
  );
}

export interface AssistantSelectionToolbarProps {
  citation: AssistantCitation;
  anchor: Bounds;
  onCite: (citation: AssistantCitation) => void;
  onAskInSideChat?: (citation: AssistantCitation) => void;
  onDismiss: () => void;
  onPointerInsideChange?: (inside: boolean) => void;
  themeStyle?: ThemeStyle;
}

export function AssistantSelectionToolbar(props: AssistantSelectionToolbarProps) {
  const themeStyle = computed<ThemeStyle>(() => props.themeStyle ?? "clean");
  const isCGear = computed(() => themeStyle() === "cgear");
  const toolbarChamfer = computed(() => cgearChamferFrameStyles(themeStyle(), 5));
  const tooLong = computed(
    () => props.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  );

  return (
    <Overlay
      anchor={props.anchor}
      placement="top"
      align="start"
      offset={6}
      margin={8}
      onPressOutside={props.onDismiss}
      onCancel={props.onDismiss}
    >
      <View
        role="toolbar"
        accessibilityLabel="Selection actions"
        testID="assistant-selection-toolbar"
        onMouseEnter={() => props.onPointerInsideChange?.(true)}
        onMouseLeave={() => props.onPointerInsideChange?.(false)}
        style={isCGear() ? { filter: CGEAR_POPOVER_DROP_SHADOW } : undefined}
      >
        <View
          class={isCGear() ? "border border-input bg-popover text-popover-foreground" : ""}
          style={toolbarChamfer().outer}
        >
          <View
            class={
              isCGear()
                ? "flex-row items-center gap-0.5 p-1"
                : "flex-row items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
            }
            style={toolbarChamfer().inner}
          >
            <UiButton
              size="xs"
              variant="ghost"
              disabled={tooLong()}
              accessibilityLabel={tooLong() ? "Selection is too long to cite" : "Cite selection in composer"}
              onPress={() => {
                if (!tooLong()) props.onCite(props.citation);
              }}
              class={isCGear() ? "rounded-[2px]" : undefined}
              testID="assistant-selection-cite"
            >
              <UiIcon name="quote" class="size-3 shrink-0 tint-foreground" />
              <Text class="text-xs font-medium text-foreground">
                {tooLong() ? "Shorten selection" : "Cite"}
              </Text>
            </UiButton>
            <If when={props.onAskInSideChat !== undefined}>
              <Separator orientation="vertical" class="mx-0.5 h-4" />
              <UiButton
                size="xs"
                variant="ghost"
                disabled={tooLong()}
                accessibilityLabel="Ask in side chat"
                onPress={() => {
                  if (!tooLong()) props.onAskInSideChat?.(props.citation);
                }}
                class={isCGear() ? "rounded-[2px]" : undefined}
                testID="assistant-selection-ask-side-chat"
              >
                <UiIcon name="messageSquare" class="size-3 shrink-0 tint-foreground" />
                <Text class="text-xs font-medium text-foreground">Ask in side chat</Text>
              </UiButton>
            </If>
          </View>
        </View>
      </View>
    </Overlay>
  );
}
