/**
 * Pure-TypeScript, zero-dependency cryptographic fallback implementing:
 * - X25519 (RFC 7748)
 * - SHA-256 (FIPS 180-4), HMAC-SHA256 (RFC 2104), HKDF-SHA256 (RFC 5869)
 * - AES-256-GCM (NIST SP 800-38D, 96-bit IV, 128-bit tag)
 *
 * Used automatically by `e2eCrypto.ts` when `globalThis.crypto.subtle` is
 * unavailable (e.g. plain-HTTP LAN URLs in browsers) or lacks X25519 support.
 * Only requires a CSPRNG (`crypto.getRandomValues`) in the caller to generate
 * ephemeral private keys and random nonces.
 */

const X25519_KEY_BYTES = 32;
const SHA256_BLOCK_BYTES = 64;
const SHA256_DIGEST_BYTES = 32;
const AES_BLOCK_BYTES = 16;
const AES_256_KEY_BYTES = 32;
const AES_256_ROUNDS = 14;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
// NIST SP 800-38D §5.2.1.1: maximum plaintext/ciphertext length is 2^39 - 256 bits (2^36 - 32 bytes).
const AES_GCM_MAX_MESSAGE_BYTES = 68_719_476_704;

const textEncoder = new TextEncoder();

/** Returns true iff `a` and `b` have equal length and identical bytes in constant time. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function isAllZeroBytes(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    acc |= bytes[i]!;
  }
  return acc === 0;
}

// ============================================================================
// X25519 (RFC 7748) over GF(2^255 - 19) using 16 x 16-bit limbs in Float64Array
// ============================================================================

const GF_121665 = new Float64Array([0xdb41, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const X25519_BASEPOINT = new Uint8Array(X25519_KEY_BYTES);
X25519_BASEPOINT[0] = 9;

function gf(init?: readonly number[]): Float64Array {
  const out = new Float64Array(16);
  if (init !== undefined) {
    for (let i = 0; i < init.length; i += 1) out[i] = init[i]!;
  }
  return out;
}

function car25519(o: Float64Array): void {
  let c = 0;
  for (let i = 0; i < 15; i += 1) {
    const v = o[i]! + 65536;
    c = Math.floor(v / 65536);
    o[i] = v - c * 65536;
    o[i + 1] = o[i + 1]! + c - 1;
  }
  const v15 = o[15]! + 65536;
  c = Math.floor(v15 / 65536);
  o[15] = v15 - c * 65536;
  o[0] = o[0]! + 38 * (c - 1);
}

function sel25519(p: Float64Array, q: Float64Array, b: number): void {
  const c = ~(b - 1);
  for (let i = 0; i < 16; i += 1) {
    const pi = p[i]!;
    const t = c & (pi ^ q[i]!);
    p[i] = pi ^ t;
    q[i] = q[i]! ^ t;
  }
}

function unpack25519(o: Float64Array, n: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) {
    o[i] = n[2 * i]! + (n[2 * i + 1]! << 8);
  }
  // RFC 7748 §5: mask the most significant bit of the final byte.
  o[15] = o[15]! & 0x7fff;
}

function pack25519(o: Uint8Array, n: Float64Array): void {
  const t = gf();
  const m = gf();
  for (let i = 0; i < 16; i += 1) t[i] = n[i]!;
  car25519(t);
  car25519(t);
  car25519(t);
  for (let j = 0; j < 2; j += 1) {
    m[0] = t[0]! - 0xffed;
    for (let i = 1; i < 15; i += 1) {
      m[i] = t[i]! - 0xffff - ((m[i - 1]! >> 16) & 1);
      m[i - 1] = m[i - 1]! & 0xffff;
    }
    m[15] = t[15]! - 0x7fff - ((m[14]! >> 16) & 1);
    const b = (m[15]! >> 16) & 1;
    m[14] = m[14]! & 0xffff;
    sel25519(t, m, 1 - b);
  }
  for (let i = 0; i < 16; i += 1) {
    o[2 * i] = t[i]! & 0xff;
    o[2 * i + 1] = (t[i]! >>> 8) & 0xff;
  }
}

function feAdd(o: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let i = 0; i < 16; i += 1) o[i] = a[i]! + b[i]!;
}

function feSub(o: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let i = 0; i < 16; i += 1) o[i] = a[i]! - b[i]!;
}

function feMul(o: Float64Array, a: Float64Array, b: Float64Array, t: Float64Array): void {
  for (let i = 0; i < 31; i += 1) t[i] = 0;
  for (let i = 0; i < 16; i += 1) {
    const ai = a[i]!;
    for (let j = 0; j < 16; j += 1) {
      t[i + j] = t[i + j]! + ai * b[j]!;
    }
  }
  for (let i = 0; i < 15; i += 1) {
    o[i] = t[i]! + 38 * t[i + 16]!;
  }
  o[15] = t[15]!;
  car25519(o);
  car25519(o);
}

function feSqr(o: Float64Array, a: Float64Array, t: Float64Array): void {
  for (let i = 0; i < 31; i += 1) t[i] = 0;
  for (let i = 0; i < 16; i += 1) {
    const ai = a[i]!;
    t[i + i] = t[i + i]! + ai * ai;
    const ai2 = ai + ai;
    for (let j = i + 1; j < 16; j += 1) {
      t[i + j] = t[i + j]! + ai2 * a[j]!;
    }
  }
  for (let i = 0; i < 15; i += 1) {
    o[i] = t[i]! + 38 * t[i + 16]!;
  }
  o[15] = t[15]!;
  car25519(o);
  car25519(o);
}

function feInv(o: Float64Array, input: Float64Array, c: Float64Array, t: Float64Array): void {
  for (let i = 0; i < 16; i += 1) c[i] = input[i]!;
  for (let i = 253; i >= 0; i -= 1) {
    feSqr(c, c, t);
    if (i !== 2 && i !== 4) feMul(c, c, input, t);
  }
  for (let i = 0; i < 16; i += 1) o[i] = c[i]!;
}

/** Clamps a 32-byte X25519 scalar per RFC 7748 §5 into a fresh buffer. */
export function clampX25519Scalar(scalar: Uint8Array): Uint8Array {
  if (scalar.byteLength !== X25519_KEY_BYTES) {
    throw new Error(`Invalid X25519 scalar length: expected ${X25519_KEY_BYTES}, got ${scalar.byteLength}.`);
  }
  const z = new Uint8Array(X25519_KEY_BYTES);
  z.set(scalar);
  z[0] = z[0]! & 248;
  z[31] = (z[31]! & 127) | 64;
  return z;
}

