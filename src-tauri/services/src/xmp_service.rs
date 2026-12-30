use gallery_core::formats::group_raw_jpeg_pairs;
use gallery_core::fs::FileSystem;
use gallery_core::models::{ColorLabel, CullFlag, GalleryError, PhotoMarks, Result};
use gallery_core::repos::{CullFlagRepository, PhotoMarksRepository};
use gallery_core::xmp::{
    SidecarNaming, XmpExportReport, XmpImportReport, XmpMetadata, XmpSidecarStore,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub struct XmpService {
    store: Arc<dyn XmpSidecarStore>,
    flag_repo: Arc<dyn CullFlagRepository>,
    marks_repo: Arc<dyn PhotoMarksRepository>,
    fs: Arc<dyn FileSystem>,
}

impl XmpService {
    pub fn new(
        store: Arc<dyn XmpSidecarStore>,
        flag_repo: Arc<dyn CullFlagRepository>,
        marks_repo: Arc<dyn PhotoMarksRepository>,
        fs: Arc<dyn FileSystem>,
    ) -> Self {
        Self {
            store,
            flag_repo,
            marks_repo,
            fs,
        }
    }

    pub async fn sync_photo_to_xmp(&self, path: &str, naming: SidecarNaming) -> Result<String> {
        if path.is_empty() {
            return Err(GalleryError::InvalidPath("empty path".to_string()));
        }

        let flag = self.flag_repo.get_flag(path).await?;
        let marks = self.marks_repo.get_marks(path).await?;
        let metadata = build_metadata(flag, &marks);

        let store = Arc::clone(&self.store);
        let photo_path = PathBuf::from(path);
        let written = tokio::task::spawn_blocking(move || {
            store.write(Path::new(&photo_path), naming, &metadata)
        })
        .await
        .map_err(|err| GalleryError::Unknown(format!("xmp write task failed: {err}")))??;
        Ok(written.to_string_lossy().into_owned())
    }

    pub async fn import_folder_xmp(
        &self,
        folder: &str,
        naming: SidecarNaming,
    ) -> Result<XmpImportReport> {
        let files = self.fs.list_images_in_dir(Path::new(folder)).await?;
        let groups = group_raw_jpeg_pairs(files);

        let mut report = XmpImportReport::default();
        for group in groups {
            report.scanned += 1;
            let primary = group.primary;
            let primary_str = primary.to_string_lossy().into_owned();
            let sidecar = group.sidecar;

            let store = Arc::clone(&self.store);
            let read_primary = primary.clone();
            let read_result = tokio::task::spawn_blocking(move || {
                let target = if store.find_existing(&read_primary, naming).is_some() {
                    read_primary.clone()
                } else if let Some(candidate) = sidecar.as_ref() {
                    if store.find_existing(candidate, naming).is_some() {
                        candidate.clone()
                    } else {
                        read_primary.clone()
                    }
                } else {
                    read_primary.clone()
                };
                store.read(&target, naming)
            })
            .await;

            let metadata = match read_result {
                Ok(Ok(Some(metadata))) => metadata,
                Ok(Ok(None)) => continue,
                Ok(Err(err)) => {
                    log::warn!("XMP read failed for {primary_str}: {err}");
                    report.failed += 1;
                    continue;
                }
                Err(err) => {
                    log::warn!("XMP read task failed for {primary_str}: {err}");
                    report.failed += 1;
                    continue;
                }
            };

            report.sidecars_found += 1;
            match self.apply_import(&primary_str, &metadata).await {
                Ok(true) => report.updated += 1,
                Ok(false) => {}
                Err(err) => {
                    log::warn!("XMP import failed for {primary_str}: {err}");
                    report.failed += 1;
                }
            }
        }

        Ok(report)
    }

    pub async fn export_folder_xmp(
        &self,
        folder: &str,
        naming: SidecarNaming,
    ) -> Result<XmpExportReport> {
        let files = self.fs.list_images_in_dir(Path::new(folder)).await?;
        let groups = group_raw_jpeg_pairs(files);

        let mut report = XmpExportReport::default();
        for group in groups {
            report.scanned += 1;
            let primary = group.primary;
            let primary_str = primary.to_string_lossy().into_owned();

            let flag = match self.flag_repo.get_flag(&primary_str).await {
                Ok(flag) => flag,
                Err(err) => {
                    log::warn!("XMP export flag lookup failed for {primary_str}: {err}");
                    report.failed += 1;
                    continue;
                }
            };
            let marks = match self.marks_repo.get_marks(&primary_str).await {
                Ok(marks) => marks,
                Err(err) => {
                    log::warn!("XMP export marks lookup failed for {primary_str}: {err}");
                    report.failed += 1;
                    continue;
                }
            };

            let clean = flag == CullFlag::Unflagged && marks.rating == 0 && marks.label.is_none();
            let metadata = build_metadata(flag, &marks);
            let store = Arc::clone(&self.store);
            let write_result = tokio::task::spawn_blocking(move || -> Result<bool> {
                let has_existing = store.find_existing(&primary, naming).is_some();
                if clean && !has_existing {
                    return Ok(false);
                }
                store.write(&primary, naming, &metadata)?;
                Ok(true)
            })
            .await;

            match write_result {
                Ok(Ok(true)) => report.written += 1,
                Ok(Ok(false)) => report.skipped += 1,
                Ok(Err(err)) => {
                    log::warn!("XMP export failed for {primary_str}: {err}");
                    report.failed += 1;
                }
                Err(err) => {
                    log::warn!("XMP export task failed for {primary_str}: {err}");
                    report.failed += 1;
                }
            }
        }

        Ok(report)
    }

    async fn apply_import(&self, path: &str, meta: &XmpMetadata) -> Result<bool> {
        let mut applied = false;
        if meta.pick != CullFlag::Unflagged {
            self.flag_repo.set_flag(path, meta.pick).await?;
            applied = true;
        }
        if let Some(rating) = meta.rating {
            let rating = rating.clamp(0, 5);
            self.marks_repo.set_rating(path, rating).await?;
            applied = true;
        }
        if let Some(ref raw_label) = meta.label {
            if let Some(label) = ColorLabel::parse(raw_label) {
                self.marks_repo.set_label(path, Some(label)).await?;
                applied = true;
            }
        }
        Ok(applied)
    }
}

fn build_metadata(flag: CullFlag, marks: &PhotoMarks) -> XmpMetadata {
    XmpMetadata {
        pick: flag,
        rating: if marks.rating > 0 {
            Some(marks.rating)
        } else {
            None
        },
        label: marks.label.map(|label| label.as_xmp_str().to_string()),
    }
}
