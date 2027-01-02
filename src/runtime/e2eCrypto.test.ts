import { manualRoute } from "./routes";
import { expect, test } from "nsh/test";
import { Storage } from "nsh";

import { PROTOCOL_VERSION, type EnvironmentDescriptor, type PairingExchangeResponse } from "../contracts";
import {
  E2E_HTTP_REQ_INFO,
  E2E_HTTP_RESP_INFO,
  E2E_HTTP_SESS_ID_INFO,
  E2E_HTTP_SESS_REQ_INFO,
  E2E_HTTP_SESS_RESP_INFO,
  E2E_PAIRING_REQ_INFO,
  E2E_PAIRING_RESP_INFO,
  E2E_SESSION_VERSION,
  E2E_VERSION,
  E2E_WS_C2S_INFO,
  E2E_WS_HELLO_INFO,
  E2E_WS_S2C_INFO,
  E2eCryptoUnavailableError,
  WsE2eClientSession,
  base64UrlDecode,
  base64UrlEncode,
  buildWsSeqNonce,
  derivePairingKeys,
  encryptHttpTunnel,
  encryptHttpTunnelWithNewSession,
  encryptPairingExchange,
  isE2eCryptoAvailable,
  type E2eEnvelope,
  type E2eHttpRequest,
  type E2eHttpResponse,
  type E2eSessionRequestEnvelope,
  type E2eWsDataFrame,
} from "./e2eCrypto";
import { EnvironmentStore } from "./environmentStore";
import { ClientRegistry } from "./registry";
import {
  EnvironmentIdentityMismatchError,
  RpcHttpError,
  RpcWebSocket,
  clearAllRegisteredServerPublicKeys,
  clearRegisteredServerPublicKey,
  exchangePairingCode,
  fetchAttachmentBytes,
  fetchWorkspaceRawFileBytes,
  fetchEnvironmentDescriptor,
  updateEnvironmentName,
  fetchProviders,
  fetchVcsStatus,
  getRegisteredServerPublicKey,
  isAuthTransportError,
  isTicketCloseError,
  registerServerPublicKey,
  verifyAttachment,
  type RpcWebSocketHandlers,
} from "./rpcClient";
import {
  createMemoryCredentialStore,
  loadEnvironmentProfiles,
  parseEnvironmentProfile,
  saveEnvironmentWithCredential,
  updateEnvironmentProfile,
  type SavedEnvironment,
} from "./storage";
import { EnvironmentSupervisor } from "./supervisor";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBuf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const part of parts) len += part.byteLength;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

type TestCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

interface X25519KeyPairRaw {
  privateKey: TestCryptoKey;
  publicKeyRaw: Uint8Array;
  publicKeyB64: string;
}

async function generateKeyPair(): Promise<X25519KeyPairRaw> {
  const kp = (await globalThis.crypto.subtle.generateKey(
    { name: "X25519" },
    true,
    ["deriveBits"],
  )) as { publicKey: TestCryptoKey; privateKey: TestCryptoKey };
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey));
  return { privateKey: kp.privateKey, publicKeyRaw: raw, publicKeyB64: base64UrlEncode(raw) };
}

async function x25519(privateKey: TestCryptoKey, peerPubRaw: Uint8Array): Promise<Uint8Array> {
  const peerKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toBuf(peerPubRaw),
    { name: "X25519" },
    false,
    [],
  );
  return new Uint8Array(
    await globalThis.crypto.subtle.deriveBits({ name: "X25519", public: peerKey }, privateKey, 256),
  );
}

async function hkdfAesKey(ikm: Uint8Array, salt: Uint8Array, info: string): Promise<TestCryptoKey> {
  const baseKey = await globalThis.crypto.subtle.importKey("raw", toBuf(ikm), "HKDF", false, [
    "deriveKey",
  ]);
  return globalThis.crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: toBuf(salt), info: toBuf(encoder.encode(info)) },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function gcmEncrypt(
  key: TestCryptoKey,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: string,
): Promise<Uint8Array> {
  return new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toBuf(nonce), additionalData: toBuf(encoder.encode(aad)) },
      key,
      toBuf(plaintext),
    ),
  );
}

async function gcmDecrypt(
  key: TestCryptoKey,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: string,
): Promise<Uint8Array> {
  return new Uint8Array(
    await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toBuf(nonce), additionalData: toBuf(encoder.encode(aad)) },
      key,
      toBuf(ciphertext),
    ),
  );
}

function randomNonce(): Uint8Array {
  const n = new Uint8Array(12);
  globalThis.crypto.getRandomValues(n);
  return n;
}

async function serverHandleEnvelope<TReq, TResp>(
  serverKp: X25519KeyPairRaw,
  envelope: E2eEnvelope,
  reqInfo: string,
  respInfo: string,
  handler: (req: TReq) => TResp,
): Promise<{ req: TReq; responseEnvelope: { e2e: 1; nonce: string; ciphertext: string } }> {
  expect(envelope.e2e).toBe(E2E_VERSION);
  const clientPubRaw = base64UrlDecode(envelope.clientPubKey);
  const shared = await x25519(serverKp.privateKey, clientPubRaw);
  const salt = concatBytes(clientPubRaw, serverKp.publicKeyRaw);
  const reqKey = await hkdfAesKey(shared, salt, reqInfo);
  const respKey = await hkdfAesKey(shared, salt, respInfo);
  const decrypted = await gcmDecrypt(
    reqKey,
    base64UrlDecode(envelope.nonce),
    base64UrlDecode(envelope.ciphertext),
    reqInfo,
  );
  const req = JSON.parse(decoder.decode(decrypted)) as TReq;
  const resp = handler(req);
  const respNonce = randomNonce();
  const respCt = await gcmEncrypt(respKey, respNonce, encoder.encode(JSON.stringify(resp)), respInfo);
  return {
    req,
    responseEnvelope: {
      e2e: 1,
      nonce: base64UrlEncode(respNonce),
      ciphertext: base64UrlEncode(respCt),
    },
  };
}

class FakeWebSocketConnection {
  writes: string[] = [];
  closeCode: number | null = null;
  closeReason: string | null = null;
  disposed = false;
  private queue: Array<string | null> = [];
  private waiter: ((value: string | null) => void) | null = null;

  push(frame: string | object | null): void {
    this.queue.push(typeof frame === "object" && frame !== null ? JSON.stringify(frame) : frame);
    if (this.waiter !== null && this.queue.length > 0) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(this.queue.shift() ?? null);
    }
  }

  async read(): Promise<string | Uint8Array | null> {
    if (this.queue.length > 0) return this.queue.shift() ?? null;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  async write(data: string | Uint8Array): Promise<void> {
    this.writes.push(typeof data === "string" ? data : decoder.decode(data));
  }

  async close(code?: number | null, reason?: string | null): Promise<void> {
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.push(null);
  }

  dispose(): void {
    this.disposed = true;
  }
}

