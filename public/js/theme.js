// RiDisc Local-Only Appearance, Theme, Color & Wallpaper Engine
// 100% stored in localStorage — NEVER sent over WebRTC or /api/signal.

const THEME_STORAGE_KEY = 'ridisc_theme_v1';
const THEME_OLED_MIGRATION_KEY = 'ridisc_theme_default_oled_v1';
const BG_IMG_KEYS = {
  call: 'ridisc_bg_call_img',
  chat: 'ridisc_bg_chat_img',
};

export const THEME_PRESETS = [
  {
    id: 'oled',
    name: 'OLED Puro',
    bg: '#000000',
    surface: '#0a0b0e',
    text: '#f5f6fa',
    accent: '#6366f1',
    border: '#ffffff',
  },
  {
    id: 'dark-pro',
    name: 'Escuro Pro',
    bg: '#0b0c0f',
    surface: '#16181d',
    text: '#ececee',
    accent: '#5865f2',
    border: '#ffffff',
  },
  {
    id: 'midnight',
    name: 'Meia-Noite',
    bg: '#081020',
    surface: '#101b33',
    text: '#e6eefc',
    accent: '#38bdf8',
    border: '#93c5fd',
  },
  {
    id: 'neon-purple',
    name: 'Roxo Neon',
    bg: '#10091c',
    surface: '#1a112b',
    text: '#f3ecff',
    accent: '#a855f7',
    border: '#d8b4fe',
  },
  {
    id: 'emerald',
    name: 'Esmeralda',
    bg: '#071410',
    surface: '#0f221b',
    text: '#e7f8f1',
    accent: '#10b981',
    border: '#6ee7b7',
  },
  {
    id: 'crimson',
    name: 'Carmesim',
    bg: '#14090d',
    surface: '#211017',
    text: '#fcecef',
    accent: '#f43f5e',
    border: '#fda4af',
  },
  {
    id: 'light',
    name: 'Claro',
    bg: '#eef1f6',
    surface: '#ffffff',
    text: '#141720',
    accent: '#4f46e5',
    border: '#0f172a',
  },
];

export const ACCENT_SWATCHES = [
  '#5865f2',
  '#00a8fc',
  '#23a55a',
  '#a855f7',
  '#eb459e',
  '#f0b232',
  '#e5484d',
  '#14b8a6',
];

export const GRADIENT_PRESETS = [
  { name: 'Aurora Azul', c1: '#0f172a', c2: '#312e81' },
  { name: 'Nebulosa', c1: '#1e1b4b', c2: '#701a75' },
  { name: 'Floresta', c1: '#052e16', c2: '#0f766e' },
  { name: 'Pôr do Sol', c1: '#3b0764', c2: '#9f1239' },
  { name: 'Oceano', c1: '#082f49', c2: '#155e75' },
  { name: 'Carbono', c1: '#09090b', c2: '#27272a' },
];

// ---------------------------------------------------------------------------
// Color Helpers (Zero Dependencies)
// ---------------------------------------------------------------------------
function isValidHex(val) {
  return typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val.trim());
}

function normalizeHex(val, fallback) {
  return isValidHex(val) ? val.trim().toLowerCase() : fallback;
}

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r, g, b) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
  );
}

function mixHex(hexA, hexB, ratioB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const t = Math.max(0, Math.min(1, ratioB));
  return rgbToHex(
    a.r + (b.r - a.r) * t,
    a.g + (b.g - a.g) * t,
    a.b + (b.b - a.b) * t
  );
}

