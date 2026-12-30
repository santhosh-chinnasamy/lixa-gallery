use async_trait::async_trait;
use gallery_core::formats::is_raw_path;
use gallery_core::models::{
    CullFlag, ExifInfo, Favourite, FileMetadata, FolderStats, PhotoCullState, PhotoMetadata,
    Result, Workspace,
};
use gallery_core::repos::{
    CachedPhotoRecord, CullFlagRepository, FavouriteRepository, FolderStatsRepository,
    PhotoRepository, WorkspaceRepository,
};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous},
    QueryBuilder, Row, Sqlite, SqlitePool,
};
use std::{
    path::{Path, PathBuf},
    str::FromStr,
};

pub async fn setup_db(app_data_dir: PathBuf, pkg_name: &str) -> SqlitePool {
    let mut db_path = app_data_dir.clone();
    db_path.push(format!("{}.db", pkg_name));

    let opts: SqliteConnectOptions =
        SqliteConnectOptions::from_str(db_path.to_str().expect("valid path"))
            .expect("valid connection options")
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .foreign_keys(true);

    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(4)
        .acquire_timeout(std::time::Duration::from_secs(10))
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                sqlx::query("PRAGMA busy_timeout = 5000;")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("PRAGMA temp_store = MEMORY;")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("PRAGMA cache_size = -40000;")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("PRAGMA wal_autocheckpoint = 1000;")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("PRAGMA mmap_size = 268435456;")
                    .execute(&mut *conn)
                    .await?;
                Ok::<_, sqlx::Error>(())
            })
        })
        .connect_with(opts)
        .await
        .expect("failed to connect sqlite");

    sqlx::migrate!().run(&pool).await.expect("migrations");
    let _ = sqlx::query("PRAGMA optimize;").execute(&pool).await;

    pool
}

