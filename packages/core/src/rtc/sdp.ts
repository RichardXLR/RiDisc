// SDP munging (Opus 10ms low-latency + video bitrate caps) and hardware codec preference ranking.

import {
  OPUS_ULTRA_HD_PARAMS,
  getVideoBitrateParamsForKbps,
  type VideoCodecUsage,
} from './types.js';

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function startsWithCaseInsensitive(line: string, prefixLower: string): boolean {
  const len = prefixLower.length;
  if (line.length < len) return false;
  for (let i = 0; i < len; i += 1) {
    let c = line.charCodeAt(i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== prefixLower.charCodeAt(i)) return false;
  }
  return true;
}

export function mergeFmtpParams(
  existingStr: string,
  overrides: Readonly<Record<string, string>>
): string {
  const params = new Map<string, string | null>();
  if (existingStr) {
    let start = 0;
    const len = existingStr.length;
    while (start <= len) {
      let end = existingStr.indexOf(';', start);
      if (end === -1) end = len;
      const trimmed = existingStr.slice(start, end).trim();
      start = end + 1;
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        params.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      } else {
        params.set(trimmed, null);
      }
    }
  }
  for (const k in overrides) {
    if (Object.prototype.hasOwnProperty.call(overrides, k)) {
      params.set(k, overrides[k]!);
    }
  }
  let out = '';
  for (const [k, v] of params) {
    if (out.length > 0) out += ';';
    out += v === null ? k : `${k}=${v}`;
  }
  return out;
}

export function upsertFmtpLine(
  sectionLines: string[],
  pt: string,
  desiredParams: Readonly<Record<string, string>>
): void {
  const fmtpPrefix = `a=fmtp:${pt.toLowerCase()}`;
  const fmtpLen = fmtpPrefix.length;
  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i] ?? '';
    if (line.length > fmtpLen + 1 && startsWithCaseInsensitive(line, fmtpPrefix) && isSpaceOrTab(line.charCodeAt(fmtpLen))) {
      let valStart = fmtpLen + 1;
      while (valStart < line.length && isSpaceOrTab(line.charCodeAt(valStart))) {
        valStart += 1;
      }
      if (valStart < line.length) {
        sectionLines[i] = `${line.slice(0, valStart)}${mergeFmtpParams(line.slice(valStart), desiredParams)}`;
        return;
      }
    }
  }
  const rtpmapPrefix = `a=rtpmap:${pt.toLowerCase()}`;
  const rtpmapLen = rtpmapPrefix.length;
  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i] ?? '';
    if (line.length > rtpmapLen && startsWithCaseInsensitive(line, rtpmapPrefix) && isSpaceOrTab(line.charCodeAt(rtpmapLen))) {
      sectionLines.splice(
        i + 1,
        0,
        `a=fmtp:${pt} ${mergeFmtpParams('', desiredParams)}`
      );
      return;
    }
  }
}

export function upsertMediaAttrLine(
  sectionLines: string[],
  attrName: string,
  value: string
): void {
  const prefix = `a=${attrName.toLowerCase()}:`;
  const nextLine = `a=${attrName}:${value}`;
  for (let i = 0; i < sectionLines.length; i += 1) {
    if (startsWithCaseInsensitive(sectionLines[i] ?? '', prefix)) {
      sectionLines[i] = nextLine;
      return;
    }
  }
  let insertAt = sectionLines.length;
  for (let i = sectionLines.length - 1; i >= 1; i -= 1) {
    const line = sectionLines[i] ?? '';
    if (line.startsWith('a=fmtp:') || line.startsWith('a=rtpmap:')) {
      insertAt = i + 1;
      break;
    }
  }
  sectionLines.splice(insertAt, 0, nextLine);
}

