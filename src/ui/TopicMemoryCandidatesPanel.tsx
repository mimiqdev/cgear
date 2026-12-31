import type { Accessor } from "nsh";
import { computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { Field, FieldLabel, Textarea } from "nsh-shadcn";

import type {
  ThreadId,
  TopicMemoryCandidate,
  TopicMemoryCandidateId,
  TopicMemoryKind,
  TurnItemId,
} from "../contracts";
import { HoverView, UiIcon } from "./icons";
import { CompactSelect, UiButton, UiErrorBanner } from "./primitives";
import {
  candidateHasConflict,
  computeLineDiff,
  formatCandidateSourceLabel,
  initialCandidateDraft,
  TOPIC_MEMORY_CANDIDATE_KINDS,
  type TopicMemoryCandidateDraft,
} from "./topicMemoryCandidateLogic";
import { formatMemoryKindLabel } from "./topicUiLogic";

export interface TopicMemoryCandidatesPanelProps {
  candidates: Accessor<readonly TopicMemoryCandidate[]>;
  leadThreadId: Accessor<ThreadId>;
  threadTitleById: Accessor<ReadonlyMap<ThreadId, string>>;
  memoryScopeItems: Accessor<readonly { value: string; title: string }[]>;
  busyCandidateId: Accessor<TopicMemoryCandidateId | null>;
  errorByCandidateId: Accessor<Record<string, string>>;
  onConfirm: (candidate: TopicMemoryCandidate, draft: TopicMemoryCandidateDraft) => void;
  onDiscard: (candidate: TopicMemoryCandidate) => void;
  onDismissError: (candidateId: TopicMemoryCandidateId) => void;
  onOpenWorkerThread?: (threadId: ThreadId) => void;
  onOpenLeadMessage?: (itemId: TurnItemId) => void;
}

function CandidateCard(props: {
  candidate: Accessor<TopicMemoryCandidate>;
  leadThreadId: Accessor<ThreadId>;
  threadTitleById: Accessor<ReadonlyMap<ThreadId, string>>;
  memoryScopeItems: Accessor<readonly { value: string; title: string }[]>;
  busy: Accessor<boolean>;
  error: Accessor<string | null>;
  onConfirm: (candidate: TopicMemoryCandidate, draft: TopicMemoryCandidateDraft) => void;
  onDiscard: (candidate: TopicMemoryCandidate) => void;
  onDismissError: () => void;
  onOpenWorkerThread?: (threadId: ThreadId) => void;
  onOpenLeadMessage?: (itemId: TurnItemId) => void;
}) {
  const initial = initialCandidateDraft(props.candidate());
  const draftSlug = signal(initial.slug);
  const draftKind = signal<TopicMemoryKind>(initial.kind);
  const draftContent = signal(initial.content);
  const draftProjectId = signal(initial.projectId);

  const isUpdate = computed(
    () =>
      candidateHasConflict(props.candidate()) &&
      draftSlug().trim() === props.candidate().slug,
  );
  const diffRows = computed(() => {
    const existingContent = props.candidate().existingContent;
    if (!isUpdate() || existingContent === undefined) return [];
    return computeLineDiff(existingContent, draftContent());
  });
  const sourceLabel = computed(() =>
    formatCandidateSourceLabel(
      props.candidate(),
      props.threadTitleById(),
      props.leadThreadId(),
    ),
  );

  const handleOpenSource = () => {
    const cand = props.candidate();
    if (cand.sourceThreadId === props.leadThreadId() && props.onOpenLeadMessage) {
      props.onOpenLeadMessage(cand.sourceMessageId as TurnItemId);
      return;
    }
    if (props.onOpenWorkerThread) {
      props.onOpenWorkerThread(cand.sourceThreadId);
    }
  };

  return (
    <View
      testID={`topic-memory-candidate-${props.candidate().candidateId}`}
      class="flex flex-col gap-3 rounded-md border border-border/70 bg-muted/15 p-3.5"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap items-center gap-2 min-w-0">
          <View class="rounded bg-primary/12 px-1.5 py-0.5">
            <Text class="text-[10px] font-medium leading-none text-primary">
              Candidate
            </Text>
          </View>
          <If when={isUpdate()}>
            <View
              testID={`topic-memory-candidate-conflict-${props.candidate().candidateId}`}
              class="rounded bg-amber-500/15 px-1.5 py-0.5"
            >
              <Text class="text-[10px] font-medium leading-none text-amber-700 dark:text-amber-400">
                {`Update existing entry (rev ${props.candidate().expectedRevision ?? "?"})`}
              </Text>
            </View>
          </If>
          <HoverView
            role="button"
            focusable
            testID={`topic-memory-candidate-source-${props.candidate().candidateId}`}
            onPress={handleOpenSource}
            class="flex-row items-center gap-1 rounded border border-border/60 bg-background px-1.5 py-0.5 hover:bg-accent/50"
          >
            <UiIcon name="messageSquare" class="size-2.5 shrink-0 tint-muted-foreground" />
            <Text class="truncate text-[10px] text-muted-foreground">
              {`${sourceLabel()} · ${props.candidate().sourceMessageId}`}
            </Text>
          </HoverView>
        </View>
      </View>

      <If when={isUpdate() && props.candidate().existingLocked}>
        <View
          testID={`topic-memory-candidate-locked-${props.candidate().candidateId}`}
          class="flex-row items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5"
        >
          <UiIcon name="lock" class="size-3 shrink-0 tint-amber-600 dark:tint-amber-400" />
          <Text class="flex-1 text-[11px] text-amber-800 dark:text-amber-300">
            This entry is locked. Only your explicit confirmation here can overwrite it.
          </Text>
        </View>
      </If>

      <If when={props.error() !== null}>
        <UiErrorBanner
          message={props.error()}
          onDismiss={props.onDismissError}
        />
      </If>

      <View class="flex-row flex-wrap gap-2.5">
        <Field class="min-w-[180px] flex-1">
          <FieldLabel label="Slug" />
          <Input
            class="h-7 w-full min-w-0 rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40"
            value={draftSlug()}
            disabled={props.busy()}
            onChange={({ value }) => draftSlug.set(value)}
            testID={`topic-memory-candidate-slug-${props.candidate().candidateId}`}
          />
        </Field>
        <Field class="min-w-[140px] w-[160px]">
          <FieldLabel label="Kind" />
          <CompactSelect
            size="sm"
            value={draftKind()}
            onValueChange={({ value }) => {
              if (value) draftKind.set(value as TopicMemoryKind);
            }}
            items={TOPIC_MEMORY_CANDIDATE_KINDS.map((k) => ({
              value: k,
              title: formatMemoryKindLabel(k),
            }))}
          />
        </Field>
        <If when={props.memoryScopeItems().length > 1}>
          <Field class="min-w-[160px] flex-1">
            <FieldLabel label="Applies to" />
            <CompactSelect
              size="sm"
              value={draftProjectId()}
              onValueChange={({ value }) => draftProjectId.set(value ?? "")}
              items={props.memoryScopeItems()}
            />
          </Field>
        </If>
      </View>

      <Field>
        <FieldLabel label="Content" />
        <Textarea
          class="min-h-20 w-full bg-background font-mono text-xs md:text-xs leading-relaxed"
          value={draftContent()}
          disabled={props.busy()}
          onChange={({ value }) => draftContent.set(value)}
          testID={`topic-memory-candidate-content-${props.candidate().candidateId}`}
        />
      </Field>

      <If when={diffRows().length > 0}>
        <View
          testID={`topic-memory-candidate-diff-${props.candidate().candidateId}`}
          class="flex flex-col rounded border border-border/60 bg-background"
        >
          <Text class="shrink-0 border-b border-border/40 px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Changes vs current entry
          </Text>
          <Scroll
            testID={`topic-memory-candidate-diff-scroll-${props.candidate().candidateId}`}
            style={{ maxHeight: 160 }}
            class="max-h-40"
            contentClass="gap-0.5 p-2"
          >
            <Each of={diffRows()} key={(_row, idx) => idx}>
              {(row) => (
                <Text
                  class="font-mono text-[11px] leading-snug select-text"
                  classList={{
                    "bg-destructive/10 text-destructive": row().kind === "remove",
                    "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400": row().kind === "add",
                    "text-muted-foreground": row().kind === "same",
                  }}
                >
                  {`${row().kind === "remove" ? "- " : row().kind === "add" ? "+ " : "  "}${row().text}`}
                </Text>
              )}
            </Each>
          </Scroll>
        </View>
      </If>

      <View class="flex-row items-center justify-end gap-2">
        <UiButton
          variant="ghost"
          size="sm"
          label="Discard"
          disabled={props.busy()}
          testID={`topic-memory-candidate-discard-${props.candidate().candidateId}`}
          onPress={() => props.onDiscard(props.candidate())}
        />
        <UiButton
          variant="primary"
          size="sm"
          label={props.busy() ? "Saving..." : "Save to Memory"}
          disabled={props.busy() || draftSlug().trim() === "" || draftContent().trim() === ""}
          busy={props.busy()}
          testID={`topic-memory-candidate-confirm-${props.candidate().candidateId}`}
          onPress={() =>
            props.onConfirm(props.candidate(), {
              slug: draftSlug(),
              kind: draftKind(),
              content: draftContent(),
              projectId: draftProjectId(),
            })
          }
        />
      </View>
    </View>
  );
}

export function TopicMemoryCandidatesPanel(props: TopicMemoryCandidatesPanelProps) {
  return (
    <If when={props.candidates().length > 0}>
      <View
        testID="topic-memory-candidates-panel"
        class="shrink-0 flex flex-col gap-2.5 border-b border-border/60 bg-background px-4 py-3"
      >
        <View class="flex-row items-center gap-2">
          <UiIcon name="bookmark" class="size-3.5 shrink-0 tint-primary" />
          <Text class="text-xs font-semibold text-foreground">
            {`Pending Memory Candidates (${props.candidates().length})`}
          </Text>
          <Text class="text-[11px] text-muted-foreground">
            Review before adding to authoritative Topic Memory.
          </Text>
        </View>
        <Scroll
          testID="topic-memory-candidates-scroll"
          class="max-h-[320px]"
          style={{ maxHeight: 320 }}
          contentClass="gap-2.5 pr-1"
        >
          <Each of={props.candidates()} key={(c) => c.candidateId}>
            {(cand) => (
              <CandidateCard
                candidate={cand}
                leadThreadId={props.leadThreadId}
                threadTitleById={props.threadTitleById}
                memoryScopeItems={props.memoryScopeItems}
                busy={() => props.busyCandidateId() === cand().candidateId}
                error={() => props.errorByCandidateId()[cand().candidateId] ?? null}
                onConfirm={props.onConfirm}
                onDiscard={props.onDiscard}
                onDismissError={() => props.onDismissError(cand().candidateId)}
                onOpenWorkerThread={props.onOpenWorkerThread}
                onOpenLeadMessage={props.onOpenLeadMessage}
              />
            )}
          </Each>
        </Scroll>
      </View>
    </If>
  );
}
