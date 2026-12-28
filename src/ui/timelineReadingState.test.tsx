import { describe, expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

const SCROLL = "id:timeline-scroll";
const GROUP = "id:work-group-wg:a-tool1";
const NOTE = "id:timeline-delegation-toggle-a-note";
const JUMP = "id:timeline-jump-latest";

async function openTimeline(options: { clock?: boolean } = {}): Promise<App> {
  const app = await open("./timelineReadingState.fixture.tsx", {
    platform: "linux",
    width: 900,
    height: 700,
    ...(options.clock === true ? { clock: {} } : {}),
  });
  await app.waitFor(SCROLL);
  await app.wait(400);
  return app;
}

/** Waits past the two restore ticks. */
async function press(app: App, selector: string) {
  await app.press(selector);
  await app.wait(400);
}

const top = (app: App, text: string): number | null => {
  const box = app.layout(`text:${text}`);
  return box === null || box.clipped ? null : box.y;
};

const inViewport = (app: App, selector: string): boolean => {
  const viewport = app.layout(SCROLL)!;
  const box = app.layout(selector);
  return box !== null && box.y >= viewport.y && box.y < viewport.y + viewport.height / 2;
};

/** Scrolls A well up to the tool group, expands it and the notification. */
async function readMidHistory(app: App) {
  for (let i = 0; i < 60 && !inViewport(app, GROUP); i += 1) {
    await app.scroll(SCROLL, -200);
    await app.wait(80);
  }
  await app.press(GROUP);
  await app.press(NOTE);
  await app.wait(200);
  await app.scroll(SCROLL, -115);
  await app.wait(300);
}

/** The first message inside the viewport and where it is. */
function firstShownMessage(app: App): { text: string; y: number } {
  const viewport = app.layout(SCROLL)!;
  let best: { text: string; y: number } | null = null;
  for (let i = 0; i < 40; i += 1) {
    const text = `message a n${i}`;
    const box = app.layout(`text:${text}`);
    if (box === null || box.y < viewport.y || box.y > viewport.y + viewport.height) continue;
    if (best === null || box.y < best.y) best = { text, y: box.y };
  }
  return best!;
}

describe("Timeline reading state", () => {
  test("restores a mid-history position and expansions after A -> B -> A", async () => {
    const app = await openTimeline();
    await readMidHistory(app);
    const before = firstShownMessage(app);
    const groupY = app.layout(GROUP)!.y;
    expect(app.accessibility(GROUP)!.expanded).toBe(true);

    await press(app, "id:open-b");
    expect(top(app, "message b n39")).not.toBeNull();
    await press(app, "id:open-a");

    expect(Math.abs(app.layout(`text:${before.text}`)!.y - before.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(app.layout(GROUP)!.y - groupY)).toBeLessThanOrEqual(2);
    expect(app.accessibility(GROUP)!.expanded).toBe(true);
    expect(app.accessibility(NOTE)!.expanded).toBe(true);
    expect(app.shows(JUMP)).toBe(true);
  });

  test("keeps the position across unmount and offers the jump when content arrived", async () => {
    const app = await openTimeline();
    await readMidHistory(app);
    const before = firstShownMessage(app);

    await press(app, "id:toggle-timeline");
    await press(app, "id:append-a");
    await press(app, "id:toggle-timeline");

    expect(Math.abs(app.layout(`text:${before.text}`)!.y - before.y)).toBeLessThanOrEqual(2);
    expect(app.accessibility(GROUP)!.expanded).toBe(true);
    await press(app, JUMP);
    await app.waitUntil(() => top(app, "message a fresh") !== null);
  });

  test("returns to the bottom and shows output that arrived while away", async () => {
    const app = await openTimeline();
    await press(app, "id:open-b");
    await press(app, "id:append-a");
    await press(app, "id:open-a");
    expect(top(app, "message a fresh")).not.toBeNull();
    expect(app.shows(JUMP)).toBe(false);
  });

  test("lets an explicit target win over the saved position", async () => {
    const app = await openTimeline();
    await readMidHistory(app);
    await press(app, "id:open-b");
    await press(app, "id:open-a-target");
    expect(top(app, "message a n5")).not.toBeNull();
  });

  test("keeps both threads' positions when scroll events follow a switch", async () => {
    // A manual clock keeps the restore timers pending until the test waits.
    const app = await openTimeline({ clock: true });
    await readMidHistory(app);
    const before = firstShownMessage(app);
    await press(app, "id:open-b");

    // Scroll events reporting other positions, up to the bottom, before A's restore has run.
    await app.press("id:open-a");
    await app.wheel(SCROLL, { y: -120 });
    await app.wheel(SCROLL, { y: 600 });
    await app.wait(400);
    expect(Math.abs(app.layout(`text:${before.text}`)!.y - before.y)).toBeLessThanOrEqual(2);

    await press(app, "id:open-b");
    expect(top(app, "message b n39")).not.toBeNull();
    await press(app, "id:open-a");
    expect(Math.abs(app.layout(`text:${before.text}`)!.y - before.y)).toBeLessThanOrEqual(2);
  });
});
