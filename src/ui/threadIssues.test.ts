import { expect, test } from "nsh/test";

import type { ProjectId, ThreadId, ThreadIssueLink } from "../contracts";
import {
  commentThreadIssue,
  linkThreadIssue,
  listProjectIssues,
  listThreadIssues,
  readThreadIssue,
  unlinkThreadIssue,
} from "../runtime/rpcClient";
import {
  deduplicateIssueLinks,
  formatIssueChipLabel,
  formatIssueTooltip,
  issueLinkKey,
  issueStateLabel,
  parseIssueInput,
} from "./threadIssues";

function makeLink(overrides?: Partial<ThreadIssueLink>): ThreadIssueLink {
  return {
    threadId: "thr_1" as ThreadId,
    forge: "github",
    host: "github.com",
    repository: "acme/studio",
    number: 42,
    url: "https://github.com/acme/studio/issues/42",
    displayKey: "#42",
    title: "Fix focus ring",
    state: "open",
    source: "manual",
    linkedAt: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

test("parseIssueInput handles GitHub/Forgejo URLs, shorthand, and rejects PR URLs", () => {
  expect(parseIssueInput("https://github.com/acme/studio/issues/42")).toEqual({
    url: "https://github.com/acme/studio/issues/42",
    repository: "acme/studio",
    number: 42,
  });
  expect(parseIssueInput("https://codeberg.org/team/app/issues/7")).toEqual({
    url: "https://codeberg.org/team/app/issues/7",
    repository: "team/app",
    number: 7,
  });
  expect(parseIssueInput("owner/repo#99")).toEqual({
    reference: "owner/repo#99",
    repository: "owner/repo",
    number: 99,
  });
  expect(parseIssueInput("#12")).toEqual({ reference: "#12", number: 12 });
  expect(parseIssueInput("12")).toEqual({ reference: "#12", number: 12 });

  expect(parseIssueInput("")).toBeNull();
  expect(parseIssueInput("0")).toBeNull();
  expect(parseIssueInput("https://github.com/acme/studio/pull/42")).toBeNull();
  expect(parseIssueInput("https://codeberg.org/acme/studio/pulls/42")).toBeNull();
  expect(parseIssueInput("javascript:alert(1)")).toBeNull();
});

test("issue formatting and deduplication helpers", () => {
  const first = makeLink({ number: 42, host: "GitHub.com", repository: "Acme/Studio" });
  const dup = makeLink({ number: 42, host: "github.com", repository: "acme/studio" });
  const second = makeLink({ number: 43, state: "closed", title: "Done" });

  expect(issueLinkKey(first)).toBe(issueLinkKey(dup));
  expect(deduplicateIssueLinks([first, dup, second])).toHaveLength(2);
  expect(formatIssueChipLabel(first)).toBe("#42");
  expect(formatIssueChipLabel(makeLink({ displayKey: "", number: 9 }))).toBe("#9");
  expect(issueStateLabel("open")).toBe("Open");
  expect(issueStateLabel("closed")).toBe("Closed");
  expect(formatIssueTooltip(first)).toBe("#42 · Open — Fix focus ring");
});

test("rpcClient issue endpoints hit expected URLs, methods, and auth headers", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      auth: headers?.Authorization ?? null,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    const url = String(input);
    let payload: unknown = {};
    if (url.endsWith("/issues") && (init?.method ?? "GET") === "GET") {
      payload = { issues: [makeLink()] };
    } else if (url.endsWith("/issues") && init?.method === "POST") {
      payload = { issue: makeLink(), alreadyLinked: false };
    } else if (url.endsWith("/issues") && init?.method === "DELETE") {
      payload = { host: "github.com", repository: "acme/studio", number: 42, wasLinked: true };
    } else if (url.includes("/issues/42/comments")) {
      payload = { id: "c1", author: "alice", body: "hi", createdAt: "2026-12-25T00:00:00Z" };
    } else if (url.includes("/issues/42")) {
      payload = {
        ...makeLink(),
        labels: [],
        assignees: [],
        author: "alice",
        body: "desc",
        createdAt: "2026-12-25T00:00:00Z",
        updatedAt: "2026-12-25T00:00:00Z",
        closedAt: null,
        commentCount: 0,
        comments: [],
        commentsTruncated: false,
        writable: true,
      };
    } else if (url.includes("/api/projects/")) {
      payload = {
        forge: "github",
        host: "github.com",
        repository: "acme/studio",
        issues: [],
        truncated: false,
      };
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const tid = "thr_1" as ThreadId;
    const pid = "prj_1" as ProjectId;
    const listed = await listThreadIssues("http://127.0.0.1:4242", "tok", tid);
    expect(listed.issues).toHaveLength(1);

    const linked = await linkThreadIssue("http://127.0.0.1:4242", "tok", tid, { reference: "#42" });
    expect(linked.alreadyLinked).toBe(false);

    const detail = await readThreadIssue("http://127.0.0.1:4242", "tok", tid, 42, {
      host: "github.com",
      repository: "acme/studio",
    });
    expect(detail.number).toBe(42);

    const comment = await commentThreadIssue("http://127.0.0.1:4242", "tok", tid, 42, {
      body: "hi",
    });
    expect(comment.id).toBe("c1");

    const projIssues = await listProjectIssues("http://127.0.0.1:4242", "tok", pid, {
      state: "open",
      query: "focus",
      limit: 10,
    });
    expect(projIssues.repository).toBe("acme/studio");

    const unlinked = await unlinkThreadIssue("http://127.0.0.1:4242", "tok", tid, {
      host: "github.com",
      repository: "acme/studio",
      number: 42,
    });
    expect(unlinked.wasLinked).toBe(true);

    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "GET", "POST", "GET", "DELETE"]);
    expect(calls.every((c) => c.auth === "Bearer tok")).toBe(true);
    expect(calls[2]?.url).toContain("host=github.com");
    expect(calls[4]?.url).toContain("query=focus");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
