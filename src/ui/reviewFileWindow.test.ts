import { expect, test } from "nsh/test";
import type { ReviewDiffGroupRequest, VcsDiffSnapshot } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { completeReviewMetadata, readReviewWindow, ReviewPatchCache } from "./reviewFileWindow";

const patch = (path: string) => ({
  path, staged: false, binary: false, truncated: false, patch: `diff --git a/${path} b/${path}\n`,
});

test("only confirmed paths survive refresh, isolated by environment, thread and whitespace", async () => {
  const cache = new ReviewPatchCache();
  const calls: string[][] = [];
  const ids: Record<string, string> = { a: "v1", b: "v2", c: "old" };
  const registry = {
    async fetchVcsDiffGroup(_env: string, _thread: string, request: ReviewDiffGroupRequest) {
      const paths = request.files.map(f => f.path);
      calls.push(paths);
      return { patches: paths.map(patch), truncated: false, fingerprints: { ...ids } };
    },
  } as unknown as ClientRegistry;
  const read = (env = "env", thread = "t", ignoreWhitespace = false) => {
    const metadata: VcsDiffSnapshot = {
      scope: "commit", staged: false, patch: "", binary: false, truncated: false,
      patchesDeferred: true, ignoreWhitespace, files: ["a", "b", "c", "d"].map(path => ({
        path, previousPath: null, changeType: "change", additions: 1, deletions: 0, binary: false,
        fingerprint: path === "c" ? "new" : ids[path],
      })),
    };
    return readReviewWindow(registry, env, thread, metadata, 0, new AbortController().signal, cache);
  };
  const initial = await read();
  const refreshed = await read();
  expect(refreshed.snapshot.patch).toBe(initial.snapshot.patch);
  expect(calls[1]).toEqual(["c", "d"]);
  ids.a = "v3";
  await read();
  expect(calls[2]).toEqual(["a", "c", "d"]);
  await read("other");
  await read("env", "other");
  await read("env", "t", true);
  cache.clear();
  await read();
  for (const paths of calls.slice(3)) expect(paths).toEqual(["a", "b", "c", "d"]);
});

test("cache evicts least recently used paths, rejects partial patches and bounds retained text", () => {
  const cache = new ReviewPatchCache();
  for (let i = 0; i < 256; i++) cache.put(String(i), patch(String(i)));
  expect(cache.get("0")?.path).toBe("0");
  cache.put("256", patch("256"));
  expect(cache.get("0")?.path).toBe("0");
  expect(cache.get("1")).toBe(undefined);
  cache.put("partial", { ...patch("partial"), truncated: true });
  expect(cache.get("partial")).toBe(undefined);
  cache.put("large", { ...patch("large"), patch: "x".repeat(1024 * 1024) });
  cache.put("second", { ...patch("second"), patch: "y".repeat(1024 * 1024) });
  expect(cache.get("large")).toBe(undefined);
  expect(cache.get("second")?.path).toBe("second");
});

test("completion only appends distinct files to the same incomplete comparison", () => {
  const file = (path: string) => ({
    path, previousPath: null, changeType: "change" as const, additions: 1, deletions: 0, binary: false,
  });
  const first: VcsDiffSnapshot = {
    scope: "working", staged: false, patch: "", binary: false, truncated: false,
    patchesDeferred: true, ignoreWhitespace: false, files: [file("tracked")], incomplete: true,
  };
  const full = { ...first, incomplete: false, files: [file("new")] };
  expect(completeReviewMetadata(first, full).files).toEqual(full.files);
  expect(completeReviewMetadata(first, { ...full, completionMode: "append-files" }).files)
    .toEqual([file("tracked"), file("new")]);
  expect(completeReviewMetadata(first, { ...full, completionMode: "unchanged", files: [] }).files)
    .toEqual(first.files);
  for (const invalid of [
    { ...full, scope: "unstaged" as const }, { ...full, ignoreWhitespace: true },
    { ...full, completionMode: "unchanged" as const },
    { ...full, completionMode: "append-files" as const, files: first.files }, first,
  ]) {
    expect(() => completeReviewMetadata(first, invalid)).toThrow();
  }
});
