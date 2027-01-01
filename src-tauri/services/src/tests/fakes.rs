use async_trait::async_trait;
use gallery_core::benchmark::{BenchmarkEntry, BenchmarkLogger};
use gallery_core::events::EventHub;
use gallery_core::fs::FileSystem;
use gallery_core::image::ImageProcessor;
use gallery_core::models::{
    ColorLabel, CullFlag, Favourite, FileMetadata, FolderStats, GalleryError, PhotoCullState,
    PhotoMarks, PhotoMetadata, Result,
};
use gallery_core::repos::{
    CachedPhotoRecord, CullFlagRepository, FavouriteRepository, FolderStatsRepository,
    PhotoMarksRepository, PhotoRepository,
};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct FakeFileSystem {
    pub files: Mutex<Vec<(PathBuf, FileMetadata)>>,
    pub copied: Mutex<Vec<(PathBuf, PathBuf)>>,
}

#[async_trait]
impl FileSystem for FakeFileSystem {
    async fn get_file_metadata(&self, path: &Path) -> Result<FileMetadata> {
        let files = self.files.lock().unwrap();
        files
            .iter()
            .find(|(p, _)| p == path)
            .map(|(_, m)| m.clone())
            .ok_or_else(|| {
                GalleryError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    "not found",
                ))
            })
    }

    async fn list_images_in_dir(&self, dir: &Path) -> Result<Vec<PathBuf>> {
        let files = self.files.lock().unwrap();
        Ok(files
            .iter()
            .filter(|(p, _)| p.parent().map(|parent| parent == dir).unwrap_or(false))
            .filter(|(p, _)| p.extension().is_some())
            .map(|(p, _)| p.clone())
            .collect())
    }

    async fn list_subfolders(&self, dir: &Path) -> Result<Vec<PathBuf>> {
        let files = self.files.lock().unwrap();
        Ok(files
            .iter()
            .filter(|(p, _)| p.parent().map(|parent| parent == dir).unwrap_or(false))
            .filter(|(p, _)| p.extension().is_none())
            .map(|(p, _)| p.clone())
            .collect())
    }

    async fn copy(&self, from: &Path, to: &Path) -> Result<u64> {
        self.copied
            .lock()
            .unwrap()
            .push((from.to_path_buf(), to.to_path_buf()));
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

    async fn list_dir_names(&self, dir: &Path) -> Result<Vec<OsString>> {
        let files = self.files.lock().unwrap();
        Ok(files
            .iter()
            .filter(|(path, _)| path.parent() == Some(dir))
            .filter_map(|(path, _)| path.file_name().map(|name| name.to_os_string()))
            .collect())
    }

    async fn copy_exclusive(&self, from: &Path, to: &Path) -> Result<u64> {
        let mut files = self.files.lock().unwrap();
        if files.iter().any(|(path, _)| path == to) {
            return Err(io_error(ErrorKind::AlreadyExists, to));
        }
        let mut metadata = files
            .iter()
            .find(|(path, _)| path == from)
            .map(|(_, metadata)| metadata.clone())
            .unwrap_or(FileMetadata {
                name: String::new(),
                modified: 0,
                created: 0,
                size: 0,
            });
        if let Some(name) = to.file_name().and_then(|name| name.to_str()) {
            metadata.name = name.to_string();
        }
        let size = metadata.size;
        files.push((to.to_path_buf(), metadata));
        drop(files);
        self.copied
            .lock()
            .unwrap()
            .push((from.to_path_buf(), to.to_path_buf()));
        Ok(size)
    }

    async fn rename_exclusive(&self, from: &Path, to: &Path) -> Result<()> {
        let mut files = self.files.lock().unwrap();
        if files.iter().any(|(path, _)| path == to) {
            return Err(io_error(ErrorKind::AlreadyExists, to));
        }
        let index = files
            .iter()
            .position(|(path, _)| path == from)
            .ok_or_else(|| io_error(ErrorKind::NotFound, from))?;
        let (_, mut metadata) = files.remove(index);
        if let Some(name) = to.file_name().and_then(|name| name.to_str()) {
            metadata.name = name.to_string();
        }
        files.push((to.to_path_buf(), metadata));
        Ok(())
    }

    async fn file_len(&self, path: &Path) -> Result<u64> {
        let files = self.files.lock().unwrap();
        files
            .iter()
            .find(|(existing, _)| existing == path)
            .map(|(_, metadata)| metadata.size)
            .ok_or_else(|| io_error(ErrorKind::NotFound, path))
    }

    async fn sync_file(&self, path: &Path) -> Result<()> {
        let files = self.files.lock().unwrap();
        if files.iter().any(|(existing, _)| existing == path) {
            Ok(())
        } else {
            Err(io_error(ErrorKind::NotFound, path))
        }
    }

    async fn remove_file(&self, path: &Path) -> Result<()> {
        let mut files = self.files.lock().unwrap();
        files.retain(|(existing, _)| existing != path);
        Ok(())
    }
}

