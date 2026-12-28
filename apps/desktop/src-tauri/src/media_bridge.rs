// Native Windows Media Bridge for RiDisc Desktop (.exe)
// - Ephemeral loopback HTTP/1.1 server (127.0.0.1:0 + 128-bit random token)
// - Full RFC 7233 Accept-Ranges / 206 Partial Content byte-range streaming (fixes WebView2 blob: video bug)
// - On-demand Windows Media Foundation video transcoder (ANY video -> H.264 + AAC MP4)
// - On-demand Windows Imaging Component (WIC) universal image decoder (HEIC/TIFF/BMP/ICO/JXR/DDS/RAW -> PNG)
// - Strict bounded LRU disk cache in per-process temp dir with automatic cleanup on drop/shutdown

use rand::RngCore;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

const MAX_UPLOAD_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB per media preview
const MAX_CACHE_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB total disk cache cap
const MAX_CACHE_ENTRIES: usize = 32;
const MAX_CONCURRENT_CONNS: usize = 24;
const STREAM_BUF_BYTES: usize = 64 * 1024;
const STREAM_BUF_POOL_CAP: usize = 8;

/// Bounded reusable pool of 64 KiB streaming I/O buffers for HTTP `/upload` and `/media/` range
/// requests, eliminating per-request 64 KiB heap churn while releasing buffers on room leave/shutdown.
struct StreamBufferPool {
    free: Mutex<Vec<Vec<u8>>>,
}

impl StreamBufferPool {
    fn new() -> Self {
        Self {
            free: Mutex::new(Vec::with_capacity(STREAM_BUF_POOL_CAP)),
        }
    }

    fn checkout(&self) -> PooledStreamBuffer<'_> {
        let buf = self
            .free
            .lock()
            .ok()
            .and_then(|mut g| g.pop())
            .unwrap_or_else(|| vec![0u8; STREAM_BUF_BYTES]);
        PooledStreamBuffer {
            pool: self,
            buf: Some(buf),
        }
    }

    fn clear(&self) {
        if let Ok(mut g) = self.free.lock() {
            g.clear();
            g.shrink_to_fit();
        }
    }
}

struct PooledStreamBuffer<'a> {
    pool: &'a StreamBufferPool,
    buf: Option<Vec<u8>>,
}

impl std::ops::Deref for PooledStreamBuffer<'_> {
    type Target = [u8];
    fn deref(&self) -> &Self::Target {
        self.buf.as_deref().unwrap_or(&[])
    }
}

impl std::ops::DerefMut for PooledStreamBuffer<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.buf.as_deref_mut().unwrap_or(&mut [])
    }
}

impl Drop for PooledStreamBuffer<'_> {
    fn drop(&mut self) {
        if let Some(buf) = self.buf.take() {
            if buf.len() == STREAM_BUF_BYTES {
                if let Ok(mut g) = self.pool.free.lock() {
                    if g.len() < STREAM_BUF_POOL_CAP {
                        g.push(buf);
                    }
                }
            }
        }
    }
}

/// Strict positive allowlist of passive audio/video/image extensions permitted on disk
/// and eligible for external OS playback (`ShellExecuteW`). Everything else (`.hta`, `.jar`,
/// `.wsf`, `.jse`, `.exe`, `.bat`, `.ps1`, `.svg`, `.html`, `.lnk`, `.reg`, etc.) normalizes to `bin`.
const SAFE_MEDIA_EXTS: &[&str] = &[
    // Video
    "mp4", "m4v", "mov", "qt", "3gp", "3g2", "f4v", "mp4v", "webm", "mkv", "ogv", "ogm", "ogg",
    "avi", "divx", "xvid", "wmv", "asf", "flv", "ts", "m2ts", "mts", "mpeg", "mpg", "mpe", "vob",
    // Image
    "png", "apng", "jpg", "jpeg", "jpe", "jfif", "pjpeg", "gif", "webp", "avif", "bmp", "dib",
    "ico", "cur", "tif", "tiff", "heic", "heif", "jxl",
    // Audio
    "mp3", "wav", "flac", "aac", "m4a", "opus", "oga", "weba", "wma", "aiff", "aif", "amr", "caf",
];

fn is_safe_media_ext(ext: &str) -> bool {
    SAFE_MEDIA_EXTS.contains(&ext)
}

fn validate_external_open_path(temp_dir: &Path, path: &Path) -> Result<PathBuf, String> {
    let canonical_root = fs::canonicalize(temp_dir)
        .map_err(|_| "Diretório temporário de mídia indisponível.".to_string())?;
    let canonical_path = fs::canonicalize(path)
        .map_err(|_| "Arquivo de mídia temporário não encontrado.".to_string())?;
    if !canonical_path.starts_with(&canonical_root) || !canonical_path.is_file() {
        return Err("Arquivo de mídia temporário fora do diretório permitido.".into());
    }
    let ext = canonical_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !is_safe_media_ext(&ext) {
        return Err("Tipo de arquivo bloqueado para abertura externa por segurança.".into());
    }
    Ok(canonical_path)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMediaServerInfo {
    pub base_url: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVideoMeta {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub duration_sec: f64,
    pub has_audio: bool,
}

#[derive(Debug, Clone)]
struct MediaCacheEntry {
    original_path: PathBuf,
    original_size: u64,
    serve_mime: String,
    transcoded_path: Option<PathBuf>,
    transcoded_size: u64,
    decoded_image_path: Option<PathBuf>,
    decoded_image_size: u64,
    thumb_path: Option<PathBuf>,
    thumb_size: u64,
    audio_wav_path: Option<PathBuf>,
    audio_wav_size: u64,
    transcode_lock: Arc<Mutex<()>>,
    image_lock: Arc<Mutex<()>>,
    thumb_lock: Arc<Mutex<()>>,
    audio_lock: Arc<Mutex<()>>,
}

struct MediaCacheState {
    entries: HashMap<String, MediaCacheEntry>,
    lru: VecDeque<String>,
    total_bytes: u64,
}

impl MediaCacheState {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            lru: VecDeque::new(),
            total_bytes: 0,
        }
    }

    fn touch_lru(&mut self, id: &str) {
        if !self.entries.contains_key(id) {
            return;
        }
        if let Some(pos) = self.lru.iter().position(|x| x == id) {
            self.lru.remove(pos);
        }
        self.lru.push_back(id.to_string());
    }

    fn remove_entry(&mut self, id: &str) {
        self.remove_entry_preserving(id, None);
    }

    fn remove_entry_preserving(&mut self, id: &str, keep_path: Option<&Path>) {
        if let Some(entry) = self.entries.remove(id) {
            let entry_bytes = entry
                .original_size
                .saturating_add(entry.transcoded_size)
                .saturating_add(entry.decoded_image_size)
                .saturating_add(entry.thumb_size)
                .saturating_add(entry.audio_wav_size);
            self.total_bytes = self.total_bytes.saturating_sub(entry_bytes);
            if keep_path.map(|kp| kp != entry.original_path.as_path()).unwrap_or(true) {
                let _ = fs::remove_file(&entry.original_path);
            }
            if let Some(p) = entry.transcoded_path {
                let _ = fs::remove_file(p);
            }
            if let Some(p) = entry.decoded_image_path {
                let _ = fs::remove_file(p);
            }
            if let Some(p) = entry.thumb_path {
                let _ = fs::remove_file(p);
            }
            if let Some(p) = entry.audio_wav_path {
                let _ = fs::remove_file(p);
            }
        }
        if let Some(pos) = self.lru.iter().position(|x| x == id) {
            self.lru.remove(pos);
        }
    }

    fn evict_if_needed(&mut self, keep_id: &str) {
        while self.entries.len() > MAX_CACHE_ENTRIES
            || (self.entries.len() > 1 && self.total_bytes > MAX_CACHE_BYTES)
        {
            let Some(oldest) = self.lru.front().cloned() else {
                break;
            };
            if oldest == keep_id {
                if self.lru.len() <= 1 {
                    break;
                }
                self.lru.rotate_left(1);
                continue;
            }
            self.remove_entry(&oldest);
        }
    }
}

const MAX_IPC_BUFFERED_FRAMES: usize = 12;
const MAX_ACTIVE_VIDEO_SESSIONS: usize = 4;

struct NativeVideoPlaybackSession {
    frames: Mutex<VecDeque<Vec<u8>>>,
    cv: Condvar,
    eof: AtomicBool,
    stopped: AtomicBool,
}

impl NativeVideoPlaybackSession {
    fn new() -> Self {
        Self {
            frames: Mutex::new(VecDeque::with_capacity(MAX_IPC_BUFFERED_FRAMES)),
            cv: Condvar::new(),
            eof: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
        }
    }

    fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.frames.lock() {
            guard.clear();
            guard.shrink_to_fit();
        }
        self.cv.notify_all();
    }
}

struct SharedBridgeState {
    token: String,
    port: u16,
    temp_dir: PathBuf,
    stopped: AtomicBool,
    active_conns: AtomicUsize,
    buf_pool: StreamBufferPool,
    cache: Mutex<MediaCacheState>,
    video_sessions: Mutex<HashMap<u32, Arc<NativeVideoPlaybackSession>>>,
    next_session_id: AtomicU32,
}

pub struct NativeMediaBridge {
    shared: Arc<SharedBridgeState>,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl NativeMediaBridge {
    pub fn start() -> Result<Self, String> {
        let mut token_bytes = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut token_bytes);
        let token = hex::encode(token_bytes);

        let mut dir_rand = [0u8; 6];
        rand::thread_rng().fill_bytes(&mut dir_rand);
        let temp_dir = std::env::temp_dir().join(format!(
            "ridisc-media-{}-{}",
            std::process::id(),
            hex::encode(dir_rand)
        ));
        fs::create_dir_all(&temp_dir)
            .map_err(|e| format!("Falha ao criar pasta temporária de mídia: {e}"))?;

        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("Falha ao iniciar servidor local de mídia: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Falha ao obter porta local de mídia: {e}"))?
            .port();
        let shared = Arc::new(SharedBridgeState {
            token,
            port,
            temp_dir,
            stopped: AtomicBool::new(false),
            active_conns: AtomicUsize::new(0),
            buf_pool: StreamBufferPool::new(),
            cache: Mutex::new(MediaCacheState::new()),
            video_sessions: Mutex::new(HashMap::new()),
            next_session_id: AtomicU32::new(1),
        });

        let shared_accept = Arc::clone(&shared);
        let accept_thread = std::thread::Builder::new()
            .name("ridisc-media-http".into())
            .spawn(move || {
                run_accept_loop(listener, shared_accept);
            })
            .map_err(|e| format!("Falha ao iniciar thread do servidor de mídia: {e}"))?;

        Ok(Self {
            shared,
            accept_thread: Mutex::new(Some(accept_thread)),
        })
    }

    pub fn info(&self) -> NativeMediaServerInfo {
        NativeMediaServerInfo {
            base_url: format!("http://127.0.0.1:{}", self.shared.port),
            token: self.shared.token.clone(),
        }
    }

    pub fn stage_chunk(
        &self,
        raw_id: &str,
        filename: &str,
        raw_mime: &str,
        append: bool,
        finalize: bool,
        chunk: &[u8],
    ) -> Result<u64, String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let ext = sanitize_media_ext(filename);
        let serve_mime = normalize_serve_mime(&ext, raw_mime);
        let tmp_path = self.shared.temp_dir.join(format!("{id}.upload.tmp"));
        let final_path = self.shared.temp_dir.join(format!("{id}.{ext}"));

        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(!append)
            .append(append)
            .open(&tmp_path)
            .map_err(|e| format!("Falha ao abrir arquivo temporário de mídia: {e}"))?;

        let cur_len = file
            .metadata()
            .map(|m| m.len())
            .unwrap_or(0);
        if cur_len.saturating_add(chunk.len() as u64) > MAX_UPLOAD_BYTES {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err("Arquivo de mídia excede o limite de 512 MiB.".into());
        }

        if !chunk.is_empty() {
            if let Err(e) = file.write_all(chunk) {
                drop(file);
                let _ = fs::remove_file(&tmp_path);
                return Err(format!("Falha ao gravar bloco de mídia: {e}"));
            }
        }
        if let Err(e) = file.flush() {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Falha ao sincronizar bloco de mídia: {e}"));
        }
        let total_written = file
            .metadata()
            .map(|m| m.len())
            .unwrap_or_else(|_| cur_len.saturating_add(chunk.len() as u64));
        drop(file);

        if finalize {
            if total_written == 0 {
                let _ = fs::remove_file(&tmp_path);
                return Err("Arquivo de mídia vazio.".into());
            }
            if let Ok(mut cache) = self.shared.cache.lock() {
                if cache.entries.contains_key(&id) {
                    cache.remove_entry(&id);
                }
            }
            if final_path.exists() {
                let _ = fs::remove_file(&final_path);
            }
            fs::rename(&tmp_path, &final_path)
                .map_err(|e| format!("Falha ao finalizar arquivo de mídia: {e}"))?;

            if let Ok(mut cache) = self.shared.cache.lock() {
                if cache.entries.contains_key(&id) {
                    cache.remove_entry_preserving(&id, Some(&final_path));
                }
                cache.entries.insert(
                    id.clone(),
                    MediaCacheEntry {
                        original_path: final_path,
                        original_size: total_written,
                        serve_mime,
                        transcoded_path: None,
                        transcoded_size: 0,
                        decoded_image_path: None,
                        decoded_image_size: 0,
                        thumb_path: None,
                        thumb_size: 0,
                        audio_wav_path: None,
                        audio_wav_size: 0,
                        transcode_lock: Arc::new(Mutex::new(())),
                        image_lock: Arc::new(Mutex::new(())),
                        thumb_lock: Arc::new(Mutex::new(())),
                        audio_lock: Arc::new(Mutex::new(())),
                    },
                );
                cache.total_bytes = cache.total_bytes.saturating_add(total_written);
                cache.touch_lru(&id);
                cache.evict_if_needed(&id);
            }
        }

        Ok(total_written)
    }

    pub fn get_thumb_jpeg_bytes(&self, raw_id: &str) -> Result<Vec<u8>, String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let jpg_path = ensure_video_thumb_jpeg(&self.shared, &id)?;
        fs::read(&jpg_path).map_err(|e| format!("Falha ao ler miniatura JPEG: {e}"))
    }

    pub fn get_decoded_image_png_bytes(&self, raw_id: &str) -> Result<Vec<u8>, String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let png_path = ensure_decoded_png(&self.shared, &id)?;
        fs::read(&png_path).map_err(|e| format!("Falha ao ler imagem PNG decodificada: {e}"))
    }

    pub fn get_video_meta(&self, raw_id: &str) -> Result<NativeVideoMeta, String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let orig_path = {
            let mut cache = self
                .shared
                .cache
                .lock()
                .map_err(|_| "Cache de mídia indisponível.".to_string())?;
            let found = cache.entries.get(&id).map(|e| e.original_path.clone());
            if found.is_some() {
                cache.touch_lru(&id);
            }
            found.ok_or_else(|| "Vídeo não encontrado no cache local.".to_string())?
        };
        probe_video_metadata(&orig_path)
    }

    pub fn get_video_audio_wav_bytes(&self, raw_id: &str) -> Result<Vec<u8>, String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let wav_path = ensure_video_audio_wav(&self.shared, &id)?;
        fs::read(&wav_path).map_err(|e| format!("Falha ao ler áudio WAV do vídeo: {e}"))
    }

    pub fn start_video_playback(
        &self,
        raw_id: &str,
        start_sec: f64,
        max_w: u32,
    ) -> Result<u32, String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let orig_path = {
            let mut cache = self
                .shared
                .cache
                .lock()
                .map_err(|_| "Cache de mídia indisponível.".to_string())?;
            let found = cache.entries.get(&id).map(|e| e.original_path.clone());
            if found.is_some() {
                cache.touch_lru(&id);
            }
            found.ok_or_else(|| "Vídeo não encontrado no cache local.".to_string())?
        };

        let session_id = {
            let mut sid = self.shared.next_session_id.fetch_add(1, Ordering::Relaxed);
            if sid == 0 {
                sid = self.shared.next_session_id.fetch_add(1, Ordering::Relaxed).max(1);
            }
            sid
        };
        let session = Arc::new(NativeVideoPlaybackSession::new());

        if let Ok(mut sessions) = self.shared.video_sessions.lock() {
            sessions.retain(|_, s| {
                if s.stopped.load(Ordering::Acquire) {
                    return false;
                }
                if s.eof.load(Ordering::Acquire) {
                    return s.frames.lock().map(|g| !g.is_empty()).unwrap_or(false);
                }
                true
            });
            while sessions.len() >= MAX_ACTIVE_VIDEO_SESSIONS {
                if let Some(&oldest_id) = sessions.keys().min() {
                    if let Some(old) = sessions.remove(&oldest_id) {
                        old.stop();
                    }
                } else {
                    break;
                }
            }
            sessions.insert(session_id, Arc::clone(&session));
        }

        let start_clean = if start_sec.is_finite() && start_sec >= 0.0 {
            start_sec
        } else {
            0.0
        };
        let max_dim = max_w.clamp(160, 1280);
        let shared_ref = Arc::clone(&self.shared);
        let spawn_res = std::thread::Builder::new()
            .name("ridisc-mf-ipc-vplay".into())
            .spawn(move || {
                decode_video_frames_to_session(
                    &orig_path,
                    start_clean,
                    max_dim,
                    &session,
                    &shared_ref.stopped,
                );
            });
        if let Err(e) = spawn_res {
            if let Ok(mut sessions) = self.shared.video_sessions.lock() {
                if let Some(stale) = sessions.remove(&session_id) {
                    stale.stop();
                }
            }
            return Err(format!("Falha ao iniciar decodificador nativo de vídeo: {e}"));
        }

        Ok(session_id)
    }

    pub fn read_video_frames(&self, session_id: u32) -> Result<Vec<u8>, String> {
        let session = {
            let sessions = self
                .shared
                .video_sessions
                .lock()
                .map_err(|_| "Sessões de vídeo indisponíveis.".to_string())?;
            sessions.get(&session_id).cloned()
        };

        let make_eof_sentinel = || -> Vec<u8> {
            let mut eof = Vec::with_capacity(12);
            eof.extend_from_slice(&0u32.to_le_bytes());
            eof.extend_from_slice(&(-1.0f64).to_le_bytes());
            eof
        };

        let Some(session) = session else {
            return Ok(make_eof_sentinel());
        };

        let (packets, is_done) = {
            let mut guard = session
                .frames
                .lock()
                .map_err(|_| "Fila de quadros indisponível.".to_string())?;
            if guard.is_empty()
                && !session.eof.load(Ordering::Acquire)
                && !session.stopped.load(Ordering::Acquire)
            {
                if let Ok((g, _)) = session.cv.wait_timeout(guard, Duration::from_millis(30)) {
                    guard = g;
                } else {
                    return Ok(Vec::new());
                }
            }
            let packets: [Option<Vec<u8>>; 6] = std::array::from_fn(|_| guard.pop_front());
            if packets[0].is_some() {
                session.cv.notify_all();
            }
            let done = guard.is_empty()
                && (session.eof.load(Ordering::Acquire) || session.stopped.load(Ordering::Acquire));
            (packets, done)
        };

        // Reuse the first packet and concatenate outside the decoder's queue lock.
        let additional_bytes = packets[1..].iter().flatten().map(Vec::len).sum();
        let mut packets = packets.into_iter().flatten();
        let Some(mut out) = packets.next() else {
            if is_done {
                let all_idle = if let Ok(mut sessions) = self.shared.video_sessions.lock() {
                    sessions.remove(&session_id);
                    sessions.is_empty()
                } else {
                    false
                };
                if all_idle && self.shared.active_conns.load(Ordering::Acquire) == 0 {
                    self.shared.buf_pool.clear();
                }
                return Ok(make_eof_sentinel());
            }
            return Ok(Vec::new());
        };
        out.reserve_exact(additional_bytes);
        for packet in packets {
            out.extend_from_slice(&packet);
        }
        Ok(out)
    }

    pub fn stop_video_playback(&self, session_id: u32) -> bool {
        let all_idle = if let Ok(mut sessions) = self.shared.video_sessions.lock() {
            if let Some(session) = sessions.remove(&session_id) {
                session.stop();
            }
            sessions.is_empty()
        } else {
            false
        };
        if all_idle && self.shared.active_conns.load(Ordering::Acquire) == 0 {
            self.shared.buf_pool.clear();
        }
        all_idle
    }

    pub fn open_external(&self, raw_id: &str) -> Result<(), String> {
        let Some(id) = sanitize_media_id(raw_id) else {
            return Err("ID de mídia inválido.".into());
        };
        let path = {
            let guard = self
                .shared
                .cache
                .lock()
                .map_err(|_| "Cache de mídia indisponível.".to_string())?;
            guard
                .entries
                .get(&id)
                .map(|e| e.original_path.clone())
                .ok_or_else(|| "Mídia não encontrada no cache local.".to_string())?
        };
        let safe_path = validate_external_open_path(&self.shared.temp_dir, &path)?;
        open_file_in_os_player(&safe_path)
    }

    /// Deletes all staged temporary room media files and stops active playback sessions
    /// without shutting down the loopback HTTP server so subsequent rooms keep working.
    pub fn clear_staged_media(&self) {
        if let Ok(mut sessions) = self.shared.video_sessions.lock() {
            for (_, session) in sessions.drain() {
                session.stop();
            }
        }
        if let Ok(mut cache) = self.shared.cache.lock() {
            let ids: Vec<String> = cache.entries.keys().cloned().collect();
            for id in ids {
                cache.remove_entry(&id);
            }
        }
        self.shared.buf_pool.clear();
        if let Ok(entries) = fs::read_dir(&self.shared.temp_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() {
                    let _ = fs::remove_file(path);
                } else if path.is_dir() {
                    let _ = fs::remove_dir_all(path);
                }
            }
        }
    }

    pub fn shutdown(&self) {
        if self.shared.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(mut sessions) = self.shared.video_sessions.lock() {
            for (_, session) in sessions.drain() {
                session.stop();
            }
        }
        // Wake the blocking accept even if there have never been any media requests.
        let _ = TcpStream::connect(("127.0.0.1", self.shared.port));
        if let Ok(mut guard) = self.accept_thread.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
        if let Ok(mut cache) = self.shared.cache.lock() {
            let ids: Vec<String> = cache.entries.keys().cloned().collect();
            for id in ids {
                cache.remove_entry(&id);
            }
        }
        self.shared.buf_pool.clear();
        let _ = fs::remove_dir_all(&self.shared.temp_dir);
    }
}

