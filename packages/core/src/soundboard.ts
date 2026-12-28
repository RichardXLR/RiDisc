// Unlimited P2P Soundboard Core Engine (TypeScript strict, platform-agnostic)
// - Unlimited local IndexedDB library (metadata store + lazy binary blob store) with RAM fallback
// - Starts 100% clean (0 pre-installed sounds) — user adds/records only their own clips
// - Content-addressed P2P DataChannel delivery (0-byte repeat playback via hash cache + SHA-256 verification)
// - Built-in waveform peak extraction, PCM WAV trimming, hotkey normalization, and anti-spam guardrails

import { normalizeHotkeyString } from './soundboard-hotkeys.js';

export const SOUNDBOARD_DB_NAME = 'ridisc_soundboard_v1';
export const SOUNDBOARD_DB_VERSION = 1;
export const SOUNDBOARD_MAX_IMPORT_BYTES = 12 * 1024 * 1024; // 12 MiB source import cap (can be trimmed down)
export const SOUNDBOARD_MAX_WIRE_BYTES = 4 * 1024 * 1024; // 4 MiB max P2P wire transfer per clip
export const SOUNDBOARD_MAX_PLAY_SEC = 30; // Max 30s playback per trigger
export const SOUNDBOARD_MIN_PLAY_SEC = 0.1;
export const SOUNDBOARD_CHUNK_BYTES = 10 * 1024; // 10 KiB raw -> ~13.9 KiB base64 JSON (100% safe under 16 KiB SCTP maxMessageSize)
export const SOUNDBOARD_MAX_CHUNKS = 410; // 410 * 10 KiB = 4.0+ MiB
export const SOUNDBOARD_REMOTE_CACHE_MAX_ITEMS = 48;
export const SOUNDBOARD_REMOTE_CACHE_MAX_BYTES = 12 * 1024 * 1024;
export const SOUNDBOARD_REMOTE_CACHE_IDLE_TTL_MS = 120_000;
export const SOUNDBOARD_RECENT_MAX_ITEMS = 24;
export const SOUNDBOARD_PENDING_TTL_MS = 20_000;
export const SOUNDBOARD_PLAY_WAIT_TTL_MS = 8_000;
export const SOUNDBOARD_RATE_WINDOW_MS = 4_000;
export const SOUNDBOARD_MAX_TRIGGERS_PER_WINDOW = 5;
export const SOUNDBOARD_MAX_CONCURRENT_PER_PEER = 2;
export const SOUNDBOARD_MAX_CONCURRENT_REMOTE = 4;
export const SOUNDBOARD_WAVEFORM_BARS = 24;

export const SOUNDBOARD_EMOJIS: readonly string[] = [
  '🔊', '📯', '💥', '🥁', '🎺', '🏆', '🦆', '😂',
  '🔥', '⚡', '💀', '🚨', '🎵', '🎸', '🎤', '👏',
  '😱', '🤡', '🚀', '💎', '👾', '🎮', '🔔', '💣',
];

const ALLOWED_AUDIO_MIMES = new Set<string>([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/mp4',
  'audio/aac',
  'audio/x-m4a',
  'audio/m4a',
  'audio/flac',
  'audio/x-flac',
]);

const EXT_TO_AUDIO_MIME: Readonly<Record<string, string>> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  wave: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  webm: 'audio/webm',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
};

export interface SoundboardClipMeta {
  id: string;
  hash: string;
  name: string;
  emoji: string;
  mime: string;
  sizeBytes: number;
  durationMs: number;
  trimStartSec: number;
  trimEndSec: number;
  volume: number;
  hotkey: string;
  favorite: boolean;
  peaks: number[];
  builtin?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SoundboardClipRecord extends SoundboardClipMeta {
  bytes: Uint8Array;
}

export type SoundboardPlayScope = 'personal' | 'room' | 'builtin';

export interface SoundboardPlayWireMessage {
  type: 'soundboard-play';
  playId: string;
  hash: string;
  name: string;
  emoji: string;
  mime: string;
  sizeBytes: number;
  durationMs: number;
  trimStartSec: number;
  trimEndSec: number;
  volume: number;
  voiceChannel: string;
  scope?: SoundboardPlayScope;
  ts: number;
}

export interface SoundboardChunkWireMessage {
  type: 'soundboard-chunk';
  hash: string;
  mime: string;
  sizeBytes: number;
  index: number;
  total: number;
  data: string;
}

export interface SoundboardReqWireMessage {
  type: 'soundboard-req';
  hash: string;
  playId: string;
}

export interface SoundboardStopWireMessage {
  type: 'soundboard-stop';
  voiceChannel: string;
  playId?: string;
}

export type SoundboardWireMessage =
  | SoundboardPlayWireMessage
  | SoundboardChunkWireMessage
  | SoundboardReqWireMessage
  | SoundboardStopWireMessage;

export interface SoundboardCachedAudio {
  hash: string;
  mime: string;
  sizeBytes: number;
  bytes: Uint8Array;
}

export interface SoundboardRecentRemoteClip {
  hash: string;
  name: string;
  emoji: string;
  mime: string;
  sizeBytes: number;
  durationMs: number;
  trimStartSec: number;
  trimEndSec: number;
  volume: number;
  senderPeerId: string;
  senderName: string;
  playedAt: number;
}

export type SoundboardIncomingAction =
  | {
      kind: 'play';
      fromPeerId: string;
      packet: SoundboardPlayWireMessage;
      audio: SoundboardCachedAudio;
    }
  | {
      kind: 'request-audio';
      toPeerId: string;
      hash: string;
      playId: string;
    }
  | {
      kind: 'serve-audio';
      toPeerId: string;
      hash: string;
      playId: string;
    }
  | {
      kind: 'stop';
      fromPeerId: string;
      voiceChannel: string;
      playId?: string;
    }
  | {
      kind: 'ignored';
      reason: string;
    };

// ---------------------------------------------------------------------------
// Sanitization & Pure Helpers
// ---------------------------------------------------------------------------

export function sanitizeSoundName(raw: unknown, fallback = 'Som'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36);
  return cleaned || fallback;
}

