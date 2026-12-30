// Upstream reference: /tmp/t3code@ac5b1a90 (earlier baseline @739704f1)
// - apps/web/src/components/CommandPalette.logic.ts
// - apps/web/src/components/CommandPaletteResults.tsx
// - apps/web/src/components/CommandPaletteThreadActions.tsx
// - apps/web/src/components/CommandPaletteThreadItems.tsx
// - apps/web/src/components/CommandPaletteSettingsItems.tsx
// - apps/web/src/components/CommandPaletteThemeItems.tsx
// - packages/client-runtime/src/state/threadSearch.ts (filterSearchableThreads)
// - packages/shared/src/paletteSearch.ts

import type { CommandItem } from "nsh/base";

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadSearchHit,
  ThreadShell,
  TurnItemId,
} from "../contracts";
import type { ConnectionState } from "../runtime";
import {
  formatKeybindingLabel,
  isImeOrDeadKeyEvent,
  type KeybindingCommandId,
  type KeybindingRule,
  type KeyEventLike,
} from "./keybindings";
import {
  SETTINGS_SEARCH_ITEMS,
  SETTINGS_SECTION_LABELS,
  settingsScopeBadgeLabel,
  type SettingsFieldScope,
  type SettingsSection,
  type SettingsTargetId,
} from "./settingsSearch";
import { isSubagentChildThread } from "./sidebarThreadSections";

export interface CommandPaletteSettingsTarget {
  readonly section: SettingsSection;
  readonly targetId: SettingsTargetId;
  readonly environmentId?: EnvironmentId | null;
  readonly projectId?: ProjectId | null;
}

export interface FocusableElementLike {
  readonly isConnected?: boolean;
  focus?: () => void;
}

export interface RevealableElementLike {
  reveal?: (options: {
    vertical?: "start" | "center" | "end" | "nearest";
    animated?: boolean;
  }) => void;
}

export interface ScrollableElementLike {
  scrollTo?: (options: { x?: number; y?: number; animated?: boolean }) => void;
}

export interface PaletteSubmenuRef {
  readonly id: string;
  readonly title: string;
  readonly initialQuery?: string;
}

export interface PaletteSearchState {
  readonly query: string;
  readonly views: ReadonlyArray<{
    readonly view: PaletteSubmenuRef;
    readonly parentQuery: string;
  }>;
}

export function createPaletteSearchState(query = ""): PaletteSearchState {
  return { query, views: [] };
}

export function reducePaletteSearchState(
  state: PaletteSearchState,
  action:
    | { readonly type: "query"; readonly query: string }
    | { readonly type: "push"; readonly view: PaletteSubmenuRef }
    | { readonly type: "back" }
    | { readonly type: "reset"; readonly query?: string },
): PaletteSearchState {
  switch (action.type) {
    case "query":
      return { ...state, query: action.query };
    case "push":
      return {
        query: action.view.initialQuery ?? "",
        views: [...state.views, { view: action.view, parentQuery: state.query }],
      };
    case "back": {
      const parent = state.views[state.views.length - 1];
      if (!parent) return state;
      return {
        query: parent.parentQuery,
        views: state.views.slice(0, -1),
      };
    }
    case "reset":
      return createPaletteSearchState(action.query ?? "");
  }
}

export function activeSubmenuView(state: PaletteSearchState): PaletteSubmenuRef | null {
  return state.views.length > 0 ? state.views[state.views.length - 1]!.view : null;
}

export function isActionsOnlyQuery(query: string): boolean {
  return query.startsWith(">");
}

export function effectiveSearchQuery(query: string): string {
  return isActionsOnlyQuery(query) ? query.slice(1) : query;
}

/**
 * Mirrors upstream `foldSearchQuery`: lowercase, strip combining diacritics,
 * and collapse whitespace so queries match consistently across scripts.
 */
export function foldSearchQuery(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenizeSearchQuery(query: string): string[] {
  const folded = foldSearchQuery(query);
  if (folded === "") return [];
  return folded.split(" ").filter((token) => token !== "");
}

export interface SearchScore {
  readonly quality: number;
  readonly score: number;
  readonly wholeName: boolean;
}

/**
 * Match tiers (higher is better):
 * - 5: exact folded title match
 * - 4: title prefix match
 * - 3: word-start match for all tokens in title
 * - 2: substring match for all tokens in title
 * - 1: all tokens matched across title + secondary terms
 * - 0.5: ordered subsequence match against title (typo tolerance)
 */
function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text.charAt(index - 1);
  return prev === " " || prev === "-" || prev === "_" || prev === "/" || prev === ":" || prev === ".";
}

