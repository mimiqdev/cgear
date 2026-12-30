// @ file/thread mention and / slash-command completion controller for ChatComposer.

import { computed, signal, untracked, type Accessor, type ScrollRef, type Signal } from "nsh";

import type { EnvironmentId, ThreadDetail, ThreadId, ThreadShell } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { basenameOf } from "./composerAttachments";
import {
  type ComposerCompletionTrigger,
  type ComposerSlashCommandItem,
  applyComposerCompletion,
  completionSearchKey,
  computeCompletionScrollOffset,
  detectComposerCompletionTrigger,
  dismissedCompletionToken,
  getAvailableSlashCommands,
  resolveCompletionActiveIndex,
} from "./composerCompletion";
import { clampSelectionRange, persistComposerSelection, type SelectionRange } from "./composerDraftState";
import {
  deserializeDraftToComposerDoc,
  extractComposerDocCitations,
  type ContextChipSpec,
} from "./composerRichEditor";

export interface MentionSuggestion {
  path: string;
  source: "file" | "dir" | "match";
}

export interface ThreadMentionSuggestion {
  threadId: ThreadId;
  environmentId: EnvironmentId;
  title: string;
}

export type CompletionEntry =
  | { id: string; kind: "slash-command"; item: ComposerSlashCommandItem }
  | { id: string; kind: "path"; item: MentionSuggestion }
  | { id: string; kind: "thread"; item: ThreadMentionSuggestion };

export type ComposerCompletionRegistry = Pick<
  ClientRegistry,
  "activeEnvironmentId" | "listFiles" | "searchFiles"
>;

export interface CreateComposerCompletionControllerOptions {
  registry: ComposerCompletionRegistry;
  currentComposerKey: () => string | null;
  targetThreadId: Accessor<ThreadId | null>;
  draft: Signal<string>;
  threads: Accessor<readonly ThreadShell[]>;
  activeThread: Accessor<ThreadShell | null>;
  detail: Accessor<ThreadDetail | null>;
  attachmentCount: Accessor<number>;
  getPendingQuote: () => { text: string; author: string } | null | undefined;
  effectiveRunningMode: Accessor<"steer" | "queue">;
  getSideChatAvailable: () => boolean | undefined;
  getSideChatDisabledReason: () => string | null | undefined;
  composerFocusWithin: Signal<boolean>;
  changeDraft: (value: string) => void;
  setRowDraft: (value: string) => void;
  getActiveRowKey: () => string | null;
  replaceRangeWithContextChip: (
    rangeStart: number,
    rangeEnd: number,
    chip: ContextChipSpec,
    trailingSpace?: boolean,
  ) => boolean | undefined;
  setEditorSelection: (start: number, end: number) => void;
  focusEditor: () => void;
}

export interface ComposerCompletionController {
  composerSelection: Signal<SelectionRange | null>;
  highlightedCompletionId: Signal<string | null>;
  highlightedCompletionSearchKey: Signal<string | null>;
  mentionSuggestions: Signal<MentionSuggestion[]>;
  mentionLoading: Signal<boolean>;
  cursorAfterContextChip: Signal<boolean>;
  dismissedCompletionKey: Signal<string | null>;
  activeCursor: Accessor<number>;
  activeTrigger: Accessor<ComposerCompletionTrigger | null>;
  activePathMention: Accessor<Extract<ComposerCompletionTrigger, { kind: "path" }> | null>;
  isThreadMentionQuery: Accessor<boolean>;
  threadSuggestions: Accessor<ThreadMentionSuggestion[]>;
  slashCommandSuggestions: Accessor<ComposerSlashCommandItem[]>;
  completionItems: Accessor<CompletionEntry[]>;
  currentCompletionSearchKey: Accessor<string | null>;
  activeCompletionIndex: Accessor<number>;
  mentionMenuOpen: Accessor<boolean>;
  setMentionScroll: (ref: ScrollRef | undefined) => void;
  resetMentionScroll: () => void;
  resetForContext: () => void;
  runMentionSearch: () => (() => void) | undefined;
  dismissCompletion: () => void;
  applyCompletion: (entry: CompletionEntry) => void;
  acceptMention: () => void;
  moveMention: (delta: number) => void;
}

