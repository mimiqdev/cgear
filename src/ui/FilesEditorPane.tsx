// File viewer/editor pane for FilesTab: header toolbar, draft status, quote strip,
// save status, external-edit conflict alert/diff, format previews and source Editor.

import { Scroll, Text, View } from "nsh";
import { Button as BaseButton, DiffView, Editor, Input as BaseInput } from "nsh/base";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Input,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type { FilesEditorController } from "./filesEditorController";
import {
  previewCategoryIconName,
  previewCategoryLabel,
  previewModeLabel,
} from "./filesPreviewMode";
import { FilesPreviewViews } from "./FilesPreviewViews";
import { activeThemeStyle, cgearChamferStyle } from "./cgearTheme";
import { UiIcon, UiIconButton } from "./icons";
import { COMPACT_TABS_LIST_CLASS, COMPACT_TABS_TRIGGER_CLASS, UiButton } from "./primitives";

export interface FilesEditorPaneProps {
  editor: FilesEditorController;
}

export function FilesEditorPane(props: FilesEditorPaneProps) {
  const { editor } = props;

  return (
    <View class="flex-1 min-h-0 flex-col bg-background">
      <View class="shrink-0 min-h-10 flex-row flex-wrap items-center gap-1.5 border-b border-border/60 bg-background px-3 py-1.5">
        <If when={editor.openedFile() !== null}>
          <UiIcon
            name={previewCategoryIconName(editor.openedFile()?.path ?? "", editor.openedFile()?.binary)}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <Text class="flex-1 min-w-0 truncate text-xs font-mono font-medium text-foreground">
            {editor.openedFile()?.path}
          </Text>
          <If when={editor.hasMultiplePreviewModes() && editor.currentPreviewResolution() !== null}>
            <Tabs
              value={editor.activePreviewMode()}
              onValueChange={({ value }) => editor.handlePreviewModeChange(value)}
            >
              <TabsList
                accessibilityLabel="File preview mode"
                testID="files-preview-mode-toggle"
                style={cgearChamferStyle(activeThemeStyle(), 5)}
                class={
                  activeThemeStyle() === "cgear"
                    ? `${COMPACT_TABS_LIST_CLASS.replace("rounded-md", "rounded-none")} shrink-0`
                    : `${COMPACT_TABS_LIST_CLASS} shrink-0`
                }
              >
                <Each
                  of={editor.currentPreviewResolution()!.modes}
                  key={(mode) => `mode-${mode}`}
                >
                  {(mode) => (
                    <TabsTrigger
                      value={mode()}
                      label={previewModeLabel(mode())}
                      accessibilityLabel={`Switch to ${previewModeLabel(mode())} view`}
                      testID={`files-preview-mode-${mode()}`}
                      style={cgearChamferStyle(activeThemeStyle(), 4)}
                      class={
                        activeThemeStyle() === "cgear"
                          ? `${COMPACT_TABS_TRIGGER_CLASS.replace("rounded-[5px]", "rounded-none")} gap-1`
                          : `${COMPACT_TABS_TRIGGER_CLASS} gap-1`
                      }
                    />
                  )}
                </Each>
              </TabsList>
            </Tabs>
          </If>
          <If when={editor.currentPreviewResolution()?.category === "binary"}>
            <Text class="shrink-0 font-mono text-[11px] text-muted-foreground/80">
              {previewCategoryLabel("binary", editor.openedFile()?.path)}
            </Text>
          </If>
          <If when={editor.openedFile()?.truncated === true && !editor.openedFile()?.binary}>
            <Text class="shrink-0 text-[11px] text-muted-foreground/80">read-only</Text>
          </If>
          <If when={editor.draftDirty()}>
            <View class="shrink-0 flex-row items-center gap-1">
              <View class="size-1.5 shrink-0 rounded-full bg-amber-500" />
              <Text class="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                modified
              </Text>
            </View>
          </If>
          <Tooltip
            trigger={
              <UiIconButton
                icon="copy"
                size="xs"
                accessibilityLabel="Copy file path"
                onPress={() => void editor.copyOpenedFilePath()}
                testID="files-copy-path"
              />
            }
          >
            <TooltipContent text="Copy path" />
          </Tooltip>
          <If
            when={
              editor.canDownloadRawFile() &&
              editor.currentPreviewResolution()?.category !== "text"
            }
          >
            <Tooltip
              trigger={
                <UiIconButton
                  icon="download"
                  size="xs"
                  accessibilityLabel="Open or download raw file"
                  onPress={() => {
                    const path = editor.openedFile()?.path;
                    if (path) void editor.openOrDownloadRawFile(path);
                  }}
                  testID="files-open-raw"
                />
              }
            >
              <TooltipContent text="Open / Download raw" />
            </Tooltip>
          </If>
          <If when={editor.openedFile()?.binary !== true && !editor.isPureBinaryPreview()}>
            <Tooltip
              trigger={
                <UiIconButton
                  icon="messageSquare"
                  size="xs"
                  active={editor.quoteOpen()}
                  disabled={editor.quoting()}
                  accessibilityLabel="Quote file excerpt to chat"
                  onPress={editor.handleQuoteButton}
                  testID="files-quote-to-chat"
                />
              }
            >
              <TooltipContent text="Quote to composer" />
            </Tooltip>
          </If>
          <If when={editor.openedFile()?.binary !== true && !editor.isPureBinaryPreview()}>
            <UiButton
              size="xs"
              variant="primary"
              label={editor.saving() ? "Saving…" : "Save"}
              disabled={!editor.canSave()}
              busy={editor.saving()}
              onPress={() => void editor.save()}
              testID="files-save"
            />
          </If>
        </If>
        <If when={editor.openedFile() === null}>
          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <If when={editor.fileLoading()}>
              <Spinner class="size-3.5 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Opening file…</Text>
            </If>
            <If when={!editor.fileLoading()}>
              <UiIcon name="fileText" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="text-xs font-medium text-foreground">File preview</Text>
            </If>
          </View>
        </If>
        <Tooltip
          trigger={
            <UiIconButton
              icon="x"
              size="xs"
              accessibilityLabel="Close file preview"
              disabled={editor.saving()}
              onPress={() => editor.closeFile()}
              testID="files-close"
            />
          }
        >
          <TooltipContent text="Close (Esc)" />
        </Tooltip>
      </View>

      <View class="flex-1 min-h-0 flex-col gap-1.5 p-3">
        <If when={editor.fileError() !== null}>
          <Alert
            variant="destructive"
            testID="files-file-error"
            class="grid-cols-[1rem_1fr] gap-x-3 py-1.5"
          >
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={editor.fileError()} />
          </Alert>
        </If>

        <If when={editor.closeConfirmOpen()}>
          <View
            testID="files-close-confirm"
            role="alert"
            onKeyDown={(event) => {
              if (event.key === "Escape") editor.cancelClose();
            }}
            class="shrink-0 flex-row flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2"
          >
            <Text
              testID="files-close-confirm-message"
              role="status"
              class="min-w-0 flex-1 text-xs text-amber-800 dark:text-amber-200"
            >
              You have unsaved changes. Save, discard, or keep editing?
            </Text>
            <View class="shrink-0 flex-row flex-wrap items-center gap-1.5">
              <If when={editor.canSave()}>
                <UiButton
                  size="xs"
                  variant="primary"
                  label={editor.saving() ? "Saving…" : "Save & close"}
                  disabled={editor.saving()}
                  busy={editor.saving()}
                  onPress={() => void editor.saveAndClose()}
                  testID="files-close-save"
                />
              </If>
              <UiButton
                size="xs"
                variant="danger"
                label="Discard & close"
                disabled={editor.saving()}
                onPress={editor.discardDraftAndClose}
                testID="files-close-discard"
              />
              <UiButton
                size="xs"
                variant="secondary"
                label="Keep editing"
                disabled={editor.saving()}
                onPress={editor.cancelClose}
                testID="files-close-cancel"
              />
            </View>
          </View>
        </If>

        <If when={editor.openedFile() !== null}>

        <If when={editor.draftRestored() || editor.draftDirty()}>
          <View
            testID="files-draft-status"
            class="flex-row items-center gap-1.5 rounded-md border border-border/60 bg-muted/30 px-2 py-1"
          >
            <Text
              testID="files-draft-restored"
              class="flex-1 text-[11px] text-muted-foreground"
            >
              {editor.draftRestored() ? "Restored unsaved draft" : "Unsaved draft"}
            </Text>
            <UiButton
              size="xs"
              variant="danger"
              label="Discard draft"
              onPress={editor.discardDraft}
              testID="files-discard-draft"
            />
          </View>
        </If>

        <If when={editor.quoteOpen() && editor.openedFile()?.binary !== true}>
          <View
            testID="files-quote-strip"
            class="gap-1.5 rounded-md border border-border/60 bg-muted/30 p-2"
          >
            <View class="flex-row items-center gap-1.5">
              <Text class="text-[11px] text-muted-foreground">Lines</Text>
              <Input
                value={editor.quoteStartLine()}
                onChange={({ value }) => {
                  editor.quoteStartLine.set(value);
                  editor.recordQuoteState();
                }}
                placeholder="Start"
                accessibilityLabel="Start line"
                testID="files-quote-start"
                class="h-6 w-14 px-1.5 font-mono text-xs"
              />
              <Text class="text-[11px] text-muted-foreground">–</Text>
              <Input
                value={editor.quoteEndLine()}
                onChange={({ value }) => {
                  editor.quoteEndLine.set(value);
                  editor.recordQuoteState();
                }}
                placeholder="End"
                accessibilityLabel="End line"
                testID="files-quote-end"
                class="h-6 w-14 px-1.5 font-mono text-xs"
              />
              <View class="flex-1" />
              <UiIconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close quote strip"
                onPress={editor.closeQuoteStrip}
              />
            </View>
            <View class="flex-row items-center gap-1.5">
              <BaseInput
                ref={(el) => {
                  editor.setQuoteNoteInputRef(el);
                }}
                value={editor.quoteNote()}
                onChange={({ value }) => {
                  editor.quoteNote.set(value);
                  editor.recordQuoteState();
                }}
                onSubmit={editor.insertQuoteRange}
                placeholder="Optional note…"
                accessibilityLabel="Quote note"
                testID="files-quote-note"
                submitBehavior="submit"
                class="h-6 flex-1 min-w-0 rounded border border-input bg-background px-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-1 focus:ring-ring"
              />
              <UiButton
                size="xs"
                variant="secondary"
                label={editor.quoting() ? "Inserting…" : "Insert into composer"}
                disabled={editor.quoting()}
                onPress={editor.insertQuoteRange}
                testID="files-quote-insert"
              />
            </View>
          </View>
        </If>

        <If when={editor.saveError() !== null}>
          <Alert variant="destructive" class="grid-cols-[1rem_1fr] gap-x-3 py-1.5">
            <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description={editor.saveError()} />
          </Alert>
        </If>

        <If when={editor.saveStatus() !== null}>
          <Text class="text-xs text-emerald-700 dark:text-emerald-300">
            {editor.saveStatus()}
          </Text>
        </If>

        <If when={editor.conflict() !== null}>
          <View
            class="min-h-0 flex-col"
            classList={{
              "flex-1": editor.conflictDiffActive(),
              "shrink-0": !editor.conflictDiffActive(),
            }}
          >
            <Scroll
              class="min-h-0"
              smoothWheel
              classList={{
                "flex-1": editor.conflictDiffActive(),
              }}
              style={editor.conflictDiffActive() ? undefined : { maxHeight: 240 }}
            >
              <Alert
                testID="files-conflict"
                class="grid-cols-[1rem_1fr] gap-x-3 gap-1.5 border-amber-500/30 bg-amber-500/10 py-2"
              >
                <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertTitle
                  title="External edit conflict"
                  class="text-xs text-amber-800 dark:text-amber-200"
                />
                <AlertDescription
                  description={
                    editor.conflict()?.missing
                      ? "File deleted on disk. Your draft is still here."
                      : "This file changed on disk after it was opened. Your save was not written."
                  }
                  class="text-xs text-amber-800/90 dark:text-amber-200/90"
                />
                <View class="gap-1 pt-1">
                  <Text class="text-[11px] font-medium text-amber-800 dark:text-amber-200">
                    Disk content
                  </Text>
                  <Scroll
                    style={{ maxHeight: 72 }}
                    contentClass="rounded-md border border-border/60 bg-background p-1.5"
                  >
                    <Text class="text-xs font-mono select-text text-foreground">
                      {editor.openConflictContent() ?? "(disk content unavailable)"}
                    </Text>
                  </Scroll>
                </View>
                <If when={!editor.conflictDiscardConfirm()}>
                  <View class="flex-row flex-wrap items-center gap-1.5 pt-1">
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label={
                        editor.openConflictContent() === null
                          ? "Differences unavailable"
                          : editor.conflictDiffOpen()
                            ? "Hide differences"
                            : "Show differences"
                      }
                      accessibilityLabel={
                        editor.openConflictContent() === null
                          ? "Disk content unavailable for comparison"
                          : editor.conflictDiffOpen()
                            ? "Hide draft and disk differences"
                            : "Show differences between draft and disk"
                      }
                      disabled={editor.openConflictContent() === null}
                      onPress={() => editor.conflictDiffOpen.update((open) => !open)}
                      testID="files-conflict-diff-toggle"
                    />
                    <UiButton
                      size="xs"
                      variant="secondary"
                      label="Reload disk version"
                      disabled={editor.conflict()?.missing === true || editor.saving()}
                      onPress={editor.requestConflictDiscard}
                      testID="files-conflict-reload"
                    />
                    <UiButton
                      size="xs"
                      variant="danger"
                      label="Overwrite disk"
                      disabled={editor.saving() || editor.openConflictContent() === null}
                      onPress={() => void editor.save("overwrite")}
                      testID="files-conflict-overwrite"
                    />
                    <If when={editor.conflict()?.missing === true}>
                      <UiButton
                        size="xs"
                        variant="primary"
                        label="Recreate file"
                        disabled={editor.saving() || editor.fileLoading()}
                        onPress={() => void editor.save("recreate")}
                        testID="files-conflict-recreate"
                      />
                    </If>
                  </View>
                </If>
                <If when={editor.conflictDiscardConfirm()}>
                  <View
                    testID="files-conflict-discard-confirm"
                    role="alert"
                    onKeyDown={(event) => {
                      if (event.key === "Escape") editor.cancelConflictDiscard();
                    }}
                    class="mt-1 gap-1.5 rounded-md border border-red-500/30 bg-red-500/10 p-2"
                  >
                    <Text
                      testID="files-conflict-discard-message"
                      role="status"
                      class="text-xs text-red-700 dark:text-red-300"
                    >
                      Discard your local draft and load the disk version? This cannot be undone.
                    </Text>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <UiButton
                        size="xs"
                        variant="danger"
                        label="Discard draft and load disk"
                        disabled={editor.saving() || editor.fileLoading()}
                        onPress={editor.confirmConflictDiscard}
                        testID="files-conflict-reload-confirm"
                      />
                      <BaseButton
                        ref={(el) => {
                          editor.setConflictReloadCancelRef(el ?? null);
                        }}
                        onPress={editor.cancelConflictDiscard}
                        accessibilityLabel="Keep draft and cancel reloading disk"
                        testID="files-conflict-reload-cancel"
                        class="h-6 flex-row items-center justify-center rounded-md border border-border/70 bg-background px-2 text-xs font-medium text-foreground transition hover:bg-accent/80 active:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <Text class="text-xs">Keep draft</Text>
                      </BaseButton>
                    </View>
                  </View>
                </If>
                <If when={editor.conflictDiffOpen() && editor.conflictDiff() !== null}>
                  <View
                    testID="files-conflict-diff"
                    role="region"
                    accessibilityLabel="Draft and disk differences"
                    class="mt-1 gap-1 rounded-md border border-border/60 bg-background p-1.5"
                  >
                    <View class="flex-row items-center justify-between gap-2 px-1">
                      <Text class="text-[11px] font-medium text-foreground">
                        Disk vs draft
                      </Text>
                      <Text
                        testID="files-conflict-diff-summary"
                        class="text-[11px] text-muted-foreground"
                      >
                        {editor.conflictDiffSummary()}
                      </Text>
                    </View>
                    <DiffView
                      oldValue={editor.openConflictContent() ?? ""}
                      newValue={editor.editorValue()}
                      language={editor.openedFile()?.path ?? null}
                      layout="unified"
                      fontSize={11}
                      lineHeight={18}
                      style={{ height: 160 }}
                      class="w-full rounded border border-border/50"
                    />
                    <If when={editor.conflictDiff()?.truncated === true}>
                      <Text
                        testID="files-conflict-diff-truncated"
                        class="px-1 text-[10px] text-muted-foreground/70"
                      >
                        {editor.conflictDiff()?.tooLarge === true
                          ? "Line comparison is limited for this file. Use the disk content above or reload to inspect it."
                          : "Diff preview limited. Only the first differing section is shown."}
                      </Text>
                    </If>
                  </View>
                </If>
              </Alert>
            </Scroll>
          </View>
        </If>

        <FilesPreviewViews editor={editor} />

        <If when={editor.openedFile()?.truncated === true && !editor.openedFile()?.binary}>
          <Alert testID="files-preview-truncated" class="grid-cols-[1rem_1fr] gap-x-3 py-1.5">
            <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
            <AlertDescription description="First 1 MiB only. This preview is read-only." />
          </Alert>
        </If>

        <If when={editor.openedFile()?.binary !== true && editor.activePreviewMode() === "source"}>
          <Editor
            ref={(el) => {
              editor.setEditorRef(el);
            }}
            value={editor.editorValue()}
            language={editor.openedFile()?.path ?? null}
            readOnly={editor.fileLoading() || editor.openedFile()?.truncated === true}
            lineNumbers
            folding
            activeLine
            indentGuides
            fontSize={12}
            lineHeight={18}
            onChange={({ value }) => editor.handleEditorChange(value)}
            onSelectionChange={({ selections }) => editor.handleEditorSelections(selections)}
            onFocus={() => editor.setEditorFocused(true)}
            onBlur={() => {
              editor.setEditorFocused(false);
              editor.scheduleFloatingSelectionClear();
            }}
            accessibilityLabel={editor.editorLabel()}
            testID="files-editor"
            class="flex-1 min-h-0 w-full rounded-md border border-border/60 bg-background"
          />
        </If>
      </If>
      </View>
    </View>
  );
}
