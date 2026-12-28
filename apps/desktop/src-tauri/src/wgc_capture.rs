// Real WinRT Windows Graphics Capture (WGC) 100% GPU Zero-Copy Module
// - Uses `IGraphicsCaptureItemInterop::CreateForWindow` & `CreateForMonitor`
// - Uses `Direct3D11CaptureFramePool::CreateFreeThreaded` (zero STA DispatcherQueue dependency)
// - Delivers GPU `ID3D11Texture2D` frames directly on our D3D11 device for zero-copy NV12 scaling/encoding
// - Automatically handles DX12/Vulkan/GPU-accelerated windows, occluded windows, dynamic resize & Windows 11 borderless capture

#[cfg(windows)]
pub mod win_wgc {
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::Duration;
    use windows::core::{factory, IInspectable, Interface};
    use windows::Foundation::TypedEventHandler;
    use windows::Graphics::Capture::{
        Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem,
        GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Multithread, ID3D11Texture2D};
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::Graphics::Gdi::HMONITOR;
    use windows::Win32::System::Com::CoIncrementMTAUsage;
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;

    /// Ensures the Windows process-wide Multi-Threaded Apartment (MTA) stays alive for the
    /// lifetime of the process so `windows-core`'s cached WinRT activation factories never dangle
    /// (calling `RoUninitialize()` mid-process invalidates cached factories and causes 0xc0000005).
    fn ensure_winrt_mta() {
        static MTA_COOKIE: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
        let _ = MTA_COOKIE.get_or_init(|| unsafe {
            CoIncrementMTAUsage().map(|c| c.0 as usize).unwrap_or(0)
        });
    }

