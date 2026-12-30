import type { Accessor } from "nsh";
import { computed, effect, keymap, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import {
  Badge,
  Button,
  Card,
  Separator,
  Tooltip,
  TooltipContent,
} from "nsh-shadcn";

import {
  buildTimelineMinimapMarks,
  moveTimelineMinimapActiveIndex,
  resolveTimelineMinimapHeight,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkInView,
  resolveTimelineMinimapNavigationTargets,
  resolveTimelineMinimapPreview,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
  type TimelineMinimapItem,
  type TimelineMinimapMark,
} from "./timelineMinimapLogic";
import { HoverButton, UiIcon } from "./icons";

export interface TimelineMinimapProps {
  items: Accessor<readonly TimelineMinimapItem[]>;
  currentIndex: Accessor<number | null>;
  visibleStartIndex: Accessor<number | null>;
  visibleEndIndex: Accessor<number | null>;
  atEnd: Accessor<boolean>;
  containerHeight: Accessor<number>;
  sideGutter: Accessor<number>;
  /** Changes on thread switch to clear hover/preview/focus state immediately. */
  resetKey: Accessor<string | null>;
  onSelect: (item: TimelineMinimapItem, itemPosition: number) => void;
  /** Called when Escape dismisses the minimap preview so outer Escape handlers can yield. */
  onEscapePreview?: () => void;
}

type MinimapControl = "rail" | "previous" | "next";

export function TimelineMinimap(props: TimelineMinimapProps) {
  const activeIndex = signal<number | null>(null);
  const hoveredControl = signal<MinimapControl | null>(null);
  const focusedControl = signal<MinimapControl | null>(null);
  let pressedOnRail = false;
  const lastResetKey = signal<string | null | undefined>(undefined);

  const resolvedCurrentIndex = computed<number | null>(() => {
    const idx = props.currentIndex();
    const len = props.items().length;
    if (idx === null || idx < 0 || idx >= len) return null;
    return idx;
  });

  const resolvedActiveIndex = computed<number | null>(() => {
    const idx = activeIndex();
    const len = props.items().length;
    if (idx === null || idx < 0 || idx >= len) return null;
    return idx;
  });

  const railHeight = computed(() =>
    resolveTimelineMinimapHeight(props.items().length, props.containerHeight()),
  );

  const marks = computed<TimelineMinimapMark[]>(() =>
    buildTimelineMinimapMarks(props.items(), railHeight()),
  );

  const activeMark = computed<TimelineMinimapMark | null>(() => {
    const idx = resolvedActiveIndex();
    if (idx === null) return null;
    return marks().find((mark) => mark.itemIndices.includes(idx)) ?? null;
  });

  const activePreview = computed(() => {
    const idx = resolvedActiveIndex();
    if (idx === null) return null;
    return resolveTimelineMinimapPreview(props.items()[idx] ?? null);
  });

  const activeTopPercent = computed(() => {
    const idx = resolvedActiveIndex();
    if (idx === null) return 0;
    return resolveTimelineMinimapTopPercent(idx, props.items().length);
  });

  const previewTopPx = computed(() => {
    const height = railHeight();
    return Math.round((activeTopPercent() / 100) * height);
  });

  const navTargets = computed(() =>
    resolveTimelineMinimapNavigationTargets(
      props.items(),
      resolvedCurrentIndex(),
      props.atEnd(),
    ),
  );

  const railAccessibilityLabel = computed(() => {
    const preview = activePreview();
    if (preview !== null) return `Jump to message: ${preview.userText}`;
    const curr = resolvedCurrentIndex();
    if (curr !== null) {
      return `Timeline navigator, turn ${curr + 1} of ${props.items().length}`;
    }
    return `Timeline navigator, ${props.items().length} turns`;
  });

  const showControls = computed(
    () =>
      hoveredControl() !== null ||
      focusedControl() !== null ||
      resolvedActiveIndex() !== null,
  );

  const previewRangeLabel = computed(() => {
    const idx = resolvedActiveIndex();
    if (idx === null) return "";
    const total = props.items().length;
    const mark = activeMark();
    if (mark !== null && mark.count > 1) {
      const first = mark.itemIndices[0]! + 1;
      const last = mark.itemIndices[mark.itemIndices.length - 1]! + 1;
      return `Turn ${idx + 1} of ${total} · grouped ${first}–${last}`;
    }
    return `Turn ${idx + 1} of ${total}`;
  });

  const selectAtPosition = (position: number) => {
    const list = props.items();
    const clamped = Math.max(0, Math.min(list.length - 1, position));
    const item = list[clamped];
    if (item === undefined) return;
    props.onSelect(item, clamped);
  };

  // Isolate hover/active/focus state across thread switches.
  effect(() => {
    const key = props.resetKey();
    if (key !== lastResetKey()) {
      lastResetKey.set(key);
      pressedOnRail = false;
      activeIndex.set(null);
      hoveredControl.set(null);
      focusedControl.set(null);
    }
  });

  // A focused navigation button that becomes disabled loses focus without emitting blur.
  effect(() => {
    const ctrl = focusedControl();
    const targets = navTargets();
    if (
      (ctrl === "previous" && targets.previous === null) ||
      (ctrl === "next" && targets.next === null)
    ) {
      focusedControl.set(null);
    }
  });

  // Bind keyboard navigation strictly while the minimap rail has focus.
  effect(() => {
    if (focusedControl() !== "rail" || !visible()) return;
    const unbinders = [
      keymap.bind(
        "down",
        () => {
          const list = props.items();
          if (list.length === 0) return;
          activeIndex.set(
            moveTimelineMinimapActiveIndex(
              resolvedActiveIndex(),
              resolvedCurrentIndex(),
              list.length,
              1,
            ),
          );
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "up",
        () => {
          const list = props.items();
          if (list.length === 0) return;
          activeIndex.set(
            moveTimelineMinimapActiveIndex(
              resolvedActiveIndex(),
              resolvedCurrentIndex(),
              list.length,
              -1,
            ),
          );
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "home",
        () => {
          if (props.items().length === 0) return;
          activeIndex.set(0);
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "end",
        () => {
          const len = props.items().length;
          if (len === 0) return;
          activeIndex.set(len - 1);
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "enter",
        () => {
          if (props.items().length === 0) return;
          const target = resolvedActiveIndex() ?? resolvedCurrentIndex() ?? 0;
          selectAtPosition(target);
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "space",
        () => {
          if (props.items().length === 0) return;
          const target = resolvedActiveIndex() ?? resolvedCurrentIndex() ?? 0;
          selectAtPosition(target);
        },
        { when: "notEditing" },
      ),
      keymap.bind(
        "escape",
        () => {
          if (activeIndex() !== null) {
            activeIndex.set(null);
            props.onEscapePreview?.();
          }
        },
        { when: "notEditing" },
      ),
    ];
    return () => {
      for (const unbind of unbinders) unbind();
    };
  });

  const visible = computed(() => props.items().length >= TIMELINE_MINIMAP_MIN_ITEMS);
  const compactMode = computed(() => props.sideGutter() < 48);

  return (
    <If when={visible()}>
      <View
        testID="timeline-minimap"
        class="justify-center"
        classList={{
          "opacity-100": !compactMode() || showControls(),
          "opacity-75": compactMode() && !showControls(),
        }}
        onMouseLeave={() => {
          hoveredControl.set(null);
          if (focusedControl() !== "rail") {
            activeIndex.set(null);
          }
        }}
      >
        <View class="relative items-start gap-1">
          <Tooltip
            side="right"
            delayDuration={350}
            trigger={
              <HoverButton
                variant="ghost"
                size="icon-xs"
                disabled={navTargets().previous === null}
                accessibilityLabel="Previous turn"
                testID="timeline-minimap-prev"
                onPress={() => {
                  const target = navTargets().previous;
                  const curr = resolvedCurrentIndex();
                  if (target !== null && curr !== null) {
                    activeIndex.set(null);
                    props.onSelect(target, curr - 1);
                  }
                }}
                onMouseEnter={() => hoveredControl.set("previous")}
                onMouseLeave={() => {
                  if (hoveredControl() === "previous") hoveredControl.set(null);
                }}
                onFocusIn={() => focusedControl.set("previous")}
                onFocusOut={() => {
                  if (focusedControl() === "previous") focusedControl.set(null);
                }}
                class="size-5 rounded-sm transition-opacity disabled:opacity-30"
                classList={{
                  "opacity-100": showControls(),
                  "opacity-0": !showControls(),
                }}
              ><UiIcon name="chevronUp" class="size-3 shrink-0 text-current" /></HoverButton>
            }
          >
            <TooltipContent text="Previous turn" />
          </Tooltip>

          <View
            style={{ height: railHeight(), width: 28 }}
            class="relative"
            onMouseMove={(event) => {
              if (event.pressedButton && !pressedOnRail) return;
              hoveredControl.set("rail");
              activeIndex.set(resolveTimelineMinimapIndexFromPointer({
                itemCount: props.items().length,
                railTop: 0,
                railHeight: railHeight(),
                pointerY: event.position.y,
              }));
            }}
            onMouseLeave={() => {
              pressedOnRail = false;
              hoveredControl.set(null);
              if (focusedControl() !== "rail") activeIndex.set(null);
            }}
            onMouseEnter={(event) => {
              if (event.pressedButton) return;
              hoveredControl.set("rail");
              if (activeIndex() === null) {
                activeIndex.set(resolvedCurrentIndex() ?? 0);
              }
            }}
          >
            <BaseButton
              accessibilityLabel={railAccessibilityLabel()}
              testID="timeline-minimap-rail"
              onPressDown={() => { pressedOnRail = true; }}
              onPressUp={() => { pressedOnRail = false; }}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: 28,
                height: railHeight(),
              }}
              class="rounded-sm bg-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onFocusIn={() => {
                focusedControl.set("rail");
                if (activeIndex() === null) {
                  activeIndex.set(resolvedCurrentIndex() ?? 0);
                }
              }}
              onFocusOut={() => {
                if (focusedControl() === "rail") focusedControl.set(null);
                if (hoveredControl() !== "rail") {
                  activeIndex.set(null);
                }
              }}
              onPress={() => {
                const target = resolvedActiveIndex() ?? resolvedCurrentIndex() ?? 0;
                selectAtPosition(target);
              }}
            >
              <View style={{ width: 28, height: railHeight() }} />
            </BaseButton>
            <Each of={marks()} key={(mark) => mark.key}>
              {(mark) => {
                const inView = computed(() =>
                  resolveTimelineMinimapMarkInView(
                    mark(),
                    props.items(),
                    props.visibleStartIndex(),
                    props.visibleEndIndex(),
                  ),
                );
                const distance = computed<number | null>(() => {
                  const active = activeMark();
                  if (active === null) return null;
                  return Math.abs(mark().index - active.index);
                });
                const stripWidth = computed(() => {
                  const d = distance();
                  if (d === 0) return 24;
                  if (d === 1) return 16;
                  if (d === 2) return 10;
                  return mark().count > 1 ? 11 : 8;
                });
                const stripTop = computed(() =>
                  Math.max(
                    0,
                    Math.min(
                      railHeight() - 2,
                      Math.round((mark().topPercent / 100) * Math.max(0, railHeight() - 2)),
                    ),
                  ),
                );
                return (
                  <View
                    testID={`timeline-minimap-mark-${mark().index}`}
                    style={{
                      position: "absolute",
                      top: Math.max(0, stripTop() - 2),
                      left: 0,
                      width: 28,
                      height: 6,
                    }}
                    class="justify-center"
                    onMouseEnter={(event) => {
                      if (event.pressedButton && !pressedOnRail) return;
                      hoveredControl.set("rail");
                      activeIndex.set(mark().primaryItemIndex);
                    }}
                    onPress={() => {
                      selectAtPosition(resolvedActiveIndex() ?? mark().primaryItemIndex);
                    }}
                  >
                    <View
                      style={{
                        width: stripWidth(),
                        height: 2,
                      }}
                      class="rounded-full transition-colors"
                      classList={{
                        "bg-foreground/75": inView() && distance() !== 0,
                        "bg-primary": distance() === 0,
                        "bg-muted-foreground/30": !inView() && distance() !== 0,
                      }}
                    />
                  </View>
                );
              }}
            </Each>
          </View>

          <Tooltip
            side="right"
            delayDuration={350}
            trigger={
              <HoverButton
                variant="ghost"
                size="icon-xs"
                disabled={navTargets().next === null}
                accessibilityLabel="Next turn"
                testID="timeline-minimap-next"
                onPress={() => {
                  const target = navTargets().next;
                  const curr = resolvedCurrentIndex();
                  if (target !== null && curr !== null) {
                    activeIndex.set(null);
                    props.onSelect(target, curr + 1);
                  }
                }}
                onMouseEnter={() => hoveredControl.set("next")}
                onMouseLeave={() => {
                  if (hoveredControl() === "next") hoveredControl.set(null);
                }}
                onFocusIn={() => focusedControl.set("next")}
                onFocusOut={() => {
                  if (focusedControl() === "next") focusedControl.set(null);
                }}
                class="size-5 rounded-sm transition-opacity disabled:opacity-30"
                classList={{
                  "opacity-100": showControls(),
                  "opacity-0": !showControls(),
                }}
              ><UiIcon name="chevronDown" class="size-3 shrink-0 text-current" /></HoverButton>
            }
          >
            <TooltipContent text="Next turn" />
          </Tooltip>

          <If when={activePreview()}>
            {(preview) => (
              <Card
                testID="timeline-minimap-preview"
                style={{
                  position: "absolute",
                  left: 36,
                  top: Math.max(-16, Math.min(railHeight() - 40, previewTopPx() - 12)),
                  width: 288,
                }}
                class="gap-1.5 rounded-xl border-border/80 bg-popover/95 p-2.5 text-popover-foreground shadow-xl"
              >
                <Text class="truncate text-xs font-medium leading-4 text-foreground">
                  {preview().userText}
                </Text>
                <If when={preview().assistantText}>
                  {(reply) => (
                    <View class="overflow-hidden" style={{ maxHeight: 48 }}>
                      <Text class="text-xs leading-4 text-muted-foreground">
                        {reply()}
                      </Text>
                    </View>
                  )}
                </If>
                <Separator />
                <View class="flex-row items-center justify-between gap-2">
                  <Badge
                    variant="secondary"
                    testID="timeline-minimap-preview-meta"
                    label={previewRangeLabel()}
                    class="rounded-md px-1.5 py-0 font-mono text-[10px] text-muted-foreground"
                  />
                </View>
              </Card>
            )}
          </If>
        </View>
      </View>
    </If>
  );
}
