import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AudioEngine } from '../packages/core/src/audio.js';
import { RTCMesh, type RTCPeerProfile } from '../packages/core/src/rtc.js';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

class MockAudioParam {
  value = 0;
  cancelScheduledValues = vi.fn();
  setValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  linearRampToValueAtTime = vi.fn((v: number) => {
    this.value = v;
  });
  setTargetAtTime = vi.fn((v: number) => {
    this.value = v;
  });
}

class MockAudioNode {
  readonly label: string;
  readonly connections = new Set<MockAudioNode>();
  channelCount = 1;
  gain = new MockAudioParam();
  frequency = new MockAudioParam();
  Q = new MockAudioParam();
  threshold = new MockAudioParam();
  knee = new MockAudioParam();
  ratio = new MockAudioParam();
  attack = new MockAudioParam();
  release = new MockAudioParam();
  type = 'lowpass';
  curve: Float32Array | null = null;
  oversample: OverSampleType = 'none';
  fftSize = 256;
  smoothingTimeConstant = 0.5;
  stream?: MediaStream;

  constructor(label: string) {
    this.label = label;
  }

  connect(dest: MockAudioNode): MockAudioNode {
    this.connections.add(dest);
    return dest;
  }

  disconnect(dest?: MockAudioNode): void {
    if (dest) this.connections.delete(dest);
    else this.connections.clear();
  }
}

class MockMediaStreamTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  contentHint = '';
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }

  addEventListener(type: string, cb: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  stop(): void {
    this.readyState = 'ended';
  }
}

class MockMediaStream {
  readonly id: string;
  private tracks: MockMediaStreamTrack[];

  constructor(
    tracks: MockMediaStreamTrack[] = [],
    id = `ms_${Math.random().toString(36).slice(2)}`
  ) {
    this.id = id;
    this.tracks = [...tracks];
  }

  getTracks(): MockMediaStreamTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): MockMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): MockMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  addTrack(t: MockMediaStreamTrack): void {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }

  removeTrack(t: MockMediaStreamTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

class MockAudioContext {
  state: AudioContextState = 'running';
  currentTime = 1.0;
  readonly destination = new MockAudioNode('ctx.destination');
  readonly createdNodes: MockAudioNode[] = [];
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  resume = vi.fn(async () => {
    this.state = 'running';
  });

  private track(node: MockAudioNode): MockAudioNode {
    this.createdNodes.push(node);
    return node;
  }

  createMediaStreamSource(_stream: MediaStream): MockAudioNode {
    return this.track(new MockAudioNode('MediaStreamSource'));
  }
  createBiquadFilter(): MockAudioNode {
    return this.track(new MockAudioNode('BiquadFilter'));
  }
  createGain(): MockAudioNode {
    return this.track(new MockAudioNode('Gain'));
  }
  createWaveShaper(): MockAudioNode {
    return this.track(new MockAudioNode('WaveShaper'));
  }
  createDynamicsCompressor(): MockAudioNode {
    return this.track(new MockAudioNode('DynamicsCompressor'));
  }
  createAnalyser(): MockAudioNode {
    return this.track(new MockAudioNode('Analyser'));
  }
  createMediaStreamDestination(): MockAudioNode {
    const node = this.track(new MockAudioNode('MediaStreamDestination'));
    node.stream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', `dest_track_${this.createdNodes.length}`)],
      `dest_stream_${this.createdNodes.length}`
    ) as unknown as MediaStream;
    return node;
  }

  hasAnyPathToDestination(): boolean {
    return this.createdNodes.some((n) => n.connections.has(this.destination));
  }
}

function makeProfile(peerId: string, patch: Partial<RTCPeerProfile> = {}): RTCPeerProfile {
  return {
    peerId,
    name: peerId,
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voz-1',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
    ...patch,
  };
}

