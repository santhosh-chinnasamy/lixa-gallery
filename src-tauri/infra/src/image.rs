use crate::exif_info;
use crate::fs_ops;
use crate::raw_preview;
use crate::thumbnail_cache::{self, ThumbnailIdentity};
use async_trait::async_trait;
use gallery_core::formats::is_raw_path;
use gallery_core::image::ImageProcessor as ImageProcessorTrait;
use gallery_core::models::{ExifInfo, GalleryError, PhotoMetadata, Result};
use gallery_core::work::StaleCheck;
use image::{GenericImageView, ImageDecoder};
use std::path::{Path, PathBuf};

pub use image::DynamicImage;

pub struct RayonImageProcessor;

impl RayonImageProcessor {
    pub fn new() -> Self {
        // Each decode runs on its own `spawn_blocking` thread. A shared
        // one-thread Rayon pool queued every `install` call, so the
        // scheduler could admit several jobs and still decode one at a time.
        Self
    }

    /// Shared conversion path. Concurrency is bounded by the scheduler
    /// (`live <= max_workers`); every decode runs on `spawn_blocking`.
    async fn convert_inner(
        &self,
        file_path: &Path,
        thumbnail_dir: &str,
        _stale: Option<StaleCheck>,
    ) -> Result<PhotoMetadata> {
        let metadata = fs_ops::get_file_metadata(file_path).await?;
        let source_path = file_path.to_string_lossy().into_owned();
        let is_raw = is_raw_path(file_path);

        if is_raw {
            let path = file_path.to_path_buf();
            let thumb_dir = thumbnail_dir.to_string();
            let rendered = run_decode(move || raw_preview::render_raw(&path, &thumb_dir)).await?;

            return Ok(PhotoMetadata {
                metadata,
                path: source_path,
                thumbnail_path: rendered.thumbnail_path,
                sidecar_path: None,
                sidecar_size: 0,
                preview_path: rendered.preview_path,
                exif: Some(rendered.exif),
                is_raw: true,
                unreadable_reason: None,
            });
        }

        let ext = file_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();

        let exif = {
            let path = file_path.to_path_buf();
            tokio::task::spawn_blocking(move || exif_info::from_path(&path))
                .await
                .map_err(|err| GalleryError::Unknown(err.to_string()))?
        };

        // Vector and web-native formats are served directly. They never occupy
        // a shared `{stem}.webp` slot in the thumbnail cache.
        if ext == "svg" || ext == "webp" || ext == "gif" {
            return Ok(PhotoMetadata {
                metadata,
                path: source_path.clone(),
                thumbnail_path: source_path,
                sidecar_path: None,
                sidecar_size: 0,
                preview_path: None,
                exif: Some(exif),
                is_raw: false,
                unreadable_reason: None,
            });
        }

        let identity = ThumbnailIdentity {
            mtime_secs: metadata.modified,
            size: metadata.size,
        };
        let cache_dir = Path::new(thumbnail_dir);
        let output_path = thumbnail_cache::thumbnail_disk_path(cache_dir, file_path, identity);
        let marker_path = thumbnail_cache::failure_marker_path(cache_dir, file_path, identity);
        if marker_path.is_file() {
            // A previous pass proved this file cannot be decoded. Keep
            // failing fast from the identity-scoped marker (no re-decode),
            // and return a real decode error so callers record the file as
            // unreadable instead of silently clearing the failure.
            return Err(GalleryError::Image(format!(
                "{} cannot be decoded (failure marker recorded)",
                file_path.display()
            )));
        }
        if output_path.is_file() {
            if thumbnail_cache::valid_cached_webp(&output_path, thumbnail_cache::MAX_THUMB_BYTES) {
                return Ok(PhotoMetadata {
                    metadata,
                    path: source_path,
                    thumbnail_path: output_path.to_string_lossy().into_owned(),
                    sidecar_path: None,
                    sidecar_size: 0,
                    preview_path: None,
                    exif: Some(exif),
                    is_raw: false,
                    unreadable_reason: None,
                });
            }
            // Lossless-era leftover or non-WebP bytes: drop and re-encode lossy.
            let _ = std::fs::remove_file(&output_path);
        }

        // Decode off the async executor. The output path is already unique to
        // this source path and identity, so two folders cannot overwrite it.
        // Concurrency is bounded by the scheduler; no per-job thread priority.
        // Deterministic decode failures record a marker and return a decode
        // error so callers persist `unreadable_reason`; a source that vanished
        // mid-decode propagates its I/O error instead, so the caller can keep
        // the cached row intact (missing source is not per-file corruption).
        let path = file_path.to_path_buf();
        let output_for_task = output_path.clone();
        let thumbnail_path = run_decode(move || {
            let output_path = output_for_task;
            let thumbnail = match open_oriented_thumbnail(&path, THUMB_MAX_EDGE) {
                Ok(img) => img,
                Err(e) => {
                    if let Err(io_err) = std::fs::metadata(&path) {
                        return Err(GalleryError::Io(io_err));
                    }
                    log::warn!("Failed to open image {}: {e}", path.display());
                    let marker = output_path.with_extension("no-preview");
                    if let Some(parent) = marker.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let _ = std::fs::File::create(&marker);
                    let _ = std::fs::remove_file(&output_path);
                    return Err(GalleryError::Image(format!(
                        "Could not decode {}: {e}",
                        path.display()
                    )));
                }
            };

            thumbnail_cache::write_webp_capped_atomic(
                &thumbnail,
                &output_path,
                thumbnail_cache::THUMB_WEBP_QUALITY,
                thumbnail_cache::MAX_THUMB_BYTES,
            )?;
            if let Err(err) = thumbnail_cache::remove_other_identity_files(&output_path) {
                log::warn!(
                    "Could not remove stale thumbnails beside {}: {err}",
                    output_path.display()
                );
            }
            let _ = std::fs::remove_file(output_path.with_extension("no-preview"));
            Ok(output_path)
        })
        .await?;

        Ok(PhotoMetadata {
            metadata,
            path: source_path,
            thumbnail_path: thumbnail_path.to_string_lossy().into_owned(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: Some(exif),
            is_raw: false,
            unreadable_reason: None,
        })
    }
}

impl Default for RayonImageProcessor {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl ImageProcessorTrait for RayonImageProcessor {
    async fn convert_image(&self, file_path: &Path, thumbnail_dir: &str) -> Result<PhotoMetadata> {
        self.convert_inner(file_path, thumbnail_dir, None).await
    }

