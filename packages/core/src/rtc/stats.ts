// Real-time WebRTC delta telemetry helpers (bitrate, fps, playout delay, codecs, diagnostics).

import type {
  DeltaCountEntry,
  DeltaFpsEntry,
  DeltaKbpsEntry,
  DeltaPacketLossEntry,
  DeltaPlayoutEntry,
  DeltaRatioEntry,
  PeerEntry,
  RTCLiveStreamStats,
  RTCPeerDiagnostic,
  StatsCacheEntry,
} from './types.js';

const HW_IMPL_RE =
  /AMF|NVENC|QSV|MediaFoundation|D3D11|DXVA|MediaCodec|VideoToolbox|External|VAAPI/i;
const SW_IMPL_RE = /libvpx|OpenH264|libaom|FFmpeg|dav1d|Software/i;

export function inferHwAccelerated(
  powerEfficient: unknown,
  impl: string | null | undefined
): boolean | null {
  if (typeof powerEfficient === 'boolean') return powerEfficient;
  if (typeof impl === 'string' && impl.trim().length > 0) {
    if (HW_IMPL_RE.test(impl)) return true;
    if (SW_IMPL_RE.test(impl)) return false;
  }
  return null;
}

export function formatCodecName(codecReport: Record<string, unknown> | undefined): string | null {
  const mimeType = typeof codecReport?.mimeType === 'string' ? codecReport.mimeType : '';
  if (!mimeType) return null;
  const raw = mimeType.split('/')[1] || mimeType;
  const lower = raw.toLowerCase();
  if (lower === 'opus') return 'Opus';
  if (lower === 'h264') return 'H264';
  if (lower === 'vp9') return 'VP9';
  if (lower === 'vp8') return 'VP8';
  if (lower === 'av1' || lower === 'av1x') return 'AV1';
  return raw.toUpperCase();
}

export function computeDeltaKbps(
  cacheMap: Map<string, StatsCacheEntry>,
  key: string,
  bytes: unknown,
  timestampMs: unknown,
  minWindowMs = 200
): number {
  if (typeof bytes !== 'number' || typeof timestampMs !== 'number') return 0;
  const prev = cacheMap.get(key) as DeltaKbpsEntry | undefined;
  if (!prev) {
    cacheMap.set(key, { bytes, ts: timestampMs, kbps: 0 });
    return 0;
  }
  const dtMs = timestampMs - prev.ts;
  const dBytes = bytes - prev.bytes;
  if (dtMs < minWindowMs) return prev.kbps;
  if (dBytes < 0) {
    cacheMap.set(key, { bytes, ts: timestampMs, kbps: 0 });
    return 0;
  }
  const kbps = Math.round((dBytes * 8) / dtMs);
  cacheMap.set(key, { bytes, ts: timestampMs, kbps });
  return kbps;
}

export function computeDeltaFps(
  cacheMap: Map<string, StatsCacheEntry>,
  key: string,
  frames: unknown,
  timestampMs: unknown,
  minWindowMs = 200
): number | null {
  if (typeof frames !== 'number' || typeof timestampMs !== 'number') return null;
  const prev = cacheMap.get(key) as DeltaFpsEntry | undefined;
  if (!prev) {
    cacheMap.set(key, { frames, ts: timestampMs, fps: null });
    return null;
  }
  const dtMs = timestampMs - prev.ts;
  const dFrames = frames - prev.frames;
  if (dtMs < minWindowMs) return prev.fps;
  if (dFrames < 0) {
    cacheMap.set(key, { frames, ts: timestampMs, fps: null });
    return null;
  }
  const fps = Math.round((dFrames * 1000) / dtMs);
  cacheMap.set(key, { frames, ts: timestampMs, fps });
  return fps;
}

export function computePlayoutDelayMs(
  cacheMap: Map<string, StatsCacheEntry>,
  key: string,
  delaySec: unknown,
  emittedCount: unknown,
  returnOnSeed = true
): number | null {
  if (
    typeof delaySec !== 'number' ||
    !Number.isFinite(delaySec) ||
    delaySec < 0 ||
    typeof emittedCount !== 'number' ||
    !Number.isFinite(emittedCount) ||
    emittedCount <= 0
  ) {
    return null;
  }
  const prev = cacheMap.get(key) as DeltaPlayoutEntry | undefined;
  if (!prev || emittedCount < prev.emittedCount || delaySec < prev.delaySec) {
    const avgMs = Math.round((delaySec / emittedCount) * 1000 * 10) / 10;
    cacheMap.set(key, { delaySec, emittedCount, delayMs: returnOnSeed ? avgMs : null });
    return returnOnSeed ? avgMs : null;
  }
  const dCount = emittedCount - prev.emittedCount;
  const dDelay = delaySec - prev.delaySec;
  if (dCount <= 0) {
    return prev.delayMs;
  }
  const liveMs = Math.round((dDelay / dCount) * 1000 * 10) / 10;
  cacheMap.set(key, { delaySec, emittedCount, delayMs: liveMs });
  return liveMs;
}

