//! XMP sidecar contracts shared between services, infra, and Tauri IPC.

use crate::models::{CullFlag, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// How a photo's sidecar file is named.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SidecarNaming {
    /// `IMG_0001.CR3` -> `IMG_0001.xmp` (Lightroom Classic and Camera Raw).
    #[default]
    Lightroom,
    /// `IMG_0001.CR3` -> `IMG_0001.CR3.xmp` (darktable).
    Darktable,
}

impl SidecarNaming {
    pub fn other(self) -> Self {
        match self {
            Self::Lightroom => Self::Darktable,
            Self::Darktable => Self::Lightroom,
        }
    }
}

/// Sidecar metadata owned by lixa-gallery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct XmpImportReport {
    pub scanned: u32,
    pub sidecars_found: u32,
    pub updated: u32,
    pub failed: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct XmpExportReport {
    pub scanned: u32,
    pub written: u32,
    pub skipped: u32,
    pub failed: u32,
}

pub trait XmpSidecarStore: Send + Sync {
    fn find_existing(&self, photo_path: &Path, preferred: SidecarNaming) -> Option<PathBuf>;
    fn read(&self, photo_path: &Path, preferred: SidecarNaming) -> Result<Option<XmpMetadata>>;
    fn write(
        &self,
        photo_path: &Path,
        naming: SidecarNaming,
        update: &XmpMetadata,
    ) -> Result<PathBuf>;
}
