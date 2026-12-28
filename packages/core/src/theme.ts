// RiDisc Local-Only Appearance, Theme, Color, Wallpaper & Performance Mode Engine
// 100% stored in localStorage — NEVER sent over libp2p or WebRTC.

const THEME_STORAGE_KEY = 'ridisc_theme_v1';
const THEME_OLED_MIGRATION_KEY = 'ridisc_theme_default_oled_v1';
const THEME_STUDIO_ACCENT_MIGRATION_KEY = 'ridisc_theme_studio_accent_v30';
const BG_IMG_KEYS = {
  call: 'ridisc_bg_call_img',
  chat: 'ridisc_bg_chat_img',
} as const;

export type BgSlotName = 'call' | 'chat';
export type BgMode = 'theme' | 'color' | 'gradient' | 'image';

export interface ThemePreset {
  id: string;
  name: string;
  bg: string;
  surface: string;
  text: string;
  accent: string;
  border: string;
}

export interface GradientPreset {
  name: string;
  c1: string;
  c2: string;
}

export interface BackgroundSlotConfig {
  mode: BgMode;
  color: string;
  grad1: string;
  grad2: string;
  dim: number;
  blur: number;
}

export interface ThemeState {
  preset: string;
  bg: string;
  surface: string;
  text: string;
  accent: string;
  border: string;
  callBg: BackgroundSlotConfig;
  chatBg: BackgroundSlotConfig;
}

export interface ThemeStudioOptions {
  onToast?: (message: string, variant?: 'info' | 'ok' | 'warn' | 'err', duration?: number) => void;
}

export interface ThemeStudioHandle {
  getTheme: () => ThemeState;
  syncUi: () => void;
  destroy: () => void;
}

export const THEME_PRESETS: readonly ThemePreset[] = [
  {
    id: 'oled',
    name: 'OLED Puro',
    bg: '#000000',
    surface: '#0c0d11',
    text: '#f5f6fa',
    accent: '#0071e3',
    border: '#ffffff',
  },
  {
    id: 'dark-pro',
    name: 'Escuro Pro',
    bg: '#0b0c10',
    surface: '#15171d',
    text: '#eef0f4',
    accent: '#0071e3',
    border: '#ffffff',
  },
  {
    id: 'graphite',
    name: 'Grafite',
    bg: '#111216',
    surface: '#1b1d23',
    text: '#eef0f4',
    accent: '#0071e3',
    border: '#e2e8f0',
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
    name: 'Ametista',
    bg: '#100a19',
    surface: '#1a1228',
    text: '#f3ecff',
    accent: '#8b5cf6',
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
    accent: '#e11d48',
    border: '#fda4af',
  },
  {
    id: 'light',
    name: 'Claro',
    bg: '#eef1f6',
    surface: '#ffffff',
    text: '#111318',
    accent: '#0071e3',
    border: '#0f172a',
  },
];

export const ACCENT_SWATCHES: readonly string[] = [
  '#0071e3',
  '#e5e7eb',
  '#0ea5e9',
  '#10b981',
  '#14b8a6',
  '#d97706',
  '#e11d48',
  '#8b5cf6',
];

export const GRADIENT_PRESETS: readonly GradientPreset[] = [
  { name: 'Aurora Azul', c1: '#0f172a', c2: '#312e81' },
  { name: 'Nebulosa', c1: '#1e1b4b', c2: '#701a75' },
  { name: 'Floresta', c1: '#052e16', c2: '#0f766e' },
  { name: 'Pôr do Sol', c1: '#3b0764', c2: '#9f1239' },
  { name: 'Oceano', c1: '#082f49', c2: '#155e75' },
  { name: 'Carbono', c1: '#09090b', c2: '#27272a' },
];

function isValidHex(val: unknown): val is string {
  return typeof val === 'string' && /^#[0-9a-fA-F]{6}$/.test(val.trim());
}

function normalizeHex(val: unknown, fallback: string): string {
  return isValidHex(val) ? val.trim().toLowerCase() : fallback;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = hex.replace('#', '');
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('')
  );
}

function mixHex(hexA: string, hexB: string, ratioB: number): string {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const t = Math.max(0, Math.min(1, ratioB));
  return rgbToHex(
    a.r + (b.r - a.r) * t,
    a.g + (b.g - a.g) * t,
    a.b + (b.b - a.b) * t
  );
}

