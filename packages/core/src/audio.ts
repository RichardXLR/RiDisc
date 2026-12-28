// Pure Web Audio API engine (TypeScript strict):
// 1. Synthesized Apple/iOS-inspired crystalline glass UI chimes (0 KB external audio assets)
// 2. Broadcast-grade local voice DSP chain + lazy on-demand GTCRN Neural WASM SIMD AudioWorklet
// 3. Remote peer voice output bus with master brickwall limiter (prevents clipping up to 4.5x gain)
// 4. Real-time Voice Activity Detection (speaking rings, live mic meter, smooth liquid level)
//    optionally accelerated by our ultralight Rust->WASM DSP kernel (`ridisc_dsp.wasm`)

import { loadWasmDsp, type WasmDspHandle } from './wasm-dsp.js';

type AudioSink = { setSinkId?: (id: string) => Promise<void> };
const pendingSinkChanges = new WeakMap<AudioSink, Promise<boolean>>();

// Serialize changes per device target. A failed, superseded request must never
// send audio to the default speakers after the user has chosen headphones.
export function routeAudioSink(
  target: AudioSink, sinkId: string, isCurrent: () => boolean = () => true
): Promise<boolean> {
  const previous = pendingSinkChanges.get(target);
  const change: Promise<boolean> = Promise.resolve(previous).then(async () => {
    if (pendingSinkChanges.get(target) !== change || !isCurrent() || typeof target.setSinkId !== 'function') return false;
    try {
      await target.setSinkId(sinkId);
      return true;
    } catch {
      if (sinkId && isCurrent() && pendingSinkChanges.get(target) === change) {
        try { await target.setSinkId(''); } catch { /* no output device available */ }
      }
      return false;
    }
  });
  pendingSinkChanges.set(target, change);
  return change.finally(() => {
    if (pendingSinkChanges.get(target) === change) pendingSinkChanges.delete(target);
  });
}

export type NsMode = 'adaptive' | 'fidelity' | 'balanced';
export type AbMode = 'processed' | 'original';
export type NsStatusKind = 'disabled' | 'loading' | 'ready' | 'active' | 'fallback' | 'error';

export type AudioChimeType =
  | 'join'
  | 'leave'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'stream-start'
  | 'stream-stop'
  | 'message'
  | 'notify';

export interface NsStatusInfo {
  status: NsStatusKind;
  enabled: boolean;
  intensity: number;
  mode: NsMode;
  voiceIsolation: boolean;
  abMode: AbMode;
  simd: boolean;
  inferMs: number;
  nrDb: number;
  speechRatio: number;
  framesProcessed: number;
  error: string | null;
  message?: string;
}

export interface VoiceProcessorOptions {
  inputGain?: number;
  voiceBoost?: boolean;
  channelCount?: number;
  nsEnabled?: boolean;
  nsIntensity?: number;
  nsMode?: NsMode;
  voiceIsolation?: boolean;
  callSidetone?: boolean;
  onNsStatus?: ((info: NsStatusInfo) => void) | null;
  onOutputStreamChange?: ((stream: MediaStream, directBypass: boolean) => void) | null;
}

export interface NsConfigPatch {
  enabled?: boolean;
  intensity?: number;
  mode?: NsMode;
  voiceIsolation?: boolean;
  abMode?: AbMode;
}

export interface VoiceRecordingBranch {
  stream: MediaStream;
  analyser: AnalyserNode;
  cleanup: () => void;
}

export interface ScreenAudioAntiEchoOptions {
  attackSec?: number;
  releaseSec?: number;
  holdMs?: number;
  duckGain?: number;
  threshold?: number;
}

export interface ScreenAudioAntiEchoProcessor {
  readonly stream: MediaStream;
  readonly track: MediaStreamTrack;
  isDucked(): boolean;
  getCurrentGain(): number;
  destroy(): void;
}

export interface AudioBufferPlaybackOptions {
  offsetSec?: number;
  durationSec?: number;
  playbackRate?: number;
  gain?: number;
  onEnded?: () => void;
}

