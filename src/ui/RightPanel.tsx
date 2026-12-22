import { computed, effect, signal, Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";

import type { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import { TerminalTab } from "./TerminalTab";
import { UiButton } from "./primitives";

export type InspectorTab = "changes" | "files" | "terminal";

export interface RightPanelProps {
  registry: ClientRegistry;
  onClose?: () => void;
  requestedFilePath?: string | null;
  onClearRequestedFile?: () => void;
}

export function RightPanel(props: RightPanelProps) {
  const activeTab = signal<InspectorTab>("changes");

  effect(() => {
    const requested = props.requestedFilePath ?? null;
    if (requested !== null) activeTab.set("files");
  });

  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const store = computed(() => props.registry.activeStore());
  const threadId = computed(() => props.registry.activeThreadId());
  const activeThread = computed(() => {
    const id = threadId();
    if (id === null) return null;
    const currentStore = store();
    if (currentStore === null) return null;
    const detail = currentStore.activeThreadDetail();
    if (detail !== null && detail.thread.id === id) return detail.thread;
    return currentStore.threads().find((thread) => thread.id === id) ?? null;
  });
  const ready = computed(
    () => environmentId() !== null && store() !== null && threadId() !== null,
  );

  return (
    <View class="h-full min-h-0 flex-col border-l border-border bg-card text-card-foreground">
      <View class="shrink-0 flex-row items-center gap-2 border-b border-border px-3 py-2">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-sm font-medium text-foreground">Inspector</Text>
          <Text class="text-xs text-muted-foreground truncate">
            {activeThread()?.title ?? "No thread selected"}
          </Text>
        </View>
        <If when={props.onClose !== undefined}>
          <UiButton
            size="xs"
            variant="ghost"
            label="Close"
            accessibilityLabel="Close inspector"
            onPress={() => props.onClose?.()}
            testID="inspector-close"
          />
        </If>
      </View>

      <If when={ready()}>
        <View class="flex-1 min-h-0 flex-col">
          <Tabs
            orientation="horizontal"
            class="shrink-0 flex-row items-center gap-1 border-b border-border px-2 py-1"
            accessibilityLabel="Inspector sections"
          >
            <Tab
              selected={activeTab() === "changes"}
              onPress={() => activeTab.set("changes")}
              testID="inspector-tab-changes"
              class="rounded-md px-2.5 py-1 hover:bg-accent"
              classList={{ "bg-primary/10": activeTab() === "changes" }}
            >
              <Text class="text-xs font-medium text-foreground">Changes</Text>
            </Tab>
            <Tab
              selected={activeTab() === "files"}
              onPress={() => activeTab.set("files")}
              testID="inspector-tab-files"
              class="rounded-md px-2.5 py-1 hover:bg-accent"
              classList={{ "bg-primary/10": activeTab() === "files" }}
            >
              <Text class="text-xs font-medium text-foreground">Files</Text>
            </Tab>
            <Tab
              selected={activeTab() === "terminal"}
              onPress={() => activeTab.set("terminal")}
              testID="inspector-tab-terminal"
              class="rounded-md px-2.5 py-1 hover:bg-accent"
              classList={{ "bg-primary/10": activeTab() === "terminal" }}
            >
              <Text class="text-xs font-medium text-foreground">Terminal</Text>
            </Tab>
          </Tabs>

          <View class="flex-1 min-h-0">
            <If when={activeTab() === "changes"}>
              <ChangesTab registry={props.registry} />
            </If>
            <If when={activeTab() === "files"}>
              <FilesTab
                registry={props.registry}
                requestedFilePath={props.requestedFilePath ?? null}
                onFileOpened={() => props.onClearRequestedFile?.()}
              />
            </If>
            <If when={activeTab() === "terminal"}>
              <TerminalTab registry={props.registry} />
            </If>
          </View>
        </View>
      </If>

      <If when={!ready()}>
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-center text-xs text-muted-foreground">
            Select a thread to inspect its changes, files, and terminals.
          </Text>
        </View>
      </If>
    </View>
  );
}
