// Collaborative Room Workspace Core Engines (TypeScript strict, platform-agnostic, zero deps)
// 1. Watch Party URL parser (YouTube / Direct HTTPS Video) & drift-compensated clock math
// 2. Infinite Collaborative Whiteboard Engine (elements, tombstones, clearEpoch, hit-testing, snapshots)
// 3. Shared Collaborative Notepad Engine (delta diff, cursor-preserving apply, FNV-1a reconciliation)

import { isValidImageDataUrl } from '@ridisc/protocol';

// ===========================================================================
// 1. WATCH PARTY — URL Parsing & Synchronized Playback Clock
// ===========================================================================

export type ParsedWatchPartyUrl =
  | { kind: 'youtube'; youtubeId: string; url: string; title: string }
  | { kind: 'direct-url'; url: string; title: string }
  | null;

const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

export function extractYouTubeVideoId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'youtu.be') {
      const seg = u.pathname.split('/').filter(Boolean)[0] ?? '';
      return YOUTUBE_ID_RE.test(seg) ? seg : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const vParam = u.searchParams.get('v') ?? '';
      if (YOUTUBE_ID_RE.test(vParam)) return vParam;
      const parts = u.pathname.split('/').filter(Boolean);
      if (
        parts.length >= 2 &&
        (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'v')
      ) {
        const seg = parts[1] ?? '';
        return YOUTUBE_ID_RE.test(seg) ? seg : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function parseWatchPartyUrl(rawInput: string): ParsedWatchPartyUrl {
  if (typeof rawInput !== 'string') return null;
  let trimmed = rawInput.trim().replace(/^[<("'`]+|[>)"'`.,;!?]+$/g, '');
  if (!trimmed || trimmed.length > 2048) return null;

  // Support bare YouTube URLs pasted without protocol (e.g. "youtu.be/..." or "youtube.com/watch?v=...")
  if (/^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }

  const ytId = extractYouTubeVideoId(parsed.toString());
  if (ytId) {
    return {
      kind: 'youtube',
      youtubeId: ytId,
      url: `https://www.youtube.com/watch?v=${ytId}`,
      title: `YouTube (${ytId})`,
    };
  }

  const rawSeg = parsed.pathname.split('/').filter(Boolean).pop() || parsed.hostname;
  let decodedSeg = rawSeg;
  try {
    decodedSeg = decodeURIComponent(rawSeg);
  } catch {
    decodedSeg = rawSeg;
  }
  const lastSeg = decodedSeg
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 96);

  return {
    kind: 'direct-url',
    url: parsed.toString(),
    title: lastSeg || parsed.hostname,
  };
}

export function computeSyncedPlaybackTime(
  state: { paused: boolean; currentTime: number; playbackRate: number; updatedAt: number },
  nowMs = Date.now()
): number {
  const base = Number.isFinite(state.currentTime) && state.currentTime >= 0 ? state.currentTime : 0;
  if (state.paused) return base;
  const rate = Number.isFinite(state.playbackRate)
    ? Math.max(0.25, Math.min(2.5, state.playbackRate))
    : 1;
  const elapsedSec = Math.max(0, Math.min(86_400, (nowMs - state.updatedAt) / 1000));
  return Math.max(0, base + elapsedSec * rate);
}

export function shouldResyncPlaybackClock(
  localTimeSec: number,
  targetTimeSec: number,
  paused: boolean
): boolean {
  if (!Number.isFinite(localTimeSec) || !Number.isFinite(targetTimeSec)) return false;
  const threshold = paused ? 0.12 : 0.28;
  return Math.abs(localTimeSec - targetTimeSec) > threshold;
}

/**
 * Broadcast-grade Phase-Locked Loop (PLL) micro-rate controller for HTML5 Watch Party:
 * smoothly eliminates 35ms..280ms clock drift without jarring hard seeks or audio clicks!
 */
export function computeWatchPartyPllRate(
  localTimeSec: number,
  targetTimeSec: number,
  baseRate: number,
  paused: boolean
): number {
  const safeBase = Number.isFinite(baseRate) ? Math.max(0.25, Math.min(2.5, baseRate)) : 1;
  if (paused || !Number.isFinite(localTimeSec) || !Number.isFinite(targetTimeSec)) {
    return safeBase;
  }
  const driftSec = targetTimeSec - localTimeSec; // > 0 means viewer is behind host
  const absDrift = Math.abs(driftSec);
  if (absDrift <= 0.035 || absDrift > 0.28) {
    return safeBase;
  }
  const factor = Math.max(-0.075, Math.min(0.075, driftSec * 0.36));
  const adjusted = safeBase * (1 + factor);
  return Math.round(Math.max(0.25, Math.min(2.5, adjusted)) * 1000) / 1000;
}

export const YOUTUBE_EMBED_ORIGIN = 'https://www.youtube-nocookie.com';
export const YOUTUBE_STANDARD_EMBED_ORIGIN = 'https://www.youtube.com';

export function extractYouTubeStartSeconds(rawUrl: string): number {
  if (typeof rawUrl !== 'string') return 0;
  try {
    const u = new URL(rawUrl.trim());
    const raw = (u.searchParams.get('t') ?? u.searchParams.get('start') ?? '').trim();
    if (!raw) return 0;
    if (/^\d+$/.test(raw)) {
      return Math.max(0, Math.min(86_400, Number(raw)));
    }
    const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/i.exec(raw);
    if (!match || (!match[1] && !match[2] && !match[3])) return 0;
    const h = Number(match[1] ?? 0);
    const m = Number(match[2] ?? 0);
    const s = Number(match[3] ?? 0);
    const total = h * 3600 + m * 60 + s;
    return Number.isFinite(total) ? Math.max(0, Math.min(86_400, total)) : 0;
  } catch {
    return 0;
  }
}

export interface BuildYouTubeEmbedUrlOptions {
  /** True ONLY for the person who launched the video; false locks controls & keyboard for viewers. */
  interactive: boolean;
  autoplay: boolean;
  startSec?: number;
  origin?: string | null;
  widgetId?: number;
  /** Embed host origin: defaults to YOUTUBE_EMBED_ORIGIN (youtube-nocookie) and supports fallback to YOUTUBE_STANDARD_EMBED_ORIGIN (youtube.com) on Error 5. */
  embedOrigin?: typeof YOUTUBE_EMBED_ORIGIN | typeof YOUTUBE_STANDARD_EMBED_ORIGIN;
  /** Start muted (required by strict autoplay / Error 5 HTML5 recovery policies). */
  mute?: boolean;
  /** Enable bidirectional IFrame JS API (default true; false for bare Error 5 last-resort fallback). */
  enableJsApi?: boolean;
}

export function buildYouTubeEmbedUrl(
  youtubeId: string,
  opts: BuildYouTubeEmbedUrlOptions
): string {
  const safeId = encodeURIComponent(youtubeId);
  const start = Number.isFinite(opts.startSec) && (opts.startSec ?? 0) > 0
    ? Math.floor(opts.startSec ?? 0)
    : 0;
  const widgetId = Number.isInteger(opts.widgetId) && (opts.widgetId ?? 1) > 0 ? (opts.widgetId ?? 1) : 1;
  const embedHost =
    opts.embedOrigin === YOUTUBE_STANDARD_EMBED_ORIGIN
      ? YOUTUBE_STANDARD_EMBED_ORIGIN
      : YOUTUBE_EMBED_ORIGIN;
  const enableJsApi = opts.enableJsApi !== false;
  const params = new URLSearchParams({
    controls: opts.interactive ? '1' : '0',
    disablekb: opts.interactive ? '0' : '1',
    fs: opts.interactive ? '1' : '0',
    rel: '0',
    iv_load_policy: '3',
    playsinline: '1',
    autoplay: opts.autoplay ? '1' : '0',
  });
  if (enableJsApi) {
    params.set('enablejsapi', '1');
    params.set('widgetid', String(widgetId));
  }
  if (opts.mute) {
    params.set('mute', '1');
  }
  if (start > 0) {
    params.set('start', String(start));
  }
  const origin = typeof opts.origin === 'string' ? opts.origin.trim() : '';
  if (enableJsApi && /^https?:\/\/[^/\s]+$/i.test(origin)) {
    params.set('origin', origin);
  }
  return `${embedHost}/embed/${safeId}?${params.toString()}`;
}

export interface YouTubeIframeEvent {
  event: string;
  playerState?: number;
  errorCode?: number;
  currentTime?: number;
  duration?: number;
  playbackRate?: number;
  muted?: boolean;
  volume?: number;
  videoId?: string;
  title?: string;
}

export function parseYouTubeIframeMessage(raw: unknown): YouTubeIframeEvent | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') || trimmed.length > 65_536) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj || typeof obj.event !== 'string' || !obj.event) return null;

  const out: YouTubeIframeEvent = { event: obj.event };
  const info = obj.info;

  if (obj.event === 'onStateChange' && typeof info === 'number' && Number.isInteger(info)) {
    out.playerState = info;
    return out;
  }
  if (obj.event === 'onError' && typeof info === 'number' && Number.isInteger(info)) {
    out.errorCode = info;
    return out;
  }
  if (obj.event === 'onPlaybackRateChange' && typeof info === 'number' && Number.isFinite(info)) {
    if (info >= 0.25 && info <= 2.5) {
      out.playbackRate = Math.round(info * 100) / 100;
    }
    return out;
  }

  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const rec = info as Record<string, unknown>;
    if (typeof rec.playerState === 'number' && Number.isInteger(rec.playerState)) {
      out.playerState = rec.playerState;
    }
    if (typeof rec.currentTime === 'number' && Number.isFinite(rec.currentTime) && rec.currentTime >= 0) {
      out.currentTime = rec.currentTime;
    }
    if (typeof rec.duration === 'number' && Number.isFinite(rec.duration) && rec.duration >= 0) {
      out.duration = rec.duration;
    }
    if (
      typeof rec.playbackRate === 'number' &&
      Number.isFinite(rec.playbackRate) &&
      rec.playbackRate >= 0.25 &&
      rec.playbackRate <= 2.5
    ) {
      out.playbackRate = Math.round(rec.playbackRate * 100) / 100;
    }
    if (typeof rec.muted === 'boolean') {
      out.muted = rec.muted;
    }
    if (typeof rec.volume === 'number' && Number.isFinite(rec.volume) && rec.volume >= 0 && rec.volume <= 100) {
      out.volume = rec.volume;
    }
    if (rec.videoData && typeof rec.videoData === 'object' && !Array.isArray(rec.videoData)) {
      const vd = rec.videoData as Record<string, unknown>;
      if (typeof vd.video_id === 'string' && YOUTUBE_ID_RE.test(vd.video_id)) {
        out.videoId = vd.video_id;
      }
      if (typeof vd.title === 'string') {
        const cleanTitle = vd.title.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 150);
        if (cleanTitle) out.title = cleanTitle;
      }
    }
  }

  return out;
}

export function shouldResyncYouTubeClock(
  localTimeSec: number,
  targetTimeSec: number,
  paused: boolean
): boolean {
  if (!Number.isFinite(localTimeSec) || !Number.isFinite(targetTimeSec)) return false;
  const threshold = paused ? 0.22 : 0.45;
  return Math.abs(localTimeSec - targetTimeSec) > threshold;
}

export function formatPlaybackTime(sec: number): string {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

// ===========================================================================
// 2. INFINITE COLLABORATIVE WHITEBOARD ENGINE (Zero Permission Needed!)
// ===========================================================================

export const MAX_WB_ELEMENTS = 2000;
export const MAX_WB_POINTS_PER_STROKE = 2048;
export const MAX_WB_TEXT_LENGTH = 240;
export const MAX_WB_BG_IMAGE_CHARS = 240_000;

export const WHITEBOARD_COLORS: readonly string[] = [
  '#f8fafc', // crisp white
  '#ef4444', // tactical red
  '#f59e0b', // amber/yellow
  '#22c55e', // tactical green
  '#38bdf8', // sky cyan
  '#818cf8', // indigo
  '#f97316', // orange
  '#ec4899', // magenta
];

export type WhiteboardTool =
  | 'pen'
  | 'highlighter'
  | 'arrow'
  | 'line'
  | 'rect'
  | 'ellipse'
  | 'text'
  | 'eraser'
  | 'laser'
  | 'pan';

export interface WhiteboardBaseElement {
  id: string;
  authorPeerId: string;
  authorName: string;
  color: string;
  width: number;
  createdAt: number;
  clearEpoch: number;
}

export interface WhiteboardStrokeElement extends WhiteboardBaseElement {
  kind: 'pen' | 'highlighter';
  /** Flat interleaved [x0, y0, x1, y1, ...] rounded to 0.5 world units for ultra-compact P2P JSON */
  points: number[];
}

export interface WhiteboardShapeElement extends WhiteboardBaseElement {
  kind: 'arrow' | 'line' | 'rect' | 'ellipse';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface WhiteboardTextElement extends WhiteboardBaseElement {
  kind: 'text';
  x: number;
  y: number;
  text: string;
  fontSize: number;
}

export type WhiteboardElement =
  | WhiteboardStrokeElement
  | WhiteboardShapeElement
  | WhiteboardTextElement;

export interface WhiteboardBackgroundImage {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
  addedBy: string;
  ts: number;
}

export interface WhiteboardSnapshot {
  clearEpoch: number;
  elements: WhiteboardElement[];
  deletedIds: string[];
  background: WhiteboardBackgroundImage | null;
  backgroundUpdatedAt?: number;
}

export function sanitizeWhiteboardColor(raw: unknown, fallback = '#f8fafc'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

export function sanitizeWhiteboardElement(raw: unknown): WhiteboardElement | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.length > 0 && obj.id.length <= 64 ? obj.id : null;
  const authorPeerId =
    typeof obj.authorPeerId === 'string' && obj.authorPeerId.length > 0 && obj.authorPeerId.length <= 128
      ? obj.authorPeerId
      : null;
  const authorName =
    typeof obj.authorName === 'string'
      ? obj.authorName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) || 'Participante'
      : 'Participante';
  const color = sanitizeWhiteboardColor(obj.color);
  const widthNum = Number(obj.width);
  const width = Number.isFinite(widthNum) ? Math.max(1, Math.min(36, Math.round(widthNum * 10) / 10)) : 3;
  const createdAt =
    typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
  const clearEpoch =
    typeof obj.clearEpoch === 'number' && Number.isSafeInteger(obj.clearEpoch) && obj.clearEpoch >= 0
      ? obj.clearEpoch
      : 0;

  if (!id || !authorPeerId) return null;

  if (obj.kind === 'pen' || obj.kind === 'highlighter') {
    if (!Array.isArray(obj.points) || obj.points.length < 2) return null;
    const maxLen = Math.min(obj.points.length - (obj.points.length % 2), MAX_WB_POINTS_PER_STROKE * 2);
    const pts: number[] = [];
    for (let i = 0; i < maxLen; i += 2) {
      const x = Number(obj.points[i]);
      const y = Number(obj.points[i + 1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      pts.push(Math.round(x * 2) / 2, Math.round(y * 2) / 2);
    }
    if (pts.length < 2) return null;
    return {
      id,
      kind: obj.kind,
      authorPeerId,
      authorName,
      color,
      width,
      createdAt,
      clearEpoch,
      points: pts,
    };
  }

  if (obj.kind === 'arrow' || obj.kind === 'line' || obj.kind === 'rect' || obj.kind === 'ellipse') {
    const x1 = Number(obj.x1);
    const y1 = Number(obj.y1);
    const x2 = Number(obj.x2);
    const y2 = Number(obj.y2);
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      return null;
    }
    return {
      id,
      kind: obj.kind,
      authorPeerId,
      authorName,
      color,
      width,
      createdAt,
      clearEpoch,
      x1: Math.round(x1 * 2) / 2,
      y1: Math.round(y1 * 2) / 2,
      x2: Math.round(x2 * 2) / 2,
      y2: Math.round(y2 * 2) / 2,
    };
  }

  if (obj.kind === 'text') {
    const x = Number(obj.x);
    const y = Number(obj.y);
    const fontSizeNum = Number(obj.fontSize);
    const text =
      typeof obj.text === 'string'
        ? obj.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_WB_TEXT_LENGTH)
        : '';
    if (!Number.isFinite(x) || !Number.isFinite(y) || !text) return null;
    return {
      id,
      kind: 'text',
      authorPeerId,
      authorName,
      color,
      width,
      createdAt,
      clearEpoch,
      x: Math.round(x * 2) / 2,
      y: Math.round(y * 2) / 2,
      text,
      fontSize: Number.isFinite(fontSizeNum) ? Math.max(12, Math.min(64, Math.round(fontSizeNum))) : 18,
    };
  }

  return null;
}

export function sanitizeWhiteboardBackground(raw: unknown): WhiteboardBackgroundImage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.length > 0 && obj.id.length <= 64 ? obj.id : null;
  const dataUrl = typeof obj.dataUrl === 'string' ? obj.dataUrl : '';
  const width = Number(obj.width);
  const height = Number(obj.height);
  const addedBy = typeof obj.addedBy === 'string' ? obj.addedBy.slice(0, 128) : '';
  const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : Date.now();
  if (
    !id ||
    !isValidImageDataUrl(dataUrl, MAX_WB_BG_IMAGE_CHARS) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 8192 ||
    height > 8192
  ) {
    return null;
  }
  return { id, dataUrl, width: Math.round(width), height: Math.round(height), addedBy, ts };
}

function distToSegmentSq(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) {
    const ex = px - x1;
    const ey = py - y1;
    return ex * ex + ey * ey;
  }
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

export class CollaborativeWhiteboardEngine {
  private clearEpoch = 0;
  private elements = new Map<string, WhiteboardElement>();
  private sortedCache: WhiteboardElement[] | null = null;
  private deletedIds = new Set<string>();
  private background: WhiteboardBackgroundImage | null = null;
  private backgroundUpdatedAt = 0;

  getClearEpoch(): number {
    return this.clearEpoch;
  }

  getBackground(): WhiteboardBackgroundImage | null {
    return this.background;
  }

  getElements(): WhiteboardElement[] {
    if (!this.sortedCache) {
      // Arrival order can differ across peers, so break clock ties the same way for painting and erasing.
      this.sortedCache = Array.from(this.elements.values()).sort((a, b) =>
        a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
    }
    return this.sortedCache;
  }

  getElement(id: string): WhiteboardElement | null {
    return this.elements.get(id) ?? null;
  }

  getElementCount(): number {
    return this.elements.size;
  }

  hasSyncState(): boolean {
    return this.elements.size > 0 || this.deletedIds.size > 0 || this.clearEpoch > 0 || this.backgroundUpdatedAt > 0;
  }

  upsertElement(raw: WhiteboardElement): boolean {
    if (!Number.isSafeInteger(raw.clearEpoch) || raw.clearEpoch < this.clearEpoch) return false;
    if (raw.clearEpoch > this.clearEpoch) {
      this.clearEpoch = raw.clearEpoch;
      this.elements.clear();
      this.deletedIds.clear();
    }
    if (this.deletedIds.has(raw.id)) return false;
    const prev = this.elements.get(raw.id);
    if (prev && (prev.authorPeerId !== raw.authorPeerId || prev.kind !== raw.kind)) return false;
    if (prev && (prev.kind === 'pen' || prev.kind === 'highlighter') &&
        raw.kind === prev.kind && raw.points.length < prev.points.length) return false;
    this.elements.set(raw.id, raw);
    this.sortedCache = null;
    this.enforceCap();
    return true;
  }

  appendStrokePoints(elementId: string, flatPoints: readonly number[], pointOffset?: number): boolean {
    const el = this.elements.get(elementId);
    if (!el || (el.kind !== 'pen' && el.kind !== 'highlighter')) return false;
    if (this.deletedIds.has(elementId)) return false;
    // A late-join snapshot can contain some or all of a batch still waiting to be flushed.
    // Older senders omit the offset and always append their entire batch.
    let start = 0;
    if (pointOffset !== undefined) {
      if (!Number.isSafeInteger(pointOffset) || pointOffset < 0 || pointOffset > el.points.length / 2) return false;
      start = el.points.length - pointOffset * 2;
    }
    const maxFlat = MAX_WB_POINTS_PER_STROKE * 2;
    let added = false;
    for (let i = start; i + 1 < flatPoints.length && el.points.length + 2 <= maxFlat; i += 2) {
      const x = Number(flatPoints[i]);
      const y = Number(flatPoints[i + 1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      el.points.push(Math.round(x * 2) / 2, Math.round(y * 2) / 2);
      added = true;
    }
    return added;
  }

  deleteElement(id: string): boolean {
    if (!id) return false;
    this.deletedIds.add(id);
    if (this.deletedIds.size > MAX_WB_ELEMENTS * 2) {
      const oldest = this.deletedIds.values().next().value;
      if (oldest) this.deletedIds.delete(oldest);
    }
    const deleted = this.elements.delete(id);
    if (deleted) this.sortedCache = null;
    return deleted;
  }

  undoLastByAuthor(authorPeerId: string): string | null {
    let latest: WhiteboardElement | null = null;
    for (const el of this.elements.values()) {
      if (el.authorPeerId !== authorPeerId) continue;
      if (!latest || el.createdAt >= latest.createdAt) {
        latest = el;
      }
    }
    if (!latest) return null;
    this.deleteElement(latest.id);
    return latest.id;
  }

  clearBoard(nextEpoch?: number, includeBackground = false): number {
    if (nextEpoch !== undefined) {
      if (!Number.isSafeInteger(nextEpoch) || nextEpoch <= this.clearEpoch) {
        return this.clearEpoch;
      }
      this.clearEpoch = nextEpoch;
    } else {
      this.clearEpoch += 1;
    }
    this.elements.clear();
    this.sortedCache = null;
    this.deletedIds.clear();
    if (includeBackground) {
      this.background = null;
      this.backgroundUpdatedAt = Math.max(this.backgroundUpdatedAt + 1, Date.now());
    }
    return this.clearEpoch;
  }

  nextBackgroundTimestamp(): number {
    return Math.max(this.backgroundUpdatedAt + 1, Date.now());
  }

  setBackground(bg: WhiteboardBackgroundImage | null, ts = bg?.ts ?? Date.now()): boolean {
    const safeTs = Number.isFinite(ts) ? ts : Date.now();
    const bgTs = bg && Number.isFinite(bg.ts) ? bg.ts : safeTs;
    const effectiveTs = bg ? Math.max(safeTs, bgTs) : safeTs;
    if (!Number.isFinite(effectiveTs)) return false;
    if (effectiveTs < this.backgroundUpdatedAt) return false;
    if (bg === null) {
      if (this.background === null && effectiveTs <= this.backgroundUpdatedAt) return false;
      this.background = null;
      this.backgroundUpdatedAt = effectiveTs;
      return true;
    }
    // A removal wins ties. For simultaneous uploads, all peers pick the same ID.
    if (effectiveTs === this.backgroundUpdatedAt && (!this.background || bg.id <= this.background.id)) {
      return false;
    }
    this.background = { ...bg, ts: effectiveTs };
    this.backgroundUpdatedAt = effectiveTs;
    return true;
  }

  hitTestElement(worldX: number, worldY: number, radius = 12): WhiteboardElement | null {
    const list = this.getElements();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const el = list[i]!;
      const pad = Math.max(radius, el.width * 0.75 + 6);
      const padSq = pad * pad;

      if (el.kind === 'pen' || el.kind === 'highlighter') {
        const pts = el.points;
        if (pts.length === 2) {
          const dx = worldX - pts[0]!;
          const dy = worldY - pts[1]!;
          if (dx * dx + dy * dy <= padSq) return el;
        }
        for (let p = 0; p + 3 < pts.length; p += 2) {
          if (distToSegmentSq(worldX, worldY, pts[p]!, pts[p + 1]!, pts[p + 2]!, pts[p + 3]!) <= padSq) {
            return el;
          }
        }
      } else if (el.kind === 'line' || el.kind === 'arrow') {
        if (distToSegmentSq(worldX, worldY, el.x1, el.y1, el.x2, el.y2) <= padSq) {
          return el;
        }
      } else if (el.kind === 'rect') {
        const minX = Math.min(el.x1, el.x2);
        const maxX = Math.max(el.x1, el.x2);
        const minY = Math.min(el.y1, el.y2);
        const maxY = Math.max(el.y1, el.y2);
        if (
          distToSegmentSq(worldX, worldY, minX, minY, maxX, minY) <= padSq ||
          distToSegmentSq(worldX, worldY, maxX, minY, maxX, maxY) <= padSq ||
          distToSegmentSq(worldX, worldY, maxX, maxY, minX, maxY) <= padSq ||
          distToSegmentSq(worldX, worldY, minX, maxY, minX, minY) <= padSq
        ) {
          return el;
        }
      } else if (el.kind === 'ellipse') {
        const cx = (el.x1 + el.x2) / 2;
        const cy = (el.y1 + el.y2) / 2;
        const rx = Math.max(4, Math.abs(el.x2 - el.x1) / 2);
        const ry = Math.max(4, Math.abs(el.y2 - el.y1) / 2);
        const nx = (worldX - cx) / rx;
        const ny = (worldY - cy) / ry;
        const d = Math.hypot(nx, ny);
        const rimTol = pad / Math.min(rx, ry);
        if (Math.abs(d - 1) <= Math.max(0.18, rimTol)) {
          return el;
        }
      } else if (el.kind === 'text') {
        // UI-11: Accurate multi-line text hit-testing across all lines (not just line 1)
        const lines = el.text.split('\n');
        const maxLineLen = lines.reduce((acc, ln) => Math.max(acc, ln.length), 1);
        const lineHeight = el.fontSize * 1.35;
        const estW = Math.max(36, maxLineLen * el.fontSize * 0.62);
        const topY = el.y - el.fontSize * 1.15;
        const bottomY = el.y + Math.max(0, lines.length - 1) * lineHeight + el.fontSize * 0.35;
        if (
          worldX >= el.x - pad &&
          worldX <= el.x + estW + pad &&
          worldY >= topY - pad &&
          worldY <= bottomY + pad
        ) {
          return el;
        }
      }
    }
    return null;
  }

  exportSnapshot(): WhiteboardSnapshot {
    return {
      clearEpoch: this.clearEpoch,
      elements: this.getElements(),
      deletedIds: Array.from(this.deletedIds),
      background: this.background ? { ...this.background } : null,
      backgroundUpdatedAt: this.backgroundUpdatedAt,
    };
  }

  mergeSnapshot(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const snap = raw as Record<string, unknown>;
    const incomingEpoch =
      typeof snap.clearEpoch === 'number' && Number.isSafeInteger(snap.clearEpoch) && snap.clearEpoch >= 0
        ? snap.clearEpoch
        : 0;
    // Background updates have an independent clock. A drawing-only clear must not
    // hide a concurrent replacement or removal from a peer on the previous epoch.
    const staleDrawing = incomingEpoch < this.clearEpoch;
    let changed = false;
    if (incomingEpoch > this.clearEpoch) {
      this.clearEpoch = incomingEpoch;
      this.elements.clear();
      this.deletedIds.clear();
      changed = true;
    }

    if (!staleDrawing && Array.isArray(snap.deletedIds)) {
      for (const did of snap.deletedIds) {
        if (typeof did === 'string' && did.length > 0 && did.length <= 64) {
          if (!this.deletedIds.has(did)) {
            if (this.deleteElement(did)) changed = true;
          }
        }
      }
    }

    if (!staleDrawing && Array.isArray(snap.elements)) {
      for (const item of snap.elements) {
        const el = sanitizeWhiteboardElement(item);
        if (!el) continue;
        if (el.clearEpoch !== this.clearEpoch || this.deletedIds.has(el.id)) continue;
        const prev = this.elements.get(el.id);
        if (!prev) {
          this.elements.set(el.id, el);
          changed = true;
        } else if (
          el.authorPeerId === prev.authorPeerId && el.kind === prev.kind &&
          (el.kind === 'pen' || el.kind === 'highlighter') &&
          (prev.kind === 'pen' || prev.kind === 'highlighter') &&
          el.points.length > prev.points.length
        ) {
          this.elements.set(el.id, el);
          changed = true;
        }
      }
    }

    const incomingBgTs =
      typeof snap.backgroundUpdatedAt === 'number' && Number.isFinite(snap.backgroundUpdatedAt)
        ? snap.backgroundUpdatedAt
        : null;
    if (snap.background !== undefined) {
      if (snap.background === null) {
        if (incomingBgTs !== null && this.setBackground(null, incomingBgTs)) changed = true;
      } else {
        const bg = sanitizeWhiteboardBackground(snap.background);
        const bgTs = Math.max(bg?.ts ?? 0, incomingBgTs ?? 0);
        if (bg && this.setBackground(bg, bgTs)) changed = true;
      }
    }

    if (changed) {
      this.sortedCache = null;
    }
    this.enforceCap();
    return changed;
  }

  reset(): void {
    this.clearEpoch = 0;
    this.elements.clear();
    this.sortedCache = null;
    this.deletedIds.clear();
    this.background = null;
    this.backgroundUpdatedAt = 0;
  }

  private enforceCap(): void {
    if (this.elements.size <= MAX_WB_ELEMENTS) return;
    const sorted = this.getElements();
    const dropCount = this.elements.size - MAX_WB_ELEMENTS;
    for (let i = 0; i < dropCount; i += 1) {
      const oldest = sorted[i];
      if (oldest) this.deleteElement(oldest.id);
    }
    this.sortedCache = null;
  }
}

// ===========================================================================
// 3. SHARED COLLABORATIVE NOTEPAD ENGINE (Real-Time Delta + Cursor Transform)
// ===========================================================================

export const MAX_NOTEPAD_TITLE_LEN = 80;
export const MAX_NOTEPAD_CHARS = 60_000;

export interface TextDeltaOp {
  pos: number;
  delCount: number;
  insert: string;
}

export interface NotepadDeltaPacket {
  opId: string;
  rev: number;
  baseHash: string;
  afterHash: string;
  delta: TextDeltaOp;
  authorPeerId: string;
  authorName: string;
  ts: number;
}

export interface NotepadSnapshot {
  title: string;
  titleRev: number;
  titlePeerId: string;
  content: string;
  rev: number;
  lastPeerId: string;
  contentHash: string;
  updatedAt: number;
}

export function fastTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function computeTextDelta(prev: string, next: string): TextDeltaOp | null {
  if (prev === next) return null;
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start += 1;
  }
  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd -= 1;
    nextEnd -= 1;
  }
  return {
    pos: start,
    delCount: prevEnd - start,
    insert: next.slice(start, nextEnd),
  };
}

export function applyTextDelta(text: string, delta: TextDeltaOp): string {
  const pos = Math.max(0, Math.min(text.length, Math.floor(delta.pos)));
  const delCount = Math.max(0, Math.min(text.length - pos, Math.floor(delta.delCount)));
  const insert = typeof delta.insert === 'string' ? delta.insert : '';
  const merged = text.slice(0, pos) + insert + text.slice(pos + delCount);
  return merged.length > MAX_NOTEPAD_CHARS ? merged.slice(0, MAX_NOTEPAD_CHARS) : merged;
}

export function transformCursorPosition(cursor: number, delta: TextDeltaOp): number {
  const pos = Math.max(0, delta.pos);
  const delEnd = pos + Math.max(0, delta.delCount);
  const insLen = delta.insert.length;
  if (cursor <= pos) return cursor;
  if (cursor >= delEnd) return Math.max(0, cursor - (delEnd - pos) + insLen);
  // Cursor was inside the deleted range -> place cleanly at end of inserted text
  return pos + insLen;
}

export class CollaborativeNotepadEngine {
  private title = 'Bloco de Notas da Sala';
  private titleRev = 0;
  private titlePeerId = '';
  private content = '';
  private rev = 0;
  private lastPeerId = '';
  private updatedAt = 0;
  private seenOpIds = new Set<string>();

  getTitle(): string {
    return this.title;
  }

  getTitleRev(): number {
    return this.titleRev;
  }

  getContent(): string {
    return this.content;
  }

  getRev(): number {
    return this.rev;
  }

  getContentHash(): string {
    return fastTextHash(this.content);
  }

  applyLocalContent(
    nextRaw: string,
    authorPeerId: string,
    authorName: string
  ): NotepadDeltaPacket | null {
    const next = nextRaw.length > MAX_NOTEPAD_CHARS ? nextRaw.slice(0, MAX_NOTEPAD_CHARS) : nextRaw;
    const delta = computeTextDelta(this.content, next);
    if (!delta) return null;

    const baseHash = fastTextHash(this.content);
    this.content = next;
    this.rev += 1;
    this.lastPeerId = authorPeerId;
    this.updatedAt = Date.now();
    const afterHash = fastTextHash(this.content);
    const opId = `np_${this.rev}_${authorPeerId.slice(-6)}_${Math.random().toString(36).slice(2, 7)}`;
    this.trackSeenOp(opId);

    return {
      opId,
      rev: this.rev,
      baseHash,
      afterHash,
      delta,
      authorPeerId,
      authorName,
      ts: this.updatedAt,
    };
  }

  applyLocalTitle(
    nextTitleRaw: string,
    authorPeerId: string
  ): { title: string; titleRev: number; titlePeerId: string; ts: number } | null {
    const clean = nextTitleRaw.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_NOTEPAD_TITLE_LEN);
    if (clean === this.title) return null;
    this.title = clean;
    this.titleRev += 1;
    this.titlePeerId = authorPeerId;
    this.updatedAt = Date.now();
    return {
      title: this.title,
      titleRev: this.titleRev,
      titlePeerId: this.titlePeerId,
      ts: this.updatedAt,
    };
  }

  applyRemoteTitle(incoming: { title: string; titleRev: number; titlePeerId: string; ts?: number }): boolean {
    if (typeof incoming.title !== 'string' || !Number.isSafeInteger(incoming.titleRev) || incoming.titleRev < 0) {
      return false;
    }
    const clean = incoming.title.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_NOTEPAD_TITLE_LEN);
    const wins =
      incoming.titleRev > this.titleRev ||
      (incoming.titleRev === this.titleRev &&
        (incoming.titlePeerId > this.titlePeerId ||
          (incoming.titleRev > 0 && incoming.titlePeerId === this.titlePeerId && clean > this.title)));
    if (!wins) return false;
    this.title = clean;
    this.titleRev = incoming.titleRev;
    this.titlePeerId = incoming.titlePeerId;
    this.updatedAt = incoming.ts ?? Date.now();
    return true;
  }

  applyRemoteDelta(
    pkt: NotepadDeltaPacket,
    selection?: { start: number; end: number }
  ): {
    applied: boolean;
    needsResync: boolean;
    nextSelection?: { start: number; end: number };
  } {
    if (!pkt || typeof pkt.opId !== 'string' || this.seenOpIds.has(pkt.opId)) {
      return { applied: false, needsResync: false };
    }
    if (
      !pkt.delta ||
      !Number.isSafeInteger(pkt.delta.pos) || pkt.delta.pos < 0 ||
      !Number.isSafeInteger(pkt.delta.delCount) || pkt.delta.delCount < 0 ||
      typeof pkt.delta.insert !== 'string' ||
      pkt.delta.insert.length > MAX_NOTEPAD_CHARS ||
      typeof pkt.rev !== 'number' ||
      !Number.isSafeInteger(pkt.rev) ||
      pkt.rev <= 0 ||
      typeof pkt.authorPeerId !== 'string' ||
      !pkt.authorPeerId
    ) {
      return { applied: false, needsResync: false };
    }

    // A snapshot may already include this edit without containing its operation ID.
    // Resolve concurrent revisions in the same order as mergeSnapshot.
    if (pkt.rev < this.rev || (pkt.rev === this.rev && pkt.authorPeerId <= this.lastPeerId)) {
      // After reconnecting, the same identity can edit a different base at the
      // same revision. Reconcile the two snapshots without replaying the delta.
      const conflict = pkt.rev === this.rev && pkt.authorPeerId === this.lastPeerId &&
        pkt.afterHash !== this.getContentHash();
      return { applied: false, needsResync: conflict };
    }
    if (fastTextHash(this.content) !== pkt.baseHash ||
        pkt.delta.pos + pkt.delta.delCount > this.content.length) {
      return { applied: false, needsResync: true };
    }

    const nextContent = applyTextDelta(this.content, pkt.delta);
    if (fastTextHash(nextContent) !== pkt.afterHash) {
      return { applied: false, needsResync: true };
    }
    this.trackSeenOp(pkt.opId);
    const nextSelection = selection
      ? {
          start: Math.min(nextContent.length, transformCursorPosition(selection.start, pkt.delta)),
          end: Math.min(nextContent.length, transformCursorPosition(selection.end, pkt.delta)),
        }
      : undefined;

    this.content = nextContent;
    this.rev = pkt.rev;
    this.lastPeerId = pkt.authorPeerId;
    const safeTs = typeof pkt.ts === 'number' && Number.isFinite(pkt.ts) ? pkt.ts : Date.now();
    this.updatedAt = Math.max(this.updatedAt, safeTs);

    return {
      applied: true,
      needsResync: false,
      nextSelection,
    };
  }

  exportSnapshot(): NotepadSnapshot {
    return {
      title: this.title,
      titleRev: this.titleRev,
      titlePeerId: this.titlePeerId,
      content: this.content,
      rev: this.rev,
      lastPeerId: this.lastPeerId,
      contentHash: fastTextHash(this.content),
      updatedAt: this.updatedAt,
    };
  }

  mergeSnapshot(raw: unknown): boolean {
    if (!raw || typeof raw !== 'object') return false;
    const s = raw as Record<string, unknown>;
    let changed = false;

    if (
      typeof s.title === 'string' &&
      typeof s.titleRev === 'number' &&
      Number.isInteger(s.titleRev) &&
      typeof s.titlePeerId === 'string'
    ) {
      if (this.applyRemoteTitle({ title: s.title, titleRev: s.titleRev, titlePeerId: s.titlePeerId })) {
        changed = true;
      }
    }

    if (
      typeof s.content === 'string' &&
      typeof s.rev === 'number' &&
      Number.isSafeInteger(s.rev) &&
      s.rev >= 0 &&
      typeof s.lastPeerId === 'string'
    ) {
      const content =
        s.content.length > MAX_NOTEPAD_CHARS ? s.content.slice(0, MAX_NOTEPAD_CHARS) : s.content;
      if (s.contentHash !== undefined && s.contentHash !== fastTextHash(content)) return changed;
      const incomingWins =
        s.rev > this.rev ||
        (s.rev === this.rev &&
          (s.lastPeerId > this.lastPeerId ||
            (s.lastPeerId === this.lastPeerId &&
              (content.length > this.content.length ||
                (content.length === this.content.length && content > this.content)))));
      if (incomingWins && content !== this.content) {
        this.content = content;
        this.rev = s.rev;
        this.lastPeerId = s.lastPeerId;
        this.updatedAt = typeof s.updatedAt === 'number' ? s.updatedAt : Date.now();
        changed = true;
      } else if (incomingWins) {
        this.rev = s.rev;
        this.lastPeerId = s.lastPeerId;
      }
    }

    return changed;
  }

  reset(): void {
    this.title = 'Bloco de Notas da Sala';
    this.titleRev = 0;
    this.titlePeerId = '';
    this.content = '';
    this.rev = 0;
    this.lastPeerId = '';
    this.updatedAt = 0;
    this.seenOpIds.clear();
  }

  private trackSeenOp(opId: string): void {
    this.seenOpIds.add(opId);
    if (this.seenOpIds.size > 1024) {
      const oldest = this.seenOpIds.values().next().value;
      if (oldest) this.seenOpIds.delete(oldest);
    }
  }
}
