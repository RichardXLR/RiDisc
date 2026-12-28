// Native Pure-Rust Opus Stereo Audio Encoder (RFC 6716 via `opus-pure`)
// - Zero C/CMake/FFI dependencies — 100% pure Rust RFC 6716 Opus encoder
// - Converts WASAPI f32 PCM bursts (any sample rate / 1ch or 2ch) into exact 20ms (960-sample)
//   48 kHz stereo Opus frames at 128 kbps for direct muxing into `str0m` RTP/RTCP alongside video!
// - Eliminates the legacy localhost WebSocket PCM -> WebView2 JS -> Chromium audio bridge,
//   achieving native RTCP SR A/V lip-sync and ~0% WebView2 audio CPU during desktop screen sharing.

use opus_pure::{Application, OpusEncoder, MAX_PACKET_BYTES};

pub const OPUS_SAMPLE_RATE: u32 = 48_000;
pub const OPUS_CHANNELS: u16 = 2;
pub const OPUS_FRAME_SAMPLES_PER_CH: usize = 960; // Exact 20 ms at 48 kHz
pub const OPUS_FRAME_INTERLEAVED_SAMPLES: usize =
    OPUS_FRAME_SAMPLES_PER_CH * (OPUS_CHANNELS as usize);
pub const OPUS_DEFAULT_BITRATE_BPS: i32 = 128_000;

#[derive(Debug, Clone)]
pub struct EncodedOpusPacket {
    pub data: Vec<u8>,
    pub samples_48k: u32,
}

pub struct NativeOpusAudioEncoder {
    encoder: OpusEncoder,
    pcm_fifo: Vec<f32>,
    pcm_read_pos: usize,
    packet_buf: Vec<u8>,
    input_format: Option<(u32, u16)>,
    resample_phase: u64,
    previous_sample: Option<(f32, f32)>,
}

impl NativeOpusAudioEncoder {
    pub fn new(bitrate_bps: i32) -> Result<Self, String> {
        let mut encoder = OpusEncoder::new(
            OPUS_SAMPLE_RATE as i32,
            OPUS_CHANNELS as usize,
            Application::Audio,
        )
        .map_err(|e| format!("OpusEncoder::new(48kHz stereo): {e:?}"))?;
        encoder.bitrate_bps = bitrate_bps.clamp(32_000, 256_000);
        Ok(Self {
            encoder,
            pcm_fifo: Vec::with_capacity(OPUS_FRAME_INTERLEAVED_SAMPLES * 8),
            pcm_read_pos: 0,
            packet_buf: vec![0u8; MAX_PACKET_BYTES],
            input_format: None,
            resample_phase: 0,
            previous_sample: None,
        })
    }

    #[inline]
    fn fifo_available(&self) -> usize {
        self.pcm_fifo.len().saturating_sub(self.pcm_read_pos)
    }

    #[inline]
    fn compact_fifo_if_needed(&mut self) {
        if self.pcm_read_pos == 0 {
            return;
        }
        if self.pcm_read_pos >= self.pcm_fifo.len() {
            self.pcm_fifo.clear();
            self.pcm_read_pos = 0;
        } else if self.pcm_read_pos >= OPUS_FRAME_INTERLEAVED_SAMPLES * 4 {
            let rem = self.pcm_fifo.len() - self.pcm_read_pos;
            self.pcm_fifo.copy_within(self.pcm_read_pos.., 0);
            self.pcm_fifo.truncate(rem);
            self.pcm_read_pos = 0;
        }
    }

