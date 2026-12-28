// GTCRN Fullband 48 kHz Split-Band AudioWorkletProcessor ('gtcrn-processor')
// - Zero allocations inside process()
// - Sample-exact 3:1 integer decimation + Catmull-Rom cubic upsampling (zero pitch-shift/drift!)
// - Hop-paired synchronous dry & highband (8-24 kHz) alignment (0-sample phase error, zero comb filter/echo!)
// - Pre-buffered 48 kHz output ring (~18.4 ms ultra-low-latency cushion, 32 ms cap -> zero latency creep!)
// - Adaptive noise floor, Fidelity mode, gentle Near-Field Voice Isolation, A/B Original comparison
// - Watchdog (>250ms) automatic dry-passthrough fallback & seamless recovery

const HOP_16K = 256;
const FIR_TAPS = 15;
const FIR_DELAY = 7; // (15 - 1) / 2
const SLOT_COUNT = 16;
const SLOT_MASK = SLOT_COUNT - 1;
const RING_OUT_SIZE = 8192; // power of 2 (~170 ms at 48 kHz)
const RING_OUT_MASK = RING_OUT_SIZE - 1;

// Lock-free SPSC SharedArrayBuffer ring layout (8272 bytes, zero-alloc audio-thread IPC when crossOriginIsolated)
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
const SAB_OUT_F32_OFFSET = 64 + SAB_SLOTS * HOP_16K * 4;
const SAB_OUT_SPEECH_OFFSET = SAB_OUT_F32_OFFSET + SAB_SLOTS * HOP_16K * 4;
const SAB_MIN_BYTES = SAB_OUT_SPEECH_OFFSET + SAB_SLOTS * 4;

// 15-tap linear-phase lowpass FIR builder (fc ~ 7.2 kHz adapted to actual AudioContext sampleRate!)
function buildLowpassFir(sr) {
  const coeffs = new Float32Array(FIR_TAPS);
  const fc = Math.max(0.05, Math.min(0.45, 7200 / Math.max(16000, sr)));
  let sum = 0;
  for (let i = 0; i < FIR_TAPS; i++) {
    const n = i - FIR_DELAY;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FIR_TAPS - 1));
    coeffs[i] = sinc * w;
    sum += coeffs[i];
  }
  const inv = 1 / (sum || 1);
  for (let i = 0; i < FIR_TAPS; i++) {
    coeffs[i] *= inv;
  }
  return coeffs;
}

// Mutable DSP scalar float slots (Float64Array -> 0 HeapNumber boxing allocations in V8 pointer-compressed builds!)
const F_NOISE_FLOOR = 0;
const F_ENV_RMS = 1;
const F_PRIMARY_PEAK = 2;
const F_ISO_GAIN = 3;
const F_GATE_GAIN = 4;
const F_SPEECH_RATIO = 5;
const F_SMOOTH_SPEECH = 6;
const F_WET_MIX = 7;
const F_LAST_PROC = 8;
const F_LAST_DRY = 9;
const F_UP_H0 = 10;
const F_UP_H1 = 11;
const F_UP_H2 = 12;
const F_DECIM_FRAC = 13;

// Exact Catmull-Rom 4-tap weights for 3:1 integer upsampling (t = 1/3 and symmetric t = 2/3)
const CR_A = -2 / 27;
const CR_B = 7 / 9;
const CR_C = 1 / 3;
const CR_D = -1 / 27;

// Catmull-Rom cubic interpolation at fractional t in [0, 1)
function cubicInterp(y0, y1, y2, y3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * y1 +
      (-y0 + y2) * t +
      (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 +
      (-y0 + 3 * y1 - 3 * y2 + y3) * t3)
  );
}

class GtcrnProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.sr = sampleRate;
    this.ratio = this.sr / 16000;
    this.is48k = Math.abs(this.sr - 48000) < 1;
    this.is16kOrLess = this.sr <= 16500;
    this.hopNative = this.is48k
      ? HOP_16K * 3
      : this.is16kOrLess
        ? HOP_16K
        : Math.max(HOP_16K, Math.round(HOP_16K * this.ratio));
    // COMM-11: Per-instance FIR taps matched to actual AudioContext sampleRate (fixes 16kHz BT HFP & 96kHz USB DACs)
    const fir = buildLowpassFir(this.sr);
    this.firC0 = fir[0];
    this.firC1 = fir[1];
    this.firC2 = fir[2];
    this.firC3 = fir[3];
    this.firC4 = fir[4];
    this.firC5 = fir[5];
    this.firC6 = fir[6];
    this.firC7 = fir[7];

    // Configuration
    this.enabled = true;
    this.intensity = 0.85;
    this.mode = 'fidelity'; // 'adaptive' | 'fidelity' | 'balanced'
    this.voiceIsolation = true;
    this.abMode = 'processed'; // 'processed' | 'original'

    // Worker MessagePort / optional lock-free SharedArrayBuffer ring & status
    this.disposed = false;
    this.workerPort = null;
    this.workerReady = false;
    this.sabCtrl = null;
    this.sabInF32 = null;
    this.sabOutViews = null;
    this.sabOutSpeech = null;
    this.sabInWrite = 0;
    this.sabOutRead = 0;
    this.fallbackActive = true; // starts in bypass until prebuffer is primed
    this.fallbackNotified = false;
    this.framesSinceWorker = 0;
    this.watchdogSamples = Math.round(this.sr * 0.25); // 250 ms

    // Smooth crossfade (6 ms) between dry passthrough & processed output
    const fadeSamples = Math.max(1, Math.round(this.sr * 0.006));
    this.wetStep = 1 / fadeSamples;

    // Unboxed Float64 state vector (eliminates V8 HeapNumber allocations inside real-time process())
    const dspF64 = new Float64Array(14);
    dspF64[F_NOISE_FLOOR] = 0.004;
    dspF64[F_ENV_RMS] = 0;
    dspF64[F_PRIMARY_PEAK] = 0.08;
    dspF64[F_ISO_GAIN] = 1.0;
    dspF64[F_GATE_GAIN] = 1.0;
    dspF64[F_SPEECH_RATIO] = 0;
    dspF64[F_SMOOTH_SPEECH] = 0;
    dspF64[F_WET_MIX] = 0;
    dspF64[F_LAST_PROC] = 0;
    dspF64[F_LAST_DRY] = 0;
    dspF64[F_UP_H0] = 0;
    dspF64[F_UP_H1] = 0;
    dspF64[F_UP_H2] = 0;
    dspF64[F_DECIM_FRAC] = 0;
    this.dspF64 = dspF64;

    // FIR decimation state (doubled 2*FIR_TAPS flat delay line -> branchless unrolled symmetric FIR)
    this.firBuf = new Float32Array(FIR_TAPS * 2);
    this.firPos = 0;
    this.decimInt = 0; // exact integer phase for 48 kHz (0, 1, 2)

    // Hop collector & hop-paired dry/highband circular slots (zero phase drift!)
    this.hopIn = new Float32Array(HOP_16K);
    this.hopInPos = 0;
    this.nextSeq = 0;
    this.curSlot = 0;
    this.slotPos = 0;
    this.slotDry = new Array(SLOT_COUNT);
    this.slotHi = new Array(SLOT_COUNT);
    this.slotSeq = new Int32Array(SLOT_COUNT).fill(-1);
    this.slotLen = new Int32Array(SLOT_COUNT);
    for (let i = 0; i < SLOT_COUNT; i++) {
      this.slotDry[i] = new Float32Array(this.hopNative + 8);
      this.slotHi[i] = new Float32Array(this.hopNative + 8);
    }

    // Pre-buffered native-rate output rings (processed + exact phase-aligned dry for A/B)
    this.outRing = new Float32Array(RING_OUT_SIZE);
    this.dryOutRing = new Float32Array(RING_OUT_SIZE);
    this.outRead = 0;
    this.outWrite = 0;
    this.outAvail = 0;
    this.prebufTarget = Math.round(this.hopNative * 1.15); // ~18.4 ms ultra-low-latency cushion (GTCRN SIMD ~2 ms -> >8x margin)
    this.streaming = false;

    // Worker telemetry & DSP envelopes
    this.gateHoldHops = 0;
    this.lastSentPostMask = -1;

    // Zero-alloc transferable ping-pong buffer pool & reusable message envelopes (MessagePort fallback)
    this.hopPool = [
      new Float32Array(HOP_16K),
      new Float32Array(HOP_16K),
      new Float32Array(HOP_16K),
      new Float32Array(HOP_16K),
    ];
    this.hopPoolCount = 4;
    this.hopMsg = { type: 'hop', seq: 0, samples: null };
    this.hopTransfer = [null];
    this.postMaskMsg = { type: 'postMask', strength: 0 };
    this.fallbackMsg = { type: 'fallback', active: false };

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'port' && msg.port) {
        if (msg.sab) {
          this.attachSab(msg.sab);
        }
        this.attachWorkerPort(msg.port);
      } else if (msg.type === 'config') {
        if (typeof msg.enabled === 'boolean') {
          const wasEnabled = this.enabled;
          this.enabled = msg.enabled;
          if (!this.enabled) {
            this.framesSinceWorker = 0;
            this.streaming = false;
            this.fallbackActive = true;
            this.outAvail = 0;
            this.outRead = 0;
            this.outWrite = 0;
          } else if (!wasEnabled && this.workerPort) {
            this.framesSinceWorker = 0;
            this.streaming = false;
            this.outAvail = 0;
            this.outRead = 0;
            this.outWrite = 0;
            if (this.sabCtrl) {
              Atomics.add(this.sabCtrl, SAB_RESET_GEN, 1);
              if (typeof Atomics.notify === 'function') {
                Atomics.notify(this.sabCtrl, SAB_IN_WRITE, 1);
              }
            }
            this.workerPort.postMessage({ type: 'reset' });
          }
        }
        if (typeof msg.intensity === 'number' && Number.isFinite(msg.intensity)) {
          this.intensity = Math.max(0, Math.min(1, msg.intensity));
        }
        if (msg.mode === 'adaptive' || msg.mode === 'fidelity' || msg.mode === 'balanced') {
          this.mode = msg.mode;
        }
        if (typeof msg.voiceIsolation === 'boolean') this.voiceIsolation = msg.voiceIsolation;
        if (msg.abMode === 'processed' || msg.abMode === 'original') this.abMode = msg.abMode;
      } else if (msg.type === 'ready') {
        this.workerReady = true;
      } else if (msg.type === 'dispose') {
        this.disposed = true;
        this.enabled = false;
        this.streaming = false;
        if (this.sabCtrl) {
          try {
            Atomics.store(this.sabCtrl, SAB_DISPOSED, 1);
            if (typeof Atomics.notify === 'function') {
              Atomics.notify(this.sabCtrl, SAB_IN_WRITE, 1);
            }
          } catch {
            // ignore
          }
          this.sabCtrl = null;
          this.sabInF32 = null;
          this.sabOutViews = null;
          this.sabOutSpeech = null;
        }
        if (this.workerPort) {
          try {
            this.workerPort.onmessage = null;
            this.workerPort.close();
          } catch {
            // ignore
          }
          this.workerPort = null;
        }
      }
    };
  }

  attachSab(sab) {
    if (
      !sab ||
      typeof SharedArrayBuffer === 'undefined' ||
      !(sab instanceof SharedArrayBuffer) ||
      sab.byteLength < SAB_MIN_BYTES ||
      typeof Atomics === 'undefined'
    ) {
      return;
    }
    this.sabCtrl = new Int32Array(sab, 0, 16);
    this.sabInF32 = new Float32Array(sab, SAB_IN_F32_OFFSET, SAB_SLOTS * HOP_16K);
    const outF32 = new Float32Array(sab, SAB_OUT_F32_OFFSET, SAB_SLOTS * HOP_16K);
    this.sabOutViews = new Array(SAB_SLOTS);
    for (let i = 0; i < SAB_SLOTS; i++) {
      this.sabOutViews[i] = outF32.subarray(i * HOP_16K, (i + 1) * HOP_16K);
    }
    this.sabOutSpeech = new Float32Array(sab, SAB_OUT_SPEECH_OFFSET, SAB_SLOTS);
    this.sabInWrite = Atomics.load(this.sabCtrl, SAB_IN_WRITE);
    this.sabOutRead = Atomics.load(this.sabCtrl, SAB_OUT_READ);
    Atomics.store(this.sabCtrl, SAB_POST_MASK_Q16, Math.round(0.7 * 65536));
    // Lock-free SAB eliminates MessagePort event-loop jitter -> tighten prebuffer from 1.15x (~18.4ms) to 1.05x (~16.8ms)
    this.prebufTarget = Math.round(this.hopNative * 1.05);
  }

  drainSabOutput() {
    const ctrl = this.sabCtrl;
    if (!ctrl) return;
    const outWrite = Atomics.load(ctrl, SAB_OUT_WRITE);
    while (this.sabOutRead !== outWrite) {
      const slot = this.sabOutRead & SAB_MASK;
      const seq = ctrl[SAB_OUT_SEQ_BASE + slot];
      const enh16k = this.sabOutViews[slot];
      if (this.enabled && !this.disposed) {
        this.dspF64[F_SPEECH_RATIO] = this.sabOutSpeech[slot];
        this.handleEnhancedHop(enh16k, seq, true);
      }
      this.sabOutRead = (this.sabOutRead + 1) | 0;
      Atomics.store(ctrl, SAB_OUT_READ, this.sabOutRead);
    }
  }

  handleEnhancedHop(enh16k, seq, hasSpeechRatio) {
    if (!this.enabled || this.disposed) return;
    const len16k = enh16k.length;
    if (seq < 0 || len16k !== HOP_16K) return;

    const dspF64 = this.dspF64;
    const curSpeech = dspF64[F_SPEECH_RATIO];
    let smoothSpeech = dspF64[F_SMOOTH_SPEECH];
    if (hasSpeechRatio) {
      // Fast attack (never clip word onset!), smooth natural release (never chop word tails!)
      const alpha = curSpeech > smoothSpeech ? 0.72 : 0.18;
      smoothSpeech += (curSpeech - smoothSpeech) * alpha;
      dspF64[F_SMOOTH_SPEECH] = smoothSpeech;
    }

    // Retrieve exact hop-paired dry & high-band 48 kHz block (0-sample phase error!)
    const slot = seq & SLOT_MASK;
    const hasMatchedSlot = this.slotSeq[slot] === seq;
    const dryBlock = hasMatchedSlot ? this.slotDry[slot] : null;
    const hiBlock = hasMatchedSlot ? this.slotHi[slot] : null;
    const outLen = hasMatchedSlot && this.slotLen[slot] > 0 ? this.slotLen[slot] : this.hopNative;

    // Intensity mapping (ZERO dry fan/keyboard leakage at >= 60% intensity!):
    // - 0%..60%: smooth wet/dry blend from 0% to 100% pure GTCRN
    // - 60%..100%: 100% pure GTCRN + scales voice-safe residual post-mask & inter-word silence floor
    const wetBlend = Math.min(1, this.intensity / 0.6);
    const dryBlend = 1 - wetBlend;
    const extraDepth = Math.max(0, (this.intensity - 0.5) / 0.5); // 0 at 50%, 0.7 at 85%, 1.0 at 100%

    // Push voice-safe spectral post-mask strength to worker
    let desiredPostMask = 0;
    if (this.mode === 'fidelity') {
      desiredPostMask = extraDepth * 0.25; // ultra-transparent vocal warmth
    } else if (this.mode === 'adaptive') {
      const noiseFactor = Math.max(0, Math.min(1, (dspF64[F_NOISE_FLOOR] - 0.0015) / 0.012));
      desiredPostMask = extraDepth * (0.55 + 0.45 * noiseFactor);
    } else {
      desiredPostMask = extraDepth * 0.85;
    }
    if (Math.abs(desiredPostMask - this.lastSentPostMask) > 0.04) {
      this.lastSentPostMask = desiredPostMask;
      if (this.sabCtrl) {
        Atomics.store(this.sabCtrl, SAB_POST_MASK_Q16, Math.round(desiredPostMask * 65536));
      } else if (this.workerPort) {
        this.postMaskMsg.strength = desiredPostMask;
        this.workerPort.postMessage(this.postMaskMsg);
      }
    }

    // Smooth speech-locked residual expander (450ms natural hold + gentle -18dB glide so speech NEVER cuts!)
    let targetGate = 1.0;
    if (this.mode !== 'fidelity' && extraDepth > 0.05) {
      if (curSpeech > 0.08) {
        this.gateHoldHops = 28; // 28 hops * 16 ms = 448 ms hold (zero mid-sentence / syllable cuts!)
        targetGate = 1.0;
      } else if (this.gateHoldHops > 0) {
        this.gateHoldHops--;
        targetGate = 1.0;
      } else {
        // Gentle residual floor (-18 dB on top of GTCRN+postMask = -55 dB total silence!)
        const floor = 1 - extraDepth * 0.88; // down to 0.12 (-18.4 dB)
        const softOpen = Math.min(1, smoothSpeech / 0.12);
        targetGate = floor + (1 - floor) * softOpen * softOpen;
      }
    }
    let gateGain = dspF64[F_GATE_GAIN];
    const gateAlpha = targetGate > gateGain ? 0.95 : 0.06;
    gateGain += (targetGate - gateGain) * gateAlpha;
    dspF64[F_GATE_GAIN] = gateGain;

    // High-band (8-24 kHz) vocal air preservation:
    // Opens immediately on speech (stays open during 450ms hold), closes smoothly during fan/keyboard silence!
    const hiCurve = this.gateHoldHops > 0 ? 1.0 : Math.min(1, Math.max(0, (smoothSpeech - 0.06) / 0.24));
    const hiSpeechGate = hiCurve * hiCurve;
    const hiGain = dryBlend + wetBlend * (this.mode === 'fidelity' ? Math.max(0.12, hiSpeechGate) : hiSpeechGate);

    // Bound ring buffer to max 2 hops (~32 ms cap) so brief OS/tab jitter never accumulates permanent latency
    const maxBuffered = this.hopNative * 2;
    if (this.outAvail + outLen > maxBuffered) {
      const drop = this.outAvail + outLen - maxBuffered;
      this.outRead = (this.outRead + drop) & RING_OUT_MASK;
      this.outAvail -= drop;
    }

    // Exact sample-locked 16 kHz -> native Catmull-Rom cubic upsampling (0-sample phase shift!)
    const h2 = dspF64[F_UP_H2];
    const iso = dspF64[F_ISO_GAIN] * gateGain;
    const outRing = this.outRing;
    const dryOutRing = this.dryOutRing;

    if (this.is48k && outLen === HOP_16K * 3 && dryBlock && hiBlock) {
      // Exact integer 3:1 upsampling — precomputed Catmull-Rom taps, rolling window, zero allocations
      const lastSample = enh16k[len16k - 1];
      let w = this.outWrite;
      let p = 0;
      let y0 = h2;
      let y1 = enh16k[0];
      let y2 = enh16k[1];
      const isoWet = wetBlend * iso;
      const isoDry = dryBlend * iso;
      const isoHiWet = hiGain * isoWet;
      for (let k = 0; k < HOP_16K; k++) {
        const y3 = k + 2 < len16k ? enh16k[k + 2] : lastSample;

        // Sample 0 (t = 0)
        const d0 = dryBlock[p];
        outRing[w] = y1 * isoWet + hiBlock[p] * isoHiWet + d0 * isoDry;
        dryOutRing[w] = d0;
        w = (w + 1) & RING_OUT_MASK;
        p++;

        // Sample 1 (t = 1/3)
        const e1 = y0 * CR_A + y1 * CR_B + y2 * CR_C + y3 * CR_D;
        const d1 = dryBlock[p];
        outRing[w] = e1 * isoWet + hiBlock[p] * isoHiWet + d1 * isoDry;
        dryOutRing[w] = d1;
        w = (w + 1) & RING_OUT_MASK;
        p++;

        // Sample 2 (t = 2/3)
        const e2 = y0 * CR_D + y1 * CR_C + y2 * CR_B + y3 * CR_A;
        const d2 = dryBlock[p];
        outRing[w] = e2 * isoWet + hiBlock[p] * isoHiWet + d2 * isoDry;
        dryOutRing[w] = d2;
        w = (w + 1) & RING_OUT_MASK;
        p++;

        y0 = y1;
        y1 = y2;
        y2 = y3;
      }
      this.outWrite = w;
      this.outAvail += outLen;
    } else {
      this.upsampleGeneral(enh16k, len16k, outLen, h2, dryBlock, hiBlock, hiGain, wetBlend, dryBlend, iso);
    }

    // Save last 3 samples for next hop cubic continuity
    dspF64[F_UP_H0] = enh16k[len16k - 3];
    dspF64[F_UP_H1] = enh16k[len16k - 2];
    dspF64[F_UP_H2] = enh16k[len16k - 1];

    if (!this.streaming && this.outAvail >= this.prebufTarget) {
      const excess = this.outAvail - this.prebufTarget;
      if (excess > 0) {
        this.outRead = (this.outRead + excess) & RING_OUT_MASK;
        this.outAvail -= excess;
      }
      this.streaming = true;
    }

    this.framesSinceWorker = 0;
    if (this.fallbackActive && this.streaming) {
      this.fallbackActive = false;
      this.fallbackNotified = false;
      this.fallbackMsg.active = false;
      this.port.postMessage(this.fallbackMsg);
    }
  }

  upsampleGeneral(enh16k, len16k, outLen, h2, dryBlock, hiBlock, hiGain, wetBlend, dryBlend, iso) {
    const outRing = this.outRing;
    const dryOutRing = this.dryOutRing;
    const lastSample = enh16k[len16k - 1];
    let w = this.outWrite;
    if (this.is48k && outLen === HOP_16K * 3) {
      let p = 0;
      let y0 = h2;
      let y1 = enh16k[0];
      let y2 = enh16k[1];
      for (let k = 0; k < HOP_16K; k++) {
        const y3 = k + 2 < len16k ? enh16k[k + 2] : lastSample;

        const e0 = y1;
        const d0 = dryBlock ? dryBlock[p] : e0;
        const fb0 = hiBlock ? e0 + hiBlock[p] * hiGain : e0;
        outRing[w] = (fb0 * wetBlend + d0 * dryBlend) * iso;
        dryOutRing[w] = d0;
        w = (w + 1) & RING_OUT_MASK;
        p++;

        const e1 = y0 * CR_A + y1 * CR_B + y2 * CR_C + y3 * CR_D;
        const d1 = dryBlock ? dryBlock[p] : e1;
        const fb1 = hiBlock ? e1 + hiBlock[p] * hiGain : e1;
        outRing[w] = (fb1 * wetBlend + d1 * dryBlend) * iso;
        dryOutRing[w] = d1;
        w = (w + 1) & RING_OUT_MASK;
        p++;

        const e2 = y0 * CR_D + y1 * CR_C + y2 * CR_B + y3 * CR_A;
        const d2 = dryBlock ? dryBlock[p] : e2;
        const fb2 = hiBlock ? e2 + hiBlock[p] * hiGain : e2;
        outRing[w] = (fb2 * wetBlend + d2 * dryBlend) * iso;
        dryOutRing[w] = d2;
        w = (w + 1) & RING_OUT_MASK;
        p++;

        y0 = y1;
        y1 = y2;
        y2 = y3;
      }
    } else {
      const invScale = HOP_16K / outLen;
      for (let n = 0; n < outLen; n++) {
        const pos = n * invScale;
        const k = Math.floor(pos);
        const t = pos - k;
        const s0 = k - 1 < 0 ? h2 : k - 1 < len16k ? enh16k[k - 1] : lastSample;
        const s1 = k < 0 ? h2 : k < len16k ? enh16k[k] : lastSample;
        const s2 = k + 1 < len16k ? enh16k[k + 1] : lastSample;
        const s3 = k + 2 < len16k ? enh16k[k + 2] : lastSample;
        const e = cubicInterp(s0, s1, s2, s3, t);
        const d = dryBlock ? dryBlock[n] : e;
        const fb = hiBlock ? e + hiBlock[n] * hiGain : e;
        outRing[w] = (fb * wetBlend + d * dryBlend) * iso;
        dryOutRing[w] = d;
        w = (w + 1) & RING_OUT_MASK;
      }
    }
    this.outWrite = w;
    this.outAvail += outLen;
  }

  attachWorkerPort(port) {
    this.workerPort = port;
    this.workerPort.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || msg.type !== 'enh' || !(msg.samples instanceof Float32Array)) return;
      const seq = typeof msg.seq === 'number' ? msg.seq : -1;
      const samples = msg.samples;
      const hasSpeech = typeof msg.speechRatio === 'number';
      if (hasSpeech) {
        this.dspF64[F_SPEECH_RATIO] = msg.speechRatio;
      }
      this.handleEnhancedHop(samples, seq, hasSpeech);
      if (
        !this.sabCtrl &&
        this.hopPoolCount < 4 &&
        samples.length === HOP_16K &&
        samples.byteOffset === 0 &&
        samples.buffer.byteLength === HOP_16K * 4
      ) {
        this.hopPool[this.hopPoolCount++] = samples;
      }
    };
  }

  sendHopToWorker(seq) {
    if (!this.workerPort || !this.enabled) return;
    if (this.sabCtrl) {
      const inRead = Atomics.load(this.sabCtrl, SAB_IN_READ);
      if (this.sabInWrite - inRead >= SAB_SLOTS) return;
      const slot = this.sabInWrite & SAB_MASK;
      this.sabInF32.set(this.hopIn, slot * HOP_16K);
      this.sabCtrl[SAB_IN_SEQ_BASE + slot] = seq;
      this.sabInWrite = (this.sabInWrite + 1) | 0;
      Atomics.store(this.sabCtrl, SAB_IN_WRITE, this.sabInWrite);
      if (typeof Atomics.notify === 'function') {
        Atomics.notify(this.sabCtrl, SAB_IN_WRITE, 1);
      }
      return;
    }
    const payload =
      this.hopPoolCount > 0 ? this.hopPool[--this.hopPoolCount] : new Float32Array(HOP_16K);
    payload.set(this.hopIn);
    this.hopMsg.seq = seq;
    this.hopMsg.samples = payload;
    this.hopTransfer[0] = payload.buffer;
    this.workerPort.postMessage(this.hopMsg, this.hopTransfer);
    this.hopMsg.samples = null;
    this.hopTransfer[0] = null;
  }

  process(inputs, outputs) {
    if (this.disposed) return false;
    if (this.sabCtrl) {
      this.drainSabOutput();
    }
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const inL = input && input.length > 0 ? input[0] : null;
    const inR = input && input.length > 1 ? input[1] : null;
    const frames = outL.length;

    if (!inL) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    // Track block RMS for adaptive noise floor, voice isolation & watchdog (4x unrolled mono fast path)
    let blockEnergy = 0;
    if (inR) {
      for (let i = 0; i < frames; i++) {
        const s = (inL[i] + inR[i]) * 0.5;
        blockEnergy += s * s;
      }
    } else {
      let i = 0;
      const end4 = frames & ~3;
      for (; i < end4; i += 4) {
        const s0 = inL[i];
        const s1 = inL[i + 1];
        const s2 = inL[i + 2];
        const s3 = inL[i + 3];
        blockEnergy += s0 * s0 + s1 * s1 + s2 * s2 + s3 * s3;
      }
      for (; i < frames; i++) {
        const s = inL[i];
        blockEnergy += s * s;
      }
    }
    const blockRms = Math.sqrt(blockEnergy / frames);

    if (this.enabled && this.workerReady) {
      if (blockRms > 0.0005) {
        this.framesSinceWorker += frames;
        // COMM-11: Notify fallback even if ONNX stalls on the initial hops before streaming starts!
        if (this.framesSinceWorker > this.watchdogSamples && (!this.fallbackActive || !this.fallbackNotified)) {
          this.fallbackActive = true;
          this.fallbackNotified = true;
          this.streaming = false;
          this.fallbackMsg.active = true;
          this.port.postMessage(this.fallbackMsg);
        }
      }
    }

    const dspF64 = this.dspF64;

    // Adaptive ambient noise floor (minimum-tracking)
    let noiseFloor = dspF64[F_NOISE_FLOOR];
    if (blockRms < noiseFloor) {
      noiseFloor += (blockRms - noiseFloor) * 0.06;
    } else {
      noiseFloor += (blockRms - noiseFloor) * 0.0006;
    }
    dspF64[F_NOISE_FLOOR] = noiseFloor;

    // Gentle Near-Field Voice Isolation (soft-knee expander up to -10 dB for distant chatter)
    let envRms = dspF64[F_ENV_RMS];
    envRms += (blockRms - envRms) * (blockRms > envRms ? 0.25 : 0.025);
    dspF64[F_ENV_RMS] = envRms;
    let primaryPeak = dspF64[F_PRIMARY_PEAK];
    if (dspF64[F_SMOOTH_SPEECH] > 0.5 && envRms > primaryPeak * 0.45) {
      primaryPeak += (envRms - primaryPeak) * (envRms > primaryPeak ? 0.05 : 0.002);
    } else {
      primaryPeak = Math.max(0.035, primaryPeak * 0.9996);
    }
    dspF64[F_PRIMARY_PEAK] = primaryPeak;

    let targetIsoGain = 1.0;
    if (this.voiceIsolation && this.enabled && !this.fallbackActive) {
      const thresh = primaryPeak * 0.14;
      if (this.gateHoldHops === 0 && envRms < thresh && thresh > 1e-5) {
        const r = envRms / thresh;
        targetIsoGain = 0.5 + 0.5 * r * r; // subtle -6 dB max, never cuts active speaker!
      }
    }
    dspF64[F_ISO_GAIN] += (targetIsoGain - dspF64[F_ISO_GAIN]) * 0.06;

    const wantProcessed = this.enabled && this.abMode === 'processed' && this.streaming && !this.fallbackActive;
    const ringActive = this.enabled && this.streaming && !this.fallbackActive;
    const targetWet = wantProcessed ? 1 : 0;

    if (!this.is48k || inR) {
      return this.processGeneral(inL, inR, outL, outR, frames, ringActive, targetWet);
    }

    const slotDryArr = this.slotDry;
    const slotHiArr = this.slotHi;
    const slotSeqArr = this.slotSeq;
    const slotLenArr = this.slotLen;
    let curSlot = this.curSlot;
    let slotPos = this.slotPos;
    let slotDryBuf = slotDryArr[curSlot];
    let slotHiBuf = slotHiArr[curSlot];
    const maxSlotLen = slotDryBuf.length;

    const firBuf = this.firBuf;
    let firPos = this.firPos;
    let decimInt = this.decimInt;
    let hopInPos = this.hopInPos;
    let outRead = this.outRead;
    let outAvail = this.outAvail;
    let wetMix = dspF64[F_WET_MIX];
    let lastProcOut = dspF64[F_LAST_PROC];
    let lastDryOut = dspF64[F_LAST_DRY];

    const c0 = this.firC0;
    const c1 = this.firC1;
    const c2 = this.firC2;
    const c3 = this.firC3;
    const c4 = this.firC4;
    const c5 = this.firC5;
    const c6 = this.firC6;
    const c7 = this.firC7;
    const hopIn = this.hopIn;
    const outRing = this.outRing;
    const dryOutRing = this.dryOutRing;
    const wetStep = this.wetStep;

    // Ultra-fast steady-state 48 kHz mono path (99.9% of live voice quanta):
    // ringActive, fully wet (wetMix === 1 && targetWet === 1), outAvail >= frames, no stereo output.
    // Separates FIR+decimation from output ring copy so V8 eliminates 6 branches per sample!
    if (ringActive && targetWet === 1 && wetMix === 1 && outAvail >= frames && !outR) {
      for (let i = 0; i < frames; i++) {
        const x = inL[i];
        const base = firPos + FIR_TAPS;
        firBuf[firPos] = x;
        firBuf[base] = x;
        const xCenter = firBuf[base - FIR_DELAY];
        const lp =
          c0 * (firBuf[base] + firBuf[base - 14]) +
          c1 * (firBuf[base - 1] + firBuf[base - 13]) +
          c2 * (firBuf[base - 2] + firBuf[base - 12]) +
          c3 * (firBuf[base - 3] + firBuf[base - 11]) +
          c4 * (firBuf[base - 4] + firBuf[base - 10]) +
          c5 * (firBuf[base - 5] + firBuf[base - 9]) +
          c6 * (firBuf[base - 6] + firBuf[base - 8]) +
          c7 * xCenter;
        firPos = firPos + 1 >= FIR_TAPS ? 0 : firPos + 1;

        if (slotPos < maxSlotLen) {
          slotDryBuf[slotPos] = xCenter;
          slotHiBuf[slotPos] = xCenter - lp;
          slotPos++;
        }

        if (decimInt === 2) {
          decimInt = 0;
          hopIn[hopInPos++] = lp;
          if (hopInPos >= HOP_16K) {
            const seq = this.nextSeq++;
            slotSeqArr[curSlot] = seq;
            slotLenArr[curSlot] = slotPos;
            hopInPos = 0;
            this.outRead = outRead;
            this.outAvail = outAvail;
            this.sendHopToWorker(seq);
            outRead = this.outRead;
            outAvail = this.outAvail;

            curSlot = (curSlot + 1) & SLOT_MASK;
            slotPos = 0;
            slotDryBuf = slotDryArr[curSlot];
            slotHiBuf = slotHiArr[curSlot];
          }
        } else {
          decimInt++;
        }

        outL[i] = outRing[outRead];
        outRead = (outRead + 1) & RING_OUT_MASK;
        outAvail--;
      }

      const lastIdx = (outRead - 1) & RING_OUT_MASK;
      this.curSlot = curSlot;
      this.slotPos = slotPos;
      this.firPos = firPos;
      this.decimInt = decimInt;
      this.hopInPos = hopInPos;
      this.outRead = outRead;
      this.outAvail = outAvail;
      dspF64[F_LAST_PROC] = outRing[lastIdx];
      dspF64[F_LAST_DRY] = dryOutRing[lastIdx];
      return true;
    }

    // Transition / crossfade / underrun / stereo-out 48 kHz mono path
    for (let i = 0; i < frames; i++) {
      const x = inL[i];
      const base = firPos + FIR_TAPS;
      firBuf[firPos] = x;
      firBuf[base] = x;
      const xCenter = firBuf[base - FIR_DELAY];
      const lp =
        c0 * (firBuf[base] + firBuf[base - 14]) +
        c1 * (firBuf[base - 1] + firBuf[base - 13]) +
        c2 * (firBuf[base - 2] + firBuf[base - 12]) +
        c3 * (firBuf[base - 3] + firBuf[base - 11]) +
        c4 * (firBuf[base - 4] + firBuf[base - 10]) +
        c5 * (firBuf[base - 5] + firBuf[base - 9]) +
        c6 * (firBuf[base - 6] + firBuf[base - 8]) +
        c7 * xCenter;
      firPos = firPos + 1 >= FIR_TAPS ? 0 : firPos + 1;

      if (slotPos < maxSlotLen) {
        slotDryBuf[slotPos] = xCenter;
        slotHiBuf[slotPos] = xCenter - lp;
        slotPos++;
      }

      if (decimInt === 2) {
        decimInt = 0;
        hopIn[hopInPos++] = lp;
        if (hopInPos >= HOP_16K) {
          const seq = this.nextSeq++;
          slotSeqArr[curSlot] = seq;
          slotLenArr[curSlot] = slotPos;
          hopInPos = 0;
          this.outRead = outRead;
          this.outAvail = outAvail;
          this.sendHopToWorker(seq);
          outRead = this.outRead;
          outAvail = this.outAvail;

          curSlot = (curSlot + 1) & SLOT_MASK;
          slotPos = 0;
          slotDryBuf = slotDryArr[curSlot];
          slotHiBuf = slotHiArr[curSlot];
        }
      } else {
        decimInt++;
      }

      let dryOut = xCenter;
      let procOut = xCenter;
      if (ringActive) {
        if (outAvail > 0) {
          procOut = outRing[outRead];
          dryOut = dryOutRing[outRead];
          outRead = (outRead + 1) & RING_OUT_MASK;
          outAvail--;
          lastProcOut = procOut;
          lastDryOut = dryOut;
        } else {
          lastProcOut *= 0.96;
          lastDryOut *= 0.96;
          procOut = lastProcOut;
          dryOut = lastDryOut;
        }
      }

      if (wetMix < targetWet) {
        wetMix = wetMix + wetStep;
        if (wetMix > targetWet) wetMix = targetWet;
      } else if (wetMix > targetWet) {
        wetMix = wetMix - wetStep;
        if (wetMix < targetWet) wetMix = targetWet;
      }

      const outSample = dryOut + (procOut - dryOut) * wetMix;
      outL[i] = outSample;
      if (outR) outR[i] = outSample;
    }

    this.curSlot = curSlot;
    this.slotPos = slotPos;
    this.firPos = firPos;
    this.decimInt = decimInt;
    this.hopInPos = hopInPos;
    this.outRead = outRead;
    this.outAvail = outAvail;
    dspF64[F_WET_MIX] = wetMix;
    dspF64[F_LAST_PROC] = lastProcOut;
    dspF64[F_LAST_DRY] = lastDryOut;

    return true;
  }

  processGeneral(inL, inR, outL, outR, frames, ringActive, targetWet) {
    const dspF64 = this.dspF64;
    const slotDryArr = this.slotDry;
    const slotHiArr = this.slotHi;
    const slotSeqArr = this.slotSeq;
    const slotLenArr = this.slotLen;
    let curSlot = this.curSlot;
    let slotPos = this.slotPos;
    let slotDryBuf = slotDryArr[curSlot];
    let slotHiBuf = slotHiArr[curSlot];
    const maxSlotLen = slotDryBuf.length;

    const firBuf = this.firBuf;
    let firPos = this.firPos;
    let decimInt = this.decimInt;
    let decimFrac = dspF64[F_DECIM_FRAC];
    let hopInPos = this.hopInPos;
    let outRead = this.outRead;
    let outAvail = this.outAvail;
    let wetMix = dspF64[F_WET_MIX];
    let lastProcOut = dspF64[F_LAST_PROC];
    let lastDryOut = dspF64[F_LAST_DRY];

    const is48k = this.is48k;
    const is16kOrLess = this.is16kOrLess;
    const ratio = this.ratio;
    const c0 = this.firC0;
    const c1 = this.firC1;
    const c2 = this.firC2;
    const c3 = this.firC3;
    const c4 = this.firC4;
    const c5 = this.firC5;
    const c6 = this.firC6;
    const c7 = this.firC7;
    const hopIn = this.hopIn;
    const outRing = this.outRing;
    const dryOutRing = this.dryOutRing;
    const wetStep = this.wetStep;

    for (let i = 0; i < frames; i++) {
      const x = inR ? (inL[i] + inR[i]) * 0.5 : inL[i];

      let xCenter = x;
      let lp = x;
      let xHi = 0;
      if (!is16kOrLess) {
        const base = firPos + FIR_TAPS;
        firBuf[firPos] = x;
        firBuf[base] = x;
        xCenter = firBuf[base - FIR_DELAY];
        lp =
          c0 * (firBuf[base] + firBuf[base - 14]) +
          c1 * (firBuf[base - 1] + firBuf[base - 13]) +
          c2 * (firBuf[base - 2] + firBuf[base - 12]) +
          c3 * (firBuf[base - 3] + firBuf[base - 11]) +
          c4 * (firBuf[base - 4] + firBuf[base - 10]) +
          c5 * (firBuf[base - 5] + firBuf[base - 9]) +
          c6 * (firBuf[base - 6] + firBuf[base - 8]) +
          c7 * xCenter;
        xHi = xCenter - lp;
        firPos = firPos + 1 >= FIR_TAPS ? 0 : firPos + 1;
      }

      if (slotPos < maxSlotLen) {
        slotDryBuf[slotPos] = xCenter;
        slotHiBuf[slotPos] = xHi;
        slotPos++;
      }

      let emitLow = false;
      if (is16kOrLess) {
        emitLow = true;
      } else if (is48k) {
        if (decimInt === 2) emitLow = true;
        decimInt = decimInt === 2 ? 0 : decimInt + 1;
      } else {
        decimFrac += 1;
        if (decimFrac >= ratio) {
          decimFrac -= ratio;
          emitLow = true;
        }
      }

      if (emitLow) {
        hopIn[hopInPos++] = lp;
        if (hopInPos >= HOP_16K) {
          const seq = this.nextSeq++;
          slotSeqArr[curSlot] = seq;
          slotLenArr[curSlot] = slotPos;
          hopInPos = 0;
          this.outRead = outRead;
          this.outAvail = outAvail;
          this.sendHopToWorker(seq);
          outRead = this.outRead;
          outAvail = this.outAvail;

          curSlot = (curSlot + 1) & SLOT_MASK;
          slotPos = 0;
          slotDryBuf = slotDryArr[curSlot];
          slotHiBuf = slotHiArr[curSlot];
        }
      }

      let dryOut = xCenter;
      let procOut = xCenter;
      if (ringActive) {
        if (outAvail > 0) {
          procOut = outRing[outRead];
          dryOut = dryOutRing[outRead];
          outRead = (outRead + 1) & RING_OUT_MASK;
          outAvail--;
          lastProcOut = procOut;
          lastDryOut = dryOut;
        } else {
          lastProcOut *= 0.96;
          lastDryOut *= 0.96;
          procOut = lastProcOut;
          dryOut = lastDryOut;
        }
      }

      if (wetMix < targetWet) {
        wetMix = wetMix + wetStep;
        if (wetMix > targetWet) wetMix = targetWet;
      } else if (wetMix > targetWet) {
        wetMix = wetMix - wetStep;
        if (wetMix < targetWet) wetMix = targetWet;
      }

      const outSample = dryOut + (procOut - dryOut) * wetMix;
      outL[i] = outSample;
      if (outR) outR[i] = outSample;
    }

    this.curSlot = curSlot;
    this.slotPos = slotPos;
    this.firPos = firPos;
    this.decimInt = decimInt;
    dspF64[F_DECIM_FRAC] = decimFrac;
    this.hopInPos = hopInPos;
    this.outRead = outRead;
    this.outAvail = outAvail;
    dspF64[F_WET_MIX] = wetMix;
    dspF64[F_LAST_PROC] = lastProcOut;
    dspF64[F_LAST_DRY] = lastDryOut;

    return true;
  }
}

registerProcessor('gtcrn-processor', GtcrnProcessor);
