// GTCRN ONNX Runtime Web Worker (ES Module)
// Runs 100% off-main-thread with WASM+SIMD, zero per-hop allocations in FFT/STFT,
// and direct MessagePort communication with the AudioWorklet.

import * as ort from '/vendor/ort/ort.wasm.min.mjs';

const N_FFT = 512;
const HOP = 256;
const BINS = 257;
const MAX_QUEUE = 2;

// Lock-free SPSC SharedArrayBuffer ring layout (8272 bytes, zero-alloc IPC when crossOriginIsolated)
const SAB_SLOTS = 4;
const SAB_MASK = SAB_SLOTS - 1;
const SAB_IN_WRITE = 0;
const SAB_IN_READ = 1;
const SAB_OUT_WRITE = 2;
const SAB_OUT_READ = 3;
const SAB_POST_MASK_Q16 = 4;
const SAB_RESET_GEN = 5;
const SAB_DISPOSED = 6;
const SAB_IN_SEQ_BASE = 8;
const SAB_OUT_SEQ_BASE = 12;
const SAB_IN_F32_OFFSET = 64;
const SAB_OUT_F32_OFFSET = 64 + SAB_SLOTS * HOP * 4;
const SAB_OUT_SPEECH_OFFSET = SAB_OUT_F32_OFFSET + SAB_SLOTS * HOP * 4;
const SAB_MIN_BYTES = SAB_OUT_SPEECH_OFFSET + SAB_SLOTS * 4;

// Precomputed Radix-2 FFT tables (N = 512)
const bitRevSwapA = new Uint16Array(N_FFT);
const bitRevSwapB = new Uint16Array(N_FFT);
let bitRevSwapCount = 0;
const cosTable = new Float32Array(N_FFT >> 1);
const sinTable = new Float32Array(N_FFT >> 1);
const negSinTable = new Float32Array(N_FFT >> 1);
const win = new Float32Array(N_FFT);

(function initDspTables() {
  const bits = 9; // log2(512)
  for (let i = 0; i < N_FFT; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    if (r > i) {
      bitRevSwapA[bitRevSwapCount] = i;
      bitRevSwapB[bitRevSwapCount] = r;
      bitRevSwapCount++;
    }
  }
  const half = N_FFT >> 1;
  for (let i = 0; i < half; i++) {
    const angle = (-2 * Math.PI * i) / N_FFT;
    const s = Math.sin(angle);
    cosTable[i] = Math.cos(angle);
    sinTable[i] = s;
    negSinTable[i] = -s;
  }
  // Periodic sqrt(Hann(512)): satisfies COLA = 1.0000 for 50% overlap (hop = 256)
  for (let n = 0; n < N_FFT; n++) {
    win[n] = Math.sqrt(0.5 * (1 - Math.cos((2 * Math.PI * n) / N_FFT)));
  }
})();

const INV_N_FFT = 1 / N_FFT;

