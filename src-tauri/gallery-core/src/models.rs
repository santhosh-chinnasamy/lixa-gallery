use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Error, Debug)]
pub enum GalleryError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Source unavailable ({path}): {reason}")]
    SourceUnavailable { path: String, reason: String },
    #[error("Database error: {0}")]
    Db(String),
    #[error("Invalid path: {0}")]
    InvalidPath(String),
    #[error("Invalid input: {0}")]
    InvalidInput(String),
    #[error("Image processing error: {0}")]
    Image(String),
    #[error("cancelled")]
    Cancelled,
    #[error("Unknown error: {0}")]
    Unknown(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum LoadingMode {
    Sync,
    Lazy,
}

pub type Result<T> = std::result::Result<T, GalleryError>;

/// Structured description of an unavailable external source (SD card, USB
/// drive, or NAS share) for callers that need to surface a reconnect prompt.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SourceUnavailableInfo {
    pub path: String,
    pub reason: String,
}

/// True when the I/O error indicates the source itself disconnected or is
/// unreachable (as opposed to a single missing or unreadable file).
///
/// `NotFound` is included so a missing root directory can be classified as an
/// unavailable source; callers must only apply this at directory-root
/// operations, never to individual file/sidecar stats.
pub fn is_source_unavailable_io(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;

    if matches!(
        err.kind(),
        ErrorKind::NotFound
            | ErrorKind::NotConnected
            | ErrorKind::NetworkUnreachable
            | ErrorKind::HostUnreachable
            | ErrorKind::ConnectionAborted
            | ErrorKind::ConnectionReset
            | ErrorKind::TimedOut
    ) {
        return true;
    }

    err.raw_os_error()
        .is_some_and(raw_os_code_is_source_unavailable)
}

#[cfg(unix)]
fn raw_os_code_is_source_unavailable(code: i32) -> bool {
    const ENODEV: i32 = 19;
    const ENXIO: i32 = 6;
    const EIO: i32 = 5;

    // ESTALE, ETIMEDOUT, EHOSTDOWN, EHOSTUNREACH, ENOTCONN differ between
    // Linux and macOS/BSD.
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    const DISCONNECT_CODES: [i32; 5] = [70, 60, 64, 65, 57];
    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    )))]
    const DISCONNECT_CODES: [i32; 5] = [116, 110, 112, 113, 107];

    code == ENODEV || code == ENXIO || code == EIO || DISCONNECT_CODES.contains(&code)
}

#[cfg(windows)]
fn raw_os_code_is_source_unavailable(code: i32) -> bool {
    const ERROR_NOT_READY: i32 = 21;
    const ERROR_BAD_NETPATH: i32 = 53;
    const ERROR_DEV_NOT_EXIST: i32 = 55;
    const ERROR_NETNAME_DELETED: i32 = 64;
    const ERROR_DEVICE_NOT_CONNECTED: i32 = 1167;
    const ERROR_CONNECTION_UNAVAIL: i32 = 1201;
    const ERROR_CONNECTION_INVALID: i32 = 1229;
    const ERROR_NETWORK_UNREACHABLE: i32 = 1231;
    const ERROR_HOST_UNREACHABLE: i32 = 1232;
    const ERROR_CONNECTION_ABORTED: i32 = 1236;
    const ERROR_DEVICE_REMOVED: i32 = 1617;

    matches!(
        code,
        ERROR_NOT_READY
            | ERROR_BAD_NETPATH
            | ERROR_DEV_NOT_EXIST
            | ERROR_NETNAME_DELETED
            | ERROR_DEVICE_NOT_CONNECTED
            | ERROR_CONNECTION_UNAVAIL
            | ERROR_CONNECTION_INVALID
            | ERROR_NETWORK_UNREACHABLE
            | ERROR_HOST_UNREACHABLE
            | ERROR_CONNECTION_ABORTED
            | ERROR_DEVICE_REMOVED
    )
}