/**
 * Computes RFC 7748 X25519 scalar multiplication `X25519(scalar, uCoord)`.
 * Uses a constant-time Montgomery ladder over GF(2^255 - 19).
 */
export function x25519(scalar: Uint8Array, uCoord: Uint8Array): Uint8Array {
  if (uCoord.byteLength !== X25519_KEY_BYTES) {
    throw new Error(`Invalid X25519 u-coordinate length: expected ${X25519_KEY_BYTES}, got ${uCoord.byteLength}.`);
  }
  const z = clampX25519Scalar(scalar);
  const x = gf();
  unpack25519(x, uCoord);

  const a = gf();
  const b = gf();
  const c = gf();
  const d = gf();
  const e = gf();
  const f = gf();
  const invScratch = gf();
  const mulScratch = new Float64Array(31);
  a[0] = 1;
  d[0] = 1;
  for (let i = 0; i < 16; i += 1) b[i] = x[i]!;

  try {
    for (let i = 254; i >= 0; i -= 1) {
      const r = (z[i >>> 3]! >>> (i & 7)) & 1;
      sel25519(a, b, r);
      sel25519(c, d, r);
      feAdd(e, a, c);
      feSub(a, a, c);
      feAdd(c, b, d);
      feSub(b, b, d);
      feSqr(d, e, mulScratch);
      feSqr(f, a, mulScratch);
      feMul(a, c, a, mulScratch);
      feMul(c, b, e, mulScratch);
      feAdd(e, a, c);
      feSub(a, a, c);
      feSqr(b, a, mulScratch);
      feSub(c, d, f);
      feMul(a, c, GF_121665, mulScratch);
      feAdd(a, a, d);
      feMul(c, c, a, mulScratch);
      feMul(a, d, f, mulScratch);
      feMul(d, b, x, mulScratch);
      feSqr(b, e, mulScratch);
      sel25519(a, b, r);
      sel25519(c, d, r);
    }

    feInv(c, c, invScratch, mulScratch);
    feMul(a, a, c, mulScratch);
    const out = new Uint8Array(X25519_KEY_BYTES);
    pack25519(out, a);
    return out;
  } finally {
    z.fill(0);
    a.fill(0);
    b.fill(0);
    c.fill(0);
    d.fill(0);
    e.fill(0);
    f.fill(0);
    invScratch.fill(0);
    mulScratch.fill(0);
  }
}

/** Derives the 32-byte X25519 public key from a 32-byte private key. */
export function x25519PublicKey(privateKey: Uint8Array): Uint8Array {
  return x25519(privateKey, X25519_BASEPOINT);
}

/**
 * Computes an X25519 shared secret and fails closed if either the peer public key
 * or the resulting shared secret is all-zero (low-order point check, RFC 7748 §6.1).
 */
