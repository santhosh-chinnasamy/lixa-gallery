//! XMP sidecar read / merge / write engine (issue #90, part 1).
//!
//! Pure `std` implementation with no extra crate dependencies. The parser is
//! deliberately small: it understands the handful of XMP properties this app
//! owns (`xmp:Rating`, `xmp:Label`, `xmp:Pick` / `crs:Pick` / `xmpDM:pick`)
//! and performs string-level surgery on an existing packet so every unrelated
//! namespace, keyword, develop setting, and comment is preserved verbatim.

use gallery_core::models::{CullFlag, GalleryError, Result};
use std::{
    ffi::OsString,
    fs,
    io::{self, ErrorKind, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

/// How a photo's sidecar file is named.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SidecarNaming {
    /// `IMG_0001.CR3` -> `IMG_0001.xmp` (Lightroom Classic and Camera Raw).
    #[default]
    Lightroom,
    /// `IMG_0001.CR3` -> `IMG_0001.CR3.xmp` (darktable).
    Darktable,
}

impl SidecarNaming {
    fn other(self) -> Self {
        match self {
            Self::Lightroom => Self::Darktable,
            Self::Darktable => Self::Lightroom,
        }
    }
}

/// Sidecar metadata owned by lixa-gallery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XmpMetadata {
    pub pick: CullFlag,
    /// Star rating in `0..=5`; `None` means no rating written.
    pub rating: Option<u8>,
    /// Colour label, e.g. `Red`, `Yellow`, `Green`, `Blue`, `Purple`.
    pub label: Option<String>,
}

impl Default for XmpMetadata {
    fn default() -> Self {
        Self {
            pick: CullFlag::Unflagged,
            rating: None,
            label: None,
        }
    }
}

/// Path of the sidecar for `photo_path` using the requested naming style.
pub fn sidecar_path_for(photo_path: &Path, naming: SidecarNaming) -> PathBuf {
    match naming {
        SidecarNaming::Lightroom => photo_path.with_extension("xmp"),
        SidecarNaming::Darktable => {
            let mut name = photo_path.file_name().unwrap_or_default().to_os_string();
            name.push(".xmp");
            photo_path.with_file_name(name)
        }
    }
}

fn upper_xmp_extension(path: &Path) -> Option<PathBuf> {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some("xmp") => Some(path.with_extension("XMP")),
        _ => None,
    }
}

/// Find an existing sidecar, trying the preferred naming first and then the
/// other convention. Both `.xmp` and `.XMP` extensions are accepted.
pub fn find_existing_sidecar(photo_path: &Path, preferred: SidecarNaming) -> Option<PathBuf> {
    for naming in [preferred, preferred.other()] {
        let candidate = sidecar_path_for(photo_path, naming);
        if candidate.is_file() {
            return Some(candidate);
        }
        if let Some(upper) = upper_xmp_extension(&candidate) {
            if upper.is_file() {
                return Some(upper);
            }
        }
    }
    None
}

/// Read and parse an existing sidecar, if one exists for `photo_path`.
pub fn read_sidecar(photo_path: &Path, preferred: SidecarNaming) -> Result<Option<XmpMetadata>> {
    match find_existing_sidecar(photo_path, preferred) {
        Some(path) => {
            let xml = fs::read_to_string(&path)?;
            Ok(Some(parse_xmp(&xml)))
        }
        None => Ok(None),
    }
}

fn unescape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find('&') {
        out.push_str(&rest[..idx]);
        let tail = &rest[idx..];
        let Some(end) = tail.find(';') else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => {
                entity[1..].parse::<u32>().ok().and_then(char::from_u32)
            }
            _ => None,
        };
        if let Some(ch) = decoded {
            out.push(ch);
            rest = &tail[end + 1..];
        } else {
            out.push('&');
            rest = &tail[1..];
        }
    }
    out.push_str(rest);
    out
}

fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Find the end of a start tag, ignoring `>` inside quoted attribute values.
/// The returned index is just past the closing `>`.
fn find_tag_end(xml: &str, start: usize) -> Option<usize> {
    let bytes = xml.as_bytes();
    let mut i = start + 1;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b'>' {
                    return Some(i + 1);
                }
            }
        }
        i += 1;
    }
    None
}

struct RawAttr<'a> {
    name: &'a str,
    value: &'a str,
    has_value: bool,
    span_end: usize,
}

