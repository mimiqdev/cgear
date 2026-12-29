import { describe, expect, open, test } from "nsh/test";

import { THREAD_DETAILS_CARD_CLEARANCE } from "./threadDetailsLayout";

describe("Thread details inline card layout", () => {
  for (const width of [1440, 1512, 1600, 1800]) {
    test(`timeline scroll container ends clear of inline Thread details card at ${width}px viewport`, async () => {
      const app = await open("./attentionNotice.fixture.tsx", {
        platform: "linux",
        width,
        height: 900,
      });
      try {
        await app.waitFor("id:toggle-inspector");
        await app.press("id:toggle-inspector");
        await app.waitFor("id:thread-details-inline-card");
        await app.waitFor("id:timeline-scroll");
        await app.wait(100);
        const timeline = app.layout("id:timeline-scroll");
        const card = app.layout("id:thread-details-inline-card");
        expect(timeline).not.toBeNull();
        expect(card).not.toBeNull();
        expect(timeline!.x + timeline!.width).toBeLessThanOrEqual(
          card!.x - THREAD_DETAILS_CARD_CLEARANCE + 1,
        );
      } finally {
        app.dispose();
      }
    });
  }
});
