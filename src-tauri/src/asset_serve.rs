//! Shared file-serving semantics for image bytes.
//!
//! Both transports that can serve gallery media use these rules:
//! - the production `lixa-thumbnail` protocol handler, and
//! - the Vite dev middleware (`vite.config.ts` mirrors this behaviour).
//!
//! Keeping the status codes, MIME types, ETag shape, and Range parsing in one
//! place means dev and release benchmarks see the same response semantics even
//! though the transport differs.

use std::path::{Component, Path, PathBuf};
use tauri::http::{header, HeaderMap, Response, StatusCode};

/// Image extensions the dev asset endpoint and protocol handler may serve.
pub const ALLOWED_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic", "heif", "svg",
];

pub fn is_allowed_image(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ALLOWED_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Reject obviously unsafe path strings before any filesystem access.
///
/// Rejects empty strings, NUL bytes, and `..` segments using either `/` or `\`
/// so a Windows-style traversal cannot sneak through on Unix.
pub fn has_suspicious_path_pattern(raw: &str) -> bool {
    if raw.is_empty() || raw.contains('\0') {
        return true;
    }
    if raw.split(['/', '\\']).any(|segment| segment == "..") {
        return true;
    }
    Path::new(raw)
        .components()
        .any(|component| matches!(component, Component::ParentDir))
}

/// Canonicalize `path` and ensure it remains inside at least one canonical root.
///
/// Component-aware `starts_with` prevents sibling-prefix confusion
/// (`/root-2/a.jpg` is not inside `/root`) and canonicalization resolves
/// symlinks before the check, catching symlink escapes.
pub fn validate_path_in_roots(path: &Path, roots: &[PathBuf]) -> Result<PathBuf, StatusCode> {
    let raw = path.to_string_lossy();
    if !path.is_absolute()
        || path.as_os_str().as_encoded_bytes().contains(&0)
        || has_suspicious_path_pattern(&raw)
    {
        return Err(StatusCode::FORBIDDEN);
    }

    let canonical = match std::fs::canonicalize(path) {
        Ok(canonical) => canonical,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(StatusCode::NOT_FOUND);
        }
        Err(_) => return Err(StatusCode::FORBIDDEN),
    };

    for root in roots {
        let Ok(canonical_root) = std::fs::canonicalize(root) else {
            continue;
        };
        if canonical.starts_with(&canonical_root) {
            return Ok(canonical);
        }
    }
    Err(StatusCode::FORBIDDEN)
}

/// Validate `path` under `roots`, then serve it with the shared HTTP semantics.
pub fn serve_file_in_roots(
    path: &Path,
    roots: &[PathBuf],
    request_headers: &HeaderMap,
) -> Response<Vec<u8>> {
    match validate_path_in_roots(path, roots) {
        Ok(canonical) => serve_file(&canonical, request_headers),
        Err(status) => plain(status),
    }
}

pub fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "avif" => "image/avif",
        "heic" | "heif" => "image/heic",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

/// A single byte range. `None` means the header was absent or unsupported.
pub fn parse_range(header: &str, len: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = header.trim();
    let rest = spec.strip_prefix("bytes=")?;
    // Multi-range requests are not answered; fall back to a full response.
    if rest.contains(',') {
        return None;
    }
    let (start, end) = rest.split_once('-')?;
    let (start, end) = if start.is_empty() {
        // Suffix range: last N bytes.
        let suffix: u64 = end.trim().parse().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        (len.saturating_sub(suffix), len.saturating_sub(1))
    } else {
        let start: u64 = start.trim().parse().ok()?;
        let end: u64 = if end.trim().is_empty() {
            len.saturating_sub(1)
        } else {
            end.trim().parse().ok()?
        };
        (start, end)
    };
    if len == 0 || start >= len || start > end {
        return Some(Err(()));
    }
    Some(Ok((start, end.min(len - 1))))
}

pub fn etag_for(len: u64, modified: Option<std::time::SystemTime>) -> String {
    let stamp = modified
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("\"{len:x}-{stamp:x}\"")
}

fn plain(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .body(Vec::new())
        .expect("static response")
}

