import { mount, setColorScheme, setTheme, signal, Text, View } from "nsh";
import { Toaster } from "nsh-shadcn";

import type {
  ChatAttachment,
  CommandReceipt,
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ProviderInstanceDescriptor,
  RunId,
  ThreadDetail,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { EnvironmentStore } from "../runtime/environmentStore";
import { ClientRegistry } from "../runtime/registry";
import type { ThemeStyle } from "../runtime";
import {
  createAssistantCitationFromMessage,
  type AssistantCitation,
} from "./assistantCitations";
import { setActiveThemeStyle, themeForStyle } from "./cgearTheme";
import { ChatComposer, type CitationInsertRequest } from "./ChatComposer";
import { composerContextKey, getComposerSnapshot } from "./composerDraftState";

const ENV_ID = "env-composer-theme" as EnvironmentId;
const PROJECT_ID = "proj-composer-theme" as ProjectId;
const THREAD_ID = "th-composer-theme" as ThreadId;
const EMPTY_RUNNING_THREAD_ID = "th-composer-theme-empty" as ThreadId;
const ACTIVE_RUN_ID = "run-active-1" as RunId;
const AT = "2026-12-29T10:00:00Z";

// 1x1 dark-teal PNG for attachment thumbnail rendering in headless tests.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const SAMPLE_ATTACHMENTS: ChatAttachment[] = [
  {
    id: "att-img-1",
    name: "pasted-image.png",
    mimeType: "image/png",
    dataBase64: SAMPLE_PNG_BASE64,
    sizeBytes: 68,
  },
  {
    id: "att-doc-1",
    name: "design-spec.md",
    mimeType: "text/markdown",
    filePath: "docs/design-spec.md",
    sizeBytes: 2048,
  },
];

const PROVIDER: ProviderInstanceDescriptor = {
  instanceId: "antigravity",
  driver: "antigravity",
  displayName: "Antigravity",
  enabled: true,
  status: { type: "ready" },
  capabilities: {
    sessions: {
      supportsModelSwitchInSession: true,
      supportsRuntimeModeSwitchInSession: true,
      canResumeAfterRestart: true,
    },
    turns: {
      supportsInterrupt: true,
      supportsActiveSteering: true,
      supportsQueuedMessages: true,
      emitsTurnStarted: true,
      emitsTurnCompleted: true,
    },
    streaming: {
      streamsAssistantText: true,
      streamsReasoning: true,
      streamsToolOutput: true,
    },
    tools: {
      emitsToolStarted: true,
      emitsToolCompleted: true,
      supportsMcpTools: true,
    },
    approvals: {
      supportsCommandApproval: true,
      supportsFileChangeApproval: true,
      supportsStructuredQuestions: true,
    },
    runtimePolicyEnforcement: "native",
    leadEnforcement: "enforced",
  },
  models: [
    {
      id: "gemini-4-neon",
      label: "Gemini Neon (High)",
      isDefault: true,
      options: [],
    },
  ],
};

const PROJECT: ProjectShell = {
  id: PROJECT_ID,
  title: "cgear",
  workspaceRoot: "/repo/cgear",
  defaultModelSelection: null,
  archivedAt: null,
  createdAt: AT,
  updatedAt: AT,
};

function makeThread(running: boolean, id: ThreadId = THREAD_ID): ThreadShell {
  return {
    id,
    projectId: PROJECT_ID,
    title: "C-Gear composer theme verification",
    createdBy: "user",
    creationSource: "client",
    status: running ? "running" : "idle",
    activeRunId: running ? ACTIVE_RUN_ID : null,
    latestRunId: running ? ACTIVE_RUN_ID : null,
    activeProviderThreadId: null,
    pendingRequestCount: 0,
    itemCount: 0,
    lastError: null,
    latestMessagePreview: null,
    providerInstanceId: "antigravity",
    modelSelection: { instanceId: "antigravity", model: "gemini-4-neon", options: [] },
    runtimeMode: "approval-required",
    interactionMode: "default",
    workspace: {
      mode: "shared",
      backend: "git-worktree",
      rootPath: "/repo/cgear",
      branch: "main",
    },
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
  };
}