export interface AudioBufferPlaybackHandle {
  pause(): number;
  stop(): void;
  setPlaybackRate(rate: number): void;
  setGain(gain: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  isPlaying(): boolean;
}

export interface VoiceProcessorHandle {
  readonly stream: MediaStream;
  readonly processedStream: MediaStream;
  getActiveStream(): MediaStream;
  isDirectBypassActive(): boolean;
  setInputGain(val: number): void;
  setVoiceBoost(enabled: boolean): void;
  setNsConfig(patch?: NsConfigPatch): void;
  setMicTest(enabled: boolean): void;
  isMicTestEnabled(): boolean;
  setCallSidetone(enabled: boolean): void;
  isCallSidetoneEnabled(): boolean;
  getNsState(): NsStatusInfo;
  createRecordingBranch(): VoiceRecordingBranch | null;
  destroy(): void;
}

// Precomputed C2-continuous zero-lookahead tanh soft-clipper curve for WaveShaperNode.
// Eliminates Chromium's hardcoded 6.0 ms DynamicsCompressorNode lookahead buffer (0.0 ms latency!).
// Linear unity for |x| <= 0.75 (0% THD on normal speech), smoothly tanh-limited below 0.95 (-0.45 dBFS).
let cachedSoftClipCurve: Float32Array<ArrayBuffer> | null = null;
function getZeroLookaheadClipCurve(): Float32Array<ArrayBuffer> {
  if (cachedSoftClipCurve) return cachedSoftClipCurve;
  const n = 2049;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  const knee = 0.75;
  const ceiling = 0.95;
  const headroom = ceiling - knee;
  for (let i = 0; i < n; i += 1) {
    const x = (i * 2) / (n - 1) - 1;
    const ax = Math.abs(x);
    if (ax <= knee) {
      curve[i] = x;
    } else {
      const excess = ax - knee;
      const mag = knee + headroom * Math.tanh(excess / headroom);
      curve[i] = x < 0 ? -mag : mag;
    }
  }
  cachedSoftClipCurve = curve;
  return curve;
}

function createZeroLookaheadLimiter(ctx: AudioContext): AudioNode {
  if (typeof ctx.createWaveShaper === 'function') {
    const shaper = ctx.createWaveShaper();
    shaper.curve = getZeroLookaheadClipCurve();
    shaper.oversample = 'none'; // Strictly 0.0 ms delay (oversampling adds FIR filter latency)
    return shaper;
  }
  // Fallback for test mocks or legacy runtimes without WaveShaperNode
  const fallback = ctx.createDynamicsCompressor();
  fallback.threshold.value = -1.5;
  fallback.knee.value = 0;
  fallback.ratio.value = 20;
  fallback.attack.value = 0.001;
  fallback.release.value = 0.06;
  return fallback;
}

const GTCRN_SAB_BYTES = 8272;

function tryAllocGtcrnSab(): SharedArrayBuffer | null {
  try {
    const g = globalThis as unknown as {
      crossOriginIsolated?: boolean;
      SharedArrayBuffer?: typeof SharedArrayBuffer;
      Atomics?: typeof Atomics & { waitAsync?: unknown };
    };
    if (
      g.crossOriginIsolated === true &&
      typeof g.SharedArrayBuffer === 'function' &&
      typeof g.Atomics === 'object' &&
      typeof g.Atomics.waitAsync === 'function'
    ) {
      return new g.SharedArrayBuffer(GTCRN_SAB_BYTES);
    }
  } catch {
    // Fall back transparently to MessagePort
  }
  return null;
}

function isMobileAudioHost(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  // iPadOS 13+ may report Macintosh UA while having multi-touch
  if (
    typeof navigator.maxTouchPoints === 'number' &&
    navigator.maxTouchPoints > 1 &&
    /Macintosh/i.test(ua)
  ) {
    return true;
  }
  return false;
}

interface MonitorEntry {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  stream: MediaStream;
  sharedSource: boolean;
  data: Uint8Array<ArrayBuffer>;
  speaking: boolean;
  lastActive: number;
  isLocal: boolean;
  level: number;
  smoothedLevel: number;
  lastEmittedLevel: number;
  lastEmittedMeter: number;
}

interface RemoteVoiceNode {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  stream: MediaStream;
}

interface GlassToneParams {
  freq: number;
  endFreq?: number | null;
  start?: number;
  duration?: number;
  vol?: number;
  harmonicRatio?: number;
  harmonicGain?: number;
  filterFreq?: number;
}

export class AudioEngine {
  ctx: AudioContext | null = null;
  soundsEnabled = true;
  monitors = new Map<string, MonitorEntry>();
  remoteNodes = new Map<string, RemoteVoiceNode>();
  remoteMasterLimiter: AudioNode | null = null;
  speakingCallback: ((id: string, isSpeaking: boolean) => void) | null = null;
  meterCallback: ((level: number) => void) | null = null;
  levelCallback: ((id: string, smoothedLevel: number) => void) | null = null;
  /** COMM-07: Notifies UI when AudioContext transitions running <-> suspended/interrupted so >100% boosted voices never go silent. */
  contextStateCallback: ((state: string) => void) | null = null;
  /** UPGRADE-04: Notifies UI when a configured output sink disappeared (NotFoundError) and fell back to system default. */
  sinkFallbackCallback: ((failedSinkId: string) => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollTick = 0;
  private _gtcrnModulePromise: Promise<void> | null = null;
  private localTrackIds = new Set<string>();
  private localTrackRefs = new Map<string, number>();
  private localMicTrackIds = new Set<string>();
  private localMicTrackRefs = new Map<string, number>();
  private wasmDsp: WasmDspHandle | null = null;
  private wasmDspRequested = false;
  private destroyed = false;
  private lastCtxState = '';
  private outputDeviceId = '';
  private activeBufferPlaybacks = new Set<AudioBufferPlaybackHandle>();
  private activeScreenAudioProcessors = new Set<ScreenAudioAntiEchoProcessor>();
  private activeVoiceProcessors = new Set<VoiceProcessorHandle>();
  private activeAnalyserTaps = 0;
  private activeChimes = 0;
  private autoSuspended = false;
  private suspendInFlight = false;
  private suspendSeq = 0;
  private activeSuspendSeq = 0;
  private suspendPromise: Promise<void> | null = null;
  private idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly IDLE_SUSPEND_MS = 10_000;

  private clearIdleSuspendTimer(): void {
    if (this.idleSuspendTimer !== null) {
      clearTimeout(this.idleSuspendTimer);
      this.idleSuspendTimer = null;
    }
  }

  private cancelIdleSuspend(): void {
    this.clearIdleSuspendTimer();
    this.suspendSeq += 1;
    if (this.suspendInFlight && this.ctx && !this.destroyed) {
      this.autoSuspended = false;
      if (typeof this.ctx.resume === 'function') {
        void this.ctx.resume().catch(() => {});
      }
    }
  }

  private beginIdleSuspend(): void {
    const ctx = this.ctx;
    if (this.destroyed || !ctx || this.hasActiveAudioGraph()) return;
    if (this.wasmDsp) {
      this.wasmDsp.dispose();
      this.wasmDsp = null;
      this.wasmDspRequested = false;
    }
    if (this.suspendInFlight) return;
    if (ctx.state === 'running' && typeof ctx.suspend === 'function') {
      const seq = ++this.suspendSeq;
      this.activeSuspendSeq = seq;
      this.autoSuspended = true;
      this.suspendInFlight = true;
      const p = Promise.resolve(ctx.suspend())
        .then(() => {
          if (this.activeSuspendSeq === seq) {
            this.suspendInFlight = false;
            this.suspendPromise = null;
          }
          if (
            !this.destroyed &&
            this.ctx === ctx &&
            (this.hasActiveAudioGraph() || this.suspendSeq !== seq)
          ) {
            this.autoSuspended = false;
            if (typeof ctx.resume === 'function') {
              void ctx.resume().catch(() => {});
            }
          }
        })
        .catch(() => {
          if (this.activeSuspendSeq === seq) {
            this.suspendInFlight = false;
            this.suspendPromise = null;
            this.autoSuspended = false;
          }
        });
      this.suspendPromise = p;
    }
  }

  private hasActiveAudioGraph(): boolean {
    return (
      this.monitors.size > 0 ||
      this.remoteNodes.size > 0 ||
      this.activeVoiceProcessors.size > 0 ||
      this.activeScreenAudioProcessors.size > 0 ||
      this.activeBufferPlaybacks.size > 0 ||
      this.activeChimes > 0 ||
      this.activeAnalyserTaps > 0
    );
  }

  private scheduleIdleSuspend(): void {
    this.clearIdleSuspendTimer();
    if (this.destroyed || !this.ctx || this.hasActiveAudioGraph()) return;
    if (typeof this.ctx.suspend !== 'function') return;
    const timer = setTimeout(() => {
      this.idleSuspendTimer = null;
      this.beginIdleSuspend();
    }, AudioEngine.IDLE_SUSPEND_MS);
    const timerObj = timer as unknown as { unref?: () => void };
    if (typeof timerObj.unref === 'function') {
      timerObj.unref();
    }
    this.idleSuspendTimer = timer;
  }

  /**
   * Immediately suspends the hardware AudioContext when no active voice, monitor,
   * playback, chime or analyser tap is running (releases WASAPI thread & ~15-30 MiB idle RAM;
   * next audio action resumes in <2 ms).
   */
  suspendIfIdle(): void {
    this.clearIdleSuspendTimer();
    this.beginIdleSuspend();
  }

  private addLocalTrackId(id: string): void {
    if (!id) return;
    const next = (this.localTrackRefs.get(id) ?? 0) + 1;
    this.localTrackRefs.set(id, next);
    this.localTrackIds.add(id);
  }

  private removeLocalTrackId(id: string): void {
    if (!id) return;
    const prev = this.localTrackRefs.get(id) ?? 0;
    if (prev <= 1) {
      this.localTrackRefs.delete(id);
      this.localTrackIds.delete(id);
    } else {
      this.localTrackRefs.set(id, prev - 1);
    }
  }

  isLocalStream(stream: MediaStream | null | undefined): boolean {
    if (!stream || typeof stream.getAudioTracks !== 'function') return false;
    for (const track of stream.getAudioTracks()) {
      if (track && track.id && this.localTrackIds.has(track.id)) {
        return true;
      }
    }
    return false;
  }

  private addLocalMicTrackId(id: string): void {
    if (!id) return;
    const next = (this.localMicTrackRefs.get(id) ?? 0) + 1;
    this.localMicTrackRefs.set(id, next);
    this.localMicTrackIds.add(id);
  }

  private removeLocalMicTrackId(id: string): void {
    if (!id) return;
    const prev = this.localMicTrackRefs.get(id) ?? 0;
    if (prev <= 1) {
      this.localMicTrackRefs.delete(id);
      this.localMicTrackIds.delete(id);
    } else {
      this.localMicTrackRefs.set(id, prev - 1);
    }
  }

  isLocalMicTrack(track: MediaStreamTrack | null | undefined): boolean {
    return Boolean(track && track.id && this.localMicTrackIds.has(track.id));
  }

  registerLocalMicTrackIds(stream: MediaStream | null | undefined): () => void {
    if (!stream || typeof stream.getAudioTracks !== 'function') {
      return () => {};
    }
    const ids: string[] = [];
    for (const track of stream.getAudioTracks()) {
      if (track && track.id) {
        this.addLocalTrackId(track.id);
        this.addLocalMicTrackId(track.id);
        ids.push(track.id);
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        this.removeLocalTrackId(id);
        this.removeLocalMicTrackId(id);
      }
    };
  }

  /**
   * Internal zero-self-voice screen-audio guard (Desktop .exe & Web):
   * Ensures NO local microphone track (raw mic, processed call voice, or sidetone/mic-test track)
   * can EVER be mixed or carried inside the screen-share MediaStream.
   * Only non-mic tracks (e.g. external window audio or self-process-excluded system audio) remain.
   */
  stripLocalMicTracksFromScreenStream(
    screenStream: MediaStream,
    extraMicStreams: ReadonlyArray<MediaStream | null | undefined> = []
  ): { stream: MediaStream; strippedCount: number } {
    const blockedIds = new Set<string>(this.localMicTrackIds);
    const protectedLiveTracks = new Set<MediaStreamTrack>();
    for (const ms of extraMicStreams) {
      if (!ms || typeof ms.getAudioTracks !== 'function') continue;
      for (const t of ms.getAudioTracks()) {
        if (t?.id) blockedIds.add(t.id);
        if (t) protectedLiveTracks.add(t);
      }
    }

    const audioTracks =
      typeof screenStream.getAudioTracks === 'function' ? screenStream.getAudioTracks() : [];
    if (audioTracks.length === 0) {
      return { stream: screenStream, strippedCount: 0 };
    }

    const keptAudio: MediaStreamTrack[] = [];
    let strippedCount = 0;
    for (const track of audioTracks) {
      const isBlockedMic = Boolean(track && track.id && blockedIds.has(track.id));
      if (isBlockedMic) {
        strippedCount += 1;
        // Never stop a track that is actively owned by the user's live voice call;
        // simply exclude it from the screen-share MediaStream.
        if (!protectedLiveTracks.has(track)) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        }
      } else if (track) {
        keptAudio.push(track);
      }
    }

    if (strippedCount === 0) {
      return { stream: screenStream, strippedCount: 0 };
    }

    const videoTracks =
      typeof screenStream.getVideoTracks === 'function' ? screenStream.getVideoTracks() : [];
    return {
      stream: new MediaStream([...videoTracks, ...keptAudio]),
      strippedCount,
    };
  }

  registerLocalTrackIds(stream: MediaStream | null | undefined): () => void {
    if (!stream || typeof stream.getAudioTracks !== 'function') {
      return () => {};
    }
    const ids: string[] = [];
    for (const track of stream.getAudioTracks()) {
      if (track && track.id) {
        this.addLocalTrackId(track.id);
        ids.push(track.id);
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        this.removeLocalTrackId(id);
      }
    };
  }

  private readonly handleContextStateChange = (): void => {
    const ctx = this.ctx;
    if (!ctx || this.destroyed) return;
    const prevState = this.lastCtxState;
    const nextState = ctx.state as string;
    this.lastCtxState = nextState;
    if (nextState === 'running') {
      this.autoSuspended = false;
    } else if (nextState === 'interrupted') {
      this.autoSuspended = false;
    }
    if (nextState === 'interrupted' || nextState === 'suspended') {
      try {
        console.debug?.('[RiDisc Audio] AudioContext statechange:', prevState, '->', nextState);
      } catch {
        // ignore
      }
      // Recover if our async idle suspend() completed right after a new audio graph became active
      if (
        nextState === 'suspended' &&
        (this.autoSuspended || this.suspendInFlight) &&
        this.hasActiveAudioGraph()
      ) {
        this.autoSuspended = false;
        ctx.resume().catch(() => {});
      } else if (
        // If returning from OS call interruption while page is visible, attempt one gentle recovery
        prevState === 'interrupted' &&
        nextState === 'suspended' &&
        (typeof document === 'undefined' || !document.hidden)
      ) {
        ctx.resume().catch(() => {});
      }
    }
    if (prevState !== nextState && this.contextStateCallback) {
      try {
        this.contextStateCallback(nextState);
      } catch {
        // isolate listener error
      }
    }
  };

