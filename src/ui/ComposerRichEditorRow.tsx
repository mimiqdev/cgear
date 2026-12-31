// Per-context RichEditor row with inline citation/context-chip node views,
// keyboard capture plugin, IME tracking, selection persistence, and paste handling.

import { batch, cleanup, computed, Text, untracked, View, type Bounds, type Signal } from "nsh";
import {
  RichEditor,
  RichEditorPlugin,
  command,
  createRichEditor,
  deleteRange,
  insertContentAt,
  keymap as richKeymap,
  setNodeAttribute,
  setTextSelection,
  type RichEditorRef,
  type RichNodeJSON,
  type RichNodeViewProps,
} from "nsh/base";

import type { EnvironmentId, ThreadId, ThreadShell } from "../contracts";
import type { ClientRegistry, ThemeStyle } from "../runtime";
import { assistantCitationLabel, type AssistantCitation } from "./assistantCitations";
import { statusMarkStyle } from "./cgearTheme";
import { MAX_ATTACHMENT_BYTES, type NormalizedAttachmentEvent } from "./composerAttachments";
import {
  clampSelectionRange,
  createImeCompositionTracker,
  getComposerSnapshot,
  persistComposerSelection,
  type SelectionRange,
} from "./composerDraftState";
import {
  createAssistantCitationNode,
  createComposerExtensions,
  createContextChipNode,
  deserializeDraftToComposerDoc,
  getComposerDocEndPos,
  isPosImmediatelyAfterContextChip,
  middleTruncateChipLabel,
  nodeAttrsToAssistantCitation,
  nodeAttrsToContextChip,
  normalizeRichEditorPasteFiles,
  selectionPosToTextOffset,
  serializeComposerDocToDraft,
  serializeComposerDocToWireText,
  shouldInsertLeadingSpaceBeforeCitation,
  textOffsetToSelectionPos,
  type ContextChipSpec,
} from "./composerRichEditor";
import { UiIcon, HoverView } from "./icons";
import { describeError } from "./logic";

export interface ComposerEditorHandle {
  focus(): void;
  blur(): void;
  setSelection(start: number, end: number): void;
  commitComposition(): void;
  insertCitation(
    citation: AssistantCitation,
    options?: { openComment?: boolean; sourceBounds?: Bounds },
  ): void;
  replaceRangeWithContextChip(
    rangeStart: number,
    rangeEnd: number,
    chip: ContextChipSpec,
    trailingSpace?: boolean,
  ): boolean;
}

export interface InlineCitationEditorState {
  contextKey: string;
  citation: AssistantCitation;
  anchorBounds: Bounds | null;
  removeOnCancel: boolean;
  updateAttributes: (attrs: Record<string, unknown>) => void;
  deleteNode: () => void;
}

export interface ComposerVimHandle {
  focus: () => void;
  blur: () => void;
  hasActiveMenu: () => boolean;
  isComposing: () => boolean;
}

export interface ComposerRowMeta {
  key: string;
  environmentId: EnvironmentId | null;
  threadId: ThreadId | null;
}

export interface ComposerRowBindings {
  registerHandle: (
    rowKey: string,
    handle: ComposerEditorHandle,
    syncSelection: (range: SelectionRange | null) => void,
    setDraftContent: (value: string) => void,
  ) => void;
  unregisterHandle: (rowKey: string, handle: ComposerEditorHandle) => void;
  isCurrentHandle: (handle: ComposerEditorHandle) => boolean;
}

