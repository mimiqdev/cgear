/**
 * Application-layer End-to-End Encrypted Transport (X25519 + HKDF-SHA256 + AES-256-GCM)
 * matching `crates/cgear-server/src/e2e.rs` byte-for-byte.
 *
 * Uses built-in WebCrypto (`crypto.subtle`) when available with X25519 support,
 * and falls back transparently to pure-TS `e2eCryptoFallback.ts` when
 * `crypto.subtle` is missing (e.g. plain-HTTP LAN URLs in browsers) or lacks
 * specific algorithms (X25519, HKDF, or AES-GCM). Only `crypto.getRandomValues`
 * is strictly required. All keys, nonces, and ciphertexts are encoded as
 * base64url WITHOUT padding.
 *
 * Threat model: plain-HTTP browser delivery protects API/WS traffic against
 * passive eavesdropping only; use HTTPS / Tailscale Serve or the native app
 * when active MitM defense of the delivered client bundle is required.
 */

import {
  aes256GcmDecrypt,
  aes256GcmDecryptPrepared,
  aes256GcmEncrypt,
  aes256GcmEncryptPrepared,
  hkdfSha256,
  prepareAes256GcmKey,
  x25519PublicKey,
  x25519SharedSecret,
  type PreparedAes256GcmKey,
} from "./e2eCryptoFallback";

export const E2E_VERSION = 1;
export const E2E_SESSION_VERSION = 2;

export const E2E_PAIRING_REQ_INFO = "cgear-e2e-v1:pairing:req";
export const E2E_PAIRING_RESP_INFO = "cgear-e2e-v1:pairing:resp";
export const E2E_HTTP_REQ_INFO = "cgear-e2e-v1:http:req";
export const E2E_HTTP_RESP_INFO = "cgear-e2e-v1:http:resp";
export const E2E_HTTP_SESS_ID_INFO = "cgear-e2e-v2:http-sess:id";
export const E2E_HTTP_SESS_REQ_INFO = "cgear-e2e-v2:http-sess:req";
export const E2E_HTTP_SESS_RESP_INFO = "cgear-e2e-v2:http-sess:resp";
export const E2E_WS_HELLO_INFO = "cgear-e2e-v1:ws:hello";
export const E2E_WS_C2S_INFO = "cgear-e2e-v1:ws:c2s";
export const E2E_WS_S2C_INFO = "cgear-e2e-v1:ws:s2c";

export const HTTP_E2E_SESSION_TTL_MS = 9 * 60_000;
export const HTTP_E2E_SESSION_MAX_USES = 1024;

const X25519_KEY_BYTES = 32;
const AES_GCM_NONCE_BYTES = 12;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_CODES = new Uint8Array(64);
const B64URL_DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
  const code = B64URL_ALPHABET.charCodeAt(i);
  B64URL_CODES[i] = code;
  B64URL_DECODE_TABLE[code] = i;
}
// Multiple of 3 so chunked btoa emits no mid-stream padding.
const B64_ENCODE_CHUNK_BYTES = 16_383;

const B64_STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_STD_DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_STD_ALPHABET.length; i += 1) {
  B64_STD_DECODE_TABLE[B64_STD_ALPHABET.charCodeAt(i)] = i;
}

export interface E2eEnvelope {
  e2e: 1;
  clientPubKey: string;
  nonce: string;
  ciphertext: string;
  establishSession?: boolean;
}

export interface E2eResponseEnvelope {
  e2e: 1;
  nonce: string;
  ciphertext: string;
  clientPubKey?: string;
  sessionId?: string;
}

export interface E2eSessionRequestEnvelope {
  e2e: 2;
  sessionId: string;
  seq: number;
  ciphertext: string;
}

export interface E2eSessionResponseEnvelope {
  e2e: 2;
  sessionId: string;
  seq: number;
  ciphertext: string;
}

export interface E2eHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  bodyEncoding?: "utf8" | "base64";
}

export interface E2eHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyEncoding: "utf8" | "base64";
}

export interface E2eWsHelloFrame {
  type: "e2eHello";
  clientPubKey: string;
  nonce: string;
  ciphertext: string;
}

export interface E2eWsReadyFrame {
  type: "e2eReady";
  serverEphemeralPubKey: string;
}

export interface E2eWsDataFrame {
  type: "e2e";
  seq: number;
  ciphertext: string;
}

type NativeCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;
type NativeSubtleCrypto = typeof globalThis.crypto.subtle;

export type E2eCryptoKey = NativeCryptoKey | Uint8Array;

interface E2eCryptoKeyPair {
  publicKey: NativeCryptoKey;
  privateKey: NativeCryptoKey;
}

export interface E2eDerivedKeys {
  reqKey: E2eCryptoKey;
  respKey: E2eCryptoKey;
}

export interface E2eEncryptedExchange<TResp> {
  envelope: E2eEnvelope;
  decryptResponse(respEnvelope: unknown): Promise<TResp>;
}

/** Raised when a pinned `serverPublicKey` requires E2E transport but `crypto.getRandomValues` is unavailable. */
export class E2eCryptoUnavailableError extends Error {
  constructor(
    message = "End-to-end encryption is unavailable because crypto.getRandomValues is missing.",
  ) {
    super(message);
    this.name = "E2eCryptoUnavailableError";
  }
}

const unsupportedX25519Subtle = new WeakSet<object>();
const unsupportedHkdfSubtle = new WeakSet<object>();
const unsupportedAesGcmSubtle = new WeakSet<object>();

function getRandomValuesFn(): ((buf: Uint8Array) => Uint8Array) | null {
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: unknown } }).crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    return null;
  }
  return (buf: Uint8Array) =>
    (cryptoObj as { getRandomValues: (array: Uint8Array) => Uint8Array }).getRandomValues(buf);
}

