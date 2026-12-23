import { mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  EnvironmentDescriptor,
  ProjectShell,
  ThreadDetail,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatComposer } from "./ChatComposer";

const envDescriptor: EnvironmentDescriptor = {
  environmentId: "env-attach",
  name: "Attach Host",
  version: "0.1.0",
  protocolVersion: 1,
  listenAddr: "127.0.0.1:7330",
  requiresPairing: true,
  providers: [
    {
      instanceId: "pi",
      driver: "pi",
      displayName: "Pi",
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
      },
      models: [{ id: "default", label: "Pi default", isDefault: true, options: [] }],
    },
  ],
};

const project: ProjectShell = {
  id: "proj-attach",
  title: "Attach Demo",
  workspaceRoot: "/tmp/attach-demo",
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

const thread: ThreadShell = {
  id: "t-attach",
  projectId: "proj-attach",
  title: "Attachments",
  createdBy: "user",
  creationSource: "client",
  providerInstanceId: "pi",
  modelSelection: { instanceId: "pi", model: "default" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t-attach" },
  status: "idle",
  activeRunId: null,
  latestRunId: null,
  activeProviderThreadId: null,
  pendingRequestCount: 0,
  itemCount: 0,
  lastError: null,
  latestMessagePreview: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  archivedAt: null,
};

interface MockFile {
  name: string;
  type: string;
  size: number;
  dataUrl?: string;
}

interface MockInput {
  type: string;
  accept: string;
  multiple: boolean;
  files: MockFile[] | null;
  style: Record<string, string>;
  onchange: ((event: unknown) => void) | null;
  click: () => void;
  remove: () => void;
}

interface FixtureHost {
  document?: unknown;
  FileReader?: unknown;
  __fixtureLastAccept?: string;
  __fixtureLastMultiple?: boolean;
  __fixturePicked?: MockFile[];
}

const host = globalThis as unknown as FixtureHost;

function installWebPickerMock(
  files: MockFile[],
  onClick?: (accept: string, multiple: boolean) => void,
) {
  host.__fixturePicked = files;
  class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(file: MockFile) {
      queueMicrotask(() => {
        if (file.dataUrl === undefined) {
          this.onerror?.();
          return;
        }
        this.result = file.dataUrl;
        this.onload?.();
      });
    }
  }
  host.FileReader = MockFileReader;
  host.document = {
    body: {
      appendChild() {
        return undefined;
      },
    },
    createElement(tag: string) {
      if (tag !== "input") return null;
      const input: MockInput = {
        type: "",
        accept: "",
        multiple: false,
        files: null,
        style: {},
        onchange: null,
        click() {
          host.__fixtureLastAccept = input.accept;
          host.__fixtureLastMultiple = input.multiple;
          onClick?.(input.accept, input.multiple);
          input.files = host.__fixturePicked ?? [];
          input.onchange?.({});
        },
        remove() {
          return undefined;
        },
      };
      return input;
    },
  };
}

function removeWebPickerMock() {
  delete host.document;
  delete host.FileReader;
}

function ComposerAttachmentsFixture() {
  const registry = new ClientRegistry();
  const ready = signal(false);
  const pickerMeta = signal("");
  const lastPicker = signal("accept=|multi=false");

  const setup = async (mode: "running" | "idle") => {
    await Storage.clear();
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7330,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    const store = registry.getStore(saved.environmentId)!;
    const activeThread: ThreadShell =
      mode === "running"
        ? { ...thread, status: "running", activeRunId: "run-active" }
        : thread;
    const detail: ThreadDetail = {
      thread: activeThread,
      runs:
        mode === "running"
          ? [
              {
                id: "run-active",
                threadId: thread.id,
                ordinal: 1,
                status: "running",
                createdBy: "user",
                creationSource: "client",
                providerInstanceId: "pi",
                modelSelection: activeThread.modelSelection,
                runtimeMode: activeThread.runtimeMode,
                interactionMode: activeThread.interactionMode,
                requestedAt: "2026-01-01T00:00:00Z",
                startedAt: "2026-01-01T00:00:00Z",
                completedAt: null,
                error: null,
              },
            ]
          : [],
      items: [],
      pendingRequests: [],
      delegatedTasks: [],
      checkpoints: [],
      seq: 2,
    };
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [project],
      threads: [activeThread],
    });
    store.applyThreadMessage(thread.id, {
      type: "snapshot",
      seq: 2,
      detail,
    });
    registry.selectEnvironmentProjectThread(saved.environmentId, project.id, thread.id);
    ready.set(true);
  };

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap gap-1 p-2">
        <Button testID="fixture-init" onPress={() => void setup("idle")}>
          <Text>Init</Text>
        </Button>
        <Button testID="fixture-init-running" onPress={() => void setup("running")}>
          <Text>Init running</Text>
        </Button>
        <Button
          testID="fixture-mock-mixed"
          onPress={() => {
            installWebPickerMock([
              {
                name: "diagram.png",
                type: "image/png",
                size: 68,
                dataUrl:
                  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
              },
              {
                name: "dir/quarterly\nreport.pdf",
                type: "",
                size: 12,
                dataUrl: "data:application/pdf;base64,JVBERi0xLjQ=",
              },
              {
                name: "spec.docx",
                type: "application/octet-stream",
                size: 8,
                dataUrl: "data:application/octet-stream;base64,UEsDBAoA",
              },
              {
                name: "vector.svg",
                type: "image/svg+xml",
                size: 15,
                dataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
              },
              {
                name: "empty.txt",
                type: "text/plain",
                size: 0,
                dataUrl: "data:text/plain;base64,",
              },
              {
                name: "huge.pdf",
                type: "application/pdf",
                size: 26 * 1024 * 1024,
                dataUrl: "data:application/pdf;base64,JVBERi0=",
              },
            ],
            (accept, multiple) => lastPicker.set(`accept=${accept}|multi=${String(multiple)}`),
          );
            pickerMeta.set("mock:mixed");
          }}
        >
          <Text>Mock mixed</Text>
        </Button>
        <Button
          testID="fixture-mock-doc"
          onPress={() => {
            installWebPickerMock([
              {
                name: "budget.pdf",
                type: "application/pdf",
                size: 10,
                dataUrl: "data:application/pdf;base64,JVBERi0xLjQ=",
              },
            ],
            (accept, multiple) => lastPicker.set(`accept=${accept}|multi=${String(multiple)}`),
          );
            pickerMeta.set("mock:doc");
          }}
        >
          <Text>Mock doc</Text>
        </Button>
        <Button
          testID="fixture-mock-unavailable"
          onPress={() => {
            removeWebPickerMock();
            pickerMeta.set("mock:none");
          }}
        >
          <Text>No web picker</Text>
        </Button>
        <Text testID="fixture-state">
          {`${ready() ? "ready" : "idle"}|${pickerMeta()}|${lastPicker()}`}
        </Text>
      </View>

      <View class="flex-1" />

      <ChatComposer registry={registry} />
    </View>
  );
}

mount(ComposerAttachmentsFixture);
