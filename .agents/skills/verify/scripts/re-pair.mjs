import { createRequire } from "node:module";

import http from "node:http";
import net from "node:net";
import { once } from "node:events";

// Second loopback address for the same isolated server. Only the original
// Web origin is allowed to call the test proxy. Forward WebSockets unchanged.
function secondAddress(baseUrl) {
  const server = http.createServer((req, res) => {
    const cors = {
      "access-control-allow-origin": baseUrl,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, authorization",
    };
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    const upstream = http.request(baseUrl + req.url, {
      headers: req.headers, method: req.method,
    }, response => {
      res.writeHead(response.statusCode, { ...response.headers, ...cors });
      response.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    const remote = net.connect(Number(new URL(baseUrl).port), "127.0.0.1");
    socket.on("error", () => remote.destroy());
    remote.on("error", () => socket.destroy());
    socket.on("close", () => remote.destroy());
    remote.write("GET " + req.url + " HTTP/1.1\r\n");
    for (const [name, value] of Object.entries(req.headers)) remote.write(name + ": " + value + "\r\n");
    remote.write("\r\n");
    remote.write(head);
    socket.pipe(remote).pipe(socket);
  });
  return server.listen(0, "127.0.0.1");
}

export async function checkRePair({ baseUrl, code, mintCode, record }) {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const proxy = secondAddress(baseUrl);
  try {
    await once(proxy, "listening");
    const next = "http://127.0.0.1:" + proxy.address().port;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);

    await page.route("**/*", route =>
      [baseUrl, next].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    const open = () => page.getByLabel("Pair server", { exact: true }).first().click();
    const saved = page.getByText("1 saved", { exact: true });
    const pair = async (url, invite) => {
      await page.getByPlaceholder("127.0.0.1").fill(new URL(url).hostname);
      await page.getByPlaceholder("7319").fill(new URL(url).port);
      await page.locator("input[type=password]").fill(invite);
      const exchange = page.waitForResponse("**/api/pairing/exchange");
      await page.getByText("Pair and connect", { exact: true }).click();
      const response = await exchange;
      if (response.request().headers().authorization) throw new Error("Unexpected authorization");
      if (!response.ok()) return null;
      await page.getByPlaceholder("127.0.0.1").waitFor({ state: "detached" });
      return response.json();
    };
    await page.goto(baseUrl);
    await page.getByText(/Pairing credentials are saved in plain text/).first().waitFor();
    const first = await pair(baseUrl, code);
    await page.getByLabel("New thread", { exact: true }).first().click();
    const draft = page.getByPlaceholder(/^Ask anything/);
    await draft.fill("keep through re-pair");
    await open();
    const rejected = await pair(next, code);
    await saved.waitFor();
    await page.getByText(baseUrl, { exact: true }).first().waitFor();
    record("re-pair-rejected", rejected === null, "used invite leaves original address");
    const second = await pair(next, mintCode());
    record("re-pair-session", first.environment.environmentId === second.environment.environmentId
      && first.sessionId !== second.sessionId, "same environment, new session");
    record("re-pair-draft", await draft.inputValue() === "keep through re-pair", "draft preserved");
    const reopened = page.waitForEvent("websocket");
    const connected = page.waitForResponse(res => res.url() === next + "/api/providers" && res.ok());
    await page.reload();
    await connected;
    await page.getByLabel("New thread", { exact: true }).first().waitFor();
    await open();
    await saved.waitFor();
    await page.getByText(next, { exact: true }).first().waitFor();
    record("re-pair-reload", true, "one saved environment with new port");

    const socket = await reopened;
    const events = [];
    for (const event of ["framesent", "framereceived"]) {
      socket.on(event, ({ payload }) => {
        const frame = JSON.parse(String(payload));
        if (["ping", "pong", "subscribeShell"].includes(frame.type)) events.push(frame);
      });
    }
    await page.context().setOffline(true);
    await page.waitForFunction(() => !navigator.onLine);
    await page.context().setOffline(false);
    const deadline = Date.now() + 6000;
    while (!events.some(frame => frame.type === "subscribeShell") && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const ping = events.find(frame => frame.type === "ping");
    const pong = events.find(frame => frame.type === "pong");
    const subscription = events.find(frame => frame.type === "subscribeShell");
    record("network-recovery", ping && pong && pong.ts === ping.ts && subscription?.afterSeq > 0,
      events.map(frame => frame.type).join(", "));
  } finally {
    await browser.close();
    proxy.close();
  }
}

export async function checkRoutes({ baseUrl, code, record }) {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const proxy = secondAddress(baseUrl);
  try {
    await once(proxy, "listening");
    const next = "http://127.0.0.1:" + proxy.address().port;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(14000);
    await page.route("**/*", route =>
      [baseUrl, next].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
    const button = text => page.getByText(text, { exact: true }).first().click();
    const showRoutes = async () => {
      await page.keyboard.press("Control+,");
      await button("Paired Servers");
      await page.getByText("In use", { exact: true }).waitFor();
    };
    await page.goto(baseUrl);
    await button("Manual IP");
    await page.getByPlaceholder("7319").fill(new URL(baseUrl).port);
    await page.getByPlaceholder("One-time pairing code from the server").fill(code);
    const exchange = page.waitForResponse("**/api/pairing/exchange");
    await button("Pair & connect");
    record("pair", (await exchange).ok(), "isolated loopback server");
    await page.getByText("Pair & connect", { exact: true }).waitFor({ state: "hidden" });
    await showRoutes();
    await button("Add route");
    await page.getByPlaceholder("https://server.example.com").fill(next);
    await button("Save route");
    await page.getByLabel("Move up " + next, { exact: true }).click();
    await page.waitForFunction(url =>
      document.querySelector('[aria-label="Move up ' + url + '"]')?.matches(':disabled, [aria-disabled=true]'), next);

    async function verifyReload(name, expected) {
      const opened = page.waitForEvent("websocket");
      await page.reload();
      const socket = await opened;
      await showRoutes();
      record(name, new URL(socket.url()).port === new URL(expected).port, "one route in use");
    }
    await verifyReload("preferred", next);
    await page.route(next + "/**", route => route.abort());
    await verifyReload("fallback", baseUrl);
  } finally {
    await browser.close();
    proxy.close();
  }
}