  ensureContext(): AudioContext | null {
    if (this.destroyed) return null;
    this.cancelIdleSuspend();
    if (!this.ctx) {
      const win = (typeof window !== 'undefined' ? window : globalThis) as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const AC = win.AudioContext ?? win.webkitAudioContext;
      if (!AC) return null;
      const mobileHost = isMobileAudioHost();
      if (mobileHost) {
        try {
          this.ctx = new AC({ latencyHint: 'interactive' });
        } catch {
          try { this.ctx = new AC(); } catch { return null; }
        }
      } else {
        try {
          // Minimum physical hardware audio buffer (~2.6-5 ms vs 10-20 ms) on Desktop
          this.ctx = new AC({ latencyHint: 0, sampleRate: 48000 });
        } catch {
          try {
            this.ctx = new AC({ latencyHint: 'interactive', sampleRate: 48000 });
          } catch {
            try { this.ctx = new AC(); } catch { return null; }
          }
        }
      }
      this.lastCtxState = this.ctx.state as string;
      if (typeof this.ctx.addEventListener === 'function') {
        this.ctx.addEventListener('statechange', this.handleContextStateChange);
      }
      if (this.outputDeviceId) {
        void this.applyContextSinkId(this.ctx, this.outputDeviceId);
      }
    }
    const st = this.ctx.state as string;
    if (st === 'suspended' || st === 'interrupted') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  private async applyContextSinkId(ctx: AudioContext, sinkId: string): Promise<boolean> {
    const ext = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    const ok = await routeAudioSink(
      ext,
      sinkId,
      () => !this.destroyed && this.ctx === ctx && this.outputDeviceId === sinkId
    );
    // UPGRADE-04: If an unplugged/stale device ID failed and fell back to default '', clear stale ID
    // so subsequent peers don't repeatedly stall trying to route to a vanished endpoint.
    if (!ok && sinkId && !this.destroyed && this.outputDeviceId === sinkId && typeof ext.setSinkId === 'function') {
      this.outputDeviceId = '';
      try {
        this.sinkFallbackCallback?.(sinkId);
      } catch {
        // ignore
      }
    }
    return ok;
  }

  async setOutputDevice(sinkId: string): Promise<boolean> {
    this.outputDeviceId = typeof sinkId === 'string' ? sinkId : '';
    if (!this.ctx || this.destroyed) return false;
    return this.applyContextSinkId(this.ctx, this.outputDeviceId);
  }

  async resumeIfNeeded(): Promise<boolean> {
    const ctx = this.ensureContext();
    if (!ctx) return false;
    if (this.suspendPromise) {
      await this.suspendPromise.catch(() => {});
      if (this.destroyed || this.ctx !== ctx) return false;
    }
    const st = ctx.state as string;
    if (st === 'suspended' || st === 'interrupted' || this.suspendInFlight) {
      await ctx.resume().catch(() => {});
    }
    return ctx.state === 'running';
  }

  createAnalyserTap(
    stream: MediaStream
  ): { analyser: AnalyserNode; cleanup: () => void } | null {
    if (!stream || stream.getAudioTracks().length === 0) return null;
    const ctx = this.ensureContext();
    if (!ctx) return null;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);

      this.activeAnalyserTaps += 1;
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        this.activeAnalyserTaps = Math.max(0, this.activeAnalyserTaps - 1);
        try {
          source.disconnect(analyser);
        } catch {
          try {
            source.disconnect();
          } catch {
            // ignore
          }
        }
        try {
          analyser.disconnect();
        } catch {
          // ignore
        }
        this.scheduleIdleSuspend();
      };