    async fn convert_image_tracked(
        &self,
        file_path: &Path,
        thumbnail_dir: &str,
        stale: StaleCheck,
    ) -> Result<PhotoMetadata> {
        self.convert_inner(file_path, thumbnail_dir, Some(stale))
            .await
    }

    async fn read_exif(&self, file_path: &Path) -> Result<Option<ExifInfo>> {
        let path = file_path.to_path_buf();
        let info = tokio::task::spawn_blocking(move || exif_info::from_path(&path))
            .await
            .map_err(|err| GalleryError::Unknown(err.to_string()))?;
        Ok(Some(info))
    }

    async fn ensure_decoded_preview(&self, source: &Path, cache_dir: &Path) -> Result<PathBuf> {
        ensure_decoded_preview(source, cache_dir).await
    }
}

/// Run blocking image work off the async executor.
///
/// Blocking image work runs on `spawn_blocking`. Concurrency is bounded by the
/// scheduler (`live <= max_workers`); there is no separate stale thread pool.
async fn run_decode<T, F>(work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|err| GalleryError::Unknown(err.to_string()))?
}

/// Longest edge of a viewer preview. Smaller frames are not enlarged.
const PREVIEW_MAX_EDGE: u32 = 2048;

/// Longest edge written for grid thumbnails.
const THUMB_MAX_EDGE: u32 = 512;

/// Decode `source` and write a WebP the webview can paint.
///
/// Used for formats the platform webview cannot render, such as TIFF on
/// Windows and Linux. The file is cached next to grid thumbnails and replaced
/// when the source mtime or size changes.
pub async fn ensure_decoded_preview(source: &Path, cache_dir: &Path) -> Result<PathBuf> {
    let identity = ThumbnailIdentity::read(source)?;
    let output = thumbnail_cache::preview_disk_path(cache_dir, source, identity);
    if thumbnail_cache::valid_cached_webp(&output, thumbnail_cache::MAX_THUMB_BYTES) {
        return Ok(output);
    }
    let _ = std::fs::remove_file(&output);

    let source = source.to_path_buf();
    let output_for_task = output.clone();
    tokio::task::spawn_blocking(move || {
        let image = open_oriented(&source).map_err(GalleryError::Image)?;
        let preview = fit_within(image, PREVIEW_MAX_EDGE);
        thumbnail_cache::write_webp_capped_atomic(
            &preview,
            &output_for_task,
            thumbnail_cache::PREVIEW_WEBP_QUALITY,
            thumbnail_cache::MAX_THUMB_BYTES,
        )?;
        if let Err(err) = thumbnail_cache::remove_other_identity_files(&output_for_task) {
            log::warn!(
                "Could not remove stale previews beside {}: {err}",
                output_for_task.display()
            );
        }
        Ok(output_for_task)
    })
    .await
    .map_err(|err| GalleryError::Unknown(err.to_string()))?
}

/// `image::open` leaves pixels in sensor order. Cameras store the display
/// rotation in EXIF Orientation (and TIFF stores the same tag). Apply it
/// before any resize so a portrait frame is not baked in sideways. The WebP
/// we write has no EXIF of its own.
fn open_oriented(path: &Path) -> std::result::Result<image::DynamicImage, String> {
    let reader = image::ImageReader::open(path).map_err(|err| err.to_string())?;
    let mut decoder = reader
        .with_guessed_format()
        .map_err(|err| err.to_string())?
        .into_decoder()
        .map_err(|err| err.to_string())?;
    let orientation = decoder.orientation().map_err(|err| err.to_string())?;
    let mut image = image::DynamicImage::from_decoder(decoder).map_err(|err| err.to_string())?;
    image.apply_orientation(orientation);
    Ok(image)
}

/// Decode an image with EXIF orientation applied.
///
/// RAW files use their largest embedded JPEG preview, matching thumbnails and
/// viewer previews; ordinary formats decode directly.
pub fn load_oriented_image(source: &Path) -> Result<image::DynamicImage> {
    if is_raw_path(source) {
        let bytes = std::fs::read(source).map_err(GalleryError::Io)?;
        let container_orientation = exif_info::parse_bytes(&bytes).orientation_value;
        let jpeg = raw_preview::extract_largest_jpeg(&bytes).ok_or_else(|| {
            GalleryError::Image(format!("No embedded JPEG preview in {}", source.display()))
        })?;
        raw_preview::orient_embedded_jpeg(&jpeg.bytes, container_orientation)
            .map(|(image, _)| image)
            .map_err(GalleryError::Image)
    } else {
        open_oriented(source).map_err(GalleryError::Image)
    }
}

/// True only when the image is upright (`Orientation::NoTransforms`).
///
/// Any read or decode error returns `false` so callers that need to bake
/// orientation take the safe re-encode path.
pub fn image_orientation_is_normal(source: &Path) -> bool {
    let Ok(reader) = image::ImageReader::open(source) else {
        return false;
    };
    let Ok(reader) = reader.with_guessed_format() else {
        return false;
    };
    let Ok(mut decoder) = reader.into_decoder() else {
        return false;
    };
    matches!(
        decoder.orientation(),
        Ok(image::metadata::Orientation::NoTransforms)
    )
}

/// Stable filename stem for a converted wallpaper copy.
///
/// The key includes the canonical source path plus its mtime and size, so an
/// edited image gets a new name while repeat requests reuse the existing copy.
pub fn wallpaper_file_stem(source: &Path, identity: ThumbnailIdentity) -> String {
    let canonical = std::fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"lixa-gallery-wallpaper-v1\0");
    hasher.update(canonical.as_os_str().as_encoded_bytes());
    hasher.update(&identity.mtime_secs.to_le_bytes());
    hasher.update(&identity.size.to_le_bytes());
    hasher.finalize().to_hex().to_string()
}

