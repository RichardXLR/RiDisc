import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RTCMesh,
  RoomRendezvousMesh,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';
import {
  DOMAIN_ROOM_AUTH_V1,
  buildRoomAdmissionGrantCanonical,
  derivePasswordRoom,
  generateEd25519KeyPair,
  generateRoomSessionSecrets,
  signEd25519Bytes,
  utf8Encode,
  type RoomAdmissionGrant,
} from '../packages/protocol/src/index.ts';
import { readText, repoPath, readUiControllersSource } from './helpers.ts';

const LEGACY_STYLES_SHA256 =
  '9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB';

// ---------------------------------------------------------------------------
// Minimal Spec-Faithful Multi-Peer WebRTC Mock (Bidirectional Track Delivery)
// ---------------------------------------------------------------------------
class MockTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  muted = false;
  contentHint = '';
  _lcStreamId?: string;
  _lcMid?: string | null;
  _lcIsScreenAudio?: boolean;
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }

  addEventListener(type: string, fn: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  stop(): void {
    this.readyState = 'ended';
    for (const fn of this.listeners.get('ended') ?? []) fn();
  }
}

class MockStream {
  readonly id: string;
  private tracks: MockTrack[];

  constructor(tracks: MockTrack[] = [], id?: string) {
    this.id = id ?? `ms_${Math.random().toString(36).slice(2, 10)}`;
    this.tracks = [...tracks];
  }

  getTracks(): MockTrack[] {
    return [...this.tracks];
  }

  getAudioTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): MockTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}

class MockDC {
  readonly label: string;
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  peer: MockDC | null = null;
  sent: string[] = [];

  constructor(label: string) {
    this.label = label;
  }

  open(): void {
    if (this.readyState === 'open') return;
    this.readyState = 'open';
    this.onopen?.();
  }

  send(data: string | ArrayBuffer): void {
    if (typeof data === 'string') this.sent.push(data);
    const target = this.peer;
    if (target && target.readyState === 'open') {
      queueMicrotask(() => {
        if (target.readyState === 'open') {
          target.onmessage?.({ data } as MessageEvent);
        }
      });
    }
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
  }
}

interface MockTransceiver {
  mid: string | null;
  direction: RTCRtpTransceiverDirection;
  currentDirection: RTCRtpTransceiverDirection | null;
  sender: {
    track: MockTrack | null;
    stream: MockStream | null;
    getParameters: () => RTCRtpSendParameters;
    setParameters: () => Promise<void>;
    replaceTrack: (t: MockTrack | null) => Promise<void>;
  };
  receiver: {
    track: MockTrack;
    playoutDelayHint?: number;
  };
}