function getSubtle(): NativeSubtleCrypto | null {
  const cryptoObj = (globalThis as { crypto?: { subtle?: unknown } }).crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    return null;
  }
  return cryptoObj.subtle as NativeSubtleCrypto;
}

function canUseSubtleX25519(): NativeSubtleCrypto | null {
  const subtle = getSubtle();
  if (subtle === null || unsupportedX25519Subtle.has(subtle)) {
    return null;
  }
  return subtle;
}

function canUseSubtleHkdf(): NativeSubtleCrypto | null {
  const subtle = getSubtle();
  if (subtle === null || unsupportedHkdfSubtle.has(subtle)) {
    return null;
  }
  return subtle;
}

function canUseSubtleAesGcm(): NativeSubtleCrypto | null {
  const subtle = getSubtle();
  if (subtle === null || unsupportedAesGcmSubtle.has(subtle)) {
    return null;
  }
  return subtle;
}

function isAlgorithmUnsupportedError(error: unknown, pattern: RegExp): boolean {
  if (typeof error !== "object" || error === null) return false;
  const err = error as { name?: unknown; message?: unknown };
  if (err.name === "NotSupportedError") return true;
  if (err.name === "TypeError" && typeof err.message === "string" && pattern.test(err.message)) {
    return true;
  }
  return false;
}

function isX25519UnsupportedError(error: unknown): boolean {
  return isAlgorithmUnsupportedError(error, /x25519|algorithm|not supported|unsupported/i);
}

function isHkdfUnsupportedError(error: unknown): boolean {
  return isAlgorithmUnsupportedError(error, /hkdf|aes-gcm|algorithm|not supported|unsupported/i);
}

function isAesGcmUnsupportedError(error: unknown): boolean {
  return isAlgorithmUnsupportedError(error, /aes-gcm|algorithm|not supported|unsupported/i);
}

function isRawKeyBytes(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) &&
      Object.prototype.toString.call(value) === "[object Uint8Array]")
  );
}

function isNativeCryptoKey(key: E2eCryptoKey): key is NativeCryptoKey {
  return !isRawKeyBytes(key);
}

/**
 * Returns true when CSPRNG (`crypto.getRandomValues`) is available.
 * When `crypto.subtle` is missing or lacks X25519 (e.g. plain-HTTP LAN IPs),
 * operations transparently use the pure-TS `e2eCryptoFallback` implementation.
 */
export function isE2eCryptoAvailable(): boolean {
  return getRandomValuesFn() !== null;
}

/** Encodes raw bytes as unpadded base64url (`-` and `_`, no `=`). */
export function base64UrlEncode(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return "";
  if (typeof btoa === "function") {
    const parts: string[] = [];
    for (let i = 0; i < len; i += B64_ENCODE_CHUNK_BYTES) {
      const end = Math.min(i + B64_ENCODE_CHUNK_BYTES, len);
      const bin = String.fromCharCode.apply(null, bytes.subarray(i, end) as unknown as number[]);
      parts.push(btoa(bin));
    }
    return parts.join("").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  const parts: string[] = [];
  const charChunk = new Uint16Array((B64_ENCODE_CHUNK_BYTES / 3) * 4);
  let i = 0;
  while (i < len) {
    const end = Math.min(i + B64_ENCODE_CHUNK_BYTES, len);
    let pos = 0;
    while (i + 2 < end) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      charChunk[pos++] = B64URL_CODES[(n >>> 18) & 63]!;
      charChunk[pos++] = B64URL_CODES[(n >>> 12) & 63]!;
      charChunk[pos++] = B64URL_CODES[(n >>> 6) & 63]!;
      charChunk[pos++] = B64URL_CODES[n & 63]!;
      i += 3;
    }
    const rem = end - i;
    if (rem === 1) {
      const n = bytes[i]! << 16;
      charChunk[pos++] = B64URL_CODES[(n >>> 18) & 63]!;
      charChunk[pos++] = B64URL_CODES[(n >>> 12) & 63]!;
      i += 1;
    } else if (rem === 2) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
      charChunk[pos++] = B64URL_CODES[(n >>> 18) & 63]!;
      charChunk[pos++] = B64URL_CODES[(n >>> 12) & 63]!;
      charChunk[pos++] = B64URL_CODES[(n >>> 6) & 63]!;
      i += 2;
    }
    parts.push(String.fromCharCode.apply(null, charChunk.subarray(0, pos) as unknown as number[]));
  }
  return parts.join("");
}

