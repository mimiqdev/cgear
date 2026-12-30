// Upstream reference: /tmp/t3code @ 739704f19f2800bba80974f4b0fb28f8ecee43d6
// - apps/web/src/components/preview/PreviewView.tsx
// - apps/web/src/components/preview/PreviewChromeRow.tsx
// - apps/web/src/browser/BrowserDeviceToolbar.tsx
// - apps/web/src/browser/browserDeviceToolbarState.ts
// - apps/web/src/browser/BrowserViewportResizeHandles.tsx
// - apps/web/src/browser/useBrowserViewportResize.ts
// - apps/web/src/lib/previewFocus.ts
import {
  cleanup,
  computed,
  effect,
  keymap,
  untracked,
  signal,
  Text,
  View,
  WebView,
  windowSize,
  type Accessor,
  type GestureResponderEvent,
  type InputRef,
  type KeyEvent,
  type ViewStyle,
  type WebViewRef,
} from "nsh";
import { Input } from "nsh/base";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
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
} from "nsh-shadcn";
import type { ClientRegistry } from "../runtime";
import { UiIcon, HoverButton } from "./icons";
import { isTopicLeadThread, resolveEffectiveProjectId } from "./topicUiLogic";
import { CompactSelect } from "./primitives";
import { resolvePreviewTarget, type PreviewTarget, type ScriptPreviewRequest } from "./previewTarget";
import { resolveSyncedPreview } from "./previewSync";
import {
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_VIEWPORT_MAX_DIMENSION,
  PREVIEW_VIEWPORT_MIN_DIMENSION,
  PREVIEW_VIEWPORT_PRESETS,
  PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE,
  PREVIEW_VIEWPORT_SELECTED_CUSTOM,
  PREVIEW_VIEWPORT_SELECTED_RESPONSIVE,
  isStackedPreviewToolbar,
  loadPreviewViewportPreference,
  parsePreviewViewportDimension,
  previewViewportSelectedValue,
  previewViewportTriggerLabel,
  resolvePreviewViewport,
  resolvePreviewViewportDraft,
  resolvePreviewViewportLayout,
  resolvePreviewViewportResizeArea,
  resizePreviewFreeformViewport,
  resizePreviewViewportByKey,
  resizePreviewViewportFromRail,
  rotatePreviewViewport,
  savePreviewViewportPreference,
  showPreviewToolbarDimensionsLabel,
  type FixedPreviewViewportSetting,
  type PreviewViewportLayout,
  type PreviewViewportPresetId,
  type PreviewViewportResizeDirection,
  type PreviewViewportSetting,
  type PreviewViewportSize,
} from "./previewViewport";

type PreviewViewportResizeHandleKind = "horizontal" | "vertical" | "corner";

interface PreviewViewportResizeHandleDefinition {
  readonly direction: PreviewViewportResizeDirection;
  readonly label: string;
  readonly kind: PreviewViewportResizeHandleKind;
}

const PREVIEW_VIEWPORT_RESIZE_HANDLE_DEFINITIONS: readonly PreviewViewportResizeHandleDefinition[] = [
  { direction: "north", label: "Resize browser viewport from top edge", kind: "horizontal" },
  {
    direction: "northeast",
    label: "Resize browser viewport from top-right corner",
    kind: "corner",
  },
  { direction: "east", label: "Resize browser viewport from right edge", kind: "vertical" },
  {
    direction: "southeast",
    label: "Resize browser viewport from bottom-right corner",
    kind: "corner",
  },
  { direction: "south", label: "Resize browser viewport from bottom edge", kind: "horizontal" },
  {
    direction: "southwest",
    label: "Resize browser viewport from bottom-left corner",
    kind: "corner",
  },
  { direction: "west", label: "Resize browser viewport from left edge", kind: "vertical" },
  {
    direction: "northwest",
    label: "Resize browser viewport from top-left corner",
    kind: "corner",
  },
];

interface PreviewViewportDragState {
  readonly direction: PreviewViewportResizeDirection;
  readonly identifier: number;
  readonly startX: number;
  readonly startY: number;
  readonly startWidth: number;
  readonly startHeight: number;
  readonly width: number;
  readonly height: number;
  readonly available: PreviewViewportSize;
  readonly dragZoomFactor: number;
}

const PREVIEW_VIEWPORT_RESIZE_CAPTURE_KEYS: readonly string[] = [
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "shift+ArrowLeft",
  "shift+ArrowRight",
  "shift+ArrowUp",
  "shift+ArrowDown",
];

function previewViewportResizeHandleStyle(
  direction: PreviewViewportResizeDirection,
  layout: PreviewViewportLayout,
): ViewStyle {
  const rail = PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE;
  const north = direction.includes("north");
  const south = direction.includes("south");
  const west = direction.includes("west");
  const east = direction.includes("east");
  const horizontalEdge = direction === "north" || direction === "south";
  const verticalEdge = direction === "east" || direction === "west";
  const width = horizontalEdge ? layout.width : rail;
  const height = verticalEdge ? layout.height : rail;
  const left = west ? -rail : east ? layout.width : 0;
  const top = north ? -rail : south ? layout.height : 0;
  const cursor = horizontalEdge
    ? "ns-resize"
    : verticalEdge
      ? "ew-resize"
      : (north && west) || (south && east)
        ? "nwse-resize"
        : "nesw-resize";
  return {
    position: "absolute",
    left,
    top,
    width,
    height,
    cursor,
    zIndex: horizontalEdge || verticalEdge ? 20 : 30,
  };
}

