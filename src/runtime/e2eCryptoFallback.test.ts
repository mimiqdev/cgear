import { expect, test } from "nsh/test";

import { PROTOCOL_VERSION, type EnvironmentDescriptor, type PairingExchangeResponse } from "../contracts";
import {
  E2E_HTTP_REQ_INFO,
  E2E_HTTP_RESP_INFO,
  E2E_PAIRING_REQ_INFO,
  E2E_PAIRING_RESP_INFO,
  E2E_WS_C2S_INFO,
  E2E_WS_HELLO_INFO,
  E2E_WS_S2C_INFO,
  HttpE2eClientSession,
  WsE2eClientSession,
  base64UrlDecode,
  base64UrlEncode,
  buildWsSeqNonce,
  derivePairingKeys,
  encryptHttpTunnel,
  encryptPairingExchange,
  isE2eCryptoAvailable,
  type E2eEnvelope,
  type E2eHttpRequest,
  type E2eHttpResponse,
  type E2eWsDataFrame,
} from "./e2eCrypto";
import {
  aes256GcmDecrypt,
  aes256GcmDecryptPrepared,
  aes256GcmEncrypt,
  aes256GcmEncryptPrepared,
  constantTimeEqual,
  hkdfExtract,
  hkdfExpand,
  prepareAes256GcmKey,
  hkdfSha256,
  hmacSha256,
  sha256,
  x25519,
  x25519PublicKey,
  x25519SharedSecret,
} from "./e2eCryptoFallback";
import {
  clearAllRegisteredServerPublicKeys,
  exchangePairingCode,
  fetchProviders,
  registerServerPublicKey,
} from "./rpcClient";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length % 2 !== 0) throw new Error("Odd hex length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function toBuf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function makeDescriptor(environmentId: string, serverPublicKey: string): EnvironmentDescriptor {
  return {
    environmentId,
    name: "LAN Host",
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    listenAddr: "192.168.6.155:7319",
    requiresPairing: true,
    serverPublicKey,
    providers: [],
  };
}

/** Temporarily replaces `globalThis.crypto` with a CSPRNG-only stub (no `crypto.subtle`). */
async function withCryptoSubtleDisabled<T>(fn: () => Promise<T>): Promise<T> {
  const originalCrypto = globalThis.crypto;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const getRandomValues = originalCrypto.getRandomValues.bind(originalCrypto);
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    writable: true,
    value: { getRandomValues, subtle: undefined },
  });
  try {
    return await fn();
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(globalThis, "crypto", descriptor);
    } else {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        writable: true,
        value: originalCrypto,
      });
    }
  }
}

/** Temporarily replaces `globalThis.crypto.subtle` with an object that lacks X25519 support. */
async function withSubtleWithoutX25519<T>(fn: () => Promise<T>): Promise<T> {
  const originalCrypto = globalThis.crypto;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const getRandomValues = originalCrypto.getRandomValues.bind(originalCrypto);
  const notSupported = () => {
    const err = new Error("The requested algorithm (X25519) is not supported.");
    err.name = "NotSupportedError";
    return Promise.reject(err);
  };
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    writable: true,
    value: {
      getRandomValues,
      subtle: {
        generateKey: notSupported,
        exportKey: notSupported,
        importKey: notSupported,
        deriveBits: notSupported,
        deriveKey: notSupported,
        encrypt: notSupported,
        decrypt: notSupported,
      },
    },
  });
  try {
    return await fn();
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(globalThis, "crypto", descriptor);
    } else {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        writable: true,
        value: originalCrypto,
      });
    }
  }
}

type TestCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

async function nativeGenerateX25519(): Promise<{
  privateKey: TestCryptoKey;
  publicKeyRaw: Uint8Array;
  publicKeyB64: string;
}> {
  const kp = (await globalThis.crypto.subtle.generateKey(
    { name: "X25519" },
    true,
    ["deriveBits"],
  )) as { publicKey: TestCryptoKey; privateKey: TestCryptoKey };
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", kp.publicKey));
  return { privateKey: kp.privateKey, publicKeyRaw: raw, publicKeyB64: base64UrlEncode(raw) };
}

