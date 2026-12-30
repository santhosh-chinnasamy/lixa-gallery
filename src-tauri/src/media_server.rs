//! Loopback HTTP/1.1 streaming media server.
//!
//! Binds strictly to `127.0.0.1` on an ephemeral port and serves image bytes
//! from allowlisted roots after validating a per-process session token, Host,
//! query path, and Range/ETag semantics. File bytes are streamed in fixed
//! 64 KiB chunks; no response is ever whole-file buffered and no CORS headers
//! are emitted.

use crate::asset_serve;
use percent_encoding::percent_decode_str;
use std::future::Future;
use std::io::SeekFrom;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader,
};
use tokio::net::tcp::OwnedWriteHalf;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Semaphore};

pub const STREAM_CHUNK_BYTES: usize = 64 * 1024;
pub const MAX_REQUEST_LINE_BYTES: usize = 8 * 1024;
pub const MAX_HEADER_BYTES: usize = 16 * 1024;
pub const MAX_REQUESTS_PER_CONN: usize = 64;
pub const MAX_CONCURRENT_CONNS: usize = 64;
pub const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(5);
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(10);

const MAX_HEAD_BYTES: usize = MAX_REQUEST_LINE_BYTES + MAX_HEADER_BYTES;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct MediaServerInfo {
    pub base_url: String,
    pub port: u16,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait MediaGenerator: Send + Sync {
    fn ensure_thumbnail(
        &self,
        original: PathBuf,
        thumb_dir: PathBuf,
    ) -> BoxFuture<'static, Result<PathBuf, String>>;

    fn ensure_preview(
        &self,
        original: PathBuf,
        thumb_dir: PathBuf,
    ) -> BoxFuture<'static, Result<PathBuf, String>>;
}

pub struct MediaServerHandle {
    info: MediaServerInfo,
    shutdown_tx: watch::Sender<bool>,
    accept_task: Option<tokio::task::JoinHandle<()>>,
}

impl MediaServerHandle {
    pub fn info(&self) -> &MediaServerInfo {
        &self.info
    }

    pub fn port(&self) -> u16 {
        self.info.port
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.accept_task.take() {
            let _ = handle.await;
        }
    }
}

impl Drop for MediaServerHandle {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.accept_task.take() {
            handle.abort();
        }
    }
}

/// Compare two byte strings without short-circuiting on content.
///
/// Length is folded into the result while every byte up to the longer length is
/// still visited, so mismatched lengths do not leak an early return either.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let left = a.get(i).copied().unwrap_or_default();
        let right = b.get(i).copied().unwrap_or_default();
        diff |= usize::from(left ^ right);
    }
    diff == 0
}

/// Generate a 32-byte random session token as 64 lowercase hex characters.
pub fn generate_session_token() -> std::io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|err| std::io::Error::other(err.to_string()))?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut token = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        token.push(HEX[(byte >> 4) as usize] as char);
        token.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(token)
}

struct ServerContext {
    token: String,
    port: u16,
    allowed_roots: Arc<RwLock<Vec<PathBuf>>>,
    thumb_dir: PathBuf,
    generator: Arc<dyn MediaGenerator>,
}

pub async fn start(
    allowed_roots: Arc<RwLock<Vec<PathBuf>>>,
    thumb_dir: PathBuf,
    generator: Arc<dyn MediaGenerator>,
) -> std::io::Result<MediaServerHandle> {
    let token = generate_session_token()?;
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await?;
    let port = listener.local_addr()?.port();
    log::info!("Media server listening on 127.0.0.1:{port}");

    let info = MediaServerInfo {
        base_url: format!("http://127.0.0.1:{port}/m/{token}"),
        port,
    };
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS));
    let ctx = Arc::new(ServerContext {
        token,
        port,
        allowed_roots,
        thumb_dir,
        generator,
    });

    let accept_task = tokio::spawn(accept_loop(listener, ctx, semaphore, shutdown_rx));
    Ok(MediaServerHandle {
        info,
        shutdown_tx,
        accept_task: Some(accept_task),
    })
}

async fn accept_loop(
    listener: TcpListener,
    ctx: Arc<ServerContext>,
    semaphore: Arc<Semaphore>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        let permit = tokio::select! {
            _ = shutdown_rx.changed() => break,
            permit = semaphore.clone().acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => break,
            },
        };

        let (stream, _peer) = tokio::select! {
            _ = shutdown_rx.changed() => break,
            accepted = listener.accept() => match accepted {
                Ok(pair) => pair,
                Err(_) => continue,
            },
        };

        let ctx = Arc::clone(&ctx);
        tokio::spawn(async move {
            let _permit = permit;
            handle_connection(stream, ctx).await;
        });
    }
}

