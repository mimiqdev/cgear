import type { JSX } from "nsh";
import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, TextView } from "nsh/base";
import type {
  TextViewClasses,
  TextViewCodeBlock,
  TextViewImage,
  TextViewRange,
  TextViewRef,
  TextViewSelectionEvent,
} from "nsh/base";

import { UiIcon, UiIconButton } from "./icons";
import {
  formatBlockedImagePlaceholder,
  formatHtmlIsolationSummary,
  formatZoomPercent,
  HTML_PREVIEW_DEFAULT_ZOOM,
  HTML_PREVIEW_MAX_ZOOM,
  HTML_PREVIEW_MIN_ZOOM,
  resolveCodeBlockDisplayMeta,
  resolveHtmlPreviewLayout,
  sanitizeHtmlDocument,
  stepHtmlPreviewZoom,
  type HtmlPreviewRequest,
} from "./markdownExtensionsLogic";
import { UiBadge, UiButton } from "./primitives";

export type CopyTextFn = (text: string) => Promise<unknown> | null;

export interface MarkdownCodeBlockProps {
  block: TextViewCodeBlock;
  streaming: boolean;
  compact?: boolean;
  onOpenHtmlPreview?: (request: HtmlPreviewRequest) => void;
  onCopyText?: CopyTextFn;
}

function useTransientCopied(onCopyText?: CopyTextFn) {
  const copied = signal(false);
  let resetTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let disposed = false;

  const clearTimer = () => {
    if (resetTimer !== null) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
  };

  cleanup(() => {
    disposed = true;
    generation += 1;
    clearTimer();
  });

  const copy = (text: string) => {
    clearTimer();
    copied.set(false);
    const currentGen = ++generation;
    const result = onCopyText?.(text) ?? null;
    if (result === null) return;
    void result.then(
      () => {
        if (disposed || currentGen !== generation) return;
        clearTimer();
        copied.set(true);
        resetTimer = setTimeout(() => {
          resetTimer = null;
          if (!disposed) copied.set(false);
        }, 1600);
      },
      () => undefined,
    );
  };

  return { copied, copy };
}