export function x25519SharedSecret(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  if (peerPublicKey.byteLength !== X25519_KEY_BYTES) {
    throw new Error(`Invalid X25519 peer public key length: ${peerPublicKey.byteLength}.`);
  }
  if (isAllZeroBytes(peerPublicKey)) {
    throw new Error("All-zero X25519 peer public key rejected.");
  }
  const shared = x25519(privateKey, peerPublicKey);
  if (isAllZeroBytes(shared)) {
    throw new Error("X25519 shared secret is invalid (all-zero).");
  }
  return shared;
}

// ============================================================================
// SHA-256 (FIPS 180-4), HMAC-SHA256 (RFC 2104), HKDF-SHA256 (RFC 5869)
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Computes SHA-256 digest (32 bytes) per FIPS 180-4. */
export function sha256(data: Uint8Array): Uint8Array {
  const len = data.byteLength;
  const paddedLen = Math.ceil((len + 9) / SHA256_BLOCK_BYTES) * SHA256_BLOCK_BYTES;
  const padded = new Uint8Array(paddedLen);
  const w = new Uint32Array(64);
  try {
    padded.set(data);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    const bitLen = len * 8;
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;

    for (let offset = 0; offset < paddedLen; offset += SHA256_BLOCK_BYTES) {
      for (let i = 0; i < 16; i += 1) {
        w[i] = view.getUint32(offset + i * 4, false);
      }
      for (let i = 16; i < 64; i += 1) {
        const w15 = w[i - 15]!;
        const w2 = w[i - 2]!;
        const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
        const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
        w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;

      for (let i = 0; i < 64; i += 1) {
        const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
        const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) >>> 0;
      }

      h0 = (h0 + a) >>> 0;
      h1 = (h1 + b) >>> 0;
      h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0;
      h5 = (h5 + f) >>> 0;
      h6 = (h6 + g) >>> 0;
      h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(SHA256_DIGEST_BYTES);
    const outView = new DataView(out.buffer);
    outView.setUint32(0, h0, false);
    outView.setUint32(4, h1, false);
    outView.setUint32(8, h2, false);
    outView.setUint32(12, h3, false);
    outView.setUint32(16, h4, false);
    outView.setUint32(20, h5, false);
    outView.setUint32(24, h6, false);
    outView.setUint32(28, h7, false);
    return out;
  } finally {
    padded.fill(0);
    w.fill(0);
  }
}

/** Computes HMAC-SHA256 (32 bytes) per RFC 2104. */
export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const keyBlock = new Uint8Array(SHA256_BLOCK_BYTES);
  const innerBuf = new Uint8Array(SHA256_BLOCK_BYTES + message.byteLength);
  const outerBuf = new Uint8Array(SHA256_BLOCK_BYTES + SHA256_DIGEST_BYTES);
  try {
    if (key.byteLength > SHA256_BLOCK_BYTES) {
      const hashed = sha256(key);
      keyBlock.set(hashed);
      hashed.fill(0);
    } else {
      keyBlock.set(key);
    }
    for (let i = 0; i < SHA256_BLOCK_BYTES; i += 1) {
      innerBuf[i] = keyBlock[i]! ^ 0x36;
      outerBuf[i] = keyBlock[i]! ^ 0x5c;
    }
    innerBuf.set(message, SHA256_BLOCK_BYTES);
    const innerHash = sha256(innerBuf);
    outerBuf.set(innerHash, SHA256_BLOCK_BYTES);
    innerHash.fill(0);
    return sha256(outerBuf);
  } finally {
    keyBlock.fill(0);
    innerBuf.fill(0);
    outerBuf.fill(0);
  }
}

/** RFC 5869 HKDF-Extract using SHA-256. */
export function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Uint8Array {
  const effectiveSalt = salt.byteLength > 0 ? salt : new Uint8Array(SHA256_DIGEST_BYTES);
  return hmacSha256(effectiveSalt, ikm);
}

/** RFC 5869 HKDF-Expand using SHA-256. */
export function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  if (prk.byteLength < SHA256_DIGEST_BYTES) {
    throw new Error(
      `Invalid HKDF-SHA256 PRK length: expected at least ${SHA256_DIGEST_BYTES} bytes, got ${prk.byteLength}.`,
    );
  }
  if (!Number.isInteger(length) || length < 0 || length > 255 * SHA256_DIGEST_BYTES) {
    throw new Error(`Invalid HKDF-SHA256 output length: ${length}.`);
  }
  if (length === 0) return new Uint8Array(0);
  const n = Math.ceil(length / SHA256_DIGEST_BYTES);
  const okm = new Uint8Array(n * SHA256_DIGEST_BYTES);
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 1; i <= n; i += 1) {
    const input = new Uint8Array(prev.byteLength + info.byteLength + 1);
    input.set(prev, 0);
    input.set(info, prev.byteLength);
    input[prev.byteLength + info.byteLength] = i;
    const t = hmacSha256(prk, input);
    input.fill(0);
    if (prev.byteLength > 0) prev.fill(0);
    okm.set(t, (i - 1) * SHA256_DIGEST_BYTES);
    prev = t;
  }
  if (prev.byteLength > 0) prev.fill(0);
  const result = okm.slice(0, length);
  okm.fill(0);
  return result;
}