async fn handle_connection(stream: TcpStream, ctx: Arc<ServerContext>) {
    let (read_half, mut write_half) = stream.into_split();
    let mut reader = BufReader::new(read_half);

    for request_index in 0..MAX_REQUESTS_PER_CONN {
        let is_last = request_index + 1 == MAX_REQUESTS_PER_CONN;

        // Wait for activity with the idle timeout before consuming a request.
        let has_data = match tokio::time::timeout(IDLE_TIMEOUT, reader.fill_buf()).await {
            Ok(Ok(buf)) => !buf.is_empty(),
            _ => false,
        };
        if !has_data {
            return;
        }

        let raw_head =
            match tokio::time::timeout(HEADER_READ_TIMEOUT, read_request_head(&mut reader)).await {
                Err(_) => return,
                Ok(Err(HeadError::TooLarge)) => {
                    let _ = write_simple_error(
                        &mut write_half,
                        431,
                        "Request Header Fields Too Large",
                        &[],
                        false,
                    )
                    .await;
                    return;
                }
                Ok(Err(HeadError::Malformed)) => {
                    let _ =
                        write_simple_error(&mut write_half, 400, "Bad Request", &[], false).await;
                    return;
                }
                Ok(Err(HeadError::Io)) => return,
                Ok(Ok(head)) => head,
            };

        let request = match parse_request(raw_head, ctx.port, &ctx.token) {
            Ok(request) => request,
            Err(err) => {
                let _ = write_simple_error(
                    &mut write_half,
                    err.status,
                    err.reason,
                    &err.headers,
                    false,
                )
                .await;
                return;
            }
        };

        let keep_alive = request.keep_alive_allowed && !is_last;
        let serve_path = match resolve_serve_path(&ctx, &request).await {
            Ok(path) => path,
            Err(err) => {
                let _ = write_simple_error(
                    &mut write_half,
                    err.status,
                    err.reason,
                    &err.headers,
                    false,
                )
                .await;
                return;
            }
        };

        if serve_resolved(&mut write_half, &request, &serve_path, keep_alive)
            .await
            .is_err()
        {
            // Client disconnects (BrokenPipe/ConnectionReset) end the connection
            // quietly; there is nobody left to read a diagnostic response.
            return;
        }

        if !keep_alive {
            return;
        }
    }
}

// ---------------------------------------------------------------------------
// Request head parsing
// ---------------------------------------------------------------------------

struct RawHead {
    request_line: String,
    headers: Vec<(String, String)>,
}

enum HeadError {
    TooLarge,
    Malformed,
    Io,
}

async fn read_request_head<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<RawHead, HeadError> {
    let mut total = 0usize;
    let request_line =
        read_line_limited(reader, MAX_REQUEST_LINE_BYTES, &mut total, MAX_HEAD_BYTES).await?;
    if request_line.is_empty() {
        return Err(HeadError::Malformed);
    }

    let mut headers = Vec::new();
    loop {
        let line = read_line_limited(reader, MAX_HEADER_BYTES, &mut total, MAX_HEAD_BYTES).await?;
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(HeadError::Malformed);
        };
        if !is_valid_header_name(name) {
            return Err(HeadError::Malformed);
        }
        let value = value.trim();
        if !is_valid_header_value(value) {
            return Err(HeadError::Malformed);
        }
        headers.push((name.to_string(), value.to_string()));
    }

    Ok(RawHead {
        request_line,
        headers,
    })
}

