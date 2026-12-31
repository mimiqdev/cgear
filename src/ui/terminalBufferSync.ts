import type { TerminalId } from "../contracts";
import type { TerminalBuffer } from "../runtime/environmentStore";

export interface TerminalWriteCursor {
  readonly terminalId: TerminalId | null;
  readonly sessionGeneration: string | null;
  readonly replay: object | null;
  readonly sequence: number;
  readonly displayed: number;
  readonly outputLength: number;
}

export const EMPTY_TERMINAL_WRITE_CURSOR: TerminalWriteCursor = {
  terminalId: null,
  sessionGeneration: null,
  replay: null,
  sequence: 0,
  displayed: 0,
  outputLength: 0,
};

export interface TerminalWritePlan {
  readonly reset: boolean;
  readonly data: string;
  readonly nextCursor: TerminalWriteCursor;
}

/**
 * Computes whether a native `Terminal` needs a full `reset()` + snapshot write
 * or only an incremental `write(delta)` for the current `TerminalBuffer`.
 *
 * Uses `buffer.replay` object identity (replaced on every server `replace` frame
 * or alternate-screen continuation reset) plus the contiguous `buffer.deltas`
 * log so 256 KiB scrollback eviction NEVER triggers `terminal.reset()` on a live
 * synced terminal. Only reads `buffer.output` lazily when a full reset/replay
 * is actually required.
 */
export function planTerminalWrite(
  cursor: TerminalWriteCursor,
  buffer: TerminalBuffer | null,
): TerminalWritePlan {
  if (buffer === null) {
    const needsReset =
      cursor.terminalId !== null || cursor.outputLength > 0 || cursor.sequence > 0;
    return {
      reset: needsReset,
      data: "",
      nextCursor: EMPTY_TERMINAL_WRITE_CURSOR,
    };
  }

  const sameSession =
    cursor.terminalId === buffer.terminalId &&
    cursor.sessionGeneration === buffer.sessionGeneration &&
    cursor.replay === buffer.replay &&
    buffer.sequence >= cursor.sequence;

  if (!sameSession) {
    const data = buffer.output;
    return {
      reset: true,
      data,
      nextCursor: {
        terminalId: buffer.terminalId,
        sessionGeneration: buffer.sessionGeneration,
        replay: buffer.replay,
        sequence: buffer.sequence,
        displayed: buffer.displayed,
        outputLength: data.length,
      },
    };
  }

  if (buffer.sequence === cursor.sequence && buffer.displayed === cursor.displayed) {
    return { reset: false, data: "", nextCursor: cursor };
  }

  // Fast path: append directly from the contiguous incremental delta window without
  // materializing `chunks.join("")` or failing when older scrollback is evicted.
  const deltas = buffer.deltas;
  if (deltas.length > 0) {
    let startIndex = -1;
    // Scan backwards: a live synced terminal almost always reads only the tail chunk.
    for (let i = deltas.length - 1; i >= 0; i -= 1) {
      if (deltas[i]!.fromSequence === cursor.sequence) {
        startIndex = i;
        break;
      }
      if (deltas[i]!.fromSequence < cursor.sequence) {
        break;
      }
    }
    if (startIndex !== -1 && deltas[deltas.length - 1]!.sequence === buffer.sequence) {
      let data: string;
      if (startIndex === deltas.length - 1) {
        data = deltas[startIndex]!.data;
      } else {
        const parts: string[] = [];
        for (let i = startIndex; i < deltas.length; i += 1) {
          parts.push(deltas[i]!.data);
        }
        data = parts.join("");
      }
      return {
        reset: false,
        data,
        nextCursor: {
          terminalId: buffer.terminalId,
          sessionGeneration: buffer.sessionGeneration,
          replay: buffer.replay,
          sequence: buffer.sequence,
          displayed: buffer.displayed,
          outputLength: cursor.outputLength + data.length,
        },
      };
    }
  }

  // Cursor fell behind the evicted delta window (or a continuation/replace broke contiguity):
  // fall back to a clean full reset + snapshot replay.
  const data = buffer.output;
  return {
    reset: true,
    data,
    nextCursor: {
      terminalId: buffer.terminalId,
      sessionGeneration: buffer.sessionGeneration,
      replay: buffer.replay,
      sequence: buffer.sequence,
      displayed: buffer.displayed,
      outputLength: data.length,
    },
  };
}
