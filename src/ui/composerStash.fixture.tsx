import { computed, mount, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  ChatAttachment,
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadDetail,
  ThreadId,
  ThreadShell,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import { ChatComposer } from "./ChatComposer";

function makeProject(id: ProjectId, title: string, workspaceRoot: string): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeThread(id: ThreadId, projectId: ProjectId, title: string): ThreadShell {
  return {
    id,
    projectId,
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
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
}

function makeDetail(thread: ThreadShell): ThreadDetail {
  return {
    thread,
    runs: [],
    items: [],
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    seq: 2,
  };
}

interface MockFile {
  name: string;
  type: string;
  size: number;
  dataUrl: string;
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
  fetch?: typeof fetch;
  __stashPicked?: MockFile[];
}

function installMockPicker(host: FixtureHost) {
  host.document = {
    body: { appendChild: () => undefined },
    createElement: (tag: string): MockInput => {
      if (tag !== "input") {
        throw new Error(`Unexpected element: ${tag}`);
      }
      const input: MockInput = {
        type: "",
        accept: "",
        multiple: false,
        files: null,
        style: {},
        onchange: null,
        click: () => {
          input.files = host.__stashPicked ?? [];
          input.onchange?.({ target: input });
        },
        remove: () => undefined,
      };
      return input;
    },
  };
  host.FileReader = class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: MockFile) {
      queueMicrotask(() => {
        this.result = blob.dataUrl;
        this.onload?.();
      });
    }
  };
}

interface PendingUpload {
  resolve: (value: ChatAttachment) => void;
  reject: (err: Error) => void;
  name: string;
}