pub(crate) fn io_error(kind: ErrorKind, path: &Path) -> GalleryError {
    GalleryError::Io(std::io::Error::new(
        kind,
        format!("{} ({})", path.display(), kind),
    ))
}

pub struct FakeImageProcessor;
#[async_trait]
impl ImageProcessor for FakeImageProcessor {
    async fn convert_image(&self, path: &Path, _thumb_dir: &str) -> Result<PhotoMetadata> {
        Ok(PhotoMetadata {
            metadata: FileMetadata {
                name: path.file_name().unwrap().to_string_lossy().to_string(),
                modified: 0,
                created: 0,
                size: 0,
            },
            thumbnail_path: "thumb".to_string(),
            path: path.to_string_lossy().to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: gallery_core::formats::is_raw_path(path),
            unreadable_reason: None,
        })
    }

    async fn read_exif(&self, _file_path: &Path) -> Result<Option<gallery_core::models::ExifInfo>> {
        Ok(None)
    }

    async fn ensure_decoded_preview(
        &self,
        source: &Path,
        _cache_dir: &Path,
    ) -> Result<std::path::PathBuf> {
        Ok(source.to_path_buf())
    }
}

pub struct FakePhotoRepository {
    pub photos: Mutex<Vec<PhotoMetadata>>,
}

#[async_trait]
impl PhotoRepository for FakePhotoRepository {
    async fn get_cached_photos_for_path(&self, _prefix: &str) -> Result<Vec<CachedPhotoRecord>> {
        let photos = self.photos.lock().unwrap();
        Ok(photos
            .iter()
            .map(|p| CachedPhotoRecord {
                path: p.path.clone(),
                thumbnail_path: p.thumbnail_path.clone(),
                mtime: p.metadata.modified as i64,
                size: p.metadata.size as i64,
                exif: p.exif.clone(),
                preview_path: p.preview_path.clone(),
                sidecar_path: p.sidecar_path.clone(),
                sidecar_size: p.sidecar_size as i64,
                unreadable_reason: p.unreadable_reason.clone(),
            })
            .collect())
    }

    async fn get_photos_by_paths(&self, paths: &[String]) -> Result<Vec<PhotoMetadata>> {
        let photos = self.photos.lock().unwrap();
        Ok(photos
            .iter()
            .filter(|p| paths.contains(&p.path))
            .cloned()
            .collect())
    }

    async fn batch_insert_photos(&self, photos: &[PhotoMetadata]) -> Result<()> {
        let mut existing = self.photos.lock().unwrap();
        for photo in photos {
            if let Some(index) = existing.iter().position(|row| row.path == photo.path) {
                existing[index] = photo.clone();
            } else {
                existing.push(photo.clone());
            }
        }
        Ok(())
    }