async fn read_line_limited<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    line_limit: usize,
    total: &mut usize,
    max_total: usize,
) -> Result<String, HeadError> {
    let mut line = Vec::new();
    loop {
        let buf = reader.fill_buf().await.map_err(|_| HeadError::Io)?;
        if buf.is_empty() {
            return Err(HeadError::Io);
        }
        let (chunk_len, found_newline) = match buf.iter().position(|&byte| byte == b'\n') {
            Some(pos) => (pos + 1, true),
            None => (buf.len(), false),
        };
        if line.len() + chunk_len > line_limit || *total + chunk_len > max_total {
            return Err(HeadError::TooLarge);
        }
        line.extend_from_slice(&buf[..chunk_len]);
        reader.consume(chunk_len);
        *total += chunk_len;
        if found_newline {
            break;
        }
    }

    if line.last() == Some(&b'\n') {
        line.pop();
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    String::from_utf8(line).map_err(|_| HeadError::Malformed)
}

fn is_valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

fn is_valid_header_value(value: &str) -> bool {
    value
        .chars()
        .all(|ch| ch == '\t' || (ch >= ' ' && ch != '\x7f'))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    Get,
    Head,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    Asset,
    Thumb,
    Preview,
}

struct ParsedRequest {
    method: Method,
    keep_alive_allowed: bool,
    route: Route,
    decoded_path: String,
    if_none_match: Vec<String>,
    range: Option<String>,
}

struct HttpError {
    status: u16,
    reason: &'static str,
    headers: Vec<(&'static str, &'static str)>,
}

impl HttpError {
    fn new(status: u16, reason: &'static str) -> Self {
        Self {
            status,
            reason,
            headers: Vec::new(),
        }
    }

    fn with_header(mut self, name: &'static str, value: &'static str) -> Self {
        self.headers.push((name, value));
        self
    }

    fn from_status(status: tauri::http::StatusCode) -> Self {
        match status.as_u16() {
            403 => Self::new(403, "Forbidden"),
            404 => Self::new(404, "Not Found"),
            other => Self::new(other, "Request Failed"),
        }
    }
}

fn parse_request(
    raw: RawHead,
    port: u16,
    expected_token: &str,
) -> Result<ParsedRequest, HttpError> {
    let mut parts = raw.request_line.split_whitespace();
    let (Some(method), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next())
    else {
        return Err(HttpError::new(400, "Bad Request"));
    };
    if parts.next().is_some() {
        return Err(HttpError::new(400, "Bad Request"));
    }
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err(HttpError::new(400, "Bad Request"));
    }
    let method = match method {
        "GET" => Method::Get,
        "HEAD" => Method::Head,
        _ => {
            return Err(HttpError::new(405, "Method Not Allowed").with_header("Allow", "GET, HEAD"));
        }
    };
    if target.contains('#') {
        return Err(HttpError::new(400, "Bad Request"));
    }

    let mut hosts = Vec::new();
    let mut if_none_match = Vec::new();
    let mut range = None;
    let mut has_transfer_encoding = false;
    let mut has_nonzero_content_length = false;
    let mut connection_close = false;
    let mut connection_keep_alive = false;

    for (name, value) in &raw.headers {
        match name.to_ascii_lowercase().as_str() {
            "host" => hosts.push(value.clone()),
            "transfer-encoding" => has_transfer_encoding = true,
            "content-length" => match value.trim().parse::<u64>() {
                Ok(0) => {}
                Ok(_) => has_nonzero_content_length = true,
                Err(_) => return Err(HttpError::new(400, "Bad Request")),
            },
            "if-none-match" => if_none_match.push(value.clone()),
            "range" => {
                if range.is_none() {
                    range = Some(value.clone());
                }
            }
            "connection" => {
                for token in value.split(',') {
                    let token = token.trim();
                    if token.eq_ignore_ascii_case("close") {
                        connection_close = true;
                    }
                    if token.eq_ignore_ascii_case("keep-alive") {
                        connection_keep_alive = true;
                    }
                }
            }
            _ => {}
        }
    }

    if has_transfer_encoding || has_nonzero_content_length {
        return Err(HttpError::new(400, "Bad Request"));
    }
    if hosts.len() > 1 {
        return Err(HttpError::new(400, "Bad Request"));
    }
    let expected_host = format!("127.0.0.1:{port}");
    match hosts.first() {
        Some(host) => {
            if host != &expected_host {
                return Err(HttpError::new(403, "Forbidden"));
            }
        }
        None => {
            if version == "HTTP/1.1" {
                return Err(HttpError::new(403, "Forbidden"));
            }
        }
    }

    let (path, query) = match target.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (target, None),
    };
    let Some(rest) = path.strip_prefix("/m/") else {
        return Err(HttpError::new(403, "Forbidden"));
    };
    let (token, route_part) = match rest.split_once('/') {
        Some((token, route)) => (token, Some(route)),
        None => (rest, None),
    };
    if !constant_time_eq(token.as_bytes(), expected_token.as_bytes()) {
        return Err(HttpError::new(403, "Forbidden"));
    }
    let route = match route_part {
        Some("asset") => Route::Asset,
        Some("thumb") => Route::Thumb,
        Some("preview") => Route::Preview,
        _ => return Err(HttpError::new(404, "Not Found")),
    };

    let raw_p = extract_p_parameter(query)?;
    let decoded_cow = percent_decode_str(raw_p)
        .decode_utf8()
        .map_err(|_| HttpError::new(400, "Bad Request"))?;
    if asset_serve::has_suspicious_path_pattern(&decoded_cow) {
        return Err(HttpError::new(403, "Forbidden"));
    }
    if !Path::new(decoded_cow.as_ref()).is_absolute() {
        return Err(HttpError::new(403, "Forbidden"));
    }

    let keep_alive_allowed = if version == "HTTP/1.0" {
        connection_keep_alive && !connection_close
    } else {
        !connection_close
    };

    Ok(ParsedRequest {
        method,
        keep_alive_allowed,
        route,
        decoded_path: decoded_cow.into_owned(),
        if_none_match,
        range,
    })
}

fn extract_p_parameter(query: Option<&str>) -> Result<&str, HttpError> {
    let mut found = None;
    if let Some(query) = query {
        for pair in query.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (key, value) = match pair.split_once('=') {
                Some((key, value)) => (key, value),
                None => (pair, ""),
            };
            if key == "p" {
                if found.is_some() || value.is_empty() {
                    return Err(HttpError::new(400, "Bad Request"));
                }
                found = Some(value);
            }
        }
    }
    found.ok_or_else(|| HttpError::new(400, "Bad Request"))
}

// ---------------------------------------------------------------------------
// Routing and path validation
// ---------------------------------------------------------------------------

async fn resolve_serve_path(
    ctx: &ServerContext,
    request: &ParsedRequest,
) -> Result<PathBuf, HttpError> {
    let roots = ctx
        .allowed_roots
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let original_path = PathBuf::from(&request.decoded_path);
    let canonical = asset_serve::validate_path_in_roots(&original_path, &roots)
        .map_err(HttpError::from_status)?;

    match request.route {
        Route::Asset => {
            if !asset_serve::is_allowed_image(&canonical) {
                return Err(HttpError::new(403, "Forbidden"));
            }
            Ok(canonical)
        }
        Route::Thumb | Route::Preview => {
            let identity = infra::thumbnail_cache::ThumbnailIdentity::read(&canonical)
                .map_err(|_| HttpError::new(404, "Not Found"))?;
            let predicted = match request.route {
                Route::Thumb => infra::thumbnail_cache::thumbnail_disk_path(
                    &ctx.thumb_dir,
                    &canonical,
                    identity,
                ),
                Route::Preview => {
                    infra::thumbnail_cache::preview_disk_path(&ctx.thumb_dir, &canonical, identity)
                }
                Route::Asset => unreachable!("asset handled above"),
            };

            let candidate = if predicted.is_file() {
                predicted
            } else {
                let generated = match request.route {
                    Route::Thumb => {
                        ctx.generator
                            .ensure_thumbnail(canonical.clone(), ctx.thumb_dir.clone())
                            .await
                    }
                    Route::Preview => {
                        ctx.generator
                            .ensure_preview(canonical.clone(), ctx.thumb_dir.clone())
                            .await
                    }
                    Route::Asset => unreachable!("asset handled above"),
                };
                generated.map_err(|_| HttpError::new(404, "Not Found"))?
            };

            validate_generated_path(&candidate, &ctx.thumb_dir)
        }
    }
}

