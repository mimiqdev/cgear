import { describe, expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

function frameOf(app: App, testID: string) {
  const pending = [...app.layoutTree()];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.testID === testID) return node.frame;
    pending.push(...node.children);
  }
  throw new Error(`${testID} is not on screen`);
}

describe("keyboardInset headless layout", () => {
  test("lifts composer above the software keyboard, hides bottom HUD bar while typing, and restores on dismiss", async () => {
    const app = await open("./keyboardInset.fixture.tsx", {
      platform: "ios",
      width: 1024,
      height: 768,
    });
    try {
      await app.waitFor("id:fixture-composer");
      await app.waitFor("id:fixture-hud-bar");

      const initialComposer = frameOf(app, "fixture-composer");
      const initialTimeline = frameOf(app, "fixture-timeline");
      const initialHud = frameOf(app, "fixture-hud-bar");
      const initialComposerBottom = initialComposer.y + initialComposer.height;

      expect(initialHud.y + initialHud.height).toBe(768);
      expect(initialComposerBottom).toBe(768 - 42);
      expect(initialComposer.height).toBe(96);

      await app.setKeyboardHeight(320);

      expect(app.count("id:fixture-hud-bar")).toBe(0);
      const liftedComposer = frameOf(app, "fixture-composer");
      const liftedTimeline = frameOf(app, "fixture-timeline");
      const liftedComposerBottom = liftedComposer.y + liftedComposer.height;

      expect(liftedComposerBottom <= 768 - 320).toBe(true);
      expect(liftedComposerBottom).toBe(448);
      expect(liftedComposer.height).toBe(96);
      expect(liftedTimeline.height > 0).toBe(true);
      expect(liftedTimeline.height < initialTimeline.height).toBe(true);

      await app.setKeyboardHeight(700);
      const clampedComposer = frameOf(app, "fixture-composer");
      const clampedTimeline = frameOf(app, "fixture-timeline");
      expect(clampedComposer.y + clampedComposer.height).toBe(160);
      expect(clampedComposer.height).toBe(96);
      expect(clampedTimeline.height).toBe(24);

      await app.setKeyboardHeight(0);

      await app.waitFor("id:fixture-hud-bar");
      const restoredComposer = frameOf(app, "fixture-composer");
      const restoredTimeline = frameOf(app, "fixture-timeline");
      expect(restoredComposer.y + restoredComposer.height).toBe(initialComposerBottom);
      expect(restoredComposer.height).toBe(96);
      expect(restoredTimeline.height).toBe(initialTimeline.height);
    } finally {
      app.dispose();
    }
  });
});
