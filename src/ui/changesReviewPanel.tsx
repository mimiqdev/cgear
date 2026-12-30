// Review UI components for ChangesTab: inline diff composer, inline annotation
// card, and the bottom review comments bar.

import { computed, effect, type Accessor, type InputRef } from "nsh";
import { Scroll, Text, View } from "nsh";
import { Input as BaseInput } from "nsh/base";
import { Alert, AlertDescription, Badge, Button, Card, CardContent, Spinner } from "nsh-shadcn";

import {
  resolvedAnnotationLocation,
  type ChangesReviewController,
  type ReviewCommentTarget,
} from "./changesReviewController";
import { HoverBaseButton, UiIcon, UiIconButton } from "./icons";
import { localDiffCommentRangeLabel, sendReviewButtonLabel } from "./localDiffComments";
import { CompactSelect } from "./primitives";
import { reviewLocationLabel, type ResolvedReviewAnnotation } from "./reviewDiff";

export interface ReviewComposerProps {
  target: Accessor<ReviewCommentTarget | null>;
  draft: Accessor<string>;
  autoFocus: Accessor<boolean>;
  focusRequest: Accessor<number>;
  onDraftChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
  onQuote: () => void;
  onOpenSource: () => void;
}

export function ReviewComposer(props: ReviewComposerProps) {
  let inputRef: InputRef | null = null;
  let observedFocusRequest = props.focusRequest();
  effect(() => {
    const request = props.focusRequest();
    if (request === observedFocusRequest) return;
    observedFocusRequest = request;
    queueMicrotask(() => {
      if (request !== props.focusRequest()) return;
      inputRef?.focus();
    });
  });
  const targetLabel = computed(() => {
    const target = props.target();
    if (target === null) return "";
    return reviewLocationLabel({
      filePath: target.line.filePath ?? "",
      lineNumber: target.lines[0]?.lineNumber ?? target.line.lineNumber,
      endLineNumber: target.line.lineNumber,
      repositoryName: target.line.repositoryName,
      repositoryRelativePath: target.line.repositoryRelativePath,
    });
  });
  return (
    <View
      class="gap-1.5 border-l-2 border-primary/60 bg-primary/5 px-2 py-2"
      testID="vcs-review-composer"
    >
      <View class="flex-row items-center gap-1.5">
        <HoverBaseButton
          onPress={props.onOpenSource}
          accessibilityLabel={`Open ${targetLabel() || "review location"} in Files`}
          testID="vcs-review-composer-open"
          class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
        >
          <UiIcon name="quote" class="size-3 shrink-0 tint-primary" />
          <Text
            class="flex-1 min-w-0 truncate text-xs font-mono text-muted-foreground"
            testID="vcs-review-composer-target"
          >
            {targetLabel()}
          </Text>
        </HoverBaseButton>
      </View>
      <BaseInput
        ref={(el) => {
          inputRef = el;
        }}
        value={props.draft()}
        onChange={({ value }) => props.onDraftChange(value)}
        onSubmit={props.onSubmit}
        onKeyDown={(event) => {
          if (event.isComposing) return;
          if (event.key === "Escape") {
            props.onCancel();
          }
        }}
        placeholder="Add a review comment…"
        autoFocus={props.autoFocus()}
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        testID="vcs-review-comment-input"
        class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
      />
      <View class="flex-row items-center justify-end gap-1.5">
        <Button
          size="xs"
          variant="ghost"
          label="Cancel"
          onPress={props.onCancel}
          testID="vcs-review-comment-cancel"
          class="h-6 px-2 text-xs"
        />
        <Button
          size="xs"
          variant="ghost"
          label="Quote"
          onPress={props.onQuote}
          testID="vcs-review-comment-quote"
          class="h-6 px-2 text-xs"
        />
        <Button
          size="xs"
          variant="default"
          label="Add comment"
          disabled={props.draft().trim() === ""}
          onPress={props.onSubmit}
          testID="vcs-review-comment-submit"
          class="h-6 px-2 text-xs"
        />
      </View>
    </View>
  );
}

export interface ReviewAnnotationCardProps {
  entry: ResolvedReviewAnnotation;
  review: ChangesReviewController;
}

