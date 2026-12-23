// Optional Chromium checks on the isolated server supplied by drive.mjs.
import { createRequire } from "node:module";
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

export async function checkComposer({ baseUrl, code, evidenceDir, record }) {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15000);
    await page.route("**/*", (route) =>
      route.request().url().startsWith(baseUrl + "/") ? route.continue() : route.abort());
    await page.goto(baseUrl);
    await page.getByPlaceholder("127.0.0.1").fill("127.0.0.1");
    await page.getByPlaceholder("7319").fill(new URL(baseUrl).port);
    await page.locator("input[type=password]").fill(code);
    await page.getByText("Pair and connect", { exact: true }).click();
    await page.getByText("Paired environments", { exact: true }).waitFor({ state: "hidden" });
    await page.getByLabel("New thread", { exact: true }).first().click();
    const input = page.getByPlaceholder(/^Ask anything/);
    const send = page.getByLabel("Send message", { exact: true });
    const draft = "audit unsent draft";
    await input.fill(draft);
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