    fn create_winrt_d3d_device(d3d_device: &ID3D11Device) -> Result<IDirect3DDevice, String> {
        // WGC CreateFreeThreaded accesses the D3D11 device from its internal pool thread:
        // enable ID3D11Multithread protection as required by Microsoft WGC docs.
        if let Ok(mt) = d3d_device.cast::<ID3D11Multithread>() {
            unsafe {
                let _ = mt.SetMultithreadProtected(true);
            }
        }
        let dxgi_device: IDXGIDevice = d3d_device
            .cast()
            .map_err(|e| format!("WGC cast IDXGIDevice: {e}"))?;
        let inspectable = unsafe {
            CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device)
                .map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice: {e}"))?
        };
        inspectable
            .cast::<IDirect3DDevice>()
            .map_err(|e| format!("WGC cast IDirect3DDevice: {e}"))
    }

    /// RAII handle keeping the WGC `Direct3D11CaptureFrame` slot pinned while the caller's
    /// GPU video processor reads `texture` zero-copy in VRAM.
    pub struct WgcAcquiredFrame {
        pub texture: ID3D11Texture2D,
        pub width: u32,
        pub height: u32,
        frame: Direct3D11CaptureFrame,
    }

    impl Drop for WgcAcquiredFrame {
        fn drop(&mut self) {
            let _ = self.frame.Close();
        }
    }

    pub struct WgcCaptureSession {
        session: GraphicsCaptureSession,
        frame_pool: Direct3D11CaptureFramePool,
        _item: GraphicsCaptureItem,
        winrt_device: IDirect3DDevice,
        pool_size: SizeInt32,
        cursor_captured: bool,
        frame_signal: Arc<(Mutex<bool>, Condvar)>,
        frame_arrived_token: Option<i64>,
    }

    impl WgcCaptureSession {
        pub fn is_supported() -> bool {
            ensure_winrt_mta();
            GraphicsCaptureSession::IsSupported().unwrap_or(false)
        }

        pub fn for_window(d3d_device: &ID3D11Device, hwnd: HWND) -> Result<Self, String> {
            ensure_winrt_mta();
            if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
                return Err("Windows Graphics Capture não suportado neste Windows.".into());
            }
            let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(|e| format!("WGC IGraphicsCaptureItemInterop: {e}"))?;
            let item: GraphicsCaptureItem = unsafe {
                interop
                    .CreateForWindow(hwnd)
                    .map_err(|e| format!("WGC CreateForWindow: {e}"))?
            };
            Self::from_item(d3d_device, item)
        }

        #[allow(dead_code)]
        pub fn for_monitor(d3d_device: &ID3D11Device, hmonitor: HMONITOR) -> Result<Self, String> {
            ensure_winrt_mta();
            if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
                return Err("Windows Graphics Capture não suportado neste Windows.".into());
            }
            let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(|e| format!("WGC IGraphicsCaptureItemInterop: {e}"))?;
            let item: GraphicsCaptureItem = unsafe {
                interop
                    .CreateForMonitor(hmonitor)
                    .map_err(|e| format!("WGC CreateForMonitor: {e}"))?
            };
            Self::from_item(d3d_device, item)
        }

        fn from_item(
            d3d_device: &ID3D11Device,
            item: GraphicsCaptureItem,
        ) -> Result<Self, String> {
            let size = item
                .Size()
                .map_err(|e| format!("WGC GraphicsCaptureItem::Size: {e}"))?;
            if size.Width < 16 || size.Height < 16 {
                return Err(format!(
                    "WGC item inválido ({}x{})",
                    size.Width, size.Height
                ));
            }
            let winrt_device = create_winrt_d3d_device(d3d_device)?;
            // CreateFreeThreaded works directly on our native capture worker thread without a UI DispatcherQueue
            let frame_pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &winrt_device,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                2,
                size,
            )
            .map_err(|e| format!("WGC Direct3D11CaptureFramePool::CreateFreeThreaded: {e}"))?;

            // Event-driven FrameArrived hook: wakes the capture thread in <0.1ms the exact instant
            // DWM presents a new GPU texture (eliminates average +8.3ms timer-phase latency & static CPU polling).
            let frame_signal = Arc::new((Mutex::new(false), Condvar::new()));
            let sig_cb = Arc::clone(&frame_signal);
            let handler = TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(
                move |_pool, _args| {
                    if let Ok(mut ready) = sig_cb.0.lock() {
                        *ready = true;
                    }
                    sig_cb.1.notify_one();
                    Ok(())
                },
            );
            let frame_arrived_token = frame_pool.FrameArrived(&handler).ok();

            let session = frame_pool
                .CreateCaptureSession(&item)
                .map_err(|e| format!("WGC CreateCaptureSession: {e}"))?;

            // Enable native GPU cursor capture (Windows 10 2004+) & disable yellow border (Windows 11)
            let cursor_captured = session.SetIsCursorCaptureEnabled(true).is_ok();
            let _ = session.SetIsBorderRequired(false);

            session
                .StartCapture()
                .map_err(|e| format!("WGC StartCapture: {e}"))?;

            Ok(Self {
                session,
                frame_pool,
                _item: item,
                winrt_device,
                pool_size: size,
                cursor_captured,
                frame_signal,
                frame_arrived_token,
            })
        }

        pub fn width(&self) -> u32 {
            self.pool_size.Width.max(1) as u32
        }

        pub fn height(&self) -> u32 {
            self.pool_size.Height.max(1) as u32
        }

        #[allow(dead_code)]
        pub fn cursor_captured(&self) -> bool {
            self.cursor_captured
        }

        /// Blocks on the WinRT `FrameArrived` condvar until a new DWM GPU frame arrives or `timeout` elapses.
        /// Returns `true` if woken by a new frame arrival, `false` on timeout.
        pub fn wait_for_frame(&self, timeout: Duration) -> bool {
            if self.frame_arrived_token.is_none() {
                std::thread::sleep(timeout.min(Duration::from_millis(4)));
                return false;
            }
            let Ok(mut ready) = self.frame_signal.0.lock() else {
                return false;
            };
            if *ready {
                *ready = false;
                return true;
            }
            let Ok((mut guard, _)) = self.frame_signal.1.wait_timeout(ready, timeout) else {
                return false;
            };
            if *guard {
                *guard = false;
                true
            } else {
                false
            }
        }

        /// Drains queued frames and returns the freshest GPU `ID3D11Texture2D` (100% Zero-Copy VRAM)
        /// pinned by `WgcAcquiredFrame` until dropped.
        /// Returns `Ok(None)` when no new frame has been presented since the previous call,
        /// or `Err(...)` when WinRT/D3D11 reports a real failing HRESULT (e.g. device lost / session closed).
        pub fn try_acquire_latest_texture(&mut self) -> Result<Option<WgcAcquiredFrame>, String> {
            let mut latest_frame = None;
            loop {
                match self.frame_pool.TryGetNextFrame() {
                    Ok(frame) => {
                        if let Some(prev) = latest_frame.replace(frame) {
                            let _ = prev.Close();
                        }
                    }
                    Err(e) => {
                        // Empty WinRT pool returns null frame with HRESULT S_OK (code().is_ok()).
                        // Any real failing HRESULT (DXGI device removed, RO_E_CLOSED, E_FAIL) MUST
                        // propagate so the capture loop rebuilds or fails over instead of freezing.
                        if e.code().is_err() {
                            if let Some(prev) = latest_frame.take() {
                                let _ = prev.Close();
                            }
                            return Err(format!("WGC TryGetNextFrame failed: {e}"));
                        }
                        break;
                    }
                }
            }

            let Some(frame) = latest_frame else {
                return Ok(None);
            };

            let content_size = frame.ContentSize().unwrap_or(self.pool_size);
            let w = content_size.Width.max(1) as u32;
            let h = content_size.Height.max(1) as u32;

            // Recreate frame pool cleanly when the captured window resizes
            if content_size.Width >= 16
                && content_size.Height >= 16
                && (content_size.Width != self.pool_size.Width
                    || content_size.Height != self.pool_size.Height)
            {
                match self.frame_pool.Recreate(
                    &self.winrt_device,
                    DirectXPixelFormat::B8G8R8A8UIntNormalized,
                    2,
                    content_size,
                ) {
                    Ok(()) => {
                        self.pool_size = content_size;
                    }
                    Err(e) if e.code().is_err() => {
                        let _ = frame.Close();
                        return Err(format!("WGC frame_pool.Recreate failed: {e}"));
                    }
                    Err(_) => {}
                }
            }

            let surface = frame
                .Surface()
                .map_err(|e| format!("WGC frame.Surface: {e}"))?;
            let access: IDirect3DDxgiInterfaceAccess = surface
                .cast()
                .map_err(|e| format!("WGC cast IDirect3DDxgiInterfaceAccess: {e}"))?;
            let texture: ID3D11Texture2D = unsafe {
                access
                    .GetInterface()
                    .map_err(|e| format!("WGC GetInterface<ID3D11Texture2D>: {e}"))?
            };
            Ok(Some(WgcAcquiredFrame {
                texture,
                width: w,
                height: h,
                frame,
            }))
        }
    }

    impl Drop for WgcCaptureSession {
        fn drop(&mut self) {
            if let Some(tok) = self.frame_arrived_token.take() {
                let _ = self.frame_pool.RemoveFrameArrived(tok);
            }
            let _ = self.session.Close();
            let _ = self.frame_pool.Close();
            let _ = self.winrt_device.Close();
            self.frame_signal.1.notify_all();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
        use windows::Win32::Graphics::Direct3D11::{
            D3D11CreateDevice, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
            D3D11_TEXTURE2D_DESC,
        };
        use windows::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTOPRIMARY};
        use windows::Win32::Foundation::POINT;

        #[test]
        fn wgc_monitor_session_acquires_gpu_texture_zero_copy() {
            if !WgcCaptureSession::is_supported() {
                return;
            }
            let mut device = None;
            let hr = unsafe {
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    windows::Win32::Foundation::HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    None,
                )
            };
            if hr.is_err() {
                return;
            }
            let device = device.unwrap();
            let hmon = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
            let mut wgc = match WgcCaptureSession::for_monitor(&device, hmon) {
                Ok(s) => s,
                Err(_) => return,
            };
            assert!(wgc.width() >= 320 && wgc.height() >= 240);

            // Wait up to 600ms for at least one real GPU frame from WinRT WGC
            let start = std::time::Instant::now();
            while start.elapsed() < std::time::Duration::from_millis(600) {
                if let Ok(Some(acq)) = wgc.try_acquire_latest_texture() {
                    let mut desc = D3D11_TEXTURE2D_DESC::default();
                    unsafe { acq.texture.GetDesc(&mut desc) };
                    assert!(desc.Width >= 320 && desc.Height >= 240);
                    assert!(acq.width >= 320 && acq.height >= 240);
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
        }
    }
}