function scoreTokenInText(token: string, text: string): number {
  const idx = text.indexOf(token);
  if (idx === -1) return 0;
  if (idx === 0) return 3;
  if (isWordBoundary(text, idx)) return 2;
  return 1;
}

function matchesSubsequence(needle: string, haystack: string): boolean {
  if (needle.length < 2 || haystack.length === 0) return false;
  let pos = 0;
  for (let i = 0; i < haystack.length && pos < needle.length; i += 1) {
    if (haystack.charAt(i) === needle.charAt(pos)) {
      pos += 1;
    }
  }
  return pos === needle.length;
}

export function scoreSearchTerms(
  rawQuery: string,
  title: string,
  ...secondaryTerms: ReadonlyArray<string | null | undefined>
): SearchScore | null {
  const foldedQuery = foldSearchQuery(rawQuery);
  if (foldedQuery === "") {
    return { quality: 0, score: 0, wholeName: false };
  }
  const tokens = tokenizeSearchQuery(foldedQuery);
  const foldedTitle = foldSearchQuery(title);
  const foldedSecondary = secondaryTerms
    .filter((term): term is string => term !== null && term !== undefined && term !== "")
    .map(foldSearchQuery)
    .join(" ");
  const combined = foldedSecondary === "" ? foldedTitle : `${foldedTitle} ${foldedSecondary}`;

  if (foldedTitle === foldedQuery) {
    return { quality: 5, score: 1000, wholeName: true };
  }
  if (foldedTitle.startsWith(foldedQuery)) {
    return {
      quality: 4,
      score: 800 - Math.min(foldedTitle.length - foldedQuery.length, 200),
      wholeName: false,
    };
  }

  const allInTitle = tokens.every((token) => foldedTitle.includes(token));
  if (allInTitle) {
    const tokenScore = tokens.reduce((sum, token) => sum + scoreTokenInText(token, foldedTitle), 0);
    const allWordStart = tokens.every((token) => {
      let start = foldedTitle.indexOf(token);
      while (start !== -1) {
        if (isWordBoundary(foldedTitle, start)) return true;
        start = foldedTitle.indexOf(token, start + 1);
      }
      return false;
    });
    return {
      quality: allWordStart ? 3 : 2,
      score: (allWordStart ? 600 : 400) + tokenScore * 10 - Math.min(foldedTitle.length, 120),
      wholeName: false,
    };
  }

  const allInCombined = tokens.every((token) => combined.includes(token));
  if (allInCombined) {
    const tokenScore = tokens.reduce((sum, token) => {
      const inTitle = scoreTokenInText(token, foldedTitle);
      return sum + (inTitle > 0 ? inTitle * 2 : scoreTokenInText(token, foldedSecondary));
    }, 0);
    return {
      quality: 1,
      score: 200 + tokenScore * 10 - Math.min(foldedTitle.length, 80),
      wholeName: false,
    };
  }

  if (tokens.length === 1 && matchesSubsequence(tokens[0]!, foldedTitle)) {
    return {
      quality: 0.5,
      score: 50 - Math.min(foldedTitle.length - tokens[0]!.length, 40),
      wholeName: false,
    };
  }

  return null;
}

export function isMessagePhraseMatch(query: string, snippet: string): boolean {
  const foldedQuery = foldSearchQuery(query);
  if (foldedQuery.length < 2) return false;
  return foldSearchQuery(snippet).includes(foldedQuery);
}

// --- Nested submenu flattening (mirrors upstream `buildNestedSearchItems`) ---

export interface NestedSourceChild {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly keywords: string;
  readonly disabled: boolean;
  readonly disabledReason?: string;
  readonly run: () => void;
}

export interface NestedSourceParent {
  readonly key: string;
  readonly title: string;
  readonly children: readonly NestedSourceChild[];
}

