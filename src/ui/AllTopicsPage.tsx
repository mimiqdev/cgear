import { Scroll, Text, View, computed, signal } from "nsh";
import { Input } from "nsh/base";
import { Badge, toast } from "nsh-shadcn";

import type { EnvironmentId, TopicId } from "../contracts";
import type { ClientRegistry } from "../runtime/registry";
import {
  buildAllTopicRows,
  filterAllTopicRows,
  type AllTopicRow,
  type AllTopicsFilter,
} from "./allTopicsLogic";
import { UiIcon } from "./icons";
import { describeError, dispatchChecked } from "./logic";
import { UiButton } from "./primitives";

export interface AllTopicsPageProps {
  registry: ClientRegistry;
  onOpenTopicOverview: (environmentId: EnvironmentId, topicId: TopicId) => void;
  onOpenTopicNeedsYou: (
    environmentId: EnvironmentId,
    topicId: TopicId,
    topicTitle: string,
  ) => void;
  onBackToChat: () => void;
  titleBarLeftInset?: number;
  titleBarRightInset?: number;
}

export function AllTopicsPage(props: AllTopicsPageProps) {
  const filter = signal<AllTopicsFilter>("active");
  const query = signal("");
  const restoringKey = signal<string | null>(null);

  const multiEnv = computed(() => props.registry.environments().length > 1);

  const allRows = computed<AllTopicRow[]>(() => {
    const envs = props.registry.environments().map((env) => {
      const store = props.registry.getStore(env.environmentId);
      return {
        environmentId: env.environmentId,
        environmentName: env.displayName || env.environmentId,
        topics: store?.topics() ?? [],
        projects: store?.projects() ?? [],
        threads: store?.threads() ?? [],
      };
    });
    return buildAllTopicRows(envs, props.registry.getAllPendingAttention());
  });

  const visibleRows = computed<AllTopicRow[]>(() =>
    filterAllTopicRows(allRows(), filter(), query()),
  );

  const activeCount = computed(
    () => allRows().filter((r) => r.topic.status !== "archived" && !r.topic.archivedAt).length,
  );
  const archivedCount = computed(() => allRows().length - activeCount());

  async function handleRestoreTopic(row: AllTopicRow): Promise<void> {
    if (restoringKey() !== null) return;
    restoringKey.set(row.key);
    try {
      await dispatchChecked(props.registry, row.environmentId, {
        type: "topicUpdate",
        topicId: row.topic.id,
        expectedRevision: row.topic.revision,
        status: "active",
      });
      toast.success(`Restored Topic "${row.topic.title}"`);
    } catch (err) {
      toast.error(describeError(err));
    } finally {
      restoringKey.set(null);
    }
  }

  return (
    <View testID="all-topics-page" class="flex-1 min-h-0 flex-col bg-background">
      {/* Compact desktop IDE pane header (h-11) */}
      <View
        class="h-11 shrink-0 flex-row items-center justify-between gap-2 border-b border-border/70 px-4"
        style={{
          paddingLeft: (props.titleBarLeftInset ?? 0) + 16,
          paddingRight: (props.titleBarRightInset ?? 0) + 16,
        }}
      >
        <View class="flex-row items-center gap-2 min-w-0">
          <UiIcon name="folder" class="size-4 shrink-0 tint-foreground" />
          <Text class="text-sm font-semibold text-foreground">All Topics</Text>
          <Badge variant="secondary" label={`${visibleRows().length}`} />
        </View>
        <UiButton
          variant="ghost"
          size="xs"
          label="Back to Chat"
          onPress={props.onBackToChat}
          testID="all-topics-back"
        />
      </View>

      {/* Filter bar */}
      <View class="shrink-0 flex-row items-center justify-between gap-3 border-b border-border/50 px-4 py-2">
        <View class="flex-row items-center gap-1 rounded-md border border-border/70 bg-muted/40 p-0.5">
          <UiButton
            variant={filter() === "active" ? "secondary" : "ghost"}
            selected={filter() === "active"}
            size="xs"
            label={`Active (${activeCount()})`}
            class="text-[11px]"
            testID="all-topics-filter-active"
            onPress={() => filter.set("active")}
          />
          <UiButton
            variant={filter() === "archived" ? "secondary" : "ghost"}
            selected={filter() === "archived"}
            size="xs"
            label={`Archived (${archivedCount()})`}
            class="text-[11px]"
            testID="all-topics-filter-archived"
            onPress={() => filter.set("archived")}
          />
          <UiButton
            variant={filter() === "all" ? "secondary" : "ghost"}
            selected={filter() === "all"}
            size="xs"
            label={`All (${allRows().length})`}
            class="text-[11px]"
            testID="all-topics-filter-all"
            onPress={() => filter.set("all")}
          />
        </View>
        <Input
          class="h-7 w-64 text-xs"
          placeholder="Filter by title, repo, or machine…"
          value={query()}
          onChange={({ value }) => query.set(value)}
          testID="all-topics-search"
        />
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="mx-auto w-full max-w-4xl flex-col gap-2 px-5 py-4">
        <If when={visibleRows().length === 0}>
          <View class="flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-12">
            <Text class="text-sm font-medium text-muted-foreground">No matching Topics</Text>
            <Text class="text-xs text-muted-foreground/80">
              Create a Topic from the sidebar or adjust your filter above.
            </Text>
          </View>
        </If>

        <Each of={visibleRows()} key={(r) => r.key}>
          {(row) => {
            const isArchived = computed(
              () => row().topic.status === "archived" || Boolean(row().topic.archivedAt),
            );
            return (
              <View
                testID={`all-topics-row-${row().topic.id}`}
                class="flex-row items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3 hover:bg-accent/30"
              >
                <View
                  role="button"
                  focusable
                  onPress={() => props.onOpenTopicOverview(row().environmentId, row().topic.id)}
                  class="flex-1 min-w-0 flex-col gap-1"
                  testID={`all-topics-open-${row().topic.id}`}
                >
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Text class="truncate text-sm font-semibold text-foreground">
                      {row().topic.title}
                    </Text>
                    <If when={isArchived()}>
                      <Badge variant="outline" label="Archived" />
                    </If>
                    <If when={!isArchived() && row().topic.automationPaused}>
                      <Badge variant="secondary" label="Paused" />
                    </If>
                    <If when={multiEnv()}>
                      <Badge variant="outline" label={row().environmentName} />
                    </If>
                  </View>
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Text class="text-xs text-muted-foreground">
                      {row().projectTitles.length > 0
                        ? row().projectTitles.join(" · ")
                        : "Scratch only"}
                    </Text>
                    <Text class="text-xs text-muted-foreground/60">·</Text>
                    <Text class="text-xs text-muted-foreground">
                      {row().runningWorkers > 0
                        ? `${row().runningWorkers} running / ${row().totalWorkers} workers`
                        : `${row().totalWorkers} workers`}
                    </Text>
                  </View>
                </View>

                <View class="flex-row items-center gap-2 shrink-0">
                  <If when={row().needsYouCount > 0}>
                    <UiButton
                      variant={row().hasHighAttention ? "danger" : "secondary"}
                      size="xs"
                      label={`${row().needsYouCount} Needs You`}
                      testID={`all-topics-needs-you-${row().topic.id}`}
                      onPress={() =>
                        props.onOpenTopicNeedsYou(
                          row().environmentId,
                          row().topic.id,
                          row().topic.title,
                        )
                      }
                    />
                  </If>
                  <If when={isArchived()}>
                    <UiButton
                      variant="secondary"
                      size="xs"
                      label={restoringKey() === row().key ? "Restoring..." : "Restore"}
                      disabled={restoringKey() !== null}
                      testID={`all-topics-restore-${row().topic.id}`}
                      onPress={() => void handleRestoreTopic(row())}
                    />
                  </If>
                  <UiButton
                    variant="ghost"
                    size="xs"
                    label="Overview"
                    onPress={() => props.onOpenTopicOverview(row().environmentId, row().topic.id)}
                  />
                </View>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}