impl Drop for NativeMediaBridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// RAII guard that removes a temporary output file on drop unless disarmed after rename.
struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

// ---------------------------------------------------------------------------
// Sanitizers, MIME Normalization & RFC 7233 Byte-Range Parsing
// ---------------------------------------------------------------------------
const B64_INVALID: u8 = 0xFF;
const B64_SPACE: u8 = 0xFE;
const B64_PAD: u8 = 0xFD;

const B64_LUT: [u8; 256] = {
    let mut t = [B64_INVALID; 256];
    let mut i = 0usize;
    while i < 26 {
        t[(b'A' as usize) + i] = i as u8;
        t[(b'a' as usize) + i] = (i + 26) as u8;
        i += 1;
    }
    let mut d = 0usize;
    while d < 10 {
        t[(b'0' as usize) + d] = (d + 52) as u8;
        d += 1;
    }
    t[b'+' as usize] = 62;
    t[b'-' as usize] = 62;
    t[b'/' as usize] = 63;
    t[b'_' as usize] = 63;
    t[b'=' as usize] = B64_PAD;
    t[b' ' as usize] = B64_SPACE;
    t[b'\t' as usize] = B64_SPACE;
    t[b'\n' as usize] = B64_SPACE;
    t[b'\r' as usize] = B64_SPACE;
    t[0x0c] = B64_SPACE;
    t
};

pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;
    let mut seen_padding = false;

    for &b in input.as_bytes() {
        let v = B64_LUT[b as usize];
        if v < 64 {
            if seen_padding {
                return Err("Base64 inválido (dados após padding).".into());
            }
            buf[count] = v;
            count += 1;
        } else if v == B64_SPACE {
            continue;
        } else if v == B64_PAD {
            if count < 2 || pad >= 2 || (seen_padding && pad == 0) {
                return Err("Base64 inválido (padding inesperado).".into());
            }
            buf[count] = 0;
            count += 1;
            pad += 1;
            seen_padding = true;
        } else {
            return Err("Base64 inválido (caractere desconhecido).".into());
        }
        if count == 4 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            if pad < 2 {
                out.push((buf[1] << 4) | (buf[2] >> 2));
            }
            if pad == 0 {
                out.push((buf[2] << 6) | buf[3]);
            }
            count = 0;
            pad = 0;
        }
    }
    if count != 0 {
        return Err("Base64 truncado.".into());
    }
    Ok(out)
}

pub fn sanitize_media_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return None;
    }
    if trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub fn sanitize_media_ext(filename: &str) -> String {
    let clean = filename.trim();
    let Some(dot) = clean.rfind('.') else {
        return "bin".to_string();
    };
    if dot == 0 || dot + 1 >= clean.len() {
        return "bin".to_string();
    }
    let ext: String = clean[dot + 1..]
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .take(10)
        .collect();
    if ext.is_empty() || !is_safe_media_ext(&ext) {
        "bin".to_string()
    } else {
        ext
    }
}

fn is_valid_media_mime(base: &str) -> bool {
    let Some((ty, subtype)) = base.split_once('/') else {
        return false;
    };
    if ty != "video" && ty != "image" {
        return false;
    }
    if subtype.is_empty() || subtype.len() > 64 {
        return false;
    }
    subtype.bytes().all(|b| {
        b.is_ascii_lowercase()
            || b.is_ascii_digit()
            || matches!(b, b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-')
    })
}

pub fn normalize_serve_mime(ext: &str, raw_mime: &str) -> String {
    let base = raw_mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();

    // Never serve active scriptable content from localhost media bridge
    if matches!(
        base.as_str(),
        "image/svg+xml"
            | "text/html"
            | "application/xhtml+xml"
            | "text/xml"
            | "application/xml"
            | "text/javascript"
            | "application/javascript"
            | "application/x-javascript"
            | "text/xsl"
    ) {
        return "application/octet-stream".to_string();
    }

    match ext {
        // Browser-playable container coercions for WebView2 MFMediaEngine
        "mp4" | "m4v" | "mov" | "qt" | "3gp" | "3g2" | "f4v" | "mp4v" => "video/mp4".to_string(),
        "webm" => "video/webm".to_string(),
        "mkv" => "video/webm".to_string(),
        "ogv" | "ogm" | "ogg" => "video/ogg".to_string(),
        "avi" | "divx" | "xvid" => "video/x-msvideo".to_string(),
        "wmv" | "asf" => "video/x-ms-wmv".to_string(),
        "flv" => "video/x-flv".to_string(),
        "ts" | "m2ts" | "mts" => "video/mp2t".to_string(),
        "mpeg" | "mpg" | "mpe" | "vob" => "video/mpeg".to_string(),
        "png" | "apng" => "image/png".to_string(),
        "jpg" | "jpeg" | "jpe" | "jfif" | "pjpeg" => "image/jpeg".to_string(),
        "gif" => "image/gif".to_string(),
        "webp" => "image/webp".to_string(),
        "avif" => "image/avif".to_string(),
        "bmp" | "dib" => "image/bmp".to_string(),
        "ico" | "cur" => "image/x-icon".to_string(),
        "heic" => "image/heic".to_string(),
        "heif" => "image/heif".to_string(),
        "tif" | "tiff" => "image/tiff".to_string(),
        _ => {
            if is_valid_media_mime(&base) {
                base
            } else {
                "application/octet-stream".to_string()
            }
        }
    }
}

/// Parses an RFC 7233 single byte range header (e.g. `bytes=0-1023`, `bytes=500-`, `bytes=-256`).
/// Returns `Ok(None)` if there is no valid Range prefix, `Ok(Some((start, end_inclusive)))` if
/// satisfiable, or `Err(())` if the requested range is unsatisfiable (HTTP 416).
pub fn parse_byte_range(range_header: &str, total_len: u64) -> Result<Option<(u64, u64)>, ()> {
    let trimmed = range_header.trim();
    let Some(spec) = trimmed
        .strip_prefix("bytes=")
        .or_else(|| trimmed.strip_prefix("BYTES="))
    else {
        return Ok(None);
    };
    if total_len == 0 {
        return Err(());
    }
    // Use first range spec if multiple ranges are listed
    let first = spec.split(',').next().unwrap_or("").trim();
    let Some((start_s, end_s)) = first.split_once('-') else {
        return Err(());
    };
    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        // Suffix byte range: bytes=-N
        let suffix: u64 = end_s.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = total_len.saturating_sub(suffix);
        return Ok(Some((start, total_len - 1)));
    }

    let start: u64 = start_s.parse().map_err(|_| ())?;
    if start >= total_len {
        return Err(());
    }

    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed_end: u64 = end_s.parse().map_err(|_| ())?;
        if parsed_end < start {
            return Err(());
        }
        parsed_end.min(total_len - 1)
    };

    Ok(Some((start, end)))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

// ---------------------------------------------------------------------------
// Lightweight Multi-Threaded HTTP/1.1 Loopback Server
// ---------------------------------------------------------------------------
fn run_accept_loop(listener: TcpListener, shared: Arc<SharedBridgeState>) {
    while !shared.stopped.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _addr)) => {
                if shared.stopped.load(Ordering::Relaxed) {
                    break;
                }
                if shared.active_conns.load(Ordering::Relaxed) >= MAX_CONCURRENT_CONNS {
                    let _ = send_simple_response(
                        &stream,
                        503,
                        "Service Unavailable",
                        "text/plain",
                        b"busy",
                    );
                    continue;
                }
                shared.active_conns.fetch_add(1, Ordering::Relaxed);
                // Construct before spawn so a failed thread launch releases the slot too.
                // 256 KiB stack (vs 2 MiB default Win32 stack) trims per-connection virtual memory 8x.
                let slot = ConnCountGuard(Arc::clone(&shared));
                let _ = std::thread::Builder::new()
                    .name("ridisc-media-conn".into())
                    .stack_size(256 * 1024)
                    .spawn(move || {
                        handle_http_connection(stream, &slot.0);
                        drop(slot);
                    });
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

struct ConnCountGuard(Arc<SharedBridgeState>);
impl Drop for ConnCountGuard {
    fn drop(&mut self) {
        self.0.active_conns.fetch_sub(1, Ordering::Relaxed);
    }
}

fn read_bounded_http_line_into<'a, R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
    buf: &'a mut Vec<u8>,
) -> Option<&'a str> {
    buf.clear();
    let mut limited = reader.take((max_bytes + 1) as u64);
    let n = limited.read_until(b'\n', buf).ok()?;
    if n == 0 || buf.len() > max_bytes {
        return None;
    }
    std::str::from_utf8(buf).ok()
}

fn handle_http_connection(stream: TcpStream, shared: &SharedBridgeState) {
    const MAX_HTTP_LINE_BYTES: usize = 16 * 1024;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(120)));

    let Ok(write_clone) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::with_capacity(16 * 1024, stream);
    let mut line_buf = Vec::with_capacity(256);
    let (method, target) = {
        let Some(request_line) =
            read_bounded_http_line_into(&mut reader, MAX_HTTP_LINE_BYTES, &mut line_buf)
        else {
            return;
        };
        let mut iter = request_line.trim().split_whitespace();
        let (Some(m), Some(t)) = (iter.next(), iter.next()) else {
            let _ =
                send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"bad request");
            return;
        };
        (m.to_string(), t.to_string())
    };
    let method = method.as_str();
    let target = target.as_str();

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut header_count: usize = 0;
    loop {
        let Some(line) =
            read_bounded_http_line_into(&mut reader, MAX_HTTP_LINE_BYTES, &mut line_buf)
        else {
            let _ = send_simple_response(
                &write_clone,
                400,
                "Bad Request",
                "text/plain",
                b"malformed headers",
            );
            return;
        };
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        header_count += 1;
        if header_count > 64 {
            let _ = send_simple_response(
                &write_clone,
                431,
                "Request Header Fields Too Large",
                "text/plain",
                b"too many headers",
            );
            return;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\n\
            Access-Control-Allow-Origin: *\r\n\
            Access-Control-Allow-Private-Network: true\r\n\
            Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS\r\n\
            Access-Control-Allow-Headers: Content-Type, Range, *\r\n\
            Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n\
            Access-Control-Max-Age: 600\r\n\
            Content-Length: 0\r\n\
            Connection: close\r\n\r\n";
        let mut w = write_clone;
        let _ = w.write_all(resp.as_bytes());
        return;
    }

    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let params = parse_query_params(query);

    let req_token = params.get("token").map(|s| s.as_str()).unwrap_or("");
    if req_token != shared.token {
        let _ = send_simple_response(&write_clone, 403, "Forbidden", "text/plain", b"forbidden");
        return;
    }

    if method == "POST" && path == "/upload" {
        handle_upload_request(&mut reader, &write_clone, &headers, &params, shared);
        return;
    }

    if method != "GET" && method != "HEAD" {
        let _ = send_simple_response(
            &write_clone,
            405,
            "Method Not Allowed",
            "text/plain",
            b"method not allowed",
        );
        return;
    }

    let is_head = method == "HEAD";
    let range_header = headers.get("range").map(|s| s.as_str());

    if let Some(raw_id) = path.strip_prefix("/media/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        let entry_info = {
            let Ok(mut cache) = shared.cache.lock() else {
                let _ = send_simple_response(&write_clone, 500, "Internal Server Error", "text/plain", b"lock");
                return;
            };
            let found = cache
                .entries
                .get(&id)
                .map(|e| (e.original_path.clone(), e.serve_mime.clone()));
            if found.is_some() {
                cache.touch_lru(&id);
            }
            found
        };
        let Some((file_path, mime)) = entry_info else {
            let _ = send_simple_response(&write_clone, 404, "Not Found", "text/plain", b"not found");
            return;
        };
        serve_file_with_ranges(shared, &write_clone, &file_path, &mime, range_header, is_head);
        return;
    }

    if let Some(raw_id) = path.strip_prefix("/transcode/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        match ensure_transcoded_mp4(shared, &id) {
            Ok(mp4_path) => {
                serve_file_with_ranges(shared, &write_clone, &mp4_path, "video/mp4", range_header, is_head);
            }
            Err(err) => {
                let _ = send_simple_response(
                    &write_clone,
                    422,
                    "Unprocessable Entity",
                    "text/plain; charset=utf-8",
                    err.as_bytes(),
                );
            }
        }
        return;
    }

    if let Some(raw_id) = path.strip_prefix("/image/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        match ensure_decoded_png(shared, &id) {
            Ok(png_path) => {
                serve_file_with_ranges(shared, &write_clone, &png_path, "image/png", range_header, is_head);
            }
            Err(err) => {
                let _ = send_simple_response(
                    &write_clone,
                    422,
                    "Unprocessable Entity",
                    "text/plain; charset=utf-8",
                    err.as_bytes(),
                );
            }
        }
        return;
    }

    if let Some(raw_id) = path.strip_prefix("/thumb/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        match ensure_video_thumb_jpeg(shared, &id) {
            Ok(jpg_path) => {
                serve_file_with_ranges(shared, &write_clone, &jpg_path, "image/jpeg", range_header, is_head);
            }
            Err(err) => {
                let _ = send_simple_response(
                    &write_clone,
                    422,
                    "Unprocessable Entity",
                    "text/plain; charset=utf-8",
                    err.as_bytes(),
                );
            }
        }
        return;
    }

    if let Some(raw_id) = path.strip_prefix("/vmeta/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        let orig_path = {
            let Ok(mut cache) = shared.cache.lock() else {
                let _ = send_simple_response(&write_clone, 500, "Internal Server Error", "text/plain", b"lock");
                return;
            };
            let found = cache.entries.get(&id).map(|e| e.original_path.clone());
            if found.is_some() {
                cache.touch_lru(&id);
            }
            found
        };
        let Some(orig_path) = orig_path else {
            let _ = send_simple_response(&write_clone, 404, "Not Found", "text/plain", b"not found");
            return;
        };
        match probe_video_metadata(&orig_path) {
            Ok(meta) => {
                let body = serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into());
                let _ = send_simple_response(
                    &write_clone,
                    200,
                    "OK",
                    "application/json",
                    body.as_bytes(),
                );
            }
            Err(err) => {
                let _ = send_simple_response(
                    &write_clone,
                    422,
                    "Unprocessable Entity",
                    "text/plain; charset=utf-8",
                    err.as_bytes(),
                );
            }
        }
        return;
    }

    if let Some(raw_id) = path.strip_prefix("/vaudio/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        match ensure_video_audio_wav(shared, &id) {
            Ok(wav_path) => {
                serve_file_with_ranges(shared, &write_clone, &wav_path, "audio/wav", range_header, is_head);
            }
            Err(err) => {
                let _ = send_simple_response(
                    &write_clone,
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    err.as_bytes(),
                );
            }
        }
        return;
    }

    if let Some(raw_id) = path.strip_prefix("/vstream/") {
        let Some(id) = sanitize_media_id(raw_id) else {
            let _ = send_simple_response(&write_clone, 400, "Bad Request", "text/plain", b"invalid id");
            return;
        };
        let orig_path = {
            let Ok(mut cache) = shared.cache.lock() else {
                let _ = send_simple_response(&write_clone, 500, "Internal Server Error", "text/plain", b"lock");
                return;
            };
            let found = cache.entries.get(&id).map(|e| e.original_path.clone());
            if found.is_some() {
                cache.touch_lru(&id);
            }
            found
        };
        let Some(orig_path) = orig_path else {
            let _ = send_simple_response(&write_clone, 404, "Not Found", "text/plain", b"not found");
            return;
        };
        let start_sec: f64 = params
            .get("start")
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(0.0);
        let max_w: u32 = params
            .get("maxW")
            .and_then(|s| s.parse::<u32>().ok())
            .unwrap_or(960)
            .clamp(160, 1280);
        stream_video_jpeg_frames(&write_clone, &orig_path, start_sec, max_w, &shared.stopped);
        return;
    }

    let _ = send_simple_response(&write_clone, 404, "Not Found", "text/plain", b"not found");
}

fn handle_upload_request(
    reader: &mut BufReader<TcpStream>,
    write_stream: &TcpStream,
    headers: &HashMap<String, String>,
    params: &HashMap<String, String>,
    shared: &SharedBridgeState,
) {
    let raw_id = params.get("id").map(|s| s.as_str()).unwrap_or("");
    let Some(id) = sanitize_media_id(raw_id) else {
        let _ = send_simple_response(write_stream, 400, "Bad Request", "text/plain", b"invalid id");
        return;
    };
    let content_len: u64 = headers
        .get("content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    if content_len == 0 || content_len > MAX_UPLOAD_BYTES {
        let _ = send_simple_response(
            write_stream,
            413,
            "Payload Too Large",
            "text/plain",
            b"invalid content-length",
        );
        return;
    }

    let filename = params.get("name").map(|s| s.as_str()).unwrap_or("media.bin");
    let raw_mime = params
        .get("mime")
        .map(|s| s.as_str())
        .or_else(|| headers.get("content-type").map(|s| s.as_str()))
        .unwrap_or("");
    let ext = sanitize_media_ext(filename);
    let serve_mime = normalize_serve_mime(&ext, raw_mime);

    let tmp_path = shared.temp_dir.join(format!("{id}.upload.tmp"));
    let final_path = shared.temp_dir.join(format!("{id}.{ext}"));

    let write_res = (|| -> Result<u64, String> {
        let mut out_file =
            File::create(&tmp_path).map_err(|e| format!("Falha ao criar arquivo temporário: {e}"))?;
        let mut remaining = content_len;
        let mut buf = shared.buf_pool.checkout();
        let mut written = 0u64;
        while remaining > 0 {
            let to_read = (remaining as usize).min(buf.len());
            let n = reader
                .read(&mut buf[..to_read])
                .map_err(|e| format!("Falha ao ler upload de mídia: {e}"))?;
            if n == 0 {
                return Err("Upload de mídia truncado.".into());
            }
            out_file
                .write_all(&buf[..n])
                .map_err(|e| format!("Falha ao gravar upload de mídia: {e}"))?;
            remaining -= n as u64;
            written += n as u64;
        }
        out_file
            .flush()
            .map_err(|e| format!("Falha ao sincronizar arquivo de mídia: {e}"))?;
        drop(out_file);
        if let Ok(mut cache) = shared.cache.lock() {
            if cache.entries.contains_key(&id) {
                cache.remove_entry(&id);
            }
        }
        if final_path.exists() {
            let _ = fs::remove_file(&final_path);
        }
        fs::rename(&tmp_path, &final_path)
            .map_err(|e| format!("Falha ao finalizar arquivo de mídia: {e}"))?;
        Ok(written)
    })();

    let written_bytes = match write_res {
        Ok(n) => n,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            let _ = send_simple_response(
                write_stream,
                500,
                "Internal Server Error",
                "text/plain; charset=utf-8",
                err.as_bytes(),
            );
            return;
        }
    };

    if let Ok(mut cache) = shared.cache.lock() {
        if cache.entries.contains_key(&id) {
            cache.remove_entry_preserving(&id, Some(&final_path));
        }
        cache.entries.insert(
            id.clone(),
            MediaCacheEntry {
                original_path: final_path,
                original_size: written_bytes,
                serve_mime,
                transcoded_path: None,
                transcoded_size: 0,
                decoded_image_path: None,
                decoded_image_size: 0,
                thumb_path: None,
                thumb_size: 0,
                audio_wav_path: None,
                audio_wav_size: 0,
                transcode_lock: Arc::new(Mutex::new(())),
                image_lock: Arc::new(Mutex::new(())),
                thumb_lock: Arc::new(Mutex::new(())),
                audio_lock: Arc::new(Mutex::new(())),
            },
        );
        cache.total_bytes = cache.total_bytes.saturating_add(written_bytes);
        cache.touch_lru(&id);
        cache.evict_if_needed(&id);
    }

    let base = format!("http://127.0.0.1:{}", shared.port);
    let tok = &shared.token;
    let body = serde_json::json!({
        "id": id,
        "mediaUrl": format!("{base}/media/{id}?token={tok}"),
        "transcodeUrl": format!("{base}/transcode/{id}?token={tok}"),
        "imageUrl": format!("{base}/image/{id}?token={tok}"),
        "thumbUrl": format!("{base}/thumb/{id}?token={tok}"),
        "vmetaUrl": format!("{base}/vmeta/{id}?token={tok}"),
        "vaudioUrl": format!("{base}/vaudio/{id}?token={tok}"),
        "vstreamUrl": format!("{base}/vstream/{id}?token={tok}"),
    })
    .to_string();

    let _ = send_simple_response(write_stream, 200, "OK", "application/json", body.as_bytes());
}

