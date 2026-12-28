import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../packages/core/src/audio.js';
import { createInitialAppState } from '../packages/ui/src/controllers/app-dom-state.js';
import { createVoiceCameraController, type VoiceCameraControllerDeps } from '../packages/ui/src/controllers/voice-camera-controller.js';

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

class Track extends EventTarget {
  enabled = true;
  readyState = 'live';
  muted = false;
  constructor(readonly kind: 'audio' | 'video', readonly id: string) { super(); }
  stop = vi.fn(() => { this.readyState = 'ended'; });
  unplug() {
    this.readyState = 'ended';
    this.dispatchEvent(new Event('ended'));
  }
}
class Stream {
  constructor(readonly tracks: Track[]) {}
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getTracks() { return this.tracks; }
}
function capture(id: string, kind: 'audio' | 'video' = 'audio') {
  const track = new Track(kind, id);
  return { track, stream: new Stream([track]) as unknown as MediaStream };
}

function call() {
  const getUserMedia = vi.fn();
  vi.stubGlobal('navigator', { userAgent: 'Chrome', mediaDevices: { getUserMedia } });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { isSecureContext: true }));
  vi.stubGlobal('MediaStream', Stream);
  vi.stubGlobal('document', { createElement: () => ({
    paused: false, setAttribute: vi.fn(), play: vi.fn(async () => {}), remove: vi.fn(),
  }) });
  const state = createInitialAppState({ platform: 'web' } as never);
  state.joined = true;
  state.activeCommunityId = 'room';
  state.peerId = 'me';
  state.profile.voiceChannel = 'old';
  state.profile.muted = false;
  state.profile.deafened = false;
  state.profile.micAvailable = true;
  const rtc = {
    setLocalCameraStream: vi.fn(), setLocalVoiceStream: vi.fn(),
    setLocalScreenStream: vi.fn(), setVoiceBitrate: vi.fn(),
  };
  const audio = {
    ensureContext: vi.fn(), play: vi.fn(), createVoiceProcessor: () => null,
    registerLocalTrackIds: vi.fn(() => vi.fn()), registerLocalMicTrackIds: vi.fn(() => vi.fn()),
    attachMonitor: vi.fn(), detachMonitor: vi.fn(), detachRemoteVoice: vi.fn(), detachAllRemoteVoice: vi.fn(),
    isLocalStream: vi.fn((stream: MediaStream) => stream.getAudioTracks().some(track => track.id === 'mic')),
  };
  const deps = {
    audio, getRtc: () => rtc, state, els: { remoteAudioContainer: { appendChild: vi.fn() }, screenVideo: {} },
    getPeerVolume: () => 1, isDestroyed: () => false, isNativeBroadcastActive: () => false,
    toast: vi.fn(), renderControls: vi.fn(), renderVoiceStage: vi.fn(), renderMembers: vi.fn(),
    stopMicTestSafe: vi.fn(), renderAll: vi.fn(), renderChannels: vi.fn(), renderNsUi: vi.fn(),
    bumpStateSeq: vi.fn(), syncVoiceStateToBridge: vi.fn(async () => {}),
    updateSpeakingDOM: vi.fn(), updateSpeakingLevelDOM: vi.fn(), syncActiveAudioPlayerGain: vi.fn(),
    stopScreenShare: vi.fn(() => { state.profile.screenSharing = false; }),
  };
  const voice = createVoiceCameraController(deps as unknown as VoiceCameraControllerDeps);
  return { ...deps, getUserMedia, voice, rtc };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Call device changes', () => {
  it('ignores an old headset unplug while switching to a selected input', async () => {
    const { state, getUserMedia, voice, rtc } = call();
    const old = capture('usb'), selected = capture('selected'), fallback = capture('fallback');
    voice.setupProcessedLocalMic(old.stream);
    state.audioSettings.deviceId = 'selected';
    const switching = pending<MediaStream>();
    getUserMedia.mockReturnValueOnce(switching.promise).mockResolvedValue(fallback.stream);
    const switchingTask = voice.reacquireLocalMicIfNeeded();
    old.track.unplug();
    switching.resolve(selected.stream);
    await switchingTask;
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(state.audioSettings.deviceId).toBe('selected');
    expect(rtc.setLocalVoiceStream).toHaveBeenLastCalledWith(selected.stream);
    expect(selected.track.stop).not.toHaveBeenCalled();
  });

  it('rejects an already-ended microphone returned during a permission prompt', async () => {
    const { state, getUserMedia, voice, rtc } = call();
    state.profile.voiceChannel = null;
    const stale = capture('gone');
    stale.track.unplug();
    getUserMedia.mockResolvedValue(stale.stream);
    await voice.joinVoiceChannel('room');
    expect(state.profile).toMatchObject({ muted: true, micAvailable: false, voiceChannel: 'room' });
    expect(state.rawMicStream).toBeNull();
    expect(rtc.setLocalVoiceStream).toHaveBeenLastCalledWith(null);
  });

  it('never claims a disconnected microphone is on when leaving deafen', async () => {
    const { state, getUserMedia, voice } = call();
    const old = capture('usb');
    voice.setupProcessedLocalMic(old.stream);
    voice.toggleDeafen();
    getUserMedia.mockRejectedValue(new DOMException('missing', 'NotFoundError'));
    old.track.unplug();
    await vi.waitFor(() => expect(state.profile.micAvailable).toBe(false));
    voice.toggleDeafen();
    expect(state.profile).toMatchObject({ muted: true, deafened: false, micAvailable: false });
  });

  it('keeps microphone disabled until a forced mute is released', () => {
    const { voice, state } = call();
    const mic = capture('usb');
    voice.setupProcessedLocalMic(mic.stream);
    voice.applyOwnerForcedVoiceState({ forceMuted: true, forceDeafened: false });
    voice.toggleMute();
    expect(mic.track.enabled).toBe(false);
    expect(state.profile.muted).toBe(true);
    voice.releaseOwnerForcedVoiceLocks();
    expect(mic.track.enabled).toBe(true);
  });

  it('discards late device replacements after a room change', async () => {
    const { state, voice, getUserMedia, rtc } = call();
    voice.setupProcessedLocalMic(capture('old').stream);
    const next = capture('replacement');
    getUserMedia.mockResolvedValue(next.stream);
    const task = voice.reacquireLocalMicIfNeeded();
    state.activeCommunityId = 'different';
    await task;
    expect(next.track.stop).toHaveBeenCalledOnce();
    expect(rtc.setLocalVoiceStream).not.toHaveBeenCalled();
  });

  it('does not broadcast an existing camera or screen to a newly selected channel', async () => {
    const { state, voice, getUserMedia, stopScreenShare } = call();
    const camera = capture('cam', 'video');
    voice.setupProcessedLocalMic(capture('mic').stream);
    getUserMedia.mockResolvedValue(camera.stream);
    await voice.toggleCamera();
    state.profile.screenSharing = true;
    await voice.joinVoiceChannel('new');
    expect(state.profile.voiceChannel).toBe('new');
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(state.profile.cameraOn).toBe(false);
    expect(stopScreenShare).toHaveBeenCalledOnce();
  });

  it('registers the fallback microphone for exclusion from shared audio', () => {
    const { voice, audio } = call();
    const mic = capture('mic');
    voice.setupProcessedLocalMic(mic.stream);
    expect(audio.registerLocalMicTrackIds).toHaveBeenCalledWith(mic.stream);
    voice.releaseLocalMic();
    expect(audio.registerLocalMicTrackIds.mock.results[0]?.value).toHaveBeenCalledOnce();
  });

  it('turns off camera capture if publishing the track fails', async () => {
    const { state, voice, getUserMedia, rtc } = call();
    const camera = capture('cam', 'video');
    getUserMedia.mockResolvedValue(camera.stream);
    rtc.setLocalCameraStream.mockImplementationOnce(() => { throw new Error('peer failed'); });
    await voice.toggleCamera();
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(state.localCameraStream).toBeNull();
    expect(state.profile.cameraOn).toBe(false);
    expect(state.isTogglingCamera).toBe(false);
  });

  it('does not leave a hot microphone after a listener cannot publish', async () => {
    const { state, voice, getUserMedia, rtc, toast } = call();
    const mic = capture('new');
    state.profile.micAvailable = false;
    state.profile.muted = true;
    getUserMedia.mockResolvedValue(mic.stream);
    rtc.setLocalVoiceStream.mockImplementationOnce(() => { throw new Error('peer failed'); });
    voice.toggleMute();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    expect(mic.track.stop).toHaveBeenCalledOnce();
    expect(state.rawMicStream).toBeNull();
    expect(state.profile.muted).toBe(true);
    expect(state.profile.micAvailable).toBe(false);
  });

  it('keeps a working input after a failed replacement', async () => {
    const { voice, state, getUserMedia } = call();
    const active = capture('active');
    voice.setupProcessedLocalMic(active.stream);
    getUserMedia.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    await voice.reacquireLocalMicIfNeeded();
    expect(active.track.stop).not.toHaveBeenCalled();
    expect(state.localVoiceStream).toBe(active.stream);
    expect(state.profile.micAvailable).toBe(true);
  });

  it('cleans media on teardown and ignores stale peer notifications', () => {
    const { voice, state } = call();
    const track = capture('voice');
    voice.handleRemoteVoiceStream('peer', track.stream);
    voice.handleRemoteScreenStream('peer', capture('display', 'video').stream);
    voice.destroy();
    voice.handleRemoteVoiceStream('peer', track.stream);
    voice.handleRemoteCameraStream('peer', capture('cam', 'video').stream);
    expect(state.remoteAudioEls.size).toBe(0);
    expect(state.remoteVoiceStreams.size).toBe(0);
    expect(state.remoteScreenStreams.size).toBe(0);
    expect(state.remoteCameraStreams.size).toBe(0);
  });

  it('removes a stale remote voice output without detaching the replacement', async () => {
    const { state, voice, audio } = call();
    const old = capture('old'), next = capture('next');
    voice.handleRemoteVoiceStream('peer', old.stream);
    voice.handleRemoteVoiceStream('peer', next.stream);
    old.track.unplug();
    await Promise.resolve();
    expect(state.remoteVoiceStreams.get('peer')).toBe(next.stream);
    state.speakingPeers.add('peer');
    next.track.unplug();
    expect(state.remoteVoiceStreams.has('peer')).toBe(false);
    expect(state.remoteAudioEls.has('peer')).toBe(false);
    expect(state.speakingPeers.has('peer')).toBe(false);
    expect(audio.detachMonitor).toHaveBeenCalledWith('peer');
  });

  it('keeps the shared video and safe audio when a local mic gets mixed into a remote stream', () => {
    const { state, voice } = call();
    const video = new Track('video', 'screen'), remote = new Track('audio', 'desktop');
    const unsafe = new Stream([video, remote, new Track('audio', 'mic')]);
    voice.handleRemoteScreenStream('peer', unsafe as unknown as MediaStream);
    expect(state.remoteScreenStreams.get('peer')?.getTracks()).toEqual([video, remote]);
  });
});

