import { Storage, computed, keymap, platform, signal, type Accessor } from "nsh";

// Upstream reference: /tmp/t3code@739704f1
// - apps/web/src/components/settings/KeybindingsSettings.logic.ts
// - apps/web/src/components/settings/KeybindingsSettings.tsx
// - packages/shared/src/keybindingMatching.ts
// - apps/web/src/keybindings.ts

export const KEYBINDINGS_STORAGE_KEY = "cgear.keybindings.v1";

export type KeybindingCommandId =
  | "commandPalette.toggle"
  | "settings.toggle"
  | "sidebar.toggle"
  | "navigation.back"
  | "view.reopenClosed"
  | "navigation.forward";

export type KeybindingWhen = "always" | "notEditing";

export type KeybindingSource = "default" | "custom";

export interface KeybindingDefinition {
  readonly id: string;
  readonly command: KeybindingCommandId;
  readonly label: string;
  readonly detail: string;
  readonly group: string;
  readonly defaultKey: string;
  readonly defaultWhen: KeybindingWhen;
}

export interface KeybindingOverride {
  readonly key: string;
  readonly when: KeybindingWhen;
}

export type KeybindingOverridesMap = Readonly<Record<string, KeybindingOverride>>;

export interface KeybindingConflict {
  readonly id: string;
  readonly command: KeybindingCommandId;
  readonly label: string;
  readonly key: string;
  readonly when: KeybindingWhen;
}

export interface KeybindingRule extends KeybindingDefinition {
  readonly key: string;
  readonly when: KeybindingWhen;
  readonly source: KeybindingSource;
  readonly isUnassigned: boolean;
  readonly conflicts: readonly KeybindingConflict[];
}

export interface ProtectedKeybindingEntry {
  readonly keys: string;
  readonly action: string;
  readonly detail: string;
}

export const KEYBINDING_DEFINITIONS: readonly KeybindingDefinition[] = [
  {
    id: "commandPalette.toggle",
    command: "commandPalette.toggle",
    label: "Command palette",
    detail: "Search threads, projects, and quick actions",
    group: "Navigation",
    defaultKey: "mod+k",
    defaultWhen: "always",
  },
  {
    id: "settings.toggle",
    command: "settings.toggle",
    label: "Settings",
    detail: "Open or close the settings dialog",
    group: "Navigation",
    defaultKey: "mod+,",
    defaultWhen: "always",
  },
  {
    id: "sidebar.toggle",
    command: "sidebar.toggle",
    label: "Toggle sidebar",
    detail: "Show or collapse the workspace navigation sidebar",
    group: "Navigation",
    defaultKey: "mod+b",
    defaultWhen: "always",
  },
  {
    id: "view.reopenClosed",
    command: "view.reopenClosed",
    label: "Reopen closed tab",
    detail: "Return to the original thread and reopen its last closed inspector tab",
    group: "History",
    defaultKey: "mod+shift+t",
    defaultWhen: "always",
  },
  {
    id: "navigation.back",
    command: "navigation.back",
    label: "Navigate back",
    detail: "Return to the previous environment, project, or thread",
    group: "History",
    defaultKey: "mod+[",
    defaultWhen: "always",
  },
  {
    id: "navigation.back.alt",
    command: "navigation.back",
    label: "Navigate back (alternate)",
    detail: "Secondary history back shortcut outside text inputs",
    group: "History",
    defaultKey: "alt+left",
    defaultWhen: "notEditing",
  },
  {
    id: "navigation.forward",
    command: "navigation.forward",
    label: "Navigate forward",
    detail: "Step forward through navigation history",
    group: "History",
    defaultKey: "mod+]",
    defaultWhen: "always",
  },
  {
    id: "navigation.forward.alt",
    command: "navigation.forward",
    label: "Navigate forward (alternate)",
    detail: "Secondary history forward shortcut outside text inputs",
    group: "History",
    defaultKey: "alt+right",
    defaultWhen: "notEditing",
  },
];

export const PROTECTED_KEYBINDINGS: readonly ProtectedKeybindingEntry[] = [
  {
    keys: "Esc",
    action: "Cancel / Close overlay / Interrupt",
    detail: "Cancels recording, dismisses active overlays, or interrupts the running turn (protected).",
  },
  {
    keys: "Enter / Shift+Enter",
    action: "Send / Newline",
    detail: "Submits the composer message or inserts a line break.",
  },
];

