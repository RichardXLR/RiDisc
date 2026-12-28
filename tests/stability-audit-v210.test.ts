import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FileTransferManager,
  RTCMesh,
  RoomRendezvousMesh,
  type RTCPeerProfile,
  type TransferState,
} from '../packages/core/src/index.ts';
import { WebPlatformBridge } from '../packages/platform/src/web.ts';
import type { PlatformBridge } from '../packages/platform/src/interfaces.ts';
import { buildNativeScreenMediaStream } from '../packages/ui/src/controllers/native-screen-stream.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(import.meta.dirname, '..');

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

function makeBinaryChunk(transferNumId: number, offset: number, textPayload: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(textPayload);
  const ab = new ArrayBuffer(12 + bytes.byteLength);
  const dv = new DataView(ab);
  dv.setUint32(0, transferNumId, true);
  dv.setFloat64(4, offset, true);
  new Uint8Array(ab, 12).set(bytes);
  return ab;
}

describe('v2.1.0 BUG-02: FileTransferManager Offset Sequencing, Zero-Byte Rejection & Exact EOF/Size Integrity', () => {
  const createReceiverRig = (declaredSize: number) => {
    const states: TransferState[] = [];
    const previews: Array<{ fileId: string; blob: Blob }> = [];
    const sentControl: Array<{ to: string; msg: Record<string, unknown> }> = [];
    const fakeRtc = {
      peers: new Map([['sender-1', {}]]),
      sendToPeerById: (to: string, msg: Record<string, unknown>) => {
        sentControl.push({ to, msg });
        return true;
      },
      ensureFileChannel: async () => null,
    };

    const ft = new FileTransferManager({
      getRtc: () => fakeRtc as unknown as RTCMesh,
      getLocalPeerId: () => 'receiver-1',
      onUpdate: (_fileId, st) => states.push({ ...st }),
      onPreviewReady: (fileId, blob) => previews.push({ fileId, blob }),
    });

    const start = async (fileId: string) => {
      await ft.startDownload(
        {
          id: fileId,
          name: `${fileId}.txt`,
          size: declaredSize,
          mime: 'text/plain',
          ownerPeerId: 'sender-1',
        },
        { mode: 'preview', silent: true }
      );
      const req = sentControl.find((c) => c.msg.type === 'file-req' && c.msg.fileId === fileId);
      const transferNumId = Number(req?.msg.transferNumId);
      return transferNumId;
    };

    return { ft, states, previews, start };
  };

  it('rejeita chunks fora de ordem (offset 4 antes de 0) e impede corrupção silenciosa', async () => {
    const { ft, states, previews, start } = createReceiverRig(8);
    try {
      const id = await start('ooo-file');
      ft.handleControlMessage('sender-1', { type: 'file-accept', transferNumId: id, size: 8 });
      ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 4, 'BBBB'));
      ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 0, 'AAAA'));
      ft.handleControlMessage('sender-1', { type: 'file-eof', transferNumId: id, totalBytes: 8 });
      await new Promise((r) => setTimeout(r, 15));

      expect(previews).toHaveLength(0);
      expect(states.some((s) => s.status === 'done')).toBe(false);
      expect(states.some((s) => s.status === 'error')).toBe(true);
    } finally {
      ft.destroy();
    }
  });

  it('ignora chunk duplicado já recebido (offset 0 repetido) e rejeita chunk 0-byte (header-only 12B)', async () => {
    const dupRig = createReceiverRig(8);
    try {
      const id = await dupRig.start('dup-file');
      dupRig.ft.handleControlMessage('sender-1', { type: 'file-accept', transferNumId: id, size: 8 });
      dupRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 0, 'AAAA'));
      dupRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 0, 'AAAA'));
      dupRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 4, 'BBBB'));
      dupRig.ft.handleControlMessage('sender-1', { type: 'file-eof', transferNumId: id, totalBytes: 8 });
      await new Promise((r) => setTimeout(r, 15));
      expect(dupRig.states.some((s) => s.status === 'error')).toBe(false);
      expect(dupRig.states.some((s) => s.status === 'done')).toBe(true);
    } finally {
      dupRig.ft.destroy();
    }

    const emptyRig = createReceiverRig(8);
    try {
      const id = await emptyRig.start('empty-chunk');
      emptyRig.ft.handleControlMessage('sender-1', { type: 'file-accept', transferNumId: id, size: 8 });
      emptyRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 0, ''));
      await new Promise((r) => setTimeout(r, 10));
      expect(emptyRig.previews).toHaveLength(0);
      expect(emptyRig.states.some((s) => s.status === 'error')).toBe(true);
    } finally {
      emptyRig.ft.destroy();
    }
  });

  it('rejeita truncamento em file-eof (totalBytes < size) e inflação de tamanho em file-accept', async () => {
    const truncRig = createReceiverRig(100);
    try {
      const id = await truncRig.start('trunc-file');
      truncRig.ft.handleControlMessage('sender-1', { type: 'file-accept', transferNumId: id, size: 100 });
      truncRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 0, 'AAAA'));
      truncRig.ft.handleControlMessage('sender-1', { type: 'file-eof', transferNumId: id, totalBytes: 4 });
      await new Promise((r) => setTimeout(r, 15));
      expect(truncRig.previews).toHaveLength(0);
      expect(truncRig.states.some((s) => s.status === 'done')).toBe(false);
      expect(truncRig.states.some((s) => s.status === 'error')).toBe(true);
    } finally {
      truncRig.ft.destroy();
    }

    const inflateRig = createReceiverRig(0);
    try {
      const id = await inflateRig.start('inflate-file');
      inflateRig.ft.handleControlMessage('sender-1', { type: 'file-accept', transferNumId: id, size: 1024 });
      await new Promise((r) => setTimeout(r, 10));
      expect(inflateRig.previews).toHaveLength(0);
      expect(inflateRig.states.some((s) => s.status === 'error')).toBe(true);
    } finally {
      inflateRig.ft.destroy();
    }
  });

  it('conclui normalmente com offsets sequenciais exatos (0 + 4) e file-eof === size', async () => {
    const okRig = createReceiverRig(8);
    try {
      const id = await okRig.start('ok-file');
      okRig.ft.handleControlMessage('sender-1', { type: 'file-accept', transferNumId: id, size: 8 });
      okRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 0, 'AAAA'));
      okRig.ft.handleBinaryChunk('sender-1', makeBinaryChunk(id, 4, 'BBBB'));
      okRig.ft.handleControlMessage('sender-1', { type: 'file-eof', transferNumId: id, totalBytes: 8 });
      await new Promise((r) => setTimeout(r, 20));
      expect(okRig.previews).toHaveLength(1);
      expect(await okRig.previews[0]!.blob.text()).toBe('AAAABBBB');
      expect(okRig.states.at(-1)?.status).toBe('done');
    } finally {
      okRig.ft.destroy();
    }
  });
});

