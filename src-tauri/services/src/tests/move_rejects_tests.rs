use super::export_fs::ExportFs;
use super::fakes::{
    FakeFavouriteRepository, FakePhotoMarksRepository, FakePhotoRepository, FakeWorkspaceRepository,
};
use crate::favourite_service::FavouriteService;
use async_trait::async_trait;
use gallery_core::fs::TrashSink;
use gallery_core::models::{
    ColorLabel, CullFlag, GalleryError, MoveRejectsEstimate, MoveRejectsReport, RejectDestination,
    Result,
};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn service_for(fs: Arc<ExportFs>) -> FavouriteService {
    let favourites = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    FavouriteService::new(
        favourites.clone(),
        favourites,
        Arc::new(FakePhotoMarksRepository::new()),
        Arc::new(FakePhotoRepository {
            photos: Mutex::new(vec![]),
        }),
        Arc::new(FakeWorkspaceRepository {
            workspaces: Mutex::new(vec![]),
        }),
        fs,
    )
}

#[derive(Default)]
struct RecordingTrashSink {
    paths: Mutex<Vec<PathBuf>>,
}

impl RecordingTrashSink {
    fn paths(&self) -> Vec<PathBuf> {
        self.paths.lock().unwrap().clone()
    }
}

#[async_trait]
impl TrashSink for RecordingTrashSink {
    async fn move_to_trash(&self, paths: &[PathBuf]) -> Result<()> {
        self.paths.lock().unwrap().extend_from_slice(paths);
        Ok(())
    }
}