const DEFINITION_BY_ID: ReadonlyMap<string, KeybindingDefinition> = new Map(
  KEYBINDING_DEFINITIONS.map((def) => [def.id, def]),
);

const VALID_WHEN_VALUES: ReadonlySet<string> = new Set<KeybindingWhen>(["always", "notEditing"]);

const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: "escape",
  arrowleft: "left",
  arrowright: "right",
  arrowup: "up",
  arrowdown: "down",
  " ": "space",
  "=": "plus",
  "-": "minus",
  pgup: "pageup",
  pgdn: "pagedown",
  del: "delete",
  ins: "insert",
  return: "enter",
};

const EVENT_CODE_KEYS: Readonly<Record<string, string>> = {
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Digit0: "0",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Digit5: "5",
  Digit6: "6",
  Digit7: "7",
  Digit8: "8",
  Digit9: "9",
  Equal: "plus",
  Minus: "minus",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

const US_SHIFTED_SYMBOL_MAP: Readonly<Record<string, string>> = {
  "{": "[",
  "}": "]",
  "<": ",",
  ">": ".",
  "?": "/",
  ":": ";",
  '"': "'",
  "~": "`",
  "|": "\\",
  "_": "minus",
  "+": "plus",
  "!": "1",
  "@": "2",
  "#": "3",
  "$": "4",
  "%": "5",
  "^": "6",
  "&": "7",
  "*": "8",
  "(": "9",
  ")": "0",
};

const US_MAC_OPTION_GLYPH_LETTERS: ReadonlyMap<string, string> = new Map([
  ["å", "a"],
  ["´", "e"],
  ["ˆ", "i"],
  ["˜", "n"],
  ["¨", "u"],
  ["∫", "b"],
  ["ç", "c"],
  ["∂", "d"],
  ["ƒ", "f"],
  ["©", "g"],
  ["˙", "h"],
  ["∆", "j"],
  ["˚", "k"],
  ["¬", "l"],
  ["µ", "m"],
  ["ø", "o"],
  ["π", "p"],
  ["œ", "q"],
  ["®", "r"],
  ["ß", "s"],
  ["†", "t"],
  ["√", "v"],
  ["∑", "w"],
  ["≈", "x"],
  ["¥", "y"],
  ["Ω", "z"],
]);

const NAMED_KEYS: ReadonlySet<string> = new Set([
  "space",
  "enter",
  "escape",
  "tab",
  "backspace",
  "delete",
  "insert",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "plus",
  "minus",
  ",",
  ".",
  "/",
  ";",
  "'",
  "`",
  "\\",
  "[",
  "]",
]);

const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "mod",
  "cmdorctrl",
  "ctrl",
  "control",
  "meta",
  "cmd",
  "command",
  "super",
  "win",
  "alt",
  "option",
  "opt",
  "shift",
  "altgraph",
]);

export function detectHostPlatform(): string {
  const nativeOs = typeof platform === "object" && platform !== null ? platform.os : undefined;
  // On Web, NSH reports `platform.os === "web"`; fall through to navigator so Mac browsers keep ⌘.
  if (typeof nativeOs === "string" && nativeOs.trim() !== "" && nativeOs !== "web") {
    return nativeOs;
  }
  const nav = (globalThis as { navigator?: { platform?: unknown; userAgent?: unknown } }).navigator;
  if (typeof nav?.platform === "string" && nav.platform.trim() !== "") {
    return nav.platform;
  }
  if (typeof nav?.userAgent === "string" && nav.userAgent.trim() !== "") {
    return nav.userAgent;
  }
  const proc = (globalThis as { process?: { platform?: unknown } }).process;
  if (typeof proc?.platform === "string" && proc.platform.trim() !== "") {
    return proc.platform;
  }
  return "linux";
}

export function isMacHost(platform: string = detectHostPlatform()): boolean {
  return /mac|darwin|iphone|ipad|ipod/i.test(platform);
}

function isFunctionKey(token: string): boolean {
  if (!/^f(\d{1,2})$/.test(token)) return false;
  const num = Number(token.slice(1));
  return num >= 1 && num <= 24;
}

function isValidKeyToken(token: string): boolean {
  if (NAMED_KEYS.has(token)) return true;
  if (isFunctionKey(token)) return true;
  if (token.length === 1 && /^[a-z0-9]$/.test(token)) return true;
  return false;
}

