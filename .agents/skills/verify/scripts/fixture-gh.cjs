#!/usr/bin/env node
// Local-only PR fixture for the isolated Chromium driver.
const [cmd, verb, target, route] = process.argv.slice(2);
const branch = "verify-pr";
const url = "https://github.example.invalid/test/sample/pull/31";
const reply = value => process.stdout.write(JSON.stringify(value));
if (cmd === "pr" && verb === "view" && target === "32") {
  const sha = require("node:child_process").execFileSync("git", ["rev-parse", "refs/pull/32/head"], { encoding: "utf8" }).trim();
  reply({ number: 32, title: "Review checkout", url: url.replace("/31", "/32"), state: "OPEN",
    isDraft: false, headRefOid: sha, headRefName: "from-fork", baseRefName: "main", statusCheckRollup: [] });
} else if (cmd === "pr" && verb === "view" && (target === branch || target === "31")) {
  reply({ number: 31, title: "Verify activity", url, state: "OPEN", isDraft: false,
    isCrossRepository: true, headRepository: {name: "fork"}, headRepositoryOwner: {login: "reviewer"},
    headRefOid: process.argv.at(-1).split(",").includes("headRefOid")
      ? (require("node:fs").existsSync(".git/verify-head-changed") ? "fedcba98" : "1234abcd").repeat(5)
      : undefined,
    headRefName: branch, baseRefName: "main", statusCheckRollup: require("node:fs").existsSync(".git/verify-ci-passed")
      ? [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: url }] : [] });
} else if (cmd === "api" && verb === "--hostname" && target === "github.example.invalid") {
  switch (route) {
    case "graphql": {
      const pr = { id: "PR31", url, headRefName: branch };
      const data = { repository: { pullRequest: pr } };
      const comment = (id, body) => ({ id, body, isMinimized: false, author: { login: "dev" } });
      const last = { hasNextPage: false };
      if (process.argv.includes("thread=t1") && process.argv.includes("after=reply+/=")) {
        data.node = { id: "t1", pullRequest: { id: pr.id }, comments: {
          nodes: [comment("c1", "Repeated"), comment("c2", "Follow up")], pageInfo: last,
        } };
      } else {
        const more = process.argv.includes("after=threads+/=");
        pr.reviewThreads = { pageInfo: more ? last : { hasNextPage: true, endCursor: "threads+/=" },
          nodes: [{ id: more ? "t2" : "t1", path: "src/file.rs", line: 14,
            diffSide: more ? "LEFT" : "RIGHT", isResolved: more, isOutdated: more,
            comments: { nodes: [comment(more ? "c3" : "c1", "Review comment")],
              pageInfo: more ? last : { hasNextPage: true, endCursor: "reply+/=" } } }] };
      }
      reply({ data });
      break;
    }
    case "repos/test/sample/pulls/31":
      reply({ number: 31, head: { ref: branch, sha: (require("node:fs").existsSync(".git/verify-head-changed") ? "fedcba98" : "1234abcd").repeat(5) }, html_url: url });
      break;
    case "repos/test/sample/pulls/31/artifacts?per_page=5&page=1&commit_oid=" + "1234abcd".repeat(5):
      process.stdout.write("HTTP/2 200 OK\r\n\r\n");
      reply([{number: 88, name: "Bench results", type: "embedded_html", body: "<b>benchmark</b>",
        commit_oid: "1234abcd".repeat(5), updated_by_actor: {login: "dev"}, updated_at: "2026-12-24"}]);
      break;
    case "repos/test/sample/issues/31/comments?page=1&per_page=30":
      reply(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, user: { login: "dev" }, body: "Comment " + (i + 1) })));
      break;
    case "repos/test/sample/issues/31/comments?page=2&per_page=30":
      reply([{ id: 31, user: { login: "dev" }, body: "Last comment" }]);
      break;
    case "repos/test/sample/pulls/31/reviews?page=1&per_page=30":
      reply([{ id: 32, user: { login: "reviewer" }, state: "APPROVED", body: "Ready" }]);
      break;
    case "repos/test/sample/pulls/31/commits?page=1&per_page=30":
      if (require("node:fs").existsSync(".git/verify-head-changed")) {
        reply([{ sha: "fedcba9", commit: { message: "Replacement commit", author: { name: "dev" } } }]);
      } else {
        reply(Array.from({length: 30}, (_, i) => ({
          sha: (0xabc1234 + i).toString(16), commit: { message: "Original " + i, author: { name: "dev" } }
        })));
      }
      break;
    default: process.exitCode = 1;
  }
} else {
  console.error("no pull requests found");
  process.exitCode = 1;
}
