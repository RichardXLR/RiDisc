// Shared types, presets, and constants for the WebRTC P2P Mesh Engine.

import { isValidAvatarUrl, MAX_NAME_LEN } from '../utils.js';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isSafeHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value);
}

export function sanitizeRtcColor(value: unknown, fallback = '#5865f2'): string {
  return isSafeHexColor(value) ? value : fallback;
}

export function sanitizeRtcName(value: unknown, fallback = 'Usuário'): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LEN);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function sanitizeRtcAvatar(value: unknown, fallback: string | null = null): string | null {
  if (value === null) return null;
  if (value === undefined) return fallback;
  return isValidAvatarUrl(value) ? value : fallback;
}

export function mergeSafePeerProfile(
  peerId: string,
  base: RTCPeerProfile,
  incoming: Partial<RTCPeerProfile>,
  nextStateSeq: number
): RTCPeerProfile {
  return {
    peerId,
    name: incoming.name !== undefined ? sanitizeRtcName(incoming.name, base.name) : base.name,
    color: incoming.color !== undefined ? sanitizeRtcColor(incoming.color, base.color) : base.color,
    avatar:
      incoming.avatar !== undefined ? sanitizeRtcAvatar(incoming.avatar, base.avatar) : base.avatar,
    voiceChannel:
      incoming.voiceChannel !== undefined
        ? typeof incoming.voiceChannel === 'string' && incoming.voiceChannel.length <= 96
          ? incoming.voiceChannel
          : null
        : base.voiceChannel,
    muted: incoming.muted !== undefined ? Boolean(incoming.muted) : base.muted,
    deafened: incoming.deafened !== undefined ? Boolean(incoming.deafened) : base.deafened,
    screenSharing:
      incoming.screenSharing !== undefined ? Boolean(incoming.screenSharing) : base.screenSharing,
    cameraOn:
      incoming.cameraOn !== undefined ? Boolean(incoming.cameraOn) : Boolean(base.cameraOn),
    micAvailable:
      incoming.micAvailable !== undefined ? Boolean(incoming.micAvailable) : base.micAvailable,
    stateSeq: nextStateSeq,
  };
}

export interface ScreenPresetConfig {
  label: string;
  width: number;
  height: number;
  frameRate: number;
  minFrameRate?: number;
  maxBitrate: number;
  degradation: RTCDegradationPreference;
}

export const SCREEN_PRESETS: Record<string, ScreenPresetConfig> = {
  fast: {
    label: '720p · 60fps (Zero Delay · Qualidade Excepcional)',
    width: 1280,
    height: 720,
    frameRate: 60,
    minFrameRate: 30,
    maxBitrate: 5_000_000,
    degradation: 'maintain-resolution',
  },
};

export const DESKTOP_SCREEN_PRESETS: Record<string, ScreenPresetConfig> = {
  fast: {
    label: '720p · 60fps (Ultra Rápido · Menor MS)',
    width: 1280,
    height: 720,
    frameRate: 60,
    minFrameRate: 30,
    maxBitrate: 5_000_000,
    degradation: 'maintain-resolution',
  },
  fhd: {
    label: '1080p · 60fps (Full HD · Zero Delay)',
    width: 1920,
    height: 1080,
    frameRate: 60,
    minFrameRate: 30,
    maxBitrate: 9_000_000,
    degradation: 'maintain-resolution',
  },
  qhd: {
    label: '1440p · 60fps (Quad HD · Alta Nitidez)',
    width: 2560,
    height: 1440,
    frameRate: 60,
    minFrameRate: 30,
    maxBitrate: 13_000_000,
    degradation: 'maintain-resolution',
  },
  uhd: {
    label: '4K · 60fps (Ultra HD · Máxima Nitidez)',
    width: 3840,
    height: 2160,
    frameRate: 60,
    minFrameRate: 30,
    maxBitrate: 18_000_000,
    degradation: 'maintain-resolution',
  },
};

export interface RTCPeerProfile {
  peerId: string;
  name: string;
  color: string;
  avatar: string | null;
  voiceChannel: string | null;
  muted: boolean;
  deafened: boolean;
  screenSharing: boolean;
  cameraOn?: boolean;
  micAvailable: boolean;
  stateSeq: number;
}

export interface AdaptiveQualityState {
  degraded: boolean;
  videoScale: number;
  maxVideoKbps: number;
}

export interface RTCSignalEnvelope {
  from: string;
  data: Record<string, unknown>;
  profile?: Partial<RTCPeerProfile>;
}

export interface RTCSignalingTransport {
  sendSignal(toPeerId: string, data: Record<string, unknown>): void | Promise<void>;
  setP2PCount?(count: number): void;
  boost?(durationMs?: number): void;
}

export interface NativeStreamSignalPayload {
  type: 'native-stream-signal';
  action: 'offer' | 'answer' | 'candidate' | 'stop' | 'keyframe' | 'fallback-needed' | 'request-offer';
  sessionId: string;
  sdp?: string;
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  encoderName?: string;
  zeroCopyVram?: boolean;
  reason?: string;
}

