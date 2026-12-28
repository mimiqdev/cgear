import { cleanup, computed, effect, signal, Text, untracked, View } from "nsh";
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
  isSlashCommandPrompt,
  onboardingCacheKey,
  shouldApplyOnboardingResponse,
  summarizeTopicBrief,
  TopicOnboardingCache,
  type BoundProjectIdentity,
  type StarterPromptSendRequest,
} from "./topicOnboardingLogic";

export interface TopicOnboardingEmptyStateProps {
  registry: ClientRegistry;
  environmentId: EnvironmentId;
  topic: TopicShell;
  leadProviderInstanceId?: string | null;
  leadModel?: string | null;
  sending?: boolean;
  dismissed?: boolean;
  onSelectPrompt: (request: StarterPromptSendRequest) => void;
}

const starterCache = new TopicOnboardingCache();

export function TopicOnboardingEmptyState(props: TopicOnboardingEmptyStateProps) {
  const payload = signal<TopicStarterSuggestionsResponse | null>(null);
  const loading = signal(false);

  const briefPreview = computed(() => summarizeTopicBrief(props.topic.briefMd, 200));

  // Align client cache key with exact server prompt inputs (including bound project titles).
  const boundProjects = computed<BoundProjectIdentity[]>(() => {
    const store = props.registry.getStore(props.environmentId);
    const projects = store?.projects() ?? [];
    const bindings = props.topic.projects ?? [];
    return bindings.map((binding) => {
      const match = projects.find((p) => p.id === binding.projectId);
      return {
        projectId: binding.projectId,
        title: match?.title ?? binding.projectId,
      };
    });
  });

  const effectiveLeadIdentity = computed(() => {
    if (props.leadProviderInstanceId !== undefined || props.leadModel !== undefined) {
      return {
        providerInstanceId: props.leadProviderInstanceId ?? null,
        model: props.leadModel ?? null,
      };
    }
    const store = props.registry.getStore(props.environmentId);
    const leadThread = store?.threads?.().find((t) => t.id === props.topic.leadThreadId);
    return {
      providerInstanceId: leadThread?.providerInstanceId ?? null,
      model: leadThread?.modelSelection?.model ?? null,
    };
  });

  // Track primitive key including live Lead provider/model so switching provider/model
  // cancels stale in-flight requests and never serves cached suggestions across providers.
  const requestKey = computed(() =>
    onboardingCacheKey(
      props.environmentId,
      props.topic,
      boundProjects(),
      effectiveLeadIdentity(),
    ),
  );
  const hasContext = computed(() =>
    hasEnoughTopicContextForSuggestions(props.topic.title, props.topic.briefMd),
  );

  let requestSeq = 0;
  effect(() => {
    const key = requestKey();
    const eligible = hasContext();
    const isDismissed = props.dismissed === true;
    const mySeq = ++requestSeq;

    if (isDismissed) {
      loading.set(false);
      payload.set(null);
      return;
    }

    const envId = untracked(() => props.environmentId);
    const topic = untracked(() => props.topic);

    if (!eligible) {
      loading.set(false);
      payload.set(buildFallbackTopicOnboarding(topic));
      return;
    }

    const cached = starterCache.get(key);
    if (cached !== null) {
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
        if (
          !shouldApplyOnboardingResponse({
            mySeq,
            currentSeq: requestSeq,
            aborted: controller?.signal.aborted === true,
            dismissed: props.dismissed === true,
          })
        ) {
          return;
        }
        const safeSuggestions =
          res && Array.isArray(res.suggestions)
            ? res.suggestions.filter((s) => typeof s === "string" && s.trim() !== "" && !isSlashCommandPrompt(s))
            : [];
        const valid =
          safeSuggestions.length >= 2
            ? { ...res, suggestions: safeSuggestions.slice(0, 3) }
            : buildFallbackTopicOnboarding(topic);
        starterCache.set(key, valid);
        payload.set(valid);
        loading.set(false);
      })
      .catch(() => {
        if (
          !shouldApplyOnboardingResponse({
            mySeq,
            currentSeq: requestSeq,
            aborted: controller?.signal.aborted === true,
            dismissed: props.dismissed === true,
          })
        ) {
          return;
        }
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
    <If when={props.dismissed !== true}>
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
              <Each
                of={chips()}
                key={(item) =>
                  JSON.stringify([props.environmentId, props.topic.leadThreadId, item])
                }
              >
                {(item, index) => (
                  <View
                    role="button"
                    focusable={!props.sending}
                    testID={`topic-onboarding-chip-${index()}`}
                    accessibilityState={{ disabled: props.sending === true }}
                    onPress={() => {
                      if (props.sending) return;
                      props.onSelectPrompt({
                        environmentId: props.environmentId,
                        threadId: props.topic.leadThreadId,
                        prompt: item(),
                      });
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
    </If>
  );
}
