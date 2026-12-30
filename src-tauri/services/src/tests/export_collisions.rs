use super::export_fs::ExportFs;
use super::fakes::{
    FakeEventHub, FakeFavouriteRepository, FakePhotoRepository, FakeWorkspaceRepository,
};
use crate::favourite_service::FavouriteService;
use gallery_core::models::{CullFlag, ExportFileType, ExportOptions, ExportPreset, ExportReport};
use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

fn service_for(fs: Arc<ExportFs>) -> (FavouriteService, Arc<FakeFavouriteRepository>) {
    let favourites = Arc::new(FakeFavouriteRepository {
        flags: Mutex::new(vec![]),
    });
    let service = FavouriteService::new(
        favourites.clone(),
        favourites.clone(),
        Arc::new(super::fakes::FakePhotoMarksRepository::new()),
        Arc::new(FakePhotoRepository {
            photos: Mutex::new(vec![]),
        }),
        Arc::new(FakeWorkspaceRepository {
            workspaces: Mutex::new(vec![]),
        }),
        fs,
    );
    (service, favourites)
}

fn options(dest: &str, mode: &str, paths: &[&str], preserve: bool) -> ExportOptions {
    ExportOptions {
        destination: dest.to_string(),
        mode: mode.to_string(),
        paths: Some(paths.iter().map(|path| (*path).to_string()).collect()),
        preserve_folder_structure: preserve,
        root_path: None,
        preset: None,
        file_type: ExportFileType::RawAndJpeg,
        clear_flag_after_move: false,
    }
}

async fn export(service: &FavouriteService, options: ExportOptions) -> ExportReport {
    service
        .export_favourites(&FakeEventHub, options, &AtomicBool::new(false))
        .await
        .unwrap()
}

#[tokio::test]
async fn copy_and_move_keep_both_same_named_files() {
    for move_files in [false, true] {
        for preserve in [false, true] {
            let fs = Arc::new(ExportFs::new(false));
            let mode = if move_files { "move" } else { "copy" };
            let first = "/cardA/DCIM/100CANON/IMG_0001.JPG";
            let second = "/cardB/DCIM/100CANON/IMG_0001.JPG";
            fs.insert(first, b"from-card-a");
            fs.insert(second, b"from-card-b");
            let (service, favourites) = service_for(fs.clone());
            service.add_favourite(first.to_string()).await.unwrap();
            service.add_favourite(second.to_string()).await.unwrap();

            let report = export(&service, options("/out", mode, &[first, second], preserve)).await;
            let folder_key = if preserve { "100CANON" } else { "." };

            assert_eq!(
                report,
                ExportReport {
                    copied: 1,
                    renamed: 1,
                    skipped: 0,
                    total: 2,
                    jpeg_count: 2,
                    by_folder: BTreeMap::from([(folder_key.to_string(), 2)]),
                    ..ExportReport::default()
                },
                "mode={mode} preserve={preserve}"
            );

            let dir = if preserve { "/out/100CANON" } else { "/out" };
            assert_eq!(
                fs.read(&format!("{dir}/IMG_0001.JPG")).unwrap(),
                b"from-card-a"
            );
            assert_eq!(
                fs.read(&format!("{dir}/IMG_0001 (1).JPG")).unwrap(),
                b"from-card-b"
            );
            assert_eq!(fs.names_under(dir).len(), 2);

            if move_files {
                assert!(fs.read(first).is_none());
                assert!(fs.read(second).is_none());
                let flags = favourites.flags.lock().unwrap().clone();
                let mut moved: Vec<String> = flags.iter().map(|state| state.path.clone()).collect();
                moved.sort();
                let mut expected = vec![
                    format!("{dir}/IMG_0001.JPG"),
                    format!("{dir}/IMG_0001 (1).JPG"),
                ];
                expected.sort();
                assert_eq!(moved, expected);
                assert!(flags.iter().all(|state| state.flag == CullFlag::Picked));
            } else {
                assert_eq!(fs.read(first).unwrap(), b"from-card-a");
                assert_eq!(fs.read(second).unwrap(), b"from-card-b");
                assert_eq!(favourites.flags.lock().unwrap().len(), 2);
            }
        }
    }
}

