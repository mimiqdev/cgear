// Upstream reference: /tmp/t3code@739704f1
// - packages/client-runtime/src/sideThread.ts
// - packages/client-runtime/src/unconfirmedSideChatFork.ts
// - packages/shared/src/composerTrigger.ts (parseSideChatCommand)
// - packages/shared/src/model.ts (trimMessageText)
// - packages/client-runtime/src/state/composerDispatch.ts (composerRunsDraftLocally)
// - apps/web/src/lib/sideChatPane.ts (resolveThreadOpenRoute)

import type { CommandId, EnvironmentId, ThreadId, ThreadShell } from "../contracts";
import { uiStorage } from "./nshPersistence";

export type SideThreadKind = "side-chat" | "subagent";

export interface ScopedThreadRefLike {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}

export interface ThreadOpenRoute {
  readonly targetThreadId: ThreadId;
  readonly openSideChatId: ThreadId | null;
}

export interface ResolveSideChatDisabledReasonOptions {
  /** Whether the thread exists on the server (false for unsent drafts). */
  readonly isServerThread?: boolean;
  /** Whether the thread is currently shown in a pop-out window. */
  readonly poppedOut?: boolean;
  /** Whether the environment supports side chats (defaults to true). */
  readonly supported?: boolean;
}

export interface UnconfirmedSideChatFork {
  readonly targetThreadId: ThreadId;
  readonly commandId: CommandId;
  readonly messageId?: string;
  readonly turnKey?: string;
  readonly sandbox?: boolean;
}

/** Key-value storage that outlives a reload or restart; any call may throw. */
export interface UnconfirmedSideChatForkStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void | Promise<void>;
}

export interface SideChatStartedCheck {
  readonly itemCount?: number;
  readonly latestRunId?: string | null;
  readonly activeRunId?: string | null;
}

const SLASH_COMMAND_PATTERN = /^\/[\w:-]+(?:\s|$)/u;
const SIDE_CHAT_COMMAND_PATTERN = /^\/(?:side|btw(?:[^\S\n]+\/btw)*)(?=\s|$)[^\S\n]*([\s\S]*)$/i;
const UNCONFIRMED_FORK_KEY_PREFIX = "cgear.side-chat-unconfirmed-fork";

/**
 * Matches upstream `trimMessageText`: preserves indentation on the first line
 * when followed by further lines (except for slash commands).
 */
export function trimMessageText(text: string): string {
  const trimmed = text.replace(/^\s*\n/u, "").trimEnd();
  const body = trimmed.trimStart();
  return trimmed.includes("\n") && !SLASH_COMMAND_PATTERN.test(body) ? trimmed : body;
}

/**
 * Which side thread `thread` is, or `null` for a normal top-level/fork thread.
 */
export function sideThreadKindOf(
  thread: Pick<ThreadShell, "sideChat" | "lineage"> | null | undefined,
): SideThreadKind | null {
  if (!thread) return null;
  if (
    thread.sideChat === true &&
    thread.lineage.parentThreadId !== null &&
    thread.lineage.parentThreadId !== undefined
  ) {
    return "side-chat";
  }
  if (thread.lineage.relationshipToParent === "subagent") {
    return "subagent";
  }
  return null;
}

/**
 * Matches upstream `isListedThreadLineage`: side chats live inside their
 * parent's right panel instead of cluttering the sidebar thread list.
 */
export function isListedSidebarThread(
  thread: Pick<ThreadShell, "sideChat">,
): boolean {
  return thread.sideChat !== true;
}

/**
 * `/side [prompt]`, or its alias `/btw [prompt]`, as the whole message.
 * A `/btw` repeated on the same line counts once; after `/side` it stays
 * in the prompt (for example, a `/btw` path).
 */
export function parseSideChatCommand(text: string): { prompt: string } | null {
  const match = SIDE_CHAT_COMMAND_PATTERN.exec(text.trim());
  return match ? { prompt: trimMessageText(match[1] ?? "") } : null;
}

/**
 * Matches upstream `composerRunsDraftLocally` for `/side` and `/btw`:
 * runs immediately in the composer instead of queueing or steering a run.
 */
export function composerRunsSideChatLocally(
  text: string,
  sideChatAvailable = true,
): boolean {
  return sideChatAvailable && parseSideChatCommand(text) !== null;
}

/**
 * Returns `true` when `thread` is a side chat that has never started a run
 * or persisted any timeline item. Closing its tab deletes it server-side.
 */
