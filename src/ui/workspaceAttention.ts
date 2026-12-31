// Needs-You attention for the Workspace: which pending request ApprovalBar presents for the
// active Topic, opening an attention item in chat, and the read-only view of a linked host's
// Worker that opens when the request lives on another device.
//
// Workspace creates one controller for its lifetime and wires it into the Sidebar, Needs You
// page, ApprovalBar, RemoteThreadView and PairingDialog.

import { computed, effect, signal, untracked, type Accessor, type Signal } from "nsh";
import { toast } from "nsh-shadcn";

import type { EnvironmentId, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import type { LinkedPairingPrefill } from "../runtime/linkedEnvironmentConnect";
import {
  anchorAttention,
  attentionItemKey,
  followAttention,
  IDLE_ATTENTION_FOCUS,
  linkedAttentionTarget,
  pendingRequestIds,
  remoteAttentionBlocker,
  type AttentionFocusState,
  type AttentionView,
  type ScopedAttentionItem,
} from "./needsYouLogic";
import type { RemoteThreadViewState } from "./RemoteThreadView";
import { resolveTopicBoundProjectId } from "./topicUiLogic";

/** A linked host's thread shown read-only in the chat area, with the selection it was opened over. */
export interface OpenRemoteThreadView {
  state: RemoteThreadViewState;
  openedOver: { environmentId: EnvironmentId | null; threadId: ThreadId | null };
}

export interface WorkspaceAttention {
  /** The attention item ApprovalBar presents, and the one the user anchored. */
  attentionFocus: Signal<AttentionFocusState>;
  /** Pending attention for the active Topic thread, or null outside a Topic. */
  attentionView: Accessor<AttentionView | null>;
  remoteThreadView: Signal<OpenRemoteThreadView | null>;
  /** Pairing details the remote view hands to PairingDialog. */
  remotePairingPrefill: Signal<LinkedPairingPrefill | null>;
  /** Opens the item's thread on its request, or the read-only remote view when it lives elsewhere. */
  openAttentionItemInChat: (entry: ScopedAttentionItem) => void;
  /** Called once this device can reach the remote view's execution host. */
  handleRemoteConnected: (state: RemoteThreadViewState) => Promise<void>;
  returnToTopicLead: () => void;
}

export function createWorkspaceAttention(registry: ClientRegistry): WorkspaceAttention {
  const activeMainPage = registry.activePage;
  const activeTopicCtx = computed(() => registry.getActiveTopicContext());
  const attentionFocus = signal<AttentionFocusState>(IDLE_ATTENTION_FOCUS);

  const remoteThreadView = signal<OpenRemoteThreadView | null>(null);
  const remotePairingPrefill = signal<LinkedPairingPrefill | null>(null);

  function openRemoteThreadView(state: RemoteThreadViewState): void {
    remoteThreadView.set({
      state,
      openedOver: { environmentId: registry.activeEnvironmentId(), threadId: registry.activeThreadId() },
    });
    registry.navigate({ page: "chat", topicView: "chat" });
  }

  // Choosing another thread, or leaving the chat page, closes the read-only view.
  effect(() => {
    const environmentId = registry.activeEnvironmentId();
    const threadId = registry.activeThreadId();
    const page = activeMainPage();
    const current = untracked(remoteThreadView);
    if (current === null) return;
    if (
      page !== "chat" ||
      environmentId !== current.openedOver.environmentId ||
      threadId !== current.openedOver.threadId
    ) {
      remoteThreadView.set(null);
    }
  });

  /**
   * After this device connects to the execution host, opens the original Worker on the request
   * the user came for, unless they moved on meanwhile. Answering stays their separate action.
   */
  async function handleRemoteConnected(state: RemoteThreadViewState): Promise<void> {
    const environmentId = state.target.remoteEnvironmentId;
    const threadId = state.target.remoteThreadId;
    const store = registry.getStore(environmentId);
    const findThread = () => store?.threads().find((thread) => thread.id === threadId) ?? null;
    let thread = findThread();
    for (let waited = 0; thread === null && waited < 10_000; waited += 250) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      thread = findThread();
    }
    const stillHere = remoteThreadView()?.state === state && activeMainPage() === "chat";
    if (!stillHere) {
      toast.success(`Connected to ${state.executionName}.`);
      return;
    }
    if (thread === null) {
      toast.error(`Connected to ${state.executionName}, but its Worker hasn't synced yet. Open it from the sidebar.`);
      return;
    }
    const request = (store?.getThreadDetail(threadId)?.pendingRequests ?? []).find(
      (entry) => entry.id === state.entry.item.requestId,
    ) ?? null;
    registry.navigate({ page: "chat", topicView: "chat", environmentId, projectId: thread.projectId, threadId });
    focusAttentionRequest(state.entry, environmentId);
    if (request !== null && request.status !== "pending") {
      toast.info("This request was already handled on another device.");
    } else {
      toast.success(`Connected to ${state.executionName}. Review the request before answering.`);
    }
  }

  function openAttentionItemInChat(entry: ScopedAttentionItem): void {
    const targetEnvId = entry.item.targetEnvironmentId ?? entry.environmentId;
    const store = registry.getStore(targetEnvId);
    const blocker = remoteAttentionBlocker(entry, store);
    const linked = blocker === null
      ? null
      : linkedAttentionTarget(entry, registry.getStore(entry.environmentId)?.peerLinks() ?? []);
    if (linked !== null) {
      openRemoteThreadView({
        target: {
          viaEnvironmentId: linked.viaEnvironmentId,
          linkId: linked.link.id,
          remoteThreadId: linked.remoteThreadId,
          remoteEnvironmentId: linked.link.peerEnvironmentId,
        },
        executionName: linked.link.peerName,
        viaName: entry.environmentName,
        title: entry.threadTitle ?? entry.item.title,
        entry,
      });
      return;
    }
    if (blocker) {
      registry.navigate({ page: "needs-you" });
      toast.error(blocker);
      return;
    }
    if (entry.item.requestKind === "acceptance_decision" && entry.item.topicId !== undefined) {
      const topic = store?.topics().find((t) => t.id === entry.item.topicId);
      if (topic !== undefined) {
        registry.navigate({
          page: "chat",
          topicView: "overview",
          environmentId: targetEnvId,
          projectId: resolveTopicBoundProjectId(topic),
          threadId: topic.leadThreadId,
        });
        return;
      }
    }
    const targetThread = store?.threads().find((t) => t.id === entry.item.threadId);
    const projectId =
      targetThread?.projectId ??
      (entry.item.topicId !== undefined
        ? resolveTopicBoundProjectId(store?.topics().find((t) => t.id === entry.item.topicId))
        : null);
    const knownProjectId =
      projectId ?? (registry.activeEnvironmentId() === targetEnvId ? registry.activeProjectId() : null);
    registry.navigate({
      page: "chat",
      topicView: "chat",
      environmentId: targetEnvId,
      projectId: knownProjectId,
      threadId: entry.item.threadId,
    });
    focusAttentionRequest(entry, targetEnvId);
  }

  function focusAttentionRequest(entry: ScopedAttentionItem, environmentId: EnvironmentId): void {
    const view = untracked(attentionView);
    const chosen = anchorAttention({ ...entry, key: attentionItemKey(environmentId, entry.item) });
    attentionFocus.set(
      view?.environmentId === environmentId && view.threadId === entry.item.threadId
        ? followAttention(chosen, view)
        : chosen,
    );
  }

  // A string, so streamed thread output does not rebuild the attention view.
  const threadRequestKey = computed(() => {
    const ctx = activeTopicCtx();
    if (ctx === null) return "";
    const store = registry.getStore(ctx.environmentId);
    return pendingRequestIds(store?.getThreadDetail(ctx.activeThread.id) ?? null).join("\0");
  });
  const attentionView = computed<AttentionView | null>(() => {
    const ctx = activeTopicCtx();
    if (ctx === null) return null;
    const store = registry.getStore(ctx.environmentId);
    return {
      environmentId: ctx.environmentId,
      topicId: ctx.topic.id,
      threadId: ctx.activeThread.id,
      isViewingWorker: ctx.isViewingWorker,
      live: store?.connectionState() === "connected" && store.shellHydrated(),
      items: registry.getTopicPendingAttention(ctx.environmentId, ctx.topic.id),
      threadRequestIds: threadRequestKey() === "" ? [] : threadRequestKey().split("\0"),
      resolvedHere: registry.locallyResolvedAttention(),
    };
  });
  // Attention changes only update what ApprovalBar presents; they never navigate.
  effect(() => {
    const view = attentionView();
    const current = untracked(attentionFocus);
    const next = followAttention(current, view);
    if (next !== current) attentionFocus.set(next);
  });
  function returnToTopicLead(): void {
    const ctx = registry.getActiveTopicContext();
    if (ctx === null) return;
    registry.navigate({
      page: "chat",
      topicView: "chat",
      environmentId: ctx.environmentId,
      projectId: resolveTopicBoundProjectId(ctx.topic),
      threadId: ctx.topic.leadThreadId,
    });
  }

  return {
    attentionFocus,
    attentionView,
    remoteThreadView,
    remotePairingPrefill,
    openAttentionItemInChat,
    handleRemoteConnected,
    returnToTopicLead,
  };
}