function tokenizeShortcutString(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  // Support trailing literal "+" (e.g. "mod++") as well as "mod+plus".
  const normalized = trimmed.replace(/\+\s*\+$/, "+plus").replace(/^\+$/, "plus");
  const rawParts = normalized.split("+").map((part) => part.trim().toLowerCase());
  if (rawParts.some((part) => part === "")) return null;
  return rawParts;
}

export interface CanonicalizeOptions {
  /** Resolve `mod` to platform-specific `meta`/`ctrl` for conflict detection and matching. */
  readonly forConflict?: boolean;
  readonly platform?: string;
}

interface ParsedChord {
  mod: boolean;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

function parseChord(raw: string): ParsedChord | null {
  const parts = tokenizeShortcutString(raw);
  if (parts === null) return null;

  let mod = false;
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let key: string | null = null;

  for (const part of parts) {
    if (part === "mod" || part === "cmdorctrl") {
      mod = true;
    } else if (part === "ctrl" || part === "control") {
      ctrl = true;
    } else if (part === "meta" || part === "cmd" || part === "command" || part === "super" || part === "win") {
      meta = true;
    } else if (part === "alt" || part === "option" || part === "opt") {
      alt = true;
    } else if (part === "shift") {
      shift = true;
    } else {
      if (key !== null) return null;
      const aliased = KEY_ALIASES[part] ?? part;
      if (!isValidKeyToken(aliased)) return null;
      key = aliased;
    }
  }

  if (key === null) return null;
  return { mod, ctrl, meta, alt, shift, key };
}

function formatParsedChord(chord: ParsedChord, options?: CanonicalizeOptions): string {
  const parts: string[] = [];
  if (options?.forConflict) {
    const mac = isMacHost(options.platform);
    const useCtrl = chord.ctrl || (chord.mod && !mac);
    const useMeta = chord.meta || (chord.mod && mac);
    if (useCtrl) parts.push("ctrl");
    if (useMeta) parts.push("meta");
  } else {
    if (chord.mod) parts.push("mod");
    if (chord.ctrl) parts.push("ctrl");
    if (chord.meta) parts.push("meta");
  }
  if (chord.alt) parts.push("alt");
  if (chord.shift) parts.push("shift");
  parts.push(chord.key);
  return parts.join("+");
}

export function canonicalizeShortcut(
  raw: string,
  options?: CanonicalizeOptions,
): string | null {
  const chord = parseChord(raw);
  if (chord === null) return null;
  return formatParsedChord(chord, options);
}

export function shortcutConflictKey(
  raw: string,
  platform: string = detectHostPlatform(),
): string | null {
  return canonicalizeShortcut(raw, { forConflict: true, platform });
}

export type ShortcutValidationResult =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly reason: string };

function isReservedPlatformChord(chord: ParsedChord, platform: string): boolean {
  const conflict = formatParsedChord(chord, { forConflict: true, platform });
  if (isMacHost(platform)) {
    return (
      conflict === "meta+q" ||
      conflict === "meta+h" ||
      conflict === "meta+m" ||
      conflict === "ctrl+meta+f"
    );
  }
  return conflict === "ctrl+q" || conflict === "alt+f4" || conflict === "f11";
}

export function validateShortcut(
  raw: string,
  options?: { readonly platform?: string; readonly when?: KeybindingWhen },
): ShortcutValidationResult {
  const platform = options?.platform ?? detectHostPlatform();
  const chord = parseChord(raw);
  if (chord === null) {
    return {
      ok: false,
      reason: "Invalid shortcut. Use modifiers (mod, ctrl, alt, shift) with a key, e.g. mod+shift+k.",
    };
  }

  const hasPrimaryModifier = chord.mod || chord.ctrl || chord.meta || chord.alt;

  if (chord.key === "escape" && !hasPrimaryModifier && !chord.shift) {
    return {
      ok: false,
      reason: "Escape is reserved for canceling recording, closing overlays, and interrupting runs.",
    };
  }

  if (isReservedPlatformChord(chord, platform)) {
    return {
      ok: false,
      reason: `"${formatShortcutDisplayFallback(formatParsedChord(chord), platform)}" is reserved by the operating system.`,
    };
  }

  if (!hasPrimaryModifier && !isFunctionKey(chord.key)) {
    return {
      ok: false,
      reason: "Include Mod, Ctrl, Alt, or use a function key (F1–F24) so typing is not interrupted.",
    };
  }

  return { ok: true, key: formatParsedChord(chord) };
}

