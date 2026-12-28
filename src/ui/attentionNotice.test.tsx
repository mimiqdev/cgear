import { describe, expect, open, test } from "nsh/test";

async function openFixture() {
  return open("./attentionNotice.fixture.tsx", { platform: "linux", width: 1280, height: 900 });
}

type App = Awaited<ReturnType<typeof openFixture>>;

async function onThread(app: App, threadId: string): Promise<void> {
  await app.waitUntil(() => app.texts("id:active-thread")[0] === threadId);
}

async function approve(app: App, requestId: string): Promise<void> {
  const sent = Number(app.texts("id:sent")[0]);
  await app.press(`id:approve-${requestId}`);
  await app.waitUntil(() => Number(app.texts("id:sent")[0]) === sent + 1);
}

/** Opens Worker One with request a pending. */
async function onWorkerRequest(app: App, pending = "a"): Promise<void> {
  await app.press(`id:pending-${pending}`);
  await app.press("id:open-w1");
  await app.waitFor("id:approval-card-a");
}

describe("handled attention notice", () => {
  test("resolving the last request keeps the Worker and its draft until Return to Lead", async () => {
    const app = await openFixture();
    try {
      await app.press("id:pending-a");
      await app.press("id:open-w1");
      await app.waitFor("id:approval-card-a");
      expect(app.value("id:composer-input")).toBe("worker draft");

      await app.press("id:pending-none");
      await app.waitFor("id:approval-notice-return-to-lead");
      expect(app.texts()).toContain("All requests handled");
      expect(app.texts("id:active-thread")[0]).toBe("th-w1");
      expect(app.value("id:composer-input")).toBe("worker draft");

      await app.press("id:approval-notice-return-to-lead");
      await onThread(app, "th-lead");
      await app.waitUntil(() => app.value("id:composer-input") === "lead draft");
      expect(app.shows("id:approval-attention-notice")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("a remote resolution with others remaining waits for Next request", async () => {
    const app = await openFixture();
    try {
      await app.press("id:pending-ab");
      await app.press("id:open-w1");
      await app.waitFor("id:approval-card-a");

      await app.press("id:pending-b");
      await app.waitFor("id:approval-notice-next");
      expect(app.texts("id:active-thread")[0]).toBe("th-w1");
      expect(app.value("id:composer-input")).toBe("worker draft");
      // Worker Two's request is not presented or actionable.
      expect(app.shows("id:approval-topic-switcher")).toBe(false);
      expect(app.shows("id:approval-card-b")).toBe(false);

      await app.press("id:approval-notice-next");
      await onThread(app, "th-w2");
      await app.waitFor("id:approval-card-b");
      expect(app.shows("id:approval-attention-notice")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("a same-thread successor card appears only after Next request", async () => {
    const app = await openFixture();
    try {
      await app.press("id:pending-a");
      await app.press("id:open-w1");
      await app.waitFor("id:approval-card-a");

      await app.press("id:pending-c");
      await app.waitFor("id:approval-notice-next");
      expect(app.shows("id:approval-card-c")).toBe(false);
      expect(app.shows("id:approval-topic-switcher")).toBe(false);

      await app.press("id:approval-notice-next");
      await app.waitFor("id:approval-card-c");
      expect(app.texts("id:active-thread")[0]).toBe("th-w1");
    } finally {
      app.dispose();
    }
  });

  test("the Lead bar never retargets to another Worker when the presented request resolves", async () => {
    const app = await openFixture();
    try {
      await app.press("id:pending-bd");
      await app.waitFor("id:approval-switcher-open-context");
      expect(app.texts("id:approval-topic-switcher").join(" ")).toContain("Worker Two");

      await app.press("id:pending-d");
      await app.waitFor("id:approval-notice-next");
      expect(app.shows("id:approval-switcher-open-context")).toBe(false);
      expect(app.texts("id:active-thread")[0]).toBe("th-lead");
    } finally {
      app.dispose();
    }
  });

  test("the notice needs a live environment and clears on dismiss or thread change", async () => {
    const app = await openFixture();
    try {
      await app.press("id:pending-a");
      await app.press("id:open-w1");
      await app.waitFor("id:approval-card-a");
      await app.press("id:go-offline");
      await app.press("id:pending-none");
      await app.waitFor("id:approval-card-a", { state: "gone" });
      expect(app.shows("id:approval-attention-notice")).toBe(false);

      await app.press("id:go-online");
      await app.waitFor("id:approval-notice-dismiss");
      await app.press("id:approval-notice-dismiss");
      await app.waitFor("id:approval-attention-notice", { state: "gone" });

      await app.press("id:pending-a");
      await app.waitFor("id:approval-card-a");
      await app.press("id:pending-none");
      await app.waitFor("id:approval-attention-notice");
      await app.press("id:open-lead");
      await app.waitFor("id:approval-attention-notice", { state: "gone" });
      await app.press("id:open-w1");
      await onThread(app, "th-w1");
      expect(app.shows("id:approval-attention-notice")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("serial approvals by this client need no extra click in either response order", async () => {
    const app = await openFixture();
    try {
      await onWorkerRequest(app);
      // The projection moves on before the response arrives: held until it is accepted.
      await approve(app, "a");
      await app.press("id:pending-c");
      await app.waitFor("id:approval-notice-next");
      expect(app.shows("id:approval-card-c")).toBe(false);
      await app.press("id:accept");
      await app.waitFor("id:approval-card-c");
      expect(app.shows("id:approval-attention-notice")).toBe(false);

      // The response arrives first, then the projection.
      await approve(app, "c");
      await app.press("id:accept");
      await app.press("id:pending-a");
      await app.waitFor("id:approval-card-a");
      expect(app.shows("id:approval-attention-notice")).toBe(false);
      expect(app.texts("id:active-thread")[0]).toBe("th-w1");
    } finally {
      app.dispose();
    }
  });

  test("a rejected response keeps the successor held back", async () => {
    const app = await openFixture();
    try {
      await onWorkerRequest(app);
      // Another device resolves it first, then this client's response conflicts.
      await approve(app, "a");
      await app.press("id:pending-c");
      await app.press("id:reject");
      await app.waitFor("id:approval-notice-next");
      expect(app.shows("id:approval-card-c")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("a response rejected before the projection moves does not count as resolved here", async () => {
    const app = await openFixture();
    try {
      await onWorkerRequest(app);
      await approve(app, "a");
      await app.press("id:reject");
      await app.press("id:pending-c");
      await app.waitFor("id:approval-notice-next");
      expect(app.shows("id:approval-card-c")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("a request arriving after the list emptied shows its card directly", async () => {
    const app = await openFixture();
    try {
      await onWorkerRequest(app);
      await app.press("id:pending-none");
      await app.waitFor("id:approval-notice-return-to-lead");
      await app.press("id:pending-c");
      await app.waitFor("id:approval-card-c");
      expect(app.shows("id:approval-attention-notice")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("a local resolution never switches threads when only other threads are waiting", async () => {
    const app = await openFixture();
    try {
      await onWorkerRequest(app, "ab");
      await approve(app, "a");
      await app.press("id:accept");
      await app.press("id:pending-b");
      await app.waitFor("id:approval-notice-next");
      expect(app.texts("id:active-thread")[0]).toBe("th-w1");
      expect(app.shows("id:approval-topic-switcher")).toBe(false);
      expect(app.shows("id:approval-card-b")).toBe(false);
    } finally {
      app.dispose();
    }
  });
});
