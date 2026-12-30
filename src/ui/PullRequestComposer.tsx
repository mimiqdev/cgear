// Upstream reference: /tmp/t3code@739704f1
// (apps/web/src/components/pullRequest/PullRequestComposer.tsx)
import { computed, signal, Text, View } from "nsh";
import {
  Button,
  Popover,
  PopoverContent,
  Spinner,
  Textarea,
  toast,
} from "nsh-shadcn";

import type { PullRequestInfo } from "../contracts";
import type { ClientRegistry, PullRequestReviewVerdict } from "../runtime";
import { UiIcon, UiIconButton, HoverView } from "./icons";
import { describeError } from "./logic";
import {
  COMPACT_SEGMENT_ACTIVE_CLASS,
  COMPACT_SEGMENT_TRACK_CLASS,
  GHOST_TOOLBAR_BUTTON_CLASS,
  PRIMARY_ACTION_BUTTON_CLASS,
  UiErrorBanner,
  UiTooltip,
} from "./primitives";

const REVIEW_VERDICT_OPTIONS: { value: PullRequestReviewVerdict; label: string }[] = [
  { value: "comment", label: "Comment" },
  { value: "approve", label: "Approve" },
  { value: "request-changes", label: "Request changes" },
];

export interface PullRequestComposerProps {
  registry: ClientRegistry;
  pr: PullRequestInfo;
  disabled?: boolean;
  onSubmitted: () => void;
}

