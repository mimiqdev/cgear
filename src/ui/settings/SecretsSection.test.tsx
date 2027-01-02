import { expect, open, test } from "nsh/test";

test("keyring drafts and delete confirmation stay on the selected server", async () => {
  const app = await open("./SecretsSection.fixture.tsx", { platform: "linux", width: 780, height: 800 });
  try {
    await app.waitFor("id:secret-probe-keyring");
    await app.press("id:secret-probe-keyring");
    await app.waitFor("Available");
    await app.type("id:keyring-name", "token");
    await app.type("id:keyring-value", "private");
    await app.press("id:keyring-store");
    await app.waitUntil(() => app.texts("id:operation")[0] === "server-a store");
    expect(app.texts("id:keyring-value")[0] ?? "").toBe("");
    await app.type("id:keyring-value", "draft");
    await app.press("id:keyring-delete");
    await app.waitFor("Confirm delete");
    await app.press("id:switch");
    await app.waitUntil(() => app.texts("id:operation")[0] === "server-b list");
    expect(app.texts("id:keyring-name")[0] ?? "").toBe("");
    expect(app.texts("id:keyring-value")[0] ?? "").toBe("");
    expect(app.shows("Confirm delete")).toBe(false);
    await app.type("id:keyring-name", "other");
    await app.press("id:keyring-delete");
    expect(app.texts("id:operation")[0]).toBe("server-b list");
    await app.press("id:keyring-delete");
    await app.waitUntil(() => app.texts("id:operation")[0] === "server-b delete");
  } finally {
    app.dispose();
  }
});