/// Convert `source` into a wallpaper file under `wallpaper_dir`.
///
/// Orientation is baked into the pixels; images with alpha are written as PNG
/// and everything else as high-quality JPEG. Writes go through a temp file and
/// rename so wallpaper daemons never observe a partial file. Older copies are
/// pruned so at most `max_saved` remain.
pub fn prepare_wallpaper_file(
    source: &Path,
    wallpaper_dir: &Path,
    max_saved: usize,
) -> std::result::Result<PathBuf, String> {
    std::fs::create_dir_all(wallpaper_dir).map_err(|err| {
        format!(
            "Could not create wallpaper directory {}: {err}",
            wallpaper_dir.display()
        )
    })?;
    let identity = ThumbnailIdentity::read(source)
        .map_err(|err| format!("Could not read {}: {err}", source.display()))?;
    let stem = wallpaper_file_stem(source, identity);
    for extension in ["jpg", "png"] {
        let existing = wallpaper_dir.join(format!("{stem}.{extension}"));
        if is_non_empty_file(&existing) {
            prune_wallpapers(wallpaper_dir, &existing, max_saved);
            return Ok(existing);
        }
    }

    let image = load_oriented_image(source).map_err(|err| err.to_string())?;
    let extension = if image.color().has_alpha() {
        "png"
    } else {
        "jpg"
    };
    let destination = wallpaper_dir.join(format!("{stem}.{extension}"));
    let temp = temp_wallpaper_path(wallpaper_dir);
    if let Err(err) = write_wallpaper_file(&image, &temp, extension) {
        let _ = std::fs::remove_file(&temp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&temp, &destination) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!(
            "Could not finalize wallpaper file {}: {err}",
            destination.display()
        ));
    }
    prune_wallpapers(wallpaper_dir, &destination, max_saved);
    Ok(destination)
}

fn is_non_empty_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

fn temp_wallpaper_path(wallpaper_dir: &Path) -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let sequence = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
    wallpaper_dir.join(format!(".tmp-{}-{nanos}-{sequence}", std::process::id()))
}

fn write_wallpaper_file(
    image: &image::DynamicImage,
    path: &Path,
    extension: &str,
) -> std::result::Result<(), String> {
    if extension == "png" {
        return image
            .save_with_format(path, image::ImageFormat::Png)
            .map_err(|err| format!("Could not encode wallpaper PNG: {err}"));
    }
    let mut bytes = Vec::new();
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 92);
    image
        .write_with_encoder(encoder)
        .map_err(|err| format!("Could not encode wallpaper JPEG: {err}"))?;
    std::fs::write(path, bytes).map_err(|err| format!("Could not write wallpaper file: {err}"))
}

fn prune_wallpapers(wallpaper_dir: &Path, keep: &Path, max_saved: usize) {
    let Ok(entries) = std::fs::read_dir(wallpaper_dir) else {
        return;
    };
    let mut others: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep {
            continue;
        }
        let is_file = entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false);
        if !is_file {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        others.push((modified, path));
    }
    others.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    let keep_others = max_saved.saturating_sub(1);
    for (_, path) in others.into_iter().skip(keep_others) {
        if let Err(err) = std::fs::remove_file(&path) {
            log::warn!("Could not remove old wallpaper {}: {err}", path.display());
        }
    }
}

