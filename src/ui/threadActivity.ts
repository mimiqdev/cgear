import type { ThreadActivityKind } from "../contracts";
import type { IconName } from "./icons";

export const ACTIVITY_MIN_DISPLAY_MS = 800;
export const ACTIVITY_TRANSITION_MS = 180;

export interface ThreadActivityPresentation {
  readonly kind: ThreadActivityKind | null;
  readonly icon: IconName | null;
  readonly accessibilityLabel: string;
}

const DEFAULT_RUNNING_PRESENTATION: ThreadActivityPresentation = {
  kind: null,
  icon: null,
  accessibilityLabel: "Running",
};

export const THREAD_ACTIVITY_PRESENTATION: Readonly<
  Record<ThreadActivityKind, Omit<ThreadActivityPresentation, "kind">>
> = {
  terminal: {
    icon: "terminal",
    accessibilityLabel: "Running: executing terminal command",
  },
  python: {
    icon: "python",
    accessibilityLabel: "Running: running Python",
  },
  cargo: {
    icon: "cargo",
    accessibilityLabel: "Running: running Cargo/Rust",
  },
  git: {
    icon: "gitBranch",
    accessibilityLabel: "Running: running Git",
  },
  node: {
    icon: "node",
    accessibilityLabel: "Running: running Node/JS",
  },
  read: {
    icon: "fileText",
    accessibilityLabel: "Running: reading file",
  },
  edit: {
    icon: "pencil",
    accessibilityLabel: "Running: editing file",
  },
  search: {
    icon: "search",
    accessibilityLabel: "Running: searching",
  },
  web: {
    icon: "globe",
    accessibilityLabel: "Running: browsing web",
  },
  mcp: {
    icon: "plug",
    accessibilityLabel: "Running: calling MCP tool",
  },
  thinking: {
    icon: "sparkles",
    accessibilityLabel: "Running: thinking",
  },
  tool: {
    icon: "wrench",
    accessibilityLabel: "Running: running tool",
  },
};

export function resolveThreadActivityPresentation(
  activity: ThreadActivityKind | null | undefined,
): ThreadActivityPresentation {
  if (activity === null || activity === undefined) {
    return DEFAULT_RUNNING_PRESENTATION;
  }
  const entry = THREAD_ACTIVITY_PRESENTATION[activity];
  if (entry === undefined) {
    return {
      kind: "tool",
      ...THREAD_ACTIVITY_PRESENTATION.tool,
    };
  }
  return {
    kind: activity,
    ...entry,
  };
}

export interface ThreadActivityControllerOptions {
  readonly minDisplayMs?: number;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly cancel?: (handle: ReturnType<typeof setTimeout>) => void;
  readonly onChange: (next: ThreadActivityKind | null) => void;
}

export interface ThreadActivityController {
  readonly update: (running: boolean, activity: ThreadActivityKind | null | undefined) => void;
  readonly current: () => ThreadActivityKind | null;
  readonly dispose: () => void;
}

/**
 * Debounces inner activity icon changes with a minimum display duration so
 * rapid back-to-back commands coalesce cleanly instead of flickering, while
 * clearing immediately when the thread stops running.
 */
export function createThreadActivityController(
  options: ThreadActivityControllerOptions,
): ThreadActivityController {
  const minDisplayMs = options.minDisplayMs ?? ACTIVITY_MIN_DISPLAY_MS;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((cb, delayMs) => setTimeout(cb, delayMs));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle));

  let isRunning = false;
  let displayed: ThreadActivityKind | null = null;
  let shownAt = 0;
  let pending: ThreadActivityKind | null | undefined = undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  };

  const commit = (next: ThreadActivityKind | null) => {
    displayed = next;
    shownAt = now();
    pending = undefined;
    clearTimer();
    if (!disposed) {
      options.onChange(next);
    }
  };

  const update = (running: boolean, rawActivity: ThreadActivityKind | null | undefined) => {
    if (disposed) return;
    const next: ThreadActivityKind | null =
      rawActivity === undefined || rawActivity === null
        ? null
        : resolveThreadActivityPresentation(rawActivity).kind;

    if (!running) {
      isRunning = false;
      pending = undefined;
      clearTimer();
      if (displayed !== null) {
        displayed = null;
        shownAt = 0;
        options.onChange(null);
      }
      return;
    }

    if (!isRunning) {
      isRunning = true;
      commit(next);
      return;
    }

    if (next === displayed) {
      pending = undefined;
      clearTimer();
      return;
    }

    // Never hold an empty ring once a concrete tool activity starts.
    if (displayed === null && next !== null) {
      commit(next);
      return;
    }

    const elapsed = Math.max(0, now() - shownAt);
    if (elapsed >= minDisplayMs) {
      commit(next);
      return;
    }

    pending = next;
    if (timer === null) {
      timer = schedule(() => {
        timer = null;
        if (disposed || !isRunning || pending === undefined) return;
        const target = pending;
        pending = undefined;
        if (target !== displayed) {
          commit(target);
        }
      }, minDisplayMs - elapsed);
    }
  };

  const dispose = () => {
    disposed = true;
    pending = undefined;
    clearTimer();
  };

  return {
    update,
    current: () => displayed,
    dispose,
  };
}
