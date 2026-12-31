//! 64-bit difference hashes (dHash) for near-duplicate photo grouping.
//!
//! Hashes are computed from the cached WebP thumbnail, never the full-size
//! source file, and stored as 16-char lowercase hex text.

use crate::thumbnail_cache::{thumbnail_disk_path, ThumbnailIdentity, MAX_THUMB_BYTES};
use gallery_core::models::{GalleryError, Result};
use gallery_core::phash::ThumbnailHasher;
use std::path::Path;

/// Compute a 64-bit horizontal difference hash (dHash) from an image.
///
/// `resize_exact(9, 8, ...)` is required to produce the 9x8 gradient grid for
/// dHash comparisons; this is not a user-facing preview resize.
pub fn compute_dhash_from_image(img: &image::DynamicImage) -> String {
    let resized = img.resize_exact(9, 8, image::imageops::FilterType::Triangle);
    let luma = resized.to_luma8();
    let mut hash: u64 = 0;
    for y in 0..8 {
        for x in 0..8 {
            let left = luma.get_pixel(x, y)[0];
            let right = luma.get_pixel(x + 1, y)[0];
            if left > right {
                hash |= 1u64 << (63 - (y * 8 + x));
            }
        }
    }
    format!("{hash:016x}")
}

/// Decode a cached thumbnail from disk and compute its dHash.
pub fn compute_dhash_from_path(thumb_path: &Path) -> Result<String> {
    let img = image::open(thumb_path).map_err(|err| {
        GalleryError::Image(format!(
            "Could not decode thumbnail {}: {err}",
            thumb_path.display()
        ))
    })?;
    Ok(compute_dhash_from_image(&img))
}

/// Hasher that looks up the identity-scoped cached WebP thumbnail on disk.
pub struct ThumbnailDHasher;

impl ThumbnailHasher for ThumbnailDHasher {
    fn hash_thumbnail(
        &self,
        source_path: &Path,
        thumb_dir: &Path,
        mtime_secs: u64,
        size: u64,
    ) -> Result<Option<String>> {
        let identity = ThumbnailIdentity { mtime_secs, size };
        let thumb = thumbnail_disk_path(thumb_dir, source_path, identity);
        if !thumb.is_file() {
            return Ok(None);
        }
        let Ok(bytes) = std::fs::read(&thumb) else {
            return Ok(None);
        };
        if bytes.len() > MAX_THUMB_BYTES
            || bytes.len() < 12
            || !bytes.starts_with(b"RIFF")
            || &bytes[8..12] != b"WEBP"
        {
            return Ok(None);
        }
        match image::load_from_memory_with_format(&bytes, image::ImageFormat::WebP) {
            Ok(img) => Ok(Some(compute_dhash_from_image(&img))),
            Err(err) => {
                log::warn!(
                    "Could not decode cached thumbnail {} for hashing: {err}",
                    thumb.display()
                );
                Ok(None)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gallery_core::phash::hamming_distance_hex;
    use image::{DynamicImage, Rgb, RgbImage};

    fn rgb_image(width: u32, height: u32, pixel: impl Fn(u32, u32) -> [u8; 3]) -> DynamicImage {
        let mut img = RgbImage::new(width, height);
        for y in 0..height {
            for x in 0..width {
                img.put_pixel(x, y, Rgb(pixel(x, y)));
            }
        }
        DynamicImage::ImageRgb8(img)
    }

    #[test]
    fn solid_image_hashes_to_zero() {
        let solid = DynamicImage::ImageRgb8(RgbImage::from_pixel(18, 16, Rgb([128, 128, 128])));
        assert_eq!(compute_dhash_from_image(&solid), "0000000000000000");
    }

    #[test]
    fn ramp_direction_sets_all_bits_consistently() {
        let increasing = rgb_image(9, 8, |x, _| {
            let v = (x * 28) as u8;
            [v, v, v]
        });
        let decreasing = rgb_image(9, 8, |x, _| {
            let v = ((8 - x) * 28) as u8;
            [v, v, v]
        });
        assert_eq!(compute_dhash_from_image(&increasing), "0000000000000000");
        assert_eq!(compute_dhash_from_image(&decreasing), "ffffffffffffffff");
    }

    #[test]
    fn slight_brightness_offset_preserves_hash() {
        let base = rgb_image(9, 8, |x, y| {
            let v = (30 + x * 12 + y * 5) as u8;
            [v, v, v]
        });
        let brighter = rgb_image(9, 8, |x, y| {
            let v = (50 + x * 12 + y * 5) as u8;
            [v, v, v]
        });
        let base_hash = compute_dhash_from_image(&base);
        let brighter_hash = compute_dhash_from_image(&brighter);
        assert_eq!(base_hash, brighter_hash);
        assert_eq!(hamming_distance_hex(&base_hash, &brighter_hash), Some(0));
    }

    #[test]
    fn vertically_flipped_asymmetric_gradient_differs_cleanly() {
        let original = rgb_image(9, 8, |x, y| {
            let v = if (x + y) % 2 == 0 { 200 } else { 40 };
            [v, v, v]
        });
        let flipped = rgb_image(9, 8, |x, y| {
            let source_y = 7 - y;
            let v = if (x + source_y) % 2 == 0 { 200 } else { 40 };
            [v, v, v]
        });
        let original_hash = compute_dhash_from_image(&original);
        let flipped_hash = compute_dhash_from_image(&flipped);
        assert_ne!(original_hash, flipped_hash);
        assert_eq!(
            hamming_distance_hex(&original_hash, &flipped_hash),
            Some(64)
        );
    }

    #[test]
    fn thumbnail_hasher_returns_none_when_thumbnail_missing() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("photos").join("IMG_0001.jpg");
        let thumb_dir = temp.path().join("thumbs");
        std::fs::create_dir_all(&thumb_dir).unwrap();

        let result = ThumbnailDHasher
            .hash_thumbnail(&source, &thumb_dir, 100, 200)
            .unwrap();
        assert!(result.is_none());
    }
}
