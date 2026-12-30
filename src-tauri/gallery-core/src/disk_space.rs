use crate::models::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiskSpaceInfo {
    /// Available bytes for non-privileged callers on the filesystem.
    pub available_bytes: u64,
    /// Total filesystem capacity in bytes.
    pub total_bytes: u64,
    /// Existing ancestor path that was queried (may equal the requested path).
    pub queried_path: PathBuf,
    /// Human-readable decimal GB string for `available_bytes` (e.g. "12.3 GB").
    pub available_gb_label: String,
}

pub trait DiskSpaceProvider: Send + Sync {
    fn free_space(&self, path: &Path) -> Result<DiskSpaceInfo>;
}

/// Format bytes using decimal SI gigabytes (1 GB = 1_000_000_000 bytes).
/// - `< 1 GB`: e.g. `"0.5 GB"` or `"0.0 GB"` (rounded to 1 decimal place)
/// - `< 100 GB`: 1 decimal place (e.g. `"12.3 GB"`)
/// - `>= 100 GB`: integer (e.g. `"256 GB"`)
pub fn format_decimal_gb(bytes: u64) -> String {
    const BYTES_PER_GB: u128 = 1_000_000_000;
    const TENTHS_PER_GB: u128 = BYTES_PER_GB / 10;

    let bytes = u128::from(bytes);
    // Round to the nearest tenth of a GB first so the threshold check and the
    // displayed value agree (99.95 GB must render as "100 GB", not "100.0 GB").
    let tenths = (bytes + TENTHS_PER_GB / 2) / TENTHS_PER_GB;

    if tenths < 1000 {
        format!("{}.{} GB", tenths / 10, tenths % 10)
    } else {
        let whole_gb = (bytes + BYTES_PER_GB / 2) / BYTES_PER_GB;
        format!("{whole_gb} GB")
    }
}

/// Walk `path` and its ancestors until an existing path is found.
/// Returns `None` if `path` is empty or no existing ancestor exists.
pub fn nearest_existing_ancestor(path: &Path) -> Option<PathBuf> {
    let mut current = Some(path);
    while let Some(candidate) = current {
        if candidate.as_os_str().is_empty() {
            return None;
        }
        if candidate.exists() {
            return Some(candidate.to_path_buf());
        }
        current = candidate.parent();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_decimal_gb_across_thresholds() {
        assert_eq!(format_decimal_gb(0), "0.0 GB");
        assert_eq!(format_decimal_gb(500_000_000), "0.5 GB");
        assert_eq!(format_decimal_gb(999_999_999), "1.0 GB");
        assert_eq!(format_decimal_gb(1_000_000_000), "1.0 GB");
        assert_eq!(format_decimal_gb(12_340_000_000), "12.3 GB");
        assert_eq!(format_decimal_gb(99_940_000_000), "99.9 GB");
        assert_eq!(format_decimal_gb(100_000_000_000), "100 GB");
        assert_eq!(format_decimal_gb(256_400_000_000), "256 GB");
        assert_eq!(format_decimal_gb(1_500_000_000_000), "1500 GB");
    }

    #[test]
    fn formats_rounding_edge_to_whole_gb() {
        assert_eq!(format_decimal_gb(99_950_000_000), "100 GB");
        assert_eq!(format_decimal_gb(99_949_999_999), "99.9 GB");
    }

    #[test]
    fn nearest_existing_ancestor_finds_existing_directory() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "lixa-disk-space-existing-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        assert_eq!(nearest_existing_ancestor(&dir), Some(dir.clone()));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn nearest_existing_ancestor_walks_up_nested_missing_path() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!(
            "lixa-disk-space-nested-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let nested = base.join("missing-one").join("missing-two");

        assert_eq!(nearest_existing_ancestor(&nested), Some(base.clone()));

        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn nearest_existing_ancestor_rejects_empty_and_nonexistent_relative_paths() {
        assert_eq!(nearest_existing_ancestor(Path::new("")), None);

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let relative = format!(
            "lixa-disk-space-missing-relative-{}-{nanos}/child",
            std::process::id()
        );
        assert_eq!(nearest_existing_ancestor(Path::new(&relative)), None);
    }

    #[test]
    fn disk_space_info_serde_round_trips() {
        let info = DiskSpaceInfo {
            available_bytes: 12_300_000_000,
            total_bytes: 500_000_000_000,
            queried_path: PathBuf::from("/tmp/photos"),
            available_gb_label: "12.3 GB".to_string(),
        };
        let json = serde_json::to_string(&info).unwrap();
        let back: DiskSpaceInfo = serde_json::from_str(&json).unwrap();
        assert_eq!(back, info);
    }
}
