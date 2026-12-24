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

function expandAes256Key(key: Uint8Array): Uint8Array {
  if (key.byteLength !== AES_256_KEY_BYTES) {
    throw new Error(`Invalid AES-256 key length: expected ${AES_256_KEY_BYTES}, got ${key.byteLength}.`);
  }
  const roundKeys = new Uint8Array((AES_256_ROUNDS + 1) * AES_BLOCK_BYTES);
  roundKeys.set(key);
  let rcon = 1;
  let bytesGenerated = AES_256_KEY_BYTES;
  const temp = new Uint8Array(4);
  while (bytesGenerated < roundKeys.byteLength) {
    temp[0] = roundKeys[bytesGenerated - 4]!;
    temp[1] = roundKeys[bytesGenerated - 3]!;
    temp[2] = roundKeys[bytesGenerated - 2]!;
    temp[3] = roundKeys[bytesGenerated - 1]!;

    const wordIndex = bytesGenerated >>> 2;
    if (wordIndex % 8 === 0) {
      const t0 = temp[0]!;
      temp[0] = AES_SBOX[temp[1]!]! ^ rcon;
      temp[1] = AES_SBOX[temp[2]!]!;
      temp[2] = AES_SBOX[temp[3]!]!;
      temp[3] = AES_SBOX[t0]!;
      rcon = xtime(rcon);
    } else if (wordIndex % 8 === 4) {
      temp[0] = AES_SBOX[temp[0]!]!;
      temp[1] = AES_SBOX[temp[1]!]!;
      temp[2] = AES_SBOX[temp[2]!]!;
      temp[3] = AES_SBOX[temp[3]!]!;
    }

    for (let i = 0; i < 4; i += 1) {
      roundKeys[bytesGenerated] = roundKeys[bytesGenerated - AES_256_KEY_BYTES]! ^ temp[i]!;
      bytesGenerated += 1;
    }
  }
  temp.fill(0);
  return roundKeys;
}

function aes256EncryptBlock(
  roundKeys: Uint8Array,
  input: Uint8Array,
  output: Uint8Array,
): void {
  const s = new Uint8Array(AES_BLOCK_BYTES);
  for (let i = 0; i < AES_BLOCK_BYTES; i += 1) {
    s[i] = input[i]! ^ roundKeys[i]!;
  }

  for (let round = 1; round <= AES_256_ROUNDS; round += 1) {
    // SubBytes
    for (let i = 0; i < AES_BLOCK_BYTES; i += 1) {
      s[i] = AES_SBOX[s[i]!]!;
    }

    // ShiftRows (column-major state)
    let tmp = s[1]!;
    s[1] = s[5]!;
    s[5] = s[9]!;
    s[9] = s[13]!;
    s[13] = tmp;

    tmp = s[2]!;
    s[2] = s[10]!;
    s[10] = tmp;
    tmp = s[6]!;
    s[6] = s[14]!;
    s[14] = tmp;

    tmp = s[3]!;
    s[3] = s[15]!;
    s[15] = s[11]!;
    s[11] = s[7]!;
    s[7] = tmp;

    // MixColumns (omitted on final round)
    if (round < AES_256_ROUNDS) {
      for (let col = 0; col < 16; col += 4) {
        const c0 = s[col]!;
        const c1 = s[col + 1]!;
        const c2 = s[col + 2]!;
        const c3 = s[col + 3]!;
        const t = c0 ^ c1 ^ c2 ^ c3;
        s[col] = c0 ^ t ^ xtime(c0 ^ c1);
        s[col + 1] = c1 ^ t ^ xtime(c1 ^ c2);
        s[col + 2] = c2 ^ t ^ xtime(c2 ^ c3);
        s[col + 3] = c3 ^ t ^ xtime(c3 ^ c0);
      }
    }

    // AddRoundKey
    const rkOffset = round * AES_BLOCK_BYTES;
    for (let i = 0; i < AES_BLOCK_BYTES; i += 1) {
      s[i] = s[i]! ^ roundKeys[rkOffset + i]!;
    }
  }

  output.set(s);
  s.fill(0);
}

/** Multiplies two 128-bit elements in GF(2^128) modulo x^128 + x^7 + x^2 + x + 1 (in-place on `x`). */
function ghashMul(x: Uint8Array, hView: DataView): void {
  let z0 = 0;
  let z1 = 0;
  let z2 = 0;
  let z3 = 0;
  let v0 = hView.getUint32(0, false);
  let v1 = hView.getUint32(4, false);
  let v2 = hView.getUint32(8, false);
  let v3 = hView.getUint32(12, false);

  for (let byteIdx = 0; byteIdx < AES_BLOCK_BYTES; byteIdx += 1) {
    const xb = x[byteIdx]!;
    for (let bit = 7; bit >= 0; bit -= 1) {
      const mask = -((xb >>> bit) & 1);
      z0 ^= v0 & mask;
      z1 ^= v1 & mask;
      z2 ^= v2 & mask;
      z3 ^= v3 & mask;

      const lsbMask = -(v3 & 1);
      v3 = ((v3 >>> 1) | ((v2 & 1) << 31)) >>> 0;
      v2 = ((v2 >>> 1) | ((v1 & 1) << 31)) >>> 0;
      v1 = ((v1 >>> 1) | ((v0 & 1) << 31)) >>> 0;
      v0 = ((v0 >>> 1) ^ (0xe1000000 & lsbMask)) >>> 0;
    }
  }

  const outView = new DataView(x.buffer, x.byteOffset, AES_BLOCK_BYTES);
  outView.setUint32(0, z0 >>> 0, false);
  outView.setUint32(4, z1 >>> 0, false);
  outView.setUint32(8, z2 >>> 0, false);
  outView.setUint32(12, z3 >>> 0, false);
}

