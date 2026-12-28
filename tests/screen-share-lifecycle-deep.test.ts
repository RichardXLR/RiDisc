import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../packages/ui/src/controllers/app-dom-state.js';
import { createScreenShareController } from '../packages/ui/src/controllers/screen-share-controller.js';
import { buildNativeScreenMediaStream, type NativeScreenPumpHandle } from '../packages/ui/src/controllers/native-screen-stream.js';

function pending<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class Track extends EventTarget {
  readyState = 'live';
  surface = 'browser';
  getSettings = () => ({ displaySurface: this.surface, frameRate: 15 });
  applyConstraints = vi.fn(async () => {});
  stop = vi.fn(() => { this.readyState = 'ended'; });
  end() { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')); }
  constructor(public kind: 'audio' | 'video' = 'video') { super(); }
}

class Stream {
  constructor(private tracks: Track[] = []) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(desktop = false) {
  const picker = vi.fn();
  const video = new Track();
  const sound = new Track('audio');
  picker.mockResolvedValue(new Stream([video, sound]));
  vi.stubGlobal('MediaStream', Stream);
  vi.stubGlobal('navigator', { userAgent: 'Chrome', mediaDevices: { getDisplayMedia: picker } });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('RTCPeerConnection', undefined);
  let seq = 0;
  const bridge = {
    platform: desktop ? 'desktop' : 'web',
    listNativeWindows: vi.fn(), listNativeScreens: vi.fn(),
    startNativeScreenCapture: vi.fn(), readNativeScreenFrame: vi.fn(),
    nativeRtcStartBroadcast: vi.fn(async () => ({
      sessionId: 'stream-' + ++seq, hasAudio: false, width: 1280, height: 720,
    })),
    nativeRtcStopBroadcast: vi.fn(async () => {}),
    nativeRtcAddPeer: vi.fn(async (_: { peerId: string }) => ({ sdp: 'fresh' })),
    nativeRtcRemovePeer: vi.fn(async () => {}),
    nativeRtcAcceptAnswer: vi.fn(async () => {}),
    nativeRtcRequestKeyframe: vi.fn(async () => {}),
    nativeRtcAddIceCandidate: vi.fn(async () => {}),
    nativeRtcGetStats: vi.fn(async () => ({ active: true, peers: [] })),
  };
  const state = createInitialAppState(bridge as never);
  Object.assign(state, { joined: true, activeCommunityId: 'room', peerId: 'self' });
  state.profile.voiceChannel = 'voice';
  const rtc = {
    peers: new Map([['viewer', { pc: { connectionState: 'connected' } }]]),
    getVoiceChannelPeerIds: vi.fn(() => ['viewer']),
    setLocalScreenStream: vi.fn(), setExternalRealtimeMediaActive: vi.fn(),
    sendNativeStreamSignal: vi.fn(), getIceServers: () => [],
  };
  const deps = {
    state, bridge, getRtc: () => rtc, getStandaloneMicTestStream: () => null,
    els: {
      screenMonitorSelect: { value: '0' }, screenWindowSelect: { value: '1' },
      screenAudioToggle: { checked: true }, screenErrorBanner: { classList: { add: vi.fn(), remove: vi.fn() } },
    },
    audio: {
      ensureContext: vi.fn(), play: vi.fn(), registerLocalTrackIds: () => vi.fn(),
      stripLocalMicTracksFromScreenStream: (stream: Stream) => ({ stream }),
    },
    modalFocusTrap: { close: vi.fn(), open: vi.fn() },
    isDestroyed: () => false, toast: vi.fn(), bumpStateSeq: vi.fn(), syncVoiceStateToBridge: vi.fn(),
    syncStreamActiveBodyClass: vi.fn(), renderAll: vi.fn(), joinVoiceChannel: vi.fn(),
  };
  const ctrl = createScreenShareController(deps as never);
  cleanup.push(ctrl.destroy);
  return { ...deps, ctrl, rtc, video, sound, picker };
}

describe('Display capture while joining and changing surfaces', () => {
  it('does not prompt for voice when the selected display has already closed', async () => {
    const { ctrl, state, video, sound, joinVoiceChannel } = setup();
    state.profile.voiceChannel = null;
    video.end();
    await ctrl.startScreenShare();
    expect(joinVoiceChannel).not.toHaveBeenCalled();
    expect(sound.readyState).toBe('ended');
  });

  it('drops captured audio and permits a new share immediately when the display closes during a mic prompt', async () => {
    const { ctrl, state, video, sound, joinVoiceChannel } = setup();
    state.profile.voiceChannel = null;
    const join = pending<void>();
    joinVoiceChannel.mockReturnValue(join.promise);
    const start = ctrl.startScreenShare();
    await vi.waitFor(() => expect(joinVoiceChannel).toHaveBeenCalledOnce());
    video.end();
    try {
      expect(sound.readyState).toBe('ended');
      expect(state.isStartingScreen).toBe(false);
    } finally { join.resolve(); await start; }
  });

  it('honors the no-audio choice even if the picker returns an audio track', async () => {
    const { ctrl, rtc, els, video, sound } = setup();
    els.screenAudioToggle.checked = false;
    await ctrl.startScreenShare();
    expect(sound.readyState).toBe('ended');
    expect(rtc.setLocalScreenStream.mock.calls[0]?.[0].getTracks()).toEqual([video]);
  });

  it('checks the surface again before publishing after a delayed frame-rate change', async () => {
    const { ctrl, rtc, video, sound } = setup();
    video.applyConstraints.mockImplementation(async () => { video.surface = 'monitor'; });
    await ctrl.startScreenShare();
    expect(sound.readyState).toBe('ended');
    expect(rtc.setLocalScreenStream.mock.calls[0]?.[0].getAudioTracks()).toHaveLength(0);
  });

  it('cancels a pending publication if the active room changes during constraints', async () => {
    const { ctrl, rtc, state, video } = setup();
    video.applyConstraints.mockImplementation(async () => { state.activeCommunityId = 'next'; });
    await ctrl.startScreenShare();
    expect(video.readyState).toBe('ended');
    expect(state.localScreenStream).toBeNull();
    expect(rtc.setLocalScreenStream.mock.calls.every(([value]) => !value)).toBe(true);
  });

  it('cleans up the selected tracks when audio isolation fails before the stream is installed', async () => {
    const { ctrl, audio, video, sound } = setup();
    audio.stripLocalMicTracksFromScreenStream = () => { throw new Error('audio setup'); };
    await ctrl.startScreenShare();
    expect(video.readyState).toBe('ended');
    expect(sound.readyState).toBe('ended');
  });
});

describe('Native broadcast generations', () => {
  it('cannot end the new share from a previous theater statistics request', async () => {
    const { ctrl, state, bridge, els } = setup(true);
    vi.stubGlobal('document', { hidden: false });
    Object.assign(els, { screenTheater: { classList: { contains: () => false } } });
    await ctrl.startScreenShare();
    state.watchingStreamPeerId = 'local';
    const stats = pending<{ active: boolean; peers: never[] }>();
    bridge.nativeRtcGetStats.mockReturnValueOnce(stats.promise);
    const first = ctrl.refreshTheaterStreamStats();
    ctrl.stopScreenShare();
    await ctrl.startScreenShare();
    state.watchingStreamPeerId = 'local';
    stats.resolve({ active: false, peers: [] });
    await first;
    expect(ctrl.isNativeBroadcastActive()).toBe(true);
  });

  it('does not publish a source closed before the start command returns', async () => {
    const { ctrl, rtc, bridge } = setup(true);
    bridge.nativeRtcStartBroadcast.mockImplementationOnce(async () => {
      ctrl.handleNativeBroadcastSourceClosed('stream-1');
      return { sessionId: 'stream-1', hasAudio: false, width: 1280, height: 720 };
    });
    await ctrl.startScreenShare();
    expect(ctrl.isNativeBroadcastActive()).toBe(false);
    expect(bridge.startNativeScreenCapture).not.toHaveBeenCalled();
    expect(rtc.sendNativeStreamSignal).not.toHaveBeenCalled();
  });

  it('keeps the current monitor selection after a previous refresh fails', async () => {
    const { ctrl, state, bridge } = setup(true);
    const stale = pending<unknown[]>();
    bridge.listNativeScreens.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([{ index: 7, name: 'novo' }]);
    const first = ctrl.refreshNativeScreensList();
    await ctrl.refreshNativeScreensList();
    stale.reject(new Error('timeout'));
    await first;
    expect(state.selectedNativeScreenIndex).toBe(7);
  });

  it('a duplicate answer cannot be accepted twice, and failed acceptance remains retriable', async () => {
    const { ctrl, bridge, rtc } = setup(true);
    await ctrl.startScreenShare();
    await vi.waitFor(() => expect(rtc.sendNativeStreamSignal).toHaveBeenCalled());
    const answer = { type: 'native-stream-signal', action: 'answer', sessionId: 'stream-1', sdp: 'answer' } as const;
    bridge.nativeRtcAcceptAnswer.mockRejectedValueOnce(new Error('transient'));
    ctrl.handleOutgoingNativeStreamSignal('viewer', answer);
    ctrl.handleOutgoingNativeStreamSignal('viewer', answer);
    expect(bridge.nativeRtcAcceptAnswer).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    ctrl.handleOutgoingNativeStreamSignal('viewer', answer);
    await vi.waitFor(() => expect(bridge.nativeRtcRequestKeyframe).toHaveBeenCalledOnce());
    ctrl.handleOutgoingNativeStreamSignal('viewer', answer);
    expect(bridge.nativeRtcAcceptAnswer).toHaveBeenCalledTimes(2);
  });

  it('an old window list cannot replace a newer selection', async () => {
    const { ctrl, bridge, state } = setup(true);
    const older = pending<unknown[]>();
    bridge.listNativeWindows.mockReturnValueOnce(older.promise).mockResolvedValueOnce([{ hwnd: 7, title: 'new' }]);
    const first = ctrl.refreshNativeWindowsList();
    await ctrl.refreshNativeWindowsList();
    older.resolve([{ hwnd: 5, title: 'old' }]);
    await first;
    expect(state.selectedNativeWindowHwnd).toBe(7);
  });

  it('rejects control requests from peers outside the current voice channel', async () => {
    const { ctrl, bridge } = setup(true);
    await ctrl.startScreenShare();
    for (const action of ['request-offer', 'candidate', 'answer', 'keyframe', 'fallback-needed'] as const) {
      ctrl.handleOutgoingNativeStreamSignal('visitor', {
        type: 'native-stream-signal', action, sessionId: 'stream-1', candidate: 'ice', sdp: 'test',
      });
    }
    expect(bridge.nativeRtcAddPeer).toHaveBeenCalledTimes(1);
    expect(bridge.nativeRtcAddIceCandidate).not.toHaveBeenCalled();
    expect(bridge.nativeRtcAcceptAnswer).not.toHaveBeenCalled();
    expect(bridge.nativeRtcRequestKeyframe).not.toHaveBeenCalled();
    expect(ctrl.isNativeBroadcastActive()).toBe(true);
  });

  it('isolates a rejected offer from a later broadcast to the same viewer', async () => {
    const { ctrl, bridge } = setup(true);
    const old = pending<{ sdp: string }>();
    bridge.nativeRtcAddPeer.mockReturnValueOnce(old.promise);
    await ctrl.startScreenShare();
    ctrl.stopScreenShare();
    await ctrl.startScreenShare();
    old.reject(new Error('stale'));
    await Promise.resolve();
    ctrl.syncNativeBroadcastPeers();
    expect(bridge.nativeRtcAddPeer).toHaveBeenCalledTimes(2);
    expect(bridge.nativeRtcAddPeer).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'stream-2' }));
  });

  it('does not let a slow remove kill a replacement offer during reconnection', async () => {
    const { ctrl, bridge } = setup(true);
    await ctrl.startScreenShare();
    const removal = pending<void>();
    bridge.nativeRtcRemovePeer.mockReturnValueOnce(removal.promise);
    ctrl.refreshBroadcastPeersOnNetworkChange();
    ctrl.syncNativeBroadcastPeers();
    try {
      expect(bridge.nativeRtcAddPeer).toHaveBeenCalledTimes(1);
    } finally { removal.resolve(); }
    await vi.waitFor(() => expect(bridge.nativeRtcAddPeer).toHaveBeenCalledTimes(2));
  });

  it('does not send a superseded offer after a viewer leaves and rejoins', async () => {
    const { ctrl, bridge, rtc } = setup(true);
    const old = pending<{ sdp: string }>();
    bridge.nativeRtcAddPeer.mockReturnValueOnce(old.promise);
    await ctrl.startScreenShare();
    ctrl.removeNativeBroadcastPeer('viewer');
    ctrl.syncNativeBroadcastPeers();
    old.resolve({ sdp: 'stale' });
    await vi.waitFor(() => expect(rtc.sendNativeStreamSignal).toHaveBeenCalledWith(
      'viewer', expect.objectContaining({ sdp: 'fresh' })));
    expect(rtc.sendNativeStreamSignal.mock.calls.map(([, signal]) => signal.sdp)).toEqual(['fresh']);
  });

  it('does not ask a new broadcast for a keyframe when a previous answer completes', async () => {
    const { ctrl, bridge, rtc } = setup(true);
    const ack = pending<void>();
    bridge.nativeRtcAcceptAnswer.mockReturnValueOnce(ack.promise);
    await ctrl.startScreenShare();
    await vi.waitFor(() => expect(rtc.sendNativeStreamSignal).toHaveBeenCalled());
    ctrl.handleOutgoingNativeStreamSignal('viewer', { type: 'native-stream-signal', action: 'answer', sessionId: 'stream-1', sdp: 'answer' });
    await vi.waitFor(() => expect(bridge.nativeRtcAcceptAnswer).toHaveBeenCalled());
    ctrl.stopScreenShare();
    await ctrl.startScreenShare();
    ack.resolve();
    await Promise.resolve();
    expect(bridge.nativeRtcRequestKeyframe).not.toHaveBeenCalled();
    expect(bridge.nativeRtcAcceptAnswer).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'stream-1' }));
  });
});