#[cfg(not(any(unix, windows)))]
fn raw_os_code_is_source_unavailable(_code: i32) -> bool {
    false
}

/// True for temporary I/O failures worth a single bounded retry.
///
/// Persistent failures (disconnects, permissions, missing paths) are not
/// transient and must return immediately.
pub fn is_transient_io(err: &std::io::Error) -> bool {
    use std::io::ErrorKind;

    if matches!(
        err.kind(),
        ErrorKind::Interrupted
            | ErrorKind::TimedOut
            | ErrorKind::WouldBlock
            | ErrorKind::ConnectionReset
    ) {
        return true;
    }

    err.raw_os_error().is_some_and(raw_os_code_is_transient)
}

#[cfg(unix)]
fn raw_os_code_is_transient(code: i32) -> bool {
    // EAGAIN and ESTALE differ between Linux and macOS/BSD.
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    const TRANSIENT_CODES: [i32; 2] = [35, 70];
    #[cfg(not(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    )))]
    const TRANSIENT_CODES: [i32; 2] = [11, 116];

    TRANSIENT_CODES.contains(&code)
}

#[cfg(not(unix))]
fn raw_os_code_is_transient(_code: i32) -> bool {
    false
}

/// Classify an I/O failure from a directory-root operation. Disconnect-style
/// errors become [`GalleryError::SourceUnavailable`]; everything else stays
/// a plain I/O error.
pub fn classify_source_error(path: impl Into<String>, err: std::io::Error) -> GalleryError {
    if is_source_unavailable_io(&err) {
        GalleryError::SourceUnavailable {
            path: path.into(),
            reason: err.to_string(),
        }
    } else {
        GalleryError::Io(err)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileMetadata {
    pub name: String,
    pub modified: u64,
    pub created: u64,
    pub size: u64,
}

/// Shooting settings read once from the file and cached on the photo row.
/// Missing tags stay unset so the info panel can hide them.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct ExifInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub camera: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lens: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focal_length: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aperture: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shutter: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iso: Option<u32>,
    /// Exposure compensation (`ExposureBiasValue`) in EV, e.g. `-1.0`, `0.0`, `1.5`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exposure_bias_ev: Option<f32>,
    /// Camera clock as written, with no timezone conversion.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    /// `DateTimeOriginal` as a unix second, for sorting. Naive camera time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured_at: Option<i64>,
    /// Fractional second of `DateTimeOriginal`, in microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured_subsec: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    /// Short label when the file is tagged with a non-upright orientation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orientation: Option<String>,
}

impl ExifInfo {
    pub fn is_empty(&self) -> bool {
        self.camera.is_none()
            && self.lens.is_none()
            && self.focal_length.is_none()
            && self.aperture.is_none()
            && self.shutter.is_none()
            && self.iso.is_none()
            && self.exposure_bias_ev.is_none()
            && self.date.is_none()
            && self.width.is_none()
            && self.height.is_none()
            && self.orientation.is_none()
    }

    /// Keep existing fields; fill only gaps from `other`.
    pub fn merge_gaps_from(&mut self, other: &ExifInfo) {
        fn take<T: Clone>(slot: &mut Option<T>, extra: &Option<T>) {
            if slot.is_none() {
                *slot = extra.clone();
            }
        }
        take(&mut self.camera, &other.camera);
        take(&mut self.lens, &other.lens);
        take(&mut self.focal_length, &other.focal_length);
        take(&mut self.aperture, &other.aperture);
        take(&mut self.shutter, &other.shutter);
        take(&mut self.iso, &other.iso);
        take(&mut self.exposure_bias_ev, &other.exposure_bias_ev);
        take(&mut self.date, &other.date);
        take(&mut self.captured_at, &other.captured_at);
        take(&mut self.captured_subsec, &other.captured_subsec);
        take(&mut self.width, &other.width);
        take(&mut self.height, &other.height);
        take(&mut self.orientation, &other.orientation);
    }
}

/// Payload for `photos-updated`. Generation lets the UI drop stale folder work.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhotosUpdatedEvent {
    pub generation: u64,
    pub photos: Vec<PhotoMetadata>,
}

