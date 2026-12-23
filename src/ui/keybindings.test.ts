import { expect, test } from "nsh/test";

import {
  buildEffectiveKeybindingRules,
  canonicalizeShortcut,
  createKeybindingsStore,
  filterKeybindingRules,
  findKeybindingConflicts,
  formatShortcutDisplayFallback,
  isImeOrDeadKeyEvent,
  KEYBINDINGS_STORAGE_KEY,
  keybindingFromKeyEvent,
  matchKeybindingEvent,
  orderedRulesForKeymap,
  parseKeybindingsStorage,
  serializeKeybindingsStorage,
  shortcutConflictKey,
  validateShortcut,
  type KeybindingsStorageAdapter,
} from "./keybindings";

function createMemoryStorage(initial?: Record<string, string>) {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  const listeners = new Set<
    (key: string | null | undefined, value: string | null | undefined) => void
  >();
  let failNextWrite: Error | null = null;
  let readGate: Promise<void> | null = null;

  const adapter: KeybindingsStorageAdapter = {
    async getItem(key) {
      if (readGate !== null) await readGate;
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      if (failNextWrite !== null) {
        const err = failNextWrite;
        failNextWrite = null;
        throw err;
      }
      data.set(key, value);
    },
    async removeItem(key) {
      if (failNextWrite !== null) {
        const err = failNextWrite;
        failNextWrite = null;
        throw err;
      }
      data.delete(key);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    adapter,
    data,
    emitChange(key: string | null, value: string | null) {
      for (const listener of listeners) listener(key, value);
    },
    setFailNextWrite(err: Error) {
      failNextWrite = err;
    },
    setReadGate(gate: Promise<void> | null) {
      readGate = gate;
    },
  };
}

test("canonicalizeShortcut normalizes aliases, order, and platform conflict keys", () => {
  expect(canonicalizeShortcut("CmdOrCtrl+Shift+K")).toBe("mod+shift+k");
  expect(canonicalizeShortcut("shift+alt+ctrl+P")).toBe("ctrl+alt+shift+p");
  expect(canonicalizeShortcut("Option+ArrowLeft")).toBe("alt+left");
  expect(canonicalizeShortcut("mod+esc")).toBe("mod+escape");
  expect(canonicalizeShortcut("mod+=")).toBe("mod+plus");
  expect(canonicalizeShortcut("mod++")).toBe("mod+plus");
  expect(canonicalizeShortcut("mod+")).toBeNull();
  expect(canonicalizeShortcut("ctrl+shift")).toBeNull();

  // Conflict key resolves `mod` to `ctrl` on Linux and `meta` on macOS.
  expect(shortcutConflictKey("mod+k", "linux")).toBe("ctrl+k");
  expect(shortcutConflictKey("ctrl+k", "linux")).toBe("ctrl+k");
  expect(shortcutConflictKey("cmd+k", "linux")).toBe("meta+k");
  expect(shortcutConflictKey("mod+k", "MacIntel")).toBe("meta+k");
  expect(shortcutConflictKey("cmd+k", "MacIntel")).toBe("meta+k");
  expect(shortcutConflictKey("ctrl+k", "MacIntel")).toBe("ctrl+k");
});

test("validateShortcut protects Escape, typing keys, and OS reserved shortcuts", () => {
  expect(validateShortcut("mod+k", { platform: "linux" })).toEqual({ ok: true, key: "mod+k" });
  expect(validateShortcut("mod+shift+,", { platform: "linux" })).toEqual({
    ok: true,
    key: "mod+shift+,",
  });
  expect(validateShortcut("f5", { platform: "linux" })).toEqual({ ok: true, key: "f5" });
  expect(validateShortcut("alt+left", { platform: "linux" })).toEqual({
    ok: true,
    key: "alt+left",
  });

  // Bare Escape is protected.
  expect(validateShortcut("escape", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("esc", { platform: "MacIntel" }).ok).toBe(false);

  // Bare printable / editing keys are rejected so typing is never hijacked.
  expect(validateShortcut("k", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("shift+k", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("space", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("enter", { platform: "linux" }).ok).toBe(false);

  // Platform reserved chords are rejected.
  expect(validateShortcut("ctrl+q", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("mod+q", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("alt+f4", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("f11", { platform: "linux" }).ok).toBe(false);
  expect(validateShortcut("mod+q", { platform: "MacIntel" }).ok).toBe(false);
  expect(validateShortcut("cmd+h", { platform: "MacIntel" }).ok).toBe(false);
  expect(validateShortcut("cmd+m", { platform: "MacIntel" }).ok).toBe(false);
  expect(validateShortcut("ctrl+cmd+f", { platform: "MacIntel" }).ok).toBe(false);

  // Non-reserved on opposite platform stays valid.
  expect(validateShortcut("f11", { platform: "MacIntel" })).toEqual({ ok: true, key: "f11" });
});

test("keybindingFromKeyEvent handles NSH KeyEvent, DOM KeyboardEvent, IME, and Escape", () => {
  // NSH KeyEvent shape on Linux.
  expect(
    keybindingFromKeyEvent(
      {
        key: "k",
        code: "KeyK",
        modifiers: { control: true, alt: false, shift: true, platform: false, altGraph: false },
        isComposing: false,
      },
      "linux",
    ),
  ).toEqual({ kind: "shortcut", key: "mod+shift+k" });

  // NSH KeyEvent shape on macOS.
  expect(
    keybindingFromKeyEvent(
      {
        key: "k",
        code: "KeyK",
        modifiers: { control: false, alt: false, shift: false, platform: true, altGraph: false },
        isComposing: false,
      },
      "MacIntel",
    ),
  ).toEqual({ kind: "shortcut", key: "mod+k" });

  // macOS Option+letter glyph normalizes via Key code.
  expect(
    keybindingFromKeyEvent(
      {
        key: "˚",
        code: "KeyK",
        modifiers: { control: false, alt: true, shift: false, platform: true, altGraph: false },
        isComposing: false,
      },
      "MacIntel",
    ),
  ).toEqual({ kind: "shortcut", key: "mod+alt+k" });

  // US shifted bracket normalizes to `[`.
  expect(
    keybindingFromKeyEvent(
      {
        key: "{",
        code: "BracketLeft",
        ctrlKey: true,
        shiftKey: true,
        altKey: false,
        metaKey: false,
      },
      "linux",
    ),
  ).toEqual({ kind: "shortcut", key: "mod+shift+[" });

  // Bare Escape cancels recording; modified Escape is a chord.
  expect(
    keybindingFromKeyEvent(
      {
        key: "Escape",
        code: "Escape",
        modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false },
        isComposing: false,
      },
      "linux",
    ),
  ).toEqual({ kind: "cancel" });

  // IME / dead key / AltGr / modifier-only are safely ignored.
  expect(
    keybindingFromKeyEvent(
      { key: "k", ctrlKey: true, isComposing: true },
      "linux",
    ),
  ).toEqual({ kind: "ignore" });
  expect(
    keybindingFromKeyEvent(
      { key: "k", ctrlKey: true, keyCode: 229 },
      "linux",
    ),
  ).toEqual({ kind: "ignore" });
  expect(
    keybindingFromKeyEvent(
      { key: "Process", ctrlKey: true },
      "linux",
    ),
  ).toEqual({ kind: "ignore" });
  expect(
    keybindingFromKeyEvent(
      { key: "Dead", altKey: true, code: "KeyE" },
      "linux",
    ),
  ).toEqual({ kind: "ignore" });
  expect(
    keybindingFromKeyEvent(
      {
        key: "a",
        modifiers: { control: true, alt: true, shift: false, platform: false, altGraph: true },
      },
      "linux",
    ),
  ).toEqual({ kind: "ignore" });
  expect(
    keybindingFromKeyEvent(
      { key: "Control", ctrlKey: true },
      "linux",
    ),
  ).toEqual({ kind: "ignore" });
  expect(
    isImeOrDeadKeyEvent({ key: "Escape", isComposing: true }, "linux"),
  ).toBe(true);
});

test("conflict detection and match precedence favor custom bindings and respect editing scope", () => {
  const defaults = buildEffectiveKeybindingRules({}, "linux");
  expect(defaults.every((rule) => rule.conflicts.length === 0)).toBe(true);

  // `ctrl+k` collides with default `mod+k` on Linux, but not on macOS.
  expect(
    findKeybindingConflicts(
      defaults,
      { id: "sidebar.toggle", key: "ctrl+k", when: "always" },
      "linux",
    ).map((c) => c.id),
  ).toEqual(["commandPalette.toggle"]);
  expect(
    findKeybindingConflicts(
      defaults,
      { id: "sidebar.toggle", key: "ctrl+k", when: "always" },
      "MacIntel",
    ),
  ).toEqual([]);

  // Custom rule overrides default conflict deterministically.
  const overridden = buildEffectiveKeybindingRules(
    { "sidebar.toggle": { key: "ctrl+k", when: "always" } },
    "linux",
  );
  const sidebarRule = overridden.find((r) => r.id === "sidebar.toggle")!;
  const paletteRule = overridden.find((r) => r.id === "commandPalette.toggle")!;
  expect(sidebarRule.conflicts.map((c) => c.id)).toEqual(["commandPalette.toggle"]);
  expect(paletteRule.conflicts.map((c) => c.id)).toEqual(["sidebar.toggle"]);

  const ordered = orderedRulesForKeymap(overridden);
  expect(ordered.indexOf(paletteRule)).toBeLessThan(ordered.indexOf(sidebarRule));

  const matched = matchKeybindingEvent(
    overridden,
    { key: "k", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false },
    { isEditable: false, platform: "linux" },
  );
  expect(matched?.rule.id).toBe("sidebar.toggle");

  // `notEditing` rule does not fire inside editable areas or during recording.
  expect(
    matchKeybindingEvent(
      defaults,
      { key: "ArrowLeft", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false },
      { isEditable: true, platform: "linux" },
    ),
  ).toBeNull();
  expect(
    matchKeybindingEvent(
      defaults,
      { key: "ArrowLeft", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false },
      { isEditable: false, platform: "linux" },
    )?.rule.id,
  ).toBe("navigation.back.alt");
  expect(
    matchKeybindingEvent(
      defaults,
      { key: "k", ctrlKey: true, repeat: true },
      { isEditable: false, platform: "linux" },
    ),
  ).toBeNull();
  expect(
    matchKeybindingEvent(
      defaults,
      { key: "k", ctrlKey: true },
      { isEditable: false, recording: true, platform: "linux" },
    ),
  ).toBeNull();

  // Editing primary back binding keeps alternate back binding intact.
  const backEdited = buildEffectiveKeybindingRules(
    { "navigation.back": { key: "mod+shift+[", when: "always" } },
    "linux",
  );
  expect(backEdited.find((r) => r.id === "navigation.back")?.key).toBe("mod+shift+[");
  expect(backEdited.find((r) => r.id === "navigation.back.alt")?.key).toBe("alt+left");
});

test("parseKeybindingsStorage tolerates corrupt payloads and drops only invalid entries", () => {
  expect(parseKeybindingsStorage("{not-json", "linux").warning).toContain("JSON");
  expect(parseKeybindingsStorage("[]", "linux").warning).toContain("format");

  const mixed = parseKeybindingsStorage(
    JSON.stringify({
      overrides: {
        "commandPalette.toggle": { key: "mod+shift+p", when: "always" },
        "sidebar.toggle": { key: "ctrl+q", when: "always" },
        "unknown.cmd": { key: "mod+u", when: "always" },
        "settings.toggle": { key: "", when: "always" },
      },
    }),
    "linux",
  );
  expect(mixed.overrides).toEqual({
    "commandPalette.toggle": { key: "mod+shift+p", when: "always" },
    "settings.toggle": { key: "", when: "always" },
  });
  expect(mixed.warning).toContain("sidebar.toggle");
  expect(mixed.warning).toContain("unknown.cmd");

  const serialized = serializeKeybindingsStorage(mixed.overrides);
  expect(parseKeybindingsStorage(serialized, "linux").overrides).toEqual(mixed.overrides);
  expect(formatShortcutDisplayFallback("mod+shift+k", "MacIntel")).toBe("⌘⇧K");
  expect(formatShortcutDisplayFallback("mod+shift+k", "linux")).toBe("Ctrl+Shift+K");
  expect(filterKeybindingRules(buildEffectiveKeybindingRules({}, "linux"), "unassigned", "linux")).toEqual([]);
});

test("createKeybindingsStore persists, rolls back failures, ref-counts recording, and resists stale hydrate", async () => {
  const mem = createMemoryStorage();
  const store = createKeybindingsStore(mem.adapter, { platform: "linux" });

  // Stale hydrate must not overwrite a newer mutation.
  let releaseRead!: () => void;
  mem.data.set(
    KEYBINDINGS_STORAGE_KEY,
    JSON.stringify({ overrides: { "sidebar.toggle": { key: "mod+j", when: "always" } } }),
  );
  mem.setReadGate(
    new Promise<void>((resolve) => {
      releaseRead = resolve;
    }),
  );
  const hydrating = store.hydrate();
  const saved = await store.setRule("commandPalette.toggle", { key: "mod+shift+p" });
  expect(saved.ok).toBe(true);
  releaseRead();
  await hydrating;
  expect(store.rules().find((r) => r.id === "commandPalette.toggle")?.key).toBe("mod+shift+p");
  expect(store.rules().find((r) => r.id === "sidebar.toggle")?.key).toBe("mod+b");

  // Write failure rolls back in-memory state cleanly.
  mem.setFailNextWrite(new Error("disk full"));
  const failed = await store.setRule("sidebar.toggle", { key: "mod+j" });
  expect(failed.ok).toBe(false);
  expect(store.rules().find((r) => r.id === "sidebar.toggle")?.key).toBe("mod+b");

  // Ref-counted recording release is idempotent.
  const rel1 = store.beginRecording();
  const rel2 = store.beginRecording();
  expect(store.isRecording()).toBe(true);
  rel1();
  rel1();
  expect(store.isRecording()).toBe(true);
  rel2();
  expect(store.isRecording()).toBe(false);

  // Cross-window change listener syncs updates and clears.
  const unsub = store.subscribeStorageChanges();
  mem.emitChange(
    KEYBINDINGS_STORAGE_KEY,
    JSON.stringify({ overrides: { "settings.toggle": { key: "mod+;", when: "notEditing" } } }),
  );
  expect(store.rules().find((r) => r.id === "settings.toggle")?.key).toBe("mod+;");
  expect(store.rules().find((r) => r.id === "settings.toggle")?.when).toBe("notEditing");
  mem.emitChange(null, null);
  expect(store.hasCustomizations()).toBe(false);
  unsub();

  // Reset all clears persisted key.
  await store.setRule("sidebar.toggle", { key: "mod+j" });
  expect(mem.data.has(KEYBINDINGS_STORAGE_KEY)).toBe(true);
  await store.resetAll();
  expect(mem.data.has(KEYBINDINGS_STORAGE_KEY)).toBe(false);
});