function pump() {
  vi.useFakeTimers();
  const video = new Track();
  vi.stubGlobal('MediaStream', Stream);
  vi.stubGlobal('MediaStreamTrackGenerator', undefined);
  vi.stubGlobal('document', { createElement: () => ({
    getContext: () => ({ createImageData: () => ({ data: new Uint8ClampedArray(16) }), putImageData: vi.fn() }),
    captureStream: () => new Stream([video]),
  }) });
  const bridge = {
    startNativeScreenCapture: vi.fn(async () => ({ width: 2, height: 2, fps: 60, backend: 'test', hasAudio: true })),
    readNativeScreenFrame: vi.fn(async () => new ArrayBuffer(0)), stopNativeScreenCapture: vi.fn(async () => {}),
  };
  const ended = vi.fn();
  const build = () => buildNativeScreenMediaStream({
    bridge: bridge as never, preset: { width: 320, height: 240, frameRate: 60 }, includeAudio: true,
    onBeforeStart: () => {}, onSetPump: (handler: NativeScreenPumpHandle) => cleanup.push(async () => handler.stop()),
    onCaptureEnded: ended,
  });
  return { build, bridge, video, ended };
}

describe('Native compatibility stream', () => {
  it('reports the audio actually available when the destination fails and closes its partial audio context', async () => {
    const { build } = pump();
    const close = vi.fn(async () => {});
    vi.stubGlobal('AudioContext', class {
      state = 'running'; close = close;
      createMediaStreamDestination() { throw new Error('unavailable'); }
    });
    const capture = await build();
    expect(close).toHaveBeenCalledOnce();
    expect(capture.hasAudio).toBe(false);
  });

  it('reports the native close sentinel once during IPC fallback', async () => {
    const { build, bridge, ended } = pump();
    bridge.readNativeScreenFrame.mockResolvedValue(new TextEncoder().encode('RDSEND').buffer);
    await build();
    await vi.advanceTimersByTimeAsync(1500);
    expect(ended).toHaveBeenCalledOnce();
    expect(bridge.readNativeScreenFrame).toHaveBeenCalledOnce();
  });

  it('signals a failed IPC video pump instead of leaving a frozen broadcast on screen', async () => {
    const { build, bridge, ended } = pump();
    bridge.readNativeScreenFrame.mockRejectedValue(new Error('backend unavailable'));
    await build();
    await vi.advanceTimersByTimeAsync(3000);
    expect(ended).toHaveBeenCalledOnce();
  });
});
