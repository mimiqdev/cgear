import { signal } from "nsh";
import { uiStorage } from "./nshPersistence";
import {
  isBuiltInRightPanelSurface, MAX_CLOSED_SURFACES, resolveWebStorage,
  type AnyRightPanelSurface, type WebStorageLike,
} from "./workspaceLayout";

export interface ClosedPanelView {
  environmentId: string;
  threadId: string;
  surface: AnyRightPanelSurface;
}

const storageKey = "cgear.ui.closedPanelViews";

function sameTarget(a: ClosedPanelView, b: ClosedPanelView) {
  return a.environmentId === b.environmentId && a.threadId === b.threadId && a.surface.id === b.surface.id;
}

function load(storage?: WebStorageLike): ClosedPanelView[] {
  try {
    const data = JSON.parse(storage?.getItem(storageKey) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.filter(entry => entry && typeof entry.environmentId === "string" && entry.environmentId &&
      typeof entry.threadId === "string" && entry.threadId && isBuiltInRightPanelSurface(entry.surface) &&
      entry.surface.kind !== "terminal" && entry.surface.kind !== "preview").slice(0, MAX_CLOSED_SURFACES);
  } catch {
    return [];
  }
}

// The global shortcut follows the original owner. Per-panel menus retain their own local history.
export function createClosedPanelViews(storage?: WebStorageLike) {
  const target = storage ?? resolveWebStorage();
  let entries = load(target);
  const available = signal(entries.length > 0);
  const unsubscribe =
    storage === undefined
      ? uiStorage.subscribe(storageKey, () => {
          entries = load(target);
          available.set(entries.length > 0);
        })
      : null;
  function replace(next: ClosedPanelView[]) {
    entries = next.slice(0, MAX_CLOSED_SURFACES);
    available.set(entries.length > 0);
    try {
      target?.setItem(storageKey, JSON.stringify(entries.filter(entry =>
        entry.surface.kind !== "thread" && entry.surface.kind !== "preview")));
    } catch {
      // The current window can continue to use its in-memory history.
    }
  }
  return {
    available,
    dispose() {
      unsubscribe?.();
    },
    remember(views: ClosedPanelView[]) {
      const closed = views.filter(view => view.surface.kind !== "terminal");
      if (closed.length) replace([...closed, ...entries.filter(item => !closed.some(view => sameTarget(item, view)))]);
    },
    forget(view: ClosedPanelView) {
      if (entries.some(entry => sameTarget(entry, view))) replace(entries.filter(entry => !sameTarget(entry, view)));
    },
    forgetEnvironment(id: string) {
      replace(entries.filter(entry => entry.environmentId !== id));
    },
    take(check: (view: ClosedPanelView) => "pending" | "skip" | "restore") {
      while (entries.length) {
        const view = entries[0]!;
        const action = check(view);
        if (action === "pending") return null;
        replace(entries.slice(1));
        if (action === "restore") return view;
      }
      return null;
    },
  };
}
