//! RGB + luminance histogram with highlight and shadow clipping percentages.
//!
//! Histograms are computed from a downscaled pixel buffer, so the reported
//! `width`/`height` are the dimensions of the analyzed buffer rather than the
//! original file.

use crate::models::Result;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// Histogram bins and clipping statistics for one image frame.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HistogramData {
    /// Red channel counts, one bin per 8-bit value (`0..=255`).
    pub r: Vec<u32>,
    /// Green channel counts, one bin per 8-bit value (`0..=255`).
    pub g: Vec<u32>,
    /// Blue channel counts, one bin per 8-bit value (`0..=255`).
    pub b: Vec<u32>,
    /// Rec.709 luminance counts (`0.2126*R + 0.7152*G + 0.0722*B`),
    /// rounded and clamped to `0..=255`.
    pub luma: Vec<u32>,
    /// Number of pixels actually sampled.
    pub sample_count: u64,
    /// Percentage (`0.0..=100.0`) of sampled pixels with any channel at 255.
    pub high_clip_pct: f32,
    /// Percentage (`0.0..=100.0`) of sampled pixels with all channels at 0.
    pub low_clip_pct: f32,
    /// Width of the analyzed pixel buffer (downscaled, not the original file
    /// dimensions).
    pub width: u32,
    /// Height of the analyzed pixel buffer (downscaled, not the original file
    /// dimensions).
    pub height: u32,
}

/// Packed clipping value for a pixel with no clipped channel.
pub const CLIP_NONE: u8 = 0;
/// Packed clipping value for a pixel with at least one channel at 255.
pub const CLIP_HIGHLIGHT: u8 = 1;
/// Packed clipping value for a pixel with all channels at 0.
pub const CLIP_SHADOW: u8 = 2;

/// 2-bit-per-pixel clipping mask for a photo frame.
///
/// Pixels are packed four per byte in little-endian bit order: pixel `i`
/// occupies byte `i / 4` at shift `(i % 4) * 2`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClippingMaskData {
    pub width: u32,
    pub height: u32,
    pub mask: Vec<u8>,
}

/// Compute a packed clipping mask from interleaved 8-bit RGB pixels.
///
/// Uses the same clipping rule as [`compute_histogram_rgb`]: a pixel is a
/// highlight if any channel is 255, otherwise a shadow if all channels are 0,
/// otherwise unclipped. Pixels missing from a truncated slice stay unclipped.
pub fn compute_clipping_mask_rgb(rgb: &[u8], width: u32, height: u32) -> ClippingMaskData {
    let declared_pixels = u64::from(width).saturating_mul(u64::from(height));
    let available_pixels = (rgb.len() / 3) as u64;
    let sample_count = declared_pixels.min(available_pixels);
    let mask_len = usize::try_from(declared_pixels.div_ceil(4)).unwrap_or(usize::MAX);
    let mut mask = vec![CLIP_NONE; mask_len];

    let complete_pixels = rgb.as_chunks::<3>().0;
    for (index, pixel) in complete_pixels
        .iter()
        .take(sample_count as usize)
        .enumerate()
    {
        let [rv, gv, bv] = *pixel;
        let value = if rv == 255 || gv == 255 || bv == 255 {
            CLIP_HIGHLIGHT
        } else if rv == 0 && gv == 0 && bv == 0 {
            CLIP_SHADOW
        } else {
            CLIP_NONE
        };
        if value != CLIP_NONE {
            let byte_index = index / 4;
            let shift = (index % 4) * 2;
            mask[byte_index] |= value << shift;
        }
    }

    ClippingMaskData {
        width,
        height,
        mask,
    }
}

/// Encode a clipping mask as an 8-byte header (`width`, `height` as
/// little-endian `u32`) followed by the packed mask bytes.
pub fn encode_clipping_mask_bytes(data: &ClippingMaskData) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(8 + data.mask.len());
    bytes.extend_from_slice(&data.width.to_le_bytes());
    bytes.extend_from_slice(&data.height.to_le_bytes());
    bytes.extend_from_slice(&data.mask);
    bytes
}

