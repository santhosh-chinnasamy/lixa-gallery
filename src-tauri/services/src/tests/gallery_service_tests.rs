use super::fakes::*;
use crate::gallery_service::GalleryService;
use gallery_core::models::{FileMetadata, FolderStats, GalleryError, LoadingMode, PhotoMetadata};
use gallery_core::repos::FolderStatsRepository;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;

#[tokio::test]
async fn test_scan_folder_finds_new_images() {
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![(
            PathBuf::from("/pics/img1.jpg"),
            FileMetadata {
                name: "img1.jpg".to_string(),
                modified: 100,
                created: 100,
                size: 500,
            },
        )]),
        copied: Mutex::new(vec![]),
    });
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(FakeImageProcessor);
    let logger = Arc::new(FakeBenchmarkLogger);

    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor,
        fs,
        logger,
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    assert_eq!(results.photos.len(), 1);
    assert_eq!(results.photos[0].metadata.name, "img1.jpg");
    assert!(results.generation >= 1);

    // Check if it was cached in repo
    let cached = repo.photos.lock().unwrap();
    assert_eq!(cached.len(), 1);
}

#[tokio::test]
async fn test_scan_folder_groups_a_raw_jpeg_pair() {
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![
            (
                PathBuf::from("/pics/IMG_0001.CR2"),
                FileMetadata {
                    name: "IMG_0001.CR2".to_string(),
                    modified: 10,
                    created: 10,
                    size: 30,
                },
            ),
            (
                PathBuf::from("/pics/IMG_0001.jpg"),
                FileMetadata {
                    name: "IMG_0001.jpg".to_string(),
                    modified: 10,
                    created: 10,
                    size: 5,
                },
            ),
            (
                PathBuf::from("/pics/solo.NEF"),
                FileMetadata {
                    name: "solo.NEF".to_string(),
                    modified: 11,
                    created: 11,
                    size: 40,
                },
            ),
        ]),
        copied: Mutex::new(vec![]),
    });
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let service = GalleryService::new(
        repo,
        Arc::new(FakeFolderStatsRepository::new()),
        Arc::new(FakeImageProcessor),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    assert_eq!(results.photos.len(), 2);
    let pair = results
        .photos
        .iter()
        .find(|photo| photo.metadata.name == "IMG_0001.jpg")
        .unwrap();
    assert_eq!(pair.sidecar_path.as_deref(), Some("/pics/IMG_0001.CR2"));
    assert!(!pair.is_raw);
    let raw = results
        .photos
        .iter()
        .find(|photo| photo.metadata.name == "solo.NEF")
        .unwrap();
    assert!(raw.sidecar_path.is_none());
    assert!(raw.is_raw);
}

/// Returns a fixed listing per directory and records every call.
struct ListingFs {
    listings: Vec<(&'static str, Vec<&'static str>)>,
    calls: Mutex<Vec<String>>,
}