fn serve_file_with_ranges(
    shared: &SharedBridgeState,
    write_stream: &TcpStream,
    file_path: &Path,
    mime: &str,
    range_header: Option<&str>,
    is_head: bool,
) {
    let Ok(mut file) = File::open(file_path) else {
        let _ = send_simple_response(write_stream, 404, "Not Found", "text/plain", b"missing file");
        return;
    };
    let Ok(meta) = file.metadata() else {
        let _ = send_simple_response(write_stream, 500, "Internal Server Error", "text/plain", b"stat");
        return;
    };
    let total_len = meta.len();

    let range = match range_header {
        Some(hdr) => match parse_byte_range(hdr, total_len) {
            Ok(r) => r,
            Err(()) => {
                let resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\n\
                     Content-Range: bytes */{total_len}\r\n\
                     Access-Control-Allow-Origin: *\r\n\
                     X-Content-Type-Options: nosniff\r\n\
                     Content-Length: 0\r\n\
                     Connection: close\r\n\r\n"
                );
                let mut w = write_stream;
                let _ = w.write_all(resp.as_bytes());
                return;
            }
        },
        None => None,
    };

    let mime = if mime.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        "application/octet-stream"
    } else {
        mime
    };
    let mut w = write_stream;
    let (start, content_len) = if let Some((s, e)) = range {
        let len = e - s + 1;
        let hdr = format!(
            "HTTP/1.1 206 Partial Content\r\n\
             Content-Type: {mime}\r\n\
             Content-Length: {len}\r\n\
             Content-Range: bytes {s}-{e}/{total_len}\r\n\
             Accept-Ranges: bytes\r\n\
             Cache-Control: private, max-age=300\r\n\
             Access-Control-Allow-Origin: *\r\n\
             Access-Control-Allow-Private-Network: true\r\n\
             Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n\
             X-Content-Type-Options: nosniff\r\n\
             Connection: close\r\n\r\n"
        );
        if w.write_all(hdr.as_bytes()).is_err() {
            return;
        }
        (s, len)
    } else {
        let hdr = format!(
            "HTTP/1.1 200 OK\r\n\
             Content-Type: {mime}\r\n\
             Content-Length: {total_len}\r\n\
             Accept-Ranges: bytes\r\n\
             Cache-Control: private, max-age=300\r\n\
             Access-Control-Allow-Origin: *\r\n\
             Access-Control-Allow-Private-Network: true\r\n\
             Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n\
             X-Content-Type-Options: nosniff\r\n\
             Connection: close\r\n\r\n"
        );
        if w.write_all(hdr.as_bytes()).is_err() {
            return;
        }
        (0, total_len)
    };

    if is_head || content_len == 0 {
        return;
    }

    if start > 0 && file.seek(SeekFrom::Start(start)).is_err() {
        return;
    }

    let mut remaining = content_len;
    let mut buf = shared.buf_pool.checkout();
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        match file.read(&mut buf[..to_read]) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if w.write_all(&buf[..n]).is_err() {
                    break;
                }
                remaining -= n as u64;
            }
        }
    }
}

fn send_simple_response(
    write_stream: &TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Private-Network: true\r\n\
         Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    let mut w = write_stream;
    w.write_all(header.as_bytes())?;
    if !body.is_empty() {
        w.write_all(body)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// On-Demand Transcode & Image Decode Cache Coordinators
// ---------------------------------------------------------------------------
fn ensure_transcoded_mp4(shared: &SharedBridgeState, id: &str) -> Result<PathBuf, String> {
    let (original_path, work_lock, existing) = {
        let mut cache = shared
            .cache
            .lock()
            .map_err(|_| "Cache de mídia bloqueado.".to_string())?;
        let Some(entry) = cache.entries.get(id) else {
            return Err("Vídeo não encontrado no cache local.".into());
        };
        let orig = entry.original_path.clone();
        let lock = Arc::clone(&entry.transcode_lock);
        let existing = entry.transcoded_path.clone().filter(|p| p.exists());
        cache.touch_lru(id);
        (orig, lock, existing)
    };
    if let Some(p) = existing {
        return Ok(p);
    }

    let _work_guard = work_lock
        .lock()
        .map_err(|_| "Falha ao sincronizar transcodificação.".to_string())?;

    // Re-check after acquiring per-entry lock
    if let Ok(cache) = shared.cache.lock() {
        if let Some(p) = cache
            .entries
            .get(id)
            .and_then(|e| e.transcoded_path.clone())
            .filter(|p| p.exists())
        {
            return Ok(p);
        }
    }

    let tmp_out = shared.temp_dir.join(format!("{id}.transcode.tmp.mp4"));
    let final_out = shared.temp_dir.join(format!("{id}.transcoded.mp4"));
    let _ = fs::remove_file(&tmp_out);
    let mut tmp_guard = TempFileGuard::new(tmp_out.clone());

    transcode_video_to_h264_mp4(&original_path, &tmp_out)?;

    if final_out.exists() {
        let _ = fs::remove_file(&final_out);
    }
    fs::rename(&tmp_out, &final_out)
        .map_err(|e| format!("Falha ao salvar vídeo convertido: {e}"))?;
    tmp_guard.disarm();
    let out_size = fs::metadata(&final_out).map(|m| m.len()).unwrap_or(0);

    match shared.cache.lock() {
        Ok(mut cache) => {
            if let Some(entry) = cache.entries.get_mut(id) {
                let old = entry.transcoded_size;
                entry.transcoded_path = Some(final_out.clone());
                entry.transcoded_size = out_size;
                cache.total_bytes = cache
                    .total_bytes
                    .saturating_sub(old)
                    .saturating_add(out_size);
                cache.touch_lru(id);
                cache.evict_if_needed(id);
            } else {
                let _ = fs::remove_file(&final_out);
                return Err("Vídeo removido do cache durante a transcodificação.".into());
            }
        }
        Err(_) => {
            let _ = fs::remove_file(&final_out);
            return Err("Cache de mídia bloqueado.".into());
        }
    }

    Ok(final_out)
}

fn ensure_decoded_png(shared: &SharedBridgeState, id: &str) -> Result<PathBuf, String> {
    let (original_path, work_lock, existing) = {
        let mut cache = shared
            .cache
            .lock()
            .map_err(|_| "Cache de mídia bloqueado.".to_string())?;
        let Some(entry) = cache.entries.get(id) else {
            return Err("Imagem não encontrada no cache local.".into());
        };
        let orig = entry.original_path.clone();
        let lock = Arc::clone(&entry.image_lock);
        let existing = entry.decoded_image_path.clone().filter(|p| p.exists());
        cache.touch_lru(id);
        (orig, lock, existing)
    };
    if let Some(p) = existing {
        return Ok(p);
    }

    let _work_guard = work_lock
        .lock()
        .map_err(|_| "Falha ao sincronizar decodificação de imagem.".to_string())?;

    if let Ok(cache) = shared.cache.lock() {
        if let Some(p) = cache
            .entries
            .get(id)
            .and_then(|e| e.decoded_image_path.clone())
            .filter(|p| p.exists())
        {
            return Ok(p);
        }
    }

    let tmp_out = shared.temp_dir.join(format!("{id}.decode.tmp.png"));
    let final_out = shared.temp_dir.join(format!("{id}.decoded.png"));
    let _ = fs::remove_file(&tmp_out);
    let mut tmp_guard = TempFileGuard::new(tmp_out.clone());

    decode_image_to_png(&original_path, &tmp_out)?;

    if final_out.exists() {
        let _ = fs::remove_file(&final_out);
    }
    fs::rename(&tmp_out, &final_out)
        .map_err(|e| format!("Falha ao salvar imagem convertida: {e}"))?;
    tmp_guard.disarm();
    let out_size = fs::metadata(&final_out).map(|m| m.len()).unwrap_or(0);

    match shared.cache.lock() {
        Ok(mut cache) => {
            if let Some(entry) = cache.entries.get_mut(id) {
                let old = entry.decoded_image_size;
                entry.decoded_image_path = Some(final_out.clone());
                entry.decoded_image_size = out_size;
                cache.total_bytes = cache
                    .total_bytes
                    .saturating_sub(old)
                    .saturating_add(out_size);
                cache.touch_lru(id);
                cache.evict_if_needed(id);
            } else {
                let _ = fs::remove_file(&final_out);
                return Err("Imagem removida do cache durante a decodificação.".into());
            }
        }
        Err(_) => {
            let _ = fs::remove_file(&final_out);
            return Err("Cache de mídia bloqueado.".into());
        }
    }

    Ok(final_out)
}

// ---------------------------------------------------------------------------
// Windows Native Media Foundation Transcoder + WIC Universal Image Decoder
// ---------------------------------------------------------------------------
#[cfg(windows)]
fn to_wide_null(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn open_file_in_os_player(path: &Path) -> Result<(), String> {
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide = to_wide_null(path);
    let hinst = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (hinst.0 as isize) <= 32 {
        return Err("Não foi possível abrir o arquivo no player padrão do Windows.".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_file_in_os_player(_path: &Path) -> Result<(), String> {
    Err("Abertura externa nativa suportada apenas no Windows.".into())
}

#[cfg(windows)]
pub fn decode_image_to_png(src_path: &Path, dst_png_path: &Path) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE};
    use windows::Win32::Graphics::Imaging::{
        CLSID_WICImagingFactory, GUID_ContainerFormatPng, GUID_WICPixelFormat32bppBGRA,
        IWICImagingFactory, WICBitmapDitherTypeNone, WICBitmapPaletteTypeCustom,
        WICDecodeMetadataCacheOnDemand,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let result = (|| -> Result<(), String> {
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("WIC CoCreateInstance: {e}"))?;

            let src_wide = to_wide_null(src_path);
            let decoder = factory
                .CreateDecoderFromFilename(
                    PCWSTR(src_wide.as_ptr()),
                    None,
                    GENERIC_READ,
                    WICDecodeMetadataCacheOnDemand,
                )
                .map_err(|e| format!("WIC não conseguiu decodificar a imagem: {e}"))?;

            let frame = decoder
                .GetFrame(0)
                .map_err(|e| format!("WIC GetFrame(0): {e}"))?;

            let mut width = 0u32;
            let mut height = 0u32;
            frame
                .GetSize(&mut width, &mut height)
                .map_err(|e| format!("WIC GetSize: {e}"))?;
            if width == 0 || height == 0 || width > 16_384 || height > 16_384 {
                return Err("Dimensões de imagem inválidas.".into());
            }

            let converter = factory
                .CreateFormatConverter()
                .map_err(|e| format!("WIC CreateFormatConverter: {e}"))?;
            converter
                .Initialize(
                    &frame,
                    &GUID_WICPixelFormat32bppBGRA,
                    WICBitmapDitherTypeNone,
                    None,
                    0.0,
                    WICBitmapPaletteTypeCustom,
                )
                .map_err(|e| format!("WIC FormatConverter::Initialize: {e}"))?;

            let out_stream = factory
                .CreateStream()
                .map_err(|e| format!("WIC CreateStream: {e}"))?;
            let dst_wide = to_wide_null(dst_png_path);
            out_stream
                .InitializeFromFilename(PCWSTR(dst_wide.as_ptr()), GENERIC_WRITE.0)
                .map_err(|e| format!("WIC Stream InitializeFromFilename: {e}"))?;

            let encoder = factory
                .CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())
                .map_err(|e| format!("WIC CreateEncoder(PNG): {e}"))?;
            encoder
                .Initialize(&out_stream, windows::Win32::Graphics::Imaging::WICBitmapEncoderNoCache)
                .map_err(|e| format!("WIC Encoder::Initialize: {e}"))?;

            let mut frame_encode = None;
            encoder
                .CreateNewFrame(&mut frame_encode, std::ptr::null_mut())
                .map_err(|e| format!("WIC CreateNewFrame: {e}"))?;
            let frame_encode = frame_encode
                .ok_or_else(|| "WIC CreateNewFrame retornou None.".to_string())?;
            frame_encode
                .Initialize(None)
                .map_err(|e| format!("WIC FrameEncode::Initialize: {e}"))?;
            frame_encode
                .SetSize(width, height)
                .map_err(|e| format!("WIC FrameEncode::SetSize: {e}"))?;
            let mut target_fmt = GUID_WICPixelFormat32bppBGRA;
            frame_encode
                .SetPixelFormat(&mut target_fmt)
                .map_err(|e| format!("WIC FrameEncode::SetPixelFormat: {e}"))?;
            frame_encode
                .WriteSource(&converter, std::ptr::null())
                .map_err(|e| format!("WIC FrameEncode::WriteSource: {e}"))?;
            frame_encode
                .Commit()
                .map_err(|e| format!("WIC FrameEncode::Commit: {e}"))?;
            encoder
                .Commit()
                .map_err(|e| format!("WIC Encoder::Commit: {e}"))?;

            Ok(())
        })();

        if co_ok {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
pub fn decode_image_to_png(_src_path: &Path, _dst_png_path: &Path) -> Result<(), String> {
    Err("Decodificação nativa WIC suportada apenas no Windows.".into())
}

#[cfg(windows)]
fn pack_mf_u64(hi: u32, lo: u32) -> u64 {
    ((hi as u64) << 32) | (lo as u64)
}

#[cfg(windows)]
fn unpack_mf_u64(v: u64) -> (u32, u32) {
    ((v >> 32) as u32, (v & 0xFFFF_FFFF) as u32)
}

#[cfg(windows)]
fn bgra_rgb32_to_nv12(
    src: &[u8],
    src_stride: isize,
    src_w: usize,
    src_h: usize,
    out_w: usize,
    out_h: usize,
    dst: &mut [u8],
) {
    let w_even = out_w & !1;
    let h_even = out_h & !1;
    let y_len = w_even * h_even;
    let uv_len = w_even * (h_even / 2);
    if w_even < 2 || h_even < 2 || src_w < 2 || src_h < 2 || dst.len() < y_len + uv_len {
        return;
    }
    let abs_stride = src_stride.unsigned_abs().max(src_w * 4);
    if src.len() < abs_stride * src_h {
        return;
    }
    let bottom_up = src_stride < 0;
    let need_scale = src_w > w_even + 1 || src_h > h_even + 1 || src_w < w_even || src_h < h_even;
    let (y_plane, uv_plane) = dst[..y_len + uv_len].split_at_mut(y_len);

    if need_scale {
        // Direct nearest-neighbor RGB32 -> NV12 (eliminates up to 33 MiB intermediate BGRA Vec per frame!)
        for row in 0..h_even {
            let sy = ((row * src_h) / h_even).min(src_h - 1);
            let real_sy = if bottom_up { src_h - 1 - sy } else { sy };
            let row_off = real_sy * abs_stride;
            let y_off = row * w_even;
            for col in 0..w_even {
                let sx = ((col * src_w) / w_even).min(src_w - 1);
                let px = row_off + sx * 4;
                let b = src[px] as i32;
                let g = src[px + 1] as i32;
                let r = src[px + 2] as i32;
                let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
                y_plane[y_off + col] = y.clamp(16, 235) as u8;
            }
        }

        for row_pair in 0..(h_even / 2) {
            let r0 = row_pair * 2;
            let r1 = r0 + 1;
            let sy0 = ((r0 * src_h) / h_even).min(src_h - 1);
            let sy1 = ((r1 * src_h) / h_even).min(src_h - 1);
            let s0 = (if bottom_up { src_h - 1 - sy0 } else { sy0 }) * abs_stride;
            let s1 = (if bottom_up { src_h - 1 - sy1 } else { sy1 }) * abs_stride;
            let uv_off = row_pair * w_even;
            for col_pair in 0..(w_even / 2) {
                let c0 = col_pair * 2;
                let c1 = c0 + 1;
                let sx0 = ((c0 * src_w) / w_even).min(src_w - 1);
                let sx1 = ((c1 * src_w) / w_even).min(src_w - 1);
                let p00 = s0 + sx0 * 4;
                let p01 = s0 + sx1 * 4;
                let p10 = s1 + sx0 * 4;
                let p11 = s1 + sx1 * 4;
                let b = (src[p00] as i32
                    + src[p01] as i32
                    + src[p10] as i32
                    + src[p11] as i32
                    + 2)
                    >> 2;
                let g = (src[p00 + 1] as i32
                    + src[p01 + 1] as i32
                    + src[p10 + 1] as i32
                    + src[p11 + 1] as i32
                    + 2)
                    >> 2;
                let r = (src[p00 + 2] as i32
                    + src[p01 + 2] as i32
                    + src[p10 + 2] as i32
                    + src[p11 + 2] as i32
                    + 2)
                    >> 2;
                let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
                let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
                uv_plane[uv_off + c0] = u.clamp(16, 240) as u8;
                uv_plane[uv_off + c0 + 1] = v.clamp(16, 240) as u8;
            }
        }
        return;
    }

    let eff_src = src;
    let eff_stride = abs_stride;
    let eff_src_h = src_h;
    let eff_bottom_up = bottom_up;

    for row in 0..h_even {
        let src_row = if eff_bottom_up {
            eff_src_h - 1 - row
        } else {
            row
        };
        let row_off = src_row * eff_stride;
        let y_off = row * w_even;
        for col in 0..w_even {
            let px = row_off + col * 4;
            let b = eff_src[px] as i32;
            let g = eff_src[px + 1] as i32;
            let r = eff_src[px + 2] as i32;
            let y = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
            y_plane[y_off + col] = y.clamp(16, 235) as u8;
        }
    }

    for row_pair in 0..(h_even / 2) {
        let r0 = row_pair * 2;
        let r1 = r0 + 1;
        let s0 = if eff_bottom_up {
            eff_src_h - 1 - r0
        } else {
            r0
        } * eff_stride;
        let s1 = if eff_bottom_up {
            eff_src_h - 1 - r1
        } else {
            r1
        } * eff_stride;
        let uv_off = row_pair * w_even;
        for col_pair in 0..(w_even / 2) {
            let c0 = col_pair * 2;
            let c1 = c0 + 1;
            let p00 = s0 + c0 * 4;
            let p01 = s0 + c1 * 4;
            let p10 = s1 + c0 * 4;
            let p11 = s1 + c1 * 4;
            let b = (eff_src[p00] as i32
                + eff_src[p01] as i32
                + eff_src[p10] as i32
                + eff_src[p11] as i32
                + 2)
                >> 2;
            let g = (eff_src[p00 + 1] as i32
                + eff_src[p01 + 1] as i32
                + eff_src[p10 + 1] as i32
                + eff_src[p11 + 1] as i32
                + 2)
                >> 2;
            let r = (eff_src[p00 + 2] as i32
                + eff_src[p01 + 2] as i32
                + eff_src[p10 + 2] as i32
                + eff_src[p11 + 2] as i32
                + 2)
                >> 2;
            let u = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
            let v = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
            uv_plane[uv_off + c0] = u.clamp(16, 240) as u8;
            uv_plane[uv_off + c0 + 1] = v.clamp(16, 240) as u8;
        }
    }
}

#[cfg(windows)]
struct MfBufferLockGuard<'a>(&'a windows::Win32::Media::MediaFoundation::IMFMediaBuffer);

#[cfg(windows)]
impl Drop for MfBufferLockGuard<'_> {
    fn drop(&mut self) {
        unsafe {
            let _ = self.0.Unlock();
        }
    }
}

#[cfg(windows)]
pub fn transcode_video_to_h264_mp4(src_path: &Path, dst_mp4_path: &Path) -> Result<(), String> {
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFMediaType, IMFSample, MFCreateAttributes, MFCreateMediaType,
        MFCreateMemoryBuffer, MFCreateSample, MFCreateSinkWriterFromURL,
        MFCreateSourceReaderFromURL, MFMediaType_Audio, MFMediaType_Video, MFShutdown, MFStartup,
        MFTranscodeContainerType_MPEG4, MFVideoFormat_H264, MFVideoFormat_I420,
        MFVideoFormat_NV12, MFVideoFormat_RGB32, MFVideoFormat_YUY2, MFVideoInterlace_Progressive,
        MFAudioFormat_AAC, MFAudioFormat_PCM, MFSTARTUP_NOSOCKET, MF_MT_AAC_PAYLOAD_TYPE,
        MF_MT_AUDIO_AVG_BYTES_PER_SECOND, MF_MT_AUDIO_BITS_PER_SAMPLE,
        MF_MT_AUDIO_BLOCK_ALIGNMENT, MF_MT_AUDIO_NUM_CHANNELS, MF_MT_AUDIO_SAMPLES_PER_SECOND,
        MF_MT_AVG_BITRATE, MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
        MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE,
        MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, MF_SINK_WRITER_DISABLE_THROTTLING,
        MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED, MF_SOURCE_READERF_ENDOFSTREAM,
        MF_SOURCE_READER_ALL_STREAMS, MF_SOURCE_READER_ANY_STREAM,
        MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, MF_SOURCE_READER_FIRST_AUDIO_STREAM,
        MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_TRANSCODE_CONTAINERTYPE, MF_VERSION,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
        if !mf_ok {
            if co_ok {
                CoUninitialize();
            }
            return Err("Falha ao inicializar Windows Media Foundation.".into());
        }

        let res = (|| -> Result<(), String> {
            let mut reader_attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut reader_attrs, 2)
                .map_err(|e| format!("MFCreateAttributes(reader): {e}"))?;
            let reader_attrs = reader_attrs.ok_or("MFCreateAttributes(reader) None")?;
            let _ = reader_attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1);
            let _ = reader_attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);

            let src_wide = to_wide_null(src_path);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(src_wide.as_ptr()), &reader_attrs)
                .map_err(|e| format!("Media Foundation não conseguiu abrir o vídeo: {e}"))?;

            // Discover actual stream indices for first video and first audio streams
            let mut video_src_idx: Option<u32> = None;
            let mut audio_src_idx: Option<u32> = None;
            for idx in 0..16u32 {
                let Ok(mt) = reader.GetNativeMediaType(idx, 0) else {
                    break;
                };
                if let Ok(major) = mt.GetGUID(&MF_MT_MAJOR_TYPE) {
                    if major == MFMediaType_Video && video_src_idx.is_none() {
                        video_src_idx = Some(idx);
                    } else if major == MFMediaType_Audio && audio_src_idx.is_none() {
                        audio_src_idx = Some(idx);
                    }
                }
            }

            let Some(v_idx) = video_src_idx else {
                return Err("Nenhuma faixa de vídeo decodificável encontrada no arquivo.".into());
            };

            // Negotiate decoded video pixel format from SourceReader:
            // prefer NV12 -> YUY2 -> I420 -> RGB32 (converted to NV12 in Rust for 100% H.264 MFT compatibility).
            let candidate_subtypes: [GUID; 4] = [
                MFVideoFormat_NV12,
                MFVideoFormat_YUY2,
                MFVideoFormat_I420,
                MFVideoFormat_RGB32,
            ];
            let mut chosen_src_subtype: Option<GUID> = None;
            let mut last_video_err = String::new();
            for cand in candidate_subtypes {
                let mt: IMFMediaType =
                    MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(v_in): {e}"))?;
                let _ = mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video);
                let _ = mt.SetGUID(&MF_MT_SUBTYPE, &cand);
                match reader.SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &mt,
                ) {
                    Ok(()) => {
                        chosen_src_subtype = Some(cand);
                        break;
                    }
                    Err(e) => {
                        last_video_err = e.to_string();
                    }
                }
            }
            let Some(src_subtype) = chosen_src_subtype else {
                return Err(format!(
                    "Falha ao configurar decodificador de vídeo Media Foundation: {last_video_err}"
                ));
            };
            let mut convert_rgb32_to_nv12 = src_subtype == MFVideoFormat_RGB32;
            let mut sink_input_subtype = if convert_rgb32_to_nv12 {
                MFVideoFormat_NV12
            } else {
                src_subtype
            };

            let mut actual_v_type = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(|e| format!("GetCurrentMediaType(video): {e}"))?;

            let (mut raw_w, mut raw_h) = actual_v_type
                .GetUINT64(&MF_MT_FRAME_SIZE)
                .map(unpack_mf_u64)
                .unwrap_or((1280, 720));
            let out_w = (raw_w.max(16) & !1).min(3840);
            let out_h = (raw_h.max(16) & !1).min(2160);
            // RS-11: If source dimensions are odd or > 4K (raw != out), force RGB32 -> NV12
            // software crop/scale so SinkWriter never fails on mismatched input/output frame sizes.
            if (raw_w != out_w || raw_h != out_h) && !convert_rgb32_to_nv12 {
                if let Ok(rgb_mt) = MFCreateMediaType() {
                    let _ = rgb_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video);
                    let _ = rgb_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
                    if reader
                        .SetCurrentMediaType(
                            MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                            None,
                            &rgb_mt,
                        )
                        .is_ok()
                    {
                        if let Ok(updated_v) =
                            reader.GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                        {
                            actual_v_type = updated_v;
                            let (nw, nh) = actual_v_type
                                .GetUINT64(&MF_MT_FRAME_SIZE)
                                .map(unpack_mf_u64)
                                .unwrap_or((raw_w, raw_h));
                            raw_w = nw.max(2);
                            raw_h = nh.max(2);
                        }
                        convert_rgb32_to_nv12 = true;
                        sink_input_subtype = MFVideoFormat_NV12;
                    }
                }
            }
            let mut src_default_stride = actual_v_type
                .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                .ok()
                .map(|v| v as i32 as isize)
                .filter(|&v| v != 0)
                .unwrap_or((raw_w as isize) * 4);

            let (fps_num, fps_den) = actual_v_type
                .GetUINT64(&MF_MT_FRAME_RATE)
                .map(unpack_mf_u64)
                .ok()
                .filter(|&(n, d)| n > 0 && d > 0 && (n / d) <= 120)
                .unwrap_or((30, 1));

            // Optional PCM audio extraction from SourceReader
            let mut audio_cfg: Option<(u32, u32, u32)> = None; // (src_idx, sample_rate, channels)
            if let Some(a_idx) = audio_src_idx {
                let pcm_req: IMFMediaType =
                    MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(a_in): {e}"))?;
                let _ = pcm_req.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                let _ = pcm_req.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM);
                let _ = pcm_req.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                let _ = pcm_req.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, 48_000);
                let _ = pcm_req.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2);
                if reader
                    .SetCurrentMediaType(
                        MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32,
                        None,
                        &pcm_req,
                    )
                    .is_ok()
                {
                    if let Ok(actual_a) =
                        reader.GetCurrentMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32)
                    {
                        let sr = actual_a
                            .GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)
                            .unwrap_or(48_000);
                        let ch = actual_a
                            .GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)
                            .unwrap_or(2)
                            .clamp(1, 2);
                        let aac_sr = if sr == 44_100 { 44_100 } else { 48_000 };
                        let pcm_norm: IMFMediaType = MFCreateMediaType()
                            .map_err(|e| format!("MFCreateMediaType(a_norm): {e}"))?;
                        let _ = pcm_norm.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                        let _ = pcm_norm.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM);
                        let _ = pcm_norm.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                        let _ = pcm_norm.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, aac_sr);
                        let _ = pcm_norm.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, ch);
                        if reader
                            .SetCurrentMediaType(
                                MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32,
                                None,
                                &pcm_norm,
                            )
                            .is_ok()
                        {
                            audio_cfg = Some((a_idx, aac_sr, ch));
                        }
                    }
                }
            }

            // Create MP4 SinkWriter (hardware-accelerated H.264 + AAC)
            let mut writer_attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut writer_attrs, 3)
                .map_err(|e| format!("MFCreateAttributes(writer): {e}"))?;
            let writer_attrs = writer_attrs.ok_or("MFCreateAttributes(writer) None")?;
            let _ = writer_attrs.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4);
            let _ = writer_attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);
            let _ = writer_attrs.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1);

            let dst_wide = to_wide_null(dst_mp4_path);
            let writer = MFCreateSinkWriterFromURL(PCWSTR(dst_wide.as_ptr()), None, &writer_attrs)
                .map_err(|e| format!("MFCreateSinkWriterFromURL: {e}"))?;

            // Output H.264 video stream
            let bitrate: u32 = if (out_w as u64) * (out_h as u64) >= 1920 * 1080 {
                6_000_000
            } else if (out_w as u64) * (out_h as u64) >= 1280 * 720 {
                3_500_000
            } else {
                2_000_000
            };

            let h264_out: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(h264): {e}"))?;
            h264_out
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("h264 major: {e}"))?;
            h264_out
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                .map_err(|e| format!("h264 subtype: {e}"))?;
            h264_out
                .SetUINT32(&MF_MT_AVG_BITRATE, bitrate)
                .map_err(|e| format!("h264 bitrate: {e}"))?;
            h264_out
                .SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(|e| format!("h264 interlace: {e}"))?;
            h264_out
                .SetUINT64(&MF_MT_FRAME_SIZE, pack_mf_u64(out_w, out_h))
                .map_err(|e| format!("h264 frame size: {e}"))?;
            h264_out
                .SetUINT64(&MF_MT_FRAME_RATE, pack_mf_u64(fps_num, fps_den))
                .map_err(|e| format!("h264 frame rate: {e}"))?;
            h264_out
                .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_mf_u64(1, 1))
                .map_err(|e| format!("h264 par: {e}"))?;

            let writer_v_idx = writer
                .AddStream(&h264_out)
                .map_err(|e| format!("SinkWriter::AddStream(H264): {e}"))?;

            let (in_w, in_h) = if convert_rgb32_to_nv12 {
                (out_w, out_h)
            } else {
                (raw_w, raw_h)
            };
            let video_in: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(video_in): {e}"))?;
            video_in
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("video_in major: {e}"))?;
            video_in
                .SetGUID(&MF_MT_SUBTYPE, &sink_input_subtype)
                .map_err(|e| format!("video_in subtype: {e}"))?;
            video_in
                .SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)
                .map_err(|e| format!("video_in interlace: {e}"))?;
            video_in
                .SetUINT64(&MF_MT_FRAME_SIZE, pack_mf_u64(in_w, in_h))
                .map_err(|e| format!("video_in frame size: {e}"))?;
            video_in
                .SetUINT64(&MF_MT_FRAME_RATE, pack_mf_u64(fps_num, fps_den))
                .map_err(|e| format!("video_in frame rate: {e}"))?;
            video_in
                .SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack_mf_u64(1, 1))
                .map_err(|e| format!("video_in par: {e}"))?;

            writer
                .SetInputMediaType(writer_v_idx, &video_in, None)
                .map_err(|e| format!("SinkWriter::SetInputMediaType: {e}"))?;

            // Optional AAC audio stream
            let mut writer_a_idx: Option<u32> = None;
            let mut active_audio_src_idx: Option<u32> = None;
            if let Some((a_src_idx, sr, ch)) = audio_cfg {
                let aac_out: IMFMediaType =
                    MFCreateMediaType().map_err(|e| format!("MFCreateMediaType(aac): {e}"))?;
                let _ = aac_out.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                let _ = aac_out.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC);
                let _ = aac_out.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                let _ = aac_out.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, sr);
                let _ = aac_out.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, ch);
                let _ = aac_out.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 24_000);
                let _ = aac_out.SetUINT32(&MF_MT_AAC_PAYLOAD_TYPE, 0);

                if let Ok(w_a) = writer.AddStream(&aac_out) {
                    let block_align = ch * 2;
                    let pcm_in: IMFMediaType = MFCreateMediaType()
                        .map_err(|e| format!("MFCreateMediaType(pcm_in): {e}"))?;
                    let _ = pcm_in.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                    let _ = pcm_in.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM);
                    let _ = pcm_in.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                    let _ = pcm_in.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, sr);
                    let _ = pcm_in.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, ch);
                    let _ = pcm_in.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, block_align);
                    let _ = pcm_in.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, sr * block_align);

                    if writer.SetInputMediaType(w_a, &pcm_in, None).is_ok() {
                        writer_a_idx = Some(w_a);
                        active_audio_src_idx = Some(a_src_idx);
                    }
                }
            }

            // RS-11: Deselect all extra streams (subtitles, secondary audio, cover art) and enable
            // ONLY the chosen video + active audio streams so ReadSample(ANY_STREAM) never stalls
            // or terminates prematurely on unrelated tracks.
            let _ = reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false);
            let _ = reader.SetStreamSelection(v_idx, true);
            if let Some(a_idx) = active_audio_src_idx {
                let _ = reader.SetStreamSelection(a_idx, true);
            }

            writer
                .BeginWriting()
                .map_err(|e| format!("SinkWriter::BeginWriting: {e}"))?;

            let mut base_ts: Option<i64> = None;
            let mut last_v_ts: i64 = -1;
            let mut last_a_ts: i64 = -1;
            let mut video_frames_written: u64 = 0;
            let nv12_frame_bytes = (out_w as usize) * (out_h as usize) * 3 / 2;

            loop {
                let mut stream_idx = 0u32;
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample = None;

                reader
                    .ReadSample(
                        MF_SOURCE_READER_ANY_STREAM.0 as u32,
                        0,
                        Some(&mut stream_idx),
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut sample),
                    )
                    .map_err(|e| format!("SourceReader::ReadSample: {e}"))?;

                if (flags & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32)) != 0
                    && stream_idx == v_idx
                {
                    if let Ok(new_mt) = reader.GetCurrentMediaType(v_idx) {
                        if let Ok(sz) = new_mt.GetUINT64(&MF_MT_FRAME_SIZE) {
                            let (nw, nh) = unpack_mf_u64(sz);
                            if nw >= 2 && nh >= 2 {
                                raw_w = nw;
                                raw_h = nh;
                            }
                        }
                        src_default_stride = new_mt
                            .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                            .ok()
                            .map(|v| v as i32 as isize)
                            .filter(|&v| v != 0)
                            .unwrap_or((raw_w as isize) * 4);
                        if !convert_rgb32_to_nv12 {
                            // Propagate dynamic decoder frame-size/stride change to SinkWriter pass-through input
                            let _ = writer.SetInputMediaType(writer_v_idx, &new_mt, None);
                        }
                    }
                }

                if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                    if stream_idx == v_idx || sample.is_none() {
                        if stream_idx == v_idx {
                            break;
                        }
                        if active_audio_src_idx == Some(stream_idx) {
                            active_audio_src_idx = None;
                            continue;
                        }
                        break;
                    }
                }

                let Some(sample) = sample else {
                    continue;
                };

                let target_writer_idx = if stream_idx == v_idx {
                    Some((writer_v_idx, true))
                } else if active_audio_src_idx == Some(stream_idx) {
                    writer_a_idx.map(|w| (w, false))
                } else {
                    None
                };

                let Some((w_idx, is_video)) = target_writer_idx else {
                    continue;
                };

                let b_ts = *base_ts.get_or_insert(ts.max(0));
                let mut norm_ts = (ts - b_ts).max(0);
                if is_video {
                    if norm_ts <= last_v_ts {
                        norm_ts = last_v_ts + 1;
                    }
                    last_v_ts = norm_ts;
                    video_frames_written += 1;
                } else {
                    if norm_ts <= last_a_ts {
                        norm_ts = last_a_ts + 1;
                    }
                    last_a_ts = norm_ts;
                }

                let out_sample: IMFSample = if is_video && convert_rgb32_to_nv12 {
                    let src_buf = sample
                        .ConvertToContiguousBuffer()
                        .map_err(|e| format!("ConvertToContiguousBuffer: {e}"))?;
                    let mut src_ptr: *mut u8 = std::ptr::null_mut();
                    let mut src_cur_len = 0u32;
                    src_buf
                        .Lock(&mut src_ptr, None, Some(&mut src_cur_len))
                        .map_err(|e| format!("src_buf.Lock: {e}"))?;
                    let _src_guard = MfBufferLockGuard(&src_buf);
                    if src_ptr.is_null() || src_cur_len == 0 {
                        return Err("src_buf.Lock retornou ponteiro nulo ou buffer vazio".into());
                    }
                    let src_slice = std::slice::from_raw_parts(src_ptr, src_cur_len as usize);

                    let dst_buf = MFCreateMemoryBuffer(nv12_frame_bytes as u32)
                        .map_err(|e| format!("MFCreateMemoryBuffer(NV12): {e}"))?;
                    {
                        let mut dst_ptr: *mut u8 = std::ptr::null_mut();
                        dst_buf
                            .Lock(&mut dst_ptr, None, None)
                            .map_err(|e| format!("dst_buf.Lock: {e}"))?;
                        let _dst_guard = MfBufferLockGuard(&dst_buf);
                        if dst_ptr.is_null() {
                            return Err("dst_buf.Lock retornou ponteiro nulo".into());
                        }
                        let dst_slice = std::slice::from_raw_parts_mut(dst_ptr, nv12_frame_bytes);
                        bgra_rgb32_to_nv12(
                            src_slice,
                            src_default_stride,
                            raw_w as usize,
                            raw_h as usize,
                            out_w as usize,
                            out_h as usize,
                            dst_slice,
                        );
                    }
                    let _ = dst_buf.SetCurrentLength(nv12_frame_bytes as u32);
                    drop(_src_guard);

                    let nv12_sample =
                        MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
                    nv12_sample
                        .AddBuffer(&dst_buf)
                        .map_err(|e| format!("AddBuffer: {e}"))?;
                    let _ = nv12_sample.SetSampleTime(norm_ts);
                    if let Ok(dur) = sample.GetSampleDuration() {
                        let _ = nv12_sample.SetSampleDuration(dur);
                    }
                    nv12_sample
                } else {
                    let _ = sample.SetSampleTime(norm_ts);
                    sample
                };

                writer
                    .WriteSample(w_idx, &out_sample)
                    .map_err(|e| format!("SinkWriter::WriteSample: {e}"))?;
            }

            if video_frames_written == 0 {
                return Err("Nenhum quadro de vídeo pôde ser decodificado.".into());
            }

            writer
                .Finalize()
                .map_err(|e| format!("SinkWriter::Finalize: {e}"))?;
            Ok(())
        })();

        let _ = MFShutdown();
        if co_ok {
            CoUninitialize();
        }
        res
    }
}

