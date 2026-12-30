// Non-source file previews for FilesTab (image/SVG, audio, video, PDF, binary card,
// markdown preview and CSV/TSV table preview), backed by FilesEditorController.

import { Image, Scroll, Text, untracked, View, WebView } from "nsh";
import { DataTable } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  ButtonGroup,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
} from "nsh-shadcn";

import {
  buildAudioPlayerHtml,
  buildHtmlDataUri,
  buildVideoPlayerHtml,
  clampPreviewZoom,
  DELIMITED_TABLE_CLASSES,
  IMAGE_PREVIEW_MAX_ZOOM,
  IMAGE_PREVIEW_MIN_ZOOM,
} from "./AttachmentPreviewDialog";
import { copyTextToClipboard } from "./commandPaletteLogic";
import {
  CHECKER_BG_SVG,
  MAX_FILES_TABLE_ROWS,
  type FilesEditorController,
} from "./filesEditorController";
import {
  fileBaseName,
  fileExtension,
  mimeTypeForPreviewPath,
  previewCategoryIconName,
} from "./filesPreviewMode";
import { formatByteLength } from "./filesSearch";
import { activeThemeStyle, cgearChamferStyle } from "./cgearTheme";
import { UiIcon, UiIconButton } from "./icons";
import { TimelineMarkdown } from "./MarkdownExtensions";
import { UiButton } from "./primitives";

export interface FilesPreviewViewsProps {
  editor: FilesEditorController;
}