async function nativeX25519(privateKey: TestCryptoKey, peerPubRaw: Uint8Array): Promise<Uint8Array> {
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

async function nativeHkdfAesKey(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
): Promise<TestCryptoKey> {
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

async function nativeGcmEncrypt(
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

async function nativeGcmDecrypt(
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

// ============================================================================
// RFC 7748 X25519 Official Test Vectors
// ============================================================================

test("X25519 fallback matches RFC 7748 scalar multiplication and DH vectors", () => {
  // RFC 7748 §5.2 Test vector 1
  const s1 = hexToBytes("a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4");
  const u1 = hexToBytes("e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c");
  expect(bytesToHex(x25519(s1, u1))).toBe(
    "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552",
  );

  // RFC 7748 §5.2 MSB masking: setting bit 255 on u-coordinate must produce identical output
  const u1Msb = new Uint8Array(u1);
  u1Msb[31] = u1Msb[31]! | 0x80;
  expect(bytesToHex(x25519(s1, u1Msb))).toBe(
    "c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552",
  );

  // RFC 7748 §5.2 Test vector 2
  const s2 = hexToBytes("4b66e9d4d1b4673c5ad22691957d6af5c11b6421e0ea01d42ca4169e7918ba0d");
  const u2 = hexToBytes("e5210f12786811d3f4b7959d0538ae2c31dbe7106fc03c3efc4cd549c715a493");
  expect(bytesToHex(x25519(s2, u2))).toBe(
    "95cbde9476e8907d7aade45cb4b873f88b595a68799fa152e6f8f7647aac7957",
  );

  // RFC 7748 §5.2 Iterated test vector (1 and 10 iterations inside NSH QuickJS;
  // full 1,000-iteration vector verified in Node 26).
  let k: Uint8Array = new Uint8Array(32);
  let u: Uint8Array = new Uint8Array(32);
  k[0] = 9;
  u[0] = 9;
  for (let i = 0; i < 10; i += 1) {
    const nextK = x25519(k, u);
    u = k;
    k = nextK;
    if (i === 0) {
      expect(bytesToHex(k)).toBe(
        "422c8e7a6227d7bca1350b3e2bb7279f7897b87bb6854b783c60e80311ae3079",
      );
    }
  }
  expect(bytesToHex(k)).toBe(
    "7b96f292a115e83e78560105869c00b0f4fb2cd10e385b8c64bf047b0c0e1113",
  );

  // RFC 7748 §6.1 Alice and Bob Diffie-Hellman exchange
  const alicePriv = hexToBytes("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
  const alicePubExpected = "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a";
  const bobPriv = hexToBytes("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb");
  const bobPubExpected = "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f";
  const sharedExpected = "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742";

  const alicePub = x25519PublicKey(alicePriv);
  const bobPub = x25519PublicKey(bobPriv);
  expect(bytesToHex(alicePub)).toBe(alicePubExpected);
  expect(bytesToHex(bobPub)).toBe(bobPubExpected);
  expect(bytesToHex(x25519SharedSecret(alicePriv, bobPub))).toBe(sharedExpected);
  expect(bytesToHex(x25519SharedSecret(bobPriv, alicePub))).toBe(sharedExpected);

  // All-zero and low-order points must fail closed in x25519SharedSecret
  const zeroPoint = new Uint8Array(32);
  const onePoint = new Uint8Array(32);
  onePoint[0] = 1;
  expect(() => x25519SharedSecret(alicePriv, zeroPoint)).toThrow();
  expect(() => x25519SharedSecret(alicePriv, onePoint)).toThrow();
  // Low-order point of order 8 from curve25519
  const order8Point = hexToBytes(
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  );
  expect(() => x25519SharedSecret(alicePriv, order8Point)).toThrow();
});

// ============================================================================
// SHA-256, HMAC-SHA256, RFC 5869 HKDF-SHA256 Official Test Vectors
// ============================================================================

test("SHA-256, HMAC-SHA256, and HKDF-SHA256 match FIPS/RFC 5869 test vectors", () => {
  // FIPS 180-4 SHA-256 known answers
  expect(bytesToHex(sha256(new Uint8Array(0)))).toBe(
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  expect(bytesToHex(sha256(encoder.encode("abc")))).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  // RFC 4231 HMAC-SHA256 Test Case 2 ("Jefe" / "what do ya want for nothing?")
  expect(bytesToHex(hmacSha256(encoder.encode("Jefe"), encoder.encode("what do ya want for nothing?")))).toBe(
    "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
  );

  // RFC 5869 Test Case 1 (basic)
  const ikm1 = hexToBytes("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
  const salt1 = hexToBytes("000102030405060708090a0b0c");
  const info1 = hexToBytes("f0f1f2f3f4f5f6f7f8f9");
  const prk1 = hkdfExtract(salt1, ikm1);
  expect(bytesToHex(prk1)).toBe(
    "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5",
  );
  const okm1 = hkdfExpand(prk1, info1, 42);
  expect(bytesToHex(okm1)).toBe(
    "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
  );
  expect(bytesToHex(hkdfSha256(ikm1, salt1, info1, 42))).toBe(bytesToHex(okm1));

  // RFC 5869 Test Case 2 (longer inputs/outputs)
  const ikm2 = Uint8Array.from({ length: 80 }, (_, i) => i);
  const salt2 = Uint8Array.from({ length: 80 }, (_, i) => 0x60 + i);
  const info2 = Uint8Array.from({ length: 80 }, (_, i) => 0xb0 + i);
  const prk2 = hkdfExtract(salt2, ikm2);
  expect(bytesToHex(prk2)).toBe(
    "06a6b88c5853361a06104c9ceb35b45cef760014904671014a193f40c15fc244",
  );
  expect(bytesToHex(hkdfSha256(ikm2, salt2, info2, 82))).toBe(
    "b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c" +
      "59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71" +
      "cc30c58179ec3e87c14c01d5c1f3434f1d87",
  );

  // RFC 5869 Test Case 3 (zero-length salt and info)
  const ikm3 = hexToBytes("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
  const prk3 = hkdfExtract(new Uint8Array(0), ikm3);
  expect(bytesToHex(prk3)).toBe(
    "19ef24a32c717b167f33a91d6f648bdf96596776afdb6377ac434c1c293ccb04",
  );
  expect(bytesToHex(hkdfSha256(ikm3, new Uint8Array(0), new Uint8Array(0), 42))).toBe(
    "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
  );

  // RFC 5869 output length upper bound (255 * 32 = 8160)
  expect(() => hkdfExpand(prk1, info1, 255 * 32 + 1)).toThrow();

  // RFC 5869 §2.3 PRK length lower bound (must be at least HashLen = 32 bytes)
  expect(() => hkdfExpand(new Uint8Array(0), info1, 32)).toThrow();
  expect(() => hkdfExpand(new Uint8Array(16), info1, 32)).toThrow();
  expect(() => hkdfExpand(new Uint8Array(31), info1, 32)).toThrow();
  expect(hkdfExpand(new Uint8Array(32), info1, 32).byteLength).toBe(32);
});

// ============================================================================
// NIST SP 800-38D AES-256-GCM Official Test Vectors
// ============================================================================

test("AES-256-GCM fallback matches NIST SP 800-38D vectors and rejects tampering", () => {
  // Test Case 13: empty plaintext, empty AAD
  const key0 = new Uint8Array(32);
  const iv0 = new Uint8Array(12);
  const out13 = aes256GcmEncrypt(key0, iv0, new Uint8Array(0), new Uint8Array(0));
  expect(bytesToHex(out13)).toBe("530f8afbc74536b9a963b4f1c4cb738b");
  expect(aes256GcmDecrypt(key0, iv0, out13, new Uint8Array(0)).byteLength).toBe(0);

  // Test Case 14: 16-byte zero plaintext, empty AAD
  const out14 = aes256GcmEncrypt(key0, iv0, new Uint8Array(16), new Uint8Array(0));
  expect(bytesToHex(out14)).toBe(
    "cea7403d4d606b6e074ec5d3baf39d18" + "d0d1c8a799996bf0265b98b5d48ab919",
  );
  expect(bytesToHex(aes256GcmDecrypt(key0, iv0, out14, new Uint8Array(0)))).toBe(
    "00".repeat(16),
  );

  // Test Case 15: 64-byte plaintext, empty AAD
  const key15 = hexToBytes("feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308");
  const iv15 = hexToBytes("cafebabefacedbaddecaf888");
  const pt15 = hexToBytes(
    "d9313225f88406e5a55909c5aff5269a" +
      "86a7a9531534f7da2e4c303d8a318a72" +
      "1c3c0c95956809532fcf0e2449a6b525" +
      "b16aedf5aa0de657ba637b391aafd255",
  );
  const ct15Expected =
    "522dc1f099567d07f47f37a32a84427d" +
    "643a8cdcbfe5c0c97598a2bd2555d1aa" +
    "8cb08e48590dbb3da7b08b1056828838" +
    "c5f61e6393ba7a0abcc9f662898015ad";
  const tag15Expected = "b094dac5d93471bdec1a502270e3cc6c";
  const out15 = aes256GcmEncrypt(key15, iv15, pt15, new Uint8Array(0));
  expect(bytesToHex(out15)).toBe(ct15Expected + tag15Expected);
  expect(bytesToHex(aes256GcmDecrypt(key15, iv15, out15, new Uint8Array(0)))).toBe(
    bytesToHex(pt15),
  );

  // Test Case 16: 60-byte non-block-aligned plaintext, 20-byte non-block-aligned AAD
  const pt16 = pt15.subarray(0, 60);
  const aad16 = hexToBytes("feedfacedeadbeeffeedfacedeadbeefabaddad2");
  const ct16Expected =
    "522dc1f099567d07f47f37a32a84427d" +
    "643a8cdcbfe5c0c97598a2bd2555d1aa" +
    "8cb08e48590dbb3da7b08b1056828838" +
    "c5f61e6393ba7a0abcc9f662";
  const tag16Expected = "76fc6ece0f4e1768cddf8853bb2d551b";
  const out16 = aes256GcmEncrypt(key15, iv15, pt16, aad16);
  expect(bytesToHex(out16)).toBe(ct16Expected + tag16Expected);
  expect(bytesToHex(aes256GcmDecrypt(key15, iv15, out16, aad16))).toBe(bytesToHex(pt16));

  // Tampered tag rejected
  const badTag = new Uint8Array(out16);
  badTag[badTag.length - 1] = badTag[badTag.length - 1]! ^ 0x01;
  expect(() => aes256GcmDecrypt(key15, iv15, badTag, aad16)).toThrow();

  // Tampered ciphertext rejected
  const badCt = new Uint8Array(out16);
  badCt[0] = badCt[0]! ^ 0x01;
  expect(() => aes256GcmDecrypt(key15, iv15, badCt, aad16)).toThrow();

  // Tampered AAD rejected
  const badAad = new Uint8Array(aad16);
  badAad[0] = badAad[0]! ^ 0x80;
  expect(() => aes256GcmDecrypt(key15, iv15, out16, badAad)).toThrow();

  // Truncated ciphertext (< 16-byte tag) rejected
  expect(() => aes256GcmDecrypt(key15, iv15, out16.subarray(0, 15), aad16)).toThrow();

  // NIST SP 800-38D §5.2.1.1 message length limit (2^36 - 32 bytes) rejected before allocation
  const oversizedPt = new Uint8Array(0);
  Object.defineProperty(oversizedPt, "byteLength", { value: 68_719_476_705 });
  expect(() => aes256GcmEncrypt(key15, iv15, oversizedPt, aad16)).toThrow();
  const oversizedCt = new Uint8Array(16);
  Object.defineProperty(oversizedCt, "byteLength", { value: 68_719_476_705 + 16 });
  expect(() => aes256GcmDecrypt(key15, iv15, oversizedCt, aad16)).toThrow();

  // Constant-time equality helper checks
  expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
  expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false);
  expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
});

// ============================================================================
// Cross-Interop Tests: Fallback <-> Native crypto.subtle
// ============================================================================

test("AES-256-GCM fallback matches native crypto.subtle across block boundaries", async () => {
  const rawKey = new Uint8Array(32);
  const iv = new Uint8Array(12);
  const aad = encoder.encode("cgear-e2e-v1:http:req");
  globalThis.crypto.getRandomValues(rawKey);
  globalThis.crypto.getRandomValues(iv);
  const nativeKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toBuf(rawKey),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );

  for (const len of [0, 1, 15, 16, 17, 31, 32, 33, 63, 64, 129]) {
    const pt = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) pt[i] = (i * 53 + 17) & 0xff;

    // Fallback encrypt -> Native decrypt
    const fbCt = aes256GcmEncrypt(rawKey, iv, pt, aad);
    const nativePlain = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toBuf(iv), additionalData: toBuf(aad) },
        nativeKey,
        toBuf(fbCt),
      ),
    );
    expect(Array.from(nativePlain)).toEqual(Array.from(pt));

    // Native encrypt -> Fallback decrypt (byte-for-byte identical ciphertext + tag)
    const nativeCt = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toBuf(iv), additionalData: toBuf(aad) },
        nativeKey,
        toBuf(pt),
      ),
    );
    expect(Array.from(fbCt)).toEqual(Array.from(nativeCt));
    expect(Array.from(aes256GcmDecrypt(rawKey, iv, nativeCt, aad))).toEqual(Array.from(pt));
  }
});

