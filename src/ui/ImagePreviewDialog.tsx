import type { ScrollRef } from "nsh";
import { Clipboard, cleanup, computed, effect, Image, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Dialog } from "nsh/base";

import { UiIcon, UiIconButton } from "./icons";
import { formatBytes } from "./logic";

export const IMAGE_PREVIEW_MIN_ZOOM = 1;
export const IMAGE_PREVIEW_MAX_ZOOM = 8;
export const IMAGE_PREVIEW_ZOOM_STEP = 1.5;

const DEFAULT_DIALOG_WIDTH = 720;
const DEFAULT_DIALOG_HEIGHT = 480;
const MIN_VIEWPORT_SIZE = 120;

export interface ImagePreviewItem {
  id: string;
  src: string | null;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface ImagePreviewDialogProps {
  open: boolean;
  items: readonly ImagePreviewItem[];
  initialIndex?: number;
  onClose: () => void;
  /** Optional explicit focus restoration hook (e.g. composer input when opener is a button without ref). */
  onRestoreFocus?: () => void;
}

export function clampPreviewZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return IMAGE_PREVIEW_MIN_ZOOM;
  return Math.min(IMAGE_PREVIEW_MAX_ZOOM, Math.max(IMAGE_PREVIEW_MIN_ZOOM, zoom));
}

export function stepPreviewZoom(zoom: number, direction: "in" | "out" | "reset"): number {
  if (direction === "reset") return IMAGE_PREVIEW_MIN_ZOOM;
  const current = clampPreviewZoom(zoom);
  const next =
    direction === "in"
      ? current * IMAGE_PREVIEW_ZOOM_STEP
      : current / IMAGE_PREVIEW_ZOOM_STEP;
  return clampPreviewZoom(Math.round(next * 100) / 100);
}

export function formatPreviewZoomPercent(zoom: number): string {
  return `${Math.round(clampPreviewZoom(zoom) * 100)}%`;
}

export function navigatePreviewIndex(current: number, total: number, delta: -1 | 1): number {
  if (total <= 0) return 0;
  return (((current + delta) % total) + total) % total;
}

export function computeFittedImageSize(
  natural: { width: number; height: number } | null,
  viewport: { width: number; height: number },
  mimeType?: string,
): { width: number; height: number } {
  const maxWidth = Math.max(MIN_VIEWPORT_SIZE, viewport.width);
  const maxHeight = Math.max(MIN_VIEWPORT_SIZE, viewport.height);
  if (
    natural === null ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0
  ) {
    return { width: maxWidth, height: maxHeight };
  }
  const allowUpscale = mimeType?.toLowerCase().split(";", 1)[0]?.trim() === "image/svg+xml";
  const scale = Math.min(
    allowUpscale ? Number.POSITIVE_INFINITY : 1,
    maxWidth / natural.width,
    maxHeight / natural.height,
  );
  return {
    width: Math.max(1, Math.round(natural.width * scale)),
    height: Math.max(1, Math.round(natural.height * scale)),
  };
}