class GraphNode extends EventTarget {
  gain = { value: 0 };
  frequency = { value: 0 };
  Q = { value: 0 };
  edges = new Set<GraphNode>();
  connect(to: GraphNode) { this.edges.add(to); return to; }
  disconnect(to?: GraphNode) { if (to) this.edges.delete(to); else this.edges.clear(); }
}

function graph() {
  const engine = new AudioEngine();
  const raw = capture('input');
  const output = capture('processed');
  const source = new GraphNode(), filter = new GraphNode();
  const processor = Object.assign(new GraphNode(), {
    port: { postMessage: vi.fn(), close: vi.fn() },
  });
  const worker = { terminate: vi.fn(), postMessage: vi.fn() };
  vi.stubGlobal('AudioWorkletNode', class { constructor() { return processor; } });
  vi.stubGlobal('Worker', class { constructor() { return worker; } });
  vi.stubGlobal('MessageChannel', class { port1 = {}; port2 = {}; });
  const ctx = {
    state: 'running', audioWorklet: { addModule: vi.fn(async () => {}) },
    createGain: () => new GraphNode(), createBiquadFilter: () => filter,
    createWaveShaper: () => new GraphNode(), createMediaStreamSource: () => source,
    createMediaStreamDestination: vi.fn(() => Object.assign(new GraphNode(), { stream: output.stream })),
  };
  engine.ctx = ctx as unknown as AudioContext;
  return { engine, raw, output, ctx, source, filter, worker, processor };
}

