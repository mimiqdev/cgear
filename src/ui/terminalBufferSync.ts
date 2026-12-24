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
 * or alternate-screen continuation reset) plus `displayed`/`output.length`
 * delta parity (broken when the 256 KiB ring buffer trims older bytes).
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

  const nextCursor: TerminalWriteCursor = {
    terminalId: buffer.terminalId,
    sessionGeneration: buffer.sessionGeneration,
    replay: buffer.replay,
    sequence: buffer.sequence,
    displayed: buffer.displayed,
    outputLength: buffer.output.length,
  };

  const canAppend =
    cursor.terminalId === buffer.terminalId &&
    cursor.sessionGeneration === buffer.sessionGeneration &&
    cursor.replay === buffer.replay &&
    buffer.sequence >= cursor.sequence &&
    buffer.output.length >= cursor.outputLength &&
    buffer.displayed - cursor.displayed === buffer.output.length - cursor.outputLength;

  if (!canAppend) {
    return { reset: true, data: buffer.output, nextCursor };
  }

  if (buffer.output.length === cursor.outputLength) {
    return { reset: false, data: "", nextCursor };
  }

  return {
    reset: false,
    data: buffer.output.slice(cursor.outputLength),
    nextCursor,
  };
}