function hexAlpha(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  const a = Math.max(0, Math.min(1, Number(alpha) || 0));
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

function isLightHex(hex) {
  const { r, g, b } = hexToRgb(hex);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.58;
}

function isValidWallpaperUrl(val) {
  return (
    typeof val === 'string' &&
    val.length > 32 &&
    val.length <= 1_400_000 &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(val)
  );
}

// ---------------------------------------------------------------------------
// Wallpaper Compression (Client-Side, LocalStorage Quota Safe)
// ---------------------------------------------------------------------------
export async function compressWallpaperFile(file, maxW = 1920, maxH = 1080, maxChars = 760_000) {
  if (!file || typeof file !== 'object') {
    throw new Error('Selecione uma imagem válida.');
  }
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      const srcW = img.naturalWidth || img.width;
      const srcH = img.naturalHeight || img.height;
      if (!srcW || !srcH) {
        reject(new Error('Não foi possível ler as dimensões da imagem.'));
        return;
      }

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Falha ao processar imagem neste navegador.'));
        return;
      }

      const encodeAtScale = (limitW, limitH, qualities) => {
        const scale = Math.min(1, limitW / srcW, limitH / srcH);
        const w = Math.max(1, Math.round(srcW * scale));
        const h = Math.max(1, Math.round(srcH * scale));
        canvas.width = w;
        canvas.height = h;
        ctx.clearRect(0, 0, w, h);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, w, h);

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

      const primary = encodeAtScale(maxW, maxH, [0.84, 0.72, 0.6]);
      if (primary) return resolve(primary);

      const fallback = encodeAtScale(1280, 720, [0.72, 0.56, 0.44]);
      if (fallback) return resolve(fallback);

      reject(new Error('Imagem muito pesada para salvar localmente. Tente outra imagem.'));
    };

    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('Formato de imagem não suportado.'));
    };

    img.src = objUrl;
  });
}

// ---------------------------------------------------------------------------
// State & Storage (100% Local)
// ---------------------------------------------------------------------------
export function createDefaultTheme() {
  const base = THEME_PRESETS[0];
  return {
    preset: base.id,
    bg: base.bg,
    surface: base.surface,
    text: base.text,
    accent: base.accent,
    border: base.border,
    callBg: {
      mode: 'theme', // 'theme' | 'color' | 'gradient' | 'image'
      color: '#000000',
      grad1: '#0f172a',
      grad2: '#312e81',
      dim: 25,
      blur: 0,
    },
    chatBg: {
      mode: 'theme',
      color: '#060608',
      grad1: '#111827',
      grad2: '#1e1b4b',
      dim: 40,
      blur: 0,
    },
  };
}

function loadBgImage(slot) {
  try {
    const raw = localStorage.getItem(BG_IMG_KEYS[slot]);
    return isValidWallpaperUrl(raw) ? raw : null;
  } catch {
    return null;
  }
}