/** RFC 5869 HKDF-SHA256 (Extract + Expand). */
export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array | string,
  length: number,
): Uint8Array {
  const infoBytes = typeof info === "string" ? textEncoder.encode(info) : info;
  const prk = hkdfExtract(salt, ikm);
  try {
    return hkdfExpand(prk, infoBytes, length);
  } finally {
    prk.fill(0);
  }
}

// ============================================================================
// AES-256-GCM (NIST SP 800-38D, FIPS 197)
// ============================================================================

function xtime(a: number): number {
  return ((a << 1) ^ (-(a >>> 7) & 0x1b)) & 0xff;
}

function gf256Mul(a: number, b: number): number {
  let p = 0;
  let x = a & 0xff;
  let y = b & 0xff;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) !== 0) p ^= x;
    x = xtime(x);
    y >>>= 1;
  }
  return p & 0xff;
}

function gf256Inv(a: number): number {
  if (a === 0) return 0;
  let result = 1;
  let base = a & 0xff;
  let exp = 254;
  while (exp > 0) {
    if ((exp & 1) !== 0) result = gf256Mul(result, base);
    base = gf256Mul(base, base);
    exp >>>= 1;
  }
  return result;
}

function rotl8(x: number, n: number): number {
  return ((x << n) | (x >>> (8 - n))) & 0xff;
}

const AES_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) {
  const inv = gf256Inv(i);
  AES_SBOX[i] = inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63;
}

// Precomputed AES forward MixColumns + SubBytes T-tables (4 x 256 uint32).
const TE0 = new Uint32Array(256);
const TE1 = new Uint32Array(256);
const TE2 = new Uint32Array(256);
const TE3 = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  const s = AES_SBOX[i]!;
  const s2 = xtime(s);
  const s3 = s2 ^ s;
  const t0 = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
  TE0[i] = t0;
  TE1[i] = ((t0 >>> 8) | (t0 << 24)) >>> 0;
  TE2[i] = ((t0 >>> 16) | (t0 << 16)) >>> 0;
  TE3[i] = ((t0 >>> 24) | (t0 << 8)) >>> 0;
}

// 4-bit GHASH reduction table for GF(2^128) mod x^128 + x^7 + x^2 + x + 1.
const GHASH_R4 = new Uint16Array(16);
for (let i = 0; i < 16; i += 1) {
  let r = 0;
  let val = i;
  for (let b = 0; b < 4; b += 1) {
    r >>>= 1;
    if ((val & 1) !== 0) {
      r ^= 0xe100;
    }
    val >>>= 1;
  }
  GHASH_R4[i] = r;
}

function readBe32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! << 24) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!
  ) >>> 0;
}

function writeBe32(bytes: Uint8Array, offset: number, word: number): void {
  bytes[offset] = word >>> 24;
  bytes[offset + 1] = (word >>> 16) & 0xff;
  bytes[offset + 2] = (word >>> 8) & 0xff;
  bytes[offset + 3] = word & 0xff;
}

function expandAes256Key(key: Uint8Array): Uint32Array {
  if (key.byteLength !== AES_256_KEY_BYTES) {
    throw new Error(`Invalid AES-256 key length: expected ${AES_256_KEY_BYTES}, got ${key.byteLength}.`);
  }
  const rk = new Uint32Array((AES_256_ROUNDS + 1) * 4);
  for (let i = 0; i < 8; i += 1) {
    rk[i] = readBe32(key, i << 2);
  }
  let rcon = 1;
  for (let i = 8; i < rk.length; i += 1) {
    let t = rk[i - 1]!;
    if ((i & 7) === 0) {
      t =
        ((AES_SBOX[(t >>> 16) & 0xff]! << 24) |
          (AES_SBOX[(t >>> 8) & 0xff]! << 16) |
          (AES_SBOX[t & 0xff]! << 8) |
          AES_SBOX[t >>> 24]!) ^
        (rcon << 24);
      rcon = xtime(rcon);
    } else if ((i & 7) === 4) {
      t =
        (AES_SBOX[t >>> 24]! << 24) |
        (AES_SBOX[(t >>> 16) & 0xff]! << 16) |
        (AES_SBOX[(t >>> 8) & 0xff]! << 8) |
        AES_SBOX[t & 0xff]!;
    }
    rk[i] = (rk[i - 8]! ^ t) >>> 0;
  }
  return rk;
}