/** Decodes unpadded base64url (`-` and `_`, no `=`) into raw bytes. */
export function base64UrlDecode(input: string): Uint8Array {
  if (typeof input !== "string") {
    throw new Error("Base64url input must be a string.");
  }
  const len = input.length;
  if (len === 0) return new Uint8Array(0);
  const rem = len & 3;
  if (rem === 1) {
    throw new Error("Invalid base64url length.");
  }
  const outLen = (len >>> 2) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);
  const table = B64URL_DECODE_TABLE;
  let outPos = 0;
  let i = 0;
  const fullEnd = len - rem;
  while (i < fullEnd) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    const c3 = input.charCodeAt(i + 3);
    if ((c0 | c1 | c2 | c3) >= 128) {
      throw new Error("Invalid base64 character.");
    }
    const v0 = table[c0]!;
    const v1 = table[c1]!;
    const v2 = table[c2]!;
    const v3 = table[c3]!;
    if ((v0 | v1 | v2 | v3) < 0) {
      throw new Error("Invalid base64 character.");
    }
    out[outPos++] = (v0 << 2) | (v1 >>> 4);
    out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
    out[outPos++] = ((v2 & 0x03) << 6) | v3;
    i += 4;
  }
  if (rem === 2) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    if ((c0 | c1) >= 128) {
      throw new Error("Invalid base64 character.");
    }
    const v0 = table[c0]!;
    const v1 = table[c1]!;
    if ((v0 | v1) < 0) {
      throw new Error("Invalid base64 character.");
    }
    if ((v1 & 0x0f) !== 0) {
      throw new Error("Invalid non-canonical base64url trailing bits.");
    }
    out[outPos++] = (v0 << 2) | (v1 >>> 4);
  } else if (rem === 3) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    if ((c0 | c1 | c2) >= 128) {
      throw new Error("Invalid base64 character.");
    }
    const v0 = table[c0]!;
    const v1 = table[c1]!;
    const v2 = table[c2]!;
    if ((v0 | v1 | v2) < 0) {
      throw new Error("Invalid base64 character.");
    }
    if ((v2 & 0x03) !== 0) {
      throw new Error("Invalid non-canonical base64url trailing bits.");
    }
    out[outPos++] = (v0 << 2) | (v1 >>> 4);
    out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >>> 2);
  }
  return out;
}

/** Decodes standard base64 (used only for HTTP tunnel `bodyEncoding: "base64"` payloads). */
export function base64Decode(input: string): Uint8Array {
  const cleaned = input.replace(/=+$/, "");
  const len = cleaned.length;
  if (len === 0) return new Uint8Array(0);
  if (len % 4 === 1) {
    throw new Error("Invalid base64 length.");
  }
  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let i = 0;
  while (i < len) {
    const c0 = decodeBase64Char(cleaned, i, B64_STD_DECODE_TABLE);
    const c1 = decodeBase64Char(cleaned, i + 1, B64_STD_DECODE_TABLE);
    const rem = len - i;
    if (rem === 2) {
      out[outPos++] = (c0 << 2) | (c1 >>> 4);
      break;
    }
    const c2 = decodeBase64Char(cleaned, i + 2, B64_STD_DECODE_TABLE);
    if (rem === 3) {
      out[outPos++] = (c0 << 2) | (c1 >>> 4);
      out[outPos++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
      break;
    }
    const c3 = decodeBase64Char(cleaned, i + 3, B64_STD_DECODE_TABLE);
    out[outPos++] = (c0 << 2) | (c1 >>> 4);
    out[outPos++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    out[outPos++] = ((c2 & 0x03) << 6) | c3;
    i += 4;
  }
  return out;
}

function decodeBase64Char(input: string, index: number, table: Int16Array): number {
  const code = input.charCodeAt(index);
  if (code >= table.length) {
    throw new Error("Invalid base64 character.");
  }
  const value = table[code]!;
  if (value === -1) {
    throw new Error("Invalid base64 character.");
  }
  return value;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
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

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    acc |= bytes[i]!;
  }
  return acc === 0;
}

function decodeX25519PublicKey(b64: string, label: string): Uint8Array {
  const raw = base64UrlDecode(b64);
  if (raw.byteLength !== X25519_KEY_BYTES) {
    throw new Error(`Invalid ${label} length: expected ${X25519_KEY_BYTES} bytes, got ${raw.byteLength}.`);
  }
  if (isAllZero(raw)) {
    throw new Error(`Invalid ${label}: all-zero X25519 public key rejected.`);
  }
  return raw;
}

function randomBytes(length: number): Uint8Array {
  const getRandom = getRandomValuesFn();
  if (getRandom === null) {
    throw new E2eCryptoUnavailableError();
  }
  const buf = new Uint8Array(length);
  getRandom(buf);
  return buf;
}

function randomNonce12(): Uint8Array {
  return randomBytes(AES_GCM_NONCE_BYTES);
}

/** Builds a 12-byte deterministic nonce: 4 zero bytes + 8-byte big-endian uint64 `seq`. */
export function buildWsSeqNonce(seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`Invalid WebSocket E2E sequence number: ${seq}.`);
  }
  const nonce = new Uint8Array(AES_GCM_NONCE_BYTES);
  const view = new DataView(nonce.buffer);
  const hi = Math.floor(seq / 0x1_0000_0000);
  const lo = seq >>> 0;
  view.setUint32(4, hi, false);
  view.setUint32(8, lo, false);
  return nonce;
}

function generateFallbackX25519KeyPair(): { privateKey: Uint8Array; publicKeyRaw: Uint8Array } {
  const privateKey = randomBytes(X25519_KEY_BYTES);
  const publicKeyRaw = x25519PublicKey(privateKey);
  return { privateKey, publicKeyRaw };
}

async function generateX25519KeyPair(
  forceFallback = false,
): Promise<{ privateKey: E2eCryptoKey; publicKeyRaw: Uint8Array; subtleUsed: NativeSubtleCrypto | null }> {
  const subtle = forceFallback ? null : canUseSubtleX25519();
  if (subtle !== null) {
    try {
      const keyPair = (await subtle.generateKey(
        { name: "X25519" },
        false,
        ["deriveBits"],
      )) as E2eCryptoKeyPair;
      const pubRawBuf = await subtle.exportKey("raw", keyPair.publicKey);
      const publicKeyRaw = new Uint8Array(pubRawBuf);
      if (publicKeyRaw.byteLength !== X25519_KEY_BYTES) {
        throw new Error(`Unexpected X25519 public key length: ${publicKeyRaw.byteLength}.`);
      }
      return { privateKey: keyPair.privateKey, publicKeyRaw, subtleUsed: subtle };
    } catch (error) {
      if (!isX25519UnsupportedError(error)) {
        throw error;
      }
      unsupportedX25519Subtle.add(subtle);
    }
  }
  const fallback = generateFallbackX25519KeyPair();
  return { privateKey: fallback.privateKey, publicKeyRaw: fallback.publicKeyRaw, subtleUsed: null };
}