test("cross-interop between pure-TS fallback and native crypto.subtle for pairing, HTTP, and WS", async () => {
  const serverStatic = await nativeGenerateX25519();
  const serverEphemeral = await nativeGenerateX25519();

  // 1. Pairing exchange: fallback client <-> native crypto.subtle server
  const pairTx = await withCryptoSubtleDisabled(async () => {
    expect(isE2eCryptoAvailable()).toBe(true);
    return encryptPairingExchange<{ sessionId: string; accessToken: string }>(
      serverStatic.publicKeyB64,
      { code: "LAN123", deviceLabel: "iPad Safari" },
    );
  });
  const pairClientPub = base64UrlDecode(pairTx.envelope.clientPubKey);
  const pairShared = await nativeX25519(serverStatic.privateKey, pairClientPub);
  const pairSalt = concatBytes(pairClientPub, serverStatic.publicKeyRaw);
  const pairReqKey = await nativeHkdfAesKey(pairShared, pairSalt, E2E_PAIRING_REQ_INFO);
  const pairRespKey = await nativeHkdfAesKey(pairShared, pairSalt, E2E_PAIRING_RESP_INFO);
  const pairDecrypted = JSON.parse(
    decoder.decode(
      await nativeGcmDecrypt(
        pairReqKey,
        base64UrlDecode(pairTx.envelope.nonce),
        base64UrlDecode(pairTx.envelope.ciphertext),
        E2E_PAIRING_REQ_INFO,
      ),
    ),
  );
  expect(pairDecrypted).toEqual({ code: "LAN123", deviceLabel: "iPad Safari" });

  const pairRespNonce = new Uint8Array(12);
  globalThis.crypto.getRandomValues(pairRespNonce);
  const pairRespCt = await nativeGcmEncrypt(
    pairRespKey,
    pairRespNonce,
    encoder.encode(JSON.stringify({ sessionId: "s-lan", accessToken: "t-lan" })),
    E2E_PAIRING_RESP_INFO,
  );
  const pairResp = await withCryptoSubtleDisabled(() =>
    pairTx.decryptResponse({
      e2e: 1,
      nonce: base64UrlEncode(pairRespNonce),
      ciphertext: base64UrlEncode(pairRespCt),
    }),
  );
  expect(pairResp).toEqual({ sessionId: "s-lan", accessToken: "t-lan" });

  // 2. HTTP tunnel: fallback client <-> native crypto.subtle server
  const httpTx = await withCryptoSubtleDisabled(() =>
    encryptHttpTunnel(serverStatic.publicKeyB64, {
      method: "POST",
      path: "/api/rpc/dispatch",
      headers: { Authorization: "Bearer t-lan", "content-type": "application/json" },
      body: JSON.stringify({ type: "ping" }),
      bodyEncoding: "utf8",
    }),
  );
  const httpClientPub = base64UrlDecode(httpTx.envelope.clientPubKey);
  const httpShared = await nativeX25519(serverStatic.privateKey, httpClientPub);
  const httpSalt = concatBytes(httpClientPub, serverStatic.publicKeyRaw);
  const httpReqKey = await nativeHkdfAesKey(httpShared, httpSalt, E2E_HTTP_REQ_INFO);
  const httpRespKey = await nativeHkdfAesKey(httpShared, httpSalt, E2E_HTTP_RESP_INFO);
  const httpReq = JSON.parse(
    decoder.decode(
      await nativeGcmDecrypt(
        httpReqKey,
        base64UrlDecode(httpTx.envelope.nonce),
        base64UrlDecode(httpTx.envelope.ciphertext),
        E2E_HTTP_REQ_INFO,
      ),
    ),
  ) as E2eHttpRequest;
  expect(httpReq.headers.Authorization).toBe("Bearer t-lan");
  expect(httpReq.body).toBe(JSON.stringify({ type: "ping" }));

  const httpRespNonce = new Uint8Array(12);
  globalThis.crypto.getRandomValues(httpRespNonce);
  const httpRespBody: E2eHttpResponse = {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok: true }),
    bodyEncoding: "utf8",
  };
  const httpRespCt = await nativeGcmEncrypt(
    httpRespKey,
    httpRespNonce,
    encoder.encode(JSON.stringify(httpRespBody)),
    E2E_HTTP_RESP_INFO,
  );
  const httpResp = await withCryptoSubtleDisabled(() =>
    httpTx.decryptResponse({
      e2e: 1,
      nonce: base64UrlEncode(httpRespNonce),
      ciphertext: base64UrlEncode(httpRespCt),
    }),
  );
  expect(httpResp).toEqual(httpRespBody);

  // 3. WS session: fallback client <-> native crypto.subtle server
  const { session, helloFrame } = await withCryptoSubtleDisabled(async () => {
    const started = await WsE2eClientSession.start(serverStatic.publicKeyB64, "ws-lan-ticket");
    await started.session.completeHandshake(serverEphemeral.publicKeyB64);
    return started;
  });
  const wsClientPub = base64UrlDecode(helloFrame.clientPubKey);
  const wsSharedStatic = await nativeX25519(serverStatic.privateKey, wsClientPub);
  const wsHelloKey = await nativeHkdfAesKey(
    wsSharedStatic,
    concatBytes(wsClientPub, serverStatic.publicKeyRaw),
    E2E_WS_HELLO_INFO,
  );
  const wsHelloPlain = JSON.parse(
    decoder.decode(
      await nativeGcmDecrypt(
        wsHelloKey,
        base64UrlDecode(helloFrame.nonce),
        base64UrlDecode(helloFrame.ciphertext),
        E2E_WS_HELLO_INFO,
      ),
    ),
  );
  expect(wsHelloPlain).toEqual({ ticket: "ws-lan-ticket" });

  const wsSharedFs = await nativeX25519(serverEphemeral.privateKey, wsClientPub);
  const wsIkm = concatBytes(wsSharedStatic, wsSharedFs);
  const wsSalt = concatBytes(
    wsClientPub,
    serverEphemeral.publicKeyRaw,
    serverStatic.publicKeyRaw,
  );
  const kC2s = await nativeHkdfAesKey(wsIkm, wsSalt, E2E_WS_C2S_INFO);
  const kS2c = await nativeHkdfAesKey(wsIkm, wsSalt, E2E_WS_S2C_INFO);

  const c2sFrame = await withCryptoSubtleDisabled(() =>
    session.encryptFrame(JSON.stringify({ type: "ping", ts: 77 })),
  );
  const c2sPlain = await nativeGcmDecrypt(
    kC2s,
    buildWsSeqNonce(c2sFrame.seq),
    base64UrlDecode(c2sFrame.ciphertext),
    `${E2E_WS_C2S_INFO}:${c2sFrame.seq}`,
  );
  expect(JSON.parse(decoder.decode(c2sPlain))).toEqual({ type: "ping", ts: 77 });

  const s2cFrame: E2eWsDataFrame = {
    type: "e2e",
    seq: 0,
    ciphertext: base64UrlEncode(
      await nativeGcmEncrypt(
        kS2c,
        buildWsSeqNonce(0),
        encoder.encode(JSON.stringify({ type: "pong", ts: 77 })),
        `${E2E_WS_S2C_INFO}:0`,
      ),
    ),
  };
  const s2cPlain = await withCryptoSubtleDisabled(() => session.decryptFrame(s2cFrame));
  expect(JSON.parse(s2cPlain)).toEqual({ type: "pong", ts: 77 });

  // 4. Reverse direction: native crypto.subtle client -> fallback server decrypt
  const fbServerPriv = new Uint8Array(32);
  globalThis.crypto.getRandomValues(fbServerPriv);
  const fbServerPub = x25519PublicKey(fbServerPriv);
  const nativeToFbTx = await encryptHttpTunnel(base64UrlEncode(fbServerPub), {
    method: "GET",
    path: "/api/providers",
    headers: { Authorization: "Bearer t-native-to-fb" },
  });
  const n2fClientPub = base64UrlDecode(nativeToFbTx.envelope.clientPubKey);
  const n2fShared = x25519SharedSecret(fbServerPriv, n2fClientPub);
  const n2fSalt = concatBytes(n2fClientPub, fbServerPub);
  const n2fReqKey = hkdfSha256(n2fShared, n2fSalt, E2E_HTTP_REQ_INFO, 32);
  const n2fRespKey = hkdfSha256(n2fShared, n2fSalt, E2E_HTTP_RESP_INFO, 32);
  const n2fReq = JSON.parse(
    decoder.decode(
      aes256GcmDecrypt(
        n2fReqKey,
        base64UrlDecode(nativeToFbTx.envelope.nonce),
        base64UrlDecode(nativeToFbTx.envelope.ciphertext),
        encoder.encode(E2E_HTTP_REQ_INFO),
      ),
    ),
  ) as E2eHttpRequest;
  expect(n2fReq.headers.Authorization).toBe("Bearer t-native-to-fb");

  const n2fRespNonce = new Uint8Array(12);
  globalThis.crypto.getRandomValues(n2fRespNonce);
  const n2fRespBody: E2eHttpResponse = {
    status: 200,
    headers: {},
    body: JSON.stringify({ providers: [] }),
    bodyEncoding: "utf8",
  };
  const n2fRespCt = aes256GcmEncrypt(
    n2fRespKey,
    n2fRespNonce,
    encoder.encode(JSON.stringify(n2fRespBody)),
    encoder.encode(E2E_HTTP_RESP_INFO),
  );
  // Native client decrypts fallback server's response.
  expect(
    await nativeToFbTx.decryptResponse({
      e2e: 1,
      nonce: base64UrlEncode(n2fRespNonce),
      ciphertext: base64UrlEncode(n2fRespCt),
    }),
  ).toEqual(n2fRespBody);

  // 5. Direct derivePairingKeys with Uint8Array fallback private key prefers native CryptoKey
  // when crypto.subtle exists, and returns raw Uint8Array keys when crypto.subtle is absent.
  const fbClientPriv = new Uint8Array(32);
  globalThis.crypto.getRandomValues(fbClientPriv);
  const fbClientPub = x25519PublicKey(fbClientPriv);
  const derivedWithSubtle = await derivePairingKeys(fbClientPriv, fbClientPub, fbServerPub);
  expect(derivedWithSubtle.reqKey instanceof Uint8Array).toBe(false);
  expect(derivedWithSubtle.respKey instanceof Uint8Array).toBe(false);
  const derivedWithoutSubtle = await withCryptoSubtleDisabled(() =>
    derivePairingKeys(fbClientPriv, fbClientPub, fbServerPub),
  );
  expect(derivedWithoutSubtle.reqKey instanceof Uint8Array).toBe(true);
  expect(derivedWithoutSubtle.respKey instanceof Uint8Array).toBe(true);
});

