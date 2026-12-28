// Deterministic Canonical JSON, Encoding (Hex/Base64URL/Base58BTC),
// libp2p Ed25519 PeerId Derivation, and Password Room Topic Derivation.
// Byte-for-byte identical to crates/core/src/canonical.rs.

import {
  DOMAIN_EVENT_V1,
  DOMAIN_INVITE_V1,
  DOMAIN_PRESENCE_V1,
  type InviteSignablePayload,
  type SignablePresencePayload,
  type SignedEventBody,
} from './schema.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ---------------------------------------------------------------------------
// Canonical JSON Serialization (UTF-8 / ASCII Lexicographic Key Sort)
// ---------------------------------------------------------------------------
function compareKeysLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const MAX_CANONICAL_DEPTH = 128;

function canonicalStringifyInner(value: unknown, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error('Canonical JSON exceeds maximum nesting depth');
  }
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) {
      throw new Error(`Canonical JSON does not support non-finite number: ${String(n)}`);
    }
    return Object.is(n, -0) ? '0' : JSON.stringify(n);
  }
  if (t === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts.push(item === undefined ? 'null' : canonicalStringifyInner(item, depth + 1));
    }
    return `[${parts.join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(compareKeysLex);
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalStringifyInner(v, depth + 1)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`Canonical JSON unsupported type: ${t}`);
}

export function canonicalStringify(value: unknown): string {
  return canonicalStringifyInner(value, 0);
}

export function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

export function canonicalBytes(value: unknown): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(textEncoder.encode(canonicalStringify(value)));
}

export function utf8Encode(str: string): Uint8Array<ArrayBuffer> {
  return toArrayBufferBytes(textEncoder.encode(str));
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

// ---------------------------------------------------------------------------
// Hex Encoding / Decoding
// ---------------------------------------------------------------------------
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
);

export function bytesToHex(bytes: Uint8Array): string {
  const parts = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    parts[i] = HEX_TABLE[bytes[i]!]!;
  }
  return parts.join('');
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base64URL Encoding / Decoding (RFC 4648 Section 5, no padding, stack-safe)
// ---------------------------------------------------------------------------
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_ENC = new Uint8Array(64);
const B64URL_DEC = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
  const code = B64URL_ALPHABET.charCodeAt(i);
  B64URL_ENC[i] = code;
  B64URL_DEC[code] = i;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  const rem = len % 3;
  const mainLen = len - rem;
  const outLen = (mainLen / 3) * 4 + (rem === 0 ? 0 : rem + 1);
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < mainLen; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out[o++] = B64URL_ENC[(n >>> 18) & 63]!;
    out[o++] = B64URL_ENC[(n >>> 12) & 63]!;
    out[o++] = B64URL_ENC[(n >>> 6) & 63]!;
    out[o++] = B64URL_ENC[n & 63]!;
  }
  if (rem === 1) {
    const b0 = bytes[mainLen]!;
    out[o++] = B64URL_ENC[(b0 >>> 2) & 63]!;
    out[o++] = B64URL_ENC[(b0 << 4) & 63]!;
  } else if (rem === 2) {
    const b0 = bytes[mainLen]!;
    const b1 = bytes[mainLen + 1]!;
    out[o++] = B64URL_ENC[(b0 >>> 2) & 63]!;
    out[o++] = B64URL_ENC[((b0 << 4) | (b1 >>> 4)) & 63]!;
    out[o++] = B64URL_ENC[(b1 << 2) & 63]!;
  }
  return textDecoder.decode(out);
}

function decodeBase64UrlChar(code: number): number {
  const val = code < 128 ? B64URL_DEC[code]! : -1;
  if (val < 0) {
    throw new Error('Invalid base64url string');
  }
  return val;
}

export function base64UrlDecode(str: string): Uint8Array {
  const clean = str.trim();
  const len = clean.length;
  if (len === 0) return new Uint8Array(0);
  const rem = len % 4;
  if (rem === 1) {
    throw new Error('Invalid base64url string');
  }
  const mainLen = len - rem;
  const outLen = (mainLen / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < mainLen; i += 4) {
    const c0 = decodeBase64UrlChar(clean.charCodeAt(i));
    const c1 = decodeBase64UrlChar(clean.charCodeAt(i + 1));
    const c2 = decodeBase64UrlChar(clean.charCodeAt(i + 2));
    const c3 = decodeBase64UrlChar(clean.charCodeAt(i + 3));
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[o++] = (n >>> 16) & 0xff;
    out[o++] = (n >>> 8) & 0xff;
    out[o++] = n & 0xff;
  }
  if (rem === 2) {
    const c0 = decodeBase64UrlChar(clean.charCodeAt(mainLen));
    const c1 = decodeBase64UrlChar(clean.charCodeAt(mainLen + 1));
    if ((c1 & 0x0f) !== 0) {
      throw new Error('Invalid base64url trailing bits');
    }
    out[o++] = (c0 << 2) | (c1 >>> 4);
  } else if (rem === 3) {
    const c0 = decodeBase64UrlChar(clean.charCodeAt(mainLen));
    const c1 = decodeBase64UrlChar(clean.charCodeAt(mainLen + 1));
    const c2 = decodeBase64UrlChar(clean.charCodeAt(mainLen + 2));
    if ((c2 & 0x03) !== 0) {
      throw new Error('Invalid base64url trailing bits');
    }
    out[o++] = (c0 << 2) | (c1 >>> 4);
    out[o++] = ((c1 << 4) | (c2 >>> 2)) & 0xff;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base58BTC Encoding / Decoding (Bitcoin Alphabet — matches libp2p bs58)
// ---------------------------------------------------------------------------
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>();
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  const ch = BASE58_ALPHABET[i];
  if (ch !== undefined) BASE58_MAP.set(ch, i);
}

export function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) {
    zeros++;
  }
  const digits: number[] = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i] ?? 0;
    for (let j = 0; j < digits.length; j++) {
      carry += (digits[j] ?? 0) << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let result = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = digits[i] ?? 0;
    const ch = BASE58_ALPHABET[d];
    if (ch !== undefined) result += ch;
  }
  return result;
}

export function base58Decode(str: string): Uint8Array {
  if (str.length === 0) return new Uint8Array(0);
  let zeros = 0;
  while (zeros < str.length && str[zeros] === '1') {
    zeros++;
  }
  const bytes: number[] = [0];
  for (let i = zeros; i < str.length; i++) {
    const ch = str[i];
    const val = ch !== undefined ? BASE58_MAP.get(ch) : undefined;
    if (val === undefined) {
      throw new Error(`Invalid Base58 character: ${String(ch)}`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += (bytes[j] ?? 0) * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // Trim any leading zero digit created by initial [0] if non-zero bytes exist
  while (bytes.length > 1 && bytes[bytes.length - 1] === 0) {
    bytes.pop();
  }
  const hasPayload = zeros < str.length;
  const out = new Uint8Array(zeros + (hasPayload ? bytes.length : 0));
  if (hasPayload) {
    for (let i = 0; i < bytes.length; i++) {
      out[zeros + i] = bytes[bytes.length - 1 - i] ?? 0;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// libp2p Ed25519 PeerId Derivation (Identity Multihash, 38 bytes -> Base58BTC)
// Prefix: [0x00 (identity), 0x24 (len 36), 0x08, 0x01 (Ed25519), 0x12, 0x20 (32B key)]
// ---------------------------------------------------------------------------
const LIBP2P_ED25519_PREFIX = new Uint8Array([0x00, 0x24, 0x08, 0x01, 0x12, 0x20]);

export function derivePeerIdFromPublicKeyBytes(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) {
    throw new Error(`Ed25519 public key must be 32 bytes, got ${publicKey.length}`);
  }
  const multihash = new Uint8Array(38);
  multihash.set(LIBP2P_ED25519_PREFIX, 0);
  multihash.set(publicKey, 6);
  return base58Encode(multihash);
}

export function derivePeerIdFromPublicKeyHex(publicKeyHex: string): string {
  const pubBytes = hexToBytes(publicKeyHex);
  return derivePeerIdFromPublicKeyBytes(pubBytes);
}

export function extractPublicKeyHexFromPeerId(peerId: string): string | null {
  try {
    const raw = base58Decode(peerId.trim());
    if (raw.length !== 38) return null;
    for (let i = 0; i < LIBP2P_ED25519_PREFIX.length; i++) {
      if (raw[i] !== LIBP2P_ED25519_PREFIX[i]) return null;
    }
    return bytesToHex(raw.subarray(6, 38));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Domain-Separated Signing Byte Builders
// ---------------------------------------------------------------------------
export function buildInviteSigningBytes(payload: InviteSignablePayload): Uint8Array {
  return utf8Encode(DOMAIN_INVITE_V1 + canonicalStringify(payload));
}

export function buildEventSigningBytes<T>(body: SignedEventBody<T>): Uint8Array {
  return utf8Encode(DOMAIN_EVENT_V1 + canonicalStringify(body));
}

export function buildPresenceSigningBytes(payload: SignablePresencePayload): Uint8Array {
  return utf8Encode(DOMAIN_PRESENCE_V1 + canonicalStringify(payload));
}

// ---------------------------------------------------------------------------
// Decentralized Password Room Derivation (HMAC-SHA256 — Zero Central Server)
// Identical to crates/core/src/identity.rs::derive_password_room
// ---------------------------------------------------------------------------
async function hmacSha256Hex(keyStr: string, messageStr: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    utf8Encode(keyStr),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, utf8Encode(messageStr));
  return bytesToHex(new Uint8Array(sig));
}

export interface DerivedPasswordRoom {
  roomId: string;
  gossipTopic: string;
  roomKeyHex: string;
}

export async function derivePasswordRoom(password: string): Promise<DerivedPasswordRoom> {
  const normalized = password.trim();
  if (normalized.length < 3) {
    throw new Error('A senha da sala deve ter pelo menos 3 caracteres.');
  }
  const [idMac, topicMac, keyMac] = await Promise.all([
    hmacSha256Hex('ridisc:password-room-id:v1', normalized),
    hmacSha256Hex('ridisc:password-room-topic:v1', normalized),
    hmacSha256Hex('ridisc:password-room-key:v1', normalized),
  ]);
  return {
    roomId: `pw_${idMac.slice(0, 32)}`,
    gossipTopic: `/ridisc/room/v1/${topicMac}`,
    roomKeyHex: keyMac,
  };
}
