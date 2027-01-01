use crate::models::{
    ColorLabel, CullFlag, Favourite, FolderStats, PhotoCullState, PhotoMarks, PhotoMetadata,
    Result, Workspace,
};
use async_trait::async_trait;

pub struct CachedPhotoRecord {
    pub path: String,
    pub thumbnail_path: String,
    pub mtime: i64,
    pub size: i64,
    /// `None` until EXIF has been read. `Some` empty means the file had no tags.
    pub exif: Option<crate::models::ExifInfo>,
    pub preview_path: Option<String>,
    pub sidecar_path: Option<String>,
    pub sidecar_size: i64,
    pub unreadable_reason: Option<String>,
}

#[async_trait]
pub trait PhotoRepository: Send + Sync {
    async fn get_cached_photos_for_path(&self, prefix: &str) -> Result<Vec<CachedPhotoRecord>>;
    async fn get_photos_by_paths(&self, paths: &[String]) -> Result<Vec<PhotoMetadata>>;
    async fn batch_insert_photos(&self, photos: &[PhotoMetadata]) -> Result<()>;
    async fn list_unreadable_photos(&self) -> Result<Vec<(String, String)>>;
}

#[async_trait]
pub trait FavouriteRepository: Send + Sync {
    async fn add_favourite(&self, path: String) -> Result<()>;
    async fn get_favourites(&self) -> Result<Vec<Favourite>>;
    async fn get_favourites_by_prefix(&self, prefix: &str) -> Result<Vec<Favourite>>;
    async fn remove_favourite(&self, path: String) -> Result<()>;
    async fn clear_favourites(&self) -> Result<()>;
    async fn clear_favourites_by_prefix(&self, prefix: &str) -> Result<()>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PhotoHashRecord {
    pub path: String,
    pub mtime: i64,
    pub size: i64,
    pub dhash: String,
}

#[async_trait]
pub trait PhotoHashRepository: Send + Sync {
    async fn get_hashes_for_prefix(&self, prefix: &str) -> Result<Vec<PhotoHashRecord>>;
    async fn upsert_hashes_batch(&self, records: &[PhotoHashRecord], updated_at: i64)
        -> Result<()>;
}

#[async_trait]
pub trait CullFlagRepository: Send + Sync {
    async fn set_flag(&self, path: &str, flag: CullFlag) -> Result<()>;
    async fn get_flag(&self, path: &str) -> Result<CullFlag>;
    async fn list_flags(&self) -> Result<Vec<PhotoCullState>>;
    async fn list_flags_by_prefix(&self, prefix: &str) -> Result<Vec<PhotoCullState>>;
}

#[async_trait]
pub trait PhotoMarksRepository: Send + Sync {
    async fn set_rating(&self, path: &str, rating: u8) -> Result<()>;
    async fn set_label(&self, path: &str, label: Option<ColorLabel>) -> Result<()>;
    async fn get_marks(&self, path: &str) -> Result<PhotoMarks>;
    async fn list_marks(&self) -> Result<Vec<PhotoMarks>>;
    async fn list_marks_by_prefix(&self, prefix: &str) -> Result<Vec<PhotoMarks>>;
}

#[async_trait]
pub trait FolderStatsRepository: Send + Sync {
    async fn upsert_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
        stats: &FolderStats,
    ) -> Result<()>;

    async fn get_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
    ) -> Result<Option<FolderStats>>;

    /// Latest cached stats for each requested `folder_path`, preferring an
    /// exact `root_path` match when present and otherwise the most recently
    /// updated row for that folder.
    async fn get_folder_stats_batch(
        &self,
        root_path: &str,
        folder_paths: &[String],
    ) -> Result<std::collections::HashMap<String, FolderStats>>;

    /// Latest cached direct stats for `root_path` itself and every cached
    /// descendant folder under `root_path` (exact directory-boundary match,
    /// preferring rows written under `root_path` and then newest `updated_at`).
    async fn get_folder_stats_subtree(
        &self,
        root_path: &str,
    ) -> Result<std::collections::HashMap<String, FolderStats>>;
}

#[async_trait]
pub trait WorkspaceRepository: Send + Sync {
    async fn upsert_workspace(&self, workspace: &Workspace) -> Result<()>;
    async fn get_workspaces(&self) -> Result<Vec<Workspace>>;
    async fn get_workspace_by_path(&self, root_path: &str) -> Result<Option<Workspace>>;
    async fn remove_workspace(&self, id: &str) -> Result<()>;
}
