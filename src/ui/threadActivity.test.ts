import { expect, test } from "nsh/test";
import type { ThreadActivityKind } from "../contracts";
import {
  ACTIVITY_MIN_DISPLAY_MS,
  createThreadActivityController,
  resolveThreadActivityPresentation,
  THREAD_ACTIVITY_PRESENTATION,
} from "./threadActivity";

const ALL_ACTIVITY_KINDS: readonly ThreadActivityKind[] = [
  "terminal",
  "python",
  "cargo",
  "git",
  "node",
  "read",
  "edit",
  "search",
  "web",
  "mcp",
  "thinking",
  "tool",
];

test("every activity kind maps to an icon and readable accessibility label", () => {
  for (const kind of ALL_ACTIVITY_KINDS) {
    const presentation = resolveThreadActivityPresentation(kind);
    expect(presentation.kind).toBe(kind);
    expect(presentation.icon).not.toBeNull();
    expect(presentation.accessibilityLabel.startsWith("Running:")).toBe(true);
    expect(THREAD_ACTIVITY_PRESENTATION[kind]).toBeDefined();
  }

  expect(resolveThreadActivityPresentation("terminal").icon).toBe("terminal");
  expect(resolveThreadActivityPresentation("python").icon).toBe("python");
  expect(resolveThreadActivityPresentation("cargo").icon).toBe("cargo");
  expect(resolveThreadActivityPresentation("cargo").accessibilityLabel).toBe("Running: running Cargo/Rust");
  expect(resolveThreadActivityPresentation("git").icon).toBe("gitBranch");
  expect(resolveThreadActivityPresentation("git").accessibilityLabel).toBe("Running: running Git");
  expect(resolveThreadActivityPresentation("node").icon).toBe("node");
  expect(resolveThreadActivityPresentation("node").accessibilityLabel).toBe("Running: running Node/JS");
  expect(resolveThreadActivityPresentation("tool").icon).toBe("wrench");
});

test("missing activity falls back to default running ring without icon", () => {
  const missing = resolveThreadActivityPresentation(undefined);
  expect(missing.kind).toBeNull();
  expect(missing.icon).toBeNull();
  expect(missing.accessibilityLabel).toBe("Running");

  const nulled = resolveThreadActivityPresentation(null);
  expect(nulled.kind).toBeNull();
  expect(nulled.icon).toBeNull();
  expect(nulled.accessibilityLabel).toBe("Running");
});

test("unknown runtime activity degrades to generic tool icon instead of blank or error", () => {
  const degraded = resolveThreadActivityPresentation("mystery" as ThreadActivityKind);
  expect(degraded.kind).toBe("tool");
  expect(degraded.icon).toBe("wrench");
  expect(degraded.accessibilityLabel).toBe("Running: running tool");
});

test("activity controller enforces minimum display time and coalesces rapid bursts", () => {
  let clock = 1_000;
  let nextHandle = 1;
  const timers = new Map<number, { fireAt: number; cb: () => void }>();
  const changes: (ThreadActivityKind | null)[] = [];

  const controller = createThreadActivityController({
    minDisplayMs: ACTIVITY_MIN_DISPLAY_MS,
    now: () => clock,
    schedule: (cb, delayMs) => {
      const id = nextHandle++;
      timers.set(id, { fireAt: clock + delayMs, cb });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (handle) => {
      timers.delete(handle as unknown as number);
    },
    onChange: (next) => changes.push(next),
  });

  const advance = (ms: number) => {
    clock += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.fireAt <= clock) {
        timers.delete(id);
        entry.cb();
      }
    }
  };

  controller.update(true, "terminal");
  expect(changes).toEqual(["terminal"]);

  // Rapid switches within min display window must not flicker intermediate icons.
  advance(120);
  controller.update(true, "read");
  advance(120);
  controller.update(true, "search");
  advance(120);
  controller.update(true, "python");
  expect(changes).toEqual(["terminal"]);
  expect(controller.current()).toBe("terminal");

  // Once the minimum display window expires, transition directly to latest pending ("python").
  advance(ACTIVITY_MIN_DISPLAY_MS - 360);
  expect(changes).toEqual(["terminal", "python"]);
  expect(controller.current()).toBe("python");

  // Returning to the current activity before deadline cancels the pending transition.
  advance(100);
  controller.update(true, "edit");
  advance(100);
  controller.update(true, "python");
  expect(timers.size).toBe(0);
  advance(ACTIVITY_MIN_DISPLAY_MS);
  expect(changes).toEqual(["terminal", "python"]);

  controller.dispose();
});

test("empty ring transitions immediately to concrete activity and stop clears immediately", () => {
  let clock = 0;
  let nextHandle = 1;
  const timers = new Map<number, { fireAt: number; cb: () => void }>();
  const changes: (ThreadActivityKind | null)[] = [];

  const controller = createThreadActivityController({
    minDisplayMs: 800,
    now: () => clock,
    schedule: (cb, delayMs) => {
      const id = nextHandle++;
      timers.set(id, { fireAt: clock + delayMs, cb });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (handle) => {
      timers.delete(handle as unknown as number);
    },
    onChange: (next) => changes.push(next),
  });

  // Start running with no tool call (empty ring).
  controller.update(true, undefined);
  expect(changes).toEqual([null]);

  // Concrete tool arrives 50ms later -> show immediately without waiting 800ms.
  clock = 50;
  controller.update(true, "terminal");
  expect(changes).toEqual([null, "terminal"]);

  // Queue another tool then stop immediately -> cancel timer and clear activity right away.
  clock = 150;
  controller.update(true, "python");
  expect(timers.size).toBe(1);

  controller.update(false, "python");
  expect(timers.size).toBe(0);
  expect(changes).toEqual([null, "terminal", null]);
  expect(controller.current()).toBeNull();

  controller.dispose();
});