export function enhanceAudioSection(
  sectionLines: readonly string[],
  voiceMono = true,
  enableInbandFec = false
): string[] {
  const out = [...sectionLines];
  const opusPts: string[] = [];
  for (const line of out) {
    const m = line.match(/^a=rtpmap:(\d+)\s+opus\/48000\/2/i);
    if (m?.[1]) opusPts.push(m[1]);
  }
  const opusParams: Record<string, string> = {
    ...OPUS_ULTRA_HD_PARAMS,
    useinbandfec: enableInbandFec ? '1' : '0',
    stereo: voiceMono ? '0' : '1',
    'sprop-stereo': voiceMono ? '0' : '1',
  };
  for (const pt of opusPts) {
    upsertFmtpLine(out, pt, opusParams);
  }
  // Media-level ptime/maxptime=10 lines force Chromium to encode strict 10ms Opus frames (minimum packetization latency)
  upsertMediaAttrLine(out, 'ptime', '10');
  upsertMediaAttrLine(out, 'maxptime', '10');
  return out;
}

const MAX_ALLOWED_VIDEO_KBPS = 20_000;
export const PLAYOUT_DELAY_EXTMAP_URI =
  'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';

export function extractSdpVideoMaxKbps(sdp?: string): number {
  if (!sdp || typeof sdp !== 'string') return 0;
  const lines = sdp.split(/\r?\n/);
  let inVideo = false;
  let maxFound = 0;

  for (const line of lines) {
    if (line.startsWith('m=')) {
      inVideo = line.startsWith('m=video ');
      continue;
    }
    if (!inVideo) continue;

    const asMatch = line.match(/^b=AS:(\d+)/i);
    if (asMatch?.[1]) {
      const val = Number(asMatch[1]);
      if (Number.isFinite(val) && val > maxFound) maxFound = val;
    }

    const tiasMatch = line.match(/^b=TIAS:(\d+)/i);
    if (tiasMatch?.[1]) {
      const val = Math.round(Number(tiasMatch[1]) / 1000);
      if (Number.isFinite(val) && val > maxFound) maxFound = val;
    }

    const xMaxMatch = line.match(/x-google-max-bitrate=(\d+)/i);
    if (xMaxMatch?.[1]) {
      const val = Number(xMaxMatch[1]);
      if (Number.isFinite(val) && val > maxFound) maxFound = val;
    }
  }

  return maxFound > 0 ? Math.min(MAX_ALLOWED_VIDEO_KBPS, Math.round(maxFound)) : 0;
}

export function enhanceVideoSection(
  sectionLines: readonly string[],
  maxVideoKbps = 5200,
  opts?: {
    injectPlayoutDelayExtmap?: boolean;
    globalUsedExtIds?: Set<number>;
    preferredPlayoutDelayExtId?: number | null;
  }
): string[] {
  const clampedMax = Math.max(
    5200,
    Math.min(MAX_ALLOWED_VIDEO_KBPS, Math.round(Number(maxVideoKbps) || 5200))
  );
  const bitrateParams = getVideoBitrateParamsForKbps(clampedMax);
  const out = [...sectionLines];
  const videoPts: Array<{ pt: string; isH264: boolean }> = [];
  for (const line of out) {
    const m = line.match(/^a=rtpmap:(\d+)\s+(H264|VP9|VP8|AV1|AV1X)\/\d+/i);
    if (m?.[1]) {
      videoPts.push({
        pt: m[1],
        isH264: (m[2] ?? '').toUpperCase() === 'H264',
      });
    }
  }
  for (const { pt, isH264 } of videoPts) {
    if (isH264) {
      upsertFmtpLine(out, pt, {
        ...bitrateParams,
        'level-asymmetry-allowed': '1',
      });
    } else {
      upsertFmtpLine(out, pt, bitrateParams);
    }
  }
  const asLine = `b=AS:${clampedMax}`;
  const asIdx = out.findIndex((l) => l.startsWith('b=AS:'));
  if (asIdx >= 0) {
    out[asIdx] = asLine;
  } else {
    const cIdx = out.findIndex((l) => l.startsWith('c='));
    if (cIdx >= 0) {
      out.splice(cIdx + 1, 0, asLine);
    }
  }

  // Preserve or inject WebRTC playout-delay RTP header extension (min=0, max=0 capable)
  if (opts?.injectPlayoutDelayExtmap !== false) {
    const hasPlayoutDelay = out.some(
      (l) => /^a=extmap:\d+/i.test(l) && l.toLowerCase().includes(PLAYOUT_DELAY_EXTMAP_URI)
    );
    if (!hasPlayoutDelay) {
      const usedExtIds = new Set<number>(opts?.globalUsedExtIds ?? []);
      let lastExtIdx = -1;
      for (let i = 0; i < out.length; i += 1) {
        const line = out[i] ?? '';
        const m = line.match(/^a=extmap:(\d+)(?:\/\S+)?\s+/i);
        if (m?.[1]) {
          const idNum = Number(m[1]);
          if (Number.isInteger(idNum) && idNum > 0) usedExtIds.add(idNum);
          lastExtIdx = i;
        }
      }
      // RFC 8843 BUNDLE: reuse an existing playout-delay ID across m=video sections when present,
      // otherwise pick the lowest free ID 1..14 unused across ALL m= sections (audio + video).
      let freeId =
        opts?.preferredPlayoutDelayExtId && opts.preferredPlayoutDelayExtId > 0
          ? opts.preferredPlayoutDelayExtId
          : 0;
      if (freeId === 0) {
        for (let id = 1; id <= 14; id += 1) {
          if (!usedExtIds.has(id)) {
            freeId = id;
            break;
          }
        }
      }
      if (freeId > 0) {
        opts?.globalUsedExtIds?.add(freeId);
        const extLine = `a=extmap:${freeId} ${PLAYOUT_DELAY_EXTMAP_URI}`;
        if (lastExtIdx >= 0) {
          out.splice(lastExtIdx + 1, 0, extLine);
        } else {
          const rtpmapIdx = out.findIndex((l) => /^a=rtpmap:/i.test(l));
          if (rtpmapIdx >= 0) {
            out.splice(rtpmapIdx, 0, extLine);
          } else {
            out.push(extLine);
          }
        }
      }
    }
  }

  return out;
}

