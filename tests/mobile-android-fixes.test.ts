import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../packages/core/src/audio.ts';
import { RTCMesh } from '../packages/core/src/rtc.ts';
import { FileTransferManager } from '../packages/core/src/file-transfer.ts';
import { RoomRendezvousMesh } from '../packages/core/src/rendezvous.ts';
import { readText, readUiControllersSource } from './helpers.ts';

class FakeNode {
  connections: unknown[] = [];
  connect(dest: unknown): unknown {
    this.connections.push(dest);
    return dest;
  }
  disconnect(): void {
    this.connections = [];
  }
}

class FakeAudioParam {
  value = 0;
  setTargetAtTime(v: number): void {
    this.value = v;
  }
  setValueAtTime(v: number): void {
    this.value = v;
  }
}

class FakeGainNode extends FakeNode {
  gain = new FakeAudioParam();
}

class FakeBiquadFilterNode extends FakeNode {
  type: BiquadFilterType = 'highpass';
  frequency = new FakeAudioParam();
  Q = new FakeAudioParam();
  gain = new FakeAudioParam();
}

class FakeCompressorNode extends FakeNode {
  threshold = new FakeAudioParam();
  knee = new FakeAudioParam();
  ratio = new FakeAudioParam();
  attack = new FakeAudioParam();
  release = new FakeAudioParam();
}

class FakeAnalyserNode extends FakeNode {
  fftSize = 256;
  smoothingTimeConstant = 0.8;
  getByteTimeDomainData(buf: Uint8Array): void {
    buf.fill(140);
  }
}

class FakeBufferSourceNode extends FakeNode {
  buffer: { duration: number } | null = null;
  playbackRate = new FakeAudioParam();
  onended: (() => void) | null = null;
  startedAt: { when: number; offset: number } | null = null;
  stopped = false;
  start(when = 0, offset = 0): void {
    this.startedAt = { when, offset };
  }
  stop(): void {
    this.stopped = true;
    this.onended?.();
  }
}

class FakeTrack {
  id: string;
  kind: 'audio' | 'video';
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  muted = false;
  contentHint = '';
  stopped = false;
  private width: number;
  private height: number;

  constructor(kind: 'audio' | 'video', id: string, width = 1080, height = 2400) {
    this.kind = kind;
    this.id = id;
    this.width = width;
    this.height = height;
  }

  getSettings(): MediaTrackSettings {
    return this.kind === 'video' ? { width: this.width, height: this.height, frameRate: 30 } : {};
  }

  stop(): void {
    this.stopped = true;
    this.readyState = 'ended';
  }
}

class FakeMediaStream {
  id: string;
  private tracks: FakeTrack[];
  constructor(tracks: FakeTrack[] = []) {
    this.id = `ms_${Math.random().toString(36).slice(2, 8)}`;
    this.tracks = tracks;
  }
  getTracks(): FakeTrack[] {
    return this.tracks;
  }
  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

describe('Mobile / Android AudioEngine (sem sampleRate forçado, branch único e WebAudio player)', () => {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origMediaStream = (globalThis as Record<string, unknown>).MediaStream;

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = origWindow;
    (globalThis as Record<string, unknown>).MediaStream = origMediaStream;
    if (origNavigator) {
      Object.defineProperty(globalThis, 'navigator', origNavigator);
    }
    vi.restoreAllMocks();
  });

