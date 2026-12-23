import { cleanup, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import type { TaskFolderInspection, ThreadId } from "../contracts";
import type { ClientRegistry } from "../runtime";
import { UiIcon } from "./icons";
import { isSubagentStatusActive, summarizeSubagents } from "./subagents";

const rowClass = "min-h-8 flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

export function ThreadRelationshipsControl(props: {
  registry: ClientRegistry;
  onOpenSubagent: (id: ThreadId | null) => void;
}) {
  const open = signal(false);
  const expanded = signal(false);
  const registry = props.registry;
  effect(() => {
    registry.activeEnvironmentId();
    registry.activeThreadId();
    open.set(false);
    expanded.set(false);
  });
  const inspecting = signal(false);
  const report = signal<TaskFolderInspection | null>(null);
  const failed = signal(false);
  let inspection: AbortController | null = null;
  effect(() => {
    open();
    registry.activeEnvironmentId();
    registry.activeThreadId();
    report.set(null);
    failed.set(false);
    inspecting.set(false);
    cleanup(() => {
      inspection?.abort();
      inspection = null;
    });
  });
  const inspect = async () => {
    const env = registry.activeEnvironmentId();
    const id = registry.activeThreadId();
    if (!env || !id || !open() || inspecting()) return;
    const controller = new AbortController();
    inspection = controller;
    const current = () => inspection === controller && open()
      && registry.activeEnvironmentId() === env && registry.activeThreadId() === id;
    inspecting.set(true);
    report.set(null);
    failed.set(false);
    try {
      const result = await registry.inspectTaskFolder(env, id, controller.signal);
      if (current()) report.set(result);
    } catch {
      if (current()) failed.set(true);
    } finally {
      if (current()) inspecting.set(false);
    }
  };
  const reasons = computed(() => {
    const result = report();
    if (!result) return [];
    return [...result.blockers, ...result.checkouts.flatMap(row =>
      row.blockers.map(reason => (row.path === "." ? "Project root" : row.path) + " · " + reason))];
  });
  const agents = computed(() => summarizeSubagents(
    open() ? registry.activeStore() : null, registry.activeThreadId(),
  ));
  const previousCount = computed(() => agents().totalCount - agents().runningCount);
  const repositories = computed(() => {
    const store = registry.activeStore();
    const id = registry.activeThreadId();
    if (!open() || !store || !id) return [];
    const thread = store.getThreadDetail(id)?.thread ?? store.threads().find(t => t.id === id);
    return thread?.workspace?.repositories ?? [];
  });
  const related = computed(() => {
    const store = registry.activeStore();
    const id = registry.activeThreadId();
    if (!open() || !store || !id) return [];
    const threads = store.threads();
    const current = store.getThreadDetail(id)?.thread ?? threads.find(t => t.id === id);
    const parent = threads.find(t => t.id === current?.lineage.parentThreadId);
    const forks = threads.filter(t =>
      t.lineage.parentThreadId === id && t.lineage.relationshipToParent === "fork",
    );
    return parent ? [parent, ...forks] : forks;
  });
  const showAgent = (id: ThreadId | null) => {
    open.set(false);
    props.onOpenSubagent(id);
  };

  return (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => open.set(next)}
      placement="bottom"
      align="end"
      offset={6}
      popupClass="w-72 overflow-hidden rounded-xl border border-border/80 bg-popover p-2 text-popover-foreground shadow-xl"
      trigger={
        <Button
          testID="header-thread-details"
          accessibilityLabel="Toggle thread details panel"
          selected={open()}
          class="size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          classList={{ "bg-accent": open() }}
        >
          <UiIcon name="squareMenu" class="size-4 tint-muted-foreground" />
        </Button>
      }
    >
      <View class="gap-1" testID="thread-lineage">
        <View class="flex-row items-center px-2 py-1">
          <Text class="flex-1 text-xs font-medium text-muted-foreground">
            {agents().runningCount ? `Lineage · ${agents().runningCount} running` : "Lineage"}
          </Text>
          <If when={agents().totalCount > 0}>
            <Button
              testID="lineage-subagents"
              accessibilityLabel="Open subagents in panel"
              class="flex-row items-center gap-1 rounded-md px-1.5 py-1 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              onPress={() => showAgent(null)}
            >
              <Text class="text-xs font-medium text-foreground">{`Subagents (${agents().totalCount})`}</Text>
              <UiIcon name="panelRight" class="size-3.5 tint-muted-foreground" />
            </Button>
          </If>
        </View>
        <If when={!related().length && !agents().totalCount}>
          <Text class="px-2 py-2 text-xs text-muted-foreground">No related threads</Text>
        </If>
        <Scroll style={{ maxHeight: 216 }}>
          <Each of={related()} key={(t) => t.id}>
            {(thread) => (
              <Button
                testID={`lineage-thread-${thread().id}`}
                class={rowClass}
                onPress={() => {
                  open.set(false);
                  registry.selectThread(thread().id);
                }}
              >
                <UiIcon name="gitFork" class="size-3.5 tint-muted-foreground" />
                <Text class="flex-1 min-w-0 truncate text-xs text-foreground">{thread().title}</Text>
                <Text class="text-xs text-muted-foreground">
                  {thread().lineage.parentThreadId === registry.activeThreadId() ? "Fork" : "Parent"}
                </Text>
              </Button>
            )}
          </Each>
          <Each of={["active", "previous"]} key={(group) => group}>
            {(group) => (
              <View>
                <If when={group() === "previous" && previousCount() > 0}>
                  <Button
                    testID="lineage-previous"
                    class={rowClass}
                    accessibilityState={{ expanded: expanded() }}
                    onPress={() => expanded.set(!expanded())}
                  >
                    <UiIcon name={expanded() ? "chevronDown" : "chevronRight"} class="size-3 tint-muted-foreground" />
                    <Text class="text-xs text-muted-foreground">{`Previous agents (${previousCount()})`}</Text>
                  </Button>
                </If>
                <Each
                  of={group() === "previous" && !expanded() ? [] :
                    agents().entries.filter(entry => isSubagentStatusActive(entry.status) === (group() === "active"))}
                  key={(entry) => entry.id}
                >
                  {(agent) => (
                    <Button
                      class={rowClass}
                      testID={`lineage-agent-${agent().id}`}
                      onPress={() => showAgent(agent().id)}
                    >
                      <View class="size-1.5 rounded-full bg-muted-foreground/50"
                        classList={{ "bg-emerald-500": group() === "active", "bg-amber-500": agent().attentionKind !== null }} />
                      <Text class="flex-1 min-w-0 truncate text-xs text-foreground">{agent().title}</Text>
                      <Text class="text-xs text-muted-foreground">{agent().progressLabel}</Text>
                    </Button>
                  )}
                </Each>
              </View>
            )}
          </Each>
          <If when={repositories().length > 0}>
            <View class="gap-1 px-2 py-1" testID="thread-repositories">
              <Text class="text-xs font-medium text-muted-foreground">
                {`Isolated repositories (${repositories().length})`}
              </Text>
              <Button class={rowClass} testID="task-folder-inspect" disabled={inspecting()}
                onPress={() => void inspect()}>
                <UiIcon name="gitFork" class="size-3.5 tint-muted-foreground" />
                <Text class="text-xs">{inspecting() ? "Checking…" : failed() ? "Retry check" :
                  report() ? "Check again" : "Check cleanup blockers"}</Text>
              </Button>
              <If when={failed()}>
                <Text role="alert" class="text-xs text-destructive">Could not inspect this task folder.</Text>
              </If>
              <If when={report() !== null}>
                <View role="status" testID="task-folder-report" class="gap-1">
                  <Text class="text-xs text-muted-foreground">
                    {reasons().length ? "Reasons to keep this folder" : "No blockers found in local checks"}
                  </Text>
                  <Each of={reasons()} key={(reason) => reason}>
                    {(reason) => <Text class="text-xs select-text">{reason()}</Text>}
                  </Each>
                  <Text class="text-xs text-muted-foreground">Local snapshot only. No files removed.</Text>
                </View>
              </If>
              <Each of={repositories()} key={(path) => path}>
                {(path) => <Text class="text-xs font-mono text-foreground select-text">{path()}</Text>}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </Popover>
  );
}