describe('Root Cause #1 & #5: AudioEngine local-track ref-counting, 0 ms sync setMicTest(false) & suspended-ctx guard', () => {
  let mockCtx: MockAudioContext;
  const origWindow = globalThis.window;
  const origMediaStream = globalThis.MediaStream;

  beforeEach(() => {
    mockCtx = new MockAudioContext();
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      AudioContext: function () {
        return mockCtx;
      },
    };
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
  });

  afterEach(() => {
    (globalThis as unknown as { window: unknown }).window = origWindow;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
  });

  it('tracks overlapping local stream owners via ref-count and blocks self-voice across raw, processed, recording & external streams', () => {
    const engine = new AudioEngine();
    const rawTrack = new MockMediaStreamTrack('audio', 'local-raw-1');
    const rawStream = new MockMediaStream([rawTrack], 'raw-s1') as unknown as MediaStream;
    const screenAudioTrack = new MockMediaStreamTrack('audio', 'local-screen-aud-1');
    const screenStream = new MockMediaStream(
      [screenAudioTrack],
      'local-scr-1'
    ) as unknown as MediaStream;
    const remoteStream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', 'remote-aud-1')],
      'rem-s1'
    ) as unknown as MediaStream;

    const proc = engine.createVoiceProcessor(rawStream, { nsEnabled: false });
    expect(proc).not.toBeNull();
    expect(engine.isLocalStream(rawStream)).toBe(true);
    expect(engine.isLocalStream(remoteStream)).toBe(false);

    // Overlapping registration of the same raw stream: releasing one owner MUST keep track marked local
    const unregExtraRaw = engine.registerLocalTrackIds(rawStream);
    unregExtraRaw();
    unregExtraRaw(); // idempotent double-release must not underflow refcount
    expect(engine.isLocalStream(rawStream)).toBe(true);

    // External local stream (e.g. screen share audio or fallback recording mic)
    const unregScreen = engine.registerLocalTrackIds(screenStream);
    expect(engine.isLocalStream(screenStream)).toBe(true);
    expect(engine.attachRemoteVoice('peer-x', screenStream, 1.5)).toEqual({
      routedViaWebAudio: false,
      hasNode: false,
    });
    unregScreen();
    expect(engine.isLocalStream(screenStream)).toBe(false);

    // Recording branch tracks are registered locally and cleared on branch cleanup
    const branch = proc!.createRecordingBranch();
    expect(branch).not.toBeNull();
    expect(engine.isLocalStream(branch!.stream)).toBe(true);
    expect(engine.attachRemoteVoice('peer-x', branch!.stream, 1.5)).toEqual({
      routedViaWebAudio: false,
      hasNode: false,
    });
    branch!.cleanup();
    expect(engine.isLocalStream(branch!.stream)).toBe(false);

    proc!.destroy();
    expect(engine.isLocalStream(rawStream)).toBe(false);
    engine.destroy();
  });

  it('disconnects sidetone synchronously in 0 ms on setMicTest(false) without waiting on any timer', () => {
    const engine = new AudioEngine();
    const rawStream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', 'mic-sync-1')],
      'raw-sync-1'
    ) as unknown as MediaStream;

    const proc = engine.createVoiceProcessor(rawStream, { nsEnabled: false });
    expect(proc).not.toBeNull();
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    proc!.setMicTest(true);
    expect(proc!.isMicTestEnabled()).toBe(true);
    expect(mockCtx.hasAnyPathToDestination()).toBe(true);

    // Immediately after setMicTest(false), ZERO path to ctx.destination (no 25 ms timer window!)
    proc!.setMicTest(false);
    expect(proc!.isMicTestEnabled()).toBe(false);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);
    expect(proc!.isDirectBypassActive()).toBe(true);

    proc!.destroy();
    engine.destroy();
  });

  it('refuses to leave a dormant remote WebAudio node attached when AudioContext is suspended', () => {
    const engine = new AudioEngine();
    mockCtx.state = 'suspended';
    mockCtx.resume = vi.fn(async () => {
      // keep suspended (autoplay blocked)
    });
    const remoteStream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', 'rem-susp-1')],
      'rem-susp-stream'
    ) as unknown as MediaStream;

    const res = engine.attachRemoteVoice('peer-susp', remoteStream, 1.8);
    expect(res).toEqual({ routedViaWebAudio: false, hasNode: false });
    expect(engine.remoteNodes.size).toBe(0);
    expect(mockCtx.hasAnyPathToDestination()).toBe(false);

    // Once running, attaches cleanly using zero-lookahead WaveShaper
    mockCtx.state = 'running';
    const resRunning = engine.attachRemoteVoice('peer-susp', remoteStream, 1.8);
    expect(resRunning).toEqual({ routedViaWebAudio: true, hasNode: true });
    expect(engine.remoteNodes.size).toBe(1);

    engine.detachRemoteVoice('peer-susp');
    expect(engine.remoteNodes.size).toBe(0);
    engine.destroy();
  });
});