function ghashUpdate(y: Uint8Array, hView: DataView, data: Uint8Array): void {
  const len = data.byteLength;
  let offset = 0;
  while (offset + AES_BLOCK_BYTES <= len) {
    for (let i = 0; i < AES_BLOCK_BYTES; i += 1) {
      y[i] = y[i]! ^ data[offset + i]!;
    }
    ghashMul(y, hView);
    offset += AES_BLOCK_BYTES;
  }
  const rem = len - offset;
  if (rem > 0) {
    for (let i = 0; i < rem; i += 1) {
      y[i] = y[i]! ^ data[offset + i]!;
    }
    ghashMul(y, hView);
  }
}

function ghash(h: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const y = new Uint8Array(AES_BLOCK_BYTES);
  const hView = new DataView(h.buffer, h.byteOffset, AES_BLOCK_BYTES);
  ghashUpdate(y, hView, aad);
  ghashUpdate(y, hView, ciphertext);

  const lenBlock = new Uint8Array(AES_BLOCK_BYTES);
  const lenView = new DataView(lenBlock.buffer);
  const aadBits = aad.byteLength * 8;
  const ctBits = ciphertext.byteLength * 8;
  lenView.setUint32(0, Math.floor(aadBits / 0x1_0000_0000), false);
  lenView.setUint32(4, aadBits >>> 0, false);
  lenView.setUint32(8, Math.floor(ctBits / 0x1_0000_0000), false);
  lenView.setUint32(12, ctBits >>> 0, false);
  ghashUpdate(y, hView, lenBlock);
  return y;
}

function inc32(block: Uint8Array): void {
  const view = new DataView(block.buffer, block.byteOffset, AES_BLOCK_BYTES);
  view.setUint32(12, (view.getUint32(12, false) + 1) >>> 0, false);
}

function gctr(roundKeys: Uint8Array, icb: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.byteLength);
  const cb = new Uint8Array(AES_BLOCK_BYTES);
  const keystream = new Uint8Array(AES_BLOCK_BYTES);
  cb.set(icb);
  try {
    let offset = 0;
    while (offset < input.byteLength) {
      aes256EncryptBlock(roundKeys, cb, keystream);
      const chunk = Math.min(AES_BLOCK_BYTES, input.byteLength - offset);
      for (let i = 0; i < chunk; i += 1) {
        out[offset + i] = input[offset + i]! ^ keystream[i]!;
      }
      inc32(cb);
      offset += chunk;
    }
    return out;
  } finally {
    cb.fill(0);
    keystream.fill(0);
  }
}

function initGcmState(
  roundKeys: Uint8Array,
  iv: Uint8Array,
): { h: Uint8Array; j0: Uint8Array; s0: Uint8Array; cb1: Uint8Array } {
  const h = new Uint8Array(AES_BLOCK_BYTES);
  aes256EncryptBlock(roundKeys, new Uint8Array(AES_BLOCK_BYTES), h);
  const j0 = new Uint8Array(AES_BLOCK_BYTES);
  j0.set(iv, 0);
  j0[15] = 1;
  const s0 = new Uint8Array(AES_BLOCK_BYTES);
  aes256EncryptBlock(roundKeys, j0, s0);
  const cb1 = new Uint8Array(AES_BLOCK_BYTES);
  cb1.set(j0);
  inc32(cb1);
  return { h, j0, s0, cb1 };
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
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`Invalid AES-GCM nonce length: expected ${AES_GCM_IV_BYTES}, got ${iv.byteLength}.`);
  }
  if (plaintext.byteLength > AES_GCM_MAX_MESSAGE_BYTES) {
    throw new Error(
      `AES-GCM plaintext exceeds NIST SP 800-38D maximum length (${AES_GCM_MAX_MESSAGE_BYTES} bytes).`,
    );
  }
  const roundKeys = expandAes256Key(key);
  const { h, j0, s0, cb1 } = initGcmState(roundKeys, iv);
  try {
    const ciphertext = gctr(roundKeys, cb1, plaintext);
    const s = ghash(h, aad, ciphertext);
    const out = new Uint8Array(ciphertext.byteLength + AES_GCM_TAG_BYTES);
    out.set(ciphertext, 0);
    for (let i = 0; i < AES_GCM_TAG_BYTES; i += 1) {
      out[ciphertext.byteLength + i] = s[i]! ^ s0[i]!;
    }
    s.fill(0);
    return out;
  } finally {
    roundKeys.fill(0);
    h.fill(0);
    j0.fill(0);
    s0.fill(0);
    cb1.fill(0);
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

  const roundKeys = expandAes256Key(key);
  const { h, j0, s0, cb1 } = initGcmState(roundKeys, iv);
  const expectedTag = new Uint8Array(AES_GCM_TAG_BYTES);
  try {
    const s = ghash(h, aad, ciphertext);
    for (let i = 0; i < AES_GCM_TAG_BYTES; i += 1) {
      expectedTag[i] = s[i]! ^ s0[i]!;
    }
    s.fill(0);
    if (!constantTimeEqual(tag, expectedTag)) {
      throw new Error("AES-GCM authentication failed.");
    }
    return gctr(roundKeys, cb1, ciphertext);
  } finally {
    expectedTag.fill(0);
    roundKeys.fill(0);
    h.fill(0);
    j0.fill(0);
    s0.fill(0);
    cb1.fill(0);
  }
}
