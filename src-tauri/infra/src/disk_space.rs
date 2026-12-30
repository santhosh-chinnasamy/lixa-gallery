use gallery_core::disk_space::{
    format_decimal_gb, nearest_existing_ancestor, DiskSpaceInfo, DiskSpaceProvider,
};
use gallery_core::models::{GalleryError, Result};
use std::path::{Path, PathBuf};

pub struct Fs2DiskSpaceProvider;

impl DiskSpaceProvider for Fs2DiskSpaceProvider {
    fn free_space(&self, path: &Path) -> Result<DiskSpaceInfo> {
        if path.as_os_str().is_empty() {
            return Err(GalleryError::InvalidPath("Path is empty".to_string()));
        }

        let ancestor = nearest_existing_ancestor(path).ok_or_else(|| {
            GalleryError::InvalidPath(format!(
                "No existing ancestor directory for path: {}",
                path.display()
            ))
        })?;
        let target = query_target(ancestor);

        let available_bytes = fs2::available_space(&target)?;
        let total_bytes = fs2::total_space(&target)?;

        Ok(DiskSpaceInfo {
            available_bytes,
            total_bytes,
            queried_path: target,
            available_gb_label: format_decimal_gb(available_bytes),
        })
    }
}

/// A regular file has no filesystem capacity of its own; query its parent
/// directory when that parent exists.
fn query_target(ancestor: PathBuf) -> PathBuf {
    if ancestor.is_file() {
        if let Some(parent) = ancestor.parent() {
            if !parent.as_os_str().is_empty() && parent.exists() {
                return parent.to_path_buf();
            }
        }
    }
    ancestor
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queries_real_tempdir() {
        let tempdir = tempfile::tempdir().unwrap();
        let provider = Fs2DiskSpaceProvider;

        let info = provider.free_space(tempdir.path()).unwrap();

        assert!(info.total_bytes > 0);
        assert!(info.available_bytes <= info.total_bytes);
        assert!(!info.available_gb_label.is_empty());
        assert_eq!(info.queried_path, tempdir.path());
    }

    #[test]
    fn resolves_nested_missing_path_to_nearest_existing_ancestor() {
        let tempdir = tempfile::tempdir().unwrap();
        let nested = tempdir.path().join("missing-one").join("missing-two");
        let provider = Fs2DiskSpaceProvider;

        let info = provider.free_space(&nested).unwrap();

        assert_eq!(info.queried_path, tempdir.path());
    }

    #[test]
    fn queries_parent_dir_for_file_path() {
        let tempdir = tempfile::tempdir().unwrap();
        let file = tempdir.path().join("photo.jpg");
        std::fs::write(&file, b"image").unwrap();
        let provider = Fs2DiskSpaceProvider;

        let info = provider.free_space(&file).unwrap();

        assert_eq!(info.queried_path, tempdir.path());
    }

    #[test]
    fn rejects_empty_path() {
        let provider = Fs2DiskSpaceProvider;

        let err = provider.free_space(Path::new("")).unwrap_err();

        assert!(matches!(err, GalleryError::InvalidPath(_)));
    }

    #[test]
    fn rejects_nonexistent_relative_path() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let relative = format!(
            "lixa-disk-space-missing-relative-{}-{nanos}/child",
            std::process::id()
        );
        let provider = Fs2DiskSpaceProvider;

        let err = provider.free_space(Path::new(&relative)).unwrap_err();

        assert!(matches!(err, GalleryError::InvalidPath(_)));
    }
}
