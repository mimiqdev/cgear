// Upstream reference: /tmp/t3code @ 739704f19f2800bba80974f4b0fb28f8ecee43d6
// - apps/web/src/components/preview/PreviewView.tsx
// - apps/web/src/components/preview/PreviewChromeRow.tsx
// - apps/web/src/browser/BrowserDeviceToolbar.tsx
// - apps/web/src/browser/browserDeviceToolbarState.ts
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
  type InputRef,
  type WebViewRef,
} from "nsh";
import { Input, Select } from "nsh/base";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { UiButton } from "./primitives";
import { resolvePreviewTarget, type PreviewTarget, type ScriptPreviewRequest } from "./previewTarget";
import {
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_VIEWPORT_MAX_DIMENSION,
  PREVIEW_VIEWPORT_MIN_DIMENSION,
  PREVIEW_VIEWPORT_PRESETS,
  PREVIEW_VIEWPORT_SELECTED_CUSTOM,
  PREVIEW_VIEWPORT_SELECTED_RESPONSIVE,
  isStackedPreviewToolbar,
  parsePreviewViewportDimension,
  previewViewportSelectedValue,
  previewViewportTriggerLabel,
  resolvePreviewViewport,
  resolvePreviewViewportDraft,
  resolvePreviewViewportLayout,
  resizePreviewFreeformViewport,
  rotatePreviewViewport,
  showPreviewToolbarDimensionsLabel,
  type FixedPreviewViewportSetting,
  type PreviewViewportPresetId,
  type PreviewViewportSetting,
} from "./previewViewport";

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
    title: preset.label,
    group: "Standard",
  })),
];

const SELECT_POPUP_CLASS =
  "min-w-52 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg";
const SELECT_ITEM_CLASS =
  "rounded-md px-2 py-1.5 text-xs focus:bg-accent focus:text-accent-foreground";
const VIEWPORT_INPUT_CLASS =
  "h-6 rounded-md border border-input bg-background px-1.5 text-center font-mono text-xs text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring";

