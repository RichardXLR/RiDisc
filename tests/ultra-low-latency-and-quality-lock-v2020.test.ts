import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_SCREEN_PRESETS,
  FileTransferManager,
  PLAYOUT_DELAY_EXTMAP_URI,
  RTCMesh,
  SCREEN_PRESETS,
  applyVideoCodecPreferences,
  computeDeltaCount,
  computeDeltaPacketLossPct,
  computeDeltaRatioMs,
  enhanceSdp,
  enhanceVideoSection,
  getPreferredVideoCodecs,
  getVideoBitrateParamsForKbps,
  inferHwAccelerated,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';
import { buildNativeScreenMediaStream } from '../packages/ui/src/controllers/native-screen-stream.ts';
import { renderScreenPresetsHtml } from '../packages/ui/src/controllers/voice-stage-renderers.ts';
import type { PlatformBridge } from '../packages/platform/src/interfaces.ts';

const ROOT = resolve(import.meta.dirname, '..');
const FRAME_MAGIC_NV12 = 0x324e4452; // "RDN2" LE

function makeProfile(peerId: string, patch: Partial<RTCPeerProfile> = {}): RTCPeerProfile {
  return {
    peerId,
    name: peerId,
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voz-principal',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
    ...patch,
  };
}

class FakeTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  muted = false;
  contentHint = '';
  private settings: MediaTrackSettings;
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video', id: string, settings: MediaTrackSettings = {}) {
    this.kind = kind;
    this.id = id;
    this.settings = settings;
  }

  getSettings(): MediaTrackSettings {
    return this.settings;
  }

  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  stop(): void {
    this.readyState = 'ended';
    this.emit('ended');
  }
}

class FakeMediaStream {
  readonly id: string;
  private tracks: FakeTrack[];

  constructor(tracks: FakeTrack[] = [], id = `ms_${Math.random().toString(36).slice(2, 8)}`) {
    this.id = id;
    this.tracks = [...tracks];
  }

  getTracks(): FakeTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  addTrack(t: FakeTrack): void {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }

  removeTrack(t: FakeTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

class MockSender {
  track: FakeTrack | null;
  lastParams: RTCRtpSendParameters = { encodings: [{}] } as unknown as RTCRtpSendParameters;
  statsMap = new Map<string, Record<string, unknown>>();
  replaceTrack = vi.fn(async (next: FakeTrack | null) => {
    this.track = next;
  });
  getParameters = vi.fn(() => structuredClone(this.lastParams));
  setParameters = vi.fn(async (p: RTCRtpSendParameters) => {
    this.lastParams = structuredClone(p);
  });
  getStats = vi.fn(async () => this.statsMap);

  constructor(track: FakeTrack | null) {
    this.track = track;
  }
}

const BASE_SDP = [
  'v=0',
  'o=- 10 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 102 96',
  'c=IN IP4 0.0.0.0',
  'a=extmap:1 urn:ietf:params:rtp-hdrext:toffset',
  'a=extmap:2 http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
  'a=rtpmap:102 H264/90000',
  'a=fmtp:102 packetization-mode=1;profile-level-id=42e01f',
  'a=rtpmap:96 VP8/90000',
  '',
].join('\r\n');

class MockPC {
  static instances: MockPC[] = [];
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'connected';
  iceConnectionState: RTCIceConnectionState = 'connected';
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  onnegotiationneeded: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  onicecandidate: ((ev: unknown) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: unknown) => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  statsMap = new Map<string, Record<string, unknown>>();

  transceivers: Array<{
    mid: string | null;
    sender: MockSender;
    receiver: {
      track: FakeTrack;
      playoutDelayHint?: number;
      jitterBufferTarget?: number;
      getStats: () => Promise<Map<string, Record<string, unknown>>>;
      statsMap: Map<string, Record<string, unknown>>;
    };
    direction: RTCRtpTransceiverDirection;
    currentDirection: RTCRtpTransceiverDirection | null;
    setCodecPreferences: ReturnType<typeof vi.fn>;
  }> = [];

  constructor() {
    MockPC.instances.push(this);
  }

  addTrack = vi.fn((track: FakeTrack) => {
    const sender = new MockSender(track);
    const rxStats = new Map<string, Record<string, unknown>>();
    const rxTrack = new FakeTrack(track.kind, `rx_${this.transceivers.length}`);
    this.transceivers.push({
      mid: String(this.transceivers.length),
      sender,
      receiver: {
        track: rxTrack,
        playoutDelayHint: 0,
        jitterBufferTarget: 0,
        statsMap: rxStats,
        getStats: vi.fn(async () => rxStats),
      },
      direction: 'sendrecv',
      currentDirection: 'sendrecv',
      setCodecPreferences: vi.fn(),
    });
    queueMicrotask(() => this.onnegotiationneeded?.());
    return sender;
  });

  removeTrack = vi.fn((sender: MockSender) => {
    sender.track = null;
  });

  getTransceivers = vi.fn(() => this.transceivers);
  getReceivers = vi.fn(() => this.transceivers.map((t) => t.receiver));
  getSenders = vi.fn(() => this.transceivers.map((t) => t.sender));

  createDataChannel = vi.fn((label: string) => ({
    label,
    readyState: 'connecting',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: vi.fn(),
    close: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));

  createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: BASE_SDP }));
  createAnswer = vi.fn(async () => ({ type: 'answer' as const, sdp: BASE_SDP }));

  setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.localDescription = {
      type: desc.type ?? 'offer',
      sdp: desc.sdp ?? '',
      toJSON: () => ({ type: desc.type ?? 'offer', sdp: desc.sdp ?? '' }),
    } as RTCSessionDescription;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  });

  setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.remoteDescription = desc as RTCSessionDescription;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  });

  addIceCandidate = vi.fn(async () => {});
  getStats = vi.fn(async () => this.statsMap);
  close = vi.fn(() => {
    this.signalingState = 'closed';
  });
}

