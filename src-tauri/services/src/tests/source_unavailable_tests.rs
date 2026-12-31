use super::fakes::*;
use crate::gallery_service::GalleryService;
use async_trait::async_trait;
use gallery_core::fs::{retry_transient_io, FileSystem};
use gallery_core::models::{
    classify_source_error, ColorLabel, CullFlag, FileMetadata, GalleryError, LoadingMode,
    PhotoMetadata, Result,
};
use gallery_core::repos::{CullFlagRepository, FolderStatsRepository, PhotoMarksRepository};
use std::ffi::OsString;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
enum ListingBehavior {
    Healthy,
    TransientOnce,
    SourceUnavailable { path: String, reason: String },
    DisconnectedIo,
    PermissionDenied,
}

struct SourceFakeFs {
    files: Mutex<Vec<(PathBuf, FileMetadata)>>,
    behavior: Mutex<ListingBehavior>,
    listing_attempts: AtomicUsize,
}

impl SourceFakeFs {
    fn new(files: Vec<(PathBuf, FileMetadata)>) -> Self {
        Self {
            files: Mutex::new(files),
            behavior: Mutex::new(ListingBehavior::Healthy),
            listing_attempts: AtomicUsize::new(0),
        }
    }

    fn set_behavior(&self, behavior: ListingBehavior) {
        *self.behavior.lock().unwrap() = behavior;
    }

    fn listing_attempts(&self) -> usize {
        self.listing_attempts.load(Ordering::SeqCst)
    }

    fn healthy_listing(&self, dir: &Path) -> Vec<PathBuf> {
        let files = self.files.lock().unwrap();
        files
            .iter()
            .filter(|(path, _)| path.parent() == Some(dir))
            .filter(|(path, _)| path.extension().is_some())
            .map(|(path, _)| path.clone())
            .collect()
    }

    async fn list_once(&self, dir: &Path, transient: bool) -> io::Result<Vec<PathBuf>> {
        let attempt = self.listing_attempts.fetch_add(1, Ordering::SeqCst) + 1;
        if transient && attempt == 1 {
            return Err(io::Error::new(
                ErrorKind::Interrupted,
                "transient read interrupted",
            ));
        }
        Ok(self.healthy_listing(dir))
    }

    async fn list_with_retry(&self, dir: &Path) -> Result<Vec<PathBuf>> {
        let transient = matches!(
            &*self.behavior.lock().unwrap(),
            ListingBehavior::TransientOnce
        );
        match retry_transient_io(|| self.list_once(dir, transient)).await {
            Ok(files) => Ok(files),
            Err(err) => Err(classify_listing_error(dir, err)),
        }
    }
}

fn not_found() -> GalleryError {
    GalleryError::Io(io::Error::new(ErrorKind::NotFound, "not found"))
}

fn classify_listing_error(dir: &Path, err: io::Error) -> GalleryError {
    classify_source_error(dir.to_string_lossy().into_owned(), err)
}

#[async_trait]
impl FileSystem for SourceFakeFs {
    async fn get_file_metadata(&self, path: &Path) -> Result<FileMetadata> {
        let files = self.files.lock().unwrap();
        files
            .iter()
            .find(|(listed, _)| listed == path)
            .map(|(_, metadata)| metadata.clone())
            .ok_or_else(not_found)
    }

    async fn list_images_in_dir(&self, dir: &Path) -> Result<Vec<PathBuf>> {
        let behavior = self.behavior.lock().unwrap().clone();
        match behavior {
            ListingBehavior::SourceUnavailable { path, reason } => {
                Err(GalleryError::SourceUnavailable { path, reason })
            }
            ListingBehavior::DisconnectedIo => Err(GalleryError::Io(io::Error::new(
                ErrorKind::NotConnected,
                "device not connected",
            ))),
            ListingBehavior::PermissionDenied => Err(GalleryError::Io(io::Error::new(
                ErrorKind::PermissionDenied,
                "permission denied",
            ))),
            ListingBehavior::Healthy | ListingBehavior::TransientOnce => {
                self.list_with_retry(dir).await
            }
        }
    }

    async fn list_subfolders(&self, _dir: &Path) -> Result<Vec<PathBuf>> {
        Ok(Vec::new())
    }

    async fn file_len(&self, path: &Path) -> Result<u64> {
        let files = self.files.lock().unwrap();
        files
            .iter()
            .find(|(listed, _)| listed == path)
            .map(|(_, metadata)| metadata.size)
            .ok_or_else(not_found)
    }

    async fn sync_file(&self, _path: &Path) -> Result<()> {
        Ok(())
    }

    async fn remove_file(&self, _path: &Path) -> Result<()> {
        Ok(())
    }

    async fn copy(&self, _from: &Path, _to: &Path) -> Result<u64> {
        Ok(0)
    }

    async fn rename(&self, _from: &Path, _to: &Path) -> Result<()> {
        Ok(())
    }

    async fn canonicalize(&self, path: &Path) -> Result<PathBuf> {
        Ok(path.to_path_buf())
    }

    async fn create_dir_all(&self, _path: &Path) -> Result<()> {
        Ok(())
    }

    async fn list_dir_names(&self, _dir: &Path) -> Result<Vec<OsString>> {
        Ok(Vec::new())
    }