export function sanitizeSoundEmoji(raw: unknown, fallback = '🔊'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f<>&"'`]/g, '')
    .trim()
    .slice(0, 8);
  return cleaned || fallback;
}

export function sanitizeSoundMime(rawMime?: string | null, fileName?: string | null): string | null {
  const base =
    typeof rawMime === 'string' ? rawMime.split(';')[0]?.trim().toLowerCase() ?? '' : '';
  if (base && ALLOWED_AUDIO_MIMES.has(base)) {
    if (base === 'audio/mp3') return 'audio/mpeg';
    if (base === 'audio/wave' || base === 'audio/x-wav') return 'audio/wav';
    if (base === 'audio/m4a' || base === 'audio/x-m4a') return 'audio/mp4';
    if (base === 'audio/x-flac') return 'audio/flac';
    return base;
  }
  if (typeof fileName === 'string') {
    const ext = fileName.trim().toLowerCase().split('.').pop() ?? '';
    if (ext && Object.prototype.hasOwnProperty.call(EXT_TO_AUDIO_MIME, ext)) {
      return EXT_TO_AUDIO_MIME[ext] ?? null;
    }
  }
  return null;
}

export function sanitizeSoundHash(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return /^[a-f0-9]{16,64}$/.test(trimmed) ? trimmed : null;
}

export function sanitizePlayId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^[a-zA-Z0-9_-]{4,64}$/.test(trimmed) ? trimmed : null;
}

export function clampSoundVolume(val: unknown, fallback = 1): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.1, Math.min(2.0, Math.round(n * 100) / 100));
}

export function clampTrimRange(
  durationSec: number,
  startSec: unknown,
  endSec: unknown
): { trimStartSec: number; trimEndSec: number; effectiveDurationSec: number } {
  const safeDur =
    Number.isFinite(durationSec) && durationSec > 0 ? Math.max(SOUNDBOARD_MIN_PLAY_SEC, durationSec) : 1;
  const rawStart = typeof startSec === 'number' && Number.isFinite(startSec) ? startSec : 0;
  const trimStartSec = Math.max(0, Math.min(Math.max(0, safeDur - SOUNDBOARD_MIN_PLAY_SEC), rawStart));
  const defaultEnd = Math.min(safeDur, trimStartSec + SOUNDBOARD_MAX_PLAY_SEC);
  const rawEnd =
    typeof endSec === 'number' && Number.isFinite(endSec) && endSec > 0 ? endSec : defaultEnd;
  const maxAllowedEnd = Math.min(safeDur, trimStartSec + SOUNDBOARD_MAX_PLAY_SEC);
  const minAllowedEnd = Math.min(safeDur, trimStartSec + SOUNDBOARD_MIN_PLAY_SEC);
  const trimEndSec = Math.max(minAllowedEnd, Math.min(maxAllowedEnd, rawEnd));
  const roundedStart = Math.round(trimStartSec * 100) / 100;
  const roundedEnd = Math.round(trimEndSec * 100) / 100;
  return {
    trimStartSec: roundedStart,
    trimEndSec: Math.max(roundedStart + SOUNDBOARD_MIN_PLAY_SEC, roundedEnd),
    effectiveDurationSec: Math.max(SOUNDBOARD_MIN_PLAY_SEC, roundedEnd - roundedStart),
  };
}

export function normalizeSoundPeaks(raw: unknown, bars = SOUNDBOARD_WAVEFORM_BARS): number[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return Array.from({ length: bars }, (_, idx) => {
      const wave = Math.sin((idx / Math.max(1, bars - 1)) * Math.PI);
      return Math.round(18 + wave * 42);
    });
  }
  const out: number[] = [];
  for (let i = 0; i < bars; i += 1) {
    const srcIdx = Math.min(raw.length - 1, Math.floor((i * raw.length) / bars));
    const v = Number(raw[srcIdx]);
    out.push(Number.isFinite(v) ? Math.max(6, Math.min(100, Math.round(v))) : 20);
  }
  return out;
}

export function extractAudioPeaks(buffer: AudioBuffer, bars = SOUNDBOARD_WAVEFORM_BARS): number[] {
  const safeBars = Math.max(8, Math.min(64, Math.floor(bars)));
  if (!buffer || typeof buffer.getChannelData !== 'function' || buffer.length <= 0) {
    return normalizeSoundPeaks(null, safeBars);
  }
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const len = ch0.length;
  const step = Math.max(1, Math.floor(len / safeBars));
  const rawPeaks: number[] = [];
  let maxPeak = 0.001;

  for (let b = 0; b < safeBars; b += 1) {
    const start = b * step;
    const end = Math.min(len, b === safeBars - 1 ? len : start + step);
    const stride = Math.max(1, Math.floor((end - start) / 256));
    let peak = 0;
    for (let i = start; i < end; i += stride) {
      const a0 = Math.abs(ch0[i] ?? 0);
      const a1 = ch1 ? Math.abs(ch1[i] ?? 0) : 0;
      const m = a0 > a1 ? a0 : a1;
      if (m > peak) peak = m;
    }
    rawPeaks.push(peak);
    if (peak > maxPeak) maxPeak = peak;
  }

  return rawPeaks.map((p) => Math.max(8, Math.min(100, Math.round((p / maxPeak) * 100))));
}