class MockPC {
  signalingState: RTCSignalingState = 'stable';
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onnegotiationneeded: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: MockDC }) => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;

  transceivers: MockTransceiver[] = [];
  private createdDcs: MockDC[] = [];
  private nextMid = 0;
  restartIceCalls = 0;

  getConfiguration(): RTCConfiguration {
    return {};
  }
  setConfiguration(): void {}
  restartIce(): void {
    this.restartIceCalls += 1;
  }

  createDataChannel(label: string): MockDC {
    const dc = new MockDC(label);
    this.createdDcs.push(dc);
    queueMicrotask(() => {
      if (this.signalingState !== 'closed') this.onnegotiationneeded?.();
    });
    return dc;
  }

  addTrack(track: MockTrack, stream: MockStream): MockTransceiver['sender'] {
    const sender: MockTransceiver['sender'] = {
      track,
      stream,
      getParameters: () => ({ encodings: [{}] } as RTCRtpSendParameters),
      setParameters: async () => {},
      replaceTrack: async (next) => {
        sender.track = next;
      },
    };
    const tr: MockTransceiver = {
      mid: null,
      direction: 'sendrecv',
      currentDirection: null,
      sender,
      receiver: { track: new MockTrack(track.kind, `rx_placeholder_${Math.random().toString(36).slice(2, 7)}`) },
    };
    this.transceivers.push(tr);
    queueMicrotask(() => {
      if (this.signalingState !== 'closed') this.onnegotiationneeded?.();
    });
    return sender;
  }

  removeTrack(sender: MockTransceiver['sender']): void {
    sender.track = null;
    const tr = this.transceivers.find((t) => t.sender === sender);
    if (tr) {
      tr.direction = 'recvonly';
      tr.currentDirection = 'recvonly';
    }
    queueMicrotask(() => {
      if (this.signalingState !== 'closed') this.onnegotiationneeded?.();
    });
  }

  getTransceivers(): MockTransceiver[] {
    return this.transceivers;
  }

  getReceivers(): MockTransceiver['receiver'][] {
    return this.transceivers.map((t) => t.receiver);
  }

  private encodeSdp(type: 'offer' | 'answer'): RTCSessionDescriptionInit {
    const lines = ['v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=ice-ufrag:u1', 'a=ice-pwd:p1'];
    for (const tr of this.transceivers) {
      if (tr.mid === null) tr.mid = String(this.nextMid++);
      if (tr.sender.track) {
        const streamId = tr.sender.stream?.id ?? `ms_auto_${tr.mid}`;
        lines.push(`m=${tr.sender.track.kind} 9 UDP/TLS/RTP/SAVPF 111`);
        lines.push(`a=mid:${tr.mid}`);
        lines.push(`a=rtpmap:111 opus/48000/2`);
        lines.push(`a=msid:${streamId} ${tr.sender.track.id}`);
        lines.push(`a=${tr.direction}`);
      }
    }
    return { type, sdp: `${lines.join('\r\n')}\r\n` };
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return this.encodeSdp('offer');
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return this.encodeSdp('answer');
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.type === 'rollback') {
      this.signalingState = 'stable';
      this.localDescription = null;
      this.onsignalingstatechange?.();
      return;
    }
    this.localDescription = desc;
    if (desc.type === 'offer') {
      this.signalingState = 'have-local-offer';
    } else if (desc.type === 'answer') {
      this.signalingState = 'stable';
      for (const tr of this.transceivers) {
        if (tr.sender.track && tr.direction === 'sendrecv') tr.currentDirection = 'sendrecv';
        else if (tr.currentDirection === null) tr.currentDirection = 'recvonly';
      }
      this.markConnected();
    }
    this.onsignalingstatechange?.();
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (desc.type === 'offer' && this.signalingState === 'have-local-offer') {
      const err = new Error('Called in wrong state: have-local-offer');
      err.name = 'InvalidStateError';
      throw err;
    }
    this.remoteDescription = desc;
    const sdp = desc.sdp ?? '';
    const sections = sdp.split(/\r?\n(?=m=)/).slice(1);
    for (const sec of sections) {
      const kind = sec.startsWith('m=video') ? 'video' : 'audio';
      const mid = sec.match(/a=mid:(\S+)/)?.[1] ?? String(this.nextMid++);
      const msid = sec.match(/a=msid:(\S+)\s+(\S+)/);
      if (msid) {
        const [, remoteStreamId, remoteTrackId] = msid;
        let tr = this.transceivers.find((t) => t.mid === mid && t.receiver.track.kind === kind);
        const remoteTrack = new MockTrack(kind, `rx_${remoteTrackId}`);
        const remoteStream = new MockStream([remoteTrack], remoteStreamId);
        if (!tr) {
          tr = {
            mid,
            direction: 'recvonly',
            currentDirection: desc.type === 'answer' ? 'recvonly' : null,
            sender: {
              track: null,
              stream: null,
              getParameters: () => ({ encodings: [{}] } as RTCRtpSendParameters),
              setParameters: async () => {},
              replaceTrack: async () => {},
            },
            receiver: { track: remoteTrack },
          };
          this.transceivers.push(tr);
        } else {
          tr.receiver.track = remoteTrack;
          if (desc.type === 'answer') {
            tr.currentDirection = tr.sender.track ? 'sendrecv' : 'recvonly';
          }
        }
        this.ontrack?.({
          track: remoteTrack as unknown as MediaStreamTrack,
          streams: [remoteStream as unknown as MediaStream],
          receiver: tr.receiver as unknown as RTCRtpReceiver,
          transceiver: tr as unknown as RTCRtpTransceiver,
        } as RTCTrackEvent);
      }
    }

    if (desc.type === 'offer') {
      this.signalingState = 'have-remote-offer';
    } else if (desc.type === 'answer') {
      this.signalingState = 'stable';
      for (const tr of this.transceivers) {
        if (tr.sender.track) tr.currentDirection = 'sendrecv';
      }
      this.markConnected();
    }
    this.onsignalingstatechange?.();
  }

  private markConnected(): void {
    const wasConnected = this.connectionState === 'connected';
    this.iceConnectionState = 'connected';
    this.connectionState = 'connected';
    if (!wasConnected) {
      this.oniceconnectionstatechange?.();
      this.onconnectionstatechange?.();
    }
  }

  async addIceCandidate(): Promise<void> {}

  close(): void {
    this.signalingState = 'closed';
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
  }
}