#[tokio::test]
async fn existing_destination_file_is_kept_for_copy_and_move() {
    for mode in ["copy", "move"] {
        let fs = Arc::new(ExportFs::new(false));
        fs.insert("/out/IMG_0001.JPG", b"keep-me");
        fs.insert("/shoot/IMG_0001.JPG", b"incoming");
        let (service, favourites) = service_for(fs.clone());
        service
            .add_favourite("/shoot/IMG_0001.JPG".to_string())
            .await
            .unwrap();

        let report = export(
            &service,
            options("/out", mode, &["/shoot/IMG_0001.JPG"], false),
        )
        .await;

        assert_eq!(
            report,
            ExportReport {
                copied: 0,
                renamed: 1,
                skipped: 0,
                total: 1,
                jpeg_count: 1,
                by_folder: BTreeMap::from([(".".to_string(), 1)]),
                ..ExportReport::default()
            }
        );
        assert_eq!(fs.read("/out/IMG_0001.JPG").unwrap(), b"keep-me");
        assert_eq!(fs.read("/out/IMG_0001 (1).JPG").unwrap(), b"incoming");

        if mode == "move" {
            assert!(fs.read("/shoot/IMG_0001.JPG").is_none());
            let flags = favourites.flags.lock().unwrap().clone();
            assert_eq!(flags.len(), 1);
            assert_eq!(flags[0].path, "/out/IMG_0001 (1).JPG");
            assert_eq!(flags[0].flag, CullFlag::Picked);
        } else {
            assert_eq!(fs.read("/shoot/IMG_0001.JPG").unwrap(), b"incoming");
            assert_eq!(favourites.flags.lock().unwrap().len(), 1);
        }
    }
}

#[tokio::test]
async fn case_only_names_do_not_overwrite_on_a_case_insensitive_volume() {
    let fs = Arc::new(ExportFs::new(true));
    fs.insert("/shootA/IMG_0001.JPG", b"upper");
    fs.insert("/shootB/img_0001.jpg", b"lower");
    let (service, _) = service_for(fs.clone());

    let report = export(
        &service,
        options(
            "/out",
            "copy",
            &["/shootA/IMG_0001.JPG", "/shootB/img_0001.jpg"],
            false,
        ),
    )
    .await;

    assert_eq!(
        report,
        ExportReport {
            copied: 1,
            renamed: 1,
            skipped: 0,
            total: 2,
            jpeg_count: 2,
            by_folder: BTreeMap::from([(".".to_string(), 2)]),
            ..ExportReport::default()
        }
    );
    assert_eq!(
        fs.names_under("/out"),
        vec!["IMG_0001.JPG".to_string(), "img_0001 (1).jpg".to_string()]
    );
    assert_eq!(fs.read("/out/IMG_0001.JPG").unwrap(), b"upper");
    assert_eq!(fs.read("/out/img_0001 (1).jpg").unwrap(), b"lower");
}

#[tokio::test]
async fn pre_existing_case_variant_is_not_replaced() {
    let fs = Arc::new(ExportFs::new(true));
    fs.insert("/out/IMG_0001.JPG", b"keep-me");
    fs.insert("/shoot/img_0001.jpg", b"incoming");
    let (service, _) = service_for(fs.clone());

    let report = export(
        &service,
        options("/out", "copy", &["/shoot/img_0001.jpg"], false),
    )
    .await;

    assert_eq!(report.renamed, 1);
    assert_eq!(fs.read("/out/IMG_0001.JPG").unwrap(), b"keep-me");
    assert_eq!(fs.read("/out/img_0001 (1).jpg").unwrap(), b"incoming");
}

