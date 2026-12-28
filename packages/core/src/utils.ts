// Lightweight utility helpers — zero runtime dependencies (TypeScript strict)

export const MAX_NAME_LEN = 16;
export const MAX_FILE_SIZE = 4 * 1024 * 1024 * 1024; // 4 GiB

export const AVATAR_COLORS: readonly string[] = [
  '#5865f2', // Blurple
  '#23a55a', // Emerald
  '#eb459e', // Fuchsia
  '#f0b232', // Amber
  '#00a8fc', // Sky
  '#ed4245', // Crimson
  '#9b59b6', // Violet
  '#1abc9c', // Teal
];

const ROOM_WORDS: readonly string[] = [
  'aurora', 'nebula', 'cosmos', 'pulso', 'prisma',
  'cometa', 'orbita', 'farol', 'brisa', 'vertex',
  'zenite', 'estela', 'saturno', 'vortex', 'trilha',
];

const DEFAULT_NAMES: readonly string[] = [
  'Explorador', 'Navegador', 'Piloto', 'Viajante', 'Astronauta', 'Dev',
];

const HEX_BYTE_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0')
);

export function randomBytesHex(len = 6): string {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += HEX_BYTE_TABLE[arr[i]!]!;
  }
  return out;
}

export function generatePeerId(): string {
  return `p_${randomBytesHex(6)}`;
}

export function generateFileId(): string {
  return `f_${Date.now().toString(36)}_${randomBytesHex(4)}`;
}

export function generateMsgId(): string {
  return `m_${Date.now().toString(36)}_${randomBytesHex(4)}`;
}

