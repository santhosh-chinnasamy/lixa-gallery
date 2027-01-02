//! Desktop context-menu actions: wallpaper, clipboard, and platform probes.
//!
//! All filesystem and image work is synchronous; Tauri commands call these
//! helpers from `spawn_blocking` (and `set_wallpaper` bridges internally).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use clipboard_rs::common::RustImage;
use clipboard_rs::{Clipboard, ClipboardContext, RustImageData};

const MAX_CLIPBOARD_EDGE: u32 = 4096;
const MAX_SAVED_WALLPAPERS: usize = 5;

pub type SharedClipboard = Arc<Mutex<Option<ClipboardContext>>>;

#[derive(serde::Serialize, Debug, Clone, PartialEq, Eq)]
pub struct PlatformCapabilities {
    pub os: String,
    pub supports_system_share: bool,
}

pub fn platform_capabilities() -> PlatformCapabilities {
    PlatformCapabilities {
        os: std::env::consts::OS.to_string(),
        supports_system_share: cfg!(any(target_os = "macos", target_os = "windows")),
    }
}

/// True when the original file cannot be handed to the wallpaper setter as-is.
///
/// Only upright JPEG and PNG files are accepted directly; everything else
/// (RAW, HEIC, TIFF, WebP, GIF, BMP, AVIF, SVG, or rotated JPEG/PNG) is
/// re-encoded with orientation baked into the pixels.
pub fn needs_wallpaper_conversion(source: &Path) -> bool {
    let direct_extension = source
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            let ext = ext.to_ascii_lowercase();
            matches!(ext.as_str(), "jpg" | "jpeg" | "png")
        })
        .unwrap_or(false);
    !(direct_extension && infra::image::image_orientation_is_normal(source))
}

/// Resolve the on-disk file to hand to the wallpaper setter.
///
/// Upright JPEG/PNG files are returned unchanged; all other images get an
/// oriented, atomically written copy in `wallpaper_dir`.
pub fn ensure_wallpaper_file(source: &Path, wallpaper_dir: &Path) -> Result<PathBuf, String> {
    if !needs_wallpaper_conversion(source) {
        return Ok(source.to_path_buf());
    }
    infra::image::prepare_wallpaper_file(source, wallpaper_dir, MAX_SAVED_WALLPAPERS)
}

/// Set the desktop wallpaper and report `"applied"` or `"cancelled"`.
///
/// On Linux the XDG portal is preferred so the desktop can show its own
/// preview and the user can cancel. Cancellation is final; only real portal
/// failures fall back to the `wallpaper` crate.
pub async fn set_wallpaper(source: &Path, wallpaper_dir: &Path) -> Result<&'static str, String> {
    let source_path = source.to_path_buf();
    let wallpaper_path = wallpaper_dir.to_path_buf();
    let target_path =
        tokio::task::spawn_blocking(move || ensure_wallpaper_file(&source_path, &wallpaper_path))
            .await
            .map_err(|err| format!("Wallpaper preparation task failed: {err}"))??;

    #[cfg(target_os = "linux")]
    {
        match set_wallpaper_via_portal(&target_path).await {
            Ok(()) => Ok("applied"),
            Err(PortalWallpaperError::Cancelled) => Ok("cancelled"),
            Err(PortalWallpaperError::Other(portal_error)) => {
                log::warn!(
                    "Wallpaper portal failed ({portal_error}); falling back to wallpaper crate"
                );
                match set_wallpaper_with_crate(&target_path).await {
                    Ok(()) => Ok("applied"),
                    Err(fallback_error) => Err(format!(
                        "Could not set wallpaper: portal failed ({portal_error}); fallback failed ({fallback_error})"
                    )),
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        set_wallpaper_with_crate(&target_path).await?;
        Ok("applied")
    }
}

#[cfg(target_os = "linux")]
enum PortalWallpaperError {
    Cancelled,
    Other(String),
}

#[cfg(target_os = "linux")]
async fn set_wallpaper_via_portal(path: &Path) -> Result<(), PortalWallpaperError> {
    use ashpd::desktop::wallpaper::{SetOn, WallpaperRequest};
    use std::os::fd::AsFd;

    let file =
        std::fs::File::open(path).map_err(|err| PortalWallpaperError::Other(err.to_string()))?;
    let result = WallpaperRequest::default()
        .set_on(SetOn::Both)
        .show_preview(true)
        .build_file(&file.as_fd())
        .await
        .and_then(|request| request.response());
    match result {
        Ok(()) => Ok(()),
        Err(ashpd::Error::Response(ashpd::desktop::ResponseError::Cancelled)) => {
            Err(PortalWallpaperError::Cancelled)
        }
        Err(err) => Err(PortalWallpaperError::Other(err.to_string())),
    }
}

async fn set_wallpaper_with_crate(path: &Path) -> Result<(), String> {
    let path_string = path.to_string_lossy().into_owned();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        wallpaper::set_from_path(&path_string).map_err(|err| err.to_string())?;
        if let Err(err) = wallpaper::set_mode(wallpaper::Mode::Crop) {
            log::debug!("Could not set wallpaper mode: {err}");
        }
        Ok(())
    })
    .await
    .map_err(|err| format!("Wallpaper task failed: {err}"))?
}

