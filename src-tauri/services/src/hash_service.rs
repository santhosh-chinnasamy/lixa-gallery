use futures::stream::{self, StreamExt};
use gallery_core::formats::group_raw_jpeg_pairs;
use gallery_core::fs::FileSystem;
use gallery_core::models::{FileMetadata, GalleryError, PhotoHash, Result};
use gallery_core::phash::{is_valid_dhash_hex, ThumbnailHasher};
use gallery_core::repos::{PhotoHashRecord, PhotoHashRepository};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct HashService {
    hash_repo: Arc<dyn PhotoHashRepository>,
    hasher: Arc<dyn ThumbnailHasher>,
    fs: Arc<dyn FileSystem>,
}

impl HashService {
    pub fn new(
        hash_repo: Arc<dyn PhotoHashRepository>,
        hasher: Arc<dyn ThumbnailHasher>,
        fs: Arc<dyn FileSystem>,
    ) -> Self {
        Self {
            hash_repo,
            hasher,
            fs,
        }
    }

    pub async fn get_folder_hashes(
        &self,
        folder: &str,
        thumb_dir: &Path,
    ) -> Result<Vec<PhotoHash>> {
        let files = self.fs.list_images_in_dir(Path::new(folder)).await?;
        let primaries: Vec<PathBuf> = group_raw_jpeg_pairs(files)
            .into_iter()
            .map(|group| group.primary)
            .collect();

        let mut prefix = folder.to_string();
        if !prefix.ends_with(std::path::MAIN_SEPARATOR) {
            prefix.push(std::path::MAIN_SEPARATOR);
        }

        let cached: HashMap<String, PhotoHashRecord> = self
            .hash_repo
            .get_hashes_for_prefix(&prefix)
            .await?
            .into_iter()
            .map(|row| (row.path.clone(), row))
            .collect();

        let fs = Arc::clone(&self.fs);
        let stat_results: Vec<(PathBuf, Option<FileMetadata>)> = stream::iter(primaries)
            .map(|path| {
                let fs = Arc::clone(&fs);
                async move {
                    let metadata = match fs.get_file_metadata(&path).await {
                        Ok(metadata) => Some(metadata),
                        Err(err) => {
                            log::warn!("Could not stat {} for hashing: {err}", path.display());
                            None
                        }
                    };
                    (path, metadata)
                }
            })
            .buffer_unordered(16)
            .collect()
            .await;

        let mut hashes = Vec::new();
        let mut pending = Vec::new();

        for (path, metadata) in stat_results {
            let Some(metadata) = metadata else {
                continue;
            };
            let path_str = path.to_string_lossy().into_owned();
            let mtime = metadata.modified as i64;
            let size = metadata.size as i64;
            if let Some(row) = cached.get(&path_str) {
                if row.mtime == mtime && row.size == size && is_valid_dhash_hex(&row.dhash) {
                    hashes.push(PhotoHash {
                        path: path_str,
                        dhash: row.dhash.clone(),
                    });
                    continue;
                }
            }
            pending.push((path, path_str, metadata.modified, metadata.size));
        }

        if !pending.is_empty() {
            let hasher = Arc::clone(&self.hasher);
            let thumb_dir = thumb_dir.to_path_buf();
            let computed = tokio::task::spawn_blocking(move || {
                let mut computed = Vec::new();
                for (source_path, path_str, mtime, size) in pending {
                    match hasher.hash_thumbnail(&source_path, &thumb_dir, mtime, size) {
                        Ok(Some(dhash)) if is_valid_dhash_hex(&dhash) => {
                            computed.push((path_str, mtime, size, dhash));
                        }
                        Ok(Some(dhash)) => {
                            log::warn!("Ignoring invalid dHash for {path_str}: {dhash}");
                        }
                        Ok(None) => {}
                        Err(err) => {
                            log::warn!("Could not hash thumbnail for {path_str}: {err}");
                        }
                    }
                }
                computed
            })
            .await
            .map_err(|err| GalleryError::Unknown(format!("hash task failed: {err}")))?;

            if !computed.is_empty() {
                let records: Vec<PhotoHashRecord> = computed
                    .iter()
                    .map(|(path, mtime, size, dhash)| PhotoHashRecord {
                        path: path.clone(),
                        mtime: *mtime as i64,
                        size: *size as i64,
                        dhash: dhash.clone(),
                    })
                    .collect();
                let updated_at = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|duration| duration.as_secs() as i64)
                    .unwrap_or(0);
                self.hash_repo
                    .upsert_hashes_batch(&records, updated_at)
                    .await?;
                for (path, _, _, dhash) in computed {
                    hashes.push(PhotoHash { path, dhash });
                }
            }
        }

        hashes.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(hashes)
    }
}