#[cfg(not(windows))]
pub fn transcode_video_to_h264_mp4(_src_path: &Path, _dst_mp4_path: &Path) -> Result<(), String> {
    Err("Transcodificação nativa Media Foundation suportada apenas no Windows.".into())
}

// ---------------------------------------------------------------------------
// Native Video Thumbnail (WIC JPEG), Metadata, WAV Audio & Real-Time Frame Stream
// (100% WebView2-codec-independent playback: Rust Media Foundation decodes ANY video
//  to JPEG frames + PCM WAV so WebView2 NEVER shows an empty black/audio-only bar!)
// ---------------------------------------------------------------------------
fn ensure_video_thumb_jpeg(shared: &SharedBridgeState, id: &str) -> Result<PathBuf, String> {
    let (original_path, work_lock, existing) = {
        let mut cache = shared
            .cache
            .lock()
            .map_err(|_| "Cache de mídia bloqueado.".to_string())?;
        let Some(entry) = cache.entries.get(id) else {
            return Err("Vídeo não encontrado no cache local.".into());
        };
        let orig = entry.original_path.clone();
        let lock = Arc::clone(&entry.thumb_lock);
        let existing = entry.thumb_path.clone().filter(|p| p.exists());
        cache.touch_lru(id);
        (orig, lock, existing)
    };
    if let Some(p) = existing {
        return Ok(p);
    }

    let _work_guard = work_lock
        .lock()
        .map_err(|_| "Falha ao sincronizar geração de miniatura.".to_string())?;

    if let Ok(cache) = shared.cache.lock() {
        if let Some(p) = cache
            .entries
            .get(id)
            .and_then(|e| e.thumb_path.clone())
            .filter(|p| p.exists())
        {
            return Ok(p);
        }
    }

    let tmp_out = shared.temp_dir.join(format!("{id}.thumb.tmp.jpg"));
    let final_out = shared.temp_dir.join(format!("{id}.thumb.jpg"));
    let _ = fs::remove_file(&tmp_out);
    let mut tmp_guard = TempFileGuard::new(tmp_out.clone());

    let jpg_bytes = extract_video_thumb_jpeg(&original_path, 480)?;
    fs::write(&tmp_out, &jpg_bytes)
        .map_err(|e| format!("Falha ao gravar miniatura do vídeo: {e}"))?;
    if final_out.exists() {
        let _ = fs::remove_file(&final_out);
    }
    fs::rename(&tmp_out, &final_out)
        .map_err(|e| format!("Falha ao salvar miniatura do vídeo: {e}"))?;
    tmp_guard.disarm();
    let out_size = jpg_bytes.len() as u64;

    match shared.cache.lock() {
        Ok(mut cache) => {
            if let Some(entry) = cache.entries.get_mut(id) {
                let old = entry.thumb_size;
                entry.thumb_path = Some(final_out.clone());
                entry.thumb_size = out_size;
                cache.total_bytes = cache
                    .total_bytes
                    .saturating_sub(old)
                    .saturating_add(out_size);
                cache.touch_lru(id);
                cache.evict_if_needed(id);
            } else {
                let _ = fs::remove_file(&final_out);
                return Err("Vídeo removido do cache durante geração de miniatura.".into());
            }
        }
        Err(_) => {
            let _ = fs::remove_file(&final_out);
            return Err("Cache de mídia bloqueado.".into());
        }
    }

    Ok(final_out)
}

fn ensure_video_audio_wav(shared: &SharedBridgeState, id: &str) -> Result<PathBuf, String> {
    let (original_path, work_lock, existing) = {
        let mut cache = shared
            .cache
            .lock()
            .map_err(|_| "Cache de mídia bloqueado.".to_string())?;
        let Some(entry) = cache.entries.get(id) else {
            return Err("Vídeo não encontrado no cache local.".into());
        };
        let orig = entry.original_path.clone();
        let lock = Arc::clone(&entry.audio_lock);
        let existing = entry.audio_wav_path.clone().filter(|p| p.exists());
        cache.touch_lru(id);
        (orig, lock, existing)
    };
    if let Some(p) = existing {
        return Ok(p);
    }

    let _work_guard = work_lock
        .lock()
        .map_err(|_| "Falha ao sincronizar extração de áudio.".to_string())?;

    if let Ok(cache) = shared.cache.lock() {
        if let Some(p) = cache
            .entries
            .get(id)
            .and_then(|e| e.audio_wav_path.clone())
            .filter(|p| p.exists())
        {
            return Ok(p);
        }
    }

    let tmp_out = shared.temp_dir.join(format!("{id}.audio.tmp.wav"));
    let final_out = shared.temp_dir.join(format!("{id}.audio.wav"));
    let _ = fs::remove_file(&tmp_out);
    let mut tmp_guard = TempFileGuard::new(tmp_out.clone());

    extract_video_audio_wav(&original_path, &tmp_out)?;

    if final_out.exists() {
        let _ = fs::remove_file(&final_out);
    }
    fs::rename(&tmp_out, &final_out)
        .map_err(|e| format!("Falha ao salvar trilha de áudio WAV: {e}"))?;
    tmp_guard.disarm();
    let out_size = fs::metadata(&final_out).map(|m| m.len()).unwrap_or(0);

    match shared.cache.lock() {
        Ok(mut cache) => {
            if let Some(entry) = cache.entries.get_mut(id) {
                let old = entry.audio_wav_size;
                entry.audio_wav_path = Some(final_out.clone());
                entry.audio_wav_size = out_size;
                cache.total_bytes = cache
                    .total_bytes
                    .saturating_sub(old)
                    .saturating_add(out_size);
                cache.touch_lru(id);
                cache.evict_if_needed(id);
            } else {
                let _ = fs::remove_file(&final_out);
                return Err("Vídeo removido do cache durante extração de áudio.".into());
            }
        }
        Err(_) => {
            let _ = fs::remove_file(&final_out);
            return Err("Cache de mídia bloqueado.".into());
        }
    }

    Ok(final_out)
}

#[cfg(windows)]
fn scale_bgra_top_down(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    src_stride: isize,
    max_w: usize,
) -> (usize, usize, Vec<u8>) {
    let abs_stride = src_stride.unsigned_abs().max(src_w * 4);
    let bottom_up = src_stride < 0;
    let max_dim = src_w.max(src_h);
    let (dst_w, dst_h) = if max_dim > max_w && max_w >= 16 {
        let scale = (max_w as f64) / (max_dim as f64);
        let dw = (((src_w as f64) * scale).round() as usize).max(2) & !1;
        let dh = (((src_h as f64) * scale).round() as usize).max(2) & !1;
        (dw, dh)
    } else {
        (src_w, src_h)
    };
    let mut dst = vec![0u8; dst_w * dst_h * 4];
    for y in 0..dst_h {
        let sy = ((y * src_h) / dst_h).min(src_h.saturating_sub(1));
        let real_sy = if bottom_up { src_h - 1 - sy } else { sy };
        let s_row = real_sy * abs_stride;
        let d_row = y * dst_w * 4;
        if s_row + src_w * 4 > src.len() {
            continue;
        }
        if dst_w == src_w {
            dst[d_row..d_row + dst_w * 4].copy_from_slice(&src[s_row..s_row + src_w * 4]);
        } else {
            for x in 0..dst_w {
                let sx = ((x * src_w) / dst_w).min(src_w.saturating_sub(1));
                let sp = s_row + sx * 4;
                let dp = d_row + x * 4;
                dst[dp..dp + 4].copy_from_slice(&src[sp..sp + 4]);
            }
        }
    }
    (dst_w, dst_h, dst)
}

