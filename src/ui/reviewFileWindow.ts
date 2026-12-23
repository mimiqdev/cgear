import { REVIEW_FILE_GROUP_LIMIT } from "../contracts";
import type { VcsDiffSnapshot } from "../contracts";
import type { ClientRegistry } from "../runtime";

export interface ReviewFileWindow {
  key: string;
  metadata: VcsDiffSnapshot;
  start: number;
  end: number;
  previous: number[];
}

// Keep only one group of patches mounted. A size-limited Git response can end
// between files or inside a file. Advance only past the complete prefix.
export async function readReviewWindow(
  registry: ClientRegistry,
  environment: string,
  thread: string,
  metadata: VcsDiffSnapshot,
  start: number,
  signal: AbortSignal,
): Promise<{ snapshot: VcsDiffSnapshot; end: number }> {
  const files = metadata.files;
  if (!metadata.patchesDeferred || !files) throw new Error("Missing review file list.");
  const snapshot = { ...metadata, patchesDeferred: false };
  if (files.length === 0) return { snapshot, end: 0 };
  let lines = 0;
  const requested = [];
  for (let i = start; i < files.length && requested.length < REVIEW_FILE_GROUP_LIMIT; i++) {
    const file = files[i]!;
    lines += file.additions + file.deletions;
    if (i > start && lines > 3000) break;
    requested.push(file);
  }
  const first = requested[0];
  if (!first || signal.aborted) throw new Error("Review selection changed.");
  const options = {
    scope: metadata.scope,
    targetRef: metadata.headRef ?? metadata.targetRef,
    baseRef: metadata.mergeBase ?? metadata.baseRef,
    ignoreWhitespace: metadata.ignoreWhitespace,
  };
  const group = await registry.fetchVcsDiffGroup(environment, thread, {
    ...options,
    files: requested.map(({ path, previousPath }) => ({ path, previousPath })),
  }, signal);
  if (signal.aborted) throw new Error("Review selection changed.");
  const byPath = new Map(group.patches.map(p => [p.path, p]));
  const sections: string[] = [];
  for (const file of requested) {
    const patch = byPath.get(file.path);
    if (!patch || patch.truncated || !patch.patch) break;
    sections.push(patch.patch);
  }
  if (!sections.length) {
    const single = await registry.fetchVcsDiff(environment, thread, first.path, false, signal, options);
    if (!single.patch) throw new Error("File changed. Refresh the comparison.");
    return { snapshot: single, end: start + 1 };
  }
  return {
    snapshot: { ...snapshot, patch: sections.join(""), binary: sections.length === 1 && !!byPath.get(first.path)?.binary },
    end: start + sections.length,
  };
}