/// Compute an RGB + luminance histogram from interleaved 8-bit RGB pixels.
///
/// Empty input yields an all-zero histogram with zero clip percentages and no
/// division by zero. Truncated slices are sampled only up to the last complete
/// RGB triplet that fits within the declared `width * height` pixel count.
pub fn compute_histogram_rgb(rgb: &[u8], width: u32, height: u32) -> HistogramData {
    let mut r = vec![0u32; 256];
    let mut g = vec![0u32; 256];
    let mut b = vec![0u32; 256];
    let mut luma = vec![0u32; 256];

    let declared_pixels = u64::from(width).saturating_mul(u64::from(height));
    let available_pixels = (rgb.len() / 3) as u64;
    let sample_count = declared_pixels.min(available_pixels);

    let mut high_clip = 0u64;
    let mut low_clip = 0u64;

    let complete_pixels = rgb.as_chunks::<3>().0;
    for pixel in complete_pixels.iter().take(sample_count as usize) {
        let [rv, gv, bv] = *pixel;

        r[usize::from(rv)] += 1;
        g[usize::from(gv)] += 1;
        b[usize::from(bv)] += 1;

        let luma_value = 0.2126 * f32::from(rv) + 0.7152 * f32::from(gv) + 0.0722 * f32::from(bv);
        let luma_bin = luma_value.round().clamp(0.0, 255.0) as u8;
        luma[usize::from(luma_bin)] += 1;

        if rv == 255 || gv == 255 || bv == 255 {
            high_clip += 1;
        }
        if rv == 0 && gv == 0 && bv == 0 {
            low_clip += 1;
        }
    }

    HistogramData {
        r,
        g,
        b,
        luma,
        sample_count,
        high_clip_pct: clip_percentage(high_clip, sample_count),
        low_clip_pct: clip_percentage(low_clip, sample_count),
        width,
        height,
    }
}

fn clip_percentage(count: u64, sample_count: u64) -> f32 {
    if sample_count == 0 {
        return 0.0;
    }
    ((count as f64 / sample_count as f64) * 100.0) as f32
}

/// Computes a histogram for a photo on disk, reusing cached preview data when
/// available.
#[async_trait]
pub trait HistogramProvider: Send + Sync {
    async fn compute_histogram(&self, source: &Path, thumbnail_dir: &Path)
        -> Result<HistogramData>;
    async fn compute_clipping_mask(
        &self,
        source: &Path,
        thumbnail_dir: &Path,
    ) -> Result<ClippingMaskData>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bin_sum(hist: &[u32]) -> u64 {
        hist.iter().map(|count| u64::from(*count)).sum()
    }

    fn solid(width: u32, height: u32, pixel: [u8; 3]) -> Vec<u8> {
        let mut rgb = Vec::with_capacity((width * height * 3) as usize);
        for _ in 0..width * height {
            rgb.extend_from_slice(&pixel);
        }
        rgb
    }

    #[test]
    fn empty_input_is_safe_and_zeroed() {
        let hist = compute_histogram_rgb(&[], 0, 0);
        assert_eq!(hist.sample_count, 0);
        assert_eq!(hist.high_clip_pct, 0.0);
        assert_eq!(hist.low_clip_pct, 0.0);
        assert_eq!(hist.width, 0);
        assert_eq!(hist.height, 0);
        assert_eq!(hist.r.len(), 256);
        assert_eq!(hist.g.len(), 256);
        assert_eq!(hist.b.len(), 256);
        assert_eq!(hist.luma.len(), 256);
        assert_eq!(bin_sum(&hist.r), 0);
        assert_eq!(bin_sum(&hist.g), 0);
        assert_eq!(bin_sum(&hist.b), 0);
        assert_eq!(bin_sum(&hist.luma), 0);

        // Declared dimensions with no pixel bytes still cannot divide by zero.
        let declared = compute_histogram_rgb(&[], 4, 3);
        assert_eq!(declared.sample_count, 0);
        assert_eq!(declared.high_clip_pct, 0.0);
        assert_eq!(declared.low_clip_pct, 0.0);
    }

    #[test]
    fn truncated_slice_samples_only_complete_pixels() {
        // Width/height declare 2x2 pixels, but only one pixel plus a stray byte exist.
        let rgb = [10u8, 20, 30, 99];
        let hist = compute_histogram_rgb(&rgb, 2, 2);
        assert_eq!(hist.sample_count, 1);
        assert_eq!(hist.r[10], 1);
        assert_eq!(hist.g[20], 1);
        assert_eq!(hist.b[30], 1);
        assert_eq!(bin_sum(&hist.luma), 1);
    }

