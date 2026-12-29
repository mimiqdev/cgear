// Starter prompts on an empty Topic Lead thread: whether the user already dismissed the
// prompts for the open thread (by typing or restoring a draft), and sending one as the
// thread's first message without overwriting a draft.
//
// Workspace creates one controller for its lifetime and wires it into Timeline (which shows
// the prompts) and ChatComposer (whose input dismisses them).

import { computed, effect, signal, type Accessor } from "nsh";
import { toast } from "nsh-shadcn";

import type { EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { describeError, dispatchChecked } from "./logic";
import {
  isEmptyTopicLeadThread,
  runStarterPromptSend,
  starterPromptContextKey,
  type StarterPromptSendRequest,
} from "./topicOnboardingLogic";

export interface TopicStarterPrompts {
  /** A starter prompt from the open thread is being sent. */
  sendingStarterPrompt: Accessor<boolean>;
  /** The user dismissed the open thread's starter prompts. */
  onboardingDismissed: Accessor<boolean>;
  markOnboardingDismissed: (envId: EnvironmentId, threadId: ThreadId) => void;
  handleSendTopicStarterPrompt: (request: StarterPromptSendRequest) => Promise<void>;
}

export function createTopicStarterPrompts(
  registry: ClientRegistry,
  focusComposer: () => void,
): TopicStarterPrompts {
  const sendingStarterPromptKeys = signal<ReadonlySet<string>>(new Set());
  const dismissedOnboardingOpeningKey = signal<string | null>(null);
  const activeOpeningKey = computed<string | null>(() => {
    const envId = registry.activeEnvironmentId();
    const threadId = registry.activeStore()?.activeThreadId() ?? null;
    if (envId === null || threadId === null) return null;
    return starterPromptContextKey(envId, threadId);
  });
  let lastOpeningKey: string | null = null;
  effect(() => {
    const envId = registry.activeEnvironmentId();
    const threadId = registry.activeStore()?.activeThreadId() ?? null;
    const nextKey = envId !== null && threadId !== null ? starterPromptContextKey(envId, threadId) : null;
    // Observe draftRevision so restored drafts (including whitespace-only drafts)
    // immediately mark the current opening dismissed and stay dismissed after clearing.
    registry.draftRevision();
    const openingChanged = nextKey !== lastOpeningKey;
    if (openingChanged) {
      lastOpeningKey = nextKey;
      dismissedOnboardingOpeningKey.set(null);
    }
    if (envId !== null && threadId !== null && nextKey !== null) {
      if (registry.getDraft(envId, threadId).length > 0) {
        dismissedOnboardingOpeningKey.set(nextKey);
      }
    }
  });
  const onboardingDismissed = computed(() => {
    const opening = activeOpeningKey();
    return opening !== null && dismissedOnboardingOpeningKey() === opening;
  });
  const markOnboardingDismissed = (envId: EnvironmentId, threadId: ThreadId) => {
    const key = starterPromptContextKey(envId, threadId);
    if (activeOpeningKey() === key) {
      dismissedOnboardingOpeningKey.set(key);
    }
  };
  const sendingStarterPrompt = computed(() => {
    const opening = activeOpeningKey();
    return opening !== null && sendingStarterPromptKeys().has(opening);
  });

  const handleSendTopicStarterPrompt = async (request: StarterPromptSendRequest) => {
    await runStarterPromptSend({
      environmentId: request.environmentId,
      threadId: request.threadId,
      prompt: request.prompt,
      getDraft: (e, t) => registry.getDraft(e, t),
      setDraft: (e, t, text) => registry.setDraft(e, t, text),
      canSend: (e, t) => {
        if (
          registry.activeEnvironmentId() !== e ||
          (registry.activeStore()?.activeThreadId() ?? null) !== t
        ) {
          return false;
        }
        const store = registry.getStore(e);
        const thread = store?.threads().find((item) => item.id === t) ?? null;
        const topic = store?.getTopicByLeadThreadId(t) ?? null;
        if (thread === null || topic === null) return false;
        const detailItems = store?.getThreadDetail(t)?.items.length ?? 0;
        return isEmptyTopicLeadThread({
          activeTopic: topic,
          activeThreadId: t,
          itemCount: thread.itemCount,
          hasItems: detailItems > 0,
          hasActiveRun: thread.activeRunId !== null,
        });
      },
      dispatchSend: async (e, t, text) => {
        await dispatchChecked(registry, e, {
          type: "runSendMessage",
          threadId: t,
          runId: crypto.randomUUID(),
          text,
          createdBy: "user",
          creationSource: "client",
          queueIfRunning: false,
        });
      },
      onDismiss: (e, t) => markOnboardingDismissed(e, t),
      isActiveThread: (e, t) =>
        registry.activeEnvironmentId() === e &&
        (registry.activeStore()?.activeThreadId() ?? null) === t,
      onDraftConflict: () => {
        toast.info("Send or clear your current draft before using a starter prompt.");
      },
      onError: (err) => {
        toast.error(describeError(err));
      },
      onFocusComposer: () => {
        focusComposer();
      },
      isKeyBusy: (originKey) => sendingStarterPromptKeys().has(originKey),
      setKeyBusy: (originKey, busy) => {
        sendingStarterPromptKeys.update((prev) => {
          const next = new Set(prev);
          if (busy) next.add(originKey);
          else next.delete(originKey);
          return next;
        });
      },
    });
  };

  return { sendingStarterPrompt, onboardingDismissed, markOnboardingDismissed, handleSendTopicStarterPrompt };
}