export function MarkdownCodeBlock(props: MarkdownCodeBlockProps) {
  const wrapped = signal(props.block.wrap === true);
  const { copied, copy } = useTransientCopied(props.onCopyText);
  const meta = computed(() => resolveCodeBlockDisplayMeta(props.block, props.streaming));
  const codeDoc = computed(() => ({
    blocks: [
      {
        type: "codeBlock" as const,
        ...(props.block.language !== undefined ? { language: props.block.language } : {}),
        ...(props.block.meta !== undefined ? { meta: props.block.meta } : {}),
        code: props.block.code,
        wrap: wrapped(),
      },
    ],
  }));

  const headerTitle = computed(() => meta().fenceTitle ?? meta().label);
  const openPreview = () => {
    if (!meta().canPreviewHtml || props.onOpenHtmlPreview === undefined) return;
    props.onOpenHtmlPreview({
      title: meta().fenceTitle ?? "HTML Preview",
      language: meta().language,
      code: props.block.code,
    });
  };

  return (
    <View
      testID={`markdown-code-block-${meta().language}`}
      class="my-1.5 overflow-hidden rounded-lg border border-border/70 bg-muted/35"
    >
      <View
        selectable={false}
        class="flex-row items-center justify-between gap-2 border-b border-border/50 bg-muted/45 px-2.5 py-1"
      >
        <View selectable={false} class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <If when={meta().fenceTitle !== null}>
            <UiIcon name="fileCode" class="size-3 shrink-0 tint-muted-foreground" />
          </If>
          <Text
            testID="markdown-code-lang"
            class="truncate select-none font-mono text-xs text-muted-foreground"
          >
            {headerTitle()}
          </Text>
          <If when={props.streaming}>
            <UiBadge label="Streaming" tone="info" testID="markdown-code-streaming" />
          </If>
          <If when={meta().kind === "mermaid"}>
            <UiBadge label="Source only" tone="neutral" testID="markdown-code-mermaid-badge" />
          </If>
          <If when={meta().kind === "svg"}>
            <UiBadge label="Source only" tone="warning" testID="markdown-code-svg-badge" />
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-0.5">
          <If when={meta().canPreviewHtml && props.onOpenHtmlPreview !== undefined}>
            <UiButton
              size="xs"
              variant="secondary"
              label="Preview"
              accessibilityLabel="Preview HTML"
              onPress={openPreview}
              testID="markdown-code-preview"
            />
          </If>
          <UiIconButton
            icon="wrapText"
            size="xs"
            active={wrapped()}
            accessibilityLabel={wrapped() ? "Disable line wrap" : "Wrap lines"}
            onPress={() => wrapped.update((value) => !value)}
            testID={`markdown-code-wrap-${meta().language}`}
          />
          <UiIconButton
            icon={copied() ? "check" : "copy"}
            size="xs"
            accessibilityLabel={copied() ? "Copied code" : "Copy code"}
            onPress={() => copy(meta().codeForCopy)}
            testID={`markdown-code-copy-${meta().language}`}
          />
        </View>
      </View>

      <If when={meta().kind === "mermaid"}>
        <View
          testID="markdown-code-mermaid-notice"
          selectable={false}
          class="flex-row items-center gap-1.5 border-b border-border/40 bg-muted/25 px-2.5 py-1"
        >
          <UiIcon name="alertCircle" class="size-3 shrink-0 tint-muted-foreground" />
          <Text class="flex-1 select-none text-xs text-muted-foreground">
            {props.streaming
              ? "Streaming Mermaid diagram source…"
              : "Mermaid diagram rendering is unavailable in this build; showing source."}
          </Text>
        </View>
      </If>

      <If when={meta().kind === "svg"}>
        <View
          testID="markdown-code-svg-notice"
          selectable={false}
          class="flex-row items-center gap-1.5 border-b border-border/40 bg-amber-500/10 px-2.5 py-1"
        >
          <UiIcon name="shield" class="size-3 shrink-0 tint-amber-600 dark:tint-amber-400" />
          <Text class="flex-1 select-none text-xs text-amber-800 dark:text-amber-200">
            SVG rendering is disabled to isolate untrusted content; showing source.
          </Text>
        </View>
      </If>

      <View class="min-w-0">
        <TextView
          document={codeDoc()}
          codeBlockLanguageLabel={false}
          codeBlockScrollbar={!wrapped()}
          selectable
          class={props.compact === true ? "text-xs text-foreground" : "text-xs text-foreground"}
          classes={{
            codeBlock: "border-0 rounded-none bg-transparent",
            codeBlockCode: "px-3 py-2 font-mono text-xs leading-relaxed",
          }}
        />
      </View>
    </View>
  );
}

export interface TimelineMarkdownProps {
  markdown: string;
  streaming: boolean;
  streamingCaret?: JSX.Element;
  compact?: boolean;
  onLinkPress: (url: string) => void;
  onOpenHtmlPreview?: (request: HtmlPreviewRequest) => void;
  onCopyText?: CopyTextFn;
  textViewRef?: (ref: TextViewRef) => void;
  onSelectionChange?: (event: TextViewSelectionEvent) => void;
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  highlightClasses?: {
    searchMatch?: string;
    currentSearchMatch?: string;
  };
}

const DEFAULT_MARKDOWN_CLASSES: TextViewClasses = {
  paragraph: "text-sm leading-relaxed",
  code: "rounded bg-muted/60 px-1 py-0.5 font-mono text-xs",
  heading1: "text-lg font-semibold",
  heading2: "text-base font-semibold",
  heading3: "text-sm font-semibold",
};

const COMPACT_MARKDOWN_CLASSES: TextViewClasses = {
  paragraph: "text-xs leading-relaxed",
  code: "rounded bg-muted/60 px-1 py-0.5 font-mono text-xs",
};

