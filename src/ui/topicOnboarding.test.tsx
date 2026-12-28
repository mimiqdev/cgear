import { expect, open, test } from "nsh/test";

test("switching between two empty Topics with identical fallback chips sends to the active Lead only", async () => {
  const app = await open("./topicOnboarding.harness.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
  });
  try {
    await app.waitFor("id:topic-onboarding-chip-0");
    await app.press("id:switch-t2");
    await app.waitFor("id:topic-onboarding-title");
    await app.waitUntil(() => app.texts().includes("Topic Two"));
    // Clicking chip directly on Topic 2 sends ONLY to Topic 2.
    await app.press("id:topic-onboarding-chip-0");
    await app.waitUntil(() =>
      app.texts().some((t) => t.startsWith("env_1:lead_2:")),
    );
    expect(app.texts().some((t) => t.includes("env_1:lead_1:"))).toBe(false);
    // Switch back from Topic 2 to Topic 1 (identical fallback chip text) and click again.
    await app.press("id:switch-t1");
    await app.waitUntil(() => app.texts().includes("Topic One"));
    await app.press("id:topic-onboarding-chip-0");
    await app.waitUntil(() =>
      app.texts().some((t) => t.includes("env_1:lead_2:") && t.includes("env_1:lead_1:")),
    );
    const logLine = app.texts().find((t) => t.includes("env_1:lead_2:")) ?? "";
    const entries = logLine.split(",");
    expect(entries.filter((e) => e.startsWith("env_1:lead_2:"))).toHaveLength(1);
    expect(entries.filter((e) => e.startsWith("env_1:lead_1:"))).toHaveLength(1);
  } finally {
    app.dispose();
  }
});

test("typing dismisses onboarding permanently for the opening even after clearing draft and late response", async () => {
  const app = await open("./topicOnboarding.harness.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
  });
  try {
    await app.press("id:switch-t3");
    await app.waitFor("id:topic-onboarding-skeleton");
    // User types -> clears draft -> late response arrives: onboarding MUST stay dismissed.
    await app.press("id:simulate-type");
    await app.waitFor("id:topic-onboarding-empty-state", { state: "gone" });
    await app.press("id:simulate-clear");
    await app.press("id:resolve-late");
    expect(app.texts()).toContain("yes");
    expect(app.texts().includes("Late chip A")).toBe(false);
    // Navigating away and back resets the opening dismissal cleanly.
    await app.press("id:switch-t1");
    await app.waitFor("id:topic-onboarding-title");
    await app.press("id:switch-t3");
    await app.waitFor("id:topic-onboarding-empty-state");
    expect(app.texts()).toContain("no");
  } finally {
    app.dispose();
  }
});

test("reopening a thread with restored non-empty or whitespace-only draft stays dismissed after clearing", async () => {
  const app = await open("./topicOnboarding.harness.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
  });
  try {
    // Non-empty restored draft: dismissed immediately and stays dismissed when cleared.
    await app.press("id:switch-t4");
    await app.waitFor("id:topic-onboarding-empty-state", { state: "gone" });
    await app.press("id:simulate-clear");
    expect(app.texts()).toContain("yes");

    // Whitespace-only restored draft: also dismissed immediately and stays dismissed when cleared.
    await app.press("id:switch-t5");
    await app.waitFor("id:topic-onboarding-empty-state", { state: "gone" });
    await app.press("id:simulate-clear");
    expect(app.texts()).toContain("yes");
  } finally {
    app.dispose();
  }
});

test("switching Lead provider invalidates cached suggestions and ignores in-flight stale responses", async () => {
  const app = await open("./topicOnboarding.harness.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
  });
  try {
    // 1. Open Topic 3 on Pi -> resolve Pi suggestions (cached for Pi).
    await app.press("id:switch-t3");
    await app.waitFor("id:topic-onboarding-skeleton");
    await app.press("id:resolve-latest");
    await app.waitUntil(() => app.texts().includes("pi chip A"));

    // 2. Switch Lead to Codex -> must NOT reuse cached Pi suggestions, triggers new fetch.
    await app.press("id:provider-codex");
    await app.waitFor("id:topic-onboarding-skeleton");
    expect(app.texts().includes("pi chip A")).toBe(false);
    await app.press("id:resolve-latest");
    await app.waitUntil(() => app.texts().includes("codex chip A"));

    // 3. Switch back to Pi (cache hit) -> no extra fetch beyond 2.
    await app.press("id:provider-pi");
    await app.waitUntil(() => app.texts().includes("pi chip A"));
    expect(app.texts()).toContain("2");
  } finally {
    app.dispose();
  }
});

test("switching Lead provider while fetch is in flight discards stale response", async () => {
  const app = await open("./topicOnboarding.harness.tsx", {
    platform: "linux",
    width: 900,
    height: 600,
  });
  try {
    await app.press("id:switch-t3");
    await app.waitFor("id:topic-onboarding-skeleton");
    // Switch to Codex while Pi fetch #1 is still in flight.
    await app.press("id:provider-codex");
    await app.waitUntil(() => app.texts().includes("2"));
    // Attempting to resolve the aborted Pi request #1 must NOT render Pi chips.
    await app.press("id:resolve-first");
    expect(app.texts().includes("pi chip A")).toBe(false);
    await app.press("id:resolve-latest");
    await app.waitUntil(() => app.texts().includes("codex chip A"));
    expect(app.texts().includes("pi chip A")).toBe(false);
  } finally {
    app.dispose();
  }
});