export function FilesPreviewViews(props: FilesPreviewViewsProps) {
  const { editor } = props;

  return (
    <>
      {/* IMAGE / SVG PREVIEW */}
      <If
        when={
          (editor.currentPreviewResolution()?.category === "image" ||
            editor.currentPreviewResolution()?.category === "svg") &&
          editor.activePreviewMode() === "preview"
        }
      >
        <View
          testID="files-image-preview"
          class="flex-1 min-h-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
        >
          <View class="shrink-0 flex-row flex-wrap items-center justify-between gap-1.5 border-b border-border/50 bg-muted/30 px-2 py-1">
            <ButtonGroup
              accessibilityLabel="Image zoom controls"
              style={cgearChamferStyle(activeThemeStyle(), 5)}
              class={activeThemeStyle() === "cgear" ? "rounded-none" : undefined}
            >
              <UiIconButton
                icon="minus"
                size="xs"
                accessibilityLabel="Zoom out"
                disabled={editor.imageUnavailable() || editor.imageZoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                onPress={() => editor.applyImageZoom("out")}
                testID="files-image-zoom-out"
              />
              <Badge
                variant="secondary"
                label={editor.imageZoomLabel()}
                testID="files-image-zoom-level"
                class="h-6 min-w-12 justify-center px-2 font-mono text-[11px] tabular-nums"
              />
              <UiIconButton
                icon="plus"
                size="xs"
                accessibilityLabel="Zoom in"
                disabled={editor.imageUnavailable() || editor.imageZoom() >= IMAGE_PREVIEW_MAX_ZOOM}
                onPress={() => editor.applyImageZoom("in")}
                testID="files-image-zoom-in"
              />
              <UiButton
                variant="ghost"
                size="xs"
                label="Reset"
                accessibilityLabel="Reset zoom"
                disabled={editor.imageUnavailable() || editor.imageZoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                onPress={() => editor.applyImageZoom("reset")}
                testID="files-image-zoom-reset"
                class="px-1.5 text-[11px]"
              />
            </ButtonGroup>

            <View class="flex-row items-center gap-1.5">
              <ButtonGroup
                accessibilityLabel="Image background tone"
                style={cgearChamferStyle(activeThemeStyle(), 5)}
                class={activeThemeStyle() === "cgear" ? "rounded-none" : undefined}
              >
                <UiButton
                  variant={editor.imageBgTone() === "checker" ? "secondary" : "ghost"}
                  selected={editor.imageBgTone() === "checker"}
                  size="xs"
                  chamferPx={activeThemeStyle() === "cgear" ? 4 : undefined}
                  label="Checker"
                  accessibilityLabel="Checker background"
                  onPress={() => editor.imageBgTone.set("checker")}
                  testID="files-image-bg-checker"
                  class="px-1.5 text-[11px]"
                />
                <UiButton
                  variant={editor.imageBgTone() === "dark" ? "secondary" : "ghost"}
                  selected={editor.imageBgTone() === "dark"}
                  size="xs"
                  chamferPx={activeThemeStyle() === "cgear" ? 4 : undefined}
                  label="Dark"
                  accessibilityLabel="Dark background"
                  onPress={() => editor.imageBgTone.set("dark")}
                  testID="files-image-bg-dark"
                  class="px-1.5 text-[11px]"
                />
                <UiButton
                  variant={editor.imageBgTone() === "light" ? "secondary" : "ghost"}
                  selected={editor.imageBgTone() === "light"}
                  size="xs"
                  chamferPx={activeThemeStyle() === "cgear" ? 4 : undefined}
                  label="Light"
                  accessibilityLabel="Light background"
                  onPress={() => editor.imageBgTone.set("light")}
                  testID="files-image-bg-light"
                  class="px-1.5 text-[11px]"
                />
              </ButtonGroup>
              <If when={editor.canDownloadRawFile()}>
                <UiButton
                  variant="secondary"
                  size="xs"
                  label="Open raw"
                  onPress={() => {
                    const path = editor.openedFile()?.path;
                    if (path) void editor.openOrDownloadRawFile(path);
                  }}
                  testID="files-image-open-raw"
                  class="px-1.5 text-[11px]"
                  leading={<UiIcon name="download" class="size-3 shrink-0 text-current" />}
                />
              </If>
            </View>
          </View>

          <If when={editor.currentPreviewResolution()?.category === "svg" && editor.draftDirty()}>
            <View class="shrink-0 border-b border-border/50 bg-amber-500/10 px-2 py-1">
              <Text class="text-[11px] text-amber-800 dark:text-amber-200">
                Showing saved SVG. Save your edits to refresh the preview.
              </Text>
            </View>
          </If>

          <View
            class="relative flex-1 min-h-0 w-full items-center justify-center overflow-hidden"
            classList={{
              "bg-zinc-950": editor.imageBgTone() === "dark",
              "bg-white": editor.imageBgTone() === "light",
              "bg-zinc-200": editor.imageBgTone() === "checker",
            }}
            onLayout={({ bounds }) => {
              if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
              const nextW = Math.max(120, Math.round(bounds.size.width - 16));
              const nextH = Math.max(
                120,
                Math.round(bounds.size.height > 16 ? bounds.size.height - 16 : 260),
              );
              const current = untracked(() => editor.imageViewportSize());
              if (current.width !== nextW || current.height !== nextH) {
                editor.imageViewportSize.set({ width: nextW, height: nextH });
              }
            }}
          >
            <If when={editor.imageBgTone() === "checker"}>
              <Image
                src={CHECKER_BG_SVG}
                accessibilityLabel=""
                class="pointer-events-none absolute inset-0 h-full w-full object-cover"
              />
            </If>
            <If
              when={!editor.rawFileLoading()}
              else={
                <View
                  testID="files-image-loading"
                  class="flex-row items-center gap-2 p-6"
                >
                  <Spinner class="size-4 text-muted-foreground" />
                  <Text class="text-xs text-muted-foreground">Loading image…</Text>
                </View>
              }
            >
              <If
                when={!editor.imageUnavailable()}
                else={
                  <Alert
                    variant="destructive"
                    testID="files-image-error"
                    class="grid-cols-[1rem_1fr] gap-x-3 m-4 max-w-sm"
                  >
                    <UiIcon name="alertCircle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                    <AlertDescription
                      description={
                        editor.rawFileUrl() === null
                          ? "Image preview is unavailable for this connection."
                          : "Unable to load image. The file may be missing or unreadable."
                      }
                      class="text-xs"
                    />
                  </Alert>
                }
              >
                <Scroll
                  ref={(el) => {
                    editor.setImageScrollRef(el);
                  }}
                  minimumZoomScale={IMAGE_PREVIEW_MIN_ZOOM}
                  maximumZoomScale={IMAGE_PREVIEW_MAX_ZOOM}
                  zoomScale={editor.imageZoom()}
                  onScroll={({ zoomScale }) => {
                    if (Number.isFinite(zoomScale)) {
                      editor.imageZoom.set(clampPreviewZoom(zoomScale));
                    }
                  }}
                  zoomable
                  centerContent
                  style={{
                    width: editor.imageViewportSize().width,
                    height: editor.imageViewportSize().height,
                  }}
                  testID="files-image-scroll"
                >
                  <View
                    style={{
                      width: editor.imageViewportSize().width,
                      height: editor.imageViewportSize().height,
                    }}
                    class="items-center justify-center p-2"
                  >
                    <Image
                      src={editor.rawFileUrl() ?? ""}
                      accessibilityLabel={fileBaseName(editor.openedFile()?.path ?? "")}
                      onLoad={({ size }) => {
                        if (size.width > 0 && size.height > 0) {
                          editor.imageNaturalSize.set({ width: size.width, height: size.height });
                        }
                      }}
                      onError={() => editor.imageFailedUrl.set(editor.rawFileUrl())}
                      style={{
                        width: editor.imageFittedSize().width,
                        height: editor.imageFittedSize().height,
                      }}
                      class="object-contain"
                      testID="files-image-img"
                    />
                  </View>
                </Scroll>
              </If>
            </If>
          </View>
        </View>
      </If>

      {/* AUDIO PREVIEW */}
      <If when={editor.currentPreviewResolution()?.category === "audio"}>
        <View
          testID="files-audio-preview"
          class="flex-1 min-h-0 flex-col items-center justify-center gap-3 overflow-hidden rounded-md border border-border/60 bg-muted/20 p-4"
          onLayout={({ bounds }) => {
            if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
            const nextW = Math.max(200, Math.round(bounds.size.width - 32));
            const nextH = Math.max(
              160,
              Math.round(bounds.size.height > 32 ? bounds.size.height - 32 : 240),
            );
            const current = untracked(() => editor.mediaViewportSize());
            if (current.width !== nextW || current.height !== nextH) {
              editor.mediaViewportSize.set({ width: nextW, height: nextH });
            }
          }}
        >
          <If
            when={!editor.rawFileLoading()}
            else={
              <View
                testID="files-audio-loading"
                class="flex-row items-center gap-2 p-6"
              >
                <Spinner class="size-4 text-muted-foreground" />
                <Text class="text-xs text-muted-foreground">Loading audio…</Text>
              </View>
            }
          >
            <If
              when={editor.rawFileUrl() !== null}
              else={
                <Empty class="py-6">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <UiIcon name="music" class="size-5 tint-muted-foreground" />
                    </EmptyMedia>
                    <EmptyTitle title="Audio preview unavailable" />
                    <EmptyDescription description="Direct audio streaming is unavailable for this connection." />
                  </EmptyHeader>
                </Empty>
              }
            >
              <View
                class="overflow-hidden rounded-lg border border-border/70 bg-black"
                style={{ width: Math.min(editor.mediaViewportSize().width, 620), height: 180 }}
              >
                <WebView
                  testID="files-audio-webview"
                  style={{ width: Math.min(editor.mediaViewportSize().width, 620), height: 180 }}
                  incognito
                  src={buildHtmlDataUri(
                    buildAudioPlayerHtml(
                      editor.rawFileUrl()!,
                      fileBaseName(editor.openedFile()?.path ?? ""),
                      mimeTypeForPreviewPath(editor.openedFile()?.path ?? ""),
                    ),
                  )}
                />
              </View>
              <UiButton
                variant="secondary"
                size="xs"
                label="Open / Download raw"
                onPress={() => {
                  const path = editor.openedFile()?.path;
                  if (path) void editor.openOrDownloadRawFile(path);
                }}
                testID="files-audio-open-raw"
                leading={<UiIcon name="download" class="size-3 shrink-0 text-current" />}
              />
            </If>
          </If>
        </View>
      </If>

      {/* VIDEO PREVIEW */}
      <If when={editor.currentPreviewResolution()?.category === "video"}>
        <View
          testID="files-video-preview"
          class="flex-1 min-h-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
        >
          <View class="shrink-0 flex-row items-center justify-between border-b border-border/50 bg-muted/30 px-2 py-1">
            <Text class="truncate font-mono text-[11px] text-muted-foreground">
              {fileBaseName(editor.openedFile()?.path ?? "")}
            </Text>
            <If when={editor.canDownloadRawFile()}>
              <UiButton
                variant="secondary"
                size="xs"
                label="Open raw"
                onPress={() => {
                  const path = editor.openedFile()?.path;
                  if (path) void editor.openOrDownloadRawFile(path);
                }}
                testID="files-video-open-raw"
                class="px-1.5 text-[11px]"
                leading={<UiIcon name="download" class="size-3 shrink-0 text-current" />}
              />
            </If>
          </View>
          <View
            class="flex-1 min-h-0 items-center justify-center bg-black"
            onLayout={({ bounds }) => {
              if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
              const nextW = Math.max(160, Math.round(bounds.size.width));
              const nextH = Math.max(
                120,
                Math.round(bounds.size.height > 0 ? bounds.size.height : 280),
              );
              const current = untracked(() => editor.mediaViewportSize());
              if (current.width !== nextW || current.height !== nextH) {
                editor.mediaViewportSize.set({ width: nextW, height: nextH });
              }
            }}
          >
            <If
              when={!editor.rawFileLoading()}
              else={
                <View
                  testID="files-video-loading"
                  class="flex-row items-center gap-2 p-6"
                >
                  <Spinner class="size-4 text-muted-foreground" />
                  <Text class="text-xs text-muted-foreground">Loading video…</Text>
                </View>
              }
            >
              <If
                when={editor.rawFileUrl() !== null}
                else={
                  <Empty class="py-6">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <UiIcon name="film" class="size-5 tint-muted-foreground" />
                      </EmptyMedia>
                      <EmptyTitle title="Video preview unavailable" />
                      <EmptyDescription description="Direct video streaming is unavailable for this connection." />
                    </EmptyHeader>
                  </Empty>
                }
              >
                <WebView
                  testID="files-video-webview"
                  style={{
                    width: editor.mediaViewportSize().width,
                    height: editor.mediaViewportSize().height,
                  }}
                  incognito
                  src={buildHtmlDataUri(
                    buildVideoPlayerHtml(
                      editor.rawFileUrl()!,
                      fileBaseName(editor.openedFile()?.path ?? ""),
                      mimeTypeForPreviewPath(editor.openedFile()?.path ?? ""),
                    ),
                  )}
                />
              </If>
            </If>
          </View>
        </View>
      </If>

      {/* PDF PREVIEW */}
      <If when={editor.currentPreviewResolution()?.category === "pdf"}>
        <View
          testID="files-pdf-preview"
          class="flex-1 min-h-0 flex-col gap-1.5 overflow-hidden rounded-md border border-border/60 bg-background"
        >
          <View class="shrink-0 flex-row items-center justify-between border-b border-border/50 bg-muted/30 px-2 py-1">
            <Text class="truncate font-mono text-[11px] text-muted-foreground">
              {fileBaseName(editor.openedFile()?.path ?? "")}
            </Text>
            <If when={editor.canDownloadRawFile()}>
              <UiButton
                variant="secondary"
                size="xs"
                label="Open raw"
                onPress={() => {
                  const path = editor.openedFile()?.path;
                  if (path) void editor.openOrDownloadRawFile(path);
                }}
                testID="files-pdf-open-raw"
                class="px-1.5 text-[11px]"
                leading={<UiIcon name="download" class="size-3 shrink-0 text-current" />}
              />
            </If>
          </View>
          <View
            class="flex-1 min-h-0 items-center justify-center bg-muted/20"
            onLayout={({ bounds }) => {
              if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
              const nextW = Math.max(160, Math.round(bounds.size.width));
              const nextH = Math.max(
                120,
                Math.round(bounds.size.height > 0 ? bounds.size.height : 320),
              );
              const current = untracked(() => editor.mediaViewportSize());
              if (current.width !== nextW || current.height !== nextH) {
                editor.mediaViewportSize.set({ width: nextW, height: nextH });
              }
            }}
          >
            <If
              when={!editor.rawFileLoading()}
              else={
                <View
                  testID="files-pdf-loading"
                  class="flex-row items-center gap-2 p-6"
                >
                  <Spinner class="size-4 text-muted-foreground" />
                  <Text class="text-xs text-muted-foreground">Loading PDF…</Text>
                </View>
              }
            >
              <If
                when={editor.rawFileUrl() !== null}
                else={
                  <Empty class="py-6">
                    <EmptyHeader>
                      <EmptyMedia variant="icon"><UiIcon name="fileText" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                      <EmptyTitle title="PDF preview unavailable" />
                      <EmptyDescription description="Direct PDF viewing is unavailable for this connection." />
                    </EmptyHeader>
                  </Empty>
                }
              >
                <WebView
                  testID="files-pdf-webview"
                  style={{
                    width: editor.mediaViewportSize().width,
                    height: editor.mediaViewportSize().height,
                  }}
                  incognito
                  src={editor.rawFileUrl()!}
                />
              </If>
            </If>
          </View>
        </View>
      </If>

      {/* BINARY FILE CARD */}
      <If when={editor.currentPreviewResolution()?.category === "binary"}>
        <View
          testID="files-binary-card"
          class="flex-1 min-h-0 items-center justify-center rounded-md border border-border/60 bg-muted/20 p-6"
        >
          <View class="w-full max-w-sm items-center gap-3 rounded-xl border border-border/70 bg-background p-6">
            <View class="size-12 items-center justify-center rounded-xl bg-muted/60">
              <UiIcon
                name={previewCategoryIconName(editor.openedFile()?.path ?? "", true)}
                class="size-6 tint-muted-foreground"
              />
            </View>
            <View class="w-full items-center gap-1">
              <Text class="text-center text-sm font-semibold text-foreground">
                {fileBaseName(editor.openedFile()?.path ?? "")}
              </Text>
              <Text class="w-full truncate text-center font-mono text-[11px] text-muted-foreground">
                {editor.openedFile()?.path ?? ""}
              </Text>
              <View class="flex-row items-center gap-1.5 pt-1">
                <Badge
                  variant="secondary"
                  label={
                    fileExtension(editor.openedFile()?.path ?? "") !== ""
                      ? `.${fileExtension(editor.openedFile()?.path ?? "").toUpperCase()}`
                      : "BINARY"
                  }
                  class="font-mono text-[10px]"
                />
                <If when={(editor.openedFile()?.sizeBytes ?? 0) > 0}>
                  <Badge
                    variant="outline"
                    label={formatByteLength(editor.openedFile()?.sizeBytes ?? 0)}
                    class="font-mono text-[10px]"
                  />
                </If>
              </View>
            </View>
            <Text class="text-center text-xs text-muted-foreground">
              Binary file cannot be edited as text or previewed inline.
            </Text>
            <If when={editor.canDownloadRawFile()}>
              <UiButton
                variant="primary"
                size="sm"
                label="Open / Download"
                onPress={() => {
                  const path = editor.openedFile()?.path;
                  if (path) void editor.openOrDownloadRawFile(path);
                }}
                testID="files-binary-download"
                leading={<UiIcon name="download" class="size-3.5 shrink-0 text-current" />}
              />
            </If>
          </View>
        </View>
      </If>

      {/* MARKDOWN PREVIEW */}
      <If
        when={
          editor.currentPreviewResolution()?.category === "markdown" &&
          editor.activePreviewMode() === "preview" &&
          editor.openedFile()?.binary !== true
        }
      >
        <View
          testID="files-markdown-preview"
          class="flex-1 min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background"
        >
          <If when={editor.draftDirty()}>
            <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/50 bg-amber-500/10 px-2.5 py-1">
              <Text class="text-[11px] text-amber-800 dark:text-amber-200">
                Previewing unsaved edits.
              </Text>
            </View>
          </If>
          <Scroll
            class="flex-1 min-h-0"
            contentClass="p-4"
            testID="files-markdown-scroll"
          >
            <View class="mx-auto w-full max-w-3xl">
              <TimelineMarkdown
                markdown={editor.editorValue()}
                streaming={false}
                onLinkPress={editor.handleMarkdownFileLink}
                onOpenHtmlPreview={(req) => editor.markdownHtmlPreview.set(req)}
                onCopyText={copyTextToClipboard}
                resolveImageUrl={editor.resolveMarkdownImage}
                onPreviewImage={editor.openMarkdownImagePreview}
              />
            </View>
          </Scroll>
        </View>
      </If>

      {/* CSV / TSV TABLE PREVIEW */}
      <If
        when={
          editor.currentPreviewResolution()?.category === "table" &&
          editor.activePreviewMode() === "table" &&
          editor.openedFile()?.binary !== true
        }
      >
        <View
          testID="files-table-preview"
          class="flex-1 min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background"
        >
          <If when={editor.draftDirty()}>
            <View class="shrink-0 flex-row items-center gap-1.5 border-b border-border/50 bg-amber-500/10 px-2.5 py-1">
              <Text class="text-[11px] text-amber-800 dark:text-amber-200">
                Previewing unsaved edits.
              </Text>
            </View>
          </If>
          <If when={editor.delimitedTable() !== null}>
            <If
              when={
                editor.delimitedTable()!.headers.length > 0 ||
                editor.delimitedTable()!.rows.length > 0
              }
              else={
                <Empty class="py-8">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <UiIcon name="table" class="size-5 tint-muted-foreground" />
                    </EmptyMedia>
                    <EmptyTitle title="Empty table" />
                    <EmptyDescription description="No rows found in this delimited file." />
                  </EmptyHeader>
                </Empty>
              }
            >
              <View class="flex-1 min-h-0 flex-col">
                <DataTable
                  testID="files-table-scroll"
                  accessibilityLabel={
                    editor.openedFile()?.path ? `${editor.openedFile()!.path} table` : "Table preview"
                  }
                  columns={editor.delimitedDataTable()?.columns ?? []}
                  data={editor.delimitedDataTable()?.data ?? []}
                  sort={editor.tableSort()}
                  onSortChange={({ sort }) => editor.tableSort.set(sort)}
                  rowHeader
                  stripe
                  resizableColumns
                  cellSelectable
                  cellRangeSelectable
                  fontSize={12}
                  rowHeight={26}
                  headerHeight={28}
                  classes={DELIMITED_TABLE_CLASSES}
                  class="flex-1 min-h-0 w-full"
                />
                <If when={editor.delimitedTable()!.truncated}>
                  <Text
                    testID="files-table-truncated"
                    class="shrink-0 border-t border-border/50 px-3 py-1.5 text-xs text-muted-foreground"
                  >
                    {`Showing first ${MAX_FILES_TABLE_ROWS} rows. Switch to Source to view or edit the full file.`}
                  </Text>
                </If>
              </View>
            </If>
          </If>
        </View>
      </If>
    </>
  );
}
