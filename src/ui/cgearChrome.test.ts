import { describe, expect, test } from "nsh/test";

import {
  hasNativeWindowControls,
  resolveCGearFrameStyles,
  resolveCGearTopRowPadding,
  windowChamferClipPath,
} from "./CGearChrome";
import { CGEAR_CHROME, chamferClipPath } from "./cgearTheme";

const WEB_TITLE_BAR = { height: 0, left: 0, right: 0 };
const MACOS_TITLE_BAR = { height: 38, left: 78, right: 0 };
const WINDOWS_TITLE_BAR = { height: 36, left: 0, right: 120 };

describe("windowChamferClipPath", () => {
  test("returns 6-point top-left + bottom-right 45-degree chamfer for web/frameless windows", () => {
    expect(hasNativeWindowControls(WEB_TITLE_BAR)).toBe(false);
    expect(windowChamferClipPath(28, WEB_TITLE_BAR)).toBe(chamferClipPath(28));
    expect(windowChamferClipPath(28, WEB_TITLE_BAR)).toBe(
      "polygon(28px 0, 100% 0, 100% calc(100% - 28px), calc(100% - 28px) 100%, 0 100%, 0 28px)",
    );
  });

  test("returns none when native desktop window controls occupy either side of the title bar", () => {
    expect(hasNativeWindowControls(MACOS_TITLE_BAR)).toBe(true);
    expect(hasNativeWindowControls(WINDOWS_TITLE_BAR)).toBe(true);
    expect(windowChamferClipPath(28, MACOS_TITLE_BAR)).toBe("none");
    expect(windowChamferClipPath(28, WINDOWS_TITLE_BAR)).toBe("none");
  });
});

describe("resolveCGearFrameStyles", () => {
  test("web/frameless applies 6px bezel and 1px open-notch border on all 4 sides with gradient and clipPath", () => {
    const palette = CGEAR_CHROME.dark;
    const styles = resolveCGearFrameStyles(true, WEB_TITLE_BAR, palette);

    expect(styles.outer).toEqual({
      backgroundColor: palette.bezel,
      padding: 6,
    });
    expect("paddingTop" in styles.outer).toBe(false);
    expect(styles.border).toEqual({
      padding: 1,
      backgroundImage: `linear-gradient(160deg, ${palette.edgeLight}, ${palette.edgeBlue} 40%, ${palette.edgeLight} 75%, ${palette.edgeBlue})`,
      clipPath: chamferClipPath(28),
    });
    expect("paddingTop" in styles.border).toBe(false);
  });

  test("macOS native window renders flush with zero bezel, no border, and no clipPath", () => {
    const styles = resolveCGearFrameStyles(true, MACOS_TITLE_BAR, CGEAR_CHROME.dark);

    expect(styles.outer).toEqual({
      backgroundColor: "transparent",
      padding: 0,
    });
    expect(styles.border).toEqual({
      padding: 0,
      backgroundImage: undefined,
      clipPath: "none",
    });
  });

  test("Clean theme renders flush even on web/frameless windows", () => {
    const styles = resolveCGearFrameStyles(false, WEB_TITLE_BAR, CGEAR_CHROME.dark);

    expect(styles.outer).toEqual({
      backgroundColor: "transparent",
      padding: 0,
    });
    expect(styles.border).toEqual({
      padding: 0,
      backgroundImage: undefined,
      clipPath: "none",
    });
  });
});

describe("resolveCGearTopRowPadding", () => {
  test("clears top-left chamfer on web/frameless with crisp 90-degree top-right", () => {
    expect(resolveCGearTopRowPadding(WEB_TITLE_BAR)).toEqual({
      paddingLeft: 36,
      paddingRight: 16,
    });
  });

  test("aligns tightly next to macOS traffic lights and right-side native controls", () => {
    expect(resolveCGearTopRowPadding(MACOS_TITLE_BAR)).toEqual({
      paddingLeft: 86,
      paddingRight: 16,
    });
    expect(resolveCGearTopRowPadding(WINDOWS_TITLE_BAR)).toEqual({
      paddingLeft: 36,
      paddingRight: 128,
    });
  });
});