      return { analyser, cleanup };
    } catch {
      return null;
    } finally {
      this.scheduleIdleSuspend();
    }
  }

  // Ultra-low-latency voice DSP chain with Zero-Hop Direct Hardware Mic Bypass & Zero-Lookahead Limiter:
  // - Zero-Hop Direct Hardware Bypass (nsEnabled=false && !voiceBoost && |inputGain-1|<0.02 && !micTest):
  //     raw hardware track -> WebRTC directly (0.0 ms WebAudio MediaStreamDestination latency; saves 15-25 ms!)
  // - Lean Zero-Lookahead route (voiceBoost = false, processing needed):
  //     raw -> [GTCRN AudioWorkletNode] -> highpass 100Hz -> inputGain -> WaveShaper soft-clipper (0.0 ms lookahead!) -> dest
  // - Voice Boost route (voiceBoost = true):
  //     raw -> [GTCRN AudioWorkletNode] -> highpass 100Hz -> presence EQ 2.6kHz -> inputGain
  //         -> compressor -> makeup (1.6x) -> WaveShaper soft-clipper -> dest (1ch or 2ch stereo)
  // Local sidetone is PHYSICALLY DISCONNECTED by default unless setCallSidetone(true) or setMicTest(true) is explicitly active.
  createVoiceProcessor(
    rawStream: MediaStream,
    {
      inputGain = 1.0,
      voiceBoost = false,
      channelCount = 1,
      nsEnabled = true,
      nsIntensity = 0.85,
      nsMode = 'fidelity',
      voiceIsolation = true,
      callSidetone = false,
      onNsStatus = null,
      onOutputStreamChange = null,
    }: VoiceProcessorOptions = {}
  ): VoiceProcessorHandle | null {
    if (!rawStream || rawStream.getAudioTracks().length === 0) return null;
    const ctx = this.ensureContext();
    if (!ctx) return null;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const boostEnabled = Boolean(voiceBoost);
    const ch = channelCount === 2 ? 2 : 1;
    let currentInputGain = Math.max(
      0,
      Math.min(4, Number.isFinite(Number(inputGain)) ? Number(inputGain) : 1.0)
    );

    const localTrackUnregisters: Array<() => void> = [this.registerLocalMicTrackIds(rawStream)];

    const nodes: AudioNode[] = [];

    // Lazily allocate WebAudio processing graph nodes ONLY when processing is actually needed.
    // In Zero-Hop Direct Hardware Bypass mode (nsEnabled=false, voiceBoost=false, gain=1.0),
    // ZERO MediaStreamAudioDestinationNode or compressor nodes are created (0 ms WebAudio hop + lower CPU/RAM!).
    let source: MediaStreamAudioSourceNode | null = null;
    let highpass: BiquadFilterNode | null = null;
    let inGain: GainNode | null = null;
    let limiter: AudioNode | null = null;
    let dest: MediaStreamAudioDestinationNode | null = null;
    let testGain: GainNode | null = null;
    let sidetoneGain: GainNode | null = null;

    // Lazily allocate Voice Boost DSP nodes (presence EQ + compressor + makeup) ONLY when enabled.
    let presence: BiquadFilterNode | null = null;
    let compressor: DynamicsCompressorNode | null = null;
    let makeup: GainNode | null = null;

    const ensureSource = (): MediaStreamAudioSourceNode => {
      if (!source) {
        source = ctx.createMediaStreamSource(rawStream);
        nodes.push(source);
      }
      return source;
    };

    const ensureBoostNodes = (): void => {
      if (presence && compressor && makeup) return;
      presence = ctx.createBiquadFilter();
      presence.type = 'peaking';
      presence.frequency.value = 2600;
      presence.Q.value = 0.9;
      presence.gain.value = 2.5;

      compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -20;
      compressor.knee.value = 14;
      compressor.ratio.value = 3.2;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.16;

      makeup = ctx.createGain();
      makeup.gain.value = 1.6;

      nodes.push(presence, compressor, makeup);
    };

    let boostActive = boostEnabled;
    const wireVoiceStage = (on: boolean): void => {
      boostActive = on;
      if (!highpass || !inGain || !limiter) return;
      try {
        highpass.disconnect();
      } catch {
        // ignore
      }
      if (presence) {
        try {
          presence.disconnect();
        } catch {
          // ignore
        }
      }
      try {
        inGain.disconnect();
      } catch {
        // ignore
      }
      if (compressor) {
        try {
          compressor.disconnect();
        } catch {
          // ignore
        }
      }
      if (makeup) {
        try {
          makeup.disconnect();
        } catch {
          // ignore
        }
      }

      if (on) {
        ensureBoostNodes();
        highpass.connect(presence!);
        presence!.connect(inGain);
        inGain.connect(compressor!);
        compressor!.connect(makeup!);
        makeup!.connect(limiter);
      } else {
        highpass.connect(inGain);
        inGain.connect(limiter);
      }
    };

    const ensureProcessedGraph = (): {
      source: MediaStreamAudioSourceNode;
      highpass: BiquadFilterNode;
      inGain: GainNode;
      limiter: AudioNode;
      dest: MediaStreamAudioDestinationNode;
      testGain: GainNode;
    } => {
      const src = ensureSource();
      if (!highpass || !inGain || !limiter || !dest || !testGain) {
        highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 100;
        highpass.Q.value = 0.7;

        inGain = ctx.createGain();
        inGain.gain.value = currentInputGain;

        // Zero-lookahead C2 tanh soft-clipper replaces DynamicsCompressorNode (-6.0 ms fixed lookahead!)
        limiter = createZeroLookaheadLimiter(ctx);

        dest = ctx.createMediaStreamDestination();
        try {
          dest.channelCount = ch;
        } catch {
          // ignore if browser locks destination channelCount
        }
        localTrackUnregisters.push(this.registerLocalMicTrackIds(dest.stream));

        testGain = ctx.createGain();
        testGain.gain.value = 0;

        nodes.push(highpass, inGain, limiter, dest, testGain);
        wireVoiceStage(boostActive);
        limiter.connect(dest);
        // IMPORTANT: Do NOT connect limiter -> testGain -> ctx.destination here!
        // Local voice sidetone MUST remain physically disconnected unless setMicTest(true) is explicitly active.
      }
      return { source: src, highpass, inGain, limiter, dest, testGain };
    };

    const releaseVoiceGraph = (): void => {
      for (const unregister of localTrackUnregisters.splice(0)) unregister();
      for (const node of nodes.splice(0)) {
        try { node.disconnect(); } catch { /* already closed */ }
      }
      // The destination can remain allocated while direct bypass is active.
      // Stop only our virtual output. The caller owns the microphone lifetime.
      for (const track of dest?.stream.getAudioTracks() ?? []) {
        if (track.readyState === 'ended' || rawStream.getAudioTracks().includes(track)) continue;
        try { track.stop(); } catch { /* already closed */ }
      }
    };

    const nsState: NsStatusInfo = {
      status: nsEnabled ? 'loading' : 'disabled',
      enabled: Boolean(nsEnabled),
      intensity: Math.max(
        0,
        Math.min(1, Number.isFinite(Number(nsIntensity)) ? Number(nsIntensity) : 0.85)
      ),
      mode: nsMode === 'adaptive' || nsMode === 'balanced' ? nsMode : 'fidelity',
      voiceIsolation: Boolean(voiceIsolation),
      abMode: 'processed',
      simd: false,
      inferMs: 0,
      nrDb: 0,
      speechRatio: 0,
      framesProcessed: 0,
      error: null,
    };

    const emitNsStatus = (): void => {
      if (typeof onNsStatus === 'function') {
        try {
          onNsStatus({ ...nsState });
        } catch {
          // ignore listener errors
        }
      }
    };

    const NS_IDLE_UNLOAD_MS = 15_000;
    let destroyed = false;
    let gtcrnNode: AudioWorkletNode | null = null;
    let gtcrnWorker: Worker | null = null;
    let gtcrnReady = false;
    let gtcrnLoading = false;
    let gtcrnGen = 0;
    let micTestEnabled = false;
    let micTestConnected = false;
    let callSidetoneEnabled = Boolean(callSidetone);
    let sidetoneConnected = false;
    let nsIdleUnloadTimer: ReturnType<typeof setTimeout> | null = null;

    const shouldDirectBypass = (): boolean =>
      !destroyed &&
      !nsState.enabled &&
      !boostActive &&
      Math.abs(currentInputGain - 1) < 0.02;

    let directBypassActive = shouldDirectBypass();
    let sourceDirectToHighpass = false;

    // Only allocate & connect the WebAudio processing graph when processing is actually required;
    // in Zero-Hop Direct Bypass mode, raw hardware track goes straight to WebRTC (0 ms WebAudio hop!).
    if (!directBypassActive) {
      try {
        const g = ensureProcessedGraph();
        g.source.connect(g.highpass);
        sourceDirectToHighpass = true;
      } catch {
        releaseVoiceGraph();
        return null;
      }
    }

    const reconcileDirectBypass = (notify = true): void => {
      if (destroyed) return;
      const wantBypass = shouldDirectBypass();
      if (wantBypass === directBypassActive) return;

      directBypassActive = wantBypass;
      let nextStream: MediaStream;
      if (wantBypass) {
        if (sourceDirectToHighpass && source && highpass) {
          try {
            source.disconnect(highpass);
          } catch {
            // ignore
          }
          sourceDirectToHighpass = false;
        }
        if (gtcrnNode && source) {
          try {
            source.disconnect(gtcrnNode);
          } catch {
            // ignore
          }
        }
        nextStream = rawStream;
      } else {
        const g = ensureProcessedGraph();
        if (gtcrnNode) {
          try {
            g.source.connect(gtcrnNode);
          } catch {
            // ignore
          }
        } else if (!sourceDirectToHighpass) {
          try {
            g.source.connect(g.highpass);
            sourceDirectToHighpass = true;
          } catch {
            // ignore
          }
        }
        nextStream = g.dest.stream;
      }

      if (notify && typeof onOutputStreamChange === 'function') {
        try {
          onOutputStreamChange(nextStream, wantBypass);
        } catch {
          // ignore listener errors
        }
      }
    };

    const clearNsIdleTimer = (): void => {
      if (nsIdleUnloadTimer) {
        clearTimeout(nsIdleUnloadTimer);
        nsIdleUnloadTimer = null;
      }
    };

    const pushConfigToWorklet = (): void => {
      if (!gtcrnNode) return;
      try {
        gtcrnNode.port.postMessage({
          type: 'config',
          enabled: nsState.enabled,
          intensity: nsState.intensity,
          mode: nsState.mode,
          voiceIsolation: nsState.voiceIsolation,
          abMode: nsState.abMode,
        });
      } catch {
        // ignore
      }
    };

    const unloadGtcrn = (reconnectDirect: boolean): void => {
      clearNsIdleTimer();
      gtcrnGen += 1;
      gtcrnLoading = false;
      gtcrnReady = false;

      if (gtcrnNode) {
        const oldNode = gtcrnNode;
        gtcrnNode = null;
        if (source) {
          try {
            source.disconnect(oldNode);
          } catch {
            // ignore
          }
        }
        try {
          oldNode.port.postMessage({ type: 'dispose' });
        } catch {
          // ignore
        }
        try {
          oldNode.port.onmessage = null;
          oldNode.port.close();
        } catch {
          // ignore
        }
        try {
          oldNode.disconnect();
        } catch {
          // ignore
        }
        const idx = nodes.indexOf(oldNode);
        if (idx >= 0) nodes.splice(idx, 1);
      }

      if (reconnectDirect && !destroyed && !directBypassActive && !sourceDirectToHighpass) {
        try {
          const g = ensureProcessedGraph();
          g.source.connect(g.highpass);
          sourceDirectToHighpass = true;
        } catch {
          // ignore
        }
      }

      if (gtcrnWorker) {
        const oldWorker = gtcrnWorker;
        gtcrnWorker = null;
        try {
          oldWorker.onmessage = null;
          oldWorker.onerror = null;
          oldWorker.postMessage({ type: 'dispose' });
        } catch {
          // ignore
        }
        try {
          oldWorker.terminate();
        } catch {
          // ignore
        }
      }

      nsState.inferMs = 0;
      nsState.nrDb = 0;
      nsState.speechRatio = 0;
    };

    const scheduleNsIdleUnload = (): void => {
      clearNsIdleTimer();
      if (destroyed || nsState.enabled || (!gtcrnWorker && !gtcrnNode && !gtcrnLoading)) return;
      nsIdleUnloadTimer = setTimeout(() => {
        nsIdleUnloadTimer = null;
        if (!destroyed && !nsState.enabled) {
          unloadGtcrn(true);
          nsState.status = 'disabled';
          emitNsStatus();
        }
      }, NS_IDLE_UNLOAD_MS);
    };

    const startGtcrn = (): void => {
      if (destroyed || gtcrnLoading || gtcrnWorker) return;
      if (!ctx.audioWorklet || typeof Worker === 'undefined') {
        nsState.status = 'fallback';
        nsState.error = 'AudioWorklet or Worker unsupported';
        nsState.message = nsState.error;
        emitNsStatus();
        return;
      }

      clearNsIdleTimer();
      gtcrnLoading = true;
      gtcrnReady = false;
      gtcrnGen += 1;
      const gen = gtcrnGen;
      nsState.status = 'loading';
      nsState.error = null;
      emitNsStatus();

      void (async () => {
        try {
          if (!this._gtcrnModulePromise) {
            const loading = ctx.audioWorklet.addModule('/js/gtcrn-worklet.js');
            this._gtcrnModulePromise = loading;
            void loading.catch(() => {
              if (this._gtcrnModulePromise === loading) this._gtcrnModulePromise = null;
            });
          }
          await this._gtcrnModulePromise;
          // COMM-11: Bail before allocating AudioWorkletNode + 11MB ONNX Worker if NS was disabled while loading!
          if (destroyed || gen !== gtcrnGen || !nsState.enabled) {
            if (gen === gtcrnGen) gtcrnLoading = false;
            return;
          }

          const worklet = new AudioWorkletNode(ctx, 'gtcrn-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [ch],
          });

          gtcrnNode = worklet;
          nodes.push(worklet);
          worklet.addEventListener?.('processorerror', () => {
            if (destroyed || gen !== gtcrnGen || gtcrnNode !== worklet) return;
            // A failed AudioWorkletNode outputs silence until replaced.
            unloadGtcrn(true);
            nsState.status = nsState.enabled ? 'fallback' : 'disabled';
            nsState.error = 'GTCRN processor stopped';
            nsState.message = nsState.error;
            emitNsStatus();
          }, { once: true });
          const worker = new Worker('/js/gtcrn-worker.js', { type: 'module' });
          gtcrnWorker = worker;
          const channel = new MessageChannel();

          worklet.port.onmessage = (ev: MessageEvent) => {
            if (destroyed || gen !== gtcrnGen) return;
            const msg = ev.data as { type?: string; active?: boolean } | null;
            if (msg && msg.type === 'fallback') {
              nsState.status = msg.active
                ? nsState.enabled
                  ? 'fallback'
                  : 'disabled'
                : nsState.enabled
                  ? 'ready'
                  : 'disabled';
              emitNsStatus();
            }
          };

          worker.onmessage = (ev: MessageEvent) => {
            if (destroyed || gen !== gtcrnGen) return;
            const msg = ev.data as {
              type?: string;
              simd?: boolean;
              inferMs?: number;
              nrDb?: number;
              speechRatio?: number;
              framesProcessed?: number;
              message?: string;
            } | null;
            if (!msg) return;
            if (msg.type === 'ready') {
              gtcrnReady = true;
              nsState.simd = Boolean(msg.simd);
              nsState.status = nsState.enabled ? 'ready' : 'disabled';
              nsState.error = null;
              try {
                worklet.port.postMessage({ type: 'ready' });
              } catch {
                // ignore
              }
              emitNsStatus();
            } else if (msg.type === 'stats') {
              nsState.inferMs = msg.inferMs ?? 0;
              nsState.nrDb = msg.nrDb ?? 0;
              nsState.speechRatio = msg.speechRatio ?? 0;
              nsState.framesProcessed = msg.framesProcessed ?? 0;
              emitNsStatus();
            } else if (msg.type === 'error') {
              const errMsg = msg.message ?? 'GTCRN worker error';
              unloadGtcrn(true);
              nsState.status = 'error';
              nsState.error = errMsg;
              nsState.message = errMsg;
              emitNsStatus();
            }
          };

          worker.onerror = (err: ErrorEvent) => {
            if (destroyed || gen !== gtcrnGen) return;
            const errMsg = err.message || 'GTCRN worker failed';
            unloadGtcrn(true);
            nsState.status = 'error';
            nsState.error = errMsg;
            nsState.message = errMsg;
            emitNsStatus();
          };

          gtcrnLoading = false;
          pushConfigToWorklet();

          const g = ensureProcessedGraph();
          if (sourceDirectToHighpass) {
            try {
              g.source.disconnect(g.highpass);
              sourceDirectToHighpass = false;
            } catch {
              // ignore
            }
          }
          if (!directBypassActive) {
            g.source.connect(worklet);
          }
          worklet.connect(g.highpass);

          const gtcrnSab = tryAllocGtcrnSab();
          worklet.port.postMessage({ type: 'port', port: channel.port1, sab: gtcrnSab }, [channel.port1]);
          worker.postMessage({ type: 'init', port: channel.port2, sab: gtcrnSab }, [channel.port2]);

          if (!nsState.enabled) {
            scheduleNsIdleUnload();
          }
        } catch (err) {
          if (gen === gtcrnGen) {
            unloadGtcrn(true);
            if (!destroyed) {
              nsState.status = nsState.enabled ? 'fallback' : 'disabled';
              nsState.error = err instanceof Error ? err.message : 'AudioWorklet unavailable';
              nsState.message = nsState.error;
              emitNsStatus();
            }
          }
        }
      })();
    };

    // Lazy on-demand GTCRN Neural WASM SIMD initialization (only allocates ONNX heap when enabled)
    if (nsState.enabled) {
      startGtcrn();
    } else {
      nsState.status = 'disabled';
      emitNsStatus();
    }

    const computeSidetoneGain = (): number =>
      Math.max(0, Math.min(1.5, Number.isFinite(currentInputGain) ? currentInputGain : 1.0));

    const disconnectMicTestGraph = (): void => {
      if (testGain) {
        try {
          const now = ctx.currentTime;
          testGain.gain.cancelScheduledValues(now);
          testGain.gain.setValueAtTime(0, now);
        } catch {
          // ignore
        }
        testGain.gain.value = 0;
      }
      if (limiter && testGain) {
        try {
          limiter.disconnect(testGain);
        } catch {
          // ignore if already disconnected
        }
      }
      if (testGain) {
        try {
          testGain.disconnect();
        } catch {
          // ignore if already disconnected
        }
      }
      micTestConnected = false;
    };

    const disconnectSidetoneGraph = (): void => {
      if (sidetoneGain) {
        try {
          const now = ctx.currentTime;
          sidetoneGain.gain.cancelScheduledValues(now);
          sidetoneGain.gain.setValueAtTime(0, now);
        } catch {
          // ignore
        }
        sidetoneGain.gain.value = 0;
      }
      if (source && sidetoneGain) {
        try {
          source.disconnect(sidetoneGain);
        } catch {
          // ignore if already disconnected
        }
      }
      if (sidetoneGain) {
        try {
          sidetoneGain.disconnect();
        } catch {
          // ignore if already disconnected
        }
      }
      sidetoneConnected = false;
    };

    // Strict mutual-exclusion local monitor router:
    // - Processed Mic Test (only when GTCRN/VoiceBoost/non-unity DSP graph is active & micTestEnabled):
    //     limiter -> testGain -> ctx.destination
    // - 0 ms Direct Hardware Tap (callSidetoneEnabled OR micTestEnabled while in Direct Bypass):
    //     source -> sidetoneGain -> ctx.destination (single GainNode, 0.0 ms added DSP delay, preserves WebRTC direct bypass!)
    // - Inactive / destroyed: BOTH graphs physically disconnected synchronously in 0.0 ms.
    const syncLocalMonitorGraph = (): void => {
      if (destroyed || (!micTestEnabled && !callSidetoneEnabled)) {
        disconnectSidetoneGraph();
        disconnectMicTestGraph();
        return;
      }

      const monState = ctx.state as string;
      if (monState === 'suspended' || monState === 'interrupted' || this.suspendInFlight) {
        this.cancelIdleSuspend();
        ctx.resume().catch(() => {});
      }

      const useProcessedMicTest = micTestEnabled && !directBypassActive;
      if (useProcessedMicTest) {
        disconnectSidetoneGraph();
        const g = ensureProcessedGraph();
        if (!micTestConnected) {
          g.limiter.connect(g.testGain);
          g.testGain.connect(ctx.destination);
          micTestConnected = true;
        }
        try {
          const now = ctx.currentTime;
          g.testGain.gain.cancelScheduledValues(now);
          g.testGain.gain.setValueAtTime(0.95, now);
        } catch {
          // ignore
        }
        g.testGain.gain.value = 0.95;
        return;
      }

      // 0 ms Direct Parallel Tap: source -> sidetoneGain -> ctx.destination
      disconnectMicTestGraph();
      const src = ensureSource();
      if (!sidetoneGain) {
        sidetoneGain = ctx.createGain();
        sidetoneGain.gain.value = 0;
        nodes.push(sidetoneGain);
      }
      const targetGain = computeSidetoneGain();
      if (!sidetoneConnected) {
        src.connect(sidetoneGain);
        sidetoneGain.connect(ctx.destination);
        sidetoneConnected = true;
      }
      try {
        const now = ctx.currentTime;
        sidetoneGain.gain.cancelScheduledValues(now);
        sidetoneGain.gain.setValueAtTime(targetGain, now);
      } catch {
        // ignore
      }
      sidetoneGain.gain.value = targetGain;
    };

    if (callSidetoneEnabled) {
      syncLocalMonitorGraph();
    }

    const registerLocal = (stream: MediaStream | null | undefined): (() => void) =>
      this.registerLocalMicTrackIds(stream);
    const activeRecordingCleanups = new Set<() => void>();
    const activeVoiceProcessors = this.activeVoiceProcessors;
    const scheduleIdleSuspend = (): void => {
      this.scheduleIdleSuspend();
    };

    const handle: VoiceProcessorHandle = {
      get stream(): MediaStream {
        return directBypassActive ? rawStream : ensureProcessedGraph().dest.stream;
      },
      get processedStream(): MediaStream {
        return ensureProcessedGraph().dest.stream;
      },
      getActiveStream(): MediaStream {
        return directBypassActive ? rawStream : ensureProcessedGraph().dest.stream;
      },
      isDirectBypassActive(): boolean {
        return directBypassActive && !destroyed;
      },
      setInputGain(val: number) {
        if (destroyed) return;
        const clamped = Math.max(
          0,
          Math.min(4, Number.isFinite(Number(val)) ? Number(val) : 1.0)
        );
        currentInputGain = clamped;
        if (inGain) {
          try {
            inGain.gain.setTargetAtTime(clamped, ctx.currentTime, 0.015);
          } catch {
            inGain.gain.value = clamped;
          }
        }
        reconcileDirectBypass(true);
        if (sidetoneConnected && sidetoneGain) {
          const stGain = computeSidetoneGain();
          try {
            sidetoneGain.gain.setTargetAtTime(stGain, ctx.currentTime, 0.01);
          } catch {
            sidetoneGain.gain.value = stGain;
          }
        }
        if (micTestEnabled || callSidetoneEnabled) {
          syncLocalMonitorGraph();
        }
      },
      setVoiceBoost(enabled: boolean) {
        if (destroyed) return;
        const on = Boolean(enabled);
        const targetMakeup = on ? 1.6 : 1.0;
        const targetPresence = on ? 2.5 : 0;
        if (on !== boostActive) {
          wireVoiceStage(on);
        }
        if (makeup) {
          try {
            makeup.gain.setTargetAtTime(targetMakeup, ctx.currentTime, 0.02);
          } catch {
            makeup.gain.value = targetMakeup;
          }
        }
        if (presence) {
          try {
            presence.gain.setTargetAtTime(targetPresence, ctx.currentTime, 0.02);
          } catch {
            presence.gain.value = targetPresence;
          }
        }
        reconcileDirectBypass(true);
        if (micTestEnabled || callSidetoneEnabled) {
          syncLocalMonitorGraph();
        }
      },
      setNsConfig({ enabled, intensity, mode, voiceIsolation: iso, abMode }: NsConfigPatch = {}) {
        if (destroyed) return;
        if (typeof intensity === 'number' && Number.isFinite(intensity)) {
          nsState.intensity = Math.max(0, Math.min(1, intensity));
        }
        if (mode === 'adaptive' || mode === 'fidelity' || mode === 'balanced') {
          nsState.mode = mode;
        }
        if (typeof iso === 'boolean') {
          nsState.voiceIsolation = iso;
        }
        if (abMode === 'processed' || abMode === 'original') {
          nsState.abMode = abMode;
        }
        if (typeof enabled === 'boolean') {
          nsState.enabled = enabled;
          if (!enabled) {
            nsState.status = 'disabled';
            pushConfigToWorklet();
            scheduleNsIdleUnload();
            reconcileDirectBypass(true);
            if (micTestEnabled || callSidetoneEnabled) syncLocalMonitorGraph();
            emitNsStatus();
            return;
          }
          clearNsIdleTimer();
          reconcileDirectBypass(true);
          if (micTestEnabled || callSidetoneEnabled) syncLocalMonitorGraph();
          if (!gtcrnWorker && !gtcrnLoading) {
            startGtcrn();
            return;
          }
          if (nsState.status === 'disabled') {
            nsState.status = gtcrnReady ? 'ready' : 'loading';
          }
        }
        pushConfigToWorklet();
        emitNsStatus();
      },
      setMicTest(enabled: boolean) {
        const on = Boolean(enabled) && !destroyed;
        micTestEnabled = on;
        syncLocalMonitorGraph();
      },
      isMicTestEnabled(): boolean {
        return micTestEnabled && !destroyed;
      },
      setCallSidetone(enabled: boolean) {
        const on = Boolean(enabled) && !destroyed;
        callSidetoneEnabled = on;
        syncLocalMonitorGraph();
      },
      isCallSidetoneEnabled(): boolean {
        return callSidetoneEnabled && !destroyed;
      },
      getNsState(): NsStatusInfo {
        return { ...nsState };
      },
      createRecordingBranch(): VoiceRecordingBranch | null {
        if (destroyed) return null;
        const st = ctx.state as string;
        if (st === 'suspended' || st === 'interrupted') {
          ctx.resume().catch(() => {});
        }
        let rollback: (() => void) | undefined;
        try {
          const recSource = ensureSource();
          const recHighpass = ctx.createBiquadFilter();
          recHighpass.type = 'highpass';
          recHighpass.frequency.value = 80;
          recHighpass.Q.value = 0.7;

          const recDest = ctx.createMediaStreamDestination();
          try {
            recDest.channelCount = 1;
          } catch {
            // ignore if browser locks destination channelCount
          }

          let recAnalyser: AnalyserNode | undefined;
          const releaseBranchLocalIds = registerLocal(recDest.stream);

          let cleaned = false;
          const cleanup = (): void => {
            if (cleaned) return;
            cleaned = true;
            activeRecordingCleanups.delete(cleanup);
            try {
              recSource.disconnect(recHighpass);
            } catch {
              // ignore if already disconnected
            }
            try {
              recHighpass.disconnect();
            } catch {
              // ignore
            }
            try {
              recAnalyser?.disconnect();
            } catch {
              // ignore
            }
            try {
              recDest.disconnect();
            } catch {
              // ignore
            }
            releaseBranchLocalIds();
            // Stop ONLY the virtual MediaStreamAudioDestinationNode tracks (NEVER rawStream or localVoiceStream)
            try {
              for (const t of recDest.stream.getTracks()) {
                t.stop();
              }
            } catch {
              // ignore
            }
          };

          rollback = cleanup;
          recAnalyser = ctx.createAnalyser();
          recAnalyser.fftSize = 256;
          recAnalyser.smoothingTimeConstant = 0.5;
          // Tap the shared mic source without starting a second hardware capture.
          recSource.connect(recHighpass);
          recHighpass.connect(recDest);
          recHighpass.connect(recAnalyser);
          activeRecordingCleanups.add(cleanup);
          return {
            stream: recDest.stream,
            analyser: recAnalyser,
            cleanup,
          };
        } catch {
          rollback?.();
          return null;
        }
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        activeVoiceProcessors.delete(handle);
        micTestEnabled = false;
        callSidetoneEnabled = false;
        for (const cleanupBranch of Array.from(activeRecordingCleanups)) {
          cleanupBranch();
        }
        activeRecordingCleanups.clear();
        disconnectSidetoneGraph();
        disconnectMicTestGraph();
        unloadGtcrn(false);
        releaseVoiceGraph();
        scheduleIdleSuspend();
      },
    };
    activeVoiceProcessors.add(handle);
    return handle;
  }

  ensureRemoteBus(): AudioNode | null {
    const ctx = this.ensureContext();
    if (!ctx) return null;
    if (!this.remoteMasterLimiter) {
      // Zero-lookahead WaveShaper limiter eliminates 6.0 ms receive-side DynamicsCompressor delay
      const limiter = createZeroLookaheadLimiter(ctx);
      limiter.connect(ctx.destination);
      this.remoteMasterLimiter = limiter;
    }
    return this.remoteMasterLimiter;
  }

  attachRemoteVoice(
    peerId: string,
    stream: MediaStream,
    initialGain = 1.0
  ): { routedViaWebAudio: boolean; hasNode: boolean } {
    this.detachRemoteVoice(peerId);
    if (!peerId || !stream || stream.getAudioTracks().length === 0) {
      return { routedViaWebAudio: false, hasNode: false };
    }
    // Hard anti-loopback guard: never route local microphone, processed voice, or recording tracks to speakers!
    if (this.isLocalStream(stream)) {
      return { routedViaWebAudio: false, hasNode: false };
    }

    const ctx = this.ensureContext();
    // Never leave a dormant WebAudio connection attached while ctx is suspended/interrupted;
    // otherwise resuming ctx later would cause double playback alongside an unmuted <audio> element!
    if (!ctx || ctx.state !== 'running') {
      return { routedViaWebAudio: false, hasNode: false };
    }
    const bus = this.ensureRemoteBus();
    if (!bus) {
      return { routedViaWebAudio: false, hasNode: false };
    }

    try {
      // Reuse existing monitor MediaStreamAudioSourceNode if already attached to the same remote stream
      const existingMonitor = this.monitors.get(peerId);
      const reuseMonitorSource = Boolean(
        existingMonitor && !existingMonitor.isLocal && existingMonitor.stream === stream
      );
      const source = reuseMonitorSource
        ? existingMonitor!.source
        : ctx.createMediaStreamSource(stream);
      if (reuseMonitorSource && existingMonitor) {
        existingMonitor.sharedSource = true;
      }
      const gain = ctx.createGain();
      const clamped = Math.max(
        0,
        Math.min(4.5, Number.isFinite(Number(initialGain)) ? Number(initialGain) : 1.0)
      );
      gain.gain.value = clamped;
      source.connect(gain);
      gain.connect(bus);

      this.remoteNodes.set(peerId, { source, gain, stream });
      return { routedViaWebAudio: true, hasNode: true };
    } catch {
      this.detachRemoteVoice(peerId);
      return { routedViaWebAudio: false, hasNode: false };
    }
  }

  setRemoteVoiceGain(peerId: string, gain: number): boolean {
    const node = this.remoteNodes.get(peerId);
    const ctx = this.ctx;
    if (!node || !ctx) return false;

    const clamped = Math.max(
      0,
      Math.min(4.5, Number.isFinite(Number(gain)) ? Number(gain) : 1.0)
    );

    if (ctx.state === 'running') {
      try {
        node.gain.gain.setTargetAtTime(clamped, ctx.currentTime, 0.015);
      } catch {
        node.gain.gain.value = clamped;
      }
      return true;
    }

    try {
      node.gain.gain.value = clamped;
    } catch {
      // ignore
    }
    return false;
  }

  detachRemoteVoice(peerId: string): void {
    const node = this.remoteNodes.get(peerId);
    if (!node) return;
    const activeMonitor = this.monitors.get(peerId);
    const sharedWithMonitor = Boolean(activeMonitor && activeMonitor.source === node.source);
    try {
      if (sharedWithMonitor && activeMonitor) {
        // Only disconnect the remote voice gain edge; hand ownership of source back to monitor
        node.source.disconnect(node.gain);
        activeMonitor.sharedSource = false;
      } else {
        node.source.disconnect();
      }
    } catch {
      // ignore
    }
    try {
      node.gain.disconnect();
    } catch {
      // ignore
    }
    this.remoteNodes.delete(peerId);
    this.scheduleIdleSuspend();
  }

  detachAllRemoteVoice(): void {
    for (const peerId of Array.from(this.remoteNodes.keys())) {
      this.detachRemoteVoice(peerId);
    }
  }

  /**
   * Stereo WebAudio sidechain anti-echo processor for Web full-screen (`displaySurface === 'monitor'`)
   * system audio. Ducks screen audio (~-28 dB) whenever any remote peer monitor has active voice RMS,
   * preventing viewers from hearing their own voice looped back through Windows desktop mix —
   * while NEVER muting the streamer's local speakers and NEVER connecting to `ctx.destination`.
   */
  createScreenAudioAntiEchoProcessor(
    inputStream: MediaStream,
    opts: ScreenAudioAntiEchoOptions = {}
  ): ScreenAudioAntiEchoProcessor | null {
    if (this.destroyed || !inputStream || typeof inputStream.getAudioTracks !== 'function') {
      return null;
    }
    const audioTracks = inputStream.getAudioTracks();
    if (audioTracks.length === 0) return null;

    const ctx = this.ensureContext();
    if (!ctx) return null;

    const attackSec =
      typeof opts.attackSec === 'number' && Number.isFinite(opts.attackSec)
        ? Math.max(0.001, Math.min(0.2, opts.attackSec))
        : 0.008;
    const releaseSec =
      typeof opts.releaseSec === 'number' && Number.isFinite(opts.releaseSec)
        ? Math.max(0.01, Math.min(2.0, opts.releaseSec))
        : 0.18;
    const holdMs =
      typeof opts.holdMs === 'number' && Number.isFinite(opts.holdMs)
        ? Math.max(0, Math.min(2000, opts.holdMs))
        : 140;
    const duckGain =
      typeof opts.duckGain === 'number' && Number.isFinite(opts.duckGain)
        ? Math.max(0, Math.min(1, opts.duckGain))
        : 0.04;
    const threshold =
      typeof opts.threshold === 'number' && Number.isFinite(opts.threshold)
        ? Math.max(0.001, Math.min(0.5, opts.threshold))
        : 0.012;

    try {
      const hasNonAudioTracks =
        typeof inputStream.getTracks === 'function' &&
        inputStream.getTracks().length !== audioTracks.length;
      const audioOnlyStream =
        hasNonAudioTracks && typeof MediaStream !== 'undefined'
          ? new MediaStream(audioTracks)
          : inputStream;

      const source = ctx.createMediaStreamSource(audioOnlyStream);
      const gain = ctx.createGain();
      gain.gain.value = 1.0;
      try {
        gain.channelCount = 2;
        gain.channelCountMode = 'explicit';
      } catch {
        // ignore if runtime locks channelCount/channelCountMode
      }

      const dest = ctx.createMediaStreamDestination();
      try {
        dest.channelCount = 2;
        dest.channelCountMode = 'explicit';
      } catch {
        // ignore if runtime locks destination channelCount
      }

      const outTrack = dest.stream.getAudioTracks()[0];
      if (!outTrack) {
        try {
          source.disconnect();
          gain.disconnect();
          dest.disconnect();
        } catch {
          // ignore
        }
        return null;
      }

      // Strictly isolated from ctx.destination: source -> gain -> dest only!
      source.connect(gain);
      gain.connect(dest);

      const releaseLocalIds = this.registerLocalTrackIds(dest.stream);

      let disposed = false;
      let ducked = false;
      let currentGain = 1.0;
      let lastRemoteVoiceAt = 0;

      const applyGain = (target: number, tauSec: number): void => {
        currentGain = target;
        if (ctx.state === 'running' && typeof gain.gain.setTargetAtTime === 'function') {
          try {
            gain.gain.setTargetAtTime(target, ctx.currentTime, tauSec);
            return;
          } catch {
            // fallback to direct assignment
          }
        }
        try {
          gain.gain.value = target;
        } catch {
          // ignore
        }
      };

      // Lightweight 12 ms sidechain detector (intentionally active even when document.hidden === true for Alt-Tab)
      const sidechainTimer = setInterval(() => {
        if (disposed || this.destroyed) return;
        let remoteSpeaking = false;
        const dsp = this.wasmDsp;
        for (const mon of this.monitors.values()) {
          if (mon.isLocal) continue;
          const data = mon.data;
          const len = data.length;
          if (len === 0) continue;
          try {
            mon.analyser.getByteTimeDomainData(data);
          } catch {
            continue;
          }
          let rms: number;
          if (dsp) {
            rms = dsp.computeRms(data);
          } else {
            let sumSq = 0;
            for (let i = 0; i < len; i += 1) {
              const d = data[i]! - 128;
              sumSq += d * d;
            }
            rms = Math.sqrt(sumSq / (len * 16384));
          }
          if (rms > threshold) {
            remoteSpeaking = true;
            break;
          }
        }

        const now = Date.now();
        if (remoteSpeaking) {
          lastRemoteVoiceAt = now;
          if (!ducked) {
            ducked = true;
            applyGain(duckGain, attackSec);
          }
        } else if (ducked && now - lastRemoteVoiceAt >= holdMs) {
          ducked = false;
          applyGain(1.0, releaseSec);
        }
      }, 12);

      const handle: ScreenAudioAntiEchoProcessor = {
        stream: dest.stream,
        track: outTrack,
        isDucked(): boolean {
          return ducked && !disposed;
        },
        getCurrentGain(): number {
          return currentGain;
        },
        destroy: () => {
          if (disposed) return;
          disposed = true;
          clearInterval(sidechainTimer);
          this.activeScreenAudioProcessors.delete(handle);
          try {
            source.disconnect();
          } catch {
            // ignore
          }
          try {
            gain.disconnect();
          } catch {
            // ignore
          }
          try {
            dest.disconnect();
          } catch {
            // ignore
          }
          releaseLocalIds();
          // Stop ONLY virtual MediaStreamAudioDestinationNode tracks (never raw capture track)
          try {
            for (const t of dest.stream.getTracks()) {
              t.stop();
            }
          } catch {
            // ignore
          }
          this.scheduleIdleSuspend();
        },
      };

      this.activeScreenAudioProcessors.add(handle);
      return handle;
    } catch {
      return null;
    } finally {
      this.scheduleIdleSuspend();
    }
  }

  async decodeAudioBuffer(data: ArrayBuffer): Promise<AudioBuffer | null> {
    const ctx = this.ensureContext();
    if (!ctx || !data || data.byteLength === 0) return null;
    const copy = data.slice(0);
    try {
      return await new Promise<AudioBuffer>((resolve, reject) => {
        let settled = false;
        const done = (buf: AudioBuffer): void => {
          if (settled) return;
          settled = true;
          resolve(buf);
        };
        const fail = (err: unknown): void => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const maybePromise = ctx.decodeAudioData(copy, done, fail);
        if (maybePromise && typeof (maybePromise as Promise<AudioBuffer>).then === 'function') {
          (maybePromise as Promise<AudioBuffer>).then(done, fail);
        }
      });
    } catch {
      return null;
    } finally {
      this.scheduleIdleSuspend();
    }
  }

  playAudioBuffer(
    buffer: AudioBuffer,
    opts?: AudioBufferPlaybackOptions
  ): AudioBufferPlaybackHandle | null {
    const ctx = this.ensureContext();
    if (!ctx || !buffer || this.destroyed) return null;
    const st = ctx.state as string;
    if (st === 'suspended' || st === 'interrupted') {
      ctx.resume().catch(() => {});
    }

    const bus = this.ensureRemoteBus();
    const targetDest: AudioNode = bus ?? ctx.destination;
    const duration =
      typeof buffer.duration === 'number' && Number.isFinite(buffer.duration) && buffer.duration > 0
        ? buffer.duration
        : 0;
    const initialOffset =
      typeof opts?.offsetSec === 'number' && Number.isFinite(opts.offsetSec)
        ? Math.max(0, Math.min(duration, opts.offsetSec))
        : 0;
    const requestedDuration =
      typeof opts?.durationSec === 'number' && Number.isFinite(opts.durationSec) && opts.durationSec > 0
        ? Math.min(Math.max(0, duration - initialOffset), opts.durationSec)
        : undefined;
    const endBound = requestedDuration !== undefined ? initialOffset + requestedDuration : duration;
    let currentRate =
      typeof opts?.playbackRate === 'number' &&
      Number.isFinite(opts.playbackRate) &&
      opts.playbackRate > 0
        ? Math.max(0.25, Math.min(4, opts.playbackRate))
        : 1;
    const initialGain =
      typeof opts?.gain === 'number' && Number.isFinite(opts.gain)
        ? Math.max(0, Math.min(4.5, opts.gain))
        : 1;

    let source: AudioBufferSourceNode;
    let gainNode: GainNode;
    try {
      source = ctx.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = currentRate;

      gainNode = ctx.createGain();
      gainNode.gain.value = initialGain;

      source.connect(gainNode);
      gainNode.connect(targetDest);
    } catch {
      return null;
    }

    let playing = true;
    let manuallyStopped = false;
    let nodesDisconnected = false;
    let accumulatedOffset = initialOffset;
    let rateChangedAt = ctx.currentTime;

    const computeCurrentTime = (): number => {
      if (!playing) {
        return Math.min(endBound, Math.max(0, accumulatedOffset));
      }
      const elapsed = Math.max(0, ctx.currentTime - rateChangedAt);
      return Math.min(endBound, Math.max(0, accumulatedOffset + elapsed * currentRate));
    };

    const disconnectNodes = (): void => {
      if (nodesDisconnected) return;
      nodesDisconnected = true;
      try {
        source.onended = null;
      } catch {
        // ignore
      }
      try {
        source.disconnect();
      } catch {
        // ignore
      }
      try {
        gainNode.disconnect();
      } catch {
        // ignore
      }
    };

    const handle: AudioBufferPlaybackHandle = {
      pause(): number {
        const pos = computeCurrentTime();
        if (!playing) return pos;
        manuallyStopped = true;
        playing = false;
        accumulatedOffset = pos;
        activeSet.delete(handle);
        try {
          source.onended = null;
          source.stop();
        } catch {
          // ignore
        }
        disconnectNodes();
        scheduleIdle();
        return pos;
      },
      stop(): void {
        manuallyStopped = true;
        playing = false;
        accumulatedOffset = 0;
        activeSet.delete(handle);
        try {
          source.onended = null;
          source.stop();
        } catch {
          // ignore
        }
        disconnectNodes();
        scheduleIdle();
      },
      setPlaybackRate(rate: number): void {
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return;
        const nextRate = Math.max(0.25, Math.min(4, rate));
        if (playing) {
          const now = ctx.currentTime;
          accumulatedOffset = Math.min(
            endBound,
            Math.max(0, accumulatedOffset + Math.max(0, now - rateChangedAt) * currentRate)
          );
          rateChangedAt = now;
          try {
            source.playbackRate.setValueAtTime(nextRate, now);
          } catch {
            source.playbackRate.value = nextRate;
          }
        }
        currentRate = nextRate;
      },
      setGain(gain: number): void {
        if (typeof gain !== 'number' || !Number.isFinite(gain)) return;
        const clamped = Math.max(0, Math.min(4.5, gain));
        if (ctx.state === 'running') {
          try {
            gainNode.gain.setTargetAtTime(clamped, ctx.currentTime, 0.015);
            return;
          } catch {
            // fallback
          }
        }
        gainNode.gain.value = clamped;
      },
      getCurrentTime(): number {
        return computeCurrentTime();
      },
      getDuration(): number {
        return duration;
      },
      isPlaying(): boolean {
        return playing;
      },
    };

    const activeSet = this.activeBufferPlaybacks;
    const scheduleIdle = (): void => {
      this.scheduleIdleSuspend();
    };

    source.onended = () => {
      activeSet.delete(handle);
      if (manuallyStopped) {
        disconnectNodes();
        scheduleIdle();
        return;
      }
      playing = false;
      accumulatedOffset = endBound;
      disconnectNodes();
      try {
        opts?.onEnded?.();
      } catch {
        // ignore listener errors
      }
      scheduleIdle();
    };

    try {
      if (requestedDuration !== undefined) {
        source.start(0, initialOffset, requestedDuration);
      } else {
        source.start(0, initialOffset);
      }
      rateChangedAt = ctx.currentTime;
      activeSet.add(handle);
      return handle;
    } catch {
      playing = false;
      disconnectNodes();
      return null;
    }
  }

  async playDecodedAudio(
    data: ArrayBuffer,
    opts?: AudioBufferPlaybackOptions
  ): Promise<AudioBufferPlaybackHandle | null> {
    await this.resumeIfNeeded();
    const buffer = await this.decodeAudioBuffer(data);
    if (!buffer || this.destroyed) return null;
    return this.playAudioBuffer(buffer, opts);
  }

  setSoundsEnabled(enabled: boolean): void {
    this.soundsEnabled = Boolean(enabled);
  }

  play(type: AudioChimeType): void {
    if (!this.soundsEnabled) return;
    const wasAutoSuspended = this.autoSuspended || this.suspendInFlight;
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      if (wasAutoSuspended && typeof ctx.resume === 'function') {
        void ctx
          .resume()
          .then(() => {
            if (!this.destroyed && this.soundsEnabled && this.ctx === ctx && ctx.state === 'running') {
              this.playOnRunningContext(ctx, type);
            }
          })
          .catch(() => {});
      }
      return;
    }
    this.playOnRunningContext(ctx, type);
  }

  private playOnRunningContext(ctx: AudioContext, type: AudioChimeType): void {
    const now = ctx.currentTime;
    const self = this;

    const glassTone = ({
      freq,
      endFreq = null,
      start = 0,
      duration = 0.16,
      vol = 0.035,
      harmonicRatio = 2,
      harmonicGain = 0.16,
      filterFreq = 3800,
    }: GlassToneParams): void => {
      self.cancelIdleSuspend();
      self.activeChimes += 1;
      const t0 = now + start;
      const attack = Math.min(0.012, duration * 0.2);

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(filterFreq, t0);
      filter.Q.setValueAtTime(0.6, t0);
      filter.connect(ctx.destination);

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      if (endFreq) {
        osc.frequency.exponentialRampToValueAtTime(endFreq, t0 + duration);
      }

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(vol, t0 + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

      osc.connect(gain);
      gain.connect(filter);
      osc.start(t0);
      osc.stop(t0 + duration + 0.025);

      let harm: OscillatorNode | null = null;
      let hGain: GainNode | null = null;
      if (harmonicRatio && harmonicGain > 0) {
        const shimmerDur = Math.max(0.045, duration * 0.62);
        harm = ctx.createOscillator();
        hGain = ctx.createGain();
        harm.type = 'sine';
        harm.frequency.setValueAtTime(freq * harmonicRatio, t0);
        if (endFreq) {
          harm.frequency.exponentialRampToValueAtTime(endFreq * harmonicRatio, t0 + shimmerDur);
        }

        hGain.gain.setValueAtTime(0.0001, t0);
        hGain.gain.linearRampToValueAtTime(vol * harmonicGain, t0 + attack * 0.8);
        hGain.gain.exponentialRampToValueAtTime(0.0001, t0 + shimmerDur);

        harm.connect(hGain);
        hGain.connect(filter);
        harm.start(t0);
        harm.stop(t0 + shimmerDur + 0.025);
      }

      osc.onended = () => {
        osc.onended = null;
        self.activeChimes = Math.max(0, self.activeChimes - 1);
        try {
          osc.disconnect();
          gain.disconnect();
          harm?.disconnect();
          hGain?.disconnect();
          filter.disconnect();
        } catch {
          // ignore
        }
        self.scheduleIdleSuspend();
      };
    };

    switch (type) {
      case 'join':
        glassTone({ freq: 783.99, start: 0, duration: 0.16, vol: 0.036, harmonicRatio: 2, harmonicGain: 0.18 });
        glassTone({ freq: 987.77, start: 0.065, duration: 0.18, vol: 0.038, harmonicRatio: 2, harmonicGain: 0.16 });
        glassTone({ freq: 1174.66, start: 0.13, duration: 0.24, vol: 0.034, harmonicRatio: 1.5, harmonicGain: 0.14 });
        break;
      case 'leave':
        glassTone({ freq: 880.0, start: 0, duration: 0.14, vol: 0.034, harmonicRatio: 2, harmonicGain: 0.12, filterFreq: 3200 });
        glassTone({ freq: 659.25, start: 0.075, duration: 0.2, vol: 0.032, harmonicRatio: 1.5, harmonicGain: 0.1, filterFreq: 2800 });
        break;
      case 'mute':
        glassTone({ freq: 659.25, endFreq: 493.88, start: 0, duration: 0.085, vol: 0.03, harmonicRatio: 1.5, harmonicGain: 0.1, filterFreq: 2600 });
        break;
      case 'unmute':
        glassTone({ freq: 493.88, endFreq: 659.25, start: 0, duration: 0.09, vol: 0.032, harmonicRatio: 2, harmonicGain: 0.15, filterFreq: 3600 });
        break;
      case 'deafen':
        glassTone({ freq: 587.33, start: 0, duration: 0.09, vol: 0.032, harmonicRatio: 1.5, harmonicGain: 0.08, filterFreq: 2200 });
        glassTone({ freq: 440.0, endFreq: 369.99, start: 0.06, duration: 0.14, vol: 0.03, harmonicRatio: 1.5, harmonicGain: 0.06, filterFreq: 1900 });
        break;
      case 'stream-start':
        glassTone({ freq: 1046.5, start: 0, duration: 0.15, vol: 0.032, harmonicRatio: 1.5, harmonicGain: 0.14, filterFreq: 4200 });
        glassTone({ freq: 1318.51, start: 0.06, duration: 0.17, vol: 0.034, harmonicRatio: 1.5, harmonicGain: 0.14, filterFreq: 4200 });
        glassTone({ freq: 1567.98, start: 0.12, duration: 0.24, vol: 0.03, harmonicRatio: 2, harmonicGain: 0.1, filterFreq: 4400 });
        break;
      case 'stream-stop':
        glassTone({ freq: 783.99, start: 0, duration: 0.12, vol: 0.03, harmonicRatio: 1.5, harmonicGain: 0.1, filterFreq: 3200 });
        glassTone({ freq: 587.33, start: 0.07, duration: 0.17, vol: 0.028, harmonicRatio: 1.5, harmonicGain: 0.08, filterFreq: 2800 });
        break;
      case 'message':
        glassTone({ freq: 987.77, endFreq: 1046.5, start: 0, duration: 0.11, vol: 0.022, harmonicRatio: 2, harmonicGain: 0.16, filterFreq: 4000 });
        break;
      case 'notify':
        glassTone({ freq: 880.0, start: 0, duration: 0.14, vol: 0.032, harmonicRatio: 2, harmonicGain: 0.16, filterFreq: 3800 });
        glassTone({ freq: 1174.66, start: 0.085, duration: 0.22, vol: 0.034, harmonicRatio: 2, harmonicGain: 0.14, filterFreq: 4200 });
        break;
    }
  }

  playNotify(): void {
    this.play('notify');
  }

  attachMonitor(id: string, stream: MediaStream, { isLocal = false } = {}): void {
    this.detachMonitor(id);
    if (!stream || stream.getAudioTracks().length === 0) return;

    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      const existingRemote = !isLocal ? this.remoteNodes.get(id) : undefined;
      const reuseRemoteSource = Boolean(existingRemote && existingRemote.stream === stream);
      const source = reuseRemoteSource
        ? existingRemote!.source
        : ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);

      this.monitors.set(id, {
        source,
        analyser,
        stream,
        sharedSource: reuseRemoteSource,
        data: new Uint8Array(new ArrayBuffer(analyser.fftSize)),
        speaking: false,
        lastActive: 0,
        isLocal,
        level: 0,
        smoothedLevel: 0,
        lastEmittedLevel: -1,
        lastEmittedMeter: -1,
      });

      this.ensureLoop();
    } catch {
      // Ignore streams that cannot be analyzed
    }
  }

  detachMonitor(id: string): void {
    const mon = this.monitors.get(id);
    if (!mon) return;
    try {
      if (mon.sharedSource) {
        // Never disconnect shared remoteNode.source from remoteNode.gain; only unlink analyser
        try {
          mon.source.disconnect(mon.analyser);
        } catch {
          // ignore if edge already disconnected
        }
      } else {
        mon.source.disconnect();
      }
      mon.analyser.disconnect();
    } catch {
      // ignore
    }
    const wasSpeaking = mon.speaking;
    const hadLevel = mon.lastEmittedLevel > 0;
    this.monitors.delete(id);

    if (wasSpeaking && this.speakingCallback) {
      this.speakingCallback(id, false);
    }
    if (hadLevel && this.levelCallback) {
      this.levelCallback(id, 0);
    }
    if (this.monitors.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.scheduleIdleSuspend();
  }

  private ensureLoop(): void {
    if (this.pollTimer) return;
    if (!this.wasmDspRequested && !this.destroyed) {
      this.wasmDspRequested = true;
      void loadWasmDsp().then((handle) => {
        if (this.destroyed) {
          handle?.dispose();
          return;
        }
        this.wasmDsp = handle;
      });
    }
    this.pollTick = 0;
    this.pollTimer = setInterval(() => {
      if (this.monitors.size === 0) {
        if (this.pollTimer) {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
        }
        return;
      }
      this.pollTick = (this.pollTick + 1) & 0x3fffffff;
      const hidden = typeof document !== 'undefined' && document.hidden;
      // Throttle background VAD polling to 5 Hz (every 4th 50ms tick) when hidden (-75% idle CPU)
      if (hidden && (this.pollTick & 3) !== 0) return;

      const now = performance.now();
      const dsp = this.wasmDsp;
      for (const [id, mon] of this.monitors) {
        const data = mon.data;
        const len = data.length;
        mon.analyser.getByteTimeDomainData(data);
        let rms: number;
        if (dsp) {
          rms = dsp.computeRms(data);
        } else {
          let sumSq = 0;
          for (let i = 0; i < len; i += 1) {
            const d = data[i]! - 128;
            sumSq += d * d;
          }
          rms = Math.sqrt(sumSq / (len * 16384));
        }
        mon.level = Math.min(1, rms * 4.5);

        if (!hidden) {
          if (mon.isLocal && this.meterCallback) {
            const quantizedMeter = Math.round(mon.level * 200) / 200;
            if (quantizedMeter !== mon.lastEmittedMeter) {
              mon.lastEmittedMeter = quantizedMeter;
              this.meterCallback(quantizedMeter);
            }
          }

          const targetLevel =
            rms > 0.008 ? Math.min(1, Math.pow((rms - 0.006) * 5.2, 0.85)) : 0;
          const alpha = targetLevel > mon.smoothedLevel ? 0.45 : 0.22;
          mon.smoothedLevel += (targetLevel - mon.smoothedLevel) * alpha;
          if (mon.smoothedLevel < 0.01) mon.smoothedLevel = 0;

          if (this.levelCallback) {
            const quantized = Math.round(mon.smoothedLevel * 100) / 100;
            if (quantized !== mon.lastEmittedLevel) {
              mon.lastEmittedLevel = quantized;
              this.levelCallback(id, quantized);
            }
          }
        }

        const threshold = 0.022;
        if (rms > threshold) {
          mon.lastActive = now;
          if (!mon.speaking) {
            mon.speaking = true;
            this.speakingCallback?.(id, true);
          }
        } else if (mon.speaking && now - mon.lastActive > 280) {
          mon.speaking = false;
          this.speakingCallback?.(id, false);
        }
      }
    }, 50);
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelIdleSuspend();
    this.autoSuspended = false;
    this.suspendInFlight = false;
    this.suspendPromise = null;
    this.activeChimes = 0;
    this.activeAnalyserTaps = 0;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wasmDsp) {
      this.wasmDsp.dispose();
      this.wasmDsp = null;
    }
    this.wasmDspRequested = false;
    for (const pb of Array.from(this.activeBufferPlaybacks)) {
      try {
        pb.stop();
      } catch {
        // ignore
      }
    }
    this.activeBufferPlaybacks.clear();
    for (const vp of Array.from(this.activeVoiceProcessors)) {
      try {
        vp.destroy();
      } catch {
        // ignore
      }
    }
    this.activeVoiceProcessors.clear();
    for (const sp of Array.from(this.activeScreenAudioProcessors)) {
      try {
        sp.destroy();
      } catch {
        // ignore
      }
    }
    this.activeScreenAudioProcessors.clear();
    for (const id of Array.from(this.monitors.keys())) {
      this.detachMonitor(id);
    }
    this.detachAllRemoteVoice();
    this.localTrackIds.clear();
    this.localTrackRefs.clear();
    this.localMicTrackIds.clear();
    this.localMicTrackRefs.clear();
    if (this.remoteMasterLimiter) {
      try {
        this.remoteMasterLimiter.disconnect();
      } catch {
        // ignore
      }
      this.remoteMasterLimiter = null;
    }
    this._gtcrnModulePromise = null;
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      if (typeof ctx.removeEventListener === 'function') {
        try {
          ctx.removeEventListener('statechange', this.handleContextStateChange);
        } catch {
          // ignore
        }
      }
      if (ctx.state !== 'closed' && typeof ctx.close === 'function') {
        void ctx.close().catch(() => {});
      }
    }
  }
}
