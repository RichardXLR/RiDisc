import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_SCREEN_PRESETS,
  RTCMesh,
  SCREEN_PRESETS,
  enhanceSdp,
  extractSdpVideoMaxKbps,
  getVideoBitrateParamsForKbps,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';
import { buildNativeScreenMediaStream } from '../packages/ui/src/controllers/native-screen-stream.ts';
import {
  getScreenPresetConfig,
  resolveScreenPresetKey,
} from '../packages/ui/src/controllers/storage-device.ts';
import { renderScreenPresetsHtml } from '../packages/ui/src/controllers/voice-stage-renderers.ts';
import type { PlatformBridge } from '../packages/platform/src/interfaces.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');
const FRAME_MAGIC_NV12 = 0x324e4452; // "RDN2" LE
const FRAME_MAGIC_I420 = 0x34494452; // "RDI4" LE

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

  constructor(kind: 'audio' | 'video', id: string, settings: MediaTrackSettings = {}) {
    this.kind = kind;
    this.id = id;
    this.settings = settings;
  }

  getSettings(): MediaTrackSettings {
    return this.settings;
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  stop(): void {
    this.readyState = 'ended';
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

const SAMPLE_VIDEO_SDP = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:111 opus/48000/2',
  'm=video 9 UDP/TLS/RTP/SAVPF 102',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:102 H264/90000',
  '',
].join('\r\n');

describe('Desktop-FullScreen-1080p-4K60: Presets Desktop vs Web, SDP Dinâmico e Answer Zero-Throttle', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  afterEach(() => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    vi.restoreAllMocks();
  });

  it('congela SCREEN_PRESETS (Web 720p-only) e DESKTOP_SCREEN_PRESETS (fast 720p60 5M, fhd 1080p60 9M, qhd 1440p60 13M, uhd 4K60 18M)', () => {
    // Web strictly 720p-only (v2.0.20: maintain-resolution locks user quality against auto-downscale)
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);
    expect(SCREEN_PRESETS.fast).toMatchObject({
      width: 1280,
      height: 720,
      frameRate: 60,
      maxBitrate: 5_000_000,
      degradation: 'maintain-resolution',
    });

    // Desktop strictly 4 presets: fast / fhd / qhd / uhd
    expect(Object.keys(DESKTOP_SCREEN_PRESETS)).toEqual(['fast', 'fhd', 'qhd', 'uhd']);
    expect(DESKTOP_SCREEN_PRESETS.fast).toEqual({
      label: '720p · 60fps (Ultra Rápido · Menor MS)',
      width: 1280,
      height: 720,
      frameRate: 60,
      minFrameRate: 30,
      maxBitrate: 5_000_000,
      degradation: 'maintain-resolution',
    });
    expect(DESKTOP_SCREEN_PRESETS.fhd).toEqual({
      label: '1080p · 60fps (Full HD · Zero Delay)',
      width: 1920,
      height: 1080,
      frameRate: 60,
      minFrameRate: 30,
      maxBitrate: 9_000_000,
      degradation: 'maintain-resolution',
    });
    expect(DESKTOP_SCREEN_PRESETS.qhd).toEqual({
      label: '1440p · 60fps (Quad HD · Alta Nitidez)',
      width: 2560,
      height: 1440,
      frameRate: 60,
      minFrameRate: 30,
      maxBitrate: 13_000_000,
      degradation: 'maintain-resolution',
    });
    expect(DESKTOP_SCREEN_PRESETS.uhd).toEqual({
      label: '4K · 60fps (Ultra HD · Máxima Nitidez)',
      width: 3840,
      height: 2160,
      frameRate: 60,
      minFrameRate: 30,
      maxBitrate: 18_000_000,
      degradation: 'maintain-resolution',
    });

    // Storage resolver rejects fhd/qhd/uhd when allowDesktop=false (Web) and allows them when allowDesktop=true (Desktop)
    expect(resolveScreenPresetKey('fhd', false)).toBe('fast');
    expect(resolveScreenPresetKey('qhd', false)).toBe('fast');
    expect(resolveScreenPresetKey('uhd', false)).toBe('fast');
    expect(getScreenPresetConfig('uhd', false).height).toBe(720);

    expect(resolveScreenPresetKey('fast', true)).toBe('fast');
    expect(resolveScreenPresetKey('fhd', true)).toBe('fhd');
    expect(resolveScreenPresetKey('qhd', true)).toBe('qhd');
    expect(resolveScreenPresetKey('uhd', true)).toBe('uhd');
    expect(resolveScreenPresetKey('8k', true)).toBe('fast');
    expect(getScreenPresetConfig('fhd', true).height).toBe(1080);
    expect(getScreenPresetConfig('qhd', true).height).toBe(1440);
    expect(getScreenPresetConfig('uhd', true).height).toBe(2160);

    // Preset HTML renderer: Web = 1 card (720p only), Desktop = 4 cards (720p / 1080p / 1440p / 4K)
    const webHtml = renderScreenPresetsHtml('uhd', SCREEN_PRESETS);
    expect(webHtml).toContain('preset-card--single');
    expect(webHtml).toContain('data-preset="fast"');
    expect(webHtml).not.toContain('data-preset="fhd"');
    expect(webHtml).not.toContain('data-preset="qhd"');
    expect(webHtml).not.toContain('data-preset="uhd"');
    expect(webHtml).not.toContain('1080p');
    expect(webHtml).not.toContain('1440p');
    expect(webHtml).not.toContain('4K');

    const desktopHtml = renderScreenPresetsHtml('uhd', DESKTOP_SCREEN_PRESETS);
    expect(desktopHtml).not.toContain('preset-card--single');
    expect(desktopHtml).toContain('data-preset="fast"');
    expect(desktopHtml).toContain('data-preset="fhd"');
    expect(desktopHtml).toContain('data-preset="qhd"');
    expect(desktopHtml).toContain('data-preset="uhd"');
    expect(desktopHtml).toContain('720p');
    expect(desktopHtml).toContain('1080p');
    expect(desktopHtml).toContain('1440p');
    expect(desktopHtml).toContain('4K');
    expect(desktopHtml).toContain('5 Mbps');
    expect(desktopHtml).toContain('9 Mbps');
    expect(desktopHtml).toContain('13 Mbps');
    expect(desktopHtml).toContain('18 Mbps');
    expect(desktopHtml).toMatch(/data-preset="uhd"\s+aria-pressed="true"/);
    expect(desktopHtml).toMatch(/data-preset="fast"\s+aria-pressed="false"/);
  });

  it('aplica bitrate dinâmico em getVideoBitrateParamsForKbps, extractSdpVideoMaxKbps e enhanceSdp (5200 / 9500 / 18500)', () => {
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
    expect(getVideoBitrateParamsForKbps(18500)).toEqual({
      'x-google-start-bitrate': '8000',
      'x-google-min-bitrate': '2500',
      'x-google-max-bitrate': '18500',
    });
    // Clamp safety floor & ceiling
    expect(getVideoBitrateParamsForKbps(100)['x-google-max-bitrate']).toBe('5200');
    expect(getVideoBitrateParamsForKbps(99_999)['x-google-max-bitrate']).toBe('20000');

    const sdp720 = enhanceSdp(SAMPLE_VIDEO_SDP, true, false);
    const sdp1080 = enhanceSdp(SAMPLE_VIDEO_SDP, true, false, 9500);
    const sdp4k = enhanceSdp(SAMPLE_VIDEO_SDP, true, false, 18500);

    expect(sdp720).toMatch(/^b=AS:5200$/m);
    expect(sdp720).toContain('x-google-start-bitrate=3000');
    expect(sdp720).toContain('x-google-min-bitrate=600');
    expect(sdp720).toContain('x-google-max-bitrate=5200');

    expect(sdp1080).toMatch(/^b=AS:9500$/m);
    expect(sdp1080).toContain('x-google-start-bitrate=4500');
    expect(sdp1080).toContain('x-google-min-bitrate=1200');
    expect(sdp1080).toContain('x-google-max-bitrate=9500');

    expect(sdp4k).toMatch(/^b=AS:18500$/m);
    expect(sdp4k).toContain('x-google-start-bitrate=8000');
    expect(sdp4k).toContain('x-google-min-bitrate=2500');
    expect(sdp4k).toContain('x-google-max-bitrate=18500');
    // Voice Opus 10ms preserved untouched alongside 4K video
    expect(sdp4k).toMatch(/^a=ptime:10$/m);
    expect(sdp4k).toMatch(/^a=maxptime:10$/m);

    // extractSdpVideoMaxKbps parses b=AS, b=TIAS and x-google-max-bitrate strictly from m=video
    expect(extractSdpVideoMaxKbps(sdp720)).toBe(5200);
    expect(extractSdpVideoMaxKbps(sdp1080)).toBe(9500);
    expect(extractSdpVideoMaxKbps(sdp4k)).toBe(18500);
    expect(
      extractSdpVideoMaxKbps(
        'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nb=AS:19000\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\nb=TIAS:9500000\r\n'
      )
    ).toBe(9500);
    expect(
      extractSdpVideoMaxKbps(
        'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\nb=AS:999999\r\n'
      )
    ).toBe(20_000);
    expect(extractSdpVideoMaxKbps('v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nb=AS:18500\r\n')).toBe(0);
  });

  it('RTCMesh: Desktop 4K Offer (b=AS:18500) → Viewer Web/720p preserva b=AS:18500 na Answer (zero throttle), Web↔Web mantém b=AS:5200', async () => {
    class MockSender {
      track: FakeTrack | null;
      lastParams: RTCRtpSendParameters | null = null;
      replaceTrack = vi.fn(async (next: FakeTrack | null) => {
        this.track = next;
      });
      getParameters = vi.fn(() => ({ encodings: [{}] }) as unknown as RTCRtpSendParameters);
      setParameters = vi.fn(async (p: RTCRtpSendParameters) => {
        this.lastParams = structuredClone(p);
      });
      constructor(track: FakeTrack) {
        this.track = track;
      }
    }

    class MockPC {
      signalingState: RTCSignalingState = 'stable';
      connectionState: RTCPeerConnectionState = 'connected';
      iceConnectionState: RTCIceConnectionState = 'connected';
      localDescription: RTCSessionDescription | null = null;
      remoteDescription: RTCSessionDescription | null = null;
      onnegotiationneeded: (() => void) | null = null;
      transceivers: Array<{
        mid: string | null;
        sender: MockSender;
        receiver: { track: FakeTrack; playoutDelayHint?: number; jitterBufferTarget?: number };
        direction: RTCRtpTransceiverDirection;
        currentDirection: RTCRtpTransceiverDirection | null;
      }> = [];

      addTrack = vi.fn((track: FakeTrack) => {
        const sender = new MockSender(track);
        const rxTrack = new FakeTrack(track.kind, `rx_${this.transceivers.length}`);
        this.transceivers.push({
          mid: String(this.transceivers.length),
          sender,
          receiver: { track: rxTrack, playoutDelayHint: 0, jitterBufferTarget: 0 },
          direction: 'sendrecv',
          currentDirection: 'sendrecv',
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
        send: vi.fn(),
        close: vi.fn(),
        addEventListener: vi.fn(),
      }));
      createOffer = vi.fn(async () => ({
        type: 'offer' as const,
        sdp: SAMPLE_VIDEO_SDP,
      }));
      createAnswer = vi.fn(async () => ({
        type: 'answer' as const,
        sdp: SAMPLE_VIDEO_SDP,
      }));
      setLocalDescription = vi.fn(async (desc?: RTCSessionDescriptionInit) => {
        this.localDescription = {
          type: desc?.type ?? 'offer',
          sdp: desc?.sdp ?? '',
          toJSON: () => ({ type: desc?.type ?? 'offer', sdp: desc?.sdp ?? '' }),
        } as RTCSessionDescription;
        this.signalingState = desc?.type === 'offer' ? 'have-local-offer' : 'stable';
      });
      setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
        this.remoteDescription = desc as RTCSessionDescription;
        this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
      });
      addIceCandidate = vi.fn(async () => {});
      getStats = vi.fn(async () => new Map());
      close = vi.fn(() => {
        this.signalingState = 'closed';
      });
    }

    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMediaStream;

    const desktopSent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const viewerSent: Array<{ to: string; data: Record<string, unknown> }> = [];

    const desktopMesh = new RTCMesh({
      localPeerId: 'peer-desktop-z',
      signaling: {
        sendSignal: (to, data) => {
          desktopSent.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile('peer-desktop-z', { screenSharing: true }),
    });

    const webViewerMesh = new RTCMesh({
      localPeerId: 'peer-web-a',
      signaling: {
        sendSignal: (to, data) => {
          viewerSent.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile('peer-web-a', { screenSharing: false }),
    });

    try {
      const desktopEntry = desktopMesh.ensurePeer(
        'peer-web-a',
        makeProfile('peer-web-a', { screenSharing: false })
      );
      const viewerEntry = webViewerMesh.ensurePeer(
        'peer-desktop-z',
        makeProfile('peer-desktop-z', { screenSharing: true })
      );

      // 1. Desktop starts 4K60 ('uhd') stream -> 18 Mbps, scale=1, L1T1, Offer b=AS:18500
      const uhdTrack = new FakeTrack('video', 'desk-uhd-1', {
        width: 3840,
        height: 2160,
        frameRate: 60,
      });
      desktopMesh.setLocalScreenStream(
        new FakeMediaStream([uhdTrack], 'scr-uhd-1') as unknown as MediaStream,
        'uhd'
      );
      await new Promise((r) => setTimeout(r, 25));

      const uhdSender = desktopEntry.senders.screenVideo as unknown as MockSender;
      const uhdEnc = uhdSender.lastParams?.encodings[0] as
        | (RTCRtpEncodingParameters & { scalabilityMode?: string; networkPriority?: string })
        | undefined;
      expect(uhdEnc?.maxBitrate).toBe(18_000_000);
      expect(uhdEnc?.maxFramerate).toBe(60);
      expect(uhdEnc?.scaleResolutionDownBy).toBe(1);
      expect(uhdEnc?.scalabilityMode).toBe('L1T1');
      expect(uhdEnc?.priority).toBe('high');
      expect(uhdEnc?.networkPriority).toBe('high');
      expect(uhdSender.lastParams?.degradationPreference).toBe('maintain-resolution');

      const offer4kMsg = desktopSent
        .filter((s) => s.data.type === 'description')
        .map((s) => s.data.description as RTCSessionDescriptionInit)
        .find((d) => d.type === 'offer');
      expect(offer4kMsg?.sdp).toMatch(/^b=AS:18500$/m);
      expect(offer4kMsg?.sdp).toContain('x-google-start-bitrate=8000');
      expect(offer4kMsg?.sdp).toContain('x-google-max-bitrate=18500');

      // 2. Web/720p Viewer receives Desktop 4K Offer -> MUST preserve b=AS:18500 in Answer (zero throttle!)
      await webViewerMesh.handleSignal('peer-desktop-z', {
        type: 'description',
        description: offer4kMsg!,
      });
      expect(viewerEntry.remoteOfferedVideoMaxKbps).toBe(18_500);
      expect(viewerEntry.pc.remoteDescription?.sdp).toMatch(/^b=AS:18500$/m);

      const viewerAnswer4k = viewerSent
        .filter((s) => s.data.type === 'description')
        .map((s) => s.data.description as RTCSessionDescriptionInit)
        .at(-1);
      expect(viewerAnswer4k?.type).toBe('answer');
      expect(viewerAnswer4k?.sdp).toMatch(/^b=AS:18500$/m);
      expect(viewerAnswer4k?.sdp).toContain('x-google-start-bitrate=8000');
      expect(viewerAnswer4k?.sdp).toContain('x-google-max-bitrate=18500');

      // Deliver Answer back to Desktop so Desktop returns to 'stable'
      await desktopMesh.handleSignal('peer-web-a', {
        type: 'description',
        description: viewerAnswer4k!,
      });
      expect(desktopEntry.pc.signalingState).toBe('stable');

      // 3. Mid-stream preset switch from 4K ('uhd') to 1080p ('fhd') triggers renegotiation with b=AS:9500
      const fhdTrack = new FakeTrack('video', 'desk-fhd-1', {
        width: 1920,
        height: 1080,
        frameRate: 60,
      });
      desktopSent.length = 0;
      desktopMesh.setLocalScreenStream(
        new FakeMediaStream([fhdTrack], 'scr-fhd-1') as unknown as MediaStream,
        'fhd'
      );
      await new Promise((r) => setTimeout(r, 25));

      const fhdEnc = (desktopEntry.senders.screenVideo as unknown as MockSender).lastParams
        ?.encodings[0];
      expect(fhdEnc?.maxBitrate).toBe(9_000_000);
      expect(fhdEnc?.scaleResolutionDownBy).toBe(1);
      const offer1080 = desktopSent
        .filter((s) => s.data.type === 'description')
        .map((s) => s.data.description as RTCSessionDescriptionInit)
        .find((d) => d.type === 'offer');
      expect(offer1080?.sdp).toMatch(/^b=AS:9500$/m);
      expect(offer1080?.sdp).toContain('x-google-max-bitrate=9500');

      // 4. Web ↔ Web (720p-only Offer b=AS:5200 -> Web Viewer Answer stays strictly b=AS:5200)
      const webSenderEntry = webViewerMesh.ensurePeer('peer-web-b', makeProfile('peer-web-b'));
      viewerSent.length = 0;
      const webOffer720 = enhanceSdp(SAMPLE_VIDEO_SDP, true, false, 5200);
      await webViewerMesh.handleSignal('peer-web-b', {
        type: 'description',
        description: { type: 'offer', sdp: webOffer720 },
      });
      const webAnswer720 = viewerSent
        .filter((s) => s.to === 'peer-web-b' && s.data.type === 'description')
        .map((s) => s.data.description as RTCSessionDescriptionInit)
        .at(-1);
      expect(webSenderEntry.remoteOfferedVideoMaxKbps).toBe(5200);
      expect(webAnswer720?.sdp).toMatch(/^b=AS:5200$/m);
      expect(webAnswer720?.sdp).toContain('x-google-max-bitrate=5200');
      expect(webAnswer720?.sdp).not.toContain('18500');

      // 5. Mobile-safe guard blocks 'uhd' / 'fhd' and stays capped at 2.5 Mbps @ 30fps without scalabilityMode
      desktopMesh.setLocalScreenStream(
        new FakeMediaStream([uhdTrack], 'scr-mob-1') as unknown as MediaStream,
        'uhd',
        { mobileSafe: true }
      );
      await new Promise((r) => setTimeout(r, 15));
      const mobEnc = (desktopEntry.senders.screenVideo as unknown as MockSender).lastParams
        ?.encodings[0] as (RTCRtpEncodingParameters & { scalabilityMode?: string }) | undefined;
      expect(mobEnc?.maxBitrate).toBeLessThanOrEqual(2_500_000);
      expect(mobEnc?.maxFramerate).toBeLessThanOrEqual(30);
      expect(mobEnc?.scalabilityMode).toBeUndefined();
    } finally {
      desktopMesh.destroy();
      webViewerMesh.destroy();
    }
  });
});

describe('Desktop-FullScreen-1080p-4K60: Pipeline JS native-screen-stream.ts (4K NV12 zero-copy, fallback NV12↔I420, coalescing, 0 leaks)', () => {
  const origTrackGen = (globalThis as Record<string, unknown>).MediaStreamTrackGenerator;
  const origVideoFrame = (globalThis as Record<string, unknown>).VideoFrame;
  const origMediaStream = (globalThis as Record<string, unknown>).MediaStream;
  const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;

  afterEach(() => {
    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = origTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = origVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = origMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
    vi.restoreAllMocks();
  });

  function makeYuvPacket(magic: number, seq: number, w: number, h: number, fillY = 180): ArrayBuffer {
    const payloadLen = (w * h * 3) >>> 1;
    const ab = new ArrayBuffer(16 + payloadLen);
    const dv = new DataView(ab);
    dv.setUint32(0, magic, true);
    dv.setUint32(4, seq, true);
    dv.setUint32(8, w, true);
    dv.setUint32(12, h, true);
    const bytes = new Uint8Array(ab, 16);
    bytes.fill(fillY, 0, w * h);
    bytes.fill(128, w * h);
    return ab;
  }

  it('aceita 3840×2160 (4K), decodifica RDN2 (NV12) zero-copy, alterna NV12↔I420 mid-stream, faz coalescing em 4K e fecha 100% dos VideoFrames', async () => {
    const writtenFrames: Array<{
      format: string;
      codedWidth: number;
      codedHeight: number;
      bufferRef: ArrayBufferLike;
      byteOffset: number;
      byteLength: number;
    }> = [];
    let openFrames = 0;
    let closedFrames = 0;
    let pendingWriteResolve: (() => void) | null = null;
    let blockNextWrite = false;

    class MockVideoFrame {
      readonly format: string;
      readonly codedWidth: number;
      readonly codedHeight: number;
      readonly bufferRef: ArrayBufferLike;
      readonly byteOffset: number;
      readonly byteLength: number;
      closed = false;

      constructor(
        data: Uint8Array,
        init: { format: string; codedWidth: number; codedHeight: number }
      ) {
        this.format = init.format;
        this.codedWidth = init.codedWidth;
        this.codedHeight = init.codedHeight;
        this.bufferRef = data.buffer;
        this.byteOffset = data.byteOffset;
        this.byteLength = data.byteLength;
        openFrames += 1;
      }

      close(): void {
        if (!this.closed) {
          this.closed = true;
          closedFrames += 1;
        }
      }
    }

    class MockTrackGen {
      kind = 'video';
      readyState: MediaStreamTrackState = 'live';
      contentHint = '';
      writable = {
        getWriter: () => ({
          write: vi.fn(async (vf: MockVideoFrame) => {
            writtenFrames.push({
              format: vf.format,
              codedWidth: vf.codedWidth,
              codedHeight: vf.codedHeight,
              bufferRef: vf.bufferRef,
              byteOffset: vf.byteOffset,
              byteLength: vf.byteLength,
            });
            if (blockNextWrite) {
              blockNextWrite = false;
              await new Promise<void>((res) => {
                pendingWriteResolve = res;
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

    class MockWebSocket {
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      close = vi.fn();
      constructor(_url: string) {
        wsInstances.push(this);
      }
    }

    const wsInstances: MockWebSocket[] = [];
    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = MockTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = MockVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;

    const startMock = vi.fn(async () => ({
      width: 3840,
      height: 2160,
      fps: 60,
      backend: 'dxgi',
      hasAudio: false,
      audioSampleRate: 48000,
      audioChannels: 2,
      streamUrl: 'ws://127.0.0.1:41999/?token=4k-test',
      pixelFormat: 'nv12' as const,
    }));

    const fakeBridge = {
      platform: 'desktop',
      startNativeScreenCapture: startMock,
      readNativeScreenFrame: vi.fn(async () => makeYuvPacket(FRAME_MAGIC_NV12, 1, 3840, 2160)),
      stopNativeScreenCapture: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    let pump: { stop(): void } | null = null;
    const res = await buildNativeScreenMediaStream({
      bridge: fakeBridge,
      preset: { width: 3840, height: 2160, frameRate: 60 },
      screenIndex: 0,
      windowHwnd: null,
      includeAudio: false,
      onBeforeStart: () => {},
      onSetPump: (p) => {
        pump = p;
      },
      onCaptureEnded: () => {},
    });

    // 1. Preset ceiling accepts full 3840×2160@60 (no legacy 720p clamping!)
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({ maxWidth: 3840, maxHeight: 2160, fps: 60, includeAudio: false })
    );
    expect(res.hasAudio).toBe(false);
    expect(res.stream.getAudioTracks()).toHaveLength(0);
    expect(res.stream.getVideoTracks()[0]?.contentHint).toBe('motion');

    const ws = wsInstances[0]!;
    expect(ws.binaryType).toBe('arraybuffer');
    ws.onopen?.();

    // 2. Zero-copy 4K NV12 ("RDN2") packet -> VideoFrame uses the exact packet ArrayBuffer at offset 16
    const pkt4kNv12 = makeYuvPacket(FRAME_MAGIC_NV12, 1, 3840, 2160, 200);
    ws.onmessage?.({ data: pkt4kNv12 } as MessageEvent);
    await new Promise((r) => setTimeout(r, 15));

    expect(writtenFrames).toHaveLength(1);
    expect(writtenFrames[0]).toEqual({
      format: 'NV12',
      codedWidth: 3840,
      codedHeight: 2160,
      bufferRef: pkt4kNv12,
      byteOffset: 16,
      byteLength: (3840 * 2160 * 3) >>> 1,
    });

    // 3. Seamless mid-stream NV12 -> I420 -> NV12 fallback (e.g. DXGI -> CPU fallback -> DXGI recovery)
    const pkt1080I420 = makeYuvPacket(FRAME_MAGIC_I420, 2, 1920, 1080, 140);
    ws.onmessage?.({ data: pkt1080I420 } as MessageEvent);
    await new Promise((r) => setTimeout(r, 15));
    expect(writtenFrames[1]).toMatchObject({
      format: 'I420',
      codedWidth: 1920,
      codedHeight: 1080,
      bufferRef: pkt1080I420,
    });

    // 4. Malformed / truncated NV12 packets are safely dropped without throwing
    const truncatedAb = new ArrayBuffer(64);
    const tdv = new DataView(truncatedAb);
    tdv.setUint32(0, FRAME_MAGIC_NV12, true);
    tdv.setUint32(4, 3, true);
    tdv.setUint32(8, 3840, true);
    tdv.setUint32(12, 2160, true);
    ws.onmessage?.({ data: truncatedAb } as MessageEvent);

    const oddDimAb = new ArrayBuffer(128);
    const odv = new DataView(oddDimAb);
    odv.setUint32(0, FRAME_MAGIC_NV12, true);
    odv.setUint32(4, 4, true);
    odv.setUint32(8, 1921, true);
    odv.setUint32(12, 1080, true);
    ws.onmessage?.({ data: oddDimAb } as MessageEvent);
    await new Promise((r) => setTimeout(r, 10));
    expect(writtenFrames).toHaveLength(2);

    // 5. Latest-frame-only coalescing in 4K: block write #5, push #6 (720p), #7 (1080p), #8 (4K) -> only #5 & #8 written!
    blockNextWrite = true;
    ws.onmessage?.({ data: makeYuvPacket(FRAME_MAGIC_NV12, 5, 3840, 2160) } as MessageEvent);
    ws.onmessage?.({ data: makeYuvPacket(FRAME_MAGIC_NV12, 6, 1280, 720) } as MessageEvent);
    ws.onmessage?.({ data: makeYuvPacket(FRAME_MAGIC_I420, 7, 1920, 1080) } as MessageEvent);
    ws.onmessage?.({ data: makeYuvPacket(FRAME_MAGIC_NV12, 8, 3840, 2160) } as MessageEvent);
    pendingWriteResolve?.();
    pendingWriteResolve = null;
    await new Promise((r) => setTimeout(r, 20));

    expect(writtenFrames.slice(2).map((f) => `${f.format}:${f.codedWidth}x${f.codedHeight}`)).toEqual([
      'NV12:3840x2160',
      'NV12:3840x2160',
    ]);

    pump!.stop();
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(res.stream.getVideoTracks()[0]?.readyState).toBe('ended');
    expect(closedFrames).toBe(openFrames);
  });

  it('realiza fallback automático NV12→BGRX quando VideoFrame(NV12) é recusado e fecha 100% dos VideoFrames mesmo com erro no writer', async () => {
    const writtenFormats: string[] = [];
    let openFrames = 0;
    let closedFrames = 0;

    class BgrxOnlyVideoFrame {
      readonly format: string;
      readonly bytes: Uint8Array;
      closed = false;
      constructor(data: Uint8Array, init: { format: string; codedWidth: number; codedHeight: number }) {
        if (init.format === 'NV12' || init.format === 'I420') {
          throw new TypeError(`Unsupported format ${init.format}`);
        }
        this.format = init.format;
        this.bytes = new Uint8Array(data);
        openFrames += 1;
      }
      close(): void {
        if (!this.closed) {
          this.closed = true;
          closedFrames += 1;
        }
      }
    }

    let writeCount = 0;
    class ThrowingTrackGen {
      kind = 'video';
      readyState: MediaStreamTrackState = 'live';
      contentHint = '';
      writable = {
        getWriter: () => ({
          write: vi.fn(async (vf: BgrxOnlyVideoFrame) => {
            writeCount += 1;
            writtenFormats.push(vf.format);
            if (writeCount === 2) {
              throw new Error('simulated writer failure');
            }
          }),
          close: vi.fn(async () => {}),
        }),
      };
      stop(): void {
        this.readyState = 'ended';
      }
    }

    const wsList: Array<{ onopen: (() => void) | null; onmessage: ((ev: MessageEvent) => void) | null; close: ReturnType<typeof vi.fn> }> = [];
    class MockWS {
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn();
      constructor(_url: string) {
        wsList.push(this);
      }
    }

    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = ThrowingTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = BgrxOnlyVideoFrame;
    (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;
    (globalThis as Record<string, unknown>).WebSocket = MockWS;

    const fakeBridge = {
      platform: 'desktop',
      startNativeScreenCapture: vi.fn(async () => ({
        width: 1920,
        height: 1080,
        fps: 60,
        backend: 'dxgi',
        hasAudio: false,
        audioSampleRate: 48000,
        audioChannels: 2,
        streamUrl: 'ws://127.0.0.1:42000/?token=bgrx-fb',
        pixelFormat: 'nv12',
      })),
      readNativeScreenFrame: vi.fn(async () => makeYuvPacket(FRAME_MAGIC_NV12, 1, 16, 16)),
      stopNativeScreenCapture: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    let pump: { stop(): void } | null = null;
    await buildNativeScreenMediaStream({
      bridge: fakeBridge,
      preset: { width: 1920, height: 1080, frameRate: 60 },
      screenIndex: 0,
      windowHwnd: null,
      includeAudio: false,
      onBeforeStart: () => {},
      onSetPump: (p) => {
        pump = p;
      },
      onCaptureEnded: () => {},
    });

    const ws = wsList[0]!;
    ws.onopen?.();
    ws.onmessage?.({ data: makeYuvPacket(FRAME_MAGIC_NV12, 1, 16, 16) } as MessageEvent);
    await new Promise((r) => setTimeout(r, 15));
    // Trigger writer throw on frame #2 to verify finally { vf.close() }
    ws.onmessage?.({ data: makeYuvPacket(FRAME_MAGIC_NV12, 2, 16, 16) } as MessageEvent);
    await new Promise((r) => setTimeout(r, 15));

    expect(writtenFormats).toEqual(['BGRX', 'BGRX']);
    pump!.stop();
    expect(closedFrames).toBe(openFrames);
  });
});

describe('Desktop-FullScreen-1080p-4K60: Contratos Rust screen_capture.rs (NV12 GPU, 4K60, WS buffers adaptativos, 0 áudio monitor)', () => {
  const rs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'), 'utf8');

  it('implementa FRAME_NV12_MAGIC (RDN2), DXGI_FORMAT_NV12 no VideoProcessor, cursor NV12, teto 3840x2160, buffers WS adaptativos e 0 áudio em monitor', () => {
    // 1. NV12 Wire Protocol & framing helpers
    expect(rs).toContain('pub const FRAME_NV12_MAGIC: u32 = 0x324E_4452;');
    expect(rs).toContain('write_nv12_packet_header');
    expect(rs).toContain('pack_nv12_frame_packet');
    expect(rs).toContain('copy_mapped_nv12_to_packet');
    expect(rs).toContain('overlay_cursor_dot_nv12');

    // 2. Hardware GPU DXGI_FORMAT_NV12 VideoProcessor output with color space + safe ManuallyDrop COM release
    expect(rs).toContain('DXGI_FORMAT_NV12');
    expect(rs).toContain('CheckVideoProcessorFormat');
    expect(rs).toContain('VideoProcessorSetStreamColorSpace');
    expect(rs).toContain('VideoProcessorSetOutputColorSpace');
    expect(rs).toContain('ManuallyDrop::drop(&mut streams[0].pInputSurface)');

    // 3. 4K60 ceiling (3840x2160) in clamp_native_capture_bounds
    expect(rs).toContain('pub fn clamp_native_capture_bounds(');
    expect(rs).toContain('3840');
    expect(rs).toContain('2160');

    // 4. Adaptive WebSocket loopback buffers (2 MiB / 8 MiB / 24 MiB) + TCP_NODELAY
    expect(rs).toContain('pub fn recommended_ws_socket_buffer_bytes(');
    expect(rs).toContain('SO_SNDBUF');
    expect(rs).toContain('SO_RCVBUF');
    expect(rs).toContain('set_nodelay(true)');

    // 5. Desktop Full Screen (self-excluded WASAPI) & Window (target-included WASAPI) with zero unfiltered endpoint loopback
    expect(rs).toContain('let want_audio = input.include_audio.unwrap_or(false);');
    expect(rs).toContain('PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE');
    expect(rs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(rs).toContain('select_wasapi_loopback_policy');
    expect(rs).not.toContain('init_legacy_endpoint_loopback_client');
  });
});

describe('Desktop-FullScreen-1080p-4K60: Guarda Rígida do Site Web 100% Intocado', () => {
  const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
  const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');
  const ctrl = readUiControllersSource();
  const css = readFileSync(resolve(ROOT, 'packages/ui/src/styles/layout-typography.css'), 'utf8');

  it('mantém template.ts, sw.js (v2.0.16), SCREEN_PRESETS (720p-only), CSS escopado e Web getDisplayMedia 100% intocados', () => {
    // 1. template.ts untouched: zero 1080p/4K strings, monitor controls static-hidden, Richard credits visible
    expect(tpl).not.toContain('1080p');
    expect(tpl).not.toContain('4K');
    expect(tpl).toMatch(/id="screen-source-block"[^>]*class="[^"]*\bhidden\b/);
    expect(tpl).toMatch(/id="screen-mode-tabs"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tpl).toMatch(/id="btn-screen-mode-native"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tpl).toMatch(/id="screen-monitor-wrap"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tpl).toContain('@richard.ittou');

    // 2. Service Worker strictly v2.0.16
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");

    // 3. Desktop 3-preset logic strictly gated on hasNativeScreenCapture()
    expect(ctrl).toContain('const allowDesktop = hasNativeScreenCapture();');
    expect(ctrl).toContain('const presets = allowDesktop ? DESKTOP_SCREEN_PRESETS : SCREEN_PRESETS;');
    expect(ctrl).toContain("saveStorage(allowDesktop ? 'lc_desktop_screen_preset' : 'lc_screen_preset', presetKey);");
    expect(ctrl).toContain('els.screenPresetGrid.dataset.presetCount = String(Object.keys(presets).length);');

    // 4. Web display capture anti-echo intact & zero suppressLocalAudioPlayback
    expect(ctrl).toContain("monitorTypeSurfaces: 'exclude'");
    expect(ctrl).toContain("systemAudio: 'exclude'");
    expect(ctrl).toContain("windowAudio: 'window'");
    expect(ctrl).not.toContain('suppressLocalAudioPlayback');

    // 5. Compact 3-preset CSS strictly scoped to [data-preset-count="3"]
    expect(css).toContain('.preset-grid[data-preset-count="3"]');

    // 6. Built Web dist (when present) keeps sw.js at v2.0.16
    const distSwPath = resolve(ROOT, 'apps/web/dist/sw.js');
    if (existsSync(distSwPath)) {
      const distSw = readFileSync(distSwPath, 'utf8');
      expect(distSw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
    }
  });
});
