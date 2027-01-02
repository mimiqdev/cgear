import { computed, effect, mount, signal, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { UiButton } from "./primitives";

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
  const leadProviderInstanceId = signal<string>("pi");
  const leadModel = signal<string>("privatehost/flash");
  const draft = signal("");
  const dismissedOpeningKey = signal<string | null>(null);
  const sentLog = signal<string[]>([]);
  const fetchCount = signal(0);
  const resolvePending = signal<(() => void) | null>(null);
  const resolveBySeq = new Map<number, (label?: string) => void>();
  let nextFetchSeq = 0;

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
    getStore: () => ({ projects: () => [], threads: () => [] }),
    fetchTopicStarterSuggestions: (
      _envId: EnvironmentId,
      _topicId: string,
      signal?: AbortSignal,
    ): Promise<TopicStarterSuggestionsResponse> => {
      const seq = ++nextFetchSeq;
      const providerSnapshot = leadProviderInstanceId();
      const modelSnapshot = leadModel();
      fetchCount.update((n) => n + 1);
      return new Promise((resolve, reject) => {
        const makePayload = (label?: string): TopicStarterSuggestionsResponse => ({
          orientation: label ?? `${providerSnapshot}:${modelSnapshot}`,
          suggestions: [
            label ? `${label} A` : `${providerSnapshot} chip A`,
            label ? `${label} B` : `${providerSnapshot} chip B`,
          ],
          source: "generated",
        });
        const timer = setTimeout(() => {
          resolveBySeq.delete(seq);
          resolve(makePayload("Late chip"));
        }, 5000);
        const resolver = (label?: string) => {
          clearTimeout(timer);
          resolveBySeq.delete(seq);
          resolve(makePayload(label));
        };
        resolveBySeq.set(seq, resolver);
        resolvePending.set(() => resolver("Late chip"));
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolveBySeq.delete(seq);
          reject(new Error("aborted"));
        });
      });
    },
  } as unknown as ClientRegistry;

  return (
    <Window id="main" open={true} title="Topic Onboarding Harness">
      <View class="flex flex-col gap-2 p-4">
      <View class="flex-row flex-wrap gap-2">
        <UiButton variant="secondary" size="sm" label="Open T1" testID="switch-t1" onPress={() => activeTopicId.set("topic_1")} />
        <UiButton variant="secondary" size="sm" label="Open T2" testID="switch-t2" onPress={() => activeTopicId.set("topic_2")} />
        <UiButton variant="secondary" size="sm" label="Open T3" testID="switch-t3" onPress={() => activeTopicId.set("topic_3")} />
        <UiButton variant="secondary" size="sm" label="Open T4" testID="switch-t4" onPress={() => activeTopicId.set("topic_4")} />
        <UiButton variant="secondary" size="sm" label="Open T5" testID="switch-t5" onPress={() => activeTopicId.set("topic_5")} />
        <UiButton
          variant="secondary"
          size="sm"
          label="Provider Pi"
          testID="provider-pi"
          onPress={() => {
            leadProviderInstanceId.set("pi");
            leadModel.set("privatehost/flash");
          }}
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Provider Codex"
          testID="provider-codex"
          onPress={() => {
            leadProviderInstanceId.set("codex");
            leadModel.set("gpt-5.4-mini");
          }}
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Type"
          testID="simulate-type"
          onPress={() => {
            draft.set("hello");
            dismissedOpeningKey.set(activeOpeningKey());
          }}
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Clear"
          testID="simulate-clear"
          onPress={() => {
            draft.set("");
          }}
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Resolve Late"
          testID="resolve-late"
          onPress={() => {
            resolvePending()?.();
          }}
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Resolve First"
          testID="resolve-first"
          onPress={() => {
            resolveBySeq.get(1)?.();
          }}
        />
        <UiButton
          variant="secondary"
          size="sm"
          label="Resolve Latest"
          testID="resolve-latest"
          onPress={() => {
            resolveBySeq.get(nextFetchSeq)?.();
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
        leadProviderInstanceId={leadProviderInstanceId()}
        leadModel={leadModel()}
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