function aes256EncryptWords(
  rk: Uint32Array,
  in0: number,
  in1: number,
  in2: number,
  in3: number,
  out: Uint32Array,
): void {
  let s0 = in0 ^ rk[0]!;
  let s1 = in1 ^ rk[1]!;
  let s2 = in2 ^ rk[2]!;
  let s3 = in3 ^ rk[3]!;

  for (let r = 4; r < 56; r += 4) {
    const n0 =
      TE0[s0 >>> 24]! ^
      TE1[(s1 >>> 16) & 0xff]! ^
      TE2[(s2 >>> 8) & 0xff]! ^
      TE3[s3 & 0xff]! ^
      rk[r]!;
    const n1 =
      TE0[s1 >>> 24]! ^
      TE1[(s2 >>> 16) & 0xff]! ^
      TE2[(s3 >>> 8) & 0xff]! ^
      TE3[s0 & 0xff]! ^
      rk[r + 1]!;
    const n2 =
      TE0[s2 >>> 24]! ^
      TE1[(s3 >>> 16) & 0xff]! ^
      TE2[(s0 >>> 8) & 0xff]! ^
      TE3[s1 & 0xff]! ^
      rk[r + 2]!;
    const n3 =
      TE0[s3 >>> 24]! ^
      TE1[(s0 >>> 16) & 0xff]! ^
      TE2[(s1 >>> 8) & 0xff]! ^
      TE3[s2 & 0xff]! ^
      rk[r + 3]!;
    s0 = n0;
    s1 = n1;
    s2 = n2;
    s3 = n3;
  }

  out[0] =
    (((AES_SBOX[s0 >>> 24]! << 24) |
      (AES_SBOX[(s1 >>> 16) & 0xff]! << 16) |
      (AES_SBOX[(s2 >>> 8) & 0xff]! << 8) |
      AES_SBOX[s3 & 0xff]!) ^
      rk[56]!) >>>
    0;
  out[1] =
    (((AES_SBOX[s1 >>> 24]! << 24) |
      (AES_SBOX[(s2 >>> 16) & 0xff]! << 16) |
      (AES_SBOX[(s3 >>> 8) & 0xff]! << 8) |
      AES_SBOX[s0 & 0xff]!) ^
      rk[57]!) >>>
    0;
  out[2] =
    (((AES_SBOX[s2 >>> 24]! << 24) |
      (AES_SBOX[(s3 >>> 16) & 0xff]! << 16) |
      (AES_SBOX[(s0 >>> 8) & 0xff]! << 8) |
      AES_SBOX[s1 & 0xff]!) ^
      rk[58]!) >>>
    0;
  out[3] =
    (((AES_SBOX[s3 >>> 24]! << 24) |
      (AES_SBOX[(s0 >>> 16) & 0xff]! << 16) |
      (AES_SBOX[(s1 >>> 8) & 0xff]! << 8) |
      AES_SBOX[s2 & 0xff]!) ^
      rk[59]!) >>>
    0;
}

/** Builds a 4-bit Shoup multiplication table (16 entries x 4 u32 words) for GF(2^128). */
function buildGhashTable(h0: number, h1: number, h2: number, h3: number): Uint32Array {
  const table = new Uint32Array(64);
  table[32] = h0 >>> 0;
  table[33] = h1 >>> 0;
  table[34] = h2 >>> 0;
  table[35] = h3 >>> 0;

  for (let i = 4; i >= 1; i >>>= 1) {
    const src = i << 3;
    const dst = i << 2;
    const v0 = table[src]!;
    const v1 = table[src + 1]!;
    const v2 = table[src + 2]!;
    const v3 = table[src + 3]!;
    const lsbMask = -(v3 & 1);
    table[dst] = ((v0 >>> 1) ^ (0xe1000000 & lsbMask)) >>> 0;
    table[dst + 1] = ((v1 >>> 1) | ((v0 & 1) << 31)) >>> 0;
    table[dst + 2] = ((v2 >>> 1) | ((v1 & 1) << 31)) >>> 0;
    table[dst + 3] = ((v3 >>> 1) | ((v2 & 1) << 31)) >>> 0;
  }

  for (let i = 2; i < 16; i <<= 1) {
    const base = i << 2;
    const t0 = table[base]!;
    const t1 = table[base + 1]!;
    const t2 = table[base + 2]!;
    const t3 = table[base + 3]!;
    for (let j = 1; j < i; j += 1) {
      const jo = j << 2;
      const io = (i | j) << 2;
      table[io] = table[jo]! ^ t0;
      table[io + 1] = table[jo + 1]! ^ t1;
      table[io + 2] = table[jo + 2]! ^ t2;
      table[io + 3] = table[jo + 3]! ^ t3;
    }
  }
  return table;
}