    /// Zero-Vec-overhead variant feeding interleaved `f32` PCM bursts directly into `emit` callback
    /// using a read-cursor ring strategy (zero per-frame `memmove` / `Vec::drain`!).
    pub fn push_pcm_f32_into<F>(
        &mut self,
        sample_rate: u32,
        channels: u16,
        samples: &[f32],
        mut emit: F,
    ) where
        F: FnMut(EncodedOpusPacket),
    {
        if samples.is_empty() || sample_rate == 0 || channels == 0 {
            return;
        }
        let ch = channels as usize;
        let frames_in = samples.len() / ch;
        if frames_in == 0 {
            return;
        }

        if self.input_format != Some((sample_rate, channels)) {
            self.input_format = Some((sample_rate, channels));
            self.resample_phase = 0;
            self.previous_sample = None;
            self.pcm_fifo.clear();
            self.pcm_read_pos = 0;
        }

        // Fast path: 48 kHz stereo (Windows WASAPI default) — soft-clip and append directly
        if sample_rate == OPUS_SAMPLE_RATE && channels == 2 {
            self.pcm_fifo.reserve(frames_in * 2);
            for &s in &samples[..frames_in * 2] {
                self.pcm_fifo.push(soft_clip_sample(s));
            }
        } else if sample_rate == OPUS_SAMPLE_RATE && channels == 1 {
            self.pcm_fifo.reserve(frames_in * 2);
            for &s in &samples[..frames_in] {
                let c = soft_clip_sample(s);
                self.pcm_fifo.push(c);
                self.pcm_fifo.push(c);
            }
        } else {
            // Keep the fractional phase across WASAPI bursts. Rounding each burst
            // independently loses audio samples and gradually shifts A/V sync.
            let rate = u64::from(sample_rate);
            for i in 0..frames_in {
                let (l, r) = sample_stereo_pair(samples, i, ch);
                let (prev_l, prev_r) = self.previous_sample.replace((l, r)).unwrap_or((l, r));
                self.resample_phase += u64::from(OPUS_SAMPLE_RATE);
                while self.resample_phase >= rate {
                    self.resample_phase -= rate;
                    let offset = self.resample_phase as f32 / OPUS_SAMPLE_RATE as f32;
                    self.pcm_fifo.push(soft_clip_sample(l + (prev_l - l) * offset));
                    self.pcm_fifo.push(soft_clip_sample(r + (prev_r - r) * offset));
                }
            }
        }

        // Bound FIFO to max 200ms (10 frames) so stalls never accumulate latency
        let max_fifo = OPUS_FRAME_INTERLEAVED_SAMPLES * 10;
        let avail = self.fifo_available();
        if avail > max_fifo {
            self.pcm_read_pos += avail - max_fifo;
        }

        while self.fifo_available() >= OPUS_FRAME_INTERLEAVED_SAMPLES {
            let start = self.pcm_read_pos;
            let frame_slice = &self.pcm_fifo[start..start + OPUS_FRAME_INTERLEAVED_SAMPLES];
            match self
                .encoder
                .encode(frame_slice, OPUS_FRAME_SAMPLES_PER_CH, &mut self.packet_buf)
            {
                Ok(n) if n > 0 => {
                    emit(EncodedOpusPacket {
                        data: self.packet_buf[..n].to_vec(),
                        samples_48k: OPUS_FRAME_SAMPLES_PER_CH as u32,
                    });
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::debug!(error = ?err, "opus-pure encode frame skipped");
                }
            }
            self.pcm_read_pos += OPUS_FRAME_INTERLEAVED_SAMPLES;
        }

        self.compact_fifo_if_needed();
    }

    /// Feeds interleaved `f32` PCM samples from WASAPI at `(sample_rate, channels)`,
    /// resamples/upmixes to 48 kHz stereo when necessary, and yields 0..N complete 20ms Opus RTP packets.
    pub fn push_pcm_f32(
        &mut self,
        sample_rate: u32,
        channels: u16,
        samples: &[f32],
    ) -> Vec<EncodedOpusPacket> {
        let mut out = Vec::new();
        self.push_pcm_f32_into(sample_rate, channels, samples, |pkt| out.push(pkt));
        out
    }
}