function PreviewViewportPresetSelect(props: {
  value: Accessor<string>;
  label: Accessor<string>;
  onChange: (value: string | null) => void;
}) {
  return (
    <Select
      items={PREVIEW_VIEWPORT_SELECT_ITEMS}
      value={props.value()}
      onChange={({ value }) => props.onChange(value)}
      accessibilityLabel="Browser device preset"
      testID="preview-viewport-preset"
      trigger={
        <View class="h-6 flex-row items-center justify-between gap-1 rounded-md border border-border/70 bg-background px-1.5 text-xs">
          <Text class="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
            {props.label()}
          </Text>
          <UiIcon name="chevronDown" class="size-3 shrink-0 tint-muted-foreground" />
        </View>
      }
      popupClass={SELECT_POPUP_CLASS}
      itemClass={SELECT_ITEM_CLASS}
      groupClass="px-2 py-1 text-[10px] font-medium text-muted-foreground"
      renderItem={(entry) => {
        const preset = PREVIEW_VIEWPORT_PRESETS.find((candidate) => candidate.id === entry.value);
        return (
          <View class="flex-row items-center justify-between gap-4">
            <Text class="text-xs text-foreground">{entry.title}</Text>
            <If when={preset !== undefined}>
              <Text class="text-xs font-mono text-muted-foreground">{preset?.detail ?? ""}</Text>
            </If>
          </View>
        );
      }}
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
    <UiButton
      size="xs"
      variant={props.locked() ? "secondary" : "ghost"}
      label={props.locked() ? "Unlock" : "Lock"}
      accessibilityLabel={
        props.locked() ? "Unlock viewport aspect ratio" : "Lock viewport aspect ratio"
      }
      testID="preview-viewport-lock"
      selected={props.locked()}
      onPress={() => props.onToggleAspectRatio()}
    />
  );
  const rotateButton = (
    <UiButton
      size="xs"
      variant="ghost"
      label="Rotate"
      accessibilityLabel="Rotate viewport"
      testID="preview-viewport-rotate"
      onPress={() => props.onRotate()}
    />
  );
  const fitButton = (
    <UiButton
      size="xs"
      variant="ghost"
      label="Fit"
      accessibilityLabel="Fit viewport to panel"
      testID="preview-viewport-fit"
      selected={props.fillsPanel()}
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
    return { message: "", rows: [{ env, thread, host, port, key: JSON.stringify([env, thread, host, port, sessionId]) }] };
  });
  return (
    <View class="flex-1 min-h-0">
      <If when={!!context().message}><Text class="p-3 text-sm text-muted-foreground">{context().message}</Text></If>
      <Each of={context().rows} key={row => row.key}>
        {row => {
          const { env, thread, host, port } = row();
          const controller = new AbortController();
          cleanup(() => controller.abort());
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
          const draft = signal<{ width: string; height: string; axis: "width" | "height" } | null>(null);
          const viewportArea = signal({ width: 0, height: 0 });
          const panelWidth = signal(0);
          const panelFocused = signal(false);
          let addressInputRef: InputRef | null = null;
          let webViewRef: WebViewRef | null = null;
          let generation = 0;
          const resolve = (raw: string) => resolvePreviewTarget(raw, host, port);
          const stackedToolbar = computed(() =>
            isStackedPreviewToolbar(panelWidth() > 0 ? panelWidth() : windowSize().width),
          );
          const dimensionsLabel = computed(() =>
            showPreviewToolbarDimensionsLabel(panelWidth() > 0 ? panelWidth() : windowSize().width),
          );
          const effectiveFixedSize = computed(() => {
            const current = viewport();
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
            resolvePreviewViewportLayout(viewportArea(), viewport()),
          );
          const frameClass = computed(() =>
            viewportLayout().fillsPanel ? "flex-1 w-full min-h-0" : "shrink-0 overflow-hidden",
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
            const current = viewport();
            if (current._tag === "fill") return undefined;
            const layout = viewportLayout();
            return {
              width: current.width,
              height: current.height,
              transform: [{ scale: layout.scale }],
              transformOrigin: "top left",
            };
          });
          const selectedViewportValue = computed(() => previewViewportSelectedValue(viewport()));
          const viewportLabel = computed(() => previewViewportTriggerLabel(viewport()));
          const locked = computed(() => aspectRatio() !== null);
          const draftInvalid = computed(() => draft() !== null && !draftResolution().valid);
          const viewportFillsPanel = computed(() => viewport()._tag === "fill");

          effect(() => {
            if (!panelFocused()) return;
            cleanup(keymap.bind("mod+l", () => {
              addressInputRef?.focus();
            }, { when: "always", repeat: false }));
          });

          void props.registry.listProjectScripts(env, thread, controller.signal).then(result => {
            if (controller.signal.aborted) return;
            const urls = result.scripts.flatMap(script => {
              const target = script.previewUrl && resolve(script.previewUrl);
              return target ? [target.url] : [];
            });
            choices.set([...new Set(urls)]);
          }).catch(() => { if (!controller.signal.aborted) scriptsError.set(true); });

          function clearDraft() {
            draft.set(null);
          }
          function applyFixed(
            next: FixedPreviewViewportSetting,
            nextAspectRatio: number | null = aspectRatio(),
          ) {
            viewport.set(next);
            aspectRatio.set(nextAspectRatio);
            clearDraft();
          }
          function applyFill() {
            viewport.set(FILL_PREVIEW_VIEWPORT);
            aspectRatio.set(null);
            clearDraft();
          }
          function currentFixedSize() {
            const current = viewport();
            if (current._tag === "fill") return effectiveFixedSize();
            return { width: current.width, height: current.height };
          }
          function commitDraft() {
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
            if (aspectRatio() !== null) {
              aspectRatio.set(null);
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
              aspectRatio.set(width / height);
              if (draft() !== null && resolution.valid && !dirtyDraft()) clearDraft();
            }
          }
          function rotateViewport() {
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
            clearDraft();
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
              <View class="flex-row items-center gap-1">
                <Input ref={(el) => { addressInputRef = el ?? null; }} class="flex-1 min-w-0" testID="preview-address" placeholder="localhost:3000"
                  value={address()} onChange={({ value }) => address.set(value)} onSubmit={() => open(address())} />
                <UiButton testID="preview-go" label="Go" onPress={() => open(address())} />
              </View>
              <If when={index() >= 0}>
                <View class="flex-row flex-wrap gap-1 items-center">
                  <UiButton size="xs" label="←" accessibilityLabel="Previous address" disabled={index() <= 0} onPress={() => navigate(index() - 1)} />
                  <UiButton size="xs" label="→" accessibilityLabel="Next address" disabled={index() + 1 >= history().length} onPress={() => navigate(index() + 1)} />
                  <UiButton size="xs" label="Reload" onPress={() => navigate(index())} />
                  <UiButton size="xs" testID="preview-close" label="Close" onPress={close} />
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
              <If when={!!error()}><Text role="alert" class="text-xs text-destructive">{error()}</Text></If>
              <If when={loading()}><Text class="text-xs text-muted-foreground">Loading…</Text></If>
              <If when={index() < 0}>
                <Text class="text-sm text-muted-foreground">Open a trusted development server on {host}. Pages may use browser cookies.</Text>
                <If when={scriptsError()}><Text class="text-xs">Project addresses unavailable.</Text></If>
                <Each of={choices()} key={url => url}>
                  {url => <UiButton label={url()} onPress={() => open(url())} />}
                </Each>
              </If>
              <Each of={frames()} key={frame => frame.id}>
                {frame => {
                  const target = frame();
                  return (
                    <View
                      testID="preview-viewport-host"
                      class="flex-1 min-h-0 w-full items-center justify-center overflow-hidden"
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
