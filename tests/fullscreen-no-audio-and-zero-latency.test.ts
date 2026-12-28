import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AudioEngine,
  RTCMesh,
  SCREEN_PRESETS,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';
import { enhanceSdp } from '../packages/core/src/rtc/sdp.ts';
import {
  getScreenPresetConfig,
  migrateAudioDefaults,
  resolveScreenPresetKey,
} from '../packages/ui/src/controllers/storage-device.ts';
import { renderScreenPresetsHtml } from '../packages/ui/src/controllers/voice-stage-renderers.ts';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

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
  _lcStreamId?: string;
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

describe('v2.0.8 P0: 720p-Only Excepcional (zero opções 1080p em presets, SDP, UI e Desktop nativo)', () => {
  it('expõe exclusivamente o preset fast 720p60 (5.0 Mbps, maintain-resolution) e migra chaves legadas ultra/balanced', () => {
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);
    expect(SCREEN_PRESETS.fast).toEqual({
      label: '720p · 60fps (Zero Delay · Qualidade Excepcional)',
      width: 1280,
      height: 720,
      frameRate: 60,
      minFrameRate: 30,
      maxBitrate: 5_000_000,
      degradation: 'maintain-resolution',
    });
    expect(resolveScreenPresetKey('ultra')).toBe('fast');
    expect(resolveScreenPresetKey('balanced')).toBe('fast');
    expect(resolveScreenPresetKey('fast')).toBe('fast');
    expect(resolveScreenPresetKey(null)).toBe('fast');
    expect(getScreenPresetConfig('ultra').height).toBe(720);

    const presetHtml = renderScreenPresetsHtml('ultra');
    expect(presetHtml).toContain('data-preset="fast"');
    expect(presetHtml).toContain('preset-card--single');
    expect(presetHtml).toContain('720p');
    expect(presetHtml).not.toContain('1080p');
  });

  it('remove 1080p da UI (#modal-screen), aplica b=AS:4800 e limita captura nativa a 1280x720@60fps', () => {
    const tpl = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
    const nativeStream = readFileSync(
      resolve(ROOT, 'packages/ui/src/controllers/native-screen-stream.ts'),
      'utf8'
    );
    const screenCaptureRs = readFileSync(
      resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
      'utf8'
    );

    expect(tpl).not.toContain('1080p');
    expect(tpl).toContain('720p · 60fps · Zero Delay · Qualidade excepcional com o menor ms possível');
    expect(tpl).toContain('id="screen-video"');
    expect(tpl).toMatch(/id="screen-video"[^>]*preload="none"/);

    expect(nativeStream).toContain('1280');
    expect(nativeStream).toContain('720');
    expect(screenCaptureRs).toContain('clamp_native_capture_bounds');
    expect(screenCaptureRs).toContain('1280');
    expect(screenCaptureRs).toContain('720');

    const dualSdp = [
      'v=0',
      'o=- 1 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'm=video 9 UDP/TLS/RTP/SAVPF 102',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:102 H264/90000',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      '',
    ].join('\r\n');

    const out = enhanceSdp(dualSdp, true, false);
    const sections = out.split(/\r?\n(?=m=)/);
    const voiceSec = sections.find((s) => s.startsWith('m=audio ')) ?? '';
    const videoSec = sections.find((s) => s.startsWith('m=video ')) ?? '';
    const screenAudioSec = sections.filter((s) => s.startsWith('m=audio '))[1] ?? '';

    expect(voiceSec).toMatch(/^a=ptime:10$/m);
    expect(voiceSec).toMatch(/^a=maxptime:10$/m);
    expect(voiceSec).toContain('stereo=0');
    expect(voiceSec).toContain('useinbandfec=0');

    expect(screenAudioSec).toMatch(/^a=maxptime:10$/m);
    expect(screenAudioSec).toContain('stereo=1');
    expect(screenAudioSec).toContain('sprop-stereo=1');

    expect(videoSec).toContain('x-google-start-bitrate=3000');
    expect(videoSec).toContain('x-google-min-bitrate=600');
    expect(videoSec).toContain('x-google-max-bitrate=5200');
    expect(videoSec).toMatch(/^b=AS:5200$/m);
  });
});

