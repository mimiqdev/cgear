import { expect, open, test } from "nsh/test";

test("saved routes show live usage, move in both directions and support manual edits", async () => {
  const app = await open("./environmentRoutesList.fixture.tsx", { platform: "linux", width: 680, height: 720 });
  try {
    await app.waitFor("text:In use");
    await app.waitFor("text:https://box.ts.net · found automatically");
    await app.press("id:route-up-box-1");
    await app.waitFor("text:tailscale,loopback");
    await app.press("id:route-down-box-0");
    await app.waitFor("text:loopback,tailscale");
    await app.press("id:route-remove-box-0");
    await app.waitFor("text:tailscale");
    await app.press("text:Add route");
    await app.type("id:route-url-box", "http://192.168.1.4:7319");
    await app.press("text:Save route");
    await app.waitFor("text:tailscale,lan");
    expect(app.texts("id:order")).toEqual(["tailscale,lan"]);
  } finally {
    app.dispose();
  }
});
