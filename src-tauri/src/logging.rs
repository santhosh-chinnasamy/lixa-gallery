use chrono::Local;
use log::{Level, LevelFilter, Log, Metadata, Record, SetLoggerError};
use std::collections::VecDeque;
use std::fs::{create_dir_all, read_dir, remove_file, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, TryLockError};

/// Maximum total memory in bytes the log ring buffer can consume (2 MB default).
pub const DEFAULT_MAX_BUFFER_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of log entries kept in the buffer.
pub const DEFAULT_MAX_ENTRIES: usize = 2000;

/// Maximum byte length for a single log message before truncation.
pub const MAX_MESSAGE_BYTES: usize = 2048;

/// On-demand dump filename (not used for crash reports).
pub const SESSION_LOG_FILENAME: &str = "Lixa Gallery.log";

/// Delete legacy/rotated log files larger than this at startup (5 MB).
pub const MAX_ON_DISK_LOG_BYTES: u64 = 5 * 1024 * 1024;

/// Keep this many timestamped crash dumps.
pub const MAX_CRASH_LOGS: usize = 5;

const APP_IDENTIFIER: &str = "com.lixa-gallery.app";

pub struct LogRingBuffer {
    entries: VecDeque<String>,
    current_bytes: usize,
    max_bytes: usize,
    max_entries: usize,
}

impl LogRingBuffer {
    pub fn new(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            entries: VecDeque::with_capacity(max_entries.min(1024)),
            current_bytes: 0,
            max_bytes,
            max_entries,
        }
    }

    pub fn push(&mut self, line: String) {
        // Account for the trailing newline written when flushing to disk.
        let needed = line.len().saturating_add(1);

        while !self.entries.is_empty()
            && (self.current_bytes + needed > self.max_bytes
                || self.entries.len() >= self.max_entries)
        {
            if let Some(old) = self.entries.pop_front() {
                self.current_bytes = self
                    .current_bytes
                    .saturating_sub(old.len().saturating_add(1));
            }
        }

        self.current_bytes = self.current_bytes.saturating_add(needed);
        self.entries.push_back(line);
    }

    pub fn snapshot(&self) -> Vec<String> {
        self.entries.iter().cloned().collect()
    }

    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    pub fn byte_size(&self) -> usize {
        self.current_bytes
    }
}

fn write_log_file(path: &Path, entries: &[String], extra: Option<&str>) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        create_dir_all(parent)?;
    }

    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)?;

    for entry in entries {
        file.write_all(entry.as_bytes())?;
        file.write_all(b"\n")?;
    }
    if let Some(extra) = extra {
        file.write_all(extra.as_bytes())?;
    }
    file.flush()?;
    Ok(())
}

fn truncate_message(mut msg: String) -> String {
    if msg.len() <= MAX_MESSAGE_BYTES {
        return msg;
    }

    let mut cut = MAX_MESSAGE_BYTES;
    while cut > 0 && !msg.is_char_boundary(cut) {
        cut -= 1;
    }
    msg.truncate(cut);
    msg.push_str("... [TRUNCATED]");
    msg
}

fn snapshot_buffer(buffer: &Arc<Mutex<LogRingBuffer>>) -> Vec<String> {
    match buffer.try_lock() {
        Ok(guard) => guard.snapshot(),
        Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner().snapshot(),
        Err(TryLockError::WouldBlock) => Vec::new(),
    }
}

/// Replace `home_dir` with `~` and redact other obvious absolute file paths
/// (for example `/home/bob/...`, `/Users/bob/...`, or `C:\Users\bob\...`)
/// as `<path>`.
///
/// Relative paths and ordinary log text — timestamps, error codes, ratios —
/// are left unchanged. Callers that must not include paths should always run
/// log lines through this helper; only an explicit user choice to include
/// paths should skip it.
pub fn scrub_paths(text: &str, home_dir: Option<&str>) -> String {
    let without_home = match home_dir {
        Some(home) => replace_home_dir(text, home),
        None => text.to_string(),
    };
    redact_absolute_paths(&without_home)
}

