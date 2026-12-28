import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInitialAppState } from '../packages/ui/src/controllers/app-dom-state.js';
import { createVoiceCameraController } from '../packages/ui/src/controllers/voice-camera-controller.js';
import { createChatAudioController } from '../packages/ui/src/controllers/chat-audio-controller.js';
import { createScreenShareController } from '../packages/ui/src/controllers/screen-share-controller.js';

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function stream(kind: 'audio' | 'video') {
  const track = Object.assign(new EventTarget(), {
    kind, enabled: true, readyState: 'live', getSettings: () => ({ displaySurface: 'window' }),
    stop: vi.fn(() => { track.readyState = 'ended'; }),
  });
  return {
    track, getTracks: () => [track],
    getVideoTracks: () => kind === 'video' ? [track] : [],
    getAudioTracks: () => kind === 'audio' ? [track] : [],
  };
}

class Recorder {
  state = 'inactive';
  mimeType = 'audio/webm';
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; }
  onstop?: () => Promise<void>;
  ondataavailable?: (ev: { data: Blob }) => void;
  onerror?: () => void;
  data() { this.ondataavailable?.({ data: new Blob([new Uint8Array(300)]) }); }
}

function setup(bridge: Record<string, unknown> = { platform: 'web' }) {
  const media = { getUserMedia: vi.fn(), getDisplayMedia: vi.fn() };
  vi.stubGlobal('navigator', { userAgent: 'Chrome', mediaDevices: media });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('MediaRecorder', Recorder);
  const state = createInitialAppState(bridge as never);
  state.joined = true;
  state.activeCommunityId = 'room';
  state.profile.voiceChannel = 'voice';
  const rtc = {
    setLocalCameraStream: vi.fn(), setLocalScreenStream: vi.fn(), setLocalVoiceStream: vi.fn(),
    setExternalRealtimeMediaActive: vi.fn(), getIceServers: () => [], setVoiceBitrate: vi.fn(),
  };
  const el = { classList: { add: vi.fn(), remove: vi.fn() } };
  const deps = {
    state, bridge, getRtc: () => rtc, getStandaloneMicTestStream: () => null,
    els: {
      screenAudioToggle: { checked: false }, screenMonitorSelect: { value: '0' },
      screenErrorBanner: el, audioRecordBar: el, composerBar: el, audioRecTimer: {},
    },
    audio: {
      ensureContext: vi.fn(), resumeIfNeeded: async () => {}, play: vi.fn(),
      createAnalyserTap: () => null, registerLocalTrackIds: () => vi.fn(),
      stripLocalMicTracksFromScreenStream: (s: unknown) => ({ stream: s }),
      detachMonitor: vi.fn(), attachMonitor: vi.fn(), createVoiceProcessor: () => null,
    },
    modalFocusTrap: { close: vi.fn(), open: vi.fn() },
    isDestroyed: () => false, toast: vi.fn(), bumpStateSeq: vi.fn(), stopMicTestSafe: vi.fn(),
    syncVoiceSidetone: vi.fn(), syncVoiceStateToBridge: vi.fn(), syncStreamActiveBodyClass: vi.fn(),
    renderAll: vi.fn(), renderChannels: vi.fn(), renderMembers: vi.fn(), renderControls: vi.fn(),
    renderVoiceStage: vi.fn(), renderNsUi: vi.fn(), syncActiveAudioPlayerGain: vi.fn(),
    joinVoiceChannel: vi.fn(), sendChatMessage: vi.fn(), updateSpeakingDOM: vi.fn(),
    updateSpeakingLevelDOM: vi.fn(),
  };
  const screen = createScreenShareController(deps as never);
  const voice = createVoiceCameraController({
    ...deps, stopScreenShare: screen.stopScreenShare, isNativeBroadcastActive: screen.isNativeBroadcastActive,
  } as never);
  const chat = createChatAudioController(deps as never);
  return { ...deps, media, rtc, screen, voice, chat };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('Room media permissions', () => {
  it('discards a late camera grant after leaving and rejoining, preserving a newer pending request', async () => {
    const { media, state, voice, rtc } = setup();
    const first = pending<unknown>(), second = pending<unknown>();
    media.getUserMedia.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const old = voice.toggleCamera();
    voice.leaveVoiceChannel({ silent: true });
    state.profile.voiceChannel = 'voice';
    const next = voice.toggleCamera();
    const stale = stream('video'), live = stream('video');
    first.resolve(stale);
    await old;
    expect(stale.track.stop).toHaveBeenCalledOnce();
    expect(state.isTogglingCamera).toBe(true);
    expect(state.localCameraStream).toBeNull();
    second.resolve(live);
    await next;
    expect(rtc.setLocalCameraStream).toHaveBeenLastCalledWith(live);
    expect(state.isTogglingCamera).toBe(false);
  });

  it('does not reopen microphone permissions after a cancelled join', async () => {
    const { media, state, voice } = setup();
    state.profile.voiceChannel = null;
    const mic = pending<unknown>();
    media.getUserMedia.mockReturnValueOnce(mic.promise);
    const join = voice.joinVoiceChannel('voice');
    voice.cancelPendingVoiceJoin();
    mic.reject(new DOMException('unavailable', 'OverconstrainedError'));
    await join;
    expect(media.getUserMedia).toHaveBeenCalledOnce();
    expect(state.profile.voiceChannel).toBeNull();
  });

  it('does not unmute a listener when a moderator mutes during microphone setup', async () => {
    const { media, state, voice, rtc } = setup();
    state.profile.micAvailable = false;
    state.profile.muted = true;
    const mic = stream('audio');
    media.getUserMedia.mockResolvedValue(mic);
    voice.toggleMute();
    voice.applyOwnerForcedVoiceState({ forceMuted: true, forceDeafened: false });
    await vi.waitFor(() => expect(mic.track.stop).toHaveBeenCalledOnce());
    expect(state.profile.muted).toBe(true);
    expect(rtc.setLocalVoiceStream).not.toHaveBeenCalled();
  });

  it.each([false, true])('preserves local mute and deafen=%s when overlapping owner locks end', deafened => {
    const { state, voice } = setup();
    const mic = stream('audio');
    mic.track.enabled = false;
    state.localVoiceStream = mic as never;
    state.profile.muted = true;
    state.profile.deafened = deafened;
    state.prevMutedBeforeDeafen = true;
    voice.applyOwnerForcedVoiceState({ forceMuted: true, forceDeafened: false });
    voice.applyOwnerForcedVoiceState({ forceMuted: true, forceDeafened: true });
    voice.releaseOwnerForcedVoiceLocks();
    expect(state.profile.deafened).toBe(deafened);
    expect(state.profile.muted).toBe(true);
    expect(mic.track.enabled).toBe(false);
  });

  it('never rejoins voice from an obsolete display picker, even in the same room', async () => {
    const { media, screen, voice, state, joinVoiceChannel, rtc } = setup();
    const picker = pending<unknown>();
    media.getDisplayMedia.mockReturnValueOnce(picker.promise);
    const start = screen.startScreenShare();
    voice.leaveVoiceChannel({ silent: true });
    const capture = stream('video');
    picker.resolve(capture);
    await start;
    expect(capture.track.stop).toHaveBeenCalledOnce();
    expect(joinVoiceChannel).not.toHaveBeenCalled();
    expect(state.profile.screenSharing).toBe(false);
    expect(rtc.setLocalScreenStream).not.toHaveBeenCalledWith(capture, expect.anything(), expect.anything());
  });

  it('releases screen capture immediately if voice permissions are still pending', async () => {
    const { media, screen, voice, state, joinVoiceChannel } = setup();
    state.profile.voiceChannel = null;
    const join = pending<void>();
    joinVoiceChannel.mockReturnValue(join.promise);
    const capture = stream('video');
    media.getDisplayMedia.mockResolvedValue(capture);
    const start = screen.startScreenShare();
    await vi.waitFor(() => expect(joinVoiceChannel).toHaveBeenCalledOnce());
    voice.cancelPendingVoiceJoin();
    expect(capture.track.stop).toHaveBeenCalledOnce();
    join.resolve();
    await start;
    expect(state.localScreenStream).toBeNull();
  });

  it('stops a native broadcast that starts after cancellation without activating fallback capture', async () => {
    const broadcast = pending<unknown>();
    const bridge = {
      platform: 'desktop', startNativeScreenCapture: vi.fn(), readNativeScreenFrame: vi.fn(),
      nativeRtcStartBroadcast: vi.fn(() => broadcast.promise), nativeRtcStopBroadcast: vi.fn(async () => {}),
      nativeRtcAddPeer: vi.fn(), nativeRtcAcceptAnswer: vi.fn(),
    };
    const { screen, voice, state } = setup(bridge);
    const start = screen.startScreenShare();
    await vi.waitFor(() => expect(bridge.nativeRtcStartBroadcast).toHaveBeenCalledOnce());
    voice.leaveVoiceChannel({ silent: true });
    broadcast.resolve({ sessionId: 'old' });
    await start;
    expect(bridge.nativeRtcStopBroadcast).toHaveBeenCalledOnce();
    expect(bridge.startNativeScreenCapture).not.toHaveBeenCalled();
    expect(screen.isNativeBroadcastActive()).toBe(false);
    expect(state.localScreenStream).toBeNull();
  });
});

describe('Voice notes', () => {
  it('stops a late mic grant without affecting a newer recording', async () => {
    const { chat, media, state } = setup();
    const first = pending<unknown>(), stale = stream('audio'), live = stream('audio');
    media.getUserMedia.mockReturnValueOnce(first.promise).mockResolvedValueOnce(live);
    const start = chat.startAudioRecording();
    await vi.waitFor(() => expect(media.getUserMedia).toHaveBeenCalledOnce());
    chat.cancelAudioRecording();
    await chat.startAudioRecording();
    first.resolve(stale);
    await start;
    expect(stale.track.stop).toHaveBeenCalledOnce();
    expect(state.recording.stream).toBe(live);
    chat.cancelAudioRecording();
    expect(live.track.stop).toHaveBeenCalledOnce();
    expect(state.recording.timer).toBeNull();
  });

  it('ignores old recorder events and does not send a draft after microphone loss', async () => {
    const { chat, media, state, sendChatMessage } = setup();
    media.getUserMedia.mockImplementation(async () => stream('audio'));
    await chat.startAudioRecording();
    const old = state.recording.recorder as unknown as Recorder;
    chat.cancelAudioRecording();
    await chat.startAudioRecording();
    const next = state.recording.recorder as unknown as Recorder;
    old.data();
    old.onerror?.();
    await old.onstop?.();
    expect(state.recording.recorder).toBe(next);
    expect(state.recording.chunks).toHaveLength(0);
    next.data();
    await next.onstop?.();
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(state.recording.active).toBe(false);
  });

  it.each([true, false])('validates the recording session while encoding, cancelled=%s', async cancelled => {
    const { chat, media, state, sendChatMessage } = setup();
    let complete!: () => void;
    vi.stubGlobal('FileReader', class {
      result = 'data:audio/webm;base64,AAAA';
      onload?: () => void;
      readAsDataURL() { complete = () => this.onload?.(); }
    });
    media.getUserMedia.mockResolvedValue(stream('audio'));
    state.activeDmPeerId = 'recipient';
    await chat.startAudioRecording();
    const recorder = state.recording.recorder as unknown as Recorder;
    chat.finishAndSendAudioRecording();
    chat.finishAndSendAudioRecording();
    recorder.data();
    const sending = recorder.onstop?.();
    if (cancelled) chat.cancelAudioRecording();
    complete();
    await sending;
    expect(sendChatMessage).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    if (!cancelled) expect(sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ targetDmPeerId: 'recipient' }));
  });
});
