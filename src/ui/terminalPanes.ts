import { terminalReplayText } from "./terminalReplay";
import type { TerminalId } from "../contracts";

export const MAX_TERMINALS_PER_GROUP = 4;
export const TERMINAL_LAYOUTS_STORAGE_KEY = "cgear.ui.terminalLayouts";
export const TERMINAL_PANE_RESIZE_SCALE = 1000;
export const TERMINAL_PANE_MIN_SIZE = 100;
export const TERMINAL_PANE_MIN_FRACTION =
  TERMINAL_PANE_MIN_SIZE / TERMINAL_PANE_RESIZE_SCALE;
export const TERMINAL_PANE_KEYBOARD_STEP = 0.05;

export type TerminalSplitDirection = "horizontal" | "vertical";

export interface TerminalGroup {
  id: string;
  terminalIds: TerminalId[];
  splitDirection?: TerminalSplitDirection;
  paneFractions?: number[];
}

export interface TerminalLayoutState {
  terminalIds: TerminalId[];
  terminalGroups: TerminalGroup[];
  activeTerminalId: TerminalId | "";
  activeTerminalGroupId: string;
}

export interface TerminalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface TerminalOutputBufferLike {
  readonly replay: object;
  readonly displayed: number;
  readonly output: string;
  readonly alternateScreen?: number;
}

export interface TerminalOutputCursor {
  readonly terminalId: TerminalId | null;
  readonly replay: object | null;
  readonly displayed: number;
}

export interface TerminalOutputSync {
  readonly reset: boolean;
  readonly chunks: readonly string[];
  readonly cursor: TerminalOutputCursor;
}

export const EMPTY_TERMINAL_OUTPUT_CURSOR: TerminalOutputCursor = {
  terminalId: null,
  replay: null,
  displayed: 0,
};

export function createEmptyTerminalLayout(): TerminalLayoutState {
  return {
    terminalIds: [],
    terminalGroups: [],
    activeTerminalId: "",
    activeTerminalGroupId: "",
  };
}

export function terminalThreadKey(environmentId: string, threadId: string): string {
  return JSON.stringify([environmentId, threadId]);
}

export function resolveTerminalStorage(): TerminalStorageLike | undefined {
  try {
    const storage = (globalThis as { localStorage?: TerminalStorageLike | null }).localStorage;
    if (
      storage !== undefined &&
      storage !== null &&
      typeof storage.getItem === "function" &&
      typeof storage.setItem === "function"
    ) {
      return storage;
    }
  } catch {
    // Storage may be unavailable or blocked in restricted contexts.
  }
  return undefined;
}

function isValidTerminalId(terminalId: string): boolean {
  return terminalId.trim().length > 0;
}

function normalizeTerminalIds(terminalIds: readonly string[]): TerminalId[] {
  const normalized: TerminalId[] = [];
  const seen = new Set<string>();
  for (const terminalId of terminalIds) {
    const trimmed = terminalId.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed as TerminalId);
  }
  return normalized;
}

function fallbackGroupId(terminalId: string): string {
  return `group-${terminalId}`;
}

function assignUniqueGroupId(baseId: string, usedGroupIds: Set<string>): string {
  let candidate = baseId;
  let index = 2;
  while (usedGroupIds.has(candidate)) {
    candidate = `${baseId}-${index}`;
    index += 1;
  }
  usedGroupIds.add(candidate);
  return candidate;
}

