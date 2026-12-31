use crate::hash_service::HashService;
use async_trait::async_trait;
use gallery_core::fs::FileSystem;
use gallery_core::models::{FileMetadata, GalleryError, PhotoHash, Result};
use gallery_core::phash::ThumbnailHasher;
use gallery_core::repos::{PhotoHashRecord, PhotoHashRepository};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

struct FakePhotoHashRepository {
    rows: Mutex<HashMap<String, PhotoHashRecord>>,
    prefixes: Mutex<Vec<String>>,
    upserts: Mutex<Vec<(Vec<PhotoHashRecord>, i64)>>,
}

impl FakePhotoHashRepository {
    fn new() -> Self {
        Self {
            rows: Mutex::new(HashMap::new()),
            prefixes: Mutex::new(Vec::new()),
            upserts: Mutex::new(Vec::new()),
        }
    }

    fn seed(&self, record: PhotoHashRecord) {
        self.rows
            .lock()
            .unwrap()
            .insert(record.path.clone(), record);
    }

    fn prefixes(&self) -> Vec<String> {
        self.prefixes.lock().unwrap().clone()
    }

    fn upserts(&self) -> Vec<(Vec<PhotoHashRecord>, i64)> {
        self.upserts.lock().unwrap().clone()
    }
}

#[async_trait]
impl PhotoHashRepository for FakePhotoHashRepository {
    async fn get_hashes_for_prefix(&self, prefix: &str) -> Result<Vec<PhotoHashRecord>> {
        self.prefixes.lock().unwrap().push(prefix.to_string());
        let rows = self.rows.lock().unwrap();
        let mut result: Vec<PhotoHashRecord> = rows
            .values()
            .filter(|row| row.path.starts_with(prefix))
            .cloned()
            .collect();
        result.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(result)
    }

    async fn upsert_hashes_batch(
        &self,
        records: &[PhotoHashRecord],
        updated_at: i64,
    ) -> Result<()> {
        let mut rows = self.rows.lock().unwrap();
        for record in records {
            rows.insert(record.path.clone(), record.clone());
        }
        self.upserts
            .lock()
            .unwrap()
            .push((records.to_vec(), updated_at));
        Ok(())
    }
}

struct FakeThumbnailHasher {
    hashes: Mutex<HashMap<String, String>>,
    calls: Mutex<Vec<(PathBuf, u64, u64)>>,
}

impl FakeThumbnailHasher {
    fn new() -> Self {
        Self {
            hashes: Mutex::new(HashMap::new()),
            calls: Mutex::new(Vec::new()),
        }
    }

    fn set_hash(&self, path: &str, dhash: &str) {
        self.hashes
            .lock()
            .unwrap()
            .insert(path.to_string(), dhash.to_string());
    }

    fn calls(&self) -> Vec<(PathBuf, u64, u64)> {
        self.calls.lock().unwrap().clone()
    }
}

impl ThumbnailHasher for FakeThumbnailHasher {
    fn hash_thumbnail(
        &self,
        source_path: &Path,
        _thumb_dir: &Path,
        mtime_secs: u64,
        size: u64,
    ) -> Result<Option<String>> {
        self.calls
            .lock()
            .unwrap()
            .push((source_path.to_path_buf(), mtime_secs, size));
        Ok(self
            .hashes
            .lock()
            .unwrap()
            .get(&source_path.to_string_lossy().into_owned())
            .cloned())
    }
}

struct FakeHashFileSystem {
    listed: Mutex<Vec<PathBuf>>,
    metadata: Mutex<HashMap<PathBuf, FileMetadata>>,
    failing_stats: Mutex<HashSet<PathBuf>>,
}

impl FakeHashFileSystem {
    fn new() -> Self {
        Self {
            listed: Mutex::new(Vec::new()),
            metadata: Mutex::new(HashMap::new()),
            failing_stats: Mutex::new(HashSet::new()),
        }
    }