export function formatSoundDuration(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? sec : 0;
  if (safe < 10) return `${safe.toFixed(1)}s`;
  return `${Math.round(safe)}s`;
}

export function stripAudioExtension(fileName: string): string {
  return fileName.replace(/\.[a-z0-9]{1,6}$/i, '').replace(/[_-]+/g, ' ').trim();
}

const HEX_LUT: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
);

export function soundBytesToBase64(bytes: Uint8Array): string {
  const step = 0x2000;
  if (bytes.length <= step) {
    return btoa(String.fromCharCode(...bytes));
  }
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + step)));
  }
  return btoa(parts.join(''));
}

export function soundBase64ToBytes(b64: string): Uint8Array | null {
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export async function computeSoundHash(bytes: Uint8Array): Promise<string> {
  try {
    const subtle = typeof crypto !== 'undefined' ? crypto.subtle : undefined;
    if (subtle && typeof subtle.digest === 'function') {
      let digestInput: ArrayBuffer;
      if (
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength &&
        bytes.buffer instanceof ArrayBuffer
      ) {
        digestInput = bytes.buffer;
      } else {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        digestInput = copy.buffer;
      }
      const digest = await subtle.digest('SHA-256', digestInput);
      const view = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < view.length; i += 1) {
        hex += HEX_LUT[view[i]!]!;
      }
      return hex;
    }
  } catch {
    // Fallback below for non-secure test contexts
  }
  // Deterministic 128-bit FNV-1a dual-lane fallback
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x01000193) >>> 0;
    h3 = Math.imul(h3 ^ (b ^ 0x5a), 0x85ebca6b) >>> 0;
    h4 = Math.imul(h4 ^ ((b * 31 + i) & 0xff), 0xc2b2ae35) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    h3.toString(16).padStart(8, '0') +
    h4.toString(16).padStart(8, '0')
  );
}

// ---------------------------------------------------------------------------
// PCM WAV Encoder (for Trimmed Clips & Custom Recordings)
// ---------------------------------------------------------------------------

export function generateWavBytes(samples: Float32Array, sampleRate = 22050): Uint8Array {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16-bit
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const i16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    view.setInt16(offset, Math.max(-32768, Math.min(32767, i16)), true);
    offset += 2;
  }
  return new Uint8Array(buf);
}

/**
 * Downmix & resample a trimmed slice of an AudioBuffer into compact 22.05 kHz mono 16-bit WAV.
 * Used when a user imports a large audio file (> 3.5 MiB) and trims a short clip so P2P delivery
 * stays blazingly fast (< 1.3 MiB for 30s) without external encoders.
 */
export function encodeTrimmedWavFromBuffer(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number,
  targetRate = 22050
): Uint8Array {
  const srcRate = buffer.sampleRate || 48000;
  const clamped = clampTrimRange(buffer.duration, startSec, endSec);
  const startIdx = Math.max(0, Math.floor(clamped.trimStartSec * srcRate));
  const endIdx = Math.min(buffer.length, Math.ceil(clamped.trimEndSec * srcRate));
  const srcLen = Math.max(1, endIdx - startIdx);
  const outRate = Math.min(srcRate, Math.max(16000, Math.round(targetRate)));
  const outLen = Math.max(1, Math.floor((srcLen * outRate) / srcRate));
  const ratio = srcRate / outRate;

  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
  const out = new Float32Array(outLen);

  for (let i = 0; i < outLen; i += 1) {
    const pos = startIdx + i * ratio;
    const idx0 = Math.min(buffer.length - 1, Math.floor(pos));
    const idx1 = Math.min(buffer.length - 1, idx0 + 1);
    const frac = pos - idx0;
    const s0 = ch1 ? ((ch0[idx0] ?? 0) + (ch1[idx0] ?? 0)) * 0.5 : (ch0[idx0] ?? 0);
    const s1 = ch1 ? ((ch0[idx1] ?? 0) + (ch1[idx1] ?? 0)) * 0.5 : (ch0[idx1] ?? 0);
    out[i] = s0 + (s1 - s0) * frac;
  }

  return generateWavBytes(out, outRate);
}

/** Identifies legacy pre-seeded built-in clips so they are cleaned up without touching user sounds. */
export function isLegacyBuiltinSoundClip(meta: Pick<SoundboardClipMeta, 'id' | 'builtin'>): boolean {
  return Boolean(meta.builtin) || meta.id.startsWith('builtin-');
}

// ---------------------------------------------------------------------------
// Unlimited IndexedDB Store (Metadata + Lazy Binary Blobs) + Memory Fallback
// ---------------------------------------------------------------------------

