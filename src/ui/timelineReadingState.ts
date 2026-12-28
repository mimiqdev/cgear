/**
 * In-memory reading state of the timeline, kept outside the component so it
 * survives thread switches and unmounts (other main pages, Topic Overview).
 * Nothing here is persisted across reloads.
 *
 * The anchor is the first item of the row at the top of the viewport plus the
 * distance scrolled into that row. An item id stays valid when a work-group or
 * notification row is re-keyed by prepended items.
 */
import type { TurnItemId } from "../contracts";

export const TIMELINE_READING_STATE_LIMIT = 100;

/** How long a restored anchor may still be dropped by a replacing snapshot. */
export const RESTORED_ANCHOR_GUARD_MS = 4000;

export interface ReadingScope {
  readonly environmentId: string;
  readonly threadId: string;
  /** Side chat and subagent views keep their own position. */
  readonly embedded: boolean;
}

export type ExpandedItems = Readonly<Record<TurnItemId, boolean>>;

export interface ReadingAnchor {
  readonly itemId: TurnItemId;
  /** How far past the row's start the viewport begins. */
  readonly offset: number;
}

export interface ReadingState {
  readonly atBottom: boolean;
  readonly anchor: ReadingAnchor | null;
  /** Item ids belonging to expanded work groups. */
  readonly expandedWorkItems: ExpandedItems;
  readonly expandedDelegations: ExpandedItems;
}

const INITIAL_STATE: ReadingState = {
  atBottom: true,
  anchor: null,
  expandedWorkItems: {},
  expandedDelegations: {},
};

export function readingScopeKey(scope: ReadingScope): string {
  return JSON.stringify([scope.environmentId, scope.threadId, scope.embedded]);
}

export class TimelineReadingStore {
  private readonly entries = new Map<string, { scope: ReadingScope; state: ReadingState }>();

  private readonly limit: number;

  constructor(limit = TIMELINE_READING_STATE_LIMIT) {
    this.limit = limit;
  }

  get size(): number {
    return this.entries.size;
  }

  get(scope: ReadingScope): ReadingState | null {
    const key = readingScopeKey(scope);
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.state;
  }

  update(scope: ReadingScope, patch: Partial<ReadingState>): void {
    const state = { ...(this.get(scope) ?? INITIAL_STATE), ...patch };
    this.entries.set(readingScopeKey(scope), { scope, state });
    while (this.entries.size > this.limit) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  forgetThread(environmentId: string, threadId: string): void {
    for (const [key, { scope }] of this.entries) {
      if (scope.environmentId === environmentId && scope.threadId === threadId) {
        this.entries.delete(key);
      }
    }
  }

  forgetEnvironment(environmentId: string): void {
    for (const [key, { scope }] of this.entries) {
      if (scope.environmentId === environmentId) this.entries.delete(key);
    }
  }
}

export const timelineReadingStore = new TimelineReadingStore();

export type RestorePlan =
  /** An explicit target (item, citation, deep link) owns the scroll position. */
  | { readonly kind: "target" }
  | { readonly kind: "bottom" }
  | ({ readonly kind: "anchor" } & ReadingAnchor);

export function planRestore(saved: ReadingState | null, hasExplicitTarget: boolean): RestorePlan {
  if (hasExplicitTarget) return { kind: "target" };
  if (saved === null || saved.atBottom || saved.anchor === null) return { kind: "bottom" };
  return { kind: "anchor", ...saved.anchor };
}

export type RestoreStep =
  | { readonly kind: "wait" }
  | { readonly kind: "bottom" }
  | ({ readonly kind: "anchor"; readonly index: number } & ReadingAnchor);

/** A missing anchor resolves to the bottom, once; it is never retried. */
export function resolveRestore(
  plan: Exclude<RestorePlan, { kind: "target" }>,
  loaded: {
    readonly detailReady: boolean;
    readonly itemCount: number;
    readonly rowIndexOf: (itemId: TurnItemId) => number;
  },
): RestoreStep {
  if (!loaded.detailReady) return { kind: "wait" };
  if (plan.kind === "bottom") return { kind: "bottom" };
  if (loaded.itemCount === 0) return { kind: "wait" };
  const index = loaded.rowIndexOf(plan.itemId);
  return index >= 0 ? { ...plan, index } : { kind: "bottom" };
}

/**
 * Binds one mounted timeline to the thread it is showing. Positions are written
 * only for that thread, and only once its restore has finished, so events that
 * arrive around a thread switch cannot overwrite either thread's state.
 */
export class TimelineReadingSession {
  private scope: ReadingScope | null = null;
  private plan: Exclude<RestorePlan, { kind: "target" }> | null = null;
  private guard: { itemId: TurnItemId; until: number } | null = null;

  private readonly store: TimelineReadingStore;

  constructor(store: TimelineReadingStore) {
    this.store = store;
  }

  begin(
    scope: ReadingScope | null,
    hasExplicitTarget: boolean,
  ): { plan: RestorePlan; saved: ReadingState } {
    const saved = scope === null ? null : this.store.get(scope);
    const plan = planRestore(saved, hasExplicitTarget);
    this.scope = scope;
    this.plan = scope === null || plan.kind === "target" ? null : plan;
    this.guard = null;
    return { plan, saved: saved ?? INITIAL_STATE };
  }

  end(): void {
    this.scope = null;
    this.plan = null;
    this.guard = null;
  }

  pendingRestore(): Exclude<RestorePlan, { kind: "target" }> | null {
    return this.plan;
  }

  /** A target or a reader action takes over from the saved position. */
  cancelRestore(): void {
    this.plan = null;
    this.guard = null;
  }

  finishRestore(anchorItemId: TurnItemId | null, now: number): void {
    this.plan = null;
    if (anchorItemId === null) return;
    this.guard = { itemId: anchorItemId, until: now + RESTORED_ANCHOR_GUARD_MS };
  }

  /** Whether positions of `current` may be written now. */
  isTracking(current: ReadingScope | null): boolean {
    return this.isCurrent(current) && this.plan === null;
  }

  /** Without an anchor the previously saved one is kept. */
  record(
    current: ReadingScope | null,
    view: { atBottom: boolean; hasItems: boolean; anchor?: ReadingAnchor },
  ): void {
    if (!this.isTracking(current) || !view.hasItems) return;
    this.store.update(current!, {
      atBottom: view.atBottom,
      ...(view.anchor !== undefined ? { anchor: view.anchor } : {}),
    });
  }

  /**
   * True once if a fresh snapshot removed the anchor shortly after it was
   * restored; the caller then falls back to the bottom.
   */
  takeDroppedAnchor(
    current: ReadingScope | null,
    isLoaded: (itemId: TurnItemId) => boolean,
    now: number,
  ): boolean {
    const guard = this.guard;
    if (guard === null || !this.isCurrent(current)) return false;
    if (now > guard.until) {
      this.guard = null;
      return false;
    }
    if (isLoaded(guard.itemId)) return false;
    this.guard = null;
    return true;
  }

  /** Expansion always belongs to the thread the session was begun for. */
  saveExpansion(expandedWorkItems: ExpandedItems, expandedDelegations: ExpandedItems): void {
    if (this.scope === null) return;
    this.store.update(this.scope, { expandedWorkItems, expandedDelegations });
  }

  private isCurrent(current: ReadingScope | null): boolean {
    return (
      current !== null &&
      this.scope !== null &&
      readingScopeKey(current) === readingScopeKey(this.scope)
    );
  }
}
