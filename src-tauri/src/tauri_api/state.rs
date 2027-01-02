use services::{
    favourite_service::FavouriteService, gallery_service::GalleryService,
    hash_service::HashService, histogram_service::HistogramService, xmp_service::XmpService,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, RwLock};
use tauri::Manager;

pub struct AppState {
    pub gallery: GalleryService,
    pub favourite: FavouriteService,
    pub hash: HashService,
    pub histogram: HistogramService,
    pub xmp: XmpService,
    pub thumbnail_path: String,
    /// Set by `cancel_export` and read between files. `begin_export` clears it
    /// for the next run.
    pub export_cancel: Arc<AtomicBool>,
    /// Directories whose images may be read by the `lixa-thumbnail` protocol.
    /// Seeded with the thumbnail cache and extended from trusted UI actions
    /// (folder scans, SQLite workspaces/favourites), never arbitrary tree reads.
    pub allowed_roots: Arc<RwLock<Vec<PathBuf>>>,
    /// Live loopback media server handle, kept for the app lifetime so it shuts
    /// down cleanly when `AppState` is dropped.
    pub media_server: Arc<RwLock<Option<crate::media_server::MediaServerHandle>>>,
    /// Directory holding converted wallpaper copies for non-direct formats.
    pub wallpaper_dir: PathBuf,
    /// Clipboard context kept alive so X11 selection ownership survives paste.
    pub clipboard: crate::desktop_actions::SharedClipboard,
}

impl AppState {
    /// Add `path` to the runtime allowlist and, when an app handle is provided,
    /// extend Tauri's asset protocol scope for the same directory.
    pub fn allow_root(&self, app: Option<&tauri::AppHandle>, path: &Path) {
        if path.as_os_str().is_empty() {
            return;
        }
        let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !canonical.is_absolute() {
            return;
        }
        {
            let mut roots = self
                .allowed_roots
                .write()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !roots.iter().any(|root| root == &canonical) {
                roots.push(canonical.clone());
            }
        }
        if let Some(app) = app {
            if let Err(err) = app.asset_protocol_scope().allow_directory(&canonical, true) {
                log::warn!(
                    "Could not extend asset protocol scope for {}: {err}",
                    canonical.display()
                );
            }
        }
    }

    /// Snapshot the runtime allowlist for protocol validation.
    pub fn allowed_roots_snapshot(&self) -> Vec<PathBuf> {
        self.allowed_roots
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}
