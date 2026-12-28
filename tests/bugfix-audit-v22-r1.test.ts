import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DESKTOP_SCREEN_PRESETS,
  RTCMesh,
  type RTCPeerProfile,
} from '../packages/core/src/index.ts';

const ROOT = resolve(import.meta.dirname, '..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function makeProfile(peerId: string, patch: Partial<RTCPeerProfile> = {}): RTCPeerProfile {
  return {
    peerId,
    name: peerId,
    color: '#5865f2',
    avatar: null,
    voiceChannel: 'voz-principal',
    muted: false,
    deafened: false,
    screenSharing: false,
    cameraOn: false,
    micAvailable: true,
    stateSeq: 1,
    ...patch,
  };
}

class MockTrack {
  kind: 'audio' | 'video';
  id: string;
  readyState: 'live' | 'ended' = 'live';
  contentHint = '';
  enabled = true;
  private listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video', id: string) {
    this.kind = kind;
    this.id = id;
  }

  addEventListener(ev: string, fn: () => void): void {
    if (!this.listeners.has(ev)) this.listeners.set(ev, new Set());
    this.listeners.get(ev)!.add(fn);
  }

  removeEventListener(ev: string, fn: () => void): void {
    this.listeners.get(ev)?.delete(fn);
  }

  getSettings(): MediaTrackSettings {
    return {};
  }

  stop(): void {
    this.readyState = 'ended';
  }
}

class MockMediaStream {
  id: string;
  private tracks: MockTrack[];