export interface KeyEventLike {
  readonly key?: string;
  readonly code?: string;
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
  readonly altGraph?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly modifiers?: {
    readonly control?: boolean;
    readonly alt?: boolean;
    readonly shift?: boolean;
    readonly platform?: boolean;
    readonly altGraph?: boolean;
  };
  readonly getModifierState?: (key: string) => boolean;
}

function readEventModifiers(event: KeyEventLike, platform: string) {
  const mac = isMacHost(platform);
  const mods = event.modifiers;
  const ctrl = Boolean(mods ? mods.control : event.ctrlKey);
  const alt = Boolean(mods ? mods.alt : event.altKey);
  const shift = Boolean(mods ? mods.shift : event.shiftKey);
  const meta = Boolean(mods ? mods.platform : event.metaKey);
  const altGraph = Boolean(
    mods?.altGraph ||
      event.altGraph ||
      (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")),
  );
  return { mac, ctrl, alt, shift, meta, altGraph };
}

export function isImeOrDeadKeyEvent(
  event: KeyEventLike,
  platform: string = detectHostPlatform(),
): boolean {
  if (event.isComposing === true) return true;
  if (event.keyCode === 229) return true;
  const key = (event.key ?? "").toLowerCase();
  if (key === "process" || key === "dead" || key === "unidentified" || key === "") return true;
  const { mac, altGraph } = readEventModifiers(event, platform);
  if (!mac && altGraph) return true;
  return false;
}

function resolveKeyFromEvent(
  event: KeyEventLike,
  ctrl: boolean,
  alt: boolean,
  shift: boolean,
  mac: boolean,
): string | null {
  const rawKey = event.key ?? "";
  const lower = rawKey.toLowerCase();
  if (MODIFIER_KEYS.has(lower)) return null;

  // Prefer physical key code for letters with macOS Option glyphs or non-Latin layouts.
  if (typeof event.code === "string" && event.code !== "") {
    if (mac && alt) {
      const optionLetter = US_MAC_OPTION_GLYPH_LETTERS.get(rawKey);
      if (optionLetter !== undefined && event.code === `Key${optionLetter.toUpperCase()}`) {
        return optionLetter;
      }
    }
    const letterMatch = /^Key([A-Z])$/.exec(event.code);
    if (letterMatch !== null && (lower.length !== 1 || !/^[a-z]$/.test(lower))) {
      return letterMatch[1]!.toLowerCase();
    }
    if (shift && (ctrl || alt || mac) && event.code in EVENT_CODE_KEYS) {
      return EVENT_CODE_KEYS[event.code]!;
    }
    if (event.code in EVENT_CODE_KEYS && (lower === "unidentified" || lower in US_SHIFTED_SYMBOL_MAP)) {
      return EVENT_CODE_KEYS[event.code]!;
    }
  }

  const shiftedMapped = shift ? US_SHIFTED_SYMBOL_MAP[rawKey] : undefined;
  if (shiftedMapped !== undefined) return shiftedMapped;

  const aliased = KEY_ALIASES[lower] ?? lower;
  return isValidKeyToken(aliased) ? aliased : null;
}

export type CapturedKeybinding =
  | { readonly kind: "cancel" }
  | { readonly kind: "ignore" }
  | { readonly kind: "shortcut"; readonly key: string };

/**
 * Convert a NSH `KeyEvent` or DOM `KeyboardEvent` into a recorded shortcut.
 * Bare Escape cancels recording; IME composition, dead keys, AltGr, and lone
 * modifier keys are safely ignored.
 */
export function keybindingFromKeyEvent(
  event: KeyEventLike,
  platform: string = detectHostPlatform(),
): CapturedKeybinding {
  if (isImeOrDeadKeyEvent(event, platform)) return { kind: "ignore" };
  const { mac, ctrl, alt, shift, meta } = readEventModifiers(event, platform);
  const lower = (event.key ?? "").toLowerCase();

  if ((lower === "escape" || lower === "esc") && !ctrl && !alt && !shift && !meta) {
    return { kind: "cancel" };
  }

  const keyToken = resolveKeyFromEvent(event, ctrl, alt, shift, mac);
  if (keyToken === null) return { kind: "ignore" };

  const chord: ParsedChord = {
    mod: mac ? meta : ctrl,
    ctrl: mac ? ctrl : false,
    meta: mac ? false : meta,
    alt,
    shift,
    key: keyToken,
  };
  return { kind: "shortcut", key: formatParsedChord(chord) };
}

function whenOverlaps(a: KeybindingWhen, b: KeybindingWhen): boolean {
  return a === "always" || b === "always" || a === b;
}

export function buildEffectiveKeybindingRules(
  overrides: KeybindingOverridesMap,
  platform: string = detectHostPlatform(),
): KeybindingRule[] {
  const baseRules: Array<Omit<KeybindingRule, "conflicts">> = KEYBINDING_DEFINITIONS.map((def) => {
    const override = overrides[def.id];
    const effectiveKey = override !== undefined ? override.key : def.defaultKey;
    const effectiveWhen = override !== undefined ? override.when : def.defaultWhen;
    const isDefaultMatch =
      effectiveKey === def.defaultKey && effectiveWhen === def.defaultWhen;
    return {
      ...def,
      key: effectiveKey,
      when: effectiveWhen,
      source: isDefaultMatch ? "default" : "custom",
      isUnassigned: effectiveKey === "",
    };
  });

  const conflictKeyById = new Map<string, string | null>();
  for (const rule of baseRules) {
    conflictKeyById.set(
      rule.id,
      rule.isUnassigned ? null : shortcutConflictKey(rule.key, platform),
    );
  }

  return baseRules.map((rule) => {
    const ownConflictKey = conflictKeyById.get(rule.id) ?? null;
    if (ownConflictKey === null) {
      return { ...rule, conflicts: [] };
    }
    const conflicts: KeybindingConflict[] = [];
    for (const other of baseRules) {
      if (other.id === rule.id) continue;
      if (other.isUnassigned) continue;
      const otherConflictKey = conflictKeyById.get(other.id) ?? null;
      if (otherConflictKey === null || otherConflictKey !== ownConflictKey) continue;
      if (!whenOverlaps(rule.when, other.when)) continue;
      conflicts.push({
        id: other.id,
        command: other.command,
        label: other.label,
        key: other.key,
        when: other.when,
      });
    }
    return { ...rule, conflicts };
  });
}

export function findKeybindingConflicts(
  rules: readonly KeybindingRule[],
  candidate: { readonly id: string; readonly key: string; readonly when: KeybindingWhen },
  platform: string = detectHostPlatform(),
): KeybindingConflict[] {
  if (candidate.key.trim() === "") return [];
  const candidateConflictKey = shortcutConflictKey(candidate.key, platform);
  if (candidateConflictKey === null) return [];
  const conflicts: KeybindingConflict[] = [];
  for (const rule of rules) {
    if (rule.id === candidate.id || rule.isUnassigned) continue;
    const ruleConflictKey = shortcutConflictKey(rule.key, platform);
    if (ruleConflictKey !== candidateConflictKey) continue;
    if (!whenOverlaps(candidate.when, rule.when)) continue;
    conflicts.push({
      id: rule.id,
      command: rule.command,
      label: rule.label,
      key: rule.key,
      when: rule.when,
    });
  }
  return conflicts;
}

/**
 * Resolve the single winning rule for a DOM or NSH key event.
 * Custom rules take deterministic precedence over default rules on conflicts.
 */
export function matchKeybindingEvent(
  rules: readonly KeybindingRule[],
  event: KeyEventLike,
  context: {
    readonly isEditable: boolean;
    readonly recording?: boolean;
    readonly platform?: string;
  },
): { readonly rule: KeybindingRule; readonly conflictKey: string } | null {
  const platform = context.platform ?? detectHostPlatform();
  if (context.recording) return null;
  if (event.repeat === true || event.defaultPrevented === true) return null;
  if (isImeOrDeadKeyEvent(event, platform)) return null;

  const { mac, ctrl, alt, shift, meta } = readEventModifiers(event, platform);
  const keyToken = resolveKeyFromEvent(event, ctrl, alt, shift, mac);
  if (keyToken === null) return null;

  const eventConflictKey = formatParsedChord(
    { mod: false, ctrl, meta, alt, shift, key: keyToken },
    { forConflict: true, platform },
  );

  let match: KeybindingRule | null = null;
  for (const rule of rules) {
    if (rule.isUnassigned) continue;
    if (rule.when === "notEditing" && context.isEditable) continue;
    if (shortcutConflictKey(rule.key, platform) !== eventConflictKey) continue;
    if (match === null || (match.source === "default" && rule.source === "custom")) {
      match = rule;
    }
  }

  return match === null ? null : { rule: match, conflictKey: eventConflictKey };
}

/**
 * Order assigned rules so lower-priority defaults bind first and custom rules
 * bind last (matching NSH's "newest binding wins" semantics).
 */
export function orderedRulesForKeymap(rules: readonly KeybindingRule[]): KeybindingRule[] {
  const defaults: KeybindingRule[] = [];
  const customs: KeybindingRule[] = [];
  for (const rule of rules) {
    if (rule.isUnassigned) continue;
    if (rule.source === "custom") customs.push(rule);
    else defaults.push(rule);
  }
  return [...defaults, ...customs];
}

function formatKeyCapFallback(token: string, mac: boolean): string {
  switch (token) {
    case "mod":
      return mac ? "⌘" : "Ctrl";
    case "ctrl":
      return mac ? "⌃" : "Ctrl";
    case "meta":
      return mac ? "⌘" : "Meta";
    case "alt":
      return mac ? "⌥" : "Alt";
    case "shift":
      return mac ? "⇧" : "Shift";
    case "left":
      return "←";
    case "right":
      return "→";
    case "up":
      return "↑";
    case "down":
      return "↓";
    case "escape":
      return "Esc";
    case "space":
      return "Space";
    case "plus":
      return "+";
    case "minus":
      return "-";
    case "enter":
      return "Enter";
    case "tab":
      return "Tab";
    case "backspace":
      return "Backspace";
    case "delete":
      return "Delete";
    case "pageup":
      return "PgUp";
    case "pagedown":
      return "PgDn";
    default:
      if (isFunctionKey(token)) return token.toUpperCase();
      return token.length === 1 ? token.toUpperCase() : token;
  }
}

export function formatShortcutDisplayFallback(
  key: string,
  platform: string = detectHostPlatform(),
): string {
  const chord = parseChord(key);
  if (chord === null) return key;
  const mac = isMacHost(platform);
  const tokens = formatParsedChord(chord).split("+");
  const formatted = tokens.map((token) => formatKeyCapFallback(token, mac));
  return mac ? formatted.join("") : formatted.join("+");
}

export function formatKeybindingLabel(
  key: string,
  platform?: string,
): string {
  if (key.trim() === "") return "Unassigned";
  if (platform === undefined && typeof keymap?.label === "function") {
    try {
      return keymap.label(key);
    } catch {
      // Fallback below when running outside a full NSH host or with custom platform overrides.
    }
  }
  return formatShortcutDisplayFallback(key, platform);
}

export function filterKeybindingRules(
  rules: readonly KeybindingRule[],
  query: string,
  platform?: string,
): KeybindingRule[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...rules];
  return rules.filter((rule) => {
    const labelText = formatKeybindingLabel(rule.key, platform).toLowerCase();
    return (
      rule.label.toLowerCase().includes(needle) ||
      rule.detail.toLowerCase().includes(needle) ||
      rule.command.toLowerCase().includes(needle) ||
      rule.group.toLowerCase().includes(needle) ||
      rule.key.toLowerCase().includes(needle) ||
      labelText.includes(needle) ||
      (rule.isUnassigned && "unassigned".includes(needle)) ||
      (rule.source === "custom" && "custom".includes(needle))
    );
  });
}

