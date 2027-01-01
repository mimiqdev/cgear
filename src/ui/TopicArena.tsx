import { computed, signal, Text, View } from "nsh";

import type { CandidateEntry, CandidateGroup, DelegatedTaskId, ThreadId } from "../contracts";
import { UiIcon } from "./icons";
import { describeError } from "./logic";
import { UiBadge, UiButton } from "./primitives";
import { stripMarkdownToExcerpt } from "./topicOverviewHelpers";

interface ArenaProps {
  group: CandidateGroup;
  onInspect?: (id: ThreadId, changes?: boolean) => void;
  onPromote: (groupId: string, winner: DelegatedTaskId) => Promise<void>;
}

function verificationLabel(group: CandidateGroup, entry: CandidateEntry) {
  if (entry.verifyResult) return entry.verifyResult.passed ? "Passed" : "Failed";
  if (!group.verifyCommand) return "No check";
  return group.status === "running" ? "Pending" : "No result";
}

export function TopicArena(props: ArenaProps) {
  const pending = signal<DelegatedTaskId | null>(null);
  const error = signal<string | null>(null);

  const promote = async (id: DelegatedTaskId) => {
    pending.set(id);
    error.set(null);
    try {
      await props.onPromote(props.group.groupId, id);
    } catch (err) {
      error.set(describeError(err));
    } finally {
      pending.set(null);
    }
  };

  return (
    <View testID={`arena-${props.group.groupId}`} class="mb-5 gap-3 min-w-0">
      <View class="flex-row flex-wrap items-center gap-2">
        <UiIcon name="target" class="size-4 tint-primary" />
        <Text class="text-sm font-semibold text-foreground">Arena</Text>
        <UiBadge label={props.group.status} tone={props.group.status === "promoted" ? "success" : "info"} />
        <Text class="text-xs text-muted-foreground">
          {() => props.group.promotionPolicy === "manual" ? "Manual promotion" : "Lead can promote"}
        </Text>
        <Text class="font-mono text-[11px] text-muted-foreground">
          {() => `Base ${props.group.baseLayerfsCommitId.slice(0, 10)}`}
        </Text>
      </View>
      <View class="flex-row flex-wrap gap-2">
        <Each of={props.group.entries} key={(e) => e.taskId}>
          {(entry) => {
            const stats = computed(() => entry().diffStats);
            const winner = computed(() => props.group.winnerTaskId === entry().taskId);
            const verify = computed(() => entry().verifyResult);
            const canPromote = computed(() => props.group.status === "ready"
              && entry().status === "completed" && entry().workspaceSnapshot !== null);
            const expanded = signal(false);
            return (
              <View
                testID={`arena-entry-${entry().taskId}`}
                class="grow basis-[260px] min-w-0 gap-2 rounded-md border bg-card p-3"
                classList={{ "border-primary": winner(), "border-border/70": !winner() }}
              >
                <View class="flex-row items-center gap-2">
                  <Text class="flex-1 min-w-0 text-xs font-semibold text-foreground truncate">
                    {() => entry().title}
                  </Text>
                  <UiBadge
                    label={winner() ? "Winner" : entry().eliminated ? "Eliminated" : entry().status}
                    tone={winner() ? "success" : "neutral"}
                  />
                </View>
                <Text class="font-mono text-[11px] text-muted-foreground truncate">
                  {() => entry().modelSelection.model}
                </Text>
                <View class="flex-row flex-wrap gap-2 items-center">
                  <If when={stats() !== null}>
                    <Text class="text-xs tabular-nums text-foreground">{() => `${stats()?.filesChanged} ${stats()?.filesChanged === 1 ? "file" : "files"}`}</Text>
                    <Text class="font-mono text-xs text-emerald-500">{() => `+${stats()?.insertions}`}</Text>
                    <Text class="font-mono text-xs text-red-500">{() => `-${stats()?.deletions}`}</Text>
                  </If>
                  <UiBadge
                    label={verificationLabel(props.group, entry())}
                    tone={verify() === null ? "neutral" : verify()?.passed ? "success" : "danger"}
                  />
                </View>
                <Text class="text-xs text-muted-foreground">
                  {() => stripMarkdownToExcerpt(entry().summary ?? "", 180) || entry().role || entry().status}
                </Text>
                <If when={props.group.verifyCommand !== null}>
                  <UiButton
                    size="xs" variant="ghost"
                    label={expanded() ? "Hide check" : "Show check"}
                    leading={<UiIcon name="terminal" class="size-3 tint-muted-foreground" />}
                    onPress={() => expanded.set(!expanded())}
                  />
                  <If when={expanded()}>
                    <View selectable>
                      <Text class="text-[11px] font-mono text-muted-foreground">
                        {() => [props.group.verifyCommand, verify()?.output].filter(Boolean).join("\n")}
                      </Text>
                    </View>
                  </If>
                </If>
                <View class="mt-auto flex-row flex-wrap gap-1 items-center">
                  <UiButton size="xs" variant="ghost" label="Thread"
                    testID={`arena-inspect-${entry().taskId}`}
                    onPress={() => props.onInspect?.(entry().threadId)} />
                  <If when={!entry().eliminated}>
                    <UiButton size="xs" variant="ghost" label="Diff"
                      leading={<UiIcon name="fileDiff" class="size-3 tint-muted-foreground" />}
                      onPress={() => props.onInspect?.(entry().threadId, true)} />
                  </If>
                  <If when={canPromote()}>
                    <UiButton
                      size="xs" variant="primary" label="Promote Winner"
                      leading={<UiIcon name="check" class="size-3 tint-primary" />}
                      testID={`arena-promote-${entry().taskId}`}
                      disabled={pending() !== null}
                      busy={pending() === entry().taskId}
                      onPress={() => void promote(entry().taskId)}
                    />
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </View>
      <If when={props.group.status === "ready"}>
        <Text class="text-[11px] text-muted-foreground">Promotion keeps one snapshot and removes the other idle sandboxes.</Text>
      </If>
      <If when={error() !== null}>
        <Text class="text-xs text-destructive">{() => error()}</Text>
      </If>
    </View>
  );
}
