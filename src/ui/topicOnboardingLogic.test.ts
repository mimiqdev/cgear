import { describe, expect, test } from "nsh/test";

import type { TopicShell } from "../contracts";
import {
  FALLBACK_SUGGESTIONS_TTL_MS,
  GENERATED_SUGGESTIONS_TTL_MS,
  TopicOnboardingCache,
  buildFallbackTopicOnboarding,
  hasEnoughTopicContextForSuggestions,
  isEmptyTopicLeadThread,
  onboardingCacheKey,
  runStarterPromptSend,
  shouldApplyOnboardingResponse,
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
  test("isEmptyTopicLeadThread matches only empty idle Lead threads with no unsent draft", () => {
    const topic = makeTopic();
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
        hasDraft: false,
      }),
    ).toBe(true);

    // Typing an unsent draft immediately dismisses onboarding.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
        hasDraft: true,
      }),
    ).toBe(false);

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

    // Worker or non-Topic threads never trigger Lead onboarding.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_worker_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
      }),
    ).toBe(false);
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

  test("hasEnoughTopicContextForSuggestions requires Brief even for long titles", () => {
    expect(hasEnoughTopicContextForSuggestions("Auth", "")).toBe(false);
    expect(hasEnoughTopicContextForSuggestions("Bug fix", "short")).toBe(false);
    expect(
      hasEnoughTopicContextForSuggestions(
        "Direct-IP Auth Token Rotation Migration Across Multiple Hosts",
        "",
      ),
    ).toBe(false);
    expect(hasEnoughTopicContextForSuggestions("Auth", "Migrate direct-IP pairing tokens.")).toBe(
      true,
    );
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

  test("onboardingCacheKey fingerprints bound project IDs/notes and ignores unrelated Topic updates", () => {
    const base = makeTopic({
      projects: [
        { topicId: "topic_1", projectId: "p1", isPrimary: true, note: "api", addedAt: "2026-12-28T00:00:00Z" },
      ],
    });
    const k1 = onboardingCacheKey("env_1", base);
    expect(onboardingCacheKey("env_2", base)).not.toBe(k1);
    expect(onboardingCacheKey("env_1", makeTopic({ ...base, briefRevision: 2 }))).not.toBe(k1);
    expect(onboardingCacheKey("env_1", makeTopic({ ...base, title: "Renamed" }))).not.toBe(k1);
    // Changing bound project identity/note (same count) invalidates cache key.
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({
          ...base,
          projects: [
            { topicId: "topic_1", projectId: "p2", isPrimary: true, note: "api", addedAt: "2026-12-28T00:00:00Z" },
          ],
        }),
      ),
    ).not.toBe(k1);
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({
          ...base,
          projects: [
            { topicId: "topic_1", projectId: "p1", isPrimary: true, note: "web", addedAt: "2026-12-28T00:00:00Z" },
          ],
        }),
      ),
    ).not.toBe(k1);
    // Unrelated updates (model selection, updatedAt, automationPaused) keep the key stable.
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({
          ...base,
          defaultModelSelection: { instanceId: "pi", model: "other", options: [] },
          updatedAt: "2026-12-28T01:00:00Z",
          automationPaused: true,
        }),
      ),
    ).toBe(k1);
  });

  test("TopicOnboardingCache expires generated and fallback entries with distinct TTLs", () => {
    const cache = new TopicOnboardingCache();
    const generated = {
      orientation: "Ready",
      suggestions: ["One", "Two"],
      source: "generated" as const,
    };
    const fallback = buildFallbackTopicOnboarding({ title: "A", briefMd: "Long enough brief text" });
    cache.set("gen", generated, 1_000);
    cache.set("fb", fallback, 1_000);

    expect(cache.get("fb", 1_000 + FALLBACK_SUGGESTIONS_TTL_MS - 1)).toEqual(fallback);
    expect(cache.get("fb", 1_000 + FALLBACK_SUGGESTIONS_TTL_MS)).toBeNull();
    expect(cache.get("gen", 1_000 + FALLBACK_SUGGESTIONS_TTL_MS)).toEqual(generated);
    expect(cache.get("gen", 1_000 + GENERATED_SUGGESTIONS_TTL_MS)).toBeNull();

    cache.set("gen2", generated, 1_000);
    cache.clear();
    expect(cache.get("gen2", 1_000)).toBeNull();
  });

  test("shouldApplyOnboardingResponse blocks late responses after dismiss, abort, or seq change", () => {
    expect(
      shouldApplyOnboardingResponse({ mySeq: 2, currentSeq: 2, aborted: false, dismissed: false }),
    ).toBe(true);
    expect(
      shouldApplyOnboardingResponse({ mySeq: 1, currentSeq: 2, aborted: false, dismissed: false }),
    ).toBe(false);
    expect(
      shouldApplyOnboardingResponse({ mySeq: 2, currentSeq: 2, aborted: true, dismissed: false }),
    ).toBe(false);
    expect(
      shouldApplyOnboardingResponse({ mySeq: 2, currentSeq: 2, aborted: false, dismissed: true }),
    ).toBe(false);
  });

  test("runStarterPromptSend never overwrites a newly typed draft on failure and scopes focus", async () => {
    const drafts = new Map<string, string>();
    let busyKey: string | null = null;
    let focused = 0;
    let errors = 0;
    let activeEnv = "env_1";
    let activeThread = "th_1";

    // Case 1: user types while send is in flight -> failure must NOT clobber the new draft.
    const outcome = await runStarterPromptSend({
      environmentId: "env_1",
      threadId: "th_1",
      prompt: "Inspect bound repositories",
      getDraft: (e, t) => drafts.get(`${e}:${t}`) ?? "",
      setDraft: async (e, t, text) => {
        drafts.set(`${e}:${t}`, text);
      },
      dispatchSend: async () => {
        // Simulate user typing a new draft AND switching away while dispatch is pending.
        drafts.set("env_1:th_1", "My new draft");
        activeThread = "th_2";
        throw new Error("network down");
      },
      isActiveThread: (e, t) => e === activeEnv && t === activeThread,
      onDraftConflict: () => {},
      onError: () => {
        errors += 1;
      },
      onFocusComposer: () => {
        focused += 1;
      },
      onBusyChange: (k) => {
        busyKey = k;
      },
      getBusyKey: () => busyKey,
    });
    expect(outcome).toBe("error");
    expect(drafts.get("env_1:th_1")).toBe("My new draft");
    expect(focused).toBe(0);
    expect(errors).toBe(1);
    expect(busyKey).toBeNull();

    // Case 2: draft stayed empty and user stayed on originating thread -> restores starter & focuses.
    drafts.clear();
    activeEnv = "env_1";
    activeThread = "th_1";
    const outcome2 = await runStarterPromptSend({
      environmentId: "env_1",
      threadId: "th_1",
      prompt: "Draft an execution plan",
      getDraft: (e, t) => drafts.get(`${e}:${t}`) ?? "",
      setDraft: async (e, t, text) => {
        drafts.set(`${e}:${t}`, text);
      },
      dispatchSend: async () => {
        throw new Error("server unavailable");
      },
      isActiveThread: (e, t) => e === activeEnv && t === activeThread,
      onDraftConflict: () => {},
      onError: () => {},
      onFocusComposer: () => {
        focused += 1;
      },
      onBusyChange: (k) => {
        busyKey = k;
      },
      getBusyKey: () => busyKey,
    });
    expect(outcome2).toBe("error");
    expect(drafts.get("env_1:th_1")).toBe("Draft an execution plan");
    expect(focused).toBe(1);
  });
});
