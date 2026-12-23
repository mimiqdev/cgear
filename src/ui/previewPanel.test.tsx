import { test, expect, open } from "nsh/test";

test("thread change, disconnect and scope revocation dispose the preview without automatic reopening", async () => {
  const app = await open("./previewPanel.fixture.tsx");
  try {
    expect(app.shows("id:preview-address")).toBe(false);
    await app.press("id:grant");
    for (const action of ["switch", "network", "grant"]) {
      await app.waitFor("id:preview-address");
      expect(app.shows("id:preview-close")).toBe(false);
      await app.type("id:preview-address", "localhost:3000");
      await app.press("id:preview-go");
      await app.waitFor("id:preview-close");
      await app.press("id:" + action);
      expect(app.shows("id:preview-close")).toBe(false);
      if (action !== "switch") {
        expect(app.shows("id:preview-address")).toBe(false);
        await app.press("id:" + action);
      }
    }
  } finally {
    app.dispose();
  }
});
