import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../packages/ui/src/controllers/app-dom-state.js';
import { createScreenShareController } from '../packages/ui/src/controllers/screen-share-controller.js';

class MockTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  stop = vi.fn(() => {
    this.readyState = 'ended';
  });
  constructor(
    public kind: 'audio' | 'video' = 'video',
    public id = `track_${Math.random().toString(36).slice(2, 8)}`
  ) {
    super();
  }
}

class MockStream {
  constructor(private readonly tracks: MockTrack[] = []) {}
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
}

class MockClassList {
  private set = new Set<string>();
  constructor(initial: string[] = []) {
    for (const c of initial) this.set.add(c);
  }
  add(...names: string[]) {
    for (const n of names) this.set.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
  }
  toggle(name: string, force?: boolean) {
    const next = force ?? !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    return next;
  }
  contains(name: string) {
    return this.set.has(name);
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function createFakeLocalPreviewPcClass() {
  const created: FakeLocalPreviewPc[] = [];
  class FakeLocalPreviewPc {
    ontrack: ((ev: { track: MockTrack; receiver: Record<string, unknown> }) => void) | null = null;
    onicecandidate: ((ev: { candidate: null }) => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    closed = false;
    videoTrack = new MockTrack('video', 'live_preview_track');

    constructor() {
      created.push(this);
    }
    async setRemoteDescription() {
      this.ontrack?.({
        track: this.videoTrack,
        receiver: { playoutDelayHint: 0, jitterBufferTarget: 0 },
      });
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0\r\n' };
    }
    async setLocalDescription() {}
    getReceivers() {
      return [{ track: this.videoTrack }];
    }
    close() {
      this.closed = true;
    }
  }
  return { FakeLocalPreviewPc, created };
}

function setupHarness({ desktop = true }: { desktop?: boolean } = {}) {
  vi.stubGlobal('MediaStream', MockStream);
  const { FakeLocalPreviewPc, created: previewPcs } = createFakeLocalPreviewPcClass();
  vi.stubGlobal('RTCPeerConnection', FakeLocalPreviewPc);

  let docHidden = false;
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      fillStyle: '',
      font: '',
      textAlign: '',
      fillRect: vi.fn(),
      fillText: vi.fn(),
    }),
    captureStream: vi.fn(() => new MockStream([new MockTrack('video', 'poster_track')])),
  };
  vi.stubGlobal('document', {
    get hidden() {
      return docHidden;
    },
    title: 'RiDisc',
    createElement: (tag: string) => (tag === 'canvas' ? fakeCanvas : {}),
    body: { classList: new MockClassList() },
  });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('navigator', { userAgent: 'Chrome' });

  const bridge = {
    platform: desktop ? 'desktop' : 'web',
    listNativeWindows: vi.fn(async () => []),
    listNativeScreens: vi.fn(async () => []),
    startNativeScreenCapture: vi.fn(),
    readNativeScreenFrame: vi.fn(),
    nativeRtcStartBroadcast: vi.fn(async () => ({
      sessionId: 'sess-1',
      hasAudio: false,
      nativeAudioInRtc: true,
      zeroCopyVram: true,
      width: 1920,
      height: 1080,
      fps: 60,
      bitrateBps: 9_000_000,
      backend: 'amf-zero-copy',
      encoderName: 'AMD AMF H.264 VCE',
      audioSampleRate: 48_000,
      audioChannels: 2,
      audioStreamUrl: null,
      codec: 'h264',
    })),
    nativeRtcStopBroadcast: vi.fn(async () => {}),
    nativeRtcAddPeer: vi.fn(async (input: { peerId: string }) => ({
      peerId: input.peerId,
      sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
    })),
    nativeRtcRemovePeer: vi.fn(async () => {}),
    nativeRtcAcceptAnswer: vi.fn(async () => {}),
    nativeRtcRequestKeyframe: vi.fn(async () => {}),
    nativeRtcAddIceCandidate: vi.fn(async () => {}),
    nativeRtcGetStats: vi.fn(async () => ({ active: true, sourceClosed: false, peers: [] })),
  };

  const state = createInitialAppState(bridge as never);
  Object.assign(state, {
    joined: true,
    activeCommunityId: 'room-1',
    peerId: 'self-peer',
  });
  state.profile.voiceChannel = 'voice-1';
  state.peers.set('remote-broadcaster', {
    peerId: 'remote-broadcaster',
    name: 'Host',
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voice-1',
    muted: false,
    deafened: false,
    screenSharing: true,
    cameraOn: false,
    online: true,
  } as never);

  const screenTheaterClassList = new MockClassList(['hidden']);
  const theaterStatsClassList = new MockClassList(['hidden']);
  const screenVideo = {
    srcObject: null as unknown,
    videoWidth: 1920,
    videoHeight: 1080,
    paused: false,
    muted: true,
    playbackRate: 1.0,
    playsInline: true,
    disableRemotePlayback: true,
    buffered: { length: 0, end: () => 0 },
    currentTime: 0,
    play: vi.fn(async () => {}),
  };
  const theaterStreamStats = {
    textContent: '',
    title: '',
    classList: theaterStatsClassList,
    removeAttribute: vi.fn(function (this: { title: string }, attr: string) {
      if (attr === 'title') this.title = '';
    }),
  };