async function deriveSharedSecret(
  privateKey: E2eCryptoKey,
  peerPublicKeyRaw: Uint8Array,
): Promise<Uint8Array> {
  if (peerPublicKeyRaw.byteLength !== X25519_KEY_BYTES) {
    throw new Error(`Invalid X25519 peer public key length: ${peerPublicKeyRaw.byteLength}.`);
  }
  if (isAllZero(peerPublicKeyRaw)) {
    throw new Error("All-zero X25519 peer public key rejected.");
  }
  if (!isNativeCryptoKey(privateKey)) {
    return x25519SharedSecret(privateKey, peerPublicKeyRaw);
  }
  const subtle = getSubtle();
  if (subtle === null) {
    throw new E2eCryptoUnavailableError(
      "End-to-end encryption key requires WebCrypto (crypto.subtle), which is unavailable.",
    );
  }
  const peerKey = await subtle.importKey(
    "raw",
    toArrayBuffer(peerPublicKeyRaw),
    { name: "X25519" },
    false,
    [],
  );
  const sharedBuf = await subtle.deriveBits(
    { name: "X25519", public: peerKey },
    privateKey,
    X25519_KEY_BYTES * 8,
  );
  const shared = new Uint8Array(sharedBuf);
  if (shared.byteLength !== X25519_KEY_BYTES || isAllZero(shared)) {
    throw new Error("X25519 shared secret is invalid (all-zero or wrong length).");
  }
  return shared;
}

async function deriveAesGcmKey(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
): Promise<E2eCryptoKey> {
  // Prefer native WebCrypto HKDF + AES-GCM whenever available, independently of X25519 support.
  const hkdfSubtle = canUseSubtleHkdf();
  if (hkdfSubtle !== null && canUseSubtleAesGcm() === hkdfSubtle) {
    try {
      const baseKey = await hkdfSubtle.importKey(
        "raw",
        toArrayBuffer(ikm),
        "HKDF",
        false,
        ["deriveKey"],
      );
      return await hkdfSubtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: toArrayBuffer(salt),
          info: toArrayBuffer(textEncoder.encode(info)),
        },
        baseKey,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    } catch (error) {
      if (!isHkdfUnsupportedError(error)) {
        throw error;
      }
      unsupportedHkdfSubtle.add(hkdfSubtle);
    }
  }

  const rawKey = hkdfSha256(ikm, salt, info, 32);
  // If WebCrypto lacks HKDF but still supports AES-GCM, import into a native CryptoKey.
  const aesSubtle = canUseSubtleAesGcm();
  if (aesSubtle !== null) {
    try {
      const nativeKey = await aesSubtle.importKey(
        "raw",
        toArrayBuffer(rawKey),
        { name: "AES-GCM" },
        false,
        ["encrypt", "decrypt"],
      );
      rawKey.fill(0);
      return nativeKey;
    } catch (error) {
      if (!isAesGcmUnsupportedError(error)) {
        rawKey.fill(0);
        throw error;
      }
      unsupportedAesGcmSubtle.add(aesSubtle);
    }
  }
  return rawKey;
}

async function aesGcmEncrypt(
  key: E2eCryptoKey,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: string,
  prepared: PreparedAes256GcmKey | null = null,
): Promise<Uint8Array> {
  if (nonce.byteLength !== AES_GCM_NONCE_BYTES) {
    throw new Error(`Invalid AES-GCM nonce length: ${nonce.byteLength}.`);
  }
  if (!isNativeCryptoKey(key)) {
    const aadBytes = textEncoder.encode(aad);
    return prepared !== null
      ? aes256GcmEncryptPrepared(prepared, nonce, plaintext, aadBytes)
      : aes256GcmEncrypt(key, nonce, plaintext, aadBytes);
  }
  const subtle = getSubtle();
  if (subtle === null) {
    throw new E2eCryptoUnavailableError(
      "End-to-end encryption key requires WebCrypto (crypto.subtle), which is unavailable.",
    );
  }
  const buf = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(textEncoder.encode(aad)),
    },
    key,
    toArrayBuffer(plaintext),
  );
  return new Uint8Array(buf);
}

async function aesGcmDecrypt(
  key: E2eCryptoKey,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: string,
  prepared: PreparedAes256GcmKey | null = null,
): Promise<Uint8Array> {
  if (nonce.byteLength !== AES_GCM_NONCE_BYTES) {
    throw new Error(`Invalid AES-GCM nonce length: ${nonce.byteLength}.`);
  }
  if (!isNativeCryptoKey(key)) {
    const aadBytes = textEncoder.encode(aad);
    return prepared !== null
      ? aes256GcmDecryptPrepared(prepared, nonce, ciphertext, aadBytes)
      : aes256GcmDecrypt(key, nonce, ciphertext, aadBytes);
  }
  const subtle = getSubtle();
  if (subtle === null) {
    throw new E2eCryptoUnavailableError(
      "End-to-end encryption key requires WebCrypto (crypto.subtle), which is unavailable.",
    );
  }
  const buf = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(textEncoder.encode(aad)),
    },
    key,
    toArrayBuffer(ciphertext),
  );
  return new Uint8Array(buf);
}

function maybePrepareFallbackKey(key: E2eCryptoKey): PreparedAes256GcmKey | null {
  return isNativeCryptoKey(key) ? null : prepareAes256GcmKey(key);
}

