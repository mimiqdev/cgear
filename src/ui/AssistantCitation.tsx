import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";

import {
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  assistantCitationCommentChanged,
  assistantCitationExcerptPreview,
  assistantCitationLabel,
  serializeAssistantCitation,
  validateAssistantCitationComment,
  type AssistantCitation,
  type AssistantCitationSourceStatus,
} from "./assistantCitations";
import { UiIcon, UiIconButton } from "./icons";
import { UiBadge, UiButton } from "./primitives";

export interface AssistantCitationCommentEditorProps {
  citation: AssistantCitation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (comment: string) => void;
  onRestoreFocus?: () => void;
}

export function AssistantCitationCommentEditor(props: AssistantCitationCommentEditorProps) {
  const draft = signal(props.citation.comment ?? "");
  const confirmingDiscard = signal(false);
  let lastSessionKey: string | null = null;

  const sessionKey = computed(() =>
    props.open ? `${serializeAssistantCitation(props.citation)}` : "",
  );

  effect(() => {
    const key = sessionKey();
    if (key === "") {
      lastSessionKey = null;
      confirmingDiscard.set(false);
      return;
    }
    if (key !== lastSessionKey) {
      lastSessionKey = key;
      draft.set(props.citation.comment ?? "");
      confirmingDiscard.set(false);
    }
  });

  const validation = computed(() => validateAssistantCitationComment(draft()));
  const showCounter = computed(
    () => draft().length >= ASSISTANT_CITATION_MAX_COMMENT_LENGTH - 500,
  );
  const excerpt = computed(() => assistantCitationExcerptPreview(props.citation.text, 180));

  const finishClose = () => {
    confirmingDiscard.set(false);
    props.onOpenChange(false);
    props.onRestoreFocus?.();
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
    finishClose();
  };

  const discardChanges = () => {
    draft.set(props.citation.comment ?? "");
    finishClose();
  };

  const keepEditing = () => {
    confirmingDiscard.set(false);
  };

  const saveComment = () => {
    if (!validation().valid) return;
    props.onSave(draft());
    finishClose();
  };

  return (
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
      class="m-auto w-full max-w-lg overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
    >
      <View class="gap-3 p-4" testID="citation-comment-editor">
        <View class="flex-row items-center justify-between gap-2 border-b border-border/60 pb-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <UiIcon name="quote" class="size-3.5 shrink-0 tint-muted-foreground" />
            <Text class="truncate text-sm font-medium text-foreground">
              {props.citation.comment ? "Edit citation comment" : "Add comment to citation"}
            </Text>
          </View>
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Close citation comment editor"
            onPress={requestCancel}
            testID="citation-comment-close"
          />
        </View>

        <View class="rounded-lg border border-border/60 bg-muted/40 px-3 py-2">
          <Text class="text-xs leading-relaxed text-muted-foreground" testID="citation-comment-excerpt">
            {excerpt()}
          </Text>
        </View>

        <View class="gap-1.5">
          <Input
            value={draft()}
            onChange={({ value }) => {
              confirmingDiscard.set(false);
              draft.set(value);
            }}
            onSubmit={saveComment}
            onKeyDown={(event) => {
              if (event.isComposing) return;
              if (event.key === "Escape") {
                requestCancel();
              }
            }}
            placeholder="Add an optional comment…"
            multiline
            submitBehavior="submit"
            autoFocus
            accessibilityLabel="Comment on selected text"
            testID="citation-comment-input"
            class="min-h-20 max-h-48 w-full rounded-md border border-input bg-background px-2.5 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
          />

          <View class="flex-row items-center justify-between gap-2">
            <If when={validation().error !== null}>
              <Text
                role="alert"
                testID="citation-comment-error"
                class="flex-1 text-xs text-red-700 dark:text-red-300"
              >
                {validation().error}
              </Text>
            </If>
            <If when={validation().error === null}>
              <Text class="flex-1 text-xs text-muted-foreground">
                Enter to save · Shift+Enter for newline · Esc to cancel
              </Text>
            </If>
            <If when={showCounter()}>
              <Text
                testID="citation-comment-count"
                class="shrink-0 text-xs font-mono"
                classList={{
                  "text-muted-foreground": validation().valid,
                  "text-red-700 dark:text-red-300": !validation().valid,
                }}
              >
                {`${validation().length} / ${ASSISTANT_CITATION_MAX_COMMENT_LENGTH}`}
              </Text>
            </If>
          </View>
        </View>

        <View class="flex-row flex-wrap items-center justify-end gap-2 pt-1">
          <If when={confirmingDiscard()}>
            <Text
              role="status"
              testID="citation-comment-discard-prompt"
              class="mr-auto text-xs text-muted-foreground"
            >
              Discard your comment?
            </Text>
            <UiButton
              variant="danger"
              size="xs"
              label="Discard"
              onPress={discardChanges}
              testID="citation-comment-discard"
            />
            <UiButton
              variant="secondary"
              size="xs"
              label="Keep editing"
              onPress={keepEditing}
              testID="citation-comment-keep"
            />
          </If>
          <If when={!confirmingDiscard()}>
            <UiButton
              variant="ghost"
              size="xs"
              label="Cancel"
              onPress={requestCancel}
              testID="citation-comment-cancel"
            />
            <UiButton
              variant="primary"
              size="xs"
              label={validation().valid ? "Save" : "Shorten comment"}
              disabled={!validation().valid}
              onPress={saveComment}
              testID="citation-comment-save"
            />
          </If>
        </View>
      </View>
    </Dialog>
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

export function PendingAssistantCitationBar(props: PendingAssistantCitationBarProps) {
  const copied = signal(false);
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
  const statusBadge = computed(() => sourceStatusBadge(props.sourceStatus));
  const hasComment = computed(() => Boolean(props.citation.comment?.trim()));
  const excerptLabel = computed(() => assistantCitationExcerptPreview(props.citation.text, 96));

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
        copyTimer = setTimeout(() => {
          copyTimer = null;
          if (!disposed) copied.set(false);
        }, 1600);
      },
      () => undefined,
    );
  };

  return (
    <View class="shrink-0 px-5 pb-1" testID="citation-bar-container">
      <View
        class="w-full self-center flex-row items-center gap-1.5 rounded-lg border border-border/70 bg-muted/35 px-2 py-1"
        style={{ maxWidth: 736 }}
        testID="assistant-citation-chip"
      >
        <Button
          onPress={() => props.onJumpToSource(props.citation)}
          accessibilityLabel={`Go to cited assistant text: ${label()}`}
          testID="citation-chip-jump"
          class="min-w-0 flex-1 flex-row items-center gap-1.5 rounded-md px-1.5 py-0.5 hover:bg-accent/70 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />
          <View class="min-w-0 flex-1 gap-0.5">
            <View class="flex-row items-center gap-1.5">
              <Text class="truncate text-xs font-medium text-foreground" testID="citation-chip-label">
                {label()}
              </Text>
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
            </View>
            <If when={hasComment()}>
              <Text class="truncate text-xs text-muted-foreground" testID="citation-chip-excerpt">
                {excerptLabel()}
              </Text>
            </If>
          </View>
        </Button>

        <UiIconButton
          icon="pencil"
          size="xs"
          accessibilityLabel={hasComment() ? "Edit citation comment" : "Add comment to citation"}
          onPress={() => props.onEditorOpenChange(true)}
          testID="citation-chip-edit-comment"
        />
        <UiIconButton
          icon={copied() ? "check" : "copy"}
          size="xs"
          accessibilityLabel={copied() ? "Citation copied" : "Copy citation"}
          onPress={copyCitation}
          testID="citation-chip-copy"
        />
        <UiIconButton
          icon="x"
          size="xs"
          accessibilityLabel="Remove citation"
          onPress={props.onRemove}
          testID="citation-chip-remove"
        />
      </View>

      <AssistantCitationCommentEditor
        citation={props.citation}
        open={props.editorOpen}
        onOpenChange={props.onEditorOpenChange}
        onSave={props.onSaveComment}
        onRestoreFocus={props.onRestoreFocus}
      />
    </View>
  );
}