export function computeDeltaRatioMs(
  cacheMap: Map<string, StatsCacheEntry>,
  key: string,
  totalSec: unknown,
  count: unknown,
  returnOnSeed = false
): number | null {
  if (
    typeof totalSec !== 'number' ||
    !Number.isFinite(totalSec) ||
    totalSec < 0 ||
    typeof count !== 'number' ||
    !Number.isFinite(count) ||
    count <= 0
  ) {
    return null;
  }
  const prev = cacheMap.get(key) as DeltaRatioEntry | undefined;
  if (!prev || count < prev.count || totalSec < prev.totalSec) {
    const avgMs = Math.round((totalSec / count) * 1000 * 10) / 10;
    const seeded = returnOnSeed ? avgMs : null;
    cacheMap.set(key, { totalSec, count, valueMs: seeded });
    return seeded;
  }
  const dCount = count - prev.count;
  const dSec = totalSec - prev.totalSec;
  if (dCount <= 0) {
    return prev.valueMs;
  }
  const liveMs = Math.round((dSec / dCount) * 1000 * 10) / 10;
  cacheMap.set(key, { totalSec, count, valueMs: liveMs });
  return liveMs;
}

export function computeDeltaPacketLossPct(
  cacheMap: Map<string, StatsCacheEntry>,
  key: string,
  recv: unknown,
  lost: unknown
): number | null {
  if (
    typeof recv !== 'number' ||
    !Number.isFinite(recv) ||
    recv < 0 ||
    typeof lost !== 'number' ||
    !Number.isFinite(lost)
  ) {
    return null;
  }
  const cleanLost = Math.max(0, lost);
  const prev = cacheMap.get(key) as DeltaPacketLossEntry | undefined;
  if (!prev || recv < prev.packets || cleanLost < prev.lost) {
    const total = recv + cleanLost;
    const pct = total > 0 ? Math.round((cleanLost / total) * 1000) / 10 : null;
    cacheMap.set(key, { packets: recv, lost: cleanLost, lossPct: pct });
    return pct;
  }
  const dRecv = recv - prev.packets;
  const dLost = cleanLost - prev.lost;
  const dTotal = dRecv + dLost;
  if (dTotal <= 0) {
    return prev.lossPct;
  }
  const pct = Math.round((dLost / dTotal) * 1000) / 10;
  cacheMap.set(key, { packets: recv, lost: cleanLost, lossPct: pct });
  return pct;
}

export function computeDeltaCount(
  cacheMap: Map<string, StatsCacheEntry>,
  key: string,
  count: unknown
): number | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    return null;
  }
  const prev = cacheMap.get(key) as DeltaCountEntry | undefined;
  if (!prev || count < prev.count) {
    cacheMap.set(key, { count, delta: 0 });
    return 0;
  }
  const delta = Math.round(count - prev.count);
  cacheMap.set(key, { count, delta });
  return delta;
}

function sumPresentStages(stages: ReadonlyArray<number | null>): number | null {
  let hasAny = false;
  let total = 0;
  for (const val of stages) {
    if (val !== null && Number.isFinite(val)) {
      total += val;
      hasAny = true;
    }
  }
  return hasAny ? Math.round(total * 10) / 10 : null;
}

function computeOneWayNetworkMs(rttMs: number | null): number | null {
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) return null;
  return Math.round((rttMs / 2) * 10) / 10;
}

const codecNameCacheByPc = new WeakMap<RTCPeerConnection, Map<string, string | null>>();