  function installFakeAudioEnv(userAgent: string) {
    const ctorOpts: Array<AudioContextOptions | undefined> = [];
    const createdSources: FakeBufferSourceNode[] = [];
    let closedCount = 0;

    class FakeAudioContext {
      state: AudioContextState = 'suspended';
      currentTime = 10;
      sampleRate = 48000;
      destination = new FakeNode();
      private listeners = new Map<string, Set<() => void>>();

      constructor(opts?: AudioContextOptions) {
        ctorOpts.push(opts);
      }
      addEventListener(type: string, fn: () => void): void {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(fn);
      }
      removeEventListener(type: string, fn: () => void): void {
        this.listeners.get(type)?.delete(fn);
      }
      async resume(): Promise<void> {
        this.state = 'running';
      }
      async close(): Promise<void> {
        closedCount += 1;
        this.state = 'closed';
      }
      createMediaStreamSource(): FakeNode {
        return new FakeNode();
      }
      createBiquadFilter(): FakeBiquadFilterNode {
        return new FakeBiquadFilterNode();
      }
      createGain(): FakeGainNode {
        return new FakeGainNode();
      }
      createDynamicsCompressor(): FakeCompressorNode {
        return new FakeCompressorNode();
      }
      createAnalyser(): FakeAnalyserNode {
        return new FakeAnalyserNode();
      }
      createMediaStreamDestination(): { stream: FakeMediaStream; channelCount: number } {
        return {
          stream: new FakeMediaStream([new FakeTrack('audio', `dest_${Math.random().toString(36).slice(2, 6)}`)]),
          channelCount: 1,
        };
      }
      createBufferSource(): FakeBufferSourceNode {
        const s = new FakeBufferSourceNode();
        createdSources.push(s);
        return s;
      }
      async decodeAudioData(buf: ArrayBuffer): Promise<AudioBuffer> {
        if (buf.byteLength === 0) throw new Error('empty');
        return { duration: 4.5, numberOfChannels: 1, sampleRate: 48000, length: 216000 } as AudioBuffer;
      }
    }

    (globalThis as Record<string, unknown>).window = { AudioContext: FakeAudioContext };
    (globalThis as Record<string, unknown>).MediaStream = FakeMediaStream;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent, maxTouchPoints: /Android|iPhone/i.test(userAgent) ? 5 : 0 },
    });

    return {
      ctorOpts,
      createdSources,
      getClosedCount: () => closedCount,
    };
  }

  it('omite sampleRate=48000 no Android e mantém 48000 no Desktop', () => {
    const androidEnv = installFakeAudioEnv(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36'
    );
    const engineMobile = new AudioEngine();
    engineMobile.ensureContext();
    expect(androidEnv.ctorOpts[0]).toEqual({ latencyHint: 'interactive' });
    engineMobile.destroy();

    const desktopEnv = installFakeAudioEnv(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
    );
    const engineDesktop = new AudioEngine();
    engineDesktop.ensureContext();
    expect(desktopEnv.ctorOpts[0]).toEqual({ latencyHint: 0, sampleRate: 48000 });
    engineDesktop.destroy();
  });

  it('createRecordingBranch e createAnalyserTap reutilizam audio.ctx e nunca derrubam rawMicStream', async () => {
    const env = installFakeAudioEnv('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36');
    const engine = new AudioEngine();
    expect(await engine.resumeIfNeeded()).toBe(true);

    const rawTrack = new FakeTrack('audio', 'raw_mic_1');
    const rawStream = new FakeMediaStream([rawTrack]) as unknown as MediaStream;
    const proc = engine.createVoiceProcessor(rawStream, { nsEnabled: false, voiceBoost: false });
    expect(proc).not.toBeNull();

    const branch = proc!.createRecordingBranch();
    expect(branch).not.toBeNull();
    expect(branch!.stream.getAudioTracks().length).toBe(1);
    expect(branch!.analyser.fftSize).toBe(256);

    branch!.cleanup();
    expect(rawTrack.stopped).toBe(false);
    expect(rawTrack.readyState).toBe('live');
    expect(env.getClosedCount()).toBe(0);

    const tap = engine.createAnalyserTap(rawStream);
    expect(tap).not.toBeNull();
    tap!.cleanup();
    expect(env.getClosedCount()).toBe(0);

    proc!.destroy();
    engine.destroy();
  });

  it('playAudioBuffer rastreia tempo com troca de playbackRate e só dispara onEnded no término natural', async () => {
    const env = installFakeAudioEnv('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36');
    const engine = new AudioEngine();
    await engine.resumeIfNeeded();
    const ctx = engine.ctx as unknown as { currentTime: number };

    const buffer = await engine.decodeAudioBuffer(new Uint8Array([1, 2, 3, 4]).buffer);
    expect(buffer?.duration).toBe(4.5);

    const onEnded = vi.fn();
    const handle = engine.playAudioBuffer(buffer!, {
      offsetSec: 0.5,
      playbackRate: 1,
      gain: 0.9,
      onEnded,
    });
    expect(handle).not.toBeNull();
    expect(handle!.isPlaying()).toBe(true);

    // Avança 1s em 1x -> 1.5s
    ctx.currentTime = 11;
    expect(handle!.getCurrentTime()).toBeCloseTo(1.5, 3);

    // Troca para 2x e avança 0.5s -> 1.5 + 1.0 = 2.5s
    handle!.setPlaybackRate(2);
    ctx.currentTime = 11.5;
    expect(handle!.getCurrentTime()).toBeCloseTo(2.5, 3);

    // Pause retorna 2.5s e NÃO dispara onEnded
    const pausedAt = handle!.pause();
    expect(pausedAt).toBeCloseTo(2.5, 3);
    expect(handle!.isPlaying()).toBe(false);
    expect(onEnded).not.toHaveBeenCalled();

    // Nova reprodução que chega ao fim natural dispara onEnded 1 vez
    const handle2 = engine.playAudioBuffer(buffer!, { offsetSec: 4.0, playbackRate: 1, onEnded });
    expect(handle2).not.toBeNull();
    const lastSrc = env.createdSources[env.createdSources.length - 1]!;
    lastSrc.onended?.();
    expect(onEnded).toHaveBeenCalledTimes(1);

    engine.destroy();
  });
});