function makeDescriptor(
  environmentId: string,
  serverPublicKey?: string,
): EnvironmentDescriptor {
  return {
    environmentId,
    name: "Test Host",
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    listenAddr: "127.0.0.1:4242",
    requiresPairing: true,
    ...(serverPublicKey !== undefined ? { serverPublicKey } : {}),
    providers: [],
  };
}

function makeE2eSocket(
  conn: FakeWebSocketConnection,
  session: WsE2eClientSession,
  handlers: RpcWebSocketHandlers = {},
): RpcWebSocket {
  const Ctor = RpcWebSocket as unknown as new (
    connection: unknown,
    handlers: RpcWebSocketHandlers,
    e2eSession: WsE2eClientSession,
  ) => RpcWebSocket;
  return new Ctor(conn, handlers, session);
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = performance.now();
  while (!predicate()) {
    if (performance.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("base64url helpers encode unpadded and reject invalid input", () => {
  expect(isE2eCryptoAvailable()).toBe(true);
  for (const len of [0, 1, 2, 3, 4, 32, 33, 64, 16_382, 16_383, 16_384, 16_385]) {
    const sample = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) sample[i] = (i * 37 + 0xfb) & 0xff;
    const encoded = base64UrlEncode(sample);
    expect(encoded.includes("=")).toBe(false);
    expect(encoded.includes("+")).toBe(false);
    expect(encoded.includes("/")).toBe(false);
    expect(Array.from(base64UrlDecode(encoded))).toEqual(Array.from(sample));
  }
  expect(() => base64UrlDecode("ab==")).toThrow();
  expect(() => base64UrlDecode("a")).toThrow();
  expect(() => base64UrlDecode("ab+c")).toThrow();
  expect(() => base64UrlDecode("ab/c")).toThrow();
  expect(() => base64UrlDecode("ab\nc")).toThrow();
  expect(() => base64UrlDecode("a€")).toThrow();
  // Non-canonical trailing bits must be rejected.
  expect(() => base64UrlDecode("AB")).toThrow();
  expect(() => base64UrlDecode("AAB")).toThrow();
  expect(Array.from(base64UrlDecode("AQ"))).toEqual([1]);
  expect(Array.from(base64UrlDecode("AAE"))).toEqual([0, 1]);
});

test("buildWsSeqNonce encodes 4 zero bytes plus big-endian uint64", () => {
  expect(Array.from(buildWsSeqNonce(0))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(Array.from(buildWsSeqNonce(1))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  expect(Array.from(buildWsSeqNonce(0x0102))).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]);
  expect(Array.from(buildWsSeqNonce(0x1_0000_0007))).toEqual([
    0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 7,
  ]);
  expect(() => buildWsSeqNonce(-1)).toThrow();
});

test("pairing encryption round-trips and rejects tampered data or wrong key", async () => {
  const serverKp = await generateKeyPair();
  const wrongServerKp = await generateKeyPair();
  const reqBody = { code: "123456", deviceLabel: "Laptop" };
  const tx = await encryptPairingExchange<{ sessionId: string; accessToken: string }>(
    serverKp.publicKeyB64,
    reqBody,
  );
  const { req, responseEnvelope } = await serverHandleEnvelope<
    typeof reqBody,
    { sessionId: string; accessToken: string }
  >(serverKp, tx.envelope, E2E_PAIRING_REQ_INFO, E2E_PAIRING_RESP_INFO, (incoming) => {
    expect(incoming).toEqual(reqBody);
    return { sessionId: "sess-1", accessToken: "tok-secret" };
  });
  expect(req).toEqual(reqBody);
  const resp = await tx.decryptResponse(responseEnvelope);
  expect(resp).toEqual({ sessionId: "sess-1", accessToken: "tok-secret" });

  // Corrupted ciphertext fails authentication.
  const tamperedCt = base64UrlDecode(responseEnvelope.ciphertext);
  tamperedCt[0] = tamperedCt[0]! ^ 0xff;
  let tamperFailed = false;
  try {
    await tx.decryptResponse({
      ...responseEnvelope,
      ciphertext: base64UrlEncode(tamperedCt),
    });
  } catch {
    tamperFailed = true;
  }
  expect(tamperFailed).toBe(true);

  // Wrong server public key fails decryption on the server side.
  let wrongKeyFailed = false;
  try {
    await serverHandleEnvelope(
      wrongServerKp,
      tx.envelope,
      E2E_PAIRING_REQ_INFO,
      E2E_PAIRING_RESP_INFO,
      () => ({ ok: true }),
    );
  } catch {
    wrongKeyFailed = true;
  }
  expect(wrongKeyFailed).toBe(true);

  // Direct derivePairingKeys produces matching keys with req/resp domain separation.
  const clientKp = await generateKeyPair();
  const keys = await derivePairingKeys(
    clientKp.privateKey,
    clientKp.publicKeyRaw,
    serverKp.publicKeyRaw,
  );
  const nonce = randomNonce();
  const ct = await gcmEncrypt(keys.reqKey as TestCryptoKey, nonce, encoder.encode("hi"), E2E_PAIRING_REQ_INFO);
  let wrongAadFailed = false;
  try {
    await gcmDecrypt(keys.reqKey as TestCryptoKey, nonce, ct, E2E_PAIRING_RESP_INFO);
  } catch {
    wrongAadFailed = true;
  }
  expect(wrongAadFailed).toBe(true);
});

test("HTTP tunnel round-trips automatically via requestJson and handles errors and base64 bodies", async () => {
  const serverKp = await generateKeyPair();
  const baseUrl = "http://127.0.0.1:4999";
  registerServerPublicKey(baseUrl, serverKp.publicKeyB64);

  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ url, method, body });
    if (url.endsWith("/api/e2e")) {
      const envelope = JSON.parse(body!) as E2eEnvelope;
      const handled = await serverHandleEnvelope<E2eHttpRequest, E2eHttpResponse>(
        serverKp,
        envelope,
        E2E_HTTP_REQ_INFO,
        E2E_HTTP_RESP_INFO,
        (inner): E2eHttpResponse => {
          expect(inner.headers.Authorization).toBe("Bearer tok-abc");
          if (inner.path === "/api/providers") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ providers: [{ instanceId: "pi" }] }),
              bodyEncoding: "utf8",
            };
          }
          if (inner.path === "/api/threads/t-err/vcs/status") {
            return {
              status: 404,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: "not_found", message: "missing", retryable: false }),
              bodyEncoding: "utf8",
            };
          }
          const jsonStr = JSON.stringify({ providers: [{ instanceId: "b64" }] });
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: btoa(jsonStr),
            bodyEncoding: "base64",
          };
        },
      );
      return new Response(JSON.stringify(handled.responseEnvelope), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(makeDescriptor("env-e2e", serverKp.publicKeyB64)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const providers = await fetchProviders(baseUrl, "tok-abc");
    expect(providers.length).toBe(1);
    expect(providers[0]?.instanceId).toBe("pi");
    expect(calls[0]?.url).toBe(`${baseUrl}/api/e2e`);
    expect(calls[0]?.method).toBe("POST");
    // Ensure bearer token never appeared in the outer envelope body.
    expect(calls[0]?.body?.includes("tok-abc")).toBe(false);

    // Direct encryptHttpTunnel round-trip.
    const direct = await encryptHttpTunnel(serverKp.publicKeyB64, {
      method: "POST",
      path: "/api/rpc/dispatch",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ping" }),
      bodyEncoding: "utf8",
    });
    const handled = await serverHandleEnvelope<E2eHttpRequest, E2eHttpResponse>(
      serverKp,
      direct.envelope,
      E2E_HTTP_REQ_INFO,
      E2E_HTTP_RESP_INFO,
      (inner) => ({
        status: 200,
        headers: {},
        body: inner.body ?? "",
        bodyEncoding: "utf8",
      }),
    );
    const decrypted = await direct.decryptResponse(handled.responseEnvelope);
    expect(decrypted.body).toBe(JSON.stringify({ type: "ping" }));

    // GET /api/environment must never be tunneled.
    const desc = await fetchEnvironmentDescriptor(baseUrl);
    expect(desc.environmentId).toBe("env-e2e");
    expect(calls[calls.length - 1]?.url).toBe(`${baseUrl}/api/environment`);

    // PATCH /api/environment carries a bearer token and MUST be tunneled.
    const patched = await updateEnvironmentName(baseUrl, "tok-abc", "Renamed E2E Host");
    expect(calls[calls.length - 1]?.url).toBe(`${baseUrl}/api/e2e`);
    expect(patched).toBeDefined();

    // Inner HTTP error is surfaced as RpcHttpError.
    let innerError: unknown = null;
    try {
      await fetchVcsStatus(baseUrl, "tok-abc", "t-err");
    } catch (error) {
      innerError = error;
    }
    expect(innerError instanceof RpcHttpError).toBe(true);
    expect((innerError as RpcHttpError).status).toBe(404);

    // Base64-encoded inner response body decodes cleanly.
    const originalProvidersUrlCheck = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/e2e")) {
        const envelope = JSON.parse(String(init?.body)) as E2eEnvelope;
        const handled = await serverHandleEnvelope<E2eHttpRequest, E2eHttpResponse>(
          serverKp,
          envelope,
          E2E_HTTP_REQ_INFO,
          E2E_HTTP_RESP_INFO,
          () => ({
            status: 200,
            headers: { "content-type": "application/json" },
            body: btoa(JSON.stringify({ providers: [{ instanceId: "b64" }] })),
            bodyEncoding: "base64",
          }),
        );
        return new Response(JSON.stringify(handled.responseEnvelope), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return originalProvidersUrlCheck(input, init);
    };
    const b64Providers = await fetchProviders(baseUrl, "tok-abc");
    expect(b64Providers[0]?.instanceId).toBe("b64");
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("exchangePairingCode encrypts when pinned and rejects mismatched serverPublicKey", async () => {
  const serverKp = await generateKeyPair();
  const imposterKp = await generateKeyPair();
  const baseUrl = "http://127.0.0.1:4998";
  const originalFetch = globalThis.fetch;
  let returnKey = serverKp.publicKeyB64;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    expect(url).toBe(`${baseUrl}/api/pairing/exchange`);
    const body = JSON.parse(String(init?.body)) as E2eEnvelope;
    expect(body.e2e).toBe(1);
    const handled = await serverHandleEnvelope(
      serverKp,
      body,
      E2E_PAIRING_REQ_INFO,
      E2E_PAIRING_RESP_INFO,
      () =>
        ({
          sessionId: "sess-pair",
          accessToken: "tok-pair",
          scopes: ["orchestration:read"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
          environment: makeDescriptor("env-pair", returnKey),
        }) satisfies PairingExchangeResponse,
    );
    return new Response(JSON.stringify(handled.responseEnvelope), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const ok = await exchangePairingCode(
      baseUrl,
      { code: "PAIR", deviceLabel: "Phone" },
      serverKp.publicKeyB64,
    );
    expect(ok.accessToken).toBe("tok-pair");
    expect(ok.environment.serverPublicKey).toBe(serverKp.publicKeyB64);

    // Mismatched serverPublicKey inside decrypted response must fail closed.
    returnKey = imposterKp.publicKeyB64;
    let mismatch: unknown = null;
    try {
      await exchangePairingCode(
        baseUrl,
        { code: "PAIR", deviceLabel: "Phone" },
        serverKp.publicKeyB64,
      );
    } catch (error) {
      mismatch = error;
    }
    expect(mismatch instanceof EnvironmentIdentityMismatchError).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WsE2eClientSession performs PFS handshake and enforces monotonic sequence numbers", async () => {
  const serverStatic = await generateKeyPair();
  const serverEphemeral = await generateKeyPair();
  const { session, helloFrame } = await WsE2eClientSession.start(
    serverStatic.publicKeyB64,
    "ws-ticket-xyz",
  );
  expect(helloFrame.type).toBe("e2eHello");
  expect(JSON.stringify(helloFrame).includes("ws-ticket-xyz")).toBe(false);

  // Server verifies hello frame and derives PFS session keys.
  const clientEphemeralRaw = base64UrlDecode(helloFrame.clientPubKey);
  const sharedStatic = await x25519(serverStatic.privateKey, clientEphemeralRaw);
  const saltHello = concatBytes(clientEphemeralRaw, serverStatic.publicKeyRaw);
  const helloKey = await hkdfAesKey(sharedStatic, saltHello, E2E_WS_HELLO_INFO);
  const helloPlain = await gcmDecrypt(
    helloKey,
    base64UrlDecode(helloFrame.nonce),
    base64UrlDecode(helloFrame.ciphertext),
    E2E_WS_HELLO_INFO,
  );
  expect(JSON.parse(decoder.decode(helloPlain))).toEqual({ ticket: "ws-ticket-xyz" });

  await session.completeHandshake(serverEphemeral.publicKeyB64);
  expect(session.isReady).toBe(true);

  const sharedFs = await x25519(serverEphemeral.privateKey, clientEphemeralRaw);
  const ikm = concatBytes(sharedStatic, sharedFs);
  const saltSess = concatBytes(
    clientEphemeralRaw,
    serverEphemeral.publicKeyRaw,
    serverStatic.publicKeyRaw,
  );
  const kC2s = await hkdfAesKey(ikm, saltSess, E2E_WS_C2S_INFO);
  const kS2c = await hkdfAesKey(ikm, saltSess, E2E_WS_S2C_INFO);

  // Client -> server monotonic seq 0, 1.
  for (let seq = 0; seq < 2; seq += 1) {
    const msg = JSON.stringify({ type: "ping", ts: 100 + seq });
    const frame = await session.encryptFrame(msg);
    expect(frame.seq).toBe(seq);
    const plain = await gcmDecrypt(
      kC2s,
      buildWsSeqNonce(seq),
      base64UrlDecode(frame.ciphertext),
      `${E2E_WS_C2S_INFO}:${seq}`,
    );
    expect(decoder.decode(plain)).toBe(msg);
  }

  // Server -> client monotonic seq 0, 1.
  const s0: E2eWsDataFrame = {
    type: "e2e",
    seq: 0,
    ciphertext: base64UrlEncode(
      await gcmEncrypt(
        kS2c,
        buildWsSeqNonce(0),
        encoder.encode(JSON.stringify({ type: "pong", ts: 100 })),
        `${E2E_WS_S2C_INFO}:0`,
      ),
    ),
  };
  const s1: E2eWsDataFrame = {
    type: "e2e",
    seq: 1,
    ciphertext: base64UrlEncode(
      await gcmEncrypt(
        kS2c,
        buildWsSeqNonce(1),
        encoder.encode(JSON.stringify({ type: "pong", ts: 101 })),
        `${E2E_WS_S2C_INFO}:1`,
      ),
    ),
  };

  // Out-of-order rejected without advancing expected seq.
  let outOfOrderFailed = false;
  try {
    await session.decryptFrame(s1);
  } catch {
    outOfOrderFailed = true;
  }
  expect(outOfOrderFailed).toBe(true);

  expect(JSON.parse(await session.decryptFrame(s0))).toEqual({ type: "pong", ts: 100 });

  // Replay rejected.
  let replayFailed = false;
  try {
    await session.decryptFrame(s0);
  } catch {
    replayFailed = true;
  }
  expect(replayFailed).toBe(true);

  // Valid next frame still succeeds.
  expect(JSON.parse(await session.decryptFrame(s1))).toEqual({ type: "pong", ts: 101 });
});

test("RpcWebSocket buffers sends until e2eReady and closes on replay or plaintext frames", async () => {
  const serverStatic = await generateKeyPair();
  const serverEphemeral = await generateKeyPair();

  // Helper to build a live E2E socket + derived server keys.
  async function setupLive() {
    const conn = new FakeWebSocketConnection();
    const pongs: number[] = [];
    const { session, helloFrame } = await WsE2eClientSession.start(
      serverStatic.publicKeyB64,
      "ticket-1",
    );
    const socket = makeE2eSocket(conn, session, { onPong: (ts) => pongs.push(ts) });
    const clientEphemeralRaw = base64UrlDecode(helloFrame.clientPubKey);
    const sharedStatic = await x25519(serverStatic.privateKey, clientEphemeralRaw);
    const sharedFs = await x25519(serverEphemeral.privateKey, clientEphemeralRaw);
    const ikm = concatBytes(sharedStatic, sharedFs);
    const saltSess = concatBytes(
      clientEphemeralRaw,
      serverEphemeral.publicKeyRaw,
      serverStatic.publicKeyRaw,
    );
    const kC2s = await hkdfAesKey(ikm, saltSess, E2E_WS_C2S_INFO);
    const kS2c = await hkdfAesKey(ikm, saltSess, E2E_WS_S2C_INFO);
    return { conn, socket, pongs, kC2s, kS2c };
  }

  // Happy path: buffered sends flush in order after e2eReady, then replay closes socket.
  {
    const { conn, socket, pongs, kC2s, kS2c } = await setupLive();
    const p1 = socket.ping(1);
    const p2 = socket.ping(2);
    expect(conn.writes.length).toBe(0);

    conn.push({ type: "e2eReady", serverEphemeralPubKey: serverEphemeral.publicKeyB64 });
    await Promise.all([p1, p2]);
    expect(conn.writes.length).toBe(2);

    const w0 = JSON.parse(conn.writes[0]!) as E2eWsDataFrame;
    const w1 = JSON.parse(conn.writes[1]!) as E2eWsDataFrame;
    expect(w0.seq).toBe(0);
    expect(w1.seq).toBe(1);
    const plain0 = await gcmDecrypt(
      kC2s,
      buildWsSeqNonce(0),
      base64UrlDecode(w0.ciphertext),
      `${E2E_WS_C2S_INFO}:0`,
    );
    const plain1 = await gcmDecrypt(
      kC2s,
      buildWsSeqNonce(1),
      base64UrlDecode(w1.ciphertext),
      `${E2E_WS_C2S_INFO}:1`,
    );
    expect(JSON.parse(decoder.decode(plain0))).toEqual({ type: "ping", ts: 1 });
    expect(JSON.parse(decoder.decode(plain1))).toEqual({ type: "ping", ts: 2 });

    const s0: E2eWsDataFrame = {
      type: "e2e",
      seq: 0,
      ciphertext: base64UrlEncode(
        await gcmEncrypt(
          kS2c,
          buildWsSeqNonce(0),
          encoder.encode(JSON.stringify({ type: "pong", ts: 42 })),
          `${E2E_WS_S2C_INFO}:0`,
        ),
      ),
    };
    conn.push(s0);
    await waitFor(() => pongs.length === 1);
    expect(pongs[0]).toBe(42);

    // Replay frame closes the socket with an error.
    conn.push(s0);
    const err = await socket.closed;
    expect(err).not.toBeNull();
    expect(err?.message.includes("sequence mismatch")).toBe(true);
  }

  // Plaintext frame received after e2eReady closes the socket with an error.
  {
    const { conn, socket } = await setupLive();
    conn.push({ type: "e2eReady", serverEphemeralPubKey: serverEphemeral.publicKeyB64 });
    await waitFor(() => socket.isOpen);
    conn.push({ type: "pong", ts: 99 });
    const err = await socket.closed;
    expect(err).not.toBeNull();
    expect(err?.message.includes("unencrypted")).toBe(true);
  }

  // Plaintext frame received before e2eReady closes the socket with an error.
  {
    const { conn, socket } = await setupLive();
    conn.push({ type: "pong", ts: 1 });
    const err = await socket.closed;
    expect(err).not.toBeNull();
    expect(err?.message.includes("e2eReady")).toBe(true);
  }

  // Tampered E2E frame closes the socket with an error.
  {
    const { conn, socket, kS2c } = await setupLive();
    conn.push({ type: "e2eReady", serverEphemeralPubKey: serverEphemeral.publicKeyB64 });
    const ct = await gcmEncrypt(
      kS2c,
      buildWsSeqNonce(0),
      encoder.encode(JSON.stringify({ type: "pong", ts: 7 })),
      `${E2E_WS_S2C_INFO}:0`,
    );
    ct[0] = ct[0]! ^ 0xff;
    conn.push({ type: "e2e", seq: 0, ciphertext: base64UrlEncode(ct) });
    const err = await socket.closed;
    expect(err).not.toBeNull();
    expect(err?.message.includes("decryption failed")).toBe(true);
  }
});

test("storage persists and validates serverPublicKey on EnvironmentProfile", async () => {
  await Storage.clear();
  const credStore = createMemoryCredentialStore();
  const saved: SavedEnvironment = {
    environmentId: "env-pin",
    displayName: "Pinned Host",
    routes: [manualRoute("http://127.0.0.1:4444")],
    host: "127.0.0.1",
    port: 4444,
    useTls: false,
    sessionId: "sess-pin",
    token: "tok-pin",
    maxRuntimeMode: "full-access",
    serverPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  };
  await saveEnvironmentWithCredential(saved, credStore);
  const profiles = await loadEnvironmentProfiles();
  expect(profiles[0]?.serverPublicKey).toBe(saved.serverPublicKey);

  const updated = await updateEnvironmentProfile("env-pin", {
    displayName: "Renamed Host",
  });
  expect(updated.serverPublicKey).toBe(saved.serverPublicKey);

  expect(
    parseEnvironmentProfile({
      ...profiles[0],
      serverPublicKey: "   ",
    }),
  ).toBeNull();
  expect(
    parseEnvironmentProfile({
      ...profiles[0],
      serverPublicKey: 123,
    }),
  ).toBeNull();

  const unpinned = parseEnvironmentProfile({
    environmentId: "env-plain",
    displayName: "Plain",
    host: "127.0.0.1",
    port: 4445,
    useTls: false,
    sessionId: "sess-plain",
    maxRuntimeMode: "auto",
  });
  expect(unpinned).not.toBeNull();
  expect("serverPublicKey" in unpinned!).toBe(false);
});

test("supervisor refuses credentials on mismatched or missing pinned serverPublicKey", async () => {
  const pinnedKey = (await generateKeyPair()).publicKeyB64;
  const wrongKey = (await generateKeyPair()).publicKeyB64;

  for (const reportedKey of [wrongKey, undefined]) {
    const requestedPaths: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedPaths.push(new URL(url).pathname);
      return new Response(JSON.stringify(makeDescriptor("env-pinned", reportedKey)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const store = new EnvironmentStore("env-pinned");
      const supervisor = new EnvironmentSupervisor({
        environmentId: "env-pinned",
        routes: [manualRoute("http://127.0.0.1:4997")],
        serverPublicKey: pinnedKey,
        token: "secret-token-must-not-leak",
        store,
      });
      supervisor.start();
      await waitFor(() => store.lastError() !== null);
      expect(requestedPaths).toEqual(["/api/environment"]);
      expect(store.lastError()?.includes("serverPublicKey")).toBe(true);
      await supervisor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      clearAllRegisteredServerPublicKeys();
    }
  }
});

test("registry persists serverPublicKey from pairing exchange", async () => {
  await Storage.clear();
  const serverKp = await generateKeyPair();
  const credStore = createMemoryCredentialStore();
  const registry = new ClientRegistry({ credentialStore: credStore });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/pairing/exchange")) {
      const envelope = JSON.parse(String(init?.body)) as E2eEnvelope;
      const handled = await serverHandleEnvelope(
        serverKp,
        envelope,
        E2E_PAIRING_REQ_INFO,
        E2E_PAIRING_RESP_INFO,
        () =>
          ({
            sessionId: "sess-reg",
            accessToken: "tok-reg",
            scopes: ["orchestration:read"],
            maxRuntimeMode: "full-access",
            expiresAt: "2027-01-01T00:00:00Z",
            environment: makeDescriptor("env-reg", serverKp.publicKeyB64),
          }) satisfies PairingExchangeResponse,
      );
      return new Response(JSON.stringify(handled.responseEnvelope), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(makeDescriptor("env-reg", serverKp.publicKeyB64)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const saved = await registry.pairAndConnect({
      host: "127.0.0.1",
      port: 4996,
      useTls: false,
      code: "CODE1",
      deviceLabel: "Desk",
      serverPublicKey: serverKp.publicKeyB64,
    });
    expect(saved.serverPublicKey).toBe(serverKp.publicKeyB64);
    const profiles = await loadEnvironmentProfiles();
    expect(profiles[0]?.serverPublicKey).toBe(serverKp.publicKeyB64);
    await registry.forgetEnvironment("env-reg");
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("concurrent WsE2eClientSession.encryptFrame calls assign strictly distinct monotonic seq values", async () => {
  const serverStatic = await generateKeyPair();
  const serverEphemeral = await generateKeyPair();
  const { session, helloFrame } = await WsE2eClientSession.start(
    serverStatic.publicKeyB64,
    "ticket-concurrent",
  );
  await session.completeHandshake(serverEphemeral.publicKeyB64);

  // Re-calling completeHandshake must fail because private key and sharedStatic are dropped/zeroed.
  let secondHandshakeFailed = false;
  try {
    await session.completeHandshake(serverEphemeral.publicKeyB64);
  } catch {
    secondHandshakeFailed = true;
  }
  expect(secondHandshakeFailed).toBe(true);

  const count = 16;
  const frames = await Promise.all(
    Array.from({ length: count }, (_, idx) =>
      session.encryptFrame(JSON.stringify({ type: "ping", ts: idx })),
    ),
  );
  const seqs = frames.map((frame) => frame.seq);
  expect(seqs).toEqual(Array.from({ length: count }, (_, idx) => idx));
  expect(new Set(seqs).size).toBe(count);

  // Verify every frame decrypts under its own unique sequence nonce.
  const clientEphemeralRaw = base64UrlDecode(helloFrame.clientPubKey);
  const sharedStatic = await x25519(serverStatic.privateKey, clientEphemeralRaw);
  const sharedFs = await x25519(serverEphemeral.privateKey, clientEphemeralRaw);
  const ikm = concatBytes(sharedStatic, sharedFs);
  const saltSess = concatBytes(
    clientEphemeralRaw,
    serverEphemeral.publicKeyRaw,
    serverStatic.publicKeyRaw,
  );
  const kC2s = await hkdfAesKey(ikm, saltSess, E2E_WS_C2S_INFO);
  for (let i = 0; i < count; i += 1) {
    const plain = await gcmDecrypt(
      kC2s,
      buildWsSeqNonce(i),
      base64UrlDecode(frames[i]!.ciphertext),
      `${E2E_WS_C2S_INFO}:${i}`,
    );
    expect(JSON.parse(decoder.decode(plain))).toEqual({ type: "ping", ts: i });
  }
});

test("serverPublicKey registry canonicalizes default ports in origin keys", () => {
  clearAllRegisteredServerPublicKeys();
  const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  registerServerPublicKey("http://example.com:80/", key);
  expect(getRegisteredServerPublicKey("http://example.com")).toBe(key);
  expect(getRegisteredServerPublicKey("http://example.com:80")).toBe(key);
  clearRegisteredServerPublicKey("http://example.com");
  expect(getRegisteredServerPublicKey("http://example.com:80")).toBeUndefined();

  registerServerPublicKey("https://example.com:443", key);
  expect(getRegisteredServerPublicKey("https://example.com")).toBe(key);
  clearRegisteredServerPublicKey("https://example.com/");
  expect(getRegisteredServerPublicKey("https://example.com:443")).toBeUndefined();
});

test("pinned operations fail closed with E2eCryptoUnavailableError when WebCrypto is absent", async () => {
  const key = (await generateKeyPair()).publicKeyB64;
  const baseUrl = "http://127.0.0.1:4995";
  registerServerPublicKey(baseUrl, key);

  const originalCrypto = globalThis.crypto;
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("fetch must not be called when E2E crypto is unavailable");
  };
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    writable: true,
    value: undefined,
  });

  try {
    expect(isE2eCryptoAvailable()).toBe(false);

    let pairErr: unknown = null;
    try {
      await exchangePairingCode(baseUrl, { code: "ABC", deviceLabel: "Test" }, key);
    } catch (error) {
      pairErr = error;
    }
    expect(pairErr instanceof E2eCryptoUnavailableError).toBe(true);

    let httpErr: unknown = null;
    try {
      await fetchProviders(baseUrl, "tok-secret");
    } catch (error) {
      httpErr = error;
    }
    expect(httpErr instanceof E2eCryptoUnavailableError).toBe(true);

    let wsErr: unknown = null;
    try {
      await RpcWebSocket.connect({
        wsUrl: "ws://127.0.0.1:4995/api/ws",
        token: "tok-secret",
        ticket: "tick-1",
        serverPublicKey: key,
      });
    } catch (error) {
      wsErr = error;
    }
    expect(wsErr instanceof E2eCryptoUnavailableError).toBe(true);

    let attErr: unknown = null;
    try {
      await fetchAttachmentBytes(baseUrl, "tok-secret", "att-1");
    } catch (error) {
      attErr = error;
    }
    expect(attErr instanceof E2eCryptoUnavailableError).toBe(true);

    const verified = await verifyAttachment(baseUrl, "tok-secret", "att-1");
    expect(verified).toBe("unknown");
    expect(fetchCalled).toBe(false);
  } finally {
    if (cryptoDescriptor !== undefined) {
      Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
    } else {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        writable: true,
        value: originalCrypto,
      });
    }
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("verifyAttachment and fetchAttachmentBytes route through /api/e2e when pinned", async () => {
  const serverKp = await generateKeyPair();
  const baseUrl = "http://127.0.0.1:4994";
  registerServerPublicKey(baseUrl, serverKp.publicKeyB64);

  const originalFetch = globalThis.fetch;
  const seenOuterRequests: Array<{
    url: string;
    method: string;
    authHeader: string | null;
    body: string | null;
  }> = [];
  const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x12]);

  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers = init?.headers as Record<string, string> | undefined;
    const authHeader = headers?.Authorization ?? headers?.authorization ?? null;
    const body = typeof init?.body === "string" ? init.body : null;
    seenOuterRequests.push({ url, method, authHeader, body });
    expect(url).toBe(`${baseUrl}/api/e2e`);
    expect(method).toBe("POST");
    expect(authHeader).toBeNull();
    expect(body?.includes("tok-att-secret")).toBe(false);

    const envelope = JSON.parse(body!) as E2eEnvelope;
    const handled = await serverHandleEnvelope<E2eHttpRequest, E2eHttpResponse>(
      serverKp,
      envelope,
      E2E_HTTP_REQ_INFO,
      E2E_HTTP_RESP_INFO,
      (inner): E2eHttpResponse => {
        expect(inner.headers.Authorization).toBe("Bearer tok-att-secret");
        if (inner.method === "HEAD" && inner.path === "/api/attachments/att-ok") {
          return { status: 200, headers: {}, body: "", bodyEncoding: "utf8" };
        }
        if (inner.method === "HEAD" && inner.path === "/api/attachments/att-gone") {
          return { status: 404, headers: {}, body: "", bodyEncoding: "utf8" };
        }
        if (inner.method === "GET" && inner.path === "/api/attachments/att-ok") {
          let binary = "";
          for (const byte of rawBytes) binary += String.fromCharCode(byte);
          return {
            status: 200,
            headers: { "Content-Type": "image/png" },
            body: btoa(binary),
            bodyEncoding: "base64",
          };
        }
        return { status: 404, headers: {}, body: "not found", bodyEncoding: "utf8" };
      },
    );
    return new Response(JSON.stringify(handled.responseEnvelope), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    expect(await verifyAttachment(baseUrl, "tok-att-secret", "att-ok")).toBe("ok");
    expect(await verifyAttachment(baseUrl, "tok-att-secret", "att-gone")).toBe("missing");

    const downloaded = await fetchAttachmentBytes(baseUrl, "tok-att-secret", "att-ok");
    expect(downloaded.contentType).toBe("image/png");
    expect(Array.from(downloaded.bytes)).toEqual(Array.from(rawBytes));
    expect(seenOuterRequests.length).toBe(3);
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("fetchWorkspaceRawFileBytes routes through /api/e2e with Authorization header and no query token", async () => {
  const serverKp = await generateKeyPair();
  const baseUrl = "http://127.0.0.1:4993";
  registerServerPublicKey(baseUrl, serverKp.publicKeyB64);

  const originalFetch = globalThis.fetch;
  const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0xff, 0x10]);
  const svgText = "<svg xmlns='http://www.w3.org/2000/svg'></svg>";
  let seenCount = 0;

  globalThis.fetch = async (input, init) => {
    seenCount += 1;
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers = init?.headers as Record<string, string> | undefined;
    const authHeader = headers?.Authorization ?? headers?.authorization ?? null;
    const body = typeof init?.body === "string" ? init.body : null;
    expect(url).toBe(`${baseUrl}/api/e2e`);
    expect(method).toBe("POST");
    expect(authHeader).toBeNull();
    expect(body?.includes("tok-raw-secret")).toBe(false);
    expect(body?.includes("token=")).toBe(false);

    const envelope = JSON.parse(body!) as E2eEnvelope;
    const handled = await serverHandleEnvelope<E2eHttpRequest, E2eHttpResponse>(
      serverKp,
      envelope,
      E2E_HTTP_REQ_INFO,
      E2E_HTTP_RESP_INFO,
      (inner): E2eHttpResponse => {
        expect(inner.method).toBe("GET");
        expect(inner.headers.Authorization).toBe("Bearer tok-raw-secret");
        expect(inner.path.includes("token=")).toBe(false);
        if (inner.path === "/api/threads/thr-1/files/raw?path=docs%2Fpic.png") {
          let binary = "";
          for (const byte of rawBytes) binary += String.fromCharCode(byte);
          return {
            status: 200,
            headers: { "Content-Type": "image/png" },
            body: btoa(binary),
            bodyEncoding: "base64",
          };
        }
        if (inner.path === "/api/threads/thr-1/files/raw?path=docs%2Ficon.svg") {
          return {
            status: 200,
            headers: { "Content-Type": "image/svg+xml" },
            body: svgText,
            bodyEncoding: "utf8",
          };
        }
        return { status: 404, headers: {}, body: "missing", bodyEncoding: "utf8" };
      },
    );
    return new Response(JSON.stringify(handled.responseEnvelope), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const png = await fetchWorkspaceRawFileBytes(baseUrl, "tok-raw-secret", "thr-1", "docs/pic.png");
    expect(png.contentType).toBe("image/png");
    expect(Array.from(png.bytes)).toEqual(Array.from(rawBytes));

    const svg = await fetchWorkspaceRawFileBytes(baseUrl, "tok-raw-secret", "thr-1", "docs/icon.svg");
    expect(svg.contentType).toBe("image/svg+xml");
    expect(new TextDecoder().decode(svg.bytes)).toBe(svgText);

    expect(seenCount).toBe(2);
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("re-pair enforces saved serverPublicKey pin even when environment is disconnected", async () => {
  await Storage.clear();
  const pinnedKp = await generateKeyPair();
  const imposterKp = await generateKeyPair();

  // Save profile directly in Storage without a credential in credStore so it is NOT in live connections.
  const credStore = createMemoryCredentialStore();
  await saveEnvironmentWithCredential(
    {
      environmentId: "env-disconnected",
      displayName: "Disconnected Pinned Host",
      routes: [manualRoute("http://127.0.0.1:4993")],
      host: "127.0.0.1",
      port: 4993,
      useTls: false,
      sessionId: "sess-old",
      token: "tok-old",
      maxRuntimeMode: "full-access",
      serverPublicKey: pinnedKp.publicKeyB64,
    },
    credStore,
  );
  // Remove credential so ClientRegistry.init() does NOT create a live connection.
  await credStore.remove("env-disconnected");

  const registry = new ClientRegistry({ credentialStore: credStore });
  await registry.init();
  expect(registry.getConnection("env-disconnected")).toBeNull();

  const originalFetch = globalThis.fetch;
  let seenEnvelope: E2eEnvelope | null = null;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/pairing/exchange")) {
      seenEnvelope = JSON.parse(String(init?.body)) as E2eEnvelope;
      expect(seenEnvelope.e2e).toBe(1);
      const handled = await serverHandleEnvelope(
        pinnedKp,
        seenEnvelope,
        E2E_PAIRING_REQ_INFO,
        E2E_PAIRING_RESP_INFO,
        () =>
          ({
            sessionId: "sess-new",
            accessToken: "tok-new",
            scopes: ["orchestration:read"],
            maxRuntimeMode: "full-access",
            expiresAt: "2027-01-01T00:00:00Z",
            environment: makeDescriptor("env-disconnected", imposterKp.publicKeyB64),
          }) satisfies PairingExchangeResponse,
      );
      return new Response(JSON.stringify(handled.responseEnvelope), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(makeDescriptor("env-disconnected", pinnedKp.publicKeyB64)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    // Re-pairing without passing serverPublicKey must still enforce the saved pin from Storage.
    let mismatch: unknown = null;
    try {
      await registry.pairAndConnect({
        host: "127.0.0.1",
        port: 4993,
        useTls: false,
        code: "CODE2",
        deviceLabel: "Desk",
      });
    } catch (error) {
      mismatch = error;
    }
    expect(seenEnvelope).not.toBeNull();
    expect(mismatch instanceof EnvironmentIdentityMismatchError).toBe(true);
    expect((mismatch as EnvironmentIdentityMismatchError).expectedServerPublicKey).toBe(
      pinnedKp.publicKeyB64,
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("WS close distinguishes recoverable ticket expiration from terminal session revocation", async () => {
  expect(isTicketCloseError(4408, "")).toBe(true);
  expect(isTicketCloseError(4401, "invalid_ticket")).toBe(true);
  expect(isTicketCloseError(4401, "ticket_expired")).toBe(true);
  expect(isTicketCloseError(4401, "session_revoked")).toBe(false);
  expect(isTicketCloseError(4401, "session_expired")).toBe(false);

  const serverStatic = await generateKeyPair();
  const serverEphemeral = await generateKeyPair();

  // Ticket expired close before e2eReady must NOT be classified as authFailure.
  {
    const conn = new FakeWebSocketConnection();
    let openCalled = false;
    const { session } = await WsE2eClientSession.start(serverStatic.publicKeyB64, "ticket-old");
    const socket = makeE2eSocket(conn, session, {
      onOpen: () => {
        openCalled = true;
      },
    });
    expect(socket.isReady).toBe(false);
    conn.closeCode = 4401;
    conn.closeReason = "invalid_ticket";
    conn.push(null);

    let readyErr: unknown = null;
    try {
      await socket.waitUntilReady();
    } catch (error) {
      readyErr = error;
    }
    expect(openCalled).toBe(false);
    expect(readyErr).not.toBeNull();
    expect(isAuthTransportError(readyErr)).toBe(false);
    const closedErr = await socket.closed;
    expect(closedErr?.authFailure).toBe(false);
  }

  // Session revoked close IS classified as authFailure.
  {
    const conn = new FakeWebSocketConnection();
    const { session } = await WsE2eClientSession.start(serverStatic.publicKeyB64, "ticket-rev");
    const socket = makeE2eSocket(conn, session);
    conn.closeCode = 4401;
    conn.closeReason = "session_revoked";
    conn.push(null);
    const closedErr = await socket.closed;
    expect(closedErr?.authFailure).toBe(true);
    expect(isAuthTransportError(closedErr)).toBe(true);
  }

  // onOpen and waitUntilReady fire strictly after e2eReady completes.
  {
    const conn = new FakeWebSocketConnection();
    let openCalled = false;
    const { session } = await WsE2eClientSession.start(serverStatic.publicKeyB64, "ticket-ok");
    const socket = makeE2eSocket(conn, session, {
      onOpen: () => {
        openCalled = true;
      },
    });
    expect(openCalled).toBe(false);
    expect(socket.isReady).toBe(false);

    const readyPromise = socket.waitUntilReady();
    conn.push({ type: "e2eReady", serverEphemeralPubKey: serverEphemeral.publicKeyB64 });
    await readyPromise;
    expect(openCalled).toBe(true);
    expect(socket.isReady).toBe(true);
    await socket.close();
  }
});

test("HTTP E2E v2 session fast-path negotiates once, reuses session, falls back on 409, and clears on pin change", async () => {
  const serverKp = await generateKeyPair();
  const baseUrl = "http://127.0.0.1:4991";
  registerServerPublicKey(baseUrl, serverKp.publicKeyB64);

  const sessions = new Map<string, { reqKey: TestCryptoKey; respKey: TestCryptoKey; seen: Set<number> }>();
  const versionsSeen: number[] = [];
  let failNextV2Status: { status: number; code: string } | null = null;
  let tamperNextSessionId = false;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    expect(url).toBe(`${baseUrl}/api/e2e`);
    const body = JSON.parse(String(init?.body)) as E2eEnvelope | E2eSessionRequestEnvelope;
    versionsSeen.push(body.e2e);

    if (body.e2e === E2E_VERSION) {
      const clientPubRaw = base64UrlDecode(body.clientPubKey);
      const shared = await x25519(serverKp.privateKey, clientPubRaw);
      const salt = concatBytes(clientPubRaw, serverKp.publicKeyRaw);
      const reqKey = await hkdfAesKey(shared, salt, E2E_HTTP_REQ_INFO);
      const respKey = await hkdfAesKey(shared, salt, E2E_HTTP_RESP_INFO);
      const decrypted = await gcmDecrypt(
        reqKey,
        base64UrlDecode(body.nonce),
        base64UrlDecode(body.ciphertext),
        E2E_HTTP_REQ_INFO,
      );
      const inner = JSON.parse(decoder.decode(decrypted)) as E2eHttpRequest;
      expect(inner.headers.Authorization).toBe("Bearer tok-fast");
      let sessionId: string | undefined;
      if (body.establishSession) {
        const hkdfBase = await globalThis.crypto.subtle.importKey("raw", toBuf(shared), "HKDF", false, ["deriveBits"]);
        const sidBits = await globalThis.crypto.subtle.deriveBits(
          { name: "HKDF", hash: "SHA-256", salt: toBuf(salt), info: toBuf(encoder.encode(E2E_HTTP_SESS_ID_INFO)) },
          hkdfBase,
          16 * 8,
        );
        sessionId = base64UrlEncode(new Uint8Array(sidBits));
        const sessReqKey = await hkdfAesKey(shared, salt, E2E_HTTP_SESS_REQ_INFO);
        const sessRespKey = await hkdfAesKey(shared, salt, E2E_HTTP_SESS_RESP_INFO);
        sessions.set(sessionId, { reqKey: sessReqKey, respKey: sessRespKey, seen: new Set() });
      }
      const respPayload: E2eHttpResponse = {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providers: [{ instanceId: "fast-v1" }] }),
        bodyEncoding: "utf8",
      };
      const respNonce = randomNonce();
      const respCt = await gcmEncrypt(respKey, respNonce, encoder.encode(JSON.stringify(respPayload)), E2E_HTTP_RESP_INFO);
      return new Response(
        JSON.stringify({
          e2e: 1,
          nonce: base64UrlEncode(respNonce),
          ciphertext: base64UrlEncode(respCt),
          ...(sessionId !== undefined
            ? { sessionId: tamperNextSessionId ? "AAAAAAAAAAAAAAAAAAAAAA" : sessionId }
            : {}),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (failNextV2Status !== null) {
      const f = failNextV2Status;
      failNextV2Status = null;
      return new Response(
        JSON.stringify({ code: f.code, message: f.code, retryable: f.status === 409 }),
        { status: f.status, headers: { "content-type": "application/json" } },
      );
    }

    const sess = sessions.get(body.sessionId);
    if (sess === undefined) {
      return new Response(
        JSON.stringify({ code: "e2e_session_unknown", message: "missing", retryable: true }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }
    expect(sess.seen.has(body.seq)).toBe(false);
    const nonce = buildWsSeqNonce(body.seq);
    const reqAad = `cgear-e2e-v2:http:req:${body.sessionId}:${body.seq}`;
    const decrypted = await gcmDecrypt(sess.reqKey, nonce, base64UrlDecode(body.ciphertext), reqAad);
    const inner = JSON.parse(decoder.decode(decrypted)) as E2eHttpRequest;
    sess.seen.add(body.seq);
    const respPayload: E2eHttpResponse = {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: [{ instanceId: `fast-v2-${body.seq}` }] }),
      bodyEncoding: "utf8",
    };
    const respAad = `cgear-e2e-v2:http:resp:${body.sessionId}:${body.seq}:${inner.method.toUpperCase()}:${inner.path}`;
    const respCt = await gcmEncrypt(sess.respKey, nonce, encoder.encode(JSON.stringify(respPayload)), respAad);
    return new Response(
      JSON.stringify({
        e2e: E2E_SESSION_VERSION,
        sessionId: body.sessionId,
        seq: body.seq,
        ciphertext: base64UrlEncode(respCt),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    // 1. First request uses e2e:1 handshake; next three reuse e2e:2 with monotonic seqs.
    const r0 = await fetchProviders(baseUrl, "tok-fast");
    expect(r0[0]?.instanceId).toBe("fast-v1");
    const r1 = await fetchProviders(baseUrl, "tok-fast");
    expect(r1[0]?.instanceId).toBe("fast-v2-0");
    const r2 = await fetchProviders(baseUrl, "tok-fast");
    expect(r2[0]?.instanceId).toBe("fast-v2-1");
    const r3 = await fetchProviders(baseUrl, "tok-fast");
    expect(r3[0]?.instanceId).toBe("fast-v2-2");
    expect(versionsSeen).toEqual([1, 2, 2, 2]);

    // 2. Concurrent calls receive distinct monotonic seqs.
    const [c1, c2, c3] = await Promise.all([
      fetchProviders(baseUrl, "tok-fast"),
      fetchProviders(baseUrl, "tok-fast"),
      fetchProviders(baseUrl, "tok-fast"),
    ]);
    expect(new Set([c1[0]?.instanceId, c2[0]?.instanceId, c3[0]?.instanceId]).size).toBe(3);

    // 3. Server restart / 409 e2e_session_unknown retries transparently with fresh e2e:1 handshake.
    sessions.clear();
    const recovered = await fetchProviders(baseUrl, "tok-fast");
    expect(recovered[0]?.instanceId).toBe("fast-v1");
    expect(versionsSeen.slice(-2)).toEqual([2, 1]);
    const afterRecover = await fetchProviders(baseUrl, "tok-fast");
    expect(afterRecover[0]?.instanceId).toBe("fast-v2-0");

    // 4. 409 e2e_session_expired also retries once with e2e:1.
    failNextV2Status = { status: 409, code: "e2e_session_expired" };
    const renewed = await fetchProviders(baseUrl, "tok-fast");
    expect(renewed[0]?.instanceId).toBe("fast-v1");

    // 5. 400 e2e_replay_detected clears cached session and throws (never masked).
    failNextV2Status = { status: 400, code: "e2e_replay_detected" };
    let replayErr: unknown = null;
    try {
      await fetchProviders(baseUrl, "tok-fast");
    } catch (err) {
      replayErr = err;
    }
    expect(replayErr instanceof RpcHttpError).toBe(true);
    expect((replayErr as RpcHttpError).code).toBe("e2e_replay_detected");

    // 6. Tampered sessionId on handshake response is rejected.
    tamperNextSessionId = true;
    let tamperErr: unknown = null;
    try {
      const tx = await encryptHttpTunnelWithNewSession(serverKp.publicKeyB64, {
        method: "GET",
        path: "/api/providers",
        headers: { Authorization: "Bearer tok-fast" },
      });
      const resp = await fetch(`${baseUrl}/api/e2e`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(tx.envelope),
      });
      await tx.decryptResponse(await resp.json());
    } catch (err) {
      tamperErr = err;
    }
    tamperNextSessionId = false;
    expect(tamperErr).not.toBeNull();
    expect(String(tamperErr)).toContain("unexpected E2E sessionId");

    // 7. Re-registering pin clears cached session so next call handshakes fresh.
    const countBefore = versionsSeen.length;
    await fetchProviders(baseUrl, "tok-fast");
    expect(versionsSeen[countBefore]).toBe(1);
    await fetchProviders(baseUrl, "tok-fast");
    expect(versionsSeen[countBefore + 1]).toBe(2);
    registerServerPublicKey(baseUrl, serverKp.publicKeyB64); // same key preserves session
    await fetchProviders(baseUrl, "tok-fast");
    expect(versionsSeen[countBefore + 2]).toBe(2);
    clearRegisteredServerPublicKey(baseUrl);
    registerServerPublicKey(baseUrl, serverKp.publicKeyB64);
    await fetchProviders(baseUrl, "tok-fast");
    expect(versionsSeen[countBefore + 3]).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});
