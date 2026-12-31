use gallery_core::events::EventHub;
use gallery_core::formats::{
    extension, group_raw_jpeg_pairs, is_heic_path, is_jpeg_extension, is_raw_path,
};
use gallery_core::fs::{
    collision_key, is_cross_device, uniquified_file_name, FileSystem, TrashSink,
    UnavailableTrashSink,
};
use gallery_core::models::{
    ColorLabel, CullFlag, ExportFailure, ExportFileType, ExportOptions, ExportPreset, ExportReport,
    Favourite, FavouriteFolderGroup, FileMetadata, GalleryError, MoveRejectsEstimate,
    MoveRejectsReport, PhotoCullState, PhotoMarks, PhotoMetadata, RejectDestination, Result,
    Workspace,
};
use gallery_core::repos::{
    CullFlagRepository, FavouriteRepository, PhotoMarksRepository, PhotoRepository,
    WorkspaceRepository,
};
use std::{
    collections::{HashMap, HashSet},
    ffi::{OsStr, OsString},
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

const MAX_NAME_ATTEMPTS: u32 = 10_000;

pub struct FavouriteService {
    favourite_repo: Arc<dyn FavouriteRepository>,
    flag_repo: Arc<dyn CullFlagRepository>,
    marks_repo: Arc<dyn PhotoMarksRepository>,
    photo_repo: Arc<dyn PhotoRepository>,
    workspace_repo: Arc<dyn WorkspaceRepository>,
    fs: Arc<dyn FileSystem>,
    trash_sink: Arc<dyn TrashSink>,
}

impl FavouriteService {
    pub fn new(
        favourite_repo: Arc<dyn FavouriteRepository>,
        flag_repo: Arc<dyn CullFlagRepository>,
        marks_repo: Arc<dyn PhotoMarksRepository>,
        photo_repo: Arc<dyn PhotoRepository>,
        workspace_repo: Arc<dyn WorkspaceRepository>,
        fs: Arc<dyn FileSystem>,
    ) -> Self {
        Self {
            favourite_repo,
            flag_repo,
            marks_repo,
            photo_repo,
            workspace_repo,
            fs,
            trash_sink: Arc::new(UnavailableTrashSink),
        }
    }

    /// Replace the OS trash adapter used by [`Self::move_rejects`]. The default
    /// is [`UnavailableTrashSink`], which refuses without deleting anything.
    pub fn with_trash_sink(mut self, sink: Arc<dyn TrashSink>) -> Self {
        self.trash_sink = sink;
        self
    }

    pub async fn set_cull_flag(&self, path: String, flag: CullFlag) -> Result<()> {
        self.flag_repo.set_flag(&path, flag).await
    }

    pub async fn set_photo_rating(&self, path: String, rating: u8) -> Result<()> {
        self.marks_repo.set_rating(&path, rating).await
    }

    pub async fn set_photo_label(&self, path: String, label: Option<ColorLabel>) -> Result<()> {
        self.marks_repo.set_label(&path, label).await
    }

    pub async fn get_photo_marks(&self, path: &str) -> Result<PhotoMarks> {
        self.marks_repo.get_marks(path).await
    }

    pub async fn list_photo_marks(&self) -> Result<Vec<PhotoMarks>> {
        self.marks_repo.list_marks().await
    }

    pub async fn list_photo_marks_by_prefix(&self, prefix: &str) -> Result<Vec<PhotoMarks>> {
        self.marks_repo.list_marks_by_prefix(prefix).await
    }

    pub async fn get_cull_flag(&self, path: &str) -> Result<CullFlag> {
        self.flag_repo.get_flag(path).await
    }

    pub async fn get_cull_flags(&self) -> Result<Vec<PhotoCullState>> {
        self.flag_repo.list_flags().await
    }

    pub async fn estimate_move_rejects(
        &self,
        folder_root: &str,
        destination: RejectDestination,
    ) -> Result<MoveRejectsEstimate> {
        ensure_folder_root(folder_root)?;
        let plan = self.plan_reject_move(folder_root, destination).await?;

        let mut seen_files = HashSet::new();
        let mut file_count = 0usize;
        let mut total_bytes = 0u64;
        for group in &plan.active {
            for file in &group.files {
                if !seen_files.insert(file.clone()) {
                    continue;
                }
                file_count += 1;
                total_bytes = total_bytes.saturating_add(self.reject_file_size(file).await?);
            }
        }

        Ok(MoveRejectsEstimate {
            reject_count: plan.active.len(),
            file_count,
            total_bytes,
            destination_path: reject_destination_path(folder_root, destination),
            folder_root: folder_root.to_string(),
        })
    }

    pub async fn move_rejects(
        &self,
        folder_root: &str,
        destination: RejectDestination,
    ) -> Result<MoveRejectsReport> {
        ensure_folder_root(folder_root)?;
        let destination_path = reject_destination_path(folder_root, destination);
        let plan = self.plan_reject_move(folder_root, destination).await?;

        if destination == RejectDestination::OsTrash {
            let mut files = Vec::new();
            let mut seen = HashSet::new();
            for group in &plan.active {
                for file in &group.files {
                    if seen.insert(file.clone()) {
                        files.push(file.clone());
                    }
                }
            }
            files.sort();

            let mut report = MoveRejectsReport {
                destination_path,
                ..MoveRejectsReport::default()
            };
            if files.is_empty() {
                return Ok(report);
            }
            self.trash_sink.move_to_trash(&files).await?;
            report.total = files.len();
            report.moved = files.len();
            report.by_folder.insert(".".to_string(), files.len());
            return Ok(report);
        }

        let destination_root = Path::new(folder_root).join("_rejected");
        let destination_root_string = destination_root.to_string_lossy().into_owned();
        let mut report = MoveRejectsReport {
            destination_path,
            ..MoveRejectsReport::default()
        };
        let mut taken_by_dir: HashMap<PathBuf, HashSet<String>> = HashMap::new();

        // Files already inside `_rejected/` stay put so repeat runs are
        // idempotent; they still count as skipped in the report.
        let mut skipped_files = HashSet::new();
        for group in &plan.skipped {
            for file in &group.files {
                if skipped_files.insert(file.clone()) {
                    report.skipped += 1;
                }
            }
        }
        report.total += report.skipped;

        // Deduplicate bound files across rejected flags (for example when both
        // halves of a RAW+JPEG pair carry a rejected flag).
        let mut jobs: Vec<(PathBuf, PathBuf)> = Vec::new();
        let mut seen_jobs = HashSet::new();
        for group in &plan.active {
            for file in &group.files {
                if seen_jobs.insert(file.clone()) {
                    jobs.push((file.clone(), group.relative_parent.clone()));
                }
            }
        }
        report.total += jobs.len();

        let mut destinations: HashMap<PathBuf, PathBuf> = HashMap::new();
        for (source, relative_parent) in jobs {
            let destination_dir = destination_root.join(&relative_parent);
            match self
                .move_reject_file(&source, &destination_dir, &mut taken_by_dir)
                .await
            {
                Ok(RejectPlacement::Moved(dest)) => {
                    report.moved += 1;
                    record_reject_placed(&mut report, &dest, &destination_root_string);
                    destinations.insert(source, dest);
                }
                Ok(RejectPlacement::Renamed(dest)) => {
                    report.renamed += 1;
                    record_reject_placed(&mut report, &dest, &destination_root_string);
                    destinations.insert(source, dest);
                }
                Ok(RejectPlacement::Skipped) => {
                    report.skipped += 1;
                }
                Err(err) => {
                    let path = source.to_string_lossy().into_owned();
                    push_reject_failure(&mut report, &path, failure_reason(&err));
                }
            }
        }

        for group in &plan.active {
            let flag_source = PathBuf::from(&group.flag_path);
            let Some(dest) = destinations.get(&flag_source) else {
                continue;
            };
            if let Err(err) = self
                .relocate_rejected_after_move(&group.flag_path, dest)
                .await
            {
                push_reject_failure(
                    &mut report,
                    &group.flag_path,
                    format!(
                        "the file was moved, but its flag or marks could not be relocated: {err}"
                    ),
                );
            }
        }

        Ok(report)
    }

    async fn plan_reject_move(
        &self,
        folder_root: &str,
        destination: RejectDestination,
    ) -> Result<RejectPlan> {
        let states = self.flag_repo.list_flags_by_prefix(folder_root).await?;
        let destination_root = match destination {
            RejectDestination::RejectedSubfolder => Some(Path::new(folder_root).join("_rejected")),
            RejectDestination::OsTrash => None,
        };
        let destination_root_string = destination_root
            .as_ref()
            .map(|root| root.to_string_lossy().into_owned());

        let mut active_states = Vec::new();
        let mut skipped_states = Vec::new();
        for state in states {
            if state.flag != CullFlag::Rejected {
                continue;
            }
            if !path_in_folder(&state.path, folder_root) {
                continue;
            }
            let already_in_destination = destination_root_string
                .as_deref()
                .is_some_and(|root| path_in_folder(&state.path, root));
            if already_in_destination {
                skipped_states.push(state);
            } else {
                active_states.push(state);
            }
        }
        active_states.sort_by(|left, right| left.path.cmp(&right.path));
        skipped_states.sort_by(|left, right| left.path.cmp(&right.path));

        let mut active = Vec::with_capacity(active_states.len());
        for state in active_states {
            active.push(self.reject_group_for_flag(state, folder_root).await?);
        }
        let mut skipped = Vec::with_capacity(skipped_states.len());
        for state in skipped_states {
            skipped.push(self.reject_group_for_flag(state, folder_root).await?);
        }
        Ok(RejectPlan { active, skipped })
    }

    async fn reject_group_for_flag(
        &self,
        state: PhotoCullState,
        folder_root: &str,
    ) -> Result<RejectMoveGroup> {
        let source = PathBuf::from(&state.path);
        let files = self.bound_reject_files(&source).await?;
        let relative_parent = source
            .parent()
            .and_then(|parent| parent.strip_prefix(Path::new(folder_root)).ok())
            .map(|parent| parent.to_path_buf())
            .unwrap_or_default();
        Ok(RejectMoveGroup {
            flag_path: state.path,
            files,
            relative_parent,
        })
    }

    /// The rejected frame, its RAW/JPEG sibling when present, and every
    /// existing XMP sidecar using either Lightroom (`<stem>.xmp`) or darktable
    /// (`<file>.xmp`) naming.
    async fn bound_reject_files(&self, flagged: &Path) -> Result<Vec<PathBuf>> {
        let mut images = Vec::new();
        push_unique_path(&mut images, flagged.to_path_buf());

        if let Some(parent) = flagged.parent() {
            if let Ok(listing) = self.fs.list_images_in_dir(parent).await {
                for group in group_raw_jpeg_pairs(listing) {
                    if group.primary == flagged || group.sidecar.as_deref() == Some(flagged) {
                        push_unique_path(&mut images, group.primary);
                        if let Some(sidecar) = group.sidecar {
                            push_unique_path(&mut images, sidecar);
                        }
                        break;
                    }
                }
            }
        }

        let mut files = images.clone();
        for image in &images {
            let Some(parent) = image.parent() else {
                continue;
            };
            let names = self.fs.list_dir_names(parent).await?;
            let mut existing: HashMap<String, OsString> = HashMap::new();
            for name in names {
                existing.insert(collision_key(&name), name);
            }
            for candidate in xmp_sidecar_candidates(image) {
                let key = collision_key(&candidate);
                if let Some(actual) = existing.get(&key) {
                    push_unique_path(&mut files, parent.join(actual.as_os_str()));
                }
            }
        }

        files.sort();
        Ok(files)
    }

    async fn reject_file_size(&self, path: &Path) -> Result<u64> {
        match self.fs.file_len(path).await {
            Ok(len) => Ok(len),
            Err(GalleryError::Io(err)) if err.kind() == ErrorKind::NotFound => Ok(0),
            Err(err) => Err(err),
        }
    }

    async fn move_reject_file(
        &self,
        source: &Path,
        destination_dir: &Path,
        taken_by_dir: &mut HashMap<PathBuf, HashSet<String>>,
    ) -> Result<RejectPlacement> {
        let name = source
            .file_name()
            .ok_or_else(|| GalleryError::InvalidPath(source.to_string_lossy().into_owned()))?;
        self.fs.create_dir_all(destination_dir).await?;
        self.seed_taken_names(destination_dir, taken_by_dir).await?;

        let natural = destination_dir.join(name);
        if self.is_same_file(source, &natural).await? {
            return Ok(RejectPlacement::Skipped);
        }

        let taken = taken_by_dir
            .get_mut(&destination_dir.to_path_buf())
            .ok_or_else(|| {
                GalleryError::Unknown(
                    "reject destination was not prepared for name reservation".to_string(),
                )
            })?;
        let (dest, renamed) = self
            .place_without_overwrite(source, destination_dir, name, true, taken)
            .await?;
        if renamed {
            Ok(RejectPlacement::Renamed(dest))
        } else {
            Ok(RejectPlacement::Moved(dest))
        }
    }

    /// Q10 write-before-delete relocation: write the rejected flag and marks at
    /// the destination before clearing the source rows.
    async fn relocate_rejected_after_move(&self, source_path: &str, dest: &Path) -> Result<()> {
        let dest_path = dest.to_string_lossy().into_owned();
        self.flag_repo
            .set_flag(&dest_path, CullFlag::Rejected)
            .await?;
        self.flag_repo
            .set_flag(source_path, CullFlag::Unflagged)
            .await?;

        let marks = self.marks_repo.get_marks(source_path).await?;
        if marks.rating > 0 || marks.label.is_some() {
            self.marks_repo.set_rating(&dest_path, marks.rating).await?;
            self.marks_repo.set_label(&dest_path, marks.label).await?;
            self.marks_repo.set_rating(source_path, 0).await?;
            self.marks_repo.set_label(source_path, None).await?;
        }
        Ok(())
    }

    pub async fn export_favourites(
        &self,
        events: &dyn EventHub,
        options: ExportOptions,
        cancel: &AtomicBool,
    ) -> Result<ExportReport> {
        let file_paths: Vec<String> = if let Some(paths) = options.paths.clone() {
            paths
        } else {
            self.favourite_repo
                .get_favourites()
                .await?
                .into_iter()
                .map(|f| f.path)
                .collect()
        };

        // Expand RAW+JPEG pairs up front so `total` and per-file failures match
        // the files that will actually be written.
        let mut jobs: Vec<(String, PathBuf, bool)> = Vec::new();
        for file_path in &file_paths {
            let targets = self.export_targets(file_path, options.file_type).await;
            let primary_in_targets = targets.iter().any(|target| target == Path::new(file_path));
            for target in targets {
                jobs.push((file_path.clone(), target, primary_in_targets));
            }
        }

        let mut report = ExportReport {
            total: jobs.len() as u32,
            ..ExportReport::default()
        };
        let mut counter = 0u32;
        let move_files = options.mode == "move";
        let mut taken_by_dir: HashMap<PathBuf, HashSet<String>> = HashMap::new();
        let mut handled_moved: HashSet<String> = HashSet::new();

        for (favourite_path, file, primary_in_targets) in jobs {
            if cancel.load(Ordering::SeqCst) {
                report.cancelled = true;
                break;
            }

            let file_path = file.to_string_lossy().into_owned();
            let placed = match self
                .export_one(
                    &file,
                    &favourite_path,
                    &options,
                    move_files,
                    &mut taken_by_dir,
                )
                .await
            {
                Ok(PlacedResult::Skipped) => {
                    report.skipped += 1;
                    None
                }
                Ok(PlacedResult::Copied(dest)) => Some((dest, false)),
                Ok(PlacedResult::Renamed(dest)) => Some((dest, true)),
                Err(err) => {
                    push_failure(&mut report, &file_path, failure_reason(&err));
                    None
                }
            };

            if let Some((dest, renamed)) = placed {
                if renamed {
                    report.renamed += 1;
                } else {
                    report.copied += 1;
                }
                record_placed_file(&mut report, &file, &dest, &options.destination);

                if move_files {
                    let should_handle = if options.clear_flag_after_move {
                        true
                    } else {
                        // Wait for the primary pick to land, unless the file
                        // type filter removed it from this job (for example
                        // RawOnly on a JPEG+RAW pair).
                        file == Path::new(&favourite_path) || !primary_in_targets
                    };
                    if should_handle && handled_moved.insert(favourite_path.clone()) {
                        if options.clear_flag_after_move {
                            if let Err(err) = self.remove_favourite(favourite_path.clone()).await {
                                push_failure(
                                    &mut report,
                                    &favourite_path,
                                    format!(
                                        "the file was moved, but it could not be cleared from favourites: {err}"
                                    ),
                                );
                            }
                        } else if let Err(err) =
                            self.relocate_after_move(&favourite_path, &dest).await
                        {
                            push_failure(
                                &mut report,
                                &favourite_path,
                                format!(
                                    "the file was moved, but its flag or marks could not be relocated: {err}"
                                ),
                            );
                        }
                    }
                }
            }

            counter += 1;
            if let Err(err) = events.emit_progress("export-progress", counter) {
                log::warn!("export progress stopped updating: {err}");
            }
        }

        Ok(report)
    }

    /// The picked file plus its RAW or JPEG sibling, when the directory has one,
    /// filtered to the requested `file_type`.
    async fn export_targets(&self, path: &str, file_type: ExportFileType) -> Vec<PathBuf> {
        let primary = PathBuf::from(path);
        let mut targets = vec![primary.clone()];
        if let Some(parent) = primary.parent() {
            if let Ok(files) = self.fs.list_images_in_dir(parent).await {
                if let Some(group) = group_raw_jpeg_pairs(files).into_iter().find(|group| {
                    group.primary == primary || group.sidecar.as_ref() == Some(&primary)
                }) {
                    if group.primary != primary {
                        targets.push(group.primary);
                    }
                    if let Some(sidecar) = group.sidecar {
                        if sidecar != primary {
                            targets.push(sidecar);
                        }
                    }
                }
            }
        }
        targets.retain(|target| match file_type {
            ExportFileType::RawAndJpeg => true,
            ExportFileType::JpegOnly => is_jpeg_extension(&extension(target)),
            ExportFileType::RawOnly => is_raw_path(target),
            ExportFileType::HeicOnly => is_heic_path(target),
        });
        targets
    }

    async fn export_one(
        &self,
        file: &Path,
        favourite_path: &str,
        options: &ExportOptions,
        move_files: bool,
        taken_by_dir: &mut HashMap<PathBuf, HashSet<String>>,
    ) -> Result<PlacedResult> {
        let name = file
            .file_name()
            .ok_or_else(|| GalleryError::InvalidPath(file.to_string_lossy().into_owned()))?;

        let destination_dir = match options.effective_preset() {
            ExportPreset::FlatFolder => PathBuf::from(&options.destination),
            ExportPreset::KeepFolderStructure => {
                let destination_root = PathBuf::from(&options.destination);
                let relative = options
                    .root_path
                    .as_deref()
                    .filter(|root_path| !root_path.is_empty())
                    .and_then(|root_path| {
                        file.parent()
                            .and_then(|parent| parent.strip_prefix(Path::new(root_path)).ok())
                    });
                if let Some(relative) = relative {
                    let mut dir = destination_root;
                    for component in relative.components() {
                        dir.push(component);
                    }
                    dir
                } else {
                    let folder_name = file
                        .parent()
                        .and_then(|p| p.file_name())
                        .and_then(|s| s.to_str())
                        .unwrap_or("photos");
                    destination_root.join(folder_name)
                }
            }
            ExportPreset::SubfolderByStatus => {
                let flag = self
                    .flag_repo
                    .get_flag(favourite_path)
                    .await
                    .unwrap_or(CullFlag::Unflagged);
                PathBuf::from(&options.destination).join(flag.as_str())
            }
        };
        self.fs.create_dir_all(&destination_dir).await?;

        self.seed_taken_names(&destination_dir, taken_by_dir)
            .await?;

        let natural = destination_dir.join(name);
        if self.is_same_file(file, &natural).await? {
            return Ok(PlacedResult::Skipped);
        }

        let taken = taken_by_dir.get_mut(&destination_dir).ok_or_else(|| {
            GalleryError::Unknown(
                "export destination was not prepared for name reservation".to_string(),
            )
        })?;
        let (dest, renamed) = self
            .place_without_overwrite(file, &destination_dir, name, move_files, taken)
            .await?;
        Ok(if renamed {
            PlacedResult::Renamed(dest)
        } else {
            PlacedResult::Copied(dest)
        })
    }

    async fn relocate_after_move(&self, favourite_path: &str, dest: &Path) -> Result<()> {
        let dest_path = dest.to_string_lossy().into_owned();
        let flag = self
            .flag_repo
            .get_flag(favourite_path)
            .await
            .unwrap_or(CullFlag::Unflagged);
        if flag != CullFlag::Unflagged {
            self.flag_repo.set_flag(&dest_path, flag).await?;
            self.flag_repo
                .set_flag(favourite_path, CullFlag::Unflagged)
                .await?;
        }
        let marks = self.marks_repo.get_marks(favourite_path).await?;
        if marks.rating > 0 || marks.label.is_some() {
            self.marks_repo.set_rating(&dest_path, marks.rating).await?;
            self.marks_repo.set_label(&dest_path, marks.label).await?;
            self.marks_repo.set_rating(favourite_path, 0).await?;
            self.marks_repo.set_label(favourite_path, None).await?;
        }
        Ok(())
    }

    async fn seed_taken_names(
        &self,
        dir: &Path,
        taken_by_dir: &mut HashMap<PathBuf, HashSet<String>>,
    ) -> Result<()> {
        if taken_by_dir.contains_key(dir) {
            return Ok(());
        }
        let names = self.fs.list_dir_names(dir).await?;
        let taken = names.iter().map(|name| collision_key(name)).collect();
        taken_by_dir.insert(dir.to_path_buf(), taken);
        Ok(())
    }

    async fn is_same_file(&self, src: &Path, dest: &Path) -> Result<bool> {
        let canonical_src = self.fs.canonicalize(src).await?;
        match self.fs.canonicalize(dest).await {
            Ok(canonical_dest) => Ok(canonical_src == canonical_dest),
            Err(GalleryError::Io(err)) if err.kind() == ErrorKind::NotFound => Ok(false),
            Err(err) => Err(err),
        }
    }

    /// Write `src` into `dir` under `original_name`, or `name (n).ext` when that
    /// name is already reserved. Returns the placed path and whether a suffix
    /// was required.
    async fn place_without_overwrite(
        &self,
        src: &Path,
        dir: &Path,
        original_name: &OsStr,
        move_files: bool,
        taken: &mut HashSet<String>,
    ) -> Result<(PathBuf, bool)> {
        for index in 0..MAX_NAME_ATTEMPTS {
            let candidate = uniquified_file_name(original_name, index);
            let key = collision_key(&candidate);
            if taken.contains(&key) {
                continue;
            }

            let dest = dir.join(&candidate);
            let placed = if move_files {
                self.move_exclusive(src, &dest).await
            } else {
                self.fs.copy_exclusive(src, &dest).await.map(|_| ())
            };
            match placed {
                Ok(()) => {
                    taken.insert(key);
                    return Ok((dest, index > 0));
                }
                Err(err) if name_is_taken(&err) => {
                    taken.insert(key);
                }
                Err(err) => return Err(err),
            }
        }

        Err(GalleryError::Unknown(format!(
            "could not place '{}' in {} without overwriting an existing file",
            original_name.to_string_lossy(),
            dir.display()
        )))
    }

    /// Rename on the same drive. Across drives, copy with the exclusive
    /// create, fsync, check the size, and only then delete the source.
    async fn move_exclusive(&self, src: &Path, dest: &Path) -> Result<()> {
        match self.fs.rename_exclusive(src, dest).await {
            Ok(()) => Ok(()),
            Err(GalleryError::Io(err)) if is_cross_device(&err) => {
                // Unix rename claims the name with an empty placeholder first.
                // That placeholder is removed before the cross-device error is
                // returned; drop a leftover so the exclusive copy can use the
                // name. A non-empty file is left alone.
                self.remove_empty_placeholder(dest).await?;
                self.copy_verify_then_delete_source(src, dest).await
            }
            Err(err) => Err(err),
        }
    }

    async fn remove_empty_placeholder(&self, dest: &Path) -> Result<()> {
        match self.fs.file_len(dest).await {
            Ok(0) => self.fs.remove_file(dest).await,
            Ok(_) => Ok(()),
            Err(GalleryError::Io(err)) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err),
        }
    }

    /// Copy `src` to `dest`, fsync, and require the destination size to match.
    /// The source is deleted only after that check. Any failure deletes the
    /// destination (when one was created) and leaves the source in place.
    async fn copy_verify_then_delete_source(&self, src: &Path, dest: &Path) -> Result<()> {
        let copied = match self.fs.copy_exclusive(src, dest).await {
            Ok(bytes) => bytes,
            // The name is already a real file. Leave it untouched; the caller
            // tries the next suffix.
            Err(err) if name_is_taken(&err) => return Err(err),
            Err(err) => return Err(self.cleanup_partial(dest, err).await),
        };

        if let Err(err) = self.fs.sync_file(dest).await {
            return Err(self.cleanup_partial(dest, err).await);
        }

        let src_len = match self.fs.file_len(src).await {
            Ok(len) => len,
            Err(err) => return Err(self.cleanup_partial(dest, err).await),
        };
        let dest_len = match self.fs.file_len(dest).await {
            Ok(len) => len,
            Err(err) => return Err(self.cleanup_partial(dest, err).await),
        };
        if src_len != dest_len || dest_len != copied {
            let mismatch = GalleryError::Unknown(format!(
                "destination size ({dest_len} bytes) did not match the source ({src_len} bytes) after copying, so the original was kept"
            ));
            return Err(self.cleanup_partial(dest, mismatch).await);
        }

        if let Err(err) = self.fs.remove_file(src).await {
            // The copy is complete, but the original is still there. Remove the
            // copy so the file is not left in both places.
            if let Err(rollback) = self.fs.remove_file(dest).await {
                return Err(GalleryError::Unknown(format!(
                    "could not remove the original ({err}) and could not remove the export copy ({rollback})"
                )));
            }
            return Err(GalleryError::Unknown(format!(
                "could not remove the original after copying ({err}), so the export copy was removed and the original was kept"
            )));
        }

        Ok(())
    }

    async fn cleanup_partial(&self, dest: &Path, err: GalleryError) -> GalleryError {
        match self.fs.remove_file(dest).await {
            Ok(()) => err,
            Err(cleanup) => GalleryError::Unknown(format!(
                "{}; also failed to remove the partial copy ({cleanup})",
                failure_reason(&err)
            )),
        }
    }

    pub async fn get_favourite_photos(
        &self,
        folder_scope: Option<String>,
    ) -> Result<Vec<PhotoMetadata>> {
        let favourites = if let Some(ref scope) = folder_scope {
            if !scope.is_empty() {
                self.favourite_repo.get_favourites_by_prefix(scope).await?
            } else {
                self.favourite_repo.get_favourites().await?
            }
        } else {
            self.favourite_repo.get_favourites().await?
        };

        if favourites.is_empty() {
            return Ok(Vec::new());
        }

        let fav_paths: Vec<String> = favourites.into_iter().map(|f| f.path).collect();

        // 1. Check cached photo repository
        let cached_photos = self.photo_repo.get_photos_by_paths(&fav_paths).await?;
        let cached_map: HashMap<String, PhotoMetadata> = cached_photos
            .into_iter()
            .map(|p| (p.path.clone(), p))
            .collect();

        // 2. Build final list, resolving any missing photos via fs
        let mut results = Vec::new();
        for path_str in fav_paths {
            if let Some(photo) = cached_map.get(&path_str) {
                results.push(photo.clone());
            } else {
                let path = Path::new(&path_str);
                let metadata = match self.fs.get_file_metadata(path).await {
                    Ok(m) => m,
                    Err(_) => {
                        let name = path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or(&path_str)
                            .to_string();
                        FileMetadata {
                            name,
                            modified: 0,
                            created: 0,
                            size: 0,
                        }
                    }
                };

                results.push(PhotoMetadata {
                    metadata,
                    thumbnail_path: String::new(),
                    path: path_str,
                    sidecar_path: None,
                    sidecar_size: 0,
                    preview_path: None,
                    exif: None,
                    is_raw: false,
                    unreadable_reason: None,
                });
            }
        }

        Ok(results)
    }

    pub async fn get_favourite_folder_groups(&self) -> Result<Vec<FavouriteFolderGroup>> {
        let all_fav_photos = self.get_favourite_photos(None).await?;
        if all_fav_photos.is_empty() {
            return Ok(Vec::new());
        }

        let workspaces = self
            .workspace_repo
            .get_workspaces()
            .await
            .unwrap_or_default();

        // Group photos by workspace root or parent folder
        // key: folder_path -> (folder_name, photos)
        let mut groups: HashMap<String, (String, Vec<PhotoMetadata>)> = HashMap::new();

        for photo in all_fav_photos {
            // Find if photo matches any registered workspace
            let matched_ws = workspaces
                .iter()
                .filter(|ws| photo.path.starts_with(&ws.root_path))
                .max_by_key(|ws| ws.root_path.len());

            let (folder_path, folder_name) = if let Some(ws) = matched_ws {
                (ws.root_path.clone(), ws.name.clone())
            } else {
                let parent = Path::new(&photo.path)
                    .parent()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| "/".to_string());
                let name = Path::new(&parent)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&parent)
                    .to_string();
                (parent, name)
            };

            groups
                .entry(folder_path)
                .or_insert_with(|| (folder_name, Vec::new()))
                .1
                .push(photo);
        }

        let mut result_groups: Vec<FavouriteFolderGroup> = groups
            .into_iter()
            .map(
                |(folder_path, (folder_name, photos))| FavouriteFolderGroup {
                    folder_name,
                    count: photos.len(),
                    folder_path,
                    photos,
                },
            )
            .collect();

        // Sort by folder name alphabetically
        result_groups.sort_by(|a, b| {
            a.folder_name
                .to_lowercase()
                .cmp(&b.folder_name.to_lowercase())
        });

        Ok(result_groups)
    }

    pub async fn add_favourite(&self, path: String) -> Result<()> {
        self.favourite_repo.add_favourite(path).await
    }

    pub async fn get_favourites(&self) -> Result<Vec<Favourite>> {
        self.favourite_repo.get_favourites().await
    }

    pub async fn remove_favourite(&self, path: String) -> Result<()> {
        self.favourite_repo.remove_favourite(path).await
    }

    pub async fn clear_favourites(&self) -> Result<()> {
        self.favourite_repo.clear_favourites().await
    }

    pub async fn clear_favourites_by_prefix(&self, prefix: &str) -> Result<()> {
        self.favourite_repo.clear_favourites_by_prefix(prefix).await
    }

    pub async fn upsert_workspace(&self, workspace: Workspace) -> Result<()> {
        self.workspace_repo.upsert_workspace(&workspace).await
    }

    pub async fn get_workspaces(&self) -> Result<Vec<Workspace>> {
        self.workspace_repo.get_workspaces().await
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PlacedResult {
    Copied(PathBuf),
    Renamed(PathBuf),
    Skipped,
}

struct RejectPlan {
    active: Vec<RejectMoveGroup>,
    skipped: Vec<RejectMoveGroup>,
}

struct RejectMoveGroup {
    flag_path: String,
    files: Vec<PathBuf>,
    relative_parent: PathBuf,
}

enum RejectPlacement {
    Moved(PathBuf),
    Renamed(PathBuf),
    Skipped,
}

fn record_placed_file(
    report: &mut ExportReport,
    source: &Path,
    dest: &Path,
    destination_root: &str,
) {
    let ext = extension(source);
    if is_raw_path(source) {
        report.raw_count += 1;
    } else if is_jpeg_extension(&ext) {
        report.jpeg_count += 1;
    } else if is_heic_path(source) {
        report.heic_count += 1;
    } else {
        report.other_count += 1;
    }

    let key = folder_key(dest, destination_root);
    *report.by_folder.entry(key).or_insert(0) += 1;
}

fn folder_key(dest: &Path, destination_root: &str) -> String {
    let Some(parent) = dest.parent() else {
        return ".".to_string();
    };
    let Ok(relative) = parent.strip_prefix(Path::new(destination_root)) else {
        return ".".to_string();
    };
    if relative.as_os_str().is_empty() {
        return ".".to_string();
    }
    relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

fn push_failure(report: &mut ExportReport, path: &str, reason: String) {
    log::warn!("export failed for {path}: {reason}");
    report.failed += 1;
    report.failures.push(ExportFailure {
        path: path.to_string(),
        reason,
    });
}

fn record_reject_placed(report: &mut MoveRejectsReport, dest: &Path, destination_root: &str) {
    let key = folder_key(dest, destination_root);
    *report.by_folder.entry(key).or_insert(0) += 1;
}

fn push_reject_failure(report: &mut MoveRejectsReport, path: &str, reason: String) {
    log::warn!("move rejects failed for {path}: {reason}");
    report.failed += 1;
    report.failures.push(ExportFailure {
        path: path.to_string(),
        reason,
    });
}

fn ensure_folder_root(folder_root: &str) -> Result<()> {
    if folder_root.trim().is_empty() {
        return Err(GalleryError::InvalidInput(
            "folder root is required to move rejects".to_string(),
        ));
    }
    Ok(())
}

fn reject_destination_path(folder_root: &str, destination: RejectDestination) -> String {
    match destination {
        RejectDestination::RejectedSubfolder => Path::new(folder_root)
            .join("_rejected")
            .to_string_lossy()
            .into_owned(),
        RejectDestination::OsTrash => "OS Trash".to_string(),
    }
}

/// Boundary-safe folder containment matching `FolderPrefixFilter`: `/shoot`
/// contains `/shoot/a.jpg` and `/shoot/day/a.jpg`, never `/shoot-2/a.jpg`.
fn path_in_folder(path: &str, folder_root: &str) -> bool {
    if folder_root.is_empty() {
        return true;
    }
    if folder_root.ends_with('/') || folder_root.ends_with('\\') {
        return path.starts_with(folder_root);
    }
    let sep = if folder_root.contains('\\') && !folder_root.contains('/') {
        '\\'
    } else {
        '/'
    };
    path == folder_root || path.starts_with(&format!("{folder_root}{sep}"))
}

fn push_unique_path(paths: &mut Vec<PathBuf>, path: PathBuf) {
    if !paths.iter().any(|existing| existing == &path) {
        paths.push(path);
    }
}

fn xmp_sidecar_candidates(image: &Path) -> Vec<OsString> {
    let mut candidates = Vec::new();
    if let Some(stem) = image.file_stem() {
        let mut name = stem.to_os_string();
        name.push(".xmp");
        candidates.push(name);
    }
    if let Some(file_name) = image.file_name() {
        let mut name = file_name.to_os_string();
        name.push(".xmp");
        candidates.push(name);
    }
    candidates
}

fn failure_reason(err: &GalleryError) -> String {
    match err {
        GalleryError::Io(err) => err.to_string(),
        err => err.to_string(),
    }
}

fn name_is_taken(err: &GalleryError) -> bool {
    match err {
        GalleryError::Io(err) => matches!(
            err.kind(),
            ErrorKind::AlreadyExists | ErrorKind::IsADirectory
        ),
        _ => false,
    }
}
