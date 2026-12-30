use super::fakes::{FakeFavouriteRepository, FakeFileSystem, FakePhotoMarksRepository};
use crate::xmp_service::XmpService;
use gallery_core::models::{ColorLabel, CullFlag, FileMetadata, PhotoMarks, Result};
use gallery_core::repos::{CullFlagRepository, PhotoMarksRepository};
use gallery_core::xmp::{SidecarNaming, XmpMetadata, XmpSidecarStore};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct FakeXmpStore {
    sidecars: Mutex<HashMap<PathBuf, XmpMetadata>>,
    writes: Mutex<Vec<(PathBuf, SidecarNaming, XmpMetadata)>>,
}

fn sidecar_path(photo_path: &Path, naming: SidecarNaming) -> PathBuf {
    match naming {
        SidecarNaming::Lightroom => photo_path.with_extension("xmp"),
        SidecarNaming::Darktable => {
            let mut name = photo_path.file_name().unwrap_or_default().to_os_string();
            name.push(".xmp");
            photo_path.with_file_name(name)
        }
    }
}

impl FakeXmpStore {
    fn insert(&self, photo_path: &Path, metadata: XmpMetadata) {
        self.sidecars
            .lock()
            .unwrap()
            .insert(photo_path.to_path_buf(), metadata);
    }

    fn get(&self, photo_path: &Path) -> Option<XmpMetadata> {
        self.sidecars.lock().unwrap().get(photo_path).cloned()
    }

    fn writes(&self) -> Vec<(PathBuf, SidecarNaming, XmpMetadata)> {
        self.writes.lock().unwrap().clone()
    }
}

impl XmpSidecarStore for FakeXmpStore {
    fn find_existing(&self, photo_path: &Path, preferred: SidecarNaming) -> Option<PathBuf> {
        if self.sidecars.lock().unwrap().contains_key(photo_path) {
            Some(sidecar_path(photo_path, preferred))
        } else {
            None
        }
    }

    fn read(&self, photo_path: &Path, _preferred: SidecarNaming) -> Result<Option<XmpMetadata>> {
        Ok(self.get(photo_path))
    }

    fn write(
        &self,
        photo_path: &Path,
        naming: SidecarNaming,
        update: &XmpMetadata,
    ) -> Result<PathBuf> {
        self.writes
            .lock()
            .unwrap()
            .push((photo_path.to_path_buf(), naming, update.clone()));
        self.sidecars
            .lock()
            .unwrap()
            .insert(photo_path.to_path_buf(), update.clone());
        Ok(sidecar_path(photo_path, naming))
    }
}

fn file_entry(path: &str) -> (PathBuf, FileMetadata) {
    let path = PathBuf::from(path);
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_string();
    (
        path,
        FileMetadata {
            name,
            modified: 0,
            created: 0,
            size: 100,
        },
    )
}

fn setup(
    files: Vec<&str>,
) -> (
    Arc<FakeXmpStore>,
    Arc<FakeFavouriteRepository>,
    Arc<FakePhotoMarksRepository>,
    Arc<FakeFileSystem>,
    XmpService,
) {
    let store = Arc::new(FakeXmpStore::default());
    let flag_repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(Vec::new()),
    });
    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(files.into_iter().map(file_entry).collect()),
        copied: Mutex::new(Vec::new()),
    });
    let service = XmpService::new(
        store.clone(),
        flag_repo.clone(),
        marks_repo.clone(),
        fs.clone(),
    );
    (store, flag_repo, marks_repo, fs, service)
}

#[tokio::test]
async fn sync_photo_to_xmp_writes_pick_rating_and_title_case_label() {
    let (store, flag_repo, marks_repo, fs, service) = setup(vec!["/photos/IMG_0001.CR3"]);
    let path = "/photos/IMG_0001.CR3";

    flag_repo.set_flag(path, CullFlag::Picked).await.unwrap();
    marks_repo.set_rating(path, 4).await.unwrap();
    marks_repo
        .set_label(path, Some(ColorLabel::Red))
        .await
        .unwrap();

    let written = service
        .sync_photo_to_xmp(path, SidecarNaming::Lightroom)
        .await
        .unwrap();
    assert_eq!(written, "/photos/IMG_0001.xmp");
    assert_eq!(
        store.get(Path::new(path)),
        Some(XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(4),
            label: Some("Red".to_string()),
        })
    );
    let writes = store.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].0, PathBuf::from(path));
    assert_eq!(writes[0].1, SidecarNaming::Lightroom);
    assert!(fs.copied.lock().unwrap().is_empty());
    assert!(fs
        .files
        .lock()
        .unwrap()
        .iter()
        .all(|(p, _)| p == Path::new(path)));
}

#[tokio::test]
async fn sync_photo_to_xmp_preserves_rating_and_label_after_unflag() {
    let (store, flag_repo, marks_repo, _fs, service) = setup(vec!["/photos/IMG_0002.CR3"]);
    let path = "/photos/IMG_0002.CR3";

    flag_repo.set_flag(path, CullFlag::Unflagged).await.unwrap();
    marks_repo.set_rating(path, 3).await.unwrap();
    marks_repo
        .set_label(path, Some(ColorLabel::Blue))
        .await
        .unwrap();

    service
        .sync_photo_to_xmp(path, SidecarNaming::Darktable)
        .await
        .unwrap();
    assert_eq!(
        store.get(Path::new(path)),
        Some(XmpMetadata {
            pick: CullFlag::Unflagged,
            rating: Some(3),
            label: Some("Blue".to_string()),
        })
    );
}

