import { computed, mount, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";

import type {
  FileContent,
  FileWriteRequest,
  FileWriteResult,
  RunRecord,
  ThreadDetail,
  ThreadShell,
  TurnItem,
} from "../contracts";
import { ClientRegistry } from "../runtime";
import type { AssistantCitation, AssistantCitationJumpRequest } from "./assistantCitations";
import type { HtmlPreviewRequest } from "./markdownExtensions";
import { HtmlPreviewDialog } from "./MarkdownExtensions";
import { EMPTY_FILE_SHA256 } from "./proposedPlan";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { Timeline } from "./Timeline";

const LONG_PLAN_MARKDOWN = [
  "# Migrate Scheduler Queue",
  "",
  "## Summary",
  "",
  ...Array.from({ length: 22 }, (_, i) => `- Step ${i + 1}: implement unit ${i + 1}`),
  "",
  "```html title=\"preview.html\"",
  "<p>Plan preview snippet</p>",
  "```",
].join("\n");

function makeThreadShell(
  id: string,
  title: string,
  interactionMode: "default" | "plan",
  itemCount: number,
): ThreadShell {
  const now = "2026-12-23T00:00:00Z";
  return {
    id,
    projectId: "proj-b33",
    title,
    createdBy: "user",
    creationSource: "client",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode,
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
    workspace: { mode: "shared", backend: "git-worktree", rootPath: "/tmp/b33-workspace" },
  };
}

function makeRun(
  id: string,
  threadId: string,
  ordinal: number,
  interactionMode: "default" | "plan",
): RunRecord {
  return {
    id,
    threadId,
    ordinal,
    status: "completed",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required",
    interactionMode,
    createdBy: "user",
    creationSource: "client",
    requestedAt: "2026-12-23T00:00:00Z",
    startedAt: "2026-12-23T00:00:00Z",
    completedAt: "2026-12-23T00:00:01Z",
    error: null,
  };
}

function makeDetail(
  thread: ThreadShell,
  runs: RunRecord[],
  items: TurnItem[],
): ThreadDetail {
  return {
    thread,
    runs,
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

export function ProposedPlanFixture() {
  const mode = signal<"standalone" | "timeline">("standalone");
  const streaming = signal(true);
  const closed = signal(false);
  const planMarkdown = signal("# Migrate Scheduler Queue\n\n- Drafting step 1");
  const jumpKey = signal<string | null>(null);
  const htmlPreview = signal<HtmlPreviewRequest | null>(null);
  const copied = signal<string[]>([]);
  const quoted = signal<string[]>([]);
  const readCalls = signal<string[]>([]);
  const writeCalls = signal<FileWriteRequest[]>([]);
  const scenario = signal<"new" | "existing" | "empty" | "forbidden" | "race" | "double-conflict">("new");
  const status = signal("ready");

  let raceTriggered = false;
  let doubleConflictTriggered = false;

  const mockReadFile = async (path: string): Promise<FileContent> => {
    readCalls.update((list) => [...list, path]);
    const current = scenario();
    if (current === "forbidden") {
      throw Object.assign(new Error("Forbidden: missing orchestration:operate"), { status: 403 });
    }
    if (current === "empty") {
      return {
        path,
        content: "",
        sha256: EMPTY_FILE_SHA256,
        sizeBytes: 0,
        binary: false,
        exists: true,
        truncated: false,
      };
    }
    if (current === "existing" || current === "double-conflict") {
      return {
        path,
        content: "# Old Plan\n- Keep me safe\n",
        sha256: "aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000",
        sizeBytes: 26,
        binary: false,
        exists: true,
        truncated: false,
      };
    }
    return { path, exists: false, content: "", sha256: "", sizeBytes: 0, binary: false, truncated: false };
  };

  const mockWriteFile = async (request: FileWriteRequest): Promise<FileWriteResult> => {
    writeCalls.update((list) => [...list, request]);
    const current = scenario();
    if (current === "race" && !raceTriggered) {
      raceTriggered = true;
      return {
        path: request.path,
        sha256: "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
        missing: false, conflict: true,
        diskContent: "# Created concurrently\n",
      };
    }
    if (current === "double-conflict" && !doubleConflictTriggered) {
      doubleConflictTriggered = true;
      return {
        path: request.path,
        sha256: "9999888877776666555544443333222211110000ffffeeeeddddccccbbbbaaaa",
        missing: false, conflict: true,
        diskContent: "# Updated again on disk\n",
      };
    }
    return {
      path: request.path,
      sha256: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      missing: false, conflict: false,
    };
  };

  // Timeline mode state
  const registry = new ClientRegistry();
  const capturedCitations = signal<AssistantCitation[]>([]);
  const requestedCitation = signal<AssistantCitationJumpRequest | null>(null);
  let activationCounter = 0;

  const initTimeline = async () => {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 7360,
      useTls: false,
      code: "invite-b33",
      deviceLabel: "B33 Fixture",
    });
    const store = registry.getStore(saved.environmentId);
    if (store === null || store === undefined) {
      status.set("missing-store");
      return;
    }
    const threadA = makeThreadShell("t-plan", "Plan Thread", "plan", 4);
    const threadB = makeThreadShell("t-default", "Default Thread", "default", 1);

    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [
        {
          id: "proj-b33",
          title: "B33 Lab",
          workspaceRoot: "/tmp/b33-workspace",
          defaultModelSelection: null,
          createdAt: "2026-12-23T00:00:00Z",
          updatedAt: "2026-12-23T00:00:00Z",
          archivedAt: null,
        },
      ],
      threads: [threadA, threadB],
    });
    store.applyThreadMessage("t-plan", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(
        threadA,
        [
          makeRun("r-default", "t-plan", 1, "default"),
          makeRun("r-plan-ordinary", "t-plan", 2, "plan"),
          makeRun("r-plan", "t-plan", 3, "plan"),
        ],
        [
          {
            type: "assistant_message",
            id: "a-default-tag",
            threadId: "t-plan",
            runId: "r-default",
            text: "<proposed_plan>\n# Should Not Be Card\n- Default mode\n</proposed_plan>",
            streaming: false,
            createdAt: "2026-12-23T00:00:01Z",
            updatedAt: "2026-12-23T00:00:01Z",
          },
          {
            type: "assistant_message",
            id: "a-ordinary-md",
            threadId: "t-plan",
            runId: "r-plan-ordinary",
            text: "# Plan\n\n1. Ordinary markdown in plan mode\n2. Must not trigger card",
            streaming: false,
            createdAt: "2026-12-23T00:00:02Z",
            updatedAt: "2026-12-23T00:00:02Z",
          },
          {
            type: "assistant_message",
            id: "a-plan",
            threadId: "t-plan",
            runId: "r-plan",
            text: `Here is the proposal:\n\n<proposed_plan>\n${LONG_PLAN_MARKDOWN}\n</proposed_plan>\n\nReady when you are.`,
            streaming: false,
            createdAt: "2026-12-23T00:00:03Z",
            updatedAt: "2026-12-23T00:00:03Z",
          },
        ],
      ),
    });
    store.applyThreadMessage("t-default", {
      type: "snapshot",
      seq: 2,
      detail: makeDetail(threadB, [makeRun("r-b", "t-default", 1, "default")], [
        {
          type: "assistant_message",
          id: "b-1",
          threadId: "t-default",
          runId: "r-b",
          text: "<proposed_plan>\n# Default Thread Plan\n</proposed_plan>",
          streaming: false,
          createdAt: "2026-12-23T00:00:04Z",
          updatedAt: "2026-12-23T00:00:04Z",
        },
      ]),
    });
    registry.activeEnvironmentId.set(saved.environmentId);
    registry.activeProjectId.set("proj-b33");
    registry.selectThread("t-plan");
    mode.set("timeline");
    status.set("timeline-ready");
  };

  const triggerJumpToLastCitation = () => {
    const last = capturedCitations()[capturedCitations().length - 1];
    if (last === undefined) return;
    activationCounter += 1;
    requestedCitation.set({ citation: last, activation: activationCounter });
  };

  const lastWriteJson = computed(() => {
    const calls = writeCalls();
    return calls.length === 0 ? "" : JSON.stringify(calls[calls.length - 1]);
  });

  return (
    <View class="flex-1 bg-background p-3 gap-2">
      <View class="flex-row flex-wrap items-center gap-1.5 border-b border-border/60 pb-2">
        <Button
          testID="b33-finish-long"
          onPress={() => {
            streaming.set(false);
            closed.set(true);
            planMarkdown.set(LONG_PLAN_MARKDOWN);
          }}
        >
          <Text>Finish long</Text>
        </Button>
        <Button
          testID="b33-jump-1"
          onPress={() => jumpKey.set("env-1:t-1:m-1:1")}
        >
          <Text>Jump 1</Text>
        </Button>
        <Button
          testID="b33-jump-2"
          onPress={() => jumpKey.set("env-1:t-1:m-1:2")}
        >
          <Text>Jump 2</Text>
        </Button>
        <Button testID="b33-scenario-new" onPress={() => scenario.set("new")}>
          <Text>New</Text>
        </Button>
        <Button testID="b33-scenario-empty" onPress={() => scenario.set("empty")}>
          <Text>Empty</Text>
        </Button>
        <Button testID="b33-scenario-existing" onPress={() => scenario.set("existing")}>
          <Text>Existing</Text>
        </Button>
        <Button testID="b33-scenario-forbidden" onPress={() => scenario.set("forbidden")}>
          <Text>Forbidden</Text>
        </Button>
        <Button
          testID="b33-scenario-race"
          onPress={() => {
            raceTriggered = false;
            scenario.set("race");
          }}
        >
          <Text>Race</Text>
        </Button>
        <Button
          testID="b33-scenario-double"
          onPress={() => {
            doubleConflictTriggered = false;
            scenario.set("double-conflict");
          }}
        >
          <Text>Double</Text>
        </Button>
        <Button testID="b33-init-timeline" onPress={() => void initTimeline()}>
          <Text>Timeline</Text>
        </Button>
        <Button testID="b33-jump-citation" onPress={triggerJumpToLastCitation}>
          <Text>Jump citation</Text>
        </Button>
        <Button
          testID="b33-switch-default"
          onPress={() => registry.selectThread("t-default")}
        >
          <Text>Default thread</Text>
        </Button>
        <Text testID="b33-status">{status()}</Text>
        <Text testID="b33-copied-count">{`copied:${copied().length}`}</Text>
        <Text testID="b33-quoted-count">{`quoted:${quoted().length}`}</Text>
        <Text testID="b33-citation-count">{`citations:${capturedCitations().length}`}</Text>
        <Text testID="b33-read-count">{`reads:${readCalls().length}`}</Text>
        <Text testID="b33-write-count">{`writes:${writeCalls().length}`}</Text>
        <Text testID="b33-last-write">{lastWriteJson()}</Text>
      </View>

      <If when={mode() === "standalone"}>
        <Scroll class="flex-1 min-h-0">
          <View class="self-center w-full" style={{ maxWidth: 736 }}>
            <ProposedPlanCard
              planMarkdown={planMarkdown()}
              streaming={streaming()}
              closed={closed()}
              testIdPrefix="plan-demo"
              workspaceRoot="/tmp/b33-workspace"
              citationJumpKey={jumpKey()}
              onOpenHtmlPreview={(req) => htmlPreview.set(req)}
              onCopyText={(text) => {
                copied.update((list) => [...list, text]);
                return Promise.resolve();
              }}
              onQuotePlan={(text) => quoted.update((list) => [...list, text])}
              onReadFile={mockReadFile}
              onWriteFile={mockWriteFile}
            />
          </View>
        </Scroll>
      </If>

      <If when={mode() === "timeline"}>
        <View class="flex-1 min-h-0">
          <Timeline
            registry={registry}
            onQuoteCitation={(citation) =>
              capturedCitations.update((list) => [...list, citation])
            }
            requestedCitation={requestedCitation()}
            onClearRequestedCitation={() => requestedCitation.set(null)}
          />
        </View>
      </If>

      <HtmlPreviewDialog
        request={htmlPreview()}
        onClose={() => htmlPreview.set(null)}
        onCopyText={(text) => {
          copied.update((list) => [...list, text]);
          return Promise.resolve();
        }}
      />
    </View>
  );
}

mount(ProposedPlanFixture);
