import { computed, effect, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Button } from "nsh-shadcn";

import type { EnvironmentId, ThreadId, TopicShell, TopicStarterSuggestionsResponse } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { TopicOnboardingEmptyState } from "./TopicOnboardingEmptyState";
import { starterPromptContextKey } from "./topicOnboardingLogic";

function makeTopic(id: string, title: string, leadThreadId: string, briefMd = ""): TopicShell {
  return {
    id,
    slug: id,
    title,
    briefMd,
    briefRevision: 1,
    leadThreadId,
    scratchProjectId: `scratch_${id}`,
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 15,
    status: "active",
    revision: 1,
    projects: [],
    createdAt: "2026-12-28T00:00:00Z",
    updatedAt: "2026-12-28T00:00:00Z",
  };
}

export default function TopicOnboardingHarness() {
  const topic1 = makeTopic("topic_1", "Topic One", "lead_1", "");
  const topic2 = makeTopic("topic_2", "Topic Two", "lead_2", "");
  const topic3 = makeTopic(
    "topic_3",
    "Topic Three",
    "lead_3",
    "Substantial brief text to trigger async suggestion loading cleanly.",
  );
  const topic4 = makeTopic("topic_4", "Topic Four", "lead_4", "");
  const topic5 = makeTopic("topic_5", "Topic Five", "lead_5", "");
  const topics: Record<string, TopicShell> = {
    topic_1: topic1,
    topic_2: topic2,
    topic_3: topic3,
    topic_4: topic4,
    topic_5: topic5,
  };
  const restoredDrafts: Record<string, string> = {
    lead_4: "Restored draft text",
    lead_5: "   ",
  };

  const activeTopicId = signal<string>("topic_1");
  const draft = signal("");
  const dismissedOpeningKey = signal<string | null>(null);
  const sentLog = signal<string[]>([]);
  const fetchCount = signal(0);
  const resolvePending = signal<(() => void) | null>(null);

  const activeTopic = computed(() => topics[activeTopicId()]!);
  const activeOpeningKey = computed(() =>
    starterPromptContextKey("env_1" as EnvironmentId, activeTopic().leadThreadId as ThreadId),
  );

  let lastOpeningKey: string | null = null;
  effect(() => {
    const next = activeOpeningKey();
    const tid = activeTopic().leadThreadId;
    if (next !== lastOpeningKey) {
      lastOpeningKey = next;
      const restored = restoredDrafts[tid] ?? "";
      draft.set(restored);
      dismissedOpeningKey.set(restored.length > 0 ? next : null);
    }
  });

  const dismissed = computed(() => dismissedOpeningKey() === activeOpeningKey());

  const fakeRegistry = {
    getStore: () => ({ projects: () => [] }),
    fetchTopicStarterSuggestions: (
      _envId: EnvironmentId,
      _topicId: string,
      signal?: AbortSignal,
    ): Promise<TopicStarterSuggestionsResponse> => {
      fetchCount.update((n) => n + 1);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            orientation: "Delayed orientation",
            suggestions: ["Late chip A", "Late chip B"],
            source: "generated",
          });
        }, 5000);
        resolvePending.set(() => {
          clearTimeout(timer);
          resolve({
            orientation: "Delayed orientation",
            suggestions: ["Late chip A", "Late chip B"],
            source: "generated",
          });
        });
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
    },
  } as unknown as ClientRegistry;

  return (
    <Window id="main" open={true} title="Topic Onboarding Harness">
      <View class="flex flex-col gap-2 p-4">
      <View class="flex-row gap-2">
        <Button label="Open T1" testID="switch-t1" onPress={() => activeTopicId.set("topic_1")} />
        <Button label="Open T2" testID="switch-t2" onPress={() => activeTopicId.set("topic_2")} />
        <Button label="Open T3" testID="switch-t3" onPress={() => activeTopicId.set("topic_3")} />
        <Button label="Open T4" testID="switch-t4" onPress={() => activeTopicId.set("topic_4")} />
        <Button label="Open T5" testID="switch-t5" onPress={() => activeTopicId.set("topic_5")} />
        <Button
          label="Type"
          testID="simulate-type"
          onPress={() => {
            draft.set("hello");
            dismissedOpeningKey.set(activeOpeningKey());
          }}
        />
        <Button
          label="Clear"
          testID="simulate-clear"
          onPress={() => {
            draft.set("");
          }}
        />
        <Button
          label="Resolve Late"
          testID="resolve-late"
          onPress={() => {
            resolvePending()?.();
          }}
        />
      </View>

      <Text testID="sent-log">{sentLog().join(",")}</Text>
      <Text testID="dismissed-state">{dismissed() ? "yes" : "no"}</Text>
      <Text testID="fetch-count">{String(fetchCount())}</Text>

      <TopicOnboardingEmptyState
        registry={fakeRegistry}
        environmentId="env_1"
        topic={activeTopic()}
        dismissed={dismissed()}
        onSelectPrompt={(req) => {
          sentLog.update((prev) => [...prev, `${req.environmentId}:${req.threadId}:${req.prompt}`]);
        }}
      />
      </View>
    </Window>
  );
}

mount(TopicOnboardingHarness);
