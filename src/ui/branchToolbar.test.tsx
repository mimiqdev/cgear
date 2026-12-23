import { expect, open, test } from "nsh/test";

function pairingBody(
  environmentId: string,
  name: string,
  version: "a" | "b",
) {
  return {
    sessionId: `sess-${version}`,
    accessToken: `tok-${version}`,
    maxRuntimeMode: "full-access",
    expiresAt: "2027-01-01T00:00:00Z",
    scopes: ["orchestration:read", "orchestration:operate"],
    environment: {
      environmentId,
      name,
      version: "0.1.0",
      protocolVersion: 1,
      listenAddr: version === "a" ? "127.0.0.1:7351" : "127.0.0.1:7352",
      requiresPairing: true,
      providers: [],
    },
  };
}

function network() {
  return {
    "POST http://127.0.0.1:7351/api/pairing/exchange": () => ({
      status: 200,
      body: pairingBody("env-a", "Host A", "a"),
    }),
    "POST http://127.0.0.1:7352/api/pairing/exchange": () => ({
      status: 200,
      body: pairingBody("env-b", "Host B", "b"),
    }),
    "POST http://127.0.0.1:7351/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
    "POST http://127.0.0.1:7352/api/ws-ticket": () => ({
      status: 401,
      body: { code: "unauthorized", message: "no ws in fixture", retryable: false },
    }),
  };
}

async function openFixture() {
  const app = await open("./branchToolbar.fixture.tsx", {
    platform: "linux",
    width: 1100,
    height: 820,
    network: network(),
  });
  await app.waitFor("id:fixture-init");
  await app.press("id:fixture-init");
  await app.waitUntil(() =>
    app.texts().some((text) => text === "ready:yes:env-a:t-a2"),
  );
  await app.waitFor("id:branch-toolbar-trigger");
  await app.waitUntil(() =>
    app.texts().some((text) => text === "main"),
  );
  return app;
}

function lastRequestText(app: { texts(): string[] }): string {
  return app.texts().find((text) => text.startsWith("env-")) ?? "";
}

function orderInList(app: { texts(): string[] }, names: string[]): number[] {
  const texts = app.texts();
  const header = texts.indexOf("Branches");
  const slice = header === -1 ? texts : texts.slice(header + 1);
  return names.map((name) => slice.indexOf(name));
}