fn bgra_to_bgr24(bgra: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| "Dimensões inválidas para conversão BGRA->BGR24".to_string())?;
    let needed_bgra = pixels
        .checked_mul(4)
        .ok_or_else(|| "Overflow de buffer BGRA".to_string())?;
    if bgra.len() < needed_bgra {
        return Err(format!(
            "Buffer BGRA curto demais: {} < {} bytes ({}x{})",
            bgra.len(),
            needed_bgra,
            width,
            height
        ));
    }
    let mut bgr = Vec::with_capacity(pixels * 3);
    for px in bgra[..needed_bgra].chunks_exact(4) {
        bgr.push(px[0]);
        bgr.push(px[1]);
        bgr.push(px[2]);
    }
    Ok(bgr)
}

/// Fused single-pass nearest-neighbor scale + BGRA->BGR24 into a reusable caller-owned scratch
/// buffer (eliminates ~5-6 MiB of per-frame heap allocations at 30 fps during native video playback).
#[cfg(windows)]
fn scale_bgra_top_down_to_bgr24_into(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    src_stride: isize,
    max_w: usize,
    bgr_out: &mut Vec<u8>,
) -> (usize, usize) {
    let abs_stride = src_stride.unsigned_abs().max(src_w * 4);
    let bottom_up = src_stride < 0;
    let max_dim = src_w.max(src_h);
    let (dst_w, dst_h) = if max_dim > max_w && max_w >= 16 {
        let scale = (max_w as f64) / (max_dim as f64);
        let dw = (((src_w as f64) * scale).round() as usize).max(2) & !1;
        let dh = (((src_h as f64) * scale).round() as usize).max(2) & !1;
        (dw, dh)
    } else {
        (src_w, src_h)
    };
    let needed = dst_w.saturating_mul(dst_h).saturating_mul(3);
    bgr_out.clear();
    if bgr_out.capacity() < needed {
        bgr_out.reserve(needed - bgr_out.capacity());
    }
    bgr_out.resize(needed, 0);
    for y in 0..dst_h {
        let sy = ((y * src_h) / dst_h).min(src_h.saturating_sub(1));
        let real_sy = if bottom_up { src_h - 1 - sy } else { sy };
        let s_row = real_sy * abs_stride;
        let d_row = y * dst_w * 3;
        if s_row + src_w * 4 > src.len() {
            continue;
        }
        if dst_w == src_w {
            let src_line = &src[s_row..s_row + src_w * 4];
            let dst_line = &mut bgr_out[d_row..d_row + dst_w * 3];
            for (px, dst_px) in src_line.chunks_exact(4).zip(dst_line.chunks_exact_mut(3)) {
                dst_px[0] = px[0];
                dst_px[1] = px[1];
                dst_px[2] = px[2];
            }
        } else {
            for x in 0..dst_w {
                let sx = ((x * src_w) / dst_w).min(src_w.saturating_sub(1));
                let sp = s_row + sx * 4;
                let dp = d_row + x * 3;
                bgr_out[dp] = src[sp];
                bgr_out[dp + 1] = src[sp + 1];
                bgr_out[dp + 2] = src[sp + 2];
            }
        }
    }
    (dst_w, dst_h)
}

#[cfg(windows)]
unsafe fn encode_bgr24_to_jpeg_into(
    factory: &windows::Win32::Graphics::Imaging::IWICImagingFactory,
    bgr24: &[u8],
    width: u32,
    height: u32,
    prefix_bytes: usize,
    out: &mut Vec<u8>,
) -> Result<usize, String> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::Graphics::Imaging::{
        GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR, WICBitmapEncoderNoCache,
    };
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    let bgr_stride = width
        .checked_mul(3)
        .ok_or_else(|| "Overflow no stride BGR24".to_string())?;
    let expected = (bgr_stride as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| "Overflow de buffer BGR24".to_string())?;
    if bgr24.len() < expected {
        return Err("Buffer BGR24 curto demais.".into());
    }

    let mem_stream: IStream = CreateStreamOnHGlobal(HGLOBAL::default(), true)
        .map_err(|e| format!("CreateStreamOnHGlobal: {e}"))?;
    let encoder = factory
        .CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())
        .map_err(|e| format!("WIC CreateEncoder(JPEG): {e}"))?;
    encoder
        .Initialize(&mem_stream, WICBitmapEncoderNoCache)
        .map_err(|e| format!("WIC JPEG Encoder::Initialize: {e}"))?;

    let mut frame_encode = None;
    encoder
        .CreateNewFrame(&mut frame_encode, std::ptr::null_mut())
        .map_err(|e| format!("WIC JPEG CreateNewFrame: {e}"))?;
    let frame_encode = frame_encode.ok_or("WIC JPEG CreateNewFrame None")?;
    frame_encode
        .Initialize(None)
        .map_err(|e| format!("WIC JPEG FrameEncode::Initialize: {e}"))?;
    frame_encode
        .SetSize(width, height)
        .map_err(|e| format!("WIC JPEG FrameEncode::SetSize: {e}"))?;
    // WIC JPEG encoder natively expects 24bppBGR (3 bytes/px); requesting 32bppBGRA caused
    // SetPixelFormat to negotiate 24bppBGR silently while WritePixels wrote 4-byte strides!
    let mut fmt = GUID_WICPixelFormat24bppBGR;
    frame_encode
        .SetPixelFormat(&mut fmt)
        .map_err(|e| format!("WIC JPEG FrameEncode::SetPixelFormat: {e}"))?;
    frame_encode
        .WritePixels(height, bgr_stride, &bgr24[..expected])
        .map_err(|e| format!("WIC JPEG WritePixels: {e}"))?;
    frame_encode
        .Commit()
        .map_err(|e| format!("WIC JPEG FrameEncode::Commit: {e}"))?;
    encoder
        .Commit()
        .map_err(|e| format!("WIC JPEG Encoder::Commit: {e}"))?;

    let mut stat = STATSTG::default();
    mem_stream
        .Stat(&mut stat, STATFLAG_NONAME)
        .map_err(|e| format!("IStream::Stat: {e}"))?;
    let len = (stat.cbSize as usize).min(16 * 1024 * 1024);
    mem_stream
        .Seek(0, STREAM_SEEK_SET, None)
        .map_err(|e| format!("IStream::Seek: {e}"))?;
    out.clear();
    out.resize(prefix_bytes + len, 0);
    let mut read_n = 0u32;
    let hr = mem_stream.Read(
        out.as_mut_ptr().add(prefix_bytes) as *mut _,
        len as u32,
        Some(&mut read_n),
    );
    if hr.is_err() {
        return Err(format!("IStream::Read: {hr:?}"));
    }
    let jpg_len = read_n as usize;
    out.truncate(prefix_bytes + jpg_len);
    Ok(jpg_len)
}

#[cfg(windows)]
unsafe fn encode_bgra_to_jpeg_bytes(
    factory: &windows::Win32::Graphics::Imaging::IWICImagingFactory,
    bgra: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let bgr24 = bgra_to_bgr24(bgra, width, height)?;
    let mut out = Vec::new();
    let _ = encode_bgr24_to_jpeg_into(factory, &bgr24, width, height, 0, &mut out)?;
    Ok(out)
}

#[cfg(windows)]
unsafe fn read_source_reader_duration_sec(
    reader: &windows::Win32::Media::MediaFoundation::IMFSourceReader,
) -> f64 {
    use windows::Win32::Media::MediaFoundation::{
        MF_PD_DURATION, MF_SOURCE_READER_MEDIASOURCE,
    };
    if let Ok(pv) = reader.GetPresentationAttribute(
        MF_SOURCE_READER_MEDIASOURCE.0 as u32,
        &MF_PD_DURATION,
    ) {
        let raw_hns = pv.Anonymous.Anonymous.Anonymous.uhVal;
        if raw_hns > 0 {
            return (raw_hns as f64) / 10_000_000.0;
        }
    }
    0.0
}

#[cfg(windows)]
pub fn probe_video_metadata(src_path: &Path) -> Result<NativeVideoMeta, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFMediaType, MFCreateAttributes, MFCreateMediaType,
        MFCreateSourceReaderFromURL, MFMediaType_Audio, MFMediaType_Video, MFShutdown, MFStartup,
        MFVideoFormat_RGB32, MFSTARTUP_NOSOCKET, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
        MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
        MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
        if !mf_ok {
            if co_ok {
                CoUninitialize();
            }
            return Err("Falha ao inicializar Media Foundation.".into());
        }

        let res = (|| -> Result<NativeVideoMeta, String> {
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 2).map_err(|e| format!("MFCreateAttributes: {e}"))?;
            let attrs = attrs.ok_or("MFCreateAttributes None")?;
            let _ = attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1);
            let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);

            let wide = to_wide_null(src_path);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attrs)
                .map_err(|e| format!("MFCreateSourceReaderFromURL: {e}"))?;

            let mut has_video = false;
            let mut has_audio = false;
            for idx in 0..16u32 {
                let Ok(mt) = reader.GetNativeMediaType(idx, 0) else {
                    break;
                };
                if let Ok(major) = mt.GetGUID(&MF_MT_MAJOR_TYPE) {
                    if major == MFMediaType_Video {
                        has_video = true;
                    } else if major == MFMediaType_Audio {
                        has_audio = true;
                    }
                }
            }
            if !has_video {
                return Err("Arquivo sem faixa de vídeo.".into());
            }

            let rgb_mt: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType: {e}"))?;
            let _ = rgb_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video);
            let _ = rgb_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
            reader
                .SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &rgb_mt,
                )
                .map_err(|e| format!("SetCurrentMediaType(RGB32): {e}"))?;

            let actual = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(|e| format!("GetCurrentMediaType: {e}"))?;
            let (width, height) = actual
                .GetUINT64(&MF_MT_FRAME_SIZE)
                .map(unpack_mf_u64)
                .unwrap_or((0, 0));
            let (fps_num, fps_den) = actual
                .GetUINT64(&MF_MT_FRAME_RATE)
                .map(unpack_mf_u64)
                .ok()
                .filter(|&(n, d)| n > 0 && d > 0)
                .unwrap_or((30, 1));
            let fps = ((fps_num as f64) / (fps_den as f64)).clamp(1.0, 120.0);
            let duration_sec = read_source_reader_duration_sec(&reader);

            Ok(NativeVideoMeta {
                width,
                height,
                fps,
                duration_sec,
                has_audio,
            })
        })();

        let _ = MFShutdown();
        if co_ok {
            CoUninitialize();
        }
        res
    }
}

#[cfg(not(windows))]
pub fn probe_video_metadata(_src_path: &Path) -> Result<NativeVideoMeta, String> {
    Err("Probe de vídeo suportado apenas no Windows.".into())
}

#[cfg(windows)]
pub fn extract_video_thumb_jpeg(src_path: &Path, max_w: u32) -> Result<Vec<u8>, String> {
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Imaging::{CLSID_WICImagingFactory, IWICImagingFactory};
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFMediaType, MFCreateAttributes, MFCreateMediaType,
        MFCreateSourceReaderFromURL, MFMediaType_Video, MFShutdown, MFStartup, MFVideoFormat_RGB32,
        MFSTARTUP_NOSOCKET, MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_SIZE, MF_MT_MAJOR_TYPE,
        MF_MT_SUBTYPE, MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
        MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED, MF_SOURCE_READERF_ENDOFSTREAM,
        MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
        if !mf_ok {
            if co_ok {
                CoUninitialize();
            }
            return Err("Falha ao inicializar Media Foundation.".into());
        }

        let res = (|| -> Result<Vec<u8>, String> {
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 2).map_err(|e| format!("MFCreateAttributes: {e}"))?;
            let attrs = attrs.ok_or("MFCreateAttributes None")?;
            let _ = attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1);
            let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);

            let wide = to_wide_null(src_path);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attrs)
                .map_err(|e| format!("MFCreateSourceReaderFromURL: {e}"))?;

            let rgb_mt: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType: {e}"))?;
            let _ = rgb_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video);
            let _ = rgb_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
            reader
                .SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &rgb_mt,
                )
                .map_err(|e| format!("SetCurrentMediaType(RGB32): {e}"))?;

            let actual = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(|e| format!("GetCurrentMediaType: {e}"))?;
            let (mut raw_w, mut raw_h) = actual
                .GetUINT64(&MF_MT_FRAME_SIZE)
                .map(unpack_mf_u64)
                .unwrap_or((0, 0));
            if raw_w < 2 || raw_h < 2 {
                return Err("Dimensões de vídeo inválidas.".into());
            }
            let mut src_stride = actual
                .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                .map(|v| v as i32 as isize)
                .unwrap_or((raw_w as isize) * 4);

            // Grab up to the 3rd frame so fade-in frame 0 black screens are skipped when possible
            let mut chosen_sample = None;
            for _ in 0..4 {
                let mut flags = 0u32;
                let mut sample = None;
                if reader
                    .ReadSample(
                        MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                        0,
                        None,
                        Some(&mut flags),
                        None,
                        Some(&mut sample),
                    )
                    .is_err()
                {
                    break;
                }
                if (flags & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32)) != 0 {
                    if let Ok(new_mt) =
                        reader.GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                    {
                        if let Ok(sz) = new_mt.GetUINT64(&MF_MT_FRAME_SIZE) {
                            let (nw, nh) = unpack_mf_u64(sz);
                            if nw >= 2 && nh >= 2 {
                                raw_w = nw;
                                raw_h = nh;
                            }
                        }
                        src_stride = new_mt
                            .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                            .ok()
                            .map(|v| v as i32 as isize)
                            .filter(|&v| v != 0)
                            .unwrap_or((raw_w as isize) * 4);
                    }
                }
                if let Some(s) = sample {
                    chosen_sample = Some((s, raw_w, raw_h, src_stride));
                }
                if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                    break;
                }
            }

            let (sample, sample_w, sample_h, sample_stride) =
                chosen_sample.ok_or("Nenhum quadro de vídeo encontrado para miniatura.")?;
            let buf = sample
                .ConvertToContiguousBuffer()
                .map_err(|e| format!("ConvertToContiguousBuffer: {e}"))?;
            let mut ptr: *mut u8 = std::ptr::null_mut();
            let mut cur_len = 0u32;
            buf.Lock(&mut ptr, None, Some(&mut cur_len))
                .map_err(|e| format!("buf.Lock: {e}"))?;
            let (dw, dh, bgra) = {
                let _lock_guard = MfBufferLockGuard(&buf);
                if ptr.is_null() || cur_len == 0 {
                    return Err("buf.Lock retornou ponteiro nulo ou buffer vazio.".into());
                }
                let slice = std::slice::from_raw_parts(ptr, cur_len as usize);
                scale_bgra_top_down(
                    slice,
                    sample_w as usize,
                    sample_h as usize,
                    sample_stride,
                    max_w as usize,
                )
            };

            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("WIC CoCreateInstance: {e}"))?;
            encode_bgra_to_jpeg_bytes(&factory, &bgra, dw as u32, dh as u32)
        })();

        let _ = MFShutdown();
        if co_ok {
            CoUninitialize();
        }
        res
    }
}

#[cfg(not(windows))]
pub fn extract_video_thumb_jpeg(_src_path: &Path, _max_w: u32) -> Result<Vec<u8>, String> {
    Err("Miniatura de vídeo suportada apenas no Windows.".into())
}

#[cfg(windows)]
/// Downmixes interleaved signed 16-bit little-endian PCM with `channels > 2`
/// to 2-channel stereo PCM using ITU-R BS.775 coefficients for 5.1/7.1 and
/// saturating balanced distribution for other multichannel layouts.
pub fn downmix_pcm_i16_to_stereo(src: &[u8], channels: usize) -> Vec<u8> {
    if channels <= 2 {
        return src.to_vec();
    }
    let frame_bytes = channels * 2;
    let num_frames = src.len() / frame_bytes;
    let mut out = Vec::with_capacity(num_frames * 4);
    const SQRT_HALF: f32 = std::f32::consts::FRAC_1_SQRT_2;

    for frame in 0..num_frames {
        let base = frame * frame_bytes;
        let sample = |ch: usize| -> f32 {
            let off = base + ch * 2;
            i16::from_le_bytes([src[off], src[off + 1]]) as f32
        };

        let (l, r) = match channels {
            // 3.0 (FL, FR, FC)
            3 => {
                let c = SQRT_HALF * sample(2);
                (sample(0) + c, sample(1) + c)
            }
            // 5.1 WAVE order (FL, FR, FC, LFE, BL, BR) — ITU-R BS.775
            6 => {
                let c = SQRT_HALF * sample(2);
                (
                    sample(0) + c + SQRT_HALF * sample(4),
                    sample(1) + c + SQRT_HALF * sample(5),
                )
            }
            // 7.1 WAVE order (FL, FR, FC, LFE, BL, BR, SL, SR)
            8 => {
                let c = SQRT_HALF * sample(2);
                (
                    sample(0) + c + SQRT_HALF * (sample(4) + sample(6)),
                    sample(1) + c + SQRT_HALF * (sample(5) + sample(7)),
                )
            }
            // Generic N > 2: keep FL/FR and distribute remaining channels evenly
            _ => {
                let mut l = sample(0);
                let mut r = sample(1);
                let rem = channels - 2;
                let pairs = rem / 2;
                for p in 0..pairs {
                    l += SQRT_HALF * sample(2 + p * 2);
                    r += SQRT_HALF * sample(2 + p * 2 + 1);
                }
                if rem % 2 == 1 {
                    let mid = SQRT_HALF * sample(channels - 1);
                    l += mid;
                    r += mid;
                }
                (l, r)
            }
        };

        let li = l.clamp(i16::MIN as f32, i16::MAX as f32).round() as i16;
        let ri = r.clamp(i16::MIN as f32, i16::MAX as f32).round() as i16;
        out.extend_from_slice(&li.to_le_bytes());
        out.extend_from_slice(&ri.to_le_bytes());
    }
    out
}

fn write_wav_pcm_bounded<W: Write>(
    writer: &mut W,
    data: &[u8],
    pcm_bytes: &mut u64,
    max_bytes: u64,
    block_align: u16,
) -> Result<(), String> {
    if data.is_empty() || *pcm_bytes >= max_bytes {
        return Ok(());
    }
    let align = (block_align as u64).max(1);
    let remaining = max_bytes.saturating_sub(*pcm_bytes);
    let max_aligned = (remaining / align) * align;
    let take = (data.len() as u64).min(max_aligned);
    let take_aligned = ((take / align) * align) as usize;
    if take_aligned == 0 {
        return Ok(());
    }
    writer
        .write_all(&data[..take_aligned])
        .map_err(|e| format!("Falha ao gravar dados PCM WAV: {e}"))?;
    *pcm_bytes = pcm_bytes.saturating_add(take_aligned as u64);
    Ok(())
}

