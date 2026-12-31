#!/usr/bin/env bash
# Deterministic spec-acceptance runner.
#   LIXA_BIN=... ./e2e/spec-acceptance.sh
#
# Env vars:
#   LIXA_BIN           app binary (default: $ROOT/src-tauri/target/release/lixa-gallery)
#   LIXA_OUT           output dir (default: $E2E/out/spec-acceptance; relative paths
#                      resolve against $PWD before cd "$E2E", never e2e/e2e/out)
#   LIXA_DISPLAY       X display (default: :99)
#   LIXA_SCREEN        Xvfb screen (default: 1440x900x24)
#   LIXA_TIMEOUT       scenario timeout in seconds (default: 480)
#   LIXA_FRESH         1 (default) wipes xdg/screenshots/fixtures/spec-report.json
#                      under LIXA_OUT before running; 0 keeps prior output
#   TAURI_DRIVER_URL   tauri-driver base URL (default: http://127.0.0.1:4444/)
#
# Generates deterministic fixtures, then drives scenarios/spec-acceptance.mjs
# under Xvfb/openbox/tauri-driver (same lifecycle pattern as ui-review.sh)
# and writes spec-report.json under LIXA_OUT.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
E2E="$ROOT/e2e"
BIN="${LIXA_BIN:-$ROOT/src-tauri/target/release/lixa-gallery}"
OUT="${LIXA_OUT:-$E2E/out/spec-acceptance}"
DISPLAY_NUM="${LIXA_DISPLAY:-:99}"
SCREEN="${LIXA_SCREEN:-1440x900x24}"
TIMEOUT="${LIXA_TIMEOUT:-480}"
FRESH="${LIXA_FRESH:-1}"

# Resolve relative paths against $PWD BEFORE cd "$E2E" below, so a relative
# LIXA_OUT never lands in e2e/e2e/out after the cd.
case "$BIN" in
  /*) ;;
  *) BIN="$PWD/$BIN" ;;
esac
case "$OUT" in
  /*) ;;
  *) OUT="$PWD/$OUT" ;;
esac

export LIXA_E2E_ENV="${LIXA_E2E_ENV:-/tmp/lixa-e2e-spec-acceptance.env}"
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
  log "cleanup: spec-acceptance.sh exiting status=${status}"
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

log "start: root=${ROOT} out=${OUT} display=${DISPLAY_NUM} screen=${SCREEN} timeout=${TIMEOUT}s fresh=${FRESH}"

# Fail fast, before starting Xvfb or tauri-driver.
if [[ ! -x "$BIN" ]]; then
  log "LIXA_BIN is not executable: ${BIN}"
  exit 1
fi
case "$FRESH" in
  0 | 1) ;;
  *)
    log "LIXA_FRESH must be 0 or 1 (got ${FRESH})"
    exit 1
    ;;
esac

log "prereq: checking tools"
require_cmd node
require_cmd python3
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
    log "prereq: npm ci"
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
  log "fresh: removing ${OUT}/xdg, ${OUT}/screenshots, ${OUT}/fixtures, ${OUT}/spec-report.json"
  rm -rf "$OUT/xdg" "$OUT/screenshots" "$OUT/fixtures"
  rm -f "$OUT/spec-report.json"
else
  log "fresh: disabled (LIXA_FRESH=0), keeping prior profile/output"
fi

log "fixtures: generating deterministic spec suite -> ${OUT}/fixtures"
python3 "$E2E/fixtures/generate-spec-suite.py" --out "$OUT/fixtures" --force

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

log "run: spec-acceptance.mjs bin=${BIN} fixtures=${OUT}/fixtures timeout=${TIMEOUT}s fresh=${FRESH}"
set +e
LIXA_BIN="$BIN" \
  LIXA_LAUNCHER="$LIXA_LAUNCHER" \
  LIXA_FIXTURES="$OUT/fixtures" \
  LIXA_OUT="$OUT" \
  LIXA_E2E_ENV="$LIXA_E2E_ENV" \
  LIXA_SCENARIO_FILE="$OUT/scenario.txt" \
  timeout --signal=TERM --kill-after=30s "${TIMEOUT}s" stdbuf -oL -eL node "$E2E/scenarios/spec-acceptance.mjs"
STATUS=$?
set -e
log "run: spec-acceptance.mjs exit=${STATUS}"

REPORT="$OUT/spec-report.json"
if [[ -f "$REPORT" ]]; then
  SUMMARY="$(node -e '
    const fs = require("node:fs");
    const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    function countFromBag(bag) {
      if (!bag || typeof bag !== "object") return null;
      const pick = (keys) => {
        for (const k of keys) if (typeof bag[k] === "number") return bag[k];
        return null;
      };
      const pass = pick(["pass", "passed"]);
      const fail = pick(["fail", "failed", "failure", "failures"]);
      const skip = pick(["skip", "skipped"]);
      if (pass === null && fail === null && skip === null) return null;
      return [pass, fail, skip];
    }
    let counts = countFromBag(report.summary) || countFromBag(report.counts);
    if (!counts) {
      const coll = report.checks ?? report.results ?? report.tests ?? report.cases ?? report.scenarios ?? null;
      let entries = [];
      if (Array.isArray(coll)) entries = coll;
      else if (coll && typeof coll === "object") {
        entries = Object.entries(coll).map(([name, v]) =>
          v && typeof v === "object" ? { name, ...v } : { name, status: v });
      }
      let pass = 0, fail = 0, skip = 0;
      for (const e of entries) {
        const status = String((e && e.status) ?? "").toLowerCase();
        if (e && e.skipped === true) skip += 1;
        else if (status === "skip" || status === "skipped") skip += 1;
        else if ((e && e.pass === true) || status === "pass" || status === "passed") pass += 1;
        else if ((e && e.pass === false) || status === "fail" || status === "failed" || status === "error") fail += 1;
      }
      if (entries.length === 0 && typeof report.pass === "boolean") {
        pass = report.pass ? 1 : 0;
        fail = report.pass ? 0 : 1;
      }
      counts = [pass, fail, skip];
    }
    console.log("pass=" + (counts[0] ?? "?") + " fail=" + (counts[1] ?? "?") + " skip=" + (counts[2] ?? "?"));
  ' "$REPORT" 2>/dev/null || true)"
  if [[ -n "$SUMMARY" ]]; then
    log "spec-report: ${REPORT} ${SUMMARY}"
  else
    log "spec-report: ${REPORT} (could not parse pass/fail/skip counts)"
  fi
else
  log "spec-report missing: ${REPORT}"
fi

log "done: status=${STATUS} report=${REPORT} out=${OUT}"
exit "$STATUS"