fn escape_like(input: &str) -> String {
    let mut escaped = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

enum FolderPrefixFilter {
    All,
    Like(String),
    ExactOrLike { exact: String, pattern: String },
}

impl FolderPrefixFilter {
    fn for_path(prefix: &str) -> Self {
        if prefix.is_empty() {
            return Self::All;
        }

        if prefix.ends_with('/') || prefix.ends_with('\\') {
            return Self::Like(format!("{}%", escape_like(prefix)));
        }

        let sep = if prefix.contains('\\') && !prefix.contains('/') {
            '\\'
        } else {
            '/'
        };
        Self::ExactOrLike {
            exact: prefix.to_string(),
            pattern: format!("{}%", escape_like(&format!("{prefix}{sep}"))),
        }
    }

    fn apply(self, qb: &mut QueryBuilder<'_, Sqlite>) {
        match self {
            Self::All => {
                qb.push("1 = 1");
            }
            Self::Like(pattern) => {
                qb.push("path LIKE ")
                    .push_bind(pattern)
                    .push(" ESCAPE '\\'");
            }
            Self::ExactOrLike { exact, pattern } => {
                qb.push("(path = ")
                    .push_bind(exact)
                    .push(" OR path LIKE ")
                    .push_bind(pattern)
                    .push(" ESCAPE '\\')");
            }
        }
    }
}

pub struct SqlitePhotoRepository {
    pool: SqlitePool,
}

impl SqlitePhotoRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

#[async_trait]
impl PhotoRepository for SqlitePhotoRepository {
    async fn get_cached_photos_for_path(&self, prefix: &str) -> Result<Vec<CachedPhotoRecord>> {
        let filter = FolderPrefixFilter::for_path(prefix);
        let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(
            "SELECT path, thumbnail_path, mtime, size, exif_json, preview_path, sidecar_path, sidecar_size, unreadable_reason
             FROM photos
             WHERE ",
        );
        filter.apply(&mut qb);
        let rows = qb
            .build()
            .fetch_all(&self.pool)
            .await
            .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;

        let result = rows
            .into_iter()
            .map(|row| {
                let exif_json: Option<String> = row.get("exif_json");
                CachedPhotoRecord {
                    path: row.get("path"),
                    thumbnail_path: row.get("thumbnail_path"),
                    mtime: row.get("mtime"),
                    size: row.get("size"),
                    exif: exif_json.and_then(|json| serde_json::from_str::<ExifInfo>(&json).ok()),
                    preview_path: row.get("preview_path"),
                    sidecar_path: row.get("sidecar_path"),
                    sidecar_size: row.get("sidecar_size"),
                    unreadable_reason: row.get("unreadable_reason"),
                }
            })
            .collect();

        Ok(result)
    }

    async fn get_photos_by_paths(&self, paths: &[String]) -> Result<Vec<PhotoMetadata>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }

        let mut results = Vec::new();
        const CHUNK: usize = 500;
        for chunk in paths.chunks(CHUNK) {
            let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(
                "SELECT path, name, thumbnail_path, mtime, ctime, size, exif_json, preview_path, sidecar_path, sidecar_size, unreadable_reason FROM photos WHERE path IN (",
            );
            let mut separated = qb.separated(", ");
            for p in chunk {
                separated.push_bind(p);
            }
            separated.push_unseparated(")");

            let rows = qb
                .build()
                .fetch_all(&self.pool)
                .await
                .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;

            for row in rows {
                let path: String = row.get("path");
                let exif_json: Option<String> = row.get("exif_json");
                results.push(PhotoMetadata {
                    metadata: FileMetadata {
                        name: row.get("name"),
                        modified: row.get::<i64, _>("mtime") as u64,
                        created: row.get::<i64, _>("ctime") as u64,
                        size: row.get::<i64, _>("size") as u64,
                    },
                    thumbnail_path: row.get("thumbnail_path"),
                    path: path.clone(),
                    sidecar_path: row.get("sidecar_path"),
                    sidecar_size: row.get::<i64, _>("sidecar_size") as u64,
                    preview_path: row.get("preview_path"),
                    exif: exif_json.and_then(|json| serde_json::from_str::<ExifInfo>(&json).ok()),
                    is_raw: is_raw_path(Path::new(&path)),
                    unreadable_reason: row.get("unreadable_reason"),
                });
            }
        }

        Ok(results)
    }

    async fn batch_insert_photos(&self, photos: &[PhotoMetadata]) -> Result<()> {
        if photos.is_empty() {
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;

        const CHUNK: usize = 1_000;
        for chunk in photos.chunks(CHUNK) {
            let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(
                "INSERT INTO photos (path, name, thumbnail_path, mtime, ctime, size, exif_json, preview_path, sidecar_path, sidecar_size, unreadable_reason) ",
            );
            qb.push_values(chunk, |mut b, p| {
                let exif_json = p
                    .exif
                    .as_ref()
                    .and_then(|exif| serde_json::to_string(exif).ok());
                b.push_bind(&p.path)
                    .push_bind(&p.metadata.name)
                    .push_bind(&p.thumbnail_path)
                    .push_bind(p.metadata.modified as i64)
                    .push_bind(p.metadata.created as i64)
                    .push_bind(p.metadata.size as i64)
                    .push_bind(exif_json)
                    .push_bind(&p.preview_path)
                    .push_bind(&p.sidecar_path)
                    .push_bind(p.sidecar_size as i64)
                    .push_bind(&p.unreadable_reason);
            });
            qb.push(
                " ON CONFLICT(path) DO UPDATE SET
                    name=excluded.name,
                    thumbnail_path=excluded.thumbnail_path,
                    mtime=excluded.mtime,
                    ctime=excluded.ctime,
                    size=excluded.size,
                    exif_json=COALESCE(excluded.exif_json, photos.exif_json),
                    preview_path=COALESCE(excluded.preview_path, photos.preview_path),
                    sidecar_path=excluded.sidecar_path,
                    sidecar_size=excluded.sidecar_size,
                    unreadable_reason=excluded.unreadable_reason
                  WHERE photos.mtime <> excluded.mtime
                     OR photos.size  <> excluded.size
                     OR photos.thumbnail_path <> excluded.thumbnail_path
                     OR photos.name  <> excluded.name
                     OR IFNULL(photos.exif_json, '') <> IFNULL(COALESCE(excluded.exif_json, photos.exif_json), '')
                     OR IFNULL(photos.preview_path, '') <> IFNULL(COALESCE(excluded.preview_path, photos.preview_path), '')
                     OR IFNULL(photos.sidecar_path, '') <> IFNULL(excluded.sidecar_path, '')
                     OR photos.sidecar_size <> excluded.sidecar_size
                     OR IFNULL(photos.unreadable_reason, '') <> IFNULL(excluded.unreadable_reason, '')",
            );

            qb.build()
                .execute(&mut *tx)
                .await
                .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;
        }

        tx.commit()
            .await
            .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;
        Ok(())
    }

    async fn list_unreadable_photos(&self) -> Result<Vec<(String, String)>> {
        let rows = sqlx::query(
            "SELECT path, unreadable_reason FROM photos
             WHERE unreadable_reason IS NOT NULL
             ORDER BY path ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(db_err)?;

        Ok(rows
            .into_iter()
            .map(|row| (row.get("path"), row.get("unreadable_reason")))
            .collect())
    }
}

pub struct SqliteFavouriteRepository {
    pool: SqlitePool,
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn db_err(error: sqlx::Error) -> gallery_core::models::GalleryError {
    gallery_core::models::GalleryError::Db(error.to_string())
}

fn read_flag(value: &str) -> Result<CullFlag> {
    CullFlag::parse(value).ok_or_else(|| {
        gallery_core::models::GalleryError::Db(format!("unknown cull flag '{value}'"))
    })
}

impl SqliteFavouriteRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    async fn write_flag(&self, path: &str, flag: CullFlag) -> Result<()> {
        if path.is_empty() {
            return Err(gallery_core::models::GalleryError::InvalidPath(
                "empty path".to_string(),
            ));
        }

        match flag {
            CullFlag::Unflagged => {
                sqlx::query("DELETE FROM cull_flags WHERE path = ?1")
                    .bind(path)
                    .execute(&self.pool)
                    .await
                    .map_err(db_err)?;
            }
            CullFlag::Picked | CullFlag::Rejected => {
                sqlx::query(
                    "INSERT INTO cull_flags (path, flag, updated_at) VALUES (?1, ?2, ?3)
                     ON CONFLICT(path) DO UPDATE SET
                        flag = excluded.flag,
                        updated_at = excluded.updated_at",
                )
                .bind(path)
                .bind(flag.as_str())
                .bind(unix_now())
                .execute(&self.pool)
                .await
                .map_err(db_err)?;
            }
        }

        Ok(())
    }

    async fn picked_rows(&self, prefix: Option<&str>) -> Result<Vec<Favourite>> {
        let rows = match prefix {
            Some(prefix) => {
                let filter = FolderPrefixFilter::for_path(prefix);
                let mut qb: QueryBuilder<Sqlite> =
                    QueryBuilder::new("SELECT path FROM cull_flags WHERE flag = 'picked' AND ");
                filter.apply(&mut qb);
                qb.build().fetch_all(&self.pool).await.map_err(db_err)?
            }
            None => sqlx::query("SELECT path FROM cull_flags WHERE flag = 'picked'")
                .fetch_all(&self.pool)
                .await
                .map_err(db_err)?,
        };

        Ok(rows
            .into_iter()
            .map(|row| Favourite {
                path: row.get("path"),
            })
            .collect())
    }
}

#[async_trait]
impl FavouriteRepository for SqliteFavouriteRepository {
    async fn add_favourite(&self, path: String) -> Result<()> {
        self.write_flag(&path, CullFlag::Picked).await
    }

    async fn get_favourites(&self) -> Result<Vec<Favourite>> {
        self.picked_rows(None).await
    }

    async fn remove_favourite(&self, path: String) -> Result<()> {
        sqlx::query("DELETE FROM cull_flags WHERE path = ?1 AND flag = 'picked'")
            .bind(path)
            .execute(&self.pool)
            .await
            .map_err(db_err)?;
        Ok(())
    }

    async fn get_favourites_by_prefix(&self, prefix: &str) -> Result<Vec<Favourite>> {
        self.picked_rows(Some(prefix)).await
    }

    async fn clear_favourites(&self) -> Result<()> {
        sqlx::query("DELETE FROM cull_flags WHERE flag = 'picked'")
            .execute(&self.pool)
            .await
            .map_err(db_err)?;
        Ok(())
    }

    async fn clear_favourites_by_prefix(&self, prefix: &str) -> Result<()> {
        let filter = FolderPrefixFilter::for_path(prefix);
        let mut qb: QueryBuilder<Sqlite> =
            QueryBuilder::new("DELETE FROM cull_flags WHERE flag = 'picked' AND ");
        filter.apply(&mut qb);
        qb.build().execute(&self.pool).await.map_err(db_err)?;
        Ok(())
    }
}

#[async_trait]
impl CullFlagRepository for SqliteFavouriteRepository {
    async fn set_flag(&self, path: &str, flag: CullFlag) -> Result<()> {
        self.write_flag(path, flag).await
    }

    async fn get_flag(&self, path: &str) -> Result<CullFlag> {
        let row = sqlx::query("SELECT flag FROM cull_flags WHERE path = ?1")
            .bind(path)
            .fetch_optional(&self.pool)
            .await
            .map_err(db_err)?;

        match row {
            Some(row) => read_flag(row.get::<String, _>("flag").as_str()),
            None => Ok(CullFlag::Unflagged),
        }
    }

    async fn list_flags(&self) -> Result<Vec<PhotoCullState>> {
        self.flags_matching(None).await
    }

    async fn list_flags_by_prefix(&self, prefix: &str) -> Result<Vec<PhotoCullState>> {
        self.flags_matching(Some(prefix)).await
    }
}

impl SqliteFavouriteRepository {
    async fn flags_matching(&self, prefix: Option<&str>) -> Result<Vec<PhotoCullState>> {
        let rows = match prefix {
            Some(prefix) => {
                let filter = FolderPrefixFilter::for_path(prefix);
                let mut qb: QueryBuilder<Sqlite> =
                    QueryBuilder::new("SELECT path, flag FROM cull_flags WHERE ");
                filter.apply(&mut qb);
                qb.push(" ORDER BY path");
                qb.build().fetch_all(&self.pool).await.map_err(db_err)?
            }
            None => sqlx::query("SELECT path, flag FROM cull_flags ORDER BY path")
                .fetch_all(&self.pool)
                .await
                .map_err(db_err)?,
        };

        rows.into_iter()
            .map(|row| {
                let path: String = row.get("path");
                let flag_text: String = row.get("flag");
                Ok(PhotoCullState {
                    path,
                    flag: read_flag(&flag_text)?,
                })
            })
            .collect()
    }
}

pub struct SqliteWorkspaceRepository {
    pool: SqlitePool,
}

impl SqliteWorkspaceRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

#[async_trait]
impl WorkspaceRepository for SqliteWorkspaceRepository {
    async fn upsert_workspace(&self, workspace: &Workspace) -> Result<()> {
        sqlx::query(
            "INSERT INTO workspaces (id, name, root_path, created_at, last_opened_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(root_path) DO UPDATE SET
                name = excluded.name,
                last_opened_at = excluded.last_opened_at",
        )
        .bind(&workspace.id)
        .bind(&workspace.name)
        .bind(&workspace.root_path)
        .bind(workspace.created_at)
        .bind(workspace.last_opened_at)
        .execute(&self.pool)
        .await
        .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;

        Ok(())
    }

    async fn get_workspaces(&self) -> Result<Vec<Workspace>> {
        let rows = sqlx::query(
            "SELECT id, name, root_path, created_at, last_opened_at
             FROM workspaces
             ORDER BY last_opened_at DESC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;

        let workspaces = rows
            .into_iter()
            .map(|row| Workspace {
                id: row.get("id"),
                name: row.get("name"),
                root_path: row.get("root_path"),
                created_at: row.get("created_at"),
                last_opened_at: row.get("last_opened_at"),
            })
            .collect();

        Ok(workspaces)
    }

    async fn get_workspace_by_path(&self, root_path: &str) -> Result<Option<Workspace>> {
        let row = sqlx::query(
            "SELECT id, name, root_path, created_at, last_opened_at
             FROM workspaces
             WHERE root_path = ?1",
        )
        .bind(root_path)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;

        Ok(row.map(|r| Workspace {
            id: r.get("id"),
            name: r.get("name"),
            root_path: r.get("root_path"),
            created_at: r.get("created_at"),
            last_opened_at: r.get("last_opened_at"),
        }))
    }

    async fn remove_workspace(&self, id: &str) -> Result<()> {
        sqlx::query("DELETE FROM workspaces WHERE id = ?1")
            .bind(id)
            .execute(&self.pool)
            .await
            .map_err(|e| gallery_core::models::GalleryError::Db(e.to_string()))?;
        Ok(())
    }
}

pub struct SqliteFolderStatsRepository {
    pool: SqlitePool,
}

impl SqliteFolderStatsRepository {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

fn read_folder_stats(row: &sqlx::sqlite::SqliteRow) -> FolderStats {
    FolderStats {
        frame_count: row.get::<i64, _>("frame_count") as u64,
        file_count: row.get::<i64, _>("file_count") as u64,
        total_bytes: row.get::<i64, _>("total_bytes") as u64,
        pair_count: row.get::<i64, _>("pair_count") as u64,
        heic_count: row.get::<i64, _>("heic_count") as u64,
        updated_at: row.get("updated_at"),
    }
}

#[async_trait]
impl FolderStatsRepository for SqliteFolderStatsRepository {
    async fn upsert_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
        stats: &FolderStats,
    ) -> Result<()> {
        let updated_at = if stats.updated_at <= 0 {
            unix_now()
        } else {
            stats.updated_at
        };
        sqlx::query(
            "INSERT INTO folder_stats (root_path, folder_path, frame_count, file_count, total_bytes, pair_count, heic_count, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(root_path, folder_path) DO UPDATE SET
                frame_count = excluded.frame_count,
                file_count = excluded.file_count,
                total_bytes = excluded.total_bytes,
                pair_count = excluded.pair_count,
                heic_count = excluded.heic_count,
                updated_at = excluded.updated_at",
        )
        .bind(root_path)
        .bind(folder_path)
        .bind(stats.frame_count as i64)
        .bind(stats.file_count as i64)
        .bind(stats.total_bytes as i64)
        .bind(stats.pair_count as i64)
        .bind(stats.heic_count as i64)
        .bind(updated_at)
        .execute(&self.pool)
        .await
        .map_err(db_err)?;
        Ok(())
    }

    async fn get_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
    ) -> Result<Option<FolderStats>> {
        let row = sqlx::query(
            "SELECT frame_count, file_count, total_bytes, pair_count, heic_count, updated_at
             FROM folder_stats
             WHERE root_path = ?1 AND folder_path = ?2",
        )
        .bind(root_path)
        .bind(folder_path)
        .fetch_optional(&self.pool)
        .await
        .map_err(db_err)?;

        Ok(row.as_ref().map(read_folder_stats))
    }

    async fn get_folder_stats_batch(
        &self,
        root_path: &str,
        folder_paths: &[String],
    ) -> Result<std::collections::HashMap<String, FolderStats>> {
        if folder_paths.is_empty() {
            return Ok(std::collections::HashMap::new());
        }

        let mut result = std::collections::HashMap::new();
        for chunk in folder_paths.chunks(500) {
            let mut qb: QueryBuilder<Sqlite> = QueryBuilder::new(
                "SELECT folder_path, frame_count, file_count, total_bytes, pair_count, heic_count, updated_at
                 FROM folder_stats
                 WHERE folder_path IN (",
            );
            {
                let mut separated = qb.separated(", ");
                for folder_path in chunk {
                    separated.push_bind(folder_path);
                }
                separated.push_unseparated(")");
            }
            qb.push(" ORDER BY (root_path = ")
                .push_bind(root_path)
                .push(") DESC, updated_at DESC");

            let rows = qb.build().fetch_all(&self.pool).await.map_err(db_err)?;
            for row in &rows {
                let folder_path: String = row.get("folder_path");
                result
                    .entry(folder_path)
                    .or_insert_with(|| read_folder_stats(row));
            }
        }

        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gallery_core::models::FileMetadata;
    use gallery_core::repos::CullFlagRepository;

    async fn setup_test_db() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::migrate!().run(&pool).await.expect("migrations");
        pool
    }

    #[tokio::test]
    async fn test_favourite_repo() {
        let pool = setup_test_db().await;
        let repo = SqliteFavouriteRepository::new(pool);

        repo.add_favourite("test/path.jpg".to_string())
            .await
            .unwrap();
        let favs = repo.get_favourites().await.unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].path, "test/path.jpg");

        repo.remove_favourite("test/path.jpg".to_string())
            .await
            .unwrap();
        let favs = repo.get_favourites().await.unwrap();
        assert_eq!(favs.len(), 0);
    }

    #[tokio::test]
    async fn test_photo_repo() {
        let pool = setup_test_db().await;
        let repo = SqlitePhotoRepository::new(pool);

        let photos = vec![PhotoMetadata {
            metadata: FileMetadata {
                name: "img.jpg".to_string(),
                modified: 100,
                created: 100,
                size: 500,
            },
            thumbnail_path: "thumb".to_string(),
            path: "img.jpg".to_string(),
            sidecar_path: Some("img.cr2".to_string()),
            sidecar_size: 1234,
            preview_path: None,
            exif: Some(gallery_core::models::ExifInfo {
                camera: Some("Canon EOS R5".to_string()),
                shutter: Some("1/200".to_string()),
                captured_at: Some(1_700_000_000),
                ..Default::default()
            }),
            is_raw: false,
            unreadable_reason: None,
        }];

        repo.batch_insert_photos(&photos).await.unwrap();

        let cached = repo.get_cached_photos_for_path("").await.unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].path, "img.jpg");
        assert_eq!(
            cached[0]
                .exif
                .as_ref()
                .and_then(|exif| exif.camera.as_deref()),
            Some("Canon EOS R5")
        );
        assert_eq!(cached[0].sidecar_path.as_deref(), Some("img.cr2"));

        let fetched = repo
            .get_photos_by_paths(&["img.jpg".to_string()])
            .await
            .unwrap();
        assert_eq!(fetched.len(), 1);
        assert_eq!(fetched[0].metadata.name, "img.jpg");
        assert_eq!(
            fetched[0]
                .exif
                .as_ref()
                .and_then(|exif| exif.camera.as_deref()),
            Some("Canon EOS R5")
        );
        assert_eq!(
            fetched[0].exif.as_ref().unwrap().captured_at,
            Some(1_700_000_000)
        );
        assert_eq!(fetched[0].sidecar_path.as_deref(), Some("img.cr2"));
    }

    #[tokio::test]
    async fn test_favourite_repo_prefix() {
        let pool = setup_test_db().await;
        let repo = SqliteFavouriteRepository::new(pool);

        repo.add_favourite("/a/1.jpg".to_string()).await.unwrap();
        repo.add_favourite("/a/2.jpg".to_string()).await.unwrap();
        repo.add_favourite("/b/1.jpg".to_string()).await.unwrap();

        let a_favs = repo.get_favourites_by_prefix("/a/").await.unwrap();
        assert_eq!(a_favs.len(), 2);

        repo.clear_favourites_by_prefix("/a/").await.unwrap();
        let remaining = repo.get_favourites().await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].path, "/b/1.jpg");
    }

    #[tokio::test]
    async fn test_workspace_repo() {
        let pool = setup_test_db().await;
        let repo = SqliteWorkspaceRepository::new(pool);

        let ws = Workspace {
            id: "ws-1".to_string(),
            name: "Folder A".to_string(),
            root_path: "/photos/a".to_string(),
            created_at: 1000,
            last_opened_at: 1000,
        };

        repo.upsert_workspace(&ws).await.unwrap();
        let workspaces = repo.get_workspaces().await.unwrap();
        assert_eq!(workspaces.len(), 1);
        assert_eq!(workspaces[0].name, "Folder A");

        let fetched = repo.get_workspace_by_path("/photos/a").await.unwrap();
        assert!(fetched.is_some());
        assert_eq!(fetched.unwrap().id, "ws-1");

        repo.remove_workspace("ws-1").await.unwrap();
        let workspaces_after = repo.get_workspaces().await.unwrap();
        assert_eq!(workspaces_after.len(), 0);
    }

    #[tokio::test]
    async fn test_cull_flag_persistence() {
        let pool = setup_test_db().await;
        let repo = SqliteFavouriteRepository::new(pool);

        assert_eq!(
            repo.get_flag("/a/1.jpg").await.unwrap(),
            CullFlag::Unflagged
        );

        repo.set_flag("/a/1.jpg", CullFlag::Picked).await.unwrap();
        repo.set_flag("/a/2.jpg", CullFlag::Rejected).await.unwrap();
        repo.set_flag("/b/3.jpg", CullFlag::Picked).await.unwrap();

        // One row per path: picking again does not duplicate.
        repo.set_flag("/a/1.jpg", CullFlag::Picked).await.unwrap();
        let flags = repo.list_flags().await.unwrap();
        assert_eq!(flags.len(), 3);
        assert_eq!(repo.get_flag("/a/1.jpg").await.unwrap(), CullFlag::Picked);
        assert_eq!(repo.get_flag("/a/2.jpg").await.unwrap(), CullFlag::Rejected);

        // Favourites are the picked set. A reject is not a favourite.
        let favs = repo.get_favourites().await.unwrap();
        assert_eq!(favs.len(), 2);
        assert!(favs.iter().all(|fav| fav.path != "/a/2.jpg"));

        // Reject replaces pick. The photo leaves the favourites list.
        repo.set_flag("/a/1.jpg", CullFlag::Rejected).await.unwrap();
        assert_eq!(repo.get_flag("/a/1.jpg").await.unwrap(), CullFlag::Rejected);
        let favs = repo.get_favourites().await.unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].path, "/b/3.jpg");

        let in_a = repo.list_flags_by_prefix("/a/").await.unwrap();
        assert_eq!(in_a.len(), 2);

        // Unflag deletes the row. Clearing favourites keeps rejects.
        repo.set_flag("/b/3.jpg", CullFlag::Unflagged)
            .await
            .unwrap();
        assert_eq!(
            repo.get_flag("/b/3.jpg").await.unwrap(),
            CullFlag::Unflagged
        );
        repo.set_flag("/b/3.jpg", CullFlag::Picked).await.unwrap();
        repo.clear_favourites().await.unwrap();
        let remaining = repo.list_flags().await.unwrap();
        assert!(remaining
            .iter()
            .all(|state| state.flag == CullFlag::Rejected));
        assert!(remaining.iter().any(|state| state.path == "/a/1.jpg"));
        assert!(repo.get_favourites().await.unwrap().is_empty());

        assert!(repo.set_flag("", CullFlag::Picked).await.is_err());
    }

    async fn insert_photo_paths(repo: &SqlitePhotoRepository, paths: &[&str]) {
        let photos: Vec<PhotoMetadata> = paths
            .iter()
            .map(|path| PhotoMetadata {
                metadata: FileMetadata {
                    name: path.rsplit(['/', '\\']).next().unwrap_or(path).to_string(),
                    modified: 100,
                    created: 100,
                    size: 500,
                },
                thumbnail_path: String::new(),
                path: (*path).to_string(),
                sidecar_path: None,
                sidecar_size: 0,
                preview_path: None,
                exif: None,
                is_raw: false,
                unreadable_reason: None,
            })
            .collect();
        repo.batch_insert_photos(&photos).await.unwrap();
    }

    #[tokio::test]
    async fn test_unreadable_reason_persists_and_clears() {
        let pool = setup_test_db().await;
        let repo = SqlitePhotoRepository::new(pool);

        let photo = |unreadable_reason: Option<&str>| PhotoMetadata {
            metadata: FileMetadata {
                name: "broken.jpg".to_string(),
                modified: 100,
                created: 100,
                size: 500,
            },
            thumbnail_path: String::new(),
            path: "/photos/broken.jpg".to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: unreadable_reason.map(str::to_string),
        };

        repo.batch_insert_photos(&[photo(Some("corrupt header"))])
            .await
            .unwrap();

        let cached = repo.get_cached_photos_for_path("/photos/").await.unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(
            cached[0].unreadable_reason.as_deref(),
            Some("corrupt header")
        );

        let fetched = repo
            .get_photos_by_paths(&["/photos/broken.jpg".to_string()])
            .await
            .unwrap();
        assert_eq!(fetched.len(), 1);
        assert_eq!(
            fetched[0].unreadable_reason.as_deref(),
            Some("corrupt header")
        );

        // Same mtime/size, reason cleared: the update must still be written.
        repo.batch_insert_photos(&[photo(None)]).await.unwrap();

        let cached = repo.get_cached_photos_for_path("/photos/").await.unwrap();
        assert_eq!(cached.len(), 1);
        assert!(cached[0].unreadable_reason.is_none());

        let fetched = repo
            .get_photos_by_paths(&["/photos/broken.jpg".to_string()])
            .await
            .unwrap();
        assert_eq!(fetched.len(), 1);
        assert!(fetched[0].unreadable_reason.is_none());
    }

    #[tokio::test]
    async fn test_list_unreadable_photos_excludes_healthy_sorts_and_clears() {
        let pool = setup_test_db().await;
        let repo = SqlitePhotoRepository::new(pool);

        let photo = |path: &str, unreadable_reason: Option<&str>| PhotoMetadata {
            metadata: FileMetadata {
                name: path.rsplit('/').next().unwrap_or(path).to_string(),
                modified: 100,
                created: 100,
                size: 500,
            },
            thumbnail_path: String::new(),
            path: path.to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: unreadable_reason.map(str::to_string),
        };

        repo.batch_insert_photos(&[
            photo("/photos/c.jpg", Some("truncated header")),
            photo("/photos/a.jpg", Some("unsupported codec")),
            photo("/photos/b.jpg", None),
        ])
        .await
        .unwrap();

        let unreadable = repo.list_unreadable_photos().await.unwrap();
        assert_eq!(
            unreadable,
            vec![
                ("/photos/a.jpg".to_string(), "unsupported codec".to_string()),
                ("/photos/c.jpg".to_string(), "truncated header".to_string()),
            ]
        );

        // Clearing the reason removes the row from the diagnostic listing.
        repo.batch_insert_photos(&[photo("/photos/a.jpg", None)])
            .await
            .unwrap();
        let unreadable = repo.list_unreadable_photos().await.unwrap();
        assert_eq!(
            unreadable,
            vec![("/photos/c.jpg".to_string(), "truncated header".to_string())]
        );
    }

    async fn cached_paths(
        photos: &SqlitePhotoRepository,
        favourites: &SqliteFavouriteRepository,
        prefix: &str,
    ) -> (Vec<String>, Vec<String>) {
        let mut cached: Vec<String> = photos
            .get_cached_photos_for_path(prefix)
            .await
            .unwrap()
            .into_iter()
            .map(|row| row.path)
            .collect();
        cached.sort();
        let mut favs: Vec<String> = favourites
            .get_favourites_by_prefix(prefix)
            .await
            .unwrap()
            .into_iter()
            .map(|fav| fav.path)
            .collect();
        favs.sort();
        (cached, favs)
    }

    async fn flag_paths(favourites: &SqliteFavouriteRepository, prefix: &str) -> Vec<String> {
        let mut paths: Vec<String> = favourites
            .list_flags_by_prefix(prefix)
            .await
            .unwrap()
            .into_iter()
            .map(|state| state.path)
            .collect();
        paths.sort();
        paths
    }

    #[tokio::test]
    async fn test_folder_prefix_boundaries_all_methods() {
        let pool = setup_test_db().await;
        let photos = SqlitePhotoRepository::new(pool.clone());
        let favourites = SqliteFavouriteRepository::new(pool);

        let paths = [
            "/photos/trip/1.jpg",
            "/photos/trip/sub/2.jpg",
            "/photos/trip-2/1.jpg",
        ];
        insert_photo_paths(&photos, &paths).await;
        for path in paths {
            favourites.add_favourite(path.to_string()).await.unwrap();
        }

        let trip = ["/photos/trip/1.jpg", "/photos/trip/sub/2.jpg"];
        let (cached, favs) = cached_paths(&photos, &favourites, "/photos/trip").await;
        assert_eq!(cached, trip);
        assert_eq!(favs, trip);
        assert_eq!(flag_paths(&favourites, "/photos/trip").await, trip);

        // Trailing slash behaves the same as the bare folder prefix.
        let (cached, favs) = cached_paths(&photos, &favourites, "/photos/trip/").await;
        assert_eq!(cached, trip);
        assert_eq!(favs, trip);
        assert_eq!(flag_paths(&favourites, "/photos/trip/").await, trip);

        // Clearing only removes the folder subtree, leaving sibling trip-2 intact.
        favourites
            .clear_favourites_by_prefix("/photos/trip")
            .await
            .unwrap();
        let remaining: Vec<String> = favourites
            .get_favourites()
            .await
            .unwrap()
            .into_iter()
            .map(|fav| fav.path)
            .collect();
        assert_eq!(remaining, vec!["/photos/trip-2/1.jpg".to_string()]);
        let flags = favourites.list_flags().await.unwrap();
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0].path, "/photos/trip-2/1.jpg");
        assert_eq!(flags[0].flag, CullFlag::Picked);
    }

    #[tokio::test]
    async fn test_folder_prefix_escapes_like_wildcards() {
        let pool = setup_test_db().await;
        let photos = SqlitePhotoRepository::new(pool.clone());
        let favourites = SqliteFavouriteRepository::new(pool);

        let target = "/photos/100%_raw/1.jpg";
        let paths = [
            target,
            "/photos/100X_raw/1.jpg",
            "/photos/100%Yraw/1.jpg",
            "/photos/100%_raw-2/1.jpg",
        ];
        insert_photo_paths(&photos, &paths).await;
        for path in paths {
            favourites.add_favourite(path.to_string()).await.unwrap();
        }

        let expected = vec![target.to_string()];
        let (cached, favs) = cached_paths(&photos, &favourites, "/photos/100%_raw").await;
        assert_eq!(cached, expected);
        assert_eq!(favs, expected);
        assert_eq!(flag_paths(&favourites, "/photos/100%_raw").await, expected);

        favourites
            .clear_favourites_by_prefix("/photos/100%_raw")
            .await
            .unwrap();
        let remaining: Vec<String> = favourites
            .get_favourites()
            .await
            .unwrap()
            .into_iter()
            .map(|fav| fav.path)
            .collect();
        assert_eq!(remaining.len(), 3);
        assert!(!remaining.contains(&target.to_string()));
    }

    #[tokio::test]
    async fn test_folder_prefix_windows_backslash_paths() {
        let pool = setup_test_db().await;
        let photos = SqlitePhotoRepository::new(pool.clone());
        let favourites = SqliteFavouriteRepository::new(pool);

        let trip = ["C:\\trip\\1.jpg", "C:\\trip\\sub\\2.jpg"];
        let sibling = "C:\\trip-2\\1.jpg";
        let paths = [trip[0], trip[1], sibling];
        insert_photo_paths(&photos, &paths).await;
        for path in paths {
            favourites.add_favourite(path.to_string()).await.unwrap();
        }

        let expected: Vec<String> = trip.iter().map(|p| (*p).to_string()).collect();
        for prefix in ["C:\\trip", "C:\\trip\\"] {
            let (cached, favs) = cached_paths(&photos, &favourites, prefix).await;
            assert_eq!(cached, expected);
            assert_eq!(favs, expected);
            assert_eq!(flag_paths(&favourites, prefix).await, expected);
        }

        favourites
            .clear_favourites_by_prefix("C:\\trip")
            .await
            .unwrap();
        let remaining: Vec<String> = favourites
            .get_favourites()
            .await
            .unwrap()
            .into_iter()
            .map(|fav| fav.path)
            .collect();
        assert_eq!(remaining, vec![sibling.to_string()]);
    }

    #[tokio::test]
    async fn test_empty_prefix_matches_all_photos() {
        let pool = setup_test_db().await;
        let photos = SqlitePhotoRepository::new(pool);

        let paths = ["/photos/a/1.jpg", "/photos/b/2.jpg"];
        insert_photo_paths(&photos, &paths).await;

        let cached = photos.get_cached_photos_for_path("").await.unwrap();
        assert_eq!(cached.len(), paths.len());
    }

    #[tokio::test]
    async fn test_existing_favourites_migrate_to_picked() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE IF NOT EXISTS favourites (path TEXT PRIMARY KEY NOT NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO favourites (path) VALUES (?1)")
            .bind("/shoots/keep.jpg")
            .execute(&pool)
            .await
            .unwrap();

        sqlx::migrate!().run(&pool).await.expect("migrations");

        let repo = SqliteFavouriteRepository::new(pool);
        let flags = repo.list_flags().await.unwrap();
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0].path, "/shoots/keep.jpg");
        assert_eq!(flags[0].flag, CullFlag::Picked);

        let favs = repo.get_favourites().await.unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].path, "/shoots/keep.jpg");
    }

    #[tokio::test]
    async fn test_sidecar_size_persists_updates_and_resets_when_unpaired() {
        let pool = setup_test_db().await;
        let repo = SqlitePhotoRepository::new(pool);

        let photo = |sidecar_path: Option<&str>, sidecar_size: u64| PhotoMetadata {
            metadata: FileMetadata {
                name: "img.jpg".to_string(),
                modified: 100,
                created: 100,
                size: 500,
            },
            thumbnail_path: "thumb".to_string(),
            path: "/pics/img.jpg".to_string(),
            sidecar_path: sidecar_path.map(str::to_string),
            sidecar_size,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: None,
        };

        repo.batch_insert_photos(&[photo(Some("/pics/img.CR2"), 4321)])
            .await
            .unwrap();

        let cached = repo.get_cached_photos_for_path("/pics/").await.unwrap();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].sidecar_path.as_deref(), Some("/pics/img.CR2"));
        assert_eq!(cached[0].sidecar_size, 4321);

        let fetched = repo
            .get_photos_by_paths(&["/pics/img.jpg".to_string()])
            .await
            .unwrap();
        assert_eq!(fetched.len(), 1);
        assert_eq!(fetched[0].sidecar_size, 4321);

        // Sidecar size updates even when identity and path stay the same.
        repo.batch_insert_photos(&[photo(Some("/pics/img.CR2"), 9999)])
            .await
            .unwrap();
        let cached = repo.get_cached_photos_for_path("/pics/").await.unwrap();
        assert_eq!(cached[0].sidecar_size, 9999);

        // Unpairing resets the stored size to 0.
        repo.batch_insert_photos(&[photo(None, 0)]).await.unwrap();
        let cached = repo.get_cached_photos_for_path("/pics/").await.unwrap();
        assert!(cached[0].sidecar_path.is_none());
        assert_eq!(cached[0].sidecar_size, 0);
        let fetched = repo
            .get_photos_by_paths(&["/pics/img.jpg".to_string()])
            .await
            .unwrap();
        assert_eq!(fetched[0].sidecar_size, 0);
    }

    #[tokio::test]
    async fn test_folder_stats_repo_upserts_and_batch_prefers_exact_root() {
        let pool = setup_test_db().await;
        let repo = SqliteFolderStatsRepository::new(pool);

        let stats = |frame_count: u64, total_bytes: u64, updated_at: i64| FolderStats {
            frame_count,
            file_count: frame_count + 1,
            total_bytes,
            pair_count: 1,
            heic_count: 2,
            updated_at,
        };

        assert!(repo
            .get_folder_stats("/root-a", "/root-a/album")
            .await
            .unwrap()
            .is_none());

        repo.upsert_folder_stats("/root-a", "/root-a/album", &stats(1, 100, 10))
            .await
            .unwrap();
        let fetched = repo
            .get_folder_stats("/root-a", "/root-a/album")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fetched, stats(1, 100, 10));
        assert!(repo
            .get_folder_stats("/root-b", "/root-a/album")
            .await
            .unwrap()
            .is_none());

        // Upsert replaces the row for the same key.
        repo.upsert_folder_stats("/root-a", "/root-a/album", &stats(3, 300, 20))
            .await
            .unwrap();
        let fetched = repo
            .get_folder_stats("/root-a", "/root-a/album")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(fetched, stats(3, 300, 20));

        // A newer row under another root is used only as a fallback.
        repo.upsert_folder_stats("/root-b", "/root-a/album", &stats(4, 400, 30))
            .await
            .unwrap();

        let paths = vec!["/root-a/album".to_string(), "/missing".to_string()];
        let batch = repo
            .get_folder_stats_batch("/root-a", &paths)
            .await
            .unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch["/root-a/album"], stats(3, 300, 20));

        // Requesting root-b picks root-b's exact row instead.
        let batch = repo
            .get_folder_stats_batch("/root-b", &paths)
            .await
            .unwrap();
        assert_eq!(batch["/root-a/album"], stats(4, 400, 30));

        // Without an exact root match, the newest updated_at wins.
        let batch = repo
            .get_folder_stats_batch("/root-c", &paths)
            .await
            .unwrap();
        assert_eq!(batch["/root-a/album"], stats(4, 400, 30));

        // Another folder with only older rows also resolves by newest updated_at.
        repo.upsert_folder_stats("/root-a", "/root-a/other", &stats(5, 500, 50))
            .await
            .unwrap();
        repo.upsert_folder_stats("/root-b", "/root-a/other", &stats(6, 600, 40))
            .await
            .unwrap();
        let batch = repo
            .get_folder_stats_batch("/root-c", &["/root-a/other".to_string()])
            .await
            .unwrap();
        assert_eq!(batch["/root-a/other"], stats(5, 500, 50));

        assert!(repo
            .get_folder_stats_batch("/root-a", &[])
            .await
            .unwrap()
            .is_empty());
    }
}