const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function ComposerStashFixture() {
  const host = globalThis as unknown as FixtureHost;
  const registry = new ClientRegistry();
  const ready = signal(false);
  const holdUploads = signal(false);
  const failNextUpload = signal(false);
  const uploadCount = signal(0);
  const verifyMissingIds = new Set<string>();
  const heldVerifications: Array<() => void> = [];
  const checks = signal(0);
  const quote = signal<{ text: string; author: string } | null>(null);
  let heldVerifyActive = false;
  let pendingUpload: PendingUpload | null = null;

  const origUpload = registry.uploadAttachment.bind(registry);
  registry.uploadAttachment = async (envId, input) => {
    uploadCount.update((c) => c + 1);
    if (failNextUpload()) {
      failNextUpload.set(false);
      throw new Error("disk full");
    }
    if (holdUploads()) {
      return new Promise<ChatAttachment>((resolve, reject) => {
        pendingUpload = { resolve, reject, name: input.name };
      });
    }
    return origUpload(envId, input);
  };

  const origFetch = host.fetch;
  host.fetch = async (url, init) => {
    const urlStr = String(url);
    if (init?.method === "HEAD" && urlStr.includes("/api/attachments/")) {
      checks.update(count => count + 1);
      if (heldVerifyActive) {
        await new Promise<void>((resolve) => {
          heldVerifications.push(resolve);
        });
      }
      for (const id of verifyMissingIds) {
        if (urlStr.includes(`/api/attachments/${id}`)) {
          return new Response(null, { status: 404 });
        }
      }
      return new Response(null, { status: 200 });
    }
    if (origFetch) return origFetch(url, init);
    throw new Error("fetch unavailable");
  };

  const seedStores = (envAlpha: EnvironmentId, envBeta: EnvironmentId) => {
    const projA = makeProject("proj-a", "app", "/tmp/alpha/app");
    const tSharedA = makeThread("t-shared", "proj-a", "Shared Alpha");
    const tOtherA = makeThread("t-other", "proj-a", "Other Alpha");
    const storeA = registry.getStore(envAlpha)!;
    storeA.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projA],
      threads: [tSharedA, tOtherA],
    });
    storeA.applyThreadMessage("t-shared", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tSharedA),
    });
    storeA.applyThreadMessage("t-other", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tOtherA),
    });

    const projB = makeProject("proj-b", "app", "/tmp/beta/app");
    const tSharedB = makeThread("t-shared", "proj-b", "Shared Beta");
    const storeB = registry.getStore(envBeta)!;
    storeB.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [projB],
      threads: [tSharedB],
    });
    storeB.applyThreadMessage("t-shared", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(tSharedB),
    });
  };

  const setupFresh = async () => {
    installMockPicker(host);
    await Storage.clear();
    const savedA = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7361,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    const savedB = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7362,
      useTls: false,
      code: "ok",
      deviceLabel: "Fixture",
    });
    seedStores(savedA.environmentId, savedB.environmentId);
    registry.selectEnvironmentProjectThread(savedA.environmentId, "proj-a", "t-shared");
    ready.set(true);
  };

  const setupReopen = async () => {
    installMockPicker(host);
    await registry.init();
    if (!registry.getStore("env-alpha")) {
      await registry.pairAndConnect({
        host: "127.0.0.1",
        port: 7361,
        useTls: false,
        code: "ok",
        deviceLabel: "Fixture",
      });
    }
    if (!registry.getStore("env-beta")) {
      await registry.pairAndConnect({
        host: "127.0.0.1",
        port: 7362,
        useTls: false,
        code: "ok",
        deviceLabel: "Fixture",
      });
    }
    seedStores("env-alpha", "env-beta");
    registry.selectEnvironmentProjectThread("env-alpha", "proj-a", "t-shared");
    ready.set(true);
  };

  const statusLine = computed(() => {
    const env = registry.activeEnvironmentId() ?? "none";
    const thread = registry.activeThreadId() ?? "none";
    return `ctx|${env}|${thread}|uploads=${uploadCount()}|pending=${pendingUpload !== null}`;
  });

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap gap-1 p-2">
        <Button testID="st-init-fresh" onPress={() => void setupFresh()}>
          <Text>Init fresh</Text>
        </Button>
        <Button testID="st-init-reopen" onPress={() => void setupReopen()}>
          <Text>Init reopen</Text>
        </Button>
        <Button
          testID="st-go-alpha-shared"
          onPress={() => registry.selectEnvironmentProjectThread("env-alpha", "proj-a", "t-shared")}
        >
          <Text>Alpha shared</Text>
        </Button>
        <Button
          testID="st-go-alpha-other"
          onPress={() => registry.selectEnvironmentProjectThread("env-alpha", "proj-a", "t-other")}
        >
          <Text>Alpha other</Text>
        </Button>
        <Button
          testID="st-go-beta-shared"
          onPress={() => registry.selectEnvironmentProjectThread("env-beta", "proj-b", "t-shared")}
        >
          <Text>Beta shared</Text>
        </Button>
        <Button
          testID="st-mock-mixed"
          onPress={() => {
            host.__stashPicked = [
              { name: "report.pdf", type: "application/pdf", size: 8, dataUrl: "data:application/pdf;base64,JVBERi0xLjQ=" },
              { name: "shot.png", type: "image/png", size: 68, dataUrl: PNG_DATA_URL },
            ];
          }}
        >
          <Text>Mock mixed</Text>
        </Button>
        <Button
          testID="st-mock-doc"
          onPress={() => {
            host.__stashPicked = [
              { name: "budget.pdf", type: "application/pdf", size: 8, dataUrl: "data:application/pdf;base64,JVBERi0xLjQ=" },
            ];
          }}
        >
          <Text>Mock doc</Text>
        </Button>
        <Button
          testID="st-mock-img-doc"
          onPress={() => {
            host.__stashPicked = [
              { name: "notes.md", type: "text/markdown", size: 6, dataUrl: "data:text/markdown;base64,aGVsbG8=" },
              { name: "pixel.png", type: "image/png", size: 68, dataUrl: PNG_DATA_URL },
            ];
          }}
        >
          <Text>Mock img doc</Text>
        </Button>
        <Button
          testID="st-toggle-hold-upload"
          onPress={() => holdUploads.update((v) => !v)}
        >
          <Text>{holdUploads() ? "Hold ON" : "Hold OFF"}</Text>
        </Button>
        <Button
          testID="st-fail-next-upload"
          onPress={() => failNextUpload.set(true)}
        >
          <Text>Fail next</Text>
        </Button>
        <Button
          testID="st-resolve-upload"
          onPress={() => {
            const p = pendingUpload;
            pendingUpload = null;
            p?.resolve({
              id: "att-held-ok",
              name: p.name,
              mimeType: "application/pdf",
              sizeBytes: 8,
            });
          }}
        >
          <Text>Resolve upload</Text>
        </Button>
        <Button
          testID="st-reject-upload"
          onPress={() => {
            const p = pendingUpload;
            pendingUpload = null;
            p?.reject(new Error("upload crashed"));
          }}
        >
          <Text>Reject upload</Text>
        </Button>
        <Button
          testID="st-mark-gone"
          onPress={() => {
            verifyMissingIds.add("att-gone");
          }}
        >
          <Text>Mark gone</Text>
        </Button>
        <Button
          testID="st-toggle-hold-verify"
          onPress={() => {
            heldVerifyActive = !heldVerifyActive;
          }}
        >
          <Text>Toggle hold verify</Text>
        </Button>
        <Button
          testID="st-release-verify"
          onPress={() => {
            heldVerifyActive = false;
            for (const resolve of heldVerifications.splice(0)) resolve();
          }}
        >
          <Text>Release verify</Text>
        </Button>
      </View>

      <Button testID="st-quote" onPress={() => quote.set({ text: "line 1\nline 2", author: "Pi" })}>
        <Text>Set quote</Text>
      </Button>
      <Text testID="st-status">{statusLine()}|checks={checks()}</Text>

      <If when={ready()}>
        <ChatComposer registry={registry} pendingQuote={quote()} onClearQuote={() => quote.set(null)} />
      </If>
    </View>
  );
}

mount(ComposerStashFixture);
