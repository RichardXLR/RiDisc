// Storage, device detection, formatting, safety sanitizers, and modal focus accessibility helpers.

import {
  AVATAR_COLORS,
  DESKTOP_SCREEN_PRESETS,
  MAX_NAME_LEN,
  SCREEN_PRESETS,
  formatBitrate,
  isValidAvatarUrl,
  type AdaptiveQualityState,
  type ScreenPresetConfig,
} from '@ridisc/core';
import { isValidColor, type RoomAdmissionGrant } from '@ridisc/protocol';

export const SESSION_ROOM_KEY = 'ridisc_session_room';
export const DEFAULT_SAFE_COLOR = AVATAR_COLORS[0] ?? '#5865f2';

export function sanitizeSafeColor(raw: unknown, fallback = DEFAULT_SAFE_COLOR): string {
  return isValidColor(raw) ? raw : fallback;
}

export function sanitizeSafeName(raw: unknown, fallback = 'Participante'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LEN);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function sanitizeSafeAvatar(raw: unknown): string | null {
  return isValidAvatarUrl(raw) ? raw : null;
}

export function resolveScreenPresetKey(rawKey?: string | null, allowDesktop = false): string {
  const presets = allowDesktop ? DESKTOP_SCREEN_PRESETS : SCREEN_PRESETS;
  if (rawKey && Object.prototype.hasOwnProperty.call(presets, rawKey)) {
    return rawKey;
  }
  if (Object.prototype.hasOwnProperty.call(presets, 'fast')) {
    return 'fast';
  }
  return Object.keys(presets)[0] ?? 'fast';
}

export function getScreenPresetConfig(
  rawKey?: string | null,
  allowDesktop = false
): ScreenPresetConfig {
  const presets = allowDesktop ? DESKTOP_SCREEN_PRESETS : SCREEN_PRESETS;
  const key = resolveScreenPresetKey(rawKey, allowDesktop);
  return presets[key] ?? presets.fast ?? Object.values(presets)[0]!;
}

export function formatAdaptiveQualityState(q: AdaptiveQualityState | null | undefined): string {
  if (!q) return 'Automático (sem vídeo)';
  const scalePct = Math.round((1 / Math.max(1, q.videoScale || 1)) * 100);
  const bitrateStr = formatBitrate(q.maxVideoKbps);
  return `${scalePct}% · ${bitrateStr}${q.degraded ? ' (adaptado)' : ''}`;
}

export interface SavedSessionRoom {
  password: string;
  roomName?: string;
  role: 'owner' | 'guest';
  roomSessionId: string;
  roomSessionKeyHex: string;
  ownerPeerId: string;
  ownerPublicKeyHex: string;
  admissionGrant: RoomAdmissionGrant;
}

export function saveSessionRoom(data: SavedSessionRoom): void {
  try {
    sessionStorage.setItem(SESSION_ROOM_KEY, JSON.stringify(data));
  } catch {
    // ignore storage restrictions
  }
}

export function loadSessionRoom(): SavedSessionRoom | null {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(SESSION_ROOM_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Partial<SavedSessionRoom>;
    if (
      typeof obj.password !== 'string' ||
      obj.password.trim().length < 3 ||
      (obj.role !== 'owner' && obj.role !== 'guest') ||
      typeof obj.roomSessionId !== 'string' ||
      obj.roomSessionId.length < 16 ||
      typeof obj.roomSessionKeyHex !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(obj.roomSessionKeyHex) ||
      typeof obj.ownerPeerId !== 'string' ||
      !obj.ownerPeerId ||
      typeof obj.ownerPublicKeyHex !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(obj.ownerPublicKeyHex) ||
      !obj.admissionGrant ||
      typeof obj.admissionGrant !== 'object'
    ) {
      return null;
    }
    return {
      password: obj.password,
      roomName:
        typeof obj.roomName === 'string' && obj.roomName.trim()
          ? obj.roomName.trim()
          : undefined,
      role: obj.role,
      roomSessionId: obj.roomSessionId,
      roomSessionKeyHex: obj.roomSessionKeyHex.toLowerCase(),
      ownerPeerId: obj.ownerPeerId,
      ownerPublicKeyHex: obj.ownerPublicKeyHex.toLowerCase(),
      admissionGrant: obj.admissionGrant,
    };
  } catch {
    // ignore
  }
  return null;
}