    fn add(&self, path: &str, modified: u64, size: u64) {
        let path = PathBuf::from(path);
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_string();
        self.listed.lock().unwrap().push(path.clone());
        self.metadata.lock().unwrap().insert(
            path,
            FileMetadata {
                name,
                modified,
                created: modified,
                size,
            },
        );
    }

    fn add_failing_stat(&self, path: &str) {
        let path = PathBuf::from(path);
        self.listed.lock().unwrap().push(path.clone());
        self.failing_stats.lock().unwrap().insert(path);
    }
}

#[async_trait]
impl FileSystem for FakeHashFileSystem {
    async fn get_file_metadata(&self, path: &Path) -> Result<FileMetadata> {
        if self.failing_stats.lock().unwrap().contains(path) {
            return Err(GalleryError::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "stat failed",
            )));
        }
        self.metadata
            .lock()
            .unwrap()
            .get(path)
            .cloned()
            .ok_or_else(|| {
                GalleryError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "not found",
                ))
            })
    }

    async fn list_images_in_dir(&self, dir: &Path) -> Result<Vec<PathBuf>> {
        let dir = dir.to_path_buf();
        Ok(self
            .listed
            .lock()
            .unwrap()
            .iter()
            .filter(|path| path.parent() == Some(dir.as_path()))
            .cloned()
            .collect())
    }

    async fn list_subfolders(&self, _dir: &Path) -> Result<Vec<PathBuf>> {
        unimplemented!("not used by hash service tests")
    }

    async fn copy(&self, _from: &Path, _to: &Path) -> Result<u64> {
        unimplemented!("not used by hash service tests")
    }

    async fn rename(&self, _from: &Path, _to: &Path) -> Result<()> {
        unimplemented!("not used by hash service tests")
    }

    async fn canonicalize(&self, path: &Path) -> Result<PathBuf> {
        Ok(path.to_path_buf())
    }

    async fn create_dir_all(&self, _path: &Path) -> Result<()> {
        unimplemented!("not used by hash service tests")
    }

    async fn list_dir_names(&self, _dir: &Path) -> Result<Vec<OsString>> {
        unimplemented!("not used by hash service tests")
    }

    async fn copy_exclusive(&self, _from: &Path, _to: &Path) -> Result<u64> {
        unimplemented!("not used by hash service tests")
    }

    async fn rename_exclusive(&self, _from: &Path, _to: &Path) -> Result<()> {
        unimplemented!("not used by hash service tests")
    }

    async fn file_len(&self, _path: &Path) -> Result<u64> {
        unimplemented!("not used by hash service tests")
    }

    async fn sync_file(&self, _path: &Path) -> Result<()> {
        unimplemented!("not used by hash service tests")
    }

    async fn remove_file(&self, _path: &Path) -> Result<()> {
        unimplemented!("not used by hash service tests")
    }
}

fn setup() -> (
    Arc<FakePhotoHashRepository>,
    Arc<FakeThumbnailHasher>,
    Arc<FakeHashFileSystem>,
    HashService,
) {
    let repo = Arc::new(FakePhotoHashRepository::new());
    let hasher = Arc::new(FakeThumbnailHasher::new());
    let fs = Arc::new(FakeHashFileSystem::new());
    let service = HashService::new(repo.clone(), hasher.clone(), fs.clone());
    (repo, hasher, fs, service)
}

#[tokio::test]
async fn returns_cached_hash_without_reinvoking_hasher_when_mtime_and_size_match() {
    let (repo, hasher, fs, service) = setup();
    fs.add("/photos/a.jpg", 100, 200);
    repo.seed(PhotoHashRecord {
        path: "/photos/a.jpg".to_string(),
        mtime: 100,
        size: 200,
        dhash: "0123456789abcdef".to_string(),
    });

    let result = service
        .get_folder_hashes("/photos", Path::new("/thumbs"))
        .await
        .unwrap();

    assert_eq!(
        result,
        vec![PhotoHash {
            path: "/photos/a.jpg".to_string(),
            dhash: "0123456789abcdef".to_string(),
        }]
    );
    assert!(hasher.calls().is_empty());
    assert!(repo.upserts().is_empty());
    assert_eq!(repo.prefixes(), vec!["/photos/".to_string()]);
}