export type StreamPipelineKind =
  | 'native-gpu-zero-copy'
  | 'native-hw-staging'
  | 'native-sw-cpu'
  | 'fallback-webview2';

export interface RTCLiveStreamStats {
  videoKbps: number;
  audioKbps: number;
  fps: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  playoutDelayMs?: number | null;
  jitterMs?: number | null;
  encodeDelayMs?: number | null;
  decodeDelayMs?: number | null;
  packetSendDelayMs?: number | null;
  jitterBufferDelayMs?: number | null;
  oneWayNetworkMs?: number | null;
  estimatedE2eMs?: number | null;
  framesDecoded?: number | null;
  framesDropped?: number | null;
  packetLossPct?: number | null;
  encoderImpl?: string | null;
  decoderImpl?: string | null;
  hwAccelerated?: boolean | null;
  qualityLimitationReason?: string | null;
  streamPipeline?: StreamPipelineKind | null;
  zeroCopyVram?: boolean | null;
  captureMs?: number | null;
  gpuScaleMs?: number | null;
  rtpSendMs?: number | null;
  renderDelayMs?: number | null;
  pliCount?: number | null;
  nackCount?: number | null;
}

export interface RTCPeerDiagnostic {
  peerId: string;
  name: string;
  connectionState: string;
  dcState: string;
  rttMs: number | null;
  candidateType: string;
  audioKbps: number;
  videoKbps: number;
  videoFps: number | null;
  audioCodec: string | null;
  videoCodec: string | null;
  jitterMs: number | null;
  packetLossPct: number | null;
  audioPlayoutDelayMs?: number | null;
  videoPlayoutDelayMs?: number | null;
  encodeDelayMs?: number | null;
  decodeDelayMs?: number | null;
  packetSendDelayMs?: number | null;
  jitterBufferDelayMs?: number | null;
  oneWayNetworkMs?: number | null;
  estimatedE2eMs?: number | null;
  framesDropped?: number | null;
  encoderImpl?: string | null;
  decoderImpl?: string | null;
  hwAccelerated?: boolean | null;
  qualityLimitationReason?: string | null;
  signalingPath?: 'p2p-dc' | 'rendezvous';
  streamPipeline?: StreamPipelineKind | null;
  zeroCopyVram?: boolean | null;
  renderDelayMs?: number | null;
}

export interface RTCMeshOptions {
  localPeerId: string;
  signaling: RTCSignalingTransport;
  getLocalProfile: () => RTCPeerProfile;
  getRecentMessages?: (remotePeerId: string) => unknown[];
  onDataMessage?: (fromPeerId: string, msg: Record<string, unknown>) => void;
  onNativeStreamSignal?: (fromPeerId: string, msg: NativeStreamSignalPayload) => void;
  onPeerStateChange?: (peerId: string, profile: RTCPeerProfile | null) => void;
  onRemoteVoiceStream?: (peerId: string, stream: MediaStream | null) => void;
  onRemoteScreenStream?: (peerId: string, stream: MediaStream | null) => void;
  onRemoteCameraStream?: (peerId: string, stream: MediaStream | null) => void;
  onRemoteWatchPartyStream?: (peerId: string, stream: MediaStream | null) => void;
  onWatchPartyStreamRequested?: (peerId: string) => void;
  onPeerDataChannelOpen?: (peerId: string) => void;
  onPeerConnectionChange?: (peerId: string, state: string, rttMs: number | null) => void;
  onIceCandidateError?: (peerId: string, errorCode: number, url: string, errorText: string) => void;
  onFileData?: (peerId: string, data: ArrayBuffer) => void;
  /** A closed binary channel can be retried while the control channel is still alive. */
  onFileChannelClose?: (peerId: string, reason?: 'peer-removed') => void;
  customIceServers?: RTCIceServer[];
  /** When true (e.g. Windows Desktop WebView2), prioritize royalty-free VP8/VP9 above H.264 so Web -> App video always decodes cleanly. */
  preferRoyaltyFreeVideo?: boolean;
}

export interface TaggedMediaStreamTrack extends MediaStreamTrack {
  _lcStreamId?: string;
  _lcMid?: string | null;
  _lcIsScreenAudio?: boolean;
  _lcIsWatchPartyAudio?: boolean;
}

export interface ExtendedRtpReceiver extends RTCRtpReceiver {
  playoutDelayHint?: number;
}

export interface ExtendedRtpEncodingParameters extends RTCRtpEncodingParameters {
  networkPriority?: RTCPriorityType;
  scalabilityMode?: string;
}

export interface DeltaKbpsEntry {
  bytes: number;
  ts: number;
  kbps: number;
}

export interface DeltaFpsEntry {
  frames: number;
  ts: number;
  fps: number | null;
}

export interface DeltaPlayoutEntry {
  delaySec: number;
  emittedCount: number;
  delayMs: number | null;
}

export interface DeltaRatioEntry {
  totalSec: number;
  count: number;
  valueMs: number | null;
}

export interface DeltaPacketLossEntry {
  packets: number;
  lost: number;
  lossPct: number | null;
}

export interface DeltaCountEntry {
  count: number;
  delta: number;
}

