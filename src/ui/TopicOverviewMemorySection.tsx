import type { Accessor } from "nsh";
import { cleanup, computed, Scroll, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Spinner,
  Switch,
  Textarea,
} from "nsh-shadcn";

import type {
  ProjectId,
  ThreadId,
  TopicShell,
  TopicMemoryCandidate,
  TopicMemoryCandidateId,
  TopicMemoryEntry,
  TopicMemoryEntryId,
  TopicMemoryHistoryRecord,
  TopicMemoryKind,
  TopicMemoryInjectionScope,
  TopicMemorySourceAnchor,
  TurnItemId,
} from "../contracts";
import { UiIcon, HoverView } from "./icons";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { CompactSelect, UiButton, UiErrorBanner } from "./primitives";
import { formatRelativeTime } from "./sessionsUiLogic";
import { TopicMemoryCandidatesPanel } from "./TopicMemoryCandidatesPanel";
import type { TopicMemoryCandidateDraft } from "./topicMemoryCandidateLogic";
import {
  filterTopicMemories,
  formatShortDate,
  handleTopicMarkdownLink,
  memoryKindSurfaceClass,
  memoryKindTextClass,
} from "./topicOverviewHelpers";
import { formatMemoryKindLabel } from "./topicUiLogic";

const MEMORY_KINDS: readonly TopicMemoryKind[] = [
  "decision",
  "constraint",
  "fact",
  "open_question",
];

const KIND_FILTERS: readonly (TopicMemoryKind | "all")[] = [
  "all",
  "decision",
  "constraint",
  "fact",
  "open_question",
];

function kindFilterLabel(kind: TopicMemoryKind | "all"): string {
  if (kind === "all") return "All";
  return formatMemoryKindLabel(kind);
}

const INJECTION_SCOPES = [
  { value: "on_demand", title: "On demand" },
  { value: "always", title: "Always" },
  { value: "lead_only", title: "Lead only" },
];

function scopeLabel(scope: TopicMemoryInjectionScope, locked: boolean): string {
  switch (scope) {
    case "always":
      return locked ? "Always · Lead + all Workers (incl. blind)" : "Always · Lead + normal Workers";
    case "on_demand":
      return "Index · On demand";
    case "lead_only":
      return "Index · Lead only";
  }
}

function MemoryBadges(props: { entry: Accessor<TopicMemoryEntry>; count: number }) {
  return (
    <View class="flex-row flex-wrap items-center gap-1.5">
      <View class="rounded bg-muted px-1.5 py-0.5">
        <Text class="text-[10px] font-medium text-foreground/85">
          {scopeLabel(props.entry().injectionScope, props.entry().locked)}
        </Text>
      </View>
      <If when={props.entry().status === "active" && Date.parse(props.entry().reviewAfter ?? "") <= Date.now()}>
        <View class="rounded bg-amber-500/12 px-1.5 py-0.5">
          <Text class="text-[10px] font-medium text-amber-600 dark:text-amber-400">Needs review</Text>
        </View>
      </If>
      <Text class="text-[10px] tabular-nums text-muted-foreground">
        {`Injected in ${props.count} ${props.count === 1 ? "task" : "tasks"}`}
      </Text>
    </View>
  );
}

export interface TopicOverviewMemoryTabProps {
  topic: Accessor<TopicShell>;
  onConsolidate: () => void;
  promotionIds: Accessor<readonly TopicMemoryEntryId[]>;
  onReviewPromotion: (entry: TopicMemoryEntry, accept: boolean) => void;
  allMemories: Accessor<readonly TopicMemoryEntry[]>;
  projectTitleById: Accessor<ReadonlyMap<ProjectId, string>>;
  leadThreadId: Accessor<ThreadId>;
  loading: Accessor<boolean>;
  wideLayout: Accessor<boolean>;

  selectedMemoryId: Accessor<TopicMemoryEntryId | null>;
  onSelectMemoryId: (id: TopicMemoryEntryId | null) => void;
  narrowShowDetail: Accessor<boolean>;
  onChangeNarrowShowDetail: (show: boolean) => void;
  searchQuery: Accessor<string>;
  onChangeSearchQuery: (q: string) => void;
  kindFilter: Accessor<TopicMemoryKind | "all">;
  onChangeKindFilter: (kind: TopicMemoryKind | "all") => void;
  showSuperseded: Accessor<boolean>;
  onToggleShowSuperseded: () => void;

