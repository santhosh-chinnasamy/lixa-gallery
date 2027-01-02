use crate::tauri_api::{commands, state::AppState};
use infra::db;
use percent_encoding::percent_decode_str;
use tauri::Manager;

pub mod asset_serve;
pub mod desktop_actions;
pub mod logging;
pub mod media_server;
pub mod tauri_api;

struct TauriMediaGenerator {
    app_handle: tauri::AppHandle,
}

impl media_server::MediaGenerator for TauriMediaGenerator {
    fn ensure_thumbnail(
        &self,
        original: std::path::PathBuf,
        thumb_dir: std::path::PathBuf,
    ) -> media_server::BoxFuture<'static, Result<std::path::PathBuf, String>> {
        let app_handle = self.app_handle.clone();
        Box::pin(async move {
            let state = app_handle.state::<AppState>();
            let thumb_dir = thumb_dir.to_string_lossy().into_owned();
            state
                .gallery
                .get_or_create_thumbnail(&original, &thumb_dir)
                .await
                .map(std::path::PathBuf::from)
                .map_err(|err| err.to_string())
        })
    }

    fn ensure_preview(
        &self,
        original: std::path::PathBuf,
        thumb_dir: std::path::PathBuf,
    ) -> media_server::BoxFuture<'static, Result<std::path::PathBuf, String>> {
        let app_handle = self.app_handle.clone();
        Box::pin(async move {
            let state = app_handle.state::<AppState>();
            let thumb_dir = thumb_dir.to_string_lossy().into_owned();
            state
                .gallery
                .get_or_create_preview(&original, &thumb_dir)
                .await
                .map(std::path::PathBuf::from)
                .map_err(|err| err.to_string())
        })
    }
}

fn webp_response(status: u16, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
    let mut response = tauri::http::Response::builder().status(status);
    if status == 200 {
        response = response
            .header("Content-Type", "image/webp")
            .header("Cache-Control", "no-cache");
    }
    response.body(body).expect("webp response")
}

/// Tail after the custom-protocol origin. Linux/macOS use `scheme://localhost/`;
/// Windows/Android use `http(s)://scheme.localhost/`.
fn thumbnail_uri_tail(uri: &str) -> Option<&str> {
    const PREFIXES: &[&str] = &[
        "lixa-thumbnail://localhost/",
        "http://lixa-thumbnail.localhost/",
        "https://lixa-thumbnail.localhost/",
    ];
    for prefix in PREFIXES {
        if let Some(rest) = uri.strip_prefix(prefix) {
            return Some(rest);
        }
    }
    None
}

/// Percent-decode the protocol path and restore a leading `/` on Unix when
/// WebKit already decoded `%2F` and dropped it from the URI path form.
/// Returns `None` for empty paths, NUL bytes (`%00`), or `..` segments.
fn decode_source_path(encoded: &str) -> Option<String> {
    if encoded.is_empty() {
        return None;
    }
    let mut path = percent_decode_str(encoded).decode_utf8_lossy().into_owned();
    if asset_serve::has_suspicious_path_pattern(&path) {
        return None;
    }
    #[cfg(unix)]
    {
        if !path.starts_with('/') {
            path.insert(0, '/');
        }
    }
    Some(path)
}

