import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RTCMesh, type RTCPeerProfile } from '../packages/core/src/rtc.ts';

class Channel extends EventTarget {
  bufferedAmount = 0;
  readyState: RTCDataChannelState = 'connecting';
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  send = vi.fn();
  constructor(readonly label: string) { super(); }
  open() {
    this.readyState = 'open';
    this.onopen?.();
    this.dispatchEvent(new Event('open'));
  }
  close() {
    this.readyState = 'closed';
    this.onclose?.();
    this.dispatchEvent(new Event('close'));
  }
  receive(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data }));
  }
}

class Connection {
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'connected';
  iceConnectionState: RTCIceConnectionState = 'connected';
  createDataChannel = vi.fn((label: string) => new Channel(label));
  getTransceivers = () => [];
  getReceivers = () => [];
  ondatachannel: ((event: { channel: Channel }) => void) | null = null;
  receive(label: string) {
    const dc = new Channel(label);
    this.ondatachannel?.({ channel: dc });
    dc.open();
    return dc;
  }
  close() { this.signalingState = 'closed'; }
}

const local: RTCPeerProfile = {
  peerId: 'B', name: 'B', color: '#5865f2', avatar: null, voiceChannel: null,
  muted: false, deafened: false, screenSharing: false, micAvailable: true, stateSeq: 1,
};

describe('data channels during peer recovery', () => {
  const onFileData = vi.fn();
  const onFileChannelClose = vi.fn();
  let mesh: RTCMesh;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('RTCPeerConnection', Connection);
    mesh = new RTCMesh({
      localPeerId: local.peerId, getLocalProfile: () => local,
      signaling: { sendSignal: vi.fn() }, onFileData, onFileChannelClose,
    });
  });
  afterEach(() => {
    mesh.destroy();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('repairs the chat channel without dropping an established voice connection', async () => {
    const peer = mesh.ensurePeer('A');
    const initial = peer.dc as unknown as Channel;
    initial.open();
    initial.close();
    await vi.advanceTimersByTimeAsync(3000);
    const repaired = peer.dc as unknown as Channel;
    expect(repaired).not.toBe(initial);
    expect(repaired.label).toBe('litecord');
    repaired.open();
    expect(mesh.peers.get('A')).toBe(peer);
    expect(mesh.sendToPeerById('A', { type: 'chat' })).toBe(true);
    expect(repaired.send).toHaveBeenCalledWith('{"type":"chat"}');
    const pc = peer.pc as unknown as Connection;
    expect(pc.createDataChannel.mock.calls.filter(([label]) => label === 'litecord')).toHaveLength(2);
  });

  it('leaves control channel repair to its original creator', async () => {
    const peer = mesh.ensurePeer('C');
    const pc = peer.pc as unknown as Connection;
    pc.receive('litecord').close();
    await vi.advanceTimersByTimeAsync(3000);
    expect(pc.createDataChannel).not.toHaveBeenCalled();
    pc.receive('litecord');
    expect(mesh.sendToPeerById('C', { type: 'chat' })).toBe(true);
  });

  it('unblocks pending uploads on the first open channel during simultaneous reconnects', async () => {
    const peer = mesh.ensurePeer('A');
    const pending = mesh.ensureFileChannel('A');
    const pc = peer.pc as unknown as Connection;
    const remote = pc.receive('litecord-file');
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBe(remote);
    expect(await mesh.ensureFileChannel('A')).toBe(remote);
  });

  it('keeps both ends receiving on simultaneous file channel opens until the last one closes', async () => {
    const peer = mesh.ensurePeer('A');
    const own = peer.fileDc as unknown as Channel;
    own.open();
    const pc = peer.pc as unknown as Connection;
    const remote = pc.receive('litecord-file');
    const buf = new ArrayBuffer(7);
    own.receive(buf);
    remote.receive(buf);
    expect(onFileData).toHaveBeenCalledTimes(2);
    remote.close();
    expect(onFileChannelClose).not.toHaveBeenCalled();
    expect(await mesh.ensureFileChannel('A')).toBe(own);
    own.close();
    expect(onFileChannelClose).toHaveBeenCalledWith('A');
  });

  it('does not let a later ArrayBuffer overtake a Blob still decoding on the same channel', async () => {
    const peer = mesh.ensurePeer('A');
    const channel = peer.fileDc as unknown as Channel;
    channel.open();
    channel.receive(new Blob(['123']));
    channel.receive(new ArrayBuffer(7));
    await vi.advanceTimersByTimeAsync(0);
    expect(onFileData.mock.calls.map(([, buf]) => buf.byteLength)).toEqual([3, 7]);
  });

  it('never gives an upload a revoked channel when admission changes while opening', async () => {
    let admitted = true;
    mesh.setPeerAdmissionGate(() => admitted);
    const peer = mesh.ensurePeer('A');
    const channel = peer.fileDc as unknown as Channel;
    const pending = mesh.ensureFileChannel('A');
    admitted = false;
    channel.open();
    expect(await pending).toBeNull();
    expect(await mesh.ensureFileChannel('A')).toBeNull();
  });

  it('settles a blocked send as soon as its channel is replaced', async () => {
    const peer = mesh.ensurePeer('A');
    const original = peer.dc as unknown as Channel;
    original.open();
    original.bufferedAmount = 128 * 1024;
    const pending = mesh.sendDataWithBackpressure('A', { type: 'chat', text: 'old' });
    const pc = peer.pc as unknown as Connection;
    const fresh = pc.receive('litecord');
    expect(original.readyState).toBe('closed');
    expect(await pending).toBe(false);
    expect(fresh.send).not.toHaveBeenCalledWith(expect.stringContaining('"old"'));
  });

  it('settles a blocked send on teardown even without a browser close event', async () => {
    const peer = mesh.ensurePeer('A');
    const dc = peer.dc as unknown as Channel;
    dc.open();
    dc.bufferedAmount = 128 * 1024;
    dc.close = () => { dc.readyState = 'closing'; };
    const pending = mesh.sendDataWithBackpressure('A', { type: 'chat' });
    mesh.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toBe(false);
  });

  it('retires a stuck file channel after the last pending uploader times out', async () => {
    const peer = mesh.ensurePeer('A');
    const stalled = peer.fileDc as unknown as Channel;
    const first = mesh.ensureFileChannel('A', 1000);
    const second = mesh.ensureFileChannel('A', 2000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toBeNull();
    expect(stalled.readyState).toBe('connecting');
    expect(onFileChannelClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await second).toBeNull();
    expect(onFileChannelClose).toHaveBeenCalledTimes(1);
    expect(onFileChannelClose).toHaveBeenCalledWith('A');
    const retry = mesh.ensureFileChannel('A');
    expect(peer.fileDc).not.toBe(stalled);
    const replacement = peer.fileDc as unknown as Channel;
    replacement.open();
    expect(await retry).toBe(replacement);
    mesh.removePeer('A');
    expect(onFileChannelClose).toHaveBeenLastCalledWith('A', 'peer-removed');
  });

  it('cancels pending uploads immediately on teardown even without a browser close event', async () => {
    const peer = mesh.ensurePeer('A');
    const channel = peer.fileDc as unknown as Channel;
    channel.close = () => { channel.readyState = 'closing'; };
    const pending = mesh.ensureFileChannel('A');
    mesh.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toBeNull();
  });
});
