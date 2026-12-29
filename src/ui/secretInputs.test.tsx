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

  test("ApprovalBar preserves leading and trailing whitespace in isSecret answers", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:answer-custom-req-secret-q-api_key");
      await app.type("id:answer-custom-req-secret-q-api_key", "  spaced-secret  ");
      await app.press("id:submit-answer-req-secret-q");
      await app.waitUntil(() => app.texts("id:last-answers")[0] !== "none");
      expect(app.texts("id:last-answers")[0]).toBe(
        JSON.stringify({ api_key: "  spaced-secret  " }),
      );
    } finally {
      app.dispose();
    }
  });

  test("ApprovalBar clears secret answer and disables retry after dispatch failure", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:toggle-fail-dispatch");
      await app.press("id:toggle-fail-dispatch");
      await app.type("id:answer-custom-req-secret-q-api_key", "never-retain-me");
      await app.press("id:submit-answer-req-secret-q");
      await app.waitFor("id:approval-error-req-secret-q");
      const errText = app.texts("id:approval-error-req-secret-q").join(" ");
      expect(errText).toContain("Re-enter your secret answer");
      expect(errText).not.toContain("never-retain-me");
      expect(app.shows("id:approval-retry-req-secret-q")).toBe(false);
      expect(app.texts("id:answer-custom-req-secret-q-api_key")[0] ?? "").toBe("");
      expect(app.texts("id:last-answers")[0]).toBe("none");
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

  test("ApprovalBar keeps retryable non-secret attempt after rejected receipt", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:mode-reject-once");
      await app.press("id:mode-reject-once");
      await app.waitFor("id:answer-custom-req-plain-q-env_name");
      await app.type("id:answer-custom-req-plain-q-env_name", "staging");
      await app.press("id:submit-answer-req-plain-q");
      await app.waitFor("id:approval-retry-req-plain-q");
      await app.press("id:approval-retry-req-plain-q");
      await app.waitUntil(() => app.texts("id:last-answers")[0] !== "none");
      expect(app.texts("id:last-answers")[0]).toBe(JSON.stringify({ env_name: "staging" }));
    } finally {
      app.dispose();
    }
  });

  test("PastedSecretChips warns when draft changes during async save and skips redaction", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 1100,
    });
    try {
      await app.waitFor("id:toggle-mutate-draft");
      await app.press("id:toggle-mutate-draft");
      await app.waitFor("id:pasted-secret-ephemeral-github_token");
      await app.press("id:pasted-secret-ephemeral-github_token");
      await app.waitFor("id:pasted-secret-redaction-warning");
      expect(app.texts("id:pasted-secret-redaction-warning").join(" ")).toContain(
        "draft changed while saving",
      );
      expect(app.texts("id:draft-text")[0]).toBe("completely replaced draft");
    } finally {
      app.dispose();
    }
  });

  test("ApprovalBar renders masked input for optionless secret question even when allowCustomAnswer is false", async () => {
    const app = await open("./secretInputs.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 800,
    });
    try {
      await app.waitFor("id:mode-locked-secret");
      await app.press("id:mode-locked-secret");
      await app.waitFor("id:answer-custom-req-locked-secret-q-pin");
      expect(app.shows("id:answer-secret-toggle-req-locked-secret-q-pin")).toBe(true);
      await app.type("id:answer-custom-req-locked-secret-q-pin", "4321");
      await app.press("id:submit-answer-req-locked-secret-q");
      await app.waitUntil(() => app.texts("id:last-answers")[0] !== "none");
      expect(app.texts("id:last-answers")[0]).toBe(JSON.stringify({ pin: "4321" }));
    } finally {
      app.dispose();
    }
  });
});