export interface FlattenedNestedSuggestion {
  readonly key: string;
  readonly parentKey: string;
  readonly prefix: string;
  readonly name: string;
  readonly title: string;
  readonly detail: string;
  readonly disabled: boolean;
  readonly disabledReason?: string;
  readonly score: SearchScore;
  readonly run: () => void;
}

export function buildNestedSearchSuggestions(
  parents: readonly NestedSourceParent[],
  rawQuery: string,
  topLevelTitles: ReadonlySet<string>,
  limit = 6,
): FlattenedNestedSuggestion[] {
  const foldedQuery = foldSearchQuery(rawQuery);
  if (foldedQuery === "") return [];
  const suggestions: FlattenedNestedSuggestion[] = [];
  for (const parent of parents) {
    const stem = parent.title.replace(/(\.\.\.|…)$/u, "").trimEnd();
    // If the query only names the parent submenu itself, prefer the submenu row.
    if (foldSearchQuery(stem).startsWith(foldedQuery)) continue;
    const prefix = stem === parent.title ? `${stem}: ` : `${stem} `;
    for (const child of parent.children) {
      const combinedTitle = `${prefix}${child.title}`;
      if (topLevelTitles.has(combinedTitle)) continue;
      // Match only against the combined title so generic parent words like "theme"
      // do not flood the root list with every child.
      const score = scoreSearchTerms(foldedQuery, combinedTitle);
      if (score === null) continue;
      suggestions.push({
        key: `${parent.key}:${child.key}`,
        parentKey: parent.key,
        prefix,
        name: child.title,
        title: combinedTitle,
        detail: child.detail,
        disabled: child.disabled,
        disabledReason: child.disabledReason,
        score,
        run: child.run,
      });
    }
  }
  suggestions.sort((a, b) => {
    if (b.score.quality !== a.score.quality) return b.score.quality - a.score.quality;
    if (b.score.score !== a.score.score) return b.score.score - a.score.score;
    return a.title.localeCompare(b.title);
  });
  return suggestions.slice(0, limit);
}

// --- Settings direct navigation items ---

export interface PaletteSettingsEntry {
  readonly id: SettingsTargetId;
  readonly title: string;
  readonly description: string;
  readonly section: SettingsSection;
  readonly sectionLabel: string;
  readonly scope: SettingsFieldScope;
  readonly scopeLabel: string;
  readonly score: SearchScore;
  readonly secondary: boolean;
}

export function buildPaletteSettingsItems(
  rawQuery: string,
  hasEnvironment: boolean,
  limit = 8,
): PaletteSettingsEntry[] {
  const foldedQuery = foldSearchQuery(rawQuery);
  if (foldedQuery === "") return [];
  const matches: PaletteSettingsEntry[] = [];
  for (const item of SETTINGS_SEARCH_ITEMS) {
    if (item.requiresEnvironment && !hasEnvironment) continue;
    const sectionLabel = SETTINGS_SECTION_LABELS[item.section];
    const scopeLabel = settingsScopeBadgeLabel(item.scope);
    const score = scoreSearchTerms(
      foldedQuery,
      item.title,
      sectionLabel,
      scopeLabel,
      item.description,
      ...item.terms,
    );
    if (score === null) continue;
    matches.push({
      id: item.id,
      title: item.title,
      description: item.description,
      section: item.section,
      sectionLabel,
      scope: item.scope,
      scopeLabel,
      score,
      secondary: item.secondary ?? false,
    });
  }
  matches.sort((a, b) => {
    if (a.secondary !== b.secondary) return Number(a.secondary) - Number(b.secondary);
    if (b.score.quality !== a.score.quality) return b.score.quality - a.score.quality;
    if (b.score.score !== a.score.score) return b.score.score - a.score.score;
    return a.title.localeCompare(b.title);
  });
  return matches.slice(0, limit);
}

// --- Cross-environment message search & stale response isolation ---

export interface MessageSearchTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly connected: boolean;
}

export interface AttributedSearchHit {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId | null;
  readonly threadTitle: string;
  readonly snippet: string;
  readonly updatedAt: string;
  readonly isPhraseMatch: boolean;
  readonly quality: number;
  readonly score: number;
}

export type EnvSearchStatus = "idle" | "loading" | "done" | "error" | "offline";

export interface EnvSearchEntryState {
  readonly environmentId: EnvironmentId;
  readonly environmentName: string;
  readonly status: EnvSearchStatus;
  readonly hits: readonly AttributedSearchHit[];
  readonly error: string | null;
}