function makeDetail(running: boolean, id: ThreadId = THREAD_ID): ThreadDetail {
  return {
    thread: makeThread(running, id),
    items: [],
    runs: running
      ? [
          {
            id: ACTIVE_RUN_ID,
            threadId: id,
            ordinal: 1,
            status: "running",
            providerInstanceId: "antigravity",
            modelSelection: { instanceId: "antigravity", model: "gemini-4-neon", options: [] },
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "client",
            requestedAt: AT,
            startedAt: AT,
            completedAt: null,
            error: null,
            attachments: [],
          },
        ]
      : [],
    pendingRequests: [],
    checkpoints: [],
    delegatedTasks: [],
    seq: running ? 2 : 1,
  };
}

function makeSampleCitation(): AssistantCitation {
  const citation = createAssistantCitationFromMessage({
    environmentId: ENV_ID,
    threadId: THREAD_ID,
    messageId: "msg-assistant-1",
    messageText:
      "锐利几何轮廓：Cite 浮窗、主输入框外框、附件卡片、按钮全部去掉大圆角，沿用 C-Gear chrome 的微切角语言。",
  });
  if (!citation) throw new Error("Failed to construct sample citation");
  return citation;
}

function acceptedReceipt(commandType: string): CommandReceipt {
  return {
    commandId: `cmd-${commandType}`,
    aggregateKind: "thread",
    aggregateId: THREAD_ID,
    commandType,
    acceptedAt: AT,
    resultSequence: 1,
    status: "accepted",
  };
}