fn parse_raw_attributes(interior: &str) -> Vec<RawAttr<'_>> {
    let bytes = interior.as_bytes();
    let mut attrs = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'/' || bytes[i] == b'>' {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let name_end = i;
        if name_end == name_start {
            i += 1;
            continue;
        }
        let name = &interior[name_start..name_end];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = "";
        let mut has_value = false;
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let val_start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                value = &interior[val_start..i];
                has_value = true;
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let val_start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && bytes[i] != b'>'
                    && bytes[i] != b'/'
                {
                    i += 1;
                }
                value = &interior[val_start..i];
                has_value = true;
            }
        }
        attrs.push(RawAttr {
            name,
            value,
            has_value,
            span_end: i,
        });
    }
    attrs
}

fn find_close_tag(xml: &str, tag_name: &str, from: usize) -> Option<(usize, usize)> {
    let needle = format!("</{}", tag_name);
    let mut search = from;
    while let Some(rel) = xml[search..].find(&needle) {
        let start = search + rel;
        let after = start + needle.len();
        if let Some(&b) = xml.as_bytes().get(after) {
            if b.is_ascii_whitespace() || b == b'>' {
                let end = xml[start..].find('>').map(|p| start + p + 1)?;
                return Some((start, end));
            }
        }
        search = start + 1;
    }
    None
}

/// Find the value of a property expressed either as an attribute on any tag
/// or as the text of a simple child element. Returns the XML-unescaped value.
fn find_xmp_value(xml: &str, names: &[&str]) -> Option<String> {
    let bytes = xml.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let rest = &xml[i..];
        if let Some(after) = rest.strip_prefix("<!--") {
            if let Some(end) = after.find("-->") {
                i += 4 + end + 3;
                continue;
            }
            break;
        }
        if let Some(after) = rest.strip_prefix("<![CDATA[") {
            if let Some(end) = after.find("]]>") {
                i += 9 + end + 3;
                continue;
            }
            break;
        }
        if let Some(after) = rest.strip_prefix("<?") {
            if let Some(end) = after.find("?>") {
                i += 2 + end + 2;
                continue;
            }
            break;
        }
        if rest.starts_with("<!") || rest.starts_with("</") {
            if let Some(end) = rest.find('>') {
                i += end + 1;
                continue;
            }
            break;
        }

        let tag_end = find_tag_end(xml, i)?;
        let tag = &xml[i..tag_end];
        let name_end = tag[1..]
            .find(|c: char| c.is_ascii_whitespace() || c == '/' || c == '>')
            .map(|p| p + 1)
            .unwrap_or(tag.len());
        let tag_name = &tag[1..name_end];
        let self_closing = tag.ends_with("/>");
        let close_start = if self_closing {
            tag.len() - 2
        } else {
            tag.len() - 1
        };

        if close_start >= name_end {
            for attr in parse_raw_attributes(&tag[name_end..close_start]) {
                if attr.has_value && names.contains(&attr.name) {
                    return Some(unescape_xml(attr.value));
                }
            }
        }

        if names.contains(&tag_name) {
            if self_closing {
                return Some(String::new());
            }
            if let Some((close_start, _)) = find_close_tag(xml, tag_name, tag_end) {
                return Some(unescape_xml(&xml[tag_end..close_start]));
            }
            return Some(unescape_xml(&xml[tag_end..]));
        }
        i = tag_end;
    }
    None
}

/// Parse the lixa-gallery-owned metadata out of an XMP packet.
pub fn parse_xmp(xml: &str) -> XmpMetadata {
    let mut metadata = XmpMetadata::default();

    if let Some(raw) = find_xmp_value(xml, &["xmp:Rating"]) {
        if let Ok(value) = raw.trim().parse::<i32>() {
            match value {
                -1 => metadata.pick = CullFlag::Rejected,
                0 => metadata.rating = None,
                1..=5 => metadata.rating = Some(value as u8),
                _ => {}
            }
        }
    }

    if let Some(raw) = find_xmp_value(xml, &["xmp:Label"]) {
        let label = raw.trim();
        if !label.is_empty() {
            metadata.label = Some(label.to_string());
        }
    }

    if let Some(raw) = find_xmp_value(xml, &["xmp:Pick", "crs:Pick", "xmpDM:pick"]) {
        if let Ok(value) = raw.trim().parse::<i32>() {
            if value == 1 || value == -1 {
                metadata.pick = CullFlag::from_xmp_pick(value);
            }
        }
    }

    metadata
}