interface PreviewViewportResizeHandleCallbacks {
  readonly onKeyDown: (direction: PreviewViewportResizeDirection, event: KeyEvent) => void;
  readonly onStartShouldSetResponder: (
    direction: PreviewViewportResizeDirection,
    event: GestureResponderEvent,
  ) => boolean;
  readonly onResponderGrant: (
    direction: PreviewViewportResizeDirection,
    event: GestureResponderEvent,
  ) => boolean;
  readonly onResponderMove: (
    direction: PreviewViewportResizeDirection,
    event: GestureResponderEvent,
  ) => void;
  readonly onResponderRelease: (
    direction: PreviewViewportResizeDirection,
    event: GestureResponderEvent,
  ) => void;
  readonly onResponderTerminate: (
    direction: PreviewViewportResizeDirection,
    event: GestureResponderEvent,
  ) => void;
}

function PreviewViewportResizeHandle(
  props: PreviewViewportResizeHandleDefinition &
    PreviewViewportResizeHandleCallbacks & {
      readonly layout: Accessor<PreviewViewportLayout>;
      readonly activeDirection: Accessor<PreviewViewportResizeDirection | null>;
    },
) {
  const active = () => props.activeDirection() === props.direction;
  return (
    <View
      testID={`preview-viewport-resize-${props.direction}`}
      role="button"
      focusable={true}
      captureKeys={PREVIEW_VIEWPORT_RESIZE_CAPTURE_KEYS}
      accessibilityLabel={`${props.label}. Use arrow keys to resize.`}
      accessibilityHint="Use arrow keys to resize"
      class="absolute items-center justify-center border-0 bg-transparent p-0 outline-none hover:bg-foreground/5 focus-visible:bg-foreground/5"
      classList={{ "bg-foreground/10": active() }}
      style={previewViewportResizeHandleStyle(props.direction, props.layout())}
      onKeyDown={(event) => props.onKeyDown(props.direction, event)}
      onStartShouldSetResponder={(event) =>
        props.onStartShouldSetResponder(props.direction, event)
      }
      onResponderGrant={(event) => props.onResponderGrant(props.direction, event)}
      onResponderMove={(event) => props.onResponderMove(props.direction, event)}
      onResponderRelease={(event) => props.onResponderRelease(props.direction, event)}
      onResponderTerminate={(event) => props.onResponderTerminate(props.direction, event)}
      onResponderTerminationRequest={() => false}
    >
      <View class="items-center justify-center" style={{ pointerEvents: "none" }}>
        <If when={props.kind === "vertical"}>
          <View class="flex-row gap-px">
            <View
              class="h-6 w-px rounded-full bg-muted-foreground/55"
              classList={{ "bg-foreground": active() }}
            />
            <View
              class="h-6 w-px rounded-full bg-muted-foreground/55"
              classList={{ "bg-foreground": active() }}
            />
          </View>
        </If>
        <If when={props.kind === "horizontal"}>
          <View class="flex-col gap-px">
            <View
              class="h-px w-6 rounded-full bg-muted-foreground/55"
              classList={{ "bg-foreground": active() }}
            />
            <View
              class="h-px w-6 rounded-full bg-muted-foreground/55"
              classList={{ "bg-foreground": active() }}
            />
          </View>
        </If>
        <If when={props.kind === "corner"}>
          <View class="relative size-3">
            <View
              class="absolute h-px w-3 rounded-full bg-muted-foreground/55"
              style={{ left: 0, bottom: 3, transform: [{ rotate: "-45deg" }] }}
              classList={{ "bg-foreground": active() }}
            />
            <View
              class="absolute h-px w-2 rounded-full bg-muted-foreground/55"
              style={{ left: 5, bottom: 0, transform: [{ rotate: "-45deg" }] }}
              classList={{ "bg-foreground": active() }}
            />
          </View>
        </If>
      </View>
    </View>
  );
}

function PreviewViewportResizeHandles(
  props: PreviewViewportResizeHandleCallbacks & {
    readonly layout: Accessor<PreviewViewportLayout>;
    readonly activeDirection: Accessor<PreviewViewportResizeDirection | null>;
  },
) {
  return (
    <Each
      of={PREVIEW_VIEWPORT_RESIZE_HANDLE_DEFINITIONS}
      key={(handle) => handle.direction}
    >
      {(handle) => (
        <PreviewViewportResizeHandle
          direction={handle().direction}
          label={handle().label}
          kind={handle().kind}
          layout={props.layout}
          activeDirection={props.activeDirection}
          onKeyDown={props.onKeyDown}
          onStartShouldSetResponder={props.onStartShouldSetResponder}
          onResponderGrant={props.onResponderGrant}
          onResponderMove={props.onResponderMove}
          onResponderRelease={props.onResponderRelease}
          onResponderTerminate={props.onResponderTerminate}
        />
      )}
    </Each>
  );
}

const PREVIEW_VIEWPORT_SELECT_ITEMS = [
  {
    value: PREVIEW_VIEWPORT_SELECTED_RESPONSIVE,
    title: "Responsive",
  },
  {
    value: PREVIEW_VIEWPORT_SELECTED_CUSTOM,
    title: "Custom size",
  },
  ...PREVIEW_VIEWPORT_PRESETS.map((preset) => ({
    value: preset.id,
    title: `${preset.label} (${preset.detail})`,
    group: "Standard",
  })),
];

const VIEWPORT_INPUT_CLASS =
  "h-6 rounded-md border border-input bg-background px-1.5 text-center font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring";