export function groupKeybindingRules(
  rules: readonly KeybindingRule[],
): Array<{ readonly group: string; readonly rules: KeybindingRule[] }> {
  const order: string[] = [];
  const buckets = new Map<string, KeybindingRule[]>();
  for (const rule of rules) {
    let list = buckets.get(rule.group);
    if (list === undefined) {
      list = [];
      buckets.set(rule.group, list);
      order.push(rule.group);
    }
    list.push(rule);
  }
  return order.map((group) => ({ group, rules: buckets.get(group)! }));
}

export interface ParsedKeybindingsPayload {
  readonly overrides: Record<string, KeybindingOverride>;
  readonly warning: string | null;
}

export function parseKeybindingsStorage(
  raw: string | null | undefined,
  platform: string = detectHostPlatform(),
): ParsedKeybindingsPayload {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { overrides: {}, warning: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      overrides: {},
      warning: "Saved keybindings could not be parsed as JSON; using default shortcuts.",
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      overrides: {},
      warning: "Saved keybindings had an unexpected format; using default shortcuts.",
    };
  }
  const candidate = parsed as { overrides?: unknown };
  if (
    candidate.overrides !== undefined &&
    (typeof candidate.overrides !== "object" ||
      candidate.overrides === null ||
      Array.isArray(candidate.overrides))
  ) {
    return {
      overrides: {},
      warning: "Saved keybindings overrides were malformed; using default shortcuts.",
    };
  }
  const rawOverrides = (candidate.overrides ?? {}) as Record<string, unknown>;
  const overrides: Record<string, KeybindingOverride> = {};
  const invalidIds: string[] = [];

  for (const [id, entry] of Object.entries(rawOverrides)) {
    const def = DEFINITION_BY_ID.get(id);
    if (def === undefined) {
      invalidIds.push(id);
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      invalidIds.push(id);
      continue;
    }
    const { key, when } = entry as { key?: unknown; when?: unknown };
    if (typeof key !== "string") {
      invalidIds.push(id);
      continue;
    }
    const nextWhen: KeybindingWhen =
      typeof when === "string" && VALID_WHEN_VALUES.has(when)
        ? (when as KeybindingWhen)
        : def.defaultWhen;

    if (key === "") {
      overrides[id] = { key: "", when: nextWhen };
      continue;
    }

    const validated = validateShortcut(key, { platform, when: nextWhen });
    if (!validated.ok) {
      invalidIds.push(id);
      continue;
    }
    if (validated.key === def.defaultKey && nextWhen === def.defaultWhen) {
      continue;
    }
    overrides[id] = { key: validated.key, when: nextWhen };
  }

  return {
    overrides,
    warning:
      invalidIds.length > 0
        ? `Ignored invalid saved shortcut setting(s): ${invalidIds.join(", ")}.`
        : null,
  };
}

