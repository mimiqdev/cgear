import { mount, setColorScheme, setTheme, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadShell,
  TurnItem,
  TurnItemId,
} from "../contracts";
import type { ThemeStyle } from "../runtime";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import {
  createAssistantCitationFromMessage,
  serializeAssistantCitation,
} from "./assistantCitations";
import { setActiveThemeStyle, themeForStyle } from "./cgearTheme";
import { Timeline } from "./Timeline";

const ENV_ID = "env-bubble-test" as EnvironmentId;
const PROJECT_ID = "proj-bubble" as ProjectId;
const THREAD_ID = "th-bubble" as ThreadId;
const AT = "2026-12-31T04:00:00Z";

const LONG_USER_EXAMPLE =
  "不要左侧竖线！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！NEVER！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！！";
const LONG_UNBREAKABLE_BANGS = "！".repeat(250);
const LONG_UNBREAKABLE_ASCII = "NEVER".repeat(80);

function makeThread(): ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Bubble layout test",
    status: "idle",
    activeRunId: null,
    lastError: null,
    itemCount: 12,
    lineage: {},
    createdAt: AT,
    updatedAt: AT,
  } as unknown as ThreadShell;
}

function makeCitationMarkdown(comment?: string): string {
  const prefix = "你可以参考这个方案：";
  const quoted = "在卡片容器上使用左侧强调竖线 border-l-2 来区分引用内容";
  const suffix = "，这样在浅色和深色主题下都清晰可见。";
  const base = createAssistantCitationFromMessage({
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    messageId: "msg-source",
    messageText: `${prefix}${quoted}${suffix}`,
    rawStart: prefix.length,
    rawEnd: prefix.length + quoted.length,
  });
  if (!base) throw new Error("Failed to create citation");
  return serializeAssistantCitation(comment === undefined ? base : { ...base, comment });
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
    assistantMsg("msg-source", "你可以参考这个方案：在卡片容器上使用左侧强调竖线 border-l-2 来区分引用内容，这样在浅色和深色主题下都清晰可见。"),
    userMsg("cit-example", makeCitationMarkdown(LONG_USER_EXAMPLE)),
    assistantMsg("after-cit-example", "NEXT_cit-example"),
    userMsg("cit-bangs", makeCitationMarkdown(LONG_UNBREAKABLE_BANGS)),
    assistantMsg("after-cit-bangs", "NEXT_cit-bangs"),
    userMsg("cit-followup", `${makeCitationMarkdown("简短引用说明")}\n${LONG_UNBREAKABLE_BANGS}`),
    assistantMsg("after-cit-followup", "NEXT_cit-followup"),
    userMsg("plain-example", LONG_USER_EXAMPLE),
    assistantMsg("after-plain-example", "NEXT_plain-example"),
    userMsg("plain-bangs", LONG_UNBREAKABLE_BANGS),
    assistantMsg("after-plain-bangs", "NEXT_plain-bangs"),
    userMsg("plain-ascii", LONG_UNBREAKABLE_ASCII),
    assistantMsg("after-plain-ascii", "NEXT_plain-ascii"),
    userMsg("short-ok", "ok"),
    assistantMsg("after-short-ok", "NEXT_short-ok"),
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

  const theme = signal<ThemeStyle>("cgear");
  setActiveThemeStyle("cgear");
  setTheme(themeForStyle("cgear"));
  setColorScheme("dark");

  const applyStyle = (style: ThemeStyle) => {
    theme.set(style);
    setActiveThemeStyle(style);
    setTheme(themeForStyle(style));
  };

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row gap-2 px-2 py-1">
        <View role="button" focusable testID="theme-cgear" onPress={() => applyStyle("cgear")}>
          <Text class="text-xs">C-Gear</Text>
        </View>
        <View role="button" focusable testID="theme-clean" onPress={() => applyStyle("clean")}>
          <Text class="text-xs">Clean</Text>
        </View>
      </View>
      <View class="flex-1 min-h-0">
        <Timeline
          registry={registry}
          onQuoteText={() => undefined}
        />
      </View>
      <Toaster />
    </View>
  );
}

mount(Fixture);
