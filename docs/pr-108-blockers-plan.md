# PR 108 — Blocker Fix Plan and Recommended Solution

Source: review of `fix/image-work-scheduler-perf` → `develop` (+4723/-509, 47 files).
Status at initial review: CI green, mergeable, changes requested.

This document covers the blockers and the recommended implementation design. It supersedes the earlier option-based draft: in particular, it does **not** recommend a shared stale/current semaphore that can starve new folders, a separate unbounded stale pool, a 5 MB cap on originals, or thumbnail revisions in the grid scroll key. Majors/nits from the original review remain follow-ups unless included below.

## 0. Hygiene before implementation

- [ ] Update the PR body. It still describes detached slots and overflow workers, although later commits changed the design.
- [ ] Split unrelated `devenv.nix`, settings-scroll, and favourites-only changes where practical.
- [ ] Land the work in reviewable stages rather than one additional large commit.

## 1. Scheduler: one hard bound for actual decode work

Relevant code:

- `src-tauri/gallery-core/src/work_scheduler.rs`
- `src-tauri/gallery-core/src/models.rs`
- `src-tauri/services/src/gallery_service.rs`

### 1.1 Core design decision

Rust cannot safely cancel image decoding already running inside `spawn_blocking`; aborting the async task does not stop the blocking work. The design therefore chooses bounded resource use over instant oversubscribed admission.

- Count **all running decodes, current and stale, against `max_workers`**.
- Cancel queued stale jobs in `begin_generation`.
- Let already-running stale decodes finish and populate the cache.
- Admit current-folder jobs as bounded slots become available.
- Do not dispatch another body when `running_current + running_stale >= max_workers`.
- Detached dispatch may remain, but it must not bypass this admission rule.

Required invariant:

```text
live_decode_bodies <= max_workers
```

A folder switch may wait for already-running decodes, but never for the old folder's queued backlog. This avoids both decode oversubscription and unbounded task/thread growth.

Do not add a naive shared semaphore that lets stale bodies block all current work, and do not add an overflow/stale pool that bypasses the hard bound. If instant switching later becomes mandatory, it requires a genuinely cancellable decoder pipeline as a separate project.

### 1.2 Construct futures outside the async mutex

Current problem: `work_scheduler.rs:241` constructs `work()` while holding the state lock. A construction panic leaves `active`/`waiters` poisoned; arbitrary construction work also stalls scheduler operations.

Recommended `run()` flow:

1. Perform the early generation check.
2. Construct the future outside the mutex with `catch_unwind(AssertUnwindSafe(work))`.
3. Acquire the mutex.
4. Revalidate the generation and coalesce or enqueue.
5. Poll the future only in the worker, retaining the existing poll-time panic boundary.

A construction panic then occurs before scheduler state is inserted. Constructing an async future does not poll its body; a future discarded because another caller won coalescing is acceptable. Keep construction cheap and side-effect-free.

Tests:

- A panicking constructor returns a typed error and leaves no active key or waiter.
- The same key can be submitted successfully afterwards.
- Two racing submissions execute only one job body.

### 1.3 Preserve typed cancellation through the reply channel

Adding `GalleryError::Cancelled` alone is insufficient because the scheduler currently sends `Result<PhotoMetadata, String>` and clones that string for waiter fan-out.

Introduce a cloneable internal scheduler error:

```text
JobError::Cancelled
JobError::Panicked
JobError::Failed(String)
```

Map it at the public `run()` boundary to gallery errors. Retry only the `Cancelled` variant in `schedule_materialize` and `preview_with_priority`; never use `contains("cancelled")`.

For sync scans:

- Return cancellation instead of silently returning a partial photo list.
- Let the frontend discard stale scan responses.
- Do not automatically rescan under a newer generation, which may represent a different folder.

Tests:

- Two rapid generation changes cannot cause substring-based retries or a partial-success scan.
- Non-cancellation errors containing the word `cancelled` are not retried.

## 2. Remove stale-thread demotion

Relevant code:

- `src-tauri/infra/src/thread_priority.rs`
- `src-tauri/infra/src/image.rs`

With the hard scheduler bound above, remove the separate stale decode execution mechanism:

- No one-OS-thread-per-stale-decode path.
- No `demote_current_thread` in the decode path.
- No additional stale executor.
- Run decodes through `spawn_blocking`, with concurrency controlled by the scheduler.

Demoting a stale decode would only keep its bounded slot occupied longer. Remove the now-unused priority module and simplify the tracked decode API where practical; retain `StaleCheck` only if it still has a real cooperative-cancellation consumer.

Linux nice values are per-thread attributes, so do not carry forward the unverified claim that the current implementation necessarily demotes the entire process. The recommended solution avoids this platform-specific mechanism altogether.

## 3. Stream originals instead of base64-encoding them

Relevant code:

- `src-tauri/src/tauri_api/commands.rs:365-369`
- `src/lib/protocolImage.ts:266-288`
- `vite.config.ts`

