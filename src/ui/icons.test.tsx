import { describe, expect, open, test } from "nsh/test";
import {
  DEFAULT_ICON_SIZE_PX,
  ICONS,
  normalizeIconClass,
  resolveEffectiveIconHover,
  resolveIconSizePx,
  type IconName,
} from "./icons";

describe("kubai icons migration", () => {
  test("maps 117 icons to Kubai and keeps only python and node as SVG fallbacks", () => {
    const entries = Object.entries(ICONS) as Array<[IconName, (typeof ICONS)[IconName]]>;
    const kubaiEntries = entries.filter(([, entry]) => entry.kind === "kubai");
    const svgEntries = entries.filter(([, entry]) => entry.kind === "svg");

    expect(entries.length).toBe(119);
    expect(kubaiEntries.length).toBe(117);
    expect(svgEntries.map(([name]) => name).sort()).toEqual(["node", "python"]);

    for (const [, entry] of kubaiEntries) {
      expect(entry.kind).toBe("kubai");
      if (entry.kind === "kubai") {
        expect(entry.icon.length).toBeGreaterThan(20);
      }
    }
    for (const [, entry] of svgEntries) {
      expect(entry.kind).toBe("svg");
      if (entry.kind === "svg") {
        expect(entry.src.startsWith("data:image/svg+xml,")).toBe(true);
      }
    }
  });

  test("normalizeIconClass converts tint utilities and variants to text utilities", () => {
    expect(normalizeIconClass("size-3.5 shrink-0 tint-muted-foreground")).toBe(
      "size-3.5 shrink-0 text-muted-foreground",
    );
    expect(normalizeIconClass("size-3.5 tint-red-600 dark:tint-red-400")).toBe(
      "size-3.5 text-red-600 dark:text-red-400",
    );
    expect(normalizeIconClass("size-3 tint-muted-foreground/60 hover:tint-foreground")).toBe(
      "size-3 text-muted-foreground/60 hover:text-foreground",
    );
    expect(normalizeIconClass("size-4 text-amber-500 dark:text-amber-400")).toBe(
      "size-4 text-amber-500 dark:text-amber-400",
    );
  });

  test("resolveIconSizePx parses scale and arbitrary pixel sizes", () => {
    expect(resolveIconSizePx("size-2.5 shrink-0")).toBe(10);
    expect(resolveIconSizePx("size-3 shrink-0")).toBe(12);
    expect(resolveIconSizePx("size-3.5 shrink-0")).toBe(14);
    expect(resolveIconSizePx("size-4 shrink-0")).toBe(16);
    expect(resolveIconSizePx("size-5 shrink-0")).toBe(20);
    expect(resolveIconSizePx("size-6 shrink-0")).toBe(24);
    expect(resolveIconSizePx("size-8 shrink-0")).toBe(32);
    expect(resolveIconSizePx("size-[18px] shrink-0")).toBe(18);
    expect(resolveIconSizePx("tint-foreground md:size-6")).toBe(DEFAULT_ICON_SIZE_PX);
  });

  test("resolveEffectiveIconHover enforces motion > explicit hover > inherited scope", () => {
    expect(resolveEffectiveIconHover(undefined, undefined, false)).toBe(false);
    expect(resolveEffectiveIconHover(undefined, undefined, true)).toBe(true);
    expect(resolveEffectiveIconHover(false, undefined, true)).toBe(false);
    expect(resolveEffectiveIconHover(true, undefined, false)).toBe(true);
    expect(resolveEffectiveIconHover(undefined, "spin", true)).toBe(false);
    expect(resolveEffectiveIconHover(true, "spin", true)).toBe(false);
  });

  test("propagates hover scope across UiButton, HoverDropdownMenuTrigger, and HoverView", async () => {
    const app = await open("./icons.fixture.tsx", {
      platform: "linux",
      width: 800,
      height: 500,
    });
    try {
      await app.waitFor("id:icons-fixture-root");
      expect(app.texts("id:probe-outside")[0]).toBe("false");
      expect(app.texts("id:probe-uibutton-state")[0]).toBe("false");
      expect(app.texts("id:probe-scope-default")[0]).toBe("false");
      expect(app.texts("id:probe-scope-false")[0]).toBe("false");
      expect(app.texts("id:probe-scope-true")[0]).toBe("true");
      expect(app.texts("id:probe-scope-motion")[0]).toBe("false");

      await app.press("id:fixture-toggle-scope");
      await app.waitUntil(() => app.texts("id:probe-scope-default")[0] === "true");
      expect(app.texts("id:probe-scope-false")[0]).toBe("false");
      expect(app.texts("id:probe-scope-true")[0]).toBe("true");
      expect(app.texts("id:probe-scope-motion")[0]).toBe("false");
      await app.press("id:fixture-toggle-scope");
      await app.waitUntil(() => app.texts("id:probe-scope-default")[0] === "false");

      await app.hover("id:probe-uibutton");
      await app.waitUntil(() => app.texts("id:probe-uibutton-state")[0] === "true");
      expect(app.texts("id:probe-uibutton-explicit-false")[0]).toBe("false");
      expect(app.texts("id:probe-uibutton-motion")[0]).toBe("false");
      await app.hover("id:fixture-away");
      await app.waitUntil(() => app.texts("id:probe-uibutton-state")[0] === "false");

      await app.hover("id:probe-uibutton-disabled");
      await app.wait(50);
      expect(app.texts("id:probe-uibutton-disabled-state")[0]).toBe("false");

      await app.hover("id:probe-uibutton-busy");
      await app.wait(50);
      expect(app.texts("id:probe-uibutton-busy-state")[0]).toBe("false");

      await app.hover("id:probe-uibutton-leading");
      await app.waitUntil(
        () =>
          app.texts("id:probe-uibutton-leading-state")[0] === "true" &&
          app.texts("id:probe-uibutton-child-state")[0] === "true",
      );
      await app.hover("id:fixture-away");
      await app.waitUntil(
        () =>
          app.texts("id:probe-uibutton-leading-state")[0] === "false" &&
          app.texts("id:probe-uibutton-child-state")[0] === "false",
      );

      await app.hover("id:probe-dropdown-trigger");
      await app.waitUntil(() => app.texts("id:probe-dropdown-state")[0] === "true");
      await app.hover("id:fixture-away");
      await app.waitUntil(() => app.texts("id:probe-dropdown-state")[0] === "false");

      await app.hover("id:probe-hoverview");
      await app.waitUntil(() => app.texts("id:probe-hoverview-state")[0] === "true");
      await app.hover("id:fixture-away");
      await app.waitUntil(() => app.texts("id:probe-hoverview-state")[0] === "false");

      await app.hover("id:probe-hoverbasebutton");
      await app.waitUntil(() => app.texts("id:probe-hoverbasebutton-state")[0] === "true");
      await app.hover("id:fixture-away");
      await app.waitUntil(() => app.texts("id:probe-hoverbasebutton-state")[0] === "false");

      await app.hover("id:probe-hoverbasebutton-disabled");
      await app.wait(50);
      expect(app.texts("id:probe-hoverbasebutton-disabled-state")[0]).toBe("false");
    } finally {
      app.dispose();
    }
  });

  test("renders Kubai icons, fallbacks, motion, dynamic switching, and UiIconButton presses", async () => {
    const app = await open("./icons.fixture.tsx", {
      platform: "linux",
      width: 640,
      height: 400,
    });
    try {
      await app.waitFor("id:icons-fixture-root");
      expect(app.texts("id:fixture-press-count")[0]).toBe("0");

      await app.press("id:fixture-delete-button");
      await app.waitUntil(() => app.texts("id:fixture-press-count")[0] === "1");

      await app.press("id:fixture-toggle-rotate");
      await app.press("id:fixture-swap-icon");
      await app.waitUntil(() => app.texts("id:fixture-dynamic-icon")[0] === "python");
      await app.press("id:fixture-swap-icon");
      await app.waitUntil(() => app.texts("id:fixture-dynamic-icon")[0] === "cargo");
    } finally {
      app.dispose();
    }
  });
});
