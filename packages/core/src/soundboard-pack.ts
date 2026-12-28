// Embedded Built-in Brazilian Memes Soundboard Pack Store (TypeScript strict, platform-agnostic)
// - Loads compact manifest (/soundboard/memes-index.json, 2,000 clips) lazily on first use
// - Reads individual standalone Ogg Opus slices (~11 KiB avg) via HTTP 206 Range on Web/CDN
//   OR slices from LRU-cached ~1.4 MiB packs on Tauri Desktop embedded assets (100% offline!)
// - Strict RAM ceilings: max 64 clips (~750 KiB) + max 4 full packs (~6 MiB)

export const BUILTIN_SOUNDBOARD_BASE_URL = '/soundboard';
const MAX_CACHED_BUILTIN_CLIPS = 48;
const MAX_CACHED_BUILTIN_PACKS = 2;
const MAX_CACHED_BUILTIN_PACK_BYTES = 3 * 1024 * 1024;
const PACK_IDLE_TTL_MS = 45_000;

const DIACRITICS_RE = /[\u0300-\u036f]/g;
const LATIN1_SEARCH_FOLD: readonly string[] = (() => {
  const table = new Array<string>(256);
  for (let c = 0; c < 256; c += 1) {
    const ch = String.fromCharCode(c);
    try {
      table[c] = ch.normalize('NFD').replace(DIACRITICS_RE, '').toLowerCase();
    } catch {
      table[c] = ch.toLowerCase();
    }
  }
  return table;
})();

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160;
}

function isValidHexHash(hash: string): boolean {
  const len = hash.length;
  if (len < 16 || len > 64) return false;
  for (let i = 0; i < len; i += 1) {
    const c = hash.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

export const MYINSTANTS_DEFAULT_PALETTE: readonly string[] = [
  '#ef233c',
  '#2563eb',
  '#16a34a',
  '#eab308',
  '#ec4899',
  '#f97316',
  '#8b5cf6',
  '#06b6d4',
  '#65a30d',
  '#f43f5e',
  '#3b82f6',
  '#d946ef',
  '#14b8a6',
  '#f59e0b',
  '#6366f1',
  '#dc2626',
];

export type BuiltinSoundManifestTuple = [
  name: string,
  hash: string,
  packIndex: number,
  offset: number,
  length: number,
  durationMs: number,
  colorIndex: number,
];

export interface BuiltinSoundPackManifest {
  version: number;
  mime: string;
  packCount: number;
  totalClips: number;
  totalBytes: number;
  palette: string[];
  items: BuiltinSoundManifestTuple[];
}

export interface BuiltinSoundItem {
  readonly id: string;
  readonly index: number;
  readonly name: string;
  readonly searchText: string;
  readonly hash: string;
  readonly mime: string;
  readonly packIndex: number;
  readonly offset: number;
  readonly length: number;
  readonly durationMs: number;
  readonly color: string;
}

export function normalizeSoundSearchText(raw: string): string {
  if (!raw) return '';
  const len = raw.length;
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < len; i += 1) {
    const c = raw.charCodeAt(i);
    if (c >= 256) {
      // Fallback to full Unicode NFD for non-Latin-1 strings
      try {
        return raw
          .normalize('NFD')
          .replace(DIACRITICS_RE, '')
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .trim();
      } catch {
        return raw.toLowerCase().replace(/\s+/g, ' ').trim();
      }
    }
    if (isAsciiWhitespace(c)) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      const folded = LATIN1_SEARCH_FOLD[c]!;
      if (folded.length > 0) {
        out += folded;
        prevSpace = false;
      }
    }
  }
  if (prevSpace && out.length > 0) {
    return out.slice(0, -1);
  }
  return out;
}