#[tokio::test]
async fn recomputes_and_upserts_when_mtime_or_size_changes() {
    let (repo, hasher, fs, service) = setup();
    fs.add("/photos/mtime.jpg", 101, 200);
    fs.add("/photos/size.jpg", 100, 201);
    repo.seed(PhotoHashRecord {
        path: "/photos/mtime.jpg".to_string(),
        mtime: 100,
        size: 200,
        dhash: "1111111111111111".to_string(),
    });
    repo.seed(PhotoHashRecord {
        path: "/photos/size.jpg".to_string(),
        mtime: 100,
        size: 200,
        dhash: "2222222222222222".to_string(),
    });
    hasher.set_hash("/photos/mtime.jpg", "aaaaaaaaaaaaaaaa");
    hasher.set_hash("/photos/size.jpg", "bbbbbbbbbbbbbbbb");

    let result = service
        .get_folder_hashes("/photos", Path::new("/thumbs"))
        .await
        .unwrap();

    assert_eq!(
        result,
        vec![
            PhotoHash {
                path: "/photos/mtime.jpg".to_string(),
                dhash: "aaaaaaaaaaaaaaaa".to_string(),
            },
            PhotoHash {
                path: "/photos/size.jpg".to_string(),
                dhash: "bbbbbbbbbbbbbbbb".to_string(),
            },
        ]
    );

    let mut calls = hasher.calls();
    calls.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        calls,
        vec![
            (PathBuf::from("/photos/mtime.jpg"), 101, 200),
            (PathBuf::from("/photos/size.jpg"), 100, 201),
        ]
    );

    let upserts = repo.upserts();
    assert_eq!(upserts.len(), 1);
    let mut rows = upserts[0].0.clone();
    rows.sort_by(|a, b| a.path.cmp(&b.path));
    assert_eq!(
        rows,
        vec![
            PhotoHashRecord {
                path: "/photos/mtime.jpg".to_string(),
                mtime: 101,
                size: 200,
                dhash: "aaaaaaaaaaaaaaaa".to_string(),
            },
            PhotoHashRecord {
                path: "/photos/size.jpg".to_string(),
                mtime: 100,
                size: 201,
                dhash: "bbbbbbbbbbbbbbbb".to_string(),
            },
        ]
    );
    assert!(upserts[0].1 > 0);
}

#[tokio::test]
async fn skips_photos_without_cached_thumbnails() {
    let (repo, hasher, fs, service) = setup();
    fs.add("/photos/missing.jpg", 100, 200);
    fs.add("/photos/present.jpg", 100, 200);
    hasher.set_hash("/photos/present.jpg", "0123456789abcdef");

    let result = service
        .get_folder_hashes("/photos", Path::new("/thumbs"))
        .await
        .unwrap();

    assert_eq!(
        result,
        vec![PhotoHash {
            path: "/photos/present.jpg".to_string(),
            dhash: "0123456789abcdef".to_string(),
        }]
    );
    assert_eq!(hasher.calls().len(), 2);
    let upserts = repo.upserts();
    assert_eq!(upserts.len(), 1);
    assert_eq!(upserts[0].0.len(), 1);
    assert_eq!(upserts[0].0[0].path, "/photos/present.jpg");
}

#[tokio::test]
async fn skips_individual_stat_errors_without_failing_folder() {
    let (repo, hasher, fs, service) = setup();
    fs.add("/photos/good.jpg", 100, 200);
    fs.add_failing_stat("/photos/bad.jpg");
    hasher.set_hash("/photos/good.jpg", "0123456789abcdef");

    let result = service
        .get_folder_hashes("/photos", Path::new("/thumbs"))
        .await
        .unwrap();

    assert_eq!(
        result,
        vec![PhotoHash {
            path: "/photos/good.jpg".to_string(),
            dhash: "0123456789abcdef".to_string(),
        }]
    );
    assert_eq!(hasher.calls().len(), 1);
    assert_eq!(repo.upserts().len(), 1);
}