function assertResponseEnvelope(value: unknown): E2eResponseEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid E2E response envelope.");
  }
  const record = value as Record<string, unknown>;
  if (
    record.e2e !== E2E_VERSION ||
    typeof record.nonce !== "string" ||
    record.nonce.length === 0 ||
    typeof record.ciphertext !== "string" ||
    record.ciphertext.length === 0
  ) {
    throw new Error("Invalid E2E response envelope.");
  }
  return record as unknown as E2eResponseEnvelope;
}

async function deriveDirectionalKeys(
  clientPrivateKey: E2eCryptoKey,
  clientPubRaw: Uint8Array,
  serverPubRaw: Uint8Array,
  reqInfo: string,
  respInfo: string,
): Promise<E2eDerivedKeys> {
  const shared = await deriveSharedSecret(clientPrivateKey, serverPubRaw);
  try {
    const salt = concatBytes(clientPubRaw, serverPubRaw);
    const [reqKey, respKey] = await Promise.all([
      deriveAesGcmKey(shared, salt, reqInfo),
      deriveAesGcmKey(shared, salt, respInfo),
    ]);
    return { reqKey, respKey };
  } finally {
    shared.fill(0);
  }
}

/**
 * Derives AES-256-GCM pairing request/response keys from an ephemeral client
 * X25519 key pair and the server's static X25519 public key.
 */
export async function derivePairingKeys(
  clientPrivateKey: E2eCryptoKey,
  clientPubRaw: Uint8Array,
  serverPubRaw: Uint8Array,
): Promise<E2eDerivedKeys> {
  return deriveDirectionalKeys(
    clientPrivateKey,
    clientPubRaw,
    serverPubRaw,
    E2E_PAIRING_REQ_INFO,
    E2E_PAIRING_RESP_INFO,
  );
}

async function encryptOneShotExchange<TResp>(
  serverPubKeyB64: string,
  payload: unknown,
  reqInfo: string,
  respInfo: string,
): Promise<E2eEncryptedExchange<TResp>> {
  const serverPubRaw = decodeX25519PublicKey(serverPubKeyB64, "server public key");
  let kp = await generateX25519KeyPair();
  let derived: E2eDerivedKeys;
  try {
    derived = await deriveDirectionalKeys(
      kp.privateKey,
      kp.publicKeyRaw,
      serverPubRaw,
      reqInfo,
      respInfo,
    );
  } catch (error) {
    if (kp.subtleUsed !== null && isX25519UnsupportedError(error)) {
      unsupportedX25519Subtle.add(kp.subtleUsed);
      kp = await generateX25519KeyPair(true);
      derived = await deriveDirectionalKeys(
        kp.privateKey,
        kp.publicKeyRaw,
        serverPubRaw,
        reqInfo,
        respInfo,
      );
    } else {
      throw error;
    }
  } finally {
    if (!isNativeCryptoKey(kp.privateKey)) {
      kp.privateKey.fill(0);
    }
  }
  const { reqKey, respKey } = derived;
  const nonce = randomNonce12();
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const ciphertext = await aesGcmEncrypt(reqKey, nonce, plaintext, reqInfo);
  const envelope: E2eEnvelope = {
    e2e: E2E_VERSION,
    clientPubKey: base64UrlEncode(kp.publicKeyRaw),
    nonce: base64UrlEncode(nonce),
    ciphertext: base64UrlEncode(ciphertext),
  };
  return {
    envelope,
    async decryptResponse(respEnvelope: unknown): Promise<TResp> {
      const parsed = assertResponseEnvelope(respEnvelope);
      const respNonce = base64UrlDecode(parsed.nonce);
      const respCiphertext = base64UrlDecode(parsed.ciphertext);
      const decrypted = await aesGcmDecrypt(respKey, respNonce, respCiphertext, respInfo);
      return JSON.parse(textDecoder.decode(decrypted)) as TResp;
    },
  };
}

/** Encrypts a pairing exchange request and returns a matching response decryptor. */
export async function encryptPairingExchange<TResp = unknown>(
  serverPubKeyB64: string,
  request: unknown,
): Promise<E2eEncryptedExchange<TResp>> {
  return encryptOneShotExchange<TResp>(
    serverPubKeyB64,
    request,
    E2E_PAIRING_REQ_INFO,
    E2E_PAIRING_RESP_INFO,
  );
}

async function deriveRawHkdfBytes(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
  length: number,
): Promise<Uint8Array> {
  const hkdfSubtle = canUseSubtleHkdf();
  if (hkdfSubtle !== null) {
    try {
      const baseKey = await hkdfSubtle.importKey(
        "raw",
        toArrayBuffer(ikm),
        "HKDF",
        false,
        ["deriveBits"],
      );
      const bits = await hkdfSubtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: toArrayBuffer(salt),
          info: toArrayBuffer(textEncoder.encode(info)),
        },
        baseKey,
        length * 8,
      );
      return new Uint8Array(bits);
    } catch (error) {
      if (!isHkdfUnsupportedError(error)) {
        throw error;
      }
      unsupportedHkdfSubtle.add(hkdfSubtle);
    }
  }
  return hkdfSha256(ikm, salt, info, length);
}

/**
 * Reusable symmetric HTTP E2E tunnel session (`e2e: 2`) derived from an initial
 * X25519 `e2e: 1` handshake, avoiding per-request X25519 keygen/ECDH/HKDF.
 */
export class HttpE2eClientSession {
  readonly sessionId: string;
  private reqKey: E2eCryptoKey | null;
  private respKey: E2eCryptoKey | null;
  private reqPrepared: PreparedAes256GcmKey | null;
  private respPrepared: PreparedAes256GcmKey | null;
  private readonly expiresAt: number;
  private readonly maxUses: number;
  private nextSeq = 0;
  private inFlight = 0;
  private disposeRequested = false;

