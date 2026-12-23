import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ThreadDetail, ThreadShell, TurnItem } from "../contracts";
import { ClientRegistry } from "../runtime";
import { Timeline } from "./Timeline";
import { TimelineMinimap } from "./TimelineMinimap";
import { deriveTimelineMinimapItems } from "./timelineMinimap";

function makeThreadShell(id: string, title: string, itemCount: number): ThreadShell {
  const now = "2026-12-23T00:00:00Z";
  return {
    id,
    projectId: "proj-1",
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    status: "idle",
    activeRunId: null,
    latestRunId: null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount,
    lastError: null,
    latestMessagePreview: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  };
}

function makeTurnPair(threadId: string, index: number, prefix: string): TurnItem[] {
  const pad = String(index).padStart(2, "0");
  return [
    {
      type: "user_message",
      id: `${threadId}-u-${pad}`,
      threadId,
      runId: `${threadId}-r-${pad}`,
      createdBy: "user",
      creationSource: "client",
      text: `${prefix} question ${pad}`,
      createdAt: "2026-12-23T00:00:00Z",
    },
    {
      type: "assistant_message",
      id: `${threadId}-a-${pad}`,
      threadId,
      runId: `${threadId}-r-${pad}`,
      text: `${prefix} reply **${pad}** with extra details for preview testing.`,
      streaming: false,
      createdAt: "2026-12-23T00:00:01Z",
      updatedAt: "2026-12-23T00:00:01Z",
    },
  ];
}

function makeDetail(
  thread: ThreadShell,
  items: TurnItem[],
  options?: { hasEarlierItems?: boolean; totalItemCount?: number; earliestLoadedItemId?: string },
): ThreadDetail {
  return {
    thread,
    runs: [],
    items,
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    hasEarlierItems: options?.hasEarlierItems ?? false,
    totalItemCount: options?.totalItemCount ?? items.length,
    earliestLoadedItemId: options?.earliestLoadedItemId ?? items[0]?.id,
    seq: 2,
  };
}

function StandaloneMinimapHarness() {
  const turns = signal(
    deriveTimelineMinimapItems(
      Array.from({ length: 10 }, (_, idx) => makeTurnPair("solo", idx + 1, "Solo")).flat(),
    ),
  );
  const currentIndex = signal<number | null>(9);
  const atEnd = signal(true);
  const resetKey = signal("solo-a");
  const lastSelect = signal("none");
  const escapeCount = signal(0);

  return (
    <View class="flex-1 flex-col bg-background p-4 gap-3">
      <View class="flex-row flex-wrap items-center gap-2">
        <Button testID="solo-focus-start" onPress={() => undefined}>
          <Text>Start</Text>
        </Button>
        <Button
          testID="solo-switch-thread"
          onPress={() => {
            resetKey.set(resetKey() === "solo-a" ? "solo-b" : "solo-a");
            currentIndex.set(0);
            atEnd.set(false);
          }}
        >
          <Text>Switch</Text>
        </Button>
        <Text testID="solo-last-select">{`select:${lastSelect()}`}</Text>
        <Text testID="solo-escape-count">{`esc:${escapeCount()}`}</Text>
      </View>

      <View class="flex-1 relative">
        <View class="absolute top-0 bottom-0 left-2 z-20 justify-center">
          <TimelineMinimap
            items={turns}
            currentIndex={currentIndex}
            visibleStartIndex={() => (currentIndex() ?? 0) * 2}
            visibleEndIndex={() => (currentIndex() ?? 0) * 2 + 1}
            atEnd={atEnd}
            containerHeight={() => 500}
            sideGutter={() => 64}
            resetKey={resetKey}
            onSelect={(item, pos) => {
              currentIndex.set(pos);
              atEnd.set(pos === turns().length - 1);
              lastSelect.set(`${item.id}@${pos}`);
            }}
            onEscapePreview={() => escapeCount.update((n) => n + 1)}
          />
        </View>
      </View>
    </View>
  );
}

export function TimelineMinimapFixture() {
  const mode = signal<"timeline" | "solo">("timeline");
  const registry = new ClientRegistry();
  const ready = signal(false);
  const status = signal("idle");
  const embedded = signal(false);

  const init = async () => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7359,
      useTls: false,
      code: "code-minimap",
      deviceLabel: "Minimap Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) {
      status.set("missing-store");
      return;
    }

    const shortItems = makeTurnPair("t-short", 1, "Short");
    const longItems: TurnItem[] = [];
    for (let i = 1; i <= 90; i += 1) {
      longItems.push(...makeTurnPair("t-long", i, "Long"));
    }
    const pageItems: TurnItem[] = [];
    for (let i = 11; i <= 16; i += 1) {
      pageItems.push(...makeTurnPair("t-paged", i, "Paged"));
    }

    const tShort = makeThreadShell("t-short", "Short Thread", shortItems.length);
    const tLong = makeThreadShell("t-long", "Long Thread", longItems.length);
    const tPaged = makeThreadShell("t-paged", "Paged Thread", 32);

    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: "proj-1",
          title: "demo",
          workspaceRoot: "/tmp/demo",
          defaultModelSelection: null,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [tShort, tLong, tPaged],
    });
    store.applyThreadMessage("t-short", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tShort, shortItems),
    });
    store.applyThreadMessage("t-long", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tLong, longItems),
    });
    store.applyThreadMessage("t-paged", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tPaged, pageItems, {
        hasEarlierItems: true,
        totalItemCount: 32,
        earliestLoadedItemId: pageItems[0]!.id,
      }),
    });

    registry.activeEnvironmentId.set(saved.environmentId);
    registry.activeThreadId.set("t-short");
    ready.set(true);
    status.set("ready|t-short");
  };

  const selectThread = (threadId: string) => {
    registry.activeThreadId.set(threadId);
    status.set(`ready|${threadId}`);
  };

  return (
    <View class="flex-1 bg-background">
      <If when={mode() === "solo"}>
        <StandaloneMinimapHarness />
      </If>

      <If when={mode() === "timeline"}>
        <View class="flex-1">
          <View class="flex-row flex-wrap items-center gap-2 border-b border-border/60 p-2">
            <Button testID="mm-solo-mode" onPress={() => mode.set("solo")}>
              <Text>Solo</Text>
            </Button>
            <Button testID="mm-init" onPress={() => void init()}>
              <Text>Init</Text>
            </Button>
            <Button testID="mm-go-short" onPress={() => selectThread("t-short")}>
              <Text>Short</Text>
            </Button>
            <Button testID="mm-go-long" onPress={() => selectThread("t-long")}>
              <Text>Long</Text>
            </Button>
            <Button testID="mm-go-paged" onPress={() => selectThread("t-paged")}>
              <Text>Paged</Text>
            </Button>
            <Button testID="mm-toggle-embedded" onPress={() => embedded.update((v) => !v)}>
              <Text>Toggle embedded</Text>
            </Button>
            <Text testID="mm-status">{status()}</Text>
          </View>

          <If when={ready()}>
            <View class="flex-1 min-h-0">
              <Timeline registry={registry} embedded={embedded()} />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

mount(TimelineMinimapFixture);