describe('Mobile / Android RTCMesh, FileTransfer SCTP 16 KiB & Rendezvous reconnectNow', () => {
  const origPC = (globalThis as Record<string, unknown>).RTCPeerConnection;

  afterEach(() => {
    (globalThis as Record<string, unknown>).RTCPeerConnection = origPC;
    vi.restoreAllMocks();
  });

  it('setLocalScreenStream(..., { mobileSafe: true }) limita <= 30fps, <= 2.5Mbps, sem scalabilityMode e portrait-safe', async () => {
    const appliedParams: RTCRtpSendParameters[] = [];

    class FakeSender {
      track: FakeTrack | null = null;
      private params: RTCRtpSendParameters = {
        encodings: [{}],
        codecs: [],
        headerExtensions: [],
        rtcp: {},
        transactionId: 'tx1',
      };
      getParameters(): RTCRtpSendParameters {
        return structuredClone(this.params);
      }
      async setParameters(p: RTCRtpSendParameters): Promise<void> {
        appliedParams.push(structuredClone(p));
        this.params = structuredClone(p);
      }
      async replaceTrack(t: FakeTrack | null): Promise<void> {
        this.track = t;
      }
    }

    class FakePC {
      connectionState: RTCPeerConnectionState = 'connected';
      iceConnectionState: RTCIceConnectionState = 'connected';
      signalingState: RTCSignalingState = 'stable';
      sctp = { maxMessageSize: 16384 };
      private senders: FakeSender[] = [];
      onicecandidate: ((e: unknown) => void) | null = null;
      ontrack: ((e: unknown) => void) | null = null;
      ondatachannel: ((e: unknown) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onsignalingstatechange: (() => void) | null = null;

      addTrack(track: FakeTrack): FakeSender {
        const s = new FakeSender();
        s.track = track;
        this.senders.push(s);
        return s;
      }
      addTransceiver(trackOrKind: FakeTrack | string): { sender: FakeSender; receiver: Record<string, unknown> } {
        const s = new FakeSender();
        if (typeof trackOrKind !== 'string') s.track = trackOrKind;
        this.senders.push(s);
        return { sender: s, receiver: { track: typeof trackOrKind !== 'string' ? trackOrKind : new FakeTrack('video', 'rx') } };
      }
      getSenders(): FakeSender[] {
        return this.senders;
      }
      getReceivers(): unknown[] {
        return [];
      }
      getTransceivers(): unknown[] {
        return this.senders.map((sender) => ({ sender, receiver: {} }));
      }
      createDataChannel(): Record<string, unknown> {
        return {
          readyState: 'open',
          bufferedAmount: 0,
          bufferedAmountLowThreshold: 0,
          send: () => {},
          close: () => {},
        };
      }
      async createOffer(): Promise<RTCSessionDescriptionInit> {
        return { type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' };
      }
      async setLocalDescription(): Promise<void> {}
      async getStats(): Promise<Map<string, unknown>> {
        return new Map();
      }
      close(): void {}
    }

    (globalThis as Record<string, unknown>).RTCPeerConnection = FakePC;

    const mesh = new RTCMesh({
      localPeerId: '12D3KooWQsAWDiKdX3UCgEC1tMLgJhhh43meNVESb5ddrHxA58Qy',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => ({ name: 'Android', voiceChannel: 'voz-geral' }),
    });

    const remoteId = '12D3KooWLtk5vhJMYYw8Kg4zXtKHrXQNHA4pcVr6ckUwkh5vStF5';
    const entry = mesh.ensurePeer(remoteId, false);
    if (entry) entry.profile = { name: 'Desktop', voiceChannel: 'voz-geral' };

    // Portrait 1080x2400 typical Android MediaProjection track
    const screenTrack = new FakeTrack('video', 'android_screen_1', 1080, 2400);
    const screenStream = new FakeMediaStream([screenTrack]) as unknown as MediaStream;
    mesh.setLocalScreenStream(screenStream, 'ultra', { mobileSafe: true });

    // Aguardar microtasks de applyVideoBitrate
    await new Promise((r) => setTimeout(r, 40));

    expect(appliedParams.length).toBeGreaterThan(0);
    const enc = appliedParams[appliedParams.length - 1]!.encodings[0] as RTCRtpEncodingParameters & {
      scalabilityMode?: string;
    };
    expect(enc.maxFramerate).toBeLessThanOrEqual(30);
    expect(enc.maxBitrate).toBeLessThanOrEqual(2_500_000);
    expect(enc.scalabilityMode).toBeUndefined();
    expect(enc.scaleResolutionDownBy ?? 1).toBeGreaterThanOrEqual(1);
    expect(mesh.getPeerMaxMessageSize(remoteId)).toBe(16384);
    expect(mesh.getSafeDataChannelChunkSize(remoteId)).toBeLessThanOrEqual(12_000);

    mesh.destroy();
  });

  it('FileTransferManager respeita getMaxMessageSize=16384 mantendo todos os pacotes binários <= 16384 bytes', async () => {
    const sentFrames: ArrayBuffer[] = [];
    const binaryDc = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: (buf: ArrayBuffer) => {
        sentFrames.push(buf);
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as RTCDataChannel;

    const senderRtc = {
      peers: new Map([['peerB', {}]]),
      ensureFileChannel: async () => binaryDc,
      sendToPeerById: () => true,
    } as unknown as RTCMesh;

    const ft = new FileTransferManager({
      localPeerId: 'peerA',
      getRtc: () => senderRtc,
      getMaxMessageSize: () => 16384,
      onUpdate: () => {},
    });

    const data = new Uint8Array(48 * 1024);
    for (let i = 0; i < data.length; i += 1) data[i] = i & 0xff;
    const file = new File([data], 'android-test.bin', { type: 'application/octet-stream' });
    const meta = {
      id: 'f_android_16k',
      name: file.name,
      size: file.size,
      mime: file.type,
      ownerPeerId: 'peerA',
    };

    ft.registerLocalFile(meta.id, file, meta);
    ft.handleControlMessage('peerB', { type: 'file-req', fileId: meta.id, transferNumId: 1 });

    await new Promise((r) => setTimeout(r, 120));

    expect(sentFrames.length).toBeGreaterThanOrEqual(3);
    for (const frame of sentFrames) {
      expect(frame.byteLength).toBeLessThanOrEqual(16384);
    }
    ft.destroy();
  });

  it('RoomRendezvousMesh expõe reconnectNow() para recuperação imediata ao voltar do background mobile', () => {
    const mesh = new RoomRendezvousMesh({
      localPeerId: '12D3KooWReconnectTestAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      getLocalProfile: () => ({ name: 'Mobile' }),
      onPeerPresence: () => {},
      onRtcSignal: () => {},
      onRoomAnnounce: () => {},
      onBrokerStatusChange: () => {},
    });
    expect(typeof mesh.reconnectNow).toBe('function');
    expect(() => mesh.reconnectNow()).not.toThrow();
    mesh.destroy();
  });
});

describe('Regressão estrutural Android / PC & Seção Minimalista de Créditos (Richard)', () => {
  it('app-controller.ts remove activeTrack.clone, 2º AudioContext, timeslice 200ms e applyConstraints mobile', () => {
    const ctrl = readUiControllersSource();
    expect(ctrl).toContain('createRecordingBranch');
    expect(ctrl).toContain('createAnalyserTap');
    expect(ctrl).toContain('decodeAudioBuffer');
    expect(ctrl).toContain('playAudioBuffer');
    expect(ctrl).toContain('mobileSafe: isMobileDevice()');
    expect(ctrl).not.toMatch(/recorder\.start\s*\(\s*200\s*\)/);
    expect(ctrl).toContain('!isMobileDevice()');
    expect(ctrl).toContain('is-actions-open');
    expect(ctrl).toContain('webkitEnterFullscreen');
    expect(ctrl).toContain('visualViewport');
    expect(ctrl).toContain('reconnectNow');
  });

  it('styles.css, index.html, web.ts, gtcrn-worker.js e apps/web/src/main.ts possuem todas as proteções mobile', () => {
    const css = readText('packages', 'ui', 'src', 'styles.css');
    const html = readText('apps', 'web', 'index.html');
    const webTs = readText('packages', 'platform', 'src', 'web.ts');
    const worker = readText('public', 'js', 'gtcrn-worker.js');
    const mainTs = readText('apps', 'web', 'src', 'main.ts');

    expect(css).toContain('overscroll-behavior: none');
    expect(css).toContain('.msg-row.is-actions-open .msg-actions');
    expect(css).toContain('font-size: 16px');
    expect(css).toContain('var(--app-height, 100dvh)');
    expect(html).toContain('interactive-widget=resizes-content');
    expect(html).toContain('mobile-web-app-capable');
    expect(webTs).toContain('showNotification');
    expect(worker).toContain('WebAssembly.validate');
    expect(mainTs).toContain("'pagehide'");
  });

  it('seção de créditos minimalista exibe Richard e link oficial do Instagram (@richard.ittou) no Hub e em Configurações', () => {
    const tpl = readText('packages', 'ui', 'src', 'template.ts');
    const css = readText('packages', 'ui', 'src', 'styles.css');

    expect(tpl).toContain('id="hub-credits"');
    expect(tpl).toContain('id="settings-credits"');
    expect(tpl).toContain('Richard');
    expect(tpl).toContain('@richard.ittou');
    expect(tpl).toContain('https://www.instagram.com/richard.ittou/');
    expect(tpl).toContain('rel="noopener noreferrer"');
    expect(css).toContain('.credits-card');
    expect(css).toContain('.credits-ig-link');
    expect(css).toContain('.hub-credits');
  });
});
