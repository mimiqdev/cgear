import { describe, expect, test } from "nsh/test";
import { secretRequest, validKeyringKey } from "./secretProviders";

describe("Secret provider settings", () => {
  test("key names are single non-option path components", () => {
    for (const key of ["login", "api_key-2.0", "a".repeat(120)]) {
      expect(validKeyringKey(key)).toBe(true);
    }
    for (const key of ["", "-w", ".", "..", "a/b", "a\nb", "a b", "a".repeat(121)]) {
      expect(validKeyringKey(key)).toBe(false);
    }
  });

  test("the unmodified secret is confined to the encrypted inner request body", () => {
    const entry = { key: "dev-key", secret: "  secret\nvalue  " };
    const request = secretRequest({ action: "store", entry }, "session");
    expect(request.path).toBe("/api/secrets/keyring");
    expect(request.method).toBe("POST");
    expect(JSON.parse(request.body!)).toEqual(entry);
    expect(request.headers.authorization).toBe("Bearer session");
    const remove = secretRequest({ action: "delete", key: entry.key }, "session");
    expect(remove.method).toBe("DELETE");
    expect(remove.path).toBe("/api/secrets/keyring/dev-key");
    expect(remove.body).toBe(undefined);
  });

  test("health requests contain no key or value", () => {
    expect(secretRequest({ action: "list" }, "token").method).toBe("GET");
    const probe = secretRequest({ action: "probe", id: "1password" }, "token");
    expect(probe.path).toBe("/api/secrets/providers/1password/probe");
    expect(probe.method).toBe("POST");
    expect(probe.body).toBe(undefined);
  });
});