  let liveStats: Record<string, unknown> | null = null;
  const rtc = {
    peers: new Map([['viewer-1', { pc: { connectionState: 'connected' } }]]),
    getVoiceChannelPeerIds: vi.fn(() => ['viewer-1']),
    setLocalScreenStream: vi.fn(),
    setExternalRealtimeMediaActive: vi.fn(),
    sendNativeStreamSignal: vi.fn(),
    getIceServers: () => [],
    getLiveStreamStats: vi.fn(async () => liveStats),
    requestNativeStreamKeyframe: vi.fn(),
    requestRemoteScreenStream: vi.fn(),
  };

  const els = {
    screenMonitorSelect: { value: '0' },
    screenWindowSelect: { value: '1' },
    screenAudioToggle: { checked: true },
    screenErrorBanner: { classList: new MockClassList(['hidden']), innerHTML: '' },
    screenTheater: { classList: screenTheaterClassList, querySelector: () => null },
    theaterStreamStats,
    screenVideo,
    btnStreamMute: { classList: new MockClassList() },
    voiceGrid: { querySelectorAll: () => [] },
    voiceStage: { classList: new MockClassList() },
    selfPreviewBanner: { classList: new MockClassList(['hidden']) },
    voiceControlsBar: { classList: new MockClassList() },
    btnStreamFullscreen: {
      classList: new MockClassList(),
      setAttribute: vi.fn(),
      textContent: '',
      title: '',
    },
    modalScreen: {},
  };

  const deps = {
    state,
    bridge,
    els,
    getRtc: () => rtc,
    getStandaloneMicTestStream: () => null,
    audio: {
      ensureContext: vi.fn(),
      play: vi.fn(),
      registerLocalTrackIds: () => vi.fn(),
      stripLocalMicTracksFromScreenStream: (stream: MockStream) => ({ stream }),
    },
    modalFocusTrap: { close: vi.fn(), open: vi.fn() },
    isDestroyed: () => false,
    toast: vi.fn(),
    bumpStateSeq: vi.fn(),
    refreshRtcLatencyHints: vi.fn(),
    syncVoiceStateToBridge: vi.fn(async () => {}),
    syncStreamActiveBodyClass: vi.fn(),
    renderAll: vi.fn(),
    joinVoiceChannel: vi.fn(async () => {}),
  };

  const ctrl = createScreenShareController(deps as never);
  cleanups.push(ctrl.destroy);

  return {
    ctrl,
    state,
    bridge,
    rtc,
    els,
    previewPcs,
    fakeCanvas,
    setDocHidden: (v: boolean) => {
      docHidden = v;
    },
    setLiveStats: (s: Record<string, unknown> | null) => {
      liveStats = s;
    },
  };
}

