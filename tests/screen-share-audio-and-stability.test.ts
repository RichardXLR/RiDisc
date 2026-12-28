import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RTCMesh, type RTCPeerProfile } from '../packages/core/src/rtc.js';
import { enhanceSdp } from '../packages/core/src/rtc/sdp.js';
import { readUiControllersSource } from './helpers.ts';

const ROOT = resolve(__dirname, '..');

class MockTrack {
  readonly id: string;
  readonly kind: 'audio' | 'video';
  readyState: MediaStreamTrackState = 'live';
  enabled = true;
  private listeners = new Map<string, Set<() => void>>();
  private settings: MediaTrackSettings;

  constructor(kind: 'audio' | 'video', id: string, settings: MediaTrackSettings = {}) {
    this.kind = kind;
    this.id = id;
    this.settings = settings;
  }

  getSettings(): MediaTrackSettings {
    return this.settings;
  }

  addEventListener(type: string, cb: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(cb);
  }

  stop(): void {
    this.readyState = 'ended';
    for (const cb of this.listeners.get('ended') ?? []) cb();
  }
}

class MockMediaStream {
  readonly id: string;
  private tracks: MockTrack[];

  constructor(tracks: MockTrack[] = [], id = `ms_${Math.random().toString(36).slice(2)}`) {
    this.id = id;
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
  addTrack(t: MockTrack): void {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }
  removeTrack(t: MockTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

function makeProfile(peerId: string, patch: Partial<RTCPeerProfile> = {}): RTCPeerProfile {
  return {
    peerId,
    name: peerId,
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voz-1',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
    ...patch,
  };
}

describe('P0 #99/#100 SDP Stereo Preservation for Screen Audio (2nd+ m=audio)', () => {
  it('forces mono only on 1st m=audio (voice) while keeping 2nd m=audio (screen share audio) in stereo', () => {
    const dualAudioSdp = [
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
      'a=rtpmap:96 H264/90000',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'c=IN IP4 0.0.0.0',
      'a=mid:2',
      'a=rtpmap:111 opus/48000/2',
      'a=fmtp:111 minptime=10;useinbandfec=1',
      '',
    ].join('\r\n');

    const enhanced = enhanceSdp(dualAudioSdp, true, false);
    const audioSections = enhanced.split(/(?=m=audio )/).filter((s) => s.startsWith('m=audio '));
    expect(audioSections).toHaveLength(2);

    // 1st m=audio (voice): mono
    expect(audioSections[0]).toContain('stereo=0');
    expect(audioSections[0]).toContain('sprop-stereo=0');
    expect(audioSections[0]).toContain('useinbandfec=0');

    // 2nd m=audio (screen audio): MUST stay stereo!
    expect(audioSections[1]).toContain('stereo=1');
    expect(audioSections[1]).toContain('sprop-stereo=1');
    expect(audioSections[1]).toContain('useinbandfec=0');
  });
});

describe('P0 #99/#100 RTCMesh Glare Recovery, Rollback Guard, SCTP Limit, Immutable MediaStream & Desktop FitScale', () => {
  const origMediaStream = globalThis.MediaStream;
  const origRTCPeerConnection = globalThis.RTCPeerConnection;

  beforeEach(() => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;
  });

  afterEach(() => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = origMediaStream;
    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection =
      origRTCPeerConnection;
  });

  function installFakePc(opts: {
    failFirstRemoteOfferWithInvalidState?: boolean;
    maxMessageSize?: number;
  } = {}) {
    const instances: FakePC[] = [];

    class FakeSender {
      track: MockTrack | null;
      lastParams: Record<string, unknown> | null = null;
      replaceTrack = vi.fn(async (next: MockTrack | null) => {
        this.track = next;
      });
      getParameters = vi.fn(() => ({ encodings: [{}] }));
      setParameters = vi.fn(async (p: Record<string, unknown>) => {
        this.lastParams = p;
      });
      constructor(track: MockTrack) {
        this.track = track;
      }
    }

    class FakePC {
      signalingState: RTCSignalingState = 'stable';
      connectionState: RTCPeerConnectionState = 'connected';
      iceConnectionState: RTCIceConnectionState = 'connected';
      localDescription: RTCSessionDescription | null = null;
      remoteDescription: RTCSessionDescription | null = null;
      sctp = { maxMessageSize: opts.maxMessageSize ?? 65536 };
      rollbackCount = 0;
      transceivers: Array<{
        mid: string | null;
        sender: FakeSender;
        receiver: unknown;
        direction: RTCRtpTransceiverDirection;
        currentDirection: RTCRtpTransceiverDirection | null;
      }> = [];

      constructor() {
        instances.push(this);
      }

      addTrack = vi.fn((track: MockTrack) => {
        const sender = new FakeSender(track);
        this.transceivers.push({
          mid: null,
          sender,
          receiver: {},
          direction: 'sendrecv',
          currentDirection: null,
        });
        return sender;
      });
      removeTrack = vi.fn();
      getTransceivers = vi.fn(() => this.transceivers);
      getReceivers = vi.fn(() => []);
      getSenders = vi.fn(() => this.transceivers.map((t) => t.sender));
      createDataChannel = vi.fn((label: string) => ({
        label,
        readyState: 'open',
        send: vi.fn(),
        close: vi.fn(),
        addEventListener: vi.fn(),
      }));
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }));
      createAnswer = vi.fn(async () => ({ type: 'answer' as const, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }));
      setLocalDescription = vi.fn(async (desc?: RTCSessionDescriptionInit) => {
        if (desc?.type === 'rollback') {
          this.rollbackCount += 1;
          this.signalingState = 'stable';
          return;
        }
        // Assign mids on local description just like Chromium
        this.transceivers.forEach((tr, idx) => {
          if (!tr.mid) tr.mid = String(idx);
        });
        this.localDescription = {
          type: desc?.type ?? 'offer',
          sdp: desc?.sdp ?? '',
          toJSON: () => ({ type: desc?.type ?? 'offer', sdp: desc?.sdp ?? '' }),
        } as RTCSessionDescription;
        this.signalingState = desc?.type === 'offer' ? 'have-local-offer' : 'stable';
      });
      setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
        if (
          opts.failFirstRemoteOfferWithInvalidState &&
          desc.type === 'offer' &&
          this.signalingState === 'have-local-offer'
        ) {
          const err = new Error('Called in wrong state: have-local-offer');
          err.name = 'InvalidStateError';
          throw err;
        }
        this.remoteDescription = desc as RTCSessionDescription;
        this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
      });
      addIceCandidate = vi.fn(async () => {});
      close = vi.fn(() => {
        this.signalingState = 'closed';
      });
    }

    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePC;
    return { instances };
  }

  it('re-offers after polite rollback when local screen tracks remain unnegotiated and emits mids immediately on offer', async () => {
    const { instances } = installFakePc();
    const externalSignals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const dcSent: Array<Record<string, unknown>> = [];

    // localPeerId ('peer-a') < remotePeerId ('peer-b') => polite = true!
    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: {
        sendSignal: (to, data) => {
          externalSignals.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile('peer-a', { screenSharing: true }),
    });

    const entry = mesh.ensurePeer('peer-b', makeProfile('peer-b'));
    const pc = instances[0]!;
    entry.dc = {
      label: 'litecord-data',
      readyState: 'open',
      send: (raw: string) => {
        dcSent.push(JSON.parse(raw) as Record<string, unknown>);
      },
      close: () => {},
    } as unknown as RTCDataChannel;

    // Add local screen video + audio (currentDirection stays null => unnegotiated!)
    const scrStream = new MockMediaStream(
      [
        new MockTrack('video', 'scr-v1', { width: 2560, height: 1440 }),
        new MockTrack('audio', 'scr-a1'),
      ],
      'scr-stream-1'
    ) as unknown as MediaStream;
    mesh.setLocalScreenStream(scrStream, 'ultra');

    // Simulate polite peer currently in have-local-offer when viewer sends an offer (glare!)
    pc.signalingState = 'have-local-offer';
    entry.offerSentAt = Date.now() - 100;

    await mesh.handleSignal('peer-b', {
      type: 'description',
      description: { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' },
    });

    // Wait for queued microtask re-offer
    await new Promise((r) => setTimeout(r, 20));

    const sigDescTypes = dcSent
      .filter((m) => m.type === 'rtc-signal' && (m.data as Record<string, unknown>)?.type === 'description')
      .map((m) => ((m.data as Record<string, unknown>).description as Record<string, unknown>).type);

    // Must answer first, then immediately re-offer so the viewer receives our screen tracks!
    expect(sigDescTypes[0]).toBe('answer');
    expect(sigDescTypes).toContain('offer');

    // Media-meta with negotiated screenVideoMid & screenAudioMid must be emitted immediately on offer/answer
    const metas = dcSent.filter((m) => m.type === 'media-meta');
    expect(metas.some((m) => m.screenVideoMid === '0' && m.screenAudioMid === '1')).toBe(true);

    // Desktop 1440p monitor on 720p-only preset -> encoder fitScale downscales cleanly (2560/1280 = 2.0)
    const videoSender = pc.transceivers[0]!.sender;
    const enc = (videoSender.lastParams?.encodings as Array<{ scaleResolutionDownBy?: number }> | undefined)?.[0];
    expect(enc?.scaleResolutionDownBy).toBeCloseTo(2.0, 2);

    expect(externalSignals.length).toBeGreaterThanOrEqual(0);
    mesh.destroy();
  });

  it('protects a healthy recent mid-call offer (<2500ms) from premature rollback on requestRenegotiate/renegotiate', async () => {
    const { instances } = installFakePc();
    // impolite peer ('peer-z' > 'peer-b')
    const mesh = new RTCMesh({
      localPeerId: 'peer-z',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-z'),
    });

    const entry = mesh.ensurePeer('peer-b', makeProfile('peer-b'));
    const pc = instances[0]!;
    pc.connectionState = 'connected';
    pc.iceConnectionState = 'connected';
    pc.signalingState = 'have-local-offer';
    entry.offerSentAt = Date.now() - 200; // healthy recent offer (< 2500 ms)

    mesh.requestRenegotiate('peer-b');
    await mesh.handleSignal('peer-b', { type: 'renegotiate' });
    await new Promise((r) => setTimeout(r, 15));

    expect(pc.rollbackCount).toBe(0);
    mesh.destroy();
  });

  it('recovers from InvalidStateError glare on setRemoteDescription WITHOUT calling removePeer (call stays alive)', async () => {
    const { instances } = installFakePc({ failFirstRemoteOfferWithInvalidState: true });
    // impolite peer ('peer-z') forced into catch path via have-local-offer when readyForOffer tricked
    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-a'),
    });

    const entry = mesh.ensurePeer('peer-b', makeProfile('peer-b'));
    const pc = instances[0]!;
    pc.remoteDescription = { type: 'offer', sdp: 'v=0\r\n' } as RTCSessionDescription;
    // Simulate race where signalingState becomes have-local-offer right as setRemoteDescription runs
    entry.isSettingRemoteAnswerPending = true;
    pc.signalingState = 'have-local-offer';

    await mesh.handleSignal('peer-b', {
      type: 'description',
      description: { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' },
    });

    // PeerConnection MUST NOT have been destroyed or rebuilt!
    expect(instances).toHaveLength(1);
    expect(mesh.peers.get('peer-b')).toBe(entry);
    expect(pc.rollbackCount).toBe(1);
    mesh.destroy();
  });

  it('falls back to external signaling when serialized SDP exceeds SCTP maxMessageSize', async () => {
    installFakePc({ maxMessageSize: 1024 });
    const externalSignals: Array<{ to: string; data: Record<string, unknown> }> = [];
    const dcSendSpy = vi.fn();

    const mesh = new RTCMesh({
      localPeerId: 'peer-a',
      signaling: {
        sendSignal: (to, data) => {
          externalSignals.push({ to, data });
        },
      },
      getLocalProfile: () => makeProfile('peer-a'),
    });

    const entry = mesh.ensurePeer('peer-b', makeProfile('peer-b'));
    entry.dc = {
      label: 'litecord-data',
      readyState: 'open',
      send: dcSendSpy,
      close: () => {},
    } as unknown as RTCDataChannel;

    externalSignals.length = 0;
    const hugeSdp = 'a=fmtp:111 ' + 'x'.repeat(70_000);
    await (mesh as unknown as {
      sendPeerSignal: (e: unknown, d: Record<string, unknown>) => Promise<void> | void;
    }).sendPeerSignal(entry, { type: 'description', description: { type: 'offer', sdp: hugeSdp } });

    expect(dcSendSpy).not.toHaveBeenCalled();
    expect(externalSignals).toHaveLength(1);
    expect(entry.lastSignalingPath).toBe('rendezvous');
    mesh.destroy();
  });

  it('emits a fresh immutable MediaStream reference whenever screenAudio arrives after screenVideo in handleRemoteTrack', () => {
    const receivedStreams: Array<MediaStream | null> = [];
    const mesh = new RTCMesh({
      localPeerId: 'peer-rx',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-rx'),
      onRemoteScreenStream: (_pid, s) => receivedStreams.push(s),
    });

    const vidTrack = new MockTrack('video', 'scr-vid-1');
    const audTrack = new MockTrack('audio', 'scr-aud-1');
    const incomingStream = new MockMediaStream([vidTrack, audTrack], 'scr-ms-1');

    const fakeEntry = {
      peerId: 'peer-tx',
      pc: { getTransceivers: () => [] },
      profile: makeProfile('peer-tx', { screenSharing: true }),
      remoteMeta: {
        voiceStreamId: 'voice-ms-0',
        screenStreamId: 'scr-ms-1',
        cameraStreamId: null,
        voiceMid: '0',
        screenVideoMid: '1',
        screenAudioMid: '2',
        cameraMid: null,
        screenPreset: 'ultra',
        seq: 1,
      },
      remoteVoiceStream: null as MediaStream | null,
      remoteScreenStream: null as MediaStream | null,
      remoteCameraStream: null as MediaStream | null,
    };

    const callHandleTrack = (mesh as unknown as {
      handleRemoteTrack: (e: unknown, ev: unknown) => void;
    }).handleRemoteTrack.bind(mesh);

    callHandleTrack(fakeEntry, {
      track: vidTrack,
      streams: [incomingStream],
      receiver: {},
      transceiver: { mid: '1' },
    });
    callHandleTrack(fakeEntry, {
      track: audTrack,
      streams: [incomingStream],
      receiver: {},
      transceiver: { mid: '2' },
    });

    expect(receivedStreams).toHaveLength(2);
    // MUST be distinct MediaStream object references (no in-place mutation!)
    expect(receivedStreams[0]).not.toBe(receivedStreams[1]);
    expect(receivedStreams[1]!.getVideoTracks().map((t) => t.id)).toEqual(['scr-vid-1']);
    expect(receivedStreams[1]!.getAudioTracks().map((t) => t.id)).toEqual(['scr-aud-1']);
    mesh.destroy();
  });
});

