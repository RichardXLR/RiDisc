import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RTCMesh, type RTCPeerProfile } from '../packages/core/src/rtc.js';

class Track extends EventTarget {
  readonly id = crypto.randomUUID();
  readyState = 'live';
  constructor(readonly kind: 'video' | 'audio') { super(); }
}
class Stream {
  readonly id = crypto.randomUUID();
  constructor(readonly tracks: Track[]) {}
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter(track => track.kind === 'video'); }
  getTracks() { return [...this.tracks]; }
}
function source(kind: 'video' | 'audio') {
  return new Stream([new Track(kind)]) as unknown as MediaStream;
}
class Sender {
  constructor(public track: Track | null) {}
  replaceTrack = vi.fn(async (track: Track | null) => { this.track = track; });
  getParameters = () => ({ encodings: [{}] });
  setParameters = vi.fn(async () => {});
}
class Pc {
  signalingState = 'stable';
  connectionState = 'connected';
  iceConnectionState = 'connected';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  receivers: { track: Track }[] = [];
  getReceivers = () => this.receivers;
  getTransceivers = () => this.receivers.map((receiver, i) => ({
    mid: String(i), currentDirection: 'recvonly', receiver,
  }));
  setRemoteDescription = vi.fn(async (d: RTCSessionDescriptionInit) => { this.remoteDescription = d; });
  setLocalDescription = vi.fn(async (d: RTCSessionDescriptionInit) => { this.localDescription = d; });
  createAnswer = async () => ({ type: 'answer', sdp: 'mock-answer' });
  createDataChannel = (label: string) => ({ label, readyState: 'connecting', close() {} });
  addTrack = vi.fn((track: Track) => new Sender(track));
  removeTrack = vi.fn((sender: Sender) => { sender.track = null; });
  close = vi.fn(() => { this.signalingState = 'closed'; });
}
function profile(peerId: string): RTCPeerProfile {
  return { peerId, name: peerId, color: '#123456', avatar: null, voiceChannel: 'call', muted: false,
    deafened: false, screenSharing: true, cameraOn: true, micAvailable: true, stateSeq: 1 };
}