/// Redact media-server session tokens in `/m/<token>/...` paths.
///
/// A token is 32 or more ASCII hex characters terminated by `/`, end of string,
/// or a non-alphanumeric delimiter. Shorter or ordinary paths are left as-is.
pub fn scrub_media_tokens(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut result = String::with_capacity(text.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i..].starts_with(b"/m/") {
            let hex_start = i + 3;
            let mut j = hex_start;
            while j < bytes.len() && bytes[j].is_ascii_hexdigit() {
                j += 1;
            }
            let hex_len = j - hex_start;
            let boundary = match text[j..].chars().next() {
                None => true,
                Some(c) => c == '/' || !c.is_alphanumeric(),
            };
            if hex_len >= 32 && boundary {
                result.push_str("/m/<token>");
                i = j;
                continue;
            }
            result.push_str("/m/");
            i = hex_start;
            continue;
        }

        let ch = text[i..].chars().next().expect("valid utf-8 boundary");
        result.push(ch);
        i += ch.len_utf8();
    }

    result
}

fn replace_home_dir(text: &str, home: &str) -> String {
    // A trailing separator would otherwise hide the separator that follows
    // the home directory in the text (for example `/home/alice/`).
    let home = home.trim_end_matches(['/', '\\']);
    if home.len() <= 1 {
        return text.to_string();
    }

    // Windows drive paths are case-insensitive; POSIX paths are not.
    let case_insensitive = home.contains('\\') || home.get(1..2) == Some(":");

    let mut result = String::with_capacity(text.len());
    let mut idx = 0;
    while idx < text.len() {
        let rest = &text[idx..];
        let matches = rest.len() >= home.len()
            && rest.is_char_boundary(home.len())
            && if case_insensitive {
                rest[..home.len()].eq_ignore_ascii_case(home)
            } else {
                rest.starts_with(home)
            };

        if matches {
            let after_idx = idx + home.len();
            let after = text[after_idx..].chars().next();
            // Do not shrink `/home/alice2/...` to `~2/...`: the home
            // directory must end at a separator or other non-path character.
            let boundary_after = match after {
                None => true,
                Some(c) => !c.is_alphanumeric() && !matches!(c, '_' | '-' | '.'),
            };
            if boundary_after {
                result.push('~');
                idx = after_idx;
                continue;
            }
        }

        let ch = rest.chars().next().unwrap();
        result.push(ch);
        idx += ch.len_utf8();
    }
    result
}

fn is_path_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '\\' | '%' | '~' | '@' | '+')
}

fn is_path_boundary(c: Option<char>) -> bool {
    match c {
        None => true,
        Some(c) => {
            c.is_whitespace()
                || matches!(
                    c,
                    '"' | '\'' | '=' | '(' | '[' | '{' | ',' | ':' | ';' | '`' | '>'
                )
        }
    }
}

fn redact_absolute_paths(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut result = String::with_capacity(text.len());
    let mut i = 0;

    while i < chars.len() {
        let prev = if i == 0 { None } else { Some(chars[i - 1]) };
        let boundary = is_path_boundary(prev);

        // Windows drive path: `C:\Users\bob\file.jpg` or `C:/Users/bob/file.jpg`.
        if boundary
            && chars[i].is_ascii_alphabetic()
            && i + 2 < chars.len()
            && chars[i + 1] == ':'
            && (chars[i + 2] == '\\' || chars[i + 2] == '/')
        {
            let start = i;
            i += 2;
            while i < chars.len() && is_path_char(chars[i]) {
                i += 1;
            }
            let token: String = chars[start..i].iter().collect();
            if token[2..].chars().any(|c| c.is_alphanumeric()) {
                result.push_str("<path>");
            } else {
                result.push_str(&token);
            }
            continue;
        }

        // UNC path: `\\server\share\file.jpg`.
        if boundary && chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == '\\' {
            let start = i;
            while i < chars.len() && is_path_char(chars[i]) {
                i += 1;
            }
            let token: String = chars[start..i].iter().collect();
            let segments = token
                .split(['\\', '/'])
                .filter(|segment| !segment.is_empty())
                .count();
            if segments >= 2 {
                result.push_str("<path>");
            } else {
                result.push_str(&token);
            }
            continue;
        }

        // POSIX absolute path with at least two segments, e.g.
        // `/home/bob/file.jpg`, `/Users/bob/file.jpg`, `/tmp/file.log`.
        // Requiring a boundary and two segments preserves dates
        // (`2026/12/26`), ratios (`1/2`), `and/or`, and URLs (`https://...`).
        if boundary && chars[i] == '/' && !(i + 1 < chars.len() && chars[i + 1] == '/') {
            let start = i;
            while i < chars.len() && is_path_char(chars[i]) {
                i += 1;
            }
            let token: String = chars[start..i].iter().collect();
            let segments = token
                .split('/')
                .filter(|segment| !segment.is_empty())
                .count();
            if segments >= 2 {
                result.push_str("<path>");
            } else {
                result.push_str(&token);
            }
            continue;
        }

        result.push(chars[i]);
        i += 1;
    }
    result
}

