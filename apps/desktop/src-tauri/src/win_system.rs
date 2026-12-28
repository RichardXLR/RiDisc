// Native Windows System Integration:
// 1. Global OS-level Hotkeys (`RegisterHotKey` / `UnregisterHotKey`) that work even when
//    RiDisc is minimized to the tray or behind fullscreen DirectX/Vulkan games.
// 2. Automatic Fullscreen Game Mode detection (`SHQueryUserNotificationState`) that signals
//    the UI to drop heavy backdrop blurs/animations while gaming, excluding RiDisc's own window.
// 3. Instant Sleep/Hibernate Resume (`WM_POWERBROADCAST`: `PBT_APMRESUMEAUTOMATIC` /
//    `PBT_APMRESUMESUSPEND`) to reconnect P2P & WebRTC in milliseconds instead of waiting for polls.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalHotkeyEvent {
    pub hotkey: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameModeEvent {
    pub active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemResumedEvent {
    pub ts: i64,
}

pub struct WinSystemCallbacks {
    pub on_hotkey: Arc<dyn Fn(String) + Send + Sync>,
    pub on_game_mode: Arc<dyn Fn(bool) + Send + Sync>,
    pub on_system_resumed: Arc<dyn Fn() + Send + Sync>,
}

const MOD_ALT_BIT: u32 = 0x0001;
const MOD_CONTROL_BIT: u32 = 0x0002;
const MOD_SHIFT_BIT: u32 = 0x0004;
const MOD_WIN_BIT: u32 = 0x0008;
const MOD_NOREPEAT_BIT: u32 = 0x4000;

/// Parses a normalized UI hotkey combo string (e.g. `"Alt+M"`, `"Ctrl+Shift+B"`, `"F9"`,
/// `"Numpad1"`, `"Alt+1"`) into Win32 `(modifiers, virtual_key)`.
///
/// Safety guard: refuses bare alphanumeric typing keys (e.g. `"M"`, `"1"`, `"Space"`) without
/// `Alt`/`Ctrl` so RiDisc NEVER hijacks normal typing in games or other applications.
/// Dedicated function keys (`F1..F12`) and `Numpad*` keys are allowed both bare and with modifiers.
pub fn parse_hotkey_to_win32(combo: &str) -> Option<(u32, u32)> {
    let trimmed = combo.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    let mut modifiers: u32 = 0;
    let mut key_token: Option<&str> = None;

    for raw_part in trimmed.split('+') {
        let part = raw_part.trim();
        if part.is_empty() {
            continue;
        }
        match part.to_ascii_lowercase().as_str() {
            "alt" | "option" => modifiers |= MOD_ALT_BIT,
            "ctrl" | "control" => modifiers |= MOD_CONTROL_BIT,
            "shift" => modifiers |= MOD_SHIFT_BIT,
            "meta" | "win" | "super" | "cmd" => modifiers |= MOD_WIN_BIT,
            _ => {
                if key_token.is_some() {
                    return None;
                }
                key_token = Some(part);
            }
        }
    }

    let key = key_token?;
    let (vk, allow_bare) = parse_virtual_key(key)?;
    let has_safe_mod = (modifiers & (MOD_ALT_BIT | MOD_CONTROL_BIT | MOD_WIN_BIT)) != 0;
    if !allow_bare && !has_safe_mod {
        return None;
    }

    Some((modifiers | MOD_NOREPEAT_BIT, vk))
}

fn parse_virtual_key(token: &str) -> Option<(u32, bool)> {
    let upper = token.trim().to_ascii_uppercase();
    if upper.len() == 1 {
        let b = upper.as_bytes()[0];
        if b.is_ascii_uppercase() || b.is_ascii_digit() {
            return Some((u32::from(b), false));
        }
    }
    if let Some(rest) = upper.strip_prefix("KEY") {
        if rest.len() == 1 && rest.as_bytes()[0].is_ascii_uppercase() {
            return Some((u32::from(rest.as_bytes()[0]), false));
        }
    }
    if let Some(rest) = upper.strip_prefix("DIGIT") {
        if rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit() {
            return Some((u32::from(rest.as_bytes()[0]), false));
        }
    }
    match upper.as_str() {
        "F1" => Some((0x70, true)),
        "F2" => Some((0x71, true)),
        "F3" => Some((0x72, true)),
        "F4" => Some((0x73, true)),
        "F5" => Some((0x74, true)),
        "F6" => Some((0x75, true)),
        "F7" => Some((0x76, true)),
        "F8" => Some((0x77, true)),
        "F9" => Some((0x78, true)),
        "F10" => Some((0x79, true)),
        "F11" => Some((0x7A, true)),
        "F12" => Some((0x7B, true)),
        "NUMPAD0" => Some((0x60, true)),
        "NUMPAD1" => Some((0x61, true)),
        "NUMPAD2" => Some((0x62, true)),
        "NUMPAD3" => Some((0x63, true)),
        "NUMPAD4" => Some((0x64, true)),
        "NUMPAD5" => Some((0x65, true)),
        "NUMPAD6" => Some((0x66, true)),
        "NUMPAD7" => Some((0x67, true)),
        "NUMPAD8" => Some((0x68, true)),
        "NUMPAD9" => Some((0x69, true)),
        "NUMPADMULTIPLY" => Some((0x6A, true)),
        "NUMPADADD" => Some((0x6B, true)),
        "NUMPADSUBTRACT" => Some((0x6D, true)),
        "NUMPADDECIMAL" => Some((0x6E, true)),
        "NUMPADDIVIDE" => Some((0x6F, true)),
        "SPACE" => Some((0x20, false)),
        "INSERT" => Some((0x2D, true)),
        "DELETE" => Some((0x2E, false)),
        "HOME" => Some((0x24, false)),
        "END" => Some((0x23, false)),
        "PAGEUP" => Some((0x21, false)),
        "PAGEDOWN" => Some((0x22, false)),
        _ => None,
    }
}

pub struct WinSystemController {
    desired_hotkeys: Arc<Mutex<Vec<String>>>,
    msg_hwnd: Arc<AtomicIsize>,
    main_hwnd: Arc<AtomicIsize>,
    shutdown_requested: Arc<AtomicBool>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl WinSystemController {
    pub fn start(
        main_hwnd: isize,
        initial_hotkeys: Vec<String>,
        callbacks: WinSystemCallbacks,
    ) -> Self {
        let desired_hotkeys = Arc::new(Mutex::new(initial_hotkeys));
        let msg_hwnd = Arc::new(AtomicIsize::new(0));
        let main_hwnd_atomic = Arc::new(AtomicIsize::new(main_hwnd));
        let shutdown_requested = Arc::new(AtomicBool::new(false));

        #[cfg(windows)]
        let thread = {
            let desired_bg = Arc::clone(&desired_hotkeys);
            let msg_hwnd_bg = Arc::clone(&msg_hwnd);
            let main_hwnd_bg = Arc::clone(&main_hwnd_atomic);
            let shutdown_bg = Arc::clone(&shutdown_requested);
            let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
            let handle = std::thread::Builder::new()
                .name("ridisc-win-system".into())
                .spawn(move || {
                    win_impl::run_message_loop(
                        desired_bg,
                        msg_hwnd_bg,
                        main_hwnd_bg,
                        shutdown_bg,
                        callbacks,
                        ready_tx,
                    );
                })
                .ok();
            if handle.is_some() {
                let _ = ready_rx.recv_timeout(std::time::Duration::from_millis(500));
            }
            handle
        };

        #[cfg(not(windows))]
        let thread = {
            let _ = callbacks;
            None
        };

        Self {
            desired_hotkeys,
            msg_hwnd,
            main_hwnd: main_hwnd_atomic,
            shutdown_requested,
            thread: Mutex::new(thread),
        }
    }

    pub fn set_main_hwnd(&self, hwnd: isize) {
        self.main_hwnd.store(hwnd, Ordering::Release);
    }

    /// Replaces the active set of Win32 global hotkeys atomically on the message-loop thread.
    pub fn sync_hotkeys(&self, hotkeys: Vec<String>) -> usize {
        let mut deduped: Vec<String> = Vec::new();
        for raw in hotkeys.into_iter().take(64) {
            let trimmed = raw.trim().to_string();
            if parse_hotkey_to_win32(&trimmed).is_some()
                && !deduped.iter().any(|h| h.eq_ignore_ascii_case(&trimmed))
            {
                deduped.push(trimmed);
            }
        }
        let count = deduped.len();
        if let Ok(mut guard) = self.desired_hotkeys.lock() {
            *guard = deduped;
        }
        #[cfg(windows)]
        {
            let raw_hwnd = self.msg_hwnd.load(Ordering::Acquire);
            if raw_hwnd != 0 {
                win_impl::post_sync_hotkeys(raw_hwnd);
            }
        }
        count
    }

    pub fn shutdown(&self) {
        // Dekker SeqCst fence with `run_message_loop`: prevents deadlock if shutdown()
        // runs before the worker thread finishes CreateWindowExW and publishes `msg_hwnd`.
        self.shutdown_requested.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        {
            let raw_hwnd = self.msg_hwnd.swap(0, Ordering::SeqCst);
            if raw_hwnd != 0 {
                win_impl::post_close(raw_hwnd);
            }
        }
        if let Ok(mut guard) = self.thread.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}

impl Drop for WinSystemController {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(windows)]
mod win_impl {
    use super::*;
    use std::ffi::c_void;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS,
    };
    use windows::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUNS_BUSY, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetForegroundWindow,
        GetMessageW, GetWindowLongPtrW, KillTimer, PostMessageW, PostQuitMessage, RegisterClassW,
        SetTimer, SetWindowLongPtrW, TranslateMessage, UnregisterClassW, GWLP_USERDATA, MSG,
        PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, WM_APP, WM_CLOSE, WM_DESTROY, WM_HOTKEY,
        WM_POWERBROADCAST, WM_TIMER, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
    };

    const WM_APP_SYNC_HOTKEYS: u32 = WM_APP + 1;
    const TIMER_GAME_MODE_ID: usize = 1;
    const GAME_MODE_POLL_MS: u32 = 2000;

    struct WindowState {
        desired_hotkeys: Arc<Mutex<Vec<String>>>,
        main_hwnd: Arc<AtomicIsize>,
        callbacks: WinSystemCallbacks,
        registered: HashMap<i32, String>,
        game_mode_active: bool,
    }

    impl WindowState {
        fn apply_hotkeys(&mut self, hwnd: HWND) {
            for &id in self.registered.keys() {
                unsafe {
                    let _ = UnregisterHotKey(Some(hwnd), id);
                }
            }
            self.registered.clear();

            let desired = self
                .desired_hotkeys
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();

            let mut next_id: i32 = 1;
            for combo in desired {
                let Some((mods, vk)) = parse_hotkey_to_win32(&combo) else {
                    continue;
                };
                let ok = unsafe { RegisterHotKey(Some(hwnd), next_id, HOT_KEY_MODIFIERS(mods), vk) }
                    .is_ok();
                if ok {
                    self.registered.insert(next_id, combo);
                    next_id += 1;
                } else {
                    tracing::debug!(hotkey = %combo, "Win32 RegisterHotKey already claimed by another app");
                }
            }
        }

        fn clear_hotkeys(&mut self, hwnd: HWND) {
            for &id in self.registered.keys() {
                unsafe {
                    let _ = UnregisterHotKey(Some(hwnd), id);
                }
            }
            self.registered.clear();
        }

        fn poll_game_mode(&mut self) {
            let main_hwnd = self.main_hwnd.load(Ordering::Acquire);
            let fg_hwnd = unsafe { GetForegroundWindow().0 as isize };
            let ridisc_is_foreground = main_hwnd != 0 && fg_hwnd == main_hwnd;

            let is_game_fullscreen = if ridisc_is_foreground {
                false
            } else {
                unsafe {
                    matches!(
                        SHQueryUserNotificationState(),
                        Ok(QUNS_RUNNING_D3D_FULL_SCREEN) | Ok(QUNS_BUSY)
                    )
                }
            };

            if is_game_fullscreen != self.game_mode_active {
                self.game_mode_active = is_game_fullscreen;
                tracing::info!(
                    active = is_game_fullscreen,
                    "Automatic Windows Fullscreen Game Mode state changed"
                );
                (self.callbacks.on_game_mode)(is_game_fullscreen);
            }
        }
    }

    pub fn post_sync_hotkeys(raw_hwnd: isize) {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(raw_hwnd as *mut c_void)),
                WM_APP_SYNC_HOTKEYS,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }

    pub fn post_close(raw_hwnd: isize) {
        unsafe {
            let _ = PostMessageW(
                Some(HWND(raw_hwnd as *mut c_void)),
                WM_CLOSE,
                WPARAM(0),
                LPARAM(0),
            );
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let state_ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowState;
        if !state_ptr.is_null() {
            let st = &mut *state_ptr;
            match msg {
                WM_APP_SYNC_HOTKEYS => {
                    st.apply_hotkeys(hwnd);
                    return LRESULT(0);
                }
                WM_HOTKEY => {
                    let id = wparam.0 as i32;
                    if let Some(combo) = st.registered.get(&id).cloned() {
                        (st.callbacks.on_hotkey)(combo);
                    }
                    return LRESULT(0);
                }
                WM_TIMER => {
                    if wparam.0 == TIMER_GAME_MODE_ID {
                        st.poll_game_mode();
                    }
                    return LRESULT(0);
                }
                WM_POWERBROADCAST => {
                    let evt = wparam.0 as u32;
                    if evt == PBT_APMRESUMEAUTOMATIC || evt == PBT_APMRESUMESUSPEND {
                        tracing::info!(
                            power_event = evt,
                            "Win32 WM_POWERBROADCAST system resume received"
                        );
                        (st.callbacks.on_system_resumed)();
                    }
                    return LRESULT(1);
                }
                WM_CLOSE => {
                    let _ = KillTimer(Some(hwnd), TIMER_GAME_MODE_ID);
                    st.clear_hotkeys(hwnd);
                    let _ = DestroyWindow(hwnd);
                    return LRESULT(0);
                }
                WM_DESTROY => {
                    SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                    PostQuitMessage(0);
                    return LRESULT(0);
                }
                _ => {}
            }
        } else if msg == WM_CLOSE {
            let _ = DestroyWindow(hwnd);
            return LRESULT(0);
        } else if msg == WM_DESTROY {
            PostQuitMessage(0);
            return LRESULT(0);
        }

        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    pub fn run_message_loop(
        desired_hotkeys: Arc<Mutex<Vec<String>>>,
        msg_hwnd: Arc<AtomicIsize>,
        main_hwnd: Arc<AtomicIsize>,
        shutdown_requested: Arc<AtomicBool>,
        callbacks: WinSystemCallbacks,
        ready_tx: std::sync::mpsc::Sender<()>,
    ) {
        let hinstance = unsafe { GetModuleHandleW(None).unwrap_or_default() };
        let class_name: Vec<u16> = format!(
            "RiDiscWinSystemMsgWnd_{}\0",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        )
        .encode_utf16()
        .collect();

        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        unsafe {
            let _ = RegisterClassW(&wc);
        }

        // Hidden zero-size top-level popup window (no taskbar button, no focus stealing) so
        // Windows delivers BOTH `WM_HOTKEY` and top-level `WM_POWERBROADCAST` notifications!
        let Ok(hwnd) = (unsafe {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                PCWSTR(class_name.as_ptr()),
                PCWSTR::null(),
                WS_POPUP,
                0,
                0,
                0,
                0,
                None,
                None,
                Some(hinstance.into()),
                None,
            )
        }) else {
            unsafe {
                let _ = UnregisterClassW(PCWSTR(class_name.as_ptr()), Some(hinstance.into()));
            }
            let _ = ready_tx.send(());
            return;
        };

        let mut boxed = Box::new(WindowState {
            desired_hotkeys,
            main_hwnd,
            callbacks,
            registered: HashMap::new(),
            game_mode_active: false,
        });

        unsafe {
            SetWindowLongPtrW(
                hwnd,
                GWLP_USERDATA,
                (&mut *boxed as *mut WindowState) as isize,
            );
            boxed.apply_hotkeys(hwnd);
            let _ = SetTimer(Some(hwnd), TIMER_GAME_MODE_ID, GAME_MODE_POLL_MS, None);
        }

        msg_hwnd.store(hwnd.0 as isize, Ordering::SeqCst);
        let _ = ready_tx.send(());

        if shutdown_requested.load(Ordering::SeqCst) {
            msg_hwnd.store(0, Ordering::SeqCst);
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
        } else {
            let mut msg = MSG::default();
            unsafe {
                // `GetMessageW` returns > 0 for messages, 0 for WM_QUIT, and -1 on error.
                // Checking `.0 <= 0` prevents an infinite 100%-CPU spin if GetMessageW returns -1!
                loop {
                    let ret = GetMessageW(&mut msg, None, 0, 0).0;
                    if ret <= 0 {
                        break;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
        msg_hwnd.store(0, Ordering::SeqCst);
        // `boxed` drops cleanly after the message loop exits and GWLP_USERDATA is cleared.
        drop(boxed);
        unsafe {
            let _ = UnregisterClassW(PCWSTR(class_name.as_ptr()), Some(hinstance.into()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hotkey_maps_modifiers_fkeys_numpad_and_blocks_bare_typing() {
        assert_eq!(
            parse_hotkey_to_win32("Alt+M"),
            Some((MOD_ALT_BIT | MOD_NOREPEAT_BIT, b'M' as u32))
        );
        assert_eq!(
            parse_hotkey_to_win32("Ctrl+Shift+B"),
            Some((
                MOD_CONTROL_BIT | MOD_SHIFT_BIT | MOD_NOREPEAT_BIT,
                b'B' as u32
            ))
        );
        assert_eq!(
            parse_hotkey_to_win32("F9"),
            Some((MOD_NOREPEAT_BIT, 0x78))
        );
        assert_eq!(
            parse_hotkey_to_win32("Numpad1"),
            Some((MOD_NOREPEAT_BIT, 0x61))
        );
        assert_eq!(
            parse_hotkey_to_win32("Alt+Digit5"),
            Some((MOD_ALT_BIT | MOD_NOREPEAT_BIT, b'5' as u32))
        );

        // Safety: bare typing keys must NEVER hijack system-wide input
        assert_eq!(parse_hotkey_to_win32("M"), None);
        assert_eq!(parse_hotkey_to_win32("Space"), None);
        assert_eq!(parse_hotkey_to_win32("Shift+A"), None);
        assert_eq!(parse_hotkey_to_win32(""), None);
    }

    #[test]
    fn win_system_controller_starts_syncs_and_shuts_down_cleanly() {
        let ctrl = WinSystemController::start(
            0,
            vec!["Ctrl+Alt+Shift+F12".to_string()],
            WinSystemCallbacks {
                on_hotkey: Arc::new(|_| {}),
                on_game_mode: Arc::new(|_| {}),
                on_system_resumed: Arc::new(|| {}),
            },
        );
        let registered = ctrl.sync_hotkeys(vec![
            "Ctrl+Alt+Shift+F11".to_string(),
            "M".to_string(), // invalid bare key -> filtered out
            "Ctrl+Alt+Shift+F11".to_string(), // duplicate -> deduped
        ]);
        assert_eq!(registered, 1);
        ctrl.shutdown();
        // BUG-RS-14: idempotent second shutdown must return immediately without blocking
        ctrl.shutdown();
        assert!(ctrl.shutdown_requested.load(Ordering::SeqCst));
    }
}
