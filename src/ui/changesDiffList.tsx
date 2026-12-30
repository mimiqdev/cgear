// Diff list row and file-level diff body components for ChangesTab, plus status
// badge helpers shared with the commit file list.

import { cleanup, computed, effect, signal, Text, View, type Accessor, type JSX } from "nsh";
import {
  Button as BaseButton,
  DiffView,
  type DiffAnnotation,
  type DiffLayout,
  type DiffLine,
  type DiffLineRange,
  type DiffViewRef,
} from "nsh/base";
import { Badge } from "nsh-shadcn";

import type { GitChangeStatus, GitDiffScope } from "../contracts";
import {
  fileDisplayPath,
  type ChangesDiffFileEntry,
  type RawPatchSectionInput,
} from "./changesDiffModel";
import {
  buildDiffViewIndex,
  DRAFT_ANNOTATION_ID,
  type DiffViewIndex,
  type ReviewCommentTarget,
} from "./changesReviewController";
import { HoverBaseButton, UiIcon, UiIconButton } from "./icons";
import type { VcsEntryRow } from "./logic";
import { UiBadge, UiTooltip } from "./primitives";
import { formatDiffFileStatus } from "./pullRequestDiff";
import { parseReviewPatchSections, type ResolvedReviewAnnotation } from "./reviewDiff";

export function vcsStatusLetter(status: GitChangeStatus): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "?";
    case "conflicted":
      return "!";
  }
}

export function vcsStatusClassList(status: GitChangeStatus): Record<string, boolean> {
  return {
    "text-emerald-600 dark:text-emerald-400": status === "added" || status === "untracked",
    "text-red-600 dark:text-red-400": status === "deleted" || status === "conflicted",
    "text-sky-600 dark:text-sky-400": status === "modified",
    "text-amber-600 dark:text-amber-400": status === "renamed",
  };
}

export interface ChangesFileDiffBodyProps {
  filePath: string;
  patch: string;
  section: RawPatchSectionInput | null;
  layout: Accessor<DiffLayout>;
  ignoreWhitespace: Accessor<boolean>;
  softWrap: Accessor<boolean>;
  resolvedAnnotations: Accessor<readonly ResolvedReviewAnnotation[]>;
  commentTarget: Accessor<ReviewCommentTarget | null>;
  activeContextKey: Accessor<string | null>;
  renderAnnotation: (value: DiffAnnotation) => JSX.Element;
  onRegisterRef: (filePath: string, ref: DiffViewRef) => void;
  onUnregisterRef: (filePath: string) => void;
  onOpenComposerFromRange: (index: DiffViewIndex, range: DiffLineRange) => void;
  onOpenComposerFromDiffLine: (filePath: string, index: DiffViewIndex, diffLine: DiffLine) => void;
  onLineSelectionChange: (filePath: string, range: DiffLineRange | null) => void;
}