fn owned_attributes(update: &XmpMetadata) -> Vec<(&'static str, String)> {
    let mut attrs = Vec::new();
    if update.pick == CullFlag::Rejected {
        attrs.push(("xmp:Rating", "-1".to_string()));
    } else if let Some(rating) = update.rating.filter(|r| (1..=5).contains(r)) {
        attrs.push(("xmp:Rating", rating.to_string()));
    }
    if let Some(label) = update.label.as_deref().filter(|l| !l.is_empty()) {
        attrs.push(("xmp:Label", label.to_string()));
    }
    match update.pick {
        CullFlag::Picked => attrs.push(("xmp:Pick", "1".to_string())),
        CullFlag::Rejected => attrs.push(("xmp:Pick", "-1".to_string())),
        CullFlag::Unflagged => {}
    }
    attrs
}

const OWNED_NAMES: &[&str] = &[
    "xmp:Rating",
    "xmp:Label",
    "xmp:Pick",
    "crs:Pick",
    "xmpDM:pick",
];

fn render_owned_attributes(attrs: &[(&str, String)]) -> String {
    let mut out = String::new();
    for (name, value) in attrs {
        out.push(' ');
        out.push_str(name);
        out.push_str("=\"");
        out.push_str(&escape_xml(value));
        out.push('"');
    }
    out
}

fn fresh_packet(attrs: &[(&str, String)]) -> String {
    format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
  <rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"{}/>\n\
 </rdf:RDF>\n\
</x:xmpmeta>\n\
<?xpacket end=\"w\"?>\n",
        render_owned_attributes(attrs)
    )
}

fn has_namespace_declaration(xml: &str, prefix: &str) -> bool {
    let pattern = format!("xmlns:{}", prefix);
    let mut search = 0;
    while let Some(rel) = xml[search..].find(&pattern) {
        let idx = search + rel;
        let after = idx + pattern.len();
        let tail = xml[after..].trim_start();
        if tail.starts_with('=') {
            return true;
        }
        search = after;
    }
    false
}

fn find_open_tag(xml: &str, tag_name: &str, from: usize) -> Option<(usize, usize)> {
    let needle = format!("<{}", tag_name);
    let mut search = from;
    while let Some(rel) = xml[search..].find(&needle) {
        let start = search + rel;
        let after = start + needle.len();
        if let Some(&b) = xml.as_bytes().get(after) {
            if b.is_ascii_whitespace() || b == b'/' || b == b'>' {
                let end = find_tag_end(xml, start)?;
                return Some((start, end));
            }
        }
        search = start + 1;
    }
    None
}