// In-place Radix-2 Cooley-Tukey FFT / IFFT (zero allocations, branchless inner butterfly)
function fft512(re, im, inverse) {
  for (let s = 0; s < bitRevSwapCount; s++) {
    const i = bitRevSwapA[s];
    const j = bitRevSwapB[s];
    const tr = re[i];
    re[i] = re[j];
    re[j] = tr;
    const ti = im[i];
    im[i] = im[j];
    im[j] = ti;
  }

  // Stage 1 (size = 2, wr = 1, wi = 0): zero trig table lookups or multiplies
  for (let i = 0; i < N_FFT; i += 2) {
    const l = i + 1;
    const tr = re[l];
    const ti = im[l];
    re[l] = re[i] - tr;
    im[l] = im[i] - ti;
    re[i] += tr;
    im[i] += ti;
  }

  const sinTab = inverse ? negSinTable : sinTable;
  for (let size = 4; size <= N_FFT; size <<= 1) {
    const halfSize = size >> 1;
    const tableStep = N_FFT / size;
    for (let i = 0; i < N_FFT; i += size) {
      let k = 0;
      const limit = i + halfSize;
      for (let j = i; j < limit; j++) {
        const l = j + halfSize;
        const wr = cosTable[k];
        const wi = sinTab[k];
        const rl = re[l];
        const il = im[l];
        const tr = wr * rl - wi * il;
        const ti = wr * il + wi * rl;
        re[l] = re[j] - tr;
        im[l] = im[j] - ti;
        re[j] += tr;
        im[j] += ti;
        k += tableStep;
      }
    }
  }

  if (inverse) {
    for (let i = 0; i < N_FFT; i++) {
      re[i] *= INV_N_FFT;
      im[i] *= INV_N_FFT;
    }
  }
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// Pre-allocated STFT / OLA buffers
const inFrame = new Float32Array(N_FFT);
const fftRe = new Float32Array(N_FFT);
const fftIm = new Float32Array(N_FFT);
const mixData = new Float32Array(BINS * 2);
const olaTail = new Float32Array(HOP);

// GTCRN ONNX session & recurrent caches
let session = null;
let convCache = null;
let traCache = null;
let interCache = null;
let mixTensor = null;

let workletPort = null;
let sabCtrl = null;
let sabInViews = null;
let sabOutF32 = null;
let sabOutSpeech = null;
let sabLoopActive = false;
let sabInRead = 0;
let sabOutWrite = 0;
let sabLastResetGen = 0;
const sabHopScratch = new Float32Array(HOP);
let disposed = false;
let processing = false;
// Fixed 2-slot circular queue (zero per-hop wrapper object allocations and zero Array.shift)
const hopQueueSeq = new Int32Array(MAX_QUEUE);
const hopQueueSamples = new Array(MAX_QUEUE).fill(null);
let hopQueueHead = 0;
let hopQueueCount = 0;
// Transferable buffer recycle pool for MessagePort fallback (zero GC churn per hop)
const workerOutPool = new Array(4).fill(null);
let workerOutPoolCount = 0;
const ortFeeds = { mix: null, conv_cache: null, tra_cache: null, inter_cache: null };
const enhMsg = { type: 'enh', seq: 0, samples: null, speechRatio: 0, nrDb: 0, inferMs: 0 };
const enhTransfer = [null];
let prevSeq = -1;
let postMaskStrength = 0.7; // 0 (fidelity) .. 1 (strong fan/keyboard suppression)

// Telemetry stats (emitted every ~250ms)
let framesProcessed = 0;
let lastStatsTime = 0;
let emaInferMs = 0;
let emaNrDb = 0;
let emaSpeechRatio = 0;
let stateEpoch = 0;

function disposeTensorSafe(t) {
  if (t && typeof t.dispose === 'function') {
    try {
      t.dispose();
    } catch {
      // ignore tensor disposal error
    }
  }
}

function recycleHopBuffer(buf) {
  if (
    buf instanceof Float32Array &&
    buf.length === HOP &&
    buf.byteOffset === 0 &&
    buf.buffer.byteLength === HOP * 4 &&
    workerOutPoolCount < 4
  ) {
    workerOutPool[workerOutPoolCount++] = buf;
  }
}

function clearHopQueue() {
  for (let i = 0; i < MAX_QUEUE; i++) {
    if (hopQueueSamples[i]) {
      recycleHopBuffer(hopQueueSamples[i]);
      hopQueueSamples[i] = null;
    }
  }
  hopQueueHead = 0;
  hopQueueCount = 0;
}

function resetState() {
  stateEpoch += 1;
  inFrame.fill(0);
  olaTail.fill(0);
  clearHopQueue();
  prevSeq = -1;
  disposeTensorSafe(convCache);
  disposeTensorSafe(traCache);
  disposeTensorSafe(interCache);
  disposeTensorSafe(mixTensor);
  convCache = new ort.Tensor('float32', new Float32Array(2 * 1 * 16 * 16 * 33), [2, 1, 16, 16, 33]);
  traCache = new ort.Tensor('float32', new Float32Array(2 * 3 * 1 * 1 * 16), [2, 3, 1, 1, 16]);
  interCache = new ort.Tensor('float32', new Float32Array(2 * 1 * 33 * 16), [2, 1, 33, 16]);
  mixTensor = new ort.Tensor('float32', mixData, [1, BINS, 1, 2]);
}

async function initSession() {
  try {
    const hasWasmSimd =
      typeof WebAssembly !== 'undefined' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(
        new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11])
      );

    ort.env.wasm.wasmPaths = '/vendor/ort/';
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = hasWasmSimd;
    ort.env.wasm.proxy = false;

    session = await ort.InferenceSession.create('/models/gtcrn_simple.onnx', {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });

    resetState();
    lastStatsTime = performance.now();
    self.postMessage({ type: 'ready', simd: hasWasmSimd });

    if (sabCtrl) {
      void runSabLoop();
    } else if (hopQueueCount > 0 && !processing) {
      drainQueue();
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      message: err?.message || String(err),
    });
  }
}