describe('Noise processing failures', () => {
  it('reconnects unprocessed voice if the worklet processor stops producing audio', async () => {
    const { engine, raw, source, filter, worker, processor } = graph();
    const handle = engine.createVoiceProcessor(raw.stream)!;
    await Promise.resolve();
    expect(source.edges.has(processor)).toBe(true);
    processor.dispatchEvent(new Event('processorerror'));
    expect(source.edges.size).toBe(1);
    expect(source.edges.has(filter)).toBe(true);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(handle.getNsState().status).toBe('fallback');
    handle.destroy();
  });

  it('restores the direct audio graph on a failed worker handoff and retries cleanly', async () => {
    const { engine, raw, source, filter, worker, processor } = graph();
    worker.postMessage.mockImplementationOnce(() => { throw new Error('failed to transfer port'); });
    const handle = engine.createVoiceProcessor(raw.stream)!;
    await Promise.resolve();
    expect(handle.getNsState().status).toBe('fallback');
    expect(source.edges.has(filter)).toBe(true);
    expect(source.edges.has(processor)).toBe(false);
    expect(worker.terminate).toHaveBeenCalledOnce();
    handle.setNsConfig({ enabled: true });
    await Promise.resolve();
    expect(source.edges.has(processor)).toBe(true);
    handle.destroy();
  });

  it('releases the virtual track on teardown while in direct bypass', () => {
    const { engine, raw, output } = graph();
    const handle = engine.createVoiceProcessor(raw.stream, { nsEnabled: false, inputGain: 1.5 })!;
    handle.setInputGain(1);
    expect(handle.stream).toBe(raw.stream);
    handle.destroy();
    handle.destroy();
    expect(raw.track.stop).not.toHaveBeenCalled();
    expect(output.track.stop).toHaveBeenCalledOnce();
    expect(engine.isLocalMicTrack(raw.stream.getAudioTracks()[0])).toBe(false);
  });

  it('rolls back local microphone registration if graph creation fails', () => {
    const { engine, raw, ctx } = graph();
    ctx.createMediaStreamDestination.mockImplementation(() => { throw new Error('no destination'); });
    expect(engine.createVoiceProcessor(raw.stream)).toBeNull();
    expect(engine.isLocalStream(raw.stream)).toBe(false);
    expect(raw.track.stop).not.toHaveBeenCalled();
  });

  it('does not leave a virtual recording track running if the analyser fails', () => {
    const { engine, raw, output } = graph();
    const handle = engine.createVoiceProcessor(raw.stream, { nsEnabled: false })!;
    expect(handle.createRecordingBranch()).toBeNull();
    expect(output.track.stop).toHaveBeenCalledOnce();
    expect(raw.track.stop).not.toHaveBeenCalled();
    handle.destroy();
  });
});
