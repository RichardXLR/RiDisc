// Screen Share & Theater Controller (Native GPU Zero-Copy str0m + WebView2/Web fallback + Fullscreen HUD + Telemetry)
// Platform-agnostic — communicates exclusively through injected PlatformBridge.

import {
  AudioEngine,
  DESKTOP_SCREEN_PRESETS,
  RTCMesh,
  SCREEN_PRESETS,
  escapeHtml,
  formatBitrate,
  formatCodecLabel,
  type NativeStreamSignalPayload,
} from '@ridisc/core';
import type {
  HardwareEncoderProbe,
  NativeBroadcastSession,
  NativeBroadcastStats,
  PlatformBridge,
} from '@ridisc/platform';
import { DEFAULT_VOICE_CHANNEL_ID } from '@ridisc/protocol';
import type { NativeScreenPumpHandle } from './native-screen-stream.js';
import {
  getScreenPresetConfig,
  isCoarsePointer,
  isMobileDevice,
  resolveScreenPresetKey,
  type createModalFocusTrap,
} from './storage-device.js';
import { renderScreenPresetsHtml } from './voice-stage-renderers.js';
import {
  getOptionalDomById,
  type AppElements,
  type AppState,
  type ExtendedLiveStreamStats,
  type ToastFn,
} from './app-dom-state.js';

const NATIVE_PREVIEW_PEER_ID = '__local_preview__';
const AUDIO_MAGIC_RDSA = 0x41534452; // "RDSA" (WASAPI isolated f32 PCM)

export interface ScreenShareControllerDeps {
  bridge: PlatformBridge;
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  modalFocusTrap: ReturnType<typeof createModalFocusTrap>;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getStandaloneMicTestStream: () => MediaStream | null;
  bumpStateSeq: () => void;
  refreshRtcLatencyHints: () => void;
  syncStreamActiveBodyClass: () => void;
  syncVoiceStateToBridge: () => Promise<void>;
  joinVoiceChannel: (channelId: string) => Promise<void>;
  onLocalScreenStopped?: () => void;
  renderAll: () => void;
}