#[tokio::test]
async fn non_ascii_names_and_case_variants_are_both_kept() {
    let fs = Arc::new(ExportFs::new(true));
    fs.insert("/a/写真.JPG", b"one");
    fs.insert("/b/写真.JPG", b"two");
    fs.insert("/c/CAFÉ.JPG", b"upper");
    fs.insert("/d/café.jpg", b"lower");
    let (service, _) = service_for(fs.clone());

    let report = export(
        &service,
        options(
            "/out",
            "copy",
            &["/a/写真.JPG", "/b/写真.JPG", "/c/CAFÉ.JPG", "/d/café.jpg"],
            false,
        ),
    )
    .await;

    assert_eq!(
        report,
        ExportReport {
            copied: 2,
            renamed: 2,
            skipped: 0,
            total: 4,
            jpeg_count: 4,
            by_folder: BTreeMap::from([(".".to_string(), 4)]),
            ..ExportReport::default()
        }
    );
    assert_eq!(fs.read("/out/写真.JPG").unwrap(), b"one");
    assert_eq!(fs.read("/out/写真 (1).JPG").unwrap(), b"two");
    assert_eq!(fs.read("/out/CAFÉ.JPG").unwrap(), b"upper");
    assert_eq!(fs.read("/out/café (1).jpg").unwrap(), b"lower");
}

#[tokio::test]
async fn occupied_suffix_advances_to_the_next_free_name() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/out/IMG_0001.JPG", b"original");
    fs.insert("/out/IMG_0001 (1).JPG", b"already-suffixed");
    fs.insert("/shoot/IMG_0001.JPG", b"incoming");
    let (service, _) = service_for(fs.clone());

    let report = export(
        &service,
        options("/out", "copy", &["/shoot/IMG_0001.JPG"], false),
    )
    .await;

    assert_eq!(report.renamed, 1);
    assert_eq!(fs.read("/out/IMG_0001.JPG").unwrap(), b"original");
    assert_eq!(
        fs.read("/out/IMG_0001 (1).JPG").unwrap(),
        b"already-suffixed"
    );
    assert_eq!(fs.read("/out/IMG_0001 (2).JPG").unwrap(), b"incoming");
}