/** Runs `fn` with a custom `crypto.subtle` stub, restoring the original afterwards. */
async function withCustomSubtle<T>(subtleStub: unknown, fn: () => Promise<T>): Promise<T> {
  const originalCrypto = globalThis.crypto;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const getRandomValues = originalCrypto.getRandomValues.bind(originalCrypto);
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    writable: true,
    value: { getRandomValues, subtle: subtleStub },
  });
  try {
    return await fn();
  } finally {
    if (descriptor !== undefined) {
      Object.defineProperty(globalThis, "crypto", descriptor);
    } else {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        writable: true,
        value: originalCrypto,
      });
    }
  }
}

test("prefer native WebCrypto HKDF/AES-GCM when only X25519 or HKDF is missing (symmetric order)", async () => {
  const origSubtle = globalThis.crypto.subtle;
  const notSupported = (algo: string) => {
    const err = new Error(`The requested algorithm (${algo}) is not supported.`);
    err.name = "NotSupportedError";
    return Promise.reject(err);
  };
  const algoName = (alg: unknown): string =>
    typeof alg === "string"
      ? alg
      : typeof alg === "object" && alg !== null && "name" in alg
        ? String((alg as { name?: unknown }).name ?? "")
        : "";

  const serverStatic = await nativeGenerateX25519();
  const serverEphemeral = await nativeGenerateX25519();

  // Case A: Only X25519 is missing -> HKDF and AES-GCM must stay on native crypto.subtle.
  {
    let nativeHkdfCalls = 0;
    let nativeEncryptCalls = 0;
    const subtleNoX25519 = {
      generateKey: (alg: unknown, extractable: boolean, usages: string[]) =>
        algoName(alg).toUpperCase() === "X25519"
          ? notSupported("X25519")
          : origSubtle.generateKey(alg as never, extractable, usages as never),
      exportKey: origSubtle.exportKey.bind(origSubtle),
      importKey: (format: string, keyData: BufferSource, alg: unknown, extractable: boolean, usages: string[]) =>
        algoName(alg).toUpperCase() === "X25519"
          ? notSupported("X25519")
          : origSubtle.importKey(format as never, keyData, alg as never, extractable, usages as never),
      deriveBits: origSubtle.deriveBits.bind(origSubtle),
      deriveKey: (alg: unknown, baseKey: unknown, derivedAlg: unknown, extractable: boolean, usages: string[]) => {
        if (algoName(alg).toUpperCase() === "HKDF") nativeHkdfCalls += 1;
        return origSubtle.deriveKey(alg as never, baseKey as never, derivedAlg as never, extractable, usages as never);
      },
      encrypt: (alg: unknown, key: unknown, data: BufferSource) => {
        nativeEncryptCalls += 1;
        return origSubtle.encrypt(alg as never, key as never, data);
      },
      decrypt: origSubtle.decrypt.bind(origSubtle),
    };

    const tx = await withCustomSubtle(subtleNoX25519, () =>
      encryptHttpTunnel(serverStatic.publicKeyB64, {
        method: "GET",
        path: "/api/providers",
        headers: {},
      }),
    );
    expect(nativeHkdfCalls).toBe(2);
    expect(nativeEncryptCalls).toBe(1);

    // Server decrypts with native crypto.subtle.
    const cPub = base64UrlDecode(tx.envelope.clientPubKey);
    const shared = await nativeX25519(serverStatic.privateKey, cPub);
    const reqKey = await nativeHkdfAesKey(
      shared,
      concatBytes(cPub, serverStatic.publicKeyRaw),
      E2E_HTTP_REQ_INFO,
    );
    const plain = await nativeGcmDecrypt(
      reqKey,
      base64UrlDecode(tx.envelope.nonce),
      base64UrlDecode(tx.envelope.ciphertext),
      E2E_HTTP_REQ_INFO,
    );
    expect(JSON.parse(decoder.decode(plain)).path).toBe("/api/providers");
  }

  // Case B: HKDF is missing, X25519 and AES-GCM exist.
  // Verify WS handshake called FIRST on a fresh subtle object behaves symmetrically with pairing/HTTP.
  const makeSubtleNoHkdf = () => {
    const counts = { nativeAesImports: 0, nativeEncryptCalls: 0 };
    const subtle = {
      generateKey: origSubtle.generateKey.bind(origSubtle),
      exportKey: origSubtle.exportKey.bind(origSubtle),
      importKey: (format: string, keyData: BufferSource, alg: unknown, extractable: boolean, usages: string[]) => {
        const name = algoName(alg).toUpperCase();
        if (name === "HKDF") return notSupported("HKDF");
        if (name === "AES-GCM") counts.nativeAesImports += 1;
        return origSubtle.importKey(format as never, keyData, alg as never, extractable, usages as never);
      },
      deriveBits: origSubtle.deriveBits.bind(origSubtle),
      deriveKey: (alg: unknown, baseKey: unknown, derivedAlg: unknown, extractable: boolean, usages: string[]) =>
        algoName(alg).toUpperCase() === "HKDF"
          ? notSupported("HKDF")
          : origSubtle.deriveKey(alg as never, baseKey as never, derivedAlg as never, extractable, usages as never),
      encrypt: (alg: unknown, key: unknown, data: BufferSource) => {
        counts.nativeEncryptCalls += 1;
        return origSubtle.encrypt(alg as never, key as never, data);
      },
      decrypt: origSubtle.decrypt.bind(origSubtle),
    };
    return { subtle, counts };
  };

  // WS first on fresh subtle object without HKDF.
  {
    const { subtle, counts } = makeSubtleNoHkdf();
    const { session, helloFrame } = await withCustomSubtle(subtle, async () => {
      const started = await WsE2eClientSession.start(serverStatic.publicKeyB64, "ws-no-hkdf");
      await started.session.completeHandshake(serverEphemeral.publicKeyB64);
      return started;
    });
    const frame = await withCustomSubtle(subtle, () =>
      session.encryptFrame(JSON.stringify({ type: "ping", ts: 1 })),
    );
    expect(counts.nativeAesImports).toBe(3); // hello + c2s + s2c imported into native AES-GCM
    expect(counts.nativeEncryptCalls).toBe(2); // hello + c2s frame encrypted natively

    const cPub = base64UrlDecode(helloFrame.clientPubKey);
    const sStatic = await nativeX25519(serverStatic.privateKey, cPub);
    const sFs = await nativeX25519(serverEphemeral.privateKey, cPub);
    const kC2s = await nativeHkdfAesKey(
      concatBytes(sStatic, sFs),
      concatBytes(cPub, serverEphemeral.publicKeyRaw, serverStatic.publicKeyRaw),
      E2E_WS_C2S_INFO,
    );
    const decrypted = await nativeGcmDecrypt(
      kC2s,
      buildWsSeqNonce(frame.seq),
      base64UrlDecode(frame.ciphertext),
      `${E2E_WS_C2S_INFO}:${frame.seq}`,
    );
    expect(JSON.parse(decoder.decode(decrypted))).toEqual({ type: "ping", ts: 1 });
  }

  // Pairing first on fresh subtle object without HKDF.
  {
    const { subtle, counts } = makeSubtleNoHkdf();
    const pairTx = await withCustomSubtle(subtle, () =>
      encryptPairingExchange(serverStatic.publicKeyB64, { code: "NOHKDF", deviceLabel: "Test" }),
    );
    expect(counts.nativeAesImports).toBe(2); // reqKey + respKey imported into native AES-GCM
    expect(counts.nativeEncryptCalls).toBe(1);

    const cPub = base64UrlDecode(pairTx.envelope.clientPubKey);
    const sStatic = await nativeX25519(serverStatic.privateKey, cPub);
    const reqKey = await nativeHkdfAesKey(
      sStatic,
      concatBytes(cPub, serverStatic.publicKeyRaw),
      E2E_PAIRING_REQ_INFO,
    );
    const decrypted = await nativeGcmDecrypt(
      reqKey,
      base64UrlDecode(pairTx.envelope.nonce),
      base64UrlDecode(pairTx.envelope.ciphertext),
      E2E_PAIRING_REQ_INFO,
    );
    expect(JSON.parse(decoder.decode(decrypted))).toEqual({ code: "NOHKDF", deviceLabel: "Test" });
  }
});