test("labels source/current refs, sorts current first, and keeps local/remote/all filters separated under search", async () => {
  const app = await openFixture();
  try {
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-main");
    await app.waitFor("id:branch-toolbar-option-alpha");
    await app.waitFor("id:branch-toolbar-option-feature/alpha");

    expect(app.shows("id:branch-current-badge-main")).toBe(true);
    expect(app.shows("id:branch-source-badge-local-alpha")).toBe(true);
    expect(app.shows("id:branch-source-badge-local-feature/alpha")).toBe(true);
    expect(app.shows("id:branch-source-badge-remote-origin/alpha")).toBe(false);
    expect(app.texts().some((text) => text === "current")).toBe(true);
    expect(app.texts().some((text) => text === "local")).toBe(true);
    expect(app.texts().some((text) => text === "origin · remote")).toBe(false);
    expect(app.texts().some((text) => text.includes("tracks origin/main"))).toBe(true);
    expect(
      app.texts().some((text) => text.includes("tracks origin/feature/alpha")),
    ).toBe(true);

    let order = orderInList(app, ["main", "alpha", "feature/alpha"]);
    expect(order[0]).not.toBe(-1);
    expect(order[0]!).toBeLessThan(order[1]!);
    expect(order[1]!).toBeLessThan(order[2]!);
    expect(lastRequestText(app)).toBe(
      'env-a|t-a2|{"refKind":"local","cursor":0,"limit":50}|keys:refKind,cursor,limit',
    );

    // Local search must not smuggle matching remote refs into the local view.
    await app.type("id:branch-search", "alpha");
    await app.waitUntil(() =>
      lastRequestText(app).includes('"query":"alpha"'),
    );
    const localSearchRequest = lastRequestText(app);
    expect(localSearchRequest).toContain(
      'env-a|t-a2|{"refKind":"local","cursor":0,"limit":50,"query":"alpha"}',
    );
    expect(localSearchRequest).not.toContain("refresh");
    expect(localSearchRequest).not.toContain("includeMatchingRemoteRefs");
    await app.waitUntil(() => app.shows("id:branch-toolbar-option-alpha"));
    expect(app.shows("id:branch-toolbar-option-origin/alpha")).toBe(false);

    // Remote view with the same query shows only the remote match.
    await app.press("id:branch-filter-remote");
    await app.waitUntil(() => {
      const request = lastRequestText(app);
      return request.includes('"refKind":"remote"') && request.includes('"query":"alpha"');
    });
    await app.waitFor("id:branch-toolbar-option-origin/alpha");
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(false);
    expect(app.texts().some((text) => text === "origin · remote")).toBe(true);

    // All shows local and remote matches together under one request.
    await app.press("id:branch-filter-all");
    await app.waitUntil(() => {
      const request = lastRequestText(app);
      return request.includes('"refKind":"all"') && request.includes('"query":"alpha"');
    });
    await app.waitFor("id:branch-toolbar-option-alpha");
    await app.waitFor("id:branch-toolbar-option-feature/alpha");
    await app.waitFor("id:branch-toolbar-option-origin/alpha");
    order = orderInList(app, ["alpha", "feature/alpha", "origin/alpha"]);
    expect(order[0]!).toBeLessThan(order[1]!);
    expect(order[1]!).toBeLessThan(order[2]!);

    const allRequests = app.texts().join("\n");
    expect(allRequests).not.toContain('"refresh"');
    expect(allRequests).not.toContain("includeMatchingRemoteRefs");
  } finally {
    app.dispose();
  }
});

test("paginates without duplicate/missing refs, retries append failures at the failed cursor, and refreshes local refs only", async () => {
  const app = await openFixture();
  try {
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-a|t-a1|"),
    );
    await app.waitFor("id:branch-toolbar-trigger");
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-feature/001");
    await app.waitFor("id:branch-load-more");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "Showing 50 of 52"),
    );
    expect(app.shows("id:branch-toolbar-option-main")).toBe(false);
    expect(app.shows("id:branch-toolbar-option-origin/main")).toBe(false);

    // Append failure keeps the loaded page and retry resumes with cursor 50.
    await app.keyboard.press("mod+alt+1");
    await app.press("id:branch-load-more");
    await app.waitFor("id:branch-list-error");
    expect(
      app.texts().some((text) => text.includes("Failed to load branches: branches unavailable")),
    ).toBe(true);
    expect(app.shows("id:branch-toolbar-option-feature/001")).toBe(true);
    expect(app.shows("id:branch-load-more")).toBe(false);
    await app.press("id:branch-list-retry");
    await app.waitFor("id:branch-list-error", { state: "gone" });
    await app.waitFor("id:branch-toolbar-option-main");
    await app.waitFor("id:branch-toolbar-option-release/v1");
    expect(app.shows("id:branch-load-more")).toBe(false);
    expect(lastRequestText(app)).toContain(
      'env-a|t-a1|{"refKind":"local","cursor":50,"limit":50}|keys:refKind,cursor,limit',
    );

    // Current branch is sorted ahead of all other loaded locals.
    const order = orderInList(app, ["main", "feature/001", "release/v1"]);
    expect(order[0]).not.toBe(-1);
    expect(order[0]!).toBeLessThan(order[1]!);
    expect(order[1]!).toBeLessThan(order[2]!);

    // Refresh rereads local refs (new branch appears) without requesting network refresh.
    await app.keyboard.press("mod+alt+0");
    await app.press("id:branch-refresh");
    await app.waitUntil(() =>
      lastRequestText(app).includes(
        'env-a|t-a1|{"refKind":"local","cursor":0,"limit":50}|keys:refKind,cursor,limit',
      ),
    );
    await app.waitFor("id:branch-toolbar-option-hotfix/new");
    await app.waitUntil(() =>
      app.texts().some((text) => text.startsWith("Showing 50 of 53")),
    );
    const requests = app.texts().join("\n");
    expect(requests).not.toContain('"refresh"');
    expect(requests).not.toContain("includeMatchingRemoteRefs");
  } finally {
    app.dispose();
  }
});