export function formatFileSize(bytes = 0): string {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 1 : 2)} MB`;
  }
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTransferSpeed(bytesPerSec = 0): string {
  const bps = Math.max(0, Number(bytesPerSec) || 0);
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  if (bps < 1024 * 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(bps / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

export function formatEta(seconds = 0): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${String(rem).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

export function getFileExtBadge(filename = ''): string {
  const clean = String(filename || '').trim();
  const dot = clean.lastIndexOf('.');
  if (dot > 0 && dot < clean.length - 1) {
    return clean.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'ARQ';
  }
  return 'ARQ';
}

export type ChatMediaKind = 'image' | 'video' | 'file';

const DANGEROUS_MEDIA_EXTS = new Set([
  'svg', 'svgz', 'html', 'htm', 'xhtml', 'xml', 'xsl', 'js', 'mjs', 'cjs',
]);

const SAFE_IMAGE_EXT_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  pjpeg: 'image/jpeg',
  pjp: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  dib: 'image/bmp',
  ico: 'image/x-icon',
  cur: 'image/x-icon',
  apng: 'image/apng',
  heic: 'image/heic',
  heif: 'image/heif',
  hif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  jp2: 'image/jp2',
  j2k: 'image/jp2',
  jpf: 'image/jpx',
  jpx: 'image/jpx',
  jxl: 'image/jxl',
  jxr: 'image/jxr',
  wdp: 'image/vnd.ms-photo',
  hdp: 'image/vnd.ms-photo',
  dds: 'image/vnd-ms.dds',
  tga: 'image/x-tga',
  psd: 'image/vnd.adobe.photoshop',
  dng: 'image/x-adobe-dng',
  cr2: 'image/x-canon-cr2',
  cr3: 'image/x-canon-cr3',
  nef: 'image/x-nikon-nef',
  arw: 'image/x-sony-arw',
  orf: 'image/x-olympus-orf',
  rw2: 'image/x-panasonic-rw2',
  raf: 'image/x-fuji-raf',
  pef: 'image/x-pentax-pef',
  srw: 'image/x-samsung-srw',
  raw: 'image/x-dcraw',
  xbm: 'image/x-xbitmap',
  wbmp: 'image/vnd.wap.wbmp',
  qoi: 'image/qoi',
  pcx: 'image/x-pcx',
  ppm: 'image/x-portable-pixmap',
  pgm: 'image/x-portable-graymap',
  pbm: 'image/x-portable-bitmap',
  pnm: 'image/x-portable-anymap',
};

const SAFE_VIDEO_EXT_MIMES: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mp4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  divx: 'video/x-msvideo',
  xvid: 'video/x-msvideo',
  ogv: 'video/ogg',
  ogm: 'video/ogg',
  '3gp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  '3gp2': 'video/3gpp2',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  mts: 'video/mp2t',
  m2t: 'video/mp2t',
  flv: 'video/x-flv',
  f4v: 'video/mp4',
  wmv: 'video/x-ms-wmv',
  asf: 'video/x-ms-asf',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  mpe: 'video/mpeg',
  m1v: 'video/mpeg',
  m2v: 'video/mpeg',
  vob: 'video/mpeg',
  rm: 'video/vnd.rn-realvideo',
  rmvb: 'video/vnd.rn-realvideo',
  mxf: 'video/mxf',
  wtv: 'video/x-ms-wtv',
  dvrms: 'video/x-ms-dvr',
  y4m: 'video/x-raw-yuv',
  bik: 'video/vnd.radgamettools.bink',
  ivf: 'video/x-ivf',
  h264: 'video/h264',
  h265: 'video/h265',
  hevc: 'video/hevc',
};

const NATIVE_DESKTOP_TRANSCODE_FIRST_VIDEO_EXTS = new Set([
  'avi', 'divx', 'xvid', 'wmv', 'asf', 'flv', 'ts', 'm2ts', 'mts', 'm2t',
  'mpeg', 'mpg', 'mpe', 'm1v', 'm2v', 'vob', 'rm', 'rmvb', 'mxf', 'wtv',
  'dvrms', 'y4m', 'bik', 'ivf', 'h264', 'h265', 'hevc',
]);

const NATIVE_DESKTOP_WIC_FIRST_IMAGE_EXTS = new Set([
  'heic', 'heif', 'hif', 'tif', 'tiff', 'jxr', 'wdp', 'hdp', 'dds',
  'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'raf', 'pef', 'srw',
  'raw', 'jp2', 'j2k', 'jpf', 'jpx', 'tga', 'psd', 'pcx', 'ppm', 'pgm',
  'pbm', 'pnm',
]);

function extractLowerFileExt(filename = ''): string {
  const clean = String(filename || '').trim();
  const dot = clean.lastIndexOf('.');
  if (dot > 0 && dot < clean.length - 1) {
    return clean.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  return '';
}

export function classifyChatMediaKind(filename = '', mime?: string | null): ChatMediaKind {
  const ext = extractLowerFileExt(filename);
  const baseMime = typeof mime === 'string' ? mime.split(';')[0]?.trim().toLowerCase() ?? '' : '';

  // Security: never render active scriptable documents (SVG/HTML/XML/JS) as inline chat media
  if (
    DANGEROUS_MEDIA_EXTS.has(ext) ||
    baseMime === 'image/svg+xml' ||
    baseMime === 'text/html' ||
    baseMime === 'application/xhtml+xml' ||
    baseMime === 'text/xml' ||
    baseMime === 'application/xml' ||
    baseMime === 'text/javascript' ||
    baseMime === 'application/javascript'
  ) {
    return 'file';
  }

  if (Object.prototype.hasOwnProperty.call(SAFE_VIDEO_EXT_MIMES, ext)) {
    return 'video';
  }
  if (Object.prototype.hasOwnProperty.call(SAFE_IMAGE_EXT_MIMES, ext)) {
    return 'image';
  }
  if (baseMime.startsWith('video/')) {
    return 'video';
  }
  if (baseMime.startsWith('image/')) {
    return 'image';
  }
  return 'file';
}

export function inferMediaMimeFromFilename(filename = '', mime?: string | null): string {
  const kind = classifyChatMediaKind(filename, mime);
  const baseMime = typeof mime === 'string' ? mime.split(';')[0]?.trim().toLowerCase() ?? '' : '';
  const ext = extractLowerFileExt(filename);

  if (kind === 'video') {
    if (baseMime.startsWith('video/')) return baseMime;
    return SAFE_VIDEO_EXT_MIMES[ext] ?? 'video/mp4';
  }
  if (kind === 'image') {
    if (baseMime.startsWith('image/') && baseMime !== 'image/svg+xml') return baseMime;
    return SAFE_IMAGE_EXT_MIMES[ext] ?? 'image/png';
  }
  return baseMime || 'application/octet-stream';
}

/**
 * Returns an ordered, deduplicated list of browser-compatible video MIME types to try when
 * creating playable Blob URLs (e.g. Chromium plays H.264 .mov as video/mp4 and VP9/H.264 .mkv as video/webm).
 */
export function getBrowserPlayableVideoMimeCandidates(
  filename = '',
  mime?: string | null
): string[] {
  const ext = extractLowerFileExt(filename);
  const inferred = inferMediaMimeFromFilename(filename, mime);
  const list: string[] = [];
  const pushUnique = (val: string): void => {
    if (!list.includes(val)) list.push(val);
  };

  if (
    ext === 'mov' ||
    ext === 'qt' ||
    ext === 'm4v' ||
    ext === 'mp4' ||
    ext === 'mp4v' ||
    ext === '3gp' ||
    ext === '3g2' ||
    ext === '3gp2' ||
    ext === 'f4v'
  ) {
    pushUnique('video/mp4');
    pushUnique('video/webm');
    pushUnique('');
  } else if (ext === 'mkv') {
    pushUnique('video/webm');
    pushUnique('video/mp4');
    pushUnique('');
  } else if (ext === 'webm') {
    pushUnique('video/webm');
    pushUnique('video/mp4');
    pushUnique('');
  } else if (ext === 'ogv' || ext === 'ogm') {
    pushUnique('video/ogg');
    pushUnique('video/webm');
    pushUnique('');
  } else {
    if (inferred.startsWith('video/')) pushUnique(inferred);
    pushUnique('video/mp4');
    pushUnique('video/webm');
    pushUnique('');
  }

  return list;
}

/**
 * Returns true when a video format is known to require native desktop transcoding
 * (Windows Media Foundation -> H.264/AAC MP4) instead of direct WebView2 playback.
 */
export function needsNativeDesktopTranscode(filename = '', mime?: string | null): boolean {
  const ext = extractLowerFileExt(filename);
  if (NATIVE_DESKTOP_TRANSCODE_FIRST_VIDEO_EXTS.has(ext)) return true;
  const baseMime = typeof mime === 'string' ? mime.split(';')[0]?.trim().toLowerCase() ?? '' : '';
  return (
    baseMime === 'video/x-msvideo' ||
    baseMime === 'video/x-ms-wmv' ||
    baseMime === 'video/x-ms-asf' ||
    baseMime === 'video/x-flv' ||
    baseMime === 'video/mp2t' ||
    baseMime === 'video/mpeg'
  );
}

/**
 * Returns true when an image format is not natively decoded by Chromium/WebView2 and
 * should be decoded through Windows Imaging Component (WIC -> PNG) on Desktop (.exe).
 */
export function needsNativeDesktopImageDecode(filename = '', mime?: string | null): boolean {
  const ext = extractLowerFileExt(filename);
  if (NATIVE_DESKTOP_WIC_FIRST_IMAGE_EXTS.has(ext)) return true;
  const baseMime = typeof mime === 'string' ? mime.split(';')[0]?.trim().toLowerCase() ?? '' : '';
  return (
    baseMime === 'image/heic' ||
    baseMime === 'image/heif' ||
    baseMime === 'image/tiff' ||
    baseMime === 'image/jxr' ||
    baseMime === 'image/vnd.ms-photo' ||
    baseMime === 'image/vnd-ms.dds'
  );
}

export function generateRoomCode(): string {
  const word = ROOM_WORDS[Math.floor(Math.random() * ROOM_WORDS.length)] ?? 'aurora';
  const num = Math.floor(100 + Math.random() * 900);
  return `${word}-${num}`;
}

export function generateDefaultName(): string {
  const word = DEFAULT_NAMES[Math.floor(Math.random() * DEFAULT_NAMES.length)] ?? 'Viajante';
  const num = Math.floor(10 + Math.random() * 90);
  return `${word}${num}`.slice(0, MAX_NAME_LEN);
}

export function sanitizeRoomCode(raw?: string | null): string {
  if (!raw) return 'principal';
  const clean = String(raw)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return clean || 'principal';
}

export function getInitials(name = '?'): string {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  const first = parts[0];
  if (!first) return '?';
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  const last = parts[parts.length - 1] ?? first;
  return `${first.charAt(0)}${last.charAt(0)}`.toUpperCase();
}

const HTML_ESCAPE_TEST_RE = /[&<>"']/;
const HTML_ESCAPE_GLOBAL_RE = /[&<>"']/g;
const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(str = ''): string {
  const s = typeof str === 'string' ? str : String(str);
  if (s.length === 0 || !HTML_ESCAPE_TEST_RE.test(s)) return s;
  return s.replace(HTML_ESCAPE_GLOBAL_RE, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

const FENCE_LANG_RE = /^\w+$/;
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const URL_RE = /(https?:\/\/[^\s<\u0000]+)/g;
const VALID_URL_PREFIX_RE = /^https?:\/\/.+/;
const BOLD_RE = /\*\*([^*\n]+)\*\*/g;
const ITALIC_RE = /\*([^*\n]+)\*/g;
const STRIKE_RE = /~~([^~\n]+)~~/g;
const NEWLINE_RE = /\n/g;
const RESTORE_PLACEHOLDER_RE = /\u0000(LK|IC|CB)(\d+)\u0000/g;

const FORMAT_CACHE_MAX_ENTRIES = 256;
const FORMAT_CACHE_MAX_KEY_LEN = 1024;
const formatMessageCache = new Map<string, string>();

function extractFencedCodeBlocksLinear(
  input: string,
  codeBlocks: string[]
): string {
  let cursor = 0;
  let openIdx = input.indexOf('```', cursor);
  if (openIdx === -1) return input;

  let out = '';
  while (openIdx !== -1) {
    const closeIdx = input.indexOf('```', openIdx + 3);
    if (closeIdx === -1) break;

    out += input.slice(cursor, openIdx);
    let inner = input.slice(openIdx + 3, closeIdx);
    const nlIdx = inner.indexOf('\n');
    if (nlIdx > 0 && nlIdx <= 24 && FENCE_LANG_RE.test(inner.slice(0, nlIdx))) {
      inner = inner.slice(nlIdx + 1);
    }

    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="msg-codeblock"><code>${inner.trim()}</code></pre>`);
    out += `\u0000CB${idx}\u0000`;

    cursor = closeIdx + 3;
    openIdx = input.indexOf('```', cursor);
  }

  if (cursor === 0) return input;
  out += input.slice(cursor);
  return out;
}

