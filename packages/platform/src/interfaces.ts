// PlatformBridge — Frozen Runtime Contract between @ridisc/ui and Platform Adapters
// Pure TypeScript boundary with zero desktop-SDK imports so @ridisc/ui and @ridisc/web remain 100% browser-clean.

import type {
  AppBehaviorConfig,
  ChatAudioPayload,
  ChatFileMeta,
  ChatMessage,
  ChatReplyRef,
  CommunitySummary,
  DiagnosticsSnapshot,
  GameModeEvent,
  GlobalHotkeyEvent,
  LocalIdentityInfo,
  LocalProfile,
  MessageDeletedEvent,
  MessageReactionEvent,
  NetworkStatusEvent,
  PeerOfflineEvent,
  PeerPresence,
  RelayConfig,
  RendezvousPacketEvent,
  RtcSignalEvent,
  RtcSignalPayload,
  SystemResumedEvent,
  TrayActionEvent,
  TypingEvent,
} from '@ridisc/protocol';

export type Unsubscribe = () => void;

export interface UpdateProfileInput {
  name?: string;
  color?: string;
  avatar?: string | null;
}

export interface ListMessagesQuery {
  channelId: string;
  communityId?: string | null;
  dmPeerId?: string | null;
  beforeTs?: number | null;
  /** Exclusive cursor within a timestamp. Omit for strictly older timestamps. */
  beforeId?: string | null;
  limit?: number;
}

export interface SearchMessagesQuery {
  query: string;
  channelId?: string | null;
  communityId?: string | null;
  dmPeerId?: string | null;
  limit?: number;
}

export interface SendChatMessageInput {
  id?: string;
  channelId: string;
  communityId?: string | null;
  toPeerId?: string | null;
  text?: string;
  image?: string | null;
  audio?: ChatAudioPayload | null;
  file?: ChatFileMeta | null;
  replyTo?: ChatReplyRef | null;
}

export interface DeleteChatMessageInput {
  id: string;
  channelId: string;
  communityId?: string | null;
  toPeerId?: string | null;
}

export interface ToggleReactionInput {
  id: string;
  channelId: string;
  communityId?: string | null;
  toPeerId?: string | null;
  emoji: string;
  /** Optional explicit desired state for idempotent persistence (true = add, false = remove). */
  active?: boolean;
}

export interface SendTypingInput {
  channelId: string;
  communityId?: string | null;
  toPeerId?: string | null;
  typing: boolean;
}

export interface SendRtcSignalInput {
  toPeerId: string;
  communityId?: string | null;
  data: RtcSignalPayload;
}

export interface UpdateVoiceStateInput {
  communityId: string | null;
  voiceChannel: string | null;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  cameraOn?: boolean;
  micAvailable: boolean;
}

export interface NativeNotificationInput {
  title: string;
  body: string;
}

export interface NativeScreenSource {
  id: string;
  index: number;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  primary: boolean;
}

export interface NativeWindowSource {
  id: string;
  hwnd: number;
  title: string;
  width: number;
  height: number;
}

export interface StartNativeScreenInput {
  screenIndex?: number;
  windowHwnd?: number | null;
  maxWidth?: number;
  maxHeight?: number;
  fps?: number;
  includeAudio?: boolean;
}

export interface NativeScreenSession {
  width: number;
  height: number;
  fps: number;
  backend: 'dxgi' | 'gdi' | 'window-print' | 'window-gdi' | string;
  hasAudio: boolean;
  audioSampleRate: number;
  audioChannels: number;
  streamUrl?: string | null;
  pixelFormat?: 'nv12' | 'i420' | 'bgra';
}

export interface NativeMediaServerInfo {
  baseUrl: string;
  token: string;
}

export interface StageNativeMediaChunkInput {
  mediaId: string;
  name: string;
  mime: string;
  append: boolean;
  finalize: boolean;
  dataB64: string;
}

export interface NativeVideoMeta {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  hasAudio: boolean;
}

export interface StartNativeVideoPlaybackInput {
  mediaId: string;
  startSec: number;
  maxWidth: number;
}

export interface GpuAdapterSummary {
  name: string;
  vendorId: number;
  deviceId: number;
  vendor: 'amd' | 'nvidia' | 'intel' | 'microsoft' | 'other' | string;
  dedicatedVramMb: number;
  luidLow: number;
  luidHigh: number;
  isIntegrated: boolean;
}

export interface CodecCapability {
  codec: 'h264' | 'vp9' | 'av1' | string;
  hwAvailable: boolean;
  swAvailable: boolean;
  zeroCopyVram: boolean;
  maxFps: number;
  supportsHdr10: boolean;
  encoderName: string | null;
  backendId: string | null;
}