/// Decode only as much as needed for a grid thumb, then rotate the small bitmap.
fn open_oriented_thumbnail(
    path: &Path,
    max_edge: u32,
) -> std::result::Result<image::DynamicImage, String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(ext.as_str(), "jpg" | "jpeg" | "jpe") {
        if let Ok(thumb) = open_jpeg_thumbnail(path, max_edge) {
            return Ok(thumb);
        }
    }

    let reader = image::ImageReader::open(path).map_err(|err| err.to_string())?;
    let mut decoder = reader
        .with_guessed_format()
        .map_err(|err| err.to_string())?
        .into_decoder()
        .map_err(|err| err.to_string())?;
    let orientation = decoder.orientation().map_err(|err| err.to_string())?;
    let image = image::DynamicImage::from_decoder(decoder).map_err(|err| err.to_string())?;
    let mut thumb = image.thumbnail(max_edge, max_edge);
    thumb.apply_orientation(orientation);
    Ok(thumb)
}

/// JPEG DCT scale during decode, then EXIF orientation on the small frame.
fn open_jpeg_thumbnail(
    path: &Path,
    max_edge: u32,
) -> std::result::Result<image::DynamicImage, String> {
    use std::io::BufReader;

    let file = std::fs::File::open(path).map_err(|err| err.to_string())?;
    let mut decoder = jpeg_decoder::Decoder::new(BufReader::new(file));
    decoder.read_info().map_err(|err| err.to_string())?;
    let info = decoder
        .info()
        .ok_or_else(|| "jpeg missing header info".to_string())?;
    let target = max_edge.min(u32::from(u16::MAX)) as u16;
    let (out_w, out_h) = decoder
        .scale(target, target)
        .map_err(|err| err.to_string())?;
    let pixels = decoder.decode().map_err(|err| err.to_string())?;
    let width = u32::from(out_w);
    let height = u32::from(out_h);

    let rgb = match info.pixel_format {
        jpeg_decoder::PixelFormat::L8 => {
            let gray = image::GrayImage::from_raw(width, height, pixels)
                .ok_or_else(|| "jpeg gray buffer size mismatch".to_string())?;
            image::DynamicImage::ImageLuma8(gray).to_rgb8()
        }
        jpeg_decoder::PixelFormat::RGB24 => image::RgbImage::from_raw(width, height, pixels)
            .ok_or_else(|| "jpeg rgb buffer size mismatch".to_string())?,
        jpeg_decoder::PixelFormat::CMYK32 => {
            return Err("cmyk jpeg thumb path unsupported".to_string());
        }
        other => {
            return Err(format!("unsupported jpeg pixel format: {other:?}"));
        }
    };

    let mut thumb = image::DynamicImage::ImageRgb8(rgb).thumbnail(max_edge, max_edge);
    if let Ok(orientation) = jpeg_orientation(path) {
        thumb.apply_orientation(orientation);
    }
    Ok(thumb)
}

fn jpeg_orientation(path: &Path) -> std::result::Result<image::metadata::Orientation, String> {
    let reader = image::ImageReader::open(path).map_err(|err| err.to_string())?;
    let mut decoder = reader
        .with_guessed_format()
        .map_err(|err| err.to_string())?
        .into_decoder()
        .map_err(|err| err.to_string())?;
    decoder.orientation().map_err(|err| err.to_string())
}

