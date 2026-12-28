// RiDisc Protocol v1 — Frozen Boundary Types & Constants
// Strictly synchronized with docs/CONTRACTS.md and crates/core/src/protocol.rs

export const PROTOCOL_VERSION = 1 as const;

export const MAX_NAME_LENGTH = 16;
export const MAX_AVATAR_URL_LENGTH = 60_000;
export const MAX_MESSAGE_TEXT_LENGTH = 4_000;
export const MAX_MESSAGE_IMAGE_LENGTH = 140_000;
export const MAX_MESSAGE_AUDIO_LENGTH = 900_000;
export const MAX_AUDIO_DURATION_SECS = 3_600;
export const MAX_AUDIO_PEAKS = 256;
export const MAX_FILE_SIZE_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const MAX_FILE_ID_LENGTH = 96;
export const MAX_FILE_NAME_LENGTH = 256;
export const MAX_FILE_MIME_LENGTH = 128;
export const MAX_CHANNEL_ID_LENGTH = 64;
export const MAX_DM_CHANNEL_ID_LENGTH = 160;
export const MAX_REACTIONS_PER_MESSAGE = 32;
export const MAX_REACTION_PEERS_PER_EMOJI = 512;
export const MAX_REACTION_EMOJI_BYTES = 32;
export const MAX_CHANNEL_NAME_LENGTH = 32;
export const MAX_COMMUNITY_NAME_LENGTH = 48;
export const MAX_COMMUNITY_DESC_LENGTH = 280;
export const MAX_INVITE_ADDRS = 16;
export const MAX_MULTIADDR_LENGTH = 256;
export const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const DEFAULT_TEXT_CHANNEL_ID = 'geral';
export const DEFAULT_VOICE_CHANNEL_ID = 'voz-principal';

export const INVITE_URI_PREFIX = 'ridisc://invite/';
export const DOMAIN_INVITE_V1 = 'ridisc:invite:v1\n';
export const DOMAIN_EVENT_V1 = 'ridisc:event:v1\n';
export const DOMAIN_PRESENCE_V1 = 'ridisc:presence:v1\n';
export const DOMAIN_IDENTITY_BACKUP_V1 = 'ridisc:identity-backup:v1';
export const DOMAIN_ROOM_AUTH_V1 = 'ridisc:room-auth:v1:';
export const DOMAIN_ROOM_SEAL_V1 = 'ridisc:room-seal:v1:';
export const MAX_ROOM_AUTH_PAYLOAD_LENGTH = 16_384;

export const TAURI_EVENTS = {
  PEER_UPDATED: 'ridisc://peer-updated',
  PEER_OFFLINE: 'ridisc://peer-offline',
  MESSAGE: 'ridisc://message',
  MESSAGE_DELETED: 'ridisc://message-deleted',
  MESSAGE_REACTION: 'ridisc://message-reaction',
  TYPING: 'ridisc://typing',
  RTC_SIGNAL: 'ridisc://rtc-signal',
  RENDEZVOUS_PACKET: 'ridisc://rendezvous-packet',
  FRIEND_UPDATED: 'ridisc://friend-updated',
  COMMUNITY_UPDATED: 'ridisc://community-updated',
  NETWORK_STATUS: 'ridisc://network-status',
  TRAY_ACTION: 'ridisc://tray-action',
  GLOBAL_HOTKEY: 'ridisc://global-hotkey',
  GAME_MODE: 'ridisc://game-mode',
  SYSTEM_RESUMED: 'ridisc://system-resumed',
} as const;

// ---------------------------------------------------------------------------
// 3.1 Identity & Profile
// ---------------------------------------------------------------------------
export interface LocalProfile {
  peerId: string;
  publicKeyHex: string; // 64 hex chars (Ed25519 32 bytes)
  name: string;         // 1..16 chars
  color: string;        // #rrggbb
  avatar: string | null; // data:image/(webp|jpeg|png);base64,... <= 60KB
  updatedAt: number;
}

export interface LocalIdentityInfo {
  peerId: string;
  publicKeyHex: string;
  profile: LocalProfile;
  listenAddrs: string[];
  dpapiProtected: boolean;
}

// ---------------------------------------------------------------------------
// 3.2 Friends & Blocking
// ---------------------------------------------------------------------------
export type FriendStatus = 'pending_in' | 'pending_out' | 'accepted' | 'blocked';

