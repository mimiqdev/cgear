import { describe, expect, test } from "nsh/test";
import {
  DEFAULT_LOCAL_BACKEND_CONFIG,
  bindHost,
  connectHost,
  localServeArgs,
  parseBindIp,
  readLocalBackendConfig,
  validLocalPort,
} from "./localBackendConfig";

describe("managed server configuration", () => {
  test("accepts canonical IPv4 and normalizes IPv6 without accepting URLs or hostnames", () => {
    expect(parseBindIp(" 100.64.1.20 ")).toBe("100.64.1.20");
    expect(parseBindIp("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(parseBindIp("::1")).toBe("::1");
    for (const value of ["", "localhost", "127.1", "01.2.3.4", "256.0.0.0", "1.2.3.4:88",
      "https://10.1.1.1", "::1]/", "fe80::123::2", "0.0.0.0 --port 1024"]) {
      expect(parseBindIp(value)).toBeNull();
    }
  });

  test("requires an integer port within both bounds", () => {
    for (const port of [1024, 7319, 65535]) expect(validLocalPort(port)).toBe(true);
    for (const port of [0, 1023, 65536, 7319.5, NaN]) expect(validLocalPort(port)).toBe(false);
  });

  test("rejects invalid storage records as a whole", () => {
    expect(readLocalBackendConfig("{")).toBeNull();
    for (const change of [
      { bindMode: "lan" }, { bindMode: "custom", customIp: "invalid" },
      { port: 1023 }, { port: "7319" }, { maxPermission: "root" }, { allowProviderPathRefresh: "true" },
    ]) {
      expect(readLocalBackendConfig(JSON.stringify({ ...DEFAULT_LOCAL_BACKEND_CONFIG, ...change }))).toBeNull();
    }
  });

  test("passes all host policy flags and uses local client addresses for wildcard binds", () => {
    const config = {
      ...DEFAULT_LOCAL_BACKEND_CONFIG,
      bindMode: "all", port: 65535, maxPermission: "auto-accept-edits", allowProviderPathRefresh: true,
    } as const;
    expect(localServeArgs(config)).toEqual([
      "serve", "--host", "0.0.0.0", "--port", "65535", "--max-permission",
      "auto-accept-edits", "--allow-provider-path-refresh", "--ready-json",
    ]);
    expect(connectHost(bindHost(config))).toBe("127.0.0.1");
    expect(connectHost("::")).toBe("::1");
    expect(connectHost("100.64.0.2")).toBe("100.64.0.2");
  });
});
