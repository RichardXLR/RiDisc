// Browser / Web Adapter — pure browser runtime, zero desktop-SDK imports!
// - IndexedDB v2 (`ridisc_p2p_v2`) with object stores: `kv`, `messages` (`by_channel_ts`, `by_community`), `communities`, `known_peers`
// - Automatic migration from v1 `kv` store + bounded LRU message cache (max 300 in RAM; never loads full history at boot)
// - Non-extractable AES-GCM-256 CryptoKey (`idb_wrapping_key`) protecting the Ed25519 seed in IndexedDB (zero secrets in localStorage)
// - Lazy-loaded `js-libp2p` (`await import('./web-libp2p.js')`) started on room join / multiaddr dial and stopped on room exit
// - Local multi-tab BroadcastChannel + optional HTTP signaling endpoint (disabled by default in static Cloudflare Pages builds)

import {
  DEFAULT_APP_BEHAVIOR,
  DEFAULT_RELAY_CONFIG,
  DEFAULT_TEXT_CHANNEL_ID,
  DEFAULT_VOICE_CHANNEL_ID,
  DOMAIN_ROOM_AUTH_V1,
  MAX_FILE_SIZE_BYTES,
  MAX_MESSAGE_AUDIO_LENGTH,
  MAX_MESSAGE_IMAGE_LENGTH,
  MAX_MESSAGE_TEXT_LENGTH,
  MAX_ROOM_AUTH_PAYLOAD_LENGTH,
  PROTOCOL_VERSION,
  bytesToHex,
  decryptIdentityBackup,
  derivePasswordRoom,
  encryptIdentityBackup,
  generateEd25519KeyPair,
  hexToBytes,
  isValidAvatarUrl,
  isValidColor,
  isValidImageDataUrl,
  isValidPublicKeyHex,
  isValidReactionEmoji,
  matchesMessageSearch,
  messageSearchTokens,
  sanitizeCommunityName,
  sanitizeDisplayName,
  signEd25519Bytes,
  signEventBody,
  utf8Encode,
  verifyPeerIdMatchesPublicKey,
  type AppBehaviorConfig,
  type ChatMessage,
  type ChatMessageEventPayload,
  type CommunitySummary,
  type DiagnosticsSnapshot,
  type LocalIdentityInfo,
  type LocalProfile,
  type PeerConnectionDiagnostic,
  type PeerPresence,
  type RelayConfig,
  type RtcSignalPayload,
} from '@ridisc/protocol';
import type {
  DeleteChatMessageInput,
  JoinPasswordRoomOptions,
  ListMessagesQuery,
  NativeNotificationInput,
  PlatformBridge,
  PlatformEventMap,
  PlatformEventName,
  SearchMessagesQuery,
  SendChatMessageInput,
  SendRtcSignalInput,
  SendTypingInput,
  ToggleReactionInput,
  Unsubscribe,
  UpdateProfileInput,
  UpdateVoiceStateInput,
} from './interfaces.js';
import type { WebLibp2pDirectMessage, WebLibp2pHandle } from './web-libp2p.js';
import { LocalIdbV2Store } from './web-idb.js';
import { MessageWrites } from './message-writes.js';

export { LocalIdbV2Store, type KnownPeerRecord, type QueryMessagesOptions } from './web-idb.js';

export interface WebBridgeOptions {
  /** Optional profile namespace for multi-tab isolation in tests */
  profileId?: string;
  /** Optional HTTP signaling endpoint (e.g. '/api/signal'); null disables HTTP fallback (default: null) */
  signalEndpoint?: string | null;
  /** BroadcastChannel name for zero-server local browser tab mesh */
  broadcastChannelName?: string;
  onTemporaryIdentity?: (message: string) => void;
}

interface HttpRoom {
  localId: string;
  remoteId: string;
  token: string;
  peerId: string;
  since: number;
  polling: boolean;
  refresh: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface StoredIdentity {
  seedHex: string;
  publicKeyHex: string;
  peerId: string;
  profile: LocalProfile;
}

interface EncryptedStoredIdentity {
  version: 2;
  encryptedSeed: {
    ivHex: string;
    ciphertextHex: string;
  };
  publicKeyHex: string;
  peerId: string;
  profile: LocalProfile;
}

interface BusEnvelope {
  fromPeerId: string;
  roomId?: string | null;
  toPeerId?: string | null;
  kind:
    | 'presence'
    | 'presence-req'
    | 'offline'
    | 'message'
    | 'message-deleted'
    | 'message-reaction'
    | 'typing'
    | 'rtc-signal'
    | 'friend-request'
    | 'friend-response'
    | 'community-sync';
  payload: unknown;
  ts: number;
}

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize?: number;
  };
}

const MAX_LRU_MESSAGES = 300;
const WRAPPING_KEY_NAME = 'idb_wrapping_key';
const BROWSER_MULTIADDR_RE =
  /(?:^|\/)(?:ws|wss|webrtc|webrtc-direct|p2p-circuit|webtransport)(?:\/|$)/i;

const DEFAULT_COLORS = [
  '#5865f2',
  '#23a55a',
  '#eb459e',
  '#f0b232',
  '#00a8fc',
  '#ed4245',
  '#9b59b6',
  '#1abc9c',
];

