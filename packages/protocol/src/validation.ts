// Runtime Schema Validation, Sanitizers & Deterministic RBAC Policy
// Mirrors crates/core/src/security.rs and crates/core/src/sync.rs

import { extractPublicKeyHexFromPeerId, utf8Encode } from './canonical.js';
import {
  MAX_AUDIO_DURATION_SECS,
  MAX_AUDIO_PEAKS,
  MAX_AVATAR_URL_LENGTH,
  MAX_CHANNEL_ID_LENGTH,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_COMMUNITY_DESC_LENGTH,
  MAX_COMMUNITY_NAME_LENGTH,
  MAX_DM_CHANNEL_ID_LENGTH,
  MAX_FILE_ID_LENGTH,
  MAX_FILE_MIME_LENGTH,
  MAX_FILE_NAME_LENGTH,
  MAX_FILE_SIZE_BYTES,
  MAX_INVITE_ADDRS,
  MAX_MESSAGE_AUDIO_LENGTH,
  MAX_MESSAGE_IMAGE_LENGTH,
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_MULTIADDR_LENGTH,
  MAX_NAME_LENGTH,
  MAX_REACTION_EMOJI_BYTES,
  MAX_REACTION_PEERS_PER_EMOJI,
  MAX_REACTIONS_PER_MESSAGE,
  PROTOCOL_VERSION,
  type ChatAudioPayload,
  type ChatMessage,
  type InviteSignablePayload,
  type LocalProfile,
  type MemberRole,
  type ModerationAction,
  type RelayConfig,
  type RtcSignalPayload,
  type SignedEvent,
} from './schema.js';

export function isValidHex(value: unknown, expectedByteLength?: number): value is string {
  if (typeof value !== 'string') return false;
  if (expectedByteLength !== undefined && value.length !== expectedByteLength * 2) {
    return false;
  }
  return value.length > 0 && value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value);
}

export function isValidPublicKeyHex(value: unknown): value is string {
  return isValidHex(value, 32);
}

export function isValidSignatureHex(value: unknown): value is string {
  return isValidHex(value, 64);
}

export function isCryptographicPeerId(peerId: unknown): peerId is string {
  if (typeof peerId !== 'string') return false;
  return extractPublicKeyHexFromPeerId(peerId) !== null;
}

export function verifyPeerIdMatchesPublicKey(peerId: string, publicKeyHex: string): boolean {
  if (!isValidPublicKeyHex(publicKeyHex)) return false;
  const extracted = extractPublicKeyHexFromPeerId(peerId);
  return extracted !== null && extracted.toLowerCase() === publicKeyHex.toLowerCase();
}

export function isValidColor(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const AUDIO_DATA_URL_HEADER_RE =
  /^data:audio\/(webm|ogg|mp4|mpeg|wav|aac|x-m4a|opus|flac)((?:;[ ]*[a-zA-Z0-9._-]{1,32}=(?:[a-zA-Z0-9._+-]{1,64}|"[a-zA-Z0-9.,_ +-]{1,64}")){0,4});base64$/i;

function unicodeCharCount(str: string): number {
  let count = 0;
  for (const _ of str) count += 1;
  return count;
}

export function isValidImageDataUrl(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maxLength &&
    /^data:image\/(webp|jpeg|png|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

export function isValidAvatarUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_AVATAR_URL_LENGTH &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

export function isValidAudioDataUrl(
  value: unknown,
  maxLength: number = MAX_MESSAGE_AUDIO_LENGTH
): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    return false;
  }
  const commaIdx = value.indexOf(',');
  if (commaIdx <= 0 || commaIdx >= 512) return false;
  const header = value.slice(0, commaIdx);
  if (!AUDIO_DATA_URL_HEADER_RE.test(header)) return false;
  const payload = value.slice(commaIdx + 1);
  return BASE64_PAYLOAD_RE.test(payload);
}

export function isValidChatAudioPayload(
  value: unknown,
  maxLength: number = MAX_MESSAGE_AUDIO_LENGTH
): value is ChatAudioPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  if (!isValidAudioDataUrl(a.dataUrl, maxLength)) return false;
  if (
    typeof a.duration !== 'number' ||
    !Number.isFinite(a.duration) ||
    a.duration < 0 ||
    a.duration > MAX_AUDIO_DURATION_SECS
  ) {
    return false;
  }
  if (!Array.isArray(a.peaks) || a.peaks.length > MAX_AUDIO_PEAKS) return false;
  for (let i = 0; i < a.peaks.length; i++) {
    const p = a.peaks[i];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) {
      return false;
    }
  }
  return true;
}

