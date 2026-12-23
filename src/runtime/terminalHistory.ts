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
  alternateScreen?: number,
  privateModes?: string,
) {
  if (retainedBytes <= budget && !continuation) return { retainedBytes, continuation, alternateScreen };
  // Track the mode immediately before the first retained byte, never at the
  // end of the stream. Live writes already reach the VT with their own controls.
  function consume(byte: number) {
    if (continuation === "escape") {
      if (byte === 99) alternateScreen = undefined;
      if (byte === 91) privateModes = "";
    } else if (continuation === "csi" && privateModes !== undefined) {
      if (byte === 104 || byte === 108) {
        if (privateModes.startsWith("?")) {
          for (const param of privateModes.slice(1).split(";")) {
            const mode = Number(param);
            if (mode === 47 || mode === 1047 || mode === 1049) {
              alternateScreen = byte === 104 ? alternateScreen ?? mode : undefined;
            }
          }
        }
        privateModes = undefined;
      } else if (privateModes.length < 64 && (privateModes === "" ? byte === 63 :
        (byte >= 48 && byte <= 57) || byte === 59)) {
        privateModes += String.fromCharCode(byte);
      } else {
        privateModes = undefined;
      }
    }
    continuation = advanceTerminalPrefix(continuation, byte);
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  while ((retainedBytes > budget || continuation) && chunks.length) {
    const first = encoder.encode(chunks[0]!);
    let cut = Math.min(first.length, Math.max(0, retainedBytes - budget));
    while (cut < first.length && (first[cut]! & 0xc0) === 0x80) cut++;
    for (let i = 0; i < cut; i++) consume(first[i]!);
    while (continuation && cut < first.length) {
      // Preserve a new control, but consume the terminator of an omitted string.
      if (first[cut] === 27 && first[cut + 1] !== 92) {
        continuation = undefined;
        break;
      }
      consume(first[cut++]!);
    }
    retainedBytes -= cut;
    if (cut === first.length) chunks.shift();
    else if (cut > 0) chunks[0] = decoder.decode(first.subarray(cut));
  }
  return { retainedBytes, continuation, alternateScreen, privateModes: continuation === "csi" ? privateModes : undefined };
}