export async function resolveCodecName(
  stats: RTCStatsReport | null,
  codecId: unknown,
  pc: RTCPeerConnection
): Promise<string | null> {
  if (typeof codecId !== 'string' || !codecId) return null;
  let cache = codecNameCacheByPc.get(pc);
  const direct = stats?.get(codecId) as Record<string, unknown> | undefined;
  if (direct) {
    const formatted = formatCodecName(direct);
    if (!cache) {
      cache = new Map<string, string | null>();
      codecNameCacheByPc.set(pc, cache);
    }
    cache.set(codecId, formatted);
    return formatted;
  }
  if (cache && cache.has(codecId)) {
    return cache.get(codecId) ?? null;
  }
  try {
    const fullStats = await pc.getStats();
    if (!cache) {
      cache = new Map<string, string | null>();
      codecNameCacheByPc.set(pc, cache);
    }
    fullStats.forEach((entry) => {
      const rec = entry as unknown as Record<string, unknown>;
      if (rec?.type === 'codec' && typeof rec.id === 'string') {
        cache!.set(rec.id, formatCodecName(rec));
      }
    });
    if (!cache.has(codecId)) {
      const exact = formatCodecName(fullStats.get(codecId) as Record<string, unknown> | undefined);
      cache.set(codecId, exact);
      return exact;
    }
    return cache.get(codecId) ?? null;
  } catch {
    return null;
  }
}

export async function collectLocalScreenLiveStats(
  localScreenStream: MediaStream,
  peers: Iterable<PeerEntry>,
  localStatsCache: Map<string, StatsCacheEntry>
): Promise<RTCLiveStreamStats> {
  const localVideoTrack = localScreenStream.getVideoTracks()[0] ?? null;
  const vSettings = localVideoTrack?.getSettings?.() ?? {};

  let chosenEntry: PeerEntry | null = null;
  for (const entry of peers) {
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
    return {
      videoKbps: 0,
      audioKbps: 0,
      fps: vSettings.frameRate ? Math.round(vSettings.frameRate) : null,
      width: vSettings.width ?? null,
      height: vSettings.height ?? null,
      videoCodec: null,
      audioCodec: null,
      playoutDelayMs: null,
      jitterMs: null,
      encodeDelayMs: null,
      decodeDelayMs: null,
      packetSendDelayMs: null,
      jitterBufferDelayMs: null,
      oneWayNetworkMs: null,
      estimatedE2eMs: null,
      framesDropped: null,
      packetLossPct: null,
      encoderImpl: null,
      decoderImpl: null,
      hwAccelerated: null,
      qualityLimitationReason: null,
    };
  }

  let videoKbps = 0;
  let audioKbps = 0;
  let fps = vSettings.frameRate ? Math.round(vSettings.frameRate) : null;
  let width = vSettings.width ?? null;
  let height = vSettings.height ?? null;
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;
  let jitterMs: number | null = null;
  let encodeDelayMs: number | null = null;
  let packetSendDelayMs: number | null = null;
  let packetLossPct: number | null = null;
  let encoderImpl: string | null = null;
  let hwAccelerated: boolean | null = null;
  let qualityLimitationReason: string | null = null;
  let rtpRttMs: number | null = null;

  try {
    const vSender = chosenEntry.senders.screenVideo;
    if (vSender) {
      const vStats = await vSender.getStats();
      let outVideo: Record<string, unknown> | null = null;
      vStats.forEach((raw) => {
        const r = raw as Record<string, unknown>;
        if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
          outVideo = r;
        } else if (
          r.type === 'remote-inbound-rtp' &&
          (r.kind === 'video' || r.mediaType === 'video')
        ) {
          if (typeof r.jitter === 'number' && Number.isFinite(r.jitter)) {
            jitterMs = Math.round(r.jitter * 1000 * 10) / 10;
          }
          if (
            typeof r.fractionLost === 'number' &&
            Number.isFinite(r.fractionLost) &&
            r.fractionLost >= 0
          ) {
            packetLossPct = Math.round(r.fractionLost * 1000) / 10;
          }
          if (
            typeof r.roundTripTime === 'number' &&
            Number.isFinite(r.roundTripTime) &&
            r.roundTripTime >= 0
          ) {
            rtpRttMs = Math.round(r.roundTripTime * 1000);
          }
        }
      });
      if (outVideo) {
        const ov = outVideo as Record<string, unknown>;
        const ovId = String(ov.id);
        videoKbps = computeDeltaKbps(
          localStatsCache,
          `lv:${chosenEntry.peerId}:${ovId}`,
          ov.bytesSent,
          ov.timestamp
        );
        if (typeof ov.framesPerSecond === 'number') {
          fps = Math.round(ov.framesPerSecond);
        } else {
          const calcFps = computeDeltaFps(
            localStatsCache,
            `lvf:${chosenEntry.peerId}:${ovId}`,
            ov.framesEncoded,
            ov.timestamp
          );
          if (calcFps !== null) fps = calcFps;
        }
        if (typeof ov.frameWidth === 'number') width = ov.frameWidth;
        if (typeof ov.frameHeight === 'number') height = ov.frameHeight;
        encodeDelayMs = computeDeltaRatioMs(
          localStatsCache,
          `lve:${chosenEntry.peerId}:${ovId}`,
          ov.totalEncodeTime,
          ov.framesEncoded,
          false
        );
        packetSendDelayMs = computeDeltaRatioMs(
          localStatsCache,
          `lvps:${chosenEntry.peerId}:${ovId}`,
          ov.totalPacketSendDelay,
          ov.packetsSent,
          false
        );
        if (typeof ov.encoderImplementation === 'string' && ov.encoderImplementation.length > 0) {
          encoderImpl = ov.encoderImplementation;
        }
        hwAccelerated = inferHwAccelerated(ov.powerEfficientEncoder, encoderImpl);
        if (
          typeof ov.qualityLimitationReason === 'string' &&
          ov.qualityLimitationReason.length > 0
        ) {
          qualityLimitationReason = ov.qualityLimitationReason;
        }
        videoCodec = await resolveCodecName(vStats, ov.codecId, chosenEntry.pc);
      }
    }

    if (chosenEntry.senders.screenAudio) {
      const aStats = await chosenEntry.senders.screenAudio.getStats();
      let outAudio: Record<string, unknown> | null = null;
      aStats.forEach((raw) => {
        const r = raw as Record<string, unknown>;
        if (r.type === 'outbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
          outAudio = r;
        }
      });
      if (outAudio) {
        const oa = outAudio as Record<string, unknown>;
        audioKbps = computeDeltaKbps(
          localStatsCache,
          `la:${chosenEntry.peerId}:${String(oa.id)}`,
          oa.bytesSent,
          oa.timestamp
        );
        audioCodec = await resolveCodecName(aStats, oa.codecId, chosenEntry.pc);
      }
    }
  } catch {
    // ignore transient stats error
  }

  const effectiveRtt = chosenEntry.rttMs ?? rtpRttMs;
  const oneWayNetworkMs = computeOneWayNetworkMs(effectiveRtt);
  const estimatedE2eMs = sumPresentStages([encodeDelayMs, packetSendDelayMs, oneWayNetworkMs]);

  return {
    videoKbps,
    audioKbps,
    fps,
    width,
    height,
    videoCodec,
    audioCodec,
    playoutDelayMs: null,
    jitterMs,
    encodeDelayMs,
    decodeDelayMs: null,
    packetSendDelayMs,
    jitterBufferDelayMs: null,
    oneWayNetworkMs,
    estimatedE2eMs,
    framesDropped: null,
    packetLossPct,
    encoderImpl,
    decoderImpl: null,
    hwAccelerated,
    qualityLimitationReason,
  };
}

