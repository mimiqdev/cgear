import { computed, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ClientRegistry } from "../runtime";
import {
  connectionMeta,
  defaultThinkingForModel,
  environmentById,
  findModelInfoForSelection,
  formatHostPort,
  modelLabelForSelection,
  runtimeModeLabel,
  thinkingLabel,
  threadStatusMeta,
} from "./logic";
import { UiBadge, UiButton } from "./primitives";

export interface ChatHeaderProps {
  registry: ClientRegistry;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  onOpenHandoff?: () => void;
}

export function ChatHeader(props: ChatHeaderProps) {
  const store = computed(() => props.registry.activeStore());
  const environments = computed(() => props.registry.environments());
  const activeEnvironment = computed(() =>
    environmentById(environments(), props.registry.activeEnvironmentId()),
  );
  const activeEnvironmentHost = computed(() => {
    const environment = activeEnvironment();
    return environment === null ? null : formatHostPort(environment);
  });
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const threads = computed(() => store()?.threads() ?? []);
  const detail = computed(() => store()?.activeThreadDetail() ?? null);
  const activeThread = computed(() => {
    const threadId = props.registry.activeThreadId();
    if (threadId === null) return null;
    const currentDetail = detail();
    if (currentDetail !== null && currentDetail.thread.id === threadId) {
      return currentDetail.thread;
    }
    return threads().find((thread) => thread.id === threadId) ?? null;
  });
  const project = computed(() => {
    const thread = activeThread();
    if (thread === null) return null;
    return store()?.projects().find((entry) => entry.id === thread.projectId) ?? null;
  });
  const parentId = computed(() => activeThread()?.lineage.parentThreadId ?? null);
  const parentThread = computed(() => {
    const id = parentId();
    if (id === null) return null;
    return threads().find((thread) => thread.id === id) ?? null;
  });
  const delegationText = computed(() => {
    const thread = activeThread();
    const id = thread?.lineage.parentThreadId ?? null;
    if (thread === null || id === null) return null;
    const origin = parentThread()?.title ?? `thread ${id.slice(0, 8)}`;
    if (thread.lineage.relationshipToParent === "subagent") {
      return `Subagent delegated from ${origin}`;
    }
    if (thread.lineage.relationshipToParent === "fork") {
      return `Forked from ${origin}`;
    }
    return `Delegated from ${origin}`;
  });
  const status = computed(() => {
    const thread = activeThread();
    return thread === null ? null : threadStatusMeta(thread.status);
  });
  const branch = computed(() => activeThread()?.workspace?.branch ?? null);
  const linkOrigin = computed(() => activeThread()?.linkOrigin ?? null);
  const handoff = computed(() => activeThread()?.handoff ?? null);
  const modelSummary = computed(() => {
    const thread = activeThread();
    if (thread === null) return "";
    return modelLabelForSelection(store(), thread.modelSelection);
  });
  const thinkingSummary = computed(() => {
    const thread = activeThread();
    if (thread === null) return null;
    const explicit = thread.modelSelection.options?.find((entry) => entry.id === "thinking");
    if (explicit !== undefined && typeof explicit.value === "string") {
      return thinkingLabel(explicit.value);
    }
    const fallback = defaultThinkingForModel(
      findModelInfoForSelection(store(), thread.modelSelection),
    );
    return fallback === null ? null : thinkingLabel(fallback);
  });

  const goToParent = () => {
    const id = parentId();
    if (id !== null) props.registry.selectThread(id);
  };

  return (
    <View class="shrink-0 border-b border-border bg-background">
      <View class="gap-1.5 px-4 py-2.5">
        <View class="flex-row flex-wrap items-center gap-2">
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <If when={project() !== null}>
              <Text class="text-xs text-muted-foreground truncate">
                {project()?.title}
              </Text>
              <Text class="text-xs text-muted-foreground">/</Text>
            </If>
            <If when={parentId() !== null}>
              <Button
                onPress={goToParent}
                accessibilityLabel="Go to parent thread"
                class="rounded-sm px-1 hover:bg-accent"
              >
                <Text class="text-xs text-muted-foreground">
                  {parentThread()?.title ?? "Parent thread"}
                </Text>
              </Button>
              <Text class="text-xs text-muted-foreground">/</Text>
            </If>
            <Text class="text-sm font-semibold text-foreground truncate">
              {activeThread()?.title ?? "mmq-studio"}
            </Text>
            <If when={status() !== null}>
              <UiBadge label={status()?.label ?? ""} tone={status()?.tone} />
            </If>
            <If when={branch()}>
              {(branchName) => (
                <UiBadge label={branchName()} tone="neutral" testID="header-branch" />
              )}
            </If>
            <If when={linkOrigin()}>
              {(origin) => (
                <UiBadge
                  label={origin().fenced ? "Linked · fenced" : "Linked"}
                  tone={origin().fenced ? "warning" : "info"}
                  testID="header-link-origin"
                />
              )}
            </If>
            <If when={handoff()}>
              {(record) => (
                <UiBadge
                  label="Handoff"
                  tone={
                    record().status === "failed"
                      ? "danger"
                      : record().status === "released" || record().status === "adopted"
                        ? "success"
                        : "warning"
                  }
                  testID="header-handoff"
                />
              )}
            </If>
            <If when={(activeThread()?.archivedAt ?? null) !== null}>
              <UiBadge label="Archived" tone="neutral" />
            </If>
          </View>

          <View class="flex-row items-center gap-2 rounded-md border border-border bg-card px-2 py-1">
            <View class="gap-0 min-w-0">
              <Text class="text-xs font-medium text-foreground truncate">
                {activeEnvironment()?.displayName ?? "No server"}
              </Text>
              <If when={activeEnvironmentHost()}>
                {(host) => <Text class="text-xs text-muted-foreground">{host()}</Text>}
              </If>
            </View>
            <If when={activeEnvironment() !== null}>
              <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
            </If>
          </View>
          <UiButton
            size="sm"
            variant={props.inspectorOpen === true ? "primary" : "secondary"}
            selected={props.inspectorOpen === true}
            label={props.inspectorOpen === true ? "Hide inspector" : "Inspector"}
            accessibilityLabel="Toggle inspector panel"
            onPress={() => props.onToggleInspector?.()}
            testID="toggle-inspector"
          />
        </View>

        <If when={activeThread() !== null}>
          <View class="flex-row flex-wrap items-center gap-2">
            <If when={delegationText() !== null}>
              <UiButton
                size="xs"
                variant="secondary"
                label="Back to parent"
                onPress={goToParent}
                testID="back-to-parent"
              />
              <Text class="text-xs text-muted-foreground">{delegationText()}</Text>
            </If>
            <View class="flex-1" />
            <Text class="text-xs text-muted-foreground">{`Model: ${modelSummary()}`}</Text>
            <If when={thinkingSummary() !== null}>
              <Text class="text-xs text-muted-foreground">{`· Thinking: ${thinkingSummary()}`}</Text>
            </If>
            <Text class="text-xs text-muted-foreground">
              {`· Permission: ${runtimeModeLabel(
                activeThread()?.runtimeMode ?? "approval-required",
              )}`}
            </Text>
            <UiButton
              size="xs"
              variant="secondary"
              label="Handoff"
              accessibilityLabel="Open thread handoff dialog"
              onPress={() => props.onOpenHandoff?.()}
              testID="open-handoff"
            />
          </View>
          <If when={handoff()?.status === "released"}>
            <View
              testID="header-readonly-banner"
              class="flex-row items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5"
            >
              <UiBadge label="Read-only" tone="warning" />
              <Text class="flex-1 text-xs text-amber-800 dark:text-amber-200">
                {`This thread was released to ${handoff()?.targetEnvironmentId ?? "another host"} and is read-only on this host.`}
              </Text>
            </View>
          </If>
        </If>
      </View>
    </View>
  );
}