async function processHopSamples(hopSamples, seq, useSab) {
  const t0 = performance.now();

  // Shift input window by 256 samples and copy new hop
  inFrame.copyWithin(0, HOP);
  inFrame.set(hopSamples, HOP);

  // Windowed analysis FFT
  for (let n = 0; n < N_FFT; n++) {
    fftRe[n] = inFrame[n] * win[n];
    fftIm[n] = 0;
  }
  fft512(fftRe, fftIm, false);

  // Pack [1, 257, 1, 2] and compute input spectral energy
  let mixEnergy = 0;
  for (let k = 0; k < BINS; k++) {
    const re = fftRe[k];
    const im = fftIm[k];
    mixData[k << 1] = re;
    mixData[(k << 1) + 1] = im;
    const e = re * re + im * im;
    mixEnergy += k === 0 || k === BINS - 1 ? e : e * 2;
  }

  const runEpoch = stateEpoch;
  const prevConv = convCache;
  const prevTra = traCache;
  const prevInter = interCache;

  // Run GTCRN ONNX inference (reuse single feeds envelope to avoid per-hop object alloc)
  ortFeeds.mix = mixTensor;
  ortFeeds.conv_cache = prevConv;
  ortFeeds.tra_cache = prevTra;
  ortFeeds.inter_cache = prevInter;
  const outputs = await session.run(ortFeeds);

  if (disposed || runEpoch !== stateEpoch) {
    if (!useSab) recycleHopBuffer(hopSamples);
    disposeTensorSafe(outputs.enh);
    disposeTensorSafe(outputs.conv_cache_out);
    disposeTensorSafe(outputs.tra_cache_out);
    disposeTensorSafe(outputs.inter_cache_out);
    return;
  }

  convCache = outputs.conv_cache_out;
  traCache = outputs.tra_cache_out;
  interCache = outputs.inter_cache_out;
  disposeTensorSafe(prevConv);
  disposeTensorSafe(prevTra);
  disposeTensorSafe(prevInter);

  const enhTensor = outputs.enh;
  const enhData = enhTensor.data;

  // Unpack Hermitian-symmetric spectrum, apply voice-safe residual mask refinement,
  // and compute voice-band (150 Hz - 4 kHz) speech ratio so keyboard clicks & fan rumble never false-trigger!
  let enhEnergy = 0;
  let voiceMixE = 0;
  let voiceEnhE = 0;

  // Attenuate DC and sub-62Hz fan rumble cleanly
  fftRe[0] = 0;
  fftIm[0] = 0;
  fftRe[256] = 0;
  fftIm[256] = 0;

  // Voice-safe post-mask: ONLY suppresses bins GTCRN already flagged as noise (mask < 0.30).
  // Voice harmonics (mask >= 0.30) pass 100% UNTOUCHED -> zero timbre/robotic artifacts!
  const pm = postMaskStrength;
  const pmExp = pm * 1.45;
  const pmActive = pm > 0.01;

  for (let k = 1; k < 256; k++) {
    const idx = k << 1;
    const mRe = mixData[idx];
    const mIm = mixData[idx + 1];
    let eRe = enhData[idx];
    let eIm = enhData[idx + 1];

    const mMag2 = mRe * mRe + mIm * mIm;
    const eMag2 = eRe * eRe + eIm * eIm;

    if (pmActive && mMag2 > 1e-12 && eMag2 < mMag2 * 0.1024) {
      // Only compute sqrt + pow on noise-only bins (ratio < 0.32 -> eMag2/mMag2 < 0.1024);
      // all speech harmonics pass untouched without paying sqrt/div cost!
      const norm = Math.sqrt(eMag2 / mMag2) / 0.32; // 0..1
      const extra = norm < 1e-4 ? 0 : Math.pow(norm, pmExp);
      eRe *= extra;
      eIm *= extra;
    }

    // Sub-95Hz extra fan rumble rolloff (k=1..2 = 31Hz, 62Hz; voice fundamentals are >= 95Hz)
    if (k <= 2 && pmActive) {
      const subGain = k === 1 ? 0.15 : 0.45;
      eRe *= subGain;
      eIm *= subGain;
    }

    fftRe[k] = eRe;
    fftIm[k] = eIm;
    fftRe[N_FFT - k] = eRe;
    fftIm[N_FFT - k] = -eIm;

    const finalE = (eRe * eRe + eIm * eIm) * 2;
    enhEnergy += finalE;

    // Bins 5..128 = 156 Hz .. 4000 Hz (core human speech formants; ignores fan <150Hz & keyboard >4kHz)
    if (k >= 5 && k <= 128) {
      voiceMixE += mMag2 * 2;
      voiceEnhE += finalE;
    }
  }
  disposeTensorSafe(enhTensor);

  // Inverse FFT + Overlap-Add synthesis
  // outHop[0..255] corresponds to exact 1-hop algorithmic delay (prevSeq)
  fft512(fftRe, fftIm, true);

  const outSeq = prevSeq;
  prevSeq = seq;

  const inferMs = performance.now() - t0;
  // Sensitive voice-band VAD (triggers even on whispers/soft consonants so speech NEVER cuts!)
  const voiceRms = Math.sqrt(voiceEnhE / (N_FFT * N_FFT));
  const rawRatio = Math.sqrt(voiceEnhE / (voiceMixE + 1e-8));
  const rmsGate = clamp((voiceRms - 0.0004) / 0.003, 0, 1);
  const speechRatio = clamp(rawRatio * rmsGate, 0, 1);
  const nrDb = clamp(10 * Math.log10((mixEnergy + 1e-9) / (enhEnergy + 1e-9)), 0, 45);

  if (useSab && sabCtrl) {
    if (outSeq >= 0) {
      const outRead = Atomics.load(sabCtrl, SAB_OUT_READ);
      if (sabOutWrite - outRead < SAB_SLOTS) {
        const outSlot = sabOutWrite & SAB_MASK;
        const outOff = outSlot * HOP;
        for (let n = 0; n < HOP; n++) {
          sabOutF32[outOff + n] = olaTail[n] + fftRe[n] * win[n];
          olaTail[n] = fftRe[n + HOP] * win[n + HOP];
        }
        sabOutSpeech[outSlot] = speechRatio;
        sabCtrl[SAB_OUT_SEQ_BASE + outSlot] = outSeq;
        sabOutWrite = (sabOutWrite + 1) | 0;
        Atomics.store(sabCtrl, SAB_OUT_WRITE, sabOutWrite);
      } else {
        for (let n = 0; n < HOP; n++) {
          olaTail[n] = fftRe[n + HOP] * win[n + HOP];
        }
      }
    } else {
      for (let n = 0; n < HOP; n++) {
        olaTail[n] = fftRe[n + HOP] * win[n + HOP];
      }
    }
  } else {
    // Reuse transferred input buffer (already copied into inFrame) or pooled output buffer for zero-GC ping-pong!
    let outHop = null;
    if (
      hopSamples instanceof Float32Array &&
      hopSamples.length === HOP &&
      hopSamples.byteOffset === 0 &&
      hopSamples.buffer.byteLength === HOP * 4
    ) {
      outHop = hopSamples;
    } else if (workerOutPoolCount > 0) {
      outHop = workerOutPool[--workerOutPoolCount];
      workerOutPool[workerOutPoolCount] = null;
    } else {
      outHop = new Float32Array(HOP);
    }

    if (workletPort && outSeq >= 0) {
      for (let n = 0; n < HOP; n++) {
        outHop[n] = olaTail[n] + fftRe[n] * win[n];
        olaTail[n] = fftRe[n + HOP] * win[n + HOP];
      }
      enhMsg.seq = outSeq;
      enhMsg.samples = outHop;
      enhMsg.speechRatio = speechRatio;
      enhMsg.nrDb = nrDb;
      enhMsg.inferMs = inferMs;
      enhTransfer[0] = outHop.buffer;
      workletPort.postMessage(enhMsg, enhTransfer);
      enhMsg.samples = null;
      enhTransfer[0] = null;
    } else {
      for (let n = 0; n < HOP; n++) {
        olaTail[n] = fftRe[n + HOP] * win[n + HOP];
      }
      recycleHopBuffer(outHop);
    }
  }

  framesProcessed++;
  emaInferMs = framesProcessed === 1 ? inferMs : emaInferMs * 0.85 + inferMs * 0.15;
  emaNrDb = framesProcessed === 1 ? nrDb : emaNrDb * 0.8 + nrDb * 0.2;
  emaSpeechRatio = framesProcessed === 1 ? speechRatio : emaSpeechRatio * 0.8 + speechRatio * 0.2;

  const now = performance.now();
  if (now - lastStatsTime >= 250) {
    lastStatsTime = now;
    self.postMessage({
      type: 'stats',
      inferMs: Math.round(emaInferMs * 100) / 100,
      nrDb: Math.round(emaNrDb * 10) / 10,
      speechRatio: Math.round(emaSpeechRatio * 1000) / 1000,
      framesProcessed,
    });
  }
}

