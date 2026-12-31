import { mount, setColorScheme, setTheme, View } from "nsh";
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
import { setActiveThemeStyle, themeForStyle } from "./cgearTheme";
import { Timeline } from "./Timeline";

const ENV_ID = "env-swatch-test" as EnvironmentId;
const PROJECT_ID = "proj-swatch" as ProjectId;
const THREAD_ID = "th-swatch" as ThreadId;
const AT = "2026-12-31T08:00:00Z";

function makeThread(): ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Color swatch test",
    status: "idle",
    activeRunId: null,
    lastError: null,
    itemCount: 4,
    lineage: {},
    createdAt: AT,
    updatedAt: AT,
  } as unknown as ThreadShell;
}

function userMsg(id: string, text: string): TurnItem {
  return {
    type: "user_message",
    id: id as TurnItemId,
    threadId: THREAD_ID,
    runId: null,
    createdBy: "user",
    creationSource: "client",
    text,
    createdAt: AT,
  };
}

function assistantMsg(id: string, text: string): TurnItem {
  return {
    type: "assistant_message",
    id: id as TurnItemId,
    threadId: THREAD_ID,
    runId: null,
    text,
    streaming: false,
    createdAt: AT,
    updatedAt: AT,
  };
}

function Fixture() {
  const store = new EnvironmentStore(ENV_ID);
  const thread = makeThread();
  const items: TurnItem[] = [
    assistantMsg(
      "assistant-colors",
      [
        "Use `#D8B4FE` and `#11131A` and `rgb(20, 59, 199)` and `hsl(220, 80%, 50%)` inline.",
        "",
        "Bare #A855F7 and #11131A80 also work while #414, #fff, https://example.com/page#DEADBE, and `not-a-color` stay plain.",
      ].join("\n"),
    ),
    userMsg("user-colors", "Please change accent to `#2563EB` and tint `#FFFFFF80`.\nAlso keep #414 plain."),
    assistantMsg("after-user-colors", "AFTER_USER_COLORS"),
    userMsg("user-bare-hex", "#E4D7F5 测试一下我发消息，颜色：#143BC7FF"),
    assistantMsg("after-user-bare-hex", "AFTER_USER_BARE_HEX"),
    userMsg("user-long-color", `Set \`#0EA5E9\` ${"NEVER".repeat(50)}`),
    assistantMsg("after-user-long-color", "AFTER_USER_LONG"),
  ];
  store.threads.set([thread]);
  store.threadDetails.set(THREAD_ID, {
    thread,
    items,
    runs: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 1,
  });

  const registry = new ClientRegistry();
  const internal = registry as unknown as {
    connections: Map<EnvironmentId, unknown>;
    activeEnvironmentId: { set: (value: EnvironmentId) => void };
    activeThreadId: { set: (value: ThreadId) => void };
  };
  internal.connections.set(ENV_ID, { store });
  internal.activeEnvironmentId.set(ENV_ID);
  internal.activeThreadId.set(THREAD_ID);

  setActiveThemeStyle("cgear");
  setTheme(themeForStyle("cgear"));
  setColorScheme("dark");

  return (
    <View class="h-full w-full flex-col bg-background">
      <Timeline registry={registry} onQuoteText={() => undefined} />
      <Toaster />
    </View>
  );
}

mount(Fixture);
