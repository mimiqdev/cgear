import {
  cleanup,
  computed,
  effect,
  keymap,
  Overlay,
  Text,
  untracked,
  View,
} from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Button,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "nsh-shadcn";

import { onEnvironmentForgotten } from "../runtime/storage";
import type { ClientRegistry } from "../runtime";
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";
import { copyTextToClipboard } from "./commandPaletteLogic";
import { createFilesEditorController } from "./filesEditorController";
import { FilesEditorPane } from "./FilesEditorPane";
import { createFilesSearchController } from "./filesSearchController";
import { FilesSearchHeader, FilesSearchResults } from "./FilesSearchPanel";
import { parseFileLineReference } from "./filesSelection";
import { createFilesTreeController } from "./filesTreeController";
import { FilesTreePanel } from "./FilesTreePanel";
import { recallFilesViewState, rememberFilesViewState } from "./filesViewState";
import { HoverBaseButton, UiIcon, HoverButton } from "./icons";
import { HtmlPreviewDialog } from "./MarkdownExtensions";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";

export interface FilesTabProps {
  registry: ClientRegistry;
  requestedFilePath?: string | null;
  requestedFileLine?: number;
  onFileOpened?: () => void;
  onOpenTopicOverview?: () => void;
}

export function FilesTab(props: FilesTabProps) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeThread = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.threads().find((entry) => entry.id === tid) ?? null;
  });
  const activeTopic = computed(() => {
    const tid = threadId();
    const currentStore = store();
    if (tid === null || currentStore === null) return null;
    return currentStore.getTopicByLeadThreadId(tid);
  });
  const isTopicLead = computed(() =>
    isTopicLeadThread({
      threadId: threadId(),
      topicByLeadThread: activeTopic(),
    }),
  );
  const effectiveProjectId = computed(() =>
    resolveEffectiveProjectId({
      thread: activeThread(),
      topicByLeadThread: activeTopic(),
      projects: store()?.projects(),
      fallbackProjectId: null,
    }),
  );
  const needsBoundProject = computed(() => isTopicLead() && effectiveProjectId() === null);

  let contextEpoch = 0;
  let mounted = true;
  let lastContext = "";
  let lastRequestedPath: string | null = null;
  let sessionEnv = "";
  let sessionTid = "";
  let sessionProjectId: string | null = null;
  let sessionNeedsBoundProject = false;

  const isCurrentContext = (env: string, tid: string, epoch: number) =>
    mounted && epoch === contextEpoch && environmentId() === env && threadId() === tid;
  const getContextEpoch = () => contextEpoch;

  const tree = createFilesTreeController({
    registry: props.registry,
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext,
    getContextEpoch,
    onOpenFile: (path) => void editor.openFile(path),
    onClearSearch: () => search.clearSearch(),
  });

  const search = createFilesSearchController({
    registry: props.registry,
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext,
    getContextEpoch,
    onOpenFile: (path, line) => void editor.openFile(path, line ?? null),
    onRevealDirectory: (dirPath) => tree.revealDirectory(dirPath),
  });

  const editor = createFilesEditorController({
    registry: props.registry,
    environmentId,
    threadId,
    needsBoundProject,
    isCurrentContext,
    getContextEpoch,
    onSelectTreeId: (path) => tree.selectedTreeId.set(path),
    onExpandAncestors: (path) => tree.expandAncestors(path),
    knownFileSizeBytes: (path) =>
      tree.knownFileSizeBytes(path) ?? search.knownIgnoredFileSizeBytes(path) ?? 0,
  });

  // Reads signals via controller snapshots, not computeds: this runs from cleanup, and when
  // the panel closes during a thread switch a computed such as expandedDirList can still hold
  // the previous thread's value after the switch reset its signal, saving it under the new
  // thread (#178).
  const rememberCurrentView = () => {
    if (sessionEnv === "" || sessionTid === "" || sessionNeedsBoundProject) return;
    rememberFilesViewState(
      sessionEnv,
      sessionTid,
      {
        ...tree.snapshotViewState(),
        ...search.snapshotViewState(),
      },
      sessionProjectId,
    );
  };

  /** Reapplies the saved tree and search intent, then fetches listings and results again. */
  const restoreView = (env: string, tid: string, projectId: string | null) => {
    const saved = recallFilesViewState(env, tid, projectId);
    if (saved === null) return;
    tree.restoreView(env, tid, saved.expandedDirs, saved.selectedTreeId);
    search.restoreView(saved);
  };

  const refreshCurrent = () => {
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    if (search.searchActive()) {
      if (search.currentSearchRequest() !== null) {
        void search.runSearch();
        return;
      }
      search.clearSearchResults();
    }
    tree.refresh();
  };

  cleanup(
    onEnvironmentForgotten((env) => {
      if (sessionEnv !== env) return;
      sessionEnv = "";
      contextEpoch += 1;
      editor.forgetEnvironment(env);
    }),
  );

  cleanup(() => {
    editor.captureCurrentFileState();
    editor.persistCurrentSession();
    rememberCurrentView();
    mounted = false;
    tree.dispose();
    search.dispose();
    editor.dispose();
  });

  effect(() => {
    const env = environmentId();
    const tid = threadId();
    const topicLead = isTopicLead();
    const effectivePid = effectiveProjectId();
    // Preserve legacy 2-part draft storage keys for ordinary/Worker threads;
    // only Topic Lead threads (projectId === null) scope by effectiveProjectId.
    const storageProjectId = topicLead ? effectivePid : null;
    const unbound = needsBoundProject();
    const contextKey = JSON.stringify([env, tid, storageProjectId, unbound]);
    if (contextKey === lastContext) return;
    const focusWasEditor = editor.isEditorFocused();
    editor.captureCurrentFileState();
    editor.persistCurrentSession();
    untracked(rememberCurrentView);
    lastContext = contextKey;
    contextEpoch += 1;
    tree.reset();
    search.reset();
    lastRequestedPath = null;
    editor.beginContext(env ?? "", tid ?? "", storageProjectId);
    sessionEnv = env ?? "";
    sessionTid = tid ?? "";
    sessionProjectId = storageProjectId;
    sessionNeedsBoundProject = unbound;
    if (env !== null && tid !== null && !unbound) {
      void tree.loadDirectory(env, tid, null);
      untracked(() => restoreView(env, tid, storageProjectId));
      editor.restoreLastOpenedFile(env, tid, contextEpoch, {
        focusEditor: focusWasEditor,
        hasRequestedFile: () => (props.requestedFilePath ?? null) !== null,
      });
    }
  });

  effect(() => {
    const requested = props.requestedFilePath ?? null;
    if (requested === null) {
      lastRequestedPath = null;
      return;
    }
    if (needsBoundProject()) return;
    const env = environmentId();
    const tid = threadId();
    if (env === null || tid === null) return;
    const target = JSON.stringify([requested, props.requestedFileLine]);
    if (target === lastRequestedPath) return;
    lastRequestedPath = target;
    const epoch = contextEpoch;
    const reference =
      props.requestedFileLine === undefined ? parseFileLineReference(requested) : null;
    const path = reference?.path ?? requested;
    tree.expandAncestors(path);
    void editor
      .openFile(path, props.requestedFileLine ?? null, {
        ...(reference !== null
          ? {
              targetRange: {
                startLine: reference.startLine,
                endLine: reference.endLine,
              },
            }
          : {}),
        ...(reference !== null || props.requestedFileLine !== undefined
          ? { referenceRange: true }
          : {}),
        focusEditor: true,
      })
      .finally(() => {
        if (lastRequestedPath === target && contextEpoch === epoch) {
          props.onFileOpened?.();
        }
      });
  });

  effect(() => {
    if (!search.searchInputFocused()) return;
    const unbinders = [
      keymap.bind("down", () => search.moveResultHighlight(1), {
        when: "always",
        overFocused: true,
      }),
      keymap.bind("up", () => search.moveResultHighlight(-1), {
        when: "always",
        overFocused: true,
      }),
      keymap.bind("escape", search.handleSearchEscape, {
        when: "always",
        overFocused: true,
      }),
    ];
    cleanup(() => {
      for (const unbind of unbinders) unbind();
    });
  });

  effect(() => {
    if (!search.searchActive() || search.searchInputFocused()) return;
    const unbinders = [
      keymap.bind("down", () => search.moveResultHighlight(1, true), {
        when: "notEditing",
        overFocused: true,
      }),
      keymap.bind("up", () => search.moveResultHighlight(-1, true), {
        when: "notEditing",
        overFocused: true,
      }),
      keymap.bind("escape", search.handleSearchEscape, {
        when: "notEditing",
        overFocused: true,
      }),
    ];
    cleanup(() => {
      for (const unbind of unbinders) unbind();
    });
  });

  return (
    <If
      when={!needsBoundProject()}
      else={
        <View
          class="h-full min-h-0 flex-1 items-center justify-center bg-background px-6 py-8"
          testID="files-topic-unbound-empty"
        >
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon"><UiIcon name="folder" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
              <EmptyTitle title="Bind a project to this Topic" class="text-sm font-medium" />
              <EmptyDescription
                description="Bind a project to this Topic to browse and edit workspace files."
                class="text-xs"
              />
            </EmptyHeader>
            <If when={props.onOpenTopicOverview !== undefined}>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="secondary"
                  label="Open Overview"
                  onPress={() => props.onOpenTopicOverview?.()}
                  testID="files-topic-lead-open-overview"
                  class="h-7 px-3 text-xs"
                />
              </EmptyContent>
            </If>
          </Empty>
        </View>
      }
    >
      <View class="h-full min-h-0 flex-col">
        <FilesSearchHeader
          search={search}
          treeLoading={tree.treeLoading}
          onRefresh={refreshCurrent}
        />

        <If when={editor.draftReferences().length > 0}>
          <View
            testID="files-draft-references"
            class="shrink-0 gap-0.5 border-b border-border/60 bg-muted/30 px-2 py-1.5"
          >
            <Text class="px-1 text-[11px] font-medium text-muted-foreground">
              Draft references
            </Text>
            <Each
              of={editor.draftReferences()}
              key={(reference) =>
                `${reference.path}:${reference.startLine}-${reference.endLine}`
              }
            >
              {(reference) => {
                const ref = reference();
                const range =
                  ref.startLine === ref.endLine
                    ? `L${ref.startLine}`
                    : `L${ref.startLine}-L${ref.endLine}`;
                return (
                  <HoverBaseButton
                    onPress={() => editor.openFileLineReference(ref)}
                    accessibilityLabel={`Open ${ref.path} ${range} from draft`}
                    testID={`files-draft-reference-${ref.path}:${ref.startLine}-${ref.endLine}`}
                    class="h-6 flex-row items-center gap-1.5 rounded px-1 transition hover:bg-accent/60 active:opacity-80"
                  >
                    <UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />
                    <Text class="flex-1 min-w-0 truncate text-xs font-mono text-foreground">
                      {`${ref.path}:${range}`}
                    </Text>
                  </HoverBaseButton>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={!search.searchActive() && tree.rootError() !== null}>
          <View class="shrink-0 px-2 pt-2">
            <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-1.5">
              <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
              <AlertDescription description={tree.rootError()} />
            </Alert>
          </View>
        </If>

        <ResizablePanelGroup
          axis="vertical"
          class="flex-1 min-h-0 w-full"
          handleClass="bg-border group-hover:bg-ring group-active:bg-primary"
          handleAccessibilityLabel="Resize file tree and editor"
          onResize={({ sizes }) => {
            if (!editor.hasEditorPane() || sizes.length !== 2) return;
            const top = sizes[0];
            const bottom = sizes[1];
            if (
              top !== undefined &&
              bottom !== undefined &&
              top > 0 &&
              bottom > 0
            ) {
              editor.treePaneSize.set(Math.round(top));
              editor.editorPaneSize.set(Math.round(bottom));
            }
          }}
        >
          <ResizablePanel
            size={editor.hasEditorPane() ? editor.treePaneSize() : undefined}
            minSize={120}
            class="w-full min-h-0 flex-col"
          >
            <If when={search.searchActive()}>
              <FilesSearchResults
                search={search}
                onOpenFile={(path, line) => void editor.openFile(path, line ?? null)}
                onRevealDirectory={(dirPath) => tree.revealDirectory(dirPath)}
              />
            </If>

            <If when={!search.searchActive()}>
              <FilesTreePanel tree={tree} />
            </If>
          </ResizablePanel>

          <ResizablePanel
            size={editor.editorPaneSize()}
            minSize={120}
            visible={editor.hasEditorPane()}
            class="w-full min-h-0 flex-col"
          >
            <If when={editor.hasEditorPane()}>
              <FilesEditorPane editor={editor} />
            </If>
          </ResizablePanel>
        </ResizablePanelGroup>

        <If when={editor.floatingSelection()}>
          {(snap) => (
            <Overlay
              anchor={snap().pageBounds}
              placement="bottom"
              align="end"
              offset={6}
              margin={8}
              onPressOutside={editor.dismissFloatingSelection}
              onCancel={editor.dismissFloatingSelection}
            >
              <View
                role="toolbar"
                accessibilityLabel="File selection actions"
                testID="file-selection-toolbar"
                onMouseEnter={() => editor.setToolbarPointerInside(true)}
                onMouseLeave={() => editor.setToolbarPointerInside(false)}
                class="flex-row items-center gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              >
                <HoverButton
                  size="xs"
                  variant="ghost"
                  label="Quote"
                  accessibilityLabel="Quote selection in composer"
                  disabled={editor.quoting()}
                  onPress={() => {
                    const selected = snap();
                    editor.dismissFloatingSelection();
                    void editor.appendQuoteToDraft(
                      selected.path,
                      selected.startLine,
                      selected.endLine,
                      selected.text,
                      "",
                    );
                  }}
                  testID="file-selection-quote"
                  leading={<UiIcon name="messageSquare" class="size-3 shrink-0 text-current" />}
                 />
                <HoverButton
                  size="xs"
                  variant="ghost"
                  label="Comment"
                  accessibilityLabel="Comment on selection"
                  disabled={editor.quoting()}
                  onPress={() => {
                    const selected = snap();
                    editor.dismissFloatingSelection();
                    editor.quoteStartLine.set(String(selected.startLine));
                    editor.quoteEndLine.set(String(selected.endLine));
                    editor.quoteNote.set("");
                    editor.quoteOpen.set(true);
                    editor.recordQuoteState();
                    queueMicrotask(() => {
                      editor.focusQuoteNoteInput();
                    });
                  }}
                  testID="file-selection-comment"
                  leading={<UiIcon name="messageSquare" class="size-3 shrink-0 text-current" />}
                 />
              </View>
            </Overlay>
          )}
        </If>

        <AttachmentPreviewDialog
          open={editor.markdownPreviewImage() !== null}
          items={editor.markdownPreviewImage() !== null ? [editor.markdownPreviewImage()!] : []}
          registry={props.registry}
          onOpenFile={(path) => {
            tree.expandAncestors(path);
            void editor.openFile(path);
          }}
          onClose={() => editor.markdownPreviewImage.set(null)}
        />

        <HtmlPreviewDialog
          request={editor.markdownHtmlPreview()}
          onClose={() => editor.markdownHtmlPreview.set(null)}
          onCopyText={copyTextToClipboard}
        />
      </View>
    </If>
  );
}
