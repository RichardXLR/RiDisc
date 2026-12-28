// WebRTC P2P Mesh Engine with W3C Perfect Negotiation (TypeScript strict)
// Preserves 100% of RiDisc media optimizations:
// - Fullband 48kHz Opus 10ms Real Low-Latency (a=ptime:10, a=maxptime:10, 256 kbps, Mono/Stereo switch)
// - 60fps Hardware-Accelerated Screen Sharing (H264 Baseline 42e0/4200 #1, L1T1 zero temporal delay, 0ms playout delay)
// - In-band P2P DataChannel SDP/ICE signaling (0-15ms mid-call renegotiation) with automatic external fallback
// - Dedicated binary DataChannel ('litecord-file') for up to 4 GiB P2P transfers
// - Real-time delta-based WebRTC telemetry (latency, jitter, playout delay, packet loss, bitrate, fps, codecs)

import { detectLocalVideoDecoderCapabilities } from './capabilities.js';
import {
  DEFAULT_ICE_SERVERS,
  DESKTOP_SCREEN_PRESETS,
  SCREEN_PRESETS,
  getVideoBitrateParamsForKbps,
  mergeSafePeerProfile,
  sanitizeRtcAvatar,
  sanitizeRtcColor,
  sanitizeRtcName,
  type AdaptiveQualityState,
  type ExtendedRtpEncodingParameters,
  type ExtendedRtpReceiver,
  type NativeStreamSignalPayload,
  type PeerEntry,
  type RTCLiveStreamStats,
  type RTCMeshOptions,
  type RTCPeerDiagnostic,
  type RTCPeerProfile,
  type RTCSignalEnvelope,
  type RTCSignalingTransport,
  type ScreenPresetConfig,
  type StatsCacheEntry,
  type TaggedMediaStreamTrack,
} from './rtc/types.js';
import {
  applyVideoCodecPreferences,
  enhanceSdp,
  extractSdpVideoMaxKbps,
} from './rtc/sdp.js';
import {
  collectLocalScreenLiveStats,
  collectPeerDiagnostic,
  collectRemoteScreenLiveStats,
  computeDeltaCount,
  computeDeltaFps,
  computeDeltaKbps,
  computeDeltaPacketLossPct,
  computeDeltaRatioMs,
  computePlayoutDelayMs,
  inferHwAccelerated,
  resolveCodecName,
} from './rtc/stats.js';

export {
  DESKTOP_SCREEN_PRESETS,
  SCREEN_PRESETS,
  getVideoBitrateParamsForKbps,
  type AdaptiveQualityState,
  type NativeStreamSignalPayload,
  type RTCLiveStreamStats,
  type RTCMeshOptions,
  type RTCPeerDiagnostic,
  type RTCPeerProfile,
  type RTCSignalEnvelope,
  type RTCSignalingTransport,
  type ScreenPresetConfig,
} from './rtc/types.js';
export {
  PLAYOUT_DELAY_EXTMAP_URI,
  applyVideoCodecPreferences,
  enhanceAudioSection,
  enhanceSdp,
  enhanceVideoSection,
  extractSdpVideoMaxKbps,
  getPreferredVideoCodecs,
  mergeFmtpParams,
  rankVideoCodec,
} from './rtc/sdp.js';
export {
  computeDeltaCount,
  computeDeltaFps,
  computeDeltaKbps,
  computeDeltaPacketLossPct,
  computeDeltaRatioMs,
  computePlayoutDelayMs,
  formatCodecName,
  inferHwAccelerated,
} from './rtc/stats.js';

const OFFER_WATCHDOG_BACKOFF_MS: readonly number[] = [1800, 3500, 6000, 9000, 12000];
const CONNECTED_OFFER_GRACE_MS = 2500;
const ICE_DISCONNECT_RESTART_MS = 4500;
const ICE_RESTART_COOLDOWN_RESET_MS = 60_000;
const MAX_PENDING_ICE_CANDIDATES = 128;

