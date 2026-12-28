// Media preview LRU cache, Native IPC staging, Lightbox (Image/Video), and Rust Media Foundation Canvas Player.
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  FileTransferManager,
  RTCMesh,
  classifyChatMediaKind,
  getBrowserPlayableVideoMimeCandidates,
  inferMediaMimeFromFilename,
  needsNativeDesktopImageDecode,
  needsNativeDesktopTranscode,
} from '@ridisc/core';
import type { NativeMediaServerInfo, PlatformBridge } from '@ridisc/platform';
import type { ChatFileMeta } from '@ridisc/protocol';
import type { createModalFocusTrap } from './storage-device.js';
import type {
  AppElements,
  AppState,
  CachedMediaPreview,
  ToastFn,
} from './app-dom-state.js';

export const AUTO_MEDIA_PREVIEW_MAX_BYTES = 50 * 1024 * 1024; // Auto-load inline media up to 50 MB
const MAX_MEDIA_PREVIEW_ENTRIES = 16;
const MAX_MEDIA_PREVIEW_BYTES = 48 * 1024 * 1024;
const NATIVE_IPC_STAGE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB chunks over Tauri IPC

export interface MediaLightboxControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  els: AppElements;
  modalFocusTrap: ReturnType<typeof createModalFocusTrap>;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getFileTransfer: () => FileTransferManager;
  renderChatMessages: (opts?: { stickBottom?: boolean; forceScroll?: boolean }) => void;
  applySinkIdToElement: (el: HTMLMediaElement, deviceId: string) => Promise<boolean | void>;
}

