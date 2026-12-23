import type { ThreadId } from "../contracts";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/RightPanelTabs.tsx (selection ranges, sortable tabs, context menu)
// - apps/web/src/rightPanelStore.ts (moveSurfaces, close* surfaces)
// - apps/web/src/closedViewStore.ts and reopenClosedView.ts (closed-tab history)

export interface RightPanelTabSurfaceLike {
  readonly id: string;
  readonly kind: string;
  readonly threadId?: ThreadId;
}

export type RightPanelSelectionScope = string | null;

export interface RightPanelSelection {
  readonly scope: RightPanelSelectionScope;
  readonly anchorId: string;
  readonly endId: string;
}

export interface RightPanelDragPayload {
  readonly type: "right-panel-tabs";
  readonly draggedId: string;
  readonly ids: readonly string[];
  readonly wasSelected: boolean;
}

/** Matches the upstream Shift-click range, anchored on the active tab. */
export function rightPanelSelectionIds<T extends RightPanelTabSurfaceLike>(
  surfaces: readonly T[],
  activeSurfaceId: string | null,
  selection: RightPanelSelection | null,
  scope: RightPanelSelectionScope,
): string[] {
  if (selection === null || activeSurfaceId === null) return [];
  if (selection.scope !== scope || selection.anchorId !== activeSurfaceId) return [];
  const anchorIndex = surfaces.findIndex((surface) => surface.id === selection.anchorId);
  const endIndex = surfaces.findIndex((surface) => surface.id === selection.endId);
  if (anchorIndex < 0 || endIndex < 0) return [];
  const start = Math.min(anchorIndex, endIndex);
  const end = Math.max(anchorIndex, endIndex);
  return surfaces.slice(start, end + 1).map((surface) => surface.id);
}

export function shiftClickSelection(
  activeSurfaceId: string | null,
  clickedSurfaceId: string,
  scope: RightPanelSelectionScope,
): RightPanelSelection | null {
  if (activeSurfaceId === null || clickedSurfaceId === activeSurfaceId) return null;
  return {
    scope,
    anchorId: activeSurfaceId,
    endId: clickedSurfaceId,
  };
}

/** Toggles one tab for touch selection; active tab stays where it is. */
export function toggleRightPanelSelection(
  selectedIds: readonly string[],
  surfaceId: string,
): string[] {
  if (selectedIds.includes(surfaceId)) {
    return selectedIds.filter((id) => id !== surfaceId);
  }
  return [...selectedIds, surfaceId];
}