function attachSab(sab) {
  if (
    !sab ||
    typeof SharedArrayBuffer === 'undefined' ||
    !(sab instanceof SharedArrayBuffer) ||
    sab.byteLength < SAB_MIN_BYTES ||
    typeof Atomics === 'undefined' ||
    typeof Atomics.waitAsync !== 'function'
  ) {
    return;
  }
  sabCtrl = new Int32Array(sab, 0, 16);
  const inF32 = new Float32Array(sab, SAB_IN_F32_OFFSET, SAB_SLOTS * HOP);
  sabInViews = new Array(SAB_SLOTS);
  for (let i = 0; i < SAB_SLOTS; i++) {
    sabInViews[i] = inF32.subarray(i * HOP, (i + 1) * HOP);
  }
  sabOutF32 = new Float32Array(sab, SAB_OUT_F32_OFFSET, SAB_SLOTS * HOP);
  sabOutSpeech = new Float32Array(sab, SAB_OUT_SPEECH_OFFSET, SAB_SLOTS);
  sabInRead = Atomics.load(sabCtrl, SAB_IN_READ);
  sabOutWrite = Atomics.load(sabCtrl, SAB_OUT_WRITE);
  sabLastResetGen = Atomics.load(sabCtrl, SAB_RESET_GEN);
}

