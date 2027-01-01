use gallery_core::benchmark::BenchmarkLogger;
use gallery_core::events::EventHub;
use gallery_core::formats::{group_raw_jpeg_pairs, is_heic_path, is_raw_path};
use gallery_core::fs::FileSystem;
use gallery_core::image::ImageProcessor;
use gallery_core::models::{
    classify_source_error, is_source_unavailable_io, FileMetadata, FolderNode, FolderScanResult,
    FolderStats, GalleryError, LoadingMode, PhotoMetadata, RecentFolderSummary, Result,
};
use gallery_core::repos::{CachedPhotoRecord, FolderStatsRepository, PhotoRepository};
use gallery_core::thumbnail_cache::stored_thumbnail_is_current;
use gallery_core::work::{StaleCheck, WorkKey, WorkPriority};
use gallery_core::work_scheduler::ImageWorkScheduler;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

pub struct GalleryService {
    photo_repo: Arc<dyn PhotoRepository>,
    folder_stats_repo: Arc<dyn FolderStatsRepository>,
    image_processor: Arc<dyn ImageProcessor>,
    fs: Arc<dyn FileSystem>,
    benchmark_logger: Arc<dyn BenchmarkLogger>,
    runtime: tokio::runtime::Handle,
    scheduler: ImageWorkScheduler,
    events: Arc<dyn EventHub>,
}

impl GalleryService {
    pub fn new(
        photo_repo: Arc<dyn PhotoRepository>,
        folder_stats_repo: Arc<dyn FolderStatsRepository>,
        image_processor: Arc<dyn ImageProcessor>,
        fs: Arc<dyn FileSystem>,
        benchmark_logger: Arc<dyn BenchmarkLogger>,
        runtime: tokio::runtime::Handle,
        events: Arc<dyn EventHub>,
    ) -> Self {
        Self {
            photo_repo,
            folder_stats_repo,
            image_processor,
            fs,
            benchmark_logger,
            runtime,
            scheduler: ImageWorkScheduler::new(),
            events,
        }
    }

    pub fn scheduler(&self) -> &ImageWorkScheduler {
        &self.scheduler
    }

    pub async fn list_unreadable_photos(&self) -> Result<Vec<(String, String)>> {
        self.photo_repo.list_unreadable_photos().await
    }