export function serializeKeybindingsStorage(overrides: KeybindingOverridesMap): string {
  return JSON.stringify({ overrides });
}

export interface KeybindingsStorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  onChange?(listener: (key: string | null | undefined, value: string | null | undefined) => void): () => void;
}

export function createNshKeybindingsStorage(): KeybindingsStorageAdapter {
  return {
    getItem: (key) => Storage.getItem(key),
    setItem: (key, value) => Storage.setItem(key, value),
    removeItem: (key) => Storage.removeItem(key),
    onChange: (listener) =>
      Storage.on("change", (change) => {
        listener(change.key, change.value);
      }),
  };
}

export type KeybindingMutationResult =
  | { readonly ok: true; readonly conflicts: readonly KeybindingConflict[] }
  | { readonly ok: false; readonly reason: string };

export interface KeybindingsStore {
  readonly overrides: Accessor<KeybindingOverridesMap>;
  readonly rules: Accessor<readonly KeybindingRule[]>;
  readonly loaded: Accessor<boolean>;
  readonly warning: Accessor<string | null>;
  readonly saving: Accessor<boolean>;
  readonly hasCustomizations: Accessor<boolean>;
  readonly isRecording: Accessor<boolean>;
  hydrate(): Promise<void>;
  setRule(
    id: string,
    next: { readonly key: string; readonly when?: KeybindingWhen },
  ): Promise<KeybindingMutationResult>;
  unassignRule(id: string): Promise<KeybindingMutationResult>;
  resetRule(id: string): Promise<KeybindingMutationResult>;
  resetAll(): Promise<KeybindingMutationResult>;
  dismissWarning(): void;
  beginRecording(): () => void;
  subscribeStorageChanges(): () => void;
}

