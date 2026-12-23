#!/usr/bin/env node
// Local-only PR fixture for the isolated Chromium driver.
const [cmd, verb, target, route] = process.argv.slice(2);
const branch = "verify-pr";
const url = "https://github.example.invalid/test/sample/pull/31";
const reply = value => process.stdout.write(JSON.stringify(value));
if (cmd === "pr" && verb === "view" && target === branch) {
  reply({ number: 31, title: "Verify activity", url, state: "OPEN", isDraft: false,
    headRefName: branch, baseRefName: "main", statusCheckRollup: [] });
} else if (cmd === "api" && verb === "--hostname" && target === "github.example.invalid") {
  switch (route) {
    case "repos/test/sample/pulls/31":
      reply({ number: 31, head: { ref: branch }, html_url: url });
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
      reply([{ sha: "abc1234", commit: { message: "First commit", author: { name: "dev" } } }]);
      break;
    default: process.exitCode = 1;
  }
} else {
  console.error("no pull requests found");
  process.exitCode = 1;
}