pub struct FlightRecorderLogger {
    ring_buffer: Arc<Mutex<LogRingBuffer>>,
    stdout_enabled: bool,
}

impl FlightRecorderLogger {
    pub fn new(ring_buffer: Arc<Mutex<LogRingBuffer>>, stdout_enabled: bool) -> Self {
        Self {
            ring_buffer,
            stdout_enabled,
        }
    }
}

impl Log for FlightRecorderLogger {
    fn enabled(&self, metadata: &Metadata) -> bool {
        // Suppress verbose internal sqlx query logs above info
        if metadata.target().starts_with("sqlx::query") && metadata.level() > Level::Info {
            return false;
        }
        metadata.level() <= Level::Info
    }

    fn log(&self, record: &Record) {
        if !self.enabled(record.metadata()) {
            return;
        }

        let now = Local::now().format("[%Y-%m-%d][%H:%M:%S%.3f]").to_string();
        let msg = truncate_message(record.args().to_string());
        let formatted = format!("{}[{}][{}] {}", now, record.level(), record.target(), msg);

        if self.stdout_enabled {
            println!("{formatted}");
        }

        match self.ring_buffer.lock() {
            Ok(mut buffer) => buffer.push(formatted),
            Err(poisoned) => poisoned.into_inner().push(formatted),
        }
    }

    fn flush(&self) {}
}

static RECORDER: OnceLock<Arc<Mutex<LogRingBuffer>>> = OnceLock::new();
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init_flight_recorder() -> Result<Arc<Mutex<LogRingBuffer>>, SetLoggerError> {
    let stdout_enabled = cfg!(debug_assertions) || std::env::var("LIXA_LOG_STDOUT").is_ok();
    let ring_buffer = Arc::new(Mutex::new(LogRingBuffer::new(
        DEFAULT_MAX_BUFFER_BYTES,
        DEFAULT_MAX_ENTRIES,
    )));

    let logger = FlightRecorderLogger::new(ring_buffer.clone(), stdout_enabled);
    log::set_boxed_logger(Box::new(logger))?;
    log::set_max_level(LevelFilter::Info);

    let _ = RECORDER.set(ring_buffer.clone());
    Ok(ring_buffer)
}

pub fn set_log_dir(path: PathBuf) {
    cleanup_oversized_logs(&path, MAX_ON_DISK_LOG_BYTES);
    let _ = LOG_DIR.set(path);
}

pub fn get_log_dir() -> Option<&'static PathBuf> {
    LOG_DIR.get()
}

pub fn get_ring_buffer() -> Option<Arc<Mutex<LogRingBuffer>>> {
    RECORDER.get().cloned()
}

/// Return the most recent `max_lines` lines from the in-memory ring buffer.
///
/// When `scrub` is true each line is passed through [`scrub_paths`] with the
/// given `home_dir`; when false paths are returned as logged. Media-server
/// session tokens are always scrubbed, regardless of `scrub`.
pub fn recent_log_lines(max_lines: usize, scrub: bool, home_dir: Option<&str>) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let Some(buffer) = get_ring_buffer() else {
        return Vec::new();
    };
    recent_log_lines_from(&buffer, max_lines, scrub, home_dir)
}

