// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/chat/useSideChat.ts

import type {
  ChatAttachment,
  EnvironmentId,
  ModelSelection,
  RuntimeMode,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { CommandRejectedError, type ClientRegistry } from "../runtime";
import type { AssistantCitation } from "./assistantCitations";
import { describeError } from "./logic";
import { buildSideChatForkOptions } from "./layerfsWorkspaceLogic";
import {
  createUnconfirmedSideChatForks,
  isSideChatUnused,
  resolveSideChatDisabledReason,
  sideChatHasStarted,
  sideChatTurnKey,
  type ScopedThreadRefLike,
  type UnconfirmedSideChatForkStorage,
} from "./sideChat";

export interface SideChatOpenTabRequest {
  readonly threadId: ThreadId;
  readonly initialDraft?: string;
  readonly initialCitation?: AssistantCitation;
}

export interface SideChatOpenInput {
  readonly prompt?: string;
  readonly attachments?: ChatAttachment[];
  readonly turnKey?: string;
  readonly initialDraft?: string;
  readonly initialCitation?: AssistantCitation;
  readonly sandbox?: boolean;
}

export interface SideChatDraftInput {
  readonly draft?: string;
  readonly citation?: AssistantCitation;
  readonly sandbox?: boolean;
}

export interface CreateSideChatControllerOptions {
  readonly registry: ClientRegistry;
  readonly getParentRef: () => ScopedThreadRefLike | null;
  readonly readSettings?: () => {
    readonly runtimeMode?: RuntimeMode;
    readonly modelSelection?: ModelSelection;
  };
  readonly onOpenSideChatTab: (request: SideChatOpenTabRequest) => void;
  readonly onError?: (message: string) => void;
  readonly storage?: UnconfirmedSideChatForkStorage | (() => UnconfirmedSideChatForkStorage);
}

export interface SideChatController {
  readonly open: (input?: SideChatOpenInput) => Promise<boolean>;
  readonly openDraft: (input?: SideChatDraftInput) => Promise<boolean>;
  readonly closeUnusedSideChat: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Promise<boolean>;
  readonly isPending: () => boolean;
}

function makeUuid(): string {
  return crypto.randomUUID();
}

function isDefiniteRejection(error: unknown): boolean {
  return error instanceof CommandRejectedError;
}

function findThreadShell(
  registry: ClientRegistry,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ThreadShell | null {
  return (
    registry
      .getStore(environmentId)
      ?.threads()
      .find((entry) => entry.id === threadId) ?? null
  );
}

/**
 * Manages side chat creation, idempotent retries via unconfirmed fork tracking,
 * initial prompt dispatch, draft/citation pre-fill, and unused-tab cleanup.
 */
export function createSideChatController(
  options: CreateSideChatControllerOptions,
): SideChatController {
  const unconfirmedForks = createUnconfirmedSideChatForks(options.storage);
  let pending = false;

  const notifyTabOpen = (
    targetThreadId: ThreadId,
    initialDraft: string | undefined,
    initialCitation: AssistantCitation | undefined,
  ) => {
    const request: {
      threadId: ThreadId;
      initialDraft?: string;
      initialCitation?: AssistantCitation;
    } = { threadId: targetThreadId };
    if (initialDraft !== undefined) request.initialDraft = initialDraft;
    if (initialCitation !== undefined) request.initialCitation = initialCitation;
    options.onOpenSideChatTab(request);
  };

  const start = async (
    parentRef: ScopedThreadRefLike,
    input: SideChatOpenInput,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { registry } = options;
    const parentShell = findThreadShell(registry, parentRef.environmentId, parentRef.threadId);
    const disabledReason = resolveSideChatDisabledReason(parentShell);
    if (disabledReason !== null) {
      options.onError?.(disabledReason);
      return false;
    }

    const prompt = input.prompt !== undefined ? input.prompt : undefined;
    const hasPrompt = prompt !== undefined && prompt.trim() !== "";
    const hasAttachments = (input.attachments?.length ?? 0) > 0;
    const shouldSend = hasPrompt || hasAttachments;
    const turnKey = shouldSend
      ? (input.turnKey ??
        sideChatTurnKey({
          text: prompt ?? "",
          attachmentIds: input.attachments?.map((attachment) => attachment.id),
        }))
      : undefined;

    const sandbox = Boolean(input.sandbox);
    const readShell = (targetId: ThreadId) =>
      findThreadShell(registry, parentRef.environmentId, targetId);

    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(parentRef, readShell, turnKey, sandbox)
      : null;

    if (reused?.messageId !== undefined) {
      const existingShell = readShell(reused.targetThreadId);
      if (existingShell !== null && sideChatHasStarted(existingShell)) {
        unconfirmedForks.clear(parentRef, reused.commandId, turnKey, sandbox);
        notifyTabOpen(reused.targetThreadId, input.initialDraft, input.initialCitation);
        return true;
      }
    }

    const targetThreadId = reused?.targetThreadId ?? makeUuid();
    const forkCommandId = reused?.commandId ?? makeUuid();

    // Persist before sending so a reload/disconnect while the fork is in flight reuses its IDs.
    unconfirmedForks.write(
      parentRef,
      sandbox
        ? { targetThreadId, commandId: forkCommandId, sandbox: true }
        : { targetThreadId, commandId: forkCommandId },
      undefined,
      sandbox,
    );

    try {
      const forkReceipt = await registry.dispatchCommand(parentRef.environmentId, {
        type: "threadFork",
        commandId: forkCommandId,
        sourceThreadId: parentRef.threadId,
        newThreadId: targetThreadId,
        title: sandbox ? "Side chat (sandbox)" : "Side chat",
        ...buildSideChatForkOptions(sandbox ? "sandbox" : "shared"),
      });
      if (forkReceipt.status !== "accepted") {
        unconfirmedForks.clear(parentRef, forkCommandId, undefined, sandbox);
        options.onError?.(forkReceipt.error ?? "Could not start a side chat.");
        return false;
      }
    } catch (error) {
      if (isDefiniteRejection(error)) {
        unconfirmedForks.clear(parentRef, forkCommandId, undefined, sandbox);
      }
      options.onError?.(describeError(error) || "Could not start a side chat.");
      return false;
    }

    unconfirmedForks.clear(parentRef, forkCommandId, undefined, sandbox);

    const forkedShell = readShell(targetThreadId);
    if (forkedShell !== null && forkedShell.archivedAt !== null) {
      options.onError?.("The side chat is no longer available.");
      return false;
    }
    // A reused fork-only entry may turn out to already have its own run on another client.
    if (reused !== null && forkedShell !== null && sideChatHasStarted(forkedShell)) {
      return start(parentRef, input, false);
    }

    const discardUnused = () => {
      if (reused !== null) return;
      const currentShell = readShell(targetThreadId);
      if (currentShell !== null && currentShell.archivedAt !== null) return;
      void registry
        .deleteThread(parentRef.environmentId, targetThreadId, { onlyIfUnused: true })
        .catch(() => undefined);
    };

    const settings = options.readSettings?.();
    const runtimeMode = settings?.runtimeMode;
    const modelSelection = settings?.modelSelection;

    if (runtimeMode !== undefined && forkedShell !== null && runtimeMode !== forkedShell.runtimeMode) {
      try {
        const modeReceipt = await registry.dispatchCommand(parentRef.environmentId, {
          type: "threadUpdate",
          threadId: targetThreadId,
          runtimeMode,
        });
        if (modeReceipt.status !== "accepted") {
          options.onError?.(modeReceipt.error ?? "Could not set the side chat's permission mode.");
          discardUnused();
          return false;
        }
      } catch (error) {
        options.onError?.(describeError(error) || "Could not set the side chat's permission mode.");
        discardUnused();
        return false;
      }
    }

    // Send before opening the tab: closing an unused side chat tab deletes it.
    if (shouldSend) {
      const turnCommandId = makeUuid();
      const runId = makeUuid();
      unconfirmedForks.write(
        parentRef,
        sandbox
          ? { targetThreadId, commandId: turnCommandId, messageId: runId, turnKey, sandbox: true }
          : { targetThreadId, commandId: turnCommandId, messageId: runId, turnKey },
        turnKey,
        sandbox,
      );
      try {
        const sendReceipt = await registry.dispatchCommand(parentRef.environmentId, {
          type: "runSendMessage",
          commandId: turnCommandId,
          threadId: targetThreadId,
          runId,
          text: prompt ?? "",
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: false,
          ...(modelSelection !== undefined ? { modelSelection } : {}),
          ...(hasAttachments ? { attachments: input.attachments } : {}),
        });
        if (sendReceipt.status !== "accepted") {
          unconfirmedForks.clear(parentRef, turnCommandId, turnKey, sandbox);
          discardUnused();
          options.onError?.(sendReceipt.error ?? "Could not send the side chat message.");
          return false;
        }
      } catch (error) {
        if (isDefiniteRejection(error)) {
          unconfirmedForks.clear(parentRef, turnCommandId, turnKey, sandbox);
          discardUnused();
        }
        options.onError?.(describeError(error) || "Could not send the side chat message.");
        return false;
      }
      unconfirmedForks.clear(parentRef, turnCommandId, turnKey, sandbox);
    } else if (input.initialDraft !== undefined && input.initialDraft !== "") {
      if (registry.getDraft(parentRef.environmentId, targetThreadId) === "") {
        registry.setDraft(parentRef.environmentId, targetThreadId, input.initialDraft);
      }
    }

    notifyTabOpen(targetThreadId, input.initialDraft, input.initialCitation);
    return true;
  };

  const begin = async (input: SideChatOpenInput): Promise<boolean> => {
    const parentRef = options.getParentRef();
    if (parentRef === null || pending) return false;
    pending = true;
    try {
      return await start(parentRef, input);
    } finally {
      pending = false;
    }
  };

  const open = (input: SideChatOpenInput = {}): Promise<boolean> => begin(input);

  const openDraft = (input: SideChatDraftInput = {}): Promise<boolean> =>
    begin({
      ...(input.draft !== undefined ? { initialDraft: input.draft } : {}),
      ...(input.citation !== undefined ? { initialCitation: input.citation } : {}),
      ...(input.sandbox !== undefined ? { sandbox: input.sandbox } : {}),
    });

  const closeUnusedSideChat = async (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ): Promise<boolean> => {
    const shell = findThreadShell(options.registry, environmentId, threadId);
    if (!isSideChatUnused(shell)) return false;
    try {
      await options.registry.deleteThread(environmentId, threadId, { onlyIfUnused: true });
      return true;
    } catch {
      return false;
    }
  };

  return {
    open,
    openDraft,
    closeUnusedSideChat,
    isPending: () => pending,
  };
}
