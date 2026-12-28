// Synchronized Live P2P Watch Party Controller (Launcher/Owner-Controlled, Ed25519-Signed)
// - Local video files: LIVE real-time WebRTC MediaStream via captureStream() + volume-independent Web Audio
//   split (instant playback with zero download wait, automatic P2P FileTransfer fallback if unsupported).
// - Direct HTTPS video URLs: clock-skew-immune real-time play/pause/seek/playbackRate synchronization.
// - YouTube: bidirectional IFrame API postMessage live sync (Owner controls directly inside YouTube OR
//   via RiDisc bar; Viewers are 100% interaction-locked with shield, controls=0, disablekb=1 & anti-tamper).

import {
  FileTransferManager,
  RTCMesh,
  YOUTUBE_EMBED_ORIGIN,
  YOUTUBE_STANDARD_EMBED_ORIGIN,
  buildYouTubeEmbedUrl,
  computeSyncedPlaybackTime,
  computeWatchPartyPllRate,
  extractYouTubeStartSeconds,
  formatFileSize,
  formatPlaybackTime,
  parseWatchPartyUrl,
  parseYouTubeIframeMessage,
  shouldResyncPlaybackClock,
  shouldResyncYouTubeClock,
  type FileTransferState,
  type TransferFileMeta,
} from '@ridisc/core';
import type { PlatformBridge } from '@ridisc/platform';
import {
  buildRoomWatchPartyCanonical,
  buildRoomWatchPartyGrantCanonical,
  derivePeerIdFromPublicKeyHex,
  verifyAuthorizedWatchPartyState,
  verifyRoomWatchPartyGrant,
  verifyRoomWatchPartyState,
  type RoomWatchPartyGrant,
  type RoomWatchPartyState,
  type WatchPartyFileRef,
  type WatchPartySourceKind,
} from '@ridisc/protocol';
import type { ActiveRoomAuthSession, AppElements, AppState, ToastFn } from './app-dom-state.js';
import { flushScheduledStorage, loadNumber, loadStorage, saveStorage, scheduleSaveStorage } from './storage-device.js';

const WP_VOL_STORAGE_KEY = 'lc_wp_vol';
const WP_MUTED_STORAGE_KEY = 'lc_wp_muted';
const WP_MAX_CACHED_FILE_BLOBS = 2;
const WP_HEARTBEAT_MS = 750; // 2x tighter continuous clock-lock heartbeat
const WP_PAUSED_KEEPALIVE_TICKS = 6; // every ~4.5s while paused
const WP_LIVE_STREAM_FALLBACK_MS = 3_800;
const WP_LIVE_STREAM_NUDGE_MS = 220;
const WP_BLACK_FRAME_HEAL_FIRST_MS = 950;
const WP_BLACK_FRAME_HEAL_SECOND_MS = 2_200;
const WP_BLACK_FRAME_FALLBACK_MS = 4_800;
const WP_CANVAS_MAX_WIDTH = 1280;
const WP_CANVAS_MAX_HEIGHT = 720;
const WP_CAPTURE_FPS = 30;
const WP_CAPTURE_MIN_FRAME_INTERVAL_MS = 30;
const WP_HEALTH_CHECK_MS = 2_000;
const WP_VIEWER_MUTE_RECOVER_MS = 1_500;
const WP_VIEWER_RENEGOTIATE_COOLDOWN_MS = 6_000;
const WP_SCRUB_LIVE_THROTTLE_MS = 33; // ~30Hz zero-HoL live scrubber preview
const WP_UI_TICK_MS = 100; // crisp 10Hz live clock + broadcast PLL loop
const MAX_LOCAL_VIDEO_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB (matches FileTransferManager)
const YT_WIDGET_ID = 1;
const WP_PLAY_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const WP_PAUSE_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
const WP_FS_ENTER_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
const WP_FS_EXIT_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
const WP_FS_IDLE_HIDE_MS = 2_600;

interface CaptureCapableVideo extends HTMLVideoElement {
  captureStream?: (fps?: number) => MediaStream;
  mozCaptureStream?: (fps?: number) => MediaStream;
}

interface CanvasCaptureTrack extends MediaStreamTrack {
  requestFrame?: () => void;
}

function streamHasLiveVideo(stream: MediaStream | null): boolean {
  return Boolean(
    stream && stream.getVideoTracks().some((t) => t.readyState !== 'ended')
  );
}

function getStreamTrackSignature(stream: MediaStream | null): string {
  if (!stream) return '';
  return stream
    .getTracks()
    .filter((t) => t.readyState !== 'ended')
    .map((t) => `${t.kind}:${t.id}`)
    .sort()
    .join('|');
}

function computeSafeCaptureSize(
  videoWidth: number,
  videoHeight: number
): { width: number; height: number } {
  let w = Math.max(2, Math.floor(videoWidth));
  let h = Math.max(2, Math.floor(videoHeight));
  const scale = Math.min(1, WP_CANVAS_MAX_WIDTH / w, WP_CANVAS_MAX_HEIGHT / h);
  if (scale < 1) {
    w = Math.max(2, Math.floor(w * scale));
    h = Math.max(2, Math.floor(h * scale));
  }
  // Hardware/software WebRTC encoders require even pixel dimensions (prevents odd-size black frame stalls)
  return {
    width: Math.max(2, w & ~1),
    height: Math.max(2, h & ~1),
  };
}

interface AudioContextWithSink extends AudioContext {
  setSinkId?: (sinkId: string) => Promise<void>;
}

export interface WatchPartyControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  els: AppElements;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getFileTransfer: () => FileTransferManager;
  getActiveRoomAuth: () => ActiveRoomAuthSession | null;
  applySinkIdToElement: (el: HTMLMediaElement, deviceId: string) => Promise<boolean | void>;
  onStageVisibilityChanged?: () => void;
}

function makeWpFileId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
  return `wp_${rand}`;
}

function makeWpRandomId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

interface PendingOutgoingWpRequest {
  requestId: string;
  sourceKind: Exclude<WatchPartySourceKind, 'none'>;
  title: string;
  url: string | null;
  youtubeId: string | null;
  startSeconds: number;
  file: File | null;
  fileMeta: WatchPartyFileRef | null;
  createdAt: number;
}

interface PendingIncomingWpRequest {
  requestId: string;
  requesterPeerId: string;
  requesterPublicKeyHex: string;
  requesterName: string;
  sourceKind: Exclude<WatchPartySourceKind, 'none'>;
  title: string;
  url: string | null;
  youtubeId: string | null;
  fileMeta: WatchPartyFileRef | null;
  createdAt: number;
}

const WP_GRANT_TTL_MS = 6 * 60 * 60 * 1000;
const WP_MAX_INCOMING_REQUESTS = 16;

function getSafeEmbedOrigin(): string | null {
  try {
    const origin = typeof window !== 'undefined' ? window.location?.origin ?? '' : '';
    return /^https?:\/\/[^/\s]+$/i.test(origin) ? origin : null;
  } catch {
    return null;
  }
}

function isCrossOriginIsolatedContext(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      Boolean((window as Window & { crossOriginIsolated?: boolean }).crossOriginIsolated)
    );
  } catch {
    return false;
  }
}

function isDesktopLocalOrigin(origin: string | null): boolean {
  if (!origin) return false;
  return /^https?:\/\/(?:tauri\.localhost|asset\.localhost|localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin);
}