/** Multiplies (y0, y1, y2, y3) in-place in GF(2^128) using the 4-bit Shoup table. */
function ghashMulState(y: Uint32Array, table: Uint32Array): void {
  const y0 = y[0]!;
  const y1 = y[1]!;
  const y2 = y[2]!;
  const y3 = y[3]!;

  let t = (y3 & 0xf) << 2;
  let z0 = table[t]!;
  let z1 = table[t + 1]!;
  let z2 = table[t + 2]!;
  let z3 = table[t + 3]!;

  for (let k = 4; k < 32; k += 4) {
    const rem = z3 & 0xf;
    z3 = (z3 >>> 4) | (z2 << 28);
    z2 = (z2 >>> 4) | (z1 << 28);
    z1 = (z1 >>> 4) | (z0 << 28);
    z0 = (z0 >>> 4) ^ (GHASH_R4[rem]! << 16);
    t = ((y3 >>> k) & 0xf) << 2;
    z0 ^= table[t]!;
    z1 ^= table[t + 1]!;
    z2 ^= table[t + 2]!;
    z3 ^= table[t + 3]!;
  }

  for (let wIdx = 0; wIdx < 3; wIdx += 1) {
    const w = wIdx === 0 ? y2 : wIdx === 1 ? y1 : y0;
    for (let k = 0; k < 32; k += 4) {
      const rem = z3 & 0xf;
      z3 = (z3 >>> 4) | (z2 << 28);
      z2 = (z2 >>> 4) | (z1 << 28);
      z1 = (z1 >>> 4) | (z0 << 28);
      z0 = (z0 >>> 4) ^ (GHASH_R4[rem]! << 16);
      t = ((w >>> k) & 0xf) << 2;
      z0 ^= table[t]!;
      z1 ^= table[t + 1]!;
      z2 ^= table[t + 2]!;
      z3 ^= table[t + 3]!;
    }
  }

  y[0] = z0 >>> 0;
  y[1] = z1 >>> 0;
  y[2] = z2 >>> 0;
  y[3] = z3 >>> 0;
}

function ghashUpdate(y: Uint32Array, table: Uint32Array, data: Uint8Array): void {
  const len = data.byteLength;
  let offset = 0;
  while (offset + AES_BLOCK_BYTES <= len) {
    y[0] = (y[0]! ^ readBe32(data, offset)) >>> 0;
    y[1] = (y[1]! ^ readBe32(data, offset + 4)) >>> 0;
    y[2] = (y[2]! ^ readBe32(data, offset + 8)) >>> 0;
    y[3] = (y[3]! ^ readBe32(data, offset + 12)) >>> 0;
    ghashMulState(y, table);
    offset += AES_BLOCK_BYTES;
  }
  const rem = len - offset;
  if (rem > 0) {
    let y0 = y[0]!;
    let y1 = y[1]!;
    let y2 = y[2]!;
    let y3 = y[3]!;
    for (let i = 0; i < rem; i += 1) {
      const val = data[offset + i]! << (24 - ((i & 3) << 3));
      if (i < 4) y0 ^= val;
      else if (i < 8) y1 ^= val;
      else if (i < 12) y2 ^= val;
      else y3 ^= val;
    }
    y[0] = y0 >>> 0;
    y[1] = y1 >>> 0;
    y[2] = y2 >>> 0;
    y[3] = y3 >>> 0;
    ghashMulState(y, table);
  }
}

/**
 * Pre-expanded AES-256-GCM key material (round keys, hash subkey H, and 4-bit
 * Shoup GHASH table) reused across frames on a long-lived session.
 * Call `dispose()` on session close to zero all derived key tables.
 */
export interface PreparedAes256GcmKey {
  readonly rk: Uint32Array;
  readonly h: Uint32Array;
  readonly ghashTable: Uint32Array;
  readonly disposed: boolean;
  dispose(): void;
}

/**
 * Expands an AES-256 key, computes GHASH subkey `H = AES(K, 0)`, and builds
 * the 64-word Shoup multiplication table once for reuse across messages.
 */
