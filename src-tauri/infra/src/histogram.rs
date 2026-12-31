//! Histogram extraction for photos.
//!
//! Reads the cached viewer preview or grid thumbnail when a valid WebP is
//! already on disk; otherwise decodes the source. Analysis is read-only: it
//! never writes cache files, failure markers, or modifies the source.

use crate::thumbnail_cache::{self, ThumbnailIdentity};
use async_trait::async_trait;
use gallery_core::histogram::{
    compute_clipping_mask_rgb, compute_histogram_rgb, ClippingMaskData, HistogramData,
    HistogramProvider,
};
use gallery_core::models::{GalleryError, Result};
use image::{DynamicImage, GenericImageView};
use std::path::Path;

/// Longest edge of the downscaled analysis image.
const ANALYSIS_MAX_EDGE: u32 = 512;

pub struct ImageHistogramProvider;

#[async_trait]
impl HistogramProvider for ImageHistogramProvider {
    async fn compute_histogram(
        &self,
        source: &Path,
        thumbnail_dir: &Path,
    ) -> Result<HistogramData> {
        let source = source.to_path_buf();
        let thumbnail_dir = thumbnail_dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let (rgb, width, height) = load_analysis_rgb(&source, &thumbnail_dir)?;
            Ok(compute_histogram_rgb(&rgb, width, height))
        })
        .await
        .map_err(|err| GalleryError::Unknown(format!("histogram task failed: {err}")))?
    }

    async fn compute_clipping_mask(
        &self,
        source: &Path,
        thumbnail_dir: &Path,
    ) -> Result<ClippingMaskData> {
        let source = source.to_path_buf();
        let thumbnail_dir = thumbnail_dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let (rgb, width, height) = load_analysis_rgb(&source, &thumbnail_dir)?;
            Ok(compute_clipping_mask_rgb(&rgb, width, height))
        })
        .await
        .map_err(|err| GalleryError::Unknown(format!("clipping mask task failed: {err}")))?
    }
}

/// Load and downscale the image used for histogram and clipping analysis.
///
/// Prefers a valid cached preview or thumbnail WebP when present and falls
/// back to decoding the source. Analysis is read-only and never writes cache
/// files or failure markers.
fn load_analysis_rgb(source: &Path, thumbnail_dir: &Path) -> Result<(Vec<u8>, u32, u32)> {
    // Stat first so a missing source fails cleanly before touching the cache.
    let identity = ThumbnailIdentity::read(source).map_err(GalleryError::Io)?;
    let preview = thumbnail_cache::preview_disk_path(thumbnail_dir, source, identity);
    let thumbnail = thumbnail_cache::thumbnail_disk_path(thumbnail_dir, source, identity);

    let image =
        if let Some(cached) = load_cached_webp(&preview).or_else(|| load_cached_webp(&thumbnail)) {
            cached
        } else {
            decode_source(source)?
        };

    let analyzed = downscale_for_analysis(image);
    let rgb = analyzed.to_rgb8();
    let (width, height) = rgb.dimensions();
    Ok((rgb.into_raw(), width, height))
}

