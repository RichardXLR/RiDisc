// Unlimited P2P Soundboard UI & Audio Controller (TypeScript strict, platform-agnostic)
// - Unlimited IndexedDB clip library (starts empty — zero pre-installed sounds)
// - Content-addressed WebRTC DataChannel audio delivery (0-byte repeat playback, SHA-256 verified)
// - Independent master volume, global mute, per-peer mute, panic stop, live stage pill & 1-click Save
// - Drag-and-drop bulk import, waveform trimmer, direct mic recorder, favorites, search & hotkeys

import {
  AudioEngine,
  BuiltinSoundPackStore,
  RTCMesh,
  SOUNDBOARD_EMOJIS,
  SOUNDBOARD_MAX_CONCURRENT_PER_PEER,
  SOUNDBOARD_MAX_CONCURRENT_REMOTE,
  SOUNDBOARD_MAX_IMPORT_BYTES,
  SOUNDBOARD_MAX_PLAY_SEC,
  SOUNDBOARD_MAX_WIRE_BYTES,
  SOUNDBOARD_MIN_PLAY_SEC,
  SoundboardP2PMesh,
  SoundboardStore,
  clampSoundVolume,
  clampTrimRange,
  computeSoundHash,
  encodeTrimmedWavFromBuffer,
  escapeHtml,
  extractAudioPeaks,
  formatFileSize,
  formatHotkeyLabel,
  formatSoundDuration,
  isLegacyBuiltinSoundClip,
  normalizeHotkeyEvent,
  normalizeHotkeyString,
  normalizeSoundPeaks,
  normalizeSoundSearchText,
  sanitizeSoundEmoji,
  sanitizeSoundMime,
  sanitizeSoundName,
  stripAudioExtension,
  type AudioBufferPlaybackHandle,
  type BuiltinSoundItem,
  type SoundboardCachedAudio,
  type SoundboardClipMeta,
  type SoundboardClipRecord,
  type SoundboardPlayScope,
  type SoundboardPlayWireMessage,
} from '@ridisc/core';
import type { RoomSoundboardClipMeta } from '@ridisc/protocol';
import {
  flushScheduledStorage,
  isIosDevice,
  loadNumber,
  loadStorage,
  sanitizeSafeName,
  saveStorage,
  scheduleSaveStorage,
} from './storage-device.js';
import type { AppElements, AppState, ToastFn } from './app-dom-state.js';

const MAX_DECODED_BUFFERS = 32;
const MAX_DECODED_BUFFER_BYTES = 24 * 1024 * 1024;
const DECODED_CACHE_IDLE_EVICT_MS = 90_000;
const SB_SEARCH_DEBOUNCE_MS = 60;
const MAX_MIC_CLIP_MS = 15_000;
const MASTER_VOL_STORAGE_KEY = 'lc_sb_master_vol';
const MUTED_STORAGE_KEY = 'lc_sb_muted';
const BUILTIN_FAVS_STORAGE_KEY = 'lc_sb_builtin_favs';
const MEMES_PAGE_SIZE = 60;

type SoundboardTab = 'memes' | 'all' | 'room' | 'favorites' | 'recent';

interface ActivePlaybackEntry {
  playId: string;
  soundId: string | null;
  hash: string;
  name: string;
  emoji: string;
  senderPeerId: string;
  senderName: string;
  isLocal: boolean;
  isPreview: boolean;
  clipVolume: number;
  startedAt: number;
  durationMs: number;
  handle: AudioBufferPlaybackHandle;
}

interface EditorDraft {
  editingId: string | null;
  bytes: Uint8Array | null;
  mime: string;
  fileName: string;
  decodedBuffer: AudioBuffer | null;
  durationSec: number;
  trimStartSec: number;
  trimEndSec: number;
  peaks: number[];
  name: string;
  emoji: string;
  volume: number;
  hotkey: string;
  favorite: boolean;
  audioModified: boolean;
  asRoomSound: boolean;
}

const SB_PLAY_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const SB_STAR_FILLED_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="currentColor" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
const SB_STAR_EMPTY_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
const SB_EDIT_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const SB_CLOSE_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
const SB_PLUS_SVG =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';

export interface SoundboardControllerDeps {
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  onHotkeysChanged?: (hotkeys: string[]) => void;
  // Owner Room Permissions & Room Soundboard hooks
  isRoomOwner?: () => boolean;
  getOwnerPeerId?: () => string | null;
  isAllowMemberSoundboard?: () => boolean;
  setAllowMemberSoundboard?: (allowed: boolean) => Promise<boolean>;
  getRoomSounds?: () => readonly RoomSoundboardClipMeta[];
  addRoomSound?: (clip: {
    id?: string;
    hash: string;
    name: string;
    emoji: string;
    mime: string;
    sizeBytes: number;
    durationMs: number;
    trimStartSec: number;
    trimEndSec: number;
    volume: number;
    peaks: number[];
  }) => Promise<RoomSoundboardClipMeta | null>;
  removeRoomSound?: (soundId: string) => Promise<boolean>;
  canPeerPlaySoundboard?: (fromPeerId: string, packet: SoundboardPlayWireMessage) => boolean;
  canLocalBroadcastSound?: (scope: SoundboardPlayScope, hash: string) => boolean;
}

function makeUniqueId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

function bufferByteSize(buf: AudioBuffer): number {
  const len = Number.isFinite(buf.length) && buf.length > 0 ? buf.length : 0;
  const ch = Number.isFinite(buf.numberOfChannels) && buf.numberOfChannels > 0 ? buf.numberOfChannels : 1;
  return len * ch * 4;
}

function isEditableFocusTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export function shuffleSoundboardItems<T>(items: readonly T[]): T[] {
  const out = items.slice();
  const len = out.length;
  if (len <= 1) return out;
  let randBuf: Uint32Array | null = null;
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    randBuf = new Uint32Array(len);
    crypto.getRandomValues(randBuf);
  }
  for (let i = len - 1; i > 0; i -= 1) {
    const randVal = randBuf ? randBuf[i]! / 0x1_0000_0000 : Math.random();
    const j = Math.floor(randVal * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  // Guarantee a visibly different leading item on every reshuffle
  if (out[0] === items[0]) {
    const swapSeed = randBuf ? randBuf[0]! / 0x1_0000_0000 : Math.random();
    const swapIdx = 1 + Math.floor(swapSeed * (len - 1));
    const tmp = out[0]!;
    out[0] = out[swapIdx]!;
    out[swapIdx] = tmp;
  }
  return out;
}

export function createSoundboardController(deps: SoundboardControllerDeps) {
  const { state, els, audio, toast, isDestroyed, getRtc } = deps;

  const store = new SoundboardStore();
  const p2pMesh = new SoundboardP2PMesh();
  let roomRevision = 0;
  const peerSessions = new Map<string, symbol>();
  let builtinPack = new BuiltinSoundPackStore();

  let clips: SoundboardClipMeta[] = [];
  let builtinMemes: readonly BuiltinSoundItem[] = [];
  let builtinLoadStarted = false;
  let builtinFilteredCache: readonly BuiltinSoundItem[] = [];
  let builtinRenderedCount = 0;
  const builtinFavIds = new Set<string>(loadBuiltinFavIds());
  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let panelOpen = false;
  let editorOpen = false;
  let activeTab: SoundboardTab = 'memes';
  let searchQuery = '';
  let masterVolume = Math.max(0, Math.min(2.0, loadNumber(MASTER_VOL_STORAGE_KEY, 0.8, 0, 2.0)));
  let soundboardMuted = loadStorage(MUTED_STORAGE_KEY) === '1';
  let listeningHotkey = false;
  let dragDepth = 0;

  const mutedPeers = new Set<string>();
  const activePlaybacks = new Map<string, ActivePlaybackEntry>();
  let localPlaySeq = 0;
  let pendingLocalSoundKey: string | null = null;
  let pendingLocalSoundHash: string | null = null;
  let lastBroadcastStopNeeded = false;
  const decodedCache = new Map<string, AudioBuffer>();
  let decodedCacheBytes = 0;
  let decodedCacheIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let progressRafId = 0;
  let sbSearchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let sbScrollRafId = 0;
  let lastPermBarHtml = '';
  let lastMutedPeersHtml = '';
  const padElByKey = new Map<string, HTMLElement>();
  const activePlayingPadEls = new Set<HTMLElement>();
  let editorPreviewHandle: AudioBufferPlaybackHandle | null = null;

  // Editor mic recorder state
  let micRecActive = false;
  let micRecStarting = false;
  let micRevision = 0;
  let editorRevision = 0;
  let micRecRecorder: MediaRecorder | null = null;
  let micRecStream: MediaStream | null = null;
  let micRecTimer: ReturnType<typeof setInterval> | null = null;
  let micRecChunks: Blob[] = [];
  let micRecStartedAt = 0;
  let micRecCancelled = false;

  let savingDraft = false;
  let draft: EditorDraft = createEmptyDraft();
  let lastNotifiedHotkeysKey = '';
  const pendingRoomPlayByHash = new Map<string, { soundId: string; preview: boolean; requestedAt: number; playToken: number }>();
  const roomAudioCache = new Map<string, SoundboardCachedAudio>();
  const peerMsgQueues = new Map<string, Promise<void>>();
  const prefetchTimers = new Set<ReturnType<typeof setTimeout>>();
  const activeServes = new Set<string>();
  const cleanups: Array<() => void> = [];

  function clearPrefetchTimers(): void {
    for (const t of prefetchTimers) {
      clearTimeout(t);
    }
    prefetchTimers.clear();
  }

  function schedulePrefetchTimer(fn: () => void, delayMs: number): void {
    const timer = setTimeout(() => {
      prefetchTimers.delete(timer);
      fn();
    }, delayMs);
    prefetchTimers.add(timer);
  }

  function getRegisteredHotkeys(): string[] {
    const out: string[] = [];
    for (const c of clips) {
      const normalized = normalizeHotkeyString(c.hotkey);
      if (normalized && !out.includes(normalized)) {
        out.push(normalized);
      }
    }
    return out;
  }

  function notifyHotkeysChanged(): void {
    if (isDestroyed()) return;
    const list = getRegisteredHotkeys();
    const key = list.join('|');
    if (key === lastNotifiedHotkeysKey) return;
    lastNotifiedHotkeysKey = key;
    saveStorage('lc_sb_hotkeys_cache', list.length > 0 ? JSON.stringify(list) : '');
    deps.onHotkeysChanged?.(list);
  }

  function triggerHotkey(rawCombo: string): boolean {
    if (isDestroyed() || !state.joined) return false;
    const combo = normalizeHotkeyString(rawCombo);
    if (!combo) return false;
    if (!initialized || clips.length === 0) return false;
    const matched = clips.find((c) => normalizeHotkeyString(c.hotkey) === combo);
    if (!matched) return false;
    void playClip(matched.id, { preview: false });
    return true;
  }

  function createEmptyDraft(): EditorDraft {
    return {
      editingId: null,
      bytes: null,
      mime: 'audio/wav',
      fileName: '',
      decodedBuffer: null,
      durationSec: 0,
      trimStartSec: 0,
      trimEndSec: 0,
      peaks: normalizeSoundPeaks(null),
      name: '',
      emoji: '🔊',
      volume: 1.0,
      hotkey: '',
      favorite: false,
      audioModified: false,
      asRoomSound: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Decoded AudioBuffer LRU Cache
  // ---------------------------------------------------------------------------

  function getCachedBuffer(hash: string): AudioBuffer | null {
    const hit = decodedCache.get(hash);
    if (!hit) return null;
    decodedCache.delete(hash);
    decodedCache.set(hash, hit);
    return hit;
  }

  function putCachedBuffer(hash: string, buf: AudioBuffer): void {
    const prev = decodedCache.get(hash);
    if (prev) {
      decodedCacheBytes = Math.max(0, decodedCacheBytes - bufferByteSize(prev));
      decodedCache.delete(hash);
    }
    const bytes = bufferByteSize(buf);
    if (bytes > MAX_DECODED_BUFFER_BYTES) return;
    decodedCache.set(hash, buf);
    decodedCacheBytes += bytes;
    while (
      decodedCache.size > MAX_DECODED_BUFFERS ||
      (decodedCacheBytes > MAX_DECODED_BUFFER_BYTES && decodedCache.size > 1)
    ) {
      const oldestKey = decodedCache.keys().next().value;
      if (!oldestKey) break;
      const oldest = decodedCache.get(oldestKey);
      decodedCache.delete(oldestKey);
      if (oldest) {
        decodedCacheBytes = Math.max(0, decodedCacheBytes - bufferByteSize(oldest));
      }
    }
  }

  function cancelDecodedCacheIdleEvict(): void {
    if (decodedCacheIdleTimer) {
      clearTimeout(decodedCacheIdleTimer);
      decodedCacheIdleTimer = null;
    }
  }

  function scheduleDecodedCacheIdleEvict(): void {
    cancelDecodedCacheIdleEvict();
    if (decodedCache.size === 0 || activePlaybacks.size > 0 || editorPreviewHandle || isDestroyed()) return;
    decodedCacheIdleTimer = setTimeout(() => {
      decodedCacheIdleTimer = null;
      if (activePlaybacks.size === 0 && !editorPreviewHandle) {
        decodedCache.clear();
        decodedCacheBytes = 0;
        (builtinPack as { trimIdleCaches?: () => void }).trimIdleCaches?.();
        (p2pMesh as { trimIdleCaches?: () => void }).trimIdleCaches?.();
      }
    }, DECODED_CACHE_IDLE_EVICT_MS);
  }

  function getPadSoundKey(pad: HTMLElement): string {
    if (pad.dataset.sbId) return pad.dataset.sbId;
    if (pad.dataset.sbRoomId) return `room:${pad.dataset.sbRoomId}`;
    if (pad.dataset.sbMemeId) return `meme:${pad.dataset.sbMemeId}`;
    return '';
  }

  function indexGridPads(startChildIdx = 0): void {
    if (startChildIdx === 0) {
      padElByKey.clear();
      activePlayingPadEls.clear();
    }
    const children = els.sbGrid.children;
    for (let i = startChildIdx; i < children.length; i += 1) {
      const child = children[i] as HTMLElement | undefined;
      if (!child) continue;
      const key = getPadSoundKey(child);
      if (!key) continue;
      padElByKey.set(key, child);
      if (child.classList.contains('is-playing')) {
        activePlayingPadEls.add(child);
      }
    }
  }

  function clearGridDom(): void {
    els.sbGrid.replaceChildren();
    padElByKey.clear();
    activePlayingPadEls.clear();
    builtinRenderedCount = 0;
  }

  async function decodeBytesCached(hash: string, bytes: Uint8Array): Promise<AudioBuffer | null> {
    cancelDecodedCacheIdleEvict();
    const revision = roomRevision;
    try {
      const hit = getCachedBuffer(hash);
      if (hit) return hit;
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const decoded = await audio.decodeAudioBuffer(ab);
      if (decoded && !isDestroyed() && revision === roomRevision) {
        putCachedBuffer(hash, decoded);
      }
      return decoded;
    } finally {
      if (activePlaybacks.size === 0 && !editorPreviewHandle) {
        scheduleDecodedCacheIdleEvict();
      }
    }
  }

  function loadBuiltinFavIds(): string[] {
    try {
      const raw = loadStorage(BUILTIN_FAVS_STORAGE_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 32).slice(0, 500);
    } catch {
      return [];
    }
  }

  function saveBuiltinFavIds(): void {
    try {
      saveStorage(BUILTIN_FAVS_STORAGE_KEY, JSON.stringify(Array.from(builtinFavIds)));
    } catch {
      // ignore storage quota errors
    }
  }

  function setBuiltinMemesShuffled(items: readonly BuiltinSoundItem[]): void {
    builtinMemes = items.length > 1 ? shuffleSoundboardItems(items) : items.slice();
  }

  function reshuffleBuiltinMemes(): void {
    if (builtinMemes.length > 1) {
      builtinMemes = shuffleSoundboardItems(builtinMemes);
    }
  }

  function preloadBuiltinCatalog(): void {
    if (isDestroyed()) return;
    if (builtinPack.isLoaded()) {
      if (builtinMemes.length === 0) {
        setBuiltinMemesShuffled(builtinPack.getItems());
      }
      return;
    }
    if (builtinLoadStarted) return;
    builtinLoadStarted = true;
    const packRef = builtinPack;
    void packRef.loadIndex().then((items) => {
      if (isDestroyed() || packRef !== builtinPack) return;
      setBuiltinMemesShuffled(items);
      if (panelOpen && !editorOpen && (activeTab === 'memes' || activeTab === 'favorites')) {
        renderLibrary();
      }
    });
  }

  function isBuiltinSoundHash(hash: string): boolean {
    return builtinPack.hasHash(hash);
  }

  async function resolveLocalAudioByHash(hash: string): Promise<SoundboardCachedAudio | null> {
    const norm = hash.toLowerCase();
    const roomCached = roomAudioCache.get(norm);
    if (roomCached) return roomCached;
    // Fast embedded lookup for the 2,000 built-in Brazilian memes (0-byte P2P playback!)
    if (!builtinPack.isLoaded()) {
      const loaded = await builtinPack.loadIndex();
      if (builtinMemes.length === 0) setBuiltinMemesShuffled(loaded);
    }
    const builtinItem = builtinPack.getByHash(norm);
    if (builtinItem) {
      const bytes = await builtinPack.loadAudioBytes(builtinItem);
      if (bytes && bytes.byteLength > 0) {
        return {
          hash: builtinItem.hash,
          mime: builtinItem.mime,
          sizeBytes: bytes.byteLength,
          bytes,
        };
      }
    }
    const meta = clips.find((c) => c.hash.toLowerCase() === norm);
    if (!meta) return null;
    const bytes = await store.getBlob(meta.id);
    if (!bytes || bytes.byteLength === 0) return null;
    return {
      hash: meta.hash,
      mime: meta.mime,
      sizeBytes: bytes.byteLength,
      bytes,
    };
  }

  // ---------------------------------------------------------------------------
  // Volume & Playback Engine
  // ---------------------------------------------------------------------------

  function isLocalVoiceMuted(): boolean {
    return Boolean(state.profile.muted || state.profile.deafened);
  }

  function createSilentFallbackHandle(durationSec: number, onEnded: () => void): AudioBufferPlaybackHandle {
    let playing = true;
    const dur = Math.max(SOUNDBOARD_MIN_PLAY_SEC, Number.isFinite(durationSec) ? durationSec : 1);
    const startedAt = performance.now();
    const timer = setTimeout(() => {
      if (!playing) return;
      playing = false;
      onEnded();
    }, Math.round(dur * 1000));
    return {
      pause(): number {
        const elapsed = Math.min(dur, Math.max(0, (performance.now() - startedAt) / 1000));
        playing = false;
        clearTimeout(timer);
        return elapsed;
      },
      stop(): void {
        playing = false;
        clearTimeout(timer);
      },
      setPlaybackRate(): void {},
      setGain(): void {},
      getCurrentTime(): number {
        return playing ? Math.min(dur, Math.max(0, (performance.now() - startedAt) / 1000)) : 0;
      },
      getDuration(): number {
        return dur;
      },
      isPlaying(): boolean {
        return playing;
      },
    };
  }

  function applyPlayingPadsFromMap(playingBySoundId: ReadonlyMap<string, number>): void {
    // 1) Clear only previously active pads that stopped playing (O(activePlaybacks), zero querySelectorAll!)
    for (const pad of Array.from(activePlayingPadEls)) {
      const key = getPadSoundKey(pad);
      if (!pad.isConnected || !playingBySoundId.has(key)) {
        pad.classList.remove('is-playing');
        pad.style.setProperty('--sb-pad-pct', '0');
        activePlayingPadEls.delete(pad);
      }
    }
    // 2) Update only currently active pads via O(1) Map lookup
    for (const [key, pct] of playingBySoundId) {
      const pad = padElByKey.get(key);
      if (!pad || !pad.isConnected) continue;
      if (!activePlayingPadEls.has(pad)) {
        pad.classList.add('is-playing');
        activePlayingPadEls.add(pad);
      }
      pad.style.setProperty('--sb-pad-pct', pct.toFixed(3));
    }
  }

  function syncPlayingPadStylesNow(): void {
    if (!panelOpen || editorOpen) return;
    const now = performance.now();
    const playingBySoundId = new Map<string, number>();
    for (const pb of activePlaybacks.values()) {
      if (!pb.soundId) continue;
      const pct = Math.min(1, Math.max(0, (now - pb.startedAt) / Math.max(100, pb.durationMs)));
      playingBySoundId.set(pb.soundId, pct);
    }
    if (pendingLocalSoundKey && !playingBySoundId.has(pendingLocalSoundKey)) {
      playingBySoundId.set(pendingLocalSoundKey, 0);
    }
    applyPlayingPadsFromMap(playingBySoundId);
  }

  function computeEffectiveGain(clipVolume: number, isPreview: boolean): number {
    if (soundboardMuted || masterVolume <= 0) return 0;
    if (!isPreview && state.profile.deafened) return 0;
    const outVol =
      typeof state.audioSettings.outputVolume === 'number' &&
      Number.isFinite(state.audioSettings.outputVolume)
        ? Math.max(0, Math.min(2.5, state.audioSettings.outputVolume))
        : 1.0;
    if (outVol <= 0) return 0;
    return Math.min(4.0, Math.max(0, masterVolume * clampSoundVolume(clipVolume) * outVol));
  }

  function syncActivePlaybackGains(): void {
    for (const pb of activePlaybacks.values()) {
      const gain = computeEffectiveGain(pb.clipVolume, pb.isPreview);
      pb.handle.setGain(gain);
    }
    if (editorPreviewHandle) {
      editorPreviewHandle.setGain(computeEffectiveGain(draft.volume, true));
    }
  }

  function stopProgressLoop(): void {
    if (progressRafId) {
      cancelAnimationFrame(progressRafId);
      progressRafId = 0;
    }
    if (activePlaybacks.size === 0 && !editorPreviewHandle) {
      scheduleDecodedCacheIdleEvict();
    }
  }

  function ensureProgressLoop(): void {
    cancelDecodedCacheIdleEvict();
    if (progressRafId || activePlaybacks.size === 0 || isDestroyed()) return;
    const playingBySoundId = new Map<string, number>();
    const tick = (): void => {
      progressRafId = 0;
      if (isDestroyed() || activePlaybacks.size === 0) {
        clearPlayingPadStyles();
        syncLiveUi();
        scheduleDecodedCacheIdleEvict();
        return;
      }
      const now = performance.now();
      // Update ONLY actively playing pad progress bars in O(activePlaybacks)
      if (panelOpen && !editorOpen && (activePlayingPadEls.size > 0 || padElByKey.size > 0)) {
        playingBySoundId.clear();
        for (const pb of activePlaybacks.values()) {
          if (!pb.soundId) continue;
          const pct = Math.min(1, Math.max(0, (now - pb.startedAt) / Math.max(100, pb.durationMs)));
          playingBySoundId.set(pb.soundId, pct);
        }
        applyPlayingPadsFromMap(playingBySoundId);
      }

      // Update live banner progress
      const latest = getLatestNonPreviewPlayback();
      if (latest) {
        const pct = Math.min(1, Math.max(0, (now - latest.startedAt) / Math.max(100, latest.durationMs)));
        els.sbLiveProgress.style.setProperty('--sb-live-pct', pct.toFixed(3));
      }

      progressRafId = requestAnimationFrame(tick);
    };
    progressRafId = requestAnimationFrame(tick);
  }

  function getLatestNonPreviewPlayback(): ActivePlaybackEntry | null {
    let latest: ActivePlaybackEntry | null = null;
    for (const pb of activePlaybacks.values()) {
      if (pb.isPreview) continue;
      if (!latest || pb.startedAt >= latest.startedAt) {
        latest = pb;
      }
    }
    return latest;
  }

  function syncLiveUi(): void {
    const anyActive = activePlaybacks.size > 0;
    els.btnVcSoundboard.classList.toggle('is-playing', anyActive);
    els.vcSoundboardDot.classList.toggle('hidden', !anyActive);

    const latest = getLatestNonPreviewPlayback();
    if (!latest || !state.joined) {
      els.soundboardLiveBanner.classList.add('hidden');
      els.sbLiveProgress.style.setProperty('--sb-live-pct', '0');
      return;
    }

    els.sbLiveEmoji.textContent = latest.emoji;
    els.sbLiveName.textContent = latest.name;
    els.sbLiveSender.textContent = latest.isLocal
      ? 'Você tocou na chamada'
      : `${latest.senderName} tocou na chamada`;

    const alreadySaved = clips.some((c) => c.hash.toLowerCase() === latest.hash.toLowerCase());
    const canSave =
      !latest.isLocal &&
      !alreadySaved &&
      Boolean(roomAudioCache.get(latest.hash.toLowerCase()) || p2pMesh.getCachedAudio(latest.hash));
    els.btnSbLiveSave.classList.toggle('hidden', !canSave);
    els.btnSbLiveSave.dataset.sbSaveHash = canSave ? latest.hash : '';

    const showMutePeer = !latest.isLocal && Boolean(latest.senderPeerId);
    els.btnSbLiveMutePeer.classList.toggle('hidden', !showMutePeer);
    els.btnSbLiveMutePeer.dataset.sbMutePeer = showMutePeer ? latest.senderPeerId : '';

    els.soundboardLiveBanner.classList.remove('hidden');
  }

  function enforceRemotePolyphony(senderPeerId: string): void {
    const fromSender: ActivePlaybackEntry[] = [];
    const allRemote: ActivePlaybackEntry[] = [];
    for (const pb of activePlaybacks.values()) {
      if (pb.isLocal || pb.isPreview) continue;
      allRemote.push(pb);
      if (pb.senderPeerId === senderPeerId) fromSender.push(pb);
    }
    fromSender.sort((a, b) => a.startedAt - b.startedAt);
    while (fromSender.length >= SOUNDBOARD_MAX_CONCURRENT_PER_PEER) {
      const oldest = fromSender.shift();
      if (oldest) stopSinglePlayback(oldest.playId, false);
    }
    allRemote.sort((a, b) => a.startedAt - b.startedAt);
    while (allRemote.length >= SOUNDBOARD_MAX_CONCURRENT_REMOTE) {
      const oldest = allRemote.shift();
      if (oldest) stopSinglePlayback(oldest.playId, false);
    }
  }

  function stopSinglePlayback(playId: string, broadcastStopIfLocal: boolean): void {
    const entry = activePlaybacks.get(playId);
    if (!entry) return;
    activePlaybacks.delete(playId);
    try {
      entry.handle.stop();
    } catch {
      // ignore
    }
    if (broadcastStopIfLocal && entry.isLocal && !entry.isPreview && state.profile.voiceChannel) {
      lastBroadcastStopNeeded = false;
      broadcastStopToVoicePeers(entry.playId);
    }
    if (activePlaybacks.size === 0) {
      stopProgressLoop();
      clearPlayingPadStyles();
    } else {
      syncPlayingPadStylesNow();
    }
    syncLiveUi();
  }

  function stopAllLocalPlaybacks(broadcastStop: boolean): boolean {
    let stoppedAny = false;
    let hadBroadcastable = false;
    for (const [playId, entry] of Array.from(activePlaybacks.entries())) {
      if (!entry.isLocal) continue;
      stoppedAny = true;
      if (!entry.isPreview) hadBroadcastable = true;
      activePlaybacks.delete(playId);
      try {
        entry.handle.stop();
      } catch {
        // ignore
      }
    }
    const shouldBroadcast = broadcastStop && (hadBroadcastable || lastBroadcastStopNeeded) && Boolean(state.profile.voiceChannel);
    if (shouldBroadcast) {
      lastBroadcastStopNeeded = false;
      broadcastStopToVoicePeers();
    }
    if (activePlaybacks.size === 0) {
      stopProgressLoop();
      clearPlayingPadStyles();
    } else if (stoppedAny) {
      syncPlayingPadStylesNow();
    }
    if (stoppedAny || shouldBroadcast) {
      syncLiveUi();
    }
    return stoppedAny;
  }

  function isLocalSoundActiveOrPending(soundKey: string, hash?: string): boolean {
    const normHash = hash ? hash.trim().toLowerCase() : '';
    if (pendingLocalSoundKey === soundKey) return true;
    if (normHash && pendingLocalSoundHash === normHash) return true;
    for (const entry of activePlaybacks.values()) {
      if (!entry.isLocal) continue;
      if (entry.soundId === soundKey) return true;
      if (normHash && entry.hash.toLowerCase() === normHash) return true;
    }
    return false;
  }

  function getActiveLocalSoundKey(): string | null {
    if (pendingLocalSoundKey) return pendingLocalSoundKey;
    for (const entry of activePlaybacks.values()) {
      if (entry.isLocal && entry.soundId) return entry.soundId;
    }
    return null;
  }

  function stopLocalBroadcastOnMute(): void {
    localPlaySeq += 1;
    pendingRoomPlayByHash.clear();
    pendingLocalSoundKey = null;
    pendingLocalSoundHash = null;
    stopAllLocalPlaybacks(true);
  }

  function stopPeerPlaybacks(peerId: string): void {
    if (!peerId) return;
    stopAllPlaybacks({ onlyPeerId: peerId });
  }

  function stopDisallowedPlaybacks(): void {
    const isOwner = Boolean(deps.isRoomOwner?.());
    const ownerId = deps.getOwnerPeerId?.() ?? null;
    const allowMembers = Boolean(deps.isAllowMemberSoundboard?.());
    if (!ownerId || allowMembers) return;
    const roomHashes = new Set((deps.getRoomSounds?.() ?? []).map((r) => r.hash.toLowerCase()));

    let stoppedAny = false;
    let stoppedLocalNonPreview = false;
    if (!isOwner && pendingLocalSoundKey && !pendingLocalSoundKey.startsWith('room:')) {
      localPlaySeq += 1;
      pendingLocalSoundKey = null;
      pendingLocalSoundHash = null;
      stoppedAny = true;
    }
    for (const [playId, entry] of Array.from(activePlaybacks.entries())) {
      if (entry.isPreview) continue;
      const senderIsOwner = entry.senderPeerId === ownerId;
      if (senderIsOwner) continue;
      const isRoomSound = Boolean(entry.soundId?.startsWith('room:')) || roomHashes.has(entry.hash.toLowerCase());
      if (isRoomSound) continue;
      activePlaybacks.delete(playId);
      stoppedAny = true;
      if (entry.isLocal) stoppedLocalNonPreview = true;
      try {
        entry.handle.stop();
      } catch {
        // ignore
      }
    }
    if (stoppedLocalNonPreview) {
      localPlaySeq += 1;
      if (state.profile.voiceChannel) {
        lastBroadcastStopNeeded = false;
        broadcastStopToVoicePeers();
      }
    }
    if (stoppedAny) {
      if (activePlaybacks.size === 0) {
        stopProgressLoop();
        clearPlayingPadStyles();
      } else {
        syncPlayingPadStylesNow();
      }
      syncLiveUi();
    }
  }

  function stopAllPlaybacks(opts?: { broadcastLocalStop?: boolean; onlyPeerId?: string }): void {
    if (!opts?.onlyPeerId) {
      localPlaySeq += 1;
      pendingRoomPlayByHash.clear();
      pendingLocalSoundKey = null;
      pendingLocalSoundHash = null;
    }
    let hadLocalNonPreview = false;
    for (const [playId, entry] of Array.from(activePlaybacks.entries())) {
      if (opts?.onlyPeerId && entry.senderPeerId !== opts.onlyPeerId) continue;
      if (entry.isLocal && !entry.isPreview) hadLocalNonPreview = true;
      activePlaybacks.delete(playId);
      try {
        entry.handle.stop();
      } catch {
        // ignore
      }
    }
    if (
      opts?.broadcastLocalStop &&
      !opts?.onlyPeerId &&
      (hadLocalNonPreview || lastBroadcastStopNeeded) &&
      state.profile.voiceChannel
    ) {
      lastBroadcastStopNeeded = false;
      broadcastStopToVoicePeers();
    }
    if (activePlaybacks.size === 0) {
      stopProgressLoop();
      clearPlayingPadStyles();
    } else {
      syncPlayingPadStylesNow();
    }
    syncLiveUi();
  }

  function clearPlayingPadStyles(): void {
    for (const pad of activePlayingPadEls) {
      pad.classList.remove('is-playing');
      pad.style.setProperty('--sb-pad-pct', '0');
    }
    activePlayingPadEls.clear();
  }

  function getVoiceChannelPeerIds(): string[] {
    const vc = state.profile.voiceChannel;
    if (!vc || !state.joined) return [];
    const peers: string[] = [];
    for (const [pid, peer] of state.peers) {
      if (pid === state.peerId) continue;
      if (peer.voiceChannel === vc) {
        peers.push(pid);
      }
    }
    return peers;
  }

  function broadcastStopToVoicePeers(playId?: string): void {
    const rtc = getRtc();
    const vc = state.profile.voiceChannel;
    if (!rtc || !vc) return;
    const peers = getVoiceChannelPeerIds();
    if (peers.length === 0) return;
    const msg = playId
      ? { type: 'soundboard-stop', voiceChannel: vc, playId }
      : { type: 'soundboard-stop', voiceChannel: vc };
    for (const peerId of peers) {
      void rtc.sendDataWithBackpressure(peerId, msg).catch(() => {});
    }
  }

  async function playBuiltinMeme(
    memeId: string,
    opts?: { preview?: boolean }
  ): Promise<boolean> {
    const revision = roomRevision;
    const soundKey = `meme:${memeId}`;
    const existingItem = builtinPack.getById(memeId);
    // 2nd click on the SAME currently-playing button -> turns the sound OFF immediately (synchronous before any await)!
    if (isLocalSoundActiveOrPending(soundKey, existingItem?.hash)) {
      localPlaySeq += 1;
      pendingLocalSoundKey = null;
      pendingLocalSoundHash = null;
      stopAllLocalPlaybacks(true);
      return true;
    }

    const inVoice = Boolean(state.joined && state.profile.voiceChannel);
    const isPreview = Boolean(opts?.preview) || !inVoice;

    // Never broadcast effects while muted/deafened in voice call!
    if (!isPreview && inVoice && isLocalVoiceMuted()) {
      stopLocalBroadcastOnMute();
      toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
      return false;
    }

    // Reserve toggle slot synchronously before any async load/decode
    const playToken = ++localPlaySeq;
    pendingLocalSoundKey = soundKey;
    pendingLocalSoundHash = existingItem?.hash ?? null;

    if (!builtinPack.isLoaded()) {
      const loaded = await builtinPack.loadIndex();
      if (builtinMemes.length === 0) setBuiltinMemesShuffled(loaded);
    }
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    const item = builtinPack.getById(memeId);
    if (!item) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    pendingLocalSoundHash = item.hash;

    // Enforce Room Owner Soundboard lock for built-in memes too!
    if (!isPreview && inVoice && deps.canLocalBroadcastSound && !deps.canLocalBroadcastSound('builtin', item.hash)) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      toast(
        'O dono da sala bloqueou os efeitos do Soundboard. Peça para liberar ou use "Da Sala".',
        'warn',
        3400
      );
      return false;
    }

    // Clicking a DIFFERENT button -> stops the previous effect immediately and starts the new one!
    stopAllLocalPlaybacks(true);
    syncPlayingPadStylesNow();

    const safeSelId =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(memeId) : memeId;
    const cardEl = els.sbGrid.querySelector<HTMLElement>(`.sb-instant[data-sb-meme-id="${safeSelId}"]`);
    cardEl?.classList.add('is-loading');

    let bytes: Uint8Array | null = null;
    try {
      bytes = await builtinPack.loadAudioBytes(item);
    } finally {
      cardEl?.classList.remove('is-loading');
    }
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    if (!bytes || bytes.byteLength === 0) {
      if (pendingLocalSoundKey === soundKey) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      syncPlayingPadStylesNow();
      toast('Não foi possível carregar este efeito de áudio.', 'err', 2400);
      return false;
    }

    await audio.resumeIfNeeded();
    const buf = await decodeBytesCached(item.hash, bytes);
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    if (!buf) {
      if (pendingLocalSoundKey === soundKey) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      syncPlayingPadStylesNow();
      toast('Formato de áudio incompatível neste dispositivo.', 'err');
      return false;
    }
    pendingLocalSoundKey = null;
    pendingLocalSoundHash = null;

    // Re-verify mute & owner lock after async load/decode
    if (!isPreview && inVoice) {
      if (isLocalVoiceMuted()) {
        syncPlayingPadStylesNow();
        toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
        return false;
      }
      if (deps.canLocalBroadcastSound && !deps.canLocalBroadcastSound('builtin', item.hash)) {
        syncPlayingPadStylesNow();
        toast('O dono da sala bloqueou os efeitos do Soundboard.', 'warn', 3200);
        return false;
      }
    }

    const trim = clampTrimRange(buf.duration, 0, Math.min(buf.duration, SOUNDBOARD_MAX_PLAY_SEC));
    const playId = makeUniqueId('sbm');
    const gain = computeEffectiveGain(1.0, isPreview);

    stopAllLocalPlaybacks(false);

    const onEnded = (): void => {
      activePlaybacks.delete(playId);
      if (activePlaybacks.size === 0) {
        stopProgressLoop();
        clearPlayingPadStyles();
      } else {
        syncPlayingPadStylesNow();
      }
      syncLiveUi();
    };

    const handle =
      audio.playAudioBuffer(buf, {
        offsetSec: trim.trimStartSec,
        durationSec: trim.effectiveDurationSec,
        gain,
        onEnded,
      }) ?? createSilentFallbackHandle(trim.effectiveDurationSec, onEnded);

    activePlaybacks.set(playId, {
      playId,
      soundId: soundKey,
      hash: item.hash,
      name: item.name,
      emoji: '🔊',
      senderPeerId: state.peerId,
      senderName: state.profile.name || 'Você',
      isLocal: true,
      isPreview,
      clipVolume: 1.0,
      startedAt: performance.now(),
      durationMs: Math.round(trim.effectiveDurationSec * 1000),
      handle,
    });
    syncPlayingPadStylesNow();
    syncLiveUi();
    ensureProgressLoop();

    if (!isPreview && inVoice && state.profile.voiceChannel && !isLocalVoiceMuted()) {
      const rtc = getRtc();
      const targetPeers = getVoiceChannelPeerIds();
      if (rtc && targetPeers.length > 0) {
        lastBroadcastStopNeeded = true;
        // Every RiDisc peer already embeds the exact same 2,000-meme SHA-256 pack -> 0-byte P2P trigger!
        // Peers without the pack auto-request via soundboard-req and receive the ~11 KB Opus slice on demand.
        const perPeer = p2pMesh.prepareOutgoingForPeers(
          targetPeers,
          {
            hash: item.hash,
            name: item.name,
            emoji: '🔊',
            mime: item.mime,
            durationMs: Math.round(trim.effectiveDurationSec * 1000),
            trimStartSec: trim.trimStartSec,
            trimEndSec: trim.trimEndSec,
            volume: 1.0,
          },
          bytes,
          playId,
          state.profile.voiceChannel,
          'builtin',
          { skipAudioUpload: true }
        );
        for (const [peerId, msgs] of perPeer) {
          void (async () => {
            for (const m of msgs) {
              if (isDestroyed() || revision !== roomRevision || !state.joined || isLocalVoiceMuted()) return;
              if (m.type === 'soundboard-play' && (playToken !== localPlaySeq || m.voiceChannel !== state.profile.voiceChannel)) return;
              const ok = await rtc.sendDataWithBackpressure(peerId, m);
              if (!ok && revision === roomRevision) {
                p2pMesh.unmarkPeerReceivedHash(peerId, item.hash);
                return;
              }
            }
          })().catch(() => {});
        }
      }
    } else if (!inVoice && !opts?.preview) {
      toast('Prévia local — entre na chamada de voz para tocar para a sala.', 'info', 2600);
    }

    return true;
  }

  async function promoteBuiltinMemeToRoom(memeId: string): Promise<void> {
    const revision = roomRevision;
    if (!deps.isRoomOwner?.() || !deps.addRoomSound) {
      toast('Apenas o dono da sala pode fixar Sons da Sala.', 'warn');
      return;
    }
    const item = builtinPack.getById(memeId);
    if (!item) return;
    const bytes = await builtinPack.loadAudioBytes(item);
    if (!bytes || bytes.byteLength === 0 || isDestroyed()) {
      toast('Não foi possível ler o áudio deste meme.', 'err');
      return;
    }
    const decoded = await decodeBytesCached(item.hash, bytes);
    if (isDestroyed() || revision !== roomRevision || !deps.isRoomOwner?.()) return;
    const durSec = decoded?.duration ?? item.durationMs / 1000;
    const trim = clampTrimRange(durSec, 0, Math.min(durSec, SOUNDBOARD_MAX_PLAY_SEC));
    const peaks = decoded ? extractAudioPeaks(decoded) : normalizeSoundPeaks(null);
    const added = await deps.addRoomSound({
      hash: item.hash,
      name: sanitizeSoundName(item.name),
      emoji: '🔊',
      mime: item.mime,
      sizeBytes: bytes.byteLength,
      durationMs: Math.round(trim.effectiveDurationSec * 1000),
      trimStartSec: trim.trimStartSec,
      trimEndSec: trim.trimEndSec,
      volume: 1.0,
      peaks,
    });
    if (isDestroyed() || revision !== roomRevision) return;
    if (added) {
      const cachedAudio: SoundboardCachedAudio = {
        hash: item.hash,
        mime: item.mime,
        sizeBytes: bytes.byteLength,
        bytes,
      };
      roomAudioCache.set(item.hash, cachedAudio);
      p2pMesh.putCachedAudio(cachedAudio);
      toast(`"${item.name}" adicionado aos Sons da Sala!`, 'ok', 2200);
    }
    renderLibrary();
  }

  async function playRandomMeme(): Promise<void> {
    const revision = roomRevision;
    const inVoice = Boolean(state.joined && state.profile.voiceChannel);
    if (inVoice && isLocalVoiceMuted()) {
      stopLocalBroadcastOnMute();
      toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
      return;
    }
    if (inVoice && deps.canLocalBroadcastSound && !deps.canLocalBroadcastSound('builtin', '')) {
      toast(
        'O dono da sala bloqueou os efeitos do Soundboard. Peça para liberar ou use "Da Sala".',
        'warn',
        3400
      );
      return;
    }
    if (!builtinPack.isLoaded()) {
      const loaded = await builtinPack.loadIndex();
      if (builtinMemes.length === 0) setBuiltinMemesShuffled(loaded);
    }
    if (isDestroyed() || revision !== roomRevision) return;
    const pool =
      activeTab === 'memes' && builtinFilteredCache.length > 0
        ? builtinFilteredCache
        : builtinMemes;
    if (pool.length === 0) {
      toast('Catálogo de memes ainda carregando...', 'info', 1800);
      return;
    }
    const currentKey = getActiveLocalSoundKey();
    const candidates =
      pool.length > 1 && currentKey?.startsWith('meme:')
        ? pool.filter((m) => `meme:${m.id}` !== currentKey)
        : pool;
    const picked = candidates[Math.floor(Math.random() * candidates.length)]!;
    void playBuiltinMeme(picked.id, { preview: false });
  }

  async function playClip(
    soundId: string,
    opts?: { preview?: boolean }
  ): Promise<boolean> {
    const revision = roomRevision;
    const existingClip = clips.find((c) => c.id === soundId);
    // 2nd click on the SAME currently-playing sound -> turns it OFF immediately (synchronous before any await)!
    if (isLocalSoundActiveOrPending(soundId, existingClip?.hash)) {
      localPlaySeq += 1;
      pendingLocalSoundKey = null;
      pendingLocalSoundHash = null;
      stopAllLocalPlaybacks(true);
      return true;
    }

    const inVoice = Boolean(state.joined && state.profile.voiceChannel);
    const isPreview = Boolean(opts?.preview) || !inVoice;

    if (!isPreview && inVoice && isLocalVoiceMuted()) {
      stopLocalBroadcastOnMute();
      toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
      return false;
    }

    const playToken = ++localPlaySeq;
    pendingLocalSoundKey = soundId;
    pendingLocalSoundHash = existingClip?.hash ?? null;

    await ensureInitialized();
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    const clip = clips.find((c) => c.id === soundId);
    if (!clip) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    pendingLocalSoundHash = clip.hash;

    if (!isPreview && inVoice && deps.canLocalBroadcastSound && !deps.canLocalBroadcastSound('personal', clip.hash)) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      toast(
        'O dono da sala bloqueou os efeitos do Soundboard. Peça para liberar ou use "Da Sala".',
        'warn',
        3600
      );
      return false;
    }

    stopAllLocalPlaybacks(true);
    syncPlayingPadStylesNow();

    const bytes = await store.getBlob(clip.id);
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    if (!bytes || bytes.byteLength === 0) {
      if (pendingLocalSoundKey === clip.id) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      syncPlayingPadStylesNow();
      toast('Não foi possível ler o áudio deste som.', 'err');
      return false;
    }

    await audio.resumeIfNeeded();
    const buf = await decodeBytesCached(clip.hash, bytes);
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    if (!buf) {
      if (pendingLocalSoundKey === clip.id) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      syncPlayingPadStylesNow();
      toast('Formato de áudio incompatível neste dispositivo.', 'err');
      return false;
    }
    pendingLocalSoundKey = null;
    pendingLocalSoundHash = null;

    if (!isPreview && inVoice) {
      if (isLocalVoiceMuted()) {
        syncPlayingPadStylesNow();
        toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
        return false;
      }
      if (deps.canLocalBroadcastSound && !deps.canLocalBroadcastSound('personal', clip.hash)) {
        syncPlayingPadStylesNow();
        toast('O dono da sala bloqueou os efeitos do Soundboard.', 'warn', 3200);
        return false;
      }
    }

    const trim = clampTrimRange(buf.duration, clip.trimStartSec, clip.trimEndSec);
    const playId = makeUniqueId('sbp');
    const gain = computeEffectiveGain(clip.volume, isPreview);

    stopAllLocalPlaybacks(false);

    const onEnded = (): void => {
      activePlaybacks.delete(playId);
      if (activePlaybacks.size === 0) {
        stopProgressLoop();
        clearPlayingPadStyles();
      } else {
        syncPlayingPadStylesNow();
      }
      syncLiveUi();
    };

    const handle =
      audio.playAudioBuffer(buf, {
        offsetSec: trim.trimStartSec,
        durationSec: trim.effectiveDurationSec,
        gain,
        onEnded,
      }) ?? createSilentFallbackHandle(trim.effectiveDurationSec, onEnded);

    activePlaybacks.set(playId, {
      playId,
      soundId: clip.id,
      hash: clip.hash,
      name: clip.name,
      emoji: clip.emoji,
      senderPeerId: state.peerId,
      senderName: state.profile.name || 'Você',
      isLocal: true,
      isPreview,
      clipVolume: clip.volume,
      startedAt: performance.now(),
      durationMs: Math.round(trim.effectiveDurationSec * 1000),
      handle,
    });
    syncPlayingPadStylesNow();
    syncLiveUi();
    ensureProgressLoop();

    if (!isPreview && inVoice && state.profile.voiceChannel && !isLocalVoiceMuted()) {
      const rtc = getRtc();
      const targetPeers = getVoiceChannelPeerIds();
      if (rtc && targetPeers.length > 0) {
        let wireBytes = bytes;
        let wireClip: SoundboardClipMeta = clip;
        if (wireBytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) {
          const compact = encodeTrimmedWavFromBuffer(buf, trim.trimStartSec, trim.trimEndSec);
          if (compact.byteLength <= SOUNDBOARD_MAX_WIRE_BYTES) {
            const compactHash = await computeSoundHash(compact);
            if (
              playToken !== localPlaySeq ||
              isDestroyed() ||
              revision !== roomRevision ||
              !state.joined ||
              !state.profile.voiceChannel ||
              isLocalVoiceMuted() ||
              (deps.canLocalBroadcastSound && !deps.canLocalBroadcastSound('personal', clip.hash))
            ) {
              return false;
            }
            wireBytes = compact;
            wireClip = {
              ...clip,
              hash: compactHash,
              mime: 'audio/wav',
              sizeBytes: compact.byteLength,
              trimStartSec: 0,
              trimEndSec: trim.effectiveDurationSec,
              durationMs: Math.round(trim.effectiveDurationSec * 1000),
            };
            p2pMesh.putCachedAudio({
              hash: compactHash,
              mime: 'audio/wav',
              sizeBytes: compact.byteLength,
              bytes: compact,
            });
          } else {
            toast('Som grande demais para envio P2P (recorte para até 30s).', 'warn');
            return true;
          }
        }

        lastBroadcastStopNeeded = true;
        const perPeer = p2pMesh.prepareOutgoingForPeers(
          targetPeers,
          wireClip,
          wireBytes,
          playId,
          state.profile.voiceChannel,
          'personal',
          { deferHashMark: true }
        );
        for (const [peerId, msgs] of perPeer) {
          void (async () => {
            let sentChunks = false;
            for (const m of msgs) {
              if (
                isDestroyed() ||
                revision !== roomRevision ||
                !state.joined ||
                isLocalVoiceMuted() ||
                playToken !== localPlaySeq
              ) {
                return;
              }
              if (m.type === 'soundboard-play' && m.voiceChannel !== state.profile.voiceChannel) return;
              const ok = await rtc.sendDataWithBackpressure(peerId, m);
              if (!ok && revision === roomRevision) {
                p2pMesh.unmarkPeerReceivedHash(peerId, wireClip.hash);
                return;
              }
              if (m.type === 'soundboard-chunk') sentChunks = true;
            }
            if (sentChunks && revision === roomRevision) {
              p2pMesh.markPeerReceivedHash(peerId, wireClip.hash);
            }
          })().catch(() => {});
        }
      }
    } else if (!inVoice && !opts?.preview) {
      toast('Prévia local — entre na chamada de voz para tocar para a sala.', 'info', 2600);
    }

    return true;
  }

  function requestAudioHashFromRoom(hash: string): boolean {
    const rtc = getRtc();
    if (!rtc) return false;
    const norm = hash.toLowerCase();
    const ownerPeerId = deps.getOwnerPeerId?.() ?? null;
    const isPeerChannelOpen = (pid: string): boolean => {
      const peer = rtc.peers.get(pid);
      return Boolean(peer && peer.dc && peer.dc.readyState === 'open');
    };
    const targets: string[] = [];
    if (ownerPeerId && ownerPeerId !== state.peerId && isPeerChannelOpen(ownerPeerId)) {
      targets.push(ownerPeerId);
    }
    for (const pid of rtc.peers.keys()) {
      if (pid !== state.peerId && !targets.includes(pid) && isPeerChannelOpen(pid)) {
        targets.push(pid);
      }
    }
    if (targets.length === 0) return false;
    const sendToTarget = (idx: number): void => {
      if (isDestroyed() || !state.joined) return;
      if (roomAudioCache.has(norm) || p2pMesh.getCachedAudio(hash)) return;
      const targetPeer = targets[idx];
      if (!targetPeer) return;
      const activeRtc = getRtc();
      if (!activeRtc || !isPeerChannelOpen(targetPeer)) {
        if (idx + 1 < targets.length) sendToTarget(idx + 1);
        return;
      }
      const playId = makeUniqueId('rsbreq');
      void activeRtc
        .sendDataWithBackpressure(targetPeer, {
          type: 'soundboard-req',
          hash,
          playId,
        })
        .catch(() => {});
      if (idx + 1 < targets.length) {
        schedulePrefetchTimer(() => {
          if (isDestroyed() || !state.joined) return;
          if (roomAudioCache.has(norm) || p2pMesh.getCachedAudio(hash)) return;
          const stillInRoom =
            pendingRoomPlayByHash.has(norm) ||
            Boolean(deps.getRoomSounds?.().some((r) => r.hash.toLowerCase() === norm));
          if (!stillInRoom) return;
          sendToTarget(idx + 1);
        }, 1500);
      }
    };
    sendToTarget(0);
    return true;
  }

  async function playRoomSound(
    roomSoundId: string,
    opts?: { preview?: boolean }
  ): Promise<boolean> {
    const revision = roomRevision;
    const soundKey = `room:${roomSoundId}`;
    const roomListNow = deps.getRoomSounds?.() ?? [];
    const existingRoomClip = roomListNow.find((s) => s.id === roomSoundId);
    const existingNormHash = existingRoomClip?.hash.toLowerCase() ?? '';
    const pendingNow = existingNormHash ? pendingRoomPlayByHash.get(existingNormHash) : undefined;
    // 2nd click on the SAME currently-playing room sound -> turns it OFF immediately (synchronous before any await)!
    if (
      isLocalSoundActiveOrPending(soundKey, existingRoomClip?.hash) ||
      (pendingNow?.playToken === localPlaySeq &&
        pendingNow.soundId === roomSoundId &&
        Date.now() - pendingNow.requestedAt <= 12_000)
    ) {
      if (existingNormHash) pendingRoomPlayByHash.delete(existingNormHash);
      localPlaySeq += 1;
      pendingLocalSoundKey = null;
      pendingLocalSoundHash = null;
      stopAllLocalPlaybacks(true);
      return true;
    }

    const inVoice = Boolean(state.joined && state.profile.voiceChannel);
    const isPreview = Boolean(opts?.preview) || !inVoice;

    if (!isPreview && inVoice && isLocalVoiceMuted()) {
      stopLocalBroadcastOnMute();
      toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
      return false;
    }

    const playToken = ++localPlaySeq;
    pendingLocalSoundKey = soundKey;
    pendingLocalSoundHash = existingNormHash || null;

    await ensureInitialized();
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    const roomList = deps.getRoomSounds?.() ?? [];
    const clip = roomList.find((s) => s.id === roomSoundId);
    if (!clip) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }

    const normHash = clip.hash.toLowerCase();
    pendingLocalSoundHash = normHash;
    stopAllLocalPlaybacks(true);
    syncPlayingPadStylesNow();

    const cached =
      roomAudioCache.get(normHash) ??
      p2pMesh.getCachedAudio(clip.hash) ??
      (await resolveLocalAudioByHash(clip.hash));
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    if (!cached) {
      if (pendingLocalSoundKey === soundKey) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      syncPlayingPadStylesNow();
      pendingRoomPlayByHash.set(normHash, {
        playToken,
        soundId: clip.id,
        preview: Boolean(opts?.preview),
        requestedAt: Date.now(),
      });
      const requested = requestAudioHashFromRoom(clip.hash);
      if (!requested) pendingRoomPlayByHash.delete(normHash);
      toast(
        requested
          ? `Baixando "${clip.name}" do dono da sala...`
          : `Áudio de "${clip.name}" ainda indisponível nesta conexão.`,
        'info',
        2200
      );
      return false;
    }

    await audio.resumeIfNeeded();
    const buf = await decodeBytesCached(cached.hash, cached.bytes);
    if (playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return false;
    }
    if (!buf) {
      if (pendingLocalSoundKey === soundKey) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      syncPlayingPadStylesNow();
      toast('Formato de áudio incompatível neste dispositivo.', 'err');
      return false;
    }
    pendingLocalSoundKey = null;
    pendingLocalSoundHash = null;

    if (!isPreview && inVoice && isLocalVoiceMuted()) {
      syncPlayingPadStylesNow();
      toast('Você está mutado — desmute o microfone para tocar efeitos na chamada.', 'warn', 2800);
      return false;
    }

    const trim = clampTrimRange(buf.duration, clip.trimStartSec, clip.trimEndSec);
    const playId = makeUniqueId('rsbp');
    const gain = computeEffectiveGain(clip.volume, isPreview);

    stopAllLocalPlaybacks(false);

    const onEnded = (): void => {
      activePlaybacks.delete(playId);
      if (activePlaybacks.size === 0) {
        stopProgressLoop();
        clearPlayingPadStyles();
      } else {
        syncPlayingPadStylesNow();
      }
      syncLiveUi();
    };

    const handle =
      audio.playAudioBuffer(buf, {
        offsetSec: trim.trimStartSec,
        durationSec: trim.effectiveDurationSec,
        gain,
        onEnded,
      }) ?? createSilentFallbackHandle(trim.effectiveDurationSec, onEnded);

    activePlaybacks.set(playId, {
      playId,
      soundId: `room:${clip.id}`,
      hash: clip.hash,
      name: clip.name,
      emoji: clip.emoji,
      senderPeerId: state.peerId,
      senderName: state.profile.name || 'Você',
      isLocal: true,
      isPreview,
      clipVolume: clip.volume,
      startedAt: performance.now(),
      durationMs: Math.round(trim.effectiveDurationSec * 1000),
      handle,
    });
    syncPlayingPadStylesNow();
    syncLiveUi();
    ensureProgressLoop();

    if (!isPreview && inVoice && state.profile.voiceChannel && !isLocalVoiceMuted()) {
      const rtc = getRtc();
      const targetPeers = getVoiceChannelPeerIds();
      if (rtc && targetPeers.length > 0) {
        lastBroadcastStopNeeded = true;
        const perPeer = p2pMesh.prepareOutgoingForPeers(
          targetPeers,
          clip,
          cached.bytes,
          playId,
          state.profile.voiceChannel,
          'room',
          { deferHashMark: true }
        );
        for (const [peerId, msgs] of perPeer) {
          void (async () => {
            let sentChunks = false;
            for (const m of msgs) {
              if (
                isDestroyed() ||
                revision !== roomRevision ||
                !state.joined ||
                isLocalVoiceMuted() ||
                playToken !== localPlaySeq
              ) {
                return;
              }
              if (m.type === 'soundboard-play' && m.voiceChannel !== state.profile.voiceChannel) return;
              const ok = await rtc.sendDataWithBackpressure(peerId, m);
              if (!ok && revision === roomRevision) {
                p2pMesh.unmarkPeerReceivedHash(peerId, clip.hash);
                return;
              }
              if (m.type === 'soundboard-chunk') sentChunks = true;
            }
            if (sentChunks && revision === roomRevision) {
              p2pMesh.markPeerReceivedHash(peerId, clip.hash);
            }
          })().catch(() => {});
        }
      }
    } else if (!inVoice && !opts?.preview) {
      toast('Prévia local — entre na chamada de voz para tocar para a sala.', 'info', 2600);
    }

    return true;
  }

  async function promoteLocalClipToRoom(soundId: string): Promise<void> {
    const revision = roomRevision;
    if (!deps.isRoomOwner?.() || !deps.addRoomSound) {
      toast('Apenas o dono da sala pode adicionar Sons da Sala.', 'warn');
      return;
    }
    const clip = clips.find((c) => c.id === soundId);
    if (!clip) return;
    let bytes = await store.getBlob(clip.id);
    if (!bytes || bytes.byteLength === 0) {
      toast('Não foi possível ler o áudio deste som.', 'err');
      return;
    }
    let finalMime = clip.mime;
    let finalHash = clip.hash;
    let durationMs = clip.durationMs;
    let trimStartSec = clip.trimStartSec;
    let trimEndSec = clip.trimEndSec;
    if (bytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) {
      const decoded = await decodeBytesCached(clip.hash, bytes);
      if (decoded) {
        const trim = clampTrimRange(decoded.duration, clip.trimStartSec, clip.trimEndSec);
        const compact = encodeTrimmedWavFromBuffer(decoded, trim.trimStartSec, trim.trimEndSec);
        if (compact.byteLength <= SOUNDBOARD_MAX_WIRE_BYTES) {
          bytes = compact;
          finalMime = 'audio/wav';
          finalHash = await computeSoundHash(compact);
          durationMs = Math.round(trim.effectiveDurationSec * 1000);
          trimStartSec = 0;
          trimEndSec = trim.effectiveDurationSec;
        }
      }
    }
    if (bytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) {
      toast('Som grande demais para enviar como Som da Sala (máx 4 MB).', 'warn');
      return;
    }
    if (isDestroyed() || revision !== roomRevision || !deps.isRoomOwner?.()) return;
    const added = await deps.addRoomSound({
      hash: finalHash.toLowerCase(),
      name: clip.name,
      emoji: clip.emoji,
      mime: finalMime,
      sizeBytes: bytes.byteLength,
      durationMs,
      trimStartSec,
      trimEndSec,
      volume: clip.volume,
      peaks: clip.peaks,
    });
    if (isDestroyed() || revision !== roomRevision) return;
    if (added) {
      const cachedAudio: SoundboardCachedAudio = {
        hash: finalHash.toLowerCase(),
        mime: finalMime,
        sizeBytes: bytes.byteLength,
        bytes,
      };
      roomAudioCache.set(cachedAudio.hash, cachedAudio);
      p2pMesh.putCachedAudio(cachedAudio);
    }
    renderLibrary();
  }

  function handleRoomSoundboardChanged(sounds: readonly RoomSoundboardClipMeta[]): void {
    clearPrefetchTimers();
    const activeRoomHashes = new Set(sounds.map((s) => s.hash.toLowerCase()));
    for (const hash of pendingRoomPlayByHash.keys()) {
      if (!activeRoomHashes.has(hash)) pendingRoomPlayByHash.delete(hash);
    }
    for (const cachedHash of Array.from(roomAudioCache.keys())) {
      if (!activeRoomHashes.has(cachedHash)) {
        roomAudioCache.delete(cachedHash);
      }
    }
    // Prefetch any missing Room Sound audio bytes from the Owner so clicks play with 0ms delay
    if (sounds.length > 0 && !deps.isRoomOwner?.()) {
      let delay = 0;
      for (const s of sounds) {
        const normHash = s.hash.toLowerCase();
        const existing = p2pMesh.getCachedAudio(s.hash);
        if (existing) {
          roomAudioCache.set(normHash, existing);
          continue;
        }
        if (
          roomAudioCache.has(normHash) ||
          builtinPack.hasHash(normHash) ||
          clips.some((c) => c.hash.toLowerCase() === normHash)
        ) {
          continue;
        }
        const targetHash = s.hash;
        schedulePrefetchTimer(() => {
          if (isDestroyed() || !state.joined) return;
          const stillListed = Boolean(
            deps.getRoomSounds?.().some((r) => r.hash.toLowerCase() === normHash)
          );
          if (!stillListed) return;
          if (roomAudioCache.has(normHash) || p2pMesh.getCachedAudio(targetHash)) return;
          requestAudioHashFromRoom(targetHash);
        }, delay);
        delay += 220;
      }
    }
    if (panelOpen && !editorOpen) {
      renderLibrary();
    }
  }

  function refreshPermissionsUi(): void {
    stopDisallowedPlaybacks();
    if (panelOpen) {
      if (editorOpen) {
        syncEditorUi();
      } else {
        renderLibrary();
      }
    }
  }

  async function playRemoteClip(
    fromPeerId: string,
    packet: SoundboardPlayWireMessage,
    cachedAudio: SoundboardCachedAudio,
    isCurrent: () => boolean
  ): Promise<void> {
    if (isDestroyed() || !state.joined) return;
    if (mutedPeers.has(fromPeerId)) return;
    if (!state.profile.voiceChannel || packet.voiceChannel !== state.profile.voiceChannel) return;
    if (deps.canPeerPlaySoundboard && !deps.canPeerPlaySoundboard(fromPeerId, packet)) return;

    const peer = state.peers.get(fromPeerId);
    if (peer && (peer.muted || peer.deafened)) return;
    const senderName = sanitizeSafeName(peer?.name, 'Participante');

    // Record in recent room clips even if currently muted so user can still inspect/save later
    p2pMesh.recordRecentRemote({
      hash: packet.hash,
      name: packet.name,
      emoji: packet.emoji,
      mime: cachedAudio.mime,
      sizeBytes: cachedAudio.sizeBytes,
      durationMs: packet.durationMs,
      trimStartSec: packet.trimStartSec,
      trimEndSec: packet.trimEndSec,
      volume: packet.volume,
      senderPeerId: fromPeerId,
      senderName,
      playedAt: Date.now(),
    });
    if (panelOpen && !editorOpen && activeTab === 'recent') {
      renderGrid();
    }

    if (state.profile.deafened || soundboardMuted || masterVolume <= 0) return;

    await audio.resumeIfNeeded();
    const buf = await decodeBytesCached(cachedAudio.hash, cachedAudio.bytes);
    if (
      !buf ||
      !isCurrent() ||
      !state.joined ||
      mutedPeers.has(fromPeerId) ||
      packet.voiceChannel !== state.profile.voiceChannel
    ) {
      return;
    }
    const latestPeer = state.peers.get(fromPeerId);
    if (latestPeer && (latestPeer.muted || latestPeer.deafened)) return;
    if (deps.canPeerPlaySoundboard && !deps.canPeerPlaySoundboard(fromPeerId, packet)) return;

    const gain = computeEffectiveGain(packet.volume, false);
    if (gain <= 0) return;

    // Exclusive per-sender playback: if this peer already had an effect playing, replace it cleanly
    stopAllPlaybacks({ onlyPeerId: fromPeerId });
    enforceRemotePolyphony(fromPeerId);
    const trim = clampTrimRange(buf.duration, packet.trimStartSec, packet.trimEndSec);
    const localPlayId = `${fromPeerId}:${packet.playId}`;

    const handle = audio.playAudioBuffer(buf, {
      offsetSec: trim.trimStartSec,
      durationSec: trim.effectiveDurationSec,
      gain,
      onEnded: () => {
        activePlaybacks.delete(localPlayId);
        if (activePlaybacks.size === 0) {
          stopProgressLoop();
          clearPlayingPadStyles();
        }
        syncLiveUi();
      },
    });
    if (!handle) return;

    activePlaybacks.set(localPlayId, {
      playId: localPlayId,
      soundId: null,
      hash: packet.hash,
      name: packet.name,
      emoji: packet.emoji,
      senderPeerId: fromPeerId,
      senderName,
      isLocal: false,
      isPreview: false,
      clipVolume: packet.volume,
      startedAt: performance.now(),
      durationMs: Math.round(trim.effectiveDurationSec * 1000),
      handle,
    });
    syncLiveUi();
    ensureProgressLoop();
  }

  // ---------------------------------------------------------------------------
  // P2P DataChannel Handler (Called from room-session-controller.ts)
  // ---------------------------------------------------------------------------

  async function processIncomingP2PMessage(
    fromPeerId: string,
    msg: Record<string, unknown>,
    isCurrent: () => boolean
  ): Promise<void> {
    if (!isCurrent()) return;
    // Ensure built-in 2,000-meme hash index is loaded BEFORE synchronous canPeerPlay verification!
    if (msg.type === 'soundboard-play' && msg.scope === 'builtin' && !builtinPack.isLoaded()) {
      const loaded = await builtinPack.loadIndex();
      if (builtinMemes.length === 0) setBuiltinMemesShuffled(loaded);
      if (!isCurrent()) return;
    }
    const action = await p2pMesh.handleIncomingMessage(fromPeerId, msg, {
      localVoiceChannel: state.profile.voiceChannel,
      resolveLocalAudio: resolveLocalAudioByHash,
      canPeerPlay: deps.canPeerPlaySoundboard,
      onAudioCached: (cachedAudio) => {
        if (!isCurrent()) return;
        const norm = cachedAudio.hash.toLowerCase();
        if (deps.getRoomSounds?.().some((r) => r.hash.toLowerCase() === norm)) {
          roomAudioCache.set(norm, cachedAudio);
        }
        const pending = pendingRoomPlayByHash.get(norm);
        if (pending) {
          pendingRoomPlayByHash.delete(norm);
          if (pending.playToken === localPlaySeq && Date.now() - pending.requestedAt <= 12_000) {
            void playRoomSound(pending.soundId, { preview: pending.preview });
          }
        }
        if (panelOpen && !editorOpen && activeTab === 'room') {
          renderGrid();
        }
      },
    });
    if (!isCurrent()) return;

    if (action.kind === 'play') {
      await playRemoteClip(action.fromPeerId, action.packet, action.audio, isCurrent);
    } else if (action.kind === 'request-audio') {
      const rtc = getRtc();
      if (rtc && !mutedPeers.has(fromPeerId) && !state.profile.deafened) {
        void rtc
          .sendDataWithBackpressure(action.toPeerId, {
            type: 'soundboard-req',
            hash: action.hash,
            playId: action.playId,
          })
          .catch(() => {});
      }
    } else if (action.kind === 'serve-audio') {
      const rtc = getRtc();
      if (!rtc) return;
      const normHash = action.hash.toLowerCase();
      const serveKey = `${action.toPeerId}:${normHash}`;
      if (activeServes.has(serveKey)) return;
      let peerActiveCount = 0;
      const peerPrefix = `${action.toPeerId}:`;
      for (const k of activeServes) {
        if (k.startsWith(peerPrefix)) peerActiveCount += 1;
      }
      if (peerActiveCount >= 2) return;
      activeServes.add(serveKey);
      void (async () => {
        try {
          const found =
            roomAudioCache.get(normHash) ??
            p2pMesh.getCachedAudio(action.hash) ??
            (await resolveLocalAudioByHash(action.hash));
          if (!found || !isCurrent()) return;
          const chunks = p2pMesh.buildAudioChunks(found.hash, found.mime, found.bytes);
          for (const chunk of chunks) {
            if (!isCurrent()) return;
            const ok = await rtc.sendDataWithBackpressure(action.toPeerId, chunk);
            if (!ok) return;
          }
          if (isCurrent()) p2pMesh.markPeerReceivedHash(action.toPeerId, found.hash);
        } finally {
          if (isCurrent()) activeServes.delete(serveKey);
        }
      })().catch(() => {});
    } else if (action.kind === 'stop') {
      if (action.playId) {
        stopSinglePlayback(`${action.fromPeerId}:${action.playId}`, false);
      } else {
        stopAllPlaybacks({ onlyPeerId: action.fromPeerId });
      }
    }
  }

  function handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === 'string' ? msg.type : '';
    if (!type.startsWith('soundboard-')) return false;

    if (!state.joined || isDestroyed()) return true;
    const session = peerSessions.get(fromPeerId) ?? Symbol();
    peerSessions.set(fromPeerId, session);
    const isCurrent = () => !isDestroyed() && state.joined && peerSessions.get(fromPeerId) === session;
    const prev = peerMsgQueues.get(fromPeerId) ?? Promise.resolve();
    const next = prev
      .then(() => processIncomingP2PMessage(fromPeerId, msg, isCurrent))
      .catch(() => {});
    peerMsgQueues.set(fromPeerId, next);
    void next.finally(() => {
      if (peerMsgQueues.get(fromPeerId) === next) {
        peerMsgQueues.delete(fromPeerId);
      }
    });

    return true;
  }

  function handlePeerDisconnected(peerId: string): void {
    peerSessions.delete(peerId);
    for (const key of activeServes) {
      if (key.startsWith(`${peerId}:`)) activeServes.delete(key);
    }
    peerMsgQueues.delete(peerId);
    p2pMesh.markPeerDisconnected(peerId);
    stopAllPlaybacks({ onlyPeerId: peerId });
  }

  function handleRoomReset(): void {
    roomRevision += 1;
    peerSessions.clear();
    cancelDecodedCacheIdleEvict();
    if (sbSearchDebounceTimer) {
      clearTimeout(sbSearchDebounceTimer);
      sbSearchDebounceTimer = null;
    }
    if (sbScrollRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(sbScrollRafId);
      sbScrollRafId = 0;
    }
    decodedCache.clear();
    decodedCacheBytes = 0;
    clearPrefetchTimers();
    peerMsgQueues.clear();
    activeServes.clear();
    roomAudioCache.clear();
    stopAllPlaybacks({ broadcastLocalStop: false });
    p2pMesh.resetSession();
    mutedPeers.clear();
    pendingRoomPlayByHash.clear();
    builtinPack.clearCaches();
    builtinPack = new BuiltinSoundPackStore();
    builtinMemes = [];
    builtinFilteredCache = [];
    builtinLoadStarted = false;
    if (activeTab === 'room') {
      activeTab = 'memes';
    }
    if (panelOpen) {
      setPanelOpen(false);
    } else {
      clearGridDom();
    }
    syncLiveUi();
  }

  // ---------------------------------------------------------------------------
  // Save Remote Sound to Local Unlimited Library ("Steal Sound" 1-Click!)
  // ---------------------------------------------------------------------------

  const savingRemoteHashes = new Set<string>();

  async function saveRemoteSoundToLibrary(hash: string): Promise<boolean> {
    const norm = hash.toLowerCase();
    if (savingRemoteHashes.has(norm)) return false;
    savingRemoteHashes.add(norm);
    try {
      await ensureInitialized();
      if (isDestroyed()) return false;
      const cached = roomAudioCache.get(norm) ?? p2pMesh.getCachedAudio(hash);
      const recent = p2pMesh.listRecentRemote().find((r) => r.hash.toLowerCase() === norm);
      const roomMeta = deps.getRoomSounds?.().find((r) => r.hash.toLowerCase() === norm);
      const metaSource = recent ?? roomMeta;
      if (!cached) {
        toast('Áudio não está mais em cache nesta sessão.', 'warn');
        return false;
      }
      if (clips.some((c) => c.hash.toLowerCase() === norm)) {
        toast('Este som já está salvo no seu Soundboard.', 'info');
        return true;
      }

      let durationMs = metaSource?.durationMs ?? 1500;
      let peaks = normalizeSoundPeaks(roomMeta?.peaks ?? null);
      const decoded = await decodeBytesCached(cached.hash, cached.bytes);
      if (isDestroyed()) return false;
      if (decoded) {
        durationMs = Math.max(100, Math.round(decoded.duration * 1000));
        peaks = extractAudioPeaks(decoded);
      }
      const trim = clampTrimRange(
        durationMs / 1000,
        metaSource?.trimStartSec ?? 0,
        metaSource?.trimEndSec ?? 0
      );
      const now = Date.now();
      const record: SoundboardClipRecord = {
        id: makeUniqueId('sb'),
        hash: cached.hash,
        name: sanitizeSoundName(metaSource?.name ?? 'Som da Sala'),
        emoji: sanitizeSoundEmoji(metaSource?.emoji ?? '🔊'),
        mime: cached.mime,
        sizeBytes: cached.bytes.byteLength,
        durationMs,
        trimStartSec: trim.trimStartSec,
        trimEndSec: trim.trimEndSec,
        volume: clampSoundVolume(metaSource?.volume ?? 1.0),
        hotkey: '',
        favorite: false,
        peaks,
        createdAt: now,
        updatedAt: now,
        bytes: cached.bytes,
      };
      const saveRes = await store.putClip(record);
      if (isDestroyed()) return false;
      const { bytes: _bytes, ...meta } = record;
      clips.push(meta);
      renderLibrary();
      syncLiveUi();
      toast(
        saveRes.persisted
          ? `"${meta.name}" salvo no seu Soundboard!`
          : `"${meta.name}" salvo apenas nesta sessão (armazenamento local cheio).`,
        saveRes.persisted ? 'ok' : 'warn',
        saveRes.persisted ? 2400 : 4200
      );
      return true;
    } finally {
      savingRemoteHashes.delete(norm);
    }
  }

  async function previewRemoteSound(hash: string): Promise<void> {
    const revision = roomRevision;
    const soundKey = `recent:${hash.toLowerCase()}`;
    if (isLocalSoundActiveOrPending(soundKey, hash)) {
      localPlaySeq += 1;
      pendingLocalSoundKey = null;
      pendingLocalSoundHash = null;
      stopAllLocalPlaybacks(true);
      return;
    }
    const cached = p2pMesh.getCachedAudio(hash);
    const recent = p2pMesh.listRecentRemote().find((r) => r.hash === hash);
    if (!cached) return;
    const playToken = ++localPlaySeq;
    pendingLocalSoundKey = soundKey;
    pendingLocalSoundHash = hash.toLowerCase();
    stopAllLocalPlaybacks(true);
    await audio.resumeIfNeeded();
    const buf = await decodeBytesCached(cached.hash, cached.bytes);
    if (!buf || playToken !== localPlaySeq || isDestroyed() || revision !== roomRevision) {
      if (playToken === localPlaySeq) {
        pendingLocalSoundKey = null;
        pendingLocalSoundHash = null;
      }
      return;
    }
    pendingLocalSoundKey = null;
    pendingLocalSoundHash = null;
    const gain = computeEffectiveGain(recent?.volume ?? 1.0, true);
    if (gain <= 0) {
      toast('Volume do Soundboard está silenciado.', 'info', 2000);
      return;
    }
    const trim = clampTrimRange(buf.duration, recent?.trimStartSec ?? 0, recent?.trimEndSec ?? 0);
    const playId = makeUniqueId('sbprev');
    const handle = audio.playAudioBuffer(buf, {
      offsetSec: trim.trimStartSec,
      durationSec: trim.effectiveDurationSec,
      gain,
      onEnded: () => {
        activePlaybacks.delete(playId);
        if (activePlaybacks.size === 0) stopProgressLoop();
        syncLiveUi();
      },
    });
    if (!handle) return;
    activePlaybacks.set(playId, {
      playId,
      soundId: soundKey,
      hash,
      name: recent?.name ?? 'Prévia',
      emoji: recent?.emoji ?? '🔊',
      senderPeerId: state.peerId,
      senderName: 'Prévia',
      isLocal: true,
      isPreview: true,
      clipVolume: recent?.volume ?? 1.0,
      startedAt: performance.now(),
      durationMs: Math.round(trim.effectiveDurationSec * 1000),
      handle,
    });
    syncLiveUi();
    ensureProgressLoop();
  }

  // ---------------------------------------------------------------------------
  // Bulk Import (Drag-and-Drop / Multi-File Picker)
  // ---------------------------------------------------------------------------

  async function importAudioFilesBulk(fileList: FileList | File[]): Promise<void> {
    await ensureInitialized();
    const files = Array.from(fileList);
    if (files.length === 0) return;

    // Single file when editor is already open -> load into editor for trimming
    if (editorOpen && files.length === 1) {
      await loadFileIntoEditor(files[0]!);
      return;
    }

    let added = 0;
    let skipped = 0;
    for (const file of files) {
      if (isDestroyed()) return;
      const mime = sanitizeSoundMime(file.type, file.name);
      if (!mime || file.size <= 0 || file.size > SOUNDBOARD_MAX_IMPORT_BYTES) {
        skipped += 1;
        continue;
      }
      try {
        const rawBuf = await file.arrayBuffer();
        let bytes: Uint8Array = new Uint8Array(rawBuf);
        let finalMime = mime;
        const decoded = await audio.decodeAudioBuffer(rawBuf);
        if (!decoded || decoded.duration <= 0) {
          skipped += 1;
          continue;
        }
        const defaultEnd = Math.min(decoded.duration, Math.min(12, SOUNDBOARD_MAX_PLAY_SEC));
        let trim = clampTrimRange(decoded.duration, 0, decoded.duration <= SOUNDBOARD_MAX_PLAY_SEC ? decoded.duration : defaultEnd);
        let peaks = extractAudioPeaks(decoded);
        let durationMs = Math.max(100, Math.round(decoded.duration * 1000));
        let bufferToCache: AudioBuffer | null = decoded;

        // Auto-compact oversized files (> 3.5 MiB) into a clean trimmed PCM WAV slice so P2P stays blazing fast
        if (bytes.byteLength > 3.5 * 1024 * 1024) {
          const compactWav = encodeTrimmedWavFromBuffer(decoded, trim.trimStartSec, trim.trimEndSec);
          if (compactWav.byteLength <= SOUNDBOARD_MAX_WIRE_BYTES) {
            bytes = compactWav;
            finalMime = 'audio/wav';
            durationMs = Math.round(trim.effectiveDurationSec * 1000);
            trim = clampTrimRange(trim.effectiveDurationSec, 0, trim.effectiveDurationSec);
            const reDecoded = await audio.decodeAudioBuffer(compactWav.buffer.slice(0) as ArrayBuffer);
            if (reDecoded) {
              peaks = extractAudioPeaks(reDecoded);
              bufferToCache = reDecoded;
            } else {
              bufferToCache = null;
            }
          } else {
            skipped += 1;
            continue;
          }
        }

        const hash = await computeSoundHash(bytes);
        if (bufferToCache) {
          putCachedBuffer(hash, bufferToCache);
        }
        const now = Date.now() + added;
        const record: SoundboardClipRecord = {
          id: makeUniqueId('sb'),
          hash,
          name: sanitizeSoundName(stripAudioExtension(file.name), 'Som'),
          emoji: SOUNDBOARD_EMOJIS[(clips.length + added) % SOUNDBOARD_EMOJIS.length] ?? '🔊',
          mime: finalMime,
          sizeBytes: bytes.byteLength,
          durationMs,
          trimStartSec: trim.trimStartSec,
          trimEndSec: trim.trimEndSec,
          volume: 1.0,
          hotkey: '',
          favorite: false,
          peaks,
          createdAt: now,
          updatedAt: now,
          bytes,
        };
        const saveRes = await store.putClip(record);
        if (!saveRes.persisted && added === 0) {
          toast('Armazenamento local cheio — alguns sons ficarão salvos apenas nesta sessão.', 'warn', 4200);
        }
        const { bytes: _b, ...meta } = record;
        clips.push(meta);
        added += 1;
      } catch {
        skipped += 1;
      }
    }

    renderLibrary();
    if (added > 0) {
      toast(
        added === 1
          ? '1 som adicionado ao Soundboard!'
          : `${added} sons adicionados ao Soundboard!`,
        'ok',
        2600
      );
    }
    if (skipped > 0) {
      toast(
        skipped === 1
          ? '1 arquivo ignorado (use MP3, WAV, OGG, WebM, M4A ou FLAC até 12 MB).'
          : `${skipped} arquivos ignorados (formato inválido ou acima de 12 MB).`,
        'warn',
        3400
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Inline Editor (Add / Edit / Trim / Direct Mic Recorder)
  // ---------------------------------------------------------------------------

  function stopEditorPreview(): void {
    if (editorPreviewHandle) {
      try {
        editorPreviewHandle.stop();
      } catch {
        // ignore
      }
      editorPreviewHandle = null;
    }
    els.btnSbEditorPreview.textContent = 'Testar';
    if (activePlaybacks.size === 0 && !editorPreviewHandle) {
      scheduleDecodedCacheIdleEvict();
    }
  }

  function cleanupMicRecorder(): void {
    micRevision += 1;
    if (micRecTimer) {
      clearInterval(micRecTimer);
      micRecTimer = null;
    }
    const rec = micRecRecorder;
    micRecRecorder = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onerror = null;
      rec.onstop = null;
    }
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    const stream = micRecStream;
    micRecStream = null;
    if (stream) {
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
    micRecActive = false;
    micRecStarting = false;
    micRecChunks = [];
    els.btnSbRecMic.classList.remove('is-recording');
    els.btnSbRecMic.setAttribute('aria-pressed', 'false');
    els.sbRecMicLabel.textContent = 'Gravar do Mic';
  }

  async function toggleEditorMicRecording(): Promise<void> {
    if (micRecActive) {
      micRecCancelled = false;
      if (micRecRecorder && micRecRecorder.state !== 'inactive') {
        try {
          micRecRecorder.stop();
        } catch {
          cleanupMicRecorder();
        }
      } else {
        cleanupMicRecorder();
      }
      return;
    }
    if (micRecStarting) return;

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showEditorError('Gravação pelo microfone não é suportada neste navegador.');
      return;
    }

    clearEditorError();
    stopEditorPreview();
    micRecStarting = true;
    const revision = ++micRevision;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: state.audioSettings.deviceId ? { ideal: state.audioSettings.deviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch {
      if (revision !== micRevision) return;
      micRecStarting = false;
      showEditorError('Permissão de microfone negada ou dispositivo indisponível.');
      return;
    }

    if (revision !== micRevision || isDestroyed() || !editorOpen || !panelOpen) {
      if (revision === micRevision) micRecStarting = false;
      for (const t of stream.getTracks()) t.stop();
      return;
    }

    const candidates = isIosDevice()
      ? ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']
      : ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4'];
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported?.(m)) ?? '';

    try {
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      micRecStream = stream;
      micRecRecorder = rec;
      micRecChunks = [];
      micRecStartedAt = Date.now();
      micRecCancelled = false;
      micRecActive = true;
      micRecStarting = false;

      els.btnSbRecMic.classList.add('is-recording');
      els.btnSbRecMic.setAttribute('aria-pressed', 'true');
      els.sbRecMicLabel.textContent = 'Parar (0.0s)';

      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) micRecChunks.push(ev.data);
      };
      rec.onerror = () => {
        cleanupMicRecorder();
        showEditorError('Erro ao gravar áudio do microfone.');
      };
      rec.onstop = () => {
        const cancelled = micRecCancelled;
        const chunks = micRecChunks.slice();
        const recMime = sanitizeSoundMime(rec.mimeType || mimeType || 'audio/webm') ?? 'audio/webm';
        cleanupMicRecorder();
        if (cancelled || isDestroyed() || !editorOpen || chunks.length === 0) return;
        const blob = new Blob(chunks, { type: recMime });
        void loadBlobIntoEditor(blob, recMime, 'Gravação do Mic');
      };

      rec.start(200);
      micRecTimer = setInterval(() => {
        const elapsedMs = Date.now() - micRecStartedAt;
        els.sbRecMicLabel.textContent = `Parar (${(elapsedMs / 1000).toFixed(1)}s)`;
        if (elapsedMs >= MAX_MIC_CLIP_MS) {
          void toggleEditorMicRecording();
        }
      }, 100);
    } catch {
      for (const t of stream.getTracks()) t.stop();
      cleanupMicRecorder();
      showEditorError('Não foi possível iniciar a gravação de áudio.');
    }
  }

  function showEditorError(msg: string): void {
    els.sbEditorError.textContent = msg;
    els.sbEditorError.classList.remove('hidden');
  }

  function clearEditorError(): void {
    els.sbEditorError.textContent = '';
    els.sbEditorError.classList.add('hidden');
  }

  async function loadBlobIntoEditor(blob: Blob, mime: string, displayName: string): Promise<void> {
    const revision = ++editorRevision;
    clearEditorError();
    stopEditorPreview();
    if (blob.size <= 0 || blob.size > SOUNDBOARD_MAX_IMPORT_BYTES) {
      showEditorError(`Arquivo inválido ou maior que ${formatFileSize(SOUNDBOARD_MAX_IMPORT_BYTES)}.`);
      return;
    }
    const rawBuf = await blob.arrayBuffer();
    if (isDestroyed() || revision !== editorRevision || !editorOpen || !panelOpen) return;
    const decoded = await audio.decodeAudioBuffer(rawBuf);
    if (isDestroyed() || revision !== editorRevision || !editorOpen || !panelOpen) return;
    if (!decoded || decoded.duration <= 0) {
      showEditorError('Não foi possível decodificar este arquivo de áudio.');
      return;
    }

    const defaultEnd = Math.min(decoded.duration, Math.min(10, SOUNDBOARD_MAX_PLAY_SEC));
    const trim = clampTrimRange(
      decoded.duration,
      0,
      decoded.duration <= SOUNDBOARD_MAX_PLAY_SEC ? decoded.duration : defaultEnd
    );

    draft.bytes = new Uint8Array(rawBuf);
    draft.mime = mime;
    draft.fileName = displayName;
    draft.decodedBuffer = decoded;
    draft.durationSec = decoded.duration;
    draft.trimStartSec = trim.trimStartSec;
    draft.trimEndSec = trim.trimEndSec;
    draft.peaks = extractAudioPeaks(decoded, 40);
    draft.audioModified = true;
    if (!draft.name.trim()) {
      draft.name = sanitizeSoundName(stripAudioExtension(displayName), 'Meu Som');
      els.sbEditName.value = draft.name;
    }

    syncEditorUi();
  }

  async function loadFileIntoEditor(file: File): Promise<void> {
    const mime = sanitizeSoundMime(file.type, file.name);
    if (!mime) {
      showEditorError('Formato não suportado. Use MP3, WAV, OGG, WebM, M4A ou FLAC.');
      return;
    }
    await loadBlobIntoEditor(file, mime, file.name);
  }

  async function openEditor(editClipId?: string | null): Promise<void> {
    const revision = ++editorRevision;
    await ensureInitialized();
    if (isDestroyed() || revision !== editorRevision || !panelOpen) return;
    stopEditorPreview();
    micRecCancelled = true;
    cleanupMicRecorder();
    clearEditorError();
    listeningHotkey = false;

    if (editClipId) {
      const existing = clips.find((c) => c.id === editClipId);
      if (!existing) return;
      const bytes = await store.getBlob(existing.id);
      if (isDestroyed() || revision !== editorRevision || !panelOpen) return;
      const decoded = bytes ? await decodeBytesCached(existing.hash, bytes) : null;
      if (isDestroyed() || revision !== editorRevision || !panelOpen) return;
      const durSec = decoded?.duration ?? Math.max(SOUNDBOARD_MIN_PLAY_SEC, existing.durationMs / 1000);
      const trim = clampTrimRange(durSec, existing.trimStartSec, existing.trimEndSec);

      draft = {
        editingId: existing.id,
        bytes,
        mime: existing.mime,
        fileName: `${existing.name} (${formatFileSize(existing.sizeBytes)})`,
        decodedBuffer: decoded,
        durationSec: durSec,
        trimStartSec: trim.trimStartSec,
        trimEndSec: trim.trimEndSec,
        peaks: decoded ? extractAudioPeaks(decoded, 40) : normalizeSoundPeaks(existing.peaks, 40),
        name: existing.name,
        emoji: existing.emoji,
        volume: existing.volume,
        hotkey: existing.hotkey,
        favorite: existing.favorite,
        audioModified: false,
        asRoomSound: false,
      };
      els.sbEditorTitle.textContent = 'Editar Som';
    } else {
      draft = createEmptyDraft();
      draft.emoji = SOUNDBOARD_EMOJIS[clips.length % SOUNDBOARD_EMOJIS.length] ?? '🔊';
      draft.asRoomSound = Boolean(deps.isRoomOwner?.() && activeTab === 'room');
      els.sbEditorTitle.textContent = draft.asRoomSound ? 'Adicionar Som da Sala' : 'Adicionar Som';
    }

    editorOpen = true;
    els.soundboardLibraryView.classList.add('hidden');
    els.soundboardEditorView.classList.remove('hidden');
    syncEditorUi();
    els.sbEditName.focus();
  }

  function closeEditor(): void {
    editorRevision += 1;
    stopEditorPreview();
    micRecCancelled = true;
    cleanupMicRecorder();
    listeningHotkey = false;
    editorOpen = false;
    draft = createEmptyDraft();
    els.soundboardEditorView.classList.add('hidden');
    els.soundboardLibraryView.classList.remove('hidden');
    renderLibrary();
  }

  function syncEditorUi(): void {
    els.sbEditName.value = draft.name;
    els.sbEditEmoji.value = draft.emoji;
    const volPct = Math.round(clampSoundVolume(draft.volume) * 100);
    els.sbEditVol.value = String(volPct);
    els.sbEditVolVal.textContent = `${volPct}%`;

    els.btnSbEditHotkey.classList.toggle('is-listening', listeningHotkey);
    els.btnSbEditHotkey.textContent = listeningHotkey
      ? 'Pressione o atalho (Esc cancela)...'
      : draft.hotkey
        ? formatHotkeyLabel(draft.hotkey)
        : 'Definir atalho...';
    els.btnSbClearHotkey.classList.toggle('hidden', !draft.hotkey && !listeningHotkey);

    // Owner-only "Add as Room Sound" option inside Editor
    const showRoomOption = Boolean(deps.isRoomOwner?.() && !draft.editingId);
    els.sbEditAsRoomWrap.classList.toggle('hidden', !showRoomOption);
    els.sbEditAsRoom.checked = showRoomOption && draft.asRoomSound;

    // Emoji quick grid active state
    els.sbEmojiGrid.querySelectorAll<HTMLButtonElement>('.sb-emoji-opt').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.sbEmoji === draft.emoji);
    });

    if (draft.bytes && draft.durationSec > 0) {
      els.sbEditorFileMeta.textContent = `${draft.fileName} · ${formatFileSize(draft.bytes.byteLength)}`;
      els.sbTrimBox.classList.remove('hidden');

      const maxDur = Math.max(SOUNDBOARD_MIN_PLAY_SEC, draft.durationSec);
      const step = maxDur > 60 ? '0.2' : '0.05';
      els.sbTrimStart.min = '0';
      els.sbTrimStart.max = String(Math.max(0, maxDur - SOUNDBOARD_MIN_PLAY_SEC));
      els.sbTrimStart.step = step;
      els.sbTrimStart.value = String(draft.trimStartSec);

      els.sbTrimEnd.min = String(Math.min(maxDur, SOUNDBOARD_MIN_PLAY_SEC));
      els.sbTrimEnd.max = String(maxDur);
      els.sbTrimEnd.step = step;
      els.sbTrimEnd.value = String(draft.trimEndSec);

      const eff = Math.max(SOUNDBOARD_MIN_PLAY_SEC, draft.trimEndSec - draft.trimStartSec);
      els.sbTrimRangeLabel.textContent = `${draft.trimStartSec.toFixed(1)}s – ${draft.trimEndSec.toFixed(1)}s (${eff.toFixed(1)}s)`;

      const leftPct = Math.max(0, Math.min(100, (draft.trimStartSec / maxDur) * 100));
      const widthPct = Math.max(1, Math.min(100 - leftPct, (eff / maxDur) * 100));
      els.sbTrimWindow.style.setProperty('--trim-left', `${leftPct.toFixed(2)}%`);
      els.sbTrimWindow.style.setProperty('--trim-width', `${widthPct.toFixed(2)}%`);

      els.sbTrimWave.innerHTML = draft.peaks
        .map((p) => `<span style="height:${Math.max(12, p)}%"></span>`)
        .join('');
    } else {
      els.sbEditorFileMeta.textContent = 'Escolha um áudio ou grave do microfone';
      els.sbTrimBox.classList.add('hidden');
    }
  }

  async function saveEditorDraft(): Promise<void> {
    if (savingDraft) return;
    const revision = editorRevision;
    const roomAtStart = roomRevision;
    clearEditorError();
    stopEditorPreview();

    const name = sanitizeSoundName(els.sbEditName.value, '');
    if (!name) {
      showEditorError('Dê um nome para o som.');
      els.sbEditName.focus();
      return;
    }
    if (!draft.bytes || draft.bytes.byteLength === 0) {
      showEditorError('Selecione um arquivo de áudio ou grave pelo microfone.');
      return;
    }

    savingDraft = true;
    try {
      const emoji = sanitizeSoundEmoji(els.sbEditEmoji.value || draft.emoji, '🔊');
      const volume = clampSoundVolume(Number(els.sbEditVol.value) / 100, 1.0);
      const hotkey = normalizeHotkeyString(draft.hotkey);

      let finalBytes = draft.bytes;
      let finalMime = draft.mime;
      let finalDurationSec = draft.durationSec || 1;
      let trim = clampTrimRange(finalDurationSec, draft.trimStartSec, draft.trimEndSec);
      let peaks = normalizeSoundPeaks(draft.peaks);

      // Compact trimmed slice into WAV if original exceeds wire cap or user trimmed a heavy file significantly
      const heavilyTrimmedLargeFile =
        draft.decodedBuffer &&
        finalBytes.byteLength > 450 * 1024 &&
        trim.effectiveDurationSec < finalDurationSec * 0.65;
      if (draft.decodedBuffer && (finalBytes.byteLength > 3.5 * 1024 * 1024 || heavilyTrimmedLargeFile)) {
        const compactWav = encodeTrimmedWavFromBuffer(draft.decodedBuffer, trim.trimStartSec, trim.trimEndSec);
        if (compactWav.byteLength < finalBytes.byteLength && compactWav.byteLength <= SOUNDBOARD_MAX_WIRE_BYTES) {
          finalBytes = compactWav;
          finalMime = 'audio/wav';
          finalDurationSec = trim.effectiveDurationSec;
          trim = clampTrimRange(finalDurationSec, 0, finalDurationSec);
          const reDecoded = await audio.decodeAudioBuffer(compactWav.buffer.slice(0) as ArrayBuffer);
          if (isDestroyed() || revision !== editorRevision || !editorOpen) return;
          if (reDecoded) peaks = extractAudioPeaks(reDecoded);
        }
      }

      if (finalBytes.byteLength > SOUNDBOARD_MAX_WIRE_BYTES) {
        showEditorError(
          `Áudio acima do limite P2P (${formatFileSize(SOUNDBOARD_MAX_WIRE_BYTES)}). Recorte um trecho menor.`
        );
        return;
      }

      const hash = (await computeSoundHash(finalBytes)).toLowerCase();
      if (isDestroyed() || revision !== editorRevision || !editorOpen) return;
      const now = Date.now();
      const existing = draft.editingId ? clips.find((c) => c.id === draft.editingId) : undefined;
      const isRoomSave = Boolean(draft.asRoomSound && deps.isRoomOwner?.() && deps.addRoomSound && !existing);

      const record: SoundboardClipRecord = {
        id: existing?.id ?? makeUniqueId('sb'),
        hash,
        name,
        emoji,
        mime: finalMime,
        sizeBytes: finalBytes.byteLength,
        durationMs: Math.max(100, Math.round(finalDurationSec * 1000)),
        trimStartSec: trim.trimStartSec,
        trimEndSec: trim.trimEndSec,
        volume,
        hotkey,
        favorite: existing?.favorite ?? false,
        peaks,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        bytes: finalBytes,
      };

      if (isRoomSave && deps.addRoomSound) {
        const added = await deps.addRoomSound({
          hash,
          name,
          emoji,
          mime: finalMime,
          sizeBytes: finalBytes.byteLength,
          durationMs: record.durationMs,
          trimStartSec: record.trimStartSec,
          trimEndSec: record.trimEndSec,
          volume,
          peaks,
        });
        if (isDestroyed() || roomAtStart !== roomRevision) return;
        if (!added) {
          if (revision !== editorRevision) return;
          showEditorError('Não foi possível adicionar este som à sala (verifique o limite de Sons da Sala).');
          return;
        }
        const cachedAudio: SoundboardCachedAudio = {
          hash,
          mime: finalMime,
          sizeBytes: finalBytes.byteLength,
          bytes: finalBytes,
        };
        roomAudioCache.set(hash, cachedAudio);
        p2pMesh.putCachedAudio(cachedAudio);
        if (revision !== editorRevision) return;
        activeTab = 'room';
        closeEditor();
        return;
      }

      // Clear duplicate hotkey from any other personal clip cleanly
      if (hotkey) {
        for (const other of clips) {
          if (other.id !== draft.editingId && normalizeHotkeyString(other.hotkey) === hotkey) {
            other.hotkey = '';
            other.updatedAt = Date.now();
            await store.putMeta(other);
          }
        }
      }

      if (existing && !draft.audioModified && existing.hash.toLowerCase() === hash) {
        const { bytes: _b, ...meta } = record;
        await store.putMeta(meta);
        const idx = clips.findIndex((c) => c.id === meta.id);
        if (idx >= 0) clips[idx] = meta;
      } else {
        const saveRes = await store.putClip(record);
        if (!saveRes.persisted) {
          toast('Armazenamento local cheio — som mantido apenas nesta sessão.', 'warn', 4200);
        }
        const { bytes: _b, ...meta } = record;
        const idx = clips.findIndex((c) => c.id === meta.id);
        if (idx >= 0) clips[idx] = meta;
        else clips.push(meta);
      }

      if (revision !== editorRevision) return;
      toast(existing ? `"${name}" atualizado!` : `"${name}" adicionado ao Soundboard!`, 'ok', 2200);
      closeEditor();
    } finally {
      savingDraft = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function syncMasterVolumeUi(): void {
    const pct = Math.round(masterVolume * 100);
    els.sbMasterVol.value = String(pct);
    els.sbMasterVolVal.textContent = soundboardMuted ? '0%' : `${pct}%`;
    els.btnSbMute.classList.toggle('is-muted', soundboardMuted || pct === 0);
    els.btnSbMute.setAttribute('aria-pressed', String(soundboardMuted));
    els.btnSbMute.querySelector('.ico-sb-vol')?.classList.toggle('hidden', soundboardMuted || pct === 0);
    els.btnSbMute.querySelector('.ico-sb-muted')?.classList.toggle('hidden', !soundboardMuted && pct > 0);
  }

  function renderMutedPeersStrip(): void {
    if (mutedPeers.size === 0) {
      els.sbMutedPeers.classList.add('hidden');
      if (lastMutedPeersHtml !== '') {
        lastMutedPeersHtml = '';
        els.sbMutedPeers.innerHTML = '';
      }
      return;
    }
    els.sbMutedPeers.classList.remove('hidden');
    const html = Array.from(mutedPeers)
      .map((peerId) => {
        const peerName = sanitizeSafeName(state.peers.get(peerId)?.name, 'Participante');
        return `<button type="button" class="sb-muted-chip" data-sb-unmute-peer="${escapeHtml(peerId)}" title="Reativar Soundboard de ${escapeHtml(peerName)}">${escapeHtml(peerName)} ×</button>`;
      })
      .join('');
    if (html !== lastMutedPeersHtml) {
      lastMutedPeersHtml = html;
      els.sbMutedPeers.innerHTML = html;
    }
  }

  function renderPermissionsBar(): void {
    if (!state.joined || !deps.getOwnerPeerId?.()) {
      els.sbPermBar.classList.add('hidden');
      if (lastPermBarHtml !== '') {
        lastPermBarHtml = '';
        els.sbPermBar.innerHTML = '';
      }
      return;
    }
    const isOwner = Boolean(deps.isRoomOwner?.());
    const allowed = Boolean(deps.isAllowMemberSoundboard?.());
    const roomCount = deps.getRoomSounds?.().length ?? 0;

    els.sbPermBar.classList.remove('hidden');
    els.sbPermBar.classList.toggle('is-locked', !allowed);
    els.sbPermBar.classList.toggle('is-unlocked', allowed);

    const html = isOwner
      ? `
        <div class="sb-perm-copy">
          <strong>Efeitos dos participantes</strong>
          <span>${allowed ? 'Participantes podem usar os 2.000 memes e seus próprios sons' : `Bloqueado · Apenas você e Sons da Sala (${roomCount}) liberados`}</span>
        </div>
        <label class="sb-perm-toggle" title="Permitir que participantes reproduzam efeitos na sala">
          <input type="checkbox" data-sb-owner-allow-toggle ${allowed ? 'checked' : ''} aria-label="Permitir efeitos dos participantes" />
          <span class="sb-perm-switch" aria-hidden="true"></span>
          <span class="sb-perm-state">${allowed ? 'Liberado' : 'Bloqueado'}</span>
        </label>
      `
      : `
        <div class="sb-perm-copy">
          <strong>${allowed ? 'Efeitos liberados pelo dono' : 'Efeitos bloqueados pelo dono'}</strong>
          <span>${
            allowed
              ? 'Você pode tocar os 2.000 memes do app, seus próprios sons e os Sons da Sala.'
              : roomCount > 0
                ? `Apenas "Da Sala" (${roomCount}) está liberado para você usar.`
                : 'Aguardando o dono da sala liberar os efeitos.'
          }</span>
        </div>
      `;
    if (html !== lastPermBarHtml) {
      lastPermBarHtml = html;
      els.sbPermBar.innerHTML = html;
    }
  }

  function renderMyinstantsCardHtml(
    item: BuiltinSoundItem,
    activeSoundIds: ReadonlySet<string>,
    isOwner: boolean,
    roomHashes: ReadonlySet<string>,
    isLocked: boolean
  ): string {
    const isFav = builtinFavIds.has(item.id);
    const isPlaying = activeSoundIds.has(`meme:${item.id}`);
    const alreadyInRoom = roomHashes.has(item.hash);
    const durStr = formatSoundDuration(Math.max(SOUNDBOARD_MIN_PLAY_SEC, item.durationMs / 1000));
    return `
      <div
        class="sb-instant ${isFav ? 'has-fav' : ''} ${isPlaying ? 'is-playing' : ''} ${isLocked ? 'is-locked-pad' : ''}"
        style="--sb-btn-color:${escapeHtml(item.color)}"
        role="button"
        tabindex="0"
        data-sb-meme-id="${escapeHtml(item.id)}"
        title="${escapeHtml(item.name)} (${durStr})${isLocked ? ' · Bloqueado pelo dono da sala' : ' · Clique de novo para parar'}"
        aria-label="${isPlaying ? 'Parar' : 'Tocar'} meme ${escapeHtml(item.name)}"
      >
        <div class="sb-instant-top">
          <div class="sb-instant-btn-wrap" aria-hidden="true">
            <span class="sb-instant-ring"></span>
            <span class="sb-instant-base">
              <span class="sb-instant-cap">
                <span class="sb-instant-eq"><span></span><span></span><span></span></span>
              </span>
            </span>
          </div>
          <span class="sb-instant-dur">${escapeHtml(durStr)}</span>
          <div class="sb-instant-actions">
            ${
              isOwner && !alreadyInRoom
                ? `<button type="button" class="sb-pad-act" data-sb-meme-act="promote-room" data-sb-meme-id="${escapeHtml(item.id)}" title="Fixar nos Sons da Sala" aria-label="Fixar nos Sons da Sala"><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></button>`
                : ''
            }
            <button type="button" class="sb-pad-act sb-pad-act--fav ${isFav ? 'is-fav' : ''}" data-sb-meme-act="fav" data-sb-meme-id="${escapeHtml(item.id)}" title="${isFav ? 'Remover dos favoritos' : 'Favoritar'}" aria-label="Favoritar">${isFav ? SB_STAR_FILLED_SVG : SB_STAR_EMPTY_SVG}</button>
          </div>
        </div>
        <span class="sb-instant-label">${escapeHtml(item.name)}</span>
        <span class="sb-pad-progress" aria-hidden="true"></span>
      </div>
    `;
  }

  function appendNextMemesPage(): void {
    if (activeTab !== 'memes' || builtinRenderedCount >= builtinFilteredCache.length) return;
    const isOwner = Boolean(deps.isRoomOwner?.());
    const allowEffects = Boolean(isOwner || !deps.getOwnerPeerId?.() || deps.isAllowMemberSoundboard?.());
    const inVoice = Boolean(state.joined && state.profile.voiceChannel);
    const isLocked = inVoice && !allowEffects;
    const roomHashes = new Set((deps.getRoomSounds?.() ?? []).map((r) => r.hash.toLowerCase()));
    const activeSoundIds = new Set<string>();
    for (const pb of activePlaybacks.values()) {
      if (pb.soundId) activeSoundIds.add(pb.soundId);
    }
    const nextEnd = Math.min(builtinFilteredCache.length, builtinRenderedCount + MEMES_PAGE_SIZE);
    const slice = builtinFilteredCache.slice(builtinRenderedCount, nextEnd);
    builtinRenderedCount = nextEnd;

    const existingHint = els.sbGrid.querySelector('.sb-load-more-hint');
    existingHint?.remove();

    const startChildIdx = els.sbGrid.children.length;
    const html = slice.map((item) => renderMyinstantsCardHtml(item, activeSoundIds, isOwner, roomHashes, isLocked)).join('');
    const remaining = builtinFilteredCache.length - builtinRenderedCount;
    const moreHtml =
      remaining > 0
        ? `<div class="sb-load-more-hint">Role para carregar mais (${remaining.toLocaleString('pt-BR')} restantes)</div>`
        : '';
    els.sbGrid.insertAdjacentHTML('beforeend', html + moreHtml);
    indexGridPads(startChildIdx);
  }

  function renderGrid(): void {
    if (!panelOpen) return;
    const query = searchQuery.trim().toLowerCase();
    const normQuery = normalizeSoundSearchText(searchQuery);
    const isOwner = Boolean(deps.isRoomOwner?.());
    const allowPersonal = Boolean(isOwner || !deps.getOwnerPeerId?.() || deps.isAllowMemberSoundboard?.());
    const inVoice = Boolean(state.joined && state.profile.voiceChannel);

    const useMyinstantsGrid = activeTab === 'memes';
    els.sbGrid.classList.toggle('is-myinstants', useMyinstantsGrid);

    if (activeTab === 'memes') {
      if (!builtinPack.isLoaded()) {
        preloadBuiltinCatalog();
        clearGridDom();
        els.sbEmptyText.textContent = 'Carregando 2.000 efeitos de áudio...';
        els.sbEmpty.classList.remove('hidden');
        return;
      }

      const filteredMemes = normQuery
        ? builtinMemes.filter((m) => m.searchText.includes(normQuery))
        : builtinMemes;
      builtinFilteredCache = filteredMemes;
      builtinRenderedCount = 0;

      if (filteredMemes.length === 0) {
        clearGridDom();
        els.sbEmptyText.textContent = query
          ? `Nenhum meme encontrado para "${searchQuery.trim()}".`
          : 'Nenhum meme disponível.';
        els.sbEmpty.classList.remove('hidden');
        return;
      }

      els.sbEmpty.classList.add('hidden');
      clearGridDom();
      els.sbGrid.scrollTop = 0;
      appendNextMemesPage();
      return;
    }

    if (activeTab === 'room') {
      const roomList = (deps.getRoomSounds?.() ?? []).filter((s) => {
        if (!query) return true;
        return s.name.toLowerCase().includes(query) || s.emoji.toLowerCase().includes(query);
      });
      if (roomList.length === 0) {
        clearGridDom();
        els.sbEmptyText.textContent = isOwner
          ? 'Nenhum Som da Sala ainda. Clique em "+ Som" ou compartilhe um som da sua biblioteca para todos.'
          : 'O dono ainda não adicionou Sons da Sala.';
        els.sbEmpty.classList.remove('hidden');
        return;
      }
      els.sbEmpty.classList.add('hidden');
      const activeSoundIds = new Set<string>();
      for (const pb of activePlaybacks.values()) {
        if (pb.soundId) activeSoundIds.add(pb.soundId);
      }

      els.sbGrid.innerHTML = roomList
        .map((c) => {
          const effSec = Math.max(
            SOUNDBOARD_MIN_PLAY_SEC,
            c.trimEndSec > c.trimStartSec ? c.trimEndSec - c.trimStartSec : c.durationMs / 1000
          );
          const peaks = normalizeSoundPeaks(c.peaks, 16);
          const waveBars = peaks
            .map((p) => `<span style="height:${Math.max(15, p)}%"></span>`)
            .join('');
          const isPlaying = activeSoundIds.has(`room:${c.id}`);
          const normHash = c.hash.toLowerCase();
          const hasAudioReady = Boolean(
            roomAudioCache.has(normHash) ||
              builtinPack.hasHash(normHash) ||
              p2pMesh.getCachedAudio(c.hash) ||
              clips.some((loc) => loc.hash.toLowerCase() === normHash)
          );
          const alreadySaved = clips.some((loc) => loc.hash.toLowerCase() === normHash);
          return `
            <div
              class="sb-pad is-room-pad ${isPlaying ? 'is-playing' : ''}"
              role="button"
              tabindex="0"
              data-sb-room-id="${escapeHtml(c.id)}"
              title="${escapeHtml(c.name)} · Som da Sala (todos podem usar)"
              aria-label="Tocar som da sala ${escapeHtml(c.name)}"
            >
              <div class="sb-pad-top">
                <span class="sb-pad-emoji" aria-hidden="true">${escapeHtml(c.emoji)}</span>
                <div class="sb-pad-actions">
                  <button type="button" class="sb-pad-act" data-sb-room-act="preview" data-sb-room-id="${escapeHtml(c.id)}" title="Ouvir só para você" aria-label="Prévia local">${SB_PLAY_SVG}</button>
                  ${
                    !alreadySaved && hasAudioReady
                      ? `<button type="button" class="sb-pad-act" data-sb-room-act="save" data-sb-room-hash="${escapeHtml(c.hash)}" title="Salvar na sua biblioteca" aria-label="Salvar som">${SB_PLUS_SVG}</button>`
                      : ''
                  }
                  ${
                    isOwner
                      ? `<button type="button" class="sb-pad-act sb-pad-act--del" data-sb-room-act="del" data-sb-room-id="${escapeHtml(c.id)}" title="Remover dos Sons da Sala" aria-label="Remover som da sala">${SB_CLOSE_SVG}</button>`
                      : ''
                  }
                </div>
              </div>
              <div class="sb-pad-mid">
                <span class="sb-pad-name">${escapeHtml(c.name)}</span>
                <div class="sb-pad-meta">
                  <span>${formatSoundDuration(effSec)}</span>
                  <span class="sb-pad-room-badge">${hasAudioReady ? 'Da Sala' : 'Sinc...'}</span>
                </div>
              </div>
              <div class="sb-pad-wave" aria-hidden="true">${waveBars}</div>
              <span class="sb-pad-progress" aria-hidden="true"></span>
            </div>
          `;
        })
        .join('');
      indexGridPads(0);
      return;
    }

    if (activeTab === 'recent') {
      const recent = p2pMesh.listRecentRemote().filter((r) => {
        if (!query) return true;
        return r.name.toLowerCase().includes(query) || r.senderName.toLowerCase().includes(query);
      });
      if (recent.length === 0) {
        clearGridDom();
        els.sbEmptyText.textContent =
          'Nenhum som tocado por outros participantes nesta sala ainda.';
        els.sbEmpty.classList.remove('hidden');
        return;
      }
      els.sbEmpty.classList.add('hidden');
      els.sbGrid.innerHTML = recent
        .map((r) => {
          const alreadySaved = clips.some((c) => c.hash === r.hash);
          const hasAudio = Boolean(p2pMesh.getCachedAudio(r.hash));
          const effSec = Math.max(
            SOUNDBOARD_MIN_PLAY_SEC,
            (r.trimEndSec > r.trimStartSec ? r.trimEndSec - r.trimStartSec : r.durationMs / 1000)
          );
          return `
            <div class="sb-recent-card" role="listitem">
              <div class="sb-recent-left">
                <span class="sb-recent-emoji" aria-hidden="true">${escapeHtml(r.emoji)}</span>
                <div class="sb-recent-info">
                  <strong>${escapeHtml(r.name)}</strong>
                  <span>por ${escapeHtml(r.senderName)} · ${formatSoundDuration(effSec)}</span>
                </div>
              </div>
              <div class="sb-recent-actions">
                ${
                  hasAudio
                    ? `<button type="button" class="btn btn--secondary btn--xs" data-sb-recent-preview="${escapeHtml(r.hash)}" title="Ouvir prévia local" aria-label="Ouvir prévia">${SB_PLAY_SVG}</button>`
                    : ''
                }
                ${
                  alreadySaved
                    ? '<span class="sb-count-pill">Salvo</span>'
                    : hasAudio
                      ? `<button type="button" class="btn btn--primary btn--xs" data-sb-recent-save="${escapeHtml(r.hash)}">+ Salvar</button>`
                      : ''
                }
              </div>
            </div>
          `;
        })
        .join('');
      indexGridPads(0);
      return;
    }

    if (activeTab === 'favorites') {
      const favMemes = builtinMemes.filter((m) => {
        if (!builtinFavIds.has(m.id)) return false;
        if (!normQuery) return true;
        return m.searchText.includes(normQuery);
      });
      const favPersonal = clips
        .filter((c) => {
          if (!c.favorite) return false;
          if (!query) return true;
          return (
            c.name.toLowerCase().includes(query) ||
            c.emoji.toLowerCase().includes(query) ||
            formatHotkeyLabel(c.hotkey).toLowerCase().includes(query)
          );
        })
        .sort((a, b) => a.createdAt - b.createdAt);

      if (favMemes.length === 0 && favPersonal.length === 0) {
        clearGridDom();
        els.sbEmptyText.textContent = query
          ? `Nenhum favorito encontrado para "${searchQuery.trim()}".`
          : 'Nenhum som favorito ainda. Clique na estrela ★ em qualquer meme ou som.';
        els.sbEmpty.classList.remove('hidden');
        return;
      }

      els.sbEmpty.classList.add('hidden');
      els.sbGrid.classList.toggle('is-myinstants', favMemes.length > 0 && favPersonal.length === 0);
      const activeSoundIds = new Set<string>();
      for (const pb of activePlaybacks.values()) {
        if (pb.soundId) activeSoundIds.add(pb.soundId);
      }
      const roomHashes = new Set((deps.getRoomSounds?.() ?? []).map((r) => r.hash.toLowerCase()));
      const parts: string[] = [];
      if (favMemes.length > 0) {
        if (favPersonal.length > 0) {
          parts.push('<div class="sb-grid-section-title">Memes Favoritos</div>');
        }
        const isLockedMeme = inVoice && !allowPersonal;
        parts.push(
          ...favMemes.map((m) => renderMyinstantsCardHtml(m, activeSoundIds, isOwner, roomHashes, isLockedMeme))
        );
      }
      if (favPersonal.length > 0) {
        if (favMemes.length > 0) {
          parts.push('<div class="sb-grid-section-title">Meus Sons Favoritos</div>');
        }
        parts.push(
          ...favPersonal.map((c) => {
            const effSec = Math.max(
              SOUNDBOARD_MIN_PLAY_SEC,
              c.trimEndSec > c.trimStartSec ? c.trimEndSec - c.trimStartSec : c.durationMs / 1000
            );
            const hotkeyBadge = c.hotkey
              ? `<span class="sb-pad-hotkey">${escapeHtml(formatHotkeyLabel(c.hotkey))}</span>`
              : '';
            const peaks = normalizeSoundPeaks(c.peaks, 16);
            const waveBars = peaks.map((p) => `<span style="height:${Math.max(15, p)}%"></span>`).join('');
            const isPlaying = activeSoundIds.has(c.id);
            const isLockedPersonal = inVoice && !allowPersonal;
            return `
              <div
                class="sb-pad has-fav ${isPlaying ? 'is-playing' : ''} ${isLockedPersonal ? 'is-locked-pad' : ''}"
                role="button"
                tabindex="0"
                data-sb-id="${escapeHtml(c.id)}"
                title="${escapeHtml(c.name)}"
                aria-label="Tocar ${escapeHtml(c.name)}"
              >
                <div class="sb-pad-top">
                  <span class="sb-pad-emoji" aria-hidden="true">${escapeHtml(c.emoji)}</span>
                  <div class="sb-pad-actions">
                    <button type="button" class="sb-pad-act sb-pad-act--fav is-fav" data-sb-act="fav" data-sb-id="${escapeHtml(c.id)}" title="Remover dos favoritos" aria-label="Favoritar">${SB_STAR_FILLED_SVG}</button>
                    <button type="button" class="sb-pad-act" data-sb-act="preview" data-sb-id="${escapeHtml(c.id)}" title="Ouvir só para você" aria-label="Prévia local">${SB_PLAY_SVG}</button>
                    <button type="button" class="sb-pad-act" data-sb-act="edit" data-sb-id="${escapeHtml(c.id)}" title="Editar" aria-label="Editar som">${SB_EDIT_SVG}</button>
                    <button type="button" class="sb-pad-act sb-pad-act--del" data-sb-act="del" data-sb-id="${escapeHtml(c.id)}" title="Excluir" aria-label="Excluir som">${SB_CLOSE_SVG}</button>
                  </div>
                </div>
                <div class="sb-pad-mid">
                  <span class="sb-pad-name">${escapeHtml(c.name)}</span>
                  <div class="sb-pad-meta">
                    <span>${formatSoundDuration(effSec)}</span>
                    ${isLockedPersonal ? '<span class="sb-pad-lock-badge">Bloqueado</span>' : hotkeyBadge}
                  </div>
                </div>
                <div class="sb-pad-wave" aria-hidden="true">${waveBars}</div>
                <span class="sb-pad-progress" aria-hidden="true"></span>
              </div>
            `;
          })
        );
      }
      els.sbGrid.innerHTML = parts.join('');
      indexGridPads(0);
      return;
    }

    const filtered = clips
      .filter((c) => {
        if (!query) return true;
        return (
          c.name.toLowerCase().includes(query) ||
          c.emoji.toLowerCase().includes(query) ||
          formatHotkeyLabel(c.hotkey).toLowerCase().includes(query)
        );
      })
      .sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        return a.createdAt - b.createdAt;
      });

    if (filtered.length === 0) {
      clearGridDom();
      els.sbEmptyText.textContent = query
        ? `Nenhum resultado para "${searchQuery.trim()}".`
        : 'Nenhum som pessoal salvo. Use "+ Som" ou arraste arquivos aqui.';
      els.sbEmpty.classList.remove('hidden');
      return;
    }

    els.sbEmpty.classList.add('hidden');
    const activeSoundIds = new Set<string>();
    for (const pb of activePlaybacks.values()) {
      if (pb.soundId) activeSoundIds.add(pb.soundId);
    }

    els.sbGrid.innerHTML = filtered
      .map((c) => {
        const effSec = Math.max(
          SOUNDBOARD_MIN_PLAY_SEC,
          c.trimEndSec > c.trimStartSec ? c.trimEndSec - c.trimStartSec : c.durationMs / 1000
        );
        const hotkeyBadge = c.hotkey
          ? `<span class="sb-pad-hotkey">${escapeHtml(formatHotkeyLabel(c.hotkey))}</span>`
          : '';
        const peaks = normalizeSoundPeaks(c.peaks, 16);
        const waveBars = peaks
          .map((p) => `<span style="height:${Math.max(15, p)}%"></span>`)
          .join('');
        const isPlaying = activeSoundIds.has(c.id);
        const isLockedPersonal = inVoice && !allowPersonal;
        const alreadyInRoom = Boolean(
          deps.getRoomSounds?.().some((r) => r.hash.toLowerCase() === c.hash.toLowerCase())
        );
        return `
          <div
            class="sb-pad ${c.favorite ? 'has-fav' : ''} ${isPlaying ? 'is-playing' : ''} ${isLockedPersonal ? 'is-locked-pad' : ''}"
            role="button"
            tabindex="0"
            data-sb-id="${escapeHtml(c.id)}"
            title="${escapeHtml(c.name)}${isLockedPersonal ? ' (Aguardando dono liberar sons pessoais)' : c.hotkey ? ` (${escapeHtml(formatHotkeyLabel(c.hotkey))})` : ''}"
            aria-label="Tocar ${escapeHtml(c.name)}"
          >
            <div class="sb-pad-top">
              <span class="sb-pad-emoji" aria-hidden="true">${escapeHtml(c.emoji)}</span>
              <div class="sb-pad-actions">
                ${
                  isOwner && !alreadyInRoom
                    ? `<button type="button" class="sb-pad-act" data-sb-act="promote-room" data-sb-id="${escapeHtml(c.id)}" title="Adicionar aos Sons da Sala (todos poderão usar)" aria-label="Adicionar aos Sons da Sala"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></button>`
                    : ''
                }
                <button type="button" class="sb-pad-act sb-pad-act--fav ${c.favorite ? 'is-fav' : ''}" data-sb-act="fav" data-sb-id="${escapeHtml(c.id)}" title="${c.favorite ? 'Remover dos favoritos' : 'Favoritar'}" aria-label="Favoritar">${c.favorite ? SB_STAR_FILLED_SVG : SB_STAR_EMPTY_SVG}</button>
                <button type="button" class="sb-pad-act" data-sb-act="preview" data-sb-id="${escapeHtml(c.id)}" title="Ouvir só para você" aria-label="Prévia local">${SB_PLAY_SVG}</button>
                <button type="button" class="sb-pad-act" data-sb-act="edit" data-sb-id="${escapeHtml(c.id)}" title="Editar" aria-label="Editar som">${SB_EDIT_SVG}</button>
                <button type="button" class="sb-pad-act sb-pad-act--del" data-sb-act="del" data-sb-id="${escapeHtml(c.id)}" title="Excluir" aria-label="Excluir som">${SB_CLOSE_SVG}</button>
              </div>
            </div>
            <div class="sb-pad-mid">
              <span class="sb-pad-name">${escapeHtml(c.name)}</span>
              <div class="sb-pad-meta">
                <span>${formatSoundDuration(effSec)}</span>
                ${isLockedPersonal ? '<span class="sb-pad-lock-badge">Bloqueado</span>' : hotkeyBadge}
              </div>
            </div>
            <div class="sb-pad-wave" aria-hidden="true">${waveBars}</div>
            <span class="sb-pad-progress" aria-hidden="true"></span>
          </div>
        `;
      })
      .join('');
    indexGridPads(0);
  }

  function renderLibrary(): void {
    const roomCount = deps.getRoomSounds?.().length ?? 0;
    const normQuery = normalizeSoundSearchText(searchQuery);
    let badgeText = '';
    if (activeTab === 'memes') {
      const count = normQuery
        ? builtinMemes.filter((m) => m.searchText.includes(normQuery)).length
        : builtinMemes.length;
      badgeText = count > 0 ? `${count.toLocaleString('pt-BR')} memes` : '2.000 memes';
    } else if (activeTab === 'room') {
      badgeText = roomCount === 1 ? '1 som' : `${roomCount} sons`;
    } else if (activeTab === 'favorites') {
      const favTotal = builtinFavIds.size + clips.filter((c) => c.favorite).length;
      badgeText = favTotal === 1 ? '1 favorito' : `${favTotal} favoritos`;
    } else {
      badgeText = clips.length === 1 ? '1 som' : `${clips.length} sons`;
    }
    els.sbCountBadge.textContent = badgeText;
    syncMasterVolumeUi();
    renderPermissionsBar();
    renderMutedPeersStrip();
    els.sbFilterTabs.querySelectorAll<HTMLButtonElement>('[data-sb-tab]').forEach((btn) => {
      const tabKey = btn.dataset.sbTab;
      const active = tabKey === activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      if (tabKey === 'room') {
        btn.textContent = roomCount > 0 ? `Da Sala (${roomCount})` : 'Da Sala';
      }
    });
    renderGrid();
    notifyHotkeysChanged();
  }

  // ---------------------------------------------------------------------------
  // Open / Close Panel & Initialization
  // ---------------------------------------------------------------------------

  async function ensureInitialized(): Promise<void> {
    if (initialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const stored = await store.listMeta();
      const customClips: SoundboardClipMeta[] = [];
      for (const item of stored) {
        if (isLegacyBuiltinSoundClip(item)) {
          // Clean up any legacy pre-installed starter clips while keeping all user sounds intact
          await store.deleteClip(item.id).catch(() => {});
        } else {
          customClips.push(item);
        }
      }
      if (!isDestroyed()) {
        clips = customClips;
        initialized = true;
        if (panelOpen) {
          renderLibrary();
        } else {
          notifyHotkeysChanged();
        }
      }
    })();
    return initPromise;
  }

  function setPanelOpen(open: boolean): void {
    const wasOpen = panelOpen;
    const next = Boolean(open && state.joined);
    panelOpen = next;
    els.soundboardPanel.classList.toggle('hidden', !next);
    els.btnVcSoundboard.classList.toggle('active', next);
    els.btnVcSoundboard.setAttribute('aria-expanded', String(next));
    if (next) {
      if (!wasOpen) {
        reshuffleBuiltinMemes();
      }
      preloadBuiltinCatalog();
      void ensureInitialized().then(() => {
        if (!isDestroyed() && panelOpen) renderLibrary();
      });
    } else {
      editorRevision += 1;
      if (editorOpen) closeEditor();
      if (sbSearchDebounceTimer) {
        clearTimeout(sbSearchDebounceTimer);
        sbSearchDebounceTimer = null;
      }
      if (sbScrollRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(sbScrollRafId);
        sbScrollRafId = 0;
      }
      // Free hidden grid DOM nodes & filtered copy (saves ~2,600+ DOM nodes immediately; rebuilds in <2ms on reopen)
      clearGridDom();
      builtinFilteredCache = [];
      (builtinPack as { trimIdleCaches?: () => void }).trimIdleCaches?.();
      (p2pMesh as { trimIdleCaches?: () => void }).trimIdleCaches?.();
      scheduleDecodedCacheIdleEvict();
    }
  }

  function togglePanel(): void {
    setPanelOpen(!panelOpen);
  }

  function isPanelOpen(): boolean {
    return panelOpen;
  }

  // ---------------------------------------------------------------------------
  // Keyboard Shortcuts & Hotkeys
  // ---------------------------------------------------------------------------

  function handleKeydown(e: KeyboardEvent): boolean {
    if (isDestroyed()) return false;

    // Hotkey capture mode inside editor
    if (panelOpen && editorOpen && listeningHotkey) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        listeningHotkey = false;
        syncEditorUi();
        return true;
      }
      const combo = normalizeHotkeyEvent(e);
      if (combo) {
        draft.hotkey = combo;
        listeningHotkey = false;
        syncEditorUi();
      } else {
        toast('Use Alt/Ctrl + tecla, F1–F12 ou Numpad (Alt+M/D/V/B são reservados).', 'info', 2600);
      }
      return true;
    }

    if (!state.joined) return false;

    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      togglePanel();
      return true;
    }

    // Pad hotkeys (skip while typing in inputs/textareas/chat)
    if (isEditableFocusTarget(e.target)) return false;
    if (!initialized || clips.length === 0) return false;

    const combo = normalizeHotkeyEvent(e);
    if (!combo) return false;
    const matched = clips.find((c) => normalizeHotkeyString(c.hotkey) === combo);
    if (!matched) return false;

    e.preventDefault();
    void playClip(matched.id, { preview: false });
    return true;
  }

  // ---------------------------------------------------------------------------
  // DOM Event Wiring
  // ---------------------------------------------------------------------------

  function bindEvents(): void {
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      fn: (ev: HTMLElementEventMap[K]) => void
    ): void => {
      el.addEventListener(type, fn);
      cleanups.push(() => el.removeEventListener(type, fn));
    };

    // Populate curated emoji picker grid once
    els.sbEmojiGrid.innerHTML = SOUNDBOARD_EMOJIS.map(
      (em) =>
        `<button type="button" class="sb-emoji-opt" data-sb-emoji="${escapeHtml(em)}" aria-label="Emoji ${escapeHtml(em)}">${escapeHtml(em)}</button>`
    ).join('');

    on(els.btnVcSoundboard, 'click', () => togglePanel());
    on(els.btnSbClose, 'click', () => setPanelOpen(false));
    on(els.btnSbAdd, 'click', () => void openEditor(null));
    on(els.btnSbImportBulk, 'click', () => els.sbFileInput.click());

    on(els.sbFileInput, 'change', () => {
      const files = els.sbFileInput.files;
      if (files && files.length > 0) {
        void importAudioFilesBulk(files);
      }
      els.sbFileInput.value = '';
    });

    on(els.btnSbMute, 'click', () => {
      soundboardMuted = !soundboardMuted;
      saveStorage(MUTED_STORAGE_KEY, soundboardMuted ? '1' : '0');
      syncMasterVolumeUi();
      syncActivePlaybackGains();
    });

    on(els.sbMasterVol, 'input', () => {
      const val = Number(els.sbMasterVol.value);
      if (!Number.isFinite(val)) return;
      masterVolume = Math.max(0, Math.min(2.0, val / 100));
      if (masterVolume > 0 && soundboardMuted) {
        soundboardMuted = false;
        saveStorage(MUTED_STORAGE_KEY, '0');
      }
      scheduleSaveStorage(MASTER_VOL_STORAGE_KEY, String(masterVolume));
      syncMasterVolumeUi();
      syncActivePlaybackGains();
    });
    on(els.sbMasterVol, 'change', () => {
      flushScheduledStorage(MASTER_VOL_STORAGE_KEY);
    });

    on(els.sbSearch, 'input', () => {
      const prevTrimmed = searchQuery.trim();
      searchQuery = els.sbSearch.value;
      if (sbSearchDebounceTimer) {
        clearTimeout(sbSearchDebounceTimer);
        sbSearchDebounceTimer = null;
      }
      if (prevTrimmed.length > 0 && searchQuery.trim().length === 0 && activeTab === 'memes') {
        reshuffleBuiltinMemes();
        renderLibrary();
        return;
      }
      if (searchQuery.trim().length === 0) {
        renderLibrary();
        return;
      }
      sbSearchDebounceTimer = setTimeout(() => {
        sbSearchDebounceTimer = null;
        if (!isDestroyed() && panelOpen) renderLibrary();
      }, SB_SEARCH_DEBOUNCE_MS);
    });

    if (els.btnSbRandom) {
      on(els.btnSbRandom, 'click', () => {
        void playRandomMeme();
      });
    }

    const onGridScroll = (): void => {
      if (sbScrollRafId || activeTab !== 'memes' || builtinRenderedCount >= builtinFilteredCache.length) return;
      const checkAppend = (): void => {
        sbScrollRafId = 0;
        if (isDestroyed() || !panelOpen || activeTab !== 'memes' || builtinRenderedCount >= builtinFilteredCache.length) return;
        if (els.sbGrid.scrollTop + els.sbGrid.clientHeight >= els.sbGrid.scrollHeight - 180) {
          appendNextMemesPage();
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        sbScrollRafId = requestAnimationFrame(checkAppend);
      } else {
        checkAppend();
      }
    };
    els.sbGrid.addEventListener('scroll', onGridScroll, { passive: true });
    cleanups.push(() => els.sbGrid.removeEventListener('scroll', onGridScroll));

    on(els.sbFilterTabs, 'click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-sb-tab]');
      if (!btn) return;
      const tab = btn.dataset.sbTab as SoundboardTab;
      if (tab === 'memes' || tab === 'all' || tab === 'room' || tab === 'favorites' || tab === 'recent') {
        activeTab = tab;
        if (tab === 'memes') {
          reshuffleBuiltinMemes();
        }
        if (tab === 'memes' || tab === 'favorites') {
          preloadBuiltinCatalog();
        }
        renderLibrary();
      }
    });

    on(els.sbPermBar, 'change', (e) => {
      const input = (e.target as HTMLElement).closest<HTMLInputElement>('[data-sb-owner-allow-toggle]');
      if (!input) return;
      void deps.setAllowMemberSoundboard?.(input.checked);
    });

    on(els.sbEditAsRoom, 'change', () => {
      draft.asRoomSound = els.sbEditAsRoom.checked;
      els.sbEditorTitle.textContent = draft.asRoomSound ? 'Adicionar Som da Sala' : 'Adicionar Som';
    });

    on(els.sbMutedPeers, 'click', (e) => {
      const chip = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-sb-unmute-peer]');
      const peerId = chip?.dataset.sbUnmutePeer;
      if (!peerId) return;
      mutedPeers.delete(peerId);
      renderMutedPeersStrip();
      toast('Soundboard deste participante reativado.', 'info', 2000);
    });

    // Pad click / actions / recent room clips
    on(els.sbGrid, 'click', (e) => {
      const target = e.target as HTMLElement;

      const recentSave = target.closest<HTMLButtonElement>('[data-sb-recent-save]');
      if (recentSave?.dataset.sbRecentSave) {
        void saveRemoteSoundToLibrary(recentSave.dataset.sbRecentSave);
        return;
      }

      const recentPrev = target.closest<HTMLButtonElement>('[data-sb-recent-preview]');
      if (recentPrev?.dataset.sbRecentPreview) {
        void previewRemoteSound(recentPrev.dataset.sbRecentPreview);
        return;
      }

      const memeActBtn = target.closest<HTMLButtonElement>('[data-sb-meme-act]');
      if (memeActBtn) {
        e.stopPropagation();
        const act = memeActBtn.dataset.sbMemeAct;
        const mid = memeActBtn.dataset.sbMemeId ?? '';
        if (!mid) return;
        if (act === 'fav') {
          if (builtinFavIds.has(mid)) {
            builtinFavIds.delete(mid);
          } else {
            builtinFavIds.add(mid);
          }
          saveBuiltinFavIds();
          if (activeTab === 'favorites') {
            renderLibrary();
          } else {
            const card = memeActBtn.closest<HTMLElement>('.sb-instant');
            const nowFav = builtinFavIds.has(mid);
            card?.classList.toggle('has-fav', nowFav);
            memeActBtn.classList.toggle('is-fav', nowFav);
            memeActBtn.innerHTML = nowFav ? SB_STAR_FILLED_SVG : SB_STAR_EMPTY_SVG;
            memeActBtn.title = nowFav ? 'Remover dos favoritos' : 'Favoritar';
          }
        } else if (act === 'preview') {
          void playBuiltinMeme(mid, { preview: true });
        } else if (act === 'promote-room') {
          void promoteBuiltinMemeToRoom(mid);
        }
        return;
      }

      const memeCard = target.closest<HTMLElement>('.sb-instant[data-sb-meme-id]');
      if (memeCard?.dataset.sbMemeId) {
        void playBuiltinMeme(memeCard.dataset.sbMemeId, { preview: false });
        return;
      }

      const roomActBtn = target.closest<HTMLButtonElement>('[data-sb-room-act]');
      if (roomActBtn) {
        e.stopPropagation();
        const act = roomActBtn.dataset.sbRoomAct;
        const rid = roomActBtn.dataset.sbRoomId ?? '';
        const rhash = roomActBtn.dataset.sbRoomHash ?? '';
        if (act === 'preview' && rid) {
          void playRoomSound(rid, { preview: true });
        } else if (act === 'save' && rhash) {
          void saveRemoteSoundToLibrary(rhash);
        } else if (act === 'del' && rid) {
          void deps.removeRoomSound?.(rid);
        }
        return;
      }

      const roomPad = target.closest<HTMLElement>('.sb-pad[data-sb-room-id]');
      if (roomPad?.dataset.sbRoomId) {
        void playRoomSound(roomPad.dataset.sbRoomId, { preview: false });
        return;
      }

      const actBtn = target.closest<HTMLButtonElement>('[data-sb-act]');
      if (actBtn) {
        e.stopPropagation();
        const act = actBtn.dataset.sbAct;
        const id = actBtn.dataset.sbId ?? '';
        if (!id) return;
        if (act === 'promote-room') {
          void promoteLocalClipToRoom(id);
        } else if (act === 'fav') {
          const clip = clips.find((c) => c.id === id);
          if (!clip) return;
          clip.favorite = !clip.favorite;
          clip.updatedAt = Date.now();
          void store.putMeta(clip);
          renderGrid();
        } else if (act === 'preview') {
          void playClip(id, { preview: true });
        } else if (act === 'edit') {
          void openEditor(id);
        } else if (act === 'del') {
          const idx = clips.findIndex((c) => c.id === id);
          if (idx >= 0) {
            const removed = clips[idx]!;
            clips.splice(idx, 1);
            void store.deleteClip(id);
            renderLibrary();
            toast(`"${removed.name}" removido do Soundboard.`, 'info', 2000);
          }
        }
        return;
      }

      const pad = target.closest<HTMLElement>('.sb-pad[data-sb-id]');
      if (pad?.dataset.sbId) {
        void playClip(pad.dataset.sbId, { preview: false });
      }
    });

    on(els.sbGrid, 'keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target as HTMLElement;
      if (target.closest('button')) return;
      const memeCard = target.closest<HTMLElement>('.sb-instant[data-sb-meme-id]');
      if (memeCard?.dataset.sbMemeId) {
        e.preventDefault();
        e.stopPropagation();
        void playBuiltinMeme(memeCard.dataset.sbMemeId, { preview: false });
        return;
      }
      const roomPad = target.closest<HTMLElement>('.sb-pad[data-sb-room-id]');
      if (roomPad?.dataset.sbRoomId) {
        e.preventDefault();
        e.stopPropagation();
        void playRoomSound(roomPad.dataset.sbRoomId, { preview: false });
        return;
      }
      const pad = target.closest<HTMLElement>('.sb-pad[data-sb-id]');
      if (pad?.dataset.sbId) {
        e.preventDefault();
        e.stopPropagation();
        void playClip(pad.dataset.sbId, { preview: false });
      }
    });

    // Live banner quick actions
    on(els.btnSbLiveSave, 'click', () => {
      const hash = els.btnSbLiveSave.dataset.sbSaveHash ?? '';
      if (hash) void saveRemoteSoundToLibrary(hash);
    });

    on(els.btnSbLiveMutePeer, 'click', () => {
      const peerId = els.btnSbLiveMutePeer.dataset.sbMutePeer ?? '';
      if (!peerId) return;
      mutedPeers.add(peerId);
      stopAllPlaybacks({ onlyPeerId: peerId });
      renderMutedPeersStrip();
      const peerName = sanitizeSafeName(state.peers.get(peerId)?.name, 'Participante');
      toast(`Soundboard de ${peerName} silenciado.`, 'info', 2600);
    });

    // Drag-and-drop bulk import on panel
    on(els.soundboardPanel, 'dragenter', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragDepth += 1;
      els.soundboardDropOverlay.classList.remove('hidden');
    });
    on(els.soundboardPanel, 'dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    on(els.soundboardPanel, 'dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        els.soundboardDropOverlay.classList.add('hidden');
      }
    });
    on(els.soundboardPanel, 'drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      els.soundboardDropOverlay.classList.add('hidden');
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) {
        void importAudioFilesBulk(files);
      }
    });

    // Editor wiring
    on(els.btnSbEditorBack, 'click', () => closeEditor());
    on(els.btnSbEditorCancel, 'click', () => closeEditor());
    on(els.btnSbEditorSave, 'click', () => void saveEditorDraft());
    on(els.btnSbPickFile, 'click', () => els.sbEditorFileInput.click());
    on(els.btnSbRecMic, 'click', () => void toggleEditorMicRecording());

    on(els.sbEditorFileInput, 'change', () => {
      const file = els.sbEditorFileInput.files?.[0];
      if (file) void loadFileIntoEditor(file);
      els.sbEditorFileInput.value = '';
    });

    on(els.sbEditName, 'input', () => {
      draft.name = els.sbEditName.value;
    });

    on(els.sbEditEmoji, 'input', () => {
      draft.emoji = sanitizeSoundEmoji(els.sbEditEmoji.value, '🔊');
      els.sbEmojiGrid.querySelectorAll<HTMLButtonElement>('.sb-emoji-opt').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.sbEmoji === draft.emoji);
      });
    });

    on(els.sbEmojiGrid, 'click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.sb-emoji-opt');
      const em = btn?.dataset.sbEmoji;
      if (!em) return;
      draft.emoji = em;
      els.sbEditEmoji.value = em;
      syncEditorUi();
    });

    on(els.sbEditVol, 'input', () => {
      const v = clampSoundVolume(Number(els.sbEditVol.value) / 100, 1.0);
      draft.volume = v;
      els.sbEditVolVal.textContent = `${Math.round(v * 100)}%`;
      if (editorPreviewHandle) {
        editorPreviewHandle.setGain(computeEffectiveGain(v, true));
      }
    });

    on(els.sbTrimStart, 'input', () => {
      const start = Number(els.sbTrimStart.value);
      const next = clampTrimRange(draft.durationSec, start, Math.max(start + SOUNDBOARD_MIN_PLAY_SEC, draft.trimEndSec));
      draft.trimStartSec = next.trimStartSec;
      draft.trimEndSec = next.trimEndSec;
      syncEditorUi();
    });

    on(els.sbTrimEnd, 'input', () => {
      const end = Number(els.sbTrimEnd.value);
      const nextStart = Math.min(draft.trimStartSec, Math.max(0, end - SOUNDBOARD_MIN_PLAY_SEC));
      const next = clampTrimRange(draft.durationSec, nextStart, end);
      draft.trimStartSec = next.trimStartSec;
      draft.trimEndSec = next.trimEndSec;
      syncEditorUi();
    });

    on(els.btnSbEditorPreview, 'click', () => {
      if (editorPreviewHandle) {
        stopEditorPreview();
        return;
      }
      if (!draft.decodedBuffer) return;
      const gain = computeEffectiveGain(draft.volume, true);
      if (gain <= 0) {
        toast('Volume do Soundboard está silenciado.', 'info', 2000);
        return;
      }
      const rev = editorRevision;
      void audio.resumeIfNeeded().then(() => {
        if (!draft.decodedBuffer || !editorOpen || !panelOpen || rev !== editorRevision || isDestroyed()) return;
        stopEditorPreview();
        const trim = clampTrimRange(draft.durationSec, draft.trimStartSec, draft.trimEndSec);
        const liveGain = computeEffectiveGain(draft.volume, true);
        if (liveGain <= 0) return;
        cancelDecodedCacheIdleEvict();
        editorPreviewHandle = audio.playAudioBuffer(draft.decodedBuffer, {
          offsetSec: trim.trimStartSec,
          durationSec: trim.effectiveDurationSec,
          gain: liveGain,
          onEnded: () => {
            editorPreviewHandle = null;
            els.btnSbEditorPreview.textContent = 'Testar';
            if (activePlaybacks.size === 0) {
              scheduleDecodedCacheIdleEvict();
            }
          },
        });
        if (editorPreviewHandle) {
          els.btnSbEditorPreview.textContent = '■ Parar';
        } else if (activePlaybacks.size === 0) {
          scheduleDecodedCacheIdleEvict();
        }
      });
    });

    on(els.btnSbEditHotkey, 'click', () => {
      listeningHotkey = !listeningHotkey;
      syncEditorUi();
    });

    on(els.btnSbClearHotkey, 'click', () => {
      draft.hotkey = '';
      listeningHotkey = false;
      syncEditorUi();
    });

    // Close panel when clicking outside (excluding dock button & panel itself)
    const onDocPointerDown = (e: PointerEvent): void => {
      if (!panelOpen || editorOpen) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (els.soundboardPanel.contains(target) || els.btnVcSoundboard.contains(target)) return;
      setPanelOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    cleanups.push(() => document.removeEventListener('pointerdown', onDocPointerDown));
  }

  bindEvents();
  syncMasterVolumeUi();
  // Lazy preload library metadata right away so hotkeys work without even opening the panel first!
  void ensureInitialized();

  function destroy(): void {
    roomRevision += 1;
    cancelDecodedCacheIdleEvict();
    if (sbSearchDebounceTimer) {
      clearTimeout(sbSearchDebounceTimer);
      sbSearchDebounceTimer = null;
    }
    if (sbScrollRafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(sbScrollRafId);
      sbScrollRafId = 0;
    }
    flushScheduledStorage(MASTER_VOL_STORAGE_KEY);
    peerSessions.clear();
    clearPrefetchTimers();
    peerMsgQueues.clear();
    activeServes.clear();
    roomAudioCache.clear();
    pendingRoomPlayByHash.clear();
    stopEditorPreview();
    micRecCancelled = true;
    cleanupMicRecorder();
    stopAllPlaybacks({ broadcastLocalStop: false });
    stopProgressLoop();
    clearGridDom();
    decodedCache.clear();
    decodedCacheBytes = 0;
    cancelDecodedCacheIdleEvict();
    builtinPack.clearCaches();
    builtinMemes = [];
    builtinFilteredCache = [];
    builtinLoadStarted = false;
    p2pMesh.resetSession();
    mutedPeers.clear();
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    cleanups.length = 0;
    void store.close();
  }

  return {
    togglePanel,
    setPanelOpen,
    isPanelOpen,
    isEditorOpen: () => editorOpen,
    isListeningHotkey: () => listeningHotkey,
    closeEditor,
    playClip,
    playRoomSound,
    playBuiltinMeme,
    preloadBuiltinCatalog,
    isBuiltinSoundHash,
    stopAllPlaybacks,
    stopLocalBroadcastOnMute,
    stopPeerPlaybacks,
    syncActivePlaybackGains,
    handleP2PMessage,
    handlePeerDisconnected,
    handleRoomReset,
    handleRoomSoundboardChanged,
    refreshPermissionsUi,
    handleKeydown,
    getRegisteredHotkeys,
    triggerHotkey,
    ensureInitialized,
    destroy,
  };
}
