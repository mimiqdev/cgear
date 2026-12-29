import { expect, test } from "nsh/test";

import type { TurnItem } from "../contracts";
import {
  buildMultiFieldSubmission,
  extractPendingSecretRequests,
  extractUrlHost,
  findPasteRedirectSecretRequest,
  formatSecretTtl,
  isSecretRequestPending,
  ownFieldFlag,
  ownFieldValue,
  sanitizeSecretRequestUrl,
  secretRequestFailureMessage,
  secretRequestKindLabel,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestStatusMeta,
  setOwnFieldEntry,
  type SecretRequestItem,
} from "./secretRequest";

function makeSecretItem(overrides: Partial<SecretRequestItem> = {}): SecretRequestItem {
  return {
    type: "secret_request",
    id: "turn-item:secret:sec_1",
    threadId: "thread-1",
    runId: "run-1",
    requestId: "sec_1",
    label: "API_TOKEN",
    reason: "Authenticate against staging API.",
    delivery: "file",
    ttlSeconds: 300,
    status: "pending",
    createdAt: "2026-12-25T00:00:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}

test("privacy labels and notes distinguish file, secret_ref, and inline delivery", () => {
  expect(secretRequestPrivacyLabel("file")).toBe("0600 temp file · auto-expires");
  expect(secretRequestPrivacyLabel("secret_ref")).toBe("One-use ref · not exposed");
  expect(secretRequestPrivacyLabel("inline")).toBe("Inline · not persisted");
  expect(secretRequestPrivacyNote("file", 300)).toContain("0600");
  expect(secretRequestPrivacyNote("file", 300)).toContain("5m");
  expect(secretRequestPrivacyNote("secret_ref", 180)).toContain("single-use opaque handle");
  expect(secretRequestPrivacyNote("inline", 120)).toContain("in memory");
});

test("buildMultiFieldSubmission validates required fields and omits empty optionals", () => {
  const fields = [
    { name: "username", label: "Username", secret: false },
    { name: "password", label: "Password", secret: true },
    { name: "otp", label: "OTP", secret: true, optional: true },
  ];
  expect(buildMultiFieldSubmission(fields, { username: "alice", password: "   " })).toEqual({
    ok: false,
    error: "Password must not be empty.",
  });
  expect(
    buildMultiFieldSubmission(fields, { username: "alice", password: "pw", otp: "" }),
  ).toEqual({
    ok: true,
    values: { username: "alice", password: "pw" },
  });
  expect(
    buildMultiFieldSubmission(fields, { username: "alice", password: "pw", otp: "123456" }),
  ).toEqual({
    ok: true,
    values: { username: "alice", password: "pw", otp: "123456" },
  });
});

test("buildMultiFieldSubmission and field helpers safely handle prototype keys", () => {
  const fields = [
    { name: "constructor", label: "Constructor", secret: true },
    { name: "toString", label: "ToString", secret: false, optional: true },
  ];
  expect(buildMultiFieldSubmission(fields, {})).toEqual({
    ok: false,
    error: "Constructor must not be empty.",
  });
  let values: Record<string, string> = Object.create(null);
  values = setOwnFieldEntry(values, "constructor", "ctor-secret");
  expect(ownFieldValue(values, "constructor")).toBe("ctor-secret");
  expect(ownFieldValue(values, "toString")).toBe("");
  const flags = setOwnFieldEntry(Object.create(null) as Record<string, boolean>, "constructor", true);
  expect(ownFieldFlag(flags, "constructor")).toBe(true);
  expect(ownFieldFlag(flags, "toString")).toBe(false);

  const submitted = buildMultiFieldSubmission(fields, values);
  expect(submitted.ok).toBe(true);
  if (submitted.ok) {
    expect(JSON.parse(JSON.stringify(submitted.values))).toEqual({
      constructor: "ctor-secret",
    });
  }
});

test("findPasteRedirectSecretRequest picks latest pending single-field request", () => {
  const single = makeSecretItem({ id: "s1", requestId: "sec_single", status: "pending" });
  const multi = makeSecretItem({
    id: "s2",
    requestId: "sec_multi",
    status: "pending",
    fields: [{ name: "username", secret: false }],
  });
  expect(findPasteRedirectSecretRequest([single, multi])?.requestId).toBe("sec_single");
  expect(findPasteRedirectSecretRequest([multi])).toBe(null);
});

test("TTL formatting covers seconds, minutes, and hours", () => {
  expect(formatSecretTtl(1)).toBe("1s");
  expect(formatSecretTtl(45)).toBe("45s");
  expect(formatSecretTtl(60)).toBe("1m");
  expect(formatSecretTtl(90)).toBe("1m 30s");
  expect(formatSecretTtl(3600)).toBe("1h");
  expect(formatSecretTtl(5400)).toBe("1h 30m");
});

test("kind labels map known values and preserve custom kinds", () => {
  expect(secretRequestKindLabel(undefined)).toBe(null);
  expect(secretRequestKindLabel("   ")).toBe(null);
  expect(secretRequestKindLabel("password")).toBe("Password");
  expect(secretRequestKindLabel("api_key")).toBe("API key");
  expect(secretRequestKindLabel("token")).toBe("Token");
  expect(secretRequestKindLabel("passphrase")).toBe("Passphrase");
  expect(secretRequestKindLabel("ssh_key")).toBe("ssh_key");
});

test("status metadata covers every SecretRequestStatus", () => {
  expect(secretRequestStatusMeta("pending").label).toBe("Pending");
  expect(secretRequestStatusMeta("saved").label).toBe("Saved");
  expect(secretRequestStatusMeta("saved").tone).toBe("success");
  expect(secretRequestStatusMeta("declined").label).toBe("Declined");
  expect(secretRequestStatusMeta("expired").label).toBe("Expired");
  expect(secretRequestStatusMeta("cancelled").label).toBe("Cancelled");
});

test("URL validation allows http/https and rejects unsafe schemes", () => {
  expect(sanitizeSecretRequestUrl("https://example.com/tokens?a=1")).toBe(
    "https://example.com/tokens?a=1",
  );
  expect(sanitizeSecretRequestUrl("http://127.0.0.1:8080/login")).toBe(
    "http://127.0.0.1:8080/login",
  );
  expect(sanitizeSecretRequestUrl("javascript:alert(1)")).toBe(null);
  expect(sanitizeSecretRequestUrl("data:text/html,hi")).toBe(null);
  expect(sanitizeSecretRequestUrl("file:///etc/passwd")).toBe(null);
  expect(sanitizeSecretRequestUrl("https://")).toBe(null);
  expect(sanitizeSecretRequestUrl("https://bad host/path")).toBe(null);
  expect(sanitizeSecretRequestUrl("")).toBe(null);
  expect(extractUrlHost("https://user@console.example.com:8443/keys")).toBe(
    "console.example.com:8443",
  );
});

test("extractPendingSecretRequests returns only pending secret_request items", () => {
  const items: TurnItem[] = [
    {
      type: "system_note",
      id: "n1",
      threadId: "thread-1",
      runId: null,
      message: "info",
      level: "info",
      createdAt: "2026-12-25T00:00:00.000Z",
    },
    makeSecretItem({ id: "s1", requestId: "sec_1", status: "pending" }),
    makeSecretItem({ id: "s2", requestId: "sec_2", status: "saved" }),
    makeSecretItem({ id: "s3", requestId: "sec_3", status: "expired" }),
    makeSecretItem({ id: "s4", requestId: "sec_4", status: "pending" }),
  ];
  expect(isSecretRequestPending(makeSecretItem({ status: "pending" }))).toBe(true);
  expect(isSecretRequestPending(makeSecretItem({ status: "declined" }))).toBe(false);
  expect(extractPendingSecretRequests(items).map((item) => item.requestId)).toEqual([
    "sec_1",
    "sec_4",
  ]);
});

test("failure messages fall back cleanly", () => {
  expect(secretRequestFailureMessage(new Error("Expired"))).toBe("Expired");
  expect(secretRequestFailureMessage("Request conflict")).toBe("Request conflict");
  expect(secretRequestFailureMessage(null)).toBe(
    "Could not submit secret request response. Please try again.",
  );
});