describe('RTCMesh call media lifecycle', () => {
  let mesh: RTCMesh;
  let local: RTCPeerProfile;
  let entry: ReturnType<RTCMesh['ensurePeer']>;
  let pc: Pc;
  const sendSignal = vi.fn();
  const onRemoteScreenStream = vi.fn();
  const meta = { type: 'media-meta', seq: 3, screenVideoMid: '0', cameraMid: '1', voiceMid: '2',
    screenAudioMid: '3', watchPartyVideoMid: '4', watchPartyAudioMid: '5' };
  const bind = async () => {
    pc.receivers = (['video', 'video', 'audio', 'audio', 'video', 'audio'] as const)
      .map(kind => ({ track: new Track(kind) }));
    await mesh.handleSignal('A', meta);
    expect(entry.remoteScreenStream?.getTracks()).toHaveLength(2);
    expect(entry.remoteCameraStream?.getTracks()).toHaveLength(1);
    expect(entry.remoteVoiceStream?.getTracks()).toHaveLength(1);
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaStream', Stream);
    vi.stubGlobal('RTCPeerConnection', Pc);
    local = profile('B');
    mesh = new RTCMesh({ localPeerId: 'B', getLocalProfile: () => local, signaling: { sendSignal }, onRemoteScreenStream });
    entry = mesh.ensurePeer('A', profile('A'));
    pc = entry.pc as unknown as Pc;
  });
  afterEach(() => {
    mesh.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it('clears call-only receivers immediately on local leave while preserving the room movie', async () => {
    await bind();
    local.voiceChannel = null;
    mesh.syncMediaToAllPeers();
    expect(entry.remoteVoiceStream).toBeNull();
    expect(entry.remoteScreenStream).toBeNull();
    expect(entry.remoteCameraStream).toBeNull();
    expect(entry.remoteWatchPartyStream?.getTracks()).toHaveLength(2);
    await mesh.handleSignal('A', { ...meta, seq: 4 });
    expect(entry.remoteScreenStream).toBeNull();
    expect(entry.remoteCameraStream).toBeNull();
  });
  it('does not resurrect video when track metadata follows a remote channel change', async () => {
    await bind();
    mesh.reconcilePeers([{ ...profile('A'), voiceChannel: 'other', stateSeq: 2 }]);
    await mesh.handleSignal('A', { ...meta, seq: 4 });
    expect(entry.remoteScreenStream).toBeNull();
    expect(entry.remoteCameraStream).toBeNull();
    expect(entry.remoteWatchPartyStream?.getTracks()).toHaveLength(2);
  });
  it('does not reattach stopped camera and screen through leftover mids', async () => {
    await bind();
    mesh.reconcilePeers([{ ...profile('A'), screenSharing: false, cameraOn: false, stateSeq: 2 }]);
    expect(entry.remoteScreenStream).toBeNull();
    expect(entry.remoteCameraStream).toBeNull();
    expect(entry.remoteVoiceStream?.getAudioTracks()).toEqual([pc.receivers[2]!.track]);
    expect(entry.remoteWatchPartyStream?.getTracks()).toHaveLength(2);
  });
  it('does not mix unlabelled audio with an explicitly identified microphone', async () => {
    pc.receivers = [{ track: new Track('audio') }, { track: new Track('audio') }];
    await mesh.handleSignal('A', { type: 'media-meta', seq: 3, voiceMid: '1' });
    expect(entry.remoteVoiceStream?.getTracks()).toEqual([pc.receivers[1]!.track]);
  });
  it('drops a vanished video receiver even if the last media announcement is still present', async () => {
    await bind();
    pc.receivers[0]!.track.readyState = 'ended';
    pc.receivers[1]!.track.readyState = 'ended';
    await mesh.handleSignal('A', { ...meta, seq: 4 });
    expect(entry.remoteScreenStream).toBeNull();
    expect(entry.remoteCameraStream).toBeNull();
  });
  it('rejects late callbacks from a replaced connection with the same peer ID', () => {
    const close = entry.pc.onconnectionstatechange!;
    const track = entry.pc.ontrack!;
    mesh.removePeer('A');
    const fresh = mesh.ensurePeer('A', profile('A'));
    pc.connectionState = 'closed';
    close.call(entry.pc, new Event('connectionstatechange'));
    expect(mesh.peers.get('A')).toBe(fresh);
    const video = source('video');
    track.call(entry.pc, { streams: [video], track: video.getTracks()[0], receiver: {} } as unknown as RTCTrackEvent);
    expect(onRemoteScreenStream).not.toHaveBeenCalled();
  });
  it('does not open a native viewer for a peer in a different call', async () => {
    local.voiceChannel = 'another';
    await mesh.handleSignal('A', { type: 'native-stream-signal', action: 'offer', sessionId: 's1', sdp: 'offer' });
    expect(entry.nativeStreamPc).toBeNull();
  });
  it('stops a native viewer on local leave and ignores its old callbacks', async () => {
    await mesh.handleSignal('A', { type: 'native-stream-signal', action: 'offer', sessionId: 's1', sdp: 'offer' });
    const viewer = entry.nativeStreamPc!;
    expect(viewer).toBeTruthy();
    local.voiceChannel = null;
    mesh.syncMediaToAllPeers();
    expect(viewer.close).toHaveBeenCalledOnce();
    expect(entry.nativeStreamPc).toBeNull();
  });
  const native = (sessionId: string, action = 'offer') => mesh.handleSignal('A', {
    type: 'native-stream-signal', action, sessionId, sdp: 'sdp-' + sessionId,
  });
  it('never replaces the current native stream with a delayed old offer', async () => {
    await native('first');
    await native('next');
    const current = entry.nativeStreamPc;
    await native('first', 'stop');
    await native('first');
    expect(entry.nativeStreamPc).toBe(current);
    expect(entry.nativeStreamSessionId).toBe('next');
    await native('next', 'stop');
    await native('next');
    expect(entry.nativeStreamPc).toBeNull();
  });
  it('answers a retransmitted offer without resetting live playback', async () => {
    await native('share');
    const viewer = entry.nativeStreamPc!;
    sendSignal.mockClear();
    await native('share');
    expect(entry.nativeStreamPc).toBe(viewer);
    expect(viewer.close).not.toHaveBeenCalled();
    expect(sendSignal).toHaveBeenCalledWith('A', expect.objectContaining({ action: 'answer', sdp: 'mock-answer' }));
  });
  it('permits the viewer to return to the same broadcast after leaving voice', async () => {
    await native('same');
    const previous = entry.nativeStreamPc;
    await mesh.handleSignal('A', { type: 'native-stream-signal', action: 'stop',
      reason: 'viewer-left', sessionId: 'same' });
    expect(entry.nativeStreamPc).toBeNull();
    await native('same');
    expect(entry.nativeStreamPc).toBeTruthy();
    expect(entry.nativeStreamPc).not.toBe(previous);
  });
  it('recovers a disconnected native stream once but leaves brief interruptions alone', async () => {
    await native('live');
    const viewer = entry.nativeStreamPc!;
    const ice = (state: RTCIceConnectionState) => {
      Object.assign(viewer, { iceConnectionState: state });
      viewer.oniceconnectionstatechange?.(new Event('iceconnectionstatechange'));
    };
    ice('connected');
    ice('disconnected');
    await vi.advanceTimersByTimeAsync(1000);
    ice('connected');
    await vi.advanceTimersByTimeAsync(7000);
    expect(entry.nativeStreamPc).toBe(viewer);
    ice('disconnected');
    await vi.advanceTimersByTimeAsync(7000);
    expect(entry.nativeStreamPc).toBeNull();
    expect(sendSignal.mock.calls.filter(([, data]) => data.action === 'request-offer')).toHaveLength(1);
    expect(sendSignal.mock.calls.filter(([, data]) => data.action === 'fallback-needed')).toHaveLength(0);
  });
  it.each([
    ['setLocalVoiceStream', 'voiceAudio', 'audio'], ['setLocalCameraStream', 'cameraVideo', 'video'],
    ['setLocalScreenStream', 'screenVideo', 'video'], ['setLocalScreenStream', 'screenAudio', 'audio'],
    ['setLocalWatchPartyStream', 'watchPartyVideo', 'video'], ['setLocalWatchPartyStream', 'watchPartyAudio', 'audio'],
  ] as const)('recovers %s (%s) after replaceTrack needs new negotiation', async (method, slot, kind) => {
    mesh[method](source(kind));
    const original = entry.senders[slot] as unknown as Sender;
    original.replaceTrack.mockRejectedValueOnce(new DOMException('requires renegotiation', 'InvalidModificationError'));
    const next = source(kind);
    mesh[method](next);
    await vi.advanceTimersByTimeAsync(0);
    expect(entry.senders[slot]?.track).toBe(next.getTracks()[0]);
    expect(pc.removeTrack).toHaveBeenCalledWith(original);
    expect(pc.addTrack).toHaveBeenCalledTimes(2);
  });
  it('does not publish the previous choice after switching A → B → A during a pending replacement', async () => {
    const original = source('video');
    mesh.setLocalScreenStream(original);
    const sender = entry.senders.screenVideo as unknown as Sender;
    let complete!: () => void;
    sender.replaceTrack.mockImplementationOnce(track => new Promise<void>(resolve => {
      complete = () => { sender.track = track; resolve(); };
    }));
    mesh.setLocalScreenStream(source('video'));
    mesh.setLocalScreenStream(original);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(entry.senders.screenVideo?.track).toBe(original.getTracks()[0]);
  });
  it('never restores a sender after a late replacement completes following leave', async () => {
    mesh.setLocalVoiceStream(source('audio'));
    const sender = entry.senders.voiceAudio as unknown as Sender;
    let complete!: () => void;
    sender.replaceTrack.mockImplementationOnce(track => new Promise<void>(resolve => {
      complete = () => { sender.track = track; resolve(); };
    }));
    mesh.setLocalVoiceStream(source('audio'));
    local.voiceChannel = null;
    mesh.syncMediaToAllPeers();
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(entry.senders.voiceAudio).toBeNull();
    expect(sender.track).toBeNull();
  });
});