describe('v2.0.8 P0: Voz em Tempo Real (lc_audio_v7 Direct Bypass, AudioContext latencyHint=0, GTCRN SAB 1.05x)', () => {
  const origLocalStorage = globalThis.localStorage;
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  afterEach(() => {
    (globalThis as unknown as { localStorage: Storage }).localStorage = origLocalStorage;
    (globalThis as Record<string, unknown>).window = origWindow;
    if (origNavigator) {
      Object.defineProperty(globalThis, 'navigator', origNavigator);
    }
    vi.restoreAllMocks();
  });

  function installMockStorage(initial: Record<string, string> = {}) {
    const map = new Map<string, string>(Object.entries(initial));
    const storage = {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => {
        map.set(k, String(v));
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      get length() {
        return map.size;
      },
    } as Storage;
    (globalThis as unknown as { localStorage: Storage }).localStorage = storage;
    return map;
  }

  it('migrateAudioDefaults() aplica lc_audio_v7 com Direct Hardware Mic Bypass (ns=0, boost=0, studio=0, preset=fast) em novo perfil e upgrade de v6', () => {
    // 1. Fresh install
    const fresh = installMockStorage();
    migrateAudioDefaults();
    expect(fresh.get('lc_audio_v7')).toBe('1');
    expect(fresh.get('lc_ns_enabled')).toBe('0');
    expect(fresh.get('lc_voice_boost')).toBe('0');
    expect(fresh.get('lc_studio')).toBe('0');
    expect(fresh.get('lc_screen_preset')).toBe('fast');

    // 2. Upgrade from v6 user who had GTCRN/Studio/Ultra enabled
    const upgraded = installMockStorage({
      lc_audio_v4: '1',
      lc_audio_v5: '1',
      lc_audio_v6: '1',
      lc_ns_enabled: '1',
      lc_voice_boost: '1',
      lc_studio: '1',
      lc_screen_preset: 'ultra',
    });
    migrateAudioDefaults();
    expect(upgraded.get('lc_audio_v7')).toBe('1');
    expect(upgraded.get('lc_ns_enabled')).toBe('0');
    expect(upgraded.get('lc_voice_boost')).toBe('0');
    expect(upgraded.get('lc_studio')).toBe('0');
    expect(upgraded.get('lc_screen_preset')).toBe('fast');
  });

  it('AudioEngine.ensureContext() tenta latencyHint=0 no Desktop com fallback seguro para interactive e preserva Mobile', () => {
    const attempts: Array<AudioContextOptions | undefined> = [];
    class RejectZeroHintAudioContext {
      state: AudioContextState = 'running';
      constructor(opts?: AudioContextOptions) {
        attempts.push(opts);
        if (opts && opts.latencyHint === 0) {
          throw new TypeError('latencyHint 0 unsupported on test driver');
        }
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      async resume(): Promise<void> {}
      async close(): Promise<void> {}
    }

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
        maxTouchPoints: 0,
      },
    });
    (globalThis as Record<string, unknown>).window = { AudioContext: RejectZeroHintAudioContext };

    const engine = new AudioEngine();
    const ctx = engine.ensureContext();
    expect(ctx).not.toBeNull();
    expect(attempts).toEqual([
      { latencyHint: 0, sampleRate: 48000 },
      { latencyHint: 'interactive', sampleRate: 48000 },
    ]);
    engine.destroy();

    const workletSrc = readFileSync(resolve(ROOT, 'public/js/gtcrn-worklet.js'), 'utf8');
    expect(workletSrc).toMatch(/prebufTarget\s*=\s*Math\.round\(\s*this\.hopNative\s*\*\s*1\.05\s*\)/);
  });
});

