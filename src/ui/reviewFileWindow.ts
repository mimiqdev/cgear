import { REVIEW_FILE_GROUP_LIMIT } from "../contracts";
import type { GitFilePatch, ReviewDiffFileStat, VcsDiffSnapshot } from "../contracts";
import type { ClientRegistry } from "../runtime";

// The viewer owns this cache and clears it when its thread changes. Limit both
// entry count and retained text, including very small patches with long paths.
export class ReviewPatchCache {
  private entries = new Map<string, GitFilePatch>();
  private size = 0;

  clear() {
    this.entries.clear();
    this.size = 0;
  }

  get(key: string) {
    const patch = this.entries.get(key);
    if (patch) {
      this.entries.delete(key);
      this.entries.set(key, patch);
    }
    return patch;
  }

  put(key: string, patch: GitFilePatch) {
    if (patch.truncated || !patch.patch || this.entries.has(key)) return;
    this.entries.set(key, patch);
    this.size += key.length + patch.patch.length;
    while (this.entries.size > 256 || this.size > 2 * 1024 * 1024) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.size -= oldest.length + this.entries.get(oldest)!.patch.length;
      this.entries.delete(oldest);
    }
  }
}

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
  cache: ReviewPatchCache,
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
  const key = (file: ReviewDiffFileStat) => JSON.stringify([
    environment, thread, metadata.scope, metadata.ignoreWhitespace,
    file.path, file.previousPath, file.fingerprint,
  ]);
  const byPath = new Map<string, GitFilePatch>();
  const missing = requested.filter(file => {
    const hit = file.fingerprint && cache.get(key(file));
    if (!hit) return true;
    byPath.set(file.path, hit);
    return false;
  });
  if (missing.length > 0) {
    const group = await registry.fetchVcsDiffGroup(environment, thread, {
      ...options,
      includeFileFingerprints: missing.some(file => !!file.fingerprint),
      files: missing.map(({ path, previousPath }) => ({ path, previousPath })),
    }, signal);
    if (signal.aborted) throw new Error("Review selection changed.");
    for (const patch of group.patches) {
      const file = missing.find(f => f.path === patch.path);
      if (!file) continue;
      byPath.set(file.path, patch);
      if (file.fingerprint && file.fingerprint === group.fingerprints?.[file.path]) {
        cache.put(key(file), patch);
      }
    }
  }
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

// A missing/expired token yields a fresh, complete snapshot. Never append
// that replacement to the old list or merge deltas across scope changes.
export function completeReviewMetadata(first: VcsDiffSnapshot, response: VcsDiffSnapshot): VcsDiffSnapshot {
  if (!first.incomplete || response.incomplete || first.scope !== response.scope ||
      first.ignoreWhitespace !== response.ignoreWhitespace ||
      !first.files || !response.files || !response.patchesDeferred) {
    throw new Error("Invalid review completion. Refresh the comparison.");
  }
  if (!response.completionMode) return response;
  const files = first.files.concat(response.files);
  if ((response.completionMode === "unchanged" && response.files.length > 0) ||
      new Set(files.map(file => file.path)).size !== files.length) {
    throw new Error("Review file list changed. Refresh the comparison.");
  }
  return { ...response, files, completionMode: undefined };
}