/// Return value of `scan_folder` so the UI can bind to the folder session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderScanResult {
    pub generation: u64,
    pub photos: Vec<PhotoMetadata>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhotoMetadata {
    pub metadata: FileMetadata,
    pub thumbnail_path: String,
    pub path: String,
    /// RAW sibling of a JPEG, or the JPEG sibling when the primary is the RAW.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidecar_path: Option<String>,
    /// Byte size of `sidecar_path` when paired; `0` when unpaired or unreadable.
    #[serde(default)]
    pub sidecar_size: u64,
    /// JPEG the viewer should open instead of `path` (embedded RAW preview).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_path: Option<String>,
    /// `Some` after a read, including an empty struct when the file had no tags.
    /// `None` means this process has not read the file yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exif: Option<ExifInfo>,
    #[serde(default)]
    pub is_raw: bool,
    /// Set when stat/decode failed so the UI can show a quiet unreadable tile
    /// without aborting the folder scan or re-decoding the file on every open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unreadable_reason: Option<String>,
}

/// Direct, non-recursive summary for one folder (never walks descendants).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderStats {
    pub frame_count: u64,
    pub file_count: u64,
    pub total_bytes: u64,
    pub pair_count: u64,
    pub heic_count: u64,
    pub updated_at: i64,
}

/// Cached shoot summary for a recent folder shown on Home.
///
/// Combines a cheap existence check with cached `folder_stats` rows; callers
/// may populate free-space fields from the filesystem when the folder exists.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecentFolderSummary {
    pub path: String,
    pub exists: bool,
    pub has_stats: bool,
    pub frame_count: u64,
    pub file_count: u64,
    pub total_bytes: u64,
    pub pair_count: u64,
    pub heic_count: u64,
    #[serde(default)]
    pub subfolder_count: u64,
    pub free_space_bytes: Option<u64>,
    pub free_space_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderNode {
    pub name: String,
    pub path: String,
    pub children: Vec<FolderNode>,
    /// Subfolders exist. `children` stays empty until that level is requested.
    #[serde(default)]
    pub has_children: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats: Option<FolderStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Favourite {
    pub path: String,
}

/// Perceptual 64-bit difference hash (16-char lowercase hex) for near-duplicate grouping.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhotoHash {
    pub path: String,
    pub dhash: String,
}

/// Pick / reject / unflagged for a single photo.
///
/// Stored the same way favourites were: one SQLite row keyed by path.
/// A missing row is [`CullFlag::Unflagged`]. Picked and rejected cannot both
/// be set, because this is one enum rather than two booleans.
///
/// Sidecar export (issue #90) should map through [`CullFlag::to_xmp_pick`]
/// (`1` picked, `0` unflagged, `-1` rejected). That integer is the Lightroom
/// pick flag, not a star rating. A rating or colour label belongs in its own
/// column beside this value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CullFlag {
    Unflagged,
    Picked,
    Rejected,
}

