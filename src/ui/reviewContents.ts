import type { ReviewDiffFileContentsResult } from "../contracts";

function lines(text: string): string[] {
  const result = text.replace(/\r\n/g, "\n").split("\n");
  if (result.at(-1) === "") result.pop();
  return result;
}

// Expand only the selected file, preserving the remaining group verbatim.
// Refuse stale positions and unequal gaps before exposing any new anchors.
export function expandReviewPatch(
  patch: string, contents: ReviewDiffFileContentsResult, ignoreWhitespace: boolean,
): string {
  const next = patch.indexOf("\ndiff --git ");
  const section = lines(next < 0 ? patch : patch.slice(0, next + 1));
  const old = lines(contents.oldContents);
  const updated = lines(contents.newContents);
  const fail = (): never => { throw new Error("File contents do not match this patch. Refresh the comparison."); };
  const same = (a: string | undefined, b: string | undefined) =>
    a !== undefined && b !== undefined && (a === b ||
      (ignoreWhitespace && a.replace(/[ \t\v\f\r]/g, "") === b.replace(/[ \t\v\f\r]/g, "")));
  const first = section.findIndex(line => line.startsWith("@@ "));
  if (first < 0) return fail();
  const range = (n: number) => n === 0 ? "0,0" : "1," + n;
  const out = [...section.slice(0, first), "@@ -" + range(old.length) + " +" + range(updated.length) + " @@"];
  let left = 0, right = 0;
  let leftEnd = 0, rightEnd = 0;
  const gap = (toLeft: number, toRight: number) => {
    if (left !== leftEnd || right !== rightEnd || left > toLeft || toLeft > old.length ||
      toRight > updated.length || toLeft - left !== toRight - right) fail();
    while (left < toLeft) {
      if (!same(old[left++], updated[right])) fail();
      out.push(" " + updated[right++]);
    }
  };
  for (const line of section.slice(first)) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      const removed = Number(header[2] ?? 1), added = Number(header[4] ?? 1);
      gap(Number(header[1]) - (removed ? 1 : 0), Number(header[3]) - (added ? 1 : 0));
      leftEnd = left + removed;
      rightEnd = right + added;
    } else {
      if (line.startsWith("\\ ")) { out.push(line); continue; }
      if (!/^[ +\-]/.test(line)) fail();
      if (line[0] !== "+" && !same(old[left++], line.slice(1))) fail();
      if (line[0] !== "-" && !same(updated[right++], line.slice(1))) fail();
      out.push(line);
    }
  }
  gap(old.length, updated.length);
  return out.join("\n") + "\n" + (next < 0 ? "" : patch.slice(next + 1));
}