describe('P0 #99/#100 UI, Native Stream & Windows WASAPI Window-Include Source Guards', () => {
  const appControllerSrc = readUiControllersSource();
  const nativeStreamSrc = readFileSync(
    resolve(ROOT, 'packages/ui/src/controllers/native-screen-stream.ts'),
    'utf8'
  );
  const screenCaptureRs = readFileSync(
    resolve(ROOT, 'apps/desktop/src-tauri/src/screen_capture.rs'),
    'utf8'
  );

  it('never sets suppressLocalAudioPlayback, avoids forced width/height & frameRate.max, excludes monitorTypeSurfaces on Desktop Web, and restricts applyConstraints to browser tab only', () => {
    expect(appControllerSrc).not.toContain('suppressLocalAudioPlayback');
    expect(appControllerSrc).toContain("selfBrowserSurface: 'exclude'");
    expect(appControllerSrc).toContain("monitorTypeSurfaces: 'exclude'");
    expect(appControllerSrc).toMatch(/vSettings\.displaySurface\s*===\s*'browser'/);
    expect(appControllerSrc).toMatch(/fpsOnlyVideoConstraint[\s\S]{0,120}frameRate:\s*\{\s*ideal:\s*preset\.frameRate\s*\}/);
    expect(appControllerSrc).not.toMatch(/fpsOnlyVideoConstraint[\s\S]{0,120}max:\s*preset\.frameRate/);
  });

  it('supports pendingWatchPeerId auto-open, track-signature rebind, AbortError-safe play(), and audio-preserving resyncLiveVideoElement', () => {
    expect(appControllerSrc).toContain('pendingWatchPeerId');
    expect(appControllerSrc).toContain('streamTrackSignature');
    expect(appControllerSrc).toContain('if (!hasActiveAudio)');
    expect(appControllerSrc).toContain('Janela iniciada sem som');
    expect(appControllerSrc).toContain('if (els.screenVideo.srcObject !== boundStream) return;');
    expect(appControllerSrc).toContain('if (vid.srcObject !== boundStream) return;');
    expect(appControllerSrc.match(/if \(errName === 'AbortError'\) return;/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('fixes u32 wrap in native-screen-stream.ts and enforces strict process-isolated WASAPI loopback in screen_capture.rs', () => {
    expect(nativeStreamSrc).toContain('lastSeq !== writtenSeq');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE');
    expect(screenCaptureRs).toContain('select_wasapi_loopback_policy');
    expect(screenCaptureRs).toContain('select_wasapi_window_pid');
    expect(screenCaptureRs).toContain('resolve_window_pid');
    expect(screenCaptureRs).not.toContain('init_legacy_endpoint_loopback_client');
  });
});