fn recent_log_lines_from(
    buffer: &Arc<Mutex<LogRingBuffer>>,
    max_lines: usize,
    scrub: bool,
    home_dir: Option<&str>,
) -> Vec<String> {
    if max_lines == 0 {
        return Vec::new();
    }
    let entries = snapshot_buffer(buffer);
    let start = entries.len().saturating_sub(max_lines);
    let tail = &entries[start..];
    if scrub {
        tail.iter()
            .map(|line| scrub_media_tokens(&scrub_paths(line, home_dir)))
            .collect()
    } else {
        tail.iter().map(|line| scrub_media_tokens(line)).collect()
    }
}

/// Platform log dir matching Tauri's `app_log_dir` conventions.
pub fn default_log_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir().map(|d| d.join("Library/Logs").join(APP_IDENTIFIER))
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Linux: ~/.local/share/<id>/logs; Windows: LocalAppData/<id>/logs
        dirs::data_local_dir().map(|d| d.join(APP_IDENTIFIER).join("logs"))
    }
}

/// Remove oversized `*.log` files left by the previous unbounded logger.
pub fn cleanup_oversized_logs(dir: &Path, max_bytes: u64) {
    let Ok(entries) = read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let is_log = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("log"));
        if !is_log {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.len() > max_bytes {
                let _ = remove_file(&path);
            }
        }
    }
}

fn prune_crash_logs(dir: &Path, keep: usize) {
    let Ok(entries) = read_dir(dir) else {
        return;
    };

    let mut crashes: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !(name.starts_with("crash-") && name.ends_with(".log")) {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            Some((modified, path))
        })
        .collect();

    crashes.sort_by_key(|a| a.0);
    let excess = crashes.len().saturating_sub(keep);
    for (_, path) in crashes.into_iter().take(excess) {
        let _ = remove_file(path);
    }
}

/// Flush the in-memory buffer to the on-demand session log (overwrites that file only).
pub fn flush_session_log(path: &Path) -> std::io::Result<()> {
    let entries = get_ring_buffer()
        .map(|buffer| snapshot_buffer(&buffer))
        .unwrap_or_default();
    write_log_file(path, &entries, None)
}

/// Write ring-buffer + panic info to a dedicated crash file; never touches the session log.
pub fn dump_crash(crash_info: &str) {
    let dir = get_log_dir().cloned().or_else(default_log_dir);
    let Some(dir) = dir else {
        return;
    };

    let entries = get_ring_buffer()
        .map(|buffer| snapshot_buffer(&buffer))
        .unwrap_or_default();

    write_crash_dump(&dir, &entries, crash_info);
}