export function createComposerCompletionController(
  options: CreateComposerCompletionControllerOptions,
): ComposerCompletionController {
  const {
    registry,
    currentComposerKey,
    targetThreadId,
    draft,
    threads,
    activeThread,
    detail,
    attachmentCount,
    getPendingQuote,
    effectiveRunningMode,
    getSideChatAvailable,
    getSideChatDisabledReason,
    composerFocusWithin,
    changeDraft,
    setRowDraft,
    getActiveRowKey,
    replaceRangeWithContextChip,
    setEditorSelection,
    focusEditor,
  } = options;

  let mentionScroll: ScrollRef | undefined;
  let mentionScrollOffset = 0;
  const composerSelection = signal<SelectionRange | null>(null);
  const highlightedCompletionId = signal<string | null>(null);
  const highlightedCompletionSearchKey = signal<string | null>(null);
  const mentionSuggestions = signal<MentionSuggestion[]>([]);
  const mentionLoading = signal(false);
  const cursorAfterContextChip = signal(false);
  const dismissedCompletionKey = signal<string | null>(null);
  const cachedDirEntries = new Map<string, MentionSuggestion[]>();
  let mentionGeneration = 0;

  const activeCursor = computed(() => {
    const currentDraft = draft();
    const sel = composerSelection();
    if (sel === null) return currentDraft.length;
    return clampSelectionRange(sel, currentDraft.length).start;
  });

  const activeTrigger = computed(() => {
    const currentDraft = draft();
    const sel = composerSelection();
    const cursor =
      sel !== null ? clampSelectionRange(sel, currentDraft.length).start : currentDraft.length;
    const trigger = detectComposerCompletionTrigger(currentDraft, cursor, sel);
    if (trigger === null) return null;
    if (trigger.kind === "path" && cursorAfterContextChip()) return null;
    if (dismissedCompletionKey() === dismissedCompletionToken(currentDraft, cursor, trigger)) {
      return null;
    }
    return trigger;
  });

  const activePathMention = computed(() => {
    const trigger = activeTrigger();
    return trigger !== null && trigger.kind === "path" ? trigger : null;
  });

  const isThreadMentionQuery = computed(() => {
    const mention = activePathMention();
    return mention !== null && mention.query.toLowerCase().startsWith("thread:");
  });

  const threadSuggestions = computed<ThreadMentionSuggestion[]>(() => {
    const mention = activePathMention();
    if (mention === null) return [];
    const lowerQuery = mention.query.toLowerCase();
    if (!lowerQuery.startsWith("thread:")) return [];
    const environmentId = registry.activeEnvironmentId();
    if (environmentId === null) return [];
    const currentId = targetThreadId();
    const filter = lowerQuery.slice("thread:".length).trim();
    const matches: ThreadMentionSuggestion[] = [];
    for (const thread of threads()) {
      if (thread.id === currentId || thread.archivedAt !== null) continue;
      const title = thread.title.trim() || thread.id;
      if (
        filter !== "" &&
        !title.toLowerCase().includes(filter) &&
        !thread.id.toLowerCase().includes(filter)
      ) {
        continue;
      }
      matches.push({ threadId: thread.id, environmentId, title });
      if (matches.length >= 8) break;
    }
    return matches;
  });

  const slashCommandSuggestions = computed<ComposerSlashCommandItem[]>(() => {
    const trigger = activeTrigger();
    if (trigger === null || trigger.kind !== "slash-command") return [];
    const pendingQuote = getPendingQuote() ?? null;
    return getAvailableSlashCommands(
      {
        thread: activeThread(),
        runs: detail()?.runs ?? [],
        attachmentCount: attachmentCount(),
        hasPendingQuote:
          (pendingQuote !== null && pendingQuote.text.trim() !== "") ||
          extractComposerDocCitations(deserializeDraftToComposerDoc(draft())).length > 0,
        effectiveRunningMode: effectiveRunningMode(),
        sideChatAvailable: getSideChatAvailable(),
        sideChatDisabledReason: getSideChatDisabledReason(),
      },
      trigger,
    );
  });

  const completionItems = computed<CompletionEntry[]>(() => {
    const trigger = activeTrigger();
    if (trigger === null) return [];
    if (trigger.kind === "slash-command") {
      return slashCommandSuggestions().map((item) => ({
        id: `slash:${item.id}`,
        kind: "slash-command",
        item,
      }));
    }
    if (trigger.query.toLowerCase().startsWith("thread:")) {
      return threadSuggestions().map((item) => ({
        id: `thread:${item.environmentId}:${item.threadId}`,
        kind: "thread",
        item,
      }));
    }
    return mentionSuggestions().map((item) => ({
      id: `path:${item.source}:${item.path}`,
      kind: "path",
      item,
    }));
  });

  const currentCompletionSearchKey = computed(() => completionSearchKey(activeTrigger()));

  const activeCompletionIndex = computed(() =>
    resolveCompletionActiveIndex({
      items: completionItems(),
      highlightedId: highlightedCompletionId(),
      currentSearchKey: currentCompletionSearchKey(),
      highlightedSearchKey: highlightedCompletionSearchKey(),
    }),
  );

  const mentionMenuOpen = computed(() => {
    const trigger = activeTrigger();
    if (trigger === null) return false;
    if (trigger.kind === "slash-command") {
      return slashCommandSuggestions().length > 0;
    }
    if (trigger.query.toLowerCase().startsWith("thread:")) {
      return threadSuggestions().length > 0;
    }
    return mentionSuggestions().length > 0 || mentionLoading();
  });

  const runMentionSearch = (): (() => void) | undefined => {
    const mention = activePathMention();
    const environmentId = registry.activeEnvironmentId();
    const threadId = targetThreadId();
    if (
      mention === null ||
      mention.query.toLowerCase().startsWith("thread:") ||
      environmentId === null ||
      threadId === null
    ) {
      mentionGeneration += 1;
      mentionSuggestions.set([]);
      mentionLoading.set(false);
      return undefined;
    }

    mentionScrollOffset = 0;
    mentionScroll?.scrollTo({ y: 0 });
    mentionSuggestions.set([]);
    const mine = ++mentionGeneration;
    const rawQuery = mention.query;
    const lowerQuery = rawQuery.toLowerCase();
    const slashIdx = rawQuery.lastIndexOf("/");
    const dir = slashIdx === -1 ? "" : rawQuery.slice(0, slashIdx);
    const cacheKey = `${environmentId}:${threadId}:${dir}`;

    const applyLocalFilter = (searchPaths: readonly string[] = []) => {
      const merged: MentionSuggestion[] = [];
      const seen = new Set<string>();
      const push = (item: MentionSuggestion) => {
        if (seen.has(item.path)) return;
        if (lowerQuery !== "" && !item.path.toLowerCase().includes(lowerQuery)) return;
        seen.add(item.path);
        merged.push(item);
      };

      const fromDir = cachedDirEntries.get(cacheKey) ?? [];
      for (const item of fromDir) push(item);
      if (dir !== "") {
        const rootEntries = cachedDirEntries.get(`${environmentId}:${threadId}:`) ?? [];
        for (const item of rootEntries) push(item);
      }
      for (const path of searchPaths) {
        if (seen.has(path)) continue;
        seen.add(path);
        merged.push({ path, source: "match" });
      }
      merged.sort((a, b) => {
        const aNameMatch = basenameOf(a.path).toLowerCase().includes(lowerQuery);
        const bNameMatch = basenameOf(b.path).toLowerCase().includes(lowerQuery);
        if (aNameMatch !== bNameMatch) return aNameMatch ? -1 : 1;
        if (a.source !== b.source) {
          if (a.source === "file") return -1;
          if (b.source === "file") return 1;
        }
        return a.path.localeCompare(b.path);
      });
      mentionSuggestions.set(merged.slice(0, 8));
    };

    if (cachedDirEntries.has(cacheKey)) {
      applyLocalFilter();
    }

    const timer = setTimeout(() => {
      mentionLoading.set(true);
      const tasks: Promise<void>[] = [];
      if (!cachedDirEntries.has(cacheKey)) {
        tasks.push(
          registry
            .listFiles(environmentId, threadId, dir !== "" ? dir : undefined)
            .then((entries) => {
              if (mine !== mentionGeneration) return;
              cachedDirEntries.set(
                cacheKey,
                entries.map((entry) => ({
                  path: entry.path,
                  source: entry.isDir ? "dir" : "file",
                })),
              );
            })
            .catch(() => undefined),
        );
      }

      let foundSearchPaths: string[] = [];
      if (rawQuery.length >= 2 && !rawQuery.endsWith("/")) {
        tasks.push(
          registry
            .searchFiles(environmentId, threadId, rawQuery)
            .then((result) => {
              if (mine !== mentionGeneration) return;
              foundSearchPaths = result.matches.map((m) => m.path);
            })
            .catch(() => undefined),
        );
      }

      void Promise.all(tasks).finally(() => {
        if (mine !== mentionGeneration) return;
        applyLocalFilter(foundSearchPaths);
        mentionLoading.set(false);
      });
    }, rawQuery === "" ? 0 : 140);

    return () => {
      clearTimeout(timer);
    };
  };

  const resetForContext = () => {
    cachedDirEntries.clear();
    mentionScrollOffset = 0;
    composerSelection.set(null);
    highlightedCompletionId.set(null);
    highlightedCompletionSearchKey.set(null);
    mentionSuggestions.set([]);
    mentionLoading.set(false);
    dismissedCompletionKey.set(null);
  };

  const resetMentionScroll = () => {
    mentionScrollOffset = 0;
    mentionScroll?.scrollTo({ y: 0 });
  };

  const dismissCompletion = () => {
    const trigger = activeTrigger();
    if (trigger === null) return;
    dismissedCompletionKey.set(dismissedCompletionToken(draft(), activeCursor(), trigger));
  };

  const applyCompletion = (entry: CompletionEntry) => {
    const trigger = activeTrigger();
    if (trigger === null) return;
    highlightedCompletionId.set(null);
    highlightedCompletionSearchKey.set(null);

    if (entry.kind === "thread") {
      mentionSuggestions.set([]);
      dismissedCompletionKey.set(null);
      const inserted = replaceRangeWithContextChip(
        trigger.rangeStart,
        trigger.rangeEnd,
        {
          kind: "thread",
          threadId: entry.item.threadId,
          label: entry.item.title,
          environmentId: entry.item.environmentId,
        },
        true,
      );
      if (inserted === true) {
        return;
      }
    }

    if (entry.kind === "path" && entry.item.source !== "dir") {
      mentionSuggestions.set([]);
      dismissedCompletionKey.set(null);
      const inserted = replaceRangeWithContextChip(
        trigger.rangeStart,
        trigger.rangeEnd,
        {
          kind: "file",
          path: entry.item.path,
        },
        true,
      );
      if (inserted === true) {
        return;
      }
    }

    const currentDraft = draft();
    const insertText =
      entry.kind === "slash-command"
        ? entry.item.insertText
        : entry.kind === "thread"
          ? `@thread:${entry.item.threadId} `
          : entry.item.source === "dir"
            ? `@${entry.item.path}/`
            : `@${entry.item.path} `;
    const result = applyComposerCompletion(currentDraft, trigger, insertText);
    const isDirDrilldown = entry.kind === "path" && entry.item.source === "dir";

    setRowDraft(result.text);
    composerSelection.set({ start: result.cursor, end: result.cursor });
    if (isDirDrilldown) {
      dismissedCompletionKey.set(null);
    } else {
      const nextTrigger = detectComposerCompletionTrigger(result.text, result.cursor, {
        start: result.cursor,
        end: result.cursor,
      });
      dismissedCompletionKey.set(
        dismissedCompletionToken(result.text, result.cursor, nextTrigger),
      );
      if (entry.kind === "path" || entry.kind === "thread") {
        mentionSuggestions.set([]);
      }
    }
    changeDraft(result.text);
    const key = currentComposerKey();
    if (key !== null) {
      persistComposerSelection(registry as unknown as ClientRegistry, key, {
        start: result.cursor,
        end: result.cursor,
      });
    }
    const targetRowKey = getActiveRowKey();
    queueMicrotask(() => {
      if (getActiveRowKey() !== targetRowKey) return;
      setEditorSelection(result.cursor, result.cursor);
      if (!untracked(() => composerFocusWithin())) {
        focusEditor();
      }
    });
  };

  const acceptMention = () => {
    const items = completionItems();
    const index = activeCompletionIndex();
    const item = index >= 0 ? items[index] : undefined;
    if (item !== undefined) applyCompletion(item);
  };

  const moveMention = (delta: number) => {
    const items = completionItems();
    const count = items.length;
    if (count === 0) return;
    const current = activeCompletionIndex();
    const base = current >= 0 ? current : 0;
    const next = (base + delta + count) % count;
    const nextItem = items[next];
    if (nextItem === undefined) return;
    highlightedCompletionId.set(nextItem.id);
    highlightedCompletionSearchKey.set(currentCompletionSearchKey());
    mentionScrollOffset = computeCompletionScrollOffset({
      index: next,
      currentOffset: mentionScrollOffset,
    });
    mentionScroll?.scrollTo({ y: mentionScrollOffset });
  };

  return {
    composerSelection,
    highlightedCompletionId,
    highlightedCompletionSearchKey,
    mentionSuggestions,
    mentionLoading,
    cursorAfterContextChip,
    dismissedCompletionKey,
    activeCursor,
    activeTrigger,
    activePathMention,
    isThreadMentionQuery,
    threadSuggestions,
    slashCommandSuggestions,
    completionItems,
    currentCompletionSearchKey,
    activeCompletionIndex,
    mentionMenuOpen,
    setMentionScroll: (ref) => {
      mentionScroll = ref;
    },
    resetMentionScroll,
    resetForContext,
    runMentionSearch,
    dismissCompletion,
    applyCompletion,
    acceptMention,
    moveMention,
  };
}
