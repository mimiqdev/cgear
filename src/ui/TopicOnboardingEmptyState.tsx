import { cleanup, computed, effect, signal, Text, View } from "nsh";
import { Skeleton } from "nsh-shadcn";

import type {
  EnvironmentId,
  TopicShell,
  TopicStarterSuggestionsResponse,
} from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import {
  buildFallbackTopicOnboarding,
  hasEnoughTopicContextForSuggestions,
  onboardingCacheKey,
  summarizeTopicBrief,
} from "./topicOnboardingLogic";

export interface TopicOnboardingEmptyStateProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  topic: TopicShell;
  sending?: boolean;
  onSelectPrompt: (prompt: string) => void;
}

const MAX_CLIENT_CACHE_ENTRIES = 64;
const starterCache = new Map<string, TopicStarterSuggestionsResponse>();

export function clearTopicOnboardingCacheForTests(): void {
  starterCache.clear();
}

function setCachedSuggestions(
  key: string,
  value: TopicStarterSuggestionsResponse,
): void {
  if (starterCache.size >= MAX_CLIENT_CACHE_ENTRIES) {
    const oldest = starterCache.keys().next().value;
    if (oldest !== undefined) starterCache.delete(oldest);
  }
  starterCache.set(key, value);
}

export function TopicOnboardingEmptyState(props: TopicOnboardingEmptyStateProps) {
  const payload = signal<TopicStarterSuggestionsResponse | null>(null);
  const loading = signal(false);

  const briefPreview = computed(() => summarizeTopicBrief(props.topic.briefMd, 200));

  const cacheKey = computed(() => onboardingCacheKey(props.environmentId, props.topic));

  let requestSeq = 0;
  effect(() => {
    const envId = props.environmentId;
    const topic = props.topic;
    const key = cacheKey();
    const mySeq = ++requestSeq;

    if (!hasEnoughTopicContextForSuggestions(topic.title, topic.briefMd)) {
      loading.set(false);
      payload.set(buildFallbackTopicOnboarding(topic));
      return;
    }

    const cached = starterCache.get(key);
    if (cached !== undefined) {
      loading.set(false);
      payload.set(cached);
      return;
    }

    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    loading.set(true);
    payload.set(null);

    void props.registry
      .fetchTopicStarterSuggestions(envId, topic.id, controller?.signal)
      .then((res) => {
        if (mySeq !== requestSeq) return;
        const valid =
          res && Array.isArray(res.suggestions) && res.suggestions.length >= 2
            ? res
            : buildFallbackTopicOnboarding(topic);
        setCachedSuggestions(key, valid);
        payload.set(valid);
        loading.set(false);
      })
      .catch(() => {
        if (mySeq !== requestSeq) return;
        if (controller?.signal.aborted) return;
        payload.set(buildFallbackTopicOnboarding(topic));
        loading.set(false);
      });

    cleanup(() => {
      controller?.abort();
    });
  });

  const orientationText = computed(
    () => payload()?.orientation ?? buildFallbackTopicOnboarding(props.topic).orientation,
  );

  const chips = computed(() => payload()?.suggestions ?? []);

  return (
    <View
      testID="topic-onboarding-empty-state"
      class="flex flex-col items-center gap-4 py-12 text-center"
    >
      <View class="flex flex-col items-center gap-2 max-w-lg">
        <View class="size-9 items-center justify-center rounded-xl border border-border/70 bg-muted/50">
          <UiIcon name="sparkles" class="size-4 text-foreground/80" />
        </View>
        <Text
          class="text-base font-semibold tracking-tight text-foreground"
          testID="topic-onboarding-title"
        >
          {props.topic.title}
        </Text>
        <If when={briefPreview() !== null}>
          <Text
            class="text-xs leading-relaxed text-muted-foreground"
            testID="topic-onboarding-brief"
          >
            {briefPreview()}
          </Text>
        </If>
        <If when={!loading() && orientationText().length > 0}>
          <Text
            class="text-xs leading-relaxed text-foreground/80"
            testID="topic-onboarding-orientation"
          >
            {orientationText()}
          </Text>
        </If>
      </View>

      <View class="w-full max-w-lg flex flex-col gap-2">
        <If when={loading()}>
          <View
            testID="topic-onboarding-skeleton"
            class="flex flex-col gap-2"
          >
            <Skeleton class="h-8 w-full rounded-lg" />
            <Skeleton class="h-8 w-11/12 self-center rounded-lg" />
            <Skeleton class="h-8 w-4/5 self-center rounded-lg" />
          </View>
        </If>

        <If when={!loading() && chips().length > 0}>
          <View class="flex flex-row flex-wrap items-center justify-center gap-2">
            <Each of={chips()} key={(item) => item}>
              {(item, index) => (
                <View
                  role="button"
                  focusable={!props.sending}
                  testID={`topic-onboarding-chip-${index()}`}
                  accessibilityState={{ disabled: props.sending === true }}
                  onPress={() => {
                    if (props.sending) return;
                    props.onSelectPrompt(item());
                  }}
                  class="rounded-lg border border-border/80 bg-muted/40 px-3 py-1.5 transition hover:border-foreground/30 hover:bg-accent/70 active:opacity-80"
                >
                  <Text class="text-xs font-medium text-foreground/90">
                    {item()}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}