    pub async fn scan_folder(
        &self,
        folder: &str,
        thumbnail_path: &str,
        mode: LoadingMode,
    ) -> Result<FolderScanResult> {
        use futures::stream::{self, StreamExt};
        use gallery_core::benchmark::BenchmarkEntry;

        let generation = self.scheduler.begin_generation().await;
        let start_time = std::time::Instant::now();
        log::info!(
            "Scanning folder: {} (Mode: {:?}, gen: {})",
            folder,
            mode,
            generation
        );

        let folder_path = PathBuf::from(folder);
        // Resolve the root listing before touching cached metadata: a
        // disconnected source must leave photos, cull flags, and marks intact.
        let image_files = match self.fs.list_images_in_dir(&folder_path).await {
            Ok(files) => files,
            Err(GalleryError::SourceUnavailable { path, reason }) => {
                log::warn!("Source unavailable during scan ({path}): {reason}");
                return Err(GalleryError::SourceUnavailable { path, reason });
            }
            Err(GalleryError::Io(io_err)) => {
                let err = classify_source_error(folder, io_err);
                if let GalleryError::SourceUnavailable { path, reason } = &err {
                    log::warn!("Source unavailable during scan ({path}): {reason}");
                }
                return Err(err);
            }
            Err(err) => return Err(err),
        };
        let groups = group_raw_jpeg_pairs(image_files);
        let file_count = groups.len();

        let mut prefix = folder.to_string();
        if !prefix.ends_with(std::path::MAIN_SEPARATOR) {
            prefix.push(std::path::MAIN_SEPARATOR);
        }

        let cached_rows = self.photo_repo.get_cached_photos_for_path(&prefix).await?;
        let db_lookup: HashMap<String, CachedPhotoRecord> = cached_rows
            .into_iter()
            .map(|record| (record.path.clone(), record))
            .collect();

        let fs_ref = &self.fs;
        let db_lookup_ref = &db_lookup;

        enum MetaResult {
            Cached {
                photo: PhotoMetadata,
                persist: bool,
                needs_exif: bool,
            },
            NeedsProcessing(PhotoMetadata),
            Failed(PhotoMetadata),
        }

        let mut needs_processing = Vec::new();
        let mut needs_exif = Vec::new();
        let mut all_photos = Vec::new();
        let mut pending_writes = Vec::new();

        // Critical path: stat + DB only. No EXIF, no decode.
        let mut metadata_stream = stream::iter(groups)
            .map(|group| async move {
                let file_path = group.primary;
                let sidecar_path_buf = group.sidecar;
                let sidecar = sidecar_path_buf
                    .as_ref()
                    .map(|path| path.to_string_lossy().into_owned());
                let sidecar_size = match sidecar_path_buf.as_ref() {
                    Some(sidecar_path) => fs_ref.file_len(sidecar_path).await.unwrap_or(0),
                    None => 0,
                };
                let path_str = file_path.to_string_lossy().to_string();
                let is_raw = is_raw_path(&file_path);
                let current_metadata = match fs_ref.get_file_metadata(&file_path).await {
                    Ok(metadata) => metadata,
                    Err(err) => {
                        let reason = format_unreadable_reason(&err);
                        log::warn!("Unreadable file during scan ({path_str}): {reason}");
                        let name = file_path
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                            .unwrap_or_else(|| path_str.clone());
                        return MetaResult::Failed(PhotoMetadata {
                            metadata: FileMetadata {
                                name,
                                modified: 0,
                                created: 0,
                                size: 0,
                            },
                            thumbnail_path: String::new(),
                            path: path_str,
                            sidecar_path: sidecar,
                            sidecar_size,
                            preview_path: None,
                            exif: None,
                            is_raw,
                            unreadable_reason: Some(reason),
                        });
                    }
                };

                if let Some(record) = db_lookup_ref.get(&path_str) {
                    let same_identity = current_metadata.modified as i64 == record.mtime
                        && current_metadata.size as i64 == record.size;
                    if record.unreadable_reason.is_some() && same_identity {
                        let photo = PhotoMetadata {
                            metadata: current_metadata,
                            thumbnail_path: record.thumbnail_path.clone(),
                            path: path_str,
                            sidecar_path: sidecar.clone(),
                            sidecar_size,
                            preview_path: record.preview_path.clone(),
                            exif: record.exif.clone(),
                            is_raw,
                            unreadable_reason: record.unreadable_reason.clone(),
                        };
                        let persist = record.sidecar_path != sidecar
                            || record.sidecar_size != sidecar_size as i64;
                        return MetaResult::Cached {
                            photo,
                            persist,
                            needs_exif: false,
                        };
                    }
                    let thumb_ready = thumbnail_is_ready(
                        &path_str,
                        &record.thumbnail_path,
                        record.mtime,
                        record.size,
                    );
                    if same_identity && thumb_ready {
                        let photo = PhotoMetadata {
                            metadata: current_metadata,
                            thumbnail_path: record.thumbnail_path.clone(),
                            path: path_str,
                            sidecar_path: sidecar.clone(),
                            sidecar_size,
                            preview_path: record.preview_path.clone(),
                            exif: record.exif.clone(),
                            is_raw,
                            unreadable_reason: None,
                        };
                        let persist = record.sidecar_path != sidecar
                            || record.sidecar_size != sidecar_size as i64;
                        let needs_exif = record.exif.is_none();
                        return MetaResult::Cached {
                            photo,
                            persist,
                            needs_exif,
                        };
                    }
                }

                MetaResult::NeedsProcessing(PhotoMetadata {
                    metadata: current_metadata,
                    thumbnail_path: String::new(),
                    path: path_str,
                    sidecar_path: sidecar,
                    sidecar_size,
                    preview_path: None,
                    exif: None,
                    is_raw,
                    unreadable_reason: None,
                })
            })
            .buffer_unordered(32);

        while let Some(result) = metadata_stream.next().await {
            match result {
                MetaResult::Cached {
                    photo,
                    persist,
                    needs_exif: missing_exif,
                } => {
                    if persist {
                        pending_writes.push(photo.clone());
                    }
                    if missing_exif {
                        needs_exif.push(photo.clone());
                    }
                    all_photos.push(photo);
                }
                MetaResult::NeedsProcessing(photo) => needs_processing.push(photo),
                MetaResult::Failed(photo) => {
                    pending_writes.push(photo.clone());
                    all_photos.push(photo);
                }
            }
        }

        if !pending_writes.is_empty() {
            self.photo_repo.batch_insert_photos(&pending_writes).await?;
        }

        // Direct-folder stats come straight from the scan groups already in
        // memory: no extra directory listing or file stat is needed here.
        let folder_stats =
            folder_stats_from_photos(all_photos.iter().chain(needs_processing.iter()));
        if let Err(err) = self
            .folder_stats_repo
            .upsert_folder_stats(folder, folder, &folder_stats)
            .await
        {
            log::warn!("Could not persist folder stats for {folder}: {err}");
        }

        let final_result = if mode == LoadingMode::Lazy {
            let total_found = all_photos.len() + needs_processing.len();
            log::info!(
                "Lazy mode: Returning {} photos immediately. {} need materialize, {} need EXIF.",
                total_found,
                needs_processing.len(),
                needs_exif.len()
            );

            let mut final_photos = all_photos;
            final_photos.extend(needs_processing.iter().cloned());

            self.spawn_background_work(
                generation,
                thumbnail_path.to_string(),
                needs_processing,
                needs_exif,
            );

            Ok(FolderScanResult {
                generation,
                photos: final_photos,
            })
        } else {
            // Sync: same scheduler, await every materialize before return.
            let thumb_path = thumbnail_path.to_string();
            let max_concurrent = self.scheduler.max_workers();
            let scheduler = self.scheduler.clone();
            let processor = self.image_processor.clone();
            let events = self.events.clone();

            let mut processed = Vec::new();
            let mut stream = stream::iter(needs_processing)
                .map(|photo| {
                    let scheduler = scheduler.clone();
                    let processor = processor.clone();
                    let thumb_path = thumb_path.clone();
                    async move {
                        let key = WorkKey::materialize(
                            photo.path.clone(),
                            photo.metadata.modified,
                            photo.metadata.size,
                        );
                        let sidecar = photo.sidecar_path.clone();
                        let sidecar_size = photo.sidecar_size;
                        let is_raw = photo.is_raw;
                        let metadata = photo.metadata.clone();
                        let path = photo.path.clone();
                        let job_path = path.clone();
                        let stale = scheduler.stale_check(generation);
                        match scheduler
                            .run(WorkPriority::Background, key, generation, move || {
                                let processor = processor.clone();
                                let thumb_path = thumb_path.clone();
                                async move {
                                    processor
                                        .convert_image_tracked(
                                            Path::new(&job_path),
                                            &thumb_path,
                                            stale,
                                        )
                                        .await
                                }
                            })
                            .await
                        {
                            Ok(mut meta) => {
                                meta.sidecar_path = sidecar;
                                meta.sidecar_size = sidecar_size;
                                meta.is_raw = is_raw;
                                meta.unreadable_reason = None;
                                Ok(meta)
                            }
                            Err(gallery_core::models::GalleryError::Cancelled) => {
                                Err(gallery_core::models::GalleryError::Cancelled)
                            }
                            Err(err) if is_missing_source_error(&err) => {
                                // The file (or its whole source) went away
                                // mid-scan: recording `unreadable_reason`
                                // here would corrupt the cached row with a
                                // per-file verdict that was never earned.
                                // Skip the write and keep the row intact.
                                log::warn!(
                                    "Source unavailable during scan ({path}): {err}; \
                                     cached row kept"
                                );
                                Err(err)
                            }
                            Err(err) => {
                                let reason = format_unreadable_reason(&err);
                                log::warn!("Unreadable file during scan ({path}): {reason}");
                                Ok(PhotoMetadata {
                                    metadata,
                                    thumbnail_path: String::new(),
                                    path,
                                    sidecar_path: sidecar,
                                    sidecar_size,
                                    preview_path: None,
                                    exif: None,
                                    is_raw,
                                    unreadable_reason: Some(reason),
                                })
                            }
                        }
                    }
                })
                .buffer_unordered(max_concurrent);

            while let Some(result) = stream.next().await {
                match result {
                    Ok(photo) => processed.push(photo),
                    // A folder switch mid-scan invalidates this session. Fail
                    // loudly so the caller discards the stale response instead
                    // of presenting a partial folder as complete.
                    Err(gallery_core::models::GalleryError::Cancelled) => {
                        return Err(gallery_core::models::GalleryError::Cancelled);
                    }
                    Err(err) => {
                        // Missing-source error: already warned, row kept
                        // intact on purpose instead of marked unreadable.
                        log::debug!("Scan materialize skipped: {err}");
                    }
                }
            }

            if !processed.is_empty() {
                for chunk in processed.chunks(100) {
                    self.photo_repo.batch_insert_photos(chunk).await?;
                    if self.scheduler.is_current(generation) {
                        let _ = events.emit_photos_updated(generation, chunk);
                    }
                }
                all_photos.extend(processed);
            }

            // EXIF-only for already-thumbed rows missing tags.
            self.spawn_background_work(
                generation,
                thumbnail_path.to_string(),
                Vec::new(),
                needs_exif,
            );

            Ok(FolderScanResult {
                generation,
                photos: all_photos,
            })
        };

        let elapsed = start_time.elapsed();
        let duration_ms = elapsed.as_millis() as u64;

        if final_result.is_ok() {
            let entry = BenchmarkEntry {
                timestamp: chrono::Utc::now(),
                approach_name: "priority_scheduler".to_string(),
                operation: "full_folder_scan".to_string(),
                file_count,
                duration_ms,
                avg_ms_per_image: if file_count > 0 {
                    duration_ms as f64 / file_count as f64
                } else {
                    0.0
                },
                cpu_cores_detected: std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(1),
                mode: format!("{:?}", mode),
            };
            let _ = self.benchmark_logger.log(entry).await;
        }

        log::info!("Scan folder ({:?}) took: {:?}", mode, elapsed);
        final_result
    }

