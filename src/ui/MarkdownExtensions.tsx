import type { JSX, Modifiers } from "nsh";
import { cleanup, computed, effect, Image, Scroll, signal, Text, View } from "nsh";
import { TextView } from "nsh/base";
import type {
  TextViewClasses,
  TextViewCodeBlock,
  TextViewImage,
  TextViewRange,
  TextViewRef,
  TextViewSelectionEvent,
} from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  ButtonGroup,
  Card,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
  toast,
} from "nsh-shadcn";

import { enhanceMarkdownDocument } from "./chatMarkdownLinks";
import { colorSwatchTestId, parseCssColorLiteral } from "./colorSwatchLogic";
import { UiIcon, UiIconButton } from "./icons";
import { MermaidDiagram } from "./MermaidDiagram";
import {
  COLOR_SWATCH_CUSTOM_NAME,
  computeInlineMarkdownImageSize,
  formatBlockedImagePlaceholder,
  formatHtmlIsolationSummary,
  formatZoomPercent,
  HTML_PREVIEW_DEFAULT_ZOOM,
  HTML_PREVIEW_MAX_ZOOM,
  HTML_PREVIEW_MIN_ZOOM,
  INLINE_MARKDOWN_IMAGE_MAX_HEIGHT,
  INLINE_MARKDOWN_IMAGE_MAX_WIDTH,
  injectInlineColorSwatches,
  resolveCodeBlockDisplayMeta,
  resolveHtmlPreviewLayout,
  sanitizeHtmlDocument,
  sanitizeStaticSvg,
  stepHtmlPreviewZoom,
  type HtmlPreviewRequest,
  type ResolvedMarkdownImage,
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

function useTransientCopied(onCopyText?: CopyTextFn, toastMessage = "Copied to clipboard") {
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
      (ok) => {
        if (disposed || currentGen !== generation) return;
        if (ok === false) {
          toast.error("Failed to copy to clipboard");
          return;
        }
        clearTimer();
        copied.set(true);
        toast.success(toastMessage);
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
  const controlsHovered = signal(false);
  const svgMode = signal<"preview" | "source">("preview");
  const svgLoadFailed = signal(false);
  const { copied, copy } = useTransientCopied(props.onCopyText, "Code copied");
  const meta = computed(() => resolveCodeBlockDisplayMeta(props.block, props.streaming));
  const svgPreview = computed(() =>
    meta().kind === "svg" && !props.streaming ? sanitizeStaticSvg(props.block.code) : null,
  );
  const canPreviewSvg = computed(() => {
    const res = svgPreview();
    return res !== null && res.safe && res.dataUrl !== null && !svgLoadFailed();
  });
  const activeSvgMode = computed<"preview" | "source">(() =>
    canPreviewSvg() ? svgMode() : "source",
  );
  let lastSvgCode = props.block.code;
  effect(() => {
    const nextCode = props.block.code;
    if (nextCode !== lastSvgCode) {
      lastSvgCode = nextCode;
      svgLoadFailed.set(false);
      svgMode.set("preview");
    }
  });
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

  const renderPreviewButton = () => (
    <UiButton
      size="xs"
      variant="secondary"
      label="Preview"
      accessibilityLabel="Preview HTML"
      onPress={openPreview}
      testID="markdown-code-preview"
    />
  );

  const renderWrapButton = () => (
    <UiIconButton
      icon="wrapText"
      size="xs"
      active={wrapped()}
      accessibilityLabel={wrapped() ? "Disable line wrap" : "Wrap lines"}
      onPress={() => wrapped.update((value) => !value)}
      testID={`markdown-code-wrap-${meta().language}`}
    />
  );

  const renderCopyButton = () => (
    <UiIconButton
      icon={copied() ? "check" : "copy"}
      iconMotion={copied() ? "pop" : undefined}
      size="xs"
      accessibilityLabel={copied() ? "Copied code" : "Copy code"}
      onPress={() => copy(meta().codeForCopy)}
      testID={`markdown-code-copy-${meta().language}`}
    />
  );

  return (
    <Card
      testID={`markdown-code-block-${meta().language}`}
      class="my-1.5 gap-0 overflow-hidden rounded-lg border-border/70 bg-muted/35 py-0 shadow-none"
    >
      <View
        selectable={false}
        class="flex-row items-center justify-between gap-2 bg-muted/45 px-2.5 py-1"
        onMouseEnter={() => controlsHovered.set(true)}
        onMouseLeave={() => controlsHovered.set(false)}
        onFocusIn={() => controlsHovered.set(true)}
        onFocusOut={() => controlsHovered.set(false)}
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
          <If when={meta().kind === "svg" && !canPreviewSvg()}>
            <UiBadge label="Source only" tone="warning" testID="markdown-code-svg-badge" />
          </If>
          <If when={meta().kind === "svg" && canPreviewSvg()}>
            <UiBadge label="Static SVG" tone="neutral" testID="markdown-code-svg-preview-badge" />
          </If>
        </View>
        <ButtonGroup accessibilityLabel="Code block actions" class="shrink-0 items-center gap-0.5">
          <If when={meta().kind === "svg" && canPreviewSvg()}>
            <UiButton
              size="xs"
              variant="ghost"
              selected={activeSvgMode() === "preview"}
              label="Preview"
              accessibilityLabel="Show SVG preview"
              onPress={() => svgMode.set("preview")}
              testID="markdown-svg-toggle-preview"
              leading={<UiIcon name="eye" class="size-3 shrink-0 text-current" />}
            />
            <UiButton
              size="xs"
              variant="ghost"
              selected={activeSvgMode() === "source"}
              label="Source"
              accessibilityLabel="Show SVG source"
              onPress={() => svgMode.set("source")}
              testID="markdown-svg-toggle-source"
              leading={<UiIcon name="code" class="size-3 shrink-0 text-current" />}
            />
          </If>
          <If when={meta().canPreviewHtml && props.onOpenHtmlPreview !== undefined}>
            <If when={controlsHovered()} else={renderPreviewButton()}>
              <Tooltip side="top" delayDuration={400} trigger={renderPreviewButton()}>
                <TooltipContent text="Open isolated HTML preview" />
              </Tooltip>
            </If>
          </If>
          <If when={meta().kind !== "svg" || activeSvgMode() === "source"}>
            <If when={controlsHovered()} else={renderWrapButton()}>
              <Tooltip side="top" delayDuration={400} trigger={renderWrapButton()}>
                <TooltipContent text={wrapped() ? "Disable line wrap" : "Wrap lines"} />
              </Tooltip>
            </If>
          </If>
          <If when={controlsHovered()} else={renderCopyButton()}>
            <Tooltip side="top" delayDuration={400} trigger={renderCopyButton()}>
              <TooltipContent text={copied() ? "Copied" : "Copy code"} />
            </Tooltip>
          </If>
        </ButtonGroup>
      </View>

      <Separator class="bg-border/50" />

      <If when={meta().kind === "mermaid"}>
        <Alert
          testID="markdown-code-mermaid-notice"
          class="grid-cols-[1rem_1fr] gap-x-3 rounded-none border-x-0 border-t-0 border-b border-border/40 bg-muted/25 px-2.5 py-1.5"
        >
          <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description={
              props.streaming
                ? "Streaming Mermaid diagram source…"
                : "Mermaid diagram rendering is unavailable in this build; showing source."
            }
            class="select-none text-xs text-muted-foreground"
          />
        </Alert>
      </If>

      <If when={meta().kind === "svg" && !canPreviewSvg()}>
        <Alert
          testID="markdown-code-svg-notice"
          class="grid-cols-[1rem_1fr] gap-x-3 rounded-none border-x-0 border-t-0 border-b border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5"
        >
          <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description={
              props.streaming
                ? "Streaming SVG source…"
                : svgLoadFailed()
                  ? "SVG preview could not be decoded; showing source."
                  : (svgPreview()?.reason ??
                    "SVG preview is unavailable for this content; showing source.")
            }
            class="select-none text-xs text-amber-800 dark:text-amber-200"
          />
        </Alert>
      </If>

      <If when={meta().kind === "svg" && canPreviewSvg() && (svgPreview()?.stripped.length ?? 0) > 0}>
        <Alert
          testID="markdown-code-svg-stripped-notice"
          class="grid-cols-[1rem_1fr] gap-x-3 rounded-none border-x-0 border-t-0 border-b border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5"
        >
          <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
          <AlertDescription
            description={`Stripped active/external content (${svgPreview()!.stripped.join(", ")}); rendered as an isolated static image.`}
            class="select-none text-xs text-amber-800 dark:text-amber-200"
          />
        </Alert>
      </If>

      <If
        when={meta().kind === "svg" && activeSvgMode() === "preview" && svgPreview()?.dataUrl != null}
        else={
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
        }
      >
        <View
          testID="markdown-code-svg-preview"
          class="items-center justify-center bg-background p-3"
        >
          <View class="items-center justify-center rounded-md bg-white p-2">
            <Image
              src={svgPreview()!.dataUrl!}
              accessibilityLabel={meta().fenceTitle ?? "SVG preview"}
              style={{ maxWidth: 640, maxHeight: 360 }}
              class="rounded object-contain"
              onError={() => svgLoadFailed.set(true)}
            />
          </View>
        </View>
      </If>
    </Card>
  );
}

export interface TimelineMarkdownProps {
  markdown: string;
  streaming: boolean;
  /** Optional override for streaming markdown re-parse coalescing in ms (defaults to 60ms; 0 disables throttling). */
  streamingThrottleMs?: number;
  streamingCaret?: JSX.Element;
  compact?: boolean;
  workspaceRoot?: string | null;
  defaultRepo?: string | null;
  onLinkPress: (url: string, modifiers?: Modifiers) => void;
  onOpenHtmlPreview?: (request: HtmlPreviewRequest) => void;
  onCopyText?: CopyTextFn;
  resolveImageUrl?: (target: string) => ResolvedMarkdownImage;
  onPreviewImage?: (image: {
    url: string;
    alt: string;
    path?: string;
    attachmentId?: string;
  }) => void;
  textViewRef?: (ref: TextViewRef) => void;
  onSelectionChange?: (event: TextViewSelectionEvent) => void;
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  highlightClasses?: {
    searchMatch?: string;
    currentSearchMatch?: string;
  };
}

function InlineMarkdownImage(props: {
  image: TextViewImage;
  resolveImageUrl: (target: string) => ResolvedMarkdownImage;
  onPreviewImage?: (image: {
    url: string;
    alt: string;
    path?: string;
    attachmentId?: string;
  }) => void;
}) {
  const failedUrl = signal<string | null>(null);
  const loadedSize = signal<{ url: string; width: number; height: number } | null>(null);
  const label = () => (props.image.alt ?? "").trim();
  const resolved = computed<ResolvedMarkdownImage>(() =>
    props.resolveImageUrl(props.image.src),
  );
  const currentUrl = computed<string | null>(() => {
    const res = resolved();
    return res.kind === "external" ||
      res.kind === "data" ||
      res.kind === "attachment" ||
      res.kind === "workspace"
      ? res.url
      : null;
  });
  const fittedSize = computed(() => {
    const src = currentUrl();
    const info = loadedSize();
    if (src === null || info === null || info.url !== src) return null;
    return computeInlineMarkdownImageSize({ width: info.width, height: info.height });
  });

  return (
    <If
      when={resolved().kind !== "loading"}
      else={
        <View
          selectable={false}
          testID="markdown-loading-image"
          class="my-1.5 flex-row items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-2"
        >
          <Spinner class="size-3.5 text-muted-foreground" />
          <Text class="text-xs text-muted-foreground">
            {label() !== "" ? `Loading ${label()}…` : "Loading image…"}
          </Text>
        </View>
      }
    >
      <If
        when={
          resolved().kind !== "blocked" &&
          currentUrl() !== null &&
          failedUrl() !== currentUrl()
        }
        else={
          <View selectable={false} class="my-0.5 flex-row">
            <Badge
              variant="outline"
              testID="markdown-blocked-image"
              label={formatBlockedImagePlaceholder(props.image.alt, props.image.src)}
              class="gap-1 rounded border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
            >
              <UiIcon name="shield" class="size-3 shrink-0 tint-muted-foreground" />
            </Badge>
          </View>
        }
      >
        <View selectable={false} class="my-1.5 items-start gap-1">
          <View
            role={props.onPreviewImage !== undefined ? "button" : undefined}
            focusable={props.onPreviewImage !== undefined}
            accessibilityLabel={label() !== "" ? `Preview image ${label()}` : "Preview image"}
            testID="markdown-inline-image"
            onPress={() => {
              const res = resolved();
              if (res.kind === "blocked" || res.kind === "loading") return;
              props.onPreviewImage?.({
                url: res.url,
                alt:
                  label() ||
                  (res.kind === "workspace"
                    ? res.path
                    : res.kind === "attachment"
                      ? res.attachmentId
                      : "Image"),
                ...(res.kind === "workspace" ? { path: res.path } : {}),
                ...(res.kind === "attachment" ? { attachmentId: res.attachmentId } : {}),
              });
            }}
            class="overflow-hidden rounded-lg border border-border/70 bg-muted/30"
            classList={{ "cursor-pointer hover:border-ring/60": props.onPreviewImage !== undefined }}
          >
            <Image
              src={currentUrl() ?? ""}
              accessibilityLabel={label() || "Inline image"}
              style={
                fittedSize() !== null
                  ? { width: fittedSize()!.width, height: fittedSize()!.height }
                  : {
                      maxWidth: INLINE_MARKDOWN_IMAGE_MAX_WIDTH,
                      maxHeight: INLINE_MARKDOWN_IMAGE_MAX_HEIGHT,
                    }
              }
              class="rounded-lg object-contain"
              onLoad={({ size }) => {
                const src = currentUrl();
                if (src !== null && size.width > 0 && size.height > 0) {
                  loadedSize.set({ url: src, width: size.width, height: size.height });
                }
              }}
              onError={() => failedUrl.set(currentUrl())}
            />
          </View>
          <If when={label() !== ""}>
            <Text class="text-xs text-muted-foreground">{label()}</Text>
          </If>
        </View>
      </If>
    </If>
  );
}

const DEFAULT_MARKDOWN_CLASSES: TextViewClasses = {
  paragraph: "text-sm leading-relaxed",
  code: "rounded bg-muted/60 px-1 py-0.5 font-mono text-xs",
  heading1: "text-lg font-semibold",
  heading2: "text-base font-semibold",
  heading3: "text-sm font-semibold",
};

const COMPACT_MARKDOWN_CLASSES: TextViewClasses = {
  paragraph: "text-xs leading-relaxed text-foreground/90",
  code: "rounded bg-muted/70 px-1 py-0.5 font-mono text-xs",
  heading1: "text-sm font-semibold text-foreground",
  heading2: "text-xs font-semibold text-foreground",
  heading3: "text-xs font-medium text-foreground",
};

export function InlineColorSwatch(props: { color: string; raw: string; marginLeft?: number }) {
  return (
    <View
      selectable={false}
      testID={colorSwatchTestId(props.raw)}
      accessibilityLabel={`Color preview ${props.raw}`}
      class="shrink-0 rounded-[3px] border border-foreground/20"
      style={{
        width: 12,
        height: 12,
        backgroundColor: props.color,
        marginLeft: props.marginLeft ?? 4,
      }}
    />
  );
}

const STREAM_MARKDOWN_THROTTLE_MS = 60;
const ENHANCED_MARKDOWN_CACHE_LIMIT = 160;
const enhancedMarkdownCache = new Map<string, ReturnType<typeof enhanceMarkdownDocument>>();

function parseAndEnhanceMarkdownCached(
  markdown: string,
  streaming: boolean,
  workspaceRoot?: string | null,
  defaultRepo?: string | null,
): ReturnType<typeof enhanceMarkdownDocument> {
  if (streaming) {
    const parsed = TextView.parse(markdown, {
      streaming: true,
      preserveLineBreaks: true,
    });
    return injectInlineColorSwatches(
      enhanceMarkdownDocument(parsed, { workspaceRoot, defaultRepo }),
    );
  }
  const key = `${workspaceRoot ?? ""}\u0000${defaultRepo ?? ""}\u0000${markdown}`;
  const hit = enhancedMarkdownCache.get(key);
  if (hit !== undefined) {
    // Refresh insertion order for simple LRU eviction.
    enhancedMarkdownCache.delete(key);
    enhancedMarkdownCache.set(key, hit);
    return hit;
  }
  const parsed = TextView.parse(markdown, {
    streaming: false,
    preserveLineBreaks: true,
  });
  const enhanced = injectInlineColorSwatches(
    enhanceMarkdownDocument(parsed, { workspaceRoot, defaultRepo }),
  );
  enhancedMarkdownCache.set(key, enhanced);
  if (enhancedMarkdownCache.size > ENHANCED_MARKDOWN_CACHE_LIMIT) {
    const oldestKey = enhancedMarkdownCache.keys().next().value;
    if (oldestKey !== undefined) enhancedMarkdownCache.delete(oldestKey);
  }
  return enhanced;
}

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

  // Coalesce high-frequency streaming token deltas so full-document markdown
  // parsing and enhancement run at most ~16 fps while flushing immediately on
  // the first chunk, resets, and stream completion.
  const committedMarkdown = signal(props.markdown);
  const committedStreaming = signal(props.streaming);
  let pendingMarkdown = props.markdown;
  let lastCommittedLength = props.markdown.length;
  let lastCommitAt = Date.now();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const commit = (markdown: string, streaming: boolean) => {
    lastCommittedLength = markdown.length;
    lastCommitAt = Date.now();
    committedMarkdown.set(markdown);
    committedStreaming.set(streaming);
  };

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  effect(() => {
    const nextMarkdown = props.markdown;
    const nextStreaming = props.streaming;
    const throttleMs = props.streamingThrottleMs ?? STREAM_MARKDOWN_THROTTLE_MS;
    pendingMarkdown = nextMarkdown;

    if (!nextStreaming || throttleMs <= 0 || nextMarkdown.length < lastCommittedLength) {
      clearFlushTimer();
      commit(nextMarkdown, nextStreaming);
      return;
    }

    const elapsed = Date.now() - lastCommitAt;
    if (elapsed >= throttleMs) {
      clearFlushTimer();
      commit(nextMarkdown, nextStreaming);
      return;
    }

    if (flushTimer === null) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        commit(pendingMarkdown, props.streaming);
      }, throttleMs - elapsed);
    }
  });

  cleanup(() => {
    clearFlushTimer();
  });

  const enhancedDocument = computed(() =>
    parseAndEnhanceMarkdownCached(
      committedMarkdown(),
      committedStreaming(),
      props.workspaceRoot,
      props.defaultRepo,
    ),
  );

  const renderBlockedImage = (image: TextViewImage) => (
    <View selectable={false} class="my-0.5 flex-row">
      <Badge
        variant="outline"
        testID="markdown-blocked-image"
        label={formatBlockedImagePlaceholder(image.alt, image.src)}
        class="gap-1 rounded border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
      >
        <UiIcon name="shield" class="size-3 shrink-0 tint-muted-foreground" />
      </Badge>
    </View>
  );

  return (
    <TextView
      ref={props.textViewRef}
      document={enhancedDocument()}
      streamingCaret={props.streamingCaret}
      selectable
      searchMatches={props.searchMatches}
      currentSearchMatch={props.currentSearchMatch}
      onSelectionChange={props.onSelectionChange}
      onLinkPress={({ url, modifiers }) => props.onLinkPress(url, modifiers)}
      renderCustom={(node) => {
        if (node.name === COLOR_SWATCH_CUSTOM_NAME) {
          const color = parseCssColorLiteral(node.attributes?.color ?? "");
          if (color !== null) {
            return <InlineColorSwatch color={color} raw={node.attributes?.raw ?? color} />;
          }
        }
        return <View />;
      }}
      renderCodeBlock={(block) => {
        const meta = resolveCodeBlockDisplayMeta(block, props.streaming);
        if (meta.kind === "mermaid") {
          return (
            <MermaidDiagram
              source={block.code}
              fenceTitle={meta.fenceTitle}
              streaming={props.streaming}
              compact={props.compact}
              onCopyText={props.onCopyText}
            />
          );
        }
        return (
          <MarkdownCodeBlock
            block={block}
            streaming={props.streaming}
            compact={props.compact}
            onOpenHtmlPreview={props.onOpenHtmlPreview}
            onCopyText={props.onCopyText}
          />
        );
      }}
      renderImage={(image) => {
        if (props.resolveImageUrl === undefined) {
          return renderBlockedImage(image);
        }
        return (
          <InlineMarkdownImage
            image={image}
            resolveImageUrl={props.resolveImageUrl}
            onPreviewImage={props.onPreviewImage}
          />
        );
      }}
      class={props.compact === true ? "text-xs text-foreground/90" : "text-sm text-foreground"}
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
  const { copied, copy } = useTransientCopied(props.onCopyText, "HTML source copied");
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
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        class="w-full max-w-4xl gap-0 overflow-hidden border-border/80 bg-popover p-0 shadow-2xl sm:max-w-4xl"
      >
        <If when={props.request}>
          {(req) => (
            <View testID="html-preview-dialog" class="flex-col" style={{ height: 560 }}>
              <View class="shrink-0 flex-row items-center justify-between gap-2 px-4 py-2.5">
                <DialogHeader class="min-w-0 flex-1 flex-row items-center gap-2">
                  <UiIcon name="fileCode" class="size-4 shrink-0 tint-muted-foreground" />
                  <DialogTitle
                    testID="html-preview-title"
                    text={req().title}
                    class="truncate text-sm font-medium text-foreground"
                  />
                  <UiBadge label="Isolated" tone="warning" testID="html-preview-isolated-badge" />
                </DialogHeader>
                <View class="shrink-0 flex-row items-center gap-1.5">
                  <ButtonGroup accessibilityLabel="Preview mode">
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
                  </ButtonGroup>
                  <Separator orientation="vertical" class="mx-0.5 h-4" />
                  <Tooltip
                    side="bottom"
                    delayDuration={400}
                    trigger={
                      <UiIconButton
                        icon={copied() ? "check" : "copy"}
                        iconMotion={copied() ? "pop" : undefined}
                        size="sm"
                        accessibilityLabel={copied() ? "Copied HTML source" : "Copy HTML source"}
                        onPress={() => copy(req().code)}
                        testID="html-preview-copy"
                      />
                    }
                  >
                    <TooltipContent text={copied() ? "Copied" : "Copy HTML source"} />
                  </Tooltip>
                  <Tooltip
                    side="bottom"
                    delayDuration={400}
                    trigger={
                      <UiIconButton
                        icon="x"
                        size="sm"
                        accessibilityLabel="Close HTML preview"
                        onPress={props.onClose}
                        testID="html-preview-close"
                      />
                    }
                  >
                    <TooltipContent text="Close" />
                  </Tooltip>
                </View>
              </View>

              <Separator />

              <Alert
                testID="html-preview-isolation-banner"
                class="grid-cols-[1rem_1fr] gap-x-3 shrink-0 rounded-none border-x-0 border-t-0 border-b border-border/50 bg-amber-500/10 px-4 py-1.5"
              >
                <UiIcon name="alertTriangle" class="size-4 shrink-0 translate-y-0.5 text-current" />
                <AlertDescription
                  description={isolationSummary()}
                  class="text-xs text-amber-800 dark:text-amber-200"
                />
              </Alert>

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
                      <Empty
                        testID="html-preview-empty"
                        class="w-full rounded-lg border border-border/60 bg-muted/30 px-4 py-10"
                      >
                        <EmptyHeader>
                          <EmptyMedia variant="icon"><UiIcon name="fileWarning" class="size-6 shrink-0 text-foreground" /></EmptyMedia>
                          <EmptyTitle title="No safe static content to preview" />
                          <EmptyDescription description="Active elements, scripts, styles, and external resources were removed." />
                        </EmptyHeader>
                        <EmptyContent>
                          <UiButton
                            size="xs"
                            variant="secondary"
                            label="View source"
                            onPress={() => mode.set("source")}
                            testID="html-preview-view-source"
                          />
                        </EmptyContent>
                      </Empty>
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

              <Separator />

              <View class="shrink-0 flex-row items-center justify-between gap-2 bg-muted/25 px-4 py-2">
                <Text class="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                  No scripts · No network · No host files
                </Text>
                <If when={mode() === "preview"}>
                  <ButtonGroup accessibilityLabel="Preview zoom">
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
                  </ButtonGroup>
                </If>
              </View>
            </View>
          )}
        </If>
      </DialogContent>
    </Dialog>
  );
}
