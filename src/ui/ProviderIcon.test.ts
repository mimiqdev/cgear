import { describe, expect, test } from "nsh/test";

import { ICONS, stripTintClasses } from "./icons";
import {
  providerIconName,
  resolveProviderIconKind,
  type ProviderIconKind,
} from "./ProviderIcon";
import { CLAUDE_LOGO_COLOR } from "./providerLogos";

describe("ProviderIcon mapping and brand assets", () => {
  test("resolves Codex and OpenAI aliases case-insensitively and strips instance suffixes", () => {
    expect(resolveProviderIconKind("codex")).toBe("codex");
    expect(resolveProviderIconKind("Codex")).toBe("codex");
    expect(resolveProviderIconKind("codex:work")).toBe("codex");
    expect(resolveProviderIconKind("openai")).toBe("codex");
    expect(resolveProviderIconKind("openai:default")).toBe("codex");
  });

  test("resolves Claude driver aliases", () => {
    expect(resolveProviderIconKind("claude")).toBe("claude");
    expect(resolveProviderIconKind("claude-code")).toBe("claude");
    expect(resolveProviderIconKind("claude_code")).toBe("claude");
    expect(resolveProviderIconKind("claudeAgent")).toBe("claude");
    expect(resolveProviderIconKind("claude-agent:personal")).toBe("claude");
    expect(resolveProviderIconKind("claude_agent")).toBe("claude");
  });

  test("resolves Antigravity, agy, and gemini aliases", () => {
    expect(resolveProviderIconKind("antigravity")).toBe("antigravity");
    expect(resolveProviderIconKind("Antigravity:prod")).toBe("antigravity");
    expect(resolveProviderIconKind("agy")).toBe("antigravity");
    expect(resolveProviderIconKind("gemini")).toBe("antigravity");
  });

  test("resolves Pi and falls back to unknown for empty or unrecognized values", () => {
    expect(resolveProviderIconKind("pi")).toBe("pi");
    expect(resolveProviderIconKind(" PI:local ")).toBe("pi");
    expect(resolveProviderIconKind("pixel")).toBe("unknown");
    expect(resolveProviderIconKind("custom-agent")).toBe("unknown");
    expect(resolveProviderIconKind("")).toBe("unknown");
    expect(resolveProviderIconKind("   ")).toBe("unknown");
    expect(resolveProviderIconKind(null)).toBe("unknown");
    expect(resolveProviderIconKind(undefined)).toBe("unknown");
  });

  test("maps every provider icon kind to a valid ICONS entry with correct color preservation", () => {
    const kinds: readonly ProviderIconKind[] = [
      "codex",
      "claude",
      "antigravity",
      "pi",
      "unknown",
    ];
    for (const kind of kinds) {
      const iconName = providerIconName(kind);
      expect(ICONS[iconName]).toBeDefined();
    }

    const expectSvg = (entry: (typeof ICONS)[keyof typeof ICONS]) => {
      expect(entry.kind).toBe("svg");
      if (entry.kind !== "svg") {
        throw new Error(`Expected svg icon entry, got ${entry.kind}`);
      }
      return entry;
    };

    const codex = expectSvg(ICONS.providerCodex);
    expect(codex.preserveColor).toBeUndefined();
    expect(codex.src.startsWith("data:image/svg+xml,")).toBe(true);

    const pi = expectSvg(ICONS.providerPi);
    expect(pi.preserveColor).toBeUndefined();
    expect(pi.src.startsWith("data:image/svg+xml,")).toBe(true);

    const claude = expectSvg(ICONS.providerClaude);
    expect(claude.preserveColor).toBe(true);
    expect(decodeURIComponent(claude.src)).toContain(CLAUDE_LOGO_COLOR);

    const antigravity = expectSvg(ICONS.providerAntigravity);
    expect(antigravity.preserveColor).toBe(true);
    expect(antigravity.src.startsWith("data:image/png;base64,")).toBe(true);

    expect(providerIconName("unknown")).toBe("bot");
    expect(ICONS.bot.kind).toBe("kubai");
  });

  test("stripTintClasses removes tint utilities including variant prefixes", () => {
    expect(
      stripTintClasses("size-3.5 shrink-0 tint-foreground dark:tint-muted-foreground hover:tint-primary"),
    ).toBe("size-3.5 shrink-0");
    expect(stripTintClasses("size-4 tint-muted-foreground")).toBe("size-4");
    expect(stripTintClasses("size-3 shrink-0")).toBe("size-3 shrink-0");
  });
});
