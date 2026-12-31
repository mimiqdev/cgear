import type { Accessor, JSX } from "nsh";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  PanResponder,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { Haptics } from "nsh/mobile";

import { HoverBaseButton, UiIcon, type IconName } from "./icons";
import {
  beginSwipeGesture,
  canContinueSwipeGesture,
  computeSwipeOffset,
  createSwipeGestureGuardState,
  endSwipeGesture,
  invalidateSwipeGesture,
  isSwipePastCommitThreshold,
  resolveSwipeReleaseOutcome,
  shouldClaimHorizontalSwipe,
  SWIPE_REVEAL_WIDTH,
} from "./swipeActionLogic";
import { readPrefersReducedMotion } from "./workspaceLayout";

const SNAP_DURATION_MS = 180;

function triggerSwipeCommitHaptic(): void {
  try {
    const result = Haptics?.impact?.("medium");
    if (result !== undefined && typeof (result as Promise<unknown>).catch === "function") {
      void (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Haptics are mobile-only; ignore errors on desktop and web.
  }
}

export interface SwipeActionRowProps {
  /** Stable identifier used to coordinate single-open-row state across siblings. */
  rowId: Accessor<string>;
  /** Currently open row ID (shared by the parent list container). */
  openRowId?: Accessor<string | null>;
  /** Updates the shared open row ID when this row opens or closes. */
  onOpenRowIdChange?: (rowId: string | null) => void;
  /** Visible action label inside the revealed trailing slot. */
  label: Accessor<string>;
  /** Kubai icon name rendered above/beside the action label. */
  icon: Accessor<IconName>;
  /** Visual tone for the revealed trailing slot. */
  tone?: Accessor<"archive" | "restore">;
  /** Invoked when a full-swipe commits or when the revealed action button is pressed. */
  onAction: () => void;
  /** When true, disables gesture claiming and renders children directly. */
  disabled?: Accessor<boolean>;
  /** Optional testID for the trailing action button. */
  actionTestID?: Accessor<string>;
  /** Accessibility label for the trailing action button. */
  actionAccessibilityLabel?: Accessor<string>;
  children: JSX.Element;
}

/**
 * Apple Mail / iOS-style two-stage left-swipe action row.
 *
 * Stage 1 (reveal): dragging past half of `SWIPE_REVEAL_WIDTH` snaps the row open
 * to expose a soft-tinted action button. Tapping the foreground row closes it.
 *
 * Stage 2 (commit): dragging past the full-swipe threshold triggers a single medium
 * haptic impact (when available) and immediately invokes `onAction` on release.
 */
export function SwipeActionRow(props: SwipeActionRowProps) {
  const isDisabled = computed(() => props.disabled?.() ?? false);
  const tone = computed(() => props.tone?.() ?? "archive");
  const isOpen = signal(false);
  const dragging = signal(false);
  const dragOffset = signal(0);
  const pastCommit = signal(false);
  const slotVisible = signal(false);

  const motion = createMotion({ initial: { translateX: 0 } });
  const gestureGuard = createSwipeGestureGuardState();
  let rowWidth = 280;
  let currentOffset = 0;
  let startOffset = 0;
  let grantDx = 0;
  let hapticFired = false;
  let hideSlotTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHideSlotTimer = () => {
    if (hideSlotTimer !== null) {
      clearTimeout(hideSlotTimer);
      hideSlotTimer = null;
    }
  };

  const setOffsetImmediate = (next: number) => {
    motion.stop();
    currentOffset = next;
    dragOffset.set(next);
    motion.translateX.set(next);
  };

  const snapTo = (target: number, options?: { notifyClose?: boolean; instant?: boolean }) => {
    clearHideSlotTimer();
    const from = currentOffset;
    currentOffset = target;
    dragOffset.set(target);
    const opening = target < 0;
    isOpen.set(opening);
    pastCommit.set(false);
    hapticFired = false;

    if (opening) {
      slotVisible.set(true);
      props.onOpenRowIdChange?.(untracked(props.rowId));
    } else if (options?.notifyClose !== false) {
      const id = untracked(props.rowId);
      if (untracked(() => props.openRowId?.()) === id) {
        props.onOpenRowIdChange?.(null);
      }
    }

    const instant = options?.instant === true || readPrefersReducedMotion() || from === target;
    if (instant) {
      motion.stop();
      motion.translateX.set(target);
      if (!opening) slotVisible.set(false);
      return;
    }

    motion.stop();
    void motion.play({
      keyframes: { translateX: [from, target] },
      duration: SNAP_DURATION_MS,
      easing: "easeOut",
    });
    if (!opening) {
      hideSlotTimer = setTimeout(() => {
        hideSlotTimer = null;
        if (!dragging() && !isOpen()) {
          slotVisible.set(false);
        }
      }, SNAP_DURATION_MS + 16);
    }
  };

  const closeRow = (instant = false) => {
    if (!isOpen() && currentOffset === 0 && !slotVisible()) return;
    snapTo(0, { instant });
  };

  const handleActionPress = () => {
    snapTo(0);
    props.onAction();
  };

  // Close and invalidate any in-flight gesture when disabled or when row identity changes (e.g. List recycling).
  let lastRowId = untracked(props.rowId);
  effect(() => {
    const id = props.rowId();
    const disabled = isDisabled();
    if (id !== lastRowId) {
      lastRowId = id;
      invalidateSwipeGesture(gestureGuard);
      dragging.set(false);
      snapTo(0, { notifyClose: false, instant: true });
      return;
    }
    if (disabled) {
      invalidateSwipeGesture(gestureGuard);
      if (isOpen() || dragging() || currentOffset !== 0 || slotVisible()) {
        dragging.set(false);
        snapTo(0, { instant: true });
      }
    }
  });

  // Coordinate single-open-row behavior with sibling rows.
  effect(() => {
    const sharedOpenId = props.openRowId?.();
    if (sharedOpenId === undefined) return;
    const myId = props.rowId();
    if (sharedOpenId !== myId && (isOpen() || currentOffset !== 0)) {
      snapTo(0, { notifyClose: false });
    }
  });

  cleanup(() => {
    invalidateSwipeGesture(gestureGuard);
    clearHideSlotTimer();
    motion.stop();
    const id = untracked(props.rowId);
    if (untracked(() => props.openRowId?.()) === id) {
      props.onOpenRowIdChange?.(null);
    }
  });

  const panResponder = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_event, gesture) => {
      if (untracked(isDisabled)) return false;
      return shouldClaimHorizontalSwipe(gesture.dx, gesture.dy, untracked(isOpen));
    },
    onPanResponderGrant: (_event, gesture) => {
      const grantedRowId = untracked(props.rowId);
      if (!beginSwipeGesture(gestureGuard, grantedRowId, untracked(isDisabled))) return;
      clearHideSlotTimer();
      startOffset = currentOffset;
      grantDx = gesture.dx;
      hapticFired = isSwipePastCommitThreshold(startOffset, rowWidth);
      dragging.set(true);
      slotVisible.set(true);
      props.onOpenRowIdChange?.(grantedRowId);
    },
    onPanResponderMove: (_event, gesture) => {
      if (!canContinueSwipeGesture(gestureGuard, untracked(props.rowId), untracked(isDisabled))) {
        return;
      }
      const nextOffset = computeSwipeOffset(
        startOffset,
        gesture.dx - grantDx,
        rowWidth,
        SWIPE_REVEAL_WIDTH,
      );
      setOffsetImmediate(nextOffset);
      const crossed = isSwipePastCommitThreshold(nextOffset, rowWidth);
      pastCommit.set(crossed);
      if (crossed && !hapticFired) {
        hapticFired = true;
        triggerSwipeCommitHaptic();
      } else if (!crossed && hapticFired) {
        hapticFired = false;
      }
    },
    onPanResponderRelease: (_event, gesture) => {
      if (!endSwipeGesture(gestureGuard, untracked(props.rowId), untracked(isDisabled))) {
        return;
      }
      dragging.set(false);
      const outcome = resolveSwipeReleaseOutcome(currentOffset, gesture.vx, rowWidth);
      if (outcome === "commit") {
        snapTo(0);
        props.onAction();
      } else if (outcome === "reveal") {
        snapTo(-SWIPE_REVEAL_WIDTH);
      } else {
        snapTo(0);
      }
    },
    onPanResponderTerminate: () => {
      if (!endSwipeGesture(gestureGuard, untracked(props.rowId), untracked(isDisabled))) {
        return;
      }
      dragging.set(false);
      snapTo(0);
    },
    onPanResponderTerminationRequest: () => false,
  });

  const actionWidth = computed(() => {
    const offset = dragOffset();
    if (offset < 0) {
      return Math.max(SWIPE_REVEAL_WIDTH, Math.ceil(Math.abs(offset)));
    }
    return SWIPE_REVEAL_WIDTH;
  });

  return (
    <If when={!isDisabled()} else={props.children}>
      <View
        class="relative overflow-hidden rounded-lg"
        onLayout={({ bounds }) => {
          if (Number.isFinite(bounds.size.width) && bounds.size.width > 0) {
            rowWidth = bounds.size.width;
          }
        }}
        {...panResponder.panHandlers}
      >
        <If when={slotVisible()}>
          <View
            class="absolute inset-y-0 right-0 flex-row items-stretch justify-end rounded-lg overflow-hidden"
            style={{ width: actionWidth() }}
          >
            <HoverBaseButton
              onPress={handleActionPress}
              testID={props.actionTestID?.()}
              accessibilityLabel={props.actionAccessibilityLabel?.() ?? props.label()}
              class="flex-1 flex-row items-center justify-center gap-1.5 rounded-lg px-2 transition active:opacity-80"
              classList={{
                "bg-amber-500/15 hover:bg-amber-500/20": tone() === "archive" && !pastCommit(),
                "bg-amber-500/30": tone() === "archive" && pastCommit(),
                "bg-sky-500/15 hover:bg-sky-500/20": tone() === "restore" && !pastCommit(),
                "bg-sky-500/30": tone() === "restore" && pastCommit(),
              }}
            >
              <UiIcon
                name={props.icon()}
                class={
                  tone() === "restore"
                    ? "size-3.5 shrink-0 tint-sky-700 dark:tint-sky-300"
                    : "size-3.5 shrink-0 tint-amber-700 dark:tint-amber-300"
                }
              />
              <Text
                class={
                  tone() === "restore"
                    ? "text-[11px] font-medium text-sky-800 dark:text-sky-200"
                    : "text-[11px] font-medium text-amber-800 dark:text-amber-200"
                }
              >
                {props.label()}
              </Text>
            </HoverBaseButton>
          </View>
        </If>

        <View
          class="relative"
          classList={{ "bg-sidebar rounded-lg": slotVisible() }}
          style={motion.style}
        >
          {props.children}
          <If when={isOpen() && !dragging()}>
            <View
              role="button"
              accessibilityLabel={`Close swipe actions`}
              onPress={() => closeRow()}
              class="absolute inset-0 rounded-lg"
              style={{ pointerEvents: "auto" }}
            />
          </If>
        </View>
      </View>
    </If>
  );
}