  constructor(
    sessionId: string,
    reqKey: E2eCryptoKey,
    respKey: E2eCryptoKey,
    expiresAt: number = Date.now() + HTTP_E2E_SESSION_TTL_MS,
    maxUses: number = HTTP_E2E_SESSION_MAX_USES,
  ) {
    this.sessionId = sessionId;
    this.reqKey = reqKey;
    this.respKey = respKey;
    this.reqPrepared = maybePrepareFallbackKey(reqKey);
    this.respPrepared = maybePrepareFallbackKey(respKey);
    this.expiresAt = expiresAt;
    this.maxUses = maxUses;
  }

  isUsable(now: number = Date.now()): boolean {
    return !this.disposeRequested && now < this.expiresAt && this.nextSeq < this.maxUses;
  }

  private zeroKeysNow(): void {
    this.reqPrepared?.dispose();
    this.reqPrepared = null;
    this.respPrepared?.dispose();
    this.respPrepared = null;
    if (this.reqKey !== null && !isNativeCryptoKey(this.reqKey)) {
      this.reqKey.fill(0);
    }
    this.reqKey = null;
    if (this.respKey !== null && !isNativeCryptoKey(this.respKey)) {
      this.respKey.fill(0);
    }
    this.respKey = null;
  }

  /** Marks the session unusable and zeroes derived key material once in-flight responses settle. */
  dispose(): void {
    if (this.disposeRequested) return;
    this.disposeRequested = true;
    if (this.inFlight === 0) {
      this.zeroKeysNow();
    }
  }

  async encryptRequest(
    innerReq: E2eHttpRequest,
  ): Promise<{
    envelope: E2eSessionRequestEnvelope;
    decryptResponse(respEnvelope: unknown): Promise<E2eHttpResponse>;
    release(): void;
  } | null> {
    if (!this.isUsable() || this.reqKey === null || this.respKey === null) {
      return null;
    }
    const seq = this.nextSeq;
    this.nextSeq = seq + 1;
    const method = innerReq.method.trim().toUpperCase();
    const path = innerReq.path;
    const sessionId = this.sessionId;
    const nonce = buildWsSeqNonce(seq);
    const reqAad = `cgear-e2e-v2:http:req:${sessionId}:${seq}`;
    const respAad = `cgear-e2e-v2:http:resp:${sessionId}:${seq}:${method}:${path}`;
    const plaintext = textEncoder.encode(JSON.stringify(innerReq));
    const reqKey = this.reqKey;
    const reqPrepared = this.reqPrepared;
    const respKey = this.respKey;
    const respPrepared = this.respPrepared;
    this.inFlight += 1;
    let ciphertext: Uint8Array;
    try {
      ciphertext = await aesGcmEncrypt(reqKey, nonce, plaintext, reqAad, reqPrepared);
    } catch (error) {
      this.inFlight -= 1;
      if (this.disposeRequested && this.inFlight === 0) this.zeroKeysNow();
      throw error;
    }
    let responseSettled = false;
    const releaseInFlight = () => {
      if (responseSettled) return;
      responseSettled = true;
      this.inFlight -= 1;
      if (this.disposeRequested && this.inFlight === 0) this.zeroKeysNow();
    };
    return {
      envelope: {
        e2e: E2E_SESSION_VERSION,
        sessionId,
        seq,
        ciphertext: base64UrlEncode(ciphertext),
      },
      release: releaseInFlight,
      decryptResponse: async (respEnvelope: unknown): Promise<E2eHttpResponse> => {
        try {
          if (typeof respEnvelope !== "object" || respEnvelope === null || Array.isArray(respEnvelope)) {
            throw new Error("Invalid E2E v2 response envelope.");
          }
          const record = respEnvelope as Record<string, unknown>;
          if (
            record.e2e !== E2E_SESSION_VERSION ||
            record.sessionId !== sessionId ||
            record.seq !== seq ||
            typeof record.ciphertext !== "string" ||
            record.ciphertext.length === 0
          ) {
            throw new Error("Invalid E2E v2 response envelope.");
          }
          const decrypted = await aesGcmDecrypt(
            respKey,
            nonce,
            base64UrlDecode(record.ciphertext),
            respAad,
            respPrepared,
          );
          return JSON.parse(textDecoder.decode(decrypted)) as E2eHttpResponse;
        } finally {
          releaseInFlight();
        }
      },
    };
  }
}

/** Encrypts a tunneled HTTP request for `POST /api/e2e` and returns a response decryptor. */
export async function encryptHttpTunnel(
  serverPubKeyB64: string,
  innerReq: E2eHttpRequest,
): Promise<E2eEncryptedExchange<E2eHttpResponse>> {
  return encryptOneShotExchange<E2eHttpResponse>(
    serverPubKeyB64,
    innerReq,
    E2E_HTTP_REQ_INFO,
    E2E_HTTP_RESP_INFO,
  );
}

/**
 * Encrypts an `e2e: 1` HTTP tunnel request asking the server to establish a reusable
 * `e2e: 2` symmetric session derived from the same X25519 shared secret.
 */