function normalizePaneFractions(
  fractions: readonly number[] | undefined,
  count: number,
): number[] | undefined {
  if (
    fractions === undefined ||
    count < 2 ||
    fractions.length !== count ||
    !fractions.every(
      (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
    )
  ) {
    return undefined;
  }
  const total = fractions.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return undefined;
  const raw = fractions.map((value) => value / total);
  const min = TERMINAL_PANE_MIN_FRACTION;
  const values = raw.slice();
  const fixed = new Array<boolean>(count).fill(false);
  for (let pass = 0; pass < count; pass += 1) {
    const fixedCount = fixed.filter(Boolean).length;
    const remaining = 1 - fixedCount * min;
    let freeWeight = 0;
    for (let index = 0; index < count; index += 1) {
      if (!fixed[index]) freeWeight += raw[index]!;
    }
    if (!(freeWeight > 0) || remaining <= 0) return undefined;
    let changed = false;
    for (let index = 0; index < count; index += 1) {
      if (fixed[index]) {
        values[index] = min;
        continue;
      }
      values[index] = (remaining * raw[index]!) / freeWeight;
      if (values[index]! < min - 1e-9) {
        values[index] = min;
        fixed[index] = true;
        changed = true;
      }
    }
    if (!changed) break;
  }
  const sum = values.reduce((totalValue, value) => totalValue + value, 0);
  if (!(sum > 0)) return undefined;
  let normalized = values.map((value) => value / sum);
  const rounded = normalized.map(
    (value) => Math.round(value * 1_000_000) / 1_000_000,
  );
  const roundedSum = rounded.reduce((totalValue, value) => totalValue + value, 0);
  let maxIndex = 0;
  for (let index = 1; index < count; index += 1) {
    if (rounded[index]! > rounded[maxIndex]!) maxIndex = index;
  }
  rounded[maxIndex] = Math.round(
    (rounded[maxIndex]! + (1 - roundedSum)) * 1_000_000,
  ) / 1_000_000;
  normalized = rounded;
  const equal = 1 / count;
  if (normalized.every((value) => Math.abs(value - equal) <= 0.005)) {
    return undefined;
  }
  return normalized;
}

function paneFractionsEqual(
  left: readonly number[] | undefined,
  right: readonly number[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.length !== right.length) return false;
  return left.every(
    (value, index) => Math.abs(value - (right[index] ?? Number.NaN)) <= 1e-6,
  );
}

function groupClipboard(group: TerminalGroup): TerminalGroup {
  return {
    id: group.id,
    terminalIds: [...group.terminalIds],
    ...(group.splitDirection === "vertical"
      ? { splitDirection: "vertical" as const }
      : {}),
    ...(group.paneFractions !== undefined
      ? { paneFractions: [...group.paneFractions] }
      : {}),
  };
}

function copyTerminalGroups(groups: readonly TerminalGroup[]): TerminalGroup[] {
  return groups.map(groupClipboard);
}

function filteredGroupFractions(
  group: TerminalGroup,
  keptIndices: readonly number[],
): number[] | undefined {
  if (group.paneFractions === undefined) return undefined;
  const fractions = keptIndices.map((index) => group.paneFractions?.[index]);
  if (!fractions.every((value): value is number => typeof value === "number")) {
    return undefined;
  }
  return normalizePaneFractions(fractions, fractions.length);
}

function findGroupIndexByTerminalId(
  groups: readonly TerminalGroup[],
  terminalId: TerminalId,
): number {
  return groups.findIndex((group) => group.terminalIds.includes(terminalId));
}

export function normalizedTerminalGroups(
  groups: readonly TerminalGroup[],
  terminalIds: readonly TerminalId[],
): TerminalGroup[] {
  if (terminalIds.length === 0) return [];
  const validTerminalIdSet = new Set<string>(terminalIds);
  const assignedTerminalIds = new Set<string>();
  const nextGroups: TerminalGroup[] = [];
  const usedGroupIds = new Set<string>();

  for (const group of groups) {
    const rawTerminalIds = Array.isArray(group.terminalIds) ? group.terminalIds : [];
    const rawFractions =
      Array.isArray(group.paneFractions) &&
      group.paneFractions.length === rawTerminalIds.length
        ? group.paneFractions
        : undefined;
    const seenInGroup = new Set<string>();
    const keptTerminalIds: TerminalId[] = [];
    const keptIndices: number[] = [];
    for (let index = 0; index < rawTerminalIds.length; index += 1) {
      const rawId = rawTerminalIds[index];
      if (typeof rawId !== "string") continue;
      const terminalId = rawId.trim();
      if (terminalId.length === 0 || seenInGroup.has(terminalId)) continue;
      seenInGroup.add(terminalId);
      if (!validTerminalIdSet.has(terminalId)) continue;
      if (assignedTerminalIds.has(terminalId)) continue;
      keptTerminalIds.push(terminalId as TerminalId);
      keptIndices.push(index);
    }
    if (keptTerminalIds.length === 0) continue;
    for (const terminalId of keptTerminalIds) {
      assignedTerminalIds.add(terminalId);
    }
    const baseGroupId =
      group.id.trim().length > 0
        ? group.id.trim()
        : fallbackGroupId(keptTerminalIds[0] ?? terminalIds[0] ?? "");
    const paneFractions =
      rawFractions === undefined
        ? undefined
        : filteredGroupFractions(
            { ...group, paneFractions: rawFractions },
            keptIndices,
          );
    nextGroups.push({
      id: assignUniqueGroupId(baseGroupId, usedGroupIds),
      terminalIds: keptTerminalIds,
      ...(group.splitDirection === "vertical" ? { splitDirection: "vertical" as const } : {}),
      ...(paneFractions !== undefined ? { paneFractions } : {}),
    });
  }

  for (const terminalId of terminalIds) {
    if (assignedTerminalIds.has(terminalId)) continue;
    nextGroups.push({
      id: assignUniqueGroupId(fallbackGroupId(terminalId), usedGroupIds),
      terminalIds: [terminalId],
    });
  }

  return nextGroups;
}

export function terminalLayoutsEqual(
  left: TerminalLayoutState,
  right: TerminalLayoutState,
): boolean {
  return (
    left.activeTerminalId === right.activeTerminalId &&
    left.activeTerminalGroupId === right.activeTerminalGroupId &&
    left.terminalIds.length === right.terminalIds.length &&
    left.terminalIds.every((id, index) => id === right.terminalIds[index]) &&
    left.terminalGroups.length === right.terminalGroups.length &&
    left.terminalGroups.every((group, index) => {
      const other = right.terminalGroups[index];
      if (other === undefined) return false;
      return (
        group.id === other.id &&
        (group.splitDirection === "vertical") === (other.splitDirection === "vertical") &&
        paneFractionsEqual(group.paneFractions, other.paneFractions) &&
        group.terminalIds.length === other.terminalIds.length &&
        group.terminalIds.every((id, terminalIndex) => id === other.terminalIds[terminalIndex])
      );
    })
  );
}

export function normalizeTerminalLayout(state: TerminalLayoutState): TerminalLayoutState {
  const terminalIds = normalizeTerminalIds(state.terminalIds);
  if (terminalIds.length === 0) return createEmptyTerminalLayout();

  const terminalGroups = normalizedTerminalGroups(state.terminalGroups, terminalIds);
  const activeTerminalId = terminalIds.includes(state.activeTerminalId as TerminalId)
    ? (state.activeTerminalId as TerminalId)
    : terminalIds[0]!;
  const activeGroupIdFromTerminal =
    terminalGroups.find((group) => group.terminalIds.includes(activeTerminalId))?.id ?? null;
  const activeGroupIdFromState = terminalGroups.some(
    (group) =>
      group.id === state.activeTerminalGroupId &&
      group.terminalIds.includes(activeTerminalId),
  )
    ? state.activeTerminalGroupId
    : null;
  const activeTerminalGroupId =
    activeGroupIdFromState ?? activeGroupIdFromTerminal ?? terminalGroups[0]?.id ?? "";

  const normalized: TerminalLayoutState = {
    terminalIds,
    terminalGroups,
    activeTerminalId,
    activeTerminalGroupId,
  };
  return terminalLayoutsEqual(state, normalized) ? state : normalized;
}

function addTerminalInMode(
  state: TerminalLayoutState,
  terminalId: string,
  mode: "split" | "new",
  splitDirection: TerminalSplitDirection = "horizontal",
): TerminalLayoutState {
  const normalized = normalizeTerminalLayout(state);
  const id = terminalId.trim();
  if (!isValidTerminalId(id)) return normalized;
  const terminalIdValue = id as TerminalId;
  const effectiveMode: "split" | "new" = normalized.terminalIds.length === 0 ? "new" : mode;
  const isNewTerminal = !normalized.terminalIds.includes(terminalIdValue);
  const terminalIds = isNewTerminal
    ? [...normalized.terminalIds, terminalIdValue]
    : normalized.terminalIds;
  const terminalGroups = copyTerminalGroups(normalized.terminalGroups);
  const existingGroupIndex = findGroupIndexByTerminalId(terminalGroups, terminalIdValue);
  if (existingGroupIndex >= 0) {
    const existingGroup = terminalGroups[existingGroupIndex]!;
    const removedIndex = existingGroup.terminalIds.indexOf(terminalIdValue);
    const remainingIds = existingGroup.terminalIds.filter(
      (entry) => entry !== terminalIdValue,
    );
    if (remainingIds.length === 0) {
      terminalGroups.splice(existingGroupIndex, 1);
    } else {
      existingGroup.terminalIds = remainingIds;
      if (existingGroup.paneFractions !== undefined) {
        const remainingFractions = existingGroup.paneFractions.filter(
          (_, index) => index !== removedIndex,
        );
        const normalizedRemaining = normalizePaneFractions(
          remainingFractions,
          remainingIds.length,
        );
        if (normalizedRemaining === undefined) {
          delete existingGroup.paneFractions;
        } else {
          existingGroup.paneFractions = normalizedRemaining;
        }
      }
    }
  }

  if (effectiveMode === "new") {
    const usedGroupIds = new Set(terminalGroups.map((group) => group.id));
    const nextGroupId = assignUniqueGroupId(fallbackGroupId(terminalIdValue), usedGroupIds);
    terminalGroups.push({ id: nextGroupId, terminalIds: [terminalIdValue] });
    return normalizeTerminalLayout({
      ...normalized,
      terminalIds,
      activeTerminalId: terminalIdValue,
      terminalGroups,
      activeTerminalGroupId: nextGroupId,
    });
  }

  let activeGroupIndex = terminalGroups.findIndex(
    (group) => group.id === normalized.activeTerminalGroupId,
  );
  if (activeGroupIndex < 0) {
    activeGroupIndex = findGroupIndexByTerminalId(terminalGroups, normalized.activeTerminalId);
  }
  if (activeGroupIndex < 0) {
    const usedGroupIds = new Set(terminalGroups.map((group) => group.id));
    const nextGroupId = assignUniqueGroupId(
      fallbackGroupId(normalized.activeTerminalId),
      usedGroupIds,
    );
    terminalGroups.push({ id: nextGroupId, terminalIds: [normalized.activeTerminalId] });
    activeGroupIndex = terminalGroups.length - 1;
  }

  const destinationGroup = terminalGroups[activeGroupIndex];
  if (destinationGroup === undefined) return normalized;
  const destinationTerminalIdSet = new Set(destinationGroup.terminalIds);
  if (
    isNewTerminal &&
    !destinationTerminalIdSet.has(terminalIdValue) &&
    destinationGroup.terminalIds.length >= MAX_TERMINALS_PER_GROUP
  ) {
    return normalized;
  }

  if (!destinationTerminalIdSet.has(terminalIdValue)) {
    const anchorIndex = destinationGroup.terminalIds.indexOf(normalized.activeTerminalId);
    const insertIndex = anchorIndex >= 0
      ? anchorIndex + 1
      : destinationGroup.terminalIds.length;
    const previousFractions = destinationGroup.paneFractions;
    destinationGroup.terminalIds.splice(insertIndex, 0, terminalIdValue);
    if (previousFractions !== undefined) {
      const nextCount = destinationGroup.terminalIds.length;
      const newShare = 1 / nextCount;
      const scale = 1 - newShare;
      const nextFractions = previousFractions.map((fraction) => fraction * scale);
      nextFractions.splice(insertIndex, 0, newShare);
      const normalizedNext = normalizePaneFractions(nextFractions, nextCount);
      if (normalizedNext === undefined) {
        delete destinationGroup.paneFractions;
      } else {
        destinationGroup.paneFractions = normalizedNext;
      }
    }
  }
  if (splitDirection === "vertical") {
    destinationGroup.splitDirection = "vertical";
  } else {
    delete destinationGroup.splitDirection;
  }

  return normalizeTerminalLayout({
    ...normalized,
    terminalIds,
    activeTerminalId: terminalIdValue,
    terminalGroups,
    activeTerminalGroupId: destinationGroup.id,
  });
}

export function addTerminalAsNewGroup(
  state: TerminalLayoutState,
  terminalId: string,
): TerminalLayoutState {
  return addTerminalInMode(state, terminalId, "new");
}

export function addTerminalToActiveGroup(
  state: TerminalLayoutState,
  terminalId: string,
  direction: TerminalSplitDirection = "horizontal",
): TerminalLayoutState {
  return addTerminalInMode(state, terminalId, "split", direction);
}

export function canSplitActiveGroup(state: TerminalLayoutState): boolean {
  const normalized = normalizeTerminalLayout(state);
  if (normalized.terminalIds.length === 0) return false;
  const activeGroup =
    normalized.terminalGroups.find((group) => group.id === normalized.activeTerminalGroupId) ??
    normalized.terminalGroups.find((group) =>
      group.terminalIds.includes(normalized.activeTerminalId as TerminalId),
    );
  return activeGroup !== undefined && activeGroup.terminalIds.length < MAX_TERMINALS_PER_GROUP;
}

export function activateTerminalInLayout(
  state: TerminalLayoutState,
  terminalId: TerminalId,
): TerminalLayoutState {
  const normalized = normalizeTerminalLayout(state);
  if (!normalized.terminalIds.includes(terminalId)) return normalized;
  const activeTerminalGroupId =
    normalized.terminalGroups.find((group) => group.terminalIds.includes(terminalId))?.id ??
    normalized.activeTerminalGroupId;
  if (
    normalized.activeTerminalId === terminalId &&
    normalized.activeTerminalGroupId === activeTerminalGroupId
  ) {
    return normalized;
  }
  return {
    ...normalized,
    activeTerminalId: terminalId,
    activeTerminalGroupId,
  };
}

export function activateGroupInLayout(
  state: TerminalLayoutState,
  groupId: string,
): TerminalLayoutState {
  const normalized = normalizeTerminalLayout(state);
  const group = normalized.terminalGroups.find((entry) => entry.id === groupId);
  if (group === undefined || group.terminalIds.length === 0) return normalized;
  const activeTerminalId = group.terminalIds.includes(
    normalized.activeTerminalId as TerminalId,
  )
    ? (normalized.activeTerminalId as TerminalId)
    : group.terminalIds[0]!;
  if (
    normalized.activeTerminalId === activeTerminalId &&
    normalized.activeTerminalGroupId === group.id
  ) {
    return normalized;
  }
  return {
    ...normalized,
    activeTerminalId,
    activeTerminalGroupId: group.id,
  };
}

export function removeTerminalFromLayout(
  state: TerminalLayoutState,
  terminalId: TerminalId,
): TerminalLayoutState {
  const normalized = normalizeTerminalLayout(state);
  if (!normalized.terminalIds.includes(terminalId)) return normalized;
  const remainingTerminalIds = normalized.terminalIds.filter((id) => id !== terminalId);
  if (remainingTerminalIds.length === 0) return createEmptyTerminalLayout();

  const closedTerminalIndex = normalized.terminalIds.indexOf(terminalId);
  const groupTerminalIds =
    normalized.terminalGroups.find((group) => group.terminalIds.includes(terminalId))
      ?.terminalIds ?? [];
  const groupIndex = groupTerminalIds.indexOf(terminalId);
  const nextActiveTerminalId =
    normalized.activeTerminalId === terminalId
      ? (groupTerminalIds[groupIndex + 1] ??
        groupTerminalIds[groupIndex - 1] ??
        remainingTerminalIds[Math.min(closedTerminalIndex, remainingTerminalIds.length - 1)] ??
        remainingTerminalIds[0] ??
        "")
      : normalized.activeTerminalId;

  const terminalGroups: TerminalGroup[] = [];
  for (const group of normalized.terminalGroups) {
    const removedIndex = group.terminalIds.indexOf(terminalId);
    const terminalIds = group.terminalIds.filter((id) => id !== terminalId);
    if (terminalIds.length === 0) continue;
    const nextGroup = groupClipboard({ ...group, terminalIds });
    if (removedIndex >= 0 && nextGroup.paneFractions !== undefined) {
      const remainingFractions = nextGroup.paneFractions.filter(
        (_, index) => index !== removedIndex,
      );
      const normalizedFractions = normalizePaneFractions(
        remainingFractions,
        terminalIds.length,
      );
      if (normalizedFractions === undefined) {
        delete nextGroup.paneFractions;
      } else {
        nextGroup.paneFractions = normalizedFractions;
      }
    }
    terminalGroups.push(nextGroup);
  }

  const nextActiveTerminalGroupId =
    terminalGroups.find((group) => group.terminalIds.includes(nextActiveTerminalId))?.id ??
    terminalGroups[0]?.id ??
    fallbackGroupId(nextActiveTerminalId);

  return normalizeTerminalLayout({
    terminalIds: remainingTerminalIds,
    terminalGroups,
    activeTerminalId: nextActiveTerminalId,
    activeTerminalGroupId: nextActiveTerminalGroupId,
  });
}

export function reconcileTerminalLayout(
  state: TerminalLayoutState,
  serverTerminalIds: readonly string[],
): TerminalLayoutState {
  const serverIds = normalizeTerminalIds(serverTerminalIds);
  if (serverIds.length === 0) return createEmptyTerminalLayout();
  const serverIdSet = new Set<string>(serverIds);
  const normalized = normalizeTerminalLayout(state);
  const keptTerminalIds: TerminalId[] = [];
  const seen = new Set<string>();
  for (const terminalId of normalized.terminalIds) {
    if (!serverIdSet.has(terminalId) || seen.has(terminalId)) continue;
    seen.add(terminalId);
    keptTerminalIds.push(terminalId);
  }
  const groups: TerminalGroup[] = [];
  const usedGroupIds = new Set<string>();
  const groupedTerminalIds = new Set<string>();
  for (const group of normalized.terminalGroups) {
    const keptIndices: number[] = [];
    const terminalIds = group.terminalIds.filter((terminalId, index) => {
      if (!serverIdSet.has(terminalId)) return false;
      if (!keptTerminalIds.includes(terminalId)) return false;
      if (groupedTerminalIds.has(terminalId)) return false;
      groupedTerminalIds.add(terminalId);
      keptIndices.push(index);
      return true;
    });
    if (terminalIds.length === 0) continue;
    const paneFractions = group.paneFractions === undefined
      ? undefined
      : filteredGroupFractions(group, keptIndices);
    groups.push({
      id: assignUniqueGroupId(group.id.trim() || fallbackGroupId(terminalIds[0]!), usedGroupIds),
      terminalIds,
      ...(group.splitDirection === "vertical" ? { splitDirection: "vertical" as const } : {}),
      ...(paneFractions !== undefined ? { paneFractions } : {}),
    });
  }
  for (const terminalId of serverIds) {
    if (keptTerminalIds.includes(terminalId)) continue;
    keptTerminalIds.push(terminalId);
    groups.push({
      id: assignUniqueGroupId(fallbackGroupId(terminalId), usedGroupIds),
      terminalIds: [terminalId],
    });
  }
  for (const terminalId of keptTerminalIds) {
    if (groups.some((group) => group.terminalIds.includes(terminalId))) continue;
    groups.push({
      id: assignUniqueGroupId(fallbackGroupId(terminalId), usedGroupIds),
      terminalIds: [terminalId],
    });
  }
  const activeTerminalId = keptTerminalIds.includes(
    normalized.activeTerminalId as TerminalId,
  )
    ? (normalized.activeTerminalId as TerminalId)
    : keptTerminalIds[0]!;
  const activeGroupIdFromTerminal =
    groups.find((group) => group.terminalIds.includes(activeTerminalId))?.id ?? null;
  const activeGroupIdFromState = groups.some(
    (group) =>
      group.id === normalized.activeTerminalGroupId &&
      group.terminalIds.includes(activeTerminalId),
  )
    ? normalized.activeTerminalGroupId
    : null;
  return normalizeTerminalLayout({
    terminalIds: keptTerminalIds,
    terminalGroups: groups,
    activeTerminalId,
    activeTerminalGroupId: activeGroupIdFromState ?? activeGroupIdFromTerminal ?? groups[0]?.id ?? "",
  });
}

export function terminalPaneFractions(
  group: Pick<TerminalGroup, "terminalIds" | "paneFractions">,
): number[] {
  const count = group.terminalIds.length;
  if (count === 0) return [];
  const custom = normalizePaneFractions(group.paneFractions, count);
  if (custom !== undefined) return custom;
  return Array.from({ length: count }, () => 1 / count);
}

export function terminalPaneSizes(
  group: Pick<TerminalGroup, "terminalIds" | "paneFractions">,
  scale: number = TERMINAL_PANE_RESIZE_SCALE,
): number[] {
  return terminalPaneFractions(group).map((fraction) => fraction * scale);
}

export function hasCustomTerminalPaneFractions(
  group: Pick<TerminalGroup, "terminalIds" | "paneFractions">,
): boolean {
  return (
    group.terminalIds.length >= 2 &&
    normalizePaneFractions(group.paneFractions, group.terminalIds.length) !== undefined
  );
}

export function terminalPaneFractionsFromSizes(
  sizes: readonly number[],
): number[] | undefined {
  return normalizePaneFractions(sizes, sizes.length);
}

export function updateTerminalGroupPaneFractions(
  state: TerminalLayoutState,
  groupId: string,
  fractions: readonly number[] | undefined,
): TerminalLayoutState {
  const normalized = normalizeTerminalLayout(state);
  const groupIndex = normalized.terminalGroups.findIndex((group) => group.id === groupId);
  if (groupIndex < 0) return normalized;
  const group = normalized.terminalGroups[groupIndex]!;
  const nextFractions = fractions === undefined
    ? undefined
    : normalizePaneFractions(fractions, group.terminalIds.length);
  if (paneFractionsEqual(group.paneFractions, nextFractions)) return normalized;
  const terminalGroups = normalized.terminalGroups.map((entry, index) => {
    if (index !== groupIndex) return groupClipboard(entry);
    const next = groupClipboard(entry);
    if (nextFractions === undefined) {
      delete next.paneFractions;
    } else {
      next.paneFractions = [...nextFractions];
    }
    return next;
  });
  return normalizeTerminalLayout({ ...normalized, terminalGroups });
}

export type TerminalPaneResizeAction = "grow" | "shrink";

export function adjustTerminalPaneFractions(
  group: Pick<TerminalGroup, "terminalIds" | "paneFractions">,
  terminalId: TerminalId,
  action: TerminalPaneResizeAction,
  step: number = TERMINAL_PANE_KEYBOARD_STEP,
): number[] | null {
  const count = group.terminalIds.length;
  if (count < 2 || !Number.isFinite(step) || step <= 0) return null;
  const index = group.terminalIds.indexOf(terminalId);
  if (index < 0) return null;
  const fractions = terminalPaneFractions(group);
  const min = TERMINAL_PANE_MIN_FRACTION;
  const max = 1 - min * (count - 1);
  const preferred = index < count - 1 ? index + 1 : index - 1;
  const alternate = index > 0 && index < count - 1 ? index - 1 : -1;
  const candidates = [preferred, alternate].filter((candidate) => candidate >= 0);
  for (const targetIndex of candidates) {
    const next = fractions.slice();
    if (action === "grow") {
      const available = Math.min(
        max - next[index]!,
        next[targetIndex]! - min,
      );
      if (available <= 1e-9) continue;
      const move = Math.min(step, available);
      next[index] = next[index]! + move;
      next[targetIndex] = next[targetIndex]! - move;
    } else {
      const available = Math.min(
        next[index]! - min,
        max - next[targetIndex]!,
      );
      if (available <= 1e-9) continue;
      const move = Math.min(step, available);
      next[index] = next[index]! - move;
      next[targetIndex] = next[targetIndex]! + move;
    }
    return next;
  }
  return null;
}

export function visibleTerminalIds(state: TerminalLayoutState): TerminalId[] {
  const normalized = normalizeTerminalLayout(state);
  if (normalized.terminalIds.length === 0) return [];
  const activeGroup =
    normalized.terminalGroups.find((group) => group.id === normalized.activeTerminalGroupId) ??
    normalized.terminalGroups.find((group) =>
      group.terminalIds.includes(normalized.activeTerminalId as TerminalId),
    ) ??
    normalized.terminalGroups[0];
  return activeGroup === undefined ? [] : [...activeGroup.terminalIds];
}

/** All terminals in the drawer/surface order T3 cycles: groups by display rank, then members. */
export function terminalIdsInCycleOrder(state: TerminalLayoutState): TerminalId[] {
  const normalized = normalizeTerminalLayout(state);
  if (normalized.terminalIds.length === 0) return [];
  const order = new Map(
    normalized.terminalIds.map((terminalId, index) => [terminalId, index] as const),
  );
  const groupRank = (group: TerminalGroup) =>
    Math.min(
      ...group.terminalIds.map(
        (terminalId) => order.get(terminalId) ?? Number.POSITIVE_INFINITY,
      ),
    );
  return normalized.terminalGroups
    .slice()
    .sort((left, right) => groupRank(left) - groupRank(right))
    .flatMap((group) => group.terminalIds);
}

export type TerminalCycleDirection = "previous" | "next";

/** Mirrors T3 cycleThreadTerminal: wraps across every group in display order. */
export function cycleTerminalInLayout(
  state: TerminalLayoutState,
  currentTerminalId: TerminalId,
  direction: TerminalCycleDirection,
): TerminalId | null {
  const ids = terminalIdsInCycleOrder(state);
  if (ids.length === 0) return null;
  const index = ids.indexOf(currentTerminalId);
  if (index < 0) return null;
  const offset = direction === "next" ? 1 : -1;
  return ids[(index + offset + ids.length) % ids.length] ?? null;
}

/** Moves across only the panes shown together in the active split group. */
export function adjacentVisibleTerminalId(
  state: TerminalLayoutState,
  currentTerminalId: TerminalId,
  direction: TerminalCycleDirection,
): TerminalId | null {
  const visible = visibleTerminalIds(state);
  if (visible.length === 0) return null;
  const index = visible.indexOf(currentTerminalId);
  if (index < 0) {
    return direction === "next" ? (visible[0] ?? null) : (visible[visible.length - 1] ?? null);
  }
  const offset = direction === "next" ? 1 : -1;
  return visible[(index + offset + visible.length) % visible.length] ?? null;
}

export interface TerminalKeyModifiersLike {
  readonly control?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
  readonly platform?: boolean;
  readonly altGraph?: boolean;
}

export interface TerminalKeyEventLike {
  readonly key?: string;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
  readonly modifiers?: TerminalKeyModifiersLike;
}

export type TerminalSidebarNavigation = "previous" | "next" | "first" | "last";

export type TerminalPaneKeyAction =
  | { readonly kind: "pane"; readonly target: TerminalSidebarNavigation }
  | { readonly kind: "enter" };

function isProtectedTerminalKeyEvent(event: TerminalKeyEventLike): boolean {
  if (event.isComposing === true || event.repeat === true || event.defaultPrevented === true) {
    return true;
  }
  const modifiers = event.modifiers;
  if (
    modifiers?.control === true ||
    modifiers?.alt === true ||
    modifiers?.shift === true ||
    modifiers?.platform === true ||
    modifiers?.altGraph === true
  ) {
    return true;
  }
  const key = event.key ?? "";
  return (
    key === "" ||
    key === "Process" ||
    key === "Dead" ||
    key === "Unidentified"
  );
}

/** Sidebar list keys stay local to terminal chrome and never fire during IME/repeats/modifiers. */
export function terminalSidebarNavigation(
  event: TerminalKeyEventLike,
): TerminalSidebarNavigation | null {
  if (isProtectedTerminalKeyEvent(event)) return null;
  switch (event.key) {
    case "ArrowUp":
      return "previous";
    case "ArrowDown":
      return "next";
    case "Home":
      return "first";
    case "End":
      return "last";
    default:
      return null;
  }
}

export function terminalPaneKeyAction(
  event: TerminalKeyEventLike,
  splitDirection: TerminalSplitDirection,
): TerminalPaneKeyAction | null {
  if (isProtectedTerminalKeyEvent(event)) return null;
  const key = event.key ?? "";
  if (key === "Enter" || key === " " || key === "Space" || key === "Spacebar") {
    return { kind: "enter" };
  }
  if (key === "Home") return { kind: "pane", target: "first" };
  if (key === "End") return { kind: "pane", target: "last" };
  if (splitDirection === "vertical") {
    if (key === "ArrowUp") return { kind: "pane", target: "previous" };
    if (key === "ArrowDown") return { kind: "pane", target: "next" };
  } else {
    if (key === "ArrowLeft") return { kind: "pane", target: "previous" };
    if (key === "ArrowRight") return { kind: "pane", target: "next" };
  }
  return null;
}

export function terminalPaneResizeKeyAction(
  event: TerminalKeyEventLike,
  splitDirection: TerminalSplitDirection,
): TerminalPaneResizeAction | null {
  if (
    event.isComposing === true ||
    event.repeat === true ||
    event.defaultPrevented === true
  ) {
    return null;
  }
  const modifiers = event.modifiers;
  if (
    modifiers?.shift !== true ||
    modifiers?.control === true ||
    modifiers?.alt === true ||
    modifiers?.platform === true ||
    modifiers?.altGraph === true
  ) {
    return null;
  }
  const key = event.key ?? "";
  if (
    key === "" ||
    key === "Process" ||
    key === "Dead" ||
    key === "Unidentified"
  ) {
    return null;
  }
  if (splitDirection === "vertical") {
    if (key === "ArrowDown") return "grow";
    if (key === "ArrowUp") return "shrink";
  } else {
    if (key === "ArrowRight") return "grow";
    if (key === "ArrowLeft") return "shrink";
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeTerminalLayout(raw: unknown): TerminalLayoutState {
  if (!isRecord(raw)) return createEmptyTerminalLayout();
  const rawTerminalIds = Array.isArray(raw.terminalIds)
    ? raw.terminalIds.filter((entry): entry is string => typeof entry === "string")
    : [];
  const rawGroups: TerminalGroup[] = Array.isArray(raw.terminalGroups)
    ? raw.terminalGroups.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const id = typeof entry.id === "string" ? entry.id : "";
        const terminalIds = Array.isArray(entry.terminalIds)
          ? entry.terminalIds
              .filter((value): value is string => typeof value === "string")
              .map((value) => value as TerminalId)
          : [];
        const splitDirection =
          entry.splitDirection === "vertical" ? ("vertical" as const) : undefined;
        const paneFractions = Array.isArray(entry.paneFractions) &&
            entry.paneFractions.every(
              (value): value is number => typeof value === "number",
            )
          ? [...entry.paneFractions]
          : undefined;
        return [{
          id,
          terminalIds,
          ...(splitDirection ? { splitDirection } : {}),
          ...(paneFractions !== undefined ? { paneFractions } : {}),
        }];
      })
    : [];
  return normalizeTerminalLayout({
    terminalIds: rawTerminalIds as TerminalId[],
    terminalGroups: rawGroups,
    activeTerminalId: typeof raw.activeTerminalId === "string" ? raw.activeTerminalId : "",
    activeTerminalGroupId:
      typeof raw.activeTerminalGroupId === "string" ? raw.activeTerminalGroupId : "",
  });
}

function readPersistedTerminalLayouts(
  storage: TerminalStorageLike,
): Record<string, unknown> {
  try {
    const raw = storage.getItem(TERMINAL_LAYOUTS_STORAGE_KEY);
    if (raw === null) return {};
    const parsed = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readTerminalLayout(
  storage: TerminalStorageLike | undefined,
  environmentId: string,
  threadId: string,
): TerminalLayoutState {
  if (storage === undefined) return createEmptyTerminalLayout();
  const layouts = readPersistedTerminalLayouts(storage);
  return sanitizeTerminalLayout(layouts[terminalThreadKey(environmentId, threadId)]);
}

export function writeTerminalLayout(
  storage: TerminalStorageLike | undefined,
  environmentId: string,
  threadId: string,
  state: TerminalLayoutState,
): void {
  if (storage === undefined) return;
  const normalized = normalizeTerminalLayout(state);
  const layouts = readPersistedTerminalLayouts(storage);
  const key = terminalThreadKey(environmentId, threadId);
  if (normalized.terminalIds.length === 0) {
    if (layouts[key] === undefined) return;
    delete layouts[key];
  } else {
    layouts[key] = normalized;
  }
  try {
    if (Object.keys(layouts).length === 0) {
      if (typeof storage.removeItem === "function") {
        storage.removeItem(TERMINAL_LAYOUTS_STORAGE_KEY);
      } else {
        storage.setItem(TERMINAL_LAYOUTS_STORAGE_KEY, "{}");
      }
    } else {
      storage.setItem(TERMINAL_LAYOUTS_STORAGE_KEY, JSON.stringify(layouts));
    }
  } catch {
    // Ignore storage quota or privacy errors.
  }
}

export function planTerminalOutputSync(
  cursor: TerminalOutputCursor,
  terminalId: TerminalId,
  buffer: TerminalOutputBufferLike | null,
): TerminalOutputSync {
  if (buffer === null) {
    return { reset: cursor.replay !== null, chunks: [], cursor: EMPTY_TERMINAL_OUTPUT_CURSOR };
  }
  // Chunk boundaries change when scrollback is trimmed or coalesced. A new
  // snapshot also replaces the VT state even if its length stays identical.
  const delta = buffer.displayed - cursor.displayed;
  const reset = cursor.terminalId !== terminalId || cursor.replay !== buffer.replay ||
    delta < 0 || delta > buffer.output.length;
  const mode = buffer.alternateScreen;
  const screen = mode === 47 || mode === 1047 || mode === 1049 ? `\x1b[?${mode}h` : "";
  const text = reset ? screen + terminalReplayText(buffer.output) : buffer.output.slice(buffer.output.length - delta);
  return {
    reset,
    chunks: text ? [text] : [],
    cursor: { terminalId, replay: buffer.replay, displayed: buffer.displayed },
  };
}

export function terminalLabel(terminalId: TerminalId, orderIndex: number): string {
  const match = /(\d+)$/.exec(terminalId);
  if (match !== null) return `Terminal ${match[1]}`;
  return `Terminal ${Math.max(0, orderIndex) + 1}`;
}

export function terminalGroupLabel(group: TerminalGroup): string {
  if (group.terminalIds.length <= 1) return "Single";
  return group.splitDirection === "vertical" ? "Stacked" : "Side by side";
}