export function ChangesFileDiffBody(props: ChangesFileDiffBodyProps) {
  const fileIndex = computed(() => {
    const section = props.section ?? { patch: props.patch, fallbackPath: props.filePath };
    return buildDiffViewIndex(parseReviewPatchSections([section]));
  });
  const annotations = computed<DiffAnnotation[]>(() => {
    const index = fileIndex();
    const list: DiffAnnotation[] = [];
    for (const entry of props.resolvedAnnotations()) {
      if (entry.status === "unresolved" || entry.annotation.filePath !== props.filePath) continue;
      const key = entry.line?.annotationKey ?? entry.anchorKey;
      if (!key) continue;
      const coord = index.keyToDiffCoord.get(key);
      if (!coord) continue;
      list.push({
        id: entry.annotation.id,
        side: coord.side,
        line: coord.line,
      });
    }
    const target = props.commentTarget();
    const contextKey = props.activeContextKey();
    if (
      target !== null &&
      contextKey !== null &&
      target.contextKey === contextKey &&
      target.line.filePath === props.filePath &&
      target.line.annotationKey !== null
    ) {
      const coord = index.keyToDiffCoord.get(target.line.annotationKey);
      if (coord) {
        list.push({
          id: DRAFT_ANNOTATION_ID,
          side: coord.side,
          line: coord.line,
        });
      }
    }
    return list;
  });

  cleanup(() => props.onUnregisterRef(props.filePath));

  return (
    <DiffView
      ref={(ref) => props.onRegisterRef(props.filePath, ref)}
      patch={props.patch}
      layout={props.layout()}
      ignoreWhitespace={props.ignoreWhitespace()}
      inline="wordAlt"
      indicators="classic"
      softWrap={props.softWrap()}
      selectLineOnPress
      fontSize={11}
      lineHeight={20}
      annotations={annotations()}
      renderAnnotation={props.renderAnnotation}
      renderAddAnnotation={(range) => (
        <BaseButton
          onPress={() => props.onOpenComposerFromRange(fileIndex(), range)}
          accessibilityLabel="Add review comment"
          class="size-4 items-center justify-center rounded bg-primary shadow-xs active:opacity-80"
        >
          <Text class="text-[11px] font-semibold leading-none text-primary-foreground">
            +
          </Text>
        </BaseButton>
      )}
      onLineNumberPress={({ line }) => props.onOpenComposerFromDiffLine(props.filePath, fileIndex(), line)}
      onLineSelectionChange={({ range }) => props.onLineSelectionChange(props.filePath, range)}
      class="w-full max-h-[600px] border-t border-border/40"
    />
  );
}

export interface ChangesDiffListRowProps {
  entry: Accessor<ChangesDiffFileEntry>;
  reviewSection: Accessor<RawPatchSectionInput | null>;
  isExpanded: Accessor<boolean>;
  diffScope: Accessor<GitDiffScope>;
  matchingRows: Accessor<readonly VcsEntryRow[]>;
  commentCount: Accessor<number>;
  confirmDiscardKey: Accessor<string | null>;
  discardingKey: Accessor<string | null>;
  stagingKey: Accessor<string | null>;
  hasOnOpenFile: Accessor<boolean>;
  diffViewLayout: Accessor<DiffLayout>;
  ignoreWhitespace: Accessor<boolean>;
  softWrap: Accessor<boolean>;
  resolvedAnnotations: Accessor<readonly ResolvedReviewAnnotation[]>;
  commentTarget: Accessor<ReviewCommentTarget | null>;
  activeContextKey: Accessor<string | null>;
  renderAnnotation: (value: DiffAnnotation) => JSX.Element;
  onToggleFile: (filePath: string) => void;
  onCommentFile: (filePath: string) => void;
  onCopyPath: (filePath: string) => void;
  onOpenFile: (filePath: string) => void;
  onOpenCommentsDrawer: (filePath: string) => void;
  onToggleStage: (row: VcsEntryRow) => void;
  onRequestDiscard: (row: VcsEntryRow) => void;
  onConfirmDiscard: (row: VcsEntryRow) => void;
  onCancelDiscard: () => void;
  onRegisterDiffView: (filePath: string, ref: DiffViewRef) => void;
  onUnregisterDiffView: (filePath: string) => void;
  onOpenComposerFromRange: (index: DiffViewIndex, range: DiffLineRange) => void;
  onOpenComposerFromDiffLine: (filePath: string, index: DiffViewIndex, diffLine: DiffLine) => void;
  onLineSelectionChange: (filePath: string, range: DiffLineRange | null) => void;
}