export async function encryptHttpTunnelWithNewSession(
  serverPubKeyB64: string,
  innerReq: E2eHttpRequest,
): Promise<{
  envelope: E2eEnvelope;
  decryptResponse(respEnvelope: unknown): Promise<{
    response: E2eHttpResponse;
    session: HttpE2eClientSession | null;
  }>;
}> {
  const serverPubRaw = decodeX25519PublicKey(serverPubKeyB64, "server public key");
  let kp = await generateX25519KeyPair();
  let shared: Uint8Array;
  try {
    shared = await deriveSharedSecret(kp.privateKey, serverPubRaw);
  } catch (error) {
    if (kp.subtleUsed !== null && isX25519UnsupportedError(error)) {
      unsupportedX25519Subtle.add(kp.subtleUsed);
      kp = await generateX25519KeyPair(true);
      shared = await deriveSharedSecret(kp.privateKey, serverPubRaw);
    } else {
      throw error;
    }
  } finally {
    if (!isNativeCryptoKey(kp.privateKey)) {
      kp.privateKey.fill(0);
    }
  }

  let reqKey: E2eCryptoKey;
  let respKey: E2eCryptoKey;
  let expectedSessionId: string;
  let sessReqKey: E2eCryptoKey;
  let sessRespKey: E2eCryptoKey;
  try {
    const salt = concatBytes(kp.publicKeyRaw, serverPubRaw);
    const [rk, rsk, sidRaw, srk, srsk] = await Promise.all([
      deriveAesGcmKey(shared, salt, E2E_HTTP_REQ_INFO),
      deriveAesGcmKey(shared, salt, E2E_HTTP_RESP_INFO),
      deriveRawHkdfBytes(shared, salt, E2E_HTTP_SESS_ID_INFO, 16),
      deriveAesGcmKey(shared, salt, E2E_HTTP_SESS_REQ_INFO),
      deriveAesGcmKey(shared, salt, E2E_HTTP_SESS_RESP_INFO),
    ]);
    reqKey = rk;
    respKey = rsk;
    expectedSessionId = base64UrlEncode(sidRaw);
    sessReqKey = srk;
    sessRespKey = srsk;
  } finally {
    shared.fill(0);
  }

  const nonce = randomNonce12();
  const plaintext = textEncoder.encode(JSON.stringify(innerReq));
  const ciphertext = await aesGcmEncrypt(reqKey, nonce, plaintext, E2E_HTTP_REQ_INFO);
  const envelope: E2eEnvelope = {
    e2e: E2E_VERSION,
    clientPubKey: base64UrlEncode(kp.publicKeyRaw),
    nonce: base64UrlEncode(nonce),
    ciphertext: base64UrlEncode(ciphertext),
    establishSession: true,
  };
  return {
    envelope,
    async decryptResponse(respEnvelope: unknown): Promise<{
      response: E2eHttpResponse;
      session: HttpE2eClientSession | null;
    }> {
      const parsed = assertResponseEnvelope(respEnvelope);
      const respNonce = base64UrlDecode(parsed.nonce);
      const respCiphertext = base64UrlDecode(parsed.ciphertext);
      const decrypted = await aesGcmDecrypt(respKey, respNonce, respCiphertext, E2E_HTTP_RESP_INFO);
      const response = JSON.parse(textDecoder.decode(decrypted)) as E2eHttpResponse;
      let session: HttpE2eClientSession | null = null;
      if (parsed.sessionId !== undefined) {
        if (parsed.sessionId !== expectedSessionId) {
          throw new Error("Server returned unexpected E2E sessionId.");
        }
        session = new HttpE2eClientSession(expectedSessionId, sessReqKey, sessRespKey);
      }
      return { response, session };
    },
  };
}

/**
 * Client-side WebSocket E2E session with ephemeral-ephemeral forward secrecy
 * and strict monotonic sequence enforcement in both directions.
 */
export class WsE2eClientSession {
  private clientPrivateKey: E2eCryptoKey | null;
  private readonly clientPubRaw: Uint8Array;
  private readonly serverPubRaw: Uint8Array;
  private sharedStatic: Uint8Array | null;
  private c2sKey: E2eCryptoKey | null = null;
  private s2cKey: E2eCryptoKey | null = null;
  private c2sPrepared: PreparedAes256GcmKey | null = null;
  private s2cPrepared: PreparedAes256GcmKey | null = null;
  private c2sSeq = 0;
  private expectedS2cSeq = 0;
  private encryptChain: Promise<void> = Promise.resolve();
  private disposed = false;

  private constructor(
    clientPrivateKey: E2eCryptoKey,
    clientPubRaw: Uint8Array,
    serverPubRaw: Uint8Array,
    sharedStatic: Uint8Array,
  ) {
    this.clientPrivateKey = clientPrivateKey;
    this.clientPubRaw = clientPubRaw;
    this.serverPubRaw = serverPubRaw;
    this.sharedStatic = sharedStatic;
  }

  static async start(
    serverPubKeyB64: string,
    ticket: string,
  ): Promise<{ session: WsE2eClientSession; helloFrame: E2eWsHelloFrame }> {
    const serverPubRaw = decodeX25519PublicKey(serverPubKeyB64, "server public key");
    let kp = await generateX25519KeyPair();
    let sharedStatic: Uint8Array;
    try {
      sharedStatic = await deriveSharedSecret(kp.privateKey, serverPubRaw);
    } catch (error) {
      if (kp.subtleUsed !== null && isX25519UnsupportedError(error)) {
        unsupportedX25519Subtle.add(kp.subtleUsed);
        kp = await generateX25519KeyPair(true);
        sharedStatic = await deriveSharedSecret(kp.privateKey, serverPubRaw);
      } else {
        throw error;
      }
    }
    const saltHello = concatBytes(kp.publicKeyRaw, serverPubRaw);
    const helloKey = await deriveAesGcmKey(sharedStatic, saltHello, E2E_WS_HELLO_INFO);
    const nonce = randomNonce12();
    const plaintext = textEncoder.encode(JSON.stringify({ ticket }));
    const ciphertext = await aesGcmEncrypt(helloKey, nonce, plaintext, E2E_WS_HELLO_INFO);
    const session = new WsE2eClientSession(kp.privateKey, kp.publicKeyRaw, serverPubRaw, sharedStatic);
    const helloFrame: E2eWsHelloFrame = {
      type: "e2eHello",
      clientPubKey: base64UrlEncode(kp.publicKeyRaw),
      nonce: base64UrlEncode(nonce),
      ciphertext: base64UrlEncode(ciphertext),
    };
    return { session, helloFrame };
  }

