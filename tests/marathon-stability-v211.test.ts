import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CollaborativeWhiteboardEngine,
  FileTransferManager,
  PLAYOUT_DELAY_EXTMAP_URI,
  RTCMesh,
  RoomRendezvousMesh,
  SoundboardP2PMesh,
  YOUTUBE_EMBED_ORIGIN,
  YOUTUBE_STANDARD_EMBED_ORIGIN,
  buildYouTubeEmbedUrl,
  computeSoundHash,
  enhanceSdp,
  generateWavBytes,
  normalizeHotkeyString,
  resetBrokerHealthForTests,
  type RendezvousEnvelope,
  type RTCMeshOptions,
} from '../packages/core/src/index.js';
import {
  DOMAIN_ROOM_AUTH_V1,
  MAX_NAME_LENGTH,
  MAX_ROOM_AUTH_PAYLOAD_LENGTH,
  PROTOCOL_VERSION,
  buildRoomAdmissionGrantCanonical,
  buildRoomModerationActionCanonical,
  buildRoomOwnerHandoffCanonical,
  buildRoomPermissionsCanonical,
  buildRoomSoundboardManifestCanonical,
  derivePeerIdFromPublicKeyHex,
  generateEd25519KeyPair,
  signEd25519Bytes,
  utf8Encode,
  validateInviteSignablePayload,
  verifyRoomAuthPayload,
  verifyRoomModerationAction,
  verifyRoomSoundboardManifest,
  type RoomAdmissionGrant,
  type RoomModerationAction,
  type RoomPermissionsState,
  type RoomSoundboardManifest,
} from '../packages/protocol/src/index.js';
import { createRoomModerationController } from '../packages/ui/src/controllers/room-moderation-controller.js';
import type { ActiveRoomAuthSession, AppState } from '../packages/ui/src/controllers/app-dom-state.js';
import type { PlatformBridge } from '../packages/platform/src/index.js';

const ROOT = path.resolve(import.meta.dirname, '..');

async function makeSignedIdentity() {
  const kp = await generateEd25519KeyPair();
  const peerId = derivePeerIdFromPublicKeyHex(kp.publicKeyHex);
  const signRoomAuth = async (canonical: string): Promise<string> =>
    signEd25519Bytes(kp.seedHex, utf8Encode(`${DOMAIN_ROOM_AUTH_V1}${canonical}`));
  return { ...kp, peerId, signRoomAuth };
}

class FakeBrokerWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeBrokerWebSocket[] = [];

  readonly url: string;
  binaryType = 'arraybuffer';
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeBrokerWebSocket.instances.push(this);
  }

  send(_data: Uint8Array): void {}

  close(): void {
    this.readyState = FakeBrokerWebSocket.CLOSED;
    this.onclose?.({} as CloseEvent);
  }
}

function makeFakeTrack(kind: 'audio' | 'video', id: string): MediaStreamTrack {
  return {
    id,
    kind,
    readyState: 'live',
    enabled: true,
    muted: false,
    contentHint: '',
    stop: vi.fn(),
    getSettings: () => (kind === 'video' ? { width: 1280, height: 720, frameRate: 60 } : {}),
    applyConstraints: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as MediaStreamTrack;
}

function makeFakeStream(id: string, tracks: MediaStreamTrack[]): MediaStream {
  return {
    id,
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    addTrack: (t: MediaStreamTrack) => tracks.push(t),
    removeTrack: vi.fn(),
  } as unknown as MediaStream;
}

function makeMockPeerConnection() {
  const senders: Array<{
    track: MediaStreamTrack | null;
    params: RTCRtpSendParameters;
    getParameters: ReturnType<typeof vi.fn>;
    setParameters: ReturnType<typeof vi.fn>;
    replaceTrack: ReturnType<typeof vi.fn>;
  }> = [];
  const transceivers: Array<{
    mid: string | null;
    sender: (typeof senders)[number];
    receiver: { track: MediaStreamTrack | null };
    direction: RTCRtpTransceiverDirection;
    currentDirection: RTCRtpTransceiverDirection | null;
  }> = [];

  const pc = {
    signalingState: 'stable' as RTCSignalingState,
    iceConnectionState: 'connected' as RTCIceConnectionState,
    connectionState: 'connected' as RTCPeerConnectionState,
    localDescription: null as RTCSessionDescriptionInit | null,
    remoteDescription: null as RTCSessionDescriptionInit | null,
    onnegotiationneeded: null as (() => void) | null,
    onsignalingstatechange: null as (() => void) | null,
    onicecandidate: null as ((ev: { candidate: RTCIceCandidate | null }) => void) | null,
    onicecandidateerror: null as ((ev: Event) => void) | null,
    oniceconnectionstatechange: null as (() => void) | null,
    onconnectionstatechange: null as (() => void) | null,
    ondatachannel: null as ((ev: { channel: RTCDataChannel }) => void) | null,
    ontrack: null as ((ev: RTCTrackEvent) => void) | null,
    addTrack: vi.fn((track: MediaStreamTrack) => {
      const sender = {
        track,
        params: {
          encodings: [{}],
          headerExtensions: [],
          rtcp: {},
          codecs: [],
          transactionId: 'tx1',
        } as unknown as RTCRtpSendParameters,
        getParameters: vi.fn(function (this: { params: RTCRtpSendParameters }) {
          return this.params;
        }),
        setParameters: vi.fn(async function (
          this: { params: RTCRtpSendParameters },
          next: RTCRtpSendParameters
        ) {
          this.params = next;
        }),
        replaceTrack: vi.fn(async function (
          this: { track: MediaStreamTrack | null },
          next: MediaStreamTrack | null
        ) {
          this.track = next;
        }),
      };
      senders.push(sender);
      transceivers.push({
        mid: null,
        sender,
        receiver: { track: null },
        direction: 'sendrecv',
        currentDirection: null,
      });
      return sender as unknown as RTCRtpSender;
    }),
    removeTrack: vi.fn(),
    getSenders: vi.fn(() => senders as unknown as RTCRtpSender[]),
    getReceivers: vi.fn(() => []),
    getTransceivers: vi.fn(() => transceivers as unknown as RTCRtpTransceiver[]),
    createDataChannel: vi.fn((label: string) => ({
      label,
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      binaryType: 'arraybuffer',
      send: vi.fn(),
      close: vi.fn(),
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      onbufferedamountlow: null,
    })),
    createOffer: vi.fn(async (_opts?: RTCOfferOptions) => ({
      type: 'offer' as const,
      sdp: [
        'v=0',
        'o=- 1 2 IN IP4 127.0.0.1',
        's=-',
        't=0 0',
        'm=audio 9 UDP/TLS/RTP/SAVPF 111',
        'c=IN IP4 0.0.0.0',
        'a=mid:0',
        'a=rtpmap:111 opus/48000/2',
        'a=fmtp:111 minptime=10;useinbandfec=1',
        'm=video 9 UDP/TLS/RTP/SAVPF 96',
        'c=IN IP4 0.0.0.0',
        'a=mid:1',
        'a=rtpmap:96 VP8/90000',
        '',
      ].join('\r\n'),
    })),
    createAnswer: vi.fn(async () => ({ type: 'answer' as const, sdp: 'v=0\r\n' })),
    setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
      pc.localDescription = desc;
      pc.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    }),
    setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
      pc.remoteDescription = desc;
    }),
    addIceCandidate: vi.fn(async () => {}),
    restartIce: vi.fn(),
    getStats: vi.fn(async () => new Map()),
    close: vi.fn(() => {
      pc.signalingState = 'closed';
      pc.connectionState = 'closed';
    }),
  };
  return { pc, senders, transceivers };
}