export function prepareAes256GcmKey(key: Uint8Array): PreparedAes256GcmKey {
  const rk = expandAes256Key(key);
  const h = new Uint32Array(4);
  aes256EncryptWords(rk, 0, 0, 0, 0, h);
  const ghashTable = buildGhashTable(h[0]!, h[1]!, h[2]!, h[3]!);
  let disposed = false;
  return {
    rk,
    h,
    ghashTable,
    get disposed(): boolean {
      return disposed;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      rk.fill(0);
      h.fill(0);
      ghashTable.fill(0);
    },
  };
}

function ghashWithTable(
  table: Uint32Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
  out: Uint32Array,
): void {
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;
  if (aad.byteLength > 0) {
    ghashUpdate(out, table, aad);
  }
  if (ciphertext.byteLength > 0) {
    ghashUpdate(out, table, ciphertext);
  }
  const aadBits = aad.byteLength * 8;
  const ctBits = ciphertext.byteLength * 8;
  out[0] = (out[0]! ^ Math.floor(aadBits / 0x1_0000_0000)) >>> 0;
  out[1] = (out[1]! ^ (aadBits >>> 0)) >>> 0;
  out[2] = (out[2]! ^ Math.floor(ctBits / 0x1_0000_0000)) >>> 0;
  out[3] = (out[3]! ^ (ctBits >>> 0)) >>> 0;
  ghashMulState(out, table);
}

function gctr(
  rk: Uint32Array,
  cb0: number,
  cb1: number,
  cb2: number,
  ctrStart: number,
  input: Uint8Array,
  out: Uint8Array,
): void {
  const len = input.byteLength;
  const ks = new Uint32Array(4);
  let ctr = ctrStart >>> 0;
  let offset = 0;
  try {
    while (offset + AES_BLOCK_BYTES <= len) {
      aes256EncryptWords(rk, cb0, cb1, cb2, ctr, ks);
      const k0 = ks[0]!;
      const k1 = ks[1]!;
      const k2 = ks[2]!;
      const k3 = ks[3]!;
      out[offset] = input[offset]! ^ (k0 >>> 24);
      out[offset + 1] = input[offset + 1]! ^ ((k0 >>> 16) & 0xff);
      out[offset + 2] = input[offset + 2]! ^ ((k0 >>> 8) & 0xff);
      out[offset + 3] = input[offset + 3]! ^ (k0 & 0xff);
      out[offset + 4] = input[offset + 4]! ^ (k1 >>> 24);
      out[offset + 5] = input[offset + 5]! ^ ((k1 >>> 16) & 0xff);
      out[offset + 6] = input[offset + 6]! ^ ((k1 >>> 8) & 0xff);
      out[offset + 7] = input[offset + 7]! ^ (k1 & 0xff);
      out[offset + 8] = input[offset + 8]! ^ (k2 >>> 24);
      out[offset + 9] = input[offset + 9]! ^ ((k2 >>> 16) & 0xff);
      out[offset + 10] = input[offset + 10]! ^ ((k2 >>> 8) & 0xff);
      out[offset + 11] = input[offset + 11]! ^ (k2 & 0xff);
      out[offset + 12] = input[offset + 12]! ^ (k3 >>> 24);
      out[offset + 13] = input[offset + 13]! ^ ((k3 >>> 16) & 0xff);
      out[offset + 14] = input[offset + 14]! ^ ((k3 >>> 8) & 0xff);
      out[offset + 15] = input[offset + 15]! ^ (k3 & 0xff);
      ctr = (ctr + 1) >>> 0;
      offset += AES_BLOCK_BYTES;
    }
    const rem = len - offset;
    if (rem > 0) {
      aes256EncryptWords(rk, cb0, cb1, cb2, ctr, ks);
      for (let i = 0; i < rem; i += 1) {
        const word = ks[i >>> 2]!;
        out[offset + i] = input[offset + i]! ^ ((word >>> (24 - ((i & 3) << 3))) & 0xff);
      }
    }
  } finally {
    ks.fill(0);
  }
}

/**
 * Encrypts plaintext with a pre-expanded AES-256-GCM key (96-bit IV, 128-bit tag).
 * Returns `ciphertext || tag` matching WebCrypto and Rust `aes-gcm`.
 */
