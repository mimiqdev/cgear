// Optional Chromium checks on the isolated server supplied by drive.mjs.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

async function inspectControl(locator) {
  return locator.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    const target = document.elementFromPoint(left + width / 2, top + height / 2);
    return {
      x: left, width,
      reachable: width > 0 && height > 0 && left >= 0 && top >= 0
        && left + width <= innerWidth && top + height <= innerHeight
        && element.contains(target) && !element.matches(':disabled, [aria-disabled="true"]'),
    };
  });
}

export async function checkComposer({ baseUrl, code, evidenceDir, record, handoff, claudeProject }) {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15000);
    await page.route("**/*", (route) =>
      route.request().url().startsWith(baseUrl + "/") ? route.continue() : route.abort());
    let sentMessages = 0;
    page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = JSON.parse(payload);
      if (frame.type === "dispatchCommand" && frame.command?.type === "runSendMessage") sentMessages++;
    }));
    await page.goto(baseUrl);
    await page.getByPlaceholder("127.0.0.1").fill("127.0.0.1");
    await page.getByPlaceholder("7319").fill(new URL(baseUrl).port);
    await page.locator("input[type=password]").fill(code);
    const exchange = handoff || claudeProject ? page.waitForResponse("**/api/pairing/exchange") : null;
    await page.getByText("Pair and connect", { exact: true }).click();
    await page.getByText("Paired environments", { exact: true }).waitFor({ state: "hidden" });
    if (exchange) {
      const { accessToken } = await (await exchange).json();
      try {
        await checkProviderOrHandoff(page, baseUrl, accessToken, evidenceDir, record, claudeProject);
      } finally {
        await page.screenshot({ path: path.join(evidenceDir, claudeProject ? "claude-end.png" : "handoff-end.png") });
      }
      return;
    }
    await page.getByLabel("New thread", { exact: true }).first().click();
    const input = page.getByPlaceholder(/^Ask anything/);
    const send = page.getByLabel("Send message (Enter)", { exact: true });
    const draft = "audit unsent draft";
    await input.fill(draft);
    const catalogUrl = baseUrl + "/api/providers";
    const loaded = page.waitForResponse(r => r.url() === catalogUrl && r.ok());
    await page.getByTestId("model-picker-trigger").click();
    await loaded;
    await page.route(catalogUrl, route => route.fulfill({
      status: 503, json: { code: "unavailable", message: "Catalog offline", retryable: true },
    }), { times: 1 });
    await page.getByTestId("model-picker-refresh").click();
    await page.getByTestId("model-picker-error").waitFor();
    const catalogRetry = page.waitForResponse(r => r.url() === catalogUrl && r.ok());
    await page.getByTestId("model-picker-retry").click();
    await catalogRetry;
    await page.getByTestId("model-picker-error").waitFor({ state: "hidden" });
    await page.getByTestId("model-picker-loading").waitFor({ state: "hidden" });
    await page.screenshot({ path: path.join(evidenceDir, "model-picker-recovered.png") });
    await page.getByTestId("model-picker-close").click();
    record("model-picker-retry", await input.inputValue() === draft, "503, retry and draft preservation");
    const picker = page.getByTestId("model-picker-trigger");
    const closed = () => page.getByTestId("model-picker-close").waitFor({ state: "detached" });
    await closed();
    async function chooseModel(name) {
      await picker.click();
      await page.getByTestId("model-picker-dialog").getByText(name, { exact: true }).first().click();
      await picker.filter({ hasText: name }).waitFor();
      await closed();
    }
    async function chooseThinking(level) {
      await picker.click();
      await page.getByTestId("model-picker-option-thinking-" + level).click();
      await page.getByTestId("model-picker-close").click();
      await picker.filter({ hasText: new RegExp(level, "i") }).waitFor();
      await closed();
    }
    await chooseModel("Verify Alpha");
    await chooseThinking("high");
    await chooseModel("Verify Beta");
    await chooseThinking("low");
    await page.reload();
    await picker.filter({ hasText: /Verify Beta.*low/i }).waitFor();
    await chooseModel("Verify Alpha");
    await picker.filter({ hasText: /high/i }).waitFor();
    record("model-options-reload", await input.inputValue() === draft && sentMessages === 0,
      "Alpha high and Beta low survive model switching and reload without sending");
    async function shortcutChangesDraftTo(expected) {
      await input.press("ControlOrMeta+s");
      try {
        await page.waitForFunction(({ editor, expected }) => editor.value === expected,
          { editor: await input.elementHandle(), expected }, { timeout: 2000 });
        return true;
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
        return false;
      }
    }
    const stashed = await shortcutChangesDraftTo("");
    record("composer-first-stash", stashed, "Mod+S clears the first draft");
    if (stashed) {
      record("composer-restore", await shortcutChangesDraftTo(draft), "single entry restored");
    }
    if (await input.inputValue() !== draft) {
      record("composer-content", false, "shortcut changed the draft unexpectedly");
      await input.fill(draft);
    }

    if (stashed) {
      const first = await shortcutChangesDraftTo("");
      await input.fill("second draft");
      const second = await shortcutChangesDraftTo("");
      await input.press("ControlOrMeta+s");
      await page.getByLabel("Restore stashed draft: second draft", { exact: true }).click();
      await page.getByLabel("Restore stashed draft: " + draft, { exact: true }).click();
      await page.waitForFunction(expected => document.querySelector("textarea")?.value === expected,
        "second draft\n\n" + draft);
      record("composer-restore-multiple", first && second, "selected drafts append without overwriting");
      await input.fill(draft);
    }

    let dispatches = 0;
    await page.route("**/api/rpc/dispatch", route => {
      dispatches++;
      return route.abort();
    });
    // Chromium drives native composition events without a system input method.
    const cdp = await page.context().newCDPSession(page);
    await input.fill("");
    await input.focus();
    await cdp.send("Input.imeSetComposition", { text: "zhong", selectionStart: 5, selectionEnd: 5 });
    await input.evaluate(element => element.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true, key: "Enter", code: "Enter", cancelable: true,
    })));
    await cdp.send("Input.insertText", { text: "中" });
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "中", null, { timeout: 3000 });
    await page.waitForFunction(() => Object.values(localStorage).some(value => value.includes("中")),
      null, { timeout: 3000 });
    await cdp.detach();
    await page.reload();
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "中", null, { timeout: 5000 });
    record("composer-ime-reload", sentMessages === 0 && dispatches === 0 && await input.inputValue() === "中",
      "composition Enter ignored and committed draft restored after reload");
    await input.fill(draft);
    // Fail the first document upload only. The image and retry use real storage.
    let failDocument = true;
    await page.route("**/api/attachments", route => {
      if (failDocument && route.request().postDataJSON().name === "notes.csv") {
        failDocument = false;
        return route.fulfill({ status: 500, json: { code: "internal", message: "disk full" } });
      }
      return route.continue();
    });
    await page.getByTestId("composer-attach").click();
    const choosing = page.waitForEvent("filechooser");
    await page.getByTestId("composer-pick-files").click();
    const uploaded = () => page.waitForResponse(r => r.url() === baseUrl + "/api/attachments" && r.ok());
    const imageUpload = uploaded();
    const pixel = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const csv = Buffer.from("name,value\na,1\n");
    await (await choosing).setFiles([
      { name: "notes.csv", mimeType: "text/csv", buffer: csv },
      { name: "pixel.png", mimeType: "image/png", buffer: pixel },
    ]);
    const image = await (await imageUpload).json();
    await page.getByLabel("Close attach panel").click();
    await page.getByTestId("composer-upload-error").waitFor();
    await send.click();
    await page.getByText(/Retry or remove it before sending/).first().waitFor();
    record("document-blocked", image.name === "pixel.png" && await input.inputValue() === draft
      && dispatches === 0, "failed document keeps draft and mixed selection");
    const retry = uploaded();
    await page.getByLabel("Retry upload for notes.csv").click();
    const response = await retry;
    const file = await response.json();
    await page.getByTestId("composer-upload-error").waitFor({ state: "hidden" });
    const download = await page.request.get(baseUrl + "/api/attachments/" + encodeURIComponent(file.id), {
      headers: { authorization: (await response.request().allHeaders()).authorization },
    });
    record("document-retry", file.name === "notes.csv" && !file.dataBase64 && download.ok()
      && download.headers()["content-type"] === "text/csv" && (await download.body()).equals(csv),
      "retried CSV reads back with matching bytes and MIME");
    const mixedSaved = await shortcutChangesDraftTo("");
    await page.getByTestId("composer-attachments").waitFor({ state: "hidden" });
    await page.reload();
    await page.getByTestId("composer-stash-draft").click();
    await page.getByTestId("composer-stashed-draft-0").waitFor();
    await page.screenshot({ path: path.join(evidenceDir, "mixed-stash.png") });
    const checked = page.waitForResponse(r => r.request().method() === "HEAD"
      && r.url() === baseUrl + "/api/attachments/" + encodeURIComponent(file.id));
    await page.getByTestId("composer-stashed-draft-0").click();
    const metadata = await checked;
    await page.getByLabel("Remove notes.csv").waitFor();
    await page.getByLabel("Remove pixel.png").waitFor();
    record("mixed-stash-reload", mixedSaved && metadata.ok()
      && metadata.headers()["content-length"] === String(csv.length)
      && metadata.headers()["cache-control"] === "no-store"
      && await input.inputValue() === draft && await input.evaluate(el => el === document.activeElement)
      && dispatches === 0 && sentMessages === 0, "CSV, image, prompt and focus restored after reload");
    for (const name of ["notes.csv", "pixel.png"]) await page.getByLabel("Remove " + name).click();
    await page.getByTestId("composer-attachments").waitFor({ state: "hidden" });
    await page.route("**/api/attachments", route => route.fulfill({
      status: 500, json: { code: "internal", message: "Image test failure" },
    }), { times: 1 });
    await page.getByTestId("composer-attach").click();
    const pick = page.waitForEvent("filechooser");
    await page.getByTestId("composer-pick-files").click();
    await (await pick).setFiles({ name: "retry.png", mimeType: "image/png", buffer: pixel });
    await page.getByLabel("Close attach panel").click();
    await page.getByTestId("composer-upload-error").waitFor();
    await send.click();
    const opener = page.getByLabel("Preview retry.png");
    await opener.focus();
    await page.keyboard.press("Enter");
    const zoom = page.getByTestId("image-preview-zoom-level");
    await page.getByTestId("image-preview-zoom-in").click();
    await zoom.filter({ hasText: "150%" }).waitFor();
    await page.getByTestId("image-preview-zoom-reset").click();
    await zoom.filter({ hasText: "100%" }).waitFor();
    const viewport = await page.getByTestId("image-preview-scroll").boundingBox();
    await page.mouse.move(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await page.keyboard.down("Control");
    try {
      await page.mouse.wheel(0, -100);
    } finally {
      await page.keyboard.up("Control");
    }
    await zoom.filter({ hasText: "125%" }).waitFor({ timeout: 3000 });
    await page.getByTestId("image-preview-zoom-reset").click();
    await zoom.filter({ hasText: "100%" }).waitFor();
    record("image-wheel", await page.getByTestId("image-preview-zoom-reset").isDisabled(),
      "Ctrl+wheel updates the percentage and reset restores 100%");
    await page.keyboard.press("Escape");
    await page.waitForFunction(el => document.activeElement === el, await opener.elementHandle());
    record("image-preview", await input.inputValue() === draft && dispatches === 0 && sentMessages === 0,
      "failed image remains previewable and focus returns to its opener without sending");
    const retried = uploaded();
    await page.getByLabel("Retry upload for retry.png").click();
    await page.getByTestId("composer-upload-error").waitFor({ state: "hidden" });
    record("image-retry", (await (await retried).json()).name === "retry.png", "image retry succeeded");
    await page.getByLabel("Remove retry.png").click();
    for (const [prefix, key, expected] of [
      ["/g", "Enter", "/goal "],
      ["/", "Tab", "/compact "],
      ["/g", "Escape", "/g"],
    ]) {
      await input.fill(prefix);
      const goal = page.getByTestId("composer-command-goal");
      await goal.waitFor();
      if (key === "Tab") await input.press("ArrowDown");
      await input.press(key);
      await goal.waitFor({ state: "hidden" });
      record("composer-slash-" + key, await input.inputValue() === expected
        && await input.evaluate(el => el === document.activeElement)
        && sentMessages === 0 && dispatches === 0, key + " keeps focus without sending");
    }
    const dismiss = page.getByLabel("Dismiss mention suggestions");
    for (const [key, accept, expected] of [
      ["ArrowUp", "Tab", "@probe7.txt "],
      ["ArrowDown", "Enter", "@probe1.txt "],
      ["ArrowDown", "Escape", "@probe"],
    ]) {
      await input.fill("@probe");
      await page.getByTestId("composer-mention-list").getByRole("button", { name: "probe7.txt" }).waitFor();
      await input.press(key);
      await page.waitForTimeout(100);
      await page.screenshot({ path: path.join(evidenceDir, "mention-" + accept + ".png") });
      await input.press(accept);
      await page.waitForTimeout(200);
      const value = await input.inputValue();
      record("mention-" + accept, value === expected && !(await dismiss.isVisible())
        && await input.evaluate(el => document.activeElement === el) && dispatches === 0,
        JSON.stringify({ value, dispatches }));
      await input.fill(draft);
    }
    // Do not click or scroll controls into view. A bounding box alone misses occlusion.
    for (const [index, width] of [1440, 1024, 768, 390, 1024, 1440].entries()) {
      await page.setViewportSize({ width, height: 820 });
      await page.waitForTimeout(500); // allow panel animations to finish before the screenshot
      const editor = await inspectControl(input);
      const button = await inspectControl(send);
      const unchanged = await input.inputValue() === draft;
      const name = `composer-${index}-${width}`;
      await page.screenshot({ path: path.join(evidenceDir, name + ".png") });
      record(name, unchanged && editor.reachable && button.reachable,
        JSON.stringify({ editor, button, unchanged }));
    }
  } finally {
    await browser.close();
  }
}