#[tokio::test]
async fn exporting_a_file_onto_itself_is_skipped() {
    for mode in ["copy", "move"] {
        let fs = Arc::new(ExportFs::new(true));
        fs.insert("/export/IMG_0001.JPG", b"same-file");
        let (service, favourites) = service_for(fs.clone());
        service
            .add_favourite("/export/img_0001.jpg".to_string())
            .await
            .unwrap();

        let report = export(
            &service,
            options("/export", mode, &["/export/img_0001.jpg"], false),
        )
        .await;

        assert_eq!(
            report,
            ExportReport {
                copied: 0,
                renamed: 0,
                skipped: 1,
                total: 1,
                ..ExportReport::default()
            }
        );
        assert_eq!(fs.names_under("/export"), vec!["IMG_0001.JPG".to_string()]);
        assert_eq!(fs.read("/export/IMG_0001.JPG").unwrap(), b"same-file");
        assert_eq!(favourites.flags.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn preserve_folder_structure_still_renames_inside_the_shared_parent() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/cardA/DCIM/100CANON/IMG_0001.JPG", b"a");
    fs.insert("/cardB/DCIM/100CANON/IMG_0001.JPG", b"b");
    fs.insert("/cardB/DCIM/100CANON/IMG_0002.JPG", b"unique");
    let (service, _) = service_for(fs.clone());

    let report = export(
        &service,
        options(
            "/out",
            "copy",
            &[
                "/cardA/DCIM/100CANON/IMG_0001.JPG",
                "/cardB/DCIM/100CANON/IMG_0001.JPG",
                "/cardB/DCIM/100CANON/IMG_0002.JPG",
            ],
            true,
        ),
    )
    .await;

    assert_eq!(
        report,
        ExportReport {
            copied: 2,
            renamed: 1,
            skipped: 0,
            total: 3,
            jpeg_count: 3,
            by_folder: BTreeMap::from([("100CANON".to_string(), 3)]),
            ..ExportReport::default()
        }
    );
    assert_eq!(fs.read("/out/100CANON/IMG_0001.JPG").unwrap(), b"a");
    assert_eq!(fs.read("/out/100CANON/IMG_0001 (1).JPG").unwrap(), b"b");
    assert_eq!(fs.read("/out/100CANON/IMG_0002.JPG").unwrap(), b"unique");
}

#[tokio::test]
async fn keep_folder_structure_preserves_full_path_relative_to_root_path() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/root.jpg", b"root");
    fs.insert("/shoot/day1/ceremony/a.jpg", b"deep");
    fs.insert("/other/day2/b.jpg", b"outside");
    let (service, _) = service_for(fs.clone());

    let mut opts = options(
        "/export",
        "copy",
        &[
            "/shoot/root.jpg",
            "/shoot/day1/ceremony/a.jpg",
            "/other/day2/b.jpg",
        ],
        true,
    );
    opts.root_path = Some("/shoot".to_string());
    opts.preset = Some(ExportPreset::KeepFolderStructure);
    let report = export(&service, opts).await;

    assert_eq!(report.copied, 3);
    assert_eq!(fs.read("/export/root.jpg").unwrap(), b"root");
    assert_eq!(fs.read("/export/day1/ceremony/a.jpg").unwrap(), b"deep");
    // Outside the root, fall back to the immediate parent folder name.
    assert_eq!(fs.read("/export/day2/b.jpg").unwrap(), b"outside");
    assert_eq!(report.jpeg_count, 3);
    assert_eq!(
        report.by_folder,
        BTreeMap::from([
            (".".to_string(), 1),
            ("day1/ceremony".to_string(), 1),
            ("day2".to_string(), 1),
        ])
    );
}

#[tokio::test]
async fn flat_folder_preset_flattens_deep_relative_paths() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/day1/ceremony/a.jpg", b"a");
    let (service, _) = service_for(fs.clone());

    let mut opts = options("/export", "copy", &["/shoot/day1/ceremony/a.jpg"], true);
    opts.root_path = Some("/shoot".to_string());
    opts.preset = Some(ExportPreset::FlatFolder);
    let report = export(&service, opts).await;

    assert_eq!(report.copied, 1);
    assert_eq!(report.by_folder, BTreeMap::from([(".".to_string(), 1)]));
    assert_eq!(fs.read("/export/a.jpg").unwrap(), b"a");
    assert_eq!(fs.names_under("/export"), vec!["a.jpg".to_string()]);
}

#[tokio::test]
async fn subfolder_by_status_groups_files_by_cull_flag() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/picked.jpg", b"picked");
    fs.insert("/shoot/rejected.jpg", b"rejected");
    fs.insert("/shoot/plain.jpg", b"plain");
    let (service, _) = service_for(fs.clone());
    service
        .set_cull_flag("/shoot/picked.jpg".to_string(), CullFlag::Picked)
        .await
        .unwrap();
    service
        .set_cull_flag("/shoot/rejected.jpg".to_string(), CullFlag::Rejected)
        .await
        .unwrap();

    let mut opts = options(
        "/export",
        "copy",
        &[
            "/shoot/picked.jpg",
            "/shoot/rejected.jpg",
            "/shoot/plain.jpg",
        ],
        false,
    );
    opts.preset = Some(ExportPreset::SubfolderByStatus);
    let report = export(&service, opts).await;

    assert_eq!(report.copied, 3);
    assert_eq!(fs.read("/export/picked/picked.jpg").unwrap(), b"picked");
    assert_eq!(
        fs.read("/export/rejected/rejected.jpg").unwrap(),
        b"rejected"
    );
    assert_eq!(fs.read("/export/unflagged/plain.jpg").unwrap(), b"plain");
    assert_eq!(
        report.by_folder,
        BTreeMap::from([
            ("picked".to_string(), 1),
            ("rejected".to_string(), 1),
            ("unflagged".to_string(), 1),
        ])
    );
}