    async fn list_unreadable_photos(&self) -> Result<Vec<(String, String)>> {
        let photos = self.photos.lock().unwrap();
        let mut unreadable: Vec<(String, String)> = photos
            .iter()
            .filter_map(|p| {
                p.unreadable_reason
                    .as_ref()
                    .map(|reason| (p.path.clone(), reason.clone()))
            })
            .collect();
        unreadable.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(unreadable)
    }
}

pub struct FakeEventHub;
impl EventHub for FakeEventHub {
    fn emit_progress(&self, _event: &str, _progress: u32) -> anyhow::Result<()> {
        Ok(())
    }

    fn emit_photos_updated(
        &self,
        _generation: u64,
        _photos: &[gallery_core::models::PhotoMetadata],
    ) -> anyhow::Result<()> {
        Ok(())
    }
}

/// Records photo-updated batches for tests.
pub struct RecordingEventHub {
    pub photos: Mutex<Vec<PhotoMetadata>>,
}

impl EventHub for RecordingEventHub {
    fn emit_progress(&self, _event: &str, _progress: u32) -> anyhow::Result<()> {
        Ok(())
    }

    fn emit_photos_updated(
        &self,
        _generation: u64,
        photos: &[PhotoMetadata],
    ) -> anyhow::Result<()> {
        self.photos.lock().unwrap().extend_from_slice(photos);
        Ok(())
    }
}

pub struct FakeFavouriteRepository {
    pub flags: Mutex<Vec<PhotoCullState>>,
}

impl FakeFavouriteRepository {
    fn write_flag(&self, path: &str, flag: CullFlag) -> Result<()> {
        if path.is_empty() {
            return Err(GalleryError::InvalidPath("empty path".to_string()));
        }
        let mut flags = self.flags.lock().unwrap();
        flags.retain(|state| state.path != path);
        if flag != CullFlag::Unflagged {
            flags.push(PhotoCullState {
                path: path.to_string(),
                flag,
            });
        }
        Ok(())
    }
}

#[async_trait]
impl FavouriteRepository for FakeFavouriteRepository {
    async fn add_favourite(&self, path: String) -> Result<()> {
        self.write_flag(&path, CullFlag::Picked)
    }
    async fn get_favourites(&self) -> Result<Vec<Favourite>> {
        Ok(self
            .flags
            .lock()
            .unwrap()
            .iter()
            .filter(|state| state.flag == CullFlag::Picked)
            .map(|state| Favourite {
                path: state.path.clone(),
            })
            .collect())
    }
    async fn get_favourites_by_prefix(&self, prefix: &str) -> Result<Vec<Favourite>> {
        Ok(self
            .flags
            .lock()
            .unwrap()
            .iter()
            .filter(|state| state.flag == CullFlag::Picked && state.path.starts_with(prefix))
            .map(|state| Favourite {
                path: state.path.clone(),
            })
            .collect())
    }
    async fn remove_favourite(&self, path: String) -> Result<()> {
        self.flags
            .lock()
            .unwrap()
            .retain(|state| !(state.path == path && state.flag == CullFlag::Picked));
        Ok(())
    }
    async fn clear_favourites(&self) -> Result<()> {
        self.flags
            .lock()
            .unwrap()
            .retain(|state| state.flag != CullFlag::Picked);
        Ok(())
    }
    async fn clear_favourites_by_prefix(&self, prefix: &str) -> Result<()> {
        self.flags
            .lock()
            .unwrap()
            .retain(|state| !(state.flag == CullFlag::Picked && state.path.starts_with(prefix)));
        Ok(())
    }
}

#[async_trait]
impl CullFlagRepository for FakeFavouriteRepository {
    async fn set_flag(&self, path: &str, flag: CullFlag) -> Result<()> {
        self.write_flag(path, flag)
    }

    async fn get_flag(&self, path: &str) -> Result<CullFlag> {
        Ok(self
            .flags
            .lock()
            .unwrap()
            .iter()
            .find(|state| state.path == path)
            .map(|state| state.flag)
            .unwrap_or(CullFlag::Unflagged))
    }

