// Lazy-loaded zero-copy bridge for the Rust->WebAssembly DSP kernel (`public/wasm/ridisc_dsp.wasm`).
// Reuses direct Float32Array views over linear WebAssembly memory without per-frame heap allocations.
// Falls back silently to null if WebAssembly is unavailable or the asset cannot be fetched.

export interface WasmDspExports {
  readonly memory: WebAssembly.Memory;
  wasm_abi_version(): number;
  has_simd128?(): number;
  get_buffer_capacity(): number;
  get_pcm_ptr(): number;
  get_out_ptr(): number;
  compute_rms_peak(len: number): number;
  compute_vad_score(len: number, noiseFloor: number): number;
  apply_soft_limiter(len: number, gain: number, ceiling: number): void;
  extract_waveform_peaks?(len: number, bars: number): number;
  apply_voice_eq_compressor?(
    len: number,
    lowGain: number,
    presenceGain: number,
    compThresh: number,
    compRatio: number,
    ceiling: number
  ): void;
  reset_voice_dsp_state?(): void;
}

export interface WasmRmsPeakResult {
  rms: number;
  peak: number;
}

export interface WasmVadResult {
  score: number;
  rms: number;
  zcr: number;
  snr: number;
}

export interface WasmDspHandle {
  readonly abiVersion: number;
  readonly simd128: boolean;
  readonly capacity: number;
  readonly pcmView: Float32Array;
  readonly outView: Float32Array;
  computeRms(samples: Float32Array | Uint8Array): number;
  computeRmsInPlace(len: number): number;
  computeRmsPeak(samples: Float32Array | Uint8Array): WasmRmsPeakResult;
  computeRmsPeakInPlace(len: number): WasmRmsPeakResult;
  computeVadScore(samples: Float32Array | Uint8Array, noiseFloor?: number): WasmVadResult;
  computeVadScoreInPlace(len: number, noiseFloor?: number): WasmVadResult;
  applySoftLimiter(samples: Float32Array, gain?: number, ceiling?: number): Float32Array;
  applySoftLimiterInPlace(len: number, gain?: number, ceiling?: number): Float32Array;
  extractWaveformPeaks(samples: Float32Array, bars?: number): number[];
  applyVoiceEqCompressor(
    samples: Float32Array,
    opts?: {
      lowGain?: number;
      presenceGain?: number;
      compThresh?: number;
      compRatio?: number;
      ceiling?: number;
    }
  ): Float32Array;
  resetVoiceDspState(): void;
  dispose(): void;
}

const DEFAULT_WASM_DSP_URL = '/wasm/ridisc_dsp.wasm';
const DEFAULT_WASM_DSP_SIMD_URL = '/wasm/ridisc_dsp_simd.wasm';
const EXPECTED_ABI_VERSION = 1;

// Minimal valid WebAssembly SIMD128 feature probe module: (func (result v128) (i8x16.splat (i32.const 0)))
const WASM_SIMD_PROBE_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0x0b,
]);

export function supportsWasmSimd128(): boolean {
  try {
    return typeof WebAssembly !== 'undefined' && typeof WebAssembly.validate === 'function'
      ? WebAssembly.validate(WASM_SIMD_PROBE_BYTES)
      : false;
  } catch {
    return false;
  }
}

let cachedDefaultPromise: Promise<WasmDspHandle | null> | null = null;

function isValidDspExports(raw: WebAssembly.Exports): raw is WebAssembly.Exports & WasmDspExports {
  return (
    raw.memory instanceof WebAssembly.Memory &&
    typeof raw.wasm_abi_version === 'function' &&
    typeof raw.get_pcm_ptr === 'function' &&
    typeof raw.get_out_ptr === 'function' &&
    typeof raw.compute_rms_peak === 'function' &&
    typeof raw.compute_vad_score === 'function' &&
    typeof raw.apply_soft_limiter === 'function'
  );
}

