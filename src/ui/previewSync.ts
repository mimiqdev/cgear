import type { ThreadPreviewState } from "../contracts";
import { resolvePreviewTarget, type PreviewTarget } from "./previewTarget";

export interface SyncedPreviewDecision {
  readonly shouldOpen: boolean;
  readonly target: PreviewTarget;
  readonly syncKey: string;
  readonly badgeLabel: string;
  readonly title: string | null;
}

export interface ResolveSyncedPreviewOptions {
  readonly hasPreviewOperate: boolean;
  readonly host: string;
  readonly serverPort: number;
  readonly lastAppliedKey: string | null;
}

export function previewSyncKey(state: ThreadPreviewState): string {
  return JSON.stringify([state.threadId, state.tabId ?? "", state.url ?? "", state.updatedAt]);
}

/**
 * Evaluates whether a server-pushed `ThreadPreviewState` should sync into `PreviewPanel`.
 * Respects `preview:operate` scope and re-validates the URL through `resolvePreviewTarget`.
 */
export function resolveSyncedPreview(
  state: ThreadPreviewState | null,
  options: ResolveSyncedPreviewOptions,
): SyncedPreviewDecision | null {
  if (!options.hasPreviewOperate || !state || !state.active || !state.url) {
    return null;
  }
  const target = resolvePreviewTarget(state.url, options.host, options.serverPort);
  if (!target) {
    return null;
  }
  const syncKey = previewSyncKey(state);
  return {
    shouldOpen: syncKey !== options.lastAppliedKey,
    target,
    syncKey,
    badgeLabel: "Agent preview synced",
    title: state.title && state.title.trim().length > 0 ? state.title.trim() : null,
  };
}
