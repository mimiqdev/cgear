import { describe, expect, test } from "nsh/test";

import type { TopicShell } from "../contracts";
import {
  FALLBACK_SUGGESTIONS_TTL_MS,
  GENERATED_SUGGESTIONS_TTL_MS,
  TopicOnboardingCache,
  buildFallbackTopicOnboarding,
  hasEnoughTopicContextForSuggestions,
  isEmptyTopicLeadThread,
  isSlashCommandPrompt,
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
    leadMode: "read_only",
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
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
  test("isEmptyTopicLeadThread respects unsent draft and sticky per-opening dismissal", () => {
    const topic = makeTopic();
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
        hasDraft: false,
        dismissed: false,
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
        dismissed: false,
      }),
    ).toBe(false);

    // Clearing the draft while `dismissed` is set for the current opening must NOT resurrect onboarding.
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: false,
        hasDraft: false,
        dismissed: true,
      }),
    ).toBe(false);

    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 1,
        hasItems: false,
        hasActiveRun: false,
      }),
    ).toBe(false);
    expect(
      isEmptyTopicLeadThread({
        activeTopic: topic,
        activeThreadId: "th_lead_1",
        itemCount: 0,
        hasItems: false,
        hasActiveRun: true,
      }),
    ).toBe(false);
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
    // Count Unicode scalar values (surrogate pairs count as 1 char, matching Rust `.chars().count()`).
    expect(hasEnoughTopicContextForSuggestions("Auth", "😀".repeat(11))).toBe(false);
    expect(hasEnoughTopicContextForSuggestions("Auth", "😀".repeat(12))).toBe(true);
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

  test("onboardingCacheKey aligns with server prompt inputs including bound project titles", () => {
    const base = makeTopic();
    const k1 = onboardingCacheKey("env_1", base, [{ projectId: "p1", title: "API Server" }]);
    expect(onboardingCacheKey("env_2", base, [{ projectId: "p1", title: "API Server" }])).not.toBe(
      k1,
    );
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({ briefRevision: 2 }),
        [{ projectId: "p1", title: "API Server" }],
      ),
    ).not.toBe(k1);
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({ title: "Renamed Topic" }),
        [{ projectId: "p1", title: "API Server" }],
      ),
    ).not.toBe(k1);
    // Renaming a bound project MUST invalidate the client cache key.
    expect(
      onboardingCacheKey("env_1", base, [{ projectId: "p1", title: "Core API" }]),
    ).not.toBe(k1);
    // Project ordering does not change the key.
    const multiA = onboardingCacheKey("env_1", base, [
      { projectId: "p2", title: "Web UI" },
      { projectId: "p1", title: "API Server" },
    ]);
    const multiB = onboardingCacheKey("env_1", base, [
      { projectId: "p1", title: "API Server" },
      { projectId: "p2", title: "Web UI" },
    ]);
    expect(multiA).toBe(multiB);
    // Unrelated updates keep the key stable.
    expect(
      onboardingCacheKey(
        "env_1",
        makeTopic({
          defaultModelSelection: { instanceId: "pi", model: "other", options: [] },
          updatedAt: "2026-12-28T01:00:00Z",
          automationPaused: true,
        }),
        [{ projectId: "p1", title: "API Server" }],
        { providerInstanceId: "pi", model: "privatehost/flash" },
      ),
    ).toBe(
      onboardingCacheKey(
        "env_1",
        base,
        [{ projectId: "p1", title: "API Server" }],
        { providerInstanceId: "pi", model: "privatehost/flash" },
      ),
    );
    // Changing the live Lead provider or model MUST invalidate the client cache key.
    const withPi = onboardingCacheKey(
      "env_1",
      base,
      [{ projectId: "p1", title: "API Server" }],
      { providerInstanceId: "pi", model: "privatehost/flash" },
    );
    expect(
      onboardingCacheKey(
        "env_1",
        base,
        [{ projectId: "p1", title: "API Server" }],
        { providerInstanceId: "codex", model: "gpt-5.4-mini" },
      ),
    ).not.toBe(withPi);
    expect(
      onboardingCacheKey(
        "env_1",
        base,
        [{ projectId: "p1", title: "API Server" }],
        { providerInstanceId: "pi", model: "otherhost/flash" },
      ),
    ).not.toBe(withPi);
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

  test("runStarterPromptSend dismisses immediately before dispatch resolves and preserves dismissal on failure", async () => {
    const busy = new Set<string>();
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const promise = runStarterPromptSend({
      environmentId: "env_1",
      threadId: "th_1",
      prompt: "Start planning",
      getDraft: () => "",
      setDraft: async () => {},
      dispatchSend: async () => {
        events.push("dispatch-started");
        await gate;
        throw new Error("boom");
      },
      isActiveThread: () => true,
      onDraftConflict: () => {},
      onError: () => events.push("error"),
      onFocusComposer: () => {},
      isKeyBusy: (k) => busy.has(k),
      setKeyBusy: (k, flag) => {
        if (flag) busy.add(k);
        else busy.delete(k);
      },
      onDismiss: () => events.push("dismissed"),
    });

    // Dismiss MUST fire synchronously before dispatch resolves.
    expect(events).toEqual(["dismissed", "dispatch-started"]);
    release();
    expect(await promise).toBe("error");
    expect(events).toEqual(["dismissed", "dispatch-started", "error"]);
  });

  test("runStarterPromptSend treats whitespace-only draft as a draft conflict", async () => {
    const busy = new Set<string>();
    let conflicts = 0;
    let dispatched = 0;
    const outcome = await runStarterPromptSend({
      environmentId: "env_1",
      threadId: "th_ws",
      prompt: "Inspect repo",
      getDraft: () => "   ",
      setDraft: async () => {},
      dispatchSend: async () => {
        dispatched += 1;
      },
      isActiveThread: () => true,
      onDraftConflict: () => {
        conflicts += 1;
      },
      onError: () => {},
      onFocusComposer: () => {},
      isKeyBusy: (k) => busy.has(k),
      setKeyBusy: (k, flag) => {
        if (flag) busy.add(k);
        else busy.delete(k);
      },
    });
    expect(outcome).toBe("conflict");
    expect(conflicts).toBe(1);
    expect(dispatched).toBe(0);
  });

  test("runStarterPromptSend and isSlashCommandPrompt reject slash-command starter prompts", async () => {
    expect(isSlashCommandPrompt("/goal Prepare a design plan")).toBe(true);
    expect(isSlashCommandPrompt("  /compact")).toBe(true);
    expect(isSlashCommandPrompt("Clarify scope and break down next steps")).toBe(false);

    const busy = new Set<string>();
    let dispatched = 0;
    for (const cmd of ["/goal Prepare a design plan", "/compact"]) {
      const outcome = await runStarterPromptSend({
        environmentId: "env_1",
        threadId: "th_slash",
        prompt: cmd,
        getDraft: () => "",
        setDraft: async () => {},
        dispatchSend: async () => {
          dispatched += 1;
        },
        isActiveThread: () => true,
        onDraftConflict: () => {},
        onError: () => {},
        onFocusComposer: () => {},
        isKeyBusy: (k) => busy.has(k),
        setKeyBusy: (k, flag) => {
          if (flag) busy.add(k);
          else busy.delete(k);
        },
      });
      expect(outcome).toBe("skipped");
    }
    expect(dispatched).toBe(0);
  });

  test("runStarterPromptSend uses per-thread Set guard to prevent concurrent A->B->A duplicate sends", async () => {
    const busy = new Set<string>();
    const sentTo: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    const waitA = new Promise<void>((r) => {
      releaseA = r;
    });
    const waitB = new Promise<void>((r) => {
      releaseB = r;
    });

    const baseDeps = {
      getDraft: () => "",
      setDraft: async () => {},
      isActiveThread: () => true,
      onDraftConflict: () => {},
      onError: () => {},
      onFocusComposer: () => {},
      isKeyBusy: (k: string) => busy.has(k),
      setKeyBusy: (k: string, flag: boolean) => {
        if (flag) busy.add(k);
        else busy.delete(k);
      },
    };

    const sendA1 = runStarterPromptSend({
      ...baseDeps,
      environmentId: "env_1",
      threadId: "th_a",
      prompt: "First A",
      dispatchSend: async (_e, t) => {
        sentTo.push(t);
        await waitA;
      },
    });
    const sendB = runStarterPromptSend({
      ...baseDeps,
      environmentId: "env_1",
      threadId: "th_b",
      prompt: "First B",
      dispatchSend: async (_e, t) => {
        sentTo.push(t);
        await waitB;
      },
    });
    // Switching back to A while both A and B are pending must skip duplicate send on A.
    const sendA2 = await runStarterPromptSend({
      ...baseDeps,
      environmentId: "env_1",
      threadId: "th_a",
      prompt: "Duplicate A",
      dispatchSend: async (_e, t) => {
        sentTo.push(`dup:${t}`);
      },
    });
    expect(sendA2).toBe("skipped");
    expect(sentTo).toEqual(["th_a", "th_b"]);

    releaseA();
    releaseB();
    expect(await sendA1).toBe("sent");
    expect(await sendB).toBe("sent");
    expect(busy.size).toBe(0);
  });

  test("runStarterPromptSend never overwrites a newly typed draft on failure and scopes focus", async () => {
    const drafts = new Map<string, string>();
    const busy = new Set<string>();
    let focused = 0;
    let errors = 0;
    let activeEnv = "env_1";
    let activeThread = "th_1";

    const outcome = await runStarterPromptSend({
      environmentId: "env_1",
      threadId: "th_1",
      prompt: "Inspect bound repositories",
      getDraft: (e, t) => drafts.get(`${e}:${t}`) ?? "",
      setDraft: async (e, t, text) => {
        drafts.set(`${e}:${t}`, text);
      },
      dispatchSend: async () => {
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
      isKeyBusy: (k) => busy.has(k),
      setKeyBusy: (k, flag) => {
        if (flag) busy.add(k);
        else busy.delete(k);
      },
    });
    expect(outcome).toBe("error");
    expect(drafts.get("env_1:th_1")).toBe("My new draft");
    expect(focused).toBe(0);
    expect(errors).toBe(1);
    expect(busy.size).toBe(0);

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
      isKeyBusy: (k) => busy.has(k),
      setKeyBusy: (k, flag) => {
        if (flag) busy.add(k);
        else busy.delete(k);
      },
    });
    expect(outcome2).toBe("error");
    expect(drafts.get("env_1:th_1")).toBe("Draft an execution plan");
    expect(focused).toBe(1);
  });
});