export type StatsCacheEntry =
  | DeltaKbpsEntry
  | DeltaFpsEntry
  | DeltaPlayoutEntry
  | DeltaRatioEntry
  | DeltaPacketLossEntry
  | DeltaCountEntry;

export interface PacketLossEntry {
  packets: number;
  lost: number;
}

export type VideoCodecUsage = 'screen' | 'camera';

export interface PeerEntry {
  peerId: string;
  polite: boolean;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  fileDc: RTCDataChannel | null;
  pingDc: RTCDataChannel | null;
  liveDc: RTCDataChannel | null;
  profile: RTCPeerProfile;
  makingOffer: boolean;
  needsNegotiation: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingCandidates: RTCIceCandidateInit[];
  remoteIceUfrags: Set<string>;
  signalQueue: Promise<void>;
  offerSentAt: number;
  offerRetryCount: number;
  senders: {
    voiceAudio: RTCRtpSender | null;
    screenVideo: RTCRtpSender | null;
    screenAudio: RTCRtpSender | null;
    cameraVideo: RTCRtpSender | null;
    watchPartyVideo: RTCRtpSender | null;
    watchPartyAudio: RTCRtpSender | null;
  };
  boundStreamIds: {
    voiceAudio: string | null;
    screenVideo: string | null;
    screenAudio: string | null;
    cameraVideo: string | null;
    watchPartyVideo: string | null;
    watchPartyAudio: string | null;
  };
  lastSentMediaMetaKey: string;
  remoteMeta: {
    voiceStreamId: string | null;
    screenStreamId: string | null;
    screenAudioStreamId?: string | null;
    cameraStreamId: string | null;
    watchPartyStreamId?: string | null;
    watchPartyAudioStreamId?: string | null;
    voiceMid?: string | null;
    screenVideoMid?: string | null;
    screenAudioMid?: string | null;
    cameraMid?: string | null;
    watchPartyVideoMid?: string | null;
    watchPartyAudioMid?: string | null;
    screenPreset?: string | null;
    seq: number;
  };
  remoteVoiceStream: MediaStream | null;
  remoteScreenStream: MediaStream | null;
  remoteCameraStream: MediaStream | null;
  remoteWatchPartyStream: MediaStream | null;
  diagStatsCache: Map<string, StatsCacheEntry>;
  liveStatsCache: Map<string, StatsCacheEntry>;
  adaptivePacketCache: Map<string, PacketLossEntry>;
  rttMs: number | null;
  lastIceRttAt: number;
  baselineRttMs: number | null;
  connectionState: string;
  iceRestartCount: number;
  lastIceRestartAt: number;
  relayUpgradeAttempts: number;
  lastRelayUpgradeAt: number;
  connectedSince: number;
  createdAt: number;
  lastSelfHealAt: number;
  failedSince: number;
  rebuildCount: number;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  lastSignalingPath: 'p2p-dc' | 'rendezvous';
  remoteOfferedVideoMaxKbps: number;
  remoteH264Decode: boolean | null;
  nativeStreamPc: RTCPeerConnection | null;
  nativeStreamSessionId: string | null;
  nativeRemoteVideoTrack: MediaStreamTrack | null;
  nativeRemoteAudioTrack: MediaStreamTrack | null;
  nativeStreamMeta: {
    encoderName: string | null;
    zeroCopyVram: boolean;
    width: number | null;
    height: number | null;
    fps: number | null;
    codec?: string | null;
  } | null;
  nativePendingCandidates: RTCIceCandidateInit[];
  nativeConnectTimer: ReturnType<typeof setTimeout> | null;
}

export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export const OPUS_ULTRA_HD_PARAMS: Readonly<Record<string, string>> = {
  minptime: '10',
  ptime: '10',
  useinbandfec: '0',
  usedtx: '0',
  maxplaybackrate: '48000',
  maxaveragebitrate: '256000',
  cbr: '0',
};

export const VIDEO_BITRATE_PARAMS: Readonly<Record<string, string>> = {
  'x-google-start-bitrate': '3000',
  'x-google-min-bitrate': '600',
  'x-google-max-bitrate': '5200',
};

export function getVideoBitrateParamsForKbps(
  maxVideoKbps = 5200
): Readonly<Record<string, string>> {
  const maxKbps = Math.max(5200, Math.min(20_000, Math.round(Number(maxVideoKbps) || 5200)));
  if (maxKbps >= 18_500) {
    return {
      'x-google-start-bitrate': '8000',
      'x-google-min-bitrate': '2500',
      'x-google-max-bitrate': String(maxKbps),
    };
  }
  if (maxKbps >= 13_000) {
    return {
      'x-google-start-bitrate': '6500',
      'x-google-min-bitrate': '1800',
      'x-google-max-bitrate': String(maxKbps),
    };
  }
  if (maxKbps >= 9_500) {
    return {
      'x-google-start-bitrate': '4500',
      'x-google-min-bitrate': '1200',
      'x-google-max-bitrate': String(maxKbps),
    };
  }
  return {
    'x-google-start-bitrate': '3000',
    'x-google-min-bitrate': '600',
    'x-google-max-bitrate': String(maxKbps),
  };
}
