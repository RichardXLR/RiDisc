import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTCMesh, SCREEN_PRESETS } from '../packages/core/src/index.ts';
import type { NativeStreamSignalPayload } from '../packages/core/src/rtc/types.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

class FakeMediaStreamTrack {
  id: string;
  kind: 'video' | 'audio';
  readyState: 'live' | 'ended' = 'live';
  muted = false;
  enabled = true;
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'video' | 'audio', id?: string) {
    this.kind = kind;
    this.id = id ?? `${kind}-${Math.random().toString(36).slice(2, 8)}`;
  }

  addEventListener(type: string, fn: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }

  getSettings(): MediaTrackSettings {
    return this.kind === 'video' ? { width: 1920, height: 1080, frameRate: 60 } : {};
  }

  stop(): void {
    this.readyState = 'ended';
    this.dispatch('ended');
  }
}

class FakeMediaStream {
  id = `ms-${Math.random().toString(36).slice(2, 8)}`;
  private tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }

  getTracks(): FakeMediaStreamTrack[] {
    return [...this.tracks];
  }
  getVideoTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  addTrack(t: FakeMediaStreamTrack): void {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }
  removeTrack(t: FakeMediaStreamTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  static failNextSetRemoteDescription: string | null = null;
  static mockInboundStats: Record<string, unknown>[] = [];

  signalingState: RTCSignalingState = 'stable';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  addedCandidates: RTCIceCandidateInit[] = [];
  receivers: Array<{
    track: FakeMediaStreamTrack;
    playoutDelayHint?: number;
    jitterBufferTarget?: number;
  }> = [];
  closed = false;

  onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  ontrack: ((ev: unknown) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: unknown) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;

  constructor(_cfg?: RTCConfiguration) {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTransceiver(_kind: string): {
    direction: string;
    sender: { track: null; replaceTrack: () => Promise<void>; getParameters: () => { encodings: unknown[] }; setParameters: () => Promise<void> };
    receiver: { track: FakeMediaStreamTrack };
    setCodecPreferences?: () => void;
  } {
    const track = new FakeMediaStreamTrack(_kind === 'audio' ? 'audio' : 'video');
    return {
      direction: 'recvonly',
      sender: {
        track: null,
        replaceTrack: async () => {},
        getParameters: () => ({ encodings: [{}] }),
        setParameters: async () => {},
      },
      receiver: { track },
    };
  }

  createDataChannel(_label: string): Record<string, unknown> {
    return {
      label: _label,
      readyState: 'connecting',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: () => {},
      close: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (FakeRTCPeerConnection.failNextSetRemoteDescription) {
      const msg = FakeRTCPeerConnection.failNextSetRemoteDescription;
      FakeRTCPeerConnection.failNextSetRemoteDescription = null;
      throw new Error(msg);
    }
    this.remoteDescription = desc;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n' };
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc ?? { type: 'answer', sdp: 'v=0\r\n' };
  }

  async addIceCandidate(cand: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(cand);
  }

  getReceivers(): Array<{
    track: FakeMediaStreamTrack;
    playoutDelayHint?: number;
    jitterBufferTarget?: number;
  }> {
    return this.receivers;
  }

  getSenders(): unknown[] {
    return [];
  }

  getTransceivers(): unknown[] {
    return [];
  }

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>();
    FakeRTCPeerConnection.mockInboundStats.forEach((s, idx) => {
      map.set(String(s.id ?? `stat-${idx}`), s);
    });
    return map;
  }

  close(): void {
    this.closed = true;
    this.signalingState = 'closed';
    this.connectionState = 'closed';
  }
}

describe('RiDisc v2.1.0 — Universal Multi-Vendor Native Ultra Low Latency Streaming Engine', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  afterEach(() => {
    FakeRTCPeerConnection.instances = [];
    FakeRTCPeerConnection.failNextSetRemoteDescription = null;
    FakeRTCPeerConnection.mockInboundStats = [];
    if (origPC) globalThis.RTCPeerConnection = origPC;
    else delete (globalThis as Record<string, unknown>).RTCPeerConnection;
    if (origMS) globalThis.MediaStream = origMS;
    else delete (globalThis as Record<string, unknown>).MediaStream;
    vi.restoreAllMocks();
  });

  it('expõe contratos universais Multi-Vendor (AMF / NVENC / QSV / Multi-GPU / MF SW / Fallback) em interfaces.ts e desktop.ts', () => {
    const ifaces = readFileSync(resolve(ROOT, 'packages/platform/src/interfaces.ts'), 'utf8');
    const desktop = readFileSync(resolve(ROOT, 'packages/platform/src/desktop.ts'), 'utf8');

    expect(ifaces).toContain('export interface GpuAdapterSummary');
    expect(ifaces).toContain('nvencAvailable?: boolean;');
    expect(ifaces).toContain('qsvAvailable?: boolean;');
    expect(ifaces).toContain('mfSwAvailable?: boolean;');
    expect(ifaces).toContain('multiGpuCount?: number;');
    expect(ifaces).toContain('isIntegratedGpu?: boolean;');
    expect(ifaces).toContain("'amf-zero-copy'");
    expect(ifaces).toContain("'nvenc-zero-copy'");
    expect(ifaces).toContain("'qsv-zero-copy'");
    expect(ifaces).toContain("'mf-hw-zero-copy'");
    expect(ifaces).toContain("'mf-sw-native'");
    expect(ifaces).toContain("'fallback-webview2'");

    for (const cmd of [
      'probe_native_hw_encoders',
      'native_rtc_start_broadcast',
      'native_rtc_add_peer',
      'native_rtc_accept_answer',
      'native_rtc_add_ice_candidate',
      'native_rtc_remove_peer',
      'native_rtc_request_keyframe',
      'native_rtc_get_stats',
      'native_rtc_stop_broadcast',
    ]) {
      expect(desktop).toContain(cmd);
    }
  });

  it('valida arquitetura universal no Rust: on-demand System32 DLL, AMD AMF, NVIDIA NVENC, Intel QSV, Cross-GPU, MF SW CPU e str0m wincrypto', () => {
    const encRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/native_encoder.rs'), 'utf8');
    const capRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'), 'utf8');
    const rtcRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/native_webrtc.rs'), 'utf8');
    const cargoToml = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8');

    // Secure System32-only on-demand DLL loading (zero DLL hijacking, zero idle RAM bloat)
    expect(encRs).toContain('LOAD_LIBRARY_SEARCH_SYSTEM32');
    expect(encRs).toContain('probe_nvenc_dll');
    expect(encRs).toContain('nvEncodeAPI64.dll');
    expect(encRs).toContain('amfrt64.dll');
    expect(encRs).toContain('MFT_ENUM_ADAPTER_LUID');
    expect(encRs).toContain('struct CrossAdapterHwEncoder');
    expect(encRs).toContain('struct MfSoftwareH264Encoder');
    expect(encRs).toContain('pub fn select_optimal_encoder_tier');

    // Zero-copy VRAM capture loop + preserved v2.0.20 fallback start()
    expect(capRs).toContain('pub fn start_native_encoded_capture');
    expect(capRs).toContain('unsafe fn scale_to_vram_nv12');
    expect(capRs).toContain('pub fn run_encoded_monitor_capture_loop');
    expect(capRs).toContain('pub fn run_encoded_window_capture_loop');
    expect(capRs).toContain('pub fn start(&self, input: StartNativeScreenInput)');

    // str0m 0.26 wincrypto-only (zero OpenSSL / aws-lc-rs / CMake)
    expect(cargoToml).toMatch(/str0m\s*=\s*\{[^}]*default-features\s*=\s*false[^}]*features\s*=\s*\["wincrypto"\]/);
    expect(cargoToml).not.toContain('rust-crypto');
    expect(rtcRs).toContain('playout_delay');
    expect(rtcRs).toContain('start_native_encoded_capture');
  });

  it('RTCMesh negocia native-stream-signal (offer -> answer -> 0ms playoutDelayHint -> keyframe -> stats reais -> stop -> fallback-needed)', async () => {
    (globalThis as Record<string, unknown>).RTCPeerConnection = FakeRTCPeerConnection;
    (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;

    const sentSignals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const remoteScreenEvents: Array<{ peerId: string; stream: MediaStream | null }> = [];
    const outgoingNativeSignals: Array<{ from: string; msg: NativeStreamSignalPayload }> = [];

    const mesh = new RTCMesh({
      localPeerId: 'viewer-mobile',
      getLocalProfile: () => ({
        peerId: 'viewer-mobile',
        name: 'Celular',
        avatarColor: '#5865f2',
        avatarImage: null,
        voiceChannel: 'general',
        muted: false,
        deafened: false,
        screenSharing: false,
        cameraOn: false,
      }),
      signaling: {
        sendSignal: (to, data) => {
          sentSignals.push({ to, data });
        },
      },
      onRemoteScreenStream: (peerId, stream) => {
        remoteScreenEvents.push({ peerId, stream });
      },
      onNativeStreamSignal: (from, msg) => {
        outgoingNativeSignals.push({ from, msg });
      },
    });

    // Establish peer entry + send incoming native zero-copy H.264 offer from Desktop str0m
    mesh.ensurePeer('desktop-host', false);
    await mesh.handleSignal('desktop-host', {
      type: 'native-stream-signal',
      action: 'offer',
      sessionId: 'nrtc_test_01',
      sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 H264/90000\r\n',
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'H264',
      encoderName: 'AMD AMF H.264 VCE (1.5.3)',
      zeroCopyVram: true,
    });

    // 1. Answer SDP emitted back to sender via existing P2P signaling channel
    const answerSig = sentSignals.find(
      (s) => s.to === 'desktop-host' && s.data.type === 'native-stream-signal' && s.data.action === 'answer'
    );
    expect(answerSig).toBeDefined();
    expect(answerSig!.data.sessionId).toBe('nrtc_test_01');
    expect(String(answerSig!.data.sdp)).toContain('H264/90000');

    // Grab the dedicated Moonlight-style nativeStreamPc (last created PC)
    const nativePc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
    expect(nativePc).toBeDefined();

    // 2. Incoming video track enforces 0ms playoutDelayHint + 0ms jitterBufferTarget
    const videoTrack = new FakeMediaStreamTrack('video', 'native-h264-track');
    const fakeReceiver: {
      track: FakeMediaStreamTrack;
      playoutDelayHint?: number;
      jitterBufferTarget?: number;
    } = {
      track: videoTrack,
      playoutDelayHint: 0.25,
      jitterBufferTarget: 120,
    };
    nativePc.receivers.push(fakeReceiver);
    nativePc.ontrack?.({
      track: videoTrack,
      receiver: fakeReceiver,
      streams: [new FakeMediaStream([videoTrack])],
    });

    expect(fakeReceiver.playoutDelayHint).toBe(0);
    expect(fakeReceiver.jitterBufferTarget).toBe(0);
    expect(remoteScreenEvents.some((e) => e.peerId === 'desktop-host' && e.stream !== null)).toBe(true);

    // 3. ICE connect immediately requests a fresh IDR keyframe
    nativePc.iceConnectionState = 'connected';
    nativePc.oniceconnectionstatechange?.();
    const kfSig = sentSignals.find(
      (s) => s.to === 'desktop-host' && s.data.type === 'native-stream-signal' && s.data.action === 'keyframe'
    );
    expect(kfSig).toBeDefined();

    // 4. Honest live stats from nativeStreamPc (exact delta math across 2 samples, never clamped!)
    FakeRTCPeerConnection.mockInboundStats = [
      { id: 'c1', type: 'codec', mimeType: 'video/H264' },
      {
        id: 'in1',
        type: 'inbound-rtp',
        kind: 'video',
        codecId: 'c1',
        bytesReceived: 500_000,
        framesDecoded: 50,
        framesDropped: 0,
        framesPerSecond: 60,
        frameWidth: 1920,
        frameHeight: 1080,
        totalDecodeTime: 0.0225,
        jitterBufferDelay: 0.21,
        jitterBufferEmittedCount: 50,
        jitter: 0.0018,
        decoderImplementation: 'MediaFoundationVideoDecoder',
        powerEfficientDecoder: true,
        pliCount: 1,
        nackCount: 0,
      },
      {
        id: 'cp1',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        currentRoundTripTime: 0.008,
      },
    ];
    await mesh.getLiveStreamStats('desktop-host'); // seed delta baseline

    FakeRTCPeerConnection.mockInboundStats = [
      { id: 'c1', type: 'codec', mimeType: 'video/H264' },
      {
        id: 'in1',
        type: 'inbound-rtp',
        kind: 'video',
        codecId: 'c1',
        bytesReceived: 1_625_000,
        framesDecoded: 150,
        framesDropped: 0,
        framesPerSecond: 60,
        frameWidth: 1920,
        frameHeight: 1080,
        totalDecodeTime: 0.0675, // delta 0.045s / 100 frames = 0.45 ms/frame HW decode
        jitterBufferDelay: 0.63, // delta 0.42s / 100 frames = 4.20 ms jitter buffer
        jitterBufferEmittedCount: 150,
        jitter: 0.0018,
        decoderImplementation: 'MediaFoundationVideoDecoder',
        powerEfficientDecoder: true,
        pliCount: 1,
        nackCount: 0,
      },
      {
        id: 'cp1',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        currentRoundTripTime: 0.008, // 8 ms RTT -> 4 ms one-way
      },
    ];
    const stats = await mesh.getLiveStreamStats('desktop-host');
    expect(stats).not.toBeNull();
    expect(stats!.streamPipeline).toBe('native-gpu-zero-copy');
    expect(stats!.zeroCopyVram).toBe(true);
    expect(stats!.width).toBe(1920);
    expect(stats!.height).toBe(1080);
    expect(stats!.fps).toBe(60);
    expect(stats!.hwAccelerated).toBe(true);
    expect(stats!.decodeDelayMs).toBeCloseTo(0.45, 1);
    expect(stats!.jitterBufferDelayMs).toBeCloseTo(4.2, 1);

    // 5. Stop signal cleanly tears down nativeStreamPc
    await mesh.handleSignal('desktop-host', {
      type: 'native-stream-signal',
      action: 'stop',
      sessionId: 'nrtc_test_01',
    });
    expect(nativePc.closed).toBe(true);

    // 6. Broken offer automatically emits `fallback-needed` to trigger seamless WebView2 v2.0.20 fallback
    FakeRTCPeerConnection.failNextSetRemoteDescription = 'Unsupported H.264 profile';
    await mesh.handleSignal('desktop-host', {
      type: 'native-stream-signal',
      action: 'offer',
      sessionId: 'nrtc_fail_02',
      sdp: 'v=0\r\ninvalid\r\n',
    });
    const fbSig = sentSignals.find(
      (s) =>
        s.to === 'desktop-host' &&
        s.data.type === 'native-stream-signal' &&
        s.data.action === 'fallback-needed' &&
        s.data.sessionId === 'nrtc_fail_02'
    );
    expect(fbSig).toBeDefined();

    // 7. Sender-side callback forwards incoming `answer` / `keyframe` / `fallback-needed` to Desktop controller
    await mesh.handleSignal('desktop-host', {
      type: 'native-stream-signal',
      action: 'keyframe',
      sessionId: 'nrtc_host_03',
    });
    expect(outgoingNativeSignals.some((s) => s.from === 'desktop-host' && s.msg.action === 'keyframe')).toBe(true);

    mesh.destroy();
  });

  it('preserva invariantes absolutos: Web 720p-only, styles.css SHA-256 intacto, SW v2.0.21 e app-controller universal', () => {
    // 1. Web presets stay strictly 720p60-only
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);
    expect(SCREEN_PRESETS.fast.width).toBe(1280);
    expect(SCREEN_PRESETS.fast.height).toBe(720);

    // 2. Legacy styles.css byte-for-byte untouched
    const stylesRaw = readFileSync(resolve(ROOT, 'packages/ui/src/styles.css'));
    const sha256 = crypto.createHash('sha256').update(stylesRaw).digest('hex').toUpperCase();
    expect(sha256).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');

    // 3. Service Worker bumped cleanly to v2.0.21
    const sw = readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8');
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");

    // 4. app-controller supports all 5 native tiers + seamless WebView2 fallback
    const ctrl = readUiControllersSource();
    expect(ctrl).toContain('startNativeZeroCopyBroadcast');
    expect(ctrl).toContain('cachedHwEncoderProbe.nvencAvailable');
    expect(ctrl).toContain('cachedHwEncoderProbe.qsvAvailable');
    expect(ctrl).toContain('cachedHwEncoderProbe.mfSwAvailable');
    expect(ctrl).toContain('fallbackToWebView2ScreenShare');
    expect(ctrl).toContain('connectNativeLocalPreviewTrack');
  });
});
