import { describe, expect, open, test } from "nsh/test";

const CASES = [
  { id: "cit-example", innerSelector: "id:assistant-citation-embed-comment" },
  { id: "cit-bangs", innerSelector: "id:assistant-citation-embed-comment" },
  { id: "cit-followup", innerSelector: "id:timeline-citation-embed-cit-followup-0" },
  { id: "plain-example", innerSelector: null },
  { id: "plain-bangs", innerSelector: null },
  { id: "plain-ascii", innerSelector: null },
  { id: "short-ok", innerSelector: null },
] as const;

function expectAtMost(actual: number, limit: number, label: string) {
  expect({ label, ok: actual <= limit, actual, limit }).toEqual({
    label,
    ok: true,
    actual,
    limit,
  });
}

describe("Timeline UserMessageRow bubble layout (#335)", () => {
  for (const width of [780, 390] as const) {
    test(`prevents user message bubble overflow into MessageFooter and next item at ${width}px`, async () => {
      const app = await open("./userMessageBubble.fixture.tsx", {
        platform: "linux",
        width,
        height: 2200,
      });
      try {
        await app.waitFor("id:timeline-user-message-cit-example");
        for (const theme of ["cgear", "clean"] as const) {
          await app.press(`id:theme-${theme}`);
          await app.wait(25);
          for (const c of CASES) {
            const msgBox = app.layout(`id:timeline-user-message-${c.id}`);
            const bubbleBox = app.layout(`id:timeline-user-bubble-${c.id}`);
            const quoteBox = app.layout(`id:quote-user-${c.id}`);
            const nextBox = app.layout(`text:NEXT_${c.id}`);
            if (!msgBox || !bubbleBox || !quoteBox || !nextBox) {
              throw new Error(
                `${theme}@${width} ${c.id}: missing layout bounds (${JSON.stringify({
                  msgBox: Boolean(msgBox),
                  bubbleBox: Boolean(bubbleBox),
                  quoteBox: Boolean(quoteBox),
                  nextBox: Boolean(nextBox),
                })})`,
              );
            }

            // Bubble bottom must never overlap MessageFooter top.
            expectAtMost(
              bubbleBox.y + bubbleBox.height,
              quoteBox.y + 1,
              `${theme}@${width} ${c.id}: bubble bottom <= footer top`,
            );

            // Inner citation/comment must also stay above MessageFooter.
            if (c.innerSelector !== null) {
              const innerBox = app.layout(`id:timeline-user-message-${c.id} >> ${c.innerSelector}`);
              if (!innerBox) {
                throw new Error(`${theme}@${width} ${c.id}: missing inner bounds`);
              }
              expectAtMost(
                innerBox.y + innerBox.height,
                quoteBox.y + 1,
                `${theme}@${width} ${c.id}: bubble inner bottom <= footer top`,
              );
            }

            // User message footer must stay inside the row, and row bottom must not overlap next item.
            expectAtMost(
              quoteBox.y + quoteBox.height,
              msgBox.y + msgBox.height + 1,
              `${theme}@${width} ${c.id}: footer bottom <= user message bottom`,
            );
            expectAtMost(
              msgBox.y + msgBox.height,
              nextBox.y + 1,
              `${theme}@${width} ${c.id}: user message bottom <= next item top`,
            );

            // Short "ok" message stays compact (well under 80% of lane width).
            if (c.id === "short-ok") {
              expectAtMost(
                bubbleBox.width,
                100,
                `${theme}@${width} short-ok stays compact`,
              );
            }

            // Long unbreakable messages must wrap within 80% of lane width.
            if (c.id === "plain-bangs" || c.id === "plain-ascii") {
              expectAtMost(
                bubbleBox.width,
                Math.ceil((Math.min(width, 736) - 40) * 0.8) + 1,
                `${theme}@${width} ${c.id}: bubble respects max-w-[80%]`,
              );
              expect(msgBox.height).toBeGreaterThan(100);
            }
          }
        }
      } finally {
        app.dispose();
      }
    });
  }
});