export function isSideChatUnused(
  thread: (Pick<ThreadShell, "sideChat"> & SideChatStartedCheck) | null | undefined,
): boolean {
  if (!thread || thread.sideChat !== true) return false;
  return !sideChatHasStarted(thread);
}

/**
 * Returns `true` when a side chat already has timeline items or any run.
 */
export function sideChatHasStarted(
  thread: SideChatStartedCheck | null | undefined,
): boolean {
  if (!thread) return false;
  return (
    (thread.itemCount ?? 0) > 0 ||
    (thread.latestRunId !== null && thread.latestRunId !== undefined) ||
    (thread.activeRunId !== null && thread.activeRunId !== undefined)
  );
}

/**
 * Explains why a thread cannot open a new side chat, or returns `null` when eligible.
 */
export function resolveSideChatDisabledReason(
  thread: Pick<ThreadShell, "sideChat" | "lineage" | "archivedAt"> | null | undefined,
  options?: ResolveSideChatDisabledReasonOptions,
): string | null {
  if (thread === null || thread === undefined) {
    return "Send or create the thread first.";
  }
  if (thread.sideChat === true) {
    return "Side chats cannot open inside a side chat.";
  }
  if (thread.lineage.relationshipToParent === "subagent") {
    return "Subagents cannot start a side chat.";
  }
  if (options?.isServerThread === false) {
    return "Send or create the thread first.";
  }
  if (options?.supported === false) {
    return "This environment does not support side chats.";
  }
  if (thread.archivedAt !== null) {
    return "Archived threads cannot start a side chat.";
  }
  if (options?.poppedOut === true) {
    return "Return to the main window to start a side chat.";
  }
  return null;
}

/**
 * Routes opening a side chat thread through its parent thread with the side
 * chat tab selected; all other threads open directly as the target thread.
 */
export function resolveThreadOpenRoute(
  thread: Pick<ThreadShell, "id" | "sideChat" | "lineage">,
): ThreadOpenRoute {
  const parentThreadId = thread.lineage.parentThreadId;
  if (thread.sideChat === true && parentThreadId !== null && parentThreadId !== undefined) {
    return {
      targetThreadId: parentThreadId,
      openSideChatId: thread.id,
    };
  }
  return {
    targetThreadId: thread.id,
    openSideChatId: null,
  };
}

/**
 * Formats a parent-composer context reference for a side chat thread so the
 * parent model can identify and inspect it with `cgear_thread_read`.
 */
export function formatSideChatThreadReference(
  thread: Pick<ThreadShell, "id" | "title">,
): string {
  const title = thread.title.trim() !== "" ? thread.title.trim() : "Side chat";
  return `[Side chat: ${title}](cgear-thread://${encodeURIComponent(thread.id)}) (threadId: ${thread.id} — use cgear_thread_read to inspect)`;
}

/**
 * Computes a stable, short digest key for a side chat's first turn so retries
 * of the same prompt/attachments reuse the same idempotency entry while an
 * edited draft gets its own key.
 */
export function sideChatTurnKey(message: {
  readonly text: string;
  readonly attachmentIds?: readonly string[];
}): string {
  const payload = JSON.stringify([message.text, message.attachmentIds ?? []]);
  let hash = 2166136261;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function defaultSideChatForkStorage(): UnconfirmedSideChatForkStorage {
  return uiStorage;
}

function parseUnconfirmedSideChatFork(raw: string): UnconfirmedSideChatFork | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.targetThreadId !== "string" || record.targetThreadId === "") {
      return null;
    }
    if (typeof record.commandId !== "string" || record.commandId === "") {
      return null;
    }
    const result: {
      targetThreadId: ThreadId;
      commandId: CommandId;
      messageId?: string;
      turnKey?: string;
      sandbox?: boolean;
    } = {
      targetThreadId: record.targetThreadId,
      commandId: record.commandId,
    };
    if (typeof record.messageId === "string" && record.messageId !== "") {
      result.messageId = record.messageId;
    }
    if (typeof record.turnKey === "string" && record.turnKey !== "") {
      result.turnKey = record.turnKey;
    }
    if (typeof record.sandbox === "boolean") {
      result.sandbox = record.sandbox;
    }
    return result;
  } catch {
    return null;
  }
}

