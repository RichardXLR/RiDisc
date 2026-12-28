// RiDisc Ultralight Audio DSP Kernel (Rust -> WebAssembly, zero external dependencies)
// - Optional WebAssembly SIMD128 (`f32x4`) acceleration with automatic scalar parity fallback
// - Reusable zero-copy linear memory buffers for RMS/Peak metering, Voice Activity Detection (VAD),
//   C1-continuous soft-knee limiting, fast waveform peak extraction, and Voice Studio EQ/Compressor.

use core::cell::UnsafeCell;

pub const MAX_SAMPLES: usize = 4096;
pub const WASM_ABI_VERSION: u32 = 1;

#[repr(align(16))]
struct AlignedBuffer(UnsafeCell<[f32; MAX_SAMPLES]>);

// WebAssembly linear memory (wasm32-unknown-unknown without atomics) is single-threaded.
unsafe impl Sync for AlignedBuffer {}

static PCM_BUF: AlignedBuffer = AlignedBuffer(UnsafeCell::new([0.0; MAX_SAMPLES]));
static OUT_BUF: AlignedBuffer = AlignedBuffer(UnsafeCell::new([0.0; MAX_SAMPLES]));

#[repr(align(16))]
struct VoiceDspState {
    lp_state: f32,
    hp_state: f32,
    hp_prev_x: f32,
    env: f32,
}

struct StateCell(UnsafeCell<VoiceDspState>);
unsafe impl Sync for StateCell {}

static VOICE_STATE: StateCell = StateCell(UnsafeCell::new(VoiceDspState {
    lp_state: 0.0,
    hp_state: 0.0,
    hp_prev_x: 0.0,
    env: 0.0,
}));

#[inline]
unsafe fn pcm_slice<'a>(len: usize) -> &'a [f32] {
    let n = len.min(MAX_SAMPLES);
    core::slice::from_raw_parts((*PCM_BUF.0.get()).as_ptr(), n)
}

#[inline]
unsafe fn out_slice_mut<'a>(len: usize) -> &'a mut [f32] {
    let n = len.min(MAX_SAMPLES);
    core::slice::from_raw_parts_mut((*OUT_BUF.0.get()).as_mut_ptr(), n)
}

#[no_mangle]
pub extern "C" fn wasm_abi_version() -> u32 {
    WASM_ABI_VERSION
}

#[no_mangle]
pub extern "C" fn has_simd128() -> u32 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        1
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        0
    }
}

#[no_mangle]
pub extern "C" fn get_buffer_capacity() -> u32 {
    MAX_SAMPLES as u32
}