fn validate_generated_path(path: &Path, thumb_dir: &Path) -> Result<PathBuf, HttpError> {
    let thumb_roots = [thumb_dir.to_path_buf()];
    let canonical =
        asset_serve::validate_path_in_roots(path, &thumb_roots).map_err(HttpError::from_status)?;
    if !asset_serve::is_allowed_image(&canonical) {
        return Err(HttpError::new(403, "Forbidden"));
    }
    Ok(canonical)
}

// ---------------------------------------------------------------------------
// Response streaming
// ---------------------------------------------------------------------------

async fn serve_resolved(
    writer: &mut OwnedWriteHalf,
    request: &ParsedRequest,
    serve_path: &Path,
    keep_alive: bool,
) -> std::io::Result<()> {
    let mut file = match tokio::fs::File::open(serve_path).await {
        Ok(file) => file,
        Err(_) => return write_simple_error(writer, 404, "Not Found", &[], false).await,
    };
    let meta = match file.metadata().await {
        Ok(meta) if meta.is_file() => meta,
        _ => return write_simple_error(writer, 404, "Not Found", &[], false).await,
    };
    let len = meta.len();
    let tag = asset_serve::etag_for(len, meta.modified().ok());
    let content_type = asset_serve::mime_for(serve_path);
    let connection = if keep_alive { "keep-alive" } else { "close" };

    let etag_matches = request.if_none_match.iter().any(|header| {
        header
            .split(',')
            .any(|candidate| candidate.trim() == tag.as_str())
    });
    if etag_matches {
        let headers = base_headers(content_type, &tag, connection);
        return write_response(writer, "304 Not Modified", &headers).await;
    }

    let range = request
        .range
        .as_deref()
        .and_then(|header| asset_serve::parse_range(header, len));

    match range {
        Some(Err(())) => {
            let mut headers = base_headers(content_type, &tag, connection);
            headers.push(("Content-Range", format!("bytes */{len}")));
            headers.push(("Content-Length", "0".to_string()));
            write_response(writer, "416 Range Not Satisfiable", &headers).await
        }
        Some(Ok((start, end))) => {
            let body_len = end - start + 1;
            let mut headers = base_headers(content_type, &tag, connection);
            headers.push(("Content-Range", format!("bytes {start}-{end}/{len}")));
            headers.push(("Content-Length", body_len.to_string()));
            write_response(writer, "206 Partial Content", &headers).await?;
            if request.method == Method::Head {
                return Ok(());
            }
            stream_body(writer, &mut file, start, body_len).await
        }
        None => {
            let mut headers = base_headers(content_type, &tag, connection);
            headers.push(("Content-Length", len.to_string()));
            write_response(writer, "200 OK", &headers).await?;
            if request.method == Method::Head || len == 0 {
                return Ok(());
            }
            stream_body(writer, &mut file, 0, len).await
        }
    }
}

fn base_headers(content_type: &str, tag: &str, connection: &str) -> Vec<(&'static str, String)> {
    vec![
        ("Content-Type", content_type.to_string()),
        ("Accept-Ranges", "bytes".to_string()),
        ("ETag", tag.to_string()),
        ("Cache-Control", "no-cache".to_string()),
        ("X-Content-Type-Options", "nosniff".to_string()),
        ("Connection", connection.to_string()),
    ]
}