describe('Root Cause #2: RTCMesh anti-self-peer, replaceTrack boundStreamIds stability & mid audio exclusivity', () => {
  const origMediaStream = globalThis.MediaStream;
  const origRTCPeerConnection = globalThis.RTCPeerConnection;

  beforeEach(() => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
  });

  afterEach(() => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection =
      origRTCPeerConnection;
  });

  it('hard-guards ensurePeer() against creating an RTCPeerConnection to localPeerId', () => {
    const mesh = new RTCMesh({
      localPeerId: 'peer-self',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-self'),
    });

    expect(() => mesh.ensurePeer('peer-self')).toThrow(/localPeerId/);
    expect(() => mesh.ensurePeer('')).toThrow(/localPeerId/);
    expect(mesh.peers.size).toBe(0);
    mesh.destroy();
  });

  it('preserves boundStreamIds across replaceTrack (Direct Bypass <-> Processed) and transmits authoritative mids', async () => {
    const sentMeta: Array<Record<string, unknown>> = [];

    class FakeSender {
      track: MockMediaStreamTrack | null;
      replaceTrack = vi.fn(async (next: MockMediaStreamTrack | null) => {
        this.track = next;
      });
      getParameters = vi.fn(() => ({ encodings: [{}] }));
      setParameters = vi.fn(async () => {});
      constructor(track: MockMediaStreamTrack) {
        this.track = track;
      }
    }

    const fakeTransceivers: Array<{ mid: string | null; sender: FakeSender; receiver: unknown; currentDirection: string }> = [];

    class FakePC {
      signalingState = 'stable';
      connectionState = 'connected';
      iceConnectionState = 'connected';
      localDescription = null;
      remoteDescription = null;
      addTrack = vi.fn((track: MockMediaStreamTrack) => {
        const sender = new FakeSender(track);
        fakeTransceivers.push({
          mid: String(fakeTransceivers.length),
          sender,
          receiver: {},
          currentDirection: 'sendrecv',
        });
        return sender;
      });
      removeTrack = vi.fn();
      getTransceivers = vi.fn(() => fakeTransceivers);
      getReceivers = vi.fn(() => []);
      getSenders = vi.fn(() => fakeTransceivers.map((t) => t.sender));
      createDataChannel = vi.fn(() => ({
        readyState: 'open',
        send: vi.fn((raw: string) => {
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (parsed.type === 'media-meta') sentMeta.push(parsed);
          } catch {
            // ignore
          }
        }),
        close: vi.fn(),
        addEventListener: vi.fn(),
      }));
      close = vi.fn();
    }

    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePC;

    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-a'),
    });

    const entry = mesh.ensurePeer('peer-b', makeProfile('peer-b'));
    // Force DC open so sendMediaMetaToPeer writes directly into sentMeta
    entry.dc = {
      readyState: 'open',
      send: (raw: string) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.type === 'media-meta') sentMeta.push(parsed);
      },
      close: () => {},
    } as unknown as RTCDataChannel;

    // 1. Initial raw mic stream (Direct Bypass)
    const rawStream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', 'raw-mic-track')],
      'stream-raw-initial'
    ) as unknown as MediaStream;
    mesh.setLocalVoiceStream(rawStream);

    expect(entry.boundStreamIds.voiceAudio).toBe('stream-raw-initial');
    expect(sentMeta.length).toBeGreaterThanOrEqual(1);
    const firstMeta = sentMeta[sentMeta.length - 1]!;
    expect(firstMeta.voiceStreamId).toBe('stream-raw-initial');
    expect(firstMeta.voiceMid).toBe('0');

    // 2. Switch to processed WebAudio stream (DIFFERENT stream.id, triggers sender.replaceTrack!)
    const procStream = new MockMediaStream(
      [new MockMediaStreamTrack('audio', 'proc-mic-track')],
      'stream-webaudio-processed'
    ) as unknown as MediaStream;
    mesh.setLocalVoiceStream(procStream);

    // CRITICAL: boundStreamIds & media-meta voiceStreamId MUST stay 'stream-raw-initial' (matching SDP msid!)
    expect(entry.boundStreamIds.voiceAudio).toBe('stream-raw-initial');
    const secondMeta = sentMeta[sentMeta.length - 1]!;
    expect(secondMeta.voiceStreamId).toBe('stream-raw-initial');
    expect(secondMeta.voiceMid).toBe('0');

    mesh.destroy();
  });

  it('guarantees strict audio track exclusivity between remoteVoiceStream and remoteScreenStream under mid & streamId reclassification', () => {
    const voiceUpdates: Array<MediaStream | null> = [];
    const screenUpdates: Array<MediaStream | null> = [];

    const mesh = new RTCMesh({
      localPeerId: 'peer-rx',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-rx'),
      onRemoteVoiceStream: (_pid, s) => voiceUpdates.push(s),
      onRemoteScreenStream: (_pid, s) => screenUpdates.push(s),
    });

    const voiceTrack = new MockMediaStreamTrack('audio', 'tx-voice-1');
    const screenVideoTrack = new MockMediaStreamTrack('video', 'tx-scr-vid-1');
    const screenAudioTrack = new MockMediaStreamTrack('audio', 'tx-scr-aud-1');

    const voiceStreamObj = new MockMediaStream([voiceTrack], 'ms-voice-0');
    const screenStreamObj = new MockMediaStream([screenVideoTrack, screenAudioTrack], 'ms-screen-0');

    const rVoice = { track: voiceTrack };
    const rScreenVid = { track: screenVideoTrack };
    const rScreenAud = { track: screenAudioTrack };

    const fakePc = {
      getReceivers: () => [rVoice, rScreenVid, rScreenAud],
      getTransceivers: () => [
        { mid: '0', receiver: rVoice, currentDirection: 'recvonly' },
        { mid: '1', receiver: rScreenVid, currentDirection: 'recvonly' },
        { mid: '2', receiver: rScreenAud, currentDirection: 'recvonly' },
      ],
    };

    const fakeEntry = {
      peerId: 'peer-tx',
      pc: fakePc,
      profile: makeProfile('peer-tx', { screenSharing: true }),
      remoteMeta: {
        voiceStreamId: 'ms-voice-0',
        screenStreamId: 'ms-screen-0',
        cameraStreamId: null,
        voiceMid: '0',
        screenVideoMid: '1',
        screenAudioMid: '2',
        cameraMid: null,
        screenPreset: 'ultra',
        seq: 1,
      },
      remoteVoiceStream: null as MediaStream | null,
      remoteScreenStream: null as MediaStream | null,
      remoteCameraStream: null as MediaStream | null,
    };

    const callHandleTrack = (mesh as unknown as {
      handleRemoteTrack: (e: unknown, ev: unknown) => void;
    }).handleRemoteTrack.bind(mesh);
    const callReclassify = (mesh as unknown as {
      reclassifyRemoteTracks: (e: unknown) => void;
    }).reclassifyRemoteTracks.bind(mesh);

    // Deliver all 3 tracks
    callHandleTrack(fakeEntry, {
      track: voiceTrack,
      streams: [voiceStreamObj],
      receiver: rVoice,
      transceiver: { mid: '0' },
    });
    callHandleTrack(fakeEntry, {
      track: screenVideoTrack,
      streams: [screenStreamObj],
      receiver: rScreenVid,
      transceiver: { mid: '1' },
    });
    callHandleTrack(fakeEntry, {
      track: screenAudioTrack,
      streams: [screenStreamObj],
      receiver: rScreenAud,
      transceiver: { mid: '2' },
    });

    // Simulate streamId drift after sender replaceTrack — mid '0' MUST still classify voice accurately!
    fakeEntry.remoteMeta.voiceStreamId = 'ms-voice-drifted';
    callReclassify(fakeEntry);

    const voiceIds = fakeEntry.remoteVoiceStream?.getAudioTracks().map((t) => t.id) ?? [];
    const screenAudioIds = fakeEntry.remoteScreenStream?.getAudioTracks().map((t) => t.id) ?? [];
    const screenVideoIds = fakeEntry.remoteScreenStream?.getVideoTracks().map((t) => t.id) ?? [];

    expect(voiceIds).toEqual(['tx-voice-1']);
    expect(screenAudioIds).toEqual(['tx-scr-aud-1']);
    expect(screenVideoIds).toEqual(['tx-scr-vid-1']);
    // Strict disjointness: ZERO audio track present in both streams
    expect(voiceIds.filter((id) => screenAudioIds.includes(id))).toEqual([]);
    expect(voiceUpdates.length).toBeGreaterThan(0);
    expect(screenUpdates.length).toBeGreaterThan(0);

    mesh.destroy();
  });
});