export function ChangesDiffListRow(props: ChangesDiffListRowProps) {
  const hovered = signal(false);
  effect(() => {
    props.entry().path;
    hovered.set(false);
  });

  const meta = computed(() => props.entry());
  const statusMeta = computed(() => formatDiffFileStatus(meta().status));
  const additions = computed(() => meta().additions);
  const deletions = computed(() => meta().deletions);
  const displayPath = computed(() => fileDisplayPath(meta().path, meta().previousPath));
  const isBinary = computed(() => meta().binary === true);
  const filePatch = computed(() => props.reviewSection()?.patch ?? meta().patch ?? "");
  const hasTextDiff = computed(() => !isBinary() && filePatch().trim() !== "");
  const primaryRow = computed(() => {
    const rows = props.matchingRows();
    if (rows.length === 0) return null;
    return props.diffScope() === "staged"
      ? (rows.find((r) => r.staged) ?? rows[0] ?? null)
      : (rows.find((r) => !r.staged) ?? rows[0] ?? null);
  });
  const hasStaged = computed(() => props.matchingRows().some((r) => r.staged));
  const rowConfirmingDiscard = computed(() => {
    const row = primaryRow();
    return row !== null && props.confirmDiscardKey() === row.key;
  });
  const rowOtherActionBusy = computed(() => {
    const row = primaryRow();
    if (row === null) return false;
    return (
      props.discardingKey() !== null ||
      (props.stagingKey() !== null && props.stagingKey() !== row.key)
    );
  });
  const showActions = computed(
    () => hovered() || props.isExpanded() || rowConfirmingDiscard(),
  );

  return (
    <View class="w-full flex-col border-b border-border/50">
      <View
        class="h-8 w-full flex-row items-center gap-2 bg-muted/35 px-2.5"
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        onFocusIn={() => hovered.set(true)}
        onFocusOut={() => hovered.set(false)}
      >
        <HoverBaseButton
          testID={`vcs-diff-file-toggle-${meta().path}`}
          accessibilityLabel={`${props.isExpanded() ? "Collapse" : "Expand"} diff for ${meta().path}`}
          onPress={() => props.onToggleFile(meta().path)}
          class="min-w-0 flex-1 flex-row items-center gap-2 py-1 transition hover:opacity-80"
        >
          <UiIcon
            name={props.isExpanded() ? "chevronDown" : "chevronRight"}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <UiBadge label={statusMeta().badge} tone={statusMeta().tone} mono />
          <Text
            testID={`vcs-diff-file-${meta().path}`}
            class="min-w-0 flex-1 truncate font-mono text-xs text-foreground select-text"
          >
            {displayPath()}
          </Text>
        </HoverBaseButton>

        <If when={hasStaged() && props.diffScope() === "working"}>
          <Badge
            variant="outline"
            label="Staged"
            class="h-4 shrink-0 border-emerald-500/30 bg-emerald-500/10 px-1.5 text-[10px] font-normal text-emerald-700 dark:text-emerald-300"
          />
        </If>

        <If when={isBinary()}>
          <Badge
            variant="outline"
            label="Binary"
            class="h-4 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground"
          />
        </If>

        <If when={props.commentCount() > 0}>
          <BaseButton
            testID={`vcs-diff-file-comments-badge-${meta().path}`}
            accessibilityLabel={`${props.commentCount()} review comments on ${meta().path}`}
            onPress={() => props.onOpenCommentsDrawer(meta().path)}
            class="shrink-0 rounded active:opacity-80"
          >
            <Badge
              variant="secondary"
              label={`${props.commentCount()} ${props.commentCount() === 1 ? "comment" : "comments"}`}
              class="h-4 border border-primary/30 bg-primary/10 px-1.5 font-mono text-[10px] font-medium text-primary"
            />
          </BaseButton>
        </If>

        <If when={showActions()}>
          <View class="shrink-0 flex-row items-center gap-0.5">
            <UiTooltip
              text="Add review comment"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="messageSquare"
                  size="xs"
                  accessibilityLabel={`Add review comment on ${meta().path}`}
                  onPress={() => props.onCommentFile(meta().path)}
                  testID={`vcs-diff-comment-file-${meta().path}`}
                />
              }
            />

            <UiTooltip
              text="Copy file path"
              side="bottom"
              trigger={
                <UiIconButton
                  icon="copy"
                  size="xs"
                  accessibilityLabel={`Copy path ${meta().path}`}
                  onPress={() => props.onCopyPath(meta().path)}
                  testID={`vcs-diff-copy-path-${meta().path}`}
                />
              }
            />

            <If when={props.hasOnOpenFile()}>
              <UiTooltip
                text="Open in Files"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="fileCode"
                    size="xs"
                    accessibilityLabel={`Open ${meta().path} in Files`}
                    onPress={() => props.onOpenFile(meta().path)}
                    testID={`vcs-diff-open-file-${meta().path}`}
                  />
                }
              />
            </If>

            <If when={primaryRow() !== null && !rowConfirmingDiscard()}>
              <UiTooltip
                text={primaryRow()!.staged ? "Unstage file" : "Stage file"}
                side="bottom"
                trigger={
                  <UiIconButton
                    icon={primaryRow()!.staged ? "check" : "plus"}
                    size="xs"
                    active={primaryRow()!.staged}
                    accessibilityLabel={`${primaryRow()!.staged ? "Unstage" : "Stage"} ${primaryRow()!.path}`}
                    disabled={rowOtherActionBusy()}
                    onPress={() => props.onToggleStage(primaryRow()!)}
                    testID={`vcs-${primaryRow()!.staged ? "unstage" : "stage"}-${primaryRow()!.path}`}
                  />
                }
              />
              <UiTooltip
                text="Discard changes"
                side="bottom"
                trigger={
                  <UiIconButton
                    icon="rotateCcw"
                    size="xs"
                    tone="danger"
                    accessibilityLabel={`Discard changes to ${primaryRow()!.path}`}
                    disabled={rowOtherActionBusy()}
                    onPress={() => props.onRequestDiscard(primaryRow()!)}
                    testID={`vcs-discard-${primaryRow()!.path}`}
                  />
                }
              />
            </If>

            <If when={primaryRow() !== null && rowConfirmingDiscard()}>
              <Text class="shrink-0 text-[11px] text-red-600 dark:text-red-400">Discard?</Text>
              <UiIconButton
                icon="check"
                size="xs"
                tone="danger"
                accessibilityLabel={`Confirm discard changes to ${primaryRow()!.path}`}
                disabled={props.discardingKey() !== null}
                onPress={() => props.onConfirmDiscard(primaryRow()!)}
                testID={`vcs-discard-${primaryRow()!.path}`}
              />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel={`Cancel discard for ${primaryRow()!.path}`}
                disabled={props.discardingKey() === primaryRow()!.key}
                onPress={props.onCancelDiscard}
                testID={`vcs-cancel-discard-${primaryRow()!.path}`}
              />
            </If>
          </View>
        </If>

        <View class="shrink-0 flex-row items-center gap-1.5 pl-0.5">
          <If when={additions() > 0 || (deletions() === 0 && !isBinary())}>
            <Text class="font-mono text-[11px] tabular-nums text-emerald-600 dark:text-emerald-400">
              {`+${additions()}`}
            </Text>
          </If>
          <If when={deletions() > 0}>
            <Text class="font-mono text-[11px] tabular-nums text-rose-600 dark:text-rose-400">
              {`-${deletions()}`}
            </Text>
          </If>
        </View>
      </View>

      <If when={props.isExpanded()}>
        <Each of={[meta().path]} key={(path) => path}>
          {(path) => (
            <If
              when={hasTextDiff()}
              else={
                <View class="border-t border-border/40 bg-background px-3 py-2.5">
                  <Text class="text-xs text-muted-foreground">
                    {isBinary()
                      ? "Binary file changed — no textual diff available."
                      : "No textual diff available."}
                  </Text>
                </View>
              }
            >
              <ChangesFileDiffBody
                filePath={path()}
                patch={filePatch()}
                section={props.reviewSection()}
                layout={props.diffViewLayout}
                ignoreWhitespace={props.ignoreWhitespace}
                softWrap={props.softWrap}
                resolvedAnnotations={props.resolvedAnnotations}
                commentTarget={props.commentTarget}
                activeContextKey={props.activeContextKey}
                renderAnnotation={props.renderAnnotation}
                onRegisterRef={props.onRegisterDiffView}
                onUnregisterRef={props.onUnregisterDiffView}
                onOpenComposerFromRange={props.onOpenComposerFromRange}
                onOpenComposerFromDiffLine={props.onOpenComposerFromDiffLine}
                onLineSelectionChange={props.onLineSelectionChange}
              />
            </If>
          )}
        </Each>
      </If>
    </View>
  );
}

