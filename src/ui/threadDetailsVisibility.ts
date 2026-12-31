// Thread details card for the Workspace chat area: whether it docks inline beside the chat
// or opens as a popover from the header, given the measured chat canvas, and whether the
// user has it open for the active thread (persisted per thread for the inline card).
//
// Workspace creates one controller for its lifetime and wires it into ChatHeader, the chat
// canvas and ThreadDetailsInlineCard.

import { cleanup, computed, effect, signal, untracked, windowSize, type Accessor, type Signal } from "nsh";

import type { ClientRegistry } from "../runtime";
import { uiStorage } from "./nshPersistence";
import {
  THREAD_DETAILS_VISIBILITY_STORAGE_KEY,
  estimateChatCanvasWidth,
  promotePopoverToInline,
  readPersistedThreadDetailsVisibility,
  resolveThreadDetailsLayout,
  selectThreadDetailsVisibility,
  setThreadDetailsOpen,
  syncThreadDetailsWithInspectorTransition,
  threadDetailsContextKey,
  toggleThreadDetailsOpen,
  writePersistedThreadDetailsVisibility,
  type ThreadDetailsLayoutState,
  type ThreadDetailsVisibility,
} from "./threadDetailsLayout";
import type { WebStorageLike, WorkspaceLayoutState } from "./workspaceLayout";

export interface CreateThreadDetailsVisibilityOptions {
  registry: ClientRegistry;
  storage: WebStorageLike | undefined;
  layout: Accessor<WorkspaceLayoutState>;
  effectiveViewportWidth: Accessor<number | null>;
  inspectorOpen: Accessor<boolean>;
  /** Headless tests size the canvas from the viewport override instead of measuring it. */
  viewportWidthOverridden: boolean;
}

export interface ThreadDetailsVisibilityController {
  /** The chat canvas size from its last layout pass, or null while it is not shown. */
  measuredChatCanvasSize: Signal<{ width: number; height: number } | null>;
  threadDetailsLayout: Accessor<ThreadDetailsLayoutState>;
  threadDetailsOpen: Accessor<boolean>;
  toggleThreadDetailsInline: () => void;
  setThreadDetailsPopoverOpen: (open: boolean) => void;
}

export function createThreadDetailsVisibility(
  options: CreateThreadDetailsVisibilityOptions,
): ThreadDetailsVisibilityController {
  const { registry, storage, layout, effectiveViewportWidth, inspectorOpen } = options;
  const activeMainPage = registry.activePage;

  const threadDetailsVisibilityByContext = signal<Record<string, ThreadDetailsVisibility>>(
    readPersistedThreadDetailsVisibility(storage),
  );
  if (storage === undefined) {
    cleanup(
      uiStorage.subscribe(THREAD_DETAILS_VISIBILITY_STORAGE_KEY, () => {
        threadDetailsVisibilityByContext.set(readPersistedThreadDetailsVisibility());
      }),
    );
  }
  const measuredChatCanvasSize = signal<{ width: number; height: number } | null>(null);

  const activeThreadDetailsKey = computed(() => {
    const envId = registry.activeEnvironmentId();
    const tid = registry.activeThreadId();
    return envId !== null && tid !== null ? threadDetailsContextKey(envId, tid) : null;
  });

  const activeThreadDetailsVisibility = computed(() =>
    selectThreadDetailsVisibility(threadDetailsVisibilityByContext(), activeThreadDetailsKey()),
  );

  const estimatedChatCanvasWidth = computed(() =>
    estimateChatCanvasWidth({
      viewportWidth: effectiveViewportWidth(),
      sidebarOccupiedWidth: layout().sidebarOccupiedWidth,
      inlineInspectorVisible: layout().inlineInspectorVisible,
      displayedInspectorWidth: layout().displayedInspectorWidth,
    }),
  );

  const chatCanvasWidth = computed(() => {
    if (options.viewportWidthOverridden) {
      return estimatedChatCanvasWidth();
    }
    return measuredChatCanvasSize()?.width ?? estimatedChatCanvasWidth();
  });

  const chatCanvasHeight = computed(() => {
    const measured = measuredChatCanvasSize()?.height;
    if (measured !== undefined && Number.isFinite(measured) && measured > 0) return measured;
    const winHeight = windowSize().height;
    return Number.isFinite(winHeight) && winHeight > 0 ? Math.max(0, winHeight - 48) : null;
  });

  const threadDetailsLayout = computed(() =>
    resolveThreadDetailsLayout({
      canvasWidth: chatCanvasWidth(),
      canvasHeight: chatCanvasHeight(),
      inlineOpen: activeThreadDetailsVisibility().inlineOpen,
    }),
  );

  const threadDetailsOpen = computed(() =>
    threadDetailsLayout().mode === "inline"
      ? activeThreadDetailsVisibility().inlineOpen
      : activeThreadDetailsVisibility().popoverOpen,
  );

  const toggleThreadDetailsInline = () => {
    const key = activeThreadDetailsKey();
    if (key === null) return;
    const next = toggleThreadDetailsOpen(threadDetailsVisibilityByContext(), key, "inline");
    threadDetailsVisibilityByContext.set(next);
    writePersistedThreadDetailsVisibility(next, storage);
  };

  const setThreadDetailsPopoverOpen = (open: boolean) => {
    const key = activeThreadDetailsKey();
    if (key === null) return;
    threadDetailsVisibilityByContext.set(
      setThreadDetailsOpen(threadDetailsVisibilityByContext(), key, "popover", open),
    );
  };

  // Match T3: when the chat canvas widens into inline mode while a popover is
  // open, seamlessly promote it into the docked inline card.
  effect(() => {
    if (threadDetailsLayout().mode !== "inline") return;
    const key = activeThreadDetailsKey();
    if (key === null) return;
    const current = selectThreadDetailsVisibility(threadDetailsVisibilityByContext(), key);
    if (!current.popoverOpen) return;
    const next = promotePopoverToInline(untracked(threadDetailsVisibilityByContext), key);
    threadDetailsVisibilityByContext.set(next);
    writePersistedThreadDetailsVisibility(next, storage);
  });

  // Match T3: opening the inspector closes a transient details popover; closing
  // the inspector promotes an open popover back to inline.
  let prevInspectorOpen = untracked(inspectorOpen);
  effect(() => {
    const nextInspectorOpen = inspectorOpen();
    if (nextInspectorOpen === prevInspectorOpen) return;
    const wasOpen = prevInspectorOpen;
    prevInspectorOpen = nextInspectorOpen;
    const key = untracked(activeThreadDetailsKey);
    if (key === null) return;
    const currentMap = untracked(threadDetailsVisibilityByContext);
    const nextMap = syncThreadDetailsWithInspectorTransition(
      currentMap,
      key,
      wasOpen,
      nextInspectorOpen,
    );
    if (nextMap !== currentMap) {
      threadDetailsVisibilityByContext.set(nextMap);
      writePersistedThreadDetailsVisibility(nextMap, storage);
    }
  });

  effect(() => {
    if (
      activeMainPage() !== "chat" ||
      layout().chatColumnMaximizedAway ||
      registry.activeThreadId() === null
    ) {
      measuredChatCanvasSize.set(null);
    }
  });

  return {
    measuredChatCanvasSize,
    threadDetailsLayout,
    threadDetailsOpen,
    toggleThreadDetailsInline,
    setThreadDetailsPopoverOpen,
  };
}