function ChatComposerThemeFixture() {
  const registry = new ClientRegistry();
  const store = new EnvironmentStore(ENV_ID);
  const contextKey = composerContextKey(ENV_ID, THREAD_ID);

  const dispatched = signal<string[]>([]);
  const composerFocusCount = signal(0);
  const citationRequest = signal<CitationInsertRequest | null>(null);
  let citationNonce = 0;

  const storeInternals = store as unknown as {
    threadDetails: Map<ThreadId, ThreadDetail>;
    detailsRevision: { update: (fn: (r: number) => number) => void };
  };

  store.projects.set([PROJECT]);
  store.providers.set([PROVIDER]);
  store.topics.set([]);
  store.peerLinks.set([]);
  store.pendingAttention.set([]);
  store.activeThreadId.set(THREAD_ID);

  const setRunningState = (running: boolean, empty = false) => {
    const activeId = empty ? EMPTY_RUNNING_THREAD_ID : THREAD_ID;
    const thread = makeThread(running, activeId);
    store.threads.set([thread]);
    storeInternals.threadDetails.set(activeId, makeDetail(running, activeId));
    storeInternals.detailsRevision.update((r) => r + 1);
    store.activeThreadId.set(activeId);
    registry.selectEnvironmentProjectThread(ENV_ID, PROJECT_ID, activeId);
  };

  setRunningState(false);

  const regInternals = registry as unknown as {
    connections: Map<EnvironmentId, { store: EnvironmentStore; client: unknown; supervisor: unknown }>;
    environments: { set: (v: unknown[]) => void };
    initialized: { set: (v: boolean) => void };
    dispatchCommand: (envId: EnvironmentId, command: { type: string }) => Promise<CommandReceipt>;
    sendMessage: (
      envId: EnvironmentId,
      threadId: ThreadId,
      text: string,
    ) => Promise<CommandReceipt>;
    steerThread: (
      envId: EnvironmentId,
      threadId: ThreadId,
      text: string,
    ) => Promise<CommandReceipt>;
    queueMessage: (
      envId: EnvironmentId,
      threadId: ThreadId,
      text: string,
    ) => Promise<CommandReceipt>;
    interruptThread: (envId: EnvironmentId, threadId: ThreadId) => Promise<CommandReceipt>;
  };

  const savedEnv = {
    environmentId: ENV_ID,
    displayName: "Local",
    host: "127.0.0.1",
    port: 41999,
    useTls: false,
    sessionId: "sess-composer-theme",
    maxRuntimeMode: "full-access",
    scopes: ["orchestration:read", "orchestration:operate"],
    expiresAt: "2027-01-01T00:00:00Z",
    lastConnectedAt: AT,
  };

  regInternals.environments.set([savedEnv]);

  regInternals.connections.set(ENV_ID, {
    saved: savedEnv,
    store,
    client: {},
    supervisor: {
      start() {},
      stop() {},
      subscribeThread() {},
      unsubscribeThread() {},
      requestRefresh() {},
    },
  } as unknown as { store: EnvironmentStore; client: unknown; supervisor: unknown });
  regInternals.initialized.set(true);
  registry.init = async () => undefined;

  regInternals.dispatchCommand = async (_envId, command) => {
    const text =
      "text" in command && typeof (command as { text?: unknown }).text === "string"
        ? (command as { text: string }).text.trim()
        : "";
    dispatched.update((list) => [...list, text ? `${command.type}:${text}` : command.type]);
    return acceptedReceipt(command.type);
  };
  regInternals.sendMessage = async (_envId, _threadId, text) => {
    dispatched.update((list) => [...list, `send:${text.trim()}`]);
    return acceptedReceipt("send");
  };
  regInternals.steerThread = async (_envId, _threadId, text) => {
    dispatched.update((list) => [...list, `steer:${text.trim()}`]);
    return acceptedReceipt("steer");
  };
  regInternals.queueMessage = async (_envId, _threadId, text) => {
    dispatched.update((list) => [...list, `queue:${text.trim()}`]);
    return acceptedReceipt("queue");
  };
  regInternals.interruptThread = async () => {
    dispatched.update((list) => [...list, "interrupt"]);
    return acceptedReceipt("interrupt");
  };

  // Seed initial draft + attachments so the composer shows attachments and active send button.
  const snapshot = getComposerSnapshot(registry, contextKey);
  snapshot.attachments = [...SAMPLE_ATTACHMENTS];
  snapshot.attachmentStatuses = {
    "att-img-1": { status: "ready", source: "inline-image" },
    "att-doc-1": { status: "ready", source: "workspace" },
  };
  void registry.setDraft(ENV_ID, THREAD_ID, "Verify C-Gear cut-corner composer layout");
  registry.selectEnvironmentProjectThread(ENV_ID, PROJECT_ID, THREAD_ID);

  const applyStyle = (style: ThemeStyle, appearance: "dark" | "light") => {
    registry.themeStyle.set(style);
    setActiveThemeStyle(style);
    setTheme(themeForStyle(style));
    setColorScheme(appearance);
  };

  const openCitePopover = () => {
    citationNonce += 1;
    citationRequest.set({
      citation: makeSampleCitation(),
      openComment: true,
      sourceBounds: { origin: { x: 24, y: 80 }, size: { width: 120, height: 24 } },
      nonce: citationNonce,
    });
  };

  const openCiteNoComment = () => {
    citationNonce += 1;
    citationRequest.set({
      citation: makeSampleCitation(),
      openComment: false,
      nonce: citationNonce,
    });
  };

  const btn = (testID: string, onPress: () => void) => (
    <View role="button" focusable testID={testID} onPress={onPress} class="px-1 py-0.5">
      <Text class="text-[10px]">{testID}</Text>
    </View>
  );

  return (
    <View class="h-full w-full flex-col bg-background">
      <View class="flex-row flex-wrap items-center gap-1 border-b border-border/50 px-2 py-1">
        {btn("theme-cgear-dark", () => applyStyle("cgear", "dark"))}
        {btn("theme-cgear-light", () => applyStyle("cgear", "light"))}
        {btn("theme-clean-dark", () => applyStyle("clean", "dark"))}
        {btn("theme-clean-light", () => applyStyle("clean", "light"))}
        {btn("mode-idle", () => setRunningState(false))}
        {btn("mode-running", () => setRunningState(true))}
        {btn("mode-running-empty", () => setRunningState(true, true))}
        {btn("open-cite-popover", openCitePopover)}
        {btn("open-cite-no-comment", openCiteNoComment)}
        <Text testID="composer-focus-count" class="text-[10px]">
          {() => String(composerFocusCount())}
        </Text>
        <Text testID="dispatched-events" class="text-[10px]">
          {() => dispatched().join("|") || "NONE"}
        </Text>
      </View>
      <View class="flex-1" />
      <ChatComposer
        registry={registry}
        citationInsertRequest={citationRequest()}
        onEditorFocus={(handle) => {
          if (handle !== null) composerFocusCount.update((n) => n + 1);
        }}
        pendingQuote={{
          text: "Keep Clean theme untouched while giving C-Gear crisp cut corners.",
          author: "Lead",
        }}
      />
      <Toaster />
    </View>
  );
}

mount(ChatComposerThemeFixture);