const VOICE_PLAYOUT_DELAY_SEC = 0;
const SCREEN_PLAYOUT_DELAY_SEC = 0;
const CAMERA_PLAYOUT_DELAY_SEC = 0;
const WATCH_PARTY_PLAYOUT_DELAY_SEC = 0;
const LIVE_DC_MAX_BUFFERED_BYTES = 16 * 1024;
const LIVE_DC_MAX_MESSAGE_BYTES = 32 * 1024;
const CAMERA_BASE_MAX_BITRATE = 1_500_000;
const CAMERA_MAX_FRAMERATE = 30;
const ADAPTIVE_SCALES: readonly number[] = [1, 1.5, 2];
const ADAPTIVE_BITRATE_FACTORS: readonly number[] = [1.0, 0.55, 0.28];
const DC_BACKPRESSURE_HIGH_WATER = 64 * 1024;
const DC_BACKPRESSURE_TIMEOUT_MS = 8000;
const ICE_RTT_FRESH_MS = 4000;
const QUEUEING_DELAY_STEP_DOWN_MS = 18;
const QUEUEING_DELAY_HOLD_MS = 8;
const RELAY_UPGRADE_MIN_CONNECTED_MS = 8_000;
const RELAY_UPGRADE_COOLDOWN_BASE_MS = 15_000;
const RELAY_UPGRADE_MAX_ATTEMPTS = 2;
function utf8ByteLength(text: string): number {
  let bytes = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function candidateUfrag(candidate: RTCIceCandidateInit): string | undefined {
  if (typeof candidate.usernameFragment === 'string' && candidate.usernameFragment) {
    return candidate.usernameFragment;
  }
  return typeof candidate.candidate === 'string'
    ? candidate.candidate.match(/\sufrag\s+(\S+)/)?.[1]
    : undefined;
}

function sdpIceUfrags(sdp = ''): Set<string> {
  return new Set(Array.from(sdp.matchAll(/^a=ice-ufrag:(\S+)/gm), match => match[1]!));
}

export class RTCMesh {
  readonly localPeerId: string;
  readonly signaling: RTCSignalingTransport;
  readonly getLocalProfile: () => RTCPeerProfile;
  readonly getRecentMessages?: (remotePeerId: string) => unknown[];
  readonly onDataMessage?: (fromPeerId: string, msg: Record<string, unknown>) => void;
  readonly onNativeStreamSignal?: (fromPeerId: string, msg: NativeStreamSignalPayload) => void;
  readonly onPeerStateChange?: (peerId: string, profile: RTCPeerProfile | null) => void;
  readonly onRemoteVoiceStream?: (peerId: string, stream: MediaStream | null) => void;
  readonly onRemoteScreenStream?: (peerId: string, stream: MediaStream | null) => void;
  readonly onRemoteCameraStream?: (peerId: string, stream: MediaStream | null) => void;
  readonly onRemoteWatchPartyStream?: (peerId: string, stream: MediaStream | null) => void;
  readonly onWatchPartyStreamRequested?: (peerId: string) => void;
  readonly onPeerDataChannelOpen?: (peerId: string) => void;
  readonly onPeerConnectionChange?: (peerId: string, state: string, rttMs: number | null) => void;
  readonly onFileData?: (peerId: string, data: ArrayBuffer) => void;
  readonly onFileChannelClose?: (peerId: string, reason?: 'peer-removed') => void;

  customIceServers: RTCIceServer[];
  preferRoyaltyFreeVideo: boolean;
  peers = new Map<string, PeerEntry>();
  private readonly deferredNegotiationPeers = new WeakSet<PeerEntry>();
  private readonly rebuiltPeers = new WeakMap<PeerEntry, PeerEntry>();
  private readonly screenStopped = new WeakSet<PeerEntry>();
  private readonly cameraStopped = new WeakSet<PeerEntry>();
  private readonly retiredBroadcasts = new WeakMap<PeerEntry, Set<string>>();
  private readonly nativeOffers = new WeakMap<RTCPeerConnection, string>();
  private readonly pendingTracks = new WeakMap<RTCRtpSender, MediaStreamTrack>();
  private readonly fileChannels = new WeakMap<PeerEntry, {
    channels: Set<RTCDataChannel>;
    waiters: Set<() => void>;
  }>();
  private readonly pendingDrains = new WeakMap<RTCDataChannel, Set<() => void>>();
  private readonly peerDecoderCodecs = new Map<string, ('h264' | 'vp9' | 'av1')[]>();
  private readonly lastScreenSelfHealAt = new Map<string, number>();
  private readonly lastWatchPartySelfHealAt = new Map<string, number>();
  localVoiceStream: MediaStream | null = null;
  localScreenStream: MediaStream | null = null;
  localCameraStream: MediaStream | null = null;
  localWatchPartyStream: MediaStream | null = null;
  localScreenPreset = 'fast';
  localScreenFpsOverride: number | null = null;
  localScreenContentHint: 'motion' | 'detail' | null = null;
  screenMobileSafe = false;
  voiceMono = true;
  voiceInbandFec = false;
  voiceMaxBitrate = 256_000;
  screenAudioMaxBitrate = 256_000;
  mediaMetaSeq = 0;
  private localStatsCache = new Map<string, StatsCacheEntry>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;
  private pendingLatencyTimers = new Set<ReturnType<typeof setTimeout>>();
  private timerTickCount = 0;
  private adaptiveStep = 0;
  private adaptiveGoodTicks = 0;
  private adaptiveStatsRunning = false;
  private fecLossTicks = 0;
  private fecCleanTicks = 0;
  private voiceAdaptiveBitrateBps: number | null = null;
  private externalRealtimeMediaActive = false;
  private peerAdmissionGate: ((peerId: string) => boolean) | null = null;
  private readonly lastScreenTrackDims = new WeakMap<RTCRtpSender, string>();
  private readonly suppressNegotiationNeededUntil = new WeakMap<PeerEntry, number>();
  readonly onIceCandidateError?: (peerId: string, errorCode: number, url: string, errorText: string) => void;

  constructor(opts: RTCMeshOptions) {
    this.localPeerId = opts.localPeerId;
    this.signaling = opts.signaling;
    this.getLocalProfile = opts.getLocalProfile;
    this.getRecentMessages = opts.getRecentMessages;
    this.onDataMessage = opts.onDataMessage;
    this.onNativeStreamSignal = opts.onNativeStreamSignal;
    this.onPeerStateChange = opts.onPeerStateChange;
    this.onRemoteVoiceStream = opts.onRemoteVoiceStream;
    this.onRemoteScreenStream = opts.onRemoteScreenStream;
    this.onRemoteCameraStream = opts.onRemoteCameraStream;
    this.onRemoteWatchPartyStream = opts.onRemoteWatchPartyStream;
    this.onWatchPartyStreamRequested = opts.onWatchPartyStreamRequested;
    this.onPeerDataChannelOpen = opts.onPeerDataChannelOpen;
    this.onPeerConnectionChange = opts.onPeerConnectionChange;
    this.onIceCandidateError = opts.onIceCandidateError;
    this.onFileData = opts.onFileData;
    this.onFileChannelClose = opts.onFileChannelClose;
    this.customIceServers = opts.customIceServers ?? [];
    this.preferRoyaltyFreeVideo = Boolean(opts.preferRoyaltyFreeVideo);
  }

  private ensurePingTimer(): void {
    if (this.pingTimer || this.destroyed || this.peers.size === 0) return;
    this.pingTimer = setInterval(() => {
      if (this.peers.size === 0) {
        this.stopPingTimer();
        return;
      }
      this.timerTickCount += 1;
      this.checkSignalingWatchdog();
      if (this.timerTickCount % 5 === 0) {
        this.refreshReceiverLatencyHints();
      }
      this.refreshIceRestartCooldowns();
      this.sendPings();
      void this.pollAdaptiveCongestion();
    }, 1000);
  }

  private stopPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleGuardedTimer(delayMs: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.pendingLatencyTimers.delete(t);
      fn();
    }, delayMs);
    this.pendingLatencyTimers.add(t);
  }

  /**
   * Asymmetric spike-resistant RTT estimator:
   * - Instant drop when a lower RTT arrives (never clings to stale high ms).
   * - Caps single-tick upward spikes on JS-timed SCTP DataChannel pings (+10ms max)
   *   and damps transient single-frame video-burst spikes (>20ms jump) on ICE UDP RTT.
   */
  smoothPeerRtt(prev: number | null, sample: number, fromSctpPing: boolean): number {
    const clean = Math.max(0, Math.round(sample));
    if (prev === null || !Number.isFinite(prev) || clean <= prev) {
      return clean;
    }
    if (fromSctpPing) {
      return Math.min(clean, prev + 10);
    }
    if (clean - prev > 20) {
      return Math.round(prev * 0.75 + clean * 0.25);
    }
    return clean;
  }

  getIceServers(): RTCIceServer[] {
    return [...DEFAULT_ICE_SERVERS, ...this.customIceServers];
  }

  setCustomIceServers(servers: RTCIceServer[] = []): void {
    this.customIceServers = servers;
    const iceServers = this.getIceServers();
    for (const entry of this.peers.values()) {
      const { pc } = entry;
      if (pc.signalingState === 'closed') continue;
      try {
        pc.setConfiguration({ ...pc.getConfiguration(), iceServers });
      } catch {
        // Some engines only accept ICE configuration when creating a connection.
        continue;
      }
      if (servers.length && ['checking', 'failed', 'disconnected'].includes(pc.iceConnectionState)) {
        this.requestRenegotiate(entry.peerId, { forceIceRestart: true });
      }
    }
  }

  setVoiceMonoMode(mono: boolean): void {
    const next = Boolean(mono);
    if (this.voiceMono === next) return;
    this.voiceMono = next;
    for (const entry of this.peers.values()) {
      if (this.isPeerActive(entry) && entry.pc.signalingState === 'stable' && entry.senders.voiceAudio) {
        this.scheduleNegotiation(entry);
      }
    }
  }

  getVoiceInbandFec(): boolean {
    return this.voiceInbandFec;
  }

  private isPcConnected(pc: RTCPeerConnection | null | undefined): boolean {
    if (!pc || pc.signalingState === 'closed') return false;
    // COMM-06: DTLS failure (`connectionState === 'failed'`) must NEVER be masked by `iceConnectionState === 'connected'`.
    if (
      pc.connectionState === 'failed' ||
      pc.connectionState === 'closed' ||
      pc.connectionState === 'disconnected'
    ) {
      return false;
    }
    return (
      pc.connectionState === 'connected' ||
      pc.iceConnectionState === 'connected' ||
      pc.iceConnectionState === 'completed'
    );
  }

  private firstLiveTrack(tracks: readonly MediaStreamTrack[]): MediaStreamTrack | null {
    for (const t of tracks) {
      if (t && t.readyState !== 'ended') return t;
    }
    return null;
  }

  private getEffectiveVoiceBitrate(): number {
    return this.voiceAdaptiveBitrateBps ?? this.voiceMaxBitrate;
  }

  setVoiceInbandFec(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.voiceInbandFec === next) return;
    this.voiceInbandFec = next;
    for (const entry of this.peers.values()) {
      if (this.isPeerActive(entry) && entry.pc.signalingState === 'stable' && entry.senders.voiceAudio) {
        this.scheduleNegotiation(entry);
      }
    }
  }

  refreshReceiverLatencyHints(): void {
    for (const entry of this.peers.values()) {
      this.applyAllReceiverLatencyHints(entry);
    }
  }

  setExternalRealtimeMediaActive(active: boolean): void {
    this.externalRealtimeMediaActive = Boolean(active);
  }

  private isPeerAdmitted(peerId: string): boolean {
    return !this.peerAdmissionGate || this.peerAdmissionGate(peerId);
  }

  /**
   * Defense-in-depth WebRTC admission gate: blocks unauthorized peers from
   * signaling (`offer`/`answer`/`candidate`/`native-stream-signal`), peer
   * reconciliation, and DataChannels, immediately tearing down any existing
   * unauthorized connections when updated.
   */
  setPeerAdmissionGate(gate: ((peerId: string) => boolean) | null): void {
    this.peerAdmissionGate = gate;
    if (!gate) return;
    for (const peerId of Array.from(this.peers.keys())) {
      if (!gate(peerId)) {
        this.removePeer(peerId);
      }
    }
  }

  hasActiveRealtimeMedia(): boolean {
    if (
      this.externalRealtimeMediaActive ||
      this.localVoiceStream ||
      this.localScreenStream ||
      this.localCameraStream ||
      this.localWatchPartyStream
    ) {
      return true;
    }
    for (const entry of this.peers.values()) {
      if (entry.nativeStreamPc && entry.nativeRemoteVideoTrack?.readyState === 'live') {
        return true;
      }
      if (!this.isPeerActive(entry)) continue;
      if (
        entry.senders.voiceAudio ||
        entry.senders.screenVideo ||
        entry.senders.screenAudio ||
        entry.senders.cameraVideo ||
        entry.senders.watchPartyVideo ||
        entry.senders.watchPartyAudio ||
        entry.remoteVoiceStream ||
        entry.remoteScreenStream ||
        entry.remoteCameraStream ||
        entry.remoteWatchPartyStream
      ) {
        return true;
      }
    }
    return false;
  }

  getMaxPeerQueueingDelayMs(peerId?: string): number {
    if (peerId !== undefined) {
      const entry = this.peers.get(peerId);
      if (!entry || entry.rttMs === null || entry.baselineRttMs === null) return 0;
      return Math.max(0, entry.rttMs - entry.baselineRttMs);
    }
    let maxQueue = 0;
    for (const entry of this.peers.values()) {
      if (entry.rttMs === null || entry.baselineRttMs === null) continue;
      const q = Math.max(0, entry.rttMs - entry.baselineRttMs);
      if (q > maxQueue) maxQueue = q;
    }
    return maxQueue;
  }

  triggerOnlineRecovery(opts?: { forceIceRestartAll?: boolean }): void {
    const forceAll = Boolean(opts?.forceIceRestartAll);
    this.signaling.boost?.(8000);
    for (const entry of this.peers.values()) {
      if (!this.isPeerActive(entry)) continue;
      if (entry.disconnectTimer) {
        clearTimeout(entry.disconnectTimer);
        entry.disconnectTimer = null;
      }
      entry.iceRestartCount = 0;
      entry.offerRetryCount = 0;
      entry.lastIceRestartAt = 0;
      entry.relayUpgradeAttempts = 0;
      entry.lastRelayUpgradeAt = 0;
      const iceState = entry.pc.iceConnectionState;
      const shouldRestart = forceAll
        ? iceState === 'disconnected' ||
          iceState === 'failed' ||
          iceState === 'checking' ||
          iceState === 'connected' ||
          iceState === 'completed'
        : iceState === 'disconnected' || iceState === 'failed';
      if (shouldRestart) {
        // COMM-05 + BUG-H10: Only the impolite peer calls pc.restartIce() (and suppresses its
        // duplicate async onnegotiationneeded) so polite peers never trigger simultaneous ICE glare.
        if (!entry.polite) {
          this.suppressNegotiationNeededUntil.set(entry, Date.now() + 250);
          try {
            entry.pc.restartIce?.();
          } catch {
            // ignore
          }
        }
        this.requestRenegotiate(entry.peerId, { forceIceRestart: forceAll });
      }
      // On OS network switch, also tear down any viewer-side native str0m H.264 stream bound to
      // the dead UDP path and request a fresh Zero-Copy offer immediately (avoids 6s WebView2 fallback).
      if (forceAll && entry.nativeStreamPc && entry.profile?.screenSharing) {
        this.closeNativeStreamPc(entry);
        this.reclassifyRemoteTracks(entry);
        this.requestRemoteScreenStream(entry.peerId);
      }
    }
  }

  private refreshIceRestartCooldowns(): void {
    const now = Date.now();
    for (const entry of this.peers.values()) {
      if (entry.iceRestartCount === 0) continue;
      const stableLongEnough =
        entry.connectedSince > 0 && now - entry.connectedSince >= ICE_RESTART_COOLDOWN_RESET_MS;
      const cooldownExpired =
        entry.lastIceRestartAt > 0 && now - entry.lastIceRestartAt >= ICE_RESTART_COOLDOWN_RESET_MS;
      if (stableLongEnough || cooldownExpired) {
        entry.iceRestartCount = 0;
      }
    }
  }

  reconcilePeers(peerList: readonly Partial<RTCPeerProfile>[]): void {
    if (this.destroyed) return;
    const activeIds = new Set<string>();
    for (const p of peerList) {
      if (!p.peerId || p.peerId === this.localPeerId) continue;
      if (!this.isPeerAdmitted(p.peerId)) {
        if (this.peers.has(p.peerId)) {
          this.removePeer(p.peerId);
        }
        continue;
      }
      activeIds.add(p.peerId);
      const entry = this.ensurePeer(p.peerId, p);
      const incomingSeq = Number(p.stateSeq) || 0;
      const currentSeq = Number(entry.profile.stateSeq) || 0;
      const voiceChanged =
        p.voiceChannel !== undefined && p.voiceChannel !== entry.profile.voiceChannel;
      const screenChanged =
        p.screenSharing !== undefined &&
        Boolean(p.screenSharing) !== entry.profile.screenSharing;
      const cameraChanged =
        p.cameraOn !== undefined &&
        Boolean(p.cameraOn) !== Boolean(entry.profile.cameraOn);
      if (incomingSeq < currentSeq) continue;

      const prevVoiceCh = entry.profile.voiceChannel;
      const prevScreenSharing = entry.profile.screenSharing;
      const prevCameraOn = Boolean(entry.profile.cameraOn);
      entry.profile = mergeSafePeerProfile(
        p.peerId,
        entry.profile,
        p,
        Math.max(incomingSeq, currentSeq)
      );
      this.recordVideoStops(entry, prevScreenSharing, prevCameraOn);
      if (voiceChanged || prevVoiceCh !== entry.profile.voiceChannel) {
        this.syncMediaToPeer(entry);
        if (entry.profile.voiceChannel !== this.getLocalProfile().voiceChannel) {
          this.clearRemoteStreams(entry, { keepWatchParty: true });
        }
      } else if (
        screenChanged ||
        prevScreenSharing !== entry.profile.screenSharing ||
        cameraChanged ||
        prevCameraOn !== Boolean(entry.profile.cameraOn)
      ) {
        if (!entry.profile.screenSharing) {
          entry.remoteMeta.screenStreamId = null;
          this.closeNativeStreamPc(entry);
          if (entry.remoteScreenStream) {
            entry.remoteScreenStream = null;
            this.onRemoteScreenStream?.(entry.peerId, null);
          }
        }
        if (p.cameraOn !== undefined && !entry.profile.cameraOn) {
          entry.remoteMeta.cameraStreamId = null;
          if (entry.remoteCameraStream) {
            entry.remoteCameraStream = null;
            this.onRemoteCameraStream?.(entry.peerId, null);
          }
        }
        this.reclassifyRemoteTracks(entry);
      }
    }

    for (const remoteId of Array.from(this.peers.keys())) {
      if (!this.isPeerAdmitted(remoteId)) {
        this.removePeer(remoteId);
        continue;
      }
      if (!activeIds.has(remoteId)) {
        const entry = this.peers.get(remoteId);
        if (!entry) continue;
        const dcOpen = entry.dc?.readyState === 'open';
        const pcAlive = this.isPcConnected(entry.pc);
        if (!dcOpen && !pcAlive) {
          this.removePeer(remoteId);
        }
      }
    }
    this.updateSignalingP2PCount();
  }

  ensurePeer(
    remotePeerId: string,
    initialProfile: Partial<RTCPeerProfile> = {},
    opts?: { deferNegotiation?: boolean }
  ): PeerEntry {
    if (this.destroyed) throw new Error('RTCMesh has been destroyed');
    if (!remotePeerId || remotePeerId === this.localPeerId) {
      throw new Error('Cannot create RTCPeerConnection to localPeerId');
    }
    const existing = this.peers.get(remotePeerId);
    if (existing) return existing;

    const polite = this.localPeerId < remotePeerId;
    const pc = new RTCPeerConnection({
      iceServers: this.getIceServers(),
      iceCandidatePoolSize: 4,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    const entry: PeerEntry = {
      peerId: remotePeerId,
      polite,
      pc,
      dc: null,
      fileDc: null,
      pingDc: null,
      liveDc: null,
      profile: {
        peerId: remotePeerId,
        name: sanitizeRtcName(initialProfile.name, 'Usuário'),
        color: sanitizeRtcColor(initialProfile.color, '#5865f2'),
        avatar: sanitizeRtcAvatar(initialProfile.avatar, null),
        voiceChannel:
          typeof initialProfile.voiceChannel === 'string' && initialProfile.voiceChannel.length <= 96
            ? initialProfile.voiceChannel
            : null,
        muted: Boolean(initialProfile.muted),
        deafened: Boolean(initialProfile.deafened),
        screenSharing: Boolean(initialProfile.screenSharing),
        cameraOn: Boolean(initialProfile.cameraOn),
        micAvailable: initialProfile.micAvailable !== false,
        stateSeq: Number(initialProfile.stateSeq) || 0,
      },
      makingOffer: false,
      needsNegotiation: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingCandidates: [],
      remoteIceUfrags: new Set(),
      signalQueue: Promise.resolve(),
      offerSentAt: 0,
      offerRetryCount: 0,
      senders: {
        voiceAudio: null,
        screenVideo: null,
        screenAudio: null,
        cameraVideo: null,
        watchPartyVideo: null,
        watchPartyAudio: null,
      },
      boundStreamIds: {
        voiceAudio: null,
        screenVideo: null,
        screenAudio: null,
        cameraVideo: null,
        watchPartyVideo: null,
        watchPartyAudio: null,
      },
      lastSentMediaMetaKey: '',
      remoteMeta: {
        voiceStreamId: null,
        screenStreamId: null,
        screenAudioStreamId: null,
        cameraStreamId: null,
        watchPartyStreamId: null,
        watchPartyAudioStreamId: null,
        voiceMid: null,
        screenVideoMid: null,
        screenAudioMid: null,
        cameraMid: null,
        watchPartyVideoMid: null,
        watchPartyAudioMid: null,
        seq: 0,
      },
      remoteVoiceStream: null,
      remoteScreenStream: null,
      remoteCameraStream: null,
      remoteWatchPartyStream: null,
      diagStatsCache: new Map(),
      liveStatsCache: new Map(),
      adaptivePacketCache: new Map(),
      rttMs: null,
      lastIceRttAt: 0,
      baselineRttMs: null,
      connectionState: 'connecting',
      iceRestartCount: 0,
      lastIceRestartAt: 0,
      relayUpgradeAttempts: 0,
      lastRelayUpgradeAt: 0,
      connectedSince: 0,
      createdAt: Date.now(),
      lastSelfHealAt: 0,
      failedSince: 0,
      rebuildCount: 0,
      disconnectTimer: null,
      lastSignalingPath: 'rendezvous',
      remoteOfferedVideoMaxKbps: 0,
      remoteH264Decode: null,
      nativeStreamPc: null,
      nativeStreamSessionId: null,
      nativeRemoteVideoTrack: null,
      nativeRemoteAudioTrack: null,
      nativeStreamMeta: null,
      nativePendingCandidates: [],
      nativeConnectTimer: null,
    };

    if (opts?.deferNegotiation) {
      this.deferredNegotiationPeers.add(entry);
    }
    this.peers.set(remotePeerId, entry);
    this.ensurePingTimer();
    this.setupPeerEvents(entry);

    if (!polite) {
      const dc = pc.createDataChannel('litecord', { ordered: true });
      this.attachDataChannel(entry, dc);
      const fileDc = pc.createDataChannel('litecord-file', { ordered: true });
      this.attachFileChannel(entry, fileDc);
      try {
        // Unordered, unreliable channel for zero-HoL-blocking RTT fallback probes
        const pingDc = pc.createDataChannel('ridisc-ping', {
          ordered: false,
          maxRetransmits: 0,
        });
        this.attachPingChannel(entry, pingDc);
      } catch {
        // Fallback silently on mocks or runtimes without unordered DataChannels
      }
      try {
        // Dedicated unordered, zero-retransmit channel for ultra-live 60-120Hz collaboration
        // (whiteboard cursors/laser/live shapes/text, notepad carets, watch-party live scrub, typing)
        const liveDc = pc.createDataChannel('ridisc-live', {
          ordered: false,
          maxRetransmits: 0,
        });
        this.attachLiveChannel(entry, liveDc);
      } catch {
        // Fallback silently on mocks or runtimes without unordered DataChannels
      }
    }

    this.syncMediaToPeer(entry);
    return entry;
  }

  private getActiveScreenPreset(): ScreenPresetConfig {
    const desktopPreset = !this.screenMobileSafe
      ? DESKTOP_SCREEN_PRESETS[this.localScreenPreset]
      : undefined;
    return desktopPreset ?? SCREEN_PRESETS[this.localScreenPreset] ?? SCREEN_PRESETS.fast!;
  }

  private getLocalVideoMaxKbps(): number {
    let maxKbps = 5200;
    if (this.localWatchPartyStream) {
      maxKbps = Math.max(maxKbps, 6000);
    }
    if (!this.localScreenStream || this.screenMobileSafe) return maxKbps;
    if (this.localScreenPreset === 'uhd') return Math.max(maxKbps, 18_500);
    if (this.localScreenPreset === 'qhd') return Math.max(maxKbps, 13_500);
    if (this.localScreenPreset === 'fhd') return Math.max(maxKbps, 9_500);
    return maxKbps;
  }

  private getEffectiveVideoMaxKbps(entry?: PeerEntry, incomingSdp?: string): number {
    const localMax = this.getLocalVideoMaxKbps();
    const remotePrev = entry?.remoteOfferedVideoMaxKbps ?? 0;
    const incomingMax = incomingSdp ? extractSdpVideoMaxKbps(incomingSdp) : 0;
    return Math.max(5200, localMax, remotePrev, incomingMax);
  }

  private async setLocalDescriptionEnhanced(
    pc: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
    maxVideoKbps = 5200,
    voiceMid: string | null = null
  ): Promise<void> {
    const injectExtmap = description.type === 'offer';
    const enhanced: RTCSessionDescriptionInit = {
      type: description.type,
      sdp: enhanceSdp(description.sdp, this.voiceMono, this.voiceInbandFec, maxVideoKbps, {
        injectPlayoutDelayExtmap: injectExtmap,
        voiceMid,
      }),
    };
    try {
      await pc.setLocalDescription(enhanced);
    } catch {
      const enhancedNoExtmap: RTCSessionDescriptionInit = {
        type: description.type,
        sdp: enhanceSdp(description.sdp, this.voiceMono, this.voiceInbandFec, maxVideoKbps, {
          injectPlayoutDelayExtmap: false,
          voiceMid,
        }),
      };
      try {
        await pc.setLocalDescription(enhancedNoExtmap);
      } catch {
        await pc.setLocalDescription(description);
      }
    }
  }

  private async setRemoteDescriptionEnhanced(
    pc: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
    maxVideoKbps = 5200,
    voiceMid: string | null = null
  ): Promise<void> {
    const injectExtmap = description.type === 'offer';
    const enhanced: RTCSessionDescriptionInit = {
      type: description.type,
      sdp: enhanceSdp(description.sdp, this.voiceMono, this.voiceInbandFec, maxVideoKbps, {
        injectPlayoutDelayExtmap: injectExtmap,
        voiceMid,
      }),
    };
    try {
      await pc.setRemoteDescription(enhanced);
    } catch {
      const enhancedNoExtmap: RTCSessionDescriptionInit = {
        type: description.type,
        sdp: enhanceSdp(description.sdp, this.voiceMono, this.voiceInbandFec, maxVideoKbps, {
          injectPlayoutDelayExtmap: false,
          voiceMid,
        }),
      };
      try {
        await pc.setRemoteDescription(enhancedNoExtmap);
      } catch {
        await pc.setRemoteDescription(description);
      }
    }
  }

  private applyAllReceiverLatencyHints(entry: PeerEntry): void {
    try {
      if (
        !entry.pc ||
        entry.pc.signalingState === 'closed' ||
        typeof entry.pc.getReceivers !== 'function'
      ) {
        return;
      }
      const screenStreamId = entry.remoteMeta.screenStreamId;
      const screenAudioStreamId = entry.remoteMeta.screenAudioStreamId ?? null;
      const cameraStreamId = entry.remoteMeta.cameraStreamId;
      const watchPartyStreamId = entry.remoteMeta.watchPartyStreamId ?? null;
      const watchPartyAudioStreamId = entry.remoteMeta.watchPartyAudioStreamId ?? null;
      for (const r of entry.pc.getReceivers()) {
        const tagged = r.track as TaggedMediaStreamTrack | null;
        if (!tagged || tagged.readyState === 'ended') continue;
        if (tagged.kind === 'video') {
          const isWp = Boolean(watchPartyStreamId && tagged._lcStreamId === watchPartyStreamId);
          const isCam = Boolean(cameraStreamId && tagged._lcStreamId === cameraStreamId);
          this.applyReceiverLatencyHint(
            r,
            isWp
              ? WATCH_PARTY_PLAYOUT_DELAY_SEC
              : isCam
                ? CAMERA_PLAYOUT_DELAY_SEC
                : SCREEN_PLAYOUT_DELAY_SEC
          );
        } else if (tagged.kind === 'audio') {
          const isWpAudio = Boolean(
            tagged._lcIsWatchPartyAudio ||
              (watchPartyStreamId && tagged._lcStreamId === watchPartyStreamId) ||
              (watchPartyAudioStreamId && tagged._lcStreamId === watchPartyAudioStreamId)
          );
          const isScreenAudio = Boolean(
            !isWpAudio &&
              ((screenStreamId && tagged._lcStreamId === screenStreamId) ||
                (screenAudioStreamId && tagged._lcStreamId === screenAudioStreamId))
          );
          this.applyReceiverLatencyHint(
            r,
            isWpAudio
              ? WATCH_PARTY_PLAYOUT_DELAY_SEC
              : isScreenAudio
                ? SCREEN_PLAYOUT_DELAY_SEC
                : VOICE_PLAYOUT_DELAY_SEC
          );
        }
      }
      if (
        entry.nativeStreamPc &&
        entry.nativeStreamPc.signalingState !== 'closed' &&
        typeof entry.nativeStreamPc.getReceivers === 'function'
      ) {
        for (const r of entry.nativeStreamPc.getReceivers()) {
          if (r.track && r.track.readyState !== 'ended') {
            this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  private applyAllSenderParameters(entry: PeerEntry): void {
    if (entry.senders.voiceAudio) {
      this.applyAudioBitrate(entry.senders.voiceAudio, this.getEffectiveVoiceBitrate());
    }
    if (entry.senders.screenAudio) {
      this.applyAudioBitrate(entry.senders.screenAudio, this.screenAudioMaxBitrate);
    }
    if (entry.senders.screenVideo) {
      this.applyVideoBitrate(entry.senders.screenVideo);
    }
    if (entry.senders.cameraVideo) {
      this.applyCameraBitrate(entry.senders.cameraVideo);
    }
    if (entry.senders.watchPartyVideo) {
      this.applyWatchPartyVideoBitrate(entry.senders.watchPartyVideo);
    }
    if (entry.senders.watchPartyAudio) {
      this.applyAudioBitrate(entry.senders.watchPartyAudio, this.screenAudioMaxBitrate);
    }
    this.applyAllReceiverLatencyHints(entry);
  }

  private sendPeerSignal(
    entry: PeerEntry,
    data: Record<string, unknown>,
    opts?: { preferExternal?: boolean }
  ): void | Promise<void> {
    if (!this.isPeerActive(entry)) return;
    const canUseDc =
      !opts?.preferExternal &&
      Boolean(entry.dc && entry.dc.readyState === 'open') &&
      entry.pc.iceConnectionState !== 'failed' &&
      entry.pc.iceConnectionState !== 'disconnected' &&
      entry.pc.connectionState !== 'failed' &&
      entry.pc.connectionState !== 'disconnected';

    if (canUseDc && entry.dc) {
      try {
        const serialized = JSON.stringify({ type: 'rtc-signal', data });
        const maxDcSignalBytes = Math.min(60_000, this.getPeerMaxMessageSize(entry.peerId) - 256);
        if (utf8ByteLength(serialized) <= maxDcSignalBytes) {
          entry.dc.send(serialized);
          entry.lastSignalingPath = 'p2p-dc';
          return;
        }
      } catch {
        // Fall through to external signaling transport
      }
    }

    entry.lastSignalingPath = 'rendezvous';
    return this.signaling.sendSignal(entry.peerId, data);
  }

  private isPeerActive(entry: PeerEntry): boolean {
    return !this.destroyed && this.peers.get(entry.peerId) === entry && entry.pc.signalingState !== 'closed';
  }

  private enqueuePeerSignal(entry: PeerEntry, task: () => Promise<void>): Promise<void> {
    const next = entry.signalQueue.then(task, task);
    entry.signalQueue = next.catch(() => {});
    return next;
  }

  private async performNegotiation(
    entry: PeerEntry,
    opts: { iceRestart?: boolean; preferExternal?: boolean } = {}
  ): Promise<void> {
    const { pc } = entry;
    if (!this.isPeerActive(entry)) return;
    if (entry.makingOffer || pc.signalingState !== 'stable') {
      entry.needsNegotiation = true;
      return;
    }
    entry.needsNegotiation = false;
    try {
      entry.makingOffer = true;
      const outboundPreferRoyaltyFree = entry.remoteH264Decode === false;
      if (entry.senders.screenVideo) {
        applyVideoCodecPreferences(pc, entry.senders.screenVideo, 'screen', this.preferRoyaltyFreeVideo, {
          outboundPreferRoyaltyFree,
        });
      }
      if (entry.senders.cameraVideo) {
        applyVideoCodecPreferences(pc, entry.senders.cameraVideo, 'camera', this.preferRoyaltyFreeVideo, {
          outboundPreferRoyaltyFree,
        });
      }
      if (entry.senders.watchPartyVideo) {
        applyVideoCodecPreferences(pc, entry.senders.watchPartyVideo, 'screen', this.preferRoyaltyFreeVideo, {
          outboundPreferRoyaltyFree,
        });
      }
      const offer = await pc.createOffer(opts.iceRestart ? { iceRestart: true } : undefined);
      if (!this.isPeerActive(entry)) return;
      const localVoiceMid = this.getSenderMid(pc, entry.senders.voiceAudio);
      await this.setLocalDescriptionEnhanced(pc, offer, this.getEffectiveVideoMaxKbps(entry), localVoiceMid);
      if (!this.isPeerActive(entry)) return;
      entry.offerSentAt = Date.now();
      // Emit negotiated transceiver mids immediately before/with offer so viewer's ontrack classifies screen audio/video cleanly
      this.syncNegotiatedMediaMetaIfChanged(entry);
      await this.sendPeerSignal(
        entry,
        {
          type: 'description',
          description: pc.localDescription?.toJSON?.() ?? {
            type: pc.localDescription?.type,
            sdp: pc.localDescription?.sdp,
          },
        },
        { preferExternal: Boolean(opts.iceRestart || opts.preferExternal) }
      );
    } catch {
      // ignore transient negotiation errors
    } finally {
      entry.makingOffer = false;
      if (entry.needsNegotiation && pc.signalingState === 'stable') {
        queueMicrotask(() => {
          this.scheduleNegotiation(entry);
        });
      }
    }
  }

  private scheduleNegotiation(
    entry: PeerEntry,
    opts: { iceRestart?: boolean; preferExternal?: boolean } = {}
  ): void {
    if (entry.pc.signalingState === 'closed' || this.peers.get(entry.peerId) !== entry) return;
    if (this.deferredNegotiationPeers.has(entry)) {
      entry.needsNegotiation = true;
      return;
    }
    void this.enqueuePeerSignal(entry, () => this.performNegotiation(entry, opts));
  }

  // Runs on the peer's signal queue. Local requests, remote requests and
  // offer timeouts must agree on who initiates ICE and when to roll back.
  private async renegotiatePeer(
    entry: PeerEntry,
    source: 'local' | 'remote' | 'watchdog',
    forceIceRestart = false
  ): Promise<void> {
    if (!this.isPeerActive(entry)) return;
    const { pc } = entry;
    const timedOut = source === 'watchdog';
    if (timedOut && pc.signalingState !== 'have-local-offer') return;
    const needIceRestart =
      forceIceRestart ||
      pc.iceConnectionState === 'failed' ||
      pc.iceConnectionState === 'disconnected' ||
      pc.connectionState === 'failed';
    const isConnected = this.isPcConnected(pc);

    if (pc.signalingState === 'have-local-offer') {
      if (
        !timedOut &&
        isConnected &&
        !needIceRestart &&
        entry.offerSentAt > 0 &&
        Date.now() - entry.offerSentAt < CONNECTED_OFFER_GRACE_MS
      ) {
        this.sendMediaMetaToPeer(entry);
        return;
      }
      try {
        await pc.setLocalDescription({ type: 'rollback' });
      } catch {
        // A rollback can fail while the offer is still outstanding. Leave
        // the watchdog armed instead of losing the only way to retry it.
        if (pc.signalingState === 'have-local-offer') {
          entry.offerSentAt = Date.now();
          return;
        }
      }
      if (!this.isPeerActive(entry) || entry.pc.signalingState !== 'stable') return;
      entry.offerSentAt = 0;
      entry.ignoreOffer = false;
    }

    if (source === 'local') this.sendMediaMetaToPeer(entry);
    const preferExternal = timedOut || needIceRestart || !isConnected;
    // COMM-01: In Unified Plan (RFC 8829 §5.3.1), an Answer cannot add new m= sections!
    // When a polite peer is ALREADY connected and has locally added transceivers pending negotiation
    // (mid == null / currentDirection == null), it MUST emit the Offer itself instead of sending
    // `{ type: 'renegotiate' }` (which caused an infinite deadlock loop with listener/no-media peers).
    const politeHasLocalPendingMedia =
      entry.polite &&
      isConnected &&
      !needIceRestart &&
      this.hasPendingTransceiverNegotiation(entry);
    if (!entry.polite || politeHasLocalPendingMedia) {
      if (!timedOut) entry.offerRetryCount = 0;
      await this.performNegotiation(entry, { iceRestart: needIceRestart, preferExternal });
    } else {
      try {
        await this.sendPeerSignal(
          entry,
          needIceRestart ? { type: 'renegotiate', iceRestart: true } : { type: 'renegotiate' },
          { preferExternal }
        );
      } catch {
        // Retry through the watchdog when signaling recovers.
      }
    }
  }

  requestRenegotiate(remotePeerId: string, opts?: { forceIceRestart?: boolean }): void {
    const entry = this.peers.get(remotePeerId);
    if (!entry || entry.pc.signalingState === 'closed') return;
    void this.enqueuePeerSignal(entry, () => this.renegotiatePeer(entry, 'local', opts?.forceIceRestart));
  }

  private checkSignalingWatchdog(): void {
    const now = Date.now();
    const localVoiceChannel = this.getLocalProfile().voiceChannel;
    const hasLiveLocalVoice = Boolean(
      this.localVoiceStream &&
        this.localVoiceStream.getAudioTracks().some((t) => t.readyState !== 'ended')
    );

    for (const entry of Array.from(this.peers.values())) {
      if (!this.isPeerActive(entry)) continue;
      const { pc } = entry;
      const isConnected = this.isPcConnected(pc);

      if (pc.signalingState === 'stable') {
        if (entry.makingOffer) continue;
        entry.offerSentAt = 0;
        entry.offerRetryCount = 0;

        if (!isConnected) {
          // Let the ICE grace timer own transient disconnects. For a long
          // call, createdAt may already be hours behind the current outage.
          if (pc.iceConnectionState === 'disconnected' && entry.disconnectTimer) continue;
          const isFailed =
            pc.iceConnectionState === 'failed' || pc.connectionState === 'failed';
          if (isFailed && entry.failedSince === 0) {
            entry.failedSince = now;
          }
          const sinceLastAttempt = now - Math.max(entry.createdAt, entry.lastSelfHealAt);
          if (sinceLastAttempt >= 4500) {
            if (isFailed && entry.failedSince > 0 && now - entry.failedSince >= 18_000 && entry.rebuildCount < 2) {
              // Persistent ICE failure after repeated restarts: rebuild a clean PeerConnection
              const savedProfile = { ...entry.profile };
              const nextRebuild = entry.rebuildCount + 1;
              const pid = entry.peerId;
              this.removePeer(pid);
              const fresh = this.ensurePeer(pid, savedProfile);
              fresh.rebuildCount = nextRebuild;
              fresh.lastSelfHealAt = now;
              // COMM-05: Impolite fresh peer already fires onnegotiationneeded when creating its DC.
              if (fresh.polite) {
                this.requestRenegotiate(pid, { forceIceRestart: false });
              }
              continue;
            }
            entry.lastSelfHealAt = now;
            const needIceRestart = isFailed || pc.iceConnectionState === 'disconnected';
            this.requestRenegotiate(entry.peerId, { forceIceRestart: needIceRestart });
          }
          continue;
        }

        // Peer is connected and signaling is stable: heal any one-way or missing voice, screen or Watch Party media!
        entry.failedSince = 0;

        // SCTP can close the chat channel while audio and ICE remain healthy.
        // Only the original creator retries, so both ends converge on one channel.
        if (!entry.polite && entry.dc?.readyState === 'closed' && this.isPeerAdmitted(entry.peerId)) {
          try {
            this.attachDataChannel(entry, pc.createDataChannel('litecord', { ordered: true }));
          } catch {
            // Retry on the next watchdog tick once SCTP is available again.
          }
        }

        // Room-wide Watch Party live video self-heal (independent of voiceChannel!)
        const hasLiveLocalWatchPartyVideo = Boolean(
          this.localWatchPartyStream &&
            this.localWatchPartyStream.getVideoTracks().some((t) => t.readyState !== 'ended')
        );
        if (hasLiveLocalWatchPartyVideo) {
          if (!entry.senders.watchPartyVideo) {
            this.syncMediaToPeer(entry);
          } else if (
            this.hasPendingTransceiverNegotiation(entry) &&
            now - entry.lastSelfHealAt >= 2000
          ) {
            entry.lastSelfHealAt = now;
            this.requestRenegotiate(entry.peerId);
          }
        }
        const remoteExpectsWpVideo = Boolean(
          entry.remoteMeta.watchPartyVideoMid || entry.remoteMeta.watchPartyStreamId
        );
        const hasLiveRemoteWpVideo = Boolean(
          entry.remoteWatchPartyStream &&
            entry.remoteWatchPartyStream.getVideoTracks().some((t) => t.readyState !== 'ended')
        );
        if (remoteExpectsWpVideo && !hasLiveRemoteWpVideo) {
          const hasLiveRemoteVideo =
            typeof pc.getReceivers === 'function' &&
            pc.getReceivers().some((r) => r.track?.kind === 'video' && r.track.readyState !== 'ended');
          if (hasLiveRemoteVideo) {
            this.reclassifyRemoteTracks(entry);
          }
          const stillMissingWpVideo = !(
            entry.remoteWatchPartyStream &&
            entry.remoteWatchPartyStream.getVideoTracks().some((t) => t.readyState !== 'ended')
          );
          const lastWpHeal = this.lastWatchPartySelfHealAt.get(entry.peerId) ?? 0;
          if (stillMissingWpVideo && now - lastWpHeal >= 2200) {
            this.lastWatchPartySelfHealAt.set(entry.peerId, now);
            this.requestRemoteWatchPartyStream(entry.peerId);
          }
        }

        const sameVoiceChannel =
          Boolean(localVoiceChannel) && entry.profile.voiceChannel === localVoiceChannel;
        if (sameVoiceChannel) {
          const hasLiveLocalScreenVideo = Boolean(
            this.localScreenStream &&
              this.localScreenStream.getVideoTracks().some((t) => t.readyState !== 'ended')
          );
          const hasLiveLocalCameraVideo = Boolean(
            this.localCameraStream &&
              this.localCameraStream.getVideoTracks().some((t) => t.readyState !== 'ended')
          );
          if (hasLiveLocalVoice) {
            if (!entry.senders.voiceAudio) {
              this.syncMediaToPeer(entry);
            } else if (
              this.hasPendingTransceiverNegotiation(entry) &&
              now - entry.lastSelfHealAt >= 3500
            ) {
              entry.lastSelfHealAt = now;
              this.requestRenegotiate(entry.peerId);
            }
          }
          if (hasLiveLocalScreenVideo) {
            if (!entry.senders.screenVideo) {
              this.syncMediaToPeer(entry);
            } else if (
              this.hasPendingTransceiverNegotiation(entry) &&
              now - entry.lastSelfHealAt >= 2500
            ) {
              entry.lastSelfHealAt = now;
              this.requestRenegotiate(entry.peerId);
            }
          }
          // COMM-01: Symmetric self-heal for local camera video tracks after glare/drop
          if (hasLiveLocalCameraVideo) {
            if (!entry.senders.cameraVideo) {
              this.syncMediaToPeer(entry);
            } else if (
              this.hasPendingTransceiverNegotiation(entry) &&
              now - entry.lastSelfHealAt >= 2500
            ) {
              entry.lastSelfHealAt = now;
              this.requestRenegotiate(entry.peerId);
            }
          }
          if (!entry.remoteVoiceStream) {
            const hasLiveRemoteAudio =
              typeof pc.getReceivers === 'function' &&
              pc.getReceivers().some((r) => r.track?.kind === 'audio' && r.track.readyState !== 'ended');
            if (hasLiveRemoteAudio) {
              this.reclassifyRemoteTracks(entry);
            }
            if (
              !entry.remoteVoiceStream &&
              entry.remoteMeta.seq === 0 &&
              entry.dc?.readyState === 'open' &&
              now - entry.lastSelfHealAt >= 3500
            ) {
              entry.lastSelfHealAt = now;
              this.sendToPeer(entry, { type: 'media-meta-req' });
            }
          }
          // Self-heal missing remote screen video when peer advertises screenSharing=true
          // (covers both Desktop Native Zero-Copy str0m streams whose initial offer was dropped
          // on rejoin AND Web/WebView2 WebRTC streams stalled during glare/rejoin).
          if (entry.profile.screenSharing && !entry.remoteScreenStream) {
            const hasLiveRemoteVideo =
              typeof pc.getReceivers === 'function' &&
              pc.getReceivers().some((r) => r.track?.kind === 'video' && r.track.readyState !== 'ended');
            if (hasLiveRemoteVideo) {
              this.reclassifyRemoteTracks(entry);
            }
            const nativePcConnecting = Boolean(
              entry.nativeStreamPc &&
                entry.nativeStreamPc.signalingState !== 'closed' &&
                entry.nativeStreamPc.iceConnectionState !== 'failed' &&
                entry.nativeStreamPc.connectionState !== 'failed' &&
                entry.nativeStreamPc.connectionState !== 'closed'
            );
            const lastScreenHeal = this.lastScreenSelfHealAt.get(entry.peerId) ?? 0;
            if (!entry.remoteScreenStream && !nativePcConnecting && now - lastScreenHeal >= 2500) {
              this.lastScreenSelfHealAt.set(entry.peerId, now);
              this.requestRemoteScreenStream(entry.peerId);
            }
          }
        }
        continue;
      }

      if (
        pc.signalingState === 'have-local-offer' &&
        !entry.makingOffer &&
        entry.offerSentAt > 0
      ) {
        const thresholdMs = Math.max(
          isConnected ? CONNECTED_OFFER_GRACE_MS : 0,
          OFFER_WATCHDOG_BACKOFF_MS[entry.offerRetryCount] ?? 15_000
        );
        if (now - entry.offerSentAt >= thresholdMs) {
          entry.offerRetryCount += 1;
          // Push forward timestamp while queued so watchdog won't double-fire before task executes
          entry.offerSentAt = now;
          void this.enqueuePeerSignal(entry, async () => {
            // A newly scheduled offer may have overtaken this retry.
            if (entry.offerSentAt !== now) return;
            await this.renegotiatePeer(entry, 'watchdog', entry.offerRetryCount >= 2);
          });
        }
      }
    }
  }

  private setupPeerEvents(entry: PeerEntry): void {
    const { pc, peerId } = entry;

    pc.onnegotiationneeded = () => {
      const suppressUntil = this.suppressNegotiationNeededUntil.get(entry) ?? 0;
      if (suppressUntil > Date.now()) return;
      this.scheduleNegotiation(entry);
    };

    pc.onsignalingstatechange = () => {
      if (!this.isPeerActive(entry)) return;
      if (pc.signalingState === 'stable') {
        entry.offerSentAt = 0;
        // Rollback also emits stable. Only an answer or a sustained stable
        // state on the next watchdog tick resets the retry backoff.
        entry.ignoreOffer = false;
        this.applyAllSenderParameters(entry);
        this.syncNegotiatedMediaMetaIfChanged(entry);
        if (entry.needsNegotiation && !entry.makingOffer) {
          queueMicrotask(() => {
            this.scheduleNegotiation(entry);
          });
        }
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        const preferExternal =
          pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed';
        try {
          const res = this.sendPeerSignal(
            entry,
            {
              type: 'candidate',
              candidate: candidate.toJSON ? candidate.toJSON() : candidate,
            },
            { preferExternal }
          );
          if (res && typeof res.catch === 'function') {
            res.catch(() => {});
          }
        } catch {
          // ignore transient signaling error
        }
      }
    };

    pc.onicecandidateerror = (ev: Event) => {
      if (!this.isPeerActive(entry)) return;
      const iceEv = ev as RTCPeerConnectionIceErrorEvent;
      const code = typeof iceEv.errorCode === 'number' ? iceEv.errorCode : 0;
      // Ignore noisy non-fatal host lookup / 701 probes unless actionable (401/403 TURN auth, 500+, etc.)
      if (code === 401 || code === 403 || code >= 500 || code === 701) {
        this.onIceCandidateError?.(
          peerId,
          code,
          typeof iceEv.url === 'string' ? iceEv.url : '',
          typeof iceEv.errorText === 'string' ? iceEv.errorText : ''
        );
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!this.isPeerActive(entry)) return;
      const st = pc.iceConnectionState;
      if (st === 'disconnected') {
        entry.connectedSince = 0;
        if (!entry.disconnectTimer) {
          entry.disconnectTimer = setTimeout(() => {
            entry.disconnectTimer = null;
            if (!this.isPeerActive(entry)) return;
            if (pc.iceConnectionState === 'disconnected' && entry.iceRestartCount < 3) {
              entry.iceRestartCount += 1;
              entry.lastIceRestartAt = Date.now();
              entry.lastSelfHealAt = entry.lastIceRestartAt;
              this.signaling.boost?.(6000);
              this.requestRenegotiate(entry.peerId, { forceIceRestart: true });
            }
          }, ICE_DISCONNECT_RESTART_MS);
        }
      } else if (st === 'failed') {
        if (entry.disconnectTimer) {
          clearTimeout(entry.disconnectTimer);
          entry.disconnectTimer = null;
        }
        entry.connectedSince = 0;
        if (entry.failedSince === 0) {
          entry.failedSince = Date.now();
        }
        if (entry.iceRestartCount < 3) {
          entry.iceRestartCount += 1;
          entry.lastIceRestartAt = Date.now();
          entry.lastSelfHealAt = entry.lastIceRestartAt;
          this.signaling.boost?.(6000);
          this.requestRenegotiate(entry.peerId, { forceIceRestart: true });
        }
      } else if (st === 'connected' || st === 'completed') {
        if (entry.disconnectTimer) {
          clearTimeout(entry.disconnectTimer);
          entry.disconnectTimer = null;
        }
        if (entry.connectedSince === 0) {
          entry.connectedSince = Date.now();
        }
        entry.iceRestartCount = 0;
        entry.failedSince = 0;
        entry.rebuildCount = 0;
        this.applyAllSenderParameters(entry);
        this.applyAllReceiverLatencyHints(entry);
        this.scheduleGuardedTimer(60, () => {
          if (this.peers.get(peerId) === entry) {
            this.applyAllReceiverLatencyHints(entry);
            void this.pollAdaptiveCongestion();
          }
        });
        this.scheduleGuardedTimer(350, () => {
          if (this.peers.get(peerId) === entry) {
            this.applyAllReceiverLatencyHints(entry);
            void this.pollAdaptiveCongestion();
          }
        });
      }
      this.emitConnectionState(entry);
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(peerId) !== entry) return;
      if (pc.connectionState === 'connected') {
        entry.failedSince = 0;
        this.applyAllSenderParameters(entry);
        this.applyAllReceiverLatencyHints(entry);
        this.scheduleGuardedTimer(60, () => {
          if (this.peers.get(peerId) === entry) {
            void this.pollAdaptiveCongestion();
          }
        });
      } else if (pc.connectionState === 'failed') {
        // COMM-06: Handle DTLS failure explicitly even when ICE still reports 'connected'.
        entry.connectedSince = 0;
        if (entry.failedSince === 0) {
          entry.failedSince = Date.now();
        }
        if (entry.iceRestartCount < 3) {
          entry.iceRestartCount += 1;
          entry.lastIceRestartAt = Date.now();
          entry.lastSelfHealAt = entry.lastIceRestartAt;
          this.signaling.boost?.(6000);
          this.requestRenegotiate(entry.peerId, { forceIceRestart: true });
        }
      }
      this.emitConnectionState(entry);
      if (pc.connectionState === 'closed') {
        this.removePeer(peerId);
      }
    };

    pc.ondatachannel = (event) => {
      if (!this.isPeerActive(entry) || !this.isPeerAdmitted(peerId)) {
        event.channel.close();
        return;
      }
      if (event.channel.label === 'litecord-file') {
        this.attachFileChannel(entry, event.channel);
      } else if (event.channel.label === 'ridisc-ping') {
        this.attachPingChannel(entry, event.channel);
      } else if (event.channel.label === 'ridisc-live') {
        this.attachLiveChannel(entry, event.channel);
      } else {
        this.attachDataChannel(entry, event.channel);
      }
    };

    pc.ontrack = (event) => {
      if (!this.isPeerActive(entry) || !this.isPeerAdmitted(peerId)) return;
      this.handleRemoteTrack(entry, event);
    };
  }

  private emitConnectionState(entry: PeerEntry): void {
    const st = entry.pc.connectionState || entry.pc.iceConnectionState || 'connecting';
    entry.connectionState = st;
    this.updateSignalingP2PCount();
    this.onPeerConnectionChange?.(entry.peerId, st, entry.rttMs);
  }

  private updateSignalingP2PCount(): void {
    let openCount = 0;
    for (const e of this.peers.values()) {
      if (e.dc?.readyState === 'open' || e.pc.connectionState === 'connected') {
        openCount += 1;
      }
    }
    this.signaling.setP2PCount?.(openCount);
  }

  private attachFileChannel(entry: PeerEntry, fileDc: RTCDataChannel): void {
    // Both sides can request an upload at once after a disconnect. Keep
    // receiving on both ordered streams instead of orphaning the first one.
    const state = this.fileChannels.get(entry) ?? {
      channels: new Set<RTCDataChannel>(), waiters: new Set<() => void>(),
    };
    this.fileChannels.set(entry, state);
    const { channels, waiters } = state;
    for (const channel of channels) {
      if (channel.readyState === 'closed' || channel.readyState === 'closing') channels.delete(channel);
    }
    if (channels.has(fileDc)) return;
    if (channels.size >= 2) {
      fileDc.close();
      return;
    }
    channels.add(fileDc);
    const selectChannel = (): void => {
      const available = Array.from(channels);
      entry.fileDc = available.find(channel => channel.readyState === 'open')
        ?? available.find(channel => channel.readyState === 'connecting')
        ?? null;
      if (entry.fileDc?.readyState !== 'connecting') {
        for (const finish of waiters) finish();
      }
    };
    fileDc.binaryType = 'arraybuffer';
    fileDc.onopen = selectChannel;
    selectChannel();
    let blobQueue: Promise<void> | null = null;
    fileDc.onmessage = (ev: MessageEvent) => {
      if (!channels.has(fileDc) || !this.isPeerActive(entry)) return;
      if (!this.isPeerAdmitted(entry.peerId)) {
        this.removePeer(entry.peerId);
        return;
      }
      const data: unknown = ev.data;
      if (data instanceof ArrayBuffer && !blobQueue) {
        this.onFileData?.(entry.peerId, data);
      } else if (data instanceof Blob || data instanceof ArrayBuffer) {
        // An ArrayBuffer arriving while a Blob decodes must not overtake it.
        const next = (blobQueue ?? Promise.resolve())
          .then(() => data instanceof Blob ? data.arrayBuffer() : data)
          .then(buf => {
            if (channels.has(fileDc) && this.isPeerActive(entry) && this.isPeerAdmitted(entry.peerId)) {
              this.onFileData?.(entry.peerId, buf);
            }
          })
          .catch(() => {});
        blobQueue = next;
        void next.then(() => { if (blobQueue === next) blobQueue = null; });
      }
    };
    fileDc.onclose = () => {
      if (!channels.delete(fileDc)) return;
      selectChannel();
      if (channels.size === 0) this.onFileChannelClose?.(entry.peerId);
    };
  }

  private attachPingChannel(entry: PeerEntry, pingDc: RTCDataChannel): void {
    entry.pingDc = pingDc;
    pingDc.onmessage = (ev: MessageEvent) => {
      if (entry.pingDc !== pingDc || !this.isPeerActive(entry)) return;
      if (!this.isPeerAdmitted(entry.peerId)) {
        this.removePeer(entry.peerId);
        return;
      }
      if (typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(ev.data);
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        if (pingDc.readyState === 'open') {
          try {
            pingDc.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
          } catch {
            // ignore
          }
        }
        return;
      }
      if (msg.type === 'pong' && typeof msg.ts === 'number' && Number.isFinite(msg.ts) && msg.ts >= 0) {
        // Never overwrite fresh kernel/ICE UDP RTT with JS-timed DataChannel RTT
        if (entry.lastIceRttAt > 0 && Date.now() - entry.lastIceRttAt <= ICE_RTT_FRESH_MS) {
          return;
        }
        const rawDelta = performance.now() - msg.ts;
        if (!Number.isFinite(rawDelta) || rawDelta < -50 || rawDelta > 60_000) {
          return;
        }
        const rawRtt = Math.max(0, Math.round(rawDelta));
        const rtt = this.smoothPeerRtt(entry.rttMs, rawRtt, true);
        entry.rttMs = rtt;
        if (entry.baselineRttMs === null || rtt < entry.baselineRttMs) {
          entry.baselineRttMs = rtt;
        }
        this.onPeerConnectionChange?.(entry.peerId, entry.connectionState, entry.rttMs);
      }
    };
    pingDc.onclose = () => {
      if (entry.pingDc === pingDc) {
        entry.pingDc = null;
      }
    };
  }

  private attachLiveChannel(entry: PeerEntry, liveDc: RTCDataChannel): void {
    entry.liveDc = liveDc;
    liveDc.onmessage = (ev: MessageEvent) => {
      if (entry.liveDc !== liveDc || !this.isPeerActive(entry)) return;
      if (!this.isPeerAdmitted(entry.peerId)) {
        this.removePeer(entry.peerId);
        return;
      }
      if (typeof ev.data !== 'string' || ev.data.length > LIVE_DC_MAX_MESSAGE_BYTES) return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(ev.data);
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      this.onDataMessage?.(entry.peerId, msg);
    };
    liveDc.onclose = () => {
      if (entry.liveDc === liveDc) {
        entry.liveDc = null;
      }
    };
  }

  async ensureFileChannel(remotePeerId: string, timeoutMs = 8000): Promise<RTCDataChannel | null> {
    const entry = this.peers.get(remotePeerId);
    if (!entry || !this.isPeerActive(entry) || !this.isPeerAdmitted(remotePeerId)) return null;

    if (
      !entry.fileDc ||
      entry.fileDc.readyState === 'closed' ||
      entry.fileDc.readyState === 'closing'
    ) {
      try {
        const dc = entry.pc.createDataChannel('litecord-file', { ordered: true });
        this.attachFileChannel(entry, dc);
      } catch {
        return null;
      }
    }

    const state = this.fileChannels.get(entry);
    if (!state || !entry.fileDc) return null;
    if (entry.fileDc.readyState === 'open') return entry.fileDc;

    return new Promise<RTCDataChannel | null>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        state.waiters.delete(finish);
        const dc = entry.fileDc;
        resolve(dc?.readyState === 'open' && this.isPeerActive(entry) && this.isPeerAdmitted(remotePeerId)
          ? dc : null);
      };
      const timer = setTimeout(() => {
        finish();
        // A channel can stay connecting indefinitely. Do not trap a retry on
        // that same channel or interrupt another caller with a longer timeout.
        if (!state.waiters.size && entry.fileDc?.readyState === 'connecting') {
          this.releaseFileChannels(entry);
          this.onFileChannelClose?.(remotePeerId);
        }
      }, timeoutMs);
      state.waiters.add(finish);
    });
  }

  sendToPeerById(remotePeerId: string, obj: Record<string, unknown>): boolean {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return false;
    return this.sendToPeer(entry, obj);
  }

  private releaseFileChannels(entry: PeerEntry): void {
    const state = this.fileChannels.get(entry);
    if (!state) return;
    entry.fileDc = null;
    for (const finish of state.waiters) finish();
    for (const dc of state.channels) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onclose = null;
      try { dc.close(); } catch { /* Already closing. */ }
    }
    state.channels.clear();
    this.fileChannels.delete(entry);
  }

  private releaseDataChannel(dc: RTCDataChannel): void {
    dc.onopen = null;
    dc.onclose = null;
    dc.onmessage = null;
    // Browser close events can be delayed or skipped during teardown.
    const drains = this.pendingDrains.get(dc);
    if (drains) {
      for (const cancel of drains) cancel();
      this.pendingDrains.delete(dc);
    }
    try { dc.close(); } catch { /* Already closing. */ }
  }

  private attachDataChannel(entry: PeerEntry, dc: RTCDataChannel): void {
    if (entry.dc && entry.dc !== dc) this.releaseDataChannel(entry.dc);
    entry.dc = dc;
    let receivedInitialState = false;
    let receivedInitialMediaMeta = false;
    dc.onopen = () => {
      if (entry.dc !== dc || !this.isPeerActive(entry)) return;
      if (!this.isPeerAdmitted(entry.peerId)) {
        this.removePeer(entry.peerId);
        return;
      }
      this.updateSignalingP2PCount();
      this.emitConnectionState(entry);

      this.sendToPeer(entry, {
        type: 'state',
        profile: this.getLocalProfile(),
      });
      const localCaps = detectLocalVideoDecoderCapabilities();
      this.sendToPeer(entry, {
        type: 'media-capabilities',
        codecs: localCaps.codecs,
        hdrDisplay: localCaps.hdrDisplay,
      });
      this.sendMediaMetaToPeer(entry);
      this.onPeerDataChannelOpen?.(entry.peerId);

      const recent = this.getRecentMessages?.(entry.peerId) ?? [];
      if (recent.length > 0) {
        void this.sendHistorySync(entry, dc, recent.slice(-30));
      }
    };

    dc.onclose = () => {
      this.updateSignalingP2PCount();
    };

    dc.onmessage = (ev: MessageEvent) => {
      if (entry.dc !== dc || !this.isPeerActive(entry)) return;
      if (!this.isPeerAdmitted(entry.peerId)) {
        this.removePeer(entry.peerId);
        return;
      }
      if (typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(ev.data);
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        this.sendToPeer(entry, { type: 'pong', ts: msg.ts });
        return;
      }
      if (msg.type === 'pong' && typeof msg.ts === 'number' && Number.isFinite(msg.ts) && msg.ts >= 0) {
        // Ordered DataChannel pongs suffer SCTP HoL blocking; only use as last-resort fallback
        const hasFreshIceRtt =
          entry.lastIceRttAt > 0 && Date.now() - entry.lastIceRttAt <= ICE_RTT_FRESH_MS;
        const hasOpenPingDc = entry.pingDc?.readyState === 'open';
        if (hasFreshIceRtt || hasOpenPingDc) {
          return;
        }
        const rawDelta = performance.now() - msg.ts;
        if (!Number.isFinite(rawDelta) || rawDelta < -50 || rawDelta > 60_000) {
          return;
        }
        const rawRtt = Math.max(0, Math.round(rawDelta));
        entry.rttMs = this.smoothPeerRtt(entry.rttMs, rawRtt, true);
        if (entry.baselineRttMs === null || entry.rttMs < entry.baselineRttMs) {
          entry.baselineRttMs = entry.rttMs;
        }
        this.onPeerConnectionChange?.(entry.peerId, entry.connectionState, entry.rttMs);
        return;
      }
      if (msg.type === 'state' && msg.profile && typeof msg.profile === 'object') {
        const incoming = msg.profile as Partial<RTCPeerProfile>;
        const incomingSeq = Number(incoming.stateSeq) || 0;
        const currentSeq = Number(entry.profile.stateSeq) || 0;
        const voiceChanged =
          incoming.voiceChannel !== undefined &&
          incoming.voiceChannel !== entry.profile.voiceChannel;
        const screenChanged =
          incoming.screenSharing !== undefined &&
          Boolean(incoming.screenSharing) !== entry.profile.screenSharing;
        const cameraChanged =
          incoming.cameraOn !== undefined &&
          Boolean(incoming.cameraOn) !== Boolean(entry.profile.cameraOn);
        // Always accept the initial state message on a freshly opened DataChannel (covers restarted peers)
        if (receivedInitialState && incomingSeq < currentSeq) return;
        const isFirstDcState = !receivedInitialState;
        receivedInitialState = true;

        const prevVoiceCh = entry.profile.voiceChannel;
        const prevScreenSharing = entry.profile.screenSharing;
        const prevCameraOn = Boolean(entry.profile.cameraOn);
        entry.profile = mergeSafePeerProfile(
          entry.peerId,
          entry.profile,
          incoming,
          isFirstDcState ? incomingSeq : Math.max(incomingSeq, currentSeq)
        );
        this.recordVideoStops(entry, prevScreenSharing, prevCameraOn);
        if (voiceChanged || prevVoiceCh !== entry.profile.voiceChannel) {
          this.syncMediaToPeer(entry);
          if (entry.profile.voiceChannel !== this.getLocalProfile().voiceChannel) {
            this.clearRemoteStreams(entry, { keepWatchParty: true });
          }
        } else if (
          screenChanged ||
          prevScreenSharing !== entry.profile.screenSharing ||
          cameraChanged ||
          prevCameraOn !== Boolean(entry.profile.cameraOn)
        ) {
          if (!entry.profile.screenSharing) {
            entry.remoteMeta.screenStreamId = null;
            this.closeNativeStreamPc(entry);
            if (entry.remoteScreenStream) {
              entry.remoteScreenStream = null;
              this.onRemoteScreenStream?.(entry.peerId, null);
            }
          }
          if (incoming.cameraOn !== undefined && !entry.profile.cameraOn) {
            entry.remoteMeta.cameraStreamId = null;
            if (entry.remoteCameraStream) {
              entry.remoteCameraStream = null;
              this.onRemoteCameraStream?.(entry.peerId, null);
            }
          }
          this.reclassifyRemoteTracks(entry);
        }
        this.onPeerStateChange?.(entry.peerId, entry.profile);
        return;
      }
      if (msg.type === 'media-capabilities') {
        if (Array.isArray(msg.codecs)) {
          const valid = msg.codecs.filter(
            (c): c is 'h264' | 'vp9' | 'av1' => c === 'h264' || c === 'vp9' || c === 'av1'
          );
          if (valid.length > 0) {
            this.peerDecoderCodecs.set(entry.peerId, valid);
          }
        }
        return;
      }
      if (msg.type === 'media-meta') {
        const allowRebase = !receivedInitialMediaMeta;
        receivedInitialMediaMeta = true;
        this.handleRemoteMediaMeta(entry, msg, { allowSeqRebase: allowRebase });
        return;
      }
      if (msg.type === 'media-meta-req') {
        this.sendToPeer(entry, {
          type: 'state',
          profile: this.getLocalProfile(),
        });
        this.sendMediaMetaToPeer(entry);
        return;
      }
      if (msg.type === 'watch-party-stream-req') {
        this.handleRemoteWatchPartyStreamRequest(entry, Boolean(msg.forceKeyframe));
        return;
      }
      if (msg.type === 'native-stream-signal') {
        entry.lastSignalingPath = 'p2p-dc';
        void this.enqueuePeerSignal(entry, () =>
          this.handleNativeStreamSignal(entry, msg as unknown as NativeStreamSignalPayload)
        );
        return;
      }
      if (msg.type === 'rtc-signal' && msg.data && typeof msg.data === 'object') {
        entry.lastSignalingPath = 'p2p-dc';
        void this.enqueuePeerSignal(entry, () =>
          this.processSingleSignal(entry, msg.data as Record<string, unknown>)
        );
        return;
      }
      if (msg.type === 'bye') {
        this.removePeer(entry.peerId);
        this.onPeerStateChange?.(entry.peerId, null);
        return;
      }

      this.onDataMessage?.(entry.peerId, msg);
    };
  }

  private applyReceiverLatencyHint(receiver: RTCRtpReceiver | null, delaySec: number): void {
    if (!receiver) return;
    const ext = receiver as ExtendedRtpReceiver;
    try {
      if ('playoutDelayHint' in ext) {
        ext.playoutDelayHint = delaySec;
      }
    } catch {
      // ignore unsupported playoutDelayHint
    }
    try {
      if ('jitterBufferTarget' in ext) {
        ext.jitterBufferTarget = Math.round(delaySec * 1000);
      }
    } catch {
      // ignore unsupported jitterBufferTarget
    }
  }

  private getSenderMid(pc: RTCPeerConnection, sender: RTCRtpSender | null): string | null {
    if (!sender || typeof pc.getTransceivers !== 'function') return null;
    try {
      const tr = pc.getTransceivers().find((t) => t.sender === sender);
      return typeof tr?.mid === 'string' && tr.mid.length > 0 ? tr.mid : null;
    } catch {
      return null;
    }
  }

  private getReceiverMid(
    pc: RTCPeerConnection | undefined,
    receiver: RTCRtpReceiver | null | undefined,
    track?: TaggedMediaStreamTrack | null
  ): string | null {
    if (pc && receiver && typeof pc.getTransceivers === 'function') {
      try {
        const tr = pc.getTransceivers().find((t) => t.receiver === receiver);
        if (typeof tr?.mid === 'string' && tr.mid.length > 0) {
          return tr.mid;
        }
      } catch {
        // ignore
      }
    }
    return typeof track?._lcMid === 'string' && track._lcMid.length > 0 ? track._lcMid : null;
  }

  private handleRemoteMediaMeta(
    entry: PeerEntry,
    meta: Record<string, unknown>,
    opts?: { allowSeqRebase?: boolean }
  ): void {
    const incomingSeq = Number(meta.seq) || 0;
    const currentSeq = Number(entry.remoteMeta.seq) || 0;
    // COMM-10: Allow the first media-meta on a newly opened DataChannel to rebase seq for restarted peers!
    if (!opts?.allowSeqRebase && incomingSeq > 0 && incomingSeq < currentSeq) return;

    const voiceStreamId = typeof meta.voiceStreamId === 'string' ? meta.voiceStreamId : null;
    const screenStreamId = typeof meta.screenStreamId === 'string' ? meta.screenStreamId : null;
    const screenAudioStreamId =
      typeof meta.screenAudioStreamId === 'string' && meta.screenAudioStreamId.length > 0
        ? meta.screenAudioStreamId
        : null;
    const cameraStreamId = typeof meta.cameraStreamId === 'string' ? meta.cameraStreamId : null;
    const watchPartyStreamId =
      typeof meta.watchPartyStreamId === 'string' && meta.watchPartyStreamId.length > 0
        ? meta.watchPartyStreamId
        : null;
    const watchPartyAudioStreamId =
      typeof meta.watchPartyAudioStreamId === 'string' && meta.watchPartyAudioStreamId.length > 0
        ? meta.watchPartyAudioStreamId
        : null;
    const voiceMid = typeof meta.voiceMid === 'string' && meta.voiceMid.length > 0 ? meta.voiceMid : null;
    const screenVideoMid =
      typeof meta.screenVideoMid === 'string' && meta.screenVideoMid.length > 0
        ? meta.screenVideoMid
        : null;
    const screenAudioMid =
      typeof meta.screenAudioMid === 'string' && meta.screenAudioMid.length > 0
        ? meta.screenAudioMid
        : null;
    const cameraMid =
      typeof meta.cameraMid === 'string' && meta.cameraMid.length > 0 ? meta.cameraMid : null;
    const watchPartyVideoMid =
      typeof meta.watchPartyVideoMid === 'string' && meta.watchPartyVideoMid.length > 0
        ? meta.watchPartyVideoMid
        : null;
    const watchPartyAudioMid =
      typeof meta.watchPartyAudioMid === 'string' && meta.watchPartyAudioMid.length > 0
        ? meta.watchPartyAudioMid
        : null;
    const screenPreset = typeof meta.screenPreset === 'string' ? meta.screenPreset : null;

    let needsCodecRenegotiate = false;
    if (typeof meta.h264Decode === 'boolean') {
      const prevH264Decode = entry.remoteH264Decode;
      entry.remoteH264Decode = meta.h264Decode;
      if (prevH264Decode !== meta.h264Decode) {
        const outboundPreferRoyaltyFree = entry.remoteH264Decode === false;
        let updatedAnyVideoSender = false;
        if (entry.senders.screenVideo) {
          applyVideoCodecPreferences(
            entry.pc,
            entry.senders.screenVideo,
            'screen',
            this.preferRoyaltyFreeVideo,
            { outboundPreferRoyaltyFree }
          );
          updatedAnyVideoSender = true;
        }
        if (entry.senders.cameraVideo) {
          applyVideoCodecPreferences(
            entry.pc,
            entry.senders.cameraVideo,
            'camera',
            this.preferRoyaltyFreeVideo,
            { outboundPreferRoyaltyFree }
          );
          updatedAnyVideoSender = true;
        }
        if (entry.senders.watchPartyVideo) {
          applyVideoCodecPreferences(
            entry.pc,
            entry.senders.watchPartyVideo,
            'screen',
            this.preferRoyaltyFreeVideo,
            { outboundPreferRoyaltyFree }
          );
          updatedAnyVideoSender = true;
        }
        // setCodecPreferences() only takes effect on the next SDP Offer/Answer:
        // when a remote peer declares h264Decode=false (e.g. Windows Desktop WebView2 joining a Web host),
        // immediately renegotiate so VP8/VP9 is selected instead of stalling at 0 H.264 frames!
        if (updatedAnyVideoSender && outboundPreferRoyaltyFree && !this.preferRoyaltyFreeVideo) {
          needsCodecRenegotiate = true;
        }
      }
    }

    entry.remoteMeta = {
      voiceStreamId,
      screenStreamId,
      screenAudioStreamId,
      cameraStreamId,
      watchPartyStreamId,
      watchPartyAudioStreamId,
      voiceMid,
      screenVideoMid,
      screenAudioMid,
      cameraMid,
      watchPartyVideoMid,
      watchPartyAudioMid,
      screenPreset,
      seq: opts?.allowSeqRebase ? incomingSeq : Math.max(incomingSeq, currentSeq),
    };

    if (
      !watchPartyStreamId &&
      !watchPartyVideoMid &&
      !watchPartyAudioMid &&
      entry.remoteWatchPartyStream
    ) {
      entry.remoteWatchPartyStream = null;
      this.onRemoteWatchPartyStream?.(entry.peerId, null);
    }

    if (
      !screenStreamId &&
      !screenVideoMid &&
      !screenAudioMid &&
      !entry.nativeRemoteVideoTrack &&
      entry.remoteScreenStream
    ) {
      entry.remoteScreenStream = null;
      this.onRemoteScreenStream?.(entry.peerId, null);
    }
    if (!cameraStreamId && !cameraMid && entry.remoteCameraStream) {
      entry.remoteCameraStream = null;
      this.onRemoteCameraStream?.(entry.peerId, null);
    }
    if (!voiceStreamId && !voiceMid && entry.remoteVoiceStream) {
      entry.remoteVoiceStream = null;
      this.onRemoteVoiceStream?.(entry.peerId, null);
    }

    this.reclassifyRemoteTracks(entry);
    if (needsCodecRenegotiate && this.isPeerActive(entry)) {
      this.scheduleNegotiation(entry);
    }
  }

  private recordVideoStops(entry: PeerEntry, hadScreen: boolean, hadCamera: boolean): void {
    // State can arrive before SDP removes a receiver. Never revive a stopped
    // source from that receiver while waiting for the next announcement.
    if (entry.profile.screenSharing) this.screenStopped.delete(entry);
    else if (hadScreen) {
      this.screenStopped.add(entry);
      this.closeNativeStreamPc(entry);
    }
    if (entry.profile.cameraOn) this.cameraStopped.delete(entry);
    else if (hadCamera) this.cameraStopped.add(entry);
  }

  private canReceiveCallVideo(entry: PeerEntry): boolean {
    const local = this.getLocalProfile().voiceChannel;
    // On initial negotiation a track can precede the first presence packet.
    return Boolean(local) && (entry.profile.voiceChannel === local ||
      (!entry.profile.voiceChannel && !entry.profile.stateSeq));
  }

  private reclassifyRemoteTracks(entry: PeerEntry): void {
    const transceivers = entry.pc.getTransceivers ? entry.pc.getTransceivers() : [];
    const receivers = entry.pc.getReceivers();
    const {
      voiceStreamId,
      screenStreamId,
      screenAudioStreamId,
      cameraStreamId,
      watchPartyStreamId,
      watchPartyAudioStreamId,
      voiceMid,
      screenVideoMid,
      screenAudioMid,
      cameraMid,
      watchPartyVideoMid,
      watchPartyAudioMid,
    } = entry.remoteMeta;
    const hasVoiceMeta = Boolean(voiceStreamId || voiceMid);
    const hasScreenMeta = Boolean(
      screenStreamId || screenAudioStreamId || screenVideoMid || screenAudioMid
    );
    const hasCameraMeta = Boolean(cameraStreamId || cameraMid);
    const hasWatchPartyMeta = Boolean(
      watchPartyStreamId || watchPartyAudioStreamId || watchPartyVideoMid || watchPartyAudioMid
    );

    const voiceTracks: MediaStreamTrack[] = [];
    const screenTracks: MediaStreamTrack[] = [];
    const cameraTracks: MediaStreamTrack[] = [];
    const watchPartyTracks: MediaStreamTrack[] = [];
    const claimedAudioIds = new Set<string>();
    const claimedVideoIds = new Set<string>();

    const isReceiverActive = (receiver: RTCRtpReceiver): boolean => {
      if (!receiver.track || receiver.track.readyState === 'ended') return false;
      const tr = transceivers.find((t) => t.receiver === receiver);
      if (!tr) return true;
      const trStopped =
        (tr.currentDirection as string | null) === 'stopped' ||
        (tr as unknown as { stopped?: boolean }).stopped === true;
      if (trStopped || tr.currentDirection === 'inactive' || tr.currentDirection === 'sendonly') {
        return false;
      }
      if (!tr.currentDirection) {
        const tagged = receiver.track as TaggedMediaStreamTrack;
        const arrivedViaOntrack = Boolean(tagged._lcMid || tagged._lcStreamId);
        if (
          entry.pc.signalingState === 'have-remote-offer' &&
          arrivedViaOntrack &&
          tr.direction !== 'inactive' &&
          tr.direction !== 'sendonly'
        ) {
          return true;
        }
        return false;
      }
      return tr.currentDirection === 'recvonly' || tr.currentDirection === 'sendrecv';
    };

    // Pass 1: classify active video receivers first so we know every streamId carrying screen/watch-party video
    const screenVideoStreamIds = new Set<string>();
    if (screenStreamId) screenVideoStreamIds.add(screenStreamId);
    const watchPartyVideoStreamIds = new Set<string>();
    if (watchPartyStreamId) watchPartyVideoStreamIds.add(watchPartyStreamId);

    for (const r of receivers) {
      if (!isReceiverActive(r)) continue;
      const track = r.track as TaggedMediaStreamTrack;
      if (track.kind !== 'video') continue;
      if (claimedVideoIds.has(track.id)) continue;
      const associatedStreamId = track._lcStreamId;
      const trackMid = this.getReceiverMid(entry.pc, r, track);

      if (
        (watchPartyVideoMid && trackMid === watchPartyVideoMid) ||
        (watchPartyStreamId && associatedStreamId === watchPartyStreamId)
      ) {
        claimedVideoIds.add(track.id);
        if (associatedStreamId) watchPartyVideoStreamIds.add(associatedStreamId);
        this.applyReceiverLatencyHint(r, WATCH_PARTY_PLAYOUT_DELAY_SEC);
        watchPartyTracks.push(track);
      } else if (cameraMid && trackMid === cameraMid) {
        claimedVideoIds.add(track.id);
        this.applyReceiverLatencyHint(r, CAMERA_PLAYOUT_DELAY_SEC);
        cameraTracks.push(track);
      } else if (screenVideoMid && trackMid === screenVideoMid) {
        claimedVideoIds.add(track.id);
        if (associatedStreamId) screenVideoStreamIds.add(associatedStreamId);
        this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
        screenTracks.push(track);
      } else if (cameraStreamId && associatedStreamId === cameraStreamId) {
        claimedVideoIds.add(track.id);
        this.applyReceiverLatencyHint(r, CAMERA_PLAYOUT_DELAY_SEC);
        cameraTracks.push(track);
      } else if (
        hasScreenMeta &&
        (!associatedStreamId || !cameraStreamId || associatedStreamId === screenStreamId)
      ) {
        claimedVideoIds.add(track.id);
        if (associatedStreamId) screenVideoStreamIds.add(associatedStreamId);
        this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
        screenTracks.push(track);
      } else if (hasWatchPartyMeta && !hasScreenMeta && !hasCameraMeta && !watchPartyVideoMid) {
        claimedVideoIds.add(track.id);
        if (associatedStreamId) watchPartyVideoStreamIds.add(associatedStreamId);
        this.applyReceiverLatencyHint(r, WATCH_PARTY_PLAYOUT_DELAY_SEC);
        watchPartyTracks.push(track);
      } else if (hasCameraMeta && !hasScreenMeta && !associatedStreamId) {
        claimedVideoIds.add(track.id);
        this.applyReceiverLatencyHint(r, CAMERA_PLAYOUT_DELAY_SEC);
        cameraTracks.push(track);
      } else if (!hasScreenMeta && !hasCameraMeta && !hasWatchPartyMeta) {
        // Offer/track arrived before media-meta: preserve live remote video instead of dropping it!
        claimedVideoIds.add(track.id);
        if (entry.profile.cameraOn && !entry.profile.screenSharing) {
          this.applyReceiverLatencyHint(r, CAMERA_PLAYOUT_DELAY_SEC);
          cameraTracks.push(track);
        } else {
          if (associatedStreamId) screenVideoStreamIds.add(associatedStreamId);
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
          screenTracks.push(track);
        }
      }
    }

    // Pass 2: classify active audio receivers with strict exclusivity:
    // - Authoritative mid match first (immune to replaceTrack streamId drift)
    // - Watch Party audio NEVER enters voiceTracks or screenTracks
    // - Screen audio (mid, streamId, or accompanying screen video) NEVER enters voiceTracks
    // - Each audio track.id can belong to AT MOST ONE destination stream
    // - When sender explicitly declares screenVideoMid with screenAudioMid === null (e.g. monitor / surfaceSwitching),
    //   never attach stale screen audio tracks to screenTracks!
    // - When offer/track arrives before media-meta (or early media-meta was dropped on MQTT QoS 0),
    //   preserve live non-screen remote voice audio instead of wiping remoteVoiceStream!
    const inVoiceChannel =
      Boolean(entry.profile.voiceChannel) && entry.profile.voiceChannel === this.getLocalProfile().voiceChannel;
    const senderDeclaredScreenVideoOnly = Boolean(screenVideoMid && !screenAudioMid);
    const isListenerScreenOnlyPeer = Boolean(
      hasScreenMeta && !hasVoiceMeta && !senderDeclaredScreenVideoOnly && entry.profile.screenSharing && !entry.profile.micAvailable
    );
    for (const r of receivers) {
      if (!isReceiverActive(r)) continue;
      const track = r.track as TaggedMediaStreamTrack;
      if (track.kind !== 'audio') continue;
      if (claimedAudioIds.has(track.id)) continue;
      const associatedStreamId = track._lcStreamId;
      const trackMid = this.getReceiverMid(entry.pc, r, track);
      const belongsToWatchPartyVideo = Boolean(
        track._lcIsWatchPartyAudio ||
          (associatedStreamId && watchPartyVideoStreamIds.has(associatedStreamId)) ||
          (watchPartyAudioStreamId && associatedStreamId === watchPartyAudioStreamId)
      );
      const belongsToScreenVideo = Boolean(
        !belongsToWatchPartyVideo &&
          (track._lcIsScreenAudio ||
            (associatedStreamId && screenVideoStreamIds.has(associatedStreamId)) ||
            (screenAudioStreamId && associatedStreamId === screenAudioStreamId))
      );

      if (watchPartyAudioMid && trackMid === watchPartyAudioMid) {
        claimedAudioIds.add(track.id);
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = true;
        this.applyReceiverLatencyHint(r, WATCH_PARTY_PLAYOUT_DELAY_SEC);
        watchPartyTracks.push(track);
      } else if (voiceMid && trackMid === voiceMid) {
        claimedAudioIds.add(track.id);
        // COMM-10: Clear stale audio tags when Unified Plan reuses a transceiver for voice!
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = false;
        this.applyReceiverLatencyHint(r, VOICE_PLAYOUT_DELAY_SEC);
        voiceTracks.push(track);
      } else if (screenAudioMid && trackMid === screenAudioMid) {
        claimedAudioIds.add(track.id);
        track._lcIsWatchPartyAudio = false;
        track._lcIsScreenAudio = true;
        this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
        screenTracks.push(track);
      } else if (belongsToWatchPartyVideo) {
        claimedAudioIds.add(track.id);
        if (hasWatchPartyMeta) {
          track._lcIsScreenAudio = false;
          track._lcIsWatchPartyAudio = true;
          this.applyReceiverLatencyHint(r, WATCH_PARTY_PLAYOUT_DELAY_SEC);
          watchPartyTracks.push(track);
        }
      } else if (belongsToScreenVideo) {
        claimedAudioIds.add(track.id);
        if (hasScreenMeta && !senderDeclaredScreenVideoOnly) {
          track._lcIsWatchPartyAudio = false;
          track._lcIsScreenAudio = true;
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
          screenTracks.push(track);
        }
      } else if (voiceStreamId && associatedStreamId === voiceStreamId) {
        claimedAudioIds.add(track.id);
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = false;
        this.applyReceiverLatencyHint(r, VOICE_PLAYOUT_DELAY_SEC);
        voiceTracks.push(track);
      } else if (hasVoiceMeta && !voiceMid && voiceTracks.length === 0) {
        claimedAudioIds.add(track.id);
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = false;
        this.applyReceiverLatencyHint(r, VOICE_PLAYOUT_DELAY_SEC);
        voiceTracks.push(track);
      } else if (
        !hasVoiceMeta &&
        inVoiceChannel &&
        voiceTracks.length === 0 &&
        !isListenerScreenOnlyPeer &&
        !(hasScreenMeta && entry.remoteMeta.seq > 0 && !entry.profile.micAvailable) &&
        !(hasWatchPartyMeta && entry.remoteMeta.seq > 0 && !entry.profile.micAvailable)
      ) {
        claimedAudioIds.add(track.id);
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = false;
        this.applyReceiverLatencyHint(r, VOICE_PLAYOUT_DELAY_SEC);
        voiceTracks.push(track);
      } else if (hasScreenMeta && !hasVoiceMeta && !senderDeclaredScreenVideoOnly) {
        claimedAudioIds.add(track.id);
        this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
        screenTracks.push(track);
      } else if (hasWatchPartyMeta && !hasVoiceMeta && !watchPartyAudioMid) {
        claimedAudioIds.add(track.id);
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = true;
        this.applyReceiverLatencyHint(r, WATCH_PARTY_PLAYOUT_DELAY_SEC);
        watchPartyTracks.push(track);
      }
    }

    const sameTrackSet = (stream: MediaStream | null, tracks: readonly MediaStreamTrack[]): boolean => {
      if (!stream) return false;
      const current = stream.getTracks();
      return current.length === tracks.length && tracks.every(track => current.includes(track));
    };

    const hasLiveUnmetaVoice = !hasVoiceMeta && voiceTracks.length > 0 && inVoiceChannel;
    if ((hasVoiceMeta || hasLiveUnmetaVoice) && voiceTracks.length > 0 && inVoiceChannel) {
      if (!sameTrackSet(entry.remoteVoiceStream, voiceTracks)) {
        const nextVoice = new MediaStream(voiceTracks);
        entry.remoteVoiceStream = nextVoice;
        this.onRemoteVoiceStream?.(entry.peerId, nextVoice);
      }
    } else if (entry.remoteVoiceStream) {
      entry.remoteVoiceStream = null;
      this.onRemoteVoiceStream?.(entry.peerId, null);
    }

    // Native GPU Zero-Copy video + optional pure-Rust Opus audio (Rust str0m)
    const liveNativeVideo =
      entry.nativeRemoteVideoTrack && entry.nativeRemoteVideoTrack.readyState !== 'ended'
        ? entry.nativeRemoteVideoTrack
        : null;
    const liveNativeAudio =
      entry.nativeRemoteAudioTrack && entry.nativeRemoteAudioTrack.readyState !== 'ended'
        ? entry.nativeRemoteAudioTrack
        : null;
    if (liveNativeVideo) {
      const screenAudioOnly = liveNativeAudio
        ? [liveNativeAudio]
        : screenTracks.filter((t) => t.kind === 'audio');
      screenTracks.length = 0;
      screenTracks.push(liveNativeVideo, ...screenAudioOnly);
    }

    const receiveVideo = this.canReceiveCallVideo(entry);
    const hasLiveUnmetaScreen =
      !hasScreenMeta && entry.remoteMeta.seq === 0 && screenTracks.some((t) => t.kind === 'video');
    if (
      receiveVideo && !this.screenStopped.has(entry) &&
      (liveNativeVideo || hasScreenMeta || hasLiveUnmetaScreen) &&
      screenTracks.some((t) => t.kind === 'video')
    ) {
      if (!sameTrackSet(entry.remoteScreenStream, screenTracks)) {
        const nextScreen = new MediaStream(screenTracks);
        entry.remoteScreenStream = nextScreen;
        this.onRemoteScreenStream?.(entry.peerId, nextScreen);
      }
    } else if (entry.remoteScreenStream) {
      entry.remoteScreenStream = null;
      this.onRemoteScreenStream?.(entry.peerId, null);
    }

    const hasLiveUnmetaCamera =
      !hasCameraMeta &&
      entry.remoteMeta.seq === 0 &&
      Boolean(entry.profile.cameraOn) &&
      cameraTracks.some((t) => t.kind === 'video');
    if (receiveVideo && !this.cameraStopped.has(entry) &&
        (hasCameraMeta || hasLiveUnmetaCamera) && cameraTracks.some((t) => t.kind === 'video')) {
      if (!sameTrackSet(entry.remoteCameraStream, cameraTracks)) {
        const nextCam = new MediaStream(cameraTracks);
        entry.remoteCameraStream = nextCam;
        this.onRemoteCameraStream?.(entry.peerId, nextCam);
      }
    } else if (entry.remoteCameraStream) {
      entry.remoteCameraStream = null;
      this.onRemoteCameraStream?.(entry.peerId, null);
    }

    if (hasWatchPartyMeta && watchPartyTracks.length > 0) {
      if (!sameTrackSet(entry.remoteWatchPartyStream, watchPartyTracks)) {
        const nextWp = new MediaStream(watchPartyTracks);
        entry.remoteWatchPartyStream = nextWp;
        this.onRemoteWatchPartyStream?.(entry.peerId, nextWp);
      }
    } else if (entry.remoteWatchPartyStream) {
      entry.remoteWatchPartyStream = null;
      this.onRemoteWatchPartyStream?.(entry.peerId, null);
    }
  }

  private handleRemoteTrack(entry: PeerEntry, event: RTCTrackEvent): void {
    const track = event.track as TaggedMediaStreamTrack;
    const stream = event.streams[0] ?? null;
    if (stream) {
      track._lcStreamId = stream.id;
    }
    const eventMid =
      typeof event.transceiver?.mid === 'string' && event.transceiver.mid.length > 0
        ? event.transceiver.mid
        : this.getReceiverMid(entry.pc, event.receiver, track);
    if (eventMid) {
      track._lcMid = eventMid;
    }

    const {
      voiceStreamId,
      screenStreamId,
      screenAudioStreamId,
      cameraStreamId,
      watchPartyStreamId,
      watchPartyAudioStreamId,
      voiceMid,
      screenVideoMid,
      screenAudioMid,
      cameraMid,
      watchPartyVideoMid,
      watchPartyAudioMid,
    } = entry.remoteMeta;

    let onUnmute: (() => void) | null = null;
    const bindUnmuteHint = (delaySec: number): void => {
      onUnmute = () => {
        if (this.peers.get(entry.peerId) !== entry) return;
        this.applyReceiverLatencyHint(event.receiver, delaySec);
      };
      track.addEventListener('unmute', onUnmute);
    };

    if (track.kind === 'video') {
      const isWatchPartyVideo = Boolean(
        (watchPartyVideoMid && eventMid === watchPartyVideoMid) ||
          (watchPartyStreamId && stream && stream.id === watchPartyStreamId) ||
          (Boolean(watchPartyStreamId) && !watchPartyVideoMid &&
            !screenStreamId &&
            !screenVideoMid &&
            !cameraStreamId &&
            !cameraMid)
      );
      const isCameraVideo =
        !isWatchPartyVideo &&
        ((Boolean(cameraMid) && eventMid === cameraMid) ||
          (!(Boolean(screenVideoMid) && eventMid === screenVideoMid) &&
            ((Boolean(cameraStreamId) && Boolean(stream) && stream?.id === cameraStreamId) ||
              (!screenStreamId && !screenVideoMid && Boolean(cameraStreamId || cameraMid)) ||
              (!screenStreamId &&
                !screenVideoMid &&
                !cameraStreamId &&
                !cameraMid &&
                Boolean(entry.profile.cameraOn) &&
                !entry.profile.screenSharing) ||
              (Boolean(entry.remoteScreenStream?.getVideoTracks().length) &&
                Boolean(stream) &&
                Boolean(screenStreamId) &&
                stream?.id !== screenStreamId))));

      if (!isWatchPartyVideo && (!this.canReceiveCallVideo(entry) ||
          (isCameraVideo ? this.cameraStopped.has(entry) : this.screenStopped.has(entry)))) return;
      if (isWatchPartyVideo) {
        // Exclusivity invariant: ensure Watch Party video never lingers inside screen or camera streams
        if (entry.remoteScreenStream?.getTracks().some((t) => t.id === track.id)) {
          const remScreen = entry.remoteScreenStream
            .getTracks()
            .filter((t) => t.id !== track.id && t.readyState !== 'ended');
          if (!remScreen.some((t) => t.kind === 'video')) {
            entry.remoteScreenStream = null;
            this.onRemoteScreenStream?.(entry.peerId, null);
          } else {
            entry.remoteScreenStream = new MediaStream(remScreen);
            this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
          }
        }
        if (entry.remoteCameraStream?.getTracks().some((t) => t.id === track.id)) {
          const remCam = entry.remoteCameraStream
            .getTracks()
            .filter((t) => t.id !== track.id && t.readyState !== 'ended');
          if (!remCam.some((t) => t.kind === 'video')) {
            entry.remoteCameraStream = null;
            this.onRemoteCameraStream?.(entry.peerId, null);
          } else {
            entry.remoteCameraStream = new MediaStream(remCam);
            this.onRemoteCameraStream?.(entry.peerId, entry.remoteCameraStream);
          }
        }
        this.applyReceiverLatencyHint(event.receiver, WATCH_PARTY_PLAYOUT_DELAY_SEC);
        this.scheduleGuardedTimer(80, () => {
          if (this.peers.get(entry.peerId) === entry) {
            this.applyReceiverLatencyHint(event.receiver, WATCH_PARTY_PLAYOUT_DELAY_SEC);
          }
        });
        bindUnmuteHint(WATCH_PARTY_PLAYOUT_DELAY_SEC);
        const preservedWp = (entry.remoteWatchPartyStream?.getTracks() ?? []).filter(
          (t) => t.kind !== 'video' && t.id !== track.id && t.readyState !== 'ended'
        );
        entry.remoteWatchPartyStream = new MediaStream([...preservedWp, track]);
        this.onRemoteWatchPartyStream?.(entry.peerId, entry.remoteWatchPartyStream);
      } else if (isCameraVideo) {
        this.applyReceiverLatencyHint(event.receiver, CAMERA_PLAYOUT_DELAY_SEC);
        this.scheduleGuardedTimer(80, () => {
          if (this.peers.get(entry.peerId) === entry) {
            this.applyReceiverLatencyHint(event.receiver, CAMERA_PLAYOUT_DELAY_SEC);
          }
        });
        bindUnmuteHint(CAMERA_PLAYOUT_DELAY_SEC);
        const preservedCam = (entry.remoteCameraStream?.getTracks() ?? []).filter(
          (t) => t.kind !== 'video' && t.id !== track.id && t.readyState !== 'ended'
        );
        entry.remoteCameraStream = new MediaStream([...preservedCam, track]);
        this.onRemoteCameraStream?.(entry.peerId, entry.remoteCameraStream);
      } else {
        this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
        this.scheduleGuardedTimer(80, () => {
          if (this.peers.get(entry.peerId) === entry) {
            this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
          }
        });
        bindUnmuteHint(SCREEN_PLAYOUT_DELAY_SEC);
        const preservedScreen = (entry.remoteScreenStream?.getTracks() ?? []).filter(
          (t) =>
            t.kind !== 'video' &&
            t.id !== track.id &&
            t.readyState !== 'ended' &&
            !(screenVideoMid && !screenAudioMid && t.kind === 'audio')
        );
        entry.remoteScreenStream = new MediaStream([...preservedScreen, track]);
        this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
      }
    } else if (track.kind === 'audio') {
      const isWatchPartyAudio = Boolean(
        (watchPartyAudioMid && eventMid === watchPartyAudioMid) ||
          (watchPartyAudioStreamId && stream && stream.id === watchPartyAudioStreamId) ||
          (watchPartyStreamId && stream && stream.id === watchPartyStreamId)
      );
      if (isWatchPartyAudio) {
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = true;
        if (entry.remoteScreenStream?.getTracks().some((t) => t.id === track.id)) {
          const remScreen = entry.remoteScreenStream
            .getTracks()
            .filter((t) => t.id !== track.id && t.readyState !== 'ended');
          if (!remScreen.some((t) => t.kind === 'video')) {
            entry.remoteScreenStream = null;
            this.onRemoteScreenStream?.(entry.peerId, null);
          } else {
            entry.remoteScreenStream = new MediaStream(remScreen);
            this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
          }
        }
        if (entry.remoteVoiceStream?.getTracks().some((t) => t.id === track.id)) {
          const remVoice = entry.remoteVoiceStream
            .getTracks()
            .filter((t) => t.id !== track.id && t.readyState !== 'ended');
          if (remVoice.length === 0) {
            entry.remoteVoiceStream = null;
            this.onRemoteVoiceStream?.(entry.peerId, null);
          } else {
            entry.remoteVoiceStream = new MediaStream(remVoice);
            this.onRemoteVoiceStream?.(entry.peerId, entry.remoteVoiceStream);
          }
        }
        this.applyReceiverLatencyHint(event.receiver, WATCH_PARTY_PLAYOUT_DELAY_SEC);
        this.scheduleGuardedTimer(80, () => {
          if (this.peers.get(entry.peerId) === entry) {
            this.applyReceiverLatencyHint(event.receiver, WATCH_PARTY_PLAYOUT_DELAY_SEC);
          }
        });
        bindUnmuteHint(WATCH_PARTY_PLAYOUT_DELAY_SEC);
        const preservedWp = (entry.remoteWatchPartyStream?.getTracks() ?? []).filter(
          (t) => t.kind !== 'audio' && t.id !== track.id && t.readyState !== 'ended'
        );
        entry.remoteWatchPartyStream = new MediaStream([...preservedWp, track]);
        this.onRemoteWatchPartyStream?.(entry.peerId, entry.remoteWatchPartyStream);
      } else {
      const streamHasScreenVideo = Boolean(
        stream && stream.getVideoTracks().length > 0 && (!cameraStreamId || stream.id !== cameraStreamId)
      );
      if (streamHasScreenVideo) {
        track._lcIsScreenAudio = true;
      }

      let isScreenAudio: boolean;
      if (voiceMid && eventMid === voiceMid) {
        isScreenAudio = false;
      } else if (screenAudioMid && eventMid === screenAudioMid) {
        isScreenAudio = true;
      } else {
        isScreenAudio =
          streamHasScreenVideo ||
          (Boolean(screenAudioStreamId) && Boolean(stream) && stream?.id === screenAudioStreamId) ||
          (Boolean(screenStreamId) && Boolean(stream) && stream?.id === screenStreamId) ||
          (Boolean(screenStreamId) &&
            Boolean(voiceStreamId) &&
            Boolean(stream) &&
            stream?.id !== voiceStreamId) ||
          (!voiceStreamId && !voiceMid && Boolean(screenStreamId || screenAudioStreamId || screenAudioMid)) ||
          (!voiceStreamId && !voiceMid && entry.profile.screenSharing && !entry.profile.micAvailable) ||
          (!voiceStreamId &&
            !voiceMid &&
            entry.remoteVoiceStream !== null &&
            entry.remoteVoiceStream
              .getAudioTracks()
              .some((t) => t.id !== track.id && t.readyState === 'live'));
      }

      if (isScreenAudio && (!this.canReceiveCallVideo(entry) || this.screenStopped.has(entry))) return;
      if (isScreenAudio) {
        track._lcIsWatchPartyAudio = false;
        track._lcIsScreenAudio = true;
        // Exclusivity invariant: ensure this audio track is never also present in remoteVoiceStream
        if (entry.remoteVoiceStream) {
          const remainingVoice = entry.remoteVoiceStream
            .getAudioTracks()
            .filter((t) => t.id !== track.id && t.readyState !== 'ended');
          if (remainingVoice.length !== entry.remoteVoiceStream.getAudioTracks().length) {
            if (remainingVoice.length === 0) {
              entry.remoteVoiceStream = null;
              this.onRemoteVoiceStream?.(entry.peerId, null);
            } else {
              entry.remoteVoiceStream = new MediaStream(remainingVoice);
              this.onRemoteVoiceStream?.(entry.peerId, entry.remoteVoiceStream);
            }
          }
        }
        this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
        this.scheduleGuardedTimer(80, () => {
          if (this.peers.get(entry.peerId) === entry) {
            this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
          }
        });
        bindUnmuteHint(SCREEN_PLAYOUT_DELAY_SEC);
        const preservedScreen = (entry.remoteScreenStream?.getTracks() ?? []).filter(
          (t) => t.kind !== 'audio' && t.id !== track.id && t.readyState !== 'ended'
        );
        entry.remoteScreenStream = new MediaStream([...preservedScreen, track]);
        this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
      } else {
        // COMM-10: Clear recycled transceiver tags so voice tracks never get misrouted on reclassify!
        track._lcIsScreenAudio = false;
        track._lcIsWatchPartyAudio = false;
        // Exclusivity invariant: ensure this voice track is never also present in remoteScreenStream
        if (entry.remoteScreenStream) {
          const remainingScreen = entry.remoteScreenStream
            .getTracks()
            .filter((t) => t.id !== track.id && t.readyState !== 'ended');
          if (remainingScreen.length !== entry.remoteScreenStream.getTracks().length) {
            if (!remainingScreen.some((t) => t.kind === 'video')) {
              entry.remoteScreenStream = null;
              this.onRemoteScreenStream?.(entry.peerId, null);
            } else {
              entry.remoteScreenStream = new MediaStream(remainingScreen);
              this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
            }
          }
        }
        this.applyReceiverLatencyHint(event.receiver, VOICE_PLAYOUT_DELAY_SEC);
        this.scheduleGuardedTimer(80, () => {
          if (this.peers.get(entry.peerId) === entry) {
            this.applyReceiverLatencyHint(event.receiver, VOICE_PLAYOUT_DELAY_SEC);
          }
        });
        bindUnmuteHint(VOICE_PLAYOUT_DELAY_SEC);
        const preservedVoice = (entry.remoteVoiceStream?.getTracks() ?? []).filter(
          (t) => t.kind !== 'audio' && t.id !== track.id && t.readyState !== 'ended'
        );
        if (entry.profile.voiceChannel && entry.profile.voiceChannel === this.getLocalProfile().voiceChannel) {
          entry.remoteVoiceStream = new MediaStream([...preservedVoice, track]);
          this.onRemoteVoiceStream?.(entry.peerId, entry.remoteVoiceStream);
        }
      }
      }
    }

    const onEnd = (): void => {
      if (onUnmute) {
        try {
          track.removeEventListener('unmute', onUnmute);
        } catch {
          // ignore
        }
        onUnmute = null;
      }
      try {
        track.removeEventListener('ended', onEnd);
      } catch {
        // ignore
      }
      if (this.peers.get(entry.peerId) !== entry) return;
      if (entry.remoteCameraStream && entry.remoteCameraStream.getTracks().some((t) => t.id === track.id)) {
        const rem = entry.remoteCameraStream
          .getTracks()
          .filter((t) => t.id !== track.id && t.readyState !== 'ended');
        if (!rem.some((t) => t.kind === 'video')) {
          entry.remoteCameraStream = null;
          this.onRemoteCameraStream?.(entry.peerId, null);
        } else {
          entry.remoteCameraStream = new MediaStream(rem);
          this.onRemoteCameraStream?.(entry.peerId, entry.remoteCameraStream);
        }
      }
      if (entry.remoteScreenStream && entry.remoteScreenStream.getTracks().some((t) => t.id === track.id)) {
        const rem = entry.remoteScreenStream
          .getTracks()
          .filter((t) => t.id !== track.id && t.readyState !== 'ended');
        if (!rem.some((t) => t.kind === 'video')) {
          entry.remoteScreenStream = null;
          this.onRemoteScreenStream?.(entry.peerId, null);
        } else {
          entry.remoteScreenStream = new MediaStream(rem);
          this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
        }
      }
      if (entry.remoteWatchPartyStream && entry.remoteWatchPartyStream.getTracks().some((t) => t.id === track.id)) {
        const rem = entry.remoteWatchPartyStream
          .getTracks()
          .filter((t) => t.id !== track.id && t.readyState !== 'ended');
        if (rem.length === 0) {
          entry.remoteWatchPartyStream = null;
          this.onRemoteWatchPartyStream?.(entry.peerId, null);
        } else {
          entry.remoteWatchPartyStream = new MediaStream(rem);
          this.onRemoteWatchPartyStream?.(entry.peerId, entry.remoteWatchPartyStream);
        }
      }
      if (entry.remoteVoiceStream && entry.remoteVoiceStream.getTracks().some((t) => t.id === track.id)) {
        const rem = entry.remoteVoiceStream
          .getTracks()
          .filter((t) => t.id !== track.id && t.readyState !== 'ended');
        if (!rem.some((t) => t.kind === 'audio')) {
          entry.remoteVoiceStream = null;
          this.onRemoteVoiceStream?.(entry.peerId, null);
        } else {
          entry.remoteVoiceStream = new MediaStream(rem);
          this.onRemoteVoiceStream?.(entry.peerId, entry.remoteVoiceStream);
        }
      }
    };

    track.addEventListener('ended', onEnd);
  }

  private closeNativeStreamPc(entry: PeerEntry): void {
    if (entry.nativeConnectTimer) {
      clearTimeout(entry.nativeConnectTimer);
      entry.nativeConnectTimer = null;
    }
    const npc = entry.nativeStreamPc;
    entry.nativeStreamPc = null;
    entry.nativeStreamSessionId = null;
    entry.nativeRemoteVideoTrack = null;
    entry.nativeRemoteAudioTrack = null;
    entry.nativeStreamMeta = null;
    entry.nativePendingCandidates.length = 0;
    if (npc) {
      npc.ontrack = null;
      npc.onicecandidate = null;
      npc.onconnectionstatechange = null;
      npc.oniceconnectionstatechange = null;
      try {
        npc.close();
      } catch {
        // ignore
      }
    }
  }

  sendNativeStreamSignal(peerId: string, payload: NativeStreamSignalPayload): void {
    if (this.destroyed || !this.isPeerAdmitted(peerId)) return;
    const entry = this.peers.get(peerId);
    if (entry && this.isPeerActive(entry)) {
      const res = this.sendPeerSignal(entry, payload as unknown as Record<string, unknown>);
      if (res && typeof res.catch === 'function') {
        res.catch(() => {});
      }
      return;
    }
    const fallback = this.signaling.sendSignal(
      peerId,
      payload as unknown as Record<string, unknown>
    );
    if (fallback && typeof fallback.catch === 'function') {
      fallback.catch(() => {});
    }
  }

  getVoiceChannelPeerIds(): string[] {
    const localVoice = this.getLocalProfile().voiceChannel;
    if (!localVoice) return [];
    const out: string[] = [];
    for (const entry of this.peers.values()) {
      if (this.isPeerActive(entry) && entry.profile.voiceChannel === localVoice) {
        out.push(entry.peerId);
      }
    }
    return out;
  }

  requestNativeStreamKeyframe(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry || !entry.nativeStreamSessionId) return;
    this.sendNativeStreamSignal(peerId, {
      type: 'native-stream-signal',
      action: 'keyframe',
      sessionId: entry.nativeStreamSessionId,
    });
  }

  /**
   * Actively requests a remote peer's live screen stream (covers both Desktop Native Zero-Copy
   * `str0m` broadcasts via `request-offer` AND Web/WebView2 WebRTC shares via `media-meta-req` +
   * `renegotiate`), preventing viewers from staying stuck on "Conectando transmissão..." after rejoin.
   */
  requestRemoteScreenStream(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry || entry.pc.signalingState === 'closed') return;
    this.sendNativeStreamSignal(peerId, {
      type: 'native-stream-signal',
      action: 'request-offer',
      sessionId: '',
    });
    if (entry.dc?.readyState === 'open') {
      this.sendToPeer(entry, { type: 'media-meta-req' });
    }
    this.requestRenegotiate(peerId);
  }

  getRemoteWatchPartyStream(peerId: string): MediaStream | null {
    const entry = this.peers.get(peerId);
    return entry?.remoteWatchPartyStream ?? null;
  }

  private handleRemoteWatchPartyStreamRequest(entry: PeerEntry, forceKeyframe = false): void {
    if (!this.isPeerActive(entry)) return;
    if (this.localWatchPartyStream) {
      this.syncMediaToPeer(entry);
      if (entry.senders.watchPartyVideo) {
        this.applyWatchPartyVideoBitrate(entry.senders.watchPartyVideo);
      }
      this.onWatchPartyStreamRequested?.(entry.peerId);
      if (
        entry.pc.signalingState === 'stable' &&
        (forceKeyframe || this.hasPendingTransceiverNegotiation(entry))
      ) {
        this.scheduleNegotiation(entry);
      }
    } else {
      this.sendMediaMetaToPeer(entry);
    }
  }

  requestRemoteWatchPartyStream(peerId: string, opts?: { forceRenegotiate?: boolean }): void {
    const entry = this.peers.get(peerId);
    if (!entry || entry.pc.signalingState === 'closed') return;
    const forceRenegotiate = Boolean(opts?.forceRenegotiate);
    // Immediately rescue any already-received Watch Party track waiting for reclassification
    this.reclassifyRemoteTracks(entry);
    if (entry.dc?.readyState === 'open') {
      this.sendToPeer(entry, { type: 'media-meta-req' });
      this.sendToPeer(entry, {
        type: 'watch-party-stream-req',
        forceKeyframe: forceRenegotiate,
      });
    } else {
      void Promise.resolve(
        this.signaling.sendSignal(entry.peerId, {
          type: 'watch-party-stream-req',
          forceKeyframe: forceRenegotiate,
        })
      ).catch(() => {});
    }
    const hasLiveWpVideo = Boolean(
      entry.remoteWatchPartyStream &&
        entry.remoteWatchPartyStream.getVideoTracks().some((t) => t.readyState !== 'ended')
    );
    if (!hasLiveWpVideo || forceRenegotiate) {
      this.requestRenegotiate(peerId);
    }
  }

  private retireBroadcast(entry: PeerEntry, id: string | null): void {
    if (!id) return;
    const retired = this.retiredBroadcasts.get(entry) ?? new Set<string>();
    retired.add(id);
    if (retired.size > 16) retired.delete(retired.values().next().value!);
    this.retiredBroadcasts.set(entry, retired);
  }

  private async handleNativeStreamSignal(
    entry: PeerEntry,
    msg: NativeStreamSignalPayload
  ): Promise<void> {
    if (!this.isPeerActive(entry) || !msg || typeof msg !== 'object') return;
    const action = msg.action;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    if (!action) return;

    if (
      action === 'answer' ||
      action === 'keyframe' ||
      action === 'fallback-needed' ||
      action === 'request-offer'
    ) {
      this.onNativeStreamSignal?.(entry.peerId, msg);
      return;
    }

    if (action === 'candidate') {
      if (
        entry.nativeStreamPc &&
        entry.nativeStreamPc.signalingState !== 'closed' &&
        (!sessionId || entry.nativeStreamSessionId === sessionId)
      ) {
        const candStr = typeof msg.candidate === 'string' ? msg.candidate : '';
        if (!candStr) return;
        const candInit: RTCIceCandidateInit = {
          candidate: candStr,
          sdpMid: msg.sdpMid ?? '0',
          sdpMLineIndex: typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : 0,
        };
        if (!entry.nativeStreamPc.remoteDescription) {
          if (entry.nativePendingCandidates.length < 64) {
            entry.nativePendingCandidates.push(candInit);
          }
        } else {
          try {
            await entry.nativeStreamPc.addIceCandidate(candInit);
          } catch {
            // ignore stale candidate
          }
        }
        return;
      }
      // Sender-side trickle candidate from remote receiver browser -> forward to Rust str0m!
      this.onNativeStreamSignal?.(entry.peerId, msg);
      return;
    }

    if (action === 'stop') {
      // A viewer leaving voice does not end the host's broadcast. They can
      // return to the same session without the host starting over.
      if (msg.reason !== 'viewer-left' && this.canReceiveCallVideo(entry)) {
        this.retireBroadcast(entry, sessionId || entry.nativeStreamSessionId);
      }
      if (!sessionId || !entry.nativeStreamSessionId || entry.nativeStreamSessionId === sessionId) {
        this.closeNativeStreamPc(entry);
        this.reclassifyRemoteTracks(entry);
      }
      return;
    }

    if (action === 'offer') {
      if ((entry.profile.voiceChannel || entry.profile.stateSeq) && !this.canReceiveCallVideo(entry)) return;
      if (this.screenStopped.has(entry)) return;
      const offerSdp = typeof msg.sdp === 'string' ? msg.sdp : '';
      if (!offerSdp || this.retiredBroadcasts.get(entry)?.has(sessionId)) return;
      const previous = entry.nativeStreamPc;
      if (sessionId && entry.nativeStreamSessionId === sessionId && previous &&
          this.nativeOffers.get(previous) === offerSdp &&
          previous.connectionState !== 'closed' && previous.connectionState !== 'failed') {
        // A repeated signal can mean the answer was lost. Keep the decoder alive.
        const sdp = previous.localDescription?.sdp;
        if (sdp) this.sendNativeStreamSignal(entry.peerId, {
          type: 'native-stream-signal', action: 'answer', sessionId, sdp,
        });
        return;
      }
      if (sessionId && sessionId !== entry.nativeStreamSessionId) {
        this.retireBroadcast(entry, entry.nativeStreamSessionId);
      }
      this.closeNativeStreamPc(entry);
      const nativePc = new RTCPeerConnection({
        iceServers: this.getIceServers(),
        iceCandidatePoolSize: 2,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });
      entry.nativeStreamPc = nativePc;
      this.nativeOffers.set(nativePc, offerSdp);
      entry.nativeStreamSessionId = sessionId || `nat_${Date.now()}`;
      const normalizedCodec =
        typeof msg.codec === 'string' && msg.codec.trim().length > 0
          ? msg.codec.trim().toUpperCase()
          : null;
      entry.nativeStreamMeta = {
        encoderName: typeof msg.encoderName === 'string' ? msg.encoderName : null,
        zeroCopyVram: msg.zeroCopyVram === true,
        width: typeof msg.width === 'number' && msg.width > 0 ? msg.width : null,
        height: typeof msg.height === 'number' && msg.height > 0 ? msg.height : null,
        fps: typeof msg.fps === 'number' && msg.fps > 0 ? msg.fps : null,
        codec: normalizedCodec,
      };
      entry.nativePendingCandidates.length = 0;

      const boundSessionId = entry.nativeStreamSessionId;
      let fallbackTriggered = false;
      const clearNativeConnectTimer = (): void => {
        if (entry.nativeConnectTimer) {
          clearTimeout(entry.nativeConnectTimer);
          entry.nativeConnectTimer = null;
        }
      };
      const triggerNativeFallback = (reason: string): void => {
        if (fallbackTriggered || entry.nativeStreamPc !== nativePc) return;
        fallbackTriggered = true;
        clearNativeConnectTimer();
        this.closeNativeStreamPc(entry);
        this.reclassifyRemoteTracks(entry);
        this.sendNativeStreamSignal(entry.peerId, {
          type: 'native-stream-signal',
          action: 'fallback-needed',
          sessionId: boundSessionId,
          reason,
        });
      };
      nativePc.onicecandidate = ({ candidate }) => {
        if (!candidate || entry.nativeStreamPc !== nativePc) return;
        const candStr = candidate.candidate || '';
        if (!candStr) return;
        this.sendNativeStreamSignal(entry.peerId, {
          type: 'native-stream-signal',
          action: 'candidate',
          sessionId: boundSessionId,
          candidate: candStr,
          sdpMid: candidate.sdpMid ?? '0',
          sdpMLineIndex: candidate.sdpMLineIndex ?? 0,
        });
      };

      nativePc.ontrack = (ev: RTCTrackEvent) => {
        if (entry.nativeStreamPc !== nativePc) return;
        const track = ev.track;
        if (!track || (track.kind !== 'video' && track.kind !== 'audio')) return;
        this.applyReceiverLatencyHint(ev.receiver, SCREEN_PLAYOUT_DELAY_SEC);
        // Re-pin 0ms jitterBufferTarget/playoutDelayHint on unmute & early ticks (Moonlight-style 0-queue decode)
        const onUnmute = (): void => {
          if (entry.nativeStreamPc !== nativePc) return;
          this.applyReceiverLatencyHint(ev.receiver, SCREEN_PLAYOUT_DELAY_SEC);
        };
        track.addEventListener('unmute', onUnmute);
        if (track.kind === 'video') {
          track.addEventListener('ended', () => {
            track.removeEventListener('unmute', onUnmute);
            if (entry.nativeRemoteVideoTrack === track) {
              entry.nativeRemoteVideoTrack = null;
              this.reclassifyRemoteTracks(entry);
            }
          });
          entry.nativeRemoteVideoTrack = track;
        } else {
          (track as TaggedMediaStreamTrack)._lcIsScreenAudio = true;
          track.addEventListener('ended', () => {
            track.removeEventListener('unmute', onUnmute);
            if (entry.nativeRemoteAudioTrack === track) {
              entry.nativeRemoteAudioTrack = null;
              this.reclassifyRemoteTracks(entry);
            }
          });
          entry.nativeRemoteAudioTrack = track;
        }
        this.reclassifyRemoteTracks(entry);
        this.scheduleGuardedTimer(150, () => {
          if (entry.nativeStreamPc === nativePc) {
            this.applyReceiverLatencyHint(ev.receiver, SCREEN_PLAYOUT_DELAY_SEC);
          }
        });
        this.scheduleGuardedTimer(600, () => {
          if (entry.nativeStreamPc === nativePc) {
            this.applyReceiverLatencyHint(ev.receiver, SCREEN_PLAYOUT_DELAY_SEC);
          }
        });
      };

      const waitForNativeRecovery = (): void => {
        if (entry.nativeConnectTimer) return;
        entry.nativeConnectTimer = setTimeout(() => {
          if (entry.nativeStreamPc !== nativePc) return;
          entry.nativeConnectTimer = null;
          if (nativePc.iceConnectionState !== 'disconnected' && nativePc.connectionState !== 'disconnected') return;
          // A single viewer's outage should not switch the host and every viewer to another encoder.
          this.closeNativeStreamPc(entry);
          this.reclassifyRemoteTracks(entry);
          this.lastScreenSelfHealAt.set(entry.peerId, Date.now());
          this.requestRemoteScreenStream(entry.peerId);
        }, 6000);
      };
      nativePc.oniceconnectionstatechange = () => {
        if (entry.nativeStreamPc !== nativePc) return;
        if (
          nativePc.iceConnectionState === 'connected' ||
          nativePc.iceConnectionState === 'completed'
        ) {
          clearNativeConnectTimer();
          this.applyAllReceiverLatencyHints(entry);
          // Request fresh IDR immediately upon ICE connect + a staggered follow-up once
          // `<video>` / HW decoder finishes attaching so viewers never start on a black screen.
          this.requestNativeStreamKeyframe(entry.peerId);
          this.scheduleGuardedTimer(350, () => {
            if (entry.nativeStreamPc === nativePc && this.isPcConnected(nativePc)) {
              this.requestNativeStreamKeyframe(entry.peerId);
            }
          });
        } else if (nativePc.iceConnectionState === 'disconnected') {
          waitForNativeRecovery();
        } else if (nativePc.iceConnectionState === 'failed') {
          triggerNativeFallback('native-ice-failed');
        }
      };

      nativePc.onconnectionstatechange = () => {
        if (entry.nativeStreamPc !== nativePc) return;
        if (nativePc.connectionState === 'connected') {
          clearNativeConnectTimer();
          this.applyAllReceiverLatencyHints(entry);
        } else if (nativePc.connectionState === 'disconnected') {
          waitForNativeRecovery();
        } else if (nativePc.connectionState === 'failed') {
          triggerNativeFallback('native-connection-failed');
        } else if (nativePc.connectionState === 'closed') {
          clearNativeConnectTimer();
          this.closeNativeStreamPc(entry);
          this.reclassifyRemoteTracks(entry);
        }
      };

      try {
        await nativePc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
        if (entry.nativeStreamPc !== nativePc) return;
        while (entry.nativePendingCandidates.length > 0) {
          const c = entry.nativePendingCandidates.shift();
          if (!c) continue;
          try {
            await nativePc.addIceCandidate(c);
          } catch {
            // ignore stale candidate
          }
        }
        const answer = await nativePc.createAnswer();
        if (entry.nativeStreamPc !== nativePc) return;
        await nativePc.setLocalDescription(answer);
        if (entry.nativeStreamPc !== nativePc) return;
        const answerSdp = nativePc.localDescription?.sdp || answer.sdp || '';
        if (!answerSdp) {
          throw new Error('Empty native-stream Answer SDP');
        }
        this.sendNativeStreamSignal(entry.peerId, {
          type: 'native-stream-signal',
          action: 'answer',
          sessionId: boundSessionId,
          sdp: answerSdp,
        });
        clearNativeConnectTimer();
        entry.nativeConnectTimer = setTimeout(() => {
          if (entry.nativeStreamPc !== nativePc) return;
          entry.nativeConnectTimer = null;
          const isConnected = this.isPcConnected(nativePc);
          if (!isConnected) {
            triggerNativeFallback('native-ice-connect-timeout');
          }
        }, 6000);
      } catch (err) {
        triggerNativeFallback(err instanceof Error ? err.message : String(err));
      }
    }
  }

  private clearRemoteStreams(entry: PeerEntry, opts?: { keepWatchParty?: boolean }): void {
    this.closeNativeStreamPc(entry);
    if (entry.remoteVoiceStream) {
      entry.remoteVoiceStream = null;
      this.onRemoteVoiceStream?.(entry.peerId, null);
    }
    if (entry.remoteScreenStream) {
      entry.remoteScreenStream = null;
      this.onRemoteScreenStream?.(entry.peerId, null);
    }
    if (entry.remoteCameraStream) {
      entry.remoteCameraStream = null;
      this.onRemoteCameraStream?.(entry.peerId, null);
    }
    if (!opts?.keepWatchParty && entry.remoteWatchPartyStream) {
      entry.remoteWatchPartyStream = null;
      this.onRemoteWatchPartyStream?.(entry.peerId, null);
    }
  }

  async handleSignal(
    from: string,
    data: Record<string, unknown>,
    profile?: Partial<RTCPeerProfile>
  ): Promise<void> {
    await this.handleSignals([{ from, data, profile }]);
  }

  async handleSignals(signals: readonly RTCSignalEnvelope[]): Promise<void> {
    if (this.destroyed) return;
    const tasks: Promise<void>[] = [];
    for (const sig of signals) {
      const { from, data, profile } = sig;
      if (!from || !data || from === this.localPeerId) continue;
      if (!this.isPeerAdmitted(from)) {
        if (this.peers.has(from)) {
          this.removePeer(from);
        }
        continue;
      }

      const entry = this.ensurePeer(from, profile ?? {});
      if (
        profile &&
        !entry.profile.voiceChannel &&
        entry.profile.stateSeq === 0 &&
        typeof profile.voiceChannel === 'string' &&
        profile.voiceChannel.length > 0
      ) {
        entry.profile = mergeSafePeerProfile(
          from,
          entry.profile,
          profile,
          Number(profile.stateSeq) || 0
        );
        this.syncMediaToPeer(entry);
      }
      tasks.push(this.enqueuePeerSignal(entry, () => this.processSingleSignal(entry, data)));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private hasPendingTransceiverNegotiation(entry: PeerEntry): boolean {
    if (typeof entry.pc.getTransceivers !== 'function') return true;
    const transceivers = entry.pc.getTransceivers();
    if (transceivers.length === 0) return true;
    const activeSenders = [
      entry.senders.voiceAudio,
      entry.senders.screenVideo,
      entry.senders.screenAudio,
      entry.senders.cameraVideo,
      entry.senders.watchPartyVideo,
      entry.senders.watchPartyAudio,
    ].filter((s): s is RTCRtpSender => Boolean(s));
    for (const sender of activeSenders) {
      const tr = transceivers.find((t) => t.sender === sender);
      if (!tr || (tr.currentDirection !== 'sendrecv' && tr.currentDirection !== 'sendonly')) {
        return true;
      }
    }
    for (const tr of transceivers) {
      if (tr.direction && tr.currentDirection && tr.direction !== tr.currentDirection) {
        return true;
      }
    }
    return false;
  }

  private async processSingleSignal(
    entry: PeerEntry,
    data: Record<string, unknown>
  ): Promise<void> {
    const { pc, peerId: from } = entry;
    if (!this.isPeerActive(entry)) {
      // A remote restart can replace the PC while its trickle candidates
      // are already queued behind the offer. Never forward across a leave
      // and rejoin, or without a match to the negotiated ICE credentials.
      const fresh = this.rebuiltPeers.get(entry);
      if (
        fresh &&
        this.isPeerActive(fresh) &&
        data.type === 'candidate' &&
        data.candidate &&
        typeof data.candidate === 'object'
      ) {
        const ufrag = candidateUfrag(data.candidate as RTCIceCandidateInit);
        if (ufrag && fresh.remoteIceUfrags.has(ufrag)) {
          return this.enqueuePeerSignal(fresh, () => this.processSingleSignal(fresh, data));
        }
      }
      return;
    }
    if (!this.isPeerAdmitted(from)) {
      this.removePeer(from);
      return;
    }
    if (data.type === 'media-meta') {
      this.handleRemoteMediaMeta(entry, data);
      return;
    }

    if (data.type === 'watch-party-stream-req') {
      this.handleRemoteWatchPartyStreamRequest(entry, Boolean(data.forceKeyframe));
      return;
    }

    if (data.type === 'native-stream-signal') {
      await this.handleNativeStreamSignal(entry, data as unknown as NativeStreamSignalPayload);
      return;
    }

    if (data.type === 'renegotiate') {
      if (!entry.polite) {
        await this.renegotiatePeer(entry, 'remote', Boolean(data.iceRestart));
      }
      return;
    }

    try {
      if (data.type === 'description' && data.description && typeof data.description === 'object') {
        const description = data.description as RTCSessionDescriptionInit;
        const readyForOffer =
          !entry.makingOffer &&
          (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
        const offerCollision = description.type === 'offer' && !readyForOffer;

        entry.ignoreOffer = !entry.polite && offerCollision;
        if (entry.ignoreOffer) return;

        let rolledBackLocalOffer = false;
        if (offerCollision && entry.polite && pc.signalingState === 'have-local-offer') {
          try {
            await pc.setLocalDescription({ type: 'rollback' });
            entry.offerSentAt = 0;
            rolledBackLocalOffer = true;
          } catch {
            // fall through to setRemoteDescriptionEnhanced
          }
        }

        const activeEntry = entry;
        const activePc = pc;
        const incomingOfferedKbps = extractSdpVideoMaxKbps(description.sdp);
        if (description.type === 'offer' && incomingOfferedKbps > 0) {
          activeEntry.remoteOfferedVideoMaxKbps = incomingOfferedKbps;
        }
        const effectiveVideoMaxKbps = this.getEffectiveVideoMaxKbps(activeEntry, description.sdp);
        const remoteVoiceMid = activeEntry.remoteMeta.voiceMid;
        activeEntry.isSettingRemoteAnswerPending = description.type === 'answer';
        try {
          await this.setRemoteDescriptionEnhanced(activePc, description, effectiveVideoMaxKbps, remoteVoiceMid);
        } catch (err) {
          if (!this.isPeerActive(activeEntry)) return;
          activeEntry.isSettingRemoteAnswerPending = false;
          const errName = err instanceof Error ? err.name : '';
          const errMsg = err instanceof Error ? err.message : String(err ?? '');
          const isGlareStateError =
            errName === 'InvalidStateError' || /InvalidStateError/i.test(errMsg);
          if (description.type === 'offer' && activePc.signalingState === 'have-local-offer') {
            // Signaling glare on the same PeerConnection: rollback cleanly WITHOUT tearing down the call!
            try {
              await activePc.setLocalDescription({ type: 'rollback' });
            } catch {
              if (activePc.signalingState === 'have-local-offer') {
                activeEntry.offerSentAt = Date.now();
                return;
              }
            }
            if (!this.isPeerActive(activeEntry)) return;
            activeEntry.offerSentAt = 0;
            rolledBackLocalOffer = true;
            await this.setRemoteDescriptionEnhanced(activePc, description, effectiveVideoMaxKbps, remoteVoiceMid);
          } else if (
            description.type === 'offer' &&
            activePc.signalingState === 'stable' &&
            activePc.remoteDescription &&
            !isGlareStateError
          ) {
            // Only rebuild PeerConnection on irreversible m-line/session mismatch in stable (e.g. remote crash/restart)
            const savedProfile = { ...activeEntry.profile };
            const offeredUfrags = sdpIceUfrags(description.sdp);
            const earlyCandidates = activeEntry.pendingCandidates.filter(candidate => {
              const ufrag = candidateUfrag(candidate);
              return ufrag && offeredUfrags.has(ufrag);
            });
            this.removePeer(from);
            const fresh = this.ensurePeer(from, savedProfile, { deferNegotiation: true });
            this.rebuiltPeers.set(activeEntry, fresh);
            fresh.pendingCandidates.push(...earlyCandidates);
            if (incomingOfferedKbps > 0) {
              fresh.remoteOfferedVideoMaxKbps = incomingOfferedKbps;
            }
            // Enqueue the incoming offer as the first serialized task on fresh.signalQueue BEFORE
            // releasing deferNegotiation so onnegotiationneeded -> createOffer() cannot self-glare.
            const rebuiltTask = this.enqueuePeerSignal(fresh, () =>
              this.processSingleSignal(fresh, data)
            );
            this.deferredNegotiationPeers.delete(fresh);
            return rebuiltTask;
          } else {
            throw err;
          }
        } finally {
          activeEntry.isSettingRemoteAnswerPending = false;
        }
        if (!this.isPeerActive(activeEntry)) return;

        if (description.type === 'answer') {
          activeEntry.offerSentAt = 0;
          activeEntry.offerRetryCount = 0;
          activeEntry.ignoreOffer = false;
        }

        // Immediately re-pin 0ms playout/jitterBuffer targets on every receiver right after setRemoteDescription
        this.applyAllReceiverLatencyHints(activeEntry);

        const previousUfrags = activeEntry.remoteIceUfrags;
        activeEntry.remoteIceUfrags = sdpIceUfrags(activePc.remoteDescription?.sdp);
        for (const c of activeEntry.pendingCandidates.splice(0)) {
          const ufrag = candidateUfrag(c);
          if (ufrag && activeEntry.remoteIceUfrags.size && !activeEntry.remoteIceUfrags.has(ufrag)) {
            if (!previousUfrags.has(ufrag)) activeEntry.pendingCandidates.push(c);
            continue;
          }
          try {
            await activePc.addIceCandidate(c);
          } catch {
            // ignore stale candidate
          }
          if (!this.isPeerActive(activeEntry)) return;
        }

        if (description.type === 'offer') {
          const hadOpenDc = Boolean(activeEntry.dc && activeEntry.dc.readyState === 'open');
          applyVideoCodecPreferences(activePc, null, 'screen', this.preferRoyaltyFreeVideo, {
            outboundPreferRoyaltyFree: activeEntry.remoteH264Decode === false,
          });
          const answer = await activePc.createAnswer();
          if (!this.isPeerActive(activeEntry)) return;
          // Preserve remote offered video bitrate ceiling in Answer SDP (prevents Web/720p viewer from throttling Desktop 1080p/4K!)
          const answerVoiceMid =
            this.getSenderMid(activePc, activeEntry.senders.voiceAudio) ?? activeEntry.remoteMeta.voiceMid;
          await this.setLocalDescriptionEnhanced(activePc, answer, effectiveVideoMaxKbps, answerVoiceMid);
          if (!this.isPeerActive(activeEntry)) return;
          this.applyAllReceiverLatencyHints(activeEntry);
          this.reclassifyRemoteTracks(activeEntry);
          this.syncNegotiatedMediaMetaIfChanged(activeEntry);
          await this.sendPeerSignal(
            activeEntry,
            {
              type: 'description',
              description: activePc.localDescription?.toJSON?.() ?? {
                type: activePc.localDescription?.type,
                sdp: activePc.localDescription?.sdp,
              },
            },
            { preferExternal: !hadOpenDc }
          );
          // Re-offer AFTER sending our Answer if polite rollback left any local tracks (e.g. screen share) unnegotiated!
          if (
            rolledBackLocalOffer &&
            activePc.signalingState === 'stable' &&
            this.hasPendingTransceiverNegotiation(activeEntry)
          ) {
            activeEntry.needsNegotiation = true;
            queueMicrotask(() => {
              this.scheduleNegotiation(activeEntry);
            });
          }
        } else {
          this.reclassifyRemoteTracks(activeEntry);
        }
      } else if (data.type === 'candidate' && data.candidate && typeof data.candidate === 'object') {
        const candidate = data.candidate as RTCIceCandidateInit;
        const ufrag = candidateUfrag(candidate);
        if (entry.ignoreOffer && !ufrag) return;
        // ICE gathering can outrun the corresponding SDP, including after an ICE restart.
        const futureGeneration = ufrag && entry.remoteIceUfrags.size > 0 && !entry.remoteIceUfrags.has(ufrag);
        if (!pc.remoteDescription || futureGeneration) {
          if (entry.pendingCandidates.length >= MAX_PENDING_ICE_CANDIDATES) entry.pendingCandidates.shift();
          entry.pendingCandidates.push(candidate);
        } else {
          try {
            await pc.addIceCandidate(candidate);
          } catch {
            // ignore stale candidate
          }
        }
      }
    } catch {
      // ignore transient signal error
    }
  }

  setVoiceBitrate(bps: number): void {
    const clamped = Math.max(32_000, Math.min(256_000, Number(bps) || 160_000));
    this.voiceMaxBitrate = clamped;
    for (const entry of this.peers.values()) {
      if (entry.senders.voiceAudio) {
        this.applyAudioBitrate(entry.senders.voiceAudio, clamped);
      }
    }
  }

  setLocalVoiceStream(stream: MediaStream | null): void {
    this.localVoiceStream = stream;
    this.syncMediaToAllPeers();
  }

  setLocalScreenStream(
    stream: MediaStream | null,
    presetKey = 'fast',
    opts?: { mobileSafe?: boolean; targetFps?: number; contentHint?: 'motion' | 'detail' }
  ): void {
    const prevMaxKbps = this.getLocalVideoMaxKbps();
    const hadScreenStream = Boolean(this.localScreenStream);
    const mobileSafe = Boolean(opts?.mobileSafe);
    this.localScreenStream = stream;
    this.screenMobileSafe = mobileSafe;
    const allowedPresets = mobileSafe ? SCREEN_PRESETS : DESKTOP_SCREEN_PRESETS;
    this.localScreenPreset = Object.prototype.hasOwnProperty.call(allowedPresets, presetKey)
      ? presetKey
      : 'fast';
    this.localScreenFpsOverride =
      stream &&
      typeof opts?.targetFps === 'number' &&
      Number.isFinite(opts.targetFps) &&
      opts.targetFps > 0
        ? Math.min(mobileSafe ? 30 : 120, Math.max(15, Math.round(opts.targetFps)))
        : null;
    this.localScreenContentHint =
      stream && (opts?.contentHint === 'detail' || opts?.contentHint === 'motion')
        ? opts.contentHint
        : null;
    if (!stream) {
      this.localStatsCache.clear();
      if (!this.localCameraStream) {
        this.adaptiveStep = 0;
        this.adaptiveGoodTicks = 0;
      }
    }
    this.syncMediaToAllPeers();
    const nextMaxKbps = this.getLocalVideoMaxKbps();
    if (stream && hadScreenStream && nextMaxKbps !== prevMaxKbps) {
      for (const entry of this.peers.values()) {
        if (
          this.isPeerActive(entry) &&
          entry.senders.screenVideo &&
          entry.pc.signalingState === 'stable'
        ) {
          this.scheduleNegotiation(entry);
        }
      }
    }
  }

  setLocalCameraStream(stream: MediaStream | null): void {
    this.localCameraStream = stream;
    if (!stream && !this.localScreenStream) {
      this.adaptiveStep = 0;
      this.adaptiveGoodTicks = 0;
    }
    this.syncMediaToAllPeers();
  }

  /**
   * Publishes a room-wide live Watch Party MediaStream (video + audio) directly from the launcher
   * to every connected peer so local video files play LIVE immediately with zero download wait.
   */
  setLocalWatchPartyStream(stream: MediaStream | null): void {
    const prevMaxKbps = this.getLocalVideoMaxKbps();
    this.localWatchPartyStream = stream;
    this.syncMediaToAllPeers();
    const nextMaxKbps = this.getLocalVideoMaxKbps();
    if (stream) {
      for (const entry of this.peers.values()) {
        if (
          this.isPeerActive(entry) &&
          entry.senders.watchPartyVideo &&
          entry.pc.signalingState === 'stable' &&
          (nextMaxKbps !== prevMaxKbps || this.hasPendingTransceiverNegotiation(entry))
        ) {
          this.scheduleNegotiation(entry);
        }
      }
    }
  }

  getAdaptiveQualityState(): AdaptiveQualityState {
    const preset = this.getActiveScreenPreset();
    const effectiveScreenBitrate = this.screenMobileSafe
      ? Math.min(2_500_000, preset.maxBitrate)
      : preset.maxBitrate;
    const baseBps =
      this.localScreenStream || !this.localCameraStream
        ? effectiveScreenBitrate
        : CAMERA_BASE_MAX_BITRATE;
    const factor = ADAPTIVE_BITRATE_FACTORS[this.adaptiveStep] ?? 1.0;
    const videoScale = ADAPTIVE_SCALES[this.adaptiveStep] ?? 1;
    return {
      degraded: this.adaptiveStep > 0,
      videoScale,
      maxVideoKbps: Math.round((baseBps * factor) / 1000),
    };
  }

  syncMediaToAllPeers(): void {
    for (const entry of this.peers.values()) {
      this.syncMediaToPeer(entry);
    }
  }

  private async updateOutgoingTrack(
    entry: PeerEntry,
    slot: keyof PeerEntry['senders'],
    desired: MediaStreamTrack,
    configure: (sender: RTCRtpSender) => void
  ): Promise<void> {
    const sender = entry.senders[slot];
    if (!sender) return;
    // replaceTrack is asynchronous. Coalesce device changes while it runs,
    // including a switch back to the track still exposed by sender.track.
    if (this.pendingTracks.has(sender)) {
      this.pendingTracks.set(sender, desired);
      return;
    }
    if (sender.track === desired) {
      configure(sender);
      return;
    }

    this.pendingTracks.set(sender, desired);
    let failed = false;
    try {
      await sender.replaceTrack(desired);
    } catch {
      failed = true;
    }
    const latest = this.pendingTracks.get(sender);
    this.pendingTracks.delete(sender);
    if (!this.isPeerActive(entry)) return;
    if (entry.senders[slot] !== sender) {
      // A call ended or this transceiver was reused during replacement.
      if (Object.values(entry.senders).includes(sender)) this.syncMediaToPeer(entry);
      else if (sender.track) {
        try { entry.pc.removeTrack(sender); } catch { await sender.replaceTrack(null).catch(() => {}); }
      }
      return;
    }
    if (failed && latest === desired) {
      // A codec or channel-count change can require a new negotiated sender.
      try {
        entry.pc.removeTrack(sender);
      } catch {
        await sender.replaceTrack(null).catch(() => {});
        if (!this.isPeerActive(entry) || entry.senders[slot] !== sender) return;
      }
      entry.senders[slot] = null;
      entry.boundStreamIds[slot] = null;
      this.syncMediaToPeer(entry);
    } else if (latest !== desired) {
      this.syncMediaToPeer(entry);
    } else {
      configure(sender);
    }
  }

  private syncMediaToPeer(entry: PeerEntry): void {
    const localProfile = this.getLocalProfile();
    const sameVoiceChannel =
      Boolean(localProfile.voiceChannel) &&
      localProfile.voiceChannel === entry.profile.voiceChannel;

    const { pc, senders } = entry;
    if (pc.signalingState === 'closed') return;

    // 1. Voice audio track (single processed local stream reused across all peers!)
    const desiredVoiceTrack =
      sameVoiceChannel && this.localVoiceStream
        ? this.firstLiveTrack(this.localVoiceStream.getAudioTracks())
        : null;

    if (desiredVoiceTrack && this.localVoiceStream) {
      if (senders.voiceAudio) {
        if (!entry.boundStreamIds.voiceAudio) {
          entry.boundStreamIds.voiceAudio = this.localVoiceStream.id;
        }
        this.updateOutgoingTrack(entry, 'voiceAudio', desiredVoiceTrack, sender => this.applyAudioBitrate(sender, this.getEffectiveVoiceBitrate()));
      } else {
        try {
          senders.voiceAudio = pc.addTrack(desiredVoiceTrack, this.localVoiceStream);
          entry.boundStreamIds.voiceAudio = this.localVoiceStream.id;
          this.applyAudioBitrate(senders.voiceAudio, this.getEffectiveVoiceBitrate());
        } catch {
          // ignore
        }
      }
    } else if (senders.voiceAudio) {
      try {
        pc.removeTrack(senders.voiceAudio);
      } catch {
        // ignore
      }
      senders.voiceAudio = null;
      entry.boundStreamIds.voiceAudio = null;
    }

    // 2. Screen video track
    const desiredScreenVideo =
      sameVoiceChannel && this.localScreenStream
        ? this.firstLiveTrack(this.localScreenStream.getVideoTracks())
        : null;

    if (desiredScreenVideo && this.localScreenStream) {
      const targetHint: 'motion' | 'detail' =
        this.localScreenContentHint ??
        (desiredScreenVideo.contentHint === 'detail' ? 'detail' : 'motion');
      if (desiredScreenVideo.contentHint !== targetHint) {
        try {
          desiredScreenVideo.contentHint = targetHint;
        } catch {
          // ignore
        }
      }
      if (senders.screenVideo) {
        if (!entry.boundStreamIds.screenVideo) {
          entry.boundStreamIds.screenVideo = this.localScreenStream.id;
        }
        this.updateOutgoingTrack(entry, 'screenVideo', desiredScreenVideo, sender => this.applyVideoBitrate(sender));
      } else {
        try {
          senders.screenVideo = pc.addTrack(desiredScreenVideo, this.localScreenStream);
          entry.boundStreamIds.screenVideo = this.localScreenStream.id;
          applyVideoCodecPreferences(pc, senders.screenVideo, 'screen', this.preferRoyaltyFreeVideo, {
            outboundPreferRoyaltyFree: entry.remoteH264Decode === false,
          });
          this.applyVideoBitrate(senders.screenVideo);
        } catch {
          // ignore
        }
      }
    } else if (senders.screenVideo) {
      try {
        pc.removeTrack(senders.screenVideo);
      } catch {
        // ignore
      }
      senders.screenVideo = null;
      entry.boundStreamIds.screenVideo = null;
    }

    // 3. Screen system/tab audio track
    const desiredScreenAudio =
      sameVoiceChannel && this.localScreenStream
        ? this.firstLiveTrack(this.localScreenStream.getAudioTracks())
        : null;

    if (desiredScreenAudio && this.localScreenStream) {
      if (senders.screenAudio) {
        if (!entry.boundStreamIds.screenAudio) {
          entry.boundStreamIds.screenAudio = this.localScreenStream.id;
        }
        this.updateOutgoingTrack(entry, 'screenAudio', desiredScreenAudio, sender => this.applyAudioBitrate(sender, this.screenAudioMaxBitrate));
      } else {
        try {
          // Wrap screen audio in a distinct MediaStream carrier so SDP assigns a separate a=msid
          // from screen video — prevents libwebrtc RtpStreamsSynchronizer from adding 50-150ms
          // lip-sync hold-back to both video and audio jitter buffers!
          let audioCarrier: MediaStream = this.localScreenStream;
          if (typeof MediaStream === 'function') {
            try {
              const isolated = new MediaStream([desiredScreenAudio]);
              if (isolated && isolated.id && isolated.id !== this.localScreenStream.id) {
                audioCarrier = isolated;
              }
            } catch {
              audioCarrier = this.localScreenStream;
            }
          }
          senders.screenAudio = pc.addTrack(desiredScreenAudio, audioCarrier);
          entry.boundStreamIds.screenAudio = audioCarrier.id || this.localScreenStream.id;
          this.applyAudioBitrate(senders.screenAudio, this.screenAudioMaxBitrate);
        } catch {
          // ignore
        }
      }
    } else if (senders.screenAudio) {
      try {
        pc.removeTrack(senders.screenAudio);
      } catch {
        // ignore
      }
      senders.screenAudio = null;
      entry.boundStreamIds.screenAudio = null;
    }

    // 4. Webcam video track (100% isolated from screen share so both can run simultaneously)
    const desiredCameraVideo =
      sameVoiceChannel && this.localCameraStream
        ? this.firstLiveTrack(this.localCameraStream.getVideoTracks())
        : null;

    if (desiredCameraVideo && this.localCameraStream) {
      if (senders.cameraVideo) {
        if (!entry.boundStreamIds.cameraVideo) {
          entry.boundStreamIds.cameraVideo = this.localCameraStream.id;
        }
        this.updateOutgoingTrack(entry, 'cameraVideo', desiredCameraVideo, sender => this.applyCameraBitrate(sender));
      } else {
        try {
          senders.cameraVideo = pc.addTrack(desiredCameraVideo, this.localCameraStream);
          entry.boundStreamIds.cameraVideo = this.localCameraStream.id;
          applyVideoCodecPreferences(pc, senders.cameraVideo, 'camera', this.preferRoyaltyFreeVideo, {
            outboundPreferRoyaltyFree: entry.remoteH264Decode === false,
          });
          this.applyCameraBitrate(senders.cameraVideo);
        } catch {
          // ignore
        }
      }
    } else if (senders.cameraVideo) {
      try {
        pc.removeTrack(senders.cameraVideo);
      } catch {
        // ignore
      }
      senders.cameraVideo = null;
      entry.boundStreamIds.cameraVideo = null;
    }

    // 5. Watch Party live video & audio tracks (room-wide, independent of voiceChannel!)
    const desiredWpVideo = this.localWatchPartyStream
      ? this.firstLiveTrack(this.localWatchPartyStream.getVideoTracks())
      : null;

    if (desiredWpVideo && this.localWatchPartyStream) {
      try {
        if (desiredWpVideo.contentHint !== 'motion') {
          desiredWpVideo.contentHint = 'motion';
        }
      } catch {
        // ignore
      }
      if (senders.watchPartyVideo) {
        if (!entry.boundStreamIds.watchPartyVideo) {
          entry.boundStreamIds.watchPartyVideo = this.localWatchPartyStream.id;
        }
        this.updateOutgoingTrack(entry, 'watchPartyVideo', desiredWpVideo, sender => this.applyWatchPartyVideoBitrate(sender));
      } else {
        try {
          senders.watchPartyVideo = pc.addTrack(desiredWpVideo, this.localWatchPartyStream);
          entry.boundStreamIds.watchPartyVideo = this.localWatchPartyStream.id;
          applyVideoCodecPreferences(pc, senders.watchPartyVideo, 'screen', this.preferRoyaltyFreeVideo, {
            outboundPreferRoyaltyFree: entry.remoteH264Decode === false,
          });
          this.applyWatchPartyVideoBitrate(senders.watchPartyVideo);
        } catch {
          // ignore
        }
      }
    } else if (senders.watchPartyVideo) {
      try {
        pc.removeTrack(senders.watchPartyVideo);
      } catch {
        // ignore
      }
      senders.watchPartyVideo = null;
      entry.boundStreamIds.watchPartyVideo = null;
    }

    const desiredWpAudio = this.localWatchPartyStream
      ? this.firstLiveTrack(this.localWatchPartyStream.getAudioTracks())
      : null;

    if (desiredWpAudio && this.localWatchPartyStream) {
      if (senders.watchPartyAudio) {
        if (!entry.boundStreamIds.watchPartyAudio) {
          entry.boundStreamIds.watchPartyAudio = this.localWatchPartyStream.id;
        }
        this.updateOutgoingTrack(entry, 'watchPartyAudio', desiredWpAudio, sender => this.applyAudioBitrate(sender, this.screenAudioMaxBitrate));
      } else {
        try {
          // Same MediaStream carrier as watchPartyVideo so WebRTC preserves native A/V lip-sync
          senders.watchPartyAudio = pc.addTrack(desiredWpAudio, this.localWatchPartyStream);
          entry.boundStreamIds.watchPartyAudio = this.localWatchPartyStream.id;
          this.applyAudioBitrate(senders.watchPartyAudio, this.screenAudioMaxBitrate);
        } catch {
          // ignore
        }
      }
    } else if (senders.watchPartyAudio) {
      try {
        pc.removeTrack(senders.watchPartyAudio);
      } catch {
        // ignore
      }
      senders.watchPartyAudio = null;
      entry.boundStreamIds.watchPartyAudio = null;
    }

    // A remote track can arrive before presence confirms the voice channel (with or without media-meta),
    // or a Watch Party video track may need reclassification once tracks/meta sync.
    const needsWatchPartyReclassify = Boolean(
      (entry.remoteMeta.watchPartyStreamId || entry.remoteMeta.watchPartyVideoMid) &&
        !(
          entry.remoteWatchPartyStream &&
          entry.remoteWatchPartyStream.getVideoTracks().some((t) => t.readyState !== 'ended')
        )
    );
    if ((sameVoiceChannel && !entry.remoteVoiceStream) || needsWatchPartyReclassify) {
      this.reclassifyRemoteTracks(entry);
    }
    if (!sameVoiceChannel && !this.canReceiveCallVideo(entry)) {
      this.clearRemoteStreams(entry, { keepWatchParty: true });
    }
    this.sendMediaMetaToPeer(entry, sameVoiceChannel);
  }

  private applyAudioBitrate(sender: RTCRtpSender, maxBitrate = 256_000): void {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const enc = params.encodings[0] as ExtendedRtpEncodingParameters;
      enc.maxBitrate = maxBitrate;
      enc.priority = 'high';
      enc.networkPriority = 'high';
      sender.setParameters(params).catch(() => {
        try {
          const fallback = sender.getParameters();
          if (!fallback.encodings || fallback.encodings.length === 0) {
            fallback.encodings = [{}];
          }
          const fEnc = fallback.encodings[0];
          if (fEnc) fEnc.maxBitrate = maxBitrate;
          sender.setParameters(fallback).catch(() => {});
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  }

  private applyVideoBitrate(sender: RTCRtpSender): void {
    try {
      const preset = this.getActiveScreenPreset();
      // Strict user-chosen quality lock for screenVideo:
      // - Never apply ADAPTIVE_SCALES / ADAPTIVE_BITRATE_FACTORS or 60->30fps drops under congestion
      // - Keep resolution, framerate, bitrate and priority locked strictly to the selected preset
      const degradation = preset.degradation || 'maintain-resolution';
      const effectiveMaxBitrate = this.screenMobileSafe
        ? Math.min(2_500_000, preset.maxBitrate)
        : preset.maxBitrate;
      const targetBitrate = effectiveMaxBitrate;
      const targetFps = this.screenMobileSafe
        ? Math.min(30, preset.frameRate)
        : (this.localScreenFpsOverride ?? preset.frameRate);
      const videoPriority: RTCPriorityType = 'high';

      let scale = 1.0;
      const settings = sender.track?.getSettings?.();
      const w = typeof settings?.width === 'number' && settings.width > 0 ? settings.width : 0;
      const h = typeof settings?.height === 'number' && settings.height > 0 ? settings.height : 0;
      if (this.screenMobileSafe) {
        if (w > 0 && h > 0) {
          const trackLongSide = Math.max(w, h);
          const presetLongSide = Math.max(preset.width, preset.height);
          const fitScale = trackLongSide > presetLongSide ? trackLongSide / presetLongSide : 1.0;
          const shortSide = Math.min(w, h);
          // Clamp downscaling so portrait MediaCodec encoders never receive sub-240px short sides
          const maxSafeScale = Math.max(1.0, Math.min(4.0, shortSide / 240));
          scale = Math.max(1.0, Math.min(maxSafeScale, Math.round(fitScale * 100) / 100));
        }
      } else if (w > 0 && h > 0 && (h > preset.height || w > preset.width)) {
        // Fixed initial fitScale only when Web getDisplayMedia source exceeds the chosen preset
        const fitScale = Math.max(w / preset.width, h / preset.height);
        scale = Math.max(1.0, Math.min(4.0, Math.round(fitScale * 100) / 100));
      }

      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const enc = params.encodings[0] as ExtendedRtpEncodingParameters;
      enc.maxBitrate = targetBitrate;
      enc.maxFramerate = targetFps;
      enc.scaleResolutionDownBy = scale;
      enc.priority = videoPriority;
      enc.networkPriority = videoPriority;
      if (this.screenMobileSafe) {
        delete enc.scalabilityMode;
      } else {
        enc.scalabilityMode = 'L1T1';
      }
      params.degradationPreference = degradation;

      sender.setParameters(params).catch(() => {
        try {
          const fallback1 = sender.getParameters();
          if (!fallback1.encodings || fallback1.encodings.length === 0) {
            fallback1.encodings = [{}];
          }
          const f1 = fallback1.encodings[0] as ExtendedRtpEncodingParameters | undefined;
          if (f1) {
            f1.maxBitrate = targetBitrate;
            f1.maxFramerate = targetFps;
            f1.scaleResolutionDownBy = scale;
            f1.priority = videoPriority;
            f1.networkPriority = videoPriority;
            delete f1.scalabilityMode;
          }
          fallback1.degradationPreference = degradation;
          sender.setParameters(fallback1).catch(() => {
            try {
              const fallback2 = sender.getParameters();
              if (!fallback2.encodings || fallback2.encodings.length === 0) {
                fallback2.encodings = [{}];
              }
              const f2 = fallback2.encodings[0] as ExtendedRtpEncodingParameters | undefined;
              if (f2) {
                f2.maxBitrate = targetBitrate;
                f2.maxFramerate = targetFps;
                f2.scaleResolutionDownBy = scale;
                delete f2.scalabilityMode;
              }
              sender.setParameters(fallback2).catch(() => {
                try {
                  const fallback3 = sender.getParameters();
                  if (!fallback3.encodings || fallback3.encodings.length === 0) {
                    fallback3.encodings = [{}];
                  }
                  const f3 = fallback3.encodings[0];
                  if (f3) {
                    f3.maxBitrate = targetBitrate;
                    f3.maxFramerate = targetFps;
                  }
                  sender.setParameters(fallback3).catch(() => {});
                } catch {
                  // ignore
                }
              });
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  }

  private applyCameraBitrate(sender: RTCRtpSender): void {
    try {
      const factor = ADAPTIVE_BITRATE_FACTORS[this.adaptiveStep] ?? 1.0;
      const scale = ADAPTIVE_SCALES[this.adaptiveStep] ?? 1;
      const targetBitrate = Math.max(220_000, Math.round(CAMERA_BASE_MAX_BITRATE * factor));
      const targetFps = this.adaptiveStep >= 2 ? 20 : CAMERA_MAX_FRAMERATE;
      const videoPriority: RTCPriorityType = this.adaptiveStep > 0 ? 'low' : 'medium';

      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const enc = params.encodings[0] as ExtendedRtpEncodingParameters;
      enc.maxBitrate = targetBitrate;
      enc.maxFramerate = targetFps;
      enc.scaleResolutionDownBy = scale;
      enc.priority = videoPriority;
      enc.networkPriority = videoPriority;
      enc.scalabilityMode = 'L1T1';
      params.degradationPreference = 'maintain-framerate';

      sender.setParameters(params).catch(() => {
        try {
          const fallback = sender.getParameters();
          if (!fallback.encodings || fallback.encodings.length === 0) {
            fallback.encodings = [{}];
          }
          const f0 = fallback.encodings[0] as ExtendedRtpEncodingParameters | undefined;
          if (f0) {
            f0.maxBitrate = targetBitrate;
            f0.maxFramerate = targetFps;
            f0.scaleResolutionDownBy = scale;
            delete f0.scalabilityMode;
          }
          sender.setParameters(fallback).catch(() => {});
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  }

  private applyWatchPartyVideoBitrate(sender: RTCRtpSender): void {
    try {
      const track = sender.track as (MediaStreamTrack & { contentHint?: string }) | null;
      if (track && 'contentHint' in track) {
        track.contentHint = 'motion';
      }
      // Sustainable 720p@30fps HD bitrate (smoothly adaptive under WAN congestion, 1.5–5 Mbps)
      // + 'balanced' degradation prevents Windows WebView2 software VP8 encoder starvation.
      const wpFactor = ADAPTIVE_BITRATE_FACTORS[this.adaptiveStep] ?? 1.0;
      const targetBitrate = Math.max(1_500_000, Math.round(5_000_000 * wpFactor));
      const targetFps = 30;
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const enc = params.encodings[0] as ExtendedRtpEncodingParameters;
      enc.maxBitrate = targetBitrate;
      enc.maxFramerate = targetFps;
      enc.scaleResolutionDownBy = 1.0;
      enc.priority = 'high';
      enc.networkPriority = 'high';
      enc.scalabilityMode = 'L1T1';
      params.degradationPreference = 'balanced';
      sender.setParameters(params).catch(() => {
        try {
          const fallback = sender.getParameters();
          if (!fallback.encodings || fallback.encodings.length === 0) {
            fallback.encodings = [{}];
          }
          const f0 = fallback.encodings[0] as ExtendedRtpEncodingParameters | undefined;
          if (f0) {
            f0.maxBitrate = targetBitrate;
            f0.maxFramerate = targetFps;
            f0.scaleResolutionDownBy = 1.0;
            delete f0.scalabilityMode;
          }
          sender.setParameters(fallback).catch(() => {});
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore
    }
  }

  private buildMediaMetaDescriptor(
    entry: PeerEntry,
    inSame: boolean
  ): {
    voiceStreamId: string | null;
    screenStreamId: string | null;
    screenAudioStreamId: string | null;
    cameraStreamId: string | null;
    watchPartyStreamId: string | null;
    watchPartyAudioStreamId: string | null;
    voiceMid: string | null;
    screenVideoMid: string | null;
    screenAudioMid: string | null;
    cameraMid: string | null;
    watchPartyVideoMid: string | null;
    watchPartyAudioMid: string | null;
    key: string;
  } {
    const voiceStreamId =
      inSame && this.localVoiceStream
        ? entry.boundStreamIds.voiceAudio ?? this.localVoiceStream.id
        : null;
    const screenStreamId =
      inSame && this.localScreenStream
        ? entry.boundStreamIds.screenVideo ?? this.localScreenStream.id
        : null;
    const screenAudioStreamId =
      inSame && this.localScreenStream && entry.senders.screenAudio
        ? entry.boundStreamIds.screenAudio ?? this.localScreenStream.id
        : null;
    const cameraStreamId =
      inSame && this.localCameraStream
        ? entry.boundStreamIds.cameraVideo ?? this.localCameraStream.id
        : null;
    const watchPartyStreamId = this.localWatchPartyStream
      ? entry.boundStreamIds.watchPartyVideo ?? this.localWatchPartyStream.id
      : null;
    const watchPartyAudioStreamId =
      this.localWatchPartyStream && entry.senders.watchPartyAudio
        ? entry.boundStreamIds.watchPartyAudio ?? this.localWatchPartyStream.id
        : null;
    const voiceMid = inSame ? this.getSenderMid(entry.pc, entry.senders.voiceAudio) : null;
    const screenVideoMid = inSame ? this.getSenderMid(entry.pc, entry.senders.screenVideo) : null;
    const screenAudioMid = inSame ? this.getSenderMid(entry.pc, entry.senders.screenAudio) : null;
    const cameraMid = inSame ? this.getSenderMid(entry.pc, entry.senders.cameraVideo) : null;
    const watchPartyVideoMid = this.localWatchPartyStream
      ? this.getSenderMid(entry.pc, entry.senders.watchPartyVideo)
      : null;
    const watchPartyAudioMid = this.localWatchPartyStream
      ? this.getSenderMid(entry.pc, entry.senders.watchPartyAudio)
      : null;
    const key = [
      voiceStreamId ?? '',
      screenStreamId ?? '',
      screenAudioStreamId ?? '',
      cameraStreamId ?? '',
      watchPartyStreamId ?? '',
      watchPartyAudioStreamId ?? '',
      voiceMid ?? '',
      screenVideoMid ?? '',
      screenAudioMid ?? '',
      cameraMid ?? '',
      watchPartyVideoMid ?? '',
      watchPartyAudioMid ?? '',
      this.localScreenPreset,
    ].join('|');
    return {
      voiceStreamId,
      screenStreamId,
      screenAudioStreamId,
      cameraStreamId,
      watchPartyStreamId,
      watchPartyAudioStreamId,
      voiceMid,
      screenVideoMid,
      screenAudioMid,
      cameraMid,
      watchPartyVideoMid,
      watchPartyAudioMid,
      key,
    };
  }

  private syncNegotiatedMediaMetaIfChanged(entry: PeerEntry): void {
    const localProfile = this.getLocalProfile();
    const inSame =
      Boolean(localProfile.voiceChannel) &&
      localProfile.voiceChannel === entry.profile.voiceChannel;
    const desc = this.buildMediaMetaDescriptor(entry, inSame);
    if (
      desc.key !== entry.lastSentMediaMetaKey &&
      (desc.voiceMid ||
        desc.screenVideoMid ||
        desc.screenAudioMid ||
        desc.cameraMid ||
        desc.watchPartyVideoMid ||
        desc.watchPartyAudioMid)
    ) {
      this.sendMediaMetaToPeer(entry, inSame);
    }
  }

  private sendMediaMetaToPeer(entry: PeerEntry, sameVoiceChannel: boolean | null = null): void {
    const localProfile = this.getLocalProfile();
    const inSame =
      sameVoiceChannel !== null
        ? sameVoiceChannel
        : Boolean(localProfile.voiceChannel) &&
          localProfile.voiceChannel === entry.profile.voiceChannel;

    // Never transmit an empty voiceStreamId=null media-meta wipe before we have even
    // learned the remote peer's voiceChannel (e.g. when ensurePeer ran from an early Offer).
    if (
      !inSame &&
      !this.localWatchPartyStream &&
      Boolean(localProfile.voiceChannel) &&
      entry.profile.voiceChannel === null &&
      entry.profile.stateSeq === 0 &&
      entry.lastSentMediaMetaKey === ''
    ) {
      return;
    }

    const desc = this.buildMediaMetaDescriptor(entry, inSame);
    entry.lastSentMediaMetaKey = desc.key;
    this.mediaMetaSeq += 1;
    const payload: Record<string, unknown> = {
      type: 'media-meta',
      seq: this.mediaMetaSeq,
      voiceStreamId: desc.voiceStreamId,
      screenStreamId: desc.screenStreamId,
      screenAudioStreamId: desc.screenAudioStreamId,
      cameraStreamId: desc.cameraStreamId,
      watchPartyStreamId: desc.watchPartyStreamId,
      watchPartyAudioStreamId: desc.watchPartyAudioStreamId,
      voiceMid: desc.voiceMid,
      screenVideoMid: desc.screenVideoMid,
      screenAudioMid: desc.screenAudioMid,
      cameraMid: desc.cameraMid,
      watchPartyVideoMid: desc.watchPartyVideoMid,
      watchPartyAudioMid: desc.watchPartyAudioMid,
      screenPreset: this.localScreenPreset,
      h264Decode: !this.preferRoyaltyFreeVideo,
    };

    if (!this.sendToPeer(entry, payload)) {
      void Promise.resolve(this.signaling.sendSignal(entry.peerId, payload)).catch(() => {});
    }
  }

  private applyAdaptiveQualityToAllPeers(): void {
    const effVoiceBps = this.getEffectiveVoiceBitrate();
    for (const entry of this.peers.values()) {
      if (entry.senders.voiceAudio) {
        this.applyAudioBitrate(entry.senders.voiceAudio, effVoiceBps);
      }
      if (entry.senders.cameraVideo) {
        this.applyCameraBitrate(entry.senders.cameraVideo);
      }
      if (entry.senders.watchPartyVideo) {
        this.applyWatchPartyVideoBitrate(entry.senders.watchPartyVideo);
      }
    }
  }

  /**
   * Audio-priority congestion controller:
   * - If packet loss > 4% OR RTT > 220ms -> step down video scale (1 -> 1.5 -> 2) & bitrate while keeping voiceAudio at high priority.
   * - If packet loss < 1% AND RTT < 120ms for 2 consecutive ticks -> recover smoothly.
   */
  applyCongestionSample(packetLossPct: number | null, rttMs: number | null): void {
    const congested =
      (packetLossPct !== null && packetLossPct > 4) || (rttMs !== null && rttMs > 220);
    const healthy =
      (packetLossPct === null || packetLossPct < 1) &&
      (rttMs !== null && rttMs < 120);

    if (congested) {
      this.adaptiveGoodTicks = 0;
      if (this.adaptiveStep < ADAPTIVE_SCALES.length - 1) {
        this.adaptiveStep += 1;
        this.applyAdaptiveQualityToAllPeers();
      }
      return;
    }

    if (healthy && this.adaptiveStep > 0) {
      this.adaptiveGoodTicks += 1;
      if (this.adaptiveGoodTicks >= 2) {
        this.adaptiveStep -= 1;
        this.adaptiveGoodTicks = 0;
        this.applyAdaptiveQualityToAllPeers();
      }
      return;
    }

    this.adaptiveGoodTicks = 0;
  }

  /**
   * Adaptive Opus in-band FEC + zero-renegotiation voice bitrate controller:
   * - Clean links (< 0.5% loss for 5 ticks): disable `useinbandfec=0` (with 15s hysteresis) to remove NetEQ LBRR hold-off,
   *   and restore full `voiceMaxBitrate`.
   * - Lossy links (> 2% loss for 2 ticks): enable `useinbandfec=1` automatically to protect speech intelligibility;
   *   at > 4% loss, step voice maxBitrate smoothly down to 80 kbps (zero SDP renegotiation!) to free uplink headroom.
   */
  applyVoiceLossSample(packetLossPct: number | null): void {
    if (packetLossPct === null || !Number.isFinite(packetLossPct)) return;
    if (packetLossPct > 2) {
      this.fecLossTicks += 1;
      this.fecCleanTicks = 0;
      if (this.fecLossTicks >= 2 && !this.voiceInbandFec) {
        this.setVoiceInbandFec(true);
      }
      if (packetLossPct > 4 && this.fecLossTicks >= 2) {
        const nextBps = Math.min(this.voiceMaxBitrate, 80_000);
        if (this.voiceAdaptiveBitrateBps !== nextBps) {
          this.voiceAdaptiveBitrateBps = nextBps;
          for (const entry of this.peers.values()) {
            if (entry.senders.voiceAudio) {
              this.applyAudioBitrate(entry.senders.voiceAudio, nextBps);
            }
          }
        }
      }
      return;
    }
    if (packetLossPct < 0.5) {
      this.fecCleanTicks += 1;
      this.fecLossTicks = 0;
      if (this.fecCleanTicks >= 2 && this.voiceAdaptiveBitrateBps !== null) {
        this.voiceAdaptiveBitrateBps = null;
        for (const entry of this.peers.values()) {
          if (entry.senders.voiceAudio) {
            this.applyAudioBitrate(entry.senders.voiceAudio, this.voiceMaxBitrate);
          }
        }
      }
      if (this.fecCleanTicks >= 5 && this.voiceInbandFec) {
        this.setVoiceInbandFec(false);
      }
      return;
    }
    this.fecLossTicks = 0;
    this.fecCleanTicks = 0;
  }

  private async pollAdaptiveCongestion(): Promise<void> {
    if (this.adaptiveStatsRunning) return;

    const activePeers: PeerEntry[] = [];
    for (const entry of this.peers.values()) {
      if (entry.pc.signalingState === 'closed') continue;
      const isConnected = this.isPcConnected(entry.pc);
      const hasMedia = Boolean(
        entry.senders.voiceAudio ||
          entry.senders.screenVideo ||
          entry.senders.cameraVideo ||
          entry.senders.watchPartyVideo ||
          entry.remoteVoiceStream ||
          entry.remoteScreenStream ||
          entry.remoteCameraStream ||
          entry.remoteWatchPartyStream
      );
      if (isConnected || hasMedia) {
        activePeers.push(entry);
      }
    }
    if (activePeers.length === 0) return;

    this.adaptiveStatsRunning = true;
    try {
      const now = Date.now();
      let worstVideoLossPct: number | null = null;
      let worstVideoEffectiveRttMs: number | null = null;
      let worstVoiceLossPct: number | null = null;

      for (const entry of activePeers) {
        if (!this.isPeerActive(entry)) continue;
        // Re-pin playoutDelayHint=0 & jitterBufferTarget=0 on every tick to prevent NetEQ/JitterBuffer drift
        this.applyAllReceiverLatencyHints(entry);
        // VID-09: Re-evaluate screen scaleResolutionDownBy whenever shared window dimensions change
        if (entry.senders.screenVideo) {
          const st = entry.senders.screenVideo.track?.getSettings?.();
          const dimSig = `${st?.width ?? 0}x${st?.height ?? 0}`;
          if (dimSig !== '0x0' && this.lastScreenTrackDims.get(entry.senders.screenVideo) !== dimSig) {
            this.lastScreenTrackDims.set(entry.senders.screenVideo, dimSig);
            this.applyVideoBitrate(entry.senders.screenVideo);
          }
        }
        const hasVideo = Boolean(
          entry.senders.screenVideo || entry.senders.cameraVideo || entry.senders.watchPartyVideo
        );
        const hasVoice = Boolean(entry.senders.voiceAudio || entry.remoteVoiceStream);

        let icePairRttMs: number | null = null;
        let rtpRttMs: number | null = null;
        let peerLossPct: number | null = null;
        let peerAudioLossPct: number | null = null;
        let activePair: Record<string, unknown> | null = null;
        const candidates = new Map<string, Record<string, unknown>>();

        if (typeof entry.pc.getStats === 'function') {
          let stats: RTCStatsReport | null = null;
          try {
            stats = await entry.pc.getStats();
          } catch {
            stats = null;
          }
          if (!this.isPeerActive(entry)) continue;

          if (stats) {
            let deltaPackets = 0;
            let deltaLost = 0;
            let audioDeltaPackets = 0;
            let audioDeltaLost = 0;
            const outboundSentById = new Map<string, number>();
            const pendingRemoteInbound: Array<Record<string, unknown>> = [];

            stats.forEach((raw) => {
              const r = raw as Record<string, unknown>;
              const id = typeof r.id === 'string' ? r.id : '';
              if (r.type === 'outbound-rtp') {
                if (id && typeof r.packetsSent === 'number' && r.packetsSent >= 0) {
                  outboundSentById.set(id, r.packetsSent);
                }
              } else if (r.type === 'local-candidate' || r.type === 'remote-candidate') {
                if (id) candidates.set(id, r);
              } else if (
                r.type === 'candidate-pair' &&
                (r.nominated || r.state === 'succeeded')
              ) {
                if (!activePair || r.nominated) {
                  activePair = r;
                }
              } else if (r.type === 'remote-inbound-rtp' || r.type === 'inbound-rtp') {
                if (
                  typeof r.roundTripTime === 'number' &&
                  Number.isFinite(r.roundTripTime) &&
                  r.roundTripTime >= 0
                ) {
                  const sampleRtt = Math.round(r.roundTripTime * 1000);
                  rtpRttMs = rtpRttMs === null ? sampleRtt : Math.min(rtpRttMs, sampleRtt);
                }

                const kind = r.kind ?? r.mediaType;
                const isAudio = kind === 'audio';
                const lost =
                  typeof r.packetsLost === 'number' && r.packetsLost >= 0 ? r.packetsLost : null;
                const recv =
                  typeof r.packetsReceived === 'number' && r.packetsReceived >= 0
                    ? r.packetsReceived
                    : null;

                if (
                  typeof r.fractionLost === 'number' &&
                  Number.isFinite(r.fractionLost) &&
                  r.fractionLost >= 0
                ) {
                  const fracPct = Math.round(r.fractionLost * 1000) / 10;
                  peerLossPct = peerLossPct === null ? fracPct : Math.max(peerLossPct, fracPct);
                  if (isAudio) {
                    peerAudioLossPct =
                      peerAudioLossPct === null ? fracPct : Math.max(peerAudioLossPct, fracPct);
                  }
                } else if (id && lost !== null && recv !== null) {
                  const prev = entry.adaptivePacketCache.get(id);
                  entry.adaptivePacketCache.set(id, { packets: recv, lost });
                  if (prev && recv >= prev.packets && lost >= prev.lost) {
                    const dp = recv - prev.packets;
                    const dl = lost - prev.lost;
                    deltaPackets += dp;
                    deltaLost += dl;
                    if (isAudio) {
                      audioDeltaPackets += dp;
                      audioDeltaLost += dl;
                    }
                  }
                } else if (r.type === 'remote-inbound-rtp' && id && lost !== null) {
                  // Fallback when browser omits fractionLost on remote-inbound-rtp: pair with outbound-rtp packetsSent
                  pendingRemoteInbound.push(r);
                }
              }
            });

            for (const r of pendingRemoteInbound) {
              const id = typeof r.id === 'string' ? r.id : '';
              const localId = typeof r.localId === 'string' ? r.localId : '';
              const sent = localId ? outboundSentById.get(localId) : undefined;
              const lost = typeof r.packetsLost === 'number' && r.packetsLost >= 0 ? r.packetsLost : null;
              if (!id || sent === undefined || lost === null) continue;
              const isAudio = (r.kind ?? r.mediaType) === 'audio';
              const prev = entry.adaptivePacketCache.get(id);
              entry.adaptivePacketCache.set(id, { packets: sent, lost });
              if (prev && sent >= prev.packets && lost >= prev.lost) {
                const dSent = sent - prev.packets;
                const dLost = lost - prev.lost;
                if (dSent > 0) {
                  const clampedLost = Math.min(dLost, dSent);
                  const dp = dSent - clampedLost;
                  deltaPackets += dp;
                  deltaLost += clampedLost;
                  if (isAudio) {
                    audioDeltaPackets += dp;
                    audioDeltaLost += clampedLost;
                  }
                }
              }
            }

            if (activePair) {
              const ap = activePair as Record<string, unknown>;
              if (
                typeof ap.currentRoundTripTime === 'number' &&
                Number.isFinite(ap.currentRoundTripTime) &&
                ap.currentRoundTripTime >= 0
              ) {
                icePairRttMs = Math.round(ap.currentRoundTripTime * 1000);
              }

              // Anti-relay upgrade: if stuck on TURN relay, try controlled ICE restart to reach direct UDP
              const localC =
                typeof ap.localCandidateId === 'string'
                  ? candidates.get(ap.localCandidateId)
                  : undefined;
              const remoteC =
                typeof ap.remoteCandidateId === 'string'
                  ? candidates.get(ap.remoteCandidateId)
                  : undefined;
              const isRelay =
                localC?.candidateType === 'relay' || remoteC?.candidateType === 'relay';
              if (!isRelay && (localC || remoteC)) {
                entry.relayUpgradeAttempts = 0;
              } else if (
                isRelay &&
                entry.connectedSince > 0 &&
                now - entry.connectedSince >= RELAY_UPGRADE_MIN_CONNECTED_MS &&
                entry.relayUpgradeAttempts < RELAY_UPGRADE_MAX_ATTEMPTS &&
                entry.pc.signalingState === 'stable' &&
                !entry.makingOffer
              ) {
                const cooldownMs =
                  RELAY_UPGRADE_COOLDOWN_BASE_MS * (entry.relayUpgradeAttempts + 1);
                if (entry.lastRelayUpgradeAt === 0 || now - entry.lastRelayUpgradeAt >= cooldownMs) {
                  entry.relayUpgradeAttempts += 1;
                  entry.lastRelayUpgradeAt = now;
                  // COMM-05: Only impolite peer calls pc.restartIce() directly (avoids polite glare)
                  if (!entry.polite) {
                    this.suppressNegotiationNeededUntil.set(entry, now + 250);
                    try {
                      entry.pc.restartIce?.();
                    } catch {
                      // ignore
                    }
                  }
                  this.requestRenegotiate(entry.peerId, { forceIceRestart: true });
                }
              }
            }

            const totalDelta = deltaPackets + deltaLost;
            if (totalDelta > 0) {
              const pct = Math.round((deltaLost / totalDelta) * 1000) / 10;
              peerLossPct = peerLossPct === null ? pct : Math.max(peerLossPct, pct);
            }
            const totalAudioDelta = audioDeltaPackets + audioDeltaLost;
            if (totalAudioDelta > 0) {
              const apct = Math.round((audioDeltaLost / totalAudioDelta) * 1000) / 10;
              peerAudioLossPct =
                peerAudioLossPct === null ? apct : Math.max(peerAudioLossPct, apct);
            }
          }
        }

        // Primary RTT source: nominated ICE UDP candidate-pair (zero SCTP HoL inflation!),
        // falling back to RTCP UDP RTT, and only then to DataChannel ping/pong.
        let peerRttMs: number | null = null;
        if (icePairRttMs !== null) {
          peerRttMs = icePairRttMs;
          const prevRtt = entry.rttMs;
          const smoothed = this.smoothPeerRtt(prevRtt, icePairRttMs, false);
          entry.rttMs = smoothed;
          entry.lastIceRttAt = now;
          if (prevRtt !== smoothed) {
            this.onPeerConnectionChange?.(entry.peerId, entry.connectionState, entry.rttMs);
          }
        } else if (rtpRttMs !== null) {
          peerRttMs = rtpRttMs;
          const prevRtt = entry.rttMs;
          const smoothed = this.smoothPeerRtt(prevRtt, rtpRttMs, false);
          entry.rttMs = smoothed;
          entry.lastIceRttAt = now;
          if (prevRtt !== smoothed) {
            this.onPeerConnectionChange?.(entry.peerId, entry.connectionState, entry.rttMs);
          }
        } else if (typeof entry.rttMs === 'number' && Number.isFinite(entry.rttMs) && entry.rttMs >= 0) {
          peerRttMs = entry.rttMs;
        }

        if (peerRttMs !== null) {
          // Track minimum observed baseline RTT with slow upward decay to catch router bufferbloat early
          if (entry.baselineRttMs === null) {
            entry.baselineRttMs = peerRttMs;
          } else if (peerRttMs < entry.baselineRttMs) {
            entry.baselineRttMs = peerRttMs;
          } else {
            entry.baselineRttMs = entry.baselineRttMs * 0.995 + peerRttMs * 0.005;
          }

          if (hasVideo) {
            const queueingDelayMs = Math.max(0, peerRttMs - entry.baselineRttMs);
            let effectivePeerRtt = peerRttMs;
            if (queueingDelayMs >= QUEUEING_DELAY_STEP_DOWN_MS) {
              // Router queue grew >= 18 ms above baseline -> proactive step-down BEFORE bufferbloat hits 90-200 ms!
              effectivePeerRtt = Math.max(peerRttMs, 225);
            } else if (queueingDelayMs >= QUEUEING_DELAY_HOLD_MS) {
              // Moderate queue inflation (8-17 ms) -> hold current step instead of ramping into congestion
              effectivePeerRtt = Math.max(peerRttMs, 130);
            }
            worstVideoEffectiveRttMs =
              worstVideoEffectiveRttMs === null
                ? effectivePeerRtt
                : Math.max(worstVideoEffectiveRttMs, effectivePeerRtt);
          }
        }

        if (hasVideo && peerLossPct !== null) {
          worstVideoLossPct =
            worstVideoLossPct === null ? peerLossPct : Math.max(worstVideoLossPct, peerLossPct);
        }

        if (hasVoice) {
          const voiceSample = peerAudioLossPct !== null ? peerAudioLossPct : peerLossPct;
          if (voiceSample !== null) {
            worstVoiceLossPct =
              worstVoiceLossPct === null ? voiceSample : Math.max(worstVoiceLossPct, voiceSample);
          }
        }
      }

      if (worstVideoLossPct !== null || worstVideoEffectiveRttMs !== null) {
        this.applyCongestionSample(worstVideoLossPct, worstVideoEffectiveRttMs);
      }
      if (worstVoiceLossPct !== null) {
        this.applyVoiceLossSample(worstVoiceLossPct);
      }
    } finally {
      this.adaptiveStatsRunning = false;
    }
  }

  getPeerMaxMessageSize(peerId: string): number {
    const entry = this.peers.get(peerId);
    const raw = entry?.pc?.sctp?.maxMessageSize;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 16384) {
      return Math.min(raw, 262144);
    }
    return 16384;
  }

  getSafeDataChannelChunkSize(peerId?: string): number {
    let minMax: number;
    if (peerId !== undefined) {
      minMax = this.getPeerMaxMessageSize(peerId);
    } else {
      let connectedMin = Infinity;
      let anyMin = Infinity;
      for (const entry of this.peers.values()) {
        const size = this.getPeerMaxMessageSize(entry.peerId);
        if (size < anyMin) anyMin = size;
        const isConnected =
          entry.dc?.readyState === 'open' ||
          entry.pc.connectionState === 'connected' ||
          entry.pc.iceConnectionState === 'connected' ||
          entry.pc.iceConnectionState === 'completed';
        if (isConnected && size < connectedMin) {
          connectedMin = size;
        }
      }
      if (Number.isFinite(connectedMin)) {
        minMax = connectedMin;
      } else if (Number.isFinite(anyMin)) {
        minMax = anyMin;
      } else {
        minMax = 16384;
      }
    }
    return Math.min(12_000, Math.max(4096, Math.floor(minMax * 0.72)));
  }

  private waitDataChannelDrain(
    dc: RTCDataChannel,
    highWaterBytes = DC_BACKPRESSURE_HIGH_WATER,
    timeoutMs = DC_BACKPRESSURE_TIMEOUT_MS
  ): Promise<boolean> {
    if (dc.readyState !== 'open') return Promise.resolve(false);
    const initialBuffered = typeof dc.bufferedAmount === 'number' ? dc.bufferedAmount : 0;
    if (initialBuffered <= highWaterBytes) return Promise.resolve(true);

    try {
      dc.bufferedAmountLowThreshold = Math.floor(highWaterBytes / 2);
    } catch {
      // ignore if unsupported by browser or mock
    }

    return new Promise<boolean>((resolve) => {
      const drains = this.pendingDrains.get(dc) ?? new Set<() => void>();
      this.pendingDrains.set(dc, drains);
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        drains.delete(onClose);
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        try {
          dc.removeEventListener('bufferedamountlow', onLow);
          dc.removeEventListener('close', onClose);
        } catch {
          // ignore
        }
        resolve(ok);
      };

      const check = (): void => {
        if (dc.readyState !== 'open') {
          finish(false);
          return;
        }
        const buffered = typeof dc.bufferedAmount === 'number' ? dc.bufferedAmount : 0;
        if (buffered <= highWaterBytes) {
          finish(true);
        }
      };

      const onLow = (): void => check();
      const onClose = (): void => finish(false);
      drains.add(onClose);

      try {
        dc.addEventListener('bufferedamountlow', onLow);
        dc.addEventListener('close', onClose);
      } catch {
        // ignore
      }

      pollTimer = setInterval(check, 20);
      timeoutTimer = setTimeout(() => {
        const buffered = typeof dc.bufferedAmount === 'number' ? dc.bufferedAmount : 0;
        finish(dc.readyState === 'open' && buffered <= highWaterBytes);
      }, timeoutMs);
    });
  }

  async sendDataWithBackpressure(peerId: string, payload: unknown): Promise<boolean> {
    if (!this.isPeerAdmitted(peerId)) return false;
    const entry = this.peers.get(peerId);
    const dc = entry?.dc;
    if (!entry || !dc || dc.readyState !== 'open') return false;

    let serialized: string;
    try {
      serialized = JSON.stringify(payload);
    } catch {
      return false;
    }

    const buffered = typeof dc.bufferedAmount === 'number' ? dc.bufferedAmount : 0;
    if (buffered > DC_BACKPRESSURE_HIGH_WATER) {
      const drained = await this.waitDataChannelDrain(
        dc,
        DC_BACKPRESSURE_HIGH_WATER,
        DC_BACKPRESSURE_TIMEOUT_MS
      );
      if (
        !drained ||
        !this.isPeerAdmitted(peerId) ||
        !this.isPeerActive(entry) ||
        entry.dc !== dc ||
        dc.readyState !== 'open'
      ) {
        return false;
      }
    }

    try {
      dc.send(serialized);
      return true;
    } catch {
      return false;
    }
  }

  async broadcastDataWithBackpressure(payload: unknown): Promise<void> {
    const peerIds = Array.from(this.peers.keys());
    if (peerIds.length === 0) return;
    await Promise.all(peerIds.map((peerId) => this.sendDataWithBackpressure(peerId, payload)));
  }

  private async sendHistorySync(
    entry: PeerEntry,
    dc: RTCDataChannel,
    messages: readonly unknown[]
  ): Promise<void> {
    if (messages.length === 0) return;
    const safeChunkSize = this.getSafeDataChannelChunkSize(entry.peerId);
    const HISTORY_WRAPPER_OVERHEAD = 36; // {"type":"history-sync","messages":[]}

    let batch: unknown[] = [];
    let batchBytes = HISTORY_WRAPPER_OVERHEAD;

    const flushBatch = async (): Promise<boolean> => {
      if (batch.length === 0) return true;
      if (!this.isPeerActive(entry) || entry.dc !== dc || dc.readyState !== 'open') {
        batch = [];
        return false;
      }
      const toSend = batch;
      batch = [];
      batchBytes = HISTORY_WRAPPER_OVERHEAD;
      return this.sendDataWithBackpressure(entry.peerId, {
        type: 'history-sync',
        messages: toSend,
      });
    };

    for (const item of messages) {
      if (!this.isPeerActive(entry) || entry.dc !== dc || dc.readyState !== 'open') return;
      let serializedItem: string;
      try {
        serializedItem = JSON.stringify(item);
      } catch {
        continue;
      }
      if (!serializedItem) continue;

      const itemBytes = utf8ByteLength(serializedItem);
      if (itemBytes + HISTORY_WRAPPER_OVERHEAD <= safeChunkSize) {
        const sepBytes = batch.length > 0 ? 1 : 0;
        if (batch.length > 0 && batchBytes + sepBytes + itemBytes > safeChunkSize) {
          const ok = await flushBatch();
          if (!ok) return;
        }
        batch.push(item);
        batchBytes += (batch.length > 1 ? 1 : 0) + itemBytes;
        continue;
      }

      // Flush pending small messages first to preserve chronological ordering
      const okBatch = await flushBatch();
      if (!okBatch) return;

      // Oversized message (e.g., base64 voice note or image) -> send via existing chat-chunk protocol
      const rawId =
        item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
          ? (item as { id: string }).id
          : '';
      const msgId = rawId || `hsync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const maxEncodedChunkBytes = Math.max(2048, safeChunkSize - 200);
      const chunks: string[] = [];
      let cursor = 0;
      while (cursor < serializedItem.length) {
        let take = Math.min(maxEncodedChunkBytes, serializedItem.length - cursor);
        // Never split UTF-16 surrogate pairs across chunk boundaries
        if (
          cursor + take < serializedItem.length &&
          serializedItem.charCodeAt(cursor + take - 1) >= 0xd800 &&
          serializedItem.charCodeAt(cursor + take - 1) <= 0xdbff
        ) {
          take = Math.max(1, take - 1);
        }
        let slice = serializedItem.slice(cursor, cursor + take);
        while (take > 1 && utf8ByteLength(JSON.stringify(slice)) > maxEncodedChunkBytes) {
          take = Math.max(1, Math.floor(take * 0.75));
          if (
            cursor + take < serializedItem.length &&
            serializedItem.charCodeAt(cursor + take - 1) >= 0xd800 &&
            serializedItem.charCodeAt(cursor + take - 1) <= 0xdbff
          ) {
            take = Math.max(1, take - 1);
          }
          slice = serializedItem.slice(cursor, cursor + take);
        }
        chunks.push(slice);
        cursor += slice.length;
      }

      const total = chunks.length;
      for (let i = 0; i < total; i += 1) {
        if (!this.isPeerActive(entry) || entry.dc !== dc || dc.readyState !== 'open') return;
        const ok = await this.sendDataWithBackpressure(entry.peerId, {
          type: 'chat-chunk',
          msgId,
          index: i,
          total,
          chunk: chunks[i],
          historySync: true,
        });
        if (!ok) return;
      }
    }

    await flushBatch();
  }

  private sendRawToPeer(entry: PeerEntry, serialized: string): boolean {
    if (!this.isPeerAdmitted(entry.peerId)) return false;
    if (entry.dc && entry.dc.readyState === 'open') {
      try {
        entry.dc.send(serialized);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private sendRawRealtimeToPeer(entry: PeerEntry, serialized: string): boolean {
    if (!this.isPeerAdmitted(entry.peerId)) return false;
    // Prefer dedicated unordered zero-retransmit channel (0ms HoL blocking!)
    if (entry.liveDc && entry.liveDc.readyState === 'open') {
      if ((entry.liveDc.bufferedAmount || 0) > LIVE_DC_MAX_BUFFERED_BYTES) {
        return false;
      }
      try {
        entry.liveDc.send(serialized);
        return true;
      } catch {
        // fall through to reliable dc fallback
      }
    }
    if (entry.dc && entry.dc.readyState === 'open') {
      if ((entry.dc.bufferedAmount || 0) > LIVE_DC_MAX_BUFFERED_BYTES) {
        return false;
      }
      try {
        entry.dc.send(serialized);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private sendToPeer(entry: PeerEntry, obj: Record<string, unknown>): boolean {
    return this.sendRawToPeer(entry, JSON.stringify(obj));
  }

  /**
   * Reliable ordered broadcast (single JSON serialization across all peers).
   */
  broadcast(obj: Record<string, unknown>): number {
    if (this.peers.size === 0) return 0;
    const serialized = JSON.stringify(obj);
    let sent = 0;
    for (const entry of this.peers.values()) {
      if (this.sendRawToPeer(entry, serialized)) sent += 1;
    }
    return sent;
  }

  /**
   * Ultra-low-latency zero-HoL broadcast over unordered `ridisc-live` DataChannel
   * (with automatic congestion drop + fallback to ordered channel for older peers).
   */
  broadcastRealtime(obj: Record<string, unknown>): number {
    if (this.peers.size === 0) return 0;
    const serialized = JSON.stringify(obj);
    let sent = 0;
    for (const entry of this.peers.values()) {
      if (this.sendRawRealtimeToPeer(entry, serialized)) sent += 1;
    }
    return sent;
  }

  sendRealtimeToPeerById(peerId: string, obj: Record<string, unknown>): boolean {
    const entry = this.peers.get(peerId);
    if (!entry) return false;
    return this.sendRawRealtimeToPeer(entry, JSON.stringify(obj));
  }

  broadcastState(): void {
    this.broadcast({
      type: 'state',
      profile: this.getLocalProfile(),
    });
  }

  private sendPings(): void {
    const nowPerf = performance.now();
    const nowEpoch = Date.now();
    for (const entry of this.peers.values()) {
      // Skip DataChannel ping probes while fresh ICE UDP RTT is actively updating
      if (entry.lastIceRttAt > 0 && nowEpoch - entry.lastIceRttAt <= ICE_RTT_FRESH_MS) {
        continue;
      }
      if (entry.pingDc && entry.pingDc.readyState === 'open') {
        try {
          entry.pingDc.send(JSON.stringify({ type: 'ping', ts: nowPerf }));
          continue;
        } catch {
          // Fall through to ordered DC fallback
        }
      }
      this.sendToPeer(entry, { type: 'ping', ts: nowPerf });
    }
  }

  private async collectNativeRemoteScreenStats(entry: PeerEntry): Promise<RTCLiveStreamStats | null> {
    const npc = entry.nativeStreamPc;
    const vTrack = entry.nativeRemoteVideoTrack;
    if (!npc || npc.signalingState === 'closed' || !vTrack || vTrack.readyState === 'ended') {
      return null;
    }

    const baseAudioStats = await collectRemoteScreenLiveStats(entry);
    const vSettings = vTrack.getSettings?.() ?? {};
    const nReceivers = typeof npc.getReceivers === 'function' ? npc.getReceivers() : [];
    const vReceiver = nReceivers.find((r) => r.track === vTrack) ?? nReceivers.find((r) => r.track?.kind === 'video') ?? null;

    let videoKbps = 0;
    let fps = vSettings.frameRate
      ? Math.round(vSettings.frameRate)
      : entry.nativeStreamMeta?.fps ?? null;
    let width = vSettings.width ?? entry.nativeStreamMeta?.width ?? null;
    let height = vSettings.height ?? entry.nativeStreamMeta?.height ?? null;
    let videoCodec: string | null = entry.nativeStreamMeta?.codec ?? null;
    let playoutDelayMs: number | null = null;
    let jitterMs: number | null = null;
    let decodeDelayMs: number | null = null;
    let framesDecoded: number | null = null;
    let framesDropped: number | null = null;
    let packetLossPct: number | null = null;
    let decoderImpl: string | null = null;
    let hwAccelerated: boolean | null = null;
    let nativeRttMs: number | null = null;

    try {
      const fullStats =
        typeof npc.getStats === 'function'
          ? await npc.getStats()
          : vReceiver && typeof vReceiver.getStats === 'function'
            ? await vReceiver.getStats()
            : null;
      if (fullStats) {
        let inVideo: Record<string, unknown> | null = null;
        fullStats.forEach((raw) => {
          const r = raw as Record<string, unknown>;
          if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
            inVideo = r;
          } else if (
            r.type === 'candidate-pair' &&
            (r.nominated || r.state === 'succeeded') &&
            typeof r.currentRoundTripTime === 'number' &&
            Number.isFinite(r.currentRoundTripTime)
          ) {
            nativeRttMs = Math.round(r.currentRoundTripTime * 1000 * 10) / 10;
          }
        });
        if (inVideo) {
          const iv = inVideo as Record<string, unknown>;
          const ivId = `nat:${String(iv.id)}`;
          videoKbps = computeDeltaKbps(entry.liveStatsCache, `rv:${ivId}`, iv.bytesReceived, iv.timestamp);
          if (typeof iv.framesPerSecond === 'number') {
            fps = Math.round(iv.framesPerSecond);
          } else {
            const calcFps = computeDeltaFps(entry.liveStatsCache, `rvf:${ivId}`, iv.framesDecoded, iv.timestamp);
            if (calcFps !== null) fps = calcFps;
          }
          if (typeof iv.frameWidth === 'number' && iv.frameWidth > 0) width = iv.frameWidth;
          if (typeof iv.frameHeight === 'number' && iv.frameHeight > 0) height = iv.frameHeight;
          playoutDelayMs = computePlayoutDelayMs(
            entry.liveStatsCache,
            `rvpd:${ivId}`,
            iv.jitterBufferDelay,
            iv.jitterBufferEmittedCount,
            false
          );
          decodeDelayMs = computeDeltaRatioMs(
            entry.liveStatsCache,
            `rvdec:${ivId}`,
            iv.totalDecodeTime,
            iv.framesDecoded,
            false
          );
          if (typeof iv.framesDecoded === 'number' && Number.isFinite(iv.framesDecoded)) {
            framesDecoded = iv.framesDecoded;
          }
          framesDropped = computeDeltaCount(entry.liveStatsCache, `rvdrop:${ivId}`, iv.framesDropped);
          packetLossPct = computeDeltaPacketLossPct(
            entry.liveStatsCache,
            `rvloss:${ivId}`,
            iv.packetsReceived,
            iv.packetsLost
          );
          if (typeof iv.decoderImplementation === 'string' && iv.decoderImplementation.length > 0) {
            decoderImpl = iv.decoderImplementation;
          }
          hwAccelerated = inferHwAccelerated(iv.powerEfficientDecoder, decoderImpl);
          if (typeof iv.jitter === 'number' && Number.isFinite(iv.jitter)) {
            jitterMs = Math.round(iv.jitter * 1000 * 10) / 10;
          }
          const resolvedCodec = await resolveCodecName(fullStats, iv.codecId, npc);
          if (resolvedCodec) videoCodec = resolvedCodec;
        }
      }
    } catch {
      // ignore transient getStats errors
    }

    const effectiveRtt = nativeRttMs ?? entry.rttMs;
    const oneWayNetworkMs =
      typeof effectiveRtt === 'number' && Number.isFinite(effectiveRtt) && effectiveRtt >= 0
        ? Math.round((effectiveRtt / 2) * 10) / 10
        : null;
    const stageValues = [oneWayNetworkMs, playoutDelayMs, decodeDelayMs].filter(
      (v): v is number => v !== null && Number.isFinite(v)
    );
    const estimatedE2eMs =
      stageValues.length > 0
        ? Math.round(stageValues.reduce((a, b) => a + b, 0) * 10) / 10
        : null;

    return {
      videoKbps,
      audioKbps: baseAudioStats?.audioKbps ?? 0,
      fps,
      width,
      height,
      videoCodec,
      audioCodec: baseAudioStats?.audioCodec ?? null,
      playoutDelayMs,
      jitterMs: jitterMs ?? baseAudioStats?.jitterMs ?? null,
      encodeDelayMs: null,
      decodeDelayMs,
      packetSendDelayMs: null,
      jitterBufferDelayMs: playoutDelayMs,
      oneWayNetworkMs,
      estimatedE2eMs,
      framesDecoded,
      framesDropped,
      packetLossPct,
      encoderImpl: entry.nativeStreamMeta?.encoderName ?? null,
      decoderImpl,
      hwAccelerated,
      qualityLimitationReason: null,
      streamPipeline: entry.nativeStreamMeta?.zeroCopyVram
        ? 'native-gpu-zero-copy'
        : /software|cpu|openh264|mf-sw/i.test(entry.nativeStreamMeta?.encoderName || '')
          ? 'native-sw-cpu'
          : 'native-hw-staging',
      zeroCopyVram: Boolean(entry.nativeStreamMeta?.zeroCopyVram),
    };
  }

  async getLiveStreamStats(targetPeerId: string): Promise<RTCLiveStreamStats | null> {
    if (!targetPeerId) return null;

    if (targetPeerId === 'local') {
      if (!this.localScreenStream) return null;
      const stats = await collectLocalScreenLiveStats(
        this.localScreenStream,
        this.peers.values(),
        this.localStatsCache
      );
      return {
        ...stats,
        streamPipeline: 'fallback-webview2',
        zeroCopyVram: false,
      };
    }

    const entry = this.peers.get(targetPeerId);
    if (!entry) return null;
    if (entry.nativeStreamPc && entry.nativeRemoteVideoTrack?.readyState === 'live') {
      return this.collectNativeRemoteScreenStats(entry);
    }
    const stats = await collectRemoteScreenLiveStats(entry);
    return stats
      ? {
          ...stats,
          streamPipeline: 'fallback-webview2',
          zeroCopyVram: false,
        }
      : null;
  }

  async getDiagnostics(): Promise<RTCPeerDiagnostic[]> {
    const items: RTCPeerDiagnostic[] = [];
    for (const entry of this.peers.values()) {
      const diag = await collectPeerDiagnostic(entry);
      if (entry.nativeStreamPc && entry.nativeRemoteVideoTrack?.readyState === 'live') {
        const natStats = await this.collectNativeRemoteScreenStats(entry);
        if (natStats) {
          diag.videoKbps = Math.max(diag.videoKbps, natStats.videoKbps);
          diag.videoFps = natStats.fps ?? diag.videoFps;
          diag.videoCodec = natStats.videoCodec ?? diag.videoCodec;
          diag.videoPlayoutDelayMs = natStats.playoutDelayMs ?? diag.videoPlayoutDelayMs;
          diag.jitterBufferDelayMs = natStats.jitterBufferDelayMs ?? diag.jitterBufferDelayMs;
          diag.decodeDelayMs = natStats.decodeDelayMs ?? diag.decodeDelayMs;
          diag.oneWayNetworkMs = natStats.oneWayNetworkMs ?? diag.oneWayNetworkMs;
          diag.estimatedE2eMs = natStats.estimatedE2eMs ?? diag.estimatedE2eMs;
          diag.framesDropped = natStats.framesDropped ?? diag.framesDropped;
          diag.encoderImpl = natStats.encoderImpl ?? diag.encoderImpl;
          diag.decoderImpl = natStats.decoderImpl ?? diag.decoderImpl;
          diag.hwAccelerated = natStats.hwAccelerated ?? diag.hwAccelerated;
          diag.streamPipeline = natStats.streamPipeline ?? 'native-hw-staging';
          diag.zeroCopyVram = natStats.zeroCopyVram ?? false;
        }
      } else if (entry.remoteScreenStream || entry.senders.screenVideo) {
        diag.streamPipeline = 'fallback-webview2';
        diag.zeroCopyVram = false;
      }
      items.push(diag);
    }
    return items;
  }

  /** Returns the declared WebRTC video decoder codecs for each connected viewer in the active voice channel. */
  getConnectedViewerCodecs(targetVoiceChannel?: string | null): string[][] {
    const out: string[][] = [];
    const voiceChannel = targetVoiceChannel ?? this.getLocalProfile()?.voiceChannel ?? null;
    for (const [pid, entry] of this.peers) {
      if (entry.pc.connectionState === 'closed' || entry.pc.connectionState === 'failed') continue;
      const isConnected =
        entry.dc?.readyState === 'open' ||
        entry.pc.connectionState === 'connected' ||
        entry.pc.iceConnectionState === 'connected' ||
        entry.pc.iceConnectionState === 'completed';
      if (!isConnected) continue;
      if (voiceChannel && entry.profile?.voiceChannel !== voiceChannel) continue;
      const caps = this.peerDecoderCodecs.get(pid);
      if (caps && caps.length > 0) {
        out.push([...caps]);
      } else {
        out.push(['h264']);
      }
    }
    return out;
  }

  removePeer(remotePeerId: string): void {
    this.peerDecoderCodecs.delete(remotePeerId);
    const entry = this.peers.get(remotePeerId);
    if (!entry) return;
    if (entry.disconnectTimer) {
      clearTimeout(entry.disconnectTimer);
      entry.disconnectTimer = null;
    }
    this.clearRemoteStreams(entry);
    entry.pc.onnegotiationneeded = null;
    entry.pc.onsignalingstatechange = null;
    entry.pc.onicecandidate = null;
    entry.pc.oniceconnectionstatechange = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.ondatachannel = null;
    entry.pc.ontrack = null;
    this.releaseFileChannels(entry);
    this.onFileChannelClose?.(remotePeerId, 'peer-removed');
    if (entry.pingDc) {
      entry.pingDc.onmessage = null;
      entry.pingDc.onclose = null;
    }
    try {
      entry.pingDc?.close();
    } catch {
      // ignore
    }
    if (entry.liveDc) {
      entry.liveDc.onmessage = null;
      entry.liveDc.onclose = null;
    }
    try {
      entry.liveDc?.close();
    } catch {
      // ignore
    }
    if (entry.dc) this.releaseDataChannel(entry.dc);
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    entry.pendingCandidates.length = 0;
    entry.diagStatsCache.clear();
    entry.liveStatsCache.clear();
    entry.adaptivePacketCache.clear();
    for (const key of Array.from(this.localStatsCache.keys())) {
      if (key.includes(`:${remotePeerId}:`)) {
        this.localStatsCache.delete(key);
      }
    }
    this.peers.delete(remotePeerId);
    if (this.peers.size === 0) {
      this.stopPingTimer();
    }
    this.lastScreenSelfHealAt.delete(remotePeerId);
    this.lastWatchPartySelfHealAt.delete(remotePeerId);
    this.peerDecoderCodecs.delete(remotePeerId);
    this.updateSignalingP2PCount();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.broadcast({ type: 'bye' });
    this.stopPingTimer();
    for (const t of this.pendingLatencyTimers) {
      clearTimeout(t);
    }
    this.pendingLatencyTimers.clear();
    this.localStatsCache.clear();
    this.lastScreenSelfHealAt.clear();
    this.lastWatchPartySelfHealAt.clear();
    this.peerDecoderCodecs.clear();
    this.localVoiceStream = null;
    this.localScreenStream = null;
    this.localCameraStream = null;
    this.localWatchPartyStream = null;
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
  }
}