    #[test]
    fn solid_black_is_full_low_clip() {
        let rgb = solid(4, 3, [0, 0, 0]);
        let hist = compute_histogram_rgb(&rgb, 4, 3);
        assert_eq!(hist.sample_count, 12);
        assert_eq!(hist.width, 4);
        assert_eq!(hist.height, 3);
        assert_eq!(hist.r[0], 12);
        assert_eq!(hist.g[0], 12);
        assert_eq!(hist.b[0], 12);
        assert_eq!(hist.luma[0], 12);
        assert_eq!(hist.low_clip_pct, 100.0);
        assert_eq!(hist.high_clip_pct, 0.0);
    }

    #[test]
    fn solid_white_is_full_high_clip() {
        let rgb = solid(4, 3, [255, 255, 255]);
        let hist = compute_histogram_rgb(&rgb, 4, 3);
        assert_eq!(hist.sample_count, 12);
        assert_eq!(hist.r[255], 12);
        assert_eq!(hist.g[255], 12);
        assert_eq!(hist.b[255], 12);
        assert_eq!(hist.luma[255], 12);
        assert_eq!(hist.high_clip_pct, 100.0);
        assert_eq!(hist.low_clip_pct, 0.0);
    }

    #[test]
    fn single_channel_highlight_counts_as_high_clip_not_low_clip() {
        let rgb = solid(2, 2, [255, 0, 0]);
        let hist = compute_histogram_rgb(&rgb, 2, 2);
        assert_eq!(hist.sample_count, 4);
        assert_eq!(hist.r[255], 4);
        assert_eq!(hist.g[0], 4);
        assert_eq!(hist.b[0], 4);
        assert_eq!(hist.high_clip_pct, 100.0);
        assert_eq!(hist.low_clip_pct, 0.0);
    }

    #[test]
    fn luma_uses_rec_709_weights() {
        // Pure primaries isolate each weight.
        let red = compute_histogram_rgb(&solid(1, 1, [255, 0, 0]), 1, 1);
        // 0.2126 * 255 = 54.213 -> 54
        assert_eq!(red.luma[54], 1);

        let green = compute_histogram_rgb(&solid(1, 1, [0, 255, 0]), 1, 1);
        // 0.7152 * 255 = 182.376 -> 182
        assert_eq!(green.luma[182], 1);

        let blue = compute_histogram_rgb(&solid(1, 1, [0, 0, 255]), 1, 1);
        // 0.0722 * 255 = 18.411 -> 18
        assert_eq!(blue.luma[18], 1);

        // 0.2126*100 + 0.7152*50 + 0.0722*200 = 71.46 -> 71
        let mixed = compute_histogram_rgb(&[100, 50, 200], 1, 1);
        assert_eq!(mixed.luma[71], 1);
        assert_eq!(bin_sum(&mixed.luma), 1);
    }

    #[test]
    fn multi_pixel_rgb_bins_and_clip_percentages() {
        let mut rgb = Vec::new();
        rgb.extend_from_slice(&[10, 20, 30]);
        rgb.extend_from_slice(&[10, 20, 30]);
        rgb.extend_from_slice(&[255, 255, 255]);
        rgb.extend_from_slice(&[0, 0, 0]);
        rgb.extend_from_slice(&[255, 0, 0]);
        let hist = compute_histogram_rgb(&rgb, 5, 1);

        assert_eq!(hist.sample_count, 5);
        assert_eq!(hist.r[10], 2);
        assert_eq!(hist.r[255], 2);
        assert_eq!(hist.r[0], 1);
        assert_eq!(hist.g[20], 2);
        assert_eq!(hist.g[255], 1);
        assert_eq!(hist.g[0], 2);
        assert_eq!(hist.b[30], 2);
        assert_eq!(hist.b[255], 1);
        assert_eq!(hist.b[0], 2);

        assert_eq!(bin_sum(&hist.r), 5);
        assert_eq!(bin_sum(&hist.g), 5);
        assert_eq!(bin_sum(&hist.b), 5);
        assert_eq!(bin_sum(&hist.luma), 5);

        // White + pure red clip highlights; only black clips shadows.
        assert_eq!(hist.high_clip_pct, 40.0);
        assert_eq!(hist.low_clip_pct, 20.0);
    }

