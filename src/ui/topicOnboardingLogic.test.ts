import { describe, expect, test } from "nsh/test";

import type { TopicShell } from "../contracts";
import {
  buildFallbackTopicOnboarding,
  hasEnoughTopicContextForSuggestions,
  isEmptyTopicLeadThread,
  onboardingCacheKey,
  summarizeTopicBrief,
} from "./topicOnboardingLogic";

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic_1",
    slug: "auth-migration",
    title: "Auth Migration",
    briefMd: "Migrate direct-IP pairing auth tokens cleanly.",
    briefRevision: 1,
    leadThreadId: "th_lead_1",
    scratchProjectId: "proj_scratch_1",
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 15,
    status: "active",
    revision: 1,
    projects: [],
    createdAt: "2026-12-28T00:00:00Z",
    updatedAt: "2026-12-28T00:00:00Z",
    ...overrides,
  };
}

describe("topicOnboardingLogic", () => {
  test("isEmptyTopicLeadThread matches only empty idle Lead threads", () => {
    const topic = makeTopic();
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
      }),
    ).toBe(true);

    // Non-empty thread never triggers onboarding.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 1,
        hasItems: false,
        hasActiveRun: false,
      }),
    ).toBe(false);

    // Active run hides onboarding immediately.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: true,
      }),
    ).toBe(false);

    // Worker thread never triggers Lead onboarding.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_worker_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
      }),
    ).toBe(false);

    // Ordinary non-Topic thread never triggers onboarding.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: null,
        activeThreadId: "th_regular",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
      }),
    ).toBe(false);
  });

  test("hasEnoughTopicContextForSuggestions skips empty or vague topics", () => {
    expect(hasEnoughTopicContextForSuggestions("Auth", "")).toBe(false);
    expect(hasEnoughTopicContextForSuggestions("Bug fix", "short")).toBe(false);
    expect(hasEnoughTopicContextForSuggestions("Auth", "Migrate direct-IP pairing tokens.")).toBe(
      true,
    );
    expect(
      hasEnoughTopicContextForSuggestions("Direct-IP Auth Token Rotation Migration", ""),
    ).toBe(true);
  });

  test("summarizeTopicBrief strips basic markdown markers and truncates long briefs", () => {
    expect(summarizeTopicBrief("   ")).toBeNull();
    expect(summarizeTopicBrief("# Goals\n\nMigrate **pairing** tokens cleanly.")).toBe(
      "Goals Migrate pairing tokens cleanly.",
    );
    const long = "word ".repeat(60);
    const summary = summarizeTopicBrief(long, 40);
    expect(summary).not.toBeNull();
    expect(summary!.endsWith("…")).toBe(true);
    expect(summary!.length).toBeLessThanOrEqual(41);
  });

  test("buildFallbackTopicOnboarding adapts chip copy to bound projects and brief", () => {
    const unbound = buildFallbackTopicOnboarding({
      title: "New Idea",
      briefMd: "",
      projects: [],
    });
    expect(unbound.source).toBe("fallback");
    expect(unbound.suggestions).toHaveLength(3);
    expect(unbound.suggestions[1]).toContain("target repositories");

    const bound = buildFallbackTopicOnboarding({
      title: "Auth Migration",
      briefMd: "Migrate direct-IP pairing tokens cleanly.",
      projects: [{ projectId: "p1" }],
    });
    expect(bound.source).toBe("fallback");
    expect(bound.suggestions).toHaveLength(3);
    expect(bound.suggestions[1]).toContain("bound repositories");
    expect(bound.orientation).toContain("Brief");
  });

  test("onboardingCacheKey changes with environment, briefRevision, title, or project count", () => {
    const base = makeTopic({ projects: [] });
    const k1 = onboardingCacheKey("env_1", base);
    expect(onboardingCacheKey("env_2", base)).not.toBe(k1);
    expect(onboardingCacheKey("env_1", makeTopic({ briefRevision: 2 }))).not.toBe(k1);
    expect(onboardingCacheKey("env_1", makeTopic({ title: "Renamed" }))).not.toBe(k1);
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({
          projects: [
            { topicId: "topic_1", projectId: "p1", isPrimary: true, note: "", addedAt: "2026-12-28T00:00:00Z" },
          ],
        }),
      ),
    ).not.toBe(k1);
  });
});
