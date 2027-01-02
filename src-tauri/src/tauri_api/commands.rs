use crate::tauri_api::events::TauriEventHub;
use crate::tauri_api::state::AppState;
use gallery_core::histogram::{encode_clipping_mask_bytes, HistogramData};
use gallery_core::models::{
    ColorLabel, CullFlag, ExportFileType, ExportOptions, ExportPreset, ExportReport, Favourite,
    FavouriteFolderGroup, FolderNode, FolderScanResult, FolderStats, LoadingMode,
    MoveRejectsEstimate, MoveRejectsReport, PhotoCullState, PhotoHash, PhotoMarks, PhotoMetadata,
    RecentFolderSummary, RejectDestination, Workspace,
};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, State};

#[tauri::command]
pub async fn scan_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    path: &str,
    mode: LoadingMode,
) -> Result<FolderScanResult, String> {
    state.allow_root(Some(&app), std::path::Path::new(path));
    state
        .gallery
        .scan_folder(path, &state.thumbnail_path, mode)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ensure_raw_preview(
    state: State<'_, AppState>,
    path: String,
) -> Result<Option<String>, String> {
    state
        .gallery
        .ensure_raw_preview(std::path::Path::new(&path), &state.thumbnail_path)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_favourites(
    app: AppHandle,
    state: State<'_, AppState>,
    destination: String,
    mode: String,
    paths: Option<Vec<String>>,
    preserve_folder_structure: Option<bool>,
    root_path: Option<String>,
    preset: Option<ExportPreset>,
    file_type: Option<ExportFileType>,
    clear_flag_after_move: Option<bool>,
) -> Result<ExportReport, String> {
    let events = TauriEventHub::new(app);
    let options = ExportOptions {
        destination,
        mode,
        paths,
        preserve_folder_structure: preserve_folder_structure.unwrap_or(false),
        root_path,
        preset,
        file_type: file_type.unwrap_or_default(),
        clear_flag_after_move: clear_flag_after_move.unwrap_or(false),
    };
    let cancel = Arc::clone(&state.export_cancel);
    state
        .favourite
        .export_favourites(&events, options, &cancel)
        .await
        .map_err(|e| e.to_string())
}

/// Clear cancellation so a new export is not stopped by the previous one.
/// Called before the destination dialog, so Cancel during that dialog sticks.
#[tauri::command]
pub fn begin_export(state: State<'_, AppState>) {
    state.export_cancel.store(false, Ordering::SeqCst);
}

/// Ask the running export to stop between files. The file already in flight
/// finishes or is cleaned up first.
#[tauri::command]
pub fn cancel_export(state: State<'_, AppState>) {
    state.export_cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn estimate_move_rejects(
    state: State<'_, AppState>,
    folder_root: String,
    destination: Option<RejectDestination>,
) -> Result<MoveRejectsEstimate, String> {
    state
        .favourite
        .estimate_move_rejects(&folder_root, destination.unwrap_or_default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn move_rejects(
    state: State<'_, AppState>,
    folder_root: String,
    destination: Option<RejectDestination>,
) -> Result<MoveRejectsReport, String> {
    state
        .favourite
        .move_rejects(&folder_root, destination.unwrap_or_default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn add_favourite(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state
        .favourite
        .add_favourite(path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_favourites(state: State<'_, AppState>) -> Result<Vec<Favourite>, String> {
    state
        .favourite
        .get_favourites()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_favourite_photos(
    app: AppHandle,
    state: State<'_, AppState>,
    folder_scope: Option<String>,
) -> Result<Vec<PhotoMetadata>, String> {
    let photos = state
        .favourite
        .get_favourite_photos(folder_scope)
        .await
        .map_err(|e| e.to_string())?;
    for photo in &photos {
        if let Some(parent) = std::path::Path::new(&photo.path).parent() {
            state.allow_root(Some(&app), parent);
        }
    }
    Ok(photos)
}

#[tauri::command]
pub async fn get_favourite_folder_groups(
    state: State<'_, AppState>,
) -> Result<Vec<FavouriteFolderGroup>, String> {
    state
        .favourite
        .get_favourite_folder_groups()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_favourite(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state
        .favourite
        .remove_favourite(path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_favourites(state: State<'_, AppState>) -> Result<(), String> {
    state
        .favourite
        .clear_favourites()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_cull_flag(
    state: State<'_, AppState>,
    path: String,
    flag: CullFlag,
) -> Result<(), String> {
    state
        .favourite
        .set_cull_flag(path, flag)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_cull_flags(state: State<'_, AppState>) -> Result<Vec<PhotoCullState>, String> {
    state
        .favourite
        .get_cull_flags()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_photo_rating(
    state: State<'_, AppState>,
    path: String,
    rating: u8,
) -> Result<(), String> {
    state
        .favourite
        .set_photo_rating(path, rating)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_photo_label(
    state: State<'_, AppState>,
    path: String,
    label: Option<ColorLabel>,
) -> Result<(), String> {
    state
        .favourite
        .set_photo_label(path, label)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_photo_marks(state: State<'_, AppState>) -> Result<Vec<PhotoMarks>, String> {
    state
        .favourite
        .list_photo_marks()
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn clear_favourites_by_prefix(
    state: State<'_, AppState>,
    prefix: String,
) -> Result<(), String> {
    state
        .favourite
        .clear_favourites_by_prefix(&prefix)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_workspace(
    state: State<'_, AppState>,
    path: String,
    name: Option<String>,
) -> Result<(), String> {
    let folder_name = name.unwrap_or_else(|| {
        std::path::Path::new(&path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&path)
            .to_string()
    });
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let ws = Workspace {
        id: format!("ws-{}", nanos),
        name: folder_name,
        root_path: path,
        created_at: now,
        last_opened_at: now,
    };
    state
        .favourite
        .upsert_workspace(ws)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_workspaces(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<Workspace>, String> {
    let workspaces = state
        .favourite
        .get_workspaces()
        .await
        .map_err(|e| e.to_string())?;
    for workspace in &workspaces {
        state.allow_root(Some(&app), std::path::Path::new(&workspace.root_path));
    }
    Ok(workspaces)
}

#[tauri::command]
pub async fn get_folder_tree(state: State<'_, AppState>, path: &str) -> Result<FolderNode, String> {
    state
        .gallery
        .get_folder_tree(path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn refresh_folder_stats(
    state: State<'_, AppState>,
    root_path: String,
    folder_path: String,
) -> Result<FolderStats, String> {
    state
        .gallery
        .refresh_folder_stats(&root_path, &folder_path)
        .await
        .map_err(|e| e.to_string())
}

/// Cached stats + cheap existence/free-space checks for the Home recent cards.
/// Existing folders get best-effort disk space from `statvfs`; offline paths
/// keep `free_space_*` as `None`.
#[tauri::command]
pub async fn get_recent_folder_summaries(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<RecentFolderSummary>, String> {
    let mut summaries = state
        .gallery
        .get_recent_folder_summaries(paths)
        .await
        .map_err(|e| e.to_string())?;
    populate_recent_free_space(&mut summaries).await;
    Ok(summaries)
}

async fn populate_recent_free_space(summaries: &mut [RecentFolderSummary]) {
    let targets: Vec<(usize, String)> = summaries
        .iter()
        .enumerate()
        .filter(|(_, summary)| summary.exists)
        .map(|(index, summary)| (index, summary.path.clone()))
        .collect();
    if targets.is_empty() {
        return;
    }

    let disk_results = tokio::task::spawn_blocking(move || {
        use gallery_core::disk_space::DiskSpaceProvider;
        let provider = infra::disk_space::Fs2DiskSpaceProvider;
        targets
            .into_iter()
            .map(|(index, path)| {
                let info = provider
                    .free_space(std::path::Path::new(&path))
                    .ok()
                    .map(|info| (info.available_bytes, info.available_gb_label));
                (index, info)
            })
            .collect::<Vec<_>>()
    })
    .await;

    match disk_results {
        Ok(results) => {
            for (index, info) in results {
                let Some((bytes, label)) = info else { continue };
                let Some(summary) = summaries.get_mut(index) else {
                    continue;
                };
                summary.free_space_bytes = Some(bytes);
                summary.free_space_label = Some(label);
            }
        }
        Err(err) => log::warn!("Could not check recent folder free space: {err}"),
    }
}

#[tauri::command]
pub async fn open_logs_dir(app_handle: AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let log_dir = app_handle.path().app_log_dir().map_err(|e| e.to_string())?;
    let log_file = log_dir.join(crate::logging::SESSION_LOG_FILENAME);

    // Flush in-memory flight recorder to the session dump only (never overwrites crash-*.log).
    let _ = crate::logging::flush_session_log(&log_file);

    let target = if log_file.exists() { log_file } else { log_dir };
    tauri_plugin_opener::reveal_item_in_dir(&target).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub fn get_log_dir(app_handle: AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let log_dir = app_handle.path().app_log_dir().map_err(|e| e.to_string())?;
    Ok(log_dir.to_string_lossy().to_string())
}

/// Build a plain-text diagnostic report for pasting into a bug report.
///
/// Contains only the app version, OS/architecture, a timestamp, and the
/// recent in-memory log tail (up to 120 lines). It never includes
/// environment variables, secrets, or photo contents. Unless the user
/// explicitly asks to include file paths, log lines are scrubbed: the home
/// directory becomes `~` and other absolute paths become `<path>`.
#[tauri::command]
pub async fn build_diagnostic_report(
    state: State<'_, AppState>,
    include_paths: Option<bool>,
) -> Result<String, String> {
    let include_paths = include_paths.unwrap_or(false);
    let home_dir = dirs::home_dir().map(|path| path.to_string_lossy().into_owned());
    let lines = crate::logging::recent_log_lines(120, !include_paths, home_dir.as_deref());
    let timestamp = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f%:z");

    let mut report = String::new();
    report.push_str("Lixa Gallery diagnostic report\n");
    report.push_str(&format!("App version: {}\n", env!("CARGO_PKG_VERSION")));
    report.push_str(&format!("OS: {}\n", std::env::consts::OS));
    report.push_str(&format!("Arch: {}\n", std::env::consts::ARCH));
    report.push_str(&format!("Generated: {timestamp}\n"));
    if include_paths {
        report.push_str("Paths: included (you chose to include file paths)\n");
    } else {
        report.push_str(
            "Paths: redacted (home directory shown as ~; other absolute paths shown as <path>)\n",
        );
    }
    report.push_str("\nRecent logs:\n");
    if lines.is_empty() {
        report.push_str("(no recent log lines captured)\n");
    } else {
        for line in &lines {
            report.push_str(line);
            report.push('\n');
        }
    }
    report.push_str("\nUnreadable files:\n");
    match state.gallery.list_unreadable_photos().await {
        Ok(unreadable) if unreadable.is_empty() => report.push_str("(none)\n"),
        Ok(unreadable) => {
            for (path, reason) in unreadable {
                let (display_path, display_reason) = if include_paths {
                    (path, reason)
                } else {
                    (
                        crate::logging::scrub_paths(&path, home_dir.as_deref()),
                        crate::logging::scrub_paths(&reason, home_dir.as_deref()),
                    )
                };
                report.push_str(&format!("- {display_path}: {display_reason}\n"));
            }
        }
        Err(err) => report.push_str(&format!("(unavailable: {err})\n")),
    }
    Ok(report)
}

/// Ensure a WebP thumbnail exists on disk and return its absolute path.
/// Used by the Vite grid (`/__lixa_thumb__`) when DB `thumbnail_path` is stale.
#[tauri::command]
pub async fn ensure_thumbnail_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<String, String> {
    use std::path::PathBuf;
    let original_path = PathBuf::from(&path);
    state
        .gallery
        .get_or_create_thumbnail(&original_path, &state.thumbnail_path)
        .await
        .map_err(|err| err.to_string())
}

/// Return the loopback media server base URL and port when it is running.
#[tauri::command]
pub fn get_media_server_info(
    state: State<'_, AppState>,
) -> Result<crate::media_server::MediaServerInfo, String> {
    let guard = state
        .media_server
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .as_ref()
        .map(|handle| handle.info().clone())
        .ok_or_else(|| "Media server is not running".to_string())
}

/// Is the viewer-sized WebP for this original already on disk?
///
/// The viewer uses this to paint the cached preview immediately and defer the
/// full-resolution decode. Cheap: one stat plus the cache path computation.
#[tauri::command]
pub fn preview_is_cached(state: State<'_, AppState>, path: String) -> Result<bool, String> {
    use std::path::Path;

    let original = Path::new(&path);
    let identity =
        infra::thumbnail_cache::ThumbnailIdentity::read(original).map_err(|err| err.to_string())?;
    let preview = infra::thumbnail_cache::preview_disk_path(
        Path::new(&state.thumbnail_path),
        original,
        identity,
    );
    Ok(preview.is_file())
}

/// Ensure the viewer-sized WebP exists and return its path.
///
/// Dev needs this because the Vite middleware cannot run the decode scheduler;
/// the bytes still stream from `/__lixa_thumb__` afterwards. Release resolves
/// previews inside the protocol handler and does not call this.
#[tauri::command]
pub async fn ensure_preview_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<String, String> {
    let original = std::path::Path::new(&path);
    let preview = state
        .gallery
        .get_or_create_preview(original, &state.thumbnail_path)
        .await
        .map_err(|err| err.to_string())?;
    if !std::path::Path::new(&preview).is_file() {
        return Err(format!("no preview available for {path}"));
    }
    Ok(preview)
}

/// Warm the viewer preview in the background so the next visit is instant.
/// Fire-and-forget: failures are logged and never reach the UI.
#[tauri::command]
pub async fn warm_preview(state: State<'_, AppState>, path: String) -> Result<(), String> {
    if let Err(err) = state
        .gallery
        .warm_preview(std::path::Path::new(&path), &state.thumbnail_path)
        .await
    {
        log::debug!("Could not warm viewer preview for {path}: {err}");
    }
    Ok(())
}

/// Query available and total disk space for `path`, walking up to the nearest
/// existing ancestor when the destination folder does not exist yet.
#[tauri::command]
pub async fn get_disk_free_space(
    path: String,
) -> Result<gallery_core::disk_space::DiskSpaceInfo, String> {
    tokio::task::spawn_blocking(move || {
        use gallery_core::disk_space::DiskSpaceProvider;
        let provider = infra::disk_space::Fs2DiskSpaceProvider;
        provider.free_space(std::path::Path::new(&path))
    })
    .await
    .map_err(|err| format!("Disk space check failed: {err}"))?
    .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn sync_photo_xmp(
    state: State<'_, AppState>,
    path: String,
    naming: Option<gallery_core::xmp::SidecarNaming>,
) -> Result<String, String> {
    state
        .xmp
        .sync_photo_to_xmp(&path, naming.unwrap_or_default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn import_folder_xmp(
    state: State<'_, AppState>,
    folder: String,
    naming: Option<gallery_core::xmp::SidecarNaming>,
) -> Result<gallery_core::xmp::XmpImportReport, String> {
    state
        .xmp
        .import_folder_xmp(&folder, naming.unwrap_or_default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn export_folder_xmp(
    state: State<'_, AppState>,
    folder: String,
    naming: Option<gallery_core::xmp::SidecarNaming>,
) -> Result<gallery_core::xmp::XmpExportReport, String> {
    state
        .xmp
        .export_folder_xmp(&folder, naming.unwrap_or_default())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_folder_hashes(
    state: State<'_, AppState>,
    folder: String,
) -> Result<Vec<PhotoHash>, String> {
    let roots = state.allowed_roots_snapshot();
    let canonical_folder =
        crate::asset_serve::validate_path_in_roots(std::path::Path::new(&folder), &roots)
            .map_err(|status| format!("Folder is not inside an allowed root ({status})"))?;
    let folder = canonical_folder.to_string_lossy().into_owned();
    state
        .hash
        .get_folder_hashes(&folder, std::path::Path::new(&state.thumbnail_path))
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn get_photo_histogram(
    state: State<'_, AppState>,
    path: String,
) -> Result<HistogramData, String> {
    let roots = state.allowed_roots_snapshot();
    let canonical_path =
        crate::asset_serve::validate_path_in_roots(std::path::Path::new(&path), &roots)
            .map_err(|status| format!("Path is not inside an allowed root ({status})"))?;
    state
        .histogram
        .get_photo_histogram(&canonical_path, std::path::Path::new(&state.thumbnail_path))
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn get_photo_clipping_mask(
    state: State<'_, AppState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let roots = state.allowed_roots_snapshot();
    let canonical_path =
        crate::asset_serve::validate_path_in_roots(std::path::Path::new(&path), &roots)
            .map_err(|status| format!("Path is not inside an allowed root ({status})"))?;
    let mask = state
        .histogram
        .get_photo_clipping_mask(&canonical_path, std::path::Path::new(&state.thumbnail_path))
        .await
        .map_err(|err| err.to_string())?;
    Ok(tauri::ipc::Response::new(encode_clipping_mask_bytes(&mask)))
}

fn canonical_allowed_path(
    path: &str,
    allowed_roots: &[std::path::PathBuf],
) -> Result<std::path::PathBuf, String> {
    crate::asset_serve::validate_path_in_roots(std::path::Path::new(path), allowed_roots)
        .map_err(|status| format!("File is not inside an allowed root ({status})"))
}

#[tauri::command]
pub fn get_platform_capabilities() -> crate::desktop_actions::PlatformCapabilities {
    crate::desktop_actions::platform_capabilities()
}

#[tauri::command]
pub fn reveal_in_file_manager(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let canonical = canonical_allowed_path(&path, &state.allowed_roots_snapshot())?;
    tauri_plugin_opener::reveal_item_in_dir(&canonical).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn set_as_wallpaper(state: State<'_, AppState>, path: String) -> Result<String, String> {
    let canonical = canonical_allowed_path(&path, &state.allowed_roots_snapshot())?;
    crate::desktop_actions::set_wallpaper(&canonical, &state.wallpaper_dir)
        .await
        .map(String::from)
}

#[tauri::command]
pub async fn copy_image_to_clipboard(
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    let canonical = canonical_allowed_path(&path, &state.allowed_roots_snapshot())?;
    let clipboard = Arc::clone(&state.clipboard);
    tokio::task::spawn_blocking(move || {
        crate::desktop_actions::copy_image_to_clipboard(&clipboard, &canonical)
    })
    .await
    .map_err(|err| format!("Clipboard task failed: {err}"))?
}

#[tauri::command]
pub async fn copy_file_to_clipboard(
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    let canonical = canonical_allowed_path(&path, &state.allowed_roots_snapshot())?;
    let clipboard = Arc::clone(&state.clipboard);
    tokio::task::spawn_blocking(move || {
        crate::desktop_actions::copy_file_to_clipboard(&clipboard, &canonical)
    })
    .await
    .map_err(|err| format!("Clipboard task failed: {err}"))?
}

#[tauri::command]
pub async fn system_share_photo(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    path: String,
) -> Result<String, String> {
    let canonical = canonical_allowed_path(&path, &state.allowed_roots_snapshot())?;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use tauri::Manager;
        use tauri_plugin_sharehub::SharehubExt;

        let file_url = tauri::Url::from_file_path(&canonical)
            .map_err(|_| "Could not build file URL".to_string())?
            .to_string();
        let title = canonical
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_string);
        let app_handle = window.app_handle();
        let result = app_handle
            .share()
            .share_file(
                window.clone(),
                file_url,
                tauri_plugin_sharehub::ShareFileOptions {
                    title,
                    ..Default::default()
                },
            )
            .await;
        match result {
            Ok(()) => Ok("shared".to_string()),
            Err(tauri_plugin_sharehub::Error::ShareCancelled) => Ok("cancelled".to_string()),
            Err(err) => Err(err.to_string()),
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (window, canonical);
        Err("System share is not supported on this platform.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::canonical_allowed_path;

    #[test]
    fn commands_reject_paths_outside_allowed_roots() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let allowed_file = root.join("photo.jpg");
        let outside_file = outside.join("secret.jpg");
        std::fs::write(&allowed_file, b"image").unwrap();
        std::fs::write(&outside_file, b"secret").unwrap();

        let allowed =
            canonical_allowed_path(allowed_file.to_str().unwrap(), std::slice::from_ref(&root))
                .unwrap();
        assert_eq!(allowed, std::fs::canonicalize(&allowed_file).unwrap());

        let error =
            canonical_allowed_path(outside_file.to_str().unwrap(), std::slice::from_ref(&root))
                .unwrap_err();
        assert!(
            error.starts_with("File is not inside an allowed root ("),
            "{error}"
        );
    }
}