export function parseBuiltinSoundPackManifest(raw: unknown): BuiltinSoundItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as Partial<BuiltinSoundPackManifest>;
  if (!Array.isArray(obj.items) || obj.items.length === 0) return [];
  const mime = typeof obj.mime === 'string' && obj.mime.startsWith('audio/') ? obj.mime : 'audio/ogg';
  const palette =
    Array.isArray(obj.palette) && obj.palette.length > 0
      ? obj.palette.filter((c): c is string => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c))
      : [...MYINSTANTS_DEFAULT_PALETTE];
  const safePalette = palette.length > 0 ? palette : [...MYINSTANTS_DEFAULT_PALETTE];

  const items: BuiltinSoundItem[] = [];
  for (let i = 0; i < obj.items.length; i += 1) {
    const tuple = obj.items[i];
    if (!Array.isArray(tuple) || tuple.length < 7) continue;
    const [rawName, rawHash, packIndex, offset, length, durationMs, colorIdx] = tuple;
    if (typeof rawName !== 'string' || typeof rawHash !== 'string') continue;
    const hash = rawHash.trim().toLowerCase();
    if (!isValidHexHash(hash)) continue;
    if (
      !Number.isInteger(packIndex) ||
      packIndex < 0 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(length) ||
      length <= 0
    ) {
      continue;
    }
    const name = rawName.trim() || `Meme #${i + 1}`;
    const safeDur =
      typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
        ? Math.max(100, Math.min(30_000, Math.round(durationMs)))
        : 2000;
    const safeColorIdx =
      Number.isInteger(colorIdx) && colorIdx >= 0 ? colorIdx % safePalette.length : i % safePalette.length;
    items.push({
      id: `meme_${String(i + 1).padStart(4, '0')}`,
      index: i,
      name,
      searchText: normalizeSoundSearchText(name),
      hash,
      mime,
      packIndex,
      offset,
      length,
      durationMs: safeDur,
      color: safePalette[safeColorIdx] ?? '#ef233c',
    });
  }
  return items;
}

export class BuiltinSoundPackStore {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch | null;
  private readonly hasCustomFetcher: boolean;
  private items: BuiltinSoundItem[] = [];
  private byId = new Map<string, BuiltinSoundItem>();
  private byHash = new Map<string, BuiltinSoundItem>();
  private loaded = false;
  private loadPromise: Promise<readonly BuiltinSoundItem[]> | null = null;

  private clipCache = new Map<string, Uint8Array>();
  private packCache = new Map<number, { bytes: Uint8Array; touchedAt: number }>();
  private packCacheBytes = 0;
  private packIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private serverSupportsRange: boolean | null = null;
  private inFlightClips = new Map<string, Promise<Uint8Array | null>>();
  private inFlightPacks = new Map<number, Promise<Uint8Array | null>>();

  constructor(opts?: { baseUrl?: string; fetcher?: typeof fetch }) {
    this.baseUrl = (opts?.baseUrl ?? BUILTIN_SOUNDBOARD_BASE_URL).replace(/\/+$/, '');
    this.hasCustomFetcher = typeof opts?.fetcher === 'function';
    this.fetcher =
      opts?.fetcher ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  }