export function ImagePreviewDialog(props: ImagePreviewDialogProps) {
  const activeIndex = signal(0);
  const zoom = signal(IMAGE_PREVIEW_MIN_ZOOM);
  const failedSrc = signal<string | null>(null);
  const naturalSize = signal<{ width: number; height: number } | null>(null);
  const viewportSize = signal({ width: DEFAULT_DIALOG_WIDTH, height: DEFAULT_DIALOG_HEIGHT });
  const copyState = signal<"idle" | "copied" | "failed">("idle");
  let scrollRef: ScrollRef | undefined;
  let wasOpen = false;
  let closing = false;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const clearCopyTimer = () => {
    if (copyTimer !== undefined) {
      clearTimeout(copyTimer);
      copyTimer = undefined;
    }
  };

  cleanup(clearCopyTimer);

  const resetViewState = () => {
    zoom.set(IMAGE_PREVIEW_MIN_ZOOM);
    failedSrc.set(null);
    naturalSize.set(null);
    copyState.set("idle");
    clearCopyTimer();
    scrollRef?.zoomTo({ scale: IMAGE_PREVIEW_MIN_ZOOM, animated: false });
    scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
  };

  effect(() => {
    const isOpen = props.open;
    const count = props.items.length;
    const initial = props.initialIndex ?? 0;
    if (isOpen && !wasOpen) {
      closing = false;
      activeIndex.set(count > 0 ? Math.max(0, Math.min(count - 1, initial)) : 0);
      resetViewState();
    } else if (isOpen && count > 0) {
      const current = untracked(() => activeIndex());
      if (current >= count) {
        activeIndex.set(count - 1);
        resetViewState();
      }
    } else if (!isOpen && wasOpen) {
      clearCopyTimer();
    }
    wasOpen = isOpen;
  });

  const currentItem = computed<ImagePreviewItem | null>(() => {
    const list = props.items;
    if (list.length === 0) return null;
    const idx = Math.max(0, Math.min(list.length - 1, activeIndex()));
    return list[idx] ?? null;
  });

  const currentDisplayIndex = computed(() => {
    const list = props.items;
    if (list.length === 0) return 0;
    return Math.max(0, Math.min(list.length - 1, activeIndex()));
  });

  const imageUnavailable = computed(() => {
    const item = currentItem();
    return item === null || item.src === null || failedSrc() === item.src;
  });

  const fittedSize = computed(() =>
    computeFittedImageSize(naturalSize(), viewportSize(), currentItem()?.mimeType),
  );

  const zoomPercentLabel = computed(() => formatPreviewZoomPercent(zoom()));

  const metaLine = computed(() => {
    const item = currentItem();
    if (item === null) return "";
    const parts: string[] = [];
    if (item.mimeType) parts.push(item.mimeType);
    if (item.sizeBytes !== undefined) parts.push(formatBytes(item.sizeBytes));
    return parts.join(" · ");
  });

  const requestClose = () => {
    if (!props.open || closing) return;
    closing = true;
    clearCopyTimer();
    props.onClose();
    queueMicrotask(() => {
      props.onRestoreFocus?.();
    });
  };

  const applyZoom = (direction: "in" | "out" | "reset") => {
    if (imageUnavailable()) return;
    const next = stepPreviewZoom(zoom(), direction);
    zoom.set(next);
    scrollRef?.zoomTo({ scale: next, animated: false });
    if (next === IMAGE_PREVIEW_MIN_ZOOM) {
      scrollRef?.scrollTo({ x: 0, y: 0, animated: false });
    }
  };

  const navigate = (delta: -1 | 1) => {
    const total = props.items.length;
    if (total <= 1) return;
    activeIndex.set(navigatePreviewIndex(currentDisplayIndex(), total, delta));
    resetViewState();
  };

  const copyImage = async () => {
    const item = currentItem();
    if (item === null || item.src === null || failedSrc() === item.src) return;
    clearCopyTimer();
    try {
      await Clipboard.writeImage(item.src);
      copyState.set("copied");
    } catch {
      copyState.set("failed");
    }
    copyTimer = setTimeout(() => {
      copyState.set("idle");
      copyTimer = undefined;
    }, 2000);
  };

  effect(() => {
    if (!props.open) return;
    cleanup(
      keymap.bind(
        {
          escape: () => requestClose(),
          plus: () => applyZoom("in"),
          "shift+plus": () => applyZoom("in"),
          minus: () => applyZoom("out"),
          "0": () => applyZoom("reset"),
          left: () => navigate(-1),
          right: () => navigate(1),
        },
        { when: "always", overFocused: true, repeat: false },
      ),
    );
  });

  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="dialog"
      closeOnEscape
      closeOnBackdropPress
      autoFocus
      accessibilityLabel="Image attachment preview"
      onCancel={requestClose}
      onOpenChange={({ open }) => {
        if (!open) requestClose();
      }}
      backdropClass="bg-black/70"
      backdropTestID="image-preview-backdrop"
      testID="image-preview-dialog"
      class="m-auto w-full max-w-4xl overflow-hidden rounded-xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
    >
      <If when={currentItem()}>
        {(item) => (
          <View class="gap-3 p-4">
            <View class="flex-row flex-wrap items-center gap-2 border-b border-border/60 pb-2.5">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  testID="image-preview-title"
                  class="truncate text-sm font-medium text-foreground"
                >
                  {props.items.length > 1
                    ? `${item().name} (${currentDisplayIndex() + 1}/${props.items.length})`
                    : item().name}
                </Text>
                <If when={metaLine() !== ""}>
                  <Text class="text-xs font-mono text-muted-foreground">{metaLine()}</Text>
                </If>
              </View>

              <View class="flex-row items-center gap-1">
                <If when={props.items.length > 1}>
                  <Button
                    accessibilityLabel="Previous image"
                    testID="image-preview-prev"
                    onPress={() => navigate(-1)}
                    class="h-7 w-7 items-center justify-center rounded-md border border-border/70 bg-background/70 text-foreground transition hover:bg-accent active:opacity-80"
                  >
                    <Text class="text-xs font-medium">‹</Text>
                  </Button>
                  <Button
                    accessibilityLabel="Next image"
                    testID="image-preview-next"
                    onPress={() => navigate(1)}
                    class="h-7 w-7 items-center justify-center rounded-md border border-border/70 bg-background/70 text-foreground transition hover:bg-accent active:opacity-80"
                  >
                    <Text class="text-xs font-medium">›</Text>
                  </Button>
                </If>

                <Button
                  accessibilityLabel="Zoom out"
                  disabled={imageUnavailable() || zoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                  testID="image-preview-zoom-out"
                  onPress={() => applyZoom("out")}
                  class="h-7 w-7 items-center justify-center rounded-md border border-border/70 bg-background/70 text-foreground transition hover:bg-accent active:opacity-80 disabled:opacity-35"
                >
                  <Text class="text-sm font-medium">−</Text>
                </Button>
                <Text
                  testID="image-preview-zoom-level"
                  class="min-w-11 text-center text-xs font-mono tabular-nums text-foreground"
                >
                  {zoomPercentLabel()}
                </Text>
                <Button
                  accessibilityLabel="Zoom in"
                  disabled={imageUnavailable() || zoom() >= IMAGE_PREVIEW_MAX_ZOOM}
                  testID="image-preview-zoom-in"
                  onPress={() => applyZoom("in")}
                  class="h-7 w-7 items-center justify-center rounded-md border border-border/70 bg-background/70 text-foreground transition hover:bg-accent active:opacity-80 disabled:opacity-35"
                >
                  <Text class="text-sm font-medium">+</Text>
                </Button>
                <UiIconButton
                  icon="rotateCcw"
                  size="sm"
                  accessibilityLabel="Reset zoom"
                  disabled={imageUnavailable() || zoom() <= IMAGE_PREVIEW_MIN_ZOOM}
                  onPress={() => applyZoom("reset")}
                  testID="image-preview-zoom-reset"
                />
                <UiIconButton
                  icon={copyState() === "copied" ? "check" : "copy"}
                  size="sm"
                  accessibilityLabel={
                    copyState() === "copied"
                      ? "Image copied"
                      : copyState() === "failed"
                        ? "Failed to copy image"
                        : "Copy image"
                  }
                  disabled={imageUnavailable()}
                  onPress={() => void copyImage()}
                  testID="image-preview-copy"
                />
                <UiIconButton
                  icon="x"
                  size="sm"
                  accessibilityLabel="Close image preview"
                  onPress={requestClose}
                  testID="image-preview-close"
                />
              </View>
            </View>

            <If when={copyState() === "failed"}>
              <Text testID="image-preview-copy-error" class="text-xs text-red-700 dark:text-red-300">
                Could not copy this image to the clipboard on this platform.
              </Text>
            </If>

            <View
              class="w-full items-center justify-center overflow-hidden rounded-lg bg-muted/30"
              onLayout={({ bounds }) => {
                if (!Number.isFinite(bounds.size.width) || bounds.size.width <= 0) return;
                const nextW = Math.max(MIN_VIEWPORT_SIZE, Math.min(820, Math.round(bounds.size.width)));
                const nextH = Math.max(MIN_VIEWPORT_SIZE, Math.min(540, Math.round(bounds.size.width * 0.68)));
                const current = untracked(() => viewportSize());
                if (current.width !== nextW || current.height !== nextH) {
                  viewportSize.set({ width: nextW, height: nextH });
                  if (untracked(() => zoom()) !== IMAGE_PREVIEW_MIN_ZOOM) {
                    applyZoom("reset");
                  }
                }
              }}
            >
              <If when={imageUnavailable()}>
                <View
                  role="alert"
                  testID="image-preview-error"
                  style={{ width: viewportSize().width, height: 220 }}
                  class="items-center justify-center gap-2 p-6"
                >
                  <UiIcon name="alertCircle" class="size-5 shrink-0 tint-red-600 dark:tint-red-400" />
                  <Text class="text-center text-sm text-foreground">
                    Image unavailable. The file could not be loaded or may have been removed.
                  </Text>
                </View>
              </If>
              <If when={!imageUnavailable()}>
                <Scroll
                  ref={(el) => {
                    scrollRef = el;
                  }}
                  minimumZoomScale={IMAGE_PREVIEW_MIN_ZOOM}
                  maximumZoomScale={IMAGE_PREVIEW_MAX_ZOOM}
                  zoomScale={zoom()}
                  zoomable
                  centerContent
                  style={{ width: viewportSize().width, height: viewportSize().height }}
                  testID="image-preview-scroll"
                >
                  <View
                    style={{ width: viewportSize().width, height: viewportSize().height }}
                    class="items-center justify-center"
                  >
                    <Image
                      src={item().src ?? ""}
                      accessibilityLabel={item().name}
                      onLoad={({ size }) => {
                        if (size.width > 0 && size.height > 0) {
                          naturalSize.set({ width: size.width, height: size.height });
                        }
                      }}
                      onError={() => failedSrc.set(item().src)}
                      style={{ width: fittedSize().width, height: fittedSize().height }}
                      class="rounded-md object-contain"
                      testID="image-preview-img"
                    />
                  </View>
                </Scroll>
              </If>
            </View>
          </View>
        )}
      </If>
    </Dialog>
  );
}
