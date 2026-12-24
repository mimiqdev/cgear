import { computed, mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ThreadDetail, ThreadShell, TurnItem } from "../contracts";
import { ClientRegistry } from "../runtime";
import { PendingAssistantCitationBar } from "./AssistantCitation";
import {
  assistantCitationContextKey,
  assistantCitationToPendingQuote,
  createAssistantCitationFromMessage,
  encodeAssistantCitationSourceTestId,
  resolveAssistantCitationSourceStatus,
  withAssistantCitationComment,
  type AssistantCitation,
  type AssistantCitationJumpRequest,
} from "./assistantCitations";
import { ChatComposer } from "./ChatComposer";
import { Timeline, type QuotedSnippet } from "./Timeline";
import { Workspace } from "./Workspace";

function makeThreadShell(id: string, title: string, itemCount: number): ThreadShell {
  const now = "2026-12-23T00:00:00Z";
  return {
    id,
    projectId: "proj-a39",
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
    latestRunId: "r-1",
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

function makeDetail(
  thread: ThreadShell,
  items: TurnItem[],
  options?: { hasEarlierItems?: boolean; totalItemCount?: number },
): ThreadDetail {
  return {
    thread,
    runs: [
      {
        id: "r-1",
        threadId: thread.id,
        ordinal: 1,
        status: "completed",
        providerInstanceId: "pi",
        modelSelection: { instanceId: "pi", model: "default", options: [] },
        runtimeMode: "approval-required",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "client",
        requestedAt: "2026-12-23T00:00:00Z",
        startedAt: "2026-12-23T00:00:00Z",
        completedAt: "2026-12-23T00:00:01Z",
        error: null,
      },
    ],
    items,
    pendingRequests: [],
    delegatedTasks: [],
    checkpoints: [],
    hasEarlierItems: options?.hasEarlierItems ?? false,
    totalItemCount: options?.totalItemCount ?? items.length,
    earliestLoadedItemId: items[0]?.id,
    seq: 2,
  };
}

function makeThreadAItems(): TurnItem[] {
  return [
    {
      type: "user_message",
      id: "u-a1",
      threadId: "t-a",
      runId: "r-1",
      createdBy: "user",
      creationSource: "client",
      text: "Explain the citation flow",
      createdAt: "2026-12-23T00:00:00Z",
    },
    {
      type: "assistant_message",
      id: "a-1",
      threadId: "t-a",
      runId: "r-1",
      text: [
        "First key detail: repeat token here and repeat token later.",
        "",
        '```html title="snippet.html"',
        "<h3>Demo</h3>",
        "<script>alert(1)</script>",
        "```",
      ].join("\n"),
      streaming: false,
      createdAt: "2026-12-23T00:00:01Z",
      updatedAt: "2026-12-23T00:00:01Z",
    },
    {
      type: "user_message",
      id: "u-a2",
      threadId: "t-a",
      runId: null,
      createdBy: "user",
      creationSource: "client",
      text: "Second turn keeps A37 minimap active",
      createdAt: "2026-12-23T00:00:02Z",
    },
    {
      type: "assistant_message",
      id: "a-2",
      threadId: "t-a",
      runId: null,
      text: "Second assistant answer in thread A.",
      streaming: false,
      createdAt: "2026-12-23T00:00:03Z",
      updatedAt: "2026-12-23T00:00:03Z",
    },
  ];
}

function makeThreadBItems(): TurnItem[] {
  return [
    {
      type: "user_message",
      id: "u-b1",
      threadId: "t-b",
      runId: "r-1",
      createdBy: "user",
      creationSource: "client",
      text: "Thread B question",
      createdAt: "2026-12-23T00:00:00Z",
    },
    {
      type: "assistant_message",
      id: "b-1",
      threadId: "t-b",
      runId: "r-1",
      text: "Isolated response from thread B.",
      streaming: false,
      createdAt: "2026-12-23T00:00:01Z",
      updatedAt: "2026-12-23T00:00:01Z",
    },
  ];
}

export function AssistantCitationsFixture() {
  const registry = new ClientRegistry();
  const mode = signal<"harness" | "workspace">("harness");
  const status = signal("idle");
  const envIdSignal = signal<string | null>(null);
  const copiedTexts = signal<string[]>([]);
  const citationsByContext = signal<Record<string, AssistantCitation>>({});
  const plainQuote = signal<QuotedSnippet | null>(null);
  const requestedCitation = signal<AssistantCitationJumpRequest | null>(null);
  const editorOpen = signal(false);
  let activation = 0;

  const activeContextKey = computed(() =>
    assistantCitationContextKey(registry.activeEnvironmentId(), registry.activeThreadId()),
  );
  const activeCitation = computed<AssistantCitation | null>(() => {
    const key = activeContextKey();
    return key === null ? null : (citationsByContext()[key] ?? null);
  });
  const activePendingQuote = computed<QuotedSnippet | null>(() => {
    const citation = activeCitation();
    if (citation !== null) return assistantCitationToPendingQuote(citation);
    return plainQuote();
  });
  const activeSourceStatus = computed(() => {
    const citation = activeCitation();
    if (citation === null) return "missing" as const;
    const detail = registry.activeStore()?.getThreadDetail(citation.threadId) ?? null;
    return resolveAssistantCitationSourceStatus(
      citation,
      detail?.items ?? [],
      detail?.hasEarlierItems === true,
    );
  });

  const seedStore = async (nextMode: "harness" | "workspace", fileQuotes = false) => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7369,
      useTls: false,
      code: "invite-a39",
      deviceLabel: "A39 Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) {
      status.set("missing-store");
      return;
    }
    const itemsA = makeThreadAItems();
    const human = itemsA.find(item => item.id === "u-a2");
    if (fileQuotes && human?.type === "user_message") human.text = "> `src/app.ts:L2-L3`\n```\nsecond\nthird\n```";
    const itemsB = makeThreadBItems();
    const shellA = makeThreadShell("t-a", "Thread A", itemsA.length);
    const shellB = makeThreadShell("t-b", "Thread B", itemsB.length);
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: "proj-a39",
          title: "Citation Lab",
          workspaceRoot: "/tmp/a39-lab",
          defaultModelSelection: null,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [shellA, shellB],
    });
    store.applyThreadMessage("t-a", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shellA, itemsA),
    });
    store.applyThreadMessage("t-b", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shellB, itemsB),
    });
    envIdSignal.set(saved.environmentId);
    registry.activeEnvironmentId.set(saved.environmentId);
    registry.activeProjectId.set("proj-a39");
    registry.activeThreadId.set("t-a");
    if (fileQuotes) await registry.setDraft(saved.environmentId, "t-a", "> `src/app.ts:L1`\n```\ntop\n```");
    mode.set(nextMode);
    status.set("ready");
  };

  const triggerMockDomSelection = (kind: "assistant" | "cross") => {
    const envId = envIdSignal();
    if (envId === null) return;
    const g = globalThis as unknown as {
      getSelection?: () => unknown;
      document?: Record<string, unknown>;
      __a39SelectionListeners?: Array<() => void>;
      dispatchEvent?: (event: unknown) => void;
    };
    const sourceTestIdA1 = encodeAssistantCitationSourceTestId(envId, "t-a", "a-1");
    const sourceTestIdA2 = encodeAssistantCitationSourceTestId(envId, "t-a", "a-2");
    const textA1 = "First key detail: repeat token here and repeat token later.";
    const secondOffset = textA1.lastIndexOf("repeat token");
    const nodeA1 = {
      dataset: { testid: sourceTestIdA1 },
      textContent: textA1,
      parentElement: null,
      getAttribute: (name: string) => (name === "data-testid" ? sourceTestIdA1 : null),
    };
    const nodeA2 = {
      dataset: { testid: sourceTestIdA2 },
      textContent: "Second assistant answer in thread A.",
      parentElement: null,
      getAttribute: (name: string) => (name === "data-testid" ? sourceTestIdA2 : null),
    };
    const selectedText = kind === "assistant" ? "repeat token" : "cross message span";
    g.getSelection = () => ({
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({
        startContainer: { parentElement: nodeA1 },
        endContainer: { parentElement: kind === "assistant" ? nodeA1 : nodeA2 },
        startOffset: secondOffset,
        endOffset: secondOffset + selectedText.length,
        toString: () => selectedText,
      }),
      toString: () => selectedText,
      removeAllRanges: () => {
        g.getSelection = () => null;
      },
    });
    const prevDoc = g.document ?? {};
    g.document = {
      ...prevDoc,
      createRange: () => {
        let start = 0;
        let end = 0;
        return {
          setStart: (_n: unknown, offset: number) => {
            start = offset;
          },
          setEnd: (_n: unknown, offset: number) => {
            end = offset;
          },
          toString: () => textA1.slice(start, end),
        };
      },
    };
    // Trigger registered selectionchange listener indirectly via pointerup fallback if present.
    const emit = (g as unknown as { __a39Emit?: () => void }).__a39Emit;
    if (typeof emit === "function") emit();
  };

  // Capture selectionchange listener so the fixture can fire it deterministically in headless tests.
  const host = globalThis as unknown as {
    addEventListener?: (type: string, fn: () => void) => void;
    __a39Emit?: () => void;
  };
  const capturedListeners: Array<() => void> = [];
  const origAdd = host.addEventListener;
  host.addEventListener = (type: string, fn: () => void) => {
    if (type === "selectionchange") capturedListeners.push(fn);
    if (typeof origAdd === "function") origAdd.call(host, type, fn);
  };
  host.__a39Emit = () => {
    for (const fn of capturedListeners) fn();
  };

  const setMissingCitation = () => {
    const envId = envIdSignal();
    if (envId === null) return;
    const missing = createAssistantCitationFromMessage({
      environmentId: envId,
      threadId: "t-a",
      messageId: "a-gone",
      messageText: "Deleted assistant response.",
    });
    if (missing === null) return;
    const key = assistantCitationContextKey(envId, "t-a")!;
    citationsByContext.update((prev) => ({ ...prev, [key]: missing }));
  };

  const mutateSourceText = () => {
    const envId = envIdSignal();
    if (envId === null) return;
    const store = registry.getStore(envId);
    if (store === null || store === undefined) return;
    const shellA = makeThreadShell("t-a", "Thread A", 2);
    store.applyThreadMessage("t-a", {
      type: "snapshot",
      seq: 3,
      detail: makeDetail(shellA, [
        {
          type: "assistant_message",
          id: "a-1",
          threadId: "t-a",
          runId: "r-1",
          text: "Completely rewritten assistant reply with none of the original words.",
          streaming: false,
          createdAt: "2026-12-23T00:00:01Z",
          updatedAt: "2026-12-23T00:00:05Z",
        },
      ]),
    });
  };

  const setCommentedSample = () => {
    const envId = envIdSignal();
    if (envId === null) return;
    const base = createAssistantCitationFromMessage({
      environmentId: envId,
      threadId: "t-a",
      messageId: "a-1",
      messageText: "First key detail: repeat token here and repeat token later.",
    });
    if (base === null) return;
    const key = assistantCitationContextKey(envId, "t-a")!;
    citationsByContext.update((prev) => ({
      ...prev,
      [key]: withAssistantCitationComment(base, "Saved sample comment"),
    }));
  };

  return (
    <View class="flex-1 bg-background">
      <View class="shrink-0 flex-row flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-1.5">
        <Button testID="a39-init-harness" onPress={() => void seedStore("harness")}>
          <Text>Init harness</Text>
        </Button>
        <Button testID="a71-init" onPress={() => void seedStore("workspace", true)}><Text>File quotes</Text></Button>
        <Button testID="a39-init-workspace" onPress={() => void seedStore("workspace")}>
          <Text>Init workspace</Text>
        </Button>
        <Button
          testID="a39-switch-a"
          onPress={() => {
            plainQuote.set(null);
            requestedCitation.set(null);
            editorOpen.set(false);
            registry.activeThreadId.set("t-a");
          }}
        >
          <Text>Thread A</Text>
        </Button>
        <Button
          testID="a39-switch-b"
          onPress={() => {
            plainQuote.set(null);
            requestedCitation.set(null);
            editorOpen.set(false);
            registry.activeThreadId.set("t-b");
          }}
        >
          <Text>Thread B</Text>
        </Button>
        <Button testID="a39-select-assistant" onPress={() => triggerMockDomSelection("assistant")}>
          <Text>Select assistant</Text>
        </Button>
        <Button testID="a39-select-cross" onPress={() => triggerMockDomSelection("cross")}>
          <Text>Select cross</Text>
        </Button>
        <Button testID="a39-set-missing" onPress={setMissingCitation}>
          <Text>Missing cite</Text>
        </Button>
        <Button testID="a39-mutate-source" onPress={mutateSourceText}>
          <Text>Mutate source</Text>
        </Button>
        <Button testID="a39-seed-comment" onPress={setCommentedSample}>
          <Text>Seed comment</Text>
        </Button>
        <Text testID="a39-status">{status()}</Text>
        <Text testID="a39-copied-count">{`copied:${copiedTexts().length}`}</Text>
        <Text testID="a39-copied-last">{copiedTexts()[copiedTexts().length - 1] ?? ""}</Text>
        <Text testID="a39-active-source">
          {activeCitation()
            ? `src:${activeCitation()!.threadId}:${activeCitation()!.messageId}:${activeCitation()!.prefix}`
            : "src:none"}
        </Text>
      </View>

      <If when={mode() === "harness"}>
        <View class="flex-1 min-h-0">
          <Timeline
            registry={registry}
            onQuoteText={(quote) => {
              const key = activeContextKey();
              if (key !== null && key in citationsByContext()) {
                citationsByContext.update((prev) => {
                  const next = { ...prev };
                  delete next[key];
                  return next;
                });
              }
              editorOpen.set(false);
              plainQuote.set(quote);
            }}
            onQuoteCitation={(citation) => {
              const key = assistantCitationContextKey(citation.environmentId, citation.threadId);
              if (key === null) return;
              plainQuote.set(null);
              citationsByContext.update((prev) => ({ ...prev, [key]: citation }));
            }}
            requestedCitation={requestedCitation()}
            onClearRequestedCitation={() => requestedCitation.set(null)}
          />
          <If when={activeCitation()}>
            {(citation) => (
              <PendingAssistantCitationBar
                citation={citation()}
                sourceStatus={activeSourceStatus()}
                editorOpen={editorOpen()}
                onEditorOpenChange={(open) => editorOpen.set(open)}
                onJumpToSource={(target) => {
                  activation += 1;
                  requestedCitation.set({ citation: target, activation });
                }}
                onSaveComment={(comment) => {
                  const key = activeContextKey();
                  const current = activeCitation();
                  if (key === null || current === null) return;
                  citationsByContext.update((prev) => ({
                    ...prev,
                    [key]: withAssistantCitationComment(current, comment),
                  }));
                }}
                onCopyCitation={(text) => {
                  copiedTexts.update((list) => [...list, text]);
                  return Promise.resolve();
                }}
                onRemove={() => {
                  const key = activeContextKey();
                  if (key !== null) {
                    citationsByContext.update((prev) => {
                      const next = { ...prev };
                      delete next[key];
                      return next;
                    });
                  }
                  plainQuote.set(null);
                  requestedCitation.set(null);
                  editorOpen.set(false);
                }}
              />
            )}
          </If>
          <ChatComposer
            registry={registry}
            pendingQuote={activePendingQuote()}
            onClearQuote={() => {
              const key = activeContextKey();
              if (key !== null) {
                citationsByContext.update((prev) => {
                  const next = { ...prev };
                  delete next[key];
                  return next;
                });
              }
              plainQuote.set(null);
              requestedCitation.set(null);
              editorOpen.set(false);
            }}
          />
        </View>
      </If>

      <If when={mode() === "workspace"}>
        <View class="flex-1 min-h-0">
          <Workspace registry={registry} />
        </View>
      </If>
    </View>
  );
}

mount(AssistantCitationsFixture);