    fn spawn_background_work(
        &self,
        generation: u64,
        thumbnail_path: String,
        needs_processing: Vec<PhotoMetadata>,
        needs_exif: Vec<PhotoMetadata>,
    ) {
        if needs_processing.is_empty() && needs_exif.is_empty() {
            return;
        }

        let photo_repo = self.photo_repo.clone();
        let processor = self.image_processor.clone();
        let scheduler = self.scheduler.clone();
        let events = self.events.clone();
        let bg_slots = gallery_core::work::recommended_background_slots(scheduler.max_workers());

        self.runtime.spawn(async move {
            use futures::stream::{self, StreamExt};

            // Let on-screen Interactive protocol work claim the pool first.
            scheduler
                .wait_until_interactive_idle(
                    std::time::Duration::from_millis(250),
                    std::time::Duration::from_secs(2),
                )
                .await;
            if !scheduler.is_current(generation) {
                log::info!("Background work skipped; gen={generation} is stale");
                return;
            }

            log::info!(
                "Background work gen={generation}: {} materialize, {} exif",
                needs_processing.len(),
                needs_exif.len()
            );

            // Larger chunks → fewer photos-updated storms while the user scrolls.
            const FLUSH_EVERY: usize = 64;
            let mut chunk: Vec<PhotoMetadata> = Vec::new();

            let mut materialize_stream = stream::iter(needs_processing)
                .map(|photo| {
                    let scheduler = scheduler.clone();
                    let processor = processor.clone();
                    let thumb_path = thumbnail_path.clone();
                    async move {
                        let key = WorkKey::materialize(
                            photo.path.clone(),
                            photo.metadata.modified,
                            photo.metadata.size,
                        );
                        let sidecar = photo.sidecar_path.clone();
                        let sidecar_size = photo.sidecar_size;
                        let is_raw = photo.is_raw;
                        let prior_exif = photo.exif.clone();
                        let metadata = photo.metadata.clone();
                        let path = photo.path.clone();
                        let job_path = path.clone();
                        let stale = scheduler.stale_check(generation);
                        match scheduler
                            .run(WorkPriority::Background, key, generation, move || {
                                let processor = processor.clone();
                                let thumb_path = thumb_path.clone();
                                async move {
                                    processor
                                        .convert_image_tracked(
                                            Path::new(&job_path),
                                            &thumb_path,
                                            stale,
                                        )
                                        .await
                                }
                            })
                            .await
                        {
                            Ok(mut processed) => {
                                processed.sidecar_path = sidecar;
                                processed.sidecar_size = sidecar_size;
                                processed.is_raw = is_raw;
                                processed.unreadable_reason = None;
                                match (&mut processed.exif, prior_exif) {
                                    (Some(incoming), Some(prior)) => {
                                        // Keep freshly read tags; fill gaps from the prior row.
                                        incoming.merge_gaps_from(&prior);
                                    }
                                    (None, Some(prior)) => processed.exif = Some(prior),
                                    _ => {}
                                }
                                Some(processed)
                            }
                            Err(gallery_core::models::GalleryError::Cancelled) => {
                                log::debug!("Background materialize skipped: cancelled");
                                None
                            }
                            Err(err) if is_missing_source_error(&err) => {
                                // Same rule as the Sync path: a disconnect or
                                // missing source is a session failure, not a
                                // per-file verdict. Never overwrite the
                                // cached DB row with `unreadable_reason`.
                                log::warn!(
                                    "Source unavailable during background scan \
                                     ({path}): {err}; cached row kept"
                                );
                                None
                            }
                            Err(err) => {
                                let reason = format_unreadable_reason(&err);
                                log::warn!(
                                    "Unreadable file during background scan ({path}): {reason}"
                                );
                                Some(PhotoMetadata {
                                    metadata,
                                    thumbnail_path: String::new(),
                                    path,
                                    sidecar_path: sidecar,
                                    sidecar_size,
                                    preview_path: None,
                                    exif: prior_exif,
                                    is_raw,
                                    unreadable_reason: Some(reason),
                                })
                            }
                        }
                    }
                })
                .buffer_unordered(bg_slots);

            while let Some(maybe) = materialize_stream.next().await {
                let Some(photo) = maybe else { continue };
                // Always persist so the next open is warm, even if the folder changed.
                chunk.push(photo);
                if chunk.len() >= FLUSH_EVERY {
                    flush_chunk(&photo_repo, &events, &scheduler, generation, &mut chunk).await;
                    // Let Interactive (visible thumbs / UI) claim the pool between batches.
                    breathe_for_interactive(&scheduler).await;
                }
            }

            let mut exif_stream = stream::iter(needs_exif)
                .map(|photo| {
                    let scheduler = scheduler.clone();
                    let processor = processor.clone();
                    async move {
                        let key = WorkKey::exif_only(
                            photo.path.clone(),
                            photo.metadata.modified,
                            photo.metadata.size,
                        );
                        let path = photo.path.clone();
                        match scheduler
                            .run(WorkPriority::Background, key, generation, move || {
                                let processor = processor.clone();
                                let mut photo = photo;
                                async move {
                                    photo.exif =
                                        processor.read_exif(Path::new(&path)).await.ok().flatten();
                                    Ok(photo)
                                }
                            })
                            .await
                        {
                            Ok(photo) => Some(photo),
                            Err(err) => {
                                log::debug!("Background EXIF skipped: {err}");
                                None
                            }
                        }
                    }
                })
                .buffer_unordered(bg_slots);

            while let Some(maybe) = exif_stream.next().await {
                let Some(photo) = maybe else { continue };
                chunk.push(photo);
                if chunk.len() >= FLUSH_EVERY {
                    flush_chunk(&photo_repo, &events, &scheduler, generation, &mut chunk).await;
                    breathe_for_interactive(&scheduler).await;
                }
            }

            if !chunk.is_empty() {
                flush_chunk(&photo_repo, &events, &scheduler, generation, &mut chunk).await;
            }
            log::info!("Background indexing complete for gen={generation}.");
        });
    }

