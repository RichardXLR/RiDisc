// Chat Voice Message Recorder & Waveform Player (WebAudio + HTMLAudio fallback, 1x / 1.5x / 2x)
// Platform-agnostic — uses shared AudioEngine and DOM bindings.

import { AudioEngine, formatAudioDuration } from '@ridisc/core';
import type { ChatAudioPayload } from '@ridisc/protocol';
import type { AudioCardPlaybackSnapshot } from './chat-renderers.js';
import {
  decodeDataUrlToBytes,
  isIosDevice,
  normalizeWaveformPeaks,
} from './storage-device.js';
import {
  isValidChatAudio,
  type AppElements,
  type AppState,
  type ToastFn,
} from './app-dom-state.js';

const MAX_DECODED_AUDIO_CACHE = 6;
const MAX_DECODED_AUDIO_BYTES = 12 * 1024 * 1024;
const AUDIO_CACHE_IDLE_EVICT_MS = 90_000;
const AUDIO_PAUSE_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
const AUDIO_PLAY_SVG =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';

export interface ChatAudioControllerDeps {
  state: AppState;
  els: AppElements;
  audio: AudioEngine;
  toast: ToastFn;
  isDestroyed: () => boolean;
  syncVoiceSidetone: () => void;
  stopMicTestSafe: () => void;
  applySinkIdToElement: (el: HTMLMediaElement, deviceId: string) => Promise<boolean | void>;
  sendChatMessage: (opts?: {
    audioPayload?: ChatAudioPayload | null;
    targetDmPeerId?: string | null;
    targetChannelId?: string;
    targetCommunityId?: string | null;
  }) => Promise<void>;
}