async function runSabLoop() {
  if (sabLoopActive || !sabCtrl || !session || disposed) return;
  sabLoopActive = true;
  try {
    // Drop any stale hops accumulated while ONNX session was initializing
    const initWrite = Atomics.load(sabCtrl, SAB_IN_WRITE);
    if (initWrite - sabInRead > MAX_QUEUE) {
      sabInRead = initWrite - MAX_QUEUE;
      Atomics.store(sabCtrl, SAB_IN_READ, sabInRead);
    }

    while (!disposed && sabCtrl) {
      if (Atomics.load(sabCtrl, SAB_DISPOSED) !== 0) break;

      const resetGen = Atomics.load(sabCtrl, SAB_RESET_GEN);
      if (resetGen !== sabLastResetGen) {
        sabLastResetGen = resetGen;
        if (session) resetState();
        sabInRead = Atomics.load(sabCtrl, SAB_IN_WRITE);
        Atomics.store(sabCtrl, SAB_IN_READ, sabInRead);
        continue;
      }

      const inWrite = Atomics.load(sabCtrl, SAB_IN_WRITE);
      if (inWrite === sabInRead) {
        const waitRes = Atomics.waitAsync(sabCtrl, SAB_IN_WRITE, inWrite);
        if (waitRes.async) {
          await waitRes.value;
        }
        continue;
      }

      // Drop oldest frames if backlog exceeds MAX_QUEUE to prevent latency buildup
      if (inWrite - sabInRead > MAX_QUEUE) {
        sabInRead = inWrite - MAX_QUEUE;
      }

      const slot = sabInRead & SAB_MASK;
      sabHopScratch.set(sabInViews[slot]);
      const seq = sabCtrl[SAB_IN_SEQ_BASE + slot];
      sabInRead = (sabInRead + 1) | 0;
      Atomics.store(sabCtrl, SAB_IN_READ, sabInRead);

      postMaskStrength = clamp(Atomics.load(sabCtrl, SAB_POST_MASK_Q16) / 65536, 0, 1);
      await processHopSamples(sabHopScratch, seq, true);
    }
  } catch (err) {
    if (!disposed) {
      self.postMessage({
        type: 'error',
        message: err?.message || String(err),
      });
    }
  } finally {
    sabLoopActive = false;
  }
}

