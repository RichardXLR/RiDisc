// Voice, Microphone Processing (GTCRN/NS), Camera, and Remote Audio/Video Media Controller.
// Platform-agnostic — uses shared AudioEngine, RTCMesh, and DOM bindings.

import {
  AudioEngine,
  RTCMesh,
  type NsStatusInfo,
  type VoiceProcessorHandle,
} from '@ridisc/core';
import {
  isIosDevice,
  isMobileDevice,
  saveStorage,
} from './storage-device.js';
import type {
  AppElements,
  AppState,
  RTCMeshExtendedHooks,
  ToastFn,
} from './app-dom-state.js';

export interface VoiceCameraControllerDeps {
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  toast: ToastFn;
  isDestroyed: () => boolean;
  getRtc: () => RTCMesh | null;
  getPeerVolume: (peerId: string) => number;
  bumpStateSeq: () => void;
  refreshRtcLatencyHints: () => void;
  syncVoiceStateToBridge: () => Promise<void>;
  stopMicTestSafe: () => void;
  handleNsStatusUpdate: (info: NsStatusInfo) => void;
  renderNsUi: () => void;
  syncActiveAudioPlayerGain: () => void;
  applySinkIdToElement: (el: HTMLMediaElement, deviceId: string) => Promise<boolean | void>;
  isNativeBroadcastActive: () => boolean;
  syncNativeBroadcastPeers: () => void;
  stopScreenShare: (opts?: { silent?: boolean }) => void;
  isLocalForcedMuted?: () => boolean;
  isLocalForcedDeafened?: () => boolean;
  onLocalCameraStopped?: () => void;
  onVoiceChannelLeft?: () => void;
  onLocalVoiceMuted?: (deafened: boolean) => void;
  updateSpeakingDOM: (peerId: string, isSpeaking: boolean) => void;
  updateSpeakingLevelDOM: (peerId: string, level: number) => void;
  renderAll: () => void;
  renderControls: () => void;
  renderChannels: () => void;
  renderVoiceStage: () => void;
  renderMembers: () => void;
}