export interface ComposerRichEditorRowProps {
  rowMeta: ComposerRowMeta;
  registry: ClientRegistry;
  draft: Signal<string>;
  draftKey: Signal<string | null>;
  error: Signal<string | null>;
  composerFocusWithin: Signal<boolean>;
  editorFocused: Signal<boolean>;
  imeComposing: Signal<boolean>;
  inlineCitationEditor: Signal<InlineCitationEditorState | null>;
  cursorAfterContextChip: Signal<boolean>;
  composerSelection: Signal<SelectionRange | null>;
  dismissedCompletionKey: Signal<string | null>;
  stashPanelOpen: Signal<boolean>;
  stashMenuOpen: () => boolean;
  activeStashIndex: () => number;
  mentionMenuOpen: () => boolean;
  historyIndex: () => number;
  historyUpArmed: () => boolean;
  historyDownArmed: () => boolean;
  editingQueuedRunId: () => string | null;
  activeImagePreview: () => { contextKey: string; index: number } | null;
  placeholder: () => string;
  themeStyle: () => ThemeStyle;
  isCGear: () => boolean;
  threads: () => readonly ThreadShell[];
  currentComposerKey: () => string | null;
  bindings: ComposerRowBindings;
  resetHistoryNavigation: () => void;
  restoreStashedDraft: (indexOrId: number | string) => Promise<void>;
  moveStashHighlight: (delta: number) => void;
  closeStashPanel: (restoreFocus?: boolean) => void;
  acceptMention: () => void;
  moveMention: (delta: number) => void;
  dismissCompletion: () => void;
  navigateHistory: (direction: "up" | "down") => boolean;
  submitFromKeyboard: (originKey?: string | null) => void;
  handleNormalizedAttachmentEvent: (
    originKey: string,
    envId: EnvironmentId | null,
    normalized: NormalizedAttachmentEvent,
  ) => Promise<void>;
  onOpenFile?: (path: string) => void;
  onEditorFocus?: (editor: { focus: () => void; blur?: () => void } | null) => void;
  onVimHandle?: (handle: ComposerVimHandle | null) => void;
  onUserInputActivity?: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}

