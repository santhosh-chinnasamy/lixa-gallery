#!/usr/bin/env bash
# One-command real-app run.
#   ./e2e/run.sh
# Point it at binaries you already built:
#   LIXA_BIN_PR=.../lixa-gallery LIXA_BIN_DEVELOP=.../lixa-gallery ./e2e/run.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
E2E="$ROOT/e2e"
OUT="${LIXA_OUT:-$E2E/out}"
SETS="${LIXA_SETS:-$E2E/fixtures/sets}"
CACHE="${LIXA_FIXTURE_CACHE:-$E2E/fixtures/cache}"
RUNS="${LIXA_RUNS:-3}"
DISPLAY_NUM="${LIXA_DISPLAY:-:99}"
SCENARIO_TIMEOUT="${LIXA_SCENARIO_TIMEOUT:-600}"
BUDGETS="${LIXA_BUDGETS:-$E2E/budgets.json}"
STRICT_COLD="${LIXA_STRICT_COLD:-0}"
SKIP_BUDGETS="${LIXA_SKIP_BUDGETS:-0}"
SMOKE="${LIXA_SMOKE:-0}"
EXIT_CODE=0

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

tail_log() {
  local file="$1"
  if [[ -f "$file" ]]; then
    log "log tail: ${file}"
    tail -n 40 "$file" >&2 || true
  fi
}