export interface FriendRecord {
  peerId: string;
  publicKeyHex: string;
  handle?: string;
  name: string;
  note?: string;
  bio?: string;
  color: string;
  avatar: string | null;
  status: FriendStatus;
  verified?: boolean;
  knownAddrs: string[];
  online: boolean;
  lastSeen: number;
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// 3.3 Communities, Channels, Roles & Presence
// ---------------------------------------------------------------------------
export type MemberRole = 'owner' | 'admin' | 'moderator' | 'member';
export type ChannelKind = 'text' | 'voice';
export type ConnectionType = 'direct' | 'relayed' | 'lan' | 'unknown';
export type ModerationAction = 'kick' | 'ban' | 'unban' | 'mute' | 'unmute';

export interface ChannelRecord {
  id: string;
  communityId: string;
  name: string;
  kind: ChannelKind;
  createdAt: number;
}

export interface CommunityMemberRecord {
  peerId: string;
  publicKeyHex: string;
  name: string;
  role: MemberRole;
  mutedUntil: number | null;
  banned: boolean;
  updatedAt: number;
}

export interface CommunitySummary {
  id: string;
  name: string;
  description: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  myRole: MemberRole;
  isPasswordRoom: boolean;
  channels: ChannelRecord[];
  members?: CommunityMemberRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface ModerationActionRecord {
  id: string;
  communityId: string;
  actorPeerId: string;
  targetPeerId: string;
  action: ModerationAction;
  reason: string;
  expiresAt: number | null;
  ts: number;
  signatureHex: string;
}

export interface PeerPresence {
  peerId: string;
  publicKeyHex?: string;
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
  online: boolean;
  connectionType: ConnectionType;
  rttMs: number | null;
  stateSeq: number;
  lastSeen: number;
  protoVer?: number;
}

export interface SignablePresencePayload {
  version: 1;
  peerId: string;
  publicKeyHex: string;
  name: string;
  color: string;
  avatar: string | null;
  communityId: string | null;
  voiceChannel: string | null;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  micAvailable: boolean;
  stateSeq: number;
  ts: number;
}

// ---------------------------------------------------------------------------
// 3.4 Messages, Audio, Files & Invites
// ---------------------------------------------------------------------------
export interface ChatAudioPayload {
  dataUrl: string;
  duration: number;
  peaks: number[];
}

export interface ChatFileMeta {
  id: string;
  name: string;
  size: number;
  mime: string;
  ownerPeerId: string;
}

export interface ChatReplyRef {
  id: string;
  name: string;
  text: string;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  communityId: string | null;
  peerId: string;
  toPeerId: string | null;
  name: string;
  color: string;
  avatar: string | null;
  text: string;
  image: string | null;
  audio: ChatAudioPayload | null;
  file: ChatFileMeta | null;
  replyTo: ChatReplyRef | null;
  reactions: Record<string, string[]>;
  ts: number;
  updatedAt?: number;
  deleted?: boolean;
  signatureHex?: string;
  verified?: boolean;
  pendingSync?: boolean;
}

export interface InviteSignablePayload {
  version: 1;
  issuerPeerId: string;
  issuerPublicKeyHex: string;
  issuerName: string;
  addrs: string[];
  communityId: string | null;
  communityName: string | null;
  issuedAt: number;
  expiresAt: number;
}

export interface SignedInvite extends InviteSignablePayload {
  inviteCode: string; // ridisc://invite/<base64url>
  signatureHex: string;
}

// ---------------------------------------------------------------------------
// Signed Event Log Envelope (CRDT & Verifiable Operations)
// ---------------------------------------------------------------------------
export type EventKind =
  | 'chat_message'
  | 'chat_delete'
  | 'chat_reaction'
  | 'profile_update'
  | 'community_create'
  | 'community_update'
  | 'channel_create'
  | 'role_set'
  | 'member_moderate'
  | 'friend_request'
  | 'friend_response';

export interface SignedEventBody<T = unknown> {
  version: 1;
  eventId: string;
  kind: EventKind;
  communityId: string | null;
  channelId: string | null;
  authorPeerId: string;
  authorPublicKeyHex: string;
  ts: number;
  payload: T;
}

export interface SignedEvent<T = unknown> extends SignedEventBody<T> {
  signatureHex: string;
}

export interface ChatMessageEventPayload {
  id: string;
  toPeerId: string | null;
  name: string;
  color: string;
  avatar: string | null;
  text: string;
  image: string | null;
  audio: ChatAudioPayload | null;
  file: ChatFileMeta | null;
  replyTo: ChatReplyRef | null;
}

// ---------------------------------------------------------------------------
// Encrypted Identity Export/Import (PBKDF2-HMAC-SHA256 + AES-256-GCM)
// ---------------------------------------------------------------------------
export interface IdentityBackupPlaintext {
  version: 1;
  secretKeyHex: string; // 64 hex chars (32-byte Ed25519 seed)
  publicKeyHex: string; // 64 hex chars
  peerId: string;
  profile: LocalProfile;
}

export interface EncryptedIdentityBackup {
  version: 1;
  kdf: 'PBKDF2-HMAC-SHA256';
  iterations: number;
  cipher: 'AES-256-GCM';
  saltHex: string;       // 32 hex chars (16 bytes)
  nonceHex: string;      // 24 hex chars (12 bytes)
  ciphertextHex: string; // ciphertext + 16-byte GCM tag
  peerId: string;
  publicKeyHex: string;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// 3.5 Diagnostics, Voluntary Relay & Desktop Behavior
// ---------------------------------------------------------------------------
export interface RelayConfig {
  enabled: boolean;          // Active by default with optimal NAT traversal limits
  maxCircuits: number;       // Default: 16
  maxBandwidthKbps: number;  // Default: 4096
}

export const DEFAULT_RELAY_CONFIG: RelayConfig = {
  enabled: true,
  maxCircuits: 16,
  maxBandwidthKbps: 4096,
};

export interface AppBehaviorConfig {
  minimizeToTray: boolean;
  autostart: boolean;
  performanceMode: boolean;
}

export const DEFAULT_APP_BEHAVIOR: AppBehaviorConfig = {
  minimizeToTray: true,
  autostart: false,
  performanceMode: false,
};

export type PeerTransport = 'quic' | 'tcp' | 'relayed' | 'webrtc' | 'unknown';
export type NatStatus = 'public' | 'private' | 'unknown';

export interface PeerConnectionDiagnostic {
  peerId: string;
  name: string;
  transport: PeerTransport;
  direct: boolean;
  rttMs: number | null;
  addrs: string[];
}

export interface DiagnosticsSnapshot {
  platform: 'desktop' | 'web';
  localPeerId: string;
  listenAddrs: string[];
  externalAddrs: string[];
  natStatus: NatStatus;
  mdnsActive: boolean;
  dhtPeersCount: number;
  connectedPeersCount: number;
  directConnections: number;
  relayedConnections: number;
  relayOptIn: RelayConfig;
  alternateRoutesAvailable: boolean;
  processRamMb: number | null;
  processCpuPct: number | null;
  uptimeSecs: number;
  peers: PeerConnectionDiagnostic[];
  recentErrors: string[];
}

// ---------------------------------------------------------------------------
// Push Event Payloads (Tauri IPC <-> PlatformBridge)
// ---------------------------------------------------------------------------
export interface PeerOfflineEvent {
  peerId: string;
  lastSeen: number;
}

export interface MessageDeletedEvent {
  id: string;
  channelId: string;
  communityId: string | null;
  toPeerId: string | null;
  deletedBy: string;
  ts: number;
}

export interface MessageReactionEvent {
  id: string;
  channelId: string;
  communityId: string | null;
  toPeerId: string | null;
  emoji: string;
  peerId: string;
  reactions: Record<string, string[]>;
  ts: number;
}

export interface TypingEvent {
  peerId: string;
  name: string;
  channelId: string;
  communityId: string | null;
  toPeerId: string | null;
  typing: boolean;
  ts: number;
}

export interface RtcSignalPayload {
  type: string;
  protoVer?: number;
  description?: {
    type: string;
    sdp?: string;
  } | null;
  candidate?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface RtcSignalEvent {
  fromPeerId: string;
  communityId: string | null;
  data: RtcSignalPayload;
  ts: number;
}

export interface RendezvousPacketEvent {
  fromPeerId: string;
  topic: string;
  payloadB64: string;
}

export interface NetworkStatusEvent {
  status: 'online' | 'reconnecting' | 'offline' | 'network-changed';
  connectedPeers: number;
  natStatus: NatStatus;
  listenAddrs: string[];
  ts: number;
}

export type TrayActionKind =
  | 'toggle_mute'
  | 'toggle_deafen'
  | 'show_window'
  | 'hide_window'
  | 'reconnect';

export interface TrayActionEvent {
  action: TrayActionKind;
}

export interface GlobalHotkeyEvent {
  hotkey: string;
}

export interface GameModeEvent {
  active: boolean;
}

export interface SystemResumedEvent {
  ts: number;
}

// ---------------------------------------------------------------------------
// 3.9 Room Entry Approval & Cryptographic Admission Gate (v2.1.0)
// ---------------------------------------------------------------------------
export interface RoomAdmissionGrant {
  version: 1;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  peerId: string;
  peerPublicKeyHex: string;
  issuedAt: number;
  expiresAt: number;
  signatureHex: string;
}

export interface RoomProbeMetadata {
  roomId: string;
  roomName: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  ownerName: string;
  requiresApproval: boolean;
  ts: number;
  signatureHex: string;
}

export interface RoomKnockRequest {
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
  receivedAt: number;
  lastSeenAt: number;
  signatureHex: string;
}

export interface SealedRoomAdmissionPayload {
  roomSessionKeyHex: string;
  grant: RoomAdmissionGrant;
}

// ---------------------------------------------------------------------------
// 3.10 Owner-Only Room Permissions, Moderation, Spotlight & Room Soundboard (v2.4)
// ---------------------------------------------------------------------------
export const MAX_ROOM_SOUNDBOARD_CLIPS = 24;
export const MAX_FORCED_MOD_PEERS = 128;

export type RoomSpotlightKind = 'screen' | 'camera';

export interface RoomSpotlightTarget {
  peerId: string;
  kind: RoomSpotlightKind;
}

export interface RoomPermissionsState {
  version: 1;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  allowMemberSoundboard: boolean;
  forcedMutedPeers: string[];
  forcedDeafenedPeers: string[];
  spotlight: RoomSpotlightTarget | null;
  seq: number;
  ts: number;
  signatureHex: string;
}

export type RoomModerationActionKind =
  | 'kick'
  | 'stop-screen'
  | 'stop-camera'
  | 'force-mute'
  | 'unmute'
  | 'force-deafen'
  | 'undeafen'
  | 'mute-all'
  | 'unmute-all';

export interface RoomModerationAction {
  version: 1;
  actionId: string;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  action: RoomModerationActionKind;
  targetPeerId: string | null;
  seq: number;
  ts: number;
  signatureHex: string;
}

export interface RoomSoundboardClipMeta {
  id: string;
  hash: string;
  name: string;
  emoji: string;
  mime: string;
  sizeBytes: number;
  durationMs: number;
  trimStartSec: number;
  trimEndSec: number;
  volume: number;
  peaks: number[];
  addedAt: number;
}

export interface RoomSoundboardManifest {
  version: 1;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  sounds: RoomSoundboardClipMeta[];
  seq: number;
  ts: number;
  signatureHex: string;
}

// ---------------------------------------------------------------------------
// 3.11 Owner-Controlled Synchronized Watch Party (v2.5)
// ---------------------------------------------------------------------------
export type WatchPartySourceKind = 'none' | 'local-file' | 'direct-url' | 'youtube';

export interface WatchPartyFileRef {
  id: string;
  name: string;
  size: number;
  mime: string;
  ownerPeerId: string;
}

export interface RoomWatchPartyState {
  version: 1;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  active: boolean;
  sourceKind: WatchPartySourceKind;
  title: string;
  url: string | null;
  youtubeId: string | null;
  fileMeta: WatchPartyFileRef | null;
  paused: boolean;
  currentTime: number;
  playbackRate: number;
  updatedAt: number;
  seq: number;
  signatureHex: string;
}

export interface RoomWatchPartyGrant {
  version: 1;
  grantId: string;
  roomId: string;
  roomSessionId: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  authorizedPeerId: string;
  authorizedPublicKeyHex: string;
  sourceKind: WatchPartySourceKind;
  title: string;
  url: string | null;
  youtubeId: string | null;
  fileId: string | null;
  seq: number;
  issuedAt: number;
  expiresAt: number;
  signatureHex: string;
}
