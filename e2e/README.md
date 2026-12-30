# Real-app end-to-end harness

Drives a **release** build of Lixa Gallery with tauri-driver and WebKitWebDriver under Xvfb. Photos are real Creative Commons / public-domain JPEGs from Wikimedia Commons and real CC0 camera RAW files from raw.pixls.us. Nothing in this folder changes application code. Recorded 24 Nov 2026 timings are in [e2e/reports/2026-11-24.md](reports/2026-11-24.md).

## Prereqs

- Linux with a desktop WebKitGTK 4.1 stack: `libwebkit2gtk-4.1-0`, `webkit2gtk-driver` (`WebKitWebDriver` on `PATH`), `xvfb`, `openbox`, `xdotool`, `xclip`, ImageMagick `import`.
- Rust stable, and the Tauri Linux dev packages (`libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`).
- Node 22 and `tauri-driver` 2.x (`cargo install tauri-driver --locked`).
- Python 3 with matplotlib (`python3-matplotlib`) for the resource chart.
- `perf` is optional; the scroll scenario records a flamegraph when it works.
- Cold runs call `sudo -n sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'`. If that is not permitted the run continues and records `droppedCaches: false`.

## Build a binary the harness can open

`cargo build --release` alone compiles the app in Tauri's **dev** mode, so the window tries to load `http://localhost:1420` and shows "Connection refused". Production builds enable Tauri's `custom-protocol` feature, which embeds `build/` and serves it from `tauri://localhost`. That is what `tauri build` does. From `src-tauri`:

```bash
# frontend first (repo root)
node .yarn/releases/yarn-4.9.2.cjs build
cd src-tauri
cargo build --release --features tauri/custom-protocol
```

The binary is `src-tauri/target/release/lixa-gallery`. Build each branch you want to compare. Do not mix a binary with another branch's frontend.

## Fixtures

```bash
python3 e2e/fixtures/fetch.py --cache e2e/fixtures/cache --sets e2e/fixtures/sets
```

The script is idempotent: complete files are skipped by checksum. It asks the Wikimedia Commons API for JPEGs roughly 12–48 MB with a Creative Commons, CC0, or public-domain license, and it crawls raw.pixls.us for CR2, CR3, NEF, ARW, RAF, ORF, RW2, and DNG. Details go to `e2e/fixtures/cache/fetch.log`. Stdout is one summary line.

Hardlinked folders (same inode, so the kernel page cache is shared across names):

| Set | What |
| --- | --- |
| `A-flat-2000` | 2,000 large JPEGs, one directory |
| `B-mixed-500` | about 500 files, including RAW+JPEG pairs that share a basename |
| `C-nested` | several folders of about 50–220 photos |
| `D-flat-1000` | a second large JPEG folder |
| `E-export` | 24 JPEGs reserved for export, so a move cannot relocate A or D |

`--layout-only` rebuilds those folders from whatever is already in the cache. Each set directory is deleted and recreated first, so stale extra files are removed, and JPEGs/RAWs are selected in deterministic sorted order.

To make fixture bytes reproducible across machines, pass a JSON lockfile:

```bash
# Write a lockfile while fetching
python3 e2e/fixtures/fetch.py --cache e2e/fixtures/cache --sets e2e/fixtures/sets \
  --lock-file e2e/fixtures/manifest.json --write-lock

# Reproduce from the lockfile only (no Wikimedia or raw.pixls.us crawling)
python3 e2e/fixtures/fetch.py --cache e2e/fixtures/cache --sets e2e/fixtures/sets \
  --lock-file e2e/fixtures/manifest.json --lock
```

`--write-lock` writes entries sorted by `kind` and `sha256` with `url`, `sha256`, `sha1`, `bytes`, `kind`, `ext`, `original_name`, `license`, `author`, and `cache_rel`. `--lock` fails on a missing lockfile, missing or mismatched SHA-256, or download failure, and downloads only the locked entries.

Wikimedia answers `429` if downloads are parallel. The fetcher retries with a delay. A re-run after a 429 continues from the cache.

### Synthetic canonical fixtures (no network)

For fast, deterministic local checks, generate 34 small synthetic 16×16 PNGs (burst, mist, portrait, and nested groups) with a `manifest.json` recording each file's size, SHA-256, and `mtime`:

```bash
node e2e/fixtures/generate-canonical.mjs [--out <dir>] [--scale <0.25..4>] [--force]

# Verify an existing tree against its manifest without writing anything
node e2e/fixtures/generate-canonical.mjs --check
```

`--out` defaults to `e2e/fixtures/canonical`, which is gitignored. Re-running without `--force` skips files that already match their expected size and SHA-256. This generator never uses the network; `e2e/fixtures/fetch.py` above remains the real-photo performance-benchmark fixture script.

## Run

From the repo root, after binaries exist:

