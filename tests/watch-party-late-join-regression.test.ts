import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RTCMesh,
  YOUTUBE_STANDARD_EMBED_ORIGIN,
  buildYouTubeEmbedUrl,
  parseWatchPartyUrl,
  parseYouTubeIframeMessage,
  type RTCPeerProfile,
} from '../packages/core/src/index.js';
import { renderAppTemplate } from '../packages/ui/src/template.js';

class MockMediaStreamTrack {
  kind: 'audio' | 'video';
  id: string;
  readyState: MediaStreamTrackState = 'live';
  contentHint = '';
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

class MockMediaStream {
  id: string;
  private tracks: MockMediaStreamTrack[];

  constructor(tracks: MockMediaStreamTrack[] = [], id = `stream-${Math.random().toString(36).slice(2)}`) {
    this.id = id;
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
}

function makeProfile(peerId: string, overrides: Partial<RTCPeerProfile> = {}): RTCPeerProfile {
  return {
    peerId,
    name: peerId,
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voice-1',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
    ...overrides,
  };
}

describe('Watch Party Late-Join Black Video & Reliability Regressions', () => {
  const origPC = (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const origMS = (globalThis as unknown as { MediaStream?: unknown }).MediaStream;

  afterEach(() => {
    (globalThis as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection = origPC;
    (globalThis as unknown as { MediaStream?: unknown }).MediaStream = origMS;
  });

  it('rescues Watch Party video+audio tracks when late-joiner ontrack fires BEFORE media-meta (even during have-remote-offer)', async () => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;

    const wpVideoTrack = new MockMediaStreamTrack('video', 'wp-vid-1');
    const wpAudioTrack = new MockMediaStreamTrack('audio', 'wp-aud-1');
    const wpStream = new MockMediaStream([wpVideoTrack, wpAudioTrack], 'wp-stream-host');

    const videoReceiver = { track: wpVideoTrack, playoutDelayHint: -1, jitterBufferTarget: -1 };
    const audioReceiver = { track: wpAudioTrack, playoutDelayHint: -1, jitterBufferTarget: -1 };
    const fakeTransceivers = [
      { mid: '1', sender: null, receiver: videoReceiver, direction: 'recvonly', currentDirection: null as string | null },
      { mid: '2', sender: null, receiver: audioReceiver, direction: 'recvonly', currentDirection: null as string | null },
    ];

    let capturedPc: FakePC | null = null;
    class FakePC {
      signalingState = 'have-remote-offer';
      connectionState = 'connected';
      iceConnectionState = 'connected';
      localDescription = null;
      remoteDescription = { type: 'offer', sdp: 'v=0' };
      ontrack: ((ev: unknown) => void) | null = null;
      ondatachannel: ((ev: unknown) => void) | null = null;
      addTrack = vi.fn(() => ({ track: null, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} }));
      removeTrack = vi.fn();
      getTransceivers = vi.fn(() => fakeTransceivers);
      getReceivers = vi.fn(() => [videoReceiver, audioReceiver]);
      getSenders = vi.fn(() => []);
      createDataChannel = vi.fn(() => ({ readyState: 'connecting', send: vi.fn(), close: vi.fn(), addEventListener: vi.fn() }));
      close = vi.fn();
      constructor() {
        capturedPc = this;
      }
    }

    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePC;

    let latestScreen: MediaStream | null = null;
    let latestWp: MediaStream | null = null;

    const viewerMesh = new RTCMesh({
      localPeerId: 'peer-viewer-late',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer-viewer-late'),
      onRemoteScreenStream: (_pid, stream) => {
        latestScreen = stream;
      },
      onRemoteWatchPartyStream: (_pid, stream) => {
        latestWp = stream;
      },
    });

    try {
      const entry = viewerMesh.ensurePeer('peer-host', makeProfile('peer-host'));
      expect(capturedPc).not.toBeNull();

      // 1. Both Watch Party tracks arrive via ontrack BEFORE media-meta arrives!
      capturedPc!.ontrack?.({
        track: wpVideoTrack,
        streams: [wpStream],
        receiver: videoReceiver,
        transceiver: fakeTransceivers[0],
      });
      capturedPc!.ontrack?.({
        track: wpAudioTrack,
        streams: [wpStream],
        receiver: audioReceiver,
        transceiver: fakeTransceivers[1],
      });

      // Before media-meta, video temporarily fell into screen stream
      expect(latestScreen).not.toBeNull();
      expect(latestWp).toBeNull();

      // 2. Host media-meta arrives while signalingState is still have-remote-offer (currentDirection === null)
      await viewerMesh.handleSignal('peer-host', {
        type: 'media-meta',
        seq: 5,
        voiceStreamId: null,
        screenStreamId: null,
        screenAudioStreamId: null,
        cameraStreamId: null,
        watchPartyStreamId: 'wp-stream-host',
        watchPartyAudioStreamId: 'wp-stream-host',
        watchPartyVideoMid: '1',
        watchPartyAudioMid: '2',
      });

      // Screen stream must be cleared AND remoteWatchPartyStream MUST contain BOTH video + audio tracks (not audio-only!)
      expect(latestScreen).toBeNull();
      expect(latestWp).not.toBeNull();
      const wpTracks = (latestWp as unknown as MockMediaStream).getTracks();
      expect(wpTracks.some((t) => t.kind === 'video' && t.id === 'wp-vid-1')).toBe(true);
      expect(wpTracks.some((t) => t.kind === 'audio' && t.id === 'wp-aud-1')).toBe(true);
      expect(videoReceiver.playoutDelayHint).toBe(0);
      expect(audioReceiver.playoutDelayHint).toBe(0);
      expect(entry.remoteWatchPartyStream).not.toBeNull();
    } finally {
      viewerMesh.destroy();
    }
  });

  it('triggers onWatchPartyStreamRequested, onPeerDataChannelOpen, and renegotiates VP8/VP9 when Web host learns Desktop late-joiner has h264Decode=false', async () => {
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = MockMediaStream;

    const sentDcMessages: Array<Record<string, unknown>> = [];
    const sentSignals: Array<Record<string, unknown>> = [];

    class FakeSender {
      track: MockMediaStreamTrack | null;
      replaceTrack = vi.fn(async (next: MockMediaStreamTrack | null) => {
        this.track = next;
      });
      getParameters = vi.fn(() => ({ encodings: [{}] }));
      setParameters = vi.fn(async () => {});
      constructor(track: MockMediaStreamTrack) {
        this.track = track;
      }
    }

    let createdPc: FakePC | null = null;
    const setCodecPrefsMock = vi.fn();

    class FakePC {
      signalingState = 'stable';
      connectionState = 'connected';
      iceConnectionState = 'connected';
      localDescription: { type: string; sdp: string } | null = null;
      remoteDescription = null;
      transceivers: Array<{
        mid: string | null;
        sender: FakeSender;
        receiver: { track: null };
        direction: string;
        currentDirection: string;
        setCodecPreferences: typeof setCodecPrefsMock;
      }> = [];
      ondatachannel: ((ev: unknown) => void) | null = null;
      addTrack = vi.fn((track: MockMediaStreamTrack) => {
        const sender = new FakeSender(track);
        this.transceivers.push({
          mid: String(this.transceivers.length),
          sender,
          receiver: { track: null },
          direction: 'sendrecv',
          currentDirection: 'sendrecv',
          setCodecPreferences: setCodecPrefsMock,
        });
        return sender;
      });
      removeTrack = vi.fn();
      getTransceivers = vi.fn(() => this.transceivers);
      getReceivers = vi.fn(() => []);
      getSenders = vi.fn(() => this.transceivers.map((t) => t.sender));
      createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=rtpmap:96 VP8/90000\r\n' }));
      setLocalDescription = vi.fn(async (desc: { type: string; sdp: string }) => {
        this.localDescription = desc;
      });
      createDataChannel = vi.fn((label: string) => {
        const ch = {
          label,
          readyState: 'connecting',
          onopen: null as (() => void) | null,
          onclose: null as (() => void) | null,
          onmessage: null as ((ev: { data: string }) => void) | null,
          send: vi.fn((raw: string) => {
            try {
              sentDcMessages.push(JSON.parse(raw) as Record<string, unknown>);
            } catch {
              // ignore
            }
          }),
          close: vi.fn(),
          addEventListener: vi.fn(),
        };
        return ch;
      });
      close = vi.fn();
      constructor() {
        createdPc = this;
      }
    }

    (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakePC;

    const requestedByPeers: string[] = [];
    const openedDcPeers: string[] = [];

    const hostMesh = new RTCMesh({
      localPeerId: 'peer-z-host', // > peer-a-viewer => impolite host creates data channels
      preferRoyaltyFreeVideo: false, // Web host defaults to H.264 until remote declares h264Decode=false
      signaling: {
        sendSignal: (_to, data) => {
          sentSignals.push(data);
        },
      },
      getLocalProfile: () => makeProfile('peer-z-host'),
      onWatchPartyStreamRequested: (pid) => requestedByPeers.push(pid),
      onPeerDataChannelOpen: (pid) => openedDcPeers.push(pid),
    });

    try {
      const wpStream = new MockMediaStream(
        [new MockMediaStreamTrack('video', 'host-wp-v'), new MockMediaStreamTrack('audio', 'host-wp-a')],
        'host-wp-stream'
      );
      hostMesh.setLocalWatchPartyStream(wpStream as unknown as MediaStream);

      const entry = hostMesh.ensurePeer('peer-a-viewer', makeProfile('peer-a-viewer'));
      expect(createdPc).not.toBeNull();

      // 1. Simulate DataChannel open -> onPeerDataChannelOpen fires immediately!
      const dc = entry.dc as unknown as {
        readyState: string;
        onopen: (() => void) | null;
        onmessage: ((ev: { data: string }) => void) | null;
      };
      dc.readyState = 'open';
      dc.onopen?.();
      expect(openedDcPeers).toEqual(['peer-a-viewer']);

      // 2. Late joiner sends watch-party-stream-req over DC -> host triggers onWatchPartyStreamRequested + sends fresh media-meta
      dc.onmessage?.({ data: JSON.stringify({ type: 'watch-party-stream-req' }) });
      expect(requestedByPeers).toEqual(['peer-a-viewer']);
      expect(sentDcMessages.some((m) => m.type === 'media-meta' && m.watchPartyStreamId === 'host-wp-stream')).toBe(
        true
      );

      // 3. Desktop WebView2 late joiner announces h264Decode: false -> host MUST renegotiate to VP8/VP9!
      const offersBefore = createdPc!.createOffer.mock.calls.length;
      dc.onmessage?.({
        data: JSON.stringify({
          type: 'media-meta',
          seq: 1,
          h264Decode: false,
        }),
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(createdPc!.createOffer.mock.calls.length).toBeGreaterThan(offersBefore);
      expect(sentDcMessages.some((m) => m.type === 'rtc-signal')).toBe(true);

      // 4. Mid-playback black-screen recovery: viewer sends watch-party-stream-req with forceKeyframe=true
      // -> host MUST trigger fresh renegotiation + onWatchPartyStreamRequested even when transceiver is stable!
      const offersBeforeHeal = createdPc!.createOffer.mock.calls.length;
      dc.onmessage?.({
        data: JSON.stringify({ type: 'watch-party-stream-req', forceKeyframe: true }),
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(createdPc!.createOffer.mock.calls.length).toBeGreaterThan(offersBeforeHeal);
      expect(requestedByPeers).toEqual(['peer-a-viewer', 'peer-a-viewer']);
    } finally {
      hostMesh.destroy();
    }
  });

  it('enforces Watch Party UI & CSS anti-black-screen contracts (double-buffered mounted canvas, contextlost & mid-playback health monitors, COEP credentialless iframe)', () => {
    const wpSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/watch-party-controller.ts'),
      'utf8'
    );
    const collabCss = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/styles/collab-workspace.css'),
      'utf8'
    );
    const masterCss = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/styles/aesthetic-master.css'),
      'utf8'
    );
    const rtcSrc = readFileSync(
      resolve(process.cwd(), 'packages/core/src/rtc.ts'),
      'utf8'
    );

    // Owner mounted double-buffered Canvas bridge: NEVER desynchronized:true (causes D3D11 black frames after a while!)
    expect(wpSrc).not.toContain('desynchronized: true');
    expect(wpSrc).toContain('function computeSafeCaptureSize(');
    expect(wpSrc).toContain('function drawOwnerCaptureFrame(');
    expect(wpSrc).toContain('function startOwnerFramePump(');
    expect(wpSrc).toContain('function pumpOwnerLiveFrameBurst(');
    expect(wpSrc).toContain('function recoverOwnerCaptureCanvas(');
    expect(wpSrc).toContain('function runOwnerCaptureHealthCheck(');
    expect(wpSrc).toContain('function handleStreamRequestedByPeer(');
    expect(wpSrc).toContain("freshCanvas.addEventListener('contextlost'");
    expect(wpSrc).toContain('WP_CAPTURE_FPS = 30');
    expect(collabCss).toContain('.wp-capture-canvas');

    // Owner background keep-alive when panel is minimized (never display:none Chromium decode freeze)
    expect(wpSrc).toContain("els.watchPartyPanel.classList.toggle('wp-panel--bg-capture', keepDecoding)");
    expect(collabCss).toContain('.wp-panel.hidden.wp-panel--bg-capture');

    // Active Watch Party stage must not put full-viewport backdrop-filter over D3D11 hardware video
    expect(masterCss).toContain('.wp-panel:has(#wp-empty:not(.hidden))');

    // Viewer audio-only protection + track signature comparison + initial watchdog + continuous mid-playback health monitor
    expect(wpSrc).toContain('function streamHasLiveVideo(');
    expect(wpSrc).toContain('function getStreamTrackSignature(');
    expect(wpSrc).toContain('function startRemoteVideoWatchdog(');
    expect(wpSrc).toContain('function runViewerLiveVideoHealthCheck(');
    expect(wpSrc).toContain('function rebindViewerLiveVideoSurface(');
    expect(wpSrc).toContain('WP_BLACK_FRAME_HEAL_FIRST_MS');
    expect(wpSrc).toContain('WP_BLACK_FRAME_FALLBACK_MS');
    expect(wpSrc).toContain("vTrack.addEventListener('mute'");
    expect(wpSrc).toContain("document.addEventListener('visibilitychange'");

    // Core WebRTC codec pref + balanced degradation + forceKeyframe renegotiation recovery
    expect(rtcSrc).toContain('if (entry.senders.watchPartyVideo)');
    expect(rtcSrc).toContain("params.degradationPreference = 'balanced'");
    expect(rtcSrc).toContain("msg.type === 'watch-party-stream-req'");
    expect(rtcSrc).toContain('forceKeyframe: forceRenegotiate');
    expect(rtcSrc).toContain('onWatchPartyStreamRequested');
    expect(rtcSrc).toContain('onPeerDataChannelOpen');
  });

  it('keeps bottom bar clean (no Controlado por / Sincronizar), enforces COEP credentialless iframe for live site YouTube, and preserves cinema controls', () => {
    // 1. Bare YouTube URLs & trailing punctuation cleanup (while still blocking dangerous schemes)
    expect(parseWatchPartyUrl('youtu.be/dQw4w9WgXcQ.')).toEqual({
      kind: 'youtube',
      youtubeId: 'dQw4w9WgXcQ',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      title: 'YouTube (dQw4w9WgXcQ)',
    });
    expect(parseWatchPartyUrl('youtube.com/watch?v=dQw4w9WgXcQ')?.kind).toBe('youtube');
    expect(parseWatchPartyUrl('<https://youtu.be/dQw4w9WgXcQ>')?.kind).toBe('youtube');
    expect(parseWatchPartyUrl('javascript:alert(1)')).toBeNull();
    expect(parseWatchPartyUrl('not a url')).toBeNull();

    // 2. YouTube IFrame API onError event parsing (embed blocked 101/150, private 100)
    expect(parseYouTubeIframeMessage(JSON.stringify({ event: 'onError', info: 150 }))).toEqual({
      event: 'onError',
      errorCode: 150,
    });
    expect(parseYouTubeIframeMessage({ event: 'onError', info: 101 })).toEqual({
      event: 'onError',
      errorCode: 101,
    });

    // 3. Template + CSS + Controller contracts:
    //    - Bottom bar MUST NOT show #wp-viewer-status ("Controlado por ...") or #btn-wp-resync ("Sincronizar")
    //    - #wp-iframe MUST carry `credentialless` so YouTube loads cleanly under COEP: credentialless on https://ridisc.pages.dev
    const html = renderAppTemplate();
    expect(html).not.toContain('id="wp-viewer-status"');
    expect(html).not.toContain('id="btn-wp-resync"');
    expect(html).toContain('id="wp-iframe"');
    expect(html).toMatch(/<iframe[^>]*id="wp-iframe"[^>]*\bcredentialless\b/);
    expect(html).toContain('id="wp-url-input" type="text" inputmode="url"');

    const wpSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/watch-party-controller.ts'),
      'utf8'
    );
    expect(wpSrc).toContain('async function signCurrentStateOnce(');
    expect(wpSrc).toContain('const receivedAtMs = Date.now();');
    expect(wpSrc).toContain("postYouTubeCommand('addEventListener', ['onError'])");
    expect(wpSrc).toContain("els.wpIframe.setAttribute('credentialless', '')");
    expect(wpSrc).toContain('function scheduleFsAutoHide(');
    expect(wpSrc).toContain('onWatchPartyKeyDown');
    expect(wpSrc).toContain('lastAppliedSinkId');

    const masterCss = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/styles/aesthetic-master.css'),
      'utf8'
    );
    expect(masterCss).toContain('.wp-panel:fullscreen');
    expect(masterCss).toContain('.wp-panel:fullscreen.is-fs-idle');
    expect(masterCss).toContain('.wp-panel.is-dragover::after');
  });

  it('prevents YouTube HTML5 Error 5 on Desktop & Web (https://youtu.be/VsJeQWZqCpU), supports 3-stage auto-recovery, and prevents narrow topbar button overlap', () => {
    // 1. Exact user-supplied link parses cleanly and builds valid YouTube embed URLs for all recovery stages
    const parsed = parseWatchPartyUrl('https://youtu.be/VsJeQWZqCpU');
    expect(parsed).toEqual({
      kind: 'youtube',
      youtubeId: 'VsJeQWZqCpU',
      url: 'https://www.youtube.com/watch?v=VsJeQWZqCpU',
      title: 'YouTube (VsJeQWZqCpU)',
    });

    // Primary nocookie URL omits redundant start=0
    const urlCoep = buildYouTubeEmbedUrl('VsJeQWZqCpU', {
      interactive: true,
      autoplay: true,
      startSec: 0,
      origin: 'https://ridisc.pages.dev',
      widgetId: 1,
    });
    expect(urlCoep).toContain('https://www.youtube-nocookie.com/embed/VsJeQWZqCpU?');
    expect(urlCoep).not.toContain('start=0');
    expect(urlCoep).toContain('enablejsapi=1');

    // Desktop / non-COEP standard youtube.com embed without local tauri.localhost origin
    const urlDesktop = buildYouTubeEmbedUrl('VsJeQWZqCpU', {
      interactive: true,
      autoplay: true,
      startSec: 0,
      origin: null,
      embedOrigin: YOUTUBE_STANDARD_EMBED_ORIGIN,
      mute: true,
      enableJsApi: true,
    });
    expect(urlDesktop).toContain('https://www.youtube.com/embed/VsJeQWZqCpU?');
    expect(urlDesktop).toContain('mute=1');
    expect(urlDesktop).not.toContain('origin=');

    // Stage 3 bare fallback (no enablejsapi/origin)
    const urlBare = buildYouTubeEmbedUrl('VsJeQWZqCpU', {
      interactive: true,
      autoplay: false,
      embedOrigin: YOUTUBE_STANDARD_EMBED_ORIGIN,
      enableJsApi: false,
    });
    expect(urlBare).toContain('https://www.youtube.com/embed/VsJeQWZqCpU?');
    expect(urlBare).not.toContain('enablejsapi=1');
    expect(urlBare).not.toContain('origin=');

    // Error 5 parsing
    expect(parseYouTubeIframeMessage(JSON.stringify({ event: 'onError', info: 5 }))).toEqual({
      event: 'onError',
      errorCode: 5,
    });

    // 2. Controller & HTML & CSS contracts
    const wpSrc = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/controllers/watch-party-controller.ts'),
      'utf8'
    );
    expect(wpSrc).toContain('function isCrossOriginIsolatedContext(): boolean');
    expect(wpSrc).toContain('function isDesktopLocalOrigin(origin: string | null): boolean');
    expect(wpSrc).toContain('function ensureCleanYouTubeIframe(');
    expect(wpSrc).toContain('function loadYouTubeEmbedForStep(');
    expect(wpSrc).toContain('msg.errorCode === 5 || msg.errorCode === 2 || msg.errorCode === 153');

    const desktopHtml = readFileSync(resolve(process.cwd(), 'apps/desktop/index.html'), 'utf8');
    expect(desktopHtml).toContain('name="referrer" content="strict-origin-when-cross-origin"');

    const collabCss = readFileSync(
      resolve(process.cwd(), 'packages/ui/src/styles/collab-workspace.css'),
      'utf8'
    );
    expect(collabCss).toContain('.wp-top-actions');
    expect(collabCss).toContain('flex-shrink: 0;');
  });
});