test("simulated plain-HTTP LAN IP (crypto.subtle undefined) supports pairing and HTTP RPC", async () => {
  const serverPriv = new Uint8Array(32);
  globalThis.crypto.getRandomValues(serverPriv);
  const serverPub = x25519PublicKey(serverPriv);
  const serverPubB64 = base64UrlEncode(serverPub);
  const lanUrl = "http://192.168.6.155:7319";
  registerServerPublicKey(lanUrl, serverPubB64);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const envelope = JSON.parse(String(init?.body)) as E2eEnvelope;
    const isPairing = url.endsWith("/api/pairing/exchange");
    const reqInfo = isPairing ? E2E_PAIRING_REQ_INFO : E2E_HTTP_REQ_INFO;
    const respInfo = isPairing ? E2E_PAIRING_RESP_INFO : E2E_HTTP_RESP_INFO;
    const clientPub = base64UrlDecode(envelope.clientPubKey);
    const shared = x25519SharedSecret(serverPriv, clientPub);
    const salt = concatBytes(clientPub, serverPub);
    const reqKey = hkdfSha256(shared, salt, reqInfo, 32);
    const respKey = hkdfSha256(shared, salt, respInfo, 32);
    const plain = aes256GcmDecrypt(
      reqKey,
      base64UrlDecode(envelope.nonce),
      base64UrlDecode(envelope.ciphertext),
      encoder.encode(reqInfo),
    );
    const reqObj = JSON.parse(decoder.decode(plain));
    const respPayload = isPairing
      ? ({
          sessionId: "sess-ipad",
          accessToken: "tok-ipad",
          scopes: ["orchestration:read"],
          maxRuntimeMode: "full-access",
          expiresAt: "2027-01-01T00:00:00Z",
          environment: makeDescriptor("env-lan", serverPubB64),
        } satisfies PairingExchangeResponse)
      : ({
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            providers: [{ instanceId: "pi", label: "Pi" }],
          }),
          bodyEncoding: "utf8",
        } satisfies E2eHttpResponse);
    expect(isPairing ? reqObj.deviceLabel : reqObj.path).toBe(
      isPairing ? "iPad" : "/api/providers",
    );
    const respNonce = new Uint8Array(12);
    globalThis.crypto.getRandomValues(respNonce);
    const respCt = aes256GcmEncrypt(
      respKey,
      respNonce,
      encoder.encode(JSON.stringify(respPayload)),
      encoder.encode(respInfo),
    );
    return new Response(
      JSON.stringify({
        e2e: 1,
        nonce: base64UrlEncode(respNonce),
        ciphertext: base64UrlEncode(respCt),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    await withCryptoSubtleDisabled(async () => {
      expect(isE2eCryptoAvailable()).toBe(true);
      const paired = await exchangePairingCode(
        lanUrl,
        { code: "654321", deviceLabel: "iPad" },
        serverPubB64,
      );
      expect(paired.accessToken).toBe("tok-ipad");
      const providers = await fetchProviders(lanUrl, paired.accessToken);
      expect(providers.length).toBe(1);
      expect(providers[0]?.instanceId).toBe("pi");
    });

    // Also verify transparent fallback when crypto.subtle exists but lacks X25519 (older Safari).
    await withSubtleWithoutX25519(async () => {
      expect(isE2eCryptoAvailable()).toBe(true);
      const paired = await exchangePairingCode(
        lanUrl,
        { code: "654321", deviceLabel: "iPad" },
        serverPubB64,
      );
      expect(paired.sessionId).toBe("sess-ipad");
      const providers = await fetchProviders(lanUrl, paired.accessToken);
      expect(providers[0]?.instanceId).toBe("pi");
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearAllRegisteredServerPublicKeys();
  }
});

test("prepared AES-256-GCM key matches one-shot output, rejects tampering, and zeroes on dispose", async () => {
  const key = new Uint8Array(32).map((_, i) => (i * 19 + 5) & 0xff);
  const iv = new Uint8Array(12).map((_, i) => (i * 11 + 2) & 0xff);
  const aad = encoder.encode("cgear-e2e-v1:ws:c2s:42");
  const prepared = prepareAes256GcmKey(key);

  for (const len of [0, 1, 15, 16, 17, 64, 257, 1024]) {
    const pt = new Uint8Array(len).map((_, i) => (i * 31 + len) & 0xff);
    const ctOneShot = aes256GcmEncrypt(key, iv, pt, aad);
    const ctPrepared = aes256GcmEncryptPrepared(prepared, iv, pt, aad);
    expect(ctPrepared).toEqual(ctOneShot);
    expect(aes256GcmDecryptPrepared(prepared, iv, ctPrepared, aad)).toEqual(pt);

    const tampered = ctPrepared.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01;
    expect(() => aes256GcmDecryptPrepared(prepared, iv, tampered, aad)).toThrow();
  }

  prepared.dispose();
  expect(prepared.disposed).toBe(true);
  expect(prepared.rk.every((w) => w === 0)).toBe(true);
  expect(prepared.h.every((w) => w === 0)).toBe(true);
  expect(prepared.ghashTable.every((w) => w === 0)).toBe(true);
  expect(() => aes256GcmEncryptPrepared(prepared, iv, new Uint8Array(4), aad)).toThrow();

  // HttpE2eClientSession defers key zeroing until in-flight decryptResponse finishes.
  const reqKey = new Uint8Array(32).fill(0x21);
  const respKey = new Uint8Array(32).fill(0x42);
  const session = new HttpE2eClientSession("sess-1", reqKey, respKey);
  const tx = await session.encryptRequest({
    method: "GET",
    path: "/api/health",
    headers: {},
    body: "",
    bodyEncoding: "utf8",
  });
  expect(tx).not.toBeNull();
  session.dispose();
  expect(session.isUsable()).toBe(false);
  expect(await session.encryptRequest({
    method: "GET",
    path: "/api/health",
    headers: {},
    body: "",
    bodyEncoding: "utf8",
  })).toBeNull();

  const respAad = encoder.encode("cgear-e2e-v2:http:resp:sess-1:0:GET:/api/health");
  const respBody = JSON.stringify({
    status: 200,
    headers: {},
    body: "ok",
    bodyEncoding: "utf8",
  } satisfies E2eHttpResponse);
  const respCt = aes256GcmEncrypt(
    new Uint8Array(32).fill(0x42),
    buildWsSeqNonce(0),
    encoder.encode(respBody),
    respAad,
  );
  const decrypted = await tx!.decryptResponse({
    e2e: 2,
    sessionId: "sess-1",
    seq: 0,
    ciphertext: base64UrlEncode(respCt),
  });
  expect(decrypted.body).toBe("ok");
  expect(reqKey.every((b) => b === 0)).toBe(true);
  expect(respKey.every((b) => b === 0)).toBe(true);

  // Calling release() when an encrypted HTTP request fails before decryptResponse() also zeroes keys.
  const failReqKey = new Uint8Array(32).fill(0x33);
  const failRespKey = new Uint8Array(32).fill(0x55);
  const failSession = new HttpE2eClientSession("sess-fail", failReqKey, failRespKey);
  const failTx = await failSession.encryptRequest({
    method: "GET",
    path: "/api/fail",
    headers: {},
    body: "",
    bodyEncoding: "utf8",
  });
  expect(failTx).not.toBeNull();
  failSession.dispose();
  expect(failReqKey.every((b) => b === 0)).toBe(false);
  failTx!.release();
  failTx!.release(); // idempotent
  expect(failReqKey.every((b) => b === 0)).toBe(true);
  expect(failRespKey.every((b) => b === 0)).toBe(true);
});