test("surfaces load failures without hiding cached rows and retries after an initial failure", async () => {
  const app = await openFixture();
  try {
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-main");

    await app.keyboard.press("mod+alt+1");
    await app.press("id:branch-refresh");
    await app.waitFor("id:branch-list-error");
    expect(
      app.texts().some((text) => text.includes("Failed to load branches: branches unavailable")),
    ).toBe(true);
    // Cached rows stay visible and usable while the failure banner offers retry.
    expect(app.shows("id:branch-toolbar-option-main")).toBe(true);
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(true);
    expect(app.shows("id:branch-toolbar-trigger")).toBe(true);

    await app.press("id:branch-list-retry");
    await app.waitFor("id:branch-list-error", { state: "gone" });
    expect(lastRequestText(app)).toContain(
      'env-a|t-a2|{"refKind":"local","cursor":0,"limit":50}|keys:refKind,cursor,limit',
    );
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(true);

    // Initial load failure keeps a branch entry point via thread branch metadata.
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.press("id:fixture-fail-next-list");
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-a|t-a1|"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await app.waitFor("id:branch-toolbar-trigger");
    expect(app.shows("id:branch-toolbar-trigger")).toBe(true);

    // Opening retries the failed load and recovers the list.
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-feature/001");
    expect(app.shows("id:branch-list-error")).toBe(false);
    expect(lastRequestText(app)).toContain(
      'env-a|t-a1|{"refKind":"local","cursor":0,"limit":50}|keys:refKind,cursor,limit',
    );
  } finally {
    app.dispose();
  }
});

test("supports keyboard wrapping selection and restores focus to the trigger on Escape and after checkout", async () => {
  const app = await openFixture();
  try {
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-main");

    // Escape closes and returns focus to the trigger; Enter reopens it.
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.keyboard.press("Enter");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-main");

    // Initial highlight is the current branch main; ArrowDown -> index 1 alpha.
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("ArrowUp");
    await app.keyboard.press("ArrowDown");
    await app.keyboard.press("Enter");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("env-a|t-a2|alpha|checkout")),
    );
    await app.waitFor("id:branch-search", { state: "gone" });

    // Checkout success closes the popover and returns focus to the trigger.
    await app.waitFor("id:branch-toolbar-trigger");
    await app.keyboard.press("Enter");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-current-badge-alpha");
    expect(app.shows("id:branch-source-badge-default-main")).toBe(true);

    // Current alpha is first; ArrowUp wraps to the last local ref main.
    await app.keyboard.press("ArrowUp");
    await app.keyboard.press("Enter");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("env-a|t-a2|main|checkout")),
    );
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.waitFor("id:branch-toolbar-trigger");
    await app.keyboard.press("Enter");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-current-badge-main");
  } finally {
    app.dispose();
  }
});