async function flushAsync(rounds = 18): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 8));
  }
}

function makeProfile(peerId: string, over: Partial<RTCPeerProfile> = {}): RTCPeerProfile {
  return {
    peerId,
    name: peerId.slice(-6),
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voz-principal',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Minimal In-Memory MQTT Broker for Rendezvous Multi-Peer Tests
// ---------------------------------------------------------------------------
function encodeVarInt(v: number): number[] {
  const out: number[] = [];
  let x = v;
  do {
    let b = x & 0x7f;
    x >>= 7;
    if (x > 0) b |= 0x80;
    out.push(b);
  } while (x > 0);
  return out;
}

class InMemoryMqttBroker {
  private readonly subs = new Map<string, Set<MockMqttWs>>();
  subscribe(topic: string, ws: MockMqttWs): void {
    let set = this.subs.get(topic);
    if (!set) {
      set = new Set();
      this.subs.set(topic, set);
    }
    set.add(ws);
  }
  unsubscribeAll(ws: MockMqttWs): void {
    for (const [topic, set] of this.subs) {
      set.delete(ws);
      if (set.size === 0) this.subs.delete(topic);
    }
  }
  publish(topic: string, rawPacket: Uint8Array): void {
    const targets = this.subs.get(topic);
    if (!targets) return;
    for (const ws of Array.from(targets)) {
      if (ws.readyState === MockMqttWs.OPEN) {
        const copy = new Uint8Array(rawPacket);
        queueMicrotask(() => {
          if (ws.readyState === MockMqttWs.OPEN) {
            ws.onmessage?.({ data: copy.buffer } as MessageEvent);
          }
        });
      }
    }
  }
}

let testBroker = new InMemoryMqttBroker();

class MockMqttWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = MockMqttWs.CONNECTING;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  private readonly broker: InMemoryMqttBroker;

  constructor(_url: string, _proto?: string) {
    this.broker = testBroker;
    queueMicrotask(() => {
      if (this.readyState !== MockMqttWs.CONNECTING) return;
      this.readyState = MockMqttWs.OPEN;
      this.onopen?.();
    });
  }

  send(data: Uint8Array | ArrayBuffer): void {
    if (this.readyState !== MockMqttWs.OPEN) return;
    const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (buf.length < 2) return;
    const packetType = buf[0]! >> 4;
    let mult = 1;
    let remLen = 0;
    let lenBytes = 0;
    while (1 + lenBytes < buf.length && lenBytes < 4) {
      const b = buf[1 + lenBytes]!;
      remLen += (b & 0x7f) * mult;
      lenBytes += 1;
      if ((b & 0x80) === 0) break;
      mult *= 128;
    }
    const bodyStart = 1 + lenBytes;
    const bodyEnd = Math.min(buf.length, bodyStart + remLen);

    if (packetType === 1) {
      queueMicrotask(() =>
        this.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer } as MessageEvent)
      );
    } else if (packetType === 8) {
      const pidHi = buf[bodyStart] ?? 0;
      const pidLo = buf[bodyStart + 1] ?? 1;
      const tLen = ((buf[bodyStart + 2] ?? 0) << 8) | (buf[bodyStart + 3] ?? 0);
      const topic = new TextDecoder().decode(buf.subarray(bodyStart + 4, bodyStart + 4 + tLen));
      this.broker.subscribe(topic, this);
      queueMicrotask(() =>
        this.onmessage?.({ data: new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]).buffer } as MessageEvent)
      );
    } else if (packetType === 3) {
      const qos = (buf[0]! >> 1) & 0x03;
      const tLen = ((buf[bodyStart] ?? 0) << 8) | (buf[bodyStart + 1] ?? 0);
      const topic = new TextDecoder().decode(buf.subarray(bodyStart + 2, bodyStart + 2 + tLen));
      const pStart = bodyStart + 2 + tLen + (qos > 0 ? 2 : 0);
      const payload = buf.subarray(pStart, bodyEnd);
      const topicBytes = new TextEncoder().encode(topic);
      const outBodyLen = 2 + topicBytes.length + payload.length;
      const varLen = encodeVarInt(outBodyLen);
      const out = new Uint8Array(1 + varLen.length + outBodyLen);
      out[0] = 0x30;
      out.set(varLen, 1);
      let off = 1 + varLen.length;
      out[off++] = (topicBytes.length >> 8) & 0xff;
      out[off++] = topicBytes.length & 0xff;
      out.set(topicBytes, off);
      off += topicBytes.length;
      out.set(payload, off);
      this.broker.publish(topic, out);
    } else if (packetType === 14) {
      this.close();
    }
  }

  close(): void {
    if (this.readyState === MockMqttWs.CLOSED) return;
    this.readyState = MockMqttWs.CLOSED;
    this.broker.unsubscribeAll(this);
    this.onclose?.();
  }
}