describe('v2.1.0 BUG-04 & BUG-06: Auto-Fallback WebView2 em Falha/Timeout ICE & Telemetria Honesta de Pipeline', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  class MockTrack {
    readonly id: string;
    readonly kind: 'audio' | 'video';
    readyState: MediaStreamTrackState = 'live';
    muted = false;
    private listeners = new Map<string, Set<() => void>>();
    constructor(kind: 'audio' | 'video', id: string) {
      this.kind = kind;
      this.id = id;
    }
    getSettings() {
      return { width: 1920, height: 1080, frameRate: 60 };
    }
    addEventListener(type: string, fn: () => void) {
      const s = this.listeners.get(type) ?? new Set();
      s.add(fn);
      this.listeners.set(type, s);
    }
    removeEventListener(type: string, fn: () => void) {
      this.listeners.get(type)?.delete(fn);
    }
    stop() {
      this.readyState = 'ended';
    }
  }

  class MockStream {
    readonly id: string;
    private tracks: MockTrack[];
    constructor(tracks: MockTrack[] = [], id = 'ms-1') {
      this.id = id;
      this.tracks = [...tracks];
    }
    getTracks() {
      return [...this.tracks];
    }
    getVideoTracks() {
      return this.tracks.filter((t) => t.kind === 'video');
    }
    getAudioTracks() {
      return this.tracks.filter((t) => t.kind === 'audio');
    }
  }

  class NativeMockPC {
    static instances: NativeMockPC[] = [];
    signalingState: RTCSignalingState = 'stable';
    connectionState: RTCPeerConnectionState = 'connecting';
    iceConnectionState: RTCIceConnectionState = 'checking';
    localDescription: RTCSessionDescription | null = null;
    remoteDescription: RTCSessionDescription | null = null;
    onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    ontrack: ((ev: RTCTrackEvent) => void) | null = null;
    ondatachannel: ((ev: unknown) => void) | null = null;
    onnegotiationneeded: (() => void) | null = null;
    onsignalingstatechange: (() => void) | null = null;
    statsMap = new Map<string, Record<string, unknown>>();
    receivers: Array<{ track: MockTrack; playoutDelayHint?: number; jitterBufferTarget?: number }> = [];

    constructor() {
      NativeMockPC.instances.push(this);
    }
    createDataChannel(label: string) {
      return {
        label,
        readyState: 'connecting',
        send: vi.fn(),
        close: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
    }
    getTransceivers() {
      return [];
    }
    getReceivers() {
      return this.receivers;
    }
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      this.remoteDescription = desc as RTCSessionDescription;
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
    async createAnswer() {
      return { type: 'answer' as const, sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' };
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc as RTCSessionDescription;
      this.signalingState = 'stable';
    }
    async addIceCandidate() {}
    async getStats() {
      return this.statsMap;
    }
    close() {
      this.signalingState = 'closed';
      this.connectionState = 'closed';
    }
  }

  afterEach(() => {
    vi.useRealTimers();
    NativeMockPC.instances = [];
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    vi.restoreAllMocks();
  });

  it('BUG-04: emite fallback-needed one-shot em iceConnectionState=failed, connectionState=failed e timeout 6000ms, mas NUNCA em closed normal', async () => {
    vi.useFakeTimers();
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = NativeMockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockStream;

    const sent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      localPeerId: 'viewer-a',
      signaling: {
        sendSignal: (to, data) => {
          sent.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile('viewer-a'),
    });

    try {
      const entry = mesh.ensurePeer('host-z', makeProfile('host-z', { screenSharing: true }));

      // 1. iceConnectionState = 'failed' followed by connectionState = 'failed' -> strictly ONE fallback-needed!
      await mesh.handleNativeStreamSignal(entry, {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId: 'sess-1',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
        encoderName: 'AMD AMF H.264',
        zeroCopyVram: true,
      });
      const npc1 = entry.nativeStreamPc as unknown as NativeMockPC;
      npc1.iceConnectionState = 'failed';
      npc1.oniceconnectionstatechange?.();
      npc1.connectionState = 'failed';
      npc1.onconnectionstatechange?.();

      const fb1 = sent.filter((s) => s.data.action === 'fallback-needed');
      expect(fb1).toHaveLength(1);
      expect(fb1[0]?.data.reason).toBe('native-ice-failed');
      expect(entry.nativeStreamPc).toBeNull();

      // 2. ICE connect timeout after 6000ms while still 'checking' -> fires fallback-needed!
      sent.length = 0;
      await mesh.handleNativeStreamSignal(entry, {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId: 'sess-2',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
      });
      await vi.advanceTimersByTimeAsync(6100);
      const fb2 = sent.filter((s) => s.data.action === 'fallback-needed');
      expect(fb2).toHaveLength(1);
      expect(fb2[0]?.data.reason).toBe('native-ice-connect-timeout');

      // 3. Connects before timeout, then closes intentionally ('closed') -> ZERO fallback-needed!
      sent.length = 0;
      await mesh.handleNativeStreamSignal(entry, {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId: 'sess-3',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
      });
      const npc3 = entry.nativeStreamPc as unknown as NativeMockPC;
      npc3.iceConnectionState = 'connected';
      npc3.connectionState = 'connected';
      npc3.oniceconnectionstatechange?.();
      await vi.advanceTimersByTimeAsync(7000);
      npc3.connectionState = 'closed';
      npc3.onconnectionstatechange?.();
      expect(sent.filter((s) => s.data.action === 'fallback-needed')).toHaveLength(0);
    } finally {
      mesh.destroy();
    }
  });

  it('BUG-06: classifica streamPipeline honestamente em native-sw-cpu, native-hw-staging e native-gpu-zero-copy', async () => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = NativeMockPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockStream;

    const mesh = new RTCMesh({
      localPeerId: 'viewer-a',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('viewer-a'),
    });

    try {
      const entry = mesh.ensurePeer('host-z', makeProfile('host-z', { screenSharing: true }));
      const cases: Array<{
        encoderName: string;
        zeroCopyVram: boolean;
        expected: 'native-sw-cpu' | 'native-hw-staging' | 'native-gpu-zero-copy';
      }> = [
        { encoderName: 'MF Software H.264 (CPU)', zeroCopyVram: false, expected: 'native-sw-cpu' },
        { encoderName: 'Cross-Adapter HW NVENC', zeroCopyVram: false, expected: 'native-hw-staging' },
        { encoderName: 'AMD AMF H.264', zeroCopyVram: true, expected: 'native-gpu-zero-copy' },
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i]!;
        await mesh.handleNativeStreamSignal(entry, {
          type: 'native-stream-signal',
          action: 'offer',
          sessionId: `sess-p-${i}`,
          sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n',
          encoderName: c.encoderName,
          zeroCopyVram: c.zeroCopyVram,
        });
        const npc = entry.nativeStreamPc as unknown as NativeMockPC;
        const track = new MockTrack('video', `vid-${i}`);
        npc.ontrack?.({
          track,
          streams: [new MockStream([track])],
          receiver: { track, playoutDelayHint: 0, jitterBufferTarget: 0 },
        } as unknown as RTCTrackEvent);

        const live = await mesh.getLiveStreamStats('host-z');
        expect(live?.streamPipeline).toBe(c.expected);
        expect(live?.zeroCopyVram).toBe(c.zeroCopyVram);

        const [diag] = await mesh.getDiagnostics();
        expect(diag?.streamPipeline).toBe(c.expected);
        expect(diag?.zeroCopyVram).toBe(c.zeroCopyVram);
      }
    } finally {
      mesh.destroy();
    }
  });
});