  // Inline create/edit form state
  editorMode: Accessor<"none" | "create" | "edit">;
  editorDirty: Accessor<boolean>;
  onEditorDirtyWarning: () => void;
  editingEntry: Accessor<TopicMemoryEntry | null>;
  memSlug: Accessor<string>;
  memKind: Accessor<TopicMemoryKind>;
  memContent: Accessor<string>;
  memSummary: Accessor<string>;
  memInjectionScope: Accessor<TopicMemoryInjectionScope>;
  injectionCount: (id: TopicMemoryEntryId) => number;
  memLocked: Accessor<boolean>;
  memProjectId: Accessor<string>;
  memBusy: Accessor<boolean>;
  memError: Accessor<string | null>;
  memoryScopeItems: Accessor<readonly { value: string; title: string }[]>;
  onOpenCreateMemory: () => void;
  onOpenEditMemory: (entry: TopicMemoryEntry) => void;
  onCancelEditMemory: () => void;
  onChangeSlug: (value: string) => void;
  onChangeKind: (kind: TopicMemoryKind) => void;
  onChangeProjectId: (projectId: string) => void;
  onChangeContent: (value: string) => void;
  onChangeSummary: (value: string) => void;
  onChangeInjectionScope: (scope: TopicMemoryInjectionScope) => void;
  onChangeLocked: (locked: boolean) => void;
  onSaveMemory: () => void;

  // Actions
  onOpenHistory: (entry: TopicMemoryEntry) => void;
  onToggleLock: (entry: TopicMemoryEntry) => void;
  onSupersedeOrRestore: (entry: TopicMemoryEntry) => void;
  onOpenWorkerThread?: (threadId: ThreadId) => void;
  onOpenLeadMessage?: (itemId: TurnItemId) => void;

  // Pending candidates (Issue #181)
  pendingCandidates?: Accessor<readonly TopicMemoryCandidate[]>;
  threadTitleById?: Accessor<ReadonlyMap<ThreadId, string>>;
  candidateBusyId?: Accessor<TopicMemoryCandidateId | null>;
  candidateErrors?: Accessor<Record<string, string>>;
  onConfirmCandidate?: (candidate: TopicMemoryCandidate, draft: TopicMemoryCandidateDraft) => void;
  onDiscardCandidate?: (candidate: TopicMemoryCandidate) => void;
  onDismissCandidateError?: (candidateId: TopicMemoryCandidateId) => void;
}