export function createChatAudioController(deps: ChatAudioControllerDeps) {
  const {
    state,
    els,
    audio,
    toast,
    isDestroyed,
    syncVoiceSidetone,
    stopMicTestSafe,
    applySinkIdToElement,
    sendChatMessage,
  } = deps;

  const decodedAudioBufferCache = new Map<string, AudioBuffer>();
  let decodedAudioBufferCacheBytes = 0;
  let audioCacheIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let activeCardUiCache: {
    msgId: string;
    card: HTMLElement;
    playBtn: HTMLElement | null;
    timeEl: HTMLElement | null;
    speedBtn: HTMLElement | null;
    bars: NodeListOf<Element>;
    lastPlaying: boolean | null;
    lastTimeText: string;
    lastSpeedText: string;
    lastLitCount: number;
  } | null = null;
  let isStartingRecording = false;
  // A room exit can happen while audio permissions or a FileReader are pending.
  let recordingEpoch = 0;

  function cancelAudioCacheIdleEvict(): void {
    if (audioCacheIdleTimer) {
      clearTimeout(audioCacheIdleTimer);
      audioCacheIdleTimer = null;
    }
  }

  function scheduleAudioCacheIdleEvict(): void {
    cancelAudioCacheIdleEvict();
    if (decodedAudioBufferCache.size === 0 || isDestroyed()) return;
    audioCacheIdleTimer = setTimeout(() => {
      audioCacheIdleTimer = null;
      if (!state.activeAudioPlayer.msgId) {
        clearDecodedAudioBufferCache();
      }
    }, AUDIO_CACHE_IDLE_EVICT_MS);
  }

  function audioBufferByteSize(buf: AudioBuffer): number {
    const length = Number.isFinite(buf.length) && buf.length > 0 ? buf.length : 0;
    const channels =
      Number.isFinite(buf.numberOfChannels) && buf.numberOfChannels > 0 ? buf.numberOfChannels : 1;
    return length * channels * 4;
  }

  function deleteCachedAudioBuffer(msgId: string): void {
    const prev = decodedAudioBufferCache.get(msgId);
    if (!prev) return;
    decodedAudioBufferCache.delete(msgId);
    decodedAudioBufferCacheBytes = Math.max(
      0,
      decodedAudioBufferCacheBytes - audioBufferByteSize(prev)
    );
  }

  function clearDecodedAudioBufferCache(): void {
    cancelAudioCacheIdleEvict();
    activeCardUiCache = null;
    decodedAudioBufferCache.clear();
    decodedAudioBufferCacheBytes = 0;
  }

  function getCachedAudioBuffer(msgId: string): AudioBuffer | null {
    const hit = decodedAudioBufferCache.get(msgId);
    if (!hit) return null;
    decodedAudioBufferCache.delete(msgId);
    decodedAudioBufferCache.set(msgId, hit);
    return hit;
  }

  function putCachedAudioBuffer(msgId: string, buf: AudioBuffer): void {
    deleteCachedAudioBuffer(msgId);
    const bytes = audioBufferByteSize(buf);
    if (bytes > MAX_DECODED_AUDIO_BYTES) return;
    decodedAudioBufferCache.set(msgId, buf);
    decodedAudioBufferCacheBytes += bytes;
    while (
      decodedAudioBufferCache.size > MAX_DECODED_AUDIO_CACHE ||
      (decodedAudioBufferCacheBytes > MAX_DECODED_AUDIO_BYTES && decodedAudioBufferCache.size > 1)
    ) {
      const oldest = decodedAudioBufferCache.keys().next().value;
      if (oldest === undefined) break;
      deleteCachedAudioBuffer(oldest);
    }
  }

  function pickRecorderMimeType(): string {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = isIosDevice()
      ? [
          'audio/mp4;codecs=mp4a.40.2',
          'audio/mp4',
          'audio/aac',
          'audio/webm;codecs=opus',
          'audio/webm',
        ]
      : [
          'audio/webm;codecs=opus',
          'audio/ogg;codecs=opus',
          'audio/mp4',
          'audio/webm',
        ];
    for (const mime of candidates) {
      if (MediaRecorder.isTypeSupported?.(mime)) return mime;
    }
    return '';
  }

  function cleanupRecordingResources(): void {
    const rec = state.recording;
    if (rec.timer) {
      clearInterval(rec.timer);
      rec.timer = null;
    }
    if (rec.rafId) {
      cancelAnimationFrame(rec.rafId);
      rec.rafId = 0;
    }
    if (rec.branchCleanup) {
      const fn = rec.branchCleanup;
      rec.branchCleanup = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
    if (rec.stream) {
      if (rec.ownsStreamTracks) {
        for (const t of rec.stream.getTracks()) {
          try {
            t.stop();
          } catch {
            // ignore
          }
        }
      }
      rec.stream = null;
    }
    rec.ownsStreamTracks = false;
    rec.analyser = null;
    rec.recorder = null;
    rec.active = false;
    rec.maxPeak = 0;
    els.audioRecordBar.classList.add('hidden');
    els.composerBar.classList.remove('hidden');
    syncVoiceSidetone();
  }

  async function startAudioRecording(): Promise<void> {
    // Unlock/create single shared AudioContext synchronously inside the tap/click gesture
    audio.ensureContext();
    stopMicTestSafe();

    const rec = state.recording;
    if (rec.active || isStartingRecording || isDestroyed() || !state.joined) return;
    if (typeof MediaRecorder === 'undefined') {
      toast('Gravação de áudio não suportada neste ambiente.', 'err');
      return;
    }

    // Lock the destination channel/DM at recording start so async FileReader/stop never leaks a DM into #geral
    const recDmPeerId = state.activeDmPeerId || null;
    const recChannelId = state.activeTextChannel;
    const recCommunityId = state.activeCommunityId;
    const epoch = recordingEpoch;
    const isCurrent = () =>
      epoch === recordingEpoch && !isDestroyed() && state.joined && state.activeCommunityId === recCommunityId;

    isStartingRecording = true;
    let stream: MediaStream | null = null;
    let analyser: AnalyserNode | null = null;
    let branchCleanup: (() => void) | null = null;
    let ownsStreamTracks = false;

    const releaseAcquired = (): void => {
      if (branchCleanup) {
        const fn = branchCleanup;
        branchCleanup = null;
        try {
          fn();
        } catch {
          // ignore
        }
      }
      if (stream && ownsStreamTracks) {
        for (const t of stream.getTracks()) {
          try {
            t.stop();
          } catch {
            // ignore
          }
        }
      }
      stream = null;
      analyser = null;
      ownsStreamTracks = false;
    };

    try {
      await audio.resumeIfNeeded();
      if (!isCurrent()) return;

      // Primary path during active call: tap directly from existing VoiceProcessor AudioGraph
      // (NEVER calls track.clone() and NEVER opens a 2nd AAudio/OpenSL ES/WASAPI capture!).
      const hasLiveUnmutedMic = Boolean(
        state.rawMicStream
          ?.getAudioTracks()
          .some((t) => t.readyState === 'live' && t.enabled && !t.muted)
      );
      if (state.voiceProcessor && hasLiveUnmutedMic && audio.ctx?.state === 'running') {
        const branch = state.voiceProcessor.createRecordingBranch();
        if (branch && branch.stream.getAudioTracks().length > 0) {
          stream = branch.stream;
          analyser = branch.analyser;
          branchCleanup = branch.cleanup;
          ownsStreamTracks = false;
        } else {
          branch?.cleanup();
        }
      }

      if (!stream) {
        if (!navigator.mediaDevices?.getUserMedia) {
          toast('Gravação de áudio não suportada neste ambiente.', 'err');
          return;
        }
        try {
          const devId = state.audioSettings.deviceId;
          try {
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                deviceId: devId ? { exact: devId } : undefined,
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
              video: false,
            });
          } catch (err) {
            if (!isCurrent()) return;
            if (err instanceof Error && err.name === 'NotAllowedError') throw err;
            stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
          }
          ownsStreamTracks = true;
        } catch {
          if (!isCurrent()) return;
          toast('Não foi possível acessar o microfone para gravar áudio.', 'err');
          return;
        }
        if (!isCurrent()) {
          releaseAcquired();
          return;
        }

        // Register fallback recording track IDs as local so they can NEVER be routed into remote playback
        const unregisterRecTracks = audio.registerLocalTrackIds(stream);
        branchCleanup = unregisterRecTracks;

        // Reuse the single shared AudioEngine.ctx for the live visualizer (NEVER instantiate a 2nd AudioContext!)
        const tap = audio.createAnalyserTap(stream);
        if (tap) {
          analyser = tap.analyser;
          branchCleanup = () => {
            tap.cleanup();
            unregisterRecTracks();
          };
        }
      }

      if (!isCurrent()) {
        releaseAcquired();
        return;
      }
    } catch {
      releaseAcquired();
      if (isCurrent()) toast('Falha ao iniciar gravador de áudio.', 'err');
      return;
    } finally {
      if (epoch === recordingEpoch) isStartingRecording = false;
    }

    if (!stream) return;

    const mimeType = pickRecorderMimeType();
    const audioBitsPerSecond =
      mimeType.includes('mp4') || mimeType.includes('aac') ? 64000 : 48000;
    let recorder: MediaRecorder;
    try {
      const opts: MediaRecorderOptions = { audioBitsPerSecond };
      if (mimeType) opts.mimeType = mimeType;
      recorder = new MediaRecorder(stream, opts);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch {
        releaseAcquired();
        toast('Falha ao iniciar gravador de áudio.', 'err');
        return;
      }
    }

    rec.active = true;
    syncVoiceSidetone();
    // Losing the microphone or destroying a call's recording branch also triggers
    // onstop. Only the send button or the recording time limit authorize a send.
    rec.cancelled = true;
    rec.stream = stream;
    rec.ownsStreamTracks = ownsStreamTracks;
    rec.branchCleanup = branchCleanup;
    rec.recorder = recorder;
    rec.chunks = [];
    rec.peaks = [];
    rec.maxPeak = 0;
    rec.startedAt = performance.now();
    rec.analyser = analyser;

    if (analyser) {
      try {
        const buf = new Uint8Array(analyser.fftSize);
        const bars = Array.from(els.audioRecWave.children) as HTMLElement[];
        let lastSampleTs = 0;

        const tickWave = (now: number): void => {
          if (rec.recorder !== recorder || !rec.active || !rec.analyser) return;
          rec.analyser.getByteTimeDomainData(buf);
          let maxAmp = 0;
          for (let i = 0; i < buf.length; i += 1) {
            const v = Math.abs((buf[i] ?? 128) - 128) / 128;
            if (v > maxAmp) maxAmp = v;
          }
          if (maxAmp > rec.maxPeak) rec.maxPeak = maxAmp;
          const levelPct = Math.min(100, Math.round(Math.pow(maxAmp, 0.72) * 145));
          if (now - lastSampleTs >= 85) {
            lastSampleTs = now;
            rec.peaks.push(Math.max(10, levelPct));
            for (let b = 0; b < bars.length; b += 1) {
              const histIdx = rec.peaks.length - 1 - (bars.length - 1 - b);
              const val = histIdx >= 0 ? (rec.peaks[histIdx] ?? 0) : 0;
              const h = histIdx >= 0 ? Math.max(4, Math.round((val / 100) * 18)) : 4;
              const barEl = bars[b];
              if (barEl) barEl.style.height = `${h}px`;
            }
          }
          rec.rafId = requestAnimationFrame(tickWave);
        };
        rec.rafId = requestAnimationFrame(tickWave);
      } catch {
        // non-fatal visualizer error
      }
    }

    recorder.ondataavailable = (ev) => {
      if (rec.recorder !== recorder) return;
      if (ev.data && ev.data.size > 0) rec.chunks.push(ev.data);
    };

    recorder.onstop = async () => {
      if (rec.recorder !== recorder) return;
      const wasCancelled = rec.cancelled;
      const elapsedSec = Math.max(0.4, (performance.now() - rec.startedAt) / 1000);
      const chunks = rec.chunks.slice();
      const rawPeaks = rec.peaks.slice();
      const observedMaxPeak = rec.maxPeak;
      let actualMime = (recorder.mimeType || '').trim();
      if (/^video\/mp4\b/i.test(actualMime)) {
        actualMime = actualMime.replace(/^video\/mp4/i, 'audio/mp4');
      }
      if (!actualMime) {
        actualMime = mimeType || (isIosDevice() ? 'audio/mp4' : 'audio/webm');
      }
      cleanupRecordingResources();

      if (wasCancelled || !isCurrent() || chunks.length === 0) return;

      const blob = new Blob(chunks, { type: actualMime });
      if (blob.size < 256) {
        toast('Áudio muito curto para enviar.', 'warn');
        return;
      }

      if (elapsedSec >= 1.5 && observedMaxPeak === 0) {
        toast(
          'Microfone sem sinal detectado — verifique se o microfone não está bloqueado.',
          'warn',
          4200
        );
      }

      let dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.onabort = () => resolve('');
        reader.readAsDataURL(blob);
      });
      if (!isCurrent()) return;
      if (/^data:video\/mp4\b/i.test(dataUrl)) {
        dataUrl = dataUrl.replace(/^data:video\/mp4/i, 'data:audio/mp4');
      }

      if (!dataUrl || dataUrl.length > 880_000) {
        toast('Áudio grande demais (limite ~2 minutos).', 'err');
        return;
      }

      await sendChatMessage({
        audioPayload: {
          dataUrl,
          duration: Number(elapsedSec.toFixed(1)),
          peaks: normalizeWaveformPeaks(rawPeaks, 24),
        },
        targetDmPeerId: recDmPeerId,
        targetChannelId: recChannelId,
        targetCommunityId: recCommunityId,
      });
    };

    recorder.onerror = () => {
      if (!rec.active || rec.recorder !== recorder) return;
      rec.cancelled = true;
      cleanupRecordingResources();
      toast('Falha durante a gravação de áudio.', 'err');
    };

    els.composerBar.classList.add('hidden');
    els.audioRecordBar.classList.remove('hidden');
    els.audioRecTimer.textContent = '0:00';

    rec.timer = setInterval(() => {
      if (rec.recorder !== recorder) return;
      const sec = Math.floor((performance.now() - rec.startedAt) / 1000);
      els.audioRecTimer.textContent = formatAudioDuration(sec);
      if (sec >= 120) finishAndSendAudioRecording();
    }, 250);

    // Start WITHOUT timeslice so Android/iOS produce clean, seekable WebM/MP4 headers
    try {
      recorder.start();
    } catch {
      rec.cancelled = true;
      cleanupRecordingResources();
      toast('Falha ao iniciar gravação de áudio.', 'err');
      return;
    }
  }

  function cancelAudioRecording(): void {
    recordingEpoch += 1;
    isStartingRecording = false;
    const rec = state.recording;
    if (!rec.active) return;
    rec.cancelled = true;
    const recorder = rec.recorder;
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
    } catch {
      // Always release the mic, even if stop throws or the stop event never arrives.
    } finally {
      if (rec.recorder === recorder) cleanupRecordingResources();
    }
  }

  function finishAndSendAudioRecording(): void {
    const rec = state.recording;
    if (!rec.active || !rec.recorder || rec.recorder.state === 'inactive') return;
    rec.cancelled = false;
    try {
      rec.recorder.stop();
    } catch {
      cleanupRecordingResources();
    }
  }

  function updateAudioCardUI(
    msgId: string,
    { playing = false, currentTime = 0, duration = 0, speed = 1 } = {}
  ): void {
    let refs = activeCardUiCache;
    if (!refs || refs.msgId !== msgId || !refs.card.isConnected) {
      const card = els.chatMessages.querySelector<HTMLElement>(`[data-audio-card="${CSS.escape(msgId)}"]`);
      if (!card) {
        if (activeCardUiCache?.msgId === msgId) activeCardUiCache = null;
        return;
      }
      refs = {
        msgId,
        card,
        playBtn: card.querySelector<HTMLElement>('[data-audio-toggle]'),
        timeEl: card.querySelector<HTMLElement>('[data-audio-time]'),
        speedBtn: card.querySelector<HTMLElement>('[data-audio-speed]'),
        bars: card.querySelectorAll('.msg-audio-bar'),
        lastPlaying: null,
        lastTimeText: '',
        lastSpeedText: '',
        lastLitCount: -1,
      };
      activeCardUiCache = refs;
    }

    const { card, playBtn, timeEl, speedBtn, bars } = refs;
    if (playBtn && refs.lastPlaying !== playing) {
      refs.lastPlaying = playing;
      playBtn.classList.toggle('is-playing', playing);
      playBtn.setAttribute('aria-label', playing ? 'Pausar áudio' : 'Reproduzir áudio');
      playBtn.innerHTML = playing ? AUDIO_PAUSE_SVG : AUDIO_PLAY_SVG;
    }
    if (timeEl) {
      const dur = duration || Number(card.dataset.duration) || 0;
      const nextTimeText =
        playing || currentTime > 0
          ? `${formatAudioDuration(currentTime)} / ${formatAudioDuration(dur)}`
          : formatAudioDuration(dur);
      if (refs.lastTimeText !== nextTimeText) {
        refs.lastTimeText = nextTimeText;
        timeEl.textContent = nextTimeText;
      }
    }
    if (speedBtn) {
      const nextSpeedText = `${speed}x`;
      if (refs.lastSpeedText !== nextSpeedText) {
        refs.lastSpeedText = nextSpeedText;
        speedBtn.textContent = nextSpeedText;
      }
    }

    const ratio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
    const litCount = Math.round(ratio * bars.length);
    if (refs.lastLitCount !== litCount) {
      const prevLit = refs.lastLitCount;
      refs.lastLitCount = litCount;
      if (prevLit < 0) {
        for (let i = 0; i < bars.length; i += 1) {
          bars[i]!.classList.toggle('is-played', i < litCount);
        }
      } else if (litCount > prevLit) {
        for (let i = prevLit; i < litCount && i < bars.length; i += 1) {
          bars[i]!.classList.add('is-played');
        }
      } else {
        for (let i = litCount; i < prevLit && i < bars.length; i += 1) {
          bars[i]!.classList.remove('is-played');
        }
      }
    }
  }

  function computeChatAudioGain(): number {
    if (state.profile.deafened) return 0;
    const raw = state.audioSettings.outputVolume;
    if (!Number.isFinite(raw)) return 1;
    return Math.max(0, Math.min(2, raw));
  }

  function syncActiveAudioPlayerGain(): void {
    const ap = state.activeAudioPlayer;
    if (!ap.msgId) return;
    if (ap.mode === 'webaudio' && ap.handle) {
      ap.handle.setGain(computeChatAudioGain());
    } else if (ap.mode === 'html' && ap.audio) {
      ap.audio.muted = state.profile.deafened;
      ap.audio.volume = Math.max(0, Math.min(1, computeChatAudioGain()));
    }
  }

  function clearAudioPlayerTickTimer(): void {
    const ap = state.activeAudioPlayer;
    if (ap.tickTimer) {
      clearInterval(ap.tickTimer);
      ap.tickTimer = null;
    }
  }

  function stopActiveAudioPlayback(): void {
    const ap = state.activeAudioPlayer;
    ap.playToken += 1;
    clearAudioPlayerTickTimer();
    const oldId = ap.msgId;
    const oldMsg = oldId ? state.messages.get(oldId) : null;
    const oldDur =
      (ap.duration > 0 ? ap.duration : 0) ||
      (ap.audio && Number.isFinite(ap.audio.duration) && ap.audio.duration > 0
        ? ap.audio.duration
        : 0) ||
      oldMsg?.audio?.duration ||
      0;

    if (ap.handle) {
      try {
        ap.handle.stop();
      } catch {
        // ignore
      }
      ap.handle = null;
    }
    if (ap.audio) {
      try {
        ap.audio.pause();
        ap.audio.src = '';
        ap.audio.remove();
      } catch {
        // ignore
      }
      ap.audio = null;
    }
    if (ap.blobUrl) {
      try {
        URL.revokeObjectURL(ap.blobUrl);
      } catch {
        // ignore
      }
      ap.blobUrl = null;
    }

    ap.msgId = null;
    ap.mode = null;
    ap.buffer = null;
    ap.paused = false;
    ap.pausedOffset = 0;
    ap.duration = 0;

    if (oldId) {
      updateAudioCardUI(oldId, {
        playing: false,
        currentTime: 0,
        duration: oldDur,
        speed: ap.speed,
      });
    }
    scheduleAudioCacheIdleEvict();
  }

  function startWebAudioVoicePlayback(
    msgId: string,
    buffer: AudioBuffer,
    offsetSec: number,
    fallbackDuration: number
  ): boolean {
    const ap = state.activeAudioPlayer;
    clearAudioPlayerTickTimer();
    if (ap.handle) {
      try {
        ap.handle.stop();
      } catch {
        // ignore
      }
      ap.handle = null;
    }

    const realDur =
      typeof buffer.duration === 'number' && Number.isFinite(buffer.duration) && buffer.duration > 0
        ? buffer.duration
        : fallbackDuration;
    const startOffset = realDur > 0 ? Math.max(0, Math.min(realDur, offsetSec)) : 0;

    cancelAudioCacheIdleEvict();
    const handle = audio.playAudioBuffer(buffer, {
      offsetSec: startOffset,
      playbackRate: ap.speed || 1,
      gain: computeChatAudioGain(),
      onEnded: () => {
        if (ap.msgId !== msgId || ap.handle !== handle) return;
        clearAudioPlayerTickTimer();
        ap.handle = null;
        ap.mode = null;
        ap.buffer = null;
        ap.msgId = null;
        ap.paused = false;
        ap.pausedOffset = 0;
        ap.duration = 0;
        updateAudioCardUI(msgId, {
          playing: false,
          currentTime: 0,
          duration: realDur,
          speed: ap.speed,
        });
        scheduleAudioCacheIdleEvict();
      },
    });
    if (!handle) return false;

    ap.mode = 'webaudio';
    ap.handle = handle;
    ap.buffer = buffer;
    ap.duration = realDur;
    ap.paused = false;
    ap.pausedOffset = startOffset;

    updateAudioCardUI(msgId, {
      playing: true,
      currentTime: startOffset,
      duration: realDur,
      speed: ap.speed,
    });

    ap.tickTimer = setInterval(() => {
      if (isDestroyed() || ap.msgId !== msgId || ap.handle !== handle || !handle.isPlaying()) {
        clearAudioPlayerTickTimer();
        return;
      }
      updateAudioCardUI(msgId, {
        playing: true,
        currentTime: handle.getCurrentTime(),
        duration: handle.getDuration() || realDur,
        speed: ap.speed,
      });
    }, 100);

    return true;
  }

  function startHtmlAudioFallback(
    msgId: string,
    dataUrl: string,
    decoded: { bytes: Uint8Array<ArrayBuffer>; mime: string } | null,
    offsetSec: number,
    fallbackDuration: number,
    token: number
  ): void {
    const ap = state.activeAudioPlayer;
    if (isDestroyed() || ap.playToken !== token || ap.msgId !== msgId) return;

    const el = document.createElement('audio');
    el.setAttribute('playsinline', '');
    (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
    el.preload = 'auto';
    el.playbackRate = ap.speed || 1;
    el.muted = state.profile.deafened;
    el.volume = Math.max(0, Math.min(1, computeChatAudioGain()));

    let blobUrl: string | null = null;
    if (decoded) {
      try {
        const blob = new Blob([decoded.bytes], { type: decoded.mime });
        blobUrl = URL.createObjectURL(blob);
        el.src = blobUrl;
      } catch {
        blobUrl = null;
        el.src = dataUrl;
      }
    } else {
      el.src = dataUrl;
    }

    els.remoteAudioContainer.appendChild(el);
    if (state.audioSettings.outputDeviceId) {
      void applySinkIdToElement(el, state.audioSettings.outputDeviceId);
    }
    ap.mode = 'html';
    ap.audio = el;
    ap.blobUrl = blobUrl;
    ap.duration = fallbackDuration;
    ap.paused = true;
    ap.pausedOffset = offsetSec;

    const getDur = (): number =>
      Number.isFinite(el.duration) && el.duration > 0 ? el.duration : fallbackDuration;

    el.addEventListener('timeupdate', () => {
      if (ap.msgId !== msgId || ap.audio !== el) return;
      ap.duration = getDur();
      ap.pausedOffset = el.currentTime || 0;
      updateAudioCardUI(msgId, {
        playing: !el.paused,
        currentTime: el.currentTime,
        duration: ap.duration,
        speed: ap.speed,
      });
    });

    el.addEventListener('ended', () => {
      if (ap.msgId !== msgId || ap.audio !== el) return;
      const finalDur = getDur();
      stopActiveAudioPlayback();
      updateAudioCardUI(msgId, {
        playing: false,
        currentTime: 0,
        duration: finalDur,
        speed: ap.speed,
      });
    });

    el.addEventListener('error', () => {
      if (ap.msgId !== msgId || ap.audio !== el) return;
      stopActiveAudioPlayback();
      toast('Não foi possível reproduzir este áudio.', 'warn');
    });

    if (offsetSec > 0) {
      try {
        el.currentTime = offsetSec;
      } catch {
        // will retry once play() resolves
      }
    }

    void el
      .play()
      .then(() => {
        if (isDestroyed() || ap.playToken !== token || ap.msgId !== msgId || ap.audio !== el) {
          try {
            el.pause();
            el.remove();
          } catch {
            // ignore
          }
          return;
        }
        if (offsetSec > 0 && Math.abs((el.currentTime || 0) - offsetSec) > 0.25) {
          try {
            el.currentTime = offsetSec;
          } catch {
            // ignore
          }
        }
        ap.paused = false;
        ap.duration = getDur();
        updateAudioCardUI(msgId, {
          playing: true,
          currentTime: el.currentTime || offsetSec,
          duration: ap.duration,
          speed: ap.speed,
        });
      })
      .catch(() => {
        if (ap.playToken === token && ap.msgId === msgId && ap.audio === el) {
          stopActiveAudioPlayback();
          toast('Não foi possível reproduzir este áudio.', 'warn');
        }
      });
  }

  function toggleChatAudioPlay(msgId: string, initialSeekRatio?: number): void {
    // Ensure single shared AudioContext is unlocked immediately within the click/tap gesture
    audio.ensureContext();

    const msg = state.messages.get(msgId);
    if (!msg || !isValidChatAudio(msg.audio)) return;
    const ap = state.activeAudioPlayer;

    if (ap.msgId === msgId && initialSeekRatio === undefined) {
      if (ap.mode === 'webaudio') {
        if (!ap.paused && ap.handle && ap.handle.isPlaying()) {
          const pausedAt = ap.handle.pause();
          ap.handle = null;
          ap.paused = true;
          ap.pausedOffset = pausedAt;
          clearAudioPlayerTickTimer();
          updateAudioCardUI(msgId, {
            playing: false,
            currentTime: pausedAt,
            duration: ap.duration || msg.audio.duration,
            speed: ap.speed,
          });
          return;
        }
        if (ap.paused && ap.buffer) {
          const resumeBuf = ap.buffer;
          const resumeAt = ap.pausedOffset;
          const resumeToken = ++ap.playToken;
          void audio.resumeIfNeeded().then(() => {
            if (isDestroyed() || ap.playToken !== resumeToken || ap.msgId !== msgId) return;
            startWebAudioVoicePlayback(msgId, resumeBuf, resumeAt, msg.audio?.duration ?? 0);
          });
          return;
        }
      } else if (ap.mode === 'html' && ap.audio) {
        const el = ap.audio;
        const dur =
          Number.isFinite(el.duration) && el.duration > 0 ? el.duration : msg.audio.duration;
        if (el.paused) {
          const resumeToken = ++ap.playToken;
          void el
            .play()
            .then(() => {
              if (isDestroyed() || ap.playToken !== resumeToken || ap.msgId !== msgId || ap.audio !== el) {
                return;
              }
              ap.paused = false;
              updateAudioCardUI(msgId, {
                playing: true,
                currentTime: el.currentTime,
                duration: dur,
                speed: ap.speed,
              });
            })
            .catch(() => {
              if (ap.msgId === msgId && ap.audio === el) {
                ap.paused = true;
                updateAudioCardUI(msgId, {
                  playing: false,
                  currentTime: el.currentTime,
                  duration: dur,
                  speed: ap.speed,
                });
                toast('Não foi possível reproduzir este áudio.', 'warn');
              }
            });
        } else {
          el.pause();
          ap.paused = true;
          ap.pausedOffset = el.currentTime || 0;
          updateAudioCardUI(msgId, {
            playing: false,
            currentTime: el.currentTime,
            duration: dur,
            speed: ap.speed,
          });
        }
        return;
      }
    }

    stopActiveAudioPlayback();
    const token = ++ap.playToken;
    const audioPayload = msg.audio;
    const fallbackDur = Number(audioPayload.duration) || 0;
    ap.msgId = msgId;
    ap.paused = false;
    ap.pausedOffset = 0;
    ap.duration = fallbackDur;

    const cachedBuffer = getCachedAudioBuffer(msgId);
    void (async () => {
      await audio.resumeIfNeeded();
      if (isDestroyed() || ap.playToken !== token || ap.msgId !== msgId) return;

      let buffer = cachedBuffer;
      let decoded: { bytes: Uint8Array<ArrayBuffer>; mime: string } | null = null;
      if (!buffer) {
        decoded = decodeDataUrlToBytes(audioPayload.dataUrl);
        if (decoded) {
          buffer = await audio.decodeAudioBuffer(decoded.bytes.buffer);
          if (isDestroyed() || ap.playToken !== token || ap.msgId !== msgId) return;
          if (buffer) {
            putCachedAudioBuffer(msgId, buffer);
          }
        }
      }

      if (buffer) {
        const realDur =
          Number.isFinite(buffer.duration) && buffer.duration > 0 ? buffer.duration : fallbackDur;
        const startOffset =
          initialSeekRatio !== undefined
            ? Math.max(0, Math.min(realDur, initialSeekRatio * realDur))
            : 0;
        if (startWebAudioVoicePlayback(msgId, buffer, startOffset, fallbackDur)) {
          return;
        }
      }

      if (isDestroyed() || ap.playToken !== token || ap.msgId !== msgId) return;
      const fallbackOffset =
        initialSeekRatio !== undefined
          ? Math.max(0, Math.min(fallbackDur, initialSeekRatio * fallbackDur))
          : 0;
      startHtmlAudioFallback(
        msgId,
        audioPayload.dataUrl,
        decoded ?? decodeDataUrlToBytes(audioPayload.dataUrl),
        fallbackOffset,
        fallbackDur,
        token
      );
    })();
  }

  function seekChatAudio(msgId: string, ratio: number): void {
    const clamped = Math.max(0, Math.min(1, ratio));
    const ap = state.activeAudioPlayer;
    if (ap.msgId !== msgId || (!ap.buffer && !ap.audio)) {
      toggleChatAudioPlay(msgId, clamped);
      return;
    }

    const msg = state.messages.get(msgId);
    if (ap.mode === 'webaudio' && ap.buffer) {
      const dur =
        (ap.duration > 0 ? ap.duration : 0) ||
        (Number.isFinite(ap.buffer.duration) && ap.buffer.duration > 0 ? ap.buffer.duration : 0) ||
        msg?.audio?.duration ||
        0;
      if (dur <= 0) return;
      const nextOffset = clamped * dur;
      if (!ap.paused && ap.handle && ap.handle.isPlaying()) {
        startWebAudioVoicePlayback(msgId, ap.buffer, nextOffset, dur);
      } else {
        ap.pausedOffset = nextOffset;
        updateAudioCardUI(msgId, {
          playing: false,
          currentTime: nextOffset,
          duration: dur,
          speed: ap.speed,
        });
      }
      return;
    }

    if (ap.mode === 'html' && ap.audio) {
      const dur =
        Number.isFinite(ap.audio.duration) && ap.audio.duration > 0
          ? ap.audio.duration
          : msg?.audio?.duration ?? 0;
      if (dur > 0) {
        ap.audio.currentTime = clamped * dur;
        ap.pausedOffset = ap.audio.currentTime;
        updateAudioCardUI(msgId, {
          playing: !ap.audio.paused,
          currentTime: ap.audio.currentTime,
          duration: dur,
          speed: ap.speed,
        });
      }
    }
  }

  function cycleChatAudioSpeed(msgId: string): void {
    const speeds = [1, 1.5, 2] as const;
    const ap = state.activeAudioPlayer;
    const idx = speeds.indexOf(ap.speed as 1 | 1.5 | 2);
    const next = speeds[(idx + 1) % speeds.length] ?? 1;
    ap.speed = next;
    if (ap.mode === 'webaudio' && ap.handle) {
      ap.handle.setPlaybackRate(next);
    } else if (ap.mode === 'html' && ap.audio) {
      ap.audio.playbackRate = next;
    }
    const msg = state.messages.get(msgId);
    const isThis = ap.msgId === msgId;
    const isPlaying =
      isThis &&
      ((ap.mode === 'webaudio' && Boolean(ap.handle?.isPlaying() && !ap.paused)) ||
        (ap.mode === 'html' && Boolean(ap.audio && !ap.audio.paused)));
    const curTime = !isThis
      ? 0
      : ap.mode === 'webaudio'
        ? ap.handle?.isPlaying()
          ? ap.handle.getCurrentTime()
          : ap.pausedOffset
        : ap.audio?.currentTime ?? ap.pausedOffset;
    const dur = (isThis && ap.duration > 0 ? ap.duration : 0) || msg?.audio?.duration || 0;
    updateAudioCardUI(msgId, {
      playing: isPlaying,
      currentTime: curTime,
      duration: dur,
      speed: next,
    });
  }

  function getAudioCardPlaybackSnapshot(msgId: string): AudioCardPlaybackSnapshot {
    const ap = state.activeAudioPlayer;
    const isThis = ap.msgId === msgId && (Boolean(ap.handle) || Boolean(ap.buffer) || Boolean(ap.audio));
    const isPlaying = Boolean(
      isThis &&
        ((ap.mode === 'webaudio' && ap.handle?.isPlaying() && !ap.paused) ||
          (ap.mode === 'html' && ap.audio && !ap.audio.paused))
    );
    const currentTime = !isThis
      ? 0
      : ap.mode === 'webaudio'
        ? ap.handle?.isPlaying()
          ? ap.handle.getCurrentTime()
          : ap.pausedOffset
        : ap.audio?.currentTime || ap.pausedOffset || 0;
    return {
      isThis,
      isPlaying,
      duration: isThis ? ap.duration : 0,
      currentTime,
      speed: ap.speed,
    };
  }

  return {
    deleteCachedAudioBuffer,
    clearDecodedAudioBufferCache,
    startAudioRecording,
    cancelAudioRecording,
    finishAndSendAudioRecording,
    updateAudioCardUI,
    syncActiveAudioPlayerGain,
    stopActiveAudioPlayback,
    toggleChatAudioPlay,
    seekChatAudio,
    cycleChatAudioSpeed,
    getAudioCardPlaybackSnapshot,
  };
}

export type ChatAudioController = ReturnType<typeof createChatAudioController>;
