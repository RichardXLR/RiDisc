// Zero-Bypass Cryptographic Room Knock & Admission Gate Primitives (v2.1.0)
// Pure Web Crypto API (ECDH P-256 + AES-256-GCM + SHA-256) + Ed25519 (@ridisc/protocol)
// Zero external dependencies; identical behavior across Desktop (WebView2), Web, Android & iOS.

import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  canonicalStringify,
  derivePeerIdFromPublicKeyHex,
  toArrayBufferBytes,
  utf8Decode,
  utf8Encode,
} from './canonical.js';
import { verifyEd25519Signature } from './invite.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  DOMAIN_ROOM_SEAL_V1,
  MAX_FORCED_MOD_PEERS,
  MAX_ROOM_AUTH_PAYLOAD_LENGTH,
  MAX_ROOM_SOUNDBOARD_CLIPS,
  type RoomAdmissionGrant,
  type RoomModerationAction,
  type RoomModerationActionKind,
  type RoomPermissionsState,
  type RoomProbeMetadata,
  type RoomSoundboardClipMeta,
  type RoomSoundboardManifest,
  type RoomSpotlightTarget,
  type RoomWatchPartyGrant,
  type RoomWatchPartyState,
  type SealedRoomAdmissionPayload,
  type WatchPartyFileRef,
  type WatchPartySourceKind,
} from './schema.js';
import {
  isValidHex,
  isValidPublicKeyHex,
  isValidSignatureHex,
  verifyPeerIdMatchesPublicKey,
} from './validation.js';

export const ROOM_ADMISSION_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const ROOM_AUTH_CLOCK_SKEW_MS = 120_000;

const ECDH_P256_RAW_PUBKEY_BYTES = 65;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const MAX_SEALED_PAYLOAD_BYTES = 32_768;

export interface RoomProbeAckSignable extends Omit<RoomProbeMetadata, 'signatureHex'> {}

export interface RoomJoinRequestSignable {
  requestId: string;
  roomId: string;
  roomSessionId: string;
  peerId: string;
  publicKeyHex: string;
  name: string;
  color: string;
  avatar: string | null;
  guestEcdhPubB64: string;
  ts: number;
}

export interface RoomJoinCancelSignable {
  requestId: string;
  roomId: string;
  roomSessionId: string;
  peerId: string;
  publicKeyHex: string;
  ts: number;
}

export interface RoomJoinDecisionSignable {
  requestId: string;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  targetPeerId: string;
  approved: boolean;
  sealedKeyB64: string | null;
  reason: string | null;
  ts: number;
}

export interface RoomAdmissionGrantSignable extends Omit<RoomAdmissionGrant, 'signatureHex'> {}

export interface RoomClosedSignable {
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  ts: number;
}

export interface RoomOwnerHandoffSignable {
  roomId: string;
  roomSessionId: string;
  previousOwnerPeerId: string;
  newOwnerPeerId: string;
  newOwnerPublicKeyHex: string;
  newOwnerName: string;
  ownerEpoch: number;
  ts: number;
}

export interface VerifyRoomAdmissionGrantExpected {
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  peerId?: string;
  nowMs?: number;
}

/**
 * Compact deterministic representation for large data-URL avatars so canonical
 * join-request payloads always remain well below `MAX_ROOM_AUTH_PAYLOAD_LENGTH`
 * (16 KiB) while still binding every character of the avatar into the Ed25519 signature.
 */
function compactAvatarForCanonical(avatar: string | null | undefined): string | null {
  if (typeof avatar !== 'string' || avatar.length === 0) return null;
  if (avatar.length <= 1024) return avatar;

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  for (let i = 0; i < avatar.length; i += 1) {
    const code = avatar.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (code ^ (i * 31)), 0xc2b2ae35) >>> 0;
    h4 = Math.imul((h4 + code) ^ (h1 >>> 7), 0x27d4eb2f) >>> 0;
  }
  return `avfp:${avatar.length}:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}${h3.toString(16).padStart(8, '0')}${h4.toString(16).padStart(8, '0')}`;
}

/**
 * Generates per-session CSPRNG secrets independent of the room password:
 * - `roomSessionId`: 128-bit lowercase hex (32 chars)
 * - `roomSessionKeyHex`: 256-bit lowercase hex (64 chars)
 */
export function generateRoomSessionSecrets(): {
  roomSessionId: string;
  roomSessionKeyHex: string;
} {
  const sessionIdBytes = new Uint8Array(16);
  const sessionKeyBytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(sessionIdBytes);
  globalThis.crypto.getRandomValues(sessionKeyBytes);
  return {
    roomSessionId: bytesToHex(sessionIdBytes),
    roomSessionKeyHex: bytesToHex(sessionKeyBytes),
  };
}