#[tokio::test]
async fn estimate_counts_pair_and_sidecars_without_moving_or_crossing_siblings() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/day1/IMG_0001.jpg", b"jpeg");
    fs.insert("/shoot/day1/IMG_0001.CR2", b"raw-data");
    fs.insert("/shoot/day1/IMG_0001.xmp", b"<xmp/>");
    fs.insert("/shoot/day1/IMG_0001.jpg.xmp", b"<dt/>");
    fs.insert("/shoot/day1/IMG_0003.jpg", b"solo");
    fs.insert("/shoot-2/day2/IMG_0002.jpg", b"other");
    fs.insert("/shoot-2/day2/IMG_0002.xmp", b"<other/>");
    let service = service_for(fs.clone());
    service
        .set_cull_flag("/shoot/day1/IMG_0001.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();
    service
        .set_cull_flag("/shoot/day1/IMG_0003.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();
    service
        .set_cull_flag("/shoot-2/day2/IMG_0002.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();

    let estimate = service
        .estimate_move_rejects("/shoot", RejectDestination::RejectedSubfolder)
        .await
        .unwrap();

    assert_eq!(
        estimate,
        MoveRejectsEstimate {
            reject_count: 2,
            file_count: 5,
            total_bytes: (4 + 8 + 6 + 5 + 4) as u64,
            destination_path: "/shoot/_rejected".to_string(),
            folder_root: "/shoot".to_string(),
        }
    );
    assert_eq!(fs.copy_count(), 0);
    assert_eq!(fs.rename_count(), 0);
    assert_eq!(fs.read("/shoot/day1/IMG_0001.jpg").unwrap(), b"jpeg");
    assert_eq!(fs.read("/shoot/day1/IMG_0001.CR2").unwrap(), b"raw-data");
    assert_eq!(fs.read("/shoot/day1/IMG_0001.xmp").unwrap(), b"<xmp/>");
    assert_eq!(fs.read("/shoot/day1/IMG_0001.jpg.xmp").unwrap(), b"<dt/>");
    assert_eq!(fs.read("/shoot/day1/IMG_0003.jpg").unwrap(), b"solo");
    assert_eq!(fs.read("/shoot-2/day2/IMG_0002.jpg").unwrap(), b"other");
    assert!(fs.read("/shoot/_rejected/day1/IMG_0001.jpg").is_none());
}

#[tokio::test]
async fn move_rejects_moves_bound_files_preserves_nested_path_and_relocates_state() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/day1/IMG_0001.jpg", b"jpeg");
    fs.insert("/shoot/day1/IMG_0001.CR2", b"raw-data");
    fs.insert("/shoot/day1/IMG_0001.xmp", b"<xmp/>");
    fs.insert("/shoot/day1/IMG_0001.jpg.xmp", b"<dt/>");
    let service = service_for(fs.clone());
    let source = "/shoot/day1/IMG_0001.jpg";
    service
        .set_cull_flag(source.to_string(), CullFlag::Rejected)
        .await
        .unwrap();
    service
        .set_photo_rating(source.to_string(), 4)
        .await
        .unwrap();
    service
        .set_photo_label(source.to_string(), Some(ColorLabel::Green))
        .await
        .unwrap();

    let report = service
        .move_rejects("/shoot", RejectDestination::RejectedSubfolder)
        .await
        .unwrap();

    assert_eq!(
        report,
        MoveRejectsReport {
            moved: 4,
            renamed: 0,
            skipped: 0,
            failed: 0,
            failures: vec![],
            total: 4,
            destination_path: "/shoot/_rejected".to_string(),
            by_folder: [("day1".to_string(), 4)].into_iter().collect(),
        }
    );
    for (name, content) in [
        ("IMG_0001.jpg", "jpeg"),
        ("IMG_0001.CR2", "raw-data"),
        ("IMG_0001.xmp", "<xmp/>"),
        ("IMG_0001.jpg.xmp", "<dt/>"),
    ] {
        assert!(
            fs.read(&format!("/shoot/day1/{name}")).is_none(),
            "{name} should have been moved"
        );
        assert_eq!(
            fs.read(&format!("/shoot/_rejected/day1/{name}")).unwrap(),
            content.as_bytes(),
            "{name} should be at the preserved nested destination"
        );
    }

    assert_eq!(
        service.get_cull_flag(source).await.unwrap(),
        CullFlag::Unflagged
    );
    let destination = "/shoot/_rejected/day1/IMG_0001.jpg";
    assert_eq!(
        service.get_cull_flag(destination).await.unwrap(),
        CullFlag::Rejected
    );
    let old_marks = service.get_photo_marks(source).await.unwrap();
    assert_eq!(old_marks.rating, 0);
    assert_eq!(old_marks.label, None);
    let moved_marks = service.get_photo_marks(destination).await.unwrap();
    assert_eq!(moved_marks.rating, 4);
    assert_eq!(moved_marks.label, Some(ColorLabel::Green));
}

#[tokio::test]
async fn move_rejects_renames_on_collision_without_overwriting() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/IMG_0001.jpg", b"incoming");
    fs.insert("/shoot/_rejected/IMG_0001.jpg", b"existing");
    let service = service_for(fs.clone());
    service
        .set_cull_flag("/shoot/IMG_0001.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();

    let report = service
        .move_rejects("/shoot", RejectDestination::RejectedSubfolder)
        .await
        .unwrap();

    assert_eq!(report.moved, 0);
    assert_eq!(report.renamed, 1);
    assert_eq!(report.skipped, 0);
    assert_eq!(report.failed, 0);
    assert_eq!(report.total, 1);
    assert_eq!(report.by_folder.get("."), Some(&1));
    assert_eq!(
        fs.read("/shoot/_rejected/IMG_0001.jpg").unwrap(),
        b"existing"
    );
    assert_eq!(
        fs.read("/shoot/_rejected/IMG_0001 (1).jpg").unwrap(),
        b"incoming"
    );
    assert!(fs.read("/shoot/IMG_0001.jpg").is_none());
    assert_eq!(
        service
            .get_cull_flag("/shoot/_rejected/IMG_0001 (1).jpg")
            .await
            .unwrap(),
        CullFlag::Rejected
    );
    assert_eq!(
        service.get_cull_flag("/shoot/IMG_0001.jpg").await.unwrap(),
        CullFlag::Unflagged
    );
}

#[tokio::test]
async fn repeat_move_skips_files_already_in_rejected_folder() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/day1/IMG_0001.jpg", b"jpeg");
    fs.insert("/shoot/day1/IMG_0001.CR2", b"raw");
    let service = service_for(fs.clone());
    service
        .set_cull_flag("/shoot/day1/IMG_0001.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();

    let first = service
        .move_rejects("/shoot", RejectDestination::RejectedSubfolder)
        .await
        .unwrap();
    assert_eq!(first.moved, 2);
    assert_eq!(first.total, 2);

    let second = service
        .move_rejects("/shoot", RejectDestination::RejectedSubfolder)
        .await
        .unwrap();
    assert_eq!(second.moved, 0);
    assert_eq!(second.renamed, 0);
    assert_eq!(second.failed, 0);
    assert_eq!(second.skipped, 2);
    assert_eq!(second.total, 2);
    assert_eq!(
        fs.read("/shoot/_rejected/day1/IMG_0001.jpg").unwrap(),
        b"jpeg"
    );
    assert_eq!(
        fs.read("/shoot/_rejected/day1/IMG_0001.CR2").unwrap(),
        b"raw"
    );
    assert!(fs.read("/shoot/_rejected/day1/IMG_0001 (1).jpg").is_none());
    assert_eq!(
        service
            .get_cull_flag("/shoot/_rejected/day1/IMG_0001.jpg")
            .await
            .unwrap(),
        CullFlag::Rejected
    );

    let estimate = service
        .estimate_move_rejects("/shoot", RejectDestination::RejectedSubfolder)
        .await
        .unwrap();
    assert_eq!(estimate.reject_count, 0);
    assert_eq!(estimate.file_count, 0);
}

#[tokio::test]
async fn os_trash_without_adapter_errors_and_keeps_files_flags_and_marks() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/a.jpg", b"photo");
    let service = service_for(fs.clone());
    service
        .set_cull_flag("/shoot/a.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();
    service
        .set_photo_rating("/shoot/a.jpg".to_string(), 5)
        .await
        .unwrap();
    service
        .set_photo_label("/shoot/a.jpg".to_string(), Some(ColorLabel::Red))
        .await
        .unwrap();

    let err = service
        .move_rejects("/shoot", RejectDestination::OsTrash)
        .await
        .unwrap_err();
    match err {
        GalleryError::InvalidInput(message) => assert_eq!(
            message,
            "OS trash integration is not enabled on this build yet; choose the _rejected folder instead."
        ),
        other => panic!("expected InvalidInput, got {other:?}"),
    }

    assert_eq!(fs.read("/shoot/a.jpg").unwrap(), b"photo");
    assert!(fs.read("/shoot/_rejected/a.jpg").is_none());
    assert!(fs.removed_paths().is_empty());
    assert_eq!(
        service.get_cull_flag("/shoot/a.jpg").await.unwrap(),
        CullFlag::Rejected
    );
    let marks = service.get_photo_marks("/shoot/a.jpg").await.unwrap();
    assert_eq!(marks.rating, 5);
    assert_eq!(marks.label, Some(ColorLabel::Red));
}

#[tokio::test]
async fn injected_trash_sink_receives_exact_bound_paths() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/sub/IMG_0001.jpg", b"jpeg");
    fs.insert("/shoot/sub/IMG_0001.CR2", b"raw");
    fs.insert("/shoot/sub/IMG_0001.xmp", b"<xmp/>");
    fs.insert("/shoot/sub/IMG_0001.jpg.xmp", b"<dt/>");
    fs.insert("/shoot/sub/other.jpg", b"other");
    let sink = Arc::new(RecordingTrashSink::default());
    let service = service_for(fs.clone()).with_trash_sink(sink.clone());
    service
        .set_cull_flag("/shoot/sub/IMG_0001.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();

    let report = service
        .move_rejects("/shoot", RejectDestination::OsTrash)
        .await
        .unwrap();

    assert_eq!(report.moved, 4);
    assert_eq!(report.total, 4);
    let mut expected = vec![
        PathBuf::from("/shoot/sub/IMG_0001.CR2"),
        PathBuf::from("/shoot/sub/IMG_0001.jpg"),
        PathBuf::from("/shoot/sub/IMG_0001.jpg.xmp"),
        PathBuf::from("/shoot/sub/IMG_0001.xmp"),
    ];
    expected.sort();
    assert_eq!(sink.paths(), expected);
}