Do not cap `read_image_bytes` at 5 MB: `protocolImage.ts` uses it for full originals, so such a cap breaks legitimate large JPEG/RAW viewing.

Under the Vite HTTP development origin:

1. Add an allowlisted `/__lixa_asset__?p=...` endpoint.
2. Resolve and validate the path and allowed image extension.
3. Stream the file with correct MIME type and content length.
4. Support conditional/range requests where practical.
5. Return that URL directly from `webviewSafeImageSrc` for original assets.

Production continues using the existing asset protocol. After migrating the only frontend caller, remove `read_image_bytes` and its base64 original-image path.

This removes `invoke → base64 string → JS decode → blob` transport overhead and duplication. Decoded-frame retention remains controlled by the viewer/slideshow LRU limits.

For `/__lixa_thumb__`, use an mtime/size-based ETag with `Cache-Control: no-cache` and conditional 304 responses. This handles an overwritten WebP at the same path without relying on callers to add a version query.

## 4. Make thumbnail failure durable and explicit

Relevant code:

- `src-tauri/infra/src/image.rs`
- `src-tauri/infra/src/raw_preview.rs`
- `src-tauri/infra/src/thumbnail_cache.rs`
- `src-tauri/services/src/gallery_service.rs`

Do not return the source path as a WebP thumbnail after decode failure, and do not fail the entire photo row for a deterministic thumbnail decode failure.

For corrupt/unsupported images:

- Write an identity-specific `.no-preview` marker atomically next to the
  would-be thumbnail (`failure_marker_path`, shared helper).
- Persist the photo row with `thumbnail_path` set to the marker path (never
  the source path, never `""` for non-RAW). The marker is identity-scoped, so
  an edit retries while repeat scans skip.
- `thumbnail_is_ready` treats an existing marker path as ready; a deleted
  marker retries.
- `schedule_materialize` does not emit `photos-updated` for marker results
  (terminal state, not new content).
- The protocol answers 404 cheaply for markers without another decode (no
  source-path fallback, no re-decode storm).

Only negative-cache deterministic decode failures. Never negative-cache cancellation, permission errors, transient IO, or disk-write failures. Preserve the intentional `thumbnail_path == source_path` behavior for natively supported formats.

Because the marker contains source identity, editing the file naturally causes a new decode attempt.

Extend identity cleanup to both `*.webp` and `*.no-preview`. A successful
decode removes the current identity's marker. Terminal error-card UI stays a
frontend follow-up; the backend no longer burns decode or emits per hit.

Tests:

- Two scans of a corrupt file decode it only once.
- Editing the file triggers a new attempt.
- Transient IO does not create a marker.
- Successful decoding removes obsolete markers.
- Rewriting a no-preview RAW leaves only the current identity's marker.

## 5. Use lossy WebP with lazy migration (no cache-version bump)

Relevant code:

- `src-tauri/infra/src/thumbnail_cache.rs`
- `src-tauri/infra/src/image.rs`
- `src-tauri/infra/src/raw_preview.rs`
- `src-tauri/src/tauri_api/commands.rs:304-322`

Correction to the original draft: `WebPEncoder::new_with_quality` does not
exist in `image` 0.25 — its WebP encoder is lossless-only. Lossy encoding goes
through the `webp` (libwebp) crate, which infra already depends on.

- One shared atomic writer in `thumbnail_cache.rs`: `write_webp_lossy_atomic`
  (single shot) + `write_webp_capped_atomic` (quality ladder 82→75→68→60,
  then one 3/4-edge downscale; exhaustion is transient, never a marker).
  Both former `write_webp_atomic` copies are removed.
- No `CACHE_VERSION` bump: bumping v3→v4 would force a full-library
  re-decode. Instead `valid_cached_webp` rejects missing / non-WebP /
  over-cap files, and the convert + preview fast paths delete and re-encode
  such leftovers lossy on next touch (lazy migration).
- `commands.rs` shares `MAX_THUMB_BYTES` from `thumbnail_cache` instead of a
  local const.

Tests using noisy images cover:

- WebP decodability and expected dimensions.
- Thumbnail and preview byte limits, including adversarial noise via the
  downscale fallback and full-size retention for photo-like gradients.
- Shared encoding behavior for normal and RAW paths (both call sites use the
  capped writer).

## 6. Coalesce cold RAW previews with materialization

Relevant code:

- `src-tauri/services/src/gallery_service.rs:507-546`
- `src-tauri/infra/src/image.rs:229-252`

Recommended `preview_with_priority` flow:

1. Compute the expected preview path from source identity.
2. Return it immediately if it exists, without taking a scheduler slot.
3. On a RAW cache miss, call `schedule_materialize` at the requested priority.
4. Return the resulting `preview_path`.
5. Retain the existing Preview job for non-RAW files.

This gives cold RAW preview and background materialization the same `WorkKey::materialize`, avoiding duplicate RAW decodes while preserving metadata persistence.

Tests:

- A cold synthetic DNG preview succeeds.
- Concurrent preview and materialize calls execute one processor materialization.
- A cached preview bypasses the scheduler.

