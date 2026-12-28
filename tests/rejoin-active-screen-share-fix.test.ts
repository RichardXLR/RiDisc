import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RTCMesh, type NativeStreamSignalPayload } from '../packages/core/src/index.js';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

class FakeDataChannel {
  label: string;
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType: BinaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];

  constructor(label: string) {
    this.label = label;
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 'closed';
  }
}

class FakeRTCPeerConnection {
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'connected';
  iceConnectionState: RTCIceConnectionState = 'connected';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onnegotiationneeded: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;
  ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null = null;
  private senders: Array<{ track: MediaStreamTrack | null; getParameters: () => { encodings: unknown[] }; setParameters: () => Promise<void> }> = [];
  private receivers: Array<{ track: MediaStreamTrack | null }> = [];
  private transceivers: Array<{ sender: unknown; receiver: unknown; mid: string | null; direction: string; currentDirection: string }> = [];

  createDataChannel(label: string): FakeDataChannel {
    return new FakeDataChannel(label);
  }

  addTrack(track: MediaStreamTrack): unknown {
    const sender = {
      track,
      getParameters: () => ({ encodings: [{}] }),
      setParameters: async () => {},
      replaceTrack: async (next: MediaStreamTrack | null) => {
        sender.track = next;
      },
    };
    this.senders.push(sender);
    this.transceivers.push({
      sender,
      receiver: { track: null },
      mid: String(this.transceivers.length),
      direction: 'sendrecv',
      currentDirection: 'sendrecv',
    });
    return sender;
  }

  removeTrack(): void {}

  getSenders(): unknown[] {
    return this.senders;
  }

  getReceivers(): unknown[] {
    return this.receivers;
  }