// Safe markdown-lite formatter for chat messages (XSS-safe, O(n) ReDoS-free, bounded LRU cache)
export function formatMessageText(raw = ''): string {
  if (!raw) return '';
  const useCache = raw.length <= FORMAT_CACHE_MAX_KEY_LEN;
  if (useCache) {
    const cached = formatMessageCache.get(raw);
    if (cached !== undefined) {
      // Refresh LRU recency
      formatMessageCache.delete(raw);
      formatMessageCache.set(raw, cached);
      return cached;
    }
  }

  let text = escapeHtml(raw);
  // Security: strip literal NUL bytes before emitting internal \u0000 placeholders
  // so untrusted input can never forge placeholder tokens or break out of href attributes.
  if (text.indexOf('\u0000') !== -1) {
    text = text.replace(/\u0000/g, '');
  }

  let hasPlaceholders = false;
  let codeBlocks: string[] | null = null;
  let inlineCodes: string[] | null = null;
  let links: string[] | null = null;

  const hasBacktick = text.indexOf('`') !== -1;
  if (hasBacktick) {
    // Extract fenced code blocks first in linear O(n) time so inner formatting isn't altered
    if (text.indexOf('```') !== -1) {
      codeBlocks = [];
      text = extractFencedCodeBlocksLinear(text, codeBlocks);
      if (codeBlocks.length > 0) hasPlaceholders = true;
    }

    // Inline code
    if (text.indexOf('`') !== -1) {
      inlineCodes = [];
      text = text.replace(INLINE_CODE_RE, (_match, code: string) => {
        const idx = inlineCodes!.length;
        inlineCodes!.push(`<code class="msg-code">${code}</code>`);
        return `\u0000IC${idx}\u0000`;
      });
      if (inlineCodes.length > 0) hasPlaceholders = true;
    }
  }

  // Extract safe URLs (http / https only) BEFORE markdown formatting so '*' / '~' inside URLs
  // never corrupt href attributes, and trim trailing sentence punctuation outside the link.
  if (text.indexOf('http://') !== -1 || text.indexOf('https://') !== -1) {
    links = [];
    text = text.replace(URL_RE, (rawUrl: string) => {
      let end = rawUrl.length;
      // Truncate before HTML-escaped non-URL delimiters (&quot;, &#39;, &lt;, &gt;) while preserving &amp; in query strings
      const delimEntityIdx = rawUrl.search(/(?:&quot;|&#0?39;|&lt;|&gt;)/);
      if (delimEntityIdx !== -1 && delimEntityIdx < end) {
        end = delimEntityIdx;
      }
      while (end > 0) {
        const ch = rawUrl.charCodeAt(end - 1);
        // Preserve ';' when it terminates an escaped '&amp;' entity
        if (ch === 59 && end >= 5 && rawUrl.slice(end - 5, end) === '&amp;') {
          break;
        }
        // '.' (46), ',' (44), ';' (59), '!' (33), '?' (63)
        if (ch === 46 || ch === 44 || ch === 59 || ch === 33 || ch === 63) {
          end -= 1;
          continue;
        }
        // ')' (41) — keep balanced parentheses inside URLs (e.g. Wikipedia)
        if (ch === 41) {
          let opens = 0;
          let closes = 0;
          for (let i = 0; i < end; i += 1) {
            const c = rawUrl.charCodeAt(i);
            if (c === 40) opens += 1;
            else if (c === 41) closes += 1;
          }
          if (closes > opens) {
            end -= 1;
            continue;
          }
        }
        break;
      }
      const url = end === rawUrl.length ? rawUrl : rawUrl.slice(0, end);
      const trailing = end === rawUrl.length ? '' : rawUrl.slice(end);
      if (!url || !VALID_URL_PREFIX_RE.test(url)) return rawUrl;
      const idx = links!.length;
      links!.push(
        `<a class="msg-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
      );
      return `\u0000LK${idx}\u0000${trailing}`;
    });
    if (links.length > 0) hasPlaceholders = true;
  }

  // Bold, italic, strikethrough (fast-path guarded)
  if (text.indexOf('*') !== -1) {
    if (text.indexOf('**') !== -1) {
      text = text.replace(BOLD_RE, '<strong>$1</strong>');
    }
    if (text.indexOf('*') !== -1) {
      text = text.replace(ITALIC_RE, '<em>$1</em>');
    }
  }
  if (text.indexOf('~~') !== -1) {
    text = text.replace(STRIKE_RE, '<del>$1</del>');
  }

  // Line breaks
  if (text.indexOf('\n') !== -1) {
    text = text.replace(NEWLINE_RE, '<br>');
  }

  // Restore links & code spans/blocks in a single non-recursive pass
  if (hasPlaceholders) {
    text = text.replace(RESTORE_PLACEHOLDER_RE, (_m, kind: string, idxStr: string) => {
      const idx = Number(idxStr);
      if (kind === 'LK') return links?.[idx] ?? '';
      if (kind === 'IC') return inlineCodes?.[idx] ?? '';
      return codeBlocks?.[idx] ?? '';
    });
  }

  if (useCache) {
    if (formatMessageCache.size >= FORMAT_CACHE_MAX_ENTRIES) {
      const oldestKey = formatMessageCache.keys().next().value;
      if (oldestKey !== undefined) formatMessageCache.delete(oldestKey);
    }
    formatMessageCache.set(raw, text);
  }

  return text;
}

const PT_BR_TIME_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  hour: '2-digit',
  minute: '2-digit',
});
const PT_BR_DATE_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
});

export function formatTime(ts: number): string {
  return PT_BR_TIME_FORMATTER.format(ts);
}

export function formatFullTimestamp(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getDate() === now.getDate() &&
    d.getMonth() === now.getMonth() &&
    d.getFullYear() === now.getFullYear();

  const time = PT_BR_TIME_FORMATTER.format(d);
  if (sameDay) return `Hoje às ${time}`;
  const dateStr = PT_BR_DATE_FORMATTER.format(d);
  return `${dateStr} às ${time}`;
}

export function formatAudioDuration(sec = 0): string {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatBitrate(kbps: number): string {
  const n = Number(kbps) || 0;
  if (n >= 1000) return `${(n / 1000).toFixed(1)} Mbps`;
  return `${Math.round(n)} kbps`;
}

export function formatCodecLabel(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.replace(/^(video|audio)\//i, '').trim();
  if (!cleaned) return '';
  if (/^opus$/i.test(cleaned)) return 'Opus HD';
  return cleaned.toUpperCase();
}

export function getDmChannelId(peerA: string, peerB: string): string {
  return `dm_${[peerA, peerB].sort().join('__')}`;
}

export function isDmChannel(channelId?: string | null): boolean {
  return typeof channelId === 'string' && channelId.startsWith('dm_');
}

export function isValidAvatarUrl(val: unknown): val is string {
  return (
    typeof val === 'string' &&
    val.length <= 60_000 &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(val)
  );
}

export function shortenPeerId(peerId: string): string {
  if (peerId.length <= 16) return peerId;
  return `${peerId.slice(0, 8)}…${peerId.slice(-6)}`;
}

async function loadImageForCanvas(file: Blob): Promise<HTMLImageElement> {
  const img = new Image();
  const objectUrl = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Não foi possível ler a imagem selecionada.'));
      img.src = objectUrl;
    });
    if (!(img.naturalWidth || img.width) || !(img.naturalHeight || img.height)) {
      throw new Error('Não foi possível ler as dimensões da imagem.');
    }
    return img;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// Crop central 1:1 square & compress profile avatar client-side
export async function compressAvatarFile(
  file: Blob,
  size = 192,
  maxChars = 42_000
): Promise<string> {
  if (!file || typeof file !== 'object') {
    throw new Error('Selecione um arquivo de imagem válido.');
  }
  const img = await loadImageForCanvas(file);
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;

  const side = Math.min(srcW, srcH);
  const sx = Math.floor((srcW - side) / 2);
  const sy = Math.floor((srcH - side) / 2);

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Não foi possível processar a imagem neste navegador.');
  }

  const tryEncode = (dim: number, qualities: readonly number[]): string | null => {
    canvas.width = dim;
    canvas.height = dim;
    ctx.clearRect(0, 0, dim, dim);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, side, side, 0, 0, dim, dim);

    for (const q of qualities) {
      const webp = canvas.toDataURL('image/webp', q);
      if (webp.startsWith('data:image/webp;base64,') && webp.length <= maxChars) {
        return webp;
      }
      const jpg = canvas.toDataURL('image/jpeg', q);
      if (jpg.startsWith('data:image/jpeg;base64,') && jpg.length <= maxChars) {
        return jpg;
      }
    }
    return null;
  };

  const primary = tryEncode(size, [0.84, 0.72, 0.58]);
  if (primary) {
    return primary;
  }

  const fallbackDim = Math.min(128, size);
  const fallback = tryEncode(fallbackDim, [0.72, 0.55]);
  if (fallback) {
    return fallback;
  }

  throw new Error('Foto muito grande mesmo após compressão. Escolha outra imagem.');
}

// Compress pasted/selected image client-side so it fits nicely over WebRTC / JSON (< 95 KB)
export async function compressImageFile(
  file: Blob,
  maxDim = 960,
  maxChars = 120_000
): Promise<string> {
  const img = await loadImageForCanvas(file);
  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;
  if (width > maxDim || height > maxDim) {
    const scale = Math.min(maxDim / width, maxDim / height);
    width = Math.max(1, Math.round(width * scale));
    height = Math.max(1, Math.round(height * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Não foi possível processar a imagem neste navegador.');
  }
  ctx.drawImage(img, 0, 0, width, height);

  for (const quality of [0.78, 0.62, 0.45, 0.32]) {
    const dataUrl = canvas.toDataURL('image/webp', quality);
    if (dataUrl.length <= maxChars && dataUrl.startsWith('data:image/webp;base64,')) {
      return dataUrl;
    }
    const jpg = canvas.toDataURL('image/jpeg', quality);
    if (jpg.startsWith('data:image/jpeg;base64,') && jpg.length <= maxChars) {
      return jpg;
    }
  }
  throw new Error('Imagem muito grande mesmo após compressão.');
}
