# AGENTS.md - Project Context & Guidelines

This document provides context, technical details, and guidelines for AI assistants (like Gemini, Copilot, Claude, etc.) working on the `lixa-gallery` project.

## Project Overview

`lixa-gallery` is a desktop application built with **Tauri 2** and **Svelte 5** designed for managing, favoriting, and exporting photos. It allows users to browse a folder, select images as favorites, and export them.

## Tech Stack

- **Framework**: [Svelte 5](https://svelte.dev/) (using Runes)
- **Desktop Runtime**: [Tauri 2](https://tauri.app/)
- **Build Tool**: [Vite](https://vitejs.dev/)
- **Styling**: [Tailwind CSS 4](https://tailwindcss.com/)
- **Language**: TypeScript (Frontend), Rust (Backend)
- **UI Components**: [Bits UI](https://bits-ui.com/), [Lucide Svelte](https://lucide.dev/guide/svelte)
- **Package Manager**: Yarn (modern)

## Project Structure

- `src/`: Svelte frontend source code.
- `src-tauri/`: Rust backend and Tauri configuration.
- `assets/`: UI assets, screenshots, and demo media.
- `static/`: Static files served by the web server.
- `components.json`: Configuration for UI components (likely shadcn/ui or similar).

## Development Workflows

- **Development**: `yarn dev` (starts Vite) or `yarn tauri dev` (starts Tauri dev environment).
- **Build**: `yarn build` (type-checks and builds the frontend via `tsc && vite build`).
- **Testing**: `cd src-tauri && cargo test --workspace` (Rust unit/integration tests).
- **UI Review Screenshots**: `./e2e/ui-review.sh` deterministically captures light/dark UI screenshots and a manifest to `e2e/out/ui-review/`; it is read-only and uses an isolated XDG profile.
- **Linting & Formatting**:
    - `yarn lint`: Checks formatting.
    - `yarn lint:fix`: Fixes formatting for both TS/Svelte and Rust.
    - `yarn format:rs`: Formats Rust code.
    - `yarn format:ts`: Formats TS and Svelte code.
    - `yarn design:tokens`: Checks design tokens.
    - `yarn copy:check`: Checks copy.
    - `yarn site:test`: Runs site tests.
- **NixOS / devenv**: Use `direnv exec .` when `node`, `yarn`, `cargo`, or `python3` are not on PATH. On NixOS `yarn tauri build` fails because the AppImage bundler hardcodes `/usr/bin/xdg-open` and `/usr/bin/xdg-mime`; use `nix build .#default` for release builds (and ensure `flake.nix` wraps Mesa/EGL paths when running outside `devenv`).

### CI-Parity Verification Checklist

- **Frontend**:
    - Run `npx svelte-kit sync` before `svelte-check` (especially in fresh worktrees).
    - Run ALL `scripts/*.test.*` suites (not just newly added tests).
    - `yarn site:test`
    - `yarn design:tokens`
    - `yarn copy:check`
    - `prettier --check` on touched JS/TS/Svelte files.
    - `yarn build`
- **Rust**: `cd src-tauri && cargo fmt --check && cargo test --workspace && cargo clippy --workspace --all-targets -- -D warnings`.

## Prefer Deterministic Approaches

- Prefer deterministic, reproducible, reusable scripts and existing harnesses (e.g. `e2e/`, unit/integration tests, CLI tools, lockfiles) over ad-hoc manual or LLM-driven interactive steps whenever possible.
- This reduces token usage, avoids flakiness, and keeps workflows repeatable: run the same command again and inspect its artifacts (manifests, logs, screenshots, test output) instead of re-deriving steps interactively.
- Fall back to manual/interactive exploration only when no existing harness covers the case, and turn any reusable procedure you establish into a script or test.

## Test Fixtures (Licensing & Reuse)

- Use only Creative Commons, copyleft, or `pixls.us` forum images for testing (never proprietary or private user photos).
- Reuse cached fixtures in `~/Pictures/load-test` via `e2e/fixtures/fetch.py` (`--cache` / `--sets`) across branches and worktrees instead of re-downloading.

## Progress Updates

- Whenever starting a new piece of work or distinct phase, give the user a brief 1–2 line update describing what is starting and why, so they stay aware of what is happening.

## Durable Fixes (No Long-Term Hacks)

- Do **not** ship hacks, hardcoded allowlists, or band-aid patches as long-term fixes.
- Temporary workarounds or spikes are fine strictly to diagnose, reproduce, or verify a hypothesis — once verified, clean up the workaround and implement a durable, scalable root-cause fix informed by what the workaround proved.
- Before editing config allowlists or dev-only shims, confirm whether the bug is dev-only or also affects release builds (dev-vs-release parity).

## Git, PR & Release Conventions

- **Branch protection**: `main` requires pull requests (`GH013`); never push directly to `main`.
- **Conventional Commits**: CI enforces `@commitlint` on commits and PR titles (`@commitlint/config-conventional`): header <= 100 chars, blank line before body and before footers (`Relates to #…`, `Closes #…`, `Co-authored-by: …`), **wrap body and footer lines at <= 72 chars** (hard cap 100 chars — never pass long single-line `-m` paragraphs).
- **Local commitlint check**: `.husky/` stays active for non-devenv contributors, while `devenv` users get matching `commit-msg` and `pre-push` `commitlint` hooks via `git-hooks.hooks` in `devenv.nix`; fresh worktrees / non-direnv shells may skip hooks (or lack `core.hooksPath`), so `direnv exec . yarn commitlint --from origin/main` remains available when hooks are skipped before pushing.
- **Verify CI after pushing**: check `gh pr checks <pr>` after opening or force-pushing a PR instead of assuming local checks match CI.
- **Rebase over merge**: Prefer `git rebase origin/main` (or `git merge --ff-only` when local `main` is a direct ancestor) to keep history linear.
- **Contributor PRs**: Check `maintainerCanModify`, preserve the original commit author when rebasing/fixing, push with `--force-with-lease`, and preview review comments before posting.
- **Releases (`release-please`)**: Do NOT use empty commits in PRs to trigger releases (GitHub drops `changed_files: 0` on merge); rely on `release-please-config.json` (e.g., `bump-patch-for-minor-pre-major: false`).
- **Worktree hygiene**: Isolate parallel work in `.worktrees/<slug>` and prune merged worktrees and local branches promptly. Fresh worktrees lack `node_modules` (and `prettier` can create `node_modules/.cache`); remove empty `.cache` before symlinking root `node_modules` for checks, and always `unlink` before committing or removing the worktree. Also check parallel PRs for shared-file overlap (including `scripts/design-guard-baseline.json`).

## PR Visual Verification (Screenshots & GIFs)

- **When to attach**: Whenever a PR changes or visibly affects the UI in a way that helps reviewers grasp the change, add **Before** and **After** visuals in the PR description (or in a PR comment if captured after opening). Pure backend/docs/CI PRs skip visuals with a 1-line note (e.g., `No visual changes`).
- **Deterministic capture first**: Capture using `./e2e/ui-review.sh` (setting `LIXA_BIN`, `LIXA_OUT`, `LIXA_THEME`, `LIXA_SCREEN`, and `LIXA_FOLDER` identically for `main` = **Before** and the PR branch = **After**). Do not rely on ad-hoc manual screenshots unless no harness state covers the change; when that happens, extend the harness so future runs stay deterministic.
- **Release binary for harnesses**: `./e2e/ui-review.sh` / `./e2e/run.sh` require `yarn build` followed by `cargo build --release --features tauri/custom-protocol` (plain `cargo build --release` loads `localhost:1420`).
- **Inspect before posting**: Visually inspect the captured screenshots/GIFs before posting PR tables.
- **Comparison table format**: Present matched static captures in a Markdown side-by-side table:

    ```markdown
    | View / State | Before (`main`) | After (PR) |
    | --- | --- | --- |
    | Viewer — picked (dark) | ![Before](<url>) | ![After](<url>) |
    ```

- **PNG table vs. GIF threshold**:
    - **Before/After PNG table**: `1–3` affected views/states (max **6 PNGs** total across light/dark; keep individual PNGs under ~500 KB, resizing/optimizing via `magick` if larger).
    - **Compressed GIF walkthrough**: **`4+` affected views/states**, broad redesigns/theme sweeps, or **multi-step interactive flows/transitions** (menus, modals, zoom/pan, slideshow) where static pairs exceed the 6-PNG budget or miss motion. Target **≤ 5 MB** (hard ceiling **10 MB**), **720–960px wide**, **8–12 fps**, built deterministically from captured frames (e.g., `magick` or `ffmpeg`). Pair with at most 1 static key-frame PNG when crisp contrast/pixel inspection matters.
- **Repo hygiene & hosting**: Never commit PR review screenshots or GIFs to `main` or the PR feature branch. Prefer GitHub web attachments or a dedicated orphan asset branch (e.g., `pr-assets`, pinned commit raw URLs on public repos) — and use only synthetic or public CC/CC0 fixtures (e.g., `~/Pictures/load-test/sets/B-mixed-500`), never private user photos. Create a new orphan `pr-assets` worktree with `git worktree add --orphan -b pr-assets .worktrees/pr-assets` (never `rm -rf` globbing dotfiles). If no upload path is available, state explicitly that captures were generated locally in `e2e/out/` and await upload.

## Local Product Spec Tracker (`product-spec/`)

A local-only product specification lives in `product-spec/` as its own standalone git repository and is excluded from this repository via `.git/info/exclude`.

- **Do NOT commit or force-add `product-spec/` to the main repository.**
- Consult `product-spec/` (especially `06-product-requirements.md`, `08-technical-assessment.md`, `09-product-roadmap.md`, and `10-open-questions.md`) when planning features or prioritizing work against `main`.
- Track spec updates locally using `git -C product-spec status`, `diff`, `log`, and `commit` (see the `product-spec-tracker` skill in `.agents/skills/product-spec-tracker/SKILL.md`).

## Guidelines for AI Contributions

### Frontend (SvelteKit + Svelte 5)
- **ALWAYS** use Svelte 5 Runes (`$state`, `$derived`, `$props`, `$effect`) for reactivity. Avoid legacy Svelte 4 syntax unless modifying legacy files.
- Use `Snippet` for reusable UI fragments within components.
- **SSG**: Configured with `@sveltejs/adapter-static` and `fallback: "index.html"`; do not use SSR or server-side SvelteKit features.
- **TypeScript**: Use strict typing; use the `@/` alias for `src/` imports.

### Tauri 2
- Use the Tauri 2 API for filesystem access, dialogs, and window management.
- **Command/event flow**: UI action -> `#[tauri::command]` in `src-tauri/src/tauri_api/commands.rs` -> service -> infra/DB. Send background progress (e.g., indexing) via `src-tauri/src/tauri_api/events.rs`.

### Backend (Rust Workspace)
- **Crates**: `gallery-core` (domain models, traits, error types), `infra` (SQLite/`sqlx`, `image` processing, local FS), `services` (business logic coordinating core and infra), `src-tauri` (Tauri commands, events, app state).
- **Errors**: Use `thiserror` in library crates (`gallery-core`, `infra`, `services`); use `anyhow` ONLY in `src-tauri`.
- **Async / DB**: Use `tokio` for async, `async-trait` for traits in `gallery-core`, and `sqlx` with SQLite migrations in `src-tauri/infra/migrations`.

### Database / SQLite
- Use forward-only additive SQLite migrations only; never rewrite an existing migration.
- Keep independent user marks (e.g., `photo_marks` ratings/labels) in tables separate from `cull_flags`, because `cull_flags` deletes rows on `Unflag`.

### Styling
- Use Tailwind CSS v4 classes; avoid inline styles.
- Prefer components in `src/lib/components/ui` (`bits-ui`) and `@lucide/svelte` for icons. Follow the existing design system for consistency.

### Performance & Media Loading
- **Progressive loading**: Return metadata immediately; generate thumbnails in the background.
- **Media transport**: Use the unified Rust loopback media server (`http://127.0.0.1:<port>/m/<token>/...`, see `src/lib/protocolImage.ts`) for both dev and release; `asset://`, `lixa-thumbnail://`, and Vite dev routes are legacy fallback only while the base URL is null.
- **Scaling**: ALWAYS use `DynamicImage::thumbnail()` instead of `resize()` for previews.
- **Indexing & concurrency**: Background indexing must stay strictly sequential with a micro-sleep (e.g., 50ms) between images; cap foreground (sync) processing at 2 concurrent threads.

### File Operations
- Ensure all file operations are handled safely using Tauri's plugins (e.g., `plugin-fs`, `plugin-dialog`).
