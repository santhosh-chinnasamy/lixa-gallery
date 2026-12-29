#!/usr/bin/env bash
# Deterministic UI/UX screenshot capture.
#   ./e2e/ui-review.sh
#   LIXA_BIN=.../lixa-gallery LIXA_THEME=light ./e2e/ui-review.sh
#
# Drives a release build under Xvfb/tauri-driver (same pattern as run.sh)
# and writes PNGs plus manifest.json under e2e/out/ui-review (or LIXA_OUT).
# Read-only: only opens LIXA_FOLDER, uses an isolated XDG profile under
# LIXA_OUT/xdg, and never exports/copies/moves/deletes user photos.
# LIXA_FRESH=1 (default) wipes $LIXA_OUT/xdg, screenshots, and manifest
# first so every run starts from a reproducible first-run state.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
E2E="$ROOT/e2e"
BIN="${LIXA_BIN:-$ROOT/src-tauri/target/release/lixa-gallery}"
OUT="${LIXA_OUT:-$E2E/out/ui-review}"
DISPLAY_NUM="${LIXA_DISPLAY:-:99}"
SCREEN="${LIXA_SCREEN:-1440x900x24}"
THEME="${LIXA_THEME:-both}"
TIMEOUT="${LIXA_TIMEOUT:-420}"
FRESH="${LIXA_FRESH:-1}"
SETS="${LIXA_SETS:-}"
if [[ -z "$SETS" ]]; then
  if [[ -d "$HOME/Pictures/load-test/sets" ]]; then
    SETS="$HOME/Pictures/load-test/sets"
  else
    SETS="$E2E/fixtures/sets"
  fi
fi
FOLDER="${LIXA_FOLDER:-}"
if [[ -z "$FOLDER" ]]; then
  if [[ -d "$SETS/B-mixed-500" ]]; then
    FOLDER="$SETS/B-mixed-500"
  elif [[ -d "$SETS/E-export" ]]; then
    FOLDER="$SETS/E-export"
  else
    FOLDER="$SETS/A-flat-2000"
  fi
fi
if [[ -n "${LIXA_NESTED_FOLDER:-}" ]]; then
  NESTED_FOLDER="$LIXA_NESTED_FOLDER"
elif [[ -d "$SETS/C-nested" ]]; then
  NESTED_FOLDER="$SETS/C-nested"
else
  NESTED_FOLDER=""
fi

# Derive the viewport label (e.g. 1440x900) from LIXA_SCREEN (1440x900x24).
if [[ -n "${LIXA_VIEWPORT:-}" ]]; then
  VIEWPORT="$LIXA_VIEWPORT"
else
  IFS='x' read -r _vw _vh _depth <<<"$SCREEN"
  VIEWPORT="${_vw}x${_vh}"
fi

export LIXA_E2E_ENV="${LIXA_E2E_ENV:-/tmp/lixa-e2e-ui-review.env}"
export LIXA_LAUNCHER="$E2E/lib/launch.sh"
export TAURI_DRIVER_URL="${TAURI_DRIVER_URL:-http://127.0.0.1:4444/}"

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

# PIDs started by this script. Never kill unrelated host/VM processes.
OWNED_PIDS=()

cleanup() {
  local status=$?
  log "cleanup: stopping owned background processes"
  if (( ${#OWNED_PIDS[@]} > 0 )); then
    for pid in "${OWNED_PIDS[@]}"; do
      [[ -n "$pid" ]] || continue
      kill -TERM "$pid" >/dev/null 2>&1 || true
      pkill -TERM -P "$pid" >/dev/null 2>&1 || true
    done
    for pid in "${OWNED_PIDS[@]}"; do
      [[ -n "$pid" ]] || continue
      wait "$pid" >/dev/null 2>&1 || true
    done
  fi
  OWNED_PIDS=()
  log "cleanup: ui-review.sh exiting status=${status}"
}
trap cleanup EXIT

start_owned() {
  "$@" &
  OWNED_PIDS+=("$!")
}

xvfb_ready() {
  DISPLAY="$DISPLAY_NUM" xdotool getdisplaygeometry >/dev/null 2>&1
}

wait_for_xvfb() {
  local socket="/tmp/.X11-unix/X${DISPLAY_NUM#:}"
  local i
  for ((i = 0; i < 100; i += 1)); do
    if [[ -S "$socket" ]] && xvfb_ready; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

tauri_driver_ready() {
  node -e '
    const base = process.argv[1].replace(/\/+$/, "");
    fetch(base + "/status", { signal: AbortSignal.timeout(1000) })
      .then((res) => process.exit(res.ok ? 0 : 1))
      .catch(() => process.exit(1));
  ' "$TAURI_DRIVER_URL" >/dev/null 2>&1
}

wait_for_tauri_driver() {
  local i
  for ((i = 0; i < 100; i += 1)); do
    if tauri_driver_ready; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log "prereq missing: ${cmd}"
    exit 1
  fi
  log "prereq ok: ${cmd} ($(command -v "$cmd"))"
}

log "start: root=${ROOT} out=${OUT} display=${DISPLAY_NUM} screen=${SCREEN} theme=${THEME}"

# Fail fast, before starting Xvfb or tauri-driver.
if [[ ! -x "$BIN" ]]; then
  log "LIXA_BIN is not executable: ${BIN}"
  exit 1
fi
if [[ ! -d "$FOLDER" ]]; then
  log "LIXA_FOLDER is not a directory: ${FOLDER} (sets=${SETS})"
  exit 1
fi
case "$THEME" in
  light | dark | both) ;;
  *)
    log "LIXA_THEME must be light, dark, or both (got ${THEME})"
    exit 1
    ;;
esac
case "$FRESH" in
  0 | 1) ;;
  *)
    log "LIXA_FRESH must be 0 or 1 (got ${FRESH})"
    exit 1
    ;;