// Seed isolated threads through the API and exercise decisions in Chromium.
async function checkProviderOrHandoff(page, baseUrl, token, evidenceDir, record, claudeProject) {
  async function request(endpoint, payload, extraHeaders = {}) {
    const response = await fetch(baseUrl + endpoint, {
      method: payload ? "POST" : "GET",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extraHeaders },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) throw new Error(endpoint + " failed with HTTP " + response.status);
    return response.json();
  }
  const [{ id: projectId }] = await request("/api/projects");
  const { environmentId } = await request("/api/environment");
  if (claudeProject) {
    const provider = (await request("/api/providers")).find(row => row.instanceId === "claude");
    const sonnet = provider?.models.find(model => model.id === "sonnet");
    const effort = sonnet?.options?.find(option => option.id === "effort");
    record("claude-probe", provider?.status.type === "ready" && provider.driver === "claudeAgent" &&
      sonnet?.label && sonnet.description && effort?.values.includes("high") &&
      !/"(email|account|tokenSource|apiKeySource|subscriptionType)":/.test(JSON.stringify(provider)),
      `CLI catalog with ${provider?.models.length} models, Sonnet effort: ${effort?.values.join(", ")}`);
    const docsId = "thr_" + crypto.randomUUID();
    await request("/api/rpc/dispatch", {
      type: "threadCreate", threadId: docsId, projectId, commandId: crypto.randomUUID(),
      title: "Claude attachments", modelSelection: { instanceId: "claude", model: "sonnet" },
      runtimeMode: "approval-required", interactionMode: "default", createdBy: "user", creationSource: "client",
    });
    const attachments = await Promise.all([
      ["sample.pdf", "application/pdf", Buffer.from("%PDF-1.4\n<</Type/Catalog>><</Type/Pages/Count 1/Kids [2 0 R]>><</Type/Page>>\n%%EOF")],
      ["pixel.png", "image/png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")],
      ["note.txt", "text/plain", Buffer.from("C-Gear document evidence")],
    ].map(([name, mimeType, bytes]) => request("/api/attachments", {
      name, mimeType, dataBase64: bytes.toString("base64"),
    })));
    await page.getByTestId("thread-" + docsId).click();
    const sent = await request("/api/rpc/dispatch", {
      type: "runSendMessage", threadId: docsId, commandId: crypto.randomUUID(), runId: crypto.randomUUID(),
      createdBy: "user", creationSource: "client", text: "document-probe", queueIfRunning: false, attachments,
    });
    await page.getByText("Documents!", { exact: true }).first().waitFor({ timeout: 8000 });
    record("claude-attachments", sent.status === "accepted" && attachments.every(a => !a.dataBase64),
      "uploaded PDF and PNG reached model alongside a readable stored text reference");
    for (const action of ["deny", "approve", "catalog"]) {
      const threadId = "thr_" + crypto.randomUUID();
      const catalog = action === "catalog";
      const expected = catalog ? "Catalog!" : "Echo!";
      await request("/api/rpc/dispatch", {
        type: "threadCreate", threadId, projectId, commandId: crypto.randomUUID(),
        title: "Claude " + action, modelSelection: { instanceId: "claude", model: "sonnet" },
        runtimeMode: "approval-required", interactionMode: "default", createdBy: "user", creationSource: "client",
      });
      await page.getByTestId("thread-" + threadId).click();
      await page.getByPlaceholder(/^Ask anything/).fill(catalog ? "mcp-probe" : "Write fixture");
      await page.getByLabel("Send message (Enter)", { exact: true }).click();
      const button = page.getByTestId(new RegExp("^" + (catalog ? "approve" : action) + "-"));
      await button.waitFor();
      const file = path.join(claudeProject, "fixture.txt");
      if (!catalog) record("claude-" + action + "-pending", !fs.existsSync(file), "write held for user decision");
      await page.screenshot({ path: path.join(evidenceDir, "claude-" + action + ".png") });
      await button.click();
      if (catalog) {
        await page.getByText(/mcp__cgear__delegate_task/).first().waitFor({ timeout: 8000 });
        await button.click({ timeout: 8000 });
      }
      await page.getByText(expected, { exact: true }).first().waitFor({timeout: 8000});
      // A streamed text delta can render before the run settles.
      const deadline = Date.now() + 15000;
      let state;
      do {
        state = await request("/api/threads/" + threadId);
        if (state.runs.length === (catalog ? 2 : 1) && state.runs.every(run => run.status === "completed")) break;
        if (Date.now() >= deadline) {
          const statuses = [state.runs.map(r => r.status), state.delegatedTasks.map(t => t.status)];
          throw new Error("Claude " + action + " did not complete " + JSON.stringify(statuses));
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (true);
      const replies = state.items.filter(item => item.type === "assistant_message");
      if (catalog) {
        await page.getByText("Received!", { exact: true }).first().waitFor({ timeout: 8000 });
        const [task] = state.delegatedTasks;
        const notices = state.items.filter(item => item.notification?.kind === "delegated_task");
        const bubbles = page.getByTestId(/^timeline-user-message-/);
        record("claude-human-bubbles", await bubbles.count() === 1 &&
          (await bubbles.first().innerText()).includes("mcp-probe"), "only the original prompt is a user bubble");
        record("claude-delegation", state.delegatedTasks.length === 1 && task.status === "completed" &&
          task.modelSelection.instanceId === "pi" && task.completionDelivery?.state === "delivered" &&
          notices.length === 1 && notices[0].notification.taskIds.includes(task.taskId) &&
          notices[0].senderThreadId === task.childThreadId && notices[0].runId === task.completionDelivery.runId &&
          replies[1]?.text === "Received!", "one Pi result delivered to resumed Claude session");
        const tools = state.items.filter(item => item.type === "tool_call" &&
          item.toolName === "mcp__cgear__orchestrator_capabilities");
        record("claude-mcp-result", tools.length === 1 && tools[0].status === "completed" &&
          JSON.stringify(tools[0].output ?? "").includes("claudeAgent"), "one completed catalog tool with Claude driver");
      }
      record("claude-" + action, replies.length === (catalog ? 2 : 1) && replies[0].text === expected &&
        !state.pendingRequests.length && (action !== "deny" ? fs.readFileSync(file, "utf8") === "fixture" : !fs.existsSync(file)),
        `real CLI, synthetic SSE, replies=${replies.length}, pending=${state.pendingRequests.length}, file=${fs.existsSync(file)}`);
    }
    return;
  }
  const templateId = "thr_" + crypto.randomUUID();
  await request("/api/rpc/dispatch", {
    type: "threadCreate", threadId: templateId, projectId, commandId: crypto.randomUUID(),
    title: "Template", modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "approval-required", interactionMode: "default", createdBy: "user", creationSource: "client",
  });
  const origin = { environmentId, projectId, threadId: templateId };
  const start = await request("/api/rpc/dispatch", {
    type: "runSendMessage", threadId: templateId, commandId: crypto.randomUUID(),
    runId: crypto.randomUUID(), createdBy: "user", creationSource: "client",
    text: "B41 source " + JSON.stringify(origin), queueIfRunning: false, attachments: [],
  });
  record("import-source", start.status === "accepted", "isolated Pi fixture starts a local MCP import");
  const imported = page.getByTestId(/^thread-thread:import:/);
  await imported.waitFor();
  // Let the sidebar’s 500 ms automatic reorder guard expire after both runs settle.
  await page.waitForTimeout(600);
  await imported.click();
  await page.getByTestId("timeline-import-divider").waitFor();
  await page.getByText("History delivered once", { exact: true }).first().waitFor();
  record("import-divider", !(await page.getByText("B41 continuation", { exact: true }).count()),
    "provider received the original Q&A and the continuation stays out of human bubbles");
  await page.screenshot({ path: path.join(evidenceDir, "import-divider.png") });
  await page.getByTestId("timeline-import-open").click();
  await page.getByTestId("timeline-import-divider").waitFor({ state: "hidden" });
  await page.getByText("B41 source " + JSON.stringify(origin), { exact: true }).first().waitFor();
  record("import-origin", true, "returned to the source conversation");

  const { thread } = await request("/api/threads/" + templateId);
  const threadId = "thr_" + crypto.randomUUID();
  const handoffId = "ho_" + crypto.randomUUID();
  const now = new Date().toISOString();
  await request("/api/peer/handoff/receive", {
    handoffId, targetProjectId: projectId, portableContext: "", transcriptItems: [],
    thread: { ...thread, id: threadId, title: "Incoming review", handoff: {
      id: handoffId, threadId, mode: "conversation-only", status: "released",
      sourceEnvironmentId: "env_fixture", targetEnvironmentId: environmentId,
      targetProjectId: projectId, createdAt: now, updatedAt: now,
    } },
  }, { "x-cgear-mode-limit": "approval-required" });
  const endpoint = "/api/threads/" + threadId;
  const before = (await request(endpoint)).thread;
  record("handoff-limited", before.linkOrigin?.fenced === true, "incoming thread is restricted");
  await page.getByTestId("thread-" + threadId).click();
  await page.getByTestId("header-adopt-open").click();
  await page.getByTestId("header-adopt-cancel").click();
  const cancelled = (await request(endpoint)).thread;
  record("handoff-cancel", cancelled.linkOrigin?.fenced === true, "cancel keeps restrictions");
  await page.getByTestId("header-open-handoff").click();
  await page.getByTestId("handoff-dialog").waitFor();
  await page.getByTestId("handoff-adopt-open").waitFor();
  await page.waitForTimeout(400); // wait for the dialog fade before capturing evidence
  record("handoff-blocked", !(await page.getByTestId("handoff-start").isVisible()), "re-handoff hidden before adoption");
  await page.screenshot({ path: path.join(evidenceDir, "handoff-limited.png") });
  await page.getByTestId("handoff-adopt-open").click();
  const response = page.waitForResponse(baseUrl + endpoint + "/handoff/adopt");
  await page.getByTestId("handoff-adopt-confirm").click();
  const ok = (await response).ok();
  await page.getByTestId("handoff-adopt-open").waitFor({ state: "hidden" });
  await page.getByTestId("handoff-refresh-links").waitFor();
  await page.getByTestId("header-fenced-banner").waitFor({ state: "hidden" });
  const after = (await request(endpoint)).thread;
  record("handoff-adopt", ok && after.linkOrigin?.fenced === false
    && after.linkOrigin.linkId === before.linkOrigin.linkId
    && after.runtimeMode === before.runtimeMode, "origin preserved and runtime permission unchanged");
  const { createServer } = await import("node:http");
  const environment = { ...await request("/api/environment"), environmentId: "env_loopback_retry", name: "Retry peer" };
  const [project] = await request("/api/projects");
  const attempts = [];
  let confirm = false;
  const peer = createServer(async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === "/api/environment") return reply(200, environment);
    if (req.url === "/api/pairing/exchange") return reply(200, {
      environment, sessionId: "session_fixture", accessToken: "fixture-only", scopes: [],
      expiresAt: "2099-01-01T00:00:00Z", maxRuntimeMode: "approval-required",
    });
    if (req.url === "/api/projects") return reply(200, [{ ...project, id: "dest" }]);
    if (req.url !== "/api/peer/handoff/receive") return reply(404, {});
    const data = JSON.parse(text);
    attempts.push(data.handoffId);
    if (!confirm) return reply(503, { message: "Delivery unknown" });
    return reply(200, { ...data.thread.handoff, status: "adopted" });
  });
  await new Promise(resolve => peer.listen(0, "127.0.0.1", resolve));
  try {
    const link = await request("/api/peer-links/pair", {
      host: "127.0.0.1", port: peer.address().port, code: "fixture-only",
    });
    await page.getByTestId("handoff-refresh-links").click();
    await page.getByTestId("handoff-link-" + link.id).click();
    await page.locator('input[data-testid="handoff-target-project"], [data-testid="handoff-target-project"] input').fill("dest");
    await page.getByTestId("handoff-preview-btn").click();
    await page.getByTestId("handoff-start").click();
    await page.getByTestId("handoff-unknown-result").waitFor();
    const pending = (await request(endpoint)).thread.handoff;
    record("handoff-uncertain", pending.status === "released" && !!pending.error &&
      !(await page.getByTestId("handoff-cancel").isVisible()), "503 leaves source read-only with retry available");
    await page.screenshot({ path: path.join(evidenceDir, "handoff-unknown.png") });
    const autoRetry = process.env.CGEAR_VERIFY_HANDOFF_AUTO === "1";
    confirm = true;
    if (!autoRetry) await page.getByTestId("handoff-retry").click();
    await page.getByTestId("handoff-unknown-result").waitFor({
      state: "hidden", timeout: autoRetry ? 40000 : 15000,
    });
    const settled = (await request(endpoint)).thread.handoff;
    record(autoRetry ? "handoff-auto-retry" : "handoff-retry", attempts.length >= 2 && attempts.every(id => id === pending.id) &&
      settled.id === pending.id && settled.status === "released" && !settled.error &&
      !(await page.getByTestId("handoff-retry").isVisible()), "original handoff confirmed, retry removed");
  } finally {
    peer.closeAllConnections();
    peer.close();
  }

}