#[inline]
fn soft_clip_sample(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    let ax = x.abs();
    if ax <= 0.85 {
        x
    } else {
        let excess = ax - 0.85;
        let mag = 0.85 + 0.14 * (excess / (excess + 0.14));
        if x < 0.0 { -mag } else { mag }
    }
}

#[inline]
fn sample_stereo_pair(samples: &[f32], frame_idx: usize, ch: usize) -> (f32, f32) {
    let base = frame_idx * ch;
    let l = samples[base];
    let r = if ch >= 2 { samples[base + 1] } else { l };
    (l, r)
}

#[cfg(test)]
mod tests {
    use super::*;
    use opus_pure::OpusDecoder;

    #[test]
    fn deep_share_resampling_preserves_time_across_irregular_wasapi_bursts() {
        let mut encoder = NativeOpusAudioEncoder::new(96_000).unwrap();
        let signal = vec![0.2; 4410]; // 100 ms of 44.1 kHz mono
        let packets: usize = signal.chunks(127)
            .map(|chunk| encoder.push_pcm_f32(44_100, 1, chunk).len())
            .sum();
        assert_eq!(packets, 5);
        assert_eq!(encoder.resample_phase, 0);
        assert!(encoder.pcm_fifo.is_empty());
    }

    #[test]
    fn deep_share_switching_audio_format_discards_old_partial_packet() {
        let mut encoder = NativeOpusAudioEncoder::new(96_000).unwrap();
        assert!(encoder.push_pcm_f32(44_100, 1, &[0.4; 441]).is_empty());
        assert!(encoder.push_pcm_f32(48_000, 2, &[0.0; 960]).is_empty());
        assert_eq!(encoder.push_pcm_f32(48_000, 2, &[0.0; 960]).len(), 1);
    }

    #[test]
    fn opus_native_48khz_stereo_roundtrips_10ms_wasapi_bursts() {
        let mut enc = NativeOpusAudioEncoder::new(OPUS_DEFAULT_BITRATE_BPS).expect("init opus");
        let mut dec = OpusDecoder::new(48_000, 2).expect("init opus decoder");

        // Feed 4 x 10ms (480 stereo frames each) WASAPI bursts -> yields exactly 2 x 20ms Opus packets!
        let mut packets = Vec::new();
        for burst in 0..4 {
            let mut pcm = Vec::with_capacity(480 * 2);
            for i in 0..480 {
                let sample_idx = burst * 480 + i;
                let t = (sample_idx as f32) * (2.0 * std::f32::consts::PI * 440.0 / 48_000.0);
                pcm.push(0.45 * t.sin());
                pcm.push(0.45 * (t * 1.25).sin());
            }
            packets.extend(enc.push_pcm_f32(48_000, 2, &pcm));
        }

        assert_eq!(packets.len(), 2, "40ms of PCM must yield exactly 2 x 20ms Opus frames");
        let mut decoded = vec![0.0f32; OPUS_FRAME_INTERLEAVED_SAMPLES];
        for pkt in &packets {
            assert!(!pkt.data.is_empty());
            assert_eq!(pkt.samples_48k, 960);
            let n = dec
                .decode(&pkt.data, OPUS_FRAME_SAMPLES_PER_CH, &mut decoded)
                .expect("decode valid RFC 6716 Opus packet");
            assert_eq!(n, 960);
        }
        let peak = decoded.iter().fold(0.0f32, |acc, &v| acc.max(v.abs()));
        assert!(peak > 0.1, "decoded Opus audio must preserve non-silent waveform (peak={peak})");
    }

    #[test]
    fn opus_native_resamples_44100hz_mono_cleanly() {
        let mut enc = NativeOpusAudioEncoder::new(96_000).expect("init opus");
        let mono_44k: Vec<f32> = (0..1800)
            .map(|i| ((i as f32) * 0.04).sin() * 0.4)
            .collect();
        let packets = enc.push_pcm_f32(44_100, 1, &mono_44k);
        assert!(!packets.is_empty(), "44.1kHz mono must resample to 48kHz stereo Opus packets");
    }
}
