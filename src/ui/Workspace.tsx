import { cleanup, computed, effect, signal, Text, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";

import type { ClientRegistry } from "../runtime";
import { clientRegistry } from "../runtime";
import { ApprovalBar } from "./ApprovalBar";
import { ChatComposer } from "./ChatComposer";
import { ChatHeader } from "./ChatHeader";
import { CommandPalette } from "./CommandPalette";
import { HandoffDialog } from "./HandoffDialog";
import { connectionMeta, describeError } from "./logic";
import { PairingDialog } from "./PairingDialog";
import { RightPanel } from "./RightPanel";
import { SettingsDialog } from "./SettingsDialog";
import { Sidebar } from "./Sidebar";
import { Timeline, type QuotedSnippet } from "./Timeline";
import { UiBadge, UiButton } from "./primitives";

export interface WorkspaceProps {
  registry?: ClientRegistry;
}

const INSPECTOR_NARROW_BREAKPOINT = 1000;

export function Workspace(props: WorkspaceProps) {
  const registry = props.registry ?? clientRegistry;
  const sidebarWidth = signal(280);
  const sidebarOpen = signal(true);
  const inspectorWidth = signal(380);
  const inspectorOpen = signal(windowSize().width >= INSPECTOR_NARROW_BREAKPOINT);
  const pairingOpen = signal(false);
  const handoffOpen = signal(false);
  const commandPaletteOpen = signal(false);
  const settingsOpen = signal(false);
  const requestedFilePath = signal<string | null>(null);
  const pendingQuote = signal<QuotedSnippet | null>(null);
  const initError = signal<string | null>(null);

  const openFileInInspector = (path: string) => {
    requestedFilePath.set(path);
    inspectorOpen.set(true);
  };

  let lastNarrow = windowSize().width < INSPECTOR_NARROW_BREAKPOINT;
  effect(() => {
    const narrow = windowSize().width < INSPECTOR_NARROW_BREAKPOINT;
    if (narrow && !lastNarrow) inspectorOpen.set(false);
    lastNarrow = narrow;
  });

  const environments = computed(() => registry.environments());
  const activeStore = computed(() => registry.activeStore());
  const activeThread = computed(() => {
    const threadId = registry.activeThreadId();
    if (threadId === null) return null;
    const store = activeStore();
    if (store === null) return null;
    const detail = store.activeThreadDetail();
    if (detail !== null && detail.thread.id === threadId) return detail.thread;
    return store.threads().find((thread) => thread.id === threadId) ?? null;
  });

  effect(() => {
    void registry.init().catch((error) => initError.set(describeError(error)));
  });

  // Global keyboard shortcuts when running in web/browser hosts.
  const win = globalThis as unknown as {
    addEventListener?: (type: string, fn: (event: unknown) => void) => void;
    removeEventListener?: (type: string, fn: (event: unknown) => void) => void;
  };
  if (typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
    const onKeyDown = (raw: unknown) => {
      const event = raw as {
        key?: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        preventDefault?: () => void;
      };
      const mod = Boolean(event.metaKey || event.ctrlKey);
      const key = (event.key ?? "").toLowerCase();
      if (mod && key === "k") {
        event.preventDefault?.();
        commandPaletteOpen.update((open) => !open);
        return;
      }
      if (mod && key === ",") {
        event.preventDefault?.();
        settingsOpen.update((open) => !open);
        return;
      }
      if (mod && key === "b") {
        event.preventDefault?.();
        sidebarOpen.update((open) => !open);
        return;
      }
      if (
        key === "escape" &&
        !commandPaletteOpen() &&
        !settingsOpen() &&
        !pairingOpen() &&
        !handoffOpen()
      ) {
        const envId = registry.activeEnvironmentId();
        const thread = activeThread();
        if (
          envId !== null &&
          thread !== null &&
          thread.activeRunId !== null &&
          (thread.status === "running" || thread.status === "waiting_approval")
        ) {
          void registry
            .dispatchCommand(envId, {
              type: "runInterrupt",
              threadId: thread.id,
              runId: thread.activeRunId,
              reason: "Stopped via Esc shortcut.",
            })
            .catch(() => undefined);
        }
      }
    };
    win.addEventListener("keydown", onKeyDown);
    cleanup(() => win.removeEventListener?.("keydown", onKeyDown));
  }

  let wasEmpty = false;
  effect(() => {
    const ready = registry.initialized();
    const count = environments().length;
    const isEmpty = ready && count === 0;
    if (isEmpty && !wasEmpty) {
      pairingOpen.set(true);
    }
    wasEmpty = isEmpty;
  });

  const attemptedModelLoads = new Set<string>();
  effect(() => {
    const environmentId = registry.activeEnvironmentId();
    const store = activeStore();
    if (environmentId === null || store === null) return;
    if (store.connectionState() !== "connected") return;
    const providers = store.providers();
    const modelsByProvider = store.modelsByProvider();
    for (const provider of providers) {
      if (!provider.enabled) continue;
      const key = `${environmentId}:${provider.instanceId}`;
      if (attemptedModelLoads.has(key)) continue;
      if ((modelsByProvider[provider.instanceId]?.length ?? 0) > 0) continue;
      if ((provider.models?.length ?? 0) > 0) continue;
      attemptedModelLoads.add(key);
      void registry.loadModels(environmentId, provider.instanceId).catch(() => {
        attemptedModelLoads.delete(key);
      });
    }
  });

  return (
    <View class="flex-1 flex-col bg-background text-foreground">
      <If when={initError()}>
        {(error) => (
          <View class="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-2">
            <Text class="text-xs text-red-700 dark:text-red-300">
              {`Failed to initialize workspace state: ${error()}`}
            </Text>
          </View>
        )}
      </If>

      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1 min-h-0"
        handleClass="bg-border group-hover:bg-ring group-active:bg-primary"
        handleAccessibilityLabel="Resize sidebar"
      >
        <ResizablePanel
          size={sidebarWidth()}
          minSize={230}
          maxSize={420}
          fixed
          visible={sidebarOpen()}
          onResize={({ size }) => sidebarWidth.set(size)}
          class="h-full"
        >
          <Sidebar
            registry={registry}
            onOpenPairing={() => pairingOpen.set(true)}
            onOpenCommandPalette={() => commandPaletteOpen.set(true)}
            onOpenSettings={() => settingsOpen.set(true)}
          />
        </ResizablePanel>

        <ResizablePanel class="h-full min-w-0">
          <View class="h-full flex-1 flex-col min-w-0 bg-background">
            <ChatHeader
              registry={registry}
              inspectorOpen={inspectorOpen()}
              onToggleInspector={() => inspectorOpen.update((open) => !open)}
              onOpenHandoff={() => handoffOpen.set(true)}
              onOpenCommandPalette={() => commandPaletteOpen.set(true)}
            />

            <If when={!registry.initialized()}>
              <View class="flex-1 items-center justify-center p-8">
                <Text class="text-sm text-muted-foreground">Starting workspace…</Text>
              </View>
            </If>

            <If when={registry.initialized() && activeThread() !== null}>
              <Timeline
                registry={registry}
                onOpenFile={openFileInInspector}
                onQuoteText={(quote) => pendingQuote.set(quote)}
              />
              <ApprovalBar registry={registry} />
              <ChatComposer
                registry={registry}
                pendingQuote={pendingQuote()}
                onClearQuote={() => pendingQuote.set(null)}
              />
            </If>

            <If when={registry.initialized() && activeThread() === null}>
              <WorkspaceEmpty
                registry={registry}
                onOpenPairing={() => pairingOpen.set(true)}
              />
            </If>
          </View>
        </ResizablePanel>

        <ResizablePanel
          size={inspectorWidth()}
          minSize={300}
          maxSize={640}
          fixed
          visible={inspectorOpen()}
          onResize={({ size }) => inspectorWidth.set(size)}
          class="h-full"
        >
          <If when={inspectorOpen()}>
            <RightPanel
              registry={registry}
              onClose={() => inspectorOpen.set(false)}
              requestedFilePath={requestedFilePath()}
              onClearRequestedFile={() => requestedFilePath.set(null)}
            />
          </If>
        </ResizablePanel>
      </ResizablePanelGroup>

      <PairingDialog
        registry={registry}
        open={pairingOpen()}
        onOpenChange={(open) => pairingOpen.set(open)}
      />
      <HandoffDialog
        registry={registry}
        open={handoffOpen()}
        onOpenChange={(open) => handoffOpen.set(open)}
      />
      <CommandPalette
        registry={registry}
        open={commandPaletteOpen()}
        onOpenChange={(open) => commandPaletteOpen.set(open)}
        onOpenPairing={() => pairingOpen.set(true)}
        onToggleInspector={() => inspectorOpen.update((open) => !open)}
        onOpenSettings={() => settingsOpen.set(true)}
      />
      <SettingsDialog
        registry={registry}
        open={settingsOpen()}
        onOpenChange={(open) => settingsOpen.set(open)}
        onOpenPairing={() => {
          settingsOpen.set(false);
          pairingOpen.set(true);
        }}
      />
    </View>
  );
}

interface WorkspaceEmptyProps {
  registry: ClientRegistry;
  onOpenPairing: () => void;
}

function WorkspaceEmpty(props: WorkspaceEmptyProps) {
  const environments = computed(() => props.registry.environments());
  const store = computed(() => props.registry.activeStore());
  const connectionState = computed(() => store()?.connectionState() ?? "disconnected");
  const connectionStatus = computed(() => connectionMeta(connectionState()));
  const projects = computed(() => store()?.projects() ?? []);
  const activeProjectTitle = computed(() => {
    const projectId = props.registry.activeProjectId();
    if (projectId === null) return null;
    return projects().find((project) => project.id === projectId)?.title ?? null;
  });

  return (
    <View class="flex-1 min-h-0 items-center justify-center p-8">
      <View class="w-full max-w-md items-center gap-3 rounded-xl border border-dashed border-border bg-card px-6 py-8">
        <If when={environments().length === 0}>
          <Text class="text-base font-semibold text-foreground">Pair an mmq-server</Text>
          <Text class="text-center text-sm text-muted-foreground">
            Connect to a server by direct IP and one-time invite code. For this machine, loopback
            127.0.0.1:7319 works out of the box.
          </Text>
          <View class="pt-1">
            <UiButton
              variant="primary"
              size="md"
              label="Pair server"
              onPress={props.onOpenPairing}
              testID="empty-pair-server"
            />
          </View>
        </If>

        <If when={environments().length > 0 && projects().length === 0}>
          <Text class="text-base font-semibold text-foreground">
            {connectionState() === "connected" ? "No projects yet" : "Waiting for server…"}
          </Text>
          <Text class="text-center text-sm text-muted-foreground">
            {connectionState() === "connected"
              ? "Add a project in the sidebar with its title and workspace path, then start a thread."
              : "The workspace will load projects and threads once the environment connects."}
          </Text>
          <UiBadge label={connectionStatus().label} tone={connectionStatus().tone} />
          <View class="pt-1">
            <UiButton
              variant="secondary"
              size="md"
              label="Environments"
              onPress={props.onOpenPairing}
            />
          </View>
        </If>

        <If when={projects().length > 0}>
          <Text class="text-base font-semibold text-foreground">
            {activeProjectTitle() !== null
              ? `Select a thread in ${activeProjectTitle()}`
              : "Select a thread"}
          </Text>
          <Text class="text-center text-sm text-muted-foreground">
            Choose a thread from the sidebar, or press New on a project to start a fresh
            conversation.
          </Text>
        </If>
      </View>
    </View>
  );
}
