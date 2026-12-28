// Lightweight utility helpers — zero dependencies

export const AVATAR_COLORS = [
  '#5865f2', // Blurple
  '#23a55a', // Emerald
  '#eb459e', // Fuchsia
  '#f0b232', // Amber
  '#00a8fc', // Sky
  '#ed4245', // Crimson
  '#9b59b6', // Violet
  '#1abc9c', // Teal
];

const ROOM_WORDS = [
  'aurora', 'nebula', 'cosmos', 'pulso', 'prisma',
  'cometa', 'orbita', 'farol', 'brisa', 'vertex',
  'zenite', 'estela', 'saturno', 'vortex', 'trilha',
];

const DEFAULT_NAMES = [
  'Explorador', 'Navegador', 'Piloto', 'Viajante', 'Astronauta', 'Dev',
];

export function randomBytesHex(len = 6) {
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generatePeerId() {
  return `p_${randomBytesHex(6)}`;
}

export const MAX_FILE_SIZE = 4 * 1024 * 1024 * 1024; // 4 GiB

export function generateFileId() {
  return `f_${Date.now().toString(36)}_${randomBytesHex(4)}`;
}

export function formatFileSize(bytes = 0) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n >= 100 * 1024 * 1024 ? 1 : 2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTransferSpeed(bytesPerSec = 0) {
  const bps = Math.max(0, Number(bytesPerSec) || 0);
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  if (bps < 1024 * 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(bps / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

export function formatEta(seconds = 0) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${String(rem).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

export function getFileExtBadge(filename = '') {
  const clean = String(filename || '').trim();
  const dot = clean.lastIndexOf('.');
  if (dot > 0 && dot < clean.length - 1) {
    return clean.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4) || 'ARQ';
  }
  return 'ARQ';
}

export function generateMsgId() {
  return `m_${Date.now().toString(36)}_${randomBytesHex(4)}`;
}

export function generateRoomCode() {
  const word = ROOM_WORDS[Math.floor(Math.random() * ROOM_WORDS.length)];
  const num = Math.floor(100 + Math.random() * 900);
  return `${word}-${num}`;
}

export function generateDefaultName() {
  const word = DEFAULT_NAMES[Math.floor(Math.random() * DEFAULT_NAMES.length)];
  const num = Math.floor(10 + Math.random() * 90);
  return `${word}${num}`;
}

export function sanitizeRoomCode(raw) {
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

export function getInitials(name = '?') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Safe markdown-lite formatter for chat messages (XSS-safe)
export function formatMessageText(raw = '') {
  if (!raw) return '';
  let text = escapeHtml(raw);

  // Extract fenced code blocks first so inner formatting isn't altered
  const codeBlocks = [];
  text = text.replace(/```(?:\w+\n)?([\s\S]*?)```/g, (_, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre class="msg-codeblock"><code>${code.trim()}</code></pre>`);
    return `\u0000CB${idx}\u0000`;
  });

  // Inline code
  const inlineCodes = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code class="msg-code">${code}</code>`);
    return `\u0000IC${idx}\u0000`;
  });

  // Safe URLs (http / https only)
  text = text.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a class="msg-link" href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  // Bold, italic, strikethrough
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  // Line breaks
  text = text.replace(/\n/g, '<br>');

  // Restore code spans/blocks
  text = text.replace(/\u0000IC(\d+)\u0000/g, (_, i) => inlineCodes[Number(i)]);
  text = text.replace(/\u0000CB(\d+)\u0000/g, (_, i) => codeBlocks[Number(i)]);

  return text;
}

export function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

export function formatFullTimestamp(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getDate() === now.getDate() &&
    d.getMonth() === now.getMonth() &&
    d.getFullYear() === now.getFullYear();

  const time = formatTime(ts);
  if (sameDay) return `Hoje às ${time}`;
  const dateStr = d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  return `${dateStr} às ${time}`;
}

export function isValidAvatarUrl(val) {
  return (
    typeof val === 'string' &&
    val.length <= 60_000 &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(val)
  );
}

// Crop central 1:1 square & compress profile avatar client-side
export async function compressAvatarFile(file, size = 192, maxChars = 42_000) {
  if (!file || typeof file !== 'object') {
    throw new Error('Selecione um arquivo de imagem válido.');
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;
      if (!srcW || !srcH) {
        reject(new Error('Não foi possível ler as dimensões da imagem.'));
        return;
      }

      const side = Math.min(srcW, srcH);
      const sx = Math.floor((srcW - side) / 2);
      const sy = Math.floor((srcH - side) / 2);

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Não foi possível processar a imagem neste navegador.'));
        return;
      }

      const tryEncode = (dim, qualities) => {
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
        resolve(primary);
        return;
      }

      const fallbackDim = Math.min(128, size);
      const fallback = tryEncode(fallbackDim, [0.72, 0.55]);
      if (fallback) {
        resolve(fallback);
        return;
      }

      reject(new Error('Foto muito grande mesmo após compressão. Escolha outra imagem.'));
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Não foi possível ler a imagem selecionada.'));
    };

    img.src = objectUrl;
  });
}

// Compress pasted/selected image client-side so it fits nicely over WebRTC / JSON (< 95 KB)
export async function compressImageFile(file, maxDim = 960, maxChars = 120_000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const scale = Math.min(maxDim / width, maxDim / height);
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);

      for (const quality of [0.78, 0.62, 0.45, 0.32]) {
        const dataUrl = canvas.toDataURL('image/webp', quality);
        if (dataUrl.length <= maxChars && dataUrl.startsWith('data:image/webp')) {
          resolve(dataUrl);
          return;
        }
        const jpg = canvas.toDataURL('image/jpeg', quality);
        if (jpg.length <= maxChars) {
          resolve(jpg);
          return;
        }
      }
      reject(new Error('Imagem muito grande mesmo após compressão.'));
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Não foi possível ler a imagem.'));
    };

    img.src = objectUrl;
  });
}