export function ReviewAnnotationCard(props: ReviewAnnotationCardProps) {
  const { entry, review } = props;
  const isEditing = () =>
    review.editingCommentKind() === "annotation" &&
    review.editingCommentId() === entry.annotation.id;
  return (
    <View class="gap-1 border-l-2 border-primary/50 bg-background/95 px-2.5 py-1.5 shadow-xs">
      <View class="flex-row items-center gap-1.5">
        <HoverBaseButton
          onPress={() => review.openAnnotationSource(entry.annotation.id)}
          accessibilityLabel={`Open ${resolvedAnnotationLocation(entry)} in Files`}
          class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
        >
          <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
          <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
            {resolvedAnnotationLocation(entry)}
          </Text>
        </HoverBaseButton>
        <If when={entry.statusLabel !== null}>
          <Badge
            variant="outline"
            label={entry.statusLabel ?? ""}
            class="h-4 border-amber-500/30 bg-amber-500/10 px-1 text-[10px] text-amber-700 dark:text-amber-300"
          />
        </If>
        <UiIconButton
          icon="pencil"
          size="xs"
          accessibilityLabel={`Edit review comment on ${resolvedAnnotationLocation(entry)}`}
          onPress={() =>
            review.startEditAnnotation(entry.annotation.id, entry.annotation.comment)
          }
        />
        <UiIconButton
          icon="trash"
          size="xs"
          tone="danger"
          accessibilityLabel={`Delete review comment on ${reviewLocationLabel({
            filePath: entry.annotation.filePath,
            lineNumber: entry.startLineNumber,
            endLineNumber: entry.lineNumber,
            repositoryName: entry.annotation.repositoryName,
            repositoryRelativePath: entry.annotation.repositoryRelativePath,
          })}`}
          onPress={() => review.removeAnnotation(entry.annotation.id)}
        />
      </View>
      <If when={isEditing()}>
        <View class="gap-1 pt-0.5">
          <BaseInput
            value={review.editingCommentDraft()}
            onChange={({ value: next }) => review.editingCommentDraft.set(next)}
            onSubmit={review.saveEditComment}
            onKeyDown={(event) => {
              if (event.isComposing) return;
              if (event.key === "Escape") review.cancelEditComment();
            }}
            autoFocus
            placeholder="Edit review comment…"
            class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
          />
          <View class="flex-row items-center justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              label="Cancel"
              onPress={review.cancelEditComment}
              class="h-6 px-2 text-xs"
            />
            <Button
              size="xs"
              variant="default"
              label="Save"
              disabled={review.editingCommentDraft().trim() === ""}
              onPress={review.saveEditComment}
              class="h-6 px-2 text-xs"
            />
          </View>
        </View>
      </If>
      <If when={!isEditing() && entry.annotation.comment !== ""}>
        <Text class="text-xs text-foreground select-text">
          {entry.annotation.comment}
        </Text>
      </If>
    </View>
  );
}

export interface ChangesReviewPanelProps {
  review: ChangesReviewController;
  onJumpToFile: (filePath: string) => void;
}

