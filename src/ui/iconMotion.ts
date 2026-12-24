import type { MotionChannel, MotionSpec, MotionSpring } from "nsh";

export type IconMotionPreset = "spin" | "pulse" | "breathe" | "wiggle" | "wrench" | "pop";

export const ICON_MOTION_PRESETS: readonly IconMotionPreset[] = [
  "spin",
  "pulse",
  "breathe",
  "wiggle",
  "wrench",
  "pop",
];

export const CHEVRON_ROTATE_SPRING: MotionSpring = {
  stiffness: 380,
  damping: 32,
  mass: 0.9,
};

export const ICON_MOTION_SPECS: Readonly<Record<IconMotionPreset, MotionSpec>> = {
  spin: {
    keyframes: { rotate: [0, 360] },
    duration: 1100,
    easing: "linear",
    iterations: "infinite",
  },
  breathe: {
    keyframes: { opacity: [0.5, 1], scale: [0.9, 1.12] },
    duration: 1200,
    easing: "easeInOut",
    direction: "alternate",
    iterations: "infinite",
  },
  pulse: {
    keyframes: { opacity: [0.55, 1] },
    duration: 1000,
    easing: "easeInOut",
    direction: "alternate",
    iterations: "infinite",
  },
  wiggle: {
    keyframes: { rotate: [-14, 14] },
    duration: 650,
    easing: "easeInOut",
    direction: "alternate",
    iterations: "infinite",
  },
  wrench: {
    keyframes: { rotate: [-22, 18] },
    duration: 650,
    easing: "easeInOut",
    direction: "alternate",
    iterations: "infinite",
  },
  pop: {
    keyframes: { scale: [0.72, 1], opacity: [0.4, 1] },
    spring: { stiffness: 420, damping: 24, mass: 0.8 },
  },
};

export function resolveIconMotionSpec(preset: IconMotionPreset): MotionSpec {
  return ICON_MOTION_SPECS[preset];
}

export function resolveActiveToolMotion(icon: string): IconMotionPreset {
  switch (icon) {
    case "sparkles":
      return "breathe";
    case "search":
      return "wiggle";
    case "wrench":
      return "wrench";
    case "refresh":
    case "rotateCcw":
      return "spin";
    default:
      return "pulse";
  }
}

export function resolveChevronRotateDeg(expanded: boolean): number {
  return expanded ? 90 : 0;
}

export function buildRotateSpringSpec(targetDeg: number): MotionSpec {
  return {
    keyframes: { rotate: [targetDeg] },
    spring: CHEVRON_ROTATE_SPRING,
  };
}

export function firstNumericKeyframeValue(
  spec: MotionSpec,
  channel: MotionChannel,
): number | undefined {
  if (Array.isArray(spec.keyframes)) {
    const frame = spec.keyframes[0];
    const value = frame?.[channel];
    return typeof value === "number" ? value : undefined;
  }
  const values = spec.keyframes[channel];
  const first = values?.[0];
  if (typeof first === "number") return first;
  if (typeof first === "object" && first !== null && typeof first.value === "number") {
    return first.value;
  }
  return undefined;
}
