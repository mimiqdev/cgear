import type { TerminalContinuation } from "../contracts";

// Same ASCII control grammar as cgear-workspace/pty.rs. A boundary inside
// a string must stay hidden until BEL, ST, cancellation or a fresh escape.
export function advanceTerminalPrefix(
  state: TerminalContinuation | undefined,
  byte: number,
): TerminalContinuation | undefined {
  if (byte === 27) return "escape";
  if (byte === 24 || byte === 26) return undefined;
  switch (state) {
    case "escape":
      if (byte === 91) return "csi";
      if (byte === 93) return "osc";
      if ([80, 88, 94, 95].includes(byte)) return "stringControl";
      if (byte >= 32 && byte <= 47) return "intermediate";
      return byte >= 48 && byte <= 126 ? undefined : state;
    case "intermediate": return byte >= 48 && byte <= 126 ? undefined : state;
    case "csi": return byte >= 64 && byte <= 126 ? undefined : state;
    case "osc": return byte === 7 ? undefined : state;
    default: return state;
  }
}

export function trimTerminalChunks(
  chunks: string[],
  retainedBytes: number,
  budget: number,
  continuation: TerminalContinuation | undefined,
) {
  if (retainedBytes <= budget && !continuation) return { retainedBytes, continuation };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  while ((retainedBytes > budget || continuation) && chunks.length) {
    const first = encoder.encode(chunks[0]!);
    let cut = Math.min(first.length, Math.max(0, retainedBytes - budget));
    while (cut < first.length && (first[cut]! & 0xc0) === 0x80) cut++;
    for (let i = 0; i < cut; i++) continuation = advanceTerminalPrefix(continuation, first[i]!);
    while (continuation && cut < first.length) {
      // Preserve a new control, but consume the terminator of an omitted string.
      if (first[cut] === 27 && first[cut + 1] !== 92) {
        continuation = undefined;
        break;
      }
      continuation = advanceTerminalPrefix(continuation, first[cut++]!);
    }
    retainedBytes -= cut;
    if (cut === first.length) chunks.shift();
    else if (cut > 0) chunks[0] = decoder.decode(first.subarray(cut));
  }
  return { retainedBytes, continuation };
}
