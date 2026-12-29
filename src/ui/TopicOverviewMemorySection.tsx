import type { Accessor } from "nsh";
import { Scroll, Text, View } from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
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
  TopicMemoryEntry,
  TopicMemoryHistoryRecord,
  TopicMemoryKind,
} from "../contracts";
import { UiIcon } from "./icons";
import { CompactSelect, UiErrorBanner, UiTooltip } from "./primitives";
import { formatMemoryKindLabel, isOptimisticLockConflict } from "./topicUiLogic";

const MEMORY_KINDS: readonly TopicMemoryKind[] = [
  "decision",
  "constraint",
  "fact",
  "open_question",
];

function memoryKindSurfaceClass(kind: TopicMemoryKind): string {
  switch (kind) {
    case "decision":
      return "bg-primary/10";
    case "constraint":
      return "bg-amber-500/12";
    case "open_question":
      return "bg-sky-500/12";
    case "fact":
      return "bg-muted/80";
  }
}

function memoryKindTextClass(kind: TopicMemoryKind): string {
  switch (kind) {
    case "decision":
      return "text-primary";
    case "constraint":
      return "text-amber-700 dark:text-amber-400";
    case "open_question":
      return "text-sky-700 dark:text-sky-400";
    case "fact":
      return "text-muted-foreground";
  }
}

export interface TopicOverviewBriefSectionProps {
  briefRevision: Accessor<number>;
  briefBaseRevision: Accessor<number>;
  briefDraft: Accessor<string>;
  briefDirty: Accessor<boolean>;
  briefSaving: Accessor<boolean>;
  briefReloading: Accessor<boolean>;
  briefError: Accessor<string | null>;
  briefRemoteConflict: Accessor<boolean>;
  onChangeBriefDraft: (value: string) => void;
  onDiscardBrief: () => void;
  onSaveBrief: () => void;
  onReloadBrief: (mode: "replace" | "rebase") => void;
}

export function TopicOverviewBriefSection(props: TopicOverviewBriefSectionProps) {
  return (
    <View
      class="min-w-0 flex flex-col gap-3 border-b border-border/60 pb-6"
      testID="topic-brief-section"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Topic Brief
          </Text>
          <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
            {`rev ${props.briefRevision()}`}
          </Text>
          <If when={props.briefDirty()}>
            <View class="flex-row items-center gap-1" testID="topic-brief-unsaved">
              <View class="size-1.5 rounded-full bg-amber-500" />
              <Text class="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                Unsaved
              </Text>
            </View>
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={props.briefDirty()}>
            <Button
              variant="ghost"
              size="xs"
              label="Discard"
              disabled={props.briefSaving() || props.briefReloading()}
              class="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
              onPress={props.onDiscardBrief}
            />
          </If>
          <Button
            variant={props.briefDirty() ? "default" : "ghost"}
            size="xs"
            label={props.briefSaving() ? "Saving..." : "Save Brief"}
            disabled={props.briefSaving() || props.briefReloading() || !props.briefDirty()}
            class="h-6 px-2.5 text-xs"
            classList={{
              "text-muted-foreground/70": !props.briefDirty(),
            }}
            onPress={props.onSaveBrief}
            testID="topic-brief-save"
          />
        </View>
      </View>

      <If when={props.briefRemoteConflict() || props.briefError() !== null}>
        <Alert variant="destructive">
          <View class="flex-col gap-2">
            <AlertDescription
              description={
                props.briefError() !== null
                  ? isOptimisticLockConflict(props.briefError())
                    ? `Brief revision conflict (${props.briefError()}). Reload latest or rebase your draft onto the latest revision.`
                    : props.briefError() ?? ""
                  : `Brief was updated remotely (rev ${props.briefRevision()} vs draft rev ${props.briefBaseRevision()}). Saving will fail until reloaded or rebased.`
              }
            />
            <If when={props.briefRemoteConflict() || isOptimisticLockConflict(props.briefError())}>
              <View class="flex-row flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="xs"
                  label={props.briefReloading() ? "Reloading..." : "Reload latest"}
                  disabled={props.briefReloading() || props.briefSaving()}
                  onPress={() => props.onReloadBrief("replace")}
                  testID="topic-brief-reload"
                />
                <Button
                  variant="ghost"
                  size="xs"
                  label="Keep draft on latest rev"
                  disabled={props.briefReloading() || props.briefSaving()}
                  onPress={() => props.onReloadBrief("rebase")}
                  testID="topic-brief-rebase"
                />
              </View>
            </If>
          </View>
        </Alert>
      </If>

      <Textarea
        class="min-h-32 w-full rounded-lg border border-border/50 bg-muted/25 px-3.5 py-2.5 text-xs md:text-xs font-mono leading-relaxed text-foreground shadow-none transition-colors placeholder:text-muted-foreground/70 focus-visible:border-ring/70 focus-visible:bg-background focus-visible:ring-1 focus-visible:ring-ring/30 dark:bg-muted/25 dark:focus-visible:bg-background"
        placeholder="Write the authoritative Topic Brief..."
        value={props.briefDraft()}
        onChange={({ value }) => props.onChangeBriefDraft(value)}
        testID="topic-brief-textarea"
      />
    </View>
  );
}