describe('v2.0.20 BUG-001: Trava Absoluta de Qualidade em screenVideo sob Congestionamento Severo', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  afterEach(() => {
    MockPC.instances = [];
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    vi.restoreAllMocks();
  });

  it('mantém 1080p60/1440p60/4K60 e 30fps+detail 100% travados sob 8.5% perda / 290ms RTT enquanto câmera adapta e voz fica high', async () => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMediaStream;

    const sentSignals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      localPeerId: 'peer-desktop-z',
      signaling: {
        sendSignal: (to, data) => {
          sentSignals.push({ to, data });
        },
      },
      getLocalProfile: () =>
        makeProfile('peer-desktop-z', { screenSharing: true, cameraOn: true }),
      preferRoyaltyFreeVideo: true,
    });

    try {
      const entry = mesh.ensurePeer('peer-android-a', makeProfile('peer-android-a'));
      const voiceTrack = new FakeTrack('audio', 'mic-1');
      const qhdTrack = new FakeTrack('video', 'scr-qhd-1', {
        width: 2560,
        height: 1440,
        frameRate: 60,
      });
      const camTrack = new FakeTrack('video', 'cam-1', { width: 1280, height: 720, frameRate: 30 });

      mesh.setLocalVoiceStream(new FakeMediaStream([voiceTrack], 'st-voice') as unknown as MediaStream);
      mesh.setLocalScreenStream(new FakeMediaStream([qhdTrack], 'st-screen') as unknown as MediaStream, 'qhd', {
        targetFps: 60,
        contentHint: 'detail',
      });
      mesh.setLocalCameraStream(new FakeMediaStream([camTrack], 'st-cam') as unknown as MediaStream);
      await new Promise((r) => setTimeout(r, 25));

      // Verify contentHint 'detail' is preserved and NEVER overwritten to 'motion'
      expect(qhdTrack.contentHint).toBe('detail');

      // Verify 1440p SDP bitrate step (b=AS:13500, start=6500, min=1800)
      const qhdOffer = sentSignals
        .filter((s) => s.data.type === 'description')
        .map((s) => s.data.description as RTCSessionDescriptionInit)
        .find((d) => d.type === 'offer');
      expect(qhdOffer?.sdp).toMatch(/^b=AS:13500$/m);
      expect(qhdOffer?.sdp).toContain('x-google-start-bitrate=6500');
      expect(qhdOffer?.sdp).toContain('x-google-min-bitrate=1800');
      expect(qhdOffer?.sdp).toContain('x-google-max-bitrate=13500');

      // Inject 3 consecutive severe congestion ticks (8.5% loss, 290ms RTT)
      mesh.applyCongestionSample(8.5, 290);
      mesh.applyCongestionSample(8.5, 290);
      mesh.applyCongestionSample(8.5, 290);

      const screenSender = entry.senders.screenVideo as unknown as MockSender;
      const camSender = entry.senders.cameraVideo as unknown as MockSender;
      const voiceSender = entry.senders.voiceAudio as unknown as MockSender;

      // screenVideo MUST remain 100% locked at 1440p60 / 13 Mbps / scale=1 / maintain-resolution / high
      const scrEnc = screenSender.lastParams.encodings[0] as RTCRtpEncodingParameters & {
        networkPriority?: string;
        scalabilityMode?: string;
      };
      expect(screenSender.lastParams.degradationPreference).toBe('maintain-resolution');
      expect(scrEnc.scaleResolutionDownBy).toBe(1);
      expect(scrEnc.maxBitrate).toBe(13_000_000);
      expect(scrEnc.maxFramerate).toBe(60);
      expect(scrEnc.priority).toBe('high');
      expect(scrEnc.networkPriority).toBe('high');
      expect(scrEnc.scalabilityMode).toBe('L1T1');

      // cameraVideo adapts smoothly while voiceAudio stays high priority
      expect(camSender.lastParams.encodings[0]?.scaleResolutionDownBy).toBe(2);
      expect(camSender.lastParams.encodings[0]?.maxBitrate).toBe(420_000);
      expect(voiceSender.lastParams.encodings[0]?.priority).toBe('high');
      expect(voiceSender.lastParams.encodings[0]?.maxBitrate).toBe(256_000);
      expect(mesh.getAdaptiveQualityState().degraded).toBe(true);

      // Re-test 30fps override under active adaptiveStep=2 -> stays strictly at 30fps & 1080p 9 Mbps
      const fhdTrack = new FakeTrack('video', 'scr-fhd-30', {
        width: 1920,
        height: 1080,
        frameRate: 30,
      });
      mesh.setLocalScreenStream(new FakeMediaStream([fhdTrack], 'st-screen-2') as unknown as MediaStream, 'fhd', {
        targetFps: 30,
        contentHint: 'detail',
      });
      await new Promise((r) => setTimeout(r, 20));
      const scrEnc30 = screenSender.lastParams.encodings[0]!;
      expect(scrEnc30.maxBitrate).toBe(9_000_000);
      expect(scrEnc30.maxFramerate).toBe(30);
      expect(scrEnc30.scaleResolutionDownBy).toBe(1);
      expect(scrEnc30.priority).toBe('high');
      expect(screenSender.lastParams.degradationPreference).toBe('maintain-resolution');
      expect(fhdTrack.contentHint).toBe('detail');
    } finally {
      mesh.destroy();
    }
  });
});