impl ListingFs {
    fn new(listings: Vec<(&'static str, Vec<&'static str>)>) -> Self {
        Self {
            listings,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl gallery_core::fs::FileSystem for ListingFs {
    async fn file_len(&self, _path: &Path) -> gallery_core::models::Result<u64> {
        Ok(0)
    }

    async fn sync_file(&self, _path: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn remove_file(&self, _path: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn get_file_metadata(&self, _path: &Path) -> gallery_core::models::Result<FileMetadata> {
        Err(gallery_core::models::GalleryError::Unknown(
            "unused".to_string(),
        ))
    }

    async fn list_images_in_dir(&self, _dir: &Path) -> gallery_core::models::Result<Vec<PathBuf>> {
        Ok(Vec::new())
    }

    async fn list_subfolders(&self, dir: &Path) -> gallery_core::models::Result<Vec<PathBuf>> {
        let key = dir.to_string_lossy().to_string();
        self.calls.lock().unwrap().push(key.clone());
        let children = self
            .listings
            .iter()
            .find(|(path, _)| *path == key)
            .map(|(_, children)| children.clone())
            .unwrap_or_default();
        Ok(children.into_iter().map(PathBuf::from).collect())
    }

    async fn copy(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<u64> {
        Ok(0)
    }

    async fn rename(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn canonicalize(&self, path: &Path) -> gallery_core::models::Result<PathBuf> {
        Ok(path.to_path_buf())
    }

    async fn create_dir_all(&self, _path: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn list_dir_names(
        &self,
        _dir: &Path,
    ) -> gallery_core::models::Result<Vec<std::ffi::OsString>> {
        Ok(Vec::new())
    }

    async fn copy_exclusive(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<u64> {
        Ok(0)
    }

    async fn rename_exclusive(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }
}

fn service_with(fs: Arc<dyn gallery_core::fs::FileSystem>) -> GalleryService {
    GalleryService::new(
        Arc::new(FakePhotoRepository {
            photos: Mutex::new(vec![]),
        }),
        Arc::new(FakeFolderStatsRepository::new()),
        Arc::new(FakeImageProcessor),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    )
}

/// Counts EXIF / convert calls so lazy scan can assert the critical path
/// does not wait on them.
struct CountingProcessor {
    convert_calls: Mutex<usize>,
    exif_calls: Mutex<usize>,
}

#[async_trait::async_trait]
impl gallery_core::image::ImageProcessor for CountingProcessor {
    async fn convert_image(
        &self,
        path: &Path,
        _thumb_dir: &str,
    ) -> gallery_core::models::Result<gallery_core::models::PhotoMetadata> {
        *self.convert_calls.lock().unwrap() += 1;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        FakeImageProcessor.convert_image(path, _thumb_dir).await
    }

    async fn read_exif(
        &self,
        path: &Path,
    ) -> gallery_core::models::Result<Option<gallery_core::models::ExifInfo>> {
        *self.exif_calls.lock().unwrap() += 1;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        FakeImageProcessor.read_exif(path).await
    }

    async fn ensure_decoded_preview(
        &self,
        source: &Path,
        cache_dir: &Path,
    ) -> gallery_core::models::Result<PathBuf> {
        FakeImageProcessor
            .ensure_decoded_preview(source, cache_dir)
            .await
    }
}

#[tokio::test]
async fn lazy_scan_returns_without_waiting_on_exif_or_convert() {
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![
            (
                PathBuf::from("/pics/a.jpg"),
                FileMetadata {
                    name: "a.jpg".to_string(),
                    modified: 1,
                    created: 1,
                    size: 10,
                },
            ),
            (
                PathBuf::from("/pics/b.jpg"),
                FileMetadata {
                    name: "b.jpg".to_string(),
                    modified: 2,
                    created: 2,
                    size: 20,
                },
            ),
        ]),
        copied: Mutex::new(vec![]),
    });
    let processor = Arc::new(CountingProcessor {
        convert_calls: Mutex::new(0),
        exif_calls: Mutex::new(0),
    });
    let events = Arc::new(RecordingEventHub {
        photos: Mutex::new(vec![]),
    });
    let service = GalleryService::new(
        Arc::new(FakePhotoRepository {
            photos: Mutex::new(vec![]),
        }),
        Arc::new(FakeFolderStatsRepository::new()),
        processor.clone(),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        events.clone(),
    );

    let started = std::time::Instant::now();
    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Lazy)
        .await
        .unwrap();
    let elapsed = started.elapsed();

    assert_eq!(results.photos.len(), 2);
    // Two 50ms EXIF/convert waits would push this well over 40ms if awaited.
    assert!(
        elapsed < std::time::Duration::from_millis(40),
        "lazy scan blocked on image work: {elapsed:?}"
    );
    assert_eq!(*processor.exif_calls.lock().unwrap(), 0);
    assert_eq!(*processor.convert_calls.lock().unwrap(), 0);

    // Background work waits for interactive idle, then converts and emits.
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    assert!(*processor.convert_calls.lock().unwrap() >= 1);
    assert!(!events.photos.lock().unwrap().is_empty());
}

#[tokio::test]
async fn folder_tree_loads_one_level_and_does_not_walk_deeper() {
    let fs = Arc::new(ListingFs::new(vec![
        ("/pics", vec!["/pics/deep", "/pics/leaf"]),
        ("/pics/deep", vec!["/pics/deep/nested"]),
        ("/pics/deep/nested", vec!["/pics/deep/nested/more"]),
        ("/pics/leaf", vec![]),
    ]));
    let service = service_with(fs.clone());

    let tree = service.get_folder_tree("/pics").await.unwrap();

    assert_eq!(tree.name, "pics");
    assert!(tree.has_children);
    assert_eq!(tree.children.len(), 2);
    assert_eq!(tree.children[0].name, "deep");
    assert_eq!(tree.children[0].path, "/pics/deep");
    assert!(tree.children[0].has_children);
    assert!(tree.children[0].children.is_empty());
    assert_eq!(tree.children[1].name, "leaf");
    assert!(!tree.children[1].has_children);
    assert!(tree.children[1].children.is_empty());

    // Probes the opened folder and its immediate children, then stops.
    // The old recursion would also have listed `nested` and `more`.
    assert_eq!(
        fs.calls(),
        vec![
            "/pics".to_string(),
            "/pics/deep".to_string(),
            "/pics/leaf".to_string(),
        ]
    );
}

#[tokio::test]
async fn folder_tree_returns_when_a_child_points_back_at_its_parent() {
    let fs = Arc::new(ListingFs::new(vec![
        ("/loop", vec!["/loop/child"]),
        ("/loop/child", vec!["/loop"]),
    ]));
    let service = service_with(fs.clone());

    let tree = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        service.get_folder_tree("/loop"),
    )
    .await
    .expect("folder tree walked a cycle")
    .unwrap();

    assert_eq!(tree.children.len(), 1);
    assert_eq!(tree.children[0].path, "/loop/child");
    assert!(tree.children[0].children.is_empty());
    assert_eq!(
        fs.calls(),
        vec!["/loop".to_string(), "/loop/child".to_string()]
    );
}

struct ColdRawPreviewProcessor;

#[async_trait::async_trait]
impl gallery_core::image::ImageProcessor for ColdRawPreviewProcessor {
    async fn convert_image(
        &self,
        path: &Path,
        _thumb_dir: &str,
    ) -> gallery_core::models::Result<gallery_core::models::PhotoMetadata> {
        Ok(gallery_core::models::PhotoMetadata {
            metadata: FileMetadata {
                name: path.file_name().unwrap().to_string_lossy().to_string(),
                modified: 10,
                created: 10,
                size: 30,
            },
            thumbnail_path: "/thumbs/raw.webp".to_string(),
            path: path.to_string_lossy().to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: Some("/thumbs/raw-preview.webp".to_string()),
            exif: None,
            is_raw: true,
            unreadable_reason: None,
        })
    }

    async fn read_exif(
        &self,
        _file_path: &Path,
    ) -> gallery_core::models::Result<Option<gallery_core::models::ExifInfo>> {
        Ok(None)
    }

    async fn ensure_decoded_preview(
        &self,
        _source: &Path,
        _cache_dir: &Path,
    ) -> gallery_core::models::Result<std::path::PathBuf> {
        Err(gallery_core::models::GalleryError::Image(
            "RAW containers must go through materialization".to_string(),
        ))
    }
}

#[tokio::test]
async fn cold_raw_preview_uses_materialization_not_raw_image_open() {
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![(
            PathBuf::from("/pics/shot.CR2"),
            FileMetadata {
                name: "shot.CR2".to_string(),
                modified: 10,
                created: 10,
                size: 30,
            },
        )]),
        copied: Mutex::new(vec![]),
    });
    let service = GalleryService::new(
        Arc::new(FakePhotoRepository {
            photos: Mutex::new(vec![]),
        }),
        Arc::new(FakeFolderStatsRepository::new()),
        Arc::new(ColdRawPreviewProcessor),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let preview = service
        .get_or_create_preview(Path::new("/pics/shot.CR2"), "/thumbs")
        .await
        .expect("cold RAW must render through materialization");
    assert_eq!(preview, "/thumbs/raw-preview.webp");
}

struct ScanFs {
    files: Mutex<Vec<(PathBuf, FileMetadata)>>,
    stat_failures: Vec<PathBuf>,
    bump_generation_on_stat: Mutex<Option<gallery_core::work_scheduler::ImageWorkScheduler>>,
}

#[async_trait::async_trait]
impl gallery_core::fs::FileSystem for ScanFs {
    async fn get_file_metadata(&self, path: &Path) -> gallery_core::models::Result<FileMetadata> {
        let bump = self.bump_generation_on_stat.lock().unwrap().take();
        if let Some(scheduler) = bump {
            scheduler.begin_generation().await;
        }
        if self.stat_failures.iter().any(|failure| failure == path) {
            return Err(GalleryError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "permission denied",
            )));
        }
        let files = self.files.lock().unwrap();
        files
            .iter()
            .find(|(listed, _)| listed == path)
            .map(|(_, metadata)| metadata.clone())
            .ok_or_else(|| {
                GalleryError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "not found",
                ))
            })
    }

    async fn list_images_in_dir(&self, dir: &Path) -> gallery_core::models::Result<Vec<PathBuf>> {
        let files = self.files.lock().unwrap();
        Ok(files
            .iter()
            .filter(|(path, _)| path.parent() == Some(dir))
            .filter(|(path, _)| path.extension().is_some())
            .map(|(path, _)| path.clone())
            .collect())
    }

    async fn list_subfolders(&self, _dir: &Path) -> gallery_core::models::Result<Vec<PathBuf>> {
        Ok(Vec::new())
    }

    async fn file_len(&self, path: &Path) -> gallery_core::models::Result<u64> {
        let files = self.files.lock().unwrap();
        files
            .iter()
            .find(|(listed, _)| listed == path)
            .map(|(_, metadata)| metadata.size)
            .ok_or_else(|| {
                GalleryError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "not found",
                ))
            })
    }

    async fn sync_file(&self, _path: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn remove_file(&self, _path: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn copy(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<u64> {
        Ok(0)
    }

    async fn rename(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn canonicalize(&self, path: &Path) -> gallery_core::models::Result<PathBuf> {
        Ok(path.to_path_buf())
    }

    async fn create_dir_all(&self, _path: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }

    async fn list_dir_names(
        &self,
        _dir: &Path,
    ) -> gallery_core::models::Result<Vec<std::ffi::OsString>> {
        Ok(Vec::new())
    }

    async fn copy_exclusive(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<u64> {
        Ok(0)
    }

    async fn rename_exclusive(&self, _from: &Path, _to: &Path) -> gallery_core::models::Result<()> {
        Ok(())
    }
}

struct TestProcessor {
    failing: Mutex<Vec<String>>,
    missing_source: Mutex<Vec<String>>,
    missing_io: Mutex<Vec<String>>,
    convert_calls: Mutex<usize>,
}

impl TestProcessor {
    fn new(failing: &[&str]) -> Self {
        Self {
            failing: Mutex::new(failing.iter().map(|path| (*path).to_string()).collect()),
            missing_source: Mutex::new(Vec::new()),
            missing_io: Mutex::new(Vec::new()),
            convert_calls: Mutex::new(0),
        }
    }

    fn set_failing(&self, failing: &[&str]) {
        *self.failing.lock().unwrap() = failing.iter().map(|path| (*path).to_string()).collect();
    }

    /// Paths whose materialize must fail with a missing-source error
    /// (drive disconnected / file gone), never a per-file corruption.
    fn set_missing_source(&self, paths: &[&str]) {
        *self.missing_source.lock().unwrap() =
            paths.iter().map(|path| (*path).to_string()).collect();
    }

    /// Paths whose materialize fails with a raw `NotFound` I/O error.
    /// `from_raw_os_error(2)` (ENOENT, `(os error 2)` on unix and Windows
    /// alike) is exactly what infra surfaces when a file/dir disappears
    /// underneath a running scan.
    fn set_missing_io(&self, paths: &[&str]) {
        *self.missing_io.lock().unwrap() = paths.iter().map(|path| (*path).to_string()).collect();
    }

    fn convert_count(&self) -> usize {
        *self.convert_calls.lock().unwrap()
    }
}

#[async_trait::async_trait]
impl gallery_core::image::ImageProcessor for TestProcessor {
    async fn convert_image(
        &self,
        path: &Path,
        thumb_dir: &str,
    ) -> gallery_core::models::Result<PhotoMetadata> {
        *self.convert_calls.lock().unwrap() += 1;
        let path_str = path.to_string_lossy().to_string();
        if self
            .missing_source
            .lock()
            .unwrap()
            .iter()
            .any(|missing| missing == &path_str)
        {
            return Err(GalleryError::SourceUnavailable {
                path: path_str,
                reason: "device disconnected".to_string(),
            });
        }
        if self
            .missing_io
            .lock()
            .unwrap()
            .iter()
            .any(|missing| missing == &path_str)
        {
            return Err(GalleryError::Io(std::io::Error::from_raw_os_error(2)));
        }
        if self
            .failing
            .lock()
            .unwrap()
            .iter()
            .any(|failing| failing == &path_str)
        {
            return Err(GalleryError::Image(format!(
                "failed to decode {path_str}: corrupt header"
            )));
        }
        FakeImageProcessor.convert_image(path, thumb_dir).await
    }

    async fn read_exif(
        &self,
        path: &Path,
    ) -> gallery_core::models::Result<Option<gallery_core::models::ExifInfo>> {
        FakeImageProcessor.read_exif(path).await
    }

    async fn ensure_decoded_preview(
        &self,
        source: &Path,
        cache_dir: &Path,
    ) -> gallery_core::models::Result<PathBuf> {
        FakeImageProcessor
            .ensure_decoded_preview(source, cache_dir)
            .await
    }
}

fn file_entry(path: &str, modified: u64, size: u64) -> (PathBuf, FileMetadata) {
    let name = Path::new(path)
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    (
        PathBuf::from(path),
        FileMetadata {
            name,
            modified,
            created: modified,
            size,
        },
    )
}

fn scan_fs(files: Vec<(PathBuf, FileMetadata)>, stat_failures: Vec<PathBuf>) -> Arc<ScanFs> {
    Arc::new(ScanFs {
        files: Mutex::new(files),
        stat_failures,
        bump_generation_on_stat: Mutex::new(None),
    })
}

#[tokio::test]
async fn sync_scan_keeps_valid_stat_failed_and_decode_failed_files() {
    let fs = scan_fs(
        vec![
            file_entry("/pics/good.jpg", 10, 100),
            file_entry("/pics/unreadable-stat.jpg", 10, 50),
            file_entry("/pics/corrupt.jpg", 10, 70),
        ],
        vec![PathBuf::from("/pics/unreadable-stat.jpg")],
    );
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&["/pics/corrupt.jpg"]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor,
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    assert_eq!(results.photos.len(), 3);

    let good = results
        .photos
        .iter()
        .find(|photo| photo.path == "/pics/good.jpg")
        .unwrap();
    assert!(good.unreadable_reason.is_none());
    assert_eq!(good.thumbnail_path, "thumb");

    let stat_failed = results
        .photos
        .iter()
        .find(|photo| photo.path == "/pics/unreadable-stat.jpg")
        .unwrap();
    let stat_reason = stat_failed
        .unreadable_reason
        .as_deref()
        .expect("stat failure reason");
    assert!(stat_reason.contains("permission denied"), "{stat_reason}");
    assert_eq!(stat_failed.metadata.name, "unreadable-stat.jpg");
    assert_eq!(stat_failed.metadata.modified, 0);
    assert_eq!(stat_failed.metadata.size, 0);
    assert!(stat_failed.thumbnail_path.is_empty());

    let decode_failed = results
        .photos
        .iter()
        .find(|photo| photo.path == "/pics/corrupt.jpg")
        .unwrap();
    let decode_reason = decode_failed
        .unreadable_reason
        .as_deref()
        .expect("decode failure reason");
    assert!(decode_reason.contains("corrupt header"), "{decode_reason}");
    assert!(decode_failed.thumbnail_path.is_empty());

    let persisted = repo.photos.lock().unwrap();
    assert_eq!(persisted.len(), 3);
    let persisted_stat = persisted
        .iter()
        .find(|photo| photo.path == "/pics/unreadable-stat.jpg")
        .unwrap();
    assert_eq!(
        persisted_stat.unreadable_reason.as_deref(),
        Some(stat_reason)
    );
    let persisted_decode = persisted
        .iter()
        .find(|photo| photo.path == "/pics/corrupt.jpg")
        .unwrap();
    assert_eq!(
        persisted_decode.unreadable_reason.as_deref(),
        Some(decode_reason)
    );
}

#[tokio::test]
async fn lazy_scan_persists_and_emits_unreadable_decode_failures() {
    let fs = scan_fs(
        vec![
            file_entry("/pics/good.jpg", 1, 10),
            file_entry("/pics/corrupt.jpg", 2, 20),
        ],
        vec![],
    );
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let events = Arc::new(RecordingEventHub {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&["/pics/corrupt.jpg"]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor,
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        events.clone(),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Lazy)
        .await
        .unwrap();
    assert_eq!(results.photos.len(), 2);

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let done = {
            let photos = repo.photos.lock().unwrap();
            let corrupt = photos.iter().any(|photo| {
                photo.path == "/pics/corrupt.jpg" && photo.unreadable_reason.is_some()
            });
            let good = photos.iter().any(|photo| {
                photo.path == "/pics/good.jpg"
                    && photo.unreadable_reason.is_none()
                    && photo.thumbnail_path == "thumb"
            });
            corrupt && good
        };
        if done {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "background work did not persist expected photos"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    {
        let persisted = repo.photos.lock().unwrap();
        let corrupt = persisted
            .iter()
            .find(|photo| photo.path == "/pics/corrupt.jpg")
            .unwrap();
        assert!(corrupt
            .unreadable_reason
            .as_deref()
            .unwrap()
            .contains("corrupt header"));
        assert!(corrupt.thumbnail_path.is_empty());
        let good = persisted
            .iter()
            .find(|photo| photo.path == "/pics/good.jpg")
            .unwrap();
        assert!(good.unreadable_reason.is_none());
        assert_eq!(good.thumbnail_path, "thumb");
    }

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        {
            let emitted = events.photos.lock().unwrap();
            let saw_bad = emitted.iter().any(|photo| {
                photo.path == "/pics/corrupt.jpg" && photo.unreadable_reason.is_some()
            });
            let saw_good = emitted
                .iter()
                .any(|photo| photo.path == "/pics/good.jpg" && photo.unreadable_reason.is_none());
            if saw_bad && saw_good {
                break;
            }
        }
        assert!(
            std::time::Instant::now() < deadline,
            "background work did not emit expected photos"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn unchanged_cached_unreadable_file_does_not_redecode() {
    let fs = scan_fs(vec![file_entry("/pics/broken.jpg", 100, 500)], vec![]);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![PhotoMetadata {
            metadata: FileMetadata {
                name: "broken.jpg".to_string(),
                modified: 100,
                created: 100,
                size: 500,
            },
            thumbnail_path: String::new(),
            path: "/pics/broken.jpg".to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: Some("corrupt header".to_string()),
        }]),
    });
    let processor = Arc::new(TestProcessor::new(&["/pics/broken.jpg"]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor.clone(),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    assert_eq!(results.photos.len(), 1);
    assert_eq!(
        results.photos[0].unreadable_reason.as_deref(),
        Some("corrupt header")
    );
    assert_eq!(processor.convert_count(), 0);
    let persisted = repo.photos.lock().unwrap();
    assert_eq!(persisted.len(), 1);
    assert_eq!(
        persisted[0].unreadable_reason.as_deref(),
        Some("corrupt header")
    );
}

#[tokio::test]
async fn changed_unreadable_file_is_retried_and_clears_reason() {
    let fs = scan_fs(vec![file_entry("/pics/repair.jpg", 100, 500)], vec![]);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&["/pics/repair.jpg"]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor.clone(),
        fs.clone(),
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let first = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();
    assert_eq!(first.photos.len(), 1);
    assert!(first.photos[0]
        .unreadable_reason
        .as_deref()
        .unwrap()
        .contains("corrupt header"));
    assert!(repo.photos.lock().unwrap()[0].unreadable_reason.is_some());

    // The file is repaired: mtime changes and decoding now succeeds.
    fs.files.lock().unwrap()[0].1.modified = 200;
    processor.set_failing(&[]);

    let second = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();
    assert_eq!(second.photos.len(), 1);
    assert!(second.photos[0].unreadable_reason.is_none());
    assert_eq!(second.photos[0].thumbnail_path, "thumb");
    assert_eq!(processor.convert_count(), 2);

    let persisted = repo.photos.lock().unwrap();
    assert_eq!(persisted.len(), 1);
    assert!(persisted[0].unreadable_reason.is_none());
}

#[tokio::test]
async fn cancelled_sync_scan_does_not_record_unreadable_reason() {
    let fs = scan_fs(vec![file_entry("/pics/late.jpg", 10, 100)], vec![]);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&[]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor.clone(),
        fs.clone(),
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    // Simulate a folder switch between scanning and scheduling decode work.
    *fs.bump_generation_on_stat.lock().unwrap() = Some(service.scheduler().clone());

    let result = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await;

    assert!(matches!(result, Err(GalleryError::Cancelled)));
    assert_eq!(processor.convert_count(), 0);
    let persisted = repo.photos.lock().unwrap();
    assert!(persisted.is_empty());
    assert!(persisted
        .iter()
        .all(|photo| photo.unreadable_reason.is_none()));
}

#[tokio::test]
async fn scan_folder_records_sidecar_size_and_direct_folder_stats() {
    let fs = scan_fs(
        vec![
            file_entry("/pics/IMG_0001.jpg", 10, 5),
            file_entry("/pics/IMG_0001.CR2", 10, 30),
            file_entry("/pics/IMG_0002.HEIC", 11, 9),
            file_entry("/pics/solo.jpg", 12, 7),
            file_entry("/pics/sub/nested.jpg", 13, 100),
        ],
        vec![],
    );
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let stats_repo = Arc::new(FakeFolderStatsRepository::new());
    let service = GalleryService::new(
        repo.clone(),
        stats_repo.clone(),
        Arc::new(TestProcessor::new(&[])),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    let pair = results
        .photos
        .iter()
        .find(|photo| photo.path == "/pics/IMG_0001.jpg")
        .unwrap();
    assert_eq!(pair.sidecar_path.as_deref(), Some("/pics/IMG_0001.CR2"));
    assert_eq!(pair.sidecar_size, 30);
    let solo = results
        .photos
        .iter()
        .find(|photo| photo.path == "/pics/solo.jpg")
        .unwrap();
    assert!(solo.sidecar_path.is_none());
    assert_eq!(solo.sidecar_size, 0);

    let persisted_pair = repo
        .photos
        .lock()
        .unwrap()
        .iter()
        .find(|photo| photo.path == "/pics/IMG_0001.jpg")
        .cloned()
        .unwrap();
    assert_eq!(persisted_pair.sidecar_size, 30);

    let stats = stats_repo
        .get_folder_stats("/pics", "/pics")
        .await
        .unwrap()
        .expect("scan persists direct folder stats");
    assert_eq!(stats.frame_count, 3);
    assert_eq!(stats.file_count, 4);
    assert_eq!(stats.total_bytes, 5 + 30 + 9 + 7);
    assert_eq!(stats.pair_count, 1);
    assert_eq!(stats.heic_count, 1);
    assert!(stats.updated_at > 0);
    // Nested subfolders are not part of the direct stats.
    let rows = stats_repo.rows.lock().unwrap();
    assert!(!rows.contains_key(&("/pics".to_string(), "/pics/sub".to_string())));
}

#[tokio::test]
async fn refresh_folder_stats_is_non_recursive_and_does_not_decode() {
    let fs = scan_fs(
        vec![
            file_entry("/root/album/a.jpg", 10, 10),
            file_entry("/root/album/b.jpg", 10, 4),
            file_entry("/root/album/b.CR2", 10, 20),
            file_entry("/root/album/sub/deep.jpg", 10, 999),
        ],
        vec![],
    );
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let stats_repo = Arc::new(FakeFolderStatsRepository::new());
    let processor = Arc::new(TestProcessor::new(&[]));
    let service = GalleryService::new(
        repo,
        stats_repo.clone(),
        processor.clone(),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let stats = service
        .refresh_folder_stats("/root", "/root/album")
        .await
        .unwrap();

    assert_eq!(stats.frame_count, 2);
    assert_eq!(stats.file_count, 3);
    assert_eq!(stats.total_bytes, 10 + 4 + 20);
    assert_eq!(stats.pair_count, 1);
    assert_eq!(stats.heic_count, 0);
    assert!(stats.updated_at > 0);
    assert_eq!(processor.convert_count(), 0);

    assert_eq!(
        stats_repo
            .get_folder_stats("/root", "/root/album")
            .await
            .unwrap(),
        Some(stats)
    );
    let rows = stats_repo.rows.lock().unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!rows.contains_key(&("/root".to_string(), "/root/album/sub".to_string())));
}

#[tokio::test]
async fn folder_tree_attaches_cached_stats_and_relative_paths() {
    let fs = Arc::new(ListingFs::new(vec![
        ("/pics", vec!["/pics/deep", "/pics/leaf"]),
        ("/pics/deep", vec!["/pics/deep/nested"]),
        ("/pics/deep/nested", vec!["/pics/deep/nested/more"]),
        ("/pics/leaf", vec![]),
    ]));
    let stats = |frame_count: u64, total_bytes: u64, updated_at: i64| FolderStats {
        frame_count,
        file_count: frame_count,
        total_bytes,
        pair_count: 0,
        heic_count: 0,
        updated_at,
    };
    let stats_repo = Arc::new(FakeFolderStatsRepository::new());
    {
        let mut rows = stats_repo.rows.lock().unwrap();
        rows.insert(("/pics".to_string(), "/pics".to_string()), stats(1, 100, 5));
        rows.insert(
            ("/pics".to_string(), "/pics/deep".to_string()),
            stats(2, 200, 6),
        );
        rows.insert(
            ("/pics".to_string(), "/pics/leaf".to_string()),
            stats(3, 300, 7),
        );
        rows.insert(
            ("/pics".to_string(), "/pics/deep/nested".to_string()),
            stats(9, 900, 8),
        );
    }
    let service = GalleryService::new(
        Arc::new(FakePhotoRepository {
            photos: Mutex::new(vec![]),
        }),
        stats_repo,
        Arc::new(FakeImageProcessor),
        fs.clone(),
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let tree = service.get_folder_tree("/pics").await.unwrap();

    assert_eq!(tree.stats, Some(stats(15, 1500, 8)));
    assert_eq!(tree.relative_path.as_deref(), Some(""));
    assert_eq!(tree.children.len(), 2);

    let deep = &tree.children[0];
    assert_eq!(deep.name, "deep");
    assert_eq!(deep.stats, Some(stats(11, 1100, 8)));
    assert_eq!(deep.relative_path.as_deref(), Some("deep"));
    assert!(deep.has_children);
    assert!(deep.children.is_empty());

    let leaf = &tree.children[1];
    assert_eq!(leaf.name, "leaf");
    assert_eq!(leaf.stats, Some(stats(3, 300, 7)));
    assert_eq!(leaf.relative_path.as_deref(), Some("leaf"));
    assert!(!leaf.has_children);
    assert!(leaf.children.is_empty());

    assert_eq!(
        fs.calls(),
        vec![
            "/pics".to_string(),
            "/pics/deep".to_string(),
            "/pics/leaf".to_string(),
        ]
    );
}

/// Seed a cached DB row, as a previous warm session would have stored it.
fn cached_row(path: &str, modified: u64, size: u64, thumbnail_path: &str) -> PhotoMetadata {
    PhotoMetadata {
        metadata: FileMetadata {
            name: Path::new(path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            modified,
            created: modified,
            size,
        },
        thumbnail_path: thumbnail_path.to_string(),
        path: path.to_string(),
        sidecar_path: None,
        sidecar_size: 0,
        preview_path: None,
        exif: None,
        is_raw: false,
        unreadable_reason: None,
    }
}

fn row_for<'a>(rows: &'a [PhotoMetadata], path: &str) -> &'a PhotoMetadata {
    rows.iter()
        .find(|row| row.path == path)
        .unwrap_or_else(|| panic!("missing persisted row for {path}"))
}

// Regression tests for the two materialize persistence rules:
// (a) genuine per-file decode corruption on an existing readable file must
//     persist `unreadable_reason` (and flush for small folders), and
// (b) a `SourceUnavailable` / missing-source error during materialize must
//     NEVER overwrite an existing photo row (scan_folder invariant: a
//     disconnected source leaves photos, cull flags, and marks intact).

#[tokio::test]
async fn sync_materialize_persists_unreadable_reason_for_corrupt_existing_row() {
    let fs = scan_fs(vec![file_entry("/pics/corrupt_01.jpg", 2, 20)], vec![]);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![cached_row("/pics/corrupt_01.jpg", 2, 20, "thumb-old")]),
    });
    let processor = Arc::new(TestProcessor::new(&["/pics/corrupt_01.jpg"]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor,
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();
    let photo = row_for(&results.photos, "/pics/corrupt_01.jpg");
    let reason = photo
        .unreadable_reason
        .as_deref()
        .expect("corrupt file shows as unreadable");
    assert!(reason.contains("corrupt header"), "{reason}");

    let persisted = repo.photos.lock().unwrap();
    let row = row_for(&persisted, "/pics/corrupt_01.jpg");
    assert_eq!(row.unreadable_reason.as_deref(), Some(reason));
    assert!(row.thumbnail_path.is_empty());
}

#[tokio::test]
async fn background_materialize_persists_unreadable_for_small_folder_flush() {
    // Two files: below FLUSH_EVERY (64), so the only write happens in the
    // final flush_chunk at the end of spawn_background_work. The corrupt
    // row must be flushed there, not silently dropped.
    let fs = scan_fs(
        vec![
            file_entry("/pics/corrupt_01.jpg", 2, 20),
            file_entry("/pics/ok.jpg", 3, 30),
        ],
        vec![],
    );
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![cached_row("/pics/corrupt_01.jpg", 2, 20, "thumb-old")]),
    });
    let events = Arc::new(RecordingEventHub {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&["/pics/corrupt_01.jpg"]));
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor,
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        events.clone(),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Lazy)
        .await
        .unwrap();
    // Progressive loading: the scan itself reports no verdict yet.
    assert!(results
        .photos
        .iter()
        .all(|photo| photo.unreadable_reason.is_none()));

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let done = {
            let rows = repo.photos.lock().unwrap();
            let corrupt_flushed = rows
                .iter()
                .any(|row| row.path == "/pics/corrupt_01.jpg" && row.unreadable_reason.is_some());
            let good_flushed = rows
                .iter()
                .any(|row| row.path == "/pics/ok.jpg" && row.thumbnail_path == "thumb");
            corrupt_flushed && good_flushed
        };
        if done {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "background work did not flush the small-folder chunk"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    let rows = repo.photos.lock().unwrap();
    let corrupt = row_for(&rows, "/pics/corrupt_01.jpg");
    let reason = corrupt.unreadable_reason.as_deref().unwrap();
    assert!(reason.contains("corrupt header"), "{reason}");
    assert!(corrupt.thumbnail_path.is_empty());

    let emitted = events.photos.lock().unwrap();
    assert!(emitted.iter().any(|photo| {
        photo.path == "/pics/corrupt_01.jpg" && photo.unreadable_reason.is_some()
    }));
}

#[tokio::test]
async fn sync_materialize_source_unavailable_keeps_cached_row_intact() {
    let fs = scan_fs(vec![file_entry("/pics/keep.jpg", 100, 500)], vec![]);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![cached_row("/pics/keep.jpg", 100, 500, "thumb-old")]),
    });
    let events = Arc::new(RecordingEventHub {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&[]));
    processor.set_missing_source(&["/pics/keep.jpg"]);
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor.clone(),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        events.clone(),
    );

    let results = service
        .scan_folder("/pics", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    // The disconnected file is skipped, not presented as a permanent verdict.
    assert!(results
        .photos
        .iter()
        .all(|photo| photo.path != "/pics/keep.jpg"));
    assert_eq!(processor.convert_count(), 1);

    let persisted = repo.photos.lock().unwrap();
    assert_eq!(persisted.len(), 1);
    let row = row_for(&persisted, "/pics/keep.jpg");
    assert!(
        row.unreadable_reason.is_none(),
        "missing source must not rewrite the cached row: {:?}",
        row.unreadable_reason
    );
    assert_eq!(row.thumbnail_path, "thumb-old");
    drop(persisted);
    assert!(events.photos.lock().unwrap().is_empty());
}

#[tokio::test]
async fn background_materialize_missing_source_io_keeps_cached_row_intact() {
    // `NotFound` io errors are how infra reports a file whose drive or
    // parent folder disappeared after listing; they must not corrupt rows.
    let fs = scan_fs(
        vec![
            file_entry("/pics/good.jpg", 1, 10),
            file_entry("/pics/keep.jpg", 100, 500),
        ],
        vec![],
    );
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![cached_row("/pics/keep.jpg", 100, 500, "thumb-old")]),
    });
    let events = Arc::new(RecordingEventHub {
        photos: Mutex::new(vec![]),
    });
    let processor = Arc::new(TestProcessor::new(&[]));
    processor.set_missing_io(&["/pics/keep.jpg"]);
    let service = GalleryService::new(
        repo.clone(),
        Arc::new(FakeFolderStatsRepository::new()),
        processor.clone(),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        events.clone(),
    );

    service
        .scan_folder("/pics", "/thumbs", LoadingMode::Lazy)
        .await
        .unwrap();

    // The healthy file flushes only after the materialize stream fully
    // drained, so once it is visible the keep.jpg decision is final.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let flushed = {
            let rows = repo.photos.lock().unwrap();
            rows.iter()
                .any(|row| row.path == "/pics/good.jpg" && row.thumbnail_path == "thumb")
        };
        if flushed {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "background work did not flush the healthy file"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }

    let rows = repo.photos.lock().unwrap();
    let row = row_for(&rows, "/pics/keep.jpg");
    assert!(
        row.unreadable_reason.is_none(),
        "missing source must not rewrite the cached row: {:?}",
        row.unreadable_reason
    );
    assert_eq!(row.thumbnail_path, "thumb-old");

    let emitted = events.photos.lock().unwrap();
    assert!(emitted
        .iter()
        .all(|photo| { photo.path != "/pics/keep.jpg" || photo.unreadable_reason.is_none() }));
}