fn rewrite_description_start_tag(
    tag: &str,
    owned: &[&str],
    attrs: &[(&str, String)],
    add_xmp_ns: bool,
) -> String {
    let base = "<rdf:Description";
    let self_closing = tag.ends_with("/>");
    let close_start = if self_closing {
        tag.len() - 2
    } else {
        tag.len() - 1
    };
    if !tag.starts_with(base) || close_start < base.len() {
        return tag.to_string();
    }
    let interior = &tag[base.len()..close_start];
    let parsed = parse_raw_attributes(interior);
    let mut out = String::with_capacity(tag.len() + 64);
    out.push_str(base);
    let mut last_end = 0;
    for attr in &parsed {
        if !owned.contains(&attr.name) {
            out.push_str(&interior[last_end..attr.span_end]);
        }
        last_end = attr.span_end;
    }
    if last_end < interior.len() {
        out.push_str(&interior[last_end..]);
    }
    if add_xmp_ns {
        out.push_str(" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"");
    }
    out.push_str(&render_owned_attributes(attrs));
    if self_closing {
        out.push_str("/>");
    } else {
        out.push('>');
    }
    out
}

fn strip_owned_child_elements(body: &str, names: &[&str]) -> String {
    let mut out = body.to_string();
    loop {
        let mut earliest: Option<(usize, &str)> = None;
        for &name in names {
            let needle = format!("<{}", name);
            let mut search = 0;
            while let Some(rel) = out[search..].find(&needle) {
                let start = search + rel;
                let after = start + needle.len();
                if let Some(&b) = out.as_bytes().get(after) {
                    if b.is_ascii_whitespace() || b == b'/' || b == b'>' {
                        if earliest.is_none_or(|(s, _)| start < s) {
                            earliest = Some((start, name));
                        }
                        break;
                    }
                }
                search = start + 1;
            }
        }
        let Some((start, name)) = earliest else {
            break;
        };
        let Some(tag_end) = find_tag_end(&out, start) else {
            break;
        };
        let start_tag = &out[start..tag_end];
        if start_tag.ends_with("/>") {
            out.replace_range(start..tag_end, "");
        } else if let Some((_, close_end)) = find_close_tag(&out, name, tag_end) {
            out.replace_range(start..close_end, "");
        } else {
            out.replace_range(start..tag_end, "");
        }
    }
    out
}

fn description_with_namespaces(attrs: &[(&str, String)]) -> String {
    format!(
        "<rdf:Description rdf:about=\"\" xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\" xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"{}/>",
        render_owned_attributes(attrs)
    )
}

/// Merge `update` into `existing_xml` without disturbing unrelated metadata.
pub fn merge_xmp(existing_xml: Option<&str>, update: &XmpMetadata) -> String {
    let attrs = owned_attributes(update);
    let Some(xml) = existing_xml.filter(|s| !s.trim().is_empty()) else {
        return fresh_packet(&attrs);
    };

    if let Some((open_start, open_end)) = find_open_tag(xml, "rdf:Description", 0) {
        let start_tag = &xml[open_start..open_end];
        let self_closing = start_tag.ends_with("/>");
        let add_xmp_ns = !attrs.is_empty() && !has_namespace_declaration(xml, "xmp");
        let new_start_tag =
            rewrite_description_start_tag(start_tag, OWNED_NAMES, &attrs, add_xmp_ns);
        let mut out = String::with_capacity(xml.len() + 128);
        out.push_str(&xml[..open_start]);
        out.push_str(&new_start_tag);
        if self_closing {
            out.push_str(&xml[open_end..]);
        } else if let Some((close_start, close_end)) =
            find_close_tag(xml, "rdf:Description", open_end)
        {
            out.push_str(&strip_owned_child_elements(
                &xml[open_end..close_start],
                OWNED_NAMES,
            ));
            out.push_str(&xml[close_start..close_end]);
            out.push_str(&xml[close_end..]);
        } else {
            out.push_str(&strip_owned_child_elements(&xml[open_end..], OWNED_NAMES));
        }
        return out;
    }

    let description = description_with_namespaces(&attrs);
    if let Some((open_start, open_end)) = find_open_tag(xml, "rdf:RDF", 0) {
        let start_tag = &xml[open_start..open_end];
        let mut out = String::with_capacity(xml.len() + description.len() + 32);
        out.push_str(&xml[..open_start]);
        if let Some(prefix) = start_tag.strip_suffix("/>") {
            out.push_str(prefix);
            out.push('>');
            out.push_str(&description);
            out.push_str("</rdf:RDF>");
            out.push_str(&xml[open_end..]);
        } else {
            out.push_str(start_tag);
            out.push_str(&description);
            out.push_str(&xml[open_end..]);
        }
        return out;
    }

    if let Some((open_start, open_end)) = find_open_tag(xml, "x:xmpmeta", 0) {
        let mut out = String::with_capacity(xml.len() + description.len() + 128);
        out.push_str(&xml[..open_end]);
        out.push_str("\n <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n  ");
        out.push_str(&description);
        out.push_str("\n </rdf:RDF>\n");
        out.push_str(&xml[open_end..]);
        let _ = open_start;
        return out;
    }

    fresh_packet(&attrs)
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn write_atomic(destination: &Path, contents: &[u8]) -> io::Result<()> {
    let file_name = destination.file_name().ok_or_else(|| {
        io::Error::new(
            ErrorKind::InvalidInput,
            "sidecar destination has no file name",
        )
    })?;
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    for _ in 0..100 {
        let mut temp_name = OsString::from(".");
        temp_name.push(file_name);
        temp_name.push(format!(
            ".{}.{}.tmp",
            std::process::id(),
            TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let temp_path = parent.join(temp_name);
        let mut file = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
        {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        };

        let write_result = (|| -> io::Result<()> {
            file.write_all(contents)?;
            file.flush()?;
            file.sync_all()?;
            drop(file);
            persist_temp(&temp_path, destination)
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&temp_path);
        }
        return write_result;
    }

    Err(io::Error::new(
        ErrorKind::AlreadyExists,
        "could not allocate a temporary sidecar path",
    ))
}

fn persist_temp(temp_path: &Path, destination: &Path) -> io::Result<()> {
    match fs::rename(temp_path, destination) {
        Ok(()) => Ok(()),
        Err(err) => {
            #[cfg(windows)]
            {
                if destination.exists() {
                    fs::remove_file(destination)?;
                    return fs::rename(temp_path, destination);
                }
            }
            Err(err)
        }
    }
}

/// Merge `update` into the existing sidecar (if any) and atomically write it.
///
/// Existing sidecars are located with [`find_existing_sidecar`] so metadata
/// created under either naming convention is preserved. The original photo
/// file is never opened for writing.
pub fn write_sidecar(
    photo_path: &Path,
    naming: SidecarNaming,
    update: &XmpMetadata,
) -> Result<PathBuf> {
    let destination = find_existing_sidecar(photo_path, naming)
        .unwrap_or_else(|| sidecar_path_for(photo_path, naming));
    if destination.file_name().is_none() {
        return Err(GalleryError::InvalidPath(format!(
            "sidecar path has no file name: {}",
            destination.display()
        )));
    }

    let existing = match fs::read_to_string(&destination) {
        Ok(xml) => Some(xml),
        Err(err) if err.kind() == ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let merged = merge_xmp(existing.as_deref(), update);
    write_atomic(&destination, merged.as_bytes())?;
    Ok(destination)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn sample_existing_xml() -> &'static str {
        r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:my="https://example.test/custom/1.0/"
    xmp:Rating="2"
    xmp:Label="Blue">
   <!-- keep this comment -->
   <dc:subject>
    <rdf:Bag>
     <rdf:li>keyword one</rdf:li>
     <rdf:li>keyword two &amp; more</rdf:li>
    </rdf:Bag>
   </dc:subject>
   <crs:Temperature>5200</crs:Temperature>
   <crs:Exposure2012>+0.50</crs:Exposure2012>
   <my:Field>custom value</my:Field>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>"#
    }

    fn count_occurrences(haystack: &str, needle: &str) -> usize {
        haystack.match_indices(needle).count()
    }

    #[test]
    fn sidecar_path_lightroom_vs_darktable() {
        let cr3 = Path::new("/photos/IMG_0001.CR3");
        assert_eq!(
            sidecar_path_for(cr3, SidecarNaming::Lightroom),
            PathBuf::from("/photos/IMG_0001.xmp")
        );
        assert_eq!(
            sidecar_path_for(cr3, SidecarNaming::Darktable),
            PathBuf::from("/photos/IMG_0001.CR3.xmp")
        );

        let jpg = Path::new("/photos/IMG_0002.jpg");
        assert_eq!(
            sidecar_path_for(jpg, SidecarNaming::Lightroom),
            PathBuf::from("/photos/IMG_0002.xmp")
        );
        assert_eq!(
            sidecar_path_for(jpg, SidecarNaming::Darktable),
            PathBuf::from("/photos/IMG_0002.jpg.xmp")
        );

        let no_ext = Path::new("/photos/IMG_0003");
        assert_eq!(
            sidecar_path_for(no_ext, SidecarNaming::Lightroom),
            PathBuf::from("/photos/IMG_0003.xmp")
        );
        assert_eq!(
            sidecar_path_for(no_ext, SidecarNaming::Darktable),
            PathBuf::from("/photos/IMG_0003.xmp")
        );
    }

    #[test]
    fn find_existing_sidecar_prefers_configured_and_falls_back() {
        let dir = tempfile::tempdir().unwrap();
        let photo = dir.path().join("IMG_0001.CR3");
        fs::write(&photo, b"photo").unwrap();
        let lightroom = dir.path().join("IMG_0001.xmp");
        let darktable = dir.path().join("IMG_0001.CR3.xmp");

        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Lightroom),
            None
        );
        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Darktable),
            None
        );

        fs::write(&darktable, "<x/>").unwrap();
        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Lightroom),
            Some(darktable.clone())
        );
        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Darktable),
            Some(darktable.clone())
        );

        fs::write(&lightroom, "<x/>").unwrap();
        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Lightroom),
            Some(lightroom.clone())
        );
        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Darktable),
            Some(darktable.clone())
        );
    }

    #[test]
    fn find_existing_sidecar_handles_uppercase_extension() {
        let dir = tempfile::tempdir().unwrap();
        let photo = dir.path().join("IMG_0002.CR3");
        let upper = dir.path().join("IMG_0002.XMP");
        fs::write(&upper, "<x/>").unwrap();
        assert_eq!(
            find_existing_sidecar(&photo, SidecarNaming::Lightroom),
            Some(upper)
        );

        let photo2 = dir.path().join("IMG_0003.CR3");
        let upper_dt = dir.path().join("IMG_0003.CR3.XMP");
        fs::write(&upper_dt, "<x/>").unwrap();
        assert_eq!(
            find_existing_sidecar(&photo2, SidecarNaming::Darktable),
            Some(upper_dt)
        );
    }

    #[test]
    fn fresh_xmp_creates_standards_packet_and_round_trips() {
        let update = XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(4),
            label: Some("Red".to_string()),
        };
        let xml = merge_xmp(None, &update);
        assert!(xml.contains("<x:xmpmeta"));
        assert!(xml.contains("<rdf:RDF"));
        assert!(xml.contains("<rdf:Description"));
        assert!(xml.contains("xmlns:xmp="));
        assert!(xml.contains("xmlns:crs="));
        assert!(xml.contains("xmlns:rdf="));
        assert!(xml.contains("xmp:Rating=\"4\""));
        assert!(xml.contains("xmp:Label=\"Red\""));
        assert!(xml.contains("xmp:Pick=\"1\""));
        assert_eq!(parse_xmp(&xml), update);

        let rejected = XmpMetadata {
            pick: CullFlag::Rejected,
            rating: None,
            label: None,
        };
        let rejected_xml = merge_xmp(None, &rejected);
        assert!(rejected_xml.contains("xmp:Rating=\"-1\""));
        assert!(rejected_xml.contains("xmp:Pick=\"-1\""));
        assert_eq!(parse_xmp(&rejected_xml), rejected);

        let unflagged = XmpMetadata::default();
        let unflagged_xml = merge_xmp(None, &unflagged);
        assert!(!unflagged_xml.contains("xmp:Rating"));
        assert!(!unflagged_xml.contains("xmp:Label"));
        assert!(!unflagged_xml.contains("xmp:Pick"));
        assert_eq!(parse_xmp(&unflagged_xml), unflagged);

        let blank_existing = merge_xmp(Some("  \n\t "), &update);
        assert_eq!(parse_xmp(&blank_existing), update);
    }

    #[test]
    fn merge_preserves_keywords_develop_settings_and_custom_namespaces() {
        let existing = sample_existing_xml();
        let update = XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(5),
            label: Some("Green".to_string()),
        };
        let merged = merge_xmp(Some(existing), &update);

        for preserved in [
            r#"xmlns:dc="http://purl.org/dc/elements/1.1/""#,
            r#"xmlns:my="https://example.test/custom/1.0/""#,
            "<!-- keep this comment -->",
            "<dc:subject>",
            "<rdf:li>keyword one</rdf:li>",
            "<rdf:li>keyword two &amp; more</rdf:li>",
            "<crs:Temperature>5200</crs:Temperature>",
            "<crs:Exposure2012>+0.50</crs:Exposure2012>",
            "<my:Field>custom value</my:Field>",
        ] {
            assert!(
                merged.contains(preserved),
                "missing preserved text: {preserved}"
            );
        }
        assert!(merged.contains("<?xpacket begin="));
        assert!(merged.contains("<?xpacket end=\"w\"?>"));
        assert!(!merged.contains("xmp:Rating=\"2\""));
        assert!(!merged.contains("xmp:Label=\"Blue\""));
        assert_eq!(count_occurrences(&merged, "xmp:Rating="), 1);
        assert_eq!(count_occurrences(&merged, "xmp:Label="), 1);
        assert_eq!(count_occurrences(&merged, "xmp:Pick="), 1);
        assert_eq!(parse_xmp(&merged), update);
    }

    #[test]
    fn merge_replaces_attribute_and_element_forms_without_duplicates() {
        let attribute_form = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmp:Rating="1" xmp:Label="Blue" xmp:Pick="1">
   <dc:subject><rdf:Bag><rdf:li>attr</rdf:li></rdf:Bag></dc:subject>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
        let cleared = merge_xmp(Some(attribute_form), &XmpMetadata::default());
        assert!(!cleared.contains("xmp:Rating"));
        assert!(!cleared.contains("xmp:Label"));
        assert!(!cleared.contains("xmp:Pick"));
        assert!(cleared.contains("<rdf:li>attr</rdf:li>"));
        assert_eq!(parse_xmp(&cleared), XmpMetadata::default());

        let element_form = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
   <xmp:Rating>2</xmp:Rating>
   <xmp:Label>Blue</xmp:Label>
   <xmp:Pick>-1</xmp:Pick>
   <dc:subject><rdf:Bag><rdf:li>elem</rdf:li></rdf:Bag></dc:subject>
   <crs:Exposure2012>-0.25</crs:Exposure2012>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
        let update = XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(3),
            label: Some("Red".to_string()),
        };
        let merged = merge_xmp(Some(element_form), &update);
        assert!(!merged.contains("<xmp:Rating>"));
        assert!(!merged.contains("<xmp:Label>"));
        assert!(!merged.contains("<xmp:Pick>"));
        assert_eq!(count_occurrences(&merged, "xmp:Rating"), 1);
        assert_eq!(count_occurrences(&merged, "xmp:Label"), 1);
        assert_eq!(count_occurrences(&merged, "xmp:Pick"), 1);
        assert!(merged.contains("<rdf:li>elem</rdf:li>"));
        assert!(merged.contains("<crs:Exposure2012>-0.25</crs:Exposure2012>"));
        assert_eq!(parse_xmp(&merged), update);
    }

    #[test]
    fn merge_removes_alias_pick_elements_and_attributes() {
        let existing = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:xmpDM="http://ns.adobe.com/xmp/1.0/DynamicMedia/"
    crs:Pick="1" xmpDM:pick="1">
   <crs:Temperature>6000</crs:Temperature>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
        let merged = merge_xmp(Some(existing), &XmpMetadata::default());
        assert!(!merged.contains("crs:Pick"));
        assert!(!merged.contains("xmpDM:pick"));
        assert!(merged.contains("<crs:Temperature>6000</crs:Temperature>"));
        assert_eq!(parse_xmp(&merged), XmpMetadata::default());
    }

    #[test]
    fn xml_escaping_and_unescaping_round_trip() {
        let label = r#"A & B < C > "D" 'E'"#;
        let update = XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(2),
            label: Some(label.to_string()),
        };
        let xml = merge_xmp(None, &update);
        assert!(xml.contains("xmp:Label=\"A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;\""));
        assert_eq!(parse_xmp(&xml).label.as_deref(), Some(label));

        let existing = r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/">
  <xmp:Label>Tom &amp; Jerry &lt;3&gt; &quot;ok&quot; &apos;yes&apos;</xmp:Label>