/// Downscale to the clipboard edge limit without upscaling smaller images.
fn downscale_for_clipboard(image: infra::image::DynamicImage) -> infra::image::DynamicImage {
    if image.width() <= MAX_CLIPBOARD_EDGE && image.height() <= MAX_CLIPBOARD_EDGE {
        return image;
    }
    image.thumbnail(MAX_CLIPBOARD_EDGE, MAX_CLIPBOARD_EDGE)
}

/// Copy the decoded (and orientation-corrected) pixels to the clipboard.
///
/// The clipboard context is kept alive in `AppState` so X11 selection
/// ownership survives after the command returns.
pub fn copy_image_to_clipboard(clipboard: &SharedClipboard, source: &Path) -> Result<(), String> {
    let image = infra::image::load_oriented_image(source).map_err(|err| err.to_string())?;
    let image = downscale_for_clipboard(image);
    let data = RustImageData::from_dynamic_image(image);
    let mut guard = clipboard
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        *guard = Some(ClipboardContext::new().map_err(|err| err.to_string())?);
    }
    let context = guard
        .as_ref()
        .ok_or_else(|| "Clipboard is unavailable".to_string())?;
    context.set_image(data).map_err(|err| err.to_string())
}

/// Put the source file (as a file URI list) on the clipboard.
pub fn copy_file_to_clipboard(clipboard: &SharedClipboard, source: &Path) -> Result<(), String> {
    let path = source.to_string_lossy().into_owned();
    let mut guard = clipboard
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        *guard = Some(ClipboardContext::new().map_err(|err| err.to_string())?);
    }
    let context = guard
        .as_ref()
        .ok_or_else(|| "Clipboard is unavailable".to_string())?;
    context.set_files(vec![path]).map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageEncoder, ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};

    fn solid_rgb(width: u32, height: u32, color: [u8; 3]) -> RgbImage {
        RgbImage::from_pixel(width, height, Rgb(color))
    }

    fn exif_app1(orientation: u8) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&(orientation as u16).to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());

        let mut segment = vec![0xFF, 0xE1];
        segment.extend_from_slice(&((2 + 6 + tiff.len()) as u16).to_be_bytes());
        segment.extend_from_slice(b"Exif\0\0");
        segment.extend_from_slice(&tiff);
        segment
    }

    fn oriented_jpeg_bytes(image: &RgbImage, orientation: u8) -> Vec<u8> {
        let mut encoded = Vec::new();
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 100);
        encoder
            .write_image(
                image.as_raw(),
                image.width(),
                image.height(),
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        let mut jpeg = Vec::with_capacity(encoded.len() + 40);
        jpeg.extend_from_slice(&[0xFF, 0xD8]);
        jpeg.extend_from_slice(&exif_app1(orientation));
        jpeg.extend_from_slice(&encoded[2..]);
        jpeg
    }

    fn write_oriented_jpeg(path: &Path, image: &RgbImage, orientation: u8) {
        std::fs::write(path, oriented_jpeg_bytes(image, orientation)).unwrap();
    }

    fn write_webp(path: &Path, image: &RgbImage) {
        image.save_with_format(path, ImageFormat::WebP).unwrap();
    }

    #[test]
    fn needs_conversion_only_for_non_direct_or_rotated_images() {
        let dir = tempfile::tempdir().unwrap();

        let normal_jpeg = dir.path().join("normal.jpg");
        write_oriented_jpeg(&normal_jpeg, &solid_rgb(8, 4, [10, 20, 30]), 1);
        assert!(!needs_wallpaper_conversion(&normal_jpeg));

        let uppercase_jpeg = dir.path().join("NORMAL.JPG");
        write_oriented_jpeg(&uppercase_jpeg, &solid_rgb(8, 4, [10, 20, 30]), 1);
        assert!(!needs_wallpaper_conversion(&uppercase_jpeg));

        let normal_png = dir.path().join("normal.png");
        solid_rgb(8, 4, [10, 20, 30])
            .save_with_format(&normal_png, ImageFormat::Png)
            .unwrap();
        assert!(!needs_wallpaper_conversion(&normal_png));

        let rotated = dir.path().join("rotated.jpg");
        write_oriented_jpeg(&rotated, &solid_rgb(8, 4, [10, 20, 30]), 6);
        assert!(needs_wallpaper_conversion(&rotated));

        let webp = dir.path().join("photo.webp");
        write_webp(&webp, &solid_rgb(8, 4, [10, 20, 30]));
        assert!(needs_wallpaper_conversion(&webp));

        let tiff = dir.path().join("scan.tiff");
        solid_rgb(8, 4, [10, 20, 30])
            .save_with_format(&tiff, ImageFormat::Tiff)
            .unwrap();
        assert!(needs_wallpaper_conversion(&tiff));

        let dng = dir.path().join("raw.dng");
        let mut bytes = b"DNG-FIXTURE\0".to_vec();
        bytes.extend_from_slice(&[0u8; 24]);
        bytes.extend_from_slice(&oriented_jpeg_bytes(&solid_rgb(8, 4, [10, 20, 30]), 1));
        std::fs::write(&dng, bytes).unwrap();
        assert!(needs_wallpaper_conversion(&dng));
    }

    #[test]
    fn ensure_wallpaper_returns_original_for_upright_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("upright.jpg");
        write_oriented_jpeg(&source, &solid_rgb(8, 4, [10, 20, 30]), 1);
        let wallpapers = dir.path().join("wallpapers");

        let resolved = ensure_wallpaper_file(&source, &wallpapers).unwrap();
        assert_eq!(resolved, source);
        assert!(!wallpapers.exists());
    }

    #[test]
    fn ensure_wallpaper_converts_rotated_jpeg_and_reuses_cache() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("rotated.jpg");
        write_oriented_jpeg(&source, &solid_rgb(64, 32, [200, 50, 50]), 6);
        let wallpapers = dir.path().join("wallpapers");

        let first = ensure_wallpaper_file(&source, &wallpapers).unwrap();
        assert!(first.starts_with(&wallpapers));
        assert_eq!(first.extension().and_then(|ext| ext.to_str()), Some("jpg"));
        let written = image::open(&first).unwrap();
        assert_eq!((written.width(), written.height()), (32, 64));

        std::fs::write(&first, b"cached-wallpaper").unwrap();
        let second = ensure_wallpaper_file(&source, &wallpapers).unwrap();
        assert_eq!(second, first);
        assert_eq!(std::fs::read(&second).unwrap(), b"cached-wallpaper");
    }

    #[test]
    fn ensure_wallpaper_converts_webp_and_raw() {
        let dir = tempfile::tempdir().unwrap();
        let wallpapers = dir.path().join("wallpapers");

        let webp = dir.path().join("photo.webp");
        write_webp(&webp, &solid_rgb(40, 20, [10, 120, 200]));
        let webp_out = ensure_wallpaper_file(&webp, &wallpapers).unwrap();
        assert_eq!(
            webp_out.extension().and_then(|ext| ext.to_str()),
            Some("jpg")
        );
        let decoded = image::open(&webp_out).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (40, 20));

        let dng = dir.path().join("raw.dng");
        let mut bytes = b"DNG-FIXTURE\0".to_vec();
        bytes.extend_from_slice(&[0u8; 24]);
        bytes.extend_from_slice(&oriented_jpeg_bytes(&solid_rgb(4, 2, [200, 50, 50]), 6));
        std::fs::write(&dng, bytes).unwrap();
        let raw_out = ensure_wallpaper_file(&dng, &wallpapers).unwrap();
        let decoded = image::open(&raw_out).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 4));
    }

    #[test]
    fn ensure_wallpaper_writes_png_for_alpha_images() {
        let dir = tempfile::tempdir().unwrap();
        let wallpapers = dir.path().join("wallpapers");
        let source = dir.path().join("alpha.tiff");
        let alpha = RgbaImage::from_pixel(8, 4, Rgba([255, 0, 0, 128]));
        alpha.save_with_format(&source, ImageFormat::Tiff).unwrap();

        let output = ensure_wallpaper_file(&source, &wallpapers).unwrap();
        assert_eq!(output.extension().and_then(|ext| ext.to_str()), Some("png"));
        let decoded = image::open(&output).unwrap();
        assert!(decoded.color().has_alpha());
        assert_eq!((decoded.width(), decoded.height()), (8, 4));
    }

    #[test]
    fn ensure_wallpaper_prunes_beyond_max_saved() {
        let dir = tempfile::tempdir().unwrap();
        let wallpapers = dir.path().join("wallpapers");
        let in_flight = wallpapers.join(".tmp-in-flight");
        let mut outputs = Vec::new();
        for index in 0..=MAX_SAVED_WALLPAPERS {
            let source = dir.path().join(format!("photo-{index}.webp"));
            write_webp(&source, &solid_rgb(8, 4, [index as u8, 0, 0]));
            let output = ensure_wallpaper_file(&source, &wallpapers).unwrap();
            if index == 0 {
                std::fs::write(&in_flight, b"partial").unwrap();
                let temp = std::fs::File::options()
                    .write(true)
                    .open(&in_flight)
                    .unwrap();
                temp.set_modified(std::time::UNIX_EPOCH).unwrap();
            }
            let file = std::fs::File::options().write(true).open(&output).unwrap();
            file.set_modified(
                std::time::UNIX_EPOCH + std::time::Duration::from_secs(index as u64 + 1),
            )
            .unwrap();
            outputs.push(output);
        }

        let saved: Vec<PathBuf> = std::fs::read_dir(&wallpapers)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(saved.len(), MAX_SAVED_WALLPAPERS);
        assert!(!outputs[0].exists(), "oldest wallpaper should be pruned");
        for output in &outputs[1..] {
            assert!(
                output.exists(),
                "recent wallpaper should be kept: {}",
                output.display()
            );
        }
        assert!(!in_flight.exists(), "stale temp files should be pruned");
    }

    #[test]
    fn platform_capabilities_reports_current_platform() {
        let caps = platform_capabilities();
        assert_eq!(caps.os, std::env::consts::OS);
        #[cfg(target_os = "linux")]
        assert!(!caps.supports_system_share);
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        assert!(caps.supports_system_share);
    }

    #[test]
    fn downscale_for_clipboard_respects_edge_and_aspect_ratio() {
        let small = image::DynamicImage::ImageRgb8(solid_rgb(100, 50, [1, 2, 3]));
        let small_pixels = small.to_rgb8().into_raw();
        let same = downscale_for_clipboard(small);
        assert_eq!((same.width(), same.height()), (100, 50));
        assert_eq!(same.to_rgb8().into_raw(), small_pixels);

        let at_limit = image::DynamicImage::ImageRgb8(RgbImage::new(MAX_CLIPBOARD_EDGE, 100));
        let at_limit = downscale_for_clipboard(at_limit);
        assert_eq!(
            (at_limit.width(), at_limit.height()),
            (MAX_CLIPBOARD_EDGE, 100)
        );

        let wide = image::DynamicImage::ImageRgb8(RgbImage::new(MAX_CLIPBOARD_EDGE * 2, 100));
        let scaled = downscale_for_clipboard(wide);
        assert_eq!((scaled.width(), scaled.height()), (MAX_CLIPBOARD_EDGE, 50));

        let tall = image::DynamicImage::ImageRgb8(RgbImage::new(100, MAX_CLIPBOARD_EDGE * 2));
        let scaled = downscale_for_clipboard(tall);
        assert_eq!((scaled.width(), scaled.height()), (50, MAX_CLIPBOARD_EDGE));
    }
}