export interface UnconfirmedSideChatForksStore {
  readonly write: (
    parent: ScopedThreadRefLike,
    fork: UnconfirmedSideChatFork | null,
    turnKey?: string,
    sandbox?: boolean,
  ) => void;
  readonly read: (
    parent: ScopedThreadRefLike,
    turnKey?: string,
    sandbox?: boolean,
  ) => UnconfirmedSideChatFork | null;
  readonly clear: (
    parent: ScopedThreadRefLike,
    commandId: CommandId,
    turnKey?: string,
    sandbox?: boolean,
  ) => void;
  readonly readReusable: (
    parent: ScopedThreadRefLike,
    readShell: (targetThreadId: ThreadId) => SideChatStartedCheck | null | undefined,
    turnKey?: string,
    sandbox?: boolean,
  ) => UnconfirmedSideChatFork | null;
}

/**
 * Persists unconfirmed side chat fork/send attempts across reloads and
 * disconnects so retries reuse the original `targetThreadId` and `commandId`
 * instead of creating orphan duplicate side chats.
 */
export function createUnconfirmedSideChatForks(
  storageInput?: UnconfirmedSideChatForkStorage | (() => UnconfirmedSideChatForkStorage),
): UnconfirmedSideChatForksStore {
  const getStorage = (): UnconfirmedSideChatForkStorage => {
    if (typeof storageInput === "function") return storageInput();
    if (storageInput !== undefined) return storageInput;
    return defaultSideChatForkStorage();
  };

  const written = new Map<string, UnconfirmedSideChatFork | null>();
  const keyOf = (parent: ScopedThreadRefLike, turnKey?: string, sandbox = false): string => {
    const mode = sandbox ? ".sandbox" : "";
    const base = `${UNCONFIRMED_FORK_KEY_PREFIX}.${parent.environmentId}.${parent.threadId}${mode}`;
    return turnKey === undefined ? base : `${base}.${turnKey}`;
  };

  const write = (
    parent: ScopedThreadRefLike,
    fork: UnconfirmedSideChatFork | null,
    turnKey?: string,
    sandbox = false,
  ): void => {
    const normalizedSandbox = Boolean(sandbox);
    const key = keyOf(parent, turnKey, normalizedSandbox);
    written.set(key, fork);
    try {
      if (fork !== null) {
        const stored: UnconfirmedSideChatFork = {
          ...fork,
          ...(turnKey !== undefined && fork.turnKey === undefined ? { turnKey } : {}),
          ...(normalizedSandbox || fork.sandbox !== undefined
            ? { sandbox: normalizedSandbox }
            : {}),
        };
        written.set(key, stored);
        getStorage().setItem(key, JSON.stringify(stored));
        return;
      }
      // Async storages delete out of band; mask the old entry until deletion resolves.
      void Promise.resolve(getStorage().removeItem(key)).then(
        () => {
          if (written.get(key) === null) written.delete(key);
        },
        () => undefined,
      );
    } catch {
      // Storage may throw in private browsing or test sandboxes.
    }
  };

  const read = (
    parent: ScopedThreadRefLike,
    turnKey?: string,
    sandbox = false,
  ): UnconfirmedSideChatFork | null => {
    const key = keyOf(parent, turnKey, Boolean(sandbox));
    if (written.has(key)) return written.get(key) ?? null;
    try {
      const stored = getStorage().getItem(key);
      return stored !== null ? parseUnconfirmedSideChatFork(stored) : null;
    } catch {
      return null;
    }
  };

  const clear = (
    parent: ScopedThreadRefLike,
    commandId: CommandId,
    turnKey?: string,
    sandbox = false,
  ): void => {
    const normalizedSandbox = Boolean(sandbox);
    if (read(parent, turnKey, normalizedSandbox)?.commandId === commandId) {
      write(parent, null, turnKey, normalizedSandbox);
    }
  };

  const readReusable = (
    parent: ScopedThreadRefLike,
    readShell: (targetThreadId: ThreadId) => SideChatStartedCheck | null | undefined,
    turnKey?: string,
    sandbox = false,
  ): UnconfirmedSideChatFork | null => {
    const normalizedSandbox = Boolean(sandbox);
    if (turnKey !== undefined) {
      const turn = read(parent, turnKey, normalizedSandbox);
      if (
        turn !== null &&
        turn.messageId !== undefined &&
        Boolean(turn.sandbox) === normalizedSandbox
      ) {
        return turn;
      }
    }
    const stored = read(parent, undefined, normalizedSandbox);
    if (stored === null) return null;
    if (Boolean(stored.sandbox) !== normalizedSandbox) {
      write(parent, null, undefined, normalizedSandbox);
      return null;
    }
    const shell = readShell(stored.targetThreadId);
    if (shell === null || shell === undefined || !sideChatHasStarted(shell)) {
      return stored;
    }
    write(parent, null, undefined, normalizedSandbox);
    return null;
  };

  return { write, read, clear, readReusable };
}
