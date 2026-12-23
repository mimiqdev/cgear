// Upstream reference: /tmp/t3code @ 739704f1
// - apps/mobile/src/features/terminal/ThreadTerminalRouteScreen.tsx:601-627,697-722,827-849
// - apps/mobile-nitro/src/features/terminal/ThreadTerminalScreen.tsx:369-415,458-474,530-551
// - packages/client-runtime/src/mobileTerminalInput.ts:1-71

export type TerminalHostPlatform = "mac" | "linux" | "windows" | "unknown";
export type TerminalPendingModifier = "ctrl" | "meta";

/** Matches C-Gear's compact/mobile breakpoint used by the workspace sidebar. */
export const TERMINAL_MOBILE_KEYBAR_BREAKPOINT = 768;

export type TerminalMobileKeyAction =
  | {
      readonly kind: "send";
      readonly key: "up" | "down" | "left" | "right" | "esc" | "tab" | "tilde" | "pipe" | "slash" | "dash";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly data: string;
    }
  | {
      readonly kind: "modifier";
      readonly key: "cmd" | "ctrl" | "alt";
      readonly label: string;
      readonly accessibilityLabel: string;
      readonly modifier: TerminalPendingModifier;
    }
  | {
      readonly kind: "clear";
      readonly key: "clear";
      readonly label: string;
      readonly accessibilityLabel: string;
    };

export type ResolvedTerminalModifiedInput =
  | { readonly kind: "write"; readonly data: string }
  | { readonly kind: "paste" };

export function inferTerminalHostPlatform(
  environmentLabel: string | null | undefined,
): TerminalHostPlatform {
  const value = environmentLabel?.toLowerCase() ?? "";
  if (
    value.includes("mac") ||
    value.includes("macbook") ||
    value.includes("mac mini") ||
    value.includes("imac") ||
    value.includes("darwin")
  ) {
    return "mac";
  }
  if (value.includes("windows") || value.includes("win")) {
    return "windows";
  }
  if (value.includes("linux") || value.includes("ubuntu") || value.includes("debian")) {
    return "linux";
  }
  return "unknown";
}

/** Mirrors T3's mobile terminal toolbar, including its host-platform modifier labels. */
export function terminalMobileKeyActions(
  hostPlatform: TerminalHostPlatform,
): readonly TerminalMobileKeyAction[] {
  const modifierActions: readonly TerminalMobileKeyAction[] =
    hostPlatform === "mac"
      ? [
          {
            kind: "modifier",
            key: "cmd",
            label: "cmd",
            accessibilityLabel: "Command modifier",
            modifier: "meta",
          },
          {
            kind: "modifier",
            key: "ctrl",
            label: "ctrl",
            accessibilityLabel: "Control modifier",
            modifier: "ctrl",
          },
        ]
      : [
          {
            kind: "modifier",
            key: "ctrl",
            label: "ctrl",
            accessibilityLabel: "Control modifier",
            modifier: "ctrl",
          },
          {
            kind: "modifier",
            key: "alt",
            label: "alt",
            accessibilityLabel: "Alt modifier",
            modifier: "meta",
          },
        ];

  return [
    { kind: "send", key: "up", label: "↑", accessibilityLabel: "Up arrow", data: "\u001b[A" },
    { kind: "send", key: "down", label: "↓", accessibilityLabel: "Down arrow", data: "\u001b[B" },
    { kind: "send", key: "left", label: "←", accessibilityLabel: "Left arrow", data: "\u001b[D" },
    { kind: "send", key: "right", label: "→", accessibilityLabel: "Right arrow", data: "\u001b[C" },
    { kind: "send", key: "esc", label: "esc", accessibilityLabel: "Escape", data: "\u001b" },
    ...modifierActions,
    { kind: "send", key: "tab", label: "tab", accessibilityLabel: "Tab", data: "\t" },
    {
      kind: "clear",
      key: "clear",
      label: "clear",
      accessibilityLabel: "Clear terminal history",
    },
    { kind: "send", key: "tilde", label: "~", accessibilityLabel: "Tilde", data: "~" },
    { kind: "send", key: "pipe", label: "|", accessibilityLabel: "Pipe", data: "|" },
    { kind: "send", key: "slash", label: "/", accessibilityLabel: "Slash", data: "/" },
    { kind: "send", key: "dash", label: "-", accessibilityLabel: "Dash", data: "-" },
  ];
}