export function enhanceSdp(
  sdp?: string,
  voiceMono = true,
  enableInbandFec = false,
  maxVideoKbps = 5200,
  opts?: { injectPlayoutDelayExtmap?: boolean; voiceMid?: string | null }
): string {
  if (!sdp || typeof sdp !== 'string') return sdp ?? '';
  const hasTrailingNewline = /\r?\n$/.test(sdp);
  const lines = sdp.replace(/\r?\n$/, '').split(/\r?\n/);

  const sections: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.startsWith('m=')) {
      sections.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  sections.push(current);

  // COMM-09: Pre-scan ALL m= sections so injected playout-delay extmap IDs never collide with
  // m=audio extmap IDs under BUNDLE (RFC 8843), and reuse any existing playout-delay ID consistently.
  const globalUsedExtIds = new Set<number>();
  let existingPlayoutDelayExtId: number | null = null;
  for (let s = 1; s < sections.length; s += 1) {
    const sec = sections[s] ?? [];
    for (const line of sec) {
      const m = line.match(/^a=extmap:(\d+)(?:\/\S+)?\s+(\S+)/i);
      if (m?.[1]) {
        const idNum = Number(m[1]);
        if (Number.isInteger(idNum) && idNum > 0) {
          globalUsedExtIds.add(idNum);
          if ((m[2] ?? '').toLowerCase() === PLAYOUT_DELAY_EXTMAP_URI && existingPlayoutDelayExtId === null) {
            existingPlayoutDelayExtId = idNum;
          }
        }
      }
    }
  }

  const targetVoiceMid =
    typeof opts?.voiceMid === 'string' && opts.voiceMid.trim().length > 0
      ? opts.voiceMid.trim()
      : null;
  let audioSectionIdx = 0;
  const enhanced = sections.map((sec, idx) => {
    const head = sec[0];
    if (idx === 0 || !head) return sec;
    if (head.startsWith('m=audio ')) {
      let sectionMono: boolean;
      if (targetVoiceMid !== null) {
        const midLine = sec.find((l) => l.startsWith('a=mid:'));
        const secMid = midLine ? midLine.slice(6).trim() : null;
        sectionMono = secMid === targetVoiceMid ? voiceMono : false;
      } else {
        // Fallback when voiceMid is unknown: only apply mono to the 1st m=audio section
        sectionMono = audioSectionIdx === 0 ? voiceMono : false;
      }
      audioSectionIdx += 1;
      return enhanceAudioSection(sec, sectionMono, enableInbandFec);
    }
    if (head.startsWith('m=video ')) {
      const outVideo = enhanceVideoSection(sec, maxVideoKbps, {
        injectPlayoutDelayExtmap: opts?.injectPlayoutDelayExtmap,
        globalUsedExtIds,
        preferredPlayoutDelayExtId: existingPlayoutDelayExtId,
      });
      if (existingPlayoutDelayExtId === null) {
        for (const line of outVideo) {
          const m = line.match(/^a=extmap:(\d+)(?:\/\S+)?\s+(\S+)/i);
          if (m?.[1] && (m[2] ?? '').toLowerCase() === PLAYOUT_DELAY_EXTMAP_URI) {
            existingPlayoutDelayExtId = Number(m[1]);
            break;
          }
        }
      }
      return outVideo;
    }
    return sec;
  });

  const result = enhanced.flat().join('\r\n');
  return hasTrailingNewline ? `${result}\r\n` : result;
}