export function PullRequestComposer(props: PullRequestComposerProps) {
  const open = signal(false);
  const mode = signal<"comment" | "review">("comment");
  const commentBody = signal("");
  const reviewVerdict = signal<PullRequestReviewVerdict>("comment");
  const reviewBody = signal("");
  const submitting = signal(false);
  const error = signal<string | null>(null);

  const canSubmitComment = computed(
    () => !props.disabled && !submitting() && commentBody().trim() !== "",
  );
  const canSubmitReview = computed(() => {
    if (props.disabled || submitting()) return false;
    if (reviewVerdict() === "approve") return Boolean(props.pr.headSha);
    return reviewBody().trim() !== "";
  });

  const submitComment = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    const body = commentBody().trim();
    if (!envId || !threadId || !body || submitting()) return;
    submitting.set(true);
    error.set(null);
    try {
      await props.registry.respondThreadPullRequest(envId, threadId, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        body,
      });
      commentBody.set("");
      open.set(false);
      toast.success("Comment posted.");
      props.onSubmitted();
    } catch (err) {
      const message = describeError(err);
      error.set(message);
      toast.error(message);
    } finally {
      submitting.set(false);
    }
  };

  const submitReview = async () => {
    const envId = props.registry.activeEnvironmentId();
    const threadId = props.registry.activeThreadId();
    if (!envId || !threadId || submitting()) return;
    submitting.set(true);
    error.set(null);
    try {
      await props.registry.reviewThreadPullRequest(envId, threadId, {
        number: props.pr.number,
        repository: props.pr.repo,
        url: props.pr.url,
        verdict: reviewVerdict(),
        ...(reviewBody().trim() !== "" ? { body: reviewBody().trim() } : {}),
        ...(props.pr.headSha ? { expectedHeadSha: props.pr.headSha } : {}),
      });
      reviewBody.set("");
      reviewVerdict.set("comment");
      open.set(false);
      toast.success("Review submitted.");
      props.onSubmitted();
    } catch (err) {
      const message = describeError(err);
      error.set(message);
      toast.error(message);
    } finally {
      submitting.set(false);
    }
  };

  return (
    <View class="absolute right-4 bottom-3 z-20" testID="pr-floating-composer">
      <Popover
        open={open()}
        side="top"
        align="end"
        onOpenChange={({ open: next }) => {
          open.set(next);
          if (!next) error.set(null);
        }}
        trigger={
          <UiTooltip
            text="Comment or review"
            side="left"
            trigger={
              <HoverView
                role="button"
                focusable
                testID="pr-composer-trigger"
                accessibilityLabel="Comment or review pull request"
                onPress={() => {
                  if (!props.disabled) open.update((v) => !v);
                }}
                class="size-9 items-center justify-center rounded-full border border-border/80 bg-background/95 shadow-md transition hover:bg-accent active:opacity-80"
                classList={{ "opacity-40": props.disabled === true }}
              >
                <UiIcon name="messageSquare" class="size-4 tint-foreground" />
              </HoverView>
            }
          />
        }
      >
        <PopoverContent class="w-80 gap-2.5 p-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class={COMPACT_SEGMENT_TRACK_CLASS}>
              <Button
                size="xs"
                variant="ghost"
                label="Comment"
                testID="pr-comment-toggle"
                onPress={() => {
                  mode.set("comment");
                  error.set(null);
                }}
                class={`h-6 rounded-[5px] border-0 px-2.5 text-xs font-medium ${
                  mode() === "comment"
                    ? `${COMPACT_SEGMENT_ACTIVE_CLASS} hover:bg-background dark:hover:bg-accent`
                    : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                }`}
              />
              <Button
                size="xs"
                variant="ghost"
                label="Review"
                testID="pr-review-toggle"
                onPress={() => {
                  mode.set("review");
                  error.set(null);
                }}
                class={`h-6 rounded-[5px] border-0 px-2.5 text-xs font-medium ${
                  mode() === "review"
                    ? `${COMPACT_SEGMENT_ACTIVE_CLASS} hover:bg-background dark:hover:bg-accent`
                    : "text-muted-foreground hover:bg-transparent hover:text-foreground"
                }`}
              />
            </View>
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Close composer"
              onPress={() => open.set(false)}
            />
          </View>

          <If when={error() !== null}>
            <UiErrorBanner message={error()} />
          </If>

          <If when={mode() === "comment"}>
            <View class="gap-2" testID="pr-comment-form">
              <Textarea
                testID="pr-comment-body"
                value={commentBody()}
                onChange={({ value }) => commentBody.set(value)}
                placeholder="Leave a comment…"
                disabled={submitting()}
                class="min-h-20 w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs md:text-xs text-foreground shadow-none placeholder:text-muted-foreground/80 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/35"
              />
              <View class="flex-row items-center justify-end gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  label="Cancel"
                  disabled={submitting()}
                  class={`h-6 px-2 text-xs ${GHOST_TOOLBAR_BUTTON_CLASS}`}
                  onPress={() => open.set(false)}
                />
                <Button
                  size="xs"
                  variant="default"
                  label={submitting() ? "Posting…" : "Post comment"}
                  disabled={!canSubmitComment()}
                  testID="pr-comment-submit"
                  class={`h-6 px-2.5 text-xs font-medium ${PRIMARY_ACTION_BUTTON_CLASS}`}
                  onPress={() => void submitComment()}
                >
                  <If when={submitting()}>
                    <Spinner class="size-3" accessibilityLabel="Posting comment" />
                  </If>
                </Button>
              </View>
            </View>
          </If>

          <If when={mode() === "review"}>
            <View class="gap-2" testID="pr-review-form">
              <View class="flex-row flex-wrap items-center gap-1">
                <Each of={REVIEW_VERDICT_OPTIONS} key={(opt) => opt.value}>
                  {(opt) => (
                    <Button
                      size="xs"
                      variant={reviewVerdict() === opt().value ? "default" : "outline"}
                      label={opt().label}
                      disabled={
                        submitting() ||
                        (opt().value === "approve" && !props.pr.headSha)
                      }
                      testID={`pr-review-verdict-${opt().value}`}
                      class="h-6 px-2 text-xs"
                      onPress={() => reviewVerdict.set(opt().value)}
                    />
                  )}
                </Each>
              </View>
              <Textarea
                testID="pr-review-body"
                value={reviewBody()}
                onChange={({ value }) => reviewBody.set(value)}
                placeholder={
                  reviewVerdict() === "approve"
                    ? "Summarize your review (optional)"
                    : "Summarize your review"
                }
                disabled={submitting()}
                class="min-h-20 w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs md:text-xs text-foreground shadow-none placeholder:text-muted-foreground/80 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/35"
              />
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-[11px] text-muted-foreground">
                  {props.pr.headSha ? `At ${props.pr.headSha.slice(0, 7)}` : ""}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    label="Cancel"
                    disabled={submitting()}
                    class={`h-6 px-2 text-xs ${GHOST_TOOLBAR_BUTTON_CLASS}`}
                    onPress={() => open.set(false)}
                  />
                  <Button
                    size="xs"
                    variant="default"
                    label={submitting() ? "Submitting…" : "Submit review"}
                    disabled={!canSubmitReview()}
                    testID="pr-review-submit"
                    class={`h-6 px-2.5 text-xs font-medium ${PRIMARY_ACTION_BUTTON_CLASS}`}
                    onPress={() => void submitReview()}
                  >
                    <If when={submitting()}>
                      <Spinner class="size-3" accessibilityLabel="Submitting review" />
                    </If>
                  </Button>
                </View>
              </View>
            </View>
          </If>
        </PopoverContent>
      </Popover>
    </View>
  );
}