  constructor(tracks: MockTrack[] = []) {
    this.id = `ms_${Math.random().toString(36).slice(2, 8)}`;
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

class MockDataChannel {
  label: string;
  readyState: RTCDataChannelState = 'open';
  sent: unknown[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(label: string, initialState: RTCDataChannelState = 'open') {
    this.label = label;
    this.readyState = initialState;
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 'closed';
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

class MockRTCPeerConnection {
  static nextStatsMap: Map<string, Record<string, unknown>> = new Map();
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'connected';
  iceConnectionState: RTCIceConnectionState = 'connected';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  ondatachannel: ((ev: { channel: MockDataChannel }) => void) | null = null;
  ontrack: ((ev: { track: MockTrack; receiver: { track: MockTrack } }) => void) | null = null;
  onicecandidate: ((ev: { candidate: RTCIceCandidate | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  onsignalingstatechange: (() => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  private receivers: Array<{ track: MockTrack }> = [];
  private senders: Array<{
    track: MockTrack | null;
    getParameters: () => { encodings: Array<Record<string, unknown>> };
    setParameters: (p: unknown) => Promise<void>;
    replaceTrack: (t: MockTrack | null) => Promise<void>;
  }> = [];

  createDataChannel(label: string): MockDataChannel {
    return new MockDataChannel(label, 'connecting');
  }

  getReceivers(): Array<{ track: MockTrack }> {
    return this.receivers;
  }

  getSenders() {
    return this.senders;
  }

  getTransceivers() {
    return [];
  }

  addTrack(track: MockTrack) {
    const sender = {
      track,
      getParameters: () => ({ encodings: [{}] }),
      setParameters: async () => {},
      replaceTrack: async (next: MockTrack | null) => {
        sender.track = next;
      },
    };
    this.senders.push(sender);
    return sender;
  }

  removeTrack(sender: { track: MockTrack | null }): void {
    sender.track = null;
    const idx = this.senders.indexOf(sender as (typeof this.senders)[number]);
    if (idx >= 0) this.senders.splice(idx, 1);
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async addIceCandidate(): Promise<void> {}

  async getStats(): Promise<Map<string, Record<string, unknown>>> {
    return new Map(MockRTCPeerConnection.nextStatsMap);
  }

  close(): void {
    this.signalingState = 'closed';
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  }
}

const origRTCPeerConnection = globalThis.RTCPeerConnection;
const origMediaStream = globalThis.MediaStream;

afterEach(() => {
  globalThis.RTCPeerConnection = origRTCPeerConnection;
  globalThis.MediaStream = origMediaStream;
  MockRTCPeerConnection.nextStatsMap = new Map();
});

describe('v2.2 Rodada #1 — BUG-V22-07 Runtime: getConnectedViewerCodecs() & Native Codec Telemetry', () => {
  it('filtra peers fora do canal de voz e peers nao conectados em getConnectedViewerCodecs()', () => {
    globalThis.RTCPeerConnection = MockRTCPeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockMediaStream as unknown as typeof MediaStream;

    const mesh = new RTCMesh({
      localPeerId: 'peer_streamer',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer_streamer', { voiceChannel: 'voz-principal', screenSharing: true }),
    });

    try {
      // 1. Connected viewer in same voice channel with AV1 + VP9 + H264
      const peerVoiceAv1 = mesh.ensurePeer(
        'peer_voice_av1',
        makeProfile('peer_voice_av1', { voiceChannel: 'voz-principal' })
      );
      const dcA = new MockDataChannel('litecord', 'open');
      (peerVoiceAv1.pc as unknown as MockRTCPeerConnection).ondatachannel?.({ channel: dcA });
      dcA.onmessage?.({
        data: JSON.stringify({ type: 'media-capabilities', codecs: ['av1', 'vp9', 'h264'] }),
      });

      // 2. Text-only peer (voiceChannel: null) — MUST be excluded even if connected
      const peerTextOnly = mesh.ensurePeer(
        'peer_text_only',
        makeProfile('peer_text_only', { voiceChannel: null })
      );
      const dcText = new MockDataChannel('litecord', 'open');
      (peerTextOnly.pc as unknown as MockRTCPeerConnection).ondatachannel?.({ channel: dcText });

      // 3. Peer in a DIFFERENT voice channel — MUST be excluded
      const peerOtherVoice = mesh.ensurePeer(
        'peer_other_voice',
        makeProfile('peer_other_voice', { voiceChannel: 'voz-sala-2' })
      );
      const dcOther = new MockDataChannel('litecord', 'open');
      (peerOtherVoice.pc as unknown as MockRTCPeerConnection).ondatachannel?.({ channel: dcOther });

      // 4. Peer in same voice channel but still connecting (not open / not connected) — MUST be excluded
      const peerConnecting = mesh.ensurePeer(
        'peer_connecting',
        makeProfile('peer_connecting', { voiceChannel: 'voz-principal' })
      );
      (peerConnecting.pc as unknown as MockRTCPeerConnection).connectionState = 'connecting';
      (peerConnecting.pc as unknown as MockRTCPeerConnection).iceConnectionState = 'checking';
      if (peerConnecting.dc) {
        (peerConnecting.dc as unknown as MockDataChannel).readyState = 'connecting';
      }

      // 5. Connected peer in same voice channel via ICE completed without media-capabilities -> ['h264'] fallback
      const peerLegacy = mesh.ensurePeer(
        'peer_legacy_voice',
        makeProfile('peer_legacy_voice', { voiceChannel: 'voz-principal' })
      );
      (peerLegacy.pc as unknown as MockRTCPeerConnection).connectionState = 'connecting';
      (peerLegacy.pc as unknown as MockRTCPeerConnection).iceConnectionState = 'completed';

      // Default uses local voiceChannel ('voz-principal'): only peer_voice_av1 + peer_legacy_voice
      const defaultCodecs = mesh.getConnectedViewerCodecs();
      expect(defaultCodecs).toEqual([['av1', 'vp9', 'h264'], ['h264']]);

      // Removing legacy peer leaves pure AV1-capable viewer list (no pollution from text-only or connecting peers!)
      mesh.removePeer('peer_legacy_voice');
      expect(mesh.getConnectedViewerCodecs()).toEqual([['av1', 'vp9', 'h264']]);

      // Explicit targetVoiceChannel override works for another room
      expect(mesh.getConnectedViewerCodecs('voz-sala-2')).toEqual([['h264']]);
      expect(mesh.getConnectedViewerCodecs('voz-vazia')).toEqual([]);
    } finally {
      mesh.destroy();
    }
  });

  it('persiste codec AV1/VP9 de native-stream-signal(offer) na telemetria e nunca hardcoda H264', async () => {
    globalThis.RTCPeerConnection = MockRTCPeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockMediaStream as unknown as typeof MediaStream;

    const viewerMesh = new RTCMesh({
      localPeerId: 'peer_viewer',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer_viewer', { voiceChannel: 'voz-principal' }),
    });

    try {
      // Case 1: AV1 offer with empty getStats() -> must report 'AV1', NEVER 'H264'
      await viewerMesh.handleSignal('peer_streamer_av1', {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId: 'nrtc_av1_1',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 AV1/90000\r\n',
        width: 1920,
        height: 1080,
        fps: 60,
        codec: '  av1  ',
        encoderName: 'MF HW AV1',
        zeroCopyVram: true,
      });
      const av1Entry = viewerMesh.peers.get('peer_streamer_av1')!;
      const av1Track = new MockTrack('video', 'av1_v1');
      (av1Entry.nativeStreamPc as unknown as MockRTCPeerConnection).ontrack?.({
        track: av1Track,
        receiver: { track: av1Track },
      });
      const av1Stats = await viewerMesh.getLiveStreamStats('peer_streamer_av1');
      expect(av1Stats).not.toBeNull();
      expect(av1Stats?.videoCodec).toBe('AV1');

      // Case 2: VP9 offer -> must report 'VP9'
      await viewerMesh.handleSignal('peer_streamer_vp9', {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId: 'nrtc_vp9_1',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 98\r\na=rtpmap:98 VP9/90000\r\n',
        width: 2560,
        height: 1440,
        fps: 60,
        codec: 'vp9',
        encoderName: 'MF HW VP9',
        zeroCopyVram: true,
      });
      const vp9Entry = viewerMesh.peers.get('peer_streamer_vp9')!;
      const vp9Track = new MockTrack('video', 'vp9_v1');
      (vp9Entry.nativeStreamPc as unknown as MockRTCPeerConnection).ontrack?.({
        track: vp9Track,
        receiver: { track: vp9Track },
      });
      const vp9Stats = await viewerMesh.getLiveStreamStats('peer_streamer_vp9');
      expect(vp9Stats?.videoCodec).toBe('VP9');

      // Case 3: Missing/blank codec in offer + empty getStats -> null (never false 'H264')
      await viewerMesh.handleSignal('peer_streamer_unknown', {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId: 'nrtc_unk_1',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n',
        width: 1280,
        height: 720,
        fps: 60,
        codec: '   ',
        encoderName: 'MF HW',
        zeroCopyVram: true,
      });
      const unkEntry = viewerMesh.peers.get('peer_streamer_unknown')!;
      const unkTrack = new MockTrack('video', 'unk_v1');
      (unkEntry.nativeStreamPc as unknown as MockRTCPeerConnection).ontrack?.({
        track: unkTrack,
        receiver: { track: unkTrack },
      });
      const unkStats = await viewerMesh.getLiveStreamStats('peer_streamer_unknown');
      expect(unkStats?.videoCodec).toBeNull();

      // Case 4: Real getStats codec report refines videoCodec accurately
      MockRTCPeerConnection.nextStatsMap = new Map([
        ['in_v', { type: 'inbound-rtp', id: 'in_v', kind: 'video', codecId: 'c_vp9', bytesReceived: 1000, timestamp: 1000 }],
        ['c_vp9', { type: 'codec', id: 'c_vp9', mimeType: 'video/VP9' }],
      ]);
      const resolvedStats = await viewerMesh.getLiveStreamStats('peer_streamer_unknown');
      expect(resolvedStats?.videoCodec).toBe('VP9');
    } finally {
      viewerMesh.destroy();
    }
  });
});

describe('v2.2 Rodada #1 — BUG-V22-05 & BUG-V22-09: Audio-Only Native Re-Init, Offer Codec & Teardown Order', () => {
  it('BUG-V22-05: initRtcMesh() filtra previewVideoTrack durante native broadcast ativo e RTCMesh anexa 0 tracks de video', () => {
    globalThis.RTCPeerConnection = MockRTCPeerConnection as unknown as typeof RTCPeerConnection;
    globalThis.MediaStream = MockMediaStream as unknown as typeof MediaStream;

    const rsc = readRepoFile('packages/ui/src/controllers/room-session-controller.ts');
    const initSlice = rsc.slice(
      rsc.indexOf('rtc.setExternalRealtimeMediaActive(isNativeBroadcastActive());'),
      rsc.indexOf('if (state.localCameraStream)')
    );
    expect(initSlice).toContain('const streamForRtc = isNativeBroadcastActive()');
    expect(initSlice).toContain('state.localScreenStream.getAudioTracks()');
    expect(initSlice).toContain('audioTracks.length > 0 ? new MediaStream(audioTracks) : null');
    expect(initSlice).toContain('rtc.setLocalScreenStream(streamForRtc');

    // Runtime check: feeding audioOnly stream to RTCMesh attaches screenAudio and ZERO screenVideo senders
    const mesh = new RTCMesh({
      localPeerId: 'peer_streamer',
      signaling: { sendSignal: () => {} },
      getLocalProfile: () => makeProfile('peer_streamer', { screenSharing: true }),
    });
    try {
      const peer = mesh.ensurePeer('peer_viewer', makeProfile('peer_viewer'));
      const audioTrack = new MockTrack('audio', 'wasapi_loopback_1');
      const audioOnly = new MockMediaStream([audioTrack]) as unknown as MediaStream;
      mesh.setLocalScreenStream(audioOnly, 'fhd');
      expect(peer.senders.screenVideo).toBeNull();
      expect(peer.senders.screenAudio?.track).toBe(audioTrack);
    } finally {
      mesh.destroy();
    }
  });

  it('BUG-V22-05: screen-share-controller.ts envia codec real (AV1/VP9/H264) na oferta nativa e passa canal de voz a getConnectedViewerCodecs()', () => {
    const ssc = readRepoFile('packages/ui/src/controllers/screen-share-controller.ts');
    expect(ssc).toContain("const offerCodec = rawCodec === 'av1' ? 'AV1' : rawCodec === 'vp9' ? 'VP9' : 'H264';");
    expect(ssc).toContain('codec: offerCodec,');
    expect(ssc).not.toMatch(/action:\s*'offer'[\s\S]{0,220}codec:\s*'H264'/);
    expect(ssc).toContain('rtc?.getConnectedViewerCodecs?.(');
    expect(ssc).toContain('state.profile.voiceChannel || state.activeVoiceView || DEFAULT_VOICE_CHANNEL_ID');
  });

  it('BUG-V22-09: app-controller.ts:destroy() encerra screenShareCtrl, voiceCameraCtrl e fileTransfer ANTES de roomSessionCtrl.destroy()', () => {
    const ac = readRepoFile('packages/ui/src/app-controller.ts');
    const destroySlice = ac.slice(ac.lastIndexOf('async destroy()'));
    const iScreen = destroySlice.indexOf('await screenShareCtrl.destroy();');
    const iVoice = destroySlice.indexOf('voiceCameraCtrl.destroy();');
    const iFile = destroySlice.indexOf('fileTransfer.destroy();');
    const iRoom = destroySlice.indexOf('await roomSessionCtrl.destroy();');
    const iRtc = destroySlice.indexOf('roomSessionCtrl.destroyRtc();');

    expect(iScreen).toBeGreaterThan(0);
    expect(iVoice).toBeGreaterThan(iScreen);
    expect(iFile).toBeGreaterThan(iVoice);
    expect(iRoom).toBeGreaterThan(iFile);
    expect(iRtc).toBeGreaterThan(iRoom);
  });
});

describe('v2.2 Rodada #1 — Rust Engine Contracts & Mathematical Guarantees (BUG-V22-01..08)', () => {
  it('BUG-V22-03: formula de set_dynamic_resolution_floor destrava step-down em TODOS os presets Desktop ate 540p', () => {
    function rungFloorBps(w: number, h: number): number {
      const px = w * h;
      if (px > 2560 * 1440) return 9_000_000;
      if (px > 1920 * 1080) return 6_500_000;
      if (px > 1280 * 720) return 4_200_000;
      if (px > 960 * 540) return 2_100_000;
      return 1_000_000;
    }
    function dynamicFloorBps(curW: number, curH: number, targetBps: number): number {
      const target = Math.max(1_000_000, Math.min(25_000_000, targetBps));
      const rf = rungFloorBps(curW, curH);
      return Math.max(900_000, Math.min(target, Math.floor((rf * 75) / 100)));
    }

    const rungs: Array<[number, number]> = [
      [3840, 2160],
      [2560, 1440],
      [1920, 1080],
      [1280, 720],
    ];
    for (const preset of [
      DESKTOP_SCREEN_PRESETS.fast,
      DESKTOP_SCREEN_PRESETS.fhd,
      DESKTOP_SCREEN_PRESETS.qhd,
      DESKTOP_SCREEN_PRESETS.uhd,
    ]) {
      for (const [rw, rh] of rungs) {
        if (rw * rh <= preset.width * preset.height) {
          const minBps = dynamicFloorBps(rw, rh, preset.maxBitrate);
          const threshold = rungFloorBps(rw, rh);
          expect(minBps).toBeLessThan(threshold);
        }
      }
    }

    const webrtcRs = readRepoFile('apps/desktop/src-tauri/src/native_webrtc.rs');
    expect(webrtcRs).toContain('pub fn set_dynamic_resolution_floor(');
    expect(webrtcRs).toContain('pub fn is_at_max(&self) -> bool');
    expect(webrtcRs).toContain('pub fn reset_to_max(&mut self) -> Option<(u32, u32)>');
    expect(webrtcRs).toContain('let content_aware = !self.dynamic_resolution_enabled || ladder_at_max;');
    expect(webrtcRs).toContain('if viewers.is_empty()');
    expect(webrtcRs).toContain('ladder.reset_to_max()');
    expect(webrtcRs).toContain('if frame.codec != ctx.codec');
  });

  it('BUG-V22-01 & BUG-V22-04: screen_capture.rs garante rebuild transacional (monitor+janela), strict_codec=true e failover/telemetria sem dessincronia', () => {
    const scRs = readRepoFile('apps/desktop/src-tauri/src/screen_capture.rs');

    // BUG-V22-01 monitor transactional rebuild + strict_codec
    expect(scRs).toContain('fn reconfigure_transactional(');
    expect(scRs).toContain('strict_codec: true,');
    expect(scRs).toContain('let (locked_codec, locked_cs) = match pipe_opt.as_ref()');

    // BUG-V22-01 window loop commits active_max_w/h ONLY on Ok(...) (reject #1 fix #3)
    const winLoopStart = scRs.indexOf('pub fn run_encoded_window_capture_loop(');
    const winLoop = scRs.slice(winLoopStart, scRs.indexOf('pub struct GpuPipelineBenchResult', winLoopStart));
    const okIdx = winLoop.indexOf('Ok((new_surf, new_bgra, new_scaler, new_enc)) =>');
    const errIdx = winLoop.indexOf('Err(err) =>', okIdx);
    const okArm = winLoop.slice(okIdx, errIdx);
    expect(okArm).toContain('active_max_w = req_w;');
    expect(okArm).toContain('active_max_h = req_h;');
    const preResize = winLoop.slice(winLoop.indexOf('let packed_res = target_resolution_packed'), okIdx);
    expect(preResize).not.toContain('active_max_w = req_w;');
    expect(preResize).not.toContain('active_max_h = req_h;');

    // BUG-V22-04 window loop tracks rescued_by_fallback + runs promotion BEFORE DrawIconEx (reject #1 fix #1)
    expect(winLoop).toContain('let mut rescued_by_fallback = false;');
    expect(winLoop).toContain('rescued_by_fallback = true;');
    expect(winLoop).toContain('if !rescued_by_fallback {');
    const idxPromote = winLoop.indexOf('backend_selector.should_try_promote_primary()');
    const idxCursor = winLoop.indexOf('DrawIconEx(');
    expect(idxPromote).toBeGreaterThan(0);
    expect(idxCursor).toBeGreaterThan(idxPromote);

    // BUG-V22-04 monitor loop guards duplication.is_none() & stamps literal Gdi/Dxgi per branch (reject #1 fix #2)
    const monLoop = scRs.slice(scRs.indexOf('pub fn run_encoded_monitor_capture_loop('), winLoopStart);
    expect(monLoop).toContain('if backend_selector.active() != CaptureBackendKind::Gdi && pipe.duplication.is_none()');
    expect(monLoop).toContain('CaptureBackendKind::Gdi.as_str()');
    expect(monLoop).toContain('CaptureBackendKind::Dxgi.as_str()');
    expect(monLoop).toContain('backend_selector.defer_promotion();');
  });

  it('BUG-V22-02, BUG-V22-06, BUG-V22-08: native_encoder.rs cobre VP9/AV1 keyframes, single SetInputType + HDR->SDR out_mt sync, strict_codec e H.264 levels 90/120fps', () => {
    const encRs = readRepoFile('apps/desktop/src-tauri/src/native_encoder.rs');

    expect(encRs).toContain('pub strict_codec: bool,');
    expect(encRs).toContain('pub capture_backend: &\'static str,');
    expect(encRs).toContain('pub fn select_h264_level_idc(width: u32, height: u32, fps: u32) -> i64');
    expect(encRs).toContain('pub fn is_vp9_keyframe(data: &[u8]) -> bool');
    expect(encRs).toContain('pub fn scan_av1_obus(data: &[u8]) -> Vec<(u8, usize, usize)>');
    expect(encRs).toContain('pub fn ensure_av1_keyframe_sequence_header(');
    expect(encRs).toContain('cached_av1_seq_hdr: Vec<u8>,');
    expect(encRs).toContain('NativeVideoCodec::Av1 => ensure_av1_keyframe_sequence_header(');
    expect(encRs).toContain('let kf = is_vp9_keyframe(&raw_bytes) || clean_point || self.seq == 0;');

    // BUG-V22-06: single SetInputType with synchronized out_mt + in_mt SDR fallback
    const tryInitSlice = encRs.slice(
      encRs.indexOf('if let Err(first_err) = mft.SetInputType(0, &in_mt, 0)'),
      encRs.indexOf('let out_info = mft')
    );
    expect(tryInitSlice).toContain('actual_color_space = ColorSpaceMode::SdrBt709;');
    expect(tryInitSlice).toContain('apply_color_attrs(&out_mt, actual_color_space);');
    expect(tryInitSlice).toContain('mft.SetOutputType(0, &out_mt, 0)');
    expect(tryInitSlice).toContain('apply_color_attrs(&in_mt, actual_color_space);');
    expect(tryInitSlice).not.toContain('else if mft.SetInputType');
  });

  it('Invariantes globais v2.2: styles.css SHA-256 intacto e zero imports @tauri-apps/* em packages/{ui,core,protocol}', () => {
    const stylesHash = createHash('sha256')
      .update(readFileSync(resolve(ROOT, 'packages/ui/src/styles.css')))
      .digest('hex')
      .toUpperCase();
    expect(stylesHash).toBe('9121B7CDA02C6D09C730C19F95718134B820D89C97BECA0FE0ABA76CFABDFBAB');

    for (const pkg of ['packages/ui/src', 'packages/core/src', 'packages/protocol/src']) {
      for (const file of collectTsFiles(resolve(ROOT, pkg))) {
        const src = readFileSync(file, 'utf8');
        expect(src, `Forbidden @tauri-apps import in ${file}`).not.toContain('@tauri-apps/');
      }
    }
  });
});
