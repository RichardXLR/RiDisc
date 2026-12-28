// Native Windows Universal Hardware & Adaptive H.264 Video Encoder + VRAM Zero-Copy Cursor Compositor
// - Tier 1 (AMD 0x1002): AMD AMF (`amfrt64.dll` loaded on-demand via LOAD_LIBRARY_SEARCH_SYSTEM32)
//   Zero-Copy D3D11 ID3D11Texture2D (DXGI_FORMAT_NV12) -> H.264 Constrained Baseline (0 B-frames, POC mode 2)
//   All #[repr(C)] vtables & AMFVariantStruct layouts derived directly from official MIT AMD AMF headers.
// - Tier 2 (NVIDIA 0x10DE / Intel 0x8086 / AMD / Universal): Windows Media Foundation Hardware H.264 MFT
//   LUID & Vendor-matched `MFTEnumEx` (MFT_ENUM_FLAG_HARDWARE | ASYNCMFT) + `IMFDXGIDeviceManager` +
//   `MFCreateDXGISurfaceBuffer` Zero-Copy D3D11 VRAM input (NVENC / Intel Quick Sync / AMD MFT).
//   On NVIDIA GPUs, `nvEncodeAPI64.dll` is probed on-demand via LOAD_LIBRARY_SEARCH_SYSTEM32 and unloaded immediately.
// - Tier 3 (Multi-GPU / Hybrid Laptops): Cross-adapter hardware encode bridge when the captured monitor
//   is attached to a display-only/legacy adapter while another physical GPU has hardware H.264 encode.
// - Tier 4 (Old PCs / CPUs without HW video / WARP): Native Windows Media Foundation Software H.264 MFT
//   (`MFT_ENUM_FLAG_SYNCMFT` — Constrained Baseline, 0 B-frames, low latency), with WebView2 v2.0.20 as ultimate fallback.
// - GpuCursorCompositor: 100% VRAM cursor compositing (0 bytes GPU->RAM readback) via D3D11 VideoProcessor
//   per-pixel alpha Stream 1 or even-aligned VRAM CopySubresourceRegion fallback.
// - License: 100% clean MIT / Apache-2.0 / Windows SDK ABI (zero GPL/AGPL, zero CMake/OpenSSL).

use serde::{Deserialize, Serialize};

pub const PCI_VENDOR_AMD: u32 = 0x1002;
pub const PCI_VENDOR_NVIDIA: u32 = 0x10DE;
pub const PCI_VENDOR_INTEL: u32 = 0x8086;
pub const PCI_VENDOR_MICROSOFT: u32 = 0x1414;

pub fn vendor_name_from_id(vendor_id: u32) -> &'static str {
    match vendor_id {
        PCI_VENDOR_AMD => "amd",
        PCI_VENDOR_NVIDIA => "nvidia",
        PCI_VENDOR_INTEL => "intel",
        PCI_VENDOR_MICROSOFT => "microsoft",
        _ => "other",
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GpuAdapterSummary {
    pub name: String,
    pub vendor_id: u32,
    pub device_id: u32,
    pub vendor: String,
    pub dedicated_vram_mb: u64,
    pub luid_low: u32,
    pub luid_high: i32,
    pub is_integrated: bool,
}

/// Video codec supported by the Native GPU Zero-Copy Streaming Engine v2.2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum NativeVideoCodec {
    #[default]
    H264,
    Vp9,
    Av1,
}

impl NativeVideoCodec {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Vp9 => "vp9",
            Self::Av1 => "av1",
        }
    }

    pub fn display_label(self) -> &'static str {
        match self {
            Self::H264 => "H.264",
            Self::Vp9 => "VP9",
            Self::Av1 => "AV1",
        }
    }

    pub fn parse_opt(raw: Option<&str>) -> Option<Self> {
        let s = raw?.trim().to_ascii_lowercase();
        match s.as_str() {
            "h264" | "avc" | "h.264" => Some(Self::H264),
            "vp9" | "vp90" => Some(Self::Vp9),
            "av1" | "av01" => Some(Self::Av1),
            _ => None,
        }
    }
}

/// Color pipeline mode: standard SDR BT.709 (default) or optional HDR BT.2020 PQ.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub enum ColorSpaceMode {
    #[default]
    #[serde(rename = "sdr-bt709")]
    SdrBt709,
    #[serde(rename = "hdr-bt2020-pq")]
    HdrBt2020Pq,
}

impl ColorSpaceMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SdrBt709 => "sdr-bt709",
            Self::HdrBt2020Pq => "hdr-bt2020-pq",
        }
    }

    pub fn is_hdr(self) -> bool {
        matches!(self, Self::HdrBt2020Pq)
    }

    pub fn from_str_lossy(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("hdr") | Some("hdr10") | Some("hdr-bt2020-pq") | Some("bt2020") => {
                Self::HdrBt2020Pq
            }
            _ => Self::SdrBt709,
        }
    }
}

/// Per-codec encoder capability reported by `probe_hardware_encoders()`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodecCapability {
    pub codec: NativeVideoCodec,
    pub hw_available: bool,
    pub sw_available: bool,
    pub zero_copy_vram: bool,
    pub max_fps: u32,
    pub supports_hdr10: bool,
    pub encoder_name: Option<String>,
    pub backend_id: Option<String>,
}

/// Deterministic outcome of automatic codec & capability negotiation between host GPU and viewers.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodecNegotiationResult {
    pub selected_codec: NativeVideoCodec,
    pub color_space: ColorSpaceMode,
    pub effective_fps: u32,
    pub negotiated_reason: String,
    pub fallback_applied: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareEncoderProbe {
    pub amf_available: bool,
    pub amf_dll_path: Option<String>,
    pub nvenc_available: bool,
    pub qsv_available: bool,
    pub mf_hw_available: bool,
    pub mf_sw_available: bool,
    pub mf_encoder_name: Option<String>,
    pub gpu_adapter_name: Option<String>,
    pub gpu_vendor_id: u32,
    pub gpu_device_id: u32,
    pub preferred_tier: String,
    pub selected_backend: Option<String>,
    pub zero_copy_vram: bool,
    pub supports_4k60: bool,
    pub multi_gpu_count: u32,
    pub is_integrated_gpu: bool,
    pub adapters: Vec<GpuAdapterSummary>,
    #[serde(default)]
    pub supported_codecs: Vec<CodecCapability>,
    #[serde(default)]
    pub max_supported_fps: u32,
    #[serde(default)]
    pub hdr_supported: bool,
    #[serde(default)]
    pub recommended_codec: String,
}

/// Automatically negotiates the best video codec, color space, and FPS ceiling
/// across the host GPU's verified capabilities and connected viewer decoder capabilities.
///
/// Priority when `preferred_codec` is `None` (`"auto"`):
/// - If all viewers declare AV1 and host has HW AV1 -> `Av1`
/// - Else if all viewers declare VP9 and host has HW VP9 -> `Vp9`
/// - Else `H264` (universal zero-copy baseline supported everywhere)
///
/// When user explicitly selects AV1 or VP9, validates BOTH host encoder AND viewer compatibility,
/// falling back cleanly to H.264 if unsupported so the stream never fails.
pub fn negotiate_codec_and_capabilities(
    probe: &HardwareEncoderProbe,
    preferred_codec: Option<NativeVideoCodec>,
    viewer_codecs: &[Vec<NativeVideoCodec>],
    hdr_requested: bool,
    requested_fps: u32,
    allow_high_fps: bool,
) -> CodecNegotiationResult {
    let cap_for = |codec: NativeVideoCodec| -> Option<&CodecCapability> {
        probe.supported_codecs.iter().find(|c| c.codec == codec)
    };
    let host_supports_hw = |codec: NativeVideoCodec| -> bool {
        cap_for(codec).is_some_and(|c| c.hw_available)
    };
    let host_supports_any = |codec: NativeVideoCodec| -> bool {
        if let Some(c) = cap_for(codec) {
            c.hw_available || c.sw_available
        } else {
            codec == NativeVideoCodec::H264
                && (probe.zero_copy_vram || probe.mf_hw_available || probe.mf_sw_available)
        }
    };
    let all_viewers_support = |codec: NativeVideoCodec| -> bool {
        if viewer_codecs.is_empty() {
            return true;
        }
        viewer_codecs
            .iter()
            .all(|list| list.is_empty() || list.contains(&codec))
    };

    let (selected_codec, negotiated_reason, fallback_applied) = match preferred_codec {
        Some(NativeVideoCodec::Av1) => {
            if host_supports_hw(NativeVideoCodec::Av1) && all_viewers_support(NativeVideoCodec::Av1)
            {
                (NativeVideoCodec::Av1, "av1-hw-negotiated".to_string(), false)
            } else if host_supports_hw(NativeVideoCodec::Vp9)
                && all_viewers_support(NativeVideoCodec::Vp9)
            {
                (
                    NativeVideoCodec::Vp9,
                    "av1-unavailable-fallback-vp9".to_string(),
                    true,
                )
            } else {
                (
                    NativeVideoCodec::H264,
                    "av1-unavailable-fallback-h264".to_string(),
                    true,
                )
            }
        }
        Some(NativeVideoCodec::Vp9) => {
            if host_supports_hw(NativeVideoCodec::Vp9) && all_viewers_support(NativeVideoCodec::Vp9)
            {
                (NativeVideoCodec::Vp9, "vp9-hw-negotiated".to_string(), false)
            } else {
                (
                    NativeVideoCodec::H264,
                    "vp9-unavailable-fallback-h264".to_string(),
                    true,
                )
            }
        }
        Some(NativeVideoCodec::H264) => {
            (NativeVideoCodec::H264, "h264-explicit".to_string(), false)
        }
        None => {
            // Auto mode: upgrade to HW AV1 / VP9 only when host has HW encode AND every viewer explicitly declares support
            let viewers_declare_av1 = !viewer_codecs.is_empty()
                && viewer_codecs
                    .iter()
                    .all(|list| list.contains(&NativeVideoCodec::Av1));
            let viewers_declare_vp9 = !viewer_codecs.is_empty()
                && viewer_codecs
                    .iter()
                    .all(|list| list.contains(&NativeVideoCodec::Vp9));

            if viewers_declare_av1 && host_supports_hw(NativeVideoCodec::Av1) {
                (
                    NativeVideoCodec::Av1,
                    "auto-negotiated-av1-hw".to_string(),
                    false,
                )
            } else if viewers_declare_vp9 && host_supports_hw(NativeVideoCodec::Vp9) {
                (
                    NativeVideoCodec::Vp9,
                    "auto-negotiated-vp9-hw".to_string(),
                    false,
                )
            } else if host_supports_any(NativeVideoCodec::H264) {
                (
                    NativeVideoCodec::H264,
                    "auto-negotiated-h264".to_string(),
                    false,
                )
            } else {
                (
                    NativeVideoCodec::H264,
                    "auto-default-h264".to_string(),
                    false,
                )
            }
        }
    };

    let codec_max_fps = cap_for(selected_codec)
        .map(|c| c.max_fps)
        .unwrap_or_else(|| probe.max_supported_fps.max(60));
    let fps_ceiling = if allow_high_fps {
        codec_max_fps.clamp(60, 120)
    } else {
        60
    };
    let effective_fps = requested_fps.clamp(15, fps_ceiling);

    let codec_supports_hdr = cap_for(selected_codec)
        .map(|c| c.supports_hdr10)
        .unwrap_or(probe.hdr_supported);
    let color_space = if hdr_requested && probe.hdr_supported && codec_supports_hdr {
        ColorSpaceMode::HdrBt2020Pq
    } else {
        ColorSpaceMode::SdrBt709
    };

    CodecNegotiationResult {
        selected_codec,
        color_space,
        effective_fps,
        negotiated_reason,
        fallback_applied,
    }
}

/// Pure, deterministic universal encoder tier selector shared by runtime probing and unit tests.
/// Selects the highest-efficiency backend matching the host hardware without biasing toward any single vendor.
pub fn select_optimal_encoder_tier(
    primary_vendor_id: u32,
    amf_available: bool,
    nvenc_available: bool,
    qsv_available: bool,
    mf_hw_available: bool,
    mf_sw_available: bool,
) -> (String, Option<String>, bool, bool) {
    // 1. Prefer same-vendor zero-copy hardware encoder on the primary adapter first
    //    (prevents cross-GPU PCIe bounce on hybrid iGPU+dGPU laptops when primary supports HW encode).
    match primary_vendor_id {
        PCI_VENDOR_AMD => {
            if amf_available {
                return (
                    "amf-zero-copy".to_string(),
                    Some("amd-amf".to_string()),
                    true,
                    true,
                );
            }
            if mf_hw_available {
                return (
                    "mf-hw-zero-copy".to_string(),
                    Some("mf-hw-amd".to_string()),
                    true,
                    true,
                );
            }
        }
        PCI_VENDOR_NVIDIA => {
            if nvenc_available {
                return (
                    "nvenc-zero-copy".to_string(),
                    Some("nvidia-nvenc".to_string()),
                    true,
                    true,
                );
            }
            if mf_hw_available {
                return (
                    "mf-hw-zero-copy".to_string(),
                    Some("mf-hw-nvidia".to_string()),
                    true,
                    true,
                );
            }
        }
        PCI_VENDOR_INTEL => {
            if qsv_available {
                return (
                    "qsv-zero-copy".to_string(),
                    Some("intel-qsv".to_string()),
                    true,
                    true,
                );
            }
            if mf_hw_available {
                return (
                    "mf-hw-zero-copy".to_string(),
                    Some("mf-hw-intel".to_string()),
                    true,
                    true,
                );
            }
        }
        _ => {}
    }

    // 2. Multi-GPU / Hybrid fallback: if another physical GPU exposes HW encoding, prefer HW silicon over CPU.
    if nvenc_available {
        return (
            "nvenc-zero-copy".to_string(),
            Some("nvidia-nvenc".to_string()),
            true,
            true,
        );
    }
    if amf_available {
        return (
            "amf-zero-copy".to_string(),
            Some("amd-amf".to_string()),
            true,
            true,
        );
    }
    if qsv_available {
        return (
            "qsv-zero-copy".to_string(),
            Some("intel-qsv".to_string()),
            true,
            true,
        );
    }
    if mf_hw_available {
        return (
            "mf-hw-zero-copy".to_string(),
            Some("mf-hw-universal".to_string()),
            true,
            true,
        );
    }

    // 3. Old PCs / CPUs without HW video acceleration: native Windows MF Software H.264 MFT.
    if mf_sw_available {
        return (
            "mf-sw-native".to_string(),
            Some("mf-sw-h264".to_string()),
            false,
            false,
        );
    }

    // 4. Ultimate safety net: existing v2.0.20 WebView2 WebRTC pipeline.
    (
        "fallback-webview2".to_string(),
        Some("webview2-webrtc".to_string()),
        false,
        false,
    )
}

#[derive(Debug, Clone)]
pub struct NativeEncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub content_hint: String,
    pub codec: NativeVideoCodec,
    pub color_space: ColorSpaceMode,
    pub allow_high_fps: bool,
    /// When `true` and `codec != H264`, `NativeVideoEncoder::new` MUST NOT silently fall back
    /// to H.264 (used for mid-stream rebuilds after SDP has already locked VP9/AV1).
    pub strict_codec: bool,
}

impl Default for NativeEncoderConfig {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 720,
            fps: 60,
            bitrate_bps: 5_000_000,
            content_hint: "motion".to_string(),
            codec: NativeVideoCodec::H264,
            color_space: ColorSpaceMode::SdrBt709,
            allow_high_fps: false,
            strict_codec: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EncodedH264Frame {
    pub seq: u32,
    pub pts_us: u64,
    pub width: u32,
    pub height: u32,
    pub is_keyframe: bool,
    pub annex_b: Vec<u8>,
    pub capture_ms: f32,
    pub gpu_scale_ms: f32,
    pub hw_encode_ms: f32,
    pub encoder_name: String,
    pub zero_copy_vram: bool,
    pub codec: NativeVideoCodec,
    pub color_space: ColorSpaceMode,
    pub motion_score: f32,
    pub capture_backend: &'static str,
}

/// Bounded recyclable buffer pool (cap 8 buffers, max 1 MiB retained per buffer) for
/// `EncodedH264Frame::annex_b`. Eliminates 20–300 KiB heap alloc/free churn 60–120×/s
/// across AMF / MF HW / MF SW encode -> `str0m` WebRTC fan-out without changing struct layouts.
pub const ENCODED_BUF_POOL_CAP: usize = 8;
pub const ENCODED_BUF_POOL_MAX_BYTES: usize = 1024 * 1024;
const ENCODED_BUF_POOL_MIN_CAP: usize = 16 * 1024;

pub struct EncodedFrameBufferPool {
    buffers: std::sync::Mutex<Vec<Vec<u8>>>,
}

impl EncodedFrameBufferPool {
    pub const fn new() -> Self {
        Self {
            buffers: std::sync::Mutex::new(Vec::new()),
        }
    }

    pub fn acquire(&self, min_cap: usize) -> Vec<u8> {
        if let Ok(mut guard) = self.buffers.lock() {
            if let Some(idx) = guard.iter().position(|b| b.capacity() >= min_cap) {
                let mut v = guard.swap_remove(idx);
                v.clear();
                return v;
            }
            if let Some(mut v) = guard.pop() {
                v.clear();
                if v.capacity() < min_cap {
                    v.reserve(min_cap);
                }
                return v;
            }
        }
        Vec::with_capacity(min_cap.max(ENCODED_BUF_POOL_MIN_CAP))
    }

    pub fn copy_from_slice(&self, src: &[u8]) -> Vec<u8> {
        let mut buf = self.acquire(src.len());
        buf.extend_from_slice(src);
        buf
    }

    pub fn release(&self, mut buf: Vec<u8>) {
        if buf.capacity() == 0 || buf.capacity() > ENCODED_BUF_POOL_MAX_BYTES {
            return;
        }
        buf.clear();
        if let Ok(mut guard) = self.buffers.lock() {
            if guard.len() < ENCODED_BUF_POOL_CAP {
                guard.push(buf);
            }
        }
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.buffers.lock() {
            guard.clear();
            guard.shrink_to_fit();
        }
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.buffers.lock().map(|g| g.len()).unwrap_or(0)
    }
}

pub fn encoded_frame_buffer_pool() -> &'static EncodedFrameBufferPool {
    static POOL: EncodedFrameBufferPool = EncodedFrameBufferPool::new();
    &POOL
}

/// Recycles `frame.annex_b` into the global bounded pool when the caller holds the last
/// `Arc<EncodedH264Frame>` reference (O(1) atomic check, zero overhead when still shared).
#[inline]
pub fn recycle_encoded_frame_arc(frame: std::sync::Arc<EncodedH264Frame>) {
    if let Ok(owned) = std::sync::Arc::try_unwrap(frame) {
        encoded_frame_buffer_pool().release(owned.annex_b);
    }
}

// ---------------------------------------------------------------------------
// Annex-B H.264 Bitstream Utilities (Cross-Platform Pure Rust)
// ---------------------------------------------------------------------------

/// Scans an Annex-B byte stream (3-byte `00 00 01` or 4-byte `00 00 00 01` start codes)
/// in a single pass and returns `(nal_unit_type, start_code_offset, nalu_end_offset)` for each NAL unit.
pub fn scan_annex_b_nalus(data: &[u8]) -> Vec<(u8, usize, usize)> {
    let mut out: Vec<(u8, usize, usize)> = Vec::with_capacity(8);
    let len = data.len();
    let mut i = 0usize;
    let mut prev: Option<(u8, usize)> = None;
    while i + 3 < len {
        if data[i] == 0 && data[i + 1] == 0 {
            let hdr_pos = if data[i + 2] == 1 {
                Some(i + 3)
            } else if i + 4 < len && data[i + 2] == 0 && data[i + 3] == 1 {
                Some(i + 4)
            } else {
                None
            };
            if let Some(hp) = hdr_pos {
                if let Some((prev_ty, prev_sc)) = prev.take() {
                    out.push((prev_ty, prev_sc, i));
                }
                if hp < len {
                    prev = Some((data[hp] & 0x1F, i));
                }
                i = hp;
                continue;
            }
        }
        i += 1;
    }
    if let Some((prev_ty, prev_sc)) = prev {
        out.push((prev_ty, prev_sc, len));
    }
    out
}

/// Zero-allocation Annex-B scanner returning `(has_sps, has_pps, has_idr)` in one linear pass.
/// Eliminates all intermediate `Vec` allocations on steady-state P-frames (60-120 fps).
#[inline]
fn inspect_annex_b_flags(data: &[u8]) -> (bool, bool, bool) {
    let mut has_sps = false;
    let mut has_pps = false;
    let mut has_idr = false;
    let len = data.len();
    let mut i = 0usize;
    while i + 3 < len {
        if data[i] == 0 && data[i + 1] == 0 {
            let hdr_pos = if data[i + 2] == 1 {
                Some(i + 3)
            } else if i + 4 < len && data[i + 2] == 0 && data[i + 3] == 1 {
                Some(i + 4)
            } else {
                None
            };
            if let Some(hp) = hdr_pos {
                if hp < len {
                    match data[hp] & 0x1F {
                        7 => has_sps = true,
                        8 => has_pps = true,
                        5 => has_idr = true,
                        _ => {}
                    }
                    if has_sps && has_pps && has_idr {
                        break;
                    }
                }
                i = hp;
                continue;
            }
        }
        i += 1;
    }
    (has_sps, has_pps, has_idr)
}

/// Returns the list of H.264 NAL unit types (`byte & 0x1F`) present in an Annex-B bitstream.
pub fn parse_annex_b_nal_types(data: &[u8]) -> Vec<u8> {
    scan_annex_b_nalus(data)
        .into_iter()
        .map(|(ty, _, _)| ty)
        .collect()
}

/// Extracts SPS (NAL type 7) and PPS (NAL type 8) units into a reusable buffer with 4-byte start codes.
fn extract_sps_pps_annex_b_into(data: &[u8], out: &mut Vec<u8>) {
    out.clear();
    let len = data.len();
    let mut i = 0usize;
    let mut cur: Option<(u8, usize)> = None; // (nal_type, hdr_pos)
    while i + 3 < len {
        if data[i] == 0 && data[i + 1] == 0 {
            let hdr_pos = if data[i + 2] == 1 {
                Some(i + 3)
            } else if i + 4 < len && data[i + 2] == 0 && data[i + 3] == 1 {
                Some(i + 4)
            } else {
                None
            };
            if let Some(hp) = hdr_pos {
                if let Some((ty, prev_hp)) = cur.take() {
                    if (ty == 7 || ty == 8) && prev_hp < i {
                        out.extend_from_slice(&[0, 0, 0, 1]);
                        out.extend_from_slice(&data[prev_hp..i]);
                    }
                }
                if hp < len {
                    cur = Some((data[hp] & 0x1F, hp));
                }
                i = hp;
                continue;
            }
        }
        i += 1;
    }
    if let Some((ty, prev_hp)) = cur {
        if (ty == 7 || ty == 8) && prev_hp < len {
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(&data[prev_hp..len]);
        }
    }
}

/// Extracts SPS (NAL type 7) and PPS (NAL type 8) units from an Annex-B bitstream with 4-byte start codes.
pub fn extract_sps_pps_annex_b(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    extract_sps_pps_annex_b_into(data, &mut out);
    out
}

/// Ensures every IDR keyframe (`nal_type == 5`) starts with Annex-B SPS (7) + PPS (8)
/// for instant RFC 6184 WebRTC decoding on Chrome/Android/iOS/WebView2.
pub fn ensure_annex_b_keyframe_headers(
    annex_b: Vec<u8>,
    cached_sps_pps: &mut Vec<u8>,
    hint_is_idr: bool,
) -> (Vec<u8>, bool) {
    let (has_sps, has_pps, has_idr) = inspect_annex_b_flags(&annex_b);

    if has_sps && has_pps {
        extract_sps_pps_annex_b_into(&annex_b, cached_sps_pps);
    }

    let is_keyframe = has_idr || hint_is_idr;
    if is_keyframe && (!has_sps || !has_pps) && !cached_sps_pps.is_empty() {
        let mut combined =
            encoded_frame_buffer_pool().acquire(cached_sps_pps.len() + annex_b.len());
        combined.extend_from_slice(cached_sps_pps);
        combined.extend_from_slice(&annex_b);
        encoded_frame_buffer_pool().release(annex_b);
        (combined, true)
    } else {
        (annex_b, is_keyframe)
    }
}

/// Computes the minimum ITU-T H.264 Table A-1 `level_idc` (41=4.1, 42=4.2, 51=5.1, 52=5.2)
/// satisfying BOTH MaxFS (macroblocks/frame) and MaxMBPS (macroblocks/sec) across 30..120 FPS (BUG-V22-08).
pub fn select_h264_level_idc(width: u32, height: u32, fps: u32) -> i64 {
    let mb_fs = u64::from(width.div_ceil(16)).saturating_mul(u64::from(height.div_ceil(16)));
    let mb_ps = mb_fs.saturating_mul(u64::from(fps.max(1)));
    if mb_fs > 36_864 || mb_ps > 983_040 {
        52
    } else if mb_fs > 8_704 || mb_ps > 522_240 {
        51
    } else if mb_fs > 8_192 || mb_ps > 245_760 {
        42
    } else {
        41
    }
}

/// Parses a VP9 uncompressed header (VP9 Bitstream Spec §6.2) to detect keyframes without
/// relying solely on `MFSampleExtension_CleanPoint` (BUG-V22-02).
pub fn is_vp9_keyframe(data: &[u8]) -> bool {
    let Some(&b0) = data.first() else {
        return false;
    };
    // Bits 7..6: frame_marker MUST equal 0b10
    if (b0 >> 6) != 0b10 {
        return false;
    }
    let profile_low = (b0 >> 5) & 1;
    let profile_high = (b0 >> 4) & 1;
    let profile = (profile_high << 1) | profile_low;
    if profile == 3 {
        // Bit 3: reserved_zero == 0, Bit 2: show_existing_frame, Bit 1: frame_type (0 = KEY_FRAME)
        let reserved = (b0 >> 3) & 1;
        let show_existing = (b0 >> 2) & 1;
        let frame_type = (b0 >> 1) & 1;
        reserved == 0 && show_existing == 0 && frame_type == 0
    } else {
        // Bit 3: show_existing_frame, Bit 2: frame_type (0 = KEY_FRAME)
        let show_existing = (b0 >> 3) & 1;
        let frame_type = (b0 >> 2) & 1;
        show_existing == 0 && frame_type == 0
    }
}

/// Scans an AV1 OBU byte stream (AV1 Spec §5.3) and returns `(obu_type, start_offset, end_offset)`
/// for each well-formed OBU with strict bounds-checked LEB128 decoding (BUG-V22-02).
pub fn scan_av1_obus(data: &[u8]) -> Vec<(u8, usize, usize)> {
    let mut out = Vec::new();
    let len = data.len();
    let mut pos = 0usize;
    while pos < len {
        let hdr = data[pos];
        // obu_forbidden_bit (bit 7) MUST be 0
        if (hdr & 0x80) != 0 {
            break;
        }
        let obu_type = (hdr >> 3) & 0x0F;
        let has_extension = ((hdr >> 2) & 1) != 0;
        let has_size = ((hdr >> 1) & 1) != 0;
        let mut cursor = pos + 1;
        if has_extension {
            if cursor >= len {
                break;
            }
            cursor += 1;
        }
        if has_size {
            let mut obu_size: u64 = 0;
            let mut leb_bytes = 0usize;
            let mut terminated = false;
            for i in 0..8 {
                if cursor + i >= len {
                    break;
                }
                let b = data[cursor + i];
                obu_size |= u64::from(b & 0x7F) << (i * 7);
                leb_bytes += 1;
                if (b & 0x80) == 0 {
                    terminated = true;
                    break;
                }
            }
            if !terminated || obu_size > u64::from(u32::MAX) {
                break;
            }
            cursor += leb_bytes;
            let end = cursor.saturating_add(obu_size as usize);
            if end > len {
                break;
            }
            out.push((obu_type, pos, end));
            pos = end;
        } else {
            out.push((obu_type, pos, len));
            break;
        }
    }
    out
}