pub fn extract_video_audio_wav(src_path: &Path, dst_wav_path: &Path) -> Result<(), String> {
    use windows::core::PCWSTR;
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFMediaType, MFCreateAttributes, MFCreateMediaType,
        MFCreateSourceReaderFromURL, MFMediaType_Audio, MFShutdown, MFStartup, MFAudioFormat_PCM,
        MFSTARTUP_NOSOCKET, MF_MT_AUDIO_BITS_PER_SAMPLE, MF_MT_AUDIO_NUM_CHANNELS,
        MF_MT_AUDIO_SAMPLES_PER_SECOND, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE,
        MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED,
        MF_SOURCE_READERF_ENDOFSTREAM, MF_SOURCE_READER_FIRST_AUDIO_STREAM, MF_VERSION,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
        if !mf_ok {
            if co_ok {
                CoUninitialize();
            }
            return Err("Falha ao inicializar Media Foundation.".into());
        }

        let res = (|| -> Result<(), String> {
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 1).map_err(|e| format!("MFCreateAttributes: {e}"))?;
            let attrs = attrs.ok_or("MFCreateAttributes None")?;
            let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);

            let wide = to_wide_null(src_path);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attrs)
                .map_err(|e| format!("MFCreateSourceReaderFromURL: {e}"))?;

            let stream_idx = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
            let native_channels = reader
                .GetNativeMediaType(stream_idx, 0)
                .ok()
                .and_then(|mt| mt.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).ok())
                .unwrap_or(2);
            let desired_channels: u32 = if native_channels == 1 { 1 } else { 2 };

            let pcm_mt_constrained: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType: {e}"))?;
            let _ = pcm_mt_constrained.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
            let _ = pcm_mt_constrained.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM);
            let _ = pcm_mt_constrained.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
            let _ = pcm_mt_constrained.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, desired_channels);

            if reader
                .SetCurrentMediaType(stream_idx, None, &pcm_mt_constrained)
                .is_err()
            {
                // Fallback: some MF decoders reject explicit channel downmix; decode native
                // channels and downmix in software below.
                let pcm_mt: IMFMediaType =
                    MFCreateMediaType().map_err(|e| format!("MFCreateMediaType: {e}"))?;
                let _ = pcm_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio);
                let _ = pcm_mt.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM);
                let _ = pcm_mt.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16);
                reader
                    .SetCurrentMediaType(stream_idx, None, &pcm_mt)
                    .map_err(|e| format!("Sem faixa de áudio decodificável: {e}"))?;
            }

            let actual = reader
                .GetCurrentMediaType(stream_idx)
                .map_err(|e| format!("GetCurrentMediaType(audio): {e}"))?;
            let mut sample_rate = actual
                .GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)
                .ok()
                .filter(|&sr| sr >= 8_000 && sr <= 192_000)
                .unwrap_or(48_000);
            let mut decoded_channels = actual
                .GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)
                .unwrap_or(2)
                .max(1) as usize;
            let mut out_channels: u16 = if decoded_channels == 1 { 1 } else { 2 };
            let bits_per_sample: u16 = 16;
            let mut block_align = out_channels * (bits_per_sample / 8);

            let mut file = File::create(dst_wav_path)
                .map_err(|e| format!("Falha ao criar arquivo WAV: {e}"))?;
            // Write placeholder 44-byte RIFF/WAVE header; patch sizes after writing PCM
            file.write_all(&[0u8; 44])
                .map_err(|e| format!("Falha ao gravar cabeçalho WAV: {e}"))?;

            let mut pcm_bytes: u64 = 0;
            let mut leftover: Vec<u8> = Vec::new();
            let mut stereo_scratch: Vec<u8> = Vec::new();
            let mut combined_scratch: Vec<u8> = Vec::new();
            let mut mono_scratch: Vec<u8> = Vec::new();
            const MAX_WAV_PCM_BYTES: u64 = 128 * 1024 * 1024; // ~11 min @ 48kHz stereo 16-bit
            loop {
                let mut flags = 0u32;
                let mut sample = None;
                reader
                    .ReadSample(
                        stream_idx,
                        0,
                        None,
                        Some(&mut flags),
                        None,
                        Some(&mut sample),
                    )
                    .map_err(|e| format!("ReadSample(audio): {e}"))?;

                if (flags & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32)) != 0 {
                    if let Ok(new_mt) = reader.GetCurrentMediaType(stream_idx) {
                        decoded_channels = new_mt
                            .GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)
                            .unwrap_or(decoded_channels as u32)
                            .max(1) as usize;
                        if pcm_bytes == 0 {
                            // HE-AAC SBR / Parametric Stereo often reveal true rate & channels on first ReadSample
                            if let Ok(sr) = new_mt.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND) {
                                if (8_000..=192_000).contains(&sr) {
                                    sample_rate = sr;
                                }
                            }
                            out_channels = if decoded_channels == 1 { 1 } else { 2 };
                            block_align = out_channels * (bits_per_sample / 8);
                        }
                        leftover.clear();
                    }
                }

                if let Some(s) = sample {
                    if let Ok(buf) = s.ConvertToContiguousBuffer() {
                        let mut ptr: *mut u8 = std::ptr::null_mut();
                        let mut cur_len = 0u32;
                        if buf.Lock(&mut ptr, None, Some(&mut cur_len)).is_ok() {
                            let _lock_guard = MfBufferLockGuard(&buf);
                            if !ptr.is_null() && cur_len > 0 {
                                let slice = std::slice::from_raw_parts(ptr, cur_len as usize);
                                if decoded_channels == out_channels as usize {
                                    write_wav_pcm_bounded(
                                        &mut file,
                                        slice,
                                        &mut pcm_bytes,
                                        MAX_WAV_PCM_BYTES,
                                        block_align,
                                    )?;
                                } else if decoded_channels == 1 && out_channels == 2 {
                                    // Mid-stream 1ch -> 2ch upmix (duplicate mono into L+R)
                                    let usable = slice.len() & !1;
                                    stereo_scratch.clear();
                                    stereo_scratch.reserve(usable * 2);
                                    for sample_bytes in slice[..usable].chunks_exact(2) {
                                        stereo_scratch.extend_from_slice(sample_bytes);
                                        stereo_scratch.extend_from_slice(sample_bytes);
                                    }
                                    write_wav_pcm_bounded(
                                        &mut file,
                                        &stereo_scratch,
                                        &mut pcm_bytes,
                                        MAX_WAV_PCM_BYTES,
                                        block_align,
                                    )?;
                                } else {
                                    let frame_bytes = decoded_channels * 2;
                                    combined_scratch.clear();
                                    combined_scratch.reserve(leftover.len() + slice.len());
                                    combined_scratch.extend_from_slice(&leftover);
                                    combined_scratch.extend_from_slice(slice);
                                    let usable = (combined_scratch.len() / frame_bytes) * frame_bytes;
                                    if usable > 0 {
                                        let stereo_owned: Vec<u8>;
                                        let stereo_slice: &[u8] = if decoded_channels == 2 {
                                            &combined_scratch[..usable]
                                        } else {
                                            stereo_owned = downmix_pcm_i16_to_stereo(
                                                &combined_scratch[..usable],
                                                decoded_channels,
                                            );
                                            &stereo_owned
                                        };
                                        if out_channels == 1 {
                                            mono_scratch.clear();
                                            mono_scratch.reserve(stereo_slice.len() / 2);
                                            for lr in stereo_slice.chunks_exact(4) {
                                                let l = i16::from_le_bytes([lr[0], lr[1]]) as i32;
                                                let r = i16::from_le_bytes([lr[2], lr[3]]) as i32;
                                                let m = ((l + r) / 2).clamp(-32768, 32767) as i16;
                                                mono_scratch.extend_from_slice(&m.to_le_bytes());
                                            }
                                            write_wav_pcm_bounded(
                                                &mut file,
                                                &mono_scratch,
                                                &mut pcm_bytes,
                                                MAX_WAV_PCM_BYTES,
                                                block_align,
                                            )?;
                                        } else {
                                            write_wav_pcm_bounded(
                                                &mut file,
                                                stereo_slice,
                                                &mut pcm_bytes,
                                                MAX_WAV_PCM_BYTES,
                                                block_align,
                                            )?;
                                        }
                                    }
                                    leftover.clear();
                                    leftover.extend_from_slice(&combined_scratch[usable..]);
                                }
                            }
                        }
                    }
                }
                if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0
                    || pcm_bytes >= MAX_WAV_PCM_BYTES
                {
                    break;
                }
            }

            if pcm_bytes == 0 {
                return Err("Faixa de áudio vazia.".into());
            }

            let data_size = pcm_bytes.min(u32::MAX as u64 - 36) as u32;
            let riff_size = data_size.saturating_add(36);
            let byte_rate = sample_rate * (block_align as u32);
            let mut hdr = [0u8; 44];
            hdr[0..4].copy_from_slice(b"RIFF");
            hdr[4..8].copy_from_slice(&riff_size.to_le_bytes());
            hdr[8..12].copy_from_slice(b"WAVE");
            hdr[12..16].copy_from_slice(b"fmt ");
            hdr[16..20].copy_from_slice(&16u32.to_le_bytes());
            hdr[20..22].copy_from_slice(&1u16.to_le_bytes()); // PCM
            hdr[22..24].copy_from_slice(&out_channels.to_le_bytes());
            hdr[24..28].copy_from_slice(&sample_rate.to_le_bytes());
            hdr[28..32].copy_from_slice(&byte_rate.to_le_bytes());
            hdr[32..34].copy_from_slice(&block_align.to_le_bytes());
            hdr[34..36].copy_from_slice(&bits_per_sample.to_le_bytes());
            hdr[36..40].copy_from_slice(b"data");
            hdr[40..44].copy_from_slice(&data_size.to_le_bytes());

            file.seek(SeekFrom::Start(0))
                .map_err(|e| format!("WAV seek: {e}"))?;
            file.write_all(&hdr)
                .map_err(|e| format!("WAV header patch: {e}"))?;
            file.flush().map_err(|e| format!("WAV flush: {e}"))?;
            Ok(())
        })();

        let _ = MFShutdown();
        if co_ok {
            CoUninitialize();
        }
        res
    }
}

#[cfg(not(windows))]
pub fn extract_video_audio_wav(_src_path: &Path, _dst_wav_path: &Path) -> Result<(), String> {
    Err("Extração WAV suportada apenas no Windows.".into())
}

#[cfg(windows)]
fn stream_video_jpeg_frames(
    write_stream: &TcpStream,
    src_path: &Path,
    start_sec: f64,
    max_w: u32,
    stopped: &AtomicBool,
) {
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::Graphics::Imaging::{CLSID_WICImagingFactory, IWICImagingFactory};
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFMediaType, MFCreateAttributes, MFCreateMediaType,
        MFCreateSourceReaderFromURL, MFMediaType_Video, MFShutdown, MFStartup, MFVideoFormat_RGB32,
        MFSTARTUP_NOSOCKET, MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_SIZE, MF_MT_MAJOR_TYPE,
        MF_MT_SUBTYPE, MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
        MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED, MF_SOURCE_READERF_ENDOFSTREAM,
        MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
        if !mf_ok {
            if co_ok {
                CoUninitialize();
            }
            let _ = send_simple_response(
                write_stream,
                500,
                "Internal Server Error",
                "text/plain",
                b"MFStartup failed",
            );
            return;
        }

        let _ = (|| -> Result<(), String> {
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 2).map_err(|e| format!("MFCreateAttributes: {e}"))?;
            let attrs = attrs.ok_or("MFCreateAttributes None")?;
            let _ = attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1);
            let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);

            let wide = to_wide_null(src_path);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attrs)
                .map_err(|e| format!("MFCreateSourceReaderFromURL: {e}"))?;

            let rgb_mt: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType: {e}"))?;
            let _ = rgb_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video);
            let _ = rgb_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
            reader
                .SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &rgb_mt,
                )
                .map_err(|e| format!("SetCurrentMediaType(RGB32): {e}"))?;

            let actual = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(|e| format!("GetCurrentMediaType: {e}"))?;
            let (mut raw_w, mut raw_h) = actual
                .GetUINT64(&MF_MT_FRAME_SIZE)
                .map(unpack_mf_u64)
                .unwrap_or((0, 0));
            if raw_w < 2 || raw_h < 2 {
                let _ = send_simple_response(
                    write_stream,
                    422,
                    "Unprocessable Entity",
                    "text/plain",
                    b"invalid video dimensions",
                );
                return Ok(());
            }
            let mut src_stride = actual
                .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                .map(|v| v as i32 as isize)
                .unwrap_or((raw_w as isize) * 4);

            if start_sec > 0.01 {
                let seek_hns = (start_sec * 10_000_000.0) as i64;
                let pv = PROPVARIANT::from(seek_hns);
                let _ = reader.SetCurrentPosition(&GUID::zeroed(), &pv);
            }

            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("WIC CoCreateInstance: {e}"))?;

            let hdr = "HTTP/1.1 200 OK\r\n\
                Content-Type: application/octet-stream\r\n\
                Cache-Control: no-store\r\n\
                Access-Control-Allow-Origin: *\r\n\
                Access-Control-Allow-Private-Network: true\r\n\
                X-Content-Type-Options: nosniff\r\n\
                Connection: close\r\n\r\n";
            let mut w = write_stream;
            if w.write_all(hdr.as_bytes()).is_err() {
                return Ok(());
            }

            let wall_start = std::time::Instant::now();
            let mut last_sent_pts: f64 = -1.0;
            let mut bgr_scratch: Vec<u8> = Vec::new();
            let mut pkt_scratch: Vec<u8> = Vec::with_capacity(128 * 1024);

            while !stopped.load(Ordering::Relaxed) {
                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample = None;
                if reader
                    .ReadSample(
                        MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                        0,
                        None,
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut sample),
                    )
                    .is_err()
                {
                    break;
                }
                if (flags & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32)) != 0 {
                    if let Ok(new_mt) =
                        reader.GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                    {
                        if let Ok(sz) = new_mt.GetUINT64(&MF_MT_FRAME_SIZE) {
                            let (nw, nh) = unpack_mf_u64(sz);
                            if nw >= 2 && nh >= 2 {
                                raw_w = nw;
                                raw_h = nh;
                            }
                        }
                        src_stride = new_mt
                            .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                            .map(|v| v as i32 as isize)
                            .unwrap_or((raw_w as isize) * 4);
                    }
                }

                if let Some(s) = sample {
                    let pts_sec = (ts.max(0) as f64) / 10_000_000.0;
                    // Skip frames before requested seek target (keyframe preroll)
                    if start_sec > 0.05 && pts_sec + 0.04 < start_sec {
                        if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                            break;
                        }
                        continue;
                    }
                    // Cap frame rate to ~30 fps for silky smooth Canvas2D + low CPU
                    if last_sent_pts >= 0.0 && (pts_sec - last_sent_pts) < 0.030 {
                        if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                            break;
                        }
                        continue;
                    }
                    last_sent_pts = pts_sec;

                    // Gentle pacing: never run more than 0.6s ahead of wall-clock playback
                    let rel_pts = (pts_sec - start_sec).max(0.0);
                    let elapsed = wall_start.elapsed().as_secs_f64();
                    if rel_pts > elapsed + 0.6 {
                        let sleep_ms = (((rel_pts - (elapsed + 0.6)) * 1000.0) as u64).min(250);
                        if sleep_ms > 0 {
                            std::thread::sleep(Duration::from_millis(sleep_ms));
                        }
                    }

                    if let Ok(buf) = s.ConvertToContiguousBuffer() {
                        let mut ptr: *mut u8 = std::ptr::null_mut();
                        let mut cur_len = 0u32;
                        let dims = if buf.Lock(&mut ptr, None, Some(&mut cur_len)).is_ok() {
                            let _lock_guard = MfBufferLockGuard(&buf);
                            if !ptr.is_null() && cur_len > 0 {
                                let slice = std::slice::from_raw_parts(ptr, cur_len as usize);
                                Some(scale_bgra_top_down_to_bgr24_into(
                                    slice,
                                    raw_w as usize,
                                    raw_h as usize,
                                    src_stride,
                                    max_w as usize,
                                    &mut bgr_scratch,
                                ))
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if let Some((dw, dh)) = dims {
                            if let Ok(jpg_len) = encode_bgr24_to_jpeg_into(
                                &factory,
                                &bgr_scratch,
                                dw as u32,
                                dh as u32,
                                12,
                                &mut pkt_scratch,
                            ) {
                                pkt_scratch[0..4]
                                    .copy_from_slice(&(jpg_len as u32).to_le_bytes());
                                pkt_scratch[4..12].copy_from_slice(&pts_sec.to_le_bytes());
                                if w.write_all(&pkt_scratch).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                }

                if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                    break;
                }
            }
            Ok(())
        })();

        let _ = MFShutdown();
        if co_ok {
            CoUninitialize();
        }
    }
}

#[cfg(not(windows))]
fn stream_video_jpeg_frames(
    write_stream: &TcpStream,
    _src_path: &Path,
    _start_sec: f64,
    _max_w: u32,
    _stopped: &AtomicBool,
) {
    let _ = send_simple_response(
        write_stream,
        501,
        "Not Implemented",
        "text/plain",
        b"Windows only",
    );
}

#[cfg(windows)]
fn decode_video_frames_to_session(
    src_path: &Path,
    start_sec: f64,
    max_w: u32,
    session: &NativeVideoPlaybackSession,
    bridge_stopped: &AtomicBool,
) {
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::Graphics::Imaging::{CLSID_WICImagingFactory, IWICImagingFactory};
    use windows::Win32::Media::MediaFoundation::{
        IMFAttributes, IMFMediaType, MFCreateAttributes, MFCreateMediaType,
        MFCreateSourceReaderFromURL, MFMediaType_Video, MFShutdown, MFStartup, MFVideoFormat_RGB32,
        MFSTARTUP_NOSOCKET, MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_SIZE, MF_MT_MAJOR_TYPE,
        MF_MT_SUBTYPE, MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
        MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED, MF_SOURCE_READERF_ENDOFSTREAM,
        MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, MF_SOURCE_READER_FIRST_VIDEO_STREAM, MF_VERSION,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };

    unsafe {
        let co_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let mf_ok = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_ok();
        if !mf_ok {
            if co_ok {
                CoUninitialize();
            }
            session.eof.store(true, Ordering::Release);
            let _g = session.frames.lock();
            session.cv.notify_all();
            return;
        }

        let _ = (|| -> Result<(), String> {
            let mut attrs: Option<IMFAttributes> = None;
            MFCreateAttributes(&mut attrs, 2).map_err(|e| format!("MFCreateAttributes: {e}"))?;
            let attrs = attrs.ok_or("MFCreateAttributes None")?;
            let _ = attrs.SetUINT32(&MF_SOURCE_READER_ENABLE_VIDEO_PROCESSING, 1);
            let _ = attrs.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1);

            let wide = to_wide_null(src_path);
            let reader = MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attrs)
                .map_err(|e| format!("MFCreateSourceReaderFromURL: {e}"))?;

            let rgb_mt: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType: {e}"))?;
            let _ = rgb_mt.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video);
            let _ = rgb_mt.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32);
            reader
                .SetCurrentMediaType(
                    MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                    None,
                    &rgb_mt,
                )
                .map_err(|e| format!("SetCurrentMediaType(RGB32): {e}"))?;

            let actual = reader
                .GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                .map_err(|e| format!("GetCurrentMediaType: {e}"))?;
            let (mut raw_w, mut raw_h) = actual
                .GetUINT64(&MF_MT_FRAME_SIZE)
                .map(unpack_mf_u64)
                .unwrap_or((0, 0));
            if raw_w < 2 || raw_h < 2 {
                return Err("Dimensões de vídeo inválidas.".into());
            }
            let mut src_stride = actual
                .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                .map(|v| v as i32 as isize)
                .unwrap_or((raw_w as isize) * 4);

            if start_sec > 0.01 {
                let seek_hns = (start_sec * 10_000_000.0) as i64;
                let pv = PROPVARIANT::from(seek_hns);
                let _ = reader.SetCurrentPosition(&GUID::zeroed(), &pv);
            }

            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("WIC CoCreateInstance: {e}"))?;

            let mut last_sent_pts: f64 = -1.0;
            let mut bgr_scratch: Vec<u8> = Vec::new();

            while !session.stopped.load(Ordering::Acquire)
                && !bridge_stopped.load(Ordering::Acquire)
            {
                // Bounded backpressure: wait while queue holds MAX_IPC_BUFFERED_FRAMES
                {
                    let Ok(mut guard) = session.frames.lock() else {
                        break;
                    };
                    while guard.len() >= MAX_IPC_BUFFERED_FRAMES
                        && !session.stopped.load(Ordering::Acquire)
                        && !bridge_stopped.load(Ordering::Acquire)
                    {
                        match session.cv.wait_timeout(guard, Duration::from_millis(50)) {
                            Ok((g, _)) => guard = g,
                            Err(_) => return Ok(()),
                        }
                    }
                }
                if session.stopped.load(Ordering::Acquire)
                    || bridge_stopped.load(Ordering::Acquire)
                {
                    break;
                }

                let mut flags = 0u32;
                let mut ts = 0i64;
                let mut sample = None;
                if reader
                    .ReadSample(
                        MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32,
                        0,
                        None,
                        Some(&mut flags),
                        Some(&mut ts),
                        Some(&mut sample),
                    )
                    .is_err()
                {
                    break;
                }
                if (flags & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 as u32)) != 0 {
                    if let Ok(new_mt) =
                        reader.GetCurrentMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32)
                    {
                        if let Ok(sz) = new_mt.GetUINT64(&MF_MT_FRAME_SIZE) {
                            let (nw, nh) = unpack_mf_u64(sz);
                            if nw >= 2 && nh >= 2 {
                                raw_w = nw;
                                raw_h = nh;
                            }
                        }
                        src_stride = new_mt
                            .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                            .map(|v| v as i32 as isize)
                            .unwrap_or((raw_w as isize) * 4);
                    }
                }

                if let Some(s) = sample {
                    let pts_sec = (ts.max(0) as f64) / 10_000_000.0;
                    if start_sec > 0.05 && pts_sec + 0.04 < start_sec {
                        if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                            break;
                        }
                        continue;
                    }
                    if last_sent_pts >= 0.0 && (pts_sec - last_sent_pts) < 0.030 {
                        if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                            break;
                        }
                        continue;
                    }
                    last_sent_pts = pts_sec;

                    if let Ok(buf) = s.ConvertToContiguousBuffer() {
                        let mut ptr: *mut u8 = std::ptr::null_mut();
                        let mut cur_len = 0u32;
                        let dims = if buf.Lock(&mut ptr, None, Some(&mut cur_len)).is_ok() {
                            let _lock_guard = MfBufferLockGuard(&buf);
                            if !ptr.is_null() && cur_len > 0 {
                                let slice = std::slice::from_raw_parts(ptr, cur_len as usize);
                                Some(scale_bgra_top_down_to_bgr24_into(
                                    slice,
                                    raw_w as usize,
                                    raw_h as usize,
                                    src_stride,
                                    max_w as usize,
                                    &mut bgr_scratch,
                                ))
                            } else {
                                None
                            }
                        } else {
                            None
                        };
                        if let Some((dw, dh)) = dims {
                            let mut pkt = Vec::with_capacity(64 * 1024);
                            if let Ok(jpg_len) = encode_bgr24_to_jpeg_into(
                                &factory,
                                &bgr_scratch,
                                dw as u32,
                                dh as u32,
                                12,
                                &mut pkt,
                            ) {
                                pkt[0..4].copy_from_slice(&(jpg_len as u32).to_le_bytes());
                                pkt[4..12].copy_from_slice(&pts_sec.to_le_bytes());
                                if let Ok(mut guard) = session.frames.lock() {
                                    if session.stopped.load(Ordering::Acquire)
                                        || bridge_stopped.load(Ordering::Acquire)
                                    {
                                        guard.clear();
                                        guard.shrink_to_fit();
                                        break;
                                    }
                                    guard.push_back(pkt);
                                    session.cv.notify_all();
                                }
                            }
                        }
                    }
                }

                if (flags & (MF_SOURCE_READERF_ENDOFSTREAM.0 as u32)) != 0 {
                    break;
                }
            }
            Ok(())
        })();

        let _ = MFShutdown();
        if co_ok {
            CoUninitialize();
        }
        session.eof.store(true, Ordering::Release);
        if let Ok(mut guard) = session.frames.lock() {
            if session.stopped.load(Ordering::Acquire) || bridge_stopped.load(Ordering::Acquire) {
                guard.clear();
                guard.shrink_to_fit();
            }
        }
        session.cv.notify_all();
    }
}

#[cfg(not(windows))]
fn decode_video_frames_to_session(
    _src_path: &Path,
    _start_sec: f64,
    _max_w: u32,
    session: &NativeVideoPlaybackSession,
    _bridge_stopped: &AtomicBool,
) {
    session.eof.store(true, Ordering::Release);
    let _g = session.frames.lock();
    session.cv.notify_all();
}

