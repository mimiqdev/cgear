import { describe, expect, test } from "nsh/test";

import type {
  EnvironmentId,
  ProjectId,
  ProjectShell,
  ThreadId,
  ThreadShell,
  TopicId,
  TopicShell,
} from "../contracts";
import { buildAllTopicRows, filterAllTopicRows } from "./allTopicsLogic";
import type { ScopedAttentionItem } from "./needsYouLogic";

function makeTopic(
  id: string,
  title: string,
  status: "active" | "archived",
  updatedAt: string,
): TopicShell {
  return {
    id: id as TopicId,
    slug: title.toLowerCase().replace(/\s+/g, "-"),
    title,
    briefMd: "",
    briefRevision: 1,
    leadThreadId: `lead_${id}` as ThreadId,
    scratchProjectId: `scratch_${id}` as ProjectId,
    status,
    leadMode: "read_only",
    strictEnforcement: false,
    workerRuntimeCeiling: "full-access",
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 15,
    revision: 1,
    projects: [
      {
        topicId: id as TopicId,
        projectId: "proj_a" as ProjectId,
        isPrimary: true,
        note: "API",
        addedAt: "2026-12-01T00:00:00Z",
      },
    ],
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt,
    ...(status === "archived" ? { archivedAt: updatedAt } : {}),
  };
}

function makeProject(id: string, title: string): ProjectShell {
  return {
    id: id as ProjectId,
    title,
    workspaceRoot: `/tmp/${id}`,
    projectKind: "user",
    defaultModelSelection: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    archivedAt: null,
  };
}

function makeWorker(id: string, leadId: string, status: ThreadShell["status"]): ThreadShell {
  return {
    id: id as ThreadId,
    projectId: "proj_a" as ProjectId,
    title: id,
    createdBy: "agent",
    creationSource: "mcp",
    providerInstanceId: "pi",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    lineage: {
      parentThreadId: leadId as ThreadId,
      relationshipToParent: "subagent",
      rootThreadId: leadId as ThreadId,
    },
    status,
    activeRunId: status === "running" ? "run_1" : null,
    latestRunId: "run_1",
    activeProviderThreadId: null,
    lastError: null,
    latestMessagePreview: null,
    pendingRequestCount: status === "waiting_approval" ? 1 : 0,
    itemCount: 1,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    archivedAt: null,
    queueHeld: false,
    tags: [],
    sideChat: false,
    sessionEpoch: 1,
    contextPolicy: "normal",
  };
}

describe("allTopicsLogic", () => {
  test("scopes remote attention to its owning environment and excludes ordinary forks", () => {
    const topic = makeTopic("shared", "Build", "active", "2026-12-26T00:00:00Z");
    const fork = makeWorker("fork", "lead_shared", "running");
    const envs = ["A", "B"].map((environmentId) => ({
      environmentId,
      environmentName: environmentId,
      topics: [topic],
      threads: [{ ...fork, lineage: { ...fork.lineage, relationshipToParent: "fork" as const } }],
      projects: [],
    }));
    const request: ScopedAttentionItem = {
      key: "command", environmentId: "A", environmentName: "A", stale: false,
      item: {
        topicId: topic.id, targetEnvironmentId: "remote", threadId: "worker",
        requestKind: "command", requestId: "same", title: "Build", createdAt: topic.updatedAt,
      },
    };
    const rows = buildAllTopicRows(envs, [
      request, request,
      { ...request, key: "secret", item: { ...request.item, requestKind: "secret_request" } },
    ]);
    expect(rows.map((row) => [row.environmentId, row.needsYouCount])).toEqual([["A", 2], ["B", 0]]);
    expect(rows[0]!.runningWorkers).toBe(0);
    expect(rows[0]!.totalWorkers).toBe(0);
  });

  test("projects topics across environments, prioritizes Needs You, and filters cleanly", () => {
    const env1 = "env_local" as EnvironmentId;
    const env2 = "env_peer" as EnvironmentId;
    const t1 = makeTopic("t1", "Auth Migration", "active", "2026-12-26T01:00:00Z");
    const t2 = makeTopic("t2", "Legacy Cleanup", "archived", "2026-12-26T02:00:00Z");
    const t3 = makeTopic("t3", "Remote Build", "active", "2026-12-26T00:30:00Z");

    const attention: ScopedAttentionItem[] = [
      {
        key: `${env2}:req_1`,
        environmentId: env2,
        environmentName: "Build Box",
        stale: false,
        item: {
          requestId: "req_1",
          requestKind: "command",
          topicId: "t3" as TopicId,
          threadId: "w_remote" as ThreadId,
          title: "Approve build command",
          createdAt: "2026-12-26T00:35:00Z",
        },
      },
    ];

    const rows = buildAllTopicRows(
      [
        {
          environmentId: env1,
          environmentName: "Local",
          topics: [t1, t2],
          projects: [makeProject("proj_a", "Core API")],
          threads: [makeWorker("w1", "lead_t1", "running")],
        },
        {
          environmentId: env2,
          environmentName: "Build Box",
          topics: [t3],
          projects: [makeProject("proj_a", "Remote Repo")],
          threads: [makeWorker("w_remote", "lead_t3", "waiting_approval")],
        },
      ],
      attention,
    );

    expect(rows.map((r) => r.topic.id)).toEqual(["t3", "t1", "t2"]);
    expect(rows[0]!.needsYouCount).toBe(1);
    expect(rows[0]!.hasHighAttention).toBe(true);
    expect(rows[0]!.waitingWorkers).toBe(1);
    expect(rows[1]!.runningWorkers).toBe(1);
    expect(rows[1]!.projectTitles).toEqual(["Core API"]);

    expect(filterAllTopicRows(rows, "active", "").map((r) => r.topic.id)).toEqual(["t3", "t1"]);
    expect(filterAllTopicRows(rows, "archived", "").map((r) => r.topic.id)).toEqual(["t2"]);
    expect(filterAllTopicRows(rows, "all", "build box").map((r) => r.topic.id)).toEqual(["t3"]);
  });
});