function randomId(prefix: string): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}_${Date.now().toString(36)}_${bytesToHex(bytes)}`;
}

function sampleWebMemoryMbLocal(): number | null {
  try {
    const perf = globalThis.performance as PerformanceWithMemory | undefined;
    const usedBytes = perf?.memory?.usedJSHeapSize;
    if (typeof usedBytes === 'number' && Number.isFinite(usedBytes) && usedBytes > 0) {
      return Math.round((usedBytes / 1_048_576) * 10) / 10;
    }
  } catch {
    // ignore restricted environment
  }
  return null;
}

const SAFE_AUDIO_DATA_URL_RE =
  /^data:audio\/[a-z0-9.+-]+(?:;\s*[a-z0-9.+-]+=(?:"[^"]*"|[a-z0-9.+,-]+))*;base64,[A-Za-z0-9+/=]+$/i;

function sanitizeIncomingAudio(raw: unknown): ChatMessage['audio'] {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (
    typeof a.dataUrl !== 'string' ||
    a.dataUrl.length > MAX_MESSAGE_AUDIO_LENGTH ||
    !SAFE_AUDIO_DATA_URL_RE.test(a.dataUrl)
  ) {
    return null;
  }
  const duration =
    typeof a.duration === 'number' && Number.isFinite(a.duration) && a.duration >= 0
      ? Math.min(3600, a.duration)
      : 0;
  const peaks = Array.isArray(a.peaks)
    ? a.peaks
        .slice(0, 256)
        .map((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0))
    : [];
  return { dataUrl: a.dataUrl, duration, peaks };
}

function sanitizeIncomingFile(raw: unknown, fallbackOwnerPeerId: string): ChatMessage['file'] {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Record<string, unknown>;
  if (typeof f.id !== 'string' || !f.id || f.id.length > 96) return null;
  if (typeof f.name !== 'string' || !f.name.trim() || f.name.length > 256) return null;
  if (typeof f.mime !== 'string' || f.mime.length > 128) return null;
  if (
    typeof f.size !== 'number' ||
    !Number.isFinite(f.size) ||
    f.size < 0 ||
    f.size > MAX_FILE_SIZE_BYTES
  ) {
    return null;
  }
  const ownerPeerId =
    typeof f.ownerPeerId === 'string' && f.ownerPeerId.length > 0 && f.ownerPeerId.length <= 128
      ? f.ownerPeerId
      : fallbackOwnerPeerId;
  return { id: f.id, name: f.name, size: f.size, mime: f.mime, ownerPeerId };
}

function sanitizeIncomingReactions(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  let keys = 0;
  for (const [emoji, peers] of Object.entries(raw as Record<string, unknown>)) {
    if (keys >= 32) break;
    if (!isValidReactionEmoji(emoji) || !Array.isArray(peers)) continue;
    const cleaned = peers
      .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length <= 128)
      .slice(0, 512);
    if (cleaned.length > 0) {
      out[emoji] = cleaned;
      keys += 1;
    }
  }
  return out;
}

function sanitizeIncomingChatMessage(raw: ChatMessage): ChatMessage {
  if (raw.deleted) return deletedMessage(raw, raw.updatedAt ?? raw.ts);
  return {
    ...raw,
    name: sanitizeDisplayName(raw.name),
    color: isValidColor(raw.color) ? raw.color : '#5865f2',
    avatar: isValidAvatarUrl(raw.avatar) ? raw.avatar : null,
    text: typeof raw.text === 'string' ? raw.text.slice(0, MAX_MESSAGE_TEXT_LENGTH) : '',
    image: isValidImageDataUrl(raw.image, MAX_MESSAGE_IMAGE_LENGTH) ? raw.image : null,
    audio: sanitizeIncomingAudio(raw.audio),
    file: sanitizeIncomingFile(raw.file, raw.peerId),
    reactions: sanitizeIncomingReactions(raw.reactions),
  };
}

function deletedMessage(message: ChatMessage, ts: number): ChatMessage {
  return {
    ...message, deleted: true, updatedAt: ts, text: '', image: null, audio: null, file: null,
    replyTo: null, reactions: {},
  };
}

// Strings (including media data URLs) are immutable. Only copy mutable metadata.
function copyAttachments(msg: SendChatMessageInput) {
  return {
    audio: msg.audio ? { ...msg.audio, peaks: [...msg.audio.peaks] } : null,
    file: msg.file ? { ...msg.file } : null,
    replyTo: msg.replyTo ? { ...msg.replyTo } : null,
  };
}

export class WebPlatformBridge implements PlatformBridge {
  readonly platform = 'web' as const;

  private readonly store: LocalIdbV2Store;
  private readonly signalEndpoint: string | null;
  private readonly bcName: string;
  private bc: BroadcastChannel | null = null;
  private readonly listeners = new Map<PlatformEventName, Set<(payload: unknown) => void>>();

  private identity: StoredIdentity | null = null;
  private preserveStoredIdentity = false;
  private warnedAboutProfile = false;
  private readonly onTemporaryIdentity?: (message: string) => void;
  private readonly profileLockName: string;
  private initTask: Promise<LocalIdentityInfo> | null = null;
  private destroyTask: Promise<void> | null = null;
  private communities = new Map<string, CommunitySummary>();
  // Bounded LRU cache (max 300 messages in RAM; full history stays on disk in IndexedDB v2)
  private messageCache = new Map<string, ChatMessage>();
  private readonly messageWrites = new MessageWrites();
  private peers = new Map<string, PeerPresence>();
  private behavior: AppBehaviorConfig = { ...DEFAULT_APP_BEHAVIOR };
  private relayConfig: RelayConfig = { ...DEFAULT_RELAY_CONFIG, enabled: false };
  private recentErrors: string[] = [];
  private startedAt = Date.now();
  private stateSeq = Date.now() * 100;
  // Standalone clients can use the bridge before managing rooms. Once a room
  // has been closed (null), only an explicit join may resume chat and media.
  private activeRoomId: string | null | undefined;
  private roomEpoch = 0;
  private joinRevision = 0;

  // Lazy-loaded js-libp2p node (null when idle outside rooms -> RAM < 100 MB)
  private libp2pNode: WebLibp2pHandle | null = null;
  private libp2pStartPromise: Promise<WebLibp2pHandle | null> | null = null;
  private libp2pGen = 0;

  private localVoiceState: UpdateVoiceStateInput = {
    communityId: null,
    voiceChannel: null,
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
  };

  // Optional HTTP fallback state (disabled when signalEndpoint === null, e.g. Cloudflare Pages)
  private httpRoom: HttpRoom | null = null;
  private httpAvailable = true;

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;
  private identityWriteQueue: Promise<void> = Promise.resolve();

  constructor(options: WebBridgeOptions = {}) {
    const suffix = options.profileId ? `_${options.profileId}` : '';
    this.profileLockName = `ridisc-profile-v2${suffix}`;
    this.onTemporaryIdentity = options.onTemporaryIdentity;
    this.store = new LocalIdbV2Store(`ridisc_p2p_v2${suffix}`, {
      onError: (msg) => this.recordError(msg),
    });
    this.signalEndpoint =
      options.signalEndpoint !== undefined ? options.signalEndpoint : null;
    this.bcName = options.broadcastChannelName ?? 'ridisc_p2p_bus_v2';
  }

  // -------------------------------------------------------------------------
  // Immutable Message/Reaction Clone Helpers + Bounded LRU Cache (max 300 in RAM)
  // -------------------------------------------------------------------------
  private static cloneReactions(
    reactions?: Record<string, string[]> | null
  ): Record<string, string[]> {
    if (!reactions || typeof reactions !== 'object') return {};
    let hasKeys = false;
    for (const _ in reactions) {
      if (Object.prototype.hasOwnProperty.call(reactions, _)) {
        hasKeys = true;
        break;
      }
    }
    if (!hasKeys) return {};
    const cloned: Record<string, string[]> = {};
    for (const [emoji, peers] of Object.entries(reactions)) {
      if (!isValidReactionEmoji(emoji) || !Array.isArray(peers)) continue;
      const cleanPeers = Array.from(
        new Set(peers.filter((p): p is string => typeof p === 'string' && p.length > 0))
      ).sort();
      if (cleanPeers.length > 0) {
        cloned[emoji] = cleanPeers;
      }
    }
    return cloned;
  }

  private static cloneMessage(msg: ChatMessage): ChatMessage {
    return {
      ...msg,
      ...copyAttachments(msg),
      reactions: WebPlatformBridge.cloneReactions(msg.reactions),
    };
  }

  private cacheGetMessage(id: string): ChatMessage | undefined {
    const hit = this.messageCache.get(id);
    if (!hit) return undefined;
    this.messageCache.delete(id);
    this.messageCache.set(id, hit);
    return WebPlatformBridge.cloneMessage(hit);
  }

  private cachePutMessage(msg: ChatMessage): void {
    const snapshot = WebPlatformBridge.cloneMessage(msg);
    if (this.messageCache.has(snapshot.id)) {
      this.messageCache.delete(snapshot.id);
    }
    this.messageCache.set(snapshot.id, snapshot);
    while (this.messageCache.size > MAX_LRU_MESSAGES) {
      const oldestKey = this.messageCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.messageCache.delete(oldestKey);
    }
  }

  private async getMessageById(id: string): Promise<ChatMessage | null> {
    const cached = this.cacheGetMessage(id);
    if (cached) return cached;
    const epoch = this.roomEpoch;
    const fromDb = await this.store.getMessage(id);
    if (epoch !== this.roomEpoch) return null;
    const concurrent = this.cacheGetMessage(id);
    if (concurrent) return concurrent;
    if (fromDb) {
      this.cachePutMessage(fromDb);
      return WebPlatformBridge.cloneMessage(fromDb);
    }
    return null;
  }


  // -------------------------------------------------------------------------
  // Cryptographic Identity Protection (Non-extractable AES-GCM-256 CryptoKey)
  // Zero private keys in localStorage; seedHex encrypted at rest in IndexedDB
  // -------------------------------------------------------------------------
  private warnTemporaryIdentity(): void {
    if (this.warnedAboutProfile) return;
    this.warnedAboutProfile = true;
    const warning = 'Este perfil é temporário. Exporte um backup antes de fechar a aba para não perder as alterações.';
    this.recordError(warning);
    this.onTemporaryIdentity?.(warning);
  }

  private saveProtectedIdentity(id: StoredIdentity, replace = false): Promise<void> {
    // UI-10: Serialize encrypted identity writes FIFO so concurrent profile updates never overwrite each other
    const snapshot: StoredIdentity = {
      ...id,
      profile: { ...id.profile },
    };
    const next = this.identityWriteQueue.then(() => this.writeProtectedIdentityNow(snapshot, replace));
    this.identityWriteQueue = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  private async writeProtectedIdentityNow(id: StoredIdentity, replace = false): Promise<void> {
    if (this.preserveStoredIdentity) return;
    try {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle) return this.warnTemporaryIdentity();
      const wrappingKey = await this.store.getRaw<CryptoKey>(WRAPPING_KEY_NAME, true)
        ?? await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, hexToBytes(id.seedHex));
      const encryptedRecord: EncryptedStoredIdentity = {
        version: 2,
        encryptedSeed: {
          ivHex: bytesToHex(iv),
          ciphertextHex: bytesToHex(new Uint8Array(cipherBuf)),
        },
        publicKeyHex: id.publicKeyHex,
        peerId: id.peerId,
        profile: { ...id.profile },
      };
      if (!await this.store.putProtectedIdentity(WRAPPING_KEY_NAME, wrappingKey, encryptedRecord,
        replace ? undefined : id.peerId)) {
        this.warnTemporaryIdentity();
      }
    } catch (err) {
      this.recordError(`Falha ao salvar a identidade local: ${String(err)}`);
      this.warnTemporaryIdentity();
    }
  }

  private async loadProtectedIdentity(): Promise<StoredIdentity | null> {
    const saved = await this.store.get<EncryptedStoredIdentity | StoredIdentity>('identity', true);
    if (saved === null) return null;
    if (typeof saved !== 'object' || !saved.profile || !saved.peerId || !saved.publicKeyHex) {
      throw new Error('Perfil local inválido.');
    }
    if ('version' in saved && saved.version === 2 && saved.encryptedSeed) {
      // A read failure is not a first launch. Never generate a new key to open a saved profile.
      const wrappingKey = await this.store.getRaw<CryptoKey>(WRAPPING_KEY_NAME, true);
      if (!wrappingKey || !globalThis.crypto?.subtle) throw new Error('Chave do perfil indisponível.');
      const iv = hexToBytes(saved.encryptedSeed.ivHex);
      const ciphertext = hexToBytes(saved.encryptedSeed.ciphertextHex);
      const plainBuf = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrappingKey, ciphertext);
      const seedHex = bytesToHex(new Uint8Array(plainBuf));
      if (seedHex.length !== 64) throw new Error('Identidade local inválida.');
      return { seedHex, publicKeyHex: saved.publicKeyHex, peerId: saved.peerId, profile: saved.profile };
    }

    if ('seedHex' in saved && typeof saved.seedHex === 'string' && saved.seedHex.length === 64) {
      await this.saveProtectedIdentity(saved);
      return saved;
    }
    throw new Error('Formato de perfil inválido.');
  }

  // -------------------------------------------------------------------------
  // Lazy-Loaded js-libp2p Lifecycle
  // -------------------------------------------------------------------------
  private async ensureLibp2pNode(): Promise<WebLibp2pHandle | null> {
    if (!this.initialized || !this.identity) return null;
    if (this.libp2pNode?.isStarted()) return this.libp2pNode;
    if (this.libp2pStartPromise) return this.libp2pStartPromise;

    const identity = this.identity;
    const gen = ++this.libp2pGen;
    const isActive = () => this.initialized && gen === this.libp2pGen && identity === this.identity;
    let startPromise: Promise<WebLibp2pHandle | null> | null = null;
    startPromise = (async () => {
      try {
        const mod = await import('./web-libp2p.js');
        if (!this.initialized || gen !== this.libp2pGen) return null;
        const node = await mod.createWebLibp2pNode({
          localPeerId: identity.peerId,
          onPeerConnected: (info) => {
            if (!isActive()) return;
            void this.store.putKnownPeer({
              peerId: info.peerId,
              addrs: info.addrs,
              lastSeen: Date.now(),
            });
            this.emitNetworkStatus('online');
          },
          onPeerDisconnected: () => {
            if (!isActive()) return;
            this.emitNetworkStatus('online');
          },
          onDirectMessage: (fromPeerId, msg) => {
            if (!isActive()) return;
            this.handleLibp2pDirectMessage(fromPeerId, msg);
          },
          onError: (msg) => {
            if (!isActive()) return;
            this.recordError(msg);
          },
        }, hexToBytes(identity.seedHex));
        if (!this.initialized || gen !== this.libp2pGen) {
          await node.stop().catch(() => {});
          return null;
        }
        this.libp2pNode = node;
        this.emitNetworkStatus('online');
        return node;
      } catch (err) {
        if (gen === this.libp2pGen) {
          this.recordError(`Falha ao iniciar js-libp2p: ${String(err)}`);
        }
        return null;
      } finally {
        if (this.libp2pStartPromise === startPromise) {
          this.libp2pStartPromise = null;
        }
      }
    })();

    this.libp2pStartPromise = startPromise;
    return startPromise;
  }

  private async stopLibp2pNode(): Promise<void> {
    this.libp2pGen += 1;
    const pending = this.libp2pStartPromise;
    this.libp2pStartPromise = null;
    const existingNode = this.libp2pNode;
    this.libp2pNode = null;

    if (pending) {
      const started = await pending.catch(() => null);
      if (started && started !== existingNode) {
        await started.stop().catch(() => {});
      }
    }
    if (existingNode) {
      await existingNode.stop().catch(() => {});
      if (this.initialized) {
        this.emitNetworkStatus('online');
      }
    }
  }

  private handleLibp2pDirectMessage(fromPeerId: string, msg: WebLibp2pDirectMessage): void {
    if (!this.identity || fromPeerId === this.identity.peerId) return;
    if (this.activeRoomId === null && msg.kind !== 'handshake') return;
    if ('community_id' in msg && msg.community_id && msg.community_id !== this.activeRoomId) return;
    if (msg.kind === 'rtc_signal' && msg.data && typeof msg.data === 'object') {
      this.emit('rtc-signal', {
        fromPeerId,
        communityId: msg.community_id ?? this.activeRoomId ?? null,
        data: msg.data as RtcSignalPayload,
        ts: Date.now(),
      });
    } else if (msg.kind === 'typing') {
      this.emit('typing', {
        peerId: fromPeerId,
        name: sanitizeDisplayName(msg.name),
        channelId: msg.channel_id,
        communityId: msg.community_id ?? null,
        toPeerId: this.identity.peerId,
        typing: Boolean(msg.typing),
        ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
      });
    } else if (msg.kind === 'handshake' && msg.peerId) {
      void this.store.putKnownPeer({
        peerId: msg.peerId,
        addrs: [],
        lastSeen: Date.now(),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Init & Destroy
  // -------------------------------------------------------------------------
  async init(): Promise<LocalIdentityInfo> {
    if (this.destroyTask) await this.destroyTask;
    if (this.initialized && this.identity) return this.buildIdentityInfo();
    this.initTask ??= this.initialize().finally(() => { this.initTask = null; });
    return this.initTask;
  }

  private async openIdentity(): Promise<void> {
    this.preserveStoredIdentity = false;
    this.warnedAboutProfile = false;
    let savedId: StoredIdentity | null = null;
    try {
      savedId = await this.loadProtectedIdentity();
    } catch (err) {
      this.recordError(`Não foi possível abrir o perfil salvo: ${String(err)}`);
      this.preserveStoredIdentity = true;
      this.warnTemporaryIdentity();
    }
    if (savedId) {
      this.identity = savedId;
    } else {
      const kp = await generateEd25519KeyPair();
      const randByte = new Uint8Array(1);
      globalThis.crypto.getRandomValues(randByte);
      const color = DEFAULT_COLORS[(randByte[0] ?? 0) % DEFAULT_COLORS.length] ?? '#5865f2';
      const defaultName = `Piloto${10 + ((randByte[0] ?? 17) % 89)}`;
      const now = Date.now();
      this.identity = {
        seedHex: kp.seedHex,
        publicKeyHex: kp.publicKeyHex,
        peerId: kp.peerId,
        profile: {
          peerId: kp.peerId,
          publicKeyHex: kp.publicKeyHex,
          name: defaultName,
          color,
          avatar: null,
          updatedAt: now,
        },
      };
      await this.saveProtectedIdentity(this.identity);
    }
  }

  private async initialize(): Promise<LocalIdentityInfo> {
    this.startedAt = Date.now();
    this.httpAvailable = true;
    await this.store.open();
    if (typeof navigator !== 'undefined' && typeof navigator.storage?.persist === 'function') {
      void navigator.storage.persist().catch(() => {});
    }
    // Two tabs opened together must agree on the first saved identity.
    if (typeof navigator !== 'undefined' && navigator.locks && this.store.isPersistent()) {
      await navigator.locks.request(this.profileLockName, () => this.openIdentity());
    } else {
      await this.openIdentity();
    }

    // Wipe ephemeral room data from previous sessions or crashes.
    await this.store.claimRoomStorage();
    await this.store.clearAllEphemeralRooms();
    this.communities.clear();
    this.messageCache.clear();
    this.activeRoomId = undefined;

    const savedBehavior = await this.store.get<AppBehaviorConfig>('behavior');
    if (savedBehavior) {
      this.behavior = {
        minimizeToTray: Boolean(savedBehavior.minimizeToTray),
        autostart: Boolean(savedBehavior.autostart),
        performanceMode: Boolean(savedBehavior.performanceMode),
      };
    }

    this.setupBroadcastChannel();
    this.initialized = true;

    this.broadcastPresence();
    this.postBus('presence-req', {});

    this.heartbeatTimer = setInterval(() => {
      this.broadcastPresence();
      this.pruneStalePeers();
    }, 5_000);

    this.emitNetworkStatus('online');
    return this.buildIdentityInfo();
  }

  async destroy(): Promise<void> {
    if (this.destroyTask) return this.destroyTask;
    // Subscribers registered while closing belong to the next initialization.
    this.listeners.clear();
    this.destroyTask = this.closeSession().finally(() => { this.destroyTask = null; });
    return this.destroyTask;
  }

  private async closeSession(): Promise<void> {
    if (this.initTask) await this.initTask.catch(() => {});
    this.initialized = false;
    this.joinRevision++;
    this.roomEpoch += 1;
    this.messageWrites.reset();
    this.activeRoomId = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.stopHttpSession();
    if (this.identity) {
      this.postBus('offline', { peerId: this.identity.peerId, lastSeen: Date.now() });
    }
    await this.stopLibp2pNode();
    this.bc?.close();
    this.bc = null;
    this.identity = null;
    this.peers.clear();
    this.localVoiceState = {
      communityId: null, voiceChannel: null, muted: false, deafened: false,
      screenSharing: false, cameraOn: false, micAvailable: true,
    };
    this.communities.clear();
    this.messageCache.clear();
    await this.store.clearAllEphemeralRooms();
    this.store.close();
  }

  on<K extends PlatformEventName>(
    event: K,
    handler: (payload: PlatformEventMap[K]) => void
  ): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = handler as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  private emit<K extends PlatformEventName>(event: K, payload: PlatformEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[RiDisc web bridge] listener error on ${event}:`, err);
      }
    }
  }

  private recordError(msg: string): void {
    this.recentErrors.push(`[${new Date().toISOString()}] ${msg}`);
    if (this.recentErrors.length > 30) {
      this.recentErrors.shift();
    }
  }

  private requireIdentity(): StoredIdentity {
    if (!this.identity) {
      throw new Error('WebPlatformBridge não inicializado. Chame init() primeiro.');
    }
    return this.identity;
  }

  private buildIdentityInfo(): LocalIdentityInfo {
    const id = this.requireIdentity();
    return {
      peerId: id.peerId,
      publicKeyHex: id.publicKeyHex,
      profile: { ...id.profile },
      listenAddrs: this.libp2pNode?.getListenAddrs() ?? [],
      dpapiProtected: false,
    };
  }

  private buildLocalPresence(): PeerPresence {
    const id = this.requireIdentity();
    return {
      peerId: id.peerId,
      publicKeyHex: id.publicKeyHex,
      name: id.profile.name,
      color: id.profile.color,
      avatar: id.profile.avatar,
      communityId: this.localVoiceState.communityId,
      voiceChannel: this.localVoiceState.voiceChannel,
      muted: this.localVoiceState.muted,
      deafened: this.localVoiceState.deafened,
      screenSharing: this.localVoiceState.screenSharing,
      cameraOn: Boolean(this.localVoiceState.cameraOn),
      micAvailable: this.localVoiceState.micAvailable,
      online: true,
      connectionType: 'direct',
      rttMs: 0,
      stateSeq: this.stateSeq,
      lastSeen: Date.now(),
      protoVer: PROTOCOL_VERSION,
    };
  }

  // -------------------------------------------------------------------------
  // BroadcastChannel local multi-tab transport
  // -------------------------------------------------------------------------
  private setupBroadcastChannel(): void {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      const channel = new BroadcastChannel(this.bcName);
      this.bc = channel;
      channel.onmessage = (ev: MessageEvent<BusEnvelope>) => {
        if (channel !== this.bc) return;
        void this.handleBusMessage(ev.data).catch((error) => this.recordError(String(error)));
      };
    } catch {
      this.bc = null;
    }
  }

  private postBus(kind: BusEnvelope['kind'], payload: unknown, toPeerId?: string | null): void {
    if (!this.bc || !this.identity) return;
    const env: BusEnvelope = {
      fromPeerId: this.identity.peerId,
      roomId: this.activeRoomId ?? null,
      toPeerId: toPeerId ?? null,
      kind,
      payload,
      ts: Date.now(),
    };
    try {
      this.bc.postMessage(env);
    } catch {
      // ignore closed channel
    }
  }

  private async handleBusMessage(env: BusEnvelope): Promise<void> {
    if (!this.initialized || !this.identity || !env || !env.fromPeerId || env.fromPeerId === this.identity.peerId) return;
    if (env.toPeerId && env.toPeerId !== this.identity.peerId) return;
    if (env.kind === 'message' || env.kind === 'message-deleted' || env.kind === 'message-reaction' ||
        env.kind === 'typing' || env.kind === 'rtc-signal') {
      if (!env.payload || typeof env.payload !== 'object') return;
      const payload = env.payload as { id?: string; communityId?: string | null; toPeerId?: string | null };
      if (this.activeRoomId === null) return;
      if (env.roomId !== undefined && env.roomId !== (this.activeRoomId ?? null)) return;
      if (payload.communityId && payload.communityId !== this.activeRoomId) return;
      if (payload.toPeerId && payload.toPeerId !== this.identity.peerId) return;
      if (env.kind !== 'typing' && env.kind !== 'rtc-signal') {
        if (typeof payload.id !== 'string' || !payload.id) return;
        return this.messageWrites.run(payload.id, () => this.applyBusMessage(env), () => undefined);
      }
    }
    return this.applyBusMessage(env);
  }

  private async applyBusMessage(env: BusEnvelope): Promise<void> {
    if (!this.identity || !this.initialized) return;
    const epoch = this.roomEpoch;

    switch (env.kind) {
      case 'presence-req':
        this.broadcastPresence();
        break;
      case 'presence': {
        const p = env.payload as PeerPresence;
        if (!p || p.peerId !== env.fromPeerId) return;
        const updated: PeerPresence = {
          ...p,
          online: true,
          lastSeen: Date.now(),
          connectionType: 'lan',
        };
        this.peers.set(p.peerId, updated);
        this.emit('peer-updated', updated);
        break;
      }
      case 'offline': {
        const info = env.payload as { peerId: string; lastSeen: number };
        if (!info || info.peerId !== env.fromPeerId) return;
        this.peers.delete(info.peerId);
        this.emit('peer-offline', info);
        break;
      }
      case 'message': {
        const raw = env.payload as ChatMessage;
        if (!raw || !raw.id || raw.peerId !== env.fromPeerId) return;
        const prev = await this.getMessageById(raw.id);
        if (epoch !== this.roomEpoch || prev?.deleted) return;
        if (!prev) {
          const sanitized = sanitizeIncomingChatMessage(raw);
          this.cachePutMessage(sanitized);
          await this.store.putMessage(sanitized);
          if (epoch !== this.roomEpoch) return;
          this.emit('message', sanitized);
        }
        break;
      }
      case 'message-deleted': {
        const del = env.payload as PlatformEventMap['message-deleted'];
        const existing = await this.getMessageById(del.id);
        if (epoch !== this.roomEpoch) return;
        if (existing && existing.peerId === env.fromPeerId) {
          const deleted = deletedMessage(existing, del.ts);
          this.cachePutMessage(deleted);
          await this.store.putMessage(deleted);
          if (epoch !== this.roomEpoch) return;
          this.emit('message-deleted', { ...del, deletedBy: env.fromPeerId });
        }
        break;
      }
      case 'message-reaction': {
        const react = env.payload as PlatformEventMap['message-reaction'];
        if (react.peerId !== env.fromPeerId || typeof react.emoji !== 'string' ||
            !isValidReactionEmoji(react.emoji) || !Number.isFinite(react.ts)) return;
        const existing = await this.getMessageById(react.id);
        if (epoch !== this.roomEpoch || !existing || existing.deleted || existing.channelId !== react.channelId ||
            (existing.communityId ?? null) !== (react.communityId ?? null)) return;
        if (existing.toPeerId && existing.peerId !== env.fromPeerId && existing.toPeerId !== env.fromPeerId) return;
        // The sender only knows their own latest click. Their snapshot may predate other clicks.
        const members = new Set(existing.reactions[react.emoji] ?? []);
        const reported = react.reactions?.[react.emoji];
        if (Array.isArray(reported) && reported.includes(env.fromPeerId)) {
          if (!members.size && Object.keys(existing.reactions).length >= 32) return;
          members.add(env.fromPeerId);
        } else members.delete(env.fromPeerId);
        if (members.size) existing.reactions[react.emoji] = [...members].sort();
        else delete existing.reactions[react.emoji];
        existing.updatedAt = Math.max(react.ts, existing.updatedAt ?? 0);
        this.cachePutMessage(existing);
        await this.store.putMessage(existing);
        if (epoch !== this.roomEpoch) return;
        this.emit('message-reaction', { ...react, reactions: WebPlatformBridge.cloneReactions(existing.reactions) });
        break;
      }
      case 'typing':
        this.emit('typing', env.payload as PlatformEventMap['typing']);
        break;
      case 'rtc-signal':
        this.emit('rtc-signal', env.payload as PlatformEventMap['rtc-signal']);
        break;
      case 'community-sync': {
        const comm = env.payload as CommunitySummary;
        if (comm && comm.id && this.communities.has(comm.id)) {
          const current = this.communities.get(comm.id)!;
          if (comm.updatedAt >= current.updatedAt) {
            const merged: CommunitySummary = {
              ...comm,
              myRole:
                comm.members?.find((m) => m.peerId === this.identity?.peerId)?.role ??
                current.myRole,
            };
            this.communities.set(comm.id, merged);
            void this.store.putCommunity(merged);
            this.emit('community-updated', merged);
          }
        }
        break;
      }
    }
  }

  private broadcastPresence(): void {
    if (!this.identity) return;
    this.postBus('presence', this.buildLocalPresence());
  }

  private pruneStalePeers(): void {
    const now = Date.now();
    for (const [peerId, peer] of this.peers.entries()) {
      if (now - peer.lastSeen > 20_000) {
        this.peers.delete(peerId);
        this.emit('peer-offline', { peerId, lastSeen: peer.lastSeen });
      }
    }
  }

  private emitNetworkStatus(status: 'online' | 'reconnecting' | 'offline'): void {
    const libp2pPeers = this.libp2pNode?.getConnectedPeers() ?? [];
    const peerIds = new Set<string>(this.peers.keys());
    for (const lp of libp2pPeers) peerIds.add(lp.peerId);

    this.emit('network-status', {
      status,
      connectedPeers: peerIds.size,
      natStatus: 'unknown',
      listenAddrs: this.libp2pNode?.getListenAddrs() ?? [],
      ts: Date.now(),
    });
  }

  // -------------------------------------------------------------------------
  // Optional HTTP /api/signal fallback (no-op when signalEndpoint === null)
  // -------------------------------------------------------------------------
  private async tryHttpSignalPost(
    body: Record<string, unknown>,
    roomToken?: string
  ): Promise<Record<string, unknown> | null> {
    if (!this.signalEndpoint || !this.httpAvailable || typeof fetch === 'undefined') {
      return null;
    }
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (roomToken) headers['x-ridisc-token'] = roomToken;
      const res = await fetch(this.signalEndpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout?.(8_000),
      });
      if (res.status === 404 || res.status === 405) {
        if (res.status === 404 && body.action === 'join-room') {
          const error = await res.json().catch(() => null);
          if (error?.code === 'ROOM_NOT_FOUND') return { code: 'ROOM_NOT_FOUND' };
        }
        if (body.action === 'join-room' || body.action === 'create-room') this.httpAvailable = false;
        return null;
      }
      if (res.status === 409 && body.action === 'create-room') return { code: 'ROOM_EXISTS' };
      if (!res.ok) return null;
      return (await res.json()) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async joinHttpRoom(password: string, room: CommunitySummary, peerId: string, check: () => void): Promise<void> {
    const join = () => this.tryHttpSignalPost({ action: 'join-room', password });
    let result = await join();
    check();
    if (result?.code === 'ROOM_NOT_FOUND') {
      result = await this.tryHttpSignalPost({ action: 'create-room', password, roomName: room.name });
      check();
      if (result?.code === 'ROOM_EXISTS') {
        result = await join();
        check();
      }
    }
    if (!result?.ok || typeof result.roomToken !== 'string' || !result.roomToken) return;
    // The server's room key can differ from the deterministic local P2P identifier.
    this.httpRoom = {
      localId: room.id, remoteId: typeof result.roomId === 'string' ? result.roomId : room.id,
      token: result.roomToken, peerId, since: 0, polling: false, refresh: false,
    };
    void this.pollHttpRoom(this.httpRoom);
  }

  private postInRoom(room: HttpRoom, payload: Record<string, unknown>) {
    return this.tryHttpSignalPost({
      ...payload, room: room.remoteId, peerId: room.peerId, roomToken: room.token,
    }, room.token);
  }

  private stopHttpSession(): void {
    const room = this.httpRoom;
    this.httpRoom = null;
    if (!room) return;
    clearTimeout(room.timer);
    void this.postInRoom(room, { action: 'leave' });
    for (const [id, peer] of this.peers) {
      if (peer.communityId === room.localId && peer.connectionType === 'relayed') this.peers.delete(id);
    }
  }

  private receiveHttpSignals(room: HttpRoom, signals: unknown): void {
    if (!Array.isArray(signals)) return;
    for (const sig of signals) {
      if (room !== this.httpRoom) return;
      if (!sig || typeof sig.from !== 'string' || sig.from === room.peerId ||
          (sig.to && sig.to !== room.peerId) || typeof sig.data?.type !== 'string') continue;
      this.emit('rtc-signal', {
        fromPeerId: sig.from, communityId: room.localId, data: sig.data, ts: Date.now(),
      });
    }
  }

  private async pollHttpRoom(room: HttpRoom): Promise<void> {
    if (this.httpRoom !== room || !this.initialized || !this.identity || !this.httpAvailable) return;
    if (room.polling) {
      room.refresh = true;
      return;
    }
    clearTimeout(room.timer);
    room.polling = true;
    try {
      const { name, color, avatar } = this.identity.profile;
      const data = await this.postInRoom(room, {
        action: 'sync', since: room.since,
        roomName: this.communities.get(room.localId)?.name,
        name, color, avatar, ...this.localVoiceState, stateSeq: this.stateSeq,
      });
      if (!data || data.ok === false || room !== this.httpRoom) return;
      this.receiveHttpSignals(room, data.signals);
      const present = new Set<string>();
      for (const rp of Array.isArray(data.peers) ? data.peers : []) {
        if (room !== this.httpRoom) return;
        if (typeof rp?.peerId !== 'string' || !rp.peerId || rp.peerId === room.peerId) continue;
        present.add(rp.peerId);
        const known = this.peers.get(rp.peerId);
        if (known?.connectionType === 'lan' && known.communityId === room.localId) continue;
        const presence: PeerPresence = {
          peerId: rp.peerId, name: sanitizeDisplayName(rp.name),
          color: isValidColor(rp.color) ? rp.color : '#5865f2',
          avatar: isValidAvatarUrl(rp.avatar) ? rp.avatar : null,
          communityId: room.localId,
          voiceChannel: typeof rp.voiceChannel === 'string' ? rp.voiceChannel : null,
          muted: Boolean(rp.muted), deafened: Boolean(rp.deafened),
          screenSharing: Boolean(rp.screenSharing), cameraOn: Boolean(rp.cameraOn),
          micAvailable: rp.micAvailable !== false, online: true, connectionType: 'relayed',
          rttMs: null, stateSeq: Number(rp.stateSeq ?? 0), lastSeen: Date.now(),
        };
        this.peers.set(rp.peerId, presence);
        this.emit('peer-updated', presence);
      }
      if (Array.isArray(data.peers)) {
        for (const [peerId, peer] of this.peers) {
          if (room !== this.httpRoom) return;
          if (peer.connectionType !== 'relayed' || peer.communityId !== room.localId || present.has(peerId)) continue;
          this.peers.delete(peerId);
          this.emit('peer-offline', { peerId, lastSeen: peer.lastSeen });
        }
      }
      for (const raw of Array.isArray(data.messages) ? data.messages : []) {
        if (room !== this.httpRoom) return;
        if (typeof raw?.id !== 'string' || !raw.id || typeof raw.peerId !== 'string' || !raw.peerId ||
            raw.toPeerId || !Number.isFinite(raw.ts)) continue;
        const channel = raw.channelId ?? raw.channel ?? DEFAULT_TEXT_CHANNEL_ID;
        if (typeof channel !== 'string' || channel.startsWith('dm_')) continue;
        await this.messageWrites.run(raw.id, () => this.applyHttpChat(room, raw, channel), () => undefined);
        // Read one millisecond of overlap so rows sharing a timestamp are never lost.
        const stamp = raw.updatedAt ?? raw.receivedAt ?? raw.ts;
        if (Number.isSafeInteger(stamp)) room.since = Math.max(room.since, stamp - 1);
      }
      // Avoid repeatedly downloading the newest attachment during idle polls.
      if (typeof data.syncStartedAt === 'number' && Number.isSafeInteger(data.syncStartedAt)) {
        room.since = Math.max(room.since, data.syncStartedAt - 1);
      }
    } catch (error) {
      if (this.httpRoom === room) this.recordError(String(error));
    } finally {
      room.polling = false;
      if (this.httpRoom === room && this.httpAvailable) {
        room.timer = setTimeout(() => void this.pollHttpRoom(room), room.refresh ? 0 : 2500);
        room.refresh = false;
      }
    }
  }

  private async applyHttpChat(room: HttpRoom, raw: ChatMessage, channelId: string): Promise<void> {
    if (this.httpRoom !== room) return;
    const existing = await this.getMessageById(raw.id);
    if (this.httpRoom !== room || existing?.deleted) return;
    const communityId = room.localId;
    if (existing && (existing.peerId !== raw.peerId || existing.toPeerId ||
        existing.channelId !== channelId || existing.communityId !== communityId)) return;
    const ts = Number.isFinite(raw.updatedAt) ? raw.updatedAt! : raw.ts;
    if (raw.deleted) {
      if (!existing) return;
      const deleted = deletedMessage(existing, ts);
      this.cachePutMessage(deleted);
      await this.store.putMessage(deleted);
      if (this.httpRoom === room) this.emit('message-deleted', {
        id: raw.id, channelId, communityId, toPeerId: null, deletedBy: raw.peerId, ts,
      });
      return;
    }
    const reactions = sanitizeIncomingReactions(raw.reactions);
    if (!existing) {
      const msg = sanitizeIncomingChatMessage({
        id: raw.id, peerId: raw.peerId, channelId, communityId, toPeerId: null,
        name: raw.name, color: raw.color, avatar: raw.avatar, text: raw.text,
        image: raw.image, audio: raw.audio, file: raw.file, replyTo: raw.replyTo,
        reactions, ts: raw.ts, updatedAt: raw.updatedAt,
      });
      this.cachePutMessage(msg);
      await this.store.putMessage(msg);
      if (this.httpRoom === room) this.emit('message', msg);
      return;
    }
    if (!raw.updatedAt || !Number.isFinite(raw.updatedAt)) return;
    const changes: Array<{ emoji: string; peerId: string }> = [];
    for (const emoji of new Set([...Object.keys(reactions), ...Object.keys(existing.reactions)])) {
      const before = new Set(existing.reactions[emoji]);
      const after = new Set(reactions[emoji]);
      for (const peerId of new Set([...before, ...after])) {
        if (before.has(peerId) !== after.has(peerId)) changes.push({ emoji, peerId });
      }
    }
    if (!changes.length) return;
    const updated = { ...existing, reactions, updatedAt: Math.max(existing.updatedAt ?? 0, ts) };
    this.cachePutMessage(updated);
    await this.store.putMessage(updated);
    for (const change of changes) {
      if (this.httpRoom !== room) return;
      this.emit('message-reaction', { ...change, id: raw.id, channelId, communityId, toPeerId: null, reactions, ts });
    }
  }

  // -------------------------------------------------------------------------
  // Identity & Profile
  // -------------------------------------------------------------------------
  async getIdentity(): Promise<LocalIdentityInfo> {
    if (this.destroyTask || !this.initialized || !this.identity) return this.init();
    return this.buildIdentityInfo();
  }

  async updateProfile(input: UpdateProfileInput): Promise<LocalProfile> {
    const id = this.requireIdentity();
    const updated: LocalProfile = {
      ...id.profile,
      name:
        input.name !== undefined ? sanitizeDisplayName(input.name, id.profile.name) : id.profile.name,
      color: input.color !== undefined && isValidColor(input.color) ? input.color : id.profile.color,
      avatar:
        input.avatar === null
          ? null
          : input.avatar !== undefined && isValidAvatarUrl(input.avatar)
            ? input.avatar
            : id.profile.avatar,
      updatedAt: Date.now(),
    };
    id.profile = updated;
    await this.saveProtectedIdentity(id);
    this.stateSeq += 1;
    this.broadcastPresence();
    return { ...updated };
  }

  async exportIdentity(password: string): Promise<string> {
    const id = this.requireIdentity();
    const encrypted = await encryptIdentityBackup(
      {
        version: PROTOCOL_VERSION,
        secretKeyHex: id.seedHex,
        publicKeyHex: id.publicKeyHex,
        peerId: id.peerId,
        profile: id.profile,
      },
      password
    );
    return JSON.stringify(encrypted, null, 2);
  }

  async importIdentity(backupJson: string, password: string): Promise<LocalIdentityInfo> {
    const previous = this.requireIdentity();
    const restored = await decryptIdentityBackup(backupJson, password);
    if (!this.initialized || previous !== this.identity || this.destroyTask) {
      throw new DOMException('A sessão mudou durante a restauração.', 'AbortError');
    }
    if (previous.peerId !== restored.peerId) {
      await this.leaveAndPurgeRoom();
      if (!this.initialized || previous !== this.identity || this.destroyTask || this.activeRoomId) {
        throw new DOMException('A sessão mudou durante a restauração.', 'AbortError');
      }
      this.postBus('offline', { peerId: previous.peerId, lastSeen: Date.now() });
      this.peers.delete(restored.peerId);
    }
    // A user-selected, successfully opened backup can replace an unreadable profile.
    this.preserveStoredIdentity = false;
    this.warnedAboutProfile = false;
    this.identity = {
      seedHex: restored.secretKeyHex,
      publicKeyHex: restored.publicKeyHex,
      peerId: restored.peerId,
      profile: {
        ...restored.profile,
        peerId: restored.peerId,
        publicKeyHex: restored.publicKeyHex,
        name: sanitizeDisplayName(restored.profile.name),
      },
    };
    const imported = this.identity;
    await this.saveProtectedIdentity(imported, true);
    if (imported !== this.identity || !this.initialized) {
      throw new DOMException('A sessão mudou durante a restauração.', 'AbortError');
    }
    this.stateSeq += 1;
    if (this.libp2pNode || this.libp2pStartPromise) {
      await this.stopLibp2pNode();
      if (this.activeRoomId) {
        void this.ensureLibp2pNode();
      }
    }
    this.broadcastPresence();
    return this.buildIdentityInfo();
  }

  async signRoomAuthPayload(payload: string): Promise<string> {
    const id = this.requireIdentity();
    if (
      typeof payload !== 'string' ||
      payload.length === 0 ||
      payload.length > MAX_ROOM_AUTH_PAYLOAD_LENGTH
    ) {
      throw new Error('Payload inválido para assinatura de autenticação da sala.');
    }
    const payloadBytes = utf8Encode(payload);
    if (payloadBytes.byteLength === 0 || payloadBytes.byteLength > MAX_ROOM_AUTH_PAYLOAD_LENGTH) {
      throw new Error('Payload inválido para assinatura de autenticação da sala.');
    }
    const domainBytes = utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${payload}`);
    return signEd25519Bytes(id.seedHex, domainBytes);
  }

  // -------------------------------------------------------------------------
  // Password Rooms
  // -------------------------------------------------------------------------
  async listCommunities(): Promise<CommunitySummary[]> {
    return Array.from(this.communities.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async probeRoomByPassword(password: string, _timeoutMs = 2000): Promise<boolean> {
    const derived = await derivePasswordRoom(password);
    for (const p of this.peers.values()) {
      if (p.online && p.communityId === derived.roomId) return true;
    }
    return false;
  }

  async joinCommunityByPassword(
    password: string,
    roomName?: string,
    options?: JoinPasswordRoomOptions
  ): Promise<CommunitySummary> {
    const id = this.requireIdentity();
    const joining = ++this.joinRevision;
    const checkJoin = (): void => {
      if (joining !== this.joinRevision) {
        throw new DOMException('A entrada na sala foi cancelada.', 'AbortError');
      }
    };
    const derived = await derivePasswordRoom(password);
    checkJoin();
    const now = Date.now();
    const existing = this.communities.get(derived.roomId);
    const displayName = sanitizeCommunityName(
      roomName?.trim() || existing?.name || 'Sala por Senha'
    );

    const hasOwnerPeerId = typeof options?.ownerPeerId === 'string' && options.ownerPeerId.trim().length > 0;
    const hasOwnerPub = typeof options?.ownerPublicKeyHex === 'string' && options.ownerPublicKeyHex.trim().length > 0;
    if (hasOwnerPeerId !== hasOwnerPub) {
      throw new Error('Identidade do proprietário da sala incompleta.');
    }

    let explicitOwner: { peerId: string; publicKeyHex: string } | null = null;
    if (hasOwnerPeerId && hasOwnerPub) {
      const ownerPid = options!.ownerPeerId!.trim();
      const ownerPub = options!.ownerPublicKeyHex!.trim().toLowerCase();
      if (!verifyPeerIdMatchesPublicKey(ownerPid, ownerPub)) {
        throw new Error('Identidade do proprietário da sala inválida.');
      }
      if (options?.isOwner === true && ownerPid !== id.peerId) {
        throw new Error('Conflito de propriedade da sala.');
      }
      explicitOwner = { peerId: ownerPid, publicKeyHex: ownerPub };
    } else if (options?.isOwner === true) {
      explicitOwner = {
        peerId: id.peerId,
        publicKeyHex: id.publicKeyHex.toLowerCase(),
      };
    }

    let summary: CommunitySummary;
    if (existing) {
      if (explicitOwner) {
        const isLocalOwner = explicitOwner.peerId === id.peerId;
        const resolvedRole: CommunitySummary['myRole'] = isLocalOwner
          ? 'owner'
          : existing.myRole === 'owner'
            ? 'member'
            : existing.myRole;
        const existingMembers = existing.members ?? [];
        const localIdx = existingMembers.findIndex((m) => m.peerId === id.peerId);
        const updatedMembers = [...existingMembers];
        if (localIdx >= 0) {
          const prev = updatedMembers[localIdx]!;
          updatedMembers[localIdx] = {
            ...prev,
            name: id.profile.name,
            publicKeyHex: prev.publicKeyHex || id.publicKeyHex,
            role: isLocalOwner ? 'owner' : prev.role === 'owner' ? 'member' : prev.role,
          };
        } else {
          updatedMembers.push({
            peerId: id.peerId,
            publicKeyHex: id.publicKeyHex,
            name: id.profile.name,
            role: resolvedRole,
            mutedUntil: null,
            banned: false,
            updatedAt: now,
          });
        }
        summary = {
          ...existing,
          name: displayName,
          ownerPeerId: explicitOwner.peerId,
          ownerPublicKeyHex: explicitOwner.publicKeyHex,
          myRole: resolvedRole,
          members: updatedMembers,
          updatedAt: now,
        };
      } else {
        summary = { ...existing, name: displayName, updatedAt: now };
      }
    } else {
      const resolvedOwnerPeerId = explicitOwner?.peerId ?? id.peerId;
      const resolvedOwnerPub = explicitOwner?.publicKeyHex ?? id.publicKeyHex;
      const resolvedMyRole: CommunitySummary['myRole'] = explicitOwner
        ? explicitOwner.peerId === id.peerId
          ? 'owner'
          : 'member'
        : 'member';
      summary = {
        id: derived.roomId,
        name: displayName,
        description: 'Sala descentralizada derivada por senha (HMAC-SHA256)',
        ownerPeerId: resolvedOwnerPeerId,
        ownerPublicKeyHex: resolvedOwnerPub,
        myRole: resolvedMyRole,
        isPasswordRoom: true,
        channels: [
          {
            id: DEFAULT_TEXT_CHANNEL_ID,
            communityId: derived.roomId,
            name: DEFAULT_TEXT_CHANNEL_ID,
            kind: 'text',
            createdAt: now,
          },
          {
            id: DEFAULT_VOICE_CHANNEL_ID,
            communityId: derived.roomId,
            name: 'Chamada de Voz',
            kind: 'voice',
            createdAt: now,
          },
        ],
        members: [
          {
            peerId: id.peerId,
            publicKeyHex: id.publicKeyHex,
            name: id.profile.name,
            role: resolvedMyRole,
            mutedUntil: null,
            banned: false,
            updatedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
    }

    if (this.activeRoomId && this.activeRoomId !== summary.id) {
      // A direct switch is also an exit. DMs have no community id to filter by.
      await this.clearRoomData();
      checkJoin();
    }
    this.roomEpoch += 1;
    this.messageWrites.reset();
    this.stopHttpSession();
    this.activeRoomId = summary.id;
    this.communities.set(summary.id, summary);
    await this.store.putCommunity(summary);
    checkJoin();
    this.emit('community-updated', summary);
    checkJoin();

    // Lazy-start js-libp2p node in background upon entering a room
    void this.ensureLibp2pNode();

    if (this.signalEndpoint) await this.joinHttpRoom(password, summary, id.peerId, checkJoin);

    return summary;
  }

  private clearRoomData(): Promise<void> {
    this.roomEpoch++;
    this.messageWrites.reset();
    this.activeRoomId = null;
    this.stopHttpSession();
    this.localVoiceState = {
      ...this.localVoiceState,
      communityId: null,
      voiceChannel: null,
      screenSharing: false,
      cameraOn: false,
    };
    this.stateSeq += 1;
    this.broadcastPresence();
    this.communities.clear();
    this.messageCache.clear();
    // Wipe ephemeral IndexedDB immediately BEFORE awaiting libp2p teardown so a fast
    // leave-then-rejoin cannot have its newly written room wiped after stopLibp2pNode resolves.
    return this.store.clearAllEphemeralRooms();
  }

  async leaveAndPurgeRoom(communityId?: string | null): Promise<void> {
    if (communityId && this.activeRoomId && this.activeRoomId !== communityId) return;
    const leaving = ++this.joinRevision;
    await this.clearRoomData();
    if (this.joinRevision !== leaving) return;
    await this.stopLibp2pNode();
  }

  // -------------------------------------------------------------------------
  // Messaging & Typing (IndexedDB v2 paginated queries + 300-item LRU cache)
  // -------------------------------------------------------------------------
  async listMessages(query: ListMessagesQuery): Promise<ChatMessage[]> {
    const id = this.requireIdentity();
    const epoch = this.roomEpoch;
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));
    const rows = await this.store.queryMessages({
      channelId: query.channelId,
      communityId: query.communityId ?? null,
      dmPeerId: query.dmPeerId ?? null,
      localPeerId: id.peerId,
      beforeTs: query.beforeTs ?? null,
      beforeId: query.beforeId ?? null,
      limit,
    });
    if (epoch !== this.roomEpoch) return [];
    return rows.map((msg) => this.cacheGetMessage(msg.id) ?? WebPlatformBridge.cloneMessage(msg));
  }

  async searchMessages(query: SearchMessagesQuery): Promise<ChatMessage[]> {
    const id = this.requireIdentity();
    const epoch = this.roomEpoch;
    const tokens = messageSearchTokens(query.query ?? '');
    if (tokens.length === 0) return [];

    const rows = await this.store.queryMessages({
      channelId: query.channelId ?? (query.communityId || query.dmPeerId ? null : DEFAULT_TEXT_CHANNEL_ID),
      communityId: query.communityId ?? null,
      dmPeerId: query.dmPeerId ?? null,
      localPeerId: id.peerId,
      beforeTs: null,
      limit: Math.max(1, Math.min(100, query.limit ?? 50)),
    }, (msg) => !msg.deleted && matchesMessageSearch(msg, tokens));
    if (epoch !== this.roomEpoch) return [];
    return rows.reverse().map((msg) => WebPlatformBridge.cloneMessage(msg));
  }

  private acceptsRoom(communityId?: string | null): boolean {
    return this.initialized && !this.destroyTask && (this.activeRoomId === undefined ||
      (this.activeRoomId !== null && (communityId == null || communityId === this.activeRoomId)));
  }

  async sendChatMessage(input: SendChatMessageInput): Promise<ChatMessage> {
    const key = input.id ?? randomId('m');
    const snapshot = { ...input, ...copyAttachments(input) };
    return this.messageWrites.run(key, () => this.sendMessageNow(snapshot, key), () => {
      throw new DOMException('A sala foi encerrada durante o envio.', 'AbortError');
    });
  }

  private async sendMessageNow(input: SendChatMessageInput, msgId: string): Promise<ChatMessage> {
    const id = this.requireIdentity();
    const epoch = this.roomEpoch;
    const checkSession = (): void => {
      if (epoch !== this.roomEpoch || !this.acceptsRoom(input.communityId)) {
        throw new DOMException('A sala foi encerrada durante o envio.', 'AbortError');
      }
    };
    checkSession();
    const now = Date.now();
    const payload: ChatMessageEventPayload = {
      id: msgId,
      toPeerId: input.toPeerId ?? null,
      name: id.profile.name,
      color: id.profile.color,
      avatar: id.profile.avatar,
      text: input.text ?? '',
      image: input.image ?? null,
      audio: input.audio ?? null,
      file: input.file ?? null,
      replyTo: input.replyTo ?? null,
    };

    const signed = await signEventBody(
      {
        version: PROTOCOL_VERSION,
        eventId: msgId,
        kind: 'chat_message',
        communityId: input.communityId ?? null,
        channelId: input.channelId,
        authorPeerId: id.peerId,
        authorPublicKeyHex: id.publicKeyHex,
        ts: now,
        payload,
      },
      id.seedHex
    );

    checkSession();
    const msg: ChatMessage = {
      ...payload,
      channelId: input.channelId,
      communityId: input.communityId ?? null,
      peerId: id.peerId,
      reactions: {},
      ts: now,
      signatureHex: signed.signatureHex,
      verified: true,
      pendingSync: false,
    };

    this.cachePutMessage(msg);
    await this.store.putMessage(msg);
    checkSession();
    this.postBus('message', WebPlatformBridge.cloneMessage(msg), msg.toPeerId);

    const room = this.httpRoom;
    if (room && room.localId === msg.communityId && !msg.toPeerId && !msg.channelId.startsWith('dm_')) {
      await this.postInRoom(room, { ...msg, action: 'chat', channel: msg.channelId });
      checkSession();
    }

    return WebPlatformBridge.cloneMessage(msg);
  }

  async deleteChatMessage(input: DeleteChatMessageInput): Promise<void> {
    if (!this.acceptsRoom(input.communityId)) return;
    return this.messageWrites.run(input.id, () => this.deleteMessageNow(input), () => undefined);
  }

  private async deleteMessageNow(input: DeleteChatMessageInput): Promise<void> {
    const id = this.requireIdentity();
    const epoch = this.roomEpoch;
    const existing = await this.getMessageById(input.id);
    if (epoch !== this.roomEpoch) return;
    if (existing) {
      if (existing.peerId !== id.peerId) {
        throw new Error('Você só pode apagar suas próprias mensagens.');
      }
      const deleted = deletedMessage(existing, Date.now());
      this.cachePutMessage(deleted);
      await this.store.putMessage(deleted);
    }
    if (epoch !== this.roomEpoch) return;
    const ev: PlatformEventMap['message-deleted'] = {
      id: input.id,
      channelId: input.channelId,
      communityId: input.communityId ?? null,
      toPeerId: input.toPeerId ?? null,
      deletedBy: id.peerId,
      ts: Date.now(),
    };
    this.emit('message-deleted', ev);
    this.postBus('message-deleted', ev, input.toPeerId ?? null);
    const room = this.httpRoom;
    if (room && existing && !existing.toPeerId && room.localId === existing.communityId && epoch === this.roomEpoch) {
      await this.postInRoom(room, { action: 'delete', msgId: existing.id });
    }
  }

  async toggleReaction(input: ToggleReactionInput): Promise<ChatMessage | null> {
    if (!this.acceptsRoom(input.communityId)) return null;
    return this.messageWrites.run(input.id, () => this.toggleReactionNow(input), () => null);
  }

  private async toggleReactionNow(input: ToggleReactionInput): Promise<ChatMessage | null> {
    const id = this.requireIdentity();
    const epoch = this.roomEpoch;
    const emoji = input.emoji.trim();
    if (!isValidReactionEmoji(emoji)) return null;
    const existing = await this.getMessageById(input.id);
    if (epoch !== this.roomEpoch || !existing || existing.deleted) return null;
    const nextReactions = WebPlatformBridge.cloneReactions(existing.reactions);
    const hasOwnEmoji = Object.prototype.hasOwnProperty.call(nextReactions, emoji);
    const current = new Set(hasOwnEmoji ? nextReactions[emoji]! : []);
    const desiredActive =
      typeof input.active === 'boolean' ? input.active : !current.has(id.peerId);
    const addingNew = desiredActive && !hasOwnEmoji;
    if (addingNew && Object.keys(nextReactions).length >= 32) {
      return null;
    }
    if (desiredActive) {
      current.add(id.peerId);
    } else {
      current.delete(id.peerId);
    }
    if (current.size === 0) {
      delete nextReactions[emoji];
    } else {
      nextReactions[emoji] = Array.from(current).sort();
    }
    const updated: ChatMessage = {
      ...existing,
      reactions: nextReactions,
      updatedAt: Date.now(),
    };
    this.cachePutMessage(updated);
    await this.store.putMessage(updated);
    if (epoch !== this.roomEpoch) return null;

    // Critical DM fix: if reacting to a DM received from another peer, `existing.toPeerId`
    // is US (`id.peerId`), so target the sender (`existing.peerId`) instead of ourselves!
    const dmTarget = updated.toPeerId
      ? updated.toPeerId === id.peerId
        ? updated.peerId !== id.peerId
          ? updated.peerId
          : null
        : updated.toPeerId
      : input.toPeerId && input.toPeerId !== id.peerId
        ? input.toPeerId
        : null;

    const ev: PlatformEventMap['message-reaction'] = {
      id: updated.id,
      channelId: updated.channelId,
      communityId: updated.communityId,
      toPeerId: dmTarget,
      emoji,
      peerId: id.peerId,
      reactions: WebPlatformBridge.cloneReactions(updated.reactions),
      ts: updated.updatedAt!,
    };
    this.emit('message-reaction', ev);
    this.postBus('message-reaction', ev, dmTarget);
    const room = this.httpRoom;
    if (room && !updated.toPeerId && room.localId === updated.communityId && epoch === this.roomEpoch) {
      await this.postInRoom(room, { action: 'react', msgId: updated.id, emoji, active: desiredActive });
    }
    return WebPlatformBridge.cloneMessage(updated);
  }

  async persistIncomingMessage(raw: ChatMessage): Promise<void> {
    if (!this.identity || !raw || typeof raw.id !== 'string' || !raw.id || !this.acceptsRoom(raw.communityId)) return;
    const snapshot = WebPlatformBridge.cloneMessage(sanitizeIncomingChatMessage(raw));
    return this.messageWrites.run(snapshot.id, () => this.persistMessageNow(snapshot), () => undefined);
  }

  private async persistMessageNow(sanitized: ChatMessage): Promise<void> {
    const epoch = this.roomEpoch;
    const prev = await this.getMessageById(sanitized.id);
    if (epoch !== this.roomEpoch || prev?.deleted) return;

    if (prev) {
      // Keep the original sender and conversation immutable as in SQLite's message upsert.
      if (
        prev.peerId !== sanitized.peerId || prev.channelId !== sanitized.channelId ||
        prev.communityId !== sanitized.communityId || prev.toPeerId !== sanitized.toPeerId
      ) return;
      if (sanitized.updatedAt && (!prev.updatedAt || sanitized.updatedAt >= prev.updatedAt)) {
        const merged = WebPlatformBridge.cloneMessage({
          ...prev,
          ...sanitized,
          ts: prev.ts,
          reactions:
            sanitized.deleted || Object.keys(sanitized.reactions).length > 0
              ? sanitized.reactions
              : prev.reactions,
        });
        this.cachePutMessage(merged);
        await this.store.putMessage(merged);
      }
      return;
    }

    this.cachePutMessage(sanitized);
    await this.store.putMessage(sanitized);
  }

  async persistIncomingDelete(input: {
    id: string;
    deletedBy: string;
    ts: number;
  }): Promise<void> {
    return this.messageWrites.run(input.id, () => this.persistDeleteNow(input), () => undefined);
  }

  private async persistDeleteNow(input: { id: string; deletedBy: string; ts: number }): Promise<void> {
    if (!this.identity || !input.id) return;
    const epoch = this.roomEpoch;
    const existing = await this.getMessageById(input.id);
    if (epoch !== this.roomEpoch || !existing) return;
    if (existing.peerId !== input.deletedBy) return;
    const deleted = deletedMessage(existing, input.ts);
    this.cachePutMessage(deleted);
    await this.store.putMessage(deleted);
  }

  async persistIncomingReaction(input: {
    id: string;
    reactions: Record<string, string[]>;
    ts: number;
  }): Promise<void> {
    return this.messageWrites.run(input.id, () => this.persistReactionNow(input), () => undefined);
  }

  private async persistReactionNow(input: { id: string; reactions: Record<string, string[]>; ts: number }): Promise<void> {
    if (!this.identity || !input.id) return;
    const epoch = this.roomEpoch;
    const existing = await this.getMessageById(input.id);
    if (epoch !== this.roomEpoch || !existing || existing.deleted) return;
    existing.reactions = WebPlatformBridge.cloneReactions(input.reactions);
    existing.updatedAt = input.ts;
    this.cachePutMessage(existing);
    await this.store.putMessage(existing);
  }

  async sendTyping(input: SendTypingInput): Promise<void> {
    if (!this.acceptsRoom(input.communityId)) return;
    const id = this.requireIdentity();
    const now = Date.now();
    const ev: PlatformEventMap['typing'] = {
      peerId: id.peerId,
      name: id.profile.name,
      channelId: input.channelId,
      communityId: input.communityId ?? null,
      toPeerId: input.toPeerId ?? null,
      typing: input.typing,
      ts: now,
    };
    this.postBus('typing', ev, input.toPeerId ?? null);

    if (input.toPeerId && this.libp2pNode?.isStarted()) {
      void this.libp2pNode.sendDirect(input.toPeerId, {
        kind: 'typing',
        protoVer: PROTOCOL_VERSION,
        channel_id: input.channelId,
        community_id: input.communityId ?? null,
        name: id.profile.name,
        typing: input.typing,
        ts: now,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Real-time WebRTC Signaling, Presence & Peer Networking
  // -------------------------------------------------------------------------
  async sendRtcSignal(input: SendRtcSignalInput): Promise<void> {
    if (!this.acceptsRoom(input.communityId)) return;
    const id = this.requireIdentity();
    const ev: PlatformEventMap['rtc-signal'] = {
      fromPeerId: id.peerId,
      communityId: input.communityId ?? null,
      data: input.data,
      ts: Date.now(),
    };
    this.postBus('rtc-signal', ev, input.toPeerId);

    if (this.libp2pNode?.isStarted()) {
      void this.libp2pNode.sendDirect(input.toPeerId, {
        kind: 'rtc_signal',
        protoVer: PROTOCOL_VERSION,
        community_id: input.communityId ?? null,
        data: input.data,
      });
    }

    const room = this.httpRoom;
    if (room && (!input.communityId || room.localId === input.communityId)) {
      const reply = await this.postInRoom(room, { action: 'signal', to: input.toPeerId, data: input.data });
      this.receiveHttpSignals(room, reply?.signals);
    }
  }

  async updateVoiceState(input: UpdateVoiceStateInput): Promise<PeerPresence> {
    // Media callbacks can finish after leave or after joining a different room.
    if (this.activeRoomId !== undefined && input.communityId !== this.activeRoomId) {
      return this.buildLocalPresence();
    }
    this.localVoiceState = { ...input };

    this.stateSeq += 1;
    const presence = this.buildLocalPresence();
    this.broadcastPresence();
    return presence;
  }

  async getPeers(communityId?: string | null): Promise<PeerPresence[]> {
    const all = Array.from(this.peers.values());
    if (communityId === undefined || communityId === null) {
      return all;
    }
    return all.filter((p) => p.communityId === communityId || p.communityId === null);
  }

  async dialPeer(multiaddr: string): Promise<void> {
    this.postBus('presence-req', {});
    const trimmed = multiaddr.trim();
    if (!trimmed) return;

    if (!BROWSER_MULTIADDR_RE.test(trimmed)) {
      this.recordError(
        `Rota direta indisponível no navegador para "${trimmed}" (TCP/UDP raw não suportado pelo browser; requer /ws, /wss, /webrtc ou /p2p-circuit).`
      );
      return;
    }

    const node = await this.ensureLibp2pNode();
    if (!node) {
      this.recordError('Não foi possível inicializar js-libp2p no navegador para discar o endereço.');
      return;
    }

    const result = await node.dialMultiaddr(trimmed);
    if (result.ok && result.peerId) {
      await this.store.putKnownPeer({
        peerId: result.peerId,
        addrs: [trimmed],
        lastSeen: Date.now(),
      });
      this.emitNetworkStatus('online');
    } else if (result.error) {
      this.recordError(result.error);
    }
  }

  // -------------------------------------------------------------------------
  // Behavior, Relay & Diagnostics
  // -------------------------------------------------------------------------
  async setRelayOptIn(_config: RelayConfig): Promise<RelayConfig> {
    // Browsers cannot act as raw libp2p Circuit Relay servers.
    this.relayConfig = {
      enabled: false,
      maxCircuits: 0,
      maxBandwidthKbps: 0,
    };
    return { ...this.relayConfig };
  }

  async getAppBehavior(): Promise<AppBehaviorConfig> {
    return { ...this.behavior };
  }

  async setAppBehavior(config: AppBehaviorConfig): Promise<AppBehaviorConfig> {
    this.behavior = {
      minimizeToTray: false,
      autostart: false,
      performanceMode: Boolean(config.performanceMode),
    };
    await this.store.set('behavior', this.behavior);
    return { ...this.behavior };
  }

  async getDiagnostics(): Promise<DiagnosticsSnapshot> {
    const id = this.requireIdentity();
    const diagByPeer = new Map<string, PeerConnectionDiagnostic>();

    for (const p of this.peers.values()) {
      diagByPeer.set(p.peerId, {
        peerId: p.peerId,
        name: p.name,
        transport: p.connectionType === 'relayed' ? 'relayed' : 'webrtc',
        direct: p.connectionType !== 'relayed',
        rttMs: p.rttMs,
        addrs: [],
      });
    }

    const libp2pPeers = this.libp2pNode?.getConnectedPeers() ?? [];
    for (const lp of libp2pPeers) {
      const existing = diagByPeer.get(lp.peerId);
      if (existing) {
        existing.addrs = lp.addrs;
      } else {
        diagByPeer.set(lp.peerId, {
          peerId: lp.peerId,
          name: lp.peerId.slice(0, 12),
          transport: lp.transport,
          direct: lp.direct,
          rttMs: null,
          addrs: lp.addrs,
        });
      }
    }

    const peerList = Array.from(diagByPeer.values());
    const directConnections = peerList.filter((p) => p.direct).length;
    const relayedConnections = peerList.length - directConnections;
    const listenAddrs = this.libp2pNode?.getListenAddrs() ?? [];
    const libp2pActive = Boolean(this.libp2pNode?.isStarted());

    return {
      platform: 'web',
      localPeerId: id.peerId,
      listenAddrs,
      externalAddrs: [],
      natStatus: 'unknown',
      mdnsActive: false,
      dhtPeersCount: 0,
      connectedPeersCount: peerList.length,
      directConnections,
      relayedConnections,
      relayOptIn: { ...this.relayConfig },
      alternateRoutesAvailable: libp2pActive || Boolean(this.signalEndpoint && this.httpAvailable),
      processRamMb: sampleWebMemoryMbLocal(),
      processCpuPct: null,
      uptimeSecs: Math.floor((Date.now() - this.startedAt) / 1000),
      peers: peerList,
      recentErrors: [...this.recentErrors],
    };
  }

  async sendNativeNotification(input: NativeNotificationInput): Promise<void> {
    if (typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;

    const notifOpts: NotificationOptions = { body: input.body };

    // On Chrome Android / PWA with active Service Worker, `new Notification()` throws TypeError: Illegal constructor.
    if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      navigator.serviceWorker.controller
    ) {
      try {
        const reg = await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(input.title, notifOpts);
          return;
        }
      } catch (err) {
        this.recordError(`SW Notification failed: ${String(err)}`);
      }
    }

    try {
      new Notification(input.title, notifOpts);
    } catch (err) {
      this.recordError(`Notification failed: ${String(err)}`);
    }
  }

  async triggerReconnect(): Promise<void> {
    this.emitNetworkStatus('reconnecting');
    this.broadcastPresence();
    this.postBus('presence-req', {});
    if (this.activeRoomId) {
      void this.ensureLibp2pNode();
    }
    if (this.httpRoom) await this.pollHttpRoom(this.httpRoom);
    this.emitNetworkStatus('online');
  }
}

export function createWebBridge(options?: WebBridgeOptions): PlatformBridge {
  return new WebPlatformBridge(options);
}