fn fit_within(image: image::DynamicImage, max_edge: u32) -> image::DynamicImage {
    let (width, height) = image.dimensions();
    if width <= max_edge && height <= max_edge {
        return image;
    }
    image.thumbnail(max_edge, max_edge)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageEncoder, Pixel};
    use std::fs::File;
    use std::io::Write;
    use std::time::{Duration, SystemTime};

    fn write_solid(path: &Path, color: [u8; 3], side: u32) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let mut image = image::RgbImage::new(side, side);
        for pixel in image.pixels_mut() {
            *pixel = image::Rgb(color);
        }
        let format = match path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .as_deref()
        {
            Some("png") => image::ImageFormat::Png,
            _ => image::ImageFormat::Jpeg,
        };
        image.save_with_format(path, format).unwrap();
    }

    fn closer_to(path: &Path, color: [u8; 3]) -> bool {
        let image = image::open(path).unwrap().into_rgb8();
        let pixel = image.get_pixel(image.width() / 2, image.height() / 2);
        let distance = |sample: [u8; 3]| {
            let red = pixel[0] as i32 - sample[0] as i32;
            let green = pixel[1] as i32 - sample[1] as i32;
            let blue = pixel[2] as i32 - sample[2] as i32;
            red * red + green * green + blue * blue
        };
        distance(color)
            < distance(if color[0] > color[2] {
                [0, 0, 255]
            } else {
                [255, 0, 0]
            })
    }

    fn webp_files(dir: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        let mut stack = vec![dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&current) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().and_then(|ext| ext.to_str()) == Some("webp") {
                    found.push(path);
                }
            }
        }
        found
    }

    #[tokio::test]
    async fn same_filename_in_different_folders_do_not_share_a_thumbnail() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let red = root.path().join("A").join("IMG_0001.JPG");
        let blue = root.path().join("B").join("IMG_0001.JPG");
        write_solid(&red, [255, 0, 0], 8);
        write_solid(&blue, [0, 0, 255], 8);

        let processor = RayonImageProcessor::new();
        let cache_dir = cache.to_str().unwrap();
        let left = processor.convert_image(&red, cache_dir).await.unwrap();
        let right = processor.convert_image(&blue, cache_dir).await.unwrap();

        assert_ne!(left.thumbnail_path, right.thumbnail_path);
        assert_ne!(
            std::fs::read(&left.thumbnail_path).unwrap(),
            std::fs::read(&right.thumbnail_path).unwrap()
        );
        assert!(closer_to(Path::new(&left.thumbnail_path), [255, 0, 0]));
        assert!(closer_to(Path::new(&right.thumbnail_path), [0, 0, 255]));
        assert_eq!(webp_files(&cache).len(), 2);
    }

    #[tokio::test]
    async fn same_stem_with_different_extensions_do_not_share_a_thumbnail() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let jpeg = root.path().join("card").join("a.jpg");
        let png = root.path().join("card").join("a.png");
        write_solid(&jpeg, [255, 0, 0], 8);
        write_solid(&png, [0, 0, 255], 8);

        let processor = RayonImageProcessor::new();
        let cache_dir = cache.to_str().unwrap();
        let left = processor.convert_image(&jpeg, cache_dir).await.unwrap();
        let right = processor.convert_image(&png, cache_dir).await.unwrap();

        assert_ne!(left.thumbnail_path, right.thumbnail_path);
        assert!(closer_to(Path::new(&left.thumbnail_path), [255, 0, 0]));
        assert!(closer_to(Path::new(&right.thumbnail_path), [0, 0, 255]));
    }

    #[tokio::test]
    async fn replacing_a_file_regenerates_its_thumbnail_and_drops_the_old_one() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let source = root.path().join("shoot").join("IMG_0001.JPG");
        write_solid(&source, [255, 0, 0], 8);

        let processor = RayonImageProcessor::new();
        let cache_dir = cache.to_str().unwrap();
        let first = processor.convert_image(&source, cache_dir).await.unwrap();
        let first_bytes = std::fs::read(&first.thumbnail_path).unwrap();
        assert!(closer_to(Path::new(&first.thumbnail_path), [255, 0, 0]));

        write_solid(&source, [0, 0, 255], 24);
        let mut file = File::options().write(true).open(&source).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(180))
            .unwrap();
        file.flush().unwrap();
        drop(file);

        let before = ThumbnailIdentity::read(&source).unwrap();
        let first_identity = ThumbnailIdentity {
            mtime_secs: first.metadata.modified,
            size: first.metadata.size,
        };
        assert_ne!(
            (first_identity.mtime_secs, first_identity.size),
            (before.mtime_secs, before.size)
        );

        let second = processor.convert_image(&source, cache_dir).await.unwrap();
        assert_ne!(first.thumbnail_path, second.thumbnail_path);
        assert!(!Path::new(&first.thumbnail_path).exists());
        assert_ne!(first_bytes, std::fs::read(&second.thumbnail_path).unwrap());
        assert!(closer_to(Path::new(&second.thumbnail_path), [0, 0, 255]));
        assert_eq!(webp_files(&cache).len(), 1);

        let third = processor.convert_image(&source, cache_dir).await.unwrap();
        assert_eq!(second.thumbnail_path, third.thumbnail_path);
        assert_eq!(webp_files(&cache).len(), 1);
    }

    fn quadrants(width: u32, height: u32) -> image::RgbImage {
        let mut image = image::RgbImage::new(width, height);
        for (x, y, pixel) in image.enumerate_pixels_mut() {
            let left = x < width / 2;
            let top = y < height / 2;
            *pixel = image::Rgb(match (left, top) {
                (true, true) => [255, 0, 0],
                (false, true) => [0, 255, 0],
                (true, false) => [0, 0, 255],
                (false, false) => [255, 255, 255],
            });
        }
        image
    }

    /// The eight EXIF orientation values, in the same order `image` applies them.
    fn orient_like_exif(image: &image::DynamicImage, orientation: u8) -> image::DynamicImage {
        match orientation {
            1 => image.clone(),
            2 => image.fliph(),
            3 => image.rotate180(),
            4 => image.flipv(),
            5 => image.rotate90().fliph(),
            6 => image.rotate90(),
            7 => image.rotate270().fliph(),
            8 => image.rotate270(),
            _ => panic!("orientation {orientation} is not an EXIF value"),
        }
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

        let mut segment = Vec::new();
        segment.extend_from_slice(&[0xFF, 0xE1]);
        let length = (2 + 6 + tiff.len()) as u16;
        segment.extend_from_slice(&length.to_be_bytes());
        segment.extend_from_slice(b"Exif\0\0");
        segment.extend_from_slice(&tiff);
        segment
    }

    fn write_oriented_jpeg(path: &Path, image: &image::RgbImage, orientation: u8) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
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
        assert_eq!(&encoded[..2], &[0xFF, 0xD8]);
        let mut jpeg = Vec::with_capacity(encoded.len() + 40);
        jpeg.extend_from_slice(&[0xFF, 0xD8]);
        jpeg.extend_from_slice(&exif_app1(orientation));
        jpeg.extend_from_slice(&encoded[2..]);
        std::fs::write(path, jpeg).unwrap();
    }

    fn fitted_thumbnail_size(width: u32, height: u32) -> (u32, u32) {
        let ratio = (512.0 / f64::from(width)).min(512.0 / f64::from(height));
        let fitted_width = (f64::from(width) * ratio).round().max(1.0) as u32;
        let fitted_height = (f64::from(height) * ratio).round().max(1.0) as u32;
        (fitted_width, fitted_height)
    }

    fn assert_pixel_is(pixel: image::Rgb<u8>, expected: [u8; 3]) {
        let distance = |sample: [u8; 3]| {
            let red = i32::from(pixel[0]) - i32::from(sample[0]);
            let green = i32::from(pixel[1]) - i32::from(sample[1]);
            let blue = i32::from(pixel[2]) - i32::from(sample[2]);
            red * red + green * green + blue * blue
        };
        for other in [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]] {
            if other == expected {
                continue;
            }
            assert!(
                distance(expected) < distance(other),
                "pixel {pixel:?} is closer to {other:?} than {expected:?}"
            );
        }
    }

    #[test]
    fn exif_orientation_changes_the_decoded_pixel_layout() {
        let root = tempfile::tempdir().unwrap();
        let source = quadrants(64, 32);
        for orientation in 1..=8u8 {
            let path = root.path().join(format!("orient-{orientation}.jpg"));
            write_oriented_jpeg(&path, &source, orientation);

            // image::open keeps sensor order. A thumbnail that used it directly
            // would stay 64x32 for every orientation tag.
            let sensor = image::open(&path).unwrap();
            assert_eq!(sensor.dimensions(), (64, 32));

            let expected = orient_like_exif(&sensor, orientation);
            let actual = open_oriented(&path).unwrap();
            assert_eq!(actual.dimensions(), expected.dimensions());
            assert_eq!(actual.to_rgb8().into_raw(), expected.to_rgb8().into_raw());
        }
    }

    #[tokio::test]
    async fn each_exif_orientation_is_applied_before_the_thumbnail_is_resized() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let source = quadrants(64, 32);
        let visual = image::DynamicImage::ImageRgb8(source.clone());
        let processor = RayonImageProcessor::new();
        let cache_dir = cache.to_str().unwrap();

        for orientation in 1..=8u8 {
            let path = root.path().join(format!("grid-{orientation}.jpg"));
            write_oriented_jpeg(&path, &source, orientation);
            let oriented = orient_like_exif(&visual, orientation);
            let (expected_width, expected_height) =
                fitted_thumbnail_size(oriented.width(), oriented.height());

            let metadata = processor.convert_image(&path, cache_dir).await.unwrap();
            let thumb = image::open(&metadata.thumbnail_path).unwrap().to_rgb8();
            assert_eq!(
                (thumb.width(), thumb.height()),
                (expected_width, expected_height),
                "orientation {orientation}"
            );
            if matches!(orientation, 5..=8) {
                assert!(
                    thumb.height() > thumb.width(),
                    "orientation {orientation} must swap the landscape sensor frame"
                );
            }

            for (x_num, y_num) in [(1u32, 1u32), (3, 1), (1, 3), (3, 3)] {
                let x = thumb.width() * x_num / 4;
                let y = thumb.height() * y_num / 4;
                let source_x = x * oriented.width() / thumb.width();
                let source_y = y * oriented.height() / thumb.height();
                let expected = oriented.get_pixel(source_x, source_y).to_rgb();
                let actual = *thumb.get_pixel(x, y);
                assert_pixel_is(actual, [expected[0], expected[1], expected[2]]);
            }
        }
    }

    #[test]
    fn preview_keeps_small_frames_and_caps_the_long_edge() {
        let small = fit_within(image::DynamicImage::new_rgb8(20, 10), PREVIEW_MAX_EDGE);
        assert_eq!(small.dimensions(), (20, 10));
        let wide = fit_within(image::DynamicImage::new_rgb8(4000, 1000), PREVIEW_MAX_EDGE);
        assert_eq!(wide.dimensions(), (PREVIEW_MAX_EDGE, 512));
    }

    #[tokio::test]
    async fn tiff_preview_is_a_decoded_webp_and_not_the_grid_thumbnail() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let tiff = root.path().join("scan.tiff");
        let mut image = image::RgbImage::new(20, 10);
        for pixel in image.pixels_mut() {
            *pixel = image::Rgb([220, 20, 20]);
        }
        image
            .save_with_format(&tiff, image::ImageFormat::Tiff)
            .unwrap();

        let preview = ensure_decoded_preview(&tiff, &cache).await.unwrap();
        let bytes = std::fs::read(&preview).unwrap();
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");

        let decoded = image::open(&preview).unwrap();
        assert_eq!(
            decoded.dimensions(),
            (20, 10),
            "a viewer preview must not be the upscaled 512px grid thumbnail"
        );
        assert!(closer_to(&preview, [220, 20, 20]));
        assert!(preview.starts_with(cache.join(gallery_core::thumbnail_cache::CACHE_DIR_NAME)));

        let identity = ThumbnailIdentity::read(&tiff).unwrap();
        let thumb = thumbnail_cache::thumbnail_disk_path(&cache, &tiff, identity);
        assert_ne!(preview, thumb);

        let again = ensure_decoded_preview(&tiff, &cache).await.unwrap();
        assert_eq!(preview, again);
        assert_eq!(webp_files(&cache).len(), 1);
    }

    #[tokio::test]
    async fn camera_jpeg_writes_a_decodable_webp_thumb() {
        let source = Path::new("/home/santhosh/Pictures/marriage/100MSDCF/DSC04630.JPG");
        if !source.is_file() {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let processor = RayonImageProcessor::new();
        let meta = processor
            .convert_image(source, cache.to_str().unwrap())
            .await
            .expect("convert_image");
        assert_ne!(meta.thumbnail_path, meta.path);
        let bytes = std::fs::read(&meta.thumbnail_path).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert!(decoded.width() <= 512 && decoded.height() <= 512);
    }

    fn noisy_image(width: u32, height: u32) -> image::DynamicImage {
        let mut img = image::RgbImage::new(width, height);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            // Deterministic high-entropy pattern: worst case for the encoder.
            let r = ((x * 73 + y * 149) % 256) as u8;
            let g = ((x * 131 + y * 57 + 89) % 256) as u8;
            let b = ((x * 37 + y * 211 + 171) % 256) as u8;
            *pixel = image::Rgb([r, g, b]);
        }
        image::DynamicImage::ImageRgb8(img)
    }

    #[test]
    fn lossy_noisy_images_stay_under_the_serve_cap() {
        let root = tempfile::tempdir().unwrap();
        for (edge, quality) in [
            (512u32, thumbnail_cache::THUMB_WEBP_QUALITY),
            (2048u32, thumbnail_cache::PREVIEW_WEBP_QUALITY),
        ] {
            let dest = root.path().join(format!("noisy-{edge}.webp"));
            // Production path: capped writer guarantees the serve cap even
            // for adversarial input via quality ladder + downscale fallback.
            thumbnail_cache::write_webp_capped_atomic(
                &noisy_image(edge, edge),
                &dest,
                quality,
                thumbnail_cache::MAX_THUMB_BYTES,
            )
            .unwrap();
            let bytes = std::fs::read(&dest).unwrap();
            assert_eq!(&bytes[0..4], b"RIFF");
            assert_eq!(&bytes[8..12], b"WEBP");
            assert!(
                bytes.len() < thumbnail_cache::MAX_THUMB_BYTES,
                "{edge}px noisy webp is {} bytes, over the serve cap",
                bytes.len()
            );
            assert!(thumbnail_cache::valid_cached_webp(
                &dest,
                thumbnail_cache::MAX_THUMB_BYTES
            ));
            let decoded = image::load_from_memory(&bytes).unwrap();
            if edge <= 512 {
                // Thumbnails always fit at full size, even for noise.
                assert_eq!(decoded.dimensions(), (edge, edge));
            } else {
                // Adversarial 2048px noise may use the downscale fallback;
                // the cap is the guarantee, full size is best-effort.
                assert!(decoded.width() <= edge && decoded.height() <= edge);
            }
        }
    }

    #[test]
    fn photo_like_gradient_keeps_full_preview_size() {
        // Smooth gradients stand in for real photos, which pass first try.
        let root = tempfile::tempdir().unwrap();
        let mut img = image::RgbImage::new(2048, 1536);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            let v = (((x + y) * 255 / (2048 + 1536)) % 256) as u8;
            *pixel = image::Rgb([v, v.saturating_add(10), v.saturating_add(20)]);
        }
        let dest = root.path().join("gradient.webp");
        thumbnail_cache::write_webp_capped_atomic(
            &image::DynamicImage::ImageRgb8(img),
            &dest,
            thumbnail_cache::PREVIEW_WEBP_QUALITY,
            thumbnail_cache::MAX_THUMB_BYTES,
        )
        .unwrap();
        let bytes = std::fs::read(&dest).unwrap();
        assert!(
            bytes.len() < thumbnail_cache::MAX_THUMB_BYTES,
            "gradient preview is {} bytes",
            bytes.len()
        );
        let decoded = image::load_from_memory(&bytes).unwrap();
        assert_eq!(decoded.dimensions(), (2048, 1536));
    }

    #[test]
    fn valid_cached_webp_rejects_missing_non_webp_and_oversized() {
        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("missing.webp");
        assert!(!thumbnail_cache::valid_cached_webp(
            &missing,
            thumbnail_cache::MAX_THUMB_BYTES
        ));

        let text = root.path().join("note.webp");
        std::fs::write(&text, b"not a webp at all........").unwrap();
        assert!(!thumbnail_cache::valid_cached_webp(
            &text,
            thumbnail_cache::MAX_THUMB_BYTES
        ));

        let big = root.path().join("big.webp");
        let mut data = vec![0u8; thumbnail_cache::MAX_THUMB_BYTES + 1];
        data[0..4].copy_from_slice(b"RIFF");
        data[8..12].copy_from_slice(b"WEBP");
        std::fs::write(&big, &data).unwrap();
        assert!(!thumbnail_cache::valid_cached_webp(
            &big,
            thumbnail_cache::MAX_THUMB_BYTES
        ));
    }

    fn count_markers(dir: &Path) -> usize {
        let mut found = 0;
        let mut stack = vec![dir.to_path_buf()];
        while let Some(current) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&current) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().and_then(|ext| ext.to_str()) == Some("no-preview") {
                    found += 1;
                }
            }
        }
        found
    }

    #[tokio::test]
    async fn corrupt_file_records_marker_and_skips_redecode() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let cache_dir = cache.to_str().unwrap().to_string();
        let source = root.path().join("broken.jpg");
        // Truncated JPEG bytes: valid SOI/APP0 start, garbage body. The
        // decode must surface a real error (never an empty thumbnail), so
        // callers can record `unreadable_reason` for this file.
        std::fs::write(&source, b"\xff\xd8\xff\xe0corrupt-truncated-fixture").unwrap();

        let processor = RayonImageProcessor::new();
        let first = processor
            .convert_image(&source, &cache_dir)
            .await
            .expect_err("a corrupt JPEG must return a decode error, not Ok");
        assert!(
            matches!(first, GalleryError::Image(_)),
            "expected a decode error, got {first:?}"
        );
        assert_eq!(count_markers(&cache), 1, "decode failure records a marker");
        assert_eq!(webp_files(&cache).len(), 0);

        // Second pass hits the marker: same failure, no new decode, no dupes.
        let second = processor
            .convert_image(&source, &cache_dir)
            .await
            .expect_err("the failure marker must keep failing fast");
        assert!(
            format!("{second}").contains("failure marker recorded"),
            "{second}"
        );
        assert_eq!(count_markers(&cache), 1);
        assert_eq!(webp_files(&cache).len(), 0);
    }

    #[tokio::test]
    async fn edited_after_failure_retries_and_cleans_marker() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("cache");
        let cache_dir = cache.to_str().unwrap().to_string();
        let source = root.path().join("flaky.jpg");
        std::fs::write(&source, b"garbage bytes, not an image").unwrap();

        let processor = RayonImageProcessor::new();
        let failed = processor
            .convert_image(&source, &cache_dir)
            .await
            .expect_err("garbage bytes must return a decode error");
        assert!(
            matches!(failed, GalleryError::Image(_)),
            "expected a decode error, got {failed:?}"
        );
        assert_eq!(count_markers(&cache), 1);

        // Replacing the file changes the identity (size), so the next pass
        // must decode instead of trusting the old marker.
        write_solid(&source, [0, 0, 255], 24);
        let mut file = File::options().write(true).open(&source).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(180))
            .unwrap();
        file.flush().unwrap();
        drop(file);

        let fixed = processor.convert_image(&source, &cache_dir).await.unwrap();
        assert!(
            fixed.thumbnail_path.ends_with(".webp"),
            "edited file must decode, got {}",
            fixed.thumbnail_path
        );
        assert!(thumbnail_cache::valid_cached_webp(
            Path::new(&fixed.thumbnail_path),
            thumbnail_cache::MAX_THUMB_BYTES
        ));
        assert!(closer_to(Path::new(&fixed.thumbnail_path), [0, 0, 255]));
        assert_eq!(
            count_markers(&cache),
            0,
            "successful decode must remove the failure marker"
        );
        assert_eq!(webp_files(&cache).len(), 1);
    }

    #[test]
    fn load_oriented_image_applies_exif_orientation() {
        let root = tempfile::tempdir().unwrap();
        let source = quadrants(64, 32);
        let path = root.path().join("rotated.jpg");
        write_oriented_jpeg(&path, &source, 6);

        let loaded = load_oriented_image(&path).unwrap();
        assert_eq!((loaded.width(), loaded.height()), (32, 64));
        let expected = open_oriented(&path).unwrap();
        assert_eq!(loaded.to_rgb8().into_raw(), expected.to_rgb8().into_raw());
    }

    #[test]
    fn load_oriented_image_extracts_and_orients_raw_embedded_jpeg() {
        let root = tempfile::tempdir().unwrap();
        let jpeg = crate::test_fixtures::jpeg_with_shooting_exif(4, 2, 6);
        let mut dng = b"DNG-FIXTURE\0".to_vec();
        dng.extend_from_slice(&[0u8; 24]);
        dng.extend_from_slice(&jpeg);
        let path = root.path().join("IMG_0001.dng");
        std::fs::write(&path, &dng).unwrap();

        let loaded = load_oriented_image(&path).unwrap();
        assert_eq!((loaded.width(), loaded.height()), (2, 4));

        let missing = root.path().join("empty.dng");
        std::fs::write(&missing, b"no embedded preview").unwrap();
        assert!(matches!(
            load_oriented_image(&missing),
            Err(GalleryError::Image(_))
        ));
    }

    #[test]
    fn image_orientation_is_normal_only_for_upright_images() {
        let root = tempfile::tempdir().unwrap();
        let normal_jpeg = root.path().join("normal.jpg");
        write_solid(&normal_jpeg, [10, 20, 30], 8);
        assert!(image_orientation_is_normal(&normal_jpeg));

        let normal_png = root.path().join("normal.png");
        write_solid(&normal_png, [10, 20, 30], 8);
        assert!(image_orientation_is_normal(&normal_png));

        let rotated = root.path().join("rotated.jpg");
        write_oriented_jpeg(&rotated, &quadrants(16, 8), 6);
        assert!(!image_orientation_is_normal(&rotated));

        let missing = root.path().join("missing.jpg");
        assert!(!image_orientation_is_normal(&missing));
    }
}