    pub async fn get_or_create_thumbnail(
        &self,
        original_path: &Path,
        thumb_dir: &str,
    ) -> Result<String> {
        let metadata = self
            .schedule_materialize(original_path, thumb_dir, WorkPriority::Interactive)
            .await?;
        Ok(metadata.thumbnail_path)
    }

    /// Build the viewer preview for a RAW file and remember it. JPEG paths come back unchanged.
    pub async fn ensure_raw_preview(
        &self,
        original_path: &Path,
        thumb_dir: &str,
    ) -> Result<Option<String>> {
        if !is_raw_path(original_path) {
            return Ok(Some(original_path.to_string_lossy().into_owned()));
        }
        let metadata = self
            .schedule_materialize(original_path, thumb_dir, WorkPriority::Interactive)
            .await?;
        Ok(metadata.preview_path)
    }

    /// Decode a viewer preview through the bounded scheduler (`kind=preview`).
    /// Returns the on-disk WebP path.
    pub async fn get_or_create_preview(
        &self,
        original_path: &Path,
        thumb_dir: &str,
    ) -> Result<String> {
        self.preview_with_priority(original_path, thumb_dir, WorkPriority::Interactive)
            .await
    }

    /// Warm the viewer preview for a photo the user is likely to open next.
    /// Background priority, so visible thumbnails and the open viewer win.
    pub async fn warm_preview(&self, original_path: &Path, thumb_dir: &str) -> Result<String> {
        self.preview_with_priority(original_path, thumb_dir, WorkPriority::Background)
            .await
    }