async function drainQueue() {
  if (processing || !session || disposed) return;
  processing = true;
  try {
    while (hopQueueCount > 0 && !disposed) {
      const idx = hopQueueHead;
      const seq = hopQueueSeq[idx];
      const samples = hopQueueSamples[idx];
      hopQueueSamples[idx] = null;
      hopQueueHead = (hopQueueHead + 1) % MAX_QUEUE;
      hopQueueCount--;
      if (samples) {
        await processHopSamples(samples, seq, false);
      }
    }
  } catch (err) {
    if (!disposed) {
      self.postMessage({
        type: 'error',
        message: err?.message || String(err),
      });
    }
  } finally {
    processing = false;
  }
}

function attachWorkletPort(port) {
  if (workletPort) {
    try {
      workletPort.close();
    } catch {
      // ignore
    }
  }
  workletPort = port;
  workletPort.onmessage = (ev) => {
    if (disposed) return;
    const msg = ev.data;
    if (!msg) return;
    if (msg.type === 'postMask' && typeof msg.strength === 'number') {
      postMaskStrength = clamp(msg.strength, 0, 1);
      return;
    }
    if (msg.type === 'reset') {
      if (!sabCtrl && session) resetState();
      return;
    }
    if (msg.type !== 'hop' || !(msg.samples instanceof Float32Array)) return;

    // Drop oldest frames if queue exceeds MAX_QUEUE to prevent latency buildup
    while (hopQueueCount >= MAX_QUEUE) {
      recycleHopBuffer(hopQueueSamples[hopQueueHead]);
      hopQueueSamples[hopQueueHead] = null;
      hopQueueHead = (hopQueueHead + 1) % MAX_QUEUE;
      hopQueueCount--;
    }
    const seq = typeof msg.seq === 'number' ? msg.seq : framesProcessed + hopQueueCount;
    const tail = (hopQueueHead + hopQueueCount) % MAX_QUEUE;
    hopQueueSeq[tail] = seq;
    hopQueueSamples[tail] = msg.samples;
    hopQueueCount++;

    if (session && !processing) {
      drainQueue();
    }
  };
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'init') {
    if (msg.sab) {
      attachSab(msg.sab);
    }
    if (msg.port) {
      attachWorkletPort(msg.port);
    }
    if (!session) {
      initSession();
    } else if (sabCtrl && !sabLoopActive) {
      void runSabLoop();
    }
  } else if (msg.type === 'reset') {
    if (session) {
      resetState();
    }
  } else if (msg.type === 'dispose') {
    disposed = true;
    clearHopQueue();
    workerOutPool.fill(null);
    workerOutPoolCount = 0;
    if (sabCtrl) {
      try {
        Atomics.store(sabCtrl, SAB_DISPOSED, 1);
        if (typeof Atomics.notify === 'function') {
          Atomics.notify(sabCtrl, SAB_IN_WRITE, 1);
        }
      } catch {
        // ignore
      }
      sabCtrl = null;
      sabInViews = null;
      sabOutF32 = null;
      sabOutSpeech = null;
    }
    if (workletPort) {
      try {
        workletPort.close();
      } catch {
        // ignore
      }
      workletPort = null;
    }
    disposeTensorSafe(convCache);
    disposeTensorSafe(traCache);
    disposeTensorSafe(interCache);
    disposeTensorSafe(mixTensor);
    convCache = null;
    traCache = null;
    interCache = null;
    mixTensor = null;
    if (session && typeof session.release === 'function') {
      session.release().catch(() => {});
    }
    session = null;
    self.close();
  }
};
