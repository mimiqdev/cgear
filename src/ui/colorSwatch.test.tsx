import { describe, expect, open, test } from "nsh/test";

describe("inline color swatch rendering", () => {
  test("renders 12x12 inline swatches in assistant Markdown and user bubbles without breaking layout", async () => {
    const app = await open("./colorSwatch.fixture.tsx", {
      platform: "linux",
      width: 780,
      height: 1200,
    });
    try {
      await app.waitFor("id:color-swatch-d8b4fe");
      const assistantIds = [
        "color-swatch-d8b4fe",
        "color-swatch-11131a",
        "color-swatch-rgb-20-59-199",
        "color-swatch-hsl-220-80-50",
      ] as const;

      const assistantBoxes = assistantIds.map((id) => {
        const box = app.layout(`id:${id}`);
        if (!box) throw new Error(`Missing assistant swatch layout for ${id}`);
        expect({ id, width: box.width, height: box.height }).toEqual({
          id,
          width: 12,
          height: 12,
        });
        return { id, ...box };
      });

      const baseY = assistantBoxes[0]!.y;
      for (const box of assistantBoxes) {
        expect(Math.abs(box.y - baseY)).toBeLessThanOrEqual(4);
      }
      for (let i = 1; i < assistantBoxes.length; i += 1) {
        expect(assistantBoxes[i]!.x).toBeGreaterThan(
          assistantBoxes[i - 1]!.x + assistantBoxes[i - 1]!.width,
        );
      }

      // Bare 6/8-digit hex swatches in assistant Markdown render inline at 12x12.
      for (const id of ["color-swatch-a855f7", "color-swatch-11131a80"] as const) {
        const box = app.layout(`id:${id}`);
        if (!box) throw new Error(`Missing assistant bare hex swatch layout for ${id}`);
        expect({ id, width: box.width, height: box.height }).toEqual({
          id,
          width: 12,
          height: 12,
        });
      }

      // User message bubble swatches render inline at 12x12.
      for (const id of ["color-swatch-2563eb", "color-swatch-ffffff80"] as const) {
        const box = app.layout(`id:timeline-user-bubble-user-colors >> id:${id}`);
        if (!box) throw new Error(`Missing user swatch layout for ${id}`);
        expect({ id, width: box.width, height: box.height }).toEqual({
          id,
          width: 12,
          height: 12,
        });
      }

      // Bare 6/8-digit hex in user bubble renders inline on the same line without breaking flow.
      const bareUserBoxes = ["color-swatch-e4d7f5", "color-swatch-143bc7ff"].map((id) => {
        const box = app.layout(`id:timeline-user-bubble-user-bare-hex >> id:${id}`);
        if (!box) throw new Error(`Missing user bare hex swatch layout for ${id}`);
        expect({ id, width: box.width, height: box.height }).toEqual({
          id,
          width: 12,
          height: 12,
        });
        return box;
      });
      expect(Math.abs(bareUserBoxes[0]!.y - bareUserBoxes[1]!.y)).toBeLessThanOrEqual(4);
      expect(bareUserBoxes[1]!.x).toBeGreaterThan(
        bareUserBoxes[0]!.x + bareUserBoxes[0]!.width,
      );

      // User bubble bottom must stay above MessageFooter and next item.
      for (const [id, nextText] of [
        ["user-colors", "AFTER_USER_COLORS"],
        ["user-bare-hex", "AFTER_USER_BARE_HEX"],
        ["user-long-color", "AFTER_USER_LONG"],
      ] as const) {
        const msgBox = app.layout(`id:timeline-user-message-${id}`);
        const bubbleBox = app.layout(`id:timeline-user-bubble-${id}`);
        const quoteBox = app.layout(`id:quote-user-${id}`);
        const nextBox = app.layout(`text:${nextText}`);
        if (!msgBox || !bubbleBox || !quoteBox || !nextBox) {
          throw new Error(`Missing layout bounds for ${id}`);
        }
        expect(bubbleBox.y + bubbleBox.height).toBeLessThanOrEqual(quoteBox.y + 1);
        expect(msgBox.y + msgBox.height).toBeLessThanOrEqual(nextBox.y + 1);
      }

      // Long unbreakable user message with a color code still respects max-w-[80%].
      const longBubble = app.layout("id:timeline-user-bubble-user-long-color");
      const longSwatch = app.layout("id:timeline-user-bubble-user-long-color >> id:color-swatch-0ea5e9");
      if (!longBubble || !longSwatch) {
        throw new Error("Missing long user color bubble layout");
      }
      expect(longBubble.width).toBeLessThanOrEqual(Math.ceil((Math.min(780, 736) - 40) * 0.8) + 1);
      expect(longBubble.height).toBeGreaterThan(60);

      // Non-color code span, plain #414, bare #fff, and URL fragment must never produce swatches.
      expect(app.layout("id:color-swatch-not-a-color")).toBeNull();
      expect(app.layout("id:color-swatch-414")).toBeNull();
      expect(app.layout("id:color-swatch-fff")).toBeNull();
      expect(app.layout("id:color-swatch-deadbe")).toBeNull();
    } finally {
      app.dispose();
    }
  });
});