#[cfg(test)]
fn is_webp_bytes(data: &[u8]) -> bool {
    data.len() >= 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP"
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initialize in-memory Flight Recorder logger (capped at 2 MB RAM)
    if let Err(e) = logging::init_flight_recorder() {
        eprintln!("Warning: Failed to initialize flight recorder logger: {e}");
    }

    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic_info| {
        let payload = if let Some(s) = panic_info.payload().downcast_ref::<&str>() {
            s.to_string()
        } else if let Some(s) = panic_info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "Unknown panic payload".to_string()
        };

        let location = panic_info
            .location()
            .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
            .unwrap_or_else(|| "Unknown location".to_string());

        let backtrace = std::backtrace::Backtrace::force_capture();
        let crash_msg = format!(
            "\n[CRASH] APPLICATION PANIC at {location}:\nPayload: {payload}\nBacktrace:\n{backtrace}\n"
        );
        eprintln!("{crash_msg}");
        logging::dump_crash(&crash_msg);
        default_hook(panic_info);
    }));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_log::Builder::new().skip_logger().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build());
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let builder = builder.plugin(tauri_plugin_sharehub::init());
    builder
        .register_asynchronous_uri_scheme_protocol(
            "lixa-thumbnail",
            move |ctx, request, responder| {
                let app_handle = ctx.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    let uri = request.uri().to_string();
                    let Some(tail) = thumbnail_uri_tail(&uri) else {
                        responder.respond(
                            tauri::http::Response::builder()
                                .status(400)
                                .body(Vec::new())
                                .unwrap(),
                        );
                        return;
                    };

                    let headers = request.headers().clone();
                    let thumb_request = infra::thumbnail_cache::parse_thumbnail_request(tail);
                    let Some(decoded_path) = decode_source_path(thumb_request.path) else {
                        responder.respond(webp_response(403, Vec::new()));
                        return;
                    };
                    let original_path = std::path::PathBuf::from(decoded_path);

                    let state = app_handle.state::<AppState>();
                    let thumb_dir = state.thumbnail_path.clone();
                    let thumb_roots = vec![std::path::PathBuf::from(&thumb_dir)];
                    let allowed_roots = state.allowed_roots_snapshot();
                    let original_path =
                        match asset_serve::validate_path_in_roots(&original_path, &allowed_roots) {
                            Ok(canonical) => canonical,
                            Err(status) => {
                                responder.respond(webp_response(status.as_u16(), Vec::new()));
                                return;
                            }
                        };

                    // TIFF on Windows and Linux cannot be painted by the webview.
                    // The viewer asks for a decoded WebP instead of the original.
                    // Route through the bounded scheduler so folder switches cannot
                    // oversubscribe decode past max_workers.
                    if thumb_request.preview {
                        match state
                            .gallery
                            .get_or_create_preview(&original_path, &thumb_dir)
                            .await
                        {
                            Ok(preview_path) => {
                                responder.respond(asset_serve::serve_file_in_roots(
                                    std::path::Path::new(&preview_path),
                                    &thumb_roots,
                                    &headers,
                                ));
                            }
                            Err(err) => {
                                log::warn!(
                                    "Could not build a preview for {}: {err}",
                                    original_path.display()
                                );
                                responder.respond(webp_response(404, Vec::new()));
                            }
                        }
                        return;
                    }

                    // Same path as infra::image. mtime and size are part of the
                    // key, so an edited file does not reuse the previous bytes.
                    let Ok(identity) =
                        infra::thumbnail_cache::ThumbnailIdentity::read(&original_path)
                    else {
                        responder.respond(webp_response(404, Vec::new()));
                        return;
                    };
                    let thumb_full_path = infra::thumbnail_cache::thumbnail_disk_path(
                        std::path::Path::new(&thumb_dir),
                        &original_path,
                        identity,
                    );

                    // Shared 200/206/304/404 semantics with the dev middleware
                    // (asset_serve mirrors vite.config.ts behaviour).
                    if thumb_full_path.is_file() {
                        responder.respond(asset_serve::serve_file_in_roots(
                            &thumb_full_path,
                            &thumb_roots,
                            &headers,
                        ));
                        return;
                    }

                    // Not found or failed to read, generate on the fly
                    match state
                        .gallery
                        .get_or_create_thumbnail(&original_path, &thumb_dir)
                        .await
                    {
                        Ok(generated_path) => {
                            responder.respond(asset_serve::serve_file_in_roots(
                                std::path::Path::new(&generated_path),
                                &thumb_roots,
                                &headers,
                            ));
                        }
                        Err(_) => {
                            responder.respond(webp_response(404, Vec::new()));
                        }
                    }
                });
            },
        )
        .invoke_handler(tauri::generate_handler![
            commands::scan_folder,
            commands::ensure_raw_preview,
            commands::export_favourites,
            commands::begin_export,
            commands::cancel_export,
            commands::estimate_move_rejects,
            commands::move_rejects,
            commands::add_favourite,
            commands::remove_favourite,
            commands::get_favourites,
            commands::get_favourite_photos,
            commands::get_favourite_folder_groups,
            commands::clear_favourites,
            commands::clear_favourites_by_prefix,
            commands::set_cull_flag,
            commands::get_cull_flags,
            commands::set_photo_rating,
            commands::set_photo_label,
            commands::get_photo_marks,
            commands::save_workspace,
            commands::get_workspaces,
            commands::get_folder_tree,
            commands::refresh_folder_stats,
            commands::get_recent_folder_summaries,
            commands::open_logs_dir,
            commands::get_log_dir,
            commands::build_diagnostic_report,
            commands::ensure_thumbnail_path,
            commands::ensure_preview_path,
            commands::preview_is_cached,
            commands::warm_preview,
            commands::get_media_server_info,
            commands::get_disk_free_space,
            commands::sync_photo_xmp,
            commands::import_folder_xmp,
            commands::export_folder_xmp,
            commands::get_folder_hashes,
            commands::get_photo_histogram,
            commands::get_photo_clipping_mask,
            commands::get_platform_capabilities,
            commands::reveal_in_file_manager,
            commands::set_as_wallpaper,
            commands::copy_image_to_clipboard,
            commands::copy_file_to_clipboard,
            commands::system_share_photo
        ])
        .setup(|app| {
            let app_handle = app.handle().clone();
            if let Ok(log_dir) = app_handle.path().app_log_dir() {
                logging::set_log_dir(log_dir);
            }
            let app_data_dir = app_handle
                .path()
                .app_data_dir()
                .expect("failed to get data_dir");
            let wallpaper_dir = app_data_dir.join("wallpapers");
            let pkg_name = env!("CARGO_PKG_NAME");

            let mut thumbnail_path = app_data_dir.clone();
            thumbnail_path.push(".thumbnails");
            if !thumbnail_path.exists() {
                std::fs::create_dir_all(&thumbnail_path)
                    .expect("failed to create thumbnail directory");
            }
            match infra::thumbnail_cache::purge_obsolete_thumbnails(&thumbnail_path) {
                Ok(stats) => {
                    if stats.removed_entries > 0 {
                        log::info!(
                            "Removed {} obsolete thumbnail cache entries ({} bytes)",
                            stats.removed_entries,
                            stats.removed_bytes
                        );
                    }
                    if stats.errors > 0 {
                        log::warn!(
                            "Thumbnail cache migration left {} entries in place",
                            stats.errors
                        );
                    }
                }
                Err(err) => {
                    log::warn!(
                        "Could not purge obsolete thumbnails in {}: {err}",
                        thumbnail_path.display()
                    );
                }
            }

            tauri::async_runtime::block_on(async move {
                let pool = db::setup_db(app_data_dir.clone(), pkg_name).await;

                let fs = std::sync::Arc::new(infra::fs_ops::LocalFileSystem);
                let photo_repo = std::sync::Arc::new(db::SqlitePhotoRepository::new(pool.clone()));
                let folder_stats_repo =
                    std::sync::Arc::new(db::SqliteFolderStatsRepository::new(pool.clone()));
                let marks = std::sync::Arc::new(db::SqliteFavouriteRepository::new(pool.clone()));
                let photo_marks_repo =
                    std::sync::Arc::new(db::SqlitePhotoMarksRepository::new(pool.clone()));
                let photo_hash_repo =
                    std::sync::Arc::new(db::SqlitePhotoHashRepository::new(pool.clone()));
                let workspace_repo = std::sync::Arc::new(db::SqliteWorkspaceRepository::new(pool));
                let image_processor = std::sync::Arc::new(infra::image::RayonImageProcessor::new());
                let benchmark_logger =
                    std::sync::Arc::new(infra::benchmark::JsonlBenchmarkLogger::new(app_data_dir));
                let events: std::sync::Arc<dyn gallery_core::events::EventHub> =
                    std::sync::Arc::new(crate::tauri_api::events::TauriEventHub::new(
                        app_handle.clone(),
                    ));

                let gallery = services::gallery_service::GalleryService::new(
                    photo_repo.clone(),
                    folder_stats_repo,
                    image_processor,
                    fs.clone(),
                    benchmark_logger,
                    tokio::runtime::Handle::current(),
                    events,
                );
                let xmp = services::xmp_service::XmpService::new(
                    std::sync::Arc::new(infra::xmp::FsXmpSidecarStore),
                    marks.clone(),
                    photo_marks_repo.clone(),
                    fs.clone(),
                );
                let hash = services::hash_service::HashService::new(
                    photo_hash_repo,
                    std::sync::Arc::new(infra::phash::ThumbnailDHasher),
                    fs.clone(),
                );
                let histogram = services::histogram_service::HistogramService::new(
                    std::sync::Arc::new(infra::histogram::ImageHistogramProvider),
                );
                let favourite = services::favourite_service::FavouriteService::new(
                    marks.clone(),
                    marks,
                    photo_marks_repo,
                    photo_repo,
                    workspace_repo,
                    fs,
                );

                let mut initial_roots = Vec::new();
                match std::fs::canonicalize(&thumbnail_path) {
                    Ok(canonical) => initial_roots.push(canonical),
                    Err(err) => log::warn!(
                        "Could not canonicalize thumbnail directory {}: {err}",
                        thumbnail_path.display()
                    ),
                }
                if !initial_roots.iter().any(|root| root == &thumbnail_path) {
                    initial_roots.push(thumbnail_path.clone());
                }

                let allowed_roots = std::sync::Arc::new(std::sync::RwLock::new(initial_roots));
                let media_server_handle = std::sync::Arc::new(std::sync::RwLock::new(None));
                app_handle.manage(AppState {
                    gallery,
                    favourite,
                    hash,
                    histogram,
                    xmp,
                    thumbnail_path: thumbnail_path.to_string_lossy().to_string(),
                    export_cancel: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    allowed_roots: std::sync::Arc::clone(&allowed_roots),
                    media_server: std::sync::Arc::clone(&media_server_handle),
                    wallpaper_dir,
                    clipboard: std::sync::Arc::new(std::sync::Mutex::new(None)),
                });

                let media_generator = std::sync::Arc::new(TauriMediaGenerator {
                    app_handle: app_handle.clone(),
                });
                match crate::media_server::start(
                    std::sync::Arc::clone(&allowed_roots),
                    thumbnail_path.clone(),
                    media_generator,
                )
                .await
                {
                    Ok(handle) => {
                        let mut slot = media_server_handle
                            .write()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        *slot = Some(handle);
                    }
                    Err(err) => {
                        log::error!("Could not start media server: {err}");
                    }
                }

                let state = app_handle.state::<AppState>();
                state.allow_root(Some(&app_handle), &thumbnail_path);
                match state.favourite.get_workspaces().await {
                    Ok(workspaces) => {
                        for workspace in workspaces {
                            state.allow_root(
                                Some(&app_handle),
                                std::path::Path::new(&workspace.root_path),
                            );
                        }
                    }
                    Err(err) => log::warn!("Could not load workspaces for asset scope: {err}"),
                }
                match state.favourite.get_favourites().await {
                    Ok(favourites) => {
                        for favourite in favourites {
                            if let Some(parent) = std::path::Path::new(&favourite.path).parent() {
                                state.allow_root(Some(&app_handle), parent);
                            }
                        }
                    }
                    Err(err) => log::warn!("Could not load favourites for asset scope: {err}"),
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod protocol_tests {
    use super::{decode_source_path, is_webp_bytes, thumbnail_uri_tail};

    #[test]
    fn uri_tail_strips_custom_and_http_origins() {
        assert_eq!(
            thumbnail_uri_tail("lixa-thumbnail://localhost/thumb?path=%2Fhome%2Fa.jpg&v=1_2"),
            Some("thumb?path=%2Fhome%2Fa.jpg&v=1_2")
        );
        assert_eq!(
            thumbnail_uri_tail("http://lixa-thumbnail.localhost/thumb?path=%2Ftmp%2Fb.jpg&v=1_2"),
            Some("thumb?path=%2Ftmp%2Fb.jpg&v=1_2")
        );
        assert_eq!(thumbnail_uri_tail("https://evil.example/x"), None);
    }

    #[test]
    fn decode_restores_unix_root_for_legacy_webkit_tail() {
        let decoded = decode_source_path("home/santhosh/Pictures/a.JPG").unwrap();
        assert_eq!(decoded, "/home/santhosh/Pictures/a.JPG");
    }

    #[test]
    fn decode_path_query_value_keeps_absolute_path() {
        let decoded = decode_source_path(
            "%2Fhome%2Fsanthosh%2FPictures%2Fmarriage%2F100MSDCF%2FDSC04630.JPG",
        )
        .unwrap();
        assert_eq!(
            decoded,
            "/home/santhosh/Pictures/marriage/100MSDCF/DSC04630.JPG"
        );
    }

    #[test]
    fn decode_rejects_encoded_traversal_nul_and_empty_paths() {
        assert_eq!(decode_source_path(""), None);
        assert_eq!(decode_source_path("%2e%2e%2Fsecret.jpg"), None);
        assert_eq!(decode_source_path("/%2e%2e%2Fsecret.jpg"), None);
        assert_eq!(decode_source_path("%2E%2E/secret.jpg"), None);
        assert_eq!(decode_source_path("/tmp/photo.jpg%00.png"), None);
        assert_eq!(decode_source_path("%00"), None);
        assert_eq!(decode_source_path("/tmp/../secret.jpg"), None);
    }

    #[test]
    fn decode_does_not_double_decode_percent_traversal() {
        let decoded = decode_source_path("%252e%252e%252fsecret.jpg").unwrap();
        assert!(
            decoded.contains("%2e%2e"),
            "double-encoded bytes must stay literal: {decoded}"
        );
        assert!(!decoded.contains(".."));
    }

    #[test]
    fn validate_rejects_sibling_prefix_and_accepts_absolute_allowed_path() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let sibling = temp.path().join("root-2");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let valid = root.join("photo.jpg");
        std::fs::write(&valid, b"image").unwrap();
        let sibling_file = sibling.join("photo.jpg");
        std::fs::write(&sibling_file, b"image").unwrap();

        let roots = vec![root];

        let canonical = crate::asset_serve::validate_path_in_roots(&valid, &roots).unwrap();
        assert_eq!(canonical, std::fs::canonicalize(&valid).unwrap());
        assert_eq!(
            crate::asset_serve::validate_path_in_roots(&sibling_file, &roots),
            Err(tauri::http::StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn webp_magic_rejects_jpeg() {
        assert!(!is_webp_bytes(&[0xff, 0xd8, 0xff, 0xe0]));
        let mut webp = b"RIFF....WEBP".to_vec();
        webp[4..8].copy_from_slice(&[0, 0, 0, 0]);
        assert!(is_webp_bytes(&webp));
    }
}