describe('Root Causes #1, #3, #4, #5 & #6: Source-level regression guards across UI & Rust WASAPI', () => {
  const appControllerSrc = readUiControllersSource();
  const screenCaptureRs = readFileSync(
    resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
    'utf8'
  );

  it('keeps echoCancellation: true, speech contentHint, and noiseSuppression: !nsEnabled (never disabled by studioMode)', () => {
    expect(appControllerSrc).toContain('echoCancellation: true,');
    expect(appControllerSrc).toContain('noiseSuppression: !s.nsEnabled,');
    expect(appControllerSrc).toContain('noiseSuppression: !enabled,');
    expect(appControllerSrc).not.toMatch(/noiseSuppression:\s*![a-zA-Z0-9_.]+\s*&&\s*![a-zA-Z0-9_.]+studio/i);
    expect(appControllerSrc).toContain("track.contentHint = 'speech';");
    expect(appControllerSrc).not.toContain("studioMode ? 'music' : 'speech'");
  });

  it('enforces atomic <audio> vs WebAudio mutual exclusion (detach before play, mute <audio> before attach)', () => {
    // handleRemoteVoiceStream detaches WebAudio before unmuting/playing <audio>
    expect(appControllerSrc).toMatch(
      /audio\.detachRemoteVoice\(peerId\);[\s\S]{0,180}audioEl\.muted\s*=\s*state\.profile\.deafened/
    );
    // resumeAllRemoteAudio detaches WebAudio before starting paused <audio>
    expect(appControllerSrc).toMatch(
      /if\s*\(el\.paused\)\s*\{[\s\S]{0,220}audio\.detachRemoteVoice\(pid\);[\s\S]{0,160}el\.muted\s*=/
    );
    // updateRemotePeerOutputGain mutes <audio> FIRST before connecting WebAudio boost
    expect(appControllerSrc).toMatch(
      /audioEl\.muted\s*=\s*true;[\s\S]{0,260}audio\.attachRemoteVoice\(pid,\s*stream,\s*targetGain\)/
    );
  });

  it('keeps selfBrowserSurface exclude on Chromium Web getDisplayMedia and NEVER sets suppressLocalAudioPlayback (would mute streamer PC)', () => {
    expect(appControllerSrc).not.toContain('suppressLocalAudioPlayback');
    expect(appControllerSrc).toContain("selfBrowserSurface: 'exclude'");
  });

  it('guards local tracks & video-only previews and stops micTest across all exit/mute/deafen/blur/recording flows', () => {
    expect(appControllerSrc).toContain('if (stream && audio.isLocalStream(stream)) return;');
    expect(appControllerSrc).toContain('function bindVideoOnlyStream(');
    expect(appControllerSrc).toContain('vid.volume = 0;');
    expect(appControllerSrc).toContain("window.addEventListener('blur', onWindowBlur);");
    expect(appControllerSrc).toContain('audio.registerLocalTrackIds(');
    // Count stopMicTestSafe() call sites across lifecycle hooks (leave, disconnect, mute, deafen, recording, blur, modals, tray)
    const stopCalls = appControllerSrc.match(/stopMicTestSafe\(\)/g) ?? [];
    expect(stopCalls.length).toBeGreaterThanOrEqual(12);
  });

  it('enforces strict process-isolated WASAPI loopback (INCLUDE window / EXCLUDE self tree on monitor) with zero unfiltered endpoint fallback in screen_capture.rs', () => {
    expect(screenCaptureRs).toContain('select_wasapi_loopback_policy');
    expect(screenCaptureRs).toContain('select_wasapi_window_pid');
    expect(screenCaptureRs).toContain('require_window_include_loopback(');
    expect(screenCaptureRs).toContain('require_isolated_process_loopback(');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).not.toContain('init_legacy_endpoint_loopback_client');
  });
});