describe('v2.1.0 BUG-14: Anti-Replay Obrigatório em RoomRendezvousMesh (rejeita ts ausente, NaN e fora de ±120s)', () => {
  async function encryptRawEnvelope(key: CryptoKey, payloadObj: Record<string, unknown>): Promise<Uint8Array> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(payloadObj));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
    const out = new Uint8Array(3 + 12 + ct.byteLength);
    out[0] = 0x52; // 'R'
    out[1] = 0x44; // 'D'
    out[2] = 0x32; // '2'
    out.set(iv, 3);
    out.set(ct, 15);
    return out;
  }

  it('rejeita envelopes sem ts, ts não-numérico, ts >120s atrás ou futuro, e aceita ts fresco', async () => {
    const receivedSignals: Array<{ from: string; signal: Record<string, unknown> }> = [];
    const mesh = new RoomRendezvousMesh({
      password: 'qa-v210-anti-replay-pass',
      communityId: 'comm-1',
      localPeerId: 'local-peer',
      brokers: [],
      getLocalProfile: () => ({
        peerId: 'local-peer',
        name: 'QA',
        color: '#5865f2',
        avatar: null,
        voiceChannel: null,
        muted: false,
        deafened: false,
        screenSharing: false,
        cameraOn: false,
        micAvailable: true,
        stateSeq: 1,
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: (from, _commId, signal) =>
        receivedSignals.push({ from, signal: signal as unknown as Record<string, unknown> }),
    });
    await (mesh as unknown as { readyPromise: Promise<void> }).readyPromise;
    const key = (mesh as unknown as { key: CryptoKey }).key;
    expect(key).toBeTruthy();

    try {
      const handle = (mesh as unknown as { handleEncryptedPayload: (raw: Uint8Array) => Promise<void> })
        .handleEncryptedPayload.bind(mesh);
      const now = Date.now();

      // 1. Missing ts
      await handle(
        await encryptRawEnvelope(key, {
          protoVer: 1,
          mid: 'm-missing-ts',
          from: 'remote-1',
          to: 'local-peer',
          kind: 'rtc-signal',
          signal: { type: 'renegotiate' },
        })
      );
      // 2. Non-numeric ts
      await handle(
        await encryptRawEnvelope(key, {
          protoVer: 1,
          mid: 'm-str-ts',
          from: 'remote-1',
          to: 'local-peer',
          kind: 'rtc-signal',
          ts: String(now),
          signal: { type: 'renegotiate' },
        })
      );
      // 3. Stale ts (-125s)
      await handle(
        await encryptRawEnvelope(key, {
          protoVer: 1,
          mid: 'm-stale-ts',
          from: 'remote-1',
          to: 'local-peer',
          kind: 'rtc-signal',
          ts: now - 125_000,
          signal: { type: 'renegotiate' },
        })
      );
      // 4. Future ts (+125s)
      await handle(
        await encryptRawEnvelope(key, {
          protoVer: 1,
          mid: 'm-future-ts',
          from: 'remote-1',
          to: 'local-peer',
          kind: 'rtc-signal',
          ts: now + 125_000,
          signal: { type: 'renegotiate' },
        })
      );
      expect(receivedSignals).toHaveLength(0);

      // 5. Fresh ts within ±120s -> accepted!
      await handle(
        await encryptRawEnvelope(key, {
          protoVer: 1,
          mid: 'm-fresh-ts',
          from: 'remote-1',
          to: 'local-peer',
          kind: 'rtc-signal',
          ts: now,
          signal: { type: 'accepted-signal' },
        })
      );
      expect(receivedSignals).toHaveLength(1);
      expect(receivedSignals[0]?.signal.type).toBe('accepted-signal');
    } finally {
      mesh.destroy();
    }
  });
});