export function isNarrowTouchTerminalLayout(input: {
  readonly viewportWidth: number | null | undefined;
  readonly idiom?: string | null;
}): boolean {
  const idiom = input.idiom ?? "";
  if (idiom === "phone" || idiom === "pad" || idiom === "mac") return true;
  const width = input.viewportWidth;
  return (
    typeof width === "number" &&
    Number.isFinite(width) &&
    width > 0 &&
    width < TERMINAL_MOBILE_KEYBAR_BREAKPOINT
  );
}

export function shouldShowTerminalMobileKeys(input: {
  readonly viewportWidth: number | null | undefined;
  readonly idiom?: string | null;
  readonly canOperate: boolean;
  readonly hasActiveTerminal: boolean;
  readonly activeExited: boolean;
}): boolean {
  if (!input.canOperate || !input.hasActiveTerminal || input.activeExited) return false;
  return isNarrowTouchTerminalLayout({
    viewportWidth: input.viewportWidth,
    idiom: input.idiom,
  });
}

function applyCtrlModifier(input: string): string {
  const firstCharacter = input[0];
  if (!firstCharacter) {
    return input;
  }

  const lowerCharacter = firstCharacter.toLowerCase();
  if (lowerCharacter >= "a" && lowerCharacter <= "z") {
    return String.fromCharCode(lowerCharacter.charCodeAt(0) - 96);
  }

  if (firstCharacter === "@" || firstCharacter === " ") return "\u0000";
  if (firstCharacter === "[") return "\u001b";
  if (firstCharacter === "\\") return "\u001c";
  if (firstCharacter === "]") return "\u001d";
  if (firstCharacter === "^") return "\u001e";
  if (firstCharacter === "_" || input === "/") return "\u001f";
  if (firstCharacter === "?") return "\u007f";
  // Terminals send these controls for digits too, such as Ctrl+6 to switch files in Vim.
  if (/^[2-8]$/.test(input)) {
    return "\u0000\u001b\u001c\u001d\u001e\u001f\u007f"[Number(input) - 2]!;
  }

  return input;
}

/** Resolve the latched modifier for the next key bar action or native terminal input. */
export function resolveTerminalModifiedInput(input: {
  readonly data: string;
  readonly modifier: TerminalPendingModifier;
  readonly hostPlatform: TerminalHostPlatform;
}): ResolvedTerminalModifiedInput {
  const pasteModifier: TerminalPendingModifier = input.hostPlatform === "mac" ? "meta" : "ctrl";
  if (input.modifier === pasteModifier && input.data.toLowerCase() === "v") {
    return { kind: "paste" };
  }

  if (
    input.data.length === 3 &&
    input.data.startsWith("\u001b[") &&
    /[ABCD]/.test(input.data.charAt(2))
  ) {
    return {
      kind: "write",
      data: `\u001b[1;${input.modifier === "ctrl" ? 5 : 3}${input.data.charAt(2)}`,
    };
  }

  return {
    kind: "write",
    data: input.modifier === "ctrl" ? applyCtrlModifier(input.data) : `\u001b${input.data}`,
  };
}

const UNSAFE_PASTE_BYTES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** No DECSET 2004 state is exposed, so omit bracket markers; keep CR line endings. */
export function encodeTerminalPaste(text: string): string {
  return text.replace(UNSAFE_PASTE_BYTES, " ").replace(/\r\n|\n/g, "\r");
}

/**
 * The Terminal `onData` stream also carries the emulator's replies to program
 * queries (cursor reports, device attributes). Those must bypass a latched
 * mobile modifier and never consume it.
 */
export function isTerminalDeviceReply(data: string): boolean {
  if (!data.startsWith("\u001b[")) return false;
  return /^\u001b\[[?>]?[0-9;]*[Rnc]$/.test(data);
}