  getTransceivers(): unknown[] {
    return this.transceivers;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  async addIceCandidate(): Promise<void> {}

  async getStats(): Promise<Map<string, unknown>> {
    return new Map();
  }

  close(): void {
    this.signalingState = 'closed';
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  }
}

describe('Rejoin active screen-share recovery (eliminates stuck "Conectando transmissão...")', () => {
  const origRTCPeerConnection = globalThis.RTCPeerConnection;

  afterEach(() => {
    globalThis.RTCPeerConnection = origRTCPeerConnection;
    vi.restoreAllMocks();
  });

  it('RTCMesh.requestRemoteScreenStream() emits native-stream-signal request-offer + media-meta-req and streamer forwards request-offer to onNativeStreamSignal', async () => {
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;

    const viewerOutbound: Array<{ to: string; data: Record<string, unknown> }> = [];
    const streamerReceivedNative: Array<{ from: string; msg: NativeStreamSignalPayload }> = [];

    const viewer = new RTCMesh({
      localPeerId: '12D3KooWViewerRejoin000000000000000000000000000001',
      signaling: {
        sendSignal: (to, data) => {
          viewerOutbound.push({ to, data });
        },
      },
      getLocalProfile: () => ({
        peerId: '12D3KooWViewerRejoin000000000000000000000000000001',
        name: 'Viewer',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
    });

    const streamer = new RTCMesh({
      localPeerId: '12D3KooWStreamerLive000000000000000000000000000002',
      signaling: {
        sendSignal: () => {},
      },
      onNativeStreamSignal: (from, msg) => {
        streamerReceivedNative.push({ from, msg });
      },
      getLocalProfile: () => ({
        peerId: '12D3KooWStreamerLive000000000000000000000000000002',
        name: 'Streamer',
        color: '#23a55a',
        avatar: null,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: true,
        micAvailable: true,
        stateSeq: 1,
      }),
    });

    try {
      const streamerId = '12D3KooWStreamerLive000000000000000000000000000002';
      const viewerId = '12D3KooWViewerRejoin000000000000000000000000000001';

      // Viewer rejoins room and sees Streamer is actively screenSharing=true
      viewer.reconcilePeers([
        {
          peerId: streamerId,
          name: 'Streamer',
          color: '#23a55a',
          avatar: null,
          voiceChannel: 'voz-principal',
          muted: false,
          deafened: false,
          screenSharing: true,
          micAvailable: true,
          stateSeq: 5,
        },
      ]);

      // Viewer actively requests screen stream (via click OR auto-watchdog)
      viewer.requestRemoteScreenStream(streamerId);

      // Extract the native-stream-signal request-offer sent over signaling or open DataChannel
      const peerEntry = viewer.peers.get(streamerId)!;
      const dcSent = ((peerEntry.dc as unknown as FakeDataChannel | null)?.sent ?? [])
        .filter((s): s is string => typeof s === 'string')
        .map((s) => {
          const parsed = JSON.parse(s) as Record<string, unknown>;
          return parsed.type === 'rtc-signal' && parsed.data && typeof parsed.data === 'object'
            ? (parsed.data as Record<string, unknown>)
            : parsed;
        });
      const allViewerMsgs = [...viewerOutbound.map((x) => x.data), ...dcSent];
      const reqOffer = allViewerMsgs.find(
        (m) => m.type === 'native-stream-signal' && m.action === 'request-offer'
      );
      expect(reqOffer).toBeDefined();

      // Deliver request-offer to Streamer's RTCMesh -> MUST invoke onNativeStreamSignal!
      await streamer.handleSignal(viewerId, reqOffer!);
      expect(streamerReceivedNative.length).toBe(1);
      expect(streamerReceivedNative[0]?.from).toBe(viewerId);
      expect(streamerReceivedNative[0]?.msg.action).toBe('request-offer');
    } finally {
      viewer.destroy();
      streamer.destroy();
    }
  });

  it('RTCMesh watchdog automatically requests missing screen stream when connected peer has screenSharing=true and no remoteScreenStream', () => {
    globalThis.RTCPeerConnection = FakeRTCPeerConnection as unknown as typeof RTCPeerConnection;

    const viewer = new RTCMesh({
      localPeerId: '12D3KooWViewerWatchdog0000000000000000000000000001',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => ({
        peerId: '12D3KooWViewerWatchdog0000000000000000000000000001',
        name: 'Viewer',
        color: '#5865f2',
        avatar: null,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 1,
      }),
    });

    try {
      const streamerId = '12D3KooWStreamerWatch00000000000000000000000000002';
      const spy = vi.spyOn(viewer, 'requestRemoteScreenStream');
      viewer.reconcilePeers([
        {
          peerId: streamerId,
          name: 'Streamer',
          color: '#23a55a',
          avatar: null,
          voiceChannel: 'voz-principal',
          muted: false,
          deafened: false,
          screenSharing: true,
          micAvailable: true,
          stateSeq: 10,
        },
      ]);
      const entry = viewer.peers.get(streamerId)!;
      (entry.pc as unknown as FakeRTCPeerConnection).signalingState = 'stable';
      entry.makingOffer = false;
      entry.lastSelfHealAt = 0;

      // Invoke private checkSignalingWatchdog -> MUST auto-heal missing screen stream!
      (viewer as unknown as { checkSignalingWatchdog: () => void }).checkSignalingWatchdog();
      expect(spy).toHaveBeenCalledWith(streamerId);
    } finally {
      viewer.destroy();
    }
  });

  it('wires nativeBroadcastPeerState retry, request-offer handling, and viewer-side requestRemoteScreenStream in app-controller.ts', () => {
    const ctrl = readUiControllersSource();

    expect(ctrl).toContain('nativeBroadcastPeerState');
    expect(ctrl).toContain("if (msg.action === 'request-offer')");
    expect(ctrl).toContain('negotiateNativeBroadcastPeer(fromPeerId, { force: true })');
    expect(ctrl).toContain('requestRemoteScreenStream?.(peerId)');
    expect(ctrl).toContain('rtcExt.requestRemoteScreenStream(targetId)');
    expect(ctrl).toContain('unansweredTooLong');
  });
});