function createHandle(exports: WasmDspExports, onDispose?: () => void): WasmDspHandle | null {
  const abiVersion = exports.wasm_abi_version();
  if (abiVersion !== EXPECTED_ABI_VERSION) {
    return null;
  }

  const capacity =
    typeof exports.get_buffer_capacity === 'function' ? exports.get_buffer_capacity() : 4096;
  const simd128 = typeof exports.has_simd128 === 'function' ? exports.has_simd128() === 1 : false;
  const pcmPtr = exports.get_pcm_ptr();
  const outPtr = exports.get_out_ptr();
  let disposed = false;

  let cachedBuffer: ArrayBuffer = exports.memory.buffer;
  let pcmView = new Float32Array(cachedBuffer, pcmPtr, capacity);
  let outView = new Float32Array(cachedBuffer, outPtr, capacity);

  const ensureViews = (): void => {
    if (exports.memory.buffer !== cachedBuffer) {
      cachedBuffer = exports.memory.buffer;
      pcmView = new Float32Array(cachedBuffer, pcmPtr, capacity);
      outView = new Float32Array(cachedBuffer, outPtr, capacity);
    }
  };

  const writeSamples = (samples: Float32Array | Uint8Array): number => {
    ensureViews();
    const n = Math.min(samples.length, capacity);
    if (samples instanceof Float32Array) {
      if (n === samples.length) {
        pcmView.set(samples, 0);
      } else {
        pcmView.set(samples.subarray(0, n), 0);
      }
    } else {
      // Convert 8-bit Web Audio time-domain bytes [0..255] directly into [-1..+1] in linear memory
      const dst = pcmView;
      const inv = 1 / 128;
      for (let i = 0; i < n; i += 1) {
        dst[i] = (samples[i]! - 128) * inv;
      }
    }
    return n;
  };

  const computeRmsInPlace = (len: number): number => {
    if (disposed) return 0;
    const n = Math.max(0, Math.min(len | 0, capacity));
    return exports.compute_rms_peak(n);
  };

  const computeRmsPeakInPlace = (len: number): WasmRmsPeakResult => {
    if (disposed) return { rms: 0, peak: 0 };
    ensureViews();
    const n = Math.max(0, Math.min(len | 0, capacity));
    const rms = exports.compute_rms_peak(n);
    ensureViews();
    return { rms, peak: outView[1] ?? 0 };
  };

  const computeVadScoreInPlace = (len: number, noiseFloor = 0.004): WasmVadResult => {
    if (disposed) return { score: 0, rms: 0, zcr: 0, snr: 0 };
    ensureViews();
    const n = Math.max(0, Math.min(len | 0, capacity));
    const score = exports.compute_vad_score(n, noiseFloor);
    ensureViews();
    return {
      score,
      rms: outView[1] ?? 0,
      zcr: outView[2] ?? 0,
      snr: outView[3] ?? 0,
    };
  };

  const applySoftLimiterInPlace = (
    len: number,
    gain = 1.0,
    ceiling = 0.98
  ): Float32Array => {
    if (disposed) return new Float32Array(0);
    ensureViews();
    const n = Math.max(0, Math.min(len | 0, capacity));
    exports.apply_soft_limiter(n, gain, ceiling);
    ensureViews();
    return outView.subarray(0, n);
  };

  const extractWaveformPeaks = (samples: Float32Array, bars = 24): number[] => {
    const safeBars = Math.max(4, Math.min(64, Math.floor(bars)));
    if (disposed || samples.length === 0) return Array.from({ length: safeBars }, () => 12);
    if (typeof exports.extract_waveform_peaks === 'function') {
      ensureViews();
      // Downsample evenly into pcmView if clip > capacity
      const n = Math.min(samples.length, capacity);
      if (samples.length <= capacity) {
        pcmView.set(samples, 0);
      } else {
        const stride = samples.length / capacity;
        for (let i = 0; i < capacity; i += 1) {
          pcmView[i] = samples[Math.floor(i * stride)] ?? 0;
        }
      }
      const written = exports.extract_waveform_peaks(n, safeBars);
      ensureViews();
      const result: number[] = [];
      for (let i = 0; i < written; i += 1) {
        result.push(Math.round(outView[i] ?? 12));
      }
      return result;
    }
    const step = Math.max(1, Math.floor(samples.length / safeBars));
    const raw: number[] = [];
    let maxP = 0.001;
    for (let b = 0; b < safeBars; b += 1) {
      const s = b * step;
      const e = b === safeBars - 1 ? samples.length : Math.min(samples.length, s + step);
      let p = 0;
      for (let i = s; i < e; i += 1) {
        const a = Math.abs(samples[i] ?? 0);
        if (a > p) p = a;
      }
      raw.push(p);
      if (p > maxP) maxP = p;
    }
    return raw.map((p) => Math.max(8, Math.min(100, Math.round((p / maxP) * 100))));
  };

  const applyVoiceEqCompressor = (
    samples: Float32Array,
    opts?: {
      lowGain?: number;
      presenceGain?: number;
      compThresh?: number;
      compRatio?: number;
      ceiling?: number;
    }
  ): Float32Array => {
    if (disposed) return new Float32Array(0);
    const n = writeSamples(samples);
    if (typeof exports.apply_voice_eq_compressor === 'function') {
      exports.apply_voice_eq_compressor(
        n,
        opts?.lowGain ?? 1.0,
        opts?.presenceGain ?? 1.0,
        opts?.compThresh ?? 0.35,
        opts?.compRatio ?? 3.0,
        opts?.ceiling ?? 0.96
      );
      ensureViews();
      return outView.subarray(0, n);
    }
    return applySoftLimiterInPlace(n, 1.0, opts?.ceiling ?? 0.96);
  };

  const resetVoiceDspState = (): void => {
    if (disposed) return;
    exports.reset_voice_dsp_state?.();
  };

  return {
    abiVersion,
    simd128,
    capacity,
    get pcmView(): Float32Array {
      ensureViews();
      return pcmView;
    },
    get outView(): Float32Array {
      ensureViews();
      return outView;
    },
    computeRms(samples: Float32Array | Uint8Array): number {
      if (disposed) return 0;
      const n = writeSamples(samples);
      return computeRmsInPlace(n);
    },
    computeRmsInPlace,
    computeRmsPeak(samples: Float32Array | Uint8Array): WasmRmsPeakResult {
      if (disposed) return { rms: 0, peak: 0 };
      const n = writeSamples(samples);
      return computeRmsPeakInPlace(n);
    },
    computeRmsPeakInPlace,
    computeVadScore(samples: Float32Array | Uint8Array, noiseFloor = 0.004): WasmVadResult {
      if (disposed) return { score: 0, rms: 0, zcr: 0, snr: 0 };
      const n = writeSamples(samples);
      return computeVadScoreInPlace(n, noiseFloor);
    },
    computeVadScoreInPlace,
    applySoftLimiter(samples: Float32Array, gain = 1.0, ceiling = 0.98): Float32Array {
      if (disposed) return new Float32Array(0);
      const n = writeSamples(samples);
      return applySoftLimiterInPlace(n, gain, ceiling);
    },
    applySoftLimiterInPlace,
    extractWaveformPeaks,
    applyVoiceEqCompressor,
    resetVoiceDspState,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      onDispose?.();
    },
  };
}