test("isolates stale list responses and errors when switching environment with the same thread id", async () => {
  const app = await openFixture();
  try {
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-main");

    // Hold env A refresh, switch to env B with the same raw thread id.
    await app.keyboard.press("mod+alt+2");
    await app.press("id:branch-refresh");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=1,checkout=0"),
    );
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.press("id:fixture-select-b");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-b|t-a2|"),
    );
    await app.waitUntil(() => app.texts().some((text) => text === "beta-main"));
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-beta-main");
    await app.waitFor("id:branch-toolbar-option-beta-feature");
    expect(app.shows("id:branch-toolbar-option-main")).toBe(false);
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(false);

    // Late success from env A must not overwrite env B or close its popup.
    await app.keyboard.press("mod+alt+3");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=0,checkout=0"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.shows("id:branch-search")).toBe(true);
    expect(app.shows("id:branch-toolbar-option-beta-main")).toBe(true);
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(false);
    expect(lastRequestText(app).startsWith("env-b|t-a2|")).toBe(true);

    // Hold env B refresh, switch back to env A (same thread id), then reject late.
    await app.keyboard.press("mod+alt+2");
    await app.press("id:branch-refresh");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=1,checkout=0"),
    );
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.press("id:fixture-select-a2");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-a|t-a2|"),
    );
    await app.waitFor("id:branch-toolbar-trigger");
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-main");
    await app.keyboard.press("mod+alt+4");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=0,checkout=0"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.shows("id:branch-list-error")).toBe(false);
    expect(app.shows("id:branch-toolbar-option-main")).toBe(true);
    expect(lastRequestText(app).startsWith("env-a|t-a2|")).toBe(true);
    expect(app.texts().some((text) => text.includes("stale list failure"))).toBe(false);
  } finally {
    app.dispose();
  }
});

test("isolates stale checkout success and errors across thread switches and resets busy state", async () => {
  const app = await openFixture();
  try {
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-alpha");

    // Hold an env A/t-a2 checkout, close and switch to thread t-a1.
    await app.keyboard.press("mod+alt+6");
    await app.press("id:branch-toolbar-option-alpha");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=0,checkout=1"),
    );
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-a|t-a1|"),
    );
    await app.waitFor("id:branch-toolbar-trigger");
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-feature/001");

    // Late checkout success must not close t-a1's popup or reload t-a2.
    await app.keyboard.press("mod+alt+7");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=0,checkout=0"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.shows("id:branch-search")).toBe(true);
    expect(app.shows("id:branch-toolbar-option-feature/001")).toBe(true);
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(false);
    expect(lastRequestText(app).startsWith("env-a|t-a1|")).toBe(true);

    // Hold another checkout on t-a2, switch to t-a1, then reject late.
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.press("id:fixture-select-a2");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-a|t-a2|"),
    );
    await app.waitFor("id:branch-toolbar-trigger");
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-alpha");
    await app.keyboard.press("mod+alt+6");
    await app.press("id:branch-toolbar-option-feature/alpha");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=0,checkout=1"),
    );
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() =>
      lastRequestText(app).startsWith("env-a|t-a1|"),
    );
    await app.waitFor("id:branch-toolbar-trigger");
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-feature/001");
    await app.keyboard.press("mod+alt+8");
    await app.waitUntil(() =>
      app.texts().some((text) => text === "held:list=0,checkout=0"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(app.shows("id:branch-list-error")).toBe(false);
    expect(app.texts().some((text) => text.includes("stale checkout failure"))).toBe(false);
    expect(lastRequestText(app).startsWith("env-a|t-a1|")).toBe(true);

    // Busy state was reset on switch, so the new thread can checkout normally.
    await app.press("id:branch-toolbar-option-feature/001");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("env-a|t-a1|feature/001|checkout")),
    );
    await app.waitFor("id:branch-search", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("shows checkout errors in place and supports creating a new branch", async () => {
  const app = await openFixture();
  try {
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-toolbar-option-alpha");

    await app.keyboard.press("mod+alt+5");
    await app.press("id:branch-toolbar-option-alpha");
    await app.waitFor("id:branch-action-error");
    expect(
      app.texts().some((text) => text.includes("checkout unavailable")),
    ).toBe(true);
    expect(app.shows("id:branch-search")).toBe(true);
    expect(app.shows("id:branch-toolbar-option-alpha")).toBe(true);

    // Retrying checkout succeeds, closes the popup, and keeps focus on trigger.
    await app.press("id:branch-toolbar-option-alpha");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("env-a|t-a2|alpha|checkout")),
    );
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.waitFor("id:branch-toolbar-trigger");

    // New branch creation goes through create=true and closes on success.
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.press("id:branch-toolbar-new-toggle");
    await app.type("id:branch-toolbar-new-input", "feature/new");
    await app.press("id:branch-toolbar-new-submit");
    await app.waitUntil(() =>
      app.texts().some((text) =>
        text.includes("env-a|t-a2|feature/new|create"),
      ),
    );
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.waitFor("id:branch-toolbar-trigger");
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-search");
    await app.waitFor("id:branch-current-badge-feature/new");
  } finally {
    app.dispose();
  }
});