function hexAlpha(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  const a = Math.max(0, Math.min(1, Number(alpha) || 0));
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

function isLightHex(hex: string): boolean {
  const { r, g, b } = hexToRgb(hex);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.58;
}

function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

// Guarantees WCAG AA+ text contrast for dynamic accent colors on both Dark/OLED and Light glass.
function ensureContrastText(
  fgHex: string,
  bgHex: string,
  lightTone: boolean,
  minRatio = 5.0
): string {
  if (contrastRatio(fgHex, bgHex) >= minRatio) return fgHex;
  const target = lightTone ? '#0a0d16' : '#f8f9ff';
  let lo = 0;
  let hi = 1;
  let best = target;
  for (let i = 0; i < 10; i += 1) {
    const mid = (lo + hi) / 2;
    const candidate = mixHex(fgHex, target, mid);
    if (contrastRatio(candidate, bgHex) >= minRatio) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return best;
}

function isValidWallpaperUrl(val: unknown): val is string {
  return (
    typeof val === 'string' &&
    val.length > 32 &&
    val.length <= 1_400_000 &&
    /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(val)
  );
}

export async function compressWallpaperFile(
  file: Blob,
  maxW = 1920,
  maxH = 1080,
  maxChars = 760_000
): Promise<string> {
  if (!file || typeof file !== 'object') {
    throw new Error('Selecione uma imagem válida.');
  }
  return new Promise<string>((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);

    const encodeImage = () => {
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

      const encodeAtScale = (
        limitW: number,
        limitH: number,
        qualities: readonly number[]
      ): string | null => {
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
      if (primary) {
        resolve(primary);
        return;
      }

      const fallback = encodeAtScale(Math.min(maxW, 1280), Math.min(maxH, 720), [0.72, 0.56, 0.44]);
      if (fallback) {
        resolve(fallback);
        return;
      }

      reject(new Error('Imagem muito pesada para salvar localmente. Tente outra imagem.'));
    };

    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      try { encodeImage(); } catch (error) { reject(error); }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('Formato de imagem não suportado.'));
    };

    try {
      img.src = objUrl;
    } catch (error) {
      URL.revokeObjectURL(objUrl);
      reject(error);
    }
  });
}