/** Drops closed/stale ids and duplicates from a touch selection. */
export function pruneRightPanelSelection(
  selectedIds: readonly string[],
  availableIds: readonly string[],
): string[] {
  const available = new Set(availableIds);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of selectedIds) {
    if (!available.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Same insertion rule as T3's rightPanelStore.moveSurfaces. */
export function moveRightPanelSurfaces<T extends RightPanelTabSurfaceLike>(
  surfaces: readonly T[],
  movingIds: readonly string[],
  targetId: string,
): T[] {
  const moving = new Set(movingIds);
  if (moving.size === 0 || moving.has(targetId)) return surfaces.slice();
  const firstIndex = surfaces.findIndex((surface) => moving.has(surface.id));
  const targetIndex = surfaces.findIndex((surface) => surface.id === targetId);
  if (firstIndex < 0 || targetIndex < 0) return surfaces.slice();

  const dragged = surfaces.filter((surface) => moving.has(surface.id));
  const remaining = surfaces.filter((surface) => !moving.has(surface.id));
  const targetInRemaining = remaining.findIndex((surface) => surface.id === targetId);
  const insertIndex = targetInRemaining + (firstIndex < targetIndex ? 1 : 0);
  remaining.splice(insertIndex, 0, ...dragged);
  return remaining;
}

/** Keyboard step reordering keeps a selected block together. */
export function moveRightPanelSurfacesByStep<T extends RightPanelTabSurfaceLike>(
  surfaces: readonly T[],
  movingIds: readonly string[],
  step: -1 | 1,
): T[] {
  const moving = new Set(movingIds);
  const indices = surfaces
    .map((surface, index) => (moving.has(surface.id) ? index : -1))
    .filter((index) => index >= 0);
  if (indices.length === 0) return surfaces.slice();
  const firstIndex = indices[0]!;
  const lastIndex = indices[indices.length - 1]!;
  const neighborIndex = step < 0 ? firstIndex - 1 : lastIndex + 1;
  if (neighborIndex < 0 || neighborIndex >= surfaces.length) return surfaces.slice();
  const neighbor = surfaces[neighborIndex]!;
  if (moving.has(neighbor.id)) return surfaces.slice();

  const dragged = surfaces.filter((surface) => moving.has(surface.id));
  const remaining = surfaces.filter((surface) => !moving.has(surface.id));
  const neighborInRemaining = remaining.findIndex((surface) => surface.id === neighbor.id);
  const insertIndex = step < 0 ? neighborInRemaining : neighborInRemaining + 1;
  remaining.splice(insertIndex, 0, ...dragged);
  return remaining;
}

export function adjacentRightPanelSurfaceId<T extends RightPanelTabSurfaceLike>(
  surfaces: readonly T[],
  currentId: string | null,
  step: -1 | 1,
): string | null {
  if (surfaces.length === 0) return null;
  const index = currentId === null ? -1 : surfaces.findIndex((surface) => surface.id === currentId);
  if (index < 0) return surfaces[step < 0 ? surfaces.length - 1 : 0]!.id;
  const nextIndex = (index + step + surfaces.length) % surfaces.length;
  return surfaces[nextIndex]!.id;
}

export interface RightPanelClosureInput<T extends RightPanelTabSurfaceLike> {
  readonly surfaces: readonly T[];
  readonly activeSurfaceId: string;
  readonly closedSurfaces: readonly T[];
  readonly closingIds: readonly string[];
  readonly fallbackSurface: T;
  readonly maxClosed: number;
  readonly forcedActiveId?: string | null;
  readonly fallbackActiveId?: string | null;
}

export interface RightPanelClosureState<T extends RightPanelTabSurfaceLike> {
  readonly surfaces: T[];
  readonly activeSurfaceId: string;
  readonly closedSurfaces: T[];
  readonly closedPanel: boolean;
  readonly closedActive: boolean;
}

/**
 * Batch close with T3's closed-tab order: non-active tabs keep their order,
 * the active tab is remembered last so reopening restores it first.
 */
export function closeRightPanelSurfaces<T extends RightPanelTabSurfaceLike>(
  input: RightPanelClosureInput<T>,
): RightPanelClosureState<T> {
  const closing = new Set(input.closingIds);
  const removed = input.surfaces.filter((surface) => closing.has(surface.id));
  if (removed.length === 0) {
    return {
      surfaces: input.surfaces.slice(),
      activeSurfaceId: input.activeSurfaceId,
      closedSurfaces: input.closedSurfaces.slice(),
      closedPanel: false,
      closedActive: false,
    };
  }
  const remaining = input.surfaces.filter((surface) => !closing.has(surface.id));
  const activeIndex = input.surfaces.findIndex(
    (surface) => surface.id === input.activeSurfaceId,
  );
  const closedActive = closing.has(input.activeSurfaceId);
  const closedPanel = remaining.length === 0;
  const pageFallback = remaining.length === 0 ? input.fallbackSurface : null;
  const surfaces = remaining.length > 0 ? remaining : [input.fallbackSurface];

  let activeSurfaceId = input.activeSurfaceId;
  const forced =
    input.forcedActiveId !== undefined && input.forcedActiveId !== null
      ? remaining.find((surface) => surface.id === input.forcedActiveId)
      : undefined;
  if (forced !== undefined) {
    activeSurfaceId = forced.id;
  } else if (closedActive) {
    const fallback =
      input.fallbackActiveId !== undefined && input.fallbackActiveId !== null
        ? remaining.find((surface) => surface.id === input.fallbackActiveId)
        : undefined;
    if (fallback !== undefined) {
      activeSurfaceId = fallback.id;
    } else if (remaining.length > 0) {
      const preceding = input.surfaces
        .slice(0, Math.max(0, activeIndex))
        .filter((surface) => !closing.has(surface.id)).length;
      activeSurfaceId = remaining[Math.min(preceding, remaining.length - 1)]!.id;
    } else {
      activeSurfaceId = input.fallbackSurface.id;
    }
  } else if (remaining.length === 0) {
    activeSurfaceId = input.fallbackSurface.id;
  }

  const orderedClosed = [
    ...removed.filter((surface) => surface.id !== input.activeSurfaceId),
    ...removed.filter((surface) => surface.id === input.activeSurfaceId),
  ];
  const closedSurfaces = input.closedSurfaces
    .filter((surface) => !closing.has(surface.id))
    .slice();
  for (const surface of orderedClosed) {
    if (pageFallback !== null && surface.id === pageFallback.id) continue;
    closedSurfaces.push(surface);
  }
  const capped = closedSurfaces.slice(-Math.max(0, input.maxClosed));

  return {
    surfaces,
    activeSurfaceId,
    closedSurfaces: capped,
    closedPanel,
    closedActive,
  };
}

export interface RightPanelReopenPlan<T extends RightPanelTabSurfaceLike> {
  readonly surface: T | null;
  readonly closedSurfaces: T[];
}

export function planReopenRightPanelSurface<T extends RightPanelTabSurfaceLike>(
  surfaces: readonly T[],
  closedSurfaces: readonly T[],
  canReopen: (surface: T) => boolean,
): RightPanelReopenPlan<T> {
  const openIds = new Set(surfaces.map((surface) => surface.id));
  for (let index = closedSurfaces.length - 1; index >= 0; index -= 1) {
    const candidate = closedSurfaces[index]!;
    if (openIds.has(candidate.id)) continue;
    if (!canReopen(candidate)) continue;
    return {
      surface: candidate,
      closedSurfaces: closedSurfaces.slice(0, index),
    };
  }
  return { surface: null, closedSurfaces: [] };
}

export interface RightPanelReopenAllState<T extends RightPanelTabSurfaceLike> {
  readonly surfaces: T[];
  readonly activeSurfaceId: string;
  readonly closedSurfaces: T[];
  readonly reopenedIds: string[];
}

export function reopenAllRightPanelSurfaces<T extends RightPanelTabSurfaceLike>(input: {
  readonly surfaces: readonly T[];
  readonly activeSurfaceId: string;
  readonly closedSurfaces: readonly T[];
  readonly canReopen: (surface: T) => boolean;
}): RightPanelReopenAllState<T> {
  const openIds = new Set(input.surfaces.map((surface) => surface.id));
  const restored: T[] = [];
  for (const candidate of input.closedSurfaces) {
    if (openIds.has(candidate.id)) continue;
    if (!input.canReopen(candidate)) continue;
    openIds.add(candidate.id);
    restored.push(candidate);
  }
  if (restored.length === 0) {
    return {
      surfaces: input.surfaces.slice(),
      activeSurfaceId: input.activeSurfaceId,
      closedSurfaces: [],
      reopenedIds: [],
    };
  }
  return {
    surfaces: [...input.surfaces, ...restored],
    activeSurfaceId: restored[restored.length - 1]!.id,
    closedSurfaces: [],
    reopenedIds: restored.map((surface) => surface.id),
  };
}

export function createRightPanelDragPayload(
  draggedId: string,
  selectedIds: readonly string[],
): RightPanelDragPayload {
  const wasSelected = selectedIds.includes(draggedId);
  return {
    type: "right-panel-tabs",
    draggedId,
    ids: wasSelected ? selectedIds.slice() : [draggedId],
    wasSelected,
  };
}

export function parseRightPanelDragPayload(value: unknown): RightPanelDragPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as {
    type?: unknown;
    draggedId?: unknown;
    ids?: unknown;
    wasSelected?: unknown;
  };
  if (candidate.type !== "right-panel-tabs") return null;
  if (typeof candidate.draggedId !== "string" || candidate.draggedId === "") return null;
  if (!Array.isArray(candidate.ids)) return null;
  const ids: string[] = [];
  for (const id of candidate.ids) {
    if (typeof id !== "string" || id === "") return null;
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length === 0 || !ids.includes(candidate.draggedId)) return null;
  return {
    type: "right-panel-tabs",
    draggedId: candidate.draggedId,
    ids,
    wasSelected: candidate.wasSelected === true,
  };
}

export interface RightPanelScrollMetrics {
  readonly offsetX: number;
  readonly contentWidth: number;
  readonly viewportWidth: number;
}

export function clampRightPanelTabScrollOffset(
  offsetX: number,
  contentWidth: number,
  viewportWidth: number,
): number {
  const maxOffset = Math.max(0, contentWidth - viewportWidth);
  if (!Number.isFinite(offsetX)) return 0;
  return Math.max(0, Math.min(maxOffset, offsetX));
}

export function resolveTabDragAutoScrollDirection(input: {
  readonly pointerViewportX: number;
  readonly scroll: RightPanelScrollMetrics;
  readonly edgeSize?: number;
}): -1 | 0 | 1 {
  const maxOffset = Math.max(0, input.scroll.contentWidth - input.scroll.viewportWidth);
  if (maxOffset <= 0) return 0;
  const edge = input.edgeSize ?? 28;
  if (
    input.pointerViewportX <= edge &&
    input.scroll.offsetX > 0
  ) {
    return -1;
  }
  if (
    input.pointerViewportX >= input.scroll.viewportWidth - edge &&
    input.scroll.offsetX < maxOffset
  ) {
    return 1;
  }
  return 0;
}
