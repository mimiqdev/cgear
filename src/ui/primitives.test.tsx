import { describe, expect, open, test } from "nsh/test";
import type { LayoutTreeNode } from "nsh/test";

import {
  BUTTON_HEIGHT_BY_SIZE,
  CHAMFER_PX_BY_SIZE,
  DANGER_ACTION_BUTTON_CLASS,
  GHOST_TOOLBAR_BUTTON_CLASS,
  PRIMARY_ACTION_BUTTON_CLASS,
  SUCCESS_ACTION_BUTTON_CLASS,
  isChamferedButtonVariant,
  resolveChamferFillPalette,
  resolveUiButtonTextColorClass,
  diagonalChamferPoints,
  diagonalChamferSvgUri,
} from "./primitives";

function findNodeByTestID(nodes: readonly LayoutTreeNode[], testID: string): LayoutTreeNode | null {
  for (const node of nodes) {
    if (node.testID === testID) return node;
    const found = findNodeByTestID(node.children, testID);
    if (found) return found;
  }
  return null;
}

function hasImageChild(node: LayoutTreeNode | null): boolean {
  if (!node) return false;
  return node.children.some((child) => child.type === "image");
}

describe("chamfered soft-fill button primitives", () => {
  test("computes exact top-left + bottom-right 45-degree chamfer polygon points", () => {
    expect(diagonalChamferPoints(100, 28, 6)).toBe("6,0 100,0 100,22 94,28 0,28 0,6");
    expect(diagonalChamferPoints(80, 24, 5)).toBe("5,0 80,0 80,19 75,24 0,24 0,5");
    // Clamps chamfer inset so tiny boxes never self-intersect.
    expect(diagonalChamferPoints(10, 8, 12)).toBe("4,0 10,0 10,4 6,8 0,8 0,4");
    expect(diagonalChamferPoints(0, 0, 6)).toBe("0.5,0 1,0 1,0.5 0.5,1 0,1 0,0.5");
  });

  test("generates SVG data URIs using measured dimensions or size fallbacks", () => {
    const measured = diagonalChamferSvgUri({
      fill: "rgba(16, 185, 129, 0.16)",
      width: 120,
      height: 24,
      chamferPx: 5,
    });
    expect(measured.startsWith("data:image/svg+xml,")).toBe(true);
    const decoded = decodeURIComponent(measured.slice("data:image/svg+xml,".length));
    expect(decoded).toContain("viewBox='0 0 120 24'");
    expect(decoded).toContain("preserveAspectRatio='none'");
    expect(decoded).toContain("points='5,0 120,0 120,19 115,24 0,24 0,5'");
    expect(decoded).toContain("fill='rgba(16, 185, 129, 0.16)'");

    const fallback = diagonalChamferSvgUri({
      fill: "rgba(56, 189, 248, 0.16)",
      width: null,
      height: null,
      chamferPx: CHAMFER_PX_BY_SIZE.md,
      fallbackHeight: BUTTON_HEIGHT_BY_SIZE.md,
    });
    const decodedFallback = decodeURIComponent(fallback.slice("data:image/svg+xml,".length));
    expect(decodedFallback).toContain("viewBox='0 0 96 32'");
    expect(decodedFallback).toContain("points='7,0 96,0 96,25 89,32 0,32 0,7'");
  });

  test("defines chamfered variants and balanced light/dark soft-fill palettes", () => {
    expect(isChamferedButtonVariant("primary")).toBe(true);
    expect(isChamferedButtonVariant("success")).toBe(true);
    expect(isChamferedButtonVariant("danger")).toBe(true);
    expect(isChamferedButtonVariant("secondary")).toBe(true);
    expect(isChamferedButtonVariant(undefined)).toBe(true);
    expect(isChamferedButtonVariant("ghost")).toBe(false);
    expect(isChamferedButtonVariant("ghost", false)).toBe(false);
    expect(isChamferedButtonVariant("ghost", true)).toBe(true);

    for (const scheme of ["dark", "light"] as const) {
      for (const variant of ["primary", "success", "danger", "secondary"] as const) {
        const palette = resolveChamferFillPalette(variant, scheme);
        expect(palette.rest).toMatch(/^rgba\(/);
        expect(palette.hover).toMatch(/^rgba\(/);
        expect(palette.disabled).toMatch(/^rgba\(/);
        expect(palette.rest).not.toBe(palette.hover);
      }
    }

    expect(resolveChamferFillPalette("secondary", "dark")).toEqual({
      rest: "rgba(148, 163, 184, 0.14)",
      hover: "rgba(148, 163, 184, 0.22)",
      disabled: "rgba(161, 161, 170, 0.10)",
    });
    expect(resolveChamferFillPalette("secondary", "light")).toEqual({
      rest: "rgba(15, 23, 42, 0.07)",
      hover: "rgba(15, 23, 42, 0.13)",
      disabled: "rgba(113, 113, 122, 0.08)",
    });

    expect(resolveUiButtonTextColorClass("primary", false, false)).toContain("text-sky-700");
    expect(resolveUiButtonTextColorClass("primary", false, false)).toContain("dark:text-sky-300");
    expect(resolveUiButtonTextColorClass("success", false, false)).toContain("text-emerald-700");
    expect(resolveUiButtonTextColorClass("danger", false, false)).toContain("text-red-700");
    expect(resolveUiButtonTextColorClass("secondary", false, false)).toBe("text-foreground");
    expect(resolveUiButtonTextColorClass(undefined, false, false)).toBe("text-foreground");
    expect(resolveUiButtonTextColorClass("ghost", false, false)).toBe(
      "text-muted-foreground group-hover:text-foreground",
    );
    expect(resolveUiButtonTextColorClass("ghost", false, true)).toBe("text-foreground");
    expect(resolveUiButtonTextColorClass("primary", true, false)).toBe("text-muted-foreground");
    expect(resolveUiButtonTextColorClass("success", true, false)).toBe("text-muted-foreground");
    expect(resolveUiButtonTextColorClass("danger", true, false)).toBe("text-muted-foreground");
    expect(resolveUiButtonTextColorClass("secondary", true, false)).toBe("text-muted-foreground");
    expect(resolveUiButtonTextColorClass(undefined, true, false)).toBe("text-muted-foreground");
    expect(resolveUiButtonTextColorClass("ghost", true, true)).toBe("text-muted-foreground");
    expect(resolveUiButtonTextColorClass("ghost", true, false)).toBe("text-muted-foreground");
  });

  test("shared button classes are borderless and avoid pill corners or left accent bars", () => {
    for (const cls of [
      PRIMARY_ACTION_BUTTON_CLASS,
      SUCCESS_ACTION_BUTTON_CLASS,
      DANGER_ACTION_BUTTON_CLASS,
      GHOST_TOOLBAR_BUTTON_CLASS,
    ]) {
      expect(cls).not.toContain("rounded-full");
      expect(cls).not.toContain("border-l-");
      expect(cls).toContain("border-0");
      expect(cls).toContain("border-transparent");
    }
  });

  test("renders all UiButton variants, handles presses, gates disabled/busy, propagates hover, and switches color schemes", async () => {
    const app = await open("./primitives.fixture.tsx", {
      platform: "linux",
      width: 720,
      height: 320,
      colorScheme: "dark",
    });
    try {
      await app.waitFor("id:primitives-fixture-root");
      expect(app.texts("id:btn-primary").join(" ")).toContain("Save");
      expect(app.texts("id:btn-success")).toContain("Squash & merge");
      expect(app.texts("id:btn-danger")).toContain("Revoke");
      expect(app.texts("id:btn-secondary")).toContain("Cancel");
      expect(app.texts("id:btn-default")).toContain("Default");
      expect(app.texts("id:btn-ghost")).toContain("Pause");
      expect(app.texts("id:btn-ghost-selected")).toContain("Active Ghost");
      expect(app.texts("id:btn-scheme")[0]).toBe("dark");

      const tree = app.layoutTree();
      for (const chamferedId of [
        "btn-primary",
        "btn-success",
        "btn-danger",
        "btn-secondary",
        "btn-default",
        "btn-ghost-selected",
        "btn-secondary-disabled",
      ]) {
        const node = findNodeByTestID(tree, chamferedId);
        expect(node).not.toBeNull();
        expect(hasImageChild(node)).toBe(true);
        const style = app.viewStyle(`id:${chamferedId}`);
        expect(style?.cornerRadii ?? null).toBeNull();
        expect(style?.backgroundColor ?? null).toBeNull();
      }

      const ghostNode = findNodeByTestID(tree, "btn-ghost");
      expect(ghostNode).not.toBeNull();
      expect(hasImageChild(ghostNode)).toBe(false);
      expect(app.viewStyle("id:btn-ghost")?.backgroundColor ?? null).toBeNull();
      expect(app.viewStyle("id:btn-ghost")?.cornerRadii).toEqual([2, 2, 2, 2]);

      await app.hover("id:btn-primary");
      await app.waitUntil(() => app.texts("id:btn-primary-hover")[0] === "true");
      await app.hover("id:btn-away");
      await app.waitUntil(() => app.texts("id:btn-primary-hover")[0] === "false");

      await app.press("id:btn-primary");
      await app.waitUntil(() => app.texts("id:btn-last-pressed")[0] === "primary");
      await app.press("id:btn-success");
      await app.waitUntil(() => app.texts("id:btn-last-pressed")[0] === "success");
      await app.press("id:btn-danger");
      await app.waitUntil(() => app.texts("id:btn-last-pressed")[0] === "danger");
      await app.press("id:btn-ghost");
      await app.waitUntil(() => app.texts("id:btn-last-pressed")[0] === "ghost");
      expect(app.texts("id:btn-press-count")[0]).toBe("4");

      expect(app.enabled("id:btn-primary-disabled")).toBe(false);
      expect(app.enabled("id:btn-secondary-disabled")).toBe(false);
      expect(app.enabled("id:btn-success-busy")).toBe(false);
      expect(app.texts("id:btn-press-count")[0]).toBe("4");

      await app.press("id:btn-toggle-scheme");
      await app.waitUntil(() => app.texts("id:btn-scheme")[0] === "light");
      expect(app.layout("id:btn-success")).not.toBeNull();

      expect(app.shows("id:primitives-error-banner")).toBe(true);
      await app.press("id:primitives-error-banner-dismiss");
      await app.waitUntil(() => !app.shows("id:primitives-error-banner"));
    } finally {
      app.dispose();
    }
  });
});