export function createMediaLightboxController(deps: MediaLightboxControllerDeps) {
  const {
    bridge,
    state,
    els,
    modalFocusTrap,
    toast,
    isDestroyed,
    getRtc,
    getFileTransfer,
    renderChatMessages,
    applySinkIdToElement,
  } = deps;

  const mediaPreviewCache = new Map<string, CachedMediaPreview>();
  let mediaPreviewCacheBytes = 0;
  const pendingAutoMediaPreviews = new Map<string, ChatFileMeta>();
  const openLightboxOnPreviewReady = new Set<string>();
  let previewRoomRevision = 0;
  let pendingOpenContext: { room: string | null; channel: string; dm: string | null } | null = null;
  let activeLightboxDownload: { fileId: string | null; url: string; name: string } | null = null;
  let nativeMediaServerInfoCache: NativeMediaServerInfo | null = null;
  let nativeMediaServerInfoPromise: Promise<NativeMediaServerInfo | null> | null = null;
  let lightboxSessionSeq = 0;
  let lightboxCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  let lightboxExtraCleanup: (() => void) | null = null;
  const lightboxTempBlobUrls: string[] = [];

  // Desktop (.exe) treats videos like any downloadable file (download button only),
  // while Web keeps full inline video previews & Lightbox playback.
  const treatVideosAsDownloadFiles = bridge.platform === 'desktop';

  function classifyPlatformChatMediaKind(
    name?: string | null,
    mime?: string | null
  ): 'image' | 'video' | 'file' {
    const kind = classifyChatMediaKind(name ?? undefined, mime ?? undefined);
    return treatVideosAsDownloadFiles && kind === 'video' ? 'file' : kind;
  }

  function hasNativeDesktopMediaIpc(): boolean {
    return typeof bridge.stageNativeMediaChunk === 'function';
  }

  function toSafeNativeMediaId(rawId: string): string {
    const clean = rawId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 88);
    return clean || 'media_item';
  }

  async function blobSliceToBase64(slice: Blob): Promise<string> {
    const ab = await slice.arrayBuffer();
    const bytes = new Uint8Array(ab);
    const step = 0x8000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.length; i += step) {
      parts.push(String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step))));
    }
    return btoa(parts.join(''));
  }

  async function stageBlobViaNativeIpc(
    mediaId: string,
    name: string,
    mime: string,
    blob: Blob,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (typeof bridge.stageNativeMediaChunk !== 'function') return false;
    const revision = previewRoomRevision;
    const stale = () => isDestroyed() || revision !== previewRoomRevision || !isCurrent();
    const safeId = toSafeNativeMediaId(mediaId);
    const total = blob.size;
    if (total <= 0) return false;
    let offset = 0;
    while (offset < total) {
      if (stale()) return false;
      const end = Math.min(total, offset + NATIVE_IPC_STAGE_CHUNK_BYTES);
      const dataB64 = await blobSliceToBase64(blob.slice(offset, end));
      if (stale()) return false;
      await bridge.stageNativeMediaChunk({
        mediaId: safeId,
        name,
        mime,
        append: offset > 0,
        finalize: end >= total,
        dataB64,
      });
      offset = end;
    }
    return !stale();
  }

  function revokeEntryOwnedUrls(entry: CachedMediaPreview): void {
    getFileTransfer().releasePreview?.(entry.fileId);
    try {
      URL.revokeObjectURL(entry.blobUrl);
    } catch {
      // ignore
    }
    if (entry.ownedObjectUrls) {
      while (entry.ownedObjectUrls.length > 0) {
        const u = entry.ownedObjectUrls.pop();
        if (u) {
          try {
            URL.revokeObjectURL(u);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  async function getNativeMediaServerInfoOnce(): Promise<NativeMediaServerInfo | null> {
    if (nativeMediaServerInfoCache) return nativeMediaServerInfoCache;
    if (typeof bridge.getNativeMediaServerInfo !== 'function') return null;
    if (!nativeMediaServerInfoPromise) {
      nativeMediaServerInfoPromise = bridge
        .getNativeMediaServerInfo()
        .then((info) => {
          nativeMediaServerInfoCache = info;
          return info;
        })
        .catch(() => {
          nativeMediaServerInfoPromise = null;
          return null;
        });
    }
    return nativeMediaServerInfoPromise;
  }

  function buildNativeMediaUploadUrl(
    info: NativeMediaServerInfo,
    id: string,
    name: string,
    mime: string
  ): string {
    return `${info.baseUrl}/upload?id=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}&token=${encodeURIComponent(info.token)}`;
  }

  async function ensureNativeMediaUploaded(entry: CachedMediaPreview): Promise<boolean> {
    const isCurrent = () => !isDestroyed() && mediaPreviewCache.get(entry.fileId) === entry;
    if (!isCurrent()) return false;
    // During native decoding the ID is already known but the resulting PNG isn't ready.
    if (entry.nativeUploadPromise) return entry.nativeUploadPromise;
    if (entry.nativeMediaId) {
      return true;
    }
    if (entry.nativeMediaUrl && entry.nativeTranscodeUrl && entry.nativeImageUrl) {
      return true;
    }
    const canIpc = hasNativeDesktopMediaIpc();
    const canHttp = typeof bridge.getNativeMediaServerInfo === 'function';
    if (!canIpc && !canHttp) {
      return false;
    }
    const uploadPromise = (async (): Promise<boolean> => {
      try {
        const safeId = toSafeNativeMediaId(entry.fileId);

        // Primary Desktop (.exe) path: 100% Pure Tauri Binary IPC (zero localhost HTTP/CORS/PNA!)
        if (canIpc) {
          const staged = await stageBlobViaNativeIpc(safeId, entry.name, entry.mime, entry.blob, isCurrent);
          if (!staged || !isCurrent()) return false;
          entry.nativeMediaId = safeId;

          const prevUrl = entry.url;
          if (entry.kind === 'video' && typeof bridge.getNativeVideoThumb === 'function') {
            try {
              const jpgAb = await bridge.getNativeVideoThumb(safeId);
              if (
                !isDestroyed() &&
                mediaPreviewCache.get(entry.fileId) === entry &&
                jpgAb &&
                jpgAb.byteLength > 0
              ) {
                const rawThumbUrl = URL.createObjectURL(new Blob([jpgAb], { type: 'image/jpeg' }));
                if (!entry.ownedObjectUrls) entry.ownedObjectUrls = [];
                entry.ownedObjectUrls.push(rawThumbUrl);
                const taggedThumbUrl = `${rawThumbUrl}#ridisc-thumb`;
                entry.nativeThumbUrl = taggedThumbUrl;
                entry.url = taggedThumbUrl;
              }
            } catch {
              // Video thumbnail optional — Lightbox IPC playback still works
            }
          } else if (
            entry.kind === 'image' &&
            needsNativeDesktopImageDecode(entry.name, entry.mime) &&
            typeof bridge.decodeNativeImagePng === 'function'
          ) {
            try {
              const pngAb = await bridge.decodeNativeImagePng(safeId);
              if (
                !isDestroyed() &&
                mediaPreviewCache.get(entry.fileId) === entry &&
                pngAb &&
                pngAb.byteLength > 0
              ) {
                const pngUrl = URL.createObjectURL(new Blob([pngAb], { type: 'image/png' }));
                if (!entry.ownedObjectUrls) entry.ownedObjectUrls = [];
                entry.ownedObjectUrls.push(pngUrl);
                entry.nativeImageUrl = pngUrl;
                entry.url = pngUrl;
              }
            } catch {
              // ignore WIC error — caller can still fallback
            }
          }

          if (!isDestroyed() && entry.url !== prevUrl && mediaPreviewCache.get(entry.fileId) === entry) {
            renderChatMessages({ stickBottom: false });
          }
          return true;
        }

        // Secondary HTTP fallback (for harnesses/environments exposing only getNativeMediaServerInfo)
        const info = await getNativeMediaServerInfoOnce();
        if (!info || !isCurrent()) return false;
        const uploadUrl = buildNativeMediaUploadUrl(info, safeId, entry.name, entry.mime);
        const resp = await fetch(uploadUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: entry.blob,
        });
        if (!resp.ok || !isCurrent()) return false;
        const data = (await resp.json()) as {
          mediaUrl?: string;
          transcodeUrl?: string;
          imageUrl?: string;
          thumbUrl?: string;
          vmetaUrl?: string;
          vaudioUrl?: string;
          vstreamUrl?: string;
        };
        if (!isCurrent() || !data.mediaUrl || !data.transcodeUrl || !data.imageUrl) return false;
        entry.nativeMediaId = safeId;
        entry.nativeMediaUrl = data.mediaUrl;
        entry.nativeTranscodeUrl = data.transcodeUrl;
        entry.nativeImageUrl = data.imageUrl;
        entry.nativeThumbUrl = data.thumbUrl;
        entry.nativeVmetaUrl = data.vmetaUrl;
        entry.nativeVaudioUrl = data.vaudioUrl;
        entry.nativeVstreamUrl = data.vstreamUrl;

        const prevUrl = entry.url;
        if (entry.kind === 'video') {
          if (data.thumbUrl) {
            entry.url = data.thumbUrl;
          } else if (!needsNativeDesktopTranscode(entry.name, entry.mime)) {
            entry.url = data.mediaUrl;
          }
        } else if (needsNativeDesktopImageDecode(entry.name, entry.mime)) {
          entry.url = data.imageUrl;
        }
        if (!isDestroyed() && entry.url !== prevUrl && mediaPreviewCache.get(entry.fileId) === entry) {
          renderChatMessages({ stickBottom: false });
        }
        return true;
      } catch {
        return false;
      } finally {
        entry.nativeUploadPromise = null;
      }
    })();
    entry.nativeUploadPromise = uploadPromise;
    return uploadPromise;
  }

  function trimMediaPreviewCache(newest?: string): void {
    // Never revoke the source of a visible video or the file being opened.
    let evicted = false;
    for (const [id, entry] of mediaPreviewCache) {
      if (mediaPreviewCache.size <= MAX_MEDIA_PREVIEW_ENTRIES &&
        (mediaPreviewCache.size <= 1 || mediaPreviewCacheBytes <= MAX_MEDIA_PREVIEW_BYTES)) break;
      if (id === activeLightboxDownload?.fileId || id === newest) continue;
      mediaPreviewCache.delete(id);
      mediaPreviewCacheBytes = Math.max(0, mediaPreviewCacheBytes - entry.size);
      revokeEntryOwnedUrls(entry);
      evicted = true;
    }
    // VID-10: Re-render chat whenever preview blob URLs are evicted so dead blob: URLs never stay in DOM
    if (evicted && !isDestroyed()) {
      queueMicrotask(() => {
        if (!isDestroyed()) {
          renderChatMessages({ stickBottom: false });
        }
      });
    }
  }

  // VID-UPG-05: Extract a lightweight <=320px JPEG poster frame for Web chat video cards so
  // chat DOM renders crisp <img> thumbnails instead of holding live <video> hardware decoders.
  function generateLightweightVideoPoster(entry: CachedMediaPreview): void {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
    if (!entry.blobUrl || entry.kind !== 'video') return;
    const rev = previewRoomRevision;
    const probe = document.createElement('video');
    probe.muted = true;
    probe.playsInline = true;
    probe.preload = 'metadata';
    let done = false;
    const cleanup = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      probe.onloadeddata = null;
      probe.onseeked = null;
      probe.onerror = null;
      try {
        probe.pause();
        probe.removeAttribute('src');
        probe.load();
      } catch {
        // ignore
      }
    };
    const captureFrame = (): void => {
      if (done || isDestroyed() || rev !== previewRoomRevision || mediaPreviewCache.get(entry.fileId) !== entry) {
        cleanup();
        return;
      }
      const vw = probe.videoWidth || 0;
      const vh = probe.videoHeight || 0;
      if (vw <= 0 || vh <= 0) {
        cleanup();
        return;
      }
      try {
        const scale = Math.min(1, 320 / Math.max(vw, vh));
        const cw = Math.max(16, Math.round(vw * scale));
        const ch = Math.max(16, Math.round(vh * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        try {
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(probe, 0, 0, cw, ch);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
            if (dataUrl && dataUrl.startsWith('data:image/')) {
              entry.url = dataUrl;
              renderChatMessages({ stickBottom: false });
            }
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } catch {
        // ignore tainted/unsupported canvas readback
      } finally {
        cleanup();
      }
    };
    const timer = setTimeout(cleanup, 4000);
    probe.onerror = cleanup;
    probe.onseeked = captureFrame;
    probe.onloadeddata = () => {
      if (done) return;
      if (Number.isFinite(probe.duration) && probe.duration > 0.25) {
        try {
          probe.currentTime = Math.min(0.15, probe.duration * 0.1);
          return;
        } catch {
          // fall through to immediate capture
        }
      }
      captureFrame();
    };
    probe.src = entry.blobUrl;
  }

  function registerMediaPreviewBlob(
    fileId: string,
    blob: Blob,
    meta: { name: string; mime?: string | null }
  ): CachedMediaPreview | null {
    const kind = classifyPlatformChatMediaKind(meta.name, meta.mime || blob.type);
    if (kind !== 'image' && kind !== 'video') return null;

    const existing = mediaPreviewCache.get(fileId);
    if (existing) {
      mediaPreviewCache.delete(fileId);
      mediaPreviewCache.set(fileId, existing);
      return existing;
    }

    const rawMime = inferMediaMimeFromFilename(meta.name, meta.mime || blob.type);
    const preferredMime =
      kind === 'video'
        ? getBrowserPlayableVideoMimeCandidates(meta.name, rawMime)[0] || rawMime
        : rawMime;
    const typedBlob =
      preferredMime && blob.type !== preferredMime
        ? new Blob([blob], { type: preferredMime })
        : blob.type && blob.type !== 'application/octet-stream'
          ? blob
          : new Blob([blob], { type: rawMime });
    const blobUrl = URL.createObjectURL(typedBlob);
    const entry: CachedMediaPreview = {
      fileId,
      url: blobUrl,
      blobUrl,
      blob: typedBlob,
      size: typedBlob.size || 0,
      mime: rawMime,
      name: meta.name || 'midia',
      kind,
    };
    mediaPreviewCache.set(fileId, entry);
    mediaPreviewCacheBytes += entry.size;

    trimMediaPreviewCache(fileId);

    // On Windows Desktop (.exe), immediately stage videos and WIC-needed images via pure Tauri IPC
    // so chat thumbnails & Lightbox playback work 100% natively with zero WebView2 codec or HTTP/PNA failure.
    if (
      (hasNativeDesktopMediaIpc() || typeof bridge.getNativeMediaServerInfo === 'function') &&
      (kind === 'video' || needsNativeDesktopImageDecode(entry.name, entry.mime))
    ) {
      void ensureNativeMediaUploaded(entry);
    } else if (kind === 'video' && !treatVideosAsDownloadFiles) {
      generateLightweightVideoPoster(entry);
    }

    return entry;
  }

  function trimIdleMediaPreviews(maxBytes = 8 * 1024 * 1024): void {
    const activeId = activeLightboxDownload?.fileId ?? null;
    while (mediaPreviewCacheBytes > maxBytes && mediaPreviewCache.size > 0) {
      let evictKey: string | null = null;
      for (const k of mediaPreviewCache.keys()) {
        if (k !== activeId) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) break;
      const victim = mediaPreviewCache.get(evictKey);
      mediaPreviewCache.delete(evictKey);
      if (victim) {
        mediaPreviewCacheBytes = Math.max(0, mediaPreviewCacheBytes - (victim.size || 0));
        revokeEntryOwnedUrls(victim);
      }
    }
  }

  function clearAllMediaPreviewUrls(): void {
    previewRoomRevision++;
    if (activeLightboxDownload) closeLightbox();
    for (const entry of mediaPreviewCache.values()) {
      revokeEntryOwnedUrls(entry);
    }
    mediaPreviewCache.clear();
    mediaPreviewCacheBytes = 0;
    pendingAutoMediaPreviews.clear();
    openLightboxOnPreviewReady.clear();
    pendingOpenContext = null;
  }

  function triggerDirectDownloadFromUrl(url: string, filename: string): void {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'midia';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function findChatFileMetaById(fileId: string): ChatFileMeta | null {
    for (const m of state.messages.values()) {
      if (m.file?.id === fileId) return m.file;
    }
    return null;
  }

  function saveMediaOrFileById(fileId: string): void {
    const cached = mediaPreviewCache.get(fileId);
    if (cached) {
      triggerDirectDownloadFromUrl(cached.blobUrl || cached.url, cached.name);
      return;
    }
    const meta = findChatFileMetaById(fileId);
    if (meta) {
      void getFileTransfer().startDownload(meta, { mode: 'save' });
    }
  }

  function requestMediaPreview(
    fileMeta: ChatFileMeta,
    { openOnReady = false, silent = false }: { openOnReady?: boolean; silent?: boolean } = {}
  ): void {
    if (!fileMeta || !fileMeta.id) return;
    if (openOnReady) {
      // Only the user's most recent selection may open a modal.
      openLightboxOnPreviewReady.clear();
      pendingOpenContext = null;
    }
    if (classifyPlatformChatMediaKind(fileMeta.name, fileMeta.mime) === 'file') {
      if (openOnReady) {
        saveMediaOrFileById(fileMeta.id);
      }
      return;
    }
    const cached = mediaPreviewCache.get(fileMeta.id);
    if (cached) {
      if (openOnReady) {
        if (cached.kind === 'video') {
          openVideoLightbox(cached.url, cached.name, cached.fileId);
        } else {
          openImageLightbox(cached.url, cached.name, cached.fileId);
        }
      }
      return;
    }

    const fileTransfer = getFileTransfer();
    const localFile = fileTransfer.getLocalFile(fileMeta.id);
    if (localFile) {
      const entry = registerMediaPreviewBlob(fileMeta.id, localFile, fileMeta);
      renderChatMessages({ stickBottom: false });
      if (entry && openOnReady) {
        if (entry.kind === 'video') {
          openVideoLightbox(entry.url, entry.name, entry.fileId);
        } else {
          openImageLightbox(entry.url, entry.name, entry.fileId);
        }
      }
      return;
    }

    if (openOnReady) {
      openLightboxOnPreviewReady.add(fileMeta.id);
      pendingOpenContext = {
        room: state.activeCommunityId, channel: state.activeTextChannel, dm: state.activeDmPeerId,
      };
    }

    const rtc = getRtc();
    const peerEntry = rtc?.peers.get(fileMeta.ownerPeerId);
    const peerReady = peerEntry?.dc?.readyState === 'open';

    if (!peerReady) {
      if (!openOnReady) {
        if (pendingAutoMediaPreviews.size >= 16) {
          const oldest = pendingAutoMediaPreviews.keys().next().value;
          if (oldest !== undefined) pendingAutoMediaPreviews.delete(oldest);
        }
        pendingAutoMediaPreviews.set(fileMeta.id, fileMeta);
        return;
      }
      if (!rtc || !rtc.peers.has(fileMeta.ownerPeerId)) {
        openLightboxOnPreviewReady.delete(fileMeta.id);
        if (!silent) {
          toast('O remetente desta mídia não está conectado no momento.', 'warn', 4000);
        }
        return;
      }
    }

    pendingAutoMediaPreviews.delete(fileMeta.id);
    void fileTransfer.startDownload(fileMeta, { mode: 'preview', silent, backgroundPreview: !openOnReady });
  }

  function flushPendingAutoMediaPreviews(peerId: string): void {
    if (pendingAutoMediaPreviews.size === 0) return;
    // ICE can be connected before the control channel is ready to carry file-req.
    if (getRtc()?.peers.get(peerId)?.dc?.readyState !== 'open') return;
    const fileTransfer = getFileTransfer();
    for (const [fid, meta] of Array.from(pendingAutoMediaPreviews.entries())) {
      if (meta.ownerPeerId !== peerId) continue;
      if (mediaPreviewCache.has(fid)) {
        pendingAutoMediaPreviews.delete(fid);
        continue;
      }
      pendingAutoMediaPreviews.delete(fid);
      void fileTransfer.startDownload(meta, { mode: 'preview', silent: true, backgroundPreview: true });
    }
  }

  function cleanupLightboxAttemptResources(): void {
    if (lightboxCleanupTimer) {
      clearTimeout(lightboxCleanupTimer);
      lightboxCleanupTimer = null;
    }
    if (lightboxExtraCleanup) {
      const fn = lightboxExtraCleanup;
      lightboxExtraCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  function cleanupLightboxPlaybackResources(): void {
    cleanupLightboxAttemptResources();
    while (lightboxTempBlobUrls.length > 0) {
      const u = lightboxTempBlobUrls.pop();
      if (u) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
    }
  }

  let nativePlayerAbort: AbortController | null = null;
  let nativePlayerCleanup: (() => void) | null = null;
  let activeNativePlaybackSessionId: number | null = null;

  function stopNativeLightboxPlayer(): void {
    if (activeNativePlaybackSessionId !== null) {
      const sid = activeNativePlaybackSessionId;
      activeNativePlaybackSessionId = null;
      if (typeof bridge.stopNativeVideoPlayback === 'function') {
        void bridge.stopNativeVideoPlayback(sid).catch(() => {});
      }
    }
    if (nativePlayerAbort) {
      try {
        nativePlayerAbort.abort();
      } catch {
        // ignore
      }
      nativePlayerAbort = null;
    }
    if (nativePlayerCleanup) {
      const fn = nativePlayerCleanup;
      nativePlayerCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
    try {
      els.lightboxNativeAudio.pause();
      els.lightboxNativeAudio.removeAttribute('src');
      els.lightboxNativeAudio.load();
    } catch {
      // ignore
    }
    try {
      els.lightboxNativeCanvas.width = 0;
      els.lightboxNativeCanvas.height = 0;
    } catch {
      // ignore
    }
    els.lightboxNativePlayer.classList.add('hidden');
  }

  function formatPlayerTime(sec: number): string {
    const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  async function startNativeMediaFoundationPlayer(
    cached: CachedMediaPreview,
    seq: number
  ): Promise<boolean> {
    if (seq !== lightboxSessionSeq) return false;
    const useIpc = Boolean(
      cached.nativeMediaId &&
        typeof bridge.getNativeVideoMeta === 'function' &&
        typeof bridge.startNativeVideoPlayback === 'function' &&
        typeof bridge.readNativeVideoFrames === 'function'
    );
    const useHttp = Boolean(cached.nativeVmetaUrl && cached.nativeVstreamUrl);
    if (!useIpc && !useHttp) return false;

    els.lightboxVideo.classList.add('hidden');
    els.lightboxVideo.classList.remove('is-audio-only');
    els.lightboxFallback.classList.add('hidden');
    els.lightboxLoadingText.textContent = 'Preparando reprodução nativa...';
    els.lightboxLoading.classList.remove('hidden');

    let meta: {
      width: number;
      height: number;
      fps: number;
      durationSec: number;
      hasAudio: boolean;
    };
    try {
      if (useIpc) {
        meta = await bridge.getNativeVideoMeta!(cached.nativeMediaId!);
      } else {
        const resp = await fetch(cached.nativeVmetaUrl!);
        if (!resp.ok) return false;
        meta = (await resp.json()) as typeof meta;
      }
    } catch {
      return false;
    }
    if (seq !== lightboxSessionSeq) return false;
    if (!meta || !(meta.width > 0 && meta.height > 0)) return false;

    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(meta.width, meta.height));
    const cw = Math.max(2, Math.round(meta.width * scale) & ~1);
    const ch = Math.max(2, Math.round(meta.height * scale) & ~1);
    const canvas = els.lightboxNativeCanvas;
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    // Draw instant first-frame thumbnail while stream spins up
    if (cached.nativeThumbUrl) {
      const thumbImg = new Image();
      if (!cached.nativeThumbUrl.startsWith('blob:')) {
        thumbImg.crossOrigin = 'anonymous';
      }
      thumbImg.onload = () => {
        if (seq === lightboxSessionSeq) {
          try {
            ctx.drawImage(thumbImg, 0, 0, cw, ch);
          } catch {
            // ignore
          }
        }
      };
      thumbImg.src = cached.nativeThumbUrl;
    }

    const aud = els.lightboxNativeAudio;
    let hasAudio = false;
    if (meta.hasAudio) {
      try {
        let audioSrc: string | null = null;
        if (useIpc && typeof bridge.getNativeVideoAudioWav === 'function') {
          const wavAb = await bridge.getNativeVideoAudioWav(cached.nativeMediaId!);
          if (seq !== lightboxSessionSeq) return false;
          if (wavAb && wavAb.byteLength > 44) {
            audioSrc = URL.createObjectURL(new Blob([wavAb], { type: 'audio/wav' }));
            lightboxTempBlobUrls.push(audioSrc);
          }
        } else if (cached.nativeVaudioUrl) {
          audioSrc = cached.nativeVaudioUrl;
        }
        if (audioSrc) {
          hasAudio = true;
          aud.muted = state.profile.deafened;
          aud.volume = Math.max(0, Math.min(1, state.audioSettings.outputVolume));
          aud.src = audioSrc;
          if (state.audioSettings.outputDeviceId) {
            void applySinkIdToElement(aud, state.audioSettings.outputDeviceId);
          }
          try {
            aud.load();
          } catch {
            // ignore
          }
        }
      } catch {
        hasAudio = false;
      }
    }

    const durationSec = Math.max(0, Number(meta.durationSec) || 0);
    let playing = true;
    let currentPts = 0;
    let streamGeneration = 0;
    let seeking = false;

    const PLAY_SVG =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
    const PAUSE_SVG =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
    const VOL_ON_SVG =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
    const VOL_OFF_SVG =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';

    let lastHudPlaying: boolean | null = null;
    let lastHudMuted: boolean | null = null;
    let lastHudTimeText = '';
    let lastHudMax = '';
    let lastHudSeek = '';

    const updateHud = (): void => {
      const effectiveDur =
        durationSec > 0
          ? durationSec
          : Number.isFinite(aud.duration) && aud.duration > 0
            ? aud.duration
            : 0;
      if (lastHudPlaying !== playing) {
        lastHudPlaying = playing;
        els.lightboxNativePlay.innerHTML = playing ? PAUSE_SVG : PLAY_SVG;
      }
      const nextMuted = aud.muted || !hasAudio;
      if (lastHudMuted !== nextMuted) {
        lastHudMuted = nextMuted;
        els.lightboxNativeMute.innerHTML = nextMuted ? VOL_OFF_SVG : VOL_ON_SVG;
      }
      const nextTimeText =
        effectiveDur > 0
          ? `${formatPlayerTime(currentPts)} / ${formatPlayerTime(effectiveDur)}`
          : formatPlayerTime(currentPts);
      if (lastHudTimeText !== nextTimeText) {
        lastHudTimeText = nextTimeText;
        els.lightboxNativeTime.textContent = nextTimeText;
      }
      if (!seeking) {
        const nextMax = String(effectiveDur > 0 ? effectiveDur : 100);
        if (lastHudMax !== nextMax) {
          lastHudMax = nextMax;
          els.lightboxNativeSeek.max = nextMax;
        }
        const nextVal = String(effectiveDur > 0 ? Math.min(effectiveDur, currentPts) : 0);
        if (lastHudSeek !== nextVal) {
          lastHudSeek = nextVal;
          els.lightboxNativeSeek.value = nextVal;
        }
      }
    };

    const stopCurrentSession = (): void => {
      if (activeNativePlaybackSessionId !== null) {
        const sid = activeNativePlaybackSessionId;
        activeNativePlaybackSessionId = null;
        if (typeof bridge.stopNativeVideoPlayback === 'function') {
          void bridge.stopNativeVideoPlayback(sid).catch(() => {});
        }
      }
      if (nativePlayerAbort) {
        try {
          nativePlayerAbort.abort();
        } catch {
          // ignore
        }
        nativePlayerAbort = null;
      }
    };

    const startFramePump = (startSec: number): void => {
      streamGeneration += 1;
      const gen = streamGeneration;
      stopCurrentSession();

      if (hasAudio) {
        try {
          if (Math.abs((aud.currentTime || 0) - startSec) > 0.25) {
            aud.currentTime = startSec;
          }
          if (playing) {
            aud.play().catch((err: unknown) => {
              // VID-11: Never disable audio permanently on AbortError from rapid seeking;
              // only mark unsupported when the browser truly rejects the audio format.
              const errName = err instanceof Error ? err.name : '';
              if (errName === 'NotSupportedError') {
                hasAudio = false;
              }
            });
          }
        } catch {
          // ignore
        }
      }

      const wallOrigin = performance.now();

      if (useIpc) {
        void (async () => {
          let sid: number | null = null;
          try {
            sid = await bridge.startNativeVideoPlayback!({
              mediaId: cached.nativeMediaId!,
              startSec,
              maxWidth: Math.max(cw, ch),
            });
            if (seq !== lightboxSessionSeq || gen !== streamGeneration || !playing) {
              void bridge.stopNativeVideoPlayback?.(sid).catch(() => {});
              return;
            }
            activeNativePlaybackSessionId = sid;

            while (seq === lightboxSessionSeq && gen === streamGeneration && playing) {
              const ab = await bridge.readNativeVideoFrames!(sid);
              if (seq !== lightboxSessionSeq || gen !== streamGeneration || !playing) break;
              if (!ab || ab.byteLength === 0) {
                await new Promise<void>((resolve) => setTimeout(resolve, 8));
                continue;
              }
              const bytes = new Uint8Array(ab);
              let off = 0;
              let ended = false;
              while (off + 12 <= bytes.byteLength) {
                if (seq !== lightboxSessionSeq || gen !== streamGeneration || !playing) break;
                const dv = new DataView(bytes.buffer, bytes.byteOffset + off, 12);
                const frameLen = dv.getUint32(0, true);
                const ptsSec = dv.getFloat64(4, true);
                if (frameLen === 0 && ptsSec < 0) {
                  ended = true;
                  break;
                }
                if (frameLen === 0 || frameLen > 16 * 1024 * 1024 || off + 12 + frameLen > bytes.byteLength) {
                  break;
                }
                const jpegBytes = bytes.slice(off + 12, off + 12 + frameLen);
                off += 12 + frameLen;

                const clockSec =
                  hasAudio && !aud.paused && Number.isFinite(aud.currentTime)
                    ? aud.currentTime
                    : startSec + (performance.now() - wallOrigin) / 1000;
                const waitMs = (ptsSec - clockSec) * 1000;
                if (waitMs > 4 && waitMs < 2000) {
                  await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
                }
                if (seq !== lightboxSessionSeq || gen !== streamGeneration || !playing) break;

                try {
                  const bmp = await createImageBitmap(new Blob([jpegBytes], { type: 'image/jpeg' }));
                  if (seq === lightboxSessionSeq && gen === streamGeneration) {
                    ctx.drawImage(bmp, 0, 0, cw, ch);
                    currentPts = ptsSec;
                    updateHud();
                  }
                  bmp.close();
                } catch {
                  // skip malformed frame
                }
              }

              if (ended) {
                if (seq === lightboxSessionSeq && gen === streamGeneration) {
                  playing = false;
                  if (hasAudio) {
                    try {
                      aud.pause();
                    } catch {
                      // ignore
                    }
                  }
                  updateHud();
                }
                break;
              }
            }
          } catch {
            // stopped or aborted on pause/seek/close
          } finally {
            if (sid !== null) {
              if (activeNativePlaybackSessionId === sid) {
                activeNativePlaybackSessionId = null;
              }
              void bridge.stopNativeVideoPlayback?.(sid).catch(() => {});
            }
          }
        })();
        return;
      }

      const ac = new AbortController();
      nativePlayerAbort = ac;
      const url = `${cached.nativeVstreamUrl}&start=${startSec.toFixed(3)}&maxW=${Math.max(cw, ch)}`;

      void (async () => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const resp = await fetch(url, { signal: ac.signal });
          if (!resp.ok || !resp.body) return;
          reader = resp.body.getReader();
          let buf: Uint8Array = new Uint8Array(0);

          const appendChunk = (chunk: Uint8Array): void => {
            if (buf.byteLength === 0) {
              buf = new Uint8Array(chunk);
              return;
            }
            const next = new Uint8Array(buf.byteLength + chunk.byteLength);
            next.set(buf, 0);
            next.set(chunk, buf.byteLength);
            buf = next;
          };

          let streamEnded = false;
          while (seq === lightboxSessionSeq && gen === streamGeneration && playing && !streamEnded) {
            const { value, done } = await reader.read();
            if (done) {
              streamEnded = true;
              break;
            }
            if (value && value.byteLength > 0) {
              appendChunk(value);
            }

            while (buf.byteLength >= 12) {
              const dv = new DataView(buf.buffer, buf.byteOffset, 12);
              const frameLen = dv.getUint32(0, true);
              const ptsSec = dv.getFloat64(4, true);
              if (frameLen === 0 && ptsSec < 0) {
                streamEnded = true;
                buf = new Uint8Array(0);
                break;
              }
              if (frameLen === 0 || frameLen > 16 * 1024 * 1024) {
                buf = new Uint8Array(0);
                break;
              }
              if (buf.byteLength < 12 + frameLen) break;

              const jpegBytes = buf.slice(12, 12 + frameLen);
              buf = buf.slice(12 + frameLen);

              const clockSec =
                hasAudio && !aud.paused && Number.isFinite(aud.currentTime)
                  ? aud.currentTime
                  : startSec + (performance.now() - wallOrigin) / 1000;
              const waitMs = (ptsSec - clockSec) * 1000;
              if (waitMs > 4 && waitMs < 2000) {
                await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
              }
              if (seq !== lightboxSessionSeq || gen !== streamGeneration || !playing) break;

              try {
                const bmp = await createImageBitmap(new Blob([jpegBytes], { type: 'image/jpeg' }));
                if (seq === lightboxSessionSeq && gen === streamGeneration) {
                  ctx.drawImage(bmp, 0, 0, cw, ch);
                  currentPts = ptsSec;
                  updateHud();
                }
                bmp.close();
              } catch {
                // skip malformed frame
              }
            }
          }
          if (streamEnded && seq === lightboxSessionSeq && gen === streamGeneration) {
            playing = false;
            if (hasAudio) {
              try {
                aud.pause();
              } catch {
                // ignore
              }
            }
            updateHud();
          }
        } catch {
          // aborted on pause/seek/close
        } finally {
          if (reader) {
            void reader.cancel().catch(() => {});
          }
        }
      })();
    };

    const togglePlay = (): void => {
      if (seq !== lightboxSessionSeq) return;
      playing = !playing;
      if (playing) {
        const restartAt =
          durationSec > 0 && currentPts >= durationSec - 0.15 ? 0 : currentPts;
        currentPts = restartAt;
        startFramePump(restartAt);
      } else {
        stopCurrentSession();
        if (hasAudio) {
          try {
            aud.pause();
          } catch {
            // ignore
          }
        }
      }
      updateHud();
    };

    const onSeekInput = (): void => {
      seeking = true;
      currentPts = Number(els.lightboxNativeSeek.value) || 0;
      els.lightboxNativeTime.textContent =
        durationSec > 0
          ? `${formatPlayerTime(currentPts)} / ${formatPlayerTime(durationSec)}`
          : formatPlayerTime(currentPts);
    };

    const onSeekCommit = (): void => {
      seeking = false;
      const targetSec = Math.max(0, Number(els.lightboxNativeSeek.value) || 0);
      currentPts = targetSec;
      if (hasAudio) {
        try {
          aud.currentTime = targetSec;
        } catch {
          // ignore
        }
      }
      if (playing) {
        startFramePump(targetSec);
      }
      updateHud();
    };

    const onToggleMute = (): void => {
      if (!hasAudio) return;
      aud.muted = !aud.muted;
      updateHud();
    };

    els.lightboxNativePlay.addEventListener('click', togglePlay);
    canvas.addEventListener('click', togglePlay);
    els.lightboxNativeSeek.addEventListener('input', onSeekInput);
    els.lightboxNativeSeek.addEventListener('change', onSeekCommit);
    els.lightboxNativeMute.addEventListener('click', onToggleMute);

    nativePlayerCleanup = () => {
      els.lightboxNativePlay.removeEventListener('click', togglePlay);
      canvas.removeEventListener('click', togglePlay);
      els.lightboxNativeSeek.removeEventListener('input', onSeekInput);
      els.lightboxNativeSeek.removeEventListener('change', onSeekCommit);
      els.lightboxNativeMute.removeEventListener('click', onToggleMute);
    };

    els.lightboxLoading.classList.add('hidden');
    els.lightboxFallback.classList.add('hidden');
    els.lightboxNativePlayer.classList.remove('hidden');
    updateHud();
    startFramePump(0);
    return true;
  }

  function showLightboxFallback(message: string, fileId: string | null): void {
    stopNativeLightboxPlayer();
    els.lightboxLoading.classList.add('hidden');
    els.lightboxVideo.classList.add('hidden');
    els.lightboxVideo.classList.remove('is-audio-only');
    els.lightboxImg.classList.add('hidden');
    els.lightboxFallbackText.textContent = message;
    const canOpenNative = Boolean(
      fileId &&
        typeof bridge.openNativeMediaExternal === 'function' &&
        (mediaPreviewCache.get(fileId)?.nativeMediaId || mediaPreviewCache.get(fileId)?.nativeMediaUrl)
    );
    els.lightboxFallbackOpen.classList.toggle('hidden', !canOpenNative);
    els.lightboxFallback.classList.remove('hidden');
  }

  function closeLightbox(): void {
    openLightboxOnPreviewReady.clear();
    pendingOpenContext = null;
    lightboxSessionSeq += 1;
    cleanupLightboxPlaybackResources();
    stopNativeLightboxPlayer();
    if (!els.lightboxVideo.paused) {
      try {
        els.lightboxVideo.pause();
      } catch {
        // ignore
      }
    }
    els.lightboxVideo.removeAttribute('src');
    try {
      els.lightboxVideo.load();
    } catch {
      // ignore
    }
    els.lightboxVideo.classList.add('hidden');
    els.lightboxVideo.classList.remove('is-audio-only');
    els.lightboxImg.onload = null;
    els.lightboxImg.onerror = null;
    els.lightboxImg.src = '';
    els.lightboxImg.classList.add('hidden');
    els.lightboxLoading.classList.add('hidden');
    els.lightboxFallback.classList.add('hidden');
    els.lightboxFallbackOpen.classList.add('hidden');
    els.lightboxDownload.classList.add('hidden');
    els.lightboxCaption.textContent = '';
    activeLightboxDownload = null;
    trimMediaPreviewCache();
    modalFocusTrap.close(els.modalLightbox);
  }

  function openImageLightbox(src: string, name = '', fileId: string | null = null): void {
    if (!src) return;
    openLightboxOnPreviewReady.clear();
    pendingOpenContext = null;
    lightboxSessionSeq += 1;
    const seq = lightboxSessionSeq;
    cleanupLightboxPlaybackResources();
    stopNativeLightboxPlayer();

    if (!els.lightboxVideo.paused) {
      try {
        els.lightboxVideo.pause();
      } catch {
        // ignore
      }
    }
    els.lightboxVideo.removeAttribute('src');
    els.lightboxVideo.classList.add('hidden');
    els.lightboxVideo.classList.remove('is-audio-only');
    els.lightboxFallback.classList.add('hidden');
    els.lightboxFallbackOpen.classList.add('hidden');

    const cleanName = name && name !== 'Imagem' ? name : 'Imagem';
    const dlName = cleanName === 'Imagem' ? 'ridisc-imagem.webp' : cleanName;
    els.lightboxCaption.textContent = cleanName;
    activeLightboxDownload = { fileId, url: src, name: dlName };
    trimMediaPreviewCache();
    els.lightboxDownload.classList.remove('hidden');

    const cached = fileId ? mediaPreviewCache.get(fileId) : undefined;
    let triedNativeWic = false;

    const loadImgUrl = (url: string, loadingLabel = 'Carregando imagem...'): void => {
      if (seq !== lightboxSessionSeq) return;
      els.lightboxImg.classList.add('hidden');
      els.lightboxFallback.classList.add('hidden');
      els.lightboxLoadingText.textContent = loadingLabel;
      els.lightboxLoading.classList.remove('hidden');

      els.lightboxImg.onload = () => {
        if (seq !== lightboxSessionSeq) return;
        els.lightboxLoading.classList.add('hidden');
        els.lightboxFallback.classList.add('hidden');
        els.lightboxImg.classList.remove('hidden');
      };

      els.lightboxImg.onerror = () => {
        if (seq !== lightboxSessionSeq) return;
        if (
          !triedNativeWic &&
          cached &&
          (hasNativeDesktopMediaIpc() || typeof bridge.getNativeMediaServerInfo === 'function')
        ) {
          triedNativeWic = true;
          els.lightboxLoadingText.textContent = 'Convertendo imagem para exibição...';
          els.lightboxLoading.classList.remove('hidden');
          void ensureNativeMediaUploaded(cached).then(async (ok) => {
            if (seq !== lightboxSessionSeq) return;
            if (ok && !cached.nativeImageUrl && cached.nativeMediaId && typeof bridge.decodeNativeImagePng === 'function') {
              try {
                const pngAb = await bridge.decodeNativeImagePng(cached.nativeMediaId);
                if (seq !== lightboxSessionSeq || isDestroyed()) return;
                if (mediaPreviewCache.get(cached.fileId) === cached && pngAb && pngAb.byteLength > 0) {
                  const pngUrl = URL.createObjectURL(new Blob([pngAb], { type: 'image/png' }));
                  if (!cached.ownedObjectUrls) cached.ownedObjectUrls = [];
                  cached.ownedObjectUrls.push(pngUrl);
                  cached.nativeImageUrl = pngUrl;
                }
              } catch {
                // ignore
              }
            }
            if (ok && cached.nativeImageUrl) {
              cached.url = cached.nativeImageUrl;
              loadImgUrl(cached.nativeImageUrl, 'Convertendo imagem para exibição...');
              return;
            }
            showLightboxFallback(
              'Este formato de imagem não pôde ser decodificado diretamente. Baixe ou abra no visualizador do sistema.',
              fileId
            );
          });
          return;
        }
        showLightboxFallback(
          'Este formato de imagem não tem visualização direta neste navegador. Baixe para abrir no seu visualizador.',
          fileId
        );
      };

      els.lightboxImg.alt = cleanName;
      els.lightboxImg.src = url;
      if (els.lightboxImg.complete && els.lightboxImg.naturalWidth > 0) {
        els.lightboxLoading.classList.add('hidden');
        els.lightboxImg.classList.remove('hidden');
      }
    };

    modalFocusTrap.open(els.modalLightbox, els.lightboxClose);

    if (
      cached &&
      (hasNativeDesktopMediaIpc() || typeof bridge.getNativeMediaServerInfo === 'function') &&
      needsNativeDesktopImageDecode(cached.name, cached.mime)
    ) {
      triedNativeWic = true;
      if (cached.nativeImageUrl) {
        loadImgUrl(cached.nativeImageUrl, 'Convertendo imagem...');
      } else {
        els.lightboxImg.classList.add('hidden');
        els.lightboxLoadingText.textContent = 'Convertendo imagem para exibição...';
        els.lightboxLoading.classList.remove('hidden');
        void ensureNativeMediaUploaded(cached).then((ok) => {
          if (seq !== lightboxSessionSeq) return;
          if (ok && cached.nativeImageUrl) {
            cached.url = cached.nativeImageUrl;
            loadImgUrl(cached.nativeImageUrl, 'Convertendo imagem...');
          } else {
            loadImgUrl(src);
          }
        });
      }
      return;
    }

    loadImgUrl(src);
  }

  function openVideoLightbox(src: string, name = '', fileId: string | null = null): void {
    if (!src) return;
    openLightboxOnPreviewReady.clear();
    pendingOpenContext = null;
    lightboxSessionSeq += 1;
    const seq = lightboxSessionSeq;
    cleanupLightboxPlaybackResources();
    stopNativeLightboxPlayer();

    els.lightboxImg.onload = null;
    els.lightboxImg.onerror = null;
    els.lightboxImg.src = '';
    els.lightboxImg.classList.add('hidden');
    els.lightboxFallback.classList.add('hidden');
    els.lightboxFallbackOpen.classList.add('hidden');
    els.lightboxVideo.classList.add('hidden');
    els.lightboxVideo.classList.remove('is-audio-only');
    els.lightboxLoadingText.textContent = 'Carregando vídeo...';
    els.lightboxLoading.classList.remove('hidden');

    const cleanName = name || 'Vídeo';
    els.lightboxCaption.textContent = cleanName;
    let cached = fileId ? mediaPreviewCache.get(fileId) : undefined;
    if (!cached && fileId) {
      const localFile = getFileTransfer().getLocalFile(fileId);
      if (localFile) {
        const meta = findChatFileMetaById(fileId);
        cached =
          registerMediaPreviewBlob(fileId, localFile, {
            name: meta?.name || localFile.name || cleanName,
            mime: meta?.mime || localFile.type,
          }) ?? undefined;
      }
    }
    activeLightboxDownload = {
      fileId,
      url: cached?.blobUrl || src,
      name: cleanName,
    };
    trimMediaPreviewCache();
    els.lightboxDownload.classList.remove('hidden');

    els.lightboxVideo.muted = state.profile.deafened;
    els.lightboxNativeAudio.muted = state.profile.deafened;
    els.lightboxVideo.volume = Math.max(0, Math.min(1, state.audioSettings.outputVolume));
    els.lightboxVideo.preload = 'auto';
    if (state.audioSettings.outputDeviceId) {
      void applySinkIdToElement(els.lightboxVideo, state.audioSettings.outputDeviceId);
    }
    modalFocusTrap.open(els.modalLightbox, els.lightboxClose);

    interface VideoCandidate {
      url: string;
      label: string;
      isTranscode: boolean;
      timeoutMs: number;
    }

    const runCandidates = (candidates: VideoCandidate[]): void => {
      if (seq !== lightboxSessionSeq) return;
      let idx = 0;
      let lastHadAudioOnlyMetadata = false;

      const tryNext = (): void => {
        if (seq !== lightboxSessionSeq) return;
        cleanupLightboxAttemptResources();

        if (idx >= candidates.length) {
          // On Windows Desktop (.exe), NEVER collapse a real video into an audio-only bar when WebView2
          // lacks H.264/HEVC decoding: switch seamlessly to our Rust Media Foundation Canvas + WAV player!
          if (
            cached &&
            ((cached.nativeMediaId && hasNativeDesktopMediaIpc()) ||
              (cached.nativeVmetaUrl && cached.nativeVstreamUrl))
          ) {
            void startNativeMediaFoundationPlayer(cached, seq).then((started) => {
              if (!started && seq === lightboxSessionSeq) {
                showLightboxFallback(
                  'Este codec de vídeo não pôde ser decodificado automaticamente pelo Windows. Abra no player do sistema ou baixe o arquivo.',
                  fileId
                );
              }
            });
            return;
          }
          if (
            bridge.platform !== 'desktop' &&
            !hasNativeDesktopMediaIpc() &&
            lastHadAudioOnlyMetadata &&
            els.lightboxVideo.getAttribute('src')
          ) {
            // Genuine audio-only media container on Web: show crisp compact bar, never a 300x150 black box
            els.lightboxLoading.classList.add('hidden');
            els.lightboxFallback.classList.add('hidden');
            els.lightboxVideo.classList.add('is-audio-only');
            els.lightboxVideo.classList.remove('hidden');
            els.lightboxVideo.play().catch(() => {});
            return;
          }
          showLightboxFallback(
            typeof bridge.openNativeMediaExternal === 'function'
              ? 'Este codec de vídeo não pôde ser convertido automaticamente pelo Windows. Abra no player do sistema ou baixe o arquivo.'
              : 'Este formato de vídeo não tem reprodução direta neste navegador. Baixe para abrir no seu player.',
            fileId
          );
          return;
        }

        const cand = candidates[idx++]!;
        els.lightboxVideo.classList.add('hidden');
        els.lightboxVideo.classList.remove('is-audio-only');
        els.lightboxFallback.classList.add('hidden');
        els.lightboxLoadingText.textContent = cand.label;
        els.lightboxLoading.classList.remove('hidden');

        const vid = els.lightboxVideo;
        let settled = false;
        let zeroDimTimer: ReturnType<typeof setTimeout> | null = null;

        const detach = (): void => {
          vid.removeEventListener('loadedmetadata', onLoadedMeta);
          vid.removeEventListener('loadeddata', onFrameReady);
          vid.removeEventListener('canplay', onFrameReady);
          vid.removeEventListener('resize', onFrameReady);
          vid.removeEventListener('error', onError);
          if (zeroDimTimer) {
            clearTimeout(zeroDimTimer);
            zeroDimTimer = null;
          }
          if (lightboxCleanupTimer) {
            clearTimeout(lightboxCleanupTimer);
            lightboxCleanupTimer = null;
          }
        };

        const succeedWithVideo = (): void => {
          if (settled || seq !== lightboxSessionSeq) return;
          settled = true;
          detach();
          lightboxExtraCleanup = null;
          if (cached && cand.isTranscode) {
            cached.url = cand.url;
            renderChatMessages({ stickBottom: false });
          }
          els.lightboxLoading.classList.add('hidden');
          els.lightboxFallback.classList.add('hidden');
          vid.classList.remove('is-audio-only');
          vid.classList.remove('hidden');
          vid.play().catch(() => {});
        };

        const failAndAdvance = (): void => {
          if (settled || seq !== lightboxSessionSeq) return;
          settled = true;
          detach();
          lightboxExtraCleanup = null;
          tryNext();
        };

        const onFrameReady = (): void => {
          if (settled || seq !== lightboxSessionSeq) return;
          if (vid.videoWidth > 0 && vid.videoHeight > 0) {
            succeedWithVideo();
          }
        };

        const onLoadedMeta = (): void => {
          if (settled || seq !== lightboxSessionSeq) return;
          if (vid.videoWidth > 0 && vid.videoHeight > 0) {
            if (vid.readyState >= 2) {
              succeedWithVideo();
            } else {
              // Reveal shortly once first frame paints, or immediately if canplay/loadeddata takes >350ms
              if (!zeroDimTimer) {
                zeroDimTimer = setTimeout(() => {
                  if (!settled && seq === lightboxSessionSeq && vid.videoWidth > 0 && vid.videoHeight > 0) {
                    succeedWithVideo();
                  }
                }, 350);
              }
            }
            return;
          }
          // CRITICAL FIX for the WebView2 "pequena tela escura no meio" bug:
          // When metadata loads with videoWidth === 0 (unsupported video codec / H.265 / MPEG-4 / MKV / MOV),
          // wait briefly for late dimensions, then advance to transcode/fallback instead of showing an empty 300x150 black box!
          if (Number.isFinite(vid.duration) && vid.duration > 0) {
            lastHadAudioOnlyMetadata = true;
          }
          if (!zeroDimTimer) {
            zeroDimTimer = setTimeout(() => {
              if (settled || seq !== lightboxSessionSeq) return;
              if (vid.videoWidth > 0 && vid.videoHeight > 0) {
                succeedWithVideo();
              } else {
                failAndAdvance();
              }
            }, 500);
          }
        };

        const onError = (): void => {
          failAndAdvance();
        };

        vid.addEventListener('loadedmetadata', onLoadedMeta);
        vid.addEventListener('loadeddata', onFrameReady);
        vid.addEventListener('canplay', onFrameReady);
        vid.addEventListener('resize', onFrameReady);
        vid.addEventListener('error', onError);
        lightboxExtraCleanup = detach;

        lightboxCleanupTimer = setTimeout(() => {
          if (settled || seq !== lightboxSessionSeq) return;
          if (vid.videoWidth > 0 && vid.videoHeight > 0) {
            succeedWithVideo();
          } else {
            failAndAdvance();
          }
        }, cand.timeoutMs);

        vid.src = cand.url;
        try {
          vid.load();
        } catch {
          // ignore
        }
      };

      tryNext();
    };

    // Desktop (.exe): ALWAYS stage via pure Tauri IPC and launch our Rust Media Foundation
    // Canvas + PCM WAV player directly for ALL video formats (MP4, MOV, MKV, AVI, WebM, etc.).
    // 100% immune to WebView2 missing H.264/HEVC decoders and CORS/PNA restrictions — NEVER falls
    // back to an audio-only bar!
    if (cached && (hasNativeDesktopMediaIpc() || typeof bridge.getNativeMediaServerInfo === 'function')) {
      void ensureNativeMediaUploaded(cached).then((ok) => {
        if (seq !== lightboxSessionSeq) return;
        const canNativePlayer =
          ok &&
          ((cached.nativeMediaId &&
            typeof bridge.getNativeVideoMeta === 'function' &&
            typeof bridge.startNativeVideoPlayback === 'function' &&
            typeof bridge.readNativeVideoFrames === 'function') ||
            (cached.nativeVmetaUrl && cached.nativeVstreamUrl));
        if (canNativePlayer) {
          void startNativeMediaFoundationPlayer(cached, seq).then((started) => {
            if (!started && seq === lightboxSessionSeq) {
              showLightboxFallback(
                'Este codec de vídeo não pôde ser decodificado automaticamente pelo Windows. Abra no player do sistema ou baixe o arquivo.',
                fileId
              );
            }
          });
          return;
        }
        const candidates: VideoCandidate[] = [];
        if (ok && cached.nativeMediaUrl) {
          candidates.push({
            url: cached.nativeMediaUrl,
            label: 'Carregando vídeo...',
            isTranscode: false,
            timeoutMs: 1400,
          });
        } else {
          candidates.push({
            url: src,
            label: 'Carregando vídeo...',
            isTranscode: false,
            timeoutMs: 1800,
          });
        }
        runCandidates(candidates);
      });
      return;
    }

    // Web: try ordered browser-compatible MIME candidates (e.g., .mov as video/mp4, .mkv as video/webm -> video/mp4 -> '')
    const webCandidates: VideoCandidate[] = [];
    if (cached) {
      const mimes = getBrowserPlayableVideoMimeCandidates(cached.name, cached.mime);
      for (let i = 0; i < mimes.length; i += 1) {
        const candMime = mimes[i]!;
        if (i === 0 && cached.blob.type === candMime) {
          webCandidates.push({
            url: cached.blobUrl,
            label: 'Carregando vídeo...',
            isTranscode: false,
            timeoutMs: 4000,
          });
        } else {
          const altUrl = URL.createObjectURL(new Blob([cached.blob], { type: candMime }));
          lightboxTempBlobUrls.push(altUrl);
          webCandidates.push({
            url: altUrl,
            label: i === 0 ? 'Carregando vídeo...' : 'Testando compatibilidade do vídeo...',
            isTranscode: false,
            timeoutMs: 3500,
          });
        }
      }
    } else {
      webCandidates.push({
        url: src,
        label: 'Carregando vídeo...',
        isTranscode: false,
        timeoutMs: 4000,
      });
    }
    runCandidates(webCandidates);
  }

  function triggerSaveActiveLightbox(): void {
    if (!activeLightboxDownload) return;
    if (activeLightboxDownload.fileId) {
      saveMediaOrFileById(activeLightboxDownload.fileId);
      return;
    }
    if (activeLightboxDownload.url) {
      triggerDirectDownloadFromUrl(activeLightboxDownload.url, activeLightboxDownload.name);
    }
  }

  function openActiveLightboxExternal(): void {
    const fid = activeLightboxDownload?.fileId;
    if (!fid || typeof bridge.openNativeMediaExternal !== 'function') return;
    const safeId = mediaPreviewCache.get(fid)?.nativeMediaId || toSafeNativeMediaId(fid);
    void bridge.openNativeMediaExternal(safeId).catch(() => {
      toast('Não foi possível abrir no player do sistema. Use o botão Baixar.', 'warn', 4000);
    });
  }

  function handleFileTransferPreviewReady(
    fileId: string,
    blob: Blob,
    meta: { name: string; mime?: string | null }
  ): void {
    if (isDestroyed()) return;
    pendingAutoMediaPreviews.delete(fileId);
    const cached = registerMediaPreviewBlob(fileId, blob, meta);
    if (!cached) getFileTransfer().releasePreview?.(fileId);
    renderChatMessages({ stickBottom: false });
    if (openLightboxOnPreviewReady.delete(fileId)) {
      const scope = pendingOpenContext;
      pendingOpenContext = null;
      if (!cached || !scope || scope.room !== state.activeCommunityId ||
        scope.channel !== state.activeTextChannel || scope.dm !== state.activeDmPeerId) return;
      if (cached.kind === 'video') {
        openVideoLightbox(cached.url, cached.name, cached.fileId);
      } else {
        openImageLightbox(cached.url, cached.name, cached.fileId);
      }
    }
  }

  return {
    treatVideosAsDownloadFiles,
    mediaPreviewCache,
    pendingAutoMediaPreviews,
    openLightboxOnPreviewReady,
    classifyPlatformChatMediaKind,
    hasNativeDesktopMediaIpc,
    toSafeNativeMediaId,
    stageBlobViaNativeIpc,
    getNativeMediaServerInfoOnce,
    buildNativeMediaUploadUrl,
    ensureNativeMediaUploaded,
    registerMediaPreviewBlob,
    trimIdleMediaPreviews,
    clearAllMediaPreviewUrls,
    triggerDirectDownloadFromUrl,
    findChatFileMetaById,
    saveMediaOrFileById,
    requestMediaPreview,
    flushPendingAutoMediaPreviews,
    stopNativeLightboxPlayer,
    closeLightbox,
    openImageLightbox,
    openVideoLightbox,
    triggerSaveActiveLightbox,
    openActiveLightboxExternal,
    handleFileTransferPreviewReady,
  };
}

export type MediaLightboxController = ReturnType<typeof createMediaLightboxController>;