/// Serve `path` with ETag revalidation and single-range support.
///
/// Returns 200, 206 (partial), 304 (not modified), 404, or 416. Reads the file
/// once; the body is a `Vec<u8>` because that is the protocol responder type.
pub fn serve_file(path: &Path, request_headers: &HeaderMap) -> Response<Vec<u8>> {
    if !is_allowed_image(path) {
        return plain(StatusCode::FORBIDDEN);
    }
    let data = match std::fs::read(path) {
        Ok(data) => data,
        Err(_) => return plain(StatusCode::NOT_FOUND),
    };
    let modified = std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok());
    let tag = etag_for(data.len() as u64, modified);

    if let Some(inm) = request_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
    {
        if inm.split(',').any(|candidate| candidate.trim() == tag) {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, &tag)
                .header(header::CACHE_CONTROL, "no-cache")
                .body(Vec::new())
                .expect("304 response");
        }
    }

    let range = request_headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_range(value, data.len() as u64));

    match range {
        Some(Ok((start, end))) => {
            let slice = data[start as usize..=end as usize].to_vec();
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime_for(path))
                .header(header::ACCEPT_RANGES, "bytes")
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {start}-{end}/{}", data.len()),
                )
                .header(header::CONTENT_LENGTH, slice.len().to_string())
                .header(header::ETAG, &tag)
                .header(header::CACHE_CONTROL, "no-cache")
                .body(slice)
                .expect("206 response")
        }
        Some(Err(())) => Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{}", data.len()))
            .header(header::ETAG, &tag)
            .body(Vec::new())
            .expect("416 response"),
        None => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime_for(path))
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, data.len().to_string())
            .header(header::ETAG, &tag)
            .header(header::CACHE_CONTROL, "no-cache")
            .body(data)
            .expect("200 response"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::http::HeaderValue;

    fn temp_file(ext: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lixa-asset-serve-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("sample.{ext}"));
        std::fs::write(&path, b"0123456789").unwrap();
        path
    }

    #[test]
    fn rejects_unknown_extensions() {
        assert!(!is_allowed_image(Path::new("/tmp/secret.txt")));
        assert!(!is_allowed_image(Path::new("/tmp/noext")));
        assert!(is_allowed_image(Path::new("/tmp/photo.JPG")));
        assert!(is_allowed_image(Path::new("/tmp/photo.webp")));
    }

    #[test]
    fn maps_mime_types() {
        assert_eq!(mime_for(Path::new("a.JPEG")), "image/jpeg");
        assert_eq!(mime_for(Path::new("a.webp")), "image/webp");
        assert_eq!(mime_for(Path::new("a.CR2")), "application/octet-stream");
    }

    #[test]
    fn parses_ranges() {
        assert_eq!(parse_range("bytes=0-3", 10), Some(Ok((0, 3))));
        assert_eq!(parse_range("bytes=4-", 10), Some(Ok((4, 9))));
        assert_eq!(parse_range("bytes=-3", 10), Some(Ok((7, 9))));
        assert_eq!(parse_range("bytes=0-100", 10), Some(Ok((0, 9))));
        assert_eq!(parse_range("bytes=20-30", 10), Some(Err(())));
        assert_eq!(parse_range("bytes=5-2", 10), Some(Err(())));
        assert_eq!(parse_range("items=0-3", 10), None);
        assert_eq!(parse_range("bytes=0-1,5-6", 10), None);
    }

    #[test]
    fn serves_full_response_with_etag() {
        let path = temp_file("webp");
        let response = serve_file(&path, &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body().len(), 10);
        assert_eq!(
            response.headers().get(header::CONTENT_TYPE).unwrap(),
            HeaderValue::from_static("image/webp")
        );
        assert!(response.headers().get(header::ETAG).is_some());
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn returns_304_for_matching_etag() {
        let path = temp_file("webp");
        let first = serve_file(&path, &HeaderMap::new());
        let tag = first.headers().get(header::ETAG).unwrap().clone();
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, tag);
        let second = serve_file(&path, &headers);
        assert_eq!(second.status(), StatusCode::NOT_MODIFIED);
        assert!(second.body().is_empty());
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn returns_partial_content_for_range() {
        let path = temp_file("webp");
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, HeaderValue::from_static("bytes=2-5"));
        let response = serve_file(&path, &headers);
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.body(), b"2345");
        assert_eq!(
            response.headers().get(header::CONTENT_RANGE).unwrap(),
            HeaderValue::from_static("bytes 2-5/10")
        );
        std::fs::remove_dir_all(path.parent().unwrap()).ok();
    }

    #[test]
    fn missing_file_is_404() {
        let response = serve_file(
            Path::new("/tmp/lixa-does-not-exist.webp"),
            &HeaderMap::new(),
        );
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn suspicious_path_patterns_are_rejected() {
        assert!(has_suspicious_path_pattern(""));
        assert!(has_suspicious_path_pattern("/tmp/a\0b.jpg"));
        assert!(has_suspicious_path_pattern("/tmp/../secret.jpg"));
        assert!(has_suspicious_path_pattern("../secret.jpg"));
        assert!(has_suspicious_path_pattern("/tmp/ok/../secret.jpg"));
        assert!(has_suspicious_path_pattern(r"\tmp\..\secret.jpg"));
        assert!(!has_suspicious_path_pattern("/tmp/photo.jpg"));
        assert!(!has_suspicious_path_pattern("/tmp/file..name.jpg"));
    }

    #[test]
    fn path_validation_allows_normal_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("photo.jpg");
        std::fs::write(&file, b"jpeg-bytes").unwrap();

        let canonical = validate_path_in_roots(&file, std::slice::from_ref(&root)).unwrap();
        assert_eq!(canonical, std::fs::canonicalize(&file).unwrap());
        let response = serve_file_in_roots(&file, &[root], &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"jpeg-bytes");
    }

    #[test]
    fn path_validation_rejects_traversal() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let outside = temp.path().join("secret.jpg");
        std::fs::write(&outside, b"secret").unwrap();
        let traversal = root.join("..").join("secret.jpg");

        assert_eq!(
            validate_path_in_roots(&traversal, &[root]),
            Err(StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn path_validation_rejects_sibling_prefix() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let sibling = temp.path().join("root-2");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let file = sibling.join("secret.jpg");
        std::fs::write(&file, b"secret").unwrap();

        assert_eq!(
            validate_path_in_roots(&file, &[root]),
            Err(StatusCode::FORBIDDEN)
        );
        let response = serve_file_in_roots(&file, &[temp.path().join("root")], &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(unix)]
    #[test]
    fn path_validation_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let secret = outside.join("secret.jpg");
        std::fs::write(&secret, b"secret").unwrap();
        symlink(&outside, root.join("escape")).unwrap();

        let escaped = root.join("escape").join("secret.jpg");
        assert_eq!(
            validate_path_in_roots(&escaped, &[root]),
            Err(StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn path_validation_rejects_nul_and_relative_paths() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();

        assert_eq!(
            validate_path_in_roots(Path::new("/tmp/bad\0.jpg"), std::slice::from_ref(&root)),
            Err(StatusCode::FORBIDDEN)
        );
        assert_eq!(
            validate_path_in_roots(Path::new("relative/photo.jpg"), &[root]),
            Err(StatusCode::FORBIDDEN)
        );
    }

    #[test]
    fn path_validation_returns_404_for_missing_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let missing = root.join("missing.jpg");

        assert_eq!(
            validate_path_in_roots(&missing, &[root]),
            Err(StatusCode::NOT_FOUND)
        );
    }

    #[test]
    fn path_validation_skips_missing_roots() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("photo.png");
        std::fs::write(&file, b"png").unwrap();

        let result =
            validate_path_in_roots(&file, &[temp.path().join("does-not-exist"), root.clone()]);
        assert!(result.is_ok());
    }

    #[test]
    fn path_validation_rejects_non_image_extension() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("secret.txt");
        std::fs::write(&file, b"not an image").unwrap();

        assert!(validate_path_in_roots(&file, std::slice::from_ref(&root)).is_ok());
        let response = serve_file_in_roots(&file, &[root], &HeaderMap::new());
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}
