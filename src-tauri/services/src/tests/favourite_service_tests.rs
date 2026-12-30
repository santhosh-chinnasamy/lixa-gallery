use super::fakes::*;
use crate::favourite_service::FavouriteService;
use gallery_core::models::{
    ColorLabel, CullFlag, ExportFileType, ExportOptions, ExportReport, FileMetadata, PhotoMetadata,
    Workspace,
};
use gallery_core::repos::CullFlagRepository;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::sync::Mutex;

#[tokio::test]
async fn test_favourite_flow() {
    let repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let photo_repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let workspace_repo = Arc::new(FakeWorkspaceRepository {
        workspaces: Mutex::new(vec![]),
    });
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![]),
        copied: Mutex::new(vec![]),
    });

    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let service = FavouriteService::new(
        repo.clone(),
        repo.clone(),
        marks_repo,
        photo_repo,
        workspace_repo,
        fs,
    );

    service
        .add_favourite("/path/to/photo.jpg".to_string())
        .await
        .unwrap();

    let favs = service.get_favourites().await.unwrap();
    assert_eq!(favs.len(), 1);
    assert_eq!(favs[0].path, "/path/to/photo.jpg");

    service
        .remove_favourite("/path/to/photo.jpg".to_string())
        .await
        .unwrap();
    let favs = service.get_favourites().await.unwrap();
    assert_eq!(favs.len(), 0);
}

#[tokio::test]
async fn test_get_favourite_photos_and_groups() {
    let repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let photo_repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![PhotoMetadata {
            metadata: FileMetadata {
                name: "img1.jpg".to_string(),
                modified: 100,
                created: 100,
                size: 200,
            },
            thumbnail_path: "thumb1".to_string(),
            path: "/wedding/img1.jpg".to_string(),
            sidecar_path: None,
            sidecar_size: 0,
            preview_path: None,
            exif: None,
            is_raw: false,
            unreadable_reason: None,
        }]),
    });
    let workspace_repo = Arc::new(FakeWorkspaceRepository {
        workspaces: Mutex::new(vec![Workspace {
            id: "ws-1".to_string(),
            name: "Wedding Shoot".to_string(),
            root_path: "/wedding".to_string(),
            created_at: 1000,
            last_opened_at: 1000,
        }]),
    });
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![(
            PathBuf::from("/vacation/beach.jpg"),
            FileMetadata {
                name: "beach.jpg".to_string(),
                modified: 50,
                created: 50,
                size: 300,
            },
        )]),
        copied: Mutex::new(vec![]),
    });

    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let service = FavouriteService::new(
        repo.clone(),
        repo.clone(),
        marks_repo,
        photo_repo,
        workspace_repo,
        fs,
    );

    service
        .add_favourite("/wedding/img1.jpg".to_string())
        .await
        .unwrap();
    service
        .add_favourite("/vacation/beach.jpg".to_string())
        .await
        .unwrap();

    // 1. Get all favourite photos
    let all_photos = service.get_favourite_photos(None).await.unwrap();
    assert_eq!(all_photos.len(), 2);

    // 2. Filter by scope /wedding
    let wedding_photos = service
        .get_favourite_photos(Some("/wedding".to_string()))
        .await
        .unwrap();
    assert_eq!(wedding_photos.len(), 1);
    assert_eq!(wedding_photos[0].path, "/wedding/img1.jpg");

    // 3. Get folder groups
    let groups = service.get_favourite_folder_groups().await.unwrap();
    assert_eq!(groups.len(), 2);
    // One group mapped to workspace "Wedding Shoot", one to "/vacation"
    let wedding_group = groups.iter().find(|g| g.folder_path == "/wedding").unwrap();
    assert_eq!(wedding_group.folder_name, "Wedding Shoot");
    assert_eq!(wedding_group.count, 1);
}

#[tokio::test]
async fn test_export_favourites_selective() {
    let repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let photo_repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let workspace_repo = Arc::new(FakeWorkspaceRepository {
        workspaces: Mutex::new(vec![]),
    });
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![]),
        copied: Mutex::new(vec![]),
    });

    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let service = FavouriteService::new(
        repo.clone(),
        repo.clone(),
        marks_repo,
        photo_repo,
        workspace_repo,
        fs.clone(),
    );

    service.add_favourite("/a/1.jpg".to_string()).await.unwrap();
    service.add_favourite("/b/2.jpg".to_string()).await.unwrap();

    let events = FakeEventHub;

    // Export only /a/1.jpg
    let opts = ExportOptions {
        destination: "/export".to_string(),
        mode: "copy".to_string(),
        paths: Some(vec!["/a/1.jpg".to_string()]),
        preserve_folder_structure: true,
        root_path: None,
        preset: None,
        file_type: ExportFileType::RawAndJpeg,
        clear_flag_after_move: false,
    };

    let report = service
        .export_favourites(&events, opts, &AtomicBool::new(false))
        .await
        .unwrap();
    assert_eq!(
        report,
        ExportReport {
            copied: 1,
            renamed: 0,
            skipped: 0,
            total: 1,
            jpeg_count: 1,
            by_folder: [("a".to_string(), 1)].into_iter().collect(),
            ..ExportReport::default()
        }
    );
    let files = fs.files.lock().unwrap();
    assert!(files
        .iter()
        .any(|(path, _)| path == &PathBuf::from("/export/a/1.jpg")));
    assert!(files
        .iter()
        .all(|(path, _)| path != &PathBuf::from("/export/b/2.jpg")));
}

