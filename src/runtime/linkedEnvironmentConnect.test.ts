import { describe, expect, test } from "nsh/test";

import type { PeerClientPairingGrant } from "../contracts";
import {
  connectLinkedEnvironment,
  parseLinkedBaseUrl,
  type LinkedConnectSteps,
  type LinkedPairingPrefill,
} from "./linkedEnvironmentConnect";
import { RpcHttpError } from "./rpcClient";

const GRANT: PeerClientPairingGrant = {
  environmentId: "env_b",
  code: "ONE-TIME",
  expiresAt: "2026-12-28T00:01:00Z",
  scopes: ["orchestration:read"],
  maxRuntimeMode: "auto",
  serverPublicKey: "pk",
  baseUrl: "http://10.0.0.2:7400",
};

function rpcError(status: number, code: string): RpcHttpError {
  return new RpcHttpError(status, code, { code, message: code, retryable: false });
}

/** Steps for a reachable Full-access link; each test overrides what it exercises. */
function steps(overrides: Partial<LinkedConnectSteps> = {}) {
  const calls = { requestPairing: 0, pair: [] as Array<{ code: string; prefill: LinkedPairingPrefill }> };
  const base: LinkedConnectSteps = {
    label: "Host B",
    baseUrl: "http://10.0.0.2:7400",
    environmentId: "env_b",
    connected: () => false,
    reaches: async () => "ok",
    pairingBlocker: () => null,
    requestPairing: async () => {
      calls.requestPairing += 1;
      return GRANT;
    },
    pair: async (grant, prefill) => {
      calls.pair.push({ code: grant.code, prefill });
    },
  };
  return { steps: { ...base, ...overrides }, calls };
}

describe("connectLinkedEnvironment", () => {
  test("reuses a working direct connection without asking for a code", async () => {
    const reachesCalls: string[] = [];
    const { steps: s, calls } = steps({
      connected: () => true,
      reaches: async () => {
        reachesCalls.push("probe");
        return "ok";
      },
    });
    expect(await connectLinkedEnvironment(s)).toEqual({ type: "connected" });
    expect(reachesCalls).toEqual([]);
    expect(calls.requestPairing).toBe(0);
  });

  test("asks for the code before probing, so the link vouches for this origin first", async () => {
    const order: string[] = [];
    const { steps: s } = steps({
      requestPairing: async () => {
        order.push("code");
        return GRANT;
      },
      reaches: async () => {
        order.push("probe");
        return "ok";
      },
      pair: async () => {
        order.push("pair");
      },
    });
    expect(await connectLinkedEnvironment(s)).toEqual({ type: "connected" });
    expect(order).toEqual(["code", "probe", "pair"]);
  });

  test("an unreachable or impostor host never gets the code and keeps the address for retry", async () => {
    for (const reach of ["unreachable", "mismatch"] as const) {
      const { steps: s, calls } = steps({ reaches: async () => reach });
      const outcome = await connectLinkedEnvironment(s);
      expect(outcome.type).toBe("unreachable");
      expect(calls.pair).toEqual([]);
      if (outcome.type === "unreachable") {
        expect(outcome.prefill?.port).toBe(7400);
        expect(outcome.message.includes(reach === "mismatch" ? "Another server" : "can't reach")).toBe(true);
      }
    }
  });

  test("a restricted link or a viewer without access management pairs by hand", async () => {
    for (const blocker of ["not_full_access", "cannot_manage_access"] as const) {
      const { steps: s, calls } = steps({ pairingBlocker: () => blocker });
      const outcome = await connectLinkedEnvironment(s);
      expect(outcome.type === "manual" && outcome.reason).toBe(blocker);
      expect(calls.requestPairing).toBe(0);
      const unreachable = await connectLinkedEnvironment(
        steps({ pairingBlocker: () => blocker, reaches: async () => "unreachable" }).steps,
      );
      expect(unreachable.type).toBe("unreachable");
    }
  });

  test("tells a revoked link apart from a host that requires its own code", async () => {
    const revoked = await connectLinkedEnvironment(
      steps({ requestPairing: async () => { throw rpcError(410, "peer_link_revoked"); } }).steps,
    );
    expect(revoked.type).toBe("revoked");
    const disabled = await connectLinkedEnvironment(
      steps({ requestPairing: async () => { throw rpcError(403, "peer_client_pairing_disabled"); } }).steps,
    );
    expect(disabled.type === "manual" && disabled.reason).toBe("pairing_disabled");
  });

  test("pairs with the granted code at the link's address and never anywhere else", async () => {
    const { steps: s, calls } = steps({ baseUrl: "https://[fd00::2]" });
    expect(await connectLinkedEnvironment(s)).toEqual({ type: "connected" });
    expect(calls.pair).toEqual([
      {
        code: "ONE-TIME",
        prefill: { environmentId: "env_b", label: "Host B", host: "fd00::2", port: 443, useTls: true },
      },
    ]);
  });

  test("a network drop while pairing is unreachable; a rejected code is manual", async () => {
    const dropped = await connectLinkedEnvironment(
      steps({ pair: async () => { throw new TypeError("Failed to fetch"); } }).steps,
    );
    expect(dropped.type).toBe("unreachable");
    const rejected = await connectLinkedEnvironment(
      steps({ pair: async () => { throw rpcError(401, "invite_revoked"); } }).steps,
    );
    expect(rejected.type === "manual" && rejected.reason).toBe("code_failed");
  });
});

describe("parseLinkedBaseUrl", () => {
  test("reads host, port and TLS, defaulting the port by scheme", () => {
    expect(parseLinkedBaseUrl("http://192.168.1.5:7319")).toEqual({ host: "192.168.1.5", port: 7319, useTls: false });
    expect(parseLinkedBaseUrl("http://box.tail.ts.net")).toEqual({ host: "box.tail.ts.net", port: 80, useTls: false });
    expect(parseLinkedBaseUrl("ws://box:1")).toBe(null);
    expect(parseLinkedBaseUrl("not a url")).toBe(null);
  });
});