export interface VcsFileRowProps {
  row: Accessor<VcsEntryRow>;
  selectedKey: Accessor<string | null>;
  stagingKey: Accessor<string | null>;
  discardingKey: Accessor<string | null>;
  confirmDiscardKey: Accessor<string | null>;
  onSelect: (row: VcsEntryRow) => void;
  onToggleStage: (row: VcsEntryRow) => void;
  onDiscardRequest: (row: VcsEntryRow) => void;
  onDiscardConfirm: (row: VcsEntryRow) => void;
  onDiscardCancel: () => void;
}

export function VcsFileRow(props: VcsFileRowProps) {
  const selected = computed(() => props.selectedKey() === props.row().key);
  const staging = computed(() => props.stagingKey() === props.row().key);
  const discarding = computed(() => props.discardingKey() === props.row().key);
  const confirmingDiscard = computed(
    () => props.confirmDiscardKey() === props.row().key,
  );
  const side = computed(() => (props.row().staged ? "staged" : "unstaged"));
  const otherActionBusy = computed(
    () => props.discardingKey() !== null || (props.stagingKey() !== null && !staging()),
  );

  return (
    <View
      class="h-7 rounded-md flex-row items-center gap-1 px-2 transition"
      classList={{
        "bg-accent/70": selected(),
        "hover:bg-accent/50": !selected(),
      }}
    >
      <BaseButton
        onPress={() => props.onSelect(props.row())}
        accessibilityLabel={`View diff for ${props.row().path}`}
        testID={`vcs-file-${side()}-${props.row().path}`}
        class="flex-1 min-w-0 h-7 flex-row items-center gap-2 rounded-md active:opacity-80"
      >
        <Text
          class="w-3 shrink-0 text-xs font-mono font-semibold"
          classList={vcsStatusClassList(props.row().status)}
        >
          {vcsStatusLetter(props.row().status)}
        </Text>
        <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
          {props.row().path}
        </Text>
        <If when={props.row().oldPath !== undefined}>
          <Text
            class="shrink-0 truncate text-xs font-mono text-muted-foreground/70"
            style={{ maxWidth: 88 }}
          >
            {`← ${props.row().oldPath ?? ""}`}
          </Text>
        </If>
      </BaseButton>

      <If when={!confirmingDiscard()}>
        <UiIconButton
          icon={props.row().staged ? "check" : "plus"}
          size="xs"
          active={props.row().staged}
          accessibilityLabel={`${props.row().staged ? "Unstage" : "Stage"} ${props.row().path}`}
          disabled={otherActionBusy()}
          onPress={() => props.onToggleStage(props.row())}
          testID={`vcs-${props.row().staged ? "unstage" : "stage"}-${props.row().path}`}
        />
        <UiIconButton
          icon="rotateCcw"
          size="xs"
          tone="danger"
          accessibilityLabel={`Discard changes to ${props.row().path}`}
          disabled={otherActionBusy()}
          onPress={() => props.onDiscardRequest(props.row())}
          testID={`vcs-discard-${props.row().path}`}
        />
      </If>

      <If when={confirmingDiscard()}>
        <Text class="shrink-0 text-xs text-red-600 dark:text-red-400">Discard?</Text>
        <UiIconButton
          icon="check"
          size="xs"
          tone="danger"
          accessibilityLabel={`Confirm discard changes to ${props.row().path}`}
          disabled={props.discardingKey() !== null}
          onPress={() => props.onDiscardConfirm(props.row())}
          testID={`vcs-discard-${props.row().path}`}
        />
        <UiIconButton
          icon="x"
          size="xs"
          accessibilityLabel={`Cancel discard for ${props.row().path}`}
          disabled={discarding()}
          onPress={props.onDiscardCancel}
          testID={`vcs-cancel-discard-${props.row().path}`}
        />
      </If>
    </View>
  );
}