fn write_crash_dump(dir: &Path, entries: &[String], crash_info: &str) {
    let stamp = Local::now().format("%Y%m%d-%H%M%S-%3f");
    let log_file = dir.join(format!("crash-{stamp}.log"));
    let _ = write_log_file(&log_file, entries, Some(crash_info));
    prune_crash_logs(dir, MAX_CRASH_LOGS);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::thread;
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn test_ring_buffer_eviction_by_count() {
        let mut buf = LogRingBuffer::new(10_000, 3);
        buf.push("line 1".to_string());
        buf.push("line 2".to_string());
        buf.push("line 3".to_string());
        assert_eq!(buf.entry_count(), 3);

        buf.push("line 4".to_string());
        assert_eq!(buf.entry_count(), 3);
        assert_eq!(buf.entries[0], "line 2");
        assert_eq!(buf.entries[2], "line 4");
    }

    #[test]
    fn test_ring_buffer_eviction_by_bytes() {
        // max 25 bytes including trailing newlines counted in current_bytes.
        let mut buf = LogRingBuffer::new(25, 100);
        buf.push("123456789".to_string()); // 10 bytes
        buf.push("abcdefghi".to_string()); // 10 bytes
        assert_eq!(buf.entry_count(), 2);
        assert!(buf.byte_size() <= 25);

        buf.push("ABCDEFGHI".to_string());
        assert_eq!(buf.entry_count(), 2);
        assert!(buf.byte_size() <= 25);
        assert_eq!(buf.entries[0], "abcdefghi");
        assert_eq!(buf.entries[1], "ABCDEFGHI");
    }

    #[test]
    fn test_flush_session_log_writes_snapshot() {
        let dir = tempdir().unwrap();
        let log_file = dir.path().join("test.log");

        let mut buf = LogRingBuffer::new(10_000, 10);
        buf.push("entry alpha".to_string());
        buf.push("entry beta".to_string());

        write_log_file(&log_file, &buf.snapshot(), None).unwrap();
        let content = fs::read_to_string(&log_file).unwrap();
        assert_eq!(content, "entry alpha\nentry beta\n");
    }

    #[test]
    fn test_truncate_message_utf8_safe() {
        // Tamil அ is 3 bytes; force a cut that would land mid-character at 2048.
        let msg = "அ".repeat(800);
        assert!(msg.len() > MAX_MESSAGE_BYTES);
        assert!(!msg.is_char_boundary(MAX_MESSAGE_BYTES));

        let truncated = truncate_message(msg);
        assert!(truncated.ends_with("... [TRUNCATED]"));
        assert!(truncated.is_char_boundary(truncated.len()));
        // Must not panic when used as a normal String.
        let _ = truncated.to_string();
    }

    #[test]
    fn test_cleanup_oversized_logs() {
        let dir = tempdir().unwrap();
        let small = dir.path().join("small.log");
        let large = dir.path().join("large.log");
        fs::write(&small, vec![b'x'; 10]).unwrap();
        fs::write(&large, vec![b'y'; 100]).unwrap();

        cleanup_oversized_logs(dir.path(), 50);

        assert!(small.exists());
        assert!(!large.exists());
    }

    #[test]
    fn test_prune_crash_logs_keeps_newest() {
        let dir = tempdir().unwrap();
        for i in 0..7 {
            let path = dir.path().join(format!("crash-2026010{i}-000000-000.log"));
            fs::write(&path, format!("crash {i}")).unwrap();
            // Ensure distinct mtimes for stable ordering.
            thread::sleep(Duration::from_millis(5));
        }
        // Non-crash log should be ignored.
        fs::write(dir.path().join("Lixa Gallery.log"), "session").unwrap();

        prune_crash_logs(dir.path(), 5);

        let mut remaining: Vec<_> = read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        remaining.sort();
        assert!(remaining.iter().any(|n| n == "Lixa Gallery.log"));
        let crashes: Vec<_> = remaining
            .into_iter()
            .filter(|n| n.starts_with("crash-"))
            .collect();
        assert_eq!(crashes.len(), 5);
    }

    #[test]
    fn test_write_crash_dump_uses_separate_file() {
        let dir = tempdir().unwrap();
        let session = dir.path().join(SESSION_LOG_FILENAME);
        fs::write(&session, "previous session").unwrap();

        write_crash_dump(dir.path(), &["action 1".to_string()], "CRASH DETAIL");

        // Session log must remain untouched.
        assert_eq!(fs::read_to_string(&session).unwrap(), "previous session");

        let crashes: Vec<_> = read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("crash-"))
            })
            .collect();
        assert_eq!(crashes.len(), 1);
        let content = fs::read_to_string(&crashes[0]).unwrap();
        assert!(content.contains("action 1"));
        assert!(content.contains("CRASH DETAIL"));
    }

    #[test]
    fn test_snapshot_recovers_poisoned_lock() {
        let buffer = Arc::new(Mutex::new(LogRingBuffer::new(10_000, 10)));
        buffer.lock().unwrap().push("before poison".to_string());

        // Poison the mutex intentionally.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = buffer.lock().unwrap();
            panic!("poison");
        }));

        let snap = snapshot_buffer(&buffer);
        assert_eq!(snap, vec!["before poison".to_string()]);
    }

    #[test]
    fn test_scrub_paths_posix_home() {
        let text = "failed to open /home/alice/Pictures/DSC04630.JPG: permission denied";
        assert_eq!(
            scrub_paths(text, Some("/home/alice")),
            "failed to open ~/Pictures/DSC04630.JPG: permission denied"
        );
        // A trailing separator on the home directory makes no difference.
        assert_eq!(
            scrub_paths(text, Some("/home/alice/")),
            "failed to open ~/Pictures/DSC04630.JPG: permission denied"
        );
        // `/home/alice2` is a different home, so it is redacted whole.
        assert_eq!(
            scrub_paths("/home/alice2/Pictures/a.jpg", Some("/home/alice")),
            "<path>"
        );
    }

    #[test]
    fn test_scrub_paths_posix_absolute_paths_without_home() {
        assert_eq!(
            scrub_paths("opened /home/bob/Pictures/a.jpg", None),
            "opened <path>"
        );
        assert_eq!(
            scrub_paths("opened /Users/bob/Pictures/a.jpg", None),
            "opened <path>"
        );
        assert_eq!(scrub_paths("opened /tmp/a.log", None), "opened <path>");
        // Another user's file under my home argument is still redacted.
        assert_eq!(
            scrub_paths("opened /home/bob/Pictures/a.jpg", Some("/home/alice")),
            "opened <path>"
        );
    }

    #[test]
    fn test_scrub_paths_windows_paths() {
        assert_eq!(
            scrub_paths(
                r"failed C:\Users\alice\Pictures\a.jpg code 5",
                Some(r"C:\Users\alice"),
            ),
            r"failed ~\Pictures\a.jpg code 5"
        );
        assert_eq!(
            scrub_paths(r"failed C:\Users\bob\Pictures\a.jpg", None),
            "failed <path>"
        );
        assert_eq!(
            scrub_paths("failed C:/Users/bob/Pictures/a.jpg", None),
            "failed <path>"
        );
        assert_eq!(
            scrub_paths(
                r"failed C:\Users\bob\Pictures\a.jpg",
                Some(r"C:\Users\alice")
            ),
            "failed <path>"
        );
    }

    #[test]
    fn test_scrub_paths_preserves_non_path_log_text() {
        let text = "[2026-12-26][10:00:00.123][INFO][lixa_gallery] \
                    failed code=0x80070005 date=2026/12/26 ratio=1/2 and/or retry";
        assert_eq!(scrub_paths(text, Some("/home/alice")), text);
        assert_eq!(scrub_paths(text, None), text);
        // Relative paths are not absolute and stay as they are.
        assert_eq!(
            scrub_paths("opened Pictures/a.jpg", Some("/home/alice")),
            "opened Pictures/a.jpg"
        );
    }

    #[test]
    fn test_recent_log_lines_zero_is_empty() {
        assert!(recent_log_lines(0, true, Some("/home/alice")).is_empty());
        assert!(recent_log_lines(0, false, None).is_empty());
    }

    #[test]
    fn test_scrub_media_tokens_redacts_tokens() {
        let token = "a1".repeat(32);
        assert_eq!(
            scrub_media_tokens(&format!("GET /m/{token}/asset?p=x")),
            "GET /m/<token>/asset?p=x"
        );
        assert_eq!(
            scrub_media_tokens(&format!("tail /m/{token}")),
            "tail /m/<token>"
        );
        let upper = "AB".repeat(32);
        assert_eq!(
            scrub_media_tokens(&format!("/m/{upper}/thumb")),
            "/m/<token>/thumb"
        );
        // Exactly 32 hex chars is a token too.
        let min_token = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            scrub_media_tokens(&format!("/m/{min_token}/preview")),
            "/m/<token>/preview"
        );
        assert_eq!(scrub_media_tokens("/m/abc/foo"), "/m/abc/foo");
        assert_eq!(scrub_media_tokens("/m/123/foo"), "/m/123/foo");
        assert_eq!(scrub_media_tokens("/m/abc"), "/m/abc");
    }

    #[test]
    fn test_recent_log_lines_always_scrubs_media_tokens() {
        let token = "deadbeef".repeat(8);
        let buffer = Arc::new(Mutex::new(LogRingBuffer::new(100_000, 100)));
        buffer
            .lock()
            .unwrap()
            .push(format!("request /m/{token}/asset?p=x"));

        let lines = recent_log_lines_from(&buffer, 10, false, None);
        assert!(lines.iter().any(|line| line.contains("/m/<token>/asset")));
        assert!(lines.iter().all(|line| !line.contains(&token)));
    }
}