    async fn preview_with_priority(
        &self,
        original_path: &Path,
        thumb_dir: &str,
        priority: WorkPriority,
    ) -> Result<String> {
        // `image::open` cannot read RAW containers. Route cold RAW previews
        // through materialization, which renders the embedded preview and
        // coalesces on the same `WorkKey::materialize` as background indexing.
        if is_raw_path(original_path) {
            let metadata = self
                .schedule_materialize(original_path, thumb_dir, priority)
                .await?;
            return metadata.preview_path.ok_or_else(|| {
                gallery_core::models::GalleryError::Unknown(
                    "RAW materialization returned no preview".to_string(),
                )
            });
        }

        let file_meta = self.fs.get_file_metadata(original_path).await?;
        let path_str = original_path.to_string_lossy().into_owned();
        let key = WorkKey::preview(path_str.clone(), file_meta.modified, file_meta.size);

        let mut attempts = 0;
        loop {
            attempts += 1;
            let generation = self.scheduler.current_generation();
            let processor = self.image_processor.clone();
            let path = original_path.to_path_buf();
            let thumb_dir = thumb_dir.to_string();
            let file_meta = file_meta.clone();
            let path_str = path_str.clone();
            let key = key.clone();
            match self
                .scheduler
                .run(priority, key, generation, move || {
                    let processor = processor.clone();
                    async move {
                        let preview = processor
                            .ensure_decoded_preview(&path, Path::new(&thumb_dir))
                            .await?;
                        Ok(PhotoMetadata {
                            metadata: file_meta,
                            thumbnail_path: String::new(),
                            path: path_str,
                            sidecar_path: None,
                            sidecar_size: 0,
                            preview_path: Some(preview.to_string_lossy().into_owned()),
                            exif: None,
                            is_raw: is_raw_path(&path),
                            unreadable_reason: None,
                        })
                    }
                })
                .await
            {
                Ok(metadata) => {
                    return metadata.preview_path.ok_or_else(|| {
                        gallery_core::models::GalleryError::Unknown(
                            "preview job returned no path".to_string(),
                        )
                    });
                }
                Err(gallery_core::models::GalleryError::Cancelled) if attempts < 2 => {
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
    }

    async fn schedule_materialize(
        &self,
        original_path: &Path,
        thumb_dir: &str,
        priority: WorkPriority,
    ) -> Result<PhotoMetadata> {
        let file_meta = self.fs.get_file_metadata(original_path).await?;
        let path_str = original_path.to_string_lossy().into_owned();
        let key = WorkKey::materialize(path_str, file_meta.modified, file_meta.size);
        let events = self.events.clone();
        let scheduler = self.scheduler.clone();

        // One retry covers "queued job drained by begin_generation" so the
        // thumbnail protocol does not answer 404 for a path that can still be
        // decoded under the live session (webview may cache that 404).
        let mut attempts = 0;
        let metadata = loop {
            attempts += 1;
            let generation = self.scheduler.current_generation();
            let processor = self.image_processor.clone();
            let photo_repo = self.photo_repo.clone();
            let path = original_path.to_path_buf();
            let thumb_dir = thumb_dir.to_string();
            let key = key.clone();
            let stale = self.scheduler.stale_check(generation);
            match self
                .scheduler
                .run(priority, key, generation, move || {
                    let processor = processor.clone();
                    let photo_repo = photo_repo.clone();
                    async move {
                        materialize_inner(&processor, &photo_repo, &path, &thumb_dir, stale).await
                    }
                })
                .await
            {
                Ok(metadata) => {
                    // Failure markers are terminal states, not new content: don't
                    // re-emit the grid for every protocol hit on a broken file.
                    if scheduler.is_current(generation)
                        && !metadata.thumbnail_path.ends_with(".no-preview")
                    {
                        let _ =
                            events.emit_photos_updated(generation, std::slice::from_ref(&metadata));
                    }
                    break metadata;
                }
                Err(gallery_core::models::GalleryError::Cancelled) if attempts < 2 => {
                    continue;
                }
                Err(err) => return Err(err),
            }
        };
        Ok(metadata)
    }

    /// Direct, non-recursive stats for one folder: one directory listing and
    /// one byte-size stat per primary/sidecar file, with no image decoding.
    async fn compute_direct_folder_stats(&self, folder_path: &Path) -> Result<FolderStats> {
        let image_files =
            self.fs
                .list_images_in_dir(folder_path)
                .await
                .map_err(|err| match err {
                    GalleryError::Io(io_err) => {
                        classify_source_error(folder_path.to_string_lossy().into_owned(), io_err)
                    }
                    other => other,
                })?;
        let groups = group_raw_jpeg_pairs(image_files);

        let mut stats = FolderStats {
            updated_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_secs() as i64)
                .unwrap_or(0),
            ..Default::default()
        };

        for group in groups {
            let primary_size = self.fs.file_len(&group.primary).await.unwrap_or(0);
            let sidecar_size = match group.sidecar.as_ref() {
                Some(sidecar) => self.fs.file_len(sidecar).await.unwrap_or(0),
                None => 0,
            };
            stats.frame_count += 1;
            stats.file_count += if group.sidecar.is_some() { 2 } else { 1 };
            stats.pair_count += if group.sidecar.is_some() { 1 } else { 0 };
            stats.total_bytes += primary_size + sidecar_size;
            // HEIC/HEIF count matches the entries yielded by
            // `list_images_in_dir` (macOS-only today until cross-platform HEIC
            // decoding lands), so SD/NAS scans do not need another directory walk.
            if is_heic_path(&group.primary) {
                stats.heic_count += 1;
            }
        }

        Ok(stats)
    }

    /// Recompute and persist cached stats for one folder under its root.
    pub async fn refresh_folder_stats(
        &self,
        root_path: &str,
        folder_path: &str,
    ) -> Result<FolderStats> {
        let stats = self
            .compute_direct_folder_stats(Path::new(folder_path))
            .await?;
        self.folder_stats_repo
            .upsert_folder_stats(root_path, folder_path, &stats)
            .await?;
        Ok(stats)
    }

    /// Cached summaries for the Home recent sessions list.
    ///
    /// Deduplicates paths in order and caps the batch at 20. Existence checks
    /// run on the blocking pool; stats come exclusively from cached
    /// `folder_stats` rows, with no directory listing or recursive walk.
    /// Free space is left for the command layer once a folder exists.
    pub async fn get_recent_folder_summaries(
        &self,
        paths: Vec<String>,
    ) -> Result<Vec<RecentFolderSummary>> {
        const MAX_RECENT_FOLDERS: usize = 20;

        let mut unique_paths = Vec::with_capacity(paths.len().min(MAX_RECENT_FOLDERS));
        let mut seen = std::collections::HashSet::new();
        for path in paths {
            if unique_paths.len() >= MAX_RECENT_FOLDERS {
                break;
            }
            if seen.insert(path.clone()) {
                unique_paths.push(path);
            }
        }

        if unique_paths.is_empty() {
            return Ok(Vec::new());
        }

        let paths_for_exists = unique_paths.clone();
        let exists = tokio::task::spawn_blocking(move || {
            paths_for_exists
                .iter()
                .map(|path| Path::new(path).exists())
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|err| {
            log::warn!("Could not check recent folder paths: {err}");
            GalleryError::Io(std::io::Error::other(err.to_string()))
        })?;

        let mut summaries = Vec::with_capacity(unique_paths.len());
        for (path, exists) in unique_paths.into_iter().zip(exists) {
            let subtree = self
                .folder_stats_repo
                .get_folder_stats_subtree(&path)
                .await
                .unwrap_or_default();
            let (stats, subfolder_count) = rollup_folder_stats(&path, &subtree);
            let has_stats = stats.is_some();
            let stats = stats.unwrap_or_default();
            summaries.push(RecentFolderSummary {
                path,
                exists,
                has_stats,
                frame_count: stats.frame_count,
                file_count: stats.file_count,
                total_bytes: stats.total_bytes,
                pair_count: stats.pair_count,
                heic_count: stats.heic_count,
                subfolder_count,
                free_space_bytes: None,
                free_space_label: None,
            });
        }

        Ok(summaries)
    }

    /// One directory level. The sidebar asks again when a node is expanded,
    /// so opening a folder does not walk the rest of the tree.
    pub async fn get_folder_tree(&self, root: &str) -> Result<FolderNode> {
        let root_path = Path::new(root);
        let name = root_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(root)
            .to_string();

        let subfolders = self.fs.list_subfolders(root_path).await?;
        let mut children = Vec::with_capacity(subfolders.len());
        for folder in subfolders {
            let path_str = folder.to_string_lossy().to_string();
            let child_name = folder
                .file_name()
                .and_then(|s| s.to_str())
                .map(str::to_owned)
                .unwrap_or_else(|| path_str.clone());
            let has_children = self
                .fs
                .list_subfolders(&folder)
                .await
                .map(|nested| !nested.is_empty())
                .unwrap_or(false);
            let relative_path = Path::new(&path_str)
                .strip_prefix(root_path)
                .map(|relative| {
                    relative
                        .components()
                        .map(|component| component.as_os_str().to_string_lossy())
                        .collect::<Vec<_>>()
                        .join("/")
                })
                .ok();
            children.push(FolderNode {
                name: child_name,
                path: path_str,
                children: Vec::new(),
                has_children,
                stats: None,
                relative_path,
            });
        }

        let stats_map = self
            .folder_stats_repo
            .get_folder_stats_subtree(root)
            .await
            .unwrap_or_default();

        for child in &mut children {
            child.stats = rollup_folder_stats(&child.path, &stats_map).0;
        }

        let has_children = !children.is_empty();
        Ok(FolderNode {
            name,
            path: root.to_string(),
            children,
            has_children,
            stats: rollup_folder_stats(root, &stats_map).0,
            relative_path: Some(String::new()),
        })
    }
}

async fn materialize_inner(
    processor: &Arc<dyn ImageProcessor>,
    photo_repo: &Arc<dyn PhotoRepository>,
    original_path: &Path,
    thumb_dir: &str,
    stale: StaleCheck,
) -> Result<PhotoMetadata> {
    let mut metadata = processor
        .convert_image_tracked(original_path, thumb_dir, stale)
        .await?;
    metadata.unreadable_reason = None;
    if let Ok(existing) = photo_repo
        .get_photos_by_paths(&[metadata.path.clone()])
        .await
    {
        if let Some(row) = existing.into_iter().next() {
            if metadata.sidecar_path.is_none() {
                metadata.sidecar_path = row.sidecar_path;
            }
            if metadata.sidecar_size == 0 {
                metadata.sidecar_size = row.sidecar_size;
            }
            match (&mut metadata.exif, row.exif) {
                (Some(incoming), Some(prior)) => incoming.merge_gaps_from(&prior),
                (None, Some(prior)) => metadata.exif = Some(prior),
                _ => {}
            }
            if metadata.preview_path.is_none() {
                metadata.preview_path = row.preview_path;
            }
        }
    }
    photo_repo
        .batch_insert_photos(std::slice::from_ref(&metadata))
        .await?;
    Ok(metadata)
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

/// Roll cached direct folder stats up for `prefix` and every cached descendant
/// under it. Each `folder_stats` row stores only direct photos, so summing the
/// matched rows never double-counts. Returns `(None, 0)` when nothing matches.
fn rollup_folder_stats(
    prefix: &str,
    entries: &HashMap<String, FolderStats>,
) -> (Option<FolderStats>, u64) {
    let mut rollup: Option<FolderStats> = None;
    let mut subfolder_count = 0_u64;

    for (path, stats) in entries {
        if !path_within_prefix(prefix, path) {
            continue;
        }
        if path != prefix && stats.frame_count > 0 {
            subfolder_count += 1;
        }
        match &mut rollup {
            Some(total) => {
                total.frame_count += stats.frame_count;
                total.file_count += stats.file_count;
                total.total_bytes += stats.total_bytes;
                total.pair_count += stats.pair_count;
                total.heic_count += stats.heic_count;
                total.updated_at = total.updated_at.max(stats.updated_at);
            }
            None => rollup = Some(stats.clone()),
        }
    }

    (rollup, subfolder_count)
}

fn folder_stats_from_photos<'a>(photos: impl Iterator<Item = &'a PhotoMetadata>) -> FolderStats {
    let mut stats = FolderStats {
        updated_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_secs() as i64)
            .unwrap_or(0),
        ..Default::default()
    };
    for photo in photos {
        let has_sidecar = photo.sidecar_path.is_some();
        stats.frame_count += 1;
        stats.file_count += if has_sidecar { 2 } else { 1 };
        stats.pair_count += if has_sidecar { 1 } else { 0 };
        stats.total_bytes += photo.metadata.size + photo.sidecar_size;
        if is_heic_path(Path::new(&photo.path)) {
            stats.heic_count += 1;
        }
    }
    stats
}

fn format_unreadable_reason(err: impl std::fmt::Display) -> String {
    let raw = err.to_string();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "Unreadable image".to_string();
    }
    const MAX_CHARS: usize = 200;
    if trimmed.chars().count() <= MAX_CHARS {
        trimmed.to_string()
    } else {
        let mut s: String = trimmed.chars().take(MAX_CHARS).collect();
        s.push('…');
        s
    }
}

/// True when a materialize error means the source went away mid-session: a
/// disconnected drive, a renamed/removed folder (parent dir missing), or a
/// listed file that no longer exists. Persisting `unreadable_reason` for
/// those would corrupt cached rows with a per-file verdict that was never
/// earned; only genuine decode/format corruption on an existing, readable
/// file is allowed through (see `infra::image::convert_inner`, which returns
/// `GalleryError::Image` for that case).
///
/// `ImageWorkScheduler` flattens job failures into `GalleryError::Unknown`
/// holding the original `Display` text (`JobError::Failed`), so the two
/// flattened missing-source shapes — `Source unavailable (path): reason` and
/// `IO error: <detail> (os error N)` — are classified with the same rules as
/// the typed variants. `NotFound`/ENOENT is deliberately included here: a
/// file that existed while listing but no longer stats is a missing-source
/// condition, and later scans prune the stale row once the source returns.
fn is_missing_source_error(err: &GalleryError) -> bool {
    match err {
        GalleryError::SourceUnavailable { .. } => true,
        GalleryError::Io(io_err) => is_source_unavailable_io(io_err),
        GalleryError::Unknown(message) => missing_source_text(message),
        _ => false,
    }
}

/// Classify a scheduler-flattened error message from an
/// [`GalleryError::SourceUnavailable`] or [`GalleryError::Io`] `Display`.
fn missing_source_text(message: &str) -> bool {
    let text = message
        .strip_prefix("Unknown error: ")
        .unwrap_or(message)
        .trim_start();
    if text.starts_with("Source unavailable (") {
        return true;
    }
    let Some(detail) = text.strip_prefix("IO error: ") else {
        return false;
    };
    match io_os_error_code(detail) {
        Some(code) => is_source_unavailable_io(&std::io::Error::from_raw_os_error(code)),
        None => false,
    }
}

/// Extract the trailing `(os error N)` that `std::io::Error` renders for raw
/// OS codes, e.g. `"Stale file handle (os error 116)"` -> `Some(116)`.
fn io_os_error_code(text: &str) -> Option<i32> {
    let rest = text
        .rfind("(os error ")
        .map(|index| &text[index + "(os error ".len()..])?;
    let digits = rest.split(')').next()?;
    digits.parse::<i32>().ok()
}

async fn flush_chunk(
    photo_repo: &Arc<dyn PhotoRepository>,
    events: &Arc<dyn EventHub>,
    scheduler: &ImageWorkScheduler,
    generation: u64,
    chunk: &mut Vec<PhotoMetadata>,
) {
    if chunk.is_empty() {
        return;
    }
    // Always persist so the next open is warm, even if the folder changed.
    let _ = photo_repo.batch_insert_photos(chunk).await;
    if scheduler.is_current(generation) {
        let _ = events.emit_photos_updated(generation, chunk);
    }
    chunk.clear();
}

/// Pause background indexing briefly so Interactive work and the webview can run.
async fn breathe_for_interactive(scheduler: &ImageWorkScheduler) {
    scheduler
        .wait_until_interactive_idle(
            std::time::Duration::from_millis(50),
            std::time::Duration::from_millis(200),
        )
        .await;
    tokio::task::yield_now().await;
}

/// True when the stored thumb path is usable for this identity.
/// Native web formats store the source path as the "thumbnail".
/// A `.no-preview` marker path counts as ready while the marker file still
/// exists: the file was proven undecodable, so scans must not requeue it.
/// Deleting the marker (or editing the source, which changes the identity)
/// retries the decode.
fn thumbnail_is_ready(source_path: &str, thumb_path: &str, mtime: i64, size: i64) -> bool {
    if thumb_path.is_empty() {
        // Empty path is a durable "no preview" marker for RAW only.
        return is_raw_path(Path::new(source_path));
    }
    if thumb_path.ends_with(".no-preview") {
        return Path::new(thumb_path).is_file();
    }
    if thumb_path == source_path {
        // svg/webp/gif store the original path; the scan already saw the file.
        return true;
    }
    stored_thumbnail_is_current(thumb_path, mtime, size) && Path::new(thumb_path).exists()
}

#[cfg(test)]
mod thumb_ready_tests {
    use super::thumbnail_is_ready;

