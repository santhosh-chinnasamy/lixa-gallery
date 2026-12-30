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

- **Development**: `npm run dev` (starts Vite) or `npm run tauri dev` (starts Tauri dev environment).
- **Build**: `npm run build` (builds the frontend and Rust binary).
- **Testing**: `cd src-tauri && cargo test --workspace` (Rust unit/integration tests).
- **UI Review Screenshots**: `./e2e/ui-review.sh` deterministically captures light/dark UI screenshots and a manifest to `e2e/out/ui-review/`; it is read-only and uses an isolated XDG profile.
- **Linting & Formatting**: 
    - `npm run lint`: Checks formatting.
    - `npm run lint:fix`: Fixes formatting for both TS/Svelte and Rust.
    - `npm run format:rs`: Formats Rust code.
    - `npm run format:ts`: Formats TS and Svelte code.

## Prefer Deterministic Approaches

- Prefer deterministic, reproducible, reusable scripts and existing harnesses (e.g. `e2e/`, unit/integration tests, CLI tools, lockfiles) over ad-hoc manual or LLM-driven interactive steps whenever possible.
- This reduces token usage, avoids flakiness, and keeps workflows repeatable: run the same command again and inspect its artifacts (manifests, logs, screenshots, test output) instead of re-deriving steps interactively.
- Fall back to manual/interactive exploration only when no existing harness covers the case, and turn any reusable procedure you establish into a script or test.

## Progress Updates

- Whenever starting a new piece of work or distinct phase, give the user a brief 1–2 line update describing what is starting and why, so they stay aware of what is happening.

## Durable Fixes (No Long-Term Hacks)

- Do **not** ship hacks, hardcoded allowlists, or band-aid patches as long-term fixes.
- Temporary workarounds or spikes are fine strictly to diagnose, reproduce, or verify a hypothesis — once verified, clean up the workaround and implement a durable, scalable root-cause fix informed by what the workaround proved.

## PR Visual Verification (Screenshots & GIFs)

- **When to attach**: Whenever a PR changes or visibly affects the UI in a way that helps reviewers grasp the change, add **Before** and **After** visuals in the PR description (or in a PR comment if captured after opening). Pure backend/docs/CI PRs skip visuals with a 1-line note (e.g., `No visual changes`).
- **Deterministic capture first**: Capture using `./e2e/ui-review.sh` (setting `LIXA_BIN`, `LIXA_OUT`, `LIXA_THEME`, `LIXA_SCREEN`, and `LIXA_FOLDER` identically for `main` = **Before** and the PR branch = **After**). Do not rely on ad-hoc manual screenshots unless no harness state covers the change; when that happens, extend the harness so future runs stay deterministic.
- **Comparison table format**: Present matched static captures in a Markdown side-by-side table:

    ```markdown
    | View / State | Before (`main`) | After (PR) |
    | --- | --- | --- |
    | Viewer — picked (dark) | ![Before](<url>) | ![After](<url>) |
    ```

- **PNG table vs. GIF threshold**:
    - **Before/After PNG table**: `1–3` affected views/states (max **6 PNGs** total across light/dark; keep individual PNGs under ~500 KB, resizing/optimizing via `magick` if larger).
    - **Compressed GIF walkthrough**: **`4+` affected views/states**, broad redesigns/theme sweeps, or **multi-step interactive flows/transitions** (menus, modals, zoom/pan, slideshow) where static pairs exceed the 6-PNG budget or miss motion. Target **≤ 5 MB** (hard ceiling **10 MB**), **720–960px wide**, **8–12 fps**, built deterministically from captured frames (e.g., `magick` or `ffmpeg`). Pair with at most 1 static key-frame PNG when crisp contrast/pixel inspection matters.
- **Repo hygiene & hosting**: Never commit PR review screenshots or GIFs to `main` or the PR feature branch. Prefer GitHub web attachments or a dedicated orphan asset branch (e.g., `pr-assets`, pinned commit raw URLs on public repos) — and use only synthetic or public CC/CC0 fixtures (e.g., `~/Pictures/load-test/sets/B-mixed-500`), never private user photos. If no upload path is available, state explicitly that captures were generated locally in `e2e/out/` and await upload.

## Local Product Spec Tracker (`product-spec/`)

A local-only product specification lives in `product-spec/` as its own standalone git repository and is excluded from this repository via `.git/info/exclude`.

- **Do NOT commit or force-add `product-spec/` to the main repository.**
- Consult `product-spec/` (especially `06-product-requirements.md`, `08-technical-assessment.md`, `09-product-roadmap.md`, and `10-open-questions.md`) when planning features or prioritizing work against `main`.
- Track spec updates locally using `git -C product-spec status`, `diff`, `log`, and `commit` (see the `product-spec-tracker` skill in `.agents/skills/product-spec-tracker/SKILL.md`).

## Guidelines for AI Contributions

### Svelte 5 (Runes)
- **ALWAYS** use Svelte 5 Runes (`$state`, `$derived`, `$props`, `$effect`) for reactivity. Avoid legacy Svelte 4 syntax unless modifying legacy files.
- Use `Snippet` for reusable UI fragments within components.

### Tauri 2
- Use the Tauri 2 API for filesystem access, dialogs, and window management.
- Backend logic should be implemented in the Rust workspace crates (`src-tauri/gallery-core`, `src-tauri/services`, `src-tauri/infra`) and exposed via `#[tauri::command]` in `src-tauri/src/tauri_api/commands.rs`.

### Styling
- Use Tailwind CSS classes for styling.
- Follow the existing design system for consistency.

### File Operations
- Ensure all file operations are handled safely using Tauri's plugins (e.g., `plugin-fs`, `plugin-dialog`).