#[tokio::test]
async fn import_folder_xmp_finds_raw_sibling_sidecar_and_is_non_destructive() {
    let (store, flag_repo, marks_repo, _fs, service) = setup(vec![
        "/photos/IMG_0001.jpg",
        "/photos/IMG_0001.CR3",
        "/photos/IMG_0002.jpg",
        "/photos/IMG_0002.NEF",
        "/photos/IMG_0003.jpg",
    ]);

    // darktable/Lightroom sidecar next to the RAW sibling.
    store.insert(
        Path::new("/photos/IMG_0001.CR3"),
        XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(4),
            label: Some("Red".to_string()),
        },
    );
    // Unknown label must be ignored without failing.
    store.insert(
        Path::new("/photos/IMG_0002.NEF"),
        XmpMetadata {
            pick: CullFlag::Rejected,
            rating: Some(2),
            label: Some("Orange".to_string()),
        },
    );
    // Existing SQLite marks for a photo with no sidecar must survive.
    flag_repo
        .set_flag("/photos/IMG_0003.jpg", CullFlag::Picked)
        .await
        .unwrap();
    marks_repo
        .set_rating("/photos/IMG_0003.jpg", 5)
        .await
        .unwrap();
    marks_repo
        .set_label("/photos/IMG_0003.jpg", Some(ColorLabel::Green))
        .await
        .unwrap();

    let report = service
        .import_folder_xmp("/photos", SidecarNaming::Darktable)
        .await
        .unwrap();
    assert_eq!(report.scanned, 3);
    assert_eq!(report.sidecars_found, 2);
    assert_eq!(report.updated, 2);
    assert_eq!(report.failed, 0);

    assert_eq!(
        flag_repo.get_flag("/photos/IMG_0001.jpg").await.unwrap(),
        CullFlag::Picked
    );
    assert_eq!(
        marks_repo.get_marks("/photos/IMG_0001.jpg").await.unwrap(),
        PhotoMarks {
            path: "/photos/IMG_0001.jpg".to_string(),
            rating: 4,
            label: Some(ColorLabel::Red),
        }
    );

    assert_eq!(
        flag_repo.get_flag("/photos/IMG_0002.jpg").await.unwrap(),
        CullFlag::Rejected
    );
    assert_eq!(
        marks_repo.get_marks("/photos/IMG_0002.jpg").await.unwrap(),
        PhotoMarks {
            path: "/photos/IMG_0002.jpg".to_string(),
            rating: 2,
            label: None,
        }
    );

    assert_eq!(
        flag_repo.get_flag("/photos/IMG_0003.jpg").await.unwrap(),
        CullFlag::Picked
    );
    assert_eq!(
        marks_repo.get_marks("/photos/IMG_0003.jpg").await.unwrap(),
        PhotoMarks {
            path: "/photos/IMG_0003.jpg".to_string(),
            rating: 5,
            label: Some(ColorLabel::Green),
        }
    );
}

#[tokio::test]
async fn export_folder_xmp_skips_clean_photos_and_rewrites_existing_sidecars() {
    let (store, flag_repo, marks_repo, _fs, service) = setup(vec![
        "/photos/IMG_0010.jpg",
        "/photos/IMG_0011.jpg",
        "/photos/IMG_0012.jpg",
    ]);

    // Unmarked photo with no sidecar: skipped.
    // Marked photo without sidecar: written.
    flag_repo
        .set_flag("/photos/IMG_0011.jpg", CullFlag::Picked)
        .await
        .unwrap();
    marks_repo
        .set_rating("/photos/IMG_0011.jpg", 5)
        .await
        .unwrap();
    marks_repo
        .set_label("/photos/IMG_0011.jpg", Some(ColorLabel::Green))
        .await
        .unwrap();
    // Unflagged photo with an existing sidecar: rewritten so external editors
    // see the cleared state.
    store.insert(
        Path::new("/photos/IMG_0012.jpg"),
        XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(3),
            label: Some("Yellow".to_string()),
        },
    );

    let report = service
        .export_folder_xmp("/photos", SidecarNaming::Lightroom)
        .await
        .unwrap();
    assert_eq!(report.scanned, 3);
    assert_eq!(report.written, 2);
    assert_eq!(report.skipped, 1);
    assert_eq!(report.failed, 0);

    assert_eq!(store.get(Path::new("/photos/IMG_0010.jpg")), None);
    assert_eq!(
        store.get(Path::new("/photos/IMG_0011.jpg")),
        Some(XmpMetadata {
            pick: CullFlag::Picked,
            rating: Some(5),
            label: Some("Green".to_string()),
        })
    );
    assert_eq!(
        store.get(Path::new("/photos/IMG_0012.jpg")),
        Some(XmpMetadata::default())
    );

    let writes = store.writes();
    assert_eq!(writes.len(), 2);
    assert!(writes
        .iter()
        .all(|(_, naming, _)| *naming == SidecarNaming::Lightroom));
    assert!(writes
        .iter()
        .any(|(path, _, meta)| path == Path::new("/photos/IMG_0012.jpg")
            && meta.pick == CullFlag::Unflagged
            && meta.rating.is_none()
            && meta.label.is_none()));
}

#[tokio::test]
async fn sync_photo_to_xmp_rejects_empty_path() {
    let (_store, _flag_repo, _marks_repo, _fs, service) = setup(vec![]);
    let err = service
        .sync_photo_to_xmp("", SidecarNaming::Lightroom)
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        gallery_core::models::GalleryError::InvalidPath(_)
    ));
}
