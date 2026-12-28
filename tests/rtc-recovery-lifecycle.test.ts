import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RTCMesh, type RTCPeerProfile } from '../packages/core/src/rtc.ts';

// Reproduce the stable event emitted *during* a local rollback as well as on
// a real answer. These transitions have different meanings for the watchdog.
class PeerConnection {
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onsignalingstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  getTransceivers = () => [];
  getReceivers = () => [];
  createDataChannel = (label: string) => ({ label, readyState: 'connecting', close() {} });
  createOffer = vi.fn(async (_options?: RTCOfferOptions) => ({ type: 'offer', sdp: 'v=0\r\n' }));
  createAnswer = async () => ({ type: 'answer', sdp: 'v=0\r\n' });
  addIceCandidate = vi.fn(async (_candidate: RTCIceCandidateInit) => {});
  setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.localDescription = desc.type === 'rollback' ? null : desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    this.onsignalingstatechange?.();
  });
  setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    this.onsignalingstatechange?.();
  });
  setIce(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
  close(): void {
    this.signalingState = 'closed';
  }
}

const local: RTCPeerProfile = {
  peerId: 'B', name: 'B', color: '#5865f2', avatar: null, voiceChannel: null,
  muted: false, deafened: false, screenSharing: false, micAvailable: true, stateSeq: 1,
};
const offer = { type: 'description', description: { type: 'offer', sdp: 'v=0\r\na=ice-ufrag:new\r\n' } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('RTCMesh recovery and peer lifetime', () => {
  let mesh: RTCMesh;
  const sendSignal = vi.fn();
  const onPeerConnectionChange = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('RTCPeerConnection', PeerConnection);
    mesh = new RTCMesh({
      localPeerId: local.peerId,
      getLocalProfile: () => local,
      signaling: { sendSignal },
      onPeerConnectionChange,
    });
  });

  afterEach(() => {
    mesh.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('backs off unanswered offers, escalates to an ICE restart and resets after an answer', async () => {
    const peer = mesh.ensurePeer('A');
    const pc = peer.pc as unknown as PeerConnection;
    mesh.requestRenegotiate('A');
    await peer.signalQueue;
    await vi.advanceTimersByTimeAsync(2000);
    expect(pc.createOffer).toHaveBeenCalledTimes(2);
    expect(pc.createOffer).toHaveBeenLastCalledWith(undefined);
    await vi.advanceTimersByTimeAsync(3000);
    expect(pc.createOffer).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pc.createOffer).toHaveBeenCalledTimes(3);
    expect(pc.createOffer).toHaveBeenLastCalledWith({ iceRestart: true });

    await mesh.handleSignal('A', { type: 'description', description: { type: 'answer', sdp: 'v=0\r\n' } });
    mesh.requestRenegotiate('A');
    await peer.signalQueue;
    await vi.advanceTimersByTimeAsync(2000);
    expect(pc.createOffer).toHaveBeenCalledTimes(5);
    expect(pc.createOffer).toHaveBeenLastCalledWith(undefined);
  });

  it('keeps the watchdog armed when rollback temporarily fails', async () => {
    const peer = mesh.ensurePeer('A');
    const pc = peer.pc as unknown as PeerConnection;
    mesh.requestRenegotiate('A');
    await peer.signalQueue;
    pc.setLocalDescription.mockRejectedValueOnce(new Error('rollback failed'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(pc.createOffer).toHaveBeenCalledTimes(2);
    expect(pc.createOffer).toHaveBeenLastCalledWith({ iceRestart: true });
  });

  it('preserves the healthy mid-call grace period even when the watchdog ticks', async () => {
    const peer = mesh.ensurePeer('A');
    const pc = peer.pc as unknown as PeerConnection;
    pc.setIce('connected');
    mesh.requestRenegotiate('A');
    await peer.signalQueue;
    await vi.advanceTimersByTimeAsync(2100);
    expect(pc.createOffer).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(900);
    expect(pc.createOffer).toHaveBeenCalledTimes(2);
  });

  it('retains retry backoff while WebRTC is still generating the next offer', async () => {
    const peer = mesh.ensurePeer('A');
    const pc = peer.pc as unknown as PeerConnection;
    mesh.requestRenegotiate('A');
    await peer.signalQueue;
    const delayed = deferred<{ type: string; sdp: string }>();
    pc.createOffer.mockImplementationOnce(() => delayed.promise);
    await vi.advanceTimersByTimeAsync(3000);
    delayed.resolve({ type: 'offer', sdp: 'v=0\r\n' });
    await peer.signalQueue;
    await vi.advanceTimersByTimeAsync(4000);
    expect(pc.createOffer).toHaveBeenCalledTimes(3);
    expect(pc.createOffer).toHaveBeenLastCalledWith({ iceRestart: true });
  });

  it('allows an established call to recover from brief disconnections and restarts once on a long outage', async () => {
    const peer = mesh.ensurePeer('C');
    const pc = peer.pc as unknown as PeerConnection;
    pc.setIce('connected');
    await vi.advanceTimersByTimeAsync(8000);
    sendSignal.mockClear();
    pc.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(3000);
    pc.setIce('connected');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sendSignal).not.toHaveBeenCalled();

    pc.setIce('disconnected');
    await vi.advanceTimersByTimeAsync(5000);
    expect(sendSignal.mock.calls.filter(([, msg]) => msg.type === 'renegotiate'))
      .toEqual([['C', { type: 'renegotiate', iceRestart: true }]]);
  });

  it('discards an obsolete local offer completed after the peer rejoins', async () => {
    const peer = mesh.ensurePeer('A');
    const pc = peer.pc as unknown as PeerConnection;
    const delayed = deferred<void>();
    pc.setLocalDescription.mockImplementationOnce(async desc => {
      pc.localDescription = desc;
      await delayed.promise;
    });
    mesh.requestRenegotiate('A');
    await vi.advanceTimersByTimeAsync(0);
    expect(pc.setLocalDescription).toHaveBeenCalledOnce();
    mesh.removePeer('A');
    const fresh = mesh.ensurePeer('A');
    sendSignal.mockClear();
    delayed.resolve();
    await peer.signalQueue;
    expect(sendSignal).not.toHaveBeenCalled();
    expect(mesh.peers.get('A')).toBe(fresh);
  });

  it('keeps matching ICE candidates before and behind a remote offer that requires rebuilding the connection', async () => {
    const previous = mesh.ensurePeer('C');
    const pc = previous.pc as unknown as PeerConnection;
    pc.remoteDescription = { type: 'answer', sdp: 'v=0\r\na=ice-ufrag:old\r\n' };
    previous.remoteIceUfrags.add('old');
    pc.setRemoteDescription.mockRejectedValue(new DOMException('m-line mismatch', 'InvalidModificationError'));
    const candidate = (usernameFragment: string, port: number) => ({
      type: 'candidate',
      candidate: { usernameFragment, sdpMid: '0', candidate: `candidate:1 1 udp 1 127.0.0.1 ${port} typ host` },
    });
    const early = candidate('new', 10101);
    const queued = candidate('new', 10102);
    await mesh.handleSignals([early, offer, queued, candidate('old', 10103)].map(data => ({ from: 'C', data })));
    const current = mesh.peers.get('C')!;
    expect(current).not.toBe(previous);
    expect((current.pc as unknown as PeerConnection).addIceCandidate.mock.calls)
      .toEqual([[early.candidate], [queued.candidate]]);
    expect(current.pendingCandidates).toEqual([]);
  });

  it('discards a late native screen answer and its fallback timer when the viewer leaves', async () => {
    const peer = mesh.ensurePeer('A');
    const delayed = deferred<void>();
    vi.stubGlobal('RTCPeerConnection', class extends PeerConnection {
      override setLocalDescription = vi.fn(async () => delayed.promise);
    });
    const pending = mesh.handleSignal('A', {
      type: 'native-stream-signal', action: 'offer', sessionId: 'old', sdp: 'v=0\r\n',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.nativeStreamPc?.setLocalDescription).toHaveBeenCalledOnce();
    mesh.removePeer('A');
    mesh.ensurePeer('A');
    sendSignal.mockClear();
    delayed.resolve();
    await pending;
    expect(sendSignal).not.toHaveBeenCalled();
    expect(peer.nativeConnectTimer).toBeNull();
  });

  it('ignores a late bye on a superseded control channel', () => {
    const peer = mesh.ensurePeer('A');
    const original = peer.dc!;
    const replacement = new PeerConnection().createDataChannel('litecord');
    peer.pc.ondatachannel?.({ channel: replacement } as unknown as RTCDataChannelEvent);
    original.onmessage?.(new MessageEvent('message', { data: '{"type":"bye"}' }));
    expect(mesh.peers.get('A')?.dc).toBe(replacement);
  });

  it('never publishes late RTT readings for a new call to the same peer', async () => {
    const peer = mesh.ensurePeer('A');
    const pc = peer.pc as unknown as PeerConnection;
    pc.connectionState = 'connected';
    const stats = deferred<Map<string, unknown>>();
    peer.pc.getStats = vi.fn(() => stats.promise as unknown as Promise<RTCStatsReport>);
    await vi.advanceTimersByTimeAsync(1000);
    expect(peer.pc.getStats).toHaveBeenCalledOnce();
    mesh.removePeer('A');
    mesh.ensurePeer('A');
    stats.resolve(new Map([['pair', { type: 'candidate-pair', nominated: true, currentRoundTripTime: 0.25 }]]));
    await vi.advanceTimersByTimeAsync(0);
    expect(onPeerConnectionChange).not.toHaveBeenCalled();
  });

  it('ignores late presence and signaling after shutdown', async () => {
    mesh.destroy();
    mesh.reconcilePeers([{ peerId: 'C' }]);
    await mesh.handleSignal('A', offer);
    expect(mesh.peers.size).toBe(0);
    expect(sendSignal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
