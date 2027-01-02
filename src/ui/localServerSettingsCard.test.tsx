import { describe, expect, open, test } from "nsh/test";

import { LOCAL_BACKEND_CONFIG_KEY } from "../runtime/localBackendConfig";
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

describe("LocalServerSettingsCard startup settings", () => {
  const openCard = () => open("./localServerSettingsCard.fixture.tsx", {
    platform: "linux", width: 900, height: 850,
  });
  const save = "id:settings-local-server-save";
  const port = "id:settings-local-server-port";
  const dirty = "id:settings-local-server-dirty";
  const bind = "id:settings-local-server-bind";
  const ip = "id:settings-local-server-ip";

  test("marks edits, clears reverted changes and applies them only on Save & Restart", async () => {
    const app = await openCard();
    try {
      await app.waitFor(save);
      expect(app.enabled(save)).toBe(false);
      expect(app.shows(dirty)).toBe(false);
      expect(app.shows("id:settings-local-server-security")).toBe(false);
      await app.press("id:settings-local-server-path-refresh");
      expect(app.texts(dirty)).toContain("Restart required to apply");
      await app.press("id:settings-local-server-path-refresh");
      expect(app.shows(dirty)).toBe(false);

      await app.press(bind);
      await app.press("text:All interfaces (0.0.0.0)");
      expect(app.shows("id:settings-local-server-security")).toBe(true);
      await app.press("id:settings-local-server-permission");
      await app.press("text:Approval required");
      expect(app.texts(save)).toContain("Save & Restart");
      expect(app.texts()).toContain("127.0.0.1:7319 · PID 12345");
      await app.press(save);
      await app.waitFor("text:0.0.0.0:7319 · PID 12346");
      await app.waitFor("id:settings-local-server-endpoints");
      expect(app.texts("id:settings-local-server-endpoints")).toEqual([
        "Local network · http://192.168.1.2:7319\nTailscale · http://100.64.1.2:7319",
      ]);
      expect(app.texts()).toContain("Approval required");
      expect(JSON.parse(app.storage()[LOCAL_BACKEND_CONFIG_KEY]!)).toMatchObject({
        bindMode: "all", port: 7319, maxPermission: "approval-required",
      });
      expect(app.shows(dirty)).toBe(false);
      expect(app.enabled(save)).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("blocks invalid port and custom IP input, then saves without starting a stopped server", async () => {
    const app = await openCard();
    try {
      await app.waitFor("id:settings-local-server-stop");
      await app.press("id:settings-local-server-stop");
      await app.waitFor("id:settings-local-server-start");
      expect(app.texts(save)).toContain("Save");
      for (const value of ["1023", "65536", "1.2e4", "1234.5"]) {
        await app.clear(port);
        await app.type(port, value);
        expect(app.enabled(save)).toBe(false);
      }
      await app.clear(port);
      await app.type(port, "8090");
      expect(app.enabled(save)).toBe(true);
      await app.press(bind);
      await app.press("text:Custom IP");
      await app.waitFor(ip);
      await app.type(ip, "10.0.0.256");
      expect(app.enabled(save)).toBe(false);
      await app.clear(ip);
      await app.type(ip, "10.0.0.25");
      expect(app.enabled(save)).toBe(true);
      expect(app.texts(dirty)).toContain("Unsaved changes");
      await app.press(save);
      await app.waitFor("text:10.0.0.25:8090 · —");
      expect(app.texts("id:settings-local-server-status")).toContain("Stopped");
      expect(JSON.parse(app.storage()[LOCAL_BACKEND_CONFIG_KEY]!)).toMatchObject({
        bindMode: "custom", customIp: "10.0.0.25", port: 8090,
      });
      expect(app.shows(dirty)).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("wraps the permission selector below the network fields in a narrow panel", async () => {
    const app = await open("./localServerSettingsCard.fixture.tsx", {
      platform: "macos", width: 500, height: 850,
    });
    try {
      await app.waitFor(bind);
      const address = app.layout(bind)!;
      const number = app.layout(port)!;
      const permission = app.layout("id:settings-local-server-permission")!;
      expect(address.x + address.width).toBeLessThanOrEqual(number.x);
      expect(permission.y).toBeGreaterThanOrEqual(number.y + number.height);
      expect(permission.clipped).toBe(false);
    } finally {
      app.dispose();
    }
  });
});