describe('Multi-peer voice mesh fixes (BUG-MP1 through BUG-MP6)', () => {
  const origPC = globalThis.RTCPeerConnection;
  const origMS = globalThis.MediaStream;
  const origWS = globalThis.WebSocket;

  afterEach(() => {
    globalThis.RTCPeerConnection = origPC;
    globalThis.MediaStream = origMS;
    globalThis.WebSocket = origWS;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('BUG-MP2: reclassifyRemoteTracks preserves live remote voice audio even when media-meta was dropped (seq === 0), while strictly excluding screen audio', () => {
    globalThis.RTCPeerConnection = MockPC as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockStream as unknown as typeof MediaStream;

    const voiceEvents: Array<MediaStream | null> = [];
    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-a'),
      onRemoteVoiceStream: (_pid, s) => voiceEvents.push(s),
    });

    try {
      const entry = mesh.ensurePeer('peer-b', makeProfile('peer-b'));
      const pc = entry.pc as unknown as MockPC;
      const voiceTrack = new MockTrack('audio', 'remote-voice-1');
      const voiceStream = new MockStream([voiceTrack], 'remote-voice-ms');
      const tr: MockTransceiver = {
        mid: '0',
        direction: 'recvonly',
        currentDirection: 'recvonly',
        sender: {
          track: null,
          stream: null,
          getParameters: () => ({ encodings: [{}] } as RTCRtpSendParameters),
          setParameters: async () => {},
          replaceTrack: async () => {},
        },
        receiver: { track: voiceTrack },
      };
      pc.transceivers.push(tr);

      // Simulate ontrack delivering live voice BEFORE any media-meta arrives (remoteMeta.seq === 0)
      pc.ontrack?.({
        track: voiceTrack as unknown as MediaStreamTrack,
        streams: [voiceStream as unknown as MediaStream],
        receiver: tr.receiver as unknown as RTCRtpReceiver,
        transceiver: tr as unknown as RTCRtpTransceiver,
      } as RTCTrackEvent);

      expect(entry.remoteVoiceStream?.getAudioTracks().map((t) => t.id)).toEqual(['remote-voice-1']);

      // Simulate post-Answer reclassifyRemoteTracks() (which previously WIPED remoteVoiceStream to null!)
      (mesh as unknown as { reclassifyRemoteTracks: (e: unknown) => void }).reclassifyRemoteTracks(entry);

      expect(entry.remoteVoiceStream).not.toBeNull();
      expect(entry.remoteVoiceStream?.getAudioTracks().map((t) => t.id)).toEqual(['remote-voice-1']);
      expect(voiceEvents[voiceEvents.length - 1]).not.toBeNull();
    } finally {
      mesh.destroy();
    }
  });

  it('BUG-MP3: Offer arriving before presence does NOT emit an empty media-meta wipe, and hydrating profile on handleSignal negotiates bidirectional voice', async () => {
    globalThis.RTCPeerConnection = MockPC as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockStream as unknown as typeof MediaStream;

    const sentByB: Array<{ to: string; data: Record<string, unknown> }> = [];
    const heardByB = new Map<string, MediaStream | null>();

    const meshB = new RTCMesh({
      localPeerId: '12D3KooWBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      signaling: {
        sendSignal: (to, data) => {
          sentByB.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile('12D3KooWBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'),
      onRemoteVoiceStream: (pid, s) => heardByB.set(pid, s),
    });

    try {
      const localMicB = new MockStream([new MockTrack('audio', 'mic-b')], 'ms-mic-b');
      meshB.setLocalVoiceStream(localMicB as unknown as MediaStream);

      const peerC = '12D3KooWCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
      const offerFromC = {
        type: 'description',
        description: {
          type: 'offer',
          sdp: [
            'v=0',
            'o=- 1 1 IN IP4 127.0.0.1',
            's=-',
            't=0 0',
            'a=ice-ufrag:uc',
            'a=ice-pwd:pc',
            'm=audio 9 UDP/TLS/RTP/SAVPF 111',
            'a=mid:0',
            'a=rtpmap:111 opus/48000/2',
            'a=msid:ms-mic-c mic-c',
            'a=sendrecv',
          ].join('\r\n') + '\r\n',
        },
      };

      // Step 1: Offer arrives BEFORE C's presence (no profile passed) -> must NOT send destructive empty media-meta!
      await meshB.handleSignal(peerC, offerFromC);
      const emptyWipeMeta = sentByB.filter(
        (m) => m.data.type === 'media-meta' && m.data.voiceStreamId === null
      );
      expect(emptyWipeMeta).toEqual([]);

      // Step 2: C's presence now arrives with voiceChannel -> B must immediately attach mic-b AND surface C's voice!
      meshB.reconcilePeers([makeProfile(peerC)]);
      await flushAsync(6);

      const entryC = meshB.peers.get(peerC)!;
      expect(entryC.senders.voiceAudio?.track?.id).toBe('mic-b');
      expect(heardByB.get(peerC)?.getAudioTracks().map((t) => t.id)).toEqual(['rx_mic-c']);
    } finally {
      meshB.destroy();
    }
  });

  it('5-peer full mesh (A, B, C, D, E): all 20 directed voice paths converge even when ALL media-meta packets are dropped', async () => {
    globalThis.RTCPeerConnection = MockPC as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockStream as unknown as typeof MediaStream;

    const peerIds = [
      '12D3KooW11111111111111111111111111111111111111111111',
      '12D3KooW22222222222222222222222222222222222222222222',
      '12D3KooW33333333333333333333333333333333333333333333',
      '12D3KooW44444444444444444444444444444444444444444444',
      '12D3KooW55555555555555555555555555555555555555555555',
    ];

    const meshes = new Map<string, RTCMesh>();
    const heardBy = new Map<string, Map<string, MediaStream>>();

    for (const pid of peerIds) {
      const heard = new Map<string, MediaStream>();
      heardBy.set(pid, heard);
      const mesh = new RTCMesh({
        localPeerId: pid,
        signaling: {
          sendSignal: (toPeerId, data) => {
            // Intentionally DROP all external media-meta packets to prove voice STILL converges!
            if (data.type === 'media-meta') return;
            const target = meshes.get(toPeerId);
            if (!target) return;
            queueMicrotask(() => {
              void target.handleSignal(pid, data, makeProfile(pid));
            });
          },
        },
        getLocalProfile: () => makeProfile(pid),
        onRemoteVoiceStream: (remoteId, stream) => {
          if (stream && stream.getAudioTracks().length > 0) {
            heard.set(remoteId, stream);
          } else {
            heard.delete(remoteId);
          }
        },
      });
      mesh.setLocalVoiceStream(new MockStream([new MockTrack('audio', `mic_${pid.slice(-4)}`)]) as unknown as MediaStream);
      meshes.set(pid, mesh);
    }

    try {
      // Simulate staggered + simultaneous multi-user join (causes glare across polite/impolite pairs!)
      const allProfiles = peerIds.map((id) => makeProfile(id));
      for (const [idx, pid] of peerIds.entries()) {
        const visible = idx < 3 ? allProfiles.slice(0, 3) : allProfiles;
        meshes.get(pid)!.reconcilePeers(visible);
      }
      await flushAsync(10);
      // Full room reconciliation for all 5 peers
      for (const pid of peerIds) {
        meshes.get(pid)!.reconcilePeers(allProfiles);
      }
      await flushAsync(25);

      // Verify ALL 5 peers hear ALL 4 other peers (20/20 directed voice paths!)
      for (const pid of peerIds) {
        const heard = heardBy.get(pid)!;
        const expectedOthers = peerIds.filter((x) => x !== pid);
        expect(Array.from(heard.keys()).sort(), `peer ${pid.slice(-4)} must hear all 4 others`).toEqual(
          expectedOthers.sort()
        );
      }
    } finally {
      for (const m of meshes.values()) m.destroy();
    }
  });

  it('BUG-MP4: self-heal watchdog recovers a peer stuck in stable/new (dropped initial Offer) after 4.5s', async () => {
    vi.useFakeTimers();
    globalThis.RTCPeerConnection = MockPC as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockStream as unknown as typeof MediaStream;

    const sent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const politeId = '12D3KooWAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const impoliteId = '12D3KooWZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';

    const mesh = new RTCMesh({
      localPeerId: politeId,
      signaling: {
        sendSignal: (to, data) => {
          sent.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile(politeId, { micAvailable: false }),
    });

    try {
      // Listener-mode polite peer has no mic track -> signalingState stays 'stable', iceConnectionState stays 'new'
      const entry = mesh.ensurePeer(impoliteId, makeProfile(impoliteId));
      expect(entry.pc.signalingState).toBe('stable');
      expect(entry.pc.iceConnectionState).toBe('new');

      // Advance past 4.5s watchdog threshold -> polite peer MUST emit external renegotiate request!
      await vi.advanceTimersByTimeAsync(5200);
      const reneg = sent.filter((s) => s.to === impoliteId && s.data.type === 'renegotiate');
      expect(reneg.length).toBeGreaterThanOrEqual(1);
    } finally {
      mesh.destroy();
    }
  });

  it('BUG-MP5: RoomRendezvousMesh serializes per-sender bursts in strict FIFO order and refreshes peerLastSeen on rtc-signal', async () => {
    testBroker = new InMemoryMqttBroker();
    globalThis.WebSocket = MockMqttWs as unknown as typeof WebSocket;

    const password = 'multi-fifo-burst-room';
    const { roomId } = await derivePasswordRoom(password);
    const { roomSessionId, roomSessionKeyHex } = generateRoomSessionSecrets();

    const makeId = async () => {
      const id = await generateEd25519KeyPair();
      const signRoomAuthPayload = (p: string) =>
        signEd25519Bytes(id.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${p}`));
      return { ...id, signRoomAuthPayload };
    };
    const issueGrant = async (
      owner: Awaited<ReturnType<typeof makeId>>,
      target: { peerId: string; publicKeyHex: string }
    ): Promise<RoomAdmissionGrant> => {
      const now = Date.now();
      const unsigned = {
        version: 1 as const,
        roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        peerId: target.peerId,
        peerPublicKeyHex: target.publicKeyHex,
        issuedAt: now - 60_000,
        expiresAt: now + 3_600_000,
      };
      const signatureHex = await owner.signRoomAuthPayload(buildRoomAdmissionGrantCanonical(unsigned));
      return { ...unsigned, signatureHex };
    };

    const owner = await makeId();
    const peerB = await makeId();
    const peerC = await makeId();
    const [grantB, grantC] = await Promise.all([
      issueGrant(owner, peerB),
      issueGrant(owner, peerC),
    ]);

    const receivedOnC: string[] = [];
    const meshB = new RoomRendezvousMesh({
      localPeerId: peerB.peerId,
      communityId: roomId,
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      admissionGrant: grantB,
      brokers: ['wss://mock.local/mqtt'],
      getLocalPresence: () => makeProfile(peerB.peerId),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: () => {},
    });
    const meshC = new RoomRendezvousMesh({
      localPeerId: peerC.peerId,
      communityId: roomId,
      password,
      sessionKeyHex: roomSessionKeyHex,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      admissionGrant: grantC,
      brokers: ['wss://mock.local/mqtt'],
      getLocalPresence: () => makeProfile(peerC.peerId),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onRtcSignal: (_from, _cid, data) => {
        receivedOnC.push(String(data.seq ?? data.type));
      },
    });

    try {
      expect(await meshB.waitUntilReady()).toBe(true);
      expect(await meshC.waitUntilReady()).toBe(true);

      // Rapid burst of 5 signals from Peer B -> must arrive on Peer C in strict FIFO order!
      await Promise.all([
        meshB.sendRtcSignal(peerC.peerId, { type: 'description', seq: 1 }),
        meshB.sendRtcSignal(peerC.peerId, { type: 'candidate', seq: 2 }),
        meshB.sendRtcSignal(peerC.peerId, { type: 'candidate', seq: 3 }),
        meshB.sendRtcSignal(peerC.peerId, { type: 'candidate', seq: 4 }),
        meshB.sendRtcSignal(peerC.peerId, { type: 'candidate', seq: 5 }),
      ]);

      await flushAsync(20);
      expect(receivedOnC).toEqual(['1', '2', '3', '4', '5']);
    } finally {
      await Promise.all([meshB.destroy(), meshC.destroy()]);
    }
  });

  it('BUG-MP1 & BUG-MP6 source guards: admission checked before seenRtcSignalIds, sinkId chained before play(), unmute recovery bound, styles.css intact', () => {
    const ctrl = readUiControllersSource();

    // BUG-MP1: admission gate check MUST appear before seenRtcSignalIds.add inside handleIncomingRtcSignal
    const sigFnMatch = ctrl.match(/function handleIncomingRtcSignal[\s\S]{0,900}rtc\.handleSignal\([^\n]+\)/);
    expect(sigFnMatch).not.toBeNull();
    const sigFnBody = sigFnMatch![0];
    const gateIdx = sigFnBody.indexOf('isPeerAdmitted(fromPeerId)');
    const seenAddIdx = sigFnBody.indexOf('seenRtcSignalIds.add(sigId)');
    expect(gateIdx).toBeGreaterThan(-1);
    expect(seenAddIdx).toBeGreaterThan(gateIdx);
    expect(sigFnBody).toContain('rtc.handleSignal(fromPeerId, data, state.peers.get(fromPeerId))');

    // BUG-MP6: setSinkId chained before startPlayback + track unmute recovery
    expect(ctrl).toContain('applySinkIdToElement(currentEl, state.audioSettings.outputDeviceId).finally(');
    expect(ctrl).toContain("addEventListener?.('unmute', onTrackUnmute)");
    expect(ctrl).toContain('remoteAudioUnmuteCleanups');

    // Immutability check for legacy styles.css
    const hash = createHash('sha256')
      .update(readFileSync(repoPath('packages', 'ui', 'src', 'styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(hash).toBe(LEGACY_STYLES_SHA256);
  });
});
