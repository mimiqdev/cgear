import { test, expect } from "nsh/test";
import type { ClientRegistry } from "../runtime";
import { resolvePreviewTarget, scriptPreviewRequest } from "./previewTarget";

test("loopback requests follow the paired private host and retain path, query and fragment", () => {
  expect(resolvePreviewTarget("https://localhost:4000/app?q=a#b", "192.168.2.6", 8080)?.url)
    .toBe("https://192.168.2.6:4000/app?q=a#b");
  expect(resolvePreviewTarget("0.0.0.0:3000", "::1", 8080)?.origin).toBe("http://[::1]:3000");
  expect(resolvePreviewTarget("localhost:3000", "127.0.0.1", 8080)?.url).toBe("http://127.0.0.1:3000/");
});
test("preview rejects other hosts, credentials, control port and unroutable environments", () => {
  for (const address of ["localhost:8080", "localhost:0", "localhost:65536", "https://user@localhost:3000",
    "file:///tmp", "localhost:3000\\bad", "other:3000", "192.168.1.6:3000"]) {
    expect(resolvePreviewTarget(address, "10.0.0.1", 8080)).toBe(null);
  }
  expect(resolvePreviewTarget("localhost:3000", "203.0.113.4", 8080)).toBe(null);
});

test("automatic script previews require a connected, authorized and unchanged session", () => {
  const profile = {environmentId: "env", host: "10.0.0.2", port: 7319, sessionId: "one"};
  let online = true;
  let granted = true;
  let thread = "first";
  const registry = {
    activeEnvironmentId: () => "env",
    activeThreadId: () => thread,
    environments: () => [profile],
    getStore: () => ({connectionState: () => online ? "connected" : "disconnected"}),
    hasSessionScope: (_: string, scope: string) => granted && scope === "preview:operate",
  } as unknown as ClientRegistry;
  const request = () => scriptPreviewRequest(registry, "localhost:5000");
  const original = request();
  expect(original?.key).toBe(JSON.stringify(["env","first","10.0.0.2",7319,"one"]));
  expect(scriptPreviewRequest(registry, "https://other.test:5000")).toBe(null);
  expect(scriptPreviewRequest(registry, "localhost:7319")).toBe(null);
  thread = "next";
  expect(request()?.key === original?.key).toBe(false);
  thread = "first";
  profile.sessionId = "two";
  expect(request()?.key === original?.key).toBe(false);
  granted = false;
  expect(request()).toBe(null);
  granted = true;
  online = false;
  expect(request()).toBe(null);
});