export function isValidDmChannelId(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('dm_') || value.length > MAX_DM_CHANNEL_ID_LENGTH) {
    return false;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) return false;
  const parts = value.slice(3).split('__');
  return parts.length === 2 && (parts[0]?.length ?? 0) >= 4 && (parts[1]?.length ?? 0) >= 4;
}

const RESERVED_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
]);

export function isValidReactionEmoji(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || RESERVED_OBJECT_KEYS.has(trimmed)) return false;
  return utf8Encode(trimmed).byteLength <= MAX_REACTION_EMOJI_BYTES;
}

export function sanitizeDisplayName(raw: unknown, fallback = 'Usuario'): string {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim();
  const sliced = Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('');
  return sliced.length > 0 ? sliced : Array.from(fallback).slice(0, MAX_NAME_LENGTH).join('');
}

export function sanitizeChannelName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, MAX_CHANNEL_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : 'canal';
}

export function sanitizeCommunityName(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_COMMUNITY_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : 'Comunidade RiDisc';
}

export function sanitizeCommunityDescription(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_COMMUNITY_DESC_LENGTH);
}

export function isValidMultiaddr(addr: unknown): addr is string {
  return (
    typeof addr === 'string' &&
    addr.startsWith('/') &&
    addr.length >= 4 &&
    addr.length <= MAX_MULTIADDR_LENGTH &&
    !/\s/.test(addr)
  );
}

export function sanitizeRelayConfig(input: Partial<RelayConfig> | null | undefined): RelayConfig {
  const enabled =
    input == null || input.enabled === undefined
      ? true
      : typeof input.enabled === 'boolean'
        ? input.enabled
        : false;
  const rawCircuits = Number(input?.maxCircuits);
  const rawBw = Number(input?.maxBandwidthKbps);
  return {
    enabled,
    maxCircuits: Number.isFinite(rawCircuits)
      ? Math.max(1, Math.min(64, Math.round(rawCircuits)))
      : 16,
    maxBandwidthKbps: Number.isFinite(rawBw)
      ? Math.max(64, Math.min(51_200, Math.round(rawBw)))
      : 4096,
  };
}

export function validateLocalProfile(value: unknown): value is LocalProfile {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  if (typeof p.peerId !== 'string' || p.peerId.length < 4 || p.peerId.length > 128) return false;
  if (!isValidPublicKeyHex(p.publicKeyHex)) return false;
  if (!verifyPeerIdMatchesPublicKey(p.peerId, p.publicKeyHex)) return false;
  if (
    typeof p.name !== 'string' ||
    p.name.trim().length === 0 ||
    unicodeCharCount(p.name) > MAX_NAME_LENGTH ||
    CONTROL_CHAR_RE.test(p.name)
  ) {
    return false;
  }
  if (!isValidColor(p.color)) return false;
  if (p.avatar !== null && !isValidAvatarUrl(p.avatar)) return false;
  if (typeof p.updatedAt !== 'number' || !Number.isFinite(p.updatedAt) || p.updatedAt < 0) {
    return false;
  }
  return true;
}

