import { expect, test } from "nsh/test";
import type { MotionChannel } from "nsh";
import {
  buildRotateSpringSpec,
  CHEVRON_ROTATE_SPRING,
  firstNumericKeyframeValue,
  ICON_MOTION_PRESETS,
  ICON_MOTION_SPECS,
  resolveActiveToolMotion,
  resolveChevronRotateDeg,
  resolveIconMotionSpec,
} from "./iconMotion";

test("all icon motion presets define valid channels and respect reduced motion", () => {
  for (const preset of ICON_MOTION_PRESETS) {
    const spec = resolveIconMotionSpec(preset);
    expect(spec.ignoreReduceMotion).not.toBe(true);
    expect(Array.isArray(spec.keyframes)).toBe(false);

    const channels = Object.entries(spec.keyframes as Record<MotionChannel, unknown[]>);
    expect(channels.length).toBeGreaterThan(0);
    for (const [, frames] of channels) {
      expect(frames.length).toBeGreaterThanOrEqual(2);
    }

    if (spec.spring !== undefined) {
      expect(spec.spring.stiffness ?? 0).toBeGreaterThan(0);
      expect(spec.spring.damping ?? 0).toBeGreaterThan(0);
      expect(spec.spring.mass ?? 0).toBeGreaterThan(0);
    } else {
      expect(spec.duration ?? 0).toBeGreaterThan(0);
      expect(
        spec.iterations === "infinite" ||
          (typeof spec.iterations === "number" && spec.iterations >= 1),
      ).toBe(true);
    }
  }
});

test("preset specs match expected choreography", () => {
  expect(ICON_MOTION_SPECS.spin.iterations).toBe("infinite");
  expect(ICON_MOTION_SPECS.spin.easing).toBe("linear");
  expect(ICON_MOTION_SPECS.spin.keyframes).toEqual({ rotate: [0, 360] });

  expect(ICON_MOTION_SPECS.breathe.direction).toBe("alternate");
  expect(ICON_MOTION_SPECS.breathe.iterations).toBe("infinite");
  expect(ICON_MOTION_SPECS.breathe.keyframes).toEqual({
    opacity: [0.5, 1],
    scale: [0.9, 1.12],
  });

  expect(ICON_MOTION_SPECS.pulse.direction).toBe("alternate");
  expect(ICON_MOTION_SPECS.pulse.iterations).toBe("infinite");
  expect(ICON_MOTION_SPECS.pulse.keyframes).toEqual({ opacity: [0.55, 1] });

  expect(ICON_MOTION_SPECS.wiggle.direction).toBe("alternate");
  expect(ICON_MOTION_SPECS.wiggle.iterations).toBe("infinite");
  expect(ICON_MOTION_SPECS.wiggle.keyframes).toEqual({ rotate: [-14, 14] });

  expect(ICON_MOTION_SPECS.wrench.direction).toBe("alternate");
  expect(ICON_MOTION_SPECS.wrench.iterations).toBe("infinite");
  expect(ICON_MOTION_SPECS.wrench.duration).toBe(650);
  expect(ICON_MOTION_SPECS.wrench.keyframes).toEqual({ rotate: [-22, 18] });

  expect(ICON_MOTION_SPECS.pop.iterations).toBeUndefined();
  expect(ICON_MOTION_SPECS.pop.spring).toBeDefined();
  expect(ICON_MOTION_SPECS.pop.keyframes).toEqual({ scale: [0.72, 1], opacity: [0.4, 1] });
  expect(firstNumericKeyframeValue(ICON_MOTION_SPECS.pop, "scale")).toBe(0.72);
  expect(firstNumericKeyframeValue(ICON_MOTION_SPECS.pop, "opacity")).toBe(0.4);
  expect(firstNumericKeyframeValue(ICON_MOTION_SPECS.pop, "rotate")).toBeUndefined();
});

test("maps active tool icons to matching motion presets", () => {
  expect(resolveActiveToolMotion("sparkles")).toBe("breathe");
  expect(resolveActiveToolMotion("search")).toBe("wiggle");
  expect(resolveActiveToolMotion("refresh")).toBe("spin");
  expect(resolveActiveToolMotion("rotateCcw")).toBe("spin");
  expect(resolveActiveToolMotion("terminal")).toBe("pulse");
  expect(resolveActiveToolMotion("wrench")).toBe("wrench");
  expect(resolveActiveToolMotion("fileCode")).toBe("pulse");
});

test("builds spring rotation specs for collapsible chevrons", () => {
  expect(resolveChevronRotateDeg(false)).toBe(0);
  expect(resolveChevronRotateDeg(true)).toBe(90);

  const spec = buildRotateSpringSpec(resolveChevronRotateDeg(true));
  expect(spec.keyframes).toEqual({ rotate: [90] });
  expect(spec.spring).toEqual(CHEVRON_ROTATE_SPRING);
  expect(spec.ignoreReduceMotion).not.toBe(true);
});