export function createKeybindingsStore(
  storage: KeybindingsStorageAdapter = createNshKeybindingsStorage(),
  options?: { readonly platform?: string },
): KeybindingsStore {
  const platform = options?.platform;
  const overrides = signal<KeybindingOverridesMap>({});
  const loaded = signal(false);
  const warning = signal<string | null>(null);
  const saving = signal(false);
  const recordingCount = signal(0);

  const rules = computed<readonly KeybindingRule[]>(() =>
    buildEffectiveKeybindingRules(overrides(), platform),
  );
  const hasCustomizations = computed(() => Object.keys(overrides()).length > 0);
  const isRecording = computed(() => recordingCount() > 0);

  let hydratePromise: Promise<void> | null = null;
  let mutationVersion = 0;

  const applyRaw = (raw: string | null | undefined) => {
    const parsed = parseKeybindingsStorage(raw, platform);
    overrides.set(parsed.overrides);
    warning.set(parsed.warning);
  };

  const persist = async (nextOverrides: Record<string, KeybindingOverride>): Promise<void> => {
    if (Object.keys(nextOverrides).length === 0) {
      await storage.removeItem(KEYBINDINGS_STORAGE_KEY);
    } else {
      await storage.setItem(KEYBINDINGS_STORAGE_KEY, serializeKeybindingsStorage(nextOverrides));
    }
  };

  const hydrate = async (): Promise<void> => {
    if (hydratePromise !== null) return hydratePromise;
    const versionAtStart = mutationVersion;
    hydratePromise = (async () => {
      try {
        const raw = await storage.getItem(KEYBINDINGS_STORAGE_KEY);
        // Do not overwrite a newer local mutation with a stale initial read.
        if (mutationVersion === versionAtStart) {
          applyRaw(raw);
        }
      } catch (error) {
        if (mutationVersion === versionAtStart) {
          const message = error instanceof Error ? error.message : String(error);
          warning.set(`Failed to load saved keybindings: ${message}`);
        }
      } finally {
        loaded.set(true);
        hydratePromise = null;
      }
    })();
    return hydratePromise;
  };

  const commitOverrides = async (
    nextOverrides: Record<string, KeybindingOverride>,
    targetId?: string,
  ): Promise<KeybindingMutationResult> => {
    const previous = overrides();
    mutationVersion += 1;
    saving.set(true);
    overrides.set(nextOverrides);
    try {
      await persist(nextOverrides);
      warning.set(null);
      const nextRules = buildEffectiveKeybindingRules(nextOverrides, platform);
      const target = targetId !== undefined ? nextRules.find((r) => r.id === targetId) : undefined;
      return { ok: true, conflicts: target?.conflicts ?? [] };
    } catch (error) {
      overrides.set(previous);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: `Failed to save keybindings: ${message}` };
    } finally {
      saving.set(false);
    }
  };

  const setRule = async (
    id: string,
    next: { readonly key: string; readonly when?: KeybindingWhen },
  ): Promise<KeybindingMutationResult> => {
    const def = DEFINITION_BY_ID.get(id);
    if (def === undefined) {
      return { ok: false, reason: `Unknown keybinding "${id}".` };
    }
    const nextWhen = next.when ?? overrides()[id]?.when ?? def.defaultWhen;
    if (next.key.trim() === "") {
      return unassignRule(id, nextWhen);
    }
    const validated = validateShortcut(next.key, { platform, when: nextWhen });
    if (!validated.ok) return validated;

    const nextOverrides: Record<string, KeybindingOverride> = { ...overrides() };
    if (validated.key === def.defaultKey && nextWhen === def.defaultWhen) {
      delete nextOverrides[id];
    } else {
      nextOverrides[id] = { key: validated.key, when: nextWhen };
    }
    return commitOverrides(nextOverrides, id);
  };

  const unassignRule = async (
    id: string,
    whenOverride?: KeybindingWhen,
  ): Promise<KeybindingMutationResult> => {
    const def = DEFINITION_BY_ID.get(id);
    if (def === undefined) {
      return { ok: false, reason: `Unknown keybinding "${id}".` };
    }
    const nextWhen = whenOverride ?? overrides()[id]?.when ?? def.defaultWhen;
    const nextOverrides: Record<string, KeybindingOverride> = { ...overrides() };
    nextOverrides[id] = { key: "", when: nextWhen };
    return commitOverrides(nextOverrides, id);
  };

  const resetRule = async (id: string): Promise<KeybindingMutationResult> => {
    const def = DEFINITION_BY_ID.get(id);
    if (def === undefined) {
      return { ok: false, reason: `Unknown keybinding "${id}".` };
    }
    const nextOverrides: Record<string, KeybindingOverride> = { ...overrides() };
    delete nextOverrides[id];
    return commitOverrides(nextOverrides, id);
  };

  const resetAll = async (): Promise<KeybindingMutationResult> => {
    return commitOverrides({});
  };

  const dismissWarning = () => {
    warning.set(null);
  };

  const beginRecording = (): (() => void) => {
    recordingCount.update((count) => count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      recordingCount.update((count) => Math.max(0, count - 1));
    };
  };

  const subscribeStorageChanges = (): (() => void) => {
    if (typeof storage.onChange !== "function") return () => undefined;
    return storage.onChange((key, value) => {
      if (key === null || key === undefined) {
        mutationVersion += 1;
        applyRaw(null);
        return;
      }
      if (key === KEYBINDINGS_STORAGE_KEY) {
        mutationVersion += 1;
        applyRaw(value);
      }
    });
  };

  return {
    overrides,
    rules,
    loaded,
    warning,
    saving,
    hasCustomizations,
    isRecording,
    hydrate,
    setRule,
    unassignRule,
    resetRule,
    resetAll,
    dismissWarning,
    beginRecording,
    subscribeStorageChanges,
  };
}

export const keybindingsStore: KeybindingsStore = createKeybindingsStore();