export function clearSessionRoom(): void {
  try {
    sessionStorage.removeItem(SESSION_ROOM_KEY);
  } catch {
    // ignore
  }
}

export function loadStorage(key: string, fallback: string | null = null): string | null {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

export function saveStorage(key: string, val: string | null | undefined): boolean {
  try {
    if (val === null || val === undefined) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, String(val));
    }
    return true;
  } catch {
    return false;
  }
}

const pendingStorageWrites = new Map<
  string,
  { val: string | null | undefined; timer: ReturnType<typeof setTimeout> }
>();

export function scheduleSaveStorage(
  key: string,
  val: string | null | undefined,
  delayMs = 180
): void {
  const prev = pendingStorageWrites.get(key);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    pendingStorageWrites.delete(key);
    saveStorage(key, val);
  }, delayMs);
  pendingStorageWrites.set(key, { val, timer });
}

export function flushScheduledStorage(key?: string): void {
  if (key !== undefined) {
    const entry = pendingStorageWrites.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingStorageWrites.delete(key);
    saveStorage(key, entry.val);
    return;
  }
  if (pendingStorageWrites.size === 0) return;
  for (const [k, entry] of pendingStorageWrites) {
    clearTimeout(entry.timer);
    saveStorage(k, entry.val);
  }
  pendingStorageWrites.clear();
}

export function cancelScheduledStorage(key?: string): void {
  if (key !== undefined) {
    const entry = pendingStorageWrites.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingStorageWrites.delete(key);
    return;
  }
  for (const entry of pendingStorageWrites.values()) {
    clearTimeout(entry.timer);
  }
  pendingStorageWrites.clear();
}

export function removeStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function loadNumber(key: string, fallback: number, min: number, max: number): number {
  const raw = loadStorage(key);
  if (raw === null || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}

export function normalizePeerKey(name?: string | null): string {
  return String(name ?? '').trim().toLowerCase();
}

export function loadSavedPeerVolumes(): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(loadStorage('lc_peer_volumes', '{}') || '{}');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const num = Number(v);
        if (k && Number.isFinite(num)) {
          out[k] = Math.max(0, Math.min(2.5, num));
        }
      }
      return out;
    }
  } catch {
    // ignore
  }
  return {};
}

export function savePeerVolumesToStorage(volumes: Record<string, number>): Record<string, number> {
  const entries = Object.entries(volumes);
  const bounded = entries.length > 100 ? Object.fromEntries(entries.slice(-100)) : volumes;
  saveStorage('lc_peer_volumes', JSON.stringify(bounded));
  return bounded;
}

let pendingPeerVolumesTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPeerVolumesSnapshot: Record<string, number> | null = null;

export function scheduleSavePeerVolumesToStorage(
  volumes: Record<string, number>,
  delayMs = 180
): Record<string, number> {
  const entries = Object.entries(volumes);
  const bounded = entries.length > 100 ? Object.fromEntries(entries.slice(-100)) : volumes;
  pendingPeerVolumesSnapshot = bounded;
  if (pendingPeerVolumesTimer) clearTimeout(pendingPeerVolumesTimer);
  pendingPeerVolumesTimer = setTimeout(() => {
    pendingPeerVolumesTimer = null;
    const snap = pendingPeerVolumesSnapshot;
    pendingPeerVolumesSnapshot = null;
    if (snap) saveStorage('lc_peer_volumes', JSON.stringify(snap));
  }, delayMs);
  return bounded;
}

