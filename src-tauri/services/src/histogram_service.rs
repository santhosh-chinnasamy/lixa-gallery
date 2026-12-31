//! Bounded in-memory cache in front of [`HistogramProvider`].
//!
//! Cache keys combine the canonical source path with the file's size and
//! mtime, so an edit invalidates the cached histogram. Errors are never cached.

use gallery_core::histogram::{ClippingMaskData, HistogramData, HistogramProvider};
use gallery_core::models::{GalleryError, Result};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

/// Maximum number of histograms held in memory; least-recently-used entries
/// are evicted first.
const MAX_CACHE_ENTRIES: usize = 64;
/// Maximum number of clipping masks held in memory.
const MAX_CLIPPING_CACHE_ENTRIES: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheKey {
    canonical_path: PathBuf,
    file_size: u64,
    mtime_secs: u64,
}

struct CacheEntry<T> {
    key: CacheKey,
    data: T,
}

struct BoundedCache<T> {
    capacity: usize,
    entries: Mutex<Vec<CacheEntry<T>>>,
}

impl<T: Clone> BoundedCache<T> {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: Mutex::new(Vec::new()),
        }
    }

    fn lookup(&self, key: &CacheKey) -> Option<T> {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let index = entries.iter().position(|entry| &entry.key == key)?;
        let entry = entries.remove(index);
        let data = entry.data.clone();
        // Refresh recency by moving the hit to the back.
        entries.push(entry);
        Some(data)
    }

    fn insert(&self, key: CacheKey, data: T) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(index) = entries.iter().position(|entry| entry.key == key) {
            entries.remove(index);
        }
        entries.push(CacheEntry { key, data });
        if entries.len() > self.capacity {
            entries.remove(0);
        }
    }
}

pub struct HistogramService {
    provider: Arc<dyn HistogramProvider>,
    histogram_cache: BoundedCache<HistogramData>,
    clipping_cache: BoundedCache<ClippingMaskData>,
}

impl HistogramService {
    pub fn new(provider: Arc<dyn HistogramProvider>) -> Self {
        Self {
            provider,
            histogram_cache: BoundedCache::new(MAX_CACHE_ENTRIES),
            clipping_cache: BoundedCache::new(MAX_CLIPPING_CACHE_ENTRIES),
        }
    }

    /// Compute (or serve from cache) the histogram for `path`.
    pub async fn get_photo_histogram(
        &self,
        path: &Path,
        thumbnail_dir: &Path,
    ) -> Result<HistogramData> {
        let key = stat_cache_key(path).await?;
        if let Some(hit) = self.histogram_cache.lookup(&key) {
            return Ok(hit);
        }

        let data = self
            .provider
            .compute_histogram(&key.canonical_path, thumbnail_dir)
            .await?;
        self.histogram_cache.insert(key, data.clone());
        Ok(data)
    }

    /// Compute (or serve from cache) the clipping mask for `path`.
    pub async fn get_photo_clipping_mask(
        &self,
        path: &Path,
        thumbnail_dir: &Path,
    ) -> Result<ClippingMaskData> {
        let key = stat_cache_key(path).await?;
        if let Some(hit) = self.clipping_cache.lookup(&key) {
            return Ok(hit);
        }

        let mask = self
            .provider
            .compute_clipping_mask(&key.canonical_path, thumbnail_dir)
            .await?;
        self.clipping_cache.insert(key, mask.clone());
        Ok(mask)
    }
}

/// Validate, stat, and canonicalize `path` for cache keying.
async fn stat_cache_key(path: &Path) -> Result<CacheKey> {
    if path.as_os_str().is_empty() {
        return Err(GalleryError::InvalidPath("empty path".to_string()));
    }
    let source = path.to_path_buf();
    tokio::task::spawn_blocking(move || histogram_cache_key(&source))
        .await
        .map_err(|err| GalleryError::Unknown(format!("histogram stat task failed: {err}")))?
}