export class SoundboardStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memMeta = new Map<string, SoundboardClipMeta>();
  private memBlobs = new Map<string, Uint8Array>();
  private writes = new Map<string, Promise<void>>();

  // Keep a clip's fallback state in the same order as its IndexedDB transactions.
  private async write<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(id);
    const pending = previous ? previous.then(operation, operation) : operation();
    const settled = pending.then(
      () => {},
      () => {}
    );
    this.writes.set(id, settled);
    try {
      return await pending;
    } finally {
      if (this.writes.get(id) === settled) this.writes.delete(id);
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(SOUNDBOARD_DB_NAME, SOUNDBOARD_DB_VERSION);
        let blocked = false;
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('clips')) {
            db.createObjectStore('clips', { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains('blobs')) {
            db.createObjectStore('blobs', { keyPath: 'id' });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          if (blocked) {
            db.close();
            return;
          }
          const current = this.dbPromise;
          db.onversionchange = () => {
            db.close();
            if (this.dbPromise === current) this.dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          this.dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          blocked = true;
          this.dbPromise = null;
          resolve(null);
        };
      } catch {
        this.dbPromise = null;
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async listMeta(): Promise<SoundboardClipMeta[]> {
    const db = await this.openDb();
    if (!db) {
      return Array.from(this.memMeta.values()).sort((a, b) => a.createdAt - b.createdAt);
    }
    try {
      const rows = await new Promise<SoundboardClipMeta[]>((resolve, reject) => {
        const tx = db.transaction('clips', 'readonly');
        const req = tx.objectStore('clips').getAll();
        req.onsuccess = () => resolve((req.result as SoundboardClipMeta[]) ?? []);
        req.onerror = () => reject(req.error);
      });
      const merged = new Map<string, SoundboardClipMeta>();
      for (const r of rows) {
        if (r && typeof r.id === 'string') merged.set(r.id, r);
      }
      for (const [id, m] of this.memMeta) {
        merged.set(id, m);
      }
      return Array.from(merged.values()).sort((a, b) => a.createdAt - b.createdAt);
    } catch {
      return Array.from(this.memMeta.values()).sort((a, b) => a.createdAt - b.createdAt);
    }
  }

  async getBlob(id: string): Promise<Uint8Array | null> {
    const memHit = this.memBlobs.get(id);
    if (memHit) return memHit;
    const db = await this.openDb();
    if (!db) return null;
    try {
      const rec = await new Promise<{ id: string; bytes: ArrayBuffer | Uint8Array } | undefined>(
        (resolve, reject) => {
          const tx = db.transaction('blobs', 'readonly');
          const req = tx.objectStore('blobs').get(id);
          req.onsuccess = () =>
            resolve(req.result as { id: string; bytes: ArrayBuffer | Uint8Array } | undefined);
          req.onerror = () => reject(req.error);
        }
      );
      if (!rec?.bytes) return null;
      if (rec.bytes instanceof Uint8Array) return rec.bytes;
      return new Uint8Array(rec.bytes);
    } catch {
      return null;
    }
  }

  async putClip(record: SoundboardClipRecord): Promise<{ persisted: boolean }> {
    const { bytes, ...meta } = record;
    return this.write(meta.id, () => this.saveClip(meta, bytes));
  }

  private persist(
    db: IDBDatabase,
    stores: string[],
    enqueue: (tx: IDBTransaction) => void
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('tx aborted'));
      try {
        enqueue(tx);
      } catch (error) {
        // A synchronous failure in the second request does not roll back
        // the first one automatically.
        tx.abort();
        reject(error);
      }
    });
  }

  private async saveClip(meta: SoundboardClipMeta, bytes: Uint8Array): Promise<{ persisted: boolean }> {
    const db = await this.openDb();
    if (!db) {
      this.memMeta.set(meta.id, meta);
      this.memBlobs.set(meta.id, bytes);
      return { persisted: false };
    }
    try {
      const bufCopy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(bufCopy).set(bytes);
      await this.persist(db, ['clips', 'blobs'], (tx) => {
        tx.objectStore('clips').put(meta);
        tx.objectStore('blobs').put({ id: meta.id, bytes: bufCopy });
      });
      this.memMeta.delete(meta.id);
      this.memBlobs.delete(meta.id);
      return { persisted: true };
    } catch {
      this.memMeta.set(meta.id, meta);
      this.memBlobs.set(meta.id, bytes);
      return { persisted: false };
    }
  }

  async putMeta(meta: SoundboardClipMeta): Promise<void> {
    const snapshot = { ...meta };
    return this.write(meta.id, () => this.saveMeta(snapshot));
  }

  private async saveMeta(meta: SoundboardClipMeta): Promise<void> {
    // Retry the entire clip if the last full write failed. Never persist a
    // new hash alone while the stored audio still belongs to the old clip.
    const bytes = this.memBlobs.get(meta.id);
    if (bytes) {
      await this.saveClip(meta, bytes);
      return;
    }
    const db = await this.openDb();
    if (!db) {
      this.memMeta.set(meta.id, meta);
      return;
    }
    try {
      await this.persist(db, ['clips'], (tx) => {
        tx.objectStore('clips').put(meta);
      });
      this.memMeta.delete(meta.id);
    } catch {
      this.memMeta.set(meta.id, meta);
    }
  }

  async deleteClip(id: string): Promise<void> {
    return this.write(id, () => this.removeClip(id));
  }

  private async removeClip(id: string): Promise<void> {
    this.memMeta.delete(id);
    this.memBlobs.delete(id);
    const db = await this.openDb();
    if (!db) return;
    try {
      await this.persist(db, ['clips', 'blobs'], (tx) => {
        tx.objectStore('clips').delete(id);
        tx.objectStore('blobs').delete(id);
      });
    } catch {
      // ignore delete errors
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.writes.values());
    const p = this.dbPromise;
    this.dbPromise = null;
    if (!p) return;
    try {
      const db = await p;
      db?.close();
    } catch {
      // ignore
    }
  }
}

// ---------------------------------------------------------------------------
// Content-Addressed P2P Soundboard Protocol State Machine
// ---------------------------------------------------------------------------

interface PendingChunkAssembly {
  fromPeerId: string;
  hash: string;
  mime: string;
  sizeBytes: number;
  total: number;
  received: number;
  parts: Array<Uint8Array | undefined>;
  createdAt: number;
  lastChunkAt: number;
}

interface PendingPlayWait {
  fromPeerId: string;
  packet: SoundboardPlayWireMessage;
  receivedAt: number;
}