export function createScreenShareController(deps: ScreenShareControllerDeps) {
  const {
    bridge,
    state,
    els,
    audio,
    modalFocusTrap,
    toast,
    isDestroyed,
    getRtc,
    getStandaloneMicTestStream,
    bumpStateSeq,
    refreshRtcLatencyHints,
    syncStreamActiveBodyClass,
    syncVoiceStateToBridge,
    joinVoiceChannel,
    renderAll,
  } = deps;

  const $opt = getOptionalDomById;

  let unregisterLocalScreenTracks: (() => void) | null = null;
  let screenSurfaceGuardCleanup: (() => void) | null = null;
  let nativeScreenPump: NativeScreenPumpHandle | null = null;
  let screenSeq = 0;
  let screenListSeq = 0;
  let windowListSeq = 0;
  let pendingScreenStream: MediaStream | null = null;
  // Windows start/stop commands target a single capture backend, without a session
  // argument. A late stop must finish before the next start reaches that backend.
  let nativeCaptureIdle = Promise.resolve();
  function runNativeCommand<T>(command: () => Promise<T>): Promise<T> {
    const result = nativeCaptureIdle.then(command);
    nativeCaptureIdle = result.then(() => {}, () => {});
    return result;
  }

  function cancelScreenRequest(): void {
    screenSeq += 1;
    state.isStartingScreen = false;
    if (pendingScreenStream) {
      stopDisplayTracks(pendingScreenStream);
      pendingScreenStream = null;
    }
  }

  function stopDisplayTracks(stream: MediaStream): void {
    const protectedTracks = new Set([state.rawMicStream, state.localVoiceStream, getStandaloneMicTestStream()]
      .flatMap(source => source?.getAudioTracks() ?? []));
    for (const track of stream.getTracks()) {
      if (!protectedTracks.has(track) && track.readyState !== 'ended') track.stop();
    }
  }
  let cachedHwEncoderProbe: HardwareEncoderProbe | null = null;
  let hwEncoderProbePromise: Promise<HardwareEncoderProbe | null> | null = null;
  let nativeBroadcastSession: NativeBroadcastSession | null = null;
  // Tauri may deliver the close event before the corresponding start reply.
  const closedDuringStart = new Set<string>();
  let nativeBroadcastParams: {
    screenIndex?: number;
    windowHwnd?: number | null;
    includeAudio: boolean;
    isMonitorMode: boolean;
  } | null = null;
  const nativeBroadcastPeers = new Set<string>();
  // A native add replaces the previous slot for that viewer. Serialize add/remove
  // for each viewer, without blocking unrelated viewers or a new broadcast.
  const nativePeerIdle = new Map<string, Promise<void>>();
  function runPeerCommand<T>(peerId: string, operation: () => Promise<T>): Promise<T> {
    const previous = nativePeerIdle.get(peerId);
    const result = previous ? previous.then(operation) : operation();
    const release = (): void => {
      if (nativePeerIdle.get(peerId) === tail) nativePeerIdle.delete(peerId);
    };
    const tail = result.then(release, release);
    nativePeerIdle.set(peerId, tail);
    return result;
  }
  const nativeBroadcastPeerState = new Map<
    string,
    { offeredAt: number; answered: boolean; sessionId: string; inFlight: boolean; accepting: boolean }
  >();
  let nativeLocalPreviewPc: RTCPeerConnection | null = null;
  let nativeLocalPreviewConnecting = false;
  let nativeLocalPreviewLive = false;
  let nativeBroadcastAudioCleanup: (() => void) | null = null;
  let nativeBroadcastWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  let nativeFallbackInProgress = false;
  let liveVideoRenderDelayMs: number | null = null;
  let lastRvfcFrameAt = 0;
  let screenVideoRvfcHandle: number | null = null;
  let screenVideoRvfcActive = false;
  let theaterStatsBusy = false;
  let lastTheaterStatsText = '';
  let viewerFreezeWatch: {
    peerId: string;
    lastFramesDecoded: number;
    lastProgressAt: number;
    lastKeyframeReqAt: number;
    lastReofferAt: number;
  } | null = null;
  let theaterControlsTimer: ReturnType<typeof setTimeout> | null = null;
  let nativeTheaterFullscreen = false;
  let lastTheaterPointerWakeAt = 0;

  const baseDocTitle =
    typeof document !== 'undefined' && document.title ? document.title : 'RiDisc';
  const FULLSCREEN_DOC_TITLE = 'RiDisc — Tela Cheia';

  function clearScreenSurfaceGuard(): void {
    if (!screenSurfaceGuardCleanup) return;
    const cleanup = screenSurfaceGuardCleanup;
    screenSurfaceGuardCleanup = null;
    try {
      cleanup();
    } catch {
      // ignore
    }
  }

  function getDomFullscreenElement(): Element | null {
    if (typeof document === 'undefined') return null;
    const doc = document as Document & { webkitFullscreenElement?: Element | null };
    return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  }

  function isTheaterFullscreen(): boolean {
    return nativeTheaterFullscreen || getDomFullscreenElement() === els.screenTheater;
  }

  function isPointerHoveringTheaterChrome(): boolean {
    const chromeEls = [
      els.screenTheater.querySelector('.theater-topbar'),
      els.screenTheater.querySelector('.theater-bottombar'),
      els.selfPreviewBanner,
      els.voiceControlsBar,
    ];
    for (const node of chromeEls) {
      try {
        if (node && !node.classList.contains('hidden') && node.matches(':hover')) {
          return true;
        }
      } catch {
        // ignore unsupported :hover match in JSDOM
      }
    }
    return false;
  }

  function clearTheaterControlsTimer(): void {
    if (theaterControlsTimer) {
      clearTimeout(theaterControlsTimer);
      theaterControlsTimer = null;
    }
  }

  function setTheaterControlsVisible(visible: boolean, autoHide = true): void {
    clearTheaterControlsTimer();
    const fsActive = isTheaterFullscreen();
    els.voiceStage.classList.toggle('controls-visible', visible);
    els.screenTheater.classList.toggle('controls-visible', visible);
    els.screenTheater.classList.toggle('cursor-idle', !visible && fsActive);
    if (visible && autoHide) {
      const delayMs = isCoarsePointer() ? 3500 : 2200;
      theaterControlsTimer = setTimeout(() => {
        theaterControlsTimer = null;
        if (isDestroyed() || els.screenTheater.classList.contains('hidden')) return;
        if (isPointerHoveringTheaterChrome()) {
          setTheaterControlsVisible(true, true);
          return;
        }
        els.voiceStage.classList.remove('controls-visible');
        els.screenTheater.classList.remove('controls-visible');
        els.screenTheater.classList.toggle('cursor-idle', isTheaterFullscreen());
      }, delayMs);
    }
  }

  function wakeTheaterControlsOnPointerMove(): void {
    if (isDestroyed() || els.screenTheater.classList.contains('hidden')) return;
    const now = performance.now();
    if (
      els.screenTheater.classList.contains('controls-visible') &&
      now - lastTheaterPointerWakeAt < 80
    ) {
      return;
    }
    lastTheaterPointerWakeAt = now;
    setTheaterControlsVisible(true, true);
  }

  function syncTheaterFullscreenUI(): void {
    const active = isTheaterFullscreen();
    els.screenTheater.classList.toggle('is-theater-fullscreen', active);
    document.body.classList.toggle('theater-fullscreen', active);
    els.btnStreamFullscreen.classList.toggle('active', active);
    els.btnStreamFullscreen.setAttribute('aria-pressed', String(active));
    els.btnStreamFullscreen.textContent = active ? 'Sair da tela cheia' : 'Tela cheia';
    els.btnStreamFullscreen.title = active ? 'Sair da tela cheia (Esc)' : 'Tela cheia';
    if (typeof document !== 'undefined') {
      document.title = active ? FULLSCREEN_DOC_TITLE : baseDocTitle;
    }
    if (!active) {
      els.screenTheater.classList.remove('cursor-idle');
    } else if (!els.screenTheater.classList.contains('hidden')) {
      setTheaterControlsVisible(true, true);
    }
  }

  function handleDocFullscreenChange(): void {
    const domFs = getDomFullscreenElement();
    if (!domFs && bridge.platform !== 'desktop') {
      nativeTheaterFullscreen = false;
    }
    if (!domFs && bridge.platform === 'desktop' && !nativeTheaterFullscreen) {
      void bridge.setWindowFullscreen?.(false).catch(() => {});
    }
    syncTheaterFullscreenUI();
  }

  async function exitTheaterFullscreen(): Promise<void> {
    const hadNative = nativeTheaterFullscreen;
    nativeTheaterFullscreen = false;
    if (typeof document !== 'undefined') {
      document.title = baseDocTitle;
    }
    syncTheaterFullscreenUI();

    const doc = document as Document & {
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    if (getDomFullscreenElement()) {
      try {
        if (typeof doc.exitFullscreen === 'function') {
          await doc.exitFullscreen();
        } else if (typeof doc.webkitExitFullscreen === 'function') {
          await doc.webkitExitFullscreen();
        }
      } catch {
        // ignore if browser already exited fullscreen
      }
    }
    if ((hadNative || bridge.platform === 'desktop') && typeof bridge.setWindowFullscreen === 'function') {
      await bridge.setWindowFullscreen(false).catch(() => {});
    }
    syncTheaterFullscreenUI();
  }

  async function enterTheaterFullscreen(): Promise<void> {
    if (els.screenTheater.classList.contains('hidden')) return;
    // Set title synchronously BEFORE entering fullscreen so native monitor capture
    // detects same-monitor RiDisc fullscreen on frame 0 (preventing transition feedback).
    if (typeof document !== 'undefined') {
      document.title = FULLSCREEN_DOC_TITLE;
    }
    if (bridge.platform === 'desktop' && typeof bridge.setWindowFullscreen === 'function') {
      try {
        const ok = await bridge.setWindowFullscreen(true);
        if (ok) {
          nativeTheaterFullscreen = true;
          syncTheaterFullscreenUI();
          return;
        }
      } catch {
        // fall through to DOM fullscreen fallback
      }
    }

    const theaterEl = els.screenTheater as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };
    const vidWithWebkit = els.screenVideo as HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    };
    try {
      if (typeof theaterEl.requestFullscreen === 'function') {
        await theaterEl.requestFullscreen();
      } else if (typeof theaterEl.webkitRequestFullscreen === 'function') {
        await theaterEl.webkitRequestFullscreen();
      } else if (typeof vidWithWebkit.webkitEnterFullscreen === 'function') {
        vidWithWebkit.webkitEnterFullscreen();
      }
    } catch {
      try {
        if (typeof vidWithWebkit.webkitEnterFullscreen === 'function') {
          vidWithWebkit.webkitEnterFullscreen();
        }
      } catch {
        // ignore
      }
    }
    syncTheaterFullscreenUI();
  }

  function resyncLiveVideoElement(
    vid: HTMLVideoElement,
    { preservePlaybackRate = false }: { preservePlaybackRate?: boolean } = {}
  ): void {
    if (!vid.srcObject) return;
    vid.playsInline = true;
    vid.disableRemotePlayback = true;
    if (!preservePlaybackRate) {
      vid.playbackRate = 1.0;
    }
    const srcStream = vid.srcObject as MediaStream | null;
    const hasActiveAudio = Boolean(
      srcStream &&
        typeof srcStream.getAudioTracks === 'function' &&
        srcStream.getAudioTracks().some((t) => t.readyState === 'live' && t.enabled)
    );
    // NEVER seek vid.currentTime on a live MediaStream carrying active audio (causes audio stalls/drops);
    // let WebRTC playoutDelayHint/jitterBufferTarget maintain tight A/V sync.
    if (!hasActiveAudio) {
      try {
        if (vid.buffered && vid.buffered.length > 0) {
          const liveEnd = vid.buffered.end(vid.buffered.length - 1);
          if (Number.isFinite(liveEnd) && liveEnd - vid.currentTime > 0.035) {
            vid.currentTime = liveEnd;
          }
        }
      } catch {
        // Live MediaStream elements may not expose seekable ranges
      }
    }
    if (vid.paused) {
      const boundStream = vid.srcObject;
      vid.play().catch((err: unknown) => {
        if (vid.srcObject !== boundStream) return;
        const errName = (err as { name?: string } | null)?.name;
        if (errName === 'AbortError') return;
        if (!vid.muted) {
          if (vid === els.screenVideo && state.watchingStreamPeerId !== 'local') {
            state.streamMuted = true;
            els.btnStreamMute.classList.add('is-off');
            toast(
              'Vídeo iniciado sem som pelo navegador — clique no alto-falante da transmissão para ativar.',
              'info',
              4000
            );
          }
          vid.muted = true;
          vid.play().catch(() => {});
        }
      });
    }
  }

  function pauseVoiceGridVideos(): void {
    const vids = els.voiceGrid.querySelectorAll<HTMLVideoElement>('video');
    for (const vid of vids) {
      if (!vid.paused) {
        try {
          vid.pause();
        } catch {
          // ignore
        }
      }
    }
  }

  function clearTheaterStreamStats(): void {
    viewerFreezeWatch = null;
    if (lastTheaterStatsText !== '' || !els.theaterStreamStats.classList.contains('hidden')) {
      lastTheaterStatsText = '';
      els.theaterStreamStats.textContent = '';
      els.theaterStreamStats.removeAttribute('title');
      els.theaterStreamStats.classList.add('hidden');
    }
  }

  function stopScreenVideoRvfcMonitor(): void {
    screenVideoRvfcActive = false;
    liveVideoRenderDelayMs = null;
    lastRvfcFrameAt = 0;
    const vid = els.screenVideo as HTMLVideoElement & {
      cancelVideoFrameCallback?: (id: number) => void;
    };
    if (screenVideoRvfcHandle !== null && typeof vid.cancelVideoFrameCallback === 'function') {
      try {
        vid.cancelVideoFrameCallback(screenVideoRvfcHandle);
      } catch {
        // ignore
      }
    }
    screenVideoRvfcHandle = null;
  }

  function startScreenVideoRvfcMonitor(): void {
    const vid = els.screenVideo as HTMLVideoElement & {
      requestVideoFrameCallback?: (
        cb: (
          now: number,
          metadata: {
            presentationTime?: number;
            expectedDisplayTime?: number;
            receiveTime?: number;
            processingDuration?: number;
          }
        ) => void
      ) => number;
    };
    if (typeof vid.requestVideoFrameCallback !== 'function') return;
    if (screenVideoRvfcActive) return;
    screenVideoRvfcActive = true;

    const onFrame = (
      now: number,
      metadata: {
        presentationTime?: number;
        expectedDisplayTime?: number;
        receiveTime?: number;
        processingDuration?: number;
      }
    ): void => {
      if (!screenVideoRvfcActive || isDestroyed() || els.screenTheater.classList.contains('hidden')) {
        screenVideoRvfcActive = false;
        screenVideoRvfcHandle = null;
        return;
      }
      lastRvfcFrameAt = Date.now();
      let measuredMs: number | null = null;
      if (typeof metadata.receiveTime === 'number' && Number.isFinite(metadata.receiveTime)) {
        measuredMs = Math.max(0, now - metadata.receiveTime);
      } else if (
        typeof metadata.processingDuration === 'number' &&
        Number.isFinite(metadata.processingDuration)
      ) {
        measuredMs = Math.max(0, metadata.processingDuration * 1000);
      } else if (
        typeof metadata.expectedDisplayTime === 'number' &&
        typeof metadata.presentationTime === 'number'
      ) {
        measuredMs = Math.max(0, metadata.expectedDisplayTime - metadata.presentationTime);
      }
      if (measuredMs !== null && Number.isFinite(measuredMs)) {
        liveVideoRenderDelayMs = Math.round(measuredMs * 10) / 10;
      }
      try {
        screenVideoRvfcHandle = vid.requestVideoFrameCallback!(onFrame);
      } catch {
        screenVideoRvfcActive = false;
        screenVideoRvfcHandle = null;
      }
    };
    try {
      screenVideoRvfcHandle = vid.requestVideoFrameCallback(onFrame);
    } catch {
      screenVideoRvfcActive = false;
      screenVideoRvfcHandle = null;
    }
  }

  async function refreshTheaterStreamStats(): Promise<void> {
    if (theaterStatsBusy || isDestroyed() || document.hidden) return;
    const targetId = state.watchingStreamPeerId;
    if (!targetId || els.screenTheater.classList.contains('hidden')) {
      clearTheaterStreamStats();
      return;
    }

    theaterStatsBusy = true;
    try {
      if (targetId === 'local' && nativeBroadcastSession && bridge.nativeRtcGetStats) {
        const session = nativeBroadcastSession;
        const natStats = await getNativeBroadcastStats();
        if (
          isDestroyed() ||
          nativeBroadcastSession !== session ||
          state.watchingStreamPeerId !== 'local' ||
          els.screenTheater.classList.contains('hidden')
        ) {
          return;
        }
        if (natStats && (natStats.sourceClosed || !natStats.active)) {
          handleNativeBroadcastSourceClosed(session.sessionId);
          return;
        }
        if (natStats?.active) {
          const remotePeers = natStats.peers.filter(
            (p) => p.peerId !== NATIVE_PREVIEW_PEER_ID && p.peerId !== 'local-preview'
          );
          const peerRtts = remotePeers
            .filter((p) => p.connected && typeof p.rttMs === 'number' && Number.isFinite(p.rttMs))
            .map((p) => p.rttMs as number);
          const rttMs = peerRtts.length > 0 ? Math.round(Math.max(...peerRtts)) : null;
          const totalPli = remotePeers.reduce((a, p) => a + (p.pliCount || 0), 0);
          const totalNack = remotePeers.reduce((a, p) => a + (p.nackCount || 0), 0);
          const stageSumMs = Math.round(
            (natStats.captureMs + natStats.gpuScaleMs + natStats.hwEncodeMs + natStats.rtpSendMs) * 10
          ) / 10;
          const pipelineBadge = natStats.zeroCopyVram
            ? 'Native GPU'
            : natStats.mode === 'native-sw-cpu'
              ? 'Native SW (CPU)'
              : 'Native HW';
          const pipelineTip = natStats.zeroCopyVram
            ? `Modo: Native GPU Zero-Copy (${natStats.encoderName})`
            : natStats.mode === 'native-sw-cpu'
              ? `Modo: Native Software CPU (${natStats.encoderName})`
              : `Modo: Native HW Staging (${natStats.encoderName})`;
          const activeCodecBadge =
            natStats.codec === 'av1' ? 'AV1' : natStats.codec === 'vp9' ? 'VP9' : 'H264';
          const isHdrActive = natStats.colorSpace === 'hdr-bt2020-pq';
          const parts: string[] = [
            `${natStats.height}p`,
            `${Math.round(natStats.fps || natStats.targetFps)}fps`,
            activeCodecBadge,
            isHdrActive ? 'HDR' : '',
            pipelineBadge,
            natStats.bitrateKbps > 0 ? formatBitrate(natStats.bitrateKbps) : '',
            `${rttMs !== null ? rttMs : Math.round(stageSumMs)}ms`,
          ].filter(Boolean);
          const text = parts.join(' · ');
          const contentLabel =
            natStats.contentProfile === 'static-text'
              ? 'Texto'
              : natStats.contentProfile === 'high-motion'
                ? 'Ação'
                : 'Misto';
          const tipParts = [
            pipelineTip,
            natStats.captureBackend ? `Captura: ${natStats.captureBackend.toUpperCase()}` : null,
            `Cor: ${isHdrActive ? 'HDR BT.2020 PQ' : 'BT.709'}`,
            `Conteúdo: ${contentLabel}`,
            typeof natStats.playoutDelayMs === 'number'
              ? `Playout: ${natStats.playoutDelayMs}ms`
              : null,
            `Cap: ${natStats.captureMs.toFixed(1)}ms`,
            `GPU: ${natStats.gpuScaleMs.toFixed(1)}ms`,
            `Enc: ${natStats.hwEncodeMs.toFixed(1)}ms`,
            `RTP: ${natStats.rtpSendMs.toFixed(1)}ms`,
            rttMs !== null ? `RTT: ${rttMs}ms` : null,
            `Frames: ${natStats.framesEncoded}`,
            totalPli > 0 ? `PLI: ${totalPli}` : null,
            totalNack > 0 ? `NACK: ${totalNack}` : null,
            natStats.dynamicResolution ? 'Resolução: dinâmica' : 'Qualidade: travada',
          ].filter(Boolean);
          if (text !== lastTheaterStatsText || els.theaterStreamStats.classList.contains('hidden')) {
            lastTheaterStatsText = text;
            els.theaterStreamStats.textContent = text;
            els.theaterStreamStats.classList.remove('hidden');
          }
          els.theaterStreamStats.title = tipParts.join(' · ');
          return;
        }
      }

      const rtc = getRtc();
      const liveStats = rtc
        ? ((await rtc.getLiveStreamStats(targetId).catch(() => null)) as ExtendedLiveStreamStats | null)
        : null;
      if (
        isDestroyed() ||
        state.watchingStreamPeerId !== targetId ||
        els.screenTheater.classList.contains('hidden')
      ) {
        return;
      }

      const height =
        typeof liveStats?.height === 'number' && Number.isFinite(liveStats.height) && liveStats.height > 0
          ? Math.round(liveStats.height)
          : els.screenVideo.videoHeight > 0
            ? els.screenVideo.videoHeight
            : null;
      const fps =
        typeof liveStats?.fps === 'number' && Number.isFinite(liveStats.fps) && liveStats.fps >= 0
          ? Math.round(liveStats.fps)
          : null;
      const codec = liveStats?.videoCodec ? formatCodecLabel(liveStats.videoCodec) : '';
      const bitrate =
        typeof liveStats?.videoKbps === 'number' &&
        Number.isFinite(liveStats.videoKbps) &&
        liveStats.videoKbps > 0
          ? formatBitrate(liveStats.videoKbps)
          : '';

      // Viewer-side freeze & black-screen self-heal watchdog:
      // detects 0-pixel black screen (>=1.5s) or frozen last frame (>=2.2s with 0 new decoded frames),
      // requests fresh IDR keyframe + resyncs `<video>`, and escalates to clean re-offer at >=5.5s!
      let viewerStallRecovering = false;
      if (targetId !== 'local' && els.screenVideo.srcObject) {
        const nowMs = Date.now();
        const curDecoded =
          typeof liveStats?.framesDecoded === 'number' && Number.isFinite(liveStats.framesDecoded)
            ? liveStats.framesDecoded
            : null;
        const hasVideoDims = els.screenVideo.videoWidth > 0 && els.screenVideo.videoHeight > 0;
        const remotePeer = state.peers.get(targetId);
        const peerStillLive = !remotePeer || remotePeer.online !== false;

        if (!viewerFreezeWatch || viewerFreezeWatch.peerId !== targetId) {
          viewerFreezeWatch = {
            peerId: targetId,
            lastFramesDecoded: curDecoded ?? 0,
            lastProgressAt: nowMs,
            lastKeyframeReqAt: 0,
            lastReofferAt: 0,
          };
        } else {
          const decodedAdvanced =
            curDecoded !== null && curDecoded > viewerFreezeWatch.lastFramesDecoded;
          const rvfcAdvanced = lastRvfcFrameAt > viewerFreezeWatch.lastProgressAt;
          const fpsAlive = fps !== null && fps > 0 && hasVideoDims;
          if (decodedAdvanced || rvfcAdvanced || (curDecoded === null && fpsAlive)) {
            if (curDecoded !== null) viewerFreezeWatch.lastFramesDecoded = curDecoded;
            viewerFreezeWatch.lastProgressAt = nowMs;
          } else if (peerStillLive) {
            const stalledMs = nowMs - viewerFreezeWatch.lastProgressAt;
            const blackScreenStall = !hasVideoDims && stalledMs >= 1_500;
            const frozenFrameStall = stalledMs >= 2_200;
            if (blackScreenStall || frozenFrameStall) {
              viewerStallRecovering = stalledMs >= 2_500 || !hasVideoDims;
              if (nowMs - viewerFreezeWatch.lastKeyframeReqAt >= 2_000) {
                viewerFreezeWatch.lastKeyframeReqAt = nowMs;
                rtc?.requestNativeStreamKeyframe?.(targetId);
                resyncLiveVideoElement(els.screenVideo);
              }
              if (stalledMs >= 5_500 && nowMs - viewerFreezeWatch.lastReofferAt >= 6_000) {
                viewerFreezeWatch.lastReofferAt = nowMs;
                viewerFreezeWatch.lastKeyframeReqAt = nowMs;
                rtc?.requestRemoteScreenStream?.(targetId);
              }
            }
          }
        }
      } else {
        viewerFreezeWatch = null;
      }

      const playoutMs =
        typeof liveStats?.playoutDelayMs === 'number' &&
        Number.isFinite(liveStats.playoutDelayMs) &&
        liveStats.playoutDelayMs >= 0
          ? Math.round(liveStats.playoutDelayMs)
          : null;
      const jitterMs =
        typeof liveStats?.jitterMs === 'number' &&
        Number.isFinite(liveStats.jitterMs) &&
        liveStats.jitterMs >= 0
          ? Math.round(liveStats.jitterMs)
          : null;

      // Proactively crush remote video buffer drift before it accumulates past 26-32 ms.
      // Smooth 1.04x micro-catchup silently drains accumulated WebRTC jitter/sync buffers EVEN
      // when stream audio is active (zero clicks, zero hard seeks!).
      if (targetId !== 'local' && els.screenVideo.srcObject) {
        let bufferedDriftSec = 0;
        try {
          if (els.screenVideo.buffered && els.screenVideo.buffered.length > 0) {
            const liveEnd = els.screenVideo.buffered.end(els.screenVideo.buffered.length - 1);
            if (Number.isFinite(liveEnd)) {
              bufferedDriftSec = liveEnd - els.screenVideo.currentTime;
            }
          }
        } catch {
          // ignore
        }
        // VID-06: Two-tier micro-catchup gated strictly on real buffer accumulation
        // (>75ms gentle 1.02x, >140ms fast 1.04x), never triggering on normal 20-35ms WAN playout
        // (eliminates permanent pitch shift & frame-drop judder!).
        const severeDrift =
          (playoutMs !== null && playoutMs > 140) ||
          bufferedDriftSec > 0.25;
        const highDrift =
          severeDrift ||
          (playoutMs !== null && playoutMs > 75) ||
          bufferedDriftSec > 0.1;
        const settledLow =
          (playoutMs === null || playoutMs <= 35) &&
          bufferedDriftSec <= 0.035;
        if (severeDrift) {
          refreshRtcLatencyHints();
          resyncLiveVideoElement(els.screenVideo, { preservePlaybackRate: true });
          if (els.screenVideo.playbackRate !== 1.04) {
            els.screenVideo.playbackRate = 1.04;
          }
        } else if (highDrift) {
          refreshRtcLatencyHints();
          resyncLiveVideoElement(els.screenVideo, { preservePlaybackRate: true });
          if (els.screenVideo.playbackRate !== 1.02) {
            els.screenVideo.playbackRate = 1.02;
          }
        } else if (settledLow && els.screenVideo.playbackRate !== 1.0) {
          els.screenVideo.playbackRate = 1.0;
        }
      }

      let rttMs: number | null = null;
      if (targetId !== 'local') {
        const ping = state.peerPings.get(targetId);
        if (typeof ping?.rttMs === 'number' && Number.isFinite(ping.rttMs) && ping.rttMs >= 0) {
          rttMs = Math.round(ping.rttMs);
        }
      } else {
        const connectedRtts = Array.from(state.peerPings.values())
          .filter(
            (p) =>
              p.state === 'connected' &&
              typeof p.rttMs === 'number' &&
              Number.isFinite(p.rttMs) &&
              p.rttMs >= 0
          )
          .map((p) => p.rttMs as number);
        if (connectedRtts.length > 0) {
          rttMs = Math.round(Math.max(...connectedRtts));
        }
      }

      // Show true real-time P2P network ms first (instead of Chromium VSync frame-hold delay);
      // full real per-stage pipeline breakdown (Encode/TX/1-way/JB/Decode/E2E/HW) in tooltip.
      const latencyMs = rttMs !== null ? rttMs : playoutMs;
      const parts: string[] = [];
      if (height !== null) parts.push(`${height}p`);
      if (fps !== null) parts.push(`${fps}fps`);
      else if (viewerStallRecovering) parts.push('0fps');
      if (viewerStallRecovering) parts.push('Sincronizando...');
      if (codec) parts.push(codec);
      if (bitrate) parts.push(bitrate);
      if (latencyMs !== null) parts.push(`${latencyMs}ms`);

      const text = parts.join(' · ');
      if (!text) {
        clearTheaterStreamStats();
        return;
      }

      const tipParts: string[] = [];
      if (liveStats?.streamPipeline === 'native-gpu-zero-copy') {
        tipParts.push(
          liveStats.encoderImpl
            ? `Modo: Native GPU Zero-Copy (${liveStats.encoderImpl})`
            : 'Modo: Native GPU Zero-Copy'
        );
      } else if (liveStats?.streamPipeline === 'fallback-webview2') {
        tipParts.push('Modo: Fallback WebView2');
      }
      if (typeof liveStats?.estimatedE2eMs === 'number' && Number.isFinite(liveStats.estimatedE2eMs)) {
        tipParts.push(`E2E: ${liveStats.estimatedE2eMs}ms`);
      }
      if (typeof liveStats?.encodeDelayMs === 'number' && Number.isFinite(liveStats.encodeDelayMs)) {
        tipParts.push(`Encode: ${liveStats.encodeDelayMs}ms`);
      }
      if (
        typeof liveStats?.packetSendDelayMs === 'number' &&
        Number.isFinite(liveStats.packetSendDelayMs)
      ) {
        tipParts.push(`TX: ${liveStats.packetSendDelayMs}ms`);
      }
      if (
        typeof liveStats?.oneWayNetworkMs === 'number' &&
        Number.isFinite(liveStats.oneWayNetworkMs)
      ) {
        tipParts.push(`Rede: ${liveStats.oneWayNetworkMs}ms`);
      }
      if (
        typeof liveStats?.jitterBufferDelayMs === 'number' &&
        Number.isFinite(liveStats.jitterBufferDelayMs)
      ) {
        tipParts.push(`JB: ${liveStats.jitterBufferDelayMs}ms`);
      } else if (playoutMs !== null) {
        tipParts.push(`Playout: ${playoutMs}ms`);
      }
      if (typeof liveStats?.decodeDelayMs === 'number' && Number.isFinite(liveStats.decodeDelayMs)) {
        tipParts.push(`Decode: ${liveStats.decodeDelayMs}ms`);
      }
      if (targetId !== 'local' && liveVideoRenderDelayMs !== null) {
        tipParts.push(`Render: ${liveVideoRenderDelayMs}ms`);
      }
      if (rttMs !== null) tipParts.push(`RTT: ${rttMs}ms`);
      if (jitterMs !== null) tipParts.push(`Jitter: ${jitterMs}ms`);
      if (typeof liveStats?.packetLossPct === 'number' && Number.isFinite(liveStats.packetLossPct)) {
        tipParts.push(`Perda: ${liveStats.packetLossPct}%`);
      }
      if (typeof liveStats?.framesDropped === 'number' && liveStats.framesDropped > 0) {
        tipParts.push(`Drops: ${liveStats.framesDropped}`);
      }
      const implName = liveStats?.encoderImpl || liveStats?.decoderImpl || null;
      if (liveStats?.hwAccelerated === true) {
        tipParts.push(implName ? `HW (${implName})` : 'HW');
      } else if (liveStats?.hwAccelerated === false) {
        tipParts.push(implName ? `SW (${implName})` : 'SW');
      } else if (implName) {
        tipParts.push(implName);
      }
      if (
        liveStats?.qualityLimitationReason &&
        liveStats.qualityLimitationReason !== 'none'
      ) {
        tipParts.push(`Lim: ${liveStats.qualityLimitationReason}`);
      }
      if (targetId === 'local') {
        tipParts.push('Qualidade: travada');
      }

      if (text !== lastTheaterStatsText || els.theaterStreamStats.classList.contains('hidden')) {
        lastTheaterStatsText = text;
        els.theaterStreamStats.textContent = text;
        els.theaterStreamStats.classList.remove('hidden');
      }
      if (tipParts.length > 0) {
        els.theaterStreamStats.title = tipParts.join(' · ');
      } else {
        els.theaterStreamStats.removeAttribute('title');
      }
    } finally {
      theaterStatsBusy = false;
    }
  }

  function resumeActiveVideosOnVisible(): void {
    refreshRtcLatencyHints();
    if (!els.screenTheater.classList.contains('hidden') && els.screenVideo.srcObject) {
      resyncLiveVideoElement(els.screenVideo);
      if (state.watchingStreamPeerId && state.watchingStreamPeerId !== 'local') {
        getRtc()?.requestNativeStreamKeyframe?.(state.watchingStreamPeerId);
      }
      void refreshTheaterStreamStats();
    }
    const gridVids = els.voiceGrid.querySelectorAll<HTMLVideoElement>('video');
    for (const vid of gridVids) {
      if (vid.srcObject) {
        resyncLiveVideoElement(vid);
      }
    }
  }

  function showScreenModalError(html: string): void {
    if (!html) {
      els.screenErrorBanner.classList.add('hidden');
      els.screenErrorBanner.innerHTML = '';
      return;
    }
    els.screenErrorBanner.innerHTML = html;
    els.screenErrorBanner.classList.remove('hidden');
  }

  function stopNativeScreenPump({ stopBackend = true } = {}): void {
    if (nativeScreenPump) {
      const p = nativeScreenPump;
      nativeScreenPump = null;
      p.stop();
    }
    if (stopBackend && bridge.stopNativeScreenCapture) {
      void runNativeCommand(() => bridge.stopNativeScreenCapture!()).catch(() => {});
    }
  }

  function hasNativeScreenCapture(): boolean {
    return (
      bridge.platform === 'desktop' &&
      typeof bridge.startNativeScreenCapture === 'function' &&
      typeof bridge.readNativeScreenFrame === 'function'
    );
  }

  function setElementVisibility(el: HTMLElement, visible: boolean): void {
    el.classList.toggle('hidden', !visible);
    el.hidden = !visible;
    if (visible) {
      el.removeAttribute('aria-hidden');
    } else {
      el.setAttribute('aria-hidden', 'true');
    }
  }

  function refreshCodecProbeStatusUi(): void {
    const statusEl = els.screenCodecStatus;
    if (!statusEl) return;
    if (!cachedHwEncoderProbe) {
      statusEl.textContent = 'Detectando capacidades de codec GPU (H.264 / VP9 / AV1 / HDR)...';
      if (!hwEncoderProbePromise && bridge.probeNativeHwEncoders) {
        hwEncoderProbePromise = bridge
          .probeNativeHwEncoders()
          .then((res) => {
            cachedHwEncoderProbe = res;
            if (!isDestroyed()) refreshCodecProbeStatusUi();
            return res;
          })
          .catch(() => null);
      }
      return;
    }
    const p = cachedHwEncoderProbe;
    const hwList: string[] = [];
    const codecs = p.supportedCodecs ?? [];
    for (const c of codecs) {
      if (c.hwAvailable) hwList.push(c.codec.toUpperCase());
    }
    if (hwList.length === 0 && p.zeroCopyVram) hwList.push('H264');
    const gpuName = p.gpuAdapterName ? `${p.gpuAdapterName} · ` : '';
    const hdrTag = p.hdrSupported ? 'HDR10 pronto' : 'SDR BT.709';
    const maxFpsTag = `${p.maxSupportedFps ?? 60}fps máx`;
    statusEl.textContent =
      hwList.length > 0
        ? `${gpuName}HW: ${hwList.join(' / ')} · ${hdrTag} · ${maxFpsTag}`
        : `${gpuName}Modo software nativo / fallback · H.264 universal`;
  }

  function syncDesktopScreenTuningUI(): void {
    const tuningEl = $opt('screen-desktop-tuning');
    if (!tuningEl) return;
    const allowDesktop = hasNativeScreenCapture();
    tuningEl.classList.toggle('hidden', !allowDesktop);
    tuningEl.hidden = !allowDesktop;
    tuningEl.setAttribute('aria-hidden', String(!allowDesktop));
    if (!allowDesktop) return;
    tuningEl.querySelectorAll<HTMLElement>('[data-screen-fps]').forEach((btn) => {
      const active = Number(btn.dataset.screenFps) === state.desktopScreenFps;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    tuningEl.querySelectorAll<HTMLElement>('[data-screen-content]').forEach((btn) => {
      const active = btn.dataset.screenContent === state.desktopScreenContentHint;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    els.screenCodecGroup.querySelectorAll<HTMLElement>('[data-screen-codec]').forEach((btn) => {
      const active = btn.dataset.screenCodec === state.desktopScreenCodec;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    els.screenCaptureBackendGroup
      .querySelectorAll<HTMLElement>('[data-screen-backend]')
      .forEach((btn) => {
        const active = btn.dataset.screenBackend === state.desktopScreenCaptureBackend;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    els.optScreenHdr.checked = state.desktopScreenHdr;
    els.optScreenDynamicRes.checked = state.desktopScreenDynamicRes;
    els.optScreenAdaptivePlayout.checked = state.desktopScreenAdaptivePlayout;
    refreshCodecProbeStatusUi();
  }

  function renderScreenPresets(): void {
    const allowDesktop = hasNativeScreenCapture();
    const presets = allowDesktop ? DESKTOP_SCREEN_PRESETS : SCREEN_PRESETS;
    state.selectedScreenPreset = resolveScreenPresetKey(state.selectedScreenPreset, allowDesktop);
    els.screenPresetGrid.dataset.presetCount = String(Object.keys(presets).length);
    els.screenPresetGrid.innerHTML = renderScreenPresetsHtml(
      state.selectedScreenPreset,
      presets,
      allowDesktop ? { fpsOverride: state.desktopScreenFps } : undefined
    );
    syncDesktopScreenTuningUI();
  }

  function syncScreenAudioToggleUI(): void {
    const nativeCap = hasNativeScreenCapture();
    const mobileCap = isMobileDevice();
    if (nativeCap) {
      // Desktop (Full Screen & Window): captures isolated zero-echo audio ON by default
      // (Monitor: EXCLUDE_TARGET_PROCESS_TREE(WebView2); Window: INCLUDE_TARGET_PROCESS_TREE(target_pid))
      // — option checkbox removed from Desktop modal in both modes.
      setElementVisibility(els.screenAudioRow, false);
      els.screenAudioToggle.disabled = true;
      els.screenAudioToggle.checked = true;
      els.screenAudioRow.classList.remove('is-disabled');
      return;
    }
    setElementVisibility(els.screenAudioRow, true);
    if (mobileCap) {
      els.screenAudioToggle.disabled = false;
      els.screenAudioToggle.checked = state.screenIncludeAudio;
      els.screenAudioRow.classList.remove('is-disabled');
      els.screenAudioLabel.textContent = 'Incluir áudio da guia/app (quando suportado)';
      return;
    }
    els.screenAudioToggle.disabled = false;
    els.screenAudioToggle.checked = state.screenIncludeAudio;
    els.screenAudioRow.classList.remove('is-disabled');
    els.screenAudioLabel.textContent =
      'Incluir áudio somente da guia ou janela transmitida (sem sua voz · 48kHz estéreo)';
  }

  function setScreenCaptureMode(mode?: 'native' | 'window'): void {
    const nativeCap = hasNativeScreenCapture();
    if (!nativeCap) {
      // Web site remains 100% unchanged: Full Screen selector hidden, always Tab / Window mode.
      state.screenCaptureMode = 'window';
      setElementVisibility(els.screenModeTabs, false);
      setElementVisibility(els.btnScreenModeNative, false);
      setElementVisibility(els.screenMonitorWrap, false);
      setElementVisibility(els.screenWindowWrap, false);
      els.screenModeTabs.querySelectorAll<HTMLElement>('[data-screen-mode]').forEach((btn) => {
        const active = btn.dataset.screenMode === 'window';
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      });
      syncScreenAudioToggleUI();
      return;
    }

    // Desktop (.exe): dynamically reveal Full Screen (default) + Window mode tabs & selectors
    state.screenCaptureMode = mode === 'window' ? 'window' : 'native';
    els.btnScreenModeNative.textContent = 'Tela Inteira';
    els.btnScreenModeWindow.textContent = 'Janela';
    setElementVisibility(els.screenModeTabs, true);
    setElementVisibility(els.btnScreenModeNative, true);
    els.screenModeTabs.querySelectorAll<HTMLElement>('[data-screen-mode]').forEach((btn) => {
      const active = btn.dataset.screenMode === state.screenCaptureMode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    const isMonitorMode = state.screenCaptureMode === 'native';
    setElementVisibility(els.screenMonitorWrap, isMonitorMode);
    setElementVisibility(els.screenWindowWrap, !isMonitorMode);
    if (isMonitorMode && state.nativeScreens.length === 0) {
      void refreshNativeScreensList();
    } else if (!isMonitorMode && state.nativeWindows.length === 0) {
      void refreshNativeWindowsList();
    }
    syncScreenAudioToggleUI();
  }

  async function refreshNativeScreensList(): Promise<void> {
    if (!hasNativeScreenCapture() || !bridge.listNativeScreens) return;
    const revision = ++screenListSeq;
    try {
      const list = await bridge.listNativeScreens();
      if (revision !== screenListSeq || isDestroyed()) return;
      state.nativeScreens = list;
      if (list.length === 0) {
        state.selectedNativeScreenIndex = 0;
        els.screenMonitorSelect.innerHTML = '<option value="0">Monitor Principal</option>';
        return;
      }
      if (!list.some((s) => s.index === state.selectedNativeScreenIndex)) {
        state.selectedNativeScreenIndex = list[0]?.index ?? 0;
      }
      els.screenMonitorSelect.innerHTML = list
        .map((s) => {
          const suffix = s.width > 0 && s.height > 0 ? ` (${s.width}×${s.height})` : '';
          const label = `${s.name}${s.name.includes('×') ? '' : suffix}`;
          return `<option value="${s.index}" ${s.index === state.selectedNativeScreenIndex ? 'selected' : ''}>${escapeHtml(label)}</option>`;
        })
        .join('');
    } catch {
      if (revision !== screenListSeq || isDestroyed()) return;
      state.nativeScreens = [];
      state.selectedNativeScreenIndex = 0;
      els.screenMonitorSelect.innerHTML = '<option value="0">Monitor Principal</option>';
    }
  }

  async function refreshNativeWindowsList(): Promise<void> {
    if (!hasNativeScreenCapture() || !bridge.listNativeWindows) return;
    const revision = ++windowListSeq;
    try {
      const list = await bridge.listNativeWindows();
      if (revision !== windowListSeq || isDestroyed()) return;
      state.nativeWindows = list;
      if (list.length === 0) {
        state.selectedNativeWindowHwnd = null;
        els.screenWindowSelect.innerHTML = '<option value="">Nenhuma janela aberta encontrada</option>';
        return;
      }
      if (!list.some((w) => w.hwnd === state.selectedNativeWindowHwnd)) {
        state.selectedNativeWindowHwnd = list[0]?.hwnd ?? null;
      }
      els.screenWindowSelect.innerHTML = list
        .map((w) => {
          const shortTitle = w.title.length > 64 ? `${w.title.slice(0, 61)}...` : w.title;
          const label = `${shortTitle} (${w.width}×${w.height})`;
          return `<option value="${w.hwnd}" ${w.hwnd === state.selectedNativeWindowHwnd ? 'selected' : ''}>${escapeHtml(label)}</option>`;
        })
        .join('');
    } catch {
      if (revision !== windowListSeq || isDestroyed()) return;
      state.nativeWindows = [];
      state.selectedNativeWindowHwnd = null;
      els.screenWindowSelect.innerHTML = '<option value="">Erro ao listar janelas abertas</option>';
    }
  }

  async function refreshNativeSourcesList(): Promise<void> {
    if (!hasNativeScreenCapture()) {
      els.screenSourceBlock.classList.add('hidden');
      return;
    }
    els.screenSourceBlock.classList.remove('hidden');
    await Promise.all([refreshNativeScreensList(), refreshNativeWindowsList()]);
    if (isDestroyed()) return;
    setScreenCaptureMode(state.screenCaptureMode);
  }

  function openScreenShareModal(): void {
    if (state.isStartingScreen) return;
    if (state.localScreenStream) {
      if (performance.now() - state.screenStartedAt < 700) return;
      stopScreenShare();
      return;
    }
    renderScreenPresets();
    const screenMobileHint = $opt('screen-mobile-hint');
    const btnConfirmScreen = $opt<HTMLButtonElement>('btn-confirm-screen');
    const screenModalSub = els.modalScreen.querySelector<HTMLElement>('.modal-sub');
    if (hasNativeScreenCapture()) {
      showScreenModalError('');
      screenMobileHint?.classList.add('hidden');
      if (btnConfirmScreen) btnConfirmScreen.disabled = false;
      if (screenModalSub) {
        screenModalSub.textContent =
          '720p a 4K · 30/60/90/120fps · H.264/VP9/AV1 · HDR · GPU Zero-Copy';
      }
      els.screenSourceBlock.classList.remove('hidden');
      syncDesktopScreenTuningUI();
      setScreenCaptureMode(state.screenCaptureMode);
      void refreshNativeSourcesList();
    } else if (!window.isSecureContext) {
      els.screenSourceBlock.classList.add('hidden');
      screenMobileHint?.classList.add('hidden');
      if (btnConfirmScreen) btnConfirmScreen.disabled = true;
      syncScreenAudioToggleUI();
      showScreenModalError(
        '<strong>Contexto inseguro (HTTP):</strong> captura de tela exige <code>https://</code>, <code>http://localhost</code> ou o app desktop RiDisc.'
      );
    } else if (!navigator.mediaDevices?.getDisplayMedia) {
      els.screenSourceBlock.classList.add('hidden');
      screenMobileHint?.classList.add('hidden');
      if (btnConfirmScreen) btnConfirmScreen.disabled = true;
      syncScreenAudioToggleUI();
      showScreenModalError(
        '<strong>Captura de tela indisponível neste navegador ou dispositivo móvel.</strong> Use Chrome no Android, ou Chrome, Edge, Brave, Firefox ou Safari em um computador.'
      );
    } else if (isMobileDevice()) {
      els.screenSourceBlock.classList.add('hidden');
      showScreenModalError('');
      if (btnConfirmScreen) btnConfirmScreen.disabled = false;
      syncScreenAudioToggleUI();
      if (screenMobileHint) {
        screenMobileHint.textContent =
          'Modo celular ativo (30 fps otimizado). No Android, desmarque o áudio do sistema se a captura encerrar ou falhar.';
        screenMobileHint.classList.remove('hidden');
      }
    } else {
      // Web Desktop: hide source-mode tabs cleanly; show 720p60 preset + isolated Tab/Window audio toggle directly
      els.screenSourceBlock.classList.add('hidden');
      screenMobileHint?.classList.add('hidden');
      if (btnConfirmScreen) btnConfirmScreen.disabled = false;
      showScreenModalError('');
      setScreenCaptureMode('window');
    }
    modalFocusTrap.open(els.modalScreen);
  }

  async function buildNativeScreenMediaStream(opts: {
    screenIndex?: number;
    windowHwnd?: number | null;
    includeAudio: boolean;
  }): Promise<{ stream: MediaStream; backend: string; hasAudio: boolean }> {
    const request = screenSeq;
    const isCancelled = () => request !== screenSeq || isDestroyed() || !state.joined;
    const mod = await import('./native-screen-stream.js');
    const isWindowCapture = typeof opts.windowHwnd === 'number' && opts.windowHwnd !== 0;
    const basePreset = getScreenPresetConfig(state.selectedScreenPreset, true);
    return runNativeCommand(() => mod.buildNativeScreenMediaStream({
      bridge,
      preset: {
        ...basePreset,
        frameRate: state.desktopScreenFps,
      },
      screenIndex: opts.screenIndex,
      windowHwnd: opts.windowHwnd,
      includeAudio: opts.includeAudio,
      contentHint: state.desktopScreenContentHint,
      // Only tear down the JS pump here; Rust NativeScreenManager::start() stops any previous backend
      // capture atomically inside its mutex (avoids async stop_native_screen_capture racing start!).
      isCancelled,
      onBeforeStart: () => {
        if (isCancelled()) throw new DOMException('Captura cancelada.', 'AbortError');
        stopNativeScreenPump({ stopBackend: false });
      },
      onSetPump: (pump) => {
        nativeScreenPump = pump;
      },
      onCaptureEnded: () => {
        if (isCancelled()) return;
        stopScreenShare({ silent: true });
        toast(
          isWindowCapture ? 'A janela transmitida foi fechada.' : 'A transmissão de tela foi encerrada.',
          'info',
          3500
        );
      },
    }));
  }

  async function attachLocalScreenStream(
    stream: MediaStream,
    {
      isNative = false,
      isNativeMonitor = false,
      includeAudio = false,
    }: { isNative?: boolean; isNativeMonitor?: boolean; includeAudio?: boolean } = {}
  ): Promise<void> {
    const request = screenSeq;
    const voice = state.profile.voiceChannel;
    const community = state.activeCommunityId;
    const isCurrent = () =>
      request === screenSeq && !isDestroyed() && state.joined && Boolean(voice) &&
      state.profile.voiceChannel === voice && state.activeCommunityId === community;
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState === 'ended') {
      for (const t of stream.getTracks()) t.stop();
      if (!isNative && hasNativeScreenCapture()) {
        try {
          const nativeRes = await buildNativeScreenMediaStream({
            screenIndex: state.selectedNativeScreenIndex,
            includeAudio: true,
          });
          if (!isCurrent()) return;
          await attachLocalScreenStream(nativeRes.stream, {
            isNative: true,
            isNativeMonitor: true,
            includeAudio: true,
          });
          toast('Transmissão ativada via captura nativa Windows!', 'ok');
          return;
        } catch (err) {
          if (!isCurrent()) return;
          const msg =
            typeof err === 'string' && err.trim()
              ? err.trim()
              : err instanceof Error && err.message
                ? err.message
                : 'A captura de vídeo foi encerrada pelo sistema antes de iniciar.';
          toast(msg, 'err', 4500);
          return;
        }
      }
      if (isNative) stopScreenShare({ silent: true });
      toast('A captura de vídeo foi encerrada pelo sistema antes de iniciar.', 'err', 4500);
      return;
    }

    const vSettings = (videoTrack.getSettings?.() ?? {}) as MediaTrackSettings & {
      displaySurface?: string;
    };

    // Web legacy Full Screen ('monitor') has NO OS process-tree exclusion API, so Web MUST strip
    // audio if a browser ignores monitorTypeSurfaces:'exclude'.
    // Desktop (.exe) native Full Screen uses Windows WASAPI
    // PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE(webview2_browser_pid),
    // which captures 100% of game/app/browser/system audio while mathematically excluding
    // RiDisc's WebView2 AudioService (0% viewer self-voice echo, 0% streamer sidetone).
    const isWebLegacyMonitorSurface = !isNative && vSettings.displaySurface === 'monitor';
    let strippedMonitorAudio = false;
    // Exclude the call's own tracks before stopping any unwanted display audio.
    let activeStream = audio.stripLocalMicTracksFromScreenStream(stream, [
      state.rawMicStream, state.localVoiceStream, getStandaloneMicTestStream(),
    ]).stream;
    if (isWebLegacyMonitorSurface || !includeAudio) {
      const audioTracks = activeStream.getAudioTracks();
      if (audioTracks.length > 0) {
        strippedMonitorAudio = isWebLegacyMonitorSurface;
        for (const a of audioTracks) {
          try {
            a.stop();
          } catch {
            // ignore
          }
        }
      }
      activeStream = new MediaStream([videoTrack]);
    }

    clearScreenSurfaceGuard();
    state.localScreenStream = activeStream;
    if (pendingScreenStream === stream) pendingScreenStream = null;
    unregisterLocalScreenTracks?.();
    unregisterLocalScreenTracks = audio.registerLocalTrackIds(activeStream);
    state.screenStartedAt = performance.now();
    state.profile.screenSharing = true;
    bumpStateSeq();
    state.activeVoiceView = state.profile.voiceChannel ?? state.activeVoiceView;

    // Register 'ended' listener IMMEDIATELY before any await so Android/iOS MediaProjection termination is never missed
    videoTrack.addEventListener('ended', () => {
      if (state.localScreenStream !== activeStream && state.localScreenStream?.getVideoTracks()[0] !== videoTrack) {
        return;
      }
      const aliveMs = performance.now() - state.screenStartedAt;
      if (!isNative && aliveMs < 2500 && hasNativeScreenCapture()) {
        clearScreenSurfaceGuard();
        for (const t of activeStream.getTracks()) t.stop();
        state.localScreenStream = null;
        void (async () => {
          try {
            const nativeRes = await buildNativeScreenMediaStream({
              screenIndex: state.selectedNativeScreenIndex,
              includeAudio: true,
            });
            if (!isCurrent()) return;
            await attachLocalScreenStream(nativeRes.stream, {
              isNative: true,
              isNativeMonitor: true,
              includeAudio: true,
            });
            toast('Transmissão recuperada via captura nativa Windows!', 'ok', 4000);
          } catch {
            if (isCurrent()) stopScreenShare();
          }
        })();
        return;
      }
      stopScreenShare();
    });

    const preset = getScreenPresetConfig(state.selectedScreenPreset, isNative || hasNativeScreenCapture());

    // NEVER call videoTrack.applyConstraints() on mobile (kills Android MediaProjection) OR on
    // desktop monitor/window surfaces (kills WGC/DXGI full-screen/window tracks on Windows!).
    // Encoder downscaling for 1440p/4K monitors is handled safely via scaleResolutionDownBy in RTCMesh.
    if (
      !isNative &&
      !isMobileDevice() &&
      vSettings.displaySurface === 'browser' &&
      (!vSettings.frameRate || vSettings.frameRate < preset.frameRate)
    ) {
      await videoTrack
        .applyConstraints({
          frameRate: { ideal: preset.frameRate },
        })
        .catch(() => {});
      if (
        !isCurrent() ||
        (videoTrack.readyState as MediaStreamTrackState) === 'ended' ||
        state.localScreenStream !== activeStream
      ) {
        if (state.localScreenStream === activeStream) {
          stopScreenShare({ silent: true });
        }
        return;
      }
      // The browser's surface switcher remains available during applyConstraints.
      if (activeStream.getAudioTracks().length && videoTrack.getSettings?.().displaySurface === 'monitor') {
        for (const track of activeStream.getAudioTracks()) track.stop();
        strippedMonitorAudio = true;
        activeStream = new MediaStream([videoTrack]);
        state.localScreenStream = activeStream;
        unregisterLocalScreenTracks?.();
        unregisterLocalScreenTracks = audio.registerLocalTrackIds(activeStream);
      }
    }

    const screenContentHint: 'motion' | 'detail' =
      isNative || hasNativeScreenCapture() ? state.desktopScreenContentHint : 'motion';
    const screenRtcOpts = {
      mobileSafe: isMobileDevice(),
      ...(isNative || hasNativeScreenCapture()
        ? { targetFps: state.desktopScreenFps, contentHint: screenContentHint }
        : {}),
    };

    try {
      videoTrack.contentHint = screenContentHint;
    } catch {
      // ignore
    }

    const screenAudioTrack = activeStream.getAudioTracks()[0];
    if (screenAudioTrack) {
      try {
        screenAudioTrack.contentHint = 'music';
      } catch {
        // ignore
      }
    }

    // Mid-stream surfaceSwitching guard: if user switches an audio-bearing tab/window capture
    // over to Full Screen ('monitor'), immediately stop & remove all screen audio tracks!
    if (!isNative && activeStream.getAudioTracks().length > 0) {
      let guardFired = false;
      const checkSurfaceSwitch = (): void => {
        if (guardFired) return;
        if (state.localScreenStream !== activeStream || videoTrack.readyState === 'ended') {
          clearScreenSurfaceGuard();
          return;
        }
        const curSurface = (
          videoTrack.getSettings?.() as (MediaTrackSettings & { displaySurface?: string }) | undefined
        )?.displaySurface;
        if (curSurface !== 'monitor') return;

        guardFired = true;
        clearScreenSurfaceGuard();
        for (const a of activeStream.getAudioTracks()) {
          try {
            a.stop();
          } catch {
            // ignore
          }
        }
        const videoOnly = new MediaStream([videoTrack]);
        state.localScreenStream = videoOnly;
        unregisterLocalScreenTracks?.();
        unregisterLocalScreenTracks = audio.registerLocalTrackIds(videoOnly);
        getRtc()?.setLocalScreenStream(videoOnly, state.selectedScreenPreset, screenRtcOpts);
        toast('Troca para Tela Inteira detectada — áudio removido automaticamente (zero eco).', 'info', 4500);
        renderAll();
      };

      videoTrack.addEventListener('configurationchange', checkSurfaceSwitch);
      const pollId = setInterval(checkSurfaceSwitch, 500);
      screenSurfaceGuardCleanup = () => {
        videoTrack.removeEventListener('configurationchange', checkSurfaceSwitch);
        clearInterval(pollId);
      };
    }

    getRtc()?.setLocalScreenStream(activeStream, state.selectedScreenPreset, screenRtcOpts);
    syncStreamActiveBodyClass();
    void syncVoiceStateToBridge();

    audio.play('stream-start');
    if (strippedMonitorAudio) {
      toast(
        'Tela Inteira iniciada sem som (zero eco). Para compartilhar som, use Guia ou Janela.',
        'info',
        5000
      );
    } else if (isNative && isNativeMonitor) {
      toast(
        activeStream.getAudioTracks().length > 0
          ? 'Tela Inteira iniciada com áudio (sua voz isolada)!'
          : 'Tela Inteira iniciada (sem som)!',
        'ok'
      );
    } else {
      toast('Transmissão de tela iniciada!', 'ok');
    }
    renderAll();
  }

  function hasNativeZeroCopyEngine(): boolean {
    return (
      bridge.platform === 'desktop' &&
      typeof bridge.nativeRtcStartBroadcast === 'function' &&
      typeof bridge.nativeRtcAddPeer === 'function' &&
      typeof bridge.nativeRtcAcceptAnswer === 'function' &&
      typeof bridge.nativeRtcStopBroadcast === 'function'
    );
  }

  function isNativeBroadcastActive(): boolean {
    return Boolean(nativeBroadcastSession);
  }

  async function getNativeBroadcastStats(): Promise<NativeBroadcastStats | null> {
    const session = nativeBroadcastSession;
    if (!session || !bridge.nativeRtcGetStats) return null;
    const stats = await bridge.nativeRtcGetStats().catch(() => null);
    if (isDestroyed() || session !== nativeBroadcastSession) return null;
    const id = (stats as { sessionId?: string } | null)?.sessionId;
    return id && id !== session.sessionId ? null : stats;
  }

  function onPeerRtcConnected(peerId: string): void {
    if (!nativeBroadcastSession) return;
    const st = nativeBroadcastPeerState.get(peerId);
    if (st && !st.answered) {
      // Earlier pre-connect offer may have been dropped before the viewer's P2P link or
      // admission gate was ready — immediately re-send a fresh offer over the live link!
      void negotiateNativeBroadcastPeer(peerId, { force: true });
    } else {
      syncNativeBroadcastPeers();
    }
  }

  function removeNativeBroadcastPeer(peerId: string): void {
    if (nativeBroadcastPeers.delete(peerId)) {
      const sessionId = nativeBroadcastSession?.sessionId;
      nativeBroadcastPeerState.delete(peerId);
      if (sessionId) void runPeerCommand(peerId, async () => {
        await bridge.nativeRtcRemovePeer?.({ peerId, sessionId });
      }).catch(() => {});
    }
  }

  function refreshBroadcastPeersOnNetworkChange(): void {
    // Refresh active native screen broadcast peers whose UDP path broke on OS IP switch:
    // strictly await removePeer IPC before syncNativeBroadcastPeers() so a slow remove
    // can never race against and kill the newly negotiated peer session!
    if (nativeBroadcastSession && nativeBroadcastPeers.size > 0) {
      const sid = nativeBroadcastSession.sessionId;
      const peersToRefresh = Array.from(nativeBroadcastPeers);
      for (const pid of peersToRefresh) {
        nativeBroadcastPeers.delete(pid);
        nativeBroadcastPeerState.delete(pid);
      }
      void Promise.allSettled(
        peersToRefresh.map(pid => runPeerCommand(pid, async () => {
          await bridge.nativeRtcRemovePeer?.({ peerId: pid, sessionId: sid });
        }))
      ).then(() => {
        if (!isDestroyed() && nativeBroadcastSession?.sessionId === sid) {
          syncNativeBroadcastPeers();
        }
      });
    }
  }

  function handleNativeBroadcastSourceClosed(sessionId?: string): void {
    if (isDestroyed()) return;
    if (!nativeBroadcastSession) {
      if (state.isStartingScreen && sessionId) closedDuringStart.add(sessionId);
      return;
    }
    if (sessionId && nativeBroadcastSession.sessionId !== sessionId) return;
    stopScreenShare({ silent: true });
    toast('A janela transmitida foi fechada.', 'info', 3500);
  }

  function startNativeBroadcastWatchdog(sessionId: string): void {
    if (nativeBroadcastWatchdogTimer) {
      clearInterval(nativeBroadcastWatchdogTimer);
      nativeBroadcastWatchdogTimer = null;
    }
    if (!bridge.nativeRtcGetStats) return;
    let polling = false;
    nativeBroadcastWatchdogTimer = setInterval(() => {
      if (isDestroyed() || nativeBroadcastSession?.sessionId !== sessionId) {
        if (nativeBroadcastWatchdogTimer) {
          clearInterval(nativeBroadcastWatchdogTimer);
          nativeBroadcastWatchdogTimer = null;
        }
        return;
      }
      if (polling) return;
      polling = true;
      void getNativeBroadcastStats()
        .then((stats) => {
          if (isDestroyed() || nativeBroadcastSession?.sessionId !== sessionId) return;
          if (stats && (stats.sourceClosed || !stats.active)) {
            handleNativeBroadcastSourceClosed(sessionId);
            return;
          }
          // Self-heal viewers whose native WebRTC stream offer was dropped or stalled during rejoin
          const rtc = getRtc();
          if (stats && rtc) {
            syncNativeBroadcastPeers();
            const now = Date.now();
            const statsByPeer = new Map(stats.peers.map((p) => [p.peerId, p]));
            for (const [pid, st] of Array.from(nativeBroadcastPeerState.entries())) {
              if (st.sessionId !== sessionId || st.inFlight || st.accepting) continue;
              const mainEntry = rtc.peers.get(pid);
              const mainConnected = Boolean(
                mainEntry &&
                  (mainEntry.pc.connectionState === 'connected' ||
                    mainEntry.pc.iceConnectionState === 'connected' ||
                    mainEntry.pc.iceConnectionState === 'completed' ||
                    mainEntry.dc?.readyState === 'open')
              );
              if (!mainConnected) continue;
              const pStats = statsByPeer.get(pid);
              const unansweredTooLong = !st.answered && now - st.offeredAt >= 4_500;
              const iceNeverConnected =
                st.answered && (!pStats || !pStats.connected) && now - st.offeredAt >= 6_500;
              if (unansweredTooLong || iceNeverConnected) {
                void negotiateNativeBroadcastPeer(pid, { force: true });
              }
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          polling = false;
        });
    }, 1500);
  }

  function stopNativeZeroCopyBroadcast({
    notifyPeers = true,
    stopBackend = true,
  }: { notifyPeers?: boolean; stopBackend?: boolean } = {}): Promise<void> {
    if (nativeBroadcastWatchdogTimer) {
      clearInterval(nativeBroadcastWatchdogTimer);
      nativeBroadcastWatchdogTimer = null;
    }
    const prevSession = nativeBroadcastSession;
    nativeBroadcastSession = null;
    nativeBroadcastParams = null;
    const rtc = getRtc();
    rtc?.setExternalRealtimeMediaActive(false);

    if (notifyPeers && prevSession && rtc) {
      for (const peerId of nativeBroadcastPeers) {
        rtc.sendNativeStreamSignal(peerId, {
          type: 'native-stream-signal',
          action: 'stop',
          sessionId: prevSession.sessionId,
        });
      }
    }
    nativeBroadcastPeers.clear();
    nativeBroadcastPeerState.clear();
    nativePeerIdle.clear();

    nativeLocalPreviewConnecting = false;
    nativeLocalPreviewLive = false;
    if (nativeLocalPreviewPc) {
      const lpc = nativeLocalPreviewPc;
      nativeLocalPreviewPc = null;
      lpc.ontrack = null;
      lpc.onicecandidate = null;
      lpc.onconnectionstatechange = null;
      try {
        for (const r of lpc.getReceivers()) {
          try {
            r.track?.stop();
          } catch {
            // ignore
          }
        }
        lpc.close();
      } catch {
        // ignore
      }
      if (prevSession) {
        void bridge
          .nativeRtcRemovePeer?.({
            peerId: NATIVE_PREVIEW_PEER_ID,
            sessionId: prevSession.sessionId,
          })
          .catch(() => {});
      }
    }

    if (nativeBroadcastAudioCleanup) {
      const cleanup = nativeBroadcastAudioCleanup;
      nativeBroadcastAudioCleanup = null;
      try {
        cleanup();
      } catch {
        // ignore
      }
    }

    if (stopBackend && prevSession && bridge.nativeRtcStopBroadcast) {
      return runNativeCommand(() => bridge.nativeRtcStopBroadcast!()).catch(() => {});
    }
    return Promise.resolve();
  }

  function eligibleViewers(rtc: RTCMesh): Set<string> {
    const localVoice = state.profile.voiceChannel;
    if (!localVoice || !state.joined || !state.profile.screenSharing) return new Set();
    const viewers = new Set(rtc.getVoiceChannelPeerIds());
    for (const [pid, peer] of state.peers) {
      if (peer.online && peer.voiceChannel === localVoice &&
          (!peer.communityId || peer.communityId === state.activeCommunityId)) viewers.add(pid);
      else viewers.delete(pid);
    }
    viewers.delete(state.peerId);
    return viewers;
  }

  async function negotiateNativeBroadcastPeer(
    peerId: string,
    { force = false }: { force?: boolean } = {}
  ): Promise<void> {
    const session = nativeBroadcastSession;
    const rtc = getRtc();
    if (!session || !rtc || !bridge.nativeRtcAddPeer || !peerId || peerId === state.peerId) return;
    const prevState = nativeBroadcastPeerState.get(peerId);
    if (!force && nativeBroadcastPeers.has(peerId)) return;
    if (prevState?.inFlight || prevState?.accepting) return;
    if (force && prevState && Date.now() - prevState.offeredAt < 1200) return;

    const sessionId = session.sessionId;
    const entryState = {
      offeredAt: Date.now(),
      answered: false,
      sessionId,
      inFlight: true,
      accepting: false,
    };
    nativeBroadcastPeers.add(peerId);
    nativeBroadcastPeerState.set(peerId, entryState);
    try {
      const offer = await runPeerCommand(peerId, async () => {
        if (nativeBroadcastPeerState.get(peerId) !== entryState) return null;
        return bridge.nativeRtcAddPeer!({ peerId, sessionId, iceServers: rtc.getIceServers() });
      });
      if (!offer || nativeBroadcastPeerState.get(peerId) !== entryState) return;
      if (
        isDestroyed() ||
        nativeBroadcastSession?.sessionId !== sessionId ||
        rtc !== getRtc() || !eligibleViewers(rtc).has(peerId)
      ) {
        removeNativeBroadcastPeer(peerId);
        return;
      }
      entryState.inFlight = false;
      entryState.offeredAt = Date.now();
      const rawCodec = typeof session.codec === 'string' ? session.codec.trim().toLowerCase() : '';
      const offerCodec = rawCodec === 'av1' ? 'AV1' : rawCodec === 'vp9' ? 'VP9' : 'H264';
      rtc.sendNativeStreamSignal(peerId, {
        type: 'native-stream-signal',
        action: 'offer',
        sessionId,
        sdp: offer.sdp,
        width: session.width,
        height: session.height,
        fps: session.fps,
        codec: offerCodec,
        encoderName: session.encoderName,
        zeroCopyVram: session.zeroCopyVram,
      });
    } catch {
      if (nativeBroadcastPeerState.get(peerId) === entryState) removeNativeBroadcastPeer(peerId);
    }
  }

  function syncNativeBroadcastPeers(): void {
    const session = nativeBroadcastSession;
    const rtc = getRtc();
    if (!session || !rtc) return;

    const voicePeers = eligibleViewers(rtc);

    for (const pid of Array.from(nativeBroadcastPeers)) {
      if (!voicePeers.has(pid)) {
        removeNativeBroadcastPeer(pid);
        rtc.sendNativeStreamSignal(pid, {
          type: 'native-stream-signal',
          action: 'stop',
          reason: 'viewer-left',
          sessionId: session.sessionId,
        });
      }
    }

    for (const pid of voicePeers) {
      if (!nativeBroadcastPeers.has(pid)) {
        void negotiateNativeBroadcastPeer(pid);
      }
    }
  }

  function createNativeAudioOnlyStream(session: NativeBroadcastSession): {
    audioTrack: MediaStreamTrack | null;
    cleanup: () => void;
  } {
    if (!session.hasAudio) {
      return { audioTrack: null, cleanup: () => {} };
    }

    let stopped = false;
    let audioCtx: AudioContext | null = null;
    let ws: WebSocket | null = null;
    let wsConnectTimer: ReturnType<typeof setTimeout> | null = null;
    let ipcFallbackActive = false;
    const defaultSr = session.audioSampleRate || 48_000;
    const defaultCh = Math.max(1, Math.min(2, session.audioChannels || 2));

    try {
      try {
        audioCtx = new AudioContext({ latencyHint: 0, sampleRate: defaultSr });
      } catch {
        try {
          audioCtx = new AudioContext({ latencyHint: 'interactive', sampleRate: defaultSr });
        } catch {
          audioCtx = new AudioContext({ sampleRate: defaultSr });
        }
      }
    } catch {
      return { audioTrack: null, cleanup: () => {} };
    }

    const ensureRunning = (): void => {
      if (stopped || !audioCtx || audioCtx.state === 'closed') return;
      if (audioCtx.state !== 'running') {
        void audioCtx.resume().catch(() => {});
      }
    };
    audioCtx.onstatechange = () => ensureRunning();
    ensureRunning();

    let dest: MediaStreamAudioDestinationNode;
    try {
      dest = audioCtx.createMediaStreamDestination();
    } catch {
      audioCtx.onstatechange = null;
      void audioCtx.close().catch(() => {});
      return { audioTrack: null, cleanup: () => {} };
    }
    const audioTrack = dest.stream.getAudioTracks()[0] ?? null;
    if (!audioTrack) {
      void audioCtx.close().catch(() => {});
      return { audioTrack: null, cleanup: () => {} };
    }
    try {
      audioTrack.contentHint = 'music';
    } catch {
      // ignore
    }

    let nextPlayAt = 0;
    const pushPcm = (
      ab: ArrayBuffer,
      byteOffset: number,
      byteLen: number,
      srOverride?: number,
      chOverride?: number
    ): void => {
      if (stopped || !audioCtx || audioCtx.state === 'closed') return;
      ensureRunning();
      const sr = srOverride && srOverride >= 8000 && srOverride <= 192000 ? srOverride : defaultSr;
      const ch = chOverride && chOverride >= 1 && chOverride <= 2 ? chOverride : defaultCh;
      const alignedBytes = byteLen - (byteLen % (4 * ch));
      if (alignedBytes < 4 * ch) return;

      const interleaved =
        (byteOffset & 3) === 0
          ? new Float32Array(ab, byteOffset, alignedBytes >>> 2)
          : new Float32Array(ab.slice(byteOffset, byteOffset + alignedBytes));
      const frames = Math.floor(interleaved.length / ch);
      if (frames <= 0) return;

      const buffer = audioCtx.createBuffer(ch, frames, sr);
      for (let c = 0; c < ch; c += 1) {
        const chanData = buffer.getChannelData(c);
        for (let i = 0; i < frames; i += 1) {
          chanData[i] = interleaved[i * ch + c] ?? 0;
        }
      }
      const srcNode = audioCtx.createBufferSource();
      srcNode.buffer = buffer;
      srcNode.connect(dest);
      srcNode.onended = () => {
        try {
          srcNode.disconnect();
        } catch {
          // ignore
        }
      };
      // VID-07: Keep a 6–65ms WASAPI scheduling horizon so 20–40ms WebSocket bursts
      // schedule back-to-back without overlapping (eliminates metallic comb-filter echo!).
      const now = audioCtx.currentTime;
      const minLead = 0.006;
      const maxLead = 0.065;
      if (nextPlayAt < now + 0.002 || nextPlayAt > now + maxLead) {
        nextPlayAt = now + minLead;
      }
      srcNode.start(nextPlayAt);
      nextPlayAt += frames / sr;
    };

    const handleWsAudioPacket = (ab: ArrayBuffer, dv: DataView): void => {
      if (ab.byteLength < 8) return;
      if (ab.byteLength >= 16) {
        const w1 = dv.getUint32(4, true);
        const w2 = dv.getUint32(8, true);
        const w3 = dv.getUint32(12, true);
        if (w1 >= 8000 && w1 <= 192000 && (w2 === 1 || w2 === 2)) {
          const rem16 = ab.byteLength - 16;
          if (rem16 > 0 && (w3 === rem16 || w3 * 4 === rem16 || w3 * w2 * 4 === rem16)) {
            pushPcm(ab, 16, rem16, w1, w2);
            return;
          }
          const rem12 = ab.byteLength - 12;
          if (rem12 >= 4 * w2 && rem12 % (4 * w2) === 0) {
            pushPcm(ab, 12, rem12, w1, w2);
            return;
          }
          if (rem16 >= 4 * w2) {
            pushPcm(ab, 16, rem16, w1, w2);
            return;
          }
        }
        if (w2 >= 8000 && w2 <= 192000 && (w3 === 1 || w3 === 2) && ab.byteLength > 16) {
          pushPcm(ab, 16, ab.byteLength - 16, w2, w3);
          return;
        }
      }
      if (ab.byteLength >= 12) {
        const w1 = dv.getUint32(4, true);
        const w2 = dv.getUint32(8, true);
        if (w1 >= 8000 && w1 <= 192000 && (w2 === 1 || w2 === 2)) {
          pushPcm(ab, 12, ab.byteLength - 12, w1, w2);
          return;
        }
      }
      pushPcm(ab, 4, ab.byteLength - 4);
    };

    const startAudioIpcFallback = (): void => {
      if (stopped || ipcFallbackActive || !bridge.readNativeScreenAudio) return;
      ipcFallbackActive = true;
      const readAudio = bridge.readNativeScreenAudio.bind(bridge);
      void (async () => {
        let emptyStreak = 0;
        let errorStreak = 0;
        while (
          !stopped &&
          ipcFallbackActive &&
          !isDestroyed() &&
          audioCtx &&
          audioCtx.state !== 'closed' &&
          audioTrack.readyState !== 'ended' &&
          nativeBroadcastSession?.sessionId === session.sessionId
        ) {
          let delayMs = 10;
          try {
            const ab = await readAudio();
            if (
              !ipcFallbackActive ||
              stopped ||
              isDestroyed() ||
              !audioCtx ||
              (audioCtx.state as AudioContextState) === 'closed'
            ) {
              break;
            }
            errorStreak = 0;
            if (ab && ab.byteLength >= 4 * defaultCh) {
              emptyStreak = 0;
              pushPcm(ab, 0, ab.byteLength);
              delayMs = 10;
            } else {
              emptyStreak += 1;
              delayMs = emptyStreak <= 2 ? 20 : emptyStreak <= 5 ? 40 : 80;
            }
          } catch {
            errorStreak += 1;
            if (errorStreak >= 25) {
              ipcFallbackActive = false;
              break;
            }
            delayMs = Math.min(250, 20 * 2 ** Math.min(errorStreak - 1, 4));
          }
          await new Promise((r) => setTimeout(r, delayMs));
        }
      })();
    };

    const audioUrl =
      typeof session.audioStreamUrl === 'string' && session.audioStreamUrl.trim()
        ? session.audioStreamUrl.trim()
        : '';
    if (audioUrl && typeof WebSocket !== 'undefined') {
      let wsOpened = false;
      try {
        const sock = new WebSocket(audioUrl);
        sock.binaryType = 'arraybuffer';
        ws = sock;
        wsConnectTimer = setTimeout(() => {
          wsConnectTimer = null;
          if (!wsOpened && !stopped) startAudioIpcFallback();
        }, 450);
        sock.onopen = () => {
          if (stopped) {
            try {
              sock.close();
            } catch {
              // ignore
            }
            return;
          }
          wsOpened = true;
          ipcFallbackActive = false;
          if (wsConnectTimer) {
            clearTimeout(wsConnectTimer);
            wsConnectTimer = null;
          }
        };
        sock.onmessage = (ev: MessageEvent) => {
          if (stopped) return;
          const ab = ev.data;
          if (!(ab instanceof ArrayBuffer) || ab.byteLength < 8) return;
          const dv = new DataView(ab);
          if (dv.getUint32(0, true) === AUDIO_MAGIC_RDSA) {
            handleWsAudioPacket(ab, dv);
          }
        };
        sock.onerror = () => {
          if (!stopped && !wsOpened) startAudioIpcFallback();
        };
        sock.onclose = (ev: CloseEvent) => {
          if (wsConnectTimer) {
            clearTimeout(wsConnectTimer);
            wsConnectTimer = null;
          }
          if (ws === sock) ws = null;
          if (!stopped && ev.code === 1000 && ev.reason === 'capture_ended') {
            stopScreenShare({ silent: true });
            toast('A transmissão nativa de tela foi encerrada.', 'info', 3500);
            return;
          }
          if (!stopped) startAudioIpcFallback();
        };
      } catch {
        startAudioIpcFallback();
      }
    } else {
      startAudioIpcFallback();
    }

    const cleanup = (): void => {
      stopped = true;
      ipcFallbackActive = false;
      if (wsConnectTimer) {
        clearTimeout(wsConnectTimer);
        wsConnectTimer = null;
      }
      if (ws) {
        const s = ws;
        ws = null;
        s.onopen = null;
        s.onmessage = null;
        s.onerror = null;
        s.onclose = null;
        try {
          s.close();
        } catch {
          // ignore
        }
      }
      try {
        audioTrack.stop();
      } catch {
        // ignore
      }
      if (audioCtx) {
        audioCtx.onstatechange = null;
        void audioCtx.close().catch(() => {});
        audioCtx = null;
      }
    };

    return { audioTrack, cleanup };
  }

  async function connectNativeLocalPreviewTrack(
    session: NativeBroadcastSession
  ): Promise<MediaStreamTrack | null> {
    if (
      typeof RTCPeerConnection === 'undefined' ||
      !bridge.nativeRtcAddPeer ||
      !bridge.nativeRtcAcceptAnswer
    ) {
      return null;
    }

    const sessionId = session.sessionId;
    let lpc: RTCPeerConnection | null = null;
    try {
      const offer = await bridge.nativeRtcAddPeer({
        peerId: NATIVE_PREVIEW_PEER_ID,
        sessionId,
        iceServers: [],
      });
      if (isDestroyed() || nativeBroadcastSession?.sessionId !== sessionId) {
        void bridge
          .nativeRtcRemovePeer?.({ peerId: NATIVE_PREVIEW_PEER_ID, sessionId })
          .catch(() => {});
        return null;
      }

      lpc = new RTCPeerConnection({
        iceServers: [],
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });
      nativeLocalPreviewPc = lpc;

      const trackPromise = new Promise<MediaStreamTrack | null>((resolve) => {
        let settled = false;
        const finish = (track: MediaStreamTrack | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(track);
        };
        const timer = setTimeout(() => finish(null), 2500);

        lpc!.ontrack = (ev) => {
          if (ev.track.kind !== 'video') return;
          const rx = ev.receiver as RTCRtpReceiver & {
            playoutDelayHint?: number;
            jitterBufferTarget?: number;
          };
          try {
            if ('playoutDelayHint' in rx) rx.playoutDelayHint = 0;
            if ('jitterBufferTarget' in rx) rx.jitterBufferTarget = 0;
          } catch {
            // ignore
          }
          void bridge.nativeRtcRequestKeyframe?.({ peerId: NATIVE_PREVIEW_PEER_ID }).catch(() => {});
          finish(ev.track);
        };
      });

      lpc.onicecandidate = (ev) => {
        if (ev.candidate?.candidate && nativeBroadcastSession?.sessionId === sessionId) {
          void bridge
            .nativeRtcAddIceCandidate?.({
              peerId: NATIVE_PREVIEW_PEER_ID,
              sessionId,
              candidate: ev.candidate.candidate,
            })
            .catch(() => {});
        }
      };

      await lpc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      const answer = await lpc.createAnswer();
      await lpc.setLocalDescription(answer);
      if (answer.sdp && nativeBroadcastSession === session && nativeLocalPreviewPc === lpc) {
        await bridge.nativeRtcAcceptAnswer({ peerId: NATIVE_PREVIEW_PEER_ID, sessionId, sdp: answer.sdp });
      }

      const previewTrack = await trackPromise;
      if (!previewTrack || isDestroyed() || nativeBroadcastSession?.sessionId !== sessionId) {
        if (nativeLocalPreviewPc === lpc) {
          nativeLocalPreviewPc = null;
        }
        try {
          lpc.close();
        } catch {
          // ignore
        }
        void bridge
          .nativeRtcRemovePeer?.({ peerId: NATIVE_PREVIEW_PEER_ID, sessionId })
          .catch(() => {});
        return null;
      }
      return previewTrack;
    } catch {
      if (lpc) {
        if (nativeLocalPreviewPc === lpc) nativeLocalPreviewPc = null;
        try {
          lpc.close();
        } catch {
          // ignore
        }
      }
      void bridge
        .nativeRtcRemovePeer?.({ peerId: NATIVE_PREVIEW_PEER_ID, sessionId })
        .catch(() => {});
      return null;
    }
  }

  function createLightweightNativePreviewTrack(
    session: NativeBroadcastSession
  ): MediaStreamTrack | null {
    try {
      // Compact 320x180 0-fps static poster (~230 KiB, 0% GPU/CPU decode) used whenever
      // the broadcaster is NOT actively inspecting their own stream inside Theater!
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#07090f';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#5865f2';
        ctx.font = '600 13px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(
          session.zeroCopyVram ? 'Native GPU Zero-Copy Ativo' : 'Native Engine Ativo',
          canvas.width / 2,
          canvas.height / 2 - 10
        );
        ctx.fillStyle = '#c8d0e0';
        ctx.font = '500 11px system-ui, -apple-system, sans-serif';
        ctx.fillText(
          `${session.width}x${session.height} · ${session.fps}fps · Clique para prévia`,
          canvas.width / 2,
          canvas.height / 2 + 12
        );
      }
      const captureFn = (
        canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }
      ).captureStream;
      if (typeof captureFn === 'function') {
        const stream = captureFn.call(canvas, 0);
        return stream.getVideoTracks()[0] ?? null;
      }
    } catch {
      // ignore
    }
    return null;
  }

  function replaceLocalNativePreviewVideoTrack(newVideoTrack: MediaStreamTrack | null): void {
    const existing = state.localScreenStream;
    if (!existing) {
      newVideoTrack?.stop();
      return;
    }
    const oldVideoTracks = existing.getVideoTracks();
    const audioTracks = existing.getAudioTracks();
    const nextTracks: MediaStreamTrack[] = [];
    if (newVideoTrack) nextTracks.push(newVideoTrack);
    for (const at of audioTracks) nextTracks.push(at);
    const nextStream = new MediaStream(nextTracks);
    state.localScreenStream = nextStream;
    unregisterLocalScreenTracks?.();
    unregisterLocalScreenTracks = audio.registerLocalTrackIds(nextStream);
    for (const oldVt of oldVideoTracks) {
      if (oldVt !== newVideoTrack) {
        try {
          oldVt.stop();
        } catch {
          // ignore
        }
      }
    }
  }

  function teardownNativeLocalPreview({ restorePoster = true } = {}): void {
    const session = nativeBroadcastSession;
    const hadLive = Boolean(nativeLocalPreviewPc) || nativeLocalPreviewLive;
    nativeLocalPreviewConnecting = false;
    nativeLocalPreviewLive = false;
    if (nativeLocalPreviewPc) {
      const lpc = nativeLocalPreviewPc;
      nativeLocalPreviewPc = null;
      lpc.ontrack = null;
      lpc.onicecandidate = null;
      lpc.onconnectionstatechange = null;
      try {
        for (const r of lpc.getReceivers()) {
          try {
            r.track?.stop();
          } catch {
            // ignore
          }
        }
        lpc.close();
      } catch {
        // ignore
      }
      if (session) {
        void bridge
          .nativeRtcRemovePeer?.({
            peerId: NATIVE_PREVIEW_PEER_ID,
            sessionId: session.sessionId,
          })
          .catch(() => {});
      }
    }
    if (restorePoster && hadLive && session && state.localScreenStream) {
      const poster = createLightweightNativePreviewTrack(session);
      replaceLocalNativePreviewVideoTrack(poster);
      queueMicrotask(() => {
        if (!isDestroyed()) renderAll();
      });
    }
  }

  /**
   * Lazy on-demand local self-preview: connects the loopback WebRTC H.264 decoder ONLY while
   * the broadcaster is actively viewing their own stream in Theater with the window visible.
   * Saves ~80-120 MB WebView2 GPU/Renderer RAM and ~8% GPU CPU during normal game/desktop streaming!
   */
  function syncNativeLocalPreviewDemand(): void {
    const session = nativeBroadcastSession;
    if (!session || isDestroyed()) {
      if (nativeLocalPreviewPc || nativeLocalPreviewLive) {
        teardownNativeLocalPreview({ restorePoster: false });
      }
      return;
    }
    const wantLivePreview =
      !document.hidden &&
      !state.theaterMinimized &&
      state.watchingStreamPeerId === 'local' &&
      !els.screenTheater.classList.contains('hidden');

    if (!wantLivePreview) {
      if (nativeLocalPreviewPc || nativeLocalPreviewLive || nativeLocalPreviewConnecting) {
        teardownNativeLocalPreview({ restorePoster: true });
      }
      return;
    }

    if (nativeLocalPreviewPc || nativeLocalPreviewConnecting || nativeLocalPreviewLive) {
      return;
    }
    nativeLocalPreviewConnecting = true;
    const boundSessionId = session.sessionId;
    void connectNativeLocalPreviewTrack(session)
      .then((liveTrack) => {
        nativeLocalPreviewConnecting = false;
        const stillWant =
          !isDestroyed() &&
          nativeBroadcastSession?.sessionId === boundSessionId &&
          !document.hidden &&
          !state.theaterMinimized &&
          state.watchingStreamPeerId === 'local' &&
          !els.screenTheater.classList.contains('hidden');
        if (!liveTrack || !stillWant) {
          try {
            liveTrack?.stop();
          } catch {
            // ignore
          }
          teardownNativeLocalPreview({ restorePoster: Boolean(nativeBroadcastSession) });
          return;
        }
        nativeLocalPreviewLive = true;
        replaceLocalNativePreviewVideoTrack(liveTrack);
        renderAll();
      })
      .catch(() => {
        nativeLocalPreviewConnecting = false;
      });
  }

  async function fallbackToWebView2ScreenShare(): Promise<void> {
    if (nativeFallbackInProgress || !nativeBroadcastSession || isDestroyed()) return;
    const request = screenSeq;
    const isCurrent = () => request === screenSeq && !isDestroyed() && state.joined;
    const savedParams = nativeBroadcastParams;
    if (!savedParams) return;
    nativeFallbackInProgress = true;
    try {
      await stopNativeZeroCopyBroadcast({ notifyPeers: true, stopBackend: true });
      if (!isCurrent()) return;
      if (state.localScreenStream) {
        for (const t of state.localScreenStream.getTracks()) t.stop();
        state.localScreenStream = null;
      }
      const nativeRes = await buildNativeScreenMediaStream({
        screenIndex: savedParams.screenIndex,
        windowHwnd: savedParams.windowHwnd,
        includeAudio: savedParams.includeAudio,
      });
      if (!isCurrent()) return;
      await attachLocalScreenStream(nativeRes.stream, {
        isNative: true,
        isNativeMonitor: savedParams.isMonitorMode,
        includeAudio: savedParams.includeAudio,
      });
      if (!isCurrent()) return;
      toast(
        'Modo de compatibilidade WebView2 ativado automaticamente para este receptor.',
        'info',
        4200
      );
    } catch {
      if (!isCurrent()) return;
      stopScreenShare({ silent: true });
      toast('Falha ao alternar para modo de compatibilidade.', 'warn', 4000);
    } finally {
      nativeFallbackInProgress = false;
    }
  }

  function handleOutgoingNativeStreamSignal(
    fromPeerId: string,
    msg: NativeStreamSignalPayload
  ): void {
    const session = nativeBroadcastSession;
    const rtc = getRtc();
    if (!session || !rtc || isDestroyed() || !eligibleViewers(rtc).has(fromPeerId)) return;
    if (msg.sessionId && msg.sessionId !== session.sessionId) return;

    if (msg.action === 'request-offer') {
      // Viewer rejoined or clicked "Conectando transmissão..." without receiving an active video
      // stream — immediately generate and send a fresh Native WebRTC offer over the live link!
      void negotiateNativeBroadcastPeer(fromPeerId, { force: true });
      return;
    }
    const peerSt = nativeBroadcastPeerState.get(fromPeerId);
    if (!peerSt || peerSt.inFlight || peerSt.sessionId !== session.sessionId || msg.sessionId !== session.sessionId) return;
    const sessionId = session.sessionId;
    if (msg.action === 'answer' && typeof msg.sdp === 'string' && msg.sdp.trim()) {
      if (peerSt.answered || peerSt.accepting) return;
      peerSt.accepting = true;
      void bridge
        .nativeRtcAcceptAnswer?.({ peerId: fromPeerId, sessionId, sdp: msg.sdp })
        .then(() => {
          if (isDestroyed() || nativeBroadcastPeerState.get(fromPeerId) !== peerSt) return;
          peerSt.answered = true;
          void bridge.nativeRtcRequestKeyframe?.({ peerId: fromPeerId }).catch(() => {});
        })
        .catch(() => {})
        .finally(() => { peerSt.accepting = false; });
      return;
    }
    if (msg.action === 'candidate' && msg.candidate) {
      const candStr =
        typeof msg.candidate === 'string'
          ? msg.candidate
          : typeof (msg.candidate as { candidate?: unknown }).candidate === 'string'
            ? ((msg.candidate as { candidate: string }).candidate)
            : '';
      if (candStr) {
        void bridge
          .nativeRtcAddIceCandidate?.({ peerId: fromPeerId, sessionId, candidate: candStr })
          .catch(() => {});
      }
      return;
    }
    if (msg.action === 'keyframe') {
      void bridge.nativeRtcRequestKeyframe?.({ peerId: fromPeerId }).catch(() => {});
      return;
    }
    if (msg.action === 'fallback-needed') {
      void fallbackToWebView2ScreenShare();
    }
  }

  async function startNativeZeroCopyBroadcast(opts: {
    screenIndex?: number;
    windowHwnd?: number | null;
    includeAudio: boolean;
    isMonitorMode: boolean;
    isCurrent: () => boolean;
    channelId: string;
  }): Promise<boolean> {
    if (!hasNativeZeroCopyEngine() || !bridge.nativeRtcStartBroadcast) return false;

    if (!cachedHwEncoderProbe && bridge.probeNativeHwEncoders) {
      cachedHwEncoderProbe = await bridge.probeNativeHwEncoders().catch(() => null);
    }
    if (!opts.isCurrent()) return false;
    if (
      cachedHwEncoderProbe &&
      !cachedHwEncoderProbe.amfAvailable &&
      !cachedHwEncoderProbe.nvencAvailable &&
      !cachedHwEncoderProbe.qsvAvailable &&
      !cachedHwEncoderProbe.mfHwAvailable &&
      !cachedHwEncoderProbe.mfSwAvailable &&
      cachedHwEncoderProbe.preferredTier === 'fallback-webview2'
    ) {
      return false;
    }

    const basePreset = getScreenPresetConfig(state.selectedScreenPreset, true);
    const targetFps = state.desktopScreenFps;
    const contentHint = state.desktopScreenContentHint;

    stopNativeScreenPump({ stopBackend: false });
    await stopNativeZeroCopyBroadcast({ notifyPeers: true, stopBackend: false });
    if (!opts.isCurrent()) return false;

    const rtc = getRtc();
    let session: NativeBroadcastSession;
    try {
      const viewerCodecs =
        rtc?.getConnectedViewerCodecs?.(
          state.profile.voiceChannel || state.activeVoiceView || DEFAULT_VOICE_CHANNEL_ID
        ) ?? [];
      session = await runNativeCommand(async () => {
        if (!opts.isCurrent()) throw new DOMException('Captura cancelada.', 'AbortError');
        const started = await bridge.nativeRtcStartBroadcast!({
          screenIndex: opts.screenIndex,
          windowHwnd: opts.windowHwnd,
          maxWidth: basePreset.width,
          maxHeight: basePreset.height,
          fps: targetFps,
          bitrateBps: basePreset.maxBitrate,
          includeAudio: opts.includeAudio,
          contentHint,
          iceServers: rtc?.getIceServers() ?? [],
          codec: state.desktopScreenCodec,
          hdr: state.desktopScreenHdr,
          allowHighFps: targetFps > 60,
          dynamicResolution: state.desktopScreenDynamicRes,
          adaptivePlayout: state.desktopScreenAdaptivePlayout,
          captureBackend: state.desktopScreenCaptureBackend,
          viewerCodecs,
        });
        if (!opts.isCurrent()) {
          await bridge.nativeRtcStopBroadcast?.().catch(() => {});
          throw new DOMException('Captura cancelada.', 'AbortError');
        }
        return started;
      });
    } catch {
      return false;
    }

    if (!opts.isCurrent()) {
      void runNativeCommand(() => bridge.nativeRtcStopBroadcast!()).catch(() => {});
      return false;
    }

    nativeBroadcastSession = session;
    if (closedDuringStart.has(session.sessionId)) {
      handleNativeBroadcastSourceClosed(session.sessionId);
      return true;
    }
    const { isCurrent, channelId, ...captureParams } = opts;
    nativeBroadcastParams = captureParams;

    modalFocusTrap.close(els.modalScreen);
    showScreenModalError('');

    if (opts.includeAudio && !session.hasAudio) {
      toast(
        opts.isMonitorMode
          ? 'Tela inteira iniciada sem áudio (captura isolada sem voz indisponível neste Windows).'
          : 'Janela iniciada sem áudio (captura isolada indisponível para este processo).',
        'warn',
        4000
      );
    }

    if (!state.profile.voiceChannel) {
      await joinVoiceChannel(channelId);
    }
    if (!isCurrent() || state.profile.voiceChannel !== channelId || nativeBroadcastSession?.sessionId !== session.sessionId) {
      if (nativeBroadcastSession === session) stopScreenShare({ silent: true });
      return true;
    }

    // When Rust str0m natively muxes pure-Rust Opus 48kHz stereo RTP alongside video,
    // skip the legacy localhost WebSocket PCM bridge (0% WebView2 audio CPU + native RTCP lip-sync!).
    const audioPipe = session.nativeAudioInRtc
      ? { audioTrack: null, cleanup: () => {} }
      : createNativeAudioOnlyStream(session);
    nativeBroadcastAudioCleanup = audioPipe.cleanup;
    const audioActive = Boolean(session.nativeAudioInRtc || audioPipe.audioTrack);
    if (opts.includeAudio && session.hasAudio && !audioActive) {
      toast('A transmissão continuará sem som porque a saída de áudio não pôde ser criada.', 'warn', 4000);
    }

    // Lazy zero-RAM local self-preview: start with a 0-fps static poster (0% WebView2 GPU decode,
    // ~80-120 MB RAM saved!). Live loopback H.264 preview connects automatically on-demand via
    // `syncNativeLocalPreviewDemand()` ONLY if/when the broadcaster opens their own stream in Theater!
    const previewVideoTrack = createLightweightNativePreviewTrack(session);

    const previewTracks: MediaStreamTrack[] = [];
    if (previewVideoTrack) previewTracks.push(previewVideoTrack);
    if (audioPipe.audioTrack) previewTracks.push(audioPipe.audioTrack);
    const localPreviewRaw = new MediaStream(previewTracks);

    // Zero-self-voice mathematical invariant: strip any accidental local mic track
    const micIsolation = audio.stripLocalMicTracksFromScreenStream(localPreviewRaw, [
      state.rawMicStream,
      state.localVoiceStream,
      getStandaloneMicTestStream(),
    ]);
    const localPreviewStream = micIsolation.stream;

    clearScreenSurfaceGuard();
    state.localScreenStream = localPreviewStream;
    unregisterLocalScreenTracks?.();
    unregisterLocalScreenTracks = audio.registerLocalTrackIds(localPreviewStream);
    state.screenStartedAt = performance.now();
    state.profile.screenSharing = true;
    bumpStateSeq();
    state.activeVoiceView = state.profile.voiceChannel ?? state.activeVoiceView;

    // Feed ONLY isolated screenAudio (0 video tracks!) to main RTCMesh — Rust str0m handles 100% of H.264 video UDP!
    const audioOnlyForRtc = audioPipe.audioTrack ? new MediaStream([audioPipe.audioTrack]) : null;
    const activeRtc = getRtc();
    activeRtc?.setExternalRealtimeMediaActive(true);
    activeRtc?.setLocalScreenStream(audioOnlyForRtc, state.selectedScreenPreset, {
      mobileSafe: false,
      targetFps,
      contentHint,
    });
    syncStreamActiveBodyClass();
    void syncVoiceStateToBridge();
    syncNativeBroadcastPeers();
    startNativeBroadcastWatchdog(session.sessionId);

    audio.play('stream-start');
    const modeLabel = session.zeroCopyVram
      ? `Native GPU Zero-Copy (${session.encoderName})`
      : `Native Engine (${session.encoderName})`;
    if (opts.isMonitorMode) {
      toast(
        audioActive
          ? `Tela Inteira ${session.height}p${session.fps} · ${modeLabel} com áudio isolado!`
          : `Tela Inteira ${session.height}p${session.fps} · ${modeLabel}!`,
        'ok',
        4200
      );
    } else {
      toast(`Janela ${session.height}p${session.fps} · ${modeLabel}!`, 'ok', 4200);
    }
    renderAll();
    return true;
  }

  async function startScreenShare(): Promise<void> {
    if (state.isStartingScreen || state.localScreenStream || state.profile.screenSharing || isDestroyed() || !state.joined) return;
    audio.ensureContext();

    const request = ++screenSeq;
    closedDuringStart.clear();
    const communityId = state.activeCommunityId;
    const voiceAtStart = state.profile.voiceChannel;
    const channelId = voiceAtStart || state.activeVoiceView || DEFAULT_VOICE_CHANNEL_ID;
    const isCurrent = () =>
      request === screenSeq && !isDestroyed() && state.joined && state.activeCommunityId === communityId &&
      (state.profile.voiceChannel === channelId || (!voiceAtStart && !state.profile.voiceChannel));
    state.isStartingScreen = true;
    const allowDesktopPresets = hasNativeScreenCapture();
    state.selectedScreenPreset = resolveScreenPresetKey(
      state.selectedScreenPreset,
      allowDesktopPresets
    );
    const preset = getScreenPresetConfig(state.selectedScreenPreset, allowDesktopPresets);

    try {
      // Windows Desktop Native Full Screen (Monitor) & Window Capture
      if (hasNativeScreenCapture()) {
        const isMonitorMode = state.screenCaptureMode === 'native';
        // Desktop (Full Screen & Window) ALWAYS enables isolated zero-echo audio by default
        // (Monitor: EXCLUDE_TARGET_PROCESS_TREE(webview2); Window: INCLUDE_TARGET_PROCESS_TREE(target_pid)).
        const includeAudio = true;
        let screenIndex: number | undefined;
        let windowHwnd: number | null = null;

        if (isMonitorMode) {
          const rawMonitorVal = els.screenMonitorSelect.value.trim();
          const parsedIdx = rawMonitorVal !== '' ? Number(rawMonitorVal) : Number.NaN;
          screenIndex =
            Number.isFinite(parsedIdx) && parsedIdx >= 0
              ? parsedIdx
              : state.selectedNativeScreenIndex || 0;
          state.selectedNativeScreenIndex = screenIndex;
        } else {
          const parsedHwnd = Number(els.screenWindowSelect.value);
          windowHwnd =
            Number.isFinite(parsedHwnd) && parsedHwnd !== 0 ? parsedHwnd : state.selectedNativeWindowHwnd;
          if (!windowHwnd) {
            showScreenModalError(
              '<strong>Nenhuma janela selecionada.</strong> Abra a janela desejada (sem minimizar) e clique em <strong>Atualizar</strong>.'
            );
            return;
          }
          state.selectedNativeWindowHwnd = windowHwnd;
        }

        try {
          if (hasNativeZeroCopyEngine()) {
            const startedZeroCopy = await startNativeZeroCopyBroadcast({
              screenIndex,
              windowHwnd,
              includeAudio,
              isMonitorMode,
              isCurrent,
              channelId,
            });
            if (startedZeroCopy || !isCurrent()) {
              return;
            }
          }

          const nativeRes = await buildNativeScreenMediaStream({
            screenIndex,
            windowHwnd,
            includeAudio,
          });
          if (!isCurrent()) {
            if (request === screenSeq) stopScreenShare({ silent: true });
            return;
          }
          pendingScreenStream = nativeRes.stream;
          modalFocusTrap.close(els.modalScreen);
          showScreenModalError('');
          if (includeAudio && !nativeRes.hasAudio) {
            toast(
              isMonitorMode
                ? 'Tela inteira iniciada sem áudio (captura isolada sem voz indisponível neste Windows).'
                : 'Janela iniciada sem áudio (captura isolada indisponível para este processo).',
              'warn',
              4000
            );
          }
          if (!state.profile.voiceChannel) {
            await joinVoiceChannel(channelId);
          }
          if (!isCurrent() || state.profile.voiceChannel !== channelId) {
            if (request === screenSeq) stopScreenShare({ silent: true });
            return;
          }
          await attachLocalScreenStream(nativeRes.stream, {
            isNative: true,
            isNativeMonitor: isMonitorMode,
            includeAudio,
          });
          return;
        } catch (err) {
          if (!isCurrent()) return;
          stopScreenShare({ silent: true });
          const msg =
            typeof err === 'string' && err.trim()
              ? err.trim()
              : err instanceof Error && err.message
                ? err.message
                : 'Falha na captura nativa.';
          showScreenModalError(
            `<strong>Não foi possível iniciar a captura ${isMonitorMode ? 'da tela inteira' : 'da janela'}:</strong> ${escapeHtml(msg)}`
          );
          toast('Falha ao iniciar transmissão.', 'err', 4200);
          return;
        }
      }

      if (!navigator.mediaDevices?.getDisplayMedia) {
        showScreenModalError(
          '<strong>Captura de tela indisponível neste navegador ou dispositivo móvel.</strong> Use Chrome, Edge, Brave, Firefox ou Safari em um computador.'
        );
        return;
      }

      const mobileDevice = isMobileDevice();
      const includeAudio = els.screenAudioToggle.checked;

      const startedAt = performance.now();
      let stream: MediaStream | null = null;
      let lastErr: unknown = null;
      let audioDroppedFallback = false;

      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
      const isFirefox = /firefox/i.test(ua);
      const isSafari = /safari/i.test(ua) && !/chrome|crios|chromium|edg|opr|brave/i.test(ua);

      // Isolated tab/window audio constraints (never muting streamer's local speakers)
      const audioConstraint: MediaTrackConstraints | false = includeAudio
        ? {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          }
        : false;

      const isUserCancel = (err: unknown): boolean => {
        if (!(err instanceof DOMException)) return false;
        return err.name === 'NotAllowedError';
      };

      const gdm = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices) as (
        constraints: Record<string, unknown>
      ) => Promise<MediaStream>;

      if (mobileDevice) {
        // On Android/mobile, invoke getDisplayMedia ONCE directly inside the tap gesture
        // (multi-attempt loops consume transient user activation and abort MediaProjection;
        // NEVER set monitorTypeSurfaces: 'exclude' on Android because MediaProjection is screen capture).
        const mobileConstraints: Record<string, unknown> = {
          video: { frameRate: { ideal: 30, max: 30 } },
          audio: includeAudio ? true : false,
        };
        try {
          stream = await gdm(mobileConstraints);
          lastErr = null;
        } catch (err) {
          lastErr = err;
          const elapsedFirst = performance.now() - startedAt;
          const firstErrName = err instanceof Error ? err.name : '';
          const userActivationActive =
            (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation
              ?.isActive !== false;
          if (
            isCurrent() &&
            elapsedFirst < 250 &&
            (firstErrName === 'TypeError' || firstErrName === 'OverconstrainedError') &&
            userActivationActive
          ) {
            try {
              stream = await gdm({ video: true, audio: false });
              lastErr = null;
              audioDroppedFallback = includeAudio;
            } catch (err2) {
              lastErr = err2;
            }
          }
        }
      } else {
        // NEVER force width/height on display capture (breaks 1366p/1440p/4K/DPI);
        // encoder downscaling to 720p60 is handled safely via scaleResolutionDownBy in RTCMesh.
        // Exclude full-screen monitor tab in Chrome/Edge/Brave via W3C monitorTypeSurfaces: 'exclude'.
        const fpsOnlyVideoConstraint: MediaTrackConstraints = {
          frameRate: { ideal: preset.frameRate },
        };

        const attempts: Array<{ constraints: Record<string, unknown>; dropsAudio: boolean }> = isSafari
          ? [
              { constraints: { video: fpsOnlyVideoConstraint, audio: false }, dropsAudio: includeAudio },
              { constraints: { video: true, audio: false }, dropsAudio: includeAudio },
            ]
          : isFirefox
            ? [
                ...(includeAudio
                  ? [{ constraints: { video: fpsOnlyVideoConstraint, audio: true }, dropsAudio: false }]
                  : []),
                { constraints: { video: fpsOnlyVideoConstraint, audio: false }, dropsAudio: includeAudio },
                { constraints: { video: true, audio: false }, dropsAudio: includeAudio },
              ]
            : [
                {
                  constraints: {
                    video: fpsOnlyVideoConstraint,
                    audio: audioConstraint,
                    monitorTypeSurfaces: 'exclude',
                    systemAudio: 'exclude',
                    windowAudio: 'window',
                    selfBrowserSurface: 'exclude',
                    surfaceSwitching: 'include',
                  },
                  dropsAudio: false,
                },
                {
                  constraints: {
                    video: fpsOnlyVideoConstraint,
                    audio: audioConstraint,
                    monitorTypeSurfaces: 'exclude',
                    systemAudio: 'exclude',
                    selfBrowserSurface: 'exclude',
                    surfaceSwitching: 'include',
                  },
                  dropsAudio: false,
                },
                {
                  constraints: {
                    video: fpsOnlyVideoConstraint,
                    audio: audioConstraint,
                    systemAudio: 'exclude',
                    selfBrowserSurface: 'exclude',
                    surfaceSwitching: 'include',
                  },
                  dropsAudio: false,
                },
                {
                  constraints: {
                    video: fpsOnlyVideoConstraint,
                    audio: includeAudio,
                  },
                  dropsAudio: false,
                },
                {
                  constraints: { video: true, audio: false },
                  dropsAudio: includeAudio,
                },
              ];

        // Strict userActivation guard: ONLY retry synchronous constraint rejections (< 300ms while
        // userActivation is still active). NEVER re-invoke gdm() after picker interaction (>= 300ms
        // or inactive userActivation), preventing InvalidStateError from masking the real error!
        for (const attempt of attempts) {
          const attemptStart = performance.now();
          try {
            stream = await gdm(attempt.constraints);
            lastErr = null;
            audioDroppedFallback = attempt.dropsAudio;
            break;
          } catch (err) {
            lastErr = err;
            if (!isCurrent() || isUserCancel(err)) break;
            const attemptElapsed = performance.now() - attemptStart;
            const errName = err instanceof Error ? err.name : '';
            const userActivationActive =
              (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation
                ?.isActive !== false;
            const canRetrySyncConstraintError =
              attemptElapsed < 300 &&
              userActivationActive &&
              (errName === 'TypeError' || errName === 'OverconstrainedError');
            if (!canRetrySyncConstraintError) {
              break;
            }
          }
        }
      }

      if (!isCurrent()) {
        if (stream) stopDisplayTracks(stream);
        return;
      }
      if (!stream) {
        const elapsed = performance.now() - startedAt;
        const errName = lastErr instanceof Error ? lastErr.name : 'Error';

        const cancelThresholdMs = mobileDevice ? 400 : 300;
        if (errName === 'NotAllowedError' && elapsed > cancelThresholdMs) {
          modalFocusTrap.close(els.modalScreen);
          toast('Seleção de tela cancelada.', 'info');
          return;
        }

        const audioHintHtml = includeAudio
          ? ' Desmarque o áudio acima e tente novamente.'
          : '';

        if (errName === 'NotSupportedError' || errName === 'TypeError') {
          showScreenModalError(
            mobileDevice
              ? `<strong>Captura de tela não suportada neste navegador móvel (${escapeHtml(errName)}).</strong><br>Use o Google Chrome atualizado no Android.${audioHintHtml}`
              : '<strong>Captura de tela não suportada neste navegador ou dispositivo móvel.</strong> Use Chrome, Edge, Brave, Firefox ou Safari em um computador.'
          );
        } else if (
          errName === 'NotReadableError' ||
          errName === 'AbortError' ||
          errName === 'InvalidStateError'
        ) {
          showScreenModalError(
            `<strong>Não foi possível iniciar a captura de tela (${escapeHtml(errName)}).</strong><br>` +
              `Verifique as permissões de gravação de tela do sistema/navegador.${audioHintHtml || ' Se persistir, tente novamente.'}`
          );
        } else {
          showScreenModalError(
            `<strong>Não foi possível abrir o seletor de tela (${escapeHtml(errName)}).</strong>${audioHintHtml}`
          );
        }
        modalFocusTrap.open(els.modalScreen);
        toast('Não foi possível iniciar a captura de tela.', 'warn', 4200);
        return;
      }

      pendingScreenStream = stream;
      modalFocusTrap.close(els.modalScreen);
      showScreenModalError('');

      // Guard track lifecycle immediately before any await (e.g. joinVoiceChannel)
      const earlyVideoTrack = stream.getVideoTracks()[0] ?? null;
      if (!earlyVideoTrack || earlyVideoTrack.readyState === 'ended') {
        toast('A captura de tela foi encerrada pelo sistema antes de iniciar.', 'warn', 4200);
        return;
      }
      const pickedSurface = (
        earlyVideoTrack?.getSettings?.() as (MediaTrackSettings & { displaySurface?: string }) | undefined
      )?.displaySurface;

      if (audioDroppedFallback) {
        toast(
          isSafari
            ? 'Tela iniciada sem áudio (Safari não suporta captura de áudio da guia/janela).'
            : 'Transmissão iniciada sem áudio (navegador não liberou captura de áudio).',
          'warn',
          4500
        );
      } else if (includeAudio && pickedSurface !== 'monitor' && stream.getAudioTracks().length === 0) {
        toast(
          pickedSurface === 'window'
            ? 'Janela iniciada sem som — este navegador não liberou áudio isolado para a janela. Para som garantido, use uma Guia do navegador ou o RiDisc Desktop.'
            : 'Transmissão iniciada sem faixa de áudio — marque "Compartilhar áudio da guia" no seletor do navegador para transmitir o som da página.',
          'warn',
          6500
        );
      }
      const onEarlyTrackEnd = (): void => {
        if (request !== screenSeq || pendingScreenStream !== stream) return;
        cancelScreenRequest();
        toast('A captura de tela foi encerrada pelo sistema antes de iniciar.', 'warn', 4200);
      };
      earlyVideoTrack?.addEventListener('ended', onEarlyTrackEnd, { once: true });

      try {
        if (!state.profile.voiceChannel) await joinVoiceChannel(channelId);
      } finally {
        earlyVideoTrack?.removeEventListener('ended', onEarlyTrackEnd);
      }

      if (!isCurrent() || state.profile.voiceChannel !== channelId) return;
      if ((earlyVideoTrack.readyState as MediaStreamTrackState) === 'ended') {
        toast('A captura de tela foi encerrada pelo sistema antes de iniciar.', 'warn', 4200);
        return;
      }

      await attachLocalScreenStream(stream, {
        isNative: false,
        isNativeMonitor: false,
        includeAudio: includeAudio && !audioDroppedFallback,
      });
    } catch {
      if (isCurrent()) {
        stopScreenShare({ silent: true });
        toast('Falha ao iniciar transmissão.', 'err', 4200);
      }
    } finally {
      if (request === screenSeq) {
        state.isStartingScreen = false;
        if (pendingScreenStream) cancelScreenRequest();
      }
    }
  }

  function stopScreenShare({ silent = false } = {}): void {
    cancelScreenRequest();
    const wasNativeBroadcast = Boolean(nativeBroadcastSession);
    void stopNativeZeroCopyBroadcast({ notifyPeers: true, stopBackend: true });
    stopNativeScreenPump();
    clearScreenSurfaceGuard();
    if (unregisterLocalScreenTracks) {
      unregisterLocalScreenTracks();
      unregisterLocalScreenTracks = null;
    }
    if (!state.localScreenStream && !wasNativeBroadcast && !state.profile.screenSharing) return;
    const oldStream = state.localScreenStream;
    state.localScreenStream = null;
    state.profile.screenSharing = false;
    bumpStateSeq();

    if (oldStream) {
      for (const t of oldStream.getTracks()) t.stop();
    }

    if (state.watchingStreamPeerId === 'local') {
      state.watchingStreamPeerId = null;
    }

    getRtc()?.setLocalScreenStream(null);
    syncStreamActiveBodyClass();
    void syncVoiceStateToBridge();

    if (!silent) {
      audio.play('stream-stop');
      toast('Transmissão de tela encerrada.', 'info');
    }
    deps.onLocalScreenStopped?.();
    renderAll();
  }

  async function destroy(): Promise<void> {
    cancelScreenRequest();
    clearTheaterControlsTimer();
    if (isTheaterFullscreen()) {
      void exitTheaterFullscreen();
    }
    stopScreenVideoRvfcMonitor();
    const stopping = stopNativeZeroCopyBroadcast({ notifyPeers: true, stopBackend: true }).catch(() => {});
    stopNativeScreenPump();
    clearScreenSurfaceGuard();
    if (unregisterLocalScreenTracks) {
      unregisterLocalScreenTracks();
      unregisterLocalScreenTracks = null;
    }
    if (state.localScreenStream) {
      for (const t of state.localScreenStream.getTracks()) t.stop();
      state.localScreenStream = null;
    }
    state.profile.screenSharing = false;
    await stopping;
    await nativeCaptureIdle;
  }

  return {
    getDomFullscreenElement,
    isTheaterFullscreen,
    clearTheaterControlsTimer,
    setTheaterControlsVisible,
    wakeTheaterControlsOnPointerMove,
    syncTheaterFullscreenUI,
    handleDocFullscreenChange,
    exitTheaterFullscreen,
    enterTheaterFullscreen,
    resyncLiveVideoElement,
    pauseVoiceGridVideos,
    clearTheaterStreamStats,
    stopScreenVideoRvfcMonitor,
    startScreenVideoRvfcMonitor,
    refreshTheaterStreamStats,
    resumeActiveVideosOnVisible,
    showScreenModalError,
    stopNativeScreenPump,
    hasNativeScreenCapture,
    syncDesktopScreenTuningUI,
    renderScreenPresets,
    syncScreenAudioToggleUI,
    setScreenCaptureMode,
    refreshNativeScreensList,
    refreshNativeWindowsList,
    refreshNativeSourcesList,
    openScreenShareModal,
    isNativeBroadcastActive,
    getNativeBroadcastStats,
    getLiveVideoRenderDelayMs: () => liveVideoRenderDelayMs,
    onPeerRtcConnected,
    removeNativeBroadcastPeer,
    refreshBroadcastPeersOnNetworkChange,
    handleNativeBroadcastSourceClosed,
    stopNativeZeroCopyBroadcast,
    syncNativeBroadcastPeers,
    syncNativeLocalPreviewDemand,
    handleOutgoingNativeStreamSignal,
    startScreenShare,
    stopScreenShare,
    destroy,
  };
}

export type ScreenShareController = ReturnType<typeof createScreenShareController>;