#[no_mangle]
pub extern "C" fn get_pcm_ptr() -> *mut f32 {
    unsafe { (*PCM_BUF.0.get()).as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn get_out_ptr() -> *mut f32 {
    unsafe { (*OUT_BUF.0.get()).as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn reset_voice_dsp_state() {
    unsafe {
        let st = &mut *VOICE_STATE.0.get();
        st.lp_state = 0.0;
        st.hp_state = 0.0;
        st.hp_prev_x = 0.0;
        st.env = 0.0;
    }
}

#[inline]
fn compute_sum_sq_and_peak(samples: &[f32]) -> (f32, f32) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let mut i = 0usize;
        let len = samples.len();
        let mut sum_v = f32x4_splat(0.0);
        let mut peak_v = f32x4_splat(0.0);
        let zero_v = f32x4_splat(0.0);
        let inf_v = f32x4_splat(f32::INFINITY);

        while i + 4 <= len {
            let v = unsafe { v128_load(samples.as_ptr().add(i) as *const v128) };
            let abs_v = f32x4_abs(v);
            // Finite mask: abs(v) < +inf (false for NaN and +/-Inf)
            let finite_mask = f32x4_lt(abs_v, inf_v);
            let clean_abs = v128_bitselect(abs_v, zero_v, finite_mask);
            sum_v = f32x4_add(sum_v, f32x4_mul(clean_abs, clean_abs));
            peak_v = f32x4_max(peak_v, clean_abs);
            i += 4;
        }

        let mut sum_sq = f32x4_extract_lane::<0>(sum_v)
            + f32x4_extract_lane::<1>(sum_v)
            + f32x4_extract_lane::<2>(sum_v)
            + f32x4_extract_lane::<3>(sum_v);
        let mut peak = f32x4_extract_lane::<0>(peak_v)
            .max(f32x4_extract_lane::<1>(peak_v))
            .max(f32x4_extract_lane::<2>(peak_v))
            .max(f32x4_extract_lane::<3>(peak_v));

        while i < len {
            let s = samples[i];
            if s.is_finite() {
                let a = s.abs();
                if a > peak {
                    peak = a;
                }
                sum_sq += s * s;
            }
            i += 1;
        }
        (sum_sq, peak)
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        let mut sum_sq: f32 = 0.0;
        let mut peak: f32 = 0.0;
        for &s in samples {
            if s.is_finite() {
                let a = s.abs();
                if a > peak {
                    peak = a;
                }
                sum_sq += s * s;
            }
        }
        (sum_sq, peak)
    }
}

/// Computes RMS and absolute peak over `PCM_BUF[0..len]`.
/// Writes `[rms, peak]` to `OUT_BUF[0..2]` and returns `rms`.
#[no_mangle]
pub extern "C" fn compute_rms_peak(len: usize) -> f32 {
    let n = len.min(MAX_SAMPLES);
    if n == 0 {
        unsafe {
            let out = out_slice_mut(2);
            out[0] = 0.0;
            out[1] = 0.0;
        }
        return 0.0;
    }

    let samples = unsafe { pcm_slice(n) };
    let (sum_sq, peak) = compute_sum_sq_and_peak(samples);

    let rms = (sum_sq / (n as f32)).sqrt();
    unsafe {
        let out = out_slice_mut(2);
        out[0] = rms;
        out[1] = peak;
    }
    rms
}

/// Computes a smooth Voice Activity Detection score in `[0.0, 1.0]` over `PCM_BUF[0..len]`
/// using RMS SNR above `noise_floor` weighted by zero-crossing rate speech plausibility.
/// Writes `[score, rms, zcr, snr]` to `OUT_BUF[0..4]` and returns `score`.
#[no_mangle]
pub extern "C" fn compute_vad_score(len: usize, noise_floor: f32) -> f32 {
    let n = len.min(MAX_SAMPLES);
    if n == 0 {
        unsafe {
            let out = out_slice_mut(4);
            out[0] = 0.0;
            out[1] = 0.0;
            out[2] = 0.0;
            out[3] = 0.0;
        }
        return 0.0;
    }

    let samples = unsafe { pcm_slice(n) };
    let (sum_sq, _) = compute_sum_sq_and_peak(samples);
    let mut crossings: u32 = 0;
    let mut prev_pos = samples[0] >= 0.0;

    for (idx, &raw) in samples.iter().enumerate() {
        let s = if raw.is_finite() { raw } else { 0.0 };
        if idx > 0 {
            let cur_pos = s >= 0.0;
            if cur_pos != prev_pos {
                crossings += 1;
                prev_pos = cur_pos;
            }
        }
    }

    let rms = (sum_sq / (n as f32)).sqrt();
    let zcr = if n > 1 {
        (crossings as f32) / ((n - 1) as f32)
    } else {
        0.0
    };
    let floor = if noise_floor.is_finite() && noise_floor > 1e-6 {
        noise_floor
    } else {
        0.004
    };
    let snr = rms / floor;

    // Smooth linear-ramp SNR score: 0 at SNR <= 1.0, saturating at 1.0 around SNR >= 5.0
    let energy_score = ((snr - 1.0) * 0.25).clamp(0.0, 1.0);

    // Speech typically falls in ZCR 0.005..0.45; broadband hiss (> 0.55) or DC drift (< 0.003) is attenuated
    let zcr_weight = if zcr > 0.55 {
        0.65
    } else if zcr < 0.003 && rms < 0.05 {
        0.5
    } else {
        1.0
    };

    let score = (energy_score * zcr_weight).clamp(0.0, 1.0);
    unsafe {
        let out = out_slice_mut(4);
        out[0] = score;
        out[1] = rms;
        out[2] = zcr;
        out[3] = snr;
    }
    score
}

/// Applies input gain and a C1-continuous soft-knee rational limiter to `PCM_BUF[0..len]`,
/// writing bounded output strictly within `[-ceiling, +ceiling]` into `OUT_BUF[0..len]`.
#[no_mangle]
pub extern "C" fn apply_soft_limiter(len: usize, gain: f32, ceiling: f32) {
    let n = len.min(MAX_SAMPLES);
    if n == 0 {
        return;
    }

    let g = if gain.is_finite() && gain >= 0.0 {
        gain.min(8.0)
    } else {
        1.0
    };
    let ceil = if ceiling.is_finite() && ceiling > 0.05 {
        ceiling.min(1.0)
    } else {
        0.98
    };
    let knee = ceil * 0.75;
    let headroom = ceil - knee;

    let samples = unsafe { pcm_slice(n) };
    let out = unsafe { out_slice_mut(n) };

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let mut i = 0usize;
        let g_v = f32x4_splat(g);
        let knee_v = f32x4_splat(knee);
        let head_v = f32x4_splat(headroom);
        let zero_v = f32x4_splat(0.0);
        let inf_v = f32x4_splat(f32::INFINITY);
        let sign_mask = u32x4_splat(0x8000_0000);

        while i + 4 <= n {
            let raw = unsafe { v128_load(samples.as_ptr().add(i) as *const v128) };
            let finite_mask = f32x4_lt(f32x4_abs(raw), inf_v);
            let clean = v128_bitselect(raw, zero_v, finite_mask);
            let x = f32x4_mul(clean, g_v);
            let ax = f32x4_abs(x);
            let excess = f32x4_max(zero_v, f32x4_sub(ax, knee_v));
            let compressed = f32x4_add(
                knee_v,
                f32x4_mul(head_v, f32x4_div(excess, f32x4_add(excess, head_v))),
            );
            let signed_comp = v128_or(compressed, v128_and(x, sign_mask));
            let over_knee = f32x4_gt(ax, knee_v);
            let res = v128_bitselect(signed_comp, x, over_knee);
            unsafe { v128_store(out.as_mut_ptr().add(i) as *mut v128, res) };
            i += 4;
        }

        while i < n {
            let raw = samples[i];
            let x = if raw.is_finite() { raw * g } else { 0.0 };
            let ax = x.abs();
            out[i] = if ax <= knee {
                x
            } else {
                let excess = ax - knee;
                let mag = knee + headroom * (excess / (excess + headroom));
                if x < 0.0 { -mag } else { mag }
            };
            i += 1;
        }
        return;
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        for (dst, &raw) in out.iter_mut().zip(samples.iter()) {
            let x = if raw.is_finite() { raw * g } else { 0.0 };
            let ax = x.abs();
            *dst = if ax <= knee {
                x
            } else {
                let excess = ax - knee;
                let mag = knee + headroom * (excess / (excess + headroom));
                if x < 0.0 {
                    -mag
                } else {
                    mag
                }
            };
        }
    }
}

/// Extracts `bars` (clamped 4..=64) normalized waveform peak bars in `[8.0, 100.0]`
/// from `PCM_BUF[0..len]` into `OUT_BUF[0..bars]`, returning the number of bars written.
#[no_mangle]
pub extern "C" fn extract_waveform_peaks(len: usize, bars: usize) -> u32 {
    let n = len.min(MAX_SAMPLES);
    let b = bars.clamp(4, 64);
    let out = unsafe { out_slice_mut(b) };
    if n == 0 {
        for slot in out.iter_mut() {
            *slot = 12.0;
        }
        return b as u32;
    }

    let samples = unsafe { pcm_slice(n) };
    let mut max_peak: f32 = 0.001;
    let step = (n / b).max(1);

    for idx in 0..b {
        let start = (idx * step).min(n - 1);
        let end = if idx + 1 == b { n } else { (start + step).min(n) };
        let (_, peak) = compute_sum_sq_and_peak(&samples[start..end]);
        out[idx] = peak;
        if peak > max_peak {
            max_peak = peak;
        }
    }

    let inv = 100.0 / max_peak;
    for slot in out.iter_mut() {
        *slot = (*slot * inv).clamp(8.0, 100.0);
    }
    b as u32
}

/// Zero-allocation Voice Studio 2-band EQ (warmth low shelf + vocal presence) +
/// smooth RMS/peak envelope compressor + soft-knee brickwall limiter.
/// Reads `PCM_BUF[0..len]` and writes bounded samples into `OUT_BUF[0..len]`.
#[no_mangle]
pub extern "C" fn apply_voice_eq_compressor(
    len: usize,
    low_gain: f32,
    presence_gain: f32,
    comp_thresh: f32,
    comp_ratio: f32,
    ceiling: f32,
) {
    let n = len.min(MAX_SAMPLES);
    if n == 0 {
        return;
    }

    let low_g = if low_gain.is_finite() { low_gain.clamp(0.25, 2.5) } else { 1.0 };
    let pres_g = if presence_gain.is_finite() { presence_gain.clamp(0.25, 2.5) } else { 1.0 };
    let thresh = if comp_thresh.is_finite() { comp_thresh.clamp(0.05, 0.9) } else { 0.35 };
    let ratio = if comp_ratio.is_finite() { comp_ratio.clamp(1.0, 12.0) } else { 3.0 };
    let ceil = if ceiling.is_finite() && ceiling > 0.05 { ceiling.min(1.0) } else { 0.96 };
    let knee = ceil * 0.78;
    let headroom = ceil - knee;

    // 1-pole crossover coefficients tuned for 48 kHz speech (~220 Hz warmth, ~2.8 kHz presence)
    const LP_ALPHA: f32 = 0.028;
    const HP_ALPHA: f32 = 0.74;
    const ATK: f32 = 0.18;
    const REL: f32 = 0.008;

    let samples = unsafe { pcm_slice(n) };
    let out = unsafe { out_slice_mut(n) };
    let st = unsafe { &mut *VOICE_STATE.0.get() };

    let mut lp = st.lp_state;
    let mut hp = st.hp_state;
    let mut hp_prev = st.hp_prev_x;
    let mut env = st.env;
    let inv_ratio = 1.0 / ratio;

    for (dst, &raw) in out.iter_mut().zip(samples.iter()) {
        let x = if raw.is_finite() { raw } else { 0.0 };

        // Low shelf + high-presence split
        lp += (x - lp) * LP_ALPHA;
        hp = HP_ALPHA * (hp + x - hp_prev);
        hp_prev = x;

        let shaped = x + lp * (low_g - 1.0) + hp * (pres_g - 1.0);
        let ax = shaped.abs();
        let coeff = if ax > env { ATK } else { REL };
        env += (ax - env) * coeff;

        let comp_gain = if env > thresh {
            let over = env - thresh;
            let target = thresh + over * inv_ratio;
            target / env.max(1e-6)
        } else {
            1.0
        };

        let y = shaped * comp_gain;
        let ay = y.abs();
        *dst = if ay <= knee {
            y
        } else {
            let excess = ay - knee;
            let mag = knee + headroom * (excess / (excess + headroom));
            if y < 0.0 { -mag } else { mag }
        };
    }

    st.lp_state = lp;
    st.hp_state = hp;
    st.hp_prev_x = hp_prev;
    st.env = env;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rms_peak_vad_limiter_peaks_and_voice_eq_comp_behave_deterministically() {
        assert_eq!(wasm_abi_version(), 1);
        assert_eq!(get_buffer_capacity(), MAX_SAMPLES as u32);

        let ptr = get_pcm_ptr();
        let out_ptr = get_out_ptr();

        // Silence
        unsafe {
            for i in 0..256 {
                *ptr.add(i) = 0.0;
            }
        }
        assert_eq!(compute_rms_peak(256), 0.0);
        assert_eq!(compute_vad_score(256, 0.01), 0.0);

        // Clean speech-like sine wave at ~400Hz (48kHz sample rate)
        unsafe {
            for i in 0..512 {
                let t = (i as f32) * (2.0 * core::f32::consts::PI * 400.0 / 48_000.0);
                *ptr.add(i) = 0.5 * t.sin();
            }
        }
        let rms = compute_rms_peak(512);
        let peak = unsafe { *out_ptr.add(1) };
        assert!((rms - 0.3535).abs() < 0.02, "unexpected rms {rms}");
        assert!((peak - 0.5).abs() < 0.02, "unexpected peak {peak}");

        let vad = compute_vad_score(512, 0.01);
        assert!(vad > 0.9, "expected strong VAD for loud tone, got {vad}");

        // Soft limiter with hot gain (4.0x) and ceiling 0.90 must strictly stay <= 0.90
        apply_soft_limiter(512, 4.0, 0.90);
        let mut max_out: f32 = 0.0;
        unsafe {
            for i in 0..512 {
                let v = (*out_ptr.add(i)).abs();
                if v > max_out {
                    max_out = v;
                }
            }
        }
        assert!(max_out <= 0.90, "limiter exceeded ceiling: {max_out}");
        assert!(max_out > 0.75, "limiter over-attenuated signal: {max_out}");

        // Waveform peak extraction
        let written = extract_waveform_peaks(512, 16);
        assert_eq!(written, 16);
        let mut peak_bar = 0.0f32;
        unsafe {
            for i in 0..16 {
                let bar = *out_ptr.add(i);
                assert!((8.0..=100.0).contains(&bar), "bar {i} out of range: {bar}");
                if bar > peak_bar {
                    peak_bar = bar;
                }
            }
        }
        assert!(peak_bar >= 99.0, "expected normalized peak bar ~100, got {peak_bar}");

        // Voice Studio EQ + Compressor must stay strictly within ceiling even on hot input
        reset_voice_dsp_state();
        unsafe {
            for i in 0..512 {
                let t = (i as f32) * (2.0 * core::f32::consts::PI * 300.0 / 48_000.0);
                *ptr.add(i) = 1.6 * t.sin();
            }
        }
        apply_voice_eq_compressor(512, 1.25, 1.35, 0.30, 4.0, 0.92);
        let mut max_eq = 0.0f32;
        unsafe {
            for i in 0..512 {
                let v = (*out_ptr.add(i)).abs();
                assert!(v.is_finite());
                if v > max_eq {
                    max_eq = v;
                }
            }
        }
        assert!(max_eq <= 0.92, "voice eq+comp exceeded ceiling: {max_eq}");
        assert!(max_eq > 0.25, "voice eq+comp over-attenuated signal: {max_eq}");
    }
}