interface IncomingSoundOptions {
  localVoiceChannel: string | null;
  resolveLocalAudio?: (hash: string) => Promise<SoundboardCachedAudio | null>;
  canPeerPlay?: (fromPeerId: string, packet: SoundboardPlayWireMessage) => boolean;
  onAudioCached?: (audio: SoundboardCachedAudio) => void;
  now?: number;
}

export class SoundboardP2PMesh {
  private remoteCache = new Map<string, SoundboardCachedAudio>();
  private remoteCacheLastAccess = new Map<string, number>();
  private remoteCacheBytes = 0;
  private idleTrimTimer: ReturnType<typeof setTimeout> | null = null;
  private peerKnownHashes = new Map<string, Set<string>>();
  private pendingChunks = new Map<string, PendingChunkAssembly>();
  private verifyingChunks = new Map<string, PendingChunkAssembly>();
  private pendingPlays = new Map<string, PendingPlayWait>();
  private resolvingPlays = new Set<PendingPlayWait>();
  private rateBuckets = new Map<string, Map<string, number>>();
  private recentRemote = new Map<string, SoundboardRecentRemoteClip>();

  private scheduleIdleTrim(): void {
    if (this.idleTrimTimer !== null) {
      clearTimeout(this.idleTrimTimer);
      this.idleTrimTimer = null;
    }
    if (this.remoteCache.size === 0) return;
    const timer = setTimeout(() => {
      this.idleTrimTimer = null;
      this.trimIdleCaches(false);
    }, SOUNDBOARD_REMOTE_CACHE_IDLE_TTL_MS);
    const timerObj = timer as unknown as { unref?: () => void };
    if (typeof timerObj.unref === 'function') {
      timerObj.unref();
    }
    this.idleTrimTimer = timer;
  }

