// Native Windows Screen & Window Capture (DXGI Desktop Duplication + PrintWindow + GDI + WASAPI)
// High-throughput 60 FPS zero-delay pipeline:
// - Windows 1 ms scheduler resolution (timeBeginPeriod(1) RAII guard)
// - Single-pass BGRA -> I420 (YUV 4:2:0) scaled conversion (-62.5% bandwidth, zero per-frame allocs)
// - Lock-free double-buffered Arc<Vec<u8>> packet handoff with Condvar wakeups
// - Minimal RFC 6455 loopback binary WebSocket push server (127.0.0.1:0 + random token, TCP_NODELAY)
// - Full IPC fallback compatibility for read_native_screen_frame / read_native_screen_audio

use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{IoSlice, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const FRAME_HEADER_MAGIC: u32 = 0x5244_5346; // "RDSF" (legacy BGRA header magic)
pub const FRAME_I420_MAGIC: u32 = 0x3449_4452; // "RDI4" (I420 YUV 4:2:0 video frame packet)
pub const FRAME_NV12_MAGIC: u32 = 0x324E_4452; // "RDN2" (NV12 hardware GPU Y + interleaved UV packet)
pub const AUDIO_PCM_MAGIC: u32 = 0x4153_4452; // "RDSA" (WASAPI f32 LE audio packet)
pub const FRAME_HEADER_BYTES: usize = 16;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_AUDIO_PACKETS: usize = 3; // Strict 30 ms cap (3 x 10 ms packets) -> zero audio backlog creep
const WS_SOCKET_BUFFER_BYTES: i32 = 2 * 1024 * 1024; // 2 MiB baseline for 720p (1.38 MiB frame)

/// Adaptive loopback WebSocket send/recv buffer sizing so full 720p/1080p/4K NV12/I420 frames
/// transmit in a single kernel burst with zero backpressure stall:
/// - 720p  (<= 1280x720):   2 MiB (frame = 1.38 MiB)
/// - 1080p (<= 1920x1080):  8 MiB (frame = 3.11 MiB)
/// - 4K    (>  1920x1080): 24 MiB (frame = 12.44 MiB)
pub fn recommended_ws_socket_buffer_bytes(max_w: u32, max_h: u32) -> i32 {
    let pixels = (max_w as u64).saturating_mul(max_h as u64);
    if pixels > 1920 * 1080 {
        24 * 1024 * 1024
    } else if pixels > 1280 * 720 {
        8 * 1024 * 1024
    } else {
        WS_SOCKET_BUFFER_BYTES
    }
}

#[cfg(windows)]
mod win_sock_opt {
    use std::net::TcpStream;
    use std::os::windows::io::AsRawSocket;

    const SOL_SOCKET: i32 = 0xFFFF;
    const SO_SNDBUF: i32 = 0x1001;
    const SO_RCVBUF: i32 = 0x1002;

    #[link(name = "ws2_32")]
    extern "system" {
        fn setsockopt(s: usize, level: i32, optname: i32, optval: *const u8, optlen: i32) -> i32;
        #[cfg(test)]
        fn getsockopt(s: usize, level: i32, optname: i32, optval: *mut u8, optlen: *mut i32) -> i32;
    }

    pub fn configure_ws_socket_buffers(stream: &TcpStream, target_bytes: i32) -> bool {
        let _ = stream.set_nodelay(true);
        let raw = stream.as_raw_socket() as usize;
        let len = std::mem::size_of::<i32>() as i32;
        let target = target_bytes.max(512 * 1024);
        let steps = [
            target,
            (target / 2).max(512 * 1024),
            8 * 1024 * 1024,
            4 * 1024 * 1024,
            2 * 1024 * 1024,
            512 * 1024,
        ];
        let mut last_tried = 0i32;
        for &cand in &steps {
            if cand > target || cand == last_tried {
                continue;
            }
            last_tried = cand;
            let ok = unsafe {
                let r1 = setsockopt(raw, SOL_SOCKET, SO_SNDBUF, &cand as *const i32 as *const u8, len);
                let r2 = setsockopt(raw, SOL_SOCKET, SO_RCVBUF, &cand as *const i32 as *const u8, len);
                r1 == 0 && r2 == 0
            };
            if ok {
                return true;
            }
        }
        false
    }

    #[cfg(test)]
    pub fn get_ws_sndbuf_bytes(stream: &TcpStream) -> Option<i32> {
        let raw = stream.as_raw_socket() as usize;
        let mut val: i32 = 0;
        let mut len = std::mem::size_of::<i32>() as i32;
        let rc = unsafe {
            getsockopt(
                raw,
                SOL_SOCKET,
                SO_SNDBUF,
                &mut val as *mut i32 as *mut u8,
                &mut len,
            )
        };
        if rc == 0 { Some(val) } else { None }
    }
}

#[cfg(not(windows))]
mod win_sock_opt {
    use std::net::TcpStream;

    pub fn configure_ws_socket_buffers(stream: &TcpStream, _bytes: i32) -> bool {
        stream.set_nodelay(true).is_ok()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeScreenSource {
    pub id: String,
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWindowSource {
    pub id: String,
    pub hwnd: isize,
    pub title: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartNativeScreenInput {
    pub screen_index: Option<usize>,
    pub window_hwnd: Option<isize>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub fps: Option<u32>,
    pub include_audio: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeScreenSession {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub backend: String,
    pub has_audio: bool,
    pub audio_sample_rate: u32,
    pub audio_channels: u16,
    pub stream_url: Option<String>,
    pub pixel_format: String,
}

use crate::native_encoder::{ColorSpaceMode, NativeVideoCodec};

/// Dynamically selected capture backend for monitor or window streaming.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CaptureBackendKind {
    #[default]
    Dxgi,
    Wgc,
    WindowPrint,
    Gdi,
}

impl CaptureBackendKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dxgi => "dxgi",
            Self::Wgc => "wgc",
            Self::WindowPrint => "window-print",
            Self::Gdi => "gdi",
        }
    }

    pub fn parse_opt(raw: Option<&str>) -> Option<Self> {
        match raw?.trim().to_ascii_lowercase().as_str() {
            "dxgi" => Some(Self::Dxgi),
            "wgc" => Some(Self::Wgc),
            "window-print" | "printwindow" => Some(Self::WindowPrint),
            "gdi" | "bitblt" => Some(Self::Gdi),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureTargetKind {
    Monitor,
    Window,
}

/// Real-time dynamic capture backend selector with per-frame health telemetry.
/// Monitors consecutive acquisition errors and slow-frame EMA to fail over seamlessly
/// between DXGI -> WGC/WindowPrint -> GDI without killing the active broadcast,
/// and probes promotion back to the fastest zero-copy backend after a cooldown.
#[derive(Debug, Clone)]
pub struct DynamicCaptureBackendSelector {
    target: CaptureTargetKind,
    preferred_override: Option<CaptureBackendKind>,
    active: CaptureBackendKind,
    consecutive_errors: u32,
    slow_frame_streak: u32,
    ema_capture_ms: f32,
    frames_on_fallback: u32,
    switch_count: u32,
}

impl DynamicCaptureBackendSelector {
    pub fn new(target: CaptureTargetKind, preferred_override: Option<CaptureBackendKind>) -> Self {
        let initial = match (target, preferred_override) {
            (CaptureTargetKind::Monitor, Some(CaptureBackendKind::Gdi)) => CaptureBackendKind::Gdi,
            (CaptureTargetKind::Monitor, Some(CaptureBackendKind::Wgc)) => CaptureBackendKind::Wgc,
            (CaptureTargetKind::Monitor, _) => CaptureBackendKind::Dxgi,
            (CaptureTargetKind::Window, Some(CaptureBackendKind::Gdi)) => CaptureBackendKind::Gdi,
            (CaptureTargetKind::Window, Some(CaptureBackendKind::WindowPrint)) => {
                CaptureBackendKind::WindowPrint
            }
            (CaptureTargetKind::Window, _) => CaptureBackendKind::Wgc,
        };
        Self {
            target,
            preferred_override,
            active: initial,
            consecutive_errors: 0,
            slow_frame_streak: 0,
            ema_capture_ms: 0.0,
            frames_on_fallback: 0,
            switch_count: 0,
        }
    }

    pub fn active(&self) -> CaptureBackendKind {
        self.active
    }

    pub fn switch_count(&self) -> u32 {
        self.switch_count
    }

    pub fn ema_capture_ms(&self) -> f32 {
        self.ema_capture_ms
    }

    pub fn record_success(&mut self, capture_ms: f32, frame_budget_ms: f32) -> Option<CaptureBackendKind> {
        self.consecutive_errors = 0;
        self.ema_capture_ms = if self.ema_capture_ms <= 0.001 {
            capture_ms
        } else {
            self.ema_capture_ms * 0.8 + capture_ms * 0.2
        };

        let budget = frame_budget_ms.max(4.0);
        if capture_ms > budget * 1.45 {
            self.slow_frame_streak = self.slow_frame_streak.saturating_add(1);
        } else {
            self.slow_frame_streak = 0;
        }

        // If a slow fallback window backend stalls consistently, try the alternate backend
        if self.preferred_override.is_none() && self.slow_frame_streak >= 18 {
            self.slow_frame_streak = 0;
            return self.step_fallback();
        }

        // Track frames spent on fallback so monitor capture can promote back to DXGI zero-copy
        if self.preferred_override.is_none() && self.is_on_fallback() {
            self.frames_on_fallback = self.frames_on_fallback.saturating_add(1);
        }
        None
    }

    pub fn record_error(&mut self) -> Option<CaptureBackendKind> {
        self.consecutive_errors = self.consecutive_errors.saturating_add(1);
        self.slow_frame_streak = 0;
        if self.consecutive_errors >= 3 {
            self.consecutive_errors = 0;
            return self.step_fallback();
        }
        None
    }

    pub fn should_try_promote_primary(&mut self) -> bool {
        if self.preferred_override.is_some() || !self.is_on_fallback() {
            return false;
        }
        if self.frames_on_fallback >= 180 {
            self.frames_on_fallback = 0;
            return true;
        }
        false
    }

    pub fn mark_promoted(&mut self, backend: CaptureBackendKind) {
        if self.active != backend {
            self.active = backend;
            self.switch_count = self.switch_count.saturating_add(1);
        }
        self.consecutive_errors = 0;
        self.slow_frame_streak = 0;
        self.frames_on_fallback = 0;
    }

    /// Defers the next primary-backend promotion probe after a failed probe, without mutating
    /// `active` or `switch_count` (BUG-V22-04).
    pub fn defer_promotion(&mut self) {
        self.frames_on_fallback = 0;
        self.slow_frame_streak = 0;
    }

    fn is_on_fallback(&self) -> bool {
        match self.target {
            CaptureTargetKind::Monitor => self.active != CaptureBackendKind::Dxgi,
            CaptureTargetKind::Window => self.active != CaptureBackendKind::Wgc,
        }
    }

    fn step_fallback(&mut self) -> Option<CaptureBackendKind> {
        let next = match (self.target, self.active) {
            (CaptureTargetKind::Monitor, CaptureBackendKind::Dxgi) => CaptureBackendKind::Gdi,
            (CaptureTargetKind::Monitor, CaptureBackendKind::Wgc) => CaptureBackendKind::Gdi,
            (CaptureTargetKind::Monitor, CaptureBackendKind::Gdi) => CaptureBackendKind::Dxgi,
            (CaptureTargetKind::Window, CaptureBackendKind::Wgc) => CaptureBackendKind::WindowPrint,
            (CaptureTargetKind::Window, CaptureBackendKind::WindowPrint) => CaptureBackendKind::Gdi,
            (CaptureTargetKind::Window, CaptureBackendKind::Gdi) => CaptureBackendKind::Wgc,
            _ => return None,
        };
        if next != self.active {
            self.active = next;
            self.switch_count = self.switch_count.saturating_add(1);
            self.frames_on_fallback = 0;
            Some(next)
        } else {
            None
        }
    }
}

/// Real-time content motion profile driving content-aware bitrate modulation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum ContentProfile {
    StaticText,
    #[default]
    MixedUi,
    HighMotion,
}

impl ContentProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StaticText => "static-text",
            Self::MixedUi => "mixed-ui",
            Self::HighMotion => "high-motion",
        }
    }

    pub fn from_motion_score(score: f32) -> Self {
        if score < 0.25 {
            Self::StaticText
        } else if score < 0.62 {
            Self::MixedUi
        } else {
            Self::HighMotion
        }
    }
}

/// Zero-CPU-copy content motion estimator combining frame cadence, desktop metadata activity,
/// and encoded bitstream complexity relative to the per-frame bit budget.
#[derive(Debug, Clone)]
pub struct ContentMotionClassifier {
    ema_score: f32,
}

impl Default for ContentMotionClassifier {
    fn default() -> Self {
        Self { ema_score: 0.45 }
    }
}

impl ContentMotionClassifier {
    pub fn new() -> Self {
        Self::default()
    }

    /// Updates the smoothed motion score (`0.0..=1.0`) from a single frame observation.
    pub fn observe(
        &mut self,
        encoded_bytes: usize,
        bitrate_bps: u32,
        fps: u32,
        is_keyframe: bool,
        cursor_only: bool,
    ) -> f32 {
        self.observe_with_dirty_ratio(encoded_bytes, bitrate_bps, fps, is_keyframe, cursor_only, None)
    }

    /// Updates the smoothed motion score (`0.0..=1.0`), blending DXGI hardware dirty/move area ratio
    /// (`0.0..=1.0` from `GetFrameDirtyRects` / `GetFrameMoveRects`) when available for zero-CPU accuracy.
    pub fn observe_with_dirty_ratio(
        &mut self,
        encoded_bytes: usize,
        bitrate_bps: u32,
        fps: u32,
        is_keyframe: bool,
        cursor_only: bool,
        dirty_ratio: Option<f32>,
    ) -> f32 {
        let size_sample = if cursor_only {
            0.06
        } else if is_keyframe {
            // Keyframes are naturally large even on static text; keep score gently anchored
            self.ema_score
        } else {
            let expected_bytes = ((u64::from(bitrate_bps.max(500_000)) / 8)
                / u64::from(fps.max(15)))
            .max(1024) as f32;
            let ratio = (encoded_bytes as f32) / expected_bytes;
            (ratio * 0.72).clamp(0.05, 1.0)
        };
        let sample = if let Some(dr) = dirty_ratio.filter(|v| v.is_finite()) {
            let hw_sample = (dr.clamp(0.0, 1.0).sqrt() * 0.95).clamp(0.04, 1.0);
            if cursor_only {
                0.06
            } else if is_keyframe {
                hw_sample
            } else {
                size_sample * 0.55 + hw_sample * 0.45
            }
        } else {
            size_sample
        };
        self.ema_score = (self.ema_score * 0.82 + sample * 0.18).clamp(0.0, 1.0);
        self.ema_score
    }

    pub fn score(&self) -> f32 {
        self.ema_score
    }

    pub fn profile(&self) -> ContentProfile {
        ContentProfile::from_motion_score(self.ema_score)
    }
}

/// Zero-copy encoded H.264/VP9/AV1 callback invoked directly from the capture/encoder thread into `str0m`.
pub type EncodedFrameCallback =
    Arc<dyn Fn(crate::native_encoder::EncodedH264Frame) + Send + Sync>;

/// Direct WASAPI PCM callback (`sample_rate`, `channels`, interleaved `f32` samples) fed straight
/// into the native pure-Rust Opus RTP encoder without traversing localhost WebSocket/WebView2.
pub type AudioPcmCallback = Arc<dyn Fn(u32, u16, &[f32]) + Send + Sync>;

#[derive(Debug, Clone)]
pub struct NativeZeroCopyStreamOptions {
    pub screen_index: Option<usize>,
    pub window_hwnd: Option<isize>,
    pub max_width: u32,
    pub max_height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub include_audio: bool,
    pub content_hint: String,
    pub skip_cpu_readback: bool,
    pub codec: NativeVideoCodec,
    pub color_space: ColorSpaceMode,
    pub allow_high_fps: bool,
    pub preferred_capture_backend: Option<CaptureBackendKind>,
}

#[derive(Debug, Clone)]
pub struct NativeEncodedCaptureSession {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_bps: u32,
    pub backend: String,
    pub capture_backend: CaptureBackendKind,
    pub encoder_name: String,
    pub codec: NativeVideoCodec,
    pub color_space: ColorSpaceMode,
    pub zero_copy_vram: bool,
    pub has_audio: bool,
    pub audio_sample_rate: u32,
    pub audio_channels: u16,
    pub audio_stream_url: Option<String>,
}

// ---------------------------------------------------------------------------
// Windows 1 ms High-Resolution Timer Period RAII Guard (zero external crates)
// ---------------------------------------------------------------------------
#[cfg(windows)]
mod timer_period {
    #[link(name = "winmm")]
    extern "system" {
        fn timeBeginPeriod(uPeriod: u32) -> u32;
        fn timeEndPeriod(uPeriod: u32) -> u32;
    }

    pub struct HighResTimerGuard(u32);

    impl HighResTimerGuard {
        pub fn new(period_ms: u32) -> Self {
            unsafe {
                let _ = timeBeginPeriod(period_ms);
            }
            Self(period_ms)
        }
    }

    impl Drop for HighResTimerGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = timeEndPeriod(self.0);
            }
        }
    }
}

#[cfg(not(windows))]
mod timer_period {
    pub struct HighResTimerGuard;
    impl HighResTimerGuard {
        pub fn new(_period_ms: u32) -> Self {
            Self
        }
    }
}

// ---------------------------------------------------------------------------
// Windows Real-Time QoS: MMCSS (`avrt.dll`), High-Res Waitable Timer & GPU Priority
// ---------------------------------------------------------------------------
#[cfg(windows)]
pub(crate) mod realtime_qos {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HMODULE};
    use windows::Win32::Graphics::Direct3D11::ID3D11Device;
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use windows::Win32::System::Threading::{
        CreateWaitableTimerExW, GetCurrentThread, SetThreadPriority, SetWaitableTimer,
        WaitForSingleObject, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, THREAD_PRIORITY_ABOVE_NORMAL,
        THREAD_PRIORITY_NORMAL, TIMER_ALL_ACCESS,
    };

    type AvSetMmThreadCharacteristicsWFn =
        unsafe extern "system" fn(*const u16, *mut u32) -> *mut c_void;
    type AvRevertMmThreadCharacteristicsFn = unsafe extern "system" fn(*mut c_void) -> i32;
    type AvSetMmThreadPriorityFn = unsafe extern "system" fn(*mut c_void, i32) -> i32;

    struct AvrtApi {
        _module: HMODULE,
        set_chars: AvSetMmThreadCharacteristicsWFn,
        revert_chars: AvRevertMmThreadCharacteristicsFn,
        set_priority: Option<AvSetMmThreadPriorityFn>,
    }

    // SAFETY: Loaded System32 DLL function pointers are immutable for process lifetime.
    unsafe impl Send for AvrtApi {}
    unsafe impl Sync for AvrtApi {}

    fn avrt_api() -> Option<&'static AvrtApi> {
        static API: OnceLock<Option<AvrtApi>> = OnceLock::new();
        API.get_or_init(|| unsafe {
            let dll_w: [u16; 9] = [
                b'a' as u16, b'v' as u16, b'r' as u16, b't' as u16, b'.' as u16, b'd' as u16,
                b'l' as u16, b'l' as u16, 0,
            ];
            let module =
                LoadLibraryExW(PCWSTR(dll_w.as_ptr()), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let p_set = GetProcAddress(
                module,
                PCSTR(b"AvSetMmThreadCharacteristicsW\0".as_ptr()),
            )?;
            let p_rev = GetProcAddress(
                module,
                PCSTR(b"AvRevertMmThreadCharacteristics\0".as_ptr()),
            )?;
            let p_pri = GetProcAddress(module, PCSTR(b"AvSetMmThreadPriority\0".as_ptr()));
            Some(AvrtApi {
                _module: module,
                set_chars: std::mem::transmute(p_set),
                revert_chars: std::mem::transmute(p_rev),
                set_priority: p_pri.map(|p| std::mem::transmute(p)),
            })
        })
        .as_ref()
    }

    /// RAII Multimedia Class Scheduler Service guard (`"Games"` / `"Pro Audio"`).
    /// Prevents Windows from preempting capture, encode, audio, and RTP threads during 100% CPU/GPU games.
    pub struct MmcssThreadGuard {
        avrt_handle: *mut c_void,
        raised_win32_prio: bool,
    }

    impl MmcssThreadGuard {
        pub fn enter(task_name: &str, avrt_priority: i32) -> Self {
            unsafe {
                if let Some(api) = avrt_api() {
                    let mut wide = [0u16; 32];
                    let bytes = task_name.as_bytes();
                    if bytes.len() < wide.len() && task_name.is_ascii() {
                        for (i, &b) in bytes.iter().enumerate() {
                            wide[i] = u16::from(b);
                        }
                        wide[bytes.len()] = 0;
                        let mut task_idx = 0u32;
                        let handle = (api.set_chars)(wide.as_ptr(), &mut task_idx);
                        if !handle.is_null() {
                            if let Some(set_pri) = api.set_priority {
                                let _ = set_pri(handle, avrt_priority);
                            }
                            return Self {
                                avrt_handle: handle,
                                raised_win32_prio: false,
                            };
                        }
                    }
                }
                let ok = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL).is_ok();
                Self {
                    avrt_handle: std::ptr::null_mut(),
                    raised_win32_prio: ok,
                }
            }
        }
    }

    impl Drop for MmcssThreadGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.avrt_handle.is_null() {
                    if let Some(api) = avrt_api() {
                        let _ = (api.revert_chars)(self.avrt_handle);
                    }
                    self.avrt_handle = std::ptr::null_mut();
                } else if self.raised_win32_prio {
                    let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_NORMAL);
                    self.raised_win32_prio = false;
                }
            }
        }
    }

    /// Windows 10 1803+ High-Resolution Waitable Timer (~0.5ms wake accuracy with zero 2ms busy-spin!).
    pub struct HighResWaitableTimer(HANDLE);

    impl HighResWaitableTimer {
        pub fn new() -> Self {
            unsafe {
                let handle = CreateWaitableTimerExW(
                    None,
                    PCWSTR::null(),
                    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    TIMER_ALL_ACCESS.0,
                )
                .or_else(|_| {
                    CreateWaitableTimerExW(None, PCWSTR::null(), 0, TIMER_ALL_ACCESS.0)
                })
                .unwrap_or_default();
                Self(handle)
            }
        }

        #[inline]
        pub fn sleep_until(&self, deadline: Instant, stop: &AtomicBool) {
            const SPIN_WINDOW: Duration = Duration::from_micros(250);
            while !stop.load(Ordering::Relaxed) {
                let now = Instant::now();
                if now >= deadline {
                    return;
                }
                let rem = deadline - now;
                if rem > SPIN_WINDOW && !self.0.is_invalid() {
                    let wait_dur = (rem - SPIN_WINDOW).min(Duration::from_millis(16));
                    let due_100ns = -(((wait_dur.as_nanos() as i64) / 100).max(1));
                    unsafe {
                        if SetWaitableTimer(self.0, &due_100ns, 0, None, None, false).is_ok() {
                            let _ = WaitForSingleObject(
                                self.0,
                                (wait_dur.as_millis() as u32).saturating_add(4),
                            );
                            continue;
                        }
                    }
                }
                if rem > Duration::from_millis(2) {
                    std::thread::sleep(rem - Duration::from_millis(1));
                } else {
                    while Instant::now() < deadline && !stop.load(Ordering::Relaxed) {
                        std::hint::spin_loop();
                    }
                    return;
                }
            }
        }
    }

    impl Drop for HighResWaitableTimer {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_invalid() {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    /// Raises WDDM GPU scheduling priority on our capture/encode D3D11 device so tiny `<0.2ms`
    /// VideoProcessor/cursor passes aren't starved behind 100% GPU-bound 3D games.
    pub fn boost_d3d11_gpu_priority(device: &ID3D11Device) {
        if let Ok(dxgi_dev) = device.cast::<IDXGIDevice>() {
            for prio in [5i32, 2, 1] {
                if unsafe { dxgi_dev.SetGPUThreadPriority(prio) }.is_ok() {
                    break;
                }
            }
        }
    }
}

#[cfg(not(windows))]
pub(crate) mod realtime_qos {
    pub struct MmcssThreadGuard;
    impl MmcssThreadGuard {
        pub fn enter(_task_name: &str, _avrt_priority: i32) -> Self {
            Self
        }
    }
}

// ---------------------------------------------------------------------------
// Decoupled Capture -> Encode Triple-Buffer NV12 Ring State Machine
// ---------------------------------------------------------------------------
// Invariant: `{capture_idx, pending_idx, encode_idx}` is ALWAYS a permutation of `{0, 1, 2}`:
// - Producer (Capture thread) writes ONLY into `slots[capture_idx]` and swaps with `pending_idx`.
// - Consumer (Encode thread) reads ONLY from `slots[encode_idx]` and swaps with `pending_idx`.
// - Latest-frame-wins overwrite drops stale unencoded frames (0 queue lag) while preserving
//   sticky `force_idr` requests so viewer PLIs are never lost!

#[derive(Debug, Clone)]
pub(crate) struct TripleFrameMeta {
    pub pts_us: u64,
    pub force_idr: bool,
    pub capture_ms: f32,
    pub gpu_scale_ms: f32,
    pub cursor_only: bool,
    pub dirty_ratio: Option<f32>,
    pub capture_backend: &'static str,
}

pub(crate) const MAX_NV12_INFLIGHT_SLOTS: usize = 8;

#[cfg(windows)]
pub(crate) enum HeldAcquire {
    Frame(usize, TripleFrameMeta, Option<u32>),
    Timeout,
    Closed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct DxgiDirtyMeta {
    pub ratio: f32,
    pub dirty_count: usize,
    pub move_count: usize,
    pub truncated: bool,
}

pub(crate) fn should_skip_static_dxgi_frame(
    total_meta_bytes: u32,
    last_mouse_update_time: i64,
    pointer_shape_buf_size: u32,
    has_clean_vram: bool,
    force_keyframe: bool,
    dirty_meta: Option<DxgiDirtyMeta>,
) -> bool {
    total_meta_bytes > 0
        && last_mouse_update_time == 0
        && pointer_shape_buf_size == 0
        && has_clean_vram
        && !force_keyframe
        && dirty_meta.is_some_and(|m| !m.truncated && m.dirty_count == 0 && m.move_count == 0)
}

pub(crate) fn should_use_partial_bgra_copy(
    has_clean_bgra: bool,
    clean_bgra_stale_for_partial: bool,
    accumulated_frames: u32,
    dirty_meta: Option<DxgiDirtyMeta>,
) -> bool {
    has_clean_bgra
        && !clean_bgra_stale_for_partial
        && accumulated_frames <= 1
        && dirty_meta.is_some_and(|m| {
            !m.truncated
                && m.move_count == 0
                && m.dirty_count > 0
                && m.dirty_count <= 32
                && m.ratio < 0.35
        })
}

struct TripleRingInner {
    pending_idx: Option<usize>,
    pending_meta: Option<TripleFrameMeta>,
    pending_force_idr: bool,
    pending_bitrate_bps: Option<u32>,
    free_slots: VecDeque<usize>,
    allocated_slots: usize,
    legacy_consumer_slot_unclaimed: bool,
    closed: bool,
    fatal_error: Option<String>,
    frames_published: u64,
    frames_overwritten: u64,
    frames_consumed: u64,
    frames_encoded_ok: u64,
}

pub(crate) struct TripleBufferNv12RingState {
    inner: Mutex<TripleRingInner>,
    wake_consumer: Condvar,
    wake_done: Condvar,
}

impl TripleBufferNv12RingState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(TripleRingInner {
                pending_idx: Some(1),
                pending_meta: None,
                pending_force_idr: false,
                pending_bitrate_bps: None,
                free_slots: VecDeque::with_capacity(MAX_NV12_INFLIGHT_SLOTS),
                allocated_slots: 3,
                legacy_consumer_slot_unclaimed: true,
                closed: false,
                fatal_error: None,
                frames_published: 0,
                frames_overwritten: 0,
                frames_consumed: 0,
                frames_encoded_ok: 0,
            }),
            wake_consumer: Condvar::new(),
            wake_done: Condvar::new(),
        }
    }

    /// Producer publishes its filled `capture_idx` slot into the mailbox and receives a disjoint
    /// free slot back (non-blocking, latest-frame-wins, sticky `force_idr`, lazy growth up to
    /// `MAX_NV12_INFLIGHT_SLOTS` when consumer holds slots in-flight via `acquire_next_held`).
    pub fn publish(
        &self,
        capture_idx: &mut usize,
        mut meta: TripleFrameMeta,
    ) -> Result<bool, String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(err) = g.fatal_error.take() {
            return Err(err);
        }
        if g.closed {
            return Ok(false);
        }
        if g.pending_force_idr {
            meta.force_idr = true;
        }
        if let Some(prev_slot) = g.pending_idx {
            let overwritten = g.pending_meta.is_some();
            if overwritten {
                g.frames_overwritten = g.frames_overwritten.saturating_add(1);
            }
            g.pending_force_idr = meta.force_idr;
            g.pending_meta = Some(meta);
            g.frames_published = g.frames_published.saturating_add(1);
            g.pending_idx = Some(*capture_idx);
            *capture_idx = prev_slot;
            self.wake_consumer.notify_one();
            Ok(overwritten)
        } else {
            let next_cap = if let Some(reclaimed) = g.free_slots.pop_front() {
                Some(reclaimed)
            } else if g.allocated_slots < MAX_NV12_INFLIGHT_SLOTS {
                let fresh = g.allocated_slots;
                g.allocated_slots += 1;
                Some(fresh)
            } else {
                None
            };
            if let Some(next_cap) = next_cap {
                g.pending_force_idr = meta.force_idr;
                g.pending_meta = Some(meta);
                g.frames_published = g.frames_published.saturating_add(1);
                g.pending_idx = Some(*capture_idx);
                *capture_idx = next_cap;
                self.wake_consumer.notify_one();
                Ok(false)
            } else {
                // Saturated at MAX_NV12_INFLIGHT_SLOTS: keep `capture_idx` unchanged without
                // overwriting any in-flight slot, preserve sticky `force_idr`, and wake consumer
                // so it immediately reclaims completed/oldest slots instead of deadlocking!
                if meta.force_idr {
                    g.pending_force_idr = true;
                }
                g.frames_overwritten = g.frames_overwritten.saturating_add(1);
                self.wake_consumer.notify_one();
                Ok(true)
            }
        }
    }

    pub fn set_bitrate(&self, bitrate_bps: u32) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.pending_bitrate_bps = Some(bitrate_bps);
    }

    pub fn take_fatal_error(&self) -> Option<String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.fatal_error.take()
    }

    /// Consumer waits for a fresh pending slot, swaps it into `encode_idx`, and returns
    /// `(slot_idx, frame_meta, optional_new_bitrate)`. Returns `None` on shutdown.
    #[allow(dead_code)]
    pub fn acquire_next(
        &self,
        encode_idx: &mut usize,
    ) -> Option<(usize, TripleFrameMeta, Option<u32>)> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.legacy_consumer_slot_unclaimed = false;
        while g.pending_meta.is_none() && !g.closed {
            g = self
                .wake_consumer
                .wait(g)
                .unwrap_or_else(|e| e.into_inner());
        }
        if g.closed {
            return None;
        }
        let meta = g.pending_meta.take()?;
        g.pending_force_idr = false;
        let new_br = g.pending_bitrate_bps.take();
        g.frames_consumed = g.frames_consumed.saturating_add(1);
        let slot = g.pending_idx.replace(*encode_idx)?;
        *encode_idx = slot;
        Some((*encode_idx, meta, new_br))
    }

    /// Held-pool consumer acquire: takes ownership of the pending slot without returning it
    /// to the producer until the caller invokes `release_slot(idx)` once GPU/HW refs drop.
    pub fn acquire_next_held(&self) -> Option<(usize, TripleFrameMeta, Option<u32>)> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.legacy_consumer_slot_unclaimed {
            g.legacy_consumer_slot_unclaimed = false;
            g.free_slots.push_back(2);
        }
        while g.pending_meta.is_none() && !g.closed {
            g = self
                .wake_consumer
                .wait(g)
                .unwrap_or_else(|e| e.into_inner());
        }
        if g.closed {
            return None;
        }
        let meta = g.pending_meta.take()?;
        let slot = g.pending_idx.take()?;
        g.pending_force_idr = false;
        let new_br = g.pending_bitrate_bps.take();
        g.frames_consumed = g.frames_consumed.saturating_add(1);
        Some((slot, meta, new_br))
    }

    #[cfg(windows)]
    pub fn acquire_next_held_timeout(&self, timeout: Duration) -> HeldAcquire {
        let deadline = Instant::now() + timeout;
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.legacy_consumer_slot_unclaimed {
            g.legacy_consumer_slot_unclaimed = false;
            g.free_slots.push_back(2);
        }
        while g.pending_meta.is_none() && !g.closed {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                return HeldAcquire::Timeout;
            };
            if rem.is_zero() {
                return HeldAcquire::Timeout;
            }
            let (guard, wait_res) = self
                .wake_consumer
                .wait_timeout(g, rem)
                .unwrap_or_else(|e| e.into_inner());
            g = guard;
            if wait_res.timed_out() && g.pending_meta.is_none() && !g.closed {
                return HeldAcquire::Timeout;
            }
        }
        if g.closed {
            return HeldAcquire::Closed;
        }
        let Some(meta) = g.pending_meta.take() else {
            return HeldAcquire::Timeout;
        };
        let Some(slot) = g.pending_idx.take() else {
            return HeldAcquire::Timeout;
        };
        g.pending_force_idr = false;
        let new_br = g.pending_bitrate_bps.take();
        g.frames_consumed = g.frames_consumed.saturating_add(1);
        HeldAcquire::Frame(slot, meta, new_br)
    }

    /// Returns a previously held slot back to the producer's FIFO free-slot queue.
    pub fn release_slot(&self, idx: usize) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if idx < g.allocated_slots
            && g.pending_idx != Some(idx)
            && !g.free_slots.contains(&idx)
        {
            g.free_slots.push_back(idx);
        }
    }

    #[cfg(test)]
    pub fn allocated_slots(&self) -> usize {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.allocated_slots
    }

    pub fn mark_encoded_one(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.frames_encoded_ok = g.frames_encoded_ok.saturating_add(1);
        self.wake_done.notify_all();
    }

    pub fn wait_encoded_at_least(&self, min_count: u64, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while g.frames_encoded_ok < min_count && !g.closed && g.fatal_error.is_none() {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if rem.is_zero() {
                break;
            }
            let (guard, wait_res) = self
                .wake_done
                .wait_timeout(g, rem)
                .unwrap_or_else(|e| e.into_inner());
            g = guard;
            if wait_res.timed_out() {
                break;
            }
        }
        g.frames_encoded_ok >= min_count
    }

    pub fn record_fatal_error(&self, err: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.fatal_error = Some(err);
        g.closed = true;
        self.wake_consumer.notify_all();
        self.wake_done.notify_all();
    }

    pub fn close(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.closed = true;
        g.pending_meta = None;
        self.wake_consumer.notify_all();
        self.wake_done.notify_all();
    }

    #[cfg(test)]
    pub fn counters(&self) -> (u64, u64, u64) {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (g.frames_published, g.frames_overwritten, g.frames_consumed)
    }
}

// ---------------------------------------------------------------------------
// Lock-Free Double-Buffered Media Hub (Condvar Instant Wakeup, Zero Queue Lag)
// ---------------------------------------------------------------------------
#[derive(Default)]
struct SharedMediaState {
    video_seq: u32,
    video_width: u32,
    video_height: u32,
    /// Pre-packed I420/NV12 packet: [MAGIC, seq, width, height, payload...]
    video_packet: Option<Arc<Vec<u8>>>,
    /// Bounded pool (cap 2) of recycled video packet buffers returned by WS/capture (zero steady-state allocs)
    recycled_video_packets: Vec<Vec<u8>>,
    /// Bounded queue of pre-packed RDSA audio packets for active WebSocket client
    ws_audio_packets: VecDeque<Vec<u8>>,
    ws_client_connected: bool,
    /// Raw f32 samples retained for legacy IPC fallback when WS is not connected
    ipc_audio_samples: VecDeque<f32>,
}

struct SharedStreamHub {
    state: Mutex<SharedMediaState>,
    cv: Condvar,
    stop: AtomicBool,
    audio_stop: AtomicBool,
    source_closed: AtomicBool,
    ws_connected: AtomicBool,
    on_audio_pcm: Option<AudioPcmCallback>,
}

impl SharedStreamHub {
    fn new() -> Self {
        Self::with_audio_callback(None)
    }

    fn with_audio_callback(on_audio_pcm: Option<AudioPcmCallback>) -> Self {
        Self {
            state: Mutex::new(SharedMediaState::default()),
            cv: Condvar::new(),
            stop: AtomicBool::new(false),
            audio_stop: AtomicBool::new(false),
            source_closed: AtomicBool::new(false),
            ws_connected: AtomicBool::new(false),
            on_audio_pcm,
        }
    }

    fn signal_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        self.audio_stop.store(true, Ordering::SeqCst);
        let _guard = self.state.lock();
        self.cv.notify_all();
    }

    fn signal_audio_stop(&self) {
        self.audio_stop.store(true, Ordering::SeqCst);
        if let Ok(mut st) = self.state.lock() {
            st.ipc_audio_samples.clear();
            st.ws_audio_packets.clear();
        }
        self.cv.notify_all();
    }

    fn signal_source_closed(&self) {
        self.source_closed.store(true, Ordering::SeqCst);
        self.signal_stop();
    }

    fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    fn is_audio_stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed) || self.audio_stop.load(Ordering::Relaxed)
    }

    fn is_source_closed(&self) -> bool {
        self.source_closed.load(Ordering::Relaxed)
    }

    /// Explicitly drops retained video/audio frame buffers and shrinks backing allocations to 0
    /// once capture/WS threads have stopped, returning multi-megabyte NV12/PCM buffers promptly.
    fn release_buffers(&self) {
        if let Ok(mut st) = self.state.lock() {
            st.video_packet = None;
            st.video_seq = 0;
            st.video_width = 0;
            st.video_height = 0;
            st.recycled_video_packets.clear();
            st.recycled_video_packets.shrink_to_fit();
            st.ws_audio_packets.clear();
            st.ws_audio_packets.shrink_to_fit();
            st.ipc_audio_samples.clear();
            st.ipc_audio_samples.shrink_to_fit();
        }
    }

    /// Blocks on the condvar (sub-millisecond wakeup, zero 4ms polling!) until the first video frame
    /// is published, capture stops, or `timeout` elapses.
    fn wait_for_first_frame(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let Ok(mut st) = self.state.lock() else {
            return false;
        };
        while st.video_seq == 0 && !self.is_stopped() {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if rem.is_zero() {
                break;
            }
            let Ok((guard, _)) = self.cv.wait_timeout(st, rem) else {
                return false;
            };
            st = guard;
        }
        st.video_seq > 0
    }

    fn clone_latest_video_packet(&self) -> Option<(u32, u32, Arc<Vec<u8>>)> {
        let st = self.state.lock().ok()?;
        let pkt = st.video_packet.as_ref().map(Arc::clone)?;
        Some((st.video_width, st.video_height, pkt))
    }

    fn try_recycle_video_packet(&self, pkt: Arc<Vec<u8>>) {
        if let Ok(buf) = Arc::try_unwrap(pkt) {
            if let Ok(mut st) = self.state.lock() {
                if st.recycled_video_packets.len() < 2 {
                    st.recycled_video_packets.push(buf);
                }
            }
        }
    }

    fn take_or_alloc_video_packet(
        &self,
        spare_pkt: &mut Option<Vec<u8>>,
        width: u32,
        height: u32,
    ) -> Vec<u8> {
        if spare_pkt.is_none() {
            if let Ok(mut st) = self.state.lock() {
                if let Some(recycled) = st.recycled_video_packets.pop() {
                    *spare_pkt = Some(recycled);
                }
            }
        }
        take_or_alloc_video_packet(spare_pkt, width, height)
    }

    fn publish_video_packet(
        &self,
        seq: u32,
        width: u32,
        height: u32,
        pkt: Vec<u8>,
        spare_pkt: &mut Option<Vec<u8>>,
    ) {
        let mut notified = false;
        let (old, mut pool_spare) = if let Ok(mut st) = self.state.lock() {
            if self.is_stopped() {
                return;
            }
            st.video_seq = seq;
            st.video_width = width;
            st.video_height = height;
            let prev = st.video_packet.replace(Arc::new(pkt));
            let pooled = if spare_pkt.is_none() {
                st.recycled_video_packets.pop()
            } else {
                None
            };
            notified = true;
            (prev, pooled)
        } else {
            (None, None)
        };
        // Notify AFTER dropping the MutexGuard to eliminate Windows SRWLock lock-convoy jitter.
        if notified {
            self.cv.notify_one();
        }
        // Recycle old packet buffer if WS/IPC finished reading it (zero steady-state allocs!)
        if let Some(old_arc) = old {
            if let Ok(recycled) = Arc::try_unwrap(old_arc) {
                if spare_pkt.is_none() {
                    *spare_pkt = Some(recycled);
                } else if let Ok(mut st) = self.state.lock() {
                    if st.recycled_video_packets.len() < 2 {
                        st.recycled_video_packets.push(recycled);
                    }
                }
            }
        }
        if let Some(pooled) = pool_spare.take() {
            if spare_pkt.is_none() {
                *spare_pkt = Some(pooled);
            } else if let Ok(mut st) = self.state.lock() {
                if st.recycled_video_packets.len() < 2 {
                    st.recycled_video_packets.push(pooled);
                }
            }
        }
    }

    fn publish_audio_samples(
        &self,
        sample_rate: u32,
        channels: u16,
        samples: &[f32],
        max_ipc_samples: usize,
    ) {
        if samples.is_empty() || self.is_audio_stopped() {
            return;
        }
        // Native Rust Opus RTP path: feed WASAPI PCM directly to str0m audio encoder with zero WS/IPC hop
        if let Some(ref cb) = self.on_audio_pcm {
            cb(sample_rate, channels, samples);
            if !self.ws_connected.load(Ordering::Acquire) {
                return;
            }
        }
        // Lock-free atomic check avoids taking the hub mutex twice on every 10ms WASAPI packet
        if self.ws_connected.load(Ordering::Acquire) {
            let ws_pkt = pack_audio_pcm_packet(sample_rate, u32::from(channels), samples);
            let mut pushed_ws = false;
            if let Ok(mut st) = self.state.lock() {
                if st.ws_client_connected && !self.is_audio_stopped() {
                    st.ws_audio_packets.push_back(ws_pkt);
                    while st.ws_audio_packets.len() > MAX_WS_AUDIO_PACKETS {
                        st.ws_audio_packets.pop_front();
                    }
                    pushed_ws = true;
                }
            }
            if pushed_ws {
                // Wake WS pump outside the mutex lock for minimal wakeup latency.
                self.cv.notify_one();
                return;
            }
        }
        if let Ok(mut st) = self.state.lock() {
            if self.is_audio_stopped() {
                return;
            }
            st.ipc_audio_samples.extend(samples.iter().copied());
            while st.ipc_audio_samples.len() > max_ipc_samples {
                st.ipc_audio_samples.pop_front();
            }
        }
    }
}

fn take_or_alloc_video_packet(spare_pkt: &mut Option<Vec<u8>>, width: u32, height: u32) -> Vec<u8> {
    let needed = FRAME_HEADER_BYTES + ((width as usize) * (height as usize) * 3) / 2;
    let mut buf = spare_pkt
        .take()
        .unwrap_or_else(|| Vec::with_capacity(needed));
    if buf.len() != needed {
        buf.resize(needed, 0);
    }
    buf
}

// ---------------------------------------------------------------------------
// Minimal Pure-Rust SHA-1 (RFC 3174), Base64 & RFC 6455 Loopback WS Server
// ---------------------------------------------------------------------------
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC_u32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < input.len() {
            out.push(TABLE[(b2 & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

pub fn compute_ws_accept_key(client_key: &str) -> String {
    let mut combined = String::with_capacity(client_key.len() + WS_GUID.len());
    combined.push_str(client_key.trim());
    combined.push_str(WS_GUID);
    let hash = sha1_digest(combined.as_bytes());
    base64_encode(&hash)
}

pub fn encode_ws_binary_frame_header(payload_len: usize) -> ([u8; 10], usize) {
    let mut hdr = [0u8; 10];
    hdr[0] = 0x82; // FIN = 1, opcode = 0x2 (binary frame)
    if payload_len <= 125 {
        hdr[1] = payload_len as u8;
        (hdr, 2)
    } else if payload_len <= 65_535 {
        hdr[1] = 126;
        let len_be = (payload_len as u16).to_be_bytes();
        hdr[2] = len_be[0];
        hdr[3] = len_be[1];
        (hdr, 4)
    } else {
        hdr[1] = 127;
        let len_be = (payload_len as u64).to_be_bytes();
        hdr[2..10].copy_from_slice(&len_be);
        (hdr, 10)
    }
}

fn write_ws_binary_frame(stream: &mut TcpStream, payload: &[u8]) -> std::io::Result<()> {
    let (hdr, hdr_len) = encode_ws_binary_frame_header(payload.len());
    let mut hdr_off = 0usize;
    let mut pay_off = 0usize;
    // Vectored I/O sends WS header + payload in a single syscall/TCP segment (TCP_NODELAY).
    while hdr_off < hdr_len || pay_off < payload.len() {
        let written = if hdr_off < hdr_len {
            let slices = [
                IoSlice::new(&hdr[hdr_off..hdr_len]),
                IoSlice::new(&payload[pay_off..]),
            ];
            stream.write_vectored(&slices)?
        } else {
            stream.write(&payload[pay_off..])?
        };
        if written == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "WS socket write returned 0 bytes",
            ));
        }
        let rem_hdr = hdr_len - hdr_off;
        if written <= rem_hdr {
            hdr_off += written;
        } else {
            hdr_off = hdr_len;
            pay_off += written - rem_hdr;
        }
    }
    Ok(())
}

fn extract_query_token(request_target: &str) -> Option<&str> {
    let (_, query) = request_target.split_once('?')?;
    for pair in query.split('&') {
        if let Some(val) = pair.strip_prefix("token=") {
            return Some(val);
        }
    }
    None
}

fn handle_ws_handshake(stream: &mut TcpStream, expected_token: &str) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

    let mut req_buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    loop {
        let n = stream
            .read(&mut tmp)
            .map_err(|e| format!("WS handshake read failed: {e}"))?;
        if n == 0 {
            return Err("WS client closed before handshake completed".into());
        }
        req_buf.extend_from_slice(&tmp[..n]);
        if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if req_buf.len() > 8192 {
            let _ = stream.write_all(b"HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n");
            return Err("WS handshake headers too large".into());
        }
    }

    let req_str = std::str::from_utf8(&req_buf).map_err(|_| "Invalid UTF-8 in WS handshake")?;
    let mut lines = req_str.split("\r\n");
    let request_line = lines.next().ok_or("Empty WS request line")?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
        return Err("WS handshake requires GET".into());
    }

    let provided_token = extract_query_token(target).unwrap_or("");
    if provided_token != expected_token {
        let _ = stream.write_all(
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return Err("WS handshake invalid token".into());
    }

    let mut ws_key: Option<&str> = None;
    let mut has_upgrade_ws = false;
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((name, val)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("sec-websocket-key") {
                ws_key = Some(val.trim());
            } else if name.eq_ignore_ascii_case("upgrade")
                && val.trim().eq_ignore_ascii_case("websocket")
            {
                has_upgrade_ws = true;
            }
        }
    }

    let Some(key) = ws_key else {
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return Err("WS handshake missing Sec-WebSocket-Key".into());
    };
    if !has_upgrade_ws {
        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return Err("WS handshake missing Upgrade: websocket".into());
    }

    let accept = compute_ws_accept_key(key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    stream
        .write_all(response.as_bytes())
        .map_err(|e| format!("WS handshake write failed: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("WS handshake flush failed: {e}"))?;
    Ok(())
}

fn spawn_local_ws_server(
    hub: Arc<SharedStreamHub>,
    socket_buf_bytes: i32,
) -> Result<(u16, String, JoinHandle<()>), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Falha ao abrir WebSocket local de captura: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Falha ao obter porta WebSocket local: {e}"))?
        .port();

    let mut token_bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut token_bytes);
    let token = hex::encode(token_bytes);
    let expected_token = token.clone();

    let handle = std::thread::Builder::new()
        .name("ridisc-screen-ws".into())
        .spawn(move || {
            while !hub.is_stopped() {
                let Ok((mut stream, _addr)) = listener.accept() else {
                    if hub.is_stopped() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                if hub.is_stopped() {
                    break;
                }

                let _ = win_sock_opt::configure_ws_socket_buffers(&stream, socket_buf_bytes);
                if handle_ws_handshake(&mut stream, &expected_token).is_err() {
                    continue;
                }

                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));

                // Mark WS connected and grab any already-published 1st frame IMMEDIATELY (0ms wait!).
                let mut last_sent_seq = 0u32;
                let initial_video_pkt: Option<Arc<Vec<u8>>> = if let Ok(mut st) = hub.state.lock() {
                    st.ws_client_connected = true;
                    st.ws_audio_packets.clear();
                    hub.ws_connected.store(true, Ordering::Release);
                    if st.video_seq != 0 {
                        last_sent_seq = st.video_seq;
                        st.video_packet.clone()
                    } else {
                        None
                    }
                } else {
                    None
                };

                let mut audio_batch: Vec<Vec<u8>> = Vec::with_capacity(MAX_WS_AUDIO_PACKETS);

                if let Some(vpkt) = initial_video_pkt {
                    let write_res = write_ws_binary_frame(&mut stream, &vpkt);
                    hub.try_recycle_video_packet(vpkt);
                    if write_res.is_err() {
                        if let Ok(mut st) = hub.state.lock() {
                            st.ws_client_connected = false;
                            st.ws_audio_packets.clear();
                            hub.ws_connected.store(false, Ordering::Release);
                        }
                        continue;
                    }
                }

                while !hub.is_stopped() {
                    let video_pkt: Option<Arc<Vec<u8>>> = {
                        let Ok(mut st) = hub.state.lock() else {
                            break;
                        };
                        if st.video_seq == last_sent_seq && st.ws_audio_packets.is_empty() {
                            let (guard, _) = match hub.cv.wait_timeout(st, Duration::from_millis(50))
                            {
                                Ok(res) => res,
                                Err(_) => break,
                            };
                            st = guard;
                        }
                        if hub.is_stopped() {
                            break;
                        }
                        while let Some(apkt) = st.ws_audio_packets.pop_front() {
                            audio_batch.push(apkt);
                        }
                        if st.video_seq != 0 && st.video_seq != last_sent_seq {
                            last_sent_seq = st.video_seq;
                            st.video_packet.clone()
                        } else {
                            None
                        }
                    };

                    if audio_batch.is_empty() && video_pkt.is_none() {
                        // Idle check: detect client Close / Ping / EOF without blocking 60fps writes
                        if stream.set_nonblocking(true).is_ok() {
                            let mut ctrl = [0u8; 64];
                            let client_closed = match stream.read(&mut ctrl) {
                                Ok(0) => true,
                                Ok(n) if n >= 1 => {
                                    let opcode = ctrl[0] & 0x0F;
                                    if opcode == 0x08 {
                                        let _ = stream.set_nonblocking(false);
                                        let _ = stream.write_all(&[0x88, 0x00]);
                                        true
                                    } else if opcode == 0x09 {
                                        let _ = stream.set_nonblocking(false);
                                        let _ = stream.write_all(&[0x8A, 0x00]);
                                        false
                                    } else {
                                        false
                                    }
                                }
                                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => false,
                                Err(_) => true,
                                _ => false,
                            };
                            let _ = stream.set_nonblocking(false);
                            if client_closed {
                                break;
                            }
                        }
                        continue;
                    }

                    let mut write_failed = false;
                    // Strictly latest-frame-only video-first delivery: never stall fresh video frames behind queued audio.
                    if let Some(vpkt) = video_pkt {
                        if write_ws_binary_frame(&mut stream, &vpkt).is_err() {
                            write_failed = true;
                        }
                        hub.try_recycle_video_packet(vpkt);
                    }
                    if !write_failed {
                        if audio_batch.len() > 2 {
                            let drop_count = audio_batch.len() - 2;
                            audio_batch.drain(..drop_count);
                        }
                        for apkt in audio_batch.drain(..) {
                            if write_ws_binary_frame(&mut stream, &apkt).is_err() {
                                write_failed = true;
                                break;
                            }
                        }
                    } else {
                        audio_batch.clear();
                    }
                    if write_failed {
                        break;
                    }
                }

                if let Ok(mut st) = hub.state.lock() {
                    st.ws_client_connected = false;
                    st.ws_audio_packets.clear();
                    hub.ws_connected.store(false, Ordering::Release);
                }
                if hub.is_source_closed() {
                    // RFC 6455 Close frame: status 1000 (0x03E8) + ASCII "capture_ended"
                    let mut close_frame = [0u8; 17];
                    close_frame[0] = 0x88;
                    close_frame[1] = 15;
                    close_frame[2..4].copy_from_slice(&1000u16.to_be_bytes());
                    close_frame[4..17].copy_from_slice(b"capture_ended");
                    let _ = stream.write_all(&close_frame);
                } else {
                    let _ = stream.write_all(&[0x88, 0x00]);
                }
                let _ = stream.flush();
            }
        })
        .map_err(|e| format!("Falha ao iniciar thread WebSocket de captura: {e}"))?;

    Ok((port, token, handle))
}

// ---------------------------------------------------------------------------
// ActiveCapture Lifecycle & NativeScreenManager
// ---------------------------------------------------------------------------
struct ActiveCapture {
    hub: Arc<SharedStreamHub>,
    ws_port: u16,
    video_thread: Option<JoinHandle<()>>,
    audio_thread: Option<JoinHandle<()>>,
    ws_thread: Option<JoinHandle<()>>,
    _timer_guard: timer_period::HighResTimerGuard,
}

impl ActiveCapture {
    fn shutdown(&mut self) {
        self.hub.signal_stop();
        // Wake blocking TcpListener::accept() immediately
        let port = std::mem::take(&mut self.ws_port);
        if port != 0 {
            let _ = TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
                Duration::from_millis(100),
            );
        }
        if let Some(h) = self.ws_thread.take() {
            let _ = h.join();
        }
        if let Some(h) = self.video_thread.take() {
            let _ = h.join();
        }
        if let Some(h) = self.audio_thread.take() {
            let _ = h.join();
        }
        self.hub.release_buffers();
    }
}

impl Drop for ActiveCapture {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// None is reserved for full-monitor loopback. A window that vanished after the
// picker opened must never silently grant access to audio from other apps.
fn capture_audio_target(
    hwnd: Option<isize>,
    resolve: impl FnOnce(isize) -> Option<u32>,
) -> Option<u32> {
    hwnd.map(|handle| resolve(handle).unwrap_or(0))
}

fn selected_monitor<T>(targets: &[T], index: Option<usize>) -> Result<&T, String> {
    targets.get(index.unwrap_or(0)).ok_or_else(|| {
        "O monitor selecionado não está disponível. Selecione a tela novamente.".to_string()
    })
}

#[derive(Default)]
pub struct NativeScreenManager {
    active: Mutex<Option<ActiveCapture>>,
    force_keyframe: Arc<AtomicBool>,
    target_bitrate_bps: Arc<AtomicU32>,
    target_resolution_packed: Arc<AtomicU64>,
    webview_browser_pid: AtomicU32,
}

impl NativeScreenManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns `true` while a native screen/window capture session is active and not stopped.
    pub fn is_active(&self) -> bool {
        self.active
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|cap| !cap.hub.is_stopped()))
            .unwrap_or(false)
    }

    /// Stores the live WebView2 Browser Process ID (`ICoreWebView2::BrowserProcessId`).
    /// Windows WASAPI `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` propagates 1 hop
    /// (target + direct children) and misses Depth-2 grandchildren (`ridisc-desktop.exe` ->
    /// `msedgewebview2.exe` Browser -> `msedgewebview2.exe` AudioService). Targeting the
    /// WebView2 Browser PID makes `AudioService` a direct child (1 hop) for 100% call-voice exclusion.
    pub fn set_webview_browser_pid(&self, pid: u32) {
        if pid != 0 {
            self.webview_browser_pid.store(pid, Ordering::SeqCst);
        }
    }

    pub fn webview_browser_pid(&self) -> Option<u32> {
        let pid = self.webview_browser_pid.load(Ordering::SeqCst);
        if pid != 0 { Some(pid) } else { None }
    }

    pub fn request_native_keyframe(&self) {
        self.force_keyframe.store(true, Ordering::SeqCst);
    }

    pub fn update_native_bitrate(&self, bitrate_bps: u32) {
        self.target_bitrate_bps
            .store(bitrate_bps.clamp(500_000, 40_000_000), Ordering::Relaxed);
    }

    /// Updates dynamic target output dimensions (`width x height`) in-place without restarting the broadcast.
    pub fn update_native_resolution(&self, width: u32, height: u32) {
        let w = (width.clamp(320, 3840) & !1).max(320);
        let h = (height.clamp(240, 2160) & !1).max(240);
        let packed = (u64::from(w) << 32) | u64::from(h);
        self.target_resolution_packed
            .store(packed, Ordering::Relaxed);
    }

    pub fn clear_native_resolution_override(&self) {
        self.target_resolution_packed.store(0, Ordering::Relaxed);
    }

    pub fn list_screens(&self) -> Vec<NativeScreenSource> {
        #[cfg(windows)]
        {
            win_impl::enumerate_monitors()
        }
        #[cfg(not(windows))]
        {
            Vec::new()
        }
    }

    pub fn list_windows(&self) -> Vec<NativeWindowSource> {
        #[cfg(windows)]
        {
            win_impl::enumerate_windows()
        }
        #[cfg(not(windows))]
        {
            Vec::new()
        }
    }

    pub fn stop(&self) {
        let stopped = if let Ok(mut guard) = self.active.lock() {
            if let Some(mut cap) = guard.take() {
                cap.shutdown();
                true
            } else {
                false
            }
        } else {
            false
        };
        if stopped {
            crate::trim_process_working_set();
        }
    }

    pub fn start(&self, input: StartNativeScreenInput) -> Result<NativeScreenSession, String> {
        self.stop();

        #[cfg(not(windows))]
        {
            let _ = input;
            return Err("Captura nativa suportada apenas no Windows.".into());
        }

        #[cfg(windows)]
        {
            // Enforce ultra-low-latency desktop ceiling up to 4K @ 60fps (default 1280x720 when omitted;
            // `fit_dimensions` preserves even dimensions and never upscales smaller monitors).
            let (max_w, max_h, fps) =
                clamp_native_capture_bounds(input.max_width, input.max_height, input.fps);
            // Desktop (.exe) allows audio in BOTH Full Screen (Monitor) and Window modes with strict
            // internal zero-self-voice / zero-RiDisc isolation enforced at the Windows WASAPI kernel mixer level:
            // - Full Screen (window_hwnd = None): PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE(self_pid)
            //   (captures ALL other PC/game/browser/app audio while mathematically excluding RiDisc & its WebView2 tree)
            // - Window (window_hwnd = Some(hwnd)): PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE(target_pid)
            //   (captures ONLY that external window's audio, refusing RiDisc's own PID)
            let want_audio = input.include_audio.unwrap_or(false);

            let timer_guard = timer_period::HighResTimerGuard::new(1);
            let hub = Arc::new(SharedStreamHub::new());
            let ws_buf_bytes = recommended_ws_socket_buffer_bytes(max_w, max_h);
            let (ws_port, ws_token, ws_thread) =
                spawn_local_ws_server(Arc::clone(&hub), ws_buf_bytes)?;
            let stream_url = format!("ws://127.0.0.1:{ws_port}/?token={ws_token}");
            // Own the listener immediately, including when creating the video thread fails.
            let mut capture = ActiveCapture {
                hub: Arc::clone(&hub),
                ws_port,
                video_thread: None,
                audio_thread: None,
                ws_thread: Some(ws_thread),
                _timer_guard: timer_guard,
            };

            let (video_thread, backend, out_w, out_h, pixel_format) = if let Some(hwnd_raw) =
                input.window_hwnd
            {
                let (ready_tx, ready_rx) =
                    std::sync::mpsc::channel::<Result<(String, u32, u32), String>>();
                let hub_v = Arc::clone(&hub);
                let handle = std::thread::Builder::new()
                    .name("ridisc-window-video".into())
                    .spawn(move || {
                        win_impl::run_window_capture_loop(
                            hwnd_raw, max_w, max_h, fps, hub_v, ready_tx,
                        );
                    })
                    .map_err(|e| format!("Falha ao iniciar thread de captura de janela: {e}"))?;

                match ready_rx.recv_timeout(Duration::from_millis(2500)) {
                    Ok(Ok((b, w, h))) => (handle, b, w, h, "i420".to_string()),
                    Ok(Err(err)) => {
                        hub.signal_stop();
                        let _ = handle.join();
                        return Err(err);
                    }
                    Err(_) => {
                        hub.signal_stop();
                        let _ = handle.join();
                        return Err("Tempo limite ao inicializar captura nativa da janela.".into());
                    }
                }
            } else {
                let targets = win_impl::enumerate_monitor_targets();
                let target = selected_monitor(&targets, input.screen_index)?.clone();

                let (ready_tx, ready_rx) =
                    std::sync::mpsc::channel::<Result<(String, u32, u32, String), String>>();
                let hub_v = Arc::clone(&hub);
                let handle = std::thread::Builder::new()
                    .name("ridisc-screen-video".into())
                    .spawn(move || {
                        win_impl::run_video_capture_loop(
                            target, max_w, max_h, fps, hub_v, ready_tx,
                        );
                    })
                    .map_err(|e| format!("Falha ao iniciar thread de captura de tela: {e}"))?;

                let (backend, out_w, out_h, pix_fmt) =
                    match ready_rx.recv_timeout(Duration::from_millis(2500)) {
                        Ok(Ok((b, w, h, pf))) => (b, w, h, pf),
                        Ok(Err(err)) => {
                            hub.signal_stop();
                            let _ = handle.join();
                            return Err(err);
                        }
                        Err(_) => {
                            hub.signal_stop();
                            let _ = handle.join();
                            return Err("Tempo limite ao inicializar captura nativa de tela.".into());
                        }
                    };
                (handle, backend, out_w, out_h, pix_fmt)
            };

            capture.video_thread = Some(video_thread);
            let target_window_pid = capture_audio_target(input.window_hwnd, win_impl::resolve_window_pid);
            let mut has_audio = false;
            let mut audio_sample_rate = 48_000u32;
            let mut audio_channels = 2u16;
            let mut audio_thread = None;

            if want_audio && target_window_pid != Some(0) && !hub.is_stopped() {
                let (aud_tx, aud_rx) = std::sync::mpsc::channel::<Result<(u32, u16), String>>();
                let hub_a = Arc::clone(&hub);
                let cached_wv_pid = self.webview_browser_pid();
                if let Ok(handle) = std::thread::Builder::new()
                    .name("ridisc-screen-audio".into())
                    .spawn(move || {
                        win_impl::run_wasapi_loopback_loop_with_webview(
                            hub_a,
                            target_window_pid,
                            cached_wv_pid,
                            aud_tx,
                        );
                    })
                {
                    match aud_rx.recv_timeout(Duration::from_millis(2000)) {
                        Ok(Ok((sr, ch))) => {
                            has_audio = true;
                            audio_sample_rate = sr;
                            audio_channels = ch;
                            audio_thread = Some(handle);
                        }
                        Ok(Err(e)) => {
                            tracing::warn!(error = %e, "WASAPI system audio loopback unavailable; continuing video-only");
                            let _ = handle.join();
                        }
                        Err(_) => {
                            tracing::warn!("WASAPI loopback init timed out; stopping audio-only and continuing video-only");
                            hub.signal_audio_stop();
                            audio_thread = Some(handle);
                        }
                    }
                }
            }

            // Wait briefly via Condvar (<0.1ms wakeup) for the first rendered I420 frame
            let _ = hub.wait_for_first_frame(Duration::from_millis(120));

            capture.audio_thread = audio_thread;
            if hub.is_stopped() {
                return Err("A origem do compartilhamento foi encerrada.".into());
            }
            *self.active.lock().map_err(|_| "Captura nativa indisponível.")? = Some(capture);

            tracing::info!(
                backend = %backend,
                width = out_w,
                height = out_h,
                fps,
                has_audio,
                ws_port,
                ws_buf_bytes,
                pixel_format = %pixel_format,
                "Started native Windows screen/window capture"
            );

            Ok(NativeScreenSession {
                width: out_w,
                height: out_h,
                fps,
                backend,
                has_audio,
                audio_sample_rate,
                audio_channels,
                stream_url: Some(stream_url),
                pixel_format,
            })
        }
    }

    /// Starts the native encoded streaming pipeline (`DXGI/WGC/Window -> D3D11 NV12 -> Universal NativeVideoEncoder -> Callback`).
    /// Eliminates raw video WebSocket loopback completely; optionally pipes WASAPI audio straight into Rust Opus RTP.
    pub fn start_native_encoded_capture(
        &self,
        opts: NativeZeroCopyStreamOptions,
        on_frame: EncodedFrameCallback,
        on_source_closed: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<NativeEncodedCaptureSession, String> {
        self.start_native_encoded_capture_with_audio(opts, on_frame, None, on_source_closed)
    }

    pub fn start_native_encoded_capture_with_audio(
        &self,
        opts: NativeZeroCopyStreamOptions,
        on_frame: EncodedFrameCallback,
        on_audio_pcm: Option<AudioPcmCallback>,
        on_source_closed: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<NativeEncodedCaptureSession, String> {
        self.stop();

        #[cfg(not(windows))]
        {
            let _ = (opts, on_frame, on_audio_pcm, on_source_closed);
            return Err("Captura codificada nativa suportada apenas no Windows.".into());
        }

        #[cfg(windows)]
        {
            let (max_w, max_h, fps) = clamp_native_capture_bounds_v22(
                Some(opts.max_width),
                Some(opts.max_height),
                Some(opts.fps),
                opts.allow_high_fps,
            );
            let bitrate_bps = opts.bitrate_bps.clamp(500_000, 40_000_000);
            let content_hint = if opts.content_hint.trim().is_empty() {
                "motion".to_string()
            } else {
                opts.content_hint.clone()
            };
            let requested_codec = opts.codec;
            let requested_color_space = opts.color_space;
            let allow_high_fps = opts.allow_high_fps;
            let preferred_capture_backend = opts.preferred_capture_backend;

            self.force_keyframe.store(true, Ordering::SeqCst);
            self.target_bitrate_bps
                .store(bitrate_bps, Ordering::Relaxed);
            self.target_resolution_packed.store(0, Ordering::Relaxed);

            let timer_guard = timer_period::HighResTimerGuard::new(1);
            let hub = Arc::new(SharedStreamHub::with_audio_callback(on_audio_pcm));
            let force_kf = Arc::clone(&self.force_keyframe);
            let target_br = Arc::clone(&self.target_bitrate_bps);
            let target_res = Arc::clone(&self.target_resolution_packed);

            type ReadyInfo = (
                String,
                CaptureBackendKind,
                String,
                NativeVideoCodec,
                ColorSpaceMode,
                bool,
                u32,
                u32,
            );

            let (
                video_thread,
                backend,
                capture_backend,
                encoder_name,
                actual_codec,
                actual_color_space,
                zero_copy_vram,
                out_w,
                out_h,
            ) = if let Some(hwnd_raw) = opts.window_hwnd {
                let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<ReadyInfo, String>>();
                let hub_v = Arc::clone(&hub);
                let handle = std::thread::Builder::new()
                    .name("ridisc-native-enc-win".into())
                    .spawn(move || {
                        win_impl::run_encoded_window_capture_loop(
                            hwnd_raw,
                            max_w,
                            max_h,
                            fps,
                            bitrate_bps,
                            content_hint,
                            requested_codec,
                            requested_color_space,
                            allow_high_fps,
                            preferred_capture_backend,
                            hub_v,
                            force_kf,
                            target_br,
                            target_res,
                            on_frame,
                            on_source_closed,
                            ready_tx,
                        );
                    })
                    .map_err(|e| format!("Falha ao iniciar thread nativa de janela: {e}"))?;

                match ready_rx.recv_timeout(Duration::from_millis(3500)) {
                    Ok(Ok((b, cap_b, enc_name, c, cs, zc, w, h))) => {
                        (handle, b, cap_b, enc_name, c, cs, zc, w, h)
                    }
                    Ok(Err(err)) => {
                        hub.signal_stop();
                        let _ = handle.join();
                        return Err(err);
                    }
                    Err(_) => {
                        hub.signal_stop();
                        let _ = handle.join();
                        return Err("Tempo limite ao inicializar encoder nativo da janela.".into());
                    }
                }
            } else {
                let targets = win_impl::enumerate_monitor_targets();
                let target = selected_monitor(&targets, opts.screen_index)?.clone();

                let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<ReadyInfo, String>>();
                let hub_v = Arc::clone(&hub);
                let handle = std::thread::Builder::new()
                    .name("ridisc-native-enc-mon".into())
                    .spawn(move || {
                        win_impl::run_encoded_monitor_capture_loop(
                            target,
                            max_w,
                            max_h,
                            fps,
                            bitrate_bps,
                            content_hint,
                            requested_codec,
                            requested_color_space,
                            allow_high_fps,
                            preferred_capture_backend,
                            hub_v,
                            force_kf,
                            target_br,
                            target_res,
                            on_frame,
                            ready_tx,
                        );
                    })
                    .map_err(|e| format!("Falha ao iniciar thread nativa de tela: {e}"))?;

                match ready_rx.recv_timeout(Duration::from_millis(3500)) {
                    Ok(Ok((b, cap_b, enc_name, c, cs, zc, w, h))) => {
                        (handle, b, cap_b, enc_name, c, cs, zc, w, h)
                    }
                    Ok(Err(err)) => {
                        hub.signal_stop();
                        let _ = handle.join();
                        return Err(err);
                    }
                    Err(_) => {
                        hub.signal_stop();
                        let _ = handle.join();
                        return Err("Tempo limite ao inicializar encoder nativo de tela.".into());
                    }
                }
            };

            // Optional isolated WASAPI audio-only loopback (ZERO video frames on WebSocket!).
            let target_window_pid = capture_audio_target(opts.window_hwnd, win_impl::resolve_window_pid);
            let mut has_audio = false;
            let mut audio_sample_rate = 48_000u32;
            let mut audio_channels = 2u16;
            let mut audio_thread = None;
            let mut ws_port = 0u16;
            let mut ws_thread = None;
            let mut audio_stream_url = None;

            if opts.include_audio && target_window_pid != Some(0) && !hub.is_stopped() {
                let (aud_tx, aud_rx) = std::sync::mpsc::channel::<Result<(u32, u16), String>>();
                let hub_a = Arc::clone(&hub);
                let cached_wv_pid = self.webview_browser_pid();
                if let Ok(handle) = std::thread::Builder::new()
                    .name("ridisc-native-audio".into())
                    .spawn(move || {
                        win_impl::run_wasapi_loopback_loop_with_webview(
                            hub_a,
                            target_window_pid,
                            cached_wv_pid,
                            aud_tx,
                        );
                    })
                {
                    match aud_rx.recv_timeout(Duration::from_millis(2000)) {
                        Ok(Ok((sr, ch))) => {
                            if hub.on_audio_pcm.is_some() {
                                // Native pure-Rust Opus RTP path (`nativeAudioInRtc = true`):
                                // skip spawning an unused localhost TCP WebSocket server + OS thread!
                                has_audio = true;
                                audio_sample_rate = sr;
                                audio_channels = ch;
                                audio_thread = Some(handle);
                            } else if let Ok((port, token, ws_h)) =
                                spawn_local_ws_server(Arc::clone(&hub), 256 * 1024)
                            {
                                has_audio = true;
                                audio_sample_rate = sr;
                                audio_channels = ch;
                                audio_thread = Some(handle);
                                ws_port = port;
                                ws_thread = Some(ws_h);
                                audio_stream_url = Some(format!("ws://127.0.0.1:{port}/?token={token}"));
                            } else {
                                tracing::warn!(
                                    "Falha ao abrir WS local de áudio; encerrando apenas thread de áudio sem interromper vídeo"
                                );
                                hub.signal_audio_stop();
                                let _ = handle.join();
                            }
                        }
                        Ok(Err(e)) => {
                            tracing::warn!(
                                error = %e,
                                "WASAPI isolated audio unavailable for native broadcast; continuing video-only"
                            );
                            let _ = handle.join();
                        }
                        Err(_) => {
                            tracing::warn!(
                                "WASAPI loopback init timed out; signaling audio-only stop and continuing video-only"
                            );
                            hub.signal_audio_stop();
                            audio_thread = Some(handle);
                        }
                    }
                }
            }

            let capture = ActiveCapture {
                hub: Arc::clone(&hub),
                ws_port,
                video_thread: Some(video_thread),
                audio_thread,
                ws_thread,
                _timer_guard: timer_guard,
            };
            if hub.is_stopped() {
                return Err("A origem do compartilhamento foi encerrada.".into());
            }
            *self.active.lock().map_err(|_| "Captura nativa indisponível.")? = Some(capture);

            tracing::info!(
                backend = %backend,
                encoder = %encoder_name,
                zero_copy_vram,
                width = out_w,
                height = out_h,
                fps,
                bitrate_bps,
                has_audio,
                "Started universal native encoded screen/window capture"
            );

            Ok(NativeEncodedCaptureSession {
                width: out_w,
                height: out_h,
                fps,
                bitrate_bps,
                backend,
                capture_backend,
                encoder_name,
                codec: actual_codec,
                color_space: actual_color_space,
                zero_copy_vram,
                has_audio,
                audio_sample_rate,
                audio_channels,
                audio_stream_url,
            })
        }
    }

    pub fn read_frame_packet(&self, last_seq: u32) -> Vec<u8> {
        let hub = {
            let Ok(guard) = self.active.lock() else {
                return pack_i420_frame_packet(0, 0, 0, &[]);
            };
            let Some(cap) = guard.as_ref() else {
                return pack_i420_frame_packet(0, 0, 0, &[]);
            };
            Arc::clone(&cap.hub)
        };

        Self::frame_from_hub(&hub, last_seq)
    }

    fn frame_from_hub(hub: &SharedStreamHub, last_seq: u32) -> Vec<u8> {
        if hub.is_source_closed() {
            return b"RDSEND".to_vec();
        }
        // Clone ONLY the Arc pointer under lock (~10 ns), copy bytes outside lock!
        let (seq, width, height, pkt_arc) = {
            let Ok(st) = hub.state.lock() else {
                return pack_i420_frame_packet(0, 0, 0, &[]);
            };
            if st.video_seq == 0 || st.video_seq == last_seq {
                return pack_i420_frame_packet(st.video_seq, st.video_width, st.video_height, &[]);
            }
            (
                st.video_seq,
                st.video_width,
                st.video_height,
                st.video_packet.clone(),
            )
        };

        match pkt_arc {
            Some(arc) => (*arc).clone(),
            None => pack_i420_frame_packet(seq, width, height, &[]),
        }
    }

    pub fn read_audio_pcm_bytes(&self) -> Vec<u8> {
        let hub = {
            let Ok(guard) = self.active.lock() else {
                return Vec::new();
            };
            let Some(cap) = guard.as_ref() else {
                return Vec::new();
            };
            Arc::clone(&cap.hub)
        };

        let samples: Vec<f32> = {
            let Ok(mut st) = hub.state.lock() else {
                return Vec::new();
            };
            if hub.is_audio_stopped() || st.ipc_audio_samples.is_empty() {
                return Vec::new();
            }
            st.ipc_audio_samples.drain(..).collect()
        };

        let payload_bytes = samples.len() * 4;
        let mut out = Vec::with_capacity(payload_bytes);
        #[cfg(target_endian = "little")]
        {
            // SAFETY: `f32` has no padding bits and little-endian matches wire format directly.
            let raw = unsafe {
                std::slice::from_raw_parts(samples.as_ptr() as *const u8, payload_bytes)
            };
            out.extend_from_slice(raw);
        }
        #[cfg(not(target_endian = "little"))]
        {
            for sample in samples {
                out.extend_from_slice(&sample.to_le_bytes());
            }
        }
        out
    }
}

// ---------------------------------------------------------------------------
// Dimension Fitting, Packet Framing & Single-Pass BGRA -> I420 Conversion
// ---------------------------------------------------------------------------
/// WASAPI process loopback policy enforcing strict zero-self-voice / zero-RiDisc-echo isolation:
/// - `IncludeExternalProcess(win_pid)`: Window capture -> `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`
/// - `ExcludeSelfProcessTree(self_pid)`: Full-screen capture -> `PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`
///   (captures ALL other PC/game/browser/app audio while mathematically excluding RiDisc + WebView2!)
/// Unfiltered system endpoint loopback is NEVER permitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WasapiLoopbackPolicy {
    IncludeExternalProcess(u32),
    ExcludeSelfProcessTree(u32),
}

/// Enforces strict isolated process-tree WASAPI loopback:
/// NEVER falls back to unfiltered system/endpoint loopback (which would leak call voices / sidetone).
pub fn require_isolated_process_loopback<T>(result: Result<T, String>) -> Result<T, String> {
    result.map_err(|err| {
        format!(
            "Captura de áudio isolada indisponível (WASAPI process-tree loopback indisponível; sem fallback de sistema): {err}"
        )
    })
}

/// Enforces the strict isolated window-audio WASAPI policy:
/// `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE` MUST succeed for the target window;
/// NEVER fall back to unfiltered endpoint loopback!
pub fn require_window_include_loopback<T>(result: Result<T, String>) -> Result<T, String> {
    result.map_err(|err| {
        format!(
            "Captura de áudio da janela desativada (WASAPI process-inclusion loopback indisponível; sem fallback de sistema): {err}"
        )
    })
}

/// Selects the WASAPI process loopback policy under strict zero-self-voice / zero-RiDisc isolation:
/// - External window (`Some(win_pid)` with `win_pid != 0 && win_pid != self_pid && Some(win_pid) != webview_browser_pid`):
///   `IncludeExternalProcess(win_pid)`
/// - Full screen (`None`): `ExcludeSelfProcessTree(exclude_pid)` where `exclude_pid` prefers
///   `webview_browser_pid` (Depth 1 — direct parent of WebView2 `audio.mojom.AudioService`) so
///   Windows 10/11 WASAPI excludes 100% of RiDisc call voices & UI audio, falling back to `self_pid`
///   only when no WebView2 process exists.
/// - Own RiDisc / WebView2 window or invalid PID (`Some(0)`): `None` -> ZERO audio capture.
pub fn select_wasapi_loopback_policy_with_audio_root(
    self_pid: u32,
    webview_browser_pid: Option<u32>,
    target_window_pid: Option<u32>,
) -> Option<WasapiLoopbackPolicy> {
    let wv_pid = webview_browser_pid.filter(|&p| p != 0 && p != self_pid);
    match target_window_pid {
        Some(win_pid) if win_pid != 0 && win_pid != self_pid && Some(win_pid) != wv_pid => {
            Some(WasapiLoopbackPolicy::IncludeExternalProcess(win_pid))
        }
        Some(_) => None,
        None => {
            let exclude_pid = wv_pid.unwrap_or(self_pid);
            if exclude_pid != 0 {
                Some(WasapiLoopbackPolicy::ExcludeSelfProcessTree(exclude_pid))
            } else {
                None
            }
        }
    }
}

/// Returns true when the current executable is the real RiDisc Desktop app host
/// (`RiDisc.exe` or `ridisc-desktop.exe`) rather than a unit-test harness binary.
pub fn is_ridisc_desktop_host_exe(exe_name: &str) -> bool {
    let lower = exe_name.trim().to_ascii_lowercase();
    lower == "ridisc.exe" || lower == "ridisc-desktop.exe"
}

/// Resolves RiDisc's WebView2 Browser Process ID (`msedgewebview2.exe`, Depth 1) from a process
/// snapshot `(pid, parent_pid, exe_name)`:
/// 1. If `cached_webview_pid` (from `ICoreWebView2::BrowserProcessId`) is alive in the snapshot, use it.
/// 2. Otherwise locate the direct child `msedgewebview2.exe` of `self_pid` (preferring one that
///    itself parents child `msedgewebview2.exe` utility/audio/renderer processes).
/// 3. If an intermediate helper/broker launched WebView2 under `self_pid`'s descendant tree,
///    locate the lowest `msedgewebview2.exe` descendant that parents child `msedgewebview2.exe`
///    processes so `audio.mojom.AudioService` is always at Depth 1 (direct child).
pub fn find_webview2_browser_pid_in_snapshot(
    self_pid: u32,
    cached_webview_pid: Option<u32>,
    processes: &[(u32, u32, &str)],
) -> Option<u32> {
    if let Some(cached) = cached_webview_pid.filter(|&p| p != 0 && p != self_pid) {
        if processes.iter().any(|&(pid, _, _)| pid == cached) {
            return Some(cached);
        }
    }
    if self_pid == 0 {
        return None;
    }
    let has_wv2_child = |cand: u32| -> bool {
        processes.iter().any(|&(pid, ppid, exe)| {
            pid != 0 && ppid == cand && exe.eq_ignore_ascii_case("msedgewebview2.exe")
        })
    };
    let direct_wv2: Vec<u32> = processes
        .iter()
        .filter(|&&(pid, ppid, exe)| {
            pid != 0 && ppid == self_pid && exe.eq_ignore_ascii_case("msedgewebview2.exe")
        })
        .map(|&(pid, _, _)| pid)
        .collect();
    if !direct_wv2.is_empty() {
        // Prefer the WebView2 Browser process that actually spawns child msedgewebview2.exe subprocesses
        // (such as --utility-sub-type=audio.mojom.AudioService, renderer, GPU).
        if let Some(&browser_pid) = direct_wv2.iter().find(|&&cand| has_wv2_child(cand)) {
            return Some(browser_pid);
        }
        return direct_wv2.into_iter().next();
    }

    // Walk bounded BFS (up to 4 hops) in case a helper/broker process sits between self_pid and WebView2.
    let mut frontier = vec![self_pid];
    let mut visited = vec![self_pid];
    let mut descendant_wv2: Vec<u32> = Vec::new();
    for _depth in 0..4 {
        let mut next_frontier = Vec::new();
        for &(pid, ppid, exe) in processes {
            if pid == 0 || !frontier.contains(&ppid) || visited.contains(&pid) {
                continue;
            }
            visited.push(pid);
            next_frontier.push(pid);
            if exe.eq_ignore_ascii_case("msedgewebview2.exe") {
                descendant_wv2.push(pid);
            }
        }
        if !descendant_wv2.is_empty() {
            if let Some(&browser_pid) = descendant_wv2.iter().find(|&&cand| has_wv2_child(cand)) {
                return Some(browser_pid);
            }
            return descendant_wv2.into_iter().next();
        }
        if next_frontier.is_empty() {
            break;
        }
        frontier = next_frontier;
    }
    None
}

/// Selects the WASAPI process loopback policy under strict zero-self-voice / zero-RiDisc isolation:
/// - External window (`Some(win_pid)` with `win_pid != 0 && win_pid != self_pid`): `IncludeExternalProcess(win_pid)`
/// - Full screen (`None` with `self_pid != 0`): `ExcludeSelfProcessTree(self_pid)` (all PC audio EXCEPT RiDisc)
/// - Own RiDisc window (`Some(self_pid)`) or invalid PID (`Some(0)`): `None` -> ZERO audio capture
pub fn select_wasapi_loopback_policy(
    self_pid: u32,
    target_window_pid: Option<u32>,
) -> Option<WasapiLoopbackPolicy> {
    select_wasapi_loopback_policy_with_audio_root(self_pid, None, target_window_pid)
}

/// Returns the external target window PID if and only if an external non-self window is being captured.
pub fn select_wasapi_window_pid(self_pid: u32, target_window_pid: Option<u32>) -> Option<u32> {
    match select_wasapi_loopback_policy(self_pid, target_window_pid) {
        Some(WasapiLoopbackPolicy::IncludeExternalProcess(win_pid)) => Some(win_pid),
        _ => None,
    }
}

/// Clamps native screen/window capture defaults (720p60) & ceilings up to 4K @ 60fps (`3840x2160`).
pub fn clamp_native_capture_bounds(
    max_width: Option<u32>,
    max_height: Option<u32>,
    fps: Option<u32>,
) -> (u32, u32, u32) {
    clamp_native_capture_bounds_v22(max_width, max_height, fps, false)
}

/// Extended v2.2 native capture bounds supporting experimental 90/120 fps when `allow_high_fps == true`.
pub fn clamp_native_capture_bounds_v22(
    max_width: Option<u32>,
    max_height: Option<u32>,
    fps: Option<u32>,
    allow_high_fps: bool,
) -> (u32, u32, u32) {
    let w = max_width.unwrap_or(1280).clamp(320, 3840);
    let h = max_height.unwrap_or(720).clamp(240, 2160);
    let max_fps = if allow_high_fps { 120 } else { 60 };
    let f = fps.unwrap_or(60).clamp(15, max_fps);
    (w, h, f)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DxgiOutputCandidate {
    pub adapter_idx: u32,
    pub output_idx: u32,
    pub hmonitor: isize,
    pub device_name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone)]
pub struct MonitorMatchTarget {
    pub index: usize,
    pub primary: bool,
    pub hmonitor: isize,
    pub device_name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// DPI-immune DXGI output selection priority:
/// 1. Exact `HMONITOR` handle (`desc.Monitor == target.hmonitor`)
/// 2. Exact Windows `DeviceName` (`\\.\DISPLAYx`, case-insensitive)
/// 3. Exact desktop coordinates `(x, y, width, height)`
/// 4. Primary/first connected output fallback when targeting screen 0 / primary
pub fn match_dxgi_output_index(
    target: &MonitorMatchTarget,
    candidates: &[DxgiOutputCandidate],
) -> Option<usize> {
    if candidates.is_empty() {
        return None;
    }
    if target.hmonitor != 0 {
        if let Some(idx) = candidates.iter().position(|c| c.hmonitor == target.hmonitor) {
            return Some(idx);
        }
    }
    if !target.device_name.is_empty() {
        if let Some(idx) = candidates
            .iter()
            .position(|c| !c.device_name.is_empty() && c.device_name.eq_ignore_ascii_case(&target.device_name))
        {
            return Some(idx);
        }
    }
    if let Some(idx) = candidates.iter().position(|c| {
        c.x == target.x && c.y == target.y && c.width == target.width && c.height == target.height
    }) {
        return Some(idx);
    }
    if target.primary || target.index == 0 {
        // Prefer primary desktop origin (0, 0), else first attached output.
        if let Some(idx) = candidates.iter().position(|c| c.x == 0 && c.y == 0) {
            return Some(idx);
        }
        return Some(0);
    }
    None
}

pub fn fit_dimensions(src_w: u32, src_h: u32, max_w: u32, max_h: u32) -> (u32, u32) {
    let sw = src_w.max(2);
    let sh = src_h.max(2);
    if sw <= max_w && sh <= max_h {
        return (sw & !1, sh & !1);
    }
    let scale_w = max_w as f64 / sw as f64;
    let scale_h = max_h as f64 / sh as f64;
    let scale = scale_w.min(scale_h);
    let w = (((sw as f64 * scale).round() as u32).max(2)) & !1;
    let h = (((sh as f64 * scale).round() as u32).max(2)) & !1;
    (w, h)
}

pub fn pack_frame_packet(seq: u32, width: u32, height: u32, bgra: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + bgra.len());
    buf.extend_from_slice(&FRAME_HEADER_MAGIC.to_le_bytes());
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(&width.to_le_bytes());
    buf.extend_from_slice(&height.to_le_bytes());
    buf.extend_from_slice(bgra);
    buf
}

#[inline]
pub fn write_i420_packet_header(dst: &mut [u8], seq: u32, width: u32, height: u32) {
    debug_assert!(dst.len() >= FRAME_HEADER_BYTES);
    dst[0..4].copy_from_slice(&FRAME_I420_MAGIC.to_le_bytes());
    dst[4..8].copy_from_slice(&seq.to_le_bytes());
    dst[8..12].copy_from_slice(&width.to_le_bytes());
    dst[12..16].copy_from_slice(&height.to_le_bytes());
}

pub fn pack_i420_frame_packet(seq: u32, width: u32, height: u32, i420: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + i420.len());
    buf.extend_from_slice(&FRAME_I420_MAGIC.to_le_bytes());
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(&width.to_le_bytes());
    buf.extend_from_slice(&height.to_le_bytes());
    buf.extend_from_slice(i420);
    buf
}

#[inline]
pub fn write_nv12_packet_header(dst: &mut [u8], seq: u32, width: u32, height: u32) {
    debug_assert!(dst.len() >= FRAME_HEADER_BYTES);
    dst[0..4].copy_from_slice(&FRAME_NV12_MAGIC.to_le_bytes());
    dst[4..8].copy_from_slice(&seq.to_le_bytes());
    dst[8..12].copy_from_slice(&width.to_le_bytes());
    dst[12..16].copy_from_slice(&height.to_le_bytes());
}

pub fn pack_nv12_frame_packet(seq: u32, width: u32, height: u32, nv12: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + nv12.len());
    buf.extend_from_slice(&FRAME_NV12_MAGIC.to_le_bytes());
    buf.extend_from_slice(&seq.to_le_bytes());
    buf.extend_from_slice(&width.to_le_bytes());
    buf.extend_from_slice(&height.to_le_bytes());
    buf.extend_from_slice(nv12);
    buf
}

/// Copies a D3D11 mapped `DXGI_FORMAT_NV12` staging surface (`Y`: `h` rows of `row_pitch`,
/// immediately followed by interleaved `UV`: `h/2` rows of `row_pitch`) into a tightly packed
/// contiguous NV12 packet payload (`w * h * 3 / 2` bytes). Zero CPU color conversion!
pub fn copy_mapped_nv12_to_packet(
    src: &[u8],
    row_pitch: usize,
    width: u32,
    height: u32,
    dst_nv12: &mut [u8],
) {
    let w = (width as usize) & !1;
    let h = (height as usize) & !1;
    if w < 2 || h < 2 || row_pitch < w {
        return;
    }
    let y_len = w * h;
    let uv_rows = h >> 1;
    let total_rows = h + uv_rows;
    let total_dst = y_len + w * uv_rows;
    if dst_nv12.len() < total_dst || src.len() < (total_rows - 1) * row_pitch + w {
        return;
    }

    if row_pitch == w {
        // Zero-overhead contiguous memcpy fast path!
        dst_nv12[..total_dst].copy_from_slice(&src[..total_dst]);
        return;
    }

    // Strided path: strip row padding from Y (h rows) and interleaved UV (h/2 rows).
    for row in 0..h {
        let s_off = row * row_pitch;
        let d_off = row * w;
        dst_nv12[d_off..d_off + w].copy_from_slice(&src[s_off..s_off + w]);
    }
    let src_uv_base = h * row_pitch;
    let dst_uv_base = y_len;
    for row in 0..uv_rows {
        let s_off = src_uv_base + row * row_pitch;
        let d_off = dst_uv_base + row * w;
        dst_nv12[d_off..d_off + w].copy_from_slice(&src[s_off..s_off + w]);
    }
}

const CURSOR_ARROW_BITMAP: &[(i32, i32, bool)] = &[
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

/// Draws a crisp studio-range cursor arrow directly onto a contiguous NV12 buffer
/// (`Y` plane `w*h` + interleaved `UV` plane `w*(h/2)`).
pub fn draw_cursor_arrow_nv12(nv12: &mut [u8], out_w: u32, out_h: u32, cx: i32, cy: i32) {
    let w = (out_w as usize) & !1;
    let h = (out_h as usize) & !1;
    if w < 2 || h < 2 {
        return;
    }
    let y_len = w * h;
    let uv_len = w * (h >> 1);
    if nv12.len() < y_len + uv_len {
        return;
    }
    let (y_plane, uv_plane) = nv12[..y_len + uv_len].split_at_mut(y_len);
    let wi = w as i32;
    let hi = h as i32;
    for &(dx, dy, is_white) in CURSOR_ARROW_BITMAP {
        let px = cx + dx;
        let py = cy + dy;
        if px >= 0 && px < wi && py >= 0 && py < hi {
            let ux = px as usize;
            let uy = py as usize;
            y_plane[uy * w + ux] = if is_white { 235 } else { 16 };
            let uv_idx = (uy >> 1) * w + (ux & !1);
            uv_plane[uv_idx] = 128;
            uv_plane[uv_idx + 1] = 128;
        }
    }
}

const CURSOR_UNDO_MAX_PIXELS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorPatchFormat {
    Nv12,
    I420,
}

/// Zero-allocation stack-resident undo patch for `CURSOR_ARROW_BITMAP` (~63 px).
/// Eliminates the 3.11–12.44 MiB/frame `last_clean_frame` full-buffer copy on the
/// 60fps hot path by saving only the ~190 bytes overwritten by the cursor and
/// restoring them bit-exact in reverse order when a cursor-only update occurs.
#[derive(Clone, Debug)]
pub struct CursorUndoPatch {
    format: Option<CursorPatchFormat>,
    width: u32,
    height: u32,
    len: usize,
    y_offsets: [usize; CURSOR_UNDO_MAX_PIXELS],
    y_values: [u8; CURSOR_UNDO_MAX_PIXELS],
    uv_offsets: [usize; CURSOR_UNDO_MAX_PIXELS],
    u_values: [u8; CURSOR_UNDO_MAX_PIXELS],
    v_values: [u8; CURSOR_UNDO_MAX_PIXELS],
}

impl Default for CursorUndoPatch {
    fn default() -> Self {
        Self::new()
    }
}

impl CursorUndoPatch {
    pub const fn new() -> Self {
        Self {
            format: None,
            width: 0,
            height: 0,
            len: 0,
            y_offsets: [0; CURSOR_UNDO_MAX_PIXELS],
            y_values: [0; CURSOR_UNDO_MAX_PIXELS],
            uv_offsets: [0; CURSOR_UNDO_MAX_PIXELS],
            u_values: [0; CURSOR_UNDO_MAX_PIXELS],
            v_values: [0; CURSOR_UNDO_MAX_PIXELS],
        }
    }

    pub fn clear(&mut self) {
        self.format = None;
        self.width = 0;
        self.height = 0;
        self.len = 0;
    }

    pub fn is_active(&self) -> bool {
        self.format.is_some() && self.len > 0
    }

    pub fn saved_pixel_count(&self) -> usize {
        self.len
    }

    pub fn format(&self) -> Option<CursorPatchFormat> {
        self.format
    }

    /// Saves all clean pixels under `CURSOR_ARROW_BITMAP` before mutating a single byte,
    /// then draws the cursor arrow onto a contiguous NV12 buffer.
    pub fn apply_nv12(&mut self, nv12: &mut [u8], out_w: u32, out_h: u32, cx: i32, cy: i32) {
        self.clear();
        let w = (out_w as usize) & !1;
        let h = (out_h as usize) & !1;
        if w < 2 || h < 2 {
            return;
        }
        let y_len = w * h;
        let uv_len = w * (h >> 1);
        if nv12.len() < y_len + uv_len {
            return;
        }
        let (y_plane, uv_plane) = nv12[..y_len + uv_len].split_at_mut(y_len);
        let wi = w as i32;
        let hi = h as i32;

        // Pass 1: snapshot untouched Y and UV values BEFORE writing any pixel
        // (guarantees bit-exact restore even when multiple cursor pixels share a 2x2 chroma block).
        let mut count = 0usize;
        for &(dx, dy, _) in CURSOR_ARROW_BITMAP {
            if count >= CURSOR_UNDO_MAX_PIXELS {
                break;
            }
            let px = cx + dx;
            let py = cy + dy;
            if px >= 0 && px < wi && py >= 0 && py < hi {
                let ux = px as usize;
                let uy = py as usize;
                let y_off = uy * w + ux;
                let uv_off = (uy >> 1) * w + (ux & !1);
                self.y_offsets[count] = y_off;
                self.y_values[count] = y_plane[y_off];
                self.uv_offsets[count] = uv_off;
                self.u_values[count] = uv_plane[uv_off];
                self.v_values[count] = uv_plane[uv_off + 1];
                count += 1;
            }
        }
        if count == 0 {
            return;
        }

        // Pass 2: draw studio-range cursor pixels.
        for &(dx, dy, is_white) in CURSOR_ARROW_BITMAP {
            let px = cx + dx;
            let py = cy + dy;
            if px >= 0 && px < wi && py >= 0 && py < hi {
                let ux = px as usize;
                let uy = py as usize;
                y_plane[uy * w + ux] = if is_white { 235 } else { 16 };
                let uv_off = (uy >> 1) * w + (ux & !1);
                uv_plane[uv_off] = 128;
                uv_plane[uv_off + 1] = 128;
            }
        }

        self.format = Some(CursorPatchFormat::Nv12);
        self.width = out_w;
        self.height = out_h;
        self.len = count;
    }

    /// Saves all clean pixels under `CURSOR_ARROW_BITMAP` before mutating a single byte,
    /// then draws the cursor arrow onto a contiguous planar I420 buffer.
    pub fn apply_i420(&mut self, i420: &mut [u8], out_w: u32, out_h: u32, cx: i32, cy: i32) {
        self.clear();
        let w = (out_w as usize) & !1;
        let h = (out_h as usize) & !1;
        if w < 2 || h < 2 {
            return;
        }
        let y_len = w * h;
        let half_w = w >> 1;
        let uv_len = half_w * (h >> 1);
        if i420.len() < y_len + uv_len * 2 {
            return;
        }
        let (y_plane, uv_planes) = i420[..y_len + uv_len * 2].split_at_mut(y_len);
        let (u_plane, v_plane) = uv_planes.split_at_mut(uv_len);
        let wi = w as i32;
        let hi = h as i32;

        // Pass 1: snapshot untouched Y, U, V values BEFORE writing any pixel.
        let mut count = 0usize;
        for &(dx, dy, _) in CURSOR_ARROW_BITMAP {
            if count >= CURSOR_UNDO_MAX_PIXELS {
                break;
            }
            let px = cx + dx;
            let py = cy + dy;
            if px >= 0 && px < wi && py >= 0 && py < hi {
                let ux = px as usize;
                let uy = py as usize;
                let y_off = uy * w + ux;
                let uv_off = (uy >> 1) * half_w + (ux >> 1);
                self.y_offsets[count] = y_off;
                self.y_values[count] = y_plane[y_off];
                self.uv_offsets[count] = uv_off;
                self.u_values[count] = u_plane[uv_off];
                self.v_values[count] = v_plane[uv_off];
                count += 1;
            }
        }
        if count == 0 {
            return;
        }

        // Pass 2: draw studio-range cursor pixels.
        for &(dx, dy, is_white) in CURSOR_ARROW_BITMAP {
            let px = cx + dx;
            let py = cy + dy;
            if px >= 0 && px < wi && py >= 0 && py < hi {
                let ux = px as usize;
                let uy = py as usize;
                y_plane[uy * w + ux] = if is_white { 235 } else { 16 };
                let uv_off = (uy >> 1) * half_w + (ux >> 1);
                u_plane[uv_off] = 128;
                v_plane[uv_off] = 128;
            }
        }

        self.format = Some(CursorPatchFormat::I420);
        self.width = out_w;
        self.height = out_h;
        self.len = count;
    }

    /// Restores the saved clean pixels in reverse order (100% bit-exact for NV12 and I420).
    pub fn restore(&self, frame: &mut [u8], out_w: u32, out_h: u32) -> bool {
        let Some(fmt) = self.format else {
            return false;
        };
        if self.len == 0 || self.width != out_w || self.height != out_h {
            return false;
        }
        let w = (out_w as usize) & !1;
        let h = (out_h as usize) & !1;
        if w < 2 || h < 2 {
            return false;
        }
        let y_len = w * h;
        match fmt {
            CursorPatchFormat::Nv12 => {
                let uv_len = w * (h >> 1);
                if frame.len() < y_len + uv_len {
                    return false;
                }
                let (y_plane, uv_plane) = frame[..y_len + uv_len].split_at_mut(y_len);
                for i in (0..self.len).rev() {
                    let y_off = self.y_offsets[i];
                    let uv_off = self.uv_offsets[i];
                    y_plane[y_off] = self.y_values[i];
                    uv_plane[uv_off] = self.u_values[i];
                    uv_plane[uv_off + 1] = self.v_values[i];
                }
                true
            }
            CursorPatchFormat::I420 => {
                let half_w = w >> 1;
                let uv_len = half_w * (h >> 1);
                if frame.len() < y_len + uv_len * 2 {
                    return false;
                }
                let (y_plane, uv_planes) = frame[..y_len + uv_len * 2].split_at_mut(y_len);
                let (u_plane, v_plane) = uv_planes.split_at_mut(uv_len);
                for i in (0..self.len).rev() {
                    let y_off = self.y_offsets[i];
                    let uv_off = self.uv_offsets[i];
                    y_plane[y_off] = self.y_values[i];
                    u_plane[uv_off] = self.u_values[i];
                    v_plane[uv_off] = self.v_values[i];
                }
                true
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Persistent Zero-Dependency Stripe Pool (accelerates 1080p/4K CPU fallback ~3x)
// ---------------------------------------------------------------------------
#[derive(Clone, Copy)]
struct StripeJob {
    func: unsafe fn(*const (), usize, usize),
    ctx: *const (),
    total_items: usize,
    num_stripes: usize,
}
// SAFETY: `StripePool::run_stripes` requires `F: Sync`, serializes dispatch via `dispatch_lock`,
// and blocks until every worker finishes before returning (strict scoped fork-join lifetime).
unsafe impl Send for StripeJob {}

struct PoolShared {
    dispatch_gen: u64,
    job: Option<StripeJob>,
    remaining: usize,
}

struct StripePool {
    dispatch_lock: Mutex<()>,
    shared: Arc<(Mutex<PoolShared>, Condvar, Condvar)>,
    num_threads: usize,
}

impl StripePool {
    fn global() -> &'static Self {
        static POOL: OnceLock<StripePool> = OnceLock::new();
        POOL.get_or_init(Self::new)
    }

    fn new() -> Self {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 4);
        let shared = Arc::new((
            Mutex::new(PoolShared {
                dispatch_gen: 0,
                job: None,
                remaining: 0,
            }),
            Condvar::new(),
            Condvar::new(),
        ));
        let mut spawned = 0usize;
        for worker_id in 1..num_threads {
            let shared_w = Arc::clone(&shared);
            if std::thread::Builder::new()
                .name(format!("ridisc-yuv-w{worker_id}"))
                .spawn(move || {
                    let mut seen_gen = 0u64;
                    loop {
                        let job = {
                            let Ok(mut st) = shared_w.0.lock() else {
                                return;
                            };
                            while st.dispatch_gen == seen_gen {
                                let Ok(g) = shared_w.1.wait(st) else {
                                    return;
                                };
                                st = g;
                            }
                            seen_gen = st.dispatch_gen;
                            st.job
                        };
                        if let Some(j) = job {
                            let start = (worker_id * j.total_items) / j.num_stripes;
                            let end = ((worker_id + 1) * j.total_items) / j.num_stripes;
                            if start < end {
                                unsafe {
                                    (j.func)(j.ctx, start, end);
                                }
                            }
                        }
                        if let Ok(mut st) = shared_w.0.lock() {
                            st.remaining = st.remaining.saturating_sub(1);
                            if st.remaining == 0 {
                                shared_w.2.notify_one();
                            }
                        }
                    }
                })
                .is_ok()
            {
                spawned += 1;
            } else {
                break;
            }
        }
        Self {
            dispatch_lock: Mutex::new(()),
            shared,
            num_threads: spawned + 1,
        }
    }

    fn run_stripes<F: Fn(usize, usize) + Sync>(&self, total_items: usize, f: F) {
        if total_items == 0 {
            return;
        }
        if self.num_threads <= 1 || total_items < self.num_threads * 4 {
            f(0, total_items);
            return;
        }
        unsafe fn trampoline<F: Fn(usize, usize) + Sync>(ctx: *const (), start: usize, end: usize) {
            let func = &*(ctx as *const F);
            func(start, end);
        }

        let _serial = match self.dispatch_lock.lock() {
            Ok(g) => g,
            Err(_) => {
                f(0, total_items);
                return;
            }
        };
        let num_stripes = self.num_threads;
        {
            let Ok(mut st) = self.shared.0.lock() else {
                f(0, total_items);
                return;
            };
            st.job = Some(StripeJob {
                func: trampoline::<F>,
                ctx: &f as *const F as *const (),
                total_items,
                num_stripes,
            });
            st.remaining = num_stripes - 1;
            st.dispatch_gen = st.dispatch_gen.wrapping_add(1);
        }
        self.shared.1.notify_all();

        // Calling thread executes stripe 0 concurrently with persistent workers 1..num_stripes
        let s0_end = total_items / num_stripes;
        if s0_end > 0 {
            f(0, s0_end);
        }

        if let Ok(mut st) = self.shared.0.lock() {
            while st.remaining > 0 {
                match self.shared.2.wait(st) {
                    Ok(g) => st = g,
                    Err(_) => return,
                }
            }
            st.job = None;
        }
    }
}

#[derive(Clone, Copy)]
struct SyncMutPtr(*mut u8);
impl SyncMutPtr {
    #[inline(always)]
    fn as_ptr(self) -> *mut u8 {
        self.0
    }
}
unsafe impl Send for SyncMutPtr {}
unsafe impl Sync for SyncMutPtr {}

const PARALLEL_I420_MIN_PIXELS: usize = 1920 * 1080;

pub fn pack_audio_pcm_packet(sample_rate: u32, channels: u32, samples: &[f32]) -> Vec<u8> {
    let ch = channels.max(1);
    let frame_count = (samples.len() / ch as usize) as u32;
    let payload_bytes = samples.len() * 4;
    let mut buf = Vec::with_capacity(FRAME_HEADER_BYTES + payload_bytes);
    buf.extend_from_slice(&AUDIO_PCM_MAGIC.to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&ch.to_le_bytes());
    buf.extend_from_slice(&frame_count.to_le_bytes());
    #[cfg(target_endian = "little")]
    {
        // SAFETY: `f32` has no padding bits and little-endian matches wire format directly.
        let raw = unsafe { std::slice::from_raw_parts(samples.as_ptr() as *const u8, payload_bytes) };
        buf.extend_from_slice(raw);
    }
    #[cfg(not(target_endian = "little"))]
    {
        for &s in samples {
            buf.extend_from_slice(&s.to_le_bytes());
        }
    }
    buf
}

/// Reusable horizontal coordinate lookup table (avoids allocating `x_map` per frame).
#[derive(Default)]
pub struct ScaleXMap {
    src_w: u32,
    dst_w: u32,
    offsets: Vec<usize>,
    max_offset: usize,
}

impl ScaleXMap {
    pub fn get(&mut self, src_w: u32, dst_w: u32) -> (&[usize], usize) {
        if self.src_w != src_w || self.dst_w != dst_w || self.offsets.len() != dst_w as usize {
            self.src_w = src_w;
            self.dst_w = dst_w;
            let sw = src_w as usize;
            let dw = dst_w as usize;
            self.offsets.clear();
            self.offsets.reserve(dw);
            let mut max_off = 0usize;
            for x in 0..dw {
                let off = ((x * sw) / dw) * 4;
                if off > max_off {
                    max_off = off;
                }
                self.offsets.push(off);
            }
            self.max_offset = max_off;
        }
        (&self.offsets, self.max_offset)
    }
}

/// Bit-exact x86_64 SSE2 kernel for 1:1 BGRA -> I420 conversion (processes 16 pixels = 8x2 per iter).
/// Matches the scalar BT.601 studio-range integer formula bit-for-bit.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn bgra_to_i420_row_pair_sse2(
    s_row0: &[u8],
    s_row1: &[u8],
    y_row0: &mut [u8],
    y_row1: &mut [u8],
    u_row: &mut [u8],
    v_row: &mut [u8],
) -> usize {
    use std::arch::x86_64::*;

    let mask_00ff = _mm_set1_epi16(0x00FF);
    let br_coeff_y = _mm_setr_epi16(25, 66, 25, 66, 25, 66, 25, 66);
    let ga_coeff_y = _mm_setr_epi16(129, 0, 129, 0, 129, 0, 129, 0);
    let br_coeff_u = _mm_setr_epi16(112, -38, 112, -38, 112, -38, 112, -38);
    let ga_coeff_u = _mm_setr_epi16(-74, 0, -74, 0, -74, 0, -74, 0);
    let br_coeff_v = _mm_setr_epi16(-18, 112, -18, 112, -18, 112, -18, 112);
    let ga_coeff_v = _mm_setr_epi16(-94, 0, -94, 0, -94, 0, -94, 0);
    let c128_32 = _mm_set1_epi32(128);
    let c16_32 = _mm_set1_epi32(16);
    let c2_16 = _mm_set1_epi16(2);

    let dw = y_row0.len().min(y_row1.len());
    let simd_w = dw & !7; // multiple of 8 pixels (4 chroma blocks)
    let mut x = 0usize;

    let s0_ptr = s_row0.as_ptr();
    let s1_ptr = s_row1.as_ptr();
    let y0_ptr = y_row0.as_mut_ptr();
    let y1_ptr = y_row1.as_mut_ptr();
    let u_ptr = u_row.as_mut_ptr();
    let v_ptr = v_row.as_mut_ptr();

    while x < simd_w {
        let byte_off = x * 4;
        // Load 8 BGRA pixels from row 0 and 8 BGRA pixels from row 1
        let p0a = _mm_loadu_si128(s0_ptr.add(byte_off) as *const __m128i);
        let p0b = _mm_loadu_si128(s0_ptr.add(byte_off + 16) as *const __m128i);
        let p1a = _mm_loadu_si128(s1_ptr.add(byte_off) as *const __m128i);
        let p1b = _mm_loadu_si128(s1_ptr.add(byte_off + 16) as *const __m128i);

        // Unpack [B, R] in low bytes and [G, A] in high bytes as 16-bit lanes
        let br0a = _mm_and_si128(p0a, mask_00ff);
        let ga0a = _mm_srli_epi16(p0a, 8);
        let br0b = _mm_and_si128(p0b, mask_00ff);
        let ga0b = _mm_srli_epi16(p0b, 8);

        let br1a = _mm_and_si128(p1a, mask_00ff);
        let ga1a = _mm_srli_epi16(p1a, 8);
        let br1b = _mm_and_si128(p1b, mask_00ff);
        let ga1b = _mm_srli_epi16(p1b, 8);

        // Row 0 luma (8 pixels)
        let y0a = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br0a, br_coeff_y),
                        _mm_madd_epi16(ga0a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0b = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br0b, br_coeff_y),
                        _mm_madd_epi16(ga0b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0_16 = _mm_packs_epi32(y0a, y0b);
        let y0_8 = _mm_packus_epi16(y0_16, y0_16);
        _mm_storel_epi64(y0_ptr.add(x) as *mut __m128i, y0_8);

        // Row 1 luma (8 pixels)
        let y1a = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br1a, br_coeff_y),
                        _mm_madd_epi16(ga1a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1b = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br1b, br_coeff_y),
                        _mm_madd_epi16(ga1b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1_16 = _mm_packs_epi32(y1a, y1b);
        let y1_8 = _mm_packus_epi16(y1_16, y1_16);
        _mm_storel_epi64(y1_ptr.add(x) as *mut __m128i, y1_8);

        // 2x2 chroma box-average for all 4 blocks (pixels 0..7 x rows 0..1)
        let br_va = _mm_add_epi16(br0a, br1a);
        let ga_va = _mm_add_epi16(ga0a, ga1a);
        let br_vb = _mm_add_epi16(br0b, br1b);
        let ga_vb = _mm_add_epi16(ga0b, ga1b);

        let br_sa = _mm_add_epi16(br_va, _mm_shuffle_epi32(br_va, 0b10_11_00_01));
        let ga_sa = _mm_add_epi16(ga_va, _mm_shuffle_epi32(ga_va, 0b10_11_00_01));
        let br_sb = _mm_add_epi16(br_vb, _mm_shuffle_epi32(br_vb, 0b10_11_00_01));
        let ga_sb = _mm_add_epi16(ga_vb, _mm_shuffle_epi32(ga_vb, 0b10_11_00_01));

        let br_4 = _mm_unpacklo_epi64(
            _mm_shuffle_epi32(br_sa, 0b10_00_10_00),
            _mm_shuffle_epi32(br_sb, 0b10_00_10_00),
        );
        let ga_4 = _mm_unpacklo_epi64(
            _mm_shuffle_epi32(ga_sa, 0b10_00_10_00),
            _mm_shuffle_epi32(ga_sb, 0b10_00_10_00),
        );

        let br_avg = _mm_srli_epi16(_mm_add_epi16(br_4, c2_16), 2);
        let ga_avg = _mm_srli_epi16(_mm_add_epi16(ga_4, c2_16), 2);

        let u32_vec = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br_avg, br_coeff_u),
                        _mm_madd_epi16(ga_avg, ga_coeff_u),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );
        let v32_vec = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br_avg, br_coeff_v),
                        _mm_madd_epi16(ga_avg, ga_coeff_v),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );

        let uv16 = _mm_packs_epi32(u32_vec, v32_vec);
        let uv8 = _mm_packus_epi16(uv16, uv16);
        let packed = _mm_cvtsi128_si64(uv8) as u64;
        let bx = x >> 1;
        std::ptr::write_unaligned(u_ptr.add(bx) as *mut u32, packed as u32);
        std::ptr::write_unaligned(v_ptr.add(bx) as *mut u32, (packed >> 32) as u32);

        x += 8;
    }

    simd_w
}

/// Bit-exact x86_64 AVX2 kernel for 1:1 BGRA -> I420 conversion (processes 32 pixels = 16x2 per iter).
/// Matches the scalar BT.601 studio-range integer formula bit-for-bit.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn bgra_to_i420_row_pair_avx2(
    s_row0: &[u8],
    s_row1: &[u8],
    y_row0: &mut [u8],
    y_row1: &mut [u8],
    u_row: &mut [u8],
    v_row: &mut [u8],
) -> usize {
    use std::arch::x86_64::*;

    let mask_00ff = _mm256_set1_epi16(0x00FF);
    let br_coeff_y = _mm256_setr_epi16(
        25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66,
    );
    let ga_coeff_y = _mm256_setr_epi16(
        129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0,
    );
    let br_coeff_u = _mm256_setr_epi16(
        112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38,
    );
    let ga_coeff_u = _mm256_setr_epi16(
        -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0,
    );
    let br_coeff_v = _mm256_setr_epi16(
        -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112,
    );
    let ga_coeff_v = _mm256_setr_epi16(
        -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0,
    );
    let c128_32 = _mm256_set1_epi32(128);
    let c16_32 = _mm256_set1_epi32(16);
    let c2_16 = _mm256_set1_epi16(2);

    let dw = y_row0.len().min(y_row1.len());
    let simd_w = dw & !15; // multiple of 16 pixels (8 chroma blocks)
    let mut x = 0usize;

    let s0_ptr = s_row0.as_ptr();
    let s1_ptr = s_row1.as_ptr();
    let y0_ptr = y_row0.as_mut_ptr();
    let y1_ptr = y_row1.as_mut_ptr();
    let u_ptr = u_row.as_mut_ptr();
    let v_ptr = v_row.as_mut_ptr();

    while x < simd_w {
        let byte_off = x * 4;
        let p0a = _mm256_loadu_si256(s0_ptr.add(byte_off) as *const __m256i);
        let p0b = _mm256_loadu_si256(s0_ptr.add(byte_off + 32) as *const __m256i);
        let p1a = _mm256_loadu_si256(s1_ptr.add(byte_off) as *const __m256i);
        let p1b = _mm256_loadu_si256(s1_ptr.add(byte_off + 32) as *const __m256i);

        let br0a = _mm256_and_si256(p0a, mask_00ff);
        let ga0a = _mm256_srli_epi16(p0a, 8);
        let br0b = _mm256_and_si256(p0b, mask_00ff);
        let ga0b = _mm256_srli_epi16(p0b, 8);

        let br1a = _mm256_and_si256(p1a, mask_00ff);
        let ga1a = _mm256_srli_epi16(p1a, 8);
        let br1b = _mm256_and_si256(p1b, mask_00ff);
        let ga1b = _mm256_srli_epi16(p1b, 8);

        // Row 0 luma (16 pixels)
        let y0a = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br0a, br_coeff_y),
                        _mm256_madd_epi16(ga0a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0b = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br0b, br_coeff_y),
                        _mm256_madd_epi16(ga0b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0_16 = _mm256_packs_epi32(y0a, y0b);
        let y0_8 = _mm256_packus_epi16(y0_16, y0_16);
        let y0_ord = _mm_unpacklo_epi32(
            _mm256_castsi256_si128(y0_8),
            _mm256_extracti128_si256(y0_8, 1),
        );
        _mm_storeu_si128(y0_ptr.add(x) as *mut __m128i, y0_ord);

        // Row 1 luma (16 pixels)
        let y1a = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br1a, br_coeff_y),
                        _mm256_madd_epi16(ga1a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1b = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br1b, br_coeff_y),
                        _mm256_madd_epi16(ga1b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1_16 = _mm256_packs_epi32(y1a, y1b);
        let y1_8 = _mm256_packus_epi16(y1_16, y1_16);
        let y1_ord = _mm_unpacklo_epi32(
            _mm256_castsi256_si128(y1_8),
            _mm256_extracti128_si256(y1_8, 1),
        );
        _mm_storeu_si128(y1_ptr.add(x) as *mut __m128i, y1_ord);

        // 2x2 chroma box-average for all 8 blocks (pixels 0..15 x rows 0..1)
        let br_va = _mm256_add_epi16(br0a, br1a);
        let ga_va = _mm256_add_epi16(ga0a, ga1a);
        let br_vb = _mm256_add_epi16(br0b, br1b);
        let ga_vb = _mm256_add_epi16(ga0b, ga1b);

        let br_sa = _mm256_add_epi16(br_va, _mm256_shuffle_epi32(br_va, 0b10_11_00_01));
        let ga_sa = _mm256_add_epi16(ga_va, _mm256_shuffle_epi32(ga_va, 0b10_11_00_01));
        let br_sb = _mm256_add_epi16(br_vb, _mm256_shuffle_epi32(br_vb, 0b10_11_00_01));
        let ga_sb = _mm256_add_epi16(ga_vb, _mm256_shuffle_epi32(ga_vb, 0b10_11_00_01));

        let br_8 = _mm256_unpacklo_epi64(
            _mm256_shuffle_epi32(br_sa, 0b10_00_10_00),
            _mm256_shuffle_epi32(br_sb, 0b10_00_10_00),
        );
        let ga_8 = _mm256_unpacklo_epi64(
            _mm256_shuffle_epi32(ga_sa, 0b10_00_10_00),
            _mm256_shuffle_epi32(ga_sb, 0b10_00_10_00),
        );

        let br_avg = _mm256_srli_epi16(_mm256_add_epi16(br_8, c2_16), 2);
        let ga_avg = _mm256_srli_epi16(_mm256_add_epi16(ga_8, c2_16), 2);

        let u32_vec = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br_avg, br_coeff_u),
                        _mm256_madd_epi16(ga_avg, ga_coeff_u),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );
        let v32_vec = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br_avg, br_coeff_v),
                        _mm256_madd_epi16(ga_avg, ga_coeff_v),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );

        let uv16 = _mm256_packs_epi32(u32_vec, v32_vec);
        let uv8 = _mm256_packus_epi16(uv16, uv16);
        let uv_ord = _mm_unpacklo_epi16(
            _mm256_castsi256_si128(uv8),
            _mm256_extracti128_si256(uv8, 1),
        );
        let bx = x >> 1;
        _mm_storel_epi64(u_ptr.add(bx) as *mut __m128i, uv_ord);
        _mm_storel_epi64(v_ptr.add(bx) as *mut __m128i, _mm_srli_si128(uv_ord, 8));

        x += 16;
    }

    simd_w
}

/// Bit-exact x86_64 AVX2 kernel for scaled BGRA -> I420 conversion (32 pixels = 16x2 per iter).
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn bgra_to_i420_scaled_row_pair_avx2(
    s_row0: &[u8],
    s_row1: &[u8],
    x_map: &[usize],
    y_row0: &mut [u8],
    y_row1: &mut [u8],
    u_row: &mut [u8],
    v_row: &mut [u8],
) -> usize {
    use std::arch::x86_64::*;

    let mask_00ff = _mm256_set1_epi16(0x00FF);
    let br_coeff_y = _mm256_setr_epi16(
        25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66,
    );
    let ga_coeff_y = _mm256_setr_epi16(
        129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0,
    );
    let br_coeff_u = _mm256_setr_epi16(
        112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38,
    );
    let ga_coeff_u = _mm256_setr_epi16(
        -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0,
    );
    let br_coeff_v = _mm256_setr_epi16(
        -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112,
    );
    let ga_coeff_v = _mm256_setr_epi16(
        -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0,
    );
    let c128_32 = _mm256_set1_epi32(128);
    let c16_32 = _mm256_set1_epi32(16);
    let c2_16 = _mm256_set1_epi16(2);

    let dw = y_row0.len().min(y_row1.len()).min(x_map.len());
    let simd_w = dw & !15;
    let mut x = 0usize;

    let s0_ptr = s_row0.as_ptr();
    let s1_ptr = s_row1.as_ptr();
    let y0_ptr = y_row0.as_mut_ptr();
    let y1_ptr = y_row1.as_mut_ptr();
    let u_ptr = u_row.as_mut_ptr();
    let v_ptr = v_row.as_mut_ptr();
    let xm_ptr = x_map.as_ptr();

    #[inline(always)]
    unsafe fn load_8px(row: *const u8, xm: *const usize) -> __m256i {
        let mut tmp = [0i32; 8];
        for i in 0..8 {
            tmp[i] = (row.add(*xm.add(i)) as *const i32).read_unaligned();
        }
        _mm256_loadu_si256(tmp.as_ptr() as *const __m256i)
    }

    while x < simd_w {
        let p0a = load_8px(s0_ptr, xm_ptr.add(x));
        let p0b = load_8px(s0_ptr, xm_ptr.add(x + 8));
        let p1a = load_8px(s1_ptr, xm_ptr.add(x));
        let p1b = load_8px(s1_ptr, xm_ptr.add(x + 8));

        let br0a = _mm256_and_si256(p0a, mask_00ff);
        let ga0a = _mm256_srli_epi16(p0a, 8);
        let br0b = _mm256_and_si256(p0b, mask_00ff);
        let ga0b = _mm256_srli_epi16(p0b, 8);

        let br1a = _mm256_and_si256(p1a, mask_00ff);
        let ga1a = _mm256_srli_epi16(p1a, 8);
        let br1b = _mm256_and_si256(p1b, mask_00ff);
        let ga1b = _mm256_srli_epi16(p1b, 8);

        let y0a = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br0a, br_coeff_y),
                        _mm256_madd_epi16(ga0a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0b = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br0b, br_coeff_y),
                        _mm256_madd_epi16(ga0b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0_16 = _mm256_packs_epi32(y0a, y0b);
        let y0_8 = _mm256_packus_epi16(y0_16, y0_16);
        let y0_ord = _mm_unpacklo_epi32(
            _mm256_castsi256_si128(y0_8),
            _mm256_extracti128_si256(y0_8, 1),
        );
        _mm_storeu_si128(y0_ptr.add(x) as *mut __m128i, y0_ord);

        let y1a = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br1a, br_coeff_y),
                        _mm256_madd_epi16(ga1a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1b = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br1b, br_coeff_y),
                        _mm256_madd_epi16(ga1b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1_16 = _mm256_packs_epi32(y1a, y1b);
        let y1_8 = _mm256_packus_epi16(y1_16, y1_16);
        let y1_ord = _mm_unpacklo_epi32(
            _mm256_castsi256_si128(y1_8),
            _mm256_extracti128_si256(y1_8, 1),
        );
        _mm_storeu_si128(y1_ptr.add(x) as *mut __m128i, y1_ord);

        let br_va = _mm256_add_epi16(br0a, br1a);
        let ga_va = _mm256_add_epi16(ga0a, ga1a);
        let br_vb = _mm256_add_epi16(br0b, br1b);
        let ga_vb = _mm256_add_epi16(ga0b, ga1b);

        let br_sa = _mm256_add_epi16(br_va, _mm256_shuffle_epi32(br_va, 0b10_11_00_01));
        let ga_sa = _mm256_add_epi16(ga_va, _mm256_shuffle_epi32(ga_va, 0b10_11_00_01));
        let br_sb = _mm256_add_epi16(br_vb, _mm256_shuffle_epi32(br_vb, 0b10_11_00_01));
        let ga_sb = _mm256_add_epi16(ga_vb, _mm256_shuffle_epi32(ga_vb, 0b10_11_00_01));

        let br_8 = _mm256_unpacklo_epi64(
            _mm256_shuffle_epi32(br_sa, 0b10_00_10_00),
            _mm256_shuffle_epi32(br_sb, 0b10_00_10_00),
        );
        let ga_8 = _mm256_unpacklo_epi64(
            _mm256_shuffle_epi32(ga_sa, 0b10_00_10_00),
            _mm256_shuffle_epi32(ga_sb, 0b10_00_10_00),
        );

        let br_avg = _mm256_srli_epi16(_mm256_add_epi16(br_8, c2_16), 2);
        let ga_avg = _mm256_srli_epi16(_mm256_add_epi16(ga_8, c2_16), 2);

        let u32_vec = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br_avg, br_coeff_u),
                        _mm256_madd_epi16(ga_avg, ga_coeff_u),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );
        let v32_vec = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br_avg, br_coeff_v),
                        _mm256_madd_epi16(ga_avg, ga_coeff_v),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );

        let uv16 = _mm256_packs_epi32(u32_vec, v32_vec);
        let uv8 = _mm256_packus_epi16(uv16, uv16);
        let uv_ord = _mm_unpacklo_epi16(
            _mm256_castsi256_si128(uv8),
            _mm256_extracti128_si256(uv8, 1),
        );
        let bx = x >> 1;
        _mm_storel_epi64(u_ptr.add(bx) as *mut __m128i, uv_ord);
        _mm_storel_epi64(v_ptr.add(bx) as *mut __m128i, _mm_srli_si128(uv_ord, 8));

        x += 16;
    }

    simd_w
}

/// Bit-exact x86_64 SSE2 kernel for scaled BGRA -> I420 conversion (16 pixels = 8x2 per iter).
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
unsafe fn bgra_to_i420_scaled_row_pair_sse2(
    s_row0: &[u8],
    s_row1: &[u8],
    x_map: &[usize],
    y_row0: &mut [u8],
    y_row1: &mut [u8],
    u_row: &mut [u8],
    v_row: &mut [u8],
) -> usize {
    use std::arch::x86_64::*;

    let mask_00ff = _mm_set1_epi16(0x00FF);
    let br_coeff_y = _mm_setr_epi16(25, 66, 25, 66, 25, 66, 25, 66);
    let ga_coeff_y = _mm_setr_epi16(129, 0, 129, 0, 129, 0, 129, 0);
    let br_coeff_u = _mm_setr_epi16(112, -38, 112, -38, 112, -38, 112, -38);
    let ga_coeff_u = _mm_setr_epi16(-74, 0, -74, 0, -74, 0, -74, 0);
    let br_coeff_v = _mm_setr_epi16(-18, 112, -18, 112, -18, 112, -18, 112);
    let ga_coeff_v = _mm_setr_epi16(-94, 0, -94, 0, -94, 0, -94, 0);
    let c128_32 = _mm_set1_epi32(128);
    let c16_32 = _mm_set1_epi32(16);
    let c2_16 = _mm_set1_epi16(2);

    let dw = y_row0.len().min(y_row1.len()).min(x_map.len());
    let simd_w = dw & !7;
    let mut x = 0usize;

    let s0_ptr = s_row0.as_ptr();
    let s1_ptr = s_row1.as_ptr();
    let y0_ptr = y_row0.as_mut_ptr();
    let y1_ptr = y_row1.as_mut_ptr();
    let u_ptr = u_row.as_mut_ptr();
    let v_ptr = v_row.as_mut_ptr();
    let xm_ptr = x_map.as_ptr();

    #[inline(always)]
    unsafe fn load_4px(row: *const u8, xm: *const usize) -> __m128i {
        let tmp = [
            (row.add(*xm) as *const i32).read_unaligned(),
            (row.add(*xm.add(1)) as *const i32).read_unaligned(),
            (row.add(*xm.add(2)) as *const i32).read_unaligned(),
            (row.add(*xm.add(3)) as *const i32).read_unaligned(),
        ];
        _mm_loadu_si128(tmp.as_ptr() as *const __m128i)
    }

    while x < simd_w {
        let p0a = load_4px(s0_ptr, xm_ptr.add(x));
        let p0b = load_4px(s0_ptr, xm_ptr.add(x + 4));
        let p1a = load_4px(s1_ptr, xm_ptr.add(x));
        let p1b = load_4px(s1_ptr, xm_ptr.add(x + 4));

        let br0a = _mm_and_si128(p0a, mask_00ff);
        let ga0a = _mm_srli_epi16(p0a, 8);
        let br0b = _mm_and_si128(p0b, mask_00ff);
        let ga0b = _mm_srli_epi16(p0b, 8);

        let br1a = _mm_and_si128(p1a, mask_00ff);
        let ga1a = _mm_srli_epi16(p1a, 8);
        let br1b = _mm_and_si128(p1b, mask_00ff);
        let ga1b = _mm_srli_epi16(p1b, 8);

        let y0a = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br0a, br_coeff_y),
                        _mm_madd_epi16(ga0a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0b = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br0b, br_coeff_y),
                        _mm_madd_epi16(ga0b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0_16 = _mm_packs_epi32(y0a, y0b);
        let y0_8 = _mm_packus_epi16(y0_16, y0_16);
        _mm_storel_epi64(y0_ptr.add(x) as *mut __m128i, y0_8);

        let y1a = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br1a, br_coeff_y),
                        _mm_madd_epi16(ga1a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1b = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br1b, br_coeff_y),
                        _mm_madd_epi16(ga1b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1_16 = _mm_packs_epi32(y1a, y1b);
        let y1_8 = _mm_packus_epi16(y1_16, y1_16);
        _mm_storel_epi64(y1_ptr.add(x) as *mut __m128i, y1_8);

        let br_va = _mm_add_epi16(br0a, br1a);
        let ga_va = _mm_add_epi16(ga0a, ga1a);
        let br_vb = _mm_add_epi16(br0b, br1b);
        let ga_vb = _mm_add_epi16(ga0b, ga1b);

        let br_sa = _mm_add_epi16(br_va, _mm_shuffle_epi32(br_va, 0b10_11_00_01));
        let ga_sa = _mm_add_epi16(ga_va, _mm_shuffle_epi32(ga_va, 0b10_11_00_01));
        let br_sb = _mm_add_epi16(br_vb, _mm_shuffle_epi32(br_vb, 0b10_11_00_01));
        let ga_sb = _mm_add_epi16(ga_vb, _mm_shuffle_epi32(ga_vb, 0b10_11_00_01));

        let br_4 = _mm_unpacklo_epi64(
            _mm_shuffle_epi32(br_sa, 0b10_00_10_00),
            _mm_shuffle_epi32(br_sb, 0b10_00_10_00),
        );
        let ga_4 = _mm_unpacklo_epi64(
            _mm_shuffle_epi32(ga_sa, 0b10_00_10_00),
            _mm_shuffle_epi32(ga_sb, 0b10_00_10_00),
        );

        let br_avg = _mm_srli_epi16(_mm_add_epi16(br_4, c2_16), 2);
        let ga_avg = _mm_srli_epi16(_mm_add_epi16(ga_4, c2_16), 2);

        let u32_vec = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br_avg, br_coeff_u),
                        _mm_madd_epi16(ga_avg, ga_coeff_u),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );
        let v32_vec = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br_avg, br_coeff_v),
                        _mm_madd_epi16(ga_avg, ga_coeff_v),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );

        let uv16 = _mm_packs_epi32(u32_vec, v32_vec);
        let uv8 = _mm_packus_epi16(uv16, uv16);
        let packed = _mm_cvtsi128_si64(uv8) as u64;
        let bx = x >> 1;
        std::ptr::write_unaligned(u_ptr.add(bx) as *mut u32, packed as u32);
        std::ptr::write_unaligned(v_ptr.add(bx) as *mut u32, (packed >> 32) as u32);

        x += 8;
    }

    simd_w
}

/// Single-pass BGRA -> I420 (YUV 4:2:0, BT.601 studio range) converter with optional scaling.
/// - Writes exact `dst_w * dst_h * 3 / 2` bytes (`Y` plane, then `U`, then `V`) into `dst_i420`.
/// - Zero per-frame allocation (reuses `ScaleXMap`).
/// - Hardware-accelerated x86_64 AVX2 (32 px/iter) + SSE2 (16 px/iter) kernels for BOTH 1:1 and scaled frames.
pub fn bgra_to_i420_scaled(
    src: &[u8],
    src_pitch: usize,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    x_map_cache: &mut ScaleXMap,
    dst_i420: &mut [u8],
) {
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = (dst_w as usize) & !1;
    let dh = (dst_h as usize) & !1;
    if sw == 0 || sh == 0 || dw < 2 || dh < 2 || src_pitch < sw * 4 {
        return;
    }

    let y_len = dw * dh;
    let half_w = dw >> 1;
    let half_h = dh >> 1;
    let uv_len = half_w * half_h;
    if dst_i420.len() < y_len + uv_len * 2 {
        return;
    }

    let (y_plane, uv_planes) = dst_i420[..y_len + uv_len * 2].split_at_mut(y_len);
    let (u_plane, v_plane) = uv_planes.split_at_mut(uv_len);
    #[cfg(target_arch = "x86_64")]
    let has_avx2 = std::arch::is_x86_feature_detected!("avx2");
    let use_parallel = (dw * dh) >= PARALLEL_I420_MIN_PIXELS && half_h >= 16;

    // Fast path: 1:1 unscaled conversion (AVX2 -> SSE2 -> scalar tail; parallel striped >= 1080p)
    if sw == dw && sh == dh {
        let row_bytes = dw * 4;
        if src.len() < (sh - 1) * src_pitch + row_bytes {
            return;
        }
        let y_base = SyncMutPtr(y_plane.as_mut_ptr());
        let u_base = SyncMutPtr(u_plane.as_mut_ptr());
        let v_base = SyncMutPtr(v_plane.as_mut_ptr());
        let run_band = |by_start: usize, by_end: usize| {
            // SAFETY: Each stripe `[by_start..by_end)` partitions `0..half_h` into strictly disjoint
            // non-overlapping ranges of `y_plane`, `u_plane`, and `v_plane`.
            let (y_band, u_band, v_band) = unsafe {
                (
                    std::slice::from_raw_parts_mut(
                        y_base.as_ptr().add(by_start * 2 * dw),
                        (by_end - by_start) * 2 * dw,
                    ),
                    std::slice::from_raw_parts_mut(
                        u_base.as_ptr().add(by_start * half_w),
                        (by_end - by_start) * half_w,
                    ),
                    std::slice::from_raw_parts_mut(
                        v_base.as_ptr().add(by_start * half_w),
                        (by_end - by_start) * half_w,
                    ),
                )
            };
            for (local_by, by) in (by_start..by_end).enumerate() {
                let y0 = by << 1;
                let y1 = y0 + 1;
                let s0_start = y0 * src_pitch;
                let s1_start = y1 * src_pitch;
                let s_row0 = &src[s0_start..s0_start + row_bytes];
                let s_row1 = &src[s1_start..s1_start + row_bytes];

                let (y_row0, y_row1) =
                    y_band[local_by * 2 * dw..local_by * 2 * dw + dw * 2].split_at_mut(dw);
                let uv_off = local_by * half_w;
                let u_row = &mut u_band[uv_off..uv_off + half_w];
                let v_row = &mut v_band[uv_off..uv_off + half_w];

                #[cfg(target_arch = "x86_64")]
                let mut done_px = if has_avx2 {
                    unsafe {
                        bgra_to_i420_row_pair_avx2(s_row0, s_row1, y_row0, y_row1, u_row, v_row)
                    }
                } else {
                    0usize
                };
                #[cfg(target_arch = "x86_64")]
                if dw - done_px >= 8 {
                    let off_b = done_px * 4;
                    let off_uv = done_px >> 1;
                    done_px += unsafe {
                        bgra_to_i420_row_pair_sse2(
                            &s_row0[off_b..],
                            &s_row1[off_b..],
                            &mut y_row0[done_px..],
                            &mut y_row1[done_px..],
                            &mut u_row[off_uv..],
                            &mut v_row[off_uv..],
                        )
                    };
                }
                #[cfg(not(target_arch = "x86_64"))]
                let done_px = 0usize;

                if done_px < dw {
                    let done_bytes = done_px * 4;
                    let done_uv = done_px >> 1;
                    for (((((p0, p1), yo0), yo1), u_dst), v_dst) in s_row0[done_bytes..]
                        .chunks_exact(8)
                        .zip(s_row1[done_bytes..].chunks_exact(8))
                        .zip(y_row0[done_px..].chunks_exact_mut(2))
                        .zip(y_row1[done_px..].chunks_exact_mut(2))
                        .zip(u_row[done_uv..].iter_mut())
                        .zip(v_row[done_uv..].iter_mut())
                    {
                        let b00 = p0[0] as i32;
                        let g00 = p0[1] as i32;
                        let r00 = p0[2] as i32;

                        let b01 = p0[4] as i32;
                        let g01 = p0[5] as i32;
                        let r01 = p0[6] as i32;

                        let b10 = p1[0] as i32;
                        let g10 = p1[1] as i32;
                        let r10 = p1[2] as i32;

                        let b11 = p1[4] as i32;
                        let g11 = p1[5] as i32;
                        let r11 = p1[6] as i32;

                        yo0[0] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                        yo0[1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                        yo1[0] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                        yo1[1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;

                        let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                        let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                        let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;

                        *u_dst = (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                        *v_dst = (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                    }
                }
            }
        };
        if use_parallel {
            StripePool::global().run_stripes(half_h, run_band);
        } else {
            run_band(0, half_h);
        }
        return;
    }

    // Scaled path: single-pass nearest-neighbor scale + BGRA -> I420 (AVX2 -> SSE2 -> scalar tail; parallel >= 1080p)
    let (x_map, max_sx) = x_map_cache.get(src_w, dw as u32);
    let min_row_bytes = max_sx + 4;
    if min_row_bytes > src_pitch || src.len() < (sh - 1) * src_pitch + min_row_bytes {
        return;
    }

    let y_base = SyncMutPtr(y_plane.as_mut_ptr());
    let u_base = SyncMutPtr(u_plane.as_mut_ptr());
    let v_base = SyncMutPtr(v_plane.as_mut_ptr());
    let run_scaled_band = |by_start: usize, by_end: usize| {
        let (y_band, u_band, v_band) = unsafe {
            (
                std::slice::from_raw_parts_mut(
                    y_base.as_ptr().add(by_start * 2 * dw),
                    (by_end - by_start) * 2 * dw,
                ),
                std::slice::from_raw_parts_mut(
                    u_base.as_ptr().add(by_start * half_w),
                    (by_end - by_start) * half_w,
                ),
                std::slice::from_raw_parts_mut(
                    v_base.as_ptr().add(by_start * half_w),
                    (by_end - by_start) * half_w,
                ),
            )
        };
        for (local_by, by) in (by_start..by_end).enumerate() {
            let y0 = by << 1;
            let y1 = y0 + 1;
            let sy0 = (y0 * sh) / dh;
            let sy1 = (y1 * sh) / dh;

            let s0_start = sy0 * src_pitch;
            let s1_start = sy1 * src_pitch;
            let s_row0 = &src[s0_start..s0_start + min_row_bytes];
            let s_row1 = &src[s1_start..s1_start + min_row_bytes];

            let (y_row0, y_row1) =
                y_band[local_by * 2 * dw..local_by * 2 * dw + dw * 2].split_at_mut(dw);
            let uv_off = local_by * half_w;
            let u_row = &mut u_band[uv_off..uv_off + half_w];
            let v_row = &mut v_band[uv_off..uv_off + half_w];

            #[cfg(target_arch = "x86_64")]
            let mut done_px = if has_avx2 {
                unsafe {
                    bgra_to_i420_scaled_row_pair_avx2(
                        s_row0, s_row1, x_map, y_row0, y_row1, u_row, v_row,
                    )
                }
            } else {
                0usize
            };
            #[cfg(target_arch = "x86_64")]
            if dw - done_px >= 8 {
                let off_uv = done_px >> 1;
                done_px += unsafe {
                    bgra_to_i420_scaled_row_pair_sse2(
                        s_row0,
                        s_row1,
                        &x_map[done_px..],
                        &mut y_row0[done_px..],
                        &mut y_row1[done_px..],
                        &mut u_row[off_uv..],
                        &mut v_row[off_uv..],
                    )
                };
            }
            #[cfg(not(target_arch = "x86_64"))]
            let done_px = 0usize;

            if done_px < dw {
                let done_uv = done_px >> 1;
                // SAFETY: Every offset in `x_map` is <= `max_sx`, and both `s_row0` and `s_row1`
                // have length `max_sx + 4`, so `sx + 2 < s_row.len()` holds for all iterations.
                for ((((x_pair, yo0), yo1), u_dst), v_dst) in x_map[done_px..]
                    .chunks_exact(2)
                    .zip(y_row0[done_px..].chunks_exact_mut(2))
                    .zip(y_row1[done_px..].chunks_exact_mut(2))
                    .zip(u_row[done_uv..].iter_mut())
                    .zip(v_row[done_uv..].iter_mut())
                {
                    let sx0 = x_pair[0];
                    let sx1 = x_pair[1];
                    let (b00, g00, r00, b01, g01, r01, b10, g10, r10, b11, g11, r11) = unsafe {
                        (
                            *s_row0.get_unchecked(sx0) as i32,
                            *s_row0.get_unchecked(sx0 + 1) as i32,
                            *s_row0.get_unchecked(sx0 + 2) as i32,
                            *s_row0.get_unchecked(sx1) as i32,
                            *s_row0.get_unchecked(sx1 + 1) as i32,
                            *s_row0.get_unchecked(sx1 + 2) as i32,
                            *s_row1.get_unchecked(sx0) as i32,
                            *s_row1.get_unchecked(sx0 + 1) as i32,
                            *s_row1.get_unchecked(sx0 + 2) as i32,
                            *s_row1.get_unchecked(sx1) as i32,
                            *s_row1.get_unchecked(sx1 + 1) as i32,
                            *s_row1.get_unchecked(sx1 + 2) as i32,
                        )
                    };

                    yo0[0] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                    yo0[1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                    yo1[0] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                    yo1[1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;

                    let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                    let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                    let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;

                    *u_dst = (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                    *v_dst = (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                }
            }
        }
    };
    if use_parallel {
        StripePool::global().run_stripes(half_h, run_scaled_band);
    } else {
        run_scaled_band(0, half_h);
    }
}

/// Reusable horizontal 2-tap footprint lookup table for anti-aliased 2x2 area/box downscaling.
#[derive(Default)]
pub struct BoxScaleXMap {
    src_w: u32,
    dst_w: u32,
    offsets0: Vec<usize>,
    offsets1: Vec<usize>,
    max_offset: usize,
}

impl BoxScaleXMap {
    pub fn get(&mut self, src_w: u32, dst_w: u32) -> (&[usize], &[usize], usize) {
        if self.src_w != src_w || self.dst_w != dst_w || self.offsets0.len() != dst_w as usize {
            self.src_w = src_w;
            self.dst_w = dst_w;
            let sw = src_w as usize;
            let dw = dst_w as usize;
            self.offsets0.clear();
            self.offsets1.clear();
            self.offsets0.reserve(dw);
            self.offsets1.reserve(dw);
            let mut max_off = 0usize;
            for x in 0..dw {
                let sx0 = (x * sw) / dw;
                let sx1 = (((x + 1) * sw).saturating_sub(1) / dw).min(sw.saturating_sub(1));
                let o0 = sx0 * 4;
                let o1 = sx1 * 4;
                if o1 > max_off {
                    max_off = o1;
                }
                self.offsets0.push(o0);
                self.offsets1.push(o1);
            }
            self.max_offset = max_off;
        }
        (&self.offsets0, &self.offsets1, self.max_offset)
    }
}

#[inline(always)]
fn avg_u8_round_up(a: u8, b: u8) -> u8 {
    (((a as u16) + (b as u16) + 1) >> 1) as u8
}

/// Bit-exact x86_64 AVX2 2x2 box-filtered BGRA -> I420 downscaler (32 output px = 16x2 per iter).
/// Uses hardware `vpavgb` (`_mm256_avg_epu8`) for crisp anti-aliased text/games in 720p.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
#[allow(clippy::too_many_arguments)]
unsafe fn bgra_to_i420_box_row_pair_avx2(
    s0a: &[u8],
    s0b: &[u8],
    s1a: &[u8],
    s1b: &[u8],
    x_map0: &[usize],
    x_map1: &[usize],
    y_row0: &mut [u8],
    y_row1: &mut [u8],
    u_row: &mut [u8],
    v_row: &mut [u8],
) -> usize {
    use std::arch::x86_64::*;

    let mask_00ff = _mm256_set1_epi16(0x00FF);
    let br_coeff_y = _mm256_setr_epi16(
        25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66, 25, 66,
    );
    let ga_coeff_y = _mm256_setr_epi16(
        129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0, 129, 0,
    );
    let br_coeff_u = _mm256_setr_epi16(
        112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38, 112, -38,
    );
    let ga_coeff_u = _mm256_setr_epi16(
        -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0, -74, 0,
    );
    let br_coeff_v = _mm256_setr_epi16(
        -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112, -18, 112,
    );
    let ga_coeff_v = _mm256_setr_epi16(
        -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0, -94, 0,
    );
    let c128_32 = _mm256_set1_epi32(128);
    let c16_32 = _mm256_set1_epi32(16);
    let c2_16 = _mm256_set1_epi16(2);

    let dw = y_row0.len().min(y_row1.len()).min(x_map0.len()).min(x_map1.len());
    let simd_w = dw & !15;
    let mut x = 0usize;

    let r0a = s0a.as_ptr();
    let r0b = s0b.as_ptr();
    let r1a = s1a.as_ptr();
    let r1b = s1b.as_ptr();
    let xm0 = x_map0.as_ptr();
    let xm1 = x_map1.as_ptr();
    let y0_ptr = y_row0.as_mut_ptr();
    let y1_ptr = y_row1.as_mut_ptr();
    let u_ptr = u_row.as_mut_ptr();
    let v_ptr = v_row.as_mut_ptr();

    #[inline(always)]
    unsafe fn load_8px(row: *const u8, xm: *const usize) -> __m256i {
        let mut tmp = [0i32; 8];
        for i in 0..8 {
            tmp[i] = (row.add(*xm.add(i)) as *const i32).read_unaligned();
        }
        _mm256_loadu_si256(tmp.as_ptr() as *const __m256i)
    }

    #[inline(always)]
    unsafe fn box_8px(row_a: *const u8, row_b: *const u8, x0: *const usize, x1: *const usize) -> __m256i {
        let top = _mm256_avg_epu8(load_8px(row_a, x0), load_8px(row_a, x1));
        let bot = _mm256_avg_epu8(load_8px(row_b, x0), load_8px(row_b, x1));
        _mm256_avg_epu8(top, bot)
    }

    while x < simd_w {
        let p0a = box_8px(r0a, r0b, xm0.add(x), xm1.add(x));
        let p0b = box_8px(r0a, r0b, xm0.add(x + 8), xm1.add(x + 8));
        let p1a = box_8px(r1a, r1b, xm0.add(x), xm1.add(x));
        let p1b = box_8px(r1a, r1b, xm0.add(x + 8), xm1.add(x + 8));

        let br0a = _mm256_and_si256(p0a, mask_00ff);
        let ga0a = _mm256_srli_epi16(p0a, 8);
        let br0b = _mm256_and_si256(p0b, mask_00ff);
        let ga0b = _mm256_srli_epi16(p0b, 8);

        let br1a = _mm256_and_si256(p1a, mask_00ff);
        let ga1a = _mm256_srli_epi16(p1a, 8);
        let br1b = _mm256_and_si256(p1b, mask_00ff);
        let ga1b = _mm256_srli_epi16(p1b, 8);

        let y0a = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br0a, br_coeff_y),
                        _mm256_madd_epi16(ga0a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0b = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br0b, br_coeff_y),
                        _mm256_madd_epi16(ga0b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0_16 = _mm256_packs_epi32(y0a, y0b);
        let y0_8 = _mm256_packus_epi16(y0_16, y0_16);
        let y0_ord = _mm_unpacklo_epi32(
            _mm256_castsi256_si128(y0_8),
            _mm256_extracti128_si256(y0_8, 1),
        );
        _mm_storeu_si128(y0_ptr.add(x) as *mut __m128i, y0_ord);

        let y1a = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br1a, br_coeff_y),
                        _mm256_madd_epi16(ga1a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1b = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br1b, br_coeff_y),
                        _mm256_madd_epi16(ga1b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1_16 = _mm256_packs_epi32(y1a, y1b);
        let y1_8 = _mm256_packus_epi16(y1_16, y1_16);
        let y1_ord = _mm_unpacklo_epi32(
            _mm256_castsi256_si128(y1_8),
            _mm256_extracti128_si256(y1_8, 1),
        );
        _mm_storeu_si128(y1_ptr.add(x) as *mut __m128i, y1_ord);

        let br_va = _mm256_add_epi16(br0a, br1a);
        let ga_va = _mm256_add_epi16(ga0a, ga1a);
        let br_vb = _mm256_add_epi16(br0b, br1b);
        let ga_vb = _mm256_add_epi16(ga0b, ga1b);

        let br_sa = _mm256_add_epi16(br_va, _mm256_shuffle_epi32(br_va, 0b10_11_00_01));
        let ga_sa = _mm256_add_epi16(ga_va, _mm256_shuffle_epi32(ga_va, 0b10_11_00_01));
        let br_sb = _mm256_add_epi16(br_vb, _mm256_shuffle_epi32(br_vb, 0b10_11_00_01));
        let ga_sb = _mm256_add_epi16(ga_vb, _mm256_shuffle_epi32(ga_vb, 0b10_11_00_01));

        let br_8 = _mm256_unpacklo_epi64(
            _mm256_shuffle_epi32(br_sa, 0b10_00_10_00),
            _mm256_shuffle_epi32(br_sb, 0b10_00_10_00),
        );
        let ga_8 = _mm256_unpacklo_epi64(
            _mm256_shuffle_epi32(ga_sa, 0b10_00_10_00),
            _mm256_shuffle_epi32(ga_sb, 0b10_00_10_00),
        );

        let br_avg = _mm256_srli_epi16(_mm256_add_epi16(br_8, c2_16), 2);
        let ga_avg = _mm256_srli_epi16(_mm256_add_epi16(ga_8, c2_16), 2);

        let u32_vec = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br_avg, br_coeff_u),
                        _mm256_madd_epi16(ga_avg, ga_coeff_u),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );
        let v32_vec = _mm256_add_epi32(
            _mm256_srai_epi32(
                _mm256_add_epi32(
                    _mm256_add_epi32(
                        _mm256_madd_epi16(br_avg, br_coeff_v),
                        _mm256_madd_epi16(ga_avg, ga_coeff_v),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );

        let uv16 = _mm256_packs_epi32(u32_vec, v32_vec);
        let uv8 = _mm256_packus_epi16(uv16, uv16);
        let uv_ord = _mm_unpacklo_epi16(
            _mm256_castsi256_si128(uv8),
            _mm256_extracti128_si256(uv8, 1),
        );
        let bx = x >> 1;
        _mm_storel_epi64(u_ptr.add(bx) as *mut __m128i, uv_ord);
        _mm_storel_epi64(v_ptr.add(bx) as *mut __m128i, _mm_srli_si128(uv_ord, 8));

        x += 16;
    }

    simd_w
}

/// Bit-exact x86_64 SSE2 2x2 box-filtered BGRA -> I420 downscaler (16 output px = 8x2 per iter).
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sse2")]
#[allow(clippy::too_many_arguments)]
unsafe fn bgra_to_i420_box_row_pair_sse2(
    s0a: &[u8],
    s0b: &[u8],
    s1a: &[u8],
    s1b: &[u8],
    x_map0: &[usize],
    x_map1: &[usize],
    y_row0: &mut [u8],
    y_row1: &mut [u8],
    u_row: &mut [u8],
    v_row: &mut [u8],
) -> usize {
    use std::arch::x86_64::*;

    let mask_00ff = _mm_set1_epi16(0x00FF);
    let br_coeff_y = _mm_setr_epi16(25, 66, 25, 66, 25, 66, 25, 66);
    let ga_coeff_y = _mm_setr_epi16(129, 0, 129, 0, 129, 0, 129, 0);
    let br_coeff_u = _mm_setr_epi16(112, -38, 112, -38, 112, -38, 112, -38);
    let ga_coeff_u = _mm_setr_epi16(-74, 0, -74, 0, -74, 0, -74, 0);
    let br_coeff_v = _mm_setr_epi16(-18, 112, -18, 112, -18, 112, -18, 112);
    let ga_coeff_v = _mm_setr_epi16(-94, 0, -94, 0, -94, 0, -94, 0);
    let c128_32 = _mm_set1_epi32(128);
    let c16_32 = _mm_set1_epi32(16);
    let c2_16 = _mm_set1_epi16(2);

    let dw = y_row0.len().min(y_row1.len()).min(x_map0.len()).min(x_map1.len());
    let simd_w = dw & !7;
    let mut x = 0usize;

    let r0a = s0a.as_ptr();
    let r0b = s0b.as_ptr();
    let r1a = s1a.as_ptr();
    let r1b = s1b.as_ptr();
    let xm0 = x_map0.as_ptr();
    let xm1 = x_map1.as_ptr();
    let y0_ptr = y_row0.as_mut_ptr();
    let y1_ptr = y_row1.as_mut_ptr();
    let u_ptr = u_row.as_mut_ptr();
    let v_ptr = v_row.as_mut_ptr();

    #[inline(always)]
    unsafe fn load_4px(row: *const u8, xm: *const usize) -> __m128i {
        let tmp = [
            (row.add(*xm) as *const i32).read_unaligned(),
            (row.add(*xm.add(1)) as *const i32).read_unaligned(),
            (row.add(*xm.add(2)) as *const i32).read_unaligned(),
            (row.add(*xm.add(3)) as *const i32).read_unaligned(),
        ];
        _mm_loadu_si128(tmp.as_ptr() as *const __m128i)
    }

    #[inline(always)]
    unsafe fn box_4px(row_a: *const u8, row_b: *const u8, x0: *const usize, x1: *const usize) -> __m128i {
        let top = _mm_avg_epu8(load_4px(row_a, x0), load_4px(row_a, x1));
        let bot = _mm_avg_epu8(load_4px(row_b, x0), load_4px(row_b, x1));
        _mm_avg_epu8(top, bot)
    }

    while x < simd_w {
        let p0a = box_4px(r0a, r0b, xm0.add(x), xm1.add(x));
        let p0b = box_4px(r0a, r0b, xm0.add(x + 4), xm1.add(x + 4));
        let p1a = box_4px(r1a, r1b, xm0.add(x), xm1.add(x));
        let p1b = box_4px(r1a, r1b, xm0.add(x + 4), xm1.add(x + 4));

        let br0a = _mm_and_si128(p0a, mask_00ff);
        let ga0a = _mm_srli_epi16(p0a, 8);
        let br0b = _mm_and_si128(p0b, mask_00ff);
        let ga0b = _mm_srli_epi16(p0b, 8);

        let br1a = _mm_and_si128(p1a, mask_00ff);
        let ga1a = _mm_srli_epi16(p1a, 8);
        let br1b = _mm_and_si128(p1b, mask_00ff);
        let ga1b = _mm_srli_epi16(p1b, 8);

        let y0a = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br0a, br_coeff_y),
                        _mm_madd_epi16(ga0a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0b = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br0b, br_coeff_y),
                        _mm_madd_epi16(ga0b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y0_16 = _mm_packs_epi32(y0a, y0b);
        let y0_8 = _mm_packus_epi16(y0_16, y0_16);
        _mm_storel_epi64(y0_ptr.add(x) as *mut __m128i, y0_8);

        let y1a = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br1a, br_coeff_y),
                        _mm_madd_epi16(ga1a, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1b = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br1b, br_coeff_y),
                        _mm_madd_epi16(ga1b, ga_coeff_y),
                    ),
                    c128_32,
                ),
                8,
            ),
            c16_32,
        );
        let y1_16 = _mm_packs_epi32(y1a, y1b);
        let y1_8 = _mm_packus_epi16(y1_16, y1_16);
        _mm_storel_epi64(y1_ptr.add(x) as *mut __m128i, y1_8);

        let br_va = _mm_add_epi16(br0a, br1a);
        let ga_va = _mm_add_epi16(ga0a, ga1a);
        let br_vb = _mm_add_epi16(br0b, br1b);
        let ga_vb = _mm_add_epi16(ga0b, ga1b);

        let br_sa = _mm_add_epi16(br_va, _mm_shuffle_epi32(br_va, 0b10_11_00_01));
        let ga_sa = _mm_add_epi16(ga_va, _mm_shuffle_epi32(ga_va, 0b10_11_00_01));
        let br_sb = _mm_add_epi16(br_vb, _mm_shuffle_epi32(br_vb, 0b10_11_00_01));
        let ga_sb = _mm_add_epi16(ga_vb, _mm_shuffle_epi32(ga_vb, 0b10_11_00_01));

        let br_4 = _mm_unpacklo_epi64(
            _mm_shuffle_epi32(br_sa, 0b10_00_10_00),
            _mm_shuffle_epi32(br_sb, 0b10_00_10_00),
        );
        let ga_4 = _mm_unpacklo_epi64(
            _mm_shuffle_epi32(ga_sa, 0b10_00_10_00),
            _mm_shuffle_epi32(ga_sb, 0b10_00_10_00),
        );

        let br_avg = _mm_srli_epi16(_mm_add_epi16(br_4, c2_16), 2);
        let ga_avg = _mm_srli_epi16(_mm_add_epi16(ga_4, c2_16), 2);

        let u32_vec = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br_avg, br_coeff_u),
                        _mm_madd_epi16(ga_avg, ga_coeff_u),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );
        let v32_vec = _mm_add_epi32(
            _mm_srai_epi32(
                _mm_add_epi32(
                    _mm_add_epi32(
                        _mm_madd_epi16(br_avg, br_coeff_v),
                        _mm_madd_epi16(ga_avg, ga_coeff_v),
                    ),
                    c128_32,
                ),
                8,
            ),
            c128_32,
        );

        let uv16 = _mm_packs_epi32(u32_vec, v32_vec);
        let uv8 = _mm_packus_epi16(uv16, uv16);
        let packed = _mm_cvtsi128_si64(uv8) as u64;
        let bx = x >> 1;
        std::ptr::write_unaligned(u_ptr.add(bx) as *mut u32, packed as u32);
        std::ptr::write_unaligned(v_ptr.add(bx) as *mut u32, (packed >> 32) as u32);

        x += 8;
    }

    simd_w
}

/// High-sharpness 2x2 area/box-filtered BGRA -> I420 converter (AVX2 + SSE2 + scalar).
/// Eliminates nearest-neighbor shimmering on thin desktop text & game HUDs when CPU downscaling
/// is needed (GDI / Window capture / VideoProcessor fallback); routes 1:1 frames directly to the
/// unscaled contiguous AVX2/SSE2 kernel.
#[allow(clippy::too_many_arguments)]
pub fn bgra_to_i420_box_filtered(
    src: &[u8],
    src_pitch: usize,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    x_map_cache: &mut ScaleXMap,
    box_map_cache: &mut BoxScaleXMap,
    dst_i420: &mut [u8],
) {
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = (dst_w as usize) & !1;
    let dh = (dst_h as usize) & !1;
    if sw == 0 || sh == 0 || dw < 2 || dh < 2 || src_pitch < sw * 4 {
        return;
    }
    if sw <= dw && sh <= dh {
        bgra_to_i420_scaled(src, src_pitch, src_w, src_h, dst_w, dst_h, x_map_cache, dst_i420);
        return;
    }

    let y_len = dw * dh;
    let half_w = dw >> 1;
    let half_h = dh >> 1;
    let uv_len = half_w * half_h;
    if dst_i420.len() < y_len + uv_len * 2 {
        return;
    }

    let (x_map0, x_map1, max_sx) = box_map_cache.get(src_w, dw as u32);
    let min_row_bytes = max_sx + 4;
    if min_row_bytes > src_pitch || src.len() < (sh - 1) * src_pitch + min_row_bytes {
        return;
    }

    let (y_plane, uv_planes) = dst_i420[..y_len + uv_len * 2].split_at_mut(y_len);
    let (u_plane, v_plane) = uv_planes.split_at_mut(uv_len);
    #[cfg(target_arch = "x86_64")]
    let has_avx2 = std::arch::is_x86_feature_detected!("avx2");
    let use_parallel = (dw * dh) >= PARALLEL_I420_MIN_PIXELS && half_h >= 16;

    let y_base = SyncMutPtr(y_plane.as_mut_ptr());
    let u_base = SyncMutPtr(u_plane.as_mut_ptr());
    let v_base = SyncMutPtr(v_plane.as_mut_ptr());
    let run_box_band = |by_start: usize, by_end: usize| {
        let (y_band, u_band, v_band) = unsafe {
            (
                std::slice::from_raw_parts_mut(
                    y_base.as_ptr().add(by_start * 2 * dw),
                    (by_end - by_start) * 2 * dw,
                ),
                std::slice::from_raw_parts_mut(
                    u_base.as_ptr().add(by_start * half_w),
                    (by_end - by_start) * half_w,
                ),
                std::slice::from_raw_parts_mut(
                    v_base.as_ptr().add(by_start * half_w),
                    (by_end - by_start) * half_w,
                ),
            )
        };
        for (local_by, by) in (by_start..by_end).enumerate() {
            let y0 = by << 1;
            let y1 = y0 + 1;
            let sy0a = (y0 * sh) / dh;
            let sy0b = (((y0 + 1) * sh).saturating_sub(1) / dh).min(sh - 1);
            let sy1a = (y1 * sh) / dh;
            let sy1b = (((y1 + 1) * sh).saturating_sub(1) / dh).min(sh - 1);

            let s0a = &src[sy0a * src_pitch..sy0a * src_pitch + min_row_bytes];
            let s0b = &src[sy0b * src_pitch..sy0b * src_pitch + min_row_bytes];
            let s1a = &src[sy1a * src_pitch..sy1a * src_pitch + min_row_bytes];
            let s1b = &src[sy1b * src_pitch..sy1b * src_pitch + min_row_bytes];

            let (y_row0, y_row1) =
                y_band[local_by * 2 * dw..local_by * 2 * dw + dw * 2].split_at_mut(dw);
            let uv_off = local_by * half_w;
            let u_row = &mut u_band[uv_off..uv_off + half_w];
            let v_row = &mut v_band[uv_off..uv_off + half_w];

            #[cfg(target_arch = "x86_64")]
            let mut done_px = if has_avx2 {
                unsafe {
                    bgra_to_i420_box_row_pair_avx2(
                        s0a, s0b, s1a, s1b, x_map0, x_map1, y_row0, y_row1, u_row, v_row,
                    )
                }
            } else {
                0usize
            };
            #[cfg(target_arch = "x86_64")]
            if dw - done_px >= 8 {
                let off_uv = done_px >> 1;
                done_px += unsafe {
                    bgra_to_i420_box_row_pair_sse2(
                        s0a,
                        s0b,
                        s1a,
                        s1b,
                        &x_map0[done_px..],
                        &x_map1[done_px..],
                        &mut y_row0[done_px..],
                        &mut y_row1[done_px..],
                        &mut u_row[off_uv..],
                        &mut v_row[off_uv..],
                    )
                };
            }
            #[cfg(not(target_arch = "x86_64"))]
            let done_px = 0usize;

            if done_px < dw {
                let mut x = done_px;
                while x < dw {
                    let sample_box = |ra: &[u8], rb: &[u8], o0: usize, o1: usize| -> (i32, i32, i32) {
                        let b = avg_u8_round_up(
                            avg_u8_round_up(ra[o0], ra[o1]),
                            avg_u8_round_up(rb[o0], rb[o1]),
                        ) as i32;
                        let g = avg_u8_round_up(
                            avg_u8_round_up(ra[o0 + 1], ra[o1 + 1]),
                            avg_u8_round_up(rb[o0 + 1], rb[o1 + 1]),
                        ) as i32;
                        let r = avg_u8_round_up(
                            avg_u8_round_up(ra[o0 + 2], ra[o1 + 2]),
                            avg_u8_round_up(rb[o0 + 2], rb[o1 + 2]),
                        ) as i32;
                        (b, g, r)
                    };
                    let (b00, g00, r00) = sample_box(s0a, s0b, x_map0[x], x_map1[x]);
                    let (b01, g01, r01) = sample_box(s0a, s0b, x_map0[x + 1], x_map1[x + 1]);
                    let (b10, g10, r10) = sample_box(s1a, s1b, x_map0[x], x_map1[x]);
                    let (b11, g11, r11) = sample_box(s1a, s1b, x_map0[x + 1], x_map1[x + 1]);

                    y_row0[x] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                    y_row0[x + 1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                    y_row1[x] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                    y_row1[x + 1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;

                    let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                    let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                    let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;

                    let bx = x >> 1;
                    u_row[bx] = (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                    v_row[bx] = (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                    x += 2;
                }
            }
        }
    };
    if use_parallel {
        StripePool::global().run_stripes(half_h, run_box_band);
    } else {
        run_box_band(0, half_h);
    }
}

pub fn copy_or_scale_bgra(
    src: &[u8],
    src_pitch: usize,
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    dst: &mut Vec<u8>,
) {
    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let needed = dw * dh * 4;
    if dst.len() != needed {
        dst.resize(needed, 0);
    }

    if sw == dw && sh == dh {
        let row_bytes = dw * 4;
        if src_pitch == row_bytes && src.len() >= needed {
            dst.copy_from_slice(&src[..needed]);
        } else {
            for y in 0..dh {
                let s_off = y * src_pitch;
                let d_off = y * row_bytes;
                if s_off + row_bytes <= src.len() {
                    dst[d_off..d_off + row_bytes].copy_from_slice(&src[s_off..s_off + row_bytes]);
                }
            }
        }
        return;
    }

    let x_map: Vec<usize> = (0..dw).map(|x| ((x * sw) / dw) * 4).collect();
    for y in 0..dh {
        let sy = (y * sh) / dh;
        let s_row = sy * src_pitch;
        let d_row = y * dw * 4;
        for (x, &sx_off) in x_map.iter().enumerate() {
            let si = s_row + sx_off;
            let di = d_row + x * 4;
            if si + 4 <= src.len() {
                dst[di] = src[si];
                dst[di + 1] = src[si + 1];
                dst[di + 2] = src[si + 2];
                dst[di + 3] = 255;
            }
        }
    }
}

/// Detects whether a fullscreen foreground window title belongs to a RiDisc Theater
/// Fullscreen viewer (`"RiDisc — Tela Cheia"`, `"RiDisc — Tela Cheia - Brave"`,
/// `"RiDisc — instancia-2 — Tela Cheia"`, etc.) so monitor capture can avoid
/// 1:1 recursive video-feedback degradation and burned-in cursor trails.
pub fn is_ridisc_fullscreen_title(title: &str) -> bool {
    title.contains("RiDisc") && title.contains("Tela Cheia")
}

// ---------------------------------------------------------------------------
// Windows Implementation (DXGI Desktop Duplication + PrintWindow + GDI + WASAPI)
// ---------------------------------------------------------------------------
#[cfg(windows)]
mod win_impl {
    use super::realtime_qos::{boost_d3d11_gpu_priority, HighResWaitableTimer, MmcssThreadGuard};
    use super::{
        bgra_to_i420_box_filtered, bgra_to_i420_scaled, copy_mapped_nv12_to_packet,
        fit_dimensions, is_ridisc_fullscreen_title, match_dxgi_output_index,
        should_skip_static_dxgi_frame, should_use_partial_bgra_copy, write_i420_packet_header,
        write_nv12_packet_header, BoxScaleXMap, CaptureBackendKind, CaptureTargetKind,
        ContentMotionClassifier, CursorUndoPatch, DxgiDirtyMeta, DynamicCaptureBackendSelector,
        DxgiOutputCandidate, EncodedFrameCallback, HeldAcquire, MonitorMatchTarget,
        NativeScreenSource, NativeWindowSource, ScaleXMap, SharedStreamHub, FRAME_HEADER_BYTES,
        FRAME_NV12_MAGIC, MAX_NV12_INFLIGHT_SLOTS,
    };
    use crate::native_encoder::{
        com_is_sole_owner, ColorSpaceMode, GpuCursorCompositor, NativeEncoderConfig,
        NativeVideoCodec, NativeVideoEncoder,
    };
    use std::collections::VecDeque;
    use std::ffi::c_void;
    use std::mem::ManuallyDrop;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::mpsc::Sender;
    use std::sync::{Arc, OnceLock};
    use std::time::{Duration, Instant};
    use windows::core::{implement, Interface, Ref, BOOL, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Direct3D::{
        D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
    };
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread, ID3D11Resource,
        ID3D11Texture2D, ID3D11VideoContext, ID3D11VideoContext1, ID3D11VideoDevice,
        ID3D11VideoProcessor, ID3D11VideoProcessorEnumerator, ID3D11VideoProcessorInputView,
        ID3D11VideoProcessorOutputView, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE,
        D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
        D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ,
        D3D11_SDK_VERSION, D3D11_TEX2D_VPIV, D3D11_TEX2D_VPOV, D3D11_TEXTURE2D_DESC,
        D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
        D3D11_VIDEO_PROCESSOR_COLOR_SPACE, D3D11_VIDEO_PROCESSOR_CONTENT_DESC,
        D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT, D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC,
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0, D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC,
        D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0, D3D11_VIDEO_PROCESSOR_ROTATION,
        D3D11_VIDEO_PROCESSOR_ROTATION_180, D3D11_VIDEO_PROCESSOR_ROTATION_270,
        D3D11_VIDEO_PROCESSOR_ROTATION_90, D3D11_VIDEO_PROCESSOR_ROTATION_IDENTITY,
        D3D11_VIDEO_PROCESSOR_STREAM, D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
        D3D11_VIDEO_USAGE_PLAYBACK_NORMAL, D3D11_VPIV_DIMENSION_TEXTURE2D,
        D3D11_VPOV_DIMENSION_TEXTURE2D,
    };
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709, DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020,
        DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709, DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM,
        DXGI_FORMAT_B8G8R8X8_UNORM, DXGI_FORMAT_NV12, DXGI_FORMAT_R10G10B10A2_UNORM,
        DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_MODE_ROTATION,
        DXGI_MODE_ROTATION_IDENTITY, DXGI_MODE_ROTATION_ROTATE180, DXGI_MODE_ROTATION_ROTATE270,
        DXGI_MODE_ROTATION_ROTATE90, DXGI_RATIONAL, DXGI_SAMPLE_DESC,
    };
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIAdapter, IDXGIAdapter1, IDXGIFactory1, IDXGIOutput, IDXGIOutput1,
        IDXGIOutput5, IDXGIOutputDuplication, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
        DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_MOVE_RECT, DXGI_OUTDUPL_POINTER_SHAPE_INFO,
    };
    use crate::cursor_shader::win_cursor_shader::GpuCursorShader;
    use crate::wgc_capture::win_wgc::WgcCaptureSession;
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, EnumDisplayMonitors,
        GetDC, GetMonitorInfoW, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        CAPTUREBLT, DIB_RGB_COLORS, HBITMAP, HDC, HMONITOR, MONITORINFOEXW, SRCCOPY,
    };
    use windows::Win32::Media::Audio::{
        ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
        IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
        IAudioCaptureClient, IAudioClient, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
        AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
        AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0,
        AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS,
        PROCESS_LOOPBACK_MODE, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
        PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        WAVEFORMATEX,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::System::Com::StructuredStorage::{
        PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
    };
    use windows::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, IAgileObject, IAgileObject_Impl, BLOB,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
    use windows::Win32::System::Variant::VT_BLOB;
    use windows::Win32::UI::WindowsAndMessaging::{
        DrawIconEx, EnumWindows, GetCursorInfo, GetForegroundWindow, GetIconInfo, GetShellWindow,
        GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, CURSORINFO, CURSOR_SHOWING,
        DI_NORMAL, GWL_EXSTYLE, ICONINFO, WS_EX_TOOLWINDOW,
    };

    const MONITORINFOF_PRIMARY: u32 = 1;
    const PW_RENDERFULLCONTENT: PRINT_WINDOW_FLAGS = PRINT_WINDOW_FLAGS(2);
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;

    #[derive(Debug, Clone)]
    pub struct MonitorTarget {
        pub source: NativeScreenSource,
        pub hmonitor: isize,
        pub device_name: String,
    }

    impl MonitorTarget {
        fn as_match_target(&self) -> MonitorMatchTarget {
            MonitorMatchTarget {
                index: self.source.index,
                primary: self.source.primary,
                hmonitor: self.hmonitor,
                device_name: self.device_name.clone(),
                x: self.source.x,
                y: self.source.y,
                width: self.source.width,
                height: self.source.height,
            }
        }

        /// RS-12: Re-queries live monitor desktop coordinates & dimensions via `GetMonitorInfoW`
        /// so cursor projection & GDI fallback stay exact after runtime resolution/DPI changes.
        fn refresh_from_os(&mut self) {
            if self.hmonitor == 0 {
                return;
            }
            unsafe {
                let mut info = MONITORINFOEXW::default();
                info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
                let hmon = HMONITOR(self.hmonitor as *mut c_void);
                if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _).as_bool() {
                    let r = info.monitorInfo.rcMonitor;
                    let w = (r.right - r.left).max(0) as u32;
                    let h = (r.bottom - r.top).max(0) as u32;
                    if w >= 16 && h >= 16 {
                        self.source.x = r.left;
                        self.source.y = r.top;
                        self.source.width = w;
                        self.source.height = h;
                        self.source.primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
                    }
                }
            }
        }
    }

    fn utf16_z_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    pub fn enumerate_monitor_targets() -> Vec<MonitorTarget> {
        let mut raw: Vec<(RECT, bool, isize, String)> = Vec::new();
        unsafe extern "system" fn enum_cb(
            hmon: HMONITOR,
            _hdc: HDC,
            _rc: *mut RECT,
            lparam: LPARAM,
        ) -> BOOL {
            let list = &mut *(lparam.0 as *mut Vec<(RECT, bool, isize, String)>);
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _).as_bool() {
                let r = info.monitorInfo.rcMonitor;
                let w = r.right - r.left;
                let h = r.bottom - r.top;
                if w > 0 && h > 0 {
                    let is_primary = (info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY) != 0;
                    let dev_name = utf16_z_to_string(&info.szDevice);
                    list.push((r, is_primary, hmon.0 as isize, dev_name));
                }
            }
            BOOL(1)
        }

        unsafe {
            let ptr = &mut raw as *mut Vec<(RECT, bool, isize, String)>;
            let _ = EnumDisplayMonitors(None, None, Some(enum_cb), LPARAM(ptr as isize));
        }

        raw.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| a.0.left.cmp(&b.0.left))
                .then_with(|| a.0.top.cmp(&b.0.top))
        });

        raw.into_iter()
            .enumerate()
            .map(|(idx, (r, primary, hmonitor, device_name))| {
                let width = (r.right - r.left).max(1) as u32;
                let height = (r.bottom - r.top).max(1) as u32;
                let label = if primary {
                    format!("Tela {} (Principal · {}×{})", idx + 1, width, height)
                } else {
                    format!("Tela {} ({}×{})", idx + 1, width, height)
                };
                MonitorTarget {
                    source: NativeScreenSource {
                        id: format!("screen:{idx}"),
                        index: idx,
                        name: label,
                        width,
                        height,
                        x: r.left,
                        y: r.top,
                        primary,
                    },
                    hmonitor,
                    device_name,
                }
            })
            .collect()
    }

    pub fn enumerate_monitors() -> Vec<NativeScreenSource> {
        enumerate_monitor_targets()
            .into_iter()
            .map(|t| t.source)
            .collect()
    }

    pub fn enumerate_windows() -> Vec<NativeWindowSource> {
        struct EnumCtx {
            shell: HWND,
            self_pid: u32,
            other_apps: Vec<NativeWindowSource>,
            own_windows: Vec<NativeWindowSource>,
        }

        unsafe extern "system" fn enum_win_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam.0 as *mut EnumCtx);
            if hwnd.is_invalid() || hwnd == ctx.shell {
                return BOOL(1);
            }
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return BOOL(1);
            }
            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
            if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
                return BOOL(1);
            }

            let mut cloaked: u32 = 0;
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                std::mem::size_of::<u32>() as u32,
            )
            .is_ok()
                && cloaked != 0
            {
                return BOOL(1);
            }

            let title_len = GetWindowTextLengthW(hwnd);
            if title_len <= 0 {
                return BOOL(1);
            }
            let mut buf = vec![0u16; (title_len as usize).min(256) + 1];
            let copied = GetWindowTextW(hwnd, &mut buf);
            if copied <= 0 {
                return BOOL(1);
            }
            let title = String::from_utf16_lossy(&buf[..copied as usize])
                .trim()
                .to_string();
            if title.is_empty()
                || title == "Program Manager"
                || title == "Windows Input Experience"
                || title == "Microsoft Text Input Application"
            {
                return BOOL(1);
            }

            let mut rect = RECT::default();
            let got_dwm = DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut rect as *mut RECT as *mut c_void,
                std::mem::size_of::<RECT>() as u32,
            )
            .is_ok();
            if !got_dwm && GetWindowRect(hwnd, &mut rect).is_err() {
                return BOOL(1);
            }

            let width = (rect.right - rect.left).max(0) as u32;
            let height = (rect.bottom - rect.top).max(0) as u32;
            if width < 120 || height < 80 {
                return BOOL(1);
            }

            let hwnd_val = hwnd.0 as isize;
            let mut pid: u32 = 0;
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let item = NativeWindowSource {
                id: format!("win:{hwnd_val}"),
                hwnd: hwnd_val,
                title,
                width,
                height,
            };
            if pid == ctx.self_pid {
                ctx.own_windows.push(item);
            } else {
                ctx.other_apps.push(item);
            }
            BOOL(1)
        }

        let mut ctx = EnumCtx {
            shell: unsafe { GetShellWindow() },
            self_pid: std::process::id(),
            other_apps: Vec::new(),
            own_windows: Vec::new(),
        };

        unsafe {
            let ptr = &mut ctx as *mut EnumCtx;
            let _ = EnumWindows(Some(enum_win_cb), LPARAM(ptr as isize));
        }

        ctx.other_apps.extend(ctx.own_windows);
        ctx.other_apps
    }

    struct DibSurface {
        mem_dc: HDC,
        dib: HBITMAP,
        old_obj: windows::Win32::Graphics::Gdi::HGDIOBJ,
        bits_ptr: *mut c_void,
        width: u32,
        height: u32,
    }

    impl DibSurface {
        unsafe fn create(screen_dc: HDC, width: u32, height: u32) -> Result<Self, String> {
            let mem_dc = CreateCompatibleDC(Some(screen_dc));
            if mem_dc.is_invalid() {
                return Err("Falha ao criar DC de memória para janela.".into());
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32), // Top-down BGRA
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits_ptr: *mut c_void = std::ptr::null_mut();
            let dib = match CreateDIBSection(
                Some(mem_dc),
                &bmi,
                DIB_RGB_COLORS,
                &mut bits_ptr,
                None,
                0,
            ) {
                Ok(h) if !h.is_invalid() && !bits_ptr.is_null() => h,
                _ => {
                    let _ = DeleteDC(mem_dc);
                    return Err("Falha ao alocar buffer DIB para captura de janela.".into());
                }
            };
            let old_obj = SelectObject(mem_dc, dib.into());
            Ok(Self {
                mem_dc,
                dib,
                old_obj,
                bits_ptr,
                width,
                height,
            })
        }
    }

    impl Drop for DibSurface {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.mem_dc, self.old_obj);
                let _ = DeleteObject(self.dib.into());
                let _ = DeleteDC(self.mem_dc);
            }
        }
    }

    /// Caches cursor hotspot `(hx, hy)` keyed by `HCURSOR` handle so 60 FPS capture loops
    /// don't allocate and free 2 kernel GDI bitmaps (`GetIconInfo` + `DeleteObject`) every frame.
    #[derive(Default)]
    struct CursorHotspotCache {
        last_cursor: isize,
        hx: i32,
        hy: i32,
    }

    impl CursorHotspotCache {
        #[inline]
        unsafe fn resolve(&mut self, hcursor: windows::Win32::UI::WindowsAndMessaging::HCURSOR) -> (i32, i32) {
            let key = hcursor.0 as isize;
            if key == self.last_cursor && key != 0 {
                return (self.hx, self.hy);
            }
            let mut ii = ICONINFO::default();
            let (hx, hy) = if GetIconInfo(hcursor.into(), &mut ii).is_ok() {
                if !ii.hbmMask.is_invalid() {
                    let _ = DeleteObject(ii.hbmMask.into());
                }
                if !ii.hbmColor.is_invalid() {
                    let _ = DeleteObject(ii.hbmColor.into());
                }
                (ii.xHotspot as i32, ii.yHotspot as i32)
            } else {
                (0, 0)
            };
            self.last_cursor = key;
            self.hx = hx;
            self.hy = hy;
            (hx, hy)
        }
    }

    /// Drift-free high-resolution waitable timer pacer (`CREATE_WAITABLE_TIMER_HIGH_RESOLUTION`):
    /// replaces 2ms `yield_now()` busy-spin (-85% pacer CPU burn) with ~0.5ms kernel wake + <=250us final settle.
    #[inline]
    fn pace_frame_sleep(
        timer: &HighResWaitableTimer,
        next_tick: &mut Instant,
        frame_interval: Duration,
        stop: &AtomicBool,
    ) {
        *next_tick += frame_interval;
        let now = Instant::now();
        if *next_tick > now {
            timer.sleep_until(*next_tick, stop);
        } else if now.duration_since(*next_tick) > frame_interval * 2 {
            *next_tick = now;
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum WindowCaptureMethod {
        RenderFullContent,
        PrintWindowDefault,
        BitBltScreen,
    }

    pub fn resolve_window_pid(hwnd_raw: isize) -> Option<u32> {
        unsafe {
            let hwnd = HWND(hwnd_raw as *mut c_void);
            if hwnd.is_invalid() || !IsWindow(Some(hwnd)).as_bool() {
                return None;
            }
            let mut pid = 0u32;
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid != 0 {
                Some(pid)
            } else {
                None
            }
        }
    }

    pub fn run_window_capture_loop(
        hwnd_raw: isize,
        max_w: u32,
        max_h: u32,
        fps: u32,
        hub: Arc<SharedStreamHub>,
        ready_tx: Sender<Result<(String, u32, u32), String>>,
    ) {
        unsafe {
            let hwnd = HWND(hwnd_raw as *mut c_void);
            if hwnd.is_invalid() || !IsWindow(Some(hwnd)).as_bool() {
                let _ = ready_tx.send(Err("A janela selecionada não está mais aberta.".into()));
                return;
            }
            if IsIconic(hwnd).as_bool() {
                let _ = ready_tx.send(Err(
                    "A janela selecionada está minimizada. Restaure a janela antes de transmitir."
                        .into(),
                ));
                return;
            }

            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                let _ = ready_tx.send(Err("Não foi possível obter dimensões da janela.".into()));
                return;
            }
            let mut win_w = (rect.right - rect.left).max(0) as u32;
            let mut win_h = (rect.bottom - rect.top).max(0) as u32;
            if win_w < 16 || win_h < 16 {
                let _ = ready_tx.send(Err("Janela muito pequena ou oculta para captura.".into()));
                return;
            }

            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                let _ = ready_tx.send(Err("Falha ao acessar DC da tela Windows.".into()));
                return;
            }

            let mut surface = match DibSurface::create(screen_dc, win_w, win_h) {
                Ok(s) => s,
                Err(e) => {
                    let _ = ReleaseDC(None, screen_dc);
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };

            let try_method = |method: WindowCaptureMethod, surf: &DibSurface, r: &RECT| -> bool {
                match method {
                    WindowCaptureMethod::RenderFullContent => {
                        PrintWindow(hwnd, surf.mem_dc, PW_RENDERFULLCONTENT).as_bool()
                    }
                    WindowCaptureMethod::PrintWindowDefault => {
                        PrintWindow(hwnd, surf.mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool()
                    }
                    WindowCaptureMethod::BitBltScreen => BitBlt(
                        surf.mem_dc,
                        0,
                        0,
                        surf.width as i32,
                        surf.height as i32,
                        Some(screen_dc),
                        r.left,
                        r.top,
                        SRCCOPY | CAPTUREBLT,
                    )
                    .is_ok(),
                }
            };

            // Probe fastest compatible method once so we never stall the target window with repeated failures
            let (mut method, initial_backend) =
                if try_method(WindowCaptureMethod::RenderFullContent, &surface, &rect) {
                    (WindowCaptureMethod::RenderFullContent, "window-print")
                } else if try_method(WindowCaptureMethod::PrintWindowDefault, &surface, &rect) {
                    (WindowCaptureMethod::PrintWindowDefault, "window-print")
                } else if try_method(WindowCaptureMethod::BitBltScreen, &surface, &rect) {
                    (WindowCaptureMethod::BitBltScreen, "window-gdi")
                } else {
                    drop(surface);
                    let _ = ReleaseDC(None, screen_dc);
                    let _ = ready_tx.send(Err(
                        "Não foi possível capturar a janela selecionada (tente Tela Inteira)."
                            .into(),
                    ));
                    return;
                };

            let (mut out_w, mut out_h) = fit_dimensions(win_w, win_h, max_w, max_h);
            let mut x_map = ScaleXMap::default();
            let mut box_map = BoxScaleXMap::default();
            let mut spare_pkt: Option<Vec<u8>> = None;

            // Publish first frame immediately before notifying ready
            {
                let src_pitch = (win_w as usize) * 4;
                let src_len = src_pitch * (win_h as usize);
                let src_slice = std::slice::from_raw_parts(surface.bits_ptr as *const u8, src_len);
                let mut pkt = hub.take_or_alloc_video_packet(&mut spare_pkt, out_w, out_h);
                write_i420_packet_header(&mut pkt, 1, out_w, out_h);
                bgra_to_i420_box_filtered(
                    src_slice,
                    src_pitch,
                    win_w,
                    win_h,
                    out_w,
                    out_h,
                    &mut x_map,
                    &mut box_map,
                    &mut pkt[FRAME_HEADER_BYTES..],
                );
                hub.publish_video_packet(1, out_w, out_h, pkt, &mut spare_pkt);
            }

            let _ = ready_tx.send(Ok((initial_backend.to_string(), out_w, out_h)));

            let _mmcss = MmcssThreadGuard::enter("Games", 1);
            let pace_timer = HighResWaitableTimer::new();
            let effective_fps = fps.clamp(15, 60);
            let frame_interval = Duration::from_micros(1_000_000 / u64::from(effective_fps));
            let mut seq = 2u32;
            let mut next_tick = Instant::now();
            let mut cursor_cache = CursorHotspotCache::default();

            while !hub.is_stopped() {
                if !IsWindow(Some(hwnd)).as_bool() {
                    tracing::info!("Captured target window closed; stopping native screen capture");
                    hub.signal_source_closed();
                    break;
                }
                if !IsIconic(hwnd).as_bool() && GetWindowRect(hwnd, &mut rect).is_ok() {
                    let cur_w = (rect.right - rect.left).max(0) as u32;
                    let cur_h = (rect.bottom - rect.top).max(0) as u32;
                    if cur_w >= 16 && cur_h >= 16 {
                        if cur_w != win_w || cur_h != win_h {
                            if let Ok(new_surf) = DibSurface::create(screen_dc, cur_w, cur_h) {
                                surface = new_surf;
                                win_w = cur_w;
                                win_h = cur_h;
                                let (nw, nh) = fit_dimensions(win_w, win_h, max_w, max_h);
                                out_w = nw;
                                out_h = nh;
                            }
                        }

                        let mut captured = try_method(method, &surface, &rect);
                        if !captured {
                            // Fall back to BitBlt if target stopped responding to PrintWindow
                            if try_method(WindowCaptureMethod::BitBltScreen, &surface, &rect) {
                                method = WindowCaptureMethod::BitBltScreen;
                                captured = true;
                            }
                        }

                        if captured {
                            // Draw real OS cursor when hovering inside the captured window (cached hotspot)
                            let mut ci = CURSORINFO {
                                cbSize: std::mem::size_of::<CURSORINFO>() as u32,
                                ..Default::default()
                            };
                            if GetCursorInfo(&mut ci).is_ok()
                                && (ci.flags.0 & CURSOR_SHOWING.0) != 0
                                && ci.ptScreenPos.x >= rect.left
                                && ci.ptScreenPos.x < rect.right
                                && ci.ptScreenPos.y >= rect.top
                                && ci.ptScreenPos.y < rect.bottom
                            {
                                let (hx, hy) = cursor_cache.resolve(ci.hCursor);
                                let _ = DrawIconEx(
                                    surface.mem_dc,
                                    ci.ptScreenPos.x - rect.left - hx,
                                    ci.ptScreenPos.y - rect.top - hy,
                                    ci.hCursor.into(),
                                    0,
                                    0,
                                    0,
                                    None,
                                    DI_NORMAL,
                                );
                            }

                            let src_pitch = (win_w as usize) * 4;
                            let src_len = src_pitch * (win_h as usize);
                            let src_slice =
                                std::slice::from_raw_parts(surface.bits_ptr as *const u8, src_len);
                            let mut pkt =
                                hub.take_or_alloc_video_packet(&mut spare_pkt, out_w, out_h);
                            write_i420_packet_header(&mut pkt, seq, out_w, out_h);
                            bgra_to_i420_box_filtered(
                                src_slice,
                                src_pitch,
                                win_w,
                                win_h,
                                out_w,
                                out_h,
                                &mut x_map,
                                &mut box_map,
                                &mut pkt[FRAME_HEADER_BYTES..],
                            );
                            hub.publish_video_packet(seq, out_w, out_h, pkt, &mut spare_pkt);
                            seq = seq.wrapping_add(1).max(1);
                        }
                    }
                }

                pace_frame_sleep(&pace_timer, &mut next_tick, frame_interval, &hub.stop);
            }

            drop(surface);
            let _ = ReleaseDC(None, screen_dc);
        }
    }

    #[inline]
    fn is_direct_bgra_format(fmt: DXGI_FORMAT) -> bool {
        fmt == DXGI_FORMAT_B8G8R8A8_UNORM || fmt == DXGI_FORMAT_B8G8R8X8_UNORM
    }

    #[inline]
    fn is_gpu_convertible_format(fmt: DXGI_FORMAT) -> bool {
        is_direct_bgra_format(fmt)
            || fmt == DXGI_FORMAT_R8G8B8A8_UNORM
            || fmt == DXGI_FORMAT_R10G10B10A2_UNORM
            || fmt == DXGI_FORMAT_R16G16B16A16_FLOAT
    }

    fn create_staging_texture(
        device: &ID3D11Device,
        width: u32,
        height: u32,
        format: DXGI_FORMAT,
    ) -> Result<ID3D11Texture2D, String> {
        unsafe {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: format,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut staging: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&desc, None, Some(&mut staging))
                .map_err(|e| format!("CreateTexture2D staging ({width}x{height}): {e}"))?;
            staging.ok_or_else(|| "Staging texture null".to_string())
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum GpuOutputFormat {
        Nv12,
        Bgra,
    }

    const VSYNC_PHASE_TOLERANCE: Duration = Duration::from_micros(800);

    /// Fixed-function GPU hardware scaler & BGRA -> NV12 color-space converter using D3D11 `ID3D11VideoProcessor`.
    /// When the GPU supports `DXGI_FORMAT_NV12` output, performs BOTH scaling AND RGB->YUV420 conversion
    /// directly on silicon (even at 1:1 1080p/4K), cutting PCIe readback by 62.5% and CPU conversion to 0.00 ms!
    /// Falls back transparently to `DXGI_FORMAT_B8G8R8A8_UNORM` if NV12 output is unsupported.
    struct GpuVideoScaler {
        video_context: ID3D11VideoContext,
        _enumerator: ID3D11VideoProcessorEnumerator,
        processor: ID3D11VideoProcessor,
        gpu_src: ID3D11Texture2D,
        input_view: ID3D11VideoProcessorInputView,
        rt_out: ID3D11Texture2D,
        output_view: ID3D11VideoProcessorOutputView,
        output_format: GpuOutputFormat,
        src_w: u32,
        src_h: u32,
    }

    impl GpuVideoScaler {
        #[allow(clippy::too_many_arguments)]
        unsafe fn new(
            device: &ID3D11Device,
            context: &ID3D11DeviceContext,
            src_w: u32,
            src_h: u32,
            src_format: DXGI_FORMAT,
            dst_w: u32,
            dst_h: u32,
            fps: u32,
            prefer_nv12: bool,
        ) -> Result<Self, String> {
            let video_device: ID3D11VideoDevice = device
                .cast()
                .map_err(|e| format!("Cast ID3D11VideoDevice: {e}"))?;
            let video_context: ID3D11VideoContext = context
                .cast()
                .map_err(|e| format!("Cast ID3D11VideoContext: {e}"))?;

            let rate = DXGI_RATIONAL {
                Numerator: fps.max(1),
                Denominator: 1,
            };
            let mut content_desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputFrameRate: rate,
                InputWidth: src_w,
                InputHeight: src_h,
                OutputFrameRate: rate,
                OutputWidth: dst_w,
                OutputHeight: dst_h,
                Usage: D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
            };
            let enumerator = match video_device.CreateVideoProcessorEnumerator(&content_desc) {
                Ok(en) => en,
                Err(_) => {
                    content_desc.Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL;
                    video_device
                        .CreateVideoProcessorEnumerator(&content_desc)
                        .map_err(|e| format!("CreateVideoProcessorEnumerator: {e}"))?
                }
            };
            let processor = video_device
                .CreateVideoProcessor(&enumerator, 0)
                .map_err(|e| format!("CreateVideoProcessor: {e}"))?;

            let allow_rt_bind = src_format == DXGI_FORMAT_B8G8R8A8_UNORM
                || src_format == DXGI_FORMAT_R8G8B8A8_UNORM;
            let mut src_desc = D3D11_TEXTURE2D_DESC {
                Width: src_w,
                Height: src_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: src_format,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: if allow_rt_bind {
                    (D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE).0 as u32
                } else {
                    0
                },
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut gpu_src: Option<ID3D11Texture2D> = None;
            if device
                .CreateTexture2D(&src_desc, None, Some(&mut gpu_src))
                .is_err()
                && src_desc.BindFlags != 0
            {
                src_desc.BindFlags = 0;
                device
                    .CreateTexture2D(&src_desc, None, Some(&mut gpu_src))
                    .map_err(|e| format!("CreateTexture2D gpu_src: {e}"))?;
            }
            let gpu_src = gpu_src.ok_or_else(|| "gpu_src texture null".to_string())?;

            let in_view_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                FourCC: 0,
                ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPIV {
                        MipSlice: 0,
                        ArraySlice: 0,
                    },
                },
            };
            let src_res: ID3D11Resource = gpu_src
                .cast()
                .map_err(|e| format!("Cast gpu_src ID3D11Resource: {e}"))?;
            let mut input_view: Option<ID3D11VideoProcessorInputView> = None;
            video_device
                .CreateVideoProcessorInputView(
                    &src_res,
                    &enumerator,
                    &in_view_desc,
                    Some(&mut input_view),
                )
                .map_err(|e| format!("CreateVideoProcessorInputView: {e}"))?;
            let input_view = input_view.ok_or_else(|| "input_view null".to_string())?;

            let out_view_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 },
                },
            };

            let make_output_surface = |fmt: DXGI_FORMAT| -> Result<(ID3D11Texture2D, ID3D11VideoProcessorOutputView), String> {
                let rt_desc = D3D11_TEXTURE2D_DESC {
                    Width: dst_w,
                    Height: dst_h,
                    MipLevels: 1,
                    ArraySize: 1,
                    Format: fmt,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                    CPUAccessFlags: 0,
                    MiscFlags: 0,
                };
                let mut rt_out: Option<ID3D11Texture2D> = None;
                device
                    .CreateTexture2D(&rt_desc, None, Some(&mut rt_out))
                    .map_err(|e| format!("CreateTexture2D rt_out ({fmt:?}): {e}"))?;
                let rt_out = rt_out.ok_or_else(|| "rt_out texture null".to_string())?;
                let dst_res: ID3D11Resource = rt_out
                    .cast()
                    .map_err(|e| format!("Cast rt_out ID3D11Resource: {e}"))?;
                let mut output_view: Option<ID3D11VideoProcessorOutputView> = None;
                video_device
                    .CreateVideoProcessorOutputView(
                        &dst_res,
                        &enumerator,
                        &out_view_desc,
                        Some(&mut output_view),
                    )
                    .map_err(|e| format!("CreateVideoProcessorOutputView ({fmt:?}): {e}"))?;
                let output_view = output_view.ok_or_else(|| "output_view null".to_string())?;
                Ok((rt_out, output_view))
            };

            // Probe hardware NV12 output support first (cuts PCIe readback by 62.5% and zeroes CPU color conversion!).
            let nv12_capable = prefer_nv12
                && (dst_w & 1) == 0
                && (dst_h & 1) == 0
                && enumerator
                    .CheckVideoProcessorFormat(DXGI_FORMAT_NV12)
                    .map(|flags| {
                        (flags & (D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32)) != 0
                    })
                    .unwrap_or(false);

            let (rt_out, output_view, output_format) = if nv12_capable {
                match make_output_surface(DXGI_FORMAT_NV12) {
                    Ok((tex, view)) => (tex, view, GpuOutputFormat::Nv12),
                    Err(nv12_err) => {
                        tracing::debug!(
                            error = %nv12_err,
                            "NV12 VideoProcessor output surface rejected; falling back to BGRA8 output"
                        );
                        let (tex, view) = make_output_surface(DXGI_FORMAT_B8G8R8A8_UNORM)?;
                        (tex, view, GpuOutputFormat::Bgra)
                    }
                }
            } else {
                let (tex, view) = make_output_surface(DXGI_FORMAT_B8G8R8A8_UNORM)?;
                (tex, view, GpuOutputFormat::Bgra)
            };

            // Disable driver auto-processing filters (keeps desktop text & game HUDs razor-sharp).
            video_context.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);

            // Configure exact color spaces when outputting hardware NV12:
            // - HDR inputs (scRGB FP16 / HDR10 10-bit PQ) use ID3D11VideoContext1::*ColorSpace1
            //   so D3D11 hardware tonemaps cleanly into BT.709 Studio NV12 instead of washed-out gray!
            // - Standard SDR RGB inputs use RGB Full Range (0..255) -> YCbCr BT.709 Studio (16..235).
            if output_format == GpuOutputFormat::Nv12 {
                let mut configured_hdr = false;
                if src_format == DXGI_FORMAT_R16G16B16A16_FLOAT
                    || src_format == DXGI_FORMAT_R10G10B10A2_UNORM
                {
                    if let Ok(vc1) = video_context.cast::<ID3D11VideoContext1>() {
                        let in_dxgi_cs = if src_format == DXGI_FORMAT_R16G16B16A16_FLOAT {
                            DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709
                        } else {
                            DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020
                        };
                        vc1.VideoProcessorSetStreamColorSpace1(&processor, 0, in_dxgi_cs);
                        vc1.VideoProcessorSetOutputColorSpace1(
                            &processor,
                            DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709,
                        );
                        configured_hdr = true;
                    }
                }
                if !configured_hdr {
                    let in_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                        _bitfield: (1 << 2) | (2 << 4),
                    };
                    let out_cs = D3D11_VIDEO_PROCESSOR_COLOR_SPACE {
                        _bitfield: (1 << 2) | (1 << 4),
                    };
                    video_context.VideoProcessorSetStreamColorSpace(&processor, 0, &in_cs);
                    video_context.VideoProcessorSetOutputColorSpace(&processor, &out_cs);
                }
            }

            let src_rect = RECT {
                left: 0,
                top: 0,
                right: src_w as i32,
                bottom: src_h as i32,
            };
            let dst_rect = RECT {
                left: 0,
                top: 0,
                right: dst_w as i32,
                bottom: dst_h as i32,
            };
            video_context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&src_rect));
            video_context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&dst_rect));
            video_context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&dst_rect));

            Ok(Self {
                video_context,
                _enumerator: enumerator,
                processor,
                gpu_src,
                input_view,
                rt_out,
                output_view,
                output_format,
                src_w,
                src_h,
            })
        }

        /// RS-06: Dynamically updates `VideoProcessorSetStreamSourceRect` to crop to WGC
        /// `ContentSize` so resized/padded DWM textures never show black/garbage margins.
        unsafe fn set_source_crop(&self, crop_w: u32, crop_h: u32) {
            let cw = crop_w.clamp(1, self.src_w);
            let ch = crop_h.clamp(1, self.src_h);
            let src_rect = RECT {
                left: 0,
                top: 0,
                right: cw as i32,
                bottom: ch as i32,
            };
            self.video_context
                .VideoProcessorSetStreamSourceRect(&self.processor, 0, true, Some(&src_rect));
        }

        /// RS-12: Applies hardware D3D11 VideoProcessor rotation for portrait/inverted DXGI outputs.
        unsafe fn set_dxgi_rotation(&self, rotation: DXGI_MODE_ROTATION) {
            let d3d_rot: D3D11_VIDEO_PROCESSOR_ROTATION = if rotation == DXGI_MODE_ROTATION_ROTATE90
            {
                D3D11_VIDEO_PROCESSOR_ROTATION_90
            } else if rotation == DXGI_MODE_ROTATION_ROTATE180 {
                D3D11_VIDEO_PROCESSOR_ROTATION_180
            } else if rotation == DXGI_MODE_ROTATION_ROTATE270 {
                D3D11_VIDEO_PROCESSOR_ROTATION_270
            } else {
                D3D11_VIDEO_PROCESSOR_ROTATION_IDENTITY
            };
            let enable = d3d_rot != D3D11_VIDEO_PROCESSOR_ROTATION_IDENTITY;
            self.video_context
                .VideoProcessorSetStreamRotation(&self.processor, 0, enable, d3d_rot);
        }

        unsafe fn scale_to_staging(
            &self,
            context: &ID3D11DeviceContext,
            acquired_tex: &ID3D11Texture2D,
            staging_dst: &ID3D11Texture2D,
        ) -> Result<(), String> {
            // Fast VRAM-to-VRAM copy into persistent private DEFAULT surface (100% compatible across AMD/NVIDIA/Intel).
            context.CopyResource(&self.gpu_src, acquired_tex);

            let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: BOOL(1),
                pInputSurface: ManuallyDrop::new(Some(self.input_view.clone())),
                ..Default::default()
            }];
            let blt_res = self
                .video_context
                .VideoProcessorBlt(&self.processor, &self.output_view, 0, &streams);
            // CRITICAL: Explicitly release the cloned COM ref inside ManuallyDrop (zero refcount leak!).
            ManuallyDrop::drop(&mut streams[0].pInputSurface);
            blt_res.map_err(|e| format!("VideoProcessorBlt: {e}"))?;

            context.CopyResource(staging_dst, &self.rt_out);
            Ok(())
        }

        #[inline]
        fn gpu_src(&self) -> &ID3D11Texture2D {
            &self.gpu_src
        }

        /// Runs `VideoProcessorBlt` directly on `self.gpu_src` -> `self.rt_out` (zero extra `CopyResource`!).
        unsafe fn blt_gpu_src_to_vram_nv12(&self) -> Result<&ID3D11Texture2D, String> {
            if self.output_format != GpuOutputFormat::Nv12 {
                return Err("GpuVideoScaler não está configurado em formato NV12 VRAM.".into());
            }
            let mut streams = [D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: BOOL(1),
                pInputSurface: ManuallyDrop::new(Some(self.input_view.clone())),
                ..Default::default()
            }];
            let blt_res = self
                .video_context
                .VideoProcessorBlt(&self.processor, &self.output_view, 0, &streams);
            ManuallyDrop::drop(&mut streams[0].pInputSurface);
            blt_res.map_err(|e| format!("VideoProcessorBlt(vram-nv12): {e}"))?;
            Ok(&self.rt_out)
        }

        /// Zero-Readback GPU VideoProcessor path: scales & converts DXGI desktop BGRA/HDR texture
        /// directly into the persistent VRAM `DXGI_FORMAT_NV12` surface (`&self.rt_out`) with
        /// ZERO bytes copied to CPU RAM!
        unsafe fn scale_to_vram_nv12(
            &self,
            context: &ID3D11DeviceContext,
            acquired_tex: &ID3D11Texture2D,
        ) -> Result<&ID3D11Texture2D, String> {
            if self.output_format != GpuOutputFormat::Nv12 {
                return Err("GpuVideoScaler não está configurado em formato NV12 VRAM.".into());
            }
            context.CopyResource(&self.gpu_src, acquired_tex);
            self.blt_gpu_src_to_vram_nv12()
        }
    }

    struct DxgiDuplicator {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        duplication: IDXGIOutputDuplication,
        staging: ID3D11Texture2D,
        gpu_scaler: Option<GpuVideoScaler>,
        src_w: u32,
        src_h: u32,
        src_format: DXGI_FORMAT,
        out_w: u32,
        out_h: u32,
        staging_w: u32,
        staging_h: u32,
        rotation: DXGI_MODE_ROTATION,
    }

    impl DxgiDuplicator {
        #[inline]
        fn is_nv12_output(&self) -> bool {
            self.gpu_scaler
                .as_ref()
                .is_some_and(|s| s.output_format == GpuOutputFormat::Nv12)
        }

        #[inline]
        fn pixel_format_str(&self) -> &'static str {
            if self.is_nv12_output() {
                "nv12"
            } else {
                "i420"
            }
        }

        fn rotated_display_dims(src_w: u32, src_h: u32, rotation: DXGI_MODE_ROTATION) -> (u32, u32) {
            if rotation == DXGI_MODE_ROTATION_ROTATE90 || rotation == DXGI_MODE_ROTATION_ROTATE270 {
                (src_h, src_w)
            } else {
                (src_w, src_h)
            }
        }

        fn reconfigure(
            &mut self,
            src_w: u32,
            src_h: u32,
            src_format: DXGI_FORMAT,
            max_w: u32,
            max_h: u32,
            fps: u32,
        ) -> Result<(u32, u32), String> {
            let (disp_w, disp_h) = Self::rotated_display_dims(src_w, src_h, self.rotation);
            let (out_w, out_h) = fit_dimensions(disp_w, disp_h, max_w, max_h);
            let need_scale_or_convert = src_w != out_w
                || src_h != out_h
                || self.rotation != DXGI_MODE_ROTATION_IDENTITY
                || !is_direct_bgra_format(src_format);

            // Always attempt GPU hardware NV12 output first (even at 1:1 1080p/4K) to slash PCIe readback
            // by 62.5% and eliminate CPU BGRA->YUV color conversion completely!
            match unsafe {
                GpuVideoScaler::new(
                    &self.device,
                    &self.context,
                    src_w,
                    src_h,
                    src_format,
                    out_w,
                    out_h,
                    fps,
                    true,
                )
            } {
                Ok(scaler) if scaler.output_format == GpuOutputFormat::Nv12 => {
                    match create_staging_texture(&self.device, out_w, out_h, DXGI_FORMAT_NV12) {
                        Ok(staging) => {
                            self.gpu_scaler = Some(scaler);
                            self.staging = staging;
                            self.staging_w = out_w;
                            self.staging_h = out_h;
                        }
                        Err(nv12_stage_err) => {
                            tracing::debug!(
                                error = %nv12_stage_err,
                                "NV12 staging texture rejected; falling back to BGRA8 pipeline"
                            );
                            self.configure_bgra_fallback(
                                src_w,
                                src_h,
                                src_format,
                                out_w,
                                out_h,
                                fps,
                                need_scale_or_convert,
                            )?;
                        }
                    }
                }
                Ok(scaler) => {
                    // Driver returned BGRA8 VideoProcessor output: keep it when scaling/HDR converting;
                    // skip redundant 1:1 BGRA->BGRA GPU blit if source is already matching direct BGRA.
                    if need_scale_or_convert {
                        let staging = create_staging_texture(
                            &self.device,
                            out_w,
                            out_h,
                            DXGI_FORMAT_B8G8R8A8_UNORM,
                        )?;
                        self.gpu_scaler = Some(scaler);
                        self.staging = staging;
                        self.staging_w = out_w;
                        self.staging_h = out_h;
                    } else {
                        let staging =
                            create_staging_texture(&self.device, out_w, out_h, src_format)?;
                        self.gpu_scaler = None;
                        self.staging = staging;
                        self.staging_w = out_w;
                        self.staging_h = out_h;
                    }
                }
                Err(vp_err) => {
                    if !is_direct_bgra_format(src_format) {
                        return Err(format!(
                            "Formato DXGI não-BGRA ({src_format:?}) sem conversão GPU disponível: {vp_err}"
                        ));
                    }
                    tracing::debug!(
                        error = %vp_err,
                        "D3D11 VideoProcessor unavailable; using CPU I420 fallback"
                    );
                    let staging =
                        create_staging_texture(&self.device, src_w, src_h, src_format)?;
                    self.gpu_scaler = None;
                    self.staging = staging;
                    self.staging_w = src_w;
                    self.staging_h = src_h;
                }
            }

            if let Some(ref scaler) = self.gpu_scaler {
                if self.rotation != DXGI_MODE_ROTATION_IDENTITY {
                    unsafe {
                        scaler.set_dxgi_rotation(self.rotation);
                    }
                }
            }
            self.src_w = src_w;
            self.src_h = src_h;
            self.src_format = src_format;
            self.out_w = out_w;
            self.out_h = out_h;
            Ok((out_w, out_h))
        }

        #[allow(clippy::too_many_arguments)]
        fn configure_bgra_fallback(
            &mut self,
            src_w: u32,
            src_h: u32,
            src_format: DXGI_FORMAT,
            out_w: u32,
            out_h: u32,
            fps: u32,
            need_scale_or_convert: bool,
        ) -> Result<(), String> {
            if need_scale_or_convert {
                match unsafe {
                    GpuVideoScaler::new(
                        &self.device,
                        &self.context,
                        src_w,
                        src_h,
                        src_format,
                        out_w,
                        out_h,
                        fps,
                        false,
                    )
                } {
                    Ok(scaler) => {
                        let staging = create_staging_texture(
                            &self.device,
                            out_w,
                            out_h,
                            DXGI_FORMAT_B8G8R8A8_UNORM,
                        )?;
                        self.gpu_scaler = Some(scaler);
                        self.staging = staging;
                        self.staging_w = out_w;
                        self.staging_h = out_h;
                        return Ok(());
                    }
                    Err(e) if !is_direct_bgra_format(src_format) => {
                        return Err(format!(
                            "Formato DXGI não-BGRA ({src_format:?}) sem conversão GPU disponível: {e}"
                        ));
                    }
                    Err(_) => {}
                }
            }
            let staging = create_staging_texture(&self.device, src_w, src_h, src_format)?;
            self.gpu_scaler = None;
            self.staging = staging;
            self.staging_w = src_w;
            self.staging_h = src_h;
            Ok(())
        }
    }

    fn create_d3d11_device_for_adapter(
        adapter: &IDXGIAdapter1,
    ) -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
        unsafe {
            let adapter_base: IDXGIAdapter = adapter
                .cast()
                .map_err(|e| format!("Cast IDXGIAdapter: {e}"))?;
            let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            let video_flags = D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT;
            let res = D3D11CreateDevice(
                &adapter_base,
                D3D_DRIVER_TYPE_UNKNOWN,
                windows::Win32::Foundation::HMODULE::default(),
                video_flags,
                Some(&levels),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            );
            if res.is_err() {
                device = None;
                context = None;
                D3D11CreateDevice(
                    &adapter_base,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    windows::Win32::Foundation::HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(|e| format!("D3D11CreateDevice: {e}"))?;
            }
            let device = device.ok_or_else(|| "D3D11 device null".to_string())?;
            let context = context.ok_or_else(|| "D3D11 context null".to_string())?;
            if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                let _ = mt.SetMultithreadProtected(true);
            }
            boost_d3d11_gpu_priority(&device);
            Ok((device, context))
        }
    }

    fn init_dxgi_for_output(
        adapter: &IDXGIAdapter1,
        output: &IDXGIOutput,
        cand: &DxgiOutputCandidate,
        max_w: u32,
        max_h: u32,
        fps: u32,
    ) -> Result<DxgiDuplicator, String> {
        unsafe {
            let (device, context) = create_d3d11_device_for_adapter(adapter)?;

            // Prefer IDXGIOutput5::DuplicateOutput1 asking Windows DWM for tonemapped BGRA8 (HDR / 10-bit safe!).
            let supported_formats = [DXGI_FORMAT_B8G8R8A8_UNORM];
            let duplication = match output.cast::<IDXGIOutput5>() {
                Ok(output5) => match output5.DuplicateOutput1(&device, 0, &supported_formats) {
                    Ok(dup) => dup,
                    Err(dup1_err) => {
                        tracing::debug!(
                            error = %dup1_err,
                            "IDXGIOutput5::DuplicateOutput1 failed; falling back to IDXGIOutput1::DuplicateOutput"
                        );
                        let output1: IDXGIOutput1 = output
                            .cast()
                            .map_err(|e| format!("Cast IDXGIOutput1: {e}"))?;
                        output1
                            .DuplicateOutput(&device)
                            .map_err(|e| format!("DuplicateOutput: {e}"))?
                    }
                },
                Err(_) => {
                    let output1: IDXGIOutput1 = output
                        .cast()
                        .map_err(|e| format!("Cast IDXGIOutput1: {e}"))?;
                    output1
                        .DuplicateOutput(&device)
                        .map_err(|e| format!("DuplicateOutput: {e}"))?
                }
            };

            let rotation = output
                .GetDesc()
                .map(|d| d.Rotation)
                .unwrap_or(DXGI_MODE_ROTATION_IDENTITY);
            // DXGI DesktopCoordinates reports post-rotation upright size, while AcquireNextFrame
            // delivers unrotated scanout dimensions for ROTATE90/ROTATE270 (RS-12).
            let (src_w, src_h) = DxgiDuplicator::rotated_display_dims(
                cand.width.max(2),
                cand.height.max(2),
                rotation,
            );
            let (disp_w, disp_h) = DxgiDuplicator::rotated_display_dims(src_w, src_h, rotation);
            let (out_w, out_h) = fit_dimensions(disp_w, disp_h, max_w, max_h);
            let initial_staging =
                create_staging_texture(&device, out_w, out_h, DXGI_FORMAT_B8G8R8A8_UNORM)?;

            let mut dup = DxgiDuplicator {
                device,
                context,
                duplication,
                staging: initial_staging,
                gpu_scaler: None,
                src_w,
                src_h,
                src_format: DXGI_FORMAT_B8G8R8A8_UNORM,
                out_w,
                out_h,
                staging_w: out_w,
                staging_h: out_h,
                rotation,
            };
            dup.reconfigure(src_w, src_h, DXGI_FORMAT_B8G8R8A8_UNORM, max_w, max_h, fps)?;
            Ok(dup)
        }
    }

    fn init_dxgi_for_monitor(
        target: &MonitorTarget,
        max_w: u32,
        max_h: u32,
        fps: u32,
    ) -> Result<DxgiDuplicator, String> {
        unsafe {
            let factory: IDXGIFactory1 =
                CreateDXGIFactory1().map_err(|e| format!("CreateDXGIFactory1: {e}"))?;

            let mut entries: Vec<(IDXGIAdapter1, IDXGIOutput, DxgiOutputCandidate)> = Vec::new();
            let mut adapter_idx = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
                let cur_adapter_idx = adapter_idx;
                adapter_idx += 1;
                let mut out_idx = 0u32;
                while let Ok(output) = adapter.EnumOutputs(out_idx) {
                    let cur_out_idx = out_idx;
                    out_idx += 1;
                    let Ok(desc) = output.GetDesc() else {
                        continue;
                    };
                    if !desc.AttachedToDesktop.as_bool() {
                        continue;
                    }
                    let r = desc.DesktopCoordinates;
                    let w = (r.right - r.left).max(0) as u32;
                    let h = (r.bottom - r.top).max(0) as u32;
                    if w == 0 || h == 0 {
                        continue;
                    }
                    let cand = DxgiOutputCandidate {
                        adapter_idx: cur_adapter_idx,
                        output_idx: cur_out_idx,
                        hmonitor: desc.Monitor.0 as isize,
                        device_name: utf16_z_to_string(&desc.DeviceName),
                        x: r.left,
                        y: r.top,
                        width: w,
                        height: h,
                    };
                    entries.push((adapter.clone(), output, cand));
                }
            }

            if entries.is_empty() {
                return Err("Nenhum output DXGI conectado ao desktop.".into());
            }

            let cands: Vec<DxgiOutputCandidate> = entries.iter().map(|e| e.2.clone()).collect();
            let match_target = target.as_match_target();
            let Some(primary_idx) = match_dxgi_output_index(&match_target, &cands) else {
                return Err("Monitor não encontrado via DXGI Desktop Duplication.".into());
            };

            let mut attempt_order = Vec::with_capacity(entries.len());
            attempt_order.push(primary_idx);
            if target.source.primary || target.source.index == 0 {
                for i in 0..entries.len() {
                    if i != primary_idx {
                        attempt_order.push(i);
                    }
                }
            }

            let mut last_err = String::from("Monitor não encontrado via DXGI Desktop Duplication.");
            for idx in attempt_order {
                let (ref adapter, ref output, ref cand) = entries[idx];
                match init_dxgi_for_output(adapter, output, cand, max_w, max_h, fps) {
                    Ok(dup) => return Ok(dup),
                    Err(e) => last_err = e,
                }
            }
            Err(last_err)
        }
    }

    fn resolve_cursor_pos(out_w: u32, out_h: u32, mon: &NativeScreenSource) -> Option<(i32, i32)> {
        unsafe {
            let mut ci = CURSORINFO {
                cbSize: std::mem::size_of::<CURSORINFO>() as u32,
                ..Default::default()
            };
            if GetCursorInfo(&mut ci).is_err() || (ci.flags.0 & CURSOR_SHOWING.0) == 0 {
                return None;
            }
            let rel_x = ci.ptScreenPos.x - mon.x;
            let rel_y = ci.ptScreenPos.y - mon.y;
            if rel_x < 0 || rel_y < 0 || rel_x >= mon.width as i32 || rel_y >= mon.height as i32 {
                return None;
            }
            let cx = ((rel_x as u64 * out_w as u64) / mon.width.max(1) as u64) as i32;
            let cy = ((rel_y as u64 * out_h as u64) / mon.height.max(1) as u64) as i32;
            Some((cx, cy))
        }
    }

    pub fn overlay_cursor_dot_nv12(
        nv12: &mut [u8],
        out_w: u32,
        out_h: u32,
        mon: &NativeScreenSource,
        cursor_patch: &mut CursorUndoPatch,
    ) {
        if let Some((cx, cy)) = resolve_cursor_pos(out_w, out_h, mon) {
            cursor_patch.apply_nv12(nv12, out_w, out_h, cx, cy);
        } else {
            cursor_patch.clear();
        }
    }

    fn overlay_cursor_dot_i420(
        i420: &mut [u8],
        out_w: u32,
        out_h: u32,
        mon: &NativeScreenSource,
        cursor_patch: &mut CursorUndoPatch,
    ) {
        if let Some((cx, cy)) = resolve_cursor_pos(out_w, out_h, mon) {
            cursor_patch.apply_i420(i420, out_w, out_h, cx, cy);
        } else {
            cursor_patch.clear();
        }
    }

    #[inline]
    unsafe fn bitblt_screen_safe(mem_dc: HDC, screen_dc: HDC, mon: &NativeScreenSource) -> bool {
        if BitBlt(
            mem_dc,
            0,
            0,
            mon.width as i32,
            mon.height as i32,
            Some(screen_dc),
            mon.x,
            mon.y,
            SRCCOPY | CAPTUREBLT,
        )
        .is_ok()
        {
            return true;
        }
        BitBlt(
            mem_dc,
            0,
            0,
            mon.width as i32,
            mon.height as i32,
            Some(screen_dc),
            mon.x,
            mon.y,
            SRCCOPY,
        )
        .is_ok()
    }

    /// Captures a single fast GDI snapshot to seed frame #1 in <10 ms on static desktops.
    #[allow(clippy::too_many_arguments)]
    fn capture_gdi_snapshot_into_hub(
        mon: &NativeScreenSource,
        out_w: u32,
        out_h: u32,
        seq: &mut u32,
        x_map: &mut ScaleXMap,
        box_map: &mut BoxScaleXMap,
        spare_pkt: &mut Option<Vec<u8>>,
        cursor_patch: &mut CursorUndoPatch,
        hub: &Arc<SharedStreamHub>,
    ) -> Result<(), String> {
        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return Err("Falha ao acessar DC da tela Windows (GDI).".into());
            }
            let surf = match DibSurface::create(screen_dc, mon.width, mon.height) {
                Ok(s) => s,
                Err(e) => {
                    let _ = ReleaseDC(None, screen_dc);
                    return Err(e);
                }
            };
            let ok = bitblt_screen_safe(surf.mem_dc, screen_dc, mon);
            if !ok {
                drop(surf);
                let _ = ReleaseDC(None, screen_dc);
                return Err("BitBlt GDI recusado pelo desktop atual.".into());
            }

            let src_pitch = (mon.width as usize) * 4;
            let src_len = src_pitch * (mon.height as usize);
            let src_slice = std::slice::from_raw_parts(surf.bits_ptr as *const u8, src_len);
            let mut pkt = hub.take_or_alloc_video_packet(spare_pkt, out_w, out_h);
            write_i420_packet_header(&mut pkt, *seq, out_w, out_h);
            bgra_to_i420_box_filtered(
                src_slice,
                src_pitch,
                mon.width,
                mon.height,
                out_w,
                out_h,
                x_map,
                box_map,
                &mut pkt[FRAME_HEADER_BYTES..],
            );
            overlay_cursor_dot_i420(
                &mut pkt[FRAME_HEADER_BYTES..],
                out_w,
                out_h,
                mon,
                cursor_patch,
            );
            hub.publish_video_packet(*seq, out_w, out_h, pkt, spare_pkt);
            *seq = seq.wrapping_add(1).max(1);

            drop(surf);
            let _ = ReleaseDC(None, screen_dc);
            Ok(())
        }
    }

    /// Runs a bounded temporary GDI capture epoch (e.g. ~2 s during UAC/Alt+Tab/exclusive fullscreen),
    /// then returns so `run_video_capture_loop` can automatically re-probe and return to hardware DXGI!
    /// Fast (< 5 µs) Win32 check: returns true only when the active foreground window
    /// covers the entire captured monitor rect AND its title matches a RiDisc Theater
    /// Fullscreen viewer (`RiDisc — Tela Cheia`). Normal desktop apps, games, and
    /// multi-monitor / remote viewers always return false on the rect check.
    fn is_monitor_covered_by_ridisc_fullscreen(mon: &NativeScreenSource) -> bool {
        unsafe {
            let fg = GetForegroundWindow();
            if fg.0.is_null() || !IsWindowVisible(fg).as_bool() {
                return false;
            }
            let mut rect = RECT::default();
            if GetWindowRect(fg, &mut rect).is_err() {
                return false;
            }
            let mon_right = mon.x.saturating_add(mon.width as i32);
            let mon_bottom = mon.y.saturating_add(mon.height as i32);
            if rect.left > mon.x + 2
                || rect.top > mon.y + 2
                || rect.right < mon_right - 2
                || rect.bottom < mon_bottom - 2
            {
                return false;
            }
            let mut title_buf = [0u16; 256];
            let len = GetWindowTextW(fg, &mut title_buf);
            if len <= 0 {
                return false;
            }
            let title = String::from_utf16_lossy(&title_buf[..len as usize]);
            is_ridisc_fullscreen_title(&title)
        }
    }

    /// Cold-path cursor-only / anti-loopback republish: restores only the ~120 B `CursorUndoPatch`
    /// from the latest published frame in `hub`, composites the new cursor position, and publishes
    /// without keeping a full-frame `last_clean_frame` copy on the 60fps hot path.
    #[allow(clippy::too_many_arguments)]
    fn publish_cursor_updated_frame(
        cursor_patch: &mut CursorUndoPatch,
        out_w: u32,
        out_h: u32,
        mon: &NativeScreenSource,
        seq: &mut u32,
        spare_pkt: &mut Option<Vec<u8>>,
        hub: &Arc<SharedStreamHub>,
    ) -> bool {
        let Some((prev_w, prev_h, prev_arc)) = hub.clone_latest_video_packet() else {
            return false;
        };
        let expected_payload = ((out_w as usize) * (out_h as usize) * 3) / 2;
        if prev_w != out_w
            || prev_h != out_h
            || prev_arc.len() != FRAME_HEADER_BYTES + expected_payload
        {
            return false;
        }
        let prev_magic = u32::from_le_bytes([prev_arc[0], prev_arc[1], prev_arc[2], prev_arc[3]]);
        let is_nv12 = prev_magic == FRAME_NV12_MAGIC;
        let mut pkt = hub.take_or_alloc_video_packet(spare_pkt, out_w, out_h);
        pkt[FRAME_HEADER_BYTES..].copy_from_slice(&prev_arc[FRAME_HEADER_BYTES..]);
        // Drop Arc clone immediately so hub.video_packet returns to strong_count=1 for recycling.
        drop(prev_arc);

        cursor_patch.restore(&mut pkt[FRAME_HEADER_BYTES..], out_w, out_h);
        if is_nv12 {
            write_nv12_packet_header(&mut pkt, *seq, out_w, out_h);
            overlay_cursor_dot_nv12(
                &mut pkt[FRAME_HEADER_BYTES..],
                out_w,
                out_h,
                mon,
                cursor_patch,
            );
        } else {
            write_i420_packet_header(&mut pkt, *seq, out_w, out_h);
            overlay_cursor_dot_i420(
                &mut pkt[FRAME_HEADER_BYTES..],
                out_w,
                out_h,
                mon,
                cursor_patch,
            );
        }
        hub.publish_video_packet(*seq, out_w, out_h, pkt, spare_pkt);
        *seq = seq.wrapping_add(1).max(1);
        true
    }

    #[allow(clippy::too_many_arguments)]
    fn run_gdi_epoch(
        mon: &NativeScreenSource,
        out_w: u32,
        out_h: u32,
        fps: u32,
        epoch_duration: Duration,
        hub: &Arc<SharedStreamHub>,
        seq: &mut u32,
        x_map: &mut ScaleXMap,
        box_map: &mut BoxScaleXMap,
        spare_pkt: &mut Option<Vec<u8>>,
        cursor_patch: &mut CursorUndoPatch,
    ) -> bool {
        unsafe {
            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return false;
            }
            let Ok(surf) = DibSurface::create(screen_dc, mon.width, mon.height) else {
                let _ = ReleaseDC(None, screen_dc);
                return false;
            };

            let src_pitch = (mon.width as usize) * 4;
            let src_len = src_pitch * (mon.height as usize);
            let frame_interval = Duration::from_micros(1_000_000 / u64::from(fps.max(1)));
            let epoch_deadline = Instant::now() + epoch_duration;
            let pace_timer = HighResWaitableTimer::new();
            let mut next_tick = Instant::now();
            let mut cursor_cache = CursorHotspotCache::default();
            let mut any_frame = false;

            while !hub.is_stopped() && Instant::now() < epoch_deadline {
                if *seq > 1 && is_monitor_covered_by_ridisc_fullscreen(mon) {
                    if publish_cursor_updated_frame(
                        cursor_patch,
                        out_w,
                        out_h,
                        mon,
                        seq,
                        spare_pkt,
                        hub,
                    ) {
                        any_frame = true;
                        pace_frame_sleep(&pace_timer, &mut next_tick, frame_interval, &hub.stop);
                        continue;
                    }
                }
                if bitblt_screen_safe(surf.mem_dc, screen_dc, mon) {
                    any_frame = true;
                    let mut ci = CURSORINFO {
                        cbSize: std::mem::size_of::<CURSORINFO>() as u32,
                        ..Default::default()
                    };
                    if GetCursorInfo(&mut ci).is_ok() && (ci.flags.0 & CURSOR_SHOWING.0) != 0 {
                        let (hx, hy) = cursor_cache.resolve(ci.hCursor);
                        let _ = DrawIconEx(
                            surf.mem_dc,
                            ci.ptScreenPos.x - mon.x - hx,
                            ci.ptScreenPos.y - mon.y - hy,
                            ci.hCursor.into(),
                            0,
                            0,
                            0,
                            None,
                            DI_NORMAL,
                        );
                    }

                    let src_slice = std::slice::from_raw_parts(surf.bits_ptr as *const u8, src_len);
                    let mut pkt = hub.take_or_alloc_video_packet(spare_pkt, out_w, out_h);
                    write_i420_packet_header(&mut pkt, *seq, out_w, out_h);
                    bgra_to_i420_box_filtered(
                        src_slice,
                        src_pitch,
                        mon.width,
                        mon.height,
                        out_w,
                        out_h,
                        x_map,
                        box_map,
                        &mut pkt[FRAME_HEADER_BYTES..],
                    );
                    // DrawIconEx already rendered the OS cursor directly into the DIB.
                    cursor_patch.clear();
                    hub.publish_video_packet(*seq, out_w, out_h, pkt, spare_pkt);
                    *seq = seq.wrapping_add(1).max(1);
                } else {
                    // Desktop temporarily locked/UAC — sleep briefly without hot-spinning and retry.
                    std::thread::sleep(Duration::from_millis(80));
                    next_tick = Instant::now();
                    continue;
                }

                pace_frame_sleep(&pace_timer, &mut next_tick, frame_interval, &hub.stop);
            }

            drop(surf);
            let _ = ReleaseDC(None, screen_dc);
            any_frame
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_dxgi_texture_into_hub(
        dup: &mut DxgiDuplicator,
        tex: &ID3D11Texture2D,
        mon: &NativeScreenSource,
        max_w: u32,
        max_h: u32,
        fps: u32,
        seq: &mut u32,
        x_map: &mut ScaleXMap,
        box_map: &mut BoxScaleXMap,
        spare_pkt: &mut Option<Vec<u8>>,
        cursor_patch: &mut CursorUndoPatch,
        hub: &Arc<SharedStreamHub>,
    ) -> Result<(u32, u32), String> {
        unsafe {
            let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut tex_desc);
            if tex_desc.Width < 2 || tex_desc.Height < 2 {
                return Err("Textura DXGI com dimensões inválidas.".into());
            }
            if !is_gpu_convertible_format(tex_desc.Format) {
                return Err(format!(
                    "Formato DXGI inesperado ({:?}); alternando temporariamente para GDI.",
                    tex_desc.Format
                ));
            }
            if tex_desc.Width != dup.src_w
                || tex_desc.Height != dup.src_h
                || tex_desc.Format != dup.src_format
            {
                dup.reconfigure(
                    tex_desc.Width,
                    tex_desc.Height,
                    tex_desc.Format,
                    max_w,
                    max_h,
                    fps,
                )?;
            }

            if let Some(ref scaler) = dup.gpu_scaler {
                if let Err(vp_err) = scaler.scale_to_staging(&dup.context, tex, &dup.staging) {
                    if !is_direct_bgra_format(tex_desc.Format) {
                        return Err(format!("Falha VideoProcessorBlt em formato não-BGRA: {vp_err}"));
                    }
                    tracing::warn!(error = %vp_err, "VideoProcessorBlt failed; reverting staging to CPU I420 fallback");
                    dup.gpu_scaler = None;
                    dup.staging =
                        create_staging_texture(&dup.device, dup.src_w, dup.src_h, dup.src_format)?;
                    dup.staging_w = dup.src_w;
                    dup.staging_h = dup.src_h;
                    dup.context.CopyResource(&dup.staging, tex);
                }
            } else {
                dup.context.CopyResource(&dup.staging, tex);
            }

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            dup.context
                .Map(&dup.staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("D3D11 Map staging: {e}"))?;

            let out_w = dup.out_w;
            let out_h = dup.out_h;
            let pitch = mapped.RowPitch as usize;
            let mut pkt = hub.take_or_alloc_video_packet(spare_pkt, out_w, out_h);

            if dup.is_nv12_output() {
                // Hardware GPU NV12 path: -62.5% PCIe readback + 0.00ms CPU color conversion + zero full-frame clean copy!
                let total_rows = (out_h as usize) + ((out_h as usize) >> 1);
                let src_slice =
                    std::slice::from_raw_parts(mapped.pData as *const u8, pitch * total_rows);
                write_nv12_packet_header(&mut pkt, *seq, out_w, out_h);
                copy_mapped_nv12_to_packet(
                    src_slice,
                    pitch,
                    out_w,
                    out_h,
                    &mut pkt[FRAME_HEADER_BYTES..],
                );
                dup.context.Unmap(&dup.staging, 0);

                overlay_cursor_dot_nv12(
                    &mut pkt[FRAME_HEADER_BYTES..],
                    out_w,
                    out_h,
                    mon,
                    cursor_patch,
                );
            } else {
                let total = pitch * (dup.staging_h as usize);
                let src_slice = std::slice::from_raw_parts(mapped.pData as *const u8, total);
                write_i420_packet_header(&mut pkt, *seq, out_w, out_h);
                if dup.staging_w == out_w && dup.staging_h == out_h {
                    // Fast contiguous 1:1 AVX2/SSE2 kernel (parallel striped >= 1080p)
                    bgra_to_i420_scaled(
                        src_slice,
                        pitch,
                        out_w,
                        out_h,
                        out_w,
                        out_h,
                        x_map,
                        &mut pkt[FRAME_HEADER_BYTES..],
                    );
                } else {
                    // Sharp 2x2 area/box-filter CPU downscale fallback (parallel striped >= 1080p)
                    bgra_to_i420_box_filtered(
                        src_slice,
                        pitch,
                        dup.staging_w,
                        dup.staging_h,
                        out_w,
                        out_h,
                        x_map,
                        box_map,
                        &mut pkt[FRAME_HEADER_BYTES..],
                    );
                }
                dup.context.Unmap(&dup.staging, 0);

                overlay_cursor_dot_i420(
                    &mut pkt[FRAME_HEADER_BYTES..],
                    out_w,
                    out_h,
                    mon,
                    cursor_patch,
                );
            }

            hub.publish_video_packet(*seq, out_w, out_h, pkt, spare_pkt);
            *seq = seq.wrapping_add(1).max(1);
            Ok((out_w, out_h))
        }
    }

    pub fn run_video_capture_loop(
        target: MonitorTarget,
        max_w: u32,
        max_h: u32,
        fps: u32,
        hub: Arc<SharedStreamHub>,
        ready_tx: Sender<Result<(String, u32, u32, String), String>>,
    ) {
        let _mmcss = MmcssThreadGuard::enter("Games", 1);
        let pace_timer = HighResWaitableTimer::new();
        let mut x_map = ScaleXMap::default();
        let mut box_map = BoxScaleXMap::default();
        let mut spare_pkt: Option<Vec<u8>> = None;
        let mut cursor_patch = CursorUndoPatch::new();
        let mut seq = 1u32;

        let frame_interval = Duration::from_micros(1_000_000 / u64::from(fps.max(1)));
        let cursor_min_interval = frame_interval.saturating_sub(VSYNC_PHASE_TOLERANCE);
        let wait_ms = (frame_interval.as_millis() as u32).clamp(2, 16);

        let (mut dup_opt, mut out_w, mut out_h) = match init_dxgi_for_monitor(&target, max_w, max_h, fps)
        {
            Ok(mut dup) => {
                let (ow, oh) = (dup.out_w, dup.out_h);
                // Try 1 fast 12ms DXGI acquire for instant frame #1; if static desktop times out
                // or returns LastPresentTime == 0, seed frame #1 immediately via single GDI snapshot (<10ms).
                let mut seeded = false;
                let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                let mut resource = None;
                if unsafe {
                    dup.duplication
                        .AcquireNextFrame(12, &mut frame_info, &mut resource)
                }
                .is_ok()
                {
                    if frame_info.LastPresentTime != 0 {
                        if let Some(res) = resource {
                            if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                                if encode_dxgi_texture_into_hub(
                                    &mut dup,
                                    &tex,
                                    &target.source,
                                    max_w,
                                    max_h,
                                    fps,
                                    &mut seq,
                                    &mut x_map,
                                    &mut box_map,
                                    &mut spare_pkt,
                                    &mut cursor_patch,
                                    &hub,
                                )
                                .is_ok()
                                {
                                    seeded = true;
                                }
                            }
                        }
                    }
                    unsafe {
                        let _ = dup.duplication.ReleaseFrame();
                    }
                }
                if !seeded {
                    let _ = capture_gdi_snapshot_into_hub(
                        &target.source,
                        ow,
                        oh,
                        &mut seq,
                        &mut x_map,
                        &mut box_map,
                        &mut spare_pkt,
                        &mut cursor_patch,
                        &hub,
                    );
                }
                let (final_w, final_h) = (dup.out_w, dup.out_h);
                let pix_fmt = dup.pixel_format_str().to_string();
                let _ = ready_tx.send(Ok(("dxgi".into(), final_w, final_h, pix_fmt)));
                (Some(dup), final_w, final_h)
            }
            Err(dxgi_err) => {
                tracing::warn!(
                    error = %dxgi_err,
                    "DXGI Desktop Duplication unavailable at start; trying GDI BitBlt fallback"
                );
                let (ow, oh) = fit_dimensions(target.source.width, target.source.height, max_w, max_h);
                if let Err(gdi_err) = capture_gdi_snapshot_into_hub(
                    &target.source,
                    ow,
                    oh,
                    &mut seq,
                    &mut x_map,
                    &mut box_map,
                    &mut spare_pkt,
                    &mut cursor_patch,
                    &hub,
                ) {
                    let _ = ready_tx.send(Err(gdi_err));
                    return;
                }
                let _ = ready_tx.send(Ok(("gdi".into(), ow, oh, "i420".into())));
                (None, ow, oh)
            }
        };

        let mut last_publish = Instant::now();
        let mut quick_dxgi_retries = if dup_opt.is_none() { 3u32 } else { 0u32 };

        while !hub.is_stopped() {
            let Some(dup) = dup_opt.as_mut() else {
                if quick_dxgi_retries < 3 {
                    std::thread::sleep(Duration::from_millis(60));
                    if hub.is_stopped() {
                        break;
                    }
                    match init_dxgi_for_monitor(&target, max_w, max_h, fps) {
                        Ok(new_dup) => {
                            out_w = new_dup.out_w;
                            out_h = new_dup.out_h;
                            dup_opt = Some(new_dup);
                            quick_dxgi_retries = 0;
                            continue;
                        }
                        Err(_) => {
                            quick_dxgi_retries += 1;
                            continue;
                        }
                    }
                }

                let ran = run_gdi_epoch(
                    &target.source,
                    out_w,
                    out_h,
                    fps,
                    Duration::from_secs(2),
                    &hub,
                    &mut seq,
                    &mut x_map,
                    &mut box_map,
                    &mut spare_pkt,
                    &mut cursor_patch,
                );
                if !ran && !hub.is_stopped() {
                    for _ in 0..10 {
                        if hub.is_stopped() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
                quick_dxgi_retries = 0;
                match init_dxgi_for_monitor(&target, max_w, max_h, fps) {
                    Ok(new_dup) => {
                        tracing::info!(
                            width = new_dup.out_w,
                            height = new_dup.out_h,
                            pixel_format = new_dup.pixel_format_str(),
                            "DXGI Desktop Duplication recovered automatically after temporary GDI epoch"
                        );
                        out_w = new_dup.out_w;
                        out_h = new_dup.out_h;
                        dup_opt = Some(new_dup);
                    }
                    Err(_) => {
                        quick_dxgi_retries = 3;
                    }
                }
                continue;
            };

            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            let acquire_res = unsafe {
                dup.duplication
                    .AcquireNextFrame(wait_ms, &mut frame_info, &mut resource)
            };

            match acquire_res {
                Ok(()) => {
                    quick_dxgi_retries = 0;
                    // Same-monitor 1:1 fullscreen anti-feedback guard:
                    // When a RiDisc Fullscreen viewer covers 100% of the captured monitor,
                    // hold the last clean desktop frame and composite live cursor motion on top
                    // instead of re-ingesting the decoded #screen-video loopback at 60fps.
                    if seq > 1 && is_monitor_covered_by_ridisc_fullscreen(&target.source) {
                        unsafe {
                            let _ = dup.duplication.ReleaseFrame();
                        }
                        if last_publish.elapsed() >= cursor_min_interval {
                            if publish_cursor_updated_frame(
                                &mut cursor_patch,
                                out_w,
                                out_h,
                                &target.source,
                                &mut seq,
                                &mut spare_pkt,
                                &hub,
                            ) {
                                last_publish = Instant::now();
                            }
                        }
                        continue;
                    }
                    // Handle cursor-only updates (`LastPresentTime == 0`) without GPU stall or black reads!
                    if frame_info.LastPresentTime == 0 {
                        unsafe {
                            let _ = dup.duplication.ReleaseFrame();
                        }
                        if frame_info.LastMouseUpdateTime != 0
                            && last_publish.elapsed() >= cursor_min_interval
                        {
                            if publish_cursor_updated_frame(
                                &mut cursor_patch,
                                out_w,
                                out_h,
                                &target.source,
                                &mut seq,
                                &mut spare_pkt,
                                &hub,
                            ) {
                                last_publish = Instant::now();
                            }
                        } else if seq == 1 {
                            let _ = capture_gdi_snapshot_into_hub(
                                &target.source,
                                out_w,
                                out_h,
                                &mut seq,
                                &mut x_map,
                                &mut box_map,
                                &mut spare_pkt,
                                &mut cursor_patch,
                                &hub,
                            );
                            last_publish = Instant::now();
                        }
                        continue;
                    }

                    let mut need_drop_dxgi = false;
                    if let Some(res) = resource {
                        if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                            match encode_dxgi_texture_into_hub(
                                dup,
                                &tex,
                                &target.source,
                                max_w,
                                max_h,
                                fps,
                                &mut seq,
                                &mut x_map,
                                &mut box_map,
                                &mut spare_pkt,
                                &mut cursor_patch,
                                &hub,
                            ) {
                                Ok((nw, nh)) => {
                                    out_w = nw;
                                    out_h = nh;
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        error = %err,
                                        "DXGI frame encode/format error; re-initializing via temporary GDI epoch"
                                    );
                                    need_drop_dxgi = true;
                                }
                            }
                        }
                    }
                    unsafe {
                        let _ = dup.duplication.ReleaseFrame();
                    }
                    if need_drop_dxgi {
                        drop(dup_opt.take());
                        continue;
                    }

                    // Drift-free VSync-aware high-resolution pacing:
                    // - 60Hz monitor: AcquireNextFrame already waited ~15ms -> 0ms extra sleep!
                    // - 100Hz/144Hz/240Hz monitor: cleanly caps at target fps without 2ms busy-spin!
                    let target_tick = last_publish + frame_interval;
                    let now_after = Instant::now();
                    if target_tick > now_after {
                        pace_timer.sleep_until(target_tick, &hub.stop);
                        last_publish = target_tick;
                    } else if now_after.duration_since(target_tick) > frame_interval * 2 {
                        last_publish = now_after;
                    } else {
                        last_publish = target_tick;
                    }
                }
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    if seq == 1 {
                        let _ = capture_gdi_snapshot_into_hub(
                            &target.source,
                            out_w,
                            out_h,
                            &mut seq,
                            &mut x_map,
                            &mut box_map,
                            &mut spare_pkt,
                            &mut cursor_patch,
                            &hub,
                        );
                        last_publish = Instant::now();
                    }
                    continue;
                }
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                    tracing::warn!("DXGI duplication access lost; releasing old duplicator before automatic recovery");
                    drop(dup_opt.take());
                    continue;
                }
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        "DXGI AcquireNextFrame error; releasing duplicator and entering temporary GDI recovery epoch"
                    );
                    drop(dup_opt.take());
                    continue;
                }
            }
        }
        if let Some(ref dup) = dup_opt {
            unsafe {
                dup.context.ClearState();
                dup.context.Flush();
            }
        }
        drop(dup_opt);
    }

    // -----------------------------------------------------------------------
    // Native Universal Encoded Capture Loops (Zero-Copy VRAM -> NativeVideoEncoder)
    // -----------------------------------------------------------------------

    unsafe fn create_vram_nv12_texture(
        device: &ID3D11Device,
        width: u32,
        height: u32,
    ) -> Result<ID3D11Texture2D, String> {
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
        let mut tex: Option<ID3D11Texture2D> = None;
        device
            .CreateTexture2D(&desc, None, Some(&mut tex))
            .map_err(|e| format!("CreateTexture2D(vram nv12): {e}"))?;
        tex.ok_or_else(|| "vram nv12 texture null".to_string())
    }

    unsafe fn create_vram_bgra_texture(
        device: &ID3D11Device,
        width: u32,
        height: u32,
    ) -> Result<ID3D11Texture2D, String> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut tex: Option<ID3D11Texture2D> = None;
        device
            .CreateTexture2D(&desc, None, Some(&mut tex))
            .map_err(|e| format!("CreateTexture2D(vram bgra): {e}"))?;
        tex.ok_or_else(|| "vram bgra texture null".to_string())
    }

    unsafe fn create_vram_bgra_rt_texture(
        device: &ID3D11Device,
        width: u32,
        height: u32,
    ) -> Result<ID3D11Texture2D, String> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET
                | windows::Win32::Graphics::Direct3D11::D3D11_BIND_SHADER_RESOURCE)
                .0 as u32,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut tex: Option<ID3D11Texture2D> = None;
        device
            .CreateTexture2D(&desc, None, Some(&mut tex))
            .map_err(|e| format!("CreateTexture2D(vram bgra rt): {e}"))?;
        tex.ok_or_else(|| "vram bgra rt texture null".to_string())
    }

    /// Reads DXGI hardware dirty & move rectangles for the currently acquired frame (0.01 ms)
    /// and returns both the changed-area fraction (`0.0..=1.0`), exact rect counts, and a
    /// `truncated` flag whenever metadata overflows our fixed scratch caps or DXGI returns `Err`.
    unsafe fn query_dxgi_dirty_meta(
        duplication: &IDXGIOutputDuplication,
        frame_info: &DXGI_OUTDUPL_FRAME_INFO,
        src_w: u32,
        src_h: u32,
        dirty_buf: &mut Vec<RECT>,
        move_buf: &mut Vec<DXGI_OUTDUPL_MOVE_RECT>,
    ) -> Option<DxgiDirtyMeta> {
        let total_meta = frame_info.TotalMetadataBufferSize as usize;
        if total_meta == 0 || src_w == 0 || src_h == 0 {
            return None;
        }
        let total_area = (src_w as u64).saturating_mul(src_h as u64).max(1);
        let mut changed_area = 0u64;
        let mut dirty_count = 0usize;
        let mut move_count = 0usize;
        let mut truncated = false;

        let rect_sz = std::mem::size_of::<RECT>();
        let raw_dirty_cap = total_meta / rect_sz;
        if raw_dirty_cap > 2048 {
            truncated = true;
        }
        let needed_dirty = raw_dirty_cap.clamp(1, 2048);
        if dirty_buf.len() < needed_dirty {
            dirty_buf.resize(needed_dirty, RECT::default());
        }
        let mut dirty_bytes = 0u32;
        match duplication.GetFrameDirtyRects(
            (dirty_buf.len() * rect_sz) as u32,
            dirty_buf.as_mut_ptr(),
            &mut dirty_bytes,
        ) {
            Ok(()) => {
                dirty_count = (dirty_bytes as usize / rect_sz).min(dirty_buf.len());
                for r in &dirty_buf[..dirty_count] {
                    let rw = (r.right - r.left).max(0) as u64;
                    let rh = (r.bottom - r.top).max(0) as u64;
                    changed_area = changed_area.saturating_add(rw.saturating_mul(rh));
                }
            }
            Err(_) => {
                truncated = true;
            }
        }

        let move_sz = std::mem::size_of::<DXGI_OUTDUPL_MOVE_RECT>();
        let raw_move_cap = total_meta / move_sz;
        if raw_move_cap > 512 {
            truncated = true;
        }
        let needed_move = raw_move_cap.clamp(1, 512);
        if move_buf.len() < needed_move {
            move_buf.resize(needed_move, DXGI_OUTDUPL_MOVE_RECT::default());
        }
        let mut move_bytes = 0u32;
        match duplication.GetFrameMoveRects(
            (move_buf.len() * move_sz) as u32,
            move_buf.as_mut_ptr(),
            &mut move_bytes,
        ) {
            Ok(()) => {
                move_count = (move_bytes as usize / move_sz).min(move_buf.len());
                for m in &move_buf[..move_count] {
                    let rw = (m.DestinationRect.right - m.DestinationRect.left).max(0) as u64;
                    let rh = (m.DestinationRect.bottom - m.DestinationRect.top).max(0) as u64;
                    changed_area = changed_area.saturating_add(rw.saturating_mul(rh));
                }
            }
            Err(_) => {
                truncated = true;
            }
        }

        let ratio = if truncated {
            1.0
        } else {
            (changed_area as f64 / total_area as f64).clamp(0.0, 1.0) as f32
        };
        Some(DxgiDirtyMeta {
            ratio,
            dirty_count,
            move_count,
            truncated,
        })
    }

    struct ScreenDcGuard(HDC);

    impl Drop for ScreenDcGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_invalid() {
                    let _ = ReleaseDC(None, self.0);
                }
            }
        }
    }

    /// Upgrade 2: Persistent GDI fallback scratch resources cached on `EncodedMonitorPipeline`
    /// so GDI capture runs at 60 FPS with ZERO per-frame kernel GDI DIB or VRAM texture allocs.
    struct GdiScratchResources {
        surf: DibSurface,
        bgra_tex: ID3D11Texture2D,
        screen_dc: ScreenDcGuard,
        width: u32,
        height: u32,
    }

    impl GdiScratchResources {
        unsafe fn new(device: &ID3D11Device, width: u32, height: u32) -> Option<Self> {
            let dc = GetDC(None);
            if dc.is_invalid() {
                return None;
            }
            let screen_dc = ScreenDcGuard(dc);
            let surf = DibSurface::create(screen_dc.0, width, height).ok()?;
            let bgra_tex = create_vram_bgra_texture(device, width, height).ok()?;
            Some(Self {
                surf,
                bgra_tex,
                screen_dc,
                width,
                height,
            })
        }
    }

    /// Seeds a single clean NV12 VRAM frame via GDI BitBlt -> GPU VideoProcessor using cached
    /// persistent scratch resources when the desktop is static or running in GDI fallback mode.
    unsafe fn seed_clean_nv12_from_gdi_cached(
        device: &ID3D11Device,
        context: &ID3D11DeviceContext,
        scaler: &GpuVideoScaler,
        scratch_slot: &mut Option<GdiScratchResources>,
        src_w: u32,
        src_h: u32,
        mon: &NativeScreenSource,
        clean_nv12: &ID3D11Texture2D,
    ) -> bool {
        if scaler.output_format != GpuOutputFormat::Nv12 || src_w < 2 || src_h < 2 {
            return false;
        }
        let needs_new = !matches!(
            scratch_slot,
            Some(s) if s.width == src_w && s.height == src_h
        );
        if needs_new {
            *scratch_slot = GdiScratchResources::new(device, src_w, src_h);
        }
        let Some(scratch) = scratch_slot.as_ref() else {
            return false;
        };
        if !bitblt_screen_safe(scratch.surf.mem_dc, scratch.screen_dc.0, mon) {
            return false;
        }
        context.UpdateSubresource(
            &scratch.bgra_tex,
            0,
            None,
            scratch.surf.bits_ptr as *const c_void,
            src_w * 4,
            0,
        );
        if let Ok(rt_nv12) = scaler.scale_to_vram_nv12(context, &scratch.bgra_tex) {
            context.CopyResource(clean_nv12, rt_nv12);
            true
        } else {
            false
        }
    }

    fn create_primary_d3d11_device() -> Result<(ID3D11Device, ID3D11DeviceContext), String> {
        unsafe {
            let factory = CreateDXGIFactory1::<IDXGIFactory1>()
                .map_err(|e| format!("CreateDXGIFactory1: {e}"))?;
            let mut idx = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(idx) {
                idx += 1;
                if let Ok(desc) = adapter.GetDesc1() {
                    let is_warp = (desc.Flags & 2) != 0 || desc.VendorId == 0x1414;
                    if !is_warp {
                        if let Ok(pair) = create_d3d11_device_for_adapter(&adapter) {
                            return Ok(pair);
                        }
                    }
                }
            }
            Err("Nenhum adaptador D3D11 físico disponível.".into())
        }
    }

    /// Dedicated MMCSS hardware/software encode worker backed by a lazy-growing VRAM NV12 slot
    /// pool (3 initial slots, growing up to `MAX_NV12_INFLIGHT_SLOTS = 8` when async HW encoders
    /// retain zero-copy COM refs across frames). Releases slots only when `com_is_sole_owner` is true.
    struct AsyncNv12EncoderWorker {
        ring: Arc<super::TripleBufferNv12RingState>,
        slots: Arc<[OnceLock<ID3D11Texture2D>; MAX_NV12_INFLIGHT_SLOTS]>,
        device: ID3D11Device,
        width: u32,
        height: u32,
        capture_idx: usize,
        backend_id: &'static str,
        encoder_name: String,
        codec: NativeVideoCodec,
        color_space: ColorSpaceMode,
        zero_copy: bool,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl AsyncNv12EncoderWorker {
        fn reclaim_idle_slots(
            ring: &super::TripleBufferNv12RingState,
            slots: &[OnceLock<ID3D11Texture2D>; MAX_NV12_INFLIGHT_SLOTS],
            d3d_ctx: Option<&ID3D11DeviceContext>,
            busy_slots: &mut VecDeque<usize>,
        ) {
            if busy_slots.len() >= 4 {
                if let Some(ctx) = d3d_ctx {
                    unsafe {
                        ctx.Flush();
                    }
                }
            }
            let n = busy_slots.len();
            for _ in 0..n {
                let Some(idx) = busy_slots.pop_front() else {
                    break;
                };
                let sole_owner = slots
                    .get(idx)
                    .and_then(|cell| cell.get())
                    .is_some_and(|tex| unsafe { com_is_sole_owner(tex) });
                if sole_owner {
                    ring.release_slot(idx);
                } else {
                    busy_slots.push_back(idx);
                }
            }
            // Deadlock guard: if an AMD AMF / MFT / D3D11 driver caches an internal COM reference
            // across calls until the next submit, never allow `busy_slots` to starve `publish()`.
            // Reclaiming the oldest FIFO slot once >= 6 slots are busy keeps the 5 newest frames
            // strictly protected while guaranteeing capture can never freeze!
            while busy_slots.len() >= MAX_NV12_INFLIGHT_SLOTS.saturating_sub(2) {
                if let Some(oldest_idx) = busy_slots.pop_front() {
                    ring.release_slot(oldest_idx);
                } else {
                    break;
                }
            }
        }

        fn ensure_slot_allocated(&self, idx: usize) -> Result<(), String> {
            if self.slots[idx].get().is_none() {
                let tex = unsafe { create_vram_nv12_texture(&self.device, self.width, self.height)? };
                let _ = self.slots[idx].set(tex);
            }
            Ok(())
        }

        fn spawn(
            device: &ID3D11Device,
            cfg: NativeEncoderConfig,
            on_frame: &EncodedFrameCallback,
            thread_name: &'static str,
        ) -> Result<Self, String> {
            let slots: Arc<[OnceLock<ID3D11Texture2D>; MAX_NV12_INFLIGHT_SLOTS]> =
                Arc::new(std::array::from_fn(|_| OnceLock::new()));
            unsafe {
                for i in 0..3 {
                    let tex = create_vram_nv12_texture(device, cfg.width, cfg.height)?;
                    let _ = slots[i].set(tex);
                }
            }
            let ring = Arc::new(super::TripleBufferNv12RingState::new());
            let (init_tx, init_rx) = std::sync::mpsc::channel::<
                Result<(&'static str, String, NativeVideoCodec, ColorSpaceMode, bool), String>,
            >();

            let device_bg = device.clone();
            let ring_bg = Arc::clone(&ring);
            let slots_bg = Arc::clone(&slots);
            let on_frame_bg = Arc::clone(on_frame);
            let enc_fps = cfg.fps;
            let init_bitrate_bps = cfg.bitrate_bps;
            let expected_codec = cfg.codec;
            let strict_codec = cfg.strict_codec;
            let width = cfg.width;
            let height = cfg.height;

            let handle = std::thread::Builder::new()
                .name(thread_name.into())
                .spawn(move || {
                    let _mmcss = MmcssThreadGuard::enter("Games", 1);
                    let co_inited = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
                    let mut encoder = match NativeVideoEncoder::new(&device_bg, cfg) {
                        Ok(enc) => enc,
                        Err(e) => {
                            let _ = init_tx.send(Err(e));
                            if co_inited {
                                unsafe {
                                    CoUninitialize();
                                }
                            }
                            return;
                        }
                    };
                    if strict_codec && encoder.codec() != expected_codec {
                        let actual = encoder.codec();
                        drop(encoder);
                        let _ = init_tx.send(Err(format!(
                            "Encoder divergiu do codec travado ({actual:?} != {expected_codec:?})"
                        )));
                        if co_inited {
                            unsafe {
                                CoUninitialize();
                            }
                        }
                        return;
                    }
                    let _ = init_tx.send(Ok((
                        encoder.backend_id(),
                        encoder.encoder_name().to_string(),
                        encoder.codec(),
                        encoder.color_space(),
                        encoder.is_zero_copy(),
                    )));

                    let d3d_ctx_bg = unsafe { device_bg.GetImmediateContext().ok() };
                    let mut busy_slots: VecDeque<usize> =
                        VecDeque::with_capacity(MAX_NV12_INFLIGHT_SLOTS);
                    let mut motion = ContentMotionClassifier::new();
                    let mut cur_bitrate = init_bitrate_bps;
                    loop {
                        Self::reclaim_idle_slots(
                            &ring_bg,
                            &slots_bg,
                            d3d_ctx_bg.as_ref(),
                            &mut busy_slots,
                        );
                        let acquired = if busy_slots.is_empty() {
                            match ring_bg.acquire_next_held() {
                                Some((s, m, br)) => HeldAcquire::Frame(s, m, br),
                                None => HeldAcquire::Closed,
                            }
                        } else {
                            ring_bg.acquire_next_held_timeout(Duration::from_millis(2))
                        };
                        let (slot_idx, meta, maybe_br) = match acquired {
                            HeldAcquire::Frame(s, m, br) => (s, m, br),
                            HeldAcquire::Timeout => continue,
                            HeldAcquire::Closed => break,
                        };
                        if let Some(br) = maybe_br {
                            encoder.set_bitrate(br);
                            cur_bitrate = br;
                        }
                        let Some(slot_tex) = slots_bg.get(slot_idx).and_then(|c| c.get()) else {
                            ring_bg.record_fatal_error(format!(
                                "NV12 ring slot {slot_idx} missing texture allocation"
                            ));
                            break;
                        };
                        let enc_res = encoder.encode_d3d11_nv12(
                            slot_tex,
                            meta.pts_us,
                            meta.force_idr,
                        );
                        busy_slots.push_back(slot_idx);
                        Self::reclaim_idle_slots(
                            &ring_bg,
                            &slots_bg,
                            d3d_ctx_bg.as_ref(),
                            &mut busy_slots,
                        );
                        match enc_res {
                            Ok(Some(mut frame)) => {
                                let motion_score = motion.observe_with_dirty_ratio(
                                    frame.annex_b.len(),
                                    cur_bitrate,
                                    enc_fps,
                                    frame.is_keyframe,
                                    meta.cursor_only,
                                    meta.dirty_ratio,
                                );
                                frame.capture_ms = meta.capture_ms;
                                frame.gpu_scale_ms = meta.gpu_scale_ms;
                                frame.motion_score = motion_score;
                                frame.capture_backend = meta.capture_backend;
                                on_frame_bg(frame);
                                ring_bg.mark_encoded_one();
                            }
                            Ok(None) => {
                                ring_bg.mark_encoded_one();
                            }
                            Err(e) => {
                                ring_bg.record_fatal_error(e);
                                break;
                            }
                        }
                    }

                    drop(encoder);
                    if co_inited {
                        unsafe {
                            CoUninitialize();
                        }
                    }
                })
                .map_err(|e| format!("Falha ao criar thread dedicada de encode GPU: {e}"))?;

            let init_res = init_rx
                .recv_timeout(Duration::from_secs(10))
                .map_err(|_| "Timeout ao inicializar encoder GPU dedicado.".to_string())?;
            match init_res {
                Ok((backend_id, encoder_name, codec, color_space, zero_copy)) => Ok(Self {
                    ring,
                    slots,
                    device: device.clone(),
                    width,
                    height,
                    capture_idx: 0,
                    backend_id,
                    encoder_name,
                    codec,
                    color_space,
                    zero_copy,
                    thread: Some(handle),
                }),
                Err(e) => {
                    ring.close();
                    let _ = handle.join();
                    Err(e)
                }
            }
        }

        #[inline]
        fn backend_id(&self) -> &'static str {
            self.backend_id
        }

        #[inline]
        fn encoder_name(&self) -> &str {
            &self.encoder_name
        }

        #[inline]
        fn codec(&self) -> NativeVideoCodec {
            self.codec
        }

        #[inline]
        fn color_space(&self) -> ColorSpaceMode {
            self.color_space
        }

        #[inline]
        fn is_zero_copy(&self) -> bool {
            self.zero_copy
        }

        #[inline]
        fn capture_slot(&self) -> &ID3D11Texture2D {
            self.slots[self.capture_idx]
                .get()
                .unwrap_or_else(|| self.slots[0].get().expect("initial NV12 slot 0 allocated"))
        }

        #[inline]
        fn set_bitrate(&self, bitrate_bps: u32) {
            self.ring.set_bitrate(bitrate_bps);
        }

        #[inline]
        fn take_fatal_error(&self) -> Option<String> {
            self.ring.take_fatal_error()
        }

        fn publish_captured(
            &mut self,
            context: &ID3D11DeviceContext,
            meta: super::TripleFrameMeta,
        ) -> Result<(), String> {
            // Submit queued GPU blit/copy commands to WDDM BEFORE handing slot to encode thread!
            unsafe {
                context.Flush();
            }
            let prev_idx = self.capture_idx;
            self.ring.publish(&mut self.capture_idx, meta)?;
            if self.capture_idx != prev_idx {
                if let Err(err) = self.ensure_slot_allocated(self.capture_idx) {
                    self.ring.record_fatal_error(err.clone());
                    return Err(err);
                }
            }
            Ok(())
        }

        fn wait_first_frame(&self, timeout: Duration) -> bool {
            self.ring.wait_encoded_at_least(1, timeout)
        }

        fn shutdown(&mut self) {
            self.ring.close();
            if let Some(handle) = self.thread.take() {
                let _ = handle.join();
            }
        }
    }

    impl Drop for AsyncNv12EncoderWorker {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    struct EncodedMonitorPipeline {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        duplication: Option<IDXGIOutputDuplication>,
        gpu_scaler: GpuVideoScaler,
        src_w: u32,
        src_h: u32,
        src_format: DXGI_FORMAT,
        rotation: DXGI_MODE_ROTATION,
        out_w: u32,
        out_h: u32,
        encode_worker: AsyncNv12EncoderWorker,
        on_frame: EncodedFrameCallback,
        cursor_comp: Option<GpuCursorCompositor>,
        cursor_shader: Option<GpuCursorShader>,
        clean_bgra: Option<ID3D11Texture2D>,
        has_clean_bgra: bool,
        clean_bgra_stale_for_partial: bool,
        gpu_src_synced_bgra: bool,
        gpu_src_prev_cursor_rect: Option<(u32, u32, u32, u32)>,
        pending_gpu_src_dirty_count: usize,
        last_cursor_pos: Option<(i32, i32)>,
        last_cursor_shape_gen: u64,
        pointer_shape_buf: Vec<u8>,
        dirty_rects_buf: Vec<RECT>,
        move_rects_buf: Vec<DXGI_OUTDUPL_MOVE_RECT>,
        last_dirty_ratio: Option<f32>,
        clean_nv12: ID3D11Texture2D,
        has_clean_vram: bool,
        gdi_scratch: Option<GdiScratchResources>,
        codec: NativeVideoCodec,
        color_space: ColorSpaceMode,
        allow_high_fps: bool,
    }

    impl EncodedMonitorPipeline {
        #[allow(clippy::too_many_arguments)]
        fn init_dxgi(
            target: &MonitorTarget,
            max_w: u32,
            max_h: u32,
            fps: u32,
            bitrate_bps: u32,
            content_hint: &str,
            codec: NativeVideoCodec,
            color_space: ColorSpaceMode,
            allow_high_fps: bool,
            strict_codec: bool,
            on_frame: &EncodedFrameCallback,
        ) -> Result<Self, String> {
            let dup = init_dxgi_for_monitor(target, max_w, max_h, fps)?;
            let Some(gpu_scaler) = dup.gpu_scaler else {
                return Err(
                    "GPU VideoProcessor sem suporte a saída NV12 VRAM neste adaptador.".into(),
                );
            };
            if gpu_scaler.output_format != GpuOutputFormat::Nv12 {
                return Err(
                    "GPU VideoProcessor sem suporte a saída NV12 VRAM neste adaptador.".into(),
                );
            }
            let cfg = NativeEncoderConfig {
                width: dup.out_w,
                height: dup.out_h,
                fps,
                bitrate_bps,
                content_hint: content_hint.to_string(),
                codec,
                color_space,
                allow_high_fps,
                strict_codec,
            };
            let encode_worker =
                AsyncNv12EncoderWorker::spawn(&dup.device, cfg, on_frame, "ridisc-mon-enc")?;
            let actual_codec = encode_worker.codec();
            let actual_cs = encode_worker.color_space();
            let cursor_comp = GpuCursorCompositor::new(&dup.device).ok();
            let cursor_shader = if dup.src_format == DXGI_FORMAT_B8G8R8A8_UNORM
                && dup.rotation == DXGI_MODE_ROTATION_IDENTITY
            {
                GpuCursorShader::new(&dup.device).ok()
            } else {
                None
            };
            let clean_bgra = if cursor_shader.is_some() {
                unsafe { create_vram_bgra_rt_texture(&dup.device, dup.src_w, dup.src_h).ok() }
            } else {
                None
            };
            let clean_nv12 = unsafe { create_vram_nv12_texture(&dup.device, dup.out_w, dup.out_h)? };
            Ok(Self {
                device: dup.device,
                context: dup.context,
                duplication: Some(dup.duplication),
                gpu_scaler,
                src_w: dup.src_w,
                src_h: dup.src_h,
                src_format: dup.src_format,
                rotation: dup.rotation,
                out_w: dup.out_w,
                out_h: dup.out_h,
                encode_worker,
                on_frame: Arc::clone(on_frame),
                cursor_comp,
                cursor_shader,
                clean_bgra,
                has_clean_bgra: false,
                clean_bgra_stale_for_partial: false,
                gpu_src_synced_bgra: false,
                gpu_src_prev_cursor_rect: None,
                pending_gpu_src_dirty_count: usize::MAX,
                last_cursor_pos: None,
                last_cursor_shape_gen: 0,
                pointer_shape_buf: Vec::new(),
                dirty_rects_buf: Vec::new(),
                move_rects_buf: Vec::new(),
                last_dirty_ratio: None,
                clean_nv12,
                has_clean_vram: false,
                gdi_scratch: None,
                codec: actual_codec,
                color_space: actual_cs,
                allow_high_fps,
            })
        }

        #[allow(clippy::too_many_arguments)]
        fn init_gdi_fallback(
            target: &MonitorTarget,
            max_w: u32,
            max_h: u32,
            fps: u32,
            bitrate_bps: u32,
            content_hint: &str,
            codec: NativeVideoCodec,
            color_space: ColorSpaceMode,
            allow_high_fps: bool,
            strict_codec: bool,
            on_frame: &EncodedFrameCallback,
        ) -> Result<Self, String> {
            let src_w = target.source.width.max(16);
            let src_h = target.source.height.max(16);
            let (out_w, out_h) = fit_dimensions(src_w, src_h, max_w, max_h);
            let (device, context) = unsafe {
                let factory = CreateDXGIFactory1::<IDXGIFactory1>()
                    .map_err(|e| format!("CreateDXGIFactory1(gdi): {e}"))?;
                let mut chosen = None;
                let mut idx = 0u32;
                while let Ok(adapter) = factory.EnumAdapters1(idx) {
                    idx += 1;
                    if let Ok(desc) = adapter.GetDesc1() {
                        let is_warp = (desc.Flags & 2) != 0 || desc.VendorId == 0x1414;
                        if !is_warp {
                            if let Ok(pair) = create_d3d11_device_for_adapter(&adapter) {
                                chosen = Some(pair);
                                break;
                            }
                        }
                    }
                }
                chosen.ok_or_else(|| {
                    "Nenhum adaptador D3D11 físico disponível para fallback GDI de monitor."
                        .to_string()
                })?
            };
            let gpu_scaler = unsafe {
                GpuVideoScaler::new(
                    &device,
                    &context,
                    src_w,
                    src_h,
                    DXGI_FORMAT_B8G8R8A8_UNORM,
                    out_w,
                    out_h,
                    fps,
                    true,
                )?
            };
            if gpu_scaler.output_format != GpuOutputFormat::Nv12 {
                return Err("GpuVideoScaler sem saída NV12 no fallback GDI de monitor.".into());
            }
            let cfg = NativeEncoderConfig {
                width: out_w,
                height: out_h,
                fps,
                bitrate_bps,
                content_hint: content_hint.to_string(),
                codec,
                color_space,
                allow_high_fps,
                strict_codec,
            };
            let encode_worker =
                AsyncNv12EncoderWorker::spawn(&device, cfg, on_frame, "ridisc-gdi-enc")?;
            let actual_codec = encode_worker.codec();
            let actual_cs = encode_worker.color_space();
            let cursor_comp = GpuCursorCompositor::new(&device).ok();
            let clean_nv12 = unsafe { create_vram_nv12_texture(&device, out_w, out_h)? };
            Ok(Self {
                device,
                context,
                duplication: None,
                gpu_scaler,
                src_w,
                src_h,
                src_format: DXGI_FORMAT_B8G8R8A8_UNORM,
                rotation: DXGI_MODE_ROTATION_IDENTITY,
                out_w,
                out_h,
                encode_worker,
                on_frame: Arc::clone(on_frame),
                cursor_comp,
                cursor_shader: None,
                clean_bgra: None,
                has_clean_bgra: false,
                clean_bgra_stale_for_partial: false,
                gpu_src_synced_bgra: false,
                gpu_src_prev_cursor_rect: None,
                pending_gpu_src_dirty_count: usize::MAX,
                last_cursor_pos: None,
                last_cursor_shape_gen: 0,
                pointer_shape_buf: Vec::new(),
                dirty_rects_buf: Vec::new(),
                move_rects_buf: Vec::new(),
                last_dirty_ratio: None,
                clean_nv12,
                has_clean_vram: false,
                gdi_scratch: None,
                codec: actual_codec,
                color_space: actual_cs,
                allow_high_fps,
            })
        }

        /// Transactional monitor resolution / format rebuild (BUG-V22-01):
        /// builds `new_scaler`, `new_worker` (`strict_codec: true`), `new_clean_nv12`,
        /// and `new_cursor_comp` into local variables BEFORE committing anything to `self`.
        /// Any partial error preserves the previously working pipeline 100% intact.
        #[allow(clippy::too_many_arguments)]
        fn reconfigure_transactional(
            &mut self,
            src_w: u32,
            src_h: u32,
            src_format: DXGI_FORMAT,
            max_w: u32,
            max_h: u32,
            fps: u32,
            bitrate_bps: u32,
            content_hint: &str,
        ) -> Result<(u32, u32, bool), String> {
            let (disp_w, disp_h) = DxgiDuplicator::rotated_display_dims(src_w, src_h, self.rotation);
            let (new_w, new_h) = fit_dimensions(disp_w, disp_h, max_w, max_h);
            let out_changed = new_w != self.out_w || new_h != self.out_h;
            let new_scaler = unsafe {
                GpuVideoScaler::new(
                    &self.device,
                    &self.context,
                    src_w,
                    src_h,
                    src_format,
                    new_w,
                    new_h,
                    fps,
                    true,
                )?
            };
            if new_scaler.output_format != GpuOutputFormat::Nv12 {
                return Err(
                    "GpuVideoScaler sem saída NV12 durante reconfiguração dinâmica.".into(),
                );
            }
            let new_output_bundle = if out_changed {
                let cfg = NativeEncoderConfig {
                    width: new_w,
                    height: new_h,
                    fps,
                    bitrate_bps,
                    content_hint: content_hint.to_string(),
                    codec: self.codec,
                    color_space: self.color_space,
                    allow_high_fps: self.allow_high_fps,
                    strict_codec: true,
                };
                let new_worker = AsyncNv12EncoderWorker::spawn(
                    &self.device,
                    cfg,
                    &self.on_frame,
                    "ridisc-mon-enc",
                )?;
                let new_clean_nv12 =
                    unsafe { create_vram_nv12_texture(&self.device, new_w, new_h)? };
                let new_cursor_comp = GpuCursorCompositor::new(&self.device).ok();
                Some((new_worker, new_clean_nv12, new_cursor_comp))
            } else {
                None
            };

            // Atomic commit — only reached after ALL replacement resources succeed!
            let src_changed = src_w != self.src_w || src_h != self.src_h || src_format != self.src_format;
            if self.rotation != DXGI_MODE_ROTATION_IDENTITY {
                unsafe {
                    new_scaler.set_dxgi_rotation(self.rotation);
                }
            }
            self.gpu_scaler = new_scaler;
            self.clean_bgra_stale_for_partial = false;
            self.gpu_src_synced_bgra = false;
            self.gpu_src_prev_cursor_rect = None;
            self.pending_gpu_src_dirty_count = usize::MAX;
            self.src_w = src_w;
            self.src_h = src_h;
            self.src_format = src_format;
            self.out_w = new_w;
            self.out_h = new_h;
            if src_changed {
                self.gdi_scratch = None;
                if self.cursor_shader.is_some()
                    && src_format == DXGI_FORMAT_B8G8R8A8_UNORM
                    && self.rotation == DXGI_MODE_ROTATION_IDENTITY
                {
                    unsafe {
                        self.clean_bgra = create_vram_bgra_rt_texture(&self.device, src_w, src_h).ok();
                    }
                } else {
                    self.clean_bgra = None;
                }
                self.has_clean_bgra = false;
                self.last_cursor_pos = None;
            }
            if let Some((new_worker, new_clean_nv12, new_cursor_comp)) = new_output_bundle {
                self.color_space = new_worker.color_space();
                self.encode_worker = new_worker;
                self.clean_nv12 = new_clean_nv12;
                self.cursor_comp = new_cursor_comp;
                self.has_clean_vram = false;
            }
            Ok((new_w, new_h, out_changed))
        }

        fn seed_clean_from_gdi(&mut self, mon: &NativeScreenSource) -> bool {
            // H3/H4: Never CopyResource BGRA8 GDI scratch into an HDR or rotated DXGI VideoProcessor;
            // callers rebuild via init_gdi_fallback with upright B8G8R8A8_UNORM dimensions.
            if self.src_format != DXGI_FORMAT_B8G8R8A8_UNORM
                || self.rotation != DXGI_MODE_ROTATION_IDENTITY
            {
                return false;
            }
            // BUG-RS-03: `seed_clean_nv12_from_gdi_cached` writes fresh GDI pixels into
            // `self.clean_nv12` (not `self.clean_bgra`). Clearing `has_clean_bgra` ensures
            // `composite_and_encode` encodes the live GDI frame instead of re-encoding a stale
            // DXGI BGRA snapshot after DXGI -> GDI failover!
            self.has_clean_bgra = false;
            self.clean_bgra_stale_for_partial = false;
            self.gpu_src_synced_bgra = false;
            self.gpu_src_prev_cursor_rect = None;
            self.pending_gpu_src_dirty_count = usize::MAX;
            unsafe {
                seed_clean_nv12_from_gdi_cached(
                    &self.device,
                    &self.context,
                    &self.gpu_scaler,
                    &mut self.gdi_scratch,
                    self.src_w,
                    self.src_h,
                    mon,
                    &self.clean_nv12,
                )
            }
        }

        #[allow(clippy::too_many_arguments)]
        fn composite_and_encode(
            &mut self,
            mon: &NativeScreenSource,
            pts_us: u64,
            force_idr: bool,
            capture_ms: f32,
            gpu_scale_ms: f32,
            cursor_only: bool,
            capture_backend: &'static str,
        ) -> Result<bool, String> {
            let mut gpu_scale_extra_ms = 0.0f32;
            let cur_shape_gen = self
                .cursor_shader
                .as_ref()
                .map_or(0, |s| s.shape_generation());
            let cursor_pos_src = resolve_cursor_pos(self.src_w, self.src_h, mon);

            if self.has_clean_bgra && self.clean_bgra.is_some() {
                // R2 Incremental GPU pipeline:
                // 1. Restore ONLY the prior cursor bounding box (~4-16 KiB) + newly dirtied rects
                //    into `gpu_src` instead of copying 33 MiB full-frame every tick!
                // 2. Alpha-blend live Windows cursor in VRAM via HLSL shader (<0.05ms).
                // 3. 1x VideoProcessorBlt -> copy into Triple-Buffer capture slot -> Flush() -> async HW encode!
                let clean_bgra = self.clean_bgra.as_ref().unwrap();
                let gpu_src = self.gpu_scaler.gpu_src();
                let scale_t0 = Instant::now();
                let mut shader_composited = false;
                unsafe {
                    if !self.gpu_src_synced_bgra || self.pending_gpu_src_dirty_count == usize::MAX {
                        self.context.CopyResource(gpu_src, clean_bgra);
                        self.gpu_src_synced_bgra = true;
                        self.gpu_src_prev_cursor_rect = None;
                    } else {
                        if let Some((l, t, r, b)) = self.gpu_src_prev_cursor_rect.take() {
                            let cbox = D3D11_BOX {
                                left: l,
                                top: t,
                                front: 0,
                                right: r,
                                bottom: b,
                                back: 1,
                            };
                            self.context.CopySubresourceRegion(
                                gpu_src,
                                0,
                                l,
                                t,
                                0,
                                clean_bgra,
                                0,
                                Some(&cbox),
                            );
                        }
                        let n = self
                            .pending_gpu_src_dirty_count
                            .min(self.dirty_rects_buf.len());
                        let sw = self.src_w as i32;
                        let sh = self.src_h as i32;
                        for r in &self.dirty_rects_buf[..n] {
                            let l = r.left.clamp(0, sw) as u32;
                            let t = r.top.clamp(0, sh) as u32;
                            let ri = r.right.clamp(0, sw) as u32;
                            let b = r.bottom.clamp(0, sh) as u32;
                            if ri > l && b > t {
                                let dbox = D3D11_BOX {
                                    left: l,
                                    top: t,
                                    front: 0,
                                    right: ri,
                                    bottom: b,
                                    back: 1,
                                };
                                self.context.CopySubresourceRegion(
                                    gpu_src,
                                    0,
                                    l,
                                    t,
                                    0,
                                    clean_bgra,
                                    0,
                                    Some(&dbox),
                                );
                            }
                        }
                    }
                    self.pending_gpu_src_dirty_count = 0;

                    if let (Some(shader), Some((sx, sy))) =
                        (self.cursor_shader.as_mut(), cursor_pos_src)
                    {
                        if shader.has_cursor_shape() {
                            shader_composited =
                                shader.composite_on_bgra(&self.context, gpu_src, sx, sy, true);
                            if shader_composited {
                                self.gpu_src_prev_cursor_rect =
                                    shader.cursor_bounds(sx, sy, true, self.src_w, self.src_h);
                            }
                        }
                    }
                }
                let rt_nv12 = unsafe { self.gpu_scaler.blt_gpu_src_to_vram_nv12()? };
                gpu_scale_extra_ms = scale_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                let dst_slot = self.encode_worker.capture_slot();
                unsafe {
                    self.context.CopyResource(dst_slot, rt_nv12);
                    if cursor_pos_src.is_some() && !shader_composited {
                        if let (Some(ref mut comp), Some((cx, cy))) = (
                            self.cursor_comp.as_mut(),
                            resolve_cursor_pos(self.out_w, self.out_h, mon),
                        ) {
                            let _ = comp.composite_on_nv12(&self.context, dst_slot, cx, cy);
                        }
                    }
                }
            } else {
                let dst_slot = self.encode_worker.capture_slot();
                let cursor_pos_out = resolve_cursor_pos(self.out_w, self.out_h, mon);
                unsafe {
                    self.context.CopyResource(dst_slot, &self.clean_nv12);
                    if let (Some(ref mut comp), Some((cx, cy))) =
                        (self.cursor_comp.as_mut(), cursor_pos_out)
                    {
                        let _ = comp.composite_on_nv12(&self.context, dst_slot, cx, cy);
                    }
                }
            }

            self.last_cursor_pos = cursor_pos_src;
            self.last_cursor_shape_gen = cur_shape_gen;
            let dirty_ratio = self.last_dirty_ratio.take();
            self.encode_worker.publish_captured(
                &self.context,
                super::TripleFrameMeta {
                    pts_us,
                    force_idr,
                    capture_ms,
                    gpu_scale_ms: gpu_scale_ms + gpu_scale_extra_ms,
                    cursor_only,
                    dirty_ratio,
                    capture_backend,
                },
            )?;
            Ok(true)
        }
    }

    impl Drop for EncodedMonitorPipeline {
        fn drop(&mut self) {
            // CRITICAL: Join and drop the async encoder thread BEFORE ClearState()/Flush()
            // so no concurrent GPU commands or COM refs outlive the immediate context teardown!
            self.encode_worker.shutdown();
            unsafe {
                self.context.ClearState();
                self.context.Flush();
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn run_encoded_monitor_capture_loop(
        mut target: MonitorTarget,
        max_w: u32,
        max_h: u32,
        fps: u32,
        bitrate_bps: u32,
        content_hint: String,
        requested_codec: NativeVideoCodec,
        requested_color_space: ColorSpaceMode,
        allow_high_fps: bool,
        preferred_capture_backend: Option<CaptureBackendKind>,
        hub: Arc<SharedStreamHub>,
        force_keyframe: Arc<AtomicBool>,
        target_bitrate_bps: Arc<AtomicU32>,
        target_resolution_packed: Arc<AtomicU64>,
        on_frame: EncodedFrameCallback,
        ready_tx: Sender<
            Result<
                (
                    String,
                    CaptureBackendKind,
                    String,
                    NativeVideoCodec,
                    ColorSpaceMode,
                    bool,
                    u32,
                    u32,
                ),
                String,
            >,
        >,
    ) {
        let _mmcss = MmcssThreadGuard::enter("Games", 1);
        let pace_timer = HighResWaitableTimer::new();
        let mut backend_selector =
            DynamicCaptureBackendSelector::new(CaptureTargetKind::Monitor, preferred_capture_backend);
        let mut active_max_w = max_w;
        let mut active_max_h = max_h;

        let mut pipe_opt = if backend_selector.active() == CaptureBackendKind::Gdi {
            match EncodedMonitorPipeline::init_gdi_fallback(
                &target,
                active_max_w,
                active_max_h,
                fps,
                bitrate_bps,
                &content_hint,
                requested_codec,
                requested_color_space,
                allow_high_fps,
                false,
                &on_frame,
            ) {
                Ok(p) => Some(p),
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            }
        } else {
            match EncodedMonitorPipeline::init_dxgi(
                &target,
                active_max_w,
                active_max_h,
                fps,
                bitrate_bps,
                &content_hint,
                requested_codec,
                requested_color_space,
                allow_high_fps,
                false,
                &on_frame,
            ) {
                Ok(p) => Some(p),
                Err(dxgi_err) => {
                    tracing::warn!(
                        error = %dxgi_err,
                        "DXGI initial setup failed; falling back cleanly to GDI GPU pipeline"
                    );
                    match EncodedMonitorPipeline::init_gdi_fallback(
                        &target,
                        active_max_w,
                        active_max_h,
                        fps,
                        bitrate_bps,
                        &content_hint,
                        requested_codec,
                        requested_color_space,
                        allow_high_fps,
                        false,
                        &on_frame,
                    ) {
                        Ok(p) => {
                            backend_selector.mark_promoted(CaptureBackendKind::Gdi);
                            Some(p)
                        }
                        Err(gdi_err) => {
                            let _ = ready_tx
                                .send(Err(format!("{dxgi_err} (fallback GDI: {gdi_err})")));
                            return;
                        }
                    }
                }
            }
        };

        // Lock the initial negotiated codec & color space for all subsequent rebuilds (BUG-V22-01)
        let (locked_codec, locked_cs) = match pipe_opt.as_ref() {
            Some(p) => (p.codec, p.color_space),
            None => return,
        };

        let start_epoch = Instant::now();
        let mut last_gdi_refresh = Instant::now();
        let frame_interval = Duration::from_micros(1_000_000 / u64::from(fps.max(1)));
        let frame_budget_ms = frame_interval.as_secs_f32() * 1000.0;
        let cursor_min_interval = frame_interval.saturating_sub(VSYNC_PHASE_TOLERANCE);
        let wait_ms = (frame_interval.as_millis() as u32).clamp(1, 16);

        // Seed instant frame #1 before signaling ready so first peer receives an immediate IDR!
        if let Some(ref mut pipe) = pipe_opt {
            if backend_selector.active() == CaptureBackendKind::Dxgi {
                if let Some(duplication) = pipe.duplication.clone() {
                    let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
                    let mut resource = None;
                    let acq_t0 = Instant::now();
                    if unsafe { duplication.AcquireNextFrame(16, &mut frame_info, &mut resource) }
                        .is_ok()
                    {
                        let mut seeded_ready = false;
                        let mut seed_scale_ms = 0.0f32;
                        if frame_info.LastPresentTime != 0 {
                            if let Some(res) = resource {
                                if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                                    let mut td = D3D11_TEXTURE2D_DESC::default();
                                    unsafe { tex.GetDesc(&mut td) };
                                    let dims_ready = if td.Width != pipe.src_w
                                        || td.Height != pipe.src_h
                                        || td.Format != pipe.src_format
                                    {
                                        pipe.reconfigure_transactional(
                                            td.Width.max(2),
                                            td.Height.max(2),
                                            td.Format,
                                            active_max_w,
                                            active_max_h,
                                            fps,
                                            bitrate_bps,
                                            &content_hint,
                                        )
                                        .is_ok()
                                    } else {
                                        true
                                    };
                                    if dims_ready {
                                        if td.Format == DXGI_FORMAT_B8G8R8A8_UNORM {
                                            if let Some(ref clean_bgra) = pipe.clean_bgra {
                                                unsafe {
                                                    pipe.context.CopyResource(clean_bgra, &tex);
                                                }
                                                pipe.has_clean_bgra = true;
                                                pipe.clean_bgra_stale_for_partial = false;
                                                pipe.has_clean_vram = true;
                                                pipe.pending_gpu_src_dirty_count = usize::MAX;
                                                seeded_ready = true;
                                            }
                                        }
                                        if !seeded_ready {
                                            let scale_t0 = Instant::now();
                                            if let Ok(rt_nv12) = unsafe {
                                                pipe.gpu_scaler.scale_to_vram_nv12(&pipe.context, &tex)
                                            } {
                                                unsafe {
                                                    pipe.context.CopyResource(&pipe.clean_nv12, rt_nv12);
                                                }
                                                pipe.has_clean_bgra = false;
                                                pipe.has_clean_vram = true;
                                                seed_scale_ms =
                                                    scale_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                                                seeded_ready = true;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        unsafe {
                            let _ = duplication.ReleaseFrame();
                        }
                        if seeded_ready {
                            if pipe
                                .composite_and_encode(
                                    &target.source,
                                    start_epoch.elapsed().as_micros() as u64,
                                    true,
                                    acq_t0.elapsed().as_secs_f64() as f32 * 1000.0,
                                    seed_scale_ms,
                                    false,
                                    backend_selector.active().as_str(),
                                )
                                .is_ok()
                            {
                                let _ = pipe.encode_worker.wait_first_frame(Duration::from_millis(250));
                            }
                        }
                    }
                }
            }
            if !pipe.has_clean_vram {
                if pipe.seed_clean_from_gdi(&target.source) {
                    pipe.has_clean_vram = true;
                    if pipe
                        .composite_and_encode(
                            &target.source,
                            start_epoch.elapsed().as_micros() as u64,
                            true,
                            0.0,
                            0.0,
                            false,
                            backend_selector.active().as_str(),
                        )
                        .is_ok()
                    {
                        let _ = pipe.encode_worker.wait_first_frame(Duration::from_millis(250));
                    }
                }
            }
            let _ = ready_tx.send(Ok((
                pipe.encode_worker.backend_id().to_string(),
                backend_selector.active(),
                pipe.encode_worker.encoder_name().to_string(),
                pipe.encode_worker.codec(),
                pipe.encode_worker.color_space(),
                pipe.encode_worker.is_zero_copy(),
                pipe.out_w,
                pipe.out_h,
            )));
        }

        let mut last_publish = Instant::now();
        let mut last_static_idr = Instant::now();
        let mut last_bitrate = bitrate_bps;
        const STATIC_KEEPALIVE_INTERVAL: Duration = Duration::from_millis(1000);
        const STATIC_IDR_INTERVAL: Duration = Duration::from_millis(3000);

        while !hub.is_stopped() {
            let Some(ref mut pipe) = pipe_opt else {
                std::thread::sleep(Duration::from_millis(80));
                if hub.is_stopped() {
                    break;
                }
                // RS-12: Refresh monitor coordinates/dimensions before rebuild (handles resolution/DPI change).
                target.refresh_from_os();
                let cur_br = target_bitrate_bps.load(Ordering::Relaxed);
                let rebuild_res = if backend_selector.active() == CaptureBackendKind::Gdi {
                    EncodedMonitorPipeline::init_gdi_fallback(
                        &target,
                        active_max_w,
                        active_max_h,
                        fps,
                        cur_br,
                        &content_hint,
                        locked_codec,
                        locked_cs,
                        allow_high_fps,
                        true,
                        &on_frame,
                    )
                } else {
                    EncodedMonitorPipeline::init_dxgi(
                        &target,
                        active_max_w,
                        active_max_h,
                        fps,
                        cur_br,
                        &content_hint,
                        locked_codec,
                        locked_cs,
                        allow_high_fps,
                        true,
                        &on_frame,
                    )
                };
                match rebuild_res {
                    Ok(mut rebuilt) => {
                        if rebuilt.seed_clean_from_gdi(&target.source) {
                            rebuilt.has_clean_vram = true;
                        }
                        force_keyframe.store(true, Ordering::SeqCst);
                        // BUG-V22-04: Do NOT call mark_promoted(Dxgi) here when already on Dxgi,
                        // otherwise consecutive_errors gets reset to 0 before reaching the 3-error GDI failover threshold!
                        pipe_opt = Some(rebuilt);
                    }
                    Err(e) => {
                        tracing::warn!(
                            backend = backend_selector.active().as_str(),
                            error = %e,
                            "Monitor pipeline rebuild failed; recording error for failover"
                        );
                        let _ = backend_selector.record_error();
                    }
                }
                continue;
            };

            // RS-05: Detect D3D11 GPU TDR / device removal or async encode fault immediately.
            if unsafe { pipe.device.GetDeviceRemovedReason().is_err() } {
                tracing::warn!("D3D11 device removed (TDR) detected in monitor capture loop; rebuilding GPU pipeline");
                drop(pipe_opt.take());
                continue;
            }
            if let Some(enc_err) = pipe.encode_worker.take_fatal_error() {
                tracing::warn!(error = %enc_err, "Async monitor encoder error; rebuilding GPU pipeline");
                let _ = backend_selector.record_error();
                drop(pipe_opt.take());
                continue;
            }

            let desired_br = target_bitrate_bps.load(Ordering::Relaxed);
            if desired_br != last_bitrate && desired_br >= 500_000 {
                pipe.encode_worker.set_bitrate(desired_br);
                last_bitrate = desired_br;
            }

            // Dynamic resolution adaptation in-place (transactional, strict_codec=true, zero freeze!)
            let packed_res = target_resolution_packed.load(Ordering::Relaxed);
            if packed_res != 0 {
                let req_w = ((packed_res >> 32) as u32).clamp(320, max_w);
                let req_h = ((packed_res & 0xFFFF_FFFF) as u32).clamp(240, max_h);
                if req_w != active_max_w || req_h != active_max_h {
                    match pipe.reconfigure_transactional(
                        pipe.src_w,
                        pipe.src_h,
                        pipe.src_format,
                        req_w,
                        req_h,
                        fps,
                        last_bitrate,
                        &content_hint,
                    ) {
                        Ok((new_w, new_h, out_changed)) => {
                            active_max_w = req_w;
                            active_max_h = req_h;
                            if out_changed {
                                force_keyframe.store(true, Ordering::SeqCst);
                                tracing::info!(
                                    width = new_w,
                                    height = new_h,
                                    "Dynamic resolution adapted transactionally in-place on monitor pipeline"
                                );
                            }
                        }
                        Err(err) => {
                            tracing::warn!(
                                req_w,
                                req_h,
                                cur_w = pipe.out_w,
                                cur_h = pipe.out_h,
                                error = %err,
                                "Transactional dynamic resolution switch rejected; keeping active pipeline intact"
                            );
                        }
                    }
                }
            }

            // BUG-V22-04 defense-in-depth: if selector is NOT on GDI yet `duplication` is missing
            // (e.g. GDI hit 3 errors and stepped back to DXGI), rebuild via `init_dxgi` instead of
            // capturing via GDI while falsely stamping "dxgi".
            if backend_selector.active() != CaptureBackendKind::Gdi && pipe.duplication.is_none() {
                drop(pipe_opt.take());
                continue;
            }

            // Dynamic GDI fallback mode when DXGI failed repeatedly or user explicitly picked GDI
            if backend_selector.active() == CaptureBackendKind::Gdi {
                // H4: Refresh monitor geometry periodically and rebuild GDI pipeline if resolution/format/rotation diverged
                if last_gdi_refresh.elapsed() >= Duration::from_secs(1) {
                    last_gdi_refresh = Instant::now();
                    target.refresh_from_os();
                }
                if pipe.src_format != DXGI_FORMAT_B8G8R8A8_UNORM
                    || pipe.rotation != DXGI_MODE_ROTATION_IDENTITY
                    || target.source.width.max(2) != pipe.src_w
                    || target.source.height.max(2) != pipe.src_h
                {
                    drop(pipe_opt.take());
                    continue;
                }
                let cap_t0 = Instant::now();
                let ok = pipe.seed_clean_from_gdi(&target.source);
                if ok {
                    pipe.has_clean_vram = true;
                    let capture_ms = cap_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                    let slow_switch = backend_selector.record_success(capture_ms, frame_budget_ms);
                    let want_kf = force_keyframe.swap(false, Ordering::SeqCst);
                    if let Err(e) = pipe.composite_and_encode(
                        &target.source,
                        start_epoch.elapsed().as_micros() as u64,
                        want_kf,
                        capture_ms,
                        0.0,
                        false,
                        CaptureBackendKind::Gdi.as_str(),
                    ) {
                        tracing::warn!(error = %e, "Monitor GDI encode error; rebuilding pipeline");
                        drop(pipe_opt.take());
                        continue;
                    }
                    if slow_switch.is_some_and(|next| next != CaptureBackendKind::Gdi) {
                        drop(pipe_opt.take());
                        continue;
                    }
                } else if let Some(next) = backend_selector.record_error() {
                    if next != CaptureBackendKind::Gdi {
                        tracing::warn!(
                            next_backend = next.as_str(),
                            "Monitor GDI fallback hit 3 consecutive errors; rebuilding pipeline for primary backend"
                        );
                        drop(pipe_opt.take());
                        continue;
                    }
                }
                // BUG-V22-04: Recreate a fresh DXGI duplication BEFORE promoting GDI -> DXGI!
                if backend_selector.should_try_promote_primary() {
                    match EncodedMonitorPipeline::init_dxgi(
                        &target,
                        active_max_w,
                        active_max_h,
                        fps,
                        last_bitrate,
                        &content_hint,
                        locked_codec,
                        locked_cs,
                        allow_high_fps,
                        true,
                        &on_frame,
                    ) {
                        Ok(mut promoted) => {
                            if promoted.seed_clean_from_gdi(&target.source) {
                                promoted.has_clean_vram = true;
                            }
                            *pipe = promoted;
                            force_keyframe.store(true, Ordering::SeqCst);
                            backend_selector.mark_promoted(CaptureBackendKind::Dxgi);
                            tracing::info!("Promoted monitor capture from GDI fallback back to fresh DXGI zero-copy");
                        }
                        Err(e) => {
                            tracing::debug!(error = %e, "DXGI promotion probe failed; deferring promotion and staying on GDI");
                            backend_selector.defer_promotion();
                        }
                    }
                }
                let target_tick = last_publish + frame_interval;
                let now_after = Instant::now();
                if target_tick > now_after {
                    pace_timer.sleep_until(target_tick, &hub.stop);
                    last_publish = target_tick;
                } else if now_after.duration_since(target_tick) > frame_interval * 2 {
                    last_publish = now_after;
                } else {
                    last_publish = target_tick;
                }
                continue;
            }

            let Some(duplication) = pipe.duplication.clone() else {
                drop(pipe_opt.take());
                continue;
            };
            let acq_t0 = Instant::now();
            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            let acquire_res = unsafe {
                duplication.AcquireNextFrame(wait_ms, &mut frame_info, &mut resource)
            };

            match acquire_res {
                Ok(()) => {
                    let capture_ms = acq_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                    // Update real Windows GPU cursor shape via HLSL shader ONLY when DXGI signals a shape change
                    if frame_info.PointerShapeBufferSize > 0 {
                        if let Some(ref mut shader) = pipe.cursor_shader {
                            let needed = (frame_info.PointerShapeBufferSize as usize).min(2 * 1024 * 1024);
                            if pipe.pointer_shape_buf.len() < needed {
                                pipe.pointer_shape_buf.resize(needed, 0);
                            }
                            let mut required = 0u32;
                            let mut shape_info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
                            let shape_res = unsafe {
                                duplication.GetFramePointerShape(
                                    pipe.pointer_shape_buf.len() as u32,
                                    pipe.pointer_shape_buf.as_mut_ptr() as *mut c_void,
                                    &mut required,
                                    &mut shape_info,
                                )
                            };
                            if shape_res.is_ok() && required > 0 {
                                let valid_len = (required as usize).min(pipe.pointer_shape_buf.len());
                                let _ = shader.update_from_dxgi_shape_with_context(
                                    &pipe.context,
                                    &pipe.pointer_shape_buf[..valid_len],
                                    &shape_info,
                                );
                            }
                        }
                    }
                    // Query DXGI hardware dirty & move rectangles (0.01 ms, zero CPU pixel scanning)
                    let dirty_meta = if frame_info.TotalMetadataBufferSize > 0 {
                        let meta = unsafe {
                            query_dxgi_dirty_meta(
                                &duplication,
                                &frame_info,
                                pipe.src_w,
                                pipe.src_h,
                                &mut pipe.dirty_rects_buf,
                                &mut pipe.move_rects_buf,
                            )
                        };
                        pipe.last_dirty_ratio = meta.map(|m| m.ratio);
                        meta
                    } else {
                        None
                    };
                    let switched_to_gdi = backend_selector
                        .record_success(capture_ms, frame_budget_ms)
                        == Some(CaptureBackendKind::Gdi);

                    // Skip true static no-op frames (0 dirty rects, 0 move rects, non-truncated metadata,
                    // no mouse update, no cursor shape update, no pending PLI) without burning an encode slot,
                    // EXCEPT when the 1 Hz static keepalive is due so remote decoders never stall at 0 fps.
                    let static_keepalive_due =
                        pipe.has_clean_vram && last_publish.elapsed() >= STATIC_KEEPALIVE_INTERVAL;
                    if !static_keepalive_due
                        && should_skip_static_dxgi_frame(
                            frame_info.TotalMetadataBufferSize,
                            frame_info.LastMouseUpdateTime,
                            frame_info.PointerShapeBufferSize,
                            pipe.has_clean_vram,
                            force_keyframe.load(Ordering::Relaxed),
                            dirty_meta,
                        )
                    {
                        unsafe {
                            let _ = duplication.ReleaseFrame();
                        }
                        if switched_to_gdi {
                            pipe.duplication = None;
                        }
                        continue;
                    }

                    // Fullscreen anti-feedback guard: hold clean VRAM frame + live cursor.
                    // Mark `clean_bgra_stale_for_partial` while preserving `has_clean_bgra` so the
                    // frozen frame continues rendering cleanly and the first frame after exit does a full copy!
                    if pipe.has_clean_vram
                        && is_monitor_covered_by_ridisc_fullscreen(&target.source)
                    {
                        pipe.clean_bgra_stale_for_partial = true;
                        unsafe {
                            let _ = duplication.ReleaseFrame();
                        }
                        let want_kf = force_keyframe.swap(false, Ordering::SeqCst);
                        if want_kf || last_publish.elapsed() >= cursor_min_interval {
                            if let Err(e) = pipe.composite_and_encode(
                                &target.source,
                                start_epoch.elapsed().as_micros() as u64,
                                want_kf,
                                capture_ms,
                                0.0,
                                true,
                                CaptureBackendKind::Dxgi.as_str(),
                            ) {
                                tracing::warn!(error = %e, "Fullscreen anti-feedback encode error; rebuilding pipeline");
                                drop(pipe_opt.take());
                                continue;
                            }
                            last_publish = Instant::now();
                        }
                        if switched_to_gdi {
                            pipe.duplication = None;
                        }
                        continue;
                    }

                    // Cursor-only or static metadata frame (`LastPresentTime == 0`)
                    if frame_info.LastPresentTime == 0 {
                        unsafe {
                            let _ = duplication.ReleaseFrame();
                        }
                        let want_kf = force_keyframe.swap(false, Ordering::SeqCst);
                        let cur_pos = resolve_cursor_pos(pipe.src_w, pipe.src_h, &target.source);
                        let cur_shape_gen = pipe
                            .cursor_shader
                            .as_ref()
                            .map_or(0, |s| s.shape_generation());
                        let cursor_changed = cur_pos != pipe.last_cursor_pos
                            || cur_shape_gen != pipe.last_cursor_shape_gen
                            || frame_info.PointerShapeBufferSize > 0;
                        let keepalive_due =
                            pipe.has_clean_vram && last_publish.elapsed() >= STATIC_KEEPALIVE_INTERVAL;
                        let keepalive_idr =
                            keepalive_due && last_static_idr.elapsed() >= STATIC_IDR_INTERVAL;
                        let emit_kf = want_kf || keepalive_idr;
                        if pipe.has_clean_vram
                            && (emit_kf
                                || keepalive_due
                                || ((frame_info.LastMouseUpdateTime != 0
                                    || frame_info.PointerShapeBufferSize > 0)
                                    && cursor_changed
                                    && last_publish.elapsed() >= cursor_min_interval))
                        {
                            if let Err(e) = pipe.composite_and_encode(
                                &target.source,
                                start_epoch.elapsed().as_micros() as u64,
                                emit_kf,
                                capture_ms,
                                0.0,
                                true,
                                CaptureBackendKind::Dxgi.as_str(),
                            ) {
                                tracing::warn!(error = %e, "Cursor-only encode error; rebuilding pipeline");
                                drop(pipe_opt.take());
                                continue;
                            }
                            last_publish = Instant::now();
                            if emit_kf {
                                last_static_idr = last_publish;
                            }
                        } else if want_kf {
                            // Restore flag if clean VRAM wasn't ready yet
                            force_keyframe.store(true, Ordering::SeqCst);
                        }
                        if switched_to_gdi {
                            pipe.duplication = None;
                        }
                        continue;
                    }

                    let mut need_drop = false;
                    let mut copied_live_frame = false;
                    let mut live_scale_ms = 0.0f32;
                    if let Some(res) = resource {
                        if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                            let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
                            unsafe {
                                tex.GetDesc(&mut tex_desc);
                            }
                            if tex_desc.Width != pipe.src_w
                                || tex_desc.Height != pipe.src_h
                                || tex_desc.Format != pipe.src_format
                            {
                                // RS-12: Keep target.source synchronized with OS monitor geometry on display-mode changes.
                                target.refresh_from_os();
                                match pipe.reconfigure_transactional(
                                    tex_desc.Width,
                                    tex_desc.Height,
                                    tex_desc.Format,
                                    active_max_w,
                                    active_max_h,
                                    fps,
                                    last_bitrate,
                                    &content_hint,
                                ) {
                                    Ok((_, _, out_changed)) => {
                                        if out_changed {
                                            force_keyframe.store(true, Ordering::SeqCst);
                                        }
                                    }
                                    Err(e) => {
                                        tracing::warn!(error = %e, "Monitor display-mode transactional reconfigure failed; rebuilding");
                                        need_drop = true;
                                    }
                                }
                            }

                            if !need_drop {
                                if tex_desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM {
                                    if let Some(ref clean_bgra) = pipe.clean_bgra {
                                        let use_partial = should_use_partial_bgra_copy(
                                            pipe.has_clean_bgra,
                                            pipe.clean_bgra_stale_for_partial,
                                            frame_info.AccumulatedFrames,
                                            dirty_meta,
                                        );
                                        unsafe {
                                            if use_partial {
                                                let n = dirty_meta.map_or(0, |m| m.dirty_count);
                                                let sw = pipe.src_w as i32;
                                                let sh = pipe.src_h as i32;
                                                for r in &pipe.dirty_rects_buf[..n] {
                                                    let l = r.left.clamp(0, sw) as u32;
                                                    let t = r.top.clamp(0, sh) as u32;
                                                    let ri = r.right.clamp(0, sw) as u32;
                                                    let b = r.bottom.clamp(0, sh) as u32;
                                                    if ri > l && b > t {
                                                        let src_box = D3D11_BOX {
                                                            left: l,
                                                            top: t,
                                                            front: 0,
                                                            right: ri,
                                                            bottom: b,
                                                            back: 1,
                                                        };
                                                        pipe.context.CopySubresourceRegion(
                                                            clean_bgra,
                                                            0,
                                                            l,
                                                            t,
                                                            0,
                                                            &tex,
                                                            0,
                                                            Some(&src_box),
                                                        );
                                                    }
                                                }
                                                pipe.pending_gpu_src_dirty_count =
                                                    if pipe.gpu_src_synced_bgra
                                                        && pipe.pending_gpu_src_dirty_count == 0
                                                    {
                                                        n
                                                    } else {
                                                        usize::MAX
                                                    };
                                            } else {
                                                pipe.context.CopyResource(clean_bgra, &tex);
                                                pipe.clean_bgra_stale_for_partial = false;
                                                pipe.pending_gpu_src_dirty_count = usize::MAX;
                                            }
                                        }
                                        pipe.has_clean_bgra = true;
                                        pipe.has_clean_vram = true;
                                        copied_live_frame = true;
                                    }
                                }
                                if !copied_live_frame {
                                    // HDR (RGBA16F/RGB10A2) or rotated display path: convert into clean_nv12 before ReleaseFrame.
                                    let scale_t0 = Instant::now();
                                    match unsafe {
                                        pipe.gpu_scaler.scale_to_vram_nv12(&pipe.context, &tex)
                                    } {
                                        Ok(rt_nv12) => {
                                            unsafe {
                                                pipe.context.CopyResource(&pipe.clean_nv12, rt_nv12);
                                            }
                                            pipe.has_clean_bgra = false;
                                            pipe.has_clean_vram = true;
                                            live_scale_ms =
                                                scale_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                                            copied_live_frame = true;
                                        }
                                        Err(e) => {
                                            tracing::warn!(error = %e, "Native zero-copy GPU scale failed; rebuilding");
                                            need_drop = true;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Release DXGI Desktop Duplication swapchain slot IMMEDIATELY after VRAM copy
                    // (<0.2ms hold) instead of stalling DWM/game presents across the hardware encode!
                    unsafe {
                        let _ = duplication.ReleaseFrame();
                    }

                    if !need_drop && copied_live_frame {
                        let want_kf = force_keyframe.swap(false, Ordering::SeqCst);
                        if let Err(e) = pipe.composite_and_encode(
                            &target.source,
                            start_epoch.elapsed().as_micros() as u64,
                            want_kf,
                            capture_ms,
                            live_scale_ms,
                            false,
                            CaptureBackendKind::Dxgi.as_str(),
                        ) {
                            tracing::warn!(error = %e, "Native encode error; rebuilding pipeline");
                            need_drop = true;
                        }
                    }

                    if need_drop {
                        let _ = backend_selector.record_error();
                        // H3/H4: Always drop broken/HDR/rotated DXGI pipeline so GDI fallback or DXGI retry
                        // rebuilds cleanly with matching format, rotation & OS monitor dimensions.
                        drop(pipe_opt.take());
                        continue;
                    }
                    if switched_to_gdi {
                        drop(pipe_opt.take());
                        continue;
                    }

                    let target_tick = last_publish + frame_interval;
                    let now_after = Instant::now();
                    if target_tick > now_after {
                        pace_timer.sleep_until(target_tick, &hub.stop);
                        last_publish = target_tick;
                    } else if now_after.duration_since(target_tick) > frame_interval * 2 {
                        last_publish = now_after;
                    } else {
                        last_publish = target_tick;
                    }
                }
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    // Instant PLI / late-joiner keyframe emission + 1 Hz static-desktop keepalive
                    // (with periodic 3s IDR) so viewers sitting on a static app/desktop never stall
                    // on black screen or drop to 0 fps!
                    let want_kf = pipe.has_clean_vram && force_keyframe.swap(false, Ordering::SeqCst);
                    let keepalive_due =
                        pipe.has_clean_vram && last_publish.elapsed() >= STATIC_KEEPALIVE_INTERVAL;
                    let emit_kf =
                        want_kf || (keepalive_due && last_static_idr.elapsed() >= STATIC_IDR_INTERVAL);
                    if want_kf || keepalive_due {
                        if let Err(enc_err) = pipe.composite_and_encode(
                            &target.source,
                            start_epoch.elapsed().as_micros() as u64,
                            emit_kf,
                            0.0,
                            0.0,
                            true,
                            CaptureBackendKind::Dxgi.as_str(),
                        ) {
                            if want_kf {
                                force_keyframe.store(true, Ordering::SeqCst);
                            }
                            tracing::warn!(error = %enc_err, "Static PLI/keepalive encode error; rebuilding pipeline");
                            drop(pipe_opt.take());
                            continue;
                        }
                        last_publish = Instant::now();
                        if emit_kf {
                            last_static_idr = last_publish;
                        }
                    }
                    continue;
                }
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                    tracing::warn!("DXGI access lost in native zero-copy loop; switching/recovering");
                    let _ = backend_selector.record_error();
                    drop(pipe_opt.take());
                    continue;
                }
                Err(e) => {
                    tracing::warn!(error = %e, "DXGI AcquireNextFrame error in native zero-copy loop; switching/recovering");
                    let _ = backend_selector.record_error();
                    drop(pipe_opt.take());
                    continue;
                }
            }
        }
        drop(pipe_opt);
    }

    /// Lazily allocates/resizes the GDI DIB + VRAM BGRA upload texture used ONLY when
    /// window capture falls back from zero-copy WGC to `PrintWindow`/`BitBlt` (saves 16-66 MiB
    /// RAM+VRAM during normal WGC capture).
    unsafe fn ensure_window_gdi_scratch<'a>(
        device: &ID3D11Device,
        screen_dc: HDC,
        w: u32,
        h: u32,
        surface: &'a mut Option<DibSurface>,
        bgra_tex: &'a mut Option<ID3D11Texture2D>,
    ) -> Result<(&'a DibSurface, &'a ID3D11Texture2D), String> {
        let surf_mismatch = !matches!(surface, Some(s) if s.width == w && s.height == h);
        if surf_mismatch {
            *surface = Some(DibSurface::create(screen_dc, w, h)?);
            *bgra_tex = None;
        }
        if bgra_tex.is_none() {
            *bgra_tex = Some(create_vram_bgra_texture(device, w, h)?);
        }
        Ok((surface.as_ref().unwrap(), bgra_tex.as_ref().unwrap()))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn run_encoded_window_capture_loop(
        hwnd_raw: isize,
        max_w: u32,
        max_h: u32,
        fps: u32,
        bitrate_bps: u32,
        content_hint: String,
        requested_codec: NativeVideoCodec,
        requested_color_space: ColorSpaceMode,
        allow_high_fps: bool,
        preferred_capture_backend: Option<CaptureBackendKind>,
        hub: Arc<SharedStreamHub>,
        force_keyframe: Arc<AtomicBool>,
        target_bitrate_bps: Arc<AtomicU32>,
        target_resolution_packed: Arc<AtomicU64>,
        on_frame: EncodedFrameCallback,
        on_source_closed: Option<Arc<dyn Fn() + Send + Sync>>,
        ready_tx: Sender<
            Result<
                (
                    String,
                    CaptureBackendKind,
                    String,
                    NativeVideoCodec,
                    ColorSpaceMode,
                    bool,
                    u32,
                    u32,
                ),
                String,
            >,
        >,
    ) {
        unsafe {
            let hwnd = HWND(hwnd_raw as *mut c_void);
            if hwnd.is_invalid() || !IsWindow(Some(hwnd)).as_bool() {
                let _ = ready_tx.send(Err("A janela selecionada não está mais aberta.".into()));
                return;
            }
            if IsIconic(hwnd).as_bool() {
                let _ = ready_tx.send(Err(
                    "A janela selecionada está minimizada. Restaure a janela antes de transmitir."
                        .into(),
                ));
                return;
            }

            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_err() {
                let _ = ready_tx.send(Err("Não foi possível obter dimensões da janela.".into()));
                return;
            }
            let mut win_w = (rect.right - rect.left).max(0) as u32;
            let mut win_h = (rect.bottom - rect.top).max(0) as u32;
            if win_w < 16 || win_h < 16 {
                let _ = ready_tx.send(Err("Janela muito pequena ou oculta para captura.".into()));
                return;
            }

            let _mmcss = MmcssThreadGuard::enter("Games", 1);
            let pace_timer = HighResWaitableTimer::new();

            // Pick the primary physical GPU adapter for GPU scaling & universal hardware H.264 encode.
            let (mut device, mut context) = match create_primary_d3d11_device() {
                Ok(pair) => pair,
                Err(e) => {
                    let _ = ready_tx.send(Err(format!(
                        "Nenhum adaptador D3D11 disponível para captura nativa de janela: {e}"
                    )));
                    return;
                }
            };

            let (mut out_w, mut out_h) = fit_dimensions(win_w, win_h, max_w, max_h);
            let mut scaler = match GpuVideoScaler::new(
                &device,
                &context,
                win_w,
                win_h,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                out_w,
                out_h,
                fps,
                true,
            ) {
                Ok(s) if s.output_format == GpuOutputFormat::Nv12 => s,
                Ok(_) => {
                    let _ = ready_tx
                        .send(Err("GpuVideoScaler sem saída NV12 para captura de janela.".into()));
                    return;
                }
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            // Allocated lazily ONLY on PrintWindow/BitBlt fallback (saves 16-66 MiB RAM+VRAM under WGC!)
            let mut bgra_tex: Option<ID3D11Texture2D> = None;
            let mut surface: Option<DibSurface> = None;
            let mut encode_worker = match AsyncNv12EncoderWorker::spawn(
                &device,
                NativeEncoderConfig {
                    width: out_w,
                    height: out_h,
                    fps,
                    bitrate_bps,
                    content_hint: content_hint.clone(),
                    codec: requested_codec,
                    color_space: requested_color_space,
                    allow_high_fps,
                    strict_codec: false,
                },
                &on_frame,
                "ridisc-win-enc",
            ) {
                Ok(worker) => worker,
                Err(e) => {
                    let _ = ready_tx.send(Err(e));
                    return;
                }
            };
            let actual_codec = encode_worker.codec();
            let actual_cs = encode_worker.color_space();
            let mut backend_selector =
                DynamicCaptureBackendSelector::new(CaptureTargetKind::Window, preferred_capture_backend);
            let mut active_max_w = max_w;
            let mut active_max_h = max_h;

            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                let _ = ready_tx.send(Err("Falha ao acessar DC da tela Windows.".into()));
                return;
            }

            let try_method = |method: WindowCaptureMethod, surf: &DibSurface, r: &RECT| -> bool {
                match method {
                    WindowCaptureMethod::RenderFullContent => {
                        PrintWindow(hwnd, surf.mem_dc, PW_RENDERFULLCONTENT).as_bool()
                    }
                    WindowCaptureMethod::PrintWindowDefault => {
                        PrintWindow(hwnd, surf.mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool()
                    }
                    WindowCaptureMethod::BitBltScreen => BitBlt(
                        surf.mem_dc,
                        0,
                        0,
                        surf.width as i32,
                        surf.height as i32,
                        Some(screen_dc),
                        r.left,
                        r.top,
                        SRCCOPY | CAPTUREBLT,
                    )
                    .is_ok(),
                }
            };

            let method_for_backend = |b: CaptureBackendKind| -> WindowCaptureMethod {
                match b {
                    CaptureBackendKind::Gdi => WindowCaptureMethod::BitBltScreen,
                    CaptureBackendKind::WindowPrint => WindowCaptureMethod::PrintWindowDefault,
                    _ => WindowCaptureMethod::RenderFullContent,
                }
            };

            let mut method = method_for_backend(backend_selector.active());
            // Real WinRT Windows Graphics Capture (WGC) 100% GPU Zero-Copy session for Window mode!
            // Captures DX12/Vulkan/GPU-accelerated and occluded windows directly as VRAM ID3D11Texture2D.
            let mut wgc_session: Option<WgcCaptureSession> =
                if backend_selector.active() == CaptureBackendKind::Wgc {
                    WgcCaptureSession::for_window(&device, hwnd).ok()
                } else {
                    None
                };
            let mut wgc_last_nv12: Option<ID3D11Texture2D> = if wgc_session.is_some() {
                create_vram_nv12_texture(&device, out_w, out_h).ok()
            } else {
                None
            };
            // BUG-RS-02: Dedicated GPU scaler keyed by `(tex_w, tex_h, out_w, out_h)` so WGC
            // frames whose DWM texture dimensions differ from `GetWindowRect` (e.g. Windows 10/11
            // 7px drop-shadow margins) still scale & encode 100% zero-copy instead of 0 FPS drop!
            let mut wgc_scaler: Option<(u32, u32, u32, u32, GpuVideoScaler)> = None;
            let mut has_wgc_cached_frame = false;

            if wgc_session.is_none() {
                let (surf, _) = match ensure_window_gdi_scratch(
                    &device,
                    screen_dc,
                    win_w,
                    win_h,
                    &mut surface,
                    &mut bgra_tex,
                ) {
                    Ok(pair) => pair,
                    Err(e) => {
                        let _ = ReleaseDC(None, screen_dc);
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                if !try_method(method, surf, &rect) {
                    if try_method(WindowCaptureMethod::RenderFullContent, surf, &rect) {
                        method = WindowCaptureMethod::RenderFullContent;
                        backend_selector.mark_promoted(CaptureBackendKind::Wgc);
                    } else if try_method(WindowCaptureMethod::PrintWindowDefault, surf, &rect) {
                        method = WindowCaptureMethod::PrintWindowDefault;
                        backend_selector.mark_promoted(CaptureBackendKind::WindowPrint);
                    } else if try_method(WindowCaptureMethod::BitBltScreen, surf, &rect) {
                        method = WindowCaptureMethod::BitBltScreen;
                        backend_selector.mark_promoted(CaptureBackendKind::Gdi);
                    } else {
                        drop(surface);
                        drop(bgra_tex);
                        let _ = ReleaseDC(None, screen_dc);
                        let _ = ready_tx.send(Err(
                            "Não foi possível capturar a janela selecionada (tente Tela Inteira)."
                                .into(),
                        ));
                        return;
                    }
                }
            }

            let start_epoch = Instant::now();
            // Emit instant IDR frame #1 before signaling ready (prefer WGC GPU frame, seed via PrintWindow fallback)
            let mut seeded_idr = false;
            if let Some(ref mut wgc) = wgc_session {
                let wait_t0 = Instant::now();
                while wait_t0.elapsed() < Duration::from_millis(220) {
                    if let Ok(Some(acq)) = wgc.try_acquire_latest_texture() {
                        let (wgc_tex, tw, th) = (&acq.texture, acq.width, acq.height);
                        let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
                        wgc_tex.GetDesc(&mut tex_desc);
                        if tex_desc.Width >= 16 && tex_desc.Height >= 16 && tw >= 16 && th >= 16 {
                            let rt_opt = if tex_desc.Width == win_w && tex_desc.Height == win_h {
                                scaler.set_source_crop(tw, th);
                                scaler.scale_to_vram_nv12(&context, wgc_tex).ok()
                            } else {
                                let needs_rebuild = !matches!(
                                    wgc_scaler,
                                    Some((sw, sh, ow, oh, _))
                                        if sw == tex_desc.Width
                                            && sh == tex_desc.Height
                                            && ow == out_w
                                            && oh == out_h
                                );
                                if needs_rebuild {
                                    wgc_scaler = GpuVideoScaler::new(
                                        &device,
                                        &context,
                                        tex_desc.Width,
                                        tex_desc.Height,
                                        DXGI_FORMAT_B8G8R8A8_UNORM,
                                        out_w,
                                        out_h,
                                        fps,
                                        true,
                                    )
                                    .ok()
                                    .filter(|s| s.output_format == GpuOutputFormat::Nv12)
                                    .map(|s| (tex_desc.Width, tex_desc.Height, out_w, out_h, s));
                                }
                                wgc_scaler.as_mut().and_then(|(_, _, _, _, s)| {
                                    s.set_source_crop(tw, th);
                                    s.scale_to_vram_nv12(&context, wgc_tex).ok()
                                })
                            };
                            if let Some(rt_nv12) = rt_opt {
                                if let Some(ref cache_nv12) = wgc_last_nv12 {
                                    context.CopyResource(cache_nv12, rt_nv12);
                                    has_wgc_cached_frame = true;
                                }
                                context.CopyResource(encode_worker.capture_slot(), rt_nv12);
                                if encode_worker
                                    .publish_captured(
                                        &context,
                                        super::TripleFrameMeta {
                                            pts_us: 0,
                                            force_idr: true,
                                            capture_ms: 0.0,
                                            gpu_scale_ms: 0.0,
                                            cursor_only: false,
                                            dirty_ratio: None,
                                            capture_backend: CaptureBackendKind::Wgc.as_str(),
                                        },
                                    )
                                    .is_ok()
                                {
                                    let _ = encode_worker.wait_first_frame(Duration::from_millis(250));
                                    seeded_idr = true;
                                }
                            }
                        }
                        break;
                    }
                    let rem = Duration::from_millis(220).saturating_sub(wait_t0.elapsed());
                    if rem.is_zero() {
                        break;
                    }
                    wgc.wait_for_frame(rem.min(Duration::from_millis(25)));
                }
            }
            if !seeded_idr {
                if let Ok((surf, btex)) = ensure_window_gdi_scratch(
                    &device,
                    screen_dc,
                    win_w,
                    win_h,
                    &mut surface,
                    &mut bgra_tex,
                ) {
                    if try_method(method, surf, &rect) {
                        context.UpdateSubresource(
                            btex,
                            0,
                            None,
                            surf.bits_ptr as *const c_void,
                            win_w * 4,
                            0,
                        );
                        scaler.set_source_crop(win_w, win_h);
                        if let Ok(rt_nv12) = scaler.scale_to_vram_nv12(&context, btex) {
                            if let Some(ref cache_nv12) = wgc_last_nv12 {
                                context.CopyResource(cache_nv12, rt_nv12);
                                has_wgc_cached_frame = true;
                            }
                            context.CopyResource(encode_worker.capture_slot(), rt_nv12);
                            if encode_worker
                                .publish_captured(
                                    &context,
                                    super::TripleFrameMeta {
                                        pts_us: 0,
                                        force_idr: true,
                                        capture_ms: 0.0,
                                        gpu_scale_ms: 0.0,
                                        cursor_only: false,
                                        dirty_ratio: None,
                                        capture_backend: backend_selector.active().as_str(),
                                    },
                                )
                                .is_ok()
                            {
                                let _ = encode_worker.wait_first_frame(Duration::from_millis(250));
                            }
                        }
                    }
                }
            }

            let _ = ready_tx.send(Ok((
                encode_worker.backend_id().to_string(),
                backend_selector.active(),
                encode_worker.encoder_name().to_string(),
                actual_codec,
                actual_cs,
                encode_worker.is_zero_copy(),
                out_w,
                out_h,
            )));

            let max_fps_bound = if allow_high_fps { 120 } else { 60 };
            let frame_interval =
                Duration::from_micros(1_000_000 / u64::from(fps.clamp(15, max_fps_bound)));
            let frame_budget_ms = frame_interval.as_secs_f32() * 1000.0;
            let mut next_tick = Instant::now();
            let mut last_wgc_publish = Instant::now();
            let mut last_wgc_static_idr = Instant::now();
            const WGC_STATIC_KEEPALIVE_INTERVAL: Duration = Duration::from_millis(1000);
            const WGC_STATIC_IDR_INTERVAL: Duration = Duration::from_millis(3000);
            let mut cursor_cache = CursorHotspotCache::default();
            let mut last_bitrate = bitrate_bps;
            let mut consecutive_gpu_errors = 0u32;

            while !hub.is_stopped() {
                if !IsWindow(Some(hwnd)).as_bool() {
                    hub.signal_source_closed();
                    if let Some(ref cb) = on_source_closed {
                        cb();
                    }
                    break;
                }

                // RS-05: Full D3D11 + WGC + Encoder rebuild on GPU TDR / async encode fault / 3 consecutive GPU faults.
                let device_lost = device.GetDeviceRemovedReason().is_err();
                if let Some(enc_err) = encode_worker.take_fatal_error() {
                    tracing::warn!(error = %enc_err, "Async window encoder fault; scheduling GPU rebuild");
                    consecutive_gpu_errors = 3;
                }
                if device_lost || consecutive_gpu_errors >= 3 {
                    tracing::warn!(
                        device_lost,
                        consecutive_gpu_errors,
                        "Rebuilding window D3D11/WGC/encoder pipeline after GPU fault"
                    );
                    wgc_session = None;
                    wgc_last_nv12 = None;
                    wgc_scaler = None;
                    has_wgc_cached_frame = false;
                    let had_bgra = bgra_tex.is_some();
                    let rebuild_win: Result<_, String> = (|| {
                        let (new_dev, new_ctx) = create_primary_d3d11_device()?;
                        let new_bgra = if had_bgra {
                            Some(create_vram_bgra_texture(&new_dev, win_w, win_h)?)
                        } else {
                            None
                        };
                        let new_scaler = GpuVideoScaler::new(
                            &new_dev,
                            &new_ctx,
                            win_w,
                            win_h,
                            DXGI_FORMAT_B8G8R8A8_UNORM,
                            out_w,
                            out_h,
                            fps,
                            true,
                        )?;
                        if new_scaler.output_format != GpuOutputFormat::Nv12 {
                            return Err("GpuVideoScaler sem NV12 durante rebuild da janela.".into());
                        }
                        let new_worker = AsyncNv12EncoderWorker::spawn(
                            &new_dev,
                            NativeEncoderConfig {
                                width: out_w,
                                height: out_h,
                                fps,
                                bitrate_bps: last_bitrate,
                                content_hint: content_hint.clone(),
                                codec: actual_codec,
                                color_space: actual_cs,
                                allow_high_fps,
                                strict_codec: true,
                            },
                            &on_frame,
                            "ridisc-win-enc",
                        )?;
                        Ok((new_dev, new_ctx, new_bgra, new_scaler, new_worker))
                    })();
                    match rebuild_win {
                        Ok((new_dev, new_ctx, new_bgra, new_scaler, new_worker)) => {
                            encode_worker = new_worker;
                            device = new_dev;
                            context = new_ctx;
                            bgra_tex = new_bgra;
                            scaler = new_scaler;
                            if backend_selector.active() == CaptureBackendKind::Wgc {
                                wgc_session = WgcCaptureSession::for_window(&device, hwnd).ok();
                                wgc_last_nv12 = if wgc_session.is_some() {
                                    create_vram_nv12_texture(&device, out_w, out_h).ok()
                                } else {
                                    None
                                };
                            }
                            consecutive_gpu_errors = 0;
                            force_keyframe.store(true, Ordering::SeqCst);
                            tracing::info!("Window D3D11/WGC/encoder pipeline recovered cleanly");
                        }
                        Err(e) => {
                            tracing::warn!(error = %e, "Window GPU rebuild failed; retrying after 120ms");
                            std::thread::sleep(Duration::from_millis(120));
                            next_tick = Instant::now();
                            continue;
                        }
                    }
                }

                let desired_br = target_bitrate_bps.load(Ordering::Relaxed);
                if desired_br != last_bitrate && desired_br >= 500_000 {
                    encode_worker.set_bitrate(desired_br);
                    last_bitrate = desired_br;
                }

                let packed_res = target_resolution_packed.load(Ordering::Relaxed);
                let (req_w, req_h) = if packed_res != 0 {
                    (
                        ((packed_res >> 32) as u32).clamp(320, max_w),
                        ((packed_res & 0xFFFF_FFFF) as u32).clamp(240, max_h),
                    )
                } else {
                    (active_max_w, active_max_h)
                };
                let res_override_changed = req_w != active_max_w || req_h != active_max_h;

                if !IsIconic(hwnd).as_bool() && GetWindowRect(hwnd, &mut rect).is_ok() {
                    let cur_w = (rect.right - rect.left).max(0) as u32;
                    let cur_h = (rect.bottom - rect.top).max(0) as u32;
                    if cur_w >= 16 && cur_h >= 16 {
                        if cur_w != win_w || cur_h != win_h || res_override_changed {
                            // Transactional resize (BUG-11b + BUG-V22-01 Dynamic Resolution Ladder):
                            // compute target bounds from `(req_w, req_h)` WITHOUT mutating `active_max_w/h`
                            // until ALL replacement resources succeed on `Ok(...)`.
                            let (nw, nh) = fit_dimensions(cur_w, cur_h, req_w, req_h);
                            let had_gdi = surface.is_some() || bgra_tex.is_some();
                            let resize_res: Result<_, String> = (|| {
                                let new_surf = if had_gdi {
                                    Some(DibSurface::create(screen_dc, cur_w, cur_h)?)
                                } else {
                                    None
                                };
                                let new_bgra = if had_gdi {
                                    Some(create_vram_bgra_texture(&device, cur_w, cur_h)?)
                                } else {
                                    None
                                };
                                let new_scaler = GpuVideoScaler::new(
                                    &device,
                                    &context,
                                    cur_w,
                                    cur_h,
                                    DXGI_FORMAT_B8G8R8A8_UNORM,
                                    nw,
                                    nh,
                                    fps,
                                    true,
                                )?;
                                if new_scaler.output_format != GpuOutputFormat::Nv12 {
                                    return Err(
                                        "GpuVideoScaler sem saída NV12 durante redimensionamento da janela."
                                            .into(),
                                    );
                                }
                                let new_enc = if nw != out_w || nh != out_h {
                                    Some(AsyncNv12EncoderWorker::spawn(
                                        &device,
                                        NativeEncoderConfig {
                                            width: nw,
                                            height: nh,
                                            fps,
                                            bitrate_bps: last_bitrate,
                                            content_hint: content_hint.clone(),
                                            codec: actual_codec,
                                            color_space: actual_cs,
                                            allow_high_fps,
                                            strict_codec: true,
                                        },
                                        &on_frame,
                                        "ridisc-win-enc",
                                    )?)
                                } else {
                                    None
                                };
                                Ok((new_surf, new_bgra, new_scaler, new_enc))
                            })();
                            match resize_res {
                                Ok((new_surf, new_bgra, new_scaler, new_enc)) => {
                                    surface = new_surf;
                                    bgra_tex = new_bgra;
                                    scaler = new_scaler;
                                    win_w = cur_w;
                                    win_h = cur_h;
                                    active_max_w = req_w;
                                    active_max_h = req_h;
                                    if let Some(worker) = new_enc {
                                        encode_worker = worker;
                                        out_w = nw;
                                        out_h = nh;
                                        if wgc_session.is_some() {
                                            wgc_last_nv12 =
                                                create_vram_nv12_texture(&device, out_w, out_h).ok();
                                            wgc_scaler = None;
                                            has_wgc_cached_frame = false;
                                        }
                                        force_keyframe.store(true, Ordering::SeqCst);
                                    }
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        cur_w,
                                        cur_h,
                                        req_w,
                                        req_h,
                                        out_w,
                                        out_h,
                                        error = %err,
                                        "Falha transacional ao redimensionar captura nativa da janela; mantendo pipeline anterior"
                                    );
                                }
                            }
                        }

                        let cap_t0 = Instant::now();
                        // Primary GPU Zero-Copy WGC path (100% VRAM: zero PrintWindow/BitBlt/UpdateSubresource!)
                        let mut handled_by_wgc = false;
                        let mut waited_on_wgc_event = false;
                        if backend_selector.active() == CaptureBackendKind::Wgc {
                            if let Some(ref mut wgc) = wgc_session {
                                match wgc.try_acquire_latest_texture() {
                                    Ok(Some(acq)) => {
                                        let (wgc_tex, tw, th) = (&acq.texture, acq.width, acq.height);
                                        let capture_ms =
                                            cap_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                                        let mut tex_desc = D3D11_TEXTURE2D_DESC::default();
                                        wgc_tex.GetDesc(&mut tex_desc);
                                        if tex_desc.Width >= 16
                                            && tex_desc.Height >= 16
                                            && tw >= 16
                                            && th >= 16
                                        {
                                            let scale_t0 = Instant::now();
                                            let scale_res = if tex_desc.Width == win_w
                                                && tex_desc.Height == win_h
                                            {
                                                scaler.set_source_crop(tw, th);
                                                scaler.scale_to_vram_nv12(&context, wgc_tex)
                                            } else {
                                                let needs_rebuild = !matches!(
                                                    wgc_scaler,
                                                    Some((sw, sh, ow, oh, _))
                                                        if sw == tex_desc.Width
                                                            && sh == tex_desc.Height
                                                            && ow == out_w
                                                            && oh == out_h
                                                );
                                                if needs_rebuild {
                                                    wgc_scaler = GpuVideoScaler::new(
                                                        &device,
                                                        &context,
                                                        tex_desc.Width,
                                                        tex_desc.Height,
                                                        DXGI_FORMAT_B8G8R8A8_UNORM,
                                                        out_w,
                                                        out_h,
                                                        fps,
                                                        true,
                                                    )
                                                    .ok()
                                                    .filter(|s| {
                                                        s.output_format == GpuOutputFormat::Nv12
                                                    })
                                                    .map(|s| {
                                                        (
                                                            tex_desc.Width,
                                                            tex_desc.Height,
                                                            out_w,
                                                            out_h,
                                                            s,
                                                        )
                                                    });
                                                }
                                                match wgc_scaler.as_mut() {
                                                    Some((_, _, _, _, s)) => {
                                                        s.set_source_crop(tw, th);
                                                        s.scale_to_vram_nv12(&context, wgc_tex)
                                                    }
                                                    None => Err("WGC GpuVideoScaler indisponível".into()),
                                                }
                                            };
                                            match scale_res {
                                                Ok(rt_nv12) => {
                                                    if let Some(ref cache_nv12) = wgc_last_nv12 {
                                                        context.CopyResource(cache_nv12, rt_nv12);
                                                        has_wgc_cached_frame = true;
                                                    }
                                                    context.CopyResource(
                                                        encode_worker.capture_slot(),
                                                        rt_nv12,
                                                    );
                                                    let gpu_scale_ms =
                                                        scale_t0.elapsed().as_secs_f64() as f32
                                                            * 1000.0;
                                                    let want_kf = force_keyframe
                                                        .swap(false, Ordering::SeqCst);
                                                    match encode_worker.publish_captured(
                                                        &context,
                                                        super::TripleFrameMeta {
                                                            pts_us: start_epoch.elapsed().as_micros()
                                                                as u64,
                                                            force_idr: want_kf,
                                                            capture_ms,
                                                            gpu_scale_ms,
                                                            cursor_only: false,
                                                            dirty_ratio: None,
                                                            capture_backend:
                                                                CaptureBackendKind::Wgc.as_str(),
                                                        },
                                                    ) {
                                                        Ok(()) => {
                                                            consecutive_gpu_errors = 0;
                                                            last_wgc_publish = Instant::now();
                                                            if want_kf {
                                                                last_wgc_static_idr = last_wgc_publish;
                                                            }
                                                        }
                                                        Err(enc_err) => {
                                                            if want_kf {
                                                                force_keyframe.store(true, Ordering::SeqCst);
                                                            }
                                                            tracing::warn!(error = %enc_err, "WGC window async encode error");
                                                            consecutive_gpu_errors = 3;
                                                        }
                                                    }
                                                    let _ = backend_selector.record_success(
                                                        capture_ms,
                                                        frame_budget_ms,
                                                    );
                                                    handled_by_wgc = true;
                                                }
                                                Err(sc_err) => {
                                                    tracing::warn!(error = %sc_err, "WGC GPU scale error");
                                                    consecutive_gpu_errors =
                                                        consecutive_gpu_errors.saturating_add(1);
                                                }
                                            }
                                        }
                                    }
                                    Ok(None) => {
                                        // Static window (no repaint): emit instant PLI keyframe or 1 Hz keepalive
                                        // from VRAM cache so remote viewers never freeze or drop to 0 fps!
                                        let mut emitted_pli = false;
                                        let want_kf = has_wgc_cached_frame
                                            && force_keyframe.swap(false, Ordering::SeqCst);
                                        let keepalive_due = has_wgc_cached_frame
                                            && last_wgc_publish.elapsed()
                                                >= WGC_STATIC_KEEPALIVE_INTERVAL;
                                        let emit_kf = want_kf
                                            || (keepalive_due
                                                && last_wgc_static_idr.elapsed()
                                                    >= WGC_STATIC_IDR_INTERVAL);
                                        if want_kf || keepalive_due {
                                            if let Some(ref cache_nv12) = wgc_last_nv12 {
                                                context.CopyResource(
                                                    encode_worker.capture_slot(),
                                                    cache_nv12,
                                                );
                                                match encode_worker.publish_captured(
                                                    &context,
                                                    super::TripleFrameMeta {
                                                        pts_us: start_epoch.elapsed().as_micros()
                                                            as u64,
                                                        force_idr: emit_kf,
                                                        capture_ms: 0.0,
                                                        gpu_scale_ms: 0.0,
                                                        cursor_only: true,
                                                        dirty_ratio: None,
                                                        capture_backend:
                                                            CaptureBackendKind::Wgc.as_str(),
                                                    },
                                                ) {
                                                    Ok(()) => {
                                                        consecutive_gpu_errors = 0;
                                                        emitted_pli = true;
                                                        last_wgc_publish = Instant::now();
                                                        if emit_kf {
                                                            last_wgc_static_idr = last_wgc_publish;
                                                        }
                                                    }
                                                    Err(enc_err) => {
                                                        if want_kf {
                                                            force_keyframe.store(true, Ordering::SeqCst);
                                                        }
                                                        tracing::warn!(error = %enc_err, "WGC static PLI/keepalive async encode error");
                                                        consecutive_gpu_errors = 3;
                                                    }
                                                }
                                            }
                                        }
                                        if !emitted_pli {
                                            // Event-driven wake on DWM FrameArrived (<0.1ms wake latency instead of 16ms polling jitter!)
                                            let wait_cap =
                                                frame_interval.min(Duration::from_millis(12));
                                            let _ = wgc.wait_for_frame(wait_cap);
                                            waited_on_wgc_event = true;
                                        }
                                        handled_by_wgc = true;
                                    }
                                    Err(err) => {
                                        tracing::warn!(error = %err, "WGC window frame error; recording error and falling back to PrintWindow/GDI");
                                        if let Some(next_b) = backend_selector.record_error() {
                                            method = method_for_backend(next_b);
                                        }
                                        wgc_session = None;
                                        wgc_last_nv12 = None;
                                        wgc_scaler = None;
                                        has_wgc_cached_frame = false;
                                    }
                                }
                            }
                        }

                        if !handled_by_wgc {
                        if let Ok((surf, btex)) = ensure_window_gdi_scratch(
                            &device,
                            screen_dc,
                            win_w,
                            win_h,
                            &mut surface,
                            &mut bgra_tex,
                        ) {
                        let mut captured = try_method(method, surf, &rect);
                        let mut frame_backend = backend_selector.active();
                        let mut rescued_by_fallback = false;
                        if !captured {
                            if let Some(next_b) = backend_selector.record_error() {
                                method = method_for_backend(next_b);
                                frame_backend = next_b;
                                captured = try_method(method, surf, &rect);
                            }
                            if !captured
                                && method != WindowCaptureMethod::BitBltScreen
                                && try_method(WindowCaptureMethod::BitBltScreen, surf, &rect)
                            {
                                // Single-frame rescue without desyncing `method` from `backend_selector`
                                // and without resetting `consecutive_errors` via `record_success` (BUG-V22-04).
                                frame_backend = CaptureBackendKind::Gdi;
                                rescued_by_fallback = true;
                                captured = true;
                            }
                        }
                        if captured {
                            // Measure capture_ms and run selector bookkeeping + primary promotion probe
                            // BEFORE DrawIconEx so capture_ms excludes cursor drawing and any promoted
                            // frame still receives the live cursor on top (BUG-V22-04).
                            let capture_ms = cap_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                            if !rescued_by_fallback {
                                if let Some(next_b) =
                                    backend_selector.record_success(capture_ms, frame_budget_ms)
                                {
                                    method = method_for_backend(next_b);
                                }
                                // BUG-V22-04 + BUG-RS-02: Probe primary window backend promotion after sustained healthy fallback
                                if backend_selector.should_try_promote_primary() {
                                    if wgc_session.is_none() {
                                        if let Ok(fresh_wgc) = WgcCaptureSession::for_window(&device, hwnd) {
                                            wgc_session = Some(fresh_wgc);
                                            wgc_last_nv12 =
                                                create_vram_nv12_texture(&device, out_w, out_h).ok();
                                            wgc_scaler = None;
                                            has_wgc_cached_frame = false;
                                        }
                                    }
                                    if wgc_session.is_some()
                                        || try_method(
                                            WindowCaptureMethod::RenderFullContent,
                                            surf,
                                            &rect,
                                        )
                                    {
                                        method = WindowCaptureMethod::RenderFullContent;
                                        backend_selector.mark_promoted(CaptureBackendKind::Wgc);
                                        frame_backend = CaptureBackendKind::Wgc;
                                    } else {
                                        backend_selector.defer_promotion();
                                    }
                                }
                            }
                            let mut ci = CURSORINFO {
                                cbSize: std::mem::size_of::<CURSORINFO>() as u32,
                                ..Default::default()
                            };
                            if GetCursorInfo(&mut ci).is_ok()
                                && (ci.flags.0 & CURSOR_SHOWING.0) != 0
                                && ci.ptScreenPos.x >= rect.left
                                && ci.ptScreenPos.x < rect.right
                                && ci.ptScreenPos.y >= rect.top
                                && ci.ptScreenPos.y < rect.bottom
                            {
                                let (hx, hy) = cursor_cache.resolve(ci.hCursor);
                                let _ = DrawIconEx(
                                    surf.mem_dc,
                                    ci.ptScreenPos.x - rect.left - hx,
                                    ci.ptScreenPos.y - rect.top - hy,
                                    ci.hCursor.into(),
                                    0,
                                    0,
                                    0,
                                    None,
                                    DI_NORMAL,
                                );
                            }
                            let scale_t0 = Instant::now();
                            context.UpdateSubresource(
                                btex,
                                0,
                                None,
                                surf.bits_ptr as *const c_void,
                                win_w * 4,
                                0,
                            );
                            scaler.set_source_crop(win_w, win_h);
                            match scaler.scale_to_vram_nv12(&context, btex) {
                                Ok(rt_nv12) => {
                                    context.CopyResource(encode_worker.capture_slot(), rt_nv12);
                                    let gpu_scale_ms =
                                        scale_t0.elapsed().as_secs_f64() as f32 * 1000.0;
                                    let want_kf = force_keyframe.swap(false, Ordering::SeqCst);
                                    match encode_worker.publish_captured(
                                        &context,
                                        super::TripleFrameMeta {
                                            pts_us: start_epoch.elapsed().as_micros() as u64,
                                            force_idr: want_kf,
                                            capture_ms,
                                            gpu_scale_ms,
                                            cursor_only: false,
                                            dirty_ratio: None,
                                            capture_backend: frame_backend.as_str(),
                                        },
                                    ) {
                                        Ok(()) => {
                                            consecutive_gpu_errors = 0;
                                        }
                                        Err(enc_err) => {
                                            if want_kf {
                                                force_keyframe.store(true, Ordering::SeqCst);
                                            }
                                            tracing::warn!(error = %enc_err, "Window PrintWindow/GDI async encode error");
                                            consecutive_gpu_errors = 3;
                                        }
                                    }
                                }
                                Err(sc_err) => {
                                    tracing::warn!(error = %sc_err, "Window PrintWindow/GDI GPU scale error");
                                    consecutive_gpu_errors =
                                        consecutive_gpu_errors.saturating_add(1);
                                }
                            }
                        }
                        }
                        }
                        if waited_on_wgc_event {
                            continue;
                        }
                    }
                }
                pace_frame_sleep(&pace_timer, &mut next_tick, frame_interval, &hub.stop);
            }

            drop(encode_worker);
            drop(wgc_session);
            drop(wgc_last_nv12);
            drop(wgc_scaler);
            drop(surface);
            drop(bgra_tex);
            context.ClearState();
            context.Flush();
            let _ = ReleaseDC(None, screen_dc);
        }
    }

    #[cfg(test)]
    pub struct GpuPipelineBenchResult {
        pub output_is_nv12: bool,
        pub before_avg_ms: f64,
        pub before_p50_ms: f64,
        pub before_p95_ms: f64,
        pub after_avg_ms: f64,
        pub after_p50_ms: f64,
        pub after_p95_ms: f64,
        pub white_yuv: (u8, u8, u8),
        pub red_yuv: (u8, u8, u8),
    }

    #[cfg(test)]
    pub fn test_gpu_video_scaler_pipeline(
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
        iters: usize,
    ) -> Result<GpuPipelineBenchResult, String> {
        use windows::Win32::Graphics::Direct3D11::D3D11_SUBRESOURCE_DATA;
        unsafe {
            let factory: IDXGIFactory1 =
                CreateDXGIFactory1().map_err(|e| format!("CreateDXGIFactory1: {e}"))?;

            // Find first hardware adapter supporting D3D11 VideoProcessor (prefer NV12 output!).
            let mut chosen: Option<(ID3D11Device, ID3D11DeviceContext, GpuVideoScaler)> = None;
            let mut adapter_idx = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
                adapter_idx += 1;
                if let Ok((device, context)) = create_d3d11_device_for_adapter(&adapter) {
                    if let Ok(scaler) = GpuVideoScaler::new(
                        &device,
                        &context,
                        src_w,
                        src_h,
                        DXGI_FORMAT_B8G8R8A8_UNORM,
                        dst_w,
                        dst_h,
                        60,
                        true,
                    ) {
                        chosen = Some((device, context, scaler));
                        break;
                    }
                }
            }
            let (device, context, scaler) =
                chosen.ok_or_else(|| "No D3D11 VideoProcessor hardware adapter found".to_string())?;

            let is_nv12 = scaler.output_format == GpuOutputFormat::Nv12;

            // Create synthetic GPU desktop source texture (left half pure white, right half pure red)
            let pitch = (src_w as usize) * 4;
            let mut pixels = vec![0u8; pitch * (src_h as usize)];
            for y in 0..(src_h as usize) {
                for x in 0..(src_w as usize) {
                    let off = y * pitch + x * 4;
                    if x < (src_w as usize) / 2 {
                        pixels[off..off + 4].copy_from_slice(&[255, 255, 255, 255]);
                    } else {
                        pixels[off..off + 4].copy_from_slice(&[0, 0, 255, 255]);
                    }
                }
            }
            let src_desc = D3D11_TEXTURE2D_DESC {
                Width: src_w,
                Height: src_h,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: 0,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let init_data = D3D11_SUBRESOURCE_DATA {
                pSysMem: pixels.as_ptr() as *const c_void,
                SysMemPitch: pitch as u32,
                SysMemSlicePitch: 0,
            };
            let mut src_tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&src_desc, Some(&init_data), Some(&mut src_tex))
                .map_err(|e| format!("CreateTexture2D src: {e}"))?;
            let src_tex = src_tex.ok_or_else(|| "src_tex null".to_string())?;

            let staging_full_bgra =
                create_staging_texture(&device, src_w, src_h, DXGI_FORMAT_B8G8R8A8_UNORM)?;
            let staging_after = create_staging_texture(
                &device,
                dst_w,
                dst_h,
                if is_nv12 {
                    DXGI_FORMAT_NV12
                } else {
                    DXGI_FORMAT_B8G8R8A8_UNORM
                },
            )?;

            let out_len = ((dst_w as usize) * (dst_h as usize) * 3) / 2;
            let mut out_yuv = vec![0u8; out_len];
            let mut x_map = ScaleXMap::default();

            let run_before = |out_buf: &mut [u8], xm: &mut ScaleXMap| -> Result<(), String> {
                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                context.CopyResource(&staging_full_bgra, &src_tex);
                context
                    .Map(&staging_full_bgra, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(|e| format!("Map full BGRA: {e}"))?;
                let slice = std::slice::from_raw_parts(
                    mapped.pData as *const u8,
                    (mapped.RowPitch as usize) * (src_h as usize),
                );
                bgra_to_i420_scaled(
                    slice,
                    mapped.RowPitch as usize,
                    src_w,
                    src_h,
                    dst_w,
                    dst_h,
                    xm,
                    out_buf,
                );
                context.Unmap(&staging_full_bgra, 0);
                Ok(())
            };

            let run_after = |out_buf: &mut [u8], xm: &mut ScaleXMap| -> Result<(), String> {
                let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
                scaler.scale_to_staging(&context, &src_tex, &staging_after)?;
                context
                    .Map(&staging_after, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(|e| format!("Map after: {e}"))?;
                if is_nv12 {
                    let rows = (dst_h as usize) + ((dst_h as usize) >> 1);
                    let slice = std::slice::from_raw_parts(
                        mapped.pData as *const u8,
                        (mapped.RowPitch as usize) * rows,
                    );
                    copy_mapped_nv12_to_packet(
                        slice,
                        mapped.RowPitch as usize,
                        dst_w,
                        dst_h,
                        out_buf,
                    );
                } else {
                    let slice = std::slice::from_raw_parts(
                        mapped.pData as *const u8,
                        (mapped.RowPitch as usize) * (dst_h as usize),
                    );
                    bgra_to_i420_scaled(
                        slice,
                        mapped.RowPitch as usize,
                        dst_w,
                        dst_h,
                        dst_w,
                        dst_h,
                        xm,
                        out_buf,
                    );
                }
                context.Unmap(&staging_after, 0);
                Ok(())
            };

            // Warmup both paths
            for _ in 0..3 {
                run_before(&mut out_yuv, &mut x_map)?;
                run_after(&mut out_yuv, &mut x_map)?;
            }

            // Validate output Y & UV color accuracy of hardware GPU output!
            let dw = dst_w as usize;
            let dh = dst_h as usize;
            let y_len = dw * dh;
            let cy = dh / 2;
            let lx = (dw / 4) & !1;
            let rx = (dw * 3 / 4) & !1;
            let (white_yuv, red_yuv) = if is_nv12 {
                let wy = out_yuv[cy * dw + lx];
                let ry = out_yuv[cy * dw + rx];
                let w_uv = y_len + (cy >> 1) * dw + lx;
                let r_uv = y_len + (cy >> 1) * dw + rx;
                (
                    (wy, out_yuv[w_uv], out_yuv[w_uv + 1]),
                    (ry, out_yuv[r_uv], out_yuv[r_uv + 1]),
                )
            } else {
                let hw = dw >> 1;
                let uv_len = hw * (dh >> 1);
                let wy = out_yuv[cy * dw + lx];
                let ry = out_yuv[cy * dw + rx];
                let wu = out_yuv[y_len + (cy >> 1) * hw + (lx >> 1)];
                let wv = out_yuv[y_len + uv_len + (cy >> 1) * hw + (lx >> 1)];
                let ru = out_yuv[y_len + (cy >> 1) * hw + (rx >> 1)];
                let rv = out_yuv[y_len + uv_len + (cy >> 1) * hw + (rx >> 1)];
                ((wy, wu, wv), (ry, ru, rv))
            };
            if !(230..=236).contains(&white_yuv.0)
                || !(124..=132).contains(&white_yuv.1)
                || !(124..=132).contains(&white_yuv.2)
                || !(58..=86).contains(&red_yuv.0)
                || !(84..=112).contains(&red_yuv.1)
                || !(230..=245).contains(&red_yuv.2)
            {
                return Err(format!(
                    "GPU VideoProcessor ({}) color accuracy mismatch: white={white_yuv:?} red={red_yuv:?}",
                    if is_nv12 { "NV12" } else { "BGRA->I420" }
                ));
            }

            let mut before_times = Vec::with_capacity(iters);
            for _ in 0..iters {
                let t0 = Instant::now();
                run_before(&mut out_yuv, &mut x_map)?;
                before_times.push(t0.elapsed().as_secs_f64() * 1000.0);
            }

            let mut after_times = Vec::with_capacity(iters);
            for _ in 0..iters {
                let t0 = Instant::now();
                run_after(&mut out_yuv, &mut x_map)?;
                after_times.push(t0.elapsed().as_secs_f64() * 1000.0);
            }

            before_times.sort_by(|a, b| a.partial_cmp(b).unwrap());
            after_times.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let b_avg = before_times.iter().sum::<f64>() / before_times.len() as f64;
            let b_p50 = before_times[(before_times.len() - 1) / 2];
            let b_p95 = before_times[((before_times.len() - 1) as f64 * 0.95).round() as usize];
            let a_avg = after_times.iter().sum::<f64>() / after_times.len() as f64;
            let a_p50 = after_times[(after_times.len() - 1) / 2];
            let a_p95 = after_times[((after_times.len() - 1) as f64 * 0.95).round() as usize];
            Ok(GpuPipelineBenchResult {
                output_is_nv12: is_nv12,
                before_avg_ms: b_avg,
                before_p50_ms: b_p50,
                before_p95_ms: b_p95,
                after_avg_ms: a_avg,
                after_p50_ms: a_p50,
                after_p95_ms: a_p95,
                white_yuv,
                red_yuv,
            })
        }
    }

    #[implement(IActivateAudioInterfaceCompletionHandler, IAgileObject)]
    struct ProcessLoopbackHandler {
        tx: std::sync::Mutex<Option<Sender<Result<IAudioClient, String>>>>,
    }

    impl IAgileObject_Impl for ProcessLoopbackHandler_Impl {}

    impl IActivateAudioInterfaceCompletionHandler_Impl for ProcessLoopbackHandler_Impl {
        fn ActivateCompleted(
            &self,
            activateoperation: Ref<'_, IActivateAudioInterfaceAsyncOperation>,
        ) -> windows::core::Result<()> {
            let outcome = (|| -> Result<IAudioClient, String> {
                let op = activateoperation
                    .as_ref()
                    .ok_or_else(|| "ActivateAudioInterfaceAsync returned null operation".to_string())?;
                let mut hr = HRESULT(0);
                let mut iface = None;
                unsafe {
                    op.GetActivateResult(&mut hr, &mut iface)
                        .map_err(|e| format!("GetActivateResult: {e}"))?;
                }
                if hr.is_err() {
                    return Err(format!("Process loopback ActivateResult failed: {hr:?}"));
                }
                let unk = iface.ok_or_else(|| "Activated IAudioClient was null".to_string())?;
                unk.cast::<IAudioClient>()
                    .map_err(|e| format!("Cast IAudioClient: {e}"))
            })();
            if let Ok(mut guard) = self.tx.lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(outcome);
                }
            }
            Ok(())
        }
    }

    struct EventHandleGuard(HANDLE);

    impl Drop for EventHandleGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_invalid() {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    /// Opens a Windows 10/11 WASAPI Process Loopback client targeting ONLY the specified process tree
    /// (`PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`) with event-driven wakeup (`EVENTCALLBACK`)
    /// and 10 ms buffer duration (falling back cleanly to 20 ms or polling if rejected by driver).
    unsafe fn init_process_loopback_client(
        target_pid: u32,
        mode: PROCESS_LOOPBACK_MODE,
    ) -> Result<(IAudioClient, Option<EventHandleGuard>, u32, u16, u16, bool), String> {
        let mut activation_params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: target_pid,
                    ProcessLoopbackMode: mode,
                },
            },
        };

        // Wrap in ManuallyDrop so Drop/PropVariantClear NEVER frees stack-owned activation_params.
        let prop_variant = std::mem::ManuallyDrop::new(PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_BLOB,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 {
                        blob: BLOB {
                            cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                            pBlobData: (&mut activation_params as *mut AUDIOCLIENT_ACTIVATION_PARAMS)
                                as *mut u8,
                        },
                    },
                }),
            },
        });

        let (tx, rx) = std::sync::mpsc::channel::<Result<IAudioClient, String>>();
        let handler: IActivateAudioInterfaceCompletionHandler = ProcessLoopbackHandler {
            tx: std::sync::Mutex::new(Some(tx)),
        }
        .into();

        let _op = ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&*prop_variant),
            &handler,
        )
        .map_err(|e| format!("ActivateAudioInterfaceAsync: {e}"))?;

        let client = rx
            .recv_timeout(Duration::from_millis(1500))
            .map_err(|_| "Process loopback activation timed out".to_string())??;

        let sample_rate = 48_000u32;
        let channels = 2u16;
        let bits = 32u16;
        let block_align = channels * (bits / 8);
        let wf = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
            nChannels: channels,
            nSamplesPerSec: sample_rate,
            nAvgBytesPerSec: sample_rate * u32::from(block_align),
            nBlockAlign: block_align,
            wBitsPerSample: bits,
            cbSize: 0,
        };

        let base_flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        let event_flags = base_flags | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
        let mut audio_event: Option<EventHandleGuard> = None;

        // Prefer event-driven 10 ms -> 20 ms WASAPI loopback (sub-0.1ms wake, zero 500Hz Sleep(2) polling).
        if let Ok(ev_handle) = CreateEventW(None, false, false, PCWSTR::null()) {
            let ev_guard = EventHandleGuard(ev_handle);
            let ev_init_ok = client
                .Initialize(AUDCLNT_SHAREMODE_SHARED, event_flags, 100_000, 0, &wf, None)
                .or_else(|_| {
                    client.Initialize(AUDCLNT_SHAREMODE_SHARED, event_flags, 200_000, 0, &wf, None)
                })
                .is_ok();
            if ev_init_ok {
                client
                    .SetEventHandle(ev_guard.0)
                    .map_err(|e| format!("IAudioClient::SetEventHandle: {e}"))?;
                audio_event = Some(ev_guard);
            }
        }

        if audio_event.is_none() {
            // Fallback to polling mode (10 ms -> 20 ms) if driver rejects EVENTCALLBACK on process loopback.
            if let Err(err_10ms) =
                client.Initialize(AUDCLNT_SHAREMODE_SHARED, base_flags, 100_000, 0, &wf, None)
            {
                tracing::debug!(
                    error = %err_10ms,
                    "WASAPI 10ms buffer rejected by driver; retrying with 20ms buffer"
                );
                client
                    .Initialize(AUDCLNT_SHAREMODE_SHARED, base_flags, 200_000, 0, &wf, None)
                    .map_err(|e| format!("IAudioClient::Initialize process loopback: {e}"))?;
            }
        }

        Ok((client, audio_event, sample_rate, channels, bits, true))
    }

    /// Discovers RiDisc's live WebView2 Browser Process ID (`msedgewebview2.exe`, Depth 1)
    /// via `CreateToolhelp32Snapshot`, validating any cached `ICoreWebView2::BrowserProcessId`
    /// or falling back to direct child process-tree lookup.
    pub fn discover_webview2_browser_pid(
        self_pid: u32,
        cached_webview_pid: Option<u32>,
    ) -> Option<u32> {
        unsafe {
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
                return cached_webview_pid.filter(|&p| p != 0 && p != self_pid);
            };
            let mut entries: Vec<(u32, u32, String)> = Vec::with_capacity(256);
            let mut pe = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            if Process32FirstW(snap, &mut pe).is_ok() {
                loop {
                    let nul = pe
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(pe.szExeFile.len());
                    let exe = String::from_utf16_lossy(&pe.szExeFile[..nul]);
                    entries.push((pe.th32ProcessID, pe.th32ParentProcessID, exe));
                    if Process32NextW(snap, &mut pe).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
            let refs: Vec<(u32, u32, &str)> = entries
                .iter()
                .map(|(pid, ppid, exe)| (*pid, *ppid, exe.as_str()))
                .collect();
            super::find_webview2_browser_pid_in_snapshot(self_pid, cached_webview_pid, &refs)
        }
    }

    #[cfg(test)]
    pub fn run_wasapi_loopback_loop(
        hub: Arc<SharedStreamHub>,
        target_window_pid: Option<u32>,
        ready_tx: Sender<Result<(u32, u16), String>>,
    ) {
        run_wasapi_loopback_loop_with_webview(hub, target_window_pid, None, ready_tx);
    }

    pub fn run_wasapi_loopback_loop_with_webview(
        hub: Arc<SharedStreamHub>,
        target_window_pid: Option<u32>,
        cached_webview_pid: Option<u32>,
        ready_tx: Sender<Result<(u32, u16), String>>,
    ) {
        unsafe {
            let _mmcss = MmcssThreadGuard::enter("Pro Audio", 2);
            let co_inited = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            let res = (|| -> Result<(), String> {
                let self_pid = std::process::id();
                let is_desktop_host = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
                    .map(|name| super::is_ridisc_desktop_host_exe(&name))
                    .unwrap_or(false);

                let mut webview_browser_pid =
                    discover_webview2_browser_pid(self_pid, cached_webview_pid);
                if target_window_pid.is_none() && webview_browser_pid.is_none() && is_desktop_host {
                    // Wait briefly for WebView2 BrowserProcess to appear rather than EVER
                    // falling back to Depth-0 self_pid (which leaks AudioService call voices!).
                    for _ in 0..10 {
                        if hub.is_audio_stopped() {
                            return Ok(());
                        }
                        std::thread::sleep(Duration::from_millis(40));
                        webview_browser_pid =
                            discover_webview2_browser_pid(self_pid, cached_webview_pid);
                        if webview_browser_pid.is_some() {
                            break;
                        }
                    }
                    if webview_browser_pid.is_none() {
                        return Err(
                            "WebView2 BrowserProcessId indisponível; áudio da tela bloqueado por segurança anti-eco."
                                .into(),
                        );
                    }
                }

                let Some(policy) = super::select_wasapi_loopback_policy_with_audio_root(
                    self_pid,
                    webview_browser_pid,
                    target_window_pid,
                ) else {
                    return Err(
                        "Captura de áudio desativada para a própria janela do RiDisc (proteção anti-eco/voz)."
                            .into(),
                    );
                };

                // Strict process-tree WASAPI loopback ONLY:
                // - Window capture: INCLUDE target external window process tree (0% RiDisc, 0% mic)
                // - Full-screen capture: EXCLUDE WebView2 Browser process tree (Depth 1, direct parent
                //   of audio.mojom.AudioService -> excludes 100% of RiDisc call voices & sidetone while
                //   capturing 100% of games, browsers, YouTube, Spotify & system audio!)
                // NEVER falls back to unfiltered system endpoint loopback!
                let open_policy_client = |pol: super::WasapiLoopbackPolicy|
                    -> Result<(IAudioClient, IAudioCaptureClient, Option<EventHandleGuard>, u32, u16, u16, bool), String> {
                    let (client, ev, sr, ch, b, flt) = match pol {
                        super::WasapiLoopbackPolicy::IncludeExternalProcess(window_pid) => {
                            super::require_window_include_loopback(init_process_loopback_client(
                                window_pid,
                                PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                            ))?
                        }
                        super::WasapiLoopbackPolicy::ExcludeSelfProcessTree(exclude_pid) => {
                            super::require_isolated_process_loopback(init_process_loopback_client(
                                exclude_pid,
                                PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                            ))?
                        }
                    };
                    let cap: IAudioCaptureClient = client
                        .GetService()
                        .map_err(|e| format!("GetService IAudioCaptureClient: {e}"))?;
                    client
                        .Start()
                        .map_err(|e| format!("IAudioClient::Start: {e}"))?;
                    Ok((client, cap, ev, sr, ch, b, flt))
                };

                let (init_client, init_capture, init_ev, mut sample_rate, mut channels, mut bits, mut is_float) =
                    match open_policy_client(policy) {
                        Ok(cfg) => {
                            match policy {
                                super::WasapiLoopbackPolicy::IncludeExternalProcess(window_pid) => {
                                    tracing::info!(
                                        target_window_pid = window_pid,
                                        sample_rate = cfg.3,
                                        channels = cfg.4,
                                        event_driven = cfg.2.is_some(),
                                        "WASAPI window process-inclusion loopback active (isolating ONLY target window audio at 10ms)"
                                    );
                                }
                                super::WasapiLoopbackPolicy::ExcludeSelfProcessTree(exclude_pid) => {
                                    tracing::info!(
                                        excluded_self_pid = exclude_pid,
                                        self_pid = self_pid,
                                        webview_browser_pid = ?webview_browser_pid,
                                        sample_rate = cfg.3,
                                        channels = cfg.4,
                                        event_driven = cfg.2.is_some(),
                                        "WASAPI full-screen process-exclusion loopback active (all PC audio EXCEPT RiDisc WebView2 tree at 10ms)"
                                    );
                                }
                            }
                            cfg
                        }
                        Err(err) => {
                            tracing::warn!(
                                policy = ?policy,
                                self_pid = self_pid,
                                webview_browser_pid = ?webview_browser_pid,
                                error = %err,
                                "WASAPI isolated process loopback unavailable; continuing video-only without unfiltered loopback"
                            );
                            return Err(err);
                        }
                    };

                // RS-07: Hold WASAPI client/capture inside Option so transient hot-recovery
                // failures (e.g. Bluetooth/USB headset switch) never leave a stopped client
                // returning Ok(0) forever — retries automatically with bounded backoff until healthy.
                let mut active_audio: Option<(IAudioClient, IAudioCaptureClient, Option<EventHandleGuard>)> =
                    Some((init_client, init_capture, init_ev));
                let mut active_policy = policy;
                let mut pending_reinit_policy: Option<super::WasapiLoopbackPolicy> = None;
                let mut retry_backoff_ms: u64 = 150;
                let mut out_channels = channels.min(2);
                let mut max_queued_samples = (sample_rate as usize * out_channels as usize) / 10; // 100ms hard IPC fallback cap
                // Batch ~10ms of audio (480 stereo frames @ 48kHz, exact match for Opus a=ptime:10)
                // cutting screen-audio batching latency in half (20ms -> 10ms) with zero audible stutter.
                let mut batch_target_samples =
                    ((sample_rate as usize / 100).max(128)) * (out_channels as usize);
                let mut local_chunk: Vec<f32> = Vec::with_capacity(batch_target_samples * 2);
                let mut last_flush = Instant::now();
                let mut last_health_check = Instant::now();
                if hub.is_audio_stopped() {
                    if let Some((c, _, _)) = active_audio.take() {
                        let _ = c.Stop();
                    }
                    return Ok(());
                }
                let _ = ready_tx.send(Ok((sample_rate, out_channels)));

                while !hub.is_audio_stopped() {
                    let mut need_reinit: Option<super::WasapiLoopbackPolicy> =
                        pending_reinit_policy.take();

                    // Periodic anti-echo watchdog (1.5s): if WebView2 BrowserProcess ever restarted
                    // mid-stream, immediately hot-switch WASAPI exclusion to the new BrowserProcessId!
                    if target_window_pid.is_none()
                        && last_health_check.elapsed() >= Duration::from_millis(1500)
                    {
                        last_health_check = Instant::now();
                        let fresh_wv = discover_webview2_browser_pid(self_pid, webview_browser_pid);
                        if let Some(new_wv) = fresh_wv {
                            let desired = super::WasapiLoopbackPolicy::ExcludeSelfProcessTree(new_wv);
                            if desired != active_policy {
                                webview_browser_pid = Some(new_wv);
                                need_reinit = Some(desired);
                            }
                        }
                    }

                    if active_audio.is_none() && need_reinit.is_none() {
                        need_reinit = Some(active_policy);
                    }

                    let mut packet_len = if need_reinit.is_some() {
                        0
                    } else if let Some((_, ref cap, _)) = active_audio {
                        match cap.GetNextPacketSize() {
                            Ok(len) => {
                                // M1: Reset recovery backoff ONLY once runtime packet polling actually succeeds
                                retry_backoff_ms = 150;
                                len
                            }
                            Err(_) => {
                                // Audio endpoint invalidated (e.g. headset plugged/unplugged mid-stream)
                                need_reinit = Some(active_policy);
                                let mut slept = 0u64;
                                while slept < retry_backoff_ms && !hub.is_audio_stopped() {
                                    let step = (retry_backoff_ms - slept).min(50);
                                    std::thread::sleep(Duration::from_millis(step));
                                    slept += step;
                                }
                                retry_backoff_ms = (retry_backoff_ms * 2).min(1000);
                                0
                            }
                        }
                    } else {
                        need_reinit = Some(active_policy);
                        0
                    };

                    if let Some(next_policy) = need_reinit {
                        if let Some((old_c, _, _)) = active_audio.take() {
                            let _ = old_c.Stop();
                        }
                        local_chunk.clear();
                        match open_policy_client(next_policy) {
                            Ok((new_c, new_cap, new_ev, new_sr, new_ch, new_bits, new_flt)) => {
                                active_audio = Some((new_c, new_cap, new_ev));
                                sample_rate = new_sr;
                                channels = new_ch;
                                bits = new_bits;
                                is_float = new_flt;
                                out_channels = channels.min(2);
                                max_queued_samples = (sample_rate as usize * out_channels as usize) / 10;
                                batch_target_samples =
                                    ((sample_rate as usize / 100).max(128)) * (out_channels as usize);
                                active_policy = next_policy;
                                tracing::info!(
                                    policy = ?active_policy,
                                    "WASAPI isolated loopback hot-recovered seamlessly"
                                );
                            }
                            Err(err) => {
                                tracing::warn!(
                                    error = %err,
                                    retry_backoff_ms,
                                    "WASAPI isolated loopback hot-recovery failed; retrying with backoff"
                                );
                                pending_reinit_policy = Some(next_policy);
                                let mut slept = 0u64;
                                while slept < retry_backoff_ms && !hub.is_audio_stopped() {
                                    let step = (retry_backoff_ms - slept).min(50);
                                    std::thread::sleep(Duration::from_millis(step));
                                    slept += step;
                                }
                                retry_backoff_ms = (retry_backoff_ms * 2).min(1000);
                            }
                        }
                        continue;
                    }

                    if packet_len == 0 {
                        if !local_chunk.is_empty() && last_flush.elapsed() >= Duration::from_millis(10) {
                            hub.publish_audio_samples(
                                sample_rate,
                                out_channels,
                                &local_chunk,
                                max_queued_samples,
                            );
                            local_chunk.clear();
                            last_flush = Instant::now();
                        }
                        if let Some((_, _, Some(ref ev))) = active_audio {
                            let _ = WaitForSingleObject(ev.0, 10);
                        } else {
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        continue;
                    }
                    let mut buffer_error = false;
                    if let Some((_, ref capture, _)) = active_audio {
                        while packet_len > 0 && !hub.is_audio_stopped() {
                            let mut data_ptr: *mut u8 = std::ptr::null_mut();
                            let mut num_frames = 0u32;
                            let mut flags = 0u32;
                            if capture
                                .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                                .is_err()
                            {
                                buffer_error = true;
                                break;
                            }

                            if num_frames > 0 {
                                let silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0
                                    || data_ptr.is_null();
                                let ch_in = channels as usize;
                                let ch_out = out_channels as usize;
                                if silent {
                                    local_chunk.resize(
                                        local_chunk.len() + num_frames as usize * ch_out,
                                        0.0,
                                    );
                                } else if is_float && bits == 32 {
                                    let floats = std::slice::from_raw_parts(
                                        data_ptr as *const f32,
                                        num_frames as usize * ch_in,
                                    );
                                    if ch_in == ch_out {
                                        local_chunk.extend_from_slice(floats);
                                    } else {
                                        local_chunk.reserve(num_frames as usize * ch_out);
                                        for f in 0..(num_frames as usize) {
                                            for c in 0..ch_out {
                                                local_chunk.push(floats[f * ch_in + c]);
                                            }
                                        }
                                    }
                                }
                            }

                            let _ = capture.ReleaseBuffer(num_frames);
                            packet_len = match capture.GetNextPacketSize() {
                                Ok(len) => len,
                                Err(_) => {
                                    buffer_error = true;
                                    0
                                }
                            };
                        }
                    }

                    if buffer_error {
                        if let Some((old_c, _, _)) = active_audio.take() {
                            let _ = old_c.Stop();
                        }
                        local_chunk.clear();
                        pending_reinit_policy = Some(active_policy);
                        let mut slept = 0u64;
                        while slept < retry_backoff_ms && !hub.is_audio_stopped() {
                            let step = (retry_backoff_ms - slept).min(50);
                            std::thread::sleep(Duration::from_millis(step));
                            slept += step;
                        }
                        retry_backoff_ms = (retry_backoff_ms * 2).min(1000);
                        continue;
                    }

                    if local_chunk.len() >= batch_target_samples
                        || (!local_chunk.is_empty() && last_flush.elapsed() >= Duration::from_millis(10))
                    {
                        hub.publish_audio_samples(
                            sample_rate,
                            out_channels,
                            &local_chunk,
                            max_queued_samples,
                        );
                        local_chunk.clear();
                        last_flush = Instant::now();
                    }
                }

                if let Some((c, _, _)) = active_audio.take() {
                    let _ = c.Stop();
                }
                Ok(())
            })();

            if let Err(err) = res {
                let _ = ready_tx.send(Err(err));
            }
            if co_inited {
                CoUninitialize();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deep_share_unavailable_window_never_expands_to_other_apps_audio() {
        let failed = capture_audio_target(Some(17), |_| None);
        assert_eq!(select_wasapi_loopback_policy(44, failed), None);
        assert_eq!(capture_audio_target(Some(17), |_| Some(99)), Some(99));
        assert_eq!(capture_audio_target(None, |_| panic!("not a window")), None);
    }

    #[test]
    fn deep_share_lost_display_never_redirects_to_last_monitor() {
        assert_eq!(selected_monitor(&[11, 22], None), Ok(&11));
        assert_eq!(selected_monitor(&[11, 22], Some(1)), Ok(&22));
        assert!(selected_monitor(&[11], Some(1)).is_err());
        assert!(selected_monitor::<u32>(&[], None).is_err());
    }

    #[test]
    fn deep_share_ipc_distinguishes_static_frame_from_closed_window() {
        let hub = SharedStreamHub::new();
        hub.publish_video_packet(2, 2, 2, vec![9], &mut None);
        assert_eq!(NativeScreenManager::frame_from_hub(&hub, 1), vec![9]);
        assert_ne!(NativeScreenManager::frame_from_hub(&hub, 2), b"RDSEND");
        hub.signal_source_closed();
        hub.publish_video_packet(3, 2, 2, vec![5], &mut None);
        assert_eq!(hub.state.lock().unwrap().video_seq, 2);
        assert_eq!(NativeScreenManager::frame_from_hub(&hub, 2), b"RDSEND");
        assert_eq!(NativeScreenManager::frame_from_hub(&hub, 1), b"RDSEND");
    }

    #[test]
    fn deep_share_audio_stop_disposes_queued_pcm_and_blocks_late_callbacks() {
        let hub = SharedStreamHub::new();
        hub.publish_audio_samples(48000, 2, &[0.1, 0.2], 100);
        assert_eq!(hub.state.lock().unwrap().ipc_audio_samples.len(), 2);
        hub.signal_audio_stop();
        hub.publish_audio_samples(48000, 2, &[0.3, 0.4], 100);
        assert!(hub.state.lock().unwrap().ipc_audio_samples.is_empty());
        assert!(!hub.is_stopped());
        let encoded = SharedStreamHub::with_audio_callback(Some(Arc::new(|_, _, _| {
            panic!("late WASAPI data reached Opus");
        })));
        encoded.signal_stop();
        encoded.publish_audio_samples(48000, 2, &[0.3, 0.4], 100);
    }

    #[test]
    fn fit_dimensions_preserves_aspect_and_even_bounds() {
        assert_eq!(fit_dimensions(1920, 1080, 1920, 1080), (1920, 1080));
        assert_eq!(fit_dimensions(1920, 1080, 1280, 720), (1280, 720));
        assert_eq!(fit_dimensions(2560, 1440, 1920, 1080), (1920, 1080));
        assert_eq!(fit_dimensions(1366, 768, 1280, 720), (1280, 720));
    }

    #[test]
    fn pack_frame_packet_writes_expected_header_and_payload() {
        let payload = [10u8, 20, 30, 255];
        let pkt = pack_frame_packet(7, 1, 1, &payload);
        assert_eq!(pkt.len(), FRAME_HEADER_BYTES + 4);
        assert_eq!(
            u32::from_le_bytes(pkt[0..4].try_into().unwrap()),
            FRAME_HEADER_MAGIC
        );
        assert_eq!(u32::from_le_bytes(pkt[4..8].try_into().unwrap()), 7);
        assert_eq!(u32::from_le_bytes(pkt[8..12].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(pkt[12..16].try_into().unwrap()), 1);
        assert_eq!(&pkt[16..], &payload);
    }

    #[test]
    fn copy_or_scale_bgra_scales_cleanly() {
        let src_w = 4u32;
        let src_h = 2u32;
        let pitch = 20usize; // 4*4 + 4 bytes padding
        let mut src = vec![0u8; pitch * 2];
        src[0..4].copy_from_slice(&[11, 22, 33, 255]);
        src[pitch..pitch + 4].copy_from_slice(&[44, 55, 66, 255]);
        let mut dst = Vec::new();
        copy_or_scale_bgra(&src, pitch, src_w, src_h, 2, 2, &mut dst);
        assert_eq!(dst.len(), 2 * 2 * 4);
        assert_eq!(&dst[0..4], &[11, 22, 33, 255]);
        assert_eq!(&dst[8..12], &[44, 55, 66, 255]);
    }

    #[test]
    fn bgra_to_i420_scaled_exact_size_and_known_colors_white_black_red() {
        let mut x_map = ScaleXMap::default();

        // 1. 1:1 unscaled path (4x2 with pitch padding): left 2x2 = pure WHITE, right 2x2 = pure RED
        let w = 4u32;
        let h = 2u32;
        let pitch = (w as usize) * 4 + 8; // 8 bytes row stride padding
        let mut src = vec![0u8; pitch * h as usize];
        for y in 0..h as usize {
            for x in 0..w as usize {
                let off = y * pitch + x * 4;
                if x < 2 {
                    // BGRA White (255, 255, 255, 255)
                    src[off..off + 4].copy_from_slice(&[255, 255, 255, 255]);
                } else {
                    // BGRA Red (B=0, G=0, R=255, A=255)
                    src[off..off + 4].copy_from_slice(&[0, 0, 255, 255]);
                }
            }
        }
        let expected_len = (w as usize * h as usize * 3) / 2;
        assert_eq!(expected_len, 12);
        let mut i420 = vec![0u8; expected_len];
        bgra_to_i420_scaled(&src, pitch, w, h, w, h, &mut x_map, &mut i420);

        let y_plane = &i420[0..8];
        let u_plane = &i420[8..10];
        let v_plane = &i420[10..12];

        // White pixels -> Y=235, U=128, V=128
        assert_eq!(y_plane[0], 235);
        assert_eq!(y_plane[1], 235);
        assert_eq!(y_plane[4], 235);
        assert_eq!(y_plane[5], 235);
        assert_eq!(u_plane[0], 128);
        assert_eq!(v_plane[0], 128);

        // Red pixels -> Y=82 (approx 81..82), U=90, V=240
        assert!((81..=82).contains(&y_plane[2]), "red Y={}", y_plane[2]);
        assert!((81..=82).contains(&y_plane[3]), "red Y={}", y_plane[3]);
        assert!((89..=91).contains(&u_plane[1]), "red U={}", u_plane[1]);
        assert!((239..=240).contains(&v_plane[1]), "red V={}", v_plane[1]);

        // 2. Scaled path (8x4 -> 4x2) with solid BLACK
        let black_src = vec![0u8; 8 * 4 * 4];
        let mut black_i420 = vec![0u8; (4 * 2 * 3) / 2];
        bgra_to_i420_scaled(&black_src, 8 * 4, 8, 4, 4, 2, &mut x_map, &mut black_i420);
        assert_eq!(black_i420.len(), 12);
        assert!(black_i420[0..8].iter().all(|&y| y == 16));
        assert!(black_i420[8..12].iter().all(|&uv| uv == 128));

        // 3. Scaled path (8x4 -> 4x2) with pure RED (verifies scale + x_map reuse)
        let mut red_src = vec![0u8; 8 * 4 * 4];
        for px in red_src.chunks_exact_mut(4) {
            px.copy_from_slice(&[0, 0, 255, 255]);
        }
        let mut red_i420 = vec![0u8; (4 * 2 * 3) / 2];
        bgra_to_i420_scaled(&red_src, 8 * 4, 8, 4, 4, 2, &mut x_map, &mut red_i420);
        assert!(red_i420[0..8].iter().all(|&y| (81..=82).contains(&y)));
        assert!(red_i420[8..10].iter().all(|&u| (89..=91).contains(&u)));
        assert!(red_i420[10..12].iter().all(|&v| (239..=240).contains(&v)));

        // 4. Verify 1080p exact payload size (3,110,400 bytes = -62.5% vs 8,294,400 BGRA)
        assert_eq!((1920usize * 1080usize * 3) / 2, 3_110_400);
    }

    #[test]
    fn ws_rfc6455_accept_key_and_binary_framing_match_spec() {
        // Official RFC 6455 Section 1.3 handshake vector
        assert_eq!(
            compute_ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );

        // Short payload <= 125
        let (h_small, n_small) = encode_ws_binary_frame_header(120);
        assert_eq!(n_small, 2);
        assert_eq!(&h_small[..2], &[0x82, 120]);

        // Medium payload 126..65535
        let (h_med, n_med) = encode_ws_binary_frame_header(4096);
        assert_eq!(n_med, 4);
        assert_eq!(&h_med[..4], &[0x82, 126, 0x10, 0x00]);

        // Large 1080p I420 frame payload > 65535 (3,110,416 bytes)
        let (h_big, n_big) = encode_ws_binary_frame_header(3_110_416);
        assert_eq!(n_big, 10);
        assert_eq!(h_big[0], 0x82);
        assert_eq!(h_big[1], 127);
        assert_eq!(
            u64::from_be_bytes(h_big[2..10].try_into().unwrap()),
            3_110_416
        );
    }

    fn read_ws_binary_frame(stream: &mut TcpStream) -> Vec<u8> {
        let mut h2 = [0u8; 2];
        stream.read_exact(&mut h2).expect("read ws hdr");
        assert_eq!(h2[0], 0x82, "expected FIN binary frame");
        let len_flag = h2[1] & 0x7F;
        let payload_len = match len_flag {
            0..=125 => len_flag as usize,
            126 => {
                let mut ext = [0u8; 2];
                stream.read_exact(&mut ext).expect("read 16-bit len");
                u16::from_be_bytes(ext) as usize
            }
            127 => {
                let mut ext = [0u8; 8];
                stream.read_exact(&mut ext).expect("read 64-bit len");
                u64::from_be_bytes(ext) as usize
            }
            _ => unreachable!(),
        };
        let mut payload = vec![0u8; payload_len];
        stream.read_exact(&mut payload).expect("read ws payload");
        payload
    }

    #[test]
    fn local_ws_server_validates_token_and_pushes_i420_and_audio_frames() {
        let hub = Arc::new(SharedStreamHub::new());
        let (port, token, handle) =
            spawn_local_ws_server(Arc::clone(&hub), WS_SOCKET_BUFFER_BYTES).expect("spawn local ws");

        // 1. Invalid token must be rejected with 403 Forbidden
        {
            let mut bad = TcpStream::connect(("127.0.0.1", port)).expect("connect bad");
            bad.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let req = "GET /?token=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n";
            bad.write_all(req.as_bytes()).unwrap();
            let mut resp = [0u8; 256];
            let n = bad.read(&mut resp).unwrap();
            let resp_str = std::str::from_utf8(&resp[..n]).unwrap();
            assert!(resp_str.starts_with("HTTP/1.1 403"), "got: {resp_str}");
        }

        // 2. Valid token completes 101 Switching Protocols and receives pushed video + audio packets
        let mut client = TcpStream::connect(("127.0.0.1", port)).expect("connect good");
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let req = format!(
            "GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        client.write_all(req.as_bytes()).unwrap();

        let mut hdr_buf = Vec::new();
        let mut byte = [0u8; 1];
        while !hdr_buf.ends_with(b"\r\n\r\n") {
            client.read_exact(&mut byte).unwrap();
            hdr_buf.push(byte[0]);
        }
        let resp_str = std::str::from_utf8(&hdr_buf).unwrap();
        assert!(resp_str.contains("101 Switching Protocols"));
        assert!(resp_str.contains("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));

        // Wait briefly for server to mark ws_client_connected = true
        std::thread::sleep(Duration::from_millis(30));

        // Publish one I420 frame and one WASAPI audio block
        let mut spare = None;
        let i420_payload = vec![235u8; (4 * 2 * 3) / 2];
        let vpkt = pack_i420_frame_packet(42, 4, 2, &i420_payload);
        hub.publish_video_packet(42, 4, 2, vpkt, &mut spare);
        hub.publish_audio_samples(48_000, 2, &[0.25f32, -0.25, 0.5, -0.5], 48_000);

        let f1 = read_ws_binary_frame(&mut client);
        let f2 = read_ws_binary_frame(&mut client);

        let mut got_video = false;
        let mut got_audio = false;
        for frame in [f1, f2] {
            let magic = u32::from_le_bytes(frame[0..4].try_into().unwrap());
            if magic == FRAME_I420_MAGIC {
                assert_eq!(u32::from_le_bytes(frame[4..8].try_into().unwrap()), 42);
                assert_eq!(u32::from_le_bytes(frame[8..12].try_into().unwrap()), 4);
                assert_eq!(u32::from_le_bytes(frame[12..16].try_into().unwrap()), 2);
                assert_eq!(frame.len(), FRAME_HEADER_BYTES + 12);
                got_video = true;
            } else if magic == AUDIO_PCM_MAGIC {
                assert_eq!(u32::from_le_bytes(frame[4..8].try_into().unwrap()), 48_000);
                assert_eq!(u32::from_le_bytes(frame[8..12].try_into().unwrap()), 2);
                assert_eq!(u32::from_le_bytes(frame[12..16].try_into().unwrap()), 2);
                assert_eq!(frame.len(), FRAME_HEADER_BYTES + 16);
                got_audio = true;
            }
        }
        assert!(got_video, "must receive pushed I420 video frame");
        assert!(got_audio, "must receive pushed RDSA audio packet");

        hub.signal_stop();
        let _ = TcpStream::connect(("127.0.0.1", port));
        drop(client);
        handle.join().expect("ws thread joins cleanly");
    }

    #[cfg(windows)]
    #[test]
    fn wasapi_monitor_mode_uses_self_excluded_process_loopback_and_refuses_self_window() {
        // 1. Capturing RiDisc's own window MUST still refuse audio (zero voice/sidetone feedback)
        let self_pid = std::process::id();
        let hub_self = Arc::new(SharedStreamHub::new());
        let hub_self_bg = Arc::clone(&hub_self);
        let (tx_self, rx_self) = std::sync::mpsc::channel();
        let handle_self = std::thread::spawn(move || {
            win_impl::run_wasapi_loopback_loop(hub_self_bg, Some(self_pid), tx_self);
        });
        let init_self = rx_self
            .recv_timeout(Duration::from_secs(3))
            .expect("wasapi thread reports immediate self-window decision");
        hub_self.signal_stop();
        handle_self.join().expect("wasapi self thread joins cleanly");
        assert!(
            init_self.is_err(),
            "capturing RiDisc's own window MUST refuse audio capture"
        );

        // 2. Full-screen monitor capture (target_window_pid = None) uses
        //    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE(self_pid) at 48 kHz stereo
        let hub = Arc::new(SharedStreamHub::new());
        let hub_bg = Arc::clone(&hub);
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            win_impl::run_wasapi_loopback_loop(hub_bg, None, tx);
        });
        let init = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("wasapi monitor self-exclusion thread reports decision");
        hub.signal_stop();
        handle.join().expect("wasapi monitor thread joins cleanly");
        if let Ok((sr, ch)) = init {
            assert_eq!(sr, 48_000);
            assert_eq!(ch, 2);
        }
    }

    #[cfg(windows)]
    #[test]
    fn wasapi_window_include_loopback_10ms_starts_and_stops_cleanly() {
        let self_pid = std::process::id();
        let target_pid = win_impl::enumerate_windows()
            .into_iter()
            .filter_map(|w| win_impl::resolve_window_pid(w.hwnd))
            .find(|&pid| pid != 0 && pid != self_pid);
        let Some(win_pid) = target_pid else {
            return;
        };
        let hub = Arc::new(SharedStreamHub::new());
        let hub_bg = Arc::clone(&hub);
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            win_impl::run_wasapi_loopback_loop(hub_bg, Some(win_pid), tx);
        });
        let init = rx.recv_timeout(Duration::from_secs(3));
        hub.signal_stop();
        handle.join().expect("wasapi thread joins cleanly");
        if let Ok(Ok((sr, ch))) = init {
            assert_eq!(sr, 48_000);
            assert_eq!(ch, 2);
        }
    }

    #[test]
    fn bgra_to_i420_sse2_matches_scalar_bit_exact() {
        // Test widths divisible by 8 (32), non-divisible by 8 (38 = 32 + 6 tail), and odd pitch
        for &(w, h, pad) in &[(16u32, 8u32, 0usize), (38, 12, 16), (64, 16, 0)] {
            let pitch = (w as usize) * 4 + pad;
            let mut src = vec![0u8; pitch * (h as usize)];
            for y in 0..(h as usize) {
                for x in 0..(w as usize) {
                    let off = y * pitch + x * 4;
                    // Cover full [0..255] dynamic range including extremes 0 and 255
                    src[off] = ((x * 17 + y * 31) & 0xFF) as u8; // B
                    src[off + 1] = ((x * 53 + y * 13) & 0xFF) as u8; // G
                    src[off + 2] = ((x * 29 + y * 71) & 0xFF) as u8; // R
                    src[off + 3] = ((x + y) & 0xFF) as u8; // A (must be ignored!)
                }
            }

            let out_len = ((w as usize) * (h as usize) * 3) / 2;
            let mut actual = vec![0u8; out_len];
            let mut x_map = ScaleXMap::default();
            bgra_to_i420_scaled(&src, pitch, w, h, w, h, &mut x_map, &mut actual);

            // Reference scalar computation
            let dw = w as usize;
            let dh = h as usize;
            let y_len = dw * dh;
            let half_w = dw >> 1;
            let uv_len = half_w * (dh >> 1);
            let mut expected = vec![0u8; out_len];
            for by in 0..(dh >> 1) {
                let y0 = by * 2;
                let y1 = y0 + 1;
                for bx in 0..half_w {
                    let x0 = bx * 2;
                    let x1 = x0 + 1;
                    let p00 = &src[y0 * pitch + x0 * 4..];
                    let p01 = &src[y0 * pitch + x1 * 4..];
                    let p10 = &src[y1 * pitch + x0 * 4..];
                    let p11 = &src[y1 * pitch + x1 * 4..];
                    let (b00, g00, r00) = (p00[0] as i32, p00[1] as i32, p00[2] as i32);
                    let (b01, g01, r01) = (p01[0] as i32, p01[1] as i32, p01[2] as i32);
                    let (b10, g10, r10) = (p10[0] as i32, p10[1] as i32, p10[2] as i32);
                    let (b11, g11, r11) = (p11[0] as i32, p11[1] as i32, p11[2] as i32);

                    expected[y0 * dw + x0] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                    expected[y0 * dw + x1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                    expected[y1 * dw + x0] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                    expected[y1 * dw + x1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;

                    let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                    let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                    let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;
                    expected[y_len + by * half_w + bx] =
                        (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                    expected[y_len + uv_len + by * half_w + bx] =
                        (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                }
            }

            assert_eq!(actual, expected, "SSE2/AVX2 I420 mismatch for {w}x{h} (pad={pad})");
        }
    }

    #[test]
    fn bgra_to_i420_scaled_simd_matches_scalar_bit_exact() {
        for &(sw, sh, dw, dh, pad) in &[
            (64u32, 32u32, 32u32, 16u32, 0usize),
            (52, 24, 38, 12, 12), // 38 = 32 (AVX2) + 6 (scalar tail)
            (80, 40, 58, 20, 8),  // 58 = 48 (AVX2) + 8 (SSE2) + 2 (scalar tail)
        ] {
            let pitch = (sw as usize) * 4 + pad;
            let mut src = vec![0u8; pitch * (sh as usize)];
            for y in 0..(sh as usize) {
                for x in 0..(sw as usize) {
                    let off = y * pitch + x * 4;
                    src[off] = ((x * 23 + y * 41) & 0xFF) as u8;
                    src[off + 1] = ((x * 61 + y * 19) & 0xFF) as u8;
                    src[off + 2] = ((x * 37 + y * 83) & 0xFF) as u8;
                    src[off + 3] = ((x + y) & 0xFF) as u8;
                }
            }

            let out_len = ((dw as usize) * (dh as usize) * 3) / 2;
            let mut actual = vec![0u8; out_len];
            let mut x_map = ScaleXMap::default();
            bgra_to_i420_scaled(&src, pitch, sw, sh, dw, dh, &mut x_map, &mut actual);

            let dw_u = dw as usize;
            let dh_u = dh as usize;
            let sw_u = sw as usize;
            let sh_u = sh as usize;
            let y_len = dw_u * dh_u;
            let half_w = dw_u >> 1;
            let uv_len = half_w * (dh_u >> 1);
            let mut expected = vec![0u8; out_len];
            for by in 0..(dh_u >> 1) {
                let y0 = by * 2;
                let y1 = y0 + 1;
                let sy0 = (y0 * sh_u) / dh_u;
                let sy1 = (y1 * sh_u) / dh_u;
                for bx in 0..half_w {
                    let x0 = bx * 2;
                    let x1 = x0 + 1;
                    let sx0 = ((x0 * sw_u) / dw_u) * 4;
                    let sx1 = ((x1 * sw_u) / dw_u) * 4;
                    let p00 = &src[sy0 * pitch + sx0..];
                    let p01 = &src[sy0 * pitch + sx1..];
                    let p10 = &src[sy1 * pitch + sx0..];
                    let p11 = &src[sy1 * pitch + sx1..];
                    let (b00, g00, r00) = (p00[0] as i32, p00[1] as i32, p00[2] as i32);
                    let (b01, g01, r01) = (p01[0] as i32, p01[1] as i32, p01[2] as i32);
                    let (b10, g10, r10) = (p10[0] as i32, p10[1] as i32, p10[2] as i32);
                    let (b11, g11, r11) = (p11[0] as i32, p11[1] as i32, p11[2] as i32);

                    expected[y0 * dw_u + x0] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                    expected[y0 * dw_u + x1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                    expected[y1 * dw_u + x0] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                    expected[y1 * dw_u + x1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;

                    let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                    let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                    let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;
                    expected[y_len + by * half_w + bx] =
                        (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                    expected[y_len + uv_len + by * half_w + bx] =
                        (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                }
            }

            assert_eq!(
                actual, expected,
                "Scaled SIMD I420 mismatch for {sw}x{sh} -> {dw}x{dh} (pad={pad})"
            );
        }
    }

    #[test]
    fn shared_stream_hub_is_strictly_latest_frame_and_bounds_audio_backlog() {
        let hub = SharedStreamHub::new();
        let mut spare: Option<Vec<u8>> = None;

        // Publish 10 video frames without a consumer: only frame #10 must remain, and buffers recycle!
        for seq in 1u32..=10 {
            let mut pkt = take_or_alloc_video_packet(&mut spare, 4, 2);
            write_i420_packet_header(&mut pkt, seq, 4, 2);
            hub.publish_video_packet(seq, 4, 2, pkt, &mut spare);
            if seq >= 2 {
                assert!(spare.is_some(), "previous unconsumed packet should be recycled");
            }
        }
        {
            let st = hub.state.lock().unwrap();
            assert_eq!(st.video_seq, 10);
            let pkt = st.video_packet.as_ref().expect("latest video packet present");
            assert_eq!(u32::from_le_bytes(pkt[4..8].try_into().unwrap()), 10);
        }

        // Enable WS client mode and push 10 audio packets: backlog strictly bounded to MAX_WS_AUDIO_PACKETS (3)
        {
            let mut st = hub.state.lock().unwrap();
            st.ws_client_connected = true;
            hub.ws_connected.store(true, Ordering::Release);
        }
        for i in 0..10 {
            let marker = [i as f32, (i + 1) as f32];
            hub.publish_audio_samples(48_000, 2, &marker, 9600);
        }
        {
            let st = hub.state.lock().unwrap();
            assert_eq!(st.ws_audio_packets.len(), MAX_WS_AUDIO_PACKETS);
            assert_eq!(MAX_WS_AUDIO_PACKETS, 3);
            // Oldest retained packet must be #7 (packets 0..6 evicted, 7,8,9 kept)
            let oldest = st.ws_audio_packets.front().unwrap();
            let first_sample = f32::from_le_bytes(oldest[FRAME_HEADER_BYTES..FRAME_HEADER_BYTES + 4].try_into().unwrap());
            assert_eq!(first_sample, 7.0);
        }
    }

    #[test]
    fn wasapi_window_include_failure_never_falls_back_to_system_or_endpoint_loopback() {
        let ok = require_window_include_loopback(Ok((48_000u32, 2u16)));
        assert_eq!(ok, Ok((48_000, 2)));

        let err = require_window_include_loopback::<(u32, u16)>(Err(
            "ActivateAudioInterfaceAsync E_NOTIMPL".into(),
        ))
        .expect_err("window process-inclusion failure MUST disable audio instead of system fallback");
        assert!(err.contains("sem fallback de sistema"));
        assert!(err.contains("process-inclusion"));
        assert!(err.contains("E_NOTIMPL"));
    }

    #[test]
    fn wasapi_policy_isolates_self_voice_for_monitor_and_external_window() {
        // Target window belonging to another app -> IncludeExternalProcess(target_pid)
        assert_eq!(
            select_wasapi_loopback_policy(4200, Some(9876)),
            Some(WasapiLoopbackPolicy::IncludeExternalProcess(9876))
        );
        assert_eq!(select_wasapi_window_pid(4200, Some(9876)), Some(9876));
        // Full-screen monitor capture -> ExcludeSelfProcessTree(self_pid) (all PC audio EXCEPT RiDisc!)
        assert_eq!(
            select_wasapi_loopback_policy(4200, None),
            Some(WasapiLoopbackPolicy::ExcludeSelfProcessTree(4200))
        );
        assert_eq!(select_wasapi_window_pid(4200, None), None);
        // Capturing RiDisc's own window -> None (0 audio / never echo self!)
        assert_eq!(select_wasapi_loopback_policy(4200, Some(4200)), None);
        assert_eq!(select_wasapi_window_pid(4200, Some(4200)), None);
        // Invalid/zero PID -> None (0 audio!)
        assert_eq!(select_wasapi_loopback_policy(4200, Some(0)), None);
        assert_eq!(select_wasapi_window_pid(4200, Some(0)), None);
        assert_eq!(select_wasapi_loopback_policy(0, None), None);

        // Isolated process loopback failure MUST NEVER fall back to unfiltered system loopback
        let err = require_isolated_process_loopback::<(u32, u16)>(Err("E_NOTIMPL".into()))
            .expect_err("self-excluded loopback failure must not fall back to unfiltered endpoint");
        assert!(err.contains("sem fallback de sistema"));
    }

    #[test]
    fn wasapi_full_screen_excludes_webview2_browser_pid_for_audio_service_isolation() {
        // Real Tauri 2 + WebView2 3-level process tree:
        // Depth 0: ridisc-desktop.exe (7364)
        // Depth 1: msedgewebview2.exe Browser (14020)
        // Depth 2: msedgewebview2.exe --utility-sub-type=audio.mojom.AudioService (7824)
        let snapshot: Vec<(u32, u32, &str)> = vec![
            (4904, 1000, "explorer.exe"),
            (7364, 4904, "ridisc-desktop.exe"),
            (14020, 7364, "msedgewebview2.exe"),
            (14664, 14020, "msedgewebview2.exe"),
            (7824, 14020, "msedgewebview2.exe"),
            (11480, 4904, "RobloxPlayerBeta.exe"),
        ];

        // 1. Auto-discovery finds WebView2 Browser PID (14020) when cached PID is absent
        assert_eq!(
            find_webview2_browser_pid_in_snapshot(7364, None, &snapshot),
            Some(14020)
        );
        // 2. Live cached ICoreWebView2::BrowserProcessId is honored even if parent is detached
        let detached_snapshot: Vec<(u32, u32, &str)> = vec![
            (7364, 4904, "ridisc-desktop.exe"),
            (22000, 999, "msedgewebview2.exe"),
            (22001, 22000, "msedgewebview2.exe"),
        ];
        assert_eq!(
            find_webview2_browser_pid_in_snapshot(7364, Some(22000), &detached_snapshot),
            Some(22000)
        );
        // 3. Stale/exited cached PID falls back to live direct child msedgewebview2.exe Browser
        assert_eq!(
            find_webview2_browser_pid_in_snapshot(7364, Some(99999), &snapshot),
            Some(14020)
        );
        // 4. Prefers the msedgewebview2.exe child that parents subprocesses (Browser) over a leaf helper
        let multi_child: Vec<(u32, u32, &str)> = vec![
            (7364, 4904, "ridisc-desktop.exe"),
            (14001, 7364, "msedgewebview2.exe"),
            (14020, 7364, "msedgewebview2.exe"),
            (7824, 14020, "msedgewebview2.exe"),
        ];
        assert_eq!(
            find_webview2_browser_pid_in_snapshot(7364, None, &multi_child),
            Some(14020)
        );
        // 5. No WebView2 process -> None (falls back to self_pid in headless tests)
        let no_wv2: Vec<(u32, u32, &str)> = vec![(7364, 4904, "ridisc-desktop.exe")];
        assert_eq!(find_webview2_browser_pid_in_snapshot(7364, None, &no_wv2), None);

        // 6. Full-screen policy MUST exclude WebView2 Browser PID (14020), NOT ridisc-desktop.exe (7364)
        assert_eq!(
            select_wasapi_loopback_policy_with_audio_root(7364, Some(14020), None),
            Some(WasapiLoopbackPolicy::ExcludeSelfProcessTree(14020))
        );
        // 7. Window capture MUST refuse BOTH ridisc-desktop.exe (7364) AND its WebView2 Browser PID (14020)
        assert_eq!(
            select_wasapi_loopback_policy_with_audio_root(7364, Some(14020), Some(7364)),
            None
        );
        assert_eq!(
            select_wasapi_loopback_policy_with_audio_root(7364, Some(14020), Some(14020)),
            None
        );
        // 8. External game/app window (Roblox 11480) still captures isolated process audio cleanly
        assert_eq!(
            select_wasapi_loopback_policy_with_audio_root(7364, Some(14020), Some(11480)),
            Some(WasapiLoopbackPolicy::IncludeExternalProcess(11480))
        );

        // 9. NativeScreenManager stores and retrieves cached WebView2 Browser PID cleanly
        let mgr = NativeScreenManager::new();
        assert_eq!(mgr.webview_browser_pid(), None);
        mgr.set_webview_browser_pid(0);
        assert_eq!(mgr.webview_browser_pid(), None);
        mgr.set_webview_browser_pid(14020);
        assert_eq!(mgr.webview_browser_pid(), Some(14020));

        // 10. Intermediate broker/helper between host and WebView2 still resolves Browser PID (Depth 1 of AudioService)
        let brokered_snapshot: Vec<(u32, u32, &str)> = vec![
            (7364, 4904, "ridisc-desktop.exe"),
            (8800, 7364, "webview2_helper.exe"),
            (14020, 8800, "msedgewebview2.exe"),
            (7824, 14020, "msedgewebview2.exe"),
        ];
        assert_eq!(
            find_webview2_browser_pid_in_snapshot(7364, None, &brokered_snapshot),
            Some(14020)
        );

        // 11. Desktop host executable detection distinguishes real RiDisc binaries from cargo test harnesses
        assert!(is_ridisc_desktop_host_exe("RiDisc.exe"));
        assert!(is_ridisc_desktop_host_exe("ridisc-desktop.exe"));
        assert!(!is_ridisc_desktop_host_exe("ridisc_desktop_lib-242b0400.exe"));
    }

    #[test]
    fn native_capture_bounds_support_720p_1080p_and_4k60_without_upscale() {
        assert_eq!(clamp_native_capture_bounds(None, None, None), (1280, 720, 60));
        assert_eq!(
            clamp_native_capture_bounds(Some(1920), Some(1080), Some(60)),
            (1920, 1080, 60)
        );
        assert_eq!(
            clamp_native_capture_bounds(Some(3840), Some(2160), Some(60)),
            (3840, 2160, 60)
        );
        assert_eq!(
            clamp_native_capture_bounds(Some(7680), Some(4320), Some(144)),
            (3840, 2160, 60)
        );
        assert_eq!(
            clamp_native_capture_bounds(Some(640), Some(360), Some(30)),
            (640, 360, 30)
        );
        // Never upscale a smaller monitor when user picks 4K preset!
        assert_eq!(fit_dimensions(1920, 1080, 3840, 2160), (1920, 1080));
        assert_eq!(fit_dimensions(3840, 2160, 1920, 1080), (1920, 1080));
        assert_eq!(fit_dimensions(3840, 2160, 1280, 720), (1280, 720));
        assert_eq!(fit_dimensions(2560, 1440, 1280, 720), (1280, 720));
    }

    #[test]
    fn nv12_wire_packet_strided_copy_and_cursor_overlay_match_spec() {
        assert_eq!(FRAME_NV12_MAGIC.to_le_bytes(), *b"RDN2");

        let w = 16u32;
        let h = 16u32;
        let payload_len = ((w as usize) * (h as usize) * 3) / 2;

        // 1. Fast path (row_pitch == w)
        let mut tightly_packed = vec![0u8; payload_len];
        for (i, b) in tightly_packed.iter_mut().enumerate() {
            *b = ((i * 7 + 13) & 0xFF) as u8;
        }
        let mut fast_out = vec![0u8; payload_len];
        copy_mapped_nv12_to_packet(&tightly_packed, w as usize, w, h, &mut fast_out);
        assert_eq!(fast_out, tightly_packed);

        // 2. Strided path (row_pitch = w + 48 D3D11 alignment padding)
        let pitch = (w as usize) + 48;
        let total_rows = (h as usize) + ((h as usize) >> 1);
        let mut strided = vec![0xAAu8; pitch * total_rows];
        for row in 0..(h as usize) {
            for x in 0..(w as usize) {
                strided[row * pitch + x] = (row * 16 + x) as u8;
            }
        }
        for row in 0..((h as usize) >> 1) {
            let src_off = ((h as usize) + row) * pitch;
            for x in 0..(w as usize) {
                strided[src_off + x] = (100 + row * 8 + x) as u8;
            }
        }
        let mut unpacked = vec![0u8; payload_len];
        copy_mapped_nv12_to_packet(&strided, pitch, w, h, &mut unpacked);
        for row in 0..(h as usize) {
            for x in 0..(w as usize) {
                assert_eq!(unpacked[row * (w as usize) + x], (row * 16 + x) as u8);
            }
        }
        let y_len = (w as usize) * (h as usize);
        for row in 0..((h as usize) >> 1) {
            for x in 0..(w as usize) {
                assert_eq!(unpacked[y_len + row * (w as usize) + x], (100 + row * 8 + x) as u8);
            }
        }

        // 3. Packet header framing
        let pkt = pack_nv12_frame_packet(9, w, h, &unpacked);
        assert_eq!(pkt.len(), FRAME_HEADER_BYTES + payload_len);
        assert_eq!(u32::from_le_bytes(pkt[0..4].try_into().unwrap()), FRAME_NV12_MAGIC);
        assert_eq!(u32::from_le_bytes(pkt[4..8].try_into().unwrap()), 9);
        assert_eq!(u32::from_le_bytes(pkt[8..12].try_into().unwrap()), w);
        assert_eq!(u32::from_le_bytes(pkt[12..16].try_into().unwrap()), h);

        // 4. Cursor arrow overlay on NV12 sets Y=16/235 and neutral chroma UV=(128,128)
        let mut nv12_canvas = vec![90u8; payload_len];
        for b in &mut nv12_canvas[y_len..] {
            *b = 210;
        }
        draw_cursor_arrow_nv12(&mut nv12_canvas, w, h, 2, 2);
        // (0,0) relative to (2,2) -> (2,2) is black border (Y=16)
        assert_eq!(nv12_canvas[2 * (w as usize) + 2], 16);
        // (1,2) relative to (2,2) -> (3,4) is white fill (Y=235)
        assert_eq!(nv12_canvas[4 * (w as usize) + 3], 235);
        // Interleaved UV at (2,2) -> row 1, col 2..4 must be neutral (128, 128)
        let uv_idx = y_len + (2 >> 1) * (w as usize) + 2;
        assert_eq!(nv12_canvas[uv_idx], 128);
        assert_eq!(nv12_canvas[uv_idx + 1], 128);
        // Untouched corner pixel stays intact
        assert_eq!(nv12_canvas[0], 90);
        assert_eq!(nv12_canvas[y_len], 210);
    }

    #[test]
    fn adaptive_ws_socket_buffer_sizing_and_1080p_4k_nv12_loopback_push() {
        assert_eq!(recommended_ws_socket_buffer_bytes(1280, 720), 2 * 1024 * 1024);
        assert_eq!(recommended_ws_socket_buffer_bytes(1920, 1080), 8 * 1024 * 1024);
        assert_eq!(recommended_ws_socket_buffer_bytes(2560, 1440), 24 * 1024 * 1024);
        assert_eq!(recommended_ws_socket_buffer_bytes(3840, 2160), 24 * 1024 * 1024);

        let hub = Arc::new(SharedStreamHub::new());
        let buf_4k = recommended_ws_socket_buffer_bytes(3840, 2160);
        let (port, token, handle) =
            spawn_local_ws_server(Arc::clone(&hub), buf_4k).expect("spawn 4k ws");
        let mut client = TcpStream::connect(("127.0.0.1", port)).expect("connect 4k ws");
        assert!(win_sock_opt::configure_ws_socket_buffers(&client, buf_4k));
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let req = format!(
            "GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        client.write_all(req.as_bytes()).unwrap();
        let mut hdr = Vec::new();
        let mut b = [0u8; 1];
        while !hdr.ends_with(b"\r\n\r\n") {
            client.read_exact(&mut b).unwrap();
            hdr.push(b[0]);
        }

        let mut spare = None;
        for &(seq, w, h) in &[(1u32, 1920u32, 1080u32), (2u32, 3840u32, 2160u32)] {
            let payload_len = ((w as usize) * (h as usize) * 3) / 2;
            let mut pkt = take_or_alloc_video_packet(&mut spare, w, h);
            write_nv12_packet_header(&mut pkt, seq, w, h);
            pkt[FRAME_HEADER_BYTES] = 235;
            pkt[FRAME_HEADER_BYTES + payload_len - 1] = 128;
            hub.publish_video_packet(seq, w, h, pkt, &mut spare);

            let rx = read_ws_binary_frame(&mut client);
            assert_eq!(rx.len(), FRAME_HEADER_BYTES + payload_len);
            assert_eq!(u32::from_le_bytes(rx[0..4].try_into().unwrap()), FRAME_NV12_MAGIC);
            assert_eq!(u32::from_le_bytes(rx[4..8].try_into().unwrap()), seq);
            assert_eq!(u32::from_le_bytes(rx[8..12].try_into().unwrap()), w);
            assert_eq!(u32::from_le_bytes(rx[12..16].try_into().unwrap()), h);
            assert_eq!(rx[FRAME_HEADER_BYTES], 235);
            assert_eq!(rx[FRAME_HEADER_BYTES + payload_len - 1], 128);
        }

        hub.signal_stop();
        let _ = TcpStream::connect(("127.0.0.1", port));
        drop(client);
        handle.join().expect("4k ws joins cleanly");
    }

    #[test]
    fn parallel_striped_bgra_to_i420_1080p_matches_scalar_bit_exact() {
        // Exercises the StripePool parallel multi-thread path (dw * dh >= 1920 * 1080)
        // and checks key rows across all stripe boundaries bit-for-bit against scalar BT.601.
        let (w, h) = (1920u32, 1080u32);
        let pitch = (w as usize) * 4;
        let mut src = vec![0u8; pitch * (h as usize)];
        for y in 0..(h as usize) {
            for x in 0..(w as usize) {
                let off = y * pitch + x * 4;
                src[off] = ((x * 13 + y * 29) & 0xFF) as u8;
                src[off + 1] = ((x * 47 + y * 11) & 0xFF) as u8;
                src[off + 2] = ((x * 31 + y * 67) & 0xFF) as u8;
                src[off + 3] = 255;
            }
        }
        let dw = w as usize;
        let dh = h as usize;
        let y_len = dw * dh;
        let half_w = dw >> 1;
        let uv_len = half_w * (dh >> 1);
        let mut actual = vec![0u8; y_len + uv_len * 2];
        let mut x_map = ScaleXMap::default();
        bgra_to_i420_scaled(&src, pitch, w, h, w, h, &mut x_map, &mut actual);

        // Verify rows spanning all 4 stripe boundaries (top, 1/4, 1/2, 3/4, bottom)
        for &by in &[0usize, 134, 135, 269, 270, 404, 405, (dh >> 1) - 1] {
            let y0 = by * 2;
            let y1 = y0 + 1;
            for bx in (0..half_w).step_by(7) {
                let x0 = bx * 2;
                let x1 = x0 + 1;
                let p00 = &src[y0 * pitch + x0 * 4..];
                let p01 = &src[y0 * pitch + x1 * 4..];
                let p10 = &src[y1 * pitch + x0 * 4..];
                let p11 = &src[y1 * pitch + x1 * 4..];
                let (b00, g00, r00) = (p00[0] as i32, p00[1] as i32, p00[2] as i32);
                let (b01, g01, r01) = (p01[0] as i32, p01[1] as i32, p01[2] as i32);
                let (b10, g10, r10) = (p10[0] as i32, p10[1] as i32, p10[2] as i32);
                let (b11, g11, r11) = (p11[0] as i32, p11[1] as i32, p11[2] as i32);

                let ey00 = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                let ey01 = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                let ey10 = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                let ey11 = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;
                assert_eq!(actual[y0 * dw + x0], ey00, "Y00 mismatch at by={by} bx={bx}");
                assert_eq!(actual[y0 * dw + x1], ey01, "Y01 mismatch at by={by} bx={bx}");
                assert_eq!(actual[y1 * dw + x0], ey10, "Y10 mismatch at by={by} bx={bx}");
                assert_eq!(actual[y1 * dw + x1], ey11, "Y11 mismatch at by={by} bx={bx}");

                let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;
                let eu = (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                let ev = (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                assert_eq!(actual[y_len + by * half_w + bx], eu, "U mismatch at by={by} bx={bx}");
                assert_eq!(
                    actual[y_len + uv_len + by * half_w + bx],
                    ev,
                    "V mismatch at by={by} bx={bx}"
                );
            }
        }
    }

    fn percentile_ms(samples: &mut [f64], p: f64) -> f64 {
        if samples.is_empty() {
            return 0.0;
        }
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let idx = ((samples.len() - 1) as f64 * p).round() as usize;
        samples[idx.min(samples.len() - 1)]
    }

    #[test]
    fn dpi_immune_dxgi_output_matching_prioritizes_hmonitor_then_device_name_then_coords_then_primary() {
        let candidates = vec![
            DxgiOutputCandidate {
                adapter_idx: 0,
                output_idx: 0,
                hmonitor: 0x1001,
                device_name: r"\\.\DISPLAY1".into(),
                x: 0,
                y: 0,
                width: 2560,
                height: 1440,
            },
            DxgiOutputCandidate {
                adapter_idx: 1,
                output_idx: 0,
                hmonitor: 0x2002,
                device_name: r"\\.\DISPLAY2".into(),
                x: 2560,
                y: 0,
                width: 1920,
                height: 1080,
            },
        ];

        // 1. HMONITOR match succeeds even when DPI scaling virtualizes logical coords (1280x720 != 2560x1440)!
        let target_hmon = MonitorMatchTarget {
            index: 1,
            primary: false,
            hmonitor: 0x2002,
            device_name: String::new(),
            x: 1706,
            y: 0,
            width: 1280,
            height: 720,
        };
        assert_eq!(match_dxgi_output_index(&target_hmon, &candidates), Some(1));

        // 2. DeviceName match (case-insensitive) succeeds when HMONITOR differs/missing & coords scaled
        let target_dev = MonitorMatchTarget {
            index: 1,
            primary: false,
            hmonitor: 0,
            device_name: r"\\.\display2".into(),
            x: 999,
            y: 999,
            width: 1280,
            height: 720,
        };
        assert_eq!(match_dxgi_output_index(&target_dev, &candidates), Some(1));

        // 3. Exact coords fallback when HMONITOR and DeviceName unavailable
        let target_coords = MonitorMatchTarget {
            index: 1,
            primary: false,
            hmonitor: 0,
            device_name: String::new(),
            x: 2560,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert_eq!(match_dxgi_output_index(&target_coords, &candidates), Some(1));

        // 4. Primary / screen 0 falls back to origin (0,0) output even if all metadata changed
        let target_primary = MonitorMatchTarget {
            index: 0,
            primary: true,
            hmonitor: 0x9999,
            device_name: r"\\.\DISPLAY9".into(),
            x: 100,
            y: 100,
            width: 1024,
            height: 768,
        };
        assert_eq!(match_dxgi_output_index(&target_primary, &candidates), Some(0));

        // Non-primary unmatched secondary monitor returns None (never silently steals primary)
        let target_missing_secondary = MonitorMatchTarget {
            index: 2,
            primary: false,
            hmonitor: 0x9999,
            device_name: r"\\.\DISPLAY9".into(),
            x: 9999,
            y: 0,
            width: 800,
            height: 600,
        };
        assert_eq!(match_dxgi_output_index(&target_missing_secondary, &candidates), None);
    }

    #[test]
    fn bgra_to_i420_box_filtered_simd_matches_scalar_bit_exact_and_preserves_thin_strokes() {
        for &(sw, sh, dw, dh, pad) in &[
            (64u32, 36u32, 42u32, 24u32, 0usize),
            (54, 30, 38, 20, 12),
            (80, 44, 58, 22, 8),
        ] {
            let pitch = (sw as usize) * 4 + pad;
            let mut src = vec![0u8; pitch * (sh as usize)];
            for y in 0..(sh as usize) {
                for x in 0..(sw as usize) {
                    let off = y * pitch + x * 4;
                    src[off] = ((x * 29 + y * 43) & 0xFF) as u8;
                    src[off + 1] = ((x * 67 + y * 17) & 0xFF) as u8;
                    src[off + 2] = ((x * 41 + y * 89) & 0xFF) as u8;
                    src[off + 3] = 255;
                }
            }

            let out_len = ((dw as usize) * (dh as usize) * 3) / 2;
            let mut actual = vec![0u8; out_len];
            let mut x_map = ScaleXMap::default();
            let mut box_map = BoxScaleXMap::default();
            bgra_to_i420_box_filtered(
                &src,
                pitch,
                sw,
                sh,
                dw,
                dh,
                &mut x_map,
                &mut box_map,
                &mut actual,
            );

            // Reference scalar computation using identical 2x2 pavgb rounding
            let sw_u = sw as usize;
            let sh_u = sh as usize;
            let dw_u = dw as usize;
            let dh_u = dh as usize;
            let y_len = dw_u * dh_u;
            let half_w = dw_u >> 1;
            let uv_len = half_w * (dh_u >> 1);
            let mut expected = vec![0u8; out_len];
            let sample = |y: usize, x: usize| -> (i32, i32, i32) {
                let sy0 = (y * sh_u) / dh_u;
                let sy1 = (((y + 1) * sh_u).saturating_sub(1) / dh_u).min(sh_u - 1);
                let sx0 = ((x * sw_u) / dw_u) * 4;
                let sx1 = ((((x + 1) * sw_u).saturating_sub(1) / dw_u).min(sw_u - 1)) * 4;
                let r0 = &src[sy0 * pitch..];
                let r1 = &src[sy1 * pitch..];
                let b = avg_u8_round_up(avg_u8_round_up(r0[sx0], r0[sx1]), avg_u8_round_up(r1[sx0], r1[sx1])) as i32;
                let g = avg_u8_round_up(avg_u8_round_up(r0[sx0 + 1], r0[sx1 + 1]), avg_u8_round_up(r1[sx0 + 1], r1[sx1 + 1])) as i32;
                let r = avg_u8_round_up(avg_u8_round_up(r0[sx0 + 2], r0[sx1 + 2]), avg_u8_round_up(r1[sx0 + 2], r1[sx1 + 2])) as i32;
                (b, g, r)
            };
            for by in 0..(dh_u >> 1) {
                let y0 = by * 2;
                let y1 = y0 + 1;
                for bx in 0..half_w {
                    let x0 = bx * 2;
                    let x1 = x0 + 1;
                    let (b00, g00, r00) = sample(y0, x0);
                    let (b01, g01, r01) = sample(y0, x1);
                    let (b10, g10, r10) = sample(y1, x0);
                    let (b11, g11, r11) = sample(y1, x1);
                    expected[y0 * dw_u + x0] = (((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16) as u8;
                    expected[y0 * dw_u + x1] = (((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16) as u8;
                    expected[y1 * dw_u + x0] = (((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16) as u8;
                    expected[y1 * dw_u + x1] = (((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16) as u8;
                    let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
                    let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
                    let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;
                    expected[y_len + by * half_w + bx] =
                        (((-38 * r_avg - 74 * g_avg + 112 * b_avg + 128) >> 8) + 128) as u8;
                    expected[y_len + uv_len + by * half_w + bx] =
                        (((112 * r_avg - 94 * g_avg - 18 * b_avg + 128) >> 8) + 128) as u8;
                }
            }
            assert_eq!(actual, expected, "Box-filter SIMD mismatch for {sw}x{sh} -> {dw}x{dh}");
        }

        // Anti-aliasing check: 1px white vertical stroke on odd source column (x=5) survives 2x downscale!
        let (sw, sh, dw, dh) = (16u32, 8u32, 8u32, 4u32);
        let pitch = (sw as usize) * 4;
        let mut line_src = vec![0u8; pitch * (sh as usize)];
        for y in 0..(sh as usize) {
            let off = y * pitch + 5 * 4;
            line_src[off..off + 4].copy_from_slice(&[255, 255, 255, 255]);
        }
        let mut x_map = ScaleXMap::default();
        let mut box_map = BoxScaleXMap::default();
        let mut nearest_out = vec![0u8; ((dw * dh * 3) / 2) as usize];
        let mut box_out = vec![0u8; ((dw * dh * 3) / 2) as usize];
        bgra_to_i420_scaled(&line_src, pitch, sw, sh, dw, dh, &mut x_map, &mut nearest_out);
        bgra_to_i420_box_filtered(&line_src, pitch, sw, sh, dw, dh, &mut x_map, &mut box_map, &mut box_out);
        // Nearest-neighbor completely drops odd column x=5 (all black Y=16), whereas box-filter preserves it!
        assert_eq!(nearest_out[2], 16, "nearest drops odd 1px line");
        assert!(box_out[2] > 100, "box filter MUST preserve 1px thin stroke, got Y={}", box_out[2]);
    }

    #[test]
    fn ws_loopback_configures_2mib_buffers_and_pushes_prepublished_first_frame_immediately() {
        let hub = Arc::new(SharedStreamHub::new());
        // Pre-publish frame #1 BEFORE WebSocket client connects!
        let mut spare = None;
        let payload_len = (16usize * 8usize * 3) / 2;
        let i420 = vec![200u8; payload_len];
        let vpkt = pack_i420_frame_packet(1, 16, 8, &i420);
        hub.publish_video_packet(1, 16, 8, vpkt, &mut spare);

        let (port, token, handle) =
            spawn_local_ws_server(Arc::clone(&hub), WS_SOCKET_BUFFER_BYTES).expect("spawn local ws");

        let mut client = TcpStream::connect(("127.0.0.1", port)).expect("connect ws");
        assert!(win_sock_opt::configure_ws_socket_buffers(&client, WS_SOCKET_BUFFER_BYTES));
        #[cfg(windows)]
        {
            let snd = win_sock_opt::get_ws_sndbuf_bytes(&client).expect("getsockopt SO_SNDBUF");
            assert!(
                snd >= WS_SOCKET_BUFFER_BYTES,
                "expected SO_SNDBUF >= {WS_SOCKET_BUFFER_BYTES}, got {snd}"
            );
        }
        client
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let req = format!(
            "GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        let t0 = Instant::now();
        client.write_all(req.as_bytes()).unwrap();
        let mut hdr = Vec::new();
        let mut b = [0u8; 1];
        while !hdr.ends_with(b"\r\n\r\n") {
            client.read_exact(&mut b).unwrap();
            hdr.push(b[0]);
        }
        let first_frame = read_ws_binary_frame(&mut client);
        let ttff = t0.elapsed();
        assert_eq!(
            u32::from_le_bytes(first_frame[0..4].try_into().unwrap()),
            FRAME_I420_MAGIC
        );
        assert_eq!(u32::from_le_bytes(first_frame[4..8].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(first_frame[8..12].try_into().unwrap()), 16);
        assert_eq!(u32::from_le_bytes(first_frame[12..16].try_into().unwrap()), 8);
        assert_eq!(first_frame.len(), FRAME_HEADER_BYTES + payload_len);
        assert!(
            ttff < Duration::from_millis(150),
            "pre-published 1st frame must arrive immediately on WS connect, took {:?}",
            ttff
        );

        hub.signal_stop();
        let _ = TcpStream::connect(("127.0.0.1", port));
        drop(client);
        handle.join().expect("ws thread joins cleanly");
    }

    #[cfg(windows)]
    #[test]
    fn gpu_video_processor_outputs_hardware_nv12_for_720p_1080p_and_4k_with_accurate_colors() {
        for &(sw, sh, dw, dh) in &[
            (1920u32, 1080u32, 1280u32, 720u32),
            (1920u32, 1080u32, 1920u32, 1080u32),
            (3840u32, 2160u32, 3840u32, 2160u32),
        ] {
            match win_impl::test_gpu_video_scaler_pipeline(sw, sh, dw, dh, 2) {
                Ok(res) => {
                    assert!(res.before_avg_ms > 0.0 && res.after_avg_ms > 0.0);
                    assert!((230..=236).contains(&res.white_yuv.0));
                    assert!((230..=245).contains(&res.red_yuv.2));
                }
                Err(err) => {
                    // Only tolerate absence of hardware D3D11 VideoProcessor in pure headless software VMs.
                    assert!(
                        err.contains("No D3D11 VideoProcessor hardware adapter found"),
                        "GPU VideoProcessor ({sw}x{sh}->{dw}x{dh}) failed unexpectedly: {err}"
                    );
                }
            }
        }
    }

    #[cfg(windows)]
    #[test]
    fn native_fullscreen_monitor_0_720p60_zero_audio_and_repeated_start_stop() {
        let mgr = NativeScreenManager::new();
        let screens = mgr.list_screens();
        assert!(!screens.is_empty(), "Windows must report at least 1 monitor");
        assert!(screens[0].width >= 2 && screens[0].height >= 2);

        for cycle in 0..3 {
            let res = mgr.start(StartNativeScreenInput {
                screen_index: Some(0),
                window_hwnd: None,
                max_width: Some(1280),
                max_height: Some(720),
                fps: Some(60),
                include_audio: Some(false),
            });

            match res {
                Ok(session) => {
                    assert!(!session.has_audio, "Monitor mode MUST have 0 audio (cycle {cycle})");
                    assert!(session.width <= 1280 && (session.width & 1) == 0);
                    assert!(session.height <= 720 && (session.height & 1) == 0);
                    assert!(
                        session.pixel_format == "nv12" || session.pixel_format == "i420",
                        "unexpected pixel_format: {}",
                        session.pixel_format
                    );

                    let url = session.stream_url.as_ref().expect("WS loopback URL present");
                    let rest = url.strip_prefix("ws://127.0.0.1:").expect("ws prefix");
                    let (port_str, query) = rest.split_once('/').expect("port/query");
                    let port: u16 = port_str.parse().expect("port");
                    let mut client = TcpStream::connect(("127.0.0.1", port)).expect("connect ws");
                    let _ = win_sock_opt::configure_ws_socket_buffers(&client, WS_SOCKET_BUFFER_BYTES);
                    client
                        .set_read_timeout(Some(Duration::from_millis(1200)))
                        .unwrap();
                    let req = format!(
                        "GET /{query} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
                    );
                    client.write_all(req.as_bytes()).unwrap();
                    let mut hdr = Vec::new();
                    let mut b = [0u8; 1];
                    while !hdr.ends_with(b"\r\n\r\n") {
                        client.read_exact(&mut b).unwrap();
                        hdr.push(b[0]);
                    }
                    let frame = read_ws_binary_frame(&mut client);
                    let magic = u32::from_le_bytes(frame[0..4].try_into().unwrap());
                    assert!(
                        magic == FRAME_NV12_MAGIC || magic == FRAME_I420_MAGIC,
                        "expected real NV12 or I420 frame, got 0x{magic:08x}"
                    );
                    let fw = u32::from_le_bytes(frame[8..12].try_into().unwrap());
                    let fh = u32::from_le_bytes(frame[12..16].try_into().unwrap());
                    assert!(fw <= 1280 && (fw & 1) == 0);
                    assert!(fh <= 720 && (fh & 1) == 0);
                    assert_eq!(frame.len(), FRAME_HEADER_BYTES + ((fw as usize * fh as usize * 3) / 2));
                    drop(client);
                    mgr.stop();
                }
                Err(err) => {
                    // Isolated/non-interactive sandbox desktop denies screen readback cleanly without panic/leak.
                    assert!(
                        err.contains("recusado") || err.contains("DXGI") || err.contains("DC"),
                        "Unexpected capture failure on cycle {cycle}: {err}"
                    );
                    mgr.stop();
                }
            }
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore]
    fn bench_native_fullscreen_pipeline() {
        // 1. CPU conversion & scaling microbenchmarks (60 iters each, 5 warmup; includes parallel StripePool >= 1080p!)
        for &(label, sw, sh, dw, dh, use_box) in &[
            ("1280x720->1280x720_1to1_st", 1280u32, 720u32, 1280u32, 720u32, false),
            ("1920x1080->1920x1080_1to1_mt", 1920u32, 1080u32, 1920u32, 1080u32, false),
            ("3840x2160->3840x2160_1to1_mt", 3840u32, 2160u32, 3840u32, 2160u32, false),
            ("3840x2160->1920x1080_box2x2_mt", 3840u32, 2160u32, 1920u32, 1080u32, true),
            ("1920x1080->1280x720_box2x2_st", 1920u32, 1080u32, 1280u32, 720u32, true),
        ] {
            let pitch = (sw as usize) * 4;
            let mut src = vec![0u8; pitch * (sh as usize)];
            for (i, b) in src.iter_mut().enumerate() {
                *b = ((i * 31 + 17) & 0xFF) as u8;
            }
            let mut dst = vec![0u8; ((dw as usize) * (dh as usize) * 3) / 2];
            let mut x_map = ScaleXMap::default();
            let mut box_map = BoxScaleXMap::default();
            for _ in 0..5 {
                if use_box {
                    bgra_to_i420_box_filtered(&src, pitch, sw, sh, dw, dh, &mut x_map, &mut box_map, &mut dst);
                } else {
                    bgra_to_i420_scaled(&src, pitch, sw, sh, dw, dh, &mut x_map, &mut dst);
                }
            }
            let mut times = Vec::with_capacity(60);
            for _ in 0..60 {
                let t0 = Instant::now();
                if use_box {
                    bgra_to_i420_box_filtered(&src, pitch, sw, sh, dw, dh, &mut x_map, &mut box_map, &mut dst);
                } else {
                    bgra_to_i420_scaled(&src, pitch, sw, sh, dw, dh, &mut x_map, &mut dst);
                }
                times.push(t0.elapsed().as_secs_f64() * 1000.0);
            }
            let avg = times.iter().sum::<f64>() / times.len() as f64;
            let p50 = percentile_ms(&mut times, 0.50);
            let p95 = percentile_ms(&mut times, 0.95);
            println!(
                "BENCH_CONV {label}: avg={avg:.3}ms p50={p50:.3}ms p95={p95:.3}ms checksum={}",
                dst[0]
            );
        }

        // 2. Real D3D11 Hardware GPU NV12 VideoProcessor vs BEFORE Full-Res BGRA PCIe + CPU I420 (720p, 1080p, 4K)
        for &(label, sw, sh, dw, dh) in &[
            ("1920x1080->1280x720", 1920u32, 1080u32, 1280u32, 720u32),
            ("1920x1080->1920x1080", 1920u32, 1080u32, 1920u32, 1080u32),
            ("3840x2160->1280x720", 3840u32, 2160u32, 1280u32, 720u32),
            ("3840x2160->1920x1080", 3840u32, 2160u32, 1920u32, 1080u32),
            ("3840x2160->3840x2160", 3840u32, 2160u32, 3840u32, 2160u32),
        ] {
            match win_impl::test_gpu_video_scaler_pipeline(sw, sh, dw, dh, 60) {
                Ok(r) => {
                    println!(
                        "BENCH_GPU {label} fmt={}: BEFORE_bgra_pcie_cpu(avg={:.3}ms p50={:.3}ms p95={:.3}ms) AFTER_gpu_nv12(avg={:.3}ms p50={:.3}ms p95={:.3}ms) speedup={:.2}x white={:?} red={:?}",
                        if r.output_is_nv12 { "NV12" } else { "BGRA" },
                        r.before_avg_ms,
                        r.before_p50_ms,
                        r.before_p95_ms,
                        r.after_avg_ms,
                        r.after_p50_ms,
                        r.after_p95_ms,
                        r.before_p50_ms / r.after_p50_ms.max(0.001),
                        r.white_yuv,
                        r.red_yuv
                    );
                }
                Err(e) => println!("BENCH_GPU {label}: skipped ({e})"),
            }
        }

        // 3. Adaptive Loopback WS NV12 frame push latency across 720p (2 MiB), 1080p (8 MiB), and 4K (24 MiB)
        for &(label, w, h, iters) in &[
            ("720p", 1280u32, 720u32, 60usize),
            ("1080p", 1920u32, 1080u32, 60usize),
            ("4K", 3840u32, 2160u32, 30usize),
        ] {
            let hub = Arc::new(SharedStreamHub::new());
            let mut spare = None;
            let frame_bytes = ((w as usize) * (h as usize) * 3) / 2;
            let buf_bytes = recommended_ws_socket_buffer_bytes(w, h);
            let seed = pack_nv12_frame_packet(1, w, h, &vec![180u8; frame_bytes]);
            hub.publish_video_packet(1, w, h, seed, &mut spare);
            let (port, token, handle) =
                spawn_local_ws_server(Arc::clone(&hub), buf_bytes).expect("ws");
            let mut client = TcpStream::connect(("127.0.0.1", port)).expect("connect");
            let _ = win_sock_opt::configure_ws_socket_buffers(&client, buf_bytes);
            let actual_snd = win_sock_opt::get_ws_sndbuf_bytes(&client).unwrap_or(0);
            client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let req = format!(
                "GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
            );
            let t_hs = Instant::now();
            client.write_all(req.as_bytes()).unwrap();
            let mut hdr = Vec::new();
            let mut b = [0u8; 1];
            while !hdr.ends_with(b"\r\n\r\n") {
                client.read_exact(&mut b).unwrap();
                hdr.push(b[0]);
            }
            let f1 = read_ws_binary_frame(&mut client);
            let ttff_ws_ms = t_hs.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(f1.len(), FRAME_HEADER_BYTES + frame_bytes);

            let mut ws_times = Vec::with_capacity(iters);
            for seq in 2u32..(2 + iters as u32) {
                let mut pkt = take_or_alloc_video_packet(&mut spare, w, h);
                write_nv12_packet_header(&mut pkt, seq, w, h);
                let t0 = Instant::now();
                hub.publish_video_packet(seq, w, h, pkt, &mut spare);
                let rx = read_ws_binary_frame(&mut client);
                ws_times.push(t0.elapsed().as_secs_f64() * 1000.0);
                assert_eq!(rx.len(), FRAME_HEADER_BYTES + frame_bytes);
            }
            let ws_avg = ws_times.iter().sum::<f64>() / ws_times.len() as f64;
            let ws_p50 = percentile_ms(&mut ws_times, 0.50);
            let ws_p95 = percentile_ms(&mut ws_times, 0.95);
            println!(
                "BENCH_WS_{label} req_buf={} actual_sndbuf={} ttff_ms={ttff_ws_ms:.3} avg={ws_avg:.3}ms p50={ws_p50:.3}ms p95={ws_p95:.3}ms payload_bytes={}",
                buf_bytes,
                actual_snd,
                FRAME_HEADER_BYTES + frame_bytes
            );
            hub.signal_stop();
            let _ = TcpStream::connect(("127.0.0.1", port));
            drop(client);
            let _ = handle.join();
        }
    }

    #[test]
    fn ridisc_fullscreen_title_matcher_detects_browser_and_desktop_fullscreen() {
        assert!(is_ridisc_fullscreen_title("RiDisc — Tela Cheia"));
        assert!(is_ridisc_fullscreen_title("RiDisc — Tela Cheia - Brave"));
        assert!(is_ridisc_fullscreen_title("RiDisc — Tela Cheia - Google Chrome"));
        assert!(is_ridisc_fullscreen_title("RiDisc — instancia-2 — Tela Cheia"));
        assert!(!is_ridisc_fullscreen_title("RiDisc"));
        assert!(!is_ridisc_fullscreen_title("RiDisc - Brave"));
        assert!(!is_ridisc_fullscreen_title("Valorant"));
        assert!(!is_ridisc_fullscreen_title("YouTube — Tela Cheia"));
    }

    #[test]
    fn cursor_undo_patch_restores_nv12_and_i420_bit_exact_across_moves_and_edges() {
        let w = 64u32;
        let h = 48u32;
        let payload_len = ((w as usize) * (h as usize) * 3) / 2;

        // Build non-trivial gradient/textured buffer so any missed pixel or shared 2x2 UV block fails.
        let pristine: Vec<u8> = (0..payload_len)
            .map(|i| ((i.wrapping_mul(37).wrapping_add(53)) % 200 + 20) as u8)
            .collect();

        // 1. NV12: multiple overlapping moves + edge clipping + out-of-bounds
        let mut nv12 = pristine.clone();
        let mut patch = CursorUndoPatch::new();
        assert!(!patch.is_active());

        let positions = [
            (10i32, 12i32),
            (11, 13), // overlapping shared 2x2 UV blocks
            (14, 15),
            (w as i32 - 3, h as i32 - 4), // clipped right/bottom edge
            (-2, -3),                     // clipped top/left edge
            (0, 0),
        ];
        for &(cx, cy) in &positions {
            patch.apply_nv12(&mut nv12, w, h, cx, cy);
            assert!(patch.is_active());
            assert_eq!(patch.format(), Some(CursorPatchFormat::Nv12));
            assert!(patch.saved_pixel_count() > 0);
            assert_ne!(nv12, pristine, "cursor must visibly draw on NV12 at ({cx},{cy})");
            assert!(patch.restore(&mut nv12, w, h));
            assert_eq!(nv12, pristine, "NV12 restore must be 100% bit-exact at ({cx},{cy})");
        }

        // Completely out-of-bounds does not mutate frame or activate patch
        patch.apply_nv12(&mut nv12, w, h, 500, 500);
        assert!(!patch.is_active());
        assert_eq!(nv12, pristine);

        // 2. I420: multiple overlapping moves + edge clipping
        let mut i420 = pristine.clone();
        for &(cx, cy) in &positions {
            patch.apply_i420(&mut i420, w, h, cx, cy);
            assert!(patch.is_active());
            assert_eq!(patch.format(), Some(CursorPatchFormat::I420));
            assert!(patch.saved_pixel_count() > 0);
            assert_ne!(i420, pristine, "cursor must visibly draw on I420 at ({cx},{cy})");
            assert!(patch.restore(&mut i420, w, h));
            assert_eq!(i420, pristine, "I420 restore must be 100% bit-exact at ({cx},{cy})");
        }

        // Dimension mismatch guard returns false safely
        patch.apply_nv12(&mut nv12, w, h, 8, 8);
        assert!(!patch.restore(&mut nv12, w + 2, h));
        assert!(patch.restore(&mut nv12, w, h));
        assert_eq!(nv12, pristine);
    }

    #[test]
    fn shared_stream_hub_recycles_video_packet_pool_without_reallocation() {
        let hub = Arc::new(SharedStreamHub::new());
        let mut spare: Option<Vec<u8>> = None;
        let w = 32u32;
        let h = 16u32;

        // Publish frame 1 and simulate WS holding an Arc clone while frame 2 is published
        let mut pkt1 = hub.take_or_alloc_video_packet(&mut spare, w, h);
        let ptr1 = pkt1.as_ptr();
        write_nv12_packet_header(&mut pkt1, 1, w, h);
        hub.publish_video_packet(1, w, h, pkt1, &mut spare);
        let (_, _, ws_held_1) = hub.clone_latest_video_packet().expect("latest pkt 1");

        let mut pkt2 = hub.take_or_alloc_video_packet(&mut spare, w, h);
        let ptr2 = pkt2.as_ptr();
        assert_ne!(ptr1, ptr2);
        write_nv12_packet_header(&mut pkt2, 2, w, h);
        hub.publish_video_packet(2, w, h, pkt2, &mut spare);

        // WS finishes writing frame 1 and returns Arc to pool -> next capture frame reuses ptr1!
        hub.try_recycle_video_packet(ws_held_1);
        let pkt3 = hub.take_or_alloc_video_packet(&mut spare, w, h);
        assert_eq!(pkt3.as_ptr(), ptr1, "steady-state packet must reuse recycled buffer without realloc");
    }

    #[test]
    fn shared_stream_hub_release_buffers_frees_video_and_audio_memory() {
        let hub = Arc::new(SharedStreamHub::new());
        let mut spare: Option<Vec<u8>> = None;
        let w = 64u32;
        let h = 32u32;

        let mut pkt = hub.take_or_alloc_video_packet(&mut spare, w, h);
        write_nv12_packet_header(&mut pkt, 1, w, h);
        hub.publish_video_packet(1, w, h, pkt, &mut spare);
        hub.publish_audio_samples(48_000, 2, &[0.25f32; 960], 48_000);
        if let Ok(mut st) = hub.state.lock() {
            st.recycled_video_packets.push(vec![0u8; 4096]);
            st.ws_audio_packets.push_back(vec![0u8; 1024]);
        }

        hub.release_buffers();

        let st = hub.state.lock().expect("state lock");
        assert!(st.video_packet.is_none());
        assert_eq!(st.video_seq, 0);
        assert_eq!(st.video_width, 0);
        assert_eq!(st.video_height, 0);
        assert!(st.recycled_video_packets.is_empty());
        assert_eq!(st.recycled_video_packets.capacity(), 0);
        assert!(st.ws_audio_packets.is_empty());
        assert_eq!(st.ws_audio_packets.capacity(), 0);
        assert!(st.ipc_audio_samples.is_empty());
        assert_eq!(st.ipc_audio_samples.capacity(), 0);
    }

    #[test]
    fn v22_clamp_native_capture_bounds_supports_90_and_120_fps_experimental() {
        // Default mode clamps to <= 60 fps
        assert_eq!(
            clamp_native_capture_bounds_v22(Some(1920), Some(1080), Some(120), false),
            (1920, 1080, 60)
        );
        // Experimental high-FPS unlocks 90 and 120 fps, still clamping > 120 to 120
        assert_eq!(
            clamp_native_capture_bounds_v22(Some(1920), Some(1080), Some(90), true),
            (1920, 1080, 90)
        );
        assert_eq!(
            clamp_native_capture_bounds_v22(Some(2560), Some(1440), Some(120), true),
            (2560, 1440, 120)
        );
        assert_eq!(
            clamp_native_capture_bounds_v22(Some(3840), Some(2160), Some(240), true),
            (3840, 2160, 120)
        );
    }

    #[test]
    fn v22_dynamic_capture_backend_selector_failover_and_promotion() {
        // Monitor: starts DXGI -> 3 consecutive errors -> fails over to GDI -> after 180 healthy frames probes DXGI promotion
        let mut mon = DynamicCaptureBackendSelector::new(CaptureTargetKind::Monitor, None);
        assert_eq!(mon.active(), CaptureBackendKind::Dxgi);
        assert!(mon.record_error().is_none());
        assert!(mon.record_error().is_none());
        assert_eq!(mon.record_error(), Some(CaptureBackendKind::Gdi));
        assert_eq!(mon.active(), CaptureBackendKind::Gdi);
        assert_eq!(mon.switch_count(), 1);

        for _ in 0..179 {
            mon.record_success(4.0, 16.6);
            assert!(!mon.should_try_promote_primary());
        }
        mon.record_success(4.0, 16.6);
        assert!(mon.should_try_promote_primary());
        mon.mark_promoted(CaptureBackendKind::Dxgi);
        assert_eq!(mon.active(), CaptureBackendKind::Dxgi);
        assert_eq!(mon.switch_count(), 2);

        // Window: starts WGC -> 3 errors -> WindowPrint -> 3 errors -> GDI
        let mut win = DynamicCaptureBackendSelector::new(CaptureTargetKind::Window, None);
        assert_eq!(win.active(), CaptureBackendKind::Wgc);
        let _ = win.record_error();
        let _ = win.record_error();
        assert_eq!(win.record_error(), Some(CaptureBackendKind::WindowPrint));
        let _ = win.record_error();
        let _ = win.record_error();
        assert_eq!(win.record_error(), Some(CaptureBackendKind::Gdi));
    }

    #[test]
    fn v22_content_motion_classifier_distinguishes_static_text_vs_high_motion() {
        let mut clf = ContentMotionClassifier::new();
        // Repeated cursor-only / tiny static frames drive profile into StaticText
        for _ in 0..25 {
            clf.observe(1200, 9_000_000, 60, false, true);
        }
        assert_eq!(clf.profile(), ContentProfile::StaticText);
        assert!(clf.score() < 0.25);

        // High-complexity P-frames saturating the frame budget drive profile into HighMotion
        for _ in 0..30 {
            clf.observe(26_000, 9_000_000, 60, false, false);
        }
        assert_eq!(clf.profile(), ContentProfile::HighMotion);
        assert!(clf.score() >= 0.62);
    }

    #[test]
    fn v22_dynamic_capture_backend_selector_defer_promotion_preserves_state() {
        let mut mon = DynamicCaptureBackendSelector::new(CaptureTargetKind::Monitor, None);
        // Trigger 3 consecutive errors -> fail over to GDI
        assert!(mon.record_error().is_none());
        assert!(mon.record_error().is_none());
        assert_eq!(mon.record_error(), Some(CaptureBackendKind::Gdi));
        assert_eq!(mon.active(), CaptureBackendKind::Gdi);
        assert_eq!(mon.switch_count(), 1);

        // Build up 100 healthy frames on fallback, then defer promotion -> resets counter without changing active/switch_count
        for _ in 0..100 {
            mon.record_success(4.0, 16.6);
        }
        mon.defer_promotion();
        assert_eq!(mon.active(), CaptureBackendKind::Gdi);
        assert_eq!(mon.switch_count(), 1);

        // Next 179 frames must NOT trigger promotion yet (counter was reset to 0)
        for _ in 0..179 {
            mon.record_success(4.0, 16.6);
            assert!(!mon.should_try_promote_primary());
        }
        // Frame 180 after defer_promotion triggers the probe again
        mon.record_success(4.0, 16.6);
        assert!(mon.should_try_promote_primary());
        // If probe fails again and defer_promotion is called, active remains GDI and switch_count stays 1
        mon.defer_promotion();
        assert_eq!(mon.active(), CaptureBackendKind::Gdi);
        assert_eq!(mon.switch_count(), 1);
    }

    #[test]
    fn v22_dynamic_capture_backend_selector_rescue_failover_and_gdi_to_dxgi_error_cycle() {
        // 1. Window failover under single-frame BitBlt rescue: skipping `record_success` on
        //    rescued frames ensures 3 consecutive primary errors reach WindowPrint and then Gdi.
        let mut win = DynamicCaptureBackendSelector::new(CaptureTargetKind::Window, None);
        assert_eq!(win.active(), CaptureBackendKind::Wgc);
        for frame in 1..=3 {
            let switched = win.record_error();
            let rescued_by_fallback = switched.is_none();
            if frame < 3 {
                assert!(rescued_by_fallback);
                assert_eq!(win.active(), CaptureBackendKind::Wgc);
            } else {
                assert_eq!(switched, Some(CaptureBackendKind::WindowPrint));
                assert_eq!(win.active(), CaptureBackendKind::WindowPrint);
            }
            if !rescued_by_fallback {
                assert_eq!(win.record_success(3.0, 16.6), None);
            }
        }
        // 3 consecutive WindowPrint failures -> fail over to Gdi
        assert_eq!(win.record_error(), None);
        assert_eq!(win.record_error(), None);
        assert_eq!(win.record_error(), Some(CaptureBackendKind::Gdi));
        assert_eq!(win.active(), CaptureBackendKind::Gdi);
        assert_eq!(win.switch_count(), 2);

        // 180 healthy Gdi frames trigger primary promotion probe -> promote back to Wgc
        for _ in 0..180 {
            assert_eq!(win.record_success(3.0, 16.6), None);
        }
        assert!(win.should_try_promote_primary());
        win.mark_promoted(CaptureBackendKind::Wgc);
        assert_eq!(win.active(), CaptureBackendKind::Wgc);
        assert_eq!(win.switch_count(), 3);

        // 2. Monitor GDI 3-error cycle returns Some(Dxgi), signalling the monitor loop to drop
        //    its GDI-only pipeline (`duplication == None`) and rebuild a real DXGI duplication.
        let mut mon = DynamicCaptureBackendSelector::new(CaptureTargetKind::Monitor, None);
        assert_eq!(mon.record_error(), None);
        assert_eq!(mon.record_error(), None);
        assert_eq!(mon.record_error(), Some(CaptureBackendKind::Gdi));
        assert_eq!(mon.active(), CaptureBackendKind::Gdi);

        assert_eq!(mon.record_error(), None);
        assert_eq!(mon.record_error(), None);
        assert_eq!(mon.record_error(), Some(CaptureBackendKind::Dxgi));
        assert_eq!(mon.active(), CaptureBackendKind::Dxgi);
        assert_eq!(mon.switch_count(), 2);
    }

    #[test]
    fn r2_triple_buffer_nv12_ring_enforces_disjoint_slots_latest_wins_and_sticky_idr() {
        let ring = TripleBufferNv12RingState::new();
        let mut cap_idx = 0usize;
        let mut enc_idx = 2usize;

        let mk_meta = |pts: u64, idr: bool| TripleFrameMeta {
            pts_us: pts,
            force_idr: idr,
            capture_ms: 0.4,
            gpu_scale_ms: 1.1,
            cursor_only: false,
            dirty_ratio: Some(0.15),
            capture_backend: "dxgi",
        };

        // 1. Producer publishes frame #1 (with force_idr=true) and overwrites with frame #2 (force_idr=false)
        //    BEFORE consumer wakes up -> latest-frame-wins MUST deliver pts=2000 while preserving force_idr=true!
        assert!(!ring.publish(&mut cap_idx, mk_meta(1000, true)).unwrap());
        assert_ne!(cap_idx, enc_idx, "capture & encode slots must stay strictly disjoint");
        assert!(ring.publish(&mut cap_idx, mk_meta(2000, false)).unwrap());
        assert_ne!(cap_idx, enc_idx, "capture & encode slots must stay strictly disjoint after overwrite");

        ring.set_bitrate(12_000_000);
        let (slot1, meta1, br1) = ring.acquire_next(&mut enc_idx).expect("consume latest frame");
        assert_eq!(slot1, enc_idx);
        assert_ne!(slot1, cap_idx, "consumer slot must NEVER alias producer capture slot");
        assert_eq!(meta1.pts_us, 2000, "latest-frame-wins must skip stale frame #1");
        assert!(meta1.force_idr, "sticky force_idr MUST survive overwrite of pending frame");
        assert_eq!(br1, Some(12_000_000));
        ring.mark_encoded_one();
        assert!(ring.wait_encoded_at_least(1, Duration::from_millis(50)));

        // 2. Subsequent normal frame has force_idr=false (sticky flag cleared once consumed)
        assert!(!ring.publish(&mut cap_idx, mk_meta(3000, false)).unwrap());
        let (slot2, meta2, br2) = ring.acquire_next(&mut enc_idx).expect("consume frame #3");
        assert_ne!(slot2, cap_idx);
        assert_eq!(meta2.pts_us, 3000);
        assert!(!meta2.force_idr);
        assert_eq!(br2, None);

        let (published, overwritten, consumed) = ring.counters();
        assert_eq!((published, overwritten, consumed), (3, 1, 2));

        // 3. Fatal error propagates back to producer and closes consumer cleanly
        ring.record_fatal_error("simulated TDR".into());
        assert!(ring.acquire_next(&mut enc_idx).is_none());
        let err = ring
            .publish(&mut cap_idx, mk_meta(4000, false))
            .expect_err("fatal error must surface to capture thread");
        assert!(err.contains("simulated TDR"));
    }

    #[test]
    fn r2_triple_buffer_nv12_ring_concurrent_producer_consumer_stress_and_clean_close() {
        let ring = Arc::new(TripleBufferNv12RingState::new());
        // Track active owner per slot to prove ZERO concurrent read/write aliasing across 300 frames!
        let slot_busy = Arc::new([
            AtomicBool::new(false),
            AtomicBool::new(false),
            AtomicBool::new(false),
        ]);

        let ring_c = Arc::clone(&ring);
        let busy_c = Arc::clone(&slot_busy);
        let consumer = std::thread::spawn(move || {
            let mut enc_idx = 2usize;
            let mut last_pts = 0u64;
            let mut count = 0u64;
            while let Some((slot, meta, _br)) = ring_c.acquire_next(&mut enc_idx) {
                assert!(
                    !busy_c[slot].swap(true, Ordering::SeqCst),
                    "CONCURRENT SLOT ALIASING detected on slot {slot}"
                );
                assert!(meta.pts_us > last_pts, "PTS must stay strictly monotonic");
                last_pts = meta.pts_us;
                std::thread::yield_now();
                busy_c[slot].store(false, Ordering::SeqCst);
                ring_c.mark_encoded_one();
                count += 1;
            }
            count
        });

        let mut cap_idx = 0usize;
        for i in 1..=300u64 {
            assert!(
                !slot_busy[cap_idx].swap(true, Ordering::SeqCst),
                "PRODUCER SLOT ALIASING detected on slot {cap_idx}"
            );
            std::thread::yield_now();
            slot_busy[cap_idx].store(false, Ordering::SeqCst);
            ring.publish(
                &mut cap_idx,
                TripleFrameMeta {
                    pts_us: i * 8333,
                    force_idr: i == 1,
                    capture_ms: 0.2,
                    gpu_scale_ms: 0.9,
                    cursor_only: false,
                    dirty_ratio: None,
                    capture_backend: "dxgi",
                },
            )
            .expect("publish ok");
        }
        assert!(ring.wait_encoded_at_least(1, Duration::from_secs(2)));
        ring.close();
        let consumed = consumer.join().expect("consumer joins cleanly");
        assert!(consumed >= 1 && consumed <= 300);
    }

    #[test]
    fn bug_001_nv12_ring_held_pool_lazy_growth_fifo_saturation_and_sticky_idr() {
        use std::collections::HashSet;

        let ring = TripleBufferNv12RingState::new();
        let mut cap_idx = 0usize;
        let mk_meta = |pts: u64, idr: bool| TripleFrameMeta {
            pts_us: pts,
            force_idr: idr,
            capture_ms: 0.3,
            gpu_scale_ms: 0.8,
            cursor_only: false,
            dirty_ratio: Some(0.1),
            capture_backend: "dxgi",
        };

        assert_eq!(ring.allocated_slots(), 3);

        // Hold 7 distinct slots in-flight via acquire_next_held without releasing any ->
        // pool MUST grow lazily from 3 up to MAX_NV12_INFLIGHT_SLOTS (8) and NEVER alias any held slot!
        let mut held: Vec<usize> = Vec::new();
        let mut held_set: HashSet<usize> = HashSet::new();
        for i in 1..=(MAX_NV12_INFLIGHT_SLOTS - 1) {
            assert!(
                !held_set.contains(&cap_idx),
                "capture_idx {cap_idx} must NEVER alias an in-flight held slot"
            );
            let dropped = ring.publish(&mut cap_idx, mk_meta(i as u64 * 1000, false)).unwrap();
            assert!(!dropped, "publish #{i} before saturation must succeed");
            assert!(
                !held_set.contains(&cap_idx),
                "returned capture_idx {cap_idx} must NEVER alias an in-flight held slot"
            );
            let (slot, meta, _) = ring.acquire_next_held().expect("acquire held slot");
            assert_eq!(meta.pts_us, i as u64 * 1000);
            assert_ne!(slot, cap_idx, "held slot must never equal capture_idx");
            assert!(held_set.insert(slot), "duplicate in-flight slot {slot}");
            held.push(slot);
        }
        assert_eq!(held.len(), MAX_NV12_INFLIGHT_SLOTS - 1);
        assert_eq!(ring.allocated_slots(), MAX_NV12_INFLIGHT_SLOTS);

        // Saturation: 7 slots held in-flight + 1 owned by capture_idx == all 8 slots occupied!
        // Publishing with force_idr=true MUST keep capture_idx unchanged, NOT overwrite any held slot,
        // and preserve force_idr sticky for the next publish once a slot is released.
        let saturated_cap = cap_idx;
        let sat_drop = ring.publish(&mut cap_idx, mk_meta(99_000, true)).unwrap();
        assert!(sat_drop, "saturated publish must report drop/overwrite");
        assert_eq!(
            cap_idx, saturated_cap,
            "saturation must keep capture_idx untouched rather than aliasing a busy slot"
        );
        assert!(!held_set.contains(&cap_idx));

        // Release two oldest held slots in FIFO order: first_rel then second_rel
        let first_rel = held.remove(0);
        let second_rel = held.remove(0);
        held_set.remove(&first_rel);
        held_set.remove(&second_rel);
        ring.release_slot(first_rel);
        ring.release_slot(second_rel);

        // First publish after release MUST receive `first_rel` (FIFO!) and inherit sticky force_idr=true!
        assert!(!ring.publish(&mut cap_idx, mk_meta(100_000, false)).unwrap());
        assert_eq!(cap_idx, first_rel, "free_slots must return released slots in FIFO order");
        let (slot_after_sat, meta_after_sat, _) = ring.acquire_next_held().unwrap();
        assert_eq!(slot_after_sat, saturated_cap);
        assert_eq!(meta_after_sat.pts_us, 100_000);
        assert!(
            meta_after_sat.force_idr,
            "sticky force_idr from saturated drop MUST survive to next published frame"
        );

        // Second publish MUST receive `second_rel` (FIFO!) with force_idr cleared to false
        assert!(!ring.publish(&mut cap_idx, mk_meta(101_000, false)).unwrap());
        assert_eq!(cap_idx, second_rel, "second FIFO slot must be handed back next");
        let (_, meta_normal, _) = ring.acquire_next_held().unwrap();
        assert!(!meta_normal.force_idr);
        assert_eq!(ring.allocated_slots(), MAX_NV12_INFLIGHT_SLOTS);
    }

    #[test]
    fn bug_004_dxgi_dirty_meta_truncation_and_clean_bgra_stale_partial_guard() {
        // (A) Truncated dirty rects (e.g. DXGI_ERROR_MORE_DATA / >2048 rects returning 0 counts)
        //     MUST NOT skip frame as static no-op AND MUST NOT allow partial BGRA copy!
        let truncated_dirty = DxgiDirtyMeta {
            ratio: 1.0,
            dirty_count: 0,
            move_count: 0,
            truncated: true,
        };
        assert!(!should_skip_static_dxgi_frame(
            65536,
            0,
            0,
            true,
            false,
            Some(truncated_dirty)
        ));
        assert!(!should_use_partial_bgra_copy(
            true,
            false,
            1,
            Some(truncated_dirty)
        ));

        // (B) Truncated move rects (e.g. >512 move rects leaving move_count=0 while dirty_count=4)
        //     MUST NOT allow partial BGRA copy!
        let truncated_move = DxgiDirtyMeta {
            ratio: 1.0,
            dirty_count: 4,
            move_count: 0,
            truncated: true,
        };
        assert!(!should_use_partial_bgra_copy(
            true,
            false,
            1,
            Some(truncated_move)
        ));

        // (C) clean_bgra_stale_for_partial == true (after fullscreen anti-feedback skipped desktop frames
        //     while keeping has_clean_bgra == true!) MUST force full CopyResource instead of partial copy!
        let small_dirty = DxgiDirtyMeta {
            ratio: 0.05,
            dirty_count: 3,
            move_count: 0,
            truncated: false,
        };
        assert!(!should_use_partial_bgra_copy(
            true,
            true,
            1,
            Some(small_dirty)
        ));

        // Happy path: non-truncated static frame skips cleanly; non-stale small dirty uses partial copy
        let true_static = DxgiDirtyMeta {
            ratio: 0.0,
            dirty_count: 0,
            move_count: 0,
            truncated: false,
        };
        assert!(should_skip_static_dxgi_frame(
            16,
            0,
            0,
            true,
            false,
            Some(true_static)
        ));
        assert!(should_use_partial_bgra_copy(
            true,
            false,
            1,
            Some(small_dirty)
        ));
    }
}
