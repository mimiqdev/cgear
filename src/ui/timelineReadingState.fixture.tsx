import { type ListRef, mount, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadShell,
  TurnItem,
  TurnItemId,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import { Timeline, type TimelineJumpTarget } from "./Timeline";
import type { JumpRequest } from "./jumpRequest";

const ENV_ID = "env-reading-test" as EnvironmentId;
const PROJECT_ID = "proj-reading" as ProjectId;
const AT = "2026-12-28T10:00:00Z";

function makeThread(id: ThreadId): ThreadShell {
  return {
    id,
    projectId: PROJECT_ID,
    title: id,
    status: "idle",
    activeRunId: null,
    lastError: null,
    itemCount: 40,
    lineage: {},
    createdAt: AT,
    updatedAt: AT,
  } as unknown as ThreadShell;
}

function message(threadId: ThreadId, name: string): TurnItem {
  return {
    type: "assistant_message",
    id: `${threadId}-${name}` as TurnItemId,
    threadId,
    runId: null,
    text: `message ${threadId} ${name}`,
    streaming: false,
    createdAt: AT,
    updatedAt: AT,
  };
}

function tool(threadId: ThreadId, name: string): TurnItem {
  return {
    type: "tool_call",
    id: `${threadId}-${name}` as TurnItemId,
    threadId,
    runId: null,
    toolName: "read_file",
    input: { path: `${name}.txt` },
    status: "completed",
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
  };
}

function notification(threadId: ThreadId, name: string): TurnItem {
  return {
    type: "user_message",
    id: `${threadId}-${name}` as TurnItemId,
    threadId,
    runId: null,
    createdBy: "agent",
    creationSource: "server",
    senderThreadId: "child" as ThreadId,
    text: "Child finished its task.",
    createdAt: AT,
  };
}

function history(threadId: ThreadId): TurnItem[] {
  const items: TurnItem[] = [];
  for (let i = 0; i < 40; i += 1) {
    if (threadId === "b" && (i === 1 || i === 30)) {
      items.push({
        type: "user_message",
        id: `b-turn-${i}` as TurnItemId,
        threadId,
        runId: null,
        createdBy: "user",
        creationSource: "client",
        text: `question ${i}`,
        createdAt: AT,
      });
    }
    items.push(message(threadId, `n${i}`));
    if (threadId === "a" && i === 20) {
      items.push(tool(threadId, "tool1"), tool(threadId, "tool2"));
      items.push(message(threadId, "after-tools"), notification(threadId, "note"));
    }
  }
  return items;
}

function Fixture() {
  const store = new EnvironmentStore(ENV_ID);
  const threads = [makeThread("a" as ThreadId), makeThread("b" as ThreadId)];
  store.threads.set(threads);
  for (const thread of threads) {
    store.threadDetails.set(thread.id, {
      thread,
      items: history(thread.id),
      runs: [],
      pendingRequests: [],
      delegatedTasks: [],
      checkpoints: [],
      seq: 1,
    });
  }

  const registry = new ClientRegistry();
  const internal = registry as unknown as {
    connections: Map<EnvironmentId, unknown>;
    activeEnvironmentId: { set: (value: EnvironmentId) => void };
    activeThreadId: { set: (value: ThreadId) => void };
  };
  internal.connections.set(ENV_ID, { store });
  internal.activeEnvironmentId.set(ENV_ID);
  internal.activeThreadId.set("a" as ThreadId);

  const measurements = signal(0);
  const shown = signal(true);
  const requested = signal<JumpRequest<TimelineJumpTarget> | null>(null);
  let nonce = 0;

  const select = (threadId: ThreadId) => internal.activeThreadId.set(threadId);
  const appendToA = () => {
    const detail = store.threadDetails.get("a" as ThreadId)!;
    store.setThreadDetail("a" as ThreadId, {
      ...detail,
      items: [...detail.items, message("a" as ThreadId, "fresh")],
    });
  };

  const Control = (props: { id: string; onPress: () => void }) => (
    <View role="button" focusable testID={props.id} onPress={props.onPress} class="px-2 py-1">
      <Text>{props.id}</Text>
    </View>
  );

  return (
    <View
      class="h-full w-full flex-col bg-background"
      ref={(node) => {
        // NSH refs share a prototype within this isolated test app.
        const refs: ListRef = Object.getPrototypeOf(node);
        const measure = refs.measureScrollPosition;
        refs.measureScrollPosition = function () {
          measurements.update((count) => count + 1);
          return measure.call(this);
        };
      }}
    >
      <Text testID="measurements">{measurements()}</Text>
      <View class="flex-row">
        <Control id="open-a" onPress={() => select("a" as ThreadId)} />
        <Control id="open-b" onPress={() => select("b" as ThreadId)} />
        <Control id="toggle-timeline" onPress={() => shown.set(!shown())} />
        <Control id="append-a" onPress={appendToA} />
        <Control
          id="open-a-target"
          onPress={() => {
            requested.set({ target: { kind: "item", itemId: "a-n5" as TurnItemId }, nonce: ++nonce });
            select("a" as ThreadId);
          }}
        />
      </View>
      <View class="flex-1 min-h-0">
        {() =>
          shown() ? (
            <Timeline
              registry={registry}
              jumpRequest={requested()}
              onJumpHandled={() => requested.set(null)}
            />
          ) : null
        }
      </View>
      <Toaster />
    </View>
  );
}

mount(Fixture);