export function TimelineMarkdown(props: TimelineMarkdownProps) {
  const classes = computed<TextViewClasses>(() => {
    const base = props.compact === true ? COMPACT_MARKDOWN_CLASSES : DEFAULT_MARKDOWN_CLASSES;
    const highlight = props.highlightClasses;
    if (highlight === undefined) return base;
    return {
      ...base,
      ...(highlight.searchMatch !== undefined ? { searchMatch: highlight.searchMatch } : {}),
      ...(highlight.currentSearchMatch !== undefined
        ? { currentSearchMatch: highlight.currentSearchMatch }
        : {}),
    };
  });

  const renderBlockedImage = (image: TextViewImage) => (
    <View
      testID="markdown-blocked-image"
      selectable={false}
      class="my-0.5 flex-row items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5"
    >
      <UiIcon name="shield" class="size-3 shrink-0 tint-muted-foreground" />
      <Text class="select-none text-xs font-mono text-muted-foreground">
        {formatBlockedImagePlaceholder(image.alt, image.src)}
      </Text>
    </View>
  );

  return (
    <TextView
      ref={props.textViewRef}
      markdown={props.markdown}
      options={{ streaming: props.streaming, preserveLineBreaks: true }}
      streamingCaret={props.streamingCaret}
      selectable
      searchMatches={props.searchMatches}
      currentSearchMatch={props.currentSearchMatch}
      onSelectionChange={props.onSelectionChange}
      onLinkPress={({ url }) => props.onLinkPress(url)}
      renderCodeBlock={(block) => (
        <MarkdownCodeBlock
          block={block}
          streaming={props.streaming}
          compact={props.compact}
          onOpenHtmlPreview={props.onOpenHtmlPreview}
          onCopyText={props.onCopyText}
        />
      )}
      renderImage={(image) => renderBlockedImage(image)}
      class={props.compact === true ? "text-xs text-muted-foreground" : "text-sm text-foreground"}
      classes={classes()}
    />
  );
}

export interface HtmlPreviewDialogProps {
  request: HtmlPreviewRequest | null;
  onClose: () => void;
  onCopyText?: CopyTextFn;
}