export function createVoiceCameraController(deps: VoiceCameraControllerDeps) {
  const {
    state,
    els,
    audio,
    toast,
    isDestroyed: isAppDestroyed,
    getRtc,
    getPeerVolume,
    bumpStateSeq,
    refreshRtcLatencyHints,
    syncVoiceStateToBridge,
    stopMicTestSafe,
    handleNsStatusUpdate,
    renderNsUi,
    syncActiveAudioPlayerGain,
    applySinkIdToElement,
    isNativeBroadcastActive,
    syncNativeBroadcastPeers,
    stopScreenShare,
    isLocalForcedMuted,
    isLocalForcedDeafened,
    updateSpeakingDOM,
    updateSpeakingLevelDOM,
    renderAll,
    renderControls,
    renderChannels,
    renderVoiceStage,
    renderMembers,
  } = deps;

  let disposed = false;
  const isDestroyed = () => disposed || isAppDestroyed();
  let unregisterFallbackMicTracks: (() => void) | null = null;
  const remoteAudioUnmuteCleanups = new Map<string, () => void>();
  const pendingSinkEls = new WeakSet<HTMLAudioElement>();
  let micReacquireSeq = 0;
  let pendingMicSwap: number | null = null;
  let voiceJoinSeq = 0;
  let cameraSeq = 0;
  let unmuteSeq = 0;
  let remoteAudioRetryBound = false;
  let cleanupRemoteAudioRetry: (() => void) | null = null;
  let localMicOsMuted = false;
  let ownerLockedMute = false;
  let ownerLockedDeafen = false;
  let mutedBeforeOwnerLock = false;
  let deafenedBeforeOwnerLock = false;

  function syncRtcVoiceMode(): void {
    const rtc = getRtc();
    if (!rtc) return;
    rtc.setVoiceBitrate(state.audioSettings.studioMode ? 256_000 : 160_000);
    (rtc as RTCMesh & RTCMeshExtendedHooks).setVoiceMonoMode?.(!state.audioSettings.studioMode);
  }

  function buildMicConstraints(opts?: { includeLatency?: boolean }): MediaStreamConstraints {
    const s = state.audioSettings;
    const audioConstraints: MediaTrackConstraints & { latency?: { ideal: number } } = {
      deviceId: s.deviceId ? { exact: s.deviceId } : undefined,
      echoCancellation: true,
      noiseSuppression: !s.nsEnabled,
      autoGainControl: true,
      // Mono (1ch) by default for real-time AEC3 + 10ms Opus; honor studioMode=2 only if explicitly enabled.
      channelCount: { ideal: s.studioMode ? 2 : 1 },
      sampleRate: { ideal: 48000 },
      sampleSize: { ideal: 16 },
    };
    if (opts?.includeLatency !== false) {
      audioConstraints.latency = { ideal: 0 };
    }
    return {
      audio: audioConstraints,
      video: false,
    };
  }

  function configureLocalVoiceTrack(track?: MediaStreamTrack): void {
    if (!track) return;
    track.enabled = !state.profile.muted && !state.profile.deafened;
    try {
      // Always hint 'speech' for voice microphone so Chromium/WebRTC keeps AEC3/voice heuristics optimal
      track.contentHint = 'speech';
    } catch {
      // ignore
    }
  }

  function shouldEnableCallSidetone(): boolean {
    return Boolean(
      !isDestroyed() &&
        state.audioSettings.voiceSidetone &&
        state.profile.voiceChannel &&
        state.voiceProcessor &&
        !state.profile.muted &&
        !state.profile.deafened &&
        !state.recording.active &&
        !state.micTestActive
    );
  }

  function syncVoiceSidetone(): void {
    if (!state.voiceProcessor) return;
    const enable = shouldEnableCallSidetone();
    if (enable && state.audioSettings.outputDeviceId) {
      void audio.setOutputDevice(state.audioSettings.outputDeviceId);
    }
    state.voiceProcessor.setCallSidetone(enable);
  }

  function setLocalMicEnabled(enabled: boolean): void {
    if (state.localVoiceStream) {
      for (const t of state.localVoiceStream.getAudioTracks()) t.enabled = enabled;
    }
    if (state.rawMicStream) {
      for (const t of state.rawMicStream.getAudioTracks()) t.enabled = enabled;
    }
  }

  function releaseLocalMic(): void {
    localMicOsMuted = false;
    state.micTestActive = false;
    state.abMode = 'processed';
    state.nsStatus = { ...state.nsStatus, status: 'disabled' };
    if (unregisterFallbackMicTracks) {
      unregisterFallbackMicTracks();
      unregisterFallbackMicTracks = null;
    }
    if (state.voiceProcessor) {
      state.voiceProcessor.setCallSidetone(false);
      state.voiceProcessor.setMicTest(false);
      state.voiceProcessor.destroy();
      state.voiceProcessor = null;
    }
    const prevRaw = state.rawMicStream;
    const prevLocal = state.localVoiceStream;
    if (prevLocal) audio.detachMonitor(state.peerId);
    state.rawMicStream = null;
    state.localVoiceStream = null;
    if (prevRaw) {
      for (const t of prevRaw.getTracks()) t.stop();
    }
    if (prevLocal && prevLocal !== prevRaw) {
      for (const t of prevLocal.getTracks()) if (t.readyState !== 'ended') t.stop();
    }
    renderNsUi();
  }

  function setupProcessedLocalMic(rawStream: MediaStream): void {
    // BUG-20 defense-in-depth: never leak a previous rawMicStream or VoiceProcessorHandle
    if (state.rawMicStream || state.voiceProcessor || state.localVoiceStream) {
      releaseLocalMic();
    }
    state.rawMicStream = rawStream;
    let processor: VoiceProcessorHandle | null = null;
    try {
      processor = audio.createVoiceProcessor(rawStream, {
        inputGain: state.audioSettings.micGain,
        voiceBoost: state.audioSettings.voiceBoost,
        channelCount: state.audioSettings.studioMode ? 2 : 1,
        nsEnabled: state.audioSettings.nsEnabled,
        nsIntensity: state.audioSettings.nsIntensity,
        nsMode: state.audioSettings.nsMode,
        voiceIsolation: state.audioSettings.voiceIsolation,
        onNsStatus: handleNsStatusUpdate,
        onOutputStreamChange: (nextStream) => {
          if (isDestroyed() || state.rawMicStream !== rawStream) return;
          if (!nextStream || state.localVoiceStream === nextStream) return;
          state.localVoiceStream = nextStream;
          configureLocalVoiceTrack(nextStream.getAudioTracks()[0]);
          audio.attachMonitor(state.peerId, nextStream, { isLocal: true });
          if (state.profile.voiceChannel) {
            getRtc()?.setLocalVoiceStream(nextStream);
          }
        },
      });
    } catch {
      processor = null;
    }

    if (processor && processor.stream && processor.stream.getAudioTracks().length > 0) {
      if (unregisterFallbackMicTracks) {
        unregisterFallbackMicTracks();
        unregisterFallbackMicTracks = null;
      }
      state.voiceProcessor = processor;
      state.localVoiceStream = processor.stream;
    } else {
      processor?.destroy();
      state.voiceProcessor = null;
      state.localVoiceStream = rawStream;
      unregisterFallbackMicTracks?.();
      unregisterFallbackMicTracks = audio.registerLocalMicTrackIds?.(rawStream) ?? audio.registerLocalTrackIds(rawStream);
    }

    const rawTrack = rawStream.getAudioTracks()[0];
    configureLocalVoiceTrack(rawTrack);
    configureLocalVoiceTrack(state.localVoiceStream.getAudioTracks()[0]);
    audio.attachMonitor(state.peerId, state.localVoiceStream, { isLocal: true });
    syncVoiceSidetone();

    // Auto-recover if USB headset/microphone is unplugged mid-call or interrupted by mobile OS
    localMicOsMuted = Boolean(rawTrack?.muted);
    if (rawTrack) {
      rawTrack.addEventListener('mute', () => {
        if (isDestroyed() || state.rawMicStream !== rawStream) return;
        localMicOsMuted = true;
      });
      rawTrack.addEventListener('unmute', () => {
        if (isDestroyed() || state.rawMicStream !== rawStream) return;
        localMicOsMuted = false;
      });
      rawTrack.addEventListener(
        'ended',
        () => {
          if (isDestroyed() || state.rawMicStream !== rawStream || !state.profile.voiceChannel) return;
          // Never replace a device the caller just selected with the system default.
          if (pendingMicSwap === micReacquireSeq) return;
          state.audioSettings.deviceId = '';
          saveStorage('lc_device_id', '');
          void swapLocalMic(true);
        },
        { once: true }
      );
    }
  }

  async function acquireRawMicStream(stillRequested: () => boolean = () => true): Promise<MediaStream> {
    const request = async (constraints: MediaStreamConstraints): Promise<MediaStream> => {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState === 'ended') {
        for (const t of stream.getTracks()) t.stop();
        throw new DOMException('Microfone indisponível.', 'NotFoundError');
      }
      return stream;
    };
    const checkRetry = (err: unknown): void => {
      if (isDestroyed() || !stillRequested() || (err instanceof Error && err.name === 'NotAllowedError')) {
        throw err;
      }
    };
    try {
      return await request(buildMicConstraints({ includeLatency: true }));
    } catch (err) {
      checkRetry(err);
      const name = err instanceof DOMException ? err.name : err instanceof Error ? err.name : '';
      if (name === 'OverconstrainedError' || name === 'TypeError') {
        try {
          return await request(buildMicConstraints({ includeLatency: false }));
        } catch (retryError) {
          checkRetry(retryError);
        }
      }
      if (state.audioSettings.deviceId && (name === 'OverconstrainedError' || name === 'NotFoundError')) {
        state.audioSettings.deviceId = '';
        saveStorage('lc_device_id', '');
        try {
          return await request(buildMicConstraints({ includeLatency: false }));
        } catch (retryError) {
          checkRetry(retryError);
        }
      }
      if (name === 'OverconstrainedError' || name === 'NotReadableError' || name === 'AbortError' || name === 'TypeError') {
        const s = state.audioSettings;
        try {
          return await request({
            audio: {
              echoCancellation: true,
              noiseSuppression: !s.nsEnabled,
              autoGainControl: true,
            },
            video: false,
          });
        } catch (retryError) {
          checkRetry(retryError);
          return request({ audio: true, video: false });
        }
      }
      throw err;
    }
  }

  async function reacquireLocalMicIfNeeded(): Promise<void> {
    return swapLocalMic(false);
  }

  function enterListenerMode(): void {
    releaseLocalMic();
    state.profile.micAvailable = false;
    state.profile.muted = true;
    state.speakingPeers.delete(state.peerId);
    try { getRtc()?.setLocalVoiceStream(null); } catch { /* stopped tracks cannot transmit */ }
    bumpStateSeq();
    void syncVoiceStateToBridge();
    renderControls();
    renderVoiceStage();
  }

  async function swapLocalMic(automatic: boolean): Promise<void> {
    if (!state.joined || isDestroyed() || !state.profile.voiceChannel ||
        (automatic && !state.localVoiceStream && !state.rawMicStream)) return;
    const room = state.activeCommunityId;
    const channel = state.profile.voiceChannel;
    const previousRaw = state.rawMicStream;
    const reqId = ++micReacquireSeq;
    pendingMicSwap = reqId;
    const current = () => reqId === micReacquireSeq && state.joined && !isDestroyed() &&
      state.activeCommunityId === room && state.profile.voiceChannel === channel;
    try {
      const newRawStream = await acquireRawMicStream(current);
      if (!current()) {
        for (const t of newRawStream.getTracks()) t.stop();
        return;
      }
      releaseLocalMic();
      setupProcessedLocalMic(newRawStream);
      state.profile.micAvailable = true;
      getRtc()?.setLocalVoiceStream(state.localVoiceStream);
      if (automatic) toast('Microfone reconectado automaticamente no dispositivo padrão.', 'info', 3500);
    } catch {
      if (!current()) return;
      if (!automatic && state.rawMicStream === previousRaw && previousRaw?.getAudioTracks().some(t => t.readyState === 'live')) {
        toast('Não foi possível alternar as configurações de microfone.', 'warn');
        return;
      }
      enterListenerMode();
      toast('Microfone desconectado (modo ouvinte). Conecte um microfone e clique em desmutar.', 'warn', 4500);
    } finally {
      if (pendingMicSwap === reqId) pendingMicSwap = null;
    }
  }

  async function joinVoiceChannel(channelId: string): Promise<void> {
    if (!state.joined || isDestroyed()) return;
    audio.ensureContext();
    stopMicTestSafe();
    const prevChannel = state.profile.voiceChannel;

    const joinSeq = ++voiceJoinSeq;
    if (prevChannel === channelId) {
      state.activeVoiceView = channelId;
      renderAll();
      return;
    }

    const communityId = state.activeCommunityId;
    const isCurrent = () =>
      joinSeq === voiceJoinSeq && state.joined && communityId === state.activeCommunityId && !isDestroyed();
    if (prevChannel) {
      cancelPendingCaptures();
      micReacquireSeq += 1;
      stopActiveVideo();
      if (state.rawMicStream?.getAudioTracks()[0]?.readyState === 'ended') releaseLocalMic();
    }

    // Acquire mic & lazy-load GTCRN WASM SIMD ONLY when entering voice
    if (!state.localVoiceStream) {
      try {
        const rawStream = await acquireRawMicStream(isCurrent);
        if (!isCurrent()) {
          for (const t of rawStream.getTracks()) t.stop();
          return;
        }
        releaseLocalMic();
        setupProcessedLocalMic(rawStream);
        state.profile.micAvailable = true;
      } catch {
        if (!isCurrent()) return;
        releaseLocalMic();
        state.profile.micAvailable = false;
        state.profile.muted = true;
        toast(
          'Entrou sem microfone (modo ouvinte). Você ainda pode ouvir a sala e transmitir sua tela.',
          'warn',
          4500
        );
      }
    }

    if (!isCurrent()) return;

    state.profile.voiceChannel = channelId;
    state.activeVoiceView = channelId;
    if (isLocalForcedDeafened?.() || isLocalForcedMuted?.()) {
      updateOwnerLocks(Boolean(isLocalForcedMuted?.()), Boolean(isLocalForcedDeafened?.()));
      setLocalMicEnabled(false);
      applyDeafenToAudioElements();
    }
    bumpStateSeq();
    syncVoiceSidetone();

    audio.play('join');

    syncRtcVoiceMode();
    try {
      getRtc()?.setLocalVoiceStream(state.localVoiceStream);
    } catch {
      enterListenerMode();
      toast('Falha ao enviar o microfone. Você entrou como ouvinte.', 'warn');
    }
    if (isNativeBroadcastActive()) {
      syncNativeBroadcastPeers();
    }
    void syncVoiceStateToBridge();

    renderAll();
  }

  function cancelPendingCaptures(): void {
    if (state.isStartingScreen) stopScreenShare({ silent: true });
    if (state.isTogglingCamera) stopLocalCamera({ silent: true });
  }

  function stopActiveVideo(): void {
    if (state.localScreenStream || state.profile.screenSharing || isNativeBroadcastActive()) {
      stopScreenShare({ silent: true });
    }
    if (state.localCameraStream || state.profile.cameraOn) stopLocalCamera({ silent: true });
  }

  function leaveVoiceChannel({ silent = false } = {}): void {
    // BUG-20: invalidate any in-flight joinVoiceChannel() BEFORE early return
    voiceJoinSeq += 1;
    micReacquireSeq += 1;
    stopMicTestSafe();
    cancelPendingCaptures();
    if (!state.profile.voiceChannel) return;

    stopActiveVideo();

    releaseLocalMic();
    state.speakingPeers.delete(state.peerId);

    state.profile.voiceChannel = null;
    state.profile.screenSharing = false;
    state.profile.cameraOn = false;
    bumpStateSeq();
    state.watchingStreamPeerId = null;
    state.pendingWatchPeerId = null;
    state.theaterMinimized = false;

    for (const pid of Array.from(state.remoteVoiceStreams.keys())) {
      cleanupRemotePeerMedia(pid);
    }
    for (const pid of Array.from(state.remoteScreenStreams.keys())) {
      cleanupRemotePeerMedia(pid);
    }
    for (const pid of Array.from(state.remoteCameraStreams.keys())) {
      cleanupRemotePeerMedia(pid);
    }
    state.remoteCameraStreams.clear();

    const rtc = getRtc();
    rtc?.setLocalVoiceStream(null);
    rtc?.setLocalScreenStream(null);
    rtc?.setLocalCameraStream(null);
    void syncVoiceStateToBridge();

    if (!silent) {
      audio.play('leave');
      toast('Você saiu da sala de voz.', 'info');
    }
    deps.onVoiceChannelLeft?.();
    renderAll();
  }

  function toggleMute(): void {
    if (isDestroyed()) return;
    audio.ensureContext();
    if (ownerLockedDeafen || isLocalForcedDeafened?.()) {
      state.profile.deafened = true;
      state.profile.muted = true;
      setLocalMicEnabled(false);
      applyDeafenToAudioElements();
      renderControls();
      renderVoiceStage();
      toast('Seu áudio foi silenciado pelo dono da sala.', 'warn', 3200);
      return;
    }
    if (ownerLockedMute || isLocalForcedMuted?.()) {
      state.profile.muted = true;
      setLocalMicEnabled(false);
      renderControls();
      renderVoiceStage();
      toast('Seu microfone foi mutado pelo dono da sala.', 'warn', 3200);
      return;
    }
    if (!state.profile.micAvailable && state.profile.voiceChannel) {
      // Allow hot-plugging a microphone while in listener mode and clicking Unmute!
      void (async () => {
        const reqId = ++micReacquireSeq;
        const unmuteId = ++unmuteSeq;
        const room = state.activeCommunityId;
        const channel = state.profile.voiceChannel;
        const mayUnmute = () =>
          reqId === micReacquireSeq && unmuteId === unmuteSeq && !isDestroyed() &&
          state.joined && state.activeCommunityId === room && state.profile.voiceChannel === channel &&
          !ownerLockedMute && !ownerLockedDeafen && !isLocalForcedMuted?.() && !isLocalForcedDeafened?.();
        try {
          const freshStream = await acquireRawMicStream(mayUnmute);
          if (!mayUnmute()) {
            for (const t of freshStream.getTracks()) t.stop();
            return;
          }
          releaseLocalMic();
          setupProcessedLocalMic(freshStream);
          state.profile.micAvailable = true;
          state.profile.muted = false;
          if (state.profile.deafened) {
            state.profile.deafened = false;
            applyDeafenToAudioElements();
          }
          setLocalMicEnabled(true);
          syncVoiceSidetone();
          getRtc()?.setLocalVoiceStream(state.localVoiceStream);
          audio.play('unmute');
          bumpStateSeq();
          void syncVoiceStateToBridge();
          renderControls();
          renderChannels();
          renderVoiceStage();
          toast('Microfone ativado!', 'ok', 2500);
        } catch {
          if (mayUnmute()) {
            enterListenerMode();
            toast('Nenhum microfone disponível neste dispositivo.', 'warn');
          }
        }
      })();
      return;
    }
    state.profile.muted = !state.profile.muted;
    if (!state.profile.muted && state.profile.deafened) {
      state.profile.deafened = false;
      applyDeafenToAudioElements();
    }
    setLocalMicEnabled(!state.profile.muted && !state.profile.deafened);
    if (state.profile.muted) {
      stopMicTestSafe();
      state.speakingPeers.delete(state.peerId);
      updateSpeakingDOM(state.peerId, false);
      updateSpeakingLevelDOM(state.peerId, 0);
      deps.onLocalVoiceMuted?.(false);
    }
    syncVoiceSidetone();
    audio.play(state.profile.muted ? 'mute' : 'unmute');
    bumpStateSeq();
    void syncVoiceStateToBridge();
    renderControls();
    renderChannels();
    renderVoiceStage();
  }

  function toggleDeafen(): void {
    if (isDestroyed()) return;
    unmuteSeq += 1;
    audio.ensureContext();
    if (ownerLockedDeafen || isLocalForcedDeafened?.()) {
      state.profile.deafened = true;
      state.profile.muted = true;
      setLocalMicEnabled(false);
      applyDeafenToAudioElements();
      renderControls();
      renderVoiceStage();
      toast('Seu áudio foi silenciado pelo dono da sala.', 'warn', 3200);
      return;
    }
    state.profile.deafened = !state.profile.deafened;
    if (state.profile.deafened) {
      state.prevMutedBeforeDeafen = ownerLockedMute ? mutedBeforeOwnerLock : state.profile.muted;
      state.profile.muted = true;
    } else {
      state.profile.muted = ownerLockedMute || Boolean(isLocalForcedMuted?.()) ||
        state.profile.micAvailable === false || state.prevMutedBeforeDeafen;
    }

    setLocalMicEnabled(!state.profile.muted && !state.profile.deafened);
    if (state.profile.deafened || state.profile.muted) {
      stopMicTestSafe();
      state.speakingPeers.delete(state.peerId);
      updateSpeakingDOM(state.peerId, false);
      updateSpeakingLevelDOM(state.peerId, 0);
      deps.onLocalVoiceMuted?.(state.profile.deafened);
    }
    syncVoiceSidetone();
    applyDeafenToAudioElements();
    audio.play(state.profile.deafened ? 'deafen' : 'unmute');
    bumpStateSeq();
    void syncVoiceStateToBridge();
    renderControls();
    renderChannels();
    renderVoiceStage();
  }

  // Keep local choices separate from temporary moderation, including overlapping locks.
  function updateOwnerLocks(forceMuted: boolean, forceDeafened: boolean): void {
    const { profile } = state;
    const localMute = ownerLockedMute
      ? mutedBeforeOwnerLock
      : profile.deafened ? state.prevMutedBeforeDeafen : profile.muted;
    const localDeafen = ownerLockedDeafen ? deafenedBeforeOwnerLock : profile.deafened;
    if (forceMuted || forceDeafened) unmuteSeq += 1;
    if (forceMuted) mutedBeforeOwnerLock = localMute;
    if (forceDeafened) deafenedBeforeOwnerLock = localDeafen;
    ownerLockedMute = forceMuted;
    ownerLockedDeafen = forceDeafened;
    profile.deafened = forceDeafened || localDeafen;
    if (profile.deafened) state.prevMutedBeforeDeafen = localMute;
    profile.muted = forceMuted || profile.deafened || localMute || profile.micAvailable === false;
  }

  function applyOwnerForcedVoiceState(locks: {
    forceMuted: boolean;
    forceDeafened: boolean;
    justMuted?: boolean;
    justDeafened?: boolean;
  }): void {
    const { muted, deafened } = state.profile;
    updateOwnerLocks(locks.forceMuted, locks.forceDeafened);
    const changed = muted !== state.profile.muted || deafened !== state.profile.deafened;

    setLocalMicEnabled(!state.profile.muted && !state.profile.deafened);
    if (state.profile.muted || state.profile.deafened) {
      stopMicTestSafe();
      state.speakingPeers.delete(state.peerId);
      updateSpeakingDOM(state.peerId, false);
      updateSpeakingLevelDOM(state.peerId, 0);
      deps.onLocalVoiceMuted?.(state.profile.deafened);
    }
    syncVoiceSidetone();
    applyDeafenToAudioElements();
    if (locks.justDeafened) {
      audio.play('deafen');
    } else if (locks.justMuted) {
      audio.play('mute');
    }
    if (changed) {
      bumpStateSeq();
      void syncVoiceStateToBridge();
    }
    renderControls();
    renderChannels();
    renderVoiceStage();
    renderMembers();
  }

  function releaseOwnerForcedVoiceLocks(): void {
    if (!ownerLockedMute && !ownerLockedDeafen) return;
    applyOwnerForcedVoiceState({ forceMuted: false, forceDeafened: false });
  }

  function stopLocalCamera({ silent = false } = {}): void {
    cameraSeq += 1;
    state.isTogglingCamera = false;
    const oldStream = state.localCameraStream;
    state.localCameraStream = null;
    const wasOn = Boolean(state.profile.cameraOn || oldStream);
    state.profile.cameraOn = false;

    if (oldStream) {
      for (const t of oldStream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }

    if (!wasOn) return;
    bumpStateSeq();
    try { getRtc()?.setLocalCameraStream(null); } catch { /* camera was stopped locally */ }
    void syncVoiceStateToBridge();
    renderControls();
    renderVoiceStage();
    renderMembers();
    if (!silent) {
      toast('Câmera desligada.', 'info', 2200);
    }
    deps.onLocalCameraStopped?.();
  }

  async function toggleCamera(): Promise<void> {
    if (state.isTogglingCamera || !state.joined || isDestroyed()) return;
    if (state.localCameraStream || state.profile.cameraOn) {
      stopLocalCamera();
      return;
    }

    if (!state.profile.voiceChannel) {
      toast('Entre na chamada de voz para ligar a câmera.', 'info', 2800);
      return;
    }

    if (!window.isSecureContext) {
      toast('A câmera exige contexto seguro (HTTPS ou localhost).', 'warn', 4000);
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      toast('Câmera não suportada neste navegador ou dispositivo.', 'warn', 4000);
      return;
    }

    state.isTogglingCamera = true;
    const request = ++cameraSeq;
    const communityId = state.activeCommunityId;
    const channelId = state.profile.voiceChannel;
    const isCurrent = () =>
      request === cameraSeq && !isDestroyed() && state.joined &&
      state.activeCommunityId === communityId && state.profile.voiceChannel === channelId;
    let stream: MediaStream | undefined;
    try {
      const videoConstraints: MediaTrackConstraints = isMobileDevice()
        ? {
            facingMode: { ideal: 'user' },
            width: { ideal: 640 },
            height: { ideal: 480 },
            frameRate: { ideal: 24, max: 30 },
          }
        : {
            facingMode: { ideal: 'user' },
            width: { ideal: 1280, max: 1280 },
            height: { ideal: 720, max: 720 },
            frameRate: { ideal: 30, max: 30 },
          };
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });
      } catch (err) {
        if (!isCurrent()) return;
        const name = err instanceof DOMException ? err.name : '';
        if (
          name === 'OverconstrainedError' ||
          name === 'ConstraintNotSatisfiedError' ||
          name === 'NotReadableError' ||
          name === 'AbortError'
        ) {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } else {
          throw err;
        }
      }

      if (!isCurrent()) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }

      const vTrack = stream.getVideoTracks()[0];
      if (!vTrack || vTrack.readyState === 'ended') {
        for (const t of stream.getTracks()) t.stop();
        toast('Não foi possível iniciar a faixa de vídeo da câmera.', 'err', 3500);
        return;
      }

      try {
        vTrack.contentHint = 'motion';
      } catch {
        // ignore
      }

      vTrack.addEventListener(
        'ended',
        () => {
          if (state.localCameraStream === stream) {
            stopLocalCamera({ silent: true });
            toast('Câmera desconectada.', 'warn', 3200);
          }
        },
        { once: true }
      );

      state.localCameraStream = stream;
      state.profile.cameraOn = true;
      bumpStateSeq();
      getRtc()?.setLocalCameraStream(stream);
      void syncVoiceStateToBridge();
      renderControls();
      renderVoiceStage();
      renderMembers();
      toast('Câmera ativada!', 'ok', 2200);
    } catch (err) {
      if (!isCurrent()) return;
      if (stream && state.localCameraStream === stream) {
        stopLocalCamera({ silent: true });
      } else if (stream) {
        for (const t of stream.getTracks()) t.stop();
      }
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        toast('Permissão da câmera negada. Libere o acesso nas configurações do navegador ou sistema.', 'warn', 4500);
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        toast('Nenhuma câmera encontrada neste dispositivo.', 'warn', 3800);
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        toast('A câmera está em uso por outro aplicativo ou indisponível.', 'warn', 4200);
      } else if (name === 'OverconstrainedError') {
        toast('A câmera não suportou as configurações solicitadas.', 'warn', 3800);
      } else {
        toast('Não foi possível ativar a câmera.', 'err', 3800);
      }
    } finally {
      if (request === cameraSeq) state.isTogglingCamera = false;
    }
  }

  function computeRemoteVoiceGain(pid: string): number {
    if (state.profile.deafened) return 0;
    const peerVol = getPeerVolume(pid);
    return Math.max(0, Math.min(4.5, peerVol * state.audioSettings.outputVolume));
  }

  function resumeAllRemoteAudio(): void {
    const ctx = audio.ensureContext();
    if (ctx && ctx.state !== 'running') {
      ctx
        .resume()
        .then(() => {
          if (ctx.state === 'running') {
            applyDeafenToAudioElements();
          }
        })
        .catch(() => {});
    }
    for (const [pid, el] of state.remoteAudioEls) {
      if (el.paused) {
        // Atomic mutual exclusion: NEVER leave WebAudio connected while unmuting & starting native <audio>
        audio.detachRemoteVoice(pid);
        const gain = computeRemoteVoiceGain(pid);
        el.muted = state.profile.deafened || gain <= 0.001;
        el.volume = Math.max(0, Math.min(1, gain));
        el.play()
          .then(() => {
            if (state.remoteAudioEls.get(pid) === el) {
              updateRemotePeerOutputGain(pid);
            }
          })
          .catch(() => {
            scheduleRemoteAudioUnlockRetry();
          });
      } else {
        updateRemotePeerOutputGain(pid);
      }
    }
  }

  function scheduleRemoteAudioUnlockRetry(): void {
    if (remoteAudioRetryBound || isDestroyed()) return;
    remoteAudioRetryBound = true;
    const onUserGesture = (): void => {
      remoteAudioRetryBound = false;
      cleanupRemoteAudioRetry = null;
      window.removeEventListener('pointerdown', onUserGesture);
      window.removeEventListener('touchend', onUserGesture);
      window.removeEventListener('click', onUserGesture);
      window.removeEventListener('keydown', onUserGesture);
      if (!isDestroyed()) {
        resumeAllRemoteAudio();
      }
    };
    cleanupRemoteAudioRetry = () => {
      remoteAudioRetryBound = false;
      window.removeEventListener('pointerdown', onUserGesture);
      window.removeEventListener('touchend', onUserGesture);
      window.removeEventListener('click', onUserGesture);
      window.removeEventListener('keydown', onUserGesture);
    };
    window.addEventListener('pointerdown', onUserGesture, { passive: true });
    window.addEventListener('touchend', onUserGesture, { passive: true });
    window.addEventListener('click', onUserGesture, { passive: true });
    window.addEventListener('keydown', onUserGesture, { passive: true });
  }

  function updateRemotePeerOutputGain(pid: string): void {
    const targetGain = computeRemoteVoiceGain(pid);
    const audioEl = state.remoteAudioEls.get(pid);
    const needsWebAudioBoost = !state.profile.deafened && targetGain > 1.001;
    // iOS Safari ignores HTMLAudioElement.volume (read-only 1.0), so route through
    // Web Audio GainNode when scaling 0..100% and AudioContext is running.
    const needsIosWebAudioGain =
      isIosDevice() &&
      !state.profile.deafened &&
      Math.abs(targetGain - 1) > 0.01 &&
      audio.ctx?.state === 'running';
    const shouldMuteNative = state.profile.deafened || targetGain <= 0.001;

    // AEC-safe hybrid routing:
    // - At normal volume (<= 100%) or when deafened, play directly through the native <audio> element
    //   so Chromium/WebView2 feeds the exact far-end reference into WebRTC AEC3 (zero acoustic echo!).
    // - Only engage WebAudio boost (> 100%) when the user explicitly boosts volume above 1.0x (or on iOS for volume scaling).
    if (!needsWebAudioBoost && !needsIosWebAudioGain) {
      audio.detachRemoteVoice(pid);
      if (!audioEl) return;
      audioEl.muted = shouldMuteNative;
      audioEl.volume = Math.max(0, Math.min(1, targetGain));
      if (audioEl.paused && !pendingSinkEls.has(audioEl)) {
        const currentEl = audioEl;
        currentEl
          .play()
          .then(() => {
            if (state.remoteAudioEls.get(pid) === currentEl) {
              const g = computeRemoteVoiceGain(pid);
              const needsIosNow =
                isIosDevice() &&
                !state.profile.deafened &&
                Math.abs(g - 1) > 0.01 &&
                audio.ctx?.state === 'running';
              if ((g <= 1.001 || state.profile.deafened) && !needsIosNow) {
                currentEl.muted = state.profile.deafened || g <= 0.001;
                currentEl.volume = Math.max(0, Math.min(1, g));
              } else {
                updateRemotePeerOutputGain(pid);
              }
            }
          })
          .catch(() => {
            scheduleRemoteAudioUnlockRetry();
          });
      }
      return;
    }

    const ctxRunning = audio.ctx?.state === 'running';
    if (!audioEl) {
      if (ctxRunning) {
        if (!audio.setRemoteVoiceGain(pid, targetGain)) {
          const stream = state.remoteVoiceStreams.get(pid);
          if (stream && !audio.isLocalStream(stream)) {
            audio.attachRemoteVoice(pid, stream, targetGain);
          }
        }
      } else {
        audio.detachRemoteVoice(pid);
      }
      return;
    }

    // Atomic mutual exclusion: NEVER attach WebAudio while <audio> is paused or AudioContext is suspended.
    if (audioEl.paused || !ctxRunning) {
      audio.detachRemoteVoice(pid);
      audioEl.muted = shouldMuteNative;
      audioEl.volume = Math.max(0, Math.min(1, targetGain));
      if (audioEl.paused && !pendingSinkEls.has(audioEl)) {
        const currentEl = audioEl;
        currentEl
          .play()
          .then(() => {
            if (state.remoteAudioEls.get(pid) !== currentEl) return;
            updateRemotePeerOutputGain(pid);
          })
          .catch(() => {
            scheduleRemoteAudioUnlockRetry();
          });
      } else if (!audioEl.paused) {
        scheduleRemoteAudioUnlockRetry();
      }
      return;
    }

    // Both AudioContext is running AND <audio> is actively decoding (!paused):
    // Mute <audio> FIRST before connecting WebAudio so the two sinks NEVER overlap even for 1ms!
    audioEl.muted = true;
    let routedViaWebAudio = audio.setRemoteVoiceGain(pid, targetGain);
    if (!routedViaWebAudio) {
      const stream = state.remoteVoiceStreams.get(pid);
      if (stream && !audio.isLocalStream(stream)) {
        routedViaWebAudio = audio.attachRemoteVoice(pid, stream, targetGain).routedViaWebAudio;
      }
    }
    if (!routedViaWebAudio) {
      audio.detachRemoteVoice(pid);
      audioEl.muted = shouldMuteNative;
      audioEl.volume = Math.max(0, Math.min(1, targetGain));
      scheduleRemoteAudioUnlockRetry();
    }
  }

  function applyDeafenToAudioElements(): void {
    for (const pid of state.remoteAudioEls.keys()) {
      updateRemotePeerOutputGain(pid);
    }
    syncActiveAudioPlayerGain();
    if (els.lightboxVideo) {
      els.lightboxVideo.muted = Boolean(state.profile.deafened);
    }
    if (els.lightboxNativeAudio) {
      els.lightboxNativeAudio.muted = Boolean(state.profile.deafened);
    }
    if (state.watchingStreamPeerId === 'local') {
      els.screenVideo.muted = true;
    } else if (state.watchingStreamPeerId) {
      els.screenVideo.muted = state.profile.deafened || state.streamMuted;
    }
  }

  function handleRemoteVoiceStream(peerId: string, stream: MediaStream | null): void {
    if (!peerId || peerId === state.peerId) return;
    if (isDestroyed() || (stream && (!state.joined || !state.profile.voiceChannel))) return;
    if (stream && audio.isLocalStream(stream)) return;
    if (!stream || !stream.getAudioTracks().some(t => t.readyState !== 'ended')) {
      remoteAudioUnmuteCleanups.get(peerId)?.();
      remoteAudioUnmuteCleanups.delete(peerId);
      state.remoteVoiceStreams.delete(peerId);
      state.speakingPeers.delete(peerId);
      audio.detachMonitor(peerId);
      audio.detachRemoteVoice(peerId);
      const oldEl = state.remoteAudioEls.get(peerId);
      if (oldEl) {
        oldEl.srcObject = null;
        oldEl.remove();
        state.remoteAudioEls.delete(peerId);
      }
      updateSpeakingDOM(peerId, false);
      updateSpeakingLevelDOM(peerId, 0);
      return;
    }

    state.remoteVoiceStreams.set(peerId, stream);
    const existingScreen = state.remoteScreenStreams.get(peerId);
    if (existingScreen && existingScreen.getAudioTracks().length > 0) {
      const voiceIds = new Set(stream.getAudioTracks().map((t) => t.id).filter(Boolean));
      const keptScreenAudio = existingScreen.getAudioTracks().filter((t) => !t.id || !voiceIds.has(t.id));
      if (keptScreenAudio.length !== existingScreen.getAudioTracks().length) {
        state.remoteScreenStreams.set(
          peerId,
          new MediaStream([...existingScreen.getVideoTracks(), ...keptScreenAudio])
        );
        if (state.watchingStreamPeerId === peerId) {
          renderVoiceStage();
        }
      }
    }
    let audioEl = state.remoteAudioEls.get(peerId);
    let createdNewEl = false;
    if (!audioEl) {
      createdNewEl = true;
      audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.preload = 'none';
      audioEl.setAttribute('playsinline', 'true');
      try {
        (audioEl as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
      } catch {
        // ignore
      }
      els.remoteAudioContainer.appendChild(audioEl);
      state.remoteAudioEls.set(peerId, audioEl);
    }
    if (audioEl.srcObject !== stream) {
      audioEl.srcObject = stream;
    }

    const targetGain = computeRemoteVoiceGain(peerId);
    const needsWebAudioBoost = !state.profile.deafened && targetGain > 1.001;
    const ctx = audio.ensureContext();

    // Atomic mutual exclusion: NEVER attach WebAudio before native <audio>.play() resolves!
    // Always detach any prior WebAudio route first so <audio> and AudioContext.destination
    // can NEVER output the same peer's voice simultaneously (zero double-audio echo).
    audio.detachRemoteVoice(peerId);

    audioEl.muted = state.profile.deafened || targetGain <= 0.001;
    audioEl.volume = Math.max(0, Math.min(1, targetGain));

    const currentEl = audioEl;
    const finalizeAudioRouting = (): void => {
      if (state.remoteAudioEls.get(peerId) !== currentEl || currentEl.srcObject !== stream) return;
      if (currentEl.paused) {
        audio.detachRemoteVoice(peerId);
        const liveGain = computeRemoteVoiceGain(peerId);
        currentEl.muted = state.profile.deafened || liveGain <= 0.001;
        currentEl.volume = Math.max(0, Math.min(1, liveGain));
        scheduleRemoteAudioUnlockRetry();
        return;
      }
      updateRemotePeerOutputGain(peerId);
    };

    const startPlayback = (): void => {
      if (state.remoteAudioEls.get(peerId) !== currentEl || currentEl.srcObject !== stream) return;
      const playPromise = currentEl.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => {
            finalizeAudioRouting();
          })
          .catch(() => {
            if (state.remoteAudioEls.get(peerId) !== currentEl || currentEl.srcObject !== stream) return;
            audio.detachRemoteVoice(peerId);
            const liveGain = computeRemoteVoiceGain(peerId);
            currentEl.muted = state.profile.deafened || liveGain <= 0.001;
            currentEl.volume = Math.max(0, Math.min(1, liveGain));
            scheduleRemoteAudioUnlockRetry();
          });
      } else {
        finalizeAudioRouting();
      }
    };

    if (createdNewEl && state.audioSettings.outputDeviceId) {
      // Apply output sink BEFORE play() so Chromium/WebView2 never aborts play() mid-sink-switch
      pendingSinkEls.add(currentEl);
      void applySinkIdToElement(currentEl, state.audioSettings.outputDeviceId).finally(() => {
        pendingSinkEls.delete(currentEl);
        startPlayback();
      });
    } else {
      startPlayback();
    }

    // If the remote WebRTC audio track starts muted and unmutes when RTP arrives, ensure <audio> is playing
    remoteAudioUnmuteCleanups.get(peerId)?.();
    const audioTracks = stream.getAudioTracks();
    const onTrackUnmute = (): void => {
      if (state.remoteAudioEls.get(peerId) !== currentEl || currentEl.srcObject !== stream) return;
      if (currentEl.paused) {
        startPlayback();
      } else {
        updateRemotePeerOutputGain(peerId);
      }
    };
    const onTrackEnded = (): void => {
      if (state.remoteVoiceStreams.get(peerId) !== stream || stream.getAudioTracks().some(t => t.readyState !== 'ended')) return;
      handleRemoteVoiceStream(peerId, null);
    };
    for (const t of audioTracks) {
      t.addEventListener?.('unmute', onTrackUnmute);
      t.addEventListener?.('ended', onTrackEnded);
    }
    remoteAudioUnmuteCleanups.set(peerId, () => {
      for (const t of audioTracks) {
        t.removeEventListener?.('unmute', onTrackUnmute);
        t.removeEventListener?.('ended', onTrackEnded);
      }
    });

    if (needsWebAudioBoost && ctx && ctx.state !== 'running') {
      scheduleRemoteAudioUnlockRetry();
      ctx
        .resume()
        .then(() => {
          if (ctx.state === 'running' && state.remoteAudioEls.get(peerId) === currentEl && currentEl.srcObject === stream) {
            updateRemotePeerOutputGain(peerId);
          }
        })
        .catch(() => {});
    }

    audio.attachMonitor(peerId, stream, { isLocal: false });
  }

  function handleRemoteScreenStream(peerId: string, stream: MediaStream | null): void {
    if (isDestroyed() || !peerId || peerId === state.peerId) return;
    if (stream && (stream === state.localScreenStream || stream === state.localCameraStream)) return;
    if (!stream || stream.getVideoTracks().length === 0) {
      state.remoteScreenStreams.delete(peerId);
      if (state.watchingStreamPeerId === peerId) {
        state.watchingStreamPeerId = null;
      }
      if (state.pendingWatchPeerId === peerId) {
        state.pendingWatchPeerId = null;
      }
      renderVoiceStage();
      renderChannels();
      return;
    }

    // Never allow any local audio track or an audio track already bound to remoteVoiceStreams
    // to be played a second time inside the screen theater <video> element!
    const rawAudioTracks = stream.getAudioTracks();
    let safeStream = stream;
    if (rawAudioTracks.length > 0) {
      const voiceTrackIds = new Set<string>();
      for (const vs of state.remoteVoiceStreams.values()) {
        for (const t of vs.getAudioTracks()) {
          if (t.id) voiceTrackIds.add(t.id);
        }
      }
      const allowedAudioTracks = rawAudioTracks.filter(
        (t) => (!t.id || !voiceTrackIds.has(t.id)) && !audio.isLocalStream(new MediaStream([t]))
      );
      if (allowedAudioTracks.length !== rawAudioTracks.length) {
        safeStream = new MediaStream([...stream.getVideoTracks(), ...allowedAudioTracks]);
      }
    }

    const wasNew = !state.remoteScreenStreams.has(peerId);
    state.remoteScreenStreams.set(peerId, safeStream);
    // Ensure the peer's presence reflects live screen sharing immediately even if
    // the WebRTC video track arrived ahead of the MQTT/P2P presence update.
    const livePeer = state.peers.get(peerId);
    if (livePeer && !livePeer.screenSharing) {
      state.peers.set(peerId, { ...livePeer, screenSharing: true });
    }

    // If the user clicked Watch while negotiation was still in flight, auto-open Theater now!
    if (state.pendingWatchPeerId === peerId) {
      state.pendingWatchPeerId = null;
      state.watchingStreamPeerId = peerId;
      state.theaterMinimized = false;
      refreshRtcLatencyHints();
    } else if (wasNew) {
      // Never auto-open theater unprompted — live preview appears inside the streamer's voice card
      const peer = state.peers.get(peerId);
      audio.play('stream-start');
      toast(`${peer?.name || 'Alguém'} está transmitindo a tela — clique na prévia para assistir.`, 'ok', 4200);
    }

    renderVoiceStage();
    renderChannels();
  }

  function handleRemoteCameraStream(peerId: string, stream: MediaStream | null): void {
    if (isDestroyed() || !peerId || peerId === state.peerId) return;
    if (!stream || stream.getVideoTracks().length === 0) {
      const had = state.remoteCameraStreams.delete(peerId);
      if (had) {
        renderVoiceStage();
        renderMembers();
      }
      return;
    }

    state.remoteCameraStreams.set(peerId, stream);
    renderVoiceStage();
    renderMembers();
  }

  function cleanupRemotePeerMedia(peerId: string): void {
    handleRemoteVoiceStream(peerId, null);
    handleRemoteScreenStream(peerId, null);
    handleRemoteCameraStream(peerId, null);
  }

  function clearAllRemoteAudioEls(): void {
    for (const cleanup of remoteAudioUnmuteCleanups.values()) {
      cleanup();
    }
    remoteAudioUnmuteCleanups.clear();
    for (const [pid, el] of state.remoteAudioEls) {
      audio.detachMonitor(pid);
      audio.detachRemoteVoice(pid);
      el.srcObject = null;
      el.remove();
    }
    state.remoteAudioEls.clear();
    audio.detachAllRemoteVoice();
  }

  function cancelPendingVoiceJoin(): void {
    voiceJoinSeq += 1;
    micReacquireSeq += 1;
    cancelPendingCaptures();
  }

  function isLocalMicOsMuted(): boolean {
    return localMicOsMuted;
  }

  function setLocalMicOsMuted(muted: boolean): void {
    localMicOsMuted = muted;
  }

  function destroy(): void {
    if (disposed) return;
    disposed = true;
    cleanupRemoteAudioRetry?.();
    cleanupRemoteAudioRetry = null;
    voiceJoinSeq += 1;
    micReacquireSeq += 1;
    cameraSeq += 1;
    state.isTogglingCamera = false;
    state.profile.cameraOn = false;
    releaseLocalMic();
    if (state.localCameraStream) {
      for (const t of state.localCameraStream.getTracks()) t.stop();
      state.localCameraStream = null;
    }
    state.remoteCameraStreams.clear();
    state.remoteScreenStreams.clear();
    state.remoteVoiceStreams.clear();
    state.speakingPeers.clear();
    clearAllRemoteAudioEls();
  }

  return {
    syncRtcVoiceMode,
    buildMicConstraints,
    configureLocalVoiceTrack,
    shouldEnableCallSidetone,
    syncVoiceSidetone,
    setLocalMicEnabled,
    releaseLocalMic,
    setupProcessedLocalMic,
    acquireRawMicStream,
    reacquireLocalMicIfNeeded,
    joinVoiceChannel,
    leaveVoiceChannel,
    toggleMute,
    toggleDeafen,
    applyOwnerForcedVoiceState,
    releaseOwnerForcedVoiceLocks,
    stopLocalCamera,
    toggleCamera,
    computeRemoteVoiceGain,
    resumeAllRemoteAudio,
    scheduleRemoteAudioUnlockRetry,
    updateRemotePeerOutputGain,
    applyDeafenToAudioElements,
    handleRemoteVoiceStream,
    handleRemoteScreenStream,
    handleRemoteCameraStream,
    cleanupRemotePeerMedia,
    clearAllRemoteAudioEls,
    cancelPendingVoiceJoin,
    isLocalMicOsMuted,
    setLocalMicOsMuted,
    destroy,
  };
}

export type VoiceCameraController = ReturnType<typeof createVoiceCameraController>;