</rdf:Description>"#;
        let parsed = parse_xmp(existing);
        assert_eq!(
            parsed.label.as_deref(),
            Some(r#"Tom & Jerry <3> "ok" 'yes'"#)
        );
    }

    #[test]
    fn reject_clears_cleanly_and_stars_never_become_picked() {
        let existing = r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/"
            xmp:Rating="-1" xmp:Pick="-1" xmp:Label="Yellow"/>"#;
        let merged = merge_xmp(Some(existing), &XmpMetadata::default());
        assert!(!merged.contains("-1"));
        assert!(!merged.contains("xmp:Rating"));
        assert!(!merged.contains("xmp:Pick"));
        assert!(!merged.contains("xmp:Label"));
        assert_eq!(parse_xmp(&merged), XmpMetadata::default());

        let stars_attr = parse_xmp(
            r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="4"/>"#,
        );
        assert_eq!(stars_attr.pick, CullFlag::Unflagged);
        assert_eq!(stars_attr.rating, Some(4));

        let stars_element =
            parse_xmp("<rdf:Description><xmp:Rating> 5 </xmp:Rating></rdf:Description>");
        assert_eq!(stars_element.pick, CullFlag::Unflagged);
        assert_eq!(stars_element.rating, Some(5));

        let zero_rating = parse_xmp(
            r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="0"/>"#,
        );
        assert_eq!(zero_rating.rating, None);

        let rejected_rating = parse_xmp(
            r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="-1"/>"#,
        );
        assert_eq!(rejected_rating.pick, CullFlag::Rejected);
        assert_eq!(rejected_rating.rating, None);

        let picked = parse_xmp(
            r#"<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Pick="1"/>"#,
        );
        assert_eq!(picked.pick, CullFlag::Picked);

        let crs_pick = parse_xmp(
            r#"<rdf:Description xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" crs:Pick="-1"/>"#,
        );
        assert_eq!(crs_pick.pick, CullFlag::Rejected);

        let dm_pick = parse_xmp("<rdf:Description><xmpDM:pick>1</xmpDM:pick></rdf:Description>");
        assert_eq!(dm_pick.pick, CullFlag::Picked);
    }

    #[test]
    fn unsupported_rating_values_are_ignored_and_zero_is_not_written() {
        assert_eq!(
            parse_xmp(r#"<rdf:Description xmp:Rating="9"/>"#).rating,
            None
        );
        assert_eq!(
            parse_xmp(r#"<rdf:Description xmp:Rating="-2"/>"#).pick,
            CullFlag::Unflagged
        );
        let update = XmpMetadata {
            pick: CullFlag::Unflagged,
            rating: Some(0),
            label: None,
        };
        let xml = merge_xmp(None, &update);
        assert!(!xml.contains("xmp:Rating"));
        assert_eq!(parse_xmp(&xml), XmpMetadata::default());
    }

    #[test]
    fn write_sidecar_is_atomic_and_leaves_photo_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let photo = dir.path().join("IMG_0001.CR3");
        let original_photo = b"RAW PHOTO BYTES \x00\x01\x02".to_vec();
        fs::write(&photo, &original_photo).unwrap();

        let update = XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(4),
            label: Some("Red".to_string()),
        };
        let sidecar = write_sidecar(&photo, SidecarNaming::Lightroom, &update).unwrap();
        assert_eq!(sidecar, dir.path().join("IMG_0001.xmp"));
        assert_eq!(fs::read(&photo).unwrap(), original_photo);
        assert_eq!(
            read_sidecar(&photo, SidecarNaming::Lightroom).unwrap(),
            Some(update.clone())
        );

        let entries: BTreeSet<String> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let expected: BTreeSet<String> = ["IMG_0001.CR3", "IMG_0001.xmp"]
            .into_iter()
            .map(str::to_string)
            .collect();
        assert_eq!(entries, expected);

        let second = XmpMetadata {
            pick: CullFlag::Rejected,
            rating: None,
            label: Some("Yellow".to_string()),
        };
        let sidecar2 = write_sidecar(&photo, SidecarNaming::Lightroom, &second).unwrap();
        assert_eq!(sidecar2, sidecar);
        assert_eq!(fs::read(&photo).unwrap(), original_photo);
        assert_eq!(
            read_sidecar(&photo, SidecarNaming::Lightroom).unwrap(),
            Some(second)
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn write_sidecar_darktable_naming_and_preserves_existing_alternate_sidecar() {
        let dir = tempfile::tempdir().unwrap();
        let photo = dir.path().join("IMG_0005.CR3");
        fs::write(&photo, b"photo bytes").unwrap();

        let update = XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(3),
            label: Some("Blue".to_string()),
        };
        let sidecar = write_sidecar(&photo, SidecarNaming::Darktable, &update).unwrap();
        assert_eq!(sidecar, dir.path().join("IMG_0005.CR3.xmp"));
        assert_eq!(
            read_sidecar(&photo, SidecarNaming::Darktable).unwrap(),
            Some(update.clone())
        );

        // Existing Lightroom-named sidecar holds metadata; writing with the
        // Darktable preference must update that file rather than ignore it.
        let photo2 = dir.path().join("IMG_0006.CR3");
        fs::write(&photo2, b"photo bytes").unwrap();
        let existing = dir.path().join("IMG_0006.xmp");
        fs::write(&existing, sample_existing_xml()).unwrap();
        let merged = write_sidecar(&photo2, SidecarNaming::Darktable, &update).unwrap();
        assert_eq!(merged, existing);
        let written = fs::read_to_string(&existing).unwrap();
        assert!(written.contains("<rdf:li>keyword one</rdf:li>"));
        assert!(written.contains("<crs:Exposure2012>+0.50</crs:Exposure2012>"));
        assert!(!dir.path().join("IMG_0006.CR3.xmp").exists());
        assert_eq!(
            read_sidecar(&photo2, SidecarNaming::Lightroom).unwrap(),
            Some(update)
        );

        assert_eq!(
            read_sidecar(&dir.path().join("missing.CR3"), SidecarNaming::Lightroom).unwrap(),
            None
        );
    }
}