/// Stat and canonicalize `path` for cache keying.
fn histogram_cache_key(path: &Path) -> Result<CacheKey> {
    let canonical_path = std::fs::canonicalize(path).map_err(GalleryError::Io)?;
    let metadata = std::fs::metadata(&canonical_path).map_err(GalleryError::Io)?;
    if !metadata.is_file() {
        return Err(GalleryError::InvalidInput(format!(
            "not a file: {}",
            canonical_path.display()
        )));
    }
    let modified = metadata.modified().map_err(GalleryError::Io)?;
    let mtime_secs = modified
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    Ok(CacheKey {
        canonical_path,
        file_size: metadata.len(),
        mtime_secs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::fs::{self, OpenOptions};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::{Duration, SystemTime};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "lixa-histogram-{label}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct CountingProvider {
        calls: AtomicUsize,
        clipping_calls: AtomicUsize,
        fail: AtomicBool,
    }

    impl CountingProvider {
        fn new() -> Self {
            Self {
                calls: AtomicUsize::new(0),
                clipping_calls: AtomicUsize::new(0),
                fail: AtomicBool::new(false),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn clipping_calls(&self) -> usize {
            self.clipping_calls.load(Ordering::SeqCst)
        }

        fn set_fail(&self, fail: bool) {
            self.fail.store(fail, Ordering::SeqCst);
        }
    }

    fn sample_histogram(marker: u32) -> HistogramData {
        let mut r = vec![0u32; 256];
        r[0] = marker;
        HistogramData {
            r,
            g: vec![0u32; 256],
            b: vec![0u32; 256],
            luma: vec![0u32; 256],
            sample_count: u64::from(marker),
            high_clip_pct: 0.0,
            low_clip_pct: 0.0,
            width: 1,
            height: 1,
        }
    }

    #[async_trait]
    impl HistogramProvider for CountingProvider {
        async fn compute_histogram(
            &self,
            source: &Path,
            _thumbnail_dir: &Path,
        ) -> Result<HistogramData> {
            let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail.load(Ordering::SeqCst) {
                return Err(GalleryError::Image(format!(
                    "synthetic failure for {}",
                    source.display()
                )));
            }
            Ok(sample_histogram(call as u32))
        }

        async fn compute_clipping_mask(
            &self,
            source: &Path,
            _thumbnail_dir: &Path,
        ) -> Result<ClippingMaskData> {
            let call = self.clipping_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if self.fail.load(Ordering::SeqCst) {
                return Err(GalleryError::Image(format!(
                    "synthetic clipping failure for {}",
                    source.display()
                )));
            }
            Ok(ClippingMaskData {
                width: call as u32,
                height: 1,
                mask: vec![gallery_core::histogram::CLIP_NONE],
            })
        }
    }

    #[tokio::test]
    async fn clipping_mask_cache_uses_canonical_key_and_invalidates_on_edit() {
        let dir = TempDir::new("clipping");
        let file = dir.path().join("photo.jpg");
        fs::write(&file, b"v1").unwrap();
        let thumbs = dir.path().join("thumbs");

        let provider = Arc::new(CountingProvider::new());
        let service = HistogramService::new(provider.clone());

        let first = service
            .get_photo_clipping_mask(&file, &thumbs)
            .await
            .unwrap();
        let second = service
            .get_photo_clipping_mask(&file, &thumbs)
            .await
            .unwrap();
        assert_eq!(first, second);
        assert_eq!(provider.clipping_calls(), 1);

        let alias = dir.path().join(".").join("photo.jpg");
        let third = service
            .get_photo_clipping_mask(&alias, &thumbs)
            .await
            .unwrap();
        assert_eq!(third, first);
        assert_eq!(provider.clipping_calls(), 1);

        fs::write(&file, b"version two").unwrap();
        let fourth = service
            .get_photo_clipping_mask(&file, &thumbs)
            .await
            .unwrap();
        assert_eq!(provider.clipping_calls(), 2);
        assert_ne!(fourth, first);

        fs::write(&file, b"version three").unwrap();
        provider.set_fail(true);
        let err = service
            .get_photo_clipping_mask(&file, &thumbs)
            .await
            .expect_err("provider failure must surface");
        assert!(matches!(err, GalleryError::Image(_)), "got {err:?}");
        assert_eq!(provider.clipping_calls(), 3);

        let missing = dir.path().join("missing.jpg");
        let err = service
            .get_photo_clipping_mask(&missing, &thumbs)
            .await
            .expect_err("missing file must error");
        assert!(matches!(err, GalleryError::Io(_)), "got {err:?}");
        assert_eq!(provider.clipping_calls(), 3);

        let err = service
            .get_photo_clipping_mask(Path::new(""), &thumbs)
            .await
            .expect_err("empty path must error");
        assert!(matches!(err, GalleryError::InvalidPath(_)), "got {err:?}");
        assert_eq!(provider.clipping_calls(), 3);
    }

    #[tokio::test]
    async fn cache_hit_calls_provider_once_even_for_path_aliases() {
        let dir = TempDir::new("hit");
        let file = dir.path().join("photo.jpg");
        fs::write(&file, b"pixels").unwrap();
        let thumbs = dir.path().join("thumbs");

        let provider = Arc::new(CountingProvider::new());
        let service = HistogramService::new(provider.clone());

        let first = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        let second = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(first, second);
        assert_eq!(provider.calls(), 1);

        let alias = dir.path().join(".").join("photo.jpg");
        let third = service.get_photo_histogram(&alias, &thumbs).await.unwrap();
        assert_eq!(third, first);
        assert_eq!(provider.calls(), 1);
    }

    #[tokio::test]
    async fn cache_invalidates_on_size_and_mtime_changes() {
        let dir = TempDir::new("invalidate");
        let file = dir.path().join("photo.jpg");
        fs::write(&file, b"v1").unwrap();
        let thumbs = dir.path().join("thumbs");

        let provider = Arc::new(CountingProvider::new());
        let service = HistogramService::new(provider.clone());

        let first = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 1);

        // Same path, new size.
        fs::write(&file, b"version two").unwrap();
        let second = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 2);
        assert_ne!(first, second);

        // Same path and size, new mtime.
        let handle = OpenOptions::new().write(true).open(&file).unwrap();
        handle
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000))
            .unwrap();
        let third = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 3);
        assert_ne!(second, third);

        handle
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_100))
            .unwrap();
        let fourth = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 4);
        assert_ne!(third, fourth);

        // Unchanged file now hits the refreshed entry.
        let fifth = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 4);
        assert_eq!(fifth, fourth);
    }

    #[tokio::test]
    async fn cache_evicts_least_recently_used_entry_beyond_bound() {
        let dir = TempDir::new("bound");
        let thumbs = dir.path().join("thumbs");
        let provider = Arc::new(CountingProvider::new());
        let service = HistogramService::new(provider.clone());

        let mut files = Vec::new();
        for index in 0..=MAX_CACHE_ENTRIES {
            let file = dir.path().join(format!("photo-{index}.jpg"));
            fs::write(&file, format!("pixels-{index}")).unwrap();
            files.push(file);
            service
                .get_photo_histogram(&files[index], &thumbs)
                .await
                .unwrap();
        }
        let total = MAX_CACHE_ENTRIES + 1;
        assert_eq!(provider.calls(), total);
        assert!(files.len() > 2);

        // The newest entries are still cached.
        service
            .get_photo_histogram(&files[1], &thumbs)
            .await
            .unwrap();
        assert_eq!(provider.calls(), total);

        // The oldest entry was evicted and must be recomputed.
        service
            .get_photo_histogram(&files[0], &thumbs)
            .await
            .unwrap();
        assert_eq!(provider.calls(), total + 1);

        // The recomputed entry is now cached.
        service
            .get_photo_histogram(&files[0], &thumbs)
            .await
            .unwrap();
        assert_eq!(provider.calls(), total + 1);

        // Inserting the recomputed entry evicted the next-oldest entry.
        service
            .get_photo_histogram(&files[2], &thumbs)
            .await
            .unwrap();
        assert_eq!(provider.calls(), total + 2);
    }

    #[tokio::test]
    async fn errors_are_never_cached_and_missing_files_are_clean_errors() {
        let dir = TempDir::new("errors");
        let thumbs = dir.path().join("thumbs");
        let provider = Arc::new(CountingProvider::new());
        let service = HistogramService::new(provider.clone());

        let file = dir.path().join("photo.jpg");
        fs::write(&file, b"pixels").unwrap();

        provider.set_fail(true);
        let err = service
            .get_photo_histogram(&file, &thumbs)
            .await
            .expect_err("provider failure must surface");
        assert!(matches!(err, GalleryError::Image(_)), "got {err:?}");
        assert_eq!(provider.calls(), 1);

        provider.set_fail(false);
        let ok = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 2);
        assert_eq!(ok.r[0], 2);

        // A later success is cached.
        let cached = service.get_photo_histogram(&file, &thumbs).await.unwrap();
        assert_eq!(provider.calls(), 2);
        assert_eq!(cached, ok);

        let missing = dir.path().join("missing.jpg");
        let err = service
            .get_photo_histogram(&missing, &thumbs)
            .await
            .expect_err("missing file must error");
        assert!(matches!(err, GalleryError::Io(_)), "got {err:?}");
        assert_eq!(
            provider.calls(),
            2,
            "stat failures never reach the provider"
        );

        let err = service
            .get_photo_histogram(dir.path(), &thumbs)
            .await
            .expect_err("directory must error");
        assert!(matches!(err, GalleryError::InvalidInput(_)), "got {err:?}");
        assert_eq!(provider.calls(), 2);

        let err = service
            .get_photo_histogram(Path::new(""), &thumbs)
            .await
            .expect_err("empty path must error");
        assert!(matches!(err, GalleryError::InvalidPath(_)), "got {err:?}");
        assert_eq!(provider.calls(), 2);
    }
}
