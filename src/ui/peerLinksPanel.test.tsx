import { expect, open, test } from "nsh/test";

const openPanel = () => open("./peerLinksPanel.fixture.tsx", {
  platform: "linux", width: 850, height: 950,
});

test("Peer Links loads the default target and pairs only the selected interface", async () => {
  const app = await openPanel();
  try {
    await app.waitFor("text:Auto (try all advertised)");
    expect(app.texts("id:peer-target-server")).toContain("Laptop");
    await app.press("id:peer-target-address");
    await app.press("text:LAN · http://192.168.1.9:7319");
    await app.press("id:peer-pair-submit");
    await app.waitUntil(() => !!app.texts("id:pair-request")[0]);
    const request = JSON.parse(app.texts("id:pair-request")[0]!);
    expect(request).toMatchObject({
      host: "192.168.1.9", port: 7319, useTls: false, expectedEnvironmentId: "Laptop",
    });
    expect(request.alternateUrls).toBeUndefined();
  } finally {
    app.dispose();
  }
});

test("Peer Links ignores superseded discovery and blocks loopback-only pairing until Manual entry", async () => {
  const app = await openPanel();
  try {
    await app.waitFor("text:Auto (try all advertised)");
    await app.press("id:peer-target-server");
    await app.press("text:Slow");
    await app.waitFor("text:Loading addresses…");
    expect(app.enabled("id:peer-pair-submit")).toBe(false);
    await app.press("id:peer-target-server");
    await app.press("text:Loopback");
    await app.waitFor("id:peer-target-loopback");
    await app.press("text:Finish slow request");
    expect(app.shows("id:peer-target-loopback")).toBe(true);
    expect(app.enabled("id:peer-pair-submit")).toBe(false);
    await app.press("id:peer-manual-toggle");
    expect(app.shows("id:peer-target-address")).toBe(false);
    expect(app.enabled("id:peer-pair-submit")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("Peer Links resets the chosen address when switching targets and sends ranked Auto alternatives", async () => {
  const app = await openPanel();
  try {
    await app.waitFor("text:Auto (try all advertised)");
    await app.press("id:peer-target-address");
    await app.press("text:LAN · http://192.168.1.9:7319");
    await app.press("id:peer-target-server");
    await app.press("text:Loopback");
    await app.waitFor("id:peer-target-loopback");
    await app.press("id:peer-target-server");
    await app.press("text:Laptop");
    await app.waitFor("text:Auto (try all advertised)");
    await app.press("id:peer-pair-submit");
    await app.waitUntil(() => !!app.texts("id:pair-request")[0]);
    expect(JSON.parse(app.texts("id:pair-request")[0]!)).toMatchObject({
      host: "box.ts.net", port: 8443, useTls: true,
      alternateUrls: ["http://192.168.1.9:7319"],
    });
  } finally {
    app.dispose();
  }
});