    #[test]
    fn native_format_source_path_counts_as_ready() {
        assert!(thumbnail_is_ready("/pics/a.webp", "/pics/a.webp", 1, 2));
        assert!(thumbnail_is_ready("/pics/a.gif", "/pics/a.gif", 1, 2));
    }

    #[test]
    fn empty_raw_placeholder_is_ready() {
        assert!(thumbnail_is_ready("/pics/a.CR2", "", 1, 2));
    }

    #[test]
    fn empty_non_raw_is_not_ready() {
        assert!(!thumbnail_is_ready("/pics/a.jpg", "", 1, 2));
    }

    #[test]
    fn existing_failure_marker_counts_as_ready() {
        let dir = std::env::temp_dir().join(format!(
            "lixa-marker-ready-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("abc_1_2.no-preview");
        std::fs::write(&marker, b"").unwrap();
        assert!(thumbnail_is_ready(
            "/pics/a.jpg",
            marker.to_str().unwrap(),
            1,
            2
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn missing_failure_marker_retries() {
        assert!(!thumbnail_is_ready(
            "/pics/a.jpg",
            "/cache/abc_1_2.no-preview",
            1,
            2
        ));
    }
}

#[cfg(test)]
mod recent_folder_summary_tests {
    use super::GalleryService;
    use crate::tests::fakes::{
        FakeBenchmarkLogger, FakeEventHub, FakeFileSystem, FakeFolderStatsRepository,
        FakeImageProcessor, FakePhotoRepository,
    };
    use gallery_core::models::{FileMetadata, FolderStats};
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    fn service_with_stats_and_fs(
        stats_repo: Arc<FakeFolderStatsRepository>,
        fs: Arc<FakeFileSystem>,
    ) -> GalleryService {
        GalleryService::new(
            Arc::new(FakePhotoRepository {
                photos: Mutex::new(vec![]),
            }),
            stats_repo,
            Arc::new(FakeImageProcessor),
            fs,
            Arc::new(FakeBenchmarkLogger),
            tokio::runtime::Handle::current(),
            Arc::new(FakeEventHub),
        )
    }

    fn service_with_stats(stats_repo: Arc<FakeFolderStatsRepository>) -> GalleryService {
        service_with_stats_and_fs(
            stats_repo,
            Arc::new(FakeFileSystem {
                files: Mutex::new(vec![]),
                copied: Mutex::new(vec![]),
            }),
        )
    }

    fn stats(
        frame_count: u64,
        file_count: u64,
        total_bytes: u64,
        pair_count: u64,
        heic_count: u64,
        updated_at: i64,
    ) -> FolderStats {
        FolderStats {
            frame_count,
            file_count,
            total_bytes,
            pair_count,
            heic_count,
            updated_at,
        }
    }

    fn dir_entry(path: &str) -> (PathBuf, FileMetadata) {
        (
            PathBuf::from(path),
            FileMetadata {
                name: String::new(),
                modified: 0,
                created: 0,
                size: 0,
            },
        )
    }

    fn unique_temp_base(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("lixa-{label}-{}-{nanos}", std::process::id()))
    }

    #[tokio::test]
    async fn recent_summaries_handle_empty_input() {
        let service = service_with_stats(Arc::new(FakeFolderStatsRepository::new()));
        let summaries = service
            .get_recent_folder_summaries(Vec::new())
            .await
            .unwrap();
        assert!(summaries.is_empty());
    }

    #[tokio::test]
    async fn recent_summaries_dedupe_preserve_order_and_cap_at_twenty() {
        let service = service_with_stats(Arc::new(FakeFolderStatsRepository::new()));
        let base = unique_temp_base("recent-missing");
        let path = |index: usize| {
            base.join(format!("shoot-{index}"))
                .to_string_lossy()
                .into_owned()
        };

        let mut input = vec![path(0), path(0), path(1), path(2), path(1)];
        for index in 3..26 {
            input.push(path(index));
        }

        let summaries = service.get_recent_folder_summaries(input).await.unwrap();

        assert_eq!(summaries.len(), 20);
        for (index, summary) in summaries.iter().enumerate() {
            assert_eq!(summary.path, path(index));
            assert!(!summary.exists);
            assert!(!summary.has_stats);
            assert_eq!(summary.free_space_bytes, None);
            assert_eq!(summary.free_space_label, None);
        }
    }

    #[tokio::test]
    async fn recent_summaries_mark_missing_path_offline_but_keep_cached_stats() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        let base = unique_temp_base("recent-offline");
        let offline_path = base.join("card").to_string_lossy().into_owned();
        {
            let mut rows = stats_repo.rows.lock().unwrap();
            rows.insert(
                (offline_path.clone(), offline_path.clone()),
                FolderStats {
                    frame_count: 12,
                    file_count: 15,
                    total_bytes: 9_000,
                    pair_count: 3,
                    heic_count: 1,
                    updated_at: 42,
                },
            );
        }
        let service = service_with_stats(stats_repo);

        let summaries = service
            .get_recent_folder_summaries(vec![offline_path.clone()])
            .await
            .unwrap();

        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert_eq!(summary.path, offline_path);
        assert!(!summary.exists);
        assert!(summary.has_stats);
        assert_eq!(summary.frame_count, 12);
        assert_eq!(summary.file_count, 15);
        assert_eq!(summary.total_bytes, 9_000);
        assert_eq!(summary.pair_count, 3);
        assert_eq!(summary.heic_count, 1);
        assert_eq!(summary.free_space_bytes, None);
        assert_eq!(summary.free_space_label, None);
    }

    #[tokio::test]
    async fn recent_summaries_return_cached_stats_for_existing_folder() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        let dir = unique_temp_base("recent-existing");
        std::fs::create_dir_all(&dir).unwrap();
        let folder_path = dir.to_string_lossy().into_owned();
        {
            let mut rows = stats_repo.rows.lock().unwrap();
            rows.insert(
                (folder_path.clone(), folder_path.clone()),
                FolderStats {
                    frame_count: 412,
                    file_count: 520,
                    total_bytes: 6_400_000_000,
                    pair_count: 80,
                    heic_count: 14,
                    updated_at: 7,
                },
            );
        }
        let service = service_with_stats(stats_repo);

        let summaries = service
            .get_recent_folder_summaries(vec![folder_path.clone()])
            .await
            .unwrap();

        std::fs::remove_dir_all(&dir).unwrap();

        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert_eq!(summary.path, folder_path);
        assert!(summary.exists);
        assert!(summary.has_stats);
        assert_eq!(summary.frame_count, 412);
        assert_eq!(summary.file_count, 520);
        assert_eq!(summary.total_bytes, 6_400_000_000);
        assert_eq!(summary.pair_count, 80);
        assert_eq!(summary.heic_count, 14);
        // Free space is populated by the command layer, not the service.
        assert_eq!(summary.free_space_bytes, None);
        assert_eq!(summary.free_space_label, None);
        assert_eq!(summary.subfolder_count, 0);
    }

    #[tokio::test]
    async fn recent_summaries_roll_up_subfolders_for_parent_without_direct_photos() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        let parent = "/photos/marriage".to_string();
        let engagement = format!("{parent}/ENGAGEMENT");
        let candid = format!("{parent}/CANDID");
        {
            let mut rows = stats_repo.rows.lock().unwrap();
            rows.insert((parent.clone(), parent.clone()), stats(0, 0, 0, 0, 0, 10));
            rows.insert((parent.clone(), engagement), stats(2, 3, 1_000, 1, 0, 20));
            rows.insert((parent.clone(), candid), stats(4, 5, 2_000, 2, 1, 30));
        }
        let service = service_with_stats(stats_repo);

        let summaries = service
            .get_recent_folder_summaries(vec![parent.clone()])
            .await
            .unwrap();

        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert_eq!(summary.path, parent);
        assert!(summary.has_stats);
        assert_eq!(summary.frame_count, 6);
        assert_eq!(summary.file_count, 8);
        assert_eq!(summary.total_bytes, 3_000);
        assert_eq!(summary.pair_count, 3);
        assert_eq!(summary.heic_count, 1);
        assert_eq!(summary.subfolder_count, 2);
    }

    #[tokio::test]
    async fn recent_summaries_keep_has_stats_for_visited_empty_folder() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        let folder = "/photos/empty-shoot".to_string();
        stats_repo
            .rows
            .lock()
            .unwrap()
            .insert((folder.clone(), folder.clone()), stats(0, 0, 0, 0, 0, 5));
        let service = service_with_stats(stats_repo);

        let summaries = service
            .get_recent_folder_summaries(vec![folder.clone()])
            .await
            .unwrap();

        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert_eq!(summary.path, folder);
        assert!(summary.has_stats);
        assert_eq!(summary.frame_count, 0);
        assert_eq!(summary.file_count, 0);
        assert_eq!(summary.total_bytes, 0);
        assert_eq!(summary.subfolder_count, 0);
    }