async function instantiateFromSource(
  source: string | ArrayBuffer | Uint8Array,
  onDispose?: () => void
): Promise<WasmDspHandle | null> {
  if (typeof WebAssembly === 'undefined') return null;

  try {
    let instance: WebAssembly.Instance;

    if (source instanceof ArrayBuffer || source instanceof Uint8Array) {
      const bytes =
        source instanceof Uint8Array
          ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
          : source;
      const result = await WebAssembly.instantiate(bytes as BufferSource);
      instance = result.instance;
    } else {
      if (typeof fetch !== 'function') return null;
      const response = await fetch(source, { credentials: 'same-origin' });
      if (!response.ok) return null;

      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          const streamed = await WebAssembly.instantiateStreaming(response.clone());
          instance = streamed.instance;
        } catch {
          const buf = await response.arrayBuffer();
          const result = await WebAssembly.instantiate(buf);
          instance = result.instance;
        }
      } else {
        const buf = await response.arrayBuffer();
        const result = await WebAssembly.instantiate(buf);
        instance = result.instance;
      }
    }

    const exports = instance.exports;
    if (!isValidDspExports(exports)) {
      return null;
    }
    return createHandle(exports, onDispose);
  } catch {
    // Silent fallback when WASM asset or WebAssembly execution is unavailable
    return null;
  }
}

/**
 * Lazily loads and instantiates the ultralight Rust->WASM DSP module on demand.
 * Caches the default `/wasm/ridisc_dsp.wasm` handle across callers and falls back
 * silently to `null` on failure. If the cached default handle is disposed, clears
 * the singleton cache so the next caller receives a fresh live instance.
 */
export async function loadWasmDsp(
  source?: string | ArrayBuffer | Uint8Array
): Promise<WasmDspHandle | null> {
  if (source !== undefined) {
    return instantiateFromSource(source);
  }
  if (!cachedDefaultPromise) {
    let createdPromise: Promise<WasmDspHandle | null> | null = null;
    const onDispose = (): void => {
      if (cachedDefaultPromise === createdPromise) {
        cachedDefaultPromise = null;
      }
    };
    const loadPreferred = async (): Promise<WasmDspHandle | null> => {
      if (supportsWasmSimd128()) {
        const simdHandle = await instantiateFromSource(DEFAULT_WASM_DSP_SIMD_URL, onDispose);
        if (simdHandle) return simdHandle;
      }
      return instantiateFromSource(DEFAULT_WASM_DSP_URL, onDispose);
    };
    createdPromise = loadPreferred().then((handle) => {
      if (!handle && cachedDefaultPromise === createdPromise) {
        // Allow retry later if transient offline/network issue occurred
        cachedDefaultPromise = null;
      }
      return handle;
    });
    cachedDefaultPromise = createdPromise;
  }
  return cachedDefaultPromise;
}