#[tokio::test]
async fn test_export_copies_the_raw_sibling_of_a_jpeg_pick() {
    let repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let photo_repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let workspace_repo = Arc::new(FakeWorkspaceRepository {
        workspaces: Mutex::new(vec![]),
    });
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![
            (
                PathBuf::from("/cards/IMG_0001.jpg"),
                FileMetadata {
                    name: "IMG_0001.jpg".to_string(),
                    modified: 1,
                    created: 1,
                    size: 10,
                },
            ),
            (
                PathBuf::from("/cards/IMG_0001.CR2"),
                FileMetadata {
                    name: "IMG_0001.CR2".to_string(),
                    modified: 1,
                    created: 1,
                    size: 20,
                },
            ),
        ]),
        copied: Mutex::new(vec![]),
    });

    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let service = FavouriteService::new(
        repo.clone(),
        repo,
        marks_repo,
        photo_repo,
        workspace_repo,
        fs.clone(),
    );
    let opts = ExportOptions {
        destination: "/export".to_string(),
        mode: "copy".to_string(),
        paths: Some(vec!["/cards/IMG_0001.jpg".to_string()]),
        preserve_folder_structure: false,
        root_path: None,
        preset: None,
        file_type: ExportFileType::RawAndJpeg,
        clear_flag_after_move: false,
    };
    let report = service
        .export_favourites(&FakeEventHub, opts, &AtomicBool::new(false))
        .await
        .unwrap();

    assert_eq!(report.copied, 2);
    assert_eq!(report.total, 2);
    assert_eq!(report.failed, 0);
    assert_eq!(report.jpeg_count, 1);
    assert_eq!(report.raw_count, 1);
    assert_eq!(report.by_folder.get("."), Some(&2));

    let copied = fs.copied.lock().unwrap();
    let sources: Vec<_> = copied.iter().map(|(from, _)| from.clone()).collect();
    assert!(sources.contains(&PathBuf::from("/cards/IMG_0001.jpg")));
    assert!(sources.contains(&PathBuf::from("/cards/IMG_0001.CR2")));
}

#[tokio::test]
async fn test_set_cull_flag_keeps_favourites_as_picks() {
    let repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let photo_repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let workspace_repo = Arc::new(FakeWorkspaceRepository {
        workspaces: Mutex::new(vec![]),
    });
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![]),
        copied: Mutex::new(vec![]),
    });

    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let service = FavouriteService::new(
        repo.clone(),
        repo.clone(),
        marks_repo,
        photo_repo,
        workspace_repo,
        fs,
    );

    service
        .set_cull_flag("/a.jpg".to_string(), CullFlag::Picked)
        .await
        .unwrap();
    service
        .set_cull_flag("/b.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();

    let favs = service.get_favourites().await.unwrap();
    assert_eq!(favs.len(), 1);
    assert_eq!(favs[0].path, "/a.jpg");

    let flags = service.get_cull_flags().await.unwrap();
    assert_eq!(flags.len(), 2);
    assert_eq!(
        service.get_cull_flag("/b.jpg").await.unwrap(),
        CullFlag::Rejected
    );

    service
        .set_cull_flag("/a.jpg".to_string(), CullFlag::Unflagged)
        .await
        .unwrap();
    assert!(service.get_favourites().await.unwrap().is_empty());
    assert_eq!(repo.list_flags().await.unwrap().len(), 1);
}

#[tokio::test]
async fn photo_marks_persist_across_unflag() {
    let repo = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let marks_repo = Arc::new(FakePhotoMarksRepository::new());
    let photo_repo = Arc::new(FakePhotoRepository {
        photos: Mutex::new(vec![]),
    });
    let workspace_repo = Arc::new(FakeWorkspaceRepository {
        workspaces: Mutex::new(vec![]),
    });
    let fs = Arc::new(FakeFileSystem {
        files: Mutex::new(vec![]),
        copied: Mutex::new(vec![]),
    });

    let service = FavouriteService::new(
        repo.clone(),
        repo,
        marks_repo,
        photo_repo,
        workspace_repo,
        fs,
    );

    let path = "/shoots/day1/a.jpg".to_string();
    service
        .set_cull_flag(path.clone(), CullFlag::Picked)
        .await
        .unwrap();
    service.set_photo_rating(path.clone(), 4).await.unwrap();
    service
        .set_photo_label(path.clone(), Some(ColorLabel::Green))
        .await
        .unwrap();

    service
        .set_cull_flag(path.clone(), CullFlag::Unflagged)
        .await
        .unwrap();

    let marks = service.get_photo_marks(&path).await.unwrap();
    assert_eq!(marks.rating, 4);
    assert_eq!(marks.label, Some(ColorLabel::Green));
    let listed = service.list_photo_marks().await.unwrap();
    assert_eq!(listed, vec![marks.clone()]);
    let prefixed = service
        .list_photo_marks_by_prefix("/shoots/day1")
        .await
        .unwrap();
    assert_eq!(prefixed, vec![marks]);
}