    #[tokio::test]
    async fn recent_summaries_exclude_sibling_prefix_from_rollup() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        {
            let mut rows = stats_repo.rows.lock().unwrap();
            rows.insert(
                ("/shoot".to_string(), "/shoot".to_string()),
                stats(1, 1, 100, 0, 0, 10),
            );
            rows.insert(
                ("/shoot".to_string(), "/shoot/sub".to_string()),
                stats(2, 2, 200, 0, 0, 20),
            );
            rows.insert(
                ("/shoot-2".to_string(), "/shoot-2".to_string()),
                stats(5, 5, 500, 0, 0, 30),
            );
            rows.insert(
                ("/shoot-2".to_string(), "/shoot-2/sub".to_string()),
                stats(5, 5, 500, 0, 0, 40),
            );
        }
        let service = service_with_stats(stats_repo);

        let summaries = service
            .get_recent_folder_summaries(vec!["/shoot".to_string()])
            .await
            .unwrap();

        assert_eq!(summaries.len(), 1);
        let summary = &summaries[0];
        assert!(summary.has_stats);
        assert_eq!(summary.frame_count, 3);
        assert_eq!(summary.file_count, 3);
        assert_eq!(summary.total_bytes, 300);
        assert_eq!(summary.subfolder_count, 1);
    }