describe('Stream Freeze / Black Screen & Desktop RAM fixes', () => {
  it('keeps native local loopback preview lazy (0 GPU decode on broadcast start, connects only in local Theater, tears down on hide/close)', async () => {
    const { ctrl, state, bridge, els, previewPcs, fakeCanvas, setDocHidden } = setupHarness({
      desktop: true,
    });

    await ctrl.startScreenShare();

    // Broadcast started with remote viewer offered, but NO eager __local_preview__ WebRTC decoder!
    const addedPeerIdsAtStart = bridge.nativeRtcAddPeer.mock.calls.map(
      (c: [{ peerId: string }]) => c[0].peerId
    );
    expect(addedPeerIdsAtStart).not.toContain('__local_preview__');
    expect(previewPcs.length).toBe(0);
    // Static poster uses 0-fps compact canvas (0% GPU decode!)
    expect(fakeCanvas.captureStream).toHaveBeenCalledWith(0);

    // Broadcaster opens Theater on their own local stream -> connects live loopback preview on demand
    state.watchingStreamPeerId = 'local';
    state.theaterMinimized = false;
    els.screenTheater.classList.remove('hidden');
    ctrl.syncNativeLocalPreviewDemand();

    await vi.waitFor(() => {
      expect(
        bridge.nativeRtcAddPeer.mock.calls.some(
          (c: [{ peerId: string }]) => c[0].peerId === '__local_preview__'
        )
      ).toBe(true);
    });
    await vi.waitFor(() => {
      expect(state.localScreenStream?.getVideoTracks()[0]?.id).toBe('live_preview_track');
    });

    // Minimizing / hiding window immediately tears down loopback preview to save WebView2 GPU RAM/CPU
    setDocHidden(true);
    ctrl.syncNativeLocalPreviewDemand();
    expect(previewPcs[0]?.closed).toBe(true);
    expect(bridge.nativeRtcRemovePeer).toHaveBeenCalledWith({
      peerId: '__local_preview__',
      sessionId: 'sess-1',
    });
    expect(state.localScreenStream?.getVideoTracks()[0]?.id).toBe('poster_track');
  });

  it('keeps FPS badge visible at 0fps and self-heals frozen / black-screen remote streams with keyframe + re-offer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T04:00:00Z'));

    const { ctrl, state, rtc, els, setLiveStats } = setupHarness({ desktop: false });

    state.watchingStreamPeerId = 'remote-broadcaster';
    els.screenTheater.classList.remove('hidden');
    els.screenVideo.srcObject = new MockStream([new MockTrack('video')]);
    els.screenVideo.videoWidth = 1920;
    els.screenVideo.videoHeight = 1080;

    // 1. Healthy stream at 60fps
    setLiveStats({
      height: 1080,
      fps: 60,
      framesDecoded: 120,
      videoCodec: 'H264',
      videoKbps: 6200,
    });
    await ctrl.refreshTheaterStreamStats();
    expect(els.theaterStreamStats.textContent).toContain('60fps');
    expect(els.theaterStreamStats.textContent).not.toContain('Sincronizando');

    // 2. Stream freezes on last frame (fps drops to 0, framesDecoded stays at 120 for 2.5s)
    setLiveStats({
      height: 1080,
      fps: 0,
      framesDecoded: 120,
      videoCodec: 'H264',
      videoKbps: 0,
    });
    vi.advanceTimersByTime(2600);
    await ctrl.refreshTheaterStreamStats();

    // FPS must NOT vanish — stays visible as 0fps + Sincronizando..., and requests IDR keyframe!
    expect(els.theaterStreamStats.textContent).toContain('0fps');
    expect(els.theaterStreamStats.textContent).toContain('Sincronizando...');
    expect(rtc.requestNativeStreamKeyframe).toHaveBeenCalledWith('remote-broadcaster');
    expect(rtc.requestRemoteScreenStream).not.toHaveBeenCalled();

    // 3. Still frozen at 6s -> escalates to clean re-offer via requestRemoteScreenStream
    vi.advanceTimersByTime(3400);
    await ctrl.refreshTheaterStreamStats();
    expect(rtc.requestRemoteScreenStream).toHaveBeenCalledWith('remote-broadcaster');

    // 4. Decoder recovers (framesDecoded advances, fps back to 60) -> clears Sincronizando...
    setLiveStats({
      height: 1080,
      fps: 60,
      framesDecoded: 180,
      videoCodec: 'H264',
      videoKbps: 6500,
    });
    vi.advanceTimersByTime(1000);
    await ctrl.refreshTheaterStreamStats();
    expect(els.theaterStreamStats.textContent).toContain('60fps');
    expect(els.theaterStreamStats.textContent).not.toContain('Sincronizando');
  });

  it('triggers faster IDR recovery (1.5s) when remote stream starts on a 0x0 black screen', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T04:05:00Z'));

    const { ctrl, state, rtc, els, setLiveStats } = setupHarness({ desktop: false });
    state.watchingStreamPeerId = 'remote-broadcaster';
    els.screenTheater.classList.remove('hidden');
    els.screenVideo.srcObject = new MockStream([new MockTrack('video')]);
    els.screenVideo.videoWidth = 0;
    els.screenVideo.videoHeight = 0;

    setLiveStats({ height: 1080, fps: 0, framesDecoded: 0, videoCodec: 'H264', videoKbps: 0 });
    await ctrl.refreshTheaterStreamStats();
    expect(rtc.requestNativeStreamKeyframe).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1600);
    await ctrl.refreshTheaterStreamStats();
    expect(rtc.requestNativeStreamKeyframe).toHaveBeenCalledWith('remote-broadcaster');
    expect(els.theaterStreamStats.textContent).toContain('0fps');
  });

  it('preserves Rust low-RAM WebView2 target and anti-freeze encoder/WebRTC invariants', () => {
    const root = resolve(process.cwd());
    const libRs = readFileSync(resolve(root, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    const webrtcRs = readFileSync(
      resolve(root, 'apps/desktop/src-tauri/src/native_webrtc.rs'),
      'utf8'
    );
    const captureRs = readFileSync(
      resolve(root, 'apps/desktop/src-tauri/src/screen_capture.rs'),
      'utf8'
    );
    const encoderRs = readFileSync(
      resolve(root, 'apps/desktop/src-tauri/src/native_encoder.rs'),
      'utf8'
    );

    expect(libRs).toContain('pub fn is_webview_capture_active(&self) -> bool');
    expect(webrtcRs).toContain('const MAX_PEER_PENDING_FRAMES: usize = 6;');
    expect(webrtcRs).toContain('const KEYFRAME_RETRY_INTERVAL: Duration = Duration::from_millis(450);');
    expect(webrtcRs).toContain('const POST_CONNECT_IDR_DELAY: Duration = Duration::from_millis(350);');
    expect(captureRs).toContain('const STATIC_KEEPALIVE_INTERVAL: Duration = Duration::from_millis(1000);');
    expect(captureRs).toContain('while busy_slots.len() >= MAX_NV12_INFLIGHT_SLOTS.saturating_sub(2)');
    expect(encoderRs).toContain('Keep `force_next_idr` armed until an actual IDR keyframe is emitted');
  });
});