export async function collectRemoteScreenLiveStats(
  entry: PeerEntry
): Promise<RTCLiveStreamStats | null> {
  if (!entry.remoteScreenStream) return null;

  const vTrack = entry.remoteScreenStream.getVideoTracks()[0] ?? null;
  if (!vTrack) return null;
  const aTrack = entry.remoteScreenStream.getAudioTracks()[0] ?? null;
  const vSettings = vTrack.getSettings?.() ?? {};

  const receivers = entry.pc.getReceivers ? entry.pc.getReceivers() : [];
  const vReceiver = receivers.find((r) => r.track === vTrack) ?? null;
  const aReceiver = aTrack ? receivers.find((r) => r.track === aTrack) ?? null : null;

  let videoKbps = 0;
  let audioKbps = 0;
  let fps = vSettings.frameRate ? Math.round(vSettings.frameRate) : null;
  let width = vSettings.width ?? null;
  let height = vSettings.height ?? null;
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;
  let playoutDelayMs: number | null = null;
  let jitterMs: number | null = null;
  let decodeDelayMs: number | null = null;
  let framesDecoded: number | null = null;
  let framesDropped: number | null = null;
  let packetLossPct: number | null = null;
  let decoderImpl: string | null = null;
  let hwAccelerated: boolean | null = null;

  try {
    if (vReceiver) {
      const vStats = await vReceiver.getStats();
      let inVideo: Record<string, unknown> | null = null;
      vStats.forEach((raw) => {
        const r = raw as Record<string, unknown>;
        if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
          inVideo = r;
        }
      });
      if (inVideo) {
        const iv = inVideo as Record<string, unknown>;
        const ivId = String(iv.id);
        videoKbps = computeDeltaKbps(
          entry.liveStatsCache,
          `rv:${ivId}`,
          iv.bytesReceived,
          iv.timestamp
        );
        if (typeof iv.framesPerSecond === 'number') {
          fps = Math.round(iv.framesPerSecond);
        } else {
          const calcFps = computeDeltaFps(
            entry.liveStatsCache,
            `rvf:${ivId}`,
            iv.framesDecoded,
            iv.timestamp
          );
          if (calcFps !== null) fps = calcFps;
        }
        if (typeof iv.frameWidth === 'number') width = iv.frameWidth;
        if (typeof iv.frameHeight === 'number') height = iv.frameHeight;
        playoutDelayMs = computePlayoutDelayMs(
          entry.liveStatsCache,
          `rvpd:${ivId}`,
          iv.jitterBufferDelay,
          iv.jitterBufferEmittedCount,
          false
        );
        decodeDelayMs = computeDeltaRatioMs(
          entry.liveStatsCache,
          `rvdec:${ivId}`,
          iv.totalDecodeTime,
          iv.framesDecoded,
          false
        );
        if (typeof iv.framesDecoded === 'number' && Number.isFinite(iv.framesDecoded)) {
          framesDecoded = iv.framesDecoded;
        }
        framesDropped = computeDeltaCount(
          entry.liveStatsCache,
          `rvdrop:${ivId}`,
          iv.framesDropped
        );
        packetLossPct = computeDeltaPacketLossPct(
          entry.liveStatsCache,
          `rvloss:${ivId}`,
          iv.packetsReceived,
          iv.packetsLost
        );
        if (typeof iv.decoderImplementation === 'string' && iv.decoderImplementation.length > 0) {
          decoderImpl = iv.decoderImplementation;
        }
        hwAccelerated = inferHwAccelerated(iv.powerEfficientDecoder, decoderImpl);
        if (typeof iv.jitter === 'number' && Number.isFinite(iv.jitter)) {
          jitterMs = Math.round(iv.jitter * 1000 * 10) / 10;
        }
        videoCodec = await resolveCodecName(vStats, iv.codecId, entry.pc);
      }
    }

    if (aReceiver) {
      const aStats = await aReceiver.getStats();
      let inAudio: Record<string, unknown> | null = null;
      aStats.forEach((raw) => {
        const r = raw as Record<string, unknown>;
        if (r.type === 'inbound-rtp' && (r.kind === 'audio' || r.mediaType === 'audio')) {
          inAudio = r;
        }
      });
      if (inAudio) {
        const ia = inAudio as Record<string, unknown>;
        audioKbps = computeDeltaKbps(
          entry.liveStatsCache,
          `ra:${String(ia.id)}`,
          ia.bytesReceived,
          ia.timestamp
        );
        if (jitterMs === null && typeof ia.jitter === 'number' && Number.isFinite(ia.jitter)) {
          jitterMs = Math.round(ia.jitter * 1000 * 10) / 10;
        }
        audioCodec = await resolveCodecName(aStats, ia.codecId, entry.pc);
      }
    }
  } catch {
    // ignore transient getStats errors
  }

  const jitterBufferDelayMs = playoutDelayMs;
  const oneWayNetworkMs = computeOneWayNetworkMs(entry.rttMs);
  const estimatedE2eMs = sumPresentStages([oneWayNetworkMs, jitterBufferDelayMs, decodeDelayMs]);

  return {
    videoKbps,
    audioKbps,
    fps,
    width,
    height,
    videoCodec,
    audioCodec,
    playoutDelayMs,
    jitterMs,
    encodeDelayMs: null,
    decodeDelayMs,
    packetSendDelayMs: null,
    jitterBufferDelayMs,
    oneWayNetworkMs,
    estimatedE2eMs,
    framesDecoded,
    framesDropped,
    packetLossPct,
    encoderImpl: null,
    decoderImpl,
    hwAccelerated,
    qualityLimitationReason: null,
  };
}