export function aes256GcmEncryptPrepared(
  prepared: PreparedAes256GcmKey,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (prepared.disposed) {
    throw new Error("Prepared AES-256-GCM key has been disposed.");
  }
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`Invalid AES-GCM nonce length: expected ${AES_GCM_IV_BYTES}, got ${iv.byteLength}.`);
  }
  if (plaintext.byteLength > AES_GCM_MAX_MESSAGE_BYTES) {
    throw new Error(
      `AES-GCM plaintext exceeds NIST SP 800-38D maximum length (${AES_GCM_MAX_MESSAGE_BYTES} bytes).`,
    );
  }
  const s0 = new Uint32Array(4);
  const g = new Uint32Array(4);
  const cb0 = readBe32(iv, 0);
  const cb1 = readBe32(iv, 4);
  const cb2 = readBe32(iv, 8);
  try {
    aes256EncryptWords(prepared.rk, cb0, cb1, cb2, 1, s0);
    const out = new Uint8Array(plaintext.byteLength + AES_GCM_TAG_BYTES);
    const ciphertext = out.subarray(0, plaintext.byteLength);
    gctr(prepared.rk, cb0, cb1, cb2, 2, plaintext, ciphertext);
    ghashWithTable(prepared.ghashTable, aad, ciphertext, g);
    const tagOff = plaintext.byteLength;
    writeBe32(out, tagOff, (g[0]! ^ s0[0]!) >>> 0);
    writeBe32(out, tagOff + 4, (g[1]! ^ s0[1]!) >>> 0);
    writeBe32(out, tagOff + 8, (g[2]! ^ s0[2]!) >>> 0);
    writeBe32(out, tagOff + 12, (g[3]! ^ s0[3]!) >>> 0);
    return out;
  } finally {
    s0.fill(0);
    g.fill(0);
  }
}

/**
 * Encrypts plaintext with AES-256-GCM (96-bit IV, 128-bit tag).
 * Returns `ciphertext || tag` matching WebCrypto and Rust `aes-gcm`.
 */
export function aes256GcmEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const prepared = prepareAes256GcmKey(key);
  try {
    return aes256GcmEncryptPrepared(prepared, iv, plaintext, aad);
  } finally {
    prepared.dispose();
  }
}

/**
 * Decrypts `ciphertext || tag` with a pre-expanded AES-256-GCM key (96-bit IV,
 * 128-bit tag). Verifies the authentication tag in constant time before
 * decrypting and throws on any mismatch without returning partial plaintext.
 */
export function aes256GcmDecryptPrepared(
  prepared: PreparedAes256GcmKey,
  iv: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (prepared.disposed) {
    throw new Error("Prepared AES-256-GCM key has been disposed.");
  }
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`Invalid AES-GCM nonce length: expected ${AES_GCM_IV_BYTES}, got ${iv.byteLength}.`);
  }
  if (ciphertextWithTag.byteLength < AES_GCM_TAG_BYTES) {
    throw new Error("AES-GCM ciphertext too short (missing 16-byte authentication tag).");
  }
  const ctLen = ciphertextWithTag.byteLength - AES_GCM_TAG_BYTES;
  if (ctLen > AES_GCM_MAX_MESSAGE_BYTES) {
    throw new Error(
      `AES-GCM ciphertext exceeds NIST SP 800-38D maximum length (${AES_GCM_MAX_MESSAGE_BYTES} bytes).`,
    );
  }
  const ciphertext = ciphertextWithTag.subarray(0, ctLen);
  const tag = ciphertextWithTag.subarray(ctLen);

  const s0 = new Uint32Array(4);
  const g = new Uint32Array(4);
  const expectedTag = new Uint8Array(AES_GCM_TAG_BYTES);
  const cb0 = readBe32(iv, 0);
  const cb1 = readBe32(iv, 4);
  const cb2 = readBe32(iv, 8);
  try {
    aes256EncryptWords(prepared.rk, cb0, cb1, cb2, 1, s0);
    ghashWithTable(prepared.ghashTable, aad, ciphertext, g);
    writeBe32(expectedTag, 0, (g[0]! ^ s0[0]!) >>> 0);
    writeBe32(expectedTag, 4, (g[1]! ^ s0[1]!) >>> 0);
    writeBe32(expectedTag, 8, (g[2]! ^ s0[2]!) >>> 0);
    writeBe32(expectedTag, 12, (g[3]! ^ s0[3]!) >>> 0);
    if (!constantTimeEqual(tag, expectedTag)) {
      throw new Error("AES-GCM authentication failed.");
    }
    const plaintext = new Uint8Array(ctLen);
    gctr(prepared.rk, cb0, cb1, cb2, 2, ciphertext, plaintext);
    return plaintext;
  } finally {
    expectedTag.fill(0);
    s0.fill(0);
    g.fill(0);
  }
}

/**
 * Decrypts `ciphertext || tag` with AES-256-GCM (96-bit IV, 128-bit tag).
 * Verifies the authentication tag in constant time before decrypting and throws
 * on any mismatch without returning partial plaintext.
 */
export function aes256GcmDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const prepared = prepareAes256GcmKey(key);
  try {
    return aes256GcmDecryptPrepared(prepared, iv, ciphertextWithTag, aad);
  } finally {
    prepared.dispose();
  }
}