export function ComposerRichEditorRow(props: ComposerRichEditorRowProps) {
  const rowMeta = props.rowMeta;
  const rowKey = rowMeta.key;
  const rowEnvId = rowMeta.environmentId;
  const rowThreadId = rowMeta.threadId;
  const rowIme = createImeCompositionTracker();
  let rowEditorRef: RichEditorRef | undefined;
  let disposed = false;
  let selectionReady = false;
  let latestRowDraft =
    rowEnvId !== null && rowThreadId !== null
      ? props.registry.getDraft(rowEnvId, rowThreadId)
      : "";
  const rowSnapshot =
    rowEnvId !== null && rowThreadId !== null
      ? getComposerSnapshot(props.registry, rowKey)
      : null;
  let pendingRestoreFocus = rowSnapshot?.focused === true;

  const renderCitationNodeView = (nodeProps: RichNodeViewProps) => {
    const citation = computed(() => nodeAttrsToAssistantCitation(nodeProps.node.attrs));
    const label = computed(() => {
      const current = citation();
      return current !== null ? assistantCitationLabel(current) : "Quote";
    });
    const hasComment = computed(() => Boolean(citation()?.comment?.trim()));
    const openEditor = () => {
      const current = citation();
      if (current === null) return;
      props.inlineCitationEditor.set({
        contextKey: rowKey,
        citation: current,
        anchorBounds: null,
        removeOnCancel: false,
        updateAttributes: (attrs) => {
          nodeProps.updateAttributes(attrs);
          queueMicrotask(() => syncFromEditor());
        },
        deleteNode: () => {
          nodeProps.deleteNode();
          queueMicrotask(() => {
            syncFromEditor();
            rowEditor.focus();
          });
        },
      });
    };

    return (
      <View
        testID="composer-inline-citation"
        class={
          props.isCGear()
            ? "mx-0.5 inline-flex flex-row items-center gap-1 rounded-[2px] border border-border/85 bg-muted/60 px-1.5 py-0.5 align-middle"
            : "mx-0.5 inline-flex flex-row items-center gap-1 rounded-md border border-border/70 bg-muted/70 px-1.5 py-0.5 align-middle"
        }
        classList={{
          "ring-2 ring-primary/60 border-primary/50": !props.isCGear() && nodeProps.selected,
          "ring-1 ring-foreground/55 border-foreground/60": props.isCGear() && nodeProps.selected,
        }}
      >
        <HoverView
          role="button"
          focusable
          accessibilityLabel={`Edit citation: ${label()}`}
          testID="composer-inline-citation-edit"
          onPress={openEditor}
          class={
            props.isCGear()
              ? "flex-row items-center gap-1 rounded-[1px] hover:opacity-85 active:opacity-75"
              : "flex-row items-center gap-1 rounded-sm hover:opacity-85 active:opacity-75"
          }
        >
          <UiIcon name="quote" class="size-3 shrink-0 tint-muted-foreground" />
          <Text
            class="max-w-44 truncate text-xs font-medium text-foreground"
            testID="composer-inline-citation-label"
          >
            {label()}
          </Text>
          <If when={hasComment()}>
            <View
              class={
                props.isCGear()
                  ? "size-1.5 shrink-0 bg-foreground"
                  : "size-1.5 shrink-0 rounded-full bg-primary"
              }
              style={statusMarkStyle(props.themeStyle(), 6)}
              testID="composer-inline-citation-comment-dot"
            />
          </If>
        </HoverView>
        <HoverView
          role="button"
          focusable
          accessibilityLabel="Remove citation"
          testID="composer-inline-citation-remove"
          onPress={() => {
            nodeProps.deleteNode();
            queueMicrotask(() => {
              syncFromEditor();
              rowEditor.focus();
            });
          }}
          class={
            props.isCGear()
              ? "ml-0.5 items-center justify-center rounded-[1px] p-0.5 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
              : "ml-0.5 items-center justify-center rounded-sm p-0.5 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
          }
        >
          <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
        </HoverView>
      </View>
    );
  };

  const renderContextChipNodeView = (nodeProps: RichNodeViewProps) => {
    const chip = computed(() => nodeAttrsToContextChip(nodeProps.node.attrs));
    const isThread = computed(() => chip()?.kind === "thread");
    const fullLabel = computed(() => {
      const current = chip();
      if (current === null) return "";
      return current.label;
    });
    const displayLabel = computed(() => middleTruncateChipLabel(fullLabel(), 36));
    const activateChip = () => {
      const current = chip();
      if (current === null) return;
      if (current.kind === "file") {
        props.onOpenFile?.(current.path);
        return;
      }
      const envId = (current.environmentId || props.registry.activeEnvironmentId()) as
        | EnvironmentId
        | null;
      if (envId === null) return;
      const target = props.threads().find((t) => t.id === current.threadId);
      if (target !== undefined) {
        props.registry.selectEnvironmentProjectThread(envId, target.projectId, target.id);
      }
    };
    const removeChip = () => {
      nodeProps.deleteNode();
      queueMicrotask(() => {
        syncFromEditor();
        rowEditor.focus();
      });
    };

    return (
      <View
        testID="composer-context-chip"
        class={
          props.isCGear()
            ? "mx-0.5 inline-flex flex-row items-center gap-1 rounded-[2px] border border-border/85 bg-muted/60 px-1.5 py-0.5 align-middle"
            : "mx-0.5 inline-flex flex-row items-center gap-1 rounded-md border border-border/70 bg-muted/70 px-1.5 py-0.5 align-middle"
        }
        classList={{
          "ring-2 ring-primary/60 border-primary/50": !props.isCGear() && nodeProps.selected,
          "ring-1 ring-foreground/55 border-foreground/60": props.isCGear() && nodeProps.selected,
        }}
      >
        <HoverView
          role="button"
          focusable
          accessibilityLabel={
            isThread()
              ? `Open thread: ${fullLabel()}`
              : `Open file: ${chip()?.path ?? fullLabel()}`
          }
          testID={isThread() ? "composer-context-chip-thread" : "composer-context-chip-file"}
          onPress={activateChip}
          class="flex-row items-center gap-1 rounded-sm hover:opacity-85 active:opacity-75"
        >
          <UiIcon
            name={isThread() ? "messageSquare" : "fileCode"}
            class="size-3 shrink-0 tint-muted-foreground"
          />
          <Text
            class="max-w-44 truncate text-xs font-medium text-foreground"
            testID="composer-context-chip-label"
          >
            {displayLabel()}
          </Text>
        </HoverView>
        <HoverView
          role="button"
          focusable
          accessibilityLabel={
            isThread()
              ? `Remove thread reference ${fullLabel()}`
              : `Remove file reference ${fullLabel()}`
          }
          testID="composer-context-chip-remove"
          onPress={removeChip}
          class="ml-0.5 items-center justify-center rounded-sm p-0.5 text-muted-foreground hover:bg-accent/80 hover:text-foreground"
        >
          <UiIcon name="x" class="size-2.5 shrink-0 tint-muted-foreground" />
        </HoverView>
      </View>
    );
  };

  const keyPlugin = new RichEditorPlugin("composerKeys");
  keyPlugin.capturing = true;
  keyPlugin.captureKeys(["Enter", "ArrowUp", "ArrowDown", "Tab", "Escape"], (key) => {
    if (disposed || rowIme.isComposing() || untracked(() => props.imeComposing())) {
      return false;
    }
    if (key === "Enter") {
      if (untracked(() => props.stashMenuOpen())) {
        const idx = untracked(() => props.activeStashIndex());
        if (idx >= 0) void props.restoreStashedDraft(idx);
        return true;
      }
      if (untracked(() => props.mentionMenuOpen())) {
        props.acceptMention();
        return true;
      }
      props.submitFromKeyboard(rowKey);
      return true;
    }
    if (key === "ArrowUp") {
      if (untracked(() => props.stashMenuOpen())) {
        props.moveStashHighlight(-1);
        return true;
      }
      if (untracked(() => props.mentionMenuOpen())) {
        props.moveMention(-1);
        return true;
      }
      if (untracked(() => props.historyUpArmed())) {
        return props.navigateHistory("up");
      }
      return false;
    }
    if (key === "ArrowDown") {
      if (untracked(() => props.stashMenuOpen())) {
        props.moveStashHighlight(1);
        return true;
      }
      if (untracked(() => props.mentionMenuOpen())) {
        props.moveMention(1);
        return true;
      }
      if (untracked(() => props.historyDownArmed())) {
        return props.navigateHistory("down");
      }
      return false;
    }
    if (key === "Tab") {
      if (untracked(() => props.mentionMenuOpen())) {
        props.acceptMention();
        return true;
      }
      return false;
    }
    if (key === "Escape") {
      if (untracked(() => props.stashMenuOpen())) {
        props.closeStashPanel(true);
        return true;
      }
      if (untracked(() => props.mentionMenuOpen())) {
        props.dismissCompletion();
        return true;
      }
      return false;
    }
    return false;
  });

  const rowEditor = createRichEditor({
    extensions: createComposerExtensions({
      renderCitationNodeView,
      renderContextChipNodeView,
    }),
    plugins: [keyPlugin, richKeymap({ "Shift-Enter": command("splitBlock") })],
    doc: deserializeDraftToComposerDoc(latestRowDraft),
  });

  const syncFromEditor = () => {
    if (disposed || rowEnvId === null || rowThreadId === null) return;
    const doc = rowEditor.getJSON();
    const value = serializeComposerDocToDraft(doc);
    if (value === latestRowDraft) return;
    const sel = rowEditor.selection;
    const headPos = typeof sel.head === "number" ? sel.head : getComposerDocEndPos(doc);
    const cursorOffset = selectionPosToTextOffset(doc, headPos);
    const afterChip = isPosImmediatelyAfterContextChip(doc, headPos);
    latestRowDraft = value;
    if (value.length > 0) {
      props.onUserInputActivity?.(rowEnvId, rowThreadId);
    }
    batch(() => {
      if (props.currentComposerKey() === rowKey) {
        if (untracked(() => props.stashPanelOpen())) {
          props.stashPanelOpen.set(false);
          getComposerSnapshot(props.registry, rowKey).stashPanelOpen = false;
        }
        props.dismissedCompletionKey.set(null);
        if (untracked(() => props.historyIndex()) !== -1) {
          props.resetHistoryNavigation();
        }
        props.cursorAfterContextChip.set(afterChip);
        props.composerSelection.set({ start: cursorOffset, end: cursorOffset });
        props.draft.set(value);
        props.draftKey.set(rowKey);
      }
      if (!rowIme.isComposing()) {
        void props.registry
          .setDraft(rowEnvId, rowThreadId, value, { debounce: true, notifySync: false })
          .catch((persistError) => {
            if (props.currentComposerKey() === rowKey) {
              props.error.set(describeError(persistError));
            }
          });
      }
    });
  };

  const applyRowSelection = (range: SelectionRange | null) => {
    if (disposed || range === null) return;
    const doc = rowEditor.getJSON();
    const currentText =
      props.currentComposerKey() === rowKey ? untracked(() => props.draft()) : latestRowDraft;
    const clamped = clampSelectionRange(range, currentText.length);
    if (props.currentComposerKey() === rowKey) {
      props.composerSelection.set(clamped);
    }
    const anchor = textOffsetToSelectionPos(doc, clamped.start);
    const head = textOffsetToSelectionPos(doc, clamped.end);
    rowEditor.run(setTextSelection(anchor, head));
  };

  const setRowDraftContent = (value: string) => {
    if (disposed) return;
    if (value === latestRowDraft) return;
    latestRowDraft = value;
    rowEditor.setContent(deserializeDraftToComposerDoc(value));
  };

  const rowHandle: ComposerEditorHandle = {
    focus: () => {
      if (!disposed) {
        rowEditorRef?.focus();
        rowEditor.focus();
      }
    },
    blur: () => {
      if (!disposed) {
        rowEditorRef?.blur();
        rowEditor.blur();
      }
    },
    setSelection: (start, end) => {
      applyRowSelection({ start, end });
    },
    commitComposition: () => {
      // NSH RichEditor manages IME commit state natively; clear local tracker.
      rowIme.reset();
      if (props.currentComposerKey() === rowKey) props.imeComposing.set(false);
    },
    insertCitation: (citation, options) => {
      if (disposed || rowEnvId === null || rowThreadId === null) return;
      const beforeDoc = rowEditor.getJSON();
      const selFrom =
        typeof rowEditor.selection.from === "number"
          ? rowEditor.selection.from
          : getComposerDocEndPos(beforeDoc);
      const needsLeadingSpace = shouldInsertLeadingSpaceBeforeCitation(beforeDoc, selFrom);
      const insertedPos = selFrom + (needsLeadingSpace ? 1 : 0);
      const nodes: RichNodeJSON[] = [];
      if (needsLeadingSpace) nodes.push({ type: "text", text: " " });
      nodes.push(createAssistantCitationNode(citation));
      nodes.push({ type: "text", text: " " });
      rowEditor.insertContent(nodes);
      syncFromEditor();

      if (options?.openComment === true) {
        const liveCitation = citation;
        props.inlineCitationEditor.set({
          contextKey: rowKey,
          citation: liveCitation,
          anchorBounds: options.sourceBounds ?? null,
          removeOnCancel: true,
          updateAttributes: (attrs) => {
            if (disposed) return;
            const nextComment =
              typeof attrs.comment === "string" && attrs.comment.trim() !== ""
                ? attrs.comment.trim()
                : null;
            rowEditor.run(setNodeAttribute(insertedPos, "comment", nextComment));
            queueMicrotask(() => syncFromEditor());
          },
          deleteNode: () => {
            if (disposed) return;
            rowEditor.run(deleteRange({ from: insertedPos, to: insertedPos + 1 }));
            queueMicrotask(() => {
              syncFromEditor();
              rowEditor.focus();
            });
          },
        });
      } else {
        rowEditor.focus();
        rowEditorRef?.focus();
      }
    },
    replaceRangeWithContextChip: (rangeStart, rangeEnd, chip, trailingSpace = true) => {
      if (disposed || rowEnvId === null || rowThreadId === null) return false;
      const doc = rowEditor.getJSON();
      const wireText = serializeComposerDocToWireText(doc);
      const from = textOffsetToSelectionPos(doc, rangeStart);
      const hasNextSpace = trailingSpace && wireText[rangeEnd] === " ";
      const to = textOffsetToSelectionPos(doc, hasNextSpace ? rangeEnd + 1 : rangeEnd);
      const nodes: RichNodeJSON[] = [createContextChipNode(chip)];
      if (trailingSpace) {
        nodes.push({ type: "text", text: " " });
      }
      let ok = rowEditor.run(insertContentAt({ from, to }, nodes, { updateSelection: true }));
      if (!ok) {
        const deleted = rowEditor.run(deleteRange({ from, to }));
        rowEditor.run(setTextSelection(from, from));
        ok = deleted && rowEditor.insertContent(nodes);
      }
      if (!ok) return false;
      syncFromEditor();
      const nextDoc = rowEditor.getJSON();
      const headPos =
        typeof rowEditor.selection.head === "number"
          ? rowEditor.selection.head
          : getComposerDocEndPos(nextDoc);
      const cursorOffset = selectionPosToTextOffset(nextDoc, headPos);
      if (props.currentComposerKey() === rowKey) {
        batch(() => {
          props.cursorAfterContextChip.set(isPosImmediatelyAfterContextChip(nextDoc, headPos));
          props.composerSelection.set({ start: cursorOffset, end: cursorOffset });
        });
        persistComposerSelection(props.registry, rowKey, {
          start: cursorOffset,
          end: cursorOffset,
        });
      }
      rowEditor.focus();
      rowEditorRef?.focus();
      return true;
    },
  };

  props.bindings.registerHandle(rowKey, rowHandle, applyRowSelection, setRowDraftContent);
  props.onVimHandle?.({
    focus: () => rowHandle.focus(),
    blur: () => rowHandle.blur(),
    hasActiveMenu: () =>
      untracked(
        () =>
          props.mentionMenuOpen() ||
          props.stashMenuOpen() ||
          props.inlineCitationEditor() !== null ||
          props.editingQueuedRunId() !== null ||
          props.activeImagePreview() !== null,
      ),
    isComposing: () => untracked(() => props.imeComposing()),
  });

  queueMicrotask(() => {
    if (disposed) return;
    if (rowSnapshot !== null) {
      if (rowSnapshot.selection !== null) {
        applyRowSelection(rowSnapshot.selection);
      }
      if (pendingRestoreFocus && props.currentComposerKey() === rowKey) {
        pendingRestoreFocus = false;
        rowHandle.focus();
      }
    }
    selectionReady = true;
  });

  cleanup(() => {
    disposed = true;
    rowIme.reset();
    keyPlugin.dispose();
    rowEditor.dispose();
    props.bindings.unregisterHandle(rowKey, rowHandle);
    if (rowEnvId !== null && rowThreadId !== null) {
      void props.registry.flushDrafts().catch(() => undefined);
    }
  });

  return (
    <RichEditor
      ref={(el) => {
        rowEditorRef = el;
      }}
      editor={rowEditor}
      placeholder={props.placeholder()}
      showOnlyCurrent={false}
      autoCorrect={false}
      autoCapitalize="sentences"
      pasteMaxSize={MAX_ATTACHMENT_BYTES}
      onFocus={() => {
        if (disposed) return;
        props.onEditorFocus?.(rowHandle);
        if (rowSnapshot !== null) rowSnapshot.focused = true;
        if (props.currentComposerKey() === rowKey) {
          props.composerFocusWithin.set(true);
          props.editorFocused.set(true);
        }
      }}
      onBlur={() => {
        if (!disposed && props.bindings.isCurrentHandle(rowHandle)) props.onEditorFocus?.(null);
        if (!disposed && rowSnapshot !== null && props.currentComposerKey() === rowKey) {
          rowSnapshot.focused = false;
        }
        if (props.currentComposerKey() === rowKey) {
          batch(() => {
            props.composerFocusWithin.set(false);
            props.editorFocused.set(false);
          });
        }
        if (rowEnvId !== null && rowThreadId !== null) {
          void props.registry.flushDrafts().catch((persistError) => {
            if (!disposed && props.currentComposerKey() === rowKey) {
              props.error.set(describeError(persistError));
            }
          });
        }
      }}
      onChange={() => {
        syncFromEditor();
      }}
      onSelectionChange={({ selection }) => {
        if (disposed || rowSnapshot === null || !selectionReady) return;
        const doc = rowEditor.getJSON();
        const start = selectionPosToTextOffset(doc, selection.from);
        const end = selectionPosToTextOffset(doc, selection.to);
        if (
          !rowSnapshot.selectionLoaded &&
          !rowSnapshot.selectionDirty &&
          start === 0 &&
          end === 0
        ) {
          return;
        }
        if (props.currentComposerKey() === rowKey) {
          batch(() => {
            props.cursorAfterContextChip.set(
              selection.from === selection.to &&
                isPosImmediatelyAfterContextChip(doc, selection.to),
            );
            props.composerSelection.set({ start, end });
          });
        }
        persistComposerSelection(props.registry, rowKey, { start, end });
      }}
      onCompositionChange={({ composing }) => {
        if (disposed) return;
        const { ended } = rowIme.update({ composing, text: "" });
        if (composing && rowEnvId !== null && rowThreadId !== null) {
          props.onUserInputActivity?.(rowEnvId, rowThreadId);
        }
        if (props.currentComposerKey() === rowKey) {
          props.imeComposing.set(rowIme.isComposing());
        }
        if (ended && rowEnvId !== null && rowThreadId !== null) {
          syncFromEditor();
          void props.registry
            .setDraft(rowEnvId, rowThreadId, latestRowDraft, {
              debounce: true,
              notifySync: false,
            })
            .catch((persistError) => {
              if (props.currentComposerKey() === rowKey) {
                props.error.set(describeError(persistError));
              }
            });
        }
      }}
      onPasteFiles={({ paste }) => {
        if (disposed) return;
        const normalized = normalizeRichEditorPasteFiles(paste);
        if (
          normalized.files.length === 0 &&
          normalized.errors.length === 0 &&
          normalized.uris.length === 0
        ) {
          return;
        }
        const originKey = rowKey !== "__none__" ? rowKey : props.currentComposerKey();
        if (originKey === null || originKey === "__none__") return;
        const envId = rowEnvId ?? props.registry.activeEnvironmentId();
        void props.handleNormalizedAttachmentEvent(originKey, envId, normalized);
      }}
      classes={{
        root: "w-full bg-transparent text-sm leading-relaxed text-foreground focus:outline-none",
        content: "min-h-10 p-0",
        placeholder: "text-sm text-muted-foreground",
        nodes: {
          paragraph: "m-0 text-sm leading-relaxed text-foreground",
        },
      }}
      style={{ minHeight: 40, maxHeight: 160 }}
      testID="composer-input"
    />
  );
}
