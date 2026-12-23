import { expect, open, test } from "nsh/test";

test("NSH reports background return, system wake and route changes without focus churn", async () => {
  const app = await open("./hostWakeups.fixture.tsx");
  try {
    await app.setLifecycle("inactive");
    await app.setLifecycle("active");
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.wake();
    await app.setNetworkState({ kind: "none" });
    await app.setNetworkState({ kind: "wifi" });
    await app.setNetworkState({ kind: "wifi", expensive: true });
    await app.setNetworkState({ kind: "wired" });
    expect(app.texts()).toContain("ready/application-active/application-active-long/network-online/network-changed");
  } finally {
    app.dispose();
  }
});