export function rankVideoCodec(
  codec: RTCRtpCodec,
  usage: VideoCodecUsage = 'screen',
  preferRoyaltyFree = false
): number {
  const mime = (codec.mimeType || '').toLowerCase();
  const fmtp = (codec.sdpFmtpLine || '').toLowerCase();

  // On Windows Desktop WebView2 (preferRoyaltyFree = true), H.264 decoding can fail or output 0 frames
  // when GPU Media Foundation H.264 MFT is unavailable; prioritize zero-B-frame VP8 & VP9 (100% native libvpx)
  // so Web (Chrome/Firefox/Safari) -> Desktop (.exe) screen share & camera ALWAYS render smoothly at 60fps.
  if (preferRoyaltyFree) {
    if (mime === 'video/vp8') return 8;
    if (mime === 'video/vp9') {
      if (fmtp.includes('profile-id=0') || !fmtp.includes('profile-id=')) return 10;
      return 16;
    }
    if (mime === 'video/av1' || mime === 'video/av1x') return 22;
    if (mime === 'video/h264') {
      const packetMode1 = fmtp.includes('packetization-mode=1');
      if (fmtp.includes('profile-level-id=42e0')) return packetMode1 ? 40 : 42;
      if (fmtp.includes('profile-level-id=4200')) return packetMode1 ? 44 : 46;
      return packetMode1 ? 54 : 56;
    }
    if (mime === 'video/rtx') return 80;
    if (mime === 'video/red' || mime === 'video/ulpfec' || mime.includes('fec')) return 85;
    return 90;
  }

  // Strictly prioritize zero-B-frame codecs (H.264 Constrained Baseline 42e0, Baseline 4200, VP8)
  // to eliminate 2-4 frame B-frame reordering delay (33-67ms) on both screen share and camera.
  if (mime === 'video/h264') {
    const packetMode1 = fmtp.includes('packetization-mode=1');
    if (fmtp.includes('profile-level-id=42e0')) return packetMode1 ? 10 : 12;
    if (fmtp.includes('profile-level-id=4200')) return packetMode1 ? 14 : 16;
    // Deprioritize Main (4d) and High (6400) profiles that may emit B-frames
    if (fmtp.includes('profile-level-id=4d')) return packetMode1 ? 50 : 52;
    if (fmtp.includes('profile-level-id=6400')) return packetMode1 ? 56 : 58;
    return packetMode1 ? 42 : 44;
  }
  if (mime === 'video/vp8') return usage === 'screen' ? 18 : 20;
  if (mime === 'video/vp9') {
    if (fmtp.includes('profile-id=0') || !fmtp.includes('profile-id=')) {
      return usage === 'camera' ? 18 : 22;
    }
    return 28;
  }
  if (mime === 'video/av1' || mime === 'video/av1x') return usage === 'camera' ? 30 : 38;
  if (mime === 'video/rtx') return 80;
  if (mime === 'video/red' || mime === 'video/ulpfec' || mime.includes('fec')) return 85;
  return 90;
}