    async fn list_flags(&self) -> Result<Vec<PhotoCullState>> {
        Ok(self.flags.lock().unwrap().clone())
    }

    async fn list_flags_by_prefix(&self, prefix: &str) -> Result<Vec<PhotoCullState>> {
        Ok(self
            .flags
            .lock()
            .unwrap()
            .iter()
            .filter(|state| state.path.starts_with(prefix))
            .cloned()
            .collect())
    }
}

pub struct FakePhotoMarksRepository {
    pub marks: Mutex<Vec<PhotoMarks>>,
}

impl FakePhotoMarksRepository {
    pub fn new() -> Self {
        Self {
            marks: Mutex::new(Vec::new()),
        }
    }

    fn validate_rating(rating: u8) -> Result<()> {
        if rating > 5 {
            return Err(GalleryError::InvalidInput(format!(
                "rating must be 0..=5, got {rating}"
            )));
        }
        Ok(())
    }

    fn write_marks(&self, path: &str, update: impl FnOnce(&mut PhotoMarks)) {
        let mut marks = self.marks.lock().unwrap();
        let index = marks.iter().position(|m| m.path == path);
        let mut entry = match index {
            Some(i) => marks.remove(i),
            None => PhotoMarks {
                path: path.to_string(),
                rating: 0,
                label: None,
            },
        };
        update(&mut entry);
        // Sparse row: drop the entry when both marks are cleared.
        if entry.rating > 0 || entry.label.is_some() {
            marks.push(entry);
        }
    }

    fn prefix_matches(path: &str, prefix: &str) -> bool {
        if prefix.is_empty() {
            return true;
        }
        if prefix.ends_with('/') || prefix.ends_with('\\') {
            return path.starts_with(prefix);
        }
        let sep = if prefix.contains('\\') && !prefix.contains('/') {
            '\\'
        } else {
            '/'
        };
        path == prefix || path.starts_with(&format!("{prefix}{sep}"))
    }
}

impl Default for FakePhotoMarksRepository {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl PhotoMarksRepository for FakePhotoMarksRepository {
    async fn set_rating(&self, path: &str, rating: u8) -> Result<()> {
        if path.is_empty() {
            return Err(GalleryError::InvalidPath("empty path".to_string()));
        }
        Self::validate_rating(rating)?;
        self.write_marks(path, |marks| marks.rating = rating);
        Ok(())
    }

    async fn set_label(&self, path: &str, label: Option<ColorLabel>) -> Result<()> {
        if path.is_empty() {
            return Err(GalleryError::InvalidPath("empty path".to_string()));
        }
        self.write_marks(path, |marks| marks.label = label);
        Ok(())
    }

    async fn get_marks(&self, path: &str) -> Result<PhotoMarks> {
        Ok(self
            .marks
            .lock()
            .unwrap()
            .iter()
            .find(|m| m.path == path)
            .cloned()
            .unwrap_or_else(|| PhotoMarks {
                path: path.to_string(),
                rating: 0,
                label: None,
            }))
    }

    async fn list_marks(&self) -> Result<Vec<PhotoMarks>> {
        let mut marks = self.marks.lock().unwrap().clone();
        marks.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(marks)
    }

    async fn list_marks_by_prefix(&self, prefix: &str) -> Result<Vec<PhotoMarks>> {
        let mut marks: Vec<PhotoMarks> = self
            .marks
            .lock()
            .unwrap()
            .iter()
            .filter(|m| Self::prefix_matches(&m.path, prefix))
            .cloned()
            .collect();
        marks.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(marks)
    }
}

pub struct FakeWorkspaceRepository {
    pub workspaces: Mutex<Vec<gallery_core::models::Workspace>>,
}

#[async_trait]
impl gallery_core::repos::WorkspaceRepository for FakeWorkspaceRepository {
    async fn upsert_workspace(&self, workspace: &gallery_core::models::Workspace) -> Result<()> {
        let mut list = self.workspaces.lock().unwrap();
        if let Some(pos) = list.iter().position(|w| w.root_path == workspace.root_path) {
            list[pos] = workspace.clone();
        } else {
            list.push(workspace.clone());
        }
        Ok(())
    }