esac

log "prereq: checking tools"
require_cmd node
require_cmd Xvfb
require_cmd openbox
require_cmd xdotool
require_cmd xclip
require_cmd import
require_cmd npm
require_cmd stdbuf
require_cmd pgrep
require_cmd timeout
require_cmd tauri-driver
require_cmd WebKitWebDriver

log "prereq: node modules"
cd "$E2E"
if [[ ! -d node_modules/selenium-webdriver ]]; then
  if [[ -f package-lock.json ]]; then
    log "prereq: npm ci selenium-webdriver"
    npm ci --no-audit --no-fund
  else
    log "prereq: npm install selenium-webdriver"
    npm install --no-audit --no-fund
  fi
else
  log "prereq: selenium-webdriver already installed"
fi
mkdir -p "$OUT"
log "prereq: output directory ready ${OUT}"
if [[ "$FRESH" == "1" ]]; then
  log "fresh: removing ${OUT}/xdg, ${OUT}/screenshots, ${OUT}/manifest.json"
  rm -rf "$OUT/xdg" "$OUT/screenshots"
  rm -f "$OUT/manifest.json"
else
  log "fresh: disabled (LIXA_FRESH=0), keeping prior profile/screenshots"
fi

log "display: checking Xvfb ${DISPLAY_NUM}"
XVFB_SOCKET="/tmp/.X11-unix/X${DISPLAY_NUM#:}"
if ! xvfb_ready; then
  if [[ -e "$XVFB_SOCKET" || -e "/tmp/.X${DISPLAY_NUM#:}-lock" ]]; then
    log "display: removing stale socket/lock for ${DISPLAY_NUM}"
    rm -f "$XVFB_SOCKET" "/tmp/.X${DISPLAY_NUM#:}-lock"
  fi
  log "display: starting Xvfb ${DISPLAY_NUM} screen=${SCREEN}"
  Xvfb "$DISPLAY_NUM" -screen 0 "$SCREEN" >"$OUT/xvfb.log" 2>&1 &
  XVFB_PID=$!
  OWNED_PIDS+=("$XVFB_PID")
  echo "$XVFB_PID" >"$OUT/xvfb.pid"
  if ! wait_for_xvfb; then
    log "display: Xvfb did not become ready within 10s (socket ${XVFB_SOCKET})"
    tail -n 40 "$OUT/xvfb.log" >&2 || true
    exit 1
  fi
  log "display: Xvfb ready"
else
  log "display: Xvfb ${DISPLAY_NUM} already up"
fi
export DISPLAY="$DISPLAY_NUM"
if [[ -S /run/user/$(id -u)/bus ]]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u)/bus"
  log "display: using session bus"
else
  log "display: no user session bus"
fi
if ! pgrep -x openbox >/dev/null 2>&1; then
  log "display: starting openbox"
  openbox >"$OUT/openbox.log" 2>&1 &
  OWNED_PIDS+=("$!")
else
  log "display: openbox already running"
fi

TAURI_DRIVER_PORT=4444
if [[ "$TAURI_DRIVER_URL" =~ :([0-9]+)(/|$) ]]; then
  TAURI_DRIVER_PORT="${BASH_REMATCH[1]}"
fi

if ! tauri_driver_ready; then
  log "driver: starting tauri-driver on port ${TAURI_DRIVER_PORT} (${TAURI_DRIVER_URL})"
  tauri-driver --port "$TAURI_DRIVER_PORT" >"$OUT/tauri-driver.log" 2>&1 &
  TAURI_DRIVER_PID=$!
  OWNED_PIDS+=("$TAURI_DRIVER_PID")
  echo "$TAURI_DRIVER_PID" >"$OUT/tauri-driver.pid"
  if ! wait_for_tauri_driver; then
    log "driver: tauri-driver did not become ready within 10s at ${TAURI_DRIVER_URL%/}/status"
    tail -n 40 "$OUT/tauri-driver.log" >&2 || true
    exit 1
  fi
  log "driver: tauri-driver ready"
else
  log "driver: tauri-driver already ready at ${TAURI_DRIVER_URL}"
fi

log "capture: folder=${FOLDER} nested_folder=${NESTED_FOLDER:-<none>} bin=${BIN} viewport=${VIEWPORT} timeout=${TIMEOUT}s fresh=${FRESH}"
set +e
LIXA_BIN="$BIN" \
  LIXA_LAUNCHER="$LIXA_LAUNCHER" \
  LIXA_FOLDER="$FOLDER" \
  LIXA_NESTED_FOLDER="$NESTED_FOLDER" \
  LIXA_OUT="$OUT" \
  LIXA_THEME="$THEME" \
  LIXA_VIEWPORT="$VIEWPORT" \
  LIXA_E2E_ENV="$LIXA_E2E_ENV" \
  LIXA_SCENARIO_FILE="${LIXA_SCENARIO_FILE:-$OUT/scenario.txt}" \
  timeout --signal=TERM --kill-after=30s "${TIMEOUT}s" \
  stdbuf -oL -eL node "$E2E/scenarios/ui-review.mjs"
STATUS=$?
set -e
log "capture: ui-review.mjs exit=${STATUS}"

MANIFEST="$OUT/manifest.json"
if [[ -f "$MANIFEST" ]]; then
  COUNT="$(node -e '
    const fs = require("node:fs");
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    console.log((manifest.screenshots || []).length);
  ' "$MANIFEST")"
  log "manifest: ${MANIFEST}"
  log "screenshots: ${COUNT}"
else
  log "manifest missing: ${MANIFEST}"
fi

log "done: status=${STATUS} manifest=${MANIFEST} out=${OUT}"
exit "$STATUS"
