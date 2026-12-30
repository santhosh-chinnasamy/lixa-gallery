# Privacy

Lixa Gallery is a desktop photo-culling app. This page is the plain-language
promise for what the app does with your data. If this page and the app ever
disagree, please open an issue — the app should match this page.

## The short version

- **No network calls by default.** The app does not phone home.
- **Zero accounts.** There is nothing to sign up for and no account ID.
- **Zero cloud photo uploads.** Your photos stay on your computer. The app
  reads the folder you open and, only when you export, copies or moves files
  to the destination you chose.
- **Zero tracking without explicit opt-in.** No analytics, no ads, no
  fingerprinting, and no identifiers are sent anywhere by default.

Visiting the Lixa Gallery website or downloading an installer is separate:
that traffic goes through your browser and the download host, not through
the app.

## What is stored on your device

All of this stays in the app's local data/log directories on your computer
(Settings → Diagnostics & Troubleshooting → Open Folder opens the logs):

- **SQLite database** — your favourites, cull/reject flags, saved
  workspaces, and the indexed metadata for folders you have opened. Photo
  paths recorded in the database stay on your device.
- **Thumbnail and preview cache** — small WebP thumbnails/previews generated
  on your device so the grid and viewer load quickly, plus your local
  settings/preferences (including per-folder session resume state in local
  storage: folder path, last viewed photo path, filter/sort, and cull counts,
  capped to the 25 most recent folders).
- **Capped in-memory / crash logs** — recent log lines are kept in a capped
  in-memory buffer (up to 2 MB / 2,000 entries). A session log is written
  only on demand, and crash dumps are kept to the most recent few files on
  disk; oversized old log files are removed at startup. Logs are local
  files — they are not uploaded.

Your original photos are never modified in place by browsing. Export copies
or moves files to a folder you pick.

### Local media server

To show your opened photos in the app window, Lixa Gallery runs a local-only
HTTP server bound strictly to `127.0.0.1` on an ephemeral (temporary) port.
Each session uses a random per-session token in the local URLs solely so the
app window can stream the images and thumbnails you opened. The server is
never exposed to your network and nothing is uploaded through it. Session
tokens are always scrubbed from diagnostic reports.

## Diagnostic report (#121)

Settings → Diagnostics & Troubleshooting → **Copy Diagnostic Report** builds
a short plain-text report entirely on your device and puts it on your
clipboard — only when you press the button. Nothing is sent automatically.

The report contains: app version, operating system and architecture, a
timestamp, a note saying whether paths were redacted, and the most recent
log lines (up to 120). **File paths are scrubbed by default:** your home
directory is shown as `~` and other absolute paths (for example
`/home/someone/...` or `C:\Users\someone\...`) are shown as `<path>`. It
never includes environment variables, secrets, or photo contents.

Replacing your home directory with `~` removes your OS username and the
absolute prefix, but relative folder and file names inside `~` (for example
`~/Pictures/...`) may still appear. So skim the text before pasting it into
a public issue if those filenames are sensitive.

The **Include file paths** checkbox is off by default. Only tick it if you
explicitly want real paths in the report — ticking it keeps full paths
as-is, with no scrubbing. Remember full paths can reveal folder and file
names, so check the text before you paste it into a public issue.

## Planned opt-in exceptions

The following are **planned, not yet enabled**. None of them are active in
the current version. Each is described here now so that, if it ever ships,
it only ships as described — default-off, opt-in, and switchable in
Settings. Anything not listed here does not happen.

### a) Update check (#13) — planned, not yet enabled

When this ships, the app may fetch a small static `latest.json` file from
the release host to ask "is there a newer version?" That file is the same
for everyone: the request carries **no identifiers** — no account, device
ID, photo, folder, or usage data. A Settings toggle will let you turn the
check off entirely.

### b) Opt-in anonymous bucketed analytics (#141) — planned, not yet enabled, default OFF

When this ships, analytics will be **off unless you explicitly turn it on**
in Settings, and you can turn it back off at any time.

The only planned event names are:

- `app_started`
- `folder_opened`
- `time_to_first_grid_ms`
- `cull_finished`
- `export_used`
- `update_installed`

Events carry **bucketed fields only** — coarse counts and ranges/buckets
(for example, a timing bucket for `time_to_first_grid_ms`) instead of exact
values. Analytics events will **never** contain filenames, file paths,
EXIF data, or photo pixels.

Events would be linked only by a **random install ID generated on your
device**. It is not tied to an account or to you, and it can be reset (see
"Turning things off and resetting" below).

### c) Opt-in crash reports (#141) — planned, not yet enabled, default OFF

When this ships, crash-report sending will be **off unless you explicitly
turn it on** in Settings. Before anything is sent, crash reports will be
scrubbed: the home directory becomes `~`, other paths are redacted, and
filenames are hashed rather than sent in plain text. Crash dumps already
written locally stay on your device until you delete them.

## Turning things off and resetting local data

Today there is nothing to opt out of: the app makes no network calls, sends
no analytics, and uploads no crash reports by default. When an opt-in
feature above ships, its Settings toggle (default OFF) will be the way to
turn it off, and turning it off stops any further sending.

To reset the local identifiers and data described in this page:

1. **Reset the planned analytics install ID** (once analytics ships): use
   the reset control in Settings, or delete the app's local data directory
   as in step 2 — a new random ID is generated only if you later opt in
   again. Optional features above are **not yet enabled**, so there is no
   install ID to reset in the current version.
2. **Delete local app data:** close Lixa Gallery, then delete the app's
   local data folder (the SQLite database, thumbnail/preview cache, and
   logs) through your operating system's file manager. The log folder can
   be reached from Settings → Diagnostics & Troubleshooting → Open Folder
   while the app is running. Deleting these folders removes favourites,
   cull flags, workspaces, cached thumbnails, and logs from this device;
   your original photos in your own folders are not touched.
3. **Reinstalling** after deleting the data starts completely fresh.

## Changes to this policy

If a future version adds a network call, a telemetry event, or a stored
identifier, this file must be updated in the same change. Pull requests are
reminded of this by the PR checklist.