    async fn get_workspaces(&self) -> Result<Vec<gallery_core::models::Workspace>> {
        Ok(self.workspaces.lock().unwrap().clone())
    }

    async fn get_workspace_by_path(
        &self,
        root_path: &str,
    ) -> Result<Option<gallery_core::models::Workspace>> {
        Ok(self
            .workspaces
            .lock()
            .unwrap()
            .iter()
            .find(|w| w.root_path == root_path)
            .cloned())
    }

    async fn remove_workspace(&self, id: &str) -> Result<()> {
        self.workspaces.lock().unwrap().retain(|w| w.id != id);
        Ok(())
    }
}

fn path_within_prefix(prefix: &str, path: &str) -> bool {
    if prefix.is_empty() {
        return true;
    }
    if path == prefix {
        return true;
    }
    if prefix.ends_with('/') || prefix.ends_with('\\') {
        return path.starts_with(prefix);
    }
    let sep = if prefix.contains('\\') && !prefix.contains('/') {
        '\\'
    } else {
        '/'
    };
    path.strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with(sep))
}

pub struct FakeFolderStatsRepository {
    pub rows: Mutex<HashMap<(String, String), FolderStats>>,
}

impl FakeFolderStatsRepository {
    pub fn new() -> Self {
        Self {
            rows: Mutex::new(HashMap::new()),
        }
    }
}

impl Default for FakeFolderStatsRepository {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl FolderStatsRepository for FakeFolderStatsRepository {
    async fn upsert_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
        stats: &FolderStats,
    ) -> Result<()> {
        self.rows.lock().unwrap().insert(
            (root_path.to_string(), folder_path.to_string()),
            stats.clone(),
        );
        Ok(())
    }

    async fn get_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
    ) -> Result<Option<FolderStats>> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .get(&(root_path.to_string(), folder_path.to_string()))
            .cloned())
    }

    async fn get_folder_stats_batch(
        &self,
        root_path: &str,
        folder_paths: &[String],
    ) -> Result<HashMap<String, FolderStats>> {
        let rows = self.rows.lock().unwrap();
        let mut result = HashMap::new();
        for folder_path in folder_paths {
            let exact = rows.get(&(root_path.to_string(), folder_path.clone()));
            let row = exact.cloned().or_else(|| {
                rows.iter()
                    .filter(|((_, path), _)| path == folder_path)
                    .max_by_key(|((_, _), stats)| stats.updated_at)
                    .map(|(_, stats)| stats.clone())
            });
            if let Some(stats) = row {
                result.insert(folder_path.clone(), stats);
            }
        }
        Ok(result)
    }

    async fn get_folder_stats_subtree(
        &self,
        root_path: &str,
    ) -> Result<HashMap<String, FolderStats>> {
        let rows = self.rows.lock().unwrap();
        let mut best: HashMap<String, (bool, i64, FolderStats)> = HashMap::new();
        for ((row_root, folder_path), stats) in rows.iter() {
            if !path_within_prefix(root_path, folder_path) {
                continue;
            }
            let exact_root = row_root == root_path;
            let replace = match best.get(folder_path) {
                None => true,
                Some((best_exact, best_updated_at, _)) => {
                    if exact_root != *best_exact {
                        exact_root
                    } else {
                        stats.updated_at > *best_updated_at
                    }
                }
            };
            if replace {
                best.insert(
                    folder_path.clone(),
                    (exact_root, stats.updated_at, stats.clone()),
                );
            }
        }
        Ok(best
            .into_iter()
            .map(|(path, (_, _, stats))| (path, stats))
            .collect())
    }
}

pub struct FakeBenchmarkLogger;
#[async_trait]
impl BenchmarkLogger for FakeBenchmarkLogger {
    async fn log(&self, _entry: BenchmarkEntry) -> Result<()> {
        Ok(())
    }
}