export function ChangesReviewPanel(props: ChangesReviewPanelProps) {
  const { review, onJumpToFile } = props;
  return (
    <View
      testID="vcs-review-panel"
      class="shrink-0 border-t border-border/60 bg-muted/20 px-3 py-2 gap-1.5"
    >
      <View class="flex-row items-center gap-1.5">
        <HoverBaseButton
          onPress={() => review.reviewDrawerOpen.update((open) => !open)}
          accessibilityLabel={
            review.reviewDrawerOpen() ? "Collapse review comments" : "Expand review comments"
          }
          class="flex-1 min-w-0 flex-row items-center gap-1.5"
        >
          <UiIcon
            name={review.reviewDrawerOpen() ? "chevronDown" : "chevronRight"}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <UiIcon name="messageSquare" class="size-3.5 shrink-0 tint-muted-foreground" />
          <If when={review.localReviewWrite() === "saving"} else={
            <View class="flex-row items-center gap-1.5 min-w-0">
              <Text class="truncate text-xs font-medium text-muted-foreground">
                Review comments
              </Text>
              <Badge
                variant="secondary"
                label={`${review.totalReviewCount()}`}
                class="h-4 px-1.5 font-mono text-[10px]"
              />
            </View>
          }>
            <Text class="truncate text-xs text-muted-foreground" testID="vcs-review-saving">
              Saving locally…
            </Text>
          </If>
        </HoverBaseButton>
        <If when={review.totalReviewCount() > 0}>
          <Button
            size="xs"
            variant="ghost"
            label="Clear all"
            onPress={review.clearAnnotations}
            testID="vcs-clear-review"
            class="h-6 px-2 text-xs"
          />
        </If>
        <Button
          size="xs"
          variant="default"
          label={sendReviewButtonLabel(review.totalReviewCount(), review.reviewBusy())}
          disabled={!review.canSendReview()}
          onPress={() => void review.sendReview()}
          testID="vcs-send-review"
          class="h-6 px-2 text-xs"
        >
          <If when={review.reviewBusy()}>
            <Spinner class="size-3" />
          </If>
        </Button>
      </View>

      <If when={review.fileCommentDraft() !== null}>
        <Card
          class="gap-0 rounded-md border-primary/40 bg-background py-0 shadow-none"
          testID="vcs-file-comment-composer"
        >
          <CardContent class="gap-1.5 p-2">
            <View class="flex-row items-center gap-1.5">
              <UiIcon name="messageSquare" class="size-3 shrink-0 tint-primary" />
              <Text class="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                {review.fileCommentDraft()?.filePath ?? ""}
              </Text>
              <CompactSelect
                items={[
                  { value: "new", title: "New" },
                  { value: "old", title: "Old" },
                ]}
                value={review.fileCommentDraft()?.side ?? "new"}
                size="xs"
                onValueChange={({ value }) => {
                  if (value !== "old" && value !== "new") return;
                  review.fileCommentDraft.update((current) =>
                    current === null ? null : { ...current, side: value },
                  );
                }}
                accessibilityLabel="Diff side"
                testID="vcs-file-comment-side"
                class="w-[68px]"
              />
              <BaseInput
                value={review.fileCommentDraft()?.startLine ?? ""}
                onChange={({ value }) => {
                  review.fileCommentError.set(null);
                  review.fileCommentDraft.update((current) =>
                    current === null ? null : { ...current, startLine: value },
                  );
                }}
                placeholder="Start"
                accessibilityLabel="Start line"
                testID="vcs-file-comment-start-line"
                class="h-6 w-14 rounded-md border border-border/60 bg-background px-1.5 font-mono text-xs text-foreground"
              />
              <Text class="text-xs text-muted-foreground">–</Text>
              <BaseInput
                value={review.fileCommentDraft()?.endLine ?? ""}
                onChange={({ value }) => {
                  review.fileCommentError.set(null);
                  review.fileCommentDraft.update((current) =>
                    current === null ? null : { ...current, endLine: value },
                  );
                }}
                placeholder="End"
                accessibilityLabel="End line"
                testID="vcs-file-comment-end-line"
                class="h-6 w-14 rounded-md border border-border/60 bg-background px-1.5 font-mono text-xs text-foreground"
              />
            </View>
            <If when={review.fileCommentPreviewSnippet() !== ""}>
              <View class="rounded border border-border/50 bg-muted/40 px-2 py-1">
                <Text
                  class="font-mono text-[11px] text-muted-foreground select-text"
                  testID="vcs-file-comment-snippet"
                >
                  {review.fileCommentPreviewSnippet()}
                </Text>
              </View>
            </If>
            <BaseInput
              value={review.fileCommentDraft()?.body ?? ""}
              onChange={({ value }) => {
                review.fileCommentError.set(null);
                review.fileCommentDraft.update((current) =>
                  current === null ? null : { ...current, body: value },
                );
              }}
              onSubmit={review.submitFileComment}
              onKeyDown={(event) => {
                if (event.isComposing) return;
                if (event.key === "Escape") review.cancelFileCommentComposer();
              }}
              autoFocus
              placeholder="Add a review comment for this line range…"
              accessibilityLabel="Review comment body"
              testID="vcs-file-comment-body"
              class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
            />
            <If when={review.fileCommentError() !== null}>
              <Text class="text-xs text-red-600 dark:text-red-400">
                {review.fileCommentError() ?? ""}
              </Text>
            </If>
            <View class="flex-row items-center justify-end gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                label="Cancel"
                onPress={review.cancelFileCommentComposer}
                testID="vcs-file-comment-cancel"
                class="h-6 px-2 text-xs"
              />
              <Button
                size="xs"
                variant="default"
                label="Add comment"
                disabled={(review.fileCommentDraft()?.body ?? "").trim() === ""}
                onPress={review.submitFileComment}
                testID="vcs-file-comment-submit"
                class="h-6 px-2 text-xs"
              />
            </View>
          </CardContent>
        </Card>
      </If>

      <If when={review.localReviewWrite() === "failed"}>
        <Alert
          variant="destructive"
          class="grid-cols-[1rem_1fr] gap-x-3 px-2 py-1.5"
          testID="vcs-review-storage-failed"
        >
          <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description="Could not save reviews on this device. Recent edits may be lost on reload."
            class="text-xs"
          />
        </Alert>
      </If>
      <If when={review.reviewOpenNotice() !== null}>
        <Alert
          variant="default"
          class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/30 bg-amber-500/10 px-2 py-1.5"
          testID="vcs-review-open-notice"
        >
          <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description={review.reviewOpenNotice() ?? ""}
            class="text-xs text-amber-800 dark:text-amber-300"
          />
        </Alert>
      </If>
      <If when={review.detachedDraft() !== null}>
        <Alert
          variant="default"
          class="grid-cols-[1rem_1fr] gap-x-3 border-amber-500/40 bg-amber-500/10 px-2 py-1.5"
          testID="vcs-review-draft-kept"
        >
          <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription class="gap-1">
            <Text
              class="text-xs text-amber-800 dark:text-amber-300"
              testID="vcs-review-draft-kept-location"
            >
              {`Draft kept — ${review.detachedDraftLocation()} is not in the current diff.`}
            </Text>
            <If when={(review.detachedDraft()?.text ?? "") !== ""}>
              <Text
                class="text-xs font-mono text-foreground select-text"
                testID="vcs-review-draft-text"
              >
                {review.detachedDraft()?.text ?? ""}
              </Text>
            </If>
            <Button
              size="xs"
              variant="ghost"
              label="Discard draft"
              onPress={review.discardDetachedDraft}
              testID="vcs-review-draft-discard"
              class="h-6 self-start px-2 text-xs"
            />
          </AlertDescription>
        </Alert>
      </If>

      <If when={review.reviewDrawerOpen() && review.totalReviewCount() > 0}>
        <Scroll style={{ maxHeight: 200 }} contentClass="gap-1" testID="vcs-review-annotations">
          <Each of={review.resolvedActiveAnnotations()} key={(entry) => entry.annotation.id}>
            {(entry) => {
              const isEditing = computed(
                () =>
                  review.editingCommentKind() === "annotation" &&
                  review.editingCommentId() === entry().annotation.id,
              );
              return (
                <View
                  class="gap-1 rounded-md border border-border/60 bg-background px-2 py-1.5"
                  testID={`vcs-review-annotation-${entry().annotation.id}`}
                >
                  <View class="flex-row items-center gap-1.5">
                    <HoverBaseButton
                      onPress={() => review.openAnnotationSource(entry().annotation.id)}
                      accessibilityLabel={`Open ${resolvedAnnotationLocation(entry())} in Files`}
                      testID={`vcs-review-annotation-open-${entry().annotation.id}`}
                      class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
                    >
                      <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                        {resolvedAnnotationLocation(entry())}
                      </Text>
                    </HoverBaseButton>
                    <Badge
                      variant="secondary"
                      label={`${entry().annotation.side} · ${
                        entry().lines.length > 1
                          ? entry().rangeLabel
                          : entry().annotation.lineKind === "add"
                            ? "added"
                            : entry().annotation.lineKind === "del"
                              ? "deleted"
                              : "context"
                      }`}
                      class="h-4 shrink-0 px-1.5 text-[10px] font-normal"
                    />
                    <UiIconButton
                      icon="pencil"
                      size="xs"
                      accessibilityLabel={`Edit review comment on ${resolvedAnnotationLocation(entry())}`}
                      onPress={() =>
                        review.startEditAnnotation(
                          entry().annotation.id,
                          entry().annotation.comment,
                        )
                      }
                      testID={`vcs-review-annotation-edit-${entry().annotation.id}`}
                    />
                    <UiIconButton
                      icon="trash"
                      size="xs"
                      tone="danger"
                      accessibilityLabel={`Delete review comment on ${reviewLocationLabel({
                        filePath: entry().annotation.filePath,
                        lineNumber: entry().startLineNumber,
                        endLineNumber: entry().lineNumber,
                        repositoryName: entry().annotation.repositoryName,
                        repositoryRelativePath:
                          entry().annotation.repositoryRelativePath,
                      })}`}
                      onPress={() => review.removeAnnotation(entry().annotation.id)}
                      testID={`vcs-review-annotation-delete-${entry().annotation.id}`}
                    />
                  </View>
                  <If when={isEditing()}>
                    <View class="gap-1 pt-0.5">
                      <BaseInput
                        value={review.editingCommentDraft()}
                        onChange={({ value }) => review.editingCommentDraft.set(value)}
                        onSubmit={review.saveEditComment}
                        onKeyDown={(event) => {
                          if (event.isComposing) return;
                          if (event.key === "Escape") review.cancelEditComment();
                        }}
                        autoFocus
                        placeholder="Edit review comment…"
                        testID={`vcs-review-annotation-edit-input-${entry().annotation.id}`}
                        class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                      />
                      <View class="flex-row items-center justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          label="Cancel"
                          onPress={review.cancelEditComment}
                          class="h-6 px-2 text-xs"
                        />
                        <Button
                          size="xs"
                          variant="default"
                          label="Save"
                          disabled={review.editingCommentDraft().trim() === ""}
                          onPress={review.saveEditComment}
                          testID={`vcs-review-annotation-edit-save-${entry().annotation.id}`}
                          class="h-6 px-2 text-xs"
                        />
                      </View>
                    </View>
                  </If>
                  <If when={!isEditing() && entry().annotation.comment !== ""}>
                    <Text class="text-xs text-foreground select-text">
                      {entry().annotation.comment}
                    </Text>
                  </If>
                </View>
              );
            }}
          </Each>

          <Each of={review.localComments()} key={(comment) => comment.id}>
            {(comment) => {
              const rangeLabel = computed(() =>
                localDiffCommentRangeLabel(comment()),
              );
              const isEditing = computed(
                () =>
                  review.editingCommentKind() === "local" &&
                  review.editingCommentId() === comment().id,
              );
              return (
                <View
                  class="gap-1 rounded-md border border-border/60 bg-background px-2 py-1.5"
                  testID={`vcs-local-comment-${comment().id}`}
                >
                  <View class="flex-row items-center gap-1.5">
                    <HoverBaseButton
                      onPress={() => onJumpToFile(comment().filePath)}
                      accessibilityLabel={`Jump to ${comment().filePath}:${rangeLabel()}`}
                      testID={`vcs-local-comment-open-${comment().id}`}
                      class="flex-1 min-w-0 flex-row items-center gap-1.5 rounded-md active:opacity-80"
                    >
                      <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
                      <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
                        {`${comment().filePath}:${rangeLabel()}`}
                      </Text>
                    </HoverBaseButton>
                    <Badge
                      variant="secondary"
                      label={`${comment().side} · ${rangeLabel()}`}
                      class="h-4 shrink-0 px-1.5 text-[10px] font-normal"
                    />
                    <UiIconButton
                      icon="pencil"
                      size="xs"
                      accessibilityLabel={`Edit review comment on ${comment().filePath}:${rangeLabel()}`}
                      onPress={() =>
                        review.startEditLocalComment(comment().id, comment().body)
                      }
                      testID={`vcs-local-comment-edit-${comment().id}`}
                    />
                    <UiIconButton
                      icon="trash"
                      size="xs"
                      tone="danger"
                      accessibilityLabel={`Delete review comment on ${comment().filePath}:${rangeLabel()}`}
                      onPress={() => review.removeLocalComment(comment().id)}
                      testID={`vcs-local-comment-delete-${comment().id}`}
                    />
                  </View>
                  <If when={comment().lineSnippet.trim() !== ""}>
                    <View class="rounded border border-border/40 bg-muted/35 px-2 py-1">
                      <Text class="font-mono text-[11px] text-muted-foreground select-text">
                        {comment().lineSnippet}
                      </Text>
                    </View>
                  </If>
                  <If when={isEditing()}>
                    <View class="gap-1 pt-0.5">
                      <BaseInput
                        value={review.editingCommentDraft()}
                        onChange={({ value }) => review.editingCommentDraft.set(value)}
                        onSubmit={review.saveEditComment}
                        onKeyDown={(event) => {
                          if (event.isComposing) return;
                          if (event.key === "Escape") review.cancelEditComment();
                        }}
                        autoFocus
                        placeholder="Edit review comment…"
                        testID={`vcs-local-comment-edit-input-${comment().id}`}
                        class="h-7 w-full rounded-md border border-border/60 bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                      />
                      <View class="flex-row items-center justify-end gap-1.5">
                        <Button
                          size="xs"
                          variant="ghost"
                          label="Cancel"
                          onPress={review.cancelEditComment}
                          class="h-6 px-2 text-xs"
                        />
                        <Button
                          size="xs"
                          variant="default"
                          label="Save"
                          disabled={review.editingCommentDraft().trim() === ""}
                          onPress={review.saveEditComment}
                          testID={`vcs-local-comment-edit-save-${comment().id}`}
                          class="h-6 px-2 text-xs"
                        />
                      </View>
                    </View>
                  </If>
                  <If when={!isEditing()}>
                    <Text class="text-xs text-foreground select-text">
                      {comment().body}
                    </Text>
                  </If>
                </View>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
