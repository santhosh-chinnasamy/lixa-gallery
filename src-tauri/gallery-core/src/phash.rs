use crate::models::Result;
use std::path::Path;

/// True when `hex` is exactly 16 ASCII hex digits (a 64-bit hash).
pub fn is_valid_dhash_hex(hex: &str) -> bool {
    hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Hamming distance between two 64-bit hex-encoded hashes, or `None` when
/// either input is not a valid 16-char hex hash.
pub fn hamming_distance_hex(a: &str, b: &str) -> Option<u32> {
    if !is_valid_dhash_hex(a) || !is_valid_dhash_hex(b) {
        return None;
    }
    let x = u64::from_str_radix(a, 16).ok()?;
    let y = u64::from_str_radix(b, 16).ok()?;
    Some((x ^ y).count_ones())
}

pub trait ThumbnailHasher: Send + Sync {
    /// Compute a 16-char lowercase hex 64-bit dHash from the cached thumbnail
    /// corresponding to `source_path` inside `thumb_dir`. Returns `Ok(None)`
    /// when the thumbnail does not exist yet or cannot be decoded.
    fn hash_thumbnail(
        &self,
        source_path: &Path,
        thumb_dir: &Path,
        mtime_secs: u64,
        size: u64,
    ) -> Result<Option<String>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dhash_hex_validation_requires_16_ascii_hex_digits() {
        assert!(is_valid_dhash_hex("0000000000000000"));
        assert!(is_valid_dhash_hex("0123456789abcdef"));
        assert!(is_valid_dhash_hex("ABCDEF0123456789"));
        assert!(!is_valid_dhash_hex(""));
        assert!(!is_valid_dhash_hex("0123456789abcde"));
        assert!(!is_valid_dhash_hex("0123456789abcdef0"));
        assert!(!is_valid_dhash_hex("0123456789abcdeg"));
        assert!(!is_valid_dhash_hex(" 123456789abcde"));
    }

    #[test]
    fn hamming_distance_counts_differing_bits() {
        assert_eq!(
            hamming_distance_hex("0123456789abcdef", "0123456789abcdef"),
            Some(0)
        );
        assert_eq!(
            hamming_distance_hex("0000000000000000", "ffffffffffffffff"),
            Some(64)
        );
        // Bit 63 is beyond JS's 53-bit safe integer range.
        assert_eq!(
            hamming_distance_hex("0000000000000000", "8000000000000000"),
            Some(1)
        );
        assert_eq!(
            hamming_distance_hex("0000000000000000", "8000000000000001"),
            Some(2)
        );
    }

    #[test]
    fn hamming_distance_rejects_invalid_inputs() {
        assert_eq!(hamming_distance_hex("bad", "0000000000000000"), None);
        assert_eq!(
            hamming_distance_hex("0000000000000000", "zzzzzzzzzzzzzzzz"),
            None
        );
    }
}