  private isOfflineBrowserWeb(): boolean {
    if (this.hasCustomFetcher) return false;
    if (typeof navigator === 'undefined' || navigator.onLine !== false) return false;
    if (typeof window === 'undefined') return false;
    const loc = window.location;
    if (
      loc &&
      (loc.protocol === 'tauri:' ||
        loc.hostname === 'tauri.localhost' ||
        loc.hostname === 'asset.localhost')
    ) {
      return false;
    }
    return true;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  getItems(): readonly BuiltinSoundItem[] {
    return this.items;
  }

  getById(id: string): BuiltinSoundItem | null {
    return this.byId.get(id) ?? null;
  }

  getByHash(hash: string): BuiltinSoundItem | null {
    if (!hash) return null;
    return this.byHash.get(hash.trim().toLowerCase()) ?? null;
  }

  hasHash(hash: string): boolean {
    return this.getByHash(hash) !== null;
  }

  private setItems(parsed: BuiltinSoundItem[]): void {
    this.items = parsed;
    this.byId.clear();
    this.byHash.clear();
    for (const item of parsed) {
      this.byId.set(item.id, item);
      if (!this.byHash.has(item.hash)) {
        this.byHash.set(item.hash, item);
      }
    }
    this.loaded = true;
  }

  async loadIndex(): Promise<readonly BuiltinSoundItem[]> {
    if (this.loaded) return this.items;
    if (this.loadPromise) return this.loadPromise;
    if (!this.fetcher) {
      this.loaded = true;
      return this.items;
    }
    if (this.isOfflineBrowserWeb()) {
      return this.items;
    }

    this.loadPromise = (async () => {
      try {
        const res = await this.fetcher!(`${this.baseUrl}/memes-index.json`, {
          cache: 'force-cache',
        });
        if (!res.ok) return this.items;
        const json: unknown = await res.json();
        const parsed = parseBuiltinSoundPackManifest(json);
        if (parsed.length > 0) {
          this.setItems(parsed);
        }
        return this.items;
      } catch {
        return this.items;
      } finally {
        this.loadPromise = null;
      }
    })();

    return this.loadPromise;
  }

  private lastClipTouchAt = 0;

  private touchClipCache(hash: string, bytes: Uint8Array): void {
    this.lastClipTouchAt = Date.now();
    this.clipCache.delete(hash);
    this.clipCache.set(hash, bytes);
    while (this.clipCache.size > MAX_CACHED_BUILTIN_CLIPS) {
      const oldest = this.clipCache.keys().next().value;
      if (!oldest) break;
      this.clipCache.delete(oldest);
    }
    this.schedulePackIdleTrim();
  }

  private schedulePackIdleTrim(): void {
    if (this.packIdleTimer !== null) {
      clearTimeout(this.packIdleTimer);
      this.packIdleTimer = null;
    }
    if (this.packCache.size === 0 && this.clipCache.size === 0) return;
    const timer = setTimeout(() => {
      this.packIdleTimer = null;
      this.trimIdleCaches(false);
    }, PACK_IDLE_TTL_MS);
    const timerObj = timer as unknown as { unref?: () => void };
    if (typeof timerObj.unref === 'function') {
      timerObj.unref();
    }
    this.packIdleTimer = timer;
  }

  /**
   * Evicts idle full-pack ArrayBuffers and idle decoded clips (or all cached packs & clips
   * when `force = true`) while preserving the manifest index (`hasHash` / `getByHash` / `getById`) 100% intact.
   */
  trimIdleCaches(force = false): void {
    const now = Date.now();
    for (const [packIdx, entry] of Array.from(this.packCache.entries())) {
      if (force || now - entry.touchedAt >= PACK_IDLE_TTL_MS) {
        this.packCache.delete(packIdx);
        this.packCacheBytes = Math.max(0, this.packCacheBytes - entry.bytes.byteLength);
      }
    }
    if (force || (this.clipCache.size > 0 && now - this.lastClipTouchAt >= PACK_IDLE_TTL_MS)) {
      this.clipCache.clear();
    }
    if (this.packCache.size === 0 && this.clipCache.size === 0 && this.packIdleTimer !== null) {
      clearTimeout(this.packIdleTimer);
      this.packIdleTimer = null;
    } else if (this.packCache.size > 0 || this.clipCache.size > 0) {
      this.schedulePackIdleTrim();
    }
  }

  private touchPackCache(packIndex: number, bytes: Uint8Array): void {
    const prev = this.packCache.get(packIndex);
    if (prev) {
      this.packCacheBytes = Math.max(0, this.packCacheBytes - prev.bytes.byteLength);
      this.packCache.delete(packIndex);
    }
    this.packCache.set(packIndex, { bytes, touchedAt: Date.now() });
    this.packCacheBytes += bytes.byteLength;
    while (
      this.packCache.size > MAX_CACHED_BUILTIN_PACKS ||
      (this.packCacheBytes > MAX_CACHED_BUILTIN_PACK_BYTES && this.packCache.size > 1)
    ) {
      const oldest = this.packCache.keys().next().value;
      if (oldest === undefined) break;
      const oldEntry = this.packCache.get(oldest);
      this.packCache.delete(oldest);
      if (oldEntry) {
        this.packCacheBytes = Math.max(0, this.packCacheBytes - oldEntry.bytes.byteLength);
      }
    }
    this.schedulePackIdleTrim();
  }

  private packUrl(packIndex: number): string {
    return `${this.baseUrl}/memes-pack-${String(packIndex).padStart(2, '0')}.bin`;
  }

  async loadAudioBytes(item: BuiltinSoundItem): Promise<Uint8Array | null> {
    const clipHit = this.clipCache.get(item.hash);
    if (clipHit) {
      this.touchClipCache(item.hash, clipHit);
      return clipHit;
    }

    const packEntry = this.packCache.get(item.packIndex);
    if (packEntry && item.offset + item.length <= packEntry.bytes.byteLength) {
      this.touchPackCache(item.packIndex, packEntry.bytes);
      const slice = packEntry.bytes.slice(item.offset, item.offset + item.length);
      this.touchClipCache(item.hash, slice);
      return slice;
    }

    const pendingClip = this.inFlightClips.get(item.hash);
    if (pendingClip) return pendingClip;

    const pendingPack = this.inFlightPacks.get(item.packIndex);
    if (pendingPack) {
      const fullPack = await pendingPack;
      if (fullPack && item.offset + item.length <= fullPack.byteLength) {
        const slice = fullPack.slice(item.offset, item.offset + item.length);
        this.touchClipCache(item.hash, slice);
        return slice;
      }
    }

    if (!this.fetcher || this.isOfflineBrowserWeb()) return null;

    const isOggHeader = (b: Uint8Array, off = 0): boolean =>
      b.byteLength >= off + 4 &&
      b[off] === 0x4f &&
      b[off + 1] === 0x67 &&
      b[off + 2] === 0x67 &&
      b[off + 3] === 0x53;

    // When the host returned 200 OK (e.g. Tauri asset protocol), deduplicate concurrent full-pack fetches!
    if (this.serverSupportsRange === false) {
      const packTask = (async (): Promise<Uint8Array | null> => {
        try {
          const res = await this.fetcher!(this.packUrl(item.packIndex));
          if (!res.ok) return null;
          const buf = new Uint8Array(await res.arrayBuffer());
          if (res.status === 200 && buf.byteLength >= 4 && isOggHeader(buf, 0)) {
            this.touchPackCache(item.packIndex, buf);
            return buf;
          }
          return null;
        } catch {
          return null;
        }
      })();
      this.inFlightPacks.set(item.packIndex, packTask);
      try {
        const fullPack = await packTask;
        if (
          fullPack &&
          item.offset + item.length <= fullPack.byteLength &&
          isOggHeader(fullPack, item.offset)
        ) {
          const slice = fullPack.slice(item.offset, item.offset + item.length);
          this.touchClipCache(item.hash, slice);
          return slice;
        }
        return null;
      } finally {
        if (this.inFlightPacks.get(item.packIndex) === packTask) {
          this.inFlightPacks.delete(item.packIndex);
        }
      }
    }

    const rangeEnd = item.offset + item.length - 1;
    const task = (async (): Promise<Uint8Array | null> => {
      try {
        const res = await this.fetcher!(this.packUrl(item.packIndex), {
          headers: { Range: `bytes=${item.offset}-${rangeEnd}` },
        });
        if (!res.ok) return null;
        const buf = new Uint8Array(await res.arrayBuffer());

        // Fast-path 1: Cloudflare Pages CDN / Range-capable server returned exact 206 slice!
        if (res.status === 206 && buf.byteLength === item.length && isOggHeader(buf, 0)) {
          this.serverSupportsRange = true;
          this.touchClipCache(item.hash, buf);
          return buf;
        }

        // Fast-path 2: Tauri embedded asset protocol or non-Range CDN (200 OK full pack) -> LRU cache pack & slice!
        if (
          res.status === 200 &&
          item.offset + item.length <= buf.byteLength &&
          isOggHeader(buf, item.offset)
        ) {
          this.serverSupportsRange = false;
          this.touchPackCache(item.packIndex, buf);
          const slice = buf.slice(item.offset, item.offset + item.length);
          this.touchClipCache(item.hash, slice);
          return slice;
        }
        return null;
      } catch {
        return null;
      }
    })();

    this.inFlightClips.set(item.hash, task);
    try {
      return await task;
    } finally {
      if (this.inFlightClips.get(item.hash) === task) {
        this.inFlightClips.delete(item.hash);
      }
    }
  }

  clearCaches(): void {
    if (this.packIdleTimer !== null) {
      clearTimeout(this.packIdleTimer);
      this.packIdleTimer = null;
    }
    this.clipCache.clear();
    this.packCache.clear();
    this.packCacheBytes = 0;
    this.inFlightClips.clear();
    this.inFlightPacks.clear();
  }
}
