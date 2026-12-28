// Zero-Server E2E-Encrypted Decentralized Room Rendezvous, Knock Lobby & Private Session Mesh
// Connects in parallel to independent public community MQTT-over-WSS brokers so two peers
// anywhere on Earth (even behind double CGNAT, Desktop<->Desktop, Web<->Web, Desktop<->Web)
// discover each other, complete Ed25519 + ECDH P-256 room admission, and exchange WebRTC
// SDP/ICE & libp2p multiaddrs in < 1 second.
//
// Security:
// - Lobby channel (`ridisc/r2/<sha256(password)>`) uses password-derived AES-256-GCM solely for
//   signed `probe`/`probe-ack` discovery and Ed25519 + ephemeral ECDH P-256 knock/decision.
// - Private session channel (`ridisc/r2s/<sha256(roomSessionKeyHex)>`) uses an independent
//   256-bit CSPRNG `roomSessionKeyHex` sealed exclusively to each approved guest's ephemeral
//   ECDH P-256 public key. Never replies to `probe`.
// - Every `hello`, `presence`, `rtc-signal`, and `member-admitted` on a gated session requires
//   an owner-signed `RoomAdmissionGrant` verified against `ownerPublicKeyHex` + `roomSessionId`.
// - Legacy rooms without `sessionKeyHex`/`ownerPublicKeyHex` preserve 100% backward compatibility.

import {
  PROTOCOL_VERSION,
  buildRoomAdmissionGrantCanonical,
  buildRoomClosedCanonical,
  buildRoomJoinCancelCanonical,
  buildRoomJoinDecisionCanonical,
  buildRoomJoinRequestCanonical,
  buildRoomOwnerHandoffCanonical,
  buildRoomProbeAckCanonical,
  derivePeerIdFromPublicKeyHex,
  generateEphemeralEcdhKeyPair,
  isValidAvatarUrl,
  isValidEcdhP256PublicKeyB64,
  isValidHex,
  sealRoomAdmissionSecret,
  unsealRoomAdmissionSecret,
  verifyPeerIdMatchesPublicKey,
  verifyRoomAdmissionGrant,
  verifyRoomAuthPayload,
  type PeerPresence,
  type RoomAdmissionGrant,
  type RoomKnockRequest,
  type RoomProbeMetadata,
  type RtcSignalPayload,
} from '@ridisc/protocol';

export const DEFAULT_RENDEZVOUS_BROKERS: readonly string[] = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker-cn.emqx.io:8084/mqtt',
];

// Adaptive per-region WAN broker latency & health ranker (in-memory only, zero persistence)
interface BrokerHealthMetric {
  ewmaRttMs: number | null;
  failures: number;
  lastFailureAt: number;
}
const BROKER_FAILURE_COOLDOWN_MS = 60_000;
const BROKER_UNMEASURED_DEFAULT_RTT_MS = 350;
const brokerHealthMap = new Map<string, BrokerHealthMetric>();

export function recordBrokerSuccess(url: string, rttMs: number): void {
  if (!url) return;
  const clampedRtt = Math.max(1, Math.min(15_000, Math.round(rttMs)));
  const prev = brokerHealthMap.get(url);
  const nextEwma =
    prev?.ewmaRttMs != null
      ? Math.round(prev.ewmaRttMs * 0.65 + clampedRtt * 0.35)
      : clampedRtt;
  brokerHealthMap.set(url, {
    ewmaRttMs: nextEwma,
    failures: 0,
    lastFailureAt: 0,
  });
}

export function recordBrokerFailure(url: string, now = Date.now()): void {
  if (!url) return;
  const prev = brokerHealthMap.get(url);
  brokerHealthMap.set(url, {
    ewmaRttMs: prev?.ewmaRttMs ?? null,
    failures: Math.min(10, (prev?.failures ?? 0) + 1),
    lastFailureAt: now,
  });
}

export function getRankedBrokers(urls: readonly string[], now = Date.now()): string[] {
  if (urls.length <= 1 || brokerHealthMap.size === 0) {
    return [...urls];
  }
  const hasAny = urls.some((u) => brokerHealthMap.has(u));
  if (!hasAny) return [...urls];

  return urls
    .map((url, idx) => {
      const m = brokerHealthMap.get(url);
      const inFailureCooldown =
        Boolean(m && m.failures > 0 && now - m.lastFailureAt < BROKER_FAILURE_COOLDOWN_MS);
      const score = inFailureCooldown
        ? 100_000 + (m?.failures ?? 1) * 5_000 + (m?.ewmaRttMs ?? BROKER_UNMEASURED_DEFAULT_RTT_MS)
        : (m?.ewmaRttMs ?? BROKER_UNMEASURED_DEFAULT_RTT_MS);
      return { url, idx, score };
    })
    .sort((a, b) => a.score - b.score || a.idx - b.idx)
    .map((item) => item.url);
}

export function getBrokerHealthSnapshot(): Array<{
  url: string;
  ewmaRttMs: number | null;
  failures: number;
  lastFailureAt: number;
}> {
  return Array.from(brokerHealthMap.entries()).map(([url, m]) => ({
    url,
    ewmaRttMs: m.ewmaRttMs,
    failures: m.failures,
    lastFailureAt: m.lastFailureAt,
  }));
}

export function resetBrokerHealthForTests(): void {
  brokerHealthMap.clear();
}

const PACKET_MAGIC = [0x52, 0x44, 0x32] as const; // "RD2"
const MAX_DEDUP_IDS = 3000;
const DEDUP_TTL_MS = 180_000;
const MAX_TRACKED_PEERS = 512;
const MAX_PAYLOAD_BYTES = 192 * 1024;
const ANTI_REPLAY_WINDOW_MS = 120_000;
const PEER_PRESENCE_TIMEOUT_MS = 16_000;
const OWNER_FAILOVER_CONFIRM_MS = 2_500;

const LOBBY_MAX_PENDING_REQUESTS = 32;
const LOBBY_REJECT_COOLDOWN_MS = 15_000;
const LOBBY_REQUEST_EXPIRY_MS = 18_000;
const LOBBY_EXPIRY_SWEEP_MS = 3_000;
const LOBBY_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const KNOCK_HEARTBEAT_MS = 4_000;

const EMPTY_U8 = new Uint8Array(0);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
);

export interface RendezvousPresenceInfo {
  peerId: string;
  name: string;
  color: string;
  avatar: string | null;
  communityId: string | null;
  voiceChannel: string | null;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  cameraOn?: boolean;
  micAvailable: boolean;
  stateSeq: number;
  listenAddrs?: string[];
}

interface WireJoinRequest {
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
  signatureHex: string;
}

interface WireJoinCancel {
  requestId: string;
  roomId: string;
  roomSessionId: string;
  peerId: string;
  publicKeyHex: string;
  ts: number;
  signatureHex: string;
}

interface WireJoinDecision {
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
  signatureHex: string;
}

interface WireRoomClosed {
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  ts: number;
  signatureHex: string;
}

export interface WireOwnerHandoff {
  roomId: string;
  roomSessionId: string;
  previousOwnerPeerId: string;
  newOwnerPeerId: string;
  newOwnerPublicKeyHex: string;
  newOwnerName: string;
  ownerEpoch: number;
  ts: number;
  signerPeerId: string;
  signerPublicKeyHex: string;
  signatureHex: string;
}

export interface RoomOwnerChangedEvent {
  previousOwnerPeerId: string;
  newOwnerPeerId: string;
  newOwnerPublicKeyHex: string;
  newOwnerName: string;
  ownerEpoch: number;
  isLocalOwner: boolean;
  reason: 'handoff' | 'failover';
  handoffEnvelope?: WireOwnerHandoff;
}

export interface RendezvousEnvelope {
  protoVer?: number;
  mid: string;
  from: string;
  to?: string | null;
  kind:
    | 'hello'
    | 'presence'
    | 'rtc-signal'
    | 'bye'
    | 'probe'
    | 'probe-ack'
    | 'join-request'
    | 'join-cancel'
    | 'join-decision'
    | 'room-closed'
    | 'member-admitted'
    | 'owner-handoff';
  ts: number;
  roomName?: string | null;
  profile?: RendezvousPresenceInfo;
  communityId?: string | null;
  signal?: RtcSignalPayload;
  roomMeta?: RoomProbeMetadata | null;
  admissionGrant?: RoomAdmissionGrant | null;
  memberGrant?: RoomAdmissionGrant | null;
  knock?: WireJoinRequest | null;
  cancel?: WireJoinCancel | null;
  decision?: WireJoinDecision | null;
  closed?: WireRoomClosed | null;
  ownerHandoff?: WireOwnerHandoff | null;
}

export interface LocalRendezvousTransport {
  /** Subscribe to opaque AES-256-GCM packets on `topic` over native LAN/libp2p */
  subscribe(topic: string, onPacket: (payload: Uint8Array) => void): () => void;
  /** Publish an opaque AES-256-GCM packet on `topic` to connected LAN/libp2p peers */
  publish(topic: string, payload: Uint8Array): Promise<number | boolean> | number | boolean;
  /** Optional notification hook fired when a new local LAN/libp2p peer connects */
  onPeerConnected?(handler: () => void): () => void;
}

export interface RoomRendezvousOptions {
  localPeerId: string;
  localPublicKeyHex?: string;
  communityId: string;
  roomName?: string;
  password: string;
  sessionKeyHex?: string;
  roomSessionId?: string;
  ownerPeerId?: string;
  ownerPublicKeyHex?: string;
  ownerEpoch?: number;
  admissionGrant?: RoomAdmissionGrant;
  signRoomAuthPayload?: (payload: string) => Promise<string>;
  onPeerAdmitted?: (grant: RoomAdmissionGrant) => void;
  onOwnerChanged?: (event: RoomOwnerChangedEvent) => void;
  onLocalGrantUpdated?: (grant: RoomAdmissionGrant) => void;
  onPeerNeedsGrantReissue?: (peerId: string, peerPublicKeyHex: string) => void;
  getLocalPresence: () => RendezvousPresenceInfo;
  onPeerPresence: (presence: PeerPresence, listenAddrs: string[]) => void;
  onPeerOffline: (peerId: string, reason?: 'timeout' | 'bye') => void;
  onRtcSignal: (fromPeerId: string, communityId: string | null, data: RtcSignalPayload) => void;
  brokers?: readonly string[];
  localTransport?: LocalRendezvousTransport;
}

export interface ProbeRoomResult {
  found: boolean;
  roomName: string | null;
  hostPeerId: string | null;
  requiresApproval?: boolean;
  roomMeta?: RoomProbeMetadata | null;
}

export interface RoomLobbyHostOptions {
  roomId: string;
  roomName: string;
  password: string;
  roomSessionId: string;
  roomSessionKeyHex: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  ownerName: string;
  signRoomAuthPayload: (payload: string) => Promise<string>;
  brokers?: readonly string[];
  localTransport?: LocalRendezvousTransport;
  onRequestsChanged: (requests: RoomKnockRequest[]) => void;
  onPeerApproved?: (grant: RoomAdmissionGrant) => void;
}

export interface RoomKnockApprovedResult {
  roomSessionKeyHex: string;
  grant: RoomAdmissionGrant;
  roomMeta: RoomProbeMetadata;
}

export interface RoomKnockClientOptions {
  password: string;
  roomMeta: RoomProbeMetadata;
  localPeerId: string;
  localPublicKeyHex: string;
  localName: string;
  localColor: string;
  localAvatar: string | null;
  signRoomAuthPayload: (payload: string) => Promise<string>;
  brokers?: readonly string[];
  localTransport?: LocalRendezvousTransport;
  onApproved: (res: RoomKnockApprovedResult) => void;
  onRejected: (reason: string | null) => void;
  onRoomClosed: () => void;
  onOwnerChanged?: (newRoomMeta: RoomProbeMetadata) => void;
}

interface DerivedChannelCrypto {
  topic: string;
  topicField: Uint8Array;
  key: CryptoKey;
}

// ---------------------------------------------------------------------------
// Minimal Web Crypto Helpers (AES-256-GCM + SHA-256)
// ---------------------------------------------------------------------------
function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_TABLE[bytes[i]!]!;
  }
  return out;
}

function randomId(): string {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
}

async function sha256Bytes(text: string): Promise<Uint8Array<ArrayBuffer>> {
  const encoded = TEXT_ENCODER.encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
  return new Uint8Array(digest);
}

async function deriveRoomCrypto(password: string): Promise<DerivedChannelCrypto> {
  const normalized = password.trim();
  const [topicHash, keyHash] = await Promise.all([
    sha256Bytes(`ridisc:rz-topic:v2:${normalized}`),
    sha256Bytes(`ridisc:rz-key:v2:${normalized}`),
  ]);
  const topic = `ridisc/r2/${toHex(topicHash).slice(0, 32)}`;
  const topicField = encodeUtf8Field(topic);
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    keyHash,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return { topic, topicField, key };
}

async function deriveSessionCrypto(sessionKeyHex: string): Promise<DerivedChannelCrypto> {
  const normalized = sessionKeyHex.trim().toLowerCase();
  if (!isValidHex(normalized, 32)) {
    throw new Error('Invalid 256-bit roomSessionKeyHex');
  }
  const [topicHash, keyHash] = await Promise.all([
    sha256Bytes(`ridisc:rz-session-topic:v3:${normalized}`),
    sha256Bytes(`ridisc:rz-session-key:v3:${normalized}`),
  ]);
  const topic = `ridisc/r2s/${toHex(topicHash).slice(0, 32)}`;
  const topicField = encodeUtf8Field(topic);
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    keyHash,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return { topic, topicField, key };
}

async function encryptEnvelope(key: CryptoKey, env: RendezvousEnvelope): Promise<Uint8Array> {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = TEXT_ENCODER.encode(JSON.stringify(env));
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );
  const cipher = new Uint8Array(cipherBuf);
  const out = new Uint8Array(PACKET_MAGIC.length + iv.length + cipher.length);
  out[0] = PACKET_MAGIC[0];
  out[1] = PACKET_MAGIC[1];
  out[2] = PACKET_MAGIC[2];
  out.set(iv, PACKET_MAGIC.length);
  out.set(cipher, PACKET_MAGIC.length + iv.length);
  return out;
}

function cipherFingerprint(raw: Uint8Array): string | null {
  const len = raw.length;
  if (len < PACKET_MAGIC.length + 12 + 16 || len > MAX_PAYLOAD_BYTES) {
    return null;
  }
  if (
    raw[0] !== PACKET_MAGIC[0] ||
    raw[1] !== PACKET_MAGIC[1] ||
    raw[2] !== PACKET_MAGIC[2]
  ) {
    return null;
  }
  // Bind packet length + 12-byte AES-GCM IV (raw[3..15]) + 16-byte AES-GCM auth tag (raw[len-16..len]).
  // Two distinct valid packets never share the same 96-bit IV + 128-bit GCM auth tag.
  const t = len - 16;
  const iv0 = ((raw[3]! << 24) | (raw[4]! << 16) | (raw[5]! << 8) | raw[6]!) >>> 0;
  const iv1 = ((raw[7]! << 24) | (raw[8]! << 16) | (raw[9]! << 8) | raw[10]!) >>> 0;
  const iv2 = ((raw[11]! << 24) | (raw[12]! << 16) | (raw[13]! << 8) | raw[14]!) >>> 0;
  const tg0 = ((raw[t]! << 24) | (raw[t + 1]! << 16) | (raw[t + 2]! << 8) | raw[t + 3]!) >>> 0;
  const tg1 = ((raw[t + 4]! << 24) | (raw[t + 5]! << 16) | (raw[t + 6]! << 8) | raw[t + 7]!) >>> 0;
  const tg2 = ((raw[t + 8]! << 24) | (raw[t + 9]! << 16) | (raw[t + 10]! << 8) | raw[t + 11]!) >>> 0;
  const tg3 = ((raw[t + 12]! << 24) | (raw[t + 13]! << 16) | (raw[t + 14]! << 8) | raw[t + 15]!) >>> 0;
  return `${len}:${iv0.toString(36)}:${iv1.toString(36)}:${iv2.toString(36)}:${tg0.toString(36)}:${tg1.toString(36)}:${tg2.toString(36)}:${tg3.toString(36)}`;
}

async function decryptEnvelope(
  key: CryptoKey,
  raw: Uint8Array
): Promise<RendezvousEnvelope | null> {
  if (raw.length < PACKET_MAGIC.length + 12 + 16 || raw.length > MAX_PAYLOAD_BYTES) {
    return null;
  }
  if (
    raw[0] !== PACKET_MAGIC[0] ||
    raw[1] !== PACKET_MAGIC[1] ||
    raw[2] !== PACKET_MAGIC[2]
  ) {
    return null;
  }
  // Zero-copy subarray views when backed by a standard ArrayBuffer
  const iv = raw.subarray(PACKET_MAGIC.length, PACKET_MAGIC.length + 12) as Uint8Array<ArrayBuffer>;
  const cipher = raw.subarray(PACKET_MAGIC.length + 12) as Uint8Array<ArrayBuffer>;
  try {
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      cipher
    );
    const parsed: unknown = JSON.parse(TEXT_DECODER.decode(plainBuf));
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Partial<RendezvousEnvelope>;
    if (typeof obj.mid !== 'string' || typeof obj.from !== 'string' || typeof obj.kind !== 'string') {
      return null;
    }
    return obj as RendezvousEnvelope;
  } catch {
    // Wrong room/session key or tampered payload
    return null;
  }
}