export interface HardwareEncoderProbe {
  amfAvailable: boolean;
  amfDllPath: string | null;
  nvencAvailable?: boolean;
  qsvAvailable?: boolean;
  mfHwAvailable: boolean;
  mfSwAvailable?: boolean;
  mfEncoderName: string | null;
  gpuAdapterName: string | null;
  gpuVendorId: number;
  gpuDeviceId: number;
  preferredTier:
    | 'amf-zero-copy'
    | 'nvenc-zero-copy'
    | 'qsv-zero-copy'
    | 'mf-hw-zero-copy'
    | 'mf-sw-native'
    | 'fallback-webview2'
    | string;
  selectedBackend?: string | null;
  zeroCopyVram: boolean;
  supports4k60: boolean;
  multiGpuCount?: number;
  isIntegratedGpu?: boolean;
  adapters?: GpuAdapterSummary[];
  supportedCodecs?: CodecCapability[];
  maxSupportedFps?: number;
  hdrSupported?: boolean;
  recommendedCodec?: string;
}

export interface NativeBroadcastStartInput {
  screenIndex?: number;
  windowHwnd?: number | null;
  maxWidth: number;
  maxHeight: number;
  fps: number;
  bitrateBps: number;
  includeAudio: boolean;
  contentHint?: 'motion' | 'detail';
  iceServers?: RTCIceServer[];
  codec?: 'auto' | 'h264' | 'vp9' | 'av1' | string;
  hdr?: boolean;
  allowHighFps?: boolean;
  dynamicResolution?: boolean;
  adaptivePlayout?: boolean;
  captureBackend?: 'auto' | 'dxgi' | 'wgc' | 'gdi' | string;
  viewerCodecs?: string[][];
}

export interface NativeBroadcastSession {
  sessionId: string;
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
  backend: string;
  encoderName: string;
  zeroCopyVram: boolean;
  hasAudio: boolean;
  nativeAudioInRtc?: boolean;
  audioSampleRate: number;
  audioChannels: number;
  audioStreamUrl?: string | null;
  codec?: string;
  colorSpace?: string;
  captureBackend?: string;
  dynamicResolution?: boolean;
  adaptivePlayout?: boolean;
  negotiatedReason?: string;
}

export interface NativeRtcOfferResult {
  peerId: string;
  sdp: string;
}

export interface NativePeerRtcStats {
  peerId: string;
  connected: boolean;
  rttMs: number | null;
  txKbps: number;
  egressBweKbps: number | null;
  pliCount: number;
  nackCount: number;
  packetsSent: number;
  rtpSendMs: number;
}

export interface NativeBroadcastEndedEvent {
  sessionId: string;
  reason: string;
}

export interface NativeBroadcastStats {
  active: boolean;
  sourceClosed?: boolean;
  mode:
    | 'native-gpu-zero-copy'
    | 'native-hw-staging'
    | 'native-sw-cpu'
    | 'fallback-webview2'
    | 'source-closed'
    | string;
  encoderName: string;
  backend: string;
  zeroCopyVram: boolean;
  width: number;
  height: number;
  fps: number;
  targetFps: number;
  bitrateKbps: number;
  captureMs: number;
  gpuScaleMs: number;
  hwEncodeMs: number;
  rtpSendMs: number;
  framesEncoded: number;
  keyframesEncoded: number;
  codec?: string;
  colorSpace?: string;
  captureBackend?: string;
  contentProfile?: string;
  motionScore?: number;
  playoutDelayMs?: number;
  dynamicResolution?: boolean;
  adaptivePlayout?: boolean;
  peers: NativePeerRtcStats[];
}

export interface PlatformEventMap {
  'peer-updated': PeerPresence;
  'peer-offline': PeerOfflineEvent;
  'message': ChatMessage;
  'message-deleted': MessageDeletedEvent;
  'message-reaction': MessageReactionEvent;
  'typing': TypingEvent;
  'rtc-signal': RtcSignalEvent;
  'rendezvous-packet': RendezvousPacketEvent;
  'community-updated': CommunitySummary;
  'network-status': NetworkStatusEvent;
  'tray-action': TrayActionEvent;
  'native-broadcast-ended': NativeBroadcastEndedEvent;
  'global-hotkey': GlobalHotkeyEvent;
  'game-mode': GameModeEvent;
  'system-resumed': SystemResumedEvent;
}

export type PlatformEventName = keyof PlatformEventMap;

export interface JoinPasswordRoomOptions {
  ownerPeerId?: string;
  ownerPublicKeyHex?: string;
  isOwner?: boolean;
}

export interface PlatformBridge {
  readonly platform: 'desktop' | 'web';

  init(): Promise<LocalIdentityInfo>;
  destroy(): Promise<void>;

  on<K extends PlatformEventName>(
    event: K,
    handler: (payload: PlatformEventMap[K]) => void
  ): Unsubscribe;

  // Identity & Profile
  getIdentity(): Promise<LocalIdentityInfo>;
  updateProfile(input: UpdateProfileInput): Promise<LocalProfile>;
  exportIdentity(password: string): Promise<string>;
  importIdentity(backupJson: string, password: string): Promise<LocalIdentityInfo>;
  signRoomAuthPayload(payload: string): Promise<string>;

