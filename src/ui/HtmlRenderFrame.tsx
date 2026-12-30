import { computed, effect, Image, Scroll, signal, Text, View } from "nsh";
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
  Separator,
  Spinner,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import type { EnvironmentId } from "../contracts";
import type { ClientRegistry } from "../runtime/registry";
import { resolveAttachmentUrlState } from "./attachmentMedia";
import {
  formatConsoleSummary,
  formatHtmlRenderSize,
  formatViewportBadge,
  isHtmlRenderImageCard,
  resolveInlinePreviewHeight,
  type HtmlRenderCardData,
  type HtmlRenderConsoleMessage,
} from "./htmlRenderCards";
import { UiIcon, UiIconButton, HoverButton } from "./icons";
import { UiBadge, UiButton } from "./primitives";

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.25;

function consoleBadgeTone(card: HtmlRenderCardData): "danger" | "warning" | "neutral" {
  if (card.errorCount > 0) return "danger";
  if (card.warningCount > 0) return "warning";
  return "neutral";
}

function consoleMessageClass(msg: HtmlRenderConsoleMessage): string {
  if (msg.level === "error") return "text-destructive";
  if (msg.level === "warn") return "text-amber-700 dark:text-amber-300";
  return "text-muted-foreground";
}

export interface HtmlRenderFrameProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId | null;
  card: HtmlRenderCardData;
}

/**
 * Inline timeline card for completed `html_render` (PNG screenshot) and
 * `html_preview` (stored HTML artifact) tool calls. Uses `resolveAttachmentUrlState`
 * so E2E-pinned environments tunnel attachment bytes without placing bearer tokens
 * in query strings.
 */
export function HtmlRenderFrame(props: HtmlRenderFrameProps) {
  const expanded = signal(false);
  const imageFailedUrl = signal<string | null>(null);

  const isImage = computed(() => isHtmlRenderImageCard(props.card));
  const viewportBadge = computed(() =>
    formatViewportBadge(props.card.width, props.card.height),
  );
  const sizeLabel = computed(() => formatHtmlRenderSize(props.card.byteLength));
  const consoleSummary = computed(() => formatConsoleSummary(props.card));
  const previewHeight = computed(() => resolveInlinePreviewHeight(props.card));

  const mediaState = computed(() => {
    const envId = props.environmentId;
    if (!isImage() || envId === null) {
      return { status: "unavailable" as const, url: null };
    }
    return resolveAttachmentUrlState(
      props.registry,
      envId,
      props.card.attachmentId,
      "image/png",
    );
  });

  const resolvedUrl = computed(() => mediaState().url);
  const showImage = computed(
    () =>
      isImage() &&
      mediaState().status === "ready" &&
      resolvedUrl() !== null &&
      imageFailedUrl() !== resolvedUrl(),
  );

  effect(() => {
    props.card.attachmentId;
    imageFailedUrl.set(null);
  });

  return (
    <Card
      testID={`html-render-card-${props.card.attachmentId}`}
      class="my-1.5 gap-0 overflow-hidden rounded-lg border-border/70 bg-muted/25 py-0 shadow-none"
    >
      <View class="flex-row items-center justify-between gap-2 bg-muted/45 px-2.5 py-1.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <UiIcon
            name={isImage() ? "image" : "fileCode"}
            class="size-3.5 shrink-0 tint-muted-foreground"
          />
          <Text
            testID="html-render-title"
            class="min-w-0 truncate text-xs font-medium text-foreground"
          >
            {props.card.title}
          </Text>
          <If when={viewportBadge() !== null}>
            <Badge
              variant="outline"
              label={viewportBadge()!}
              testID="html-render-viewport"
              class="shrink-0 rounded px-1.5 py-0 font-mono text-[10px] font-normal text-muted-foreground"
            />
          </If>
          <If when={consoleSummary() !== null}>
            <UiBadge
              label={consoleSummary()!}
              tone={consoleBadgeTone(props.card)}
              testID="html-render-console-badge"
            />
          </If>
        </View>
        <View class="shrink-0 flex-row items-center gap-1">
          <Tooltip
            side="top"
            delayDuration={400}
            trigger={
              <HoverButton
                variant="outline"
                size="xs"
                label="Expand"
                accessibilityLabel={`Expand ${props.card.title}`}
                onPress={() => expanded.set(true)}
                testID={`html-render-expand-${props.card.attachmentId}`}
                class="h-6 px-2 text-xs"
                leading={<UiIcon name="arrowUpRight" class="size-3 shrink-0 text-current" />}
               />
            }
          >
            <TooltipContent text="Open full-size view" />
          </Tooltip>
        </View>
      </View>

      <Separator class="bg-border/50" />

      <If when={isImage()}>
        <View
          role="button"
          focusable
          accessibilityLabel={`Open full-size preview for ${props.card.title}`}
          onPress={() => expanded.set(true)}
          class="w-full items-center justify-center bg-background/60 p-2 hover:bg-background/80"
        >
          <If when={showImage()}>
            <Image
              src={resolvedUrl() ?? ""}
              accessibilityLabel={props.card.title}
              style={{ width: "100%", maxHeight: previewHeight() }}
              class="rounded border border-border/50 object-contain"
              onError={() => imageFailedUrl.set(resolvedUrl())}
              testID={`html-render-image-${props.card.attachmentId}`}
            />
          </If>
          <If when={!showImage() && mediaState().status === "loading"}>
            <View class="flex-row items-center gap-2 py-6">
              <Spinner class="size-3.5 text-muted-foreground" />
              <Text class="text-xs text-muted-foreground">Loading rendered preview…</Text>
            </View>
          </If>
          <If
            when={
              !showImage() &&
              mediaState().status !== "loading"
            }
          >
            <View class="flex-row items-center gap-1.5 py-4">
              <UiIcon name="alertTriangle" class="size-3.5 shrink-0 tint-muted-foreground" />
              <Text class="text-xs text-muted-foreground">
                {props.environmentId === null
                  ? "Preview unavailable while disconnected."
                  : "Unable to load rendered PNG preview."}
              </Text>
            </View>
          </If>
        </View>
      </If>

      <If when={!isImage()}>
        <View class="flex-row items-center justify-between gap-2 px-3 py-2">
          <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-2">
            <Text class="text-xs text-muted-foreground">Stored HTML artifact</Text>
            <If when={sizeLabel() !== null}>
              <Text class="font-mono text-xs text-muted-foreground">{sizeLabel()!}</Text>
            </If>
            <Text class="truncate font-mono text-[11px] text-muted-foreground/80">
              {props.card.attachmentUrl}
            </Text>
          </View>
        </View>
      </If>

      <HtmlRenderDialog
        open={expanded()}
        card={props.card}
        imageUrl={showImage() ? resolvedUrl() : null}
        imageStatus={mediaState().status}
        onClose={() => expanded.set(false)}
      />
    </Card>
  );
}