#[tokio::test]
async fn file_type_filters_raw_jpeg_pairs() {
    for (file_type, expected) in [
        (
            ExportFileType::RawAndJpeg,
            vec!["IMG_0001.CR2", "IMG_0001.jpg"],
        ),
        (ExportFileType::JpegOnly, vec!["IMG_0001.jpg"]),
        (ExportFileType::RawOnly, vec!["IMG_0001.CR2"]),
    ] {
        let fs = Arc::new(ExportFs::new(false));
        fs.insert("/shoot/IMG_0001.jpg", b"jpeg");
        fs.insert("/shoot/IMG_0001.CR2", b"raw");
        let (service, _) = service_for(fs.clone());

        let mut opts = options("/export", "copy", &["/shoot/IMG_0001.jpg"], false);
        opts.file_type = file_type;
        let report = export(&service, opts).await;

        assert_eq!(report.total, expected.len() as u32, "{file_type:?}");
        assert_eq!(report.copied, expected.len() as u32, "{file_type:?}");
        assert_eq!(fs.names_under("/export"), expected, "{file_type:?}");

        match file_type {
            ExportFileType::RawAndJpeg => {
                assert_eq!(report.jpeg_count, 1);
                assert_eq!(report.raw_count, 1);
            }
            ExportFileType::JpegOnly => {
                assert_eq!(report.jpeg_count, 1);
                assert_eq!(report.raw_count, 0);
            }
            ExportFileType::RawOnly => {
                assert_eq!(report.jpeg_count, 0);
                assert_eq!(report.raw_count, 1);
            }
            ExportFileType::HeicOnly => unreachable!("not part of this loop"),
        }
    }
}

#[tokio::test]
async fn file_type_filters_heic_files() {
    for (file_type, expected) in [
        (ExportFileType::RawAndJpeg, vec!["IMG_0002.HEIC"]),
        (ExportFileType::HeicOnly, vec!["IMG_0002.HEIC"]),
        (ExportFileType::JpegOnly, vec![]),
        (ExportFileType::RawOnly, vec![]),
    ] {
        let fs = Arc::new(ExportFs::new(false));
        fs.insert("/shoot/IMG_0002.HEIC", b"heic");
        fs.insert("/shoot/IMG_0002.JPG", b"jpeg");
        let (service, _) = service_for(fs.clone());

        let mut opts = options("/export", "copy", &["/shoot/IMG_0002.HEIC"], false);
        opts.file_type = file_type;
        let report = export(&service, opts).await;

        assert_eq!(report.total, expected.len() as u32, "{file_type:?}");
        assert_eq!(report.copied, expected.len() as u32, "{file_type:?}");
        assert_eq!(fs.names_under("/export"), expected, "{file_type:?}");
        let expected_heic = u32::from(!expected.is_empty());
        assert_eq!(report.heic_count, expected_heic, "{file_type:?}");
    }
}

#[tokio::test]
async fn export_report_counts_file_kinds_and_folders() {
    let fs = Arc::new(ExportFs::new(false));
    fs.insert("/shoot/day1/a.jpg", b"jpeg");
    fs.insert("/shoot/day1/b.CR2", b"raw");
    fs.insert("/shoot/day2/c.HEIC", b"heic");
    fs.insert("/shoot/day2/d.png", b"other");
    let (service, _) = service_for(fs.clone());

    let mut opts = options(
        "/export",
        "copy",
        &[
            "/shoot/day1/a.jpg",
            "/shoot/day1/b.CR2",
            "/shoot/day2/c.HEIC",
            "/shoot/day2/d.png",
        ],
        true,
    );
    opts.root_path = Some("/shoot".to_string());
    opts.preset = Some(ExportPreset::KeepFolderStructure);
    let report = export(&service, opts).await;

    assert_eq!(report.copied, 4);
    assert_eq!(report.jpeg_count, 1);
    assert_eq!(report.raw_count, 1);
    assert_eq!(report.heic_count, 1);
    assert_eq!(report.other_count, 1);
    assert_eq!(
        report.by_folder,
        BTreeMap::from([("day1".to_string(), 2), ("day2".to_string(), 2)])
    );
}