  // Password Rooms
  listCommunities(): Promise<CommunitySummary[]>;
  probeRoomByPassword(password: string, timeoutMs?: number): Promise<boolean>;
  joinCommunityByPassword(
    password: string,
    roomName?: string,
    options?: JoinPasswordRoomOptions
  ): Promise<CommunitySummary>;
  leaveAndPurgeRoom?(communityId?: string | null): Promise<void>;

  // Messaging & Typing
  listMessages(query: ListMessagesQuery): Promise<ChatMessage[]>;
  searchMessages?(query: SearchMessagesQuery): Promise<ChatMessage[]>;
  sendChatMessage(input: SendChatMessageInput): Promise<ChatMessage>;
  deleteChatMessage(input: DeleteChatMessageInput): Promise<void>;
  toggleReaction(input: ToggleReactionInput): Promise<ChatMessage | null>;
  sendTyping(input: SendTypingInput): Promise<void>;
  persistIncomingMessage?(msg: ChatMessage): Promise<void>;
  persistIncomingDelete?(input: { id: string; deletedBy: string; ts: number }): Promise<void>;
  persistIncomingReaction?(input: {
    id: string;
    reactions: Record<string, string[]>;
    ts: number;
  }): Promise<void>;

  // Real-time WebRTC Signaling, Presence & Peer Networking
  sendRtcSignal(input: SendRtcSignalInput): Promise<void>;
  subscribeRendezvousTopic?(topic: string): Promise<void>;
  unsubscribeRendezvousTopic?(topic: string): Promise<void>;
  publishRendezvousPacket?(topic: string, payloadB64: string): Promise<number>;
  updateVoiceState(input: UpdateVoiceStateInput): Promise<PeerPresence>;
  getPeers(communityId?: string | null): Promise<PeerPresence[]>;
  dialPeer(multiaddr: string): Promise<void>;

  // Desktop Behavior, Voluntary Relay & Diagnostics
  setRelayOptIn(config: RelayConfig): Promise<RelayConfig>;
  getAppBehavior(): Promise<AppBehaviorConfig>;
  setAppBehavior(config: AppBehaviorConfig): Promise<AppBehaviorConfig>;
  getDiagnostics(): Promise<DiagnosticsSnapshot>;
  sendNativeNotification(input: NativeNotificationInput): Promise<void>;
  triggerReconnect(): Promise<void>;
  syncGlobalHotkeys?(hotkeys: string[]): Promise<number>;

  // Native Desktop Screen & Window Capture (DXGI / GDI / PrintWindow + WASAPI loopback on Windows)
  listNativeScreens?(): Promise<NativeScreenSource[]>;
  listNativeWindows?(): Promise<NativeWindowSource[]>;
  startNativeScreenCapture?(input: StartNativeScreenInput): Promise<NativeScreenSession>;
  readNativeScreenFrame?(lastSeq: number): Promise<ArrayBuffer>;
  readNativeScreenAudio?(): Promise<ArrayBuffer>;
  stopNativeScreenCapture?(): Promise<void>;

  // Native Desktop Media Bridge (Pure Tauri IPC + Loopback HTTP 206 + Media Foundation + WIC)
  getNativeMediaServerInfo?(): Promise<NativeMediaServerInfo>;
  stageNativeMediaChunk?(input: StageNativeMediaChunkInput): Promise<number>;
  getNativeVideoThumb?(mediaId: string): Promise<ArrayBuffer>;
  decodeNativeImagePng?(mediaId: string): Promise<ArrayBuffer>;
  getNativeVideoMeta?(mediaId: string): Promise<NativeVideoMeta>;
  getNativeVideoAudioWav?(mediaId: string): Promise<ArrayBuffer>;
  startNativeVideoPlayback?(input: StartNativeVideoPlaybackInput): Promise<number>;
  readNativeVideoFrames?(sessionId: number): Promise<ArrayBuffer>;
  stopNativeVideoPlayback?(sessionId: number): Promise<void>;
  openNativeMediaExternal?(mediaId: string): Promise<void>;
  setWindowFullscreen?(fullscreen: boolean): Promise<boolean>;

  // Native GPU Zero-Copy Streaming Engine (AMD AMF / MF HW MFT + Rust str0m WebRTC)
  probeNativeHwEncoders?(): Promise<HardwareEncoderProbe>;
  nativeRtcStartBroadcast?(input: NativeBroadcastStartInput): Promise<NativeBroadcastSession>;
  nativeRtcAddPeer?(input: {
    peerId: string;
    sessionId?: string;
    iceServers?: RTCIceServer[];
  }): Promise<NativeRtcOfferResult>;
  nativeRtcAcceptAnswer?(input: { peerId: string; sessionId?: string; sdp: string }): Promise<void>;
  nativeRtcAddIceCandidate?(input: { peerId: string; sessionId?: string; candidate: string }): Promise<void>;
  nativeRtcRemovePeer?(input: { peerId: string; sessionId?: string }): Promise<void>;
  nativeRtcRequestKeyframe?(input?: { peerId?: string }): Promise<void>;
  nativeRtcGetStats?(): Promise<NativeBroadcastStats>;
  nativeRtcStopBroadcast?(): Promise<void>;
}
