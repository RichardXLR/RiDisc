import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RTCMesh,
  SCREEN_PRESETS,
  getDmChannelId,
  isDmChannel,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';
import {
  MAX_MESSAGE_AUDIO_LENGTH,
  validateChatMessage,
} from '../packages/protocol/src/index.ts';
import { readText, readUiControllersSource } from './helpers.ts';

const PEER_IMPOLITE = '12D3KooWQhLpf7gMpXeLRu3dmyfDEtv5bzqVeTuJaGsyDqhv93kq'; // 'Q' > 'L' -> impolite
const PEER_POLITE = '12D3KooWLLTjszcSD8ZXFV3VzsaxzKR2Zx6zqyr5ThoXCBf56rXs'; // 'L' < 'Q' -> polite

function makeBaseMessage(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'm_test_dm_01',
    channelId: 'geral',
    communityId: null,
    peerId: PEER_IMPOLITE,
    toPeerId: null,
    name: 'Richard',
    color: '#ed4245',
    avatar: null,
    text: 'olá privado',
    image: null,
    audio: null,
    file: null,
    replyTo: null,
    ts: 1795966000000,
    reactions: {},
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Lightweight Spec-Faithful WebRTC Mock for Deterministic Vitest Execution
// ---------------------------------------------------------------------------
class MockMediaStreamTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  muted = false;
  contentHint = '';
  _lcStreamId?: string;
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video', id?: string) {
    this.kind = kind;
    this.id = id ?? `${kind}_track_${Math.random().toString(36).slice(2, 8)}`;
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

class MockMediaStream {
  readonly id: string;
  private tracks: MockMediaStreamTrack[];

  constructor(tracks: MockMediaStreamTrack[] = [], id?: string) {
    this.id = id ?? `stream_${Math.random().toString(36).slice(2, 10)}`;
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

class MockRTCDataChannel {
  readonly label: string;
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  sent: (string | ArrayBuffer)[] = [];
  private listeners = new Map<string, Set<() => void>>();

  constructor(label: string) {
    this.label = label;
  }

  open(): void {
    if (this.readyState === 'open') return;
    this.readyState = 'open';
    this.onopen?.();
    for (const fn of this.listeners.get('open') ?? []) fn();
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    for (const fn of this.listeners.get('close') ?? []) fn();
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
}

interface MockTransceiver {
  sender: {
    track: MockMediaStreamTrack | null;
    getParameters: () => RTCRtpSendParameters;
    setParameters: () => Promise<void>;
    replaceTrack: (t: MockMediaStreamTrack | null) => Promise<void>;
  };
  receiver: {
    track: MockMediaStreamTrack;
  };
  currentDirection: RTCRtpTransceiverDirection | null;
}

class MockRTCPeerConnection {
  static instances: MockRTCPeerConnection[] = [];
  static failNextRemoteAnswer = false;

  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit & { toJSON?: () => RTCSessionDescriptionInit } | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;

  onnegotiationneeded: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((ev: { channel: MockRTCDataChannel }) => void) | null = null;
  ontrack: ((ev: RTCTrackEvent) => void) | null = null;

  readonly dataChannels: MockRTCDataChannel[] = [];
  readonly transceivers: MockTransceiver[] = [];
  readonly addedCandidates: RTCIceCandidateInit[] = [];
  rollbackCount = 0;
  offerCount = 0;
  answerCount = 0;
  private negScheduled = false;

  constructor(_cfg?: RTCConfiguration) {
    MockRTCPeerConnection.instances.push(this);
  }

  private scheduleNegotiationNeeded(): void {
    if (this.negScheduled || this.signalingState === 'closed') return;
    this.negScheduled = true;
    queueMicrotask(() => {
      this.negScheduled = false;
      if (this.signalingState !== 'closed') {
        this.onnegotiationneeded?.();
      }
    });
  }

  createDataChannel(label: string): MockRTCDataChannel {
    const dc = new MockRTCDataChannel(label);
    this.dataChannels.push(dc);
    this.scheduleNegotiationNeeded();
    return dc;
  }

  addTrack(track: MockMediaStreamTrack, _stream?: MockMediaStream): MockTransceiver['sender'] {
    const dummyRecvTrack = new MockMediaStreamTrack(track.kind, `recv_dummy_${this.transceivers.length}`);
    dummyRecvTrack.muted = true;
    const sender: MockTransceiver['sender'] = {
      track,
      getParameters: () => ({ encodings: [{}] }) as unknown as RTCRtpSendParameters,
      setParameters: async () => {},
      replaceTrack: async (next) => {
        sender.track = next;
      },
    };
    this.transceivers.push({
      sender,
      receiver: { track: dummyRecvTrack },
      currentDirection: null, // Unnegotiated until SDP completes!
    });
    this.scheduleNegotiationNeeded();
    return sender;
  }

  removeTrack(sender: MockTransceiver['sender']): void {
    sender.track = null;
    this.scheduleNegotiationNeeded();
  }

  getTransceivers(): MockTransceiver[] {
    return this.transceivers;
  }

  getReceivers(): MockTransceiver['receiver'][] {
    return this.transceivers.map((t) => t.receiver);
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    this.offerCount += 1;
    const sdp = `v=0\r\no=- ${this.offerCount} 2 IN IP4 127.0.0.1\r\ns=offer_${this.offerCount}${opts?.iceRestart ? '_restart' : ''}\r\n`;
    return { type: 'offer', sdp };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    this.answerCount += 1;
    const sdp = `v=0\r\no=- ${this.answerCount} 2 IN IP4 127.0.0.1\r\ns=answer_${this.answerCount}\r\n`;
    return { type: 'answer', sdp };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (this.signalingState === 'closed') throw new Error('closed');
    if (desc.type === 'rollback') {
      if (this.signalingState !== 'have-local-offer') {
        throw new Error(`InvalidStateError: rollback in ${this.signalingState}`);
      }
      this.rollbackCount += 1;
      this.localDescription = null;
      this.signalingState = 'stable';
      this.onsignalingstatechange?.();
      return;
    }
    if (desc.type === 'offer') {
      if (this.signalingState !== 'stable') {
        throw new Error(`InvalidStateError: local offer in ${this.signalingState}`);
      }
      this.localDescription = {
        type: 'offer',
        sdp: desc.sdp ?? '',
        toJSON: () => ({ type: 'offer', sdp: desc.sdp ?? '' }),
      };
      this.signalingState = 'have-local-offer';
      this.onsignalingstatechange?.();
      return;
    }
    if (desc.type === 'answer') {
      if (this.signalingState !== 'have-remote-offer') {
        throw new Error(`InvalidStateError: local answer in ${this.signalingState}`);
      }
      this.localDescription = {
        type: 'answer',
        sdp: desc.sdp ?? '',
        toJSON: () => ({ type: 'answer', sdp: desc.sdp ?? '' }),
      };
      this.signalingState = 'stable';
      this.onsignalingstatechange?.();
      this.markConnectedAndOpenChannels();
    }
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (this.signalingState === 'closed') throw new Error('closed');
    if (desc.type === 'answer' && MockRTCPeerConnection.failNextRemoteAnswer) {
      MockRTCPeerConnection.failNextRemoteAnswer = false;
      throw new Error('Injected setRemoteDescription(answer) failure');
    }
    if (desc.type === 'offer') {
      if (this.signalingState === 'have-local-offer') {
        // Explicit rollback expected from polite peer; also reject if not rolled back to prove RTCMesh rolls back!
        throw new Error('InvalidStateError: remote offer in have-local-offer without rollback');
      }
      this.remoteDescription = { type: 'offer', sdp: desc.sdp ?? '' };
      this.signalingState = 'have-remote-offer';
      this.onsignalingstatechange?.();
      return;
    }
    if (desc.type === 'answer') {
      if (this.signalingState !== 'have-local-offer') {
        throw new Error(`InvalidStateError: remote answer in ${this.signalingState}`);
      }
      this.remoteDescription = { type: 'answer', sdp: desc.sdp ?? '' };
      this.signalingState = 'stable';
      this.onsignalingstatechange?.();
      this.markConnectedAndOpenChannels();
    }
  }

  private markConnectedAndOpenChannels(): void {
    this.iceConnectionState = 'connected';
    this.connectionState = 'connected';
    for (const tr of this.transceivers) {
      tr.currentDirection = 'sendrecv';
      tr.receiver.track.muted = false;
    }
    for (const dc of this.dataChannels) {
      dc.open();
    }
    if (this.dataChannels.length === 0) {
      // Polite peer receives remote-created DataChannels once handshake stabilizes
      const dc = new MockRTCDataChannel('litecord');
      const fileDc = new MockRTCDataChannel('litecord-file');
      this.dataChannels.push(dc, fileDc);
      this.ondatachannel?.({ channel: dc });
      this.ondatachannel?.({ channel: fileDc });
      dc.open();
      fileDc.open();
    }
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();
  }

  async addIceCandidate(c: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(c);
  }

  restartIce(): void {
    this.scheduleNegotiationNeeded();
  }

  async getStats(): Promise<Map<string, unknown>> {
    return new Map();
  }

  close(): void {
    this.signalingState = 'closed';
    this.connectionState = 'closed';
    for (const dc of this.dataChannels) dc.close();
  }
}

const origRTCPC = globalThis.RTCPeerConnection;
const origMediaStream = globalThis.MediaStream;

function installWebRtcMocks(): void {
  MockRTCPeerConnection.instances = [];
  MockRTCPeerConnection.failNextRemoteAnswer = false;
  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockRTCPeerConnection;
  (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
}

function restoreWebRtcMocks(): void {
  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origRTCPC;
  (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
}

afterEach(() => {
  vi.useRealTimers();
  restoreWebRtcMocks();
});

// ---------------------------------------------------------------------------
// 1. P0-1: DM channel_id de 109 chars + Limites + Compatibilidade MIME de áudio
// ---------------------------------------------------------------------------
describe('P0-1 & P1-1: validação de DM real (109 chars), arquivos no DM e áudio no chat', () => {
  it('getDmChannelId gera ID determinístico de 109 chars para dois PeerIds Ed25519 reais', () => {
    const chAB = getDmChannelId(PEER_IMPOLITE, PEER_POLITE);
    const chBA = getDmChannelId(PEER_POLITE, PEER_IMPOLITE);
    expect(chAB).toBe(chBA);
    expect(chAB).toHaveLength(109);
    expect(isDmChannel(chAB)).toBe(true);
  });

  it('validateChatMessage aceita DM texto, DM arquivo e DM áudio com channelId real de 109 chars', () => {
    const dmChannelId = getDmChannelId(PEER_IMPOLITE, PEER_POLITE);
    expect(dmChannelId.length).toBe(109);

    // Texto em DM
    expect(
      validateChatMessage(
        makeBaseMessage({
          channelId: dmChannelId,
          toPeerId: PEER_POLITE,
          text: 'Mensagem privada real entre 2 nós libp2p',
        })
      )
    ).toBe(true);

    // Arquivo em DM
    expect(
      validateChatMessage(
        makeBaseMessage({
          channelId: dmChannelId,
          toPeerId: PEER_POLITE,
          text: '',
          file: {
            id: 'f_dm_1',
            name: 'documento.pdf',
            size: 12_345_678,
            mime: 'application/pdf',
            ownerPeerId: PEER_IMPOLITE,
          },
        })
      )
    ).toBe(true);

    // Nota de áudio em DM (inclusive com codecs entre aspas)
    expect(
      validateChatMessage(
        makeBaseMessage({
          channelId: dmChannelId,
          toPeerId: PEER_POLITE,
          text: '',
          audio: {
            dataUrl: 'data:audio/webm; codecs="opus";base64,GkXfo59ChoEBQveBAULygQ==',
            duration: 3.4,
            peaks: [12, 48, 95, 60],
          },
        })
      )
    ).toBe(true);
  });

  it('rejeita dm_ > 160 chars, dm_ com caracteres inválidos e canal normal > 64 chars', () => {
    // Limite exato de dm_<peerA>__<peerB>: 160 aceito, 161 rejeitado (e dm_ sem __ rejeitado)
    expect(
      validateChatMessage(makeBaseMessage({ channelId: `dm_${'a'.repeat(77)}__${'b'.repeat(78)}` }))
    ).toBe(true);
    expect(
      validateChatMessage(makeBaseMessage({ channelId: `dm_${'a'.repeat(78)}__${'b'.repeat(78)}` }))
    ).toBe(false);
    expect(validateChatMessage(makeBaseMessage({ channelId: 'dm_' + 'a'.repeat(157) }))).toBe(false);

    // Caracteres inválidos em dm_ (injeção / espaços / path traversal)
    for (const bad of ['dm_abc def', 'dm_abc$def', 'dm_abc/def', 'dm_abc..def', 'dm_abc;def']) {
      expect(validateChatMessage(makeBaseMessage({ channelId: bad })), bad).toBe(false);
    }

    // Canal normal continua limitado a 64 chars
    expect(validateChatMessage(makeBaseMessage({ channelId: 'c'.repeat(64) }))).toBe(true);
    expect(validateChatMessage(makeBaseMessage({ channelId: 'c'.repeat(65) }))).toBe(false);
  });

  it('app-controller aceita MIME de áudio gravado com aspas e faz chunking SCTP seguro <= 48 KB', () => {
    const src = readUiControllersSource();

    // Extrai a regex de isValidChatAudio para garantir compatibilidade com codecs="opus"
    const match = src.match(/function isValidChatAudio[\s\S]*?\/(\^data:audio\\\/[^\n]+)\/i\.test\(/);
    expect(match).not.toBeNull();
    const re = new RegExp(match![1]!, 'i');

    expect(re.test('data:audio/webm;codecs=opus;base64,GkXfo59ChoEBQveB')).toBe(true);
    expect(re.test('data:audio/webm; codecs="opus";base64,GkXfo59ChoEBQveB')).toBe(true);
    expect(re.test('data:audio/ogg;codecs=opus;base64,T2dnUwACAAAAAAAA')).toBe(true);
    expect(re.test('data:audio/mp4;base64,AAAAIGZ0eXA=')).toBe(true);
    expect(re.test('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);

    // Limite de chunking em broadcastChatMessageP2P deve ser <= 48_000 (nunca 160_000)
    const chunkMatch = src.match(/serialized\.length\s*<=\s*([\d_]+)/);
    expect(chunkMatch).not.toBeNull();
    const maxUnchunked = Number(chunkMatch![1]!.replace(/_/g, ''));
    expect(maxUnchunked).toBeLessThanOrEqual(48_000);
    expect(MAX_MESSAGE_AUDIO_LENGTH).toBe(900_000);
  });
});

// ---------------------------------------------------------------------------
// 2. P0-2: Deadlock WebRTC have-local-offer + Recovery Watchdog + Glare
// ---------------------------------------------------------------------------
describe('P0-2: WebRTC RTCMesh deadlock recovery, watchdog 3.5s, requestRenegotiate e glare', () => {
  async function flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  const profImpolite: RTCPeerProfile = {
    peerId: PEER_IMPOLITE,
    name: 'Richard',
    color: '#ed4245',
    avatar: null,
    voiceChannel: 'voz-principal',
    muted: false,
    deafened: false,
    screenSharing: false,
    micAvailable: true,
    stateSeq: 4,
  };
  const profPolite: RTCPeerProfile = {
    ...profImpolite,
    peerId: PEER_POLITE,
    name: 'Piloto77',
    color: '#00a8fc',
  };

  function createPair({ dropFirstImpoliteOffer = false }: { dropFirstImpoliteOffer?: boolean } = {}) {
    let impoliteOffersSeen = 0;
    const delivered: Array<{ from: string; type: string; descType?: string }> = [];
    let meshImpolite!: RTCMesh;
    let meshPolite!: RTCMesh;

    const send = (from: string, targetMesh: () => RTCMesh, data: Record<string, unknown>): void => {
      const descType =
        data.type === 'description' && data.description && typeof data.description === 'object'
          ? String((data.description as { type?: unknown }).type ?? '')
          : undefined;
      if (
        dropFirstImpoliteOffer &&
        from === PEER_IMPOLITE &&
        data.type === 'description' &&
        descType === 'offer'
      ) {
        impoliteOffersSeen += 1;
        if (impoliteOffersSeen === 1) {
          delivered.push({ from, type: 'DROPPED_OFFER_1', descType });
          return;
        }
      }
      delivered.push({ from, type: String(data.type), descType });
      queueMicrotask(() => {
        void targetMesh().handleSignal(from, data);
      });
    };

    meshImpolite = new RTCMesh({
      localPeerId: PEER_IMPOLITE,
      signaling: { sendSignal: (_to, d) => send(PEER_IMPOLITE, () => meshPolite, d) },
      getLocalProfile: () => ({ ...profImpolite }),
    });
    meshPolite = new RTCMesh({
      localPeerId: PEER_POLITE,
      signaling: { sendSignal: (_to, d) => send(PEER_POLITE, () => meshImpolite, d) },
      getLocalProfile: () => ({ ...profPolite }),
    });

    return { meshImpolite, meshPolite, profImpolite, profPolite, delivered };
  }

  it('applies a new TURN route to existing peers and retries only stalled connections', () => {
    installWebRtcMocks();
    const mesh = new RTCMesh({
      localPeerId: 'A',
      getLocalProfile: () => profPolite,
      signaling: { sendSignal: () => {} },
    });
    try {
      const retry = vi.spyOn(mesh, 'requestRenegotiate').mockImplementation(() => {});
      const relay = { urls: 'turn:relay.example.org', username: 'room', credential: 'test' };
      const getConfiguration = () => ({ bundlePolicy: 'max-bundle', iceCandidatePoolSize: 4 });
      const configure = vi.fn();
      for (const [id, state] of [['B', 'connected'], ['C', 'failed']]) {
        Object.assign(mesh.ensurePeer(id).pc, { getConfiguration, setConfiguration: configure, iceConnectionState: state });
      }
      mesh.setCustomIceServers([relay]);
      expect(configure).toHaveBeenCalledTimes(2);
      expect(configure).toHaveBeenCalledWith({ ...getConfiguration(), iceServers: mesh.getIceServers() });
      expect(mesh.getIceServers()).toContainEqual(relay);
      expect(retry.mock.calls).toEqual([['C', { forceIceRestart: true }]]);
    } finally {
      mesh.destroy();
    }
  });

  it('buffers early ICE restart candidates per peer until the matching remote SDP arrives', async () => {
    installWebRtcMocks();
    const mesh = new RTCMesh({
      localPeerId: 'A',
      getLocalProfile: () => profPolite,
      signaling: { sendSignal: () => {} },
    });
    const offer = (ufrag: string) => ({
      type: 'description',
      description: { type: 'offer', sdp: `v=0\r\na=ice-ufrag:${ufrag}\r\n` },
    });
    try {
      await Promise.all(['B', 'C'].map(peer => mesh.handleSignal(peer, offer('initial'))));
      const candidate = {
        candidate: 'candidate:1 1 udp 100 127.0.0.1 10101 typ host',
        sdpMid: '0',
        usernameFragment: 'restart',
      };
      await mesh.handleSignal('B', { type: 'candidate', candidate });
      const b = mesh.peers.get('B')!;
      const c = mesh.peers.get('C')!;
      const pcB = b.pc as unknown as MockRTCPeerConnection;
      const pcC = c.pc as unknown as MockRTCPeerConnection;
      expect(b.pendingCandidates).toEqual([candidate]);
      expect(pcB.addedCandidates).toEqual([]);
      await mesh.handleSignal('C', offer('restart'));
      expect(pcC.addedCandidates).toEqual([]);
      await mesh.handleSignal('B', offer('restart'));
      expect(pcB.addedCandidates).toEqual([candidate]);
      expect(b.pendingCandidates).toEqual([]);
    } finally {
      mesh.destroy();
    }
  });

  it('restores negotiated remote voice and publishes the microphone when presence arrives after media', async () => {
    installWebRtcMocks();
    const heard = new Map<string, MediaStream | null>();
    const localProfile = { ...profPolite, peerId: 'A' };
    const mesh = new RTCMesh({
      localPeerId: 'A',
      getLocalProfile: () => localProfile,
      signaling: { sendSignal: () => {} },
      onRemoteVoiceStream: (peer, stream) => heard.set(peer, stream),
    });
    try {
      const mic = new MockMediaStreamTrack('audio', 'local-mic');
      mesh.setLocalVoiceStream(new MockMediaStream([mic]) as unknown as MediaStream);
      for (const id of ['B', 'C']) {
        const entry = mesh.ensurePeer(id);
        const pc = entry.pc as unknown as MockRTCPeerConnection;
        // Simulate the negotiated, receive-only audio section created by the remote offer.
        const sender = pc.addTrack(new MockMediaStreamTrack('audio'));
        sender.track = null;
        const remote = pc.transceivers[0]!;
        remote.currentDirection = 'recvonly';
        remote.receiver.track.muted = false;
        remote.receiver.track._lcStreamId = 'voice-' + id;
        await mesh.handleSignal(id, { type: 'media-meta', seq: 1, voiceStreamId: 'voice-' + id });
      }
      expect(heard.size).toBe(0);
      mesh.reconcilePeers(['B', 'C'].map(peerId => ({
        peerId, voiceChannel: profPolite.voiceChannel, stateSeq: 1,
      })));
      for (const id of ['B', 'C']) {
        const entry = mesh.peers.get(id)!;
        const pc = entry.pc as unknown as MockRTCPeerConnection;
        expect(heard.get(id)?.getAudioTracks()[0]?.id).toBe(pc.transceivers[0]!.receiver.track.id);
        expect(entry.senders.voiceAudio?.track?.id).toBe('local-mic');
      }
      localProfile.voiceChannel = null;
      mesh.setLocalVoiceStream(null);
      expect(heard.get('B')).toBeNull();
      expect(heard.get('C')).toBeNull();
      await mesh.handleSignal('B', { type: 'media-meta', seq: 2, voiceStreamId: 'voice-B' });
      expect(heard.get('B')).toBeNull();
      localProfile.voiceChannel = profPolite.voiceChannel;
      mesh.syncMediaToAllPeers();
      expect(heard.get('B')?.getAudioTracks()).toHaveLength(1);
      expect(heard.get('C')?.getAudioTracks()).toHaveLength(1);
    } finally {
      mesh.destroy();
    }
  });

  it('recupera automaticamente de deadlock duplo have-local-offer via watchdog de 3.5s', async () => {
    vi.useFakeTimers();
    installWebRtcMocks();

    const { meshImpolite, meshPolite, profImpolite, profPolite } = createPair({
      dropFirstImpoliteOffer: true,
    });

    try {
      const micA = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_a')]) as unknown as MediaStream;
      const micB = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_b')]) as unknown as MediaStream;
      meshImpolite.setLocalVoiceStream(micA);
      meshPolite.setLocalVoiceStream(micB);

      // Reconciliam-se simultaneamente:
      // - Impolite cria DCs + voice track -> Offer #1 é PERDIDO -> impolite preso em have-local-offer
      // - Polite adiciona voice track -> envia Offer A -> impolite ignora (glare) -> polite TAMBÉM preso em have-local-offer!
      meshImpolite.reconcilePeers([profPolite]);
      meshPolite.reconcilePeers([profImpolite]);
      await flushMicrotasks(12);

      const entryA = meshImpolite.peers.get(PEER_POLITE)!;
      const entryB = meshPolite.peers.get(PEER_IMPOLITE)!;
      const pcA = entryA.pc as unknown as MockRTCPeerConnection;
      const pcB = entryB.pc as unknown as MockRTCPeerConnection;

      expect(entryA.polite).toBe(false);
      expect(entryB.polite).toBe(true);
      // Confirma que reproduzimos exatamente o deadlock duplo da Fase 1 antes do watchdog disparar
      expect(pcA.signalingState).toBe('have-local-offer');
      expect(pcB.signalingState).toBe('have-local-offer');
      expect(pcA.connectionState).toBe('new');
      expect(pcB.connectionState).toBe('new');

      // Avança relógio virtual além de 3.5s (intervalo do timer é 2s -> aos 4s elapsed >= 3.5s)
      await vi.advanceTimersByTimeAsync(4_200);
      await flushMicrotasks(20);

      // Watchdog executa rollback + re-offer e ambos convergem para stable & connected!
      expect(pcA.rollbackCount).toBeGreaterThanOrEqual(1);
      expect(pcB.rollbackCount).toBeGreaterThanOrEqual(1);
      expect(pcA.signalingState).toBe('stable');
      expect(pcB.signalingState).toBe('stable');
      expect(pcA.connectionState).toBe('connected');
      expect(pcB.connectionState).toBe('connected');
      expect(entryA.dc?.readyState).toBe('open');
      expect(entryB.dc?.readyState).toBe('open');
    } finally {
      meshImpolite.destroy();
      meshPolite.destroy();
    }
  });

  it('requestRenegotiate() no peer polite desfaz deadlock have-local-offer imediatamente', async () => {
    vi.useFakeTimers();
    installWebRtcMocks();

    const { meshImpolite, meshPolite, profImpolite, profPolite } = createPair({
      dropFirstImpoliteOffer: true,
    });

    try {
      const micA = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_a2')]) as unknown as MediaStream;
      const micB = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_b2')]) as unknown as MediaStream;
      meshImpolite.setLocalVoiceStream(micA);
      meshPolite.setLocalVoiceStream(micB);

      meshImpolite.reconcilePeers([profPolite]);
      meshPolite.reconcilePeers([profImpolite]);
      await flushMicrotasks(12);

      const pcA = meshImpolite.peers.get(PEER_POLITE)!.pc as unknown as MockRTCPeerConnection;
      const pcB = meshPolite.peers.get(PEER_IMPOLITE)!.pc as unknown as MockRTCPeerConnection;
      expect(pcA.signalingState).toBe('have-local-offer');
      expect(pcB.signalingState).toBe('have-local-offer');

      // Usuário clica para assistir stream / solicita renegociação antes mesmo do watchdog de 3.5s
      meshPolite.requestRenegotiate(PEER_IMPOLITE);
      await flushMicrotasks(20);

      expect(pcA.signalingState).toBe('stable');
      expect(pcB.signalingState).toBe('stable');
      expect(pcA.connectionState).toBe('connected');
      expect(pcB.connectionState).toBe('connected');
    } finally {
      meshImpolite.destroy();
      meshPolite.destroy();
    }
  });

  it('filtra candidatos ICE quando ignoreOffer === true e reseta isSettingRemoteAnswerPending em finally', async () => {
    installWebRtcMocks();

    const { meshImpolite, meshPolite, profImpolite, profPolite } = createPair({
      dropFirstImpoliteOffer: true,
    });

    try {
      const micA = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_a3')]) as unknown as MediaStream;
      const micB = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_b3')]) as unknown as MediaStream;
      meshImpolite.setLocalVoiceStream(micA);
      meshPolite.setLocalVoiceStream(micB);

      meshImpolite.reconcilePeers([profPolite]);
      meshPolite.reconcilePeers([profImpolite]);
      await flushMicrotasks(12);

      const entryA = meshImpolite.peers.get(PEER_POLITE)!;
      const pcA = entryA.pc as unknown as MockRTCPeerConnection;
      // Impolite recebeu Offer colidindo do polite e setou ignoreOffer = true
      expect(entryA.ignoreOffer).toBe(true);

      // Envia candidato ICE pertencente à oferta ignorada -> deve ser descartado (nem pending, nem addIceCandidate)
      await meshImpolite.handleSignal(PEER_POLITE, {
        type: 'candidate',
        candidate: { candidate: 'candidate:stale 1 udp 1234 192.168.1.8 55555 typ host', sdpMid: '0' },
      });
      expect(entryA.pendingCandidates).toHaveLength(0);
      expect(pcA.addedCandidates).toHaveLength(0);

      // Injeta falha em setRemoteDescription('answer') -> isSettingRemoteAnswerPending NÃO pode vazar true
      MockRTCPeerConnection.failNextRemoteAnswer = true;
      await meshImpolite.handleSignal(PEER_POLITE, {
        type: 'description',
        description: { type: 'answer', sdp: 'v=0\r\n' },
      });
      expect(entryA.isSettingRemoteAnswerPending).toBe(false);
    } finally {
      meshImpolite.destroy();
      meshPolite.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. P0-4 & P0-5: reclassifyRemoteTracks (currentDirection === null) e 60 FPS Preset
// ---------------------------------------------------------------------------
describe('P0-4 & P0-5: reclassifyRemoteTracks sem track dummy mudo e SCREEN_PRESETS 60fps', () => {
  it('SCREEN_PRESETS usa somente 720p @ 60fps excepcional (5.0 Mbps, maintain-resolution, sem 1080p)', () => {
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);
    const fast = SCREEN_PRESETS.fast;
    expect(fast).toBeDefined();
    expect(fast!.width).toBe(1280);
    expect(fast!.height).toBe(720);
    expect(fast!.frameRate).toBe(60);
    expect(fast!.maxBitrate).toBe(5_000_000);
    expect(fast!.degradation).toBe('maintain-resolution');
  });

  it('reclassifyRemoteTracks rejeita transceiver não-negociado (currentDirection === null) e só anexa após sendrecv/recvonly', async () => {
    installWebRtcMocks();

    const remoteVoiceCalls: Array<MediaStream | null> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_POLITE,
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => ({
        peerId: PEER_POLITE,
        name: 'Piloto77',
        color: '#00a8fc',
        avatar: null,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 2,
      }),
      onRemoteVoiceStream: (_pid, stream) => remoteVoiceCalls.push(stream),
    });

    try {
      const localMic = new MockMediaStream([new MockMediaStreamTrack('audio', 'local_mic')]) as unknown as MediaStream;
      mesh.setLocalVoiceStream(localMic);
      mesh.reconcilePeers([
        {
          peerId: PEER_IMPOLITE,
          name: 'Richard',
          voiceChannel: 'voz-principal',
          stateSeq: 2,
        },
      ]);

      const entry = mesh.peers.get(PEER_IMPOLITE)!;
      const pc = entry.pc as unknown as MockRTCPeerConnection;
      // Local addTrack criou 1 transceiver com currentDirection === null (ainda não negociado)
      expect(pc.transceivers).toHaveLength(1);
      expect(pc.transceivers[0]!.currentDirection).toBeNull();

      // Chega media-meta remoto ANTES da negociação completar -> NÃO pode anexar o receiver.track mudo!
      await mesh.handleSignal(PEER_IMPOLITE, {
        type: 'media-meta',
        seq: 1,
        voiceStreamId: 'remote_voice_stream_1',
        screenStreamId: null,
      });
      expect(remoteVoiceCalls).toHaveLength(0);
      expect(entry.remoteVoiceStream).toBeNull();

      // Agora negociação ativa o transceiver como 'sendrecv' e marca o streamId da track
      pc.transceivers[0]!.currentDirection = 'sendrecv';
      pc.transceivers[0]!.receiver.track.muted = false;
      pc.transceivers[0]!.receiver.track._lcStreamId = 'remote_voice_stream_1';

      await mesh.handleSignal(PEER_IMPOLITE, {
        type: 'media-meta',
        seq: 2,
        voiceStreamId: 'remote_voice_stream_1',
        screenStreamId: null,
      });
      expect(remoteVoiceCalls).toHaveLength(1);
      expect(remoteVoiceCalls[0]).not.toBeNull();
      expect(entry.remoteVoiceStream?.getAudioTracks()).toHaveLength(1);
    } finally {
      mesh.destroy();
    }
  });

  it('limpa remoteScreenStream e screenStreamId imediatamente quando screenSharing vira false sem ressuscitar em reclassifyRemoteTracks', async () => {
    installWebRtcMocks();
    const remoteScreenCalls: Array<MediaStream | null> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_POLITE,
      signaling: { sendSignal: vi.fn(async () => {}) },
      getLocalProfile: (): RTCPeerProfile => ({
        peerId: PEER_POLITE,
        name: 'Bob',
        color: '#00a8fc',
        avatar: null,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 10,
      }),
      onRemoteScreenStream: (_pid, stream) => remoteScreenCalls.push(stream),
    });

    try {
      mesh.reconcilePeers([
        {
          peerId: PEER_IMPOLITE,
          name: 'Alice',
          voiceChannel: 'voz-principal',
          screenSharing: true,
          stateSeq: 100,
        },
      ]);

      const entry = mesh.peers.get(PEER_IMPOLITE)!;
      const pc = entry.pc as unknown as MockRTCPeerConnection;
      const videoTrack = new MockMediaStreamTrack('video', 'remote_screen_v1');
      videoTrack._lcStreamId = 'remote_screen_stream_1';
      pc.transceivers.push({
        sender: {
          track: null,
          getParameters: () => ({ encodings: [{}] } as RTCRtpSendParameters),
          setParameters: async () => {},
          replaceTrack: async () => {},
        },
        receiver: { track: videoTrack },
        direction: 'recvonly',
        currentDirection: 'recvonly',
      });

      await mesh.handleSignal(PEER_IMPOLITE, {
        type: 'media-meta',
        seq: 1,
        voiceStreamId: null,
        screenStreamId: 'remote_screen_stream_1',
      });

      expect(entry.remoteScreenStream).not.toBeNull();
      expect(remoteScreenCalls).toHaveLength(1);
      expect(remoteScreenCalls[0]).not.toBeNull();

      // Peer stops sharing (or crashes & returns with screenSharing: false) while old video track is still live
      mesh.reconcilePeers([
        {
          peerId: PEER_IMPOLITE,
          name: 'Alice',
          voiceChannel: 'voz-principal',
          screenSharing: false,
          stateSeq: 101,
        },
      ]);

      expect(entry.remoteMeta.screenStreamId).toBeNull();
      expect(entry.remoteScreenStream).toBeNull();
      // Must emit null and MUST NOT re-emit a resurrected stream afterwards!
      expect(remoteScreenCalls).toHaveLength(2);
      expect(remoteScreenCalls[1]).toBeNull();
    } finally {
      mesh.destroy();
    }
  });

  it('reconstroi RTCPeerConnection zumbi quando peer reinicia apos crash e envia offer incompativel', async () => {
    installWebRtcMocks();
    const sentSignals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const remoteScreenCalls: Array<MediaStream | null> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_POLITE,
      signaling: {
        sendSignal: async (to, data) => {
          sentSignals.push({ to, data });
        },
      },
      getLocalProfile: (): RTCPeerProfile => ({
        peerId: PEER_POLITE,
        name: 'Bob',
        color: '#00a8fc',
        avatar: null,
        voiceChannel: 'voz-principal',
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        stateSeq: 10,
      }),
      onRemoteScreenStream: (_pid, stream) => remoteScreenCalls.push(stream),
    });

    try {
      mesh.reconcilePeers([
        {
          peerId: PEER_IMPOLITE,
          name: 'Alice',
          voiceChannel: 'voz-principal',
          screenSharing: true,
          stateSeq: 100,
        },
      ]);

      const oldEntry = mesh.peers.get(PEER_IMPOLITE)!;
      const oldPc = oldEntry.pc as unknown as MockRTCPeerConnection;
      // Pretend old session was previously negotiated & had a ghost screen stream
      oldPc.remoteDescription = { type: 'offer', sdp: 'v=0\r\nm=audio\r\nm=video\r\nm=application\r\n' };
      oldEntry.remoteScreenStream = new MockMediaStream([
        new MockMediaStreamTrack('video', 'zombie_v1'),
      ]) as unknown as MediaStream;

      // Simulate Chromium throwing InvalidModificationError when restarted peer sends fresh 2-mline offer
      oldPc.setRemoteDescription = vi.fn(async () => {
        throw new DOMException('m-line order mismatch after peer restart', 'InvalidModificationError');
      });

      await mesh.handleSignal(PEER_IMPOLITE, {
        type: 'description',
        description: {
          type: 'offer',
          sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
        },
      });

      const newEntry = mesh.peers.get(PEER_IMPOLITE)!;
      expect(newEntry).toBeDefined();
      expect(newEntry).not.toBe(oldEntry);
      expect(oldPc.signalingState).toBe('closed');
      expect(newEntry.remoteScreenStream).toBeNull();
      expect(remoteScreenCalls).toContain(null);
      expect(
        sentSignals.some(
          (s) =>
            s.to === PEER_IMPOLITE &&
            s.data.type === 'description' &&
            (s.data.description as RTCSessionDescriptionInit | undefined)?.type === 'answer'
        )
      ).toBe(true);
    } finally {
      mesh.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Higiene arquitetural: zero vazamento @tauri-apps/* nos módulos corrigidos
// ---------------------------------------------------------------------------
describe('Higiene: zero vazamento de @tauri-apps/* nos módulos corrigidos da Fase 2', () => {
  it('nenhum arquivo compartilhado modificado importa @tauri-apps', () => {
    const sharedFiles: Array<string[]> = [
      ['packages', 'protocol', 'src', 'validation.ts'],
      ['packages', 'core', 'src', 'rtc.ts'],
      ['packages', 'core', 'src', 'audio.ts'],
      ['packages', 'core', 'src', 'utils.ts'],
      ['packages', 'ui', 'src', 'app-controller.ts'],
    ];
    for (const parts of sharedFiles) {
      expect(readText(...parts), parts.join('/')).not.toMatch(/@tauri-apps/);
    }
  });
});