export interface TopicOverviewMemorySectionProps {
  visibleMemories: Accessor<readonly TopicMemoryEntry[]>;
  projectTitleById: Accessor<ReadonlyMap<ProjectId, string>>;
  loading: Accessor<boolean>;
  showSuperseded: Accessor<boolean>;
  onToggleShowSuperseded: () => void;
  onOpenCreateMemory: () => void;
  onOpenEditMemory: (entry: TopicMemoryEntry) => void;
  onOpenHistory: (entry: TopicMemoryEntry) => void;
  onToggleLock: (entry: TopicMemoryEntry) => void;
  onSupersedeOrRestore: (entry: TopicMemoryEntry) => void;
}

export function TopicOverviewMemorySection(props: TopicOverviewMemorySectionProps) {
  return (
    <View
      class="min-w-0 flex flex-col gap-3 border-b border-border/60 pb-6"
      testID="topic-memory-section"
    >
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Topic Memory
          </Text>
          <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/75">
            {`${props.visibleMemories().length}`}
          </Text>
          <If when={props.loading()}>
            <Spinner class="size-3 text-muted-foreground" />
          </If>
        </View>
        <View class="flex-row items-center gap-1.5 shrink-0">
          <Button
            variant="ghost"
            size="xs"
            label={props.showSuperseded() ? "Hide Superseded" : "Show Superseded"}
            class="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onPress={props.onToggleShowSuperseded}
          />
          <Button
            variant="outline"
            size="xs"
            leading={<UiIcon name="plus" class="size-3 shrink-0 tint-foreground" />}
            label="Add Memory"
            class="h-6 px-2 text-xs"
            onPress={props.onOpenCreateMemory}
            testID="topic-memory-add"
          />
        </View>
      </View>

      <If when={props.visibleMemories().length === 0}>
        <Text class="py-1.5 text-xs text-muted-foreground">
          No memory entries yet. Add durable decisions, constraints, or facts here.
        </Text>
      </If>

      <If when={props.visibleMemories().length > 0}>
        <View class="min-w-0 flex flex-col" testID="topic-memory-list">
          <Each of={props.visibleMemories()} key={(entry) => entry.id}>
            {(entry, idx) => (
              <View class="min-w-0 flex-col">
                <If when={idx() > 0}>
                  <View class="h-px bg-border/50" />
                </If>
                <View
                  testID={`topic-memory-row-${entry().slug}`}
                  class="group -mx-2 flex flex-col gap-1.5 rounded-md px-2 py-3 transition-colors hover:bg-accent/30"
                  classList={{
                    "opacity-60": entry().status === "superseded",
                  }}
                >
                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                    <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
                      <Text class="font-mono text-xs font-medium text-foreground">
                        {entry().slug}
                      </Text>
                      <View class={`rounded px-1.5 py-0.5 ${memoryKindSurfaceClass(entry().kind)}`}>
                        <Text
                          class={`text-[10px] font-medium leading-none ${memoryKindTextClass(entry().kind)}`}
                        >
                          {formatMemoryKindLabel(entry().kind)}
                        </Text>
                      </View>
                      <If when={entry().projectId}>
                        {(projectId) => (
                          <Text class="text-[11px] text-muted-foreground">
                            {props.projectTitleById().get(projectId()) ?? projectId()}
                          </Text>
                        )}
                      </If>
                      <If when={entry().locked}>
                        <UiTooltip
                          text="Locked — Lead cannot modify this entry"
                          side="top"
                          trigger={
                            <View
                              accessible
                              role="text"
                              accessibilityLabel="Locked"
                              testID={`topic-memory-locked-${entry().slug}`}
                              class="flex-row items-center"
                            >
                              <UiIcon name="lock" class="size-3 shrink-0 tint-muted-foreground" />
                            </View>
                          }
                        />
                      </If>
                      <If when={entry().status === "superseded"}>
                        <Text class="text-[10px] font-medium uppercase tracking-wide text-destructive/80">
                          Superseded
                        </Text>
                      </If>
                      <Text class="font-mono text-[11px] tabular-nums text-muted-foreground/70">
                        {`rev ${entry().revision}`}
                      </Text>
                    </View>

                    <View class="shrink-0 flex-row items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <Button
                        variant="ghost"
                        size="xs"
                        label="Edit"
                        class="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        onPress={() => props.onOpenEditMemory(entry())}
                      />
                      <Button
                        variant="ghost"
                        size="xs"
                        label="History"
                        class="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        onPress={() => props.onOpenHistory(entry())}
                      />
                      <Button
                        variant="ghost"
                        size="xs"
                        label={entry().locked ? "Unlock" : "Lock"}
                        class="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        onPress={() => props.onToggleLock(entry())}
                      />
                      <Button
                        variant="ghost"
                        size="xs"
                        label={entry().status === "active" ? "Supersede" : "Restore"}
                        class="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                        onPress={() => props.onSupersedeOrRestore(entry())}
                      />
                    </View>
                  </View>

                  <Text class="text-xs leading-relaxed text-foreground/90 select-text">
                    {entry().content}
                  </Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export interface TopicMemoryDialogsProps {
  memoryDialogOpen: Accessor<boolean>;
  editingEntry: Accessor<TopicMemoryEntry | null>;
  memSlug: Accessor<string>;
  memKind: Accessor<TopicMemoryKind>;
  memContent: Accessor<string>;
  memLocked: Accessor<boolean>;
  memProjectId: Accessor<string>;
  memBusy: Accessor<boolean>;
  memError: Accessor<string | null>;
  memoryScopeItems: Accessor<readonly { value: string; title: string }[]>;
  onCloseMemoryDialog: () => void;
  onChangeSlug: (value: string) => void;
  onChangeKind: (kind: TopicMemoryKind) => void;
  onChangeProjectId: (projectId: string) => void;
  onChangeContent: (value: string) => void;
  onChangeLocked: (locked: boolean) => void;
  onSaveMemory: () => void;

  historyEntry: Accessor<TopicMemoryEntry | null>;
  historyRecords: Accessor<readonly TopicMemoryHistoryRecord[]>;
  historyLoading: Accessor<boolean>;
  historyError: Accessor<string | null>;
  onCloseHistory: () => void;
}

export function TopicMemoryDialogs(props: TopicMemoryDialogsProps) {
  return (
    <View>
      {/* Memory Create / Edit Dialog */}
      <Dialog
        open={props.memoryDialogOpen()}
        onOpenChange={({ open }) => {
          if (!open && !props.memBusy()) props.onCloseMemoryDialog();
        }}
      >
        <DialogContent class="max-w-lg p-6 gap-4">
          <DialogHeader>
            <DialogTitle text={props.editingEntry() ? "Edit Memory Entry" : "Add Memory Entry"} />
            <DialogDescription
              text={
                props.editingEntry()
                  ? `Updating revision ${props.editingEntry()!.revision} with optimistic lock.`
                  : "Create a durable Topic memory entry."
              }
            />
          </DialogHeader>
          <View class="flex flex-col gap-4">
            <If when={props.memError() !== null}>
              <UiErrorBanner message={props.memError()} />
            </If>
            <Field>
              <FieldLabel label="Slug" />
              <Input
                class="h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 font-mono text-sm text-foreground shadow-xs outline-none transition placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 dark:bg-input/30"
                disabled={props.editingEntry() !== null}
                placeholder="e.g. sqlite-only-storage"
                value={props.memSlug()}
                onChange={({ value }) => props.onChangeSlug(value)}
              />
            </Field>
            <Field>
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
            <If when={props.memoryScopeItems().length > 1}>
              <Field>
                <FieldLabel label="Applies to" />
                <CompactSelect
                  size="sm"
                  value={props.memProjectId()}
                  onValueChange={({ value }) => props.onChangeProjectId(value ?? "")}
                  items={props.memoryScopeItems()}
                />
              </Field>
            </If>
            <Field>
              <FieldLabel label="Content" />
              <Textarea
                class="min-h-28 text-sm leading-relaxed"
                placeholder="Markdown content..."
                value={props.memContent()}
                onChange={({ value }) => props.onChangeContent(value)}
              />
            </Field>
            <View class="flex-row items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/25 px-3.5 py-2.5">
              <View class="flex-1 flex-col gap-0.5">
                <Text class="text-sm font-medium text-foreground">Lock entry</Text>
                <Text class="text-xs text-muted-foreground">
                  Prevent the Lead Coordinator from modifying this entry.
                </Text>
              </View>
              <Switch
                checked={props.memLocked()}
                onCheckedChange={({ checked }) => props.onChangeLocked(checked)}
              />
            </View>
          </View>
          <DialogFooter>
            <Button
              variant="outline"
              label="Cancel"
              disabled={props.memBusy()}
              onPress={props.onCloseMemoryDialog}
            />
            <Button
              label={props.memBusy() ? "Saving..." : "Save"}
              disabled={props.memBusy()}
              onPress={props.onSaveMemory}
            />
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Memory History Dialog */}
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
            <Button variant="outline" label="Close" onPress={props.onCloseHistory} />
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </View>
  );
}