function PreviewViewportPresetSelect(props: {
  value: Accessor<string>;
  label: Accessor<string>;
  onChange: (value: string | null) => void;
}) {
  return (
    <CompactSelect
      size="xs"
      items={PREVIEW_VIEWPORT_SELECT_ITEMS}
      value={props.value()}
      placeholder={props.label()}
      onValueChange={({ value }) => props.onChange(value)}
      accessibilityLabel="Browser device preset"
      testID="preview-viewport-preset"
      class="w-full"
      contentClass="min-w-56"
    />
  );
}

function PreviewViewportDimensionInputs(props: {
  stacked: Accessor<boolean>;
  width: Accessor<string>;
  height: Accessor<string>;
  invalid: Accessor<boolean>;
  onWidthChange: (value: string) => void;
  onHeightChange: (value: string) => void;
  onWidthSubmit: () => void;
  onHeightSubmit: () => void;
}) {
  return (
    <>
      <Input
        testID="preview-viewport-width"
        accessibilityLabel="Viewport width"
        accessibilityState={{ invalid: props.invalid() }}
        keyboardType="numeric"
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        value={props.width()}
        onChange={({ value }) => props.onWidthChange(value)}
        onSubmit={() => props.onWidthSubmit()}
        onBlur={() => props.onWidthSubmit()}
        style={{ width: props.stacked() ? 52 : 56 }}
        class={VIEWPORT_INPUT_CLASS}
        classList={{ "border-red-500 focus:border-red-500": props.invalid() }}
      />
      <Text class="text-xs text-muted-foreground">×</Text>
      <Input
        testID="preview-viewport-height"
        accessibilityLabel="Viewport height"
        accessibilityState={{ invalid: props.invalid() }}
        keyboardType="numeric"
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        value={props.height()}
        onChange={({ value }) => props.onHeightChange(value)}
        onSubmit={() => props.onHeightSubmit()}
        onBlur={() => props.onHeightSubmit()}
        style={{ width: props.stacked() ? 52 : 56 }}
        class={VIEWPORT_INPUT_CLASS}
        classList={{ "border-red-500 focus:border-red-500": props.invalid() }}
      />
    </>
  );
}

function PreviewViewportToolbar(props: {
  stacked: Accessor<boolean>;
  showDimensionsLabel: Accessor<boolean>;
  selectedValue: Accessor<string>;
  label: Accessor<string>;
  width: Accessor<string>;
  height: Accessor<string>;
  invalid: Accessor<boolean>;
  locked: Accessor<boolean>;
  fillsPanel: Accessor<boolean>;
  onSelect: (value: string | null) => void;
  onWidthChange: (value: string) => void;
  onHeightChange: (value: string) => void;
  onSubmit: () => void;
  onToggleAspectRatio: () => void;
  onRotate: () => void;
  onFit: () => void;
}) {
  const dimensions = (
    <PreviewViewportDimensionInputs
      stacked={props.stacked}
      width={props.width}
      height={props.height}
      invalid={props.invalid}
      onWidthChange={props.onWidthChange}
      onHeightChange={props.onHeightChange}
      onWidthSubmit={props.onSubmit}
      onHeightSubmit={props.onSubmit}
    />
  );
  const lockButton = (
    <Button
      size="xs"
      variant={props.locked() ? "secondary" : "ghost"}
      label={props.locked() ? "Unlock" : "Lock"}
      accessibilityLabel={
        props.locked() ? "Unlock viewport aspect ratio" : "Lock viewport aspect ratio"
      }
      accessibilityState={{ selected: props.locked() }}
      testID="preview-viewport-lock"
      class="h-6 px-2 text-xs"
      onPress={() => props.onToggleAspectRatio()}
    />
  );
  const rotateButton = (
    <Button
      size="xs"
      variant="ghost"
      label="Rotate"
      accessibilityLabel="Rotate viewport"
      testID="preview-viewport-rotate"
      class="h-6 px-2 text-xs"
      onPress={() => props.onRotate()}
    />
  );
  const fitButton = (
    <Button
      size="xs"
      variant={props.fillsPanel() ? "secondary" : "ghost"}
      label="Fit"
      accessibilityLabel="Fit viewport to panel"
      accessibilityState={{ selected: props.fillsPanel() }}
      testID="preview-viewport-fit"
      class="h-6 px-2 text-xs"
      onPress={() => props.onFit()}
    />
  );
  return (
    <View
      testID="preview-viewport-toolbar"
      role="toolbar"
      accessibilityLabel="Browser device toolbar"
      class="shrink-0 gap-1 rounded-md border border-border/60 bg-muted/30 p-1"
    >
      <If when={props.stacked()}>
        <View class="gap-1">
          <View class="flex-row items-center gap-1">
            <View class="flex-1 min-w-0">
              <PreviewViewportPresetSelect
                value={props.selectedValue}
                label={props.label}
                onChange={props.onSelect}
              />
            </View>
            {rotateButton}
            {fitButton}
          </View>
          <View class="flex-row items-center gap-1">
            {dimensions}
            {lockButton}
          </View>
        </View>
      </If>
      <If when={!props.stacked()}>
        <View class="flex-row items-center gap-1">
          <If when={props.showDimensionsLabel()}>
            <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">Dimensions</Text>
          </If>
          <View
            class="shrink-0"
            style={{ width: props.showDimensionsLabel() ? 156 : 132, maxWidth: 180 }}
          >
            <PreviewViewportPresetSelect
              value={props.selectedValue}
              label={props.label}
              onChange={props.onSelect}
            />
          </View>
          {dimensions}
          {lockButton}
          {rotateButton}
          <View class="flex-1" />
          {fitButton}
        </View>
      </If>
    </View>
  );
}