    #[test]
    fn histogram_roundtrips_through_json() {
        let hist = compute_histogram_rgb(&[12, 34, 56], 1, 1);
        let json = serde_json::to_string(&hist).unwrap();
        let back: HistogramData = serde_json::from_str(&json).unwrap();
        assert_eq!(back, hist);
    }

    #[test]
    fn clipping_mask_handles_empty_and_zero_dimensions() {
        let empty = compute_clipping_mask_rgb(&[], 0, 0);
        assert_eq!(empty.width, 0);
        assert_eq!(empty.height, 0);
        assert!(empty.mask.is_empty());

        // Declared dimensions with no pixel bytes stay unclipped.
        let declared = compute_clipping_mask_rgb(&[], 4, 3);
        assert_eq!((declared.width, declared.height), (4, 3));
        assert_eq!(declared.mask, vec![CLIP_NONE; 3]);
    }

    #[test]
    fn clipping_mask_packs_values_across_byte_boundaries() {
        let highlight = [255, 255, 255];
        let single_channel = [0, 255, 0];
        let shadow = [0, 0, 0];
        let mid = [100, 120, 140];
        let pixels = [
            highlight,      // 1
            shadow,         // 2
            mid,            // 0
            single_channel, // 1
            shadow,         // 2
            mid,            // 0
            mid,            // 0
            shadow,         // 2
            highlight,      // 1
            mid,            // 0
        ];
        let mut rgb = Vec::new();
        for pixel in pixels {
            rgb.extend_from_slice(&pixel);
        }

        let data = compute_clipping_mask_rgb(&rgb, 10, 1);
        assert_eq!(data.width, 10);
        assert_eq!(data.height, 1);
        // Pixel 0..3: 1 | 2<<2 | 0<<4 | 1<<6 = 73
        // Pixel 4..7: 2 | 0<<2 | 0<<4 | 2<<6 = 130
        // Pixel 8..9: 1 | 0<<2 = 1
        assert_eq!(data.mask, vec![73, 130, 1]);
    }

    #[test]
    fn clipping_mask_pads_partial_final_byte_with_zeros() {
        let mut rgb = Vec::new();
        for _ in 0..5 {
            rgb.extend_from_slice(&[0, 0, 0]);
        }
        let data = compute_clipping_mask_rgb(&rgb, 5, 1);
        // Four zeros in byte 0 (2 repeated), one shadow in byte 1.
        assert_eq!(data.mask, vec![0xAA, CLIP_SHADOW]);
    }

    #[test]
    fn clipping_mask_highlight_takes_precedence_over_shadow() {
        let data = compute_clipping_mask_rgb(&[255, 0, 0], 1, 1);
        assert_eq!(data.mask, vec![CLIP_HIGHLIGHT]);
        let data = compute_clipping_mask_rgb(&[0, 0, 255], 1, 1);
        assert_eq!(data.mask, vec![CLIP_HIGHLIGHT]);
        let data = compute_clipping_mask_rgb(&[0, 0, 0], 1, 1);
        assert_eq!(data.mask, vec![CLIP_SHADOW]);
    }

    #[test]
    fn clipping_mask_truncated_slice_leaves_missing_pixels_unclipped() {
        let data = compute_clipping_mask_rgb(&[255, 255, 255], 2, 2);
        assert_eq!(data.width, 2);
        assert_eq!(data.height, 2);
        assert_eq!(data.mask, vec![CLIP_HIGHLIGHT]);
    }

    #[test]
    fn clipping_mask_encodes_little_endian_header_and_payload() {
        let data = ClippingMaskData {
            width: 0x0102,
            height: 0x0A0B0C0D,
            mask: vec![0x49, 0x82],
        };
        let encoded = encode_clipping_mask_bytes(&data);
        assert_eq!(
            encoded,
            vec![0x02, 0x01, 0x00, 0x00, 0x0D, 0x0C, 0x0B, 0x0A, 0x49, 0x82]
        );
    }
}