export function validateChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  if (
    typeof m.id !== 'string' ||
    m.id.trim().length === 0 ||
    m.id.length > 96 ||
    CONTROL_CHAR_RE.test(m.id)
  ) {
    return false;
  }
  if (typeof m.channelId !== 'string' || m.channelId.trim().length === 0) {
    return false;
  }
  if (m.channelId.startsWith('dm_')) {
    if (!isValidDmChannelId(m.channelId)) {
      return false;
    }
  } else if (m.channelId.length > MAX_CHANNEL_ID_LENGTH || CONTROL_CHAR_RE.test(m.channelId)) {
    return false;
  }
  if (
    m.communityId !== null &&
    (typeof m.communityId !== 'string' ||
      m.communityId.trim().length === 0 ||
      m.communityId.length > 80 ||
      CONTROL_CHAR_RE.test(m.communityId))
  ) {
    return false;
  }
  if (
    typeof m.peerId !== 'string' ||
    m.peerId.trim().length < 4 ||
    m.peerId.length > 128 ||
    CONTROL_CHAR_RE.test(m.peerId)
  ) {
    return false;
  }
  if (
    m.toPeerId !== null &&
    (typeof m.toPeerId !== 'string' ||
      m.toPeerId.trim().length < 4 ||
      m.toPeerId.length > 128 ||
      CONTROL_CHAR_RE.test(m.toPeerId))
  ) {
    return false;
  }
  if (
    typeof m.name !== 'string' ||
    m.name.trim().length === 0 ||
    unicodeCharCount(m.name) > MAX_NAME_LENGTH ||
    CONTROL_CHAR_RE.test(m.name)
  ) {
    return false;
  }
  if (!isValidColor(m.color)) return false;
  if (m.avatar !== null && !isValidAvatarUrl(m.avatar)) return false;
  if (typeof m.text !== 'string' || unicodeCharCount(m.text) > MAX_MESSAGE_TEXT_LENGTH) return false;
  if (m.image !== null) {
    if (!isValidImageDataUrl(m.image, MAX_MESSAGE_IMAGE_LENGTH)) {
      return false;
    }
  }
  if (m.audio !== null) {
    if (!isValidChatAudioPayload(m.audio, MAX_MESSAGE_AUDIO_LENGTH)) {
      return false;
    }
  }
  if (m.file !== null) {
    if (!m.file || typeof m.file !== 'object' || Array.isArray(m.file)) return false;
    const f = m.file as Record<string, unknown>;
    if (
      typeof f.id !== 'string' ||
      f.id.trim().length === 0 ||
      f.id.length > MAX_FILE_ID_LENGTH ||
      CONTROL_CHAR_RE.test(f.id)
    ) {
      return false;
    }
    if (
      typeof f.name !== 'string' ||
      f.name.trim().length === 0 ||
      unicodeCharCount(f.name) > MAX_FILE_NAME_LENGTH ||
      CONTROL_CHAR_RE.test(f.name)
    ) {
      return false;
    }
    if (
      typeof f.mime !== 'string' ||
      f.mime.length > MAX_FILE_MIME_LENGTH ||
      CONTROL_CHAR_RE.test(f.mime)
    ) {
      return false;
    }
    if (
      f.ownerPeerId !== undefined &&
      (typeof f.ownerPeerId !== 'string' ||
        f.ownerPeerId.trim().length < 4 ||
        f.ownerPeerId.length > 128 ||
        CONTROL_CHAR_RE.test(f.ownerPeerId))
    ) {
      return false;
    }
    if (
      typeof f.size !== 'number' ||
      !Number.isFinite(f.size) ||
      f.size < 0 ||
      f.size > MAX_FILE_SIZE_BYTES
    ) {
      return false;
    }
  }
  if (m.replyTo !== null && m.replyTo !== undefined) {
    if (typeof m.replyTo !== 'object' || Array.isArray(m.replyTo)) return false;
    const r = m.replyTo as Record<string, unknown>;
    if (
      typeof r.id !== 'string' ||
      r.id.trim().length === 0 ||
      r.id.length > 96 ||
      typeof r.name !== 'string' ||
      unicodeCharCount(r.name) > 64 ||
      typeof r.text !== 'string' ||
      unicodeCharCount(r.text) > MAX_MESSAGE_TEXT_LENGTH
    ) {
      return false;
    }
  }
  if (typeof m.ts !== 'number' || !Number.isFinite(m.ts) || m.ts <= 0) return false;
  if (!m.reactions || typeof m.reactions !== 'object' || Array.isArray(m.reactions)) return false;
  const reactionEntries = Object.entries(m.reactions as Record<string, unknown>);
  if (reactionEntries.length > MAX_REACTIONS_PER_MESSAGE) return false;
  for (const [emoji, peers] of reactionEntries) {
    if (!isValidReactionEmoji(emoji)) return false;
    if (!Array.isArray(peers) || peers.length > MAX_REACTION_PEERS_PER_EMOJI) return false;
    for (let i = 0; i < peers.length; i++) {
      const pid = peers[i];
      if (
        typeof pid !== 'string' ||
        pid.trim().length === 0 ||
        pid.length > 128 ||
        CONTROL_CHAR_RE.test(pid)
      ) {
        return false;
      }
    }
  }
  return true;
}

