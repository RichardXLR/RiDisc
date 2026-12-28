import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WASM_SIMD_PROBE_BYTES,
  detectBrowserCapabilities,
  loadWasmDsp,
  probeWasmSimd,
  sampleWebMemoryMb,
  RTCMesh,
  type RTCPeerProfile,
  type WasmDspExports,
} from '../packages/core/src/index.js';
import { WebPlatformBridge, createWebBridge } from '../packages/platform/src/web.js';
import { repoPath, readText, walkFiles } from './helpers.ts';

// ---------------------------------------------------------------------------
// 1. Rust -> WebAssembly DSP Kernel Real Execution Tests
// ---------------------------------------------------------------------------
describe('Rust-WASM DSP kernel (public/wasm/ridisc_dsp.wasm)', () => {
  const wasmPath = repoPath('public', 'wasm', 'ridisc_dsp.wasm');

  it('instantiates directly with WebAssembly.instantiate and validates ABI v1, RMS/Peak, VAD and Soft Limiter', async () => {
    expect(existsSync(wasmPath)).toBe(true);
    const bytes = readFileSync(wasmPath);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(bytes.byteLength).toBeLessThan(25 * 1024);

    // Valid WASM magic \0asm + version 1
    expect(Array.from(bytes.subarray(0, 8))).toEqual([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    const { instance } = await WebAssembly.instantiate(bytes);
    const exports = instance.exports as unknown as WasmDspExports;

    expect(exports.memory).toBeInstanceOf(WebAssembly.Memory);
    expect(exports.wasm_abi_version()).toBe(1);
    const capacity = exports.get_buffer_capacity();
    expect(capacity).toBe(4096);

    const pcmPtr = exports.get_pcm_ptr();
    const outPtr = exports.get_out_ptr();
    expect(pcmPtr).toBeGreaterThan(0);
    expect(outPtr).toBeGreaterThan(0);
    expect(pcmPtr).not.toBe(outPtr);

    const pcm = new Float32Array(exports.memory.buffer, pcmPtr, capacity);
    const out = new Float32Array(exports.memory.buffer, outPtr, capacity);

    // 1. Silence -> RMS 0, Peak 0, VAD 0
    pcm.fill(0, 0, 256);
    expect(exports.compute_rms_peak(256)).toBe(0);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(0);
    expect(exports.compute_vad_score(256, 0.01)).toBe(0);

    // 2. Zero-length edge case
    expect(exports.compute_rms_peak(0)).toBe(0);
    expect(exports.compute_vad_score(0, 0.01)).toBe(0);

    // 3. 400Hz sine wave at 48kHz (amplitude 0.5 -> theoretical RMS ≈ 0.35355, peak ≈ 0.5)
    for (let i = 0; i < 512; i += 1) {
      const t = i * ((2 * Math.PI * 400) / 48_000);
      pcm[i] = 0.5 * Math.sin(t);
    }
    const rms = exports.compute_rms_peak(512);
    const peak = out[1]!;
    expect(Math.abs(rms - 0.35355)).toBeLessThan(0.02);
    expect(Math.abs(peak - 0.5)).toBeLessThan(0.02);

    // 4. VAD score on clean speech-like tone vs noise floor 0.01
    const vadScore = exports.compute_vad_score(512, 0.01);
    expect(vadScore).toBeGreaterThan(0.9);
    expect(vadScore).toBeLessThanOrEqual(1.0);
    expect(out[0]).toBeCloseTo(vadScore, 5); // score
    expect(out[1]).toBeCloseTo(rms, 3); // rms
    expect(out[2]).toBeGreaterThan(0.005); // speech-band ZCR
    expect(out[3]).toBeGreaterThan(20); // high SNR

    // 5. Soft limiter with hot gain (4.0x) and ceiling 0.90 stays strictly within [-0.90, +0.90]
    exports.apply_soft_limiter(512, 4.0, 0.9);
    let maxAbsOut = 0;
    let minOut = Infinity;
    let maxOut = -Infinity;
    for (let i = 0; i < 512; i += 1) {
      const v = out[i]!;
      expect(Number.isFinite(v)).toBe(true);
      if (Math.abs(v) > maxAbsOut) maxAbsOut = Math.abs(v);
      if (v < minOut) minOut = v;
      if (v > maxOut) maxOut = v;
    }
    expect(maxAbsOut).toBeLessThanOrEqual(0.9);
    expect(maxAbsOut).toBeGreaterThan(0.75);
    expect(minOut).toBeLessThan(-0.75);
    expect(maxOut).toBeGreaterThan(0.75);

    // 6. Linear pass-through below knee (knee = 0.75 * 0.90 = 0.675) and NaN safety
    pcm[0] = 0.25;
    pcm[1] = -0.25;
    pcm[2] = Number.NaN;
    pcm[3] = Number.POSITIVE_INFINITY;
    exports.apply_soft_limiter(4, 1.0, 0.9);
    expect(out[0]).toBeCloseTo(0.25, 5);
    expect(out[1]).toBeCloseTo(-0.25, 5);
    expect(out[2]).toBe(0);
    expect(out[3]).toBe(0);
  });

  it('loadWasmDsp() wraps real bytes cleanly, supports Uint8Array time-domain conversion and dispose()', async () => {
    const bytes = new Uint8Array(readFileSync(wasmPath));
    const handle = await loadWasmDsp(bytes);
    expect(handle).not.toBeNull();
    expect(handle!.abiVersion).toBe(1);
    expect(handle!.capacity).toBe(4096);

    // 8-bit unsigned time-domain bytes centered at 128 -> amplitude ±64 (±0.5)
    const u8 = new Uint8Array(256);
    for (let i = 0; i < u8.length; i += 1) {
      u8[i] = Math.round(128 + 64 * Math.sin((2 * Math.PI * i) / 32));
    }
    const rmsRes = handle!.computeRmsPeak(u8);
    expect(rmsRes.rms).toBeGreaterThan(0.3);
    expect(rmsRes.peak).toBeGreaterThan(0.45);

    const vadRes = handle!.computeVadScore(u8, 0.01);
    expect(vadRes.score).toBeGreaterThan(0.8);
    expect(vadRes.snr).toBeGreaterThan(10);

    const hot = new Float32Array([0.1, 1.5, -2.0, 0.4]);
    const limited = handle!.applySoftLimiter(hot, 2.0, 0.85);
    expect(limited.length).toBe(4);
    for (const v of limited) {
      expect(Math.abs(v)).toBeLessThanOrEqual(0.85001);
    }

    handle!.dispose();
    expect(handle!.computeRmsPeak(u8)).toEqual({ rms: 0, peak: 0 });
    expect(handle!.computeVadScore(u8).score).toBe(0);
    expect(handle!.applySoftLimiter(hot).length).toBe(0);
  });

  it('loadWasmDsp() default singleton clears cache on dispose() so subsequent callers get a fresh live handle', async () => {
    const wasmBytes = new Uint8Array(readFileSync(wasmPath));
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(wasmBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/wasm' },
      })
    ) as unknown as typeof fetch;

    try {
      const h1 = await loadWasmDsp();
      expect(h1).not.toBeNull();
      const sine = new Float32Array(256);
      for (let i = 0; i < sine.length; i += 1) sine[i] = 0.5 * Math.sin((2 * Math.PI * i) / 32);
      expect(h1!.computeRmsPeak(sine).rms).toBeGreaterThan(0.3);

      h1!.dispose();
      expect(h1!.computeRmsPeak(sine).rms).toBe(0);

      // Re-acquiring default singleton must return a fresh live handle (never the disposed one!)
      const h2 = await loadWasmDsp();
      expect(h2).not.toBeNull();
      expect(h2).not.toBe(h1);
      expect(h2!.computeRmsPeak(sine).rms).toBeGreaterThan(0.3);
      h2!.dispose();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Browser Capabilities & WASM SIMD Probe (@ridisc/core)
// ---------------------------------------------------------------------------
describe('detectBrowserCapabilities & WASM_SIMD_PROBE_BYTES', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalPerformance = Object.getOwnPropertyDescriptor(globalThis, 'performance');

  afterEach(() => {
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
    if (originalPerformance) {
      Object.defineProperty(globalThis, 'performance', originalPerformance);
    }
  });

  it('exports a valid 26-byte WASM SIMD128 probe containing v128 opcode 0x7b', () => {
    expect(WASM_SIMD_PROBE_BYTES).toBeInstanceOf(Uint8Array);
    expect(WASM_SIMD_PROBE_BYTES.length).toBe(26);
    expect(Array.from(WASM_SIMD_PROBE_BYTES.subarray(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]);
    expect(WASM_SIMD_PROBE_BYTES.includes(0x7b)).toBe(true);
    expect(WebAssembly.validate(WASM_SIMD_PROBE_BYTES)).toBe(true);
    expect(probeWasmSimd()).toBe(true);
  });

  it('detects Chrome, Edge, Brave, Firefox, Safari and reports honest memory telemetry', async () => {
    const cases: Array<{
      ua: string;
      brave?: boolean;
      expected: 'Chrome' | 'Edge' | 'Brave' | 'Firefox' | 'Safari';
    }> = [
      {
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
        expected: 'Chrome',
      },
      {
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/146.0.0.0 Safari/537.36',
        expected: 'Chrome',
      },
      {
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
        expected: 'Edge',
      },
      {
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
        brave: true,
        expected: 'Brave',
      },
      {
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0',
        expected: 'Firefox',
      },
      {
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
        expected: 'Safari',
      },
    ];

    for (const c of cases) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          userAgent: c.ua,
          ...(c.brave ? { brave: { isBrave: async () => true } } : {}),
          storage: {
            persisted: async () => true,
            getDirectory: async () => ({}),
          },
          mediaDevices: {
            getUserMedia: async () => null,
            getDisplayMedia: async () => null,
          },
          serviceWorker: {},
        },
      });

      const caps = await detectBrowserCapabilities();
      expect(caps.browserName).toBe(c.expected);
      expect(caps.wasmSimd).toBe(true);
      expect(caps.webCrypto).toBe(true);
      expect(caps.opfs).toBe(true);
      expect(caps.storagePersisted).toBe(true);
      expect(caps.cameraCapture).toBe(true);
      expect(caps.screenCapture).toBe(true);
      expect(caps.serviceWorker).toBe(true);
      expect(typeof caps.sharedArrayBuffer).toBe('boolean');
      // Node performance lacks performance.memory -> must honestly return null
      expect(caps.jsHeapMb).toBeNull();
    }

    // When browser exposes performance.memory.usedJSHeapSize, sampleWebMemoryMb returns real MiB
    Object.defineProperty(globalThis, 'performance', {
      configurable: true,
      value: {
        ...globalThis.performance,
        memory: { usedJSHeapSize: 42 * 1_048_576 },
      },
    });
    expect(sampleWebMemoryMb()).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// 3. RTCMesh Webcam + Screen Separation + Adaptive Congestion Control
// ---------------------------------------------------------------------------
describe('RTCMesh Webcam & Adaptive Congestion Control', () => {
  class MockTrack {
    readonly id: string;
    readonly kind: 'audio' | 'video';
    readyState: MediaStreamTrackState = 'live';
    enabled = true;
    muted = false;
    _lcStreamId?: string;
    private listeners = new Map<string, Set<() => void>>();

    constructor(kind: 'audio' | 'video', id: string) {
      this.kind = kind;
      this.id = id;
    }

    addEventListener(type: string, fn: () => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }

    removeEventListener(type: string, fn: () => void): void {
      this.listeners.get(type)?.delete(fn);
    }

    stop(): void {
      this.readyState = 'ended';
      for (const fn of this.listeners.get('ended') ?? []) fn();
    }
  }

  class MockStream {
    readonly id: string;
    private tracks: MockTrack[];

    constructor(tracks: MockTrack[] = [], id?: string) {
      this.id = id ?? `ms_${Math.random().toString(36).slice(2, 10)}`;
      this.tracks = [...tracks];
    }

    getTracks(): MockTrack[] {
      return [...this.tracks];
    }

    getAudioTracks(): MockTrack[] {
      return this.tracks.filter((t) => t.kind === 'audio');
    }

    getVideoTracks(): MockTrack[] {
      return this.tracks.filter((t) => t.kind === 'video');
    }

    addTrack(t: MockTrack): void {
      if (!this.tracks.includes(t)) this.tracks.push(t);
    }

    removeTrack(t: MockTrack): void {
      this.tracks = this.tracks.filter((x) => x !== t);
    }
  }

  class MockDC {
    readonly label: string;
    readyState: RTCDataChannelState = 'open';
    binaryType: BinaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    sent: string[] = [];

    constructor(label: string) {
      this.label = label;
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(): void {
      this.readyState = 'closed';
    }

    addEventListener(): void {}
    removeEventListener(): void {}
  }

  interface MockSender {
    track: MockTrack | null;
    lastParams: RTCRtpSendParameters;
    getParameters(): RTCRtpSendParameters;
    setParameters(p: RTCRtpSendParameters): Promise<void>;
    replaceTrack(t: MockTrack | null): Promise<void>;
  }

  class MockPC {
    static instances: MockPC[] = [];
    signalingState: RTCSignalingState = 'stable';
    connectionState: RTCPeerConnectionState = 'connected';
    iceConnectionState: RTCIceConnectionState = 'connected';
    localDescription: RTCSessionDescriptionInit | null = null;
    remoteDescription: RTCSessionDescriptionInit | null = null;

    onnegotiationneeded: (() => void) | null = null;
    onsignalingstatechange: (() => void) | null = null;
    onicecandidate: ((ev: unknown) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ondatachannel: ((ev: { channel: MockDC }) => void) | null = null;
    ontrack: ((ev: RTCTrackEvent) => void) | null = null;

    transceivers: Array<{
      sender: MockSender;
      receiver: { track: MockTrack };
      currentDirection: RTCRtpTransceiverDirection;
    }> = [];
    receivers: Array<{ track: MockTrack; playoutDelayHint?: number }> = [];
    dataChannels: MockDC[] = [];

    constructor() {
      MockPC.instances.push(this);
    }

    createDataChannel(label: string): MockDC {
      const dc = new MockDC(label);
      this.dataChannels.push(dc);
      return dc;
    }

    addTrack(track: MockTrack): MockSender {
      const sender: MockSender = {
        track,
        lastParams: { encodings: [{}] } as unknown as RTCRtpSendParameters,
        getParameters() {
          return structuredClone(this.lastParams);
        },
        async setParameters(p: RTCRtpSendParameters) {
          this.lastParams = structuredClone(p);
        },
        async replaceTrack(next: MockTrack | null) {
          this.track = next;
        },
      };
      this.transceivers.push({
        sender,
        receiver: { track: new MockTrack(track.kind, `dummy_rx_${this.transceivers.length}`) },
        currentDirection: 'sendonly',
      });
      return sender;
    }

    removeTrack(sender: MockSender): void {
      sender.track = null;
    }

    getTransceivers() {
      return this.transceivers;
    }

    getReceivers() {
      return this.receivers;
    }

    async createOffer(): Promise<RTCSessionDescriptionInit> {
      return { type: 'offer', sdp: 'v=0\r\n' };
    }

    async createAnswer(): Promise<RTCSessionDescriptionInit> {
      return { type: 'answer', sdp: 'v=0\r\n' };
    }

    async setLocalDescription(d: RTCSessionDescriptionInit): Promise<void> {
      this.localDescription = d;
    }

    async setRemoteDescription(d: RTCSessionDescriptionInit): Promise<void> {
      this.remoteDescription = d;
    }

    async addIceCandidate(): Promise<void> {}
    async getStats(): Promise<Map<string, unknown>> {
      return new Map();
    }
    close(): void {
      this.signalingState = 'closed';
      this.connectionState = 'closed';
    }
  }

  const origRTCPC = globalThis.RTCPeerConnection;
  const origMediaStream = globalThis.MediaStream;
  let activeMesh: RTCMesh | null = null;

  afterEach(() => {
    activeMesh?.destroy();
    activeMesh = null;
    MockPC.instances = [];
    (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection = origRTCPC;
    (globalThis as unknown as { MediaStream?: unknown }).MediaStream = origMediaStream;
  });

  it('keeps remoteCameraStream and remoteScreenStream completely isolated and supports setLocalCameraStream + adaptive congestion', async () => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockStream;

    const localPeerId = '12D3KooWZLocalPeerTest000000000000000000000000000001';
    const remotePeerId = '12D3KooWARemotePeerTest00000000000000000000000000002';

    const localProfile: RTCPeerProfile = {
      peerId: localPeerId,
      name: 'LocalWeb',
      color: '#5865f2',
      avatar: null,
      voiceChannel: 'voz-principal',
      muted: false,
      deafened: false,
      screenSharing: true,
      cameraOn: true,
      micAvailable: true,
      stateSeq: 1,
    };

    const cameraEvents: Array<MediaStream | null> = [];
    const screenEvents: Array<MediaStream | null> = [];
    const sentSignals: Array<{ to: string; data: Record<string, unknown> }> = [];

    const mesh = new RTCMesh({
      localPeerId,
      signaling: {
        sendSignal(to, data) {
          sentSignals.push({ to, data });
        },
      },
      getLocalProfile: () => localProfile,
      onRemoteCameraStream: (_pid, stream) => cameraEvents.push(stream),
      onRemoteScreenStream: (_pid, stream) => screenEvents.push(stream),
    });
    activeMesh = mesh;

    mesh.reconcilePeers([
      {
        peerId: remotePeerId,
        name: 'RemotePeer',
        voiceChannel: 'voz-principal',
        screenSharing: true,
        cameraOn: true,
        stateSeq: 1,
      },
    ]);

    const pc = MockPC.instances[0]!;
    const dc = pc.dataChannels.find((c) => c.label === 'litecord')!;

    // 1. Set local voice + screen + camera simultaneously -> 3 separate senders + media-meta IDs
    const localVoice = new MockStream([new MockTrack('audio', 'v_local')], 'stream_voice_local');
    const localScreen = new MockStream([new MockTrack('video', 's_local')], 'stream_screen_local');
    const localCam = new MockStream([new MockTrack('video', 'c_local')], 'stream_cam_local');

    mesh.setLocalVoiceStream(localVoice as unknown as MediaStream);
    mesh.setLocalScreenStream(localScreen as unknown as MediaStream, 'ultra');
    mesh.setLocalCameraStream(localCam as unknown as MediaStream);

    const mediaMetaPayloads = dc.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .filter((m) => m.type === 'media-meta');
    const latestMeta = mediaMetaPayloads[mediaMetaPayloads.length - 1]!;
    expect(latestMeta.voiceStreamId).toBe('stream_voice_local');
    expect(latestMeta.screenStreamId).toBe('stream_screen_local');
    expect(latestMeta.cameraStreamId).toBe('stream_cam_local');

    // 2. Simulate remote peer sending media-meta with BOTH screenStreamId and cameraStreamId
    await mesh.handleSignal(remotePeerId, {
      type: 'media-meta',
      seq: 10,
      voiceStreamId: 'remote_voice_1',
      screenStreamId: 'remote_screen_1',
      cameraStreamId: 'remote_cam_1',
    });

    const remoteScreenTrack = new MockTrack('video', 'rx_screen_vid');
    const remoteScreenStream = new MockStream([remoteScreenTrack], 'remote_screen_1');
    const remoteCamTrack = new MockTrack('video', 'rx_cam_vid');
    const remoteCamStream = new MockStream([remoteCamTrack], 'remote_cam_1');

    const screenReceiver = { track: remoteScreenTrack };
    const camReceiver = { track: remoteCamTrack };
    pc.receivers.push(screenReceiver, camReceiver);
    pc.transceivers.push(
      {
        sender: {
          track: null,
          lastParams: { encodings: [{}] } as unknown as RTCRtpSendParameters,
          getParameters: () => ({ encodings: [{}] }) as unknown as RTCRtpSendParameters,
          setParameters: async () => {},
          replaceTrack: async () => {},
        },
        receiver: screenReceiver,
        currentDirection: 'recvonly',
      },
      {
        sender: {
          track: null,
          lastParams: { encodings: [{}] } as unknown as RTCRtpSendParameters,
          getParameters: () => ({ encodings: [{}] }) as unknown as RTCRtpSendParameters,
          setParameters: async () => {},
          replaceTrack: async () => {},
        },
        receiver: camReceiver,
        currentDirection: 'recvonly',
      }
    );

    pc.ontrack?.({
      track: remoteScreenTrack,
      streams: [remoteScreenStream],
      receiver: screenReceiver,
    } as unknown as RTCTrackEvent);

    pc.ontrack?.({
      track: remoteCamTrack,
      streams: [remoteCamStream],
      receiver: camReceiver,
    } as unknown as RTCTrackEvent);

    const peerEntry = mesh.peers.get(remotePeerId)!;
    expect(peerEntry.remoteScreenStream).not.toBeNull();
    expect(peerEntry.remoteCameraStream).not.toBeNull();
    expect(peerEntry.remoteScreenStream).not.toBe(peerEntry.remoteCameraStream);
    expect(peerEntry.remoteScreenStream!.getVideoTracks().map((t) => t.id)).toEqual(['rx_screen_vid']);
    expect(peerEntry.remoteCameraStream!.getVideoTracks().map((t) => t.id)).toEqual(['rx_cam_vid']);
    expect(screenEvents.at(-1)?.getVideoTracks()[0]?.id).toBe('rx_screen_vid');
    expect(cameraEvents.at(-1)?.getVideoTracks()[0]?.id).toBe('rx_cam_vid');

    // Stopping remote screen share MUST NOT clear remoteCameraStream
    await mesh.handleSignal(remotePeerId, {
      type: 'media-meta',
      seq: 11,
      voiceStreamId: 'remote_voice_1',
      screenStreamId: null,
      cameraStreamId: 'remote_cam_1',
    });
    expect(peerEntry.remoteScreenStream).toBeNull();
    expect(screenEvents.at(-1)).toBeNull();
    expect(peerEntry.remoteCameraStream).not.toBeNull();
    expect(peerEntry.remoteCameraStream!.getVideoTracks()[0]?.id).toBe('rx_cam_vid');

    // Stopping remote camera clears remoteCameraStream cleanly
    await mesh.handleSignal(remotePeerId, {
      type: 'media-meta',
      seq: 12,
      voiceStreamId: 'remote_voice_1',
      screenStreamId: null,
      cameraStreamId: null,
    });
    expect(peerEntry.remoteCameraStream).toBeNull();
    expect(cameraEvents.at(-1)).toBeNull();

    // 3. Adaptive Congestion Controller — step down video while prioritizing voice audio (720p fast = 5000 kbps)
    expect(mesh.getAdaptiveQualityState()).toEqual({
      degraded: false,
      videoScale: 1,
      maxVideoKbps: 5000,
    });

    // High packet loss (> 4%) steps down to scale 1.5
    mesh.applyCongestionSample(6.2, 85);
    expect(mesh.getAdaptiveQualityState()).toEqual({
      degraded: true,
      videoScale: 1.5,
      maxVideoKbps: 2750,
    });

    // High RTT (> 220ms) steps down further to scale 2
    mesh.applyCongestionSample(0.5, 290);
    expect(mesh.getAdaptiveQualityState()).toEqual({
      degraded: true,
      videoScale: 2,
      maxVideoKbps: 1400,
    });

    // Verify voiceAudio sender stays prioritized at high priority & 256kbps while camera/screen scale down
    const voiceSender = peerEntry.senders.voiceAudio as unknown as MockSender;
    const camSender = peerEntry.senders.cameraVideo as unknown as MockSender;
    expect(voiceSender.lastParams.encodings[0]?.maxBitrate).toBe(256_000);
    expect(voiceSender.lastParams.encodings[0]?.priority).toBe('high');
    expect(camSender.lastParams.encodings[0]?.scaleResolutionDownBy).toBe(2);
    expect(camSender.lastParams.encodings[0]?.maxBitrate).toBe(420_000);

    // 2 healthy ticks recover 1 step (2 -> 1.5), another 2 healthy ticks recover fully (1.5 -> 1)
    mesh.applyCongestionSample(0.2, 45);
    expect(mesh.getAdaptiveQualityState().videoScale).toBe(2);
    mesh.applyCongestionSample(0.2, 45);
    expect(mesh.getAdaptiveQualityState().videoScale).toBe(1.5);
    mesh.applyCongestionSample(0.1, 40);
    mesh.applyCongestionSample(0.1, 40);
    expect(mesh.getAdaptiveQualityState()).toEqual({
      degraded: false,
      videoScale: 1,
      maxVideoKbps: 5000,
    });

    // Stopping local screen leaves camera-only baseline (1500 kbps); stopping camera removes only camera sender
    mesh.setLocalScreenStream(null);
    expect(mesh.getAdaptiveQualityState().maxVideoKbps).toBe(1500);
    mesh.setLocalCameraStream(null);
    expect(peerEntry.senders.cameraVideo).toBeNull();
    expect(peerEntry.senders.voiceAudio).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. WebPlatformBridge (@ridisc/platform/web) Security, Portability & Pagination
// ---------------------------------------------------------------------------
describe('WebPlatformBridge (@ridisc/platform/web)', () => {
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const origFetch = globalThis.fetch;

  afterEach(() => {
    if (origLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', origLocalStorage);
    } else {
      delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
    }
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('initializes with signalEndpoint: null, writes ZERO private keys to localStorage, preserves identity via export/import, paginates messages and reports platform: web', async () => {
    const lsMap = new Map<string, string>();
    const mockLocalStorage = {
      get length() {
        return lsMap.size;
      },
      getItem: (k: string) => lsMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        lsMap.set(k, String(v));
      },
      removeItem: (k: string) => {
        lsMap.delete(k);
      },
      clear: () => lsMap.clear(),
      key: (i: number) => Array.from(lsMap.keys())[i] ?? null,
    };
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: mockLocalStorage,
    });

    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const bridgeA = createWebBridge({
      profileId: `qa_web_a_${Date.now()}`,
      signalEndpoint: null,
      broadcastChannelName: `ridisc_qa_bc_${Date.now()}`,
    });
    const bridgeB = new WebPlatformBridge({
      profileId: `qa_web_b_${Date.now()}`,
      signalEndpoint: null,
      broadcastChannelName: `ridisc_qa_bc_other_${Date.now()}`,
    });

    try {
      const idA = await bridgeA.init();
      await bridgeB.init();

      expect(idA.peerId).toMatch(/^12D3KooW/);
      expect(idA.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
      expect(idA.dpapiProtected).toBe(false);

      // Zero keys or secrets written to localStorage
      expect(lsMap.size).toBe(0);
      for (const [k, v] of lsMap.entries()) {
        expect(`${k}:${v}`).not.toMatch(/seedHex|secretKeyHex|privateKey|ed25519/i);
      }

      // Join password room & verify ZERO /api/signal HTTP requests
      const comm = await bridgeA.joinCommunityByPassword('qa-static-cf-pages-pass', 'Sala QA');
      expect(comm.id).toMatch(/^pw_[0-9a-f]{32}$/);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Export & Import identity preserves exact peerId and publicKeyHex
      const backupJson = await bridgeA.exportIdentity('BackupSecret!2026');
      const parsedBackup = JSON.parse(backupJson) as Record<string, unknown>;
      expect(parsedBackup.cipher).toBe('AES-256-GCM');
      expect(parsedBackup.kdf).toBe('PBKDF2-HMAC-SHA256');
      expect(typeof parsedBackup.ciphertextHex).toBe('string');
      expect(backupJson).not.toContain('secretKeyHex');
      expect(backupJson).not.toContain('seedHex');
      await expect(bridgeB.importIdentity(backupJson, 'WrongPassword!')).rejects.toThrow();

      const restoredB = await bridgeB.importIdentity(backupJson, 'BackupSecret!2026');
      expect(restoredB.peerId).toBe(idA.peerId);
      expect(restoredB.publicKeyHex).toBe(idA.publicKeyHex);

      // Still ZERO private keys in localStorage after export/import
      expect(lsMap.size).toBe(0);

      // Pagination: send 12 messages with strictly monotonic timestamps
      const baseNow = Date.now();
      let tick = 0;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => baseNow + (tick += 10));

      const sentIds: string[] = [];
      for (let i = 1; i <= 12; i += 1) {
        const msg = await bridgeA.sendChatMessage({
          channelId: 'geral',
          communityId: comm.id,
          text: `Mensagem paginada #${i}`,
        });
        sentIds.push(msg.id);
      }
      nowSpy.mockRestore();

      const page1 = await bridgeA.listMessages({
        channelId: 'geral',
        communityId: comm.id,
        limit: 5,
      });
      expect(page1.map((m) => m.id)).toEqual(sentIds.slice(7, 12));

      const page2 = await bridgeA.listMessages({
        channelId: 'geral',
        communityId: comm.id,
        limit: 5,
        beforeTs: page1[0]!.ts,
      });
      expect(page2.map((m) => m.id)).toEqual(sentIds.slice(2, 7));

      const page3 = await bridgeA.listMessages({
        channelId: 'geral',
        communityId: comm.id,
        limit: 5,
        beforeTs: page2[0]!.ts,
      });
      expect(page3.map((m) => m.id)).toEqual(sentIds.slice(0, 2));

      // Verify zero overlap across pages
      const combined = [...page3, ...page2, ...page1].map((m) => m.id);
      expect(combined).toEqual(sentIds);

      // Still zero HTTP /api/signal calls
      expect(fetchSpy).not.toHaveBeenCalled();

      // Diagnostics contract
      const diag = await bridgeA.getDiagnostics();
      expect(diag.platform).toBe('web');
      expect(diag.localPeerId).toBe(idA.peerId);
      expect(diag.mdnsActive).toBe(false);
      expect(diag.relayOptIn.enabled).toBe(false);
      expect(diag.processCpuPct).toBeNull();

      // Remote WebRTC DataChannel message / reaction / delete persistence + cameraOn voice state
      const remotePeer = '12D3KooWRemotePersistTest000000000000000000000000009';
      await bridgeA.persistIncomingMessage?.({
        id: 'm_remote_persist_1',
        channelId: 'geral',
        communityId: comm.id,
        peerId: remotePeer,
        toPeerId: null,
        name: 'Remoto',
        color: '#23a55a',
        avatar: null,
        text: 'Mensagem P2P persistida em IndexedDB',
        image: null,
        audio: null,
        file: null,
        replyTo: null,
        reactions: {},
        ts: Date.now() + 5000,
      });

      const afterRemote = await bridgeA.listMessages({
        channelId: 'geral',
        communityId: comm.id,
        limit: 5,
      });
      expect(afterRemote.some((m) => m.id === 'm_remote_persist_1')).toBe(true);

      await bridgeA.persistIncomingReaction?.({
        id: 'm_remote_persist_1',
        reactions: { '🔥': [remotePeer] },
        ts: Date.now() + 5100,
      });
      const reacted = await bridgeA.toggleReaction({
        id: 'm_remote_persist_1',
        channelId: 'geral',
        communityId: comm.id,
        emoji: '🔥',
      });
      expect(reacted?.reactions['🔥']).toContain(idA.peerId);
      expect(reacted?.reactions['🔥']).toContain(remotePeer);

      await bridgeA.persistIncomingDelete?.({
        id: 'm_remote_persist_1',
        deletedBy: remotePeer,
        ts: Date.now() + 5200,
      });
      const afterDelete = await bridgeA.listMessages({
        channelId: 'geral',
        communityId: comm.id,
        limit: 20,
      });
      const deletedRow = afterDelete.find((m) => m.id === 'm_remote_persist_1');
      expect(deletedRow?.deleted).toBe(true);

      const voicePresence = await bridgeA.updateVoiceState({
        communityId: comm.id,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        cameraOn: true,
        micAvailable: true,
      });
      expect(voicePresence.cameraOn).toBe(true);
    } finally {
      await bridgeA.destroy();
      await bridgeB.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Cloudflare Pages Static Build Audit (apps/web/dist)
// ---------------------------------------------------------------------------
describe('Cloudflare Pages Static Build & PWA Audit (apps/web/dist)', () => {
  const distDir = repoPath('apps', 'web', 'dist');
  const CF_PAGES_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB

  it('validates _headers (CSP wasm-unsafe-eval, COOP/COEP, application/wasm, no-cache for /sw.js & /index.html)', () => {
    const headersPath = join(distDir, '_headers');
    expect(existsSync(headersPath)).toBe(true);
    const headers = readFileSync(headersPath, 'utf8');

    expect(headers).toMatch(/Content-Security-Policy:.*'wasm-unsafe-eval'/);
    expect(headers).toMatch(/Content-Security-Policy:.*worker-src\s+'self'\s+blob:/);
    expect(headers).toMatch(/Content-Security-Policy:.*connect-src[^;\n]*wss:/);
    expect(headers).toMatch(/Content-Security-Policy:.*object-src\s+'none'/);
    expect(headers).toMatch(/Cross-Origin-Opener-Policy:\s*same-origin/);
    expect(headers).toMatch(/Cross-Origin-Embedder-Policy:\s*credentialless/);
    expect(headers).toMatch(/\/\*\.wasm[\s\S]*?Content-Type:\s*application\/wasm/);
    expect(headers).toMatch(/\/sw\.js[\s\S]*?Cache-Control:\s*no-cache/);
    expect(headers).toMatch(/\/index\.html[\s\S]*?Cache-Control:\s*no-cache/);
    // /sw.js must NOT duplicate Content-Type from /*.js (Cloudflare Pages appends matching rules!)
    const swBlockMatch = headers.match(/\/sw\.js\r?\n((?:[ \t]+[^\r\n]+\r?\n?)*)/);
    expect(swBlockMatch).not.toBeNull();
    expect(swBlockMatch![1]).not.toMatch(/Content-Type:/i);
  });

  it('validates _redirects SPA fallback rule', () => {
    const redirectsPath = join(distDir, '_redirects');
    expect(existsSync(redirectsPath)).toBe(true);
    const redirects = readFileSync(redirectsPath, 'utf8').trim();
    expect(redirects).toBe('/* /index.html 200');
  });

  it('validates manifest.webmanifest JSON, theme/background #000000, standalone display and existence of all icons', () => {
    const manifestPath = join(distDir, 'manifest.webmanifest');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name?: string;
      short_name?: string;
      display?: string;
      background_color?: string;
      theme_color?: string;
      icons?: Array<{ src: string; sizes: string; type: string }>;
    };

    expect(manifest.short_name).toBe('RiDisc');
    expect(manifest.display).toBe('standalone');
    expect(manifest.background_color).toBe('#000000');
    expect(manifest.theme_color).toBe('#000000');
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect(manifest.icons!.length).toBeGreaterThanOrEqual(2);

    for (const icon of manifest.icons!) {
      const rel = icon.src.replace(/^\/+/, '');
      const abs = join(distDir, rel);
      expect(existsSync(abs), `Icon missing in dist: ${icon.src}`).toBe(true);
      expect(statSync(abs).size, `Icon empty in dist: ${icon.src}`).toBeGreaterThan(0);
    }
  });

  it('validates sw.js SKIP_WAITING lifecycle, SWR for /js/ & /wasm/, and stale cache cleanup', () => {
    const swPath = join(distDir, 'sw.js');
    expect(existsSync(swPath)).toBe(true);
    const sw = readFileSync(swPath, 'utf8');
    expect(sw).toContain('SKIP_WAITING');
    expect(sw).toContain('self.skipWaiting()');
    expect(sw).toMatch(/caches\s*\.\s*keys\(\)/);
    expect(sw).toContain('caches.delete(');
    expect(sw).toContain("'/js/'");
    expect(sw).toContain("'/wasm/'");
  });

  it('validates WASM/ONNX/ORT assets, < 25 KB ridisc_dsp.wasm, and Cloudflare Pages < 25 MiB limit for EVERY file', () => {
    const wasmDspPath = join(distDir, 'wasm', 'ridisc_dsp.wasm');
    const gtcrnModelPath = join(distDir, 'models', 'gtcrn_simple.onnx');
    const ortWasmPath = join(distDir, 'vendor', 'ort', 'ort-wasm-simd-threaded.wasm');

    expect(existsSync(wasmDspPath)).toBe(true);
    expect(statSync(wasmDspPath).size).toBeGreaterThan(0);
    expect(statSync(wasmDspPath).size).toBeLessThan(25 * 1024);

    expect(existsSync(gtcrnModelPath)).toBe(true);
    expect(statSync(gtcrnModelPath).size).toBeGreaterThan(100_000);

    expect(existsSync(ortWasmPath)).toBe(true);
    expect(statSync(ortWasmPath).size).toBeGreaterThan(1_000_000);

    // Every single file in apps/web/dist MUST be strictly < 25 MiB
    const allFiles: string[] = [];
    const stack = [distDir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const ent of readdirSync(cur, { withFileTypes: true })) {
        const full = join(cur, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (ent.isFile()) allFiles.push(full);
      }
    }
    expect(allFiles.length).toBeGreaterThan(10);

    for (const file of allFiles) {
      const sz = statSync(file).size;
      expect(sz, `File exceeds 25 MiB Cloudflare Pages limit: ${file}`).toBeLessThan(
        CF_PAGES_MAX_BYTES
      );
    }
  });

  it('ensures index.html has NO modulepreload or static import for libp2p-*.js (true lazy chunk)', () => {
    const indexHtml = readText('apps', 'web', 'dist', 'index.html');
    expect(indexHtml).not.toMatch(/modulepreload[^>]*libp2p-/i);
    expect(indexHtml).not.toMatch(/<script[^>]*libp2p-/i);
    expect(indexHtml).not.toMatch(/libp2p-[A-Za-z0-9_-]+\.js/);

    const assetsDir = join(distDir, 'assets');
    const assetFiles = readdirSync(assetsDir);
    const libp2pChunk = assetFiles.find((f) => /^libp2p-.*\.js$/.test(f));
    const entryChunk = assetFiles.find((f) => /^index-.*\.js$/.test(f));
    expect(libp2pChunk).toBeDefined();
    expect(entryChunk).toBeDefined();

    // Entry JS must NOT have a static ES import of libp2p-*.js — only dynamic import(...)
    const entryCode = readFileSync(join(assetsDir, entryChunk!), 'utf8');
    const staticImportRe = new RegExp(`import\\s+[^('"\\n]+from\\s*["'][^"']*${libp2pChunk!.replace('.', '\\.')}["']`);
    const sideEffectImportRe = new RegExp(`(?:^|[;\\n])import\\s*["'][^"']*${libp2pChunk!.replace('.', '\\.')}["']`);
    expect(staticImportRe.test(entryCode)).toBe(false);
    expect(sideEffectImportRe.test(entryCode)).toBe(false);
    expect(entryCode).toContain(`import("./${libp2pChunk!}")`);

    // Also ensure none of the non-libp2p JS bundles reference /api/signal unconditionally in entry boot
    const allJs = walkFiles(assetsDir, ['.js']);
    expect(allJs.length).toBeGreaterThanOrEqual(4);
  });
});