export function flushScheduledPeerVolumes(): void {
  if (pendingPeerVolumesTimer) {
    clearTimeout(pendingPeerVolumesTimer);
    pendingPeerVolumesTimer = null;
  }
  const snap = pendingPeerVolumesSnapshot;
  pendingPeerVolumesSnapshot = null;
  if (snap) saveStorage('lc_peer_volumes', JSON.stringify(snap));
}

export function loadSavedTurnConfig(): RTCIceServer[] {
  try {
    const raw: unknown = JSON.parse(loadStorage('lc_turn', 'null') || 'null');
    if (
      raw &&
      typeof raw === 'object' &&
      'urls' in raw &&
      typeof (raw as { urls?: unknown }).urls === 'string'
    ) {
      return [raw as RTCIceServer];
    }
  } catch {
    // ignore
  }
  return [];
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent || '');
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return (
    /iphone|ipad|ipod/i.test(ua) ||
    (/macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1)
  );
}

export function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return isAndroidDevice() || isIosDevice() || /mobile/i.test(navigator.userAgent || '');
}

export function isCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(pointer: coarse)').matches)
  );
}

export function decodeDataUrlToBytes(
  dataUrl: string
): { bytes: Uint8Array<ArrayBuffer>; mime: string } | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx <= 5 || !dataUrl.startsWith('data:')) return null;
  const meta = dataUrl.slice(5, commaIdx);
  if (!/;base64$/i.test(meta)) return null;
  const rawMime = meta.slice(0, meta.length - ';base64'.length).trim();
  const baseMime = (rawMime.split(';')[0] ?? '').trim().toLowerCase() || 'audio/webm';
  const b64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
  try {
    const binary = atob(b64);
    const buf = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, mime: baseMime };
  } catch {
    return null;
  }
}

export function migrateAudioDefaults(): void {
  if (loadStorage('lc_audio_v4') !== '1') {
    saveStorage('lc_studio', '0');
    saveStorage('lc_voice_boost', '0');
    if (loadStorage('lc_mic_gain') === null) saveStorage('lc_mic_gain', '1');
    if (loadStorage('lc_out_vol') === null) saveStorage('lc_out_vol', '1');
    saveStorage('lc_ns_enabled', '0');
    saveStorage('lc_voice_isolation', '1');
    saveStorage('lc_sfx', '1');
    saveStorage('lc_ns_mode', 'fidelity');
    saveStorage('lc_screen_preset', 'fast');
    saveStorage('lc_audio_v4', '1');
    saveStorage('lc_audio_v5', '1');
    saveStorage('lc_audio_v6', '1');
    saveStorage('lc_audio_v7', '1');
  } else {
    if (loadStorage('lc_audio_v5') !== '1') {
      saveStorage('lc_voice_boost', '0');
      saveStorage('lc_audio_v5', '1');
    }
    if (loadStorage('lc_audio_v6') !== '1') {
      const prevMic = loadStorage('lc_mic_gain');
      if (prevMic === null || prevMic === '2.2') saveStorage('lc_mic_gain', '1');
      const prevOut = loadStorage('lc_out_vol');
      if (prevOut === null || prevOut === '1.35') saveStorage('lc_out_vol', '1');
      saveStorage('lc_audio_v6', '1');
    }
    if (loadStorage('lc_audio_v7') !== '1') {
      // v2.0.8: Direct Hardware Mic Bypass (0.0ms WebAudio hop TX) + Mono 10ms + 720p-only preset
      saveStorage('lc_ns_enabled', '0');
      saveStorage('lc_voice_boost', '0');
      saveStorage('lc_studio', '0');
      saveStorage('lc_screen_preset', 'fast');
      saveStorage('lc_audio_v7', '1');
    }
  }
}