export function createWatchPartyController(deps: WatchPartyControllerDeps) {
  const {
    bridge,
    state,
    els,
    toast,
    isDestroyed,
    getRtc,
    getFileTransfer,
    getActiveRoomAuth,
    applySinkIdToElement,
  } = deps;

  let panelOpen = false;
  let active = false;
  let sourceKind: WatchPartySourceKind = 'none';
  let title = '';
  let sourceUrl: string | null = null;
  let youtubeId: string | null = null;
  let fileMeta: WatchPartyFileRef | null = null;
  let paused = true;
  let currentTime = 0;
  let playbackRate = 1.0;
  let updatedAt = 0;
  /** Local monotonic wall-clock anchor immune to cross-PC clock skew */
  let localAnchorMs = 0;
  /** Peer ID of the person who launched the active video for everyone */
  let launchedByPeerId: string | null = null;
  let remoteHostName = '';
  let remoteDuration = 0;
  let remoteHasLiveStream: boolean | null = null;

  let localSeq = 0;
  let lastRemoteSeq = 0;
  let lastOwnerSeq = 0;
  let lastOwnerOverrideAt = 0;
  let ownerGrantSeq = 0;
  let highestGrantSeq = 0;
  let lastGrantIdSeen: string | null = null;
  let lastGrantStateSeq = 0;
  let activeGrant: RoomWatchPartyGrant | null = null;
  let latestSignedState: RoomWatchPartyState | null = null;
  let cachedRemoteAuthorizedPacket: Record<string, unknown> | null = null;
  let pendingOutgoingRequest: PendingOutgoingWpRequest | null = null;
  const incomingRequests = new Map<string, PendingIncomingWpRequest>();
  let approvingRequestId: string | null = null;

  // Local media & live WebRTC capture state (Owner)
  let activeObjectUrl: string | null = null;
  let loadedSourceKey = '';
  let loadedFileId: string | null = null;
  const cachedFileBlobs = new Map<string, Blob>();

  function putCachedFileBlob(fileId: string, blob: Blob): void {
    if (cachedFileBlobs.has(fileId)) {
      cachedFileBlobs.delete(fileId);
    }
    cachedFileBlobs.set(fileId, blob);
    while (cachedFileBlobs.size > WP_MAX_CACHED_FILE_BLOBS) {
      let evictKey: string | null = null;
      for (const k of cachedFileBlobs.keys()) {
        if (k !== fileId && k !== loadedFileId && k !== fileMeta?.id) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) break;
      cachedFileBlobs.delete(evictKey);
      getFileTransfer().releasePreview?.(evictKey);
    }
  }

  function releaseVideoSource(fileId: string): void {
    const transfer = getFileTransfer();
    if (transfer.hasLocalFile?.(fileId)) transfer.unregisterLocalFile(fileId);
    else transfer.cancelTransfer(fileId);
    cachedFileBlobs.delete(fileId);
    transfer.releasePreview?.(fileId);
  }
  let ownerCaptureVideo: HTMLVideoElement | null = null;
  let ownerCaptureVideoCleanup: (() => void) | null = null;
  let ownerCaptureCanvas: HTMLCanvasElement | null = null;
  let ownerCaptureCtx: CanvasRenderingContext2D | null = null;
  let ownerCaptureCanvasCleanup: (() => void) | null = null;
  let ownerCaptureTrack: CanvasCaptureTrack | null = null;
  let ownerUsingCanvasCapture = false;
  let ownerVfcId: number | null = null;
  let ownerPumpTimer: ReturnType<typeof setInterval> | null = null;
  let ownerHealthTimer: ReturnType<typeof setInterval> | null = null;
  let ownerLastFrameDrawAt = 0;
  let ownerFrameBurstTimers: Array<ReturnType<typeof setTimeout>> = [];
  let ownerAudioCtx: AudioContextWithSink | null = null;
  let ownerMediaSource: MediaElementAudioSourceNode | null = null;
  let ownerLocalGain: GainNode | null = null;
  let ownerBroadcastDest: MediaStreamAudioDestinationNode | null = null;
  let localLiveStream: MediaStream | null = null;
  let ownerUsingCaptureVideo = false;
  let lastTimelineCurText = '';
  let lastTimelineDurText = '';
  let lastTimelineSeekPct = -1;
  let lastTimelineSeekMax = '';
  let lastTimelineSeekDisabled: boolean | null = null;
  let lastTimelineSeekTabIndex: number | null = null;
  let lastTimelinePaused: boolean | null = null;
  let lastTimelineRate = '';
  let lastTimelinePillState: 'hidden' | 'paused' | 'buffering' | 'live' | '' = '';
  let lastFsBtnState: boolean | null = null;

  // Remote live WebRTC Watch Party streams (Viewers)
  const remoteLiveStreams = new Map<string, MediaStream>();
  let usingRemoteLiveStream = false;
  let mountedRemoteStreamSig = '';
  let remoteStreamCleanup: (() => void) | null = null;
  let remoteVideoWatchdogTimers: Array<ReturnType<typeof setTimeout>> = [];
  let viewerHealthTimer: ReturnType<typeof setInterval> | null = null;
  let viewerMuteRecoverTimer: ReturnType<typeof setTimeout> | null = null;
  let viewerLastDecodedFrames = -1;
  let viewerStallStrikes = 0;
  let viewerLastRenegotiateAt = 0;
  let liveStreamFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let liveStreamNudgeTimer: ReturnType<typeof setTimeout> | null = null;

  // YouTube IFrame API bidirectional live sync state
  let ytReady = false;
  let ytDuration = 0;
  let ytLastKnownTime = 0;
  let ytLastTimeAt = 0;
  let ytPlayerState = -1;
  let lastYtPaused: boolean | null = null;
  let lastYtRate: number | null = null;
  let lastYtSeekEnforceAt = 0;
  let suppressYtHostUntil = 0;
  let ytAutoplayMutedAttempted = false;
  let ytHandshakeTimer: ReturnType<typeof setInterval> | null = null;
  let ytHandshakeAttempts = 0;
  let activeYtEmbedOrigin: typeof YOUTUBE_EMBED_ORIGIN | typeof YOUTUBE_STANDARD_EMBED_ORIGIN =
    YOUTUBE_EMBED_ORIGIN;
  let ytRecoveryStep = 0;
  let ytJsApiEnabled = true;
  let ytIframeLoadCleanup: (() => void) | null = null;

  // Local viewer/owner personal audio & UI state
  let localVolume = Math.max(0, Math.min(1, loadNumber(WP_VOL_STORAGE_KEY, 0.85, 0, 1)));
  let localMuted = loadStorage(WP_MUTED_STORAGE_KEY) === '1';
  let lastAppliedSinkId = '';
  let isBuffering = false;
  let dragOverDepth = 0;
  let fsIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let wpNativeFullscreen = false;
  let directStallTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSignPromise: Promise<RoomWatchPartyState | null> | null = null;
  let roomRevision = 0;
  let resignPending = false;
  let lastYtErrorToastAt = 0;
  let autoplayForcedMuted = false;
  let isSeekingSlider = false;
  let lastLiveScrubBroadcastAt = 0;
  let localScrubSeq = 0;
  let lastRemoteScrubSeq = 0;
  let lastRemoteScrubBaseSeq = 0;
  let suppressMediaEvents = false;
  let suppressMediaTimer: ReturnType<typeof setTimeout> | null = null;

  function beginSuppressMediaEvents(ms = 60): void {
    suppressMediaEvents = true;
    if (suppressMediaTimer) {
      clearTimeout(suppressMediaTimer);
      suppressMediaTimer = null;
    }
    suppressMediaTimer = setTimeout(() => {
      suppressMediaTimer = null;
      suppressMediaEvents = false;
    }, ms);
  }
  let heartbeatTick = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let uiTickTimer: ReturnType<typeof setInterval> | null = null;
  let lockToastTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const cleanups: Array<() => void> = [];

  function scheduleTimer(fn: () => void, ms: number): void {
    const id = setTimeout(() => {
      pendingTimers.delete(id);
      if (!isDestroyed()) fn();
    }, ms);
    pendingTimers.add(id);
  }

  function clearYouTubeHandshake(): void {
    if (ytHandshakeTimer) {
      clearInterval(ytHandshakeTimer);
      ytHandshakeTimer = null;
    }
    ytHandshakeAttempts = 0;
  }

  function clearLiveFallbackTimers(): void {
    if (liveStreamFallbackTimer) {
      clearTimeout(liveStreamFallbackTimer);
      liveStreamFallbackTimer = null;
    }
    if (liveStreamNudgeTimer) {
      clearTimeout(liveStreamNudgeTimer);
      liveStreamNudgeTimer = null;
    }
  }

  function clearRemoteVideoWatchdog(): void {
    for (const id of remoteVideoWatchdogTimers) clearTimeout(id);
    remoteVideoWatchdogTimers = [];
  }

  function stopViewerHealthMonitor(): void {
    if (viewerHealthTimer) {
      clearInterval(viewerHealthTimer);
      viewerHealthTimer = null;
    }
    if (viewerMuteRecoverTimer) {
      clearTimeout(viewerMuteRecoverTimer);
      viewerMuteRecoverTimer = null;
    }
    viewerLastDecodedFrames = -1;
    viewerStallStrikes = 0;
  }

  function stopOwnerHealthMonitor(): void {
    if (ownerHealthTimer) {
      clearInterval(ownerHealthTimer);
      ownerHealthTimer = null;
    }
  }

  function disposeOwnerCaptureCanvas(): void {
    if (ownerCaptureCanvasCleanup) {
      try {
        ownerCaptureCanvasCleanup();
      } catch {
        // ignore
      }
      ownerCaptureCanvasCleanup = null;
    }
    if (ownerCaptureCanvas) {
      try {
        ownerCaptureCanvas.width = 0;
        ownerCaptureCanvas.height = 0;
        ownerCaptureCanvas.remove();
      } catch {
        // ignore
      }
      ownerCaptureCanvas = null;
    }
    ownerCaptureCtx = null;
  }

  function clearRemoteStreamBindings(): void {
    stopViewerHealthMonitor();
    if (remoteStreamCleanup) {
      try {
        remoteStreamCleanup();
      } catch {
        // ignore
      }
      remoteStreamCleanup = null;
    }
    mountedRemoteStreamSig = '';
  }

  function clearOwnerFrameBurstTimers(): void {
    for (const id of ownerFrameBurstTimers) clearTimeout(id);
    ownerFrameBurstTimers = [];
  }

  function clearTimers(): void {
    for (const id of pendingTimers) clearTimeout(id);
    pendingTimers.clear();
    if (suppressMediaTimer) {
      clearTimeout(suppressMediaTimer);
      suppressMediaTimer = null;
    }
    suppressMediaEvents = false;
    clearYouTubeHandshake();
    clearLiveFallbackTimers();
    clearRemoteVideoWatchdog();
    stopOwnerHealthMonitor();
    clearRemoteStreamBindings();
    clearOwnerFrameBurstTimers();
    if (lockToastTimer) {
      clearTimeout(lockToastTimer);
      lockToastTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (uiTickTimer) {
      clearInterval(uiTickTimer);
      uiTickTimer = null;
    }
  }

  function syncBgCaptureKeepAlive(): void {
    const keepDecoding = Boolean(
      ownerUsingCaptureVideo && active && sourceKind === 'local-file' && !panelOpen
    );
    els.watchPartyPanel.classList.toggle('wp-panel--bg-capture', keepDecoding);
  }

  function isLocalOwner(): boolean {
    try {
      const auth = getActiveRoomAuth();
      return Boolean(state.joined && auth && auth.isOwner && auth.ownerPeerId === state.peerId);
    } catch {
      return false;
    }
  }

  function hasActiveLocalGrant(): boolean {
    try {
      const auth = getActiveRoomAuth();
      const localPub = state.identity?.publicKeyHex?.toLowerCase();
      return Boolean(
        state.joined &&
          auth &&
          localPub &&
          activeGrant &&
          activeGrant.roomId === auth.communityId &&
          activeGrant.roomSessionId === auth.roomSessionId &&
          activeGrant.ownerPeerId === auth.ownerPeerId &&
          activeGrant.authorizedPeerId === state.peerId &&
          activeGrant.authorizedPublicKeyHex.toLowerCase() === localPub &&
          activeGrant.issuedAt > lastOwnerOverrideAt &&
          activeGrant.seq >= highestGrantSeq &&
          Date.now() <= activeGrant.expiresAt
      );
    } catch {
      return false;
    }
  }

  function hasActiveDelegatedGrant(): boolean {
    return Boolean(
      activeGrant &&
        activeGrant.authorizedPeerId !== state.peerId &&
        activeGrant.issuedAt > lastOwnerOverrideAt &&
        Date.now() <= activeGrant.expiresAt
    );
  }

  /**
   * The active controller is either the Room Owner (when hosting or idle without an active
   * delegated grant) OR the participant explicitly authorized by the Room Owner via an
   * Ed25519-signed RoomWatchPartyGrant.
   */
  function isVideoController(): boolean {
    if (!state.joined) return false;
    if (isLocalOwner()) {
      if (hasActiveDelegatedGrant()) return false;
      if (!active) return true;
      return !launchedByPeerId || launchedByPeerId === state.peerId;
    }
    return Boolean(active && launchedByPeerId === state.peerId && hasActiveLocalGrant());
  }

  function renderRequestBar(): void {
    const req = pendingOutgoingRequest;
    if (!req || !state.joined || isLocalOwner()) {
      els.wpRequestBar.classList.add('hidden');
      return;
    }
    els.wpRequestText.textContent = `Aguardando o dono autorizar: ${req.title}`;
    els.wpRequestBar.classList.remove('hidden');
  }

  function renderApprovalBanner(): void {
    if (!isLocalOwner() || incomingRequests.size === 0) {
      els.wpApprovalBanner.classList.add('hidden');
      return;
    }
    const first = incomingRequests.values().next().value as PendingIncomingWpRequest | undefined;
    if (!first) {
      els.wpApprovalBanner.classList.add('hidden');
      return;
    }
    const extraCount = incomingRequests.size - 1;
    els.wpApprovalKicker.textContent =
      extraCount > 0
        ? `Pedido para Assistir (+${extraCount} na fila)`
        : 'Pedido para Assistir';
    els.wpApprovalName.textContent = `${first.requesterName} quer colocar no Assistir`;
    const sub =
      first.sourceKind === 'local-file' && first.fileMeta
        ? `Arquivo · ${first.fileMeta.name} (${formatFileSize(first.fileMeta.size)})`
        : first.sourceKind === 'youtube'
          ? `YouTube · ${first.url ?? first.title}`
          : `Vídeo · ${first.title}`;
    els.wpApprovalSub.textContent = sub;
    els.wpApprovalBanner.dataset.requesterPeerId = first.requesterPeerId;
    els.wpApprovalBanner.classList.remove('hidden');
  }

  function getLauncherName(): string {
    if (launchedByPeerId && launchedByPeerId === state.peerId) {
      return 'você';
    }
    if (launchedByPeerId) {
      const peerName = state.peers.get(launchedByPeerId)?.name?.trim();
      if (peerName) return peerName;
    }
    if (remoteHostName) return remoteHostName;
    return 'o dono';
  }

  function getActiveVideoEl(): HTMLVideoElement {
    return ownerUsingCaptureVideo && ownerCaptureVideo ? ownerCaptureVideo : els.wpVideo;
  }

  function isActive(): boolean {
    return active;
  }

  function isOpen(): boolean {
    return panelOpen;
  }

  function revokeActiveObjectUrl(): void {
    if (activeObjectUrl) {
      try {
        URL.revokeObjectURL(activeObjectUrl);
      } catch {
        // ignore
      }
      activeObjectUrl = null;
    }
  }

  function setAutoplayUnmutePrompt(visible: boolean): void {
    autoplayForcedMuted = visible;
    els.btnWpUnmuteOverlay.classList.toggle('hidden', !visible || !active || !panelOpen);
  }

  function flashViewerLockHint(): void {
    const who = getLauncherName();
    els.wpLockToast.textContent = `Somente ${who} (quem iniciou o vídeo) pode controlar`;
    els.wpLockToast.classList.remove('hidden');
    if (lockToastTimer) clearTimeout(lockToastTimer);
    lockToastTimer = setTimeout(() => {
      lockToastTimer = null;
      if (!isDestroyed()) {
        els.wpLockToast.classList.add('hidden');
      }
    }, 1_800);
  }

  function buildSourceKey(): string {
    if (!active || sourceKind === 'none') return '';
    if (sourceKind === 'local-file') return `file:${fileMeta?.id ?? ''}`;
    if (sourceKind === 'youtube') return `yt:${youtubeId ?? ''}:${isVideoController() ? 'host' : 'viewer'}`;
    return `url:${sourceUrl ?? ''}`;
  }

  function getEffectiveDuration(): number {
    if (sourceKind === 'youtube') {
      if (ytDuration > 0 && Number.isFinite(ytDuration)) return ytDuration;
      return remoteDuration > 0 ? remoteDuration : 0;
    }
    if (sourceKind === 'local-file' || sourceKind === 'direct-url') {
      const vid = getActiveVideoEl();
      if (!usingRemoteLiveStream && Number.isFinite(vid.duration) && vid.duration > 0) {
        return vid.duration;
      }
      return remoteDuration > 0 ? remoteDuration : 0;
    }
    return 0;
  }

  function getLivePlaybackTime(nowMs = Date.now()): number {
    if (!active || sourceKind === 'none') return 0;
    if (sourceKind === 'youtube') {
      if (isVideoController() && ytReady && ytLastTimeAt > 0 && nowMs - ytLastTimeAt < 2_500) {
        if (paused) return ytLastKnownTime;
        const deltaSec = Math.max(0, (nowMs - ytLastTimeAt) / 1000);
        return Math.max(0, ytLastKnownTime + deltaSec * playbackRate);
      }
      return computeSyncedPlaybackTime(
        { paused, currentTime, playbackRate, updatedAt: localAnchorMs || updatedAt },
        nowMs
      );
    }
    if (sourceKind === 'local-file' || sourceKind === 'direct-url') {
      const vid = getActiveVideoEl();
      if (!usingRemoteLiveStream && vid.readyState >= 1 && Number.isFinite(vid.currentTime)) {
        return vid.currentTime;
      }
      const computed = computeSyncedPlaybackTime(
        { paused, currentTime, playbackRate, updatedAt: localAnchorMs || updatedAt },
        nowMs
      );
      const dur = getEffectiveDuration();
      return dur > 0 ? Math.min(dur, computed) : computed;
    }
    return 0;
  }

  // ---------------------------------------------------------------------------
  // Owner Local Video Live WebRTC Capture (Volume-Independent Audio Split)
  // ---------------------------------------------------------------------------

  function ensureOwnerCaptureVideo(): HTMLVideoElement | null {
    if (ownerCaptureVideo) return ownerCaptureVideo;
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const v = document.createElement('video');
    v.className = 'wp-video hidden';
    v.playsInline = true;
    v.preload = 'auto';
    v.setAttribute('disablepictureinpicture', '');
    v.setAttribute('controlslist', 'nodownload noplaybackrate noremoteplayback');

    const onClick = (): void => {
      if (isVideoController() && active && ownerUsingCaptureVideo) {
        void togglePlayPause();
      }
    };
    const onEnded = (): void => {
      if (isVideoController() && active && ownerUsingCaptureVideo && !suppressMediaEvents) {
        paused = true;
        currentTime = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : currentTime;
        updatedAt = Date.now();
        localAnchorMs = updatedAt;
        updateTimelineUi();
        void signAndBroadcastState();
      }
    };
    const onPlayState = (): void => {
      if (!isVideoController() || !active || !ownerUsingCaptureVideo || suppressMediaEvents) return;
      const nextPaused = v.paused;
      if (nextPaused !== paused) {
        paused = nextPaused;
        currentTime = Number.isFinite(v.currentTime) ? v.currentTime : currentTime;
        updatedAt = Date.now();
        localAnchorMs = updatedAt;
        updateTimelineUi();
        void signAndBroadcastState();
      }
      if (ownerUsingCanvasCapture) {
        drawOwnerCaptureFrame(true);
      }
    };
    const onSeeked = (): void => {
      if (ownerUsingCaptureVideo && active && ownerUsingCanvasCapture) {
        drawOwnerCaptureFrame(true);
      }
    };
    const onError = (): void => {
      if (!isVideoController() || !active || !ownerUsingCaptureVideo || !v.getAttribute('src')) return;
      toast(
        'Não foi possível decodificar este vídeo local (formato/codec não suportado). Tente MP4 (H.264/AAC) ou WebM.',
        'warn',
        4500
      );
    };
    const onDblClick = (): void => {
      if (active && ownerUsingCaptureVideo) {
        toggleFullscreen();
      }
    };
    const onPlayingWake = (): void => {
      if (!active || !ownerUsingCaptureVideo) return;
      isBuffering = false;
      if (ownerAudioCtx && ownerAudioCtx.state === 'suspended') {
        void ownerAudioCtx.resume().catch(() => {});
      }
      if (ownerUsingCanvasCapture) {
        drawOwnerCaptureFrame(true);
      }
      updateTimelineUi();
    };
    const onWaiting = (): void => {
      if (!active || !ownerUsingCaptureVideo) return;
      isBuffering = true;
      updateTimelineUi();
    };
    v.addEventListener('click', onClick);
    v.addEventListener('dblclick', onDblClick);
    v.addEventListener('ended', onEnded);
    v.addEventListener('play', onPlayState);
    v.addEventListener('pause', onPlayState);
    v.addEventListener('playing', onPlayingWake);
    v.addEventListener('waiting', onWaiting);
    v.addEventListener('seeked', onSeeked);
    v.addEventListener('error', onError);
    ownerCaptureVideoCleanup = () => {
      v.removeEventListener('click', onClick);
      v.removeEventListener('dblclick', onDblClick);
      v.removeEventListener('ended', onEnded);
      v.removeEventListener('play', onPlayState);
      v.removeEventListener('pause', onPlayState);
      v.removeEventListener('playing', onPlayingWake);
      v.removeEventListener('waiting', onWaiting);
      v.removeEventListener('seeked', onSeeked);
      v.removeEventListener('error', onError);
      try {
        v.pause();
        v.removeAttribute('src');
        v.load();
      } catch {
        // ignore
      }
      v.remove();
    };

    if (els.wpStage && typeof els.wpStage.insertBefore === 'function') {
      els.wpStage.insertBefore(v, els.wpVideo);
    }
    ownerCaptureVideo = v;
    return v;
  }

  function disposeOwnerAudioAndCaptureVideo(): void {
    if (ownerAudioCtx) {
      try {
        ownerMediaSource?.disconnect();
        ownerLocalGain?.disconnect();
      } catch {
        // ignore
      }
      void ownerAudioCtx.close().catch(() => {});
      ownerAudioCtx = null;
      ownerMediaSource = null;
      ownerLocalGain = null;
      ownerBroadcastDest = null;
    }
    if (ownerCaptureVideoCleanup) {
      const fn = ownerCaptureVideoCleanup;
      ownerCaptureVideoCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
    ownerCaptureVideo = null;
  }

  function ensureOwnerAudioGraph(videoEl: HTMLVideoElement): MediaStreamTrack | null {
    try {
      const AudioCtx =
        typeof window !== 'undefined'
          ? (window.AudioContext ||
              (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
          : undefined;
      if (!AudioCtx) return null;

      if (!ownerAudioCtx) {
        ownerAudioCtx = new AudioCtx() as AudioContextWithSink;
      }
      if (!ownerMediaSource) {
        ownerMediaSource = ownerAudioCtx.createMediaElementSource(videoEl);
        ownerLocalGain = ownerAudioCtx.createGain();
        ownerBroadcastDest = ownerAudioCtx.createMediaStreamDestination();
        ownerMediaSource.connect(ownerLocalGain);
        ownerLocalGain.connect(ownerAudioCtx.destination);
        ownerMediaSource.connect(ownerBroadcastDest);
      }
      if (ownerAudioCtx.state !== 'closed') {
        void ownerAudioCtx.resume().catch(() => {});
      }
      if (
        state.audioSettings.outputDeviceId &&
        typeof ownerAudioCtx.setSinkId === 'function'
      ) {
        void ownerAudioCtx.setSinkId(state.audioSettings.outputDeviceId).catch(() => {});
      }
      return ownerBroadcastDest?.stream.getAudioTracks()[0] ?? null;
    } catch {
      return null;
    }
  }

  function recoverOwnerCaptureCanvas(): void {
    if (!isVideoController() || !active || sourceKind !== 'local-file' || !ownerCaptureVideo || isDestroyed()) {
      return;
    }
    disposeOwnerCaptureCanvas();
    if (ownerCaptureVideo.readyState >= 2 && ownerCaptureVideo.videoWidth > 0) {
      startOwnerLiveCapture(ownerCaptureVideo);
    }
  }

  function drawOwnerCaptureFrame(forceRequestFrame = false): boolean {
    if (
      !ownerCaptureVideo ||
      !ownerCaptureCanvas ||
      !ownerCaptureCtx ||
      !ownerUsingCanvasCapture ||
      !active ||
      isDestroyed()
    ) {
      return false;
    }
    const ctxWithLoss = ownerCaptureCtx as CanvasRenderingContext2D & { isContextLost?: () => boolean };
    if (typeof ctxWithLoss.isContextLost === 'function' && ctxWithLoss.isContextLost()) {
      recoverOwnerCaptureCanvas();
      return false;
    }
    const vw = ownerCaptureVideo.videoWidth;
    const vh = ownerCaptureVideo.videoHeight;
    if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0 || ownerCaptureVideo.readyState < 2) {
      return false;
    }
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!forceRequestFrame && nowPerf - ownerLastFrameDrawAt < WP_CAPTURE_MIN_FRAME_INTERVAL_MS) {
      return false;
    }
    const { width, height } = computeSafeCaptureSize(vw, vh);
    if (ownerCaptureCanvas.width !== width || ownerCaptureCanvas.height !== height) {
      ownerCaptureCanvas.width = width;
      ownerCaptureCanvas.height = height;
    }
    try {
      ownerCaptureCtx.drawImage(ownerCaptureVideo, 0, 0, width, height);
      ownerLastFrameDrawAt = nowPerf;
      // Always push explicit requestFrame() after drawing so Chromium/WebView2 never silently
      // suspends canvas.captureStream() emission during long sessions or background playback!
      if (ownerCaptureTrack && typeof ownerCaptureTrack.requestFrame === 'function') {
        ownerCaptureTrack.requestFrame();
      }
      return true;
    } catch {
      return false;
    }
  }

  function runOwnerCaptureHealthCheck(): void {
    if (isDestroyed() || !isVideoController() || !active || sourceKind !== 'local-file' || !ownerCaptureVideo) {
      stopOwnerHealthMonitor();
      return;
    }
    if (!paused && ownerAudioCtx && ownerAudioCtx.state === 'suspended') {
      void ownerAudioCtx.resume().catch(() => {});
    }
    if (
      !paused &&
      ownerCaptureVideo.paused &&
      !ownerCaptureVideo.ended &&
      ownerCaptureVideo.readyState >= 2
    ) {
      playWithAutoplayFallback(ownerCaptureVideo);
    }
    if (ownerCaptureVideo.readyState < 2 || ownerCaptureVideo.videoWidth <= 0) {
      return;
    }
    if (ownerUsingCanvasCapture) {
      const ctxWithLoss = ownerCaptureCtx as (CanvasRenderingContext2D & { isContextLost?: () => boolean }) | null;
      const contextLost = Boolean(ctxWithLoss && typeof ctxWithLoss.isContextLost === 'function' && ctxWithLoss.isContextLost());
      const trackDead = !ownerCaptureTrack || ownerCaptureTrack.readyState === 'ended';
      if (contextLost || trackDead) {
        recoverOwnerCaptureCanvas();
        return;
      }
      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!ownerCaptureVideo.paused && !ownerCaptureVideo.ended && nowPerf - ownerLastFrameDrawAt > 1_200) {
        drawOwnerCaptureFrame(true);
        startOwnerFramePump(ownerCaptureVideo);
      }
      return;
    }
    const vidTracks = localLiveStream?.getVideoTracks() ?? [];
    if (vidTracks.length === 0 || vidTracks.every((t) => t.readyState === 'ended')) {
      startOwnerLiveCapture(ownerCaptureVideo);
    }
  }

  function ensureOwnerHealthMonitor(): void {
    stopOwnerHealthMonitor();
    if (!isVideoController() || !active || sourceKind !== 'local-file') return;
    ownerHealthTimer = setInterval(() => {
      runOwnerCaptureHealthCheck();
    }, WP_HEALTH_CHECK_MS);
  }

  function stopOwnerFramePump(): void {
    clearOwnerFrameBurstTimers();
    if (ownerVfcId !== null && ownerCaptureVideo) {
      const capVid = ownerCaptureVideo as CaptureCapableVideo;
      if (typeof capVid.cancelVideoFrameCallback === 'function') {
        try {
          capVid.cancelVideoFrameCallback(ownerVfcId);
        } catch {
          // ignore
        }
      }
      ownerVfcId = null;
    }
    if (ownerPumpTimer) {
      clearInterval(ownerPumpTimer);
      ownerPumpTimer = null;
    }
    ownerCaptureTrack = null;
    ownerUsingCanvasCapture = false;
  }

  function startOwnerFramePump(videoEl: HTMLVideoElement): void {
    if (ownerVfcId !== null) {
      const prevCap = videoEl as CaptureCapableVideo;
      if (typeof prevCap.cancelVideoFrameCallback === 'function') {
        try {
          prevCap.cancelVideoFrameCallback(ownerVfcId);
        } catch {
          // ignore
        }
      }
      ownerVfcId = null;
    }
    if (ownerPumpTimer) {
      clearInterval(ownerPumpTimer);
      ownerPumpTimer = null;
    }

    const capVid = videoEl as CaptureCapableVideo;
    if (typeof capVid.requestVideoFrameCallback === 'function') {
      const onVideoFrame = (): void => {
        ownerVfcId = null;
        if (!ownerUsingCanvasCapture || ownerCaptureVideo !== videoEl || !active || isDestroyed()) {
          return;
        }
        drawOwnerCaptureFrame(false);
        try {
          ownerVfcId = capVid.requestVideoFrameCallback!(onVideoFrame);
        } catch {
          ownerVfcId = null;
        }
      };
      try {
        ownerVfcId = capVid.requestVideoFrameCallback(onVideoFrame);
      } catch {
        ownerVfcId = null;
      }
    }

    // Resilient backup pump:
    // - When requestVideoFrameCallback drives frames, back off backup check to 120ms (4x fewer wakeups!)
    // - When rVFC is unavailable, poll at 33ms (30fps)
    // - Emits 2fps paused keepalive frames so late joiners ALWAYS receive the exact paused frame (never black!)
    const backupIntervalMs = ownerVfcId !== null ? 120 : 33;
    ownerPumpTimer = setInterval(() => {
      if (!ownerUsingCanvasCapture || ownerCaptureVideo !== videoEl || !active || isDestroyed()) {
        stopOwnerFramePump();
        return;
      }
      const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const elapsed = nowPerf - ownerLastFrameDrawAt;
      if (videoEl.paused || videoEl.ended) {
        if (elapsed >= 500) {
          drawOwnerCaptureFrame(true);
        }
      } else if (elapsed >= 80) {
        drawOwnerCaptureFrame(true);
      }
    }, backupIntervalMs);
  }

  function pumpOwnerLiveFrameBurst(): void {
    if (!isVideoController() || !active || sourceKind !== 'local-file' || !ownerCaptureVideo) return;

    // Upgrade to GPU Canvas Bridge on demand if initial capture started before videoWidth > 0
    if (
      !ownerUsingCanvasCapture &&
      ownerCaptureVideo.videoWidth > 0 &&
      ownerCaptureVideo.videoHeight > 0 &&
      ownerCaptureVideo.readyState >= 2
    ) {
      startOwnerLiveCapture(ownerCaptureVideo);
    }

    if (ownerUsingCanvasCapture) {
      drawOwnerCaptureFrame(true);
      clearOwnerFrameBurstTimers();
      for (const delay of [140, 380, 820, 1450]) {
        const id = setTimeout(() => {
          ownerFrameBurstTimers = ownerFrameBurstTimers.filter((t) => t !== id);
          if (!isDestroyed() && active && ownerUsingCanvasCapture) {
            drawOwnerCaptureFrame(true);
          }
        }, delay);
        ownerFrameBurstTimers.push(id);
      }
      return;
    }

    // Direct captureStream fallback: if video track died, re-capture; if paused, nudge currentTime to emit a frame
    const vidTracks = localLiveStream?.getVideoTracks() ?? [];
    if (vidTracks.length === 0 || vidTracks.every((t) => t.readyState === 'ended')) {
      startOwnerLiveCapture(ownerCaptureVideo);
      return;
    }
    if (ownerCaptureVideo.paused && ownerCaptureVideo.readyState >= 2) {
      beginSuppressMediaEvents(80);
      try {
        const cur = ownerCaptureVideo.currentTime;
        ownerCaptureVideo.currentTime = cur;
      } catch {
        // ignore
      }
    }
  }

  function startOwnerLiveCapture(videoEl: HTMLVideoElement): boolean {
    if (typeof MediaStream !== 'function') {
      return false;
    }

    // Volume-independent broadcast audio via Web Audio graph so Owner muting locally never silences viewers
    const splitAudioTrack = ensureOwnerAudioGraph(videoEl);
    if (splitAudioTrack) {
      videoEl.muted = false;
      videoEl.volume = 1;
    }

    // 1. Primary path: Compositor-mounted double-buffered 2D Canvas Frame Bridge (NO desynchronized:true!)
    // Eliminates Chromium/WebView2 D3D11 single-buffer black-frame eviction, late-joiner black video,
    // paused freeze, odd-dimension codec stalls, and offscreen canvas throttling!
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    if (
      Number.isFinite(vw) &&
      Number.isFinite(vh) &&
      vw > 0 &&
      vh > 0 &&
      videoEl.readyState >= 2 &&
      typeof document !== 'undefined' &&
      typeof document.createElement === 'function'
    ) {
      try {
        disposeOwnerCaptureCanvas();
        const freshCanvas = document.createElement('canvas');
        freshCanvas.className = 'wp-capture-canvas';
        freshCanvas.setAttribute('aria-hidden', 'true');
        if (els.wpStage && typeof els.wpStage.appendChild === 'function') {
          els.wpStage.appendChild(freshCanvas);
        }
        ownerCaptureCanvas = freshCanvas;

        if (typeof ownerCaptureCanvas.captureStream === 'function') {
          // NEVER pass desynchronized:true on a captured canvas — Chromium D3D11 single-buffered
          // swapchains desync with CanvasCaptureHandler after a while and emit solid black frames!
          const ctx =
            ownerCaptureCanvas.getContext('2d', { alpha: false }) ??
            ownerCaptureCanvas.getContext('2d');
          if (ctx) {
            ownerCaptureCtx = ctx;
            const onContextLost = (ev: Event): void => {
              ev.preventDefault?.();
              recoverOwnerCaptureCanvas();
            };
            if (typeof freshCanvas.addEventListener === 'function') {
              freshCanvas.addEventListener('contextlost', onContextLost);
              ownerCaptureCanvasCleanup = () => {
                freshCanvas.removeEventListener('contextlost', onContextLost);
              };
            }
            ctx.imageSmoothingEnabled = true;
            try {
              ctx.imageSmoothingQuality = 'high';
            } catch {
              // ignore unsupported quality hint
            }
            const { width, height } = computeSafeCaptureSize(vw, vh);
            ownerCaptureCanvas.width = width;
            ownerCaptureCanvas.height = height;
            ctx.drawImage(videoEl, 0, 0, width, height);
            ownerLastFrameDrawAt = typeof performance !== 'undefined' ? performance.now() : Date.now();

            const canvasStream = ownerCaptureCanvas.captureStream(WP_CAPTURE_FPS);
            const canvasVideoTrack =
              (canvasStream.getVideoTracks().find((t) => t.readyState !== 'ended') as
                | CanvasCaptureTrack
                | undefined) ?? null;

            if (canvasVideoTrack) {
              try {
                if ('contentHint' in canvasVideoTrack) {
                  canvasVideoTrack.contentHint = 'motion';
                }
              } catch {
                // ignore
              }
              let audioTracks: MediaStreamTrack[] = splitAudioTrack ? [splitAudioTrack] : [];
              if (audioTracks.length === 0) {
                const capVid = videoEl as CaptureCapableVideo;
                try {
                  const fallbackCaptured =
                    typeof capVid.captureStream === 'function'
                      ? capVid.captureStream(WP_CAPTURE_FPS)
                      : typeof capVid.mozCaptureStream === 'function'
                        ? capVid.mozCaptureStream(WP_CAPTURE_FPS)
                        : null;
                  if (fallbackCaptured) {
                    for (const vt of fallbackCaptured.getVideoTracks()) {
                      try {
                        vt.stop();
                      } catch {
                        // ignore
                      }
                    }
                    audioTracks = fallbackCaptured
                      .getAudioTracks()
                      .filter((t) => t.readyState !== 'ended');
                  }
                } catch {
                  // silent video or captureStream unsupported
                }
              }

              stopOwnerFramePump();
              ownerCaptureTrack = canvasVideoTrack;
              ownerUsingCanvasCapture = true;
              startOwnerFramePump(videoEl);
              ensureOwnerHealthMonitor();

              const combined = new MediaStream([canvasVideoTrack, ...audioTracks]);
              if (localLiveStream && localLiveStream !== combined) {
                stopLocalLiveStreamTracksOnly(localLiveStream);
              }
              localLiveStream = combined;
              getRtc()?.setLocalWatchPartyStream(combined);
              syncLocalAudioSettings();
              syncBgCaptureKeepAlive();
              pumpOwnerLiveFrameBurst();
              return true;
            }
          }
        }
      } catch {
        // Fall through to direct captureStream fallback
      }
    }

    // 2. Fallback path: direct HTMLVideoElement.captureStream() (used before videoWidth > 0 or in environments without canvas.captureStream)
    const capVid = videoEl as CaptureCapableVideo;
    const captureFn =
      typeof capVid.captureStream === 'function'
        ? () => capVid.captureStream!(WP_CAPTURE_FPS)
        : typeof capVid.mozCaptureStream === 'function'
          ? () => capVid.mozCaptureStream!(WP_CAPTURE_FPS)
          : null;
    if (!captureFn) {
      return false;
    }

    try {
      const captured = captureFn();
      const videoTracks = captured.getVideoTracks().filter((t) => t.readyState !== 'ended');
      if (videoTracks.length === 0) return false;

      const audioTracks = splitAudioTrack
        ? [splitAudioTrack]
        : captured.getAudioTracks().filter((t) => t.readyState !== 'ended');

      stopOwnerFramePump();
      ensureOwnerHealthMonitor();
      const combined = new MediaStream([...videoTracks, ...audioTracks]);
      if (localLiveStream && localLiveStream !== combined) {
        stopLocalLiveStreamTracksOnly(localLiveStream);
      }
      localLiveStream = combined;
      getRtc()?.setLocalWatchPartyStream(combined);
      syncLocalAudioSettings();
      syncBgCaptureKeepAlive();
      return true;
    } catch {
      return false;
    }
  }

  function stopLocalLiveStreamTracksOnly(stream: MediaStream | null): void {
    if (!stream) return;
    for (const track of stream.getTracks()) {
      // Never stop the persistent MediaStreamAudioDestinationNode track (reused across owner files)
      const isSharedDestTrack =
        ownerBroadcastDest && ownerBroadcastDest.stream.getAudioTracks().includes(track);
      if (!isSharedDestTrack) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
  }

  function stopOwnerLiveCapture(opts?: { suspendAudioCtx?: boolean }): void {
    stopOwnerHealthMonitor();
    stopOwnerFramePump();
    disposeOwnerCaptureCanvas();
    const prev = localLiveStream;
    localLiveStream = null;
    getRtc()?.setLocalWatchPartyStream(null);
    stopLocalLiveStreamTracksOnly(prev);
    if (ownerCaptureVideo) {
      ownerCaptureVideo.pause();
      ownerCaptureVideo.removeAttribute('src');
      ownerCaptureVideo.load();
      ownerCaptureVideo.classList.add('hidden');
    }
    // VID-05: Suspend AudioContext when idle so Windows audio session doesn't stay hot
    if (opts?.suspendAudioCtx !== false && ownerAudioCtx && ownerAudioCtx.state === 'running') {
      void ownerAudioCtx.suspend().catch(() => {});
    }
    ownerUsingCaptureVideo = false;
    syncBgCaptureKeepAlive();
  }

  function syncLiveStreamToRtc(): void {
    const rtc = getRtc();
    if (!rtc) return;
    if (isVideoController() && active && sourceKind === 'local-file' && localLiveStream) {
      rtc.setLocalWatchPartyStream(localLiveStream);
    }
  }

  // ---------------------------------------------------------------------------
  // Personal Audio Settings (100% Independent per Participant!)
  // ---------------------------------------------------------------------------

  function syncLocalAudioSettings(): void {
    const effectiveMuted = localMuted || Boolean(state.profile.deafened);
    const pct = Math.round(localVolume * 100);
    els.wpVolume.value = String(pct);
    els.wpVolume.style.setProperty('--range-pct', `${pct}%`);
    els.btnWpMute.classList.toggle('is-off', effectiveMuted || pct === 0);

    if (ownerUsingCaptureVideo && ownerCaptureVideo) {
      if (ownerLocalGain && ownerAudioCtx) {
        ownerCaptureVideo.muted = false;
        ownerCaptureVideo.volume = 1;
        ownerLocalGain.gain.value = effectiveMuted ? 0 : localVolume;
      } else {
        ownerCaptureVideo.muted = effectiveMuted;
        ownerCaptureVideo.volume = localVolume;
      }
    }

    els.wpVideo.muted = effectiveMuted;
    els.wpVideo.volume = localVolume;

    const desiredSink = state.audioSettings.outputDeviceId || '';
    if (desiredSink !== lastAppliedSinkId) {
      lastAppliedSinkId = desiredSink;
      void applySinkIdToElement(els.wpVideo, desiredSink);
      if (ownerAudioCtx && typeof ownerAudioCtx.setSinkId === 'function') {
        void ownerAudioCtx.setSinkId(desiredSink).catch(() => {});
      }
    }

    if (sourceKind === 'youtube' && ytReady && ytJsApiEnabled && els.wpIframe.contentWindow) {
      const ytEffectiveMuted = effectiveMuted || autoplayForcedMuted;
      postYouTubeCommand(ytEffectiveMuted ? 'mute' : 'unMute');
      postYouTubeCommand('setVolume', [pct]);
    }

    if (!effectiveMuted && autoplayForcedMuted && sourceKind !== 'youtube') {
      setAutoplayUnmutePrompt(false);
    }
  }

  // ---------------------------------------------------------------------------
  // YouTube Bidirectional IFrame PostMessage Bridge & Error-5 Auto-Recovery
  // ---------------------------------------------------------------------------

  function bindYouTubeIframeLoad(): void {
    if (ytIframeLoadCleanup) {
      ytIframeLoadCleanup();
      ytIframeLoadCleanup = null;
    }
    const frame = els.wpIframe;
    const onLoad = (): void => {
      if (active && sourceKind === 'youtube' && youtubeId && ytJsApiEnabled) {
        sendYouTubeHandshakeOnce();
      }
    };
    frame.addEventListener('load', onLoad);
    ytIframeLoadCleanup = () => frame.removeEventListener('load', onLoad);
  }

  function ensureCleanYouTubeIframe(requireCredentialless: boolean, forceRecreate = false): void {
    const current = els.wpIframe;
    const currentlyCredentialless = current.hasAttribute('credentialless');
    const needsSwap =
      forceRecreate || (!requireCredentialless && currentlyCredentialless);

    if (needsSwap && typeof document !== 'undefined' && current.parentNode) {
      const fresh = document.createElement('iframe');
      fresh.id = current.id || 'wp-iframe';
      fresh.className = current.className;
      fresh.title = current.title || 'Assistir Juntos — YouTube';
      fresh.referrerPolicy = 'strict-origin-when-cross-origin';
      fresh.allow =
        current.getAttribute('allow') ||
        'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen';
      fresh.allowFullscreen = true;
      fresh.tabIndex = current.tabIndex;
      if (requireCredentialless) {
        fresh.setAttribute('credentialless', '');
        try {
          (fresh as HTMLIFrameElement & { credentialless?: boolean }).credentialless = true;
        } catch {
          // ignore on browsers without credentialless property
        }
      }
      current.parentNode.replaceChild(fresh, current);
      els.wpIframe = fresh;
      bindYouTubeIframeLoad();
      return;
    }

    if (requireCredentialless) {
      // Required on COEP: credentialless sites (https://ridisc.pages.dev) so Chromium loads YouTube embeds
      // instead of failing with ERR_BLOCKED_BY_RESPONSE (coep-frame-resource-needs-coep-header).
      els.wpIframe.setAttribute('credentialless', '');
      try {
        (els.wpIframe as HTMLIFrameElement & { credentialless?: boolean }).credentialless = true;
      } catch {
        // ignore on browsers without credentialless property
      }
    } else {
      els.wpIframe.removeAttribute('credentialless');
      try {
        (els.wpIframe as HTMLIFrameElement & { credentialless?: boolean }).credentialless = false;
      } catch {
        // ignore
      }
    }
  }

  function loadYouTubeEmbedForStep(step: number, forceRecreate = false): void {
    if (!youtubeId) return;
    const safeOrigin = getSafeEmbedOrigin();
    const needsCredentialless = isCrossOriginIsolatedContext();
    const primaryHost =
      !needsCredentialless || isDesktopLocalOrigin(safeOrigin)
        ? YOUTUBE_STANDARD_EMBED_ORIGIN
        : YOUTUBE_EMBED_ORIGIN;
    const alternateHost =
      primaryHost === YOUTUBE_EMBED_ORIGIN
        ? YOUTUBE_STANDARD_EMBED_ORIGIN
        : YOUTUBE_EMBED_ORIGIN;

    const clampedStep = Math.max(0, Math.min(3, step));
    ytRecoveryStep = clampedStep;
    lastYtPaused = null;
    lastYtRate = null;
    lastYtSeekEnforceAt = 0;
    ytReady = false;

    let embedOrigin: typeof YOUTUBE_EMBED_ORIGIN | typeof YOUTUBE_STANDARD_EMBED_ORIGIN = primaryHost;
    // On Tauri local protocols (http://tauri.localhost), omitting the non-public `origin` query param
    // prevents YouTube HTML5 Error 5 / Error 153 while still allowing inbound postMessage verified by ev.origin + ev.source.
    let originParam: string | null = isDesktopLocalOrigin(safeOrigin) ? null : safeOrigin;
    let autoplay = !paused;
    let startMuted = localMuted || Boolean(state.profile.deafened);
    let enableJsApi = true;

    if (clampedStep === 1) {
      // Recovery 1: flip YouTube host (youtube-nocookie <-> youtube.com) + muted start to bypass Error 5 HTML5/cookie-partitioning
      embedOrigin = alternateHost;
      originParam = isDesktopLocalOrigin(safeOrigin) ? null : safeOrigin;
      autoplay = !paused;
      startMuted = true;
      enableJsApi = true;
    } else if (clampedStep === 2) {
      // Recovery 2: standard youtube.com without explicit origin param + manual playVideo on onReady (bypasses WebView2/Brave origin/autoplay Error 5)
      embedOrigin = YOUTUBE_STANDARD_EMBED_ORIGIN;
      originParam = null;
      autoplay = false;
      startMuted = true;
      enableJsApi = true;
    } else if (clampedStep >= 3) {
      // Recovery 3: bare standard YouTube embed without JS API so playback still works even under strict adblockers/WebViews
      embedOrigin = YOUTUBE_STANDARD_EMBED_ORIGIN;
      originParam = null;
      autoplay = false;
      startMuted = false;
      enableJsApi = false;
    }

    activeYtEmbedOrigin = embedOrigin;
    ytJsApiEnabled = enableJsApi;
    ensureCleanYouTubeIframe(needsCredentialless, forceRecreate || clampedStep > 0);
    els.wpIframe.classList.remove('hidden');

    if (startMuted && !localMuted && !state.profile.deafened && clampedStep > 0) {
      setAutoplayUnmutePrompt(true);
    }

    const startSec = Math.floor(
      computeSyncedPlaybackTime({
        paused,
        currentTime,
        playbackRate,
        updatedAt: localAnchorMs || updatedAt,
      })
    );
    els.wpIframe.src = buildYouTubeEmbedUrl(youtubeId, {
      interactive: isVideoController() || clampedStep >= 3,
      autoplay,
      startSec,
      origin: originParam,
      widgetId: YT_WIDGET_ID,
      embedOrigin,
      mute: startMuted,
      enableJsApi,
    });
    if (enableJsApi) {
      // VID-UPG-03: Subtle loading feedback until YouTube iframe confirms onReady
      if (clampedStep > 0) {
        showProgressOverlay(
          'Reconectando player do YouTube...',
          100,
          `Tentativa ${clampedStep + 1}/4 de compatibilidade`
        );
      }
      startYouTubeHandshake();
    } else {
      clearYouTubeHandshake();
      hideProgressOverlay();
      if (!isVideoController()) {
        toast(
          'Modo compatível do YouTube ativado — você pode clicar diretamente no vídeo para reproduzir.',
          'info',
          4200
        );
      }
      renderUi();
    }
  }

  function postYouTubeRaw(payload: Record<string, unknown>): void {
    if (!els.wpIframe.contentWindow || !youtubeId || !ytJsApiEnabled) return;
    try {
      els.wpIframe.contentWindow.postMessage(JSON.stringify(payload), activeYtEmbedOrigin);
    } catch {
      // ignore cross-origin before iframe ready
    }
  }

  function postYouTubeCommand(func: string, args: unknown[] = []): void {
    if (!els.wpIframe.contentWindow || !youtubeId || !ytJsApiEnabled) return;
    postYouTubeRaw({
      event: 'command',
      func,
      args,
      id: YT_WIDGET_ID,
      channel: 'widget',
    });
  }

  function sendYouTubeHandshakeOnce(): void {
    if (!els.wpIframe.contentWindow || sourceKind !== 'youtube' || !youtubeId || !active || !ytJsApiEnabled) return;
    postYouTubeRaw({ event: 'listening', id: YT_WIDGET_ID, channel: 'widget' });
    postYouTubeCommand('addEventListener', ['onReady']);
    postYouTubeCommand('addEventListener', ['onStateChange']);
    postYouTubeCommand('addEventListener', ['onPlaybackRateChange']);
    postYouTubeCommand('addEventListener', ['onError']);
  }

  function startYouTubeHandshake(): void {
    clearYouTubeHandshake();
    ytReady = false;
    ytDuration = 0;
    ytLastKnownTime = currentTime;
    ytLastTimeAt = 0;
    ytPlayerState = -1;
    ytAutoplayMutedAttempted = false;
    sendYouTubeHandshakeOnce();
    ytHandshakeTimer = setInterval(() => {
      if (isDestroyed() || !active || sourceKind !== 'youtube' || ytReady || !ytJsApiEnabled) {
        clearYouTubeHandshake();
        return;
      }
      const maxAttempts = ytRecoveryStep === 0 ? 45 : 30;
      if (ytHandshakeAttempts >= maxAttempts) {
        clearYouTubeHandshake();
        if (ytRecoveryStep < 3 && youtubeId) {
          loadYouTubeEmbedForStep(ytRecoveryStep + 1, true);
        }
        return;
      }
      ytHandshakeAttempts += 1;
      sendYouTubeHandshakeOnce();
    }, 100);
  }

  function handleWindowMessage(ev: MessageEvent): void {
    if (isDestroyed() || !active || sourceKind !== 'youtube' || !youtubeId) return;
    if (
      ev.origin !== 'https://www.youtube-nocookie.com' &&
      ev.origin !== 'https://www.youtube.com'
    ) {
      return;
    }
    if (!els.wpIframe.contentWindow || ev.source !== els.wpIframe.contentWindow) return;

    const msg = parseYouTubeIframeMessage(ev.data);
    if (!msg) return;

    const now = Date.now();
    if (typeof msg.errorCode === 'number') {
      // Automatic multi-stage self-healing for HTML5 player Error 5 (and Error 2 / 153 config errors):
      // transparently flips embed host (youtube-nocookie <-> youtube.com), clears credentialless on non-COEP,
      // and retries with clean params instead of leaving the player broken!
      if (
        (msg.errorCode === 5 || msg.errorCode === 2 || msg.errorCode === 153) &&
        ytRecoveryStep < 3
      ) {
        loadYouTubeEmbedForStep(ytRecoveryStep + 1, true);
        return;
      }
      // Non-escalatable YouTube error (100/101/150 or final step exhausted): stop handshake timer & clear overlay
      clearYouTubeHandshake();
      hideProgressOverlay();
      if (now - lastYtErrorToastAt > 3_500) {
        lastYtErrorToastAt = now;
        const reason =
          msg.errorCode === 101 || msg.errorCode === 150
            ? 'Este vídeo do YouTube bloqueia reprodução incorporada (embed). Tente outro link ou use Transmitir Tela.'
            : msg.errorCode === 100
              ? 'Vídeo do YouTube indisponível ou privado.'
              : `Erro no player do YouTube (código ${msg.errorCode}).`;
        toast(reason, 'warn', 4800);
      }
      return;
    }

    const justBecameReady = !ytReady;
    if (justBecameReady) {
      ytReady = true;
      clearYouTubeHandshake();
      hideProgressOverlay();
    }

    if (typeof msg.duration === 'number' && msg.duration > 0) {
      ytDuration = msg.duration;
    }
    if (typeof msg.currentTime === 'number') {
      ytLastKnownTime = msg.currentTime;
      ytLastTimeAt = now;
    }
    if (typeof msg.playerState === 'number') {
      ytPlayerState = msg.playerState;
    }

    if (justBecameReady) {
      syncLocalAudioSettings();
      if (!isVideoController()) {
        applyMediaPlaybackState(true);
      } else {
        // Suppress echo during initial iframe bootstrap so initialDelivery doesn't falsely flip paused
        suppressYtHostUntil = Math.max(suppressYtHostUntil, now + 800);
        if (Math.abs(playbackRate - 1) > 0.02) {
          postYouTubeCommand('setPlaybackRate', [playbackRate]);
        }
        if (paused) {
          postYouTubeCommand('pauseVideo');
        } else {
          postYouTubeCommand('playVideo');
        }
      }
    }

    // -----------------------------------------------------------------------
    // OWNER / LAUNCHER: mirror ANY interaction inside the YouTube player LIVE!
    // -----------------------------------------------------------------------
    if (isVideoController()) {
      let needsBroadcast = false;
      let forceTitleOnly = false;

      // Owner clicked a different video inside the YouTube embed -> switch everyone LIVE!
      if (msg.videoId && msg.videoId !== youtubeId && now > suppressYtHostUntil) {
        youtubeId = msg.videoId;
        sourceUrl = `https://www.youtube.com/watch?v=${msg.videoId}`;
        title = msg.title || `YouTube (${msg.videoId})`;
        loadedSourceKey = buildSourceKey();
        currentTime = typeof msg.currentTime === 'number' ? msg.currentTime : 0;
        ytDuration = typeof msg.duration === 'number' ? msg.duration : 0;
        paused = msg.playerState === 2;
        updatedAt = now;
        localAnchorMs = now;
        lastYtPaused = paused;
        needsBroadcast = true;
      } else if (
        msg.title &&
        (!title || title === `YouTube (${youtubeId})`) &&
        msg.title !== title
      ) {
        title = msg.title;
        els.wpTitle.textContent = title;
        forceTitleOnly = true;
      }

      if (now > suppressYtHostUntil) {
        // Owner changed playback rate inside YouTube settings gear
        if (
          typeof msg.playbackRate === 'number' &&
          Math.abs(msg.playbackRate - playbackRate) > 0.02
        ) {
          playbackRate = msg.playbackRate;
          lastYtRate = playbackRate;
          currentTime = ytLastKnownTime;
          updatedAt = now;
          localAnchorMs = now;
          needsBroadcast = true;
        }

        // Owner paused / played / finished inside YouTube player
        if (msg.playerState === 2 && !paused) {
          paused = true;
          lastYtPaused = true;
          currentTime = ytLastKnownTime;
          updatedAt = now;
          localAnchorMs = now;
          needsBroadcast = true;
        } else if (msg.playerState === 1 && paused) {
          paused = false;
          lastYtPaused = false;
          currentTime = ytLastKnownTime;
          updatedAt = now;
          localAnchorMs = now;
          needsBroadcast = true;
        } else if (msg.playerState === 0 && !paused) {
          paused = true;
          lastYtPaused = true;
          currentTime = ytDuration > 0 ? ytDuration : ytLastKnownTime;
          updatedAt = now;
          localAnchorMs = now;
          needsBroadcast = true;
        } else if (
          typeof msg.currentTime === 'number' &&
          ytPlayerState !== 3 &&
          !justBecameReady
        ) {
          // Owner dragged YouTube's built-in progress bar or pressed J/L/arrows!
          const expected = computeSyncedPlaybackTime(
            { paused, currentTime, playbackRate, updatedAt: localAnchorMs || updatedAt },
            now
          );
          if (Math.abs(msg.currentTime - expected) > 0.45) {
            currentTime = msg.currentTime;
            updatedAt = now;
            localAnchorMs = now;
            needsBroadcast = true;
          }
        }

        // Keep Owner's local volume slider synced if Owner dragged YouTube's own volume slider (local only!)
        if (typeof msg.volume === 'number' && Number.isFinite(msg.volume)) {
          const nextVol = Math.max(0, Math.min(1, msg.volume / 100));
          if (Math.abs(nextVol - localVolume) > 0.02) {
            localVolume = nextVol;
            saveStorage(WP_VOL_STORAGE_KEY, String(localVolume));
            const pct = Math.round(localVolume * 100);
            els.wpVolume.value = String(pct);
            els.wpVolume.style.setProperty('--range-pct', `${pct}%`);
          }
        }
        if (typeof msg.muted === 'boolean' && msg.muted !== localMuted && !state.profile.deafened) {
          localMuted = msg.muted;
          saveStorage(WP_MUTED_STORAGE_KEY, localMuted ? '1' : '0');
          els.btnWpMute.classList.toggle('is-off', localMuted || localVolume === 0);
        }
      }

      if (needsBroadcast || forceTitleOnly) {
        renderUi();
        void signAndBroadcastState();
      } else {
        updateTimelineUi();
      }
      return;
    }

    // -----------------------------------------------------------------------
    // VIEWER: strict anti-tamper & live drift self-correction (zero control!)
    // -----------------------------------------------------------------------
    if (msg.videoId && msg.videoId !== youtubeId) {
      // Viewer somehow navigated inside YouTube -> force back to host's video immediately
      loadedSourceKey = '';
      syncSourceElement();
      return;
    }

    const targetSec = computeSyncedPlaybackTime(
      { paused, currentTime, playbackRate, updatedAt: localAnchorMs || updatedAt },
      now
    );

    if (typeof msg.playbackRate === 'number' && Math.abs(msg.playbackRate - playbackRate) > 0.02) {
      postYouTubeCommand('setPlaybackRate', [playbackRate]);
      lastYtRate = playbackRate;
    }

    if (paused) {
      if (msg.playerState === 1 || msg.playerState === 3) {
        postYouTubeCommand('pauseVideo');
        lastYtPaused = true;
      }
      if (
        typeof msg.currentTime === 'number' &&
        shouldResyncYouTubeClock(msg.currentTime, targetSec, true) &&
        now - lastYtSeekEnforceAt > 350
      ) {
        lastYtSeekEnforceAt = now;
        postYouTubeCommand('seekTo', [targetSec, true]);
      }
    } else {
      if (msg.playerState === 2 || msg.playerState === 5 || (msg.playerState === -1 && !justBecameReady)) {
        // Browser autoplay blocked OR external pause -> recover LIVE immediately!
        if (!ytAutoplayMutedAttempted && !localMuted && (msg.playerState === -1 || msg.playerState === 5)) {
          ytAutoplayMutedAttempted = true;
          localMuted = true;
          syncLocalAudioSettings();
          setAutoplayUnmutePrompt(true);
        }
        postYouTubeCommand('playVideo');
        lastYtPaused = false;
      }
      if (
        typeof msg.currentTime === 'number' &&
        ytPlayerState !== 3 &&
        shouldResyncYouTubeClock(msg.currentTime, targetSec, false) &&
        now - lastYtSeekEnforceAt > 600
      ) {
        lastYtSeekEnforceAt = now;
        postYouTubeCommand('seekTo', [targetSec, true]);
      }
    }

    updateTimelineUi();
  }

  // ---------------------------------------------------------------------------
  // Ed25519 Signing & P2P Broadcast (Owner / Launcher Only)
  // ---------------------------------------------------------------------------

  async function signCurrentStateOnce(): Promise<RoomWatchPartyState | null> {
    const revision = roomRevision;
    const auth = getActiveRoomAuth();
    if (!auth || !state.joined) return null;

    const ownerMode =
      isLocalOwner() &&
      !hasActiveDelegatedGrant() &&
      !approvingRequestId &&
      (!active || !launchedByPeerId || launchedByPeerId === state.peerId);
    const memberGrantMode = !ownerMode && hasActiveLocalGrant() && activeGrant !== null;
    if (!ownerMode && !memberGrantMode) return null;

    const signerPeerId = ownerMode ? auth.ownerPeerId : state.peerId;
    const signerPublicKeyHex = ownerMode
      ? auth.ownerPublicKeyHex.toLowerCase()
      : (state.identity?.publicKeyHex ?? '').toLowerCase();
    if (!signerPeerId || !signerPublicKeyHex) return null;

    const grantForSign = memberGrantMode ? activeGrant : null;
    localSeq = ownerMode
      ? Math.max(localSeq, lastOwnerSeq) + 1
      : Math.max(localSeq, lastGrantStateSeq) + 1;
    const now = Date.now();
    updatedAt = ownerMode
      ? Math.max(now, lastOwnerOverrideAt + 1, (activeGrant?.issuedAt ?? 0) + 1)
      : now;
    if (ownerMode && !approvingRequestId) {
      lastOwnerOverrideAt = updatedAt;
    }
    localAnchorMs = now;
    const unsigned = {
      version: 1 as const,
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: signerPeerId,
      ownerPublicKeyHex: signerPublicKeyHex,
      active,
      sourceKind,
      title: title.slice(0, 150),
      url: sourceUrl,
      youtubeId,
      fileMeta: fileMeta ? { ...fileMeta } : null,
      paused,
      currentTime: Math.max(0, Math.round(currentTime * 1000) / 1000),
      playbackRate: Math.max(0.25, Math.min(2.5, Math.round(playbackRate * 100) / 100)),
      updatedAt,
      seq: localSeq,
    };
    const canonical = buildRoomWatchPartyCanonical(unsigned);
    const signatureHex = (await bridge.signRoomAuthPayload(canonical)).toLowerCase();
    const latestAuth = getActiveRoomAuth();
    if (
      revision !== roomRevision ||
      isDestroyed() ||
      !latestAuth ||
      latestAuth.roomSessionId !== auth.roomSessionId ||
      unsigned.seq < localSeq
    ) {
      return null;
    }
    if (ownerMode) {
      if (
        !latestAuth.isOwner ||
        latestAuth.ownerPeerId !== state.peerId ||
        hasActiveDelegatedGrant() ||
        Boolean(approvingRequestId)
      ) {
        return null;
      }
      lastOwnerSeq = Math.max(lastOwnerSeq, unsigned.seq);
    } else {
      if (!grantForSign || !hasActiveLocalGrant() || activeGrant?.grantId !== grantForSign.grantId) {
        return null;
      }
      lastGrantStateSeq = Math.max(lastGrantStateSeq, unsigned.seq);
    }
    const signed: RoomWatchPartyState = { ...unsigned, signatureHex };
    latestSignedState = signed;
    return signed;
  }

  /**
   * Serialized Ed25519 state signer: coalesces overlapping sign requests (e.g. heartbeat +
   * seek or 2 late-joiners connecting simultaneously) so no peer ever receives null/dropped sync!
   */
  async function signCurrentState(): Promise<RoomWatchPartyState | null> {
    const revision = roomRevision;
    if (activeSignPromise) {
      resignPending = true;
      await activeSignPromise.catch(() => null);
      if (isDestroyed() || revision !== roomRevision) return null;
      if (activeSignPromise) {
        return activeSignPromise;
      }
    }
    const run = (async (): Promise<RoomWatchPartyState | null> => {
      let result = await signCurrentStateOnce();
      while (resignPending && !isDestroyed() && revision === roomRevision) {
        resignPending = false;
        const fresh = await signCurrentStateOnce();
        if (fresh) result = fresh;
      }
      return result;
    })();
    activeSignPromise = run;
    try {
      return await run;
    } finally {
      if (activeSignPromise === run) {
        activeSignPromise = null;
      }
    }
  }

  function buildSyncPacket(signed: RoomWatchPartyState): Record<string, unknown> {
    const dur = getEffectiveDuration();
    // While ownerCaptureVideo is still loading metadata before startOwnerLiveCapture runs,
    // emit liveStream: null (unknown/pending) so viewers wait briefly for the live WebRTC stream
    // instead of immediately triggering a huge P2P file download fallback!
    const liveStreamHint =
      sourceKind !== 'local-file'
        ? false
        : localLiveStream
          ? true
          : ownerUsingCaptureVideo
            ? null
            : false;
    const attachedGrant =
      !isLocalOwner() && hasActiveLocalGrant() && activeGrant && signed.ownerPeerId === activeGrant.authorizedPeerId
        ? activeGrant
        : null;
    return {
      type: 'watch-party-sync',
      wp: signed,
      grant: attachedGrant,
      duration: dur > 0 ? Math.round(dur * 100) / 100 : 0,
      hostName: state.profile.name,
      liveStream: liveStreamHint,
    };
  }

  async function signAndBroadcastState(): Promise<RoomWatchPartyState | null> {
    const revision = roomRevision;
    const signed = await signCurrentState();
    if (!signed || isDestroyed() || revision !== roomRevision) return null;
    getRtc()?.broadcast(buildSyncPacket(signed));
    return signed;
  }

  function ensureOwnerHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (!isVideoController() || !active || sourceKind === 'none') return;
    heartbeatTick = 0;
    heartbeatTimer = setInterval(() => {
      if (isDestroyed() || !isVideoController() || !active) {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        return;
      }
      heartbeatTick += 1;
      if (isSeekingSlider) return;
      if (!paused) {
        currentTime = getLivePlaybackTime(Date.now());
        void signAndBroadcastState();
      } else if (heartbeatTick % WP_PAUSED_KEEPALIVE_TICKS === 0) {
        // Periodic paused keepalive so any peer recovering from packet loss snaps cleanly
        void signAndBroadcastState();
      }
    }, WP_HEARTBEAT_MS);
  }

  function ensureUiTickLoop(): void {
    if (uiTickTimer) {
      clearInterval(uiTickTimer);
      uiTickTimer = null;
    }
    if (!active || !panelOpen) return;
    uiTickTimer = setInterval(() => {
      if (isDestroyed() || !active || !panelOpen) {
        if (uiTickTimer) {
          clearInterval(uiTickTimer);
          uiTickTimer = null;
        }
        return;
      }
      // Broadcast PLL micro-rate discipline for non-host HTML5 viewers (< 35ms phase lock!)
      if (
        !isVideoController() &&
        !usingRemoteLiveStream &&
        (sourceKind === 'direct-url' || sourceKind === 'local-file') &&
        els.wpVideo.readyState >= 1
      ) {
        const targetSec = computeSyncedPlaybackTime({
          paused,
          currentTime,
          playbackRate,
          updatedAt: localAnchorMs || updatedAt,
        });
        if (shouldResyncPlaybackClock(els.wpVideo.currentTime, targetSec, paused)) {
          applyMediaPlaybackState(true);
        } else {
          const pllRate = computeWatchPartyPllRate(
            els.wpVideo.currentTime,
            targetSec,
            playbackRate,
            paused
          );
          if (Math.abs(els.wpVideo.playbackRate - pllRate) > 0.005) {
            beginSuppressMediaEvents(80);
            els.wpVideo.playbackRate = pllRate;
          }
        }
      }
      updateTimelineUi();
    }, WP_UI_TICK_MS);
  }

  function updateTimelineUi(): void {
    const controller = isVideoController();
    const livePos = getLivePlaybackTime();
    const dur = getEffectiveDuration();

    const curText = formatPlaybackTime(livePos);
    if (curText !== lastTimelineCurText) {
      lastTimelineCurText = curText;
      els.wpTimeCur.textContent = curText;
    }
    const durText = dur > 0 ? formatPlaybackTime(dur) : '--:--';
    if (durText !== lastTimelineDurText) {
      lastTimelineDurText = durText;
      els.wpTimeDur.textContent = durText;
    }

    if (!isSeekingSlider) {
      if (dur > 0) {
        const pct = Math.max(0, Math.min(1000, Math.round((livePos / dur) * 1000)));
        if (lastTimelineSeekMax !== '1000') {
          lastTimelineSeekMax = '1000';
          els.wpSeek.max = '1000';
        }
        if (pct !== lastTimelineSeekPct) {
          lastTimelineSeekPct = pct;
          els.wpSeek.value = String(pct);
          els.wpSeek.style.setProperty('--range-pct', `${(pct / 10).toFixed(1)}%`);
        }
        const nextDisabled = !controller;
        if (lastTimelineSeekDisabled !== nextDisabled) {
          lastTimelineSeekDisabled = nextDisabled;
          els.wpSeek.disabled = nextDisabled;
        }
      } else {
        if (lastTimelineSeekPct !== 0) {
          lastTimelineSeekPct = 0;
          els.wpSeek.value = '0';
          els.wpSeek.style.setProperty('--range-pct', '0%');
        }
        if (lastTimelineSeekDisabled !== true) {
          lastTimelineSeekDisabled = true;
          els.wpSeek.disabled = true;
        }
      }
      const nextTabIndex = controller ? 0 : -1;
      if (lastTimelineSeekTabIndex !== nextTabIndex) {
        lastTimelineSeekTabIndex = nextTabIndex;
        els.wpSeek.tabIndex = nextTabIndex;
      }
    }

    if (lastTimelinePaused !== paused) {
      lastTimelinePaused = paused;
      els.btnWpPlayPause.innerHTML = paused ? WP_PLAY_ICON_SVG : WP_PAUSE_ICON_SVG;
      els.btnWpPlayPause.title = paused ? 'Reproduzir' : 'Pausar';
      els.btnWpPlayPause.setAttribute('aria-label', paused ? 'Reproduzir' : 'Pausar');
    }
    const rateStr = String(playbackRate);
    if (lastTimelineRate !== rateStr) {
      lastTimelineRate = rateStr;
      els.wpRateSelect.value = rateStr;
    }

    // Live indicator pill in topbar — dirty-checked so CSS pulse animation NEVER restarts at 10Hz!
    const showLive = active && sourceKind !== 'none';
    const nextPillState: 'hidden' | 'paused' | 'buffering' | 'live' = !showLive
      ? 'hidden'
      : paused
        ? 'paused'
        : isBuffering
          ? 'buffering'
          : 'live';
    if (nextPillState !== lastTimelinePillState) {
      lastTimelinePillState = nextPillState;
      els.wpLivePill.classList.toggle('hidden', !showLive);
      els.wpLivePill.classList.toggle('is-paused', paused);
      els.wpLivePill.innerHTML = paused
        ? '<span class="wp-live-dot" aria-hidden="true"></span>Pausado'
        : isBuffering
          ? '<span class="wp-live-dot" aria-hidden="true"></span>Carregando'
          : '<span class="wp-live-dot" aria-hidden="true"></span>Ao vivo';
    }
  }

  // ---------------------------------------------------------------------------
  // Media Mounting & Synchronization
  // ---------------------------------------------------------------------------

  function hideProgressOverlay(): void {
    els.wpTransferOverlay.classList.add('hidden');
  }

  function showProgressOverlay(
    label: string,
    pct: number,
    detail: string,
    showLocalMatchBtn = true
  ): void {
    els.wpTransferOverlay.classList.remove('hidden');
    els.wpTransferTitle.textContent = label;
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    els.wpTransferFill.style.width = `${clamped}%`;
    els.wpTransferDetail.textContent = detail;
    els.btnWpMatchLocalFile.classList.toggle(
      'hidden',
      !showLocalMatchBtn || isVideoController() || sourceKind !== 'local-file'
    );
  }

  function playWithAutoplayFallback(videoEl: HTMLVideoElement): void {
    const revision = roomRevision;
    const source = buildSourceKey();
    const playPromise = videoEl.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((error: unknown) => {
        if (isDestroyed() || revision !== roomRevision || !active || buildSourceKey() !== source) return;
        if (error instanceof Error && error.name !== 'NotAllowedError') return;
        if (!videoEl.muted) {
          localMuted = true;
          videoEl.muted = true;
          syncLocalAudioSettings();
          setAutoplayUnmutePrompt(true);
          videoEl.play().catch(() => {});
          toast(
            'Vídeo iniciado ao vivo sem som pelo navegador — clique em "Ativar o som" para ouvir.',
            'info',
            3600
          );
        }
      });
    }
  }

  function applyMediaPlaybackState(forceSeek = false): void {
    const targetSec = computeSyncedPlaybackTime({
      paused,
      currentTime,
      playbackRate,
      updatedAt: localAnchorMs || updatedAt,
    });

    if (sourceKind === 'local-file' || sourceKind === 'direct-url') {
      // Viewer watching live WebRTC MediaStream: always keep live stream playing (host drives pause/seek/rate!)
      if (usingRemoteLiveStream && !isVideoController()) {
        beginSuppressMediaEvents(80);
        syncLocalAudioSettings();
        if (els.wpVideo.paused && els.wpVideo.srcObject) {
          playWithAutoplayFallback(els.wpVideo);
        }
        return;
      }

      const vid = getActiveVideoEl();
      beginSuppressMediaEvents(80);
      if (
        vid.readyState >= 1 &&
        (forceSeek || shouldResyncPlaybackClock(vid.currentTime, targetSec, paused))
      ) {
        const clamped =
          Number.isFinite(vid.duration) && vid.duration > 0
            ? Math.min(vid.duration, Math.max(0, targetSec))
            : Math.max(0, targetSec);
        vid.currentTime = clamped;
        if (Math.abs(vid.playbackRate - playbackRate) > 0.01) {
          vid.playbackRate = playbackRate;
        }
      } else {
        const desiredRate =
          !isVideoController() && vid.readyState >= 1
            ? computeWatchPartyPllRate(vid.currentTime, targetSec, playbackRate, paused)
            : playbackRate;
        if (Math.abs(vid.playbackRate - desiredRate) > 0.005) {
          vid.playbackRate = desiredRate;
        }
      }
      syncLocalAudioSettings();
      if (paused) {
        if (!vid.paused) vid.pause();
      } else if (vid.paused && (vid.src || vid.srcObject)) {
        playWithAutoplayFallback(vid);
      }
      return;
    }

    if (sourceKind === 'youtube' && youtubeId) {
      if (!ytReady) return;
      if (forceSeek || lastYtRate !== playbackRate) {
        postYouTubeCommand('setPlaybackRate', [playbackRate]);
        lastYtRate = playbackRate;
      }
      if (forceSeek) {
        lastYtSeekEnforceAt = Date.now();
        postYouTubeCommand('seekTo', [targetSec, true]);
      }
      if (forceSeek || lastYtPaused !== paused) {
        postYouTubeCommand(paused ? 'pauseVideo' : 'playVideo');
        lastYtPaused = paused;
      }
      syncLocalAudioSettings();
    }
  }

  function rebindViewerLiveVideoSurface(hostId: string): void {
    const latest =
      remoteLiveStreams.get(hostId) ?? getRtc()?.getRemoteWatchPartyStream?.(hostId) ?? null;
    if (!latest || !streamHasLiveVideo(latest)) return;
    beginSuppressMediaEvents(80);
    els.wpVideo.srcObject = null;
    els.wpVideo.srcObject = latest;
    playWithAutoplayFallback(els.wpVideo);
  }

  function runViewerLiveVideoHealthCheck(hostId: string): void {
    if (
      isDestroyed() ||
      isVideoController() ||
      !active ||
      sourceKind !== 'local-file' ||
      !usingRemoteLiveStream
    ) {
      stopViewerHealthMonitor();
      return;
    }
    if (paused || (typeof document !== 'undefined' && document.hidden)) {
      viewerStallStrikes = 0;
      return;
    }
    const stream = els.wpVideo.srcObject as MediaStream | null;
    const videoTracks = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
    const liveVideoTrack = videoTracks.find((t) => t.readyState !== 'ended') ?? null;
    const trackMutedOrDead = !liveVideoTrack || Boolean(liveVideoTrack.muted);
    const surfaceLost = els.wpVideo.videoWidth === 0 || els.wpVideo.readyState < 2;
    const unexpectedlyPaused = Boolean(els.wpVideo.paused && els.wpVideo.srcObject);

    let framesFrozen = false;
    const quality =
      typeof els.wpVideo.getVideoPlaybackQuality === 'function'
        ? els.wpVideo.getVideoPlaybackQuality()
        : null;
    if (quality && typeof quality.totalVideoFrames === 'number' && Number.isFinite(quality.totalVideoFrames)) {
      if (viewerLastDecodedFrames >= 0 && quality.totalVideoFrames <= viewerLastDecodedFrames && !isBuffering) {
        framesFrozen = true;
      }
      viewerLastDecodedFrames = quality.totalVideoFrames;
    }

    if (!trackMutedOrDead && !surfaceLost && !unexpectedlyPaused && !framesFrozen) {
      viewerStallStrikes = 0;
      return;
    }

    viewerStallStrikes += 1;
    const rtc = getRtc();
    if (!hostId || !rtc) return;

    // 1st strike (~2s): request fresh host frame burst + wake <video>
    if (viewerStallStrikes === 1) {
      rtc.requestRemoteWatchPartyStream?.(hostId);
      if (els.wpVideo.paused && els.wpVideo.srcObject) {
        playWithAutoplayFallback(els.wpVideo);
      }
      return;
    }

    // 2nd strike (~4s): rebind srcObject to reset any wedged WebView2 D3D11 decoder surface + request burst
    if (viewerStallStrikes === 2) {
      rtc.requestRemoteWatchPartyStream?.(hostId);
      rebindViewerLiveVideoSurface(hostId);
      return;
    }

    // 3rd+ strike (~6s+): force clean WebRTC renegotiation + fresh IDR keyframe with cooldown
    const now = Date.now();
    if (now - viewerLastRenegotiateAt >= WP_VIEWER_RENEGOTIATE_COOLDOWN_MS) {
      viewerLastRenegotiateAt = now;
      rtc.requestRemoteWatchPartyStream?.(hostId, { forceRenegotiate: true });
      rebindViewerLiveVideoSurface(hostId);
    }
  }

  function ensureViewerHealthMonitor(hostId: string): void {
    stopViewerHealthMonitor();
    if (!hostId || isVideoController() || !active || sourceKind !== 'local-file' || !usingRemoteLiveStream) {
      return;
    }
    const q =
      typeof els.wpVideo.getVideoPlaybackQuality === 'function'
        ? els.wpVideo.getVideoPlaybackQuality()
        : null;
    viewerLastDecodedFrames = q && typeof q.totalVideoFrames === 'number' ? q.totalVideoFrames : -1;
    viewerStallStrikes = 0;
    viewerHealthTimer = setInterval(() => {
      runViewerLiveVideoHealthCheck(hostId);
    }, WP_HEALTH_CHECK_MS);
  }

  function startRemoteVideoWatchdog(hostId: string, expectedFileId: string | null): void {
    clearRemoteVideoWatchdog();
    if (!hostId || isVideoController()) return;

    const scheduleWatch = (delayMs: number, fn: () => void): void => {
      const id = setTimeout(() => {
        remoteVideoWatchdogTimers = remoteVideoWatchdogTimers.filter((t) => t !== id);
        if (!isDestroyed()) fn();
      }, delayMs);
      remoteVideoWatchdogTimers.push(id);
    };

    const isStillBlackLiveVideo = (): boolean =>
      Boolean(
        active &&
          !isVideoController() &&
          sourceKind === 'local-file' &&
          usingRemoteLiveStream &&
          (!expectedFileId || fileMeta?.id === expectedFileId) &&
          els.wpVideo.videoWidth === 0
      );

    // 1st escalation: request fresh keyframe burst + media-meta + reclassification from host
    scheduleWatch(WP_BLACK_FRAME_HEAL_FIRST_MS, () => {
      if (!isStillBlackLiveVideo()) return;
      getRtc()?.requestRemoteWatchPartyStream?.(hostId);
    });

    // 2nd escalation: request again AND re-kick Chromium <video> decoder by rebinding srcObject
    scheduleWatch(WP_BLACK_FRAME_HEAL_SECOND_MS, () => {
      if (!isStillBlackLiveVideo()) return;
      getRtc()?.requestRemoteWatchPartyStream?.(hostId);
      const latest =
        remoteLiveStreams.get(hostId) ?? getRtc()?.getRemoteWatchPartyStream?.(hostId) ?? null;
      if (latest && streamHasLiveVideo(latest)) {
        beginSuppressMediaEvents(80);
        els.wpVideo.srcObject = null;
        els.wpVideo.srcObject = latest;
        playWithAutoplayFallback(els.wpVideo);
      }
    });

    // Final safety net: if WebRTC video still decoded 0 frames, switch seamlessly to lossless P2P file transfer
    scheduleWatch(WP_BLACK_FRAME_FALLBACK_MS, () => {
      if (!isStillBlackLiveVideo()) return;
      if (fileMeta && (!expectedFileId || fileMeta.id === expectedFileId)) {
        usingRemoteLiveStream = false;
        clearRemoteStreamBindings();
        els.wpVideo.srcObject = null;
        startFileTransferFallback(fileMeta);
      }
    });
  }

  function mountRemoteLiveVideoStream(stream: MediaStream): void {
    const hasVideo = streamHasLiveVideo(stream);
    const sig = getStreamTrackSignature(stream);
    const hostId = launchedByPeerId || fileMeta?.ownerPeerId || '';

    ownerUsingCaptureVideo = false;
    syncBgCaptureKeepAlive();
    loadedFileId = fileMeta?.id ?? null;
    loadedSourceKey = buildSourceKey();
    revokeActiveObjectUrl();

    els.wpIframe.classList.add('hidden');
    if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
      els.wpIframe.src = 'about:blank';
    }
    els.wpEmpty.classList.add('hidden');
    els.wpVideo.onloadedmetadata = null;
    els.wpVideo.oncanplay = null;
    els.wpVideo.classList.remove('hidden');
    els.wpVideo.removeAttribute('src');

    if (hasVideo) {
      clearLiveFallbackTimers();
      usingRemoteLiveStream = true;
      if (fileMeta?.id) {
        // Cancel any fallback P2P file download because live video + audio stream is here!
        getFileTransfer().cancelTransfer(fileMeta.id);
      }
      if (els.wpVideo.videoWidth > 0) {
        clearRemoteVideoWatchdog();
        hideProgressOverlay();
      } else {
        hideProgressOverlay();
      }
    } else {
      // Audio-only stream arrived before video track: NEVER treat as complete live video or cancel fallback!
      usingRemoteLiveStream = false;
      if (fileMeta) {
        showProgressOverlay(
          `Conectando vídeo ao vivo: ${fileMeta.name}`,
          100,
          `Sincronizando imagem ao vivo de ${getLauncherName()}...`
        );
      }
      if (hostId) {
        getRtc()?.requestRemoteWatchPartyStream?.(hostId);
      }
    }

    const needsRebind = els.wpVideo.srcObject !== stream || mountedRemoteStreamSig !== sig;
    if (needsRebind) {
      clearRemoteStreamBindings();
      mountedRemoteStreamSig = sig;
      beginSuppressMediaEvents(80);
      els.wpVideo.srcObject = stream;

      const unbindFns: Array<() => void> = [];
      const onStreamTrackAdded = (): void => {
        if (isDestroyed() || isVideoController() || !active || sourceKind !== 'local-file') return;
        mountRemoteLiveVideoStream(stream);
      };
      if (typeof stream.addEventListener === 'function') {
        stream.addEventListener('addtrack', onStreamTrackAdded);
        unbindFns.push(() => stream.removeEventListener('addtrack', onStreamTrackAdded));
      }

      const onVideoFrameDecoded = (): void => {
        if (isDestroyed() || els.wpVideo.srcObject !== stream) return;
        if (els.wpVideo.videoWidth > 0) {
          clearRemoteVideoWatchdog();
          hideProgressOverlay();
        }
        if (els.wpVideo.paused && streamHasLiveVideo(stream)) {
          beginSuppressMediaEvents(80);
          playWithAutoplayFallback(els.wpVideo);
        }
      };
      els.wpVideo.addEventListener('loadeddata', onVideoFrameDecoded);
      els.wpVideo.addEventListener('resize', onVideoFrameDecoded);
      unbindFns.push(() => {
        els.wpVideo.removeEventListener('loadeddata', onVideoFrameDecoded);
        els.wpVideo.removeEventListener('resize', onVideoFrameDecoded);
      });

      for (const vTrack of stream.getVideoTracks()) {
        if (typeof vTrack.addEventListener === 'function') {
          const onUnmute = (): void => {
            if (isDestroyed() || els.wpVideo.srcObject !== stream) return;
            if (viewerMuteRecoverTimer) {
              clearTimeout(viewerMuteRecoverTimer);
              viewerMuteRecoverTimer = null;
            }
            viewerStallStrikes = 0;
            beginSuppressMediaEvents(80);
            playWithAutoplayFallback(els.wpVideo);
          };
          const onMute = (): void => {
            if (isDestroyed() || isVideoController() || !active || paused || els.wpVideo.srcObject !== stream) {
              return;
            }
            if (viewerMuteRecoverTimer) clearTimeout(viewerMuteRecoverTimer);
            viewerMuteRecoverTimer = setTimeout(() => {
              viewerMuteRecoverTimer = null;
              if (
                isDestroyed() ||
                isVideoController() ||
                !active ||
                paused ||
                !usingRemoteLiveStream ||
                els.wpVideo.srcObject !== stream
              ) {
                return;
              }
              if (vTrack.muted && hostId) {
                getRtc()?.requestRemoteWatchPartyStream?.(hostId);
                rebindViewerLiveVideoSurface(hostId);
              }
            }, WP_VIEWER_MUTE_RECOVER_MS);
          };
          vTrack.addEventListener('unmute', onUnmute);
          vTrack.addEventListener('mute', onMute);
          unbindFns.push(() => {
            vTrack.removeEventListener('unmute', onUnmute);
            vTrack.removeEventListener('mute', onMute);
          });
        }
      }

      remoteStreamCleanup = () => {
        for (const fn of unbindFns) {
          try {
            fn();
          } catch {
            // ignore
          }
        }
      };
    }

    if (state.audioSettings.outputDeviceId) {
      void applySinkIdToElement(els.wpVideo, state.audioSettings.outputDeviceId);
    }
    syncLocalAudioSettings();
    beginSuppressMediaEvents(80);
    playWithAutoplayFallback(els.wpVideo);

    if (hasVideo && hostId) {
      ensureViewerHealthMonitor(hostId);
    }
    if (hasVideo && els.wpVideo.videoWidth === 0 && hostId) {
      startRemoteVideoWatchdog(hostId, fileMeta?.id ?? null);
    } else if (hasVideo && els.wpVideo.videoWidth > 0) {
      clearRemoteVideoWatchdog();
    }
    renderUi();
  }

  function mountVideoBlob(fileId: string, blob: Blob, forOwnerLiveCapture: boolean): void {
    clearLiveFallbackTimers();
    clearRemoteVideoWatchdog();
    clearRemoteStreamBindings();
    revokeActiveObjectUrl();
    const objUrl = URL.createObjectURL(blob);
    activeObjectUrl = objUrl;
    loadedFileId = fileId;
    loadedSourceKey = `file:${fileId}`;
    usingRemoteLiveStream = false;

    els.wpIframe.classList.add('hidden');
    if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
      els.wpIframe.src = 'about:blank';
    }
    els.wpEmpty.classList.add('hidden');
    hideProgressOverlay();

    const captureVid = forOwnerLiveCapture ? ensureOwnerCaptureVideo() : null;
    if (forOwnerLiveCapture && captureVid) {
      ownerUsingCaptureVideo = true;
      syncBgCaptureKeepAlive();
      els.wpVideo.pause();
      els.wpVideo.srcObject = null;
      els.wpVideo.removeAttribute('src');
      els.wpVideo.classList.add('hidden');

      captureVid.classList.remove('hidden');
      captureVid.src = objUrl;
      syncLocalAudioSettings();
      let liveCaptureStarted = false;
      const ensureCaptureUpgraded = (): void => {
        if (loadedFileId !== fileId || isDestroyed()) return;
        const canUpgradeToCanvas =
          !ownerUsingCanvasCapture &&
          captureVid.videoWidth > 0 &&
          captureVid.videoHeight > 0 &&
          captureVid.readyState >= 2;
        if (!liveCaptureStarted || canUpgradeToCanvas) {
          const ok = startOwnerLiveCapture(captureVid);
          if (ok) {
            liveCaptureStarted = true;
            void signAndBroadcastState();
          }
        }
      };
      const startCaptureAndPlay = (): void => {
        if (loadedFileId !== fileId || isDestroyed()) return;
        applyMediaPlaybackState(true);
        ensureCaptureUpgraded();
        updateTimelineUi();
      };
      captureVid.onloadedmetadata = startCaptureAndPlay;
      captureVid.onloadeddata = ensureCaptureUpgraded;
      captureVid.oncanplay = ensureCaptureUpgraded;
      captureVid.onplaying = ensureCaptureUpgraded;
      return;
    }

    ownerUsingCaptureVideo = false;
    syncBgCaptureKeepAlive();
    if (ownerCaptureVideo) {
      ownerCaptureVideo.classList.add('hidden');
    }
    els.wpVideo.srcObject = null;
    els.wpVideo.classList.remove('hidden');
    els.wpVideo.src = objUrl;
    if (state.audioSettings.outputDeviceId) {
      void applySinkIdToElement(els.wpVideo, state.audioSettings.outputDeviceId);
    }
    syncLocalAudioSettings();
    let syncedOnCanPlay = false;
    els.wpVideo.onloadedmetadata = () => {
      if (loadedFileId !== fileId || isDestroyed()) return;
      applyMediaPlaybackState(true);
      updateTimelineUi();
    };
    els.wpVideo.oncanplay = () => {
      if (syncedOnCanPlay || loadedFileId !== fileId || isDestroyed()) return;
      syncedOnCanPlay = true;
      applyMediaPlaybackState(true);
      updateTimelineUi();
    };
  }

  function startFileTransferFallback(meta: WatchPartyFileRef): void {
    if (isDestroyed() || !active || sourceKind !== 'local-file' || fileMeta?.id !== meta.id) return;
    if (usingRemoteLiveStream || (loadedFileId === meta.id && activeObjectUrl)) return;

    const transferState = getFileTransfer().getTransferState(meta.id);
    if (
      transferState &&
      (transferState.status === 'downloading' || transferState.status === 'connecting')
    ) {
      return;
    }

    els.wpVideo.pause();
    els.wpVideo.srcObject = null;
    els.wpVideo.removeAttribute('src');
    els.wpVideo.classList.add('hidden');
    if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
      els.wpIframe.src = 'about:blank';
    }
    els.wpIframe.classList.add('hidden');
    showProgressOverlay(
      `Carregando ${meta.name}`,
      0,
      formatFileSize(meta.size)
    );
    const metaForTransfer: TransferFileMeta = {
      id: meta.id,
      name: meta.name,
      size: meta.size,
      mime: meta.mime,
      ownerPeerId: meta.ownerPeerId,
    };
    void getFileTransfer().startDownload(metaForTransfer, { mode: 'preview', silent: true });
  }

  function clearDirectStallTimer(): void {
    if (directStallTimer) {
      clearTimeout(directStallTimer);
      directStallTimer = null;
    }
  }

  function syncSourceElement(): void {
    clearDirectStallTimer();
    const nextKey = buildSourceKey();
    if (!active || sourceKind === 'none') {
      loadedSourceKey = '';
      loadedFileId = null;
      usingRemoteLiveStream = false;
      clearYouTubeHandshake();
      clearLiveFallbackTimers();
      clearRemoteVideoWatchdog();
      clearRemoteStreamBindings();
      stopOwnerLiveCapture();
      revokeActiveObjectUrl();
      setAutoplayUnmutePrompt(false);
      els.wpVideo.onloadedmetadata = null;
      els.wpVideo.oncanplay = null;
      els.wpVideo.pause();
      els.wpVideo.srcObject = null;
      els.wpVideo.removeAttribute('src');
      els.wpVideo.load();
      els.wpVideo.classList.add('hidden');
      if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
        els.wpIframe.src = 'about:blank';
      }
      els.wpIframe.classList.add('hidden');
      hideProgressOverlay();
      els.wpEmpty.classList.remove('hidden');
      return;
    }

    els.wpEmpty.classList.add('hidden');

    if (sourceKind === 'youtube' && youtubeId) {
      stopOwnerLiveCapture();
      clearLiveFallbackTimers();
      clearRemoteVideoWatchdog();
      clearRemoteStreamBindings();
      usingRemoteLiveStream = false;
      if (loadedSourceKey !== nextKey) {
        loadedSourceKey = nextKey;
        loadedFileId = null;
        revokeActiveObjectUrl();
        setAutoplayUnmutePrompt(false);
        els.wpVideo.pause();
        els.wpVideo.srcObject = null;
        els.wpVideo.removeAttribute('src');
        els.wpVideo.classList.add('hidden');
        hideProgressOverlay();
        loadYouTubeEmbedForStep(0, false);
      } else {
        applyMediaPlaybackState(false);
      }
      return;
    }

    if (sourceKind === 'direct-url' && sourceUrl) {
      stopOwnerLiveCapture();
      clearYouTubeHandshake();
      clearLiveFallbackTimers();
      clearRemoteVideoWatchdog();
      clearRemoteStreamBindings();
      usingRemoteLiveStream = false;
      if (loadedSourceKey !== nextKey) {
        loadedSourceKey = nextKey;
        loadedFileId = null;
        revokeActiveObjectUrl();
        setAutoplayUnmutePrompt(false);
        els.wpIframe.classList.add('hidden');
        if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
          els.wpIframe.src = 'about:blank';
        }
        hideProgressOverlay();
        els.wpVideo.srcObject = null;
        els.wpVideo.classList.remove('hidden');
        els.wpVideo.src = sourceUrl;
        if (state.audioSettings.outputDeviceId) {
          void applySinkIdToElement(els.wpVideo, state.audioSettings.outputDeviceId);
        }
        let syncedOnCanPlay = false;
        els.wpVideo.onloadedmetadata = () => {
          if (loadedSourceKey !== nextKey || isDestroyed()) return;
          applyMediaPlaybackState(true);
          updateTimelineUi();
        };
        els.wpVideo.oncanplay = () => {
          if (syncedOnCanPlay || loadedSourceKey !== nextKey || isDestroyed()) return;
          syncedOnCanPlay = true;
          applyMediaPlaybackState(true);
          updateTimelineUi();
        };
      } else {
        applyMediaPlaybackState(false);
      }
      return;
    }

    if (sourceKind === 'local-file' && fileMeta) {
      clearYouTubeHandshake();
      const targetId = fileMeta.id;

      // 1. Owner already playing local file via captureVideo or blob
      if (isVideoController() && loadedFileId === targetId && activeObjectUrl) {
        applyMediaPlaybackState(false);
        return;
      }

      // 2. Viewer: prefer LIVE WebRTC MediaStream from the launcher (instant playback, zero download wait!)
      if (!isVideoController()) {
        const hostId = launchedByPeerId || fileMeta.ownerPeerId;
        const liveStream =
          remoteLiveStreams.get(hostId) ?? getRtc()?.getRemoteWatchPartyStream?.(hostId) ?? null;
        const liveHasVideo = streamHasLiveVideo(liveStream);
        if (liveStream && liveHasVideo) {
          remoteLiveStreams.set(hostId, liveStream);
          const sig = getStreamTrackSignature(liveStream);
          if (!usingRemoteLiveStream || els.wpVideo.srcObject !== liveStream || mountedRemoteStreamSig !== sig) {
            mountRemoteLiveVideoStream(liveStream);
          } else {
            applyMediaPlaybackState(false);
          }
          return;
        }
        let mountedAudioOnly = false;
        if (liveStream && liveStream.getTracks().some((t) => t.readyState !== 'ended')) {
          // Audio-only stream arrived ahead of video track: mount audio while actively requesting/waiting for video!
          remoteLiveStreams.set(hostId, liveStream);
          mountRemoteLiveVideoStream(liveStream);
          mountedAudioOnly = true;
        }

        // If viewer already loaded a matched local copy from disk or completed fallback download
        if (loadedFileId === targetId && activeObjectUrl) {
          applyMediaPlaybackState(false);
          return;
        }
        const existingBlob =
          cachedFileBlobs.get(targetId) ?? getFileTransfer().getLocalFile(targetId);
        if (existingBlob) {
          putCachedFileBlob(targetId, existingBlob);
          mountVideoBlob(targetId, existingBlob, false);
          return;
        }

        // If launcher explicitly supports live WebRTC streaming (or unknown yet), wait briefly for live tracks!
        if (remoteHasLiveStream !== false) {
          if (!liveStreamFallbackTimer) {
            // VID-03: Preserve already-mounted audio-only live stream while waiting for video track;
            // only silence/wipe previous YouTube or direct MP4 audio when no live stream is bound yet.
            revokeActiveObjectUrl();
            if (!mountedAudioOnly) {
              els.wpVideo.onloadedmetadata = null;
              els.wpVideo.oncanplay = null;
              els.wpVideo.pause();
              els.wpVideo.srcObject = null;
              els.wpVideo.removeAttribute('src');
              els.wpVideo.classList.add('hidden');
            }
            if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
              els.wpIframe.src = 'about:blank';
            }
            els.wpIframe.classList.add('hidden');
            showProgressOverlay(
              `Conectando vídeo ao vivo: ${fileMeta.name}`,
              100,
              `Recebendo transmissão ao vivo de ${getLauncherName()}...`
            );
            const expectedMeta = { ...fileMeta };
            liveStreamNudgeTimer = setTimeout(() => {
              liveStreamNudgeTimer = null;
              if (
                !isDestroyed() &&
                active &&
                sourceKind === 'local-file' &&
                fileMeta?.id === expectedMeta.id &&
                !usingRemoteLiveStream
              ) {
                getRtc()?.requestRemoteWatchPartyStream?.(hostId);
              }
            }, WP_LIVE_STREAM_NUDGE_MS);
            liveStreamFallbackTimer = setTimeout(() => {
              liveStreamFallbackTimer = null;
              if (
                !isDestroyed() &&
                active &&
                sourceKind === 'local-file' &&
                fileMeta?.id === expectedMeta.id &&
                !usingRemoteLiveStream
              ) {
                startFileTransferFallback(expectedMeta);
              }
            }, WP_LIVE_STREAM_FALLBACK_MS);
          }
          return;
        }

        // Host does not support captureStream -> fallback directly to lossless P2P file transfer
        startFileTransferFallback(fileMeta);
        return;
      }

      // Owner fallback if local blob is cached
      const existingBlob =
        cachedFileBlobs.get(targetId) ?? getFileTransfer().getLocalFile(targetId);
      if (existingBlob) {
        putCachedFileBlob(targetId, existingBlob);
        mountVideoBlob(targetId, existingBlob, true);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Owner / Launcher Actions (Strictly Restricted to Who Launched the Video!)
  // ---------------------------------------------------------------------------

  function cancelOutgoingRequest(notifyOwner = true): void {
    const req = pendingOutgoingRequest;
    pendingOutgoingRequest = null;
    if (notifyOwner && req) {
      const auth = getActiveRoomAuth();
      const rtc = getRtc();
      if (auth && !auth.isOwner && auth.ownerPeerId && rtc) {
        rtc.sendToPeerById(auth.ownerPeerId, {
          type: 'watch-party-req-cancel',
          requestId: req.requestId,
        });
      }
    }
    renderRequestBar();
  }

  function submitWatchPartyRequest(req: Omit<PendingOutgoingWpRequest, 'requestId' | 'createdAt'>): boolean {
    const auth = getActiveRoomAuth();
    const localPub = state.identity?.publicKeyHex?.toLowerCase();
    if (!state.joined || !auth || isLocalOwner() || !localPub) {
      toast('Entre na sala para solicitar um vídeo no Assistir.', 'warn');
      return false;
    }
    const rtc = getRtc();
    const ownerPeerId = auth.ownerPeerId;
    if (!rtc || !ownerPeerId || rtc.peers.get(ownerPeerId)?.dc?.readyState !== 'open') {
      toast('Aguardando conexão com o dono da sala para pedir autorização.', 'warn', 3200);
      return false;
    }
    const requestId = makeWpRandomId('wpreq');
    pendingOutgoingRequest = {
      ...req,
      requestId,
      createdAt: Date.now(),
    };
    rtc.sendToPeerById(ownerPeerId, {
      type: 'watch-party-req',
      requestId,
      requesterPublicKeyHex: localPub,
      requesterName: state.profile.name.slice(0, 32) || 'Participante',
      sourceKind: req.sourceKind,
      title: req.title.slice(0, 150),
      url: req.url,
      youtubeId: req.youtubeId,
      startSeconds: req.startSeconds,
      fileMeta: req.fileMeta,
      ts: Date.now(),
    });
    setPanelOpen(true);
    renderRequestBar();
    toast('Pedido enviado ao dono da sala. O vídeo inicia assim que ele autorizar.', 'info', 3400);
    return true;
  }

  async function approveIncomingRequest(requesterPeerId: string): Promise<void> {
    const revision = roomRevision;
    const auth = getActiveRoomAuth();
    if (!isLocalOwner() || !auth) return;
    const req = incomingRequests.get(requesterPeerId);
    if (!req || approvingRequestId === req.requestId) return;
    approvingRequestId = req.requestId;
    incomingRequests.delete(requesterPeerId);
    renderApprovalBanner();

    // Stop any Owner heartbeat BEFORE signing the grant so no in-flight Owner tick bumps lastOwnerOverrideAt past issuedAt
    resignPending = false;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    try {
      const nextSeq = Math.max(ownerGrantSeq, highestGrantSeq) + 1;
      const issuedAt = Math.max(Date.now(), lastOwnerOverrideAt + 1);
      const expiresAt = issuedAt + WP_GRANT_TTL_MS;
      const unsignedGrant = {
        version: 1 as const,
        grantId: makeWpRandomId('wpgrant'),
        roomId: auth.communityId,
        roomSessionId: auth.roomSessionId,
        ownerPeerId: auth.ownerPeerId,
        ownerPublicKeyHex: auth.ownerPublicKeyHex.toLowerCase(),
        authorizedPeerId: req.requesterPeerId,
        authorizedPublicKeyHex: req.requesterPublicKeyHex.toLowerCase(),
        sourceKind: req.sourceKind,
        title: req.title.slice(0, 150),
        url: req.url,
        youtubeId: req.youtubeId,
        fileId: req.fileMeta?.id ?? null,
        seq: nextSeq,
        issuedAt,
        expiresAt,
      };
      let grantToSign = unsignedGrant;
      let canonical = buildRoomWatchPartyGrantCanonical(grantToSign);
      let signatureHex = (await bridge.signRoomAuthPayload(canonical)).toLowerCase();
      if (isDestroyed() || revision !== roomRevision || !isLocalOwner() || approvingRequestId !== req.requestId) return;

      // An in-flight owner heartbeat can finish signing while the grant is being
      // signed and bump lastOwnerOverrideAt past issuedAt. Re-issue in that case
      // so the delegated grant still locks the owner out of playback control.
      if (lastOwnerOverrideAt >= grantToSign.issuedAt) {
        const issuedAt = lastOwnerOverrideAt + 1;
        grantToSign = {
          ...grantToSign,
          issuedAt,
          expiresAt: issuedAt + WP_GRANT_TTL_MS,
        };
        canonical = buildRoomWatchPartyGrantCanonical(grantToSign);
        signatureHex = (await bridge.signRoomAuthPayload(canonical)).toLowerCase();
        if (isDestroyed() || revision !== roomRevision || !isLocalOwner() || approvingRequestId !== req.requestId) return;
      }

      const grant: RoomWatchPartyGrant = { ...grantToSign, signatureHex };
      ownerGrantSeq = nextSeq;
      highestGrantSeq = Math.max(highestGrantSeq, nextSeq);
      activeGrant = grant;
      if (lastOwnerOverrideAt >= grant.issuedAt) {
        lastOwnerOverrideAt = grant.issuedAt - 1;
      }
      cachedRemoteAuthorizedPacket = null;

      // Yield any local Owner capture/playback/heartbeat cleanly without broadcasting a revoking sync
      resignPending = false;
      stopOwnerLiveCapture();
      clearYouTubeHandshake();
      clearDirectStallTimer();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      beginSuppressMediaEvents(250);
      try {
        els.wpVideo.pause();
      } catch {
        // ignore
      }
      if (sourceKind === 'youtube' || (els.wpIframe.src && els.wpIframe.src !== 'about:blank')) {
        ytReady = false;
        ytPlayerState = -1;
        lastYtPaused = null;
        lastYtRate = null;
        if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
          els.wpIframe.src = 'about:blank';
        }
        els.wpIframe.classList.add('hidden');
        loadedSourceKey = '';
      }
      launchedByPeerId = req.requesterPeerId;
      remoteHostName = req.requesterName;
      paused = true;

      const rtc = getRtc();
      if (rtc) {
        rtc.broadcast({ type: 'watch-party-grant', grant });
        rtc.sendToPeerById(req.requesterPeerId, {
          type: 'watch-party-req-decision',
          requestId: req.requestId,
          approved: true,
          grant,
        });
      }
      toast(`Autorizado! ${req.requesterName} vai iniciar "${req.title}".`, 'ok', 2800);
      renderUi();
    } catch {
      toast('Não foi possível assinar a autorização do vídeo.', 'warn', 2600);
    } finally {
      if (approvingRequestId === req.requestId) {
        approvingRequestId = null;
      }
    }
  }

  function rejectIncomingRequest(requesterPeerId: string): void {
    const req = incomingRequests.get(requesterPeerId);
    if (!req) return;
    incomingRequests.delete(requesterPeerId);
    renderApprovalBanner();
    getRtc()?.sendToPeerById(req.requesterPeerId, {
      type: 'watch-party-req-decision',
      requestId: req.requestId,
      approved: false,
    });
    toast(`Pedido de ${req.requesterName} recusado.`, 'info', 2200);
  }

  async function launchLocalVideoFileNow(
    file: File,
    existingMeta?: WatchPartyFileRef | null,
    grant?: RoomWatchPartyGrant | null
  ): Promise<boolean> {
    if (!file || file.size <= 0 || file.size > MAX_LOCAL_VIDEO_BYTES) {
      toast('Arquivo de vídeo inválido ou acima do limite de 4 GB.', 'warn');
      return false;
    }

    const ownerDirect = isLocalOwner() && !grant;
    if (ownerDirect) {
      approvingRequestId = null;
      lastOwnerOverrideAt = Math.max(Date.now(), (activeGrant?.issuedAt ?? 0) + 1, lastOwnerOverrideAt + 1);
      activeGrant = null;
      cachedRemoteAuthorizedPacket = null;
    } else if (grant) {
      activeGrant = grant;
      highestGrantSeq = Math.max(highestGrantSeq, grant.seq);
      lastGrantIdSeen = grant.grantId;
      lastGrantStateSeq = 0;
      localSeq = 0;
    } else {
      return false;
    }

    stopOwnerLiveCapture({ suspendAudioCtx: false });
    if (ownerAudioCtx && ownerAudioCtx.state !== 'closed') {
      void ownerAudioCtx.resume().catch(() => {});
    }
    clearLiveFallbackTimers();
    const prevFileId = fileMeta?.id ?? null;
    if (prevFileId) {
      releaseVideoSource(prevFileId);
    }

    const fileId = existingMeta?.id || grant?.fileId || makeWpFileId();
    const mime = file.type && file.type.startsWith('video/') ? file.type : 'video/mp4';
    const meta: WatchPartyFileRef = existingMeta
      ? { ...existingMeta, id: fileId, ownerPeerId: state.peerId }
      : {
          id: fileId,
          name: file.name.slice(0, 180) || 'video.mp4',
          size: file.size,
          mime,
          ownerPeerId: state.peerId,
        };

    getFileTransfer().registerLocalFile(fileId, file, meta);
    putCachedFileBlob(fileId, file);

    active = true;
    sourceKind = 'local-file';
    title = meta.name;
    sourceUrl = null;
    youtubeId = null;
    fileMeta = meta;
    launchedByPeerId = state.peerId;
    remoteHostName = state.profile.name;
    remoteDuration = 0;
    remoteHasLiveStream = null;
    paused = false;
    currentTime = 0;
    playbackRate = 1.0;
    updatedAt = Date.now();
    localAnchorMs = updatedAt;
    setAutoplayUnmutePrompt(false);

    setPanelOpen(true);
    mountVideoBlob(fileId, file, true);
    renderUi();
    ensureOwnerHeartbeat();
    if (!(await signAndBroadcastState()) || fileMeta?.id !== fileId) return false;
    toast(`Reproduzindo "${meta.name}"`, 'ok', 2400);
    return true;
  }

  async function startLocalVideoFile(file: File): Promise<boolean> {
    if (!file || file.size <= 0 || file.size > MAX_LOCAL_VIDEO_BYTES) {
      toast('Arquivo de vídeo inválido ou acima do limite de 4 GB.', 'warn');
      return false;
    }
    if (!isLocalOwner()) {
      const fileId = makeWpFileId();
      const mime = file.type && file.type.startsWith('video/') ? file.type : 'video/mp4';
      const meta: WatchPartyFileRef = {
        id: fileId,
        name: file.name.slice(0, 180) || 'video.mp4',
        size: file.size,
        mime,
        ownerPeerId: state.peerId,
      };
      return submitWatchPartyRequest({
        sourceKind: 'local-file',
        title: meta.name,
        url: null,
        youtubeId: null,
        startSeconds: 0,
        file,
        fileMeta: meta,
      });
    }
    return launchLocalVideoFileNow(file, null, null);
  }

  async function launchUrlSourceNow(
    parsed: NonNullable<ReturnType<typeof parseWatchPartyUrl>>,
    initialStart: number,
    grant?: RoomWatchPartyGrant | null
  ): Promise<boolean> {
    const ownerDirect = isLocalOwner() && !grant;
    if (ownerDirect) {
      approvingRequestId = null;
      lastOwnerOverrideAt = Math.max(Date.now(), (activeGrant?.issuedAt ?? 0) + 1, lastOwnerOverrideAt + 1);
      activeGrant = null;
      cachedRemoteAuthorizedPacket = null;
    } else if (grant) {
      activeGrant = grant;
      highestGrantSeq = Math.max(highestGrantSeq, grant.seq);
      lastGrantIdSeen = grant.grantId;
      lastGrantStateSeq = 0;
      localSeq = 0;
    } else {
      return false;
    }

    stopOwnerLiveCapture();
    clearLiveFallbackTimers();
    const prevFileId = fileMeta?.id ?? null;
    if (prevFileId) {
      releaseVideoSource(prevFileId);
    }

    active = true;
    title = parsed.title;
    fileMeta = null;
    launchedByPeerId = state.peerId;
    remoteHostName = state.profile.name;
    remoteDuration = 0;
    remoteHasLiveStream = null;
    paused = false;
    currentTime = initialStart;
    playbackRate = 1.0;
    updatedAt = Date.now();
    localAnchorMs = updatedAt;
    ytDuration = 0;
    ytLastKnownTime = initialStart;
    ytLastTimeAt = 0;
    suppressYtHostUntil = updatedAt + 1_200;
    loadedSourceKey = '';
    setAutoplayUnmutePrompt(false);

    if (parsed.kind === 'youtube') {
      sourceKind = 'youtube';
      youtubeId = parsed.youtubeId;
      sourceUrl = parsed.url;
    } else {
      sourceKind = 'direct-url';
      youtubeId = null;
      sourceUrl = parsed.url;
    }

    setPanelOpen(true);
    syncSourceElement();
    renderUi();
    ensureOwnerHeartbeat();
    if (!(await signAndBroadcastState()) || sourceUrl !== parsed.url) return false;
    toast(`Reproduzindo ${title}`, 'ok', 2400);
    return true;
  }

  async function startUrlSource(rawUrl: string): Promise<boolean> {
    const parsed = parseWatchPartyUrl(rawUrl);
    if (!parsed) {
      toast('Cole um link válido (YouTube ou URL direta de vídeo https://...mp4/webm).', 'warn', 3600);
      return false;
    }
    const initialStart = parsed.kind === 'youtube' ? extractYouTubeStartSeconds(rawUrl) : 0;
    if (!isLocalOwner()) {
      return submitWatchPartyRequest({
        sourceKind: parsed.kind === 'youtube' ? 'youtube' : 'direct-url',
        title: parsed.title,
        url: parsed.url,
        youtubeId: parsed.kind === 'youtube' ? parsed.youtubeId : null,
        startSeconds: initialStart,
        file: null,
        fileMeta: null,
      });
    }
    return launchUrlSourceNow(parsed, initialStart, null);
  }

  async function togglePlayPause(): Promise<void> {
    if (!isVideoController() || !active) return;
    if (ownerAudioCtx && ownerAudioCtx.state === 'suspended') {
      void ownerAudioCtx.resume().catch(() => {});
    }
    const dur = getEffectiveDuration();
    currentTime = getLivePlaybackTime(Date.now());
    paused = !paused;
    // Replay cleanly from 0:00 for the whole room when Owner presses Play at the end of a video!
    if (!paused && dur > 0 && currentTime >= dur - 0.35) {
      currentTime = 0;
    }
    updatedAt = Date.now();
    localAnchorMs = updatedAt;
    if (sourceKind === 'youtube') {
      suppressYtHostUntil = updatedAt + 550;
      ytLastKnownTime = currentTime;
      ytLastTimeAt = updatedAt;
    }
    applyMediaPlaybackState(true);
    if (sourceKind === 'local-file' && ownerUsingCanvasCapture) {
      drawOwnerCaptureFrame(true);
      scheduleTimer(() => drawOwnerCaptureFrame(true), 80);
    }
    scheduleFsAutoHide();
    updateTimelineUi();
    await signAndBroadcastState();
  }

  async function seekToSeconds(targetSec: number): Promise<void> {
    if (!isVideoController() || !active || !Number.isFinite(targetSec)) return;
    const dur = getEffectiveDuration();
    const clamped = dur > 0 ? Math.min(dur, Math.max(0, targetSec)) : Math.max(0, targetSec);
    currentTime = clamped;
    updatedAt = Date.now();
    localAnchorMs = updatedAt;
    if (sourceKind === 'youtube') {
      suppressYtHostUntil = updatedAt + 650;
      ytLastKnownTime = clamped;
      ytLastTimeAt = updatedAt;
    }
    applyMediaPlaybackState(true);
    if (sourceKind === 'local-file' && ownerUsingCanvasCapture) {
      scheduleTimer(() => drawOwnerCaptureFrame(true), 60);
      scheduleTimer(() => drawOwnerCaptureFrame(true), 200);
    }
    updateTimelineUi();
    await signAndBroadcastState();
  }

  async function setPlaybackRate(rate: number): Promise<void> {
    if (!isVideoController() || !active) return;
    currentTime = getLivePlaybackTime(Date.now());
    playbackRate = Math.max(0.25, Math.min(2.5, rate));
    updatedAt = Date.now();
    localAnchorMs = updatedAt;
    if (sourceKind === 'youtube') {
      suppressYtHostUntil = updatedAt + 550;
      ytLastKnownTime = currentTime;
      ytLastTimeAt = updatedAt;
    }
    applyMediaPlaybackState(true);
    updateTimelineUi();
    await signAndBroadcastState();
  }

  async function stopWatchParty(): Promise<void> {
    const owner = isLocalOwner();
    const controller = isVideoController();
    if (!owner && !controller) {
      setPanelOpen(false);
      return;
    }
    const wasActive = active;
    const grantAtStop = activeGrant;
    const prevFileId = fileMeta?.id ?? null;
    if (prevFileId) {
      releaseVideoSource(prevFileId);
    }
    stopOwnerLiveCapture();
    clearYouTubeHandshake();
    clearLiveFallbackTimers();

    if (owner) {
      approvingRequestId = null;
      lastOwnerOverrideAt = Math.max(Date.now(), (activeGrant?.issuedAt ?? 0) + 1, lastOwnerOverrideAt + 1);
      cachedRemoteAuthorizedPacket = null;
    }

    active = false;
    sourceKind = 'none';
    title = '';
    sourceUrl = null;
    youtubeId = null;
    fileMeta = null;
    launchedByPeerId = null;
    remoteHostName = '';
    remoteDuration = 0;
    remoteHasLiveStream = null;
    paused = true;
    currentTime = 0;
    playbackRate = 1.0;
    updatedAt = 0;
    localAnchorMs = 0;
    ytReady = false;
    ytDuration = 0;
    ytLastKnownTime = 0;
    ytLastTimeAt = 0;
    lastYtPaused = null;
    lastYtRate = null;

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    syncSourceElement();
    setPanelOpen(false);
    if (wasActive) {
      const signed = await signAndBroadcastState();
      // A new grant may have been approved while the stop signature was in flight.
      if ((owner || !active) && activeGrant === grantAtStop) {
        activeGrant = null;
      }
      if (!signed || active) return;
      toast('Reprodução encerrada', 'info', 2000);
    } else if (owner && activeGrant === grantAtStop) {
      activeGrant = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Incoming P2P Sync, Remote Live Stream & FileTransfer Integration
  // ---------------------------------------------------------------------------

  function handleIncomingWatchPartyRequest(
    fromPeerId: string,
    msg: Record<string, unknown>
  ): void {
    if (!isLocalOwner() || !fromPeerId || fromPeerId === state.peerId) return;
    const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
    const pubHex =
      typeof msg.requesterPublicKeyHex === 'string'
        ? msg.requesterPublicKeyHex.trim().toLowerCase()
        : '';
    if (!requestId || requestId.length > 96 || !/^[0-9a-f]{64}$/.test(pubHex)) return;
    if (derivePeerIdFromPublicKeyHex(pubHex) !== fromPeerId) return;

    const rawKind = msg.sourceKind;
    if (rawKind !== 'youtube' && rawKind !== 'direct-url' && rawKind !== 'local-file') return;

    let cleanTitle =
      typeof msg.title === 'string' ? msg.title.trim().slice(0, 150) : '';
    let cleanUrl: string | null = null;
    let cleanYtId: string | null = null;
    let cleanFileMeta: WatchPartyFileRef | null = null;

    if (rawKind === 'youtube' || rawKind === 'direct-url') {
      const parsed = typeof msg.url === 'string' ? parseWatchPartyUrl(msg.url) : null;
      if (!parsed) return;
      if (rawKind === 'youtube' && parsed.kind !== 'youtube') return;
      if (rawKind === 'direct-url' && parsed.kind !== 'direct-url') return;
      cleanUrl = parsed.url;
      cleanYtId = parsed.kind === 'youtube' ? parsed.youtubeId : null;
      if (!cleanTitle) cleanTitle = parsed.title;
    } else {
      const fm = msg.fileMeta as Record<string, unknown> | null | undefined;
      if (
        !fm ||
        typeof fm !== 'object' ||
        typeof fm.id !== 'string' ||
        fm.id.length === 0 ||
        fm.id.length > 96 ||
        typeof fm.name !== 'string' ||
        fm.name.length === 0 ||
        fm.name.length > 256 ||
        typeof fm.size !== 'number' ||
        !Number.isInteger(fm.size) ||
        fm.size <= 0 ||
        fm.size > MAX_LOCAL_VIDEO_BYTES ||
        typeof fm.mime !== 'string' ||
        fm.mime.length === 0 ||
        fm.mime.length > 128
      ) {
        return;
      }
      cleanFileMeta = {
        id: fm.id,
        name: fm.name.slice(0, 180),
        size: fm.size,
        mime: fm.mime,
        ownerPeerId: fromPeerId,
      };
      if (!cleanTitle) cleanTitle = cleanFileMeta.name;
    }

    const peerName =
      state.peers.get(fromPeerId)?.name?.trim() ||
      (typeof msg.requesterName === 'string' ? msg.requesterName.trim().slice(0, 32) : '') ||
      'Participante';

    if (!incomingRequests.has(fromPeerId) && incomingRequests.size >= WP_MAX_INCOMING_REQUESTS) {
      const oldestKey = incomingRequests.keys().next().value as string | undefined;
      if (oldestKey) incomingRequests.delete(oldestKey);
    }
    incomingRequests.set(fromPeerId, {
      requestId,
      requesterPeerId: fromPeerId,
      requesterPublicKeyHex: pubHex,
      requesterName: peerName,
      sourceKind: rawKind,
      title: cleanTitle || 'Vídeo',
      url: cleanUrl,
      youtubeId: cleanYtId,
      fileMeta: cleanFileMeta,
      createdAt: Date.now(),
    });
    renderApprovalBanner();
  }

  async function processIncomingWatchPartyGrant(
    fromPeerId: string,
    grant: RoomWatchPartyGrant | undefined
  ): Promise<void> {
    const revision = roomRevision;
    const auth = getActiveRoomAuth();
    if (!auth || !state.joined || isDestroyed() || !grant) return;
    if (fromPeerId !== auth.ownerPeerId) return;
    const valid = await verifyRoomWatchPartyGrant(grant, {
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex,
    });
    if (!valid || isDestroyed() || !state.joined || revision !== roomRevision) return;
    if (grant.issuedAt <= lastOwnerOverrideAt || grant.seq < highestGrantSeq) return;
    highestGrantSeq = Math.max(highestGrantSeq, grant.seq);
    activeGrant = grant;
    if (grant.authorizedPeerId !== state.peerId) {
      // Another participant was just authorized by Owner -> cleanly yield local capture
      stopOwnerLiveCapture();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
    renderUi();
  }

  async function processIncomingWatchPartyDecision(
    fromPeerId: string,
    msg: Record<string, unknown>
  ): Promise<void> {
    const revision = roomRevision;
    const auth = getActiveRoomAuth();
    if (!auth || !state.joined || isDestroyed() || isLocalOwner()) return;
    if (fromPeerId !== auth.ownerPeerId) return;
    const req = pendingOutgoingRequest;
    if (!req || msg.requestId !== req.requestId) return;

    if (msg.approved !== true) {
      pendingOutgoingRequest = null;
      renderRequestBar();
      toast('O dono da sala recusou o pedido de vídeo.', 'warn', 3200);
      return;
    }

    const grant = msg.grant as RoomWatchPartyGrant | undefined;
    if (!grant) return;
    const valid = await verifyRoomWatchPartyGrant(grant, {
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex,
    });
    if (!valid || isDestroyed() || !state.joined || revision !== roomRevision) return;
    if (pendingOutgoingRequest?.requestId !== req.requestId) return;
    if (grant.authorizedPeerId !== state.peerId || grant.sourceKind !== req.sourceKind) return;

    if (req.sourceKind === 'local-file') {
      if (!req.file || !req.fileMeta || grant.fileId !== req.fileMeta.id) return;
      pendingOutgoingRequest = null;
      renderRequestBar();
      await launchLocalVideoFileNow(req.file, req.fileMeta, grant);
      return;
    }

    if (grant.url !== req.url || grant.youtubeId !== req.youtubeId || !req.url) return;
    const parsed = parseWatchPartyUrl(req.url);
    if (!parsed) return;
    pendingOutgoingRequest = null;
    renderRequestBar();
    await launchUrlSourceNow(parsed, req.startSeconds, grant);
  }

  function handleP2PMessage(fromPeerId: string, msg: Record<string, unknown>): boolean {
    if (msg.type === 'watch-party-req') {
      handleIncomingWatchPartyRequest(fromPeerId, msg);
      return true;
    }
    if (msg.type === 'watch-party-req-cancel') {
      if (isLocalOwner() && fromPeerId) {
        const existing = incomingRequests.get(fromPeerId);
        if (existing && (!msg.requestId || existing.requestId === msg.requestId)) {
          incomingRequests.delete(fromPeerId);
          renderApprovalBanner();
        }
      }
      return true;
    }
    if (msg.type === 'watch-party-req-decision') {
      void processIncomingWatchPartyDecision(fromPeerId, msg).catch(() => {});
      return true;
    }
    if (msg.type === 'watch-party-grant') {
      void processIncomingWatchPartyGrant(
        fromPeerId,
        msg.grant as RoomWatchPartyGrant | undefined
      ).catch(() => {});
      return true;
    }
    if (msg.type === 'watch-party-sync-req') {
      if (fromPeerId && fromPeerId !== state.peerId) {
        if (isVideoController() && active) {
          void sendCurrentStateToPeer(fromPeerId);
        } else if (isLocalOwner() && active && cachedRemoteAuthorizedPacket) {
          getRtc()?.sendToPeerById(fromPeerId, cachedRemoteAuthorizedPacket);
        }
      }
      return true;
    }
    // Ultra-live zero-HoL timeline scrub preview from authenticated Room Owner or Owner-Authorized Peer
    if (msg.type === 'wp-scrub-live') {
      const auth = getActiveRoomAuth();
      const allowedScrubber = Boolean(
        auth &&
          ((!activeGrant && fromPeerId === auth.ownerPeerId) ||
            (activeGrant && fromPeerId === activeGrant.authorizedPeerId))
      );
      if (
        !active ||
        isVideoController() ||
        !allowedScrubber ||
        (launchedByPeerId && fromPeerId !== launchedByPeerId)
      ) {
        return true;
      }
      const targetSec = Number(msg.targetSec);
      if (!Number.isFinite(targetSec) || targetSec < 0) return true;
      // VID-04: Reject out-of-order/stale unordered-DC scrub packets using monotonic scrubSeq + baseSeq
      const scrubSeq = typeof msg.scrubSeq === 'number' && Number.isFinite(msg.scrubSeq) ? msg.scrubSeq : 0;
      const baseSeq = typeof msg.baseSeq === 'number' && Number.isFinite(msg.baseSeq) ? msg.baseSeq : lastRemoteSeq;
      if (baseSeq < lastRemoteSeq) return true;
      if (scrubSeq > 0) {
        if (baseSeq < lastRemoteScrubBaseSeq) return true;
        if (baseSeq === lastRemoteScrubBaseSeq && scrubSeq <= lastRemoteScrubSeq) return true;
        lastRemoteScrubBaseSeq = baseSeq;
        lastRemoteScrubSeq = scrubSeq;
      }
      const now = Date.now();
      currentTime = targetSec;
      localAnchorMs = now;
      if (sourceKind === 'youtube' && ytReady && ytJsApiEnabled) {
        if (now - lastYtSeekEnforceAt >= 120) {
          lastYtSeekEnforceAt = now;
          postYouTubeCommand('seekTo', [targetSec, true]);
        }
      } else if (!usingRemoteLiveStream && (sourceKind === 'direct-url' || sourceKind === 'local-file')) {
        const vid = els.wpVideo;
        if (vid.readyState >= 1 && Math.abs(vid.currentTime - targetSec) > 0.12) {
          beginSuppressMediaEvents(90);
          vid.currentTime =
            Number.isFinite(vid.duration) && vid.duration > 0
              ? Math.min(vid.duration, targetSec)
              : targetSec;
        }
      }
      updateTimelineUi();
      return true;
    }
    if (msg.type !== 'watch-party-sync') return false;
    const durHint = typeof msg.duration === 'number' && Number.isFinite(msg.duration) && msg.duration > 0
      ? msg.duration
      : 0;
    const hostNameHint = typeof msg.hostName === 'string' ? msg.hostName.trim().slice(0, 32) : '';
    const liveStreamHint = typeof msg.liveStream === 'boolean' ? msg.liveStream : null;
    void processIncomingWatchParty(
      fromPeerId,
      msg.wp as RoomWatchPartyState | undefined,
      (msg.grant as RoomWatchPartyGrant | null | undefined) ?? null,
      { duration: durHint, hostName: hostNameHint, liveStream: liveStreamHint }
    ).catch(() => {});
    return true;
  }

  async function processIncomingWatchParty(
    fromPeerId: string,
    incoming: RoomWatchPartyState | undefined,
    incomingGrant: RoomWatchPartyGrant | null,
    metaHints: { duration: number; hostName: string; liveStream: boolean | null }
  ): Promise<void> {
    const receivedAtMs = Date.now();
    const revision = roomRevision;
    const auth = getActiveRoomAuth();
    if (!auth || !state.joined || isDestroyed() || !incoming) return;
    if (fromPeerId === state.peerId || incoming.ownerPeerId === state.peerId) return;

    const isDirectOwnerSync = !incomingGrant;
    if (isDirectOwnerSync) {
      if (auth.isOwner && auth.ownerPeerId === state.peerId) return;
      if (typeof incoming.seq !== 'number' || incoming.seq <= lastOwnerSeq) return;
    } else {
      if (incomingGrant.issuedAt <= lastOwnerOverrideAt || incomingGrant.seq < highestGrantSeq) {
        return;
      }
      if (
        incomingGrant.grantId === lastGrantIdSeen &&
        (typeof incoming.seq !== 'number' || incoming.seq <= lastGrantStateSeq)
      ) {
        return;
      }
    }

    const valid = await verifyAuthorizedWatchPartyState(incoming, incomingGrant, {
      roomId: auth.communityId,
      roomSessionId: auth.roomSessionId,
      ownerPeerId: auth.ownerPeerId,
      ownerPublicKeyHex: auth.ownerPublicKeyHex,
      minSeq: isDirectOwnerSync
        ? lastOwnerSeq + 1
        : incomingGrant?.grantId === lastGrantIdSeen
          ? lastGrantStateSeq + 1
          : 1,
    });
    if (!valid || isDestroyed() || !state.joined || revision !== roomRevision) return;

    const latestAuth = getActiveRoomAuth();
    if (
      !latestAuth ||
      latestAuth.roomSessionId !== auth.roomSessionId ||
      latestAuth.ownerPeerId !== auth.ownerPeerId
    ) {
      return;
    }

    if (isDirectOwnerSync) {
      if (incoming.seq <= lastOwnerSeq) return;
      lastOwnerSeq = incoming.seq;
      lastOwnerOverrideAt = Math.max(lastOwnerOverrideAt, incoming.updatedAt);
      if (activeGrant && activeGrant.issuedAt <= incoming.updatedAt) {
        activeGrant = null;
      }
      cachedRemoteAuthorizedPacket = null;
    } else if (incomingGrant) {
      if (incomingGrant.issuedAt <= lastOwnerOverrideAt || incomingGrant.seq < highestGrantSeq) {
        return;
      }
      if (incomingGrant.grantId === lastGrantIdSeen && incoming.seq <= lastGrantStateSeq) {
        return;
      }
      highestGrantSeq = Math.max(highestGrantSeq, incomingGrant.seq);
      lastGrantIdSeen = incomingGrant.grantId;
      lastGrantStateSeq = incoming.seq;
      activeGrant = incomingGrant;
      if (isLocalOwner()) {
        cachedRemoteAuthorizedPacket = {
          type: 'watch-party-sync',
          wp: incoming,
          grant: incomingGrant,
          duration: metaHints.duration,
          hostName: metaHints.hostName,
          liveStream: metaHints.liveStream,
        };
      }
    }

    // Stop any local capture/heartbeat if remote authorized host or Owner just took control
    stopOwnerLiveCapture();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    lastRemoteSeq = incoming.seq;
    latestSignedState = incoming;

    const prevSourceKey = buildSourceKey();
    const prevFileId = fileMeta?.id ?? null;
    const prevPaused = paused;
    const prevRate = playbackRate;
    const prevExpectedTime = computeSyncedPlaybackTime(
      { paused, currentTime, playbackRate, updatedAt: localAnchorMs || updatedAt },
      receivedAtMs
    );
    const wasActive = active;

    // Clock-skew-immune local anchor captured BEFORE async Ed25519 verification + half-RTT compensation
    const peerRtt = state.peerPings.get(fromPeerId)?.rttMs ?? 0;
    const halfRttMs = Number.isFinite(peerRtt) ? Math.min(250, Math.max(0, peerRtt / 2)) : 0;

    active = incoming.active;
    sourceKind = incoming.sourceKind;
    title = incoming.title;
    sourceUrl = incoming.url;
    youtubeId = incoming.youtubeId;
    fileMeta = incoming.fileMeta ? { ...incoming.fileMeta } : null;
    launchedByPeerId = active ? incoming.ownerPeerId : null;
    if (metaHints.hostName) {
      remoteHostName = metaHints.hostName;
    }
    if (metaHints.duration > 0) {
      remoteDuration = metaHints.duration;
    } else if (prevSourceKey !== buildSourceKey()) {
      remoteDuration = 0;
    }
    if (metaHints.liveStream !== null) {
      remoteHasLiveStream = metaHints.liveStream;
    }
    paused = incoming.paused;
    currentTime = incoming.currentTime;
    playbackRate = incoming.playbackRate;
    updatedAt = incoming.updatedAt;
    localAnchorMs = receivedAtMs - halfRttMs;

    const nextSourceKey = buildSourceKey();
    if (prevFileId && prevFileId !== fileMeta?.id) {
      releaseVideoSource(prevFileId);
      usingRemoteLiveStream = false;
      clearLiveFallbackTimers();
    }

    if (!active) {
      if (isDirectOwnerSync || (incomingGrant && activeGrant?.grantId === incomingGrant.grantId)) {
        activeGrant = null;
        cachedRemoteAuthorizedPacket = null;
      }
      syncSourceElement();
      setPanelOpen(false);
      if (wasActive) {
        toast(
          isDirectOwnerSync ? 'O dono encerrou o Assistir Juntos.' : 'A reprodução foi encerrada.',
          'info',
          2800
        );
      }
      return;
    }

    // Automatically open Watch Party LIVE for every room member when launched or switched!
    if (!wasActive || prevSourceKey !== nextSourceKey) {
      setPanelOpen(true);
      const who = getLauncherName();
      toast(`${who} iniciou "${title || 'Vídeo'}"`, 'info', 2600);
    }

    syncSourceElement();

    // If launcher jumped YouTube timeline, changed speed, or toggled pause on the same video -> sync immediately!
    const ytJumpThreshold = paused ? 0.2 : 0.45;
    if (
      sourceKind === 'youtube' &&
      prevSourceKey === nextSourceKey &&
      (prevPaused !== paused ||
        Math.abs(prevRate - playbackRate) > 0.02 ||
        Math.abs(prevExpectedTime - currentTime) > ytJumpThreshold)
    ) {
      applyMediaPlaybackState(true);
    }
    renderUi();
  }

  function handleRemoteLiveStream(peerId: string, stream: MediaStream | null): void {
    if (!peerId) return;
    if (!stream || stream.getTracks().every((t) => t.readyState === 'ended')) {
      remoteLiveStreams.delete(peerId);
      if (!isVideoController() && (usingRemoteLiveStream || mountedRemoteStreamSig) && launchedByPeerId === peerId) {
        usingRemoteLiveStream = false;
        clearRemoteVideoWatchdog();
        clearRemoteStreamBindings();
        els.wpVideo.srcObject = null;
        if (active && sourceKind === 'local-file' && fileMeta) {
          syncSourceElement();
        }
      }
      return;
    }

    remoteLiveStreams.set(peerId, stream);
    if (
      !isVideoController() &&
      active &&
      sourceKind === 'local-file' &&
      (launchedByPeerId === peerId || fileMeta?.ownerPeerId === peerId)
    ) {
      mountRemoteLiveVideoStream(stream);
    }
  }

  function handleStreamRequestedByPeer(peerId: string): void {
    if (!isVideoController() || !active || !peerId || peerId === state.peerId) return;
    if (sourceKind === 'local-file') {
      pumpOwnerLiveFrameBurst();
    }
    void sendCurrentStateToPeer(peerId);
  }

  function handleFileTransferUpdate(fileId: string, st: FileTransferState): boolean {
    if (!fileId.startsWith('wp_')) return false;
    if (!active || sourceKind !== 'local-file' || fileMeta?.id !== fileId) return true;
    if (usingRemoteLiveStream) return true;
    if (st.status === 'downloading' || st.status === 'connecting') {
      const pct = st.total > 0
        ? Math.min(100, Math.max(0, Math.round((st.transferred / st.total) * 100)))
        : Math.min(100, Math.max(0, Math.round(st.progress)));
      const speedText = st.speed > 0 ? `${formatFileSize(st.speed)}/s` : 'conectando P2P...';
      const etaText = st.eta > 0 && Number.isFinite(st.eta) ? ` · ~${Math.ceil(st.eta)}s` : '';
      showProgressOverlay(
        `Sincronizando vídeo P2P: ${fileMeta.name}`,
        pct,
        `${pct}% (${formatFileSize(st.transferred)} / ${formatFileSize(st.total || fileMeta.size)}) · ${speedText}${etaText}`
      );
    } else if (st.status === 'error') {
      showProgressOverlay(
        `Falha ao baixar "${fileMeta.name}"`,
        0,
        st.error || 'Tente abrir o arquivo localmente ou peça ao dono para reiniciar.'
      );
    }
    return true;
  }

  function handleFilePreviewReady(fileId: string, blob: Blob, _meta: TransferFileMeta): boolean {
    if (!fileId.startsWith('wp_')) return false;
    if (!active || sourceKind !== 'local-file' || fileMeta?.id !== fileId) {
      getFileTransfer().releasePreview(fileId);
      return true;
    }
    if (usingRemoteLiveStream || (loadedFileId === fileId && activeObjectUrl)) {
      getFileTransfer().releasePreview(fileId);
      return true;
    }
    putCachedFileBlob(fileId, blob);
    mountVideoBlob(fileId, blob, false);
    renderUi();
    return true;
  }

  async function sendCurrentStateToPeer(peerId: string): Promise<boolean> {
    const revision = roomRevision;
    if (!isVideoController() || !active || !peerId || peerId === state.peerId) return false;
    const rtc = getRtc();
    if (!rtc || rtc.peers.get(peerId)?.dc?.readyState !== 'open') return false;
    const now = Date.now();
    // Reuse very fresh signed state (<350ms) when multiple late-joiners connect simultaneously
    const reusable =
      latestSignedState &&
      latestSignedState.active === active &&
      latestSignedState.sourceKind === sourceKind &&
      latestSignedState.url === sourceUrl &&
      latestSignedState.fileMeta?.id === fileMeta?.id &&
      latestSignedState.playbackRate === playbackRate &&
      latestSignedState.paused === paused &&
      now - latestSignedState.updatedAt < 350
        ? latestSignedState
        : null;
    let signed = reusable;
    if (!signed) {
      currentTime = getLivePlaybackTime(now);
      signed = await signCurrentState();
    }
    if (signed && !isDestroyed() && revision === roomRevision && rtc === getRtc()) {
      rtc.sendToPeerById(peerId, buildSyncPacket(signed));
      if (sourceKind === 'local-file' && localLiveStream) {
        rtc.syncMediaToAllPeers();
        pumpOwnerLiveFrameBurst();
      }
      return true;
    }
    return false;
  }

  function handlePeerConnected(peerId: string): void {
    if (!peerId || peerId === state.peerId) return;

    // Owner/Launcher pushes current live Watch Party state + keyframe burst to newly connected peer
    if (isVideoController() && active) {
      if (sourceKind === 'local-file') {
        if (localLiveStream) {
          getRtc()?.syncMediaToAllPeers();
        }
        pumpOwnerLiveFrameBurst();
      }
      void sendCurrentStateToPeer(peerId).then((ok) => {
        if (!ok && !isDestroyed()) {
          scheduleTimer(() => {
            void sendCurrentStateToPeer(peerId).then((ok2) => {
              if (!ok2 && !isDestroyed()) {
                scheduleTimer(() => {
                  void sendCurrentStateToPeer(peerId).then((ok3) => {
                    if (!ok3 && !isDestroyed()) {
                      scheduleTimer(() => {
                        void sendCurrentStateToPeer(peerId);
                      }, 900);
                    }
                  });
                }, 450);
              }
            });
          }, 200);
        }
      });
      return;
    }

    // Newly joined non-owner viewer actively requests current live Watch Party state from Owner or authorized host
    const auth = getActiveRoomAuth();
    if (
      auth &&
      !auth.isOwner &&
      (peerId === auth.ownerPeerId || peerId === activeGrant?.authorizedPeerId || peerId === launchedByPeerId)
    ) {
      const requestSync = (): boolean => {
        const rtc = getRtc();
        if (!rtc || rtc.peers.get(peerId)?.dc?.readyState !== 'open') return false;
        rtc.sendToPeerById(peerId, { type: 'watch-party-sync-req' });
        if (active && sourceKind === 'local-file' && (!usingRemoteLiveStream || els.wpVideo.videoWidth === 0)) {
          rtc.requestRemoteWatchPartyStream?.(peerId);
        }
        return true;
      };
      if (!requestSync()) {
        scheduleTimer(() => {
          if (!requestSync() && !isDestroyed()) {
            scheduleTimer(() => {
              if (!requestSync() && !isDestroyed()) {
                scheduleTimer(() => {
                  void requestSync();
                }, 900);
              }
            }, 500);
          }
        }, 200);
      }
    }
  }

  function handlePeerDisconnected(peerId: string): void {
    if (!peerId) return;
    remoteLiveStreams.delete(peerId);
    if (incomingRequests.delete(peerId)) {
      renderApprovalBanner();
    }
    const disconnectedGrant =
      activeGrant && activeGrant.authorizedPeerId === peerId ? activeGrant : null;
    if (disconnectedGrant) {
      if (isLocalOwner()) {
        lastOwnerOverrideAt = Math.max(lastOwnerOverrideAt, disconnectedGrant.issuedAt);
      }
      activeGrant = null;
      cachedRemoteAuthorizedPacket = null;
      if (!active && launchedByPeerId === peerId) {
        launchedByPeerId = null;
      }
    }
    if (!isVideoController() && (usingRemoteLiveStream || mountedRemoteStreamSig) && launchedByPeerId === peerId) {
      usingRemoteLiveStream = false;
      clearRemoteVideoWatchdog();
      clearRemoteStreamBindings();
      els.wpVideo.srcObject = null;
    }
    // If an authorized non-owner participant disconnects while hosting a video, Room Owner cleans up cleanly
    if (isLocalOwner() && active && launchedByPeerId === peerId && peerId !== state.peerId) {
      void stopWatchParty();
      toast('Quem estava reproduzindo saiu da sala.', 'info', 2800);
    } else if (disconnectedGrant) {
      renderUi();
    }
  }

  function handleOwnerChanged(): void {
    roomRevision += 1;
    activeSignPromise = null;
    resignPending = false;
    lastRemoteSeq = 0;
    lastOwnerSeq = 0;
    lastOwnerOverrideAt = 0;
    ownerGrantSeq = 0;
    highestGrantSeq = 0;
    lastGrantIdSeen = null;
    lastGrantStateSeq = 0;
    activeGrant = null;
    cachedRemoteAuthorizedPacket = null;
    pendingOutgoingRequest = null;
    incomingRequests.clear();
    approvingRequestId = null;
    localScrubSeq = 0;
    lastRemoteScrubSeq = 0;
    lastRemoteScrubBaseSeq = 0;
    latestSignedState = null;
    renderRequestBar();
    renderApprovalBanner();

    if (isLocalOwner() && active) {
      const launcherDeparted = Boolean(launchedByPeerId && launchedByPeerId !== state.peerId);
      if (launcherDeparted && sourceKind === 'local-file') {
        const localBlob = fileMeta
          ? cachedFileBlobs.get(fileMeta.id) ?? getFileTransfer().getLocalFile(fileMeta.id)
          : null;
        if (!localBlob) {
          // Original launcher left -> end orphaned local-file live stream cleanly
          launchedByPeerId = state.peerId;
          void stopWatchParty();
          toast('Quem lançou o vídeo saiu da sala — você agora é o dono e pode iniciar outro vídeo.', 'info', 3800);
          return;
        }
        const rehomedMeta: WatchPartyFileRef = { ...fileMeta!, ownerPeerId: state.peerId };
        const fileObj =
          localBlob instanceof File
            ? localBlob
            : new File([localBlob], rehomedMeta.name, { type: rehomedMeta.mime });
        fileMeta = rehomedMeta;
        getFileTransfer().registerLocalFile(rehomedMeta.id, fileObj, rehomedMeta);
        launchedByPeerId = state.peerId;
        mountVideoBlob(rehomedMeta.id, fileObj, true);
      } else {
        currentTime = getLivePlaybackTime(Date.now());
        updatedAt = Date.now();
        localAnchorMs = updatedAt;
        launchedByPeerId = state.peerId;
        remoteHostName = state.profile.name;
        // Reload YouTube iframe with interactive controls now that this user is the active Owner
        if (sourceKind === 'youtube') {
          syncSourceElement();
        }
      }
      ensureOwnerHeartbeat();
      void signAndBroadcastState();
    } else {
      stopOwnerLiveCapture();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (active && sourceKind === 'youtube') {
        // Reload YouTube iframe in locked viewer mode if ownership changed away
        syncSourceElement();
      }
    }
    renderUi();
  }

  // ---------------------------------------------------------------------------
  // UI Rendering & Panel Controls
  // ---------------------------------------------------------------------------

  function isWatchPartyFullscreen(): boolean {
    return (
      wpNativeFullscreen ||
      (typeof document !== 'undefined' && document.fullscreenElement === els.watchPartyPanel)
    );
  }

  function clearFsIdleTimer(): void {
    if (fsIdleTimer) {
      clearTimeout(fsIdleTimer);
      fsIdleTimer = null;
    }
    els.watchPartyPanel.classList.remove('is-fs-idle');
  }

  function scheduleFsAutoHide(): void {
    clearFsIdleTimer();
    if (!isWatchPartyFullscreen() || paused || !active) return;
    fsIdleTimer = setTimeout(() => {
      fsIdleTimer = null;
      if (!isDestroyed() && isWatchPartyFullscreen() && !paused && active) {
        els.watchPartyPanel.classList.add('is-fs-idle');
      }
    }, WP_FS_IDLE_HIDE_MS);
  }

  function syncFullscreenButtonUi(): void {
    const isFs = isWatchPartyFullscreen();
    els.watchPartyPanel.classList.toggle('is-wp-fullscreen', wpNativeFullscreen);
    if (lastFsBtnState !== isFs) {
      lastFsBtnState = isFs;
      els.btnWpFullscreen.innerHTML = isFs ? WP_FS_EXIT_SVG : WP_FS_ENTER_SVG;
      els.btnWpFullscreen.title = isFs ? 'Sair da tela cheia (F)' : 'Tela cheia (F)';
      els.btnWpFullscreen.setAttribute('aria-label', isFs ? 'Sair da tela cheia' : 'Tela cheia');
    }
    if (isFs) {
      scheduleFsAutoHide();
    } else {
      clearFsIdleTimer();
    }
  }

  function exitWatchPartyFullscreen(): void {
    if (wpNativeFullscreen) {
      wpNativeFullscreen = false;
      els.watchPartyPanel.classList.remove('is-wp-fullscreen');
      void bridge.setWindowFullscreen?.(false).catch(() => {});
    }
    if (typeof document !== 'undefined' && document.fullscreenElement === els.watchPartyPanel) {
      void document.exitFullscreen?.().catch(() => {});
    }
    syncFullscreenButtonUi();
  }

  function toggleFullscreen(): void {
    if (typeof document === 'undefined') return;
    if (isWatchPartyFullscreen()) {
      exitWatchPartyFullscreen();
      return;
    }
    if (bridge.platform === 'desktop' && typeof bridge.setWindowFullscreen === 'function') {
      wpNativeFullscreen = true;
      els.watchPartyPanel.classList.add('is-wp-fullscreen');
      void bridge.setWindowFullscreen(true).catch(() => {});
      syncFullscreenButtonUi();
      return;
    }
    const enterFallbackFullscreen = (): void => {
      if (isDestroyed() || !panelOpen) return;
      wpNativeFullscreen = true;
      els.watchPartyPanel.classList.add('is-wp-fullscreen');
      syncFullscreenButtonUi();
    };
    if (
      document.fullscreenEnabled === false ||
      typeof els.watchPartyPanel.requestFullscreen !== 'function'
    ) {
      enterFallbackFullscreen();
      return;
    }
    try {
      const req = els.watchPartyPanel.requestFullscreen();
      if (req && typeof req.then === 'function') {
        let settled = false;
        const fallbackTimer = setTimeout(() => {
          if (!settled && document.fullscreenElement !== els.watchPartyPanel) {
            settled = true;
            enterFallbackFullscreen();
          }
        }, 350);
        void req.then(
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(fallbackTimer);
            if (document.fullscreenElement !== els.watchPartyPanel) {
              enterFallbackFullscreen();
            }
          },
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(fallbackTimer);
            enterFallbackFullscreen();
          }
        );
      } else if (document.fullscreenElement !== els.watchPartyPanel) {
        enterFallbackFullscreen();
      }
    } catch {
      enterFallbackFullscreen();
    }
  }

  function renderUi(): void {
    const owner = isLocalOwner();
    const controller = isVideoController();
    const showTransport = active && sourceKind !== 'none';
    const isViewerMode = showTransport && !controller;
    const launcherName = getLauncherName();

    const allowViewerYtFallback = sourceKind === 'youtube' && !ytJsApiEnabled;
    els.watchPartyPanel.classList.toggle('is-viewer', isViewerMode && !allowViewerYtFallback);
    els.btnVcWatchParty.classList.toggle('active', panelOpen);
    els.btnVcWatchParty.classList.toggle('is-live', active);
    els.vcWatchPartyDot.classList.toggle('hidden', !active);
    els.btnVcWatchParty.setAttribute('aria-expanded', String(panelOpen));

    els.wpTitle.textContent = active && title ? title : 'Assistir Juntos';
    els.wpRoleBadge.textContent = !controller && active ? `Controlado por ${launcherName}` : '';
    els.wpRoleBadge.classList.toggle('hidden', controller || !active);
    els.wpOwnerSetup.classList.toggle('hidden', !state.joined);
    els.btnWpSubmit.textContent = owner ? 'Abrir' : 'Pedir';
    els.btnWpPickFile.title = owner
      ? 'Escolher arquivo de vídeo local'
      : 'Enviar vídeo local para autorização do dono';
    els.btnWpEnd.classList.toggle('hidden', (!controller && !owner) || !active);

    // Interaction lock shield covers video & YouTube iframe 100% for anyone who did NOT launch it
    // (except Step-3 JS-API-disabled fallback where viewers must click YouTube's play button directly).
    els.wpViewerShield.classList.toggle('hidden', !isViewerMode || allowViewerYtFallback);
    els.wpIframe.tabIndex = isViewerMode && !allowViewerYtFallback ? -1 : 0;
    els.wpVideo.tabIndex = isViewerMode ? -1 : 0;

    els.wpControlsBar.classList.toggle('hidden', !showTransport);
    els.wpTransportGroup.classList.toggle('hidden', !controller);
    els.wpRateSelect.classList.toggle('hidden', !controller);

    els.btnWpPlayPause.disabled = !controller;
    els.btnWpBack10.disabled = !controller;
    els.btnWpFwd10.disabled = !controller;
    els.wpRateSelect.disabled = !controller;

    els.wpEmptyCopy.textContent = owner
      ? 'Envie um vídeo local ou cole um link do YouTube para assistir com a sala.'
      : 'Envie um vídeo local ou cole um link do YouTube — o dono da sala precisa autorizar para iniciar.';

    renderRequestBar();
    renderApprovalBanner();

    els.btnWpUnmuteOverlay.classList.toggle(
      'hidden',
      !autoplayForcedMuted || !active || !panelOpen
    );

    syncLocalAudioSettings();
    updateTimelineUi();
  }

  function setPanelOpen(open: boolean): void {
    const next = Boolean(open && state.joined);
    panelOpen = next;
    els.watchPartyPanel.classList.toggle('hidden', !next);
    syncBgCaptureKeepAlive();
    if (next) {
      ensureUiTickLoop();
      if (active) {
        if (sourceKind === 'local-file' || sourceKind === 'direct-url') {
          if (usingRemoteLiveStream && !isVideoController()) {
            beginSuppressMediaEvents(80);
            if (els.wpVideo.paused && els.wpVideo.srcObject) {
              playWithAutoplayFallback(els.wpVideo);
            }
            const hostId = launchedByPeerId || fileMeta?.ownerPeerId || '';
            if (els.wpVideo.videoWidth === 0 && hostId) {
              startRemoteVideoWatchdog(hostId, fileMeta?.id ?? null);
            }
          } else {
            applyMediaPlaybackState(true);
          }
        } else if (sourceKind === 'youtube' && !isVideoController() && ytReady) {
          applyMediaPlaybackState(true);
        }
      }
    } else {
      if (isWatchPartyFullscreen()) {
        exitWatchPartyFullscreen();
      }
      if (uiTickTimer) {
        clearInterval(uiTickTimer);
        uiTickTimer = null;
      }
    }
    renderUi();
    deps.onStageVisibilityChanged?.();
  }

  function togglePanel(): void {
    setPanelOpen(!panelOpen);
  }

  function resetRoom(): void {
    roomRevision += 1;
    activeSignPromise = null;
    resignPending = false;
    suppressMediaEvents = false;
    suppressYtHostUntil = 0;
    lastYtSeekEnforceAt = 0;
    ytAutoplayMutedAttempted = false;
    els.wpUrlInput.value = '';
    clearTimers();
    clearDirectStallTimer();
    if (isWatchPartyFullscreen()) {
      exitWatchPartyFullscreen();
    } else {
      clearFsIdleTimer();
    }
    localScrubSeq = 0;
    lastRemoteScrubSeq = 0;
    lastRemoteScrubBaseSeq = 0;
    stopOwnerLiveCapture();
    disposeOwnerAudioAndCaptureVideo();
    isBuffering = false;
    dragOverDepth = 0;
    els.watchPartyPanel.classList.remove('is-dragover');
    const prevFileId = fileMeta?.id ?? null;
    if (prevFileId) {
      releaseVideoSource(prevFileId);
    }
    active = false;
    sourceKind = 'none';
    title = '';
    sourceUrl = null;
    youtubeId = null;
    fileMeta = null;
    launchedByPeerId = null;
    remoteHostName = '';
    remoteDuration = 0;
    remoteHasLiveStream = null;
    paused = true;
    currentTime = 0;
    playbackRate = 1.0;
    updatedAt = 0;
    localAnchorMs = 0;
    isSeekingSlider = false;
    ytReady = false;
    ytRecoveryStep = 0;
    ytJsApiEnabled = true;
    activeYtEmbedOrigin = YOUTUBE_EMBED_ORIGIN;
    ytDuration = 0;
    ytLastKnownTime = 0;
    ytLastTimeAt = 0;
    ytPlayerState = -1;
    lastYtPaused = null;
    lastYtRate = null;
    localSeq = 0;
    lastRemoteSeq = 0;
    lastOwnerSeq = 0;
    lastOwnerOverrideAt = 0;
    ownerGrantSeq = 0;
    highestGrantSeq = 0;
    lastGrantIdSeen = null;
    lastGrantStateSeq = 0;
    activeGrant = null;
    cachedRemoteAuthorizedPacket = null;
    pendingOutgoingRequest = null;
    incomingRequests.clear();
    approvingRequestId = null;
    localScrubSeq = 0;
    lastRemoteScrubSeq = 0;
    lastRemoteScrubBaseSeq = 0;
    latestSignedState = null;
    renderRequestBar();
    renderApprovalBanner();
    loadedSourceKey = '';
    loadedFileId = null;
    usingRemoteLiveStream = false;
    remoteLiveStreams.clear();
    cachedFileBlobs.clear();
    revokeActiveObjectUrl();
    setAutoplayUnmutePrompt(false);
    els.wpLockToast.classList.add('hidden');
    els.wpVideo.classList.add('hidden');
    els.wpIframe.classList.add('hidden');
    els.wpEmpty.classList.remove('hidden');
    els.wpVideo.onloadedmetadata = null;
    els.wpVideo.oncanplay = null;
    els.wpVideo.pause();
    els.wpVideo.srcObject = null;
    els.wpVideo.removeAttribute('src');
    els.wpVideo.load();
    if (els.wpIframe.src && els.wpIframe.src !== 'about:blank') {
      els.wpIframe.src = 'about:blank';
    }
    hideProgressOverlay();
    setPanelOpen(false);
  }

  function bindEvents(): void {
    const on = <K extends keyof HTMLElementEventMap>(
      el: HTMLElement,
      type: K,
      fn: (ev: HTMLElementEventMap[K]) => void
    ): void => {
      el.addEventListener(type, fn);
      cleanups.push(() => el.removeEventListener(type, fn));
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('message', handleWindowMessage);
      cleanups.push(() => window.removeEventListener('message', handleWindowMessage));
    }

    bindYouTubeIframeLoad();
    cleanups.push(() => {
      if (ytIframeLoadCleanup) {
        ytIframeLoadCleanup();
        ytIframeLoadCleanup = null;
      }
    });

    on(els.btnVcWatchParty, 'click', () => togglePanel());
    on(els.btnWpMinimize, 'click', () => setPanelOpen(false));
    on(els.btnWpEnd, 'click', () => void stopWatchParty());
    on(els.btnWpRequestCancel, 'click', () => {
      cancelOutgoingRequest(true);
      toast('Pedido cancelado.', 'info', 1800);
    });
    on(els.btnWpApprovalAccept, 'click', () => {
      const pid = els.wpApprovalBanner.dataset.requesterPeerId ?? '';
      if (pid) void approveIncomingRequest(pid);
    });
    on(els.btnWpApprovalReject, 'click', () => {
      const pid = els.wpApprovalBanner.dataset.requesterPeerId ?? '';
      if (pid) rejectIncomingRequest(pid);
    });
    on(els.btnWpApprovalRejectX, 'click', () => {
      const pid = els.wpApprovalBanner.dataset.requesterPeerId ?? '';
      if (pid) rejectIncomingRequest(pid);
    });
    on(els.btnWpPickFile, 'click', () => {
      if (!state.joined) return;
      els.wpFileInput.click();
    });
    on(els.wpFileInput, 'change', () => {
      const f = els.wpFileInput.files?.[0];
      els.wpFileInput.value = '';
      if (f) {
        (document.activeElement as HTMLElement | null)?.blur?.();
        void startLocalVideoFile(f);
      }
    });
    on(els.btnWpMatchLocalFile, 'click', () => {
      els.wpMemberLocalFileInput.click();
    });
    on(els.wpMemberLocalFileInput, 'change', () => {
      const f = els.wpMemberLocalFileInput.files?.[0];
      els.wpMemberLocalFileInput.value = '';
      if (f && active && sourceKind === 'local-file' && fileMeta) {
        getFileTransfer().cancelTransfer(fileMeta.id);
        putCachedFileBlob(fileMeta.id, f);
        mountVideoBlob(fileMeta.id, f, false);
        toast('Vídeo sincronizado', 'ok', 2200);
      }
    });
    on(els.wpUrlForm, 'submit', (e) => {
      e.preventDefault();
      const raw = els.wpUrlInput.value.trim();
      if (!raw) return;
      void startUrlSource(raw).then((ok) => {
        if (ok && els.wpUrlInput.value.trim() === raw) {
          els.wpUrlInput.value = '';
          els.wpUrlInput.blur();
        }
      });
    });

    // Drag & drop local video onto Watch Party panel (Owner launches directly; members request Owner authorization)
    on(els.watchPartyPanel, 'dragenter', (e) => {
      if (!state.joined || !e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragOverDepth += 1;
      els.watchPartyPanel.classList.add('is-dragover');
    });
    on(els.watchPartyPanel, 'dragover', (e) => {
      if (!state.joined || !e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      els.watchPartyPanel.classList.add('is-dragover');
    });
    on(els.watchPartyPanel, 'dragleave', () => {
      dragOverDepth = Math.max(0, dragOverDepth - 1);
      if (dragOverDepth === 0) {
        els.watchPartyPanel.classList.remove('is-dragover');
      }
    });
    on(els.watchPartyPanel, 'drop', (e) => {
      dragOverDepth = 0;
      els.watchPartyPanel.classList.remove('is-dragover');
      if (!state.joined) return;
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      e.preventDefault();
      void startLocalVideoFile(f);
    });

    // Viewer full-stage interaction lock shield: blocks clicks, drags, wheel & contextmenu on video/YouTube
    const blockViewerStageAction = (e: Event): void => {
      if (isVideoController()) return;
      e.preventDefault();
      e.stopPropagation();
      flashViewerLockHint();
    };
    on(els.wpViewerShield, 'click', blockViewerStageAction);
    on(els.wpViewerShield, 'dblclick', blockViewerStageAction);
    on(els.wpViewerShield, 'contextmenu', blockViewerStageAction);

    // One-click local unmute pill when browser autoplay policy forced mute
    on(els.btnWpUnmuteOverlay, 'click', (e) => {
      e.stopPropagation();
      localMuted = false;
      saveStorage(WP_MUTED_STORAGE_KEY, '0');
      if (localVolume <= 0) {
        localVolume = 0.85;
        saveStorage(WP_VOL_STORAGE_KEY, String(localVolume));
      }
      setAutoplayUnmutePrompt(false);
      syncLocalAudioSettings();
      if (sourceKind === 'youtube' && !paused) {
        postYouTubeCommand('playVideo');
      } else if (!paused && els.wpVideo.paused && (els.wpVideo.src || els.wpVideo.srcObject)) {
        els.wpVideo.play().catch(() => {});
      }
    });

    // Owner transport controls
    on(els.btnWpPlayPause, 'click', () => void togglePlayPause());
    on(els.btnWpBack10, 'click', () => {
      if (!isVideoController() || !active) return;
      void seekToSeconds(Math.max(0, getLivePlaybackTime(Date.now()) - 10));
    });
    on(els.btnWpFwd10, 'click', () => {
      if (!isVideoController() || !active) return;
      void seekToSeconds(getLivePlaybackTime(Date.now()) + 10);
    });
    on(els.wpSeek, 'pointerdown', () => {
      if (!isVideoController()) return;
      isSeekingSlider = true;
    });
    const releaseSeekSlider = (): void => {
      isSeekingSlider = false;
    };
    on(els.wpSeek, 'pointerup', releaseSeekSlider);
    on(els.wpSeek, 'pointercancel', releaseSeekSlider);
    on(els.wpSeek, 'blur', releaseSeekSlider);
    on(els.wpSeek, 'input', () => {
      if (!isVideoController()) return;
      const dur = getEffectiveDuration();
      const pct = Number(els.wpSeek.value) / 1000;
      els.wpSeek.style.setProperty('--range-pct', `${(pct * 100).toFixed(1)}%`);
      if (dur > 0) {
        const targetSec = Math.max(0, Math.min(dur, pct * dur));
        els.wpTimeCur.textContent = formatPlaybackTime(targetSec);
        const nowPerf = performance.now();
        if (nowPerf - lastLiveScrubBroadcastAt >= WP_SCRUB_LIVE_THROTTLE_MS) {
          lastLiveScrubBroadcastAt = nowPerf;
          const rtc = getRtc();
          if (rtc) {
            const payload = {
              type: 'wp-scrub-live',
              targetSec: Math.round(targetSec * 1000) / 1000,
              scrubSeq: ++localScrubSeq,
              baseSeq: localSeq,
            };
            if (typeof rtc.broadcastRealtime === 'function') {
              rtc.broadcastRealtime(payload);
            } else {
              rtc.broadcast(payload);
            }
          }
          if (sourceKind === 'local-file' || sourceKind === 'direct-url') {
            const vid = getActiveVideoEl();
            if (vid.readyState >= 1) {
              beginSuppressMediaEvents(90);
              vid.currentTime = targetSec;
            }
          }
        }
      }
    });
    on(els.wpSeek, 'change', () => {
      isSeekingSlider = false;
      if (!isVideoController()) return;
      const dur = getEffectiveDuration();
      if (dur > 0) {
        const targetSec = (Number(els.wpSeek.value) / 1000) * dur;
        void seekToSeconds(targetSec);
      }
    });
    on(els.wpRateSelect, 'change', () => {
      if (!isVideoController()) return;
      const rate = Number(els.wpRateSelect.value);
      if (Number.isFinite(rate)) void setPlaybackRate(rate);
    });

    // HTML5 <video> interaction: Owner toggles play/pause; Viewers are hard-locked & anti-tampered!
    on(els.wpVideo, 'contextmenu', (e) => {
      if (!isVideoController()) {
        e.preventDefault();
        flashViewerLockHint();
      }
    });
    on(els.wpVideo, 'click', () => {
      if (isVideoController() && active) {
        void togglePlayPause();
      } else if (!isVideoController() && active) {
        flashViewerLockHint();
      }
    });
    on(els.wpVideo, 'dblclick', () => {
      if (active) {
        toggleFullscreen();
      }
    });
    const scheduleDirectUrlStallRecovery = (): void => {
      if (!active || usingRemoteLiveStream || sourceKind !== 'direct-url' || paused || directStallTimer) {
        return;
      }
      directStallTimer = setTimeout(() => {
        directStallTimer = null;
        if (isDestroyed() || !active || usingRemoteLiveStream || sourceKind !== 'direct-url' || paused) {
          return;
        }
        if (els.wpVideo.readyState < 3 && els.wpVideo.getAttribute('src')) {
          const resumeAt = getLivePlaybackTime(Date.now());
          beginSuppressMediaEvents(120);
          try {
            els.wpVideo.load();
            if (resumeAt > 0.2) els.wpVideo.currentTime = resumeAt;
            playWithAutoplayFallback(els.wpVideo);
          } catch {
            // ignore transient reload failure
          }
        }
      }, 4200);
    };
    on(els.wpVideo, 'waiting', () => {
      if (!active) return;
      isBuffering = true;
      scheduleDirectUrlStallRecovery();
      updateTimelineUi();
    });
    on(els.wpVideo, 'stalled', () => {
      if (!active || usingRemoteLiveStream) return;
      isBuffering = true;
      scheduleDirectUrlStallRecovery();
      updateTimelineUi();
    });
    on(els.wpVideo, 'playing', () => {
      if (!active) return;
      clearDirectStallTimer();
      const wasBuffering = isBuffering;
      isBuffering = false;
      updateTimelineUi();
      if (wasBuffering && !isVideoController() && !usingRemoteLiveStream) {
        applyMediaPlaybackState(false);
      }
    });
    on(els.wpVideo, 'canplay', () => {
      clearDirectStallTimer();
      if (isBuffering) {
        isBuffering = false;
        updateTimelineUi();
      }
    });
    const enforceViewerVideoLock = (): void => {
      if (isVideoController() || !active || suppressMediaEvents) return;
      applyMediaPlaybackState(true);
    };
    on(els.wpVideo, 'pause', enforceViewerVideoLock);
    on(els.wpVideo, 'play', enforceViewerVideoLock);
    on(els.wpVideo, 'seeking', enforceViewerVideoLock);
    on(els.wpVideo, 'ratechange', enforceViewerVideoLock);

    on(els.wpVideo, 'ended', () => {
      if (isVideoController() && active && !suppressMediaEvents) {
        paused = true;
        currentTime = Number.isFinite(els.wpVideo.duration) && els.wpVideo.duration > 0
          ? els.wpVideo.duration
          : currentTime;
        updatedAt = Date.now();
        localAnchorMs = updatedAt;
        updateTimelineUi();
        void signAndBroadcastState();
      }
    });
    on(els.wpVideo, 'error', () => {
      if (!active || usingRemoteLiveStream || !els.wpVideo.getAttribute('src')) return;
      if (sourceKind === 'direct-url') {
        toast(
          'Não foi possível reproduzir este link de vídeo (bloqueio CORS, formato incompatível ou link expirado).',
          'warn',
          4500
        );
      }
    });

    // Independent local volume / mute / fullscreen for EVERY participant
    on(els.btnWpMute, 'click', () => {
      if (autoplayForcedMuted) {
        localMuted = false;
        setAutoplayUnmutePrompt(false);
      } else {
        localMuted = !localMuted;
      }
      saveStorage(WP_MUTED_STORAGE_KEY, localMuted ? '1' : '0');
      syncLocalAudioSettings();
    });
    on(els.wpVolume, 'input', () => {
      const val = Number(els.wpVolume.value);
      if (!Number.isFinite(val)) return;
      localVolume = Math.max(0, Math.min(1, val / 100));
      if (localVolume > 0 && (localMuted || autoplayForcedMuted)) {
        localMuted = false;
        setAutoplayUnmutePrompt(false);
        saveStorage(WP_MUTED_STORAGE_KEY, '0');
      }
      scheduleSaveStorage(WP_VOL_STORAGE_KEY, String(localVolume));
      syncLocalAudioSettings();
    });
    on(els.wpVolume, 'change', () => {
      flushScheduledStorage(WP_VOL_STORAGE_KEY);
    });
    on(els.btnWpFullscreen, 'click', () => toggleFullscreen());

    // Cinema Fullscreen auto-hide & dynamic Enter/Exit icon sync
    on(els.watchPartyPanel, 'pointermove', () => scheduleFsAutoHide());
    on(els.watchPartyPanel, 'pointerdown', () => scheduleFsAutoHide());
    if (typeof document !== 'undefined') {
      const onFsChange = (): void => syncFullscreenButtonUi();
      document.addEventListener('fullscreenchange', onFsChange);
      cleanups.push(() => document.removeEventListener('fullscreenchange', onFsChange));

      // Wake capture & remote decoder immediately after window restore / alt-tab / monitor wake
      const onVisibilityWake = (): void => {
        if (document.hidden || isDestroyed() || !active) return;
        if (isVideoController() && sourceKind === 'local-file') {
          if (ownerAudioCtx && ownerAudioCtx.state === 'suspended') {
            void ownerAudioCtx.resume().catch(() => {});
          }
          runOwnerCaptureHealthCheck();
          pumpOwnerLiveFrameBurst();
        } else if (!isVideoController() && sourceKind === 'local-file' && usingRemoteLiveStream && !paused) {
          viewerStallStrikes = 0;
          if (els.wpVideo.paused && els.wpVideo.srcObject) {
            playWithAutoplayFallback(els.wpVideo);
          }
          const hostId = launchedByPeerId || fileMeta?.ownerPeerId || '';
          if (hostId && (els.wpVideo.videoWidth === 0 || els.wpVideo.readyState < 2)) {
            getRtc()?.requestRemoteWatchPartyStream?.(hostId);
            rebindViewerLiveVideoSurface(hostId);
          }
        }
      };
      document.addEventListener('visibilitychange', onVisibilityWake);
      cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityWake));
    }

    // Pro Cinema Keyboard Shortcuts while Watch Party is open & active (zero input/modal interference)
    if (typeof window !== 'undefined') {
      const isEditableOrOverlay = (el: HTMLElement | null): boolean => {
        if (!el) return false;
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return true;
        if (el.isContentEditable) return true;
        if (
          el.closest(
            '.sb-panel, .modal-backdrop, .notepad-panel, .chat-stage, .wb-panel, .room-approvals-panel, .members-sidebar'
          )
        ) {
          return true;
        }
        return false;
      };
      const isModalOpen = (): boolean =>
        !els.modalSettings.classList.contains('hidden') ||
        !els.modalDiag.classList.contains('hidden') ||
        !els.modalScreen.classList.contains('hidden') ||
        !els.modalLightbox.classList.contains('hidden') ||
        Boolean(els.soundboardPanel && !els.soundboardPanel.classList.contains('hidden')) ||
        Boolean(typeof document !== 'undefined' && document.querySelector('.room-approvals-panel:not(.hidden)'));

      const onWatchPartyKeyDown = (e: KeyboardEvent): void => {
        if (e.key === 'Escape' && isWatchPartyFullscreen()) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          exitWatchPartyFullscreen();
          return;
        }
        if (!panelOpen || !active || e.ctrlKey || e.metaKey || e.altKey || isModalOpen()) return;
        if (isEditableOrOverlay(e.target as HTMLElement | null)) return;
        const key = e.key.toLowerCase();

        // Personal controls available to EVERYONE (Owner + Viewers)
        if (key === 'm') {
          e.preventDefault();
          if (autoplayForcedMuted) {
            localMuted = false;
            setAutoplayUnmutePrompt(false);
          } else {
            localMuted = !localMuted;
          }
          saveStorage(WP_MUTED_STORAGE_KEY, localMuted ? '1' : '0');
          syncLocalAudioSettings();
          scheduleFsAutoHide();
          return;
        }
        if (key === 'f') {
          e.preventDefault();
          toggleFullscreen();
          return;
        }
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          const delta = e.key === 'ArrowUp' ? 0.05 : -0.05;
          localVolume = Math.max(0, Math.min(1, Math.round((localVolume + delta) * 100) / 100));
          if (localVolume > 0 && localMuted) {
            localMuted = false;
            saveStorage(WP_MUTED_STORAGE_KEY, '0');
          }
          saveStorage(WP_VOL_STORAGE_KEY, String(localVolume));
          syncLocalAudioSettings();
          scheduleFsAutoHide();
          return;
        }

        // Transport controls strictly for Owner / Video Controller
        if (!isVideoController()) return;
        if (e.code === 'Space' || key === 'k') {
          e.preventDefault();
          void togglePlayPause();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          void seekToSeconds(Math.max(0, getLivePlaybackTime(Date.now()) - 5));
          scheduleFsAutoHide();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          void seekToSeconds(getLivePlaybackTime(Date.now()) + 5);
          scheduleFsAutoHide();
        } else if (key === 'j') {
          e.preventDefault();
          void seekToSeconds(Math.max(0, getLivePlaybackTime(Date.now()) - 10));
          scheduleFsAutoHide();
        } else if (key === 'l') {
          e.preventDefault();
          void seekToSeconds(getLivePlaybackTime(Date.now()) + 10);
          scheduleFsAutoHide();
        } else if (/^[0-9]$/.test(e.key)) {
          const dur = getEffectiveDuration();
          if (dur > 0) {
            e.preventDefault();
            void seekToSeconds((Number(e.key) / 10) * dur);
            scheduleFsAutoHide();
          }
        }
      };
      // Use capture phase so lazy-loaded Watch Party still intercepts Escape-to-exit-fullscreen
      // strictly BEFORE app-controller's bubble-phase Escape-to-close-panel handler!
      window.addEventListener('keydown', onWatchPartyKeyDown, true);
      cleanups.push(() => window.removeEventListener('keydown', onWatchPartyKeyDown, true));
    }
  }

  bindEvents();
  renderUi();

  function destroy(): void {
    flushScheduledStorage(WP_VOL_STORAGE_KEY);
    resetRoom();
    ownerCaptureCanvas = null;
    ownerCaptureCtx = null;
    disposeOwnerAudioAndCaptureVideo();
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    cleanups.length = 0;
  }

  return {
    isActive,
    isOpen,
    isVideoController,
    getLaunchedByPeerId: () => launchedByPeerId,
    setPanelOpen,
    togglePanel,
    startLocalVideoFile,
    startUrlSource,
    togglePlayPause,
    seekToSeconds,
    setPlaybackRate,
    stopWatchParty,
    syncLocalAudioSettings,
    syncLiveStreamToRtc,
    handleP2PMessage,
    handleRemoteLiveStream,
    handleStreamRequestedByPeer,
    handleFileTransferUpdate,
    handleFilePreviewReady,
    handlePeerConnected,
    handlePeerDisconnected,
    handleOwnerChanged,
    refreshPermissionsUi: renderUi,
    resetRoom,
    destroy,
  };
}

export type WatchPartyController = ReturnType<typeof createWatchPartyController>;