export function validateInviteSignablePayload(value: unknown): value is InviteSignablePayload {
  if (!value || typeof value !== 'object') return false;
  const inv = value as Record<string, unknown>;
  if (inv.version !== PROTOCOL_VERSION) return false;
  if (typeof inv.issuerPeerId !== 'string' || !isValidPublicKeyHex(inv.issuerPublicKeyHex)) {
    return false;
  }
  if (!verifyPeerIdMatchesPublicKey(inv.issuerPeerId, inv.issuerPublicKeyHex)) return false;
  if (
    typeof inv.issuerName !== 'string' ||
    inv.issuerName.trim().length === 0 ||
    unicodeCharCount(inv.issuerName) > MAX_NAME_LENGTH
  ) {
    return false;
  }
  if (!Array.isArray(inv.addrs) || inv.addrs.length > MAX_INVITE_ADDRS) return false;
  for (const addr of inv.addrs) {
    if (!isValidMultiaddr(addr)) return false;
  }
  if (inv.communityId !== null && (typeof inv.communityId !== 'string' || inv.communityId.length > 80)) {
    return false;
  }
  if (
    inv.communityName !== null &&
    (typeof inv.communityName !== 'string' || inv.communityName.length > MAX_COMMUNITY_NAME_LENGTH)
  ) {
    return false;
  }
  if (
    typeof inv.issuedAt !== 'number' ||
    typeof inv.expiresAt !== 'number' ||
    !Number.isFinite(inv.issuedAt) ||
    !Number.isFinite(inv.expiresAt) ||
    inv.expiresAt <= inv.issuedAt
  ) {
    return false;
  }
  return true;
}

export function validateSignedEvent<T = unknown>(value: unknown): value is SignedEvent<T> {
  if (!value || typeof value !== 'object') return false;
  const ev = value as Record<string, unknown>;
  if (ev.version !== PROTOCOL_VERSION) return false;
  if (typeof ev.eventId !== 'string' || ev.eventId.length < 4 || ev.eventId.length > 128) {
    return false;
  }
  if (typeof ev.kind !== 'string' || ev.kind.length === 0) return false;
  if (ev.communityId !== null && typeof ev.communityId !== 'string') return false;
  if (ev.channelId !== null && typeof ev.channelId !== 'string') return false;
  if (typeof ev.authorPeerId !== 'string' || !isValidPublicKeyHex(ev.authorPublicKeyHex)) {
    return false;
  }
  if (!verifyPeerIdMatchesPublicKey(ev.authorPeerId, ev.authorPublicKeyHex)) return false;
  if (typeof ev.ts !== 'number' || !Number.isFinite(ev.ts) || ev.ts <= 0) return false;
  if (!isValidSignatureHex(ev.signatureHex)) return false;
  return true;
}

export function validateRtcSignalPayload(value: unknown): value is RtcSignalPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const sig = value as Record<string, unknown>;
  return typeof sig.type === 'string' && sig.type.length > 0 && sig.type.length <= 64;
}

// ---------------------------------------------------------------------------
// RBAC Hierarchy & Deterministic Authorization Checks
// Mirrors crates/core/src/sync.rs
// ---------------------------------------------------------------------------
export const ROLE_RANK: Record<MemberRole, number> = {
  member: 1,
  moderator: 2,
  admin: 3,
  owner: 4,
};

export function canCreateChannel(role: MemberRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function canAssignRole(
  actorRole: MemberRole,
  targetCurrentRole: MemberRole,
  desiredRole: MemberRole
): boolean {
  if (desiredRole === 'owner') return false; // ownership transfer is explicit, never plain role_set
  if (actorRole === 'owner') {
    return targetCurrentRole !== 'owner';
  }
  if (actorRole === 'admin') {
    return (
      ROLE_RANK[targetCurrentRole] < ROLE_RANK.admin &&
      ROLE_RANK[desiredRole] < ROLE_RANK.admin
    );
  }
  return false;
}

export function canModerateMember(
  actorRole: MemberRole,
  targetRole: MemberRole,
  action: ModerationAction
): boolean {
  if (targetRole === 'owner') return false;
  if (ROLE_RANK[actorRole] <= ROLE_RANK[targetRole]) return false;
  if (action === 'ban' || action === 'unban') {
    return ROLE_RANK[actorRole] >= ROLE_RANK.admin;
  }
  return ROLE_RANK[actorRole] >= ROLE_RANK.moderator;
}