describe('v2.0.20 BUG-002 & BUG-008: Codec Consciente de Direção (RX 580 AMF Outbound vs Desktop Recvonly) & SDP playout-delay', () => {
  const origSender = globalThis.RTCRtpSender;
  const origReceiver = globalThis.RTCRtpReceiver;
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  afterEach(() => {
    globalThis.RTCRtpSender = origSender;
    globalThis.RTCRtpReceiver = origReceiver;
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    vi.restoreAllMocks();
  });

  it('Desktop (.exe RX 580) prioriza H.264 42e0 #1 no envio outbound (mesmo sem H.264 no receiver) e preserva VP8 #1 em recvonly', () => {
    const h264Cb = {
      mimeType: 'video/H264',
      clockRate: 90000,
      sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    } as RTCRtpCodec;
    const h264High = {
      mimeType: 'video/H264',
      clockRate: 90000,
      sdpFmtpLine: 'packetization-mode=1;profile-level-id=64001f',
    } as RTCRtpCodec;
    const vp8 = { mimeType: 'video/VP8', clockRate: 90000 } as RTCRtpCodec;
    const vp9 = { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' } as RTCRtpCodec;

    // Reproduce BUG-008: WebView2 exposes AMF H.264 in sender caps, but omits H.264 in receiver caps
    globalThis.RTCRtpSender = {
      getCapabilities: () => ({ codecs: [vp9, vp8, h264High, h264Cb], headerExtensions: [] }),
    } as unknown as typeof RTCRtpSender;
    globalThis.RTCRtpReceiver = {
      getCapabilities: () => ({ codecs: [vp9, vp8], headerExtensions: [] }),
    } as unknown as typeof RTCRtpReceiver;

    // Outbound (receiveOnly: false) MUST NOT intersect away AMF H.264 42e0
    const sendCodecs = getPreferredVideoCodecs('screen', {
      preferRoyaltyFree: false,
      receiveOnly: false,
    });
    expect(sendCodecs?.[0]?.mimeType).toBe('video/H264');
    expect(sendCodecs?.[0]?.sdpFmtpLine).toContain('42e01f');

    // Recvonly on Desktop (preferRoyaltyFree: true) MUST keep VP8 #1
    const recvCodecs = getPreferredVideoCodecs('screen', {
      preferRoyaltyFree: true,
      receiveOnly: true,
    });
    expect(recvCodecs?.[0]?.mimeType).toBe('video/VP8');

    const outboundSetPrefs = vi.fn();
    const recvOnlySetPrefs = vi.fn();
    const fakePc = {
      getTransceivers: () => [
        {
          sender: { track: { kind: 'video' } },
          receiver: { track: { kind: 'video' } },
          setCodecPreferences: outboundSetPrefs,
        },
        {
          sender: { track: null },
          receiver: { track: { kind: 'video' } },
          setCodecPreferences: recvOnlySetPrefs,
        },
      ],
    } as unknown as RTCPeerConnection;

    // Desktop -> Android/Web (preferRoyaltyFree=true for recv, outboundPreferRoyaltyFree=false for send)
    applyVideoCodecPreferences(fakePc, null, 'screen', true, { outboundPreferRoyaltyFree: false });
    expect((outboundSetPrefs.mock.calls[0]?.[0] as RTCRtpCodec[])[0]?.mimeType).toBe('video/H264');
    expect((outboundSetPrefs.mock.calls[0]?.[0] as RTCRtpCodec[])[0]?.sdpFmtpLine).toContain('42e01f');
    expect((recvOnlySetPrefs.mock.calls[0]?.[0] as RTCRtpCodec[])[0]?.mimeType).toBe('video/VP8');

    // Desktop -> Desktop WebView2 (remote signalled h264Decode: false -> outboundPreferRoyaltyFree=true)
    outboundSetPrefs.mockClear();
    applyVideoCodecPreferences(fakePc, null, 'screen', true, { outboundPreferRoyaltyFree: true });
    expect((outboundSetPrefs.mock.calls[0]?.[0] as RTCRtpCodec[])[0]?.mimeType).toBe('video/VP8');

    // Legacy WebView fallback: if sendPreferred throws, falls back to sender∩recv intersection cleanly
    const throwingThenAccepting = vi.fn((codecs: RTCRtpCodec[]) => {
      if (codecs.some((c) => c.mimeType === 'video/H264')) {
        throw new DOMException('InvalidModificationError');
      }
    });
    const legacyPc = {
      getTransceivers: () => [
        {
          sender: { track: { kind: 'video' } },
          receiver: { track: { kind: 'video' } },
          setCodecPreferences: throwingThenAccepting,
        },
      ],
    } as unknown as RTCPeerConnection;
    applyVideoCodecPreferences(legacyPc, null, 'screen', true, { outboundPreferRoyaltyFree: false });
    expect(throwingThenAccepting).toHaveBeenCalledTimes(2);
    expect((throwingThenAccepting.mock.calls[1]?.[0] as RTCRtpCodec[])[0]?.mimeType).toBe('video/VP8');
  });

  it('injeta extmap playout-delay no menor ID livre, preserva existente sem duplicar, adiciona level-asymmetry-allowed=1 e limpa listener unmute em onEnd', async () => {
    const enhanced = enhanceSdp(BASE_SDP, true, false, 13_500);
    // Extmap 1 & 2 already exist -> must pick ID 3
    expect(enhanced).toContain(`a=extmap:3 ${PLAYOUT_DELAY_EXTMAP_URI}`);
    expect(enhanced).toContain('level-asymmetry-allowed=1');
    expect(enhanced).toMatch(/^b=AS:13500$/m);

    // Preserves existing playout-delay without duplicating it
    const reEnhanced = enhanceSdp(enhanced, true, false, 13_500);
    const matches = reEnhanced.match(new RegExp(PLAYOUT_DELAY_EXTMAP_URI.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'));
    expect(matches).toHaveLength(1);

    // Opt-out fallback disables playout-delay injection cleanly
    const noExtmap = enhanceVideoSection(
      [
        'm=video 9 UDP/TLS/RTP/SAVPF 102',
        'c=IN IP4 0.0.0.0',
        'a=rtpmap:102 H264/90000',
      ],
      9500,
      { injectPlayoutDelayExtmap: false }
    ).join('\r\n');
    expect(noExtmap).not.toContain(PLAYOUT_DELAY_EXTMAP_URI);
    expect(noExtmap).toContain('level-asymmetry-allowed=1');

    // Remote track unmute listener is removed on track 'ended' (zero listener leak)
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMediaStream;
    const mesh = new RTCMesh({
      localPeerId: 'peer-z',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-z'),
    });
    try {
      const entry = mesh.ensurePeer('peer-a', makeProfile('peer-a', { screenSharing: true }));
      const pc = entry.pc as unknown as MockPC;
      const rxTrack = new FakeTrack('video', 'rx-screen-1');
      const rxStream = new FakeMediaStream([rxTrack], 'rx-stream-1');
      const rxReceiver = { track: rxTrack, playoutDelayHint: 0.2, jitterBufferTarget: 200 };
      pc.ontrack?.({
        track: rxTrack,
        streams: [rxStream],
        receiver: rxReceiver,
      } as unknown as RTCTrackEvent);
      expect(rxReceiver.playoutDelayHint).toBe(0);
      expect(rxTrack.listenerCount('unmute')).toBe(1);
      rxReceiver.playoutDelayHint = 0.15;
      rxTrack.emit('unmute');
      expect(rxReceiver.playoutDelayHint).toBe(0);
      rxTrack.stop();
      expect(rxTrack.listenerCount('unmute')).toBe(0);
    } finally {
      mesh.destroy();
    }
  });
});

describe('v2.0.20 BUG-003: FileTransferManager Backpressure Dinâmico (256 KiB mídia ativa vs 8 MiB ocioso)', () => {
  it('limita buffer a <= 256 KiB e threshold a 64 KiB com mídia ativa, mantém 8 MiB / 2 MiB ocioso e reage dinamicamente mid-transfer', async () => {
    const makeMockFileDc = (drainStepBytes = 64 * 1024) => {
      const listeners = new Map<string, Set<() => void>>();
      const sent: ArrayBuffer[] = [];
      const thresholdHistory: number[] = [];
      let maxBuffered = 0;
      let buffered = 0;
      let lowThreshold = 0;

      const dc = {
        label: 'litecord-file',
        readyState: 'open' as RTCDataChannelState,
        get bufferedAmount() {
          return buffered;
        },
        get bufferedAmountLowThreshold() {
          return lowThreshold;
        },
        set bufferedAmountLowThreshold(v: number) {
          lowThreshold = v;
          thresholdHistory.push(v);
        },
        addEventListener(type: string, fn: () => void) {
          const s = listeners.get(type) ?? new Set();
          s.add(fn);
          listeners.set(type, s);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
        send(data: ArrayBuffer) {
          sent.push(data);
          buffered += data.byteLength;
          if (buffered > maxBuffered) maxBuffered = buffered;
        },
        drainOnce() {
          buffered = Math.max(0, buffered - drainStepBytes);
          if (buffered <= lowThreshold) {
            for (const fn of Array.from(listeners.get('bufferedamountlow') ?? [])) fn();
          }
        },
        drainAll() {
          buffered = 0;
          for (const fn of Array.from(listeners.get('bufferedamountlow') ?? [])) fn();
        },
        getMaxBuffered: () => maxBuffered,
        getThresholdHistory: () => thresholdHistory,
        sent,
      };
      return dc;
    };

    const makeFakeFile = (sizeBytes: number, name = 'payload.bin'): File => {
      const bytes = new Uint8Array(sizeBytes);
      for (let i = 0; i < sizeBytes; i += 4096) bytes[i] = i & 0xff;
      return {
        name,
        size: sizeBytes,
        type: 'application/octet-stream',
        slice(start = 0, end = sizeBytes) {
          return {
            arrayBuffer: async () => bytes.slice(start, end).buffer,
          };
        },
      } as unknown as File;
    };

    // 1. Active realtime media (voice + screen): capped strictly <= 256 KiB, lowThreshold === 64 KiB
    const mediaDc = makeMockFileDc(128 * 1024);
    let mediaActive = true;
    let queueDelayMs = 0;
    const peerSignals: Record<string, unknown>[] = [];
    const fakeRtcMedia = {
      hasActiveRealtimeMedia: () => mediaActive,
      getMaxPeerQueueingDelayMs: () => queueDelayMs,
      ensureFileChannel: async () => mediaDc as unknown as RTCDataChannel,
      sendToPeerById: (_pid: string, msg: Record<string, unknown>) => {
        peerSignals.push(msg);
        return true;
      },
    };
    const ftMedia = new FileTransferManager({
      getRtc: () => fakeRtcMedia as unknown as RTCMesh,
      getLocalPeerId: () => 'sender-1',
      getMaxMessageSize: () => 65536,
    });
    const file1 = makeFakeFile(768 * 1024, 'active-media.bin');
    ftMedia.registerLocalFile('f-media-1', file1);

    const drainInterval = setInterval(() => mediaDc.drainOnce(), 2);
    try {
      await ftMedia.handleFileRequest('peer-rx', {
        fileId: 'f-media-1',
        transferNumId: 1,
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 4000;
        const poll = setInterval(() => {
          if (peerSignals.some((m) => m.type === 'file-eof')) {
            clearInterval(poll);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(poll);
            reject(new Error('timeout waiting for media-throttled file-eof'));
          }
        }, 5);
      });
    } finally {
      clearInterval(drainInterval);
      ftMedia.destroy();
    }
    expect(mediaDc.bufferedAmountLowThreshold).toBe(64 * 1024);
    expect(mediaDc.getMaxBuffered()).toBeLessThanOrEqual(256 * 1024);

    // 2. Idle (no active voice/screen/camera): threshold === 2 MiB and burst exceeds 256 KiB cleanly up to 8 MiB
    const idleDc = makeMockFileDc(2 * 1024 * 1024);
    mediaActive = false;
    const idleSignals: Record<string, unknown>[] = [];
    const fakeRtcIdle = {
      hasActiveRealtimeMedia: () => mediaActive,
      getMaxPeerQueueingDelayMs: () => 0,
      ensureFileChannel: async () => idleDc as unknown as RTCDataChannel,
      sendToPeerById: (_pid: string, msg: Record<string, unknown>) => {
        idleSignals.push(msg);
        return true;
      },
    };
    const ftIdle = new FileTransferManager({
      getRtc: () => fakeRtcIdle as unknown as RTCMesh,
      getLocalPeerId: () => 'sender-1',
      getMaxMessageSize: () => 65536,
    });
    const file2 = makeFakeFile(3 * 1024 * 1024, 'idle-burst.bin');
    ftIdle.registerLocalFile('f-idle-1', file2);

    const idleDrain = setInterval(() => idleDc.drainAll(), 8);
    try {
      await ftIdle.handleFileRequest('peer-rx', {
        fileId: 'f-idle-1',
        transferNumId: 2,
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 4000;
        const poll = setInterval(() => {
          if (idleSignals.some((m) => m.type === 'file-eof')) {
            clearInterval(poll);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(poll);
            reject(new Error('timeout waiting for idle file-eof'));
          }
        }, 5);
      });
    } finally {
      clearInterval(idleDrain);
      ftIdle.destroy();
    }
    expect(idleDc.bufferedAmountLowThreshold).toBe(2 * 1024 * 1024);
    expect(idleDc.getMaxBuffered()).toBeGreaterThan(1024 * 1024);

    // 3. Dynamic mid-transfer switch (idle -> realtime media active + queueingDelay > 14ms)
    const dynDc = makeMockFileDc(128 * 1024);
    mediaActive = false;
    queueDelayMs = 22;
    const dynSignals: Record<string, unknown>[] = [];
    const fakeRtcDyn = {
      hasActiveRealtimeMedia: () => mediaActive,
      getMaxPeerQueueingDelayMs: () => queueDelayMs,
      ensureFileChannel: async () => dynDc as unknown as RTCDataChannel,
      sendToPeerById: (_pid: string, msg: Record<string, unknown>) => {
        dynSignals.push(msg);
        return true;
      },
    };
    const ftDyn = new FileTransferManager({
      getRtc: () => fakeRtcDyn as unknown as RTCMesh,
      getLocalPeerId: () => 'sender-1',
      getMaxMessageSize: () => 65536,
    });
    const file3 = makeFakeFile(9 * 1024 * 1024, 'mid-switch.bin');
    ftDyn.registerLocalFile('f-dyn-1', file3);
    const origSend = dynDc.send.bind(dynDc);
    let flipped = false;
    dynDc.send = (ab: ArrayBuffer) => {
      origSend(ab);
      if (!flipped && dynDc.sent.length === 10) {
        flipped = true;
        mediaActive = true;
      }
    };
    const dynDrain = setInterval(() => dynDc.drainAll(), 3);
    try {
      await ftDyn.handleFileRequest('peer-rx', {
        fileId: 'f-dyn-1',
        transferNumId: 3,
      });
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 6000;
        const poll = setInterval(() => {
          if (dynSignals.some((m) => m.type === 'file-eof')) {
            clearInterval(poll);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(poll);
            reject(new Error('timeout waiting for mid-switch file-eof'));
          }
        }, 5);
      });
    } finally {
      clearInterval(dynDrain);
      ftDyn.destroy();
    }
    expect(dynDc.getThresholdHistory()).toContain(2 * 1024 * 1024);
    expect(dynDc.getThresholdHistory()).toContain(64 * 1024);
    expect(dynDc.bufferedAmountLowThreshold).toBe(64 * 1024);
  });
});

describe('v2.0.20 BUG-004 & BUG-007: native-screen-stream Timestamps Monotônicos, Heartbeat Race & contentHint', () => {
  const origTrackGen = (globalThis as Record<string, unknown>).MediaStreamTrackGenerator;
  const origVideoFrame = (globalThis as Record<string, unknown>).VideoFrame;
  const origMediaStream = (globalThis as Record<string, unknown>).MediaStream;
  const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = origTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = origVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = origMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    vi.restoreAllMocks();
  });

  function makeNv12Packet(seq: number, w: number, h: number, marker: number): ArrayBuffer {
    const payloadLen = (w * h * 3) >>> 1;
    const ab = new ArrayBuffer(16 + payloadLen);
    const dv = new DataView(ab);
    dv.setUint32(0, FRAME_MAGIC_NV12, true);
    dv.setUint32(4, seq, true);
    dv.setUint32(8, w, true);
    dv.setUint32(12, h, true);
    new Uint8Array(ab, 16).fill(marker);
    return ab;
  }

  it('garante timestamps estritamente crescentes sob performance.now() coarsened, preserva contentHint=detail e drena frame chegado durante heartbeat WS', async () => {
    vi.useFakeTimers();
    let mockNow = 1000.0;
    vi.spyOn(performance, 'now').mockImplementation(() => mockNow);

    const writtenTimestamps: number[] = [];
    const writtenMarkers: number[] = [];
    let openFrames = 0;
    let closedFrames = 0;
    let holdNextWrite = false;
    let releaseHeldWrite: (() => void) | null = null;

    class MonotonicVideoFrame {
      readonly timestamp: number;
      readonly marker: number;
      closed = false;
      constructor(data: Uint8Array, init: { timestamp: number }) {
        this.timestamp = init.timestamp;
        this.marker = data[0] ?? 0;
        openFrames += 1;
      }
      close(): void {
        if (!this.closed) {
          this.closed = true;
          closedFrames += 1;
        }
      }
    }

    class RaceTrackGen {
      kind = 'video';
      readyState: MediaStreamTrackState = 'live';
      contentHint = '';
      writable = {
        getWriter: () => ({
          write: vi.fn(async (vf: MonotonicVideoFrame) => {
            writtenTimestamps.push(vf.timestamp);
            writtenMarkers.push(vf.marker);
            if (holdNextWrite) {
              holdNextWrite = false;
              await new Promise<void>((r) => {
                releaseHeldWrite = r;
              });
            }
          }),
          close: vi.fn(async () => {}),
        }),
      };
      stop(): void {
        this.readyState = 'ended';
      }
    }

    const wsInstances: Array<{
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    class MockWS {
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn();
      constructor(_url: string) {
        wsInstances.push(this);
      }
    }

    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = RaceTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = MonotonicVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = MockWS;

    const fakeBridge = {
      platform: 'desktop',
      startNativeScreenCapture: vi.fn(async () => ({
        width: 16,
        height: 16,
        fps: 60,
        backend: 'dxgi',
        hasAudio: false,
        audioSampleRate: 48000,
        audioChannels: 2,
        streamUrl: 'ws://127.0.0.1:42999/?token=race-test',
        pixelFormat: 'nv12' as const,
      })),
      readNativeScreenFrame: vi.fn(async () => makeNv12Packet(1, 16, 16, 11)),
      stopNativeScreenCapture: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    let pump: { stop(): void } | null = null;
    const res = await buildNativeScreenMediaStream({
      bridge: fakeBridge,
      preset: { width: 2560, height: 1440, frameRate: 60 },
      screenIndex: 0,
      windowHwnd: null,
      includeAudio: false,
      contentHint: 'detail',
      onBeforeStart: () => {},
      onSetPump: (p) => {
        pump = p;
      },
      onCaptureEnded: () => {},
    });

    expect(res.stream.getVideoTracks()[0]?.contentHint).toBe('detail');
    const ws = wsInstances[0]!;
    ws.onopen?.();

    const flushMicrotasks = async (n = 8): Promise<void> => {
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    };

    // Send 2 frames with identical coarsened performance.now() === 1000.0
    ws.onmessage?.({ data: makeNv12Packet(1, 16, 16, 11) } as MessageEvent);
    await flushMicrotasks();
    ws.onmessage?.({ data: makeNv12Packet(2, 16, 16, 22) } as MessageEvent);
    await flushMicrotasks();

    expect(writtenTimestamps).toHaveLength(2);
    expect(writtenTimestamps[1]!).toBeGreaterThan(writtenTimestamps[0]!);
    expect(writtenMarkers).toEqual([11, 22]);

    // Trigger BUG-007 heartbeat race: advance 260ms, hold heartbeat write, push fresh seq=3 (marker=33)
    mockNow += 260;
    holdNextWrite = true;
    await vi.advanceTimersByTimeAsync(250);
    // Heartbeat write MUST now be in-flight (marker=22) before seq=3 arrives!
    expect(writtenMarkers).toEqual([11, 22, 22]);
    expect(releaseHeldWrite).not.toBeNull();
    ws.onmessage?.({ data: makeNv12Packet(3, 16, 16, 33) } as MessageEvent);
    releaseHeldWrite!();
    await flushMicrotasks();

    // Fresh frame 33 MUST have been flushed immediately after heartbeat completed (no 250ms drop!)
    expect(writtenMarkers).toEqual([11, 22, 22, 33]);
    for (let i = 1; i < writtenTimestamps.length; i += 1) {
      expect(writtenTimestamps[i]!).toBeGreaterThan(writtenTimestamps[i - 1]!);
    }

    pump!.stop();
    expect(closedFrames).toBe(openFrames);
  });
});

describe('v2.0.20 BUG-005: Precisão Matemática das Métricas Delta (Zero Mascaramento/Clamping)', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  afterEach(() => {
    MockPC.instances = [];
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    vi.restoreAllMocks();
  });

  it('calcula packetLossPct estritamente por delta, todos os 11 campos de pipeline sem clamping e inferHwAccelerated', async () => {
    // Direct unit checks on delta math helpers
    const cache = new Map();
    expect(computeDeltaPacketLossPct(cache, 'pl', 900, 100)).toBe(10);
    // Interval 2: +1000 received, +0 lost -> MUST be 0% (NOT 5% cumulative!)
    expect(computeDeltaPacketLossPct(cache, 'pl', 1900, 100)).toBe(0);
    // Interval 3: +950 received, +50 lost -> MUST be 5%
    expect(computeDeltaPacketLossPct(cache, 'pl', 2850, 150)).toBe(5);

    expect(computeDeltaRatioMs(cache, 'enc', 1.0, 100, false)).toBeNull(); // seed returns null
    expect(computeDeltaRatioMs(cache, 'enc', 1.48, 160, false)).toBe(8); // 0.48s / 60 = 8.0ms

    expect(computeDeltaCount(cache, 'drop', 5)).toBe(0);
    expect(computeDeltaCount(cache, 'drop', 8)).toBe(3);

    expect(inferHwAccelerated(true, 'libvpx')).toBe(true);
    expect(inferHwAccelerated(false, 'MediaFoundationVideoEncodeAccelerator')).toBe(false);
    expect(inferHwAccelerated(undefined, 'ExternalEncoder (AMF H264)')).toBe(true);
    expect(inferHwAccelerated(undefined, 'MediaCodecVideoDecoder')).toBe(true);
    expect(inferHwAccelerated(undefined, 'libvpx')).toBe(false);
    expect(inferHwAccelerated(undefined, 'OpenH264')).toBe(false);
    expect(inferHwAccelerated(undefined, 'UnknownVendor')).toBeNull();

    // End-to-end RTCMesh getDiagnostics() & getLiveStreamStats() with realistic high-latency (450ms -> ZERO clamping!)
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMediaStream;

    const mesh = new RTCMesh({
      localPeerId: 'peer-desktop-z',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-desktop-z', { screenSharing: true }),
    });

    try {
      const entry = mesh.ensurePeer('peer-mobile-a', makeProfile('peer-mobile-a', { screenSharing: true }));
      const pc = entry.pc as unknown as MockPC;
      const scrTrack = new FakeTrack('video', 'local-scr-1', { width: 1920, height: 1080, frameRate: 60 });
      mesh.setLocalScreenStream(new FakeMediaStream([scrTrack], 'st-local-scr') as unknown as MediaStream, 'fhd');

      const rxTrack = new FakeTrack('video', 'rx-scr-1', { width: 1280, height: 720, frameRate: 60 });
      entry.remoteScreenStream = new FakeMediaStream([rxTrack], 'st-rx-scr') as unknown as MediaStream;
      const rxStats = new Map<string, Record<string, unknown>>();
      pc.transceivers.push({
        mid: '9',
        sender: new MockSender(null),
        receiver: {
          track: rxTrack,
          playoutDelayHint: 0,
          jitterBufferTarget: 0,
          statsMap: rxStats,
          getStats: vi.fn(async () => rxStats),
        },
        direction: 'recvonly',
        currentDirection: 'recvonly',
        setCodecPreferences: vi.fn(),
      });

      const outSender = entry.senders.screenVideo as unknown as MockSender;

      // Snapshot 1 (seed): 100 lost / 900 recv (10% loss), high RTT 400ms (1-way 200ms) -> ZERO clamping!
      pc.statsMap = new Map<string, Record<string, unknown>>([
        ['c-loc', { id: 'c-loc', type: 'local-candidate', candidateType: 'host' }],
        ['c-rem', { id: 'c-rem', type: 'remote-candidate', candidateType: 'srflx' }],
        [
          'cp-1',
          {
            id: 'cp-1',
            type: 'candidate-pair',
            nominated: true,
            state: 'succeeded',
            currentRoundTripTime: 0.4,
            localCandidateId: 'c-loc',
            remoteCandidateId: 'c-rem',
          },
        ],
        ['cod-h264', { id: 'cod-h264', type: 'codec', mimeType: 'video/H264' }],
        [
          'in-v-1',
          {
            id: 'in-v-1',
            type: 'inbound-rtp',
            kind: 'video',
            codecId: 'cod-h264',
            timestamp: 1000,
            bytesReceived: 100_000,
            packetsReceived: 900,
            packetsLost: 100,
            framesDecoded: 60,
            totalDecodeTime: 0.3,
            jitterBufferDelay: 1.2,
            jitterBufferEmittedCount: 60,
            framesDropped: 2,
            jitter: 0.012,
            decoderImplementation: 'MediaCodec',
            powerEfficientDecoder: true,
          },
        ],
        [
          'out-v-1',
          {
            id: 'out-v-1',
            type: 'outbound-rtp',
            kind: 'video',
            codecId: 'cod-h264',
            timestamp: 1000,
            bytesSent: 500_000,
            framesEncoded: 60,
            totalEncodeTime: 0.24,
            packetsSent: 1000,
            totalPacketSendDelay: 2.0,
            encoderImplementation: 'MediaFoundation (AMF)',
            powerEfficientEncoder: true,
            qualityLimitationReason: 'none',
          },
        ],
      ]);

      const [diag1] = await mesh.getDiagnostics();
      expect(diag1?.rttMs).toBe(400); // Zero clamping!
      expect(diag1?.oneWayNetworkMs).toBe(200);
      expect(diag1?.packetLossPct).toBe(10);
      // returnOnSeed = false in collectPeerDiagnostic -> first snapshot must NOT leak historical avg
      expect(diag1?.videoPlayoutDelayMs).toBeNull();
      expect(diag1?.encodeDelayMs).toBeNull();
      expect(diag1?.decodeDelayMs).toBeNull();
      expect(diag1?.hwAccelerated).toBe(true);
      expect(diag1?.encoderImpl).toBe('MediaFoundation (AMF)');
      expect(diag1?.decoderImpl).toBe('MediaCodec');

      // Snapshot 2 (1s later): +1000 recv, +0 lost -> delta loss MUST be 0%!
      // encode delta = 0.36s / 60 = 6.0ms; packetSend = 0.2s / 100 = 2.0ms; decode = 0.24s / 60 = 4.0ms; JB = 0.9s / 60 = 15.0ms
      pc.statsMap.set('in-v-1', {
        id: 'in-v-1',
        type: 'inbound-rtp',
        kind: 'video',
        codecId: 'cod-h264',
        timestamp: 2000,
        bytesReceived: 900_000,
        packetsReceived: 1900,
        packetsLost: 100,
        framesDecoded: 120,
        totalDecodeTime: 0.54,
        jitterBufferDelay: 2.1,
        jitterBufferEmittedCount: 120,
        framesDropped: 5,
        jitter: 0.004,
        decoderImplementation: 'MediaCodec',
        powerEfficientDecoder: true,
      });
      pc.statsMap.set('out-v-1', {
        id: 'out-v-1',
        type: 'outbound-rtp',
        kind: 'video',
        codecId: 'cod-h264',
        timestamp: 2000,
        bytesSent: 1_500_000,
        framesEncoded: 120,
        totalEncodeTime: 0.6,
        packetsSent: 1100,
        totalPacketSendDelay: 2.2,
        encoderImplementation: 'MediaFoundation (AMF)',
        powerEfficientEncoder: true,
        qualityLimitationReason: 'bandwidth',
      });

      const [diag2] = await mesh.getDiagnostics();
      expect(diag2?.packetLossPct).toBe(0);
      expect(diag2?.encodeDelayMs).toBe(6);
      expect(diag2?.packetSendDelayMs).toBe(2);
      expect(diag2?.videoPlayoutDelayMs).toBe(15);
      expect(diag2?.jitterBufferDelayMs).toBe(15);
      expect(diag2?.decodeDelayMs).toBe(4);
      expect(diag2?.oneWayNetworkMs).toBe(200);
      // Inbound E2E = 200 + 15 + 4 = 219.0ms; Outbound E2E = 6 + 2 + 200 = 208.0ms -> max = 219.0ms (ZERO clamping!)
      expect(diag2?.estimatedE2eMs).toBe(219);
      expect(diag2?.framesDropped).toBe(3);
      expect(diag2?.qualityLimitationReason).toBe('bandwidth');

      // Also verify collectLocalScreenLiveStats (outbound) & collectRemoteScreenLiveStats (inbound)
      outSender.statsMap = new Map<string, Record<string, unknown>>([
        ['cod-h264', { id: 'cod-h264', type: 'codec', mimeType: 'video/H264' }],
        [
          'ov-1',
          {
            id: 'ov-1',
            type: 'outbound-rtp',
            kind: 'video',
            codecId: 'cod-h264',
            timestamp: 1000,
            bytesSent: 100_000,
            framesEncoded: 60,
            totalEncodeTime: 0.18,
            packetsSent: 500,
            totalPacketSendDelay: 0.5,
            encoderImplementation: 'ExternalEncoder (AMF)',
            powerEfficientEncoder: true,
            qualityLimitationReason: 'none',
          },
        ],
        [
          'ri-1',
          {
            id: 'ri-1',
            type: 'remote-inbound-rtp',
            kind: 'video',
            fractionLost: 0.025,
            jitter: 0.005,
            roundTripTime: 0.03,
          },
        ],
      ]);
      await mesh.getLiveStreamStats('local');
      outSender.statsMap.set('ov-1', {
        id: 'ov-1',
        type: 'outbound-rtp',
        kind: 'video',
        codecId: 'cod-h264',
        timestamp: 2000,
        bytesSent: 1_225_000,
        framesEncoded: 120,
        totalEncodeTime: 0.42,
        packetsSent: 700,
        totalPacketSendDelay: 1.1,
        encoderImplementation: 'ExternalEncoder (AMF)',
        powerEfficientEncoder: true,
        qualityLimitationReason: 'none',
      });
      const localLive = await mesh.getLiveStreamStats('local');
      expect(localLive?.encodeDelayMs).toBe(4); // (0.42 - 0.18) / 60 = 4.0ms
      expect(localLive?.packetSendDelayMs).toBe(3); // (1.1 - 0.5) / 200 = 3.0ms
      expect(localLive?.oneWayNetworkMs).toBe(200);
      expect(localLive?.estimatedE2eMs).toBe(207); // 4 + 3 + 200
      expect(localLive?.packetLossPct).toBe(2.5);
      expect(localLive?.hwAccelerated).toBe(true);
    } finally {
      mesh.destroy();
    }
  });
});

describe('v2.0.20 BUG-006 & Contratos Invariantes (1440p QHD, 30/60 FPS, Web 720p-only, CSS Modular, Rust Zero-Copy)', () => {
  it('preserva getVideoBitrateParamsForKbps (5200/9500/13000/18500), renderScreenPresetsHtml com fpsOverride e isolamento Web vs Desktop', () => {
    expect(getVideoBitrateParamsForKbps(5200)).toEqual({
      'x-google-start-bitrate': '3000',
      'x-google-min-bitrate': '600',
      'x-google-max-bitrate': '5200',
    });
    expect(getVideoBitrateParamsForKbps(9500)).toEqual({
      'x-google-start-bitrate': '4500',
      'x-google-min-bitrate': '1200',
      'x-google-max-bitrate': '9500',
    });
    expect(getVideoBitrateParamsForKbps(13_000)).toEqual({
      'x-google-start-bitrate': '6500',
      'x-google-min-bitrate': '1800',
      'x-google-max-bitrate': '13000',
    });
    expect(getVideoBitrateParamsForKbps(13_500)).toEqual({
      'x-google-start-bitrate': '6500',
      'x-google-min-bitrate': '1800',
      'x-google-max-bitrate': '13500',
    });
    expect(getVideoBitrateParamsForKbps(18_500)).toEqual({
      'x-google-start-bitrate': '8000',
      'x-google-min-bitrate': '2500',
      'x-google-max-bitrate': '18500',
    });

    // Web stays strictly 1 card 720p60 even if fpsOverride is passed
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);
    const webHtml = renderScreenPresetsHtml('fast', SCREEN_PRESETS, { fpsOverride: 30 });
    expect(webHtml).toContain('60fps');
    expect(webHtml).not.toContain('30fps');
    expect(webHtml).not.toContain('1440p');

    // Desktop renders 4 cards and reflects 30fps override cleanly
    expect(Object.keys(DESKTOP_SCREEN_PRESETS)).toEqual(['fast', 'fhd', 'qhd', 'uhd']);
    const desk30Html = renderScreenPresetsHtml('qhd', DESKTOP_SCREEN_PRESETS, { fpsOverride: 30 });
    expect(desk30Html).toContain('data-preset="qhd"');
    expect(desk30Html).toContain('1440p');
    expect(desk30Html).toContain('13 Mbps');
    expect(desk30Html).toContain('30fps');
    expect(desk30Html).not.toContain('60fps');
  });

  it('valida invariantes estruturais: styles.css intocado, template.ts sem 1080p/1440p/4K, CSS modular GPU-safe, SW v2.0.20 e Rust zero last_clean_frame', () => {
    const stylesLegacy = readFileSync(resolve(ROOT, 'packages/ui/src/styles.css'), 'utf8');
    const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');
    const layoutCss = readFileSync(resolve(ROOT, 'packages/ui/src/styles/layout-typography.css'), 'utf8');
    const motionCss = readFileSync(resolve(ROOT, 'packages/ui/src/styles/motion-responsive.css'), 'utf8');
    const glassCss = readFileSync(resolve(ROOT, 'packages/ui/src/styles/tokens-glass.css'), 'utf8');
    const creditsMotion = readFileSync(resolve(ROOT, 'packages/ui/src/controllers/credits-motion.ts'), 'utf8');
    const screenCaptureRs = readFileSync(
      resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
      'utf8'
    );

    // 1. Legacy styles.css strictly untouched
    expect(stylesLegacy).not.toContain('screen-desktop-tuning');
    expect(stylesLegacy).not.toContain('body.stream-active');

    // 2. template.ts zero 1080p/1440p/4K strings & desktop tuning hidden inside #screen-source-block
    expect(tpl).not.toMatch(/1080p|1440p|4K/);
    expect(tpl).toMatch(/id="screen-source-block"[^>]*class="[^"]*\bhidden\b/);
    expect(tpl).toMatch(
      /id="screen-desktop-tuning"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/
    );

    // 3. Modular CSS rules + credits-motion pause
    expect(layoutCss).toContain('.preset-grid[data-preset-count="4"]');
    expect(layoutCss).toContain('.screen-desktop-tuning');
    expect(motionCss).toContain('body.stream-active .live-dot');
    expect(glassCss).toContain('body.theater-active .theater-streamer');
    expect(creditsMotion).toContain("doc.body?.classList.contains('theater-active')");

    // 4. Service Worker bumped to v2.0.20
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");

    // 5. Rust hot path zero full-frame last_clean_frame allocation + CursorUndoPatch + 800us VSync tolerance
    expect(screenCaptureRs).not.toMatch(/last_clean_frame\.extend_from_slice/);
    expect(screenCaptureRs).toContain('pub struct CursorUndoPatch');
    expect(screenCaptureRs).toContain('recycled_video_packets');
    expect(screenCaptureRs).toContain('const VSYNC_PHASE_TOLERANCE: Duration = Duration::from_micros(800)');
  });
});
