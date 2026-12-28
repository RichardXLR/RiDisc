// WebRTC P2P Mesh Engine with W3C Perfect Negotiation
// Supports:
// - Instant P2P DataChannel (chat, reactions, typing, history sync, live state, ping)
// - Fullband 48kHz Stereo Opus Ultra-HD audio (voice + lossless-feel system audio)
// - 60fps Hardware-Accelerated Screen Sharing with instant bitrate ramp-up & low latency
// - Real-time delta-based WebRTC telemetry (getDiagnostics & getLiveStreamStats)

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export const SCREEN_PRESETS = {
  ultra: {
    label: '1080p · Max 120fps (Tempo Real · Qualidade Máxima)',
    width: 1920,
    height: 1080,
    frameRate: 120,
    minFrameRate: 60,
    maxBitrate: 14_000_000,
    degradation: 'maintain-resolution',
  },
};

const OPUS_ULTRA_HD_PARAMS = {
  minptime: '10',
  ptime: '10',
  useinbandfec: '1',
  usedtx: '0',
  stereo: '1',
  'sprop-stereo': '1',
  maxplaybackrate: '48000',
  maxaveragebitrate: '256000',
  cbr: '0',
};

const VIDEO_BITRATE_PARAMS = {
  'x-google-start-bitrate': '9000',
  'x-google-min-bitrate': '5000',
  'x-google-max-bitrate': '14000',
};

const VOICE_PLAYOUT_DELAY_SEC = 0.02;
const SCREEN_PLAYOUT_DELAY_SEC = 0;

// ---------------------------------------------------------------------------
// Spec-Safe SDP Enhancement Helpers (Opus Ultra-HD + Instant Video Ramp-up)
// ---------------------------------------------------------------------------
function mergeFmtpParams(existingStr, overrides) {
  const params = new Map();
  if (existingStr) {
    for (const pair of existingStr.split(';')) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        params.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      } else {
        params.set(trimmed, null);
      }
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    params.set(k, v);
  }
  return Array.from(params.entries())
    .map(([k, v]) => (v === null ? k : `${k}=${v}`))
    .join(';');
}

function upsertFmtpLine(sectionLines, pt, desiredParams) {
  const fmtpRe = new RegExp(`^(a=fmtp:${pt}\\s+)(.+)$`, 'i');
  const fmtpIdx = sectionLines.findIndex((line) => fmtpRe.test(line));
  if (fmtpIdx >= 0) {
    sectionLines[fmtpIdx] = sectionLines[fmtpIdx].replace(
      fmtpRe,
      (_, prefix, existing) => `${prefix}${mergeFmtpParams(existing, desiredParams)}`
    );
    return;
  }
  const rtpmapRe = new RegExp(`^a=rtpmap:${pt}\\s+`, 'i');
  const rtpmapIdx = sectionLines.findIndex((line) => rtpmapRe.test(line));
  if (rtpmapIdx >= 0) {
    sectionLines.splice(
      rtpmapIdx + 1,
      0,
      `a=fmtp:${pt} ${mergeFmtpParams('', desiredParams)}`
    );
  }
}

function enhanceAudioSection(sectionLines) {
  const out = [...sectionLines];
  const opusPts = [];
  for (const line of out) {
    const m = line.match(/^a=rtpmap:(\d+)\s+opus\/48000\/2/i);
    if (m) opusPts.push(m[1]);
  }
  for (const pt of opusPts) {
    upsertFmtpLine(out, pt, OPUS_ULTRA_HD_PARAMS);
  }
  return out;
}

function enhanceVideoSection(sectionLines) {
  const out = [...sectionLines];
  const videoPts = [];
  for (const line of out) {
    // Only target real video codecs (never RTX/RED/ULPFEC/FLEXFEC)
    const m = line.match(/^a=rtpmap:(\d+)\s+(H264|VP9|VP8|AV1|AV1X)\/\d+/i);
    if (m) videoPts.push(m[1]);
  }
  for (const pt of videoPts) {
    upsertFmtpLine(out, pt, VIDEO_BITRATE_PARAMS);
  }
  // Ensure generous bandwidth ceiling right after c= line so WebRTC ramps instantly from frame 1
  const asIdx = out.findIndex((l) => l.startsWith('b=AS:'));
  if (asIdx >= 0) {
    out[asIdx] = 'b=AS:14000';
  } else {
    const cIdx = out.findIndex((l) => l.startsWith('c='));
    if (cIdx >= 0) {
      out.splice(cIdx + 1, 0, 'b=AS:14000');
    }
  }
  return out;
}