export function HtmlPreviewDialog(props: HtmlPreviewDialogProps) {
  const zoom = signal(HTML_PREVIEW_DEFAULT_ZOOM);
  const mode = signal<"preview" | "source">("preview");
  const { copied, copy } = useTransientCopied(props.onCopyText);
  let lastRequestKey: string | null = null;

  const sanitized = computed(() => {
    const req = props.request;
    if (req === null) return null;
    const parsed = TextView.parseHtml(req.code);
    return sanitizeHtmlDocument(parsed, req.code);
  });

  const isolationSummary = computed(() => {
    const result = sanitized();
    if (result === null) return "";
    return formatHtmlIsolationSummary(result);
  });

  const layout = computed(() => resolveHtmlPreviewLayout(zoom()));

  const sourceDoc = computed(() => {
    const req = props.request;
    if (req === null) return null;
    return {
      blocks: [
        {
          type: "codeBlock" as const,
          language: req.language === "text" ? "html" : req.language,
          code: req.code,
          wrap: true,
        },
      ],
    };
  });

  effect(() => {
    const req = props.request;
    if (req === null) {
      lastRequestKey = null;
      return;
    }
    const key = `${req.title}\n${req.language}\n${req.code}`;
    if (key === lastRequestKey) return;
    lastRequestKey = key;
    zoom.set(HTML_PREVIEW_DEFAULT_ZOOM);
    mode.set(sanitized()?.defaultMode ?? "preview");
  });

  const zoomPercent = computed(() => formatZoomPercent(zoom()));

  return (
    <Dialog
      open={props.request !== null}
      animation="fade"
      role="dialog"
      accessibilityLabel={props.request?.title ?? "HTML Preview"}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      backdropClass="bg-black/65"
      testID="html-preview-dialog"
      class="m-auto w-full max-w-4xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
    >
      <If when={props.request}>
        {(req) => (
          <View class="flex-col" style={{ height: 560 }}>
            <View class="shrink-0 flex-row items-center justify-between gap-2 border-b border-border/60 px-4 py-2.5">
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <UiIcon name="fileCode" class="size-4 shrink-0 tint-muted-foreground" />
                <Text
                  testID="html-preview-title"
                  class="truncate text-sm font-medium text-foreground"
                >
                  {req().title}
                </Text>
                <UiBadge label="Isolated" tone="warning" testID="html-preview-isolated-badge" />
              </View>
              <View class="shrink-0 flex-row items-center gap-1.5">
                <UiButton
                  size="xs"
                  variant={mode() === "preview" ? "primary" : "ghost"}
                  label="Preview"
                  selected={mode() === "preview"}
                  onPress={() => mode.set("preview")}
                  testID="html-preview-tab-preview"
                />
                <UiButton
                  size="xs"
                  variant={mode() === "source" ? "primary" : "ghost"}
                  label="Source"
                  selected={mode() === "source"}
                  onPress={() => mode.set("source")}
                  testID="html-preview-tab-source"
                />
                <UiIconButton
                  icon={copied() ? "check" : "copy"}
                  size="sm"
                  accessibilityLabel={copied() ? "Copied HTML source" : "Copy HTML source"}
                  onPress={() => copy(req().code)}
                  testID="html-preview-copy"
                />
                <UiIconButton
                  icon="x"
                  size="sm"
                  accessibilityLabel="Close HTML preview"
                  onPress={props.onClose}
                  testID="html-preview-close"
                />
              </View>
            </View>

            <View
              testID="html-preview-isolation-banner"
              class="shrink-0 flex-row items-center gap-2 border-b border-border/50 bg-amber-500/10 px-4 py-1.5"
            >
              <UiIcon name="shield" class="size-3.5 shrink-0 tint-amber-600 dark:tint-amber-400" />
              <Text class="flex-1 text-xs text-amber-800 dark:text-amber-200">
                {isolationSummary()}
              </Text>
            </View>

            <Scroll class="flex-1 min-h-0" contentClass="p-4">
              <If when={mode() === "preview"}>
                <View class="w-full items-center">
                  <If when={sanitized()?.hasVisibleContent === true}>
                    <View
                      testID="html-preview-surface"
                      style={{ width: layout().width }}
                      class="max-w-full rounded-lg border border-border/60 bg-background p-4"
                    >
                      <TextView
                        document={sanitized()!.document}
                        codeBlockLanguageLabel={false}
                        selectable
                        onLinkPress={() => undefined}
                        renderImage={(image) => (
                          <Text class="font-mono text-xs text-muted-foreground">
                            {formatBlockedImagePlaceholder(image.alt, image.src)}
                          </Text>
                        )}
                        class="text-foreground"
                        styles={{
                          root: {
                            fontSize: layout().fontSize,
                            lineHeight: layout().lineHeight,
                          },
                        }}
                      />
                    </View>
                  </If>
                  <If when={sanitized()?.hasVisibleContent !== true}>
                    <View
                      testID="html-preview-empty"
                      class="w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-4 py-10"
                    >
                      <UiIcon name="shield" class="size-5 shrink-0 tint-muted-foreground" />
                      <Text class="text-sm font-medium text-foreground">
                        No safe static content to preview
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        Active elements, scripts, styles, and external resources were removed.
                      </Text>
                      <UiButton
                        size="xs"
                        variant="secondary"
                        label="View source"
                        onPress={() => mode.set("source")}
                        testID="html-preview-view-source"
                      />
                    </View>
                  </If>
                </View>
              </If>

              <If when={mode() === "source"}>
                <View
                  testID="html-preview-source"
                  class="w-full overflow-hidden rounded-lg border border-border/60 bg-muted/30"
                >
                  <TextView
                    document={sourceDoc()!}
                    codeBlockLanguageLabel={false}
                    selectable
                    classes={{
                      codeBlock: "border-0 rounded-none bg-transparent",
                      codeBlockCode: "px-3 py-2 font-mono text-xs leading-relaxed",
                    }}
                  />
                </View>
              </If>
            </Scroll>

            <View class="shrink-0 flex-row items-center justify-between gap-2 border-t border-border/60 bg-muted/25 px-4 py-2">
              <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                No scripts · No network · No host files
              </Text>
              <If when={mode() === "preview"}>
                <View class="shrink-0 flex-row items-center gap-1">
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="−"
                    accessibilityLabel="Zoom out"
                    disabled={zoom() <= HTML_PREVIEW_MIN_ZOOM}
                    onPress={() => zoom.update((value) => stepHtmlPreviewZoom(value, -1))}
                    testID="html-preview-zoom-out"
                  />
                  <UiButton
                    size="xs"
                    variant="secondary"
                    label={zoomPercent()}
                    accessibilityLabel="Reset zoom"
                    onPress={() => zoom.set(HTML_PREVIEW_DEFAULT_ZOOM)}
                    testID="html-preview-zoom-reset"
                    mono
                  />
                  <UiButton
                    size="xs"
                    variant="ghost"
                    label="+"
                    accessibilityLabel="Zoom in"
                    disabled={zoom() >= HTML_PREVIEW_MAX_ZOOM}
                    onPress={() => zoom.update((value) => stepHtmlPreviewZoom(value, 1))}
                    testID="html-preview-zoom-in"
                  />
                </View>
              </If>
            </View>
          </View>
        )}
      </If>
    </Dialog>
  );
}
