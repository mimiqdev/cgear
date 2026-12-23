import { mount, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type { ThreadDetail, ThreadShell, TurnItem } from "../contracts";
import { ClientRegistry } from "../runtime";
import { HtmlPreviewDialog, TimelineMarkdown } from "./MarkdownExtensions";
import type { HtmlPreviewRequest } from "./markdownExtensions";
import { Timeline } from "./Timeline";

function makeThreadShell(id: string, title: string, itemCount: number): ThreadShell {
  const now = "2026-12-23T00:00:00Z";
  return {
    id,
    projectId: "proj-md",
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

function makeDetail(thread: ThreadShell, items: TurnItem[]): ThreadDetail {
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
    hasEarlierItems: false,
    totalItemCount: items.length,
    earliestLoadedItemId: items[0]?.id,
    seq: 2,
  };
}

export function MarkdownExtensionsFixture() {
  const registry = new ClientRegistry();
  const mode = signal<"standalone" | "timeline">("standalone");
  const streaming = signal(true);
  const markdown = signal(
    'Streaming reply:\n\n```html title="card.html"\n<h1>Hello</h1>\n<p>First line</p>',
  );
  const preview = signal<HtmlPreviewRequest | null>(null);
  const copiedTexts = signal<string[]>([]);
  const openedLinks = signal<string[]>([]);
  const status = signal("idle");

  const recordCopy = (text: string) => {
    copiedTexts.update((list) => [...list, text]);
    return Promise.resolve();
  };

  const initTimeline = async () => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7360,
      useTls: false,
      code: "invite-md",
      deviceLabel: "Markdown Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) {
      status.set("missing-store");
      return;
    }
    const items: TurnItem[] = [
      {
        type: "user_message",
        id: "u-1",
        threadId: "t-md",
        runId: "r-1",
        createdBy: "user",
        creationSource: "client",
        text: "Show HTML and Mermaid examples",
        createdAt: "2026-12-23T00:00:00Z",
      },
      {
        type: "tool_call", id: "read-test", threadId: "t-md", runId: "r-1",
        toolName: "read", input: { path: "hello.ts", offset: 11 },
        output: { content: [{ type: "text", text: "let x = 1;\n".repeat(25) }] },
        status: "completed", startedAt: null, completedAt: null, updatedAt: "2026-12-23T00:00:00Z",
      },
      {
        type: "assistant_message",
        id: "a-1",
        threadId: "t-md",
        runId: "r-1",
        text: [
          "Here are the examples [Safe](https://example.com) and [Bad](javascript:alert(1)).",
          "",
          '```html title="demo.html"',
          "<h2>Preview Heading</h2>",
          "<script>window.__hacked = true;</script>",
          '<img src="https://evil.example/pixel.png" alt="tracker">',
          '<p>Safe body <a href="file:///etc/passwd">secret link</a></p>',
          "```",
          "",
          "```mermaid",
          "graph TD",
          "  A[Start] --> B[End]",
          "```",
          "",
          "![remote](https://evil.example/banner.png)",
        ].join("\n"),
        streaming: false,
        createdAt: "2026-12-23T00:00:01Z",
        updatedAt: "2026-12-23T00:00:01Z",
      },
      {
        type: "user_message",
        id: "u-2",
        threadId: "t-md",
        runId: null,
        createdBy: "user",
        creationSource: "client",
        text: "Second turn keeps minimap visible",
        createdAt: "2026-12-23T00:00:02Z",
      },
    ];
    const shell = makeThreadShell("t-md", "Markdown Thread", items.length);
    store.applyShellMessage({
      type: "snapshot",
      seq: 2,
      projects: [
        {
          id: "proj-md",
          title: "Markdown Lab",
          workspaceRoot: "/tmp/md-lab",
          defaultModelSelection: null,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [shell],
    });
    store.applyThreadMessage("t-md", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(shell, items),
    });
    registry.activeEnvironmentId.set(saved.environmentId);
    registry.activeThreadId.set("t-md");
    mode.set("timeline");
    status.set("ready");
  };

  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row flex-wrap items-center gap-2">
        <Button
          testID="md-finish-stream"
          onPress={() => {
            markdown.set(
              [
                "Finished reply:",
                "",
                '```html title="card.html"',
                "<h1>Hello</h1>",
                "<script>alert(1)</script>",
                '<p>Safe body <a href="file:///etc/passwd">host file</a></p>',
                '<img src="https://evil.example/x.png" alt="tracking pixel">',
                "```",
                "",
                "```mermaid",
                "graph LR",
                "  A --> B",
                "```",
                "",
                "```svg",
                '<svg onload="alert(1)"><circle cx="10" cy="10" r="5"/></svg>',
                "```",
                "",
                "![md-img](https://evil.example/md.png)",
              ].join("\n"),
            );
            streaming.set(false);
          }}
        >
          <Text>Finish stream</Text>
        </Button>
        <Button
          testID="md-open-script-only"
          onPress={() =>
            preview.set({
              title: "Script only",
              language: "html",
              code: "<script>alert(1)</script><style>body{display:none}</style>",
            })
          }
        >
          <Text>Open script-only</Text>
        </Button>
        <Button
          testID="md-init-timeline"
          onPress={() => {
            void initTimeline();
          }}
        >
          <Text>Init timeline</Text>
        </Button>
        <Text testID="md-status">{status()}</Text>
        <Text testID="md-copied-count">{`copied:${copiedTexts().length}`}</Text>
        <Text testID="md-copied-last">{copiedTexts()[copiedTexts().length - 1] ?? ""}</Text>
        <Text testID="md-links">{`links:${openedLinks().join(",")}`}</Text>
      </View>

      <If when={mode() === "standalone"}>
        <Scroll class="flex-1 min-h-0">
          <TimelineMarkdown
            markdown={markdown()}
            streaming={streaming()}
            onLinkPress={(url) => openedLinks.update((list) => [...list, url])}
            onOpenHtmlPreview={(req) => preview.set(req)}
            onCopyText={recordCopy}
          />
        </Scroll>
      </If>

      <If when={mode() === "timeline"}>
        <View class="flex-1 min-h-0 border border-border/60 rounded-lg overflow-hidden">
          <Timeline
            registry={registry}
            onOpenFile={(path, line) => openedLinks.update((list) => [...list, `file:${path}:${line}`])}
          />
        </View>
      </If>

      <HtmlPreviewDialog
        request={preview()}
        onClose={() => preview.set(null)}
        onCopyText={recordCopy}
      />
    </View>
  );
}

mount(MarkdownExtensionsFixture);
