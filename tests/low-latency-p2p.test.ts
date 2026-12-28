import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RTCMesh,
  SCREEN_PRESETS,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';
import { readText } from './helpers.ts';

const PEER_IMPOLITE = '12D3KooWQhLpf7gMpXeLRu3dmyfDEtv5bzqVeTuJaGsyDqhv93kq'; // 'Q' > 'L' -> impolite
const PEER_POLITE = '12D3KooWLLTjszcSD8ZXFV3VzsaxzKR2Zx6zqyr5ThoXCBf56rXs'; // 'L' < 'Q' -> polite
const PEER_EXTRA_A = '12D3KooWM11111111111111111111111111111111111111111111';
const PEER_EXTRA_B = '12D3KooWN22222222222222222222222222222222222222222222';

const SAMPLE_SDP_BODY = [
  'v=0',
  'o=- 424242 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 103',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:103 ISAC/16000',
  'a=sendrecv',
  'm=video 9 UDP/TLS/RTP/SAVPF 102 96',
  'c=IN IP4 0.0.0.0',
  'a=rtpmap:102 H264/90000',
  'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
  'a=rtpmap:96 VP8/90000',
  'a=sendrecv',
  '',
].join('\r\n');

// ---------------------------------------------------------------------------
// Deterministic WebRTC Mocks with Paired DataChannels & Receiver Latency Hints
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

  constructor(kind: 'audio' | 'video', id?: string, streamId?: string) {
    this.kind = kind;
    this.id = id ?? `${kind}_track_${Math.random().toString(36).slice(2, 8)}`;
    if (streamId) this._lcStreamId = streamId;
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
  remotePeerChannel: MockRTCDataChannel | null = null;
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
    if (this.readyState !== 'open') {
      throw new Error(`InvalidStateError: DC ${this.label} is ${this.readyState}`);
    }
    this.sent.push(data);
    const peer = this.remotePeerChannel;
    if (peer && peer.readyState === 'open') {
      queueMicrotask(() => {
        if (peer.readyState === 'open') {
          peer.onmessage?.({ data } as MessageEvent);
        }
      });
    }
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

interface MockReceiver {
  track: MockMediaStreamTrack;
  playoutDelayHint: number | undefined;
  jitterBufferTarget: number | undefined;
}

interface MockTransceiver {
  sender: {
    track: MockMediaStreamTrack | null;
    getParameters: () => RTCRtpSendParameters;
    setParameters: () => Promise<void>;
    replaceTrack: (t: MockMediaStreamTrack | null) => Promise<void>;
  };
  receiver: MockReceiver;
  currentDirection: RTCRtpTransceiverDirection | null;
}

class MockRTCPeerConnection {
  static instances: MockRTCPeerConnection[] = [];

  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: (RTCSessionDescriptionInit & { toJSON?: () => RTCSessionDescriptionInit }) | null = null;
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
  readonly customReceivers: MockReceiver[] = [];
  readonly addedCandidates: RTCIceCandidateInit[] = [];
  readonly localDescriptionsApplied: RTCSessionDescriptionInit[] = [];
  readonly remoteDescriptionsApplied: RTCSessionDescriptionInit[] = [];
  readonly createOfferOpts: Array<RTCOfferOptions | undefined> = [];
  readonly dataChannelOpts: Array<{ label: string; opts?: RTCDataChannelInit }> = [];
  customStats: Map<string, Record<string, unknown>> = new Map();
  restartIceCount = 0;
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

  createDataChannel(label: string, opts?: RTCDataChannelInit): MockRTCDataChannel {
    const dc = new MockRTCDataChannel(label);
    this.dataChannels.push(dc);
    this.dataChannelOpts.push({ label, opts });
    this.scheduleNegotiationNeeded();
    return dc;
  }

  addTrack(track: MockMediaStreamTrack, _stream?: MockMediaStream): MockTransceiver['sender'] {
    const dummyRecvTrack = new MockMediaStreamTrack(track.kind, `recv_${this.transceivers.length}`);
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
      receiver: {
        track: dummyRecvTrack,
        playoutDelayHint: undefined,
        jitterBufferTarget: undefined,
      },
      currentDirection: null,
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

  getReceivers(): MockReceiver[] {
    if (this.customReceivers.length > 0) return this.customReceivers;
    return this.transceivers.map((t) => t.receiver);
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    this.createOfferOpts.push(opts);
    return { type: 'offer', sdp: SAMPLE_SDP_BODY };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: SAMPLE_SDP_BODY };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    if (this.signalingState === 'closed') throw new Error('closed');
    if (desc.type === 'rollback') {
      if (this.signalingState !== 'have-local-offer') {
        throw new Error(`InvalidStateError: rollback in ${this.signalingState}`);
      }
      this.localDescription = null;
      this.signalingState = 'stable';
      this.onsignalingstatechange?.();
      return;
    }
    this.localDescriptionsApplied.push({ type: desc.type, sdp: desc.sdp });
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
    this.remoteDescriptionsApplied.push({ type: desc.type, sdp: desc.sdp });
    if (desc.type === 'offer') {
      if (this.signalingState === 'have-local-offer') {
        throw new Error('InvalidStateError: remote offer without rollback');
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
    this.restartIceCount += 1;
    this.scheduleNegotiationNeeded();
  }

  async getStats(): Promise<Map<string, unknown>> {
    return this.customStats;
  }

  close(): void {
    this.signalingState = 'closed';
    this.connectionState = 'closed';
    for (const dc of this.dataChannels) dc.close();
  }
}

const origRTCPC = globalThis.RTCPeerConnection;
const origMediaStream = globalThis.MediaStream;

function installMocks(): void {
  MockRTCPeerConnection.instances = [];
  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = MockRTCPeerConnection;
  (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
}

function restoreMocks(): void {
  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = origRTCPC;
  (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
}

async function flushMicrotasks(rounds = 16): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function extractSdpSection(sdp: string, mediaPrefix: 'm=audio ' | 'm=video '): string {
  const sections = sdp.split(/\r?\n(?=m=)/);
  return sections.find((s) => s.startsWith(mediaPrefix)) ?? '';
}

function makeProfile(peerId: string, name: string): RTCPeerProfile {
  return {
    peerId,
    name,
    color: '#6366f1',
    avatar: null,
    voiceChannel: 'voz-principal',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
  };
}

function wireDataChannelsBidirectionally(meshA: RTCMesh, peerAId: string, meshB: RTCMesh, peerBId: string): void {
  const dcA = meshA.peers.get(peerBId)?.dc as unknown as MockRTCDataChannel | null;
  const dcB = meshB.peers.get(peerAId)?.dc as unknown as MockRTCDataChannel | null;
  if (dcA && dcB) {
    dcA.remotePeerChannel = dcB;
    dcB.remotePeerChannel = dcA;
  }
}

afterEach(() => {
  vi.useRealTimers();
  restoreMocks();
});

// ---------------------------------------------------------------------------
// 1. SCREEN_PRESETS Low-Latency Presets Contract (720p-Only Excepcional)
// ---------------------------------------------------------------------------
describe('SCREEN_PRESETS (720p-only fast — 60fps maintain-resolution)', () => {
  it('contém somente fast (720p 60fps 5.0 Mbps, maintain-resolution, zero opções 1080p)', () => {
    expect(Object.keys(SCREEN_PRESETS)).toEqual(['fast']);

    const fast = SCREEN_PRESETS.fast!;
    expect(fast.width).toBe(1280);
    expect(fast.height).toBe(720);
    expect(fast.frameRate).toBe(60);
    expect(fast.maxBitrate).toBe(5_000_000);
    expect(fast.degradation).toBe('maintain-resolution');

    for (const [key, preset] of Object.entries(SCREEN_PRESETS)) {
      expect(preset.degradation, `preset ${key} degradation`).toBe('maintain-resolution');
    }
  });
});

// ---------------------------------------------------------------------------
// 2. RTCMesh SDP Enhancement (Audio 10ms ptime/maxptime, Mono/Stereo, Video Bitrates)
// ---------------------------------------------------------------------------
describe('RTCMesh SDP enhancement (a=ptime:10, a=maxptime:10, setVoiceMonoMode, x-google-*-bitrate)', () => {
  it('injeta a=ptime:10, a=maxptime:10, stereo=0/1 e x-google-start/min/max-bitrate (720p 4800kbps) nas seções corretas', async () => {
    installMocks();

    const sentSignals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_IMPOLITE,
      signaling: {
        sendSignal: (to, data) => {
          sentSignals.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile(PEER_IMPOLITE, 'Host'),
    });

    try {
      // Estado inicial: voiceMono === true (stereo=0 / sprop-stereo=0)
      mesh.setVoiceMonoMode(true);
      mesh.reconcilePeers([makeProfile(PEER_POLITE, 'Guest')]);
      await flushMicrotasks();

      const entry = mesh.peers.get(PEER_POLITE)!;
      const pc = entry.pc as unknown as MockRTCPeerConnection;
      expect(pc.localDescriptionsApplied.length).toBeGreaterThanOrEqual(1);

      const monoSdp = pc.localDescriptionsApplied[0]!.sdp ?? '';
      const audioMono = extractSdpSection(monoSdp, 'm=audio ');
      const videoMono = extractSdpSection(monoSdp, 'm=video ');

      // Media-level ptime/maxptime obrigatoriamente presentes na seção m=audio (e não vazam para m=video)
      expect(audioMono).toMatch(/^a=ptime:10$/m);
      expect(audioMono).toMatch(/^a=maxptime:10$/m);
      expect(videoMono).not.toMatch(/^a=ptime:/m);

      // Opus fmtp em modo mono
      expect(audioMono).toContain('minptime=10');
      expect(audioMono).toContain('ptime=10');
      expect(audioMono).toContain('stereo=0');
      expect(audioMono).toContain('sprop-stereo=0');
      expect(audioMono).toContain('maxaveragebitrate=256000');

      // Video fmtp com x-google-*-bitrate e b=AS:5200 (720p60 alta nitidez zero-bufferbloat)
      expect(videoMono).toContain('x-google-start-bitrate=3000');
      expect(videoMono).toContain('x-google-min-bitrate=600');
      expect(videoMono).toContain('x-google-max-bitrate=5200');
      expect(videoMono).toMatch(/^b=AS:5200$/m);

      // Conclui handshake (answer) e ativa voz para poder testar renegociação ao mudar para estéreo
      await mesh.handleSignal(PEER_POLITE, {
        type: 'description',
        description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
      });
      await flushMicrotasks();

      const micStream = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_1')], 'voice_1') as unknown as MediaStream;
      mesh.setLocalVoiceStream(micStream);
      await flushMicrotasks();

      // Conclui resposta para estabilizar antes de alternar setVoiceMonoMode(false)
      if (pc.signalingState === 'have-local-offer') {
        await mesh.handleSignal(PEER_POLITE, {
          type: 'description',
          description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
        });
        await flushMicrotasks();
      }
      expect(pc.signalingState).toBe('stable');

      const countBeforeStereo = pc.localDescriptionsApplied.length;
      mesh.setVoiceMonoMode(false);
      await flushMicrotasks();

      expect(pc.localDescriptionsApplied.length).toBeGreaterThan(countBeforeStereo);
      const stereoSdp = pc.localDescriptionsApplied[pc.localDescriptionsApplied.length - 1]!.sdp ?? '';
      const audioStereo = extractSdpSection(stereoSdp, 'm=audio ');

      expect(audioStereo).toMatch(/^a=ptime:10$/m);
      expect(audioStereo).toMatch(/^a=maxptime:10$/m);
      expect(audioStereo).toContain('stereo=1');
      expect(audioStereo).toContain('sprop-stereo=1');
    } finally {
      mesh.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. In-Band P2P DataChannel Signaling & External Fallback on ICE Restart
// ---------------------------------------------------------------------------
describe('Sinalização In-Band via DataChannel P2P (entry.dc) vs iceRestart externo', () => {
  function createConnectedPair() {
    const extHostSent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const extGuestSent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const profHost = makeProfile(PEER_IMPOLITE, 'Host');
    const profGuest = makeProfile(PEER_POLITE, 'Guest');

    let meshHost!: RTCMesh;
    let meshGuest!: RTCMesh;

    meshHost = new RTCMesh({
      localPeerId: PEER_IMPOLITE,
      signaling: {
        sendSignal: (to, data) => {
          extHostSent.push({ to, data });
          queueMicrotask(() => {
            void meshGuest.handleSignal(PEER_IMPOLITE, data);
          });
        },
      },
      getLocalProfile: () => ({ ...profHost }),
    });

    meshGuest = new RTCMesh({
      localPeerId: PEER_POLITE,
      signaling: {
        sendSignal: (to, data) => {
          extGuestSent.push({ to, data });
          queueMicrotask(() => {
            void meshHost.handleSignal(PEER_POLITE, data);
          });
        },
      },
      getLocalProfile: () => ({ ...profGuest }),
    });

    return { meshHost, meshGuest, profHost, profGuest, extHostSent, extGuestSent };
  }

  it('renegociação mid-call de tela e câmera trafega via DataChannel aberto (rtc-signal) sem usar signaling externo', async () => {
    installMocks();
    const { meshHost, meshGuest, profHost, profGuest, extHostSent, extGuestSent } = createConnectedPair();

    try {
      // Handshake inicial via signaling externo (rendezvous)
      meshHost.reconcilePeers([profGuest]);
      meshGuest.reconcilePeers([profHost]);
      await flushMicrotasks(24);

      const hostEntry = meshHost.peers.get(PEER_POLITE)!;
      const guestEntry = meshGuest.peers.get(PEER_IMPOLITE)!;
      expect(hostEntry.dc?.readyState).toBe('open');
      expect(guestEntry.dc?.readyState).toBe('open');
      expect(hostEntry.pc.signalingState).toBe('stable');
      expect(guestEntry.pc.signalingState).toBe('stable');

      // Conecta os DataChannels mockados ponta-a-ponta para validar entrega real in-band
      wireDataChannelsBidirectionally(meshHost, PEER_IMPOLITE, meshGuest, PEER_POLITE);

      const hostDc = hostEntry.dc as unknown as MockRTCDataChannel;
      const guestDc = guestEntry.dc as unknown as MockRTCDataChannel;
      hostDc.sent.length = 0;
      guestDc.sent.length = 0;
      extHostSent.length = 0;
      extGuestSent.length = 0;

      // 1) Inicia transmissão de tela (preset 'fast') mid-call
      const screenStream = new MockMediaStream(
        [new MockMediaStreamTrack('video', 'screen_v1')],
        'screen_stream_1'
      ) as unknown as MediaStream;
      meshHost.setLocalScreenStream(screenStream, 'fast');
      await flushMicrotasks(24);

      // Deve ter trafegado offer (Host -> Guest) e answer (Guest -> Host) 100% pelo DataChannel!
      const hostRtcSignals = hostDc.sent
        .filter((m): m is string => typeof m === 'string')
        .map((m) => JSON.parse(m) as Record<string, unknown>)
        .filter((m) => m.type === 'rtc-signal');
      const guestRtcSignals = guestDc.sent
        .filter((m): m is string => typeof m === 'string')
        .map((m) => JSON.parse(m) as Record<string, unknown>)
        .filter((m) => m.type === 'rtc-signal');

      expect(hostRtcSignals.some((m) => (m.data as Record<string, unknown>)?.type === 'description')).toBe(true);
      expect(
        hostRtcSignals.some(
          (m) => ((m.data as Record<string, unknown>)?.description as Record<string, unknown>)?.type === 'offer'
        )
      ).toBe(true);
      expect(
        guestRtcSignals.some(
          (m) => ((m.data as Record<string, unknown>)?.description as Record<string, unknown>)?.type === 'answer'
        )
      ).toBe(true);

      // Zero chamadas ao signaling externo durante a renegociação mid-call
      expect(extHostSent).toHaveLength(0);
      expect(extGuestSent).toHaveLength(0);
      expect(hostEntry.pc.signalingState).toBe('stable');
      expect(guestEntry.pc.signalingState).toBe('stable');

      const [hostDiag] = await meshHost.getDiagnostics();
      const [guestDiag] = await meshGuest.getDiagnostics();
      expect(hostDiag?.signalingPath).toBe('p2p-dc');
      expect(guestDiag?.signalingPath).toBe('p2p-dc');

      // 2) Inicia câmera mid-call no Guest (peer polite -> também renegocia via DataChannel!)
      hostDc.sent.length = 0;
      guestDc.sent.length = 0;
      const camStream = new MockMediaStream(
        [new MockMediaStreamTrack('video', 'cam_v1')],
        'cam_stream_1'
      ) as unknown as MediaStream;
      meshGuest.setLocalCameraStream(camStream);
      await flushMicrotasks(24);

      const guestCamSignals = guestDc.sent
        .filter((m): m is string => typeof m === 'string')
        .map((m) => JSON.parse(m) as Record<string, unknown>)
        .filter((m) => m.type === 'rtc-signal');
      const hostCamAnswers = hostDc.sent
        .filter((m): m is string => typeof m === 'string')
        .map((m) => JSON.parse(m) as Record<string, unknown>)
        .filter((m) => m.type === 'rtc-signal');

      expect(
        guestCamSignals.some(
          (m) => ((m.data as Record<string, unknown>)?.description as Record<string, unknown>)?.type === 'offer'
        )
      ).toBe(true);
      expect(
        hostCamAnswers.some(
          (m) => ((m.data as Record<string, unknown>)?.description as Record<string, unknown>)?.type === 'answer'
        )
      ).toBe(true);
      expect(extHostSent).toHaveLength(0);
      expect(extGuestSent).toHaveLength(0);
    } finally {
      meshHost.destroy();
      meshGuest.destroy();
    }
  });

  it('em iceRestart usa sinalização externa (signaling.sendSignal) mesmo quando entry.dc ainda está open', async () => {
    installMocks();

    const extSent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_IMPOLITE,
      signaling: {
        sendSignal: (to, data) => {
          extSent.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile(PEER_IMPOLITE, 'Host'),
    });

    try {
      mesh.reconcilePeers([makeProfile(PEER_POLITE, 'Guest')]);
      await flushMicrotasks();

      // Conclui handshake para abrir DC e estabilizar
      await mesh.handleSignal(PEER_POLITE, {
        type: 'description',
        description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
      });
      await flushMicrotasks();

      const entry = mesh.peers.get(PEER_POLITE)!;
      const pc = entry.pc as unknown as MockRTCPeerConnection;
      const dc = entry.dc as unknown as MockRTCDataChannel;
      expect(dc.readyState).toBe('open');

      extSent.length = 0;
      dc.sent.length = 0;

      // Simula falha de ICE com DC ainda marcado como open -> requestRenegotiate dispara iceRestart
      pc.iceConnectionState = 'failed';
      mesh.requestRenegotiate(PEER_POLITE);
      await flushMicrotasks(16);

      // Offer de iceRestart deve ter ido pelo signaling externo, NUNCA pelo DataChannel!
      const dcRtcSignals = dc.sent
        .filter((m): m is string => typeof m === 'string')
        .map((m) => JSON.parse(m) as Record<string, unknown>)
        .filter((m) => m.type === 'rtc-signal');
      expect(dcRtcSignals).toHaveLength(0);

      expect(pc.createOfferOpts.some((o) => o?.iceRestart === true)).toBe(true);
      expect(extSent.some((s) => s.data.type === 'description')).toBe(true);

      const [diag] = await mesh.getDiagnostics();
      expect(diag?.signalingPath).toBe('rendezvous');
    } finally {
      mesh.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. refreshReceiverLatencyHints()
// ---------------------------------------------------------------------------
describe('refreshReceiverLatencyHints()', () => {
  it('aplica 0s / 0ms em voz, vídeo de tela, câmera e áudio de tela (latência mínima P0)', async () => {
    installMocks();

    const mesh = new RTCMesh({
      localPeerId: PEER_POLITE,
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile(PEER_POLITE, 'Guest'),
    });

    try {
      mesh.reconcilePeers([makeProfile(PEER_IMPOLITE, 'Host')]);
      await flushMicrotasks();

      // Registra metadados de streams remotos (voz, tela e câmera)
      await mesh.handleSignal(PEER_IMPOLITE, {
        type: 'media-meta',
        seq: 1,
        voiceStreamId: 'stream_voice_remote',
        screenStreamId: 'stream_screen_remote',
        cameraStreamId: 'stream_cam_remote',
      });

      const entry = mesh.peers.get(PEER_IMPOLITE)!;
      const pc = entry.pc as unknown as MockRTCPeerConnection;

      const voiceReceiver: MockReceiver = {
        track: new MockMediaStreamTrack('audio', 'r_voice', 'stream_voice_remote'),
        playoutDelayHint: 0.25,
        jitterBufferTarget: 250,
      };
      const screenVideoReceiver: MockReceiver = {
        track: new MockMediaStreamTrack('video', 'r_screen_v', 'stream_screen_remote'),
        playoutDelayHint: 0.2,
        jitterBufferTarget: 200,
      };
      const screenAudioReceiver: MockReceiver = {
        track: new MockMediaStreamTrack('audio', 'r_screen_a', 'stream_screen_remote'),
        playoutDelayHint: 0.2,
        jitterBufferTarget: 200,
      };
      const cameraVideoReceiver: MockReceiver = {
        track: new MockMediaStreamTrack('video', 'r_cam_v', 'stream_cam_remote'),
        playoutDelayHint: 0.15,
        jitterBufferTarget: 150,
      };
      const endedReceiver: MockReceiver = {
        track: new MockMediaStreamTrack('audio', 'r_ended', 'stream_voice_remote'),
        playoutDelayHint: 0.5,
        jitterBufferTarget: 500,
      };
      endedReceiver.track.readyState = 'ended';

      pc.customReceivers.push(
        voiceReceiver,
        screenVideoReceiver,
        screenAudioReceiver,
        cameraVideoReceiver,
        endedReceiver
      );

      mesh.refreshReceiverLatencyHints();

      // Voz: 0ms (0s — piso mínimo NetEQ)
      expect(voiceReceiver.playoutDelayHint).toBe(0);
      expect(voiceReceiver.jitterBufferTarget).toBe(0);

      // Vídeo de tela: 0ms (0s)
      expect(screenVideoReceiver.playoutDelayHint).toBe(0);
      expect(screenVideoReceiver.jitterBufferTarget).toBe(0);

      // Áudio de tela: 0ms (0s)
      expect(screenAudioReceiver.playoutDelayHint).toBe(0);
      expect(screenAudioReceiver.jitterBufferTarget).toBe(0);

      // Vídeo de câmera: 0ms (0s)
      expect(cameraVideoReceiver.playoutDelayHint).toBe(0);
      expect(cameraVideoReceiver.jitterBufferTarget).toBe(0);

      // Track ended não deve ser tocado
      expect(endedReceiver.playoutDelayHint).toBe(0.5);
      expect(endedReceiver.jitterBufferTarget).toBe(500);
    } finally {
      mesh.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. triggerOnlineRecovery()
// ---------------------------------------------------------------------------
describe('triggerOnlineRecovery()', () => {
  it('dispara restartIce e renegociação externa em peers disconnected/failed, sem tocar em peers connected', async () => {
    installMocks();

    const boostCalls: number[] = [];
    const extSent: Array<{ to: string; data: Record<string, unknown> }> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_IMPOLITE,
      signaling: {
        sendSignal: (to, data) => {
          extSent.push({ to, data });
        },
        boost: (ms = 0) => {
          boostCalls.push(ms);
        },
      },
      getLocalProfile: () => makeProfile(PEER_IMPOLITE, 'Host'),
    });

    try {
      mesh.reconcilePeers([
        makeProfile(PEER_POLITE, 'PeerDisconnected'),
        makeProfile(PEER_EXTRA_A, 'PeerFailed'),
        makeProfile(PEER_EXTRA_B, 'PeerHealthy'),
      ]);
      await flushMicrotasks();

      // Estabiliza todos os 3 peers
      for (const pid of [PEER_POLITE, PEER_EXTRA_A, PEER_EXTRA_B]) {
        await mesh.handleSignal(pid, {
          type: 'description',
          description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
        });
      }
      await flushMicrotasks();

      const pcDisc = mesh.peers.get(PEER_POLITE)!.pc as unknown as MockRTCPeerConnection;
      const pcFail = mesh.peers.get(PEER_EXTRA_A)!.pc as unknown as MockRTCPeerConnection;
      const pcHealthy = mesh.peers.get(PEER_EXTRA_B)!.pc as unknown as MockRTCPeerConnection;

      pcDisc.iceConnectionState = 'disconnected';
      pcFail.iceConnectionState = 'failed';
      pcHealthy.iceConnectionState = 'connected';

      extSent.length = 0;
      pcDisc.restartIceCount = 0;
      pcFail.restartIceCount = 0;
      pcHealthy.restartIceCount = 0;
      pcDisc.createOfferOpts.length = 0;
      pcFail.createOfferOpts.length = 0;
      pcHealthy.createOfferOpts.length = 0;

      mesh.triggerOnlineRecovery();
      await flushMicrotasks(20);

      expect(boostCalls).toContain(8000);
      expect(pcDisc.restartIceCount).toBe(1);
      expect(pcFail.restartIceCount).toBe(1);
      expect(pcHealthy.restartIceCount).toBe(0);

      // Peers disconnected/failed devem ter recebido renegociação via signaling externo
      expect(extSent.some((s) => s.to === PEER_POLITE && s.data.type === 'description')).toBe(true);
      expect(extSent.some((s) => s.to === PEER_EXTRA_A && s.data.type === 'description')).toBe(true);
      expect(pcDisc.createOfferOpts.some((o) => o?.iceRestart === true)).toBe(true);
      expect(pcFail.createOfferOpts.some((o) => o?.iceRestart === true)).toBe(true);

      // Peer saudável não deve sofrer renegociação nem restartIce
      expect(extSent.some((s) => s.to === PEER_EXTRA_B)).toBe(false);
    } finally {
      mesh.destroy();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Static Low-Latency Parameters Audit (GTCRN Worklet, Worker & Service Worker)
// ---------------------------------------------------------------------------
describe('Parâmetros de baixa latência em gtcrn-worklet.js, gtcrn-worker.js e sw.js', () => {
  it('public/js/gtcrn-worklet.js usa prebuffer 1.15x hop, cap 2x hop e watchdog 0.25s', () => {
    const worklet = readText('public', 'js', 'gtcrn-worklet.js');
    expect(worklet).toMatch(/prebufTarget\s*=\s*Math\.round\(\s*this\.hopNative\s*\*\s*1\.15\s*\)/);
    expect(worklet).toMatch(/maxBuffered\s*=\s*this\.hopNative\s*\*\s*2\b/);
    expect(worklet).toMatch(/watchdogSamples\s*=\s*Math\.round\(\s*this\.sr\s*\*\s*0\.25\s*\)/);
  });

  it('public/js/gtcrn-worker.js limita fila de hops com MAX_QUEUE = 2', () => {
    const worker = readText('public', 'js', 'gtcrn-worker.js');
    expect(worker).toMatch(/const\s+MAX_QUEUE\s*=\s*2\s*;/);
  });

  it('apps/web/public/sw.js usa CACHE_NAME atualizado ridisc-web-v2.1.0 com SWR para /js/ e /wasm/', () => {
    const sw = readText('apps', 'web', 'public', 'sw.js');
    expect(sw).toContain("const CACHE_NAME = 'ridisc-web-v2.1.0';");
    expect(sw).toContain("'/js/'");
    expect(sw).toContain("'/wasm/'");
    expect(sw).toContain('SKIP_WAITING');
  });
});

// ---------------------------------------------------------------------------
// 7. P0 Extreme Low-Latency Behavioral Contracts (ICE UDP RTT, +18ms Anti-Bufferbloat,
//    Unordered ridisc-ping, Adaptive useinbandfec, Anti-Relay Upgrade)
// ---------------------------------------------------------------------------
describe('P0 Latência Extrema RTCMesh (ICE UDP RTT, ridisc-ping, +18ms bufferbloat, FEC adaptativo, anti-relay)', () => {
  it('cria canal ridisc-ping não-ordenado, prefere ICE UDP RTT sem Math.max, reduz bitrate em +18ms e adapta useinbandfec', async () => {
    installMocks();
    const rttUpdates: Array<number | null> = [];
    const mesh = new RTCMesh({
      localPeerId: PEER_IMPOLITE,
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile(PEER_IMPOLITE, 'Host'),
      onPeerConnectionChange: (_pid, _state, rtt) => rttUpdates.push(rtt),
    });

    try {
      const micStream = new MockMediaStream([new MockMediaStreamTrack('audio', 'mic_p0')], 'voice_p0') as unknown as MediaStream;
      const screenStream = new MockMediaStream([new MockMediaStreamTrack('video', 'scr_p0')], 'screen_p0') as unknown as MediaStream;
      mesh.setLocalVoiceStream(micStream);
      mesh.setLocalScreenStream(screenStream, 'ultra');
      mesh.reconcilePeers([makeProfile(PEER_POLITE, 'Guest')]);
      await flushMicrotasks();

      const entry = mesh.peers.get(PEER_POLITE)!;
      const pc = entry.pc as unknown as MockRTCPeerConnection;

      // 1. Unordered/unreliable ridisc-ping channel created
      const pingCh = pc.dataChannelOpts.find((d) => d.label === 'ridisc-ping');
      expect(pingCh).toBeDefined();
      expect(pingCh?.opts).toEqual({ ordered: false, maxRetransmits: 0 });

      // Complete handshake -> connected
      await mesh.handleSignal(PEER_POLITE, {
        type: 'description',
        description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
      });
      await flushMicrotasks();

      // Clean link initial SDP uses useinbandfec=0
      expect(pc.localDescriptionsApplied[0]?.sdp).toContain('useinbandfec=0');

      // 2. ICE UDP RTT (12 ms) overrides inflated SCTP RTT (180 ms) without Math.max inflation
      entry.rttMs = 180;
      pc.customStats = new Map([
        ['lc1', { type: 'local-candidate', id: 'lc1', candidateType: 'host' }],
        ['rc1', { type: 'remote-candidate', id: 'rc1', candidateType: 'host' }],
        [
          'cp1',
          {
            type: 'candidate-pair',
            nominated: true,
            state: 'succeeded',
            currentRoundTripTime: 0.012,
            localCandidateId: 'lc1',
            remoteCandidateId: 'rc1',
          },
        ],
      ]);
      await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      expect(entry.rttMs).toBe(12);
      expect(rttUpdates).toContain(12);
      expect(mesh.getAdaptiveQualityState().degraded).toBe(false);

      // 3. Proactive anti-bufferbloat triggers at +19 ms queueingDelay (>= 18 ms threshold)
      pc.customStats.set('cp1', {
        type: 'candidate-pair',
        nominated: true,
        state: 'succeeded',
        currentRoundTripTime: 0.031, // 31 ms - 12 ms baseline = +19 ms!
        localCandidateId: 'lc1',
        remoteCandidateId: 'rc1',
      });
      await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      expect(mesh.getAdaptiveQualityState().degraded).toBe(true);
      expect(mesh.getAdaptiveQualityState().videoScale).toBeGreaterThan(1);

      // 4. Adaptive Opus useinbandfec: 2 consecutive ticks > 2% loss enables FEC -> renegotiates useinbandfec=1
      const descsBeforeLoss = pc.localDescriptionsApplied.length;
      pc.customStats.set('a_in', {
        type: 'remote-inbound-rtp',
        kind: 'audio',
        fractionLost: 0.05, // 5% loss
      });
      await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      await flushMicrotasks();
      expect(pc.localDescriptionsApplied.length).toBeGreaterThan(descsBeforeLoss);
      expect(pc.localDescriptionsApplied[pc.localDescriptionsApplied.length - 1]?.sdp).toContain('useinbandfec=1');

      // Complete renegotiation so signalingState returns to stable, then 5 clean ticks disable FEC back to 0
      if (pc.signalingState === 'have-local-offer') {
        await mesh.handleSignal(PEER_POLITE, {
          type: 'description',
          description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
        });
        await flushMicrotasks();
      }
      pc.customStats.set('a_in', {
        type: 'remote-inbound-rtp',
        kind: 'audio',
        fractionLost: 0,
      });
      for (let i = 0; i < 5; i++) {
        await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      }
      await flushMicrotasks();
      expect(pc.localDescriptionsApplied[pc.localDescriptionsApplied.length - 1]?.sdp).toContain('useinbandfec=0');

      // 5. Anti-relay upgrade attempts ICE restart when stuck on TURN relay
      if (pc.signalingState === 'have-local-offer') {
        await mesh.handleSignal(PEER_POLITE, {
          type: 'description',
          description: { type: 'answer', sdp: SAMPLE_SDP_BODY },
        });
        await flushMicrotasks();
      }
      entry.connectedSince = Date.now() - 20_000;
      pc.customStats.set('lc1', { type: 'local-candidate', id: 'lc1', candidateType: 'relay' });
      const restartsBefore = pc.restartIceCount;
      await (mesh as unknown as { pollAdaptiveCongestion(): Promise<void> }).pollAdaptiveCongestion();
      expect(pc.restartIceCount).toBe(restartsBefore + 1);
    } finally {
      mesh.destroy();
    }
  });
});
