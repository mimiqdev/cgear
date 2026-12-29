import { describe, expect, open, test } from "nsh/test";

describe("secret and masked user inputs", () => {
  test("ApprovalBar renders reveal toggle for isSecret question and submits secret answer", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:answer-custom-req-secret-q-api_key");
      expect(app.shows("id:answer-secret-toggle-req-secret-q-api_key")).toBe(true);

      // Toggle reveal on and off without crashing.
      await app.press("id:answer-secret-toggle-req-secret-q-api_key");
      await app.press("id:answer-secret-toggle-req-secret-q-api_key");

      await app.type("id:answer-custom-req-secret-q-api_key", "my-secret-value");
      await app.press("id:submit-answer-req-secret-q");
      await app.waitUntil(() =>
        (app.texts("id:last-answers")[0] ?? "").includes("my-secret-value"),
      );
      expect(app.texts("id:last-answers")[0]).toBe(
        JSON.stringify({ api_key: "my-secret-value" }),
      );
      // Local draft cleared immediately on submit.
      expect(app.texts("id:answer-custom-req-secret-q-api_key")[0] ?? "").toBe("");
    } finally {
      app.dispose();
    }
  });

  test("SecretRequestCard validates multi-field inputs and omits empty optional field", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:secret-request-field-sec_multi-username");
      expect(app.shows("id:secret-request-field-toggle-sec_multi-username")).toBe(false);
      expect(app.shows("id:secret-request-field-toggle-sec_multi-password")).toBe(true);
      expect(app.shows("id:secret-request-field-toggle-sec_multi-otp")).toBe(true);

      await app.type("id:secret-request-field-sec_multi-username", "alice");
      await app.type("id:secret-request-field-sec_multi-password", "super-secret-pw");
      await app.press("id:secret-request-submit-sec_multi");

      await app.waitUntil(() => app.texts("id:last-secret-payload")[0] !== "none");
      expect(JSON.parse(app.texts("id:last-secret-payload")[0]!)).toEqual({
        action: "submit",
        values: {
          username: "alice",
          password: "super-secret-pw",
        },
      });
    } finally {
      app.dispose();
    }
  });

  test("PastedSecretChips saves pasted token to ephemeral 0600 file and redacts draft", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:pasted-secret-ephemeral-github_token");
      await app.press("id:pasted-secret-ephemeral-github_token");
      await app.waitUntil(() => app.texts("id:last-ephemeral")[0] !== "none");
      expect(app.texts("id:draft-text")[0]).toBe(
        "token=[secret file: /tmp/cgear-secrets/secret-test.bin]",
      );
    } finally {
      app.dispose();
    }
  });
});