async fn write_response(
    writer: &mut OwnedWriteHalf,
    status: &str,
    headers: &[(&str, String)],
) -> std::io::Result<()> {
    let mut head = String::with_capacity(256);
    head.push_str("HTTP/1.1 ");
    head.push_str(status);
    head.push_str("\r\n");
    for (name, value) in headers {
        head.push_str(name);
        head.push_str(": ");
        head.push_str(value);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    writer.write_all(head.as_bytes()).await
}

async fn write_simple_error(
    writer: &mut OwnedWriteHalf,
    status: u16,
    reason: &str,
    extra_headers: &[(&str, &str)],
    keep_alive: bool,
) -> std::io::Result<()> {
    let mut headers: Vec<(&str, String)> = vec![
        ("Content-Length", "0".to_string()),
        (
            "Connection",
            if keep_alive { "keep-alive" } else { "close" }.to_string(),
        ),
    ];
    for (name, value) in extra_headers {
        headers.push((name, (*value).to_string()));
    }
    let status_line = format!("{status} {reason}");
    write_response(writer, &status_line, &headers).await
}

async fn stream_body(
    writer: &mut OwnedWriteHalf,
    file: &mut tokio::fs::File,
    start: u64,
    count: u64,
) -> std::io::Result<()> {
    if count == 0 {
        return Ok(());
    }
    if start > 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    let mut buf = Box::new([0u8; STREAM_CHUNK_BYTES]);
    let mut remaining = count;
    while remaining > 0 {
        let want = remaining.min(STREAM_CHUNK_BYTES as u64) as usize;
        let read = file.read(&mut buf[..want]).await?;
        if read == 0 {
            break;
        }
        writer.write_all(&buf[..read]).await?;
        remaining -= read as u64;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    struct TestResponse {
        status: u16,
        headers: HashMap<String, String>,
        body: Vec<u8>,
    }

    impl TestResponse {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .get(&name.to_ascii_lowercase())
                .map(String::as_str)
        }
    }

    struct TestClient {
        stream: TcpStream,
        buffer: VecDeque<u8>,
    }

    impl TestClient {
        async fn connect(port: u16) -> Self {
            let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            Self {
                stream,
                buffer: VecDeque::new(),
            }
        }

        async fn send(&mut self, request: &str) {
            self.stream.write_all(request.as_bytes()).await.unwrap();
        }

        async fn read_response(&mut self, expect_body: bool) -> TestResponse {
            let head_end = loop {
                if let Some(pos) = find_subsequence(&self.buffer, b"\r\n\r\n") {
                    break pos;
                }
                let mut chunk = [0u8; 4096];
                let read =
                    tokio::time::timeout(Duration::from_secs(5), self.stream.read(&mut chunk))
                        .await
                        .expect("response timeout")
                        .expect("read response");
                assert!(read > 0, "unexpected EOF before response head");
                self.buffer.extend(&chunk[..read]);
            };

            let head_bytes: Vec<u8> = self.buffer.drain(..head_end + 4).collect();
            let head = String::from_utf8(head_bytes[..head_end].to_vec()).unwrap();
            let mut lines = head.split("\r\n");
            let status_line = lines.next().expect("status line");
            let status = status_line
                .split_whitespace()
                .nth(1)
                .expect("status code")
                .parse::<u16>()
                .unwrap();
            let mut headers = HashMap::new();
            for line in lines {
                let (name, value) = line.split_once(':').expect("header colon");
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }

            let mut body = Vec::new();
            if expect_body {
                let len = headers
                    .get("content-length")
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or(0);
                while body.len() < len {
                    if let Some(byte) = self.buffer.pop_front() {
                        body.push(byte);
                    } else {
                        let mut chunk = [0u8; 4096];
                        let read = tokio::time::timeout(
                            Duration::from_secs(5),
                            self.stream.read(&mut chunk),
                        )
                        .await
                        .expect("body timeout")
                        .expect("read body");
                        assert!(read > 0, "unexpected EOF while reading body");
                        self.buffer.extend(&chunk[..read]);
                    }
                }
            }

            TestResponse {
                status,
                headers,
                body,
            }
        }
    }

    fn find_subsequence(haystack: &VecDeque<u8>, needle: &[u8]) -> Option<usize> {
        if needle.is_empty() || haystack.len() < needle.len() {
            return None;
        }
        let bytes: Vec<u8> = haystack.iter().copied().collect();
        bytes
            .windows(needle.len())
            .position(|window| window == needle)
    }

    #[derive(Clone)]
    enum FakeMode {
        Generate,
        ReturnPath(PathBuf),
        Fail,
    }

    struct FakeGenState {
        calls: Mutex<Vec<(&'static str, PathBuf)>>,
        mode: Mutex<FakeMode>,
    }

    #[derive(Clone)]
    struct FakeGenerator {
        state: Arc<FakeGenState>,
    }

    impl FakeGenerator {
        fn new(mode: FakeMode) -> Self {
            Self {
                state: Arc::new(FakeGenState {
                    calls: Mutex::new(Vec::new()),
                    mode: Mutex::new(mode),
                }),
            }
        }

        fn calls(&self) -> Vec<(&'static str, PathBuf)> {
            self.state.calls.lock().unwrap().clone()
        }

        fn set_mode(&self, mode: FakeMode) {
            *self.state.mode.lock().unwrap() = mode;
        }

        fn generate(
            &self,
            kind: &'static str,
            original: PathBuf,
            thumb_dir: PathBuf,
        ) -> Result<PathBuf, String> {
            self.state
                .calls
                .lock()
                .unwrap()
                .push((kind, original.clone()));
            let mode = self.state.mode.lock().unwrap().clone();
            match mode {
                FakeMode::Fail => Err("generation failed".to_string()),
                FakeMode::ReturnPath(path) => Ok(path),
                FakeMode::Generate => {
                    let identity = infra::thumbnail_cache::ThumbnailIdentity::read(&original)
                        .map_err(|err| err.to_string())?;
                    let target = match kind {
                        "thumbnail" => infra::thumbnail_cache::thumbnail_disk_path(
                            &thumb_dir, &original, identity,
                        ),
                        _ => infra::thumbnail_cache::preview_disk_path(
                            &thumb_dir, &original, identity,
                        ),
                    };
                    if let Some(parent) = target.parent() {
                        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
                    }
                    let payload: &[u8] = if kind == "thumbnail" {
                        b"generated-thumb"
                    } else {
                        b"generated-preview"
                    };
                    std::fs::write(&target, payload).map_err(|err| err.to_string())?;
                    Ok(target)
                }
            }
        }
    }

    impl MediaGenerator for FakeGenerator {
        fn ensure_thumbnail(
            &self,
            original: PathBuf,
            thumb_dir: PathBuf,
        ) -> BoxFuture<'static, Result<PathBuf, String>> {
            let this = self.clone();
            Box::pin(async move { this.generate("thumbnail", original, thumb_dir) })
        }

        fn ensure_preview(
            &self,
            original: PathBuf,
            thumb_dir: PathBuf,
        ) -> BoxFuture<'static, Result<PathBuf, String>> {
            let this = self.clone();
            Box::pin(async move { this.generate("preview", original, thumb_dir) })
        }
    }

    struct Fixture {
        temp: tempfile::TempDir,
        root: PathBuf,
        thumb_dir: PathBuf,
        handle: MediaServerHandle,
        generator: FakeGenerator,
    }

    impl Fixture {
        async fn start(mode: FakeMode, files: &[(&str, &[u8])]) -> Self {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("root");
            let thumb_dir = temp.path().join("thumbs");
            std::fs::create_dir_all(&root).unwrap();
            std::fs::create_dir_all(&thumb_dir).unwrap();
            for (name, contents) in files {
                let path = root.join(name);
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent).unwrap();
                }
                std::fs::write(&path, contents).unwrap();
            }
            let generator = FakeGenerator::new(mode);
            let allowed_roots = Arc::new(RwLock::new(vec![root.clone()]));
            let handle = start(
                allowed_roots,
                thumb_dir.clone(),
                Arc::new(generator.clone()),
            )
            .await
            .unwrap();
            Self {
                temp,
                root,
                thumb_dir,
                handle,
                generator,
            }
        }

        fn port(&self) -> u16 {
            self.handle.port()
        }

        fn token(&self) -> String {
            self.handle
                .info()
                .base_url
                .rsplit('/')
                .next()
                .expect("token segment")
                .to_string()
        }

        fn url(&self, route: &str, query: &str) -> String {
            format!("/m/{}/{route}?{query}", self.token())
        }

        fn request(&self, method: &str, target: &str, extra_headers: &[(&str, &str)]) -> String {
            let mut request = format!(
                "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n",
                self.port()
            );
            for (name, value) in extra_headers {
                request.push_str(&format!("{name}: {value}\r\n"));
            }
            request.push_str("\r\n");
            request
        }

        async fn get(&self, target: &str, headers: &[(&str, &str)]) -> TestResponse {
            let mut client = TestClient::connect(self.port()).await;
            client.send(&self.request("GET", target, headers)).await;
            client.read_response(true).await
        }
    }

    fn encode_path(path: &Path) -> String {
        percent_encoding::utf8_percent_encode(
            &path.to_string_lossy(),
            percent_encoding::NON_ALPHANUMERIC,
        )
        .to_string()
    }

    #[test]
    fn constant_time_eq_compares_lengths_and_bytes() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(!constant_time_eq(b"abcd", b"abc"));
        assert!(constant_time_eq(b"", b""));
        assert!(!constant_time_eq(b"", b"a"));
    }

    #[test]
    fn session_tokens_are_unique_lowercase_hex() {
        let mut tokens = HashSet::new();
        for _ in 0..16 {
            let token = generate_session_token().unwrap();
            assert_eq!(token.len(), 64);
            assert!(token
                .chars()
                .all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch)));
            assert!(tokens.insert(token));
        }
    }

    #[tokio::test]
    async fn serves_asset_with_safe_headers() {
        let fixture = Fixture::start(FakeMode::Generate, &[("photo.jpg", b"0123456789")]).await;
        let path = fixture.root.join("photo.jpg");
        let target = fixture.url("asset", &format!("p={}", encode_path(&path)));

        let response = fixture.get(&target, &[]).await;
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"0123456789");
        assert_eq!(response.header("content-type"), Some("image/jpeg"));
        assert!(response.header("etag").is_some());
        assert_eq!(response.header("x-content-type-options"), Some("nosniff"));
        assert_eq!(response.header("accept-ranges"), Some("bytes"));
        assert_eq!(response.header("cache-control"), Some("no-cache"));
        assert!(response.header("access-control-allow-origin").is_none());
    }

    #[tokio::test]
    async fn head_returns_headers_without_body() {
        let fixture = Fixture::start(FakeMode::Generate, &[("photo.png", b"0123456789")]).await;
        let path = fixture.root.join("photo.png");
        let target = fixture.url("asset", &format!("p={}", encode_path(&path)));

        let mut client = TestClient::connect(fixture.port()).await;
        client.send(&fixture.request("HEAD", &target, &[])).await;
        let response = client.read_response(false).await;
        assert_eq!(response.status, 200);
        assert_eq!(response.header("content-length"), Some("10"));
        assert_eq!(response.header("content-type"), Some("image/png"));
        assert!(response.header("etag").is_some());
        assert!(response.body.is_empty());
    }

    #[tokio::test]
    async fn range_requests_are_exact_and_reject_unsatisfiable() {
        let fixture = Fixture::start(FakeMode::Generate, &[("photo.jpg", b"0123456789")]).await;
        let path = fixture.root.join("photo.jpg");
        let target = fixture.url("asset", &format!("p={}", encode_path(&path)));

        let explicit = fixture.get(&target, &[("Range", "bytes=2-5")]).await;
        assert_eq!(explicit.status, 206);
        assert_eq!(explicit.body, b"2345");
        assert_eq!(explicit.header("content-range"), Some("bytes 2-5/10"));
        assert_eq!(explicit.header("content-length"), Some("4"));

        let open_ended = fixture.get(&target, &[("Range", "bytes=4-")]).await;
        assert_eq!(open_ended.status, 206);
        assert_eq!(open_ended.body, b"456789");
        assert_eq!(open_ended.header("content-range"), Some("bytes 4-9/10"));

        let suffix = fixture.get(&target, &[("Range", "bytes=-3")]).await;
        assert_eq!(suffix.status, 206);
        assert_eq!(suffix.body, b"789");
        assert_eq!(suffix.header("content-range"), Some("bytes 7-9/10"));

        let out_of_bounds = fixture.get(&target, &[("Range", "bytes=20-30")]).await;
        assert_eq!(out_of_bounds.status, 416);
        assert_eq!(out_of_bounds.header("content-range"), Some("bytes */10"));
        assert_eq!(out_of_bounds.header("content-length"), Some("0"));
        assert!(out_of_bounds.header("etag").is_some());
        assert!(out_of_bounds.body.is_empty());

        let zero_suffix = fixture.get(&target, &[("Range", "bytes=-0")]).await;
        assert_eq!(zero_suffix.status, 416);
        assert_eq!(zero_suffix.header("content-range"), Some("bytes */10"));
    }

    #[tokio::test]
    async fn matching_if_none_match_returns_304() {
        let fixture = Fixture::start(FakeMode::Generate, &[("photo.jpg", b"0123456789")]).await;
        let path = fixture.root.join("photo.jpg");
        let target = fixture.url("asset", &format!("p={}", encode_path(&path)));

        let first = fixture.get(&target, &[]).await;
        let etag = first.header("etag").unwrap().to_string();

        let mut client = TestClient::connect(fixture.port()).await;
        client
            .send(&fixture.request("GET", &target, &[("If-None-Match", &etag)]))
            .await;
        let response = client.read_response(false).await;
        assert_eq!(response.status, 304);
        assert!(response.body.is_empty());
        assert_eq!(response.header("etag"), Some(etag.as_str()));
        assert_eq!(response.header("cache-control"), Some("no-cache"));
        assert_eq!(response.header("x-content-type-options"), Some("nosniff"));
        assert!(response.header("connection").is_some());
    }

    #[tokio::test]
    async fn streams_large_file_in_chunks() {
        let data: Vec<u8> = (0..(256 * 1024))
            .map(|index| ((index * 31 + index / 251) % 251) as u8)
            .collect();
        let fixture = Fixture::start(FakeMode::Generate, &[("large.jpg", &data)]).await;
        let path = fixture.root.join("large.jpg");
        let target = fixture.url("asset", &format!("p={}", encode_path(&path)));

        let response = fixture.get(&target, &[]).await;
        assert_eq!(response.status, 200);
        assert_eq!(
            response.header("content-length").unwrap(),
            data.len().to_string()
        );
        assert_eq!(response.body, data);
    }

    #[tokio::test]
    async fn security_rejects_bad_tokens_hosts_methods_and_paths() {
        let fixture = Fixture::start(
            FakeMode::Generate,
            &[("photo.jpg", b"image"), ("secret.txt", b"not an image")],
        )
        .await;
        let photo = fixture.root.join("photo.jpg");
        let encoded = encode_path(&photo);

        // Missing and wrong tokens.
        let wrong_token = fixture.get(&format!("/asset?p={encoded}"), &[]).await;
        assert_eq!(wrong_token.status, 403);
        let wrong_token = fixture
            .get(&format!("/m/deadbeef/asset?p={encoded}"), &[])
            .await;
        assert_eq!(wrong_token.status, 403);
        let route_probe = fixture
            .get(&format!("/m/deadbeef/unknown?p={encoded}"), &[])
            .await;
        assert_eq!(route_probe.status, 403);

        // Host validation.
        let valid_target = fixture.url("asset", &format!("p={encoded}"));
        let mut client = TestClient::connect(fixture.port()).await;
        client
            .send(&format!(
                "GET {valid_target} HTTP/1.1\r\nHost: evil.example\r\n\r\n"
            ))
            .await;
        assert_eq!(client.read_response(true).await.status, 403);

        let mut client = TestClient::connect(fixture.port()).await;
        client
            .send(&format!(
                "GET {valid_target} HTTP/1.1\r\nHost: localhost:{}\r\n\r\n",
                fixture.port()
            ))
            .await;
        assert_eq!(client.read_response(true).await.status, 403);

        let mut client = TestClient::connect(fixture.port()).await;
        client
            .send(&format!("GET {valid_target} HTTP/1.1\r\n\r\n"))
            .await;
        assert_eq!(client.read_response(true).await.status, 403);

        let mut client = TestClient::connect(fixture.port()).await;
        client
            .send(&format!(
                "GET {valid_target} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nHost: 127.0.0.1:{}\r\n\r\n",
                fixture.port(),
                fixture.port()
            ))
            .await;
        assert_eq!(client.read_response(true).await.status, 400);

        // Method.
        let mut client = TestClient::connect(fixture.port()).await;
        client
            .send(&fixture.request("POST", &valid_target, &[]))
            .await;
        let response = client.read_response(true).await;
        assert_eq!(response.status, 405);
        assert_eq!(response.header("allow"), Some("GET, HEAD"));

        // Encoded traversal.
        let traversal = format!(
            "%2F{}%2F..%2Fsecret.jpg",
            fixture.root.to_string_lossy().trim_start_matches('/')
        );
        let response = fixture
            .get(&fixture.url("asset", &format!("p={traversal}")), &[])
            .await;
        assert_eq!(response.status, 403);

        // Double-encoded traversal stays literal and never escapes.
        let double_encoded = format!(
            "%2F{}%2F%252e%252e%2Fsecret.jpg",
            fixture.root.to_string_lossy().trim_start_matches('/')
        );
        let response = fixture
            .get(&fixture.url("asset", &format!("p={double_encoded}")), &[])
            .await;
        assert!(matches!(response.status, 403 | 404));
        assert_ne!(response.body, b"not an image");

        // NUL byte.
        let nul_path = format!(
            "%2F{}%2Fphoto.jpg%00.png",
            fixture.root.to_string_lossy().trim_start_matches('/')
        );
        let response = fixture
            .get(&fixture.url("asset", &format!("p={nul_path}")), &[])
            .await;
        assert_eq!(response.status, 403);

        // Sibling prefix.
        let sibling = fixture.temp.path().join("root-2");
        std::fs::create_dir_all(&sibling).unwrap();
        let sibling_file = sibling.join("secret.jpg");
        std::fs::write(&sibling_file, b"secret").unwrap();
        let response = fixture
            .get(
                &fixture.url("asset", &format!("p={}", encode_path(&sibling_file))),
                &[],
            )
            .await;
        assert_eq!(response.status, 403);

        // Symlink escape.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = fixture.temp.path().join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            let secret = outside.join("secret.jpg");
            std::fs::write(&secret, b"secret").unwrap();
            symlink(&outside, fixture.root.join("escape")).unwrap();
            let escaped = fixture.root.join("escape").join("secret.jpg");
            let response = fixture
                .get(
                    &fixture.url("asset", &format!("p={}", encode_path(&escaped))),
                    &[],
                )
                .await;
            assert_eq!(response.status, 403);
        }

        // Non-image extension.
        let txt = fixture.root.join("secret.txt");
        let response = fixture
            .get(
                &fixture.url("asset", &format!("p={}", encode_path(&txt))),
                &[],
            )
            .await;
        assert_eq!(response.status, 403);

        // Missing image.
        let missing = fixture.root.join("missing.jpg");
        let response = fixture
            .get(
                &fixture.url("asset", &format!("p={}", encode_path(&missing))),
                &[],
            )
            .await;
        assert_eq!(response.status, 404);

        // Unknown route with valid token.
        let response = fixture
            .get(
                &fixture.url("unknown", &format!("p={}", encode_path(&photo))),
                &[],
            )
            .await;
        assert_eq!(response.status, 404);

        // Duplicate/missing query parameter.
        let response = fixture
            .get(
                &fixture.url("asset", &format!("p={encoded}&p={encoded}")),
                &[],
            )
            .await;
        assert_eq!(response.status, 400);
        let response = fixture.get(&fixture.url("asset", "v=1"), &[]).await;
        assert_eq!(response.status, 400);
    }

    #[tokio::test]
    async fn thumb_and_preview_use_generator_and_validate_thumb_dir() {
        let fixture = Fixture::start(
            FakeMode::Generate,
            &[
                ("photo.jpg", b"original-bytes"),
                ("other.jpg", b"other-original"),
            ],
        )
        .await;
        let photo = fixture.root.join("photo.jpg");
        let query = format!("p={}", encode_path(&photo));

        let thumb = fixture.get(&fixture.url("thumb", &query), &[]).await;
        assert_eq!(thumb.status, 200);
        assert_eq!(thumb.body, b"generated-thumb");
        assert_eq!(thumb.header("content-type"), Some("image/webp"));

        let preview = fixture.get(&fixture.url("preview", &query), &[]).await;
        assert_eq!(preview.status, 200);
        assert_eq!(preview.body, b"generated-preview");
        assert_eq!(preview.header("content-type"), Some("image/webp"));

        let calls = fixture.generator.calls();
        assert!(calls
            .iter()
            .any(|(kind, path)| *kind == "thumbnail" && path == &photo));
        assert!(calls
            .iter()
            .any(|(kind, path)| *kind == "preview" && path == &photo));

        // A cache hit should not call the generator again.
        let calls_before = fixture.generator.calls().len();
        let thumb_again = fixture.get(&fixture.url("thumb", &query), &[]).await;
        assert_eq!(thumb_again.status, 200);
        assert_eq!(fixture.generator.calls().len(), calls_before);

        // A generator returning a file outside thumb_dir is rejected.
        let outside = fixture.temp.path().join("outside.webp");
        std::fs::write(&outside, b"outside-webp").unwrap();
        fixture.generator.set_mode(FakeMode::ReturnPath(outside));

        let other = fixture.root.join("other.jpg");
        let other_query = format!("p={}", encode_path(&other));
        let response = fixture.get(&fixture.url("thumb", &other_query), &[]).await;
        assert_eq!(response.status, 403);
        let response = fixture
            .get(&fixture.url("preview", &other_query), &[])
            .await;
        assert_eq!(response.status, 403);

        // A generator failure surfaces as 404.
        fixture.generator.set_mode(FakeMode::Fail);
        let third = fixture.root.join("third.jpg");
        std::fs::write(&third, b"third-original").unwrap();
        let third_query = format!("p={}", encode_path(&third));
        let response = fixture.get(&fixture.url("thumb", &third_query), &[]).await;
        assert_eq!(response.status, 404);
        assert!(fixture.thumb_dir.is_dir());
    }

    #[tokio::test]
    async fn keep_alive_serves_two_requests_on_one_socket() {
        let fixture = Fixture::start(FakeMode::Generate, &[("photo.jpg", b"0123456789")]).await;
        let path = fixture.root.join("photo.jpg");
        let target = fixture.url("asset", &format!("p={}", encode_path(&path)));
        let request = fixture.request("GET", &target, &[]);

        let mut client = TestClient::connect(fixture.port()).await;
        client.send(&request).await;
        let first = client.read_response(true).await;
        assert_eq!(first.status, 200);
        assert_eq!(first.body, b"0123456789");
        assert_eq!(first.header("connection"), Some("keep-alive"));

        client.send(&request).await;
        let second = client.read_response(true).await;
        assert_eq!(second.status, 200);
        assert_eq!(second.body, b"0123456789");
    }
}