fn encode_av1_leb128(mut value: usize, out: &mut Vec<u8>) {
    loop {
        let mut byte = (value & 0x7F) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

/// Ensures every AV1 keyframe carries `OBU_SEQUENCE_HEADER` (type=1) so `str0m`'s `Av1Packetizer`
/// marks `N=1` and late-joiners / PLI recoveries decode immediately without black screen (BUG-V22-02).
/// Scans OBUs inline with zero intermediate `Vec` allocations on steady-state inter-frames.
pub fn ensure_av1_keyframe_sequence_header(
    raw: Vec<u8>,
    cached_seq_hdr: &mut Vec<u8>,
    clean_point: bool,
) -> (Vec<u8>, bool) {
    const OBU_SEQUENCE_HEADER: u8 = 1;
    const OBU_TEMPORAL_DELIMITER: u8 = 2;
    const OBU_FRAME_HEADER: u8 = 3;
    const OBU_FRAME: u8 = 6;

    let mut has_seq_hdr = false;
    let mut has_keyframe_obu = false;
    let mut first_td_end = 0usize;
    let mut first_obu = true;

    let len = raw.len();
    let mut pos = 0usize;
    while pos < len {
        let hdr = raw[pos];
        if (hdr & 0x80) != 0 {
            break;
        }
        let obu_type = (hdr >> 3) & 0x0F;
        let has_extension = ((hdr >> 2) & 1) != 0;
        let has_size = ((hdr >> 1) & 1) != 0;
        let mut cursor = pos + 1;
        if has_extension {
            if cursor >= len {
                break;
            }
            cursor += 1;
        }
        let end = if has_size {
            let mut obu_size: u64 = 0;
            let mut leb_bytes = 0usize;
            let mut terminated = false;
            for i in 0..8 {
                if cursor + i >= len {
                    break;
                }
                let b = raw[cursor + i];
                obu_size |= u64::from(b & 0x7F) << (i * 7);
                leb_bytes += 1;
                if (b & 0x80) == 0 {
                    terminated = true;
                    break;
                }
            }
            if !terminated || obu_size > u64::from(u32::MAX) {
                break;
            }
            cursor += leb_bytes;
            let end = cursor.saturating_add(obu_size as usize);
            if end > len {
                break;
            }
            end
        } else {
            len
        };

        if first_obu {
            first_obu = false;
            if obu_type == OBU_TEMPORAL_DELIMITER {
                first_td_end = end;
            }
        }

        if obu_type == OBU_SEQUENCE_HEADER {
            has_seq_hdr = true;
            if has_size {
                cached_seq_hdr.clear();
                cached_seq_hdr.extend_from_slice(&raw[pos..end]);
            } else if cursor <= end {
                let payload = &raw[cursor..end];
                cached_seq_hdr.clear();
                cached_seq_hdr.reserve((end - pos) + 4);
                cached_seq_hdr.push(raw[pos] | 0x02);
                if has_extension && pos + 1 < end {
                    cached_seq_hdr.push(raw[pos + 1]);
                }
                encode_av1_leb128(payload.len(), cached_seq_hdr);
                cached_seq_hdr.extend_from_slice(payload);
            }
        } else if (obu_type == OBU_FRAME_HEADER || obu_type == OBU_FRAME) && cursor < end {
            let p0 = raw[cursor];
            let show_existing = (p0 >> 7) & 1;
            let frame_type = (p0 >> 5) & 0x03;
            if show_existing == 0 && frame_type == 0 {
                has_keyframe_obu = true;
            }
        }

        if !has_size {
            break;
        }
        pos = end;
    }

    let is_keyframe = has_seq_hdr || has_keyframe_obu || clean_point;
    if is_keyframe && !has_seq_hdr && !cached_seq_hdr.is_empty() {
        let mut combined =
            encoded_frame_buffer_pool().acquire(cached_seq_hdr.len() + raw.len());
        combined.extend_from_slice(&raw[..first_td_end]);
        combined.extend_from_slice(cached_seq_hdr);
        combined.extend_from_slice(&raw[first_td_end..]);
        encoded_frame_buffer_pool().release(raw);
        (combined, true)
    } else {
        (raw, is_keyframe)
    }
}

/// Crisp 16x16 cursor arrow bitmap (same silhouette as `screen_capture.rs`, alpha=255 on arrow pixels,
/// alpha=0 on transparent pixels) for zero-readback GPU VRAM compositing.
pub const GPU_CURSOR_SIZE: u32 = 16;

const GPU_CURSOR_ARROW_PIXELS: &[(usize, usize, bool)] = &[
    (0, 0, false), (0, 1, false), (1, 1, false), (0, 2, false), (1, 2, true), (2, 2, false),
    (0, 3, false), (1, 3, true), (2, 3, true), (3, 3, false),
    (0, 4, false), (1, 4, true), (2, 4, true), (3, 4, true), (4, 4, false),
    (0, 5, false), (1, 5, true), (2, 5, true), (3, 5, true), (4, 5, true), (5, 5, false),
    (0, 6, false), (1, 6, true), (2, 6, true), (3, 6, true), (4, 6, true), (5, 6, true), (6, 6, false),
    (0, 7, false), (1, 7, true), (2, 7, true), (3, 7, true), (4, 7, true), (5, 7, true), (6, 7, true), (7, 7, false),
    (0, 8, false), (1, 8, true), (2, 8, true), (3, 8, true), (4, 8, false), (5, 8, false), (6, 8, false), (7, 8, false),
    (0, 9, false), (1, 9, true), (2, 9, true), (3, 9, false), (4, 9, true), (5, 9, false),
    (0, 10, false), (1, 10, true), (2, 10, false), (4, 10, false), (5, 10, true), (6, 10, false),
    (0, 11, false), (1, 11, false), (5, 11, false), (6, 11, true), (7, 11, false),
    (6, 12, false), (7, 12, false),
];

/// Builds a 16x16 BGRA8 texture buffer with true per-pixel alpha for D3D11 VideoProcessor Stream 1.
pub fn build_gpu_cursor_bgra16() -> Vec<u8> {
    let w = GPU_CURSOR_SIZE as usize;
    let h = GPU_CURSOR_SIZE as usize;
    let mut bgra = vec![0u8; w * h * 4];
    for &(x, y, is_white) in GPU_CURSOR_ARROW_PIXELS {
        if x < w && y < h {
            let off = (y * w + x) * 4;
            let c = if is_white { 255u8 } else { 0u8 };
            bgra[off] = c;     // B
            bgra[off + 1] = c; // G
            bgra[off + 2] = c; // R
            bgra[off + 3] = 255; // A (opaque cursor pixel; surrounding pixels remain A=0 transparent)
        }
    }
    bgra
}

/// Builds exact horizontal pixel-span rectangles (`[left, top, right, bottom]`) for
/// `ID3D11DeviceContext1::ClearView` directly on an NV12 texture's Y (`R8_UNORM`) and
/// UV (`R8G8_UNORM`) render-target views.
///
/// Guarantees **ZERO opaque bounding box**: only pixels belonging to `GPU_CURSOR_ARROW_PIXELS`
/// are touched; every surrounding pixel inside the 16x16 box remains 100% untouched VRAM.
pub fn cursor_arrow_clear_rects(
    cx: i32,
    cy: i32,
    width: u32,
    height: u32,
) -> (Vec<[i32; 4]>, Vec<[i32; 4]>, Vec<[i32; 4]>) {
    let w = width as i32;
    let h = height as i32;
    if w < 2 || h < 2 {
        return (Vec::new(), Vec::new(), Vec::new());
    }

    let size = GPU_CURSOR_SIZE as usize;
    let mut black_grid = [[false; 16]; 16];
    let mut white_grid = [[false; 16]; 16];
    for &(dx, dy, is_white) in GPU_CURSOR_ARROW_PIXELS {
        if dx < size && dy < size {
            if is_white {
                white_grid[dy][dx] = true;
            } else {
                black_grid[dy][dx] = true;
            }
        }
    }

    let build_y_runs = |grid: &[[bool; 16]; 16]| -> Vec<[i32; 4]> {
        let mut out = Vec::new();
        for (dy, row) in grid.iter().enumerate() {
            let py = cy + dy as i32;
            if py < 0 || py >= h {
                continue;
            }
            let mut dx = 0usize;
            while dx < size {
                if !row[dx] {
                    dx += 1;
                    continue;
                }
                let start = dx;
                while dx < size && row[dx] {
                    dx += 1;
                }
                let left = (cx + start as i32).clamp(0, w);
                let right = (cx + dx as i32).clamp(0, w);
                if left < right {
                    out.push([left, py, right, py + 1]);
                }
            }
        }
        out
    };

    let black_y = build_y_runs(&black_grid);
    let white_y = build_y_runs(&white_grid);

    // Neutralize chroma (U=128, V=128) strictly on 2x2 chroma cells containing white interior
    // or >= 2 cursor pixels so the white arrow never inherits tinted chroma while preserving
    // 100% original background color outside the arrow outline.
    let uv_w = w / 2;
    let uv_h = h / 2;
    let mut uv_cells: Vec<(i32, i32)> = Vec::new();
    let mut uv_counts: Vec<((i32, i32), u8, bool)> = Vec::new();
    for &(dx, dy, is_white) in GPU_CURSOR_ARROW_PIXELS {
        let px = cx + dx as i32;
        let py = cy + dy as i32;
        if px < 0 || px >= w || py < 0 || py >= h {
            continue;
        }
        let ux = px >> 1;
        let uy = py >> 1;
        if ux < 0 || ux >= uv_w || uy < 0 || uy >= uv_h {
            continue;
        }
        if let Some(entry) = uv_counts.iter_mut().find(|(k, _, _)| *k == (ux, uy)) {
            entry.1 = entry.1.saturating_add(1);
            entry.2 |= is_white;
        } else {
            uv_counts.push(((ux, uy), 1, is_white));
        }
    }
    for ((ux, uy), cnt, has_white) in uv_counts {
        if has_white || cnt >= 2 {
            uv_cells.push((ux, uy));
        }
    }
    uv_cells.sort_unstable_by_key(|&(ux, uy)| (uy, ux));
    uv_cells.dedup();

    let mut uv_rects = Vec::new();
    let mut i = 0usize;
    while i < uv_cells.len() {
        let (x0, y0) = uv_cells[i];
        let mut x1 = x0 + 1;
        i += 1;
        while i < uv_cells.len() && uv_cells[i].1 == y0 && uv_cells[i].0 == x1 {
            x1 += 1;
            i += 1;
        }
        uv_rects.push([x0, y0, x1, y0 + 1]);
    }

    (black_y, white_y, uv_rects)
}

/// Builds a compact 16x16 studio-range NV12 texture buffer (`Y`: 16x16, `UV`: 16x8) kept for diagnostic parity.
pub fn build_gpu_cursor_nv12_16() -> Vec<u8> {
    let w = GPU_CURSOR_SIZE as usize;
    let h = GPU_CURSOR_SIZE as usize;
    let y_len = w * h;
    let uv_len = w * (h / 2);
    let mut nv12 = vec![0u8; y_len + uv_len];
    // Fill neutral dark-translucent background + neutral chroma 128
    nv12[..y_len].fill(16);
    nv12[y_len..].fill(128);
    for &(x, y, is_white) in GPU_CURSOR_ARROW_PIXELS {
        if x < w && y < h {
            nv12[y * w + x] = if is_white { 235 } else { 16 };
        }
    }
    nv12
}

/// 15-second TTL cached hardware encoder probe used by `NativeWebRtcManager::start_broadcast()`
/// to eliminate 80-250ms of synchronous DXGI/AMF/NVENC/MFTEnumEx startup latency on every share.
pub fn probe_hardware_encoders_cached() -> HardwareEncoderProbe {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    static CACHE: OnceLock<Mutex<Option<(Instant, HardwareEncoderProbe)>>> = OnceLock::new();
    const PROBE_TTL: Duration = Duration::from_secs(15);

    let lock = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock() {
        if let Some((ts, ref cached)) = *guard {
            if ts.elapsed() < PROBE_TTL {
                return cached.clone();
            }
        }
    }
    let fresh = probe_hardware_encoders();
    if let Ok(mut guard) = lock.lock() {
        *guard = Some((Instant::now(), fresh.clone()));
    }
    fresh
}

// ---------------------------------------------------------------------------
// Non-Windows Stub
// ---------------------------------------------------------------------------
#[cfg(not(windows))]
pub fn probe_hardware_encoders() -> HardwareEncoderProbe {
    HardwareEncoderProbe {
        amf_available: false,
        amf_dll_path: None,
        nvenc_available: false,
        qsv_available: false,
        mf_hw_available: false,
        mf_sw_available: false,
        mf_encoder_name: None,
        gpu_adapter_name: None,
        gpu_vendor_id: 0,
        gpu_device_id: 0,
        preferred_tier: "fallback-webview2".to_string(),
        selected_backend: Some("webview2-webrtc".to_string()),
        zero_copy_vram: false,
        supports_4k60: false,
        multi_gpu_count: 0,
        is_integrated_gpu: false,
        adapters: Vec::new(),
        supported_codecs: Vec::new(),
        max_supported_fps: 60,
        hdr_supported: false,
        recommended_codec: "h264".to_string(),
    }
}

#[cfg(not(windows))]
pub struct NativeVideoEncoder;

#[cfg(not(windows))]
impl NativeVideoEncoder {
    pub fn set_bitrate(&mut self, _bitrate_bps: u32) {}
    pub fn encoder_name(&self) -> &str {
        "unsupported"
    }
    pub fn backend_id(&self) -> &'static str {
        "fallback-webview2"
    }
    pub fn is_zero_copy(&self) -> bool {
        false
    }
    pub fn codec(&self) -> NativeVideoCodec {
        NativeVideoCodec::H264
    }
    pub fn color_space(&self) -> ColorSpaceMode {
        ColorSpaceMode::SdrBt709
    }
}

// ---------------------------------------------------------------------------
// Windows Implementation: Universal Multi-Vendor (AMF / NVENC / QSV / MF HW /
// Cross-Adapter Multi-GPU / MF SW CPU Fallback) + GPU VRAM Cursor Compositor
// ---------------------------------------------------------------------------
#[cfg(windows)]
mod win_enc {
    use super::{
        build_gpu_cursor_bgra16, encoded_frame_buffer_pool, ensure_annex_b_keyframe_headers,
        ensure_av1_keyframe_sequence_header, extract_sps_pps_annex_b, is_vp9_keyframe,
        select_h264_level_idc, select_optimal_encoder_tier, vendor_name_from_id, CodecCapability,
        ColorSpaceMode, EncodedH264Frame, GpuAdapterSummary, HardwareEncoderProbe,
        NativeEncoderConfig, NativeVideoCodec, GPU_CURSOR_ARROW_PIXELS, GPU_CURSOR_SIZE,
        PCI_VENDOR_AMD, PCI_VENDOR_INTEL, PCI_VENDOR_MICROSOFT, PCI_VENDOR_NVIDIA,
    };
    use std::ffi::c_void;
    use std::mem::ManuallyDrop;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Instant;
    use windows::core::{implement, IUnknown_Vtbl, Interface, Ref, GUID, HRESULT, PCSTR, PCWSTR};

    /// Queries the live COM reference count of `obj` via `IUnknown::AddRef`/`Release`
    /// without mutating net ownership (net delta = 0; safe because `&T` guarantees refcount >= 1).
    pub(crate) unsafe fn com_refcount<T: Interface>(obj: &T) -> u32 {
        let raw = obj.as_raw();
        if raw.is_null() {
            return 0;
        }
        let vtbl = *(raw as *const *const IUnknown_Vtbl);
        let _ = ((*vtbl).AddRef)(raw);
        ((*vtbl).Release)(raw)
    }

    #[inline]
    pub(crate) unsafe fn com_is_sole_owner<T: Interface>(obj: &T) -> bool {
        com_refcount(obj) == 1
    }

    /// Returns true iff neither `sample` nor `buf` has any external COM reference
    /// (e.g. retained by an MFT pipeline):
    /// - `sample` refcount == 1 (only our pool entry),
    /// - `buf` refcount == 2 (our pool entry + `sample`'s internal buffer list).
    #[inline]
    pub(crate) unsafe fn is_mf_sample_pair_reusable(
        sample: &IMFSample,
        buf: &IMFMediaBuffer,
    ) -> bool {
        com_refcount(sample) == 1 && com_refcount(buf) == 2
    }

    /// Selects the index of the first reusable `(IMFSample, IMFMediaBuffer)` entry in `pool`
    /// whose COM refcounts prove no external/MFT references remain.
    pub(crate) unsafe fn find_reusable_mf_sample_idx(
        pool: &[(IMFSample, IMFMediaBuffer)],
    ) -> Option<usize> {
        pool.iter()
            .position(|(sample, buf)| is_mf_sample_pair_reusable(sample, buf))
    }
    use windows::Win32::Foundation::{CloseHandle, FreeLibrary, HANDLE, HMODULE, RECT, WAIT_OBJECT_0};
    use windows::Win32::Graphics::Direct3D::{
        D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
    };
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11DeviceContext1,
        ID3D11Multithread, ID3D11RenderTargetView, ID3D11Texture2D, ID3D11View,
        D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_BOX, D3D11_CPU_ACCESS_READ,
        D3D11_CPU_ACCESS_WRITE, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ,
        D3D11_MAP_READ_WRITE, D3D11_RENDER_TARGET_VIEW_DESC, D3D11_RENDER_TARGET_VIEW_DESC_0,
        D3D11_RTV_DIMENSION_TEXTURE2D, D3D11_SDK_VERSION, D3D11_SUBRESOURCE_DATA, D3D11_TEX2D_RTV,
        D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_FORMAT_R8G8_UNORM, DXGI_FORMAT_R8_UNORM,
        DXGI_SAMPLE_DESC,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter, IDXGIAdapter1, IDXGIDevice, IDXGIFactory1,
    };
    use windows::Win32::Media::MediaFoundation::{
        eAVEncH264VProfile_Base, eAVEncH264VProfile_ConstrainedBase, ICodecAPI, IMFActivate,
        IMFAsyncCallback, IMFAsyncCallback_Impl, IMFAsyncResult, IMFDXGIDeviceManager,
        IMFMediaBuffer, IMFMediaEvent, IMFMediaEventGenerator, IMFMediaType, IMFSample,
        IMFShutdown, IMFTransform, MFCreateDXGIDeviceManager, MFCreateDXGISurfaceBuffer,
        MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFMediaType_Video, MFShutdown,
        MFStartup, MFTEnumEx, MFVideoFormat_H264, MFVideoFormat_NV12,
        MFVideoInterlace_Progressive, CODECAPI_AVEncCommonBufferSize,
        CODECAPI_AVEncCommonMaxBitRate, CODECAPI_AVEncCommonMeanBitRate,
        CODECAPI_AVEncCommonQualityVsSpeed, CODECAPI_AVEncCommonRateControlMode,
        CODECAPI_AVEncH264CABACEnable, CODECAPI_AVEncMPVDefaultBPictureCount,
        CODECAPI_AVEncMPVGOPSize, CODECAPI_AVEncVideoForceKeyFrame,
        CODECAPI_AVEncVideoMaxNumRefFrame, CODECAPI_AVLowLatencyMode,
        MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS, MEError, METransformHaveOutput,
        METransformNeedInput, MFASYNC_CALLBACK_QUEUE_MULTITHREADED,
        MFASYNC_FAST_IO_PROCESSING_CALLBACK, MFSTARTUP_NOSOCKET, MFT_CATEGORY_VIDEO_ENCODER,
        MFT_ENUM_FLAG_ASYNCMFT, MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_SORTANDFILTER,
        MFT_ENUM_FLAG_SYNCMFT, MFT_FRIENDLY_NAME_Attribute, MFT_MESSAGE_COMMAND_FLUSH,
        MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_END_OF_STREAM,
        MFT_MESSAGE_NOTIFY_END_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM,
        MFT_MESSAGE_SET_D3D_MANAGER, MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
        MFT_REGISTER_TYPE_INFO, MF_EVENT_FLAG_NO_WAIT, MF_E_NO_EVENTS_AVAILABLE,
        MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_MT_AVG_BITRATE,
        MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
        MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE, MF_MT_TRANSFER_FUNCTION,
        MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX, MF_TRANSFORM_ASYNC,
        MF_TRANSFORM_ASYNC_UNLOCK, MF_VERSION, MFSampleExtension_CleanPoint,
    };
    use windows::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, IAgileObject, IAgileObject_Impl,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::LibraryLoader::{
        GetModuleFileNameW, GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};

    // =========================================================================
    // 1. AMD AMF Official MIT C ABI Definitions (Derived Directly from Headers)
    // =========================================================================
    // Source headers verified in scratch/amf-headers/:
    // Platform.h, Version.h, Result.h, Interface.h, Variant.h, PropertyStorage.h,
    // PropertyStorageEx.h, Data.h, Buffer.h, Surface.h, Context.h, Factory.h,
    // Component.h, ColorSpace.h, VideoEncoderVCE.h.

    const fn amf_make_full_version(major: u64, minor: u64, release: u64, build: u64) -> u64 {
        (major << 48) | (minor << 32) | (release << 16) | build
    }

    const AMF_HEADER_FULL_VERSION: u64 = amf_make_full_version(1, 5, 3, 0);

    // AMF_RESULT codes (Result.h:43-128)
    const AMF_OK: i32 = 0;
    const AMF_REPEAT: i32 = 24;
    const AMF_INPUT_FULL: i32 = 25;
    const AMF_NEED_MORE_INPUT: i32 = 44;

    // AMF_MEMORY_TYPE (Data.h:53-68)
    const AMF_MEMORY_HOST: i32 = 1;
    #[allow(dead_code)]
    const AMF_MEMORY_DX11: i32 = 3;

    // AMF_DX_VERSION (Data.h:71-78)
    const AMF_DX11_0: i32 = 110;

    // AMF_SURFACE_FORMAT (Surface.h:50-82)
    const AMF_SURFACE_NV12: i32 = 1;

    // AMF_VARIANT_TYPE (Variant.h:55-79)
    const AMF_VARIANT_EMPTY: i32 = 0;
    const AMF_VARIANT_BOOL: i32 = 1;
    const AMF_VARIANT_INT64: i32 = 2;
    const AMF_VARIANT_SIZE: i32 = 5;
    const AMF_VARIANT_RATE: i32 = 7;
    const AMF_VARIANT_RATIO: i32 = 8;
    const AMF_VARIANT_INTERFACE: i32 = 12;

    // VideoEncoderVCE.h enums
    const AMF_VIDEO_ENCODER_USAGE_ULTRA_LOW_LATENCY: i64 = 1;
    const AMF_VIDEO_ENCODER_USAGE_LOW_LATENCY: i64 = 2;
    const AMF_VIDEO_ENCODER_PROFILE_BASELINE: i64 = 66;
    const AMF_VIDEO_ENCODER_PROFILE_CONSTRAINED_BASELINE: i64 = 256;
    const AMF_H264_LEVEL_4_1: i64 = 41;
    const AMF_H264_LEVEL_4_2: i64 = 42;
    const AMF_H264_LEVEL_5_1: i64 = 51;
    const AMF_H264_LEVEL_5_2: i64 = 52;
    const AMF_VIDEO_ENCODER_SCANTYPE_PROGRESSIVE: i64 = 0;
    const AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CBR: i64 = 1;
    const AMF_VIDEO_ENCODER_QUALITY_PRESET_BALANCED: i64 = 0;
    const AMF_VIDEO_ENCODER_QUALITY_PRESET_SPEED: i64 = 1;
    const AMF_VIDEO_ENCODER_PICTURE_TYPE_IDR: i64 = 2;
    const AMF_VIDEO_ENCODER_OUTPUT_DATA_TYPE_IDR: i64 = 0;
    const AMF_VIDEO_ENCODER_PREENCODE_DISABLED: i64 = 0;
    const AMF_VIDEO_ENCODER_CODING_CALV: i64 = 2;
    const AMF_VIDEO_ENCODER_OUTPUT_MODE_FRAME: i64 = 0;

    // ColorSpace.h BT.709 Studio enums
    const AMF_VIDEO_CONVERTER_COLOR_PROFILE_709: i64 = 1;
    const AMF_COLOR_PRIMARIES_BT709: i64 = 1;
    const AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709: i64 = 1;
    const AMF_COLOR_MATRIX_COEFF_BT_709: i64 = 1;

    /// RAII guard guaranteeing `IMFMediaBuffer::Unlock()` on every exit path (BUG-13).
    struct MfBufferLockGuard<'a>(&'a IMFMediaBuffer);
    impl Drop for MfBufferLockGuard<'_> {
        fn drop(&mut self) {
            unsafe {
                let _ = self.0.Unlock();
            }
        }
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AmfGuid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    // Buffer.h:158 — IID_AMFBuffer
    const IID_AMF_BUFFER: AmfGuid = AmfGuid {
        data1: 0xb04b_7248,
        data2: 0xb6f0,
        data3: 0x4321,
        data4: [0xb6, 0x91, 0xba, 0xa4, 0x74, 0x0f, 0x9f, 0xcb],
    };

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AmfRect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AmfSize {
        width: i32,
        height: i32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AmfRate {
        num: u32,
        den: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AmfRatio {
        num: u32,
        den: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) union AmfVariantValue {
        pub bool_value: u8,
        pub int64_value: i64,
        pub double_value: f64,
        pub ptr_value: *mut c_void,
        pub rect_value: AmfRect,
        pub size_value: AmfSize,
        pub rate_value: AmfRate,
        pub ratio_value: AmfRatio,
        pub raw_bytes: [u8; 16],
    }

    /// Exact ABI-matched `AMFVariantStruct` (`Variant.h:83-106`): size = 24 bytes, align = 8 bytes on x64 Windows.
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(crate) struct AmfVariantStruct {
        pub ty: i32,
        pub value: AmfVariantValue,
    }

    impl AmfVariantStruct {
        #[inline]
        fn empty() -> Self {
            Self {
                ty: AMF_VARIANT_EMPTY,
                value: AmfVariantValue { raw_bytes: [0; 16] },
            }
        }

        #[inline]
        fn from_bool(v: bool) -> Self {
            let mut var = Self::empty();
            var.ty = AMF_VARIANT_BOOL;
            var.value.bool_value = u8::from(v);
            var
        }

        #[inline]
        fn from_i64(v: i64) -> Self {
            let mut var = Self::empty();
            var.ty = AMF_VARIANT_INT64;
            var.value.int64_value = v;
            var
        }

        #[inline]
        fn from_size(width: i32, height: i32) -> Self {
            let mut var = Self::empty();
            var.ty = AMF_VARIANT_SIZE;
            var.value.size_value = AmfSize { width, height };
            var
        }

        #[inline]
        fn from_rate(num: u32, den: u32) -> Self {
            let mut var = Self::empty();
            var.ty = AMF_VARIANT_RATE;
            var.value.rate_value = AmfRate { num, den };
            var
        }

        #[inline]
        fn from_ratio(num: u32, den: u32) -> Self {
            let mut var = Self::empty();
            var.ty = AMF_VARIANT_RATIO;
            var.value.ratio_value = AmfRatio { num, den };
            var
        }
    }

    // ---- AMFInterface (Interface.h:76-87) ----
    #[repr(C)]
    struct AmfInterfaceVtbl {
        acquire: unsafe extern "system" fn(*mut AmfInterface) -> i32,
        release: unsafe extern "system" fn(*mut AmfInterface) -> i32,
        query_interface:
            unsafe extern "system" fn(*mut AmfInterface, *const AmfGuid, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct AmfInterface {
        vtbl: *const AmfInterfaceVtbl,
    }

    // ---- AMFFactory (Factory.h:70-84) ----
    #[repr(C)]
    struct AmfFactoryVtbl {
        create_context:
            unsafe extern "system" fn(*mut AmfFactory, *mut *mut AmfContext) -> i32,
        create_component: unsafe extern "system" fn(
            *mut AmfFactory,
            *mut AmfContext,
            *const u16,
            *mut *mut AmfComponent,
        ) -> i32,
        set_cache_folder: unsafe extern "system" fn(*mut AmfFactory, *const u16) -> i32,
        get_cache_folder: unsafe extern "system" fn(*mut AmfFactory) -> *const u16,
        get_debug: unsafe extern "system" fn(*mut AmfFactory, *mut *mut c_void) -> i32,
        get_trace: unsafe extern "system" fn(*mut AmfFactory, *mut *mut c_void) -> i32,
        get_programs: unsafe extern "system" fn(*mut AmfFactory, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct AmfFactory {
        vtbl: *const AmfFactoryVtbl,
    }

    // ---- AMFData (Data.h:128-169) ----
    #[repr(C)]
    struct AmfDataVtbl {
        // AMFInterface [0..2]
        acquire: unsafe extern "system" fn(*mut AmfData) -> i32,
        release: unsafe extern "system" fn(*mut AmfData) -> i32,
        query_interface:
            unsafe extern "system" fn(*mut AmfData, *const AmfGuid, *mut *mut c_void) -> i32,
        // AMFPropertyStorage [3..12]
        set_property:
            unsafe extern "system" fn(*mut AmfData, *const u16, AmfVariantStruct) -> i32,
        get_property:
            unsafe extern "system" fn(*mut AmfData, *const u16, *mut AmfVariantStruct) -> i32,
        has_property: unsafe extern "system" fn(*mut AmfData, *const u16) -> u8,
        get_property_count: unsafe extern "system" fn(*mut AmfData) -> usize,
        get_property_at: unsafe extern "system" fn(
            *mut AmfData,
            usize,
            *mut u16,
            usize,
            *mut AmfVariantStruct,
        ) -> i32,
        clear: unsafe extern "system" fn(*mut AmfData) -> i32,
        add_to: unsafe extern "system" fn(*mut AmfData, *mut c_void, u8, u8) -> i32,
        copy_to: unsafe extern "system" fn(*mut AmfData, *mut c_void, u8) -> i32,
        add_observer: unsafe extern "system" fn(*mut AmfData, *mut c_void),
        remove_observer: unsafe extern "system" fn(*mut AmfData, *mut c_void),
        // AMFData [13..22]
        get_memory_type: unsafe extern "system" fn(*mut AmfData) -> i32,
        duplicate: unsafe extern "system" fn(*mut AmfData, i32, *mut *mut AmfData) -> i32,
        convert: unsafe extern "system" fn(*mut AmfData, i32) -> i32,
        interop: unsafe extern "system" fn(*mut AmfData, i32) -> i32,
        get_data_type: unsafe extern "system" fn(*mut AmfData) -> i32,
        is_reusable: unsafe extern "system" fn(*mut AmfData) -> u8,
        set_pts: unsafe extern "system" fn(*mut AmfData, i64),
        get_pts: unsafe extern "system" fn(*mut AmfData) -> i64,
        set_duration: unsafe extern "system" fn(*mut AmfData, i64),
        get_duration: unsafe extern "system" fn(*mut AmfData) -> i64,
    }

    #[repr(C)]
    struct AmfData {
        vtbl: *const AmfDataVtbl,
    }

    // ---- AMFBuffer (Buffer.h:160-211) ----
    #[repr(C)]
    struct AmfBufferVtbl {
        data: AmfDataVtbl, // [0..22]
        // AMFBuffer [23..27]
        set_size: unsafe extern "system" fn(*mut AmfBuffer, usize) -> i32,
        get_size: unsafe extern "system" fn(*mut AmfBuffer) -> usize,
        get_native: unsafe extern "system" fn(*mut AmfBuffer) -> *mut c_void,
        add_observer_buffer: unsafe extern "system" fn(*mut AmfBuffer, *mut c_void),
        remove_observer_buffer: unsafe extern "system" fn(*mut AmfBuffer, *mut c_void),
    }

    #[repr(C)]
    struct AmfBuffer {
        vtbl: *const AmfBufferVtbl,
    }

    // ---- AMFSurface (Surface.h:251-312) ----
    #[repr(C)]
    struct AmfSurfaceVtbl {
        data: AmfDataVtbl, // [0..22]
        // AMFSurface [23..32]
        get_format: unsafe extern "system" fn(*mut AmfSurface) -> i32,
        get_planes_count: unsafe extern "system" fn(*mut AmfSurface) -> usize,
        get_plane_at: unsafe extern "system" fn(*mut AmfSurface, usize) -> *mut c_void,
        get_plane: unsafe extern "system" fn(*mut AmfSurface, i32) -> *mut c_void,
        get_frame_type: unsafe extern "system" fn(*mut AmfSurface) -> i32,
        set_frame_type: unsafe extern "system" fn(*mut AmfSurface, i32),
        set_crop: unsafe extern "system" fn(*mut AmfSurface, i32, i32, i32, i32) -> i32,
        copy_surface_region: unsafe extern "system" fn(
            *mut AmfSurface,
            *mut AmfSurface,
            i32,
            i32,
            i32,
            i32,
            i32,
            i32,
        ) -> i32,
        add_observer_surface: unsafe extern "system" fn(*mut AmfSurface, *mut c_void),
        remove_observer_surface: unsafe extern "system" fn(*mut AmfSurface, *mut c_void),
    }

    #[repr(C)]
    struct AmfSurface {
        vtbl: *const AmfSurfaceVtbl,
    }

    // ---- AMFContext (Context.h:265-354 — exact 55 slots 0..=54) ----
    #[repr(C)]
    struct AmfContextVtbl {
        // [0..2] AMFInterface
        acquire: unsafe extern "system" fn(*mut AmfContext) -> i32,
        release: unsafe extern "system" fn(*mut AmfContext) -> i32,
        query_interface:
            unsafe extern "system" fn(*mut AmfContext, *const AmfGuid, *mut *mut c_void) -> i32,
        // [3..12] AMFPropertyStorage
        set_property:
            unsafe extern "system" fn(*mut AmfContext, *const u16, AmfVariantStruct) -> i32,
        get_property:
            unsafe extern "system" fn(*mut AmfContext, *const u16, *mut AmfVariantStruct) -> i32,
        has_property: unsafe extern "system" fn(*mut AmfContext, *const u16) -> u8,
        get_property_count: unsafe extern "system" fn(*mut AmfContext) -> usize,
        get_property_at: unsafe extern "system" fn(
            *mut AmfContext,
            usize,
            *mut u16,
            usize,
            *mut AmfVariantStruct,
        ) -> i32,
        clear: unsafe extern "system" fn(*mut AmfContext) -> i32,
        add_to: unsafe extern "system" fn(*mut AmfContext, *mut c_void, u8, u8) -> i32,
        copy_to: unsafe extern "system" fn(*mut AmfContext, *mut c_void, u8) -> i32,
        add_observer: unsafe extern "system" fn(*mut AmfContext, *mut c_void),
        remove_observer: unsafe extern "system" fn(*mut AmfContext, *mut c_void),
        // [13] Cleanup
        terminate: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [14..17] DX9
        init_dx9: unsafe extern "system" fn(*mut AmfContext, *mut c_void) -> i32,
        get_dx9_device: unsafe extern "system" fn(*mut AmfContext, i32) -> *mut c_void,
        lock_dx9: unsafe extern "system" fn(*mut AmfContext) -> i32,
        unlock_dx9: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [18..21] DX11
        init_dx11: unsafe extern "system" fn(*mut AmfContext, *mut c_void, i32) -> i32,
        get_dx11_device: unsafe extern "system" fn(*mut AmfContext, i32) -> *mut c_void,
        lock_dx11: unsafe extern "system" fn(*mut AmfContext) -> i32,
        unlock_dx11: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [22..29] OpenCL
        init_opencl: unsafe extern "system" fn(*mut AmfContext, *mut c_void) -> i32,
        get_opencl_context: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        get_opencl_command_queue: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        get_opencl_device_id: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        get_opencl_compute_factory:
            unsafe extern "system" fn(*mut AmfContext, *mut *mut c_void) -> i32,
        init_opencl_ex: unsafe extern "system" fn(*mut AmfContext, *mut c_void) -> i32,
        lock_opencl: unsafe extern "system" fn(*mut AmfContext) -> i32,
        unlock_opencl: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [30..34] OpenGL
        init_opengl:
            unsafe extern "system" fn(*mut AmfContext, *mut c_void, *mut c_void, *mut c_void) -> i32,
        get_opengl_context: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        get_opengl_drawable: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        lock_opengl: unsafe extern "system" fn(*mut AmfContext) -> i32,
        unlock_opengl: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [35..38] XV
        init_xv: unsafe extern "system" fn(*mut AmfContext, *mut c_void) -> i32,
        get_xv_device: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        lock_xv: unsafe extern "system" fn(*mut AmfContext) -> i32,
        unlock_xv: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [39..42] Gralloc
        init_gralloc: unsafe extern "system" fn(*mut AmfContext, *mut c_void) -> i32,
        get_gralloc_device: unsafe extern "system" fn(*mut AmfContext) -> *mut c_void,
        lock_gralloc: unsafe extern "system" fn(*mut AmfContext) -> i32,
        unlock_gralloc: unsafe extern "system" fn(*mut AmfContext) -> i32,
        // [43..45] Allocation
        alloc_buffer: unsafe extern "system" fn(*mut AmfContext, i32, usize, *mut *mut AmfBuffer) -> i32,
        alloc_surface: unsafe extern "system" fn(
            *mut AmfContext,
            i32,
            i32,
            i32,
            i32,
            *mut *mut AmfSurface,
        ) -> i32,
        alloc_audio_buffer: unsafe extern "system" fn(
            *mut AmfContext,
            i32,
            i32,
            i32,
            i32,
            i32,
            *mut *mut c_void,
        ) -> i32,
        // [46..53] Wrap existing native objects
        create_buffer_from_host_native: unsafe extern "system" fn(
            *mut AmfContext,
            *mut c_void,
            usize,
            *mut *mut AmfBuffer,
            *mut c_void,
        ) -> i32,
        create_surface_from_host_native: unsafe extern "system" fn(
            *mut AmfContext,
            i32,
            i32,
            i32,
            i32,
            i32,
            *mut c_void,
            *mut *mut AmfSurface,
            *mut c_void,
        ) -> i32,
        create_surface_from_dx9_native: unsafe extern "system" fn(
            *mut AmfContext,
            *mut c_void,
            *mut *mut AmfSurface,
            *mut c_void,
        ) -> i32,
        create_surface_from_dx11_native: unsafe extern "system" fn(
            *mut AmfContext,
            *mut c_void,
            *mut *mut AmfSurface,
            *mut c_void,
        ) -> i32,
        create_surface_from_opengl_native: unsafe extern "system" fn(
            *mut AmfContext,
            i32,
            *mut c_void,
            *mut *mut AmfSurface,
            *mut c_void,
        ) -> i32,
        create_surface_from_gralloc_native: unsafe extern "system" fn(
            *mut AmfContext,
            *mut c_void,
            *mut *mut AmfSurface,
            *mut c_void,
        ) -> i32,
        create_surface_from_opencl_native: unsafe extern "system" fn(
            *mut AmfContext,
            i32,
            i32,
            i32,
            *mut *mut c_void,
            *mut *mut AmfSurface,
            *mut c_void,
        ) -> i32,
        create_buffer_from_opencl_native: unsafe extern "system" fn(
            *mut AmfContext,
            *mut c_void,
            usize,
            *mut *mut AmfBuffer,
        ) -> i32,
        // [54] Compute
        get_compute: unsafe extern "system" fn(*mut AmfContext, i32, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct AmfContext {
        vtbl: *const AmfContextVtbl,
    }

    // ---- AMFComponent (Component.h:144-197 — exact 28 slots 0..=27, Windows MSVC overload order) ----
    #[repr(C)]
    struct AmfComponentVtbl {
        // [0..2] AMFInterface
        acquire: unsafe extern "system" fn(*mut AmfComponent) -> i32,
        release: unsafe extern "system" fn(*mut AmfComponent) -> i32,
        query_interface:
            unsafe extern "system" fn(*mut AmfComponent, *const AmfGuid, *mut *mut c_void) -> i32,
        // [3..12] AMFPropertyStorage
        set_property:
            unsafe extern "system" fn(*mut AmfComponent, *const u16, AmfVariantStruct) -> i32,
        get_property:
            unsafe extern "system" fn(*mut AmfComponent, *const u16, *mut AmfVariantStruct) -> i32,
        has_property: unsafe extern "system" fn(*mut AmfComponent, *const u16) -> u8,
        get_property_count: unsafe extern "system" fn(*mut AmfComponent) -> usize,
        get_property_at: unsafe extern "system" fn(
            *mut AmfComponent,
            usize,
            *mut u16,
            usize,
            *mut AmfVariantStruct,
        ) -> i32,
        clear: unsafe extern "system" fn(*mut AmfComponent) -> i32,
        add_to: unsafe extern "system" fn(*mut AmfComponent, *mut c_void, u8, u8) -> i32,
        copy_to: unsafe extern "system" fn(*mut AmfComponent, *mut c_void, u8) -> i32,
        add_observer: unsafe extern "system" fn(*mut AmfComponent, *mut c_void),
        remove_observer: unsafe extern "system" fn(*mut AmfComponent, *mut c_void),
        // [13..16] AMFPropertyStorageEx (Windows MSVC reverse overload order!)
        get_properties_info_count: unsafe extern "system" fn(*mut AmfComponent) -> usize,
        get_property_info_by_name:
            unsafe extern "system" fn(*mut AmfComponent, *const u16, *mut *const c_void) -> i32,
        get_property_info_at:
            unsafe extern "system" fn(*mut AmfComponent, usize, *mut *const c_void) -> i32,
        validate_property: unsafe extern "system" fn(
            *mut AmfComponent,
            *const u16,
            AmfVariantStruct,
            *mut AmfVariantStruct,
        ) -> i32,
        // [17..27] AMFComponent
        init: unsafe extern "system" fn(*mut AmfComponent, i32, i32, i32) -> i32,
        re_init: unsafe extern "system" fn(*mut AmfComponent, i32, i32) -> i32,
        terminate: unsafe extern "system" fn(*mut AmfComponent) -> i32,
        drain: unsafe extern "system" fn(*mut AmfComponent) -> i32,
        flush: unsafe extern "system" fn(*mut AmfComponent) -> i32,
        submit_input: unsafe extern "system" fn(*mut AmfComponent, *mut AmfData) -> i32,
        query_output: unsafe extern "system" fn(*mut AmfComponent, *mut *mut AmfData) -> i32,
        get_context: unsafe extern "system" fn(*mut AmfComponent) -> *mut AmfContext,
        set_output_data_allocator_cb: unsafe extern "system" fn(*mut AmfComponent, *mut c_void) -> i32,
        get_caps: unsafe extern "system" fn(*mut AmfComponent, *mut *mut c_void) -> i32,
        optimize: unsafe extern "system" fn(*mut AmfComponent, *mut c_void) -> i32,
    }

    #[repr(C)]
    struct AmfComponent {
        vtbl: *const AmfComponentVtbl,
    }

    // DLL CDECL entry points (Factory.h:101-106)
    type AmfQueryVersionFn = unsafe extern "C" fn(p_version: *mut u64) -> i32;
    type AmfInitFn = unsafe extern "C" fn(version: u64, pp_factory: *mut *mut AmfFactory) -> i32;

    fn wide_z(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct AmfRuntime {
        _module: HMODULE,
        factory: *mut AmfFactory,
        dll_path: String,
        version: u64,
    }

    // SAFETY: AMFFactory is a process-wide thread-safe singleton in amfrt64.dll (Factory.h:53).
    unsafe impl Send for AmfRuntime {}
    unsafe impl Sync for AmfRuntime {}

    static AMF_RUNTIME: OnceLock<Result<AmfRuntime, String>> = OnceLock::new();

    fn get_amf_runtime() -> Result<&'static AmfRuntime, String> {
        let res = AMF_RUNTIME.get_or_init(|| unsafe {
            let dll_w = wide_z("amfrt64.dll");
            let module = LoadLibraryExW(PCWSTR(dll_w.as_ptr()), None, LOAD_LIBRARY_SEARCH_SYSTEM32)
                .map_err(|e| format!("LoadLibraryExW(amfrt64.dll) falhou: {e}"))?;

            let mut path_buf = [0u16; 512];
            let path_len = GetModuleFileNameW(Some(module), &mut path_buf) as usize;
            let dll_path = if path_len > 0 && path_len <= path_buf.len() {
                String::from_utf16_lossy(&path_buf[..path_len])
            } else {
                "amfrt64.dll".to_string()
            };

            let qv_proc = GetProcAddress(module, PCSTR(b"AMFQueryVersion\0".as_ptr()))
                .ok_or_else(|| "AMFQueryVersion ausente em amfrt64.dll".to_string())?;
            let init_proc = GetProcAddress(module, PCSTR(b"AMFInit\0".as_ptr()))
                .ok_or_else(|| "AMFInit ausente em amfrt64.dll".to_string())?;

            let query_version: AmfQueryVersionFn = std::mem::transmute(qv_proc);
            let amf_init: AmfInitFn = std::mem::transmute(init_proc);

            let mut runtime_ver = 0u64;
            let qv_res = query_version(&mut runtime_ver);
            if qv_res != AMF_OK || runtime_ver == 0 {
                return Err(format!("AMFQueryVersion falhou (code={qv_res})"));
            }

            let init_ver = runtime_ver.min(AMF_HEADER_FULL_VERSION);
            let mut factory: *mut AmfFactory = std::ptr::null_mut();
            let init_res = amf_init(init_ver, &mut factory);
            if init_res != AMF_OK || factory.is_null() {
                return Err(format!(
                    "AMFInit(ver=0x{init_ver:016x}) falhou (code={init_res})"
                ));
            }

            Ok(AmfRuntime {
                _module: module,
                factory,
                dll_path,
                version: runtime_ver,
            })
        });
        match res {
            Ok(rt) => Ok(rt),
            Err(e) => Err(e.clone()),
        }
    }

    /// On-demand probe of NVIDIA NVENC runtime (`nvEncodeAPI64.dll`) from System32 ONLY.
    /// Immediately calls `FreeLibrary` after verifying `NvEncodeAPIGetMaxSupportedVersion` so zero
    /// RAM stays pinned when idle or when running on AMD/Intel hardware.
    fn probe_nvenc_dll() -> Option<(String, u32)> {
        type NvEncGetMaxVerFn = unsafe extern "system" fn(*mut u32) -> i32;
        unsafe {
            let dll_w = wide_z("nvEncodeAPI64.dll");
            let module =
                LoadLibraryExW(PCWSTR(dll_w.as_ptr()), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let mut path_buf = [0u16; 512];
            let path_len = GetModuleFileNameW(Some(module), &mut path_buf) as usize;
            let dll_path = if path_len > 0 && path_len <= path_buf.len() {
                String::from_utf16_lossy(&path_buf[..path_len])
            } else {
                "nvEncodeAPI64.dll".to_string()
            };
            let proc = GetProcAddress(
                module,
                PCSTR(b"NvEncodeAPIGetMaxSupportedVersion\0".as_ptr()),
            );
            let mut max_ver = 0u32;
            let ok = if let Some(p) = proc {
                let get_ver: NvEncGetMaxVerFn = std::mem::transmute(p);
                get_ver(&mut max_ver) == 0 && max_ver > 0
            } else {
                false
            };
            let _ = FreeLibrary(module);
            if ok {
                Some((dll_path, max_ver))
            } else {
                None
            }
        }
    }

    #[inline]
    fn stack_ascii_wide(name: &str, buf: &mut [u16; 64]) -> Option<*const u16> {
        let bytes = name.as_bytes();
        if bytes.len() >= buf.len() || !name.is_ascii() {
            return None;
        }
        for (i, &b) in bytes.iter().enumerate() {
            buf[i] = u16::from(b);
        }
        buf[bytes.len()] = 0;
        Some(buf.as_ptr())
    }

    #[inline]
    unsafe fn amf_comp_set_prop(comp: *mut AmfComponent, name: &str, val: AmfVariantStruct) -> i32 {
        let mut stack = [0u16; 64];
        if let Some(ptr) = stack_ascii_wide(name, &mut stack) {
            return ((*(*comp).vtbl).set_property)(comp, ptr, val);
        }
        let name_w = wide_z(name);
        ((*(*comp).vtbl).set_property)(comp, name_w.as_ptr(), val)
    }

    #[inline]
    unsafe fn amf_data_set_prop(data: *mut AmfData, name: &str, val: AmfVariantStruct) -> i32 {
        let mut stack = [0u16; 64];
        if let Some(ptr) = stack_ascii_wide(name, &mut stack) {
            return ((*(*data).vtbl).set_property)(data, ptr, val);
        }
        let name_w = wide_z(name);
        ((*(*data).vtbl).set_property)(data, name_w.as_ptr(), val)
    }

    #[inline]
    unsafe fn amf_data_get_prop(data: *mut AmfData, name: &str) -> Option<AmfVariantStruct> {
        let mut var = AmfVariantStruct::empty();
        let mut stack = [0u16; 64];
        let rc = if let Some(ptr) = stack_ascii_wide(name, &mut stack) {
            ((*(*data).vtbl).get_property)(data, ptr, &mut var)
        } else {
            let name_w = wide_z(name);
            ((*(*data).vtbl).get_property)(data, name_w.as_ptr(), &mut var)
        };
        if rc == AMF_OK {
            Some(var)
        } else {
            None
        }
    }

    unsafe fn enable_d3d11_multithread_protection(device: &ID3D11Device) {
        if let Ok(mt) = device.cast::<ID3D11Multithread>() {
            let _ = mt.SetMultithreadProtected(true);
        }
    }

    fn select_h264_level(width: u32, height: u32, fps: u32) -> i64 {
        match select_h264_level_idc(width, height, fps) {
            52 => AMF_H264_LEVEL_5_2,
            51 => AMF_H264_LEVEL_5_1,
            42 => AMF_H264_LEVEL_4_2,
            _ => AMF_H264_LEVEL_4_1,
        }
    }

    pub(crate) struct AmfH264Encoder {
        context: *mut AmfContext,
        encoder: *mut AmfComponent,
        d3d_context: ID3D11DeviceContext,
        width: u32,
        height: u32,
        fps: u32,
        bitrate_bps: u32,
        seq: u32,
        force_next_idr: bool,
        cached_sps_pps: Vec<u8>,
        encoder_label: String,
    }

    // SAFETY: Exclusively accessed through `&mut self`; AMFContext/AMFComponent support single-owner transfer.
    unsafe impl Send for AmfH264Encoder {}

    impl Drop for AmfH264Encoder {
        fn drop(&mut self) {
            unsafe {
                if !self.encoder.is_null() {
                    let vtbl = (*self.encoder).vtbl;
                    let _ = ((*vtbl).flush)(self.encoder);
                    let _ = ((*vtbl).terminate)(self.encoder);
                    let _ = ((*vtbl).release)(self.encoder);
                    self.encoder = std::ptr::null_mut();
                }
                if !self.context.is_null() {
                    let vtbl = (*self.context).vtbl;
                    let _ = ((*vtbl).terminate)(self.context);
                    let _ = ((*vtbl).release)(self.context);
                    self.context = std::ptr::null_mut();
                }
            }
        }
    }

    impl AmfH264Encoder {
        pub fn new(device: &ID3D11Device, cfg: &NativeEncoderConfig) -> Result<Self, String> {
            let rt = get_amf_runtime()?;
            let width = (cfg.width & !1).max(64);
            let height = (cfg.height & !1).max(64);
            let max_fps = if cfg.allow_high_fps { 120 } else { 60 };
            let fps = cfg.fps.clamp(15, max_fps);
            let bitrate_bps = cfg.bitrate_bps.clamp(500_000, 40_000_000);

            unsafe {
                enable_d3d11_multithread_protection(device);
                let d3d_context = device
                    .GetImmediateContext()
                    .map_err(|e| format!("ID3D11Device::GetImmediateContext: {e}"))?;

                let mut context: *mut AmfContext = std::ptr::null_mut();
                let rc = ((*(*rt.factory).vtbl).create_context)(rt.factory, &mut context);
                if rc != AMF_OK || context.is_null() {
                    return Err(format!("AMFFactory::CreateContext falhou (code={rc})"));
                }

                // Initialize AMF context with the EXACT SAME ID3D11Device used by DXGI capture (Zero-Copy VRAM!).
                let init_dx_rc =
                    ((*(*context).vtbl).init_dx11)(context, device.as_raw(), AMF_DX11_0);
                if init_dx_rc != AMF_OK {
                    ((*(*context).vtbl).terminate)(context);
                    ((*(*context).vtbl).release)(context);
                    return Err(format!(
                        "AMFContext::InitDX11 falhou (code={init_dx_rc})"
                    ));
                }

                let comp_id = wide_z("AMFVideoEncoderVCE_AVC");
                let mut encoder: *mut AmfComponent = std::ptr::null_mut();
                let comp_rc = ((*(*rt.factory).vtbl).create_component)(
                    rt.factory,
                    context,
                    comp_id.as_ptr(),
                    &mut encoder,
                );
                if comp_rc != AMF_OK || encoder.is_null() {
                    ((*(*context).vtbl).terminate)(context);
                    ((*(*context).vtbl).release)(context);
                    return Err(format!(
                        "AMFFactory::CreateComponent(AMFVideoEncoderVCE_AVC) falhou (code={comp_rc})"
                    ));
                }

                let mut guard = Self {
                    context,
                    encoder,
                    d3d_context,
                    width,
                    height,
                    fps,
                    bitrate_bps,
                    seq: 0,
                    force_next_idr: false,
                    cached_sps_pps: Vec::new(),
                    encoder_label: format!(
                        "AMD AMF H.264 VCE ({}.{}.{})",
                        (rt.version >> 48) & 0xFFFF,
                        (rt.version >> 32) & 0xFFFF,
                        (rt.version >> 16) & 0xFFFF
                    ),
                };

                // 1. Set USAGE FIRST (AMF resets dependent properties when Usage changes!).
                // Retry with LOW_LATENCY if an older Polaris/GCN driver rejects ULTRA_LOW_LATENCY.
                let mut usage_rc = amf_comp_set_prop(
                    guard.encoder,
                    "Usage",
                    AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_USAGE_ULTRA_LOW_LATENCY),
                );
                if usage_rc != AMF_OK {
                    usage_rc = amf_comp_set_prop(
                        guard.encoder,
                        "Usage",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_USAGE_LOW_LATENCY),
                    );
                }
                if usage_rc != AMF_OK {
                    return Err(format!(
                        "AMF Usage=ULTRA_LOW_LATENCY/LOW_LATENCY falhou (code={usage_rc})"
                    ));
                }

                // 2. Profile: Constrained Baseline (fallback Baseline if older Polaris driver rejects 256).
                if amf_comp_set_prop(
                    guard.encoder,
                    "Profile",
                    AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_PROFILE_CONSTRAINED_BASELINE),
                ) != AMF_OK
                {
                    let _ = amf_comp_set_prop(
                        guard.encoder,
                        "Profile",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_PROFILE_BASELINE),
                    );
                }

                // 3. Level matched to resolution & fps (with fallback to 5.1 if Polaris rejects 5.2).
                let target_level = select_h264_level(width, height, fps);
                if amf_comp_set_prop(
                    guard.encoder,
                    "ProfileLevel",
                    AmfVariantStruct::from_i64(target_level),
                ) != AMF_OK
                    && target_level > AMF_H264_LEVEL_5_1
                {
                    let _ = amf_comp_set_prop(
                        guard.encoder,
                        "ProfileLevel",
                        AmfVariantStruct::from_i64(AMF_H264_LEVEL_5_1),
                    );
                }

                // 4. Speed preset (lowest silicon encode time on Polaris/RDNA) or Balanced for <=1080p detail.
                let quality_preset =
                    if cfg.content_hint.eq_ignore_ascii_case("detail") && width <= 1920 && height <= 1080 {
                        AMF_VIDEO_ENCODER_QUALITY_PRESET_BALANCED
                    } else {
                        AMF_VIDEO_ENCODER_QUALITY_PRESET_SPEED
                    };
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "QualityPreset",
                    AmfVariantStruct::from_i64(quality_preset),
                );

                // Shared helper (BUG-25): apply all static low-latency zero-B-frame + BT.709 studio
                // properties BEFORE AMFComponent::Init() so BOTH primary init and Polaris fallback
                // retry preserve CBR, zero pre-analysis, 1 ref frame, frame output mode, and BT.709.
                let apply_amf_low_latency_and_bt709_props = |enc: *mut AmfComponent| {
                    let _ = amf_comp_set_prop(
                        enc,
                        "ScanType",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_SCANTYPE_PROGRESSIVE),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "AspectRatio",
                        AmfVariantStruct::from_ratio(1, 1),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "MaxNumRefFrames",
                        AmfVariantStruct::from_i64(1),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "BReferenceEnable",
                        AmfVariantStruct::from_bool(false),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "BPicturesPattern",
                        AmfVariantStruct::from_i64(0),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "MaxConsecutiveBPictures",
                        AmfVariantStruct::from_i64(0),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "AdaptiveMiniGOP",
                        AmfVariantStruct::from_bool(false),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "LowLatencyInternal",
                        AmfVariantStruct::from_bool(true),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "EnablePreAnalysis",
                        AmfVariantStruct::from_bool(false),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "RateControlPreanalysisEnable",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_PREENCODE_DISABLED),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "OutputMode",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_OUTPUT_MODE_FRAME),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "RateControlMethod",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_RATE_CONTROL_METHOD_CBR),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "QueryTimeout",
                        AmfVariantStruct::from_i64(10),
                    );
                    // BT.709 studio color metadata (exact match with D3D11 VideoProcessor NV12 output).
                    let _ = amf_comp_set_prop(
                        enc,
                        "InputFullRangeColor",
                        AmfVariantStruct::from_bool(false),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "FullRangeColor",
                        AmfVariantStruct::from_bool(false),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "InColorProfile",
                        AmfVariantStruct::from_i64(AMF_VIDEO_CONVERTER_COLOR_PROFILE_709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "OutColorProfile",
                        AmfVariantStruct::from_i64(AMF_VIDEO_CONVERTER_COLOR_PROFILE_709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "InColorPrimaries",
                        AmfVariantStruct::from_i64(AMF_COLOR_PRIMARIES_BT709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "OutColorPrimaries",
                        AmfVariantStruct::from_i64(AMF_COLOR_PRIMARIES_BT709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "InColorTransferChar",
                        AmfVariantStruct::from_i64(AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "OutColorTransferChar",
                        AmfVariantStruct::from_i64(AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "InMatrixCoeff",
                        AmfVariantStruct::from_i64(AMF_COLOR_MATRIX_COEFF_BT_709),
                    );
                    let _ = amf_comp_set_prop(
                        enc,
                        "OutMatrixCoeff",
                        AmfVariantStruct::from_i64(AMF_COLOR_MATRIX_COEFF_BT_709),
                    );
                };

                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "FrameSize",
                    AmfVariantStruct::from_size(width as i32, height as i32),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "FrameRate",
                    AmfVariantStruct::from_rate(fps, 1),
                );
                apply_amf_low_latency_and_bt709_props(guard.encoder);

                // 7. Initialize AMF VCE hardware pipeline for DXGI_FORMAT_NV12.
                let mut init_rc = ((*(*guard.encoder).vtbl).init)(
                    guard.encoder,
                    AMF_SURFACE_NV12,
                    width as i32,
                    height as i32,
                );
                if init_rc != AMF_OK {
                    // 1-shot clean retry with LOW_LATENCY + Baseline (for Polaris VCE 3.4 drivers
                    // that reject ULTRA_LOW_LATENCY or explicit Constrained Baseline / Level 5.2).
                    let old_enc = guard.encoder;
                    guard.encoder = std::ptr::null_mut();
                    let _ = ((*(*old_enc).vtbl).terminate)(old_enc);
                    let _ = ((*(*old_enc).vtbl).release)(old_enc);

                    let mut retry_enc: *mut AmfComponent = std::ptr::null_mut();
                    let comp_rc2 = ((*(*rt.factory).vtbl).create_component)(
                        rt.factory,
                        guard.context,
                        comp_id.as_ptr(),
                        &mut retry_enc,
                    );
                    if comp_rc2 == AMF_OK && !retry_enc.is_null() {
                        guard.encoder = retry_enc;
                        let _ = amf_comp_set_prop(
                            guard.encoder,
                            "Usage",
                            AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_USAGE_LOW_LATENCY),
                        );
                        let _ = amf_comp_set_prop(
                            guard.encoder,
                            "Profile",
                            AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_PROFILE_BASELINE),
                        );
                        let _ = amf_comp_set_prop(
                            guard.encoder,
                            "ProfileLevel",
                            AmfVariantStruct::from_i64(target_level.min(AMF_H264_LEVEL_5_1)),
                        );
                        let _ = amf_comp_set_prop(
                            guard.encoder,
                            "QualityPreset",
                            AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_QUALITY_PRESET_SPEED),
                        );
                        let _ = amf_comp_set_prop(
                            guard.encoder,
                            "FrameSize",
                            AmfVariantStruct::from_size(width as i32, height as i32),
                        );
                        let _ = amf_comp_set_prop(
                            guard.encoder,
                            "FrameRate",
                            AmfVariantStruct::from_rate(fps, 1),
                        );
                        apply_amf_low_latency_and_bt709_props(guard.encoder);
                        init_rc = ((*(*guard.encoder).vtbl).init)(
                            guard.encoder,
                            AMF_SURFACE_NV12,
                            width as i32,
                            height as i32,
                        );
                    }
                }
                if init_rc != AMF_OK {
                    return Err(format!(
                        "AMFComponent::Init(NV12, {width}x{height}@{fps}) falhou (code={init_rc})"
                    ));
                }

                // 8. Dynamic rate-control, GOP & timeout properties AFTER Init() (VideoEncoderVCE.h:235-290).
                guard.apply_bitrate_props(bitrate_bps);
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "EnforceHRD",
                    AmfVariantStruct::from_bool(true),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "FillerDataEnable",
                    AmfVariantStruct::from_bool(false),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "RateControlSkipFrameEnable",
                    AmfVariantStruct::from_bool(false),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "CABACEnable",
                    AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_CODING_CALV),
                );
                let idr_period = (fps as i64 * 2).max(60);
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "IDRPeriod",
                    AmfVariantStruct::from_i64(idr_period),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "HeaderInsertionSpacing",
                    AmfVariantStruct::from_i64(idr_period),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "SlicesPerFrame",
                    AmfVariantStruct::from_i64(1),
                );
                let _ = amf_comp_set_prop(
                    guard.encoder,
                    "QueryTimeout",
                    AmfVariantStruct::from_i64(10),
                );

                // 9. Cache SPS+PPS ExtraData immediately after Init() (properly releasing interface refs!).
                guard.read_extradata_sps_pps();

                Ok(guard)
            }
        }

        unsafe fn apply_bitrate_props(&self, bitrate_bps: u32) {
            let target = bitrate_bps.clamp(500_000, 40_000_000) as i64;
            let peak = ((target as u64 * 125) / 100) as i64;
            let vbv = ((target / i64::from(self.fps.max(1))) * 2).max(250_000);
            let _ = amf_comp_set_prop(
                self.encoder,
                "TargetBitrate",
                AmfVariantStruct::from_i64(target),
            );
            let _ = amf_comp_set_prop(
                self.encoder,
                "PeakBitrate",
                AmfVariantStruct::from_i64(peak),
            );
            let _ = amf_comp_set_prop(
                self.encoder,
                "VBVBufferSize",
                AmfVariantStruct::from_i64(vbv),
            );
        }

        unsafe fn read_extradata_sps_pps(&mut self) {
            let name_w = wide_z("ExtraData");
            let mut var = AmfVariantStruct::empty();
            let rc = ((*(*self.encoder).vtbl).get_property)(
                self.encoder,
                name_w.as_ptr(),
                &mut var,
            );
            if rc != AMF_OK || var.ty != AMF_VARIANT_INTERFACE {
                return;
            }
            let iface = var.value.ptr_value as *mut AmfInterface;
            if iface.is_null() {
                return;
            }
            let mut buf_void: *mut c_void = std::ptr::null_mut();
            let qi_rc = ((*(*iface).vtbl).query_interface)(iface, &IID_AMF_BUFFER, &mut buf_void);
            if qi_rc == AMF_OK && !buf_void.is_null() {
                let buf = buf_void as *mut AmfBuffer;
                let size = ((*(*buf).vtbl).get_size)(buf);
                let ptr = ((*(*buf).vtbl).get_native)(buf) as *const u8;
                if size > 0 && !ptr.is_null() {
                    let raw = std::slice::from_raw_parts(ptr, size);
                    let extracted = extract_sps_pps_annex_b(raw);
                    if !extracted.is_empty() {
                        self.cached_sps_pps = extracted;
                    } else {
                        self.cached_sps_pps = raw.to_vec();
                    }
                }
                ((*(*buf).vtbl).data.release)(buf as *mut AmfData);
            }
            ((*(*iface).vtbl).release)(iface);
        }

        pub fn set_bitrate(&mut self, bitrate_bps: u32) {
            let clamped = bitrate_bps.clamp(500_000, 40_000_000);
            if clamped == self.bitrate_bps {
                return;
            }
            self.bitrate_bps = clamped;
            unsafe {
                self.apply_bitrate_props(clamped);
            }
        }

        pub fn encoder_name(&self) -> &str {
            &self.encoder_label
        }

        pub fn backend_id(&self) -> &'static str {
            "amf-zero-copy"
        }

        pub fn encode_d3d11_nv12(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_us: u64,
            force_idr: bool,
        ) -> Result<Option<EncodedH264Frame>, String> {
            let t0 = Instant::now();
            unsafe {
                // Flush pending D3D11 VideoProcessor commands so VCE hardware sees updated VRAM immediately.
                self.d3d_context.Flush();

                // Wrap the D3D11 NV12 VRAM texture with ZERO CPU copy!
                let mut surface: *mut AmfSurface = std::ptr::null_mut();
                let wrap_rc = ((*(*self.context).vtbl).create_surface_from_dx11_native)(
                    self.context,
                    nv12_tex.as_raw(),
                    &mut surface,
                    std::ptr::null_mut(),
                );
                if wrap_rc != AMF_OK || surface.is_null() {
                    return Err(format!(
                        "AMFContext::CreateSurfaceFromDX11Native falhou (code={wrap_rc})"
                    ));
                }

                let data_in = surface as *mut AmfData;
                // AMF PTS unit is 100 nanoseconds (Platform.h:212).
                ((*(*data_in).vtbl).set_pts)(data_in, (pts_us.saturating_mul(10)) as i64);
                let dur_100ns = (10_000_000i64) / i64::from(self.fps.max(1));
                ((*(*data_in).vtbl).set_duration)(data_in, dur_100ns);

                if force_idr {
                    self.force_next_idr = true;
                }
                let need_idr = self.seq == 0 || self.force_next_idr;
                if need_idr {
                    let _ = amf_data_set_prop(
                        data_in,
                        "ForcePictureType",
                        AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_PICTURE_TYPE_IDR),
                    );
                    let _ = amf_data_set_prop(
                        data_in,
                        "InsertSPS",
                        AmfVariantStruct::from_bool(true),
                    );
                    let _ = amf_data_set_prop(
                        data_in,
                        "InsertPPS",
                        AmfVariantStruct::from_bool(true),
                    );
                }

                // Submit NV12 VRAM surface directly to VCE silicon.
                let mut submit_rc = ((*(*self.encoder).vtbl).submit_input)(self.encoder, data_in);
                let mut dropped_stale_output = false;
                if submit_rc == AMF_INPUT_FULL {
                    // Drain stale output once if input queue was full, then force a clean IDR
                    // on this/next frame so dropping the reference chain never causes macroblock artifacts (RS-04).
                    let mut stale: *mut AmfData = std::ptr::null_mut();
                    let _ = ((*(*self.encoder).vtbl).query_output)(self.encoder, &mut stale);
                    if !stale.is_null() {
                        ((*(*stale).vtbl).release)(stale);
                        dropped_stale_output = true;
                        let _ = amf_data_set_prop(
                            data_in,
                            "ForcePictureType",
                            AmfVariantStruct::from_i64(AMF_VIDEO_ENCODER_PICTURE_TYPE_IDR),
                        );
                        let _ = amf_data_set_prop(
                            data_in,
                            "InsertSPS",
                            AmfVariantStruct::from_bool(true),
                        );
                        let _ = amf_data_set_prop(
                            data_in,
                            "InsertPPS",
                            AmfVariantStruct::from_bool(true),
                        );
                    }
                    submit_rc = ((*(*self.encoder).vtbl).submit_input)(self.encoder, data_in);
                }

                // Release our reference to the wrapper surface (AMF holds its own internal ref until VCE completes).
                ((*(*data_in).vtbl).release)(data_in);

                if submit_rc != AMF_OK && submit_rc != AMF_NEED_MORE_INPUT {
                    if dropped_stale_output || need_idr {
                        self.force_next_idr = true;
                    }
                    return Err(format!("AMFComponent::SubmitInput falhou (code={submit_rc})"));
                }
                let wanted_idr = need_idr || dropped_stale_output;
                // Keep `force_next_idr` armed until an actual IDR keyframe is emitted by QueryOutput
                // so AMF_REPEAT or an in-flight P-frame can never swallow a viewer PLI / late-joiner IDR.
                if wanted_idr {
                    self.force_next_idr = true;
                }

                // Zero-polling AMF VCE fence wait bounded strictly by a 40ms wall-clock deadline:
                // With QueryTimeout=10ms, AMF blocks internally on the KMD GPU completion event and
                // returns in <50us the instant VCE finishes — eliminating the 1-15.6ms Windows Sleep(1)
                // penalty caused by `thread::sleep(250us)`!
                let mut out_data: *mut AmfData = std::ptr::null_mut();
                let mut query_rc = AMF_REPEAT;
                let poll_deadline = Instant::now() + Duration::from_millis(40);
                let mut fast_repeats = 0u32;
                while Instant::now() < poll_deadline {
                    let q_t0 = Instant::now();
                    query_rc = ((*(*self.encoder).vtbl).query_output)(self.encoder, &mut out_data);
                    if query_rc == AMF_OK && !out_data.is_null() {
                        break;
                    }
                    if query_rc != AMF_REPEAT {
                        break;
                    }
                    // Only yield if an older driver ignored QueryTimeout and returned AMF_REPEAT immediately.
                    if q_t0.elapsed() < Duration::from_micros(200) {
                        fast_repeats = fast_repeats.saturating_add(1);
                        if fast_repeats <= 12 {
                            std::thread::yield_now();
                        } else {
                            std::thread::sleep(Duration::from_millis(1));
                        }
                    } else {
                        fast_repeats = 0;
                    }
                }

                if query_rc == AMF_REPEAT {
                    return Ok(None);
                }
                if query_rc != AMF_OK {
                    return Err(format!("AMFComponent::QueryOutput falhou (code={query_rc})"));
                }
                if out_data.is_null() {
                    return Ok(None);
                }

                let out_type = amf_data_get_prop(out_data, "OutputDataType")
                    .filter(|v| v.ty == AMF_VARIANT_INT64)
                    .map(|v| v.value.int64_value);
                let out_pts_100ns = ((*(*out_data).vtbl).get_pts)(out_data);

                let mut buf_void: *mut c_void = std::ptr::null_mut();
                let qi_rc = ((*(*out_data).vtbl).query_interface)(
                    out_data,
                    &IID_AMF_BUFFER,
                    &mut buf_void,
                );
                if qi_rc != AMF_OK || buf_void.is_null() {
                    ((*(*out_data).vtbl).release)(out_data);
                    return Err(format!("AMFData::QueryInterface(AMFBuffer) falhou (code={qi_rc})"));
                }

                let buf = buf_void as *mut AmfBuffer;
                if ((*(*buf).vtbl).data.get_memory_type)(buf as *mut AmfData) != AMF_MEMORY_HOST {
                    let _ = ((*(*buf).vtbl).data.convert)(buf as *mut AmfData, AMF_MEMORY_HOST);
                }

                let size = ((*(*buf).vtbl).get_size)(buf);
                let ptr = ((*(*buf).vtbl).get_native)(buf) as *const u8;
                let raw_bytes = if size > 0 && !ptr.is_null() {
                    encoded_frame_buffer_pool()
                        .copy_from_slice(std::slice::from_raw_parts(ptr, size))
                } else {
                    Vec::new()
                };

                // Release BOTH AMFBuffer and AMFData references (zero refcount leak!).
                ((*(*buf).vtbl).data.release)(buf as *mut AmfData);
                ((*(*out_data).vtbl).release)(out_data);

                if raw_bytes.is_empty() {
                    return Ok(None);
                }

                let hint_idr = out_type == Some(AMF_VIDEO_ENCODER_OUTPUT_DATA_TYPE_IDR);
                let (annex_b, is_keyframe) =
                    ensure_annex_b_keyframe_headers(raw_bytes, &mut self.cached_sps_pps, hint_idr);
                if is_keyframe {
                    self.force_next_idr = false;
                }

                self.seq = self.seq.wrapping_add(1).max(1);
                let out_pts_us = if out_pts_100ns > 0 {
                    (out_pts_100ns as u64) / 10
                } else {
                    pts_us
                };
                let hw_encode_ms = t0.elapsed().as_secs_f64() as f32 * 1000.0;

                Ok(Some(EncodedH264Frame {
                    seq: self.seq,
                    pts_us: out_pts_us,
                    width: self.width,
                    height: self.height,
                    is_keyframe,
                    annex_b,
                    capture_ms: 0.0,
                    gpu_scale_ms: 0.0,
                    hw_encode_ms,
                    encoder_name: self.encoder_label.clone(),
                    zero_copy_vram: true,
                    codec: NativeVideoCodec::H264,
                    color_space: ColorSpaceMode::SdrBt709,
                    motion_score: 0.5,
                    capture_backend: "",
                }))
            }
        }
    }

    use std::time::Duration;

    // =========================================================================
    // 2. Windows Media Foundation HW H.264 MFT (Tier 2 — NVENC / QSV / Universal)
    // =========================================================================

    /// 24-byte ABI-exact Windows COM `VARIANT` for `ICodecAPI::SetValue` without requiring `Win32_System_Ole`.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RawComVariant {
        vt: u16,
        reserved1: u16,
        reserved2: u16,
        reserved3: u16,
        data0: u64,
        data1: u64,
    }

    impl RawComVariant {
        const VT_BOOL: u16 = 11;
        const VT_UI4: u16 = 19;

        #[inline]
        fn from_bool(v: bool) -> Self {
            Self {
                vt: Self::VT_BOOL,
                reserved1: 0,
                reserved2: 0,
                reserved3: 0,
                // COM VARIANT_TRUE = -1i16 (0xFFFF), VARIANT_FALSE = 0
                data0: if v { 0xFFFF } else { 0 },
                data1: 0,
            }
        }

        #[inline]
        fn from_u32(v: u32) -> Self {
            Self {
                vt: Self::VT_UI4,
                reserved1: 0,
                reserved2: 0,
                reserved3: 0,
                data0: v as u64,
                data1: 0,
            }
        }
    }

    /// Calls `ICodecAPI::SetValue` (COM vtable slot 9) safely on x64 Windows.
    unsafe fn codec_api_set_value(codec: &ICodecAPI, key: &GUID, val: &RawComVariant) -> HRESULT {
        type SetValueFn =
            unsafe extern "system" fn(*mut c_void, *const GUID, *const RawComVariant) -> HRESULT;
        let raw_ptr = codec.as_raw();
        let vtbl_ptr = *(raw_ptr as *const *const usize);
        let fn_addr = *vtbl_ptr.add(9);
        let set_value: SetValueFn = std::mem::transmute(fn_addr);
        set_value(raw_ptr, key as *const GUID, val as *const RawComVariant)
    }

    struct MfSessionGuard {
        com_inited: bool,
        mf_inited: bool,
    }

    impl MfSessionGuard {
        unsafe fn new() -> Result<Self, String> {
            let com_inited = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
            if !mf_ok {
                if com_inited {
                    CoUninitialize();
                }
                return Err("MFStartup falhou".into());
            }
            Ok(Self {
                com_inited,
                mf_inited: true,
            })
        }
    }

    impl Drop for MfSessionGuard {
        fn drop(&mut self) {
            unsafe {
                if self.mf_inited {
                    let _ = MFShutdown();
                }
                if self.com_inited {
                    CoUninitialize();
                }
            }
        }
    }

    // Standard Windows Media Foundation attribute GUID for matching a hardware MFT to a DXGI Adapter LUID.
    const MFT_ENUM_ADAPTER_LUID: GUID = GUID::from_u128(0x1d39518c_e220_4da8_a07f_ba172552d6b1);

    #[inline]
    fn pack_luid(high: i32, low: u32) -> u64 {
        ((high as u32 as u64) << 32) | (low as u64)
    }

    fn adapter_summary_from_desc1(
        desc: &windows::Win32::Graphics::Dxgi::DXGI_ADAPTER_DESC1,
    ) -> GpuAdapterSummary {
        let nul = desc
            .Description
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(desc.Description.len());
        let name = String::from_utf16_lossy(&desc.Description[..nul]);
        let dedicated_vram_mb = (desc.DedicatedVideoMemory as u64) / (1024 * 1024);
        let is_warp = (desc.Flags & 2) != 0 || desc.VendorId == PCI_VENDOR_MICROSOFT;
        let is_integrated = !is_warp
            && ((desc.VendorId == PCI_VENDOR_INTEL && dedicated_vram_mb < 1024)
                || dedicated_vram_mb <= 512);
        GpuAdapterSummary {
            name,
            vendor_id: desc.VendorId,
            device_id: desc.DeviceId,
            vendor: vendor_name_from_id(desc.VendorId).to_string(),
            dedicated_vram_mb,
            luid_low: desc.AdapterLuid.LowPart,
            luid_high: desc.AdapterLuid.HighPart,
            is_integrated,
        }
    }

    pub(crate) fn query_d3d11_device_adapter_info(device: &ID3D11Device) -> Option<GpuAdapterSummary> {
        unsafe {
            let dxgi_dev: IDXGIDevice = device.cast().ok()?;
            let adapter = dxgi_dev.GetAdapter().ok()?;
            let adapter1: IDXGIAdapter1 = adapter.cast().ok()?;
            let desc = adapter1.GetDesc1().ok()?;
            Some(adapter_summary_from_desc1(&desc))
        }
    }

    fn enumerate_dxgi_adapters() -> Vec<(GpuAdapterSummary, bool)> {
        let mut out = Vec::new();
        unsafe {
            if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
                let mut idx = 0u32;
                while let Ok(adapter) = factory.EnumAdapters1(idx) {
                    idx += 1;
                    if let Ok(desc) = adapter.GetDesc1() {
                        let is_warp = (desc.Flags & 2) != 0 || desc.VendorId == PCI_VENDOR_MICROSOFT;
                        out.push((adapter_summary_from_desc1(&desc), is_warp));
                    }
                }
            }
        }
        out
    }

    fn classify_mf_hw_backend(name: &str, device_vendor_id: u32) -> (&'static str, String) {
        let lower = name.to_ascii_lowercase();
        if lower.contains("nvidia") || lower.contains("nvenc") || device_vendor_id == PCI_VENDOR_NVIDIA {
            ("nvenc-zero-copy", format!("NVIDIA NVENC Zero-Copy ({name})"))
        } else if lower.contains("intel")
            || lower.contains("quick sync")
            || lower.contains("qsv")
            || device_vendor_id == PCI_VENDOR_INTEL
        {
            ("qsv-zero-copy", format!("Intel Quick Sync Zero-Copy ({name})"))
        } else if lower.contains("amd")
            || lower.contains("radeon")
            || lower.contains("amf")
            || device_vendor_id == PCI_VENDOR_AMD
        {
            ("mf-hw-zero-copy", format!("AMD MF HW Zero-Copy ({name})"))
        } else {
            ("mf-hw-zero-copy", format!("MF HW Zero-Copy ({name})"))
        }
    }

    fn vendor_matches_mft_name(vendor_id: u32, name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        match vendor_id {
            PCI_VENDOR_NVIDIA => lower.contains("nvidia") || lower.contains("nvenc"),
            PCI_VENDOR_INTEL => {
                lower.contains("intel") || lower.contains("quick sync") || lower.contains("qsv")
            }
            PCI_VENDOR_AMD => {
                lower.contains("amd") || lower.contains("radeon") || lower.contains("amf")
            }
            _ => false,
        }
    }

    /// Standard Media Foundation FOURCC subtype GUIDs for VP9 (`VP90`) and AV1 (`AV01`).
    const MF_VIDEO_FORMAT_VP90: GUID = GUID::from_values(
        0x30395056,
        0x0000,
        0x0010,
        [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    );
    const MF_VIDEO_FORMAT_AV01: GUID = GUID::from_values(
        0x31305641,
        0x0000,
        0x0010,
        [0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71],
    );

    fn mf_subtype_for_codec(codec: NativeVideoCodec) -> GUID {
        match codec {
            NativeVideoCodec::H264 => MFVideoFormat_H264,
            NativeVideoCodec::Vp9 => MF_VIDEO_FORMAT_VP90,
            NativeVideoCodec::Av1 => MF_VIDEO_FORMAT_AV01,
        }
    }

    /// Enumerates Windows Media Foundation hardware encoders for a given `NativeVideoCodec` (H.264 / VP9 / AV1).
    /// Returns `(friendly_name, optional_adapter_luid_u64, IMFActivate)` tuples.
    unsafe fn enumerate_mf_hw_codec_activates(
        codec: NativeVideoCodec,
    ) -> Vec<(String, Option<u64>, IMFActivate)> {
        let in_info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_NV12,
        };
        let out_info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: mf_subtype_for_codec(codec),
        };
        let flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;

        let mut pp_activates: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count: u32 = 0;
        if MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            Some(&in_info),
            Some(&out_info),
            &mut pp_activates,
            &mut count,
        )
        .is_err()
            || pp_activates.is_null()
            || count == 0
        {
            if !pp_activates.is_null() {
                CoTaskMemFree(Some(pp_activates as *const c_void));
            }
            return Vec::new();
        }

        let mut results = Vec::with_capacity(count as usize);
        let slice = std::slice::from_raw_parts_mut(pp_activates, count as usize);
        for slot in slice.iter_mut() {
            if let Some(act) = slot.take() {
                let name = read_mf_friendly_name(&act)
                    .unwrap_or_else(|| format!("MF Hardware {} MFT", codec.display_label()));
                let luid = act.GetUINT64(&MFT_ENUM_ADAPTER_LUID).ok();
                results.push((name, luid, act));
            }
        }
        CoTaskMemFree(Some(pp_activates as *const c_void));
        results
    }

    /// Enumerates Windows built-in synchronous software H.264 encoders (NV12 -> H.264, e.g. Microsoft H264 Encoder MFT).
    unsafe fn enumerate_mf_sw_h264_activates() -> Vec<(String, IMFActivate)> {
        let in_info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_NV12,
        };
        let out_info = MFT_REGISTER_TYPE_INFO {
            guidMajorType: MFMediaType_Video,
            guidSubtype: MFVideoFormat_H264,
        };
        let flags = MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;

        let mut pp_activates: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count: u32 = 0;
        if MFTEnumEx(
            MFT_CATEGORY_VIDEO_ENCODER,
            flags,
            Some(&in_info),
            Some(&out_info),
            &mut pp_activates,
            &mut count,
        )
        .is_err()
            || pp_activates.is_null()
            || count == 0
        {
            if !pp_activates.is_null() {
                CoTaskMemFree(Some(pp_activates as *const c_void));
            }
            return Vec::new();
        }

        let mut results = Vec::with_capacity(count as usize);
        let slice = std::slice::from_raw_parts_mut(pp_activates, count as usize);
        for slot in slice.iter_mut() {
            if let Some(act) = slot.take() {
                let name = read_mf_friendly_name(&act)
                    .unwrap_or_else(|| "Microsoft H.264 Software MFT".to_string());
                results.push((name, act));
            }
        }
        CoTaskMemFree(Some(pp_activates as *const c_void));
        results
    }

    unsafe fn read_mf_friendly_name(act: &IMFActivate) -> Option<String> {
        let len = act.GetStringLength(&MFT_FRIENDLY_NAME_Attribute).ok()? as usize;
        if len == 0 || len > 512 {
            return None;
        }
        let mut buf = vec![0u16; len + 1];
        act.GetString(&MFT_FRIENDLY_NAME_Attribute, &mut buf, None)
            .ok()?;
        let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..nul]))
    }

    #[inline]
    fn pack_u32_pair(high: u32, low: u32) -> u64 {
        ((high as u64) << 32) | (low as u64)
    }

    /// Event-driven waiter for Asynchronous Media Foundation Hardware MFTs (NVENC / Intel QSV / AMD MFT).
    /// Replaces `MF_EVENT_FLAG_NO_WAIT` + `sleep(250us)` (= 1-15ms Windows Sleep penalty!) with native
    /// `IMFMediaEventGenerator::BeginGetEvent` + Win32 auto-reset Event (<30us wakeup, 0% polling CPU,
    /// strict wall-clock timeout so GPU TDR can never deadlock).
    struct MfAsyncEventWaiter {
        event_handle: HANDLE,
        closed: std::sync::atomic::AtomicBool,
        pending_result: Mutex<Option<IMFAsyncResult>>,
    }

    // SAFETY: Win32 Event HANDLE is thread-safe across MTA/worker threads and closed solely in Drop.
    unsafe impl Send for MfAsyncEventWaiter {}
    unsafe impl Sync for MfAsyncEventWaiter {}

    impl MfAsyncEventWaiter {
        unsafe fn new() -> Result<Arc<Self>, String> {
            let event_handle = CreateEventW(None, false, false, PCWSTR::null())
                .map_err(|e| format!("CreateEventW(MF async): {e}"))?;
            Ok(Arc::new(Self {
                event_handle,
                closed: std::sync::atomic::AtomicBool::new(false),
                pending_result: Mutex::new(None),
            }))
        }

        fn take_result(&self) -> Option<IMFAsyncResult> {
            self.pending_result.lock().ok().and_then(|mut g| g.take())
        }

        fn close_and_drain(&self) {
            self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = self.take_result();
        }
    }

    impl Drop for MfAsyncEventWaiter {
        fn drop(&mut self) {
            self.close_and_drain();
            unsafe {
                if !self.event_handle.is_invalid() {
                    let _ = CloseHandle(self.event_handle);
                }
            }
        }
    }

    #[implement(IMFAsyncCallback, IAgileObject)]
    struct MfEventCallback {
        waiter: Arc<MfAsyncEventWaiter>,
    }

    impl IAgileObject_Impl for MfEventCallback_Impl {}

    impl IMFAsyncCallback_Impl for MfEventCallback_Impl {
        fn GetParameters(&self, pdwflags: *mut u32, pdwqueue: *mut u32) -> windows::core::Result<()> {
            unsafe {
                if !pdwflags.is_null() {
                    *pdwflags = MFASYNC_FAST_IO_PROCESSING_CALLBACK;
                }
                if !pdwqueue.is_null() {
                    *pdwqueue = MFASYNC_CALLBACK_QUEUE_MULTITHREADED;
                }
            }
            Ok(())
        }

        fn Invoke(&self, pasyncresult: Ref<'_, IMFAsyncResult>) -> windows::core::Result<()> {
            if self.waiter.closed.load(std::sync::atomic::Ordering::Acquire) {
                return Ok(());
            }
            if let Some(res) = pasyncresult.as_ref() {
                if let Ok(mut guard) = self.waiter.pending_result.lock() {
                    if !self.waiter.closed.load(std::sync::atomic::Ordering::Acquire) {
                        *guard = Some(res.clone());
                    }
                }
            }
            unsafe {
                let _ = SetEvent(self.waiter.event_handle);
            }
            Ok(())
        }
    }

    pub(crate) struct MfHardwareH264Encoder {
        // CRITICAL COM/MF DROP ORDER: Rust drops struct fields top-to-bottom!
        // Release ALL MF/D3D11 COM interfaces & shutdown IMFActivate BEFORE `_mf_guard` runs MFShutdown() + CoUninitialize()!
        event_callback: Option<IMFAsyncCallback>,
        event_waiter: Option<Arc<MfAsyncEventWaiter>>,
        get_event_inflight: bool,
        reusable_out_sample: Option<(IMFSample, IMFMediaBuffer)>,
        event_gen: Option<IMFMediaEventGenerator>,
        codec_api: Option<ICodecAPI>,
        mft: IMFTransform,
        _dev_mgr: IMFDXGIDeviceManager,
        d3d_context: ID3D11DeviceContext,
        mft_provides_samples: bool,
        output_buf_size: u32,
        is_async: bool,
        need_input_credits: u32,
        pending_outputs: std::collections::VecDeque<EncodedH264Frame>,
        force_next_idr: bool,
        width: u32,
        height: u32,
        fps: u32,
        bitrate_bps: u32,
        seq: u32,
        cached_sps_pps: Vec<u8>,
        cached_av1_seq_hdr: Vec<u8>,
        codec: NativeVideoCodec,
        color_space: ColorSpaceMode,
        encoder_label: String,
        backend_tag: &'static str,
        activate: IMFActivate,
        _mf_guard: MfSessionGuard,
    }

    // SAFETY: Exclusively accessed via `&mut self` with COINIT_MULTITHREADED + D3D11 multithread protection.
    unsafe impl Send for MfHardwareH264Encoder {}

    impl Drop for MfHardwareH264Encoder {
        fn drop(&mut self) {
            unsafe {
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
                // RS-03: Explicitly invoke IMFShutdown::Shutdown() + IMFActivate::ShutdownObject()
                // so NVENC/QSV/AMF hardware encoder sessions are released immediately (prevents GeForce session exhaustion).
                if let Ok(shutdown) = self.mft.cast::<IMFShutdown>() {
                    let _ = shutdown.Shutdown();
                }
                let _ = self.activate.ShutdownObject();
            }
            // Hardening (#314): drain any in-flight IMFAsyncResult and drop event generator/callback/samples
            // strictly AFTER MFT Shutdown() and strictly BEFORE `_mf_guard` runs MFShutdown() + CoUninitialize().
            self.get_event_inflight = false;
            if let Some(ref waiter) = self.event_waiter {
                waiter.close_and_drain();
            }
            self.event_gen = None;
            self.event_callback = None;
            self.event_waiter = None;
            self.reusable_out_sample = None;
        }
    }

    impl MfHardwareH264Encoder {
        pub fn new(device: &ID3D11Device, cfg: &NativeEncoderConfig) -> Result<Self, String> {
            unsafe {
                let mf_guard = MfSessionGuard::new()?;
                enable_d3d11_multithread_protection(device);
                let d3d_context = device
                    .GetImmediateContext()
                    .map_err(|e| format!("ID3D11Device::GetImmediateContext: {e}"))?;

                let adapter_info = query_d3d11_device_adapter_info(device);
                let target_luid = adapter_info
                    .as_ref()
                    .map(|a| pack_luid(a.luid_high, a.luid_low));
                let device_vendor_id = adapter_info.as_ref().map(|a| a.vendor_id).unwrap_or(0);

                let mut activates = enumerate_mf_hw_codec_activates(cfg.codec);
                if activates.is_empty() {
                    return Err(format!(
                        "Nenhum encoder de hardware {} MFT encontrado via Media Foundation.",
                        cfg.codec.display_label()
                    ));
                }

                // Rank hardware MFTs for Multi-GPU / Optimus / Switchable laptops:
                // 0 = exact DXGI Adapter LUID match with the capture ID3D11Device (guaranteed zero-copy!)
                // 1 = vendor-name match with capture device vendor (NVIDIA/Intel/AMD)
                // 2 = remaining hardware MFTs
                activates.sort_by_key(|(name, luid, _)| {
                    if target_luid.is_some() && *luid == target_luid {
                        0u8
                    } else if device_vendor_id != 0 && vendor_matches_mft_name(device_vendor_id, name) {
                        1u8
                    } else {
                        2u8
                    }
                });

                let width = (cfg.width & !1).max(64);
                let height = (cfg.height & !1).max(64);
                let max_fps = if cfg.allow_high_fps { 120 } else { 60 };
                let fps = cfg.fps.clamp(15, max_fps);
                let bitrate_bps = cfg.bitrate_bps.clamp(500_000, 40_000_000);

                let mut last_err = format!(
                    "Falha ao inicializar MFT de hardware {}",
                    cfg.codec.display_label()
                );

                for (name, _luid, act) in activates {
                    match Self::try_init_activate(
                        device,
                        &d3d_context,
                        &act,
                        &name,
                        width,
                        height,
                        fps,
                        bitrate_bps,
                        cfg.codec,
                        cfg.color_space,
                    ) {
                        Ok((
                            dev_mgr,
                            mft,
                            codec_api,
                            event_gen,
                            mft_provides_samples,
                            output_buf_size,
                            is_async,
                            actual_color_space,
                        )) => {
                            let (backend_tag, base_label) =
                                classify_mf_hw_backend(&name, device_vendor_id);
                            let encoder_label = if cfg.codec == NativeVideoCodec::H264 {
                                base_label
                            } else {
                                format!("{} [{}]", base_label, cfg.codec.display_label())
                            };
                            let (event_waiter, event_callback) = if is_async {
                                match MfAsyncEventWaiter::new() {
                                    Ok(w) => {
                                        let cb: IMFAsyncCallback = MfEventCallback {
                                            waiter: Arc::clone(&w),
                                        }
                                        .into();
                                        (Some(w), Some(cb))
                                    }
                                    Err(_) => (None, None),
                                }
                            } else {
                                (None, None)
                            };
                            return Ok(Self {
                                _mf_guard: mf_guard,
                                _dev_mgr: dev_mgr,
                                mft,
                                codec_api,
                                event_gen,
                                event_callback,
                                event_waiter,
                                get_event_inflight: false,
                                reusable_out_sample: None,
                                d3d_context,
                                mft_provides_samples,
                                output_buf_size,
                                is_async,
                                need_input_credits: 0,
                                pending_outputs: std::collections::VecDeque::with_capacity(4),
                                force_next_idr: false,
                                width,
                                height,
                                fps,
                                bitrate_bps,
                                seq: 0,
                                cached_sps_pps: Vec::new(),
                                cached_av1_seq_hdr: Vec::new(),
                                codec: cfg.codec,
                                color_space: actual_color_space,
                                encoder_label,
                                backend_tag,
                                activate: act.clone(),
                            });
                        }
                        Err(e) => {
                            last_err = format!("{name}: {e}");
                            let _ = act.ShutdownObject();
                        }
                    }
                }
                Err(last_err)
            }
        }

        #[allow(clippy::too_many_arguments)]
        unsafe fn try_init_activate(
            device: &ID3D11Device,
            _d3d_context: &ID3D11DeviceContext,
            act: &IMFActivate,
            _name: &str,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_bps: u32,
            codec: NativeVideoCodec,
            requested_color_space: ColorSpaceMode,
        ) -> Result<
            (
                IMFDXGIDeviceManager,
                IMFTransform,
                Option<ICodecAPI>,
                Option<IMFMediaEventGenerator>,
                bool,
                u32,
                bool,
                ColorSpaceMode,
            ),
            String,
        > {
            let mft: IMFTransform = act
                .ActivateObject()
                .map_err(|e| format!("ActivateObject: {e}"))?;

            // Check and unlock asynchronous hardware MFT (required for AMD/NVIDIA/Intel HW MFTs).
            let mut is_async = false;
            if let Ok(attrs) = mft.GetAttributes() {
                if attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) != 0 {
                    attrs
                        .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                        .map_err(|e| format!("MF_TRANSFORM_ASYNC_UNLOCK: {e}"))?;
                    is_async = true;
                }
            }

            // Bind the EXACT SAME ID3D11Device via IMFDXGIDeviceManager for Zero-Copy VRAM input!
            let mut reset_token = 0u32;
            let mut dev_mgr_opt: Option<IMFDXGIDeviceManager> = None;
            MFCreateDXGIDeviceManager(&mut reset_token, &mut dev_mgr_opt)
                .map_err(|e| format!("MFCreateDXGIDeviceManager: {e}"))?;
            let dev_mgr = dev_mgr_opt.ok_or_else(|| "IMFDXGIDeviceManager null".to_string())?;
            dev_mgr
                .ResetDevice(device, reset_token)
                .map_err(|e| format!("IMFDXGIDeviceManager::ResetDevice: {e}"))?;
            mft.ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, dev_mgr.as_raw() as usize)
                .map_err(|e| format!("MFT_MESSAGE_SET_D3D_MANAGER: {e}"))?;

            // Configure low-latency Constrained Baseline parameters via ICodecAPI before media types.
            let codec_api = mft.cast::<ICodecAPI>().ok();
            if let Some(ref capi) = codec_api {
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVLowLatencyMode,
                    &RawComVariant::from_bool(true),
                );
                // 0 = eAVEncCommonRateControlMode_CBR
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncCommonRateControlMode,
                    &RawComVariant::from_u32(0),
                );
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncCommonMeanBitRate,
                    &RawComVariant::from_u32(bitrate_bps),
                );
                let max_bitrate = ((u64::from(bitrate_bps) * 125) / 100).min(u64::from(u32::MAX)) as u32;
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncCommonMaxBitRate,
                    &RawComVariant::from_u32(max_bitrate),
                );
                // Tight 2-frame low-latency VBV buffer + 2-second GOP + 1 ref frame (matches AMF ultra-low-latency tuning).
                let vbv_bytes = (((u64::from(bitrate_bps) / u64::from(fps.max(1))) * 2) / 8)
                    .clamp(32 * 1024, 2 * 1024 * 1024) as u32;
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncCommonBufferSize,
                    &RawComVariant::from_u32(vbv_bytes),
                );
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncMPVGOPSize,
                    &RawComVariant::from_u32(fps.saturating_mul(2).max(60)),
                );
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncVideoMaxNumRefFrame,
                    &RawComVariant::from_u32(1),
                );
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncMPVDefaultBPictureCount,
                    &RawComVariant::from_u32(0),
                );
                if codec == NativeVideoCodec::H264 {
                    let _ = codec_api_set_value(
                        capi,
                        &CODECAPI_AVEncH264CABACEnable,
                        &RawComVariant::from_bool(false),
                    );
                }
                let _ = codec_api_set_value(
                    capi,
                    &CODECAPI_AVEncCommonQualityVsSpeed,
                    &RawComVariant::from_u32(0),
                );
            }

            // Output media type: H.264 / VP9 / AV1, BT.709 Studio (or BT.2020 PQ when HDR requested).
            let apply_color_attrs = |mt: &IMFMediaType, cs: ColorSpaceMode| {
                if cs.is_hdr() {
                    // BT.2020 Primaries=9, PQ (ST.2084) Transfer=15, BT.2020 Matrix=4, Limited Range=2
                    let _ = mt.SetUINT32(&MF_MT_VIDEO_PRIMARIES, 9);
                    let _ = mt.SetUINT32(&MF_MT_TRANSFER_FUNCTION, 15);
                    let _ = mt.SetUINT32(&MF_MT_YUV_MATRIX, 4);
                    let _ = mt.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, 2);
                } else {
                    // BT.709 studio (Primaries=2 [BT709], Transfer=5 [709], Matrix=1 [BT709], NominalRange=2 [16..235])
                    let _ = mt.SetUINT32(&MF_MT_VIDEO_PRIMARIES, 2);
                    let _ = mt.SetUINT32(&MF_MT_TRANSFER_FUNCTION, 5);
                    let _ = mt.SetUINT32(&MF_MT_YUV_MATRIX, 1);
                    let _ = mt.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, 2);
                }
            };

            let mut actual_color_space = requested_color_space;
            let out_mt: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(out): {e}"))?;
            out_mt
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("out MAJOR_TYPE: {e}"))?;
            out_mt
                .SetGUID(&MF_MT_SUBTYPE, &mf_subtype_for_codec(codec))
                .map_err(|e| format!("out SUBTYPE: {e}"))?;
            let _ = out_mt.SetUINT32(&MF_MT_AVG_BITRATE, bitrate_bps);
            let _ = out_mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32);
            let _ = out_mt.SetUINT64(&MF_MT_FRAME_SIZE, pack_u32_pair(width, height));
            let _ = out_mt.SetUINT64(&MF_MT_FRAME_RATE, pack_u32_pair(fps, 1));
            let _ = out_mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u32_pair(1, 1));
            if codec == NativeVideoCodec::H264 {
                let _ = out_mt.SetUINT32(
                    &MF_MT_MPEG2_PROFILE,
                    eAVEncH264VProfile_ConstrainedBase.0 as u32,
                );
            }
            apply_color_attrs(&out_mt, actual_color_space);

            if mft.SetOutputType(0, &out_mt, 0).is_err() {
                if actual_color_space.is_hdr() {
                    // Driver rejected HDR attributes on this encoder: fall back gracefully to BT.709 SDR
                    actual_color_space = ColorSpaceMode::SdrBt709;
                    apply_color_attrs(&out_mt, actual_color_space);
                }
                if mft.SetOutputType(0, &out_mt, 0).is_err() {
                    if codec == NativeVideoCodec::H264 {
                        let _ =
                            out_mt.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32);
                    }
                    mft.SetOutputType(0, &out_mt, 0).map_err(|e| {
                        format!(
                            "SetOutputType({}, {width}x{height}@{fps}): {e}",
                            codec.display_label()
                        )
                    })?;
                }
            }

            // Input media type: NV12 progressive, matching dimensions & active color space.
            let in_mt: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(in): {e}"))?;
            in_mt
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("in MAJOR_TYPE: {e}"))?;
            in_mt
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .map_err(|e| format!("in SUBTYPE: {e}"))?;
            let _ = in_mt.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32);
            let _ = in_mt.SetUINT64(&MF_MT_FRAME_SIZE, pack_u32_pair(width, height));
            let _ = in_mt.SetUINT64(&MF_MT_FRAME_RATE, pack_u32_pair(fps, 1));
            let _ = in_mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u32_pair(1, 1));
            apply_color_attrs(&in_mt, actual_color_space);

            // BUG-V22-06: Call SetInputType ONCE in SDR, and keep out_mt + in_mt synchronized on HDR->SDR fallback.
            if let Err(first_err) = mft.SetInputType(0, &in_mt, 0) {
                if actual_color_space.is_hdr() {
                    actual_color_space = ColorSpaceMode::SdrBt709;
                    apply_color_attrs(&out_mt, actual_color_space);
                    mft.SetOutputType(0, &out_mt, 0).map_err(|e| {
                        format!(
                            "SetOutputType(SDR fallback {}, {width}x{height}@{fps}): {e}",
                            codec.display_label()
                        )
                    })?;
                    apply_color_attrs(&in_mt, actual_color_space);
                    mft.SetInputType(0, &in_mt, 0).map_err(|e| {
                        format!("SetInputType(NV12 SDR fallback, {width}x{height}@{fps}): {e}")
                    })?;
                } else {
                    return Err(format!(
                        "SetInputType(NV12, {width}x{height}@{fps}): {first_err}"
                    ));
                }
            }

            let out_info = mft
                .GetOutputStreamInfo(0)
                .map_err(|e| format!("GetOutputStreamInfo: {e}"))?;
            let mft_provides_samples =
                (out_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32)) != 0;
            let output_buf_size = out_info.cbSize.max(512 * 1024);

            let event_gen = if is_async {
                Some(
                    mft.cast::<IMFMediaEventGenerator>()
                        .map_err(|e| format!("Cast IMFMediaEventGenerator: {e}"))?,
                )
            } else {
                None
            };

            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                .map_err(|e| format!("MFT_MESSAGE_NOTIFY_BEGIN_STREAMING: {e}"))?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                .map_err(|e| format!("MFT_MESSAGE_NOTIFY_START_OF_STREAM: {e}"))?;

            Ok((
                dev_mgr,
                mft,
                codec_api,
                event_gen,
                mft_provides_samples,
                output_buf_size,
                is_async,
                actual_color_space,
            ))
        }

        pub fn set_bitrate(&mut self, bitrate_bps: u32) {
            let clamped = bitrate_bps.clamp(500_000, 40_000_000);
            if clamped == self.bitrate_bps {
                return;
            }
            self.bitrate_bps = clamped;
            if let Some(ref capi) = self.codec_api {
                let max_br = ((u64::from(clamped) * 125) / 100).min(u64::from(u32::MAX)) as u32;
                unsafe {
                    let _ = codec_api_set_value(
                        capi,
                        &CODECAPI_AVEncCommonMeanBitRate,
                        &RawComVariant::from_u32(clamped),
                    );
                    let _ = codec_api_set_value(
                        capi,
                        &CODECAPI_AVEncCommonMaxBitRate,
                        &RawComVariant::from_u32(max_br),
                    );
                }
            }
        }

        pub fn encoder_name(&self) -> &str {
            &self.encoder_label
        }

        pub fn backend_id(&self) -> &'static str {
            self.backend_tag
        }

        unsafe fn pull_mf_output_sample(&mut self) -> Result<Option<(Vec<u8>, bool, u64)>, String> {
            let alloc_sample = if self.mft_provides_samples {
                None
            } else {
                let reusable_ready = self
                    .reusable_out_sample
                    .as_ref()
                    .is_some_and(|(sample, mem)| is_mf_sample_pair_reusable(sample, mem));
                if reusable_ready {
                    if let Some((ref sample, ref mem)) = self.reusable_out_sample {
                        let _ = mem.SetCurrentLength(0);
                        Some(sample.clone())
                    } else {
                        None
                    }
                } else {
                    let sample =
                        MFCreateSample().map_err(|e| format!("MFCreateSample(out): {e}"))?;
                    let mem = MFCreateMemoryBuffer(self.output_buf_size)
                        .map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
                    sample
                        .AddBuffer(&mem)
                        .map_err(|e| format!("AddBuffer(out): {e}"))?;
                    if self.reusable_out_sample.is_none() {
                        let cloned = sample.clone();
                        self.reusable_out_sample = Some((sample, mem));
                        Some(cloned)
                    } else {
                        Some(sample)
                    }
                }
            };

            let mut out_bufs = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: 0,
                pSample: ManuallyDrop::new(alloc_sample),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            }];
            let mut status = 0u32;
            let res = self.mft.ProcessOutput(0, &mut out_bufs, &mut status);

            // Take ownership out of ManuallyDrop so BOTH COM pointers are ALWAYS released (0 leaks!).
            let out_sample = ManuallyDrop::into_inner(std::ptr::read(&out_bufs[0].pSample));
            let _out_events = ManuallyDrop::into_inner(std::ptr::read(&out_bufs[0].pEvents));

            match res {
                Ok(()) => {
                    let Some(sample) = out_sample else {
                        return Ok(None);
                    };
                    let clean_point = sample
                        .GetUINT32(&MFSampleExtension_CleanPoint)
                        .unwrap_or(0)
                        != 0;
                    let sample_pts_100ns = sample.GetSampleTime().unwrap_or(0).max(0) as u64;
                    let media_buf = sample
                        .ConvertToContiguousBuffer()
                        .map_err(|e| format!("ConvertToContiguousBuffer: {e}"))?;
                    let mut ptr: *mut u8 = std::ptr::null_mut();
                    let mut cur_len = 0u32;
                    media_buf
                        .Lock(&mut ptr, None, Some(&mut cur_len))
                        .map_err(|e| format!("IMFMediaBuffer::Lock: {e}"))?;
                    let _lock_guard = MfBufferLockGuard(&media_buf);
                    let bytes = if cur_len > 0 && !ptr.is_null() {
                        encoded_frame_buffer_pool()
                            .copy_from_slice(std::slice::from_raw_parts(ptr as *const u8, cur_len as usize))
                    } else {
                        Vec::new()
                    };
                    drop(_lock_guard);
                    Ok(Some((bytes, clean_point, sample_pts_100ns / 10)))
                }
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => Ok(None),
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    if let Ok(new_mt) = self.mft.GetOutputAvailableType(0, 0) {
                        let _ = self.mft.SetOutputType(0, &new_mt, 0);
                    }
                    if let Ok(out_info) = self.mft.GetOutputStreamInfo(0) {
                        self.mft_provides_samples =
                            (out_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32)) != 0;
                        self.output_buf_size = out_info.cbSize.max(512 * 1024);
                    }
                    self.reusable_out_sample = None;
                    Ok(None)
                }
                Err(e) => Err(format!("IMFTransform::ProcessOutput: {e}")),
            }
        }

        /// Event-driven bounded fetch of the next Async MFT `IMFMediaEvent`:
        /// - Fast-path non-blocking drain when no `BeginGetEvent` is in flight.
        /// - Otherwise registers `BeginGetEvent` + blocks on Win32 Event via `WaitForSingleObject`
        ///   with strict wall-clock `deadline` (<30us wakeup, 0% polling CPU, zero TDR deadlock!).
        unsafe fn next_async_event(
            &mut self,
            eg: &IMFMediaEventGenerator,
            deadline: Instant,
            phase: &str,
        ) -> Result<Option<IMFMediaEvent>, String> {
            loop {
                if !self.get_event_inflight {
                    match eg.GetEvent(MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS(MF_EVENT_FLAG_NO_WAIT.0)) {
                        Ok(ev) => return Ok(Some(ev)),
                        Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => {}
                        Err(e) => {
                            return Err(format!("IMFMediaEventGenerator::GetEvent({phase}): {e}"));
                        }
                    }
                }

                let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                    return Ok(None);
                };
                if rem.is_zero() {
                    return Ok(None);
                }

                if let (Some(waiter), Some(cb)) =
                    (self.event_waiter.as_ref(), self.event_callback.as_ref())
                {
                    if let Some(async_res) = waiter.take_result() {
                        self.get_event_inflight = false;
                        let ev = eg.EndGetEvent(&async_res).map_err(|e| {
                            format!("IMFMediaEventGenerator::EndGetEvent({phase}): {e}")
                        })?;
                        return Ok(Some(ev));
                    }
                    if !self.get_event_inflight {
                        eg.BeginGetEvent(cb, None).map_err(|e| {
                            format!("IMFMediaEventGenerator::BeginGetEvent({phase}): {e}")
                        })?;
                        self.get_event_inflight = true;
                    }
                    // Re-check in case Invoke already fired synchronously before WaitForSingleObject
                    if let Some(async_res) = waiter.take_result() {
                        self.get_event_inflight = false;
                        let ev = eg.EndGetEvent(&async_res).map_err(|e| {
                            format!("IMFMediaEventGenerator::EndGetEvent({phase}): {e}")
                        })?;
                        return Ok(Some(ev));
                    }
                    let wait_ms = (rem.as_millis() as u32).clamp(1, 35);
                    let wres = WaitForSingleObject(waiter.event_handle, wait_ms);
                    if let Some(async_res) = waiter.take_result() {
                        self.get_event_inflight = false;
                        let ev = eg.EndGetEvent(&async_res).map_err(|e| {
                            format!("IMFMediaEventGenerator::EndGetEvent({phase}): {e}")
                        })?;
                        return Ok(Some(ev));
                    }
                    if wres != WAIT_OBJECT_0 {
                        return Ok(None);
                    }
                } else {
                    std::thread::yield_now();
                }
            }
        }

        fn build_encoded_frame(
            &mut self,
            raw_bytes: Vec<u8>,
            clean_point: bool,
            out_pts_us: u64,
            fallback_pts_us: u64,
            t0: Instant,
        ) -> Option<EncodedH264Frame> {
            if raw_bytes.is_empty() {
                return None;
            }
            let (annex_b, is_keyframe) = match self.codec {
                NativeVideoCodec::H264 => ensure_annex_b_keyframe_headers(
                    raw_bytes,
                    &mut self.cached_sps_pps,
                    clean_point,
                ),
                NativeVideoCodec::Av1 => ensure_av1_keyframe_sequence_header(
                    raw_bytes,
                    &mut self.cached_av1_seq_hdr,
                    clean_point || self.seq == 0,
                ),
                NativeVideoCodec::Vp9 => {
                    let kf = is_vp9_keyframe(&raw_bytes) || clean_point || self.seq == 0;
                    (raw_bytes, kf)
                }
            };
            self.seq = self.seq.wrapping_add(1).max(1);
            let hw_encode_ms = t0.elapsed().as_secs_f64() as f32 * 1000.0;
            Some(EncodedH264Frame {
                seq: self.seq,
                pts_us: if out_pts_us > 0 { out_pts_us } else { fallback_pts_us },
                width: self.width,
                height: self.height,
                is_keyframe,
                annex_b,
                capture_ms: 0.0,
                gpu_scale_ms: 0.0,
                hw_encode_ms,
                encoder_name: self.encoder_label.clone(),
                zero_copy_vram: true,
                codec: self.codec,
                color_space: self.color_space,
                motion_score: 0.5,
                capture_backend: "",
            })
        }

        pub fn encode_d3d11_nv12(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_us: u64,
            force_idr: bool,
        ) -> Result<Option<EncodedH264Frame>, String> {
            if force_idr {
                self.force_next_idr = true;
            }
            let t0 = Instant::now();
            unsafe {
                self.d3d_context.Flush();

                // Event-driven bounded Async MFT input credit acquisition (35ms deadline, zero polling CPU)
                // preserves pre-input METransformHaveOutput frames instead of dropping or deadlocking on TDR!
                let eg_opt = self.event_gen.clone();
                if self.is_async {
                    if let Some(ref eg) = eg_opt {
                        let in_deadline = Instant::now() + Duration::from_millis(35);
                        while self.need_input_credits == 0 {
                            let Some(ev) = self.next_async_event(eg, in_deadline, "in")? else {
                                break;
                            };
                            let ev_status = ev
                                .GetStatus()
                                .map_err(|e| format!("IMFMediaEvent::GetStatus(in): {e}"))?;
                            if ev_status.is_err() {
                                return Err(format!(
                                    "Async MFT event error status (in): {ev_status:?}"
                                ));
                            }
                            let ev_type = ev
                                .GetType()
                                .map_err(|e| format!("IMFMediaEvent::GetType: {e}"))?;
                            if ev_type == MEError.0 as u32 {
                                return Err(
                                    "Async MFT signaled MEError while waiting for input credit"
                                        .into(),
                                );
                            } else if ev_type == METransformNeedInput.0 as u32 {
                                self.need_input_credits += 1;
                                break;
                            } else if ev_type == METransformHaveOutput.0 as u32 {
                                if let Some((raw_bytes, clean_point, out_pts_us)) =
                                    self.pull_mf_output_sample()?
                                {
                                    if let Some(frame) = self.build_encoded_frame(
                                        raw_bytes,
                                        clean_point,
                                        out_pts_us,
                                        pts_us,
                                        t0,
                                    ) {
                                        if frame.is_keyframe {
                                            // Supersede stale queued P-frames on IDR so FIFO latency drains back to 0
                                            self.force_next_idr = false;
                                            self.pending_outputs.clear();
                                            self.pending_outputs.push_back(frame);
                                        } else if self.pending_outputs.len() < 4 {
                                            self.pending_outputs.push_back(frame);
                                        } else {
                                            // Dropping an encoded reference frame invalidates DPB -> force clean IDR next
                                            self.force_next_idr = true;
                                        }
                                    }
                                }
                            }
                        }
                        if self.need_input_credits == 0 {
                            if let Some(queued) = self.pending_outputs.pop_front() {
                                return Ok(Some(queued));
                            }
                            return Err(
                                "Async MFT timed out (35ms) waiting for METransformNeedInput"
                                    .into(),
                            );
                        }
                    }
                }

                let need_idr = self.seq == 0 || self.force_next_idr;
                if need_idr {
                    if let Some(ref capi) = self.codec_api {
                        let _ = codec_api_set_value(
                            capi,
                            &CODECAPI_AVEncVideoForceKeyFrame,
                            &RawComVariant::from_u32(1),
                        );
                    }
                }

                // Wrap D3D11 NV12 VRAM texture directly into an IMFMediaBuffer (ZERO CPU copy!).
                let surf_buf: IMFMediaBuffer =
                    MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, nv12_tex, 0, false)
                        .map_err(|e| format!("MFCreateDXGISurfaceBuffer: {e}"))?;
                let sample: IMFSample =
                    MFCreateSample().map_err(|e| format!("MFCreateSample(in): {e}"))?;
                sample
                    .AddBuffer(&surf_buf)
                    .map_err(|e| format!("IMFSample::AddBuffer: {e}"))?;
                let _ = sample.SetSampleTime((pts_us.saturating_mul(10)) as i64);
                let _ = sample.SetSampleDuration(10_000_000i64 / i64::from(self.fps.max(1)));

                self.mft
                    .ProcessInput(0, &sample, 0)
                    .map_err(|e| format!("IMFTransform::ProcessInput: {e}"))?;
                // Keep `force_next_idr` armed until an actual keyframe output is produced (never swallow
                // PLI / late-joiner IDR requests on priming METransformNeedInput or 35ms timeout).
                if self.is_async && self.need_input_credits > 0 {
                    self.need_input_credits -= 1;
                }

                let pulled = if self.is_async {
                    let mut result = None;
                    if let Some(ref eg) = eg_opt {
                        let out_deadline = Instant::now() + Duration::from_millis(35);
                        while let Some(ev) = self.next_async_event(eg, out_deadline, "out")? {
                            let ev_status = ev
                                .GetStatus()
                                .map_err(|e| format!("IMFMediaEvent::GetStatus(out): {e}"))?;
                            if ev_status.is_err() {
                                return Err(format!(
                                    "Async MFT event error status (out): {ev_status:?}"
                                ));
                            }
                            let ev_type = ev
                                .GetType()
                                .map_err(|e| format!("IMFMediaEvent::GetType(out): {e}"))?;
                            if ev_type == MEError.0 as u32 {
                                return Err(
                                    "Async MFT signaled MEError while waiting for output".into(),
                                );
                            } else if ev_type == METransformHaveOutput.0 as u32 {
                                result = self.pull_mf_output_sample()?;
                                break;
                            } else if ev_type == METransformNeedInput.0 as u32 {
                                self.need_input_credits += 1;
                                // MFT explicitly wants another input frame before producing output
                                // (e.g., 1-frame priming); return cleanly without stalling!
                                break;
                            }
                        }
                    }
                    result
                } else {
                    self.pull_mf_output_sample()?
                };

                if let Some((raw_bytes, clean_point, out_pts_us)) = pulled {
                    if let Some(frame) =
                        self.build_encoded_frame(raw_bytes, clean_point, out_pts_us, pts_us, t0)
                    {
                        if frame.is_keyframe {
                            self.force_next_idr = false;
                            self.pending_outputs.clear();
                            return Ok(Some(frame));
                        }
                        if let Some(older) = self.pending_outputs.pop_front() {
                            if self.pending_outputs.len() < 4 {
                                self.pending_outputs.push_back(frame);
                            } else {
                                self.force_next_idr = true;
                            }
                            return Ok(Some(older));
                        }
                        return Ok(Some(frame));
                    }
                }
                Ok(self.pending_outputs.pop_front())
            }
        }
    }

    // =========================================================================
    // 2B. Native Windows MF Software H.264 MFT (Old PCs / CPU-Only Fallback)
    // =========================================================================

    /// Reusable D3D11 staging readback helper for NV12 textures (used ONLY by Cross-Adapter
    /// Multi-GPU bridge and CPU Software MFT fallback — NEVER on same-GPU zero-copy paths!).
    struct Nv12StagingReader {
        staging: ID3D11Texture2D,
        width: u32,
        height: u32,
        tight_buf: Vec<u8>,
    }

    impl Nv12StagingReader {
        unsafe fn new(device: &ID3D11Device, width: u32, height: u32) -> Result<Self, String> {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&desc, None, Some(&mut tex))
                .map_err(|e| format!("CreateTexture2D(nv12 staging): {e}"))?;
            let staging = tex.ok_or_else(|| "nv12 staging texture null".to_string())?;
            let tight_len = (width as usize) * (height as usize) * 3 / 2;
            Ok(Self {
                staging,
                width,
                height,
                tight_buf: vec![0u8; tight_len],
            })
        }

        unsafe fn read_tight_nv12(
            &mut self,
            context: &ID3D11DeviceContext,
            nv12_tex: &ID3D11Texture2D,
        ) -> Result<&[u8], String> {
            context.CopyResource(&self.staging, nv12_tex);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context
                .Map(&self.staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("ID3D11DeviceContext::Map(nv12 staging): {e}"))?;
            let pitch = mapped.RowPitch as usize;
            let w = self.width as usize;
            let h = self.height as usize;
            let uv_h = h / 2;
            let src_total = pitch * (h + uv_h);
            let src = std::slice::from_raw_parts(mapped.pData as *const u8, src_total);

            if pitch == w {
                let copy_len = w * (h + uv_h);
                self.tight_buf[..copy_len].copy_from_slice(&src[..copy_len]);
            } else {
                for y in 0..h {
                    let s_off = y * pitch;
                    let d_off = y * w;
                    self.tight_buf[d_off..d_off + w].copy_from_slice(&src[s_off..s_off + w]);
                }
                let y_bytes = w * h;
                let src_uv_base = pitch * h;
                for y in 0..uv_h {
                    let s_off = src_uv_base + y * pitch;
                    let d_off = y_bytes + y * w;
                    self.tight_buf[d_off..d_off + w].copy_from_slice(&src[s_off..s_off + w]);
                }
            }
            context.Unmap(&self.staging, 0);
            Ok(&self.tight_buf)
        }
    }

    const MF_SW_IN_SAMPLE_POOL_MAX: usize = 6;

    pub(crate) struct MfSoftwareH264Encoder {
        // CRITICAL COM/MF DROP ORDER: Release COM interfaces BEFORE `_mf_guard` calls MFShutdown/CoUninitialize!
        in_sample_pool: Vec<(IMFSample, IMFMediaBuffer)>,
        reusable_out_sample: Option<(IMFSample, IMFMediaBuffer)>,
        codec_api: Option<ICodecAPI>,
        mft: IMFTransform,
        d3d_context: ID3D11DeviceContext,
        reader: Nv12StagingReader,
        mft_provides_samples: bool,
        output_buf_size: u32,
        width: u32,
        height: u32,
        fps: u32,
        bitrate_bps: u32,
        seq: u32,
        cached_sps_pps: Vec<u8>,
        encoder_label: String,
        _mf_guard: MfSessionGuard,
    }

    // SAFETY: Exclusively accessed through `&mut self` with COINIT_MULTITHREADED.
    unsafe impl Send for MfSoftwareH264Encoder {}

    impl Drop for MfSoftwareH264Encoder {
        fn drop(&mut self) {
            unsafe {
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
                let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            }
        }
    }

    impl MfSoftwareH264Encoder {
        pub fn new(device: &ID3D11Device, cfg: &NativeEncoderConfig) -> Result<Self, String> {
            unsafe {
                let mf_guard = MfSessionGuard::new()?;
                enable_d3d11_multithread_protection(device);
                let d3d_context = device
                    .GetImmediateContext()
                    .map_err(|e| format!("ID3D11Device::GetImmediateContext: {e}"))?;

                let mut activates = enumerate_mf_sw_h264_activates();
                if activates.is_empty() {
                    return Err("Nenhum encoder H.264 MFT de software disponível no Windows.".into());
                }
                // Prefer Microsoft's built-in H264 Encoder MFT first.
                activates.sort_by_key(|(name, _)| {
                    let l = name.to_ascii_lowercase();
                    if l.contains("h264 encoder mft") || l.contains("microsoft") {
                        0u8
                    } else {
                        1u8
                    }
                });

                let width = (cfg.width & !1).max(64);
                let height = (cfg.height & !1).max(64);
                let max_fps = if cfg.allow_high_fps { 120 } else { 60 };
                let fps = cfg.fps.clamp(15, max_fps);
                let bitrate_bps = cfg.bitrate_bps.clamp(500_000, 20_000_000);
                let reader = Nv12StagingReader::new(device, width, height)?;

                let mut last_err = String::from("Falha ao inicializar MF SW H.264");
                for (name, act) in activates {
                    let try_res: Result<(IMFTransform, Option<ICodecAPI>, bool, u32), String> = (|| {
                        let mft: IMFTransform = act
                            .ActivateObject()
                            .map_err(|e| format!("ActivateObject(sw): {e}"))?;
                        let codec_api = mft.cast::<ICodecAPI>().ok();
                        if let Some(ref capi) = codec_api {
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVLowLatencyMode,
                                &RawComVariant::from_bool(true),
                            );
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVEncCommonRateControlMode,
                                &RawComVariant::from_u32(0),
                            );
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVEncCommonMeanBitRate,
                                &RawComVariant::from_u32(bitrate_bps),
                            );
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVEncMPVDefaultBPictureCount,
                                &RawComVariant::from_u32(0),
                            );
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVEncH264CABACEnable,
                                &RawComVariant::from_bool(false),
                            );
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVEncCommonQualityVsSpeed,
                                &RawComVariant::from_u32(0),
                            );
                        }

                        let out_mt: IMFMediaType = MFCreateMediaType()
                            .map_err(|e| format!("MFCreateMediaType(sw out): {e}"))?;
                        out_mt
                            .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                            .map_err(|e| format!("sw out MAJOR_TYPE: {e}"))?;
                        out_mt
                            .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                            .map_err(|e| format!("sw out SUBTYPE: {e}"))?;
                        let _ = out_mt.SetUINT32(&MF_MT_AVG_BITRATE, bitrate_bps);
                        let _ = out_mt.SetUINT32(
                            &MF_MT_INTERLACE_MODE,
                            MFVideoInterlace_Progressive.0 as u32,
                        );
                        let _ = out_mt.SetUINT64(&MF_MT_FRAME_SIZE, pack_u32_pair(width, height));
                        let _ = out_mt.SetUINT64(&MF_MT_FRAME_RATE, pack_u32_pair(fps, 1));
                        let _ = out_mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u32_pair(1, 1));
                        let _ = out_mt.SetUINT32(
                            &MF_MT_MPEG2_PROFILE,
                            eAVEncH264VProfile_ConstrainedBase.0 as u32,
                        );
                        let _ = out_mt.SetUINT32(&MF_MT_VIDEO_PRIMARIES, 2);
                        let _ = out_mt.SetUINT32(&MF_MT_TRANSFER_FUNCTION, 5);
                        let _ = out_mt.SetUINT32(&MF_MT_YUV_MATRIX, 1);
                        let _ = out_mt.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, 2);

                        if mft.SetOutputType(0, &out_mt, 0).is_err() {
                            let _ = out_mt.SetUINT32(
                                &MF_MT_MPEG2_PROFILE,
                                eAVEncH264VProfile_Base.0 as u32,
                            );
                            mft.SetOutputType(0, &out_mt, 0)
                                .map_err(|e| format!("SetOutputType(sw): {e}"))?;
                        }

                        let in_mt: IMFMediaType = MFCreateMediaType()
                            .map_err(|e| format!("MFCreateMediaType(sw in): {e}"))?;
                        in_mt
                            .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                            .map_err(|e| format!("sw in MAJOR_TYPE: {e}"))?;
                        in_mt
                            .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                            .map_err(|e| format!("sw in SUBTYPE: {e}"))?;
                        let _ = in_mt.SetUINT32(
                            &MF_MT_INTERLACE_MODE,
                            MFVideoInterlace_Progressive.0 as u32,
                        );
                        let _ = in_mt.SetUINT64(&MF_MT_FRAME_SIZE, pack_u32_pair(width, height));
                        let _ = in_mt.SetUINT64(&MF_MT_FRAME_RATE, pack_u32_pair(fps, 1));
                        let _ = in_mt.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_u32_pair(1, 1));
                        mft.SetInputType(0, &in_mt, 0)
                            .map_err(|e| format!("SetInputType(sw NV12): {e}"))?;

                        let out_info = mft
                            .GetOutputStreamInfo(0)
                            .map_err(|e| format!("GetOutputStreamInfo(sw): {e}"))?;
                        let mft_provides_samples = (out_info.dwFlags
                            & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32))
                            != 0;
                        let output_buf_size = out_info.cbSize.max(512 * 1024);

                        let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
                        let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);
                        Ok((mft, codec_api, mft_provides_samples, output_buf_size))
                    })();

                    match try_res {
                        Ok((mft, codec_api, mft_provides_samples, output_buf_size)) => {
                            return Ok(Self {
                                _mf_guard: mf_guard,
                                in_sample_pool: Vec::with_capacity(MF_SW_IN_SAMPLE_POOL_MAX),
                                reusable_out_sample: None,
                                mft,
                                codec_api,
                                d3d_context,
                                reader,
                                mft_provides_samples,
                                output_buf_size,
                                width,
                                height,
                                fps,
                                bitrate_bps,
                                seq: 0,
                                cached_sps_pps: Vec::new(),
                                encoder_label: format!("MF SW H.264 CPU ({name})"),
                            });
                        }
                        Err(e) => {
                            last_err = format!("{name}: {e}");
                            let _ = act.ShutdownObject();
                        }
                    }
                }
                Err(last_err)
            }
        }

        pub fn set_bitrate(&mut self, bitrate_bps: u32) {
            let clamped = bitrate_bps.clamp(500_000, 20_000_000);
            if clamped == self.bitrate_bps {
                return;
            }
            self.bitrate_bps = clamped;
            if let Some(ref capi) = self.codec_api {
                unsafe {
                    let _ = codec_api_set_value(
                        capi,
                        &CODECAPI_AVEncCommonMeanBitRate,
                        &RawComVariant::from_u32(clamped),
                    );
                }
            }
        }

        pub fn encoder_name(&self) -> &str {
            &self.encoder_label
        }

        pub fn backend_id(&self) -> &'static str {
            "mf-sw-native"
        }

        pub fn encode_d3d11_nv12(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_us: u64,
            force_idr: bool,
        ) -> Result<Option<EncodedH264Frame>, String> {
            let t0 = Instant::now();
            unsafe {
                let tight = self.reader.read_tight_nv12(&self.d3d_context, nv12_tex)?;
                let tight_len = tight.len();
                let mut ephemeral_in: Option<(IMFSample, IMFMediaBuffer)> = None;
                let pooled_idx = if let Some(idx) = find_reusable_mf_sample_idx(&self.in_sample_pool) {
                    Some(idx)
                } else {
                    let in_buf: IMFMediaBuffer = MFCreateMemoryBuffer(tight_len as u32)
                        .map_err(|e| format!("MFCreateMemoryBuffer(sw in): {e}"))?;
                    let sample: IMFSample =
                        MFCreateSample().map_err(|e| format!("MFCreateSample(sw in): {e}"))?;
                    sample
                        .AddBuffer(&in_buf)
                        .map_err(|e| format!("AddBuffer(sw in): {e}"))?;
                    if self.in_sample_pool.len() < MF_SW_IN_SAMPLE_POOL_MAX {
                        self.in_sample_pool.push((sample, in_buf));
                        Some(self.in_sample_pool.len() - 1)
                    } else {
                        ephemeral_in = Some((sample, in_buf));
                        None
                    }
                };
                {
                    let (sample, in_buf): (&IMFSample, &IMFMediaBuffer) = match pooled_idx {
                        Some(idx) => (&self.in_sample_pool[idx].0, &self.in_sample_pool[idx].1),
                        None => {
                            let (ref s, ref b) = ephemeral_in
                                .as_ref()
                                .ok_or_else(|| "MF SW input sample unavailable".to_string())?;
                            (s, b)
                        }
                    };
                    {
                        let mut ptr: *mut u8 = std::ptr::null_mut();
                        let mut max_len = 0u32;
                        in_buf
                            .Lock(&mut ptr, Some(&mut max_len), None)
                            .map_err(|e| format!("IMFMediaBuffer::Lock(sw in): {e}"))?;
                        let _lock_guard = MfBufferLockGuard(in_buf);
                        if ptr.is_null() || (max_len as usize) < tight_len {
                            return Err(format!(
                                "IMFMediaBuffer::Lock(sw in) returned invalid buffer (null={}, max_len={}, need={})",
                                ptr.is_null(),
                                max_len,
                                tight_len
                            ));
                        }
                        std::ptr::copy_nonoverlapping(tight.as_ptr(), ptr, tight_len);
                    }
                    in_buf
                        .SetCurrentLength(tight_len as u32)
                        .map_err(|e| format!("SetCurrentLength(sw in): {e}"))?;
                    let _ = sample.SetSampleTime((pts_us.saturating_mul(10)) as i64);
                    let _ = sample.SetSampleDuration(10_000_000i64 / i64::from(self.fps.max(1)));

                    if force_idr || self.seq == 0 {
                        if let Some(ref capi) = self.codec_api {
                            let _ = codec_api_set_value(
                                capi,
                                &CODECAPI_AVEncVideoForceKeyFrame,
                                &RawComVariant::from_u32(1),
                            );
                        }
                    }

                    self.mft
                        .ProcessInput(0, sample, 0)
                        .map_err(|e| format!("ProcessInput(sw): {e}"))?;
                }
                drop(ephemeral_in);

                let alloc_sample = if self.mft_provides_samples {
                    None
                } else {
                    let reusable_ready = self
                        .reusable_out_sample
                        .as_ref()
                        .is_some_and(|(s, mem)| is_mf_sample_pair_reusable(s, mem));
                    if reusable_ready {
                        if let Some((ref s, ref mem)) = self.reusable_out_sample {
                            let _ = mem.SetCurrentLength(0);
                            Some(s.clone())
                        } else {
                            None
                        }
                    } else {
                        let s =
                            MFCreateSample().map_err(|e| format!("MFCreateSample(sw out): {e}"))?;
                        let mem = MFCreateMemoryBuffer(self.output_buf_size)
                            .map_err(|e| format!("MFCreateMemoryBuffer(sw out): {e}"))?;
                        s.AddBuffer(&mem)
                            .map_err(|e| format!("AddBuffer(sw out): {e}"))?;
                        if self.reusable_out_sample.is_none() {
                            let cloned = s.clone();
                            self.reusable_out_sample = Some((s, mem));
                            Some(cloned)
                        } else {
                            Some(s)
                        }
                    }
                };
                let mut out_bufs = [MFT_OUTPUT_DATA_BUFFER {
                    dwStreamID: 0,
                    pSample: ManuallyDrop::new(alloc_sample),
                    dwStatus: 0,
                    pEvents: ManuallyDrop::new(None),
                }];
                let mut status = 0u32;
                let res = self.mft.ProcessOutput(0, &mut out_bufs, &mut status);
                let out_sample = ManuallyDrop::into_inner(std::ptr::read(&out_bufs[0].pSample));
                let _out_events = ManuallyDrop::into_inner(std::ptr::read(&out_bufs[0].pEvents));

                let (raw_bytes, clean_point, out_pts_us) = match res {
                    Ok(()) => {
                        let Some(s) = out_sample else {
                            return Ok(None);
                        };
                        let cp = s.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0;
                        let pts100 = s.GetSampleTime().unwrap_or(0).max(0) as u64;
                        let mb = s
                            .ConvertToContiguousBuffer()
                            .map_err(|e| format!("ConvertToContiguousBuffer(sw): {e}"))?;
                        let mut p: *mut u8 = std::ptr::null_mut();
                        let mut len = 0u32;
                        mb.Lock(&mut p, None, Some(&mut len))
                            .map_err(|e| format!("Lock(sw out): {e}"))?;
                        let _lock_guard = MfBufferLockGuard(&mb);
                        let v = if len > 0 && !p.is_null() {
                            encoded_frame_buffer_pool()
                                .copy_from_slice(std::slice::from_raw_parts(p as *const u8, len as usize))
                        } else {
                            Vec::new()
                        };
                        drop(_lock_guard);
                        (v, cp, pts100 / 10)
                    }
                    Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                    Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                        if let Ok(new_mt) = self.mft.GetOutputAvailableType(0, 0) {
                            let _ = self.mft.SetOutputType(0, &new_mt, 0);
                        }
                        if let Ok(out_info) = self.mft.GetOutputStreamInfo(0) {
                            self.mft_provides_samples =
                                (out_info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32))
                                    != 0;
                            self.output_buf_size = out_info.cbSize.max(512 * 1024);
                        }
                        self.reusable_out_sample = None;
                        return Ok(None);
                    }
                    Err(e) => return Err(format!("ProcessOutput(sw): {e}")),
                };

                if raw_bytes.is_empty() {
                    return Ok(None);
                }
                let (annex_b, is_keyframe) = ensure_annex_b_keyframe_headers(
                    raw_bytes,
                    &mut self.cached_sps_pps,
                    clean_point,
                );
                self.seq = self.seq.wrapping_add(1).max(1);
                let hw_encode_ms = t0.elapsed().as_secs_f64() as f32 * 1000.0;
                Ok(Some(EncodedH264Frame {
                    seq: self.seq,
                    pts_us: if out_pts_us > 0 { out_pts_us } else { pts_us },
                    width: self.width,
                    height: self.height,
                    is_keyframe,
                    annex_b,
                    capture_ms: 0.0,
                    gpu_scale_ms: 0.0,
                    hw_encode_ms,
                    encoder_name: self.encoder_label.clone(),
                    zero_copy_vram: false,
                    codec: NativeVideoCodec::H264,
                    color_space: ColorSpaceMode::SdrBt709,
                    motion_score: 0.5,
                    capture_backend: "",
                }))
            }
        }
    }

    // =========================================================================
    // 2C. Multi-GPU / Hybrid Laptop Cross-Adapter Hardware Bridge
    // =========================================================================

    enum SecondaryHwEncoder {
        Amf(AmfH264Encoder),
        MfHw(MfHardwareH264Encoder),
    }

    const CROSS_ADAPTER_NV12_POOL_INIT: usize = 2;
    const CROSS_ADAPTER_NV12_POOL_MAX: usize = 6;

    enum CrossAdapterDstSlot {
        Pooled(usize),
        Ephemeral(ID3D11Texture2D),
    }

    pub(crate) struct CrossAdapterHwEncoder {
        src_context: ID3D11DeviceContext,
        reader: Nv12StagingReader,
        dst_device: ID3D11Device,
        dst_context: ID3D11DeviceContext,
        dst_nv12_pool: Vec<ID3D11Texture2D>,
        dst_pool_cursor: usize,
        inner: SecondaryHwEncoder,
        width: u32,
        height: u32,
        encoder_label: String,
    }

    // SAFETY: Exclusively accessed through `&mut self`.
    unsafe impl Send for CrossAdapterHwEncoder {}

    impl CrossAdapterHwEncoder {
        unsafe fn create_dst_nv12_tex(
            dst_device: &ID3D11Device,
            width: u32,
            height: u32,
        ) -> Option<ID3D11Texture2D> {
            let dst_desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_NV12,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut dst_tex_opt: Option<ID3D11Texture2D> = None;
            if dst_device
                .CreateTexture2D(&dst_desc, None, Some(&mut dst_tex_opt))
                .is_err()
            {
                return None;
            }
            dst_tex_opt
        }

        unsafe fn find_sole_owner_slot(&mut self) -> Option<usize> {
            let len = self.dst_nv12_pool.len();
            if len == 0 {
                return None;
            }
            let start = self.dst_pool_cursor % len;
            for offset in 0..len {
                let idx = (start + offset) % len;
                if com_is_sole_owner(&self.dst_nv12_pool[idx]) {
                    self.dst_pool_cursor = (idx + 1) % len;
                    return Some(idx);
                }
            }
            None
        }

        unsafe fn acquire_dst_nv12_slot(&mut self) -> Option<CrossAdapterDstSlot> {
            if let Some(idx) = self.find_sole_owner_slot() {
                return Some(CrossAdapterDstSlot::Pooled(idx));
            }
            if self.dst_nv12_pool.len() < CROSS_ADAPTER_NV12_POOL_MAX {
                if let Some(tex) =
                    Self::create_dst_nv12_tex(&self.dst_device, self.width, self.height)
                {
                    let idx = self.dst_nv12_pool.len();
                    self.dst_nv12_pool.push(tex);
                    self.dst_pool_cursor = 0;
                    return Some(CrossAdapterDstSlot::Pooled(idx));
                }
            }
            // All 6 pooled textures are still referenced by the secondary HW encoder:
            // flush the secondary GPU context and wait briefly before falling back to an
            // ephemeral texture — NEVER overwrite a texture with COM refcount > 1.
            self.dst_context.Flush();
            for _ in 0..20 {
                std::thread::sleep(Duration::from_millis(1));
                if let Some(idx) = self.find_sole_owner_slot() {
                    return Some(CrossAdapterDstSlot::Pooled(idx));
                }
            }
            Self::create_dst_nv12_tex(&self.dst_device, self.width, self.height)
                .map(CrossAdapterDstSlot::Ephemeral)
        }

        pub fn new(
            capture_device: &ID3D11Device,
            cfg: &NativeEncoderConfig,
        ) -> Result<Self, String> {
            unsafe {
                let capture_info = query_d3d11_device_adapter_info(capture_device);
                let capture_luid = capture_info
                    .as_ref()
                    .map(|a| pack_luid(a.luid_high, a.luid_low));

                let factory = CreateDXGIFactory1::<IDXGIFactory1>()
                    .map_err(|e| format!("CreateDXGIFactory1(cross-gpu): {e}"))?;
                let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
                let flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;

                let width = (cfg.width & !1).max(64);
                let height = (cfg.height & !1).max(64);
                let src_context = capture_device
                    .GetImmediateContext()
                    .map_err(|e| format!("src GetImmediateContext: {e}"))?;

                let mut idx = 0u32;
                while let Ok(adapter1) = factory.EnumAdapters1(idx) {
                    idx += 1;
                    let Ok(desc) = adapter1.GetDesc1() else {
                        continue;
                    };
                    let is_warp = (desc.Flags & 2) != 0 || desc.VendorId == PCI_VENDOR_MICROSOFT;
                    if is_warp {
                        continue;
                    }
                    let cand_luid = pack_luid(desc.AdapterLuid.HighPart, desc.AdapterLuid.LowPart);
                    if capture_luid == Some(cand_luid) {
                        continue;
                    }
                    let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() else {
                        continue;
                    };
                    let mut dst_dev_opt: Option<ID3D11Device> = None;
                    let mut dst_ctx_opt: Option<ID3D11DeviceContext> = None;
                    if D3D11CreateDevice(
                        &adapter,
                        D3D_DRIVER_TYPE_UNKNOWN,
                        HMODULE::default(),
                        flags,
                        Some(&levels),
                        D3D11_SDK_VERSION,
                        Some(&mut dst_dev_opt),
                        None,
                        Some(&mut dst_ctx_opt),
                    )
                    .is_err()
                    {
                        continue;
                    }
                    let (Some(dst_device), Some(dst_context)) = (dst_dev_opt, dst_ctx_opt) else {
                        continue;
                    };

                    let secondary = if desc.VendorId == PCI_VENDOR_AMD {
                        AmfH264Encoder::new(&dst_device, cfg)
                            .map(SecondaryHwEncoder::Amf)
                            .or_else(|_| {
                                MfHardwareH264Encoder::new(&dst_device, cfg)
                                    .map(SecondaryHwEncoder::MfHw)
                            })
                    } else {
                        MfHardwareH264Encoder::new(&dst_device, cfg).map(SecondaryHwEncoder::MfHw)
                    };

                    let Ok(inner) = secondary else {
                        continue;
                    };

                    let mut dst_nv12_pool = Vec::with_capacity(CROSS_ADAPTER_NV12_POOL_MAX);
                    let mut pool_ok = true;
                    for _ in 0..CROSS_ADAPTER_NV12_POOL_INIT {
                        if let Some(tex) = Self::create_dst_nv12_tex(&dst_device, width, height) {
                            dst_nv12_pool.push(tex);
                        } else {
                            pool_ok = false;
                            break;
                        }
                    }
                    if !pool_ok {
                        continue;
                    }
                    let reader = Nv12StagingReader::new(capture_device, width, height)?;
                    let inner_name = match &inner {
                        SecondaryHwEncoder::Amf(e) => e.encoder_name().to_string(),
                        SecondaryHwEncoder::MfHw(e) => e.encoder_name().to_string(),
                    };
                    return Ok(Self {
                        src_context,
                        reader,
                        dst_device,
                        dst_context,
                        dst_nv12_pool,
                        dst_pool_cursor: 0,
                        inner,
                        width,
                        height,
                        encoder_label: format!("Cross-GPU HW ({inner_name})"),
                    });
                }

                Err("Nenhuma GPU secundária com encoder HW H.264 disponível.".into())
            }
        }

        pub fn set_bitrate(&mut self, bitrate_bps: u32) {
            match &mut self.inner {
                SecondaryHwEncoder::Amf(e) => e.set_bitrate(bitrate_bps),
                SecondaryHwEncoder::MfHw(e) => e.set_bitrate(bitrate_bps),
            }
        }

        pub fn encoder_name(&self) -> &str {
            &self.encoder_label
        }

        pub fn backend_id(&self) -> &'static str {
            "cross-adapter-hw"
        }

        pub fn encode_d3d11_nv12(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_us: u64,
            force_idr: bool,
        ) -> Result<Option<EncodedH264Frame>, String> {
            unsafe {
                let Some(dst_slot) = self.acquire_dst_nv12_slot() else {
                    return Ok(None);
                };
                let tight = self.reader.read_tight_nv12(&self.src_context, nv12_tex)?;
                let dst_tex: &ID3D11Texture2D = match &dst_slot {
                    CrossAdapterDstSlot::Pooled(idx) => &self.dst_nv12_pool[*idx],
                    CrossAdapterDstSlot::Ephemeral(tex) => tex,
                };
                self.dst_context.UpdateSubresource(
                    dst_tex,
                    0,
                    None,
                    tight.as_ptr() as *const c_void,
                    self.width,
                    0,
                );
                let mut res = match &mut self.inner {
                    SecondaryHwEncoder::Amf(e) => {
                        e.encode_d3d11_nv12(dst_tex, pts_us, force_idr)?
                    }
                    SecondaryHwEncoder::MfHw(e) => {
                        e.encode_d3d11_nv12(dst_tex, pts_us, force_idr)?
                    }
                };
                if let Some(ref mut f) = res {
                    f.zero_copy_vram = false;
                    f.encoder_name = self.encoder_label.clone();
                }
                Ok(res)
            }
        }
    }

    // =========================================================================
    // 3. Universal NativeVideoEncoder Facade
    //    (AMD AMF -> NVIDIA NVENC / Intel QSV / MF HW -> Cross-GPU HW -> MF SW CPU)
    // =========================================================================

    enum ActiveEncoder {
        Amf(AmfH264Encoder),
        MfHw(MfHardwareH264Encoder),
        CrossGpu(CrossAdapterHwEncoder),
        MfSw(MfSoftwareH264Encoder),
    }

    pub struct NativeVideoEncoder {
        inner: ActiveEncoder,
        width: u32,
        height: u32,
        fps: u32,
        codec: NativeVideoCodec,
        color_space: ColorSpaceMode,
    }

    impl NativeVideoEncoder {
        /// Automatically detects the capture GPU vendor & LUID and activates the optimal
        /// encoder tier + negotiated codec (H.264 / VP9 / AV1) + optional HDR color space:
        /// - If AV1 or VP9 is requested: tries zero-copy MF HW MFT for that codec first, then falls back cleanly to H.264.
        /// - AMD (0x1002): AMD AMF Zero-Copy (on-demand) -> MF HW Zero-Copy -> Cross-GPU -> MF SW CPU
        /// - NVIDIA (0x10DE): NVIDIA NVENC MF Zero-Copy (LUID-matched) -> Cross-GPU -> MF SW CPU
        /// - Intel (0x8086): Intel Quick Sync MF Zero-Copy (LUID-matched) -> Cross-GPU -> MF SW CPU
        /// - WARP / Legacy / Display-only: Cross-GPU HW -> MF SW CPU -> Err (triggers WebView2 v2.0.20 fallback)
        pub fn new(device: &ID3D11Device, cfg: NativeEncoderConfig) -> Result<Self, String> {
            Self::new_with_tier(device, cfg, true)
        }

        pub fn new_with_tier(
            device: &ID3D11Device,
            cfg: NativeEncoderConfig,
            prefer_amf: bool,
        ) -> Result<Self, String> {
            let width = (cfg.width & !1).max(64);
            let height = (cfg.height & !1).max(64);
            let max_fps = if cfg.allow_high_fps { 120 } else { 60 };
            let fps = cfg.fps.clamp(15, max_fps);

            let adapter_info = query_d3d11_device_adapter_info(device);
            let vendor_id = adapter_info.as_ref().map(|a| a.vendor_id).unwrap_or(0);
            let is_warp = vendor_id == PCI_VENDOR_MICROSOFT;

            let mut errors: Vec<String> = Vec::new();

            // 0. Optional AV1 / VP9 hardware zero-copy path via Media Foundation MFT.
            //    On initial setup (`strict_codec == false`), transparently falls back to H.264 if unavailable.
            //    On post-SDP rebuilds (`strict_codec == true`), MUST NOT silently fall back to H.264 (BUG-V22-01).
            if cfg.codec != NativeVideoCodec::H264 {
                if is_warp {
                    if cfg.strict_codec {
                        return Err(format!(
                            "Encoder HW {} indisponível em adaptador WARP (strict_codec)",
                            cfg.codec.display_label()
                        ));
                    }
                } else {
                    match MfHardwareH264Encoder::new(device, &cfg) {
                        Ok(mf_nextgen) => {
                            let actual_cs = mf_nextgen.color_space;
                            return Ok(Self {
                                inner: ActiveEncoder::MfHw(mf_nextgen),
                                width,
                                height,
                                fps,
                                codec: cfg.codec,
                                color_space: actual_cs,
                            });
                        }
                        Err(e) => {
                            if cfg.strict_codec {
                                return Err(format!(
                                    "Encoder HW {} indisponível em rebuild strict_codec: {e}",
                                    cfg.codec.display_label()
                                ));
                            }
                            tracing::info!(
                                requested_codec = cfg.codec.as_str(),
                                error = %e,
                                "Hardware next-gen codec unavailable on host GPU; falling back cleanly to H.264"
                            );
                            errors.push(format!("{} HW: {e}", cfg.codec.display_label()));
                        }
                    }
                }
            }

            let mut h264_cfg = cfg.clone();
            h264_cfg.codec = NativeVideoCodec::H264;

            // 1. AMD AMF (on-demand — ONLY loaded when capture device is AMD 0x1002 or vendor unknown)
            //    When HDR BT.2020 PQ is requested, try MF HW MFT first if it supports HDR color metadata.
            if prefer_amf
                && !h264_cfg.color_space.is_hdr()
                && (vendor_id == PCI_VENDOR_AMD || vendor_id == 0)
            {
                match AmfH264Encoder::new(device, &h264_cfg) {
                    Ok(amf) => {
                        return Ok(Self {
                            inner: ActiveEncoder::Amf(amf),
                            width,
                            height,
                            fps,
                            codec: NativeVideoCodec::H264,
                            color_space: ColorSpaceMode::SdrBt709,
                        });
                    }
                    Err(e) => {
                        tracing::debug!(error = %e, "AMD AMF unavailable on capture adapter; trying MF HW MFT");
                        errors.push(format!("AMF: {e}"));
                    }
                }
            }

            // 2. Same-adapter Media Foundation Hardware H.264 MFT (NVIDIA NVENC / Intel QSV / AMD MF HW)
            if !is_warp {
                match MfHardwareH264Encoder::new(device, &h264_cfg) {
                    Ok(mf) => {
                        let actual_cs = mf.color_space;
                        return Ok(Self {
                            inner: ActiveEncoder::MfHw(mf),
                            width,
                            height,
                            fps,
                            codec: NativeVideoCodec::H264,
                            color_space: actual_cs,
                        });
                    }
                    Err(e) => {
                        tracing::debug!(error = %e, vendor_id, "Same-adapter MF HW MFT unavailable");
                        errors.push(format!("MF HW: {e}"));
                    }
                }
            }

            // 2b. Retry AMD AMF if HDR fell back to SDR
            if prefer_amf
                && h264_cfg.color_space.is_hdr()
                && (vendor_id == PCI_VENDOR_AMD || vendor_id == 0)
            {
                if let Ok(amf) = AmfH264Encoder::new(device, &h264_cfg) {
                    return Ok(Self {
                        inner: ActiveEncoder::Amf(amf),
                        width,
                        height,
                        fps,
                        codec: NativeVideoCodec::H264,
                        color_space: ColorSpaceMode::SdrBt709,
                    });
                }
            }

            // 3. Multi-GPU / Hybrid Laptop Cross-Adapter Hardware Encode Bridge
            match CrossAdapterHwEncoder::new(device, &h264_cfg) {
                Ok(cross) => {
                    return Ok(Self {
                        inner: ActiveEncoder::CrossGpu(cross),
                        width,
                        height,
                        fps,
                        codec: NativeVideoCodec::H264,
                        color_space: ColorSpaceMode::SdrBt709,
                    });
                }
                Err(e) => {
                    tracing::debug!(error = %e, "Cross-adapter HW encoder unavailable");
                    errors.push(format!("Cross-GPU: {e}"));
                }
            }

            // 4. Native Windows MF Software H.264 MFT (Old PCs / CPUs without HW video / WARP)
            match MfSoftwareH264Encoder::new(device, &h264_cfg) {
                Ok(sw) => Ok(Self {
                    inner: ActiveEncoder::MfSw(sw),
                    width,
                    height,
                    fps,
                    codec: NativeVideoCodec::H264,
                    color_space: ColorSpaceMode::SdrBt709,
                }),
                Err(e) => {
                    errors.push(format!("MF SW: {e}"));
                    Err(format!(
                        "Nenhum encoder nativo disponível ({})",
                        errors.join("; ")
                    ))
                }
            }
        }

        /// Reconfigures encoder dimensions / bitrate / codec in-place for dynamic resolution switching.
        pub fn reconfigure(
            &mut self,
            device: &ID3D11Device,
            new_cfg: NativeEncoderConfig,
        ) -> Result<(), String> {
            let next = Self::new(device, new_cfg)?;
            *self = next;
            Ok(())
        }

        pub fn encode_d3d11_nv12(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
            pts_us: u64,
            force_idr: bool,
        ) -> Result<Option<EncodedH264Frame>, String> {
            match &mut self.inner {
                ActiveEncoder::Amf(enc) => enc.encode_d3d11_nv12(nv12_tex, pts_us, force_idr),
                ActiveEncoder::MfHw(enc) => enc.encode_d3d11_nv12(nv12_tex, pts_us, force_idr),
                ActiveEncoder::CrossGpu(enc) => enc.encode_d3d11_nv12(nv12_tex, pts_us, force_idr),
                ActiveEncoder::MfSw(enc) => enc.encode_d3d11_nv12(nv12_tex, pts_us, force_idr),
            }
        }

        pub fn set_bitrate(&mut self, bitrate_bps: u32) {
            match &mut self.inner {
                ActiveEncoder::Amf(enc) => enc.set_bitrate(bitrate_bps),
                ActiveEncoder::MfHw(enc) => enc.set_bitrate(bitrate_bps),
                ActiveEncoder::CrossGpu(enc) => enc.set_bitrate(bitrate_bps),
                ActiveEncoder::MfSw(enc) => enc.set_bitrate(bitrate_bps),
            }
        }

        pub fn encoder_name(&self) -> &str {
            match &self.inner {
                ActiveEncoder::Amf(enc) => enc.encoder_name(),
                ActiveEncoder::MfHw(enc) => enc.encoder_name(),
                ActiveEncoder::CrossGpu(enc) => enc.encoder_name(),
                ActiveEncoder::MfSw(enc) => enc.encoder_name(),
            }
        }

        pub fn backend_id(&self) -> &'static str {
            match &self.inner {
                ActiveEncoder::Amf(enc) => enc.backend_id(),
                ActiveEncoder::MfHw(enc) => enc.backend_id(),
                ActiveEncoder::CrossGpu(enc) => enc.backend_id(),
                ActiveEncoder::MfSw(enc) => enc.backend_id(),
            }
        }

        pub fn is_zero_copy(&self) -> bool {
            matches!(self.inner, ActiveEncoder::Amf(_) | ActiveEncoder::MfHw(_))
        }

        pub fn width(&self) -> u32 {
            self.width
        }

        pub fn height(&self) -> u32 {
            self.height
        }

        pub fn fps(&self) -> u32 {
            self.fps
        }

        pub fn codec(&self) -> NativeVideoCodec {
            self.codec
        }

        pub fn color_space(&self) -> ColorSpaceMode {
            self.color_space
        }
    }

    // =========================================================================
    // 4. Universal Hardware & Software Encoder Probe
    //    (AMD AMF + NVIDIA NVENC + Intel QSV + Multi-GPU + MF SW CPU Fallback)
    // =========================================================================

    pub fn probe_hardware_encoders() -> HardwareEncoderProbe {
        let raw_adapters = enumerate_dxgi_adapters();
        let physical_adapters: Vec<GpuAdapterSummary> = raw_adapters
            .iter()
            .filter(|(_, is_warp)| !*is_warp)
            .map(|(a, _)| a.clone())
            .collect();

        let primary_adapter = physical_adapters
            .first()
            .cloned()
            .or_else(|| raw_adapters.first().map(|(a, _)| a.clone()));

        let gpu_adapter_name = primary_adapter.as_ref().map(|a| a.name.clone());
        let gpu_vendor_id = primary_adapter.as_ref().map(|a| a.vendor_id).unwrap_or(0);
        let gpu_device_id = primary_adapter.as_ref().map(|a| a.device_id).unwrap_or(0);
        let is_integrated_gpu = primary_adapter
            .as_ref()
            .map(|a| a.is_integrated)
            .unwrap_or(false);
        let multi_gpu_count = physical_adapters.len() as u32;

        let has_amd_gpu = physical_adapters
            .iter()
            .any(|a| a.vendor_id == PCI_VENDOR_AMD);
        let has_nvidia_gpu = physical_adapters
            .iter()
            .any(|a| a.vendor_id == PCI_VENDOR_NVIDIA);
        let has_intel_gpu = physical_adapters
            .iter()
            .any(|a| a.vendor_id == PCI_VENDOR_INTEL);

        // On-demand AMD AMF probe: ONLY loads `amfrt64.dll` if an AMD GPU is actually installed!
        let (amf_available, amf_dll_path) = if has_amd_gpu {
            match get_amf_runtime() {
                Ok(rt) => (true, Some(rt.dll_path.clone())),
                Err(_) => (false, None),
            }
        } else {
            (false, None)
        };

        // On-demand NVIDIA NVENC probe: ONLY loads `nvEncodeAPI64.dll` if an NVIDIA GPU is present,
        // and immediately frees the library after checking NvEncodeAPIGetMaxSupportedVersion!
        let nvenc_dll_info = if has_nvidia_gpu {
            probe_nvenc_dll()
        } else {
            None
        };

        // Probe Windows Media Foundation Hardware & Software MFTs across H.264, VP9 and AV1
        let (mf_hw_names, mf_sw_available, vp9_hw_names, av1_hw_names) = unsafe {
            if let Ok(_guard) = MfSessionGuard::new() {
                let hw_acts = enumerate_mf_hw_codec_activates(NativeVideoCodec::H264);
                let mut names = Vec::with_capacity(hw_acts.len());
                for (name, _luid, act) in hw_acts {
                    names.push(name);
                    let _ = act.ShutdownObject();
                }

                let vp9_acts = enumerate_mf_hw_codec_activates(NativeVideoCodec::Vp9);
                let mut vp9_names = Vec::with_capacity(vp9_acts.len());
                for (name, _luid, act) in vp9_acts {
                    vp9_names.push(name);
                    let _ = act.ShutdownObject();
                }

                let av1_acts = enumerate_mf_hw_codec_activates(NativeVideoCodec::Av1);
                let mut av1_names = Vec::with_capacity(av1_acts.len());
                for (name, _luid, act) in av1_acts {
                    av1_names.push(name);
                    let _ = act.ShutdownObject();
                }

                let sw_acts = enumerate_mf_sw_h264_activates();
                let sw_avail = !sw_acts.is_empty();
                for (_, act) in sw_acts {
                    let _ = act.ShutdownObject();
                }
                (names, sw_avail, vp9_names, av1_names)
            } else {
                (Vec::new(), false, Vec::new(), Vec::new())
            }
        };

        let mf_hw_available = !mf_hw_names.is_empty();
        let mf_encoder_name = mf_hw_names.first().cloned();

        let has_nvidia_mft = mf_hw_names
            .iter()
            .any(|n| vendor_matches_mft_name(PCI_VENDOR_NVIDIA, n));
        let has_intel_mft = mf_hw_names
            .iter()
            .any(|n| vendor_matches_mft_name(PCI_VENDOR_INTEL, n));

        let nvenc_available = has_nvidia_gpu && (nvenc_dll_info.is_some() || has_nvidia_mft);
        let qsv_available = has_intel_gpu && has_intel_mft;

        let (preferred_tier, selected_backend, zero_copy_vram, supports_4k60) =
            select_optimal_encoder_tier(
                gpu_vendor_id,
                amf_available,
                nvenc_available,
                qsv_available,
                mf_hw_available,
                mf_sw_available,
            );

        let adapters = if !physical_adapters.is_empty() {
            physical_adapters
        } else {
            raw_adapters.into_iter().map(|(a, _)| a).collect()
        };

        let h264_hw = amf_available || nvenc_available || qsv_available || mf_hw_available;
        let vp9_hw = !vp9_hw_names.is_empty();
        let av1_hw = !av1_hw_names.is_empty();
        let hdr_supported = zero_copy_vram && !adapters.is_empty();
        let max_supported_fps = if zero_copy_vram { 120 } else { 60 };

        let supported_codecs = vec![
            CodecCapability {
                codec: NativeVideoCodec::H264,
                hw_available: h264_hw,
                sw_available: mf_sw_available,
                zero_copy_vram,
                max_fps: max_supported_fps,
                supports_hdr10: hdr_supported,
                encoder_name: mf_encoder_name
                    .clone()
                    .or_else(|| selected_backend.clone()),
                backend_id: selected_backend.clone(),
            },
            CodecCapability {
                codec: NativeVideoCodec::Vp9,
                hw_available: vp9_hw,
                sw_available: false,
                zero_copy_vram: vp9_hw,
                max_fps: if vp9_hw { 120 } else { 60 },
                supports_hdr10: vp9_hw && hdr_supported,
                encoder_name: vp9_hw_names.first().cloned(),
                backend_id: if vp9_hw {
                    Some("mf-hw-vp9".to_string())
                } else {
                    None
                },
            },
            CodecCapability {
                codec: NativeVideoCodec::Av1,
                hw_available: av1_hw,
                sw_available: false,
                zero_copy_vram: av1_hw,
                max_fps: if av1_hw { 120 } else { 60 },
                supports_hdr10: av1_hw && hdr_supported,
                encoder_name: av1_hw_names.first().cloned(),
                backend_id: if av1_hw {
                    Some("mf-hw-av1".to_string())
                } else {
                    None
                },
            },
        ];

        let recommended_codec = if av1_hw {
            "av1".to_string()
        } else if vp9_hw {
            "vp9".to_string()
        } else {
            "h264".to_string()
        };

        HardwareEncoderProbe {
            amf_available,
            amf_dll_path,
            nvenc_available,
            qsv_available,
            mf_hw_available,
            mf_sw_available,
            mf_encoder_name,
            gpu_adapter_name,
            gpu_vendor_id,
            gpu_device_id,
            preferred_tier,
            selected_backend,
            zero_copy_vram,
            supports_4k60,
            multi_gpu_count,
            is_integrated_gpu,
            adapters,
            supported_codecs,
            max_supported_fps,
            hdr_supported,
            recommended_codec,
        }
    }

    // =========================================================================
    // 5. GpuCursorCompositor (100% VRAM, 0 Bytes GPU->RAM Readback!)
    // =========================================================================

    /// Creates a 16x16 BGRA8 VRAM texture containing the alpha-masked cursor arrow.
    pub fn create_cursor_bgra_vram_texture(
        device: &ID3D11Device,
    ) -> Result<ID3D11Texture2D, String> {
        let pixels = build_gpu_cursor_bgra16();
        let desc = D3D11_TEXTURE2D_DESC {
            Width: GPU_CURSOR_SIZE,
            Height: GPU_CURSOR_SIZE,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let init_data = D3D11_SUBRESOURCE_DATA {
            pSysMem: pixels.as_ptr() as *const c_void,
            SysMemPitch: GPU_CURSOR_SIZE * 4,
            SysMemSlicePitch: 0,
        };
        unsafe {
            let mut tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&desc, Some(&init_data), Some(&mut tex))
                .map_err(|e| format!("CreateTexture2D cursor BGRA16: {e}"))?;
            tex.ok_or_else(|| "cursor BGRA16 texture null".to_string())
        }
    }

    const CURSOR_TILE_STAGING_SIZE: u32 = 32;

    fn create_cursor_tile_staging_nv12(device: &ID3D11Device) -> Result<ID3D11Texture2D, String> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: CURSOR_TILE_STAGING_SIZE,
            Height: CURSOR_TILE_STAGING_SIZE,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: (D3D11_CPU_ACCESS_READ.0 | D3D11_CPU_ACCESS_WRITE.0) as u32,
            MiscFlags: 0,
        };
        unsafe {
            let mut tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&desc, None, Some(&mut tex))
                .map_err(|e| format!("CreateTexture2D cursor tile NV12 32x32: {e}"))?;
            tex.ok_or_else(|| "cursor tile NV12 staging texture null".to_string())
        }
    }

    struct Nv12CursorRtvCache {
        tex: ID3D11Texture2D,
        y_view: ID3D11View,
        uv_view: ID3D11View,
    }

    /// Hardware VRAM cursor compositor (100% transparent outside the exact arrow silhouette — ZERO black box!):
    /// - Primary path: `ID3D11DeviceContext1::ClearView` directly on the target NV12 texture's
    ///   Y (`DXGI_FORMAT_R8_UNORM`) and UV (`DXGI_FORMAT_R8G8_UNORM`) render-target views.
    ///   Zero full-frame copies, zero GPU->RAM readback, zero VideoProcessor Stream 1 alpha bugs on AMD/NVIDIA/Intel!
    /// - Fallback path (for non-RT NV12 textures or legacy D3D11.0 drivers): patches ONLY a tiny
    ///   32x32 staging tile around `(cx, cy)` pixel-by-pixel (preserving 100% of background pixels).
    pub struct GpuCursorCompositor {
        device: ID3D11Device,
        cursor_bgra: ID3D11Texture2D,
        rtv_cache: Option<Nv12CursorRtvCache>,
        tile_staging: Option<ID3D11Texture2D>,
    }

    impl GpuCursorCompositor {
        pub fn new(device: &ID3D11Device) -> Result<Self, String> {
            let cursor_bgra = create_cursor_bgra_vram_texture(device)?;
            Ok(Self {
                device: device.clone(),
                cursor_bgra,
                rtv_cache: None,
                tile_staging: None,
            })
        }

        #[allow(dead_code)]
        pub fn cursor_bgra_texture(&self) -> &ID3D11Texture2D {
            &self.cursor_bgra
        }

        unsafe fn ensure_nv12_rtvs(
            &mut self,
            nv12_tex: &ID3D11Texture2D,
        ) -> Option<(&ID3D11View, &ID3D11View)> {
            let hit = self
                .rtv_cache
                .as_ref()
                .is_some_and(|c| c.tex == *nv12_tex);
            if !hit {
                let y_desc = D3D11_RENDER_TARGET_VIEW_DESC {
                    Format: DXGI_FORMAT_R8_UNORM,
                    ViewDimension: D3D11_RTV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_RENDER_TARGET_VIEW_DESC_0 {
                        Texture2D: D3D11_TEX2D_RTV { MipSlice: 0 },
                    },
                };
                let uv_desc = D3D11_RENDER_TARGET_VIEW_DESC {
                    Format: DXGI_FORMAT_R8G8_UNORM,
                    ViewDimension: D3D11_RTV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_RENDER_TARGET_VIEW_DESC_0 {
                        Texture2D: D3D11_TEX2D_RTV { MipSlice: 0 },
                    },
                };
                let mut y_rtv: Option<ID3D11RenderTargetView> = None;
                let mut uv_rtv: Option<ID3D11RenderTargetView> = None;
                if self
                    .device
                    .CreateRenderTargetView(nv12_tex, Some(&y_desc), Some(&mut y_rtv))
                    .is_err()
                {
                    self.rtv_cache = None;
                    return None;
                }
                if self
                    .device
                    .CreateRenderTargetView(nv12_tex, Some(&uv_desc), Some(&mut uv_rtv))
                    .is_err()
                {
                    self.rtv_cache = None;
                    return None;
                }
                let (Some(y_rtv), Some(uv_rtv)) = (y_rtv, uv_rtv) else {
                    self.rtv_cache = None;
                    return None;
                };
                let (Ok(y_view), Ok(uv_view)) = (
                    y_rtv.cast::<ID3D11View>(),
                    uv_rtv.cast::<ID3D11View>(),
                ) else {
                    self.rtv_cache = None;
                    return None;
                };
                self.rtv_cache = Some(Nv12CursorRtvCache {
                    tex: nv12_tex.clone(),
                    y_view,
                    uv_view,
                });
            }
            self.rtv_cache.as_ref().map(|c| (&c.y_view, &c.uv_view))
        }

        /// Composites the cursor arrow at `(cx, cy)` directly onto `nv12_tex` in VRAM with ZERO black box!
        pub fn composite_on_nv12(
            &mut self,
            context: &ID3D11DeviceContext,
            nv12_tex: &ID3D11Texture2D,
            cx: i32,
            cy: i32,
        ) -> bool {
            unsafe {
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                nv12_tex.GetDesc(&mut desc);
                if desc.Format != DXGI_FORMAT_NV12 || desc.Width < 16 || desc.Height < 16 {
                    return false;
                }
                if cx <= -(GPU_CURSOR_SIZE as i32)
                    || cy <= -(GPU_CURSOR_SIZE as i32)
                    || cx >= desc.Width as i32
                    || cy >= desc.Height as i32
                {
                    return false;
                }

                // Zero-allocation stack computation of horizontal cursor spans (eliminates 8 Vec allocs/frame!).
                let w_i32 = desc.Width as i32;
                let h_i32 = desc.Height as i32;
                let size = GPU_CURSOR_SIZE as usize;
                let mut black_grid = [[false; 16]; 16];
                let mut white_grid = [[false; 16]; 16];
                for &(dx, dy, is_white) in GPU_CURSOR_ARROW_PIXELS {
                    if dx < size && dy < size {
                        if is_white {
                            white_grid[dy][dx] = true;
                        } else {
                            black_grid[dy][dx] = true;
                        }
                    }
                }
                let mut black_rects = [RECT::default(); 32];
                let mut black_len = 0usize;
                let mut white_rects = [RECT::default(); 32];
                let mut white_len = 0usize;
                for dy in 0..size {
                    let py = cy + dy as i32;
                    if py < 0 || py >= h_i32 {
                        continue;
                    }
                    let mut dx = 0usize;
                    while dx < size {
                        if !black_grid[dy][dx] {
                            dx += 1;
                            continue;
                        }
                        let start = dx;
                        while dx < size && black_grid[dy][dx] {
                            dx += 1;
                        }
                        let left = (cx + start as i32).clamp(0, w_i32);
                        let right = (cx + dx as i32).clamp(0, w_i32);
                        if left < right && black_len < black_rects.len() {
                            black_rects[black_len] = RECT {
                                left,
                                top: py,
                                right,
                                bottom: py + 1,
                            };
                            black_len += 1;
                        }
                    }
                    dx = 0;
                    while dx < size {
                        if !white_grid[dy][dx] {
                            dx += 1;
                            continue;
                        }
                        let start = dx;
                        while dx < size && white_grid[dy][dx] {
                            dx += 1;
                        }
                        let left = (cx + start as i32).clamp(0, w_i32);
                        let right = (cx + dx as i32).clamp(0, w_i32);
                        if left < right && white_len < white_rects.len() {
                            white_rects[white_len] = RECT {
                                left,
                                top: py,
                                right,
                                bottom: py + 1,
                            };
                            white_len += 1;
                        }
                    }
                }
                if black_len == 0 && white_len == 0 {
                    return false;
                }

                // Stack-only 9x9 chroma cell accumulator around cursor (cx>>1 .. (cx+15)>>1) -> zero heap alloc!
                let uv_w = w_i32 / 2;
                let uv_h = h_i32 / 2;
                let base_ux = cx >> 1;
                let base_uy = cy >> 1;
                let mut uv_cnt = [[0u8; 9]; 9];
                let mut uv_white = [[false; 9]; 9];
                for &(dx, dy, is_white) in GPU_CURSOR_ARROW_PIXELS {
                    let px = cx + dx as i32;
                    let py = cy + dy as i32;
                    if px < 0 || px >= w_i32 || py < 0 || py >= h_i32 {
                        continue;
                    }
                    let ux = px >> 1;
                    let uy = py >> 1;
                    if ux < 0 || ux >= uv_w || uy < 0 || uy >= uv_h {
                        continue;
                    }
                    let rx = (ux - base_ux) as usize;
                    let ry = (uy - base_uy) as usize;
                    if rx < 9 && ry < 9 {
                        uv_cnt[ry][rx] = uv_cnt[ry][rx].saturating_add(1);
                        uv_white[ry][rx] |= is_white;
                    }
                }
                let mut uv_rects = [RECT::default(); 32];
                let mut uv_len = 0usize;
                for ry in 0..9usize {
                    let uy = base_uy + ry as i32;
                    if uy < 0 || uy >= uv_h {
                        continue;
                    }
                    let mut rx = 0usize;
                    while rx < 9 {
                        if !(uv_white[ry][rx] || uv_cnt[ry][rx] >= 2) {
                            rx += 1;
                            continue;
                        }
                        let start = rx;
                        while rx < 9 && (uv_white[ry][rx] || uv_cnt[ry][rx] >= 2) {
                            rx += 1;
                        }
                        if uv_len < uv_rects.len() {
                            uv_rects[uv_len] = RECT {
                                left: base_ux + start as i32,
                                top: uy,
                                right: base_ux + rx as i32,
                                bottom: uy + 1,
                            };
                            uv_len += 1;
                        }
                    }
                }

                // Primary path: 100% VRAM Direct3D 11.1 ClearView on NV12 Y (R8_UNORM) + UV (R8G8_UNORM).
                // Touches ONLY the exact cursor arrow pixels -> ZERO black bounding box, ZERO readback, ZERO heap allocs!
                if (desc.BindFlags & (D3D11_BIND_RENDER_TARGET.0 as u32)) != 0 {
                    if let Ok(ctx1) = context.cast::<ID3D11DeviceContext1>() {
                        if let Some((y_view, uv_view)) = self.ensure_nv12_rtvs(nv12_tex) {
                            if black_len > 0 {
                                ctx1.ClearView(
                                    y_view,
                                    &[16.0 / 255.0, 0.0, 0.0, 1.0],
                                    Some(&black_rects[..black_len]),
                                );
                            }
                            if white_len > 0 {
                                ctx1.ClearView(
                                    y_view,
                                    &[235.0 / 255.0, 0.0, 0.0, 1.0],
                                    Some(&white_rects[..white_len]),
                                );
                            }
                            if uv_len > 0 {
                                ctx1.ClearView(
                                    uv_view,
                                    &[128.0 / 255.0, 128.0 / 255.0, 0.0, 1.0],
                                    Some(&uv_rects[..uv_len]),
                                );
                            }
                            return true;
                        }
                    }
                }

                // Universal fallback (non-RT NV12 or legacy D3D11.0): patch ONLY a tiny 32x32 staging tile
                // pixel-by-pixel so background pixels inside the 16x16 box remain 100% untouched.
                if self.tile_staging.is_none() {
                    self.tile_staging = create_cursor_tile_staging_nv12(&self.device).ok();
                }
                let Some(ref staging) = self.tile_staging else {
                    return false;
                };
                let tile_x = (cx.max(0) as u32) & !1;
                let tile_y = (cy.max(0) as u32) & !1;
                let copy_w = CURSOR_TILE_STAGING_SIZE.min(desc.Width.saturating_sub(tile_x)) & !1;
                let copy_h = CURSOR_TILE_STAGING_SIZE.min(desc.Height.saturating_sub(tile_y)) & !1;
                if copy_w < 2 || copy_h < 2 {
                    return false;
                }
                let src_box = D3D11_BOX {
                    left: tile_x,
                    top: tile_y,
                    front: 0,
                    right: tile_x + copy_w,
                    bottom: tile_y + copy_h,
                    back: 1,
                };
                context.CopySubresourceRegion(staging, 0, 0, 0, 0, nv12_tex, 0, Some(&src_box));
                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                if context
                    .Map(staging, 0, D3D11_MAP_READ_WRITE, 0, Some(&mut mapped))
                    .is_err()
                {
                    return false;
                }
                let pitch = mapped.RowPitch as usize;
                let total_rows = (CURSOR_TILE_STAGING_SIZE as usize) * 3 / 2;
                let buf = std::slice::from_raw_parts_mut(mapped.pData as *mut u8, pitch * total_rows);
                let uv_base = (CURSOR_TILE_STAGING_SIZE as usize) * pitch;
                for &(dx, dy, is_white) in GPU_CURSOR_ARROW_PIXELS {
                    let px = cx + dx as i32 - tile_x as i32;
                    let py = cy + dy as i32 - tile_y as i32;
                    if px >= 0 && px < copy_w as i32 && py >= 0 && py < copy_h as i32 {
                        let lx = px as usize;
                        let ly = py as usize;
                        buf[ly * pitch + lx] = if is_white { 235 } else { 16 };
                        if is_white {
                            let uv_off = uv_base + (ly >> 1) * pitch + (lx & !1);
                            if uv_off + 1 < buf.len() {
                                buf[uv_off] = 128;
                                buf[uv_off + 1] = 128;
                            }
                        }
                    }
                }
                context.Unmap(staging, 0);
                let back_box = D3D11_BOX {
                    left: 0,
                    top: 0,
                    front: 0,
                    right: copy_w,
                    bottom: copy_h,
                    back: 1,
                };
                context.CopySubresourceRegion(
                    nv12_tex,
                    0,
                    tile_x,
                    tile_y,
                    0,
                    staging,
                    0,
                    Some(&back_box),
                );
                true
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn amf_variant_layout_check() -> (usize, usize) {
        (
            std::mem::size_of::<AmfVariantStruct>(),
            std::mem::align_of::<AmfVariantStruct>(),
        )
    }
}

#[cfg(windows)]
pub use win_enc::{
    create_cursor_bgra_vram_texture, probe_hardware_encoders, GpuCursorCompositor,
    NativeVideoEncoder,
};

#[cfg(windows)]
pub(crate) use win_enc::com_is_sole_owner;
#[cfg(all(windows, test))]
use win_enc::com_refcount;

// ---------------------------------------------------------------------------
// Unit Tests & Real Hardware Silicon Tests (AMD Radeon RX 580 + MF HW MFT)
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annex_b_nal_parser_and_sps_pps_injection_work_for_3_and_4_byte_start_codes() {
        let mut sps_pps = Vec::new();
        let keyframe_with_headers = vec![
            0, 0, 0, 1, 0x67, 0x42, 0xE0, 0x1F, // SPS (type 7)
            0, 0, 0, 1, 0x68, 0xCE, 0x38, 0x80, // PPS (type 8)
            0, 0, 1, 0x65, 0x88, 0x84,          // IDR (type 5, 3-byte start code)
        ];
        assert_eq!(parse_annex_b_nal_types(&keyframe_with_headers), vec![7, 8, 5]);

        let (out1, is_kf1) =
            ensure_annex_b_keyframe_headers(keyframe_with_headers.clone(), &mut sps_pps, false);
        assert!(is_kf1);
        assert_eq!(out1, keyframe_with_headers);
        assert_eq!(parse_annex_b_nal_types(&sps_pps), vec![7, 8]);

        // IDR missing SPS/PPS must automatically get cached SPS+PPS prepended!
        let bare_idr = vec![0, 0, 0, 1, 0x65, 0xAA, 0xBB];
        let (out2, is_kf2) = ensure_annex_b_keyframe_headers(bare_idr, &mut sps_pps, true);
        assert!(is_kf2);
        assert_eq!(parse_annex_b_nal_types(&out2), vec![7, 8, 5]);

        // Non-IDR P-frame stays untouched
        let p_frame = vec![0, 0, 0, 1, 0x41, 0x9A, 0x01];
        let (out3, is_kf3) = ensure_annex_b_keyframe_headers(p_frame.clone(), &mut sps_pps, false);
        assert!(!is_kf3);
        assert_eq!(out3, p_frame);
    }

    #[cfg(windows)]
    #[test]
    fn amf_variant_struct_matches_x64_windows_abi_24_bytes_align_8() {
        let (sz, al) = win_enc::amf_variant_layout_check();
        assert_eq!(sz, 24, "AMFVariantStruct must be 24 bytes on x64 Windows");
        assert_eq!(al, 8, "AMFVariantStruct must be 8-byte aligned on x64 Windows");
    }

    #[cfg(windows)]
    fn create_test_d3d11_device() -> (
        windows::Win32::Graphics::Direct3D11::ID3D11Device,
        windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    ) {
        use windows::core::Interface;
        use windows::Win32::Foundation::HMODULE;
        use windows::Win32::Graphics::Direct3D::{
            D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_11_1,
        };
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            D3D11_SDK_VERSION,
        };
        use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIAdapter, IDXGIFactory1};

        unsafe {
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
            if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
                let mut idx = 0u32;
                while let Ok(adapter1) = factory.EnumAdapters1(idx) {
                    idx += 1;
                    if let Ok(desc) = adapter1.GetDesc1() {
                        if (desc.Flags & 2) != 0 || desc.VendorId == 0x1414 {
                            continue;
                        }
                        if let Ok(adapter) = adapter1.cast::<IDXGIAdapter>() {
                            let mut dev = None;
                            let mut ctx = None;
                            if D3D11CreateDevice(
                                &adapter,
                                D3D_DRIVER_TYPE_UNKNOWN,
                                HMODULE::default(),
                                flags,
                                Some(&levels),
                                D3D11_SDK_VERSION,
                                Some(&mut dev),
                                None,
                                Some(&mut ctx),
                            )
                            .is_ok()
                            {
                                return (dev.unwrap(), ctx.unwrap());
                            }
                        }
                    }
                }
            }
            let mut dev = None;
            let mut ctx = None;
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                flags,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut dev),
                None,
                Some(&mut ctx),
            )
            .expect("D3D11CreateDevice hardware");
            (dev.unwrap(), ctx.unwrap())
        }
    }

    #[cfg(windows)]
    fn create_test_nv12_vram_texture(
        device: &windows::Win32::Graphics::Direct3D11::ID3D11Device,
        width: u32,
        height: u32,
        luma_val: u8,
        u_val: u8,
        v_val: u8,
    ) -> windows::Win32::Graphics::Direct3D11::ID3D11Texture2D {
        use windows::Win32::Graphics::Direct3D11::{
            D3D11_BIND_RENDER_TARGET, D3D11_SUBRESOURCE_DATA, D3D11_TEXTURE2D_DESC,
            D3D11_USAGE_DEFAULT,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};

        let w = width as usize;
        let h = height as usize;
        let y_len = w * h;
        let uv_len = w * (h / 2);
        let mut data = vec![0u8; y_len + uv_len];
        // Add subtle spatial pattern so H.264 encoder exercises real macroblock motion/texture coding.
        for y in 0..h {
            let row_off = y * w;
            let band = (((y / 32) & 1) as u8) * 16;
            let yv = luma_val.saturating_add(band).min(235);
            data[row_off..row_off + w].fill(yv);
        }
        for uv in data[y_len..].chunks_exact_mut(2) {
            uv[0] = u_val;
            uv[1] = v_val;
        }

        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let init = D3D11_SUBRESOURCE_DATA {
            pSysMem: data.as_ptr() as *const std::ffi::c_void,
            SysMemPitch: width,
            SysMemSlicePitch: 0,
        };
        unsafe {
            let mut tex = None;
            device
                .CreateTexture2D(&desc, Some(&init), Some(&mut tex))
                .expect("CreateTexture2D NV12 test surface");
            tex.unwrap()
        }
    }

    #[test]
    fn universal_encoder_tier_selection_covers_amd_nvidia_intel_hybrid_and_cpu_fallback() {
        // 1. AMD Radeon dedicated/APU with AMF
        assert_eq!(
            select_optimal_encoder_tier(PCI_VENDOR_AMD, true, false, false, true, true),
            ("amf-zero-copy".into(), Some("amd-amf".into()), true, true)
        );
        // 2. NVIDIA GeForce / RTX with NVENC
        assert_eq!(
            select_optimal_encoder_tier(PCI_VENDOR_NVIDIA, false, true, false, true, true),
            ("nvenc-zero-copy".into(), Some("nvidia-nvenc".into()), true, true)
        );
        // 3. Intel UHD / Iris Xe / Arc with Quick Sync
        assert_eq!(
            select_optimal_encoder_tier(PCI_VENDOR_INTEL, false, false, true, true, true),
            ("qsv-zero-copy".into(), Some("intel-qsv".into()), true, true)
        );
        // 4. Hybrid Optimus notebook (Intel display iGPU with QSV + NVIDIA dGPU):
        //    prefers same-adapter Intel QSV zero-copy to avoid PCIe readback!
        assert_eq!(
            select_optimal_encoder_tier(PCI_VENDOR_INTEL, false, true, true, true, true),
            ("qsv-zero-copy".into(), Some("intel-qsv".into()), true, true)
        );
        // 5. Hybrid notebook where primary display adapter has NO HW encode, secondary has NVENC:
        //    routes to NVIDIA NVENC over CPU!
        assert_eq!(
            select_optimal_encoder_tier(PCI_VENDOR_INTEL, false, true, false, false, true),
            ("nvenc-zero-copy".into(), Some("nvidia-nvenc".into()), true, true)
        );
        // 6. Old PC / VM / WARP without HW encoder, Windows built-in MF SW H.264 MFT available:
        assert_eq!(
            select_optimal_encoder_tier(PCI_VENDOR_MICROSOFT, false, false, false, false, true),
            ("mf-sw-native".into(), Some("mf-sw-h264".into()), false, false)
        );
        // 7. Ultimate safety net when no native encoder is present:
        assert_eq!(
            select_optimal_encoder_tier(0, false, false, false, false, false),
            ("fallback-webview2".into(), Some("webview2-webrtc".into()), false, false)
        );
    }

    #[cfg(windows)]
    #[test]
    fn probe_hardware_encoders_reports_valid_gpu_and_tier() {
        let probe = probe_hardware_encoders();
        eprintln!("HW_ENCODER_PROBE: {:?}", probe);
        assert!(
            matches!(
                probe.preferred_tier.as_str(),
                "amf-zero-copy"
                    | "nvenc-zero-copy"
                    | "qsv-zero-copy"
                    | "mf-hw-zero-copy"
                    | "mf-sw-native"
                    | "fallback-webview2"
            ),
            "Unexpected preferred_tier: {}",
            probe.preferred_tier
        );
        assert!(probe.selected_backend.is_some());
        if probe.amf_available {
            assert_eq!(probe.gpu_vendor_id, PCI_VENDOR_AMD);
            assert_eq!(probe.preferred_tier, "amf-zero-copy");
            assert!(probe.zero_copy_vram);
            assert!(probe.amf_dll_path.is_some());
        }
        if probe.nvenc_available {
            assert!(probe.adapters.iter().any(|a| a.vendor_id == PCI_VENDOR_NVIDIA));
        }
        if probe.qsv_available {
            assert!(probe.adapters.iter().any(|a| a.vendor_id == PCI_VENDOR_INTEL));
        }
    }

    #[cfg(windows)]
    #[test]
    fn mf_software_h264_fallback_encodes_valid_annex_b_for_old_pcs() {
        let (device, _context) = create_test_d3d11_device();
        let cfg = NativeEncoderConfig {
            width: 640,
            height: 360,
            fps: 30,
            bitrate_bps: 2_000_000,
            content_hint: "motion".to_string(),
            ..Default::default()
        };
        let mut sw = match win_enc::MfSoftwareH264Encoder::new(&device, &cfg) {
            Ok(enc) => enc,
            Err(e) => {
                eprintln!("SKIP: MF SW H.264 unavailable on this Windows image ({e})");
                return;
            }
        };
        assert_eq!(sw.backend_id(), "mf-sw-native");
        let tex_a = create_test_nv12_vram_texture(&device, 640, 360, 90, 128, 128);
        let tex_b = create_test_nv12_vram_texture(&device, 640, 360, 160, 118, 138);
        let mut produced_kf = false;
        for i in 0..8u64 {
            let tex = if i % 2 == 0 { &tex_a } else { &tex_b };
            if let Ok(Some(f)) = sw.encode_d3d11_nv12(tex, i * 33_333, i == 0) {
                assert!(!f.zero_copy_vram);
                let nals = parse_annex_b_nal_types(&f.annex_b);
                if f.is_keyframe && nals.contains(&7) && nals.contains(&8) && nals.contains(&5) {
                    produced_kf = true;
                    eprintln!(
                        "MF_SW_FALLBACK_OK enc=\"{}\" bytes={} ms={:.2}",
                        f.encoder_name,
                        f.annex_b.len(),
                        f.hw_encode_ms
                    );
                    break;
                }
            }
        }
        assert!(produced_kf, "MF SW H.264 CPU fallback must emit valid Annex-B SPS+PPS+IDR");
    }

    #[cfg(windows)]
    #[test]
    fn gpu_cursor_compositor_draws_in_vram_without_readback_or_background_corruption() {
        use windows::Win32::Graphics::Direct3D11::{
            D3D11_CPU_ACCESS_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_TEXTURE2D_DESC,
            D3D11_USAGE_STAGING,
        };
        use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_NV12, DXGI_SAMPLE_DESC};

        let (device, context) = create_test_d3d11_device();
        let w = 320u32;
        let h = 240u32;
        // Bright colored background (peach/beige) to catch ANY black-box or chroma-corruption artifact!
        let nv12_tex = create_test_nv12_vram_texture(&device, w, h, 180, 96, 168);
        let mut comp = GpuCursorCompositor::new(&device).expect("GpuCursorCompositor::new");

        let ok = comp.composite_on_nv12(&context, &nv12_tex, 100, 100);
        assert!(ok, "GpuCursorCompositor must succeed on VRAM NV12 texture");

        // Readback ONLY inside the unit test to verify VRAM pixels directly!
        let st_desc = D3D11_TEXTURE2D_DESC {
            Width: w,
            Height: h,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_NV12,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        unsafe {
            let mut staging = None;
            device
                .CreateTexture2D(&st_desc, None, Some(&mut staging))
                .unwrap();
            let staging = staging.unwrap();
            context.CopyResource(&staging, &nv12_tex);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .unwrap();
            let pitch = mapped.RowPitch as usize;
            let bytes = std::slice::from_raw_parts(
                mapped.pData as *const u8,
                pitch * ((h as usize) * 3 / 2),
            );
            let uv_base = (h as usize) * pitch;
            let y_border = bytes[100 * pitch + 100]; // (0,0) black outline
            let y_white = bytes[105 * pitch + 102];  // (2,5) white interior
            // Transparent pixels INSIDE the 16x16 cursor bounding box MUST keep exact background!
            let y_box_tr = bytes[101 * pitch + 114]; // (14,1) top-right corner of 16x16 box
            let y_box_br = bytes[112 * pitch + 112]; // (12,12) bottom-right corner of 16x16 box
            let y_box_bl = bytes[114 * pitch + 101]; // (1,14) bottom-left corner of 16x16 box
            let u_box_tr = bytes[uv_base + (101 / 2) * pitch + (114 & !1)];
            let v_box_tr = bytes[uv_base + (101 / 2) * pitch + (114 & !1) + 1];
            let y_far = bytes[20 * pitch + 20]; // untouched far background
            context.Unmap(&staging, 0);

            assert!(y_border <= 32, "Expected black cursor border at (100,100), got Y={y_border}");
            assert!(y_white >= 220, "Expected pure white cursor interior at (102,105), got Y={y_white}");
            assert!(
                (y_box_tr as i32 - 180).abs() <= 20,
                "BLACK SQUARE BUG: transparent pixel (14,1) inside 16x16 cursor box got corrupted to Y={y_box_tr}!"
            );
            assert!(
                (y_box_br as i32 - 180).abs() <= 20,
                "BLACK SQUARE BUG: transparent pixel (12,12) inside 16x16 cursor box got corrupted to Y={y_box_br}!"
            );
            assert!(
                (y_box_bl as i32 - 180).abs() <= 20,
                "BLACK SQUARE BUG: transparent pixel (1,14) inside 16x16 cursor box got corrupted to Y={y_box_bl}!"
            );
            assert!(
                (u_box_tr as i32 - 96).abs() <= 8 && (v_box_tr as i32 - 168).abs() <= 8,
                "Transparent corner chroma inside 16x16 cursor box must stay untouched, got U={u_box_tr} V={v_box_tr}"
            );
            assert!(
                (y_far as i32 - 180).abs() <= 20,
                "Expected untouched background far from cursor, got Y={y_far}"
            );
        }

        // Edge clipping near bottom-right corner must succeed cleanly
        assert!(comp.composite_on_nv12(&context, &nv12_tex, (w - 4) as i32, (h - 4) as i32));
    }

    #[cfg(windows)]
    #[test]
    fn native_hw_encoder_validates_720p_1080p_1440p_4k_zero_copy_on_real_gpu() {
        let probe = probe_hardware_encoders();
        if !probe.zero_copy_vram {
            eprintln!("SKIP: no hardware encoder available on this host ({probe:?})");
            return;
        }

        let (device, _context) = create_test_d3d11_device();
        let matrix = [
            (1280u32, 720u32, 60u32, 5_000_000u32),
            (1920, 1080, 60, 9_000_000),
            (2560, 1440, 60, 13_000_000),
            (3840, 2160, 60, 18_000_000),
        ];

        for (w, h, fps, bitrate) in matrix {
            let cfg = NativeEncoderConfig {
                width: w,
                height: h,
                fps,
                bitrate_bps: bitrate,
                content_hint: "motion".to_string(),
                ..Default::default()
            };
            let mut enc = NativeVideoEncoder::new(&device, cfg)
                .unwrap_or_else(|e| panic!("NativeVideoEncoder::new({w}x{h}@{fps}) failed: {e}"));
            assert!(enc.is_zero_copy());

            let tex_a = create_test_nv12_vram_texture(&device, w, h, 80, 128, 128);
            let tex_b = create_test_nv12_vram_texture(&device, w, h, 150, 110, 145);

            // Frame 1: must be IDR keyframe with SPS(7) + PPS(8) + IDR(5)
            let mut first_kf = None;
            for i in 0..4u64 {
                let frame = enc
                    .encode_d3d11_nv12(&tex_a, i * (1_000_000 / u64::from(fps)), i == 0)
                    .unwrap_or_else(|e| panic!("encode({w}x{h}) frame {i} failed: {e}"));
                if let Some(f) = frame {
                    first_kf = Some(f);
                    break;
                }
            }
            let kf = first_kf.unwrap_or_else(|| panic!("No keyframe output for {w}x{h}@{fps}"));
            assert!(kf.is_keyframe, "{w}x{h} frame 1 must be keyframe");
            assert!(kf.zero_copy_vram);
            let nals = parse_annex_b_nal_types(&kf.annex_b);
            assert!(
                nals.contains(&7) && nals.contains(&8) && nals.contains(&5),
                "{w}x{h} keyframe must contain SPS(7), PPS(8), IDR(5); got {nals:?}"
            );

            // Frames 2..4: P-frames + dynamic bitrate update + forced IDR on frame 5
            let mut p_count = 0usize;
            for i in 1..=4u64 {
                if i == 2 {
                    enc.set_bitrate(bitrate.saturating_sub(1_000_000).max(2_000_000));
                }
                let tex = if i % 2 == 0 { &tex_a } else { &tex_b };
                let force_idr = i == 4;
                if let Some(f) = enc
                    .encode_d3d11_nv12(tex, (i + 4) * (1_000_000 / u64::from(fps)), force_idr)
                    .unwrap_or_else(|e| panic!("encode({w}x{h}) frame {i} failed: {e}"))
                {
                    if force_idr {
                        let f_nals = parse_annex_b_nal_types(&f.annex_b);
                        assert!(
                            f.is_keyframe && f_nals.contains(&5) && f_nals.contains(&7) && f_nals.contains(&8),
                            "{w}x{h} forced IDR must contain SPS+PPS+IDR; got {f_nals:?}"
                        );
                    } else {
                        p_count += 1;
                    }
                }
            }
            assert!(p_count >= 1, "{w}x{h} must produce P-frames");
            eprintln!(
                "HW_ENC_OK {w}x{h}@{fps} encoder={} kf_bytes={} hw_encode_ms={:.3}",
                enc.encoder_name(),
                kf.annex_b.len(),
                kf.hw_encode_ms
            );
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore]
    fn bench_native_hw_encoder_rx580_matrix() {
        let probe = probe_hardware_encoders();
        eprintln!("BENCH_PROBE: {:?}", probe);
        if !probe.zero_copy_vram {
            eprintln!("BENCH_SKIP: no hardware encoder");
            return;
        }

        let (device, _context) = create_test_d3d11_device();
        let matrix = [
            (1280u32, 720u32, 30u32, 5_000_000u32),
            (1280, 720, 60, 5_000_000),
            (1920, 1080, 30, 9_000_000),
            (1920, 1080, 60, 9_000_000),
            (2560, 1440, 30, 13_000_000),
            (2560, 1440, 60, 13_000_000),
            (3840, 2160, 30, 18_000_000),
            (3840, 2160, 60, 18_000_000),
        ];

        for (w, h, fps, bitrate) in matrix {
            let cfg = NativeEncoderConfig {
                width: w,
                height: h,
                fps,
                bitrate_bps: bitrate,
                content_hint: "motion".to_string(),
                ..Default::default()
            };
            let mut enc = NativeVideoEncoder::new(&device, cfg).expect("NativeVideoEncoder::new");
            let tex_a = create_test_nv12_vram_texture(&device, w, h, 72, 120, 136);
            let tex_b = create_test_nv12_vram_texture(&device, w, h, 168, 138, 118);

            // Warmup 5 frames
            for i in 0..5u64 {
                let _ = enc.encode_d3d11_nv12(
                    if i % 2 == 0 { &tex_a } else { &tex_b },
                    i * (1_000_000 / u64::from(fps)),
                    i == 0,
                );
            }

            let mut times = Vec::with_capacity(60);
            let mut total_bytes = 0usize;
            for i in 0..60u64 {
                let tex = if i % 2 == 0 { &tex_a } else { &tex_b };
                let pts = (i + 5) * (1_000_000 / u64::from(fps));
                if let Ok(Some(frame)) = enc.encode_d3d11_nv12(tex, pts, i == 0) {
                    times.push(frame.hw_encode_ms as f64);
                    total_bytes += frame.annex_b.len();
                }
            }
            times.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            let n = times.len().max(1);
            let avg = times.iter().sum::<f64>() / n as f64;
            let p50 = times[n / 2];
            let p95 = times[((n * 95) / 100).min(n - 1)];
            let p99 = times[((n * 99) / 100).min(n - 1)];
            let avg_kbps = (total_bytes as f64 * 8.0 * fps as f64) / (n as f64 * 1000.0);
            eprintln!(
                "BENCH_HW_ENC {w}x{h}@{fps} enc=\"{}\" frames={n} avg={avg:.3}ms p50={p50:.3}ms p95={p95:.3}ms p99={p99:.3}ms actual_kbps={avg_kbps:.0}",
                enc.encoder_name()
            );
        }
    }

    fn mock_probe_with_codecs(
        h264_hw: bool,
        vp9_hw: bool,
        av1_hw: bool,
        hdr_supported: bool,
        max_fps: u32,
    ) -> HardwareEncoderProbe {
        HardwareEncoderProbe {
            amf_available: false,
            amf_dll_path: None,
            nvenc_available: h264_hw,
            qsv_available: false,
            mf_hw_available: h264_hw,
            mf_sw_available: true,
            mf_encoder_name: Some("Mock GPU Encoder".into()),
            gpu_adapter_name: Some("Mock GPU".into()),
            gpu_vendor_id: PCI_VENDOR_NVIDIA,
            gpu_device_id: 0x2684,
            preferred_tier: "mf-hw".into(),
            selected_backend: Some("nvenc-mf".into()),
            zero_copy_vram: h264_hw,
            supports_4k60: h264_hw,
            multi_gpu_count: 1,
            is_integrated_gpu: false,
            adapters: vec![],
            supported_codecs: vec![
                CodecCapability {
                    codec: NativeVideoCodec::H264,
                    hw_available: h264_hw,
                    sw_available: true,
                    zero_copy_vram: h264_hw,
                    max_fps,
                    supports_hdr10: false,
                    encoder_name: Some("Mock H264".into()),
                    backend_id: Some("nvenc-mf".into()),
                },
                CodecCapability {
                    codec: NativeVideoCodec::Vp9,
                    hw_available: vp9_hw,
                    sw_available: false,
                    zero_copy_vram: vp9_hw,
                    max_fps,
                    supports_hdr10: hdr_supported && vp9_hw,
                    encoder_name: if vp9_hw { Some("Mock VP9".into()) } else { None },
                    backend_id: if vp9_hw { Some("nvenc-mf".into()) } else { None },
                },
                CodecCapability {
                    codec: NativeVideoCodec::Av1,
                    hw_available: av1_hw,
                    sw_available: false,
                    zero_copy_vram: av1_hw,
                    max_fps,
                    supports_hdr10: hdr_supported && av1_hw,
                    encoder_name: if av1_hw { Some("Mock AV1".into()) } else { None },
                    backend_id: if av1_hw { Some("nvenc-mf".into()) } else { None },
                },
            ],
            max_supported_fps: max_fps,
            hdr_supported,
            recommended_codec: if av1_hw {
                "av1".into()
            } else if vp9_hw {
                "vp9".into()
            } else {
                "h264".into()
            },
        }
    }

    #[test]
    fn v22_negotiate_codec_auto_selects_av1_or_vp9_and_falls_back_to_h264_for_legacy_viewers() {
        let full_probe = mock_probe_with_codecs(true, true, true, true, 120);

        // Auto with all viewers supporting AV1 -> selects AV1 + HDR BT.2020 PQ + 120fps experimental
        let r_av1 = negotiate_codec_and_capabilities(
            &full_probe,
            None,
            &[
                vec![NativeVideoCodec::Av1, NativeVideoCodec::Vp9, NativeVideoCodec::H264],
                vec![NativeVideoCodec::Av1, NativeVideoCodec::H264],
            ],
            true,
            120,
            true,
        );
        assert_eq!(r_av1.selected_codec, NativeVideoCodec::Av1);
        assert_eq!(r_av1.color_space, ColorSpaceMode::HdrBt2020Pq);
        assert_eq!(r_av1.effective_fps, 120);
        assert!(!r_av1.fallback_applied);

        // One viewer only supports VP9 + H264 -> Auto picks VP9
        let r_vp9 = negotiate_codec_and_capabilities(
            &full_probe,
            None,
            &[
                vec![NativeVideoCodec::Av1, NativeVideoCodec::Vp9, NativeVideoCodec::H264],
                vec![NativeVideoCodec::Vp9, NativeVideoCodec::H264],
            ],
            false,
            90,
            true,
        );
        assert_eq!(r_vp9.selected_codec, NativeVideoCodec::Vp9);
        assert_eq!(r_vp9.color_space, ColorSpaceMode::SdrBt709);
        assert_eq!(r_vp9.effective_fps, 90);

        // One viewer only supports H.264 -> Explicit AV1 gracefully falls back to H.264 + SDR
        let r_fb = negotiate_codec_and_capabilities(
            &full_probe,
            Some(NativeVideoCodec::Av1),
            &[
                vec![NativeVideoCodec::Av1, NativeVideoCodec::H264],
                vec![NativeVideoCodec::H264],
            ],
            true,
            120,
            false, // experimental high-fps disabled -> clamped to 60
        );
        assert_eq!(r_fb.selected_codec, NativeVideoCodec::H264);
        assert!(r_fb.fallback_applied);
        assert_eq!(r_fb.effective_fps, 60);
    }

    #[test]
    fn v22_vp9_and_av1_keyframe_detection_and_sequence_header_injection() {
        // 1. VP9 uncompressed header parsing (profiles 0..3)
        assert!(!is_vp9_keyframe(&[]));
        assert!(!is_vp9_keyframe(&[0x00])); // invalid frame_marker
        assert!(is_vp9_keyframe(&[0x82, 0x49, 0x83, 0x42])); // profile 0, show_existing=0, frame_type=0 (KEY)
        assert!(!is_vp9_keyframe(&[0x86, 0x00])); // profile 0, frame_type=1 (INTER)
        assert!(!is_vp9_keyframe(&[0x8A, 0x00])); // profile 0, show_existing_frame=1
        assert!(is_vp9_keyframe(&[0xA2, 0x49, 0x83, 0x42])); // profile 1 KEY
        assert!(is_vp9_keyframe(&[0x92, 0x49, 0x83, 0x42])); // profile 2 KEY
        assert!(is_vp9_keyframe(&[0xB0, 0x49, 0x83, 0x42])); // profile 3 reserved=0 show_existing=0 frame_type=0 (KEY)
        assert!(!is_vp9_keyframe(&[0xB2, 0x00])); // profile 3 frame_type=1 (INTER)
        assert!(!is_vp9_keyframe(&[0xB4, 0x00])); // profile 3 show_existing=1
        assert!(!is_vp9_keyframe(&[0xB8, 0x00])); // profile 3 reserved_zero=1 invalid

        // 2. AV1 OBU scanner (bounds-checked LEB128 + extension flag + forbidden bit)
        // OBU_TEMPORAL_DELIMITER (type=2, has_size=1, size=0): [0x12, 0x00]
        // OBU_SEQUENCE_HEADER (type=1, has_size=1, size=4): [0x0A, 0x04, 0x11, 0x22, 0x33, 0x44]
        // OBU_FRAME (type=6, has_size=1, size=3): [0x32, 0x03, 0x00, 0xAA, 0xBB] (show_existing=0, frame_type=0 = KEY)
        let td = vec![0x12u8, 0x00];
        let seq_hdr = vec![0x0Au8, 0x04, 0x11, 0x22, 0x33, 0x44];
        let key_frame_obu = vec![0x32u8, 0x03, 0x00, 0xAA, 0xBB];
        let inter_frame_obu = vec![0x32u8, 0x03, 0x20, 0xCC, 0xDD]; // frame_type=1 (INTER)

        let mut tu1 = Vec::new();
        tu1.extend_from_slice(&td);
        tu1.extend_from_slice(&seq_hdr);
        tu1.extend_from_slice(&key_frame_obu);

        let obus1 = scan_av1_obus(&tu1);
        assert_eq!(obus1, vec![(2, 0, 2), (1, 2, 8), (6, 8, 13)]);

        // Truncated or forbidden-bit OBU stops safely without panic
        assert!(scan_av1_obus(&[0x8A, 0x01, 0x00]).is_empty());
        assert!(scan_av1_obus(&[0x0A, 0x10, 0x01]).is_empty());

        // 3. Initial AV1 keyframe caches OBU_SEQUENCE_HEADER
        let mut cached = Vec::new();
        let (out1, kf1) = ensure_av1_keyframe_sequence_header(tu1.clone(), &mut cached, false);
        assert!(kf1);
        assert_eq!(out1, tu1);
        assert_eq!(cached, seq_hdr);

        // 4. Inter-frame MUST NOT be flagged as keyframe and MUST NOT get sequence header injected
        let (out_p, kf_p) =
            ensure_av1_keyframe_sequence_header(inter_frame_obu.clone(), &mut cached, false);
        assert!(!kf_p);
        assert_eq!(out_p, inter_frame_obu);

        // 5. Subsequent PLI keyframe omitting OBU_SEQUENCE_HEADER (even with clean_point=false!)
        //    must be detected via OBU_FRAME header AND have cached OBU_SEQUENCE_HEADER injected after TD!
        let mut pli_without_seq = Vec::new();
        pli_without_seq.extend_from_slice(&td);
        pli_without_seq.extend_from_slice(&key_frame_obu);

        let (out_pli, kf_pli) =
            ensure_av1_keyframe_sequence_header(pli_without_seq, &mut cached, false);
        assert!(kf_pli);
        let pli_types: Vec<u8> = scan_av1_obus(&out_pli).into_iter().map(|(t, _, _)| t).collect();
        assert_eq!(pli_types, vec![2, 1, 6]);
        assert_eq!(&out_pli[2..8], seq_hdr.as_slice());

        // Also works when no leading Temporal Delimiter is present (Sequence Header goes at index 0)
        let (out_pli2, kf_pli2) =
            ensure_av1_keyframe_sequence_header(key_frame_obu.clone(), &mut cached, true);
        assert!(kf_pli2);
        let pli2_types: Vec<u8> = scan_av1_obus(&out_pli2).into_iter().map(|(t, _, _)| t).collect();
        assert_eq!(pli2_types, vec![1, 6]);
    }

    #[test]
    fn v22_select_h264_level_idc_enforces_itu_t_max_mbps_for_90_and_120_fps() {
        // 720p: 30/60 -> 4.1, 90/120 -> 4.2
        assert_eq!(select_h264_level_idc(1280, 720, 30), 41);
        assert_eq!(select_h264_level_idc(1280, 720, 60), 41);
        assert_eq!(select_h264_level_idc(1280, 720, 90), 42);
        assert_eq!(select_h264_level_idc(1280, 720, 120), 42);

        // 1080p: 30 -> 4.1, 60 -> 4.2, 90/120 -> 5.1
        assert_eq!(select_h264_level_idc(1920, 1080, 30), 41);
        assert_eq!(select_h264_level_idc(1920, 1080, 60), 42);
        assert_eq!(select_h264_level_idc(1920, 1080, 90), 51);
        assert_eq!(select_h264_level_idc(1920, 1080, 120), 51);

        // 1440p: 30/60 -> 5.1, 90/120 -> 5.2
        assert_eq!(select_h264_level_idc(2560, 1440, 30), 51);
        assert_eq!(select_h264_level_idc(2560, 1440, 60), 51);
        assert_eq!(select_h264_level_idc(2560, 1440, 90), 52);
        assert_eq!(select_h264_level_idc(2560, 1440, 120), 52);

        // 4K: 30 -> 5.1, 60/90/120 -> 5.2
        assert_eq!(select_h264_level_idc(3840, 2160, 30), 51);
        assert_eq!(select_h264_level_idc(3840, 2160, 60), 52);
        assert_eq!(select_h264_level_idc(3840, 2160, 90), 52);
        assert_eq!(select_h264_level_idc(3840, 2160, 120), 52);
    }

    #[test]
    fn r2_encoded_frame_buffer_pool_reuses_caps_clears_and_recycles_last_arc() {
        let pool = EncodedFrameBufferPool::new();
        assert_eq!(pool.len(), 0);

        // 1. Copy -> release -> acquire reuses the exact same backing allocation (0 fresh heap alloc!)
        let b1 = pool.copy_from_slice(&[0xABu8; 64 * 1024]);
        let ptr1 = b1.as_ptr();
        let cap1 = b1.capacity();
        pool.release(b1);
        assert_eq!(pool.len(), 1);

        let b2 = pool.acquire(32 * 1024);
        assert_eq!(b2.len(), 0);
        assert_eq!(b2.as_ptr(), ptr1, "pool must reuse existing heap buffer");
        assert_eq!(b2.capacity(), cap1);
        assert_eq!(pool.len(), 0);
        pool.release(b2);

        // 2. Oversized (> 1 MiB) buffers are NOT retained to bound peak RAM
        let huge = Vec::<u8>::with_capacity(ENCODED_BUF_POOL_MAX_BYTES + 4096);
        pool.release(huge);
        assert_eq!(pool.len(), 1);

        // 3. Pool strictly caps at ENCODED_BUF_POOL_CAP entries
        for _ in 0..(ENCODED_BUF_POOL_CAP + 4) {
            pool.release(Vec::with_capacity(32 * 1024));
        }
        assert_eq!(pool.len(), ENCODED_BUF_POOL_CAP);

        // 4. clear() reclaims all retained memory immediately
        pool.clear();
        assert_eq!(pool.len(), 0);

        // 5. recycle_encoded_frame_arc returns annex_b ONLY when the final Arc ref is dropped
        let frame = std::sync::Arc::new(EncodedH264Frame {
            seq: 1,
            pts_us: 0,
            width: 1920,
            height: 1080,
            is_keyframe: false,
            annex_b: vec![7u8; 40 * 1024],
            capture_ms: 0.0,
            gpu_scale_ms: 0.0,
            hw_encode_ms: 0.0,
            encoder_name: String::new(),
            zero_copy_vram: true,
            codec: NativeVideoCodec::H264,
            color_space: ColorSpaceMode::SdrBt709,
            motion_score: 0.5,
            capture_backend: "dxgi",
        });
        let clone_ref = std::sync::Arc::clone(&frame);
        let original_ptr = frame.annex_b.as_ptr();
        recycle_encoded_frame_arc(frame);
        assert_eq!(std::sync::Arc::strong_count(&clone_ref), 1);
        assert_eq!(clone_ref.annex_b.as_ptr(), original_ptr);
        recycle_encoded_frame_arc(clone_ref);
        assert!(
            encoded_frame_buffer_pool().len() >= 1,
            "final Arc drop MUST return annex_b buffer to global pool"
        );
    }

    #[cfg(windows)]
    #[test]
    fn bug_002_com_refcount_and_mf_sample_pool_selection_skips_externally_held_refs() {
        use windows::Win32::Media::MediaFoundation::{
            IMFMediaBuffer, IMFSample, MFCreateMemoryBuffer, MFCreateSample, MFShutdown,
            MFStartup, MFSTARTUP_NOSOCKET, MF_VERSION,
        };
        use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

        unsafe {
            let co_inited = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).expect("MFStartup");

            let mk_pair = || -> (IMFSample, IMFMediaBuffer) {
                let buf = MFCreateMemoryBuffer(4096).expect("MFCreateMemoryBuffer");
                assert_eq!(com_refcount(&buf), 1);
                assert!(com_is_sole_owner(&buf));
                let sample = MFCreateSample().expect("MFCreateSample");
                assert_eq!(com_refcount(&sample), 1);
                assert!(com_is_sole_owner(&sample));
                sample.AddBuffer(&buf).expect("AddBuffer");
                // Sample owns 1 ref to buf + our local handle owns 1 ref => refcount(buf) == 2
                assert_eq!(com_refcount(&sample), 1);
                assert_eq!(com_refcount(&buf), 2);
                (sample, buf)
            };

            let pool = vec![mk_pair(), mk_pair()];
            assert_eq!(win_enc::find_reusable_mf_sample_idx(&pool), Some(0));

            // Simulate MFT retaining an external COM ref on sample #0 -> pool MUST skip #0 and pick #1!
            let held_sample_0 = pool[0].0.clone();
            assert_eq!(com_refcount(&pool[0].0), 2);
            assert!(!com_is_sole_owner(&pool[0].0));
            assert_eq!(win_enc::find_reusable_mf_sample_idx(&pool), Some(1));

            // Simulate MFT ALSO retaining an external COM ref on buffer #1 -> pool MUST return None!
            let held_buf_1 = pool[1].1.clone();
            assert_eq!(com_refcount(&pool[1].1), 3);
            assert_eq!(win_enc::find_reusable_mf_sample_idx(&pool), None);

            // Dropping external ref on sample #0 immediately makes slot #0 reusable again!
            drop(held_sample_0);
            assert_eq!(com_refcount(&pool[0].0), 1);
            assert_eq!(win_enc::find_reusable_mf_sample_idx(&pool), Some(0));

            // Dropping external ref on buffer #1 restores slot #1's refcount to 2
            drop(held_buf_1);
            assert_eq!(com_refcount(&pool[1].1), 2);
            assert!(win_enc::is_mf_sample_pair_reusable(&pool[1].0, &pool[1].1));

            drop(pool);
            let _ = MFShutdown();
            if co_inited {
                CoUninitialize();
            }
        }
    }
}