impl CullFlag {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unflagged => "unflagged",
            Self::Picked => "picked",
            Self::Rejected => "rejected",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "unflagged" => Some(Self::Unflagged),
            "picked" => Some(Self::Picked),
            "rejected" => Some(Self::Rejected),
            _ => None,
        }
    }

    /// Lightroom Classic `xmp:Pick` / `crs:Pick`: `1`, `0`, or `-1`.
    pub fn to_xmp_pick(self) -> i32 {
        match self {
            Self::Picked => 1,
            Self::Unflagged => 0,
            Self::Rejected => -1,
        }
    }

    /// Inverse of [`CullFlag::to_xmp_pick`]. Any other integer is unflagged,
    /// so a star rating is not accidentally read as a pick.
    pub fn from_xmp_pick(value: i32) -> Self {
        match value {
            1 => Self::Picked,
            -1 => Self::Rejected,
            _ => Self::Unflagged,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PhotoCullState {
    pub path: String,
    pub flag: CullFlag,
}

/// Colour label for sorting/filtering photos (#91).
/// Matches Lightroom Classic / XMP conventions (`xmp:Label`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorLabel {
    Red,
    Yellow,
    Green,
    Blue,
    Purple,
}

impl ColorLabel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Red => "red",
            Self::Yellow => "yellow",
            Self::Green => "green",
            Self::Blue => "blue",
            Self::Purple => "purple",
        }
    }

    /// Canonical Title-Case value written to `xmp:Label`.
    pub fn as_xmp_str(self) -> &'static str {
        match self {
            Self::Red => "Red",
            Self::Yellow => "Yellow",
            Self::Green => "Green",
            Self::Blue => "Blue",
            Self::Purple => "Purple",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "red" => Some(Self::Red),
            "yellow" => Some(Self::Yellow),
            "green" => Some(Self::Green),
            "blue" => Some(Self::Blue),
            "purple" => Some(Self::Purple),
            _ => None,
        }
    }
}

/// Star rating (0..=5) and optional colour label for a single photo.
/// Stored separately from [`CullFlag`] so marks survive unflagging.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhotoMarks {
    pub path: String,
    #[serde(default)]
    pub rating: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<ColorLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FavouriteFolderGroup {
    pub folder_path: String,
    pub folder_name: String,
    pub count: usize,
    pub photos: Vec<PhotoMetadata>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportPreset {
    #[default]
    KeepFolderStructure,
    FlatFolder,
    SubfolderByStatus,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFileType {
    #[default]
    RawAndJpeg,
    JpegOnly,
    RawOnly,
    HeicOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportOptions {
    pub destination: String,
    pub mode: String, // "copy" | "move"
    pub paths: Option<Vec<String>>,
    #[serde(default)]
    pub preserve_folder_structure: bool,
    #[serde(default)]
    pub root_path: Option<String>,
    #[serde(default)]
    pub preset: Option<ExportPreset>,
    #[serde(default)]
    pub file_type: ExportFileType,
    #[serde(default)]
    pub clear_flag_after_move: bool,
}

impl ExportOptions {
    /// Effective preset, falling back to the legacy `preserve_folder_structure`
    /// flag when `preset` is not explicitly specified.
    pub fn effective_preset(&self) -> ExportPreset {
        self.preset.unwrap_or(if self.preserve_folder_structure {
            ExportPreset::KeepFolderStructure
        } else {
            ExportPreset::FlatFolder
        })
    }
}

/// One file that could not be exported. `reason` is the underlying error
/// (for example "Permission denied" or "No space left on device"), not a
/// generic hint.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExportFailure {
    pub path: String,
    pub reason: String,
}

/// Outcome of one export. `copied` counts files transferred under their
/// original file name (copy or move). `renamed` counts files written as
/// `name (n).ext` because that name was already taken. `skipped` counts files
/// left untouched because the source and destination were the same file.
/// `failed` matches `failures`. `cancelled` is set when the user stopped the
/// export; counts are only the files finished before the stop. `total` is the
/// number of files in the job. The per-kind counts and `by_folder` breakdown
/// cover files placed (copied or renamed), keyed by folder relative to the
/// destination root (`"."` for the root itself).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExportReport {
    pub copied: u32,
    pub renamed: u32,
    pub skipped: u32,
    pub failed: u32,
    pub failures: Vec<ExportFailure>,
    pub cancelled: bool,
    pub total: u32,
    #[serde(default)]
    pub raw_count: u32,
    #[serde(default)]
    pub jpeg_count: u32,
    #[serde(default)]
    pub heic_count: u32,
    #[serde(default)]
    pub other_count: u32,
    #[serde(default)]
    pub by_folder: std::collections::BTreeMap<String, u32>,
}

/// Where a rejected photo should be sent by the Move Rejects flow.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RejectDestination {
    /// Move into `<folder_root>/_rejected/`, preserving relative subfolders.
    #[default]
    RejectedSubfolder,
    /// Move to the operating system trash / recycle bin via [`crate::fs::TrashSink`].
    OsTrash,
}