export function PreviewPanel(props: {
  registry: ClientRegistry;
  requestedPreview?: ScriptPreviewRequest | null;
  onPreviewOpened?: () => void;
}) {
  const context = computed(() => {
    const registry = props.registry;
    const env = registry.activeEnvironmentId();
    const thread = registry.activeThreadId();
    const profile = registry.environments().find(p => p.environmentId === env);
    if (!thread || !env || !profile) return { message: "Select a thread.", rows: [] };
    const allowed = registry.hasSessionScope(env, "preview:operate");
    if (registry.getStore(env)?.connectionState() !== "connected")
      return { message: "Preview disconnected. Reconnect to open a page.", rows: [] };
    if (!allowed) return { message: "Preview requires preview:operate permission.", rows: [] };
    const { host, port, sessionId } = profile;
    return {
      message: "",
      rows: [
        {
          env,
          thread,
          host,
          port,
          // Keep 5-part key matching previewTarget.ts:scriptPreviewRequest().
          key: JSON.stringify([env, thread, host, port, sessionId]),
        },
      ],
    };
  });
  return (
    <View class="flex-1 min-h-0">
      <If when={!!context().message}>
        <Empty class="flex-1 border-0 py-10">
          <EmptyHeader class="gap-1.5">
            <EmptyMedia variant="icon" class="size-8 rounded-md">
              <UiIcon name="monitor" class="size-4 tint-muted-foreground" />
            </EmptyMedia>
            <EmptyTitle title="Preview unavailable" class="text-xs font-medium" />
            <EmptyDescription description={context().message} class="text-xs" />
          </EmptyHeader>
        </Empty>
      </If>
      <Each of={context().rows} key={row => row.key}>
        {row => {
          const { env, thread, host, port } = row();
          const effectiveProjectId = computed(() => {
            const store = props.registry.getStore(env);
            const activeThread =
              store?.activeThreadDetail()?.thread.id === thread
                ? store.activeThreadDetail()!.thread
                : (store?.threads().find((entry) => entry.id === thread) ?? null);
            const topic = store?.getTopicByLeadThreadId(thread) ?? null;
            return resolveEffectiveProjectId({
              thread: activeThread,
              topicByLeadThread: topic,
              projects: store?.projects(),
              fallbackProjectId: null,
            });
          });
          const needsBoundProject = computed(() => {
            const store = props.registry.getStore(env);
            const topic = store?.getTopicByLeadThreadId(thread) ?? null;
            return (
              isTopicLeadThread({ threadId: thread, topicByLeadThread: topic }) &&
              effectiveProjectId() === null
            );
          });
          // Track a primitive key so streamed thread-detail updates never abort script fetches.
          const scriptsScopeKey = computed(() =>
            needsBoundProject() ? "unbound" : `bound:${effectiveProjectId() ?? ""}`,
          );
          const controller = new AbortController();
          const address = signal("");
          const error = signal("");
          const choices = signal<string[]>([]);
          const scriptsError = signal(false);
          const history = signal<PreviewTarget[]>([]);
          const index = signal(-1);
          const loading = signal(false);
          const frames = signal<Array<PreviewTarget & { id: number }>>([]);
          const viewport = signal<PreviewViewportSetting>(FILL_PREVIEW_VIEWPORT);
          const aspectRatio = signal<number | null>(null);
          const drag = signal<PreviewViewportDragState | null>(null);
          const draft = signal<{ width: string; height: string; axis: "width" | "height" } | null>(null);
          const viewportArea = signal({ width: 0, height: 0 });
          const panelWidth = signal(0);
          const panelFocused = signal(false);
          const agentSyncedBadge = signal(false);
          let lastSyncedKey: string | null = null;
          let addressInputRef: InputRef | null = null;
          let webViewRef: WebViewRef | null = null;
          let generation = 0;
          let disposed = false;
          let preferenceTouched = false;
          cleanup(() => {
            disposed = true;
            controller.abort();
            drag.set(null);
          });
          const resolve = (raw: string) => resolvePreviewTarget(raw, host, port);
          const effectiveViewport = computed<PreviewViewportSetting>(() => {
            const activeDrag = drag();
            if (!activeDrag) return viewport();
            return {
              _tag: "freeform",
              width: activeDrag.width,
              height: activeDrag.height,
            };
          });
          const stackedToolbar = computed(() =>
            isStackedPreviewToolbar(panelWidth() > 0 ? panelWidth() : windowSize().width),
          );
          const dimensionsLabel = computed(() =>
            showPreviewToolbarDimensionsLabel(panelWidth() > 0 ? panelWidth() : windowSize().width),
          );
          const effectiveFixedSize = computed(() => {
            const current = effectiveViewport();
            if (current._tag !== "fill") return { width: current.width, height: current.height };
            const area = viewportArea();
            const width = Math.round(area.width);
            const height = Math.round(area.height);
            return {
              width: width > 0 ? width : 1280,
              height: height > 0 ? height : 800,
            };
          });
          const presentedSize = computed(() => draft() ?? {
            width: String(effectiveFixedSize().width),
            height: String(effectiveFixedSize().height),
          });
          const presentedWidth = computed(() => presentedSize().width);
          const presentedHeight = computed(() => presentedSize().height);
          const draftResolution = computed(() =>
            resolvePreviewViewportDraft({
              widthText: presentedWidth(),
              heightText: presentedHeight(),
              axis: draft()?.axis,
              aspectRatio: aspectRatio(),
            }),
          );
          const dirtyDraft = computed(() => {
            if (!draft() || !draftResolution().valid) return false;
            const current = effectiveFixedSize();
            return (
              draftResolution().width !== current.width ||
              draftResolution().height !== current.height
            );
          });
          const viewportLayout = computed(() =>
            resolvePreviewViewportLayout(viewportArea(), effectiveViewport()),
          );
          const hostStyle = computed(() => ({
            padding: viewportLayout().fillsPanel ? 0 : PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE,
          }));
          const stageClass = computed(() =>
            viewportLayout().fillsPanel
              ? "relative flex-1 w-full min-h-0"
              : "relative shrink-0",
          );
          const stageStyle = computed(() => {
            const layout = viewportLayout();
            return layout.fillsPanel
              ? undefined
              : { width: layout.width, height: layout.height };
          });
          const frameClass = computed(() =>
            viewportLayout().fillsPanel ? "flex-1 w-full min-h-0" : "overflow-hidden",
          );
          const frameStyle = computed(() => {
            const layout = viewportLayout();
            return layout.fillsPanel
              ? undefined
              : { width: layout.width, height: layout.height };
          });
          const pageClass = computed(() =>
            viewportLayout().fillsPanel ? "flex-1 w-full" : "shrink-0",
          );
          const pageStyle = computed(() => {
            const current = effectiveViewport();
            if (current._tag === "fill") return undefined;
            const layout = viewportLayout();
            return {
              width: current.width,
              height: current.height,
              transform: [{ scale: layout.scale }],
              transformOrigin: "top left",
            };
          });
          const selectedViewportValue = computed(() =>
            previewViewportSelectedValue(effectiveViewport()),
          );
          const viewportLabel = computed(() => previewViewportTriggerLabel(effectiveViewport()));
          const locked = computed(() => aspectRatio() !== null);
          const draftInvalid = computed(() => draft() !== null && !draftResolution().valid);
          const viewportFillsPanel = computed(() => effectiveViewport()._tag === "fill");
          const activeResizeDirection = computed<PreviewViewportResizeDirection | null>(
            () => drag()?.direction ?? null,
          );

          effect(() => {
            if (!panelFocused()) return;
            cleanup(keymap.bind("mod+l", () => {
              addressInputRef?.focus();
            }, { when: "always", repeat: false }));
          });

          effect(() => {
            const scopeKey = scriptsScopeKey();
            choices.set([]);
            scriptsError.set(false);
            if (scopeKey === "unbound") return;
            const scriptsController = new AbortController();
            void props.registry.listProjectScripts(env, thread, scriptsController.signal).then(result => {
              if (controller.signal.aborted || scriptsController.signal.aborted) return;
              const urls = result.scripts.flatMap(script => {
                const target = script.previewUrl && resolve(script.previewUrl);
                return target ? [target.url] : [];
              });
              choices.set([...new Set(urls)]);
            }).catch(() => {
              if (!controller.signal.aborted && !scriptsController.signal.aborted) scriptsError.set(true);
            });
            cleanup(() => scriptsController.abort());
          });

          void props.registry.fetchThreadPreview(env, thread, controller.signal).catch(() => undefined);

          effect(() => {
            const synced = props.registry.getThreadPreviewState(env, thread);
            if (controller.signal.aborted) return;
            const decision = resolveSyncedPreview(synced, {
              hasPreviewOperate: props.registry.hasSessionScope(env, "preview:operate"),
              host,
              serverPort: port,
              lastAppliedKey: lastSyncedKey,
            });
            if (!decision) {
              if (!synced || !synced.active) {
                agentSyncedBadge.set(false);
              }
              return;
            }
            if (decision.shouldOpen) {
              lastSyncedKey = decision.syncKey;
              agentSyncedBadge.set(true);
              untracked(() => open(decision.target.url));
            }
          });

          function persistViewportPreference(
            setting: PreviewViewportSetting,
            ratio: number | null,
          ) {
            if (disposed || controller.signal.aborted) return;
            void savePreviewViewportPreference(env, thread, {
              viewport: setting,
              aspectRatio: ratio,
            });
          }
          function clearDraft() {
            draft.set(null);
          }
          function applyFixed(
            next: FixedPreviewViewportSetting,
            nextAspectRatio: number | null = aspectRatio(),
          ) {
            if (disposed || controller.signal.aborted) return;
            preferenceTouched = true;
            viewport.set(next);
            aspectRatio.set(nextAspectRatio);
            drag.set(null);
            clearDraft();
            persistViewportPreference(next, nextAspectRatio);
          }
          function applyFill() {
            if (disposed || controller.signal.aborted) return;
            preferenceTouched = true;
            viewport.set(FILL_PREVIEW_VIEWPORT);
            aspectRatio.set(null);
            drag.set(null);
            clearDraft();
            persistViewportPreference(FILL_PREVIEW_VIEWPORT, null);
          }
          void loadPreviewViewportPreference(env, thread)
            .then((preference) => {
              if (
                disposed ||
                controller.signal.aborted ||
                preferenceTouched ||
                preference === null
              ) {
                return;
              }
              viewport.set(preference.viewport);
              aspectRatio.set(preference.aspectRatio);
              drag.set(null);
              clearDraft();
            })
            .catch(() => undefined);
          function currentFixedSize() {
            const current = effectiveViewport();
            if (current._tag === "fill") return effectiveFixedSize();
            return { width: current.width, height: current.height };
          }
          function commitDraft() {
            if (disposed || controller.signal.aborted) return;
            const currentDraft = draft();
            if (!currentDraft) return;
            if (dirtyDraft()) {
              const resolved = draftResolution();
              applyFixed(
                { _tag: "freeform", width: resolved.width, height: resolved.height },
                aspectRatio(),
              );
              return;
            }
            clearDraft();
          }
          function selectViewport(value: string | null) {
            if (!value) return;
            if (value === PREVIEW_VIEWPORT_SELECTED_RESPONSIVE) {
              applyFill();
              return;
            }
            if (value === PREVIEW_VIEWPORT_SELECTED_CUSTOM) {
              if (viewport()._tag === "freeform") return;
              const size = currentFixedSize();
              applyFixed(
                { _tag: "freeform", width: size.width, height: size.height },
                viewport()._tag === "fill" ? null : aspectRatio(),
              );
              return;
            }
            const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === value);
            if (!preset) return;
            const next = resolvePreviewViewport({
              mode: "preset",
              preset: preset.id as PreviewViewportPresetId,
            });
            if (next._tag === "fill") return;
            applyFixed(next, aspectRatio() === null ? null : preset.width / preset.height);
          }
          function updateCustomDimension(axis: "width" | "height", value: string) {
            if (disposed || controller.signal.aborted) return;
            preferenceTouched = true;
            const current = draft();
            const next = {
              width: axis === "width" ? value : (current?.width ?? String(effectiveFixedSize().width)),
              height: axis === "height" ? value : (current?.height ?? String(effectiveFixedSize().height)),
              axis,
            };
            const ratio = aspectRatio();
            if (ratio !== null) {
              const numeric = parsePreviewViewportDimension(value);
              if (
                numeric !== null &&
                numeric >= PREVIEW_VIEWPORT_MIN_DIMENSION &&
                numeric <= PREVIEW_VIEWPORT_MAX_DIMENSION
              ) {
                const start = currentFixedSize();
                const resized = resizePreviewFreeformViewport(
                  start,
                  axis === "width"
                    ? { x: numeric - start.width, y: 0 }
                    : { x: 0, y: numeric - start.height },
                  axis === "width" ? "east" : "south",
                  ratio,
                );
                if (axis === "width") next.height = String(resized.height);
                else next.width = String(resized.width);
              }
            }
            draft.set(next);
          }
          function toggleAspectRatio() {
            if (disposed || controller.signal.aborted) return;
            preferenceTouched = true;
            if (aspectRatio() !== null) {
              aspectRatio.set(null);
              persistViewportPreference(viewport(), null);
              return;
            }
            const resolution = draftResolution();
            const base = currentFixedSize();
            const hasDraftSize = draft() !== null && resolution.valid;
            const width = hasDraftSize ? resolution.width : base.width;
            const height = hasDraftSize ? resolution.height : base.height;
            if (viewport()._tag === "fill" || (hasDraftSize && dirtyDraft())) {
              applyFixed({ _tag: "freeform", width, height }, width / height);
            } else {
              const ratio = width / height;
              aspectRatio.set(ratio);
              if (draft() !== null && resolution.valid && !dirtyDraft()) clearDraft();
              persistViewportPreference(viewport(), ratio);
            }
          }
          function rotateViewport() {
            if (disposed || controller.signal.aborted) return;
            const current = viewport();
            const resolution = draftResolution();
            let source: FixedPreviewViewportSetting;
            if (draft() !== null && resolution.valid && dirtyDraft()) {
              source = { _tag: "freeform", width: resolution.width, height: resolution.height };
            } else if (current._tag === "fill") {
              const size = effectiveFixedSize();
              source = { _tag: "freeform", width: size.width, height: size.height };
            } else {
              source = current;
            }
            const rotated = rotatePreviewViewport(source);
            const ratio = aspectRatio();
            applyFixed(rotated, ratio === null ? null : 1 / ratio);
          }
          function shouldStartResize(event: GestureResponderEvent): boolean {
            if (controller.signal.aborted) return false;
            if (event.touches.length > 1) return false;
            return effectiveViewport()._tag !== "fill";
          }
          function startResize(
            direction: PreviewViewportResizeDirection,
            event: GestureResponderEvent,
          ): boolean {
            if (disposed || controller.signal.aborted) return false;
            if (event.touches.length > 1) return false;
            preferenceTouched = true;
            commitDraft();
            const current = effectiveViewport();
            if (current._tag === "fill") return false;
            const area = viewportArea();
            if (area.width <= 0 || area.height <= 0) return false;
            const layout = viewportLayout();
            const dragZoomFactor =
              Number.isFinite(layout.scale) && layout.scale > 0 ? layout.scale : 1;
            drag.set({
              direction,
              identifier: event.identifier,
              startX: event.pageX,
              startY: event.pageY,
              startWidth: current.width,
              startHeight: current.height,
              width: current.width,
              height: current.height,
              available: resolvePreviewViewportResizeArea(area),
              dragZoomFactor,
            });
            return true;
          }
          function moveResize(
            direction: PreviewViewportResizeDirection,
            event: GestureResponderEvent,
          ) {
            if (controller.signal.aborted) return;
            const activeDrag = drag();
            if (!activeDrag || activeDrag.direction !== direction) return;
            if (event.identifier !== activeDrag.identifier) return;
            const next = resizePreviewViewportFromRail(
              { width: activeDrag.startWidth, height: activeDrag.startHeight },
              { x: event.pageX - activeDrag.startX, y: event.pageY - activeDrag.startY },
              activeDrag.available,
              activeDrag.dragZoomFactor,
              direction,
              aspectRatio() ?? undefined,
            );
            if (next.width === activeDrag.width && next.height === activeDrag.height) return;
            drag.set({ ...activeDrag, width: next.width, height: next.height });
          }
          function releaseResize(
            direction: PreviewViewportResizeDirection,
            event: GestureResponderEvent,
          ) {
            if (disposed || controller.signal.aborted) {
              drag.set(null);
              return;
            }
            const activeDrag = drag();
            if (!activeDrag || activeDrag.direction !== direction) return;
            if (event.identifier !== activeDrag.identifier) return;
            drag.set(null);
            if (
              activeDrag.width === activeDrag.startWidth &&
              activeDrag.height === activeDrag.startHeight
            ) {
              return;
            }
            applyFixed(
              { _tag: "freeform", width: activeDrag.width, height: activeDrag.height },
              aspectRatio(),
            );
          }
          function cancelResize(
            direction: PreviewViewportResizeDirection,
            _event: GestureResponderEvent,
          ) {
            const activeDrag = drag();
            if (!activeDrag || activeDrag.direction !== direction) return;
            drag.set(null);
          }
          function handleResizeKeyDown(
            direction: PreviewViewportResizeDirection,
            event: KeyEvent,
          ) {
            if (disposed || controller.signal.aborted) return;
            if (drag() !== null) return;
            if (event.isComposing) return;
            const modifiers = event.modifiers;
            if (modifiers.control || modifiers.alt || modifiers.platform || modifiers.altGraph) {
              return;
            }
            commitDraft();
            const current = effectiveViewport();
            if (current._tag === "fill") return;
            const next = resizePreviewViewportByKey(
              { width: current.width, height: current.height },
              direction,
              event.key,
              modifiers.shift,
              aspectRatio() ?? undefined,
            );
            if (!next) return;
            if (next.width === current.width && next.height === current.height) return;
            applyFixed(
              { _tag: "freeform", width: next.width, height: next.height },
              aspectRatio(),
            );
          }
          function navigate(position: number) {
            const target = history()[position];
            if (!target || controller.signal.aborted) return;
            index.set(position);
            address.set(target.url);
            error.set("");
            loading.set(true);
            const frameId = ++generation;
            frames.set([{ ...target, id: frameId }]);
            queueMicrotask(() => {
              if (controller.signal.aborted || frameId !== generation) return;
              webViewRef?.focus();
            });
          }
          function open(raw: string) {
            const target = resolve(raw);
            if (!target) {
              error.set("Use localhost:port or the paired private IP and a different port from C-Gear.");
              return;
            }
            const entries = history().slice(0, index() + 1);
            if (entries[entries.length - 1]?.url !== target.url) entries.push(target);
            history.set(entries.slice(-50));
            navigate(history().length - 1);
          }
          effect(() => {
            const request = props.requestedPreview;
            if (!request || controller.signal.aborted || request.key !== row().key) return;
            untracked(() => {
              props.onPreviewOpened?.();
              open(request.raw);
            });
          });
          function close() {
            generation++;
            frames.set([]);
            history.set([]);
            index.set(-1);
            loading.set(false);
            address.set("");
            error.set("");
            drag.set(null);
            clearDraft();
            agentSyncedBadge.set(false);
            queueMicrotask(() => {
              if (controller.signal.aborted) return;
              addressInputRef?.focus();
            });
          }
          return (
            <View
              class="flex-1 min-h-0 gap-2 p-2"
              onFocusIn={() => panelFocused.set(true)}
              onFocusOut={() => panelFocused.set(false)}
              onLayout={({ bounds }) => {
                const width = bounds.size.width;
                if (!Number.isFinite(width) || width <= 0) return;
                if (Math.abs(panelWidth() - width) < 0.5) return;
                panelWidth.set(width);
              }}
            >
              <View class="flex-row items-center gap-1.5">
                <Input
                  ref={(el) => { addressInputRef = el ?? null; }}
                  class="flex-1 min-w-0 h-7 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring"
                  testID="preview-address"
                  placeholder="localhost:3000"
                  value={address()}
                  onChange={({ value }) => address.set(value)}
                  onSubmit={() => open(address())}
                />
                <Button
                  size="sm"
                  variant="default"
                  testID="preview-go"
                  label="Go"
                  class="h-7 px-2.5 text-xs"
                  onPress={() => open(address())}
                />
              </View>
              <If when={index() >= 0}>
                <View class="flex-row flex-wrap items-center gap-1">
                  <Tooltip
                    trigger={
                      <HoverButton
                        size="icon-xs"
                        variant="ghost"
                        accessibilityLabel="Previous address"
                        disabled={index() <= 0}
                        class="size-6"
                        onPress={() => navigate(index() - 1)}
                      ><UiIcon name="arrowLeft" class="size-3 shrink-0 text-current" /></HoverButton>
                    }
                  >
                    <TooltipContent text="Back" />
                  </Tooltip>
                  <Tooltip
                    trigger={
                      <HoverButton
                        size="icon-xs"
                        variant="ghost"
                        accessibilityLabel="Next address"
                        disabled={index() + 1 >= history().length}
                        class="size-6"
                        onPress={() => navigate(index() + 1)}
                      ><UiIcon name="arrowRight" class="size-3 shrink-0 text-current" /></HoverButton>
                    }
                  >
                    <TooltipContent text="Forward" />
                  </Tooltip>
                  <Tooltip
                    trigger={
                      <HoverButton
                        size="xs"
                        variant="ghost"
                        label="Reload"
                        class="h-6 px-2 text-xs"
                        onPress={() => navigate(index())}
                        leading={<UiIcon name="refresh" class="size-3 shrink-0 text-current" />}
                       />
                    }
                  >
                    <TooltipContent text="Reload page" />
                  </Tooltip>
                  <Separator orientation="vertical" class="mx-0.5 h-3.5" />
                  <If when={agentSyncedBadge()}>
                    <Badge
                      variant="secondary"
                      testID="preview-agent-synced-badge"
                      label="Agent preview synced"
                      class="h-5 px-1.5 text-[10px] font-medium"
                    />
                  </If>
                  <HoverButton
                    size="xs"
                    variant="ghost"
                    testID="preview-close"
                    label="Close"
                    class="h-6 px-2 text-xs"
                    onPress={close}
                    leading={<UiIcon name="x" class="size-3 shrink-0 text-current" />}
                   />
                </View>
                <PreviewViewportToolbar
                  stacked={stackedToolbar}
                  showDimensionsLabel={dimensionsLabel}
                  selectedValue={selectedViewportValue}
                  label={viewportLabel}
                  width={presentedWidth}
                  height={presentedHeight}
                  invalid={draftInvalid}
                  locked={locked}
                  fillsPanel={viewportFillsPanel}
                  onSelect={selectViewport}
                  onWidthChange={(value) => updateCustomDimension("width", value)}
                  onHeightChange={(value) => updateCustomDimension("height", value)}
                  onSubmit={commitDraft}
                  onToggleAspectRatio={toggleAspectRatio}
                  onRotate={rotateViewport}
                  onFit={applyFill}
                />
              </If>
              <If when={!!error()}>
                <Alert variant="destructive" class="border-red-500/30 bg-red-500/10 px-2.5 py-1.5">
                  <AlertDescription
                    role="alert"
                    description={error()}
                    class="text-xs text-red-700 dark:text-red-300"
                  />
                </Alert>
              </If>
              <If when={loading()}>
                <View class="flex-row items-center gap-1.5 px-0.5">
                  <Spinner class="size-3 text-muted-foreground" accessibilityLabel="Loading preview" />
                  <Text class="text-xs text-muted-foreground">Loading…</Text>
                </View>
              </If>
              <If when={index() < 0}>
                <Empty class="gap-2.5 rounded-lg border border-dashed border-border/60 bg-muted/15 py-6">
                  <EmptyHeader class="gap-1.5">
                    <EmptyMedia variant="icon" class="size-8 rounded-md">
              <UiIcon name="monitor" class="size-4 tint-muted-foreground" />
            </EmptyMedia>
                    <EmptyTitle title="Open local preview" class="text-xs font-medium" />
                    <EmptyDescription
                      description={`Open a trusted development server on ${host}. Pages may use browser cookies.`}
                      class="text-xs"
                    />
                  </EmptyHeader>
                  <If when={needsBoundProject()}>
                    <Text class="text-[11px] text-muted-foreground" testID="preview-topic-unbound-hint">
                      Bind a project to this Topic to load project preview addresses.
                    </Text>
                  </If>
                  <If when={!needsBoundProject() && scriptsError()}>
                    <Text class="text-[11px] text-muted-foreground">Project addresses unavailable.</Text>
                  </If>
                  <If when={choices().length > 0}>
                    <EmptyContent class="flex-row flex-wrap justify-center gap-1.5">
                      <Each of={choices()} key={url => url}>
                        {url => (
                          <Button
                            variant="outline"
                            size="xs"
                            label={url()}
                            class="h-6 px-2 font-mono text-xs"
                            onPress={() => open(url())}
                          />
                        )}
                      </Each>
                    </EmptyContent>
                  </If>
                </Empty>
              </If>
              <Each of={frames()} key={frame => frame.id}>
                {frame => {
                  const target = frame();
                  return (
                    <View
                      testID="preview-viewport-host"
                      class="flex-1 min-h-0 w-full items-center justify-center overflow-hidden"
                      style={hostStyle()}
                      onLayout={({ bounds }) => {
                        const width = Math.max(0, bounds.size.width);
                        const height = Math.max(0, bounds.size.height);
                        const previous = viewportArea();
                        if (
                          Math.abs(previous.width - width) < 0.5 &&
                          Math.abs(previous.height - height) < 0.5
                        ) {
                          return;
                        }
                        viewportArea.set({ width, height });
                      }}
                    >
                      <View
                        testID="preview-viewport-stage"
                        class={stageClass()}
                        style={stageStyle()}
                      >
                        <If when={!viewportLayout().fillsPanel}>
                          <PreviewViewportResizeHandles
                            layout={viewportLayout}
                            activeDirection={activeResizeDirection}
                            onKeyDown={handleResizeKeyDown}
                            onStartShouldSetResponder={(_direction, event) =>
                              shouldStartResize(event)
                            }
                            onResponderGrant={startResize}
                            onResponderMove={moveResize}
                            onResponderRelease={releaseResize}
                            onResponderTerminate={cancelResize}
                          />
                          <If when={drag() !== null}>
                            <View
                              testID="preview-viewport-resize-badge-layer"
                              class="absolute left-0 right-0 top-2 items-center"
                              style={{ pointerEvents: "none" }}
                            >
                              <Badge
                                variant="secondary"
                                testID="preview-viewport-resize-badge"
                                label={`${effectiveFixedSize().width} × ${effectiveFixedSize().height}`}
                                class="border-border/80 bg-background/95 px-2 py-0.5 font-mono text-xs font-medium text-foreground shadow-md"
                              />
                            </View>
                          </If>
                        </If>
                        <View
                          testID="preview-viewport-frame"
                          class={frameClass()}
                          style={frameStyle()}
                        >
                          <WebView
                            ref={(el) => { webViewRef = el ?? null; }}
                            testID="preview-page"
                            class={pageClass()}
                            style={pageStyle()}
                            incognito
                            allowOrigin={target.origin}
                            src={target.url}
                            onFocus={() => panelFocused.set(true)}
                            onLoad={() => { if (target.id === generation) loading.set(false); }}
                            onError={() => {
                              if (target.id !== generation) return;
                              loading.set(false);
                              error.set("Page unavailable. Check the server and browser permissions.");
                            }}
                          />
                        </View>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