  /**
   * Evicts remote cached audio clips that have been idle longer than SOUNDBOARD_REMOTE_CACHE_IDLE_TTL_MS
   * (or all remote cached clips when `force = true`).
   */
  trimIdleCaches(force = false, now = Date.now()): void {
    for (const [hash, audio] of Array.from(this.remoteCache.entries())) {
      const lastAccess = this.remoteCacheLastAccess.get(hash) ?? 0;
      if (force || now - lastAccess >= SOUNDBOARD_REMOTE_CACHE_IDLE_TTL_MS) {
        this.remoteCache.delete(hash);
        this.remoteCacheLastAccess.delete(hash);
        this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - audio.bytes.byteLength);
      }
    }
    if (this.remoteCache.size === 0 && this.idleTrimTimer !== null) {
      clearTimeout(this.idleTrimTimer);
      this.idleTrimTimer = null;
    } else if (this.remoteCache.size > 0) {
      this.scheduleIdleTrim();
    }
  }

  getCachedAudio(hash: string): SoundboardCachedAudio | null {
    const hit = this.remoteCache.get(hash);
    if (!hit) return null;
    // Touch LRU
    this.remoteCache.delete(hash);
    this.remoteCache.set(hash, hit);
    this.remoteCacheLastAccess.set(hash, Date.now());
    return hit;
  }

  putCachedAudio(audio: SoundboardCachedAudio): void {
    if (audio.bytes.byteLength <= 0 || audio.bytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) return;
    const now = Date.now();
    const prev = this.remoteCache.get(audio.hash);
    if (prev) {
      this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - prev.bytes.byteLength);
      this.remoteCache.delete(audio.hash);
    }
    this.remoteCache.set(audio.hash, audio);
    this.remoteCacheLastAccess.set(audio.hash, now);
    this.remoteCacheBytes += audio.bytes.byteLength;

    while (
      this.remoteCache.size > SOUNDBOARD_REMOTE_CACHE_MAX_ITEMS ||
      (this.remoteCacheBytes > SOUNDBOARD_REMOTE_CACHE_MAX_BYTES && this.remoteCache.size > 1)
    ) {
      const oldestKey = this.remoteCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.remoteCache.get(oldestKey);
      this.remoteCache.delete(oldestKey);
      this.remoteCacheLastAccess.delete(oldestKey);
      if (oldest) {
        this.remoteCacheBytes = Math.max(0, this.remoteCacheBytes - oldest.bytes.byteLength);
      }
    }
    this.scheduleIdleTrim();
  }

  recordRecentRemote(clip: SoundboardRecentRemoteClip): void {
    this.recentRemote.delete(clip.hash);
    this.recentRemote.set(clip.hash, clip);
    while (this.recentRemote.size > SOUNDBOARD_RECENT_MAX_ITEMS) {
      const oldest = this.recentRemote.keys().next().value;
      if (!oldest) break;
      this.recentRemote.delete(oldest);
    }
  }

  listRecentRemote(): SoundboardRecentRemoteClip[] {
    return Array.from(this.recentRemote.values()).sort((a, b) => b.playedAt - a.playedAt);
  }

  hasPeerReceivedHash(peerId: string, hash: string): boolean {
    return Boolean(this.peerKnownHashes.get(peerId)?.has(hash));
  }

  markPeerReceivedHash(peerId: string, hash: string): void {
    let set = this.peerKnownHashes.get(peerId);
    if (!set) {
      set = new Set<string>();
      this.peerKnownHashes.set(peerId, set);
    }
    if (set.size > 128) {
      const first = set.values().next().value;
      if (first) set.delete(first);
    }
    set.add(hash);
  }

  unmarkPeerReceivedHash(peerId: string, hash: string): void {
    this.peerKnownHashes.get(peerId)?.delete(hash);
  }

  markPeerDisconnected(peerId: string): void {
    this.peerKnownHashes.delete(peerId);
    this.rateBuckets.delete(peerId);
    const prefix = `${peerId}:`;
    for (const key of Array.from(this.pendingChunks.keys())) {
      if (key.startsWith(prefix)) this.pendingChunks.delete(key);
    }
    for (const key of this.verifyingChunks.keys()) {
      if (key.startsWith(prefix)) this.verifyingChunks.delete(key);
    }
    this.cancelPendingPlays(peerId);
  }

  private cancelPendingPlays(peerId: string, channel?: string, playId?: string): void {
    const matches = (wait: PendingPlayWait): boolean =>
      wait.fromPeerId === peerId &&
      (!channel || wait.packet.voiceChannel === channel) &&
      (!playId || wait.packet.playId === playId);
    for (const wait of this.resolvingPlays) {
      if (matches(wait)) this.resolvingPlays.delete(wait);
    }
    for (const [key, wait] of this.pendingPlays) {
      if (matches(wait)) this.pendingPlays.delete(key);
    }
  }

  resetSession(): void {
    if (this.idleTrimTimer !== null) {
      clearTimeout(this.idleTrimTimer);
      this.idleTrimTimer = null;
    }
    this.remoteCache.clear();
    this.remoteCacheLastAccess.clear();
    this.remoteCacheBytes = 0;
    this.resolvingPlays.clear();
    this.peerKnownHashes.clear();
    this.pendingChunks.clear();
    this.verifyingChunks.clear();
    this.pendingPlays.clear();
    this.rateBuckets.clear();
    this.recentRemote.clear();
  }

  buildAudioChunks(hash: string, mime: string, bytes: Uint8Array): SoundboardChunkWireMessage[] {
    if (bytes.byteLength <= 0 || bytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) return [];
    const total = Math.ceil(bytes.byteLength / SOUNDBOARD_CHUNK_BYTES);
    if (total <= 0 || total > SOUNDBOARD_MAX_CHUNKS) return [];
    const chunks: SoundboardChunkWireMessage[] = [];
    for (let idx = 0; idx < total; idx += 1) {
      const slice = bytes.subarray(
        idx * SOUNDBOARD_CHUNK_BYTES,
        Math.min(bytes.byteLength, (idx + 1) * SOUNDBOARD_CHUNK_BYTES)
      );
      chunks.push({
        type: 'soundboard-chunk',
        hash,
        mime,
        sizeBytes: bytes.byteLength,
        index: idx,
        total,
        data: soundBytesToBase64(slice),
      });
    }
    return chunks;
  }

  prepareOutgoingForPeers(
    peerIds: readonly string[],
    clip: Pick<
      SoundboardClipMeta,
      'hash' | 'name' | 'emoji' | 'mime' | 'durationMs' | 'trimStartSec' | 'trimEndSec' | 'volume'
    >,
    bytes: Uint8Array,
    playId: string,
    voiceChannel: string,
    scope: SoundboardPlayScope = 'personal',
    opts?: { skipAudioUpload?: boolean; deferHashMark?: boolean }
  ): Map<string, SoundboardWireMessage[]> {
    const out = new Map<string, SoundboardWireMessage[]>();
    if (peerIds.length === 0 || bytes.byteLength === 0 || bytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) {
      return out;
    }

    const playMsg: SoundboardPlayWireMessage = {
      type: 'soundboard-play',
      playId,
      hash: clip.hash,
      name: sanitizeSoundName(clip.name),
      emoji: sanitizeSoundEmoji(clip.emoji),
      mime: clip.mime,
      sizeBytes: bytes.byteLength,
      durationMs: Math.max(100, Math.round(clip.durationMs)),
      trimStartSec: clip.trimStartSec,
      trimEndSec: clip.trimEndSec,
      volume: clampSoundVolume(clip.volume),
      voiceChannel,
      scope,
      ts: Date.now(),
    };

    const skipUpload = Boolean(opts?.skipAudioUpload);
    const deferHashMark = Boolean(opts?.deferHashMark);
    let cachedChunks: SoundboardChunkWireMessage[] | null = null;
    for (const peerId of peerIds) {
      const msgs: SoundboardWireMessage[] = [];
      if (!skipUpload && !this.hasPeerReceivedHash(peerId, clip.hash)) {
        if (!cachedChunks) {
          cachedChunks = this.buildAudioChunks(clip.hash, clip.mime, bytes);
        }
        if (cachedChunks.length === 0) continue;
        msgs.push(...cachedChunks);
        if (!deferHashMark) {
          this.markPeerReceivedHash(peerId, clip.hash);
        }
      }
      msgs.push(playMsg);
      out.set(peerId, msgs);
    }
    return out;
  }

  private pruneExpired(now: number): void {
    for (const [k, acc] of this.pendingChunks) {
      if (now - acc.createdAt > SOUNDBOARD_PENDING_TTL_MS) {
        this.pendingChunks.delete(k);
      }
    }
    for (const [k, wait] of this.pendingPlays) {
      if (now - wait.receivedAt > SOUNDBOARD_PLAY_WAIT_TTL_MS) {
        this.pendingPlays.delete(k);
      }
    }
  }

  private checkTrigger(peerId: string, playId: string, now: number): string | null {
    const bucket = this.rateBuckets.get(peerId) ?? new Map<string, number>();
    // Playback handles are keyed by peer and play ID. A duplicate would
    // replace the handle and leave the first sound playing without a stop.
    let recent = 0;
    for (const [id, timestamp] of bucket) {
      const age = now - timestamp;
      if (age >= SOUNDBOARD_PLAY_WAIT_TTL_MS + SOUNDBOARD_MAX_PLAY_SEC * 1000) bucket.delete(id);
      if (age < SOUNDBOARD_RATE_WINDOW_MS) recent++;
    }
    if (bucket.has(playId)) return 'duplicate-play';
    if (recent >= SOUNDBOARD_MAX_TRIGGERS_PER_WINDOW) return 'rate-limited';
    bucket.set(playId, now);
    this.rateBuckets.set(peerId, bucket);
    return null;
  }

  private flushPendingPlay(
    key: string,
    audio: SoundboardCachedAudio,
    opts: IncomingSoundOptions,
    reason: string
  ): SoundboardIncomingAction {
    const waiting = this.pendingPlays.get(key);
    if (!waiting) return { kind: 'ignored', reason };
    this.pendingPlays.delete(key);
    const { fromPeerId, packet, receivedAt } = waiting;
    if ((opts.now ?? Date.now()) - receivedAt > SOUNDBOARD_PLAY_WAIT_TTL_MS) {
      return { kind: 'ignored', reason: 'expired' };
    }
    if (opts.localVoiceChannel !== packet.voiceChannel) {
      return { kind: 'ignored', reason: 'wrong-channel' };
    }
    if (opts.canPeerPlay && !opts.canPeerPlay(fromPeerId, packet)) {
      return { kind: 'ignored', reason: 'owner-soundboard-locked' };
    }
    return { kind: 'play', fromPeerId, packet, audio };
  }

  async handleIncomingMessage(
    fromPeerId: string,
    raw: Record<string, unknown>,
    opts: IncomingSoundOptions
  ): Promise<SoundboardIncomingAction> {
    const now = opts.now ?? Date.now();
    this.pruneExpired(now);

    if (raw.type === 'soundboard-stop') {
      const voiceChannel = typeof raw.voiceChannel === 'string' ? raw.voiceChannel : '';
      if (!voiceChannel || voiceChannel !== opts.localVoiceChannel) {
        return { kind: 'ignored', reason: 'wrong-channel' };
      }
      const playId = raw.playId !== undefined ? sanitizePlayId(raw.playId) ?? undefined : undefined;
      if (raw.playId !== undefined && !playId) return { kind: 'ignored', reason: 'invalid-stop' };
      this.cancelPendingPlays(fromPeerId, voiceChannel, playId);
      return { kind: 'stop', fromPeerId, voiceChannel, playId };
    }

    if (raw.type === 'soundboard-req') {
      const hash = sanitizeSoundHash(raw.hash);
      const playId = sanitizePlayId(raw.playId);
      if (!hash || !playId) return { kind: 'ignored', reason: 'invalid-req' };
      return { kind: 'serve-audio', toPeerId: fromPeerId, hash, playId };
    }

    if (raw.type === 'soundboard-chunk') {
      const hash = sanitizeSoundHash(raw.hash);
      const mime = sanitizeSoundMime(typeof raw.mime === 'string' ? raw.mime : '');
      const sizeBytes = Number(raw.sizeBytes);
      const index = Number(raw.index);
      const total = Number(raw.total);
      const data = typeof raw.data === 'string' ? raw.data : '';
      if (
        !hash ||
        !mime ||
        !Number.isInteger(sizeBytes) ||
        sizeBytes <= 0 ||
        sizeBytes > SOUNDBOARD_MAX_WIRE_BYTES ||
        !Number.isInteger(total) ||
        total <= 0 ||
        total > SOUNDBOARD_MAX_CHUNKS ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= total ||
        data.length === 0 ||
        data.length > Math.ceil((SOUNDBOARD_CHUNK_BYTES * 4) / 3) + 16
      ) {
        return { kind: 'ignored', reason: 'invalid-chunk' };
      }

      // Another peer may have completed the same clip while this peer's
      // playback was waiting. Reuse verified audio, not the redundant chunk.
      const key = `${fromPeerId}:${hash}`;
      const existing = this.getCachedAudio(hash);
      if (existing) {
        this.pendingChunks.delete(key);
        return this.flushPendingPlay(key, existing, opts, 'already-cached');
      }

      const decoded = soundBase64ToBytes(data);
      if (!decoded || decoded.byteLength === 0 || decoded.byteLength > SOUNDBOARD_CHUNK_BYTES) {
        return { kind: 'ignored', reason: 'bad-base64' };
      }

      if (this.verifyingChunks.has(key)) {
        return { kind: 'ignored', reason: 'verifying' };
      }
      let acc = this.pendingChunks.get(key);
      if (!acc) {
        if (this.pendingChunks.size >= 16) {
          const oldest = this.pendingChunks.keys().next().value;
          if (oldest) this.pendingChunks.delete(oldest);
        }
        acc = {
          fromPeerId,
          hash,
          mime,
          sizeBytes,
          total,
          received: 0,
          parts: new Array<Uint8Array | undefined>(total),
          createdAt: now,
          lastChunkAt: now,
        };
        this.pendingChunks.set(key, acc);
      } else if (acc.total !== total || acc.sizeBytes !== sizeBytes || acc.mime !== mime) {
        this.pendingChunks.delete(key);
        return { kind: 'ignored', reason: 'chunk-mismatch' };
      }
      acc.lastChunkAt = now;

      if (acc.parts[index] === undefined) {
        acc.parts[index] = decoded;
        acc.received += 1;
      }

      if (acc.received < acc.total) {
        return { kind: 'ignored', reason: 'assembling' };
      }

      this.pendingChunks.delete(key);
      let totalBytes = 0;
      for (const p of acc.parts) {
        if (!p) return { kind: 'ignored', reason: 'incomplete' };
        totalBytes += p.byteLength;
      }
      if (totalBytes !== acc.sizeBytes || totalBytes > SOUNDBOARD_MAX_WIRE_BYTES) {
        return { kind: 'ignored', reason: 'size-mismatch' };
      }

      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const p of acc.parts) {
        merged.set(p!, offset);
        offset += p!.byteLength;
      }
      // Release individual chunk buffers before async SHA-256 verification so GC can reclaim them immediately
      acc.parts.length = 0;

      // Verify cryptographic content hash to prevent P2P cache poisoning
      this.verifyingChunks.set(key, acc);
      let actualHash: string;
      try {
        actualHash = await computeSoundHash(merged);
        if (this.verifyingChunks.get(key) !== acc) return { kind: 'ignored', reason: 'cancelled' };
      } finally {
        if (this.verifyingChunks.get(key) === acc) this.verifyingChunks.delete(key);
      }
      if (actualHash !== hash) {
        return { kind: 'ignored', reason: 'hash-mismatch' };
      }

      const cached: SoundboardCachedAudio = {
        hash,
        mime: acc.mime,
        sizeBytes: merged.byteLength,
        bytes: merged,
      };
      this.putCachedAudio(cached);
      opts.onAudioCached?.(cached);

      return this.flushPendingPlay(key, cached, opts, 'cached');
    }

    if (raw.type === 'soundboard-play') {
      const voiceChannel = typeof raw.voiceChannel === 'string' ? raw.voiceChannel : '';
      if (!opts.localVoiceChannel || voiceChannel !== opts.localVoiceChannel) {
        return { kind: 'ignored', reason: 'wrong-channel' };
      }
      const playId = sanitizePlayId(raw.playId);
      const hash = sanitizeSoundHash(raw.hash);
      const mime = sanitizeSoundMime(typeof raw.mime === 'string' ? raw.mime : '');
      const sizeBytes = Number(raw.sizeBytes);
      const durationMs = Number(raw.durationMs);
      if (
        !playId ||
        !hash ||
        !mime ||
        !Number.isInteger(sizeBytes) ||
        sizeBytes <= 0 ||
        sizeBytes > SOUNDBOARD_MAX_WIRE_BYTES
      ) {
        return { kind: 'ignored', reason: 'invalid-play' };
      }

      const safeDurSec =
        Number.isFinite(durationMs) && durationMs > 0
          ? Math.min(3600, durationMs / 1000)
          : SOUNDBOARD_MAX_PLAY_SEC;
      const trim = clampTrimRange(safeDurSec, Number(raw.trimStartSec), Number(raw.trimEndSec));
      const scope: SoundboardPlayScope =
        raw.scope === 'room' ? 'room' : raw.scope === 'builtin' ? 'builtin' : 'personal';

      const packet: SoundboardPlayWireMessage = {
        type: 'soundboard-play',
        playId,
        hash,
        name: sanitizeSoundName(raw.name),
        emoji: sanitizeSoundEmoji(raw.emoji),
        mime,
        sizeBytes,
        durationMs: Math.round(safeDurSec * 1000),
        trimStartSec: trim.trimStartSec,
        trimEndSec: trim.trimEndSec,
        volume: clampSoundVolume(raw.volume),
        voiceChannel,
        scope,
        ts: typeof raw.ts === 'number' && Number.isFinite(raw.ts) ? raw.ts : now,
      };

      if (opts.canPeerPlay && !opts.canPeerPlay(fromPeerId, packet)) {
        return { kind: 'ignored', reason: 'owner-soundboard-locked' };
      }

      const rejected = this.checkTrigger(fromPeerId, playId, now);
      if (rejected) return { kind: 'ignored', reason: rejected };

      let cached = this.getCachedAudio(hash);
      if (!cached && opts.resolveLocalAudio) {
        const lookup = { fromPeerId, packet, receivedAt: now };
        this.resolvingPlays.add(lookup);
        try {
          cached = await opts.resolveLocalAudio(hash);
          if (cached && (cached.hash !== hash || cached.sizeBytes !== sizeBytes || cached.bytes.byteLength !== sizeBytes)) {
            cached = null;
          }
        } catch {
          // A failed local lookup is a cache miss. Request the clip from the sender.
          cached = null;
        }
        if (!this.resolvingPlays.delete(lookup)) return { kind: 'ignored', reason: 'cancelled' };
        if ((opts.now ?? Date.now()) - now > SOUNDBOARD_PLAY_WAIT_TTL_MS) {
          return { kind: 'ignored', reason: 'expired' };
        }
        if (opts.canPeerPlay && !opts.canPeerPlay(fromPeerId, packet)) {
          return { kind: 'ignored', reason: 'owner-soundboard-locked' };
        }
        // The last chunk may have been verified while the local lookup was pending.
        cached ??= this.getCachedAudio(hash);
      }
      if (cached) {
        this.putCachedAudio(cached);
        return { kind: 'play', fromPeerId, packet, audio: cached };
      }

      // Queue play while requesting or awaiting chunks; evict stale truncated assemblies (>1.5s idle)
      const key = `${fromPeerId}:${hash}`;
      const existingAcc = this.pendingChunks.get(key);
      if (existingAcc && now - existingAcc.lastChunkAt > 1500) {
        this.pendingChunks.delete(key);
      }
      this.pendingPlays.set(key, { fromPeerId, packet, receivedAt: now });
      if (!this.pendingChunks.has(key) && !this.verifyingChunks.has(key)) {
        return { kind: 'request-audio', toPeerId: fromPeerId, hash, playId };
      }
      return { kind: 'ignored', reason: 'awaiting-chunks' };
    }

    return { kind: 'ignored', reason: 'unknown-type' };
  }
}