export function formatUptime(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

export function normalizeWaveformPeaks(
  rawPeaks: readonly number[] | undefined,
  targetBars = 24
): number[] {
  if (!Array.isArray(rawPeaks) || rawPeaks.length === 0) {
    return Array.from({ length: targetBars }, (_, i) =>
      Math.round(24 + 28 * Math.abs(Math.sin(i * 0.55 + 0.6)))
    );
  }
  const maxRaw = rawPeaks.reduce((m, v) => (Number.isFinite(v) && v > m ? v : m), 0);
  const scale = maxRaw > 0 && maxRaw <= 1 ? 100 : 1;
  const out: number[] = [];
  for (let i = 0; i < targetBars; i += 1) {
    const start = Math.floor((i * rawPeaks.length) / targetBars);
    const end = Math.max(start + 1, Math.floor(((i + 1) * rawPeaks.length) / targetBars));
    let peak = 0;
    for (let j = start; j < end && j < rawPeaks.length; j += 1) {
      const val = (rawPeaks[j] ?? 0) * scale;
      if (val > peak) peak = val;
    }
    out.push(Math.max(12, Math.min(100, Math.round(peak))));
  }
  return out;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function getVisibleFocusables(container: HTMLElement): HTMLElement[] {
  const nodes = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const visible: HTMLElement[] = [];
  for (const el of nodes) {
    if (el.closest('.hidden')) continue;
    if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') continue;
    visible.push(el);
  }
  return visible;
}

export interface ModalFocusTrapHandle {
  open(modalEl: HTMLElement, initialFocusEl?: HTMLElement | null): void;
  close(modalEl: HTMLElement): void;
  closeAll(modals: readonly HTMLElement[]): void;
  destroy(): void;
}

export function createModalFocusTrap(): ModalFocusTrapHandle {
  const returnFocusMap = new WeakMap<HTMLElement, HTMLElement | null>();
  let activeModal: HTMLElement | null = null;
  let focusRequest = 0;

  const onKeydown = (e: KeyboardEvent): void => {
    if (e.key !== 'Tab' || !activeModal || activeModal.classList.contains('hidden')) return;
    const focusables = getVisibleFocusables(activeModal);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const current = document.activeElement as HTMLElement | null;

    if (e.shiftKey) {
      if (!current || current === first || !activeModal.contains(current)) {
        e.preventDefault();
        last.focus();
      }
    } else if (!current || current === last || !activeModal.contains(current)) {
      e.preventDefault();
      first.focus();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', onKeydown);
  }

  return {
    open(modalEl: HTMLElement, initialFocusEl?: HTMLElement | null): void {
      if (modalEl.classList.contains('hidden')) {
        const trigger =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        returnFocusMap.set(modalEl, trigger);
      }
      modalEl.classList.remove('hidden');
      activeModal = modalEl;
      const request = ++focusRequest;
      requestAnimationFrame(() => {
        if (request !== focusRequest || modalEl !== activeModal || modalEl.classList.contains('hidden')) return;
        if (initialFocusEl && !initialFocusEl.closest('.hidden')) {
          initialFocusEl.focus();
          return;
        }
        const focusables = getVisibleFocusables(modalEl);
        const target =
          focusables.find((el) => !el.hasAttribute('data-close-modal')) ?? focusables[0];
        target?.focus();
      });
    },
    close(modalEl: HTMLElement): void {
      const wasOpen = !modalEl.classList.contains('hidden');
      modalEl.classList.add('hidden');
      const wasActive = activeModal === modalEl;
      if (wasActive) {
        activeModal = null;
      }
      if (wasOpen) {
        const prev = returnFocusMap.get(modalEl);
        returnFocusMap.delete(modalEl);
        if (wasActive && prev && prev.isConnected && !prev.closest('.hidden')) {
          try {
            prev.focus();
          } catch {
            // ignore
          }
        }
      }
    },
    closeAll(modals: readonly HTMLElement[]): void {
      for (const m of modals) {
        if (!m.classList.contains('hidden')) {
          this.close(m);
        }
      }
    },
    destroy(): void {
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', onKeydown);
      }
      activeModal = null;
    },
  };
}
