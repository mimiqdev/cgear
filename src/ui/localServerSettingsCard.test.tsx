import { describe, expect, open, test } from "nsh/test";

import type { LocalBackendLogEntry } from "../runtime/localBackendManager";
import { formatLocalServerLogs } from "./LocalServerSettingsCard";

const SAMPLE_LOGS: readonly LocalBackendLogEntry[] = [
  { seq: 1, timestamp: "2027-01-01T12:00:00Z", stream: "system", text: "Starting cgear-server" },
  { seq: 2, timestamp: "2027-01-01T12:00:01Z", stream: "stdout", text: "Listening on 127.0.0.1:4242" },
  { seq: 3, timestamp: "2027-01-01T12:00:02Z", stream: "stderr", text: "WARN slow disk probe" },
];

const EXPECTED_TEXT = [
  "[system] Starting cgear-server",
  "[stdout] Listening on 127.0.0.1:4242",
  "[stderr] WARN slow disk probe",
].join("\n");

describe("formatLocalServerLogs", () => {
  test("returns empty string for empty logs and joins entries with newlines", () => {
    expect(formatLocalServerLogs([])).toBe("");
    expect(formatLocalServerLogs(SAMPLE_LOGS)).toBe(EXPECTED_TEXT);
  });
});

describe("LocalServerSettingsCard logs", () => {
  test("renders logs in a single selectable Text node, copies all lines, and disables actions after clear", async () => {
    const app = await open("./localServerSettingsCard.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 600,
    });
    try {
      await app.waitFor("id:settings-local-server-toggle-logs");
      await app.press("id:settings-local-server-toggle-logs");
      await app.waitFor("id:settings-local-server-logs-text");

      expect(app.count("id:settings-local-server-logs-text")).toBe(1);
      expect(app.texts("id:settings-local-server-logs-text")).toEqual([EXPECTED_TEXT]);
      expect(app.texts("id:settings-local-server-copy-logs")).toContain("Copy");
      expect(app.enabled("id:settings-local-server-copy-logs")).toBe(true);
      expect(app.enabled("id:settings-local-server-clear-logs")).toBe(true);

      await app.press("id:settings-local-server-copy-logs");
      await app.waitFor("text:Logs copied");
      expect(app.clipboard()).toBe(EXPECTED_TEXT);
      expect(app.texts("id:settings-local-server-copy-logs")).toContain("Copied");

      await app.press("id:settings-local-server-clear-logs");
      await app.waitFor("text:No log output yet.");
      expect(app.count("id:settings-local-server-logs-text")).toBe(0);
      expect(app.texts("id:settings-local-server-copy-logs")).toContain("Copy");
      expect(app.enabled("id:settings-local-server-copy-logs")).toBe(false);
      expect(app.enabled("id:settings-local-server-clear-logs")).toBe(false);
    } finally {
      app.dispose();
    }
  });
});