/// Load a valid cached WebP, or `None` when absent, malformed, or undecodable.
fn load_cached_webp(path: &Path) -> Option<DynamicImage> {
    if !thumbnail_cache::valid_cached_webp(path, thumbnail_cache::MAX_THUMB_BYTES) {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    match image::load_from_memory_with_format(&bytes, image::ImageFormat::WebP) {
        Ok(image) => Some(image),
        Err(err) => {
            log::warn!(
                "Could not decode cached preview {} for histogram: {err}",
                path.display()
            );
            None
        }
    }
}

fn decode_source(source: &Path) -> Result<DynamicImage> {
    let reader = image::ImageReader::open(source).map_err(GalleryError::Io)?;
    let reader = reader.with_guessed_format().map_err(GalleryError::Io)?;
    reader.decode().map_err(|err| {
        GalleryError::Image(format!(
            "Could not decode {} for histogram: {err}",
            source.display()
        ))
    })
}

/// Histograms are orientation-invariant, so EXIF rotation is not applied.
fn downscale_for_analysis(image: DynamicImage) -> DynamicImage {
    let (width, height) = image.dimensions();
    if width <= ANALYSIS_MAX_EDGE && height <= ANALYSIS_MAX_EDGE {
        image
    } else {
        image.thumbnail(ANALYSIS_MAX_EDGE, ANALYSIS_MAX_EDGE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_fixtures::solid_jpeg;
    use gallery_core::histogram::HistogramProvider;
    use image::{ImageFormat, Rgb, RgbImage};
    use std::path::PathBuf;

    fn solid_rgb(width: u32, height: u32, color: [u8; 3]) -> DynamicImage {
        DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, Rgb(color)))
    }

    fn write_png(path: &Path, width: u32, height: u32, color: [u8; 3]) {
        solid_rgb(width, height, color)
            .save_with_format(path, ImageFormat::Png)
            .unwrap();
    }

    fn write_lossless_webp(path: &Path, width: u32, height: u32, color: [u8; 3]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let rgb = solid_rgb(width, height, color).to_rgb8();
        let encoded = webp::Encoder::from_rgb(rgb.as_raw(), width, height).encode_lossless();
        std::fs::write(path, &*encoded).unwrap();
    }

    fn bin_sum(hist: &[u32]) -> u64 {
        hist.iter().map(|count| u64::from(*count)).sum()
    }

    fn cache_paths(dir: &Path, source: &Path) -> (PathBuf, PathBuf) {
        let identity = ThumbnailIdentity::read(source).unwrap();
        let preview = thumbnail_cache::preview_disk_path(dir, source, identity);
        let thumbnail = thumbnail_cache::thumbnail_disk_path(dir, source, identity);
        (preview, thumbnail)
    }

    #[tokio::test]
    async fn computes_histogram_for_valid_png_and_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let provider = ImageHistogramProvider;

        let png_path = dir.path().join("white.png");
        write_png(&png_path, 4, 3, [255, 255, 255]);
        let png = provider
            .compute_histogram(&png_path, &thumbs)
            .await
            .expect("valid PNG");
        assert_eq!(png.sample_count, 12);
        assert_eq!((png.width, png.height), (4, 3));
        assert_eq!(png.r[255], 12);
        assert_eq!(png.g[255], 12);
        assert_eq!(png.b[255], 12);
        assert_eq!(png.luma[255], 12);
        assert_eq!(png.high_clip_pct, 100.0);
        assert_eq!(png.low_clip_pct, 0.0);

        let jpeg_path = dir.path().join("photo.jpg");
        std::fs::write(&jpeg_path, solid_jpeg(32, 24, [128, 64, 200])).unwrap();
        let jpeg = provider
            .compute_histogram(&jpeg_path, &thumbs)
            .await
            .expect("valid JPEG");
        assert_eq!(jpeg.sample_count, 768);
        assert_eq!((jpeg.width, jpeg.height), (32, 24));
        assert_eq!(bin_sum(&jpeg.r), 768);
        assert_eq!(bin_sum(&jpeg.g), 768);
        assert_eq!(bin_sum(&jpeg.b), 768);
        assert_eq!(bin_sum(&jpeg.luma), 768);
        assert_eq!(jpeg.high_clip_pct, 0.0);
        assert_eq!(jpeg.low_clip_pct, 0.0);
        let (peak_r, _) = jpeg
            .r
            .iter()
            .enumerate()
            .max_by_key(|(_, count)| **count)
            .unwrap();
        assert!((120..=136).contains(&peak_r), "peak red bin {peak_r}");
    }

    #[tokio::test]
    async fn large_images_are_downscaled_without_upscaling_small_ones() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let provider = ImageHistogramProvider;

        let large_path = dir.path().join("large.png");
        write_png(&large_path, 1024, 768, [100, 150, 200]);
        let large = provider
            .compute_histogram(&large_path, &thumbs)
            .await
            .unwrap();
        assert!(large.width <= 512 && large.height <= 512);
        assert_eq!((large.width, large.height), (512, 384));
        assert_eq!(large.sample_count, 512 * 384);
        assert_eq!(large.r[100], 512 * 384);
        assert_eq!(large.g[150], 512 * 384);
        assert_eq!(large.b[200], 512 * 384);

        let small_path = dir.path().join("small.png");
        write_png(&small_path, 3, 2, [10, 20, 30]);
        let small = provider
            .compute_histogram(&small_path, &thumbs)
            .await
            .unwrap();
        assert_eq!((small.width, small.height), (3, 2));
        assert_eq!(small.sample_count, 6);
    }

    #[tokio::test]
    async fn cached_preview_is_preferred_and_avoids_decoding_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let source = dir.path().join("photo.jpg");
        // The source is not a decodable image, so success proves cache reuse.
        std::fs::write(&source, b"not an image").unwrap();
        let (preview, thumbnail) = cache_paths(&thumbs, &source);

        write_lossless_webp(&preview, 4, 4, [255, 0, 0]);
        write_lossless_webp(&thumbnail, 4, 4, [0, 0, 255]);

        let hist = ImageHistogramProvider
            .compute_histogram(&source, &thumbs)
            .await
            .expect("cached preview is used");
        assert_eq!(hist.sample_count, 16);
        assert_eq!(hist.r[255], 16);
        assert_eq!(hist.g[0], 16);
        assert_eq!(hist.b[0], 16);
        assert_eq!(hist.high_clip_pct, 100.0);
        assert_eq!(hist.low_clip_pct, 0.0);
    }

    #[tokio::test]
    async fn cached_thumbnail_is_used_when_no_preview_exists() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let source = dir.path().join("photo.png");
        std::fs::write(&source, b"also not an image").unwrap();
        let (_, thumbnail) = cache_paths(&thumbs, &source);

        write_lossless_webp(&thumbnail, 4, 4, [0, 0, 255]);

        let hist = ImageHistogramProvider
            .compute_histogram(&source, &thumbs)
            .await
            .expect("cached thumbnail is used");
        assert_eq!(hist.sample_count, 16);
        assert_eq!(hist.r[0], 16);
        assert_eq!(hist.g[0], 16);
        assert_eq!(hist.b[255], 16);
        assert_eq!(hist.high_clip_pct, 100.0);
    }

    #[tokio::test]
    async fn corrupted_cache_entry_falls_back_to_source() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let source = dir.path().join("photo.png");
        write_png(&source, 2, 2, [255, 255, 255]);
        let (preview, _) = cache_paths(&thumbs, &source);
        std::fs::create_dir_all(preview.parent().unwrap()).unwrap();
        // Passes the cheap RIFF/WEBP container check but is not decodable.
        std::fs::write(&preview, b"RIFF\x10\x00\x00\x00WEBPgarbage").unwrap();

        let hist = ImageHistogramProvider
            .compute_histogram(&source, &thumbs)
            .await
            .expect("falls back to the source");
        assert_eq!(hist.sample_count, 4);
        assert_eq!(hist.r[255], 4);
        assert_eq!(hist.high_clip_pct, 100.0);
    }

    #[tokio::test]
    async fn missing_and_corrupt_sources_fail_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        std::fs::create_dir_all(&thumbs).unwrap();
        let provider = ImageHistogramProvider;

        let missing = dir.path().join("missing.jpg");
        let err = provider
            .compute_histogram(&missing, &thumbs)
            .await
            .expect_err("missing source must error");
        assert!(matches!(err, GalleryError::Io(_)), "got {err:?}");

        let corrupt = dir.path().join("corrupt.jpg");
        std::fs::write(&corrupt, b"definitely not an image file").unwrap();
        let err = provider
            .compute_histogram(&corrupt, &thumbs)
            .await
            .expect_err("corrupt source must error");
        assert!(matches!(err, GalleryError::Image(_)), "got {err:?}");
    }

    #[tokio::test]
    async fn computes_clipping_mask_for_valid_image() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let source = dir.path().join("mixed.png");
        let mut image = RgbImage::new(4, 1);
        image.put_pixel(0, 0, Rgb([255, 0, 0]));
        image.put_pixel(1, 0, Rgb([0, 0, 0]));
        image.put_pixel(2, 0, Rgb([100, 120, 140]));
        image.put_pixel(3, 0, Rgb([0, 255, 0]));
        DynamicImage::ImageRgb8(image)
            .save_with_format(&source, ImageFormat::Png)
            .unwrap();

        let mask = ImageHistogramProvider
            .compute_clipping_mask(&source, &thumbs)
            .await
            .expect("valid PNG clipping mask");
        assert_eq!((mask.width, mask.height), (4, 1));
        // highlight (1), shadow (2), none (0), highlight (1)
        assert_eq!(mask.mask, vec![1 | (2 << 2) | (1 << 6)]);
        assert!(
            std::fs::read_dir(&thumbs)
                .map(|mut entries| entries.next().is_none())
                .unwrap_or(true),
            "clipping mask analysis must not write cache files"
        );
    }

    #[tokio::test]
    async fn clipping_mask_uses_cached_preview_when_available() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let source = dir.path().join("photo.jpg");
        std::fs::write(&source, b"not an image").unwrap();
        let (preview, _) = cache_paths(&thumbs, &source);
        write_lossless_webp(&preview, 4, 2, [255, 255, 255]);

        let mask = ImageHistogramProvider
            .compute_clipping_mask(&source, &thumbs)
            .await
            .expect("cached preview is used");
        assert_eq!((mask.width, mask.height), (4, 2));
        assert_eq!(mask.mask.len(), 2);
        assert!(mask.mask.iter().all(|byte| *byte == 0x55));
    }

    #[tokio::test]
    async fn provider_is_read_only_and_creates_no_cache_files() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        std::fs::create_dir_all(&thumbs).unwrap();
        let provider = ImageHistogramProvider;

        let valid = dir.path().join("valid.png");
        write_png(&valid, 2, 2, [0, 0, 0]);
        provider.compute_histogram(&valid, &thumbs).await.unwrap();

        let corrupt = dir.path().join("corrupt.jpg");
        std::fs::write(&corrupt, b"not an image").unwrap();
        assert!(provider.compute_histogram(&corrupt, &thumbs).await.is_err());

        let entries: Vec<_> = std::fs::read_dir(&thumbs).unwrap().collect();
        assert!(
            entries.is_empty(),
            "histogram analysis must not write cache files or failure markers"
        );
    }
}