function enhanceSdp(sdp) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const hasTrailingNewline = /\r?\n$/.test(sdp);
  const lines = sdp.replace(/\r?\n$/, '').split(/\r?\n/);

  const sections = [];
  let current = [];
  for (const line of lines) {
    if (line.startsWith('m=')) {
      sections.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  sections.push(current);

  const enhanced = sections.map((sec, idx) => {
    if (idx === 0 || sec.length === 0) return sec;
    if (sec[0].startsWith('m=audio ')) return enhanceAudioSection(sec);
    if (sec[0].startsWith('m=video ')) return enhanceVideoSection(sec);
    return sec;
  });

  const result = enhanced.flat().join('\r\n');
  return hasTrailingNewline ? `${result}\r\n` : result;
}

// ---------------------------------------------------------------------------
// Hardware-Accelerated Video Codec Ordering
// ---------------------------------------------------------------------------
function rankVideoCodec(codec) {
  const mime = (codec.mimeType || '').toLowerCase();
  const fmtp = (codec.sdpFmtpLine || '').toLowerCase();

  if (mime === 'video/h264') {
    const packetMode1 = fmtp.includes('packetization-mode=1');
    // H264 Baseline (4200xx): engages TRUE GPU HW Encode (MediaFoundation AMD/NVENC/QSV / VideoToolbox)
    // AND GPU HW D3D11 Decode (~1.3 ms) with zero B-frames -> verified 110-120fps @ full 1080p!
    if (fmtp.includes('profile-level-id=4200')) return packetMode1 ? 10 : 12;
    // H264 Main (4d00xx / 4d40xx): GPU HW fallback
    if (fmtp.includes('profile-level-id=4d')) return packetMode1 ? 14 : 16;
    // H264 High (6400xx): GPU encode (can fallback to SW decode on some drivers)
    if (fmtp.includes('profile-level-id=6400')) return packetMode1 ? 30 : 32;
    // H264 Constrained Baseline (42e0xx): demoted because Chromium Windows routes 42e0 to CPU OpenH264 (~40-50fps)
    if (fmtp.includes('profile-level-id=42e0')) return packetMode1 ? 38 : 40;
    return packetMode1 ? 42 : 44;
  }
  // VP9 profile-0: sharp full-1080p high-FPS (~70-98fps) & ultra-low jitter buffer (~10ms)
  if (mime === 'video/vp9') {
    if (fmtp.includes('profile-id=0') || !fmtp.includes('profile-id=')) return 20;
    return 26;
  }
  // VP8: ultra-fast zero-reordering fallback
  if (mime === 'video/vp8') return 24;
  if (mime === 'video/av1' || mime === 'video/av1x') return 55;
  // Preserve auxiliary codecs so NACK/RTX and FEC remain fully functional
  if (mime === 'video/rtx') return 80;
  if (mime === 'video/red' || mime === 'video/ulpfec' || mime.includes('fec')) return 85;
  return 90;
}

function getPreferredVideoCodecs() {
  if (
    typeof RTCRtpSender === 'undefined' ||
    typeof RTCRtpSender.getCapabilities !== 'function'
  ) {
    return null;
  }
  const senderCaps = RTCRtpSender.getCapabilities('video')?.codecs;
  if (!Array.isArray(senderCaps) || senderCaps.length === 0) return null;

  let candidates = senderCaps;
  if (
    typeof RTCRtpReceiver !== 'undefined' &&
    typeof RTCRtpReceiver.getCapabilities === 'function'
  ) {
    const recvCaps = RTCRtpReceiver.getCapabilities('video')?.codecs;
    if (Array.isArray(recvCaps) && recvCaps.length > 0) {
      const recvKeys = new Set(
        recvCaps.map(
          (c) => `${(c.mimeType || '').toLowerCase()}|${c.clockRate}|${c.sdpFmtpLine || ''}`
        )
      );
      const shared = senderCaps.filter((c) =>
        recvKeys.has(
          `${(c.mimeType || '').toLowerCase()}|${c.clockRate}|${c.sdpFmtpLine || ''}`
        )
      );
      const hasPrimary = shared.some((c) =>
        /^video\/(h264|vp9|vp8|av1)/i.test(c.mimeType || '')
      );
      if (hasPrimary) {
        candidates = shared;
      }
    }
  }

  return [...candidates].sort((a, b) => rankVideoCodec(a) - rankVideoCodec(b));
}

function applyVideoCodecPreferences(pc, sender = null) {
  try {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    const preferred = getPreferredVideoCodecs();
    if (!preferred || preferred.length === 0) return;

    const transceivers = pc.getTransceivers();
    for (const tr of transceivers) {
      if (typeof tr.setCodecPreferences !== 'function') continue;
      if (tr.stopped) continue;
      const isTarget = sender
        ? tr.sender === sender
        : tr.sender?.track?.kind === 'video' || tr.receiver?.track?.kind === 'video';
      if (!isTarget) continue;
      try {
        tr.setCodecPreferences(preferred);
      } catch {
        // Browser may restrict setCodecPreferences on certain transceiver states
      }
    }
  } catch {
    // Ignore unsupported codec preference APIs
  }
}

// ---------------------------------------------------------------------------
// Telemetry & Codec Formatting Helpers
// ---------------------------------------------------------------------------
function formatCodecName(codecReport) {
  if (!codecReport?.mimeType) return null;
  const raw = codecReport.mimeType.split('/')[1] || codecReport.mimeType;
  const lower = raw.toLowerCase();
  if (lower === 'opus') return 'Opus';
  if (lower === 'h264') return 'H264';
  if (lower === 'vp9') return 'VP9';
  if (lower === 'vp8') return 'VP8';
  if (lower === 'av1' || lower === 'av1x') return 'AV1';
  return raw.toUpperCase();
}

function computeDeltaKbps(cacheMap, key, bytes, timestampMs, minWindowMs = 200) {
  if (typeof bytes !== 'number' || typeof timestampMs !== 'number') return 0;
  const prev = cacheMap.get(key);
  if (!prev) {
    cacheMap.set(key, { bytes, ts: timestampMs, kbps: 0 });
    return 0;
  }
  const dtMs = timestampMs - prev.ts;
  const dBytes = bytes - prev.bytes;
  if (dtMs < minWindowMs) {
    return prev.kbps;
  }
  if (dBytes < 0) {
    cacheMap.set(key, { bytes, ts: timestampMs, kbps: 0 });
    return 0;
  }
  // (bytes * 8 bits) / (dtMs / 1000 s) / 1000 = (bytes * 8) / dtMs kbps
  const kbps = Math.round((dBytes * 8) / dtMs);
  cacheMap.set(key, { bytes, ts: timestampMs, kbps });
  return kbps;
}

function computeDeltaFps(cacheMap, key, frames, timestampMs, minWindowMs = 200) {
  if (typeof frames !== 'number' || typeof timestampMs !== 'number') return null;
  const prev = cacheMap.get(key);
  if (!prev) {
    cacheMap.set(key, { frames, ts: timestampMs, fps: null });
    return null;
  }
  const dtMs = timestampMs - prev.ts;
  const dFrames = frames - prev.frames;
  if (dtMs < minWindowMs) {
    return prev.fps;
  }
  if (dFrames < 0) {
    cacheMap.set(key, { frames, ts: timestampMs, fps: null });
    return null;
  }
  const fps = Math.round((dFrames * 1000) / dtMs);
  cacheMap.set(key, { frames, ts: timestampMs, fps });
  return fps;
}

export class RTCMesh {
  constructor({
    localPeerId,
    signaling,
    getLocalProfile,
    getRecentMessages,
    onDataMessage,
    onPeerStateChange,
    onRemoteVoiceStream,
    onRemoteScreenStream,
    onPeerConnectionChange,
    onFileData,
    onFileChannelClose,
    customIceServers = [],
  }) {
    this.localPeerId = localPeerId;
    this.signaling = signaling;
    this.getLocalProfile = getLocalProfile;
    this.getRecentMessages = getRecentMessages;
    this.onDataMessage = onDataMessage;
    this.onPeerStateChange = onPeerStateChange;
    this.onRemoteVoiceStream = onRemoteVoiceStream;
    this.onRemoteScreenStream = onRemoteScreenStream;
    this.onPeerConnectionChange = onPeerConnectionChange;
    this.onFileData = onFileData;
    this.onFileChannelClose = onFileChannelClose;
    this.customIceServers = customIceServers;

    this.peers = new Map(); // remotePeerId -> PeerEntry
    this.localVoiceStream = null;
    this.localScreenStream = null;
    this.localScreenPreset = 'ultra';
    this.voiceMaxBitrate = 160_000;
    this.screenAudioMaxBitrate = 256_000;
    this.mediaMetaSeq = 0;
    this.localStatsCache = new Map();

    this.pingTimer = setInterval(() => this.sendPings(), 4000);
  }

  getIceServers() {
    return [...DEFAULT_ICE_SERVERS, ...this.customIceServers];
  }

  setCustomIceServers(servers = []) {
    this.customIceServers = servers;
  }

  // Called whenever signaling reports the room's active peer list
  reconcilePeers(peerList) {
    const activeIds = new Set();
    for (const p of peerList) {
      if (p.peerId === this.localPeerId) continue;
      activeIds.add(p.peerId);
      const entry = this.ensurePeer(p.peerId, p);
      // Ignore stale HTTP poll snapshots older than our latest DataChannel state
      const incomingSeq = Number(p.stateSeq) || 0;
      const currentSeq = Number(entry.profile.stateSeq) || 0;
      if (incomingSeq < currentSeq) continue;

      const prevVoiceCh = entry.profile.voiceChannel;
      entry.profile = { ...entry.profile, ...p, stateSeq: incomingSeq };
      if (prevVoiceCh !== entry.profile.voiceChannel) {
        this.syncMediaToPeer(entry);
      }
    }

    for (const remoteId of Array.from(this.peers.keys())) {
      if (!activeIds.has(remoteId)) {
        const entry = this.peers.get(remoteId);
        // Keep peer alive if its WebRTC connection is still actively connected
        // (protects against Vercel serverless cold-start memory wipe!)
        const dcOpen = entry.dc && entry.dc.readyState === 'open';
        const pcAlive =
          entry.pc.connectionState === 'connected' ||
          entry.pc.iceConnectionState === 'connected' ||
          entry.pc.iceConnectionState === 'completed';
        if (!dcOpen && !pcAlive) {
          this.removePeer(remoteId);
        }
      }
    }
    this.updateSignalingP2PCount();
  }

  ensurePeer(remotePeerId, initialProfile = {}) {
    let entry = this.peers.get(remotePeerId);
    if (entry) return entry;

    const polite = this.localPeerId < remotePeerId;
    const pc = new RTCPeerConnection({
      iceServers: this.getIceServers(),
      iceCandidatePoolSize: 4,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    entry = {
      peerId: remotePeerId,
      polite,
      pc,
      dc: null,
      profile: {
        peerId: remotePeerId,
        name: initialProfile.name || 'Usuário',
        color: initialProfile.color || '#5865f2',
        avatar: initialProfile.avatar || null,
        voiceChannel: initialProfile.voiceChannel || null,
        muted: Boolean(initialProfile.muted),
        deafened: Boolean(initialProfile.deafened),
        screenSharing: Boolean(initialProfile.screenSharing),
        micAvailable: initialProfile.micAvailable !== false,
        stateSeq: Number(initialProfile.stateSeq) || 0,
      },
      makingOffer: false,
      needsNegotiation: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingCandidates: [],
      senders: {
        voiceAudio: null,
        screenVideo: null,
        screenAudio: null,
      },
      remoteMeta: {
        voiceStreamId: null,
        screenStreamId: null,
        seq: 0,
      },
      remoteVoiceStream: null,
      remoteScreenStream: null,
      diagStatsCache: new Map(),
      liveStatsCache: new Map(),
      rttMs: null,
      connectionState: 'connecting',
      iceRestartCount: 0,
    };

    this.peers.set(remotePeerId, entry);
    this.setupPeerEvents(entry);

    // Impolite peer creates both control & dedicated binary file DataChannels upfront
    if (!polite) {
      const dc = pc.createDataChannel('litecord', { ordered: true });
      this.attachDataChannel(entry, dc);
      const fileDc = pc.createDataChannel('litecord-file', { ordered: true });
      this.attachFileChannel(entry, fileDc);
    }

    // If both peers are already in the same voice channel, attach media right away
    this.syncMediaToPeer(entry);
    return entry;
  }

  async setLocalDescriptionEnhanced(pc, description) {
    const enhanced = {
      type: description.type,
      sdp: enhanceSdp(description.sdp),
    };
    try {
      await pc.setLocalDescription(enhanced);
    } catch (err) {
      console.warn('[RTC] Enhanced local SDP fallback:', err?.message || err);
      await pc.setLocalDescription(description);
    }
  }

  async setRemoteDescriptionEnhanced(pc, description) {
    const enhanced = {
      type: description.type,
      sdp: enhanceSdp(description.sdp),
    };
    try {
      await pc.setRemoteDescription(enhanced);
    } catch (err) {
      console.warn('[RTC] Enhanced remote SDP fallback:', err?.message || err);
      await pc.setRemoteDescription(description);
    }
  }

  applyAllSenderParameters(entry) {
    if (entry.senders.voiceAudio) {
      this.applyAudioBitrate(entry.senders.voiceAudio, this.voiceMaxBitrate);
    }
    if (entry.senders.screenAudio) {
      this.applyAudioBitrate(entry.senders.screenAudio, this.screenAudioMaxBitrate);
    }
    if (entry.senders.screenVideo) {
      this.applyVideoBitrate(entry.senders.screenVideo);
    }
    // Enforce zero playout/jitter buffer delay on every active remote screen receiver (video + screen audio)
    try {
      const screenStreamId = entry.remoteMeta?.screenStreamId || null;
      for (const r of entry.pc.getReceivers()) {
        if (r?.track?.kind === 'video') {
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
        } else if (
          r?.track?.kind === 'audio' &&
          screenStreamId &&
          r.track._lcStreamId === screenStreamId
        ) {
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
        }
      }
    } catch {
      // ignore
    }
  }

  setupPeerEvents(entry) {
    const { pc, peerId } = entry;

    const runNegotiation = async () => {
      if (pc.signalingState === 'closed') return;
      if (entry.makingOffer || pc.signalingState !== 'stable') {
        entry.needsNegotiation = true;
        return;
      }
      entry.needsNegotiation = false;
      try {
        entry.makingOffer = true;
        if (entry.senders.screenVideo) {
          applyVideoCodecPreferences(pc, entry.senders.screenVideo);
        }
        const offer = await pc.createOffer();
        await this.setLocalDescriptionEnhanced(pc, offer);
        await this.signaling.sendSignal(peerId, {
          type: 'description',
          description: pc.localDescription,
        });
      } catch (err) {
        console.warn('[RTC] negotiation error:', err);
      } finally {
        entry.makingOffer = false;
        if (entry.needsNegotiation && pc.signalingState === 'stable') {
          queueMicrotask(runNegotiation);
        }
      }
    };

    pc.onnegotiationneeded = () => {
      runNegotiation();
    };

    pc.onsignalingstatechange = () => {
      if (pc.signalingState === 'stable') {
        this.applyAllSenderParameters(entry);
        if (entry.needsNegotiation && !entry.makingOffer) {
          queueMicrotask(runNegotiation);
        }
      }
    };

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.signaling.sendSignal(peerId, {
          type: 'candidate',
          candidate,
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      if (st === 'failed' && entry.iceRestartCount < 3) {
        entry.iceRestartCount += 1;
        this.signaling.boost(6000);
        try {
          pc.restartIce();
        } catch {
          // ignore
        }
      }
      if (st === 'connected' || st === 'completed') {
        entry.iceRestartCount = 0;
        this.applyAllSenderParameters(entry);
      }
      this.emitConnectionState(entry);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.applyAllSenderParameters(entry);
      }
      this.emitConnectionState(entry);
      if (pc.connectionState === 'closed') {
        this.removePeer(peerId);
      }
    };

    pc.ondatachannel = (event) => {
      if (event.channel?.label === 'litecord-file') {
        this.attachFileChannel(entry, event.channel);
      } else {
        this.attachDataChannel(entry, event.channel);
      }
    };

    pc.ontrack = (event) => {
      this.handleRemoteTrack(entry, event);
    };
  }

  emitConnectionState(entry) {
    const st = entry.pc.connectionState || entry.pc.iceConnectionState || 'connecting';
    entry.connectionState = st;
    this.updateSignalingP2PCount();
    this.onPeerConnectionChange?.(entry.peerId, st, entry.rttMs);
  }

  updateSignalingP2PCount() {
    let openCount = 0;
    for (const e of this.peers.values()) {
      if (
        (e.dc && e.dc.readyState === 'open') ||
        e.pc.connectionState === 'connected'
      ) {
        openCount += 1;
      }
    }
    this.signaling.setP2PCount(openCount);
  }

  attachFileChannel(entry, fileDc) {
    entry.fileDc = fileDc;
    fileDc.binaryType = 'arraybuffer';
    fileDc.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.onFileData?.(entry.peerId, ev.data);
      } else if (ev.data instanceof Blob) {
        ev.data
          .arrayBuffer()
          .then((buf) => this.onFileData?.(entry.peerId, buf))
          .catch(() => {});
      }
    };
    fileDc.onclose = () => {
      if (entry.fileDc === fileDc) {
        entry.fileDc = null;
        this.onFileChannelClose?.(entry.peerId);
      }
    };
  }

  async ensureFileChannel(remotePeerId, timeoutMs = 8000) {
    const entry = this.peers.get(remotePeerId);
    if (!entry || entry.pc.signalingState === 'closed') return null;

    if (entry.fileDc && entry.fileDc.readyState === 'open') {
      return entry.fileDc;
    }

    if (!entry.fileDc || entry.fileDc.readyState === 'closed' || entry.fileDc.readyState === 'closing') {
      try {
        const dc = entry.pc.createDataChannel('litecord-file', { ordered: true });
        this.attachFileChannel(entry, dc);
      } catch {
        return null;
      }
    }

    const dc = entry.fileDc;
    if (!dc) return null;
    if (dc.readyState === 'open') return dc;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve(dc.readyState === 'open' ? dc : null);
      }, timeoutMs);
      const onOpen = () => {
        cleanup();
        resolve(dc);
      };
      const onClose = () => {
        cleanup();
        resolve(null);
      };
      const cleanup = () => {
        clearTimeout(timer);
        dc.removeEventListener('open', onOpen);
        dc.removeEventListener('close', onClose);
      };
      dc.addEventListener('open', onOpen);
      dc.addEventListener('close', onClose);
    });
  }

  sendToPeerById(remotePeerId, obj) {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return false;
    return this.sendToPeer(entry, obj);
  }

  attachDataChannel(entry, dc) {
    entry.dc = dc;
    dc.onopen = () => {
      this.updateSignalingP2PCount();
      this.emitConnectionState(entry);

      // Immediately sync profile, media metadata, and recent chat history P2P
      this.sendToPeer(entry, {
        type: 'state',
        profile: this.getLocalProfile(),
      });
      this.sendMediaMetaToPeer(entry);

      const recent = this.getRecentMessages?.(entry.peerId) || [];
      if (recent.length > 0) {
        this.sendToPeer(entry, {
          type: 'history-sync',
          messages: recent.slice(-30),
        });
      }
    };

    dc.onclose = () => {
      this.updateSignalingP2PCount();
    };

    dc.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        this.sendToPeer(entry, { type: 'pong', ts: msg.ts });
        return;
      }
      if (msg.type === 'pong') {
        entry.rttMs = Math.max(1, Math.round(performance.now() - msg.ts));
        this.onPeerConnectionChange?.(entry.peerId, entry.connectionState, entry.rttMs);
        return;
      }
      if (msg.type === 'state' && msg.profile) {
        const incomingSeq = Number(msg.profile.stateSeq) || 0;
        const currentSeq = Number(entry.profile.stateSeq) || 0;
        if (incomingSeq < currentSeq) return;

        const prevVoiceCh = entry.profile.voiceChannel;
        entry.profile = {
          ...entry.profile,
          ...msg.profile,
          peerId: entry.peerId,
          stateSeq: incomingSeq,
        };
        if (prevVoiceCh !== entry.profile.voiceChannel) {
          this.syncMediaToPeer(entry);
          // Clear remote media if they left our voice channel
          if (entry.profile.voiceChannel !== this.getLocalProfile().voiceChannel) {
            this.clearRemoteStreams(entry);
          }
        }
        this.onPeerStateChange?.(entry.peerId, entry.profile);
        return;
      }
      if (msg.type === 'media-meta') {
        this.handleRemoteMediaMeta(entry, msg);
        return;
      }
      if (msg.type === 'bye') {
        this.removePeer(entry.peerId);
        this.onPeerStateChange?.(entry.peerId, null);
        return;
      }

      this.onDataMessage?.(entry.peerId, msg);
    };
  }

  applyReceiverLatencyHint(receiver, delaySec) {
    if (!receiver) return;
    try {
      if ('playoutDelayHint' in receiver) {
        receiver.playoutDelayHint = delaySec;
      }
    } catch {
      // ignore unsupported playoutDelayHint
    }
    try {
      if ('jitterBufferTarget' in receiver) {
        receiver.jitterBufferTarget = Math.round(delaySec * 1000);
      }
    } catch {
      // ignore unsupported jitterBufferTarget
    }
  }

  handleRemoteMediaMeta(entry, meta) {
    const incomingSeq = Number(meta.seq) || 0;
    const currentSeq = Number(entry.remoteMeta.seq) || 0;
    // Ignore stale out-of-order HTTP signaling media-meta packets
    if (incomingSeq > 0 && incomingSeq < currentSeq) return;

    entry.remoteMeta = {
      voiceStreamId: meta.voiceStreamId || null,
      screenStreamId: meta.screenStreamId || null,
      screenPreset: meta.screenPreset || null,
      seq: Math.max(incomingSeq, currentSeq),
    };

    // If peer explicitly stopped sharing screen, clear immediately
    if (!meta.screenStreamId && entry.remoteScreenStream) {
      entry.remoteScreenStream = null;
      this.onRemoteScreenStream?.(entry.peerId, null);
    }
    // If peer explicitly stopped voice, clear immediately
    if (!meta.voiceStreamId && entry.remoteVoiceStream) {
      entry.remoteVoiceStream = null;
      this.onRemoteVoiceStream?.(entry.peerId, null);
    }

    // Reclassify any already-received tracks if meta arrived slightly after ontrack
    this.reclassifyRemoteTracks(entry);
  }

  reclassifyRemoteTracks(entry) {
    const transceivers = entry.pc.getTransceivers ? entry.pc.getTransceivers() : [];
    const receivers = entry.pc.getReceivers();
    const { voiceStreamId, screenStreamId } = entry.remoteMeta;
    const voiceTracks = [];
    const screenTracks = [];

    const isReceiverActive = (receiver) => {
      if (!receiver?.track || receiver.track.readyState === 'ended') return false;
      const tr = transceivers.find((t) => t.receiver === receiver);
      if (
        tr &&
        tr.currentDirection &&
        tr.currentDirection !== 'recvonly' &&
        tr.currentDirection !== 'sendrecv'
      ) {
        return false;
      }
      return true;
    };

    for (const r of receivers) {
      if (!isReceiverActive(r)) continue;
      const track = r.track;
      const associatedStreamId = track._lcStreamId;
      if (track.kind === 'video') {
        if (screenStreamId && (!associatedStreamId || associatedStreamId === screenStreamId)) {
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
          screenTracks.push(track);
        }
      } else if (track.kind === 'audio') {
        if (screenStreamId && associatedStreamId === screenStreamId) {
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
          screenTracks.push(track);
        } else if (voiceStreamId && associatedStreamId === voiceStreamId) {
          this.applyReceiverLatencyHint(r, VOICE_PLAYOUT_DELAY_SEC);
          voiceTracks.push(track);
        } else if (voiceStreamId && voiceTracks.length === 0) {
          this.applyReceiverLatencyHint(r, VOICE_PLAYOUT_DELAY_SEC);
          voiceTracks.push(track);
        } else if (screenStreamId && !voiceStreamId) {
          this.applyReceiverLatencyHint(r, SCREEN_PLAYOUT_DELAY_SEC);
          screenTracks.push(track);
        }
      }
    }

    const sameTrackSet = (stream, tracks) => {
      if (!stream) return false;
      const currentIds = stream
        .getTracks()
        .map((t) => t.id)
        .sort();
      if (currentIds.length !== tracks.length) return false;
      const nextIds = tracks.map((t) => t.id).sort();
      for (let i = 0; i < currentIds.length; i += 1) {
        if (currentIds[i] !== nextIds[i]) return false;
      }
      return true;
    };

    if (voiceStreamId && voiceTracks.length > 0 && entry.profile.voiceChannel) {
      if (!sameTrackSet(entry.remoteVoiceStream, voiceTracks)) {
        const nextVoice = new MediaStream(voiceTracks);
        entry.remoteVoiceStream = nextVoice;
        this.onRemoteVoiceStream?.(entry.peerId, nextVoice);
      }
    } else if ((!voiceStreamId || voiceTracks.length === 0) && entry.remoteVoiceStream) {
      entry.remoteVoiceStream = null;
      this.onRemoteVoiceStream?.(entry.peerId, null);
    }

    if (screenStreamId && screenTracks.some((t) => t.kind === 'video')) {
      if (!sameTrackSet(entry.remoteScreenStream, screenTracks)) {
        const nextScreen = new MediaStream(screenTracks);
        entry.remoteScreenStream = nextScreen;
        this.onRemoteScreenStream?.(entry.peerId, nextScreen);
      }
    } else if (!screenStreamId && entry.remoteScreenStream) {
      entry.remoteScreenStream = null;
      this.onRemoteScreenStream?.(entry.peerId, null);
    }
  }

  handleRemoteTrack(entry, event) {
    const track = event.track;
    const stream = event.streams?.[0] || null;
    if (stream) {
      track._lcStreamId = stream.id;
    }

    const { voiceStreamId, screenStreamId } = entry.remoteMeta;

    if (track.kind === 'video') {
      this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
      track.addEventListener('unmute', () => {
        this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
      });
      if (!entry.remoteScreenStream) {
        entry.remoteScreenStream = new MediaStream();
      }
      // Replace old video track if any
      for (const old of entry.remoteScreenStream.getVideoTracks()) {
        if (old.id !== track.id) entry.remoteScreenStream.removeTrack(old);
      }
      entry.remoteScreenStream.addTrack(track);
      this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
    } else if (track.kind === 'audio') {
      const isScreenAudio =
        (screenStreamId && stream && stream.id === screenStreamId) ||
        (voiceStreamId && stream && stream.id !== voiceStreamId) ||
        (!voiceStreamId &&
          entry.remoteVoiceStream &&
          entry.remoteVoiceStream.getAudioTracks().length > 0);

      if (isScreenAudio) {
        this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
        track.addEventListener('unmute', () => {
          this.applyReceiverLatencyHint(event.receiver, SCREEN_PLAYOUT_DELAY_SEC);
        });
        if (!entry.remoteScreenStream) {
          entry.remoteScreenStream = new MediaStream();
        }
        for (const old of entry.remoteScreenStream.getAudioTracks()) {
          if (old.id !== track.id) entry.remoteScreenStream.removeTrack(old);
        }
        entry.remoteScreenStream.addTrack(track);
        this.onRemoteScreenStream?.(entry.peerId, entry.remoteScreenStream);
      } else {
        this.applyReceiverLatencyHint(event.receiver, VOICE_PLAYOUT_DELAY_SEC);
        if (!entry.remoteVoiceStream) {
          entry.remoteVoiceStream = new MediaStream();
        }
        for (const old of entry.remoteVoiceStream.getAudioTracks()) {
          if (old.id !== track.id) entry.remoteVoiceStream.removeTrack(old);
        }
        entry.remoteVoiceStream.addTrack(track);
        this.onRemoteVoiceStream?.(entry.peerId, entry.remoteVoiceStream);
      }
    }

    const onEnd = () => {
      if (entry.remoteScreenStream) {
        entry.remoteScreenStream.removeTrack(track);
        if (entry.remoteScreenStream.getVideoTracks().length === 0) {
          entry.remoteScreenStream = null;
          this.onRemoteScreenStream?.(entry.peerId, null);
        }
      }
      if (entry.remoteVoiceStream) {
        entry.remoteVoiceStream.removeTrack(track);
        if (entry.remoteVoiceStream.getAudioTracks().length === 0) {
          entry.remoteVoiceStream = null;
          this.onRemoteVoiceStream?.(entry.peerId, null);
        }
      }
    };

    track.addEventListener('ended', onEnd);
  }

  clearRemoteStreams(entry) {
    if (entry.remoteVoiceStream) {
      entry.remoteVoiceStream = null;
      this.onRemoteVoiceStream?.(entry.peerId, null);
    }
    if (entry.remoteScreenStream) {
      entry.remoteScreenStream = null;
      this.onRemoteScreenStream?.(entry.peerId, null);
    }
  }

  // Handle incoming signaling messages from /api/signal
  async handleSignals(signals) {
    for (const sig of signals) {
      const from = sig.from;
      const data = sig.data;
      if (!from || !data || from === this.localPeerId) continue;

      const entry = this.ensurePeer(from);
      const { pc } = entry;

      if (data.type === 'media-meta') {
        this.handleRemoteMediaMeta(entry, data);
        continue;
      }

      try {
        if (data.type === 'description' && data.description) {
          const description = data.description;
          const readyForOffer =
            !entry.makingOffer &&
            (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
          const offerCollision = description.type === 'offer' && !readyForOffer;

          entry.ignoreOffer = !entry.polite && offerCollision;
          if (entry.ignoreOffer) continue;

          entry.isSettingRemoteAnswerPending = description.type === 'answer';
          await this.setRemoteDescriptionEnhanced(pc, description);
          entry.isSettingRemoteAnswerPending = false;

          // Flush queued ICE candidates
          while (entry.pendingCandidates.length > 0) {
            const c = entry.pendingCandidates.shift();
            try {
              await pc.addIceCandidate(c);
            } catch {
              // ignore stale candidate
            }
          }

          if (description.type === 'offer') {
            applyVideoCodecPreferences(pc);
            const answer = await pc.createAnswer();
            await this.setLocalDescriptionEnhanced(pc, answer);
            await this.signaling.sendSignal(from, {
              type: 'description',
              description: pc.localDescription,
            });
          }
        } else if (data.type === 'candidate' && data.candidate) {
          if (!pc.remoteDescription) {
            entry.pendingCandidates.push(data.candidate);
          } else {
            try {
              await pc.addIceCandidate(data.candidate);
            } catch (err) {
              if (!entry.ignoreOffer) {
                console.warn('[RTC] ICE candidate error:', err);
              }
            }
          }
        }
      } catch (err) {
        console.warn('[RTC] signal handling error:', err);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Local Media Management (Voice + Screen Share)
  // -------------------------------------------------------------------------
  setVoiceBitrate(bps) {
    const clamped = Math.max(32_000, Math.min(256_000, Number(bps) || 160_000));
    this.voiceMaxBitrate = clamped;
    for (const entry of this.peers.values()) {
      if (entry.senders.voiceAudio) {
        this.applyAudioBitrate(entry.senders.voiceAudio, clamped);
      }
    }
  }

  setLocalVoiceStream(stream) {
    this.localVoiceStream = stream;
    this.syncMediaToAllPeers();
  }

  setLocalScreenStream(stream, presetKey = 'ultra') {
    this.localScreenStream = stream;
    this.localScreenPreset = SCREEN_PRESETS[presetKey] ? presetKey : 'ultra';
    if (!stream) {
      this.localStatsCache.clear();
    }
    this.syncMediaToAllPeers();
  }

  syncMediaToAllPeers() {
    for (const entry of this.peers.values()) {
      this.syncMediaToPeer(entry);
    }
  }

  syncMediaToPeer(entry) {
    const localProfile = this.getLocalProfile();
    const sameVoiceChannel =
      Boolean(localProfile.voiceChannel) &&
      localProfile.voiceChannel === entry.profile.voiceChannel;

    const { pc, senders } = entry;
    if (pc.signalingState === 'closed') return;

    // 1. Voice audio track
    const desiredVoiceTrack =
      sameVoiceChannel && this.localVoiceStream
        ? this.localVoiceStream.getAudioTracks()[0] || null
        : null;

    if (desiredVoiceTrack) {
      if (senders.voiceAudio) {
        if (senders.voiceAudio.track !== desiredVoiceTrack) {
          senders.voiceAudio
            .replaceTrack(desiredVoiceTrack)
            .then(() => this.applyAudioBitrate(senders.voiceAudio, this.voiceMaxBitrate))
            .catch(() => {});
        } else {
          this.applyAudioBitrate(senders.voiceAudio, this.voiceMaxBitrate);
        }
      } else {
        try {
          senders.voiceAudio = pc.addTrack(desiredVoiceTrack, this.localVoiceStream);
          this.applyAudioBitrate(senders.voiceAudio, this.voiceMaxBitrate);
        } catch {
          // ignore
        }
      }
    } else if (senders.voiceAudio) {
      try {
        pc.removeTrack(senders.voiceAudio);
      } catch {
        // ignore
      }
      senders.voiceAudio = null;
    }

    // 2. Screen video track
    const desiredScreenVideo =
      sameVoiceChannel && this.localScreenStream
        ? this.localScreenStream.getVideoTracks()[0] || null
        : null;

    if (desiredScreenVideo) {
      if (senders.screenVideo) {
        if (senders.screenVideo.track !== desiredScreenVideo) {
          senders.screenVideo
            .replaceTrack(desiredScreenVideo)
            .then(() => this.applyVideoBitrate(senders.screenVideo))
            .catch(() => {});
        } else {
          this.applyVideoBitrate(senders.screenVideo);
        }
      } else {
        try {
          senders.screenVideo = pc.addTrack(desiredScreenVideo, this.localScreenStream);
          applyVideoCodecPreferences(pc, senders.screenVideo);
          this.applyVideoBitrate(senders.screenVideo);
        } catch {
          // ignore
        }
      }
    } else if (senders.screenVideo) {
      try {
        pc.removeTrack(senders.screenVideo);
      } catch {
        // ignore
      }
      senders.screenVideo = null;
    }

    // 3. Screen system/tab audio track
    const desiredScreenAudio =
      sameVoiceChannel && this.localScreenStream
        ? this.localScreenStream.getAudioTracks()[0] || null
        : null;

    if (desiredScreenAudio) {
      if (senders.screenAudio) {
        if (senders.screenAudio.track !== desiredScreenAudio) {
          senders.screenAudio
            .replaceTrack(desiredScreenAudio)
            .then(() => this.applyAudioBitrate(senders.screenAudio, this.screenAudioMaxBitrate))
            .catch(() => {});
        } else {
          this.applyAudioBitrate(senders.screenAudio, this.screenAudioMaxBitrate);
        }
      } else {
        try {
          senders.screenAudio = pc.addTrack(desiredScreenAudio, this.localScreenStream);
          this.applyAudioBitrate(senders.screenAudio, this.screenAudioMaxBitrate);
        } catch {
          // ignore
        }
      }
    } else if (senders.screenAudio) {
      try {
        pc.removeTrack(senders.screenAudio);
      } catch {
        // ignore
      }
      senders.screenAudio = null;
    }

    // Notify peer of stream IDs so ontrack classifies voice vs screen cleanly
    this.sendMediaMetaToPeer(entry, sameVoiceChannel);
  }

  applyAudioBitrate(sender, maxBitrate = 160_000) {
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = maxBitrate;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      sender.setParameters(params).catch(() => {
        // Fallback for browsers that reject priority/networkPriority fields
        try {
          const fallback = sender.getParameters();
          if (!fallback.encodings || fallback.encodings.length === 0) {
            fallback.encodings = [{}];
          }
          fallback.encodings[0].maxBitrate = maxBitrate;
          sender.setParameters(fallback).catch(() => {});
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore if browser blocks early setParameters
    }
  }

  applyVideoBitrate(sender) {
    if (!sender) return;
    try {
      const preset = SCREEN_PRESETS[this.localScreenPreset] || SCREEN_PRESETS.ultra;
      const degradation = preset.degradation || 'maintain-resolution';
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = preset.maxBitrate;
      params.encodings[0].maxFramerate = preset.frameRate;
      params.encodings[0].scaleResolutionDownBy = 1;
      params.encodings[0].priority = 'high';
      params.encodings[0].networkPriority = 'high';
      params.degradationPreference = degradation;

      sender.setParameters(params).catch(() => {
        // Fallback 1: omit priority/networkPriority while preserving maintain-framerate & 60fps caps
        try {
          const fallback1 = sender.getParameters();
          if (!fallback1.encodings || fallback1.encodings.length === 0) {
            fallback1.encodings = [{}];
          }
          fallback1.encodings[0].maxBitrate = preset.maxBitrate;
          fallback1.encodings[0].maxFramerate = preset.frameRate;
          fallback1.encodings[0].scaleResolutionDownBy = 1;
          fallback1.degradationPreference = degradation;
          sender.setParameters(fallback1).catch(() => {
            // Fallback 2: minimal bitrate + framerate caps for strict browsers
            try {
              const fallback2 = sender.getParameters();
              if (!fallback2.encodings || fallback2.encodings.length === 0) {
                fallback2.encodings = [{}];
              }
              fallback2.encodings[0].maxBitrate = preset.maxBitrate;
              fallback2.encodings[0].maxFramerate = preset.frameRate;
              sender.setParameters(fallback2).catch(() => {});
            } catch {
              // ignore
            }
          });
        } catch {
          // ignore
        }
      });
    } catch {
      // Some browsers don't allow setting parameters immediately
    }
  }

  sendMediaMetaToPeer(entry, sameVoiceChannel = null) {
    const localProfile = this.getLocalProfile();
    const inSame =
      sameVoiceChannel !== null
        ? sameVoiceChannel
        : Boolean(localProfile.voiceChannel) &&
          localProfile.voiceChannel === entry.profile.voiceChannel;

    this.mediaMetaSeq += 1;
    const payload = {
      type: 'media-meta',
      seq: this.mediaMetaSeq,
      voiceStreamId: inSame && this.localVoiceStream ? this.localVoiceStream.id : null,
      screenStreamId: inSame && this.localScreenStream ? this.localScreenStream.id : null,
      screenPreset: this.localScreenPreset,
    };

    if (!this.sendToPeer(entry, payload)) {
      // Fallback over signaling if DataChannel isn't open yet
      this.signaling.sendSignal(entry.peerId, payload);
    }
  }

  // -------------------------------------------------------------------------
  // DataChannel Messaging & Real-Time WebRTC Telemetry
  // -------------------------------------------------------------------------
  sendToPeer(entry, obj) {
    if (entry.dc && entry.dc.readyState === 'open') {
      try {
        entry.dc.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  broadcast(obj) {
    let sent = 0;
    for (const entry of this.peers.values()) {
      if (this.sendToPeer(entry, obj)) sent += 1;
    }
    return sent;
  }

  broadcastState() {
    this.broadcast({
      type: 'state',
      profile: this.getLocalProfile(),
    });
  }

  sendPings() {
    const now = performance.now();
    for (const entry of this.peers.values()) {
      this.sendToPeer(entry, { type: 'ping', ts: now });
    }
  }

  async resolveCodecName(stats, codecId, pc) {
    if (!codecId) return null;
    const direct = stats?.get?.(codecId);
    if (direct) return formatCodecName(direct);
    if (pc) {
      try {
        const fullStats = await pc.getStats();
        return formatCodecName(fullStats.get(codecId));
      } catch {
        // ignore
      }
    }
    return null;
  }

  async getLiveStreamStats(targetPeerId) {
    if (!targetPeerId) return null;

    // 1. Local outbound screen stream telemetry
    if (targetPeerId === 'local') {
      if (!this.localScreenStream) return null;
      const localVideoTrack = this.localScreenStream.getVideoTracks()[0] || null;
      const vSettings = localVideoTrack?.getSettings?.() || {};

      // Pick the healthiest peer currently receiving our screen video
      let chosenEntry = null;
      for (const entry of this.peers.values()) {
        if (!entry.senders.screenVideo) continue;
        const connected =
          entry.pc.connectionState === 'connected' ||
          entry.pc.iceConnectionState === 'connected' ||
          entry.pc.iceConnectionState === 'completed';
        if (connected) {
          chosenEntry = entry;
          break;
        }
        if (!chosenEntry) chosenEntry = entry;
      }

      if (!chosenEntry) {
        // Solo preview (no remote peers yet) — still return truthful local capture info
        return {
          videoKbps: 0,
          audioKbps: 0,
          fps: vSettings.frameRate ? Math.round(vSettings.frameRate) : null,
          width: vSettings.width || null,
          height: vSettings.height || null,
          videoCodec: null,
          audioCodec: null,
        };
      }

      let videoKbps = 0;
      let audioKbps = 0;
      let fps = vSettings.frameRate ? Math.round(vSettings.frameRate) : null;
      let width = vSettings.width || null;
      let height = vSettings.height || null;
      let videoCodec = null;
      let audioCodec = null;

      try {
        const vStats = await chosenEntry.senders.screenVideo.getStats();
        let outVideo = null;
        vStats.forEach((r) => {
          if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
            outVideo = r;
          }
        });
        if (outVideo) {
          videoKbps = computeDeltaKbps(
            this.localStatsCache,
            `lv:${chosenEntry.peerId}:${outVideo.id}`,
            outVideo.bytesSent,
            outVideo.timestamp
          );
          if (typeof outVideo.framesPerSecond === 'number') {
            fps = Math.round(outVideo.framesPerSecond);
          } else {
            const calcFps = computeDeltaFps(
              this.localStatsCache,
              `lvf:${chosenEntry.peerId}:${outVideo.id}`,
              outVideo.framesEncoded,
              outVideo.timestamp
            );
            if (calcFps !== null) fps = calcFps;
          }
          if (outVideo.frameWidth) width = outVideo.frameWidth;
          if (outVideo.frameHeight) height = outVideo.frameHeight;
          videoCodec = await this.resolveCodecName(vStats, outVideo.codecId, chosenEntry.pc);
        }

        if (chosenEntry.senders.screenAudio) {
          const aStats = await chosenEntry.senders.screenAudio.getStats();
          let outAudio = null;
          aStats.forEach((r) => {
            if (r.type === 'outbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
              outAudio = r;
            }
          });
          if (outAudio) {
            audioKbps = computeDeltaKbps(
              this.localStatsCache,
              `la:${chosenEntry.peerId}:${outAudio.id}`,
              outAudio.bytesSent,
              outAudio.timestamp
            );
            audioCodec = await this.resolveCodecName(aStats, outAudio.codecId, chosenEntry.pc);
          }
        }
      } catch {
        // Return fallback local capture settings on transient stats error
      }

      return { videoKbps, audioKbps, fps, width, height, videoCodec, audioCodec };
    }

    // 2. Remote inbound screen stream telemetry
    const entry = this.peers.get(targetPeerId);
    if (!entry || !entry.remoteScreenStream) return null;

    const vTrack = entry.remoteScreenStream.getVideoTracks()[0] || null;
    if (!vTrack) return null;
    const aTrack = entry.remoteScreenStream.getAudioTracks()[0] || null;
    const vSettings = vTrack.getSettings?.() || {};

    const receivers = entry.pc.getReceivers ? entry.pc.getReceivers() : [];
    const vReceiver = receivers.find((r) => r.track === vTrack) || null;
    const aReceiver = aTrack ? receivers.find((r) => r.track === aTrack) || null : null;

    let videoKbps = 0;
    let audioKbps = 0;
    let fps = vSettings.frameRate ? Math.round(vSettings.frameRate) : null;
    let width = vSettings.width || null;
    let height = vSettings.height || null;
    let videoCodec = null;
    let audioCodec = null;

    try {
      if (vReceiver) {
        const vStats = await vReceiver.getStats();
        let inVideo = null;
        vStats.forEach((r) => {
          if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
            inVideo = r;
          }
        });
        if (inVideo) {
          videoKbps = computeDeltaKbps(
            entry.liveStatsCache,
            `rv:${inVideo.id}`,
            inVideo.bytesReceived,
            inVideo.timestamp
          );
          if (typeof inVideo.framesPerSecond === 'number') {
            fps = Math.round(inVideo.framesPerSecond);
          } else {
            const calcFps = computeDeltaFps(
              entry.liveStatsCache,
              `rvf:${inVideo.id}`,
              inVideo.framesDecoded,
              inVideo.timestamp
            );
            if (calcFps !== null) fps = calcFps;
          }
          if (inVideo.frameWidth) width = inVideo.frameWidth;
          if (inVideo.frameHeight) height = inVideo.frameHeight;
          videoCodec = await this.resolveCodecName(vStats, inVideo.codecId, entry.pc);
        }
      }

      if (aReceiver) {
        const aStats = await aReceiver.getStats();
        let inAudio = null;
        aStats.forEach((r) => {
          if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
            inAudio = r;
          }
        });
        if (inAudio) {
          audioKbps = computeDeltaKbps(
            entry.liveStatsCache,
            `ra:${inAudio.id}`,
            inAudio.bytesReceived,
            inAudio.timestamp
          );
          audioCodec = await this.resolveCodecName(aStats, inAudio.codecId, entry.pc);
        }
      }
    } catch {
      // ignore transient getStats errors
    }

    return { videoKbps, audioKbps, fps, width, height, videoCodec, audioCodec };
  }

  async getDiagnostics() {
    const items = [];
    for (const entry of this.peers.values()) {
      let candidateType = '—';
      let rttMs = entry.rttMs;
      let inAudioKbps = 0;
      let outAudioKbps = 0;
      let inVideoKbps = 0;
      let outVideoKbps = 0;
      let videoFps = null;
      let audioCodec = null;
      let videoCodec = null;
      let jitterMs = null;

      const hasOutboundVideo = Boolean(entry.senders.screenVideo);
      const hasInboundVideo = Boolean(entry.remoteScreenStream?.getVideoTracks?.().length);
      const hasOutboundAudio = Boolean(entry.senders.voiceAudio || entry.senders.screenAudio);
      const hasInboundAudio = Boolean(
        entry.remoteVoiceStream?.getAudioTracks?.().length ||
          entry.remoteScreenStream?.getAudioTracks?.().length
      );

      try {
        const stats = await entry.pc.getStats();
        let activePair = null;
        const candidates = new Map();
        const codecs = new Map();

        stats.forEach((report) => {
          if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
            candidates.set(report.id, report);
          } else if (report.type === 'codec') {
            codecs.set(report.id, report);
          } else if (
            report.type === 'candidate-pair' &&
            (report.nominated || report.state === 'succeeded')
          ) {
            if (!activePair || report.nominated) {
              activePair = report;
            }
          }
        });

        if (activePair) {
          if (typeof activePair.currentRoundTripTime === 'number') {
            rttMs = Math.round(activePair.currentRoundTripTime * 1000);
          }
          const localC = candidates.get(activePair.localCandidateId);
          const remoteC = candidates.get(activePair.remoteCandidateId);
          if (localC || remoteC) {
            candidateType = `${localC?.candidateType || '?'} ↔ ${remoteC?.candidateType || '?'}`;
          }
        }

        let audioJitterSec = null;
        let videoJitterSec = null;

        stats.forEach((report) => {
          const kind = report.kind || report.mediaType;

          if (report.type === 'inbound-rtp') {
            if (kind === 'audio' && hasInboundAudio) {
              const kbps = computeDeltaKbps(
                entry.diagStatsCache,
                `in-a:${report.id}`,
                report.bytesReceived,
                report.timestamp
              );
              inAudioKbps += kbps;
              if (!audioCodec && report.codecId) {
                audioCodec = formatCodecName(codecs.get(report.codecId));
              }
              if (typeof report.jitter === 'number') {
                audioJitterSec =
                  audioJitterSec === null
                    ? report.jitter
                    : Math.max(audioJitterSec, report.jitter);
              }
            } else if (kind === 'video' && hasInboundVideo) {
              const kbps = computeDeltaKbps(
                entry.diagStatsCache,
                `in-v:${report.id}`,
                report.bytesReceived,
                report.timestamp
              );
              inVideoKbps += kbps;
              if (!videoCodec && report.codecId) {
                videoCodec = formatCodecName(codecs.get(report.codecId));
              }
              if (typeof report.framesPerSecond === 'number') {
                videoFps = Math.round(report.framesPerSecond);
              } else {
                const calcFps = computeDeltaFps(
                  entry.diagStatsCache,
                  `in-vf:${report.id}`,
                  report.framesDecoded,
                  report.timestamp
                );
                if (calcFps !== null) videoFps = calcFps;
              }
              if (typeof report.jitter === 'number') {
                videoJitterSec =
                  videoJitterSec === null
                    ? report.jitter
                    : Math.max(videoJitterSec, report.jitter);
              }
            }
          } else if (report.type === 'outbound-rtp') {
            if (kind === 'audio' && hasOutboundAudio) {
              const kbps = computeDeltaKbps(
                entry.diagStatsCache,
                `out-a:${report.id}`,
                report.bytesSent,
                report.timestamp
              );
              outAudioKbps += kbps;
              if (!audioCodec && report.codecId) {
                audioCodec = formatCodecName(codecs.get(report.codecId));
              }
            } else if (kind === 'video' && hasOutboundVideo) {
              const kbps = computeDeltaKbps(
                entry.diagStatsCache,
                `out-v:${report.id}`,
                report.bytesSent,
                report.timestamp
              );
              outVideoKbps += kbps;
              if (!videoCodec && report.codecId) {
                videoCodec = formatCodecName(codecs.get(report.codecId));
              }
              if (videoFps === null) {
                if (typeof report.framesPerSecond === 'number') {
                  videoFps = Math.round(report.framesPerSecond);
                } else {
                  const calcFps = computeDeltaFps(
                    entry.diagStatsCache,
                    `out-vf:${report.id}`,
                    report.framesEncoded,
                    report.timestamp
                  );
                  if (calcFps !== null) videoFps = calcFps;
                }
              }
            }
          } else if (report.type === 'remote-inbound-rtp') {
            if (
              kind === 'audio' &&
              audioJitterSec === null &&
              typeof report.jitter === 'number'
            ) {
              audioJitterSec = report.jitter;
            }
          }
        });

        const chosenJitter = audioJitterSec !== null ? audioJitterSec : videoJitterSec;
        if (chosenJitter !== null) {
          jitterMs = Math.round(chosenJitter * 1000 * 10) / 10;
        }
      } catch {
        // ignore
      }

      const audioKbps = Math.max(inAudioKbps, outAudioKbps);
      const videoKbps = Math.max(inVideoKbps, outVideoKbps);

      items.push({
        peerId: entry.peerId,
        name: entry.profile.name,
        connectionState: entry.connectionState,
        dcState: entry.dc?.readyState || 'closed',
        rttMs,
        candidateType,
        audioKbps,
        videoKbps,
        videoFps,
        audioCodec,
        videoCodec,
        jitterMs,
      });
    }
    return items;
  }

  removePeer(remotePeerId) {
    const entry = this.peers.get(remotePeerId);
    if (!entry) return;
    this.clearRemoteStreams(entry);
    try {
      entry.fileDc?.close();
    } catch {
      // ignore
    }
    this.onFileChannelClose?.(remotePeerId);
    try {
      entry.dc?.close();
    } catch {
      // ignore
    }
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
    this.peers.delete(remotePeerId);
    this.updateSignalingP2PCount();
  }

  destroy() {
    this.broadcast({ type: 'bye' });
    clearInterval(this.pingTimer);
    this.localStatsCache.clear();
    for (const id of Array.from(this.peers.keys())) {
      this.removePeer(id);
    }
  }
}
