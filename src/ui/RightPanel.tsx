import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Tab, Tabs } from "nsh/base";

import type { ClientRegistry } from "../runtime";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import { UiIcon, UiIconButton } from "./icons";
import { describeError, runtimeModeLabel } from "./logic";
import { TerminalTab } from "./TerminalTab";

export type InspectorTab = "changes" | "files" | "terminal" | "peers";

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
  const ready = computed(
    () => environmentId() !== null && store() !== null && threadId() !== null,
  );

  return (
    <View class="h-full min-h-0 flex-col border-l border-border/60 bg-background text-foreground">
      <View class="h-11 shrink-0 border-b border-border/60 bg-background px-2 flex-row items-center justify-between gap-1">
        <Tabs
          orientation="horizontal"
          class="flex-1 min-w-0 flex-row items-center gap-0.5 overflow-hidden"
          accessibilityLabel="Inspector sections"
        >
          <Tab
            selected={activeTab() === "changes"}
            onPress={() => activeTab.set("changes")}
            testID="inspector-tab-changes"
            class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": activeTab() === "changes",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground":
                activeTab() !== "changes",
            }}
          >
            <UiIcon
              name="gitBranch"
              class={
                activeTab() === "changes"
                  ? "size-3 shrink-0 tint-foreground"
                  : "size-3 shrink-0 tint-muted-foreground"
              }
            />
            <Text class="text-xs font-medium">Changes</Text>
          </Tab>
          <Tab
            selected={activeTab() === "files"}
            onPress={() => activeTab.set("files")}
            testID="inspector-tab-files"
            class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": activeTab() === "files",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground":
                activeTab() !== "files",
            }}
          >
            <UiIcon
              name="fileCode"
              class={
                activeTab() === "files"
                  ? "size-3 shrink-0 tint-foreground"
                  : "size-3 shrink-0 tint-muted-foreground"
              }
            />
            <Text class="text-xs font-medium">Files</Text>
          </Tab>
          <Tab
            selected={activeTab() === "terminal"}
            onPress={() => activeTab.set("terminal")}
            testID="inspector-tab-terminal"
            class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": activeTab() === "terminal",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground":
                activeTab() !== "terminal",
            }}
          >
            <UiIcon
              name="terminal"
              class={
                activeTab() === "terminal"
                  ? "size-3 shrink-0 tint-foreground"
                  : "size-3 shrink-0 tint-muted-foreground"
              }
            />
            <Text class="text-xs font-medium">Terminal</Text>
          </Tab>
          <Tab
            selected={activeTab() === "peers"}
            onPress={() => activeTab.set("peers")}
            testID="inspector-tab-peers"
            class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1 transition active:opacity-80"
            classList={{
              "bg-accent text-foreground": activeTab() === "peers",
              "text-muted-foreground hover:bg-accent/50 hover:text-foreground":
                activeTab() !== "peers",
            }}
          >
            <UiIcon
              name="server"
              class={
                activeTab() === "peers"
                  ? "size-3 shrink-0 tint-foreground"
                  : "size-3 shrink-0 tint-muted-foreground"
              }
            />
            <Text class="text-xs font-medium">Peers</Text>
          </Tab>
        </Tabs>
        <If when={props.onClose !== undefined}>
          <UiIconButton
            icon="x"
            size="xs"
            accessibilityLabel="Close inspector"
            onPress={() => props.onClose?.()}
            testID="inspector-close"
          />
        </If>
      </View>

      <If when={ready()}>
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
          <If when={activeTab() === "peers"}>
            <PeersPanel registry={props.registry} />
          </If>
        </View>
      </If>

      <If when={!ready()}>
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-center text-xs text-muted-foreground">
            Select a thread to inspect its changes, files, terminals, and peers.
          </Text>
        </View>
      </If>
    </View>
  );
}

function PeersPanel(props: { registry: ClientRegistry }) {
  const store = computed(() => props.registry.activeStore());
  const environmentId = computed(() => props.registry.activeEnvironmentId());
  const peers = computed(() => store()?.peerLinks() ?? []);
  const loading = signal(false);
  const error = signal<string | null>(null);
  let generation = 0;

  const load = async () => {
    const env = environmentId();
    if (env === null) return;
    const mine = ++generation;
    loading.set(true);
    error.set(null);
    try {
      await props.registry.refreshPeerLinks(env);
    } catch (fetchError) {
      if (mine !== generation) return;
      error.set(describeError(fetchError));
    } finally {
      if (mine === generation) loading.set(false);
    }
  };

  effect(() => {
    const env = environmentId();
    generation += 1;
    error.set(null);
    loading.set(false);
    if (env !== null) {
      void load();
    }
  });

  return (
    <View class="h-full min-h-0 flex-col">
      <View class="shrink-0 h-10 border-b border-border/60 px-2 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <UiIcon name="server" class="size-3.5 shrink-0 tint-muted-foreground" />
          <Text class="text-xs font-medium text-muted-foreground">
            {`Peers (${peers().length})`}
          </Text>
        </View>
        <UiIconButton
          icon="refresh"
          size="xs"
          accessibilityLabel="Refresh peer links"
          disabled={loading()}
          onPress={() => void load()}
          testID="peers-refresh"
        />
      </View>

      <Scroll class="flex-1 min-h-0" contentClass="p-1.5 gap-0.5">
        <If when={error() !== null}>
          <Text class="px-2 py-1 text-xs text-red-700 dark:text-red-300 select-text">
            {error()}
          </Text>
        </If>

        <If when={loading() && peers().length === 0}>
          <Text class="px-2 py-1 text-xs text-muted-foreground">Loading peers…</Text>
        </If>

        <If when={!loading() && peers().length === 0}>
          <Text class="px-2 py-1 text-xs text-muted-foreground">
            No peer links yet. Pair another server from the server menu.
          </Text>
        </If>

        <Each of={peers()} key={(link) => link.id}>
          {(link) => (
            <View class="gap-0.5 rounded-md px-2 py-1.5 hover:bg-accent/40">
              <View class="flex-row items-center gap-2">
                <View
                  class="size-1.5 shrink-0 rounded-full"
                  classList={{
                    "bg-emerald-500": link().revokedAt === undefined,
                    "bg-muted-foreground/40": link().revokedAt !== undefined,
                  }}
                />
                <Text class="flex-1 min-w-0 truncate text-xs font-medium text-foreground">
                  {link().peerName}
                </Text>
                <Text class="shrink-0 text-xs text-muted-foreground/70">
                  {link().revokedAt === undefined ? "Active" : "Revoked"}
                </Text>
              </View>
              <Text class="pl-3.5 truncate text-xs font-mono text-muted-foreground/70">
                {link().peerBaseUrl}
              </Text>
              <Text class="pl-3.5 truncate text-xs text-muted-foreground/60">
                {`Max permission: ${runtimeModeLabel(link().maxRuntimeMode)}`}
              </Text>
            </View>
          )}
        </Each>
      </Scroll>
    </View>
  );
}