write_env_json() {
  local file="$1" branch="$2" bin="$3"
  local bin_sha="" cpu_cores=""
  if command -v sha256sum >/dev/null 2>&1; then
    bin_sha="$(sha256sum "$bin" | awk '{print $1}')"
  fi
  if command -v nproc >/dev/null 2>&1; then
    cpu_cores="$(nproc)"
  fi
  node -e '
    const fs = require("node:fs");
    const os = require("node:os");
    const [file, branch, bin, binSha256, cpuCores, runs, setsDir, budgetsFile] = process.argv.slice(1);
    fs.writeFileSync(file, JSON.stringify({
      branch,
      bin,
      binSha256: binSha256 || null,
      cpuCores: cpuCores ? Number(cpuCores) : null,
      os: os.platform(),
      arch: os.arch(),
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      nodeVersion: process.version,
      timestamp: new Date().toISOString(),
      runs: Number(runs),
      setsDir,
      budgetsFile,
    }, null, 2) + "\n");
  ' "$file" "$branch" "$bin" "$bin_sha" "$cpu_cores" "$RUNS" "$SETS" "$BUDGETS"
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
  log "cleanup: run.sh exiting status=${status}"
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

log "start: root=${ROOT} out=${OUT} runs=${RUNS} display=${DISPLAY_NUM}"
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
    log "prereq: npm ci selenium-webdriver"
    npm ci --no-audit --no-fund
  else
    log "prereq: npm install selenium-webdriver"
    npm install --no-audit --no-fund
  fi
else
  log "prereq: selenium-webdriver already installed"
fi
chmod +x "$E2E/lib/launch.sh" "$E2E/fixtures/fetch.py" "$E2E/run.sh"
mkdir -p "$OUT"
log "prereq: output directory ready ${OUT}"

if [[ "${LIXA_SKIP_FIXTURES:-0}" != "1" ]]; then
  log "fixtures: download start cache=${CACHE}"
  mkdir -p "$CACHE"
  fetch_args=()
  if [[ -n "${LIXA_LOCK_FILE:-}" ]]; then
    fetch_args+=(--lock-file "$LIXA_LOCK_FILE")
  fi
  if [[ "${LIXA_LOCK_FIXTURES:-0}" == "1" ]]; then
    fetch_args+=(--lock)
  fi
  if [[ "${LIXA_WRITE_LOCK:-0}" == "1" ]]; then
    fetch_args+=(--write-lock)
  fi
  python3 -u "$E2E/fixtures/fetch.py" --cache "$CACHE" --sets "$SETS" ${fetch_args[@]+"${fetch_args[@]}"}
  if [[ "${LIXA_LOCK_FIXTURES:-0}" == "1" ]]; then
    log "fixtures: locked fetch already built sets=${SETS} (skipping --layout-only)"
  else
    log "fixtures: download finished, refreshing layout"
    python3 -u "$E2E/fixtures/fetch.py" --layout-only --cache "$CACHE" --sets "$SETS"
    log "fixtures: layout finished sets=${SETS}"
  fi
else
  if [[ "$SMOKE" == "1" && -n "${LIXA_FOLDER:-}" ]]; then
    log "fixtures: skipped (LIXA_SKIP_FIXTURES=1) smoke folder=${LIXA_FOLDER}"
    if [[ ! -d "$LIXA_FOLDER" ]]; then
      log "fixtures: missing smoke folder ${LIXA_FOLDER}"
      exit 1
    fi
  else
    log "fixtures: skipped (LIXA_SKIP_FIXTURES=1) sets=${SETS}"
    if [[ ! -d "$SETS" ]]; then
      log "fixtures: missing sets directory ${SETS}"
      exit 1
    fi
  fi
fi

log "display: checking Xvfb ${DISPLAY_NUM}"
XVFB_SOCKET="/tmp/.X11-unix/X${DISPLAY_NUM#:}"
if ! xvfb_ready; then
  if [[ -e "$XVFB_SOCKET" || -e "/tmp/.X${DISPLAY_NUM#:}-lock" ]]; then
    log "display: removing stale socket/lock for ${DISPLAY_NUM}"
    rm -f "$XVFB_SOCKET" "/tmp/.X${DISPLAY_NUM#:}-lock"
  fi
  log "display: starting Xvfb ${DISPLAY_NUM}"
  Xvfb "$DISPLAY_NUM" -screen 0 1440x900x24 >"$OUT/xvfb.log" 2>&1 &
  XVFB_PID=$!
  OWNED_PIDS+=("$XVFB_PID")
  echo "$XVFB_PID" >"$OUT/xvfb.pid"
  if ! wait_for_xvfb; then
    log "display: Xvfb did not become ready within 10s (socket ${XVFB_SOCKET})"
    tail_log "$OUT/xvfb.log"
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

export LIXA_E2E_ENV="${LIXA_E2E_ENV:-/tmp/lixa-e2e-current.env}"
export LIXA_LAUNCHER="$E2E/lib/launch.sh"
export TAURI_DRIVER_URL="${TAURI_DRIVER_URL:-http://127.0.0.1:4444/}"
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
    tail_log "$OUT/tauri-driver.log"
    exit 1
  fi
  log "driver: tauri-driver ready"
else
  log "driver: tauri-driver already ready at ${TAURI_DRIVER_URL}"
fi

run_branch() {
  local name="$1" bin="$2"
  if [[ ! -x "$bin" ]]; then
    log "branch ${name}: binary is not executable: ${bin}"
    EXIT_CODE=1
    return 0
  fi
  log "branch start: ${name} bin=${bin} runs=${RUNS}"
  mkdir -p "$OUT/$name"
  write_env_json "$OUT/$name/env.json" "$name" "$bin"
  log "branch ${name}: wrote env.json"
  export LIXA_SCENARIO_FILE="$OUT/$name/scenario.txt"
  log "branch ${name}: resource sampler start -> ${OUT}/${name}/samples.csv"
  LIXA_PROC_NAME="$(basename "$bin")" \
    python3 -u "$E2E/lib/sample.py" "$OUT/$name/samples.csv" "$OUT/$name/xdg" &
  local sampler=$!
  OWNED_PIDS+=("$sampler")
  if [[ "$SMOKE" == "1" ]]; then
    local smoke_folder="${LIXA_FOLDER:-}"
    if [[ -z "$smoke_folder" ]]; then
      if [[ -d "$SETS/E-export" ]]; then
        smoke_folder="$SETS/E-export"
      else
        smoke_folder="$SETS/A-flat-2000"
      fi
    fi
    log "branch ${name}: smoke start folder=${smoke_folder}"
    set +e
    LIXA_BIN="$bin" LIXA_SETS="$SETS" LIXA_OUT="$OUT/$name" LIXA_BRANCH="$name" LIXA_RUNS="$RUNS" \
      LIXA_FOLDER="$smoke_folder" \
      timeout --signal=TERM --kill-after=30s "${SCENARIO_TIMEOUT}s" \
      stdbuf -oL -eL node "$E2E/scenarios/smoke.mjs"
    local smoke_status=$?
    set -e
    log "branch ${name}: stopping resource sampler"
    kill "$sampler" >/dev/null 2>&1 || true
    wait "$sampler" 2>/dev/null || true
    log "branch finish: ${name} smoke exit=${smoke_status}"
    if [[ "$smoke_status" -ne 0 ]]; then
      EXIT_CODE=1
    fi
    log "branch ${name}: smoke mode skipping mid-decode switch and budget check"
    return 0
  fi
  set +e
  # stdbuf keeps scenario start/finish lines visible as they are printed.
  LIXA_BIN="$bin" LIXA_SETS="$SETS" LIXA_OUT="$OUT/$name" LIXA_BRANCH="$name" LIXA_RUNS="$RUNS" \
    timeout --signal=TERM --kill-after=30s "${SCENARIO_TIMEOUT}s" \
    stdbuf -oL -eL node "$E2E/scenarios/run-all.mjs"
  local status=$?
  set -e
  log "branch ${name}: stopping resource sampler"
  kill "$sampler" >/dev/null 2>&1 || true
  wait "$sampler" 2>/dev/null || true
  log "branch finish: ${name} exit=${status}"
  if [[ "$status" -ne 0 ]]; then
    EXIT_CODE=1
  fi
  log "branch ${name}: mid-decode folder switch"
  set +e
  LIXA_BIN="$bin" LIXA_BRANCH="$name" LIXA_OUT="$OUT/$name" LIXA_RUNS="$RUNS" \
    LIXA_FOLDER_A="$SETS/A-flat-2000" LIXA_FOLDER_D="$SETS/D-flat-1000" \
    timeout --signal=TERM --kill-after=30s "${SCENARIO_TIMEOUT}s" \
    stdbuf -oL -eL node "$E2E/scenarios/switch-during-decode.mjs"
  local switch_status=$?
  set -e
  log "branch ${name}: mid-decode switch exit=${switch_status}"
  if [[ "$switch_status" -ne 0 ]]; then
    EXIT_CODE=1
  fi
  if [[ "$SKIP_BUDGETS" == "1" ]]; then
    log "branch ${name}: budget check skipped (LIXA_SKIP_BUDGETS=1)"
  else
    log "branch ${name}: budget check"
    local budget_args=("$OUT/$name" --budgets "$BUDGETS")
    if [[ "$STRICT_COLD" == "1" ]]; then
      budget_args+=(--strict-cold)
    fi
    set +e
    node "$E2E/lib/check_budgets.mjs" "${budget_args[@]}"
    local budget_status=$?
    set -e
    log "branch ${name}: budget check exit=${budget_status}"
    if [[ "$budget_status" -ne 0 ]]; then
      EXIT_CODE=1
    fi
  fi
  return 0
}

if [[ -n "${LIXA_BIN_PR:-}" ]]; then
  run_branch pr "$LIXA_BIN_PR"
fi
if [[ -n "${LIXA_BIN_DEVELOP:-}" ]]; then
  run_branch develop "$LIXA_BIN_DEVELOP"
fi
if [[ -z "${LIXA_BIN_PR:-}${LIXA_BIN_DEVELOP:-}" && -n "${LIXA_BIN:-}" ]]; then
  run_branch "${LIXA_BRANCH:-app}" "$LIXA_BIN"
fi
if [[ -z "${LIXA_BIN_PR:-}${LIXA_BIN_DEVELOP:-}${LIXA_BIN:-}" ]]; then
  log "branch: no LIXA_BIN_PR, LIXA_BIN_DEVELOP, or LIXA_BIN set; nothing to drive"
fi

log "plots: resource chart"
python3 "$E2E/lib/chart.py" "$OUT" || log "plots: chart.py failed"
if [[ -f "$OUT/pr/perf.script" ]]; then
  log "plots: pr flamegraph"
  python3 "$E2E/lib/flame.py" "$OUT/pr/perf.script" "$OUT/pr/flame.svg" || log "plots: pr flamegraph failed"
fi
if [[ -f "$OUT/develop/perf.script" ]]; then
  log "plots: develop flamegraph"
  python3 "$E2E/lib/flame.py" "$OUT/develop/perf.script" "$OUT/develop/flame.svg" || log "plots: develop flamegraph failed"
fi
for script in "$OUT"/*/perf.script; do
  [[ -f "$script" ]] || continue
  branch="$(basename "$(dirname "$script")")"
  if [[ "$branch" != "pr" && "$branch" != "develop" ]]; then
    log "plots: ${branch} flamegraph"
    python3 "$E2E/lib/flame.py" "$script" "$(dirname "$script")/flame.svg" || log "plots: ${branch} flamegraph failed"
  fi
done

log "done: results in ${OUT}"
exit "$EXIT_CODE"