```bash
LIXA_SKIP_FIXTURES=1 \
LIXA_SETS="$PWD/e2e/fixtures/sets" \
LIXA_BIN_PR=/path/to/pr/lixa-gallery \
LIXA_BIN_DEVELOP=/path/to/develop/lixa-gallery \
LIXA_RUNS=3 \
./e2e/run.sh
```

`LIXA_RUNS` is the repeat count for the timed scenarios (first load, folder switch, scroll). Default is 3.

One branch only:

```bash
LIXA_BIN=/path/to/lixa-gallery LIXA_BRANCH=pr ./e2e/run.sh
```

Omit `LIXA_SKIP_FIXTURES` to download (or resume) photos first. Cache and sets are gitignored.

Before each branch's scenarios, `run.sh` writes `env.json` (branch, binary path and SHA-256, CPU cores, OS, architecture, total memory, Node version, timestamp, run count, sets directory, budgets file). After the scenarios and decode switch finish, it runs `e2e/lib/check_budgets.mjs` against `e2e/budgets.json`; a failed budget, failed scenario run, failed decode switch, or non-executable binary sets the script's final exit code, after charts and flamegraphs are still generated.

Optional environment variables:

- `LIXA_SMOKE=1` runs only `e2e/scenarios/smoke.mjs` against `LIXA_FOLDER` (default `$LIXA_SETS/E-export` if present, else `$LIXA_SETS/A-flat-2000`). It still writes `env.json` and runs `chart.py`, but skips the decode-switch scenario and budget gate.
- `LIXA_LOCK_FILE`, `LIXA_LOCK_FIXTURES=1` (`--lock`), and `LIXA_WRITE_LOCK=1` (`--write-lock`) are forwarded to `e2e/fixtures/fetch.py` during fixture setup.
- `LIXA_PROC_NAME` overrides the app process name used for matching (default is the binary basename / `lixa-gallery`, truncated to Linux's 15-character `comm` limit). `run.sh` passes `LIXA_PROC_NAME=$(basename "$bin")` to `sample.py`; `sample.py` also honors the variable when run directly.

```bash
# Run the budget gate manually against an existing branch output directory
node e2e/lib/check_budgets.mjs e2e/out/pr

# Treat missing cache drops as failures instead of a WARN
node e2e/lib/check_budgets.mjs e2e/out/pr --strict-cold

# Skip budgets missing from a partial run instead of failing
node e2e/lib/check_budgets.mjs e2e/out/pr --skip-missing
```

`e2e/budgets.json` holds the release budgets from the 24 Nov report (cold A visible grid, mid-decode switch-back, scroll flick max frame, viewer arrows, cull picks, failed JPEG cells, and decode-switch sweep failures). Override the file with `LIXA_BUDGETS`; set `LIXA_STRICT_COLD=1` to fail when cache drops did not run, and `LIXA_SKIP_BUDGETS=1` to skip the gate while keeping plots/flamegraphs.

## UI review screenshots

Deterministic, reusable screenshot capture for UI/UX review, reusing this harness (no Vite, fixtures fetch, budgets, or charts):

```bash
./e2e/ui-review.sh
LIXA_THEME=light ./e2e/ui-review.sh
LIXA_BIN=/path/to/lixa-gallery LIXA_FOLDER=/path/to/photos ./e2e/ui-review.sh
```

Defaults: `LIXA_BIN=src-tauri/target/release/lixa-gallery`, `LIXA_OUT=e2e/out/ui-review`, `LIXA_DISPLAY=:99`, `LIXA_SCREEN=1440x900x24`, `LIXA_THEME=both` (`light`, `dark`, or `both`), `LIXA_TIMEOUT=420`, `LIXA_FRESH=1`. `LIXA_SETS` defaults to `~/Pictures/load-test/sets` if present, else `e2e/fixtures/sets`; `LIXA_FOLDER` defaults to `$LIXA_SETS/B-mixed-500`, else `E-export`, else `A-flat-2000`; `LIXA_NESTED_FOLDER` defaults to `$LIXA_SETS/C-nested` if present. With `LIXA_FRESH=1` the wrapper first deletes `$LIXA_OUT/xdg`, `$LIXA_OUT/screenshots`, and `$LIXA_OUT/manifest.json`, so every run starts from a reproducible first-run state (empty landing, empty picks, no stale shots); set `LIXA_FRESH=0` to keep the prior profile.

`e2e/scenarios/ui-review.mjs` writes `manifest.json` (timestamp, bin, folder, nested folder, theme mode, viewport, per-shot group/route/theme/actualTheme/note/snapshot, non-fatal errors) and `screenshots/<name>.png` (plus `*-root.png` when captured under Xvfb) under `LIXA_OUT`. The expanded capture covers 33 shots (`light-core`, `light-states`, `dark-parity` groups; shot 16 is skipped with a manifest note when no nested folder is set): empty landing and empty picks, grid with cull marks and Picked/Rejected filters, View options popover, Fit/Fill framing, collapsed sidebar, `?` shortcut overlays (grid and viewer), viewer with decoded-image waits, zoom, info panel, slideshow, nested folder tree, picks Current/All-folders tabs, clear-confirmation modal, export modal with Select Folders checklist, all Settings sections, and dark-parity shots ending on the resume landing. Export and clear modals are only ever dismissed with Cancel/Escape — no copy/move/delete/clear-confirm is executed. Browsing is read-only against `LIXA_FOLDER`/`LIXA_NESTED_FOLDER` and uses an isolated XDG profile under `LIXA_OUT/xdg`, so cull marks never touch user photos or the real profile.

## What it drives

`e2e/scenarios/run-all.mjs` opens the real window through tauri-driver. Timed folder opens use the sidebar **Recent Folders** button, which calls the same `loadPath` as a click on a previous session. On a fresh profile the harness writes `localStorage.recent_folders` and reloads, then clicks that button. `openFolder(..., { forceDialog: true })` also drives the GTK chooser (Ctrl+L, paste, Return, then a click on Open). On Xvfb the location bar accepts the path, but activating Open is unreliable; the timed path does not depend on it.

Scenarios, on each branch:

1. First load of A, D, B, the nested root, and `C-nested/shoot-03`, cold and warm, `LIXA_RUNS` times. Cold drops the page cache when permitted and uses a fresh XDG data dir. Warm goes Home and opens the same folder again so thumbnail files are reused.
2. Folder switch while the first folder is still decoding: early (~2s), mid (~15s), late (~40s). Counts "Failed to load" cells across a scroll sample.
3. Scroll: slow, flick to the bottom, End/Home, scroll during culling. Records `requestAnimationFrame` gaps and PerformanceObserver long tasks. The first run also `perf record`s the app for 12s.
4. Cull: 200 keyboard picks, a short run on the RAW+JPEG folder, quit, relaunch, reopen, compare the picked count.
5. Favourites: open, scroll, unpick, export copy, start a move and hit cancel.
6. Viewer: Enter, 50 arrow-rights, zoom `+`, then a RAW cell when one is on screen.
7. Settings: open the page and turn on Dark.

Each scenario gets its own app log (`LIXA_LOG_STDOUT=1`) and an isolated `XDG_DATA_HOME` except the persistence relaunch.

## How to read the output

Everything lands in `e2e/out/<branch>/` (or `LIXA_OUT`):

| File | Meaning |
| --- | --- |
| `env.json` | Branch, binary SHA-256, CPU cores, OS, architecture, total memory, Node version, timestamp, runs, sets dir, budgets file |
| `results.jsonl` | One JSON object per measurement: `gridMs`, `firstThumbMs`, `visibleMs`, `failed`, `how`, frame stats, cull counts |
| `samples.csv` | Every 500 ms: per-core CPU, app and WebKit RSS, fds, threads, bytes read, thumbnail bytes on disk |
| `screenshots/` | Webview PNG plus a full X root PNG (`*-root.png`) |
| `logs/` | App stdout, including `Scan folder` / `cancelled` lines |
| `perf.script` and `flame.svg` | Present when `perf` could attach |
| `../resources.png` | RSS and CPU for every branch, from `e2e/lib/chart.py` |
| `../resource-by-scenario.csv` | Peak RSS, CPU, fds, threads by scenario |

`how` is `dialog`, `recent`, or `seeded-recent`. Timings for `dialog` include the file chooser. `gridMs` is measured after the path is submitted.

`e2e/lib/sample.py` is the sampler. `e2e/lib/chart.py` and `e2e/lib/flame.py` redraw charts from an existing out dir:

```bash
python3 e2e/lib/chart.py e2e/out
python3 e2e/lib/flame.py e2e/out/pr/perf.script e2e/out/pr/flame.svg
```

## Known limitations

- Hardlinked copies share the page cache. A cold run drops caches when sudo allows it; otherwise later folders look warmer than a reboot would.
- Virtualized grids only mount visible cells. "All visible thumbs" is the cells in the DOM, not all 2,000 files. Failure sweeps scroll a sample of positions and de-dupe names.
- The GTK file chooser is driven with xdotool. If the dialog does not focus, the scenario falls back to the Recent Folders control and records that in `how`.
- Export of hundreds of 20 MB files is not what the export scenario does. It exports the small `E-export` set so a move cannot destroy A or D.
- WebKit long tasks require the `longtask` entry type. The result records `longTasks: 0` when the webview does not emit them; frame gaps are still recorded.
- `perf` needs permission to sample the user process (`perf_event_paranoid` ≤ 2). Release binaries keep symbol names unless stripped; there are no source line numbers.
- One background WebKit process is sampled (the newest `WebKitWebProcess`). GPU and network processes are not in the RSS sum.
- This harness does not start the Vite dev server. Do not point it at `cargo build --release` without `tauri/custom-protocol`.
