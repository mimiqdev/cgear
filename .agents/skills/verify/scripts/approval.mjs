import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export async function checkApproval({ projectDir, baseUrl, observerCode, codes, evidenceDir, record }) {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const pages = [];
  try {
    const sessions = [];
    const replies = [];
    const submissions = new Map();
    let attempts = 0;
    let cancellations = 0;
    let threadDeletes = 0;
    let interrupts = 0;
    const outputSubscriptions = [];
    const vcsFrames = [];
    const branchFrames = [];
    const prFrames = [];
    const progressFrames = [];
    const terminalArrows = [];
    const cursorReplies = [];
    const cursorChecks = new Set();
    const terminalConnections = new Map();
    const terminalSizes = [];
    const creations = [];
    let primarySocket;
    for (const code of codes) {
      const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
      pages.push(page);
      page.setDefaultTimeout(10000);
      await page.route("**/*", route =>
        route.request().url().startsWith(baseUrl + "/") ? route.continue() : route.abort());
      // Release both answers only after both clients have actually submitted.
      await page.routeWebSocket(url => url.host === new URL(baseUrl).host, ws => {
        const server = ws.connectToServer();
        if (page === pages[0]) primarySocket = { ws, server };
        const approvalRequests = new Set();
        ws.onMessage(message => {
          const frame = JSON.parse(message.toString());
          if (page === pages[0] && ["subscribeVcsStatus", "unsubscribeVcsStatus"].includes(frame.type)) vcsFrames.push(frame);
          if (frame.type === "subscribeCommandOutput" || frame.type === "unsubscribeCommandOutput") {
            outputSubscriptions.push(frame);
          }
          if (frame.type === "terminalInput" && /^\x1b\[\d+;\d+R$/.test(frame.data)) cursorReplies.push(frame.terminalId);
          if (frame.type === "terminalAttach") terminalConnections.set(frame.terminalId, ws);
          if (frame.type === "terminalResize") terminalSizes.push(frame);
          if (frame.type === "terminalInput" && ["\x1b[1;5D", "\x1b[D"].includes(frame.data)) {
            terminalArrows.push(frame);
          }
          if (frame.command?.type === "runInterrupt") interrupts++;
          if (frame.command?.type === "threadDelete") threadDeletes++;
          if (frame.command?.type === "threadCreate") creations.push(frame.command);
          if (frame.command?.type === "delegatedTaskCancel") cancellations++;
          if (frame.type !== "dispatchCommand" || frame.command.type !== "runtimeRequestRespond") {
            server.send(message);
            return;
          }
          attempts++;
          if (submissions.has(page)) return;
          approvalRequests.add(frame.requestId);
          submissions.set(page, () => server.send(message));
          if (submissions.size === 2) {
            for (const submit of submissions.values()) submit();
          }
        });
        server.onMessage(message => {
          const frame = JSON.parse(message.toString());
          if (frame.type === "terminalOutput" && frame.data.includes("A73_cursor_done")) cursorChecks.add(frame.terminalId);
          if (frame.type === "gitActionProgress") progressFrames.push({ frame, page });
          if (page === pages[0] && frame.type === "pullRequestStatus") prFrames.push(frame);
          if (page === pages[0] && frame.type === "vcsBranch") branchFrames.push(frame);
          if (page === pages[0] && frame.type === "vcsStatus") vcsFrames.push(frame);
          if (frame.type === "commandResult" && approvalRequests.has(frame.requestId)) {
            replies.push(frame.receipt.status);
          }
          ws.send(message);
        });
      });
      await page.goto(baseUrl);
      await page.getByPlaceholder("127.0.0.1").fill("127.0.0.1");
      await page.getByPlaceholder("7319").fill(new URL(baseUrl).port);
      await page.locator("input[type=password]").fill(code);
      const paired = page.waitForResponse("**/api/pairing/exchange");
      await page.getByText("Pair and connect", { exact: true }).click();
      sessions.push(await (await paired).json());
      await page.getByText("Paired environments", { exact: true }).waitFor({ state: "hidden" });
    }
    const headers = { authorization: "Bearer " + sessions[0].accessToken, "content-type": "application/json" };
    const request = async (endpoint, command) => {
      const res = await fetch(baseUrl + "/api/" + endpoint, {
        headers, method: command ? "POST" : "GET", body: JSON.stringify(command),
      });
      const body = await res.json();
      if (!res.ok || (command && body.status !== "accepted")) throw new Error("Failed " + endpoint);
      return body;
    };
    const [{ id: projectId }] = await request("projects");
    const manifestPath = path.join(projectDir, ".cgear.json");
    const setScript = code => fs.writeFileSync(manifestPath, JSON.stringify({
      scripts: [{ name: "Verify", command: "exit " + code, icon: "test" }],
    }));
    setScript(7);
    const threadId = "thr_" + crypto.randomUUID();
    const command = { threadId, createdBy: "user", creationSource: "client" };
    await request("rpc/dispatch", {
      ...command, type: "threadCreate", commandId: crypto.randomUUID(), projectId, title: "Approval test",
      modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "approval-required", interactionMode: "default",
    });
    await Promise.all(pages.map(page => page.getByTestId("thread-" + threadId).click()));
    if (process.argv.includes("--script-lifecycle")) {
      const client = pages[0];
      const settings = await fetch(baseUrl + "/api/threads/" + threadId + "/scripts", {
        method: "POST", headers, body: JSON.stringify({ expectedRevision: "", scripts: [
          { id: "settings:init", source: "settings", name: "Init", runOnWorktreeCreate: true,
            async: false, command: "echo init >> attempts; if test ! -f attempted; then touch attempted; exit 17; fi; touch ready" },
          { id: "settings:manual", source: "settings", name: "Manual", command: "echo manual >> invoked" },
          { id: "settings:done", source: "settings", name: "Done", runOnSettle: true,
            command: "test -f ready && echo done >> settled" },
        ] }),
      });
      if (!settings.ok) throw new Error("Could not save isolated script settings");
      const id = "thr_" + crypto.randomUUID();
      await request("rpc/dispatch", {
        ...command, type: "threadCreate", commandId: crypto.randomUUID(), projectId, threadId: id,
        title: "Worktree lifecycle", workspaceMode: "worktree",
        modelSelection: { instanceId: "pi", model: "default", options: [] },
        runtimeMode: "approval-required", interactionMode: "default",
      });
      const root = (await request("threads/" + id)).thread.workspace.rootPath;
      const row = client.getByTestId("thread-" + id);
      await row.click();
      const card = client.getByTestId("worktree-setup");
      await card.filter({hasText: "exit code 17"}).waitFor({timeout: 10000});
      record("setup-failure", await client.getByTestId("worktree-setup-terminal").isVisible() &&
        fs.existsSync(path.join(root, "attempted")) && !fs.existsSync(path.join(projectDir, "attempted")),
        "failed setup retains terminal access and writes only in the linked checkout");
      await client.screenshot({path: path.join(evidenceDir, "setup-failed.png")});
      const failed = await request("threads/" + id + "/scripts/setup");
      await client.getByTestId("worktree-setup-terminal").click();
      await client.getByTestId("terminal-exited-" + failed.terminalId).waitFor({timeout: 10000});
      record("setup-terminal", !!failed.terminalId, "Open terminal selects the failed setup session");
      await client.getByTestId("worktree-setup-retry").click();
      await card.waitFor({state: "detached", timeout: 10000});
      record("setup-retry", fs.readFileSync(path.join(root, "attempts"), "utf8") === "init\ninit\n" &&
        fs.existsSync(path.join(root, "ready")), "explicit retry succeeds once and clears the setup card");
      const invoked = path.join(root, "invoked");
      const runManual = async count => {
        await client.getByTestId("header-project-scripts").click();
        const response = client.waitForResponse(res => res.url().endsWith("/" + id + "/scripts/run"));
        await client.getByTestId("project-script-settings:manual").click();
        const terminal = await (await response).json();
        await client.getByTestId("terminal-pane-" + terminal.id).waitFor({timeout: 10000});
        for (let i = 0; i < 100; i++) {
          if (fs.existsSync(invoked) && fs.readFileSync(invoked, "utf8") === "manual\n".repeat(count)) return terminal.id;
          await client.waitForTimeout(50);
        }
        throw new Error("Manual script did not run exactly once");
      };
      const first = await runManual(1);
      const second = await runManual(2);
      record("script-reuse", first === second && first !== failed.terminalId &&
        !fs.existsSync(path.join(projectDir, "invoked")), "both actions select the same idle shell and preserve the failed setup terminal");
      await row.click({button: "right"});
      await client.getByTestId("sidebar-menu-thread-settle").click();
      await client.getByTestId("thread-settled-" + id).waitFor();
      const marker = path.join(root, "settled");
      for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await client.waitForTimeout(50);
      record("settle-script", fs.readFileSync(marker, "utf8") === "done\n" &&
        !fs.existsSync(path.join(projectDir, "settled")), "explicit settlement triggers the project command in the prepared checkout");
      return;
    }
    if (process.argv.includes("--pr-worktree")) {
      const client = pages[0];
      const git = (...args) => execFileSync("git", args, { cwd: projectDir, stdio: "ignore" });
      const gitRead = (...args) => execFileSync("git", args, { cwd: projectDir, encoding: "utf8" }).trim();
      // Use the temporary repo's own PR ref as an offline SSH upload-pack fixture.
      const originalHead = gitRead("rev-parse", "HEAD");
      const reviewBase = originalHead;
      const reviewTip = gitRead("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Reviewed update");
      git("config", "core.sshCommand", "sh -c 'exec git upload-pack .' fixture");
      git("config", "ssh.variant", "simple");
      git("remote", "add", "origin", "git@github.example.invalid:test/sample.git");
      git("update-ref", "refs/pull/32/head", reviewBase);
      await client.getByTestId("project-" + projectId).hover();
      await client.getByTestId("new-worktree-thread-" + projectId).click();
      await client.getByTestId("worktree-pr-toggle").click();
      await client.getByTestId("worktree-pr-reference").locator("input, textarea").fill("#32");
      await client.getByTestId("worktree-pr-preview").filter({hasText: reviewBase.slice(0, 12)}).waitFor();
      await client.getByTestId("worktree-new-branch").locator("input, textarea").fill("review/32");
      await client.getByTestId("worktree-base-create").click();
      await client.getByTestId("worktree-base-dialog").waitFor({state: "detached"});
      await client.getByTestId("header-pr-link").click();
      const atHead = client.getByTestId("pr-review-local").filter({hasText:"Worktree at PR head"});
      await atHead.waitFor();
      record("pr-isolated", gitRead("rev-parse", "review/32") === reviewBase &&
        gitRead("rev-parse", "HEAD") === originalHead, "PR #32 checkout leaves original HEAD unchanged");
      git("update-ref", "refs/pull/32/head", reviewTip);
      await client.getByTestId("pr-refresh").click();
      const checkout = (await request("threads/" + creations.at(-1).threadId)).thread.workspace.rootPath;
      const dirtyFile = path.join(checkout, "local-only");
      fs.writeFileSync(dirtyFile, "keep");
      const refused = client.waitForResponse("**/pull-request/fast-forward");
      await client.getByTestId("pr-fast-forward").click();
      const rejected = await refused;
      await client.getByText(/Cannot fast-forward/).waitFor();
      record("pr-local-edits", rejected.status() === 409 && gitRead("rev-parse", "review/32") === reviewBase &&
        fs.readFileSync(dirtyFile, "utf8") === "keep", "untracked changes block fast-forward without moving HEAD");
      fs.unlinkSync(dirtyFile);
      await client.getByTestId("pr-fast-forward").click();
      await atHead.waitFor();
      record("pr-fast-forward", gitRead("rev-parse", "review/32") === reviewTip &&
        gitRead("branch", "--show-current") === "main", "only the selected local review branch fast-forwards");
      await client.keyboard.press("Escape");
      const changes = client.getByTestId("inspector-tab-changes");
      if (!await changes.isVisible()) await client.getByTestId("toggle-inspector").click();
      await changes.click();
      await client.getByTestId("vcs-branch").waitFor();
      git("update-ref", "refs/remotes/origin/first", reviewBase);
      await client.getByTestId("branch-toolbar-trigger").click();
      await client.getByTestId("branch-filter-remote").click();
      await client.getByTestId("branch-toolbar-option-origin/first").waitFor();
      git("update-ref", "refs/remotes/origin/second", reviewTip);
      await client.getByTestId("branch-toolbar-option-origin/second").waitFor();
      git("update-ref", "-d", "refs/remotes/origin/first");
      await client.getByTestId("branch-toolbar-option-origin/first").waitFor({state: "detached"});
      record("refs-revision", await client.getByTestId("branch-toolbar-option-origin/second").isVisible() &&
        gitRead("branch", "--show-current") === "main", "open remote filter follows ref creation and deletion without checkout");
      await client.keyboard.press("Escape");
      git("branch", "existing/topic", reviewBase);
      const localRefs = () => gitRead("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");

      await client.getByTestId("project-" + projectId).hover();
      await client.getByTestId("new-worktree-thread-" + projectId).click();
      await client.getByTestId("worktree-base-refs/heads/existing/topic").click();
      const checkoutExisting = client.getByTestId("worktree-checkout-existing");
      await checkoutExisting.waitFor();
      git("update-ref", "refs/heads/existing/topic", reviewTip, reviewBase);
      const previousRefs = localRefs();
      await checkoutExisting.click();
      await client.getByTestId("worktree-refresh-existing").click();
      record("checkout-existing-stale", previousRefs === localRefs() &&
        !gitRead("worktree", "list", "--porcelain").includes("branch refs/heads/existing/topic"),
        "a moved local branch requires fresh selection");
      await client.getByTestId("worktree-base-refs/heads/existing/topic").click();
      await checkoutExisting.filter({hasText: reviewTip.slice(0, 8)}).click();
      await client.getByTestId("worktree-base-dialog").waitFor({state: "detached"});
      record("checkout-existing", previousRefs === localRefs() &&
        gitRead("worktree", "list", "--porcelain").includes("branch refs/heads/existing/topic") &&
        gitRead("branch", "--show-current") === "main", "linked checkout uses the existing local ref and leaves main untouched");
      return;
    }
    {
      const client = pages[0];
      const changes = client.getByTestId("inspector-tab-changes");
      const toggle = client.getByTestId("toggle-inspector");
      const initiallyOpen = await changes.isVisible();
      if (!initiallyOpen) await toggle.click();
      await changes.click();
      const branch = client.getByTestId("vcs-branch");
      await branch.getByText("main", { exact: true }).waitFor();
      let writes = 0;
      client.on("request", req => {
        if (/\/vcs\/(push|stacked-action)$/.test(req.url())) writes++;
      });
      await client.getByTestId("vcs-push").click();
      await client.getByTestId("vcs-default-cancel").click();
      await client.getByTestId("vcs-default-dialog").waitFor({state: "detached"});
      await client.getByTestId("vcs-stacked-action-select").click();
      await client.getByText("Commit & Push", { exact: true }).last().click();
      const message = client.getByTestId("vcs-commit-input").locator("input,textarea");
      await message.fill("Keep this draft");
      await client.getByTestId("vcs-commit-submit").click();
      await client.getByTestId("vcs-default-dialog").filter({hasText: "main"}).waitFor();
      await client.keyboard.press("Escape");
      await client.getByTestId("vcs-default-dialog").waitFor({state: "detached"});
      record("default-branch", writes === 0 && await message.inputValue() === "Keep this draft",
        "cancel push and escape stacked action without posting or losing the draft");
      const creates = [];
      const createRoute = route => {
        if (route.request().method() !== "POST") return route.fallback();
        creates.push(route.request().postDataJSON());
        return route.fulfill({status: 409, json: { code: "conflict", message: "Review the head", retryable: false }});
      };
      const createUrl = "**/threads/" + threadId + "/pull-request";
      await client.route(createUrl, createRoute);
      const threadTitle = client.getByTestId("header-title-button");
      await threadTitle.dblclick();
      await client.getByTestId("header-rename-input").waitFor({timeout: 2500});
      await client.keyboard.press("Escape");
      await threadTitle.waitFor();
      await threadTitle.focus();
      await client.keyboard.press("ArrowDown");
      await client.getByTestId("thread-action-pencil").waitFor({timeout: 2500});
      await client.keyboard.press("Escape");
      await client.getByTestId("thread-action-pencil").waitFor({state: "detached"});
      record("header-actions", await threadTitle.isVisible(), "double click edits title, keyboard opens and dismisses thread menu");
      await threadTitle.click();
      await client.getByText("Create pull request…", {exact: true}).click({timeout: 3000});
      const create = client.getByTestId("create-pr-submit");
      await client.getByTestId("create-pr-base").locator("input,textarea").fill("release");
      await create.click();
      await client.getByTestId("create-pr-default-warning").filter({hasText: "main"}).waitFor();
      const requiredConfirm = creates.length === 0;
      await create.click();
      await client.getByText(/Review the head/).waitFor();
      record("create-pr-default", requiredConfirm && creates.length === 1 &&
        creates[0].head === "main" && creates[0].base === "release",
        "explicit confirmation pins source and base in a simulated PR submission");
      await client.keyboard.press("Escape");
      await client.getByTestId("create-pr-dialog").waitFor({state: "detached"});
      await client.unroute(createUrl, createRoute);
      let polls = 0;
      const countStatus = req => {
        if (req.url().endsWith("/threads/" + threadId + "/vcs/status")) polls++;
      };
      client.on("request", countStatus);
      const git = (...args) => execFileSync("git", args, { cwd: projectDir, stdio: "ignore" });
      const gitRead = (...args) => execFileSync("git", args, { cwd: projectDir, encoding: "utf8" }).trim();
      const baseSha = gitRead("rev-parse", "main");
      fs.appendFileSync(path.join(projectDir, "README.md"), "Feature-only edit\n");
      fs.writeFileSync(path.join(projectDir, "later.txt"), "staged later\n");
      git("add", "later.txt");
      fs.appendFileSync(path.join(projectDir, "later.txt"), "unstaged later\n");
      await client.getByTestId("vcs-commit-files-toggle").click();
      await client.getByTestId("vcs-commit-file-later.txt").waitFor();
      await client.getByTestId("vcs-commit-file-README.md").click();
      await client.getByTestId("vcs-commit-feature").waitFor();
      await message.fill("Verify isolation");
      await client.getByTestId("vcs-commit-submit").click();
      const featureResponse = client.waitForResponse(res => res.url().endsWith("/vcs/stacked-action"));
      await client.getByTestId("vcs-default-feature").click();
      const featureResult = await (await featureResponse).json();
      await client.getByTestId("vcs-stacked-retry").waitFor();
      await branch.getByText(/^feature\/verify/).waitFor();
      const footerBranch = client.getByTestId("branch-toolbar-trigger");
      await footerBranch.filter({hasText: "feature/verify"}).waitFor();
      record("stacked-feature", featureResult.branch === "feature/verify-isolation" &&
        gitRead("branch", "--show-current") === featureResult.branch &&
        featureResult.steps.map(s => s.step).join("/") === "branch/commit/push" &&
        gitRead("rev-parse", "main") === baseSha && gitRead("rev-parse", "HEAD") === featureResult.commit &&
        gitRead("rev-parse", "HEAD^") === baseSha,
        "feature checkout protects main and leaves the failed push retryable on the created branch");
      record("stacked-selected-files", gitRead("diff", "--name-only", "HEAD^", "HEAD") === "README.md" &&
        gitRead("show", "HEAD:README.md").endsWith("Feature-only edit") &&
        gitRead("show", ":later.txt") === "staged later" &&
        fs.readFileSync(path.join(projectDir, "later.txt"), "utf8") === "staged later\nunstaged later\n",
        "selected unstaged file committed, unrelated staged and working versions preserved");
      git("restore", "--staged", "--", "later.txt");
      fs.unlinkSync(path.join(projectDir, "later.txt"));
      const beforeMain = vcsFrames.length;
      git("switch", "main");
      git("branch", "-D", "feature/verify-isolation");
      await footerBranch.filter({hasText: "main"}).waitFor();
      await branch.getByText("main", {exact: true}).waitFor();
      const row = client.getByTestId("vcs-file-unstaged-README.md");
      // A manual read or an earlier subscription can already show main.
      // Measure only after the post-commit stream reports that checkout.
      const mainSnapshot = () => vcsFrames.slice(beforeMain).some(f =>
        f.threadId === threadId && f.snapshot?.status.branch === "main");
      for (let i = 0; i < 100 && !mainSnapshot(); i++) await client.waitForTimeout(30);
      if (!mainSnapshot()) throw new Error("Missing post-commit main status subscription");
      const readsAtStart = polls;
      const editAt = Date.now();
      fs.appendFileSync(path.join(projectDir, "README.md"), "External edit\n");
      await row.waitFor();
      const editMs = Date.now() - editAt;
      git("switch", "-c", "external-change");
      git("commit", "-am", "External commit");
      const commitAt = Date.now();
      await branch.getByText("external-change", { exact: true }).waitFor();
      await row.waitFor({ state: "detached" });
      const commitMs = Date.now() - commitAt;
      record("changes-auto", editMs <= 2000 && commitMs <= 2000 && polls === readsAtStart &&
        vcsFrames.some(f => f.threadId === threadId && f.snapshot?.status.branch === "external-change"),
        "external edit " + editMs + "ms, branch and commit " + commitMs + "ms, HTTP reads " + (polls - readsAtStart));
      const tracking = client.getByTestId("vcs-tracking");
      record("changes-local-base", (await tracking.textContent()).includes("+1 vs base"),
        "unpublished branch compares against main without suggesting upstream sync");
      const readme = path.join(projectDir, "README.md");
      // No remote exists until after the first push fails. The retry must
      // use the resulting commit even when new work has since been staged.
      const localRemote = path.join(projectDir, ".git", "verify-destination");
      git("init", "--bare", localRemote);
      fs.appendFileSync(readme, "first change\n");
      git("add", "README.md");
      await client.getByTestId("vcs-refresh").click();
      const actionSelect = client.getByTestId("vcs-stacked-action-select");
      await actionSelect.click();
      await client.getByText("Commit & Push", { exact: true }).last().click();
      await client.getByTestId("vcs-commit-input").locator("input,textarea").fill("Commit once");
      // Hold a real commit open so the in-flight label can be inspected before HTTP completes.
      const hooks = path.join(projectDir, ".git", "verify-hooks");
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho Checking staged files >&2\nsleep 2\n", {mode: 0o755});
      git("config", "core.hooksPath", hooks);
      const submitted = client.waitForRequest(req => req.url().endsWith("/vcs/stacked-action"));
      await client.getByTestId("vcs-commit-submit").click();
      const firstRequest = (await submitted).postDataJSON();
      const progress = client.getByTestId("vcs-stacked-progress");
      await progress.filter({hasText: "Running pre-commit…"}).waitFor();
      await client.getByTestId("vcs-hook-output").filter({hasText: "Checking staged files"}).waitFor();
      await progress.filter({hasText: "1s"}).waitFor();
      const retry = client.getByTestId("vcs-stacked-retry");
      await retry.waitFor();
      git("config", "--unset", "core.hooksPath");
      const committed = gitRead("rev-parse", "HEAD");
      fs.appendFileSync(readme, "next change\n");
      git("add", "README.md");
      git("remote", "add", "origin", localRemote);
      const retried = client.waitForRequest(req => req.url().endsWith("/vcs/stacked-action"));
      await retry.click();
      const retryBody = (await retried).postDataJSON();
      await retry.waitFor({ state: "detached" });
      const phases = id => progressFrames.filter(x => x.frame.actionId === id && !x.frame.hook).map(x => x.frame.phase).join("/");
      // The retry control can disappear before HTTP settles, and WebSocket
      // delivery is independent of both the response and the DOM update.
      await progress.waitFor({state: "detached"});
      for (let n = 0; n < 100 && !phases(retryBody.actionId).endsWith("push"); n++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const hookEvents = progressFrames.filter(x => x.frame.actionId === firstRequest.actionId)
        .map(x => x.frame.hook).filter(hook => hook?.hookName === "pre-commit");
      record("stacked-hook", hookEvents[0]?.kind === "hook_started" &&
        hookEvents.some(h => h.kind === "hook_output" && h.text === "Checking staged files") &&
        hookEvents.some(h => h.kind === "hook_finished" && h.exitCode === 0 && h.durationMs >= 1500) &&
        await client.getByTestId("vcs-hook-output").count() === 0,
        "real pre-commit progress and output clear after the hook finishes");
      record("stacked-progress", firstRequest.actionId !== retryBody.actionId &&
        phases(firstRequest.actionId) === "prepare/commit/push" && phases(retryBody.actionId) === "prepare/push" &&
        progressFrames.every(x => x.page === client && x.frame.threadId === threadId) && await progress.count() === 0,
        `commit and retry progress (${phases(firstRequest.actionId)}, ${phases(retryBody.actionId)}), elapsed time, session isolation and cleanup`);
      record("stacked-retry", firstRequest.expectedBranch === "external-change" &&
        retryBody.resume?.step === "push" && retryBody.resume?.commit === committed &&
        gitRead("rev-parse", "origin/external-change") === committed && gitRead("rev-parse", "HEAD") === committed &&
        gitRead("diff", "--cached", "--name-only") === "README.md", "retry pushed only the original commit, later staging preserved");
      await tracking.filter({ hasText: "↑0 ↓0" }).waitFor();
      record("changes-upstream", (await tracking.textContent()).includes("↑0 ↓0"),
        "tracked branch reports divergence from its actual upstream after push");
      git("remote", "remove", "origin");
      git("restore", "--staged", "--worktree", "--", "README.md");
      git("remote", "add", "origin", "https://github.example.invalid/test/sample.git");
      git("switch", "-c", "verify-pr");
      await client.getByTestId("project-" + projectId).click({button: "right"});
      await client.getByTestId("sidebar-menu-project-new-worktree").click();
      await client.getByTestId("worktree-pr-toggle").click();
      await client.getByTestId("worktree-pr-reference").locator("input, textarea").fill("#31");
      const preview = client.getByTestId("worktree-pr-preview");
      await preview.filter({hasText: "1234abcd"}).waitFor({timeout: 5000});
      record("worktree-pr-preview", (await preview.innerText()).includes("reviewer/fork"),
        "project PR lookup shows the source fork and pinned commit before creating a worktree");
      await client.keyboard.press("Escape");
      await client.getByTestId("worktree-base-dialog").waitFor({state: "detached"});
      const prLink = client.getByTestId("header-pr-link");
      await prLink.click({ timeout: 5000 });
      await client.getByTestId("pr-head-sha").filter({hasText: "1234abcd"}).waitFor({timeout: 5000});
      record("pr-source", (await client.getByTestId("pr-source-repository").innerText()).includes("reviewer/fork"),
        "the source fork is distinguished from the base repository on a same-named branch");
      await client.getByTestId("pr-tab-artifacts").click();
      await client.getByTestId("pr-artifact-toggle-88").click({timeout: 5000});
      await client.getByTestId("pr-artifact-preview-88").waitFor({timeout: 5000});
      await client.getByTestId("pr-artifact-source-88").click();
      record("pr-artifact", (await client.getByTestId("pr-activity-88").innerText()).includes("<b>benchmark</b>"),
        "the selected revision's HTML report expands as literal source");
      await client.getByTestId("pr-tab-comments").click();
      await client.getByTestId("pr-activity-1").waitFor();
      await client.getByTestId("pr-activity-more").click();
      await client.getByTestId("pr-activity-31").waitFor();
      record("pr-pagination", await client.getByTestId("pr-activity-1").count() === 1 &&
        await client.getByTestId("pr-activity-more").count() === 0, "two pages retain the first comment exactly once");
      fs.writeFileSync(path.join(projectDir, ".git/verify-ci-passed"), "ok");
      await client.getByTestId("header-pr-ci").filter({ hasText: "✓ 1" }).waitFor({ timeout: 35000, state: "attached" });
      record("pr-live-ci", prFrames.some(f => f.threadId === threadId && f.snapshot.pullRequest?.checksPassed === 1) &&
        await client.getByTestId("pr-activity-31").count() === 1, "CI updated via WS while the second comment page remained open");
      await client.getByTestId("pr-tab-reviews").click();
      await client.getByTestId("pr-activity-32").waitFor();
      await client.getByTestId("pr-tab-threads").click();
      await client.getByTestId("pr-replies-more-t1").click({ timeout: 5000 });
      await client.getByTestId("pr-reply-c2").waitFor({ timeout: 5000 });
      await client.getByTestId("pr-threads-more").click();
      await client.getByTestId("pr-thread-t2").waitFor({ timeout: 5000 });
      const outdated = await client.getByTestId("pr-thread-t2").textContent();
      record("pr-discussions", await client.getByTestId("pr-reply-c1").count() === 1 &&
        await client.getByTestId("pr-reply-c2").count() === 1 &&
        (await client.getByTestId("pr-thread-t1").textContent()).includes("src/file.rs:14") &&
        outdated.includes("Outdated") && !outdated.includes(":14"),
        "independent review and reply cursors, overlap deduplication and outdated line suppression");
      await client.getByTestId("pr-tab-commits").click();
      await client.getByTestId("pr-activity-abc1234").waitFor();
      await client.getByTestId("pr-activity-more").waitFor({state: "attached"});
      fs.writeFileSync(path.join(projectDir, ".git/verify-head-changed"), "ok");
      await client.getByTestId("pr-new-head").waitFor({timeout: 35000});
      const preserved = await client.getByTestId("pr-activity-abc1234").isVisible() &&
        await client.getByTestId("pr-activity-more").count() === 0;
      await client.getByTestId("pr-load-head").click();
      await client.getByTestId("pr-activity-fedcba9").waitFor({timeout: 5000});
      record("pr-new-head", preserved && await client.getByTestId("pr-new-head").count() === 0 &&
        (await client.getByTestId("pr-head-sha").innerText()) === "fedcba98" &&
        await client.getByTestId("pr-activity-abc1234").count() === 0,
        "a head-only update preserves the current page until explicit refresh");
      git("switch", "external-change");
      await prLink.waitFor({ state: "detached", timeout: 5000 });
      await client.getByTestId("pr-tab-comments").waitFor({ state: "detached", timeout: 5000 });
      record("pr-branch", await client.getByTestId("pr-activity-fedcba9").count() === 0,
        "local checkout clears the PR and its open activity dialog");
      git("remote", "remove", "origin");
      git("branch", "-d", "verify-pr");
      git("switch", "-c", "verify-review-groups");
      const reviewNames = Array.from({ length: 33 }, (_, i) => "review-" + String(i).padStart(2, "0") + ".txt");
      const reviewEnd = path.join(projectDir, "review-32.txt");
      const unchanged = "Pinned unchanged context\ntwo\nthree\nfour\nfive\n";
      fs.writeFileSync(reviewEnd, unchanged + "before\n");
      git("add", "--", "review-32.txt");
      git("commit", "-m", "Prepare expandable review");
      for (const name of reviewNames) fs.writeFileSync(path.join(projectDir, name),
        (name === "review-32.txt" ? unchanged : "") + name + " added\n");
      git("add", "--", ...reviewNames);
      git("commit", "-m", "Verify paged review");
      const waitForReviewWrite = async page => {
        await page.getByTestId("vcs-review-saving").waitFor({state:"detached"});
        if (await page.getByTestId("vcs-review-storage-failed").isVisible()) throw new Error("Local review write failed");
      };
      const reviewRequests = [];
      const trackReview = req => {
        if (new URL(req.url()).pathname.endsWith("/threads/" + threadId + "/vcs/diff")) {
          reviewRequests.push(req.method() === "POST" ? req.postDataJSON().files.length : new URL(req.url()).searchParams.get("metadataOnly"));
        }
      };
      client.on("request", trackReview);
      const chooseReviewScope = async label => {
        await client.getByTestId("vcs-scope-select").click();
        await client.getByText(label, { exact: true }).filter({ visible: true }).first().click();
      };
      await chooseReviewScope("Commit");
      await client.getByTestId("vcs-review-window").filter({hasText:"Files 1–32 of 33"}).waitFor({timeout:6000});
      await client.getByTestId("vcs-review-next").click();
      await client.getByText("+review-32.txt added", {exact:true}).first().waitFor({timeout:5000});

      record("review-file-window", reviewRequests.includes("true") && reviewRequests.includes(32) &&
        reviewRequests.at(-1) === 1 && !reviewRequests.includes(null), JSON.stringify(reviewRequests));
      const expand = client.getByTestId("vcs-review-expand");
      const contextLine = client.getByText(/Pinned unchanged context/).first();
      const collapsed = await contextLine.count() === 0;
      fs.writeFileSync(reviewEnd, "uncommitted replacement\n");
      try {
        await expand.click();
        await contextLine.waitFor({ timeout: 5000 });
        await expand.click();
        await contextLine.waitFor({ state: "detached", timeout: 5000 });
        record("review-contents", collapsed, "expanded pinned file context despite checkout edits, then collapsed");
      } finally {
        git("restore", "--", "review-32.txt");
      }
      const beforeBack = reviewRequests.length;
      await client.getByTestId("vcs-review-prev").click();
      await client.getByText("+review-00.txt added", {exact:true}).first().waitFor({timeout:5000});
      const reused = reviewRequests.length === beforeBack;
      const attrs = path.join(projectDir, ".git", "info", "attributes");
      const savedAttrs = fs.existsSync(attrs) ? fs.readFileSync(attrs) : null;
      try {
        fs.appendFileSync(attrs, "\nreview-00.txt -diff\n");
        const changed = client.waitForRequest(req => req.method() === "POST" &&
          req.url().endsWith("/threads/" + threadId + "/vcs/diff"), { timeout: 6000 });
        await client.getByTestId("vcs-refresh").click();
        const requested = (await changed).postDataJSON().files;
        record("review-cache", reused && requested.length === 1 && requested[0].path === "review-00.txt",
          "back reuses 32 patches, changed attribute rereads " + JSON.stringify(requested));
      } finally {
        client.off("request", trackReview);
        if (savedAttrs === null) fs.unlinkSync(attrs);
        else fs.writeFileSync(attrs, savedAttrs);
      }
      await chooseReviewScope("Working Tree");
      fs.writeFileSync(reviewEnd, unchanged + "index version\n");
      git("add", "--", "review-32.txt");
      fs.writeFileSync(reviewEnd, unchanged + "disk version\n");
      try {
        await client.getByTestId("vcs-refresh").click();
        for (const [scope, side, before, after] of [
          ["Working Tree", "unstaged", "review-32.txt added", "disk version"],
          ["Staged", "staged", "review-32.txt added", "index version"],
          ["Unstaged", "unstaged", "index version", "disk version"],
        ]) {
          if (scope !== "Working Tree") await chooseReviewScope(scope);
          await client.getByTestId("vcs-file-" + side + "-review-32.txt").click();
          await client.getByText("-" + before, {exact:true}).first().waitFor();
          await client.getByText("+" + after, {exact:true}).first().waitFor();
          await expand.click();
          await contextLine.waitFor({timeout:5000});
          await expand.click();
          await contextLine.waitFor({state:"detached"});
        }
        fs.writeFileSync(reviewEnd, unchanged + "late replacement\n");
        await expand.click();
        await client.getByText(/File contents do not match this patch/).first().waitFor({timeout:5000});
        record("review-working", await contextLine.count() === 0,
          "HEAD, index and disk sides verified independently, stale expansion rejected");
      } finally {
        git("restore", "--staged", "--worktree", "--", "review-32.txt");
      }
      await chooseReviewScope("Working Tree");
      const freshDir = fs.mkdtempSync(path.join(projectDir, "review-new-"));
      const reviewQueries = [];
      const trackMetadata = req => {
        const url = new URL(req.url());
        if (url.pathname.endsWith("/threads/" + threadId + "/vcs/diff") &&
            url.searchParams.get("metadataOnly") === "true") reviewQueries.push(url.searchParams);
      };
      client.on("request", trackMetadata);
      try {
        fs.writeFileSync(reviewEnd, unchanged + "tracked review marker\n");
        fs.writeFileSync(path.join(freshDir, "fresh.txt"), "review delta unique\n");
        await client.getByTestId("vcs-refresh").click();
        await client.getByTestId("vcs-review-all").click();
        await client.getByText("+tracked review marker", {exact:true}).first().waitFor({timeout:6000});
        await client.getByTestId("vcs-review-next").click({timeout:6000});
        await client.getByText("+review delta unique", {exact:true}).first().waitFor({timeout:6000});
        record("review-untracked", reviewQueries[0]?.get("trackedOnly") === "true" &&
          reviewQueries[1]?.get("completionDelta") === "true" && !!reviewQueries[1]?.get("completionToken") &&
          !gitRead("diff", "--cached", "--name-only"),
          "Tracked review followed by untracked changes without staging files");
      } finally {
        client.off("request", trackMetadata);
        git("restore", "--", "review-32.txt");
        fs.rmSync(freshDir, {recursive:true});
      }
      git("switch", "external-change");
      git("branch", "-D", "verify-review-groups");
      const original = fs.readFileSync(readme);
      fs.appendFileSync(readme, Array.from({ length: 6000 }, (_, i) => "Review sample " + (i + 1) + "\n").join(""));
      await client.getByTestId("vcs-refresh").click();
      await row.click();
      const splitToggle = client.getByTestId("diff-split-toggle");
      for (const mode of ["unified", "split"]) {
        if (mode === "split") await splitToggle.click();
        const list = client.getByTestId("vcs-diff-" + mode + "-rows");
        await list.getByText(/Review sample 1$/).first().waitFor();
        const mounted = await list.getByText(/Review sample /).count();
        await list.hover();
        await client.mouse.wheel(0, 500000);
        await list.getByText(/Review sample 6000$/).first().waitFor();
        record("diff-" + mode, mounted < 200 && await list.getByText(/Review sample /).count() < 200,
          "reached last of 6000 changes, initially mounted " + mounted + " lines");
        await list.getByText(/Review sample 5996$/).first().click();
        const target = client.getByTestId("vcs-review-composer-target");
        await target.waitFor();
        let start = Number((await target.innerText()).split(":").pop());
        await list.getByText(/Review sample 5998$/).first().click({ modifiers: ["Shift"] });
        await target.filter({hasText: "README.md:" + start + "-" + (start + 2)}).waitFor();
        const draft = client.getByTestId("vcs-review-comment-input").locator("input, textarea");
        await draft.fill("Keep range " + mode);
        const beforeMove = fs.readFileSync(readme, "utf8");
        fs.writeFileSync(readme, beforeMove.replace("Review sample 5000", "One more line\nReview sample 5000"));
        await client.getByTestId("vcs-refresh").click();
        start++;
        await target.filter({hasText: "README.md:" + start + "-" + (start + 2)}).waitFor();
        record("review-draft-" + mode, await draft.inputValue() === "Keep range " + mode,
          "the unsent comment follows the same three lines after insertion");
        const withReviewPage = async check => {
          const reopened = await client.context().newPage();
          try {
            reopened.setDefaultTimeout(6500);
            await reopened.route("**/*", route =>
              route.request().url().startsWith(baseUrl + "/") ? route.continue() : route.abort());
            await reopened.goto(baseUrl);
            await reopened.getByTestId("thread-" + threadId).click();
            const tab = reopened.getByTestId("inspector-tab-changes");
            if (!await tab.isVisible()) await reopened.getByTestId("toggle-inspector").click();
            await tab.click();
            await reopened.getByTestId("vcs-file-unstaged-README.md").click();
            await check(reopened);
          } finally {
            await reopened.close();
            await client.bringToFront();
          }
        };
        if (mode === "unified") {
          await waitForReviewWrite(client);
          await withReviewPage(async reopened => {
            const input = reopened.getByTestId("vcs-review-comment-input").locator("input, textarea");
            await reopened.getByTestId("vcs-review-composer-target")
              .filter({hasText: "README.md:" + start + "-" + (start + 2)}).waitFor();
            record("review-storage", await input.inputValue() === "Keep range unified",
              "fresh page restores the unsent comment and relocated range");
            // Hold the actual Web Lock to make a slow local save deterministic.
            const key = "cgear.review.session." + encodeURIComponent(sessions[0].environment.environmentId);
            await client.evaluate(name => new Promise((ready, reject) => {
              navigator.locks.request(name, () => new Promise(release => {
                window.releaseReviewLock = release;
                ready(true);
              })).catch(reject);
            }), key);
            try {
              await reopened.getByTestId("vcs-review-comment-submit").click();
              await reopened.getByTestId("vcs-review-saving").waitFor();
            } finally {
              await client.evaluate(() => window.releaseReviewLock());
            }
            await waitForReviewWrite(reopened);
            record("review-write", true, "pending indicator waits for the cross-page storage lock");
            await reopened.getByTestId("vcs-review-annotations").filter({hasText: "Keep range unified"}).waitFor();
            await client.getByTestId("vcs-review-annotations").filter({hasText: "Keep range unified"}).waitFor();
            record("review-live-add", await draft.inputValue() === "Keep range unified" &&
              (await target.innerText()).includes("README.md:" + start + "-" + (start + 2)),
              "another page confirms an annotation without replacing the active range draft");
          });
        }
        await draft.fill("");
        await client.getByTestId("vcs-review-comment-quote").click();
        const notes = client.getByTestId("vcs-review-annotations");
        await notes.filter({hasText: "+" + start + " to +" + (start + 2)}).waitFor();
        record("review-range-" + mode, Number.isFinite(start), "Shift-click quotes three added lines");
        if (mode === "unified") {
          await waitForReviewWrite(client);
          await withReviewPage(async reopened => {
            const saved = reopened.getByTestId("vcs-review-annotations");
            await saved.filter({hasText: "Keep range unified"}).waitFor();
            record("review-pages", await saved.locator('[data-testid^="vcs-review-annotation-delete-"]').count() === 2,
              "the original page's quote and the second page's comment survive together");
            await reopened.getByTestId("vcs-clear-review").click();
            await saved.waitFor({state: "detached"});
            await waitForReviewWrite(reopened);
          });
          await notes.waitFor({state: "detached"});
          record("review-live-delete", true, "clearing both annotations in another page updates the original view");
        } else {
          await client.getByTestId("vcs-clear-review").click();
        }
        await list.getByText(/Review sample 5996$/).first().click();
        await client.getByTestId("vcs-review-comment-cancel").click();
        await client.keyboard.press("Shift+ArrowDown");
        await target.filter({hasText: "README.md:" + start + "-" + (start + 1)}).waitFor({timeout: 3000});
        record("review-keys-" + mode, true, "Shift+Down extends from the restored review row");
        await client.getByTestId("vcs-review-comment-cancel").click();
      }
      await splitToggle.click();
      const sample = client.getByTestId("vcs-diff-unified-rows").getByText(/Review sample 1$/).first();
      await sample.click();
      await client.getByTestId("vcs-review-composer-open").click();
      const sourceEditor = client.getByTestId("files-editor").locator("textarea");
      await sourceEditor.waitFor();
      await client.waitForFunction(() => {
        const el = document.querySelector('[data-testid="files-editor"] textarea');
        return el?.value.slice(el.selectionStart).startsWith("Review sample 1\n");
      }, null, {timeout: 4000});
      record("review-source", true, "opens the current file at the selected review line");
      fs.writeFileSync(readme, original);
      const large = "a-large-review.txt";
      const literal = "z-review[1].txt";
      const names = [large, literal, "z-review1.txt"];
      fs.writeFileSync(path.join(projectDir, large), "large change 你好\n".repeat(65000));
      fs.writeFileSync(path.join(projectDir, literal), "literal path selection\n");
      fs.writeFileSync(path.join(projectDir, names[2]), "unrelated path\n");
      git("--literal-pathspecs", "add", "--", ...names);
      const diffApi = "threads/" + threadId + "/vcs/diff?scope=staged";
      const aggregate = await request(diffApi);
      const single = await request(diffApi + "&path=" + encodeURIComponent(literal));
      record("diff-literal", aggregate.truncated && !aggregate.patch.includes("literal path selection") &&
        !aggregate.patch.includes("\uFFFD") && Buffer.byteLength(aggregate.patch) <= 512 * 1024 &&
        !single.truncated && single.patch.includes("+literal path selection") && !single.patch.includes("unrelated path"),
        "literal file after a truncated 1 MiB change loads independently");
      git("--literal-pathspecs", "restore", "--staged", "--", ...names);
      for (const name of names) fs.unlinkSync(path.join(projectDir, name));
      const searchDir = fs.mkdtempSync(path.join(projectDir, "search-check-"));
      try {
        fs.writeFileSync(path.join(searchDir, ".gitignore"), "*.log\n!keep.log\n");
        fs.writeFileSync(path.join(searchDir, ".ignore"), "hidden.txt\n");
        for (const file of ["hidden.txt", "hidden.log", "keep.log"]) {
          fs.writeFileSync(path.join(searchDir, file), "中文🔎 A69Needle A69NeedleSuffix a69needle\n");
        }
        const results = await request("threads/" + threadId + "/files/search?q=A69Needle&wholeWord=true&caseSensitive=true");
        const hit = results.matches[0];
        const range = hit?.matchRanges?.[0];
        record("search-utf16", results.matches.length === 1 && hit.path.endsWith("/keep.log") &&
          hit.matchRanges?.length === 1 && hit.preview.slice(range.start, range.end) === "A69Needle",
          "nested ignores and negation, whole word and case, UTF-16 range following Chinese and emoji");
        const large = path.join(searchDir, "large-preview.txt");
        fs.writeFileSync(large, "前端🔎 PreviewTarget\n" + "sample line\n".repeat(88000));
        const relative = path.relative(projectDir, large);
        const preview = await request("threads/" + threadId + "/files/read?path=" + encodeURIComponent(relative));
        record("file-preview", preview.truncated && !preview.binary && preview.sizeBytes === fs.statSync(large).size &&
          Buffer.byteLength(preview.content) <= 1024 * 1024, "bounded text preview reports original byte count");

        const image = path.join(searchDir, "FilterNeedle.ICNS");
        const folder = path.join(searchDir, "FilterNeedle");
        fs.writeFileSync(image, "extension fixture");
        fs.mkdirSync(folder);
        const entry = file => client.getByTestId("files-entry-result-" + path.relative(projectDir, file));
        const entryInput = client.getByTestId("files-search-input").locator("input, textarea");
        await entryInput.fill("FilterNeedle");
        await entryInput.press("Enter");
        await entry(folder).waitFor({timeout: 5000});
        await client.getByTestId("files-entry-filter").click();
        await client.getByText("Images", {exact: true}).filter({ visible: true }).first().click();
        await entry(folder).waitFor({state: "detached"});
        await entry(image).waitFor({timeout: 5000});
        await client.getByTestId("files-entry-filter").click();
        await client.getByText("Folders", {exact: true}).filter({ visible: true }).first().click();
        await entry(folder).waitFor({timeout: 5000});
        record("file-entry-filter", await entry(image).count() === 0 && await entryInput.inputValue() === "FilterNeedle",
          "one query distinguishes a folder and an ICNS file without clearing the search");
        await client.getByTestId("files-search-mode-content").click();
        await client.getByTestId("files-search-input").locator("input, textarea").fill("PreviewTarget");
        await client.getByTestId("files-search-input").locator("input, textarea").press("Enter");
        const result = client.getByTestId("files-search-result-" + relative + ":1");
        await result.waitFor();
        await result.click();
        await client.getByTestId("files-preview-truncated").waitFor();
        const editor = client.getByTestId("files-editor").locator("textarea");
        record("file-preview-readonly", await editor.evaluate(el => el.readOnly && el.value.startsWith("前端🔎 PreviewTarget")),
          "search opens a read-only truncated preview");
        const editable = path.join(searchDir, "review.txt");
        const queryInput = client.getByTestId("files-search-input").locator("input, textarea");
        for (const file of ["a.ts", "b.txt"]) {
          const gap = file === "b.txt" ? "\n".repeat(99940) : "";
          const row = file === "a.ts" ? 'const label = "🔎 WindowHit";\n' : "WindowHit\n";
          fs.writeFileSync(path.join(searchDir, file), row.repeat(59) + gap + row);
        }
        await queryInput.fill("WindowHit");
        await queryInput.press("Enter");
        const more = client.getByTestId("files-search-load-more");
        await more.waitFor();
        const matchRows = client.locator('[data-testid^="files-search-result-"]');
        const firstWindow = await matchRows.count();
        const syntax = await client.getByTestId("files-search-preview-0").evaluate(row => {
          // NSH Web paints run backgrounds as positioned siblings of text spans.
          const runs = [...row.querySelectorAll(".nsh-run")];
          const background = row.querySelector(".nsh-run-bg")?.getBoundingClientRect();
          const hit = runs.find(run => background &&
            Math.abs(run.getBoundingClientRect().left - background.left) < 1 &&
            Math.abs(run.getBoundingClientRect().right - background.right) < 1);
          return { text: row.textContent, hit: hit?.textContent,
            colors: new Set(runs.map(node => getComputedStyle(node).color)).size };
        });
        record("file-search-syntax", syntax.text === 'const label = "🔎 WindowHit";' &&
          syntax.hit === "WindowHit" && syntax.colors >= 2, JSON.stringify(syntax));
        const firstGutter = await client.getByTestId("files-search-line-0").boundingBox();
        const group = client.getByTestId("files-search-group-" + path.relative(projectDir, path.join(searchDir, "a.ts")));
        // The result count above the group scrolls away before the header sticks.
        await matchRows.nth(17).evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
        await client.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const headerStart = await group.boundingBox();
        const firstBefore = await matchRows.first().boundingBox();
        await matchRows.nth(24).evaluate(el => el.scrollIntoView({block: "center", behavior: "instant"}));
        await client.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const headerPinned = await group.boundingBox();
        const firstMatch = await matchRows.first().boundingBox();
        const midMatch = await matchRows.nth(24).boundingBox();
        const hittable = await group.evaluate(el => {
          const {x, y, width, height} = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        });
        record("file-search-sticky", hittable && firstMatch.y < firstBefore.y && firstBefore.y < headerStart.y &&
          Math.abs(headerPinned.y - headerStart.y) < 2 &&
          midMatch.y >= headerPinned.y + headerPinned.height, JSON.stringify({headerStart, headerPinned, firstBefore, firstMatch, midMatch, hittable}));
        await more.scrollIntoViewIfNeeded();
        await more.waitFor({ state: "detached" });
        await client.getByTestId("files-search-line-119").filter({hasText: "100000"}).waitFor();
        const samples = await client.evaluate(() => [0, 60, 119].map(index => {
          const bounds = part => document.querySelector('[data-testid="files-search-' + part + '-' + index + '"]').getBoundingClientRect();
          const line = bounds("line");
          const preview = bounds("preview");
          return [line.width, preview.x, preview.x - line.right];
        }));
        record("file-search-gutter", firstGutter && samples.every(([width, x, gap]) =>
          width > firstGutter.width && width === samples[0][0] && Math.abs(x - samples[0][1]) < 1 && gap >= 0),
          JSON.stringify({initial: firstGutter?.width, samples}));
        await matchRows.nth(100).click();
        await client.getByTestId("files-preview-truncated").waitFor({ state: "detached" });
        record("file-search-window", firstWindow === 100 && await matchRows.count() === 120 &&
          await editor.evaluate(el => el.value.startsWith("WindowHit") && el.selectionStart === "WindowHit\n".length * 40),
          "120 matches across two files, result 101 selects line 41 in the second file");
        const quoteDraft = client.getByTestId("composer-input").locator("textarea");
        const beforeQuote = await quoteDraft.inputValue();
        const quoteSource = path.relative(projectDir, path.join(searchDir, "b.txt"));
        const quoted = ["> `" + quoteSource + ":L2-L3`", "```", "WindowHit", "WindowHit", "```"].join("\n");
        await quoteDraft.fill(quoted);
        await client.getByTestId("composer-file-quote-0").click();
        await client.waitForFunction(el => el.selectionStart === 10 && el.selectionEnd === 29,
          await editor.elementHandle(), { timeout: 5000 });
        record("file-quote-range", await quoteDraft.inputValue() === quoted,
          "Draft shortcut selects lines 2–3 without changing the quoted text");
        await quoteDraft.fill(beforeQuote);
        fs.writeFileSync(editable, "OriginalTarget (unclosed");
        await client.getByTestId("files-search-regex").click();
        await queryInput.fill("(unclosed");
        await queryInput.press("Enter");
        await client.getByTestId("files-search-regex-warning").waitFor();
        await client.getByTestId("files-search-result-" + path.relative(projectDir, editable) + ":1").waitFor();
        record("files-regex-fallback", await queryInput.inputValue() === "(unclosed",
          "invalid regex preserves the query and finds the literal");
        await client.getByTestId("files-search-regex").click();
        await client.getByTestId("files-search-regex-warning").waitFor({ state: "detached" });
        await queryInput.fill("OriginalTarget");
        await queryInput.press("Enter");
        await client.getByTestId("files-search-result-" + path.relative(projectDir, editable) + ":1").click();
        await client.getByTestId("files-preview-truncated").waitFor({ state: "detached" });
        await editor.fill("local draft");
        await editor.evaluate(el => {
          el.setSelectionRange(6, 11);
          el.dispatchEvent(new Event("select", { bubbles: true }));
        });
        await changes.click();
        await editor.waitFor({ state: "detached" });
        await client.getByTestId("inspector-tab-files").click();
        await client.getByTestId("files-draft-restored").waitFor();
        record("file-draft-restore", await editor.evaluate(el =>
          el.value === "local draft" && el.value.slice(el.selectionStart, el.selectionEnd) === "draft"),
          "Files restores unsaved text and selection after remount");
        fs.writeFileSync(editable, "external edit one");
        await client.getByTestId("files-save").click();
        const conflict = client.getByTestId("files-conflict");
        await conflict.getByText("external edit one", { exact: true }).waitFor();
        await client.getByTestId("files-conflict-diff-toggle").click();
        const comparison = await client.getByTestId("files-conflict-diff").textContent();
        await client.getByTestId("files-conflict-diff-toggle").click();
        await client.getByTestId("files-conflict-reload").click();
        await client.getByTestId("files-conflict-reload-cancel").click();
        record("file-compare", comparison.includes("local draft") && comparison.includes("external edit one") &&
          await editor.inputValue() === "local draft" && fs.readFileSync(editable, "utf8") === "external edit one",
          "conflict preview covers both versions and cancelling reload keeps both intact");
        fs.writeFileSync(editable, "external edit two");
        await client.getByTestId("files-conflict-overwrite").click();
        await conflict.getByText("external edit two", { exact: true }).waitFor();
        const preserved = fs.readFileSync(editable, "utf8") === "external edit two" &&
          await editor.inputValue() === "local draft";
        await client.getByTestId("files-conflict-overwrite").click();
        await conflict.waitFor({ state: "detached" });
        record("file-review-conflict", preserved && fs.readFileSync(editable, "utf8") === "local draft",
          "a second external change requires another confirmation and retains the draft");
        // Simulate another client having completed the same save, then deleting the file.
        await editor.fill("already saved");
        fs.writeFileSync(editable, "already saved");
        const savedInode = fs.statSync(editable).ino;
        const writeResponse = client.waitForResponse(res => res.url().endsWith("/files/write"));
        await client.getByTestId("files-save").click();
        const same = await (await writeResponse).json();
        record("file-save-retry", same.conflict === false && fs.statSync(editable).ino === savedInode,
          "retry accepts the disk text without replacing the file");
        await editor.fill("keep after delete");
        fs.unlinkSync(editable);
        await client.getByTestId("files-save").click();
        await conflict.filter({hasText: "File deleted on disk"}).waitFor();
        record("file-deleted", !fs.existsSync(editable) && await editor.inputValue() === "keep after delete" &&
          await client.getByTestId("files-conflict-overwrite").isDisabled(),
          "external deletion leaves the draft open without recreating the file");
        fs.writeFileSync(editable, "racing creator");
        await client.getByTestId("files-conflict-recreate").click();
        await conflict.getByText("racing creator", {exact: true}).waitFor();
        record("file-recreate-race", fs.readFileSync(editable, "utf8") === "racing creator" &&
          await editor.inputValue() === "keep after delete", "explicit recreate protects a racing file");
        fs.unlinkSync(editable);
        await client.getByTestId("files-save").click();
        await client.getByTestId("files-conflict-recreate").click();
        await conflict.waitFor({state: "detached"});
        record("file-recreate", fs.readFileSync(editable, "utf8") === "keep after delete",
          "explicit recreate publishes only when the path is still absent");
        const filesTab = client.getByTestId("inspector-tab-files");
        const peersTab = client.getByTestId("inspector-tab-peers");
        await client.getByTestId("right-panel-add-surface").click();
        await client.getByTestId("right-panel-add-peers").click();
        await filesTab.click({ modifiers: ["Shift"] });
        const tabOrder = async () => client.getByRole("tab").evaluateAll(els => els
          .map(el => el.dataset.testid)
          .filter(id => /^inspector-tab-(changes|files|peers)$/.test(id))
          .map(id => id.slice("inspector-tab-".length)).join(","));
        const beforeDrag = await tabOrder();
        const source = await filesTab.boundingBox();
        const target = await changes.boundingBox();
        await client.mouse.move(source.x + 12, source.y + source.height / 2);
        await client.mouse.down();
        await client.mouse.move(target.x + 12, target.y + target.height / 2, { steps: 20 });
        await client.mouse.up();
        await client.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const afterDrag = await tabOrder();
        record("panel-tab-drag", beforeDrag === "changes,files,peers" && afterDrag === "files,peers,changes",
          beforeDrag + " → " + afterDrag);
        await filesTab.click({ button: "right" });
        await client.getByText("Close selected tabs", { exact: true }).click();
        await filesTab.waitFor({ state: "detached" });
        await peersTab.waitFor({ state: "detached" });
        await client.getByTestId("right-panel-add-surface").click();
        await client.getByTestId("right-panel-reopen-all").click();
        await filesTab.waitFor();
        await peersTab.waitFor();
        record("panel-tab-range", await changes.isVisible(), "Shift selection, context close and reopen all preserve Changes");
        await peersTab.click({ button: "middle" });
        await peersTab.waitFor({ state: "detached" });
        await client.keyboard.press("ControlOrMeta+Shift+t");
        await peersTab.waitFor();
        record("panel-reopen", await filesTab.isVisible(), "reopen the last closed inspector tab via the workspace shortcut");
        // Exercise browser touch events separately from the desktop mouse checks.
        const mobile = await browser.newContext({
          viewport: {width:390, height:844}, hasTouch:true,
          storageState: await client.context().storageState({indexedDB:true}),
        });
        const phone = await mobile.newPage();
        phone.setDefaultTimeout(6000);
        const cdp = await mobile.newCDPSession(phone);
        const touchTab = async (element, hold = 0) => {
          if (!hold) return element.tap({timeout:5000});
          await element.waitFor({timeout:5000});
          const box = await element.boundingBox();
          const point = {x: box.x + box.width / 2, y: box.y + box.height / 2};
          await cdp.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[point]});
          if (hold) await new Promise(resolve => setTimeout(resolve, hold));
          await cdp.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]});
        };
        try {
          await phone.route("**/*", route =>
            route.request().url().startsWith(baseUrl + "/") ? route.continue() : route.abort());
          await phone.goto(baseUrl);
          await phone.getByTestId("workspace-show-sidebar").click();
          await phone.getByTestId("thread-" + threadId).click();
          if (await phone.getByTestId("mobile-sidebar-overlay").isVisible()) await phone.keyboard.press("Escape");
          await phone.getByTestId("toggle-inspector").click();
          const changes = phone.getByTestId("inspector-tab-changes");
          const filesTab = phone.getByTestId("inspector-tab-files");
          const peersTab = phone.getByTestId("inspector-tab-peers");
          await changes.click();
          const refresh = phone.getByTestId("vcs-refresh");
          await refresh.waitFor();
          await touchTab(filesTab, 700);
          await touchTab(phone.getByTestId("right-panel-tab-menu-select"));
          const count = phone.getByTestId("right-panel-selection-count");
          await count.filter({hasText:"1 selected"}).waitFor({timeout:4000});
          await touchTab(peersTab);
          await count.filter({hasText:"2 selected"}).waitFor({timeout:4000});
          const stayed = await refresh.isVisible();
          await touchTab(phone.getByTestId("right-panel-selection-close"));
          await filesTab.waitFor({state:"detached", timeout:4000});
          await peersTab.waitFor({state:"detached", timeout:4000});
          await touchTab(phone.getByTestId("right-panel-add-surface"));
          await touchTab(phone.getByTestId("right-panel-reopen-all"));
          await filesTab.waitFor({timeout:4000});
          await peersTab.waitFor({timeout:4000});
          record("panel-touch-selection", stayed && !await count.isVisible() && await changes.isVisible(),
            "390px long press selects inactive tabs, closes and reopens the pair");
        } finally {
          await phone.screenshot({path:path.join(evidenceDir, "panel-touch.png")}).catch(() => {});
          await mobile.close();
          await client.bringToFront();
        }
        await client.getByTestId("right-panel-add-surface").click();
        await client.getByTestId("right-panel-add-subagents").click();
        const previewOrigin = new URL(baseUrl).port === "43111" ? "http://127.0.0.1:43112" : "http://127.0.0.1:43111";
        const previewRequests = [];
        await client.route(previewOrigin + "/**", route => {
          previewRequests.push(route.request());
          return route.fulfill({ contentType: "text/html", body: "<p>Preview fixture</p>" });
        });
        await client.getByTestId("right-panel-add-surface").click();
        await client.getByTestId("right-panel-add-preview").click();
        const strip = client.getByTestId("right-panel-tab-strip");
        const previewTab = client.getByTestId("inspector-tab-preview");
        await client.getByTestId("right-panel-tab-scroll-left").waitFor();
        await previewTab.scrollIntoViewIfNeeded();
        const stripBox = await strip.boundingBox();
        const handle = await previewTab.boundingBox();
        const oldX = (await filesTab.boundingBox()).x;
        const y = handle.y + handle.height / 2;
        await client.mouse.move(handle.x + 10, y);
        await client.mouse.down();
        await client.mouse.move(stripBox.x + 12, y, { steps: 20 });
        try {
          await client.waitForFunction(x => document.querySelector('[data-testid="inspector-tab-files"]')
            .getBoundingClientRect().x > x + 20, oldX, { timeout: 2000 });
          record("panel-tab-auto-scroll", true, "holding Preview at the left edge reveals earlier tabs");
        } finally {
          await client.mouse.up();
        }
        const address = client.getByTestId("preview-address").locator("input").or(client.locator("input[data-testid=preview-address]"));
        await address.fill("localhost:" + new URL(previewOrigin).port + "/first");
        await client.getByTestId("preview-go").click();
        const pageFixture = client.frameLocator(`iframe[src^="${previewOrigin}/"]`).getByText("Preview fixture");
        await pageFixture.waitFor();
        await address.fill("localhost:" + new URL(previewOrigin).port + "/second");
        const nextPreview = client.waitForRequest(previewOrigin + "/second");
        await address.press("Enter");
        await nextPreview;
        await pageFixture.waitFor();
        const setDimension = async (axis, value) => {
          const field = client.locator(`input[data-testid="preview-viewport-${axis}"], [data-testid="preview-viewport-${axis}"] input`);
          await field.fill(String(value));
          await field.press("Enter");
        };
        await setDimension("width", 320);
        await setDimension("height", 480);
        const readViewport = () => pageFixture.evaluate(el => [el.ownerDocument.defaultView.innerWidth, el.ownerDocument.defaultView.innerHeight]);
        const portrait = await readViewport();
        await client.getByTestId("preview-viewport-rotate").click();
        const landscape = await readViewport();
        const rail = client.getByTestId("preview-viewport-resize-east");
        await rail.focus();
        await client.keyboard.press("ArrowRight");
        const keyboardSize = await readViewport();
        await client.keyboard.press("Shift+ArrowLeft");
        const shiftedSize = await readViewport();
        const edge = await rail.boundingBox();
        if (!edge) throw new Error("Missing preview resize rail");
        const x = edge.x + edge.width / 2;
        const railY = edge.y + edge.height / 2;
        await client.mouse.move(x, railY);
        await client.mouse.down();
        await client.mouse.move(x - 30, railY, { steps: 6 });
        await client.mouse.up();
        const draggedSize = await readViewport();
        record("preview-resize", keyboardSize.join() === "490,320" && shiftedSize.join() === "440,320" &&
          draggedSize[0] < shiftedSize[0] && draggedSize[1] === 320,
          JSON.stringify({ keyboardSize, shiftedSize, draggedSize }));
        await client.getByTestId("preview-viewport-fit").click();
        record("preview-viewport", portrait.join() === "320,480" && landscape.join() === "480,320",
          JSON.stringify({portrait, landscape}));
        await client.getByTestId("preview-close").click();
        await client.getByTestId("preview-page").waitFor({ state: "detached" });
        record("preview-direct", previewRequests.length === 2 && previewRequests[1].url() === previewOrigin + "/second" &&
          previewRequests.every(req => !req.headers().authorization), "two isolated addresses, no bearer, iframe disposed");
        // Interrupt only this isolated client's transport with the page open.
        await address.fill("localhost:" + new URL(previewOrigin).port + "/disconnect");
        await client.getByTestId("preview-go").click();
        await pageFixture.waitFor();
        await setDimension("width", 415);
        await setDimension("height", 528);
        await client.getByTestId("preview-viewport-lock").click();
        const disconnected = primarySocket;
        await disconnected.ws.close({ code: 1001, reason: "verify disconnect" });
        await disconnected.server.close();
        await client.getByTestId("preview-page").waitFor({state: "detached"});
        await address.waitFor({timeout: 15000});
        record("preview-disconnect", primarySocket !== disconnected && previewRequests.length === 3 &&
          previewRequests[2].url() === previewOrigin + "/disconnect" &&
          await client.locator('iframe[src^="' + previewOrigin + '/"]').count() === 0,
          "disconnect destroys the frame and reconnection waits for explicit navigation");
        await address.fill("localhost:" + new URL(previewOrigin).port + "/restored");
        await client.getByTestId("preview-go").click();
        await pageFixture.waitFor();
        const restoredWidth = client.locator('input[data-testid="preview-viewport-width"], [data-testid="preview-viewport-width"] input');
        const restoredHeight = client.locator('input[data-testid="preview-viewport-height"], [data-testid="preview-viewport-height"] input');
        await client.getByTestId("preview-viewport-lock").filter({hasText:"Unlock"}).waitFor({timeout:5000});
        record("preview-restore", await restoredWidth.inputValue() === "415" &&
          await restoredHeight.inputValue() === "528" && previewRequests.length === 4 && previewRequests[3].url() === previewOrigin + "/restored",
          "restored 415 × 528 and aspect lock on explicit navigation after reconnect");
        await client.getByTestId("preview-viewport-fit").click();
        await client.getByTestId("inspector-tab-preview").click({ button: "middle" });
        await client.getByTestId("right-panel-add-surface").click();
        await client.getByTestId("right-panel-add-terminal").click();
        await client.getByTestId("terminal-new").click();
        const surfaces = client.locator('[data-testid^="terminal-surface-"]');
        await surfaces.first().waitFor();
        const mobileKeys = client.getByTestId("terminal-mobile-keys");
        const activeId = (await surfaces.first().getAttribute("data-testid")).slice("terminal-surface-".length);
        const measureTerminal = async (action, previous = []) => {
          const before = action ? terminalSizes.length : 0;
          if (action) await client.getByTestId("terminal-font-" + action).click();
          for (let n = 0; n < 75; n++) {
            const frame = terminalSizes.slice(before).findLast(item => item.terminalId === activeId);
            if (frame && frame.cols !== previous[0]) return [frame.cols, frame.rows];
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          return [];
        };
        const initialSize = await measureTerminal();
        const largerFont = await measureTerminal("increase", initialSize);
        const restoredSize = await measureTerminal("reset", largerFont);
        record("terminal-font", largerFont[0] < initialSize[0] && restoredSize.join() === initialSize.join(),
          JSON.stringify({initialSize, largerFont, restoredSize}));
        const repliesForPane = () => cursorReplies.filter(id => id === activeId).length;
        const beforeQuery = repliesForPane();
        await surfaces.first().click();
        await client.keyboard.type("stty -echo -icanon min 0 time 10; printf '\\033[6n'; dd bs=128 count=1 >/dev/null 2>&1; stty sane; printf '%s%s\\n' A73_ cursor_done");
        await client.keyboard.press("Enter");
        for (let n = 0; n < 150 && !cursorChecks.has(activeId); n++) await client.waitForTimeout(20);
        const afterQuery = repliesForPane();
        // A real shell blocks on the alternate screen. Split the markers so echoed
        // commands cannot look like a successful redraw or main-screen restore.
        const capturePane = async () => {
          await client.getByTestId("terminal-context-open").click();
          const preview = client.getByTestId("terminal-context-preview");
          await preview.waitFor({timeout: 4000});
          const text = await preview.innerText();
          await client.getByTestId("terminal-context-cancel").click();
          await preview.waitFor({state: "detached"});
          return text;
        };
        await client.keyboard.type("printf '\\033[2J\\033[H%s%s\\033[?1049h\\033[2J\\033[2;3H%s%s\\033[2;5H%s' A73_ main AB_ alt C; read -r ignored; printf '\\033[?1049l%s%s\\n' A73_ back");
        await client.keyboard.press("Enter");
        const beforeDrop = await capturePane();
        const lost = primarySocket;
        await lost.ws.close({code: 1001, reason: "alternate screen"});
        await lost.server.close();
        for (let n = 0; n < 250 && terminalConnections.get(activeId) === lost.ws; n++) await client.waitForTimeout(40);
        await surfaces.first().waitFor();
        const afterDrop = await capturePane();
        await surfaces.first().click();
        await client.keyboard.press("Enter");
        const returned = await capturePane();
        record("terminal-alternate", primarySocket !== lost && terminalConnections.get(activeId) === primarySocket.ws &&
          [beforeDrop, afterDrop].every(text => text.includes("ABCalt") && !text.includes("A73_main")) &&
          returned.includes("A73_mainA73_back") && !returned.includes("ABCalt"),
          JSON.stringify([beforeDrop, afterDrop, returned].map(text => text.slice(-100))));
        const desktop = client.viewportSize();
        await client.setViewportSize({width: 390, height: 844});
        await client.getByTestId("inspector-tab-terminal").waitFor({state: "hidden"});
        await toggle.click();
        await mobileKeys.waitFor();
        const armed = client.getByTestId("terminal-mobile-modifier-status");
        await client.getByTestId("terminal-mobile-key-ctrl").click();
        await armed.waitFor();
        await client.getByTestId("terminal-mobile-key-left").click();
        await armed.waitFor({state: "detached"});
        await client.getByTestId("terminal-mobile-key-left").click();
        for (let n = 0; n < 100 && terminalArrows.length < 2; n++) await new Promise(resolve => setTimeout(resolve, 20));
        record("terminal-mobile", terminalArrows.length === 2 &&
          terminalArrows.every(frame => frame.terminalId === activeId) &&
          terminalArrows[0].data === "\x1b[1;5D" && terminalArrows[1].data === "\x1b[D",
          "390px toolbar sends Ctrl+Left exactly once, then plain Left to the same PTY");
        await client.setViewportSize(desktop);
        await mobileKeys.waitFor({state: "detached"});
        await surfaces.first().waitFor();
        await client.getByTestId("terminal-split-vertical").click();
        await surfaces.nth(1).waitFor();
        record("terminal-query-replay", cursorChecks.has(activeId) && afterQuery === beforeQuery + 1 &&
          repliesForPane() === afterQuery, "cursor replies before/live/after remount " + [beforeQuery, afterQuery, repliesForPane()]);
        const ids = await surfaces.evaluateAll(nodes => nodes.map(n => n.dataset.testid.slice("terminal-surface-".length)));
        const paneHeights = () => surfaces.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().height));
        const initialHeights = await paneHeights();
        const divider = client.getByTestId("terminal-pane-grid").getByLabel("Resize terminal panes");
        await divider.waitFor({ timeout: 4000 });
        const dividerBox = await divider.boundingBox();
        const centerX = dividerBox.x + dividerBox.width / 2;
        const centerY = dividerBox.y + dividerBox.height / 2;
        await client.mouse.move(centerX, centerY);
        await client.mouse.down();
        await client.mouse.move(centerX, centerY + 60, { steps: 12 });
        await client.mouse.up();
        const resetSizes = client.getByTestId("terminal-reset-pane-sizes");
        await resetSizes.waitFor({ timeout: 4000 });
        const resized = await paneHeights();
        await resetSizes.click();
        await resetSizes.waitFor({ state: "detached", timeout: 4000 });
        const resetHeights = await paneHeights();
        record("terminal-resize", resized[0] > initialHeights[0] + 20 && resized[1] < initialHeights[1] - 20 &&
          Math.abs(resetHeights[0] - resetHeights[1]) < 2,
          initialHeights + " → " + resized + " → " + resetHeights);
        for (const [index, id] of ids.entries()) {
          // Start on the newly split pane. Only use the toolbar to transfer focus.
          await client.getByTestId(index === 0 ? "terminal-previous" : "terminal-next").click();
          // Exceed both 256 KiB replay windows before the observer attaches.
          // Keep the previous marker out of the tail and redraw with a split sentinel.
          await client.keyboard.type("printf '%s%s\\n\\033[?1049h%0280000d\\n\\033[2J\\033[H%s%s\\033[?1049l' A73_ evicted 1 A73_ altOnly; ");
          await client.keyboard.type("printf '%s%s\\n' A29_ pane" + index + "; exit " + (index + 3));
          await client.keyboard.press("Enter");
          await client.getByTestId("terminal-exited-" + id).getByText("Process exited (code " + (index + 3) + ").", { exact: true }).waitFor();
        }
        record("terminal-panes", ids.length === 2 && ids[0] !== ids[1], "Prev and Next transfer keyboard input to separate real PTYs with distinct exit codes");
        const draft = client.getByTestId("composer-input").locator("textarea");
        await client.getByTestId("terminal-find-open").click();
        const find = client.getByTestId("terminal-find-input").locator("input, textarea");
        await find.fill("A29_pane1");
        await client.getByTestId("terminal-find-count").filter({hasText: "1/1"}).waitFor();
        const context = await client.getByTestId("terminal-find-context").innerText();
        await find.press("Escape");
        await client.getByTestId("terminal-find-bar").waitFor({state: "detached"});
        record("terminal-find", context.includes("A29_pane1") && !context.includes("A29_pane0"),
          "Find shows the active PTY match and Escape closes the snapshot");
        await draft.fill("keep my draft");
        await client.getByTestId("terminal-context-open").click();
        await client.getByTestId("terminal-context-preview").filter({ hasText: "A29_pane1" }).waitFor();
        await client.getByTestId("terminal-context-insert").click();
        await client.getByTestId("terminal-context-status").waitFor();
        const withContext = await draft.inputValue();
        record("terminal-context", withContext.startsWith("keep my draft\n\n") &&
          withContext.includes("A29_pane1") && !withContext.includes("A29_pane0"),
          "only the active PTY excerpt is appended to the existing composer draft");
        await draft.fill("");
        const observer = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
        try {
          const frames = [];
          const replayWindows = new Map();
          observer.on("websocket", socket => socket.on("framereceived", ({payload}) => {
            const frame = JSON.parse(payload.toString());
            if (frame.type !== "terminalOutput" || !frame.replace || !ids.includes(frame.terminalId)) return;
            const bytes = Buffer.byteLength(frame.data);
            replayWindows.set(frame.terminalId, {
              bytes, sequence: frame.sequence, screen: frame.alternateScreen,
              valid: bytes > 0 && bytes <= 256 * 1024 && frame.sequence > 280000 &&
                frame.alternateScreen === 1049 && !frame.data.includes("\x1b[?1049h") &&
                frame.data.includes("A73_altOnly") && !frame.data.includes("A73_evicted") && frame.data.includes("A29_pane" + ids.indexOf(frame.terminalId)),
            });
          }));
          observer.setDefaultTimeout(10000);
          await observer.route("**/*", route =>
            route.request().url().startsWith(baseUrl + "/") ? route.continue() : route.abort());
          observer.on("websocket", socket => socket.on("framesent", ({ payload }) => {
            const frame = JSON.parse(payload.toString());
            if (frame.type.startsWith("terminal")) frames.push(frame.type);
          }));
          await observer.goto(baseUrl);
          await observer.getByPlaceholder("127.0.0.1").fill("127.0.0.1");
          await observer.getByPlaceholder("7319").fill(new URL(baseUrl).port);
          await observer.locator("input[type=password]").fill(observerCode);
          await observer.getByText("Pair and connect", { exact: true }).click();
          await observer.getByTestId("thread-" + threadId).click();
          if (!await observer.getByTestId("right-panel-add-surface").isVisible()) {
            await observer.getByTestId("toggle-inspector").click();
          }
          await observer.getByTestId("right-panel-add-surface").click();
          await observer.getByTestId("right-panel-add-terminal").click();
          await observer.getByTestId("terminal-access").filter({ hasText: "Read-only" }).waitFor();
          await observer.getByText(/Process exited \(code [34]\)/).first().waitFor();
          await observer.getByTestId("terminal-context-open").click();
          await observer.getByTestId("terminal-context-preview").filter({ hasText: /A29_pane[01]/ }).waitFor();
          record("terminal-observe", await observer.getByTestId("terminal-new").isDisabled() &&
            await observer.getByTestId("terminal-clear").isDisabled() &&
            await observer.getByTestId("terminal-close-active").isDisabled() &&
            frames.includes("terminalObserve") && frames.every(type => ["terminalObserve", "terminalDetach"].includes(type)),
            "read-only pairing replays PTY output without attach, resize or input");
          record("terminal-trimmed-history", replayWindows.size > 0 &&
            [...replayWindows.values()].every(sample => sample.valid),
            JSON.stringify([...replayWindows.values()]));
          const excerpt = await observer.getByTestId("terminal-context-preview").innerText();
          record("terminal-evicted-screen", !excerpt.includes("A73_altOnly") && replayWindows.size === 2,
            "both trimmed histories start inside DEC 1049 and the observer returns to the main screen");
          const index = excerpt.includes("A29_pane0") ? 0 : 1;
          await client.getByTestId("terminal-select-" + ids[index]).click();
          await client.getByTestId("terminal-clear").click();
          const cleared = client.waitForResponse(response => new URL(response.url()).pathname.endsWith("/terminals/" + ids[index] + "/clear"));
          await client.getByText("Clear history", { exact: true }).click();
          if (!(await cleared).ok()) throw new Error("Terminal history clear failed");
          await observer.getByTestId("terminal-context-panel").waitFor({ state: "detached" });
          await observer.getByTestId("terminal-context-open").click();
          await observer.getByText("The active terminal has no output to add.", { exact: true }).waitFor();
          record("terminal-clear", await observer.getByTestId("terminal-exited-" + ids[index]).isVisible(),
            "clear invalidates the observer excerpt and retained history while preserving exit status");
          if (!await observer.getByTestId("terminal-restart").isDisabled()) throw new Error("Observer could restart");
          await client.getByTestId("terminal-restart").click();
          const restarted = client.waitForResponse(response => new URL(response.url()).pathname.endsWith("/terminals/" + ids[index] + "/restart"));
          await client.getByText("Restart shell", { exact: true }).click();
          if (!(await restarted).ok()) throw new Error("Restart request failed with " + (await restarted).status());
          const exit = "terminal-exited-" + ids[index];
          await observer.getByTestId(exit).waitFor({ state: "detached" });
          await client.getByTestId(exit).waitFor({ state: "detached" });
          await client.getByTestId("terminal-surface-" + ids[index]).click();
          await client.keyboard.type("printf '%s%s\\n' A73_ 'restarted ./a72.txt:2'; exit 6");
          await client.keyboard.press("Enter");
          await observer.getByTestId(exit).filter({ hasText: "Process exited (code 6)." }).waitFor();
          await observer.getByTestId("terminal-context-open").click();
          await observer.getByTestId("terminal-context-preview").filter({ hasText: "A73_restarted" }).waitFor();
          record("terminal-restart", (await surfaces.count()) === 2, "same pane and observer follow a new shell through exit");
        } finally {
          await observer.close();
        }
        const linkTarget = path.join(projectDir, "a72.txt");
        fs.writeFileSync(linkTarget, "first line\nsecond line A72\n", { flag: "wx" });
        try {
          await client.getByTestId("terminal-find-open").click();
          await find.fill("A73_restarted");
          await client.locator('[data-testid^="terminal-find-link-"]').filter({hasText: "a72.txt"}).last().click();
          await client.waitForFunction(() => {
            const editor = document.querySelector('[data-testid="files-editor"] textarea');
            return editor?.value.slice(editor.selectionStart).startsWith("second line A72");
          }, null, {timeout: 4000});
          record("terminal-find-source", true, "Find opens the workspace file at the line printed by the restarted PTY");
          await client.getByTestId("inspector-tab-terminal").click();
        } finally {
          fs.unlinkSync(linkTarget);
        }
        const openScripts = client.getByTestId("header-project-scripts");
        const verifyScript = client.getByTestId("project-script-cgear:verify");
        const scriptPath = "threads/" + threadId + "/scripts";
        const edit = client.getByTestId("project-script-edit-settings:verify");
        const scriptEditor = client.getByTestId("project-script-editor-dialog");
        const scriptCommand = client.locator('[data-testid="project-script-command"] textarea, textarea[data-testid="project-script-command"]');
        const saveEditor = client.getByTestId("project-script-save");
        const originalManifest = fs.readFileSync(manifestPath, "utf8");
        const imported = client.waitForResponse(res => res.url().endsWith(scriptPath) && res.request().method() === "POST");
        await openScripts.click();
        await client.getByTestId("project-script-import-cgear:verify").click();
        const initial = await (await imported).json();
        await openScripts.click();
        await edit.click();
        await scriptCommand.fill("exit 9");
        const concurrent = await fetch(baseUrl + "/api/" + scriptPath, {
          headers, method: "POST", body: JSON.stringify({
            expectedRevision: initial.revision, scripts: [{...initial.scripts[0], command:"exit 10"}],
          }),
        });
        const rejected = client.waitForResponse(res => res.url().endsWith(scriptPath) && res.status() === 409);
        await saveEditor.click();
        await rejected;
        await client.getByTestId("project-script-editor-reload").click();
        await client.getByTestId("project-script-editor-notice").waitFor();
        const draftKept = await scriptCommand.inputValue() === "exit 9";
        await saveEditor.click();
        await scriptEditor.waitFor({state:"detached"});
        const updated = await request(scriptPath);
        record("script-editor-conflict", concurrent.ok && draftKept && updated.scripts.length === 1 &&
          updated.scripts[0].command === "exit 9" && updated.scripts[0].id === "settings:verify",
          "import and competing writes preserve the local draft until an explicit retry");
        await openScripts.click();
        await edit.click();
        await client.getByTestId("project-script-delete").click();
        await client.getByTestId("project-script-delete-confirm").click();
        await scriptEditor.waitFor({state:"detached"});
        const restored = await request(scriptPath);
        record("script-editor-delete", restored.scripts[0].source === "cgear" && restored.scripts[0].command === "exit 7" &&
          fs.readFileSync(manifestPath,"utf8") === originalManifest && (await request("threads/" + threadId + "/terminals")).length === 2,
          "deleting settings restores the unmodified manifest without starting a PTY");
        await openScripts.click();
        await verifyScript.getByText("exit 7", { exact: true }).waitFor();
        fs.writeFileSync(manifestPath, "{");
        await verifyScript.click();
        await client.getByTestId("header-script-notice").filter({ hasText: "Project scripts changed" }).waitFor();
        const terminalList = () => request("threads/" + threadId + "/terminals");
        record("script-revalidate", (await terminalList()).length === 2, "changed command requires a new menu selection");
        await changes.click();
        await openScripts.click();
        setScript(8);
        await client.getByTestId("project-script-retry").click();
        await openScripts.click();
        await verifyScript.getByText("exit 8", { exact: true }).waitFor();
        await verifyScript.click();
        await client.getByText("Process exited (code 8).", { exact: true }).waitFor();
        record("script-panel", (await terminalList()).length === 3, "confirmed action focuses the newly created PTY");
        // Changing only the preview metadata must invalidate an already open menu.
        await openScripts.click();
        await verifyScript.waitFor();
        fs.writeFileSync(manifestPath, JSON.stringify({
          scripts: [{name: "Verify", command: "exit 8", icon: "test", autoOpenPreview: true,
            previewUrl: "localhost:" + new URL(previewOrigin).port + "/script"}],
        }));
        await verifyScript.click();
        await client.getByTestId("header-script-notice").filter({hasText:"Project scripts changed"}).waitFor();
        record("script-preview-revalidate", (await terminalList()).length === 3 && previewRequests.length === 4,
          "changed preview settings require a new selection before terminal creation or navigation");
        await openScripts.click();
        await verifyScript.getByText(/Preview · localhost:/).waitFor();
        await verifyScript.click();
        await pageFixture.waitFor({timeout: 10000});
        record("script-preview", (await terminalList()).length === 4 && previewRequests.length === 5 &&
          previewRequests.at(-1).url() === previewOrigin + "/script" &&
          !previewRequests.at(-1).headers().authorization, "script opens its paired preview once after terminal input");
        await client.getByTestId("preview-close").click();
        fs.unlinkSync(manifestPath);
        await changes.click();
        await branch.waitFor();
      } finally {
        fs.rmSync(searchDir, { recursive: true });
      }
      await client.getByTestId("inspector-close").click();
      await changes.waitFor({ state: "detached" });
      const before = polls;
      const beforeSwitch = branchFrames.length;
      git("switch", "main");
      await footerBranch.filter({hasText: "main"}).waitFor({timeout:6500});
      record("branch-only", branchFrames.slice(beforeSwitch).some(f =>
        f.threadId === threadId && f.snapshot?.isRepo && f.snapshot.current === "main" && !f.snapshot.status),
        "external checkout updates the footer without reopening Changes");
      await client.waitForTimeout(1800);
      const lastVcs = vcsFrames.filter(f => f.threadId === threadId && f.type !== "vcsStatus").at(-1);
      record("changes-pause", polls === before && lastVcs?.type === "unsubscribeVcsStatus",
        "subscription released and no status reads while inspector is closed");
      client.off("request", countStatus);
      const refs = Array.from({length: 53}, (_, i) => "create refs/heads/page-" + String(i).padStart(2, "0") + " HEAD");
      refs.push("create refs/heads/café HEAD", "create refs/remotes/origin/remote-only HEAD");
      execFileSync("git", ["update-ref", "--stdin"], {cwd: projectDir, input: refs.join("\n") + "\n"});
      const linked = path.join(projectDir, ".git", "verify linked");
      git("worktree", "add", linked, "page-52");
      git("update-ref", "refs/remotes/origin/page-00", "HEAD");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/page-00");
      await client.getByTestId("project-" + projectId).hover();
      await client.getByTestId("project-" + projectId).click({button: "right"});
      await client.getByTestId("sidebar-menu-project-new-worktree").click();
      await client.getByTestId("worktree-base-more").click();
      await client.getByTestId("worktree-base-refs/heads/page-52").waitFor();
      await client.getByTestId("worktree-base-search").locator("input, textarea").fill("remote-only");
      await client.getByTestId("worktree-base-refs/heads/page-52").waitFor({ state: "detached" });
      await client.getByTestId("worktree-base-refs/remotes/origin/remote-only").click();
      await client.keyboard.press("Escape");
      await client.getByTestId("worktree-base-dialog").waitFor({ state: "detached" });
      record("worktree-base", gitRead("branch", "--show-current") === "main" &&
        gitRead("worktree", "list").split("\n").length === 2, "paged project refs, remote search and cancellation");
      const trigger = client.getByTestId("branch-toolbar-trigger");
      await trigger.click();
      await client.getByTestId("branch-load-more").click();
      await client.getByTestId("branch-toolbar-option-page-52").waitFor();
      record("branch-page", await client.getByTestId(/^branch-toolbar-option-/).count() === 56,
        "all 56 local branches across two pages");
      await client.getByTestId("branch-source-badge-default-page-00").waitFor();
      await client.getByTestId("branch-source-badge-worktree-page-52").waitFor();
      await client.getByTestId("branch-toolbar-option-page-52").click();
      await client.getByText(/Already checked out at .*verify linked/).waitFor();
      record("branch-ownership", gitRead("branch", "--show-current") === "main",
        "default and linked checkout badges survive pagination and preserve the current workspace");
      git("-C", linked, "commit", "--allow-empty", "-m", "bisect middle");
      git("-C", linked, "commit", "--allow-empty", "-m", "bisect tip");
      git("-C", linked, "bisect", "start", "HEAD", "HEAD~2");
      const duringBisect = await request("threads/" + threadId + "/vcs/branches?query=page-52");
      record("branch-bisect", gitRead("-C", linked, "branch", "--show-current") === "" &&
        duringBisect.isRepo && duringBisect.isAtRepositoryRoot && !duringBisect.hasPrimaryRemote &&
        duringBisect.branches[0]?.worktreePath === linked, "detached bisect retains ownership without a configured remote");
      git("-C", linked, "bisect", "reset");
      git("worktree", "remove", linked);
      git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
      git("update-ref", "-d", "refs/remotes/origin/page-00");
      await client.getByTestId("branch-filter-remote").click();
      await client.getByTestId("branch-source-badge-remote-origin/remote-only").waitFor();
      record("branch-remote", await client.getByTestId(/^branch-toolbar-option-/).count() === 1,
        "only the local remote-tracking ref is shown");
      await client.getByTestId("branch-filter-local").click();
      const filter = client.getByTestId("branch-search").locator("input, textarea");
      await filter.fill("CAFE");
      await client.getByTestId("branch-toolbar-option-café").waitFor();
      await filter.press("Escape");
      await client.getByTestId("branch-search").waitFor({state:"detached"});
      await client.waitForFunction(() => document.activeElement?.closest('[data-testid="branch-toolbar-trigger"]'));
      record("branch-focus", true, "accented branch found and Escape restored trigger focus");
      if (initiallyOpen) await toggle.click();
    }
    const nested = path.join(projectDir, "nested-check");
    fs.mkdirSync(nested);
    const nestedGit = (...args) => execFileSync("git", args, { cwd: nested, stdio: "ignore" });
    nestedGit("init", "-b", "main");
    nestedGit("config", "user.name", "Verify Bot");
    nestedGit("config", "user.email", "verify@local");
    fs.writeFileSync(path.join(nested, "README.md"), "Nested sample\n");
    nestedGit("add", "README.md");
    nestedGit("commit", "-m", "Nested baseline");
    await request("rpc/dispatch", {
      ...command, type: "runSendMessage", commandId: crypto.randomUUID(), runId: crypto.randomUUID(),
      text: "verify shared approval", queueIfRunning: false,
    });
    const controls = pages.map(page => page.getByTestId(/^approve-/));
    await Promise.all(controls.map(control => control.waitFor()));
    fs.appendFileSync(path.join(projectDir, "README.md"), "Root change A64\n");
    fs.appendFileSync(path.join(nested, "README.md"), "Nested change A64\n");
    record("approval-two-sessions", sessions[0].sessionId !== sessions[1].sessionId, "both controls visible");
    await pages[0].screenshot({ path: path.join(evidenceDir, "approval-pending.png") });
    // Trigger together without Playwright retrying a click on a card already removed by its peer.
    await Promise.all(controls.map(control => control.evaluate(button => button.click())));
    await Promise.all(controls.map(control => control.waitFor({ state: "hidden" })));
    const detail = () => request("threads/" + threadId);
    let final = await detail();
    for (let n = 0; n < 100 && final.thread.status !== "idle"; n++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      final = await detail();
    }
    for (let n = 0; n < 100 && replies.length < 2; n++) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    record("approval-receipts", attempts === 2 && replies.sort().join(",") === "accepted,rejected", replies.join(","));
    record("approval-convergence", final.thread.status === "idle" && final.pendingRequests.length === 0,
      "both cards dismissed, thread=" + final.thread.status);
    const page = pages[0];
    {
      const tab = page.getByTestId("inspector-tab-changes");
      const toggle = page.getByTestId("toggle-inspector");
      const wasOpen = await tab.isVisible();
      if (wasOpen) await toggle.click();
      await toggle.click();
      await tab.click();
      await page.getByTestId("vcs-scope-select").click();
      await page.getByText("Checkpoint", {exact:true}).filter({ visible: true }).first().click();
      const picker = page.getByTestId("vcs-checkpoint-repository-select");
      await picker.waitFor();
      const rootRow = page.getByText("+Root change A64", {exact:true});
      const nestedRow = page.getByText("+Nested change A64", {exact:true});
      await rootRow.waitFor();
      await nestedRow.waitFor();
      record("checkpoint-all", await rootRow.count() === 1 && await nestedRow.count() === 1,
        "same README path in root and nested repositories appears once per change");
      await picker.click();
      await page.getByText("nested-check", {exact:true}).filter({ visible: true }).first().click();
      await rootRow.waitFor({state:"detached"});
      record("checkpoint-filter", await nestedRow.isVisible(), "only the selected nested patch remains");
      const rangeResponse = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/" + threadId + "/checkpoints/diff") &&
          url.searchParams.get("fromTurnCount") === "0" && url.searchParams.get("toTurnCount") === "1";
      });
      await page.getByTestId("checkpoint-mode-turn-range").click();
      const range = await (await rangeResponse).json();
      await nestedRow.waitFor();
      record("checkpoint-range", range.toTurnCount === 1 && range.repositories?.length === 2 &&
        await rootRow.count() === 0, "range 0 to 1 preserves repository selection");
      const endpoint = "threads/" + threadId + "/checkpoints/diff?";
      const empty = await request(endpoint + "fromTurnCount=1&toTurnCount=1");
      const beyond = await fetch(baseUrl + "/api/" + endpoint + "fromTurnCount=0&toTurnCount=2", {headers});
      record("checkpoint-bounds", empty.diff === "" && empty.repositories === undefined && beyond.status === 400,
        "equal range returns no patch and a future endpoint is rejected");
      await toggle.click();
      if (wasOpen) await toggle.click();
    }
    const rail = page.getByTestId("timeline-minimap-rail");
    record("timeline-single", await rail.count() === 0, "single turn has no rail");
    for (let i = 2; i <= 18; i++) {
      const runId = crypto.randomUUID();
      await request("rpc/dispatch", {
        ...command, type: "runSendMessage", commandId: crypto.randomUUID(), runId,
        text: "Timeline sample " + i, queueIfRunning: false,
      });
      for (let n = 0; n < 100; n++) {
        const snapshot = await detail();
        if (snapshot.thread.status === "idle" && snapshot.thread.latestRunId === runId) break;
        if (n === 99) throw new Error("Timeline test run did not settle");
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      if (i === 2) await rail.waitFor();
    }
    await page.getByTestId("timeline-minimap-mark-17").waitFor();
    const meta = page.getByTestId("timeline-minimap-preview-meta");
    await page.getByTestId("timeline-minimap-mark-6").hover();
    await meta.filter({ hasText: "Turn 7 of 18" }).waitFor();
    await page.screenshot({ path: path.join(evidenceDir, "timeline-preview.png") });
    record("timeline-hover", (await page.getByTestId("timeline-minimap-preview").innerText()).includes("Timeline sample 7"),
      "position maps to the seventh turn");
    await rail.focus();
    await page.keyboard.press("Home");
    await meta.filter({ hasText: "Turn 1 of 18" }).waitFor();
    await page.keyboard.press("Enter");
    const first = page.getByTestId("timeline-scroll").getByText("verify shared approval", { exact: true }).first();
    const waitInView = async locator => {
      const deadline = Date.now() + 10000;
      // Snapshots can replace the node while a thread opens. Re-resolve it
      // each frame, still requiring the entire row inside its own viewport.
      while (Date.now() < deadline) {
        if (await locator.evaluate(el => {
          const container = el.closest('[data-testid="timeline-scroll"]').getBoundingClientRect();
          const row = el.getBoundingClientRect();
          return row.height > 0 && row.top >= container.top && row.bottom <= container.bottom;
        })) return;
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      }
      await page.screenshot({ path: path.join(evidenceDir, "timeline-jump-failure.png") });
      throw new Error("Timeline target did not enter viewport: " + locator);
    };
    await waitInView(first);
    record("timeline-home", true, "Home and Enter reveal the first prompt");
    await page.mouse.move(80, 200);
    const editor = page.getByPlaceholder(/^Ask anything/);
    await editor.focus();
    await page.keyboard.press("ControlOrMeta+f");
    const search = page.getByPlaceholder("Search in thread…");
    await search.fill("Timeline sample 18");
    await page.getByTestId("timeline-search-count").filter({ hasText: "1 / 1" }).waitFor();
    await waitInView(page.getByTestId("timeline-scroll").getByText("Timeline sample 18", { exact: true }).first());
    await page.getByTestId("markdown-code-preview").click();
    await page.getByTestId("html-preview-surface").filter({ hasText: "Preview sample" }).waitFor();
    await page.getByTestId("html-preview-tab-source").click();
    await page.getByTestId("html-preview-source").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("html-preview-source").waitFor({ state: "hidden" });
    record("html-preview", await search.isVisible(), "Escape dismisses preview without closing search");
    await page.getByTestId(/^quote-assistant-/).last().click();
    await page.getByTestId("citation-chip-edit-comment").click();
    await page.getByPlaceholder("Add an optional comment…").fill("Follow up here");
    await page.getByTestId("citation-comment-save").click();
    await page.getByTestId("citation-chip-comment-badge").waitFor();
    await page.getByTestId("citation-chip-jump").click();
    await page.getByTestId("citation-chip-remove").click();
    record("citation-comment", await search.isVisible(), "edited, followed and removed citation while searching");
    await search.press("Escape");
    await page.getByTestId("timeline-search-bar").waitFor({ state: "hidden" });
    await page.waitForFunction(el => document.activeElement === el, await editor.elementHandle());
    record("timeline-search", true,
      "search reveals final prompt and Escape restores editor focus");

    const taskId = crypto.randomUUID();
    const childThreadId = "thr_" + crypto.randomUUID();
    await request("rpc/dispatch", {
      type: "delegatedTaskCreate", commandId: crypto.randomUUID(), taskId, parentThreadId: threadId,
      parentRunId: (await detail()).thread.latestRunId, childThreadId, childRunId: crypto.randomUUID(),
      title: "Verify child", task: "Hold this task", wakePolicy: "silent",
      modelSelection: { instanceId: "pi", model: "verify/alpha", options: [{ id: "thinking", value: "high" }] },
      runtimeMode: "approval-required", interactionMode: "default",
    });
    const detailsButton = page.getByTestId("header-thread-details");
    const childLink = page.getByTestId("lineage-agent-" + childThreadId);
    await detailsButton.click();
    await childLink.waitFor();
    record("lineage-active", !await page.getByTestId("timeline-scroll").getByText("Verify child", { exact: true }).count(),
      "active agent accessible from thread details without a timeline card");
    await page.screenshot({ path: path.join(evidenceDir, "thread-details.png") });
    await page.getByTestId("lineage-subagents").click();
    await page.getByTestId("subagent-row-" + childThreadId).click();
    await page.getByTestId("subagent-status-effort").waitFor();
    await page.getByTestId("subagent-open-main").click();
    const mainStatus = page.getByTestId("main-subagent-status");
    await mainStatus.getByTestId("subagent-status-effort").waitFor();
    await page.screenshot({ path: path.join(evidenceDir, "subagent-main.png") });
    await mainStatus.getByTestId("subagent-open-parent").click();
    await mainStatus.waitFor({ state: "hidden" });
    await detailsButton.waitFor();
    record("subagent-parent", true, "opened child in main and returned to the owning parent");
    if (!await page.getByTestId("subagent-pane-stop").isVisible()) {
      await detailsButton.click();
      await childLink.click();
    }
    await page.getByTestId("subagent-pane-stop").evaluate(button => { button.click(); button.click(); });
    await page.getByTestId("subagent-pane-stop").waitFor({ state: "hidden" });
    const task = (await detail()).delegatedTasks.find(t => t.taskId === taskId);
    record("subagent-stop", cancellations === 1 && task.status === "cancelled",
      "cancel commands=" + cancellations + ", task=" + task.status);

    const forkId = "thr_" + crypto.randomUUID();
    await request("rpc/dispatch", {
      type: "threadFork", commandId: crypto.randomUUID(), sourceThreadId: threadId,
      newThreadId: forkId, title: "Verify fork",
    });
    await detailsButton.click();
    await page.getByTestId("lineage-previous").waitFor();
    const collapsed = !await childLink.count();
    await page.getByTestId("lineage-previous").click();
    await childLink.waitFor();
    record("lineage-previous", collapsed, "cancelled agent collapsed until expanded");
    await page.getByTestId("lineage-thread-" + forkId).click();
    await detailsButton.click();
    await page.getByTestId("lineage-thread-" + threadId).click();
    await detailsButton.click();
    await page.getByTestId("lineage-thread-" + forkId).waitFor();
    record("lineage-fork", !await childLink.count(), "fork and parent navigation resets previous agents");
    await page.keyboard.press("Escape");
    await page.getByTestId("thread-lineage").waitFor({ state: "hidden" });
    await request("rpc/dispatch", { type: "threadDelete", threadId: forkId, commandId: crypto.randomUUID() });

    const resultTask = crypto.randomUUID();
    const resultChild = "thr_" + crypto.randomUUID();
    const parentRunId = (await detail()).thread.latestRunId;
    await request("rpc/dispatch", {
      type: "delegatedTaskCreate", commandId: crypto.randomUUID(), taskId: resultTask,
      parentThreadId: threadId, parentRunId, childThreadId: resultChild, childRunId: crypto.randomUUID(),
      title: "A24 result probe", task: "Report delegated result", wakePolicy: "on_complete",
      modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "approval-required", interactionMode: "default",
    });
    const fold = page.getByTestId(/^timeline-delegation-group-toggle-/).first();
    await fold.waitFor();
    const reply = page.getByTestId("timeline-scroll").getByText("Parent received result", {exact:true});
    await reply.waitFor();
    record("delegation-fold", !await page.getByTestId(/^timeline-delegation-status-/).count() &&
      await reply.count() === 1, "completed wake keeps one reply and folds the redundant result");
    await page.screenshot({ path: path.join(evidenceDir, "delegated-fold.png") });
    await fold.click();
    await page.getByTestId(/^timeline-delegation-status-/).filter({ hasText: "Completed" }).first().waitFor();
    const returns = (await detail()).items.filter(item => item.notification?.taskIds?.includes(resultTask));
    const result = returns[0];
    const body = page.getByTestId("timeline-delegation-body-" + result.id);
    const summary = await page.getByTestId("timeline-delegation-summary-" + result.id).innerText();
    record("delegation-notification", summary === "A24 result probe" &&
      returns.length === 1 && result.senderThreadId === resultChild &&
      result.notification.parentRunId === parentRunId && !await body.isVisible() &&
      !await page.getByTestId("timeline-user-message-" + result.id).count(),
      "one structured result without a user bubble");
    await page.getByTestId("timeline-delegation-toggle-" + result.id).click();
    await body.filter({ hasText: "Child result evidence" }).waitFor();
    await page.getByTestId("timeline-delegation-open-" + result.id).click();
    await page.getByTestId("subagent-status-bar").waitFor();
    record("delegation-inspector", await body.isVisible() && !await mainStatus.count(),
      "expanded result remains in parent with the child in the inspector");
    await page.screenshot({ path: path.join(evidenceDir, "delegated-result.png") });
    await page.getByTestId("subagent-pane-close").click();

    const queueThread = "thr_" + crypto.randomUUID();
    const base = { threadId: queueThread, createdBy: "user", creationSource: "client" };
    await request("rpc/dispatch", {
      ...base, type: "threadCreate", commandId: crypto.randomUUID(), projectId, title: "New thread",
      modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "approval-required", interactionMode: "default", initialText: "# Keep running",
    });
    const queueDetail = () => request("threads/" + queueThread);
    const auto = (await queueDetail()).thread.title;
    await page.getByTestId("thread-" + queueThread).click();
    await request("rpc/dispatch", {
      type: "threadUpdate", commandId: crypto.randomUUID(), threadId: queueThread, title: "Untitled",
    });
    const queuedId = crypto.randomUUID();
    await request("rpc/dispatch", {
      ...base, type: "runSendMessage", commandId: crypto.randomUUID(), runId: queuedId,
      text: "Original draft", queueIfRunning: true,
    });
    record("thread-title", auto === "Keep running" && (await queueDetail()).thread.title === "Untitled",
      "derived initial title and retained explicit rename");
    const edit = page.getByTestId("queued-edit-" + queuedId);
    await edit.waitFor();
    const queueItem = (await queueDetail()).items.find(item => item.runId === queuedId);
    record("queue-only", !!queueItem && !await page.getByTestId("timeline-user-message-" + queueItem.id).count(),
      "pending message appears only in the composer queue");
    await edit.click();
    const field = page.getByTestId("queued-edit-input-" + queuedId).locator("textarea, input");
    await field.fill("Edited draft");
    await page.getByTestId("queued-edit-save-" + queuedId).click();
    await page.getByTestId("queued-edit-undo").waitFor();
    const queuedText = async () => (await queueDetail()).items.find(item => item.runId === queuedId).text;
    const updated = await queuedText();
    await page.getByTestId("queued-edit-undo").click();
    await page.getByTestId("queued-edit-undo-banner").waitFor({ state: "hidden" });
    record("queue-undo", updated === "Edited draft" && await queuedText() === "Original draft",
      "saved and restored the same queued run");

    const group = page.getByTestId(/^work-group-/).last();
    const toggle = page.getByTestId(/^tool-call-toggle-/).last();
    if (!await toggle.isVisible()) await group.click();
    await toggle.click();
    const output = page.getByTestId("command-output-tail");
    await output.filter({ hasText: "synthetic tail" }).waitFor();
    await page.screenshot({ path: path.join(evidenceDir, "command-output.png") });
    await toggle.click();
    await output.waitFor({state: "hidden"});
    for (let n = 0; n < 50 && outputSubscriptions.length < 2; n++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const [sub, unsub] = outputSubscriptions;
    record("command-output", outputSubscriptions.length === 2 &&
      sub.type === "subscribeCommandOutput" && unsub.type === "unsubscribeCommandOutput" &&
      sub.threadId === queueThread && unsub.threadId === queueThread && sub.itemId === unsub.itemId,
      "expand and collapse subscribe and release one command");

    const heldRun = (await queueDetail()).thread.activeRunId;
    await request("rpc/dispatch", {
      type: "runInterrupt", commandId: crypto.randomUUID(), threadId: queueThread,
      runId: heldRun, holdQueue: true,
    });
    const siblingIds = [crypto.randomUUID(), crypto.randomUUID()];
    for (const id of siblingIds) {
      await request("rpc/dispatch", {
        type: "delegatedTaskCreate", commandId: crypto.randomUUID(), taskId: id,
        parentThreadId: queueThread, parentRunId: heldRun, childThreadId: "thr_" + crypto.randomUUID(),
        childRunId: crypto.randomUUID(), title: "A24 sibling", task: "Report delegated result",
        wakePolicy: "on_complete", modelSelection: { instanceId: "pi", model: "default", options: [] },
        runtimeMode: "approval-required", interactionMode: "default",
      });
      await page.getByTestId(/^timeline-delegation-summary-/)
        .filter({ hasText: id === siblingIds[0] ? "A24 sibling" : "2 delegated tasks" }).first().waitFor();
    }
    const held = await queueDetail();
    const combined = held.items.filter(item => item.notification?.parentRunId === heldRun);
    const batch = combined[0];
    record("delegation-cohort", held.thread.queueHeld && combined.length === 1 &&
      siblingIds.every(id => batch.notification.taskIds.includes(id)) &&
      held.runs.filter(run => run.status === "queued" && run.createdBy === "agent").length === 1 &&
      !await page.getByTestId("queued-edit-" + batch.runId).count() && await edit.isVisible() &&
      !await page.getByTestId("timeline-user-message-" + batch.id).count(),
      "held queue has one combined wake and one editable human message");
    await page.getByTestId("timeline-delegation-open-" + batch.id).click();
    await page.getByTestId(/^subagent-row-thr_/).first().waitFor();
    await page.screenshot({ path: path.join(evidenceDir, "delegated-cohort.png") });

    const planThread = "thr_" + crypto.randomUUID();
    await request("rpc/dispatch", {
      ...base, type: "threadCreate", commandId: crypto.randomUUID(), threadId: planThread,
      projectId, title: "Plan", modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "approval-required", interactionMode: "plan", initialText: "Plan card check",
    });
    await page.getByTestId("thread-" + planThread).click();
    const save = page.getByTestId(/^proposed-plan-.*-save$/);
    const submit = page.getByTestId(/^proposed-plan-.*-save-submit$/);
    const planPath = page.getByTestId(/^proposed-plan-.*-save-path-input$/).locator("input, textarea");
    await save.click();
    await planPath.fill("verify-plan.md");
    const planPreflight = () => page.waitForResponse(res => {
      const url = new URL(res.url());
      return url.pathname.endsWith("/threads/" + planThread + "/files/read") &&
        url.searchParams.get("path") === "verify-plan.md" && url.searchParams.get("allowMissing") === "true";
    });
    const firstRead = planPreflight();
    await submit.click();
    await page.getByTestId(/^proposed-plan-.*-saved-banner$/).waitFor();
    const readPlan = () => request("threads/" + planThread + "/files/read?path=verify-plan.md");
    const before = await readPlan();
    await planPath.waitFor({ state: "detached" });
    await save.click();
    await planPath.fill("verify-plan.md");
    const secondRead = planPreflight();
    await submit.click();
    await page.getByTestId(/^proposed-plan-.*-save-conflict$/).waitFor();
    await page.getByTestId(/^proposed-plan-.*-save-cancel$/).click();
    const absent = await (await firstRead).json();
    const present = await (await secondRead).json();
    record("plan-optional-read", absent.exists === false && absent.sizeBytes === 0 &&
      present.exists === true && present.sha256 === before.sha256,
      "optional reads distinguish a missing plan from the saved file");
    record("plan-save", before.content.includes("Check delivery") && (await readPlan()).sha256 === before.sha256,
      "created plan and cancelled overwrite with contents unchanged");
    await planPath.waitFor({ state: "detached" });

    const query = '"Timeline sample 7"';
    const results = await request("threads/search?q=" + encodeURIComponent(query) + "&projectId=" + projectId);
    const hit = results.hits.find(h => h.threadId === threadId);
    await page.getByTestId("header-command-palette").click();
    await page.getByTestId("command-palette-input").locator("input, textarea").fill(query);
    await page.getByTestId("command-palette-message-" + threadId).click();
    await waitInView(page.getByTestId("timeline-scroll").getByText("Timeline sample 7", { exact: true }).first());
    await page.getByTestId("command-palette").waitFor({state:"detached"});
    record("search-jump", hit?.snippet === "Timeline sample 7" &&
      await page.getByTestId("quote-user-" + hit.itemId).count() === 1,
      "project search and palette land on the same message");

    await page.setViewportSize({ width: 390, height: 760 });
    await page.getByTestId("workspace-show-sidebar").click();
    await page.getByTestId("mobile-sidebar-overlay").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("mobile-sidebar-overlay").waitFor({ state: "hidden" });
    await page.getByTestId("toggle-inspector").click();
    await page.getByTestId("inspector-overlay").waitFor();
    await page.getByTestId("inspector-close").click();
    await page.getByTestId("inspector-overlay").waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 1440, height: 900 });
    const addProject = page.getByTestId("sidebar-add-project");
    await addProject.waitFor();
    record("workspace-drawers", await page.getByTestId("workspace-chat-panel").getByTestId("composer-input").isVisible(),
      "mobile drawers dismiss and desktop controls return");

    const back = page.getByTestId("sidebar-nav-back");
    const forward = page.getByTestId("sidebar-nav-forward");
    const title = page.getByTestId("header-title-button");
    const focusedControl = () => page.evaluate(() =>
      document.activeElement?.closest("[data-testid]")?.getAttribute("data-testid"));
    await back.click();
    await title.filter({ hasText: "Plan" }).waitFor();
    await forward.click();
    await title.filter({ hasText: "Approval test" }).waitFor();
    record("nav-boundary", await focusedControl() === "sidebar-nav-back",
      "forward boundary returns focus to Back");
    await page.keyboard.press("Control+[");
    await title.filter({ hasText: "Plan" }).waitFor();
    await page.keyboard.press("Control+]");
    await title.filter({ hasText: "Approval test" }).waitFor();
    record("nav-shortcuts", await forward.isDisabled(), "one history step per shortcut");

    const [original] = await request("projects");
    await addProject.click();
    await page.getByTestId("add-project-tab-scratch").click();
    await page.getByTestId("add-project-scratch-name").locator("input, textarea").fill(original.title);
    const scratchResponse = page.waitForResponse("**/api/projects/scratch");
    await page.getByTestId("add-project-scratch-submit").click();
    const { project } = await (await scratchResponse).json();
    const dialog = page.getByTestId("add-project-dialog");
    await dialog.waitFor({ state: "detached" });
    await page.getByTestId("sidebar-new-thread").click();
    for (let n = 0; n < 100 && !creations.length; n++) await new Promise(resolve => setTimeout(resolve, 20));
    const created = creations.at(-1);
    await page.getByTestId("thread-" + created.threadId).waitFor();
    const createdDetail = await request("threads/" + created.threadId);
    record("scratch-owner", project.id !== projectId && project.title === original.title &&
      createdDetail.thread.projectId === project.id, "new thread belongs to the selected same-name scratch project");

    const openProfile = async () => {
      await page.getByTestId("open-settings").click();
      await page.getByTestId("settings-tab-projects").click();
      const field = page.getByTestId("settings-project-title").locator("input, textarea");
      const row = page.getByTestId("settings-project-item-" + project.id);
      await row.or(field).first().waitFor();
      if (await row.isVisible()) await row.click();
      await field.waitFor();
      return field;
    };
    const profile = await openProfile();
    await profile.fill("Isolated scratch");
    await page.getByTestId("settings-project-save-title").click();
    await page.getByTestId("settings-project-success").waitFor();
    const persisted = await request("projects");
    await page.reload();
    await page.getByTestId("thread-" + created.threadId).waitFor();
    const reopened = await openProfile();
    const scan = page.getByTestId("settings-project-scan");
    await scan.click();
    const scanned = page.getByTestId("settings-project-folders");
    await scanned.filter({hasText: "0 nested folders"}).waitFor();
    const folder = fs.mkdtempSync(path.join(project.workspaceRoot, "checkout-"));
    execFileSync("git", ["init", "-q"], {cwd: folder});
    await scan.click();
    await scanned.filter({hasText: path.basename(folder)}).waitFor();
    record("project-scan", (await scanned.innerText()).includes("Git repository"),
      "refresh discovers a new repository in the selected scratch project");
    record("project-profile", persisted.find(p => p.id === project.id)?.title === "Isolated scratch" &&
      persisted.find(p => p.id === original.id)?.title === original.title &&
      await reopened.inputValue() === "Isolated scratch", "only the scratch title changes and survives reload");

    await page.getByTestId("settings-close").click();
    await page.getByTestId("settings-dialog").waitFor({ state: "detached" });
    await page.setViewportSize({ width: 390, height: 760 });
    await page.getByTestId("workspace-show-sidebar").click();
    await page.getByTestId("sidebar-project-scope").click();
    const manual = page.getByTestId("sidebar-project-sort-manual");
    await manual.click();
    await page.getByTestId("sidebar-sort-manual-badge").waitFor();
    await page.mouse.move(10, 10);
    await page.screenshot({ path: path.join(evidenceDir, "sidebar-mobile.png"), animations: "disabled" });
    const previous = page.getByTestId("sidebar-project-sort-updated_at");
    const background = control => control.evaluate(el => getComputedStyle(el).backgroundColor);
    const distinct = await background(manual) !== await background(previous);
    record("sidebar-order-selection", distinct && await manual.getAttribute("aria-selected") === "true",
      "manual order has a distinct highlight and selected state");
    await page.keyboard.press("Escape");
    await manual.waitFor({ state: "hidden" });
    record("sidebar-order-menu", await page.getByTestId("mobile-sidebar-overlay").isVisible(),
      "Escape closes only the order menu at 390px");
    const firstAbove = async (id, other) => {
      const row = page.getByTestId("project-" + id);
      const sibling = page.getByTestId("project-" + other);
      await row.waitFor();
      await sibling.waitFor();
      return (await row.boundingBox()).y < (await sibling.boundingBox()).y;
    };
    const [topId, bottomId] = await firstAbove(project.id, original.id)
      ? [project.id, original.id] : [original.id, project.id];
    await page.getByTestId("project-move-up-" + bottomId).click();
    const reordered = await firstAbove(bottomId, topId);
    await request("rpc/dispatch", {
      type: "projectUpdate", commandId: crypto.randomUUID(), projectId: project.id,
      defaultModelSelection: { instanceId: "pi", model: "isolated-override", options: [] },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await page.getByTestId("sidebar-sort-manual-badge").waitFor();
    record("sidebar-order-reload", reordered && await firstAbove(bottomId, topId),
      "mobile manual order survives desktop reload");

    await page.getByTestId("thread-" + created.threadId).click();
    const beforeCreation = creations.length;
    await page.getByTestId("sidebar-new-thread").click();
    for (let n = 0; n < 100 && creations.length === beforeCreation; n++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const seeded = creations.at(-1);
    await page.getByTestId("thread-" + seeded.threadId).waitFor();
    const seededDetail = await request("threads/" + seeded.threadId);
    record("project-default-model", seededDetail.thread.projectId === project.id &&
      seededDetail.thread.modelSelection.model === "isolated-override",
      "new thread reflects the selected project's stored model");
    await page.getByTestId("open-settings").click();
    const settingsSearch = page.getByTestId("settings-search-input").locator("input, textarea");
    await settingsSearch.fill("custom instructions");
    await page.getByTestId("settings-search-result-custom-instructions").waitFor();
    await settingsSearch.press("Enter");
    await page.getByTestId("settings-custom-instructions").waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="settings-custom-instructions"]'));
    record("settings-search-focus", await page.getByTestId("settings-scope-banner").isVisible(),
      "Enter jumps to the instructions editor and exposes the scope");
    await settingsSearch.fill("inherit model");
    await page.getByTestId("settings-search-result-project-default-model").click();
    await page.getByTestId("settings-inheritance-toggle-default-model").click();
    await page.getByTestId("settings-inheritance-panel-default-model").waitFor();
    const reset = page.getByTestId("settings-override-reset-" + project.id);
    await reset.click();
    await reset.waitFor({ state: "detached" });
    const cleared = (await request("projects")).find(p => p.id === project.id);
    record("project-reset-model", cleared.defaultModelSelection == null &&
      (await request("threads/" + seeded.threadId)).thread.modelSelection.model === "isolated-override",
      "reset removes the project override and preserves existing threads");
    await settingsSearch.fill("protocol version");
    await page.getByTestId("settings-search-result-server-diagnostics").click();
    await page.getByTestId("settings-target-server-diagnostics").waitFor();
    await page.getByTestId("settings-search-clear").click();
    record("settings-search-scope", await page.getByTestId("settings-nav-general").isVisible(),
      "model sources expand and clearing diagnostics search restores navigation");
    const panel = page.getByTestId("diagnostics-panel");
    await panel.getByTestId("diagnostics-refresh").click();
    await panel.getByTestId("diagnostics-action-notice").filter({ hasText: "provider status refreshed" }).waitFor();
    await panel.getByTestId("diagnostics-check-session").click();
    await panel.getByTestId("diagnostics-session-scopes").waitFor();
    record("diagnostics-session", (await panel.getByTestId("diagnostics-session-status").innerText()).includes("Active") &&
      (await panel.getByTestId("diagnostics-row-environment-id").innerText()).includes(sessions[0].environment.environmentId),
      "provider refresh and session verification target the paired host");

    // Keep the report in this isolated page and leave the system clipboard untouched.
    await page.evaluate(() => {
      // Direct the NSH Web clipboard bridge to its async write path.
      document.execCommand = () => false;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true, value: { writeText: async text => { window.copiedDiagnostics = text; } },
      });
    });
    await panel.getByTestId("diagnostics-copy").click();
    await page.waitForFunction(() => Boolean(window.copiedDiagnostics));
    const report = await page.evaluate(() => window.copiedDiagnostics);
    record("diagnostics-copy", report.includes("Session check") && report.includes(sessions[0].sessionId) &&
      sessions.every(s => !report.includes(s.accessToken) && !report.includes(encodeURIComponent(s.accessToken))),
      "report includes the current session and omits both temporary access tokens");
    await panel.getByTestId("diagnostics-clear-credential").click();
    await panel.getByTestId("diagnostics-clear-credential-cancel").click();
    await panel.getByTestId("diagnostics-clear-credential").waitFor();
    await page.reload();
    await page.getByTestId("thread-" + created.threadId).waitFor();
    record("diagnostics-cancel", await page.getByTestId("open-settings").isVisible(),
      "cancelling credential removal preserves the paired workspace after reload");

    const firstRow = page.getByTestId("thread-" + created.threadId);
    const secondRow = page.getByTestId("thread-" + seeded.threadId);
    const pairSelected = page.getByTestId("sidebar-bulk-count").filter({ hasText: "2 selected" });
    const settledMark = page.getByTestId("thread-settled-" + created.threadId);
    await firstRow.click({button: "right"});
    await page.getByTestId("sidebar-menu-thread-settle").click();
    await settledMark.waitFor({timeout: 5000});
    const settledThread = (await request("threads/" + created.threadId)).thread;
    await page.reload();
    await settledMark.waitFor({timeout: 10000});
    await page.getByTestId("sidebar-project-scope").click();
    const settledCount = await page.getByTestId("sidebar-scope-filter-count-settled").innerText();
    await page.getByTestId("sidebar-scope-filter-settled").click();
    await secondRow.waitFor({state: "detached", timeout: 5000});
    record("sidebar-settled-filter", Number(settledCount) > 0 && await settledMark.isVisible(),
      "Settled filter retains the settled thread and hides the active one");
    await page.getByTestId("sidebar-scope-filter-all").click();
    await page.keyboard.press("Escape");
    await secondRow.waitFor({timeout: 5000});
    await firstRow.click({button: "right"});
    await page.getByTestId("sidebar-menu-thread-unsettle").click();
    await settledMark.waitFor({state: "detached", timeout: 5000});
    const reopenedThread = (await request("threads/" + created.threadId)).thread;
    record("sidebar-settlement", settledThread.settledOverride === "settled" &&
      !!settledThread.settledAt && !settledThread.archivedAt && reopenedThread.settledOverride === "active" &&
      !reopenedThread.settledAt && !!reopenedThread.unsettledAt,
      "settlement survives reload and reopening restores active state");
    await firstRow.click({button: "right"});
    await page.getByTestId("sidebar-menu-thread-select").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("sidebar-menu-thread-select").waitFor({state:"detached"});
    await firstRow.click();
    await secondRow.click({ modifiers: ["ControlOrMeta"] });
    await pairSelected.waitFor();
    await firstRow.click({button: "right"});
    await page.getByTestId("sidebar-menu-bulk-delete").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("sidebar-menu-bulk-delete").waitFor({state:"detached"});
    record("sidebar-context", await pairSelected.isVisible(), "right click opens thread and selection menus and Escape preserves the selection");
    const beforeDelete = threadDeletes;
    await page.getByTestId("sidebar-bulk-delete").click();
    await page.getByTestId("delete-threads-cancel").click();
    await pairSelected.waitFor();
    record("sidebar-delete-cancel", beforeDelete === threadDeletes && await firstRow.isVisible() &&
      await secondRow.isVisible(), "modifier selection survives cancelled deletion without a delete command");
    await page.getByTestId("sidebar-bulk-clear").click();
    await secondRow.click({ modifiers: ["Shift"] });
    await pairSelected.waitFor();
    await page.getByTestId("sidebar-bulk-pin").click();
    for (const id of [created.threadId, seeded.threadId]) await page.getByTestId("thread-pinned-" + id).waitFor();
    record("sidebar-range-pin", (await request("threads/" + created.threadId)).thread.pinnedAt != null &&
      (await request("threads/" + seeded.threadId)).thread.pinnedAt != null,
      "Shift selects both rows and both pins persist on the isolated server");

    await firstRow.hover();
    const snooze = page.getByTestId("snooze-thread-" + created.threadId);
    await snooze.click();
    await page.getByTestId("snooze-open-custom").click();
    await page.getByTestId("snooze-mode-duration").click();
    const amount = page.getByTestId("snooze-amount-input").locator("input");
    await amount.fill("0");
    await page.getByTestId("snooze-confirm").click();
    await page.getByTestId("snooze-error").waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="snooze-amount-input"]'));
    await page.getByTestId("snooze-cancel").click();
    await page.waitForFunction(id => document.activeElement?.closest("[data-testid]")?.dataset.testid === id,
      "snooze-thread-" + created.threadId);
    record("snooze-validation", await firstRow.isVisible(), "zero duration focuses the field and cancel returns focus");
    await firstRow.hover();
    await snooze.click();
    await page.getByTestId("snooze-preset-after-60").click();
    await firstRow.waitFor({ state: "detached" });
    await page.getByTestId("sidebar-snoozed-header").click();
    const restore = page.locator('[data-testid^="unsnooze-thread-"]');
    await restore.waitFor();
    await page.reload();
    await restore.waitFor();
    record("snooze-reload", await firstRow.count() === 0 && await secondRow.isVisible(),
      "only the snoozed thread moves to the local shelf after reload");
    await restore.click();
    await firstRow.waitFor();
    await page.getByTestId("sidebar-snoozed-header").waitFor({ state: "detached" });
    record("snooze-restore", await firstRow.isVisible(), "unsnooze restores the pinned thread");
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByTestId("open-settings").click();
    await settingsSearch.fill("theme");
    await page.getByTestId("settings-search-result-theme").click();
    const themeTile = mode => page.getByTestId("settings-theme-tile-" + mode);
    const storedTheme = () => page.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.endsWith("cgear.theme"));
      return key ? JSON.parse(localStorage.getItem(key)) : "system";
    });
    await themeTile("dark").click();
    await page.locator(".nsh-scheme-dark").waitFor();
    const unchanged = await storedTheme() === "system";
    await page.getByTestId("settings-theme-revert").click();
    await page.locator(".nsh-scheme-dark").waitFor({ state: "detached" });
    record("theme-preview", unchanged && await storedTheme() === "system",
      "dark preview and revert leave device storage untouched");
    await themeTile("dark").click();
    await page.getByTestId("settings-theme-apply").click();
    await page.getByTestId("settings-theme-undo").waitFor();
    const persistedDark = await storedTheme() === "dark";
    await page.getByTestId("settings-theme-undo").click();
    await page.getByTestId("settings-theme-undo").waitFor({ state: "detached" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator(".nsh-dark").waitFor();
    record("theme-undo", persistedDark && await storedTheme() === "system",
      "undo restores Auto and the workspace follows dark system appearance");
    await themeTile("light").click();
    await page.getByTestId("settings-theme-apply").click();
    await page.getByTestId("settings-theme-undo").waitFor();
    await page.reload();
    await firstRow.waitFor();
    await page.locator(".nsh-scheme-light").waitFor();
    record("theme-reload", await storedTheme() === "light" && await page.locator(".nsh-dark").count() === 0,
      "explicit light appearance survives reload on a dark system");

    await page.getByTestId("open-settings").click();
    await settingsSearch.fill("keyboard shortcuts");
    await page.getByTestId("settings-search-result-keybindings-reference").click();
    const paletteKey = page.getByTestId("keybinding-pill-commandPalette.toggle");
    const recorder = page.getByTestId("keybinding-input-commandPalette.toggle");
    const waitForShortcutFocus = id => page.waitForFunction(
      expected => document.activeElement?.closest("[data-testid]")?.dataset.testid === expected, id,
    );
    await paletteKey.click();
    await waitForShortcutFocus("keybinding-input-commandPalette.toggle");
    await page.keyboard.press("Escape");
    await recorder.waitFor({ state: "detached" });
    await waitForShortcutFocus("keybinding-pill-commandPalette.toggle");
    record("shortcut-escape", await page.getByTestId("settings-close").isVisible(),
      "Escape cancels recording without closing settings");
    await paletteKey.click();
    await waitForShortcutFocus("keybinding-input-commandPalette.toggle");
    await page.keyboard.press("ControlOrMeta+Shift+p");
    await page.getByTestId("keybinding-reset-commandPalette.toggle").waitFor();
    await page.getByTestId("keybinding-pill-sidebar.toggle").click();
    await waitForShortcutFocus("keybinding-input-sidebar.toggle");
    await page.keyboard.press("ControlOrMeta+Shift+p");
    await page.getByTestId("keybinding-conflict-sidebar.toggle").waitFor();
    record("shortcut-conflict", await page.getByTestId("keybinding-conflict-commandPalette.toggle").isVisible(),
      "the same custom chord marks both conflicting commands");
    await page.getByTestId("keybinding-reset-sidebar.toggle").click();
    await page.getByTestId("keybinding-conflict-commandPalette.toggle").waitFor({ state: "detached" });
    await page.reload();
    await firstRow.waitFor();
    await page.keyboard.press("ControlOrMeta+Shift+p");
    await page.getByTestId("command-palette").waitFor();
    record("shortcut-reload", await page.getByTestId("command-palette-input").isVisible(),
      "custom shortcut opens the palette after reload");

    const paletteInput = page.getByTestId("command-palette-input").locator("input, textarea");
    await page.getByTestId("command-palette-action-change-theme").click();
    await page.getByTestId("command-palette-back").waitFor();
    await page.keyboard.press("Escape");
    await page.getByTestId("command-palette-back").waitFor({ state: "detached" });
    record("palette-back", await paletteInput.isVisible(), "Escape returns from theme choices to the palette");
    await paletteInput.fill("custom instructions");
    await page.getByTestId("command-palette-setting-custom-instructions").click();
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="settings-custom-instructions"]'));
    record("palette-settings-focus", await page.getByTestId("settings-custom-instructions").isVisible(),
      "palette focuses the requested settings editor");
    await settingsSearch.fill("git fetch");
    await page.getByTestId("settings-search-result-git-fetch-interval").click();
    const fetchSeconds = page.locator('input[data-testid="settings-fetch-seconds"], [data-testid="settings-fetch-seconds"] input');
    const secondsBefore = await fetchSeconds.inputValue();
    const saveInterval = async seconds => {
      const saved = page.waitForResponse(res => res.url().endsWith("/api/settings") && res.request().method() === "PUT");
      await fetchSeconds.fill(seconds);
      await fetchSeconds.press("Enter");
      const result = await saved;
      return result.ok() && (await result.json()).automaticGitFetchInterval === Number(seconds) * 1000;
    };
    const off = await saveInterval("0");
    const restored = await saveInterval("30");
    record("git-fetch-interval", secondsBefore === "30" && off && restored,
      "server stores off and 30 seconds in milliseconds");
    await settingsSearch.fill("notifications");
    await page.getByTestId("settings-search-result-notifications").click();
    const alerts = page.getByTestId("notification-in-app-toggle");
    const waitForAlerts = enabled => page.waitForFunction(expected => {
      const key = Object.keys(localStorage).find(k => k.endsWith("cgear.ui.threadNotifications"));
      if (!key) return false;
      const prefs = JSON.parse(localStorage.getItem(key));
      return prefs.inAppEnabled === expected && prefs.mode === "off";
    }, enabled);
    await alerts.click();
    await waitForAlerts(true);
    await page.getByTestId("settings-close").click();
    await page.getByTestId("settings-dialog").waitFor({ state: "detached" });
    await page.bringToFront();
    const alertThreadId = "thr_" + crypto.randomUUID();
    await request("rpc/dispatch", {
      ...command, type: "threadCreate", commandId: crypto.randomUUID(), projectId, threadId: alertThreadId,
      title: "Background approval", modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "approval-required", interactionMode: "default",
    });
    await page.getByTestId("thread-" + alertThreadId).waitFor();
    await request("rpc/dispatch", {
      ...command, type: "runSendMessage", commandId: crypto.randomUUID(), runId: crypto.randomUUID(),
      threadId: alertThreadId, text: "verify shared approval", queueIfRunning: false,
    });
    const toast = page.getByTestId("notification-toast-" + alertThreadId);
    await page.getByTestId("notification-toast-open-" + alertThreadId).click();
    await toast.waitFor({ state: "detached" });
    await page.getByTestId(/^approve-/).waitFor();
    record("notification-open", (await request("threads/" + alertThreadId)).thread.status === "waiting_approval",
      "opening a background banner reveals the request without approving it");
    await page.getByTestId("sidebar-toggle-notifications").click();
    await alerts.click();
    await waitForAlerts(false);
    record("notification-preferences", await alerts.isVisible(),
      "settings and sidebar share in-app alerts with desktop notifications and sound off");

    const priorInterrupts = interrupts;
    await page.keyboard.press("Escape");
    await page.getByTestId("notification-settings-popover").waitFor({state: "detached"});
    record("notification-escape", interrupts === priorInterrupts &&
      (await request("threads/" + alertThreadId)).thread.status === "waiting_approval",
      "Escape dismisses the bell menu without interrupting the active run");
    await page.getByTestId("open-settings").click();
    await settingsSearch.fill("add mcp server");
    await page.getByTestId("settings-search-result-mcp-add").click();
    const addMcp = page.getByTestId("settings-mcp-add");
    await addMcp.click();
    await page.getByTestId("settings-mcp-new-name-error").waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-testid="settings-mcp-new-name"]'));
    const nameField = page.getByTestId("settings-mcp-new-name").locator("input, textarea");
    await nameField.fill("Isolated form check");
    await page.getByTestId("settings-mcp-new-command").locator("input, textarea").fill("synthetic-mcp-no-executable");
    const saved = page.waitForResponse(r => r.url().endsWith("/api/mcp-servers") && r.request().method() === "POST");
    await addMcp.click();
    const config = await (await saved).json();
    const removeConfig = page.getByTestId("settings-mcp-delete-" + config.id);
    await removeConfig.waitFor();
    record("mcp-add", (await request("mcp-servers")).some(row => row.id === config.id && row.name === "Isolated form check"),
      "validation focuses the empty name and the isolated server retains the synthetic configuration");
    await removeConfig.click();
    await page.getByTestId("mcp-delete-cancel-" + config.id).click();
    await removeConfig.click();
    await page.getByTestId("mcp-delete-confirm-" + config.id).click();
    await removeConfig.waitFor({state: "detached"});
    record("mcp-confirm", !(await request("mcp-servers")).some(row => row.id === config.id),
      "cancel keeps the entry until explicit deletion");

    await page.getByTestId("settings-close").click();
    const initCheckout = (dir) => {
      fs.writeFileSync(path.join(dir, "README.md"), "committed\n");
      execFileSync("git", ["add", "README.md"], {cwd: dir});
      execFileSync("git", ["-c", "user.name=Verify", "-c", "user.email=verify@example.invalid",
        "commit", "-qm", "fixture"], {cwd: dir});
    };
    initCheckout(folder);
    const extra = fs.mkdtempSync(path.join(project.workspaceRoot, "omit-"));
    execFileSync("git", ["init", "-q"], {cwd: extra});
    initCheckout(extra);
    fs.writeFileSync(path.join(folder, "README.md"), "private edit\n");
    await page.getByTestId("project-" + project.id).click({button: "right"});
    await page.getByTestId("sidebar-menu-project-new-worktree").click();
    await page.getByTestId("worktree-repository-" + path.basename(extra)).click();
    const branchInput = page.getByTestId("worktree-new-branch").locator("input, textarea");
    await branchInput.fill("@{-1}");
    await page.getByTestId("worktree-branch-error").waitFor();
    await branchInput.fill("feature/verify-worktree");
    await page.getByTestId("worktree-base-create").click();
    await page.getByTestId("worktree-base-dialog").waitFor({state: "detached"});
    const taskCreation = creations.at(-1);
    const taskDetail = await request("threads/" + taskCreation.threadId);
    const binding = taskDetail.thread.workspace;
    record("task-folder-branch", binding.branch === "feature/verify-worktree" &&
      execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: path.join(binding.rootPath, path.basename(folder)), encoding: "utf8"
      }).trim() === binding.branch, "the selected checkout uses the requested new branch");
    record("task-folder", taskCreation.projectId === project.id && binding.repositories.length === 1 &&
      binding.repositories[0] === path.basename(folder) &&
      !fs.existsSync(path.join(binding.rootPath, path.basename(extra))) &&
      fs.readFileSync(path.join(binding.rootPath, path.basename(folder), "README.md"), "utf8") === "committed\n" &&
      fs.readFileSync(path.join(folder, "README.md"), "utf8") === "private edit\n",
      "a plain project isolates the chosen checkout only and leaves the dirty source intact");
    await page.getByTestId("header-thread-details").click();
    await page.getByTestId("thread-repositories").filter({hasText: path.basename(folder)}).waitFor();
    const inspectFolder = page.getByTestId("task-folder-inspect");
    const folderReport = page.getByTestId("task-folder-report");
    await inspectFolder.click();
    await folderReport.filter({hasText: "No blockers found in local checks"}).waitFor();
    const localPath = path.join(binding.rootPath, path.basename(folder), "README.md");
    fs.writeFileSync(localPath, "keep this change\n");
    await inspectFolder.click();
    await folderReport.filter({hasText: "Local changes or extra files"}).waitFor();
    record("task-folder-inspection", (await folderReport.innerText()).includes(path.basename(folder)) &&
      fs.readFileSync(localPath, "utf8") === "keep this change\n", "refresh reports the changed checkout and preserves its content");
    await page.keyboard.press("Escape");
    await page.getByTestId("header-open-handoff").click();
    await page.getByTestId("handoff-repositories-notice").waitFor();
    record("task-folder-handoff", await page.getByTestId("handoff-mode-workspace").isDisabled(),
      "thread details list the checkout and the single-bundle handoff is disabled");
  } finally {
    for (const [index, page] of pages.entries()) {
      await page.screenshot({ path: path.join(evidenceDir, "approval-end-" + index + ".png") });
    }
    await browser.close();
  }
}