export function isValidEcdhP256PublicKeyB64(b64: string): boolean {
  if (typeof b64 !== 'string' || b64.length < 80 || b64.length > 128) return false;
  try {
    const bytes = base64UrlDecode(b64);
    return bytes.length === ECDH_P256_RAW_PUBKEY_BYTES && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

export function buildRoomProbeAckCanonical(input: RoomProbeAckSignable): string {
  return canonicalStringify({
    type: 'room-probe-ack',
    version: 1,
    roomId: input.roomId,
    roomName: input.roomName,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    ownerName: input.ownerName,
    requiresApproval: Boolean(input.requiresApproval),
    ts: input.ts,
  });
}

export function buildRoomJoinRequestCanonical(input: RoomJoinRequestSignable): string {
  return canonicalStringify({
    type: 'room-join-request',
    version: 1,
    requestId: input.requestId,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    peerId: input.peerId,
    publicKeyHex: input.publicKeyHex.toLowerCase(),
    name: input.name,
    color: input.color,
    avatar: compactAvatarForCanonical(input.avatar),
    guestEcdhPubB64: input.guestEcdhPubB64,
    ts: input.ts,
  });
}

export function buildRoomJoinCancelCanonical(input: RoomJoinCancelSignable): string {
  return canonicalStringify({
    type: 'room-join-cancel',
    version: 1,
    requestId: input.requestId,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    peerId: input.peerId,
    publicKeyHex: input.publicKeyHex.toLowerCase(),
    ts: input.ts,
  });
}

export function buildRoomJoinDecisionCanonical(input: RoomJoinDecisionSignable): string {
  return canonicalStringify({
    type: 'room-join-decision',
    version: 1,
    requestId: input.requestId,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    targetPeerId: input.targetPeerId,
    approved: Boolean(input.approved),
    sealedKeyB64: input.sealedKeyB64 ?? null,
    reason: input.reason ?? null,
    ts: input.ts,
  });
}

export function buildRoomAdmissionGrantCanonical(input: RoomAdmissionGrantSignable): string {
  return canonicalStringify({
    type: 'room-admission-grant',
    version: 1,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    peerId: input.peerId,
    peerPublicKeyHex: input.peerPublicKeyHex.toLowerCase(),
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  });
}

export function buildRoomClosedCanonical(input: RoomClosedSignable): string {
  return canonicalStringify({
    type: 'room-closed',
    version: 1,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    ts: input.ts,
  });
}

export function buildRoomOwnerHandoffCanonical(input: RoomOwnerHandoffSignable): string {
  return canonicalStringify({
    type: 'room-owner-handoff',
    version: 1,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    previousOwnerPeerId: input.previousOwnerPeerId,
    newOwnerPeerId: input.newOwnerPeerId,
    newOwnerPublicKeyHex: input.newOwnerPublicKeyHex.toLowerCase(),
    newOwnerName: input.newOwnerName,
    ownerEpoch: input.ownerEpoch,
    ts: input.ts,
  });
}

/**
 * Verifies an Ed25519 signature over `DOMAIN_ROOM_AUTH_V1 + canonicalPayload`,
 * ensuring `publicKeyHex` cryptographically derives `expectedPeerId`.
 */
export async function verifyRoomAuthPayload(
  publicKeyHex: string,
  expectedPeerId: string,
  canonicalPayload: string,
  signatureHex: string
): Promise<boolean> {
  if (
    typeof publicKeyHex !== 'string' ||
    typeof expectedPeerId !== 'string' ||
    typeof canonicalPayload !== 'string' ||
    typeof signatureHex !== 'string'
  ) {
    return false;
  }
  if (
    expectedPeerId.length === 0 ||
    canonicalPayload.length === 0 ||
    canonicalPayload.length > MAX_ROOM_AUTH_PAYLOAD_LENGTH
  ) {
    return false;
  }
  if (!isValidPublicKeyHex(publicKeyHex) || !isValidSignatureHex(signatureHex)) {
    return false;
  }

  const normalizedPub = publicKeyHex.toLowerCase();
  try {
    if (derivePeerIdFromPublicKeyHex(normalizedPub) !== expectedPeerId) {
      return false;
    }
  } catch {
    return false;
  }

  const payloadBytes = utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonicalPayload}`);
  if (payloadBytes.byteLength > MAX_ROOM_AUTH_PAYLOAD_LENGTH + DOMAIN_ROOM_AUTH_V1.length) {
    return false;
  }
  return verifyEd25519Signature(normalizedPub, payloadBytes, signatureHex.toLowerCase());
}

/**
 * Fully validates an owner-issued `RoomAdmissionGrant`:
 * - Exact match on `roomId`, `roomSessionId`, `ownerPeerId`, `ownerPublicKeyHex` (and optional `peerId`)
 * - Cryptographic `peerId <-> publicKeyHex` binding for BOTH owner and grantee peer
 * - Validity window (`issuedAt <= now + 120s`, `expiresAt > now`, TTL <= 24h)
 * - Valid Ed25519 signature by the room Owner under `DOMAIN_ROOM_AUTH_V1`
 */
export async function verifyRoomAdmissionGrant(
  grant: RoomAdmissionGrant | null | undefined,
  expected: VerifyRoomAdmissionGrantExpected
): Promise<boolean> {
  if (!grant || typeof grant !== 'object') return false;
  if (grant.version !== 1) return false;
  if (
    typeof grant.roomId !== 'string' ||
    typeof grant.roomSessionId !== 'string' ||
    typeof grant.ownerPeerId !== 'string' ||
    typeof grant.ownerPublicKeyHex !== 'string' ||
    typeof grant.peerId !== 'string' ||
    typeof grant.peerPublicKeyHex !== 'string' ||
    typeof grant.signatureHex !== 'string'
  ) {
    return false;
  }
  if (
    !grant.roomId ||
    !grant.roomSessionId ||
    !grant.ownerPeerId ||
    !grant.peerId
  ) {
    return false;
  }
  if (
    grant.roomId !== expected.roomId ||
    grant.roomSessionId !== expected.roomSessionId ||
    grant.ownerPeerId !== expected.ownerPeerId ||
    grant.ownerPublicKeyHex.toLowerCase() !== expected.ownerPublicKeyHex.toLowerCase()
  ) {
    return false;
  }
  if (expected.peerId !== undefined && grant.peerId !== expected.peerId) {
    return false;
  }

  if (
    !isValidPublicKeyHex(grant.ownerPublicKeyHex) ||
    !isValidPublicKeyHex(grant.peerPublicKeyHex) ||
    !isValidSignatureHex(grant.signatureHex)
  ) {
    return false;
  }

  if (
    !verifyPeerIdMatchesPublicKey(grant.ownerPeerId, grant.ownerPublicKeyHex) ||
    !verifyPeerIdMatchesPublicKey(grant.peerId, grant.peerPublicKeyHex)
  ) {
    return false;
  }

  if (
    typeof grant.issuedAt !== 'number' ||
    !Number.isFinite(grant.issuedAt) ||
    typeof grant.expiresAt !== 'number' ||
    !Number.isFinite(grant.expiresAt)
  ) {
    return false;
  }
  const now = expected.nowMs ?? Date.now();
  if (grant.issuedAt > now + ROOM_AUTH_CLOCK_SKEW_MS) return false;
  if (grant.expiresAt <= now) return false;
  if (grant.expiresAt <= grant.issuedAt) return false;
  if (grant.expiresAt - grant.issuedAt > ROOM_ADMISSION_MAX_TTL_MS) return false;

  const canonical = buildRoomAdmissionGrantCanonical({
    version: 1,
    roomId: grant.roomId,
    roomSessionId: grant.roomSessionId,
    ownerPeerId: grant.ownerPeerId,
    ownerPublicKeyHex: grant.ownerPublicKeyHex.toLowerCase(),
    peerId: grant.peerId,
    peerPublicKeyHex: grant.peerPublicKeyHex.toLowerCase(),
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
  });

  return verifyRoomAuthPayload(
    grant.ownerPublicKeyHex,
    grant.ownerPeerId,
    canonical,
    grant.signatureHex
  );
}

/**
 * Generates an ephemeral ECDH P-256 keypair (non-extractable private key +
 * 65-byte uncompressed raw public key encoded as base64url).
 */
export async function generateEphemeralEcdhKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyB64: string;
}> {
  const kp = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const rawPub = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', kp.publicKey));
  return {
    privateKey: kp.privateKey,
    publicKeyB64: base64UrlEncode(rawPub),
  };
}

async function deriveRoomSealAesKey(
  localPrivateKey: CryptoKey,
  remotePublicKey: CryptoKey,
  requestId: string,
  roomSessionId: string
): Promise<{ aesKey: CryptoKey; aad: Uint8Array<ArrayBuffer> }> {
  const sharedBuf = await globalThis.crypto.subtle.deriveBits(
    { name: 'ECDH', public: remotePublicKey },
    localPrivateKey,
    256
  );
  const sharedBytes = new Uint8Array(sharedBuf);
  const contextBytes = utf8Encode(`${DOMAIN_ROOM_SEAL_V1}${requestId}:${roomSessionId}`);
  const kdfInput = new Uint8Array(sharedBytes.length + contextBytes.length);
  kdfInput.set(sharedBytes, 0);
  kdfInput.set(contextBytes, sharedBytes.length);
  const keyMaterial = await globalThis.crypto.subtle.digest('SHA-256', toArrayBufferBytes(kdfInput));
  const aesKey = await globalThis.crypto.subtle.importKey(
    'raw',
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return { aesKey, aad: toArrayBufferBytes(contextBytes) };
}

/**
 * Seals `{ roomSessionKeyHex, grant }` exclusively for the knocking guest's ephemeral
 * ECDH P-256 public key so even an eavesdropper knowing the room password cannot recover
 * `roomSessionKeyHex` from the Lobby channel.
 *
 * Wire format: `base64url(ownerEphemeralPub65 || iv12 || aesGcmCiphertext)`
 */
export async function sealRoomAdmissionSecret(
  guestEcdhPubB64: string,
  requestId: string,
  roomSessionId: string,
  payload: SealedRoomAdmissionPayload
): Promise<string> {
  if (!requestId || !roomSessionId) {
    throw new Error('requestId and roomSessionId are required to seal admission secret');
  }
  if (!payload || !isValidHex(payload.roomSessionKeyHex, 32) || !payload.grant) {
    throw new Error('Invalid SealedRoomAdmissionPayload');
  }
  const guestPubBytes = base64UrlDecode(guestEcdhPubB64);
  if (guestPubBytes.length !== ECDH_P256_RAW_PUBKEY_BYTES || guestPubBytes[0] !== 0x04) {
    throw new Error('Invalid guest ECDH P-256 raw public key');
  }

  const guestPubKey = await globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBufferBytes(guestPubBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const ownerKp = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const ownerPubBytes = new Uint8Array(
    await globalThis.crypto.subtle.exportKey('raw', ownerKp.publicKey)
  );
  if (ownerPubBytes.length !== ECDH_P256_RAW_PUBKEY_BYTES || ownerPubBytes[0] !== 0x04) {
    throw new Error('Unexpected owner ECDH P-256 public key length');
  }

  const { aesKey, aad } = await deriveRoomSealAesKey(
    ownerKp.privateKey,
    guestPubKey,
    requestId,
    roomSessionId
  );
  const iv = new Uint8Array(AES_GCM_IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = utf8Encode(
    JSON.stringify({
      roomSessionKeyHex: payload.roomSessionKeyHex.toLowerCase(),
      grant: payload.grant,
    })
  );
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBufferBytes(iv), additionalData: aad },
    aesKey,
    toArrayBufferBytes(plaintext)
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const packed = new Uint8Array(
    ECDH_P256_RAW_PUBKEY_BYTES + AES_GCM_IV_BYTES + cipherBytes.length
  );
  packed.set(ownerPubBytes, 0);
  packed.set(iv, ECDH_P256_RAW_PUBKEY_BYTES);
  packed.set(cipherBytes, ECDH_P256_RAW_PUBKEY_BYTES + AES_GCM_IV_BYTES);
  return base64UrlEncode(packed);
}

/**
 * Unseals an owner-sealed admission payload using the guest's ephemeral ECDH P-256
 * private key. Returns `null` on any decryption, authentication, or schema failure.
 */
export async function unsealRoomAdmissionSecret(
  guestPrivateKey: CryptoKey,
  sealedB64: string,
  requestId: string,
  roomSessionId: string
): Promise<SealedRoomAdmissionPayload | null> {
  if (
    !guestPrivateKey ||
    typeof sealedB64 !== 'string' ||
    sealedB64.length === 0 ||
    !requestId ||
    !roomSessionId
  ) {
    return null;
  }

  try {
    const packed = base64UrlDecode(sealedB64);
    if (
      packed.length < ECDH_P256_RAW_PUBKEY_BYTES + AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES ||
      packed.length > MAX_SEALED_PAYLOAD_BYTES
    ) {
      return null;
    }
    const ownerPubBytes = packed.slice(0, ECDH_P256_RAW_PUBKEY_BYTES);
    if (ownerPubBytes[0] !== 0x04) return null;
    const iv = packed.slice(
      ECDH_P256_RAW_PUBKEY_BYTES,
      ECDH_P256_RAW_PUBKEY_BYTES + AES_GCM_IV_BYTES
    );
    const cipherBytes = packed.slice(ECDH_P256_RAW_PUBKEY_BYTES + AES_GCM_IV_BYTES);

    const ownerPubKey = await globalThis.crypto.subtle.importKey(
      'raw',
      toArrayBufferBytes(ownerPubBytes),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
    const { aesKey, aad } = await deriveRoomSealAesKey(
      guestPrivateKey,
      ownerPubKey,
      requestId,
      roomSessionId
    );
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBufferBytes(iv), additionalData: aad },
      aesKey,
      toArrayBufferBytes(cipherBytes)
    );
    const parsed: unknown = JSON.parse(utf8Decode(new Uint8Array(plainBuf)));
    if (!parsed || typeof parsed !== 'object') return null;

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.roomSessionKeyHex !== 'string' || !isValidHex(obj.roomSessionKeyHex, 32)) {
      return null;
    }
    const g = obj.grant as Record<string, unknown> | undefined;
    if (
      !g ||
      typeof g !== 'object' ||
      g.version !== 1 ||
      typeof g.roomId !== 'string' ||
      typeof g.roomSessionId !== 'string' ||
      typeof g.ownerPeerId !== 'string' ||
      typeof g.ownerPublicKeyHex !== 'string' ||
      typeof g.peerId !== 'string' ||
      typeof g.peerPublicKeyHex !== 'string' ||
      typeof g.issuedAt !== 'number' ||
      !Number.isFinite(g.issuedAt) ||
      typeof g.expiresAt !== 'number' ||
      !Number.isFinite(g.expiresAt) ||
      typeof g.signatureHex !== 'string'
    ) {
      return null;
    }

    return {
      roomSessionKeyHex: obj.roomSessionKeyHex.toLowerCase(),
      grant: {
        version: 1,
        roomId: g.roomId,
        roomSessionId: g.roomSessionId,
        ownerPeerId: g.ownerPeerId,
        ownerPublicKeyHex: g.ownerPublicKeyHex.toLowerCase(),
        peerId: g.peerId,
        peerPublicKeyHex: g.peerPublicKeyHex.toLowerCase(),
        issuedAt: g.issuedAt,
        expiresAt: g.expiresAt,
        signatureHex: g.signatureHex.toLowerCase(),
      },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Owner-Only Room Permissions, Moderation, Spotlight & Room Soundboard (v2.4)
// ---------------------------------------------------------------------------

export interface VerifyRoomOwnerExpected {
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  minSeq?: number;
  nowMs?: number;
}

export interface RoomPermissionsStateSignable extends Omit<RoomPermissionsState, 'signatureHex'> {}
export interface RoomModerationActionSignable extends Omit<RoomModerationAction, 'signatureHex'> {}
export interface RoomSoundboardManifestSignable extends Omit<RoomSoundboardManifest, 'signatureHex'> {}

const VALID_MOD_ACTIONS: ReadonlySet<string> = new Set<RoomModerationActionKind>([
  'kick',
  'stop-screen',
  'stop-camera',
  'force-mute',
  'unmute',
  'force-deafen',
  'undeafen',
  'mute-all',
  'unmute-all',
]);

function normalizePeerIdList(list: readonly string[]): string[] {
  const uniq = new Set<string>();
  for (const item of list) {
    if (typeof item === 'string' && item.trim().length > 0 && item.length <= 128) {
      uniq.add(item.trim());
    }
  }
  return Array.from(uniq).sort();
}

function normalizeSpotlightTarget(target: RoomSpotlightTarget | null | undefined): RoomSpotlightTarget | null {
  if (!target || typeof target !== 'object') return null;
  if (typeof target.peerId !== 'string' || !target.peerId.trim() || target.peerId.length > 128) {
    return null;
  }
  if (target.kind !== 'screen' && target.kind !== 'camera') {
    return null;
  }
  return { peerId: target.peerId.trim(), kind: target.kind };
}

function isStrictPeerIdList(list: readonly unknown[]): list is string[] {
  const seen = new Set<string>();
  for (const item of list) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > 128 ||
      item !== item.trim() ||
      seen.has(item)
    ) {
      return false;
    }
    seen.add(item);
  }
  return true;
}

function isValidRoomSoundboardClipMeta(clip: unknown): clip is RoomSoundboardClipMeta {
  if (!clip || typeof clip !== 'object') return false;
  const c = clip as Record<string, unknown>;
  if (
    typeof c.id !== 'string' ||
    !c.id ||
    c.id.length > 64 ||
    typeof c.hash !== 'string' ||
    !/^[a-f0-9]{16,64}$/.test(c.hash) ||
    typeof c.name !== 'string' ||
    !c.name ||
    c.name.length > 64 ||
    typeof c.emoji !== 'string' ||
    !c.emoji ||
    c.emoji.length > 16 ||
    typeof c.mime !== 'string' ||
    !c.mime ||
    c.mime.length > 64 ||
    typeof c.sizeBytes !== 'number' ||
    !Number.isInteger(c.sizeBytes) ||
    c.sizeBytes <= 0 ||
    c.sizeBytes > 4 * 1024 * 1024 ||
    typeof c.durationMs !== 'number' ||
    !Number.isFinite(c.durationMs) ||
    c.durationMs <= 0 ||
    typeof c.trimStartSec !== 'number' ||
    !Number.isFinite(c.trimStartSec) ||
    c.trimStartSec < 0 ||
    typeof c.trimEndSec !== 'number' ||
    !Number.isFinite(c.trimEndSec) ||
    c.trimEndSec <= c.trimStartSec ||
    typeof c.volume !== 'number' ||
    !Number.isFinite(c.volume) ||
    c.volume < 0.05 ||
    c.volume > 2.5 ||
    typeof c.addedAt !== 'number' ||
    !Number.isFinite(c.addedAt) ||
    !Array.isArray(c.peaks) ||
    c.peaks.length > 32
  ) {
    return false;
  }
  for (const p of c.peaks) {
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) {
      return false;
    }
  }
  return true;
}

export function buildRoomPermissionsCanonical(input: RoomPermissionsStateSignable): string {
  return canonicalStringify({
    t: 'room-permissions',
    version: 1,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    allowMemberSoundboard: Boolean(input.allowMemberSoundboard),
    forcedMutedPeers: normalizePeerIdList(input.forcedMutedPeers),
    forcedDeafenedPeers: normalizePeerIdList(input.forcedDeafenedPeers),
    spotlight: normalizeSpotlightTarget(input.spotlight),
    seq: input.seq,
    ts: input.ts,
  });
}

export async function verifyRoomPermissionsState(
  state: RoomPermissionsState | null | undefined,
  expected: VerifyRoomOwnerExpected
): Promise<boolean> {
  if (!state || typeof state !== 'object') return false;
  if (state.version !== 1) return false;
  if (
    typeof state.roomId !== 'string' ||
    typeof state.roomSessionId !== 'string' ||
    typeof state.ownerPeerId !== 'string' ||
    typeof state.ownerPublicKeyHex !== 'string' ||
    typeof state.allowMemberSoundboard !== 'boolean' ||
    !Array.isArray(state.forcedMutedPeers) ||
    !Array.isArray(state.forcedDeafenedPeers) ||
    typeof state.seq !== 'number' ||
    !Number.isSafeInteger(state.seq) ||
    state.seq < 1 ||
    typeof state.ts !== 'number' ||
    !Number.isFinite(state.ts) ||
    typeof state.signatureHex !== 'string'
  ) {
    return false;
  }
  if (
    state.forcedMutedPeers.length > MAX_FORCED_MOD_PEERS ||
    state.forcedDeafenedPeers.length > MAX_FORCED_MOD_PEERS ||
    !isStrictPeerIdList(state.forcedMutedPeers) ||
    !isStrictPeerIdList(state.forcedDeafenedPeers)
  ) {
    return false;
  }
  if (
    state.spotlight !== null &&
    (normalizeSpotlightTarget(state.spotlight) === null ||
      state.spotlight.peerId !== state.spotlight.peerId.trim())
  ) {
    return false;
  }
  if (
    state.roomId !== expected.roomId ||
    state.roomSessionId !== expected.roomSessionId ||
    state.ownerPeerId !== expected.ownerPeerId ||
    state.ownerPublicKeyHex.toLowerCase() !== expected.ownerPublicKeyHex.toLowerCase()
  ) {
    return false;
  }
  if (expected.minSeq !== undefined && state.seq < expected.minSeq) {
    return false;
  }
  const now = expected.nowMs ?? Date.now();
  if (state.ts > now + ROOM_AUTH_CLOCK_SKEW_MS || now - state.ts > ROOM_ADMISSION_MAX_TTL_MS) {
    return false;
  }

  const canonical = buildRoomPermissionsCanonical({
    version: 1,
    roomId: state.roomId,
    roomSessionId: state.roomSessionId,
    ownerPeerId: state.ownerPeerId,
    ownerPublicKeyHex: state.ownerPublicKeyHex.toLowerCase(),
    allowMemberSoundboard: state.allowMemberSoundboard,
    forcedMutedPeers: state.forcedMutedPeers,
    forcedDeafenedPeers: state.forcedDeafenedPeers,
    spotlight: state.spotlight,
    seq: state.seq,
    ts: state.ts,
  });
  return verifyRoomAuthPayload(
    state.ownerPublicKeyHex,
    state.ownerPeerId,
    canonical,
    state.signatureHex
  );
}

export function buildRoomModerationActionCanonical(input: RoomModerationActionSignable): string {
  return canonicalStringify({
    t: 'room-mod-action',
    version: 1,
    actionId: input.actionId,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    action: input.action,
    targetPeerId: input.targetPeerId ?? null,
    seq: input.seq,
    ts: input.ts,
  });
}

export async function verifyRoomModerationAction(
  action: RoomModerationAction | null | undefined,
  expected: VerifyRoomOwnerExpected
): Promise<boolean> {
  if (!action || typeof action !== 'object') return false;
  if (action.version !== 1) return false;
  if (
    typeof action.actionId !== 'string' ||
    action.actionId.length < 4 ||
    action.actionId.length > 64 ||
    typeof action.roomId !== 'string' ||
    typeof action.roomSessionId !== 'string' ||
    typeof action.ownerPeerId !== 'string' ||
    typeof action.ownerPublicKeyHex !== 'string' ||
    typeof action.action !== 'string' ||
    !VALID_MOD_ACTIONS.has(action.action) ||
    typeof action.seq !== 'number' ||
    !Number.isSafeInteger(action.seq) ||
    action.seq < 1 ||
    typeof action.ts !== 'number' ||
    !Number.isFinite(action.ts) ||
    typeof action.signatureHex !== 'string'
  ) {
    return false;
  }

  const isGlobalAction = action.action === 'mute-all' || action.action === 'unmute-all';
  if (isGlobalAction) {
    if (action.targetPeerId !== null) return false;
  } else {
    if (
      typeof action.targetPeerId !== 'string' ||
      action.targetPeerId.length === 0 ||
      action.targetPeerId.length > 128
    ) {
      return false;
    }
  }

  if (
    action.roomId !== expected.roomId ||
    action.roomSessionId !== expected.roomSessionId ||
    action.ownerPeerId !== expected.ownerPeerId ||
    action.ownerPublicKeyHex.toLowerCase() !== expected.ownerPublicKeyHex.toLowerCase()
  ) {
    return false;
  }
  if (expected.minSeq !== undefined && action.seq < expected.minSeq) {
    return false;
  }
  const now = expected.nowMs ?? Date.now();
  // Live moderation commands enforce tight freshness window to block replay attacks
  if (Math.abs(now - action.ts) > ROOM_AUTH_CLOCK_SKEW_MS) {
    return false;
  }

  const canonical = buildRoomModerationActionCanonical({
    version: 1,
    actionId: action.actionId,
    roomId: action.roomId,
    roomSessionId: action.roomSessionId,
    ownerPeerId: action.ownerPeerId,
    ownerPublicKeyHex: action.ownerPublicKeyHex.toLowerCase(),
    action: action.action,
    targetPeerId: action.targetPeerId,
    seq: action.seq,
    ts: action.ts,
  });
  return verifyRoomAuthPayload(
    action.ownerPublicKeyHex,
    action.ownerPeerId,
    canonical,
    action.signatureHex
  );
}

export function buildRoomSoundboardManifestCanonical(input: RoomSoundboardManifestSignable): string {
  return canonicalStringify({
    t: 'room-soundboard-manifest',
    version: 1,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    sounds: input.sounds.map((s) => ({
      id: s.id,
      hash: s.hash.toLowerCase(),
      name: s.name,
      emoji: s.emoji,
      mime: s.mime,
      sizeBytes: s.sizeBytes,
      durationMs: s.durationMs,
      trimStartSec: s.trimStartSec,
      trimEndSec: s.trimEndSec,
      volume: s.volume,
      peaks: s.peaks,
      addedAt: s.addedAt,
    })),
    seq: input.seq,
    ts: input.ts,
  });
}

export async function verifyRoomSoundboardManifest(
  manifest: RoomSoundboardManifest | null | undefined,
  expected: VerifyRoomOwnerExpected
): Promise<boolean> {
  if (!manifest || typeof manifest !== 'object') return false;
  if (manifest.version !== 1) return false;
  if (
    typeof manifest.roomId !== 'string' ||
    typeof manifest.roomSessionId !== 'string' ||
    typeof manifest.ownerPeerId !== 'string' ||
    typeof manifest.ownerPublicKeyHex !== 'string' ||
    !Array.isArray(manifest.sounds) ||
    manifest.sounds.length > MAX_ROOM_SOUNDBOARD_CLIPS ||
    typeof manifest.seq !== 'number' ||
    !Number.isSafeInteger(manifest.seq) ||
    manifest.seq < 1 ||
    typeof manifest.ts !== 'number' ||
    !Number.isFinite(manifest.ts) ||
    typeof manifest.signatureHex !== 'string'
  ) {
    return false;
  }
  for (const s of manifest.sounds) {
    if (!isValidRoomSoundboardClipMeta(s)) return false;
  }
  if (
    manifest.roomId !== expected.roomId ||
    manifest.roomSessionId !== expected.roomSessionId ||
    manifest.ownerPeerId !== expected.ownerPeerId ||
    manifest.ownerPublicKeyHex.toLowerCase() !== expected.ownerPublicKeyHex.toLowerCase()
  ) {
    return false;
  }
  if (expected.minSeq !== undefined && manifest.seq < expected.minSeq) {
    return false;
  }
  const now = expected.nowMs ?? Date.now();
  if (manifest.ts > now + ROOM_AUTH_CLOCK_SKEW_MS || now - manifest.ts > ROOM_ADMISSION_MAX_TTL_MS) {
    return false;
  }

  const canonical = buildRoomSoundboardManifestCanonical({
    version: 1,
    roomId: manifest.roomId,
    roomSessionId: manifest.roomSessionId,
    ownerPeerId: manifest.ownerPeerId,
    ownerPublicKeyHex: manifest.ownerPublicKeyHex.toLowerCase(),
    sounds: manifest.sounds,
    seq: manifest.seq,
    ts: manifest.ts,
  });
  return verifyRoomAuthPayload(
    manifest.ownerPublicKeyHex,
    manifest.ownerPeerId,
    canonical,
    manifest.signatureHex
  );
}

// ---------------------------------------------------------------------------
// Owner-Controlled Synchronized Watch Party Verification (v2.5)
// ---------------------------------------------------------------------------

export interface RoomWatchPartyStateSignable extends Omit<RoomWatchPartyState, 'signatureHex'> {}

const VALID_WATCH_PARTY_KINDS: ReadonlySet<string> = new Set<WatchPartySourceKind>([
  'none',
  'local-file',
  'direct-url',
  'youtube',
]);

function isValidWatchPartyFileRef(ref: unknown): ref is WatchPartyFileRef {
  if (!ref || typeof ref !== 'object') return false;
  const r = ref as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    r.id.length <= 96 &&
    typeof r.name === 'string' &&
    r.name.length > 0 &&
    r.name.length <= 256 &&
    typeof r.size === 'number' &&
    Number.isInteger(r.size) &&
    r.size > 0 &&
    r.size <= 4 * 1024 * 1024 * 1024 &&
    typeof r.mime === 'string' &&
    r.mime.length > 0 &&
    r.mime.length <= 128 &&
    typeof r.ownerPeerId === 'string' &&
    r.ownerPeerId.length > 0 &&
    r.ownerPeerId.length <= 128
  );
}

export function buildRoomWatchPartyCanonical(input: RoomWatchPartyStateSignable): string {
  return canonicalStringify({
    t: 'room-watch-party',
    version: 1,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    active: Boolean(input.active),
    sourceKind: input.sourceKind,
    title: input.title,
    url: input.url ?? null,
    youtubeId: input.youtubeId ?? null,
    fileMeta: input.fileMeta
      ? {
          id: input.fileMeta.id,
          name: input.fileMeta.name,
          size: input.fileMeta.size,
          mime: input.fileMeta.mime,
          ownerPeerId: input.fileMeta.ownerPeerId,
        }
      : null,
    paused: Boolean(input.paused),
    currentTime: Math.max(0, Math.round(input.currentTime * 1000) / 1000),
    playbackRate: Math.max(0.25, Math.min(2.5, Math.round(input.playbackRate * 100) / 100)),
    updatedAt: input.updatedAt,
    seq: input.seq,
  });
}

export async function verifyRoomWatchPartyState(
  wp: RoomWatchPartyState | null | undefined,
  expected: VerifyRoomOwnerExpected
): Promise<boolean> {
  if (!wp || typeof wp !== 'object') return false;
  if (wp.version !== 1) return false;
  if (
    typeof wp.roomId !== 'string' ||
    typeof wp.roomSessionId !== 'string' ||
    typeof wp.ownerPeerId !== 'string' ||
    typeof wp.ownerPublicKeyHex !== 'string' ||
    typeof wp.active !== 'boolean' ||
    typeof wp.sourceKind !== 'string' ||
    !VALID_WATCH_PARTY_KINDS.has(wp.sourceKind) ||
    typeof wp.title !== 'string' ||
    wp.title.length > 160 ||
    typeof wp.paused !== 'boolean' ||
    typeof wp.currentTime !== 'number' ||
    !Number.isFinite(wp.currentTime) ||
    wp.currentTime < 0 ||
    wp.currentTime > 86_400 * 7 ||
    typeof wp.playbackRate !== 'number' ||
    !Number.isFinite(wp.playbackRate) ||
    wp.playbackRate < 0.25 ||
    wp.playbackRate > 2.5 ||
    typeof wp.updatedAt !== 'number' ||
    !Number.isFinite(wp.updatedAt) ||
    typeof wp.seq !== 'number' ||
    !Number.isSafeInteger(wp.seq) ||
    wp.seq < 1 ||
    typeof wp.signatureHex !== 'string'
  ) {
    return false;
  }

  if (wp.url !== null) {
    if (
      typeof wp.url !== 'string' ||
      wp.url.length === 0 ||
      wp.url.length > 2048 ||
      !/^https?:\/\//i.test(wp.url)
    ) {
      return false;
    }
  }
  if (wp.youtubeId !== null) {
    if (typeof wp.youtubeId !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(wp.youtubeId)) {
      return false;
    }
  }
  if (wp.fileMeta !== null && !isValidWatchPartyFileRef(wp.fileMeta)) {
    return false;
  }

  if (
    wp.roomId !== expected.roomId ||
    wp.roomSessionId !== expected.roomSessionId ||
    wp.ownerPeerId !== expected.ownerPeerId ||
    wp.ownerPublicKeyHex.toLowerCase() !== expected.ownerPublicKeyHex.toLowerCase()
  ) {
    return false;
  }
  if (expected.minSeq !== undefined && wp.seq < expected.minSeq) {
    return false;
  }
  const now = expected.nowMs ?? Date.now();
  if (wp.updatedAt > now + ROOM_AUTH_CLOCK_SKEW_MS || now - wp.updatedAt > ROOM_ADMISSION_MAX_TTL_MS) {
    return false;
  }

  const canonical = buildRoomWatchPartyCanonical({
    version: 1,
    roomId: wp.roomId,
    roomSessionId: wp.roomSessionId,
    ownerPeerId: wp.ownerPeerId,
    ownerPublicKeyHex: wp.ownerPublicKeyHex.toLowerCase(),
    active: wp.active,
    sourceKind: wp.sourceKind,
    title: wp.title,
    url: wp.url,
    youtubeId: wp.youtubeId,
    fileMeta: wp.fileMeta,
    paused: wp.paused,
    currentTime: wp.currentTime,
    playbackRate: wp.playbackRate,
    updatedAt: wp.updatedAt,
    seq: wp.seq,
  });

  return verifyRoomAuthPayload(
    wp.ownerPublicKeyHex,
    wp.ownerPeerId,
    canonical,
    wp.signatureHex
  );
}

// ---------------------------------------------------------------------------
// Owner-Authorized Member Watch Party Grant Verification (v2.1.2)
// ---------------------------------------------------------------------------

export interface RoomWatchPartyGrantSignable extends Omit<RoomWatchPartyGrant, 'signatureHex'> {}

export const WATCH_PARTY_GRANT_MAX_TTL_MS = 12 * 60 * 60 * 1000;

const VALID_GRANT_SOURCE_KINDS: ReadonlySet<string> = new Set<WatchPartySourceKind>([
  'local-file',
  'direct-url',
  'youtube',
]);

export function buildRoomWatchPartyGrantCanonical(input: RoomWatchPartyGrantSignable): string {
  return canonicalStringify({
    t: 'room-watch-party-grant',
    version: 1,
    grantId: input.grantId,
    roomId: input.roomId,
    roomSessionId: input.roomSessionId,
    ownerPeerId: input.ownerPeerId,
    ownerPublicKeyHex: input.ownerPublicKeyHex.toLowerCase(),
    authorizedPeerId: input.authorizedPeerId,
    authorizedPublicKeyHex: input.authorizedPublicKeyHex.toLowerCase(),
    sourceKind: input.sourceKind,
    title: input.title,
    url: input.url ?? null,
    youtubeId: input.youtubeId ?? null,
    fileId: input.fileId ?? null,
    seq: input.seq,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  });
}

export async function verifyRoomWatchPartyGrant(
  grant: RoomWatchPartyGrant | null | undefined,
  expected: VerifyRoomOwnerExpected
): Promise<boolean> {
  if (!grant || typeof grant !== 'object') return false;
  if (grant.version !== 1) return false;
  if (
    typeof grant.grantId !== 'string' ||
    grant.grantId.length < 4 ||
    grant.grantId.length > 96 ||
    typeof grant.roomId !== 'string' ||
    typeof grant.roomSessionId !== 'string' ||
    typeof grant.ownerPeerId !== 'string' ||
    typeof grant.ownerPublicKeyHex !== 'string' ||
    typeof grant.authorizedPeerId !== 'string' ||
    grant.authorizedPeerId.length === 0 ||
    grant.authorizedPeerId.length > 128 ||
    typeof grant.authorizedPublicKeyHex !== 'string' ||
    !isValidPublicKeyHex(grant.authorizedPublicKeyHex) ||
    typeof grant.sourceKind !== 'string' ||
    !VALID_GRANT_SOURCE_KINDS.has(grant.sourceKind) ||
    typeof grant.title !== 'string' ||
    grant.title.length > 160 ||
    typeof grant.seq !== 'number' ||
    !Number.isSafeInteger(grant.seq) ||
    grant.seq < 1 ||
    typeof grant.issuedAt !== 'number' ||
    !Number.isFinite(grant.issuedAt) ||
    typeof grant.expiresAt !== 'number' ||
    !Number.isFinite(grant.expiresAt) ||
    typeof grant.signatureHex !== 'string'
  ) {
    return false;
  }

  // Authorized peer's Ed25519 public key MUST cryptographically derive authorizedPeerId
  const normAuthPub = grant.authorizedPublicKeyHex.toLowerCase();
  if (derivePeerIdFromPublicKeyHex(normAuthPub) !== grant.authorizedPeerId) {
    return false;
  }

  // Strict source-kind field binding (prevents post-approval URL/file substitution)
  if (grant.sourceKind === 'youtube') {
    if (
      typeof grant.youtubeId !== 'string' ||
      !/^[a-zA-Z0-9_-]{11}$/.test(grant.youtubeId) ||
      typeof grant.url !== 'string' ||
      grant.url.length === 0 ||
      grant.url.length > 2048 ||
      !/^https?:\/\//i.test(grant.url) ||
      grant.fileId !== null
    ) {
      return false;
    }
  } else if (grant.sourceKind === 'direct-url') {
    if (
      typeof grant.url !== 'string' ||
      grant.url.length === 0 ||
      grant.url.length > 2048 ||
      !/^https?:\/\//i.test(grant.url) ||
      grant.youtubeId !== null ||
      grant.fileId !== null
    ) {
      return false;
    }
  } else if (grant.sourceKind === 'local-file') {
    if (
      typeof grant.fileId !== 'string' ||
      grant.fileId.length === 0 ||
      grant.fileId.length > 96 ||
      grant.url !== null ||
      grant.youtubeId !== null
    ) {
      return false;
    }
  }

  if (
    grant.roomId !== expected.roomId ||
    grant.roomSessionId !== expected.roomSessionId ||
    grant.ownerPeerId !== expected.ownerPeerId ||
    grant.ownerPublicKeyHex.toLowerCase() !== expected.ownerPublicKeyHex.toLowerCase()
  ) {
    return false;
  }
  if (expected.minSeq !== undefined && grant.seq < expected.minSeq) {
    return false;
  }
  const now = expected.nowMs ?? Date.now();
  if (
    grant.issuedAt > now + ROOM_AUTH_CLOCK_SKEW_MS ||
    grant.expiresAt <= grant.issuedAt ||
    grant.expiresAt - grant.issuedAt > WATCH_PARTY_GRANT_MAX_TTL_MS ||
    now > grant.expiresAt + ROOM_AUTH_CLOCK_SKEW_MS
  ) {
    return false;
  }

  const canonical = buildRoomWatchPartyGrantCanonical({
    version: 1,
    grantId: grant.grantId,
    roomId: grant.roomId,
    roomSessionId: grant.roomSessionId,
    ownerPeerId: grant.ownerPeerId,
    ownerPublicKeyHex: grant.ownerPublicKeyHex.toLowerCase(),
    authorizedPeerId: grant.authorizedPeerId,
    authorizedPublicKeyHex: normAuthPub,
    sourceKind: grant.sourceKind,
    title: grant.title,
    url: grant.url,
    youtubeId: grant.youtubeId,
    fileId: grant.fileId,
    seq: grant.seq,
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
  });

  return verifyRoomAuthPayload(
    grant.ownerPublicKeyHex,
    grant.ownerPeerId,
    canonical,
    grant.signatureHex
  );
}

export async function verifyAuthorizedWatchPartyState(
  wp: RoomWatchPartyState | null | undefined,
  grant: RoomWatchPartyGrant | null | undefined,
  expectedOwner: VerifyRoomOwnerExpected
): Promise<boolean> {
  if (!wp || typeof wp !== 'object') return false;
  if (!grant) {
    return verifyRoomWatchPartyState(wp, expectedOwner);
  }
  const grantValid = await verifyRoomWatchPartyGrant(grant, {
    roomId: expectedOwner.roomId,
    roomSessionId: expectedOwner.roomSessionId,
    ownerPeerId: expectedOwner.ownerPeerId,
    ownerPublicKeyHex: expectedOwner.ownerPublicKeyHex,
    nowMs: expectedOwner.nowMs,
  });
  if (!grantValid) return false;

  if (
    wp.ownerPeerId !== grant.authorizedPeerId ||
    wp.ownerPublicKeyHex.toLowerCase() !== grant.authorizedPublicKeyHex.toLowerCase()
  ) {
    return false;
  }

  if (wp.active) {
    if (wp.sourceKind !== grant.sourceKind) return false;
    if (grant.sourceKind === 'youtube') {
      if (wp.youtubeId !== grant.youtubeId || wp.url !== grant.url || wp.fileMeta !== null) {
        return false;
      }
    } else if (grant.sourceKind === 'direct-url') {
      if (wp.url !== grant.url || wp.youtubeId !== null || wp.fileMeta !== null) {
        return false;
      }
    } else if (grant.sourceKind === 'local-file') {
      if (
        !wp.fileMeta ||
        wp.fileMeta.id !== grant.fileId ||
        wp.fileMeta.ownerPeerId !== grant.authorizedPeerId ||
        wp.url !== null ||
        wp.youtubeId !== null
      ) {
        return false;
      }
    }
  }

  return verifyRoomWatchPartyState(wp, {
    roomId: expectedOwner.roomId,
    roomSessionId: expectedOwner.roomSessionId,
    ownerPeerId: grant.authorizedPeerId,
    ownerPublicKeyHex: grant.authorizedPublicKeyHex,
    minSeq: expectedOwner.minSeq,
    nowMs: expectedOwner.nowMs,
  });
}
