import { describe, expect, test } from "nsh/test";

import { windowChamferClipPath } from "./CGearChrome";
import { chamferClipPath } from "./cgearTheme";

describe("windowChamferClipPath", () => {
  test("matches top-left + bottom-right 45-degree chamfer when no left titlebar controls sit in the corner", () => {
    expect(windowChamferClipPath(30, { left: 0, right: 0, height: 36 })).toBe(chamferClipPath(30));
    expect(windowChamferClipPath(30, { left: 0, right: 120, height: 36 })).toBe(
      "polygon(30px 0, 100% 0, 100% calc(100% - 30px), calc(100% - 30px) 100%, 0 100%, 0 30px)",
    );
  });

  test("keeps top-left square for macOS traffic-light clearance while keeping bottom-right cut and top-right/bottom-left crisp 90 degrees", () => {
    expect(windowChamferClipPath(30, { left: 78, right: 0, height: 36 })).toBe(
      "polygon(0 0, 100% 0, 100% calc(100% - 30px), calc(100% - 30px) 100%, 0 100%)",
    );
  });
});
