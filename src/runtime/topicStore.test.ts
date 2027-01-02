import { describe, expect, test } from "nsh/test";

import type {
  TopicDetail,
  TopicMemoryHistoryRecord,
  TopicShell,
} from "../contracts";
import { EnvironmentStore } from "./environmentStore";
import { listTopicMemoryHistoryHttp, listTopicsHttp } from "./rpcClient";

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic_1",
    slug: "auth-migration",
    title: "Auth Migration",
    briefMd: "Initial brief",
    briefRevision: 1,
    leadThreadId: "th_lead_1",
    leadMode: "read_only",
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    autoDreamEnabled: true,
    lastDreamRunOrdinal: 0,
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 15,
    status: "active",
    revision: 1,
    projects: [],
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

function makeDetail(topic: TopicShell): TopicDetail {
  return {
    topic,
    memoryEntries: [],
  };
}

describe("topicStore and HTTP parsing", () => {
  test("listTopicsHttp and listTopicMemoryHistoryHttp parse bare JSON arrays", async () => {
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    const sampleTopic = makeTopic({ id: "topic_http_1", revision: 3 });
    const sampleHistory: TopicMemoryHistoryRecord[] = [
      {
        id: "tmh_1",
        entryId: "tmem_1",
        revision: 1,
        topicRevision: 2,
        action: "create",
        author: "user",
        snapshot: {
          id: "tmem_1",
          topicId: "topic_http_1",
          slug: "sqlite",
          kind: "decision",
          summary: "Use SQLite",
          injectionScope: "on_demand",
          content: "Use SQLite",
          status: "active",
          locked: false,
          author: "user",
          revision: 1,
          createdAt: "2026-12-26T10:00:00Z",
          updatedAt: "2026-12-26T10:00:00Z",
        },
        createdAt: "2026-12-26T10:00:00Z",
      },
    ];

    globalThis.fetch = (async (input: string | URL | { url: string }) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes("/memory/")) {
        return new Response(JSON.stringify(sampleHistory), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([sampleTopic]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const topics = await listTopicsHttp("http://127.0.0.1:7319", "tok_1");
      expect(topics.map((t) => t.id)).toEqual(["topic_http_1"]);
      expect(seenUrls[0]).toContain("includeArchived=true");

      const history = await listTopicMemoryHistoryHttp(
        "http://127.0.0.1:7319",
        "tok_1",
        "topic_http_1",
        "tmem_1",
      );
      expect(history.length).toBe(1);
      expect(history[0]?.id).toBe("tmh_1");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("EnvironmentStore.setTopicDetail enforces monotonic revision and avoids no-op topics array replacement", () => {
    const store = new EnvironmentStore("env_1");
    const rev2 = makeTopic({ revision: 2, briefRevision: 2, briefMd: "v2" });
    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [],
      threads: [],
      topics: [rev2],
    });

    const topicsRefBefore = store.topics();

    // Same revision detail must NOT replace topics array (prevents fetch loop).
    const sameApplied = store.setTopicDetail(makeDetail(makeTopic({ revision: 2, briefRevision: 2, briefMd: "v2" })));
    expect(sameApplied).toBe(true);
    expect(store.topics()).toBe(topicsRefBefore);

    // Stale revision detail must be rejected and must NOT overwrite newer projection.
    const staleApplied = store.setTopicDetail(makeDetail(makeTopic({ revision: 1, briefRevision: 1, briefMd: "stale" })));
    expect(staleApplied).toBe(false);
    expect(store.topics()[0]?.revision).toBe(2);
    expect(store.getTopicDetail("topic_1")?.topic.revision).toBe(2);

    // The shell advances while the last complete detail remains readable.
    store.applyShellMessage({
      type: "topicUpserted",
      seq: 2,
      topic: makeTopic({ revision: 3, briefRevision: 2, briefMd: "v2" }),
    });
    expect(store.topics()[0]?.revision).toBe(3);
    expect(store.getTopicDetail("topic_1")?.topic.revision).toBe(2);

    // Newer HTTP detail at rev 4 must NOT be rolled back by older WS topicUpserted (rev 3) or snapshot (rev 3).
    store.setTopicDetail(makeDetail(makeTopic({ revision: 4, briefRevision: 3, briefMd: "v4" })));
    store.applyShellMessage({
      type: "topicUpserted",
      seq: 3,
      topic: makeTopic({ revision: 3, briefRevision: 2, briefMd: "stale-ws" }),
    });
    expect(store.topics()[0]?.revision).toBe(4);
    expect(store.getTopicDetail("topic_1")?.topic.revision).toBe(4);

    store.applyShellMessage({
      type: "snapshot",
      seq: 4,
      projects: [],
      threads: [],
      topics: [makeTopic({ revision: 3, briefRevision: 2, briefMd: "stale-snap" })],
    });
    expect(store.topics()[0]?.revision).toBe(4);

    // Listing topics preserves newly added WS topics and the last complete detail.
    store.applyShellMessage({
      type: "topicUpserted",
      seq: 5,
      topic: makeTopic({ id: "topic_ws_new", leadThreadId: "th_lead_2", revision: 1 }),
    });
    store.reconcileTopics([makeTopic({ revision: 5, briefRevision: 4, briefMd: "v5" })]);
    expect(store.topics().map((t) => t.id).sort()).toEqual(["topic_1", "topic_ws_new"]);
    expect(store.topics().find((t) => t.id === "topic_1")?.revision).toBe(5);
    expect(store.getTopicDetail("topic_1")?.topic.revision).toBe(4);

    // reset() clears topics and topicDetails.
    store.reset();
    expect(store.topics()).toEqual([]);
    expect(store.getTopicDetail("topic_1")).toBeNull();
  });

  test("snapshots retain detail until revalidation and evict it when the topic disappears", () => {
    const store = new EnvironmentStore("env_1");
    const cached = makeDetail(makeTopic());
    store.setTopicDetail(cached);
    const newer = makeTopic({ revision: 3 });
    const snapshot = { type: "snapshot" as const, projects: [], threads: [] };
    store.applyShellMessage({ ...snapshot, seq: 1, topics: [newer] });

    expect(store.topics()[0]?.revision).toBe(3);
    expect(store.getTopicDetail(newer.id)).toBe(cached);
    expect(store.setTopicDetail(makeDetail(makeTopic({ revision: 2 })))).toBe(false);
    expect(store.getTopicDetail(newer.id)).toBe(cached);

    const fresh = makeDetail(newer);
    store.setTopicDetail(fresh);
    expect(store.getTopicDetail(newer.id)).toBe(fresh);
    store.applyShellMessage({ ...snapshot, seq: 2, topics: [] });
    expect(store.getTopicDetail(newer.id)).toBeNull();
  });

  test("EnvironmentStore updates pendingAttention on snapshot, attentionUpdated, and clears on reset", () => {
    const store = new EnvironmentStore("env_1");
    const item1 = {
      threadId: "th_w1",
      topicId: "topic_1",
      requestKind: "command" as const,
      requestId: "req_1",
      title: "Approve command",
      createdAt: "2026-12-26T10:00:00Z",
    };
    const item2 = {
      threadId: "th_lead_1",
      topicId: "topic_1",
      requestKind: "automation_paused" as const,
      requestId: "topic_1",
      title: "Automation paused",
      createdAt: "2026-12-26T10:01:00Z",
    };

    store.applyShellMessage({
      type: "snapshot",
      seq: 1,
      projects: [],
      threads: [],
      topics: [makeTopic()],
      pendingAttention: [item1],
    });
    expect(store.pendingAttention()).toEqual([item1]);

    store.applyShellMessage({
      type: "topicUpserted",
      seq: 2,
      topic: makeTopic({ revision: 2, automationPaused: true }),
    });
    // Same-seq attentionUpdated emitted after a triggering shell event must not be dropped.
    store.applyShellMessage({
      type: "attentionUpdated",
      seq: 2,
      items: [item1, item2],
    });
    expect(store.pendingAttention()).toEqual([item1, item2]);

    store.reset();
    expect(store.pendingAttention()).toEqual([]);
  });
});