## 7. Separate grid structure from metadata patches

Relevant code:

- `src/components/Gallery.svelte:383-399`
- `src/stores/galleryStore.ts`
- `src/lib/photoOrder.ts`

Do not use `folderGeneration:length:photosRevision` as the list key: thumbnail patches increment `photosRevision`, so that would scroll to the top after every patch. Generation plus length alone also misses same-length replacements and renames.

Introduce a `structureRevision` that changes only for membership/order changes:

- New scan
- Search/filter/cull changes
- Sort changes
- Path additions, removals, renames, or reordering

Thumbnail and EXIF patches update only the metadata revision. The scroll-reset effect depends on `folderGeneration`, `structureRevision`, and active local filter/sort inputs—not on `photosRevision`.

This removes the per-backend-batch path-string construction without introducing scroll resets during thumbnail backfill.

Tests:

- Thumbnail-only patches preserve scroll position and row identity.
- Same-length path replacement resets structure appropriately.
- Sort/filter changes still reset and measure the grid.

## 8. Key viewer loading by path and resolved source

Relevant code:

- `src/components/ImageModal.svelte:534-662`
- `src/components/SlideshowModal.svelte:158-199`

Use two identities:

- `path`: navigation identity.
- `resolvedSource`: the original or preview URL selected for display.

Rules:

- Same path and same resolved source: no-op.
- New path: restart the loading pipeline.
- Same path with a newly available preview: load only if no usable image is displayed.
- Never replace a loaded full original with a late preview.
- Do not revoke the displayed blob until its replacement is ready or navigation actually changes.

Path-only early returns are incorrect because they prevent late RAW `preview_path` updates. Object-identity-only effects are also incorrect because thumbnail patches recreate photo objects.

Tests:

- A same-path metadata patch does not flicker or refetch the slideshow image.
- A late RAW preview can fill an empty viewer.
- A late preview cannot downgrade a loaded original.
- Rapid navigation still cancels stale applies.

## 9. Abort queued thumbnail ensures and add explicit refresh

Relevant code:

- `src/lib/ensureThumbQueue.ts`
- `src/components/ImageCard.svelte`
- `src/components/common/ImageOperations.ts:43-83`

Pass an `AbortSignal` into `ensureThumbnailPath`:

- Aborting while queued removes the waiter.
- Aborting after acquisition but before invoke releases the slot without invoking.
- Aborting during invoke cannot cancel backend work, but concurrency remains capped.
- `ImageCard` aborts during effect cleanup and only ensures visible cards.

Retain the same-folder reopen optimization, but add an actual Refresh action backed by `loadPath(..., { force: true })`. Merely exposing a helper without a UI action does not provide a recovery path after external edits.

Tests:

- Queued cancellation does not invoke or leak active counts.
- Fast scrolling leaves no growing waiter backlog.
- Forced refresh rescans the current folder; ordinary same-folder reopen remains a no-op.

## 10. Recommended implementation order

1. Hard scheduler bound, typed scheduler errors, panic-safe future construction.
2. Remove stale-thread demotion and verify actual decode-body bounds.
3. Lossy WebP cache v2 and durable failure markers.
4. Cold RAW preview coalescing and cached-preview fast path.
5. Streaming original-image transport and removal of `read_image_bytes`.
6. Frontend structural revision, viewer source state, queue cancellation, and forced refresh.

## 11. Verification and acceptance criteria

Automated:

- [ ] `cargo test -p gallery-core -p infra -p services`
- [ ] Scheduler construction-panic, cancellation, starvation, and live-body-bound regressions.
- [ ] Corrupt-image negative-cache and marker-cleanup tests.
- [ ] Cold/concurrent RAW preview tests.
- [ ] WebP quality/size/cache-version tests.
- [ ] `yarn svelte-check`
- [ ] `node scripts/photo-order.test.mjs`
- [ ] Frontend queue cancellation, grid structure, and viewer transition tests.
- [ ] Formatting and lint checks.

Manual:

- [ ] Repeatedly switch large folders while decodes are blocked; live decode bodies never exceed `max_workers`.
- [ ] New folders wait at most for already-running decodes, never the old queued backlog.
- [ ] No growing stale OS-thread/task count or stale-generation UI events.
- [ ] Large originals open under Vite without `read_image_bytes` or base64 transport.
- [ ] Corrupt files produce stable error cards without decode loops.
- [ ] Cold RAW files open and concurrent preview/materialize work coalesces.
- [ ] Thumbnail backfill does not reset grid scroll or flicker the slideshow.
- [ ] Late previews never replace a loaded original.

## Out-of-scope follow-ups

- JPEG DCT double-open and second resize.
- Background 250 ms/2 s start delay and `wait_until_interactive_idle` polling.
- `notify_one` versus `notify_waiters` optimization.
- Favourites prefix separator and virtualizer `overscan` cache key.
- `revisionFrame` typing and machine-specific `/Pictures` fixtures.
- Temporary-file startup sweep.
- Removal/gating of remaining debug-probe scaffolding.
