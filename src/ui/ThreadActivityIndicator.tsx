import { cleanup, computed, createMotion, effect, Image, reduceMotion, signal, View } from "nsh";
import type { ThreadActivityKind, ThreadId } from "../contracts";
import { ICONS } from "./icons";
import {
  ACTIVITY_MIN_DISPLAY_MS,
  ACTIVITY_TRANSITION_MS,
  createThreadActivityController,
  resolveThreadActivityPresentation,
} from "./threadActivity";

const ACTIVITY_RING_SVG =
  "data:image/svg+xml," +
  encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.1' stroke-linecap='round'>" +
      "<circle cx='12' cy='12' r='10' stroke-opacity='0.22'/>" +
      "<path d='M12 2a10 10 0 0 1 10 10'/>" +
    "</svg>",
  );

const RING_SPIN_SPEC = {
  keyframes: { rotate: [0, 360] },
  duration: 1100,
  easing: "linear" as const,
  iterations: "infinite" as const,
};

export interface ThreadActivityIndicatorProps {
  threadId: ThreadId;
  activity: ThreadActivityKind | null | undefined;
  minDisplayMs?: number;
}

/**
 * Compact monochrome spinning outer ring with a stable, debounced inner activity icon.
 * Mounted only while a sidebar thread row is running; the outer ring keeps spinning
 * uninterrupted across inner icon transitions and stops when reduced motion is enabled.
 */
export function ThreadActivityIndicator(props: ThreadActivityIndicatorProps) {
  const displayed = signal<ThreadActivityKind | null>(
    resolveThreadActivityPresentation(props.activity).kind,
  );
  const exiting = signal<ThreadActivityKind | null>(null);
  let exitTimer: ReturnType<typeof setTimeout> | null = null;

  const clearExitTimer = () => {
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
  };

  let currentThreadId = props.threadId;
  const makeController = () =>
    createThreadActivityController({
      minDisplayMs: props.minDisplayMs ?? ACTIVITY_MIN_DISPLAY_MS,
      onChange: (next) => {
        const prev = displayed();
        if (prev === next) return;
        clearExitTimer();
        if (reduceMotion() || prev === null) {
          exiting.set(null);
          displayed.set(next);
          return;
        }
        exiting.set(prev);
        displayed.set(next);
        exitTimer = setTimeout(() => {
          exitTimer = null;
          exiting.set(null);
        }, ACTIVITY_TRANSITION_MS);
      },
    });
  let controller = makeController();

  effect(() => {
    const nextThreadId = props.threadId;
    const nextActivity = props.activity;
    if (nextThreadId !== currentThreadId) {
      currentThreadId = nextThreadId;
      clearExitTimer();
      controller.dispose();
      exiting.set(null);
      displayed.set(resolveThreadActivityPresentation(nextActivity).kind);
      controller = makeController();
    }
    controller.update(true, nextActivity);
  });

  const ringMotion = createMotion();
  effect(() => {
    if (reduceMotion()) {
      ringMotion.stop();
      ringMotion.rotate.set(0);
      return;
    }
    void ringMotion.play(RING_SPIN_SPEC);
  });

  const enterMotion = createMotion();
  const exitMotion = createMotion();
  let lastDisplayed: ThreadActivityKind | null = displayed();
  effect(() => {
    const next = displayed();
    const prevExit = exiting();
    if (next === lastDisplayed) return;
    lastDisplayed = next;
    if (reduceMotion()) {
      enterMotion.reset();
      exitMotion.reset();
      return;
    }
    if (prevExit !== null) {
      exitMotion.opacity.set(1);
      exitMotion.scale.set(1);
      void exitMotion.play({
        keyframes: { opacity: [1, 0], scale: [1, 0.78] },
        duration: ACTIVITY_TRANSITION_MS,
        easing: "easeOut",
      });
    }
    if (next !== null) {
      enterMotion.opacity.set(0);
      enterMotion.scale.set(0.8);
      void enterMotion.play({
        keyframes: { opacity: [0, 1], scale: [0.8, 1] },
        duration: ACTIVITY_TRANSITION_MS,
        easing: "easeOut",
      });
    }
  });

  cleanup(() => {
    clearExitTimer();
    controller.dispose();
    ringMotion.stop();
    enterMotion.stop();
    exitMotion.stop();
  });

  const presentation = computed(() => resolveThreadActivityPresentation(displayed()));
  const exitingPresentation = computed(() =>
    exiting() === null ? null : resolveThreadActivityPresentation(exiting()),
  );

  return (
    <View
      testID={`thread-activity-${props.threadId}`}
      accessible={true}
      role="status"
      accessibilityLabel={presentation().accessibilityLabel}
      accessibilityValue={{ text: presentation().kind ?? "loading" }}
      class="relative size-[18px] shrink-0 items-center justify-center"
    >
      <Image
        src={ACTIVITY_RING_SVG}
        importantForAccessibility="no"
        class="size-[18px] shrink-0 tint-foreground/75"
        style={ringMotion.style}
      />
      <If when={exitingPresentation()?.icon}>
        {(icon) => (
          <View
            importantForAccessibility="no"
            class="absolute inset-0 items-center justify-center"
            style={exitMotion.style}
          >
            <Image
              src={ICONS[icon()]}
              importantForAccessibility="no"
              class="size-2.5 shrink-0 tint-foreground/85"
            />
          </View>
        )}
      </If>
      <If when={presentation().icon}>
        {(icon) => (
          <View
            testID={`thread-activity-icon-${props.threadId}`}
            importantForAccessibility="no"
            class="absolute inset-0 items-center justify-center"
            style={enterMotion.style}
          >
            <Image
              src={ICONS[icon()]}
              importantForAccessibility="no"
              class="size-2.5 shrink-0 tint-foreground/85"
            />
          </View>
        )}
      </If>
    </View>
  );
}