// ---------------------------------------------------------------------------
// Minimal Spec-Compliant MQTT v3.1.1 Framing over WebSocket (Zero Deps)
// ---------------------------------------------------------------------------
function encodeVarInt(value: number): number[] {
  const bytes: number[] = [];
  let x = value;
  do {
    let encoded = x & 0x7f;
    x >>= 7;
    if (x > 0) encoded |= 0x80;
    bytes.push(encoded);
  } while (x > 0);
  return bytes;
}

function encodeUtf8Field(str: string): Uint8Array {
  const bytes = TEXT_ENCODER.encode(str);
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function buildMqttConnect(clientId: string): Uint8Array {
  const protoName = encodeUtf8Field('MQTT');
  const flagsAndKeepAlive = new Uint8Array([
    0x04, // Protocol Level 4 (MQTT 3.1.1)
    0x02, // Clean Session
    0x00,
    45,   // Keep Alive = 45s
  ]);
  const clientField = encodeUtf8Field(clientId);
  const body = concatBytes([protoName, flagsAndKeepAlive, clientField]);
  const header = new Uint8Array([0x10, ...encodeVarInt(body.length)]);
  return concatBytes([header, body]);
}

function buildMqttSubscribe(packetId: number, topicField: Uint8Array): Uint8Array {
  const bodyLen = 2 + topicField.length + 1;
  const varInt = encodeVarInt(bodyLen);
  const out = new Uint8Array(1 + varInt.length + bodyLen);
  out[0] = 0x82;
  let off = 1;
  for (let i = 0; i < varInt.length; i += 1) out[off++] = varInt[i]!;
  out[off++] = (packetId >> 8) & 0xff;
  out[off++] = packetId & 0xff;
  out.set(topicField, off);
  off += topicField.length;
  out[off] = 0x00; // QoS 0
  return out;
}

function buildMqttPublish(topicField: Uint8Array, payload: Uint8Array): Uint8Array {
  // Single allocation: header + pre-encoded topicField + ciphertext payload
  const bodyLen = topicField.length + payload.length;
  let varLen = 1;
  if (bodyLen >= 128) varLen = bodyLen < 16_384 ? 2 : bodyLen < 2_097_152 ? 3 : 4;
  const out = new Uint8Array(1 + varLen + bodyLen);
  out[0] = 0x30;
  let x = bodyLen;
  let off = 1;
  do {
    let encoded = x & 0x7f;
    x >>= 7;
    if (x > 0) encoded |= 0x80;
    out[off++] = encoded;
  } while (x > 0);
  out.set(topicField, off);
  out.set(payload, off + topicField.length);
  return out;
}

const MQTT_PINGREQ = new Uint8Array([0xc0, 0x00]);
const MQTT_DISCONNECT = new Uint8Array([0xe0, 0x00]);

const BROKER_HANDSHAKE_TIMEOUT_MS = 4_000;
const BROKER_PING_INTERVAL_MS = 15_000;
const BROKER_PING_TIMEOUT_MS = 12_000;
const BROKER_OFFLINE_BACKOFF_CAP_MS = 10_000;

interface BrokerConn {
  url: string;
  ws: WebSocket | null;
  ready: boolean;
  subscribed: boolean;
  attempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  livenessTimer: ReturnType<typeof setTimeout> | null;
  connectStartedAt: number;
  lastRxAt: number;
  pendingPingAt: number;
  rxBuf: Uint8Array;
}

interface EncryptedBrokerBusOptions {
  localPeerId: string;
  clientIdPrefix: string;
  brokers: readonly string[];
  localTransport?: LocalRendezvousTransport;
  deriveCrypto: () => Promise<DerivedChannelCrypto>;
  onSubscribed?: () => void;
  onEnvelope: (env: RendezvousEnvelope, now: number) => void | Promise<void>;
}

/**
 * Shared AES-256-GCM transport bus used by `RoomRendezvousMesh`, `RoomLobbyHost`, and `RoomKnockClient`.
 * Prioritizes native LAN/libp2p `localTransport` (0ms offline-ready) with redundant MQTT-over-WSS WAN fallback.
 */
class EncryptedBrokerBus {
  private readonly opts: EncryptedBrokerBusOptions;
  private readonly brokers: BrokerConn[];
  private topic = '';
  private topicField: Uint8Array = EMPTY_U8;
  private key: CryptoKey | null = null;
  private localReady = false;
  private localUnsub: (() => void) | null = null;
  private localPeerConnUnsub: (() => void) | null = null;
  private closed = false;
  private destroying = false;
  private packetId = 1;
  private seenMids = new Map<string, number>();
  private seenCipherFp = new Map<string, number>();
  private inFlightCipherFp = new Set<string>();
  private readyWaiters = new Set<() => void>();
  private wanReadyWaiters = new Set<() => void>();
  private wanWaitCooldownUntil = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private rxChain: Promise<void> = Promise.resolve();
  private txChain: Promise<void> = Promise.resolve();
  readonly readyPromise: Promise<void>;

  constructor(opts: EncryptedBrokerBusOptions) {
    this.opts = opts;
    this.brokers = getRankedBrokers(opts.brokers).map((url) => ({
      url,
      ws: null,
      ready: false,
      subscribed: false,
      attempts: 0,
      reconnectTimer: null,
      connectTimer: null,
      livenessTimer: null,
      connectStartedAt: 0,
      lastRxAt: 0,
      pendingPingAt: 0,
      rxBuf: EMPTY_U8,
    }));
    this.readyPromise = this.start();
  }

  isClosed(): boolean {
    return this.closed || this.destroying;
  }

  getKey(): CryptoKey | null {
    return this.key;
  }

  getTopic(): string {
    return this.topic;
  }

  private notifyReadyWaiters(): void {
    if (this.readyWaiters.size === 0) return;
    for (const wake of this.readyWaiters) wake();
    this.readyWaiters.clear();
  }

  pruneDedupCache(now: number): void {
    for (const [mid, ts] of this.seenMids) {
      if (now - ts > DEDUP_TTL_MS || this.seenMids.size > MAX_DEDUP_IDS) {
        this.seenMids.delete(mid);
      } else {
        break;
      }
    }
    for (const [fp, ts] of this.seenCipherFp) {
      if (now - ts > DEDUP_TTL_MS || this.seenCipherFp.size > MAX_DEDUP_IDS) {
        this.seenCipherFp.delete(fp);
      } else {
        break;
      }
    }
  }

  private rememberCipherFp(fp: string, now: number): void {
    this.seenCipherFp.set(fp, now);
    if (this.seenCipherFp.size > MAX_DEDUP_IDS) {
      const oldest = this.seenCipherFp.keys().next().value;
      if (oldest !== undefined) this.seenCipherFp.delete(oldest);
    }
  }

  private async start(): Promise<void> {
    if (!globalThis.crypto?.subtle) return;
    if (!this.opts.localTransport && typeof WebSocket === 'undefined') return;
    try {
      const derived = await this.opts.deriveCrypto();
      if (this.closed || this.destroying) return;
      this.topic = derived.topic;
      this.topicField = derived.topicField;
      this.key = derived.key;
    } catch {
      return;
    }

    // 1. Primary LAN/libp2p native transport: active immediately even 100% offline!
    if (this.opts.localTransport) {
      try {
        this.localUnsub = this.opts.localTransport.subscribe(this.topic, (raw) => {
          void this.handleEncryptedPayload(raw);
        });
        this.localReady = true;
        this.notifyReadyWaiters();
        this.opts.onSubscribed?.();
        if (this.opts.localTransport.onPeerConnected) {
          this.localPeerConnUnsub = this.opts.localTransport.onPeerConnected(() => {
            if (!this.closed && !this.destroying) {
              this.opts.onSubscribed?.();
            }
          });
        }
      } catch {
        this.localReady = false;
      }
    }

    // 2. Secondary WAN MQTT-over-WSS brokers (skipped gracefully if WebSocket unavailable)
    if (typeof WebSocket === 'undefined' || this.brokers.length === 0) {
      return;
    }

    for (const conn of this.brokers) {
      this.connectBroker(conn);
    }

    this.pingTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      this.pruneDedupCache(now);
      for (const conn of this.brokers) {
        if (conn.ready && conn.ws && conn.ws.readyState === WebSocket.OPEN) {
          // Detect half-open / NAT-dropped zombie TCP sockets that stopped answering PINGREQ
          if (conn.pendingPingAt > 0 && now - conn.pendingPingAt >= BROKER_PING_TIMEOUT_MS) {
            this.teardownSocket(conn);
            conn.attempts = 0;
            this.connectBroker(conn);
            continue;
          }
          if (conn.pendingPingAt === 0) {
            conn.pendingPingAt = now;
          }
          try {
            conn.ws.send(MQTT_PINGREQ);
          } catch {
            this.teardownSocket(conn);
            this.scheduleReconnect(conn);
          }
        }
      }
    }, BROKER_PING_INTERVAL_MS);
  }

  hasLocalTransport(): boolean {
    return this.localReady;
  }

  hasWanBrokers(): boolean {
    return typeof WebSocket !== 'undefined' && this.brokers.length > 0;
  }

  getConnectedBrokerCount(): number {
    let n = 0;
    for (const b of this.brokers) {
      if (b.ready && b.subscribed) n += 1;
    }
    return n;
  }

  private notifyWanReadyWaiters(): void {
    if (this.getConnectedBrokerCount() > 0) {
      this.wanWaitCooldownUntil = 0;
    }
    for (const fn of this.wanReadyWaiters) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.wanReadyWaiters.clear();
  }

  async waitForWanReady(timeoutMs = 1500): Promise<boolean> {
    await this.readyPromise;
    if (this.isClosed() || !this.key) return false;
    if (this.getConnectedBrokerCount() > 0) return true;
    if (
      !this.hasWanBrokers() ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return false;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onWake = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.wanReadyWaiters.delete(onWake);
        resolve(!this.isClosed() && this.getConnectedBrokerCount() > 0);
      };
      const timer = setTimeout(onWake, Math.max(0, timeoutMs));
      this.wanReadyWaiters.add(onWake);
    });
  }

  async waitUntilReady(timeoutMs = 4000): Promise<boolean> {
    await this.readyPromise;
    if (this.isClosed() || !this.key) return false;
    if (this.localReady || this.getConnectedBrokerCount() > 0) return true;
    if (this.brokers.length === 0) return false;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const onWake = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.readyWaiters.delete(onWake);
        resolve(!this.closed && (this.localReady || this.getConnectedBrokerCount() > 0));
      };
      const timer = setTimeout(onWake, Math.max(0, timeoutMs));
      this.readyWaiters.add(onWake);
    });
  }

  private teardownSocket(conn: BrokerConn): void {
    if (conn.connectTimer) {
      clearTimeout(conn.connectTimer);
      conn.connectTimer = null;
    }
    if (conn.livenessTimer) {
      clearTimeout(conn.livenessTimer);
      conn.livenessTimer = null;
    }
    const stale = conn.ws;
    conn.ws = null;
    conn.ready = false;
    conn.subscribed = false;
    conn.pendingPingAt = 0;
    conn.rxBuf = EMPTY_U8;
    if (stale) {
      stale.onopen = null;
      stale.onmessage = null;
      stale.onerror = null;
      stale.onclose = null;
      try {
        stale.close();
      } catch {
        // ignore
      }
    }
  }

  private connectBroker(conn: BrokerConn): void {
    if (this.closed || !this.topic) return;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (conn.connectTimer) {
      clearTimeout(conn.connectTimer);
      conn.connectTimer = null;
    }
    conn.ready = false;
    conn.subscribed = false;
    conn.pendingPingAt = 0;
    conn.connectStartedAt = Date.now();
    conn.lastRxAt = conn.connectStartedAt;
    conn.rxBuf = EMPTY_U8;

    let ws: WebSocket;
    try {
      ws = new WebSocket(conn.url, 'mqtt');
      ws.binaryType = 'arraybuffer';
    } catch {
      recordBrokerFailure(conn.url);
      this.scheduleReconnect(conn);
      return;
    }
    conn.ws = ws;
    // Abort stalled TLS / MQTT handshakes so slow/blackholed brokers reconnect promptly
    conn.connectTimer = setTimeout(() => {
      conn.connectTimer = null;
      if (!this.closed && conn.ws === ws && !conn.subscribed) {
        recordBrokerFailure(conn.url);
        this.teardownSocket(conn);
        this.scheduleReconnect(conn);
      }
    }, BROKER_HANDSHAKE_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.closed || conn.ws !== ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      const clientId = `${this.opts.clientIdPrefix}${randomId().slice(0, 14)}`;
      try {
        ws.send(buildMqttConnect(clientId));
      } catch {
        this.teardownSocket(conn);
        this.scheduleReconnect(conn);
      }
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (this.closed || conn.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleBrokerBytes(conn, new Uint8Array(ev.data));
      } else if (ev.data instanceof Blob) {
        void ev.data
          .arrayBuffer()
          .then((ab) => {
            if (!this.closed && conn.ws === ws) {
              this.handleBrokerBytes(conn, new Uint8Array(ab));
            }
          })
          .catch(() => {});
      }
    };

    ws.onerror = () => {
      // onclose will handle reconnect
    };

    ws.onclose = () => {
      if (conn.ws === ws) {
        if (!this.closed && !this.destroying && !conn.subscribed) {
          recordBrokerFailure(conn.url);
        }
        if (conn.connectTimer) {
          clearTimeout(conn.connectTimer);
          conn.connectTimer = null;
        }
        conn.ws = null;
        conn.ready = false;
        conn.subscribed = false;
        conn.pendingPingAt = 0;
        if (!this.closed && !this.destroying) {
          this.scheduleReconnect(conn);
        }
      }
    };
  }

  private scheduleReconnect(conn: BrokerConn): void {
    if (this.closed || conn.reconnectTimer) return;
    conn.attempts = Math.min(conn.attempts + 1, 6);
    // When running offline on LAN with native localTransport active, use calm backoff to avoid DNS churn
    const isOfflineLan =
      this.localReady && typeof navigator !== 'undefined' && navigator.onLine === false;
    // Recover faster whenever ALL brokers are offline (and online WAN expected) so lobbies never go dark
    const capMs = isOfflineLan
      ? 15_000
      : this.getConnectedBrokerCount() === 0
        ? BROKER_OFFLINE_BACKOFF_CAP_MS
        : 30_000;
    const baseMs = isOfflineLan
      ? 15_000
      : Math.min(capMs, 1000 * Math.pow(2, conn.attempts - 1));
    // Decorrelated ±20% jitter prevents synchronized reconnect storms across brokers
    const jitter = 0.8 + Math.random() * 0.4;
    const delayMs = Math.round(baseMs * jitter);
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      this.connectBroker(conn);
    }, delayMs);
  }

  private handleBrokerBytes(conn: BrokerConn, incoming: Uint8Array): void {
    if (incoming.length === 0) return;
    conn.lastRxAt = Date.now();
    if (conn.rxBuf.length + incoming.length > MAX_PAYLOAD_BYTES * 2) {
      conn.rxBuf = EMPTY_U8;
      this.teardownSocket(conn);
      this.scheduleReconnect(conn);
      return;
    }
    const buf = conn.rxBuf.length === 0 ? incoming : concatBytes([conn.rxBuf, incoming]);
    conn.rxBuf = buf;

    let offset = 0;
    while (offset + 2 <= buf.length) {
      const byte0 = buf[offset]!;
      const packetType = byte0 >> 4;

      let multiplier = 1;
      let remLen = 0;
      let lenBytes = 0;
      let completeVarInt = false;
      while (offset + 1 + lenBytes < buf.length && lenBytes < 4) {
        const b = buf[offset + 1 + lenBytes]!;
        remLen += (b & 0x7f) * multiplier;
        lenBytes += 1;
        if ((b & 0x80) === 0) {
          completeVarInt = true;
          break;
        }
        multiplier *= 128;
      }
      if (!completeVarInt) {
        if (lenBytes >= 4) {
          // Malformed MQTT Remaining Length (>4 continuation bytes): reset receive buffer & reconnect
          conn.rxBuf = EMPTY_U8;
          this.teardownSocket(conn);
          this.scheduleReconnect(conn);
          return;
        }
        break;
      }

      const totalPacketLen = 1 + lenBytes + remLen;
      if (offset + totalPacketLen > buf.length) break;

      const bodyStart = offset + 1 + lenBytes;
      const bodyEnd = offset + totalPacketLen;
      offset = bodyEnd;

      if (packetType === 2) {
        // CONNACK
        const returnCode = buf[bodyStart + 1] ?? 1;
        if (returnCode === 0) {
          conn.ready = true;
          conn.attempts = 0;
          const pid = this.packetId;
          this.packetId = (this.packetId % 65530) + 1;
          try {
            conn.ws?.send(buildMqttSubscribe(pid, this.topicField));
          } catch {
            // ignore
          }
        } else {
          try {
            conn.ws?.close();
          } catch {
            // ignore
          }
          return;
        }
      } else if (packetType === 9) {
        // SUBACK
        if (bodyEnd - bodyStart !== 3 || buf[bodyStart + 2] !== 0) {
          conn.ws?.close();
          return;
        }
        if (conn.connectTimer) {
          clearTimeout(conn.connectTimer);
          conn.connectTimer = null;
        }
        conn.subscribed = true;
        conn.pendingPingAt = 0;
        if (conn.livenessTimer) {
          clearTimeout(conn.livenessTimer);
          conn.livenessTimer = null;
        }
        if (conn.connectStartedAt > 0) {
          recordBrokerSuccess(conn.url, Math.max(1, Date.now() - conn.connectStartedAt));
        }
        this.notifyReadyWaiters();
        this.notifyWanReadyWaiters();
        this.opts.onSubscribed?.();
      } else if (packetType === 13) {
        // PINGRESP — socket confirmed healthy
        conn.pendingPingAt = 0;
        if (conn.livenessTimer) {
          clearTimeout(conn.livenessTimer);
          conn.livenessTimer = null;
        }
      } else if (packetType === 3) {
        // PUBLISH
        conn.pendingPingAt = 0;
        if (conn.livenessTimer) {
          clearTimeout(conn.livenessTimer);
          conn.livenessTimer = null;
        }
        const qos = (byte0 >> 1) & 0x03;
        if (bodyStart + 2 > bodyEnd) continue;
        const topicLen = (buf[bodyStart]! << 8) | buf[bodyStart + 1]!;
        const payloadStart = bodyStart + 2 + topicLen + (qos > 0 ? 2 : 0);
        if (payloadStart >= bodyEnd) continue;
        const payload = buf.subarray(payloadStart, bodyEnd);
        void this.handleEncryptedPayload(payload);
      }
    }

    if (offset > 0) {
      conn.rxBuf = offset >= buf.length ? EMPTY_U8 : buf.slice(offset);
    }
  }

  handleEncryptedPayload(raw: Uint8Array): Promise<void> {
    if (this.closed || !this.key) return Promise.resolve();
    const fp = cipherFingerprint(raw);
    if (!fp) return Promise.resolve();
    // Drop identical ciphertext echoes from redundant brokers or our own publications BEFORE AES-GCM!
    if (this.seenCipherFp.has(fp) || this.inFlightCipherFp.has(fp)) {
      return Promise.resolve();
    }
    this.inFlightCipherFp.add(fp);
    // Serialize AES-GCM decryption & dispatch per bus so multi-packet bursts preserve strict FIFO order
    const run = this.rxChain.then(() => this.processEncryptedPayload(raw, fp));
    this.rxChain = run.catch(() => {});
    return run;
  }

  private async processEncryptedPayload(raw: Uint8Array, fp: string): Promise<void> {
    try {
      if (this.closed || !this.key) return;
      if (this.seenCipherFp.has(fp)) return;
      const env = await decryptEnvelope(this.key, raw);
      if (!env || this.closed) return;
      const now = Date.now();
      this.rememberCipherFp(fp, now);
      if (env.from === this.opts.localPeerId) return;
      if (env.to && env.to !== this.opts.localPeerId) return;

      // Anti-replay timestamp window (±120s) to drop stale retained or missing-ts MQTT packets (BUG-14)
      if (
        typeof env.ts !== 'number' ||
        !Number.isFinite(env.ts) ||
        Math.abs(now - env.ts) > ANTI_REPLAY_WINDOW_MS
      ) {
        return;
      }

      // Bounded TTL deduplication across the redundant public brokers
      if (this.seenMids.has(env.mid)) return;
      this.seenMids.set(env.mid, now);
      if (this.seenMids.size > MAX_DEDUP_IDS) {
        const oldest = this.seenMids.keys().next().value;
        if (oldest !== undefined) this.seenMids.delete(oldest);
      }

      // UPGRADE-05: Keep AES-GCM decrypt + seenMids dedup strictly serialized on rxChain,
      // then dispatch onEnvelope without blocking unrelated senders behind slow Ed25519 verifies!
      try {
        const res = this.opts.onEnvelope(env, now);
        if (res && typeof (res as Promise<void>).catch === 'function') {
          void (res as Promise<void>).catch(() => {});
        }
      } catch {
        // isolate listener error
      }
    } finally {
      this.inFlightCipherFp.delete(fp);
    }
  }

  publishEnvelope(
    env: RendezvousEnvelope,
    isCurrent?: () => boolean,
    opts?: { waitForWanMs?: number; allowDuringDestroy?: boolean }
  ): Promise<boolean> {
    const allowDuringDestroy = Boolean(opts?.allowDuringDestroy);
    if (this.closed || (!allowDuringDestroy && this.destroying) || !this.key || !this.topic) {
      return Promise.resolve(false);
    }
    // Serialize AES-GCM encryption & wire transmission per bus so signaling bursts transmit in strict FIFO order
    const run = this.txChain.then(() => this.sendEncryptedEnvelope(env, isCurrent, opts));
    this.txChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  private async sendEncryptedEnvelope(
    env: RendezvousEnvelope,
    isCurrent?: () => boolean,
    opts?: { waitForWanMs?: number; allowDuringDestroy?: boolean }
  ): Promise<boolean> {
    const allowDuringDestroy = Boolean(opts?.allowDuringDestroy);
    const blocked = (): boolean => this.closed || (!allowDuringDestroy && this.destroying);
    if (blocked() || !this.key || !this.topic || isCurrent?.() === false) return false;
    const wireEnv: RendezvousEnvelope =
      env.protoVer === undefined ? { protoVer: PROTOCOL_VERSION, ...env } : env;
    let encrypted: Uint8Array;
    try {
      encrypted = await encryptEnvelope(this.key, wireEnv);
    } catch {
      return false;
    }
    if (blocked() || isCurrent?.() === false) return false;
    // Record our own ciphertext fingerprint so echoes from all 4 brokers drop before WebCrypto decrypt
    const selfFp = cipherFingerprint(encrypted);
    if (selfFp) {
      this.rememberCipherFp(selfFp, Date.now());
    }
    let sentAny = false;
    if (this.localReady && this.opts.localTransport) {
      try {
        const localRes = await this.opts.localTransport.publish(this.topic, encrypted);
        if (localRes === true || (typeof localRes === 'number' && localRes > 0)) {
          sentAny = true;
        }
      } catch {
        // ignore transient local transport error; continue to WAN brokers
      }
    }
    if (blocked() || isCurrent?.() === false) return sentAny;
    // COMM-08: On Desktop where localReady=true with 0 LAN peers, wait briefly for at least 1 WAN
    // broker to finish TLS/CONNACK instead of silently dropping early WAN RTC offers / grants!
    // Apply a 3s cooldown after a WAN timeout so ICE bursts never HOL-block txChain for N * 1.2s.
    if (
      !sentAny &&
      !allowDuringDestroy &&
      opts?.waitForWanMs &&
      opts.waitForWanMs > 0 &&
      this.getConnectedBrokerCount() === 0 &&
      this.hasWanBrokers() &&
      Date.now() >= this.wanWaitCooldownUntil
    ) {
      const becameReady = await this.waitForWanReady(opts.waitForWanMs);
      if (!becameReady && !this.isClosed() && this.getConnectedBrokerCount() === 0) {
        this.wanWaitCooldownUntil = Date.now() + 3000;
      }
      if (blocked() || isCurrent?.() === false) return sentAny;
    }
    if (typeof WebSocket !== 'undefined' && this.brokers.length > 0) {
      const frame = buildMqttPublish(this.topicField, encrypted);
      for (const conn of this.brokers) {
        if (conn.ready && conn.ws && conn.ws.readyState === WebSocket.OPEN) {
          try {
            conn.ws.send(frame);
            sentAny = true;
          } catch {
            // ignore single broker send error
          }
        }
      }
    }
    return sentAny;
  }

  reconnectNow(onOpenSocket?: () => void, opts?: { forceReset?: boolean }): void {
    if (this.closed || this.destroying) return;
    if (!this.topic) {
      void this.readyPromise.then(() => {
        if (this.topic && !this.closed && !this.destroying) {
          this.reconnectNow(onOpenSocket, opts);
        }
      });
      return;
    }

    const forceReset = Boolean(opts?.forceReset);
    let hasOpenTransport = this.localReady;
    const now = Date.now();
    if (typeof WebSocket !== 'undefined') {
      for (const conn of this.brokers) {
        const isZombie =
          conn.pendingPingAt > 0 && now - conn.pendingPingAt >= BROKER_PING_TIMEOUT_MS;
        // COMM-02: On OS network switch / sleep-wake (`forceReset: true`), unconditionally recycle
        // half-open TCP WebSockets instead of dumping ICE-restart offers into dead send buffers!
        if (!forceReset && conn.ws && conn.ws.readyState === WebSocket.OPEN && !isZombie) {
          hasOpenTransport = true;
          // Active liveness probe: verify half-open sockets answer PINGREQ within 2.5s
          if (conn.ready && !conn.livenessTimer) {
            if (conn.pendingPingAt === 0) conn.pendingPingAt = now;
            try {
              conn.ws.send(MQTT_PINGREQ);
              const probeWs = conn.ws;
              conn.livenessTimer = setTimeout(() => {
                conn.livenessTimer = null;
                if (
                  !this.closed &&
                  !this.destroying &&
                  conn.ws === probeWs &&
                  conn.pendingPingAt > 0
                ) {
                  conn.attempts = 0;
                  this.teardownSocket(conn);
                  this.connectBroker(conn);
                }
              }, 2500);
            } catch {
              conn.attempts = 0;
              this.teardownSocket(conn);
              this.connectBroker(conn);
            }
          }
          continue;
        }
        if (conn.reconnectTimer) {
          clearTimeout(conn.reconnectTimer);
          conn.reconnectTimer = null;
        }
        conn.attempts = 0;
        this.teardownSocket(conn);
        this.connectBroker(conn);
      }
    }

    if (hasOpenTransport) {
      onOpenSocket?.();
    }
  }

  async destroy(finalEnvelope?: () => Promise<RendezvousEnvelope | null> | RendezvousEnvelope | null): Promise<void> {
    if (this.closed || this.destroying) return;
    this.destroying = true;
    // Wake any in-flight waitForWanReady() in txChain immediately so teardown never stalls
    // and queued non-destroy envelopes abort before encrypting/publishing.
    this.notifyReadyWaiters();
    this.notifyWanReadyWaiters();
    try {
      if (finalEnvelope && this.key && this.topic) {
        const env = await finalEnvelope();
        if (env) {
          await this.publishEnvelope(env, undefined, { allowDuringDestroy: true });
        }
      }
    } catch {
      // ignore best-effort final packet failure
    }
    this.closed = true;
    this.localReady = false;
    if (this.localPeerConnUnsub) {
      try {
        this.localPeerConnUnsub();
      } catch {
        // ignore
      }
      this.localPeerConnUnsub = null;
    }
    if (this.localUnsub) {
      try {
        this.localUnsub();
      } catch {
        // ignore
      }
      this.localUnsub = null;
    }
    this.notifyReadyWaiters();
    this.notifyWanReadyWaiters();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const conn of this.brokers) {
      if (conn.reconnectTimer) {
        clearTimeout(conn.reconnectTimer);
        conn.reconnectTimer = null;
      }
      if (conn.connectTimer) {
        clearTimeout(conn.connectTimer);
        conn.connectTimer = null;
      }
      if (conn.livenessTimer) {
        clearTimeout(conn.livenessTimer);
        conn.livenessTimer = null;
      }
      if (conn.ws) {
        const closingWs = conn.ws;
        conn.ws = null;
        closingWs.onopen = null;
        closingWs.onmessage = null;
        closingWs.onerror = null;
        closingWs.onclose = null;
        try {
          if (closingWs.readyState === WebSocket.OPEN) closingWs.send(MQTT_DISCONNECT);
          closingWs.close();
        } catch {
          // ignore
        }
      }
      conn.ready = false;
      conn.subscribed = false;
      conn.pendingPingAt = 0;
      conn.rxBuf = EMPTY_U8;
    }
    this.key = null;
    this.topicField = EMPTY_U8;
    this.seenMids.clear();
    this.seenCipherFp.clear();
    this.inFlightCipherFp.clear();
    this.rxChain = Promise.resolve();
    this.txChain = Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// RoomRendezvousMesh (Private Session Channel + Zero-Bypass Admission Gate)
// ---------------------------------------------------------------------------
export class RoomRendezvousMesh {
  private readonly opts: RoomRendezvousOptions;
  private readonly bus: EncryptedBrokerBus;
  private readonly isPrivateSession: boolean;
  private readonly enforceAdmissionGate: boolean;
  private currentOwnerPeerId: string;
  private currentOwnerPubHex: string;
  private currentOwnerOrigin: 'initial' | 'handoff' | 'failover' = 'initial';
  private currentOwnerPreviousId = '';
  private ownerEpoch = 0;
  private ownerLastSeenAt = Date.now();
  private readonly trustedOwners = new Map<string, string>();
  private localAdmissionGrant: RoomAdmissionGrant | undefined;
  private readonly verifiedGrants = new Map<string, RoomAdmissionGrant>();
  private readonly revokedPeerTimestamps = new Map<string, number>();
  private readonly peerNames = new Map<string, string>();
  private readonly senderQueues = new Map<string, Promise<void>>();
  private authQueue: Promise<void> = Promise.resolve();
  private seenPeerIds = new Set<string>();
  private peerLastSeen = new Map<string, number>();
  private pendingFailoverHandoff: WireOwnerHandoff | null = null;
  private pendingFailoverTimer: ReturnType<typeof setTimeout> | null = null;
  private failoverInFlight = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private initialBurstTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(opts: RoomRendezvousOptions) {
    this.opts = opts;
    this.isPrivateSession = Boolean(opts.sessionKeyHex && opts.sessionKeyHex.trim());
    this.enforceAdmissionGate = Boolean(opts.ownerPublicKeyHex && opts.roomSessionId);
    this.localAdmissionGrant = opts.admissionGrant;
    if (typeof opts.ownerEpoch === 'number' && Number.isInteger(opts.ownerEpoch) && opts.ownerEpoch > 0) {
      this.ownerEpoch = opts.ownerEpoch;
    }
    this.currentOwnerPubHex = opts.ownerPublicKeyHex?.trim().toLowerCase() ?? '';
    if (opts.ownerPeerId?.trim()) {
      this.currentOwnerPeerId = opts.ownerPeerId.trim();
    } else if (this.currentOwnerPubHex) {
      let derivedOwner = '';
      try {
        derivedOwner = derivePeerIdFromPublicKeyHex(this.currentOwnerPubHex);
      } catch {
        derivedOwner = '';
      }
      this.currentOwnerPeerId = derivedOwner;
    } else {
      this.currentOwnerPeerId = '';
    }
    if (this.currentOwnerPeerId && this.currentOwnerPubHex) {
      this.trustedOwners.set(this.currentOwnerPeerId, this.currentOwnerPubHex);
    }

    const urls = opts.brokers ?? DEFAULT_RENDEZVOUS_BROKERS;
    this.bus = new EncryptedBrokerBus({
      localPeerId: opts.localPeerId,
      clientIdPrefix: 'rd_',
      brokers: urls,
      localTransport: opts.localTransport,
      deriveCrypto: async () => {
        if (this.enforceAdmissionGate && this.localAdmissionGrant) {
          const validSelf = await this.verifyGrantForPeer(
            this.localAdmissionGrant,
            opts.localPeerId,
            Date.now()
          );
          if (validSelf) {
            this.verifiedGrants.set(opts.localPeerId, this.localAdmissionGrant);
          }
        }
        return this.isPrivateSession
          ? deriveSessionCrypto(opts.sessionKeyHex!)
          : deriveRoomCrypto(opts.password);
      },
      onSubscribed: () => {
        void this.broadcastHello();
      },
      onEnvelope: (env, now) => this.enqueueSenderEnvelope(env, now),
    });

    void this.bus.readyPromise.then(() => {
      if (this.destroyed || this.bus.isClosed()) return;
      this.ownerLastSeenAt = Date.now();
      this.heartbeatTimer = setInterval(() => {
        if (this.destroyed || this.bus.isClosed()) return;
        const now = Date.now();
        for (const [pid, lastTs] of this.peerLastSeen) {
          if (now - lastTs > PEER_PRESENCE_TIMEOUT_MS) {
            this.peerLastSeen.delete(pid);
            this.senderQueues.delete(pid);
            if (this.seenPeerIds.delete(pid)) {
              this.opts.onPeerOffline(pid, 'timeout');
              if (pid === this.currentOwnerPeerId) {
                void this.handleCurrentOwnerDeparted(pid, 'failover');
              }
            }
          }
        }
        // Guarantee automatic failover even if the Owner crashed/reloaded BEFORE ever
        // sending a single presence packet to a newly joined member (never entered peerLastSeen).
        if (
          this.enforceAdmissionGate &&
          this.currentOwnerPeerId &&
          this.currentOwnerPeerId !== this.opts.localPeerId &&
          now - this.ownerLastSeenAt > PEER_PRESENCE_TIMEOUT_MS
        ) {
          const missingOwner = this.currentOwnerPeerId;
          this.peerLastSeen.delete(missingOwner);
          this.seenPeerIds.delete(missingOwner);
          void this.handleCurrentOwnerDeparted(missingOwner, 'failover');
        }
        this.bus.pruneDedupCache(now);
        void this.broadcastPresence();
      }, 5_000);

      this.initialBurstTimer = setTimeout(() => {
        this.initialBurstTimer = null;
        if (!this.destroyed && !this.bus.isClosed() && this.seenPeerIds.size === 0) {
          void this.broadcastHello();
        }
      }, 1_500);
    });
  }

  private enqueueSenderEnvelope(env: RendezvousEnvelope, now: number): Promise<void> {
    // Serialize room-auth mutations (owner-handoff & member-admitted) globally in FIFO order
    // across senders so concurrent failover/handoff/grant verifications never race into split-brain.
    if (env.kind === 'owner-handoff' || env.kind === 'member-admitted') {
      this.authQueue = this.authQueue
        .catch(() => {})
        .then(() => this.handleEnvelope(env, now));
      return this.authQueue;
    }
    const sender = env.from;
    const prev = this.senderQueues.get(sender) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => this.handleEnvelope(env, now));
    const tracked = run.finally(() => {
      if (this.senderQueues.get(sender) === tracked) {
        this.senderQueues.delete(sender);
      }
    });
    this.senderQueues.set(sender, tracked);
    return tracked;
  }

  private shouldCacheVerifiedGrant(
    prev: RoomAdmissionGrant | undefined,
    incoming: RoomAdmissionGrant
  ): boolean {
    if (!prev) return true;
    if (incoming.issuedAt < prev.issuedAt) return false;
    if (
      incoming.issuedAt === prev.issuedAt &&
      prev.ownerPeerId === this.currentOwnerPeerId &&
      incoming.ownerPeerId !== this.currentOwnerPeerId
    ) {
      return false;
    }
    return true;
  }

  private async broadcastHello(): Promise<boolean> {
    if (this.destroyed || this.bus.isClosed()) return false;
    return this.bus.publishEnvelope({
      protoVer: PROTOCOL_VERSION,
      mid: randomId(),
      from: this.opts.localPeerId,
      kind: 'hello',
      ts: Date.now(),
      roomName: this.opts.roomName ?? null,
      profile: this.opts.getLocalPresence(),
      communityId: this.opts.communityId,
      ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
    });
  }

  private get readyPromise(): Promise<void> {
    return this.bus.readyPromise;
  }

  private get key(): CryptoKey | null {
    return this.bus.getKey();
  }

  private get topic(): string {
    return this.bus.getTopic();
  }

  private handleEncryptedPayload(raw: Uint8Array): Promise<void> {
    return this.bus.handleEncryptedPayload(raw);
  }

  private isGrantRevoked(grant: RoomAdmissionGrant): boolean {
    const revokedAt = this.revokedPeerTimestamps.get(grant.peerId);
    return revokedAt !== undefined && grant.issuedAt <= revokedAt;
  }

  private async verifyGrantForPeer(
    grant: RoomAdmissionGrant | null | undefined,
    expectedPeerId: string | undefined,
    now: number
  ): Promise<boolean> {
    if (!this.enforceAdmissionGate) return true;
    if (!grant || typeof grant !== 'object' || !this.opts.roomSessionId) {
      return false;
    }
    const trustedPub = this.trustedOwners.get(grant.ownerPeerId);
    if (!trustedPub) {
      return false;
    }
    if (this.isGrantRevoked(grant)) {
      return false;
    }
    return verifyRoomAdmissionGrant(grant, {
      roomId: this.opts.communityId,
      roomSessionId: this.opts.roomSessionId,
      ownerPeerId: grant.ownerPeerId,
      ownerPublicKeyHex: trustedPub,
      peerId: expectedPeerId,
      nowMs: now,
    });
  }

  private async verifyAndCacheSenderGrant(
    grant: RoomAdmissionGrant | null | undefined,
    senderPeerId: string,
    now: number
  ): Promise<boolean> {
    if (!this.enforceAdmissionGate) return true;

    if (grant !== undefined && grant !== null) {
      const ok = await this.verifyGrantForPeer(grant, senderPeerId, now);
      if (!ok || this.destroyed || this.isGrantRevoked(grant)) return false;
      const prev = this.verifiedGrants.get(senderPeerId);
      if (this.shouldCacheVerifiedGrant(prev, grant)) {
        this.verifiedGrants.set(senderPeerId, grant);
        if (!prev || prev.signatureHex !== grant.signatureHex) {
          this.opts.onPeerAdmitted?.(grant);
        }
      }
      return true;
    }

    return this.isPeerAdmitted(senderPeerId);
  }

  isPeerAdmitted(peerId: string): boolean {
    if (!this.enforceAdmissionGate) return true;
    const cached = this.verifiedGrants.get(peerId);
    if (!cached || cached.expiresAt <= Date.now()) return false;
    if (this.isGrantRevoked(cached)) return false;
    return true;
  }

  isPeerAdmittedAfter(peerId: string, ts: number): boolean {
    if (!this.enforceAdmissionGate) return false;
    const cached = this.verifiedGrants.get(peerId);
    if (!cached || cached.expiresAt <= Date.now()) return false;
    if (this.isGrantRevoked(cached)) return false;
    return cached.issuedAt > ts;
  }

  /**
   * Cryptographically invalidates a kicked peer's existing admission grant (issuedAt <= revokedAt)
   * while allowing future re-admission ONLY if the Owner later issues a brand-new signed grant.
   */
  revokeAdmittedPeer(peerId: string, revokedAt = Date.now()): void {
    if (!peerId || peerId === this.opts.localPeerId) return;
    const prev = this.revokedPeerTimestamps.get(peerId) ?? 0;
    const existingIssuedAt = this.verifiedGrants.get(peerId)?.issuedAt ?? 0;
    const safeRevokedAt = Number.isFinite(revokedAt) ? revokedAt : Date.now();
    this.revokedPeerTimestamps.set(peerId, Math.max(prev, safeRevokedAt, existingIssuedAt));
    this.verifiedGrants.delete(peerId);
    this.seenPeerIds.delete(peerId);
    this.peerLastSeen.delete(peerId);
    this.senderQueues.delete(peerId);
    this.peerNames.delete(peerId);
  }

  getCurrentOwner(): { peerId: string; publicKeyHex: string; ownerEpoch: number } {
    return {
      peerId: this.currentOwnerPeerId,
      publicKeyHex: this.currentOwnerPubHex,
      ownerEpoch: this.ownerEpoch,
    };
  }

  hasActiveRemotePeers(): boolean {
    return this.seenPeerIds.size > 0;
  }

  getActiveAdmittedPeers(): Array<{
    peerId: string;
    publicKeyHex: string;
    name: string;
    issuedAt: number;
  }> {
    const now = Date.now();
    const out: Array<{ peerId: string; publicKeyHex: string; name: string; issuedAt: number }> = [];
    for (const pid of this.seenPeerIds) {
      const g = this.verifiedGrants.get(pid);
      if (!g || g.expiresAt <= now) continue;
      out.push({
        peerId: pid,
        publicKeyHex: g.peerPublicKeyHex.toLowerCase(),
        name: this.peerNames.get(pid) || 'Participante',
        issuedAt: g.issuedAt,
      });
    }
    out.sort((a, b) => {
      if (b.issuedAt !== a.issuedAt) return b.issuedAt - a.issuedAt;
      return a.peerId < b.peerId ? 1 : a.peerId > b.peerId ? -1 : 0;
    });
    return out;
  }

  /**
   * Deterministic successor election ("o último usuário a entrar" — and trivially the
   * sole remaining member when only 1 peer is left) among currently online admitted peers.
   */
  electSuccessorOwner(excludingPeerId: string): {
    peerId: string;
    publicKeyHex: string;
    name: string;
    issuedAt: number;
  } | null {
    if (!this.enforceAdmissionGate) return null;
    const now = Date.now();
    const candidates: Array<{
      peerId: string;
      publicKeyHex: string;
      name: string;
      issuedAt: number;
    }> = [];

    if (this.opts.localPeerId !== excludingPeerId) {
      const selfGrant = this.localAdmissionGrant ?? this.verifiedGrants.get(this.opts.localPeerId);
      const selfPub = (
        this.opts.localPublicKeyHex ??
        selfGrant?.peerPublicKeyHex ??
        ''
      )
        .trim()
        .toLowerCase();
      if (selfPub && (!selfGrant || selfGrant.expiresAt > now)) {
        candidates.push({
          peerId: this.opts.localPeerId,
          publicKeyHex: selfPub,
          name: String(this.opts.getLocalPresence().name || 'Proprietário').trim().slice(0, 16) || 'Proprietário',
          issuedAt: selfGrant?.issuedAt ?? 0,
        });
      }
    }

    for (const remote of this.getActiveAdmittedPeers()) {
      if (remote.peerId !== excludingPeerId && remote.peerId !== this.opts.localPeerId) {
        candidates.push(remote);
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (b.issuedAt !== a.issuedAt) return b.issuedAt - a.issuedAt;
      return a.peerId < b.peerId ? 1 : a.peerId > b.peerId ? -1 : 0;
    });
    return candidates[0] ?? null;
  }

  updateLocalAdmissionGrant(grant: RoomAdmissionGrant): void {
    this.localAdmissionGrant = grant;
    this.verifiedGrants.set(this.opts.localPeerId, grant);
    if (!this.destroyed && !this.bus.isClosed()) {
      void this.broadcastPresence();
    }
  }

  private clearPendingFailover(): void {
    if (this.pendingFailoverTimer) {
      clearTimeout(this.pendingFailoverTimer);
      this.pendingFailoverTimer = null;
    }
    this.pendingFailoverHandoff = null;
  }

  private compareOwnerPriority(
    aPeerId: string,
    aIssuedAt: number,
    bPeerId: string,
    bIssuedAt: number
  ): number {
    if (aIssuedAt !== bIssuedAt) return aIssuedAt - bIssuedAt;
    return aPeerId > bPeerId ? 1 : aPeerId < bPeerId ? -1 : 0;
  }

  private getEffectiveGrantIssuedAt(peerId: string): number {
    if (peerId === this.opts.localPeerId) {
      return (
        this.localAdmissionGrant?.issuedAt ??
        this.verifiedGrants.get(peerId)?.issuedAt ??
        0
      );
    }
    return this.verifiedGrants.get(peerId)?.issuedAt ?? 0;
  }

  private commitOwnerChange(
    handoff: WireOwnerHandoff,
    reason: 'handoff' | 'failover',
    opts: { allowEqualEpochSupersede?: boolean } = {}
  ): void {
    if (this.destroyed) return;
    if (handoff.ownerEpoch < this.ownerEpoch) return;
    if (handoff.ownerEpoch === this.ownerEpoch && !opts.allowEqualEpochSupersede) return;
    if (
      handoff.ownerEpoch === this.ownerEpoch &&
      handoff.newOwnerPeerId === this.currentOwnerPeerId
    ) {
      if (reason === 'handoff') {
        this.currentOwnerOrigin = 'handoff';
      }
      return;
    }
    this.clearPendingFailover();
    const prevOwner = this.currentOwnerPeerId;
    const newOwnerPub = handoff.newOwnerPublicKeyHex.toLowerCase();
    this.currentOwnerPeerId = handoff.newOwnerPeerId;
    this.currentOwnerPubHex = newOwnerPub;
    this.currentOwnerOrigin = reason;
    this.currentOwnerPreviousId = handoff.previousOwnerPeerId;
    this.ownerEpoch = handoff.ownerEpoch;
    this.ownerLastSeenAt = Date.now();
    this.trustedOwners.set(handoff.newOwnerPeerId, newOwnerPub);
    if (
      handoff.previousOwnerPeerId &&
      handoff.previousOwnerPeerId !== this.opts.localPeerId &&
      handoff.previousOwnerPeerId !== handoff.newOwnerPeerId
    ) {
      this.seenPeerIds.delete(handoff.previousOwnerPeerId);
      this.peerLastSeen.delete(handoff.previousOwnerPeerId);
    }
    this.opts.onOwnerChanged?.({
      previousOwnerPeerId: prevOwner,
      newOwnerPeerId: handoff.newOwnerPeerId,
      newOwnerPublicKeyHex: newOwnerPub,
      newOwnerName: handoff.newOwnerName,
      ownerEpoch: handoff.ownerEpoch,
      isLocalOwner: handoff.newOwnerPeerId === this.opts.localPeerId,
      reason,
      handoffEnvelope: handoff,
    });
  }

  private hasLiveFailoverTransport(): boolean {
    if (this.bus.hasLocalTransport()) return true;
    // Offline browser with 0 local transports must NEVER unilaterally promote itself to Owner (COMM-03)
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (this.bus.getConnectedBrokerCount() > 0) return true;
    // In production, DEFAULT_RENDEZVOUS_BROKERS configures 3 WAN brokers (hasWanBrokers() === true),
    // so 0 connected brokers blocks split-brain promotion. Allow zero-broker unit tests (brokers: []).
    return !this.bus.hasWanBrokers();
  }

  private async handleCurrentOwnerDeparted(
    departedOwnerPeerId: string,
    reason: 'handoff' | 'failover'
  ): Promise<void> {
    if (
      this.destroyed ||
      !this.enforceAdmissionGate ||
      !this.opts.roomSessionId ||
      departedOwnerPeerId !== this.currentOwnerPeerId ||
      departedOwnerPeerId === this.opts.localPeerId
    ) {
      return;
    }

    // COMM-03: Never promote an offline/partitioned guest with 0 live transports into a split-brain Owner!
    if (reason === 'failover' && !this.hasLiveFailoverTransport()) {
      return;
    }

    // If a verified failover claim was waiting for previous-owner silence, commit it immediately
    if (
      this.pendingFailoverHandoff &&
      this.pendingFailoverHandoff.previousOwnerPeerId === departedOwnerPeerId &&
      this.pendingFailoverHandoff.ownerEpoch > this.ownerEpoch
    ) {
      const ready = this.pendingFailoverHandoff;
      this.commitOwnerChange(ready, 'failover');
      return;
    }

    if (this.failoverInFlight) return;
    const candidate = this.electSuccessorOwner(departedOwnerPeerId);
    if (
      !candidate ||
      candidate.peerId !== this.opts.localPeerId ||
      !this.opts.signRoomAuthPayload
    ) {
      return;
    }

    this.failoverInFlight = true;
    try {
      const nextEpoch = this.ownerEpoch + 1;
      const ts = Date.now();
      const safeName =
        String(this.opts.getLocalPresence().name || candidate.name || 'Proprietário')
          .trim()
          .slice(0, 16) || 'Proprietário';
      const canonical = buildRoomOwnerHandoffCanonical({
        roomId: this.opts.communityId,
        roomSessionId: this.opts.roomSessionId,
        previousOwnerPeerId: departedOwnerPeerId,
        newOwnerPeerId: this.opts.localPeerId,
        newOwnerPublicKeyHex: candidate.publicKeyHex,
        newOwnerName: safeName,
        ownerEpoch: nextEpoch,
        ts,
      });
      const signatureHex = (await this.opts.signRoomAuthPayload(canonical)).toLowerCase();
      if (
        this.destroyed ||
        this.currentOwnerPeerId !== departedOwnerPeerId ||
        nextEpoch <= this.ownerEpoch
      ) {
        return;
      }
      const handoff: WireOwnerHandoff = {
        roomId: this.opts.communityId,
        roomSessionId: this.opts.roomSessionId,
        previousOwnerPeerId: departedOwnerPeerId,
        newOwnerPeerId: this.opts.localPeerId,
        newOwnerPublicKeyHex: candidate.publicKeyHex,
        newOwnerName: safeName,
        ownerEpoch: nextEpoch,
        ts,
        signerPeerId: this.opts.localPeerId,
        signerPublicKeyHex: candidate.publicKeyHex,
        signatureHex,
      };
      // COMM-03: Publish BEFORE committing failover so a partitioned/offline node that fails
      // to transmit on any transport never promotes itself into a phantom Owner!
      const published = await this.bus.publishEnvelope({
        mid: randomId(),
        from: this.opts.localPeerId,
        kind: 'owner-handoff',
        ts,
        communityId: this.opts.communityId,
        ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
        ownerHandoff: handoff,
      });
      const requiresLivePublish = this.bus.hasLocalTransport() || this.bus.hasWanBrokers();
      if (
        (requiresLivePublish && !published) ||
        this.destroyed ||
        this.currentOwnerPeerId !== departedOwnerPeerId ||
        nextEpoch <= this.ownerEpoch
      ) {
        return;
      }
      this.commitOwnerChange(handoff, reason);
    } catch {
      // ignore transient signing failure
    } finally {
      this.failoverInFlight = false;
    }
  }

  /**
   * Called externally when WebRTC or libp2p detects a peer vanished (e.g. crashed/lost Wi-Fi)
   * so automatic owner failover triggers in seconds without waiting for full MQTT timeout.
   */
  notifyPeerDisconnected(peerId: string): void {
    if (this.destroyed || !peerId || peerId === this.opts.localPeerId) return;
    this.peerLastSeen.delete(peerId);
    this.seenPeerIds.delete(peerId);
    this.senderQueues.delete(peerId);
    if (peerId === this.currentOwnerPeerId) {
      void this.handleCurrentOwnerDeparted(peerId, 'failover');
    }
  }

  /**
   * Called by the current Owner before leaving gracefully: signs and broadcasts an
   * authoritative ownership transfer to the last joined active member so the room stays
   * alive seamlessly with zero drop and new joiners immediately verify the new owner.
   */
  async handoffOwnershipBeforeLeaving(): Promise<RoomOwnerChangedEvent | null> {
    if (
      this.destroyed ||
      this.bus.isClosed() ||
      !this.enforceAdmissionGate ||
      !this.opts.roomSessionId ||
      this.currentOwnerPeerId !== this.opts.localPeerId ||
      !this.opts.signRoomAuthPayload
    ) {
      return null;
    }
    const successor = this.electSuccessorOwner(this.opts.localPeerId);
    if (!successor) return null;

    const ownerPub = (
      this.opts.localPublicKeyHex ??
      this.currentOwnerPubHex ??
      ''
    )
      .trim()
      .toLowerCase();
    if (!ownerPub) return null;

    const nextEpoch = this.ownerEpoch + 1;
    const ts = Date.now();
    try {
      const canonical = buildRoomOwnerHandoffCanonical({
        roomId: this.opts.communityId,
        roomSessionId: this.opts.roomSessionId,
        previousOwnerPeerId: this.opts.localPeerId,
        newOwnerPeerId: successor.peerId,
        newOwnerPublicKeyHex: successor.publicKeyHex,
        newOwnerName: successor.name,
        ownerEpoch: nextEpoch,
        ts,
      });
      const signatureHex = (await this.opts.signRoomAuthPayload(canonical)).toLowerCase();
      if (this.destroyed || this.bus.isClosed()) return null;

      const handoff: WireOwnerHandoff = {
        roomId: this.opts.communityId,
        roomSessionId: this.opts.roomSessionId,
        previousOwnerPeerId: this.opts.localPeerId,
        newOwnerPeerId: successor.peerId,
        newOwnerPublicKeyHex: successor.publicKeyHex,
        newOwnerName: successor.name,
        ownerEpoch: nextEpoch,
        ts,
        signerPeerId: this.opts.localPeerId,
        signerPublicKeyHex: ownerPub,
        signatureHex,
      };
      await this.bus.publishEnvelope({
        mid: randomId(),
        from: this.opts.localPeerId,
        kind: 'owner-handoff',
        ts,
        communityId: this.opts.communityId,
        ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
        ownerHandoff: handoff,
      });
      this.currentOwnerPeerId = successor.peerId;
      this.currentOwnerPubHex = successor.publicKeyHex;
      this.ownerEpoch = nextEpoch;
      this.trustedOwners.set(successor.peerId, successor.publicKeyHex);
      return {
        previousOwnerPeerId: this.opts.localPeerId,
        newOwnerPeerId: successor.peerId,
        newOwnerPublicKeyHex: successor.publicKeyHex,
        newOwnerName: successor.name,
        ownerEpoch: nextEpoch,
        isLocalOwner: false,
        reason: 'handoff',
        handoffEnvelope: handoff,
      };
    } catch {
      return null;
    }
  }

  async broadcastMemberAdmitted(grant: RoomAdmissionGrant): Promise<boolean> {
    if (!(await this.bus.waitUntilReady()) || this.destroyed || this.bus.isClosed()) return false;
    if (this.enforceAdmissionGate) {
      const valid = await this.verifyGrantForPeer(grant, grant.peerId, Date.now());
      if (!valid || this.destroyed || this.isGrantRevoked(grant)) return false;
      const prev = this.verifiedGrants.get(grant.peerId);
      this.verifiedGrants.set(grant.peerId, grant);
      if (!prev || prev.signatureHex !== grant.signatureHex) {
        this.opts.onPeerAdmitted?.(grant);
      }
    }
    return this.bus.publishEnvelope(
      {
        mid: randomId(),
        from: this.opts.localPeerId,
        kind: 'member-admitted',
        ts: Date.now(),
        communityId: this.opts.communityId,
        ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
        memberGrant: grant,
      },
      undefined,
      { waitForWanMs: 1200 }
    );
  }

  private async handleEnvelope(env: RendezvousEnvelope, now: number): Promise<void> {
    if (this.destroyed) return;

    if (env.kind === 'probe') {
      // Private session channels NEVER answer `probe` (probes belong exclusively to RoomLobbyHost)
      if (this.isPrivateSession) return;
      void this.bus.publishEnvelope({
        protoVer: PROTOCOL_VERSION,
        mid: randomId(),
        from: this.opts.localPeerId,
        to: env.from,
        kind: 'probe-ack',
        ts: now,
        roomName: this.opts.roomName ?? null,
        communityId: this.opts.communityId,
      });
      return;
    }

    if (env.kind === 'probe-ack') {
      return;
    }

    if (env.kind === 'owner-handoff') {
      if (!this.enforceAdmissionGate || !this.opts.roomSessionId) return;
      const handoff = env.ownerHandoff;
      if (!handoff || typeof handoff !== 'object') return;
      if (
        typeof handoff.roomId !== 'string' ||
        typeof handoff.roomSessionId !== 'string' ||
        typeof handoff.previousOwnerPeerId !== 'string' ||
        typeof handoff.newOwnerPeerId !== 'string' ||
        typeof handoff.newOwnerPublicKeyHex !== 'string' ||
        typeof handoff.newOwnerName !== 'string' ||
        typeof handoff.ownerEpoch !== 'number' ||
        !Number.isInteger(handoff.ownerEpoch) ||
        typeof handoff.ts !== 'number' ||
        !Number.isFinite(handoff.ts) ||
        typeof handoff.signerPeerId !== 'string' ||
        typeof handoff.signerPublicKeyHex !== 'string' ||
        typeof handoff.signatureHex !== 'string'
      ) {
        return;
      }
      // COMM-04: Late joiners start at ownerEpoch=0, so concurrent crash-failovers for the SAME
      // departed predecessor can carry different epoch numbers; resolve all of them deterministically!
      const isSamePredecessorFailoverTie =
        this.currentOwnerOrigin === 'failover' &&
        this.currentOwnerPreviousId.length > 0 &&
        handoff.previousOwnerPeerId === this.currentOwnerPreviousId &&
        handoff.ownerEpoch >= 1;
      const isNextEpochForCurrent =
        handoff.ownerEpoch > this.ownerEpoch &&
        handoff.previousOwnerPeerId === this.currentOwnerPeerId;
      if (
        handoff.roomId !== this.opts.communityId ||
        handoff.roomSessionId !== this.opts.roomSessionId ||
        (!isNextEpochForCurrent && !isSamePredecessorFailoverTie) ||
        handoff.signerPeerId !== env.from ||
        Math.abs(now - handoff.ts) > ANTI_REPLAY_WINDOW_MS
      ) {
        return;
      }
      const normalizedNewPub = handoff.newOwnerPublicKeyHex.toLowerCase();
      const normalizedSignerPub = handoff.signerPublicKeyHex.toLowerCase();
      if (!verifyPeerIdMatchesPublicKey(handoff.newOwnerPeerId, normalizedNewPub)) {
        return;
      }

      const canonical = buildRoomOwnerHandoffCanonical({
        roomId: handoff.roomId,
        roomSessionId: handoff.roomSessionId,
        previousOwnerPeerId: handoff.previousOwnerPeerId,
        newOwnerPeerId: handoff.newOwnerPeerId,
        newOwnerPublicKeyHex: normalizedNewPub,
        newOwnerName: handoff.newOwnerName,
        ownerEpoch: handoff.ownerEpoch,
        ts: handoff.ts,
      });

      const prevOwnerTrustedPub = this.trustedOwners.get(handoff.previousOwnerPeerId);
      const isSignedByDepartingOwner =
        handoff.signerPeerId === handoff.previousOwnerPeerId &&
        Boolean(prevOwnerTrustedPub && normalizedSignerPub === prevOwnerTrustedPub);

      if (isSignedByDepartingOwner) {
        const sigOk = await verifyRoomAuthPayload(
          normalizedSignerPub,
          handoff.signerPeerId,
          canonical,
          handoff.signatureHex
        );
        if (!sigOk || this.destroyed) return;
        const tieAfterAwait =
          this.currentOwnerOrigin === 'failover' &&
          this.currentOwnerPreviousId.length > 0 &&
          handoff.previousOwnerPeerId === this.currentOwnerPreviousId &&
          handoff.ownerEpoch >= 1;
        const nextEpochAfterAwait =
          handoff.ownerEpoch > this.ownerEpoch &&
          handoff.previousOwnerPeerId === this.currentOwnerPeerId;
        if (!tieAfterAwait && !nextEpochAfterAwait) return;
        this.commitOwnerChange(
          {
            ...handoff,
            ownerEpoch: Math.max(this.ownerEpoch, handoff.ownerEpoch),
            newOwnerPublicKeyHex: normalizedNewPub,
            signerPublicKeyHex: normalizedSignerPub,
          },
          'handoff',
          { allowEqualEpochSupersede: tieAfterAwait }
        );
        return;
      }

      // Crash-failover self-claim: MUST be signed by an already-admitted room member
      if (
        handoff.signerPeerId !== handoff.newOwnerPeerId ||
        normalizedSignerPub !== normalizedNewPub
      ) {
        return;
      }
      // Verify claimant holds a valid, unexpired, non-revoked RoomAdmissionGrant for this session
      const claimantGrant = this.verifiedGrants.get(handoff.newOwnerPeerId);
      const claimantAdmitted =
        (claimantGrant &&
          this.isPeerAdmitted(handoff.newOwnerPeerId) &&
          claimantGrant.peerPublicKeyHex.toLowerCase() === normalizedNewPub) ||
        (await this.verifyAndCacheSenderGrant(env.admissionGrant, handoff.newOwnerPeerId, now));
      if (!claimantAdmitted || this.destroyed) return;

      const sigOk = await verifyRoomAuthPayload(
        normalizedSignerPub,
        handoff.signerPeerId,
        canonical,
        handoff.signatureHex
      );
      if (!sigOk || this.destroyed) return;

      // Recompute state-dependent predicates after async Ed25519 verification
      const tieAfterAwait =
        this.currentOwnerOrigin === 'failover' &&
        this.currentOwnerPreviousId.length > 0 &&
        handoff.previousOwnerPeerId === this.currentOwnerPreviousId &&
        handoff.ownerEpoch >= 1;
      const nextEpochAfterAwait =
        handoff.ownerEpoch > this.ownerEpoch &&
        handoff.previousOwnerPeerId === this.currentOwnerPeerId;
      if (!tieAfterAwait && !nextEpochAfterAwait) return;

      const normalizedHandoff: WireOwnerHandoff = {
        ...handoff,
        newOwnerPublicKeyHex: normalizedNewPub,
        signerPublicKeyHex: normalizedSignerPub,
      };
      // Same-predecessor failover tie-breaker: deterministically converge to the exact
      // electSuccessorOwner winner (higher grant issuedAt, tie-break higher peerId)
      // even when a late joiner's ownerEpoch differs from older members!
      if (tieAfterAwait) {
        if (handoff.newOwnerPeerId === this.currentOwnerPeerId) {
          if (handoff.ownerEpoch > this.ownerEpoch) {
            this.ownerEpoch = handoff.ownerEpoch;
          }
          return;
        }
        const incomingIssuedAt = this.getEffectiveGrantIssuedAt(handoff.newOwnerPeerId);
        const currentIssuedAt = this.getEffectiveGrantIssuedAt(this.currentOwnerPeerId);
        if (
          this.compareOwnerPriority(
            handoff.newOwnerPeerId,
            incomingIssuedAt,
            this.currentOwnerPeerId,
            currentIssuedAt
          ) > 0
        ) {
          this.commitOwnerChange(
            {
              ...normalizedHandoff,
              ownerEpoch: Math.max(this.ownerEpoch, normalizedHandoff.ownerEpoch),
            },
            'failover',
            {
              allowEqualEpochSupersede: true,
            }
          );
        }
        return;
      }
      // If we are the current owner ourselves and still alive, ignore premature failover claims!
      if (this.currentOwnerPeerId === this.opts.localPeerId) {
        void this.broadcastPresence();
        return;
      }
      const prevOwnerLastSeen = this.peerLastSeen.get(this.currentOwnerPeerId) ?? 0;
      const prevOwnerAlreadyGone =
        !this.seenPeerIds.has(this.currentOwnerPeerId) || now - prevOwnerLastSeen > 10_000;
      if (prevOwnerAlreadyGone) {
        this.commitOwnerChange(normalizedHandoff, 'failover');
      } else {
        // Defer briefly to confirm previous owner truly went silent; keep highest-priority claimant
        const existingPending = this.pendingFailoverHandoff;
        if (
          existingPending &&
          existingPending.previousOwnerPeerId === normalizedHandoff.previousOwnerPeerId
        ) {
          const incomingIssuedAt = this.getEffectiveGrantIssuedAt(normalizedHandoff.newOwnerPeerId);
          const existingIssuedAt = this.getEffectiveGrantIssuedAt(existingPending.newOwnerPeerId);
          if (
            this.compareOwnerPriority(
              normalizedHandoff.newOwnerPeerId,
              incomingIssuedAt,
              existingPending.newOwnerPeerId,
              existingIssuedAt
            ) <= 0
          ) {
            return;
          }
        }
        this.clearPendingFailover();
        this.pendingFailoverHandoff = normalizedHandoff;
        this.pendingFailoverTimer = setTimeout(() => {
          this.pendingFailoverTimer = null;
          const pending = this.pendingFailoverHandoff;
          this.pendingFailoverHandoff = null;
          if (
            !this.destroyed &&
            pending &&
            pending.previousOwnerPeerId === this.currentOwnerPeerId &&
            pending.ownerEpoch > this.ownerEpoch
          ) {
            this.commitOwnerChange(pending, 'failover');
          }
        }, OWNER_FAILOVER_CONFIRM_MS);
      }
      return;
    }

    if (env.kind === 'member-admitted') {
      if (!this.enforceAdmissionGate) return;
      // Require both a valid admitted sender (typically the room owner) AND a valid owner-signed memberGrant
      const senderAdmitted = await this.verifyAndCacheSenderGrant(
        env.admissionGrant,
        env.from,
        now
      );
      if (!senderAdmitted) return;
      const memberGrant = env.memberGrant;
      if (!memberGrant || typeof memberGrant !== 'object') return;
      const memberOk = await this.verifyGrantForPeer(memberGrant, memberGrant.peerId, now);
      if (!memberOk || this.destroyed || this.isGrantRevoked(memberGrant)) return;
      const prev = this.verifiedGrants.get(memberGrant.peerId);
      if (!this.shouldCacheVerifiedGrant(prev, memberGrant)) return;
      this.verifiedGrants.set(memberGrant.peerId, memberGrant);
      if (
        memberGrant.peerId === this.opts.localPeerId &&
        memberGrant.ownerPeerId === this.currentOwnerPeerId &&
        (!this.localAdmissionGrant ||
          this.localAdmissionGrant.ownerPeerId !== memberGrant.ownerPeerId ||
          memberGrant.issuedAt > this.localAdmissionGrant.issuedAt)
      ) {
        this.localAdmissionGrant = memberGrant;
        this.opts.onLocalGrantUpdated?.(memberGrant);
        void this.broadcastPresence();
      }
      if (!prev || prev.signatureHex !== memberGrant.signatureHex) {
        this.opts.onPeerAdmitted?.(memberGrant);
      }
      return;
    }

    if (env.kind === 'bye') {
      if (this.enforceAdmissionGate && !this.isPeerAdmitted(env.from)) {
        return;
      }
      this.peerLastSeen.delete(env.from);
      const wasSeen = this.seenPeerIds.delete(env.from);
      if (wasSeen) {
        this.opts.onPeerOffline(env.from, 'bye');
      }
      if (env.from === this.currentOwnerPeerId) {
        void this.handleCurrentOwnerDeparted(env.from, 'failover');
      }
      return;
    }

    if (env.kind === 'hello' || env.kind === 'presence') {
      if (this.enforceAdmissionGate) {
        const admitted = await this.verifyAndCacheSenderGrant(env.admissionGrant, env.from, now);
        if (!admitted || this.destroyed || !this.isPeerAdmitted(env.from)) return;
      }
      if (env.from === this.currentOwnerPeerId) {
        this.ownerLastSeenAt = now;
      }
      // COMM-04: If WE are the current Owner and an admitted peer still holds a grant signed by a
      // previous Owner (missed QoS-0 re-issue during handoff), trigger automatic grant re-issue!
      if (
        this.enforceAdmissionGate &&
        this.currentOwnerPeerId === this.opts.localPeerId &&
        env.from !== this.opts.localPeerId
      ) {
        const cachedGrant = this.verifiedGrants.get(env.from);
        if (cachedGrant && cachedGrant.ownerPeerId !== this.currentOwnerPeerId) {
          this.opts.onPeerNeedsGrantReissue?.(env.from, cachedGrant.peerPublicKeyHex.toLowerCase());
        }
      }
      // If current owner just proved liveness, cancel any pending premature crash failover!
      if (
        env.from === this.currentOwnerPeerId &&
        this.pendingFailoverHandoff &&
        this.pendingFailoverHandoff.previousOwnerPeerId === env.from
      ) {
        this.clearPendingFailover();
      }
      if (env.profile && env.profile.peerId === env.from) {
        if (!this.peerLastSeen.has(env.from) && this.peerLastSeen.size >= MAX_TRACKED_PEERS) {
          const oldestPeer = this.peerLastSeen.keys().next().value;
          if (oldestPeer !== undefined) {
            this.peerLastSeen.delete(oldestPeer);
            this.seenPeerIds.delete(oldestPeer);
          }
        }
        this.seenPeerIds.add(env.from);
        this.peerLastSeen.delete(env.from);
        this.peerLastSeen.set(env.from, now);
        const p = env.profile;
        const cleanName = String(p.name || 'Usuário').slice(0, 16);
        this.peerNames.set(env.from, cleanName);
        const presence: PeerPresence = {
          peerId: p.peerId,
          name: cleanName,
          color: /^#[0-9a-fA-F]{6}$/.test(p.color) ? p.color : '#5865f2',
          avatar: isValidAvatarUrl(p.avatar) ? p.avatar : null,
          communityId: this.opts.communityId,
          voiceChannel: p.voiceChannel ?? null,
          muted: Boolean(p.muted),
          deafened: Boolean(p.deafened),
          screenSharing: Boolean(p.screenSharing),
          cameraOn: Boolean(p.cameraOn),
          micAvailable: p.micAvailable !== false,
          online: true,
          connectionType: 'direct',
          rttMs: null,
          stateSeq: Number(p.stateSeq) || 1,
          lastSeen: now,
          protoVer: typeof env.protoVer === 'number' ? env.protoVer : PROTOCOL_VERSION,
        };
        const addrs = Array.isArray(p.listenAddrs)
          ? p.listenAddrs.filter((a): a is string => typeof a === 'string' && a.startsWith('/'))
          : [];
        this.opts.onPeerPresence(presence, addrs);
      }
      if (env.kind === 'hello') {
        void this.broadcastPresence(env.from);
      }
      return;
    }

    if (env.kind === 'rtc-signal' && env.signal && typeof env.signal === 'object') {
      if (this.enforceAdmissionGate) {
        const admitted = await this.verifyAndCacheSenderGrant(env.admissionGrant, env.from, now);
        if (!admitted) return;
      }
      if (env.from === this.currentOwnerPeerId) {
        this.ownerLastSeenAt = now;
      }
      // COMM-04: If WE are the current Owner and an admitted peer still holds a grant signed by a
      // previous Owner (missed QoS-0 re-issue during handoff), trigger automatic grant re-issue!
      if (
        this.enforceAdmissionGate &&
        this.currentOwnerPeerId === this.opts.localPeerId &&
        env.from !== this.opts.localPeerId
      ) {
        const cachedGrant = this.verifiedGrants.get(env.from);
        if (cachedGrant && cachedGrant.ownerPeerId !== this.currentOwnerPeerId) {
          this.opts.onPeerNeedsGrantReissue?.(env.from, cachedGrant.peerPublicKeyHex.toLowerCase());
        }
      }
      if (this.seenPeerIds.has(env.from)) {
        this.peerLastSeen.delete(env.from);
        this.peerLastSeen.set(env.from, now);
      }
      this.opts.onRtcSignal(env.from, this.opts.communityId, env.signal);
    }
  }

  getConnectedBrokerCount(): number {
    return this.bus.getConnectedBrokerCount();
  }

  async waitUntilReady(timeoutMs = 4000): Promise<boolean> {
    return this.bus.waitUntilReady(timeoutMs);
  }

  async broadcastPresence(toPeerId?: string): Promise<boolean> {
    await this.bus.readyPromise;
    if (this.destroyed || this.bus.isClosed()) return false;
    return this.bus.publishEnvelope({
      mid: randomId(),
      from: this.opts.localPeerId,
      to: toPeerId ?? null,
      kind: 'presence',
      ts: Date.now(),
      roomName: this.opts.roomName ?? null,
      profile: this.opts.getLocalPresence(),
      communityId: this.opts.communityId,
      ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
    });
  }

  async sendRtcSignal(toPeerId: string, signal: RtcSignalPayload): Promise<boolean> {
    // The room key can be ready before a broker subscribes (also on reconnect).
    if (!await this.bus.waitUntilReady() || this.destroyed) return false;
    return this.bus.publishEnvelope(
      {
        mid: randomId(),
        from: this.opts.localPeerId,
        to: toPeerId,
        kind: 'rtc-signal',
        ts: Date.now(),
        communityId: this.opts.communityId,
        signal,
        ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
      },
      undefined,
      { waitForWanMs: 1200 }
    );
  }

  /**
   * UPGRADE-01: Ingests an Ed25519-signed `owner-handoff` or `member-admitted` envelope
   * mirrored over a reliable P2P WebRTC DataChannel (<5ms, zero QoS-0 drop risk!).
   */
  ingestSignedAuthEnvelope(env: RendezvousEnvelope): void {
    if (this.destroyed || this.bus.isClosed()) return;
    if (env.kind !== 'owner-handoff' && env.kind !== 'member-admitted') return;
    if (!env.from || env.from === this.opts.localPeerId) return;
    const now = Date.now();
    if (
      typeof env.ts !== 'number' ||
      !Number.isFinite(env.ts) ||
      Math.abs(now - env.ts) > ANTI_REPLAY_WINDOW_MS
    ) {
      return;
    }
    void this.enqueueSenderEnvelope(env, now);
  }

  reconnectNow(opts?: { forceReset?: boolean }): void {
    if (this.destroyed) return;
    this.bus.reconnectNow(() => {
      void this.broadcastPresence();
    }, opts);
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearPendingFailover();
    if (this.initialBurstTimer) {
      clearTimeout(this.initialBurstTimer);
      this.initialBurstTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    await this.bus.destroy(() => ({
      mid: randomId(),
      from: this.opts.localPeerId,
      kind: 'bye',
      ts: Date.now(),
      communityId: this.opts.communityId,
      ...(this.localAdmissionGrant ? { admissionGrant: this.localAdmissionGrant } : {}),
    }));
    this.seenPeerIds.clear();
    this.peerLastSeen.clear();
    this.peerNames.clear();
    this.verifiedGrants.clear();
    this.revokedPeerTimestamps.clear();
    this.trustedOwners.clear();
    this.senderQueues.clear();
    this.localAdmissionGrant = undefined;
    this.authQueue = Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// RoomLobbyHost (Owner's Password-Scoped Knock & Admission Gate on ridisc/r2)
// ---------------------------------------------------------------------------
export class RoomLobbyHost {
  private readonly opts: RoomLobbyHostOptions;
  private readonly bus: EncryptedBrokerBus;
  private readonly pending = new Map<string, RoomKnockRequest>();
  private readonly admittedGrants = new Map<string, RoomAdmissionGrant>();
  private readonly rejectCooldowns = new Map<string, number>();
  private readonly approvingPeers = new Map<string, RoomKnockRequest>();
  private readonly retiredRequests = new Map<string, number>();
  private expiryTimer: ReturnType<typeof setInterval> | null = null;
  private rxQueue: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor(opts: RoomLobbyHostOptions) {
    this.opts = {
      ...opts,
      ownerPublicKeyHex: opts.ownerPublicKeyHex.trim().toLowerCase(),
      roomSessionKeyHex: opts.roomSessionKeyHex.trim().toLowerCase(),
    };
    const urls = opts.brokers ?? DEFAULT_RENDEZVOUS_BROKERS;
    this.bus = new EncryptedBrokerBus({
      localPeerId: this.opts.ownerPeerId,
      clientIdPrefix: 'rdh_',
      brokers: urls,
      localTransport: opts.localTransport,
      deriveCrypto: () => deriveRoomCrypto(this.opts.password),
      onEnvelope: (env, now) => {
        this.rxQueue = this.rxQueue
          .catch(() => {})
          .then(() => this.handleEnvelope(env, now));
        return this.rxQueue;
      },
    });

    this.expiryTimer = setInterval(() => {
      if (this.destroyed) return;
      const now = Date.now();
      let changed = false;
      for (const [pid, req] of this.pending) {
        if (now - req.lastSeenAt > LOBBY_REQUEST_EXPIRY_MS) {
          this.pending.delete(pid);
          changed = true;
        }
      }
      for (const [pid, until] of this.rejectCooldowns) {
        if (now >= until) {
          this.rejectCooldowns.delete(pid);
        }
      }
      for (const [key, until] of this.retiredRequests) {
        if (now >= until) this.retiredRequests.delete(key);
      }
      if (changed) {
        this.emitRequestsChanged();
      }
    }, LOBBY_EXPIRY_SWEEP_MS);
  }

  private emitRequestsChanged(): void {
    this.opts.onRequestsChanged(this.getPendingRequests());
  }

  private retireRequest(peerId: string, requestId: string): void {
    // A cancel and the last heartbeat may arrive on different brokers in either order.
    this.retiredRequests.set(`${peerId}:${requestId}`, Date.now() + ANTI_REPLAY_WINDOW_MS);
    if (this.retiredRequests.size > MAX_DEDUP_IDS) {
      const oldest = this.retiredRequests.keys().next().value;
      if (oldest !== undefined) this.retiredRequests.delete(oldest);
    }
  }

  /**
   * Removes a kicked peer from the Lobby's auto-reapprove cache so they MUST knock
   * and be explicitly re-approved by the Owner before receiving a new grant.
   */
  revokeAdmittedPeer(peerId: string): void {
    if (!peerId) return;
    this.admittedGrants.delete(peerId);
    this.approvingPeers.delete(peerId);
    const request = this.pending.get(peerId);
    if (request) this.retireRequest(peerId, request.requestId);
    if (this.pending.delete(peerId)) {
      this.emitRequestsChanged();
    }
  }

  getPendingRequests(): RoomKnockRequest[] {
    return Array.from(this.pending.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => a.receivedAt - b.receivedAt);
  }

  getRoomSessionId(): string {
    return this.opts.roomSessionId;
  }

  getAdmittedGrant(peerId: string): RoomAdmissionGrant | undefined {
    return this.admittedGrants.get(peerId);
  }

  async waitUntilReady(timeoutMs = 4000): Promise<boolean> {
    return this.bus.waitUntilReady(timeoutMs);
  }

  reconnectNow(opts?: { forceReset?: boolean }): void {
    if (this.destroyed) return;
    this.bus.reconnectNow(undefined, opts);
  }

  private async publishSignedDecision(
    requestId: string,
    targetPeerId: string,
    approved: boolean,
    sealedKeyB64: string | null,
    reason: string | null,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (this.destroyed || this.bus.isClosed() || !isCurrent()) return false;
    const ts = Date.now();
    const canonical = buildRoomJoinDecisionCanonical({
      requestId,
      roomId: this.opts.roomId,
      roomSessionId: this.opts.roomSessionId,
      ownerPeerId: this.opts.ownerPeerId,
      ownerPublicKeyHex: this.opts.ownerPublicKeyHex,
      targetPeerId,
      approved,
      sealedKeyB64,
      reason,
      ts,
    });
    const signatureHex = (await this.opts.signRoomAuthPayload(canonical)).toLowerCase();
    if (this.destroyed || this.bus.isClosed() || !isCurrent()) return false;
    return this.bus.publishEnvelope({
      mid: randomId(),
      from: this.opts.ownerPeerId,
      to: targetPeerId,
      kind: 'join-decision',
      ts,
      communityId: this.opts.roomId,
      decision: {
        requestId,
        roomId: this.opts.roomId,
        roomSessionId: this.opts.roomSessionId,
        ownerPeerId: this.opts.ownerPeerId,
        ownerPublicKeyHex: this.opts.ownerPublicKeyHex,
        targetPeerId,
        approved,
        sealedKeyB64,
        reason,
        ts,
        signatureHex,
      },
    }, isCurrent);
  }

  private async handleEnvelope(env: RendezvousEnvelope, now: number): Promise<void> {
    if (this.destroyed) return;

    if (env.kind === 'probe') {
      const ts = Date.now();
      const probeBody = {
        roomId: this.opts.roomId,
        roomName: this.opts.roomName,
        roomSessionId: this.opts.roomSessionId,
        ownerPeerId: this.opts.ownerPeerId,
        ownerPublicKeyHex: this.opts.ownerPublicKeyHex,
        ownerName: this.opts.ownerName,
        requiresApproval: true,
        ts,
      };
      const canonicalProbe = buildRoomProbeAckCanonical(probeBody);
      let signatureHex: string | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          signatureHex = (await this.opts.signRoomAuthPayload(canonicalProbe)).toLowerCase();
          break;
        } catch {
          if (attempt === 0 && !this.destroyed && !this.bus.isClosed()) {
            await new Promise<void>((resolve) => setTimeout(resolve, 50));
          }
        }
      }
      if (!signatureHex || this.destroyed || this.bus.isClosed()) return;
      try {
        const roomMeta: RoomProbeMetadata = { ...probeBody, signatureHex };
        await this.bus.publishEnvelope({
          mid: randomId(),
          from: this.opts.ownerPeerId,
          to: env.from,
          kind: 'probe-ack',
          ts,
          roomName: this.opts.roomName,
          communityId: this.opts.roomId,
          roomMeta,
        });
      } catch {
        // ignore transient publish failure
      }
      return;
    }

    if (env.kind === 'join-request') {
      const req = env.knock;
      if (!req || typeof req !== 'object') return;
      if (
        typeof req.requestId !== 'string' ||
        req.requestId.length < 6 ||
        req.requestId.length > 96 ||
        typeof req.roomId !== 'string' ||
        typeof req.roomSessionId !== 'string' ||
        typeof req.peerId !== 'string' ||
        typeof req.publicKeyHex !== 'string' ||
        typeof req.name !== 'string' ||
        typeof req.color !== 'string' ||
        typeof req.guestEcdhPubB64 !== 'string' ||
        typeof req.signatureHex !== 'string' ||
        typeof req.ts !== 'number' ||
        !Number.isFinite(req.ts)
      ) {
        return;
      }
      if (req.peerId !== env.from || req.peerId === this.opts.ownerPeerId) return;
      if (req.roomId !== this.opts.roomId || req.roomSessionId !== this.opts.roomSessionId) return;
      if (Math.abs(now - req.ts) > ANTI_REPLAY_WINDOW_MS) return;
      if (!isValidEcdhP256PublicKeyB64(req.guestEcdhPubB64)) return;
      if (req.avatar !== null && !isValidAvatarUrl(req.avatar)) return;

      const canonical = buildRoomJoinRequestCanonical({
        requestId: req.requestId,
        roomId: req.roomId,
        roomSessionId: req.roomSessionId,
        peerId: req.peerId,
        publicKeyHex: req.publicKeyHex.toLowerCase(),
        name: req.name,
        color: req.color,
        avatar: req.avatar,
        guestEcdhPubB64: req.guestEcdhPubB64,
        ts: req.ts,
      });
      const sigOk = await verifyRoomAuthPayload(
        req.publicKeyHex,
        req.peerId,
        canonical,
        req.signatureHex
      );
      if (!sigOk || this.destroyed) return;

      // Already admitted peer re-knocking (e.g. QoS 0 drop): automatically re-seal & resend approval
      const requestKey = `${req.peerId}:${req.requestId}`;
      if (this.retiredRequests.has(requestKey)) return;
      const existingGrant = this.admittedGrants.get(req.peerId);
      if (existingGrant && existingGrant.expiresAt > now) {
        try {
          const sealedKeyB64 = await sealRoomAdmissionSecret(
            req.guestEcdhPubB64,
            req.requestId,
            this.opts.roomSessionId,
            { roomSessionKeyHex: this.opts.roomSessionKeyHex, grant: existingGrant }
          );
          await this.publishSignedDecision(req.requestId, req.peerId, true, sealedKeyB64, null,
            () => this.admittedGrants.get(req.peerId) === existingGrant &&
              !this.retiredRequests.has(requestKey) && existingGrant.expiresAt > Date.now());
        } catch {
          // ignore seal failure
        }
        return;
      }

      // Post-rejection 15s cooldown enforcement
      const cooldownUntil = this.rejectCooldowns.get(req.peerId);
      if (cooldownUntil !== undefined) {
        if (now < cooldownUntil) {
          try {
            await this.publishSignedDecision(req.requestId, req.peerId, false, null, 'cooldown');
          } catch {
            // ignore
          }
          return;
        }
        this.rejectCooldowns.delete(req.peerId);
      }

      const safeName = String(req.name || 'Visitante').trim().slice(0, 16) || 'Visitante';
      const safeColor = /^#[0-9a-fA-F]{6}$/.test(req.color) ? req.color : '#5865f2';
      const safeAvatar = req.avatar && isValidAvatarUrl(req.avatar) ? req.avatar : null;

      // Deduplicate by peerId (refresh heartbeat fields without duplicating queue or re-notifying)
      const prev = this.pending.get(req.peerId);
      if (prev && req.ts < prev.ts) return;
      if (prev && prev.requestId === req.requestId && prev.guestEcdhPubB64 === req.guestEcdhPubB64) {
        const changed = prev.name !== safeName || prev.color !== safeColor || prev.avatar !== safeAvatar;
        prev.name = safeName;
        prev.color = safeColor;
        prev.avatar = safeAvatar;
        prev.ts = req.ts;
        prev.lastSeenAt = Math.max(now, prev.lastSeenAt);
        prev.signatureHex = req.signatureHex.toLowerCase();
        if (changed) this.emitRequestsChanged();
        return;
      }

      if (prev) {
        if (prev.requestId === req.requestId) return;
        this.retireRequest(req.peerId, prev.requestId);
      } else if (this.pending.size >= LOBBY_MAX_PENDING_REQUESTS) {
        return;
      }

      this.pending.set(req.peerId, {
        requestId: req.requestId,
        roomId: req.roomId,
        roomSessionId: req.roomSessionId,
        peerId: req.peerId,
        publicKeyHex: req.publicKeyHex.toLowerCase(),
        name: safeName,
        color: safeColor,
        avatar: safeAvatar,
        guestEcdhPubB64: req.guestEcdhPubB64,
        ts: req.ts,
        receivedAt: now,
        lastSeenAt: now,
        signatureHex: req.signatureHex.toLowerCase(),
      });
      this.emitRequestsChanged();
      return;
    }

    if (env.kind === 'join-cancel') {
      const cancel = env.cancel;
      if (!cancel || typeof cancel !== 'object') return;
      if (
        typeof cancel.requestId !== 'string' ||
        cancel.requestId.length < 6 || cancel.requestId.length > 96 ||
        typeof cancel.roomId !== 'string' ||
        typeof cancel.roomSessionId !== 'string' ||
        typeof cancel.peerId !== 'string' ||
        typeof cancel.publicKeyHex !== 'string' ||
        typeof cancel.signatureHex !== 'string' ||
        typeof cancel.ts !== 'number' ||
        !Number.isFinite(cancel.ts)
      ) {
        return;
      }
      if (cancel.peerId !== env.from) return;
      if (cancel.roomId !== this.opts.roomId || cancel.roomSessionId !== this.opts.roomSessionId) {
        return;
      }
      if (Math.abs(now - cancel.ts) > ANTI_REPLAY_WINDOW_MS) return;

      const canonical = buildRoomJoinCancelCanonical({
        requestId: cancel.requestId,
        roomId: cancel.roomId,
        roomSessionId: cancel.roomSessionId,
        peerId: cancel.peerId,
        publicKeyHex: cancel.publicKeyHex.toLowerCase(),
        ts: cancel.ts,
      });
      const sigOk = await verifyRoomAuthPayload(
        cancel.publicKeyHex,
        cancel.peerId,
        canonical,
        cancel.signatureHex
      );
      if (!sigOk || this.destroyed) return;

      this.retireRequest(cancel.peerId, cancel.requestId);
      if (this.pending.get(cancel.peerId)?.requestId === cancel.requestId) {
        this.pending.delete(cancel.peerId);
        this.emitRequestsChanged();
      }
    }
  }

  async approveRequest(peerId: string): Promise<RoomAdmissionGrant | null> {
    const req = this.pending.get(peerId);
    if (this.destroyed || !req || this.approvingPeers.get(peerId) === req) return null;

    const isCurrent = () => !this.destroyed && this.pending.get(peerId) === req;
    this.approvingPeers.set(peerId, req);
    try {
      await this.bus.readyPromise;
      if (!isCurrent()) return null;

      const now = Date.now();
      const grantBody = {
        version: 1 as const,
        roomId: this.opts.roomId,
        roomSessionId: this.opts.roomSessionId,
        ownerPeerId: this.opts.ownerPeerId,
        ownerPublicKeyHex: this.opts.ownerPublicKeyHex,
        peerId: req.peerId,
        peerPublicKeyHex: req.publicKeyHex.toLowerCase(),
        issuedAt: now,
        expiresAt: now + LOBBY_GRANT_TTL_MS,
      };
      const grantSig = (
        await this.opts.signRoomAuthPayload(buildRoomAdmissionGrantCanonical(grantBody))
      ).toLowerCase();
      if (!isCurrent()) return null;

      const grant: RoomAdmissionGrant = { ...grantBody, signatureHex: grantSig };
      const sealedKeyB64 = await sealRoomAdmissionSecret(
        req.guestEcdhPubB64,
        req.requestId,
        this.opts.roomSessionId,
        { roomSessionKeyHex: this.opts.roomSessionKeyHex, grant }
      );
      if (!isCurrent()) return null;

      const sent = await this.publishSignedDecision(req.requestId, req.peerId, true, sealedKeyB64, null, isCurrent);
      if (!isCurrent()) return null;
      if (!sent) throw new Error('Não foi possível enviar a aprovação. Tente novamente.');

      this.admittedGrants.set(req.peerId, grant);
      this.rejectCooldowns.delete(req.peerId);
      this.pending.delete(req.peerId);

      this.emitRequestsChanged();
      this.opts.onPeerApproved?.(grant);
      return grant;
    } finally {
      if (this.approvingPeers.get(peerId) === req) this.approvingPeers.delete(peerId);
    }
  }

  async rejectRequest(peerId: string, reason?: string): Promise<void> {
    if (this.destroyed) return;
    const req = this.pending.get(peerId);
    if (!req) return;
    const now = Date.now();
    this.rejectCooldowns.set(peerId, now + LOBBY_REJECT_COOLDOWN_MS);

    this.pending.delete(peerId);
    this.emitRequestsChanged();

    await this.bus.readyPromise;
    if (this.destroyed) return;
    const safeReason =
      typeof reason === 'string' && reason.trim().length > 0 ? reason.trim().slice(0, 120) : 'rejected';
    try {
      await this.publishSignedDecision(req.requestId, req.peerId, false, null, safeReason);
    } catch {
      // ignore transient network/signing failure
    }
  }

  async destroy(options: { sendRoomClosed?: boolean; ownerHandoff?: WireOwnerHandoff | null } = {}): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
    const sendRoomClosed = options.sendRoomClosed ?? !options.ownerHandoff;
    await this.bus.destroy(async () => {
      if (options.ownerHandoff) {
        return {
          mid: randomId(),
          from: this.opts.ownerPeerId,
          kind: 'owner-handoff' as const,
          ts: options.ownerHandoff.ts,
          communityId: this.opts.roomId,
          ownerHandoff: options.ownerHandoff,
        };
      }
      if (!sendRoomClosed) {
        return null;
      }
      const ts = Date.now();
      const canonical = buildRoomClosedCanonical({
        roomId: this.opts.roomId,
        roomSessionId: this.opts.roomSessionId,
        ownerPeerId: this.opts.ownerPeerId,
        ownerPublicKeyHex: this.opts.ownerPublicKeyHex,
        ts,
      });
      const signatureHex = (await this.opts.signRoomAuthPayload(canonical)).toLowerCase();
      return {
        mid: randomId(),
        from: this.opts.ownerPeerId,
        kind: 'room-closed',
        ts,
        communityId: this.opts.roomId,
        closed: {
          roomId: this.opts.roomId,
          roomSessionId: this.opts.roomSessionId,
          ownerPeerId: this.opts.ownerPeerId,
          ownerPublicKeyHex: this.opts.ownerPublicKeyHex,
          ts,
          signatureHex,
        },
      };
    });
    this.pending.clear();
    this.admittedGrants.clear();
    this.rejectCooldowns.clear();
    this.approvingPeers.clear();
    this.retiredRequests.clear();
    this.rxQueue = Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// RoomKnockClient (Guest's Waiting-Room ECDH P-256 + Ed25519 Knock Client)
// ---------------------------------------------------------------------------
export class RoomKnockClient {
  private readonly opts: RoomKnockClientOptions;
  private activeRoomMeta: RoomProbeMetadata;
  private readonly bus: EncryptedBrokerBus;
  private readonly requestId: string;
  private readonly normalizedPubHex: string;
  private readonly safeName: string;
  private readonly safeColor: string;
  private readonly safeAvatar: string | null;
  private readonly ecdhPromise: Promise<{ privateKey: CryptoKey; publicKeyB64: string }>;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private cachedKnockEnvelope: { ts: number; env: RendezvousEnvelope } | null = null;
  private rxQueue: Promise<void> = Promise.resolve();
  private settled = false;
  private destroyed = false;

  constructor(opts: RoomKnockClientOptions) {
    this.opts = opts;
    this.activeRoomMeta = { ...opts.roomMeta };
    this.requestId = `req_${randomId()}`;
    this.normalizedPubHex = opts.localPublicKeyHex.trim().toLowerCase();
    this.safeName = String(opts.localName || 'Visitante').trim().slice(0, 16) || 'Visitante';
    this.safeColor = /^#[0-9a-fA-F]{6}$/.test(opts.localColor) ? opts.localColor : '#5865f2';
    this.safeAvatar =
      opts.localAvatar && isValidAvatarUrl(opts.localAvatar) ? opts.localAvatar : null;
    this.ecdhPromise = generateEphemeralEcdhKeyPair();

    const urls = opts.brokers ?? DEFAULT_RENDEZVOUS_BROKERS;
    this.bus = new EncryptedBrokerBus({
      localPeerId: opts.localPeerId,
      clientIdPrefix: 'rdk_',
      brokers: urls,
      localTransport: opts.localTransport,
      deriveCrypto: () => deriveRoomCrypto(opts.password),
      onSubscribed: () => {
        void this.sendJoinRequest(false);
        this.ensureHeartbeat();
      },
      onEnvelope: (env, now) => {
        this.rxQueue = this.rxQueue
          .catch(() => {})
          .then(() => this.handleEnvelope(env, now));
        return this.rxQueue;
      },
    });
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || this.settled || this.destroyed) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.settled || this.destroyed) {
        this.stopHeartbeat();
        return;
      }
      void this.sendJoinRequest(true);
    }, KNOCK_HEARTBEAT_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async sendJoinRequest(forceFresh: boolean): Promise<void> {
    if (this.settled || this.destroyed || this.bus.isClosed()) return;
    try {
      const now = Date.now();
      if (
        !forceFresh &&
        this.cachedKnockEnvelope &&
        now - this.cachedKnockEnvelope.ts < 1500
      ) {
        await this.bus.publishEnvelope(this.cachedKnockEnvelope.env);
        return;
      }

      const ecdh = await this.ecdhPromise;
      if (this.settled || this.destroyed || this.bus.isClosed()) return;

      const ts = Date.now();
      const canonical = buildRoomJoinRequestCanonical({
        requestId: this.requestId,
        roomId: this.activeRoomMeta.roomId,
        roomSessionId: this.activeRoomMeta.roomSessionId,
        peerId: this.opts.localPeerId,
        publicKeyHex: this.normalizedPubHex,
        name: this.safeName,
        color: this.safeColor,
        avatar: this.safeAvatar,
        guestEcdhPubB64: ecdh.publicKeyB64,
        ts,
      });
      const signatureHex = (await this.opts.signRoomAuthPayload(canonical)).toLowerCase();
      if (this.settled || this.destroyed || this.bus.isClosed()) return;

      const env: RendezvousEnvelope = {
        mid: randomId(),
        from: this.opts.localPeerId,
        to: this.activeRoomMeta.ownerPeerId,
        kind: 'join-request',
        ts,
        communityId: this.activeRoomMeta.roomId,
        knock: {
          requestId: this.requestId,
          roomId: this.activeRoomMeta.roomId,
          roomSessionId: this.activeRoomMeta.roomSessionId,
          peerId: this.opts.localPeerId,
          publicKeyHex: this.normalizedPubHex,
          name: this.safeName,
          color: this.safeColor,
          avatar: this.safeAvatar,
          guestEcdhPubB64: ecdh.publicKeyB64,
          ts,
          signatureHex,
        },
      };
      this.cachedKnockEnvelope = { ts, env };
      await this.bus.publishEnvelope(env);
    } catch {
      // ignore transient knock publish error; heartbeat will retry
    }
  }

  private async handleEnvelope(env: RendezvousEnvelope, now: number): Promise<void> {
    if (this.settled || this.destroyed) return;
    const owner = this.activeRoomMeta;
    const expectedOwnerPid = owner.ownerPeerId;
    const expectedOwnerPub = owner.ownerPublicKeyHex.toLowerCase();
    const isStale = () => this.settled || this.destroyed || this.activeRoomMeta !== owner;

    if (env.kind === 'owner-handoff') {
      // Cryptographically verified by the current owner: seamlessly redirect knock to successor!
      const handoff = env.ownerHandoff;
      if (!handoff || typeof handoff !== 'object') return;
      if (
        typeof handoff.roomId !== 'string' ||
        typeof handoff.roomSessionId !== 'string' ||
        typeof handoff.previousOwnerPeerId !== 'string' ||
        typeof handoff.newOwnerPeerId !== 'string' ||
        typeof handoff.newOwnerPublicKeyHex !== 'string' ||
        typeof handoff.newOwnerName !== 'string' ||
        typeof handoff.ownerEpoch !== 'number' ||
        typeof handoff.ts !== 'number' ||
        !Number.isFinite(handoff.ts) ||
        typeof handoff.signerPeerId !== 'string' ||
        typeof handoff.signerPublicKeyHex !== 'string' ||
        typeof handoff.signatureHex !== 'string'
      ) {
        return;
      }
      if (
        env.from !== expectedOwnerPid ||
        handoff.signerPeerId !== expectedOwnerPid ||
        handoff.signerPublicKeyHex.toLowerCase() !== expectedOwnerPub ||
        handoff.previousOwnerPeerId !== expectedOwnerPid ||
        handoff.roomId !== this.activeRoomMeta.roomId ||
        handoff.roomSessionId !== this.activeRoomMeta.roomSessionId ||
        Math.abs(now - handoff.ts) > ANTI_REPLAY_WINDOW_MS
      ) {
        return;
      }
      const nextPub = handoff.newOwnerPublicKeyHex.toLowerCase();
      if (!verifyPeerIdMatchesPublicKey(handoff.newOwnerPeerId, nextPub)) return;
      const canonical = buildRoomOwnerHandoffCanonical({
        roomId: handoff.roomId,
        roomSessionId: handoff.roomSessionId,
        previousOwnerPeerId: handoff.previousOwnerPeerId,
        newOwnerPeerId: handoff.newOwnerPeerId,
        newOwnerPublicKeyHex: nextPub,
        newOwnerName: handoff.newOwnerName,
        ownerEpoch: handoff.ownerEpoch,
        ts: handoff.ts,
      });
      const sigOk = await verifyRoomAuthPayload(
        expectedOwnerPub,
        expectedOwnerPid,
        canonical,
        handoff.signatureHex
      );
      if (!sigOk || isStale()) return;
      this.activeRoomMeta = {
        ...this.activeRoomMeta,
        ownerPeerId: handoff.newOwnerPeerId,
        ownerPublicKeyHex: nextPub,
        ownerName: handoff.newOwnerName,
        ts: handoff.ts,
      };
      this.cachedKnockEnvelope = null;
      this.opts.onOwnerChanged?.(this.activeRoomMeta);
      void this.sendJoinRequest(true);
      return;
    }

    if (env.kind === 'join-decision') {
      const dec = env.decision;
      if (!dec || typeof dec !== 'object') return;
      if (
        typeof dec.requestId !== 'string' ||
        typeof dec.roomId !== 'string' ||
        typeof dec.roomSessionId !== 'string' ||
        typeof dec.ownerPeerId !== 'string' ||
        typeof dec.ownerPublicKeyHex !== 'string' ||
        typeof dec.targetPeerId !== 'string' ||
        typeof dec.approved !== 'boolean' ||
        typeof dec.signatureHex !== 'string' ||
        typeof dec.ts !== 'number' ||
        !Number.isFinite(dec.ts)
      ) {
        return;
      }
      if (env.from !== expectedOwnerPid) return;
      if (
        dec.ownerPeerId !== expectedOwnerPid ||
        dec.ownerPublicKeyHex.toLowerCase() !== expectedOwnerPub ||
        dec.targetPeerId !== this.opts.localPeerId ||
        dec.requestId !== this.requestId ||
        dec.roomId !== this.activeRoomMeta.roomId ||
        dec.roomSessionId !== this.activeRoomMeta.roomSessionId
      ) {
        return;
      }
      if (Math.abs(now - dec.ts) > ANTI_REPLAY_WINDOW_MS) return;

      const canonical = buildRoomJoinDecisionCanonical({
        requestId: dec.requestId,
        roomId: dec.roomId,
        roomSessionId: dec.roomSessionId,
        ownerPeerId: dec.ownerPeerId,
        ownerPublicKeyHex: dec.ownerPublicKeyHex.toLowerCase(),
        targetPeerId: dec.targetPeerId,
        approved: dec.approved,
        sealedKeyB64: dec.sealedKeyB64 ?? null,
        reason: dec.reason ?? null,
        ts: dec.ts,
      });
      const sigOk = await verifyRoomAuthPayload(
        expectedOwnerPub,
        expectedOwnerPid,
        canonical,
        dec.signatureHex
      );
      if (!sigOk || isStale()) return;

      if (dec.approved) {
        if (typeof dec.sealedKeyB64 !== 'string' || dec.sealedKeyB64.length === 0) return;
        const ecdh = await this.ecdhPromise;
        const unsealed = await unsealRoomAdmissionSecret(
          ecdh.privateKey,
          dec.sealedKeyB64,
          this.requestId,
          this.activeRoomMeta.roomSessionId
        );
        if (!unsealed || isStale()) return;

        const grantOk = await verifyRoomAdmissionGrant(unsealed.grant, {
          roomId: this.activeRoomMeta.roomId,
          roomSessionId: this.activeRoomMeta.roomSessionId,
          ownerPeerId: expectedOwnerPid,
          ownerPublicKeyHex: expectedOwnerPub,
          peerId: this.opts.localPeerId,
          nowMs: now,
        });
        if (!grantOk || isStale()) return;

        this.settled = true;
        this.stopHeartbeat();
        this.opts.onApproved({
          roomSessionKeyHex: unsealed.roomSessionKeyHex,
          grant: unsealed.grant,
          roomMeta: this.activeRoomMeta,
        });
      } else {
        this.settled = true;
        this.stopHeartbeat();
        this.opts.onRejected(typeof dec.reason === 'string' && dec.reason.trim() ? dec.reason.trim() : null);
      }
      return;
    }

    if (env.kind === 'room-closed') {
      const closed = env.closed;
      if (!closed || typeof closed !== 'object') return;
      if (
        typeof closed.roomId !== 'string' ||
        typeof closed.roomSessionId !== 'string' ||
        typeof closed.ownerPeerId !== 'string' ||
        typeof closed.ownerPublicKeyHex !== 'string' ||
        typeof closed.signatureHex !== 'string' ||
        typeof closed.ts !== 'number' ||
        !Number.isFinite(closed.ts)
      ) {
        return;
      }
      if (env.from !== expectedOwnerPid) return;
      if (
        closed.ownerPeerId !== expectedOwnerPid ||
        closed.ownerPublicKeyHex.toLowerCase() !== expectedOwnerPub ||
        closed.roomId !== this.activeRoomMeta.roomId ||
        closed.roomSessionId !== this.activeRoomMeta.roomSessionId
      ) {
        return;
      }
      if (Math.abs(now - closed.ts) > ANTI_REPLAY_WINDOW_MS) return;

      const canonical = buildRoomClosedCanonical({
        roomId: closed.roomId,
        roomSessionId: closed.roomSessionId,
        ownerPeerId: closed.ownerPeerId,
        ownerPublicKeyHex: closed.ownerPublicKeyHex.toLowerCase(),
        ts: closed.ts,
      });
      const sigOk = await verifyRoomAuthPayload(
        expectedOwnerPub,
        expectedOwnerPid,
        canonical,
        closed.signatureHex
      );
      if (!sigOk || isStale()) return;

      this.settled = true;
      this.stopHeartbeat();
      this.opts.onRoomClosed();
    }
  }

  async waitUntilReady(timeoutMs = 4000): Promise<boolean> {
    try {
      await this.ecdhPromise;
    } catch {
      return false;
    }
    return this.bus.waitUntilReady(timeoutMs);
  }

  async cancel(): Promise<void> {
    if (this.destroyed) return;
    this.settled = true;
    this.destroyed = true;
    this.stopHeartbeat();
    await this.bus.destroy(async () => {
      const ts = Date.now();
      const canonical = buildRoomJoinCancelCanonical({
        requestId: this.requestId,
        roomId: this.activeRoomMeta.roomId,
        roomSessionId: this.activeRoomMeta.roomSessionId,
        peerId: this.opts.localPeerId,
        publicKeyHex: this.normalizedPubHex,
        ts,
      });
      const signatureHex = (await this.opts.signRoomAuthPayload(canonical)).toLowerCase();
      return {
        mid: randomId(),
        from: this.opts.localPeerId,
        to: this.activeRoomMeta.ownerPeerId,
        kind: 'join-cancel',
        ts,
        communityId: this.activeRoomMeta.roomId,
        cancel: {
          requestId: this.requestId,
          roomId: this.activeRoomMeta.roomId,
          roomSessionId: this.activeRoomMeta.roomSessionId,
          peerId: this.opts.localPeerId,
          publicKeyHex: this.normalizedPubHex,
          ts,
          signatureHex,
        },
      };
    });
  }

  reconnectNow(opts?: { forceReset?: boolean }): void {
    if (this.destroyed || this.settled) return;
    this.bus.reconnectNow(() => {
      void this.sendJoinRequest(true);
    }, opts);
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.settled = true;
    this.destroyed = true;
    this.stopHeartbeat();
    await this.bus.destroy();
  }
}