export function getPreferredVideoCodecs(
  usage: VideoCodecUsage = 'screen',
  opts?: { preferRoyaltyFree?: boolean; receiveOnly?: boolean; intersectReceiver?: boolean }
): RTCRtpCodec[] | null {
  const preferRoyaltyFree = Boolean(opts?.preferRoyaltyFree);
  const receiveOnly = Boolean(opts?.receiveOnly);
  const intersectReceiver = Boolean(opts?.intersectReceiver);

  if (receiveOnly) {
    if (
      typeof RTCRtpReceiver === 'undefined' ||
      typeof RTCRtpReceiver.getCapabilities !== 'function'
    ) {
      return null;
    }
    const recvCaps = RTCRtpReceiver.getCapabilities('video')?.codecs;
    if (!Array.isArray(recvCaps) || recvCaps.length === 0) return null;
    return [...recvCaps].sort(
      (a, b) => rankVideoCodec(a, usage, preferRoyaltyFree) - rankVideoCodec(b, usage, preferRoyaltyFree)
    );
  }

  if (
    typeof RTCRtpSender === 'undefined' ||
    typeof RTCRtpSender.getCapabilities !== 'function'
  ) {
    return null;
  }
  const senderCaps = RTCRtpSender.getCapabilities('video')?.codecs;
  if (!Array.isArray(senderCaps) || senderCaps.length === 0) return null;

  let candidates: RTCRtpCodec[] = senderCaps;
  if (
    intersectReceiver &&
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

  return [...candidates].sort(
    (a, b) => rankVideoCodec(a, usage, preferRoyaltyFree) - rankVideoCodec(b, usage, preferRoyaltyFree)
  );
}

export function applyVideoCodecPreferences(
  pc: RTCPeerConnection,
  sender: RTCRtpSender | null = null,
  usage: VideoCodecUsage = 'screen',
  preferRoyaltyFree = false,
  opts?: { outboundPreferRoyaltyFree?: boolean }
): void {
  try {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    const outboundPreferRoyaltyFree = Boolean(opts?.outboundPreferRoyaltyFree);
    const sendPreferred = getPreferredVideoCodecs(usage, {
      preferRoyaltyFree: outboundPreferRoyaltyFree,
      receiveOnly: false,
    });
    const recvPreferred = getPreferredVideoCodecs(usage, { preferRoyaltyFree, receiveOnly: true });
    let sendIntersectedFallback: RTCRtpCodec[] | null | undefined;

    const transceivers = pc.getTransceivers();
    for (const tr of transceivers) {
      if (typeof tr.setCodecPreferences !== 'function') continue;
      if ((tr as unknown as { stopped?: boolean }).stopped) continue;
      const isTarget = sender
        ? tr.sender === sender
        : tr.sender?.track?.kind === 'video' || tr.receiver?.track?.kind === 'video';
      if (!isTarget) continue;
      const isReceiveOnly = !tr.sender?.track;
      const preferred = isReceiveOnly ? (recvPreferred ?? sendPreferred) : (sendPreferred ?? recvPreferred);
      if (!preferred || preferred.length === 0) continue;
      try {
        tr.setCodecPreferences(preferred);
      } catch {
        // Legacy WebViews on sendrecv transceivers may require codecs present in both sender and receiver caps
        if (!isReceiveOnly) {
          if (sendIntersectedFallback === undefined) {
            sendIntersectedFallback = getPreferredVideoCodecs(usage, {
              preferRoyaltyFree: outboundPreferRoyaltyFree,
              receiveOnly: false,
              intersectReceiver: true,
            });
          }
          if (sendIntersectedFallback && sendIntersectedFallback.length > 0) {
            try {
              tr.setCodecPreferences(sendIntersectedFallback);
            } catch {
              // Browser may restrict setCodecPreferences on certain transceiver states
            }
          }
        }
      }
    }
  } catch {
    // Ignore unsupported codec preference APIs
  }
}