function saveBgImage(slot, dataUrl) {
  try {
    if (!dataUrl) {
      localStorage.removeItem(BG_IMG_KEYS[slot]);
    } else {
      localStorage.setItem(BG_IMG_KEYS[slot], dataUrl);
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeSlotCfg(raw, def) {
  const mode = ['theme', 'color', 'gradient', 'image'].includes(raw?.mode) ? raw.mode : def.mode;
  return {
    mode,
    color: normalizeHex(raw?.color, def.color),
    grad1: normalizeHex(raw?.grad1, def.grad1),
    grad2: normalizeHex(raw?.grad2, def.grad2),
    dim: Math.max(0, Math.min(88, Number.isFinite(Number(raw?.dim)) ? Number(raw.dim) : def.dim)),
    blur: Math.max(0, Math.min(20, Number.isFinite(Number(raw?.blur)) ? Number(raw.blur) : def.blur)),
  };
}

export function loadThemeState() {
  const def = createDefaultTheme();
  try {
    const raw = JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') {
      localStorage.setItem(THEME_OLED_MIGRATION_KEY, '1');
      return def;
    }

    // One-time migration: switch untouched legacy 'dark-pro' default to new 'oled' default
    // while preserving any custom wallpapers or custom theme/colors the user chose.
    if (localStorage.getItem(THEME_OLED_MIGRATION_KEY) !== '1') {
      localStorage.setItem(THEME_OLED_MIGRATION_KEY, '1');
      if (raw.preset === 'dark-pro') {
        const migrated = {
          ...def,
          callBg: sanitizeSlotCfg(raw.callBg, def.callBg),
          chatBg: sanitizeSlotCfg(raw.chatBg, def.chatBg),
        };
        saveThemeState(migrated);
        return migrated;
      }
    }

    return {
      preset: typeof raw.preset === 'string' ? raw.preset : 'custom',
      bg: normalizeHex(raw.bg, def.bg),
      surface: normalizeHex(raw.surface, def.surface),
      text: normalizeHex(raw.text, def.text),
      accent: normalizeHex(raw.accent, def.accent),
      border: normalizeHex(raw.border, def.border),
      callBg: sanitizeSlotCfg(raw.callBg, def.callBg),
      chatBg: sanitizeSlotCfg(raw.chatBg, def.chatBg),
    };
  } catch {
    return def;
  }
}

export function saveThemeState(theme) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(theme));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Live CSS Application (Instant, Zero Reflow Thrash)
// ---------------------------------------------------------------------------
function applyBackgroundSlot(root, prefix, cfg, imageDataUrl, stageEl) {
  let visible = '0';
  let bgColor = 'transparent';
  let bgImage = 'none';

  if (cfg.mode === 'color') {
    visible = '1';
    bgColor = cfg.color;
  } else if (cfg.mode === 'gradient') {
    visible = '1';
    bgImage = `linear-gradient(135deg, ${cfg.grad1} 0%, ${cfg.grad2} 100%)`;
  } else if (cfg.mode === 'image' && isValidWallpaperUrl(imageDataUrl)) {
    visible = '1';
    bgImage = `url("${imageDataUrl}")`;
  }

  const dim = visible === '1' && cfg.mode !== 'color' ? (cfg.dim / 100).toFixed(2) : visible === '1' ? (cfg.dim / 100).toFixed(2) : '0';
  const blur = visible === '1' ? `${cfg.blur}px` : '0px';

  root.style.setProperty(`--${prefix}-bg-visible`, visible);
  root.style.setProperty(`--${prefix}-bg-color`, bgColor);
  root.style.setProperty(`--${prefix}-bg-image`, bgImage);
  root.style.setProperty(`--${prefix}-bg-dim`, dim);
  root.style.setProperty(`--${prefix}-bg-blur`, blur);

  if (stageEl) {
    stageEl.classList.toggle('has-custom-bg', visible === '1');
  }
}

export function applyThemeToDocument(theme) {
  const root = document.documentElement;
  const lightTone = isLightHex(theme.surface);
  root.dataset.themeTone = lightTone ? 'light' : 'dark';

  // Derive cohesive surface elevation ladder from user's chosen surface & bg colors
  const surface1 = lightTone
    ? mixHex(theme.surface, theme.bg, 0.25)
    : mixHex(theme.surface, theme.bg, 0.42);
  const surface2 = theme.surface;
  const surface3 = lightTone
    ? mixHex(theme.surface, '#000000', 0.06)
    : mixHex(theme.surface, '#ffffff', 0.055);
  const surface4 = lightTone
    ? mixHex(theme.surface, '#000000', 0.12)
    : mixHex(theme.surface, '#ffffff', 0.11);
  const inputBg = lightTone
    ? mixHex(theme.bg, '#ffffff', 0.55)
    : mixHex(theme.bg, theme.surface, 0.22);

  const accentHover = isLightHex(theme.accent)
    ? mixHex(theme.accent, '#000000', 0.16)
    : mixHex(theme.accent, '#000000', 0.18);

  const borderOpacity = lightTone ? 0.11 : 0.08;
  const borderStrongOpacity = lightTone ? 0.2 : 0.15;

  root.style.setProperty('--bg', theme.bg);
  root.style.setProperty('--surface-1', surface1);
  root.style.setProperty('--surface-2', surface2);
  root.style.setProperty('--surface-3', surface3);
  root.style.setProperty('--surface-4', surface4);
  root.style.setProperty('--input-bg', inputBg);

  root.style.setProperty('--text', theme.text);
  root.style.setProperty('--text-secondary', hexAlpha(theme.text, 0.72));
  root.style.setProperty('--text-muted', hexAlpha(theme.text, 0.48));

  root.style.setProperty('--accent', theme.accent);
  root.style.setProperty('--accent-hover', accentHover);
  root.style.setProperty('--accent-soft', hexAlpha(theme.accent, 0.16));

  root.style.setProperty('--border', hexAlpha(theme.border, borderOpacity));
  root.style.setProperty('--border-strong', hexAlpha(theme.border, borderStrongOpacity));
  root.style.setProperty(
    '--inner-glow',
    lightTone ? 'inset 0 1px 0 rgba(255, 255, 255, 0.7)' : 'inset 0 1px 0 rgba(255, 255, 255, 0.05)'
  );
  root.style.setProperty(
    '--shadow-card',
    lightTone ? '0 6px 20px rgba(15, 23, 42, 0.08)' : '0 6px 20px rgba(0, 0, 0, 0.28)'
  );

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', theme.bg);

  applyBackgroundSlot(
    root,
    'call',
    theme.callBg,
    loadBgImage('call'),
    document.getElementById('voice-stage')
  );
  applyBackgroundSlot(
    root,
    'chat',
    theme.chatBg,
    loadBgImage('chat'),
    document.getElementById('chat-stage')
  );
}

// ---------------------------------------------------------------------------
// Settings Modal Appearance Studio Controller
// ---------------------------------------------------------------------------
export function initThemeStudio({ onToast } = {}) {
  let theme = loadThemeState();
  applyThemeToDocument(theme);

  const $ = (id) => document.getElementById(id);

  const presetGrid = $('theme-preset-grid');
  const accentSwatches = $('theme-accent-swatches');
  const btnReset = $('btn-theme-reset');

  const colorAccent = $('theme-color-accent');
  const colorBg = $('theme-color-bg');
  const colorBgHex = $('theme-color-bg-hex');
  const colorSurface = $('theme-color-surface');
  const colorSurfaceHex = $('theme-color-surface-hex');
  const colorText = $('theme-color-text');
  const colorTextHex = $('theme-color-text-hex');
  const colorBorder = $('theme-color-border');
  const colorBorderHex = $('theme-color-border-hex');

  const slots = {
    call: {
      key: 'callBg',
      modeGroup: $('call-bg-mode-group'),
      colorPane: $('call-bg-color-pane'),
      colorInput: $('call-bg-color'),
      colorHex: $('call-bg-color-hex'),
      gradPane: $('call-bg-gradient-pane'),
      gradPresets: $('call-bg-grad-presets'),
      grad1: $('call-bg-grad-1'),
      grad1Hex: $('call-bg-grad-1-hex'),
      grad2: $('call-bg-grad-2'),
      grad2Hex: $('call-bg-grad-2-hex'),
      imgPane: $('call-bg-image-pane'),
      thumb: $('call-bg-thumb'),
      btnPick: $('btn-call-bg-pick'),
      btnClear: $('btn-call-bg-clear'),
      fileInput: $('call-bg-file'),
      fxPane: $('call-bg-fx-pane'),
      dimInput: $('call-bg-dim'),
      dimVal: $('call-bg-dim-val'),
      blurInput: $('call-bg-blur'),
      blurVal: $('call-bg-blur-val'),
      maxDim: 85,
    },
    chat: {
      key: 'chatBg',
      modeGroup: $('chat-bg-mode-group'),
      colorPane: $('chat-bg-color-pane'),
      colorInput: $('chat-bg-color'),
      colorHex: $('chat-bg-color-hex'),
      gradPane: $('chat-bg-gradient-pane'),
      gradPresets: $('chat-bg-grad-presets'),
      grad1: $('chat-bg-grad-1'),
      grad1Hex: $('chat-bg-grad-1-hex'),
      grad2: $('chat-bg-grad-2'),
      grad2Hex: $('chat-bg-grad-2-hex'),
      imgPane: $('chat-bg-image-pane'),
      thumb: $('chat-bg-thumb'),
      btnPick: $('btn-chat-bg-pick'),
      btnClear: $('btn-chat-bg-clear'),
      fileInput: $('chat-bg-file'),
      fxPane: $('chat-bg-fx-pane'),
      dimInput: $('chat-bg-dim'),
      dimVal: $('chat-bg-dim-val'),
      blurInput: $('chat-bg-blur'),
      blurVal: $('chat-bg-blur-val'),
      maxDim: 88,
    },
  };

  function commit() {
    saveThemeState(theme);
    applyThemeToDocument(theme);
    syncUi();
  }

  function renderPresetButtons() {
    if (!presetGrid) return;
    presetGrid.innerHTML = THEME_PRESETS.map(
      (p) => `
        <button type="button" class="theme-preset-btn ${theme.preset === p.id ? 'active' : ''}" data-theme-preset="${p.id}">
          <span class="theme-preset-dots" aria-hidden="true">
            <i style="background:${p.bg}"></i>
            <i style="background:${p.surface}"></i>
            <i style="background:${p.accent}"></i>
          </span>
          <span>${p.name}</span>
        </button>
      `
    ).join('');
  }

  function renderAccentSwatches() {
    if (!accentSwatches) return;
    accentSwatches.innerHTML = ACCENT_SWATCHES.map(
      (c) =>
        `<button type="button" class="swatch ${theme.accent === c ? 'selected' : ''}" data-theme-accent="${c}" style="background:${c}" aria-label="Cor de destaque ${c}"></button>`
    ).join('');
  }

  function renderGradSwatches(container) {
    if (!container) return;
    container.innerHTML = GRADIENT_PRESETS.map(
      (g, idx) =>
        `<button type="button" class="grad-swatch" data-grad-idx="${idx}" title="${g.name}" aria-label="${g.name}" style="background:linear-gradient(135deg, ${g.c1}, ${g.c2})"></button>`
    ).join('');
  }

  function syncSlotUi(slotName) {
    const s = slots[slotName];
    const cfg = theme[s.key];
    const imgUrl = loadBgImage(slotName);

    s.modeGroup?.querySelectorAll('[data-bg-mode]').forEach((b) => {
      b.classList.toggle('active', b.dataset.bgMode === cfg.mode);
    });

    s.colorPane?.classList.toggle('hidden', cfg.mode !== 'color');
    s.gradPane?.classList.toggle('hidden', cfg.mode !== 'gradient');
    s.imgPane?.classList.toggle('hidden', cfg.mode !== 'image');

    const hasCustom = cfg.mode !== 'theme' && (cfg.mode !== 'image' || Boolean(imgUrl));
    s.fxPane?.classList.toggle('hidden', !hasCustom);

    if (s.colorInput) s.colorInput.value = cfg.color;
    if (s.colorHex) s.colorHex.textContent = cfg.color;
    if (s.grad1) s.grad1.value = cfg.grad1;
    if (s.grad1Hex) s.grad1Hex.textContent = cfg.grad1;
    if (s.grad2) s.grad2.value = cfg.grad2;
    if (s.grad2Hex) s.grad2Hex.textContent = cfg.grad2;

    if (s.thumb) {
      if (imgUrl) {
        s.thumb.style.backgroundImage = `url("${imgUrl}")`;
        s.thumb.textContent = '';
      } else {
        s.thumb.style.backgroundImage = 'none';
        s.thumb.textContent = 'Sem imagem';
      }
    }
    s.btnClear?.classList.toggle('hidden', !imgUrl);
    if (s.btnPick) s.btnPick.textContent = imgUrl ? 'Trocar imagem' : 'Escolher imagem';

    if (s.dimInput) {
      s.dimInput.value = String(cfg.dim);
      s.dimInput.style.setProperty('--range-pct', `${Math.round((cfg.dim / s.maxDim) * 100)}%`);
    }
    if (s.dimVal) s.dimVal.textContent = `${cfg.dim}%`;

    if (s.blurInput) {
      s.blurInput.value = String(cfg.blur);
      s.blurInput.style.setProperty('--range-pct', `${Math.round((cfg.blur / 20) * 100)}%`);
    }
    if (s.blurVal) s.blurVal.textContent = `${cfg.blur}px`;
  }

  function syncUi() {
    renderPresetButtons();
    renderAccentSwatches();

    if (colorAccent) colorAccent.value = theme.accent;
    if (colorBg) colorBg.value = theme.bg;
    if (colorBgHex) colorBgHex.textContent = theme.bg;
    if (colorSurface) colorSurface.value = theme.surface;
    if (colorSurfaceHex) colorSurfaceHex.textContent = theme.surface;
    if (colorText) colorText.value = theme.text;
    if (colorTextHex) colorTextHex.textContent = theme.text;
    if (colorBorder) colorBorder.value = theme.border;
    if (colorBorderHex) colorBorderHex.textContent = theme.border;

    syncSlotUi('call');
    syncSlotUi('chat');
  }

  // Render static gradient swatch lists once
  renderGradSwatches(slots.call.gradPresets);
  renderGradSwatches(slots.chat.gradPresets);
  syncUi();

  // Wire Theme Presets
  presetGrid?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-preset]');
    if (!btn) return;
    const found = THEME_PRESETS.find((p) => p.id === btn.dataset.themePreset);
    if (!found) return;
    theme.preset = found.id;
    theme.bg = found.bg;
    theme.surface = found.surface;
    theme.text = found.text;
    theme.accent = found.accent;
    theme.border = found.border;
    commit();
  });

  // Wire Accent Swatches & Full Color Pickers
  accentSwatches?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-accent]');
    if (!btn) return;
    theme.accent = normalizeHex(btn.dataset.themeAccent, theme.accent);
    theme.preset = 'custom';
    commit();
  });

  const bindColor = (el, key) => {
    el?.addEventListener('input', () => {
      theme[key] = normalizeHex(el.value, theme[key]);
      theme.preset = 'custom';
      commit();
    });
  };
  bindColor(colorAccent, 'accent');
  bindColor(colorBg, 'bg');
  bindColor(colorSurface, 'surface');
  bindColor(colorText, 'text');
  bindColor(colorBorder, 'border');

  // Wire Call & Chat Background Slots
  for (const slotName of ['call', 'chat']) {
    const s = slots[slotName];
    s.modeGroup?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-bg-mode]');
      if (!btn) return;
      theme[s.key].mode = btn.dataset.bgMode;
      commit();
    });

    s.colorInput?.addEventListener('input', () => {
      theme[s.key].mode = 'color';
      theme[s.key].color = normalizeHex(s.colorInput.value, theme[s.key].color);
      commit();
    });

    s.gradPresets?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-grad-idx]');
      if (!btn) return;
      const g = GRADIENT_PRESETS[Number(btn.dataset.gradIdx)];
      if (!g) return;
      theme[s.key].mode = 'gradient';
      theme[s.key].grad1 = g.c1;
      theme[s.key].grad2 = g.c2;
      commit();
    });

    s.grad1?.addEventListener('input', () => {
      theme[s.key].mode = 'gradient';
      theme[s.key].grad1 = normalizeHex(s.grad1.value, theme[s.key].grad1);
      commit();
    });

    s.grad2?.addEventListener('input', () => {
      theme[s.key].mode = 'gradient';
      theme[s.key].grad2 = normalizeHex(s.grad2.value, theme[s.key].grad2);
      commit();
    });

    s.btnPick?.addEventListener('click', () => s.fileInput?.click());
    s.fileInput?.addEventListener('change', async () => {
      const file = s.fileInput.files?.[0];
      s.fileInput.value = '';
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        onToast?.('Escolha uma imagem válida (PNG, JPG ou WebP).', 'warn');
        return;
      }
      try {
        const dataUrl = await compressWallpaperFile(file);
        const saved = saveBgImage(slotName, dataUrl);
        if (!saved) {
          onToast?.('Armazenamento local cheio — tente uma imagem menor.', 'err', 4200);
          return;
        }
        theme[s.key].mode = 'image';
        commit();
        onToast?.(
          slotName === 'call'
            ? 'Plano de fundo da chamada atualizado (somente para você)!'
            : 'Plano de fundo dos chats atualizado (somente para você)!',
          'ok'
        );
      } catch (err) {
        onToast?.(err?.message || 'Não foi possível aplicar esta imagem.', 'err');
      }
    });

    s.btnClear?.addEventListener('click', () => {
      saveBgImage(slotName, null);
      if (theme[s.key].mode === 'image') theme[s.key].mode = 'theme';
      commit();
      onToast?.('Imagem de fundo removida.', 'info');
    });

    s.dimInput?.addEventListener('input', () => {
      theme[s.key].dim = Math.max(0, Math.min(s.maxDim, Number(s.dimInput.value) || 0));
      commit();
    });

    s.blurInput?.addEventListener('input', () => {
      theme[s.key].blur = Math.max(0, Math.min(20, Number(s.blurInput.value) || 0));
      commit();
    });
  }

  // Reset all local theme customizations back to RiDisc Escuro Pro default
  btnReset?.addEventListener('click', () => {
    saveBgImage('call', null);
    saveBgImage('chat', null);
    theme = createDefaultTheme();
    commit();
    onToast?.('Tema e planos de fundo restaurados para o padrão.', 'info');
  });

  return {
    getTheme: () => theme,
    syncUi,
  };
}