export interface CrossEnvSearchSnapshot {
  readonly generation: number;
  readonly query: string;
  readonly entries: readonly EnvSearchEntryState[];
  readonly loading: boolean;
  readonly settled: boolean;
  readonly failedCount: number;
  readonly offlineCount: number;
  readonly hits: readonly AttributedSearchHit[];
}

export interface ShownOrderState {
  readonly query: string;
  readonly keys: readonly string[];
  readonly locked: boolean;
}

export function resolveMessageSearchTargets(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentName: string;
    readonly connectionState?: ConnectionState;
  }>,
): {
  readonly connected: MessageSearchTarget[];
  readonly offline: MessageSearchTarget[];
} {
  const connected: MessageSearchTarget[] = [];
  const offline: MessageSearchTarget[] = [];
  const seen = new Set<EnvironmentId>();
  for (const env of environments) {
    if (seen.has(env.environmentId)) continue;
    seen.add(env.environmentId);
    const isConnected = env.connectionState === undefined || env.connectionState === "connected";
    const target: MessageSearchTarget = {
      environmentId: env.environmentId,
      environmentName: env.environmentName,
      connected: isConnected,
    };
    if (isConnected) connected.push(target);
    else offline.push(target);
  }
  return { connected, offline };
}

export function attributeSearchHits(
  environmentId: EnvironmentId,
  environmentName: string,
  query: string,
  rawHits: readonly ThreadSearchHit[],
): AttributedSearchHit[] {
  const results: AttributedSearchHit[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawHits.length; i += 1) {
    const hit = rawHits[i]!;
    const dedupeKey = `${environmentId}:${hit.threadId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const phrase = isMessagePhraseMatch(query, hit.snippet);
    const snippetScore = scoreSearchTerms(query, hit.snippet, hit.threadTitle);
    results.push({
      key: `msg:${environmentId}:${hit.threadId}:${hit.itemId ?? i}`,
      environmentId,
      environmentName,
      projectId: hit.projectId,
      threadId: hit.threadId,
      itemId: hit.itemId ?? null,
      threadTitle: hit.threadTitle,
      snippet: hit.snippet,
      updatedAt: hit.updatedAt,
      isPhraseMatch: phrase,
      quality: phrase ? Math.max(snippetScore?.quality ?? 2, 3) : (snippetScore?.quality ?? 1),
      score: snippetScore?.score ?? 100,
    });
  }
  return results;
}

export function mergeCrossEnvSearchHits(
  entries: readonly EnvSearchEntryState[],
): AttributedSearchHit[] {
  const byThread = new Map<string, AttributedSearchHit>();
  for (const entry of entries) {
    if (entry.status !== "done") continue;
    for (const hit of entry.hits) {
      const threadKey = `${hit.environmentId}:${hit.threadId}`;
      const existing = byThread.get(threadKey);
      if (!existing || compareAttributedHits(hit, existing) < 0) {
        byThread.set(threadKey, hit);
      }
    }
  }
  const merged = [...byThread.values()];
  merged.sort(compareAttributedHits);
  return merged;
}

function compareAttributedHits(a: AttributedSearchHit, b: AttributedSearchHit): number {
  if (a.isPhraseMatch !== b.isPhraseMatch) return a.isPhraseMatch ? -1 : 1;
  if (b.quality !== a.quality) return b.quality - a.quality;
  if (b.score !== a.score) return b.score - a.score;
  const timeCmp = b.updatedAt.localeCompare(a.updatedAt);
  if (timeCmp !== 0) return timeCmp;
  return a.key.localeCompare(b.key);
}

/**
 * Mirrors upstream `nextShownOrder`: preserves already-visible row positions
 * when a slower environment resolves after the user has interacted or settled.
 */
export function nextShownOrder(
  previous: ShownOrderState | null,
  query: string,
  rankedKeys: readonly string[],
  locked: boolean,
): ShownOrderState {
  if (previous === null || previous.query !== query) {
    return { query, keys: [...rankedKeys], locked };
  }
  if (!locked && !previous.locked) {
    return { query, keys: [...rankedKeys], locked: false };
  }
  const present = new Set(rankedKeys);
  const kept = previous.keys.filter((key) => present.has(key));
  const keptSet = new Set(kept);
  const appended = rankedKeys.filter((key) => !keptSet.has(key));
  return {
    query,
    keys: [...kept, ...appended],
    locked: previous.locked || locked,
  };
}

export function applyShownOrder(
  hits: readonly AttributedSearchHit[],
  order: ShownOrderState | null,
): AttributedSearchHit[] {
  if (order === null || order.keys.length === 0) return [...hits];
  const byKey = new Map(hits.map((hit) => [hit.key, hit]));
  const ordered: AttributedSearchHit[] = [];
  const placed = new Set<string>();
  for (const key of order.keys) {
    const hit = byKey.get(key);
    if (hit !== undefined && !placed.has(key)) {
      placed.add(key);
      ordered.push(hit);
    }
  }
  for (const hit of hits) {
    if (!placed.has(hit.key)) {
      ordered.push(hit);
    }
  }
  return ordered;
}

export function buildCrossEnvSnapshot(
  generation: number,
  query: string,
  entries: readonly EnvSearchEntryState[],
): CrossEnvSearchSnapshot {
  const loading = entries.some((entry) => entry.status === "loading");
  const failedCount = entries.filter((entry) => entry.status === "error").length;
  const offlineCount = entries.filter((entry) => entry.status === "offline").length;
  const settled = !loading;
  return {
    generation,
    query,
    entries,
    loading,
    settled,
    failedCount,
    offlineCount,
    hits: mergeCrossEnvSearchHits(entries),
  };
}

export function formatMessageSectionLabel(snapshot: {
  readonly query: string;
  readonly count: number;
  readonly loading: boolean;
  readonly failedCount: number;
  readonly offlineCount: number;
  readonly envCount: number;
}): string {
  const notes: string[] = [];
  if (snapshot.loading) {
    notes.push(snapshot.count === 0 ? "searching…" : "searching more…");
  }
  if (snapshot.failedCount > 0) {
    notes.push(`${snapshot.failedCount} failed`);
  }
  if (snapshot.offlineCount > 0) {
    notes.push(`${snapshot.offlineCount} offline`);
  }
  if (notes.length === 0) {
    return snapshot.count > 0 ? `Messages (${snapshot.count})` : "Messages";
  }
  if (snapshot.count === 0) {
    return `Messages (${notes.join(" · ")})`;
  }
  return `Messages (${snapshot.count} · ${notes.join(" · ")})`;
}

export function emptyCrossEnvSnapshot(generation = 0, query = ""): CrossEnvSearchSnapshot {
  return {
    generation,
    query,
    entries: [],
    loading: false,
    settled: true,
    failedCount: 0,
    offlineCount: 0,
    hits: [],
  };
}

export interface SearchDispatchRecord {
  readonly generation: number;
  readonly query: string;
  readonly controllers: Map<EnvironmentId, AbortController>;
}

/**
 * Pure controller that enforces generation-based stale response isolation
 * across concurrent multi-environment searches.
 */
export class CrossEnvMessageSearchCoordinator {
  private generation = 0;
  private activeQuery = "";
  private activeOpen = false;
  private controllers = new Map<EnvironmentId, AbortController>();
  private entries = new Map<EnvironmentId, EnvSearchEntryState>();

  cancel(): CrossEnvSearchSnapshot {
    this.generation += 1;
    this.activeQuery = "";
    this.activeOpen = false;
    this.abortAll();
    this.entries.clear();
    return emptyCrossEnvSnapshot(this.generation, "");
  }

  begin(
    query: string,
    targets: {
      readonly connected: readonly MessageSearchTarget[];
      readonly offline: readonly MessageSearchTarget[];
    },
  ): {
    readonly generation: number;
    readonly query: string;
    readonly snapshot: CrossEnvSearchSnapshot;
    readonly targets: readonly {
      readonly environmentId: EnvironmentId;
      readonly environmentName: string;
      readonly signal: AbortSignal;
    }[];
  } {
    this.generation += 1;
    const mine = this.generation;
    this.activeQuery = query;
    this.activeOpen = true;
    this.abortAll();
    this.entries.clear();

    const dispatchTargets: Array<{
      readonly environmentId: EnvironmentId;
      readonly environmentName: string;
      readonly signal: AbortSignal;
    }> = [];

    for (const target of targets.connected) {
      const controller = new AbortController();
      this.controllers.set(target.environmentId, controller);
      this.entries.set(target.environmentId, {
        environmentId: target.environmentId,
        environmentName: target.environmentName,
        status: "loading",
        hits: [],
        error: null,
      });
      dispatchTargets.push({
        environmentId: target.environmentId,
        environmentName: target.environmentName,
        signal: controller.signal,
      });
    }

    for (const target of targets.offline) {
      this.entries.set(target.environmentId, {
        environmentId: target.environmentId,
        environmentName: target.environmentName,
        status: "offline",
        hits: [],
        error: "Environment is offline",
      });
    }

    return {
      generation: mine,
      query,
      snapshot: this.snapshot(),
      targets: dispatchTargets,
    };
  }

  isCurrent(generation: number, query: string, signal?: AbortSignal): boolean {
    if (!this.activeOpen) return false;
    if (generation !== this.generation) return false;
    if (query !== this.activeQuery) return false;
    if (signal?.aborted) return false;
    return true;
  }

  recordSuccess(
    generation: number,
    query: string,
    environmentId: EnvironmentId,
    environmentName: string,
    rawHits: readonly ThreadSearchHit[],
    signal?: AbortSignal,
  ): CrossEnvSearchSnapshot | null {
    if (!this.isCurrent(generation, query, signal)) return null;
    this.controllers.delete(environmentId);
    const hits = attributeSearchHits(environmentId, environmentName, query, rawHits);
    this.entries.set(environmentId, {
      environmentId,
      environmentName,
      status: "done",
      hits,
      error: null,
    });
    return this.snapshot();
  }

  recordError(
    generation: number,
    query: string,
    environmentId: EnvironmentId,
    environmentName: string,
    errorMessage: string,
    signal?: AbortSignal,
  ): CrossEnvSearchSnapshot | null {
    if (!this.isCurrent(generation, query, signal)) return null;
    this.controllers.delete(environmentId);
    this.entries.set(environmentId, {
      environmentId,
      environmentName,
      status: "error",
      hits: [],
      error: errorMessage,
    });
    return this.snapshot();
  }

  snapshot(): CrossEnvSearchSnapshot {
    return buildCrossEnvSnapshot(this.generation, this.activeQuery, [...this.entries.values()]);
  }

  private abortAll(): void {
    for (const controller of this.controllers.values()) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on fake/legacy AbortController stubs.
      }
    }
    this.controllers.clear();
  }
}

// --- Keyboard navigation & disabled-row skipping ---

export interface NavigableRow {
  readonly key: string;
  readonly disabled: boolean;
  readonly disabledReason?: string;
}

export function resolveInitialEnabledIndex(rows: readonly NavigableRow[]): number {
  for (let i = 0; i < rows.length; i += 1) {
    if (!rows[i]!.disabled) return i;
  }
  return -1;
}

export function clampEnabledIndex(rows: readonly NavigableRow[], current: number): number {
  if (rows.length === 0) return -1;
  if (current >= 0 && current < rows.length && !rows[current]!.disabled) {
    return current;
  }
  return resolveInitialEnabledIndex(rows);
}

export function nextEnabledRowIndex(
  rows: readonly NavigableRow[],
  current: number,
  delta: number,
): number {
  const count = rows.length;
  if (count === 0) return -1;
  const step = delta >= 0 ? 1 : -1;
  const base = current >= 0 && current < count ? current : step > 0 ? -1 : 0;
  for (let offset = 1; offset <= count; offset += 1) {
    const candidate = (base + step * offset + count * 2) % count;
    if (!rows[candidate]!.disabled) return candidate;
  }
  return -1;
}

export interface PaletteKeyEvent extends KeyEventLike {
  readonly defaultPrevented?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly preventDefault?: () => void;
}

export interface KeystrokeDeduper {
  shouldHandle(actionKey: string, event?: unknown): boolean;
  reset(): void;
}

/**
 * Prevents duplicate ArrowUp / ArrowDown / Enter actions when both NSH
 * `Input.onKeyDown` and `window.keydown` emit for the same physical key press.
 */
export function createKeystrokeDeduper(): KeystrokeDeduper {
  const seenEvents = new WeakSet<object>();
  let tickActions = new Set<string>();
  let clearScheduled = false;

  const scheduleClear = () => {
    if (clearScheduled) return;
    clearScheduled = true;
    queueMicrotask(() => {
      clearScheduled = false;
      tickActions.clear();
    });
  };

  return {
    shouldHandle(actionKey: string, event?: unknown): boolean {
      if (event !== null && typeof event === "object") {
        if (seenEvents.has(event)) return false;
        seenEvents.add(event);
      }
      if (tickActions.has(actionKey)) return false;
      tickActions.add(actionKey);
      scheduleClear();
      return true;
    },
    reset(): void {
      tickActions = new Set<string>();
      clearScheduled = false;
    },
  };
}

export function isIgnoredPaletteKeyEvent(event: PaletteKeyEvent): boolean {
  if (isImeOrDeadKeyEvent(event)) return true;
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  return false;
}

// --- Focus capture & restoration ---

export function captureActiveElement(): FocusableElementLike | null {
  const doc = (globalThis as { document?: { activeElement?: unknown } }).document;
  const active = doc?.activeElement as FocusableElementLike | null | undefined;
  if (!active || typeof active.focus !== "function") return null;
  if (active.isConnected === false) return null;
  return active;
}

export function restoreFocusTarget(target: FocusableElementLike | null): boolean {
  if (target === null || typeof target.focus !== "function") return false;
  if (target.isConnected === false) return false;
  try {
    target.focus();
    return true;
  } catch {
    return false;
  }
}

export function shouldRestoreFocusOnClose(options: {
  readonly suppressFocusRestore: boolean;
  readonly hasTarget: boolean;
}): boolean {
  return !options.suppressFocusRestore && options.hasTarget;
}

export function revealElementIntoView(
  element: RevealableElementLike | null | undefined,
  scrollContainer: ScrollableElementLike | null | undefined,
  isFirstRow: boolean,
): void {
  if (isFirstRow && typeof scrollContainer?.scrollTo === "function") {
    try {
      scrollContainer.scrollTo({ y: 0, animated: false });
      return;
    } catch {
      // Fall through to reveal on hosts without scrollTo.
    }
  }
  if (typeof element?.reveal === "function") {
    try {
      element.reveal({
        vertical: isFirstRow ? "start" : "nearest",
        animated: false,
      });
    } catch {
      // Ignore reveal failures on headless hosts.
    }
  }
}

// --- Thread action availability ---

export interface ThreadActionAvailability {
  readonly canPin: boolean;
  readonly canArchive: boolean;
  readonly canFork: boolean;
  readonly canCopyId: boolean;
  readonly canCopyBranch: boolean;
  readonly canDelete: boolean;
  readonly isPinned: boolean;
  readonly isArchived: boolean;
  readonly branch: string | null;
  readonly disabledReason?: string;
  readonly branchDisabledReason?: string;
  readonly deleteDisabledReason?: string;
}

export function getThreadActionAvailability(input: {
  readonly thread: ThreadShell | null;
  readonly connected: boolean;
  readonly busy: boolean;
}): ThreadActionAvailability {
  const { thread, connected, busy } = input;
  if (thread === null) {
    return {
      canPin: false,
      canArchive: false,
      canFork: false,
      canCopyId: false,
      canCopyBranch: false,
      canDelete: false,
      isPinned: false,
      isArchived: false,
      branch: null,
      disabledReason: "Open a thread first",
      branchDisabledReason: "Open a thread first",
      deleteDisabledReason: "Open a thread first",
    };
  }
  const branch = thread.workspace?.branch?.trim() ? thread.workspace.branch : null;
  const isPinned = thread.pinnedAt !== undefined && thread.pinnedAt !== null;
  const isArchived = thread.archivedAt !== null;
  if (busy) {
    return {
      canPin: false,
      canArchive: false,
      canFork: false,
      canCopyId: true,
      canCopyBranch: branch !== null,
      canDelete: false,
      isPinned,
      isArchived,
      branch,
      disabledReason: "Another action is in progress",
      branchDisabledReason: branch === null ? "No branch attached" : undefined,
      deleteDisabledReason: "Another action is in progress",
    };
  }
  if (!connected) {
    return {
      canPin: false,
      canArchive: false,
      canFork: false,
      canCopyId: true,
      canCopyBranch: branch !== null,
      canDelete: false,
      isPinned,
      isArchived,
      branch,
      disabledReason: "Environment is disconnected",
      branchDisabledReason: branch === null ? "No branch attached" : undefined,
      deleteDisabledReason: "Environment is disconnected",
    };
  }
  const isRunning = thread.status === "running" || thread.status === "waiting_approval";
  return {
    canPin: true,
    canArchive: true,
    canFork: true,
    canCopyId: true,
    canCopyBranch: branch !== null,
    canDelete: !isRunning,
    isPinned,
    isArchived,
    branch,
    branchDisabledReason: branch === null ? "No branch attached" : undefined,
    deleteDisabledReason: isRunning
      ? "Stop the running thread before deleting it"
      : undefined,
  };
}

// --- A12 keybinding shortcut label lookup ---

export function resolveCommandShortcutLabel(
  rules: readonly KeybindingRule[],
  command: KeybindingCommandId,
  platform?: string,
): string | null {
  const custom = rules.find(
    (rule) =>
      rule.command === command &&
      rule.source === "custom" &&
      !rule.isUnassigned &&
      rule.key !== "",
  );
  const target =
    custom ??
    rules.find(
      (rule) => rule.command === command && !rule.isUnassigned && rule.key !== "",
    );
  if (!target) return null;
  return formatKeybindingLabel(target.key, platform);
}

// --- Clipboard helper ---

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const nav = (globalThis as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } } }).navigator;
  if (typeof nav?.clipboard?.writeText !== "function") {
    return false;
  }
  await nav.clipboard.writeText(text);
  return true;
}

// --- Default empty-query thread filtering ---

export const COMMAND_PALETTE_THREADS_TOGGLE_ID = "toggle:threads";

/**
 * Determines whether a thread appears in the default empty-query Command
 * Palette list/count. Archived, settled, and inactive/completed subagent child
 * threads stay hidden until the user types a search query so the palette stays
 * scannable while every thread remains searchable.
 */
export function isDefaultVisiblePaletteThread(
  thread: ThreadShell,
  options?: { readonly isCurrent?: boolean },
): boolean {
  if (options?.isCurrent) return true;
  if (thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (
    isSubagentChildThread(thread) &&
    thread.pinnedAt === undefined &&
    thread.settledOverride !== "active"
  ) {
    const isLive =
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      thread.status === "error";
    if (!isLive) return false;
  }
  return true;
}

// --- Native NSH Command item adapter ---

export interface CommandPaletteAdapterEntry {
  readonly id: string;
  readonly label: string;
  readonly keywords?: readonly string[];
  readonly group?: string | null;
  readonly shortcut?: string | null;
  readonly disabled?: boolean;
  readonly checked?: boolean;
}

export interface CommandPaletteMappedList<T extends CommandPaletteAdapterEntry> {
  readonly items: CommandItem[];
  readonly byId: Map<string, T>;
  readonly firstEnabledId: string | null;
}

export function splitCommandKeywords(
  ...sources: ReadonlyArray<string | null | undefined>
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    for (const token of source.split(/\s+/)) {
      const trimmed = token.trim();
      if (trimmed === "" || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function buildCommandPaletteItems<T extends CommandPaletteAdapterEntry>(
  entries: readonly T[],
): CommandPaletteMappedList<T> {
  const items: CommandItem[] = [];
  const byId = new Map<string, T>();
  let firstEnabledId: string | null = null;

  for (const entry of entries) {
    if (byId.has(entry.id)) continue;
    byId.set(entry.id, entry);
    const disabled = entry.disabled === true;
    if (!disabled && firstEnabledId === null) {
      firstEnabledId = entry.id;
    }
    const item: CommandItem = {
      id: entry.id,
      label: entry.label,
      ...(entry.keywords && entry.keywords.length > 0
        ? { keywords: [...entry.keywords] }
        : {}),
      ...(entry.group !== undefined ? { group: entry.group } : {}),
      ...(entry.shortcut !== undefined && entry.shortcut !== null
        ? { shortcut: entry.shortcut }
        : {}),
      ...(disabled ? { disabled: true } : {}),
      ...(entry.checked === true ? { checked: true } : {}),
    };
    items.push(item);
  }

  return { items, byId, firstEnabledId };
}