export function TopicOverviewMemorySection(props: TopicOverviewMemoryTabProps) {
  const now = signal(Date.now());
  const timer = setInterval(() => now.set(Date.now()), 60_000);
  cleanup(() => clearInterval(timer));
  const dreaming = () => props.topic().dreamState === "queued" || props.topic().dreamState === "running";
  const promotions = computed(() => props.allMemories().filter((entry) => props.promotionIds().includes(entry.id)));
  const filteredMemories = computed(() =>
    filterTopicMemories({
      entries: props.allMemories(),
      showSuperseded: props.showSuperseded(),
      kindFilter: props.kindFilter(),
      query: props.searchQuery(),
      projectTitleById: props.projectTitleById(),
    }),
  );

  const hasActiveFilter = computed(
    () => props.searchQuery().trim() !== "" || props.kindFilter() !== "all",
  );

  const selectedEntry = computed<TopicMemoryEntry | null>(() => {
    const id = props.selectedMemoryId();
    const list = filteredMemories();
    if (id !== null) {
      const fromFiltered = list.find((e) => e.id === id);
      if (fromFiltered) return fromFiltered;
    }
    return list[0] ?? null;
  });

  const handleSelectRow = (id: TopicMemoryEntryId) => {
    if (props.editorMode() === "edit" && props.editingEntry()?.id === id) {
      if (!props.wideLayout()) {
        props.onChangeNarrowShowDetail(true);
      }
      return;
    }
    if (props.editorMode() !== "none") {
      if (props.editorDirty()) {
        props.onEditorDirtyWarning();
        if (!props.wideLayout()) {
          props.onChangeNarrowShowDetail(true);
        }
        return;
      }
      props.onCancelEditMemory();
    }
    props.onSelectMemoryId(id);
    if (!props.wideLayout()) {
      props.onChangeNarrowShowDetail(true);
    }
  };

  const handleOpenCreate = () => {
    props.onOpenCreateMemory();
    if (!props.wideLayout()) {
      props.onChangeNarrowShowDetail(true);
    }
  };

  const handleAnchorPress = (anchor: TopicMemorySourceAnchor) => {
    if (anchor.threadId === props.leadThreadId() && anchor.messageId && props.onOpenLeadMessage) {
      props.onOpenLeadMessage(anchor.messageId as TurnItemId);
      return;
    }
    if (props.onOpenWorkerThread) {
      props.onOpenWorkerThread(anchor.threadId);
    }
  };

  const listPane = (
    <View
      testID="topic-memory-master-pane"
      class={
        props.wideLayout()
          ? "w-[310px] shrink-0 min-h-0 flex flex-col border-r border-border/60 bg-background"
          : "flex-1 min-h-0 flex flex-col bg-background"
      }
    >
      {/* Search + + New + filters */}
      <View class="shrink-0 flex flex-col gap-2.5 border-b border-border/50 px-3.5 py-3">
        <View class="flex-row items-center gap-2">
          <View class="relative min-w-0 flex-1 flex-row items-center">
            <Input
              class="h-7 w-full rounded-md border border-border/60 bg-muted/25 px-2.5 text-xs text-foreground placeholder:text-muted-foreground/75 focus-visible:border-ring/70 focus-visible:bg-background"
              placeholder="Search memory..."
              value={props.searchQuery()}
              onChange={({ value }) => props.onChangeSearchQuery(value)}
              testID="topic-memory-search"
            />
          </View>
          <UiButton
            variant="primary"
            size="sm"
            leading={<UiIcon name="plus" class="size-3 shrink-0 text-current" />}
            label="New"
            class="shrink-0"
            onPress={handleOpenCreate}
            testID="topic-memory-add"
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-1">
          <Each of={KIND_FILTERS} key={(k) => k}>
            {(k) => {
              const active = () => props.kindFilter() === k();
              return (
                <View
                  role="button"
                  focusable
                  testID={`topic-memory-filter-${k()}`}
                  onPress={() => props.onChangeKindFilter(k())}
                  class="rounded px-2 py-0.5 transition-colors"
                  classList={{
                    "bg-primary/12": active(),
                    "bg-muted/40 hover:bg-muted/70": !active(),
                  }}
                >
                  <Text
                    class="text-[11px] font-medium"
                    classList={{
                      "text-primary": active(),
                      "text-muted-foreground": !active(),
                    }}
                  >
                    {kindFilterLabel(k())}
                  </Text>
                </View>
              );
            }}
          </Each>
        </View>

        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/80">
              {`${filteredMemories().length} shown`}
            </Text>
            <If when={props.loading()}>
              <Spinner class="size-3 text-muted-foreground" />
            </If>
          </View>
          <UiButton
            variant="ghost"
            size="xs"
            label={props.showSuperseded() ? "Active / Superseded" : "Active only"}
            testID="topic-memory-toggle-superseded"
            class="px-1.5 text-[11px]"
            onPress={props.onToggleShowSuperseded}
          />
        </View>
      </View>

      <Scroll class="flex-1 min-h-0">
        <If when={filteredMemories().length === 0}>
          <View class="px-4 py-6">
            <Text class="text-xs text-muted-foreground" testID="topic-memory-empty">
              {hasActiveFilter()
                ? "No memory entries match the current filter."
                : "No memory entries yet. Click + New to add durable decisions, constraints, or facts."}
            </Text>
          </View>
        </If>

        <If when={filteredMemories().length > 0}>
          <View class="flex flex-col" testID="topic-memory-list">
            <Each of={filteredMemories()} key={(entry) => entry.id}>
              {(entry, idx) => {
                const isSelected = () =>
                  props.editorMode() !== "create" && selectedEntry()?.id === entry().id;
                return (
                  <View class="flex flex-col">
                    <If when={idx() > 0}>
                      <View class="h-px bg-border/40" />
                    </If>
                    <View
                      role="button"
                      focusable
                      testID={`topic-memory-row-${entry().slug}`}
                      onPress={() => handleSelectRow(entry().id)}
                      class="flex flex-col gap-1 border-l-2 px-3.5 py-2.5 transition-colors"
                      classList={{
                        "border-l-primary bg-accent/45": isSelected(),
                        "border-l-transparent hover:bg-accent/25": !isSelected(),
                        "opacity-60": entry().status === "superseded",
                      }}
                    >
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <View class={`shrink-0 rounded px-1.5 py-0.5 ${memoryKindSurfaceClass(entry().kind)}`}>
                          <Text
                            class={`text-[10px] font-medium leading-none ${memoryKindTextClass(entry().kind)}`}
                          >
                            {formatMemoryKindLabel(entry().kind)}
                          </Text>
                        </View>
                        <If when={entry().locked}>
                          <View
                            accessible
                            role="text"
                            accessibilityLabel="Locked"
                            testID={`topic-memory-locked-${entry().slug}`}
                            class="shrink-0"
                          >
                            <UiIcon name="lock" class="size-3 shrink-0 tint-muted-foreground" />
                          </View>
                        </If>
                        <Text class="min-w-0 flex-1 truncate font-mono text-xs font-medium text-foreground">
                          {entry().slug}
                        </Text>
                        <If when={entry().status === "superseded"}>
                          <Text class="shrink-0 text-[10px] font-medium uppercase text-destructive/80">
                            Old
                          </Text>
                        </If>
                      </View>
                      <Text class="truncate text-[11px] text-muted-foreground">
                        {entry().summary}
                      </Text>
                      <MemoryBadges entry={entry} count={props.injectionCount(entry().id)} />
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </Scroll>
    </View>
  );

  const detailPane = (
    <View testID="topic-memory-detail-pane" class="flex-1 min-w-0 min-h-0 flex flex-col bg-background">
      <If when={!props.wideLayout()}>
        <View class="shrink-0 border-b border-border/50 px-4 py-2">
          <UiButton
            variant="ghost"
            size="xs"
            leading={<UiIcon name="arrowLeft" class="size-3.5 shrink-0 tint-muted-foreground" />}
            label="Back to Memory list"
            testID="topic-memory-back-to-list"
            class="-ml-2"
            onPress={() => {
              if (props.editorMode() !== "none") props.onCancelEditMemory();
              props.onChangeNarrowShowDetail(false);
            }}
          />
        </View>
      </If>

      <Scroll class="flex-1 min-h-0">
        <View class="mx-auto w-full max-w-3xl flex flex-col gap-5 px-6 py-5">
          {/* Create / Edit inline form */}
          <If when={props.editorMode() !== "none"}>
            <View class="flex flex-col gap-4" testID="topic-memory-editor">
              <View class="flex-row items-center justify-between gap-2 border-b border-border/50 pb-3">
                <View class="flex-col gap-0.5">
                  <Text class="text-sm font-semibold text-foreground">
                    {props.editorMode() === "edit" ? "Edit Memory Entry" : "New Memory Entry"}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {props.editorMode() === "edit" && props.editingEntry()
                      ? `Updating rev ${props.editingEntry()!.revision} with optimistic lock.`
                      : "Create a durable Topic decision, constraint, fact, or open question."}
                  </Text>
                </View>
              </View>

              <If when={props.memError() !== null}>
                <UiErrorBanner message={props.memError()} />
              </If>

              <Field>
                <FieldLabel label="Slug" />
                <Input
                  class="h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-3 font-mono text-xs text-foreground shadow-none outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40 disabled:opacity-50"
                  disabled={props.editorMode() === "edit"}
                  placeholder="e.g. sqlite-only-storage"
                  value={props.memSlug()}
                  onChange={({ value }) => props.onChangeSlug(value)}
                  testID="topic-memory-slug-input"
                />
              </Field>

              <View class="flex-row flex-wrap gap-3">
                <Field class="min-w-[160px] flex-1">
                  <FieldLabel label="Kind" />
                  <CompactSelect
                    size="sm"
                    value={props.memKind()}
                    onValueChange={({ value }) => {
                      if (value) props.onChangeKind(value as TopicMemoryKind);
                    }}
                    items={MEMORY_KINDS.map((k) => ({
                      value: k,
                      title: formatMemoryKindLabel(k),
                    }))}
                  />
                </Field>
                <Field class="min-w-[140px] flex-1">
                  <FieldLabel label="Injection scope" />
                  <CompactSelect
                    size="sm"
                    testID="topic-memory-injection-scope"
                    accessibilityLabel="Injection scope"
                    value={props.memInjectionScope()}
                    items={INJECTION_SCOPES}
                    onValueChange={({ value }) => {
                      if (value) props.onChangeInjectionScope(value as TopicMemoryInjectionScope);
                    }}
                  />
                </Field>
                <If when={props.memoryScopeItems().length > 1}>
                  <Field class="min-w-[180px] flex-1">
                    <FieldLabel label="Applies to" />
                    <CompactSelect
                      size="sm"
                      value={props.memProjectId()}
                      onValueChange={({ value }) => props.onChangeProjectId(value ?? "")}
                      items={props.memoryScopeItems()}
                    />
                  </Field>
                </If>
              </View>

              <Field>
                <FieldLabel label="Summary" />
                <Input
                  class="h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-3 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-ring"
                  placeholder="Optional · Defaults to the first line of content"
                  maxLength={120}
                  value={props.memSummary()}
                  onChange={({ value }) => props.onChangeSummary(value)}
                  testID="topic-memory-summary-input"
                />
                <Text class="text-[11px] text-muted-foreground">
                  {props.memInjectionScope() === "always"
                    ? "The Lead and normal Workers receive the body. Lock to include blind Workers."
                    : props.memInjectionScope() === "lead_only"
                      ? "Only the Lead sees the summary and can fetch the body."
                      : "The Lead and normal Workers see the summary and can fetch the body."}
                </Text>
              </Field>

              <Field>
                <FieldLabel label="Content (Markdown)" />
                <Textarea
                  class="min-h-44 w-full font-mono text-xs md:text-xs leading-relaxed"
                  placeholder="Write Markdown content..."
                  value={props.memContent()}
                  onChange={({ value }) => props.onChangeContent(value)}
                  testID="topic-memory-content-input"
                />
              </Field>

              <View class="flex-row items-center justify-between gap-3 border-y border-border/50 py-3">
                <View class="flex-1 flex-col gap-0.5">
                  <Text class="text-xs font-medium text-foreground">Lock entry</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    Prevent the Lead Coordinator from modifying this entry.
                  </Text>
                </View>
                <Switch
                  checked={props.memLocked()}
                  onCheckedChange={({ checked }) => props.onChangeLocked(checked)}
                />
              </View>

              <View class="flex-row items-center justify-end gap-2">
                <UiButton
                  variant="secondary"
                  size="sm"
                  label="Cancel"
                  disabled={props.memBusy()}
                  onPress={props.onCancelEditMemory}
                  testID="topic-memory-cancel-edit"
                />
                <UiButton
                  variant="primary"
                  size="sm"
                  label={props.memBusy() ? "Saving..." : "Save Memory"}
                  disabled={props.memBusy()}
                  busy={props.memBusy()}
                  onPress={props.onSaveMemory}
                  testID="topic-memory-save"
                />
              </View>
            </View>
          </If>

          {/* Read-only Markdown Detail */}
          <If when={props.editorMode() === "none" && selectedEntry() !== null}>
            {() => {
              const entry = () => selectedEntry()!;
              const scopeLabel = () => {
                const pid = entry().projectId;
                if (!pid) return "Topic-wide";
                return props.projectTitleById().get(pid) ?? pid;
              };
              const anchors = () => entry().sourceAnchors ?? [];
              return (
                <View class="flex flex-col gap-5" testID="topic-memory-detail">
                  <View class="flex flex-col gap-3 border-b border-border/60 pb-4">
                    <View
                      class={
                        props.wideLayout()
                          ? "flex-row flex-wrap items-start justify-between gap-3"
                          : "flex-col gap-3"
                      }
                    >
                      <View
                        class={
                          props.wideLayout()
                            ? "min-w-[200px] flex-1 flex-col gap-1.5"
                            : "min-w-0 w-full flex-col gap-1.5"
                        }
                      >
                        <View class="flex-row flex-wrap items-center gap-2">
                          <View class={`rounded px-1.5 py-0.5 ${memoryKindSurfaceClass(entry().kind)}`}>
                            <Text
                              class={`text-[10px] font-medium leading-none ${memoryKindTextClass(entry().kind)}`}
                            >
                              {formatMemoryKindLabel(entry().kind)}
                            </Text>
                          </View>
                          <If when={entry().locked}>
                            <View class="flex-row items-center gap-1 rounded bg-muted px-1.5 py-0.5">
                              <UiIcon name="lock" class="size-2.5 shrink-0 tint-muted-foreground" />
                              <Text class="text-[10px] font-medium leading-none text-muted-foreground">
                                Locked
                              </Text>
                            </View>
                          </If>
                          <If when={entry().status === "superseded"}>
                            <Text class="text-[10px] font-semibold uppercase tracking-wide text-destructive/80">
                              Superseded
                            </Text>
                          </If>
                        </View>
                        <Text
                          testID="topic-memory-detail-slug"
                          class="font-mono text-base font-semibold tracking-tight text-foreground select-text"
                        >
                          {entry().slug}
                        </Text>
                        <Text class="text-[11px] text-muted-foreground tabular-nums">
                          {`rev ${entry().revision} · by ${entry().author} · ${scopeLabel()} · updated ${formatShortDate(entry().updatedAt)}`}
                        </Text>
                      </View>

                      <View class="shrink-0 flex-row flex-wrap items-center gap-1">
                        <UiButton
                          variant="ghost"
                          size="sm"
                          label="History"
                          testID="topic-memory-detail-history"
                          onPress={() => props.onOpenHistory(entry())}
                        />
                        <UiButton
                          variant="ghost"
                          size="sm"
                          label={entry().locked ? "Unlock" : "Lock"}
                          testID="topic-memory-detail-lock"
                          onPress={() => props.onToggleLock(entry())}
                        />
                        <UiButton
                          variant="ghost"
                          size="sm"
                          label={entry().status === "active" ? "Supersede" : "Restore"}
                          testID="topic-memory-detail-supersede"
                          onPress={() => props.onSupersedeOrRestore(entry())}
                        />
                        <UiButton
                          variant="secondary"
                          size="sm"
                          leading={<UiIcon name="pencil" class="size-3 shrink-0 tint-foreground" />}
                          label="Edit"
                          testID="topic-memory-detail-edit"
                          onPress={() => props.onOpenEditMemory(entry())}
                        />
                      </View>
                    </View>
                    <MemoryBadges entry={entry} count={props.injectionCount(entry().id)} />
                    <Text testID="topic-memory-detail-summary" class="text-xs leading-relaxed text-muted-foreground select-text">
                      {entry().summary}
                    </Text>
                  </View>

                  <View class="min-w-0" testID="topic-memory-detail-markdown">
                    <TimelineMarkdown
                      markdown={entry().content}
                      streaming={false}
                      compact
                      onLinkPress={handleTopicMarkdownLink}
                    />
                  </View>

                  {/* Metadata footer + clickable source anchors */}
                  <View
                    class="flex flex-col gap-2 border-t border-border/50 pt-4"
                    testID="topic-memory-detail-footer"
                  >
                    <View class="flex-row flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
                      <Text class="text-[11px] text-muted-foreground">
                        {`Scope: ${scopeLabel()}`}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground tabular-nums">
                        {`Created: ${formatShortDate(entry().createdAt)}`}
                      </Text>
                      <If when={entry().eventDate}>
                        {(date) => (
                          <Text class="text-[11px] text-muted-foreground tabular-nums">
                            {`Event date: ${date()}`}
                          </Text>
                        )}
                      </If>
                      <If when={entry().reviewAfter}>
                        {(date) => (
                          <Text class="text-[11px] text-muted-foreground tabular-nums">
                            {`Review after: ${date()}`}
                          </Text>
                        )}
                      </If>
                    </View>

                    <If when={anchors().length > 0}>
                      <View class="flex flex-col gap-1 pt-1" testID="topic-memory-source-anchors">
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          Source anchors
                        </Text>
                        <View class="flex-row flex-wrap gap-1.5">
                          <Each of={anchors()} key={(a) => `${a.threadId}:${a.messageId ?? ""}:${a.sentAt}`}>
                            {(anchor) => {
                              const label = () => {
                                const who =
                                  anchor().threadId === props.leadThreadId()
                                    ? "Lead thread"
                                    : anchor().threadId;
                                const msg = anchor().messageId ? ` · ${anchor().messageId}` : "";
                                return `${who}${msg} (${formatShortDate(anchor().sentAt)})`;
                              };
                              return (
                                <HoverView
                                  role="button"
                                  focusable
                                  testID={`topic-memory-anchor-${anchor().messageId ?? anchor().threadId}`}
                                  onPress={() => handleAnchorPress(anchor())}
                                  class="flex-row items-center gap-1 rounded border border-border/60 bg-muted/25 px-2 py-1 hover:bg-accent/50"
                                >
                                  <UiIcon name="messageSquare" class="size-3 shrink-0 tint-muted-foreground" />
                                  <Text class="text-[11px] text-foreground">{label()}</Text>
                                </HoverView>
                              );
                            }}
                          </Each>
                        </View>
                      </View>
                    </If>
                  </View>
                </View>
              );
            }}
          </If>

          <If when={props.editorMode() === "none" && selectedEntry() === null}>
            <View class="py-10">
              <Text class="text-xs text-muted-foreground" testID="topic-memory-detail-empty">
                {hasActiveFilter()
                  ? "No memory entries match the current filter."
                  : "Select a memory entry on the left, or click + New to create one."}
              </Text>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );

  return (
    <View
      testID="topic-memory-section"
      class="flex-1 min-h-0 flex flex-col bg-background"
    >
      <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
        <Text class="text-xs text-muted-foreground" testID="topic-memory-last-dream">
          {props.topic().lastDreamAt
            ? `Last consolidated: ${formatRelativeTime(props.topic().lastDreamAt, now())}`
            : "Never consolidated"}
        </Text>
        <If when={props.topic().dreamState === "failed"}>
          <Text class="text-xs text-destructive">Consolidation failed. Check Pi and retry.</Text>
        </If>
        <UiButton
          size="sm"
          variant="secondary"
          testID="topic-memory-dream"
          label={dreaming() ? "Consolidating…" : "Consolidate Now"}
          disabled={dreaming() || props.memBusy() || props.topic().status === "archived"}
          onPress={props.onConsolidate}
        />
      </View>
      <If when={promotions().length > 0}>
        <Scroll style={{ maxHeight: 152 }} class="max-h-[152px]">
          <Each of={promotions()} key={(entry) => entry.id}>
            {(entry) => (
              <View class="flex-row flex-wrap items-center gap-2 border-b border-border/50 bg-muted/25 px-3.5 py-2">
                <View class="min-w-[160px] flex-1 gap-1">
                  <Text class="text-xs font-medium text-foreground">Promote to Always + Locked</Text>
                  <Text class="text-xs text-muted-foreground">{entry().summary || entry().slug}</Text>
                  <Text class="text-[11px] text-muted-foreground">
                    {`Used in ${props.injectionCount(entry().id)} tasks · Share with all Workers, including blind reviewers`}
                  </Text>
                </View>
                <View class="flex-row gap-1">
                  <UiButton size="sm" variant="primary" label="Accept" disabled={props.memBusy()}
                    testID={`topic-promotion-accept-${entry().id}`}
                    onPress={() => props.onReviewPromotion(entry(), true)} />
                  <UiButton size="sm" variant="ghost" label="Dismiss" disabled={props.memBusy()}
                    testID={`topic-promotion-dismiss-${entry().id}`}
                    onPress={() => props.onReviewPromotion(entry(), false)} />
                </View>
              </View>
            )}
          </Each>
        </Scroll>
      </If>
      <If when={props.pendingCandidates !== undefined && props.onConfirmCandidate !== undefined && props.onDiscardCandidate !== undefined}>
        <TopicMemoryCandidatesPanel
          candidates={props.pendingCandidates!}
          leadThreadId={props.leadThreadId}
          threadTitleById={props.threadTitleById ?? (() => new Map())}
          memoryScopeItems={props.memoryScopeItems}
          busyCandidateId={props.candidateBusyId ?? (() => null)}
          errorByCandidateId={props.candidateErrors ?? (() => ({}))}
          onConfirm={props.onConfirmCandidate!}
          onDiscard={props.onDiscardCandidate!}
          onDismissError={props.onDismissCandidateError ?? (() => {})}
          onOpenWorkerThread={props.onOpenWorkerThread}
          onOpenLeadMessage={props.onOpenLeadMessage}
        />
      </If>
      <If
        when={props.wideLayout()}
        else={
          <If when={props.narrowShowDetail() || props.editorMode() !== "none"} else={listPane}>
            {detailPane}
          </If>
        }
      >
        <View class="flex-1 min-h-0 flex-row">
          {listPane}
          {detailPane}
        </View>
      </If>
    </View>
  );
}

export interface TopicMemoryHistoryDialogProps {
  historyEntry: Accessor<TopicMemoryEntry | null>;
  historyRecords: Accessor<readonly TopicMemoryHistoryRecord[]>;
  historyLoading: Accessor<boolean>;
  historyError: Accessor<string | null>;
  onCloseHistory: () => void;
}

export function TopicMemoryHistoryDialog(props: TopicMemoryHistoryDialogProps) {
  return (
    <Dialog
      open={props.historyEntry() !== null}
      onOpenChange={({ open }) => {
        if (!open) props.onCloseHistory();
      }}
    >
      <DialogContent class="max-w-xl p-6 gap-4">
        <DialogHeader>
          <DialogTitle text={`Revision History · ${props.historyEntry()?.slug ?? ""}`} />
          <DialogDescription text="Full revision audit trail for this memory entry." />
        </DialogHeader>
        <If when={props.historyError() !== null}>
          <UiErrorBanner message={props.historyError()} />
        </If>
        <Scroll class="flex-1" style={{ height: 340 }}>
          <View class="flex flex-col pr-2">
            <If when={props.historyLoading()}>
              <View class="flex-row items-center gap-2 py-4">
                <Spinner class="size-4 text-muted-foreground" />
                <Text class="text-xs text-muted-foreground">Loading history…</Text>
              </View>
            </If>
            <If when={!props.historyLoading() && props.historyRecords().length === 0}>
              <Text class="py-4 text-xs text-muted-foreground">No history records found.</Text>
            </If>
            <Each of={props.historyRecords()} key={(rec) => rec.id}>
              {(rec, idx) => (
                <View class="flex flex-col">
                  <If when={idx() > 0}>
                    <View class="h-px bg-border/50" />
                  </If>
                  <View class="flex flex-col gap-1.5 py-3">
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-2">
                        <Text class="font-mono text-xs font-medium text-foreground">
                          {`rev ${rec().revision}`}
                        </Text>
                        <View class="rounded bg-muted/80 px-1.5 py-0.5">
                          <Text class="text-[10px] font-medium leading-none text-muted-foreground">
                            {rec().action}
                          </Text>
                        </View>
                        <Text class="text-[11px] text-muted-foreground">
                          {`by ${rec().author}`}
                        </Text>
                      </View>
                      <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
                        {`topic rev ${rec().topicRevision}`}
                      </Text>
                    </View>
                    <Text class="text-xs leading-relaxed text-foreground/90 select-text">
                      {rec().snapshot.content}
                    </Text>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
        <DialogFooter>
          <UiButton variant="secondary" label="Close" onPress={props.onCloseHistory} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
