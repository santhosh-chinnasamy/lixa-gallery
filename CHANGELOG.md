# Changelog

## [0.8.0](https://github.com/santhosh-chinnasamy/lixa-gallery/compare/lixa-gallery-v0.7.5...lixa-gallery-v0.8.0) (2026-12-29)


### Features

* add a Contact Sheet landing site ([7c82f0d](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/7c82f0d252bdb38852ed38fed8302d505d57a13b))
* cull from the keyboard with pick, reject, and unflag ([fab1115](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/fab1115e74e3bc0cfeb7e02d4089b5251e27abe8))
* **cull:** add per-folder session resume and undo/redo ([#118](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/118), [#87](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/87)) ([3350b0a](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/3350b0ac7866ca331e096cefd329796225a00c23))
* **export:** show export results in an in-app dialog ([a8cede2](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/a8cede230328a4cafcf137f4c259217769379349))
* **home:** show per-folder resume progress on recent sessions ([#118](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/118), [#135](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/135)) ([c115f72](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/c115f7247e7c8f63e3a3f02ced018e1c89273acc))
* **i18n,a11y:** add typed JSON en.json catalog and WCAG AA fixes (Q11) ([a23b662](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/a23b662f3a360c36268bea712ecd3715a7618247))
* show RAW previews and EXIF shooting info ([a0c75ca](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/a0c75ca565dd4b2edbda0e1c4f3dc5dc1721bc29)), closes [#89](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/89) [#11](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/11)
* true 1:1 zoom toggle, privacy report, and XMP engine ([#8](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/8), [#121](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/121), [#90](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/90)) ([#145](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/145)) ([8ec2b7c](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/8ec2b7c4289f081770d67efadfba1b7fca8d17de))
* **ui:** add workbench session chrome, picks toolbar, and compact home ([#133](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/133), [#134](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/134), [#135](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/135)) ([2f8fd54](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/2f8fd547d0a0af1236ffc62c797980863ada562f))
* **ui:** apply Workbench tokens, system font, drag region, and Settings rail ([#137](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/137)) ([8fec849](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/8fec8495d4add11607485aefb69c5b2c995bc55f))
* **ui:** follow the system theme and add a dark mode ([fb09308](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/fb093081c00511594254da3bd619e14fb94366f2))
* **ui:** let the grid show whole photos instead of crops ([0b10ffb](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/0b10ffbeff9a071c9e37a4e5bd5d7c7fbad38df4))
* **ui:** unify Pick vocabulary, add /picks route, and fix Advance parity ([#132](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/132)) ([a51685b](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/a51685bb4541e340447b4599525a1648a47c8322))
* **viewer:** cull-first HUD, full-bleed loupe feedback, and demote slideshow ([#136](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/136), [#86](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/86), [#129](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/129)) ([4e132ed](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/4e132ed720fa4e1cc48c685b07a800f87397d76f))


### Bug Fixes

* cap viewer preloads and load folder trees one level deep ([5d145b2](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/5d145b23bc0504f345a970c902a3a01672c0e07e))
* **ci:** allow async_trait double_must_use in clippy ([1359256](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/135925676187820831c8db1e74a505b479aa1d21))
* **ci:** clear pre-existing clippy nits in gallery_service ([b1ef665](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/b1ef665b23b585db5649ab3eefdac8bb15b33b45))
* **ci:** clear remaining clippy warnings for -D warnings ([9c9297a](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/9c9297a2da46d1363a6b7b8a6f68ffcdc1322ad0))
* **ci:** read release version from package.json when syncing src-tauri ([7db466c](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/7db466c6c7d53faed9a8596ef8a1be128e844420))
* **db:** enforce directory boundaries and escape LIKE wildcards ([99675ed](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/99675ed2d9c4e24911ac84f3d94a4ef100a6b316))
* **export:** fall back to copy across drives, keep progress live, make Cancel stop the export ([7dd062b](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/7dd062bca33214b0cd8d4bfd138c8803ccefe57c)), closes [#65](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/65) [#66](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/66)
* **export:** never overwrite existing files ([c31db95](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/c31db95921ceb77df12b76dc238553c1515eb09c)), closes [#64](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/64)
* **fs:** ignore hidden files and folders when scanning ([de79091](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/de790915df850b73a7d63f6c477edbe53bbe6c04))
* **logging:** cap logs in memory and keep crash dumps safe ([bd8ab5e](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/bd8ab5e1f36f58ef02ddb89d8a90c5df3c152ba3))
* prioritize interactive image work and unblock folder open ([#108](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/108)) ([de4c320](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/de4c3200ef9533c19e4b419d7da559b8eea8c23c))
* rapid cull auto-advance, favourites unflag, and flick scroll perf ([#110](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/110), [#111](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/111)) ([#144](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/144)) ([2d7c965](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/2d7c965fa8df4f002321741d05ce4d637ae48826))
* surface folder-open errors, subfolder empty state, missing ctime, and window size ([1f8e478](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/1f8e478ebc97734f5fdffa198ce8168f96c728ce)), closes [#69](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/69) [#76](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/76) [#67](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/67) [#82](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/82)
* **thumbnails:** key the cache by path, mtime, and size ([ee9d829](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/ee9d8299adc20df414a3c711638f6dee255838a1)), closes [#63](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/63)
* **thumbnails:** respect EXIF orientation and only list formats each platform can show ([500f9ad](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/500f9ad6233deb8b0f9d2b828b1af2122fb08471)), closes [#68](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/68) [#74](https://github.com/santhosh-chinnasamy/lixa-gallery/issues/74)
* **ui:** hide the People sidebar item until the feature exists ([27e2c19](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/27e2c19784d24709d0314e0df404e1632607d037))
* **ui:** remove the scanning-mode toggle from the toolbar ([13c9af0](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/13c9af0072bdf69b337d5a8eed85c680c3b2cb84))
* **ui:** stop grid cards from scaling on hover ([6e37fcf](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/6e37fcf30b405a1368c67980c52a29749dd6294b))
* **ui:** support Windows and UNC paths in Breadcrumbs ([35cf0b9](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/35cf0b9bda4891e22c9c0b77ca6acbca0a18748b))

## [0.7.5](https://github.com/santhosh-chinnasamy/lixa-gallery/compare/lixa-gallery-v0.7.4...lixa-gallery-v0.7.5) (2026-09-29)


### Features

* add monotonic wall clock for timer ([1bf7446](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/1bf74465dd701719cca1716d4f018499f0670200))
* add slideshow support ([0209c42](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/0209c42354287c0509d731ebabb698112d565c62))
* use lucide icons consistently across repo ([5a31a07](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/5a31a07eae56f78ebe101494240a931cde742c9b))

## [0.7.4](https://github.com/santhosh-chinnasamy/lixa-gallery/compare/lixa-gallery-v0.7.3...lixa-gallery-v0.7.4) (2026-09-29)


### Features

* **favourites:** add folder grouping, selective export, and workspace support ([9c558f4](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/9c558f4700764be534ba67fc34d7525adc3b316e))
* update CI workflows to enhance Nix build and PR validation processes ([83121fb](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/83121fb3cb77a3837088ca9b3c4498d685b6885a))

## [0.7.3](https://github.com/santhosh-chinnasamy/lixa-gallery/compare/lixa-gallery-v0.7.2...lixa-gallery-v0.7.3) (2026-09-25)


### Features

* add ImageModalControls component for enhanced image viewing experience ([321a392](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/321a392548d83bfb50671a17c57cb0ca9519d51f))
* create tabs for General & Diagnostics and Keyboard Shortcuts in ([321a392](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/321a392548d83bfb50671a17c57cb0ca9519d51f))
* enhance Nix configuration with Yarn caching and frontend build setup ([e61fe78](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/e61fe78d96f5b4deec1d12ab40fa8ed849c72912))
* implement Tabs component for settings navigation with keyboard ([321a392](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/321a392548d83bfb50671a17c57cb0ca9519d51f))

## [0.7.2](https://github.com/santhosh-chinnasamy/lixa-gallery/compare/lixa-gallery-v0.7.1...lixa-gallery-v0.7.2) (2026-09-24)


### Features

* add settings page and logs file for debugging ([6850196](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/685019670a1ed51e73b09b3d606baedf3110d7b6))
* refactor Nix configuration and improve development environment setup ([929f2d9](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/929f2d9b5555c09a0ef7b6d026d1eb4d307f517f))


### Bug Fixes

* image modal not opens an image ([04d7e6b](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/04d7e6b95b73fb017e51e1cce33733ccf86697ed))

## [0.7.1](https://github.com/santhosh-chinnasamy/lixa-gallery/compare/lixa-gallery-v0.7.0...lixa-gallery-v0.7.1) (2026-09-23)


### Features

* add benchmarking ([0b2dd8b](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/0b2dd8b37f12f2e76b9fb21c3b715390d0b42f06))
* add zoom support ([af209e5](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/af209e52a897e7d29a62b4627594f9bf548efbf5))
* **ci:** add release-please ci action ([8e9ec2b](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/8e9ec2be5ead48302ba2c038d7feeb44ef4ea782))
* implement progressive loading and on-demand thumbnails ([496d642](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/496d6426532df9dab66b22a42962b45193367787))
* try tokio based lazy scanning/loading approach ([b4843ff](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/b4843ff130bf55d9c9ab1924c81cd4702b285e66))
* update gh actions to use latest actions ([47c3785](https://github.com/santhosh-chinnasamy/lixa-gallery/commit/47c3785171289d0ca40a708e903dcdb8bf2b93c6))