  get isReady(): boolean {
    return !this.disposed && this.c2sKey !== null && this.s2cKey !== null;
  }

  /** Zeroes session keys and pre-expanded AES-GCM tables on close/dispose. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.c2sPrepared?.dispose();
    this.c2sPrepared = null;
    this.s2cPrepared?.dispose();
    this.s2cPrepared = null;
    if (this.sharedStatic !== null) {
      this.sharedStatic.fill(0);
      this.sharedStatic = null;
    }
    if (this.clientPrivateKey !== null && !isNativeCryptoKey(this.clientPrivateKey)) {
      this.clientPrivateKey.fill(0);
    }
    this.clientPrivateKey = null;
    if (this.c2sKey !== null && !isNativeCryptoKey(this.c2sKey)) {
      this.c2sKey.fill(0);
    }
    this.c2sKey = null;
    if (this.s2cKey !== null && !isNativeCryptoKey(this.s2cKey)) {
      this.s2cKey.fill(0);
    }
    this.s2cKey = null;
  }

  async completeHandshake(serverEphemeralPubKeyB64: string): Promise<void> {
    if (this.disposed) {
      throw new Error("WebSocket E2E session has been disposed.");
    }
    if (this.isReady) {
      throw new Error("WebSocket E2E handshake already completed.");
    }
    const privateKey = this.clientPrivateKey;
    const sharedStatic = this.sharedStatic;
    if (privateKey === null || sharedStatic === null) {
      throw new Error("WebSocket E2E handshake material is no longer available.");
    }
    const serverEphemeralRaw = decodeX25519PublicKey(
      serverEphemeralPubKeyB64,
      "server ephemeral public key",
    );
    const sharedFs = await deriveSharedSecret(privateKey, serverEphemeralRaw);
    const ikm = concatBytes(sharedStatic, sharedFs);
    try {
      const saltSess = concatBytes(this.clientPubRaw, serverEphemeralRaw, this.serverPubRaw);
      const [c2sKey, s2cKey] = await Promise.all([
        deriveAesGcmKey(ikm, saltSess, E2E_WS_C2S_INFO),
        deriveAesGcmKey(ikm, saltSess, E2E_WS_S2C_INFO),
      ]);
      if (this.disposed) {
        if (!isNativeCryptoKey(c2sKey)) c2sKey.fill(0);
        if (!isNativeCryptoKey(s2cKey)) s2cKey.fill(0);
        throw new Error("WebSocket E2E session has been disposed.");
      }
      this.c2sKey = c2sKey;
      this.s2cKey = s2cKey;
      this.c2sPrepared = maybePrepareFallbackKey(c2sKey);
      this.s2cPrepared = maybePrepareFallbackKey(s2cKey);
      sharedStatic.fill(0);
      this.sharedStatic = null;
      if (!isNativeCryptoKey(privateKey)) {
        privateKey.fill(0);
      }
      this.clientPrivateKey = null;
    } finally {
      sharedFs.fill(0);
      ikm.fill(0);
    }
  }

  async encryptFrame(plaintextJson: string): Promise<E2eWsDataFrame> {
    const key = this.c2sKey;
    if (this.disposed || key === null) {
      throw new Error("WebSocket E2E session is not ready.");
    }
    const seq = this.c2sSeq;
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`Invalid WebSocket E2E sequence number: ${seq}.`);
    }
    this.c2sSeq = seq + 1;
    const prepared = this.c2sPrepared;
    const run = this.encryptChain.then(async () => {
      if (this.disposed || this.c2sKey === null) {
        throw new Error("WebSocket E2E session has been disposed.");
      }
      const nonce = buildWsSeqNonce(seq);
      const aad = `${E2E_WS_C2S_INFO}:${seq}`;
      const ciphertext = await aesGcmEncrypt(
        key,
        nonce,
        textEncoder.encode(plaintextJson),
        aad,
        prepared,
      );
      return {
        type: "e2e" as const,
        seq,
        ciphertext: base64UrlEncode(ciphertext),
      };
    });
    this.encryptChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async decryptFrame(frame: E2eWsDataFrame): Promise<string> {
    if (this.disposed || this.s2cKey === null) {
      throw new Error("WebSocket E2E session is not ready.");
    }
    if (
      typeof frame !== "object" ||
      frame === null ||
      frame.type !== "e2e" ||
      typeof frame.seq !== "number" ||
      !Number.isSafeInteger(frame.seq) ||
      frame.seq < 0 ||
      typeof frame.ciphertext !== "string"
    ) {
      throw new Error("Invalid E2E WebSocket frame.");
    }
    if (frame.seq !== this.expectedS2cSeq) {
      throw new Error(
        `WebSocket E2E sequence mismatch: expected ${this.expectedS2cSeq}, got ${frame.seq}.`,
      );
    }
    const nonce = buildWsSeqNonce(frame.seq);
    const aad = `${E2E_WS_S2C_INFO}:${frame.seq}`;
    const plaintext = await aesGcmDecrypt(
      this.s2cKey,
      nonce,
      base64UrlDecode(frame.ciphertext),
      aad,
      this.s2cPrepared,
    );
    this.expectedS2cSeq += 1;
    return textDecoder.decode(plaintext);
  }
}
