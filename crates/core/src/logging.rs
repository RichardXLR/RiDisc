// Rotating structured JSON file logging in %LOCALAPPDATA%\RiDisc\logs
// NEVER logs private keys, DPAPI blobs, passwords, or message plaintext.

use crate::CoreError;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::EnvFilter;

const MAX_LOG_FILE_BYTES: u64 = 5 * 1024 * 1024; // 5 MiB per rotated log
const MAX_ROTATED_FILES: usize = 5;

#[derive(Clone)]
struct RotatingFileWriter {
    inner: Arc<Mutex<RotatingInner>>,
}

struct RotatingInner {
    log_dir: PathBuf,
    prefix: String,
    current_path: PathBuf,
    file: File,
    bytes_written: u64,
}

impl RotatingInner {
    fn open(log_dir: PathBuf, prefix: String) -> std::io::Result<Self> {
        fs::create_dir_all(&log_dir)?;
        let current_path = log_dir.join(format!("{prefix}.jsonl"));
        let bytes_written = fs::metadata(&current_path).map(|m| m.len()).unwrap_or(0);
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&current_path)?;
        Ok(Self {
            log_dir,
            prefix,
            current_path,
            file,
            bytes_written,
        })
    }

    fn rotate_if_needed(&mut self, incoming: usize) -> std::io::Result<()> {
        if self.bytes_written + incoming as u64 <= MAX_LOG_FILE_BYTES {
            return Ok(());
        }
        let _ = self.file.flush();
        for i in (1..MAX_ROTATED_FILES).rev() {
            let from = self.log_dir.join(format!("{}.{}.jsonl", self.prefix, i));
            let to = self.log_dir.join(format!("{}.{}.jsonl", self.prefix, i + 1));
            if from.exists() {
                let _ = fs::rename(&from, &to);
            }
        }
        let first_backup = self.log_dir.join(format!("{}.1.jsonl", self.prefix));
        if self.current_path.exists() {
            let _ = fs::rename(&self.current_path, &first_backup);
        }
        self.file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.current_path)?;
        self.bytes_written = 0;
        Ok(())
    }
}

struct LockedWriter(Arc<Mutex<RotatingInner>>);

impl Write for LockedWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let mut guard = self
            .0
            .lock()
            .map_err(|_| std::io::Error::other("log mutex poisoned"))?;
        guard.rotate_if_needed(buf.len())?;
        let n = guard.file.write(buf)?;
        guard.bytes_written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        let mut guard = self
            .0
            .lock()
            .map_err(|_| std::io::Error::other("log mutex poisoned"))?;
        guard.file.flush()
    }
}

impl<'a> MakeWriter<'a> for RotatingFileWriter {
    type Writer = LockedWriter;

    fn make_writer(&'a self) -> Self::Writer {
        LockedWriter(Arc::clone(&self.inner))
    }
}

pub fn default_data_dir(profile: Option<&str>) -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .unwrap_or_else(std::env::temp_dir)
        .join("RiDisc");

    match profile.map(str::trim).filter(|s| !s.is_empty()) {
        Some(p) => {
            let safe: String = p
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .take(32)
                .collect();
            if safe.is_empty() {
                base
            } else {
                base.join("profiles").join(safe)
            }
        }
        None => base,
    }
}

pub fn init_structured_logging(data_dir: &Path) -> Result<PathBuf, CoreError> {
    let log_dir = data_dir.join("logs");
    let inner = RotatingInner::open(log_dir.clone(), "ridisc".to_string())?;
    let writer = RotatingFileWriter {
        inner: Arc::new(Mutex::new(inner)),
    };

    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,libp2p=warn,ridisc_core=info,ridisc_network=info"));

    let _ = tracing_subscriber::fmt()
        .json()
        .with_env_filter(filter)
        .with_writer(writer)
        .with_target(true)
        .with_current_span(false)
        .try_init();

    Ok(log_dir)
}