// ---------------------------------------------------------------------------
// Unit & Integration Tests (HTTP 206 Range, Security, WIC BMP->PNG, MF AVI->MP4)
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_backend_playback_preserves_packet_order_batch_limit_and_eof() {
        let bridge = NativeMediaBridge::start().unwrap();
        let session = Arc::new(NativeVideoPlaybackSession::new());
        let single = vec![7, 8];
        let single_ptr = single.as_ptr();
        {
            let mut frames = session.frames.lock().unwrap();
            for byte in 1..=6 {
                frames.push_back(vec![byte]);
            }
            frames.push_back(single);
        }
        session.eof.store(true, Ordering::Release);
        bridge.shared.video_sessions.lock().unwrap().insert(1, session);

        assert_eq!(bridge.read_video_frames(1).unwrap(), [1, 2, 3, 4, 5, 6]);
        let last = bridge.read_video_frames(1).unwrap();
        assert_eq!(last, [7, 8]);
        assert_eq!(last.as_ptr(), single_ptr);
        let eof = bridge.read_video_frames(1).unwrap();
        assert_eq!(eof.len(), 12);
        assert_eq!(&eof[..4], &0u32.to_le_bytes());
        assert_eq!(&eof[4..], &(-1.0f64).to_le_bytes());
        assert!(bridge.shared.video_sessions.lock().unwrap().is_empty());
    }

    fn http_request(port: u16, raw_req: &[u8]) -> (String, Vec<u8>) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect localhost media");
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .unwrap();
        stream.write_all(raw_req).unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).unwrap();
        let split = resp
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("http header separator");
        let hdr = String::from_utf8_lossy(&resp[..split]).into_owned();
        let body = resp[split + 4..].to_vec();
        (hdr, body)
    }

    fn build_minimal_2x2_bmp() -> Vec<u8> {
        // Valid 2x2 24-bit uncompressed BMP (file size = 54 + 16 = 70 bytes)
        let mut bmp = Vec::with_capacity(70);
        bmp.extend_from_slice(b"BM");
        bmp.extend_from_slice(&70u32.to_le_bytes()); // file size
        bmp.extend_from_slice(&0u32.to_le_bytes()); // reserved
        bmp.extend_from_slice(&54u32.to_le_bytes()); // pixel offset
        // BITMAPINFOHEADER (40 bytes)
        bmp.extend_from_slice(&40u32.to_le_bytes()); // header size
        bmp.extend_from_slice(&2i32.to_le_bytes()); // width
        bmp.extend_from_slice(&2i32.to_le_bytes()); // height
        bmp.extend_from_slice(&1u16.to_le_bytes()); // planes
        bmp.extend_from_slice(&24u16.to_le_bytes()); // bpp
        bmp.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
        bmp.extend_from_slice(&16u32.to_le_bytes()); // image size
        bmp.extend_from_slice(&2835i32.to_le_bytes()); // x ppm
        bmp.extend_from_slice(&2835i32.to_le_bytes()); // y ppm
        bmp.extend_from_slice(&0u32.to_le_bytes());
        bmp.extend_from_slice(&0u32.to_le_bytes());
        // Row 0 (6 bytes BGR + 2 pad bytes)
        bmp.extend_from_slice(&[255, 0, 0, 0, 255, 0, 0, 0]);
        // Row 1 (6 bytes BGR + 2 pad bytes)
        bmp.extend_from_slice(&[0, 0, 255, 255, 255, 255, 0, 0]);
        bmp
    }

    /// Generates a minimal, spec-compliant uncompressed RGB24 AVI (64x64, 6 frames @ 30fps)
    /// to test real Windows Media Foundation AVI -> H.264 MP4 transcoding without external fixtures.
    fn build_minimal_64x64_avi() -> Vec<u8> {
        let width: u32 = 64;
        let height: u32 = 64;
        let num_frames: u32 = 6;
        let frame_bytes: u32 = width * height * 3;

        // Build movi payload
        let mut movi_data = Vec::new();
        movi_data.extend_from_slice(b"movi");
        let mut frame_offsets = Vec::new();
        for f in 0..num_frames {
            let offset = (movi_data.len() - 4) as u32;
            frame_offsets.push(offset);
            movi_data.extend_from_slice(b"00db");
            movi_data.extend_from_slice(&frame_bytes.to_le_bytes());
            let c = ((f * 40) % 255) as u8;
            for _ in 0..(width * height) {
                movi_data.extend_from_slice(&[c, 128u8.wrapping_add(c), 255 - c]);
            }
        }

        // strh (56 bytes)
        let mut strh = Vec::new();
        strh.extend_from_slice(b"vids");
        strh.extend_from_slice(b"DIB ");
        strh.extend_from_slice(&0u32.to_le_bytes()); // flags
        strh.extend_from_slice(&0u16.to_le_bytes()); // priority
        strh.extend_from_slice(&0u16.to_le_bytes()); // language
        strh.extend_from_slice(&0u32.to_le_bytes()); // initial frames
        strh.extend_from_slice(&1u32.to_le_bytes()); // scale
        strh.extend_from_slice(&30u32.to_le_bytes()); // rate (30 fps)
        strh.extend_from_slice(&0u32.to_le_bytes()); // start
        strh.extend_from_slice(&num_frames.to_le_bytes()); // length
        strh.extend_from_slice(&frame_bytes.to_le_bytes()); // suggested buffer
        strh.extend_from_slice(&0u32.to_le_bytes()); // quality
        strh.extend_from_slice(&0u32.to_le_bytes()); // sample size
        strh.extend_from_slice(&0i16.to_le_bytes()); // left
        strh.extend_from_slice(&0i16.to_le_bytes()); // top
        strh.extend_from_slice(&(width as i16).to_le_bytes()); // right
        strh.extend_from_slice(&(height as i16).to_le_bytes()); // bottom

        // strf (BITMAPINFOHEADER 40 bytes)
        let mut strf = Vec::new();
        strf.extend_from_slice(&40u32.to_le_bytes());
        strf.extend_from_slice(&(width as i32).to_le_bytes());
        strf.extend_from_slice(&(height as i32).to_le_bytes());
        strf.extend_from_slice(&1u16.to_le_bytes());
        strf.extend_from_slice(&24u16.to_le_bytes());
        strf.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
        strf.extend_from_slice(&frame_bytes.to_le_bytes());
        strf.extend_from_slice(&0i32.to_le_bytes());
        strf.extend_from_slice(&0i32.to_le_bytes());
        strf.extend_from_slice(&0u32.to_le_bytes());
        strf.extend_from_slice(&0u32.to_le_bytes());

        // LIST strl
        let mut strl = Vec::new();
        strl.extend_from_slice(b"strl");
        strl.extend_from_slice(b"strh");
        strl.extend_from_slice(&(strh.len() as u32).to_le_bytes());
        strl.extend_from_slice(&strh);
        strl.extend_from_slice(b"strf");
        strl.extend_from_slice(&(strf.len() as u32).to_le_bytes());
        strl.extend_from_slice(&strf);

        // avih (56 bytes)
        let mut avih = Vec::new();
        avih.extend_from_slice(&33_333u32.to_le_bytes()); // us per frame
        avih.extend_from_slice(&(frame_bytes * 30).to_le_bytes()); // max bytes/sec
        avih.extend_from_slice(&0u32.to_le_bytes()); // padding
        avih.extend_from_slice(&0x10u32.to_le_bytes()); // AVIF_HASINDEX
        avih.extend_from_slice(&num_frames.to_le_bytes());
        avih.extend_from_slice(&0u32.to_le_bytes()); // initial frames
        avih.extend_from_slice(&1u32.to_le_bytes()); // streams
        avih.extend_from_slice(&frame_bytes.to_le_bytes());
        avih.extend_from_slice(&width.to_le_bytes());
        avih.extend_from_slice(&height.to_le_bytes());
        avih.extend_from_slice(&[0u8; 16]); // reserved

        // LIST hdrl
        let mut hdrl = Vec::new();
        hdrl.extend_from_slice(b"hdrl");
        hdrl.extend_from_slice(b"avih");
        hdrl.extend_from_slice(&(avih.len() as u32).to_le_bytes());
        hdrl.extend_from_slice(&avih);
        hdrl.extend_from_slice(b"LIST");
        hdrl.extend_from_slice(&(strl.len() as u32).to_le_bytes());
        hdrl.extend_from_slice(&strl);

        // idx1
        let mut idx1 = Vec::new();
        for &off in &frame_offsets {
            idx1.extend_from_slice(b"00db");
            idx1.extend_from_slice(&0x10u32.to_le_bytes()); // AVIIF_KEYFRAME
            idx1.extend_from_slice(&(off + 4).to_le_bytes());
            idx1.extend_from_slice(&frame_bytes.to_le_bytes());
        }

        // RIFF AVI
        let mut body = Vec::new();
        body.extend_from_slice(b"AVI ");
        body.extend_from_slice(b"LIST");
        body.extend_from_slice(&(hdrl.len() as u32).to_le_bytes());
        body.extend_from_slice(&hdrl);
        body.extend_from_slice(b"LIST");
        body.extend_from_slice(&(movi_data.len() as u32).to_le_bytes());
        body.extend_from_slice(&movi_data);
        body.extend_from_slice(b"idx1");
        body.extend_from_slice(&(idx1.len() as u32).to_le_bytes());
        body.extend_from_slice(&idx1);

        let mut riff = Vec::with_capacity(8 + body.len());
        riff.extend_from_slice(b"RIFF");
        riff.extend_from_slice(&(body.len() as u32).to_le_bytes());
        riff.extend_from_slice(&body);
        riff
    }

    #[test]
    fn sanitize_and_range_parsing_enforce_security_and_rfc7233() {
        assert_eq!(sanitize_media_id("f_abc-123"), Some("f_abc-123".to_string()));
        assert_eq!(sanitize_media_id("../etc/passwd"), None);
        assert_eq!(sanitize_media_id("id with space"), None);
        assert_eq!(sanitize_media_id(""), None);

        assert_eq!(sanitize_media_ext("clip.MOV"), "mov");
        assert_eq!(sanitize_media_ext("photo.HEIC"), "heic");
        assert_eq!(sanitize_media_ext("xss.svg"), "bin");
        assert_eq!(sanitize_media_ext("page.html"), "bin");
        assert_eq!(sanitize_media_ext("payload.exe"), "bin");

        assert_eq!(normalize_serve_mime("mov", "video/quicktime"), "video/mp4");
        assert_eq!(normalize_serve_mime("mkv", "video/x-matroska"), "video/webm");
        assert_eq!(normalize_serve_mime("bin", "image/svg+xml"), "application/octet-stream");
        assert_eq!(normalize_serve_mime("bin", "text/html"), "application/octet-stream");

        assert_eq!(parse_byte_range("bytes=0-3", 100), Ok(Some((0, 3))));
        assert_eq!(parse_byte_range("bytes=50-", 100), Ok(Some((50, 99))));
        assert_eq!(parse_byte_range("bytes=-10", 100), Ok(Some((90, 99))));
        assert_eq!(parse_byte_range("bytes=95-500", 100), Ok(Some((95, 99))));
        assert_eq!(parse_byte_range("bytes=100-120", 100), Err(()));
        assert_eq!(parse_byte_range("bytes=20-10", 100), Err(()));
        assert_eq!(parse_byte_range("invalid", 100), Ok(None));
    }

    #[test]
    fn loopback_server_supports_upload_auth_and_206_partial_content() {
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let info = bridge.info();
        let port = bridge.shared.port;

        // 1. Unauthorized request MUST get 403 Forbidden
        let (hdr_unauth, _) = http_request(
            port,
            b"GET /media/test1?token=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        assert!(hdr_unauth.starts_with("HTTP/1.1 403"), "got {hdr_unauth}");

        // 2. Upload binary payload via POST /upload
        let payload = b"0123456789ABCDEF";
        let mut req = format!(
            "POST /upload?id=f_test_range&name=clip.mov&mime=video/quicktime&token={} HTTP/1.1\r\n\
             Host: 127.0.0.1\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            info.token,
            payload.len()
        )
        .into_bytes();
        req.extend_from_slice(payload);
        let (hdr_up, body_up) = http_request(port, &req);
        assert!(hdr_up.starts_with("HTTP/1.1 200"), "upload failed: {hdr_up}");
        let json: serde_json::Value = serde_json::from_slice(&body_up).expect("upload json");
        assert!(json["mediaUrl"].as_str().unwrap().contains("/media/f_test_range"));

        // 3. Full GET returns 200 OK with Accept-Ranges and coerced video/mp4 MIME for .mov
        let (hdr_get, body_get) = http_request(
            port,
            format!(
                "GET /media/f_test_range?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(hdr_get.starts_with("HTTP/1.1 200"), "GET failed: {hdr_get}");
        assert!(hdr_get.contains("Content-Type: video/mp4"), "hdr={hdr_get}");
        assert!(hdr_get.contains("Accept-Ranges: bytes"), "hdr={hdr_get}");
        assert_eq!(body_get, payload);

        // 4. Range GET returns 206 Partial Content
        let (hdr_range, body_range) = http_request(
            port,
            format!(
                "GET /media/f_test_range?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=4-9\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(
            hdr_range.starts_with("HTTP/1.1 206 Partial Content"),
            "range failed: {hdr_range}"
        );
        assert!(
            hdr_range.contains("Content-Range: bytes 4-9/16"),
            "hdr={hdr_range}"
        );
        assert_eq!(body_range, b"456789");

        bridge.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn windows_wic_decodes_bmp_to_valid_png_over_loopback() {
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let info = bridge.info();
        let port = bridge.shared.port;
        let bmp = build_minimal_2x2_bmp();

        let mut req = format!(
            "POST /upload?id=f_test_bmp&name=sample.bmp&mime=image/bmp&token={} HTTP/1.1\r\n\
             Host: 127.0.0.1\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            info.token,
            bmp.len()
        )
        .into_bytes();
        req.extend_from_slice(&bmp);
        let (hdr_up, _) = http_request(port, &req);
        assert!(hdr_up.starts_with("HTTP/1.1 200"), "upload bmp failed: {hdr_up}");

        let (hdr_img, body_img) = http_request(
            port,
            format!(
                "GET /image/f_test_bmp?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(hdr_img.starts_with("HTTP/1.1 200"), "WIC decode failed: {hdr_img}");
        assert!(hdr_img.contains("Content-Type: image/png"), "hdr={hdr_img}");
        assert!(
            body_img.starts_with(b"\x89PNG\r\n\x1a\n"),
            "decoded output must be a valid PNG (len={})",
            body_img.len()
        );

        bridge.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn windows_media_foundation_transcodes_avi_to_playable_h264_mp4() {
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let info = bridge.info();
        let port = bridge.shared.port;
        let avi = build_minimal_64x64_avi();

        let mut req = format!(
            "POST /upload?id=f_test_avi&name=clip.avi&mime=video/x-msvideo&token={} HTTP/1.1\r\n\
             Host: 127.0.0.1\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\r\n",
            info.token,
            avi.len()
        )
        .into_bytes();
        req.extend_from_slice(&avi);
        let (hdr_up, _) = http_request(port, &req);
        assert!(hdr_up.starts_with("HTTP/1.1 200"), "upload avi failed: {hdr_up}");

        let (hdr_tx, body_tx) = http_request(
            port,
            format!(
                "GET /transcode/f_test_avi?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(
            hdr_tx.starts_with("HTTP/1.1 200"),
            "MF AVI->MP4 transcode failed: {hdr_tx} | body={}",
            String::from_utf8_lossy(&body_tx)
        );
        assert!(hdr_tx.contains("Content-Type: video/mp4"), "hdr={hdr_tx}");
        assert!(hdr_tx.contains("Accept-Ranges: bytes"), "hdr={hdr_tx}");
        // Verify valid ISO BMFF / MP4 container ('ftyp' at bytes 4..8)
        assert!(
            body_tx.len() > 256 && &body_tx[4..8] == b"ftyp",
            "transcoded output must be a valid MP4 container (len={})",
            body_tx.len()
        );

        // Verify cached Range request (206 Partial Content) on transcoded MP4
        let (hdr_r, body_r) = http_request(
            port,
            format!(
                "GET /transcode/f_test_avi?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=4-7\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(hdr_r.starts_with("HTTP/1.1 206"), "range on transcoded mp4 failed: {hdr_r}");
        assert_eq!(body_r, b"ftyp");

        // Verify /thumb/<id> returns a real JPEG thumbnail
        let (hdr_th, body_th) = http_request(
            port,
            format!(
                "GET /thumb/f_test_avi?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(hdr_th.starts_with("HTTP/1.1 200"), "thumb failed: {hdr_th}");
        assert!(hdr_th.contains("Content-Type: image/jpeg"), "hdr={hdr_th}");
        assert!(
            body_th.len() > 64 && body_th[0] == 0xFF && body_th[1] == 0xD8,
            "thumb must be valid JPEG"
        );

        // Verify /vmeta/<id> returns valid width/height/fps JSON
        let (hdr_meta, body_meta) = http_request(
            port,
            format!(
                "GET /vmeta/f_test_avi?token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(hdr_meta.starts_with("HTTP/1.1 200"), "vmeta failed: {hdr_meta}");
        let meta_json: serde_json::Value = serde_json::from_slice(&body_meta).expect("vmeta json");
        assert_eq!(meta_json["width"].as_u64(), Some(64));
        assert_eq!(meta_json["height"].as_u64(), Some(64));

        // Verify /vstream/<id> streams valid framed JPEG packets ([u32 len][f64 pts][jpeg])
        let (hdr_vs, body_vs) = http_request(
            port,
            format!(
                "GET /vstream/f_test_avi?start=0&token={} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                info.token
            )
            .as_bytes(),
        );
        assert!(hdr_vs.starts_with("HTTP/1.1 200"), "vstream failed: {hdr_vs}");
        assert!(body_vs.len() > 16, "vstream must return framed JPEG packets");
        let first_len = u32::from_le_bytes(body_vs[0..4].try_into().unwrap()) as usize;
        assert!(first_len > 64 && 12 + first_len <= body_vs.len());
        assert_eq!(&body_vs[12..14], &[0xFF, 0xD8]);

        bridge.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn ipc_stage_thumb_meta_and_frame_playback_roundtrip() {
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let avi = build_minimal_64x64_avi();
        let mid = avi.len() / 2;

        // 1. Chunked IPC staging (zero HTTP)
        let n1 = bridge
            .stage_chunk("f_ipc_clip", "clip.avi", "video/x-msvideo", false, false, &avi[..mid])
            .expect("stage chunk 1");
        assert_eq!(n1 as usize, mid);
        let n2 = bridge
            .stage_chunk("f_ipc_clip", "clip.avi", "video/x-msvideo", true, true, &avi[mid..])
            .expect("stage chunk 2");
        assert_eq!(n2 as usize, avi.len());

        // 2. Direct IPC JPEG thumbnail
        let thumb = bridge.get_thumb_jpeg_bytes("f_ipc_clip").expect("ipc thumb");
        assert!(thumb.len() > 64 && thumb[0] == 0xFF && thumb[1] == 0xD8, "valid jpeg thumb");

        // 3. Direct IPC video metadata
        let meta = bridge.get_video_meta("f_ipc_clip").expect("ipc vmeta");
        assert_eq!(meta.width, 64);
        assert_eq!(meta.height, 64);

        // 4. Direct IPC frame playback session -> valid JPEG frames -> EOF sentinel
        let sid = bridge
            .start_video_playback("f_ipc_clip", 0.0, 960)
            .expect("start ipc playback");
        let mut saw_jpeg = false;
        let mut saw_eof = false;
        for _ in 0..40 {
            let chunk = bridge.read_video_frames(sid).expect("read frames");
            if chunk.is_empty() {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            let mut off = 0usize;
            while off + 12 <= chunk.len() {
                let flen = u32::from_le_bytes(chunk[off..off + 4].try_into().unwrap()) as usize;
                let pts = f64::from_le_bytes(chunk[off + 4..off + 12].try_into().unwrap());
                if flen == 0 && pts < 0.0 {
                    saw_eof = true;
                    break;
                }
                assert!(off + 12 + flen <= chunk.len());
                assert_eq!(&chunk[off + 12..off + 14], &[0xFF, 0xD8]);
                saw_jpeg = true;
                off += 12 + flen;
            }
            if saw_eof {
                break;
            }
        }
        assert!(saw_jpeg, "IPC playback must produce valid JPEG frames");
        assert!(saw_eof, "IPC playback must terminate with EOF sentinel");

        // 5. Base64 decode sanity check
        assert_eq!(base64_decode("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(base64_decode("YWJj").unwrap(), b"abc");

        // 6. PNA header check on OPTIONS preflight
        let (hdr_opt, _) = http_request(
            bridge.shared.port,
            b"OPTIONS /upload?id=x HTTP/1.1\r\nHost: 127.0.0.1\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n",
        );
        assert!(hdr_opt.starts_with("HTTP/1.1 204"), "options={hdr_opt}");
        assert!(
            hdr_opt.contains("Access-Control-Allow-Private-Network: true"),
            "missing PNA header: {hdr_opt}"
        );

        bridge.shutdown();
    }

    #[test]
    fn bug09_restage_and_reupload_same_id_preserves_new_file_on_disk() {
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let port = bridge.shared.port;
        let token = bridge.shared.token.clone();

        // 1. Stage via IPC twice with identical id & extension
        bridge
            .stage_chunk("same_id_1", "clip.mp4", "video/mp4", false, true, b"OLD_PAYLOAD_1111")
            .expect("first stage");
        bridge
            .stage_chunk("same_id_1", "clip.mp4", "video/mp4", false, true, b"NEW_PAYLOAD_222222")
            .expect("second stage");

        let get_req = format!(
            "GET /media/same_id_1?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        );
        let (hdr1, body1) = http_request(port, get_req.as_bytes());
        assert!(hdr1.starts_with("HTTP/1.1 200"), "re-staged file must not 404: {hdr1}");
        assert_eq!(body1, b"NEW_PAYLOAD_222222");

        // 2. Re-upload via HTTP POST /upload with identical id & extension
        let body_new = b"HTTP_REUPLOAD_33333333";
        let post_req = format!(
            "POST /upload?token={token}&id=same_id_1&mime=video/mp4&name=clip.mp4 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body_new.len()
        );
        let mut raw_post = post_req.into_bytes();
        raw_post.extend_from_slice(body_new);
        let (post_hdr, _) = http_request(port, &raw_post);
        assert!(post_hdr.starts_with("HTTP/1.1 200"), "re-upload failed: {post_hdr}");

        let (hdr2, body2) = http_request(port, get_req.as_bytes());
        assert!(hdr2.starts_with("HTTP/1.1 200"), "re-uploaded file must not 404: {hdr2}");
        assert_eq!(body2, body_new);

        bridge.shutdown();
    }

    #[test]
    fn bug_r2_02_blocks_http_crlf_header_injection_in_mime() {
        assert_eq!(
            normalize_serve_mime("bin", "image/png\r\nX-Repro-Hdr: injected"),
            "application/octet-stream"
        );
        assert_eq!(
            normalize_serve_mime("bin", "video/mp4\nX-Injected: 1"),
            "application/octet-stream"
        );
        assert_eq!(
            normalize_serve_mime("bin", "image/png\0evil"),
            "application/octet-stream"
        );
        assert_eq!(
            normalize_serve_mime("bin", "image/svg+xml"),
            "application/octet-stream"
        );
        assert_eq!(
            normalize_serve_mime("bin", "text/html"),
            "application/octet-stream"
        );
        assert_eq!(normalize_serve_mime("bin", "video/x-matroska"), "video/x-matroska");
        assert_eq!(normalize_serve_mime("bin", "image/jxl"), "image/jxl");

        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let port = bridge.shared.port;
        let token = bridge.shared.token.clone();

        bridge
            .stage_chunk(
                "reprocrlf",
                "file.bin",
                "image/png\r\nX-Repro-Hdr: injected",
                false,
                true,
                b"TEST_PAYLOAD",
            )
            .expect("stage crlf");

        let get_req = format!(
            "GET /media/reprocrlf?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        );
        let (hdr, body) = http_request(port, get_req.as_bytes());
        assert!(hdr.starts_with("HTTP/1.1 200"), "hdr={hdr}");
        assert!(
            hdr.to_ascii_lowercase().contains("content-type: application/octet-stream\r\n"),
            "expected octet-stream Content-Type, got: {hdr}"
        );
        assert!(
            !hdr.to_ascii_lowercase().contains("x-repro-hdr"),
            "injected header must never appear: {hdr}"
        );
        assert_eq!(body, b"TEST_PAYLOAD");

        bridge.shutdown();
    }

    #[test]
    fn bug_r2_11_http_parser_rejects_excessive_and_truncated_headers() {
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        let port = bridge.shared.port;
        let token = bridge.shared.token.clone();

        // 1. >64 headers -> 431 Request Header Fields Too Large, zero upload stored
        let mut req_many = format!(
            "POST /upload?token={token}&id=manyhdr&mime=application/octet-stream&name=test.bin HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n"
        );
        for i in 0..70 {
            req_many.push_str(&format!("X-Pad-{i}: value-{i}\r\n"));
        }
        req_many.push_str("Connection: close\r\n\r\nABCD");
        let (hdr_431, _) = http_request(port, req_many.as_bytes());
        assert!(hdr_431.starts_with("HTTP/1.1 431"), "expected 431, got: {hdr_431}");
        {
            let cache = bridge.shared.cache.lock().unwrap();
            assert!(!cache.entries.contains_key("manyhdr"), "rejected upload must not be staged");
        }

        // 2. <=64 headers -> 200 OK with intact body "ABCD"
        let mut req_ok = format!(
            "POST /upload?token={token}&id=okhdr&mime=application/octet-stream&name=test.bin HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n"
        );
        for i in 0..10 {
            req_ok.push_str(&format!("X-Ok-{i}: v{i}\r\n"));
        }
        req_ok.push_str("Connection: close\r\n\r\nABCD");
        let (hdr_200, _) = http_request(port, req_ok.as_bytes());
        assert!(hdr_200.starts_with("HTTP/1.1 200"), "expected 200, got: {hdr_200}");
        let get_req = format!(
            "GET /media/okhdr?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        );
        let (get_hdr, get_body) = http_request(port, get_req.as_bytes());
        assert!(get_hdr.starts_with("HTTP/1.1 200"));
        assert_eq!(get_body, b"ABCD");

        // 3. Truncated headers (EOF before blank line) -> 400 Bad Request
        let req_trunc = format!(
            "GET /media/okhdr?token={token} HTTP/1.1\r\nHost: 127.0.0.1"
        );
        let mut trunc_stream = TcpStream::connect(("127.0.0.1", port)).expect("connect truncated");
        trunc_stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        trunc_stream.write_all(req_trunc.as_bytes()).unwrap();
        trunc_stream.shutdown(std::net::Shutdown::Write).unwrap();
        let mut trunc_resp = Vec::new();
        trunc_stream.read_to_end(&mut trunc_resp).unwrap();
        let hdr_400 = String::from_utf8_lossy(&trunc_resp);
        assert!(hdr_400.starts_with("HTTP/1.1 400"), "expected 400, got: {hdr_400}");

        bridge.shutdown();
    }

    #[test]
    fn bug_r2_14_base64_strict_padding_and_cache_phantom_lru_guard() {
        // Invalid padding inputs must be rejected
        for invalid in ["====", "A===", "AA==AA==", "=AAA", "A=AA", "AA=A", "AA======", "ABC"] {
            assert!(
                base64_decode(invalid).is_err(),
                "expected Err for invalid base64 {invalid:?}"
            );
        }
        // Valid Base64 and Base64URL inputs must succeed
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("YQ==").unwrap(), b"a");
        assert_eq!(base64_decode("YWI=").unwrap(), b"ab");
        assert_eq!(base64_decode("YWJj").unwrap(), b"abc");
        assert_eq!(base64_decode("YQ== \r\n").unwrap(), b"a");
        assert_eq!(base64_decode("_-8=").unwrap(), vec![0xFF, 0xEF]);

        // touch_lru must never insert phantom IDs absent from entries
        let mut cache = MediaCacheState::new();
        cache.touch_lru("phantom_id");
        assert!(cache.lru.is_empty(), "phantom id must not enter lru");

        // TempFileGuard removes file on error/drop unless disarmed
        let tmp_dir = std::env::temp_dir().join(format!("ridisc-guard-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp_dir);
        let p_drop = tmp_dir.join("should_delete.tmp");
        fs::write(&p_drop, b"temp").unwrap();
        {
            let _guard = TempFileGuard::new(p_drop.clone());
        }
        assert!(!p_drop.exists(), "TempFileGuard must delete temp file on drop");

        let p_keep = tmp_dir.join("should_keep.tmp");
        fs::write(&p_keep, b"temp").unwrap();
        {
            let mut guard = TempFileGuard::new(p_keep.clone());
            guard.disarm();
        }
        assert!(p_keep.exists(), "disarmed TempFileGuard must keep file");
        let _ = fs::remove_dir_all(&tmp_dir);

        // Concurrent eviction during ensure_* must clean up tmp_out / final_out and leave zero phantom LRU
        let bridge = NativeMediaBridge::start().expect("start media bridge");
        // Corrupt file causes ensure_decoded_png / ensure_transcoded_mp4 / ensure_video_thumb_jpeg / ensure_video_audio_wav to fail and clean up tmp_out
        bridge
            .stage_chunk("bad_media", "corrupt.bin", "application/octet-stream", false, true, b"NOT_MEDIA")
            .expect("stage bad media");
        assert!(ensure_decoded_png(&bridge.shared, "bad_media").is_err());
        assert!(!bridge.shared.temp_dir.join("bad_media.decode.tmp.png").exists());
        assert!(ensure_video_thumb_jpeg(&bridge.shared, "bad_media").is_err());
        assert!(!bridge.shared.temp_dir.join("bad_media.thumb.tmp.jpg").exists());
        assert!(ensure_video_audio_wav(&bridge.shared, "bad_media").is_err());
        assert!(!bridge.shared.temp_dir.join("bad_media.audio.tmp.wav").exists());
        assert!(ensure_transcoded_mp4(&bridge.shared, "bad_media").is_err());
        assert!(!bridge.shared.temp_dir.join("bad_media.transcode.tmp.mp4").exists());

        bridge.shutdown();
    }

    #[test]
    fn bug_r2_09_multichannel_downmix_and_write_error_propagation() {
        // 1. 6-channel PCM downmix to stereo: 10 frames of 6ch -> 10 frames of 2ch (40 bytes)
        let mut pcm_6ch = Vec::new();
        for _ in 0..10 {
            let frame: [i16; 6] = [10_000, -10_000, 4_000, 0, 2_000, -2_000];
            for s in frame {
                pcm_6ch.extend_from_slice(&s.to_le_bytes());
            }
        }
        let stereo = downmix_pcm_i16_to_stereo(&pcm_6ch, 6);
        assert_eq!(stereo.len(), 10 * 4);
        let l0 = i16::from_le_bytes([stereo[0], stereo[1]]);
        let r0 = i16::from_le_bytes([stereo[2], stereo[3]]);
        assert!(l0 > 13_000 && l0 < 15_000, "unexpected L downmix: {l0}");
        assert!(r0 < -7_000 && r0 > -10_000, "unexpected R downmix: {r0}");

        // Saturation test: max positive across FL+FC+BL must clamp cleanly to i16::MAX without wrap
        let sat_frame: [i16; 6] = [32_767, -32_768, 32_767, 0, 32_767, -32_768];
        let mut sat_bytes = Vec::new();
        for s in sat_frame {
            sat_bytes.extend_from_slice(&s.to_le_bytes());
        }
        let sat_out = downmix_pcm_i16_to_stereo(&sat_bytes, 6);
        assert_eq!(i16::from_le_bytes([sat_out[0], sat_out[1]]), i16::MAX);

        // 3ch downmix
        let frame_3ch: [i16; 3] = [1000, 2000, 1000];
        let mut bytes_3ch = Vec::new();
        for s in frame_3ch {
            bytes_3ch.extend_from_slice(&s.to_le_bytes());
        }
        assert_eq!(downmix_pcm_i16_to_stereo(&bytes_3ch, 3).len(), 4);

        // 2. Write error propagation in write_wav_pcm_bounded
        struct FailingWriter;
        impl Write for FailingWriter {
            fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::Other, "disk full"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut fw = FailingWriter;
        let mut written = 0u64;
        let err = write_wav_pcm_bounded(&mut fw, &[1, 2, 3, 4], &mut written, 1024, 4);
        assert!(err.is_err(), "write_all failure must propagate");
        assert_eq!(written, 0, "pcm_bytes must not advance on write error");

        // 3. Real Windows Media Foundation test: 6ch 48kHz 0.100s WAV -> 2ch 48kHz WAV with exact 0.100s data_size=19200
        #[cfg(windows)]
        {
            let tmp_dir = std::env::temp_dir().join(format!("ridisc-wav6ch-{}", std::process::id()));
            let _ = fs::create_dir_all(&tmp_dir);
            let make_pcm_wav = |path: &Path, channels: u16, sr: u32, num_frames: usize| {
                let block_align = channels * 2;
                let data_size = (num_frames * block_align as usize) as u32;
                let riff_size = data_size + 36;
                let byte_rate = sr * block_align as u32;
                let mut buf = Vec::with_capacity(44 + data_size as usize);
                buf.extend_from_slice(b"RIFF");
                buf.extend_from_slice(&riff_size.to_le_bytes());
                buf.extend_from_slice(b"WAVE");
                buf.extend_from_slice(b"fmt ");
                buf.extend_from_slice(&16u32.to_le_bytes());
                buf.extend_from_slice(&1u16.to_le_bytes());
                buf.extend_from_slice(&channels.to_le_bytes());
                buf.extend_from_slice(&sr.to_le_bytes());
                buf.extend_from_slice(&byte_rate.to_le_bytes());
                buf.extend_from_slice(&block_align.to_le_bytes());
                buf.extend_from_slice(&16u16.to_le_bytes());
                buf.extend_from_slice(b"data");
                buf.extend_from_slice(&data_size.to_le_bytes());
                for f in 0..num_frames {
                    let s = (((f as f32 * 0.05).sin()) * 8000.0) as i16;
                    for _ in 0..channels {
                        buf.extend_from_slice(&s.to_le_bytes());
                    }
                }
                fs::write(path, &buf).unwrap();
            };

            let src_6ch = tmp_dir.join("in_6ch.wav");
            let dst_6ch = tmp_dir.join("out_6ch.wav");
            make_pcm_wav(&src_6ch, 6, 48_000, 4_800); // exact 0.100s
            extract_video_audio_wav(&src_6ch, &dst_6ch).expect("extract 6ch wav");
            let out_bytes = fs::read(&dst_6ch).unwrap();
            assert!(out_bytes.len() > 44);
            let out_ch = u16::from_le_bytes([out_bytes[22], out_bytes[23]]);
            let out_sr = u32::from_le_bytes([out_bytes[24], out_bytes[25], out_bytes[26], out_bytes[27]]);
            let out_data_sz = u32::from_le_bytes([out_bytes[40], out_bytes[41], out_bytes[42], out_bytes[43]]);
            assert_eq!(out_ch, 2, "6ch must downmix to 2ch stereo");
            assert_eq!(out_sr, 48_000);
            assert_eq!(out_data_sz, 19_200, "0.100s @ 48kHz stereo 16-bit must be 19200 bytes");

            // 1ch mono preserved as 1ch
            let src_1ch = tmp_dir.join("in_1ch.wav");
            let dst_1ch = tmp_dir.join("out_1ch.wav");
            make_pcm_wav(&src_1ch, 1, 48_000, 4_800);
            extract_video_audio_wav(&src_1ch, &dst_1ch).expect("extract 1ch wav");
            let b1 = fs::read(&dst_1ch).unwrap();
            assert_eq!(u16::from_le_bytes([b1[22], b1[23]]), 1);
            assert_eq!(u32::from_le_bytes([b1[40], b1[41], b1[42], b1[43]]), 9_600);

            // 2ch stereo preserved as 2ch
            let src_2ch = tmp_dir.join("in_2ch.wav");
            let dst_2ch = tmp_dir.join("out_2ch.wav");
            make_pcm_wav(&src_2ch, 2, 48_000, 4_800);
            extract_video_audio_wav(&src_2ch, &dst_2ch).expect("extract 2ch wav");
            let b2 = fs::read(&dst_2ch).unwrap();
            assert_eq!(u16::from_le_bytes([b2[22], b2[23]]), 2);
            assert_eq!(u32::from_le_bytes([b2[40], b2[41], b2[42], b2[43]]), 19_200);

            let _ = fs::remove_dir_all(&tmp_dir);
        }
    }

    #[test]
    fn bug_rs_01_and_04_positive_ext_allowlist_path_containment_and_bgr24_wic_jpeg() {
        // BUG-RS-01: Unknown / scriptable Windows extensions MUST normalize to "bin" (positive allowlist)
        for bad in [
            "exploit.hta",
            "payload.jar",
            "dropper.jse",
            "script.wsf",
            "script.wsh",
            "evil.pif",
            "keys.reg",
            "shortcut.url",
            "panel.cpl",
            "help.chm",
            "macro.docm",
            "xss.svg",
            "index.html",
            "run.exe",
        ] {
            assert_eq!(sanitize_media_ext(bad), "bin", "must neutralize {bad}");
        }
        for good in ["clip.mp4", "photo.PNG", "meme.opus", "audio.WAV", "pic.webp", "cam.heic"] {
            assert_ne!(sanitize_media_ext(good), "bin", "must allow {good}");
        }

        // BUG-RS-01: validate_external_open_path enforces canonical root containment + safe extension
        let tmp_dir = std::env::temp_dir().join(format!("ridisc-ext-guard-{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp_dir);
        let safe_mp4 = tmp_dir.join("ok.mp4");
        let unsafe_bin = tmp_dir.join("blocked.bin");
        let unsafe_hta = tmp_dir.join("blocked.hta");
        fs::write(&safe_mp4, b"mp4").unwrap();
        fs::write(&unsafe_bin, b"bin").unwrap();
        fs::write(&unsafe_hta, b"hta").unwrap();

        assert!(validate_external_open_path(&tmp_dir, &safe_mp4).is_ok());
        assert!(validate_external_open_path(&tmp_dir, &unsafe_bin).is_err());
        assert!(validate_external_open_path(&tmp_dir, &unsafe_hta).is_err());
        let _ = fs::remove_dir_all(&tmp_dir);

        // BUG-RS-04: bgra_to_bgr24 strips alpha cleanly and preserves BGR channel order (3 bytes/px)
        let bgra: Vec<u8> = vec![
            10, 20, 30, 255, // px0
            40, 50, 60, 128, // px1
            70, 80, 90, 0,   // px2
            100, 110, 120, 255, // px3
        ];
        let bgr = bgra_to_bgr24(&bgra, 2, 2).expect("bgra_to_bgr24");
        assert_eq!(bgr, vec![10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]);
        assert!(bgra_to_bgr24(&bgra[..12], 2, 2).is_err());

        // Real Windows WIC JPEG encode smoke test: must produce valid SOI (FF D8) .. EOI (FF D9) JPEG
        #[cfg(windows)]
        unsafe {
            use windows::Win32::Graphics::Imaging::{CLSID_WICImagingFactory, IWICImagingFactory};
            use windows::Win32::System::Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED,
            };
            let com_hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if let Ok(factory) =
                CoCreateInstance::<_, IWICImagingFactory>(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
            {
                let mut frame = vec![0u8; 16 * 16 * 4];
                for px in frame.chunks_exact_mut(4) {
                    px[0] = 32;  // B
                    px[1] = 180; // G
                    px[2] = 64;  // R
                    px[3] = 255; // A
                }
                let jpg = encode_bgra_to_jpeg_bytes(&factory, &frame, 16, 16)
                    .expect("WIC 24bppBGR JPEG encode must succeed");
                assert!(jpg.len() > 64);
                assert_eq!(&jpg[0..2], &[0xFF, 0xD8], "JPEG must start with SOI");
                assert_eq!(&jpg[jpg.len() - 2..], &[0xFF, 0xD9], "JPEG must end with EOI");
            }
            if com_hr.is_ok() {
                CoUninitialize();
            }
        }
    }

    #[test]
    fn rs_11_and_upgrade_3_odd_and_downscale_bgra_to_nv12_plus_split_cache_locks() {
        // Upgrade 3: Holding transcode_lock must NOT block thumb_lock, audio_lock, or image_lock!
        let entry = MediaCacheEntry {
            original_path: PathBuf::from("sample.mp4"),
            original_size: 1024,
            serve_mime: "video/mp4".into(),
            transcoded_path: None,
            transcoded_size: 0,
            decoded_image_path: None,
            decoded_image_size: 0,
            thumb_path: None,
            thumb_size: 0,
            audio_wav_path: None,
            audio_wav_size: 0,
            transcode_lock: Arc::new(Mutex::new(())),
            image_lock: Arc::new(Mutex::new(())),
            thumb_lock: Arc::new(Mutex::new(())),
            audio_lock: Arc::new(Mutex::new(())),
        };
        let _transcode_guard = entry.transcode_lock.lock().unwrap();
        assert!(entry.thumb_lock.try_lock().is_ok());
        assert!(entry.audio_lock.try_lock().is_ok());
        assert!(entry.image_lock.try_lock().is_ok());

        // RS-11: Odd-dimension crop (19x13 -> 18x12) and downscale (400x300 -> 320x240) both top-down and bottom-up
        #[cfg(windows)]
        {
            // Odd source 19x13 -> even NV12 18x12 (pure green BGRA = [0, 255, 0, 255])
            let src_odd = vec![0u8, 255, 0, 255].repeat(19 * 13);
            let mut dst_odd = vec![0u8; 18 * 12 * 3 / 2];
            bgra_rgb32_to_nv12(&src_odd, (19 * 4) as isize, 19, 13, 18, 12, &mut dst_odd);
            // Green BT.601 Y ~= 145, U ~= 54, V ~= 34
            assert!(dst_odd[0] >= 135 && dst_odd[0] <= 155, "unexpected Y={}", dst_odd[0]);
            let uv_off = 18 * 12;
            assert!(dst_odd[uv_off] < 70, "unexpected U={}", dst_odd[uv_off]);
            assert!(dst_odd[uv_off + 1] < 50, "unexpected V={}", dst_odd[uv_off + 1]);

            // Downscale 400x300 -> 320x240 with negative (bottom-up) stride without panic/OOB
            let src_big = vec![255u8, 0, 0, 255].repeat(400 * 300); // pure blue
            let mut dst_big = vec![0u8; 320 * 240 * 3 / 2];
            bgra_rgb32_to_nv12(
                &src_big,
                -((400 * 4) as isize),
                400,
                300,
                320,
                240,
                &mut dst_big,
            );
            // Blue BT.601 Y ~= 41, U ~= 240
            assert!(dst_big[0] >= 35 && dst_big[0] <= 50, "unexpected blue Y={}", dst_big[0]);
            assert!(dst_big[320 * 240] >= 225, "unexpected blue U={}", dst_big[320 * 240]);

            // M3: MF_MT_DEFAULT_STRIDE == 0 falls back safely to tight stride (src_w * 4) instead of all-zero green!
            let src_zero_stride = vec![255u8, 255, 255, 255].repeat(16 * 16); // pure white
            let mut dst_zero_stride = vec![0u8; 16 * 16 * 3 / 2];
            bgra_rgb32_to_nv12(&src_zero_stride, 0, 16, 16, 16, 16, &mut dst_zero_stride);
            assert!(
                dst_zero_stride[0] >= 230,
                "stride=0 must still convert white pixel (Y~=235), got Y={}",
                dst_zero_stride[0]
            );
        }
    }
}