test("linked worktree branch reports its checkout path without switching the active thread", async () => {
  const app = await openFixture();
  try {
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() => lastRequestText(app).startsWith("env-a|t-a1|"));
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-source-badge-worktree-feature/002");
    await app.press("id:branch-toolbar-option-feature/002");
    await app.waitUntil(() => app.texts().some(t => t.includes("Already checked out at /tmp/other tree")));
    expect(app.texts().some(t => t.includes("|feature/002|checkout"))).toBe(false);
    expect(app.shows("id:branch-open-owner")).toBe(false);
    expect(app.shows("id:branch-search")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("switching HEAD between branch pages restarts pagination at the first page", async () => {
  const app = await openFixture();
  try {
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() => lastRequestText(app).startsWith("env-a|t-a1|"));
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-load-more");
    await app.keyboard.press("mod+alt+9");
    await app.press("id:branch-load-more");
    await app.waitFor("id:branch-current-badge-feature/003");
    expect(lastRequestText(app)).toContain('"cursor":0');
    expect(app.shows("id:branch-toolbar-option-release/v1")).toBe(false);
    await app.press("id:branch-load-more");
    await app.waitFor("id:branch-toolbar-option-release/v1");
    expect(app.shows("id:branch-current-badge-main")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("occupied branches recheck the destination HEAD and open only the confirmed owner without checkout", async () => {
  const app = await openFixture();
  try {
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() => lastRequestText(app).startsWith("env-a|t-a1|"));
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-toolbar-option-feature/004");
    await app.press("id:branch-toolbar-option-feature/005");
    expect(app.shows("id:branch-open-owner")).toBe(false);
    await app.press("id:branch-toolbar-option-feature/004");
    await app.press("id:branch-open-owner");
    await app.waitUntil(() => app.texts().some(t => t.includes("Worktree changed")));
    expect(app.texts().includes("active=t-a1")).toBe(true);
    await app.press("id:branch-toolbar-option-feature/003");
    await app.press("id:branch-open-owner");
    await app.waitUntil(() => app.texts().includes("active=owner"));
    expect(app.shows("id:branch-search")).toBe(false);
    expect(app.texts().some(t => t.includes("|checkout"))).toBe(false);
  } finally {
    app.dispose();
  }
});

test("closing the picker cancels pending worktree navigation", async () => {
  const app = await openFixture();
  try {
    await app.press("id:fixture-select-a1");
    await app.waitUntil(() => lastRequestText(app).startsWith("env-a|t-a1|"));
    await app.press("id:branch-toolbar-trigger");
    await app.waitFor("id:branch-toolbar-option-feature/003");
    await app.press("id:branch-toolbar-option-feature/003");
    await app.keyboard.press("mod+alt+2");
    await app.press("id:branch-open-owner");
    await app.waitUntil(() => app.texts().includes("held:list=1,checkout=0"));
    await app.keyboard.press("Escape");
    await app.waitFor("id:branch-search", { state: "gone" });
    await app.keyboard.press("mod+alt+3");
    await app.waitUntil(() => app.texts().includes("held:list=0,checkout=0"));
    expect(app.texts().includes("active=t-a1")).toBe(true);
  } finally {
    app.dispose();
  }
});