export interface HtmlRenderDialogProps {
  open: boolean;
  card: HtmlRenderCardData;
  imageUrl: string | null;
  imageStatus: "ready" | "loading" | "error" | "unavailable";
  onClose: () => void;
}

export function HtmlRenderDialog(props: HtmlRenderDialogProps) {
  const zoom = signal(1);
  const consoleOpen = signal(false);
  const viewportBadge = computed(() =>
    formatViewportBadge(props.card.width, props.card.height),
  );
  const sizeLabel = computed(() => formatHtmlRenderSize(props.card.byteLength));
  const consoleSummary = computed(() => formatConsoleSummary(props.card));
  const isImage = computed(() => isHtmlRenderImageCard(props.card));

  effect(() => {
    if (props.open) {
      zoom.set(1);
      consoleOpen.set(props.card.errorCount > 0 || props.card.warningCount > 0);
    }
  });

  const displayWidth = computed(() => {
    const baseWidth = Math.min(1144, props.card.width ?? 800);
    return Math.round(baseWidth * zoom());
  });

  return (
    <Dialog
      open={props.open}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        class="w-full max-w-5xl gap-0 overflow-hidden border-border/80 bg-popover p-0 shadow-2xl sm:max-w-5xl"
      >
        <View
          testID="html-render-dialog"
          class="flex-col"
          style={{ height: 620 }}
        >
          <View class="shrink-0 flex-row items-center justify-between gap-2 px-4 py-2.5">
            <DialogHeader class="min-w-0 flex-1 flex-row items-center gap-2">
              <UiIcon
                name={isImage() ? "image" : "fileCode"}
                class="size-4 shrink-0 tint-muted-foreground"
              />
              <DialogTitle
                text={props.card.title}
                class="truncate text-sm font-medium text-foreground"
              />
              <If when={viewportBadge() !== null}>
                <Badge
                  variant="outline"
                  label={viewportBadge()!}
                  class="shrink-0 font-mono text-xs font-normal text-muted-foreground"
                />
              </If>
              <If when={sizeLabel() !== null}>
                <Text class="shrink-0 font-mono text-xs text-muted-foreground">
                  {sizeLabel()!}
                </Text>
              </If>
            </DialogHeader>
            <View class="shrink-0 flex-row items-center gap-1.5">
              <If when={consoleSummary() !== null}>
                <UiButton
                  size="xs"
                  variant={consoleOpen() ? "secondary" : "ghost"}
                  label={consoleSummary()!}
                  onPress={() => consoleOpen.update((v) => !v)}
                  testID="html-render-dialog-console-toggle"
                />
              </If>
              <UiIconButton
                icon="x"
                size="sm"
                accessibilityLabel="Close HTML render dialog"
                onPress={props.onClose}
                testID="html-render-dialog-close"
              />
            </View>
          </View>

          <Separator />

          <Scroll class="flex-1 min-h-0" contentClass="p-4">
            <View class="w-full items-center gap-3">
              <If when={isImage() && props.imageUrl !== null}>
                <Image
                  src={props.imageUrl ?? ""}
                  accessibilityLabel={props.card.title}
                  style={{ width: displayWidth() }}
                  class="rounded-lg border border-border/70 bg-background object-contain shadow-sm"
                  testID="html-render-dialog-image"
                />
              </If>
              <If when={isImage() && props.imageUrl === null}>
                <View class="items-center justify-center py-12">
                  <If when={props.imageStatus === "loading"}>
                    <View class="flex-row items-center gap-2">
                      <Spinner class="size-4 text-muted-foreground" />
                      <Text class="text-sm text-muted-foreground">Loading rendered PNG…</Text>
                    </View>
                  </If>
                  <If when={props.imageStatus !== "loading"}>
                    <Text class="text-sm text-muted-foreground">
                      Rendered image is unavailable for this connection.
                    </Text>
                  </If>
                </View>
              </If>
              <If when={!isImage()}>
                <Alert class="grid-cols-[1rem_1fr] gap-x-3 w-full">
                  <UiIcon name="info" class="size-4 shrink-0 translate-y-0.5 text-current" />
                  <AlertDescription
                    description={`HTML preview artifact stored at ${props.card.attachmentUrl}. Run html_render to capture a static PNG screenshot.`}
                  />
                </Alert>
              </If>

              <If when={props.card.consoleMessages.length > 0 && consoleOpen()}>
                <View class="w-full gap-1 rounded-lg border border-border/70 bg-muted/40 p-3">
                  <Text class="text-xs font-medium text-foreground">
                    {`Console messages (${props.card.consoleMessages.length})`}
                  </Text>
                  <Each of={props.card.consoleMessages} key={(_, idx) => String(idx)}>
                    {(msg) => (
                      <Text class={`font-mono text-xs leading-relaxed ${consoleMessageClass(msg())}`}>
                        {`[${msg().level}] ${msg().text}`}
                      </Text>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </Scroll>

          <Separator />

          <View class="shrink-0 flex-row items-center justify-between gap-2 bg-muted/25 px-4 py-2">
            <Text class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
              {props.card.imagePath ?? props.card.attachmentUrl}
            </Text>
            <If when={isImage()}>
              <ButtonGroup accessibilityLabel="Render zoom">
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="−"
                  accessibilityLabel="Zoom out"
                  disabled={zoom() <= ZOOM_MIN}
                  onPress={() => zoom.update((z) => Math.max(ZOOM_MIN, z - ZOOM_STEP))}
                  testID="html-render-dialog-zoom-out"
                />
                <UiButton
                  size="xs"
                  variant="secondary"
                  label={`${Math.round(zoom() * 100)}%`}
                  accessibilityLabel="Reset zoom"
                  onPress={() => zoom.set(1)}
                  testID="html-render-dialog-zoom-reset"
                  mono
                />
                <UiButton
                  size="xs"
                  variant="ghost"
                  label="+"
                  accessibilityLabel="Zoom in"
                  disabled={zoom() >= ZOOM_MAX}
                  onPress={() => zoom.update((z) => Math.min(ZOOM_MAX, z + ZOOM_STEP))}
                  testID="html-render-dialog-zoom-in"
                />
              </ButtonGroup>
            </If>
          </View>
        </View>
      </DialogContent>
    </Dialog>
  );
}