describe('v2.1.0 BUG-03, BUG-05, BUG-07 & Invariantes: Versões 2.1.0, styles.css SHA-256 e Contratos End-to-End', () => {
  it('mantém packages/ui/src/styles.css 100% intocado (SHA-256 exato) e todos os manifests alinhados em 2.1.0', () => {
    const stylesBuf = readFileSync(resolve(ROOT, 'packages/ui/src/styles.css'));
    const sha = createHash('sha256').update(stylesBuf).digest('hex').toUpperCase();
    expect(sha).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');

    expect(readFileSync(resolve(ROOT, 'Cargo.toml'), 'utf8')).toContain('version = "2.1.0"');
    expect(readFileSync(resolve(ROOT, 'crates/wasm/Cargo.toml'), 'utf8')).toContain('version = "2.1.0"');
    expect(JSON.parse(readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8')).version).toBe('2.1.0');
    for (const rel of [
      'package.json',
      'apps/desktop/package.json',
      'apps/web/package.json',
      'packages/core/package.json',
      'packages/platform/package.json',
      'packages/protocol/package.json',
      'packages/ui/package.json',
    ]) {
      expect(JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8')).version, rel).toBe('2.1.0');
    }
    expect(readFileSync(resolve(ROOT, 'packages/platform/src/web-libp2p.ts'), 'utf8')).toContain("AGENT_VERSION = 'ridisc-web/2.1.0'");
    expect(readFileSync(resolve(ROOT, 'apps/web/public/sw.js'), 'utf8')).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
  });

  it('valida contratos BUG-03 (source_closed), BUG-04 (iceServers), BUG-05 (backoff + cancelamento WS tardio) e BUG-06 (filtro __local_preview__)', () => {
    const ctrl = readUiControllersSource();
    const desktop = readFileSync(resolve(ROOT, 'packages/platform/src/desktop.ts'), 'utf8');
    const natStream = readFileSync(resolve(ROOT, 'packages/ui/src/controllers/native-screen-stream.ts'), 'utf8');

    // BUG-03: source_closed watchdog + Tauri event
    expect(desktop).toContain("'native-broadcast-ended': 'ridisc:native-broadcast-ended'");
    expect(ctrl).toContain("bridge.on('native-broadcast-ended'");
    expect(ctrl).toContain('startNativeBroadcastWatchdog(session.sessionId)');
    expect(ctrl).toContain('stats.sourceClosed || !stats.active');

    // BUG-04: iceServers propagated to nativeRtcAddPeer
    expect(ctrl).toContain('iceServers: rtc.getIceServers()');

    // BUG-05: late sock.onopen cancels IPC fallback & adaptive backoff
    expect(ctrl).toContain('ipcFallbackActive = false;');
    expect(ctrl).toContain('if (errorStreak >= 25)');
    expect(natStream).toContain('if (errorStreak >= 30) break;');

    // BUG-06: __local_preview__ excluded from remote stats
    expect(ctrl).toContain("p.peerId !== NATIVE_PREVIEW_PEER_ID && p.peerId !== 'local-preview'");
  });
});

describe('v2.1.0 Rodada #2: BUG-19 (Web Delete Spoofing), BUG-21 (Native Zero-Copy Backpressure), BUG-26 (audioTrack.stop) & Contratos BUG-18/20/22/23/25', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;
  const origAudioCtx = (globalThis as Record<string, unknown>).AudioContext;
  const origTrackGen = (globalThis as Record<string, unknown>).MediaStreamTrackGenerator;
  const origVideoFrame = (globalThis as Record<string, unknown>).VideoFrame;
  const origWS = (globalThis as Record<string, unknown>).WebSocket;

  afterEach(() => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    (globalThis as Record<string, unknown>).AudioContext = origAudioCtx;
    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = origTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = origVideoFrame;
    (globalThis as Record<string, unknown>).WebSocket = origWS;
    vi.restoreAllMocks();
  });

  it('BUG-19: WebPlatformBridge rejeita delete forjado no BroadcastChannel (deletedBy spoofing) e aceita apenas o autor real', async () => {
    const bridge = new WebPlatformBridge({
      profileId: `qa_r2_bug19_${Date.now()}`,
      signalEndpoint: null,
      broadcastChannelName: `ridisc_qa_r2_${Date.now()}`,
    });
    const deletedEvents: Array<Record<string, unknown>> = [];
    bridge.on('message-deleted', (ev) => deletedEvents.push(ev as unknown as Record<string, unknown>));

    try {
      await bridge.init();
      const comm = await bridge.joinCommunityByPassword('qa-r2-bug19-pass', 'Sala R2');
      const victimPeerId = '12D3KooWVictimPeer0000000000000000000000000000000001';
      const attackerPeerId = '12D3KooWAttackerPeer00000000000000000000000000000002';

      const handleBus = (
        bridge as unknown as {
          handleBusMessage: (env: {
            fromPeerId: string;
            kind: string;
            payload: unknown;
          }) => Promise<void>;
        }
      ).handleBusMessage.bind(bridge);

      const victimMsgId = `msg_victim_${Date.now()}`;
      await handleBus({
        fromPeerId: victimPeerId,
        kind: 'message',
        payload: {
          id: victimMsgId,
          channelId: 'geral',
          communityId: comm.id,
          peerId: victimPeerId,
          toPeerId: null,
          name: 'Victim',
          color: '#5865f2',
          avatar: null,
          text: 'Mensagem original protegida',
          image: null,
          audio: null,
          file: null,
          replyTo: null,
          reactions: {},
          ts: Date.now(),
        },
      });
      await new Promise((r) => setTimeout(r, 10));

      // 1. Attacker sends message-deleted forging payload.deletedBy === victimPeerId
      await handleBus({
        fromPeerId: attackerPeerId,
        kind: 'message-deleted',
        payload: {
          id: victimMsgId,
          channelId: 'geral',
          communityId: comm.id,
          deletedBy: victimPeerId,
          ts: Date.now(),
        },
      });

      expect(deletedEvents).toHaveLength(0);
      const afterSpoof = await bridge.listMessages({
        channelId: 'geral',
        communityId: comm.id,
        limit: 10,
      });
      const stillAlive = afterSpoof.find((m) => m.id === victimMsgId);
      expect(stillAlive?.deleted).toBeFalsy();
      expect(stillAlive?.text).toBe('Mensagem original protegida');

      // 2. Real author sends message-deleted -> accepted and emitted with verified env.fromPeerId
      await handleBus({
        fromPeerId: victimPeerId,
        kind: 'message-deleted',
        payload: {
          id: victimMsgId,
          channelId: 'geral',
          communityId: comm.id,
          deletedBy: 'spoofed-other',
          ts: Date.now(),
        },
      });

      expect(deletedEvents).toHaveLength(1);
      expect(deletedEvents[0]?.id).toBe(victimMsgId);
      expect(deletedEvents[0]?.deletedBy).toBe(victimPeerId);
      await new Promise((r) => setTimeout(r, 10));
      const deletedMsg = await (
        bridge as unknown as { getMessageById: (id: string) => Promise<{ deleted?: boolean; text?: string } | null> }
      ).getMessageById(victimMsgId);
      expect(deletedMsg?.deleted).toBe(true);
      expect(deletedMsg?.text).toBe('');
    } finally {
      await bridge.destroy();
    }
  });

  it('BUG-21: RTCMesh.setExternalRealtimeMediaActive(true) ativa throttling 256 KiB / 64 KiB no FileTransferManager mesmo sem voz/tela WebView2', async () => {
    const mesh = new RTCMesh({
      localPeerId: 'host-z',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('host-z', { voiceChannel: null, screenSharing: true }),
    });

    try {
      expect(mesh.hasActiveRealtimeMedia()).toBe(false);
      mesh.setExternalRealtimeMediaActive(true);
      expect(mesh.hasActiveRealtimeMedia()).toBe(true);

      // Verify FileTransferManager enforces 64 KiB lowWater and <= 256 KiB in-flight buffer under external native broadcast
      const listeners = new Map<string, Set<() => void>>();
      let buffered = 0;
      let maxBuffered = 0;
      let lowThreshold = 0;
      const peerSignals: Record<string, unknown>[] = [];
      const mockDc = {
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
        },
        addEventListener(type: string, fn: () => void) {
          const s = listeners.get(type) ?? new Set();
          s.add(fn);
          listeners.set(type, s);
        },
        removeEventListener(type: string, fn: () => void) {
          listeners.get(type)?.delete(fn);
        },
        send(ab: ArrayBuffer) {
          buffered += ab.byteLength;
          if (buffered > maxBuffered) maxBuffered = buffered;
        },
      };

      const ft = new FileTransferManager({
        getRtc: () =>
          ({
            hasActiveRealtimeMedia: () => mesh.hasActiveRealtimeMedia(),
            getMaxPeerQueueingDelayMs: () => 0,
            ensureFileChannel: async () => mockDc as unknown as RTCDataChannel,
            sendToPeerById: (_pid: string, msg: Record<string, unknown>) => {
              peerSignals.push(msg);
              return true;
            },
          }) as unknown as RTCMesh,
        getLocalPeerId: () => 'host-z',
        getMaxMessageSize: () => 65536,
      });

      const payload = new Uint8Array(640 * 1024);
      ft.registerLocalFile('native-media-file', {
        name: 'native.bin',
        size: payload.byteLength,
        type: 'application/octet-stream',
        slice(start = 0, end = payload.byteLength) {
          return { arrayBuffer: async () => payload.slice(start, end).buffer };
        },
      } as unknown as File);

      const drain = setInterval(() => {
        buffered = Math.max(0, buffered - 128 * 1024);
        if (buffered <= lowThreshold) {
          for (const fn of Array.from(listeners.get('bufferedamountlow') ?? [])) fn();
        }
      }, 2);
      try {
        await ft.handleFileRequest('peer-rx', { fileId: 'native-media-file', transferNumId: 11 });
        await new Promise<void>((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const poll = setInterval(() => {
            if (peerSignals.some((m) => m.type === 'file-eof')) {
              clearInterval(poll);
              resolve();
            } else if (Date.now() > deadline) {
              clearInterval(poll);
              reject(new Error('timeout waiting for file-eof in BUG-21 test'));
            }
          }, 5);
        });
      } finally {
        clearInterval(drain);
        ft.destroy();
      }

      expect(lowThreshold).toBe(64 * 1024);
      expect(maxBuffered).toBeLessThanOrEqual(256 * 1024);

      mesh.setExternalRealtimeMediaActive(false);
      expect(mesh.hasActiveRealtimeMedia()).toBe(false);
    } finally {
      mesh.destroy();
    }
  });

  it('BUG-26: buildNativeScreenMediaStream().stop() encerra audioTrack (WASAPI) além de videoTrack e AudioContext', async () => {
    const audioStopSpy = vi.fn();
    const audioCloseSpy = vi.fn(async () => {});
    const fakeAudioTrack = {
      kind: 'audio',
      id: 'wasapi-audio-1',
      readyState: 'live' as MediaStreamTrackState,
      stop() {
        audioStopSpy();
        this.readyState = 'ended';
      },
    };

    class MockTrackGen {
      kind = 'video';
      readyState: MediaStreamTrackState = 'live';
      contentHint = '';
      writable = { getWriter: () => ({ write: vi.fn(async () => {}), close: vi.fn(async () => {}) }) };
      stop() {
        this.readyState = 'ended';
      }
    }
    class MockVideoFrame {
      close() {}
    }
    class MockStream {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return this.tracks.filter((t) => (t as { kind?: string }).kind === 'audio');
      }
      getVideoTracks() {
        return this.tracks.filter((t) => (t as { kind?: string }).kind === 'video');
      }
    }
    class MockAudioCtx {
      state = 'running';
      onstatechange: (() => void) | null = null;
      resume = vi.fn(async () => {});
      close = audioCloseSpy;
      createMediaStreamDestination() {
        return { stream: { getAudioTracks: () => [fakeAudioTrack] } };
      }
    }
    class MockWS {
      binaryType = 'blob';
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      close = vi.fn();
    }

    (globalThis as Record<string, unknown>).MediaStreamTrackGenerator = MockTrackGen;
    (globalThis as Record<string, unknown>).VideoFrame = MockVideoFrame;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockStream;
    (globalThis as Record<string, unknown>).AudioContext = MockAudioCtx;
    (globalThis as Record<string, unknown>).WebSocket = MockWS;

    const fakeBridge = {
      platform: 'desktop',
      startNativeScreenCapture: vi.fn(async () => ({
        width: 1280,
        height: 720,
        fps: 60,
        backend: 'dxgi',
        hasAudio: true,
        audioSampleRate: 48000,
        audioChannels: 2,
        streamUrl: 'ws://127.0.0.1:43001/?token=bug26',
        pixelFormat: 'nv12' as const,
      })),
      readNativeScreenFrame: vi.fn(async () => new ArrayBuffer(0)),
      stopNativeScreenCapture: vi.fn(async () => {}),
    } as unknown as PlatformBridge;

    let pump: { stop(): void } | null = null;
    const res = await buildNativeScreenMediaStream({
      bridge: fakeBridge,
      preset: { width: 1280, height: 720, frameRate: 60 },
      screenIndex: 0,
      windowHwnd: null,
      includeAudio: true,
      onBeforeStart: () => {},
      onSetPump: (p) => {
        pump = p;
      },
      onCaptureEnded: () => {},
    });

    expect(res.hasAudio).toBe(true);
    expect(pump).not.toBeNull();
    pump!.stop();
    expect(audioStopSpy).toHaveBeenCalledTimes(1);
    expect(fakeAudioTrack.readyState).toBe('ended');
    expect(audioCloseSpy).toHaveBeenCalledTimes(1);
  });

  it('valida contratos estruturais da Rodada #2 (BUG-18 await+sessionId, BUG-19 tombstones, BUG-20 voiceJoinSeq, BUG-22 GTCRN epoch/unload, BUG-23 tray shutdown, BUG-25 AMF Polaris)', () => {
    const ctrl = readUiControllersSource();
    const audioTs = readFileSync(resolve(ROOT, 'packages/core/src/audio.ts'), 'utf8');
    const workerJs = readFileSync(resolve(ROOT, 'public/js/gtcrn-worker.js'), 'utf8');
    const libRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    const encRs = readFileSync(resolve(ROOT, 'apps/desktop/src-tauri/src/native_encoder.rs'), 'utf8');

    // BUG-18
    expect(ctrl).toContain('await stopNativeZeroCopyBroadcast({ notifyPeers: true, stopBackend: true });');
    expect(ctrl).toContain('nativeRtcRemovePeer?.({ peerId, sessionId })');

    // BUG-19
    expect(ctrl).toContain('const pendingDeleteTombstones = new Map<string, string>()');
    expect(ctrl).toContain("trustedAuthor: bridge.platform === 'desktop'");

    // BUG-20
    expect(ctrl).toMatch(/function leaveVoiceChannel[\s\S]{0,160}voiceJoinSeq \+= 1;[\s\S]{0,120}if \(!state\.profile\.voiceChannel\) return;/);

    // BUG-22
    expect(audioTs).toContain('unloadGtcrn(true);');
    expect(workerJs).toContain('const runEpoch = stateEpoch;');
    expect(workerJs).toContain('if (disposed || runEpoch !== stateEpoch)');

    // BUG-23
    expect(libRs).toMatch(/"quit"[\s\S]{0,240}st\.media_bridge\.shutdown\(\);/);

    // BUG-25
    const amfPropCalls = encRs.match(/apply_amf_low_latency_and_bt709_props\(guard\.encoder\);/g) ?? [];
    expect(amfPropCalls.length).toBeGreaterThanOrEqual(2);
  });
});