    #[tokio::test]
    async fn recent_summaries_roll_up_multi_level_nesting_without_double_counting() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        {
            let mut rows = stats_repo.rows.lock().unwrap();
            rows.insert(
                ("/library".to_string(), "/library/marriage".to_string()),
                stats(3, 4, 300, 1, 0, 10),
            );
            rows.insert(
                ("/library".to_string(), "/library/marriage/DAY1".to_string()),
                stats(5, 6, 500, 2, 1, 20),
            );
            rows.insert(
                (
                    "/library".to_string(),
                    "/library/marriage/DAY1/RAW".to_string(),
                ),
                stats(7, 7, 700, 0, 0, 30),
            );
        }
        let service = service_with_stats(stats_repo);

        let summaries = service
            .get_recent_folder_summaries(vec![
                "/library/marriage".to_string(),
                "/library/marriage/DAY1".to_string(),
            ])
            .await
            .unwrap();

        assert_eq!(summaries.len(), 2);
        let marriage = &summaries[0];
        assert!(marriage.has_stats);
        assert_eq!(marriage.frame_count, 15);
        assert_eq!(marriage.file_count, 17);
        assert_eq!(marriage.total_bytes, 1_500);
        assert_eq!(marriage.pair_count, 3);
        assert_eq!(marriage.heic_count, 1);
        assert_eq!(marriage.subfolder_count, 2);

        let day1 = &summaries[1];
        assert!(day1.has_stats);
        assert_eq!(day1.frame_count, 12);
        assert_eq!(day1.file_count, 13);
        assert_eq!(day1.total_bytes, 1_200);
        assert_eq!(day1.pair_count, 2);
        assert_eq!(day1.heic_count, 1);
        assert_eq!(day1.subfolder_count, 1);
    }

    #[tokio::test]
    async fn folder_tree_attaches_rolled_up_stats_to_root_and_children() {
        let stats_repo = Arc::new(FakeFolderStatsRepository::new());
        {
            let mut rows = stats_repo.rows.lock().unwrap();
            rows.insert(
                ("/tree".to_string(), "/tree".to_string()),
                stats(1, 1, 100, 0, 0, 10),
            );
            rows.insert(
                ("/tree".to_string(), "/tree/marriage".to_string()),
                stats(0, 0, 0, 0, 0, 11),
            );
            rows.insert(
                ("/tree".to_string(), "/tree/marriage/DAY1".to_string()),
                stats(2, 2, 200, 0, 0, 12),
            );
            rows.insert(
                ("/tree".to_string(), "/tree/marriage/DAY1/RAW".to_string()),
                stats(3, 3, 300, 0, 0, 13),
            );
        }
        let fs = Arc::new(FakeFileSystem {
            files: Mutex::new(vec![
                dir_entry("/tree"),
                dir_entry("/tree/marriage"),
                dir_entry("/tree/marriage/DAY1"),
                dir_entry("/tree/marriage/DAY1/RAW"),
            ]),
            copied: Mutex::new(vec![]),
        });
        let service = service_with_stats_and_fs(stats_repo, fs);

        let tree = service.get_folder_tree("/tree").await.unwrap();

        assert_eq!(tree.stats, Some(stats(6, 6, 600, 0, 0, 13)));
        assert_eq!(tree.children.len(), 1);
        let marriage = &tree.children[0];
        assert_eq!(marriage.name, "marriage");
        assert_eq!(marriage.path, "/tree/marriage");
        assert_eq!(marriage.stats, Some(stats(5, 5, 500, 0, 0, 13)));
        assert!(marriage.has_children);
        assert!(marriage.children.is_empty());
    }
}