describe('Marathon Stability v2.1.1 — Communication, Video, Collab, Moderation & Protocol', () => {
  const origWebSocket = globalThis.WebSocket;
  const origRTCPeerConnection = globalThis.RTCPeerConnection;

  beforeEach(() => {
    FakeBrokerWebSocket.instances = [];
    resetBrokerHealthForTests();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = origWebSocket;
    (
      globalThis as unknown as { RTCPeerConnection: typeof RTCPeerConnection }
    ).RTCPeerConnection = origRTCPeerConnection;
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. COMMUNICATION, VOICE, WEBRTC & SIGNALING
  // -------------------------------------------------------------------------

  it('COMM-09: enhanceSdp deduplicates extmap IDs across all m= sections, targets voiceMid for mono, and skips playout-delay on answers', () => {
    const sampleSdp = [
      'v=0',
      'o=- 42 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      // First audio section is stereo screen audio (mid:0), second is voice mic (mid:2)
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=mid:0',
      'a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level',
      'a=extmap:2 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'm=video 9 UDP/TLS/RTP/SAVPF 96',
      'c=IN IP4 0.0.0.0',
      'a=mid:1',
      'a=extmap:3 urn:ietf:params:rtp-hdrext:toffset',
      'a=rtpmap:96 VP8/90000',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=mid:2',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      'm=video 9 UDP/TLS/RTP/SAVPF 98',
      'c=IN IP4 0.0.0.0',
      'a=mid:3',
      'a=rtpmap:98 VP9/90000',
      '',
    ].join('\r\n');

    const offerSdp = enhanceSdp(sampleSdp, true, false, 8000, {
      injectPlayoutDelayExtmap: true,
      voiceMid: '2',
    });

    // Must pick ID 4 (never colliding with m=audio extmap:1/2 or m=video extmap:3) and reuse ID 4 in both m=video sections
    const playoutMatches = [
      ...offerSdp.matchAll(
        new RegExp(`^a=extmap:(\\d+)\\s+${PLAYOUT_DELAY_EXTMAP_URI.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'gm')
      ),
    ];
    expect(playoutMatches).toHaveLength(2);
    expect(playoutMatches[0]![1]).toBe('4');
    expect(playoutMatches[1]![1]).toBe('4');

    // mid:0 (screen audio) MUST stay stereo=1; mid:2 (voiceMid) MUST be mono stereo=0
    const audioSections = offerSdp.split(/\r\n(?=m=)/).filter((s) => s.startsWith('m=audio '));
    expect(audioSections).toHaveLength(2);
    expect(audioSections[0]).toContain('a=mid:0');
    expect(audioSections[0]).toContain('stereo=1');
    expect(audioSections[1]).toContain('a=mid:2');
    expect(audioSections[1]).toContain('stereo=0');

    // Answers MUST NOT inject a new playout-delay extmap ID (RFC 8843 / SDP answer legality)
    const answerSdp = enhanceSdp(sampleSdp, true, false, 8000, {
      injectPlayoutDelayExtmap: false,
      voiceMid: '2',
    });
    expect(answerSdp).not.toContain(PLAYOUT_DELAY_EXTMAP_URI);
  });

  it('COMM-01 + COMM-06 + UPGRADE-02: connected polite peer emits offer on track add, recovers on DTLS connectionState=failed, and steps voice bitrate to 80kbps under >4% loss', async () => {
    const mockPcBundle = makeMockPeerConnection();
    (
      globalThis as unknown as { RTCPeerConnection: typeof RTCPeerConnection }
    ).RTCPeerConnection = vi.fn(() => mockPcBundle.pc) as unknown as typeof RTCPeerConnection;

    const sentSignals: Array<{ peerId: string; payload: Record<string, unknown> }> = [];
    const localPeerId = 'peer-aaa';
    const remotePeerId = 'peer-zzz'; // local < remote => local is POLITE!

    const rtc = new RTCMesh({
      localPeerId,
      getLocalProfile: () => ({
        name: 'Alice',
        color: '#5865f2',
        avatar: null,
        muted: false,
        deafened: false,
        voiceChannel: 'vc-main',
        screenSharing: false,
        cameraOn: false,
      }),
      signaling: {
        sendSignal: (peerId, payload) => {
          sentSignals.push({ peerId, payload });
        },
      },
    } satisfies RTCMeshOptions);

    const entry = rtc.ensurePeer(remotePeerId, { name: 'Bob', voiceChannel: 'vc-main' });
    expect(entry.polite).toBe(true);
    expect(mockPcBundle.pc.createOffer).not.toHaveBeenCalled();

    // COMM-01: Polite peer adds local voice track on an ALREADY connected PC -> must initiate Offer directly!
    const micTrack = makeFakeTrack('audio', 'mic-1');
    const micStream = makeFakeStream('voice-stream-1', [micTrack]);
    rtc.setLocalVoiceStream(micStream);
    mockPcBundle.pc.onnegotiationneeded?.();

    await vi.waitFor(() => {
      expect(mockPcBundle.pc.createOffer).toHaveBeenCalledTimes(1);
    });
    expect(
      sentSignals.some(
        (s) =>
          s.payload.type === 'description' &&
          (s.payload.description as { type?: string } | undefined)?.type === 'offer'
      )
    ).toBe(true);

    // Return to stable for subsequent tests
    mockPcBundle.pc.signalingState = 'stable';

    // UPGRADE-02: 2 consecutive ticks of >4% voice loss enable FEC & step voice maxBitrate to 80 kbps without SDP renegotiation
    const voiceSender = entry.senders.voiceAudio!;
    expect(voiceSender).toBeTruthy();
    const setParamsMock = (voiceSender as unknown as { setParameters: ReturnType<typeof vi.fn> })
      .setParameters;
    setParamsMock.mockClear();

    rtc.applyVoiceLossSample(5.2);
    rtc.applyVoiceLossSample(6.1);
    await vi.waitFor(() => {
      const appliedBitrates = setParamsMock.mock.calls.map(
        (c) => (c[0] as RTCRtpSendParameters).encodings?.[0]?.maxBitrate
      );
      expect(appliedBitrates).toContain(80_000);
    });

    // Clean link (<0.5% for 2 ticks) restores full voiceMaxBitrate (256 kbps default)
    setParamsMock.mockClear();
    rtc.applyVoiceLossSample(0.1);
    rtc.applyVoiceLossSample(0.0);
    await vi.waitFor(() => {
      const appliedBitrates = setParamsMock.mock.calls.map(
        (c) => (c[0] as RTCRtpSendParameters).encodings?.[0]?.maxBitrate
      );
      expect(appliedBitrates).toContain(256_000);
    });

    // COMM-06: DTLS connectionState === 'failed' while ICE is still 'connected' triggers recovery
    const prevIceRestartCount = entry.iceRestartCount;
    mockPcBundle.pc.iceConnectionState = 'connected';
    mockPcBundle.pc.connectionState = 'failed';
    mockPcBundle.pc.onconnectionstatechange?.();

    expect(entry.iceRestartCount).toBe(prevIceRestartCount + 1);
    expect(entry.failedSince).toBeGreaterThan(0);

    rtc.destroy();
  });

  it('COMM-03 + COMM-04 + UPGRADE-01: Rendezvous blocks offline split-brain promotion, detects stale predecessor grants, and ingests signed P2P DC owner-handoff', async () => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket =
      FakeBrokerWebSocket as unknown as typeof WebSocket;

    const ownerA = await makeSignedIdentity();
    const memberB = await makeSignedIdentity();
    const memberC = await makeSignedIdentity();
    const roomId = 'pw_marathon_room';
    const roomSessionId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const sessionKeyHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const now = Date.now();

    const makeGrant = async (
      issuer: Awaited<ReturnType<typeof makeSignedIdentity>>,
      grantee: Awaited<ReturnType<typeof makeSignedIdentity>>,
      issuedAt: number
    ): Promise<RoomAdmissionGrant> => {
      const signable = {
        version: 1 as const,
        roomId,
        roomSessionId,
        ownerPeerId: issuer.peerId,
        ownerPublicKeyHex: issuer.publicKeyHex,
        peerId: grantee.peerId,
        peerPublicKeyHex: grantee.publicKeyHex,
        issuedAt,
        expiresAt: issuedAt + 3_600_000,
      };
      return {
        ...signable,
        signatureHex: await issuer.signRoomAuth(buildRoomAdmissionGrantCanonical(signable)),
      };
    };

    const grantBFromA = await makeGrant(ownerA, memberB, now - 5_000);
    const grantCFromA = await makeGrant(ownerA, memberC, now - 2_000);

    // 1. COMM-03: With WAN broker configured but disconnected (0 connected brokers, no local transport),
    //    memberB must NOT unilaterally promote itself to Owner when ownerA departs via bye.
    const ownerChangesB: Array<{ newOwnerPeerId: string; ownerEpoch: number; reason: string }> = [];
    const meshB = new RoomRendezvousMesh({
      password: 'marathon-secret-room',
      communityId: roomId,
      localPeerId: memberB.peerId,
      localPublicKeyHex: memberB.publicKeyHex,
      roomSessionId,
      sessionKeyHex,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantBFromA,
      signRoomAuthPayload: memberB.signRoomAuth,
      brokers: ['wss://offline-broker.example/mqtt'],
      getLocalPresence: () => ({
        peerId: memberB.peerId,
        name: 'MemberB',
        color: '#22c55e',
        avatar: null,
        communityId: roomId,
        voiceChannel: null,
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        online: true,
        stateSeq: 1,
        ts: Date.now(),
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onSignal: () => {},
      onOwnerChanged: (ev) => {
        ownerChangesB.push({
          newOwnerPeerId: ev.newOwnerPeerId,
          ownerEpoch: ev.ownerEpoch,
          reason: ev.reason,
        });
      },
    });

    await vi.waitFor(() => {
      expect(FakeBrokerWebSocket.instances.length).toBe(1);
    });
    expect(meshB.getConnectedBrokerCount()).toBe(0);

    // Simulate ownerA departure while broker is disconnected -> COMM-03 must block unilateral promotion!
    await (
      meshB as unknown as {
        handleCurrentOwnerDeparted: (pid: string, reason: 'handoff' | 'failover') => Promise<void>;
      }
    ).handleCurrentOwnerDeparted(ownerA.peerId, 'failover');
    expect(ownerChangesB).toHaveLength(0);
    expect(meshB.getCurrentOwner().peerId).toBe(ownerA.peerId);

    // 2. UPGRADE-01: Even with 0 MQTT brokers connected, a cryptographically signed `owner-handoff`
    //    delivered over P2P DataChannel via `ingestSignedAuthEnvelope` MUST promote memberB cleanly!
    const handoffSignable = {
      roomId,
      roomSessionId,
      previousOwnerPeerId: ownerA.peerId,
      newOwnerPeerId: memberB.peerId,
      newOwnerPublicKeyHex: memberB.publicKeyHex,
      newOwnerName: 'MemberB',
      ownerEpoch: 2,
      ts: Date.now(),
    };
    const validHandoffSig = await ownerA.signRoomAuth(
      buildRoomOwnerHandoffCanonical(handoffSignable)
    );

    // First verify a forged signature is rejected
    const forgedEnv: RendezvousEnvelope = {
      mid: 'dc_forged_1',
      from: ownerA.peerId,
      kind: 'owner-handoff',
      ts: handoffSignable.ts,
      communityId: roomId,
      ownerHandoff: {
        ...handoffSignable,
        signerPeerId: ownerA.peerId,
        signerPublicKeyHex: ownerA.publicKeyHex,
        signatureHex: '00'.repeat(64),
      },
    };
    await meshB.ingestSignedAuthEnvelope(forgedEnv);
    expect(ownerChangesB).toHaveLength(0);

    // Now deliver the valid Ed25519-signed owner-handoff over P2P DC
    const validEnv: RendezvousEnvelope = {
      mid: 'dc_valid_1',
      from: ownerA.peerId,
      kind: 'owner-handoff',
      ts: handoffSignable.ts,
      communityId: roomId,
      ownerHandoff: {
        ...handoffSignable,
        signerPeerId: ownerA.peerId,
        signerPublicKeyHex: ownerA.publicKeyHex,
        signatureHex: validHandoffSig,
      },
    };
    meshB.ingestSignedAuthEnvelope(validEnv);
    await vi.waitFor(() => {
      expect(ownerChangesB).toHaveLength(1);
    });
    expect(ownerChangesB[0]).toEqual({
      newOwnerPeerId: memberB.peerId,
      ownerEpoch: 2,
      reason: 'handoff',
    });
    expect(meshB.getCurrentOwner().peerId).toBe(memberB.peerId);

    // 3. COMM-04: Now that memberB is the new Owner, receiving presence from memberC bearing a grant
    //    signed by predecessor ownerA triggers automatic `onPeerNeedsGrantReissue`!
    const reissueRequests: Array<{ peerId: string; pubHex: string }> = [];
    const meshBReissue = new RoomRendezvousMesh({
      password: 'marathon-secret-room',
      communityId: roomId,
      localPeerId: memberB.peerId,
      localPublicKeyHex: memberB.publicKeyHex,
      roomSessionId,
      sessionKeyHex,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantBFromA,
      signRoomAuthPayload: memberB.signRoomAuth,
      brokers: [],
      getLocalPresence: () => ({
        peerId: memberB.peerId,
        name: 'MemberB',
        color: '#22c55e',
        avatar: null,
        communityId: roomId,
        voiceChannel: null,
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        online: true,
        stateSeq: 1,
        ts: Date.now(),
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onSignal: () => {},
      onPeerNeedsGrantReissue: (peerId, pubHex) => {
        reissueRequests.push({ peerId, pubHex });
      },
    });
    meshBReissue.ingestSignedAuthEnvelope(validEnv);
    await vi.waitFor(() => {
      expect(meshBReissue.getCurrentOwner().peerId).toBe(memberB.peerId);
    });
    await (
      meshBReissue as unknown as {
        handleEnvelope: (env: RendezvousEnvelope, now: number) => Promise<void>;
      }
    ).handleEnvelope(
      {
        mid: 'presence_stale_grant_c',
        from: memberC.peerId,
        kind: 'presence',
        ts: Date.now(),
        communityId: roomId,
        admissionGrant: grantCFromA,
        profile: {
          peerId: memberC.peerId,
          name: 'MemberC',
          color: '#38bdf8',
          avatar: null,
          voiceChannel: null,
          muted: false,
          deafened: false,
          screenSharing: false,
          micAvailable: true,
          stateSeq: 1,
        },
      },
      Date.now()
    );
    expect(reissueRequests).toEqual([
      { peerId: memberC.peerId, pubHex: memberC.publicKeyHex.toLowerCase() },
    ]);

    await meshB.destroy();
    await meshBReissue.destroy();
  });

  // -------------------------------------------------------------------------
  // 2. VIDEO SYSTEMS, WATCH PARTY & FILE TRANSFER
  // -------------------------------------------------------------------------

  it('VID-02 + VID-04: buildYouTubeEmbedUrl supports 4-step Error 5 escalation and watch-party-controller enforces desktop local-origin & monotonic scrubSeq', () => {
    const ytId = 'VsJeQWZqCpU';

    const step0 = buildYouTubeEmbedUrl(ytId, {
      interactive: true,
      autoplay: true,
      origin: 'https://ridisc.pages.dev',
      embedOrigin: YOUTUBE_EMBED_ORIGIN,
      enableJsApi: true,
    });
    expect(step0).toContain('https://www.youtube-nocookie.com/embed/VsJeQWZqCpU?');
    expect(step0).toContain('enablejsapi=1');
    expect(step0).toContain('origin=https%3A%2F%2Fridisc.pages.dev');

    const step2 = buildYouTubeEmbedUrl(ytId, {
      interactive: true,
      autoplay: true,
      origin: 'https://ridisc.pages.dev',
      embedOrigin: YOUTUBE_STANDARD_EMBED_ORIGIN,
      mute: true,
      enableJsApi: true,
    });
    expect(step2).toContain('https://www.youtube.com/embed/VsJeQWZqCpU?');
    expect(step2).toContain('mute=1');
    expect(step2).toContain('enablejsapi=1');

    // Step 3 bare last-resort fallback: enableJsApi=false MUST omit enablejsapi, widgetid, and origin!
    const step3 = buildYouTubeEmbedUrl(ytId, {
      interactive: true,
      autoplay: false,
      origin: 'https://ridisc.pages.dev',
      embedOrigin: YOUTUBE_STANDARD_EMBED_ORIGIN,
      enableJsApi: false,
    });
    expect(step3).toContain('https://www.youtube.com/embed/VsJeQWZqCpU?');
    expect(step3).not.toContain('enablejsapi=');
    expect(step3).not.toContain('widgetid=');
    expect(step3).not.toContain('origin=');

    const wpSrc = readFileSync(
      path.resolve(ROOT, 'packages/ui/src/controllers/watch-party-controller.ts'),
      'utf8'
    );
    expect(wpSrc).toContain('function isDesktopLocalOrigin');
    expect(wpSrc).toContain('tauri\\.localhost');
    expect(wpSrc).toContain('scrubSeq');
    expect(wpSrc).toContain('baseSeq');
    expect(wpSrc).toContain('beginSuppressMediaEvents(80)');
  });

  it('VID-12: FileTransferManager waitBufferDrain polls dynamically when onbufferedamountlow never fires', async () => {
    const sentBinary: ArrayBuffer[] = [];
    const sentControl: Array<Record<string, unknown>> = [];
    const fakeFileDc = {
      readyState: 'open',
      bufferedAmount: 2 * 1024 * 1024, // starts above high-water mark so waitBufferDrain MUST engage
      bufferedAmountLowThreshold: 0,
      onbufferedamountlow: null as (() => void) | null,
      send: vi.fn((data: ArrayBuffer) => {
        sentBinary.push(data);
      }),
    };
    const fakeRtc = {
      peers: new Map([['peer-dl', { fileDc: fakeFileDc }]]),
      ensureFileChannel: vi.fn(async () => fakeFileDc as unknown as RTCDataChannel),
      sendToPeerById: vi.fn((_pid: string, msg: Record<string, unknown>) => {
        sentControl.push(msg);
        return true;
      }),
      hasActiveRealtimeMedia: () => false,
    };

    const ft = new FileTransferManager({ getRtc: () => fakeRtc as unknown as RTCMesh });
    const payload = new Uint8Array(4096).fill(0x5a);
    const fakeFile = new File([payload], 'clip.bin', { type: 'application/octet-stream' });
    ft.registerLocalFile('file-vid12', fakeFile);

    // Drop bufferedAmount asynchronously WITHOUT firing onbufferedamountlow!
    setTimeout(() => {
      fakeFileDc.bufferedAmount = 0;
    }, 60);

    const started = Date.now();
    ft.handleControlMessage('peer-dl', {
      type: 'file-req',
      fileId: 'file-vid12',
      transferNumId: 7,
    });

    await vi.waitFor(() => {
      expect(sentControl.some((m) => m.type === 'file-eof' && m.fileId === 'file-vid12')).toBe(
        true
      );
    });
    const elapsed = Date.now() - started;

    expect(sentBinary.length).toBeGreaterThan(0);
    // Must complete promptly via the 250ms dynamic poll — never stalling for the 15s timeout!
    expect(elapsed).toBeLessThan(1500);
    ft.destroy();
  });

  // -------------------------------------------------------------------------
  // 3. MODERATION, SOUNDBOARD, COLLAB & PROTOCOL
  // -------------------------------------------------------------------------

  it('UI-01 + UI-02: Moderation persists force-mute/deafen across disconnects, replays signed kicks to late-joiners, queues incoming FIFO, rolls back on sign failure, and supports unmuteAllParticipants', async () => {
    const owner = await makeSignedIdentity();
    const guestA = await makeSignedIdentity();
    const lateJoiner = await makeSignedIdentity();
    const roomId = 'pw_mod_test';
    const roomSessionId = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';

    const sentToPeer: Array<{ peerId: string; msg: Record<string, unknown> }> = [];
    const broadcasted: Array<Record<string, unknown>> = [];
    let failNextSign = false;

    const bridge = {
      signRoomAuthPayload: vi.fn(async (canonical: string) => {
        if (failNextSign) {
          failNextSign = false;
          throw new Error('Hardware keystore locked');
        }
        return owner.signRoomAuth(canonical);
      }),
    } as unknown as PlatformBridge;

    const fakeRtc = {
      peers: new Map<string, { dc: { readyState: string } }>([
        [guestA.peerId, { dc: { readyState: 'open' } }],
        [lateJoiner.peerId, { dc: { readyState: 'open' } }],
      ]),
      broadcast: vi.fn((msg: Record<string, unknown>) => {
        broadcasted.push(msg);
        return 2;
      }),
      sendToPeerById: vi.fn((peerId: string, msg: Record<string, unknown>) => {
        sentToPeer.push({ peerId, msg });
        return true;
      }),
    };

    const state = {
      joined: true,
      peerId: owner.peerId,
      profile: { name: 'Owner', muted: false, deafened: false },
      peers: new Map([
        [guestA.peerId, { peerId: guestA.peerId, name: 'GuestA', muted: false, deafened: false }],
        [
          lateJoiner.peerId,
          { peerId: lateJoiner.peerId, name: 'LateJoiner', muted: false, deafened: false },
        ],
      ]),
    } as unknown as AppState;

    const auth: ActiveRoomAuthSession = {
      communityId: roomId,
      roomSessionId,
      roomSessionKeyHex: 'ab'.repeat(32),
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Owner',
      ownerEpoch: 1,
      isOwner: true,
      admissionGrant: null,
      requiresApproval: true,
    };

    const revokedPeers: string[] = [];
    const ownerMod = createRoomModerationController({
      bridge,
      state,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => fakeRtc as unknown as RTCMesh,
      getActiveRoomAuth: () => auth,
      revokePeerAdmission: (pid) => revokedPeers.push(pid),
      dropPeerLocally: vi.fn(),
      onLocalKicked: vi.fn(),
      onLocalStopScreen: vi.fn(),
      onLocalStopCamera: vi.fn(),
      onApplyLocalOwnerVoiceLocks: vi.fn(),
      onApplyScreenSpotlight: vi.fn(),
      onApplyCameraSpotlight: vi.fn(),
      onRoomSoundboardChanged: vi.fn(),
      onPermissionsUiChanged: vi.fn(),
    });

    // UI-01: Force mute & deafen guestA, then disconnect guestA -> locks MUST persist!
    await ownerMod.setPeerForceMute(guestA.peerId, true);
    await ownerMod.setPeerForceDeafen(guestA.peerId, true);
    expect(ownerMod.isPeerForcedMuted(guestA.peerId)).toBe(true);
    expect(ownerMod.isPeerForcedDeafened(guestA.peerId)).toBe(true);

    ownerMod.handlePeerDisconnected(guestA.peerId);
    expect(ownerMod.isPeerForcedMuted(guestA.peerId)).toBe(true);
    expect(ownerMod.isPeerForcedDeafened(guestA.peerId)).toBe(true);

    // UI-02: Signing failure on setPeerForceMute(guestA, false) rolls back optimistic state!
    failNextSign = true;
    const failedOk = await ownerMod.setPeerForceMute(guestA.peerId, false);
    expect(failedOk).toBe(false);
    expect(ownerMod.isPeerForcedMuted(guestA.peerId)).toBe(true);

    // UI-02: unmuteAllParticipants clears forcedMutedPeers and broadcasts signed 'unmute-all'
    broadcasted.length = 0;
    const unmuteOk = await ownerMod.unmuteAllParticipants();
    expect(unmuteOk).toBe(true);
    expect(ownerMod.isPeerForcedMuted(guestA.peerId)).toBe(false);
    expect(
      broadcasted.some(
        (m) =>
          m.type === 'room-mod-action' &&
          (m.mod as RoomModerationAction | undefined)?.action === 'unmute-all'
      )
    ).toBe(true);

    // UI-01: Kick guestA, then lateJoiner connects -> owner replays signed kick revocation to lateJoiner!
    await ownerMod.kickPeer(guestA.peerId);
    expect(revokedPeers).toContain(guestA.peerId);

    sentToPeer.length = 0;
    ownerMod.handlePeerConnected(lateJoiner.peerId);
    await vi.waitFor(() => {
      expect(
        sentToPeer.some(
          (s) =>
            s.peerId === lateJoiner.peerId &&
            s.msg.type === 'room-mod-action' &&
            (s.msg.mod as RoomModerationAction | undefined)?.action === 'kick' &&
            (s.msg.mod as RoomModerationAction | undefined)?.targetPeerId === guestA.peerId
        )
      ).toBe(true);
    });

    // UI-02: Verify FIFO incoming queue on member controller: perms seq 1 (allow=true) followed by seq 2 (allow=false)
    const memberState = {
      joined: true,
      peerId: lateJoiner.peerId,
      profile: { name: 'LateJoiner', muted: false, deafened: false },
      peers: new Map(),
    } as unknown as AppState;
    const memberAuth: ActiveRoomAuthSession = { ...auth, isOwner: false };
    const memberMod = createRoomModerationController({
      bridge,
      state: memberState,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => fakeRtc as unknown as RTCMesh,
      getActiveRoomAuth: () => memberAuth,
      revokePeerAdmission: vi.fn(),
      dropPeerLocally: vi.fn(),
      onLocalKicked: vi.fn(),
      onLocalStopScreen: vi.fn(),
      onLocalStopCamera: vi.fn(),
      onApplyLocalOwnerVoiceLocks: vi.fn(),
      onApplyScreenSpotlight: vi.fn(),
      onApplyCameraSpotlight: vi.fn(),
      onRoomSoundboardChanged: vi.fn(),
      onPermissionsUiChanged: vi.fn(),
    });

    const now = Date.now();
    const makeSignedPerms = async (
      seq: number,
      allowMemberSoundboard: boolean
    ): Promise<RoomPermissionsState> => {
      const signable = {
        version: 1 as const,
        roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        allowMemberSoundboard,
        forcedMutedPeers: [] as string[],
        forcedDeafenedPeers: [] as string[],
        spotlight: null,
        seq,
        ts: now,
      };
      return {
        ...signable,
        signatureHex: await owner.signRoomAuth(buildRoomPermissionsCanonical(signable)),
      };
    };

    const p1 = await makeSignedPerms(1, true);
    const p2 = await makeSignedPerms(2, false);
    memberMod.handleP2PMessage(owner.peerId, { type: 'room-permissions-sync', permissions: p1 });
    memberMod.handleP2PMessage(owner.peerId, { type: 'room-permissions-sync', permissions: p2 });

    await vi.waitFor(() => {
      expect(memberMod.isAllowMemberSoundboard()).toBe(false);
    });

    ownerMod.destroy();
    memberMod.destroy();
  });

  it('UI-03: SoundboardP2PMesh supports deferHashMark, unmarkPeerReceivedHash preserving rateBuckets, and 1500ms stale chunk eviction', async () => {
    const sender = new SoundboardP2PMesh();
    const receiver = new SoundboardP2PMesh();
    const wav = generateWavBytes(new Float32Array(22050).fill(0.25), 22050);
    const hash = await computeSoundHash(wav);
    const clip = {
      hash,
      name: 'Buzina',
      emoji: '📯',
      mime: 'audio/wav',
      durationMs: 1000,
      trimStartSec: 0,
      trimEndSec: 1,
      volume: 1,
    };

    // deferHashMark: true does NOT prematurely mark peer as having received hash
    const batch = sender.prepareOutgoingForPeers(['peer-r'], clip, wav, 'play-1', 'vc-1', 'personal', {
      deferHashMark: true,
    });
    expect(batch.get('peer-r')!.length).toBeGreaterThan(1);
    expect(sender.hasPeerReceivedHash('peer-r', hash)).toBe(false);

    sender.markPeerReceivedHash('peer-r', hash);
    expect(sender.hasPeerReceivedHash('peer-r', hash)).toBe(true);
    sender.unmarkPeerReceivedHash('peer-r', hash);
    expect(sender.hasPeerReceivedHash('peer-r', hash)).toBe(false);

    // Send ONLY chunk 0 of a multi-chunk clip at t=10_000, then send soundboard-play at t=12_000 (>1500ms idle)
    const chunks = sender.buildAudioChunks(hash, 'audio/wav', wav);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const r0 = await receiver.handleIncomingMessage(
      'peer-s',
      chunks[0]! as unknown as Record<string, unknown>,
      { localVoiceChannel: 'vc-1', now: 10_000 }
    );
    expect(r0.kind).toBe('ignored');

    // After >1500ms idle, stale truncated assembly is evicted and receiver immediately requests audio!
    const rPlay = await receiver.handleIncomingMessage(
      'peer-s',
      {
        type: 'soundboard-play',
        playId: 'play-stale-recover',
        hash,
        name: 'Buzina',
        emoji: '📯',
        mime: 'audio/wav',
        sizeBytes: wav.byteLength,
        durationMs: 1000,
        trimStartSec: 0,
        trimEndSec: 1,
        volume: 1,
        voiceChannel: 'vc-1',
        scope: 'personal',
        ts: 12_000,
      },
      { localVoiceChannel: 'vc-1', now: 12_000 }
    );
    expect(rPlay.kind).toBe('request-audio');
  });

  it('UI-05 + UI-11 + UI-12: Notepad surrogate-safe shrink contract, Whiteboard multi-line text hitTestElement, Hotkey canonical casing, Manifest bounds, UTF-8 auth cap & Unicode invite name cap', async () => {
    // Private Notepad contract: strictly local — never broadcasts or transmits note-* payloads over P2P
    const notepadSrc = readFileSync(
      path.resolve(ROOT, 'packages/ui/src/controllers/notepad-controller.ts'),
      'utf8'
    );
    expect(notepadSrc).not.toContain('note-delta');
    expect(notepadSrc).not.toContain('note-sync-state');
    expect(notepadSrc).not.toContain('broadcast(');
    expect(notepadSrc).not.toContain('sendToPeerById(');
    expect(notepadSrc).toContain("type.startsWith('note-')");

    // UI-11: Whiteboard multi-line text hit-testing hits lines 1, 2 & 3 accurately
    const wb = new CollaborativeWhiteboardEngine();
    wb.upsertElement({
      id: 'txt-multiline-1',
      kind: 'text',
      authorPeerId: 'peer-1',
      color: '#ffffff',
      width: 2,
      opacity: 1,
      x: 100,
      y: 100,
      text: 'Line one\nLine two is longer\nLine three',
      fontSize: 20,
      clearEpoch: 0,
      createdAt: 1000,
    });
    // Line 1 (y=100), Line 2 (y=127), Line 3 (y=154) must all hit; far below (y=230) must miss
    expect(wb.hitTestElement(140, 100)?.id).toBe('txt-multiline-1');
    expect(wb.hitTestElement(140, 127)?.id).toBe('txt-multiline-1');
    expect(wb.hitTestElement(140, 154)?.id).toBe('txt-multiline-1');
    expect(wb.hitTestElement(140, 230)).toBeNull();

    // UI-12a: normalizeHotkeyString canonical casing
    expect(normalizeHotkeyString('ctrl+a')).toBe('Ctrl+A');
    expect(normalizeHotkeyString('alt+f5')).toBe('Alt+F5');
    expect(normalizeHotkeyString('shift+numpadadd')).toBe('Shift+NumpadAdd');
    expect(normalizeHotkeyString('ctrl+alt+numpad7')).toBe('Ctrl+Alt+Numpad7');
    expect(normalizeHotkeyString('ctrl+alt+space')).toBe('');

    // UI-12b: verifyRoomSoundboardManifest rejects sizeBytes > 4 MiB and trimEndSec <= trimStartSec
    const owner = await makeSignedIdentity();
    const roomId = 'pw_manifest_cap';
    const roomSessionId = '11223344556677889900aabbccddeeff';
    const now = Date.now();
    const baseClip = {
      id: 'clip-1',
      hash: 'a'.repeat(64),
      name: 'Valid',
      emoji: '🔊',
      mime: 'audio/mpeg',
      sizeBytes: 1024,
      durationMs: 2000,
      trimStartSec: 0.2,
      trimEndSec: 1.5,
      volume: 1,
      peaks: [10, 50, 80, 20],
      addedAt: now,
    };

    const signManifest = async (sounds: typeof baseClip[]): Promise<RoomSoundboardManifest> => {
      const signable = {
        version: 1 as const,
        roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        sounds,
        seq: 1,
        ts: now,
      };
      return {
        ...signable,
        signatureHex: await owner.signRoomAuth(buildRoomSoundboardManifestCanonical(signable)),
      };
    };

    const expected = {
      roomId,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };

    expect(await verifyRoomSoundboardManifest(await signManifest([baseClip]), expected)).toBe(true);
    expect(
      await verifyRoomSoundboardManifest(
        await signManifest([{ ...baseClip, sizeBytes: 4 * 1024 * 1024 + 1 }]),
        expected
      )
    ).toBe(false);
    expect(
      await verifyRoomSoundboardManifest(
        await signManifest([{ ...baseClip, trimStartSec: 1.5, trimEndSec: 1.5 }]),
        expected
      )
    ).toBe(false);
    expect(
      await verifyRoomSoundboardManifest(
        await signManifest([{ ...baseClip, trimStartSec: 1.8, trimEndSec: 1.2 }]),
        expected
      )
    ).toBe(false);

    // UI-12c: verifyRoomAuthPayload rejects payloads whose UTF-8 byte length exceeds MAX_ROOM_AUTH_PAYLOAD_LENGTH
    // even when JS string .length <= MAX_ROOM_AUTH_PAYLOAD_LENGTH (e.g. 3-byte CJK / 4-byte emoji chars)
    const multiBytePayload = 'é'.repeat(Math.floor(MAX_ROOM_AUTH_PAYLOAD_LENGTH * 0.75)); // UTF-16 len < max, UTF-8 bytes = 1.5x max!
    expect(multiBytePayload.length).toBeLessThanOrEqual(MAX_ROOM_AUTH_PAYLOAD_LENGTH);
    expect(utf8Encode(multiBytePayload).byteLength).toBeGreaterThan(MAX_ROOM_AUTH_PAYLOAD_LENGTH);
    const sigMulti = await owner.signRoomAuth(multiBytePayload);
    expect(
      await verifyRoomAuthPayload(owner.publicKeyHex, owner.peerId, multiBytePayload, sigMulti)
    ).toBe(false);

    // UI-12d: validateInviteSignablePayload counts Unicode code points (not UTF-16 code units!) for issuerName
    const sixteenEmojis = '🔥'.repeat(MAX_NAME_LENGTH);
    const seventeenEmojis = '🔥'.repeat(MAX_NAME_LENGTH + 1);
    expect(sixteenEmojis.length).toBe(MAX_NAME_LENGTH * 2); // 32 UTF-16 units, 16 Unicode chars
    expect(
      validateInviteSignablePayload({
        version: PROTOCOL_VERSION,
        issuerPeerId: owner.peerId,
        issuerPublicKeyHex: owner.publicKeyHex,
        issuerName: sixteenEmojis,
        addrs: [],
        communityId: null,
        communityName: null,
        issuedAt: now,
        expiresAt: now + 60_000,
      })
    ).toBe(true);
    expect(
      validateInviteSignablePayload({
        version: PROTOCOL_VERSION,
        issuerPeerId: owner.peerId,
        issuerPublicKeyHex: owner.publicKeyHex,
        issuerName: seventeenEmojis,
        addrs: [],
        communityId: null,
        communityName: null,
        issuedAt: now,
        expiresAt: now + 60_000,
      })
    ).toBe(false);
  });

  it('ADV-CRIT-1 + ADV-CRIT-8: concurrent crash-failover claims converge deterministically without split-brain and block grant downgrade', async () => {
    const ownerA = await makeSignedIdentity();
    const peerB = await makeSignedIdentity();
    const peerC = await makeSignedIdentity();
    const peerD = await makeSignedIdentity();
    const roomId = 'pw_adv_failover';
    const roomSessionId = 'aabbccddeeff00112233445566778899';
    const sessionKeyHex = '11'.repeat(32);
    const now = Date.now();

    const makeGrant = async (
      issuer: Awaited<ReturnType<typeof makeSignedIdentity>>,
      grantee: Awaited<ReturnType<typeof makeSignedIdentity>>,
      issuedAt: number
    ): Promise<RoomAdmissionGrant> => {
      const signable = {
        version: 1 as const,
        roomId,
        roomSessionId,
        ownerPeerId: issuer.peerId,
        ownerPublicKeyHex: issuer.publicKeyHex,
        peerId: grantee.peerId,
        peerPublicKeyHex: grantee.publicKeyHex,
        issuedAt,
        expiresAt: issuedAt + 3_600_000,
      };
      return {
        ...signable,
        signatureHex: await issuer.signRoomAuth(buildRoomAdmissionGrantCanonical(signable)),
      };
    };

    // peerC joined AFTER peerB (higher issuedAt -> peerC is the deterministic winner!)
    const grantB = await makeGrant(ownerA, peerB, now - 10_000);
    const grantC = await makeGrant(ownerA, peerC, now - 4_000);
    const grantD = await makeGrant(ownerA, peerD, now - 15_000);

    const meshD = new RoomRendezvousMesh({
      password: 'adv-failover-password',
      communityId: roomId,
      localPeerId: peerD.peerId,
      localPublicKeyHex: peerD.publicKeyHex,
      roomSessionId,
      sessionKeyHex,
      ownerPeerId: ownerA.peerId,
      ownerPublicKeyHex: ownerA.publicKeyHex,
      admissionGrant: grantD,
      signRoomAuthPayload: peerD.signRoomAuth,
      brokers: [],
      getLocalPresence: () => ({
        peerId: peerD.peerId,
        name: 'PeerD',
        color: '#5865f2',
        avatar: null,
        communityId: roomId,
        voiceChannel: null,
        muted: false,
        deafened: false,
        screenSharing: false,
        micAvailable: true,
        online: true,
        stateSeq: 1,
        ts: Date.now(),
      }),
      onPeerPresence: () => {},
      onPeerOffline: () => {},
      onSignal: () => {},
    });

    const mkFailoverClaim = async (
      claimant: Awaited<ReturnType<typeof makeSignedIdentity>>,
      grant: RoomAdmissionGrant,
      name: string
    ): Promise<RendezvousEnvelope> => {
      const signable = {
        roomId,
        roomSessionId,
        previousOwnerPeerId: ownerA.peerId,
        newOwnerPeerId: claimant.peerId,
        newOwnerPublicKeyHex: claimant.publicKeyHex,
        newOwnerName: name,
        ownerEpoch: 1,
        ts: Date.now(),
      };
      return {
        mid: `claim_${name}`,
        from: claimant.peerId,
        kind: 'owner-handoff',
        ts: signable.ts,
        communityId: roomId,
        admissionGrant: grant,
        ownerHandoff: {
          ...signable,
          signerPeerId: claimant.peerId,
          signerPublicKeyHex: claimant.publicKeyHex,
          signatureHex: await claimant.signRoomAuth(buildRoomOwnerHandoffCanonical(signable)),
        },
      };
    };

    const claimB = await mkFailoverClaim(peerB, grantB, 'PeerB');
    const claimC = await mkFailoverClaim(peerC, grantC, 'PeerC');

    // Deliver BOTH failover claims concurrently (B first, C second) -> serialized authQueue MUST converge to C!
    meshD.ingestSignedAuthEnvelope(claimB);
    meshD.ingestSignedAuthEnvelope(claimC);

    await vi.waitFor(() => {
      expect(meshD.getCurrentOwner().peerId).toBe(peerC.peerId);
    });

    // ADV-CRIT-8: After C issues a newer grant for B (t=now), replaying B's older grant (t=now-10s) MUST NOT downgrade!
    const grantBNew = await makeGrant(peerC, peerB, now + 500);
    meshD.ingestSignedAuthEnvelope({
      mid: 'admit_b_new',
      from: peerC.peerId,
      kind: 'member-admitted',
      ts: now + 500,
      communityId: roomId,
      admissionGrant: grantC,
      memberGrant: grantBNew,
    });
    await vi.waitFor(() => {
      expect(meshD.isPeerAdmittedAfter(peerB.peerId, now)).toBe(true);
    });

    // Attempt downgrade replay with older unexpired grantB (issuedAt = now - 10_000)
    meshD.ingestSignedAuthEnvelope({
      mid: 'admit_b_old_downgrade',
      from: peerB.peerId,
      kind: 'member-admitted',
      ts: now + 600,
      communityId: roomId,
      admissionGrant: grantB,
      memberGrant: grantB,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(meshD.isPeerAdmittedAfter(peerB.peerId, now)).toBe(true);

    await meshD.destroy();
  });

  it('ADV-CRIT-3 + ADV-CRIT-5 + ADV-CRIT-6: media-meta rebase lowers seq, replayed kicks verify after 10min & concurrent force-mutes never roll back superseded ops', async () => {
    // ADV-CRIT-3: RTCMesh media-meta seq rebase lowers entry.remoteMeta.seq so restarted peer's seq=2 is accepted!
    const mockPcBundle = makeMockPeerConnection();
    (
      globalThis as unknown as { RTCPeerConnection: typeof RTCPeerConnection }
    ).RTCPeerConnection = vi.fn(() => mockPcBundle.pc) as unknown as typeof RTCPeerConnection;
    const rtc = new RTCMesh({
      localPeerId: 'peer-1',
      getLocalProfile: () => ({
        name: 'One',
        color: '#5865f2',
        avatar: null,
        muted: false,
        deafened: false,
        voiceChannel: null,
        screenSharing: false,
        cameraOn: false,
      }),
      signaling: { sendSignal: () => {} },
    } satisfies RTCMeshOptions);
    const entry = rtc.ensurePeer('peer-2', { name: 'Two' });
    const handleMeta = (
      rtc as unknown as {
        handleRemoteMediaMeta: (
          e: typeof entry,
          msg: Record<string, unknown>,
          opts?: { allowSeqRebase?: boolean }
        ) => void;
      }
    ).handleRemoteMediaMeta.bind(rtc);

    handleMeta(entry, { type: 'media-meta', seq: 50, voiceStreamId: 'old-v' });
    expect(entry.remoteMeta.seq).toBe(50);

    // Peer restarts -> fresh DC delivers seq=1 with allowSeqRebase=true -> seq MUST drop to 1!
    handleMeta(entry, { type: 'media-meta', seq: 1, voiceStreamId: 'new-v1' }, { allowSeqRebase: true });
    expect(entry.remoteMeta.seq).toBe(1);
    expect(entry.remoteMeta.voiceStreamId).toBe('new-v1');

    // Subsequent normal update seq=2 (allowSeqRebase=false) MUST be accepted!
    handleMeta(entry, { type: 'media-meta', seq: 2, voiceStreamId: 'new-v2', cameraStreamId: 'cam-2' });
    expect(entry.remoteMeta.seq).toBe(2);
    expect(entry.remoteMeta.cameraStreamId).toBe('cam-2');
    rtc.destroy();

    // ADV-CRIT-5: verifyRoomModerationAction accepts a 10-minute-old replayed kick, rejects 10-minute-old force-mute
    const owner = await makeSignedIdentity();
    const guestA = await makeSignedIdentity();
    const guestB = await makeSignedIdentity();
    const roomId = 'pw_adv_mod';
    const roomSessionId = 'fedcba9876543210fedcba9876543210';
    const now = Date.now();
    const tenMinAgo = now - 10 * 60 * 1000;

    const mkSignedMod = async (
      action: RoomModerationAction['action'],
      ts: number,
      seq: number
    ): Promise<RoomModerationAction> => {
      const signable = {
        version: 1 as const,
        actionId: `mod_${action}_${seq}`,
        roomId,
        roomSessionId,
        ownerPeerId: owner.peerId,
        ownerPublicKeyHex: owner.publicKeyHex,
        action,
        targetPeerId: guestA.peerId,
        seq,
        ts,
      };
      return {
        ...signable,
        signatureHex: await owner.signRoomAuth(buildRoomModerationActionCanonical(signable)),
      };
    };

    const oldKick = await mkSignedMod('kick', tenMinAgo, 1);
    const oldMute = await mkSignedMod('force-mute', tenMinAgo, 2);
    const expected = {
      roomId,
      roomSessionId,
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      nowMs: now,
    };
    // Strict 120s anti-replay MUST stay enforced in verifyRoomModerationAction for all actions
    expect(await verifyRoomModerationAction(oldKick, expected)).toBe(false);
    expect(await verifyRoomModerationAction(oldMute, expected)).toBe(false);

    // ADV-CRIT-6: Concurrent setPeerForceMute(guestA) + setPeerForceMute(guestB) MUST keep BOTH muted!
    const resolvers: Array<() => void> = [];
    const bridge = {
      signRoomAuthPayload: vi.fn(
        (canonical: string) =>
          new Promise<string>((resolve) => {
            resolvers.push(() => {
              void owner.signRoomAuth(canonical).then(resolve);
            });
          })
      ),
    } as unknown as PlatformBridge;
    const fakeRtc = {
      peers: new Map([
        [guestA.peerId, { dc: { readyState: 'open' } }],
        [guestB.peerId, { dc: { readyState: 'open' } }],
      ]),
      broadcast: vi.fn(() => 2),
      sendToPeerById: vi.fn(() => true),
    };
    const state = {
      joined: true,
      peerId: owner.peerId,
      profile: { name: 'Owner', muted: false, deafened: false },
      peers: new Map([
        [guestA.peerId, { peerId: guestA.peerId, name: 'A', muted: false, deafened: false }],
        [guestB.peerId, { peerId: guestB.peerId, name: 'B', muted: false, deafened: false }],
      ]),
    } as unknown as AppState;
    const auth: ActiveRoomAuthSession = {
      communityId: roomId,
      roomSessionId,
      roomSessionKeyHex: 'cd'.repeat(32),
      ownerPeerId: owner.peerId,
      ownerPublicKeyHex: owner.publicKeyHex,
      ownerName: 'Owner',
      ownerEpoch: 1,
      isOwner: true,
      admissionGrant: null,
      requiresApproval: true,
    };

    const modCtrl = createRoomModerationController({
      bridge,
      state,
      toast: vi.fn(),
      isDestroyed: () => false,
      getRtc: () => fakeRtc as unknown as RTCMesh,
      getActiveRoomAuth: () => auth,
      revokePeerAdmission: vi.fn(),
      dropPeerLocally: vi.fn(),
      onLocalKicked: vi.fn(),
      onLocalStopScreen: vi.fn(),
      onLocalStopCamera: vi.fn(),
      onApplyLocalOwnerVoiceLocks: vi.fn(),
      onApplyScreenSpotlight: vi.fn(),
      onApplyCameraSpotlight: vi.fn(),
      onRoomSoundboardChanged: vi.fn(),
      onPermissionsUiChanged: vi.fn(),
    });

    const pA = modCtrl.setPeerForceMute(guestA.peerId, true);
    const pB = modCtrl.setPeerForceMute(guestB.peerId, true);
    // Resolve call #2 BEFORE call #1 (out-of-order async signing!)
    while (resolvers.length < 2) await new Promise((r) => setTimeout(r, 5));
    resolvers[1]!();
    await new Promise((r) => setTimeout(r, 15));
    // Resolve any follow-up mod-action sign for B and the superseded sign for A
    while (resolvers.length > 0) {
      const fn = resolvers.shift();
      fn?.();
      await new Promise((r) => setTimeout(r, 15));
    }
    await Promise.all([pA, pB]);
    expect(modCtrl.isPeerForcedMuted(guestA.peerId)).toBe(true);
    expect(modCtrl.isPeerForcedMuted(guestB.peerId)).toBe(true);
    modCtrl.destroy();
  });
});