// ---------------------------------------------------------------------------
// probeRendezvousRoom (Verifies Signed Owner RoomProbeMetadata + Legacy Compat)
// ---------------------------------------------------------------------------
/**
 * Probes whether an active created room exists for `password` across the
 * redundant E2E-encrypted public brokers WITHOUT joining or creating a room.
 * - For approval-gated rooms (`probe-ack` with `roomMeta`), verifies the owner's
 *   Ed25519 signature and discards forged packets.
 * - Preserves backward compatibility with legacy rooms without `roomMeta`.
 */
export async function probeRendezvousRoom(
  password: string,
  localPeerId: string,
  opts: {
    timeoutMs?: number;
    brokers?: readonly string[];
    localTransport?: LocalRendezvousTransport;
    offlineLanTimeoutMs?: number;
  } = {}
): Promise<ProbeRoomResult> {
  const emptyResult: ProbeRoomResult = {
    found: false,
    roomName: null,
    hostPeerId: null,
    requiresApproval: false,
    roomMeta: null,
  };

  if (
    !password.trim() ||
    !globalThis.crypto?.subtle ||
    (!opts.localTransport && typeof WebSocket === 'undefined')
  ) {
    return emptyResult;
  }

  let derived: DerivedChannelCrypto;
  try {
    derived = await deriveRoomCrypto(password);
  } catch {
    return emptyResult;
  }

  const isBrowserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const urls =
    typeof WebSocket === 'undefined' || isBrowserOffline
      ? []
      : getRankedBrokers(opts.brokers ?? DEFAULT_RENDEZVOUS_BROKERS);
  const timeoutMs = Math.max(300, opts.timeoutMs ?? 3800);
  const offlineLanTimeoutMs = Math.max(
    180,
    Math.min(timeoutMs, opts.offlineLanTimeoutMs ?? 700)
  );

  if (urls.length === 0 && !opts.localTransport) {
    return emptyResult;
  }

  return new Promise<ProbeRoomResult>((resolve) => {
    let settled = false;
    let packetId = 1;
    const startedAt = Date.now();
    const sockets: WebSocket[] = [];
    const subscribedSockets = new Set<WebSocket>();
    const closedSockets = new Set<WebSocket>();
    const rxBufs = new Map<WebSocket, Uint8Array>();
    const socketMeta = new Map<WebSocket, { url: string; startedAt: number }>();
    const deadline = startedAt + timeoutMs;
    let legacyFallback: ProbeRoomResult | null = null;
    let legacyGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setInterval> | null = null;
    let localRetryTimer: ReturnType<typeof setInterval> | null = null;
    let offlineLanTimer: ReturnType<typeof setTimeout> | null = null;
    let localUnsub: (() => void) | null = null;

    const finish = (result: ProbeRoomResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (legacyGraceTimer) {
        clearTimeout(legacyGraceTimer);
        legacyGraceTimer = null;
      }
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      if (localRetryTimer) {
        clearInterval(localRetryTimer);
        localRetryTimer = null;
      }
      if (offlineLanTimer) {
        clearTimeout(offlineLanTimer);
        offlineLanTimer = null;
      }
      if (localUnsub) {
        try {
          localUnsub();
        } catch {
          // ignore
        }
        localUnsub = null;
      }
      subscribedSockets.clear();
      for (const ws of sockets) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (ws.readyState === WebSocket.OPEN) ws.send(MQTT_DISCONNECT);
          ws.close();
        } catch {
          // ignore
        }
      }
      sockets.length = 0;
      rxBufs.clear();
      socketMeta.clear();
      resolve(result);
    };

    const scheduleOfflineLanFinish = (): void => {
      if (settled || offlineLanTimer) return;
      const remaining = Math.max(0, startedAt + offlineLanTimeoutMs - Date.now());
      offlineLanTimer = setTimeout(() => {
        offlineLanTimer = null;
        if (!settled) {
          finish(legacyFallback ?? emptyResult);
        }
      }, remaining);
    };

    const markSocketClosed = (ws: WebSocket): void => {
      const firstClose = !closedSockets.has(ws);
      const wasSubscribed = subscribedSockets.delete(ws);
      closedSockets.add(ws);
      if (firstClose && !wasSubscribed && !settled) {
        const meta = socketMeta.get(ws);
        if (meta) recordBrokerFailure(meta.url);
      }
      // When ALL external WAN brokers failed/closed (e.g. Wi-Fi LAN router with no internet),
      // stop waiting for WAN timeout and complete right after the crisp LAN probe window.
      if (urls.length > 0 && closedSockets.size >= urls.length) {
        scheduleOfflineLanFinish();
      }
    };

    const timer = setTimeout(() => {
      finish(legacyFallback ?? emptyResult);
    }, timeoutMs);

    const handlePayload = async (raw: Uint8Array): Promise<void> => {
      if (settled) return;
      const env = await decryptEnvelope(derived.key, raw);
      if (!env || settled) return;
      if (env.from === localPeerId) return;
      if (env.to && env.to !== localPeerId) return;
      // Anti-replay timestamp window (±120s) to reject stale retained or missing-ts MQTT packets (BUG-14)
      const now = Date.now();
      if (
        typeof env.ts !== 'number' ||
        !Number.isFinite(env.ts) ||
        Math.abs(now - env.ts) > ANTI_REPLAY_WINDOW_MS
      ) {
        return;
      }

      if (env.kind === 'probe-ack' && env.roomMeta) {
        const meta = env.roomMeta;
        if (
          typeof meta !== 'object' ||
          typeof meta.roomId !== 'string' ||
          typeof meta.roomName !== 'string' ||
          typeof meta.roomSessionId !== 'string' ||
          typeof meta.ownerPeerId !== 'string' ||
          typeof meta.ownerPublicKeyHex !== 'string' ||
          typeof meta.ownerName !== 'string' ||
          typeof meta.requiresApproval !== 'boolean' ||
          typeof meta.signatureHex !== 'string' ||
          typeof meta.ts !== 'number' ||
          !Number.isFinite(meta.ts)
        ) {
          return;
        }
        if (meta.ownerPeerId !== env.from) return;
        if (Math.abs(now - meta.ts) > ANTI_REPLAY_WINDOW_MS) return;

        const canonical = buildRoomProbeAckCanonical({
          roomId: meta.roomId,
          roomName: meta.roomName,
          roomSessionId: meta.roomSessionId,
          ownerPeerId: meta.ownerPeerId,
          ownerPublicKeyHex: meta.ownerPublicKeyHex.toLowerCase(),
          ownerName: meta.ownerName,
          requiresApproval: meta.requiresApproval,
          ts: meta.ts,
        });
        const sigOk = await verifyRoomAuthPayload(
          meta.ownerPublicKeyHex,
          meta.ownerPeerId,
          canonical,
          meta.signatureHex
        );
        // Discard forged probe-ack silently and continue listening for legitimate owner
        if (!sigOk || settled) return;

        const verifiedMeta: RoomProbeMetadata = {
          roomId: meta.roomId,
          roomName: meta.roomName,
          roomSessionId: meta.roomSessionId,
          ownerPeerId: meta.ownerPeerId,
          ownerPublicKeyHex: meta.ownerPublicKeyHex.toLowerCase(),
          ownerName: meta.ownerName,
          requiresApproval: meta.requiresApproval,
          ts: meta.ts,
          signatureHex: meta.signatureHex.toLowerCase(),
        };
        finish({
          found: true,
          roomName: verifiedMeta.roomName.trim() || null,
          hostPeerId: verifiedMeta.ownerPeerId,
          requiresApproval: verifiedMeta.requiresApproval,
          roomMeta: verifiedMeta,
        });
        return;
      }

      if (
        env.kind === 'probe-ack' ||
        env.kind === 'hello' ||
        env.kind === 'presence'
      ) {
        // Record unsigned/legacy response without aborting immediately so a legitimate
        // Owner's Ed25519-signed `probe-ack` (with `roomMeta`) ALWAYS wins over any
        // legacy or non-owner packet arriving first on the password topic.
        if (!legacyFallback) {
          legacyFallback = {
            found: true,
            roomName:
              typeof env.roomName === 'string' && env.roomName.trim() ? env.roomName.trim() : null,
            hostPeerId: env.from,
            requiresApproval: false,
            roomMeta: null,
          };
          const remaining = Math.max(0, deadline - Date.now());
          const maxGrace = timeoutMs <= 1600 ? 250 : 1200;
          const graceMs = Math.min(maxGrace, remaining);
          legacyGraceTimer = setTimeout(() => {
            if (!settled && legacyFallback) {
              finish(legacyFallback);
            }
          }, graceMs);
        }
      }
    };

    const sendProbe = async (ws: WebSocket): Promise<void> => {
      if (settled || ws.readyState !== WebSocket.OPEN) return;
      try {
        const encrypted = await encryptEnvelope(derived.key, {
          protoVer: PROTOCOL_VERSION,
          mid: randomId(),
          from: localPeerId,
          kind: 'probe',
          ts: Date.now(),
        });
        if (!settled && ws.readyState === WebSocket.OPEN) {
          ws.send(buildMqttPublish(derived.topicField, encrypted));
        }
      } catch {
        // ignore
      }
    };

    const sendLocalProbe = async (): Promise<void> => {
      if (settled || !opts.localTransport) return;
      try {
        const encrypted = await encryptEnvelope(derived.key, {
          protoVer: PROTOCOL_VERSION,
          mid: randomId(),
          from: localPeerId,
          kind: 'probe',
          ts: Date.now(),
        });
        if (!settled) {
          await opts.localTransport.publish(derived.topic, encrypted);
        }
      } catch {
        // ignore transient LAN probe failure
      }
    };

    // Primary LAN-first probe: starts immediately at t=0ms with zero external broker dependency!
    if (opts.localTransport) {
      try {
        localUnsub = opts.localTransport.subscribe(derived.topic, (raw) => {
          void handlePayload(raw);
        });
        void sendLocalProbe();
        localRetryTimer = setInterval(() => {
          if (!settled) void sendLocalProbe();
        }, 220);
      } catch {
        // ignore local transport subscribe error
      }
    }

    if (urls.length === 0) {
      // Pure offline LAN mode (or brokers=[]): finish right after the crisp LAN probe window
      scheduleOfflineLanFinish();
      return;
    }

    // Periodically re-send probe on subscribed brokers (encrypt once per tick instead of N times)
    const retryIntervalMs = timeoutMs <= 1600 ? 400 : 1000;
    retryTimer = setInterval(() => {
      if (settled || subscribedSockets.size === 0) return;
      void (async () => {
        try {
          const encrypted = await encryptEnvelope(derived.key, {
            protoVer: PROTOCOL_VERSION,
            mid: randomId(),
            from: localPeerId,
            kind: 'probe',
            ts: Date.now(),
          });
          if (settled) return;
          const frame = buildMqttPublish(derived.topicField, encrypted);
          for (const ws of subscribedSockets) {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(frame);
              } catch {
                // ignore
              }
            }
          }
        } catch {
          // ignore
        }
      })();
    }, retryIntervalMs);

    const closeProbeSocket = (ws: WebSocket): void => {
      rxBufs.delete(ws);
      subscribedSockets.delete(ws);
      try {
        ws.close();
      } catch {
        // ignore
      }
    };

    const onBytes = (ws: WebSocket, incoming: Uint8Array): void => {
      if (settled || incoming.length === 0) return;
      const prev = rxBufs.get(ws) ?? EMPTY_U8;
      if (prev.length + incoming.length > MAX_PAYLOAD_BYTES * 2) {
        closeProbeSocket(ws);
        return;
      }
      const buf = prev.length === 0 ? incoming : concatBytes([prev, incoming]);
      let offset = 0;
      while (offset + 2 <= buf.length && !settled) {
        const byte0 = buf[offset]!;
        const packetType = byte0 >> 4;
        let multiplier = 1;
        let remLen = 0;
        let lenBytes = 0;
        let complete = false;
        while (offset + 1 + lenBytes < buf.length && lenBytes < 4) {
          const b = buf[offset + 1 + lenBytes]!;
          remLen += (b & 0x7f) * multiplier;
          lenBytes += 1;
          if ((b & 0x80) === 0) {
            complete = true;
            break;
          }
          multiplier *= 128;
        }
        if (!complete) {
          if (lenBytes >= 4) {
            closeProbeSocket(ws);
            return;
          }
          break;
        }
        const totalLen = 1 + lenBytes + remLen;
        if (offset + totalLen > buf.length) break;
        const bodyStart = offset + 1 + lenBytes;
        const bodyEnd = offset + totalLen;
        offset = bodyEnd;

        if (packetType === 2) {
          // CONNACK
          if ((buf[bodyStart + 1] ?? 1) === 0) {
            const pid = packetId++;
            try {
              ws.send(buildMqttSubscribe(pid, derived.topicField));
            } catch {
              // ignore
            }
          } else {
            closeProbeSocket(ws);
            return;
          }
        } else if (packetType === 9) {
          // SUBACK -> validate granted QoS (reject 0x80 failure / malformed SUBACK)
          if (bodyEnd - bodyStart !== 3 || buf[bodyStart + 2] !== 0) {
            closeProbeSocket(ws);
            return;
          }
          if (!subscribedSockets.has(ws)) {
            const meta = socketMeta.get(ws);
            if (meta) {
              recordBrokerSuccess(meta.url, Math.max(1, Date.now() - meta.startedAt));
            }
          }
          subscribedSockets.add(ws);
          void sendProbe(ws);
        } else if (packetType === 3) {
          // PUBLISH
          const qos = (byte0 >> 1) & 0x03;
          if (bodyStart + 2 > bodyEnd) continue;
          const tLen = (buf[bodyStart]! << 8) | buf[bodyStart + 1]!;
          const pStart = bodyStart + 2 + tLen + (qos > 0 ? 2 : 0);
          if (pStart >= bodyEnd) continue;
          void handlePayload(buf.subarray(pStart, bodyEnd));
        }
      }
      if (!settled) {
        rxBufs.set(ws, offset >= buf.length ? EMPTY_U8 : buf.slice(offset));
      }
    };

    for (const url of urls) {
      const dialStartedAt = Date.now();
      try {
        const ws = new WebSocket(url, 'mqtt');
        ws.binaryType = 'arraybuffer';
        sockets.push(ws);
        socketMeta.set(ws, { url, startedAt: dialStartedAt });
        ws.onopen = () => {
          if (settled) {
            try {
              ws.close();
            } catch {
              // ignore
            }
            return;
          }
          try {
            ws.send(buildMqttConnect(`rdp_${randomId().slice(0, 12)}`));
          } catch {
            // ignore
          }
        };
        ws.onmessage = (ev: MessageEvent) => {
          if (settled) return;
          if (ev.data instanceof ArrayBuffer) {
            onBytes(ws, new Uint8Array(ev.data));
          } else if (ev.data instanceof Blob) {
            void ev.data
              .arrayBuffer()
              .then((ab) => {
                if (!settled) onBytes(ws, new Uint8Array(ab));
              })
              .catch(() => {});
          }
        };
        ws.onerror = () => {
          markSocketClosed(ws);
        };
        ws.onclose = () => {
          markSocketClosed(ws);
        };
      } catch {
        recordBrokerFailure(url);
        // Treat synchronous WebSocket constructor throw as a closed/failed broker
        closedSockets.add({} as WebSocket);
        if (urls.length > 0 && closedSockets.size >= urls.length) {
          scheduleOfflineLanFinish();
        }
      }
    }
  });
}