    async fn copy_exclusive(&self, _from: &Path, _to: &Path) -> Result<u64> {
        Ok(0)
    }

    async fn rename_exclusive(&self, _from: &Path, _to: &Path) -> Result<()> {
        Ok(())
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

fn service_with(
    fs: Arc<SourceFakeFs>,
    repo: Arc<FakePhotoRepository>,
    stats_repo: Arc<FakeFolderStatsRepository>,
) -> GalleryService {
    GalleryService::new(
        repo,
        stats_repo,
        Arc::new(FakeImageProcessor),
        fs,
        Arc::new(FakeBenchmarkLogger),
        tokio::runtime::Handle::current(),
        Arc::new(FakeEventHub),
    )
}

#[tokio::test]
async fn transient_listing_failure_retries_once_and_scan_succeeds() {
    let fs = Arc::new(SourceFakeFs::new(vec![file_entry(
        "/card/IMG_0001.jpg",
        10,
        100,
    )]));
    fs.set_behavior(ListingBehavior::TransientOnce);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let stats_repo = Arc::new(FakeFolderStatsRepository::new());
    let service = service_with(fs.clone(), repo.clone(), stats_repo);

    let results = service
        .scan_folder("/card", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    assert_eq!(results.photos.len(), 1);
    assert_eq!(results.photos[0].path, "/card/IMG_0001.jpg");
    assert_eq!(fs.listing_attempts(), 2);
    assert_eq!(repo.photos.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn source_unavailable_on_rescan_preserves_cached_photos_and_user_marks() {
    let path = "/nas/album/IMG_0001.jpg";
    let fs = Arc::new(SourceFakeFs::new(vec![file_entry(path, 10, 200)]));
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let stats_repo = Arc::new(FakeFolderStatsRepository::new());
    let flags = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let marks = Arc::new(FakePhotoMarksRepository::new());
    flags.set_flag(path, CullFlag::Picked).await.unwrap();
    marks.set_rating(path, 4).await.unwrap();
    marks
        .set_label(path, Some(ColorLabel::Green))
        .await
        .unwrap();

    let service = service_with(fs.clone(), repo.clone(), stats_repo.clone());
    service
        .scan_folder("/nas/album", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap();

    let cached_before: Vec<PhotoMetadata> = repo.photos.lock().unwrap().clone();
    assert_eq!(cached_before.len(), 1);
    let stats_before = stats_repo
        .get_folder_stats("/nas/album", "/nas/album")
        .await
        .unwrap();
    let flags_before = flags.list_flags().await.unwrap();
    let marks_before = marks.list_marks().await.unwrap();
    assert_eq!(flags_before.len(), 1);
    assert_eq!(marks_before.len(), 1);

    fs.set_behavior(ListingBehavior::SourceUnavailable {
        path: "/nas/album".to_string(),
        reason: "device disconnected".to_string(),
    });

    let result = service
        .scan_folder("/nas/album", "/thumbs", LoadingMode::Sync)
        .await;
    match result {
        Err(GalleryError::SourceUnavailable { path, reason }) => {
            assert_eq!(path, "/nas/album");
            assert_eq!(reason, "device disconnected");
        }
        other => panic!("expected SourceUnavailable, got {other:?}"),
    }

    let cached_after = repo.photos.lock().unwrap().clone();
    assert_eq!(
        serde_json::to_string(&cached_after).unwrap(),
        serde_json::to_string(&cached_before).unwrap()
    );
    assert_eq!(
        stats_repo
            .get_folder_stats("/nas/album", "/nas/album")
            .await
            .unwrap(),
        stats_before
    );
    assert_eq!(flags.list_flags().await.unwrap(), flags_before);
    assert_eq!(marks.list_marks().await.unwrap(), marks_before);
}

#[tokio::test]
async fn raw_disconnect_io_is_classified_as_source_unavailable() {
    let fs = Arc::new(SourceFakeFs::new(vec![file_entry(
        "/card/IMG_0002.jpg",
        10,
        100,
    )]));
    fs.set_behavior(ListingBehavior::DisconnectedIo);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let service = service_with(fs, repo.clone(), Arc::new(FakeFolderStatsRepository::new()));

    let err = service
        .scan_folder("/card", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap_err();

    match err {
        GalleryError::SourceUnavailable { path, reason } => {
            assert_eq!(path, "/card");
            assert!(reason.contains("device not connected"), "{reason}");
        }
        other => panic!("expected SourceUnavailable, got {other:?}"),
    }
    assert!(repo.photos.lock().unwrap().is_empty());
}

#[tokio::test]
async fn permission_denied_stays_plain_io_error() {
    let fs = Arc::new(SourceFakeFs::new(vec![file_entry(
        "/locked/IMG_0003.jpg",
        10,
        100,
    )]));
    fs.set_behavior(ListingBehavior::PermissionDenied);
    let repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let service = service_with(fs, repo.clone(), Arc::new(FakeFolderStatsRepository::new()));

    let err = service
        .scan_folder("/locked", "/thumbs", LoadingMode::Sync)
        .await
        .unwrap_err();

    match err {
        GalleryError::Io(io_err) => {
            assert_eq!(io_err.kind(), ErrorKind::PermissionDenied);
        }
        other => panic!("expected Io(PermissionDenied), got {other:?}"),
    }
    assert!(repo.photos.lock().unwrap().is_empty());
}