export async function collectPeerDiagnostic(entry: PeerEntry): Promise<RTCPeerDiagnostic> {
  let candidateType = '—';
  let rttMs = entry.rttMs;
  let inAudioKbps = 0;
  let outAudioKbps = 0;
  let inVideoKbps = 0;
  let outVideoKbps = 0;
  let videoFps: number | null = null;
  let audioCodec: string | null = null;
  let videoCodec: string | null = null;
  let jitterMs: number | null = null;
  let audioPlayoutDelayMs: number | null = null;
  let videoPlayoutDelayMs: number | null = null;
  let encodeDelayMs: number | null = null;
  let decodeDelayMs: number | null = null;
  let packetSendDelayMs: number | null = null;
  let framesDropped: number | null = null;
  let encoderImpl: string | null = null;
  let decoderImpl: string | null = null;
  let outHwAccelerated: boolean | null = null;
  let inHwAccelerated: boolean | null = null;
  let qualityLimitationReason: string | null = null;
  let inboundDeltaRecv = 0;
  let inboundDeltaLost = 0;
  let hasInboundLossReport = false;
  let remoteInboundLossPct: number | null = null;

  const hasOutboundVideo = Boolean(
    entry.senders.screenVideo || entry.senders.cameraVideo || entry.senders.watchPartyVideo
  );
  const hasInboundVideo = Boolean(
    entry.remoteScreenStream?.getVideoTracks().length ||
      entry.remoteCameraStream?.getVideoTracks().length ||
      entry.remoteWatchPartyStream?.getVideoTracks().length
  );
  const hasOutboundAudio = Boolean(
    entry.senders.voiceAudio || entry.senders.screenAudio || entry.senders.watchPartyAudio
  );
  const hasInboundAudio = Boolean(
    entry.remoteVoiceStream?.getAudioTracks().length ||
      entry.remoteScreenStream?.getAudioTracks().length ||
      entry.remoteWatchPartyStream?.getAudioTracks().length
  );

  try {
    const stats = await entry.pc.getStats();
    let activePair: Record<string, unknown> | null = null;
    const candidates = new Map<string, Record<string, unknown>>();
    const codecs = new Map<string, Record<string, unknown>>();

    stats.forEach((raw) => {
      const report = raw as Record<string, unknown>;
      const id = typeof report.id === 'string' ? report.id : '';
      if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
        candidates.set(id, report);
      } else if (report.type === 'codec') {
        codecs.set(id, report);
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
      const ap = activePair as Record<string, unknown>;
      if (
        typeof ap.currentRoundTripTime === 'number' &&
        Number.isFinite(ap.currentRoundTripTime) &&
        ap.currentRoundTripTime >= 0
      ) {
        rttMs = Math.round(ap.currentRoundTripTime * 1000);
        entry.rttMs = rttMs;
        entry.lastIceRttAt = Date.now();
      }
      const localC =
        typeof ap.localCandidateId === 'string'
          ? candidates.get(ap.localCandidateId)
          : undefined;
      const remoteC =
        typeof ap.remoteCandidateId === 'string'
          ? candidates.get(ap.remoteCandidateId)
          : undefined;
      if (localC || remoteC) {
        candidateType = `${String(localC?.candidateType ?? '?')} ↔ ${String(remoteC?.candidateType ?? '?')}`;
      }
    }

    let audioJitterSec: number | null = null;
    let videoJitterSec: number | null = null;

    stats.forEach((raw) => {
      const report = raw as Record<string, unknown>;
      const kind = report.kind ?? report.mediaType;
      const id = String(report.id ?? '');
      const codecId = typeof report.codecId === 'string' ? report.codecId : '';

      if (report.type === 'inbound-rtp') {
        const recv =
          typeof report.packetsReceived === 'number' &&
          Number.isFinite(report.packetsReceived) &&
          report.packetsReceived >= 0
            ? report.packetsReceived
            : null;
        const lost =
          typeof report.packetsLost === 'number' && Number.isFinite(report.packetsLost)
            ? Math.max(0, report.packetsLost)
            : null;
        if (recv !== null && lost !== null) {
          hasInboundLossReport = true;
          const lossKey = `in-pl:${id || String(kind ?? 'all')}`;
          const prevPl = entry.diagStatsCache.get(lossKey) as DeltaPacketLossEntry | undefined;
          if (!prevPl || recv < prevPl.packets || lost < prevPl.lost) {
            inboundDeltaRecv += recv;
            inboundDeltaLost += lost;
          } else {
            inboundDeltaRecv += recv - prevPl.packets;
            inboundDeltaLost += lost - prevPl.lost;
          }
          computeDeltaPacketLossPct(entry.diagStatsCache, lossKey, recv, lost);
        }

        if (kind === 'audio' && hasInboundAudio) {
          const apd = computePlayoutDelayMs(
            entry.diagStatsCache,
            `in-apd:${id}`,
            report.jitterBufferDelay,
            report.jitterBufferEmittedCount,
            false
          );
          if (apd !== null) {
            audioPlayoutDelayMs =
              audioPlayoutDelayMs === null ? apd : Math.max(audioPlayoutDelayMs, apd);
          }
        } else if (kind === 'video' && hasInboundVideo) {
          const vpd = computePlayoutDelayMs(
            entry.diagStatsCache,
            `in-vpd:${id}`,
            report.jitterBufferDelay,
            report.jitterBufferEmittedCount,
            false
          );
          if (vpd !== null) {
            videoPlayoutDelayMs =
              videoPlayoutDelayMs === null ? vpd : Math.max(videoPlayoutDelayMs, vpd);
          }
        }

        if (kind === 'audio' && hasInboundAudio) {
          inAudioKbps += computeDeltaKbps(
            entry.diagStatsCache,
            `in-a:${id}`,
            report.bytesReceived,
            report.timestamp
          );
          if (!audioCodec && codecId) audioCodec = formatCodecName(codecs.get(codecId));
          if (typeof report.jitter === 'number') {
            audioJitterSec =
              audioJitterSec === null ? report.jitter : Math.max(audioJitterSec, report.jitter);
          }
        } else if (kind === 'video' && hasInboundVideo) {
          inVideoKbps += computeDeltaKbps(
            entry.diagStatsCache,
            `in-v:${id}`,
            report.bytesReceived,
            report.timestamp
          );
          if (!videoCodec && codecId) videoCodec = formatCodecName(codecs.get(codecId));
          if (typeof report.framesPerSecond === 'number') {
            videoFps = Math.round(report.framesPerSecond);
          } else {
            const calcFps = computeDeltaFps(
              entry.diagStatsCache,
              `in-vf:${id}`,
              report.framesDecoded,
              report.timestamp
            );
            if (calcFps !== null) videoFps = calcFps;
          }
          const decMs = computeDeltaRatioMs(
            entry.diagStatsCache,
            `in-vdec:${id}`,
            report.totalDecodeTime,
            report.framesDecoded,
            false
          );
          if (decMs !== null) {
            decodeDelayMs = decodeDelayMs === null ? decMs : Math.max(decodeDelayMs, decMs);
          }
          const dropped = computeDeltaCount(
            entry.diagStatsCache,
            `in-vdrop:${id}`,
            report.framesDropped
          );
          if (dropped !== null) {
            framesDropped = framesDropped === null ? dropped : framesDropped + dropped;
          }
          if (
            !decoderImpl &&
            typeof report.decoderImplementation === 'string' &&
            report.decoderImplementation.length > 0
          ) {
            decoderImpl = report.decoderImplementation;
          }
          const decHw = inferHwAccelerated(report.powerEfficientDecoder, decoderImpl);
          if (decHw !== null && inHwAccelerated === null) {
            inHwAccelerated = decHw;
          }
          if (typeof report.jitter === 'number') {
            videoJitterSec =
              videoJitterSec === null ? report.jitter : Math.max(videoJitterSec, report.jitter);
          }
        }
      } else if (report.type === 'outbound-rtp') {
        if (kind === 'audio' && hasOutboundAudio) {
          outAudioKbps += computeDeltaKbps(
            entry.diagStatsCache,
            `out-a:${id}`,
            report.bytesSent,
            report.timestamp
          );
          if (!audioCodec && codecId) audioCodec = formatCodecName(codecs.get(codecId));
        } else if (kind === 'video' && hasOutboundVideo) {
          outVideoKbps += computeDeltaKbps(
            entry.diagStatsCache,
            `out-v:${id}`,
            report.bytesSent,
            report.timestamp
          );
          if (!videoCodec && codecId) videoCodec = formatCodecName(codecs.get(codecId));
          if (videoFps === null) {
            if (typeof report.framesPerSecond === 'number') {
              videoFps = Math.round(report.framesPerSecond);
            } else {
              const calcFps = computeDeltaFps(
                entry.diagStatsCache,
                `out-vf:${id}`,
                report.framesEncoded,
                report.timestamp
              );
              if (calcFps !== null) videoFps = calcFps;
            }
          }
          const encMs = computeDeltaRatioMs(
            entry.diagStatsCache,
            `out-venc:${id}`,
            report.totalEncodeTime,
            report.framesEncoded,
            false
          );
          if (encMs !== null) {
            encodeDelayMs = encodeDelayMs === null ? encMs : Math.max(encodeDelayMs, encMs);
          }
          const psMs = computeDeltaRatioMs(
            entry.diagStatsCache,
            `out-vps:${id}`,
            report.totalPacketSendDelay,
            report.packetsSent,
            false
          );
          if (psMs !== null) {
            packetSendDelayMs =
              packetSendDelayMs === null ? psMs : Math.max(packetSendDelayMs, psMs);
          }
          if (
            !encoderImpl &&
            typeof report.encoderImplementation === 'string' &&
            report.encoderImplementation.length > 0
          ) {
            encoderImpl = report.encoderImplementation;
          }
          const encHw = inferHwAccelerated(report.powerEfficientEncoder, encoderImpl);
          if (encHw !== null && outHwAccelerated === null) {
            outHwAccelerated = encHw;
          }
          if (
            typeof report.qualityLimitationReason === 'string' &&
            report.qualityLimitationReason.length > 0 &&
            (qualityLimitationReason === null || qualityLimitationReason === 'none')
          ) {
            qualityLimitationReason = report.qualityLimitationReason;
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
        if (
          typeof report.fractionLost === 'number' &&
          Number.isFinite(report.fractionLost) &&
          report.fractionLost >= 0
        ) {
          const fracPct = Math.round(report.fractionLost * 1000) / 10;
          remoteInboundLossPct =
            remoteInboundLossPct === null ? fracPct : Math.max(remoteInboundLossPct, fracPct);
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

  let packetLossPct: number | null = null;
  const totalDeltaPackets = inboundDeltaRecv + inboundDeltaLost;
  if (totalDeltaPackets > 0) {
    packetLossPct = Math.round((inboundDeltaLost / totalDeltaPackets) * 1000) / 10;
    entry.diagStatsCache.set('in-pl:__last__', {
      packets: inboundDeltaRecv,
      lost: inboundDeltaLost,
      lossPct: packetLossPct,
    });
  } else if (hasInboundLossReport) {
    const prevLast = entry.diagStatsCache.get('in-pl:__last__') as DeltaPacketLossEntry | undefined;
    packetLossPct = prevLast?.lossPct ?? null;
  } else if (remoteInboundLossPct !== null) {
    packetLossPct = remoteInboundLossPct;
  }

  const jitterBufferDelayMs = videoPlayoutDelayMs ?? audioPlayoutDelayMs;
  const oneWayNetworkMs = computeOneWayNetworkMs(rttMs);
  const inboundE2e =
    hasInboundVideo || videoPlayoutDelayMs !== null || decodeDelayMs !== null
      ? sumPresentStages([oneWayNetworkMs, videoPlayoutDelayMs, decodeDelayMs])
      : null;
  const outboundE2e =
    hasOutboundVideo || encodeDelayMs !== null || packetSendDelayMs !== null
      ? sumPresentStages([encodeDelayMs, packetSendDelayMs, oneWayNetworkMs])
      : null;
  let estimatedE2eMs: number | null = null;
  if (inboundE2e !== null && outboundE2e !== null) {
    estimatedE2eMs = Math.max(inboundE2e, outboundE2e);
  } else if (inboundE2e !== null) {
    estimatedE2eMs = inboundE2e;
  } else if (outboundE2e !== null) {
    estimatedE2eMs = outboundE2e;
  } else if (hasInboundAudio && audioPlayoutDelayMs !== null) {
    estimatedE2eMs = sumPresentStages([oneWayNetworkMs, audioPlayoutDelayMs]);
  } else {
    estimatedE2eMs = oneWayNetworkMs;
  }
  const hwAccelerated = outHwAccelerated !== null ? outHwAccelerated : inHwAccelerated;

  return {
    peerId: entry.peerId,
    name: entry.profile.name,
    connectionState: entry.connectionState,
    dcState: entry.dc?.readyState ?? 'closed',
    rttMs,
    candidateType,
    audioKbps,
    videoKbps,
    videoFps,
    audioCodec,
    videoCodec,
    jitterMs,
    packetLossPct,
    audioPlayoutDelayMs,
    videoPlayoutDelayMs,
    encodeDelayMs,
    decodeDelayMs,
    packetSendDelayMs,
    jitterBufferDelayMs,
    oneWayNetworkMs,
    estimatedE2eMs,
    framesDropped,
    encoderImpl,
    decoderImpl,
    hwAccelerated,
    qualityLimitationReason,
    signalingPath: entry.lastSignalingPath,
  };
}