export function createDefaultTheme(): ThemeState {
  const base = THEME_PRESETS[0]!;
  return {
    preset: base.id,
    bg: base.bg,
    surface: base.surface,
    text: base.text,
    accent: base.accent,
    border: base.border,
    callBg: {
      mode: 'theme',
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

// In-memory cache avoids re-reading up to 1.4 MB base64 from localStorage and running
// full-string regex validation 4x per frame while dragging color/dim/blur sliders!
const bgImageCache: Record<BgSlotName, string | null | undefined> = {
  call: undefined,
  chat: undefined,
};

function loadBgImage(slot: BgSlotName): string | null {
  if (bgImageCache[slot] !== undefined) {
    return bgImageCache[slot] ?? null;
  }
  try {
    const raw = localStorage.getItem(BG_IMG_KEYS[slot]);
    const valid = isValidWallpaperUrl(raw) ? raw : null;
    bgImageCache[slot] = valid;
    return valid;
  } catch {
    bgImageCache[slot] = null;
    return null;
  }
}

function saveBgImage(slot: BgSlotName, dataUrl: string | null): boolean {
  try {
    if (!dataUrl) {
      localStorage.removeItem(BG_IMG_KEYS[slot]);
      bgImageCache[slot] = null;
    } else {
      localStorage.setItem(BG_IMG_KEYS[slot], dataUrl);
      bgImageCache[slot] = isValidWallpaperUrl(dataUrl) ? dataUrl : null;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeSlotCfg(
  raw: unknown,
  def: BackgroundSlotConfig
): BackgroundSlotConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawMode = obj.mode;
  const mode: BgMode =
    rawMode === 'theme' || rawMode === 'color' || rawMode === 'gradient' || rawMode === 'image'
      ? rawMode
      : def.mode;
  const dimNum = Number(obj.dim);
  const blurNum = Number(obj.blur);
  return {
    mode,
    color: normalizeHex(obj.color, def.color),
    grad1: normalizeHex(obj.grad1, def.grad1),
    grad2: normalizeHex(obj.grad2, def.grad2),
    dim: Math.max(0, Math.min(88, Number.isFinite(dimNum) ? dimNum : def.dim)),
    blur: Math.max(0, Math.min(20, Number.isFinite(blurNum) ? blurNum : def.blur)),
  };
}

export function loadThemeState(): ThemeState {
  const def = createDefaultTheme();
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(THEME_STORAGE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') {
      localStorage.setItem(THEME_OLED_MIGRATION_KEY, '1');
      localStorage.setItem(THEME_STUDIO_ACCENT_MIGRATION_KEY, '1');
      return def;
    }
    const raw = parsed as Record<string, unknown>;

    if (localStorage.getItem(THEME_OLED_MIGRATION_KEY) !== '1') {
      localStorage.setItem(THEME_OLED_MIGRATION_KEY, '1');
      localStorage.setItem(THEME_STUDIO_ACCENT_MIGRATION_KEY, '1');
      if (raw.preset === 'dark-pro') {
        const migrated: ThemeState = {
          ...def,
          callBg: sanitizeSlotCfg(raw.callBg, def.callBg),
          chatBg: sanitizeSlotCfg(raw.chatBg, def.chatBg),
        };
        saveThemeState(migrated);
        return migrated;
      }
    }

    if (localStorage.getItem(THEME_STUDIO_ACCENT_MIGRATION_KEY) !== '1') {
      localStorage.setItem(THEME_STUDIO_ACCENT_MIGRATION_KEY, '1');
      const rawAccent = typeof raw.accent === 'string' ? raw.accent.trim().toLowerCase() : '';
      if (
        raw.preset === 'oled' &&
        (rawAccent === '#f4f5f7' || rawAccent === '#6366f1' || rawAccent === '#5865f2')
      ) {
        const migrated: ThemeState = {
          ...def,
          callBg: sanitizeSlotCfg(raw.callBg, def.callBg),
          chatBg: sanitizeSlotCfg(raw.chatBg, def.chatBg),
        };
        saveThemeState(migrated);
        return migrated;
      }
      if (
        (raw.preset === 'dark-pro' && (rawAccent === '#e4e7ef' || rawAccent === '#5865f2')) ||
        (raw.preset === 'graphite' && (rawAccent === '#e2e8f0' || rawAccent === '#818cf8')) ||
        (raw.preset === 'light' && (rawAccent === '#111827' || rawAccent === '#4f46e5'))
      ) {
        const presetMatch = THEME_PRESETS.find((p) => p.id === raw.preset);
        if (presetMatch) {
          const migrated: ThemeState = {
            preset: presetMatch.id,
            bg: presetMatch.bg,
            surface: presetMatch.surface,
            text: presetMatch.text,
            accent: presetMatch.accent,
            border: presetMatch.border,
            callBg: sanitizeSlotCfg(raw.callBg, def.callBg),
            chatBg: sanitizeSlotCfg(raw.chatBg, def.chatBg),
          };
          saveThemeState(migrated);
          return migrated;
        }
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

export function saveThemeState(theme: ThemeState): boolean {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(theme));
    return true;
  } catch {
    return false;
  }
}

export function applyPerformanceMode(lowPerf: boolean): void {
  document.documentElement.dataset.perfMode = lowPerf ? 'low' : 'high';
  if (typeof document !== 'undefined' && document.body?.classList) {
    document.body.classList.toggle('perf-mode', lowPerf);
  }
}

export function bindWindowVisibilityPause(): () => void {
  const sync = (): void => {
    document.documentElement.dataset.windowHidden = document.hidden ? '1' : '0';
  };
  sync();
  document.addEventListener('visibilitychange', sync);
  return () => document.removeEventListener('visibilitychange', sync);
}

// Per-root CSS custom property diff cache: avoids redundant documentElement.style.setProperty
// style invalidations while dragging color/dim/blur sliders or re-syncing themes.
interface RootCssCache {
  props: Map<string, string>;
  paletteKey: string;
  themeTone: string;
  themeSwitchGen: number;
  metaThemeEl: Element | null;
  metaThemeColor: string;
  callStageEl: HTMLElement | null;
  chatStageEl: HTMLElement | null;
}

const rootCssCaches = new WeakMap<HTMLElement, RootCssCache>();

function getRootCssCache(root: HTMLElement): RootCssCache {
  let cache = rootCssCaches.get(root);
  if (!cache) {
    cache = {
      props: new Map(),
      paletteKey: '',
      themeTone: '',
      themeSwitchGen: 0,
      metaThemeEl: null,
      metaThemeColor: '',
      callStageEl: null,
      chatStageEl: null,
    };
    rootCssCaches.set(root, cache);
  }
  return cache;
}

function setCssPropDiff(
  root: HTMLElement,
  cache: RootCssCache,
  name: string,
  value: string
): void {
  if (cache.props.get(name) === value) return;
  cache.props.set(name, value);
  root.style.setProperty(name, value);
}

function applyBackgroundSlot(
  root: HTMLElement,
  cache: RootCssCache,
  prefix: BgSlotName,
  cfg: BackgroundSlotConfig,
  imageDataUrl: string | null,
  stageEl: HTMLElement | null
): void {
  let visible = '0';
  let bgColor = 'transparent';
  let bgImage = 'none';

  if (cfg.mode === 'color') {
    visible = '1';
    bgColor = cfg.color;
  } else if (cfg.mode === 'gradient') {
    visible = '1';
    bgImage = `linear-gradient(135deg, ${cfg.grad1} 0%, ${cfg.grad2} 100%)`;
  } else if (cfg.mode === 'image' && imageDataUrl !== null) {
    // `loadBgImage()` already validated & cached the data URL (avoids re-running a 1.4 MB regex per frame)
    visible = '1';
    bgImage = `url("${imageDataUrl}")`;
  }

  const dim = visible === '1' ? (cfg.dim / 100).toFixed(2) : '0';
  const blur = visible === '1' ? `${cfg.blur}px` : '0px';

  setCssPropDiff(root, cache, `--${prefix}-bg-visible`, visible);
  setCssPropDiff(root, cache, `--${prefix}-bg-color`, bgColor);
  setCssPropDiff(root, cache, `--${prefix}-bg-image`, bgImage);
  setCssPropDiff(root, cache, `--${prefix}-bg-dim`, dim);
  setCssPropDiff(root, cache, `--${prefix}-bg-blur`, blur);

  if (stageEl) {
    const wantCustom = visible === '1';
    if (
      typeof stageEl.classList.contains !== 'function' ||
      stageEl.classList.contains('has-custom-bg') !== wantCustom
    ) {
      stageEl.classList.toggle('has-custom-bg', wantCustom);
    }
  }
}

export function applyThemeToDocument(theme: ThemeState): void {
  const root = document.documentElement;
  const cache = getRootCssCache(root);
  const paletteKey = `${theme.bg}|${theme.surface}|${theme.text}|${theme.accent}|${theme.border}`;

  if (cache.paletteKey !== paletteKey) {
    cache.paletteKey = paletteKey;
    const lightTone = isLightHex(theme.surface);
    const nextTone = lightTone ? 'light' : 'dark';
    const prevTone = cache.themeTone;
    const toneChanged = Boolean(prevTone && prevTone !== nextTone);

    if (toneChanged && root.classList && typeof root.classList.add === 'function') {
      cache.themeSwitchGen += 1;
      root.classList.add('theme-switching');
    }

    if (cache.themeTone !== nextTone) {
      cache.themeTone = nextTone;
      root.dataset.themeTone = nextTone;
      if (root.style) {
        root.style.colorScheme = nextTone;
      }
    }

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

    const accentHover =
      theme.accent === '#0071e3'
        ? '#0a7cf0'
        : isLightHex(theme.accent)
          ? mixHex(theme.accent, '#000000', 0.14)
          : mixHex(theme.accent, '#ffffff', 0.1);

    const borderOpacity = lightTone ? 0.1 : 0.085;
    const borderStrongOpacity = lightTone ? 0.17 : 0.155;

    // Subtle lifted glass tints so OLED #000000 and colored dark presets exhibit true depth
    // while Light mode nested surfaces separate cleanly inside white modal sheets.
    const glassBase = lightTone ? surface2 : mixHex(surface2, '#ffffff', 0.045);
    const glassStrongBase = lightTone ? surface2 : mixHex(surface1, '#ffffff', 0.04);
    const glassSubtleBase = lightTone
      ? mixHex(surface2, theme.bg, 0.55)
      : mixHex(surface2, '#ffffff', 0.028);
    const glassElevatedBase = lightTone ? surface2 : mixHex(surface2, '#ffffff', 0.072);

    const contrastBg = lightTone ? theme.bg : glassBase;
    const accentText = ensureContrastText(theme.accent, contrastBg, lightTone, 5.2);
    const accentInk = contrastRatio('#ffffff', theme.accent) >= 3.6 ? '#ffffff' : '#060a14';
    const textBody = mixHex(theme.text, theme.bg, lightTone ? 0.08 : 0.06);

    setCssPropDiff(root, cache, '--bg', theme.bg);
    setCssPropDiff(root, cache, '--surface-1', surface1);
    setCssPropDiff(root, cache, '--surface-2', surface2);
    setCssPropDiff(root, cache, '--surface-3', surface3);
    setCssPropDiff(root, cache, '--surface-4', surface4);
    setCssPropDiff(root, cache, '--input-bg', inputBg);

    // Apple visionOS / macOS Tahoe Crystal Liquid Glass adaptive material tokens
    setCssPropDiff(
      root,
      cache,
      '--glass-bg',
      hexAlpha(glassBase, lightTone ? 0.68 : 0.62)
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-bg-strong',
      hexAlpha(glassStrongBase, lightTone ? 0.78 : 0.72)
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-bg-subtle',
      hexAlpha(glassSubtleBase, lightTone ? 0.68 : 0.48)
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-bg-elevated',
      hexAlpha(glassElevatedBase, lightTone ? 0.84 : 0.78)
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-well-soft',
      lightTone ? 'rgba(15, 23, 42, 0.032)' : 'rgba(255, 255, 255, 0.036)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-inset',
      lightTone ? 'rgba(15, 23, 42, 0.044)' : 'rgba(0, 0, 0, 0.42)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-border',
      hexAlpha(theme.border, lightTone ? 0.095 : 0.105)
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-border-strong',
      hexAlpha(theme.border, lightTone ? 0.165 : 0.185)
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-specular',
      lightTone ? 'rgba(255, 255, 255, 0.92)' : 'rgba(255, 255, 255, 0.16)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-specular-strong',
      lightTone ? 'rgba(255, 255, 255, 0.98)' : 'rgba(255, 255, 255, 0.28)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-rim-inner',
      lightTone ? 'rgba(255, 255, 255, 0.56)' : 'rgba(255, 255, 255, 0.052)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-rim-bottom',
      lightTone ? 'rgba(15, 23, 42, 0.055)' : 'rgba(255, 255, 255, 0.04)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-sheen-top',
      lightTone ? 'rgba(255, 255, 255, 0.64)' : 'rgba(255, 255, 255, 0.068)'
    );
    setCssPropDiff(
      root,
      cache,
      '--glass-scrim',
      lightTone ? 'rgba(15, 23, 42, 0.28)' : 'rgba(0, 0, 0, 0.68)'
    );

    // Typography & WCAG AA+ semantic contrast tokens
    setCssPropDiff(root, cache, '--text', theme.text);
    setCssPropDiff(root, cache, '--text-body', textBody);
    setCssPropDiff(root, cache, '--text-secondary', hexAlpha(theme.text, lightTone ? 0.82 : 0.76));
    setCssPropDiff(root, cache, '--text-muted', hexAlpha(theme.text, lightTone ? 0.68 : 0.62));

    setCssPropDiff(root, cache, '--accent', theme.accent);
    setCssPropDiff(root, cache, '--accent-hover', accentHover);
    setCssPropDiff(root, cache, '--accent-soft', hexAlpha(theme.accent, lightTone ? 0.12 : 0.16));
    setCssPropDiff(root, cache, '--accent-border', hexAlpha(theme.accent, lightTone ? 0.34 : 0.42));
    setCssPropDiff(root, cache, '--accent-glow', hexAlpha(theme.accent, lightTone ? 0.22 : 0.3));
    setCssPropDiff(root, cache, '--accent-text', accentText);
    setCssPropDiff(root, cache, '--accent-ink', accentInk);

    setCssPropDiff(root, cache, '--success-text', lightTone ? '#166534' : '#6ee7a8');
    setCssPropDiff(
      root,
      cache,
      '--success-soft',
      lightTone ? 'rgba(22, 163, 74, 0.11)' : 'rgba(35, 165, 90, 0.15)'
    );
    setCssPropDiff(
      root,
      cache,
      '--success-border',
      lightTone ? 'rgba(22, 163, 74, 0.28)' : 'rgba(35, 165, 90, 0.34)'
    );

    setCssPropDiff(root, cache, '--danger-text', lightTone ? '#b91c1c' : '#ff8a8f');
    setCssPropDiff(
      root,
      cache,
      '--danger-soft',
      lightTone ? 'rgba(220, 38, 38, 0.1)' : 'rgba(229, 72, 77, 0.16)'
    );
    setCssPropDiff(
      root,
      cache,
      '--danger-border',
      lightTone ? 'rgba(220, 38, 38, 0.28)' : 'rgba(229, 72, 77, 0.38)'
    );

    setCssPropDiff(root, cache, '--warning-text', lightTone ? '#92400e' : '#fcd34d');
    setCssPropDiff(
      root,
      cache,
      '--warning-soft',
      lightTone ? 'rgba(217, 119, 6, 0.1)' : 'rgba(240, 178, 50, 0.12)'
    );
    setCssPropDiff(
      root,
      cache,
      '--warning-border',
      lightTone ? 'rgba(217, 119, 6, 0.3)' : 'rgba(240, 178, 50, 0.34)'
    );

    // Interactive fills & tactile control surfaces
    setCssPropDiff(
      root,
      cache,
      '--hover-fill',
      lightTone ? 'rgba(15, 23, 42, 0.048)' : 'rgba(255, 255, 255, 0.055)'
    );
    setCssPropDiff(
      root,
      cache,
      '--active-fill',
      lightTone ? 'rgba(15, 23, 42, 0.088)' : 'rgba(255, 255, 255, 0.105)'
    );
    setCssPropDiff(
      root,
      cache,
      '--control-bg',
      lightTone ? 'rgba(15, 23, 42, 0.045)' : 'rgba(255, 255, 255, 0.065)'
    );
    setCssPropDiff(
      root,
      cache,
      '--control-bg-hover',
      lightTone ? 'rgba(15, 23, 42, 0.085)' : 'rgba(255, 255, 255, 0.115)'
    );
    setCssPropDiff(
      root,
      cache,
      '--seg-active-top',
      lightTone ? '#ffffff' : 'rgba(255, 255, 255, 0.12)'
    );
    setCssPropDiff(
      root,
      cache,
      '--seg-active-bg',
      lightTone ? '#ffffff' : 'rgba(255, 255, 255, 0.115)'
    );
    setCssPropDiff(
      root,
      cache,
      '--seg-active-shadow',
      lightTone
        ? '0 1px 2px rgba(15, 23, 42, 0.08), 0 2px 6px -1px rgba(15, 23, 42, 0.06)'
        : '0 1px 3px rgba(0, 0, 0, 0.28)'
    );
    setCssPropDiff(
      root,
      cache,
      '--inset-shadow-color',
      lightTone ? 'rgba(15, 23, 42, 0.05)' : 'rgba(0, 0, 0, 0.34)'
    );
    setCssPropDiff(
      root,
      cache,
      '--topbar-bottom-shadow',
      lightTone ? '0 1px 0 rgba(15, 23, 42, 0.04)' : 'inset 0 -1px 0 rgba(0, 0, 0, 0.32)'
    );

    setCssPropDiff(root, cache, '--border', hexAlpha(theme.border, borderOpacity));
    setCssPropDiff(root, cache, '--border-strong', hexAlpha(theme.border, borderStrongOpacity));
    setCssPropDiff(
      root,
      cache,
      '--inner-glow',
      lightTone ? 'inset 0 1px 0 rgba(255, 255, 255, 0.86)' : 'inset 0 1px 0 rgba(255, 255, 255, 0.11)'
    );

    // Layered optical contact + ambient depth shadows (silky slate in Light, obsidian in Dark)
    setCssPropDiff(
      root,
      cache,
      '--shadow-card-subtle',
      lightTone
        ? '0 1px 2px rgba(15, 23, 42, 0.035), 0 4px 14px -4px rgba(15, 23, 42, 0.06)'
        : '0 1px 2px rgba(0, 0, 0, 0.36), 0 8px 20px -6px rgba(0, 0, 0, 0.48)'
    );
    setCssPropDiff(
      root,
      cache,
      '--shadow-card',
      lightTone
        ? '0 1px 2px rgba(15, 23, 42, 0.045), 0 10px 26px -6px rgba(15, 23, 42, 0.095)'
        : '0 2px 4px rgba(0, 0, 0, 0.44), 0 14px 34px -8px rgba(0, 0, 0, 0.62)'
    );
    setCssPropDiff(
      root,
      cache,
      '--shadow-float',
      lightTone
        ? '0 2px 10px rgba(15, 23, 42, 0.065), 0 16px 38px -8px rgba(15, 23, 42, 0.135)'
        : '0 4px 14px rgba(0, 0, 0, 0.48), 0 20px 46px -10px rgba(0, 0, 0, 0.76)'
    );
    setCssPropDiff(
      root,
      cache,
      '--shadow-modal',
      lightTone
        ? '0 6px 20px rgba(15, 23, 42, 0.08), 0 32px 72px -14px rgba(15, 23, 42, 0.18)'
        : '0 10px 28px rgba(0, 0, 0, 0.6), 0 36px 84px -14px rgba(0, 0, 0, 0.88)'
    );
    setCssPropDiff(
      root,
      cache,
      '--shadow-drawer',
      lightTone ? '-8px 0 26px rgba(15, 23, 42, 0.07)' : '-10px 0 32px rgba(0, 0, 0, 0.45)'
    );

    if (cache.metaThemeColor !== theme.bg) {
      if (!cache.metaThemeEl || (cache.metaThemeEl as Node).isConnected === false) {
        cache.metaThemeEl = document.querySelector('meta[name="theme-color"]');
      }
      if (cache.metaThemeEl) {
        cache.metaThemeEl.setAttribute('content', theme.bg);
        cache.metaThemeColor = theme.bg;
      }
    }

    if (toneChanged && root.classList && typeof root.classList.remove === 'function') {
      const switchGen = cache.themeSwitchGen;
      void root.offsetWidth;
      const clearSwitching = (): void => {
        if (cache.themeSwitchGen === switchGen) {
          root.classList.remove('theme-switching');
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          requestAnimationFrame(clearSwitching);
        });
      } else {
        clearSwitching();
      }
    }
  }

  if (!cache.callStageEl || cache.callStageEl.isConnected === false) {
    cache.callStageEl = document.getElementById('voice-stage');
  }
  if (!cache.chatStageEl || cache.chatStageEl.isConnected === false) {
    cache.chatStageEl = document.getElementById('chat-stage');
  }

  applyBackgroundSlot(
    root,
    cache,
    'call',
    theme.callBg,
    theme.callBg.mode === 'image' ? loadBgImage('call') : null,
    cache.callStageEl
  );
  applyBackgroundSlot(
    root,
    cache,
    'chat',
    theme.chatBg,
    theme.chatBg.mode === 'image' ? loadBgImage('chat') : null,
    cache.chatStageEl
  );
}

interface SlotDomRefs {
  key: 'callBg' | 'chatBg';
  modeGroup: HTMLElement | null;
  colorPane: HTMLElement | null;
  colorInput: HTMLInputElement | null;
  colorHex: HTMLElement | null;
  gradPane: HTMLElement | null;
  gradPresets: HTMLElement | null;
  grad1: HTMLInputElement | null;
  grad1Hex: HTMLElement | null;
  grad2: HTMLInputElement | null;
  grad2Hex: HTMLElement | null;
  imgPane: HTMLElement | null;
  thumb: HTMLElement | null;
  btnPick: HTMLButtonElement | null;
  btnClear: HTMLButtonElement | null;
  fileInput: HTMLInputElement | null;
  fxPane: HTMLElement | null;
  dimInput: HTMLInputElement | null;
  dimVal: HTMLElement | null;
  blurInput: HTMLInputElement | null;
  blurVal: HTMLElement | null;
  maxDim: number;
}

export function initThemeStudio({ onToast }: ThemeStudioOptions = {}): ThemeStudioHandle {
  let theme = loadThemeState();
  applyThemeToDocument(theme);

  const byId = <T extends HTMLElement>(id: string): T | null =>
    document.getElementById(id) as T | null;

  const presetGrid = byId<HTMLElement>('theme-preset-grid');
  const accentSwatches = byId<HTMLElement>('theme-accent-swatches');
  const btnReset = byId<HTMLButtonElement>('btn-theme-reset');

  const colorAccent = byId<HTMLInputElement>('theme-color-accent');
  const colorBg = byId<HTMLInputElement>('theme-color-bg');
  const colorBgHex = byId<HTMLElement>('theme-color-bg-hex');
  const colorSurface = byId<HTMLInputElement>('theme-color-surface');
  const colorSurfaceHex = byId<HTMLElement>('theme-color-surface-hex');
  const colorText = byId<HTMLInputElement>('theme-color-text');
  const colorTextHex = byId<HTMLElement>('theme-color-text-hex');
  const colorBorder = byId<HTMLInputElement>('theme-color-border');
  const colorBorderHex = byId<HTMLElement>('theme-color-border-hex');

  const slots: Record<BgSlotName, SlotDomRefs> = {
    call: {
      key: 'callBg',
      modeGroup: byId('call-bg-mode-group'),
      colorPane: byId('call-bg-color-pane'),
      colorInput: byId('call-bg-color'),
      colorHex: byId('call-bg-color-hex'),
      gradPane: byId('call-bg-gradient-pane'),
      gradPresets: byId('call-bg-grad-presets'),
      grad1: byId('call-bg-grad-1'),
      grad1Hex: byId('call-bg-grad-1-hex'),
      grad2: byId('call-bg-grad-2'),
      grad2Hex: byId('call-bg-grad-2-hex'),
      imgPane: byId('call-bg-image-pane'),
      thumb: byId('call-bg-thumb'),
      btnPick: byId('btn-call-bg-pick'),
      btnClear: byId('btn-call-bg-clear'),
      fileInput: byId('call-bg-file'),
      fxPane: byId('call-bg-fx-pane'),
      dimInput: byId('call-bg-dim'),
      dimVal: byId('call-bg-dim-val'),
      blurInput: byId('call-bg-blur'),
      blurVal: byId('call-bg-blur-val'),
      maxDim: 85,
    },
    chat: {
      key: 'chatBg',
      modeGroup: byId('chat-bg-mode-group'),
      colorPane: byId('chat-bg-color-pane'),
      colorInput: byId('chat-bg-color'),
      colorHex: byId('chat-bg-color-hex'),
      gradPane: byId('chat-bg-gradient-pane'),
      gradPresets: byId('chat-bg-grad-presets'),
      grad1: byId('chat-bg-grad-1'),
      grad1Hex: byId('chat-bg-grad-1-hex'),
      grad2: byId('chat-bg-grad-2'),
      grad2Hex: byId('chat-bg-grad-2-hex'),
      imgPane: byId('chat-bg-image-pane'),
      thumb: byId('chat-bg-thumb'),
      btnPick: byId('btn-chat-bg-pick'),
      btnClear: byId('btn-chat-bg-clear'),
      fileInput: byId('chat-bg-file'),
      fxPane: byId('chat-bg-fx-pane'),
      dimInput: byId('chat-bg-dim'),
      dimVal: byId('chat-bg-dim-val'),
      blurInput: byId('chat-bg-blur'),
      blurVal: byId('chat-bg-blur-val'),
      maxDim: 88,
    },
  };

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let presetButtonsBuilt = false;
  let accentSwatchesBuilt = false;
  const wallpaperRequest = { call: 0, chat: 0 };

  function flushPendingSave(): void {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      saveThemeState(theme);
    }
  }

  function commit(debounceSave = false): void {
    if (debounceSave) {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveThemeState(theme);
      }, 150);
    } else {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      saveThemeState(theme);
    }
    applyThemeToDocument(theme);
    syncUi();
  }

  function renderPresetButtons(): void {
    if (!presetGrid) return;
    if (!presetButtonsBuilt) {
      presetGrid.innerHTML = THEME_PRESETS.map((p) => {
        const previewLight = isLightHex(p.surface);
        const rimColor = hexAlpha(p.border, previewLight ? 0.16 : 0.18);
        const barColor = previewLight
          ? mixHex(p.surface, p.bg, 0.45)
          : mixHex(p.surface, '#ffffff', 0.055);
        return `
        <button type="button" class="theme-preset-btn ${theme.preset === p.id ? 'active' : ''}" data-theme-preset="${p.id}">
          <span class="theme-mini-window" style="background:${p.bg};border-color:${rimColor}" aria-hidden="true">
            <span class="theme-mini-bar" style="background:${barColor};border-bottom-color:${rimColor}"></span>
            <span class="theme-mini-body" style="background:${p.surface};border-color:${rimColor}">
              <span class="theme-mini-accent" style="background:${p.accent}"></span>
            </span>
          </span>
          <span>${p.name}</span>
        </button>
      `;
      }).join('');
      presetButtonsBuilt = true;
      return;
    }
    presetGrid.querySelectorAll<HTMLElement>('[data-theme-preset]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themePreset === theme.preset);
    });
  }

  function renderAccentSwatches(): void {
    if (!accentSwatches) return;
    if (!accentSwatchesBuilt) {
      accentSwatches.innerHTML = ACCENT_SWATCHES.map(
        (c) =>
          `<button type="button" class="swatch ${theme.accent === c ? 'selected' : ''}" data-theme-accent="${c}" style="background-color:${c}" aria-label="Cor de destaque ${c}"></button>`
      ).join('');
      accentSwatchesBuilt = true;
      return;
    }
    accentSwatches.querySelectorAll<HTMLElement>('[data-theme-accent]').forEach((btn) => {
      btn.classList.toggle('selected', btn.dataset.themeAccent === theme.accent);
    });
  }

  function renderGradSwatches(container: HTMLElement | null): void {
    if (!container) return;
    container.innerHTML = GRADIENT_PRESETS.map(
      (g, idx) =>
        `<button type="button" class="grad-swatch" data-grad-idx="${idx}" title="${g.name}" aria-label="${g.name}" style="background:linear-gradient(135deg, ${g.c1}, ${g.c2})"></button>`
    ).join('');
  }

  function syncSlotUi(slotName: BgSlotName): void {
    const s = slots[slotName];
    const cfg = theme[s.key];
    const imgUrl = loadBgImage(slotName);

    s.modeGroup?.querySelectorAll<HTMLElement>('[data-bg-mode]').forEach((b) => {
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

  function syncUi(): void {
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

  renderGradSwatches(slots.call.gradPresets);
  renderGradSwatches(slots.chat.gradPresets);
  syncUi();

  const ac = new AbortController();
  const sig: AddEventListenerOptions = { signal: ac.signal };

  presetGrid?.addEventListener(
    'click',
    (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest<HTMLElement>('[data-theme-preset]');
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
    },
    sig
  );

  accentSwatches?.addEventListener(
    'click',
    (e) => {
      const target = e.target as HTMLElement | null;
      const btn = target?.closest<HTMLElement>('[data-theme-accent]');
      if (!btn) return;
      theme.accent = normalizeHex(btn.dataset.themeAccent, theme.accent);
      theme.preset = 'custom';
      commit();
    },
    sig
  );

  const bindColor = (
    el: HTMLInputElement | null,
    key: 'accent' | 'bg' | 'surface' | 'text' | 'border'
  ): void => {
    el?.addEventListener(
      'input',
      () => {
        theme[key] = normalizeHex(el.value, theme[key]);
        theme.preset = 'custom';
        commit(true);
      },
      sig
    );
    el?.addEventListener('change', flushPendingSave, sig);
  };
  bindColor(colorAccent, 'accent');
  bindColor(colorBg, 'bg');
  bindColor(colorSurface, 'surface');
  bindColor(colorText, 'text');
  bindColor(colorBorder, 'border');

  for (const slotName of ['call', 'chat'] as const) {
    const s = slots[slotName];
    s.modeGroup?.addEventListener(
      'click',
      (e) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest<HTMLElement>('[data-bg-mode]');
        if (!btn) return;
        const m = btn.dataset.bgMode;
        if (m === 'theme' || m === 'color' || m === 'gradient' || m === 'image') {
          wallpaperRequest[slotName]++;
          theme[s.key].mode = m;
          commit();
        }
      },
      sig
    );

    s.colorInput?.addEventListener(
      'input',
      () => {
        if (!s.colorInput) return;
        wallpaperRequest[slotName]++;
        theme[s.key].mode = 'color';
        theme[s.key].color = normalizeHex(s.colorInput.value, theme[s.key].color);
        commit();
      },
      sig
    );

    s.gradPresets?.addEventListener(
      'click',
      (e) => {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest<HTMLElement>('[data-grad-idx]');
        if (!btn) return;
        const g = GRADIENT_PRESETS[Number(btn.dataset.gradIdx)];
        if (!g) return;
        wallpaperRequest[slotName]++;
        theme[s.key].mode = 'gradient';
        theme[s.key].grad1 = g.c1;
        theme[s.key].grad2 = g.c2;
        commit();
      },
      sig
    );

    s.grad1?.addEventListener(
      'input',
      () => {
        if (!s.grad1) return;
        wallpaperRequest[slotName]++;
        theme[s.key].mode = 'gradient';
        theme[s.key].grad1 = normalizeHex(s.grad1.value, theme[s.key].grad1);
        commit();
      },
      sig
    );

    s.grad2?.addEventListener(
      'input',
      () => {
        if (!s.grad2) return;
        wallpaperRequest[slotName]++;
        theme[s.key].mode = 'gradient';
        theme[s.key].grad2 = normalizeHex(s.grad2.value, theme[s.key].grad2);
        commit();
      },
      sig
    );

    s.btnPick?.addEventListener('click', () => s.fileInput?.click(), sig);
    s.fileInput?.addEventListener(
      'change',
      async () => {
        if (!s.fileInput) return;
        const file = s.fileInput.files?.[0];
        s.fileInput.value = '';
        if (!file) return;
        const request = ++wallpaperRequest[slotName];
        const current = () => !ac.signal.aborted && request === wallpaperRequest[slotName];
        if (!file.type.startsWith('image/')) {
          onToast?.('Escolha uma imagem válida (PNG, JPG ou WebP).', 'warn');
          return;
        }
        try {
          const dataUrl = await compressWallpaperFile(file);
          if (!current()) return;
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
          if (!current()) return;
          const msg = err instanceof Error ? err.message : 'Não foi possível aplicar esta imagem.';
          onToast?.(msg, 'err');
        }
      },
      sig
    );

    s.btnClear?.addEventListener(
      'click',
      () => {
        wallpaperRequest[slotName]++;
        if (!saveBgImage(slotName, null)) {
          onToast?.('Não foi possível remover a imagem salva.', 'err');
          return;
        }
        if (theme[s.key].mode === 'image') theme[s.key].mode = 'theme';
        commit();
        onToast?.('Imagem de fundo removida.', 'info');
      },
      sig
    );

    s.dimInput?.addEventListener(
      'input',
      () => {
        if (!s.dimInput) return;
        theme[s.key].dim = Math.max(0, Math.min(s.maxDim, Number(s.dimInput.value) || 0));
        commit(true);
      },
      sig
    );
    s.dimInput?.addEventListener('change', flushPendingSave, sig);

    s.blurInput?.addEventListener(
      'input',
      () => {
        if (!s.blurInput) return;
        theme[s.key].blur = Math.max(0, Math.min(20, Number(s.blurInput.value) || 0));
        commit(true);
      },
      sig
    );
    s.blurInput?.addEventListener('change', flushPendingSave, sig);
  }

  btnReset?.addEventListener(
    'click',
    () => {
      wallpaperRequest.call++;
      wallpaperRequest.chat++;
      const callCleared = saveBgImage('call', null);
      const chatCleared = saveBgImage('chat', null);
      theme = createDefaultTheme();
      commit();
      if (!callCleared || !chatCleared) {
        onToast?.('Tema redefinido. Não foi possível remover todas as imagens salvas.', 'warn');
        return;
      }
      onToast?.('Tema e planos de fundo restaurados para o padrão OLED Puro.', 'info');
    },
    sig
  );

  return {
    getTheme: () => theme,
    syncUi,
    destroy: () => {
      flushPendingSave();
      ac.abort();
    },
  };
}