/// Dry-run summary for moving rejected photos. `file_count` includes paired
/// RAW/JPEG files and existing XMP sidecars, not only rejected frames.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct MoveRejectsEstimate {
    pub reject_count: usize,
    pub file_count: usize,
    pub total_bytes: u64,
    pub destination_path: String,
    pub folder_root: String,
}

/// Outcome of one Move Rejects run. Counts are per file: `moved` counts files
/// placed under their original name, `renamed` counts files written as
/// `name (n).ext` because the destination name was taken, `skipped` counts
/// files left in place (including files already inside `_rejected/`), and
/// `failed` matches `failures`. `total` is the number of files considered.
/// `by_folder` covers files placed (moved or renamed), keyed by folder relative
/// to the destination root (`"."` for the root itself).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct MoveRejectsReport {
    pub moved: usize,
    pub renamed: usize,
    pub skipped: usize,
    pub failed: usize,
    pub failures: Vec<ExportFailure>,
    pub total: usize,
    pub destination_path: String,
    pub by_folder: std::collections::BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub created_at: i64,
    pub last_opened_at: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_photo_metadata_serialization() {
        let metadata = PhotoMetadata {
            metadata: FileMetadata {
                name: "test.jpg".to_string(),
                modified: 12345678,
                created: 12345670,
                size: 1024,
            },
            thumbnail_path: "/tmp/thumb.webp".to_string(),
            path: "/home/user/test.jpg".to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: None,
        };

        let json = serde_json::to_string(&metadata).unwrap();
        let deserialized: PhotoMetadata = serde_json::from_str(&json).unwrap();

        assert_eq!(deserialized.metadata.name, "test.jpg");
        assert_eq!(deserialized.path, "/home/user/test.jpg");
        assert!(deserialized.exif.is_none());
        assert!(!deserialized.is_raw);
        assert!(deserialized.unreadable_reason.is_none());
    }

    #[test]
    fn photo_metadata_from_older_rows_defaults_the_new_fields() {
        let json = r#"{
            "metadata": {"name": "old.jpg", "modified": 1, "created": 1, "size": 2},
            "thumbnail_path": "/t.webp",
            "path": "/old.jpg"
        }"#;
        let photo: PhotoMetadata = serde_json::from_str(json).unwrap();
        assert!(photo.sidecar_path.is_none());
        assert_eq!(photo.sidecar_size, 0);
        assert!(photo.preview_path.is_none());
        assert!(photo.exif.is_none());
        assert!(!photo.is_raw);
        assert!(photo.unreadable_reason.is_none());
    }

    #[test]
    fn photo_metadata_unreadable_reason_round_trips() {
        let metadata = PhotoMetadata {
            metadata: FileMetadata {
                name: "broken.jpg".to_string(),
                modified: 1,
                created: 1,
                size: 0,
            },
            thumbnail_path: String::new(),
            path: "/home/user/broken.jpg".to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: Some("truncated header".to_string()),
        };

        let json = serde_json::to_string(&metadata).unwrap();
        let deserialized: PhotoMetadata = serde_json::from_str(&json).unwrap();
        assert_eq!(
            deserialized.unreadable_reason.as_deref(),
            Some("truncated header")
        );

        let cleared = PhotoMetadata {
            unreadable_reason: None,
            ..metadata
        };
        let json = serde_json::to_string(&cleared).unwrap();
        assert!(!json.contains("unreadable_reason"));
        let deserialized: PhotoMetadata = serde_json::from_str(&json).unwrap();
        assert!(deserialized.unreadable_reason.is_none());
    }

    #[test]
    fn test_favourite_serialization() {
        let fav = Favourite {
            path: "/path/to/fav".to_string(),
        };
        let json = serde_json::to_string(&fav).unwrap();
        let deserialized: Favourite = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.path, "/path/to/fav");
    }

    #[test]
    fn export_report_keeps_per_file_failures_and_cancellation() {
        let report = ExportReport {
            copied: 12,
            renamed: 0,
            skipped: 0,
            failed: 1,
            failures: vec![ExportFailure {
                path: "/card/IMG.JPG".to_string(),
                reason: "Permission denied (os error 13)".to_string(),
            }],
            cancelled: true,
            total: 40,
            raw_count: 3,
            jpeg_count: 9,
            heic_count: 0,
            other_count: 0,
            by_folder: [(".".to_string(), 12)].into_iter().collect(),
        };
        let json = serde_json::to_string(&report).unwrap();
        let back: ExportReport = serde_json::from_str(&json).unwrap();
        assert_eq!(back, report);
        assert!(json.contains("Permission denied (os error 13)"));
    }

    #[test]
    fn export_report_defaults_new_fields_for_older_payloads() {
        let json = r#"{
            "copied": 1, "renamed": 0, "skipped": 0, "failed": 0,
            "failures": [], "cancelled": false, "total": 1
        }"#;
        let report: ExportReport = serde_json::from_str(json).unwrap();
        assert_eq!(report.raw_count, 0);
        assert_eq!(report.jpeg_count, 0);
        assert_eq!(report.heic_count, 0);
        assert_eq!(report.other_count, 0);
        assert!(report.by_folder.is_empty());
    }

    #[test]
    fn export_options_defaults_and_effective_preset() {
        let legacy = r#"{
            "destination": "/out",
            "mode": "copy",
            "paths": null,
            "preserve_folder_structure": false
        }"#;
        let options: ExportOptions = serde_json::from_str(legacy).unwrap();
        assert_eq!(options.root_path, None);
        assert_eq!(options.preset, None);
        assert_eq!(options.file_type, ExportFileType::RawAndJpeg);
        assert!(!options.clear_flag_after_move);
        assert_eq!(options.effective_preset(), ExportPreset::FlatFolder);

        let preserved: ExportOptions = serde_json::from_str(
            r#"{"destination":"/out","mode":"copy","paths":null,"preserve_folder_structure":true}"#,
        )
        .unwrap();
        assert_eq!(
            preserved.effective_preset(),
            ExportPreset::KeepFolderStructure
        );

        let explicit: ExportOptions = serde_json::from_str(
            r#"{"destination":"/out","mode":"copy","preset":"subfolder_by_status","file_type":"raw_only"}"#,
        )
        .unwrap();
        assert_eq!(explicit.effective_preset(), ExportPreset::SubfolderByStatus);
        assert_eq!(explicit.file_type, ExportFileType::RawOnly);
    }

    #[test]
    fn cull_flag_round_trips_and_maps_to_xmp_pick() {
        for flag in [CullFlag::Unflagged, CullFlag::Picked, CullFlag::Rejected] {
            let parsed = CullFlag::parse(flag.as_str()).unwrap();
            assert_eq!(parsed, flag);
            assert_eq!(CullFlag::from_xmp_pick(flag.to_xmp_pick()), flag);

            let state = PhotoCullState {
                path: "/photo.jpg".to_string(),
                flag,
            };
            let json = serde_json::to_string(&state).unwrap();
            let back: PhotoCullState = serde_json::from_str(&json).unwrap();
            assert_eq!(back, state);
        }

        assert_eq!(CullFlag::Picked.to_xmp_pick(), 1);
        assert_eq!(CullFlag::Unflagged.to_xmp_pick(), 0);
        assert_eq!(CullFlag::Rejected.to_xmp_pick(), -1);
        // A star rating must not become a pick.
        assert_eq!(CullFlag::from_xmp_pick(5), CullFlag::Unflagged);
        assert_eq!(CullFlag::parse("nope"), None);
    }

    #[test]
    fn color_label_parses_case_insensitively_and_rejects_unknown() {
        for label in [
            ColorLabel::Red,
            ColorLabel::Yellow,
            ColorLabel::Green,
            ColorLabel::Blue,
            ColorLabel::Purple,
        ] {
            assert_eq!(ColorLabel::parse(label.as_str()), Some(label));
            assert_eq!(
                ColorLabel::parse(&label.as_str().to_uppercase()),
                Some(label)
            );
            assert_eq!(
                ColorLabel::parse(&format!("  {}  ", label.as_str())),
                Some(label)
            );
        }
        assert_eq!(ColorLabel::parse("orange"), None);
        assert_eq!(ColorLabel::parse(""), None);
    }

    #[test]
    fn color_label_xmp_values_are_title_case() {
        assert_eq!(ColorLabel::Red.as_xmp_str(), "Red");
        assert_eq!(ColorLabel::Yellow.as_xmp_str(), "Yellow");
        assert_eq!(ColorLabel::Green.as_xmp_str(), "Green");
        assert_eq!(ColorLabel::Blue.as_xmp_str(), "Blue");
        assert_eq!(ColorLabel::Purple.as_xmp_str(), "Purple");
    }

    #[test]
    fn color_label_serializes_lowercase() {
        assert_eq!(serde_json::to_string(&ColorLabel::Red).unwrap(), "\"red\"");
        assert_eq!(
            serde_json::to_string(&ColorLabel::Purple).unwrap(),
            "\"purple\""
        );
        let parsed: ColorLabel = serde_json::from_str("\"blue\"").unwrap();
        assert_eq!(parsed, ColorLabel::Blue);
    }

    #[test]
    fn photo_marks_defaults_missing_fields_and_omits_none_label() {
        let marks: PhotoMarks = serde_json::from_str(r#"{"path":"/a.jpg"}"#).unwrap();
        assert_eq!(marks.path, "/a.jpg");
        assert_eq!(marks.rating, 0);
        assert_eq!(marks.label, None);

        let with_label = PhotoMarks {
            path: "/a.jpg".to_string(),
            rating: 4,
            label: Some(ColorLabel::Green),
        };
        let json = serde_json::to_string(&with_label).unwrap();
        assert!(json.contains("\"label\":\"green\""));
        let back: PhotoMarks = serde_json::from_str(&json).unwrap();
        assert_eq!(back, with_label);

        let no_label = PhotoMarks {
            path: "/a.jpg".to_string(),
            rating: 0,
            label: None,
        };
        let json = serde_json::to_string(&no_label).unwrap();
        assert!(!json.contains("label"));
    }

    #[test]
    fn source_unavailable_info_round_trips_through_json() {
        let info = SourceUnavailableInfo {
            path: "/Volumes/SD_CARD".to_string(),
            reason: "device removed".to_string(),
        };
        let json = serde_json::to_string(&info).unwrap();
        assert!(json.contains("\"path\":\"/Volumes/SD_CARD\""));
        assert!(json.contains("\"reason\":\"device removed\""));
        let back: SourceUnavailableInfo = serde_json::from_str(&json).unwrap();
        assert_eq!(back, info);
    }

    #[test]
    fn classify_source_error_keeps_disconnects_distinct_from_other_io() {
        let err = std::io::Error::new(std::io::ErrorKind::NotConnected, "device gone");
        let classified = classify_source_error("/Volumes/Card", err);
        match classified {
            GalleryError::SourceUnavailable { path, reason } => {
                assert_eq!(path, "/Volumes/Card");
                assert!(reason.contains("device gone"), "{reason}");
            }
            other => panic!("expected SourceUnavailable, got {other:?}"),
        }
        assert_eq!(
            GalleryError::SourceUnavailable {
                path: "/Volumes/Card".to_string(),
                reason: "device gone".to_string(),
            }
            .to_string(),
            "Source unavailable (/Volumes/Card): device gone"
        );

        let err = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        assert!(matches!(
            classify_source_error("/photos", err),
            GalleryError::Io(err) if err.kind() == std::io::ErrorKind::PermissionDenied
        ));
    }

    #[test]
    fn source_unavailable_io_matches_disconnect_error_kinds() {
        for kind in [
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::NotConnected,
            std::io::ErrorKind::NetworkUnreachable,
            std::io::ErrorKind::HostUnreachable,
            std::io::ErrorKind::ConnectionAborted,
            std::io::ErrorKind::ConnectionReset,
            std::io::ErrorKind::TimedOut,
        ] {
            assert!(
                is_source_unavailable_io(&std::io::Error::new(kind, "gone")),
                "{kind:?} should be classified as source unavailable"
            );
        }

        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::InvalidInput,
            std::io::ErrorKind::AlreadyExists,
            std::io::ErrorKind::Interrupted,
            std::io::ErrorKind::WouldBlock,
        ] {
            assert!(
                !is_source_unavailable_io(&std::io::Error::new(kind, "not a disconnect")),
                "{kind:?} should not be classified as source unavailable"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn source_unavailable_io_matches_unix_device_and_network_codes() {
        // ENODEV, ENXIO, EIO are the same on Linux and macOS/BSD.
        for code in [19, 6, 5] {
            assert!(
                is_source_unavailable_io(&std::io::Error::from_raw_os_error(code)),
                "errno {code} should be source unavailable"
            );
        }

        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "netbsd",
            target_os = "openbsd",
            target_os = "dragonfly"
        ))]
        let disconnect_codes = [70, 60, 64, 65, 57];
        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "netbsd",
            target_os = "openbsd",
            target_os = "dragonfly"
        )))]
        let disconnect_codes = [116, 110, 112, 113, 107];

        for code in disconnect_codes {
            assert!(
                is_source_unavailable_io(&std::io::Error::from_raw_os_error(code)),
                "errno {code} should be source unavailable"
            );
        }

        // EACCES (PermissionDenied) stays a regular I/O error.
        assert!(!is_source_unavailable_io(
            &std::io::Error::from_raw_os_error(13)
        ));
    }

    #[test]
    fn transient_io_matches_only_retryable_error_kinds() {
        for kind in [
            std::io::ErrorKind::Interrupted,
            std::io::ErrorKind::TimedOut,
            std::io::ErrorKind::WouldBlock,
            std::io::ErrorKind::ConnectionReset,
        ] {
            assert!(
                is_transient_io(&std::io::Error::new(kind, "try again")),
                "{kind:?} should be transient"
            );
        }

        for kind in [
            std::io::ErrorKind::PermissionDenied,
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::NotConnected,
            std::io::ErrorKind::InvalidInput,
        ] {
            assert!(
                !is_transient_io(&std::io::Error::new(kind, "do not retry")),
                "{kind:?} should not be transient"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn transient_io_matches_unix_eagain_and_estale_codes() {
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "netbsd",
            target_os = "openbsd",
            target_os = "dragonfly"
        ))]
        let transient_codes = [35, 70];
        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "netbsd",
            target_os = "openbsd",
            target_os = "dragonfly"
        )))]
        let transient_codes = [11, 116];

        for code in transient_codes {
            assert!(
                is_transient_io(&std::io::Error::from_raw_os_error(code)),
                "errno {code} should be transient"
            );
        }

        assert!(!is_transient_io(&std::io::Error::from_raw_os_error(13)));
    }
}