describe('v2.0.8 P0: RTCMesh iceCandidatePoolSize=4, L1T1, 4K→720p downscale, re-pin jitterBufferTarget=0 e browser→monitor strip', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;

  afterEach(() => {
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMS;
    vi.restoreAllMocks();
  });

  it('configura iceCandidatePoolSize=4, L1T1, downscale 4K (scale=3), re-pin receivers pós-SDP/stats e strip de áudio em browser→monitor', async () => {
    const pcConfigs: Array<RTCConfiguration | undefined> = [];
    const createdPcs: MockPC[] = [];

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

    interface MockReceiver {
      track: FakeTrack;
      playoutDelayHint?: number;
      jitterBufferTarget?: number;
    }

    class MockPC {
      signalingState: RTCSignalingState = 'stable';
      connectionState: RTCPeerConnectionState = 'connected';
      iceConnectionState: RTCIceConnectionState = 'connected';
      localDescription: RTCSessionDescription | null = null;
      remoteDescription: RTCSessionDescription | null = null;
      transceivers: Array<{
        mid: string | null;
        sender: MockSender;
        receiver: MockReceiver;
        direction: RTCRtpTransceiverDirection;
        currentDirection: RTCRtpTransceiverDirection | null;
      }> = [];
      customReceivers: MockReceiver[] = [];

      constructor(cfg?: RTCConfiguration) {
        pcConfigs.push(cfg);
        createdPcs.push(this);
      }

      addTrack = vi.fn((track: FakeTrack) => {
        const sender = new MockSender(track);
        const rxTrack = new FakeTrack(track.kind, `rx_${this.transceivers.length}`);
        this.transceivers.push({
          mid: String(this.transceivers.length),
          sender,
          receiver: { track: rxTrack, playoutDelayHint: 0.4, jitterBufferTarget: 400 },
          direction: 'sendrecv',
          currentDirection: 'sendrecv',
        });
        return sender;
      });
      removeTrack = vi.fn((sender: MockSender) => {
        sender.track = null;
      });
      getTransceivers = vi.fn(() => this.transceivers);
      getReceivers = vi.fn(() =>
        this.customReceivers.length > 0 ? this.customReceivers : this.transceivers.map((t) => t.receiver)
      );
      getSenders = vi.fn(() => this.transceivers.map((t) => t.sender));
      createDataChannel = vi.fn((label: string) => ({
        label,
        readyState: 'open',
        send: vi.fn(),
        close: vi.fn(),
        addEventListener: vi.fn(),
      }));
      createOffer = vi.fn(async () => ({
        type: 'offer' as const,
        sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n',
      }));
      createAnswer = vi.fn(async () => ({
        type: 'answer' as const,
        sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=rtpmap:102 H264/90000\r\n',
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

    const screenUpdates: Array<MediaStream | null> = [];
    const mesh = new RTCMesh({
      localPeerId: 'peer-z-impolite',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-z-impolite', { screenSharing: true }),
      onRemoteScreenStream: (_pid, s) => screenUpdates.push(s),
    });

    try {
      const entry = mesh.ensurePeer('peer-a-polite', makeProfile('peer-a-polite', { screenSharing: true }));
      const pc = createdPcs[0]!;
      expect(pcConfigs[0]?.iceCandidatePoolSize).toBe(4);

      // 1. 4K monitor video-only (0 audio tracks) -> L1T1 + scaleResolutionDownBy = 3.0 (3840/1280)
      const uhdTrack = new FakeTrack('video', 'uhd-monitor-1', { width: 3840, height: 2160, frameRate: 60 });
      const uhdStream = new FakeMediaStream([uhdTrack], 'scr-4k-1') as unknown as MediaStream;
      mesh.setLocalScreenStream(uhdStream, 'fast');
      await new Promise((r) => setTimeout(r, 15));

      expect(entry.senders.screenVideo).not.toBeNull();
      expect(entry.senders.screenAudio).toBeNull();
      const enc = (entry.senders.screenVideo as unknown as MockSender).lastParams?.encodings[0] as
        | (RTCRtpEncodingParameters & { scalabilityMode?: string })
        | undefined;
      expect(enc?.scalabilityMode).toBe('L1T1');
      expect(enc?.scaleResolutionDownBy).toBeCloseTo(3.0, 2);
      expect(enc?.maxBitrate).toBe(5_000_000);

      // 2. Stop + restart Full Screen 2x cleanly without stale screenAudio sender
      mesh.setLocalScreenStream(null);
      expect(entry.senders.screenVideo).toBeNull();
      expect(entry.senders.screenAudio).toBeNull();

      const uhdTrack2 = new FakeTrack('video', 'uhd-monitor-2', { width: 3840, height: 2160, frameRate: 60 });
      mesh.setLocalScreenStream(new FakeMediaStream([uhdTrack2], 'scr-4k-2') as unknown as MediaStream, 'fast');
      expect(entry.senders.screenVideo).not.toBeNull();
      expect(entry.senders.screenAudio).toBeNull();

      // 3. Re-pin receiver latency hints to 0 on setRemoteDescription AND on pollAdaptiveCongestion
      const driftedAudioRx: MockReceiver = {
        track: new FakeTrack('audio', 'rx-voice-drift'),
        playoutDelayHint: 0.75,
        jitterBufferTarget: 750,
      };
      pc.customReceivers = [driftedAudioRx];
      await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      expect(driftedAudioRx.playoutDelayHint).toBe(0);
      expect(driftedAudioRx.jitterBufferTarget).toBe(0);

      // Simulate NetEQ drift again, then remote offer/answer re-pins back to 0!
      driftedAudioRx.playoutDelayHint = 0.6;
      driftedAudioRx.jitterBufferTarget = 600;
      pc.signalingState = 'stable';
      await mesh.handleSignal('peer-a-polite', {
        type: 'description',
        description: {
          type: 'offer',
          sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=rtpmap:111 opus/48000/2\r\n',
        },
      });
      expect(driftedAudioRx.playoutDelayHint).toBe(0);
      expect(driftedAudioRx.jitterBufferTarget).toBe(0);

      // 4. Remote browser->monitor surface switch: media-meta drops screenAudioMid -> remoteScreenStream becomes video-only!
      pc.customReceivers = [];
      const remScrVid = new FakeTrack('video', 'rem-scr-v');
      const remScrAud = new FakeTrack('audio', 'rem-scr-a');
      remScrVid._lcStreamId = 'rem-scr-ms';
      remScrAud._lcStreamId = 'rem-scr-ms';
      pc.transceivers = [
        {
          mid: '1',
          sender: new MockSender(new FakeTrack('video', 's1')),
          receiver: { track: remScrVid },
          direction: 'recvonly',
          currentDirection: 'recvonly',
        },
        {
          mid: '2',
          sender: new MockSender(new FakeTrack('audio', 's2')),
          receiver: { track: remScrAud },
          direction: 'recvonly',
          currentDirection: 'recvonly',
        },
      ];
      await mesh.handleSignal('peer-a-polite', {
        type: 'media-meta',
        seq: 10,
        voiceStreamId: null,
        screenStreamId: 'rem-scr-ms',
        screenVideoMid: '1',
        screenAudioMid: '2',
      });
      expect(entry.remoteScreenStream?.getVideoTracks().length).toBe(1);
      expect(entry.remoteScreenStream?.getAudioTracks().length).toBe(1);

      // Remote switches surface from browser tab to monitor -> media-meta clears screenAudioMid
      await mesh.handleSignal('peer-a-polite', {
        type: 'media-meta',
        seq: 11,
        voiceStreamId: null,
        screenStreamId: 'rem-scr-ms',
        screenVideoMid: '1',
        screenAudioMid: null,
      });
      expect(entry.remoteScreenStream?.getVideoTracks().length).toBe(1);
      expect(entry.remoteScreenStream?.getAudioTracks().length).toBe(0);
      expect(screenUpdates.at(-1)?.getAudioTracks().length).toBe(0);
    } finally {
      mesh.destroy();
    }
  });
});

describe('v2.0.8 P0: Tela Inteira 0-Áudio, Guia/Janela Isolada, userActivation Guard & #modal-settings Limpo', () => {
  const appSrc = readUiControllersSource();
  const tplSrc = readFileSync(resolve(ROOT, 'packages/ui/src/template.ts'), 'utf8');
  const rtcSrc = readFileSync(resolve(ROOT, 'packages/core/src/rtc.ts'), 'utf8');

  it('remove opção Tela Inteira Sem Som na Web/Desktop (monitorTypeSurfaces: exclude), mantém Guia/Janela isolada, guard legado pós-captura e fallback userActivation estrito', () => {
    expect(appSrc).not.toContain('suppressLocalAudioPlayback');
    expect(appSrc).not.toContain("displaySurface: 'monitor'");
    expect(appSrc).not.toContain('Tela Inteira (Sem Som)');
    expect(appSrc).not.toContain('Tela Inteira transmite sem som');
    expect(rtcSrc).not.toContain("scalabilityMode = 'L1T2'");
    expect(rtcSrc).toContain("scalabilityMode = 'L1T1'");

    // Web Desktop Tab/Window isolated capture: excludes monitor tab via W3C monitorTypeSurfaces
    expect(appSrc).toContain("monitorTypeSurfaces: 'exclude'");
    expect(appSrc).toContain("systemAudio: 'exclude'");
    expect(appSrc).toContain("windowAudio: 'window'");
    expect(appSrc).toContain("selfBrowserSurface: 'exclude'");
    expect(appSrc).toContain("surfaceSwitching: 'include'");

    // Strict userActivation guard (< 300ms + userActivation.isActive !== false)
    expect(appSrc).toContain('attemptElapsed < 300');
    expect(appSrc).toContain('userActivationActive');
    expect(appSrc).toContain("errName === 'TypeError' || errName === 'OverconstrainedError'");

    // Post-capture & mid-stream legacy monitor audio stripping on Web (safety net for Firefox/Safari)
    // plus universal self-voice mic-track isolation on both Web and Desktop .exe
    expect(appSrc).toContain("const isWebLegacyMonitorSurface = !isNative && vSettings.displaySurface === 'monitor';");
    expect(appSrc).toContain('audio.stripLocalMicTracksFromScreenStream(');
    expect(appSrc).toContain("videoTrack.addEventListener('configurationchange', checkSurfaceSwitch);");
    expect(appSrc).toContain("audioEl.preload = 'none';");
  });

  it('esconde seções avançadas em #modal-settings preservando IDs no DOM, scrollspy limpo e Créditos do Richard visíveis', () => {
    expect(tplSrc).toContain('Perfil, aparência e áudio em tempo real');

    // All settings nav pills removed in v2.0.10 (clean direct scroll in #modal-settings)
    expect(tplSrc).not.toContain('id="settings-nav"');
    expect(tplSrc).not.toContain('class="settings-nav-pill');

    // Hidden sections (audio toggle-group, gtcrn, system, P2P footer)
    expect(tplSrc).toMatch(/<div class="toggle-group hidden"\s+hidden\s+aria-hidden="true">/);
    expect(tplSrc).toMatch(/id="settings-sec-gtcrn"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tplSrc).toMatch(/id="settings-sec-system"[^>]*class="[^"]*\bhidden\b[^"]*"\s+hidden\s+aria-hidden="true"/);
    expect(tplSrc).toMatch(/<div class="settings-section-footer hidden"\s+hidden\s+aria-hidden="true">/);

    // IDs preserved in DOM for zero JS breakage
    for (const id of ['opt-voice-boost', 'opt-studio', 'opt-sfx', 'opt-ns-enabled', 'btn-mic-test', 'opt-perf-mode', 'btn-pwa-install', 'btn-settings-diag']) {
      expect(tplSrc).toContain(`id="${id}"`);
    }

    // Richard credits remain 100% visible (NOT hidden)
    expect(tplSrc).toMatch(/<section id="settings-credits" class="settings-card credits-card"/);
    expect(tplSrc).toContain('@richard.ittou');
    expect(tplSrc).toContain('https://www.instagram.com/richard.ittou/');

    // Scrollspy limited to the 3 visible sections
    expect(appSrc).toMatch(
      /const sectionIds = \[\s*'settings-sec-profile',\s*'settings-sec-appearance',\s*'settings-sec-audio',\s*\];/
    );
  });
});
