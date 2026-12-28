#!/usr/bin/env bash
# Deploy the monitored checkout through the managed Paperclip installer.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PAPERCLIP_HOME="${PAPERCLIP_HOME:-$HOME/.paperclip}"
INSTANCE_ID="${PAPERCLIP_INSTANCE_ID:-default}"
INSTANCE_ROOT="$PAPERCLIP_HOME/instances/$INSTANCE_ID"
PAPERCLIPAI="${PAPERCLIPAI_BIN:-$HOME/.local/bin/paperclipai}"

DEPLOY_REPO="${PAPERCLIP_DEPLOY_REPO:?Set PAPERCLIP_DEPLOY_REPO to the repository owner/name}"
DAEMON_LABEL="${PAPERCLIP_DEPLOY_DAEMON_LABEL:-ing.paperclip.paperclipai}"
DAEMON_PLIST="${PAPERCLIP_DEPLOY_DAEMON_PLIST:-/Library/LaunchDaemons/$DAEMON_LABEL.plist}"
API_BASE="${PAPERCLIP_DEPLOY_API_BASE:?Set PAPERCLIP_DEPLOY_API_BASE to the server bind URL}"
# now  = build as soon as a change lands 
# idle = also wait for a quiet window before building
BUILD_WHEN="${PAPERCLIP_DEPLOY_BUILD_WHEN:-now}"
QUIET_MINUTES="${PAPERCLIP_DEPLOY_QUIET_MINUTES:-2}"      # no run-log writes for this long
QUIET_MAX_WAIT="${PAPERCLIP_DEPLOY_QUIET_MAX_WAIT:-7200}"  # seconds; 0 = wait forever
QUIET_POLL="${PAPERCLIP_DEPLOY_QUIET_POLL:-30}"            # whole seconds between checks for a quiet window
DRAIN_MAX_WAIT="${PAPERCLIP_DEPLOY_DRAIN_MAX_WAIT:-7200}"  # seconds for agent runs to finish before the restart; 0 = wait for a quiet window instead
HEALTH_TIMEOUT="${PAPERCLIP_DEPLOY_HEALTH_TIMEOUT:-240}"   # seconds after a restart
INSTALL_ATTEMPTS="${PAPERCLIP_DEPLOY_INSTALL_ATTEMPTS:-3}"
BACKUP_MAX_AGE="${PAPERCLIP_DEPLOY_BACKUP_MAX_AGE_MINUTES:-90}"  # reuse a finished dump this recent; 0 = always dump
BACKUP_MAX_WAIT="${PAPERCLIP_DEPLOY_BACKUP_MAX_WAIT:-7200}"      # seconds to wait for a dump that is already running
INSTALL_RETRY_DELAY="${PAPERCLIP_DEPLOY_INSTALL_RETRY_DELAY:-600}"
WAIT_INTERVAL="${PAPERCLIP_DEPLOY_WAIT_INTERVAL:-10}"      # seconds between checks on a running deploy or a drain

# gitmon stops this script on every push. The deploy itself therefore runs as a
# worker in its own process group, which that signal does not reach. Only the
# worker has this set: the revision it deploys, whatever the checkout moves to.
WORKER_SHA="${PAPERCLIP_DEPLOY_WORKER_SHA:-}"
unset PAPERCLIP_DEPLOY_WORKER_SHA
WORKER_RECORD="$PAPERCLIP_HOME/cli/.deploy-worker"
# processes that mean an agent turn is in flight (all local adapter lanes)
AGENT_PROCESS_PATTERN="${PAPERCLIP_DEPLOY_AGENT_PATTERN:-claude-agent-acp|acpx-runtime-sidecar|codex-acp|claude --print|codex exec}"

# Native Paperclip Runner (paperclip-runnerd). `paperclipai install --ref` only
# compiles the daemon when `cargo` is on PATH; without it the payload still
# builds but ships no runner binary. So the script keeps a Rust toolchain that
# matches the checkout's pin and exposes it to the installer.
#   auto    = provision the toolchain if the checkout pins one; a failure is
#             logged and the deploy continues without the runner (default)
#   require = a missing toolchain or runner binary blocks the deploy
#   off     = never touch Rust; the payload ships without the runner
BUILD_RUNNER="${PAPERCLIP_DEPLOY_BUILD_RUNNER:-auto}"
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
RUSTUP_DIST="${PAPERCLIP_DEPLOY_RUSTUP_DIST:-https://static.rust-lang.org/rustup/dist}"

log() { printf '[%s] deploy: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

case "$BUILD_RUNNER" in
  auto|require|off) ;;
  *) echo "deploy: PAPERCLIP_DEPLOY_BUILD_RUNNER must be auto, require or off" >&2; exit 2 ;;
esac

# End a deploy. The worker exits. Otherwise block until gitmon restarts us:
# `sleep` runs in the background and we `wait` on it so the TERM trap fires
# promptly instead of after the sleep.
park() {
  log "$1"
  [ -z "$WORKER_SHA" ] || exit 0
  idle
}
idle() {
  while true; do
    sleep 3600 &
    wait $!
  done
}
trap 'log "stopping on signal"; exit 0' TERM INT

# A process id alone can be reused, for example after a reboot.
process_started() { LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null; }

record_worker() {
  mkdir -p "$(dirname "$WORKER_RECORD")"
  printf '%s\n%s\n%s\n' "$$" "$(process_started "$$")" "$WORKER_SHA" > "$WORKER_RECORD.$$"
  mv -f "$WORKER_RECORD.$$" "$WORKER_RECORD"
}

# Print the revision that a live worker is deploying; fail if there is none.
active_worker() {
  local pid="" started="" sha=""
  [ -f "$WORKER_RECORD" ] || return 1
  { read -r pid; read -r started; read -r sha; } < "$WORKER_RECORD" 2>/dev/null || true
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -n "$started" ] && [ "$(process_started "$pid" | sed 's/ *$//')" = "$started" ] || return 1
  echo "$sha"
}

# Let a deploy that an earlier run started finish, then deploy the checkout.
supervise() {
  local running target status=0
  if running=$(active_worker); then
    log "the deploy of $running is still running; waiting for it to finish"
    while active_worker >/dev/null; do
      sleep "$WAIT_INTERVAL" &
      wait $!
    done
  fi
  target=$(git -C "$REPO_ROOT" rev-parse HEAD)
  # Job control gives the worker its own process group. Reading this file again
  # is safe: git replaces a changed file instead of writing into it.
  set -m
  PAPERCLIP_DEPLOY_WORKER_SHA="$target" bash "$REPO_ROOT/deploy/macos/deploy.sh" &
  set +m
  wait $! || status=$?
  [ "$status" = 0 ] || log "the deploy of $target stopped with status $status; waiting for the next push"
  idle
}

installed_sha() {
  local manifest="$PAPERCLIP_HOME/cli/install.json"
  [ -f "$manifest" ] || { echo ""; return; }
  node - "$manifest" "${PAPERCLIP_DEPLOY_REVISION_MAP:-}" <<'NODE'
const fs = require('node:fs');
const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const actual = String(manifest.sha || '');
let effective = actual;
if (process.argv[3]) {
  const aliases = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  if (Object.prototype.hasOwnProperty.call(aliases, actual)) {
    if (!/^[a-f0-9]{40}$/.test(aliases[actual])) throw new Error('Invalid verified revision alias');
    effective = aliases[actual];
    console.error(`deploy: verified history-rewrite equivalence ${actual} -> ${effective}`);
  }
}
process.stdout.write(effective);
NODE
}

# Prints "<agent process count> <run logs written in the last QUIET_MINUTES>".
agent_activity() {
  local procs recent
  procs=$(pgrep -f "$AGENT_PROCESS_PATTERN" | wc -l | tr -d ' ')
  recent=$(find "$INSTANCE_ROOT/data/run-logs" -type f -name '*.ndjson' -mmin "-$QUIET_MINUTES" 2>/dev/null | wc -l | tr -d ' ')
  echo "$procs $recent"
}

# Succeeds when the service no longer has to be left alone: it came back on the
# installed revision $1 after a crash, or it does not come back.
SERVICE_DOWN_SINCE=""
service_needs_no_wait() {
  if healthy; then
    SERVICE_DOWN_SINCE=""
    [ "$(running_sha || true)" = "$1" ] || return 1
    log "$DAEMON_LABEL already restarted on $1"
  else
    SERVICE_DOWN_SINCE="${SERVICE_DOWN_SINCE:-$SECONDS}"
    [ $((SECONDS - SERVICE_DOWN_SINCE)) -ge "$HEALTH_TIMEOUT" ] || return 1
    log "$DAEMON_LABEL has not been healthy for ${HEALTH_TIMEOUT}s; not waiting for agents"
  fi
}

# With $1, the installed revision, the wait also ends when service_needs_no_wait.
wait_for_quiet() {
  local waited=0 procs recent
  while true; do
    if [ -n "${1:-}" ] && service_needs_no_wait "$1"; then
      return 0
    fi
    read -r procs recent <<<"$(agent_activity)"
    if [ "$procs" = 0 ] && [ "$recent" = 0 ]; then
      log "quiet window: no agent processes, no run activity for ${QUIET_MINUTES}m"
      return 0
    fi
    if [ "$QUIET_MAX_WAIT" != 0 ] && [ "$waited" -ge "$QUIET_MAX_WAIT" ]; then
      log "no quiet window within ${QUIET_MAX_WAIT}s (agents=$procs recent_runs=$recent); proceeding anyway"
      return 0
    fi
    sleep "$QUIET_POLL"
    waited=$((waited + QUIET_POLL))
  done
}

# The CLI's own login names the server. That login must be an instance admin.
drain_command() { "$PAPERCLIPAI" instance drain "$@" --json </dev/null; }

# Prints "<draining> <quiescent> <active run count>"; fails if the server gives no answer.
drain_state() {
  local status
  status=$(drain_command status 2>/dev/null) || return 1
  node -e 'const s = JSON.parse(process.argv[1]); console.log(s.draining, s.quiescent, s.activeRuns);' "$status" 2>/dev/null
}

DRAINING=""
lift_drain() {
  [ -n "$DRAINING" ] || return 0
  DRAINING=""
  drain_command stop >/dev/null 2>&1 || log "warning: could not lift the drain; it expires by itself"
}

# Hold new agent runs (they queue) until the running ones finish or DRAIN_MAX_WAIT
# passes. Only the server's memory holds the drain, so the restart ends it.
# $1 is the installed revision, as for wait_for_quiet.
drain_agents() {
  local started=$SECONDS draining quiescent runs=""
  if [ "$DRAIN_MAX_WAIT" = 0 ]; then
    wait_for_quiet "$1"
    return
  fi
  # The margin covers the restart. If this script is killed, the drain still expires.
  if ! drain_command start --ttl "$((DRAIN_MAX_WAIT + 600))" >/dev/null; then
    log "warning: could not start a drain; waiting for a quiet window instead"
    wait_for_quiet "$1"
    return
  fi
  DRAINING=1
  log "draining: new agent runs wait until the restart"
  while true; do
    if service_needs_no_wait "$1"; then
      return 0
    fi
    draining=""
    read -r draining quiescent runs <<<"$(drain_state)" || true
    if [ "$draining" = false ]; then
      DRAINING=""
      log "the drain was stopped; waiting for a quiet window instead"
      wait_for_quiet "$1"
      return
    fi
    if [ "$draining" = true ] && [ "$quiescent" = true ]; then
      log "drained: no agent runs after $((SECONDS - started))s"
      return 0
    fi
    if [ $((SECONDS - started)) -ge "$DRAIN_MAX_WAIT" ]; then
      log "agent runs still active after ${DRAIN_MAX_WAIT}s (runs=${runs:-unknown}); proceeding anyway"
      return 0
    fi
    sleep "$WAIT_INTERVAL"
  done
}

healthy() { curl -s -m 5 "$API_BASE/api/health" | grep -q '"status":"ok"'; }

wait_healthy() {
  local waited=0
  until healthy; do
    sleep 5
    waited=$((waited + 5))
    [ "$waited" -ge "$HEALTH_TIMEOUT" ] && return 1
  done
  return 0
}

# kickstart -k restarts a loaded job with a graceful SIGTERM drain; if the job
# is not loaded (someone booted it out), bootstrap it from the plist instead.
restart_daemon() {
  if sudo -n launchctl print "system/$DAEMON_LABEL" >/dev/null 2>&1; then
    sudo -n launchctl kickstart -k "system/$DAEMON_LABEL"
  else
    log "$DAEMON_LABEL is not loaded; bootstrapping it from $DAEMON_PLIST"
    sudo -n launchctl bootstrap system "$DAEMON_PLIST"
  fi
}

# Install rustup (no toolchain yet) into CARGO_HOME/RUSTUP_HOME. The installer
# binary is checked against the digest Rust publishes beside it.
install_rustup() {
  local triple tmp expected actual
  case "$(uname -s)/$(uname -m)" in
    Darwin/x86_64) triple=x86_64-apple-darwin ;;
    Darwin/arm64) triple=aarch64-apple-darwin ;;
    *) log "no rustup installer for $(uname -sm)"; return 1 ;;
  esac
  tmp=$(mktemp -d) || return 1
  log "installing rustup from $RUSTUP_DIST/$triple"
  if ! curl -fsSL --retry 3 -o "$tmp/rustup-init" "$RUSTUP_DIST/$triple/rustup-init" ||
     ! curl -fsSL --retry 3 -o "$tmp/rustup-init.sha256" "$RUSTUP_DIST/$triple/rustup-init.sha256"; then
    rm -rf "$tmp"; log "rustup download failed"; return 1
  fi
  expected=$(awk '{print $1; exit}' "$tmp/rustup-init.sha256")
  actual=$(shasum -a 256 "$tmp/rustup-init" | awk '{print $1}')
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    rm -rf "$tmp"; log "rustup-init checksum mismatch (expected ${expected:-none}, got $actual)"; return 1
  fi
  chmod 700 "$tmp/rustup-init"
  if ! "$tmp/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none; then
    rm -rf "$tmp"; log "rustup-init failed"; return 1
  fi
  rm -rf "$tmp"
}

# Make `cargo` resolve to the checkout's pinned toolchain for the installer and
# the builds it spawns. Idempotent: with the toolchain already present this
# makes no network calls. Returns non-zero when no working toolchain results.
ensure_runner_toolchain() {
  local channel
  if [ ! -f "$RUNNER_TOOLCHAIN_FILE" ]; then
    log "checkout pins no runner toolchain; the runner build is not required"
    return 0
  fi
  channel=$(sed -n 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$RUNNER_TOOLCHAIN_FILE" | head -1)
  if [ -z "$channel" ]; then
    log "cannot read the toolchain channel from $RUNNER_TOOLCHAIN_FILE"
    return 1
  fi
  if ! command -v cc >/dev/null 2>&1; then
    log "no C compiler/linker on PATH; install the Xcode command line tools"
    return 1
  fi
  export PATH="$CARGO_HOME/bin:$PATH"
  if ! command -v rustup >/dev/null 2>&1; then
    install_rustup || return 1
  fi
  if ! rustup toolchain list | grep -q "^$channel-"; then
    log "installing Rust $channel for the native runner"
    rustup toolchain install "$channel" --profile minimal --component rustfmt --no-self-update || return 1
  fi
  # Selects the toolchain from any directory; the installer builds in a staging
  # tree where the checkout's rust-toolchain.toml would not be found.
  export RUSTUP_TOOLCHAIN="$channel"
  if ! cargo --version >/dev/null 2>&1 || ! rustc --version >/dev/null 2>&1; then
    log "Rust $channel is installed but cargo/rustc do not run"
    return 1
  fi
  log "runner toolchain: $(cargo --version), $(rustc --version)"
}

# The staged payload keeps a marker instead of a binary when the build skipped it.
runner_binary_present() {
  local bin="$PAPERCLIP_HOME/cli/current/node_modules/@paperclipai/server/dist/vendor/paperclip-runner/bin"
  [ -d "$bin" ] && [ ! -e "$bin/.paperclip-runnerd-skipped" ] &&
    [ -n "$(find "$bin" -name paperclip-runnerd -type f 2>/dev/null | head -1)" ]
}

# Pi and Kimi install inside the server package, so a new payload starts without
# them. (Cursor and Antigravity use ~/.paperclip/runtimes, which deploys keep.)
runtime_assets_dir() {
  echo "$1/node_modules/@paperclipai/server/dist/vendor/paperclip-runner/provider-assets"
}

# Print the payload-local runtimes set up in the payload at $1, one per line.
payload_runtimes() {
  local assets provider
  assets=$(runtime_assets_dir "$1")
  for provider in pi kimi; do
    # Setup publishes <provider>/<platform>; dot entries are its lock and staging.
    if [ -n "$(find "$assets/$provider" -mindepth 1 -maxdepth 1 -type d ! -name '.*' 2>/dev/null | head -1)" ]; then
      echo "$provider"
    fi
  done
}

# Copy provider $2's runtimes from the payload at $1 into the active payload, and
# print each copied directory. Uses copy-on-write clones where the disk has them.
copy_runtime() {
  local from to source target
  from="$(runtime_assets_dir "$1")/$2"
  to="$(runtime_assets_dir "$PAPERCLIP_HOME/cli/current")/$2"
  for source in "$from"/*; do
    target="$to/$(basename "$source")"
    [ -d "$source" ] && [ ! -L "$source" ] && [ ! -e "$target" ] || continue
    (umask 077 && mkdir -p "$to") || return 0
    # Not cp: on macOS it changes the mode of a file that a copied symlink points to.
    if node -e '
      const fs = require("node:fs");
      const [source, target] = process.argv.slice(1);
      fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE });
    ' "$source" "$target"; then
      echo "$target"
    else
      discard_copies "$target"
    fi
  done
}

# Remove the copied runtime directories in $1, one per line.
discard_copies() {
  local target
  while IFS= read -r target; do
    [ -n "$target" ] && [ -d "$target" ] || continue
    chmod -R u+w "$target" 2>/dev/null || true
    rm -rf "$target"
  done <<<"$1"
}

# Set up each runtime in $1 (whitespace separated) again in the active payload,
# starting from the copy in the previous payload at $2. Setup checks an existing
# runtime against the new release's own pins, so a copy is used only if it still
# matches; otherwise setup installs it again. A failure never blocks a deploy.
restore_runtimes() {
  local provider copies
  for provider in $1; do
    log "setting up the $provider runtime in the new payload"
    copies=""
    [ -z "$2" ] || copies=$(copy_runtime "$2" "$provider")
    if [ -n "$copies" ]; then
      if "$PAPERCLIPAI" runtime setup "$provider"; then
        log "$provider runtime ready (reused from the previous payload)"
        continue
      fi
      log "the previous $provider runtime does not match this release; installing it again"
      discard_copies "$copies"
    fi
    if "$PAPERCLIPAI" runtime setup "$provider"; then
      log "$provider runtime ready"
    else
      log "warning: $provider runtime setup failed; its agents cannot start until 'paperclipai runtime setup $provider' succeeds"
    fi
  done
}

# True when a changed file can never reach the payload. List only paths that no
# build step reads or packages; an unlisted path counts as shipped.
unshipped_path() {
  case "$1" in
    doc/*|tests/*|rules/*|maps/*|deploy/*|.github/*) return 0 ;;
    AGENTS.md|CONTRIBUTING.md|DESIGN.md|ROADMAP.md|SECURITY.md) return 0 ;;
    # Copied whole into the payload, whatever the file is called.
    packages/*-catalog/*|server/src/onboarding-assets/*|server/src/built-ins/*|server/src/services/scripts/*) return 1 ;;
    server/src/*|ui/src/*|cli/src/*|packages/*/src/*) ;;
    *) return 1 ;;
  esac
  case "$1" in
    */__tests__/*|*.test.ts|*.test.tsx) return 0 ;;
    *) return 1 ;;
  esac
}

# Print "reuse <file>", "running <file>" or "none" for the instance's own dumps.
# A dump's age counts from its start, the moment its contents are from. One still
# being written ends in .partial; releases before that suffix kept a .sql file
# beside the .sql.gz until it was complete. No write for 5 minutes means it died.
dump_state() {
  node - "$INSTANCE_ROOT" "$BACKUP_MAX_AGE" <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [root, maxAgeMinutes] = process.argv.slice(2);
let configured = process.env.PAPERCLIP_DB_BACKUP_DIR;
if (!configured) {
  try { configured = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).database.backup.dir; } catch {}
}
const dir = (configured || path.join(root, 'data/backups')).replace(/^~(?=\/|$)/, os.homedir());
let names = [];
try { names = fs.readdirSync(dir); } catch {}
const present = new Set(names);
const now = Date.now();
let reuse = null;
let running = null;
for (const name of names) {
  const match = name.match(/^paperclip-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)(?:-[0-9a-f-]{36})?\.sql(\.gz)?(\.partial)?$/);
  if (!match || (!match[7] && !match[8])) continue;
  let stat;
  try { stat = fs.statSync(path.join(dir, name)); } catch { continue; }
  if (match[8] || present.has(name.slice(0, -'.gz'.length))) {
    if (now - stat.mtimeMs < 5 * 60_000) running = name;
    continue;
  }
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const startedAt = new Date(year, month - 1, day, hour, minute, second).getTime();
  const age = now - startedAt;
  if (stat.size > 0 && age >= 0 && age <= Number(maxAgeMinutes) * 60_000 && (!reuse || startedAt > reuse.startedAt)) {
    reuse = { name, startedAt };
  }
}
console.log(reuse ? `reuse ${path.join(dir, reuse.name)}` : running ? `running ${path.join(dir, running)}` : 'none');
NODE
}

# Leave a recent dump on disk before the deploy: reuse one, wait for the server's
# running one instead of competing with it, or take a new one.
back_up_database() {
  local state waited=0
  while true; do
    state=$(dump_state) || state=none
    case "$state" in
      reuse\ *)
        log "using the recent database backup ${state#reuse }"
        return 0
        ;;
      running\ *)
        if [ "$waited" -ge "$BACKUP_MAX_WAIT" ]; then
          log "a database backup is still running after ${BACKUP_MAX_WAIT}s; taking another one"
          break
        fi
        [ "$waited" != 0 ] || log "waiting for the running database backup ${state#running }"
        sleep "${BACKUP_POLL_SECONDS:-30}"
        waited=$((waited + ${BACKUP_POLL_SECONDS:-30}))
        ;;
      *) break ;;
    esac
  done
  "$PAPERCLIPAI" db:backup --json 2>/dev/null | grep -E '"backupFile"' || log "warning: backup did not report a file"
}

running_sha() {
  curl -s -m 5 "$API_BASE/api/health" | sed -n 's/.*"commit":"\([a-f0-9]\{40\}\)".*/\1/p'
}

# True when revision $2 would build the same payload as the installed revision $1.
# The service must already run $1: a deploy stopped before its restart still has
# a payload to activate. Any doubt means a normal deploy.
payload_unaffected() {
  local files file
  [ -n "$1" ] && [ "$(running_sha || true)" = "$1" ] || return 1
  # Without --no-renames, code moved into tests/ would list only its new path.
  files=$(git -c core.quotePath=true diff --name-only --no-renames "$1" "$2" -- 2>/dev/null) || return 1
  while IFS= read -r file; do
    [ -z "$file" ] || unshipped_path "$file" || return 1
  done <<<"$files"
}

cd "$REPO_ROOT"
[ -n "$WORKER_SHA" ] || supervise

record_worker
trap 'lift_drain; rm -f "$WORKER_RECORD" "$WORKER_RECORD.toolchain"' EXIT
target_sha="$WORKER_SHA"
current_sha=$(installed_sha)
log "checkout HEAD $target_sha: $(git log -1 --format=%s "$target_sha" | cut -c1-80)"
# The checkout can move to a newer revision while this one deploys.
RUNNER_TOOLCHAIN_FILE="$WORKER_RECORD.toolchain"
git show "$target_sha:packages/paperclip-runner/rust-toolchain.toml" > "$RUNNER_TOOLCHAIN_FILE" 2>/dev/null || rm -f "$RUNNER_TOOLCHAIN_FILE"

if [ "$target_sha" = "$current_sha" ]; then
  park "installed payload already at $target_sha; waiting for gitmon"
fi
if payload_unaffected "$current_sha" "$target_sha"; then
  park "$target_sha changes nothing shipped since installed payload $current_sha; nothing to deploy; waiting for gitmon"
fi
log "installed payload is ${current_sha:-unknown}; deploying $target_sha"

# A build that gitmon interrupted (a second push mid-build) can leave a staging
# directory behind; the installer never reuses one, so clear old ones.
find "$PAPERCLIP_HOME/cli/installs/git" -maxdepth 1 -name '.*.tmp-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true

if [ "$BUILD_WHEN" = idle ]; then
  log "waiting for a quiet window before building"
  wait_for_quiet
fi

# Cold Rust builds are CPU-heavy, so this runs after the quiet window.
if [ "$BUILD_RUNNER" != off ]; then
  [ "$BUILD_RUNNER" = require ] && export PAPERCLIP_RUNNER_REQUIRE_BINARY=1
  if ! ensure_runner_toolchain; then
    if [ "$BUILD_RUNNER" = require ]; then
      park "runner toolchain unavailable and PAPERCLIP_DEPLOY_BUILD_RUNNER=require; payload unchanged; waiting for the next push"
    fi
    log "warning: continuing without a runner toolchain; the payload will ship without paperclip-runnerd"
  fi
fi

log "database backup"
back_up_database

# Read before the install switches `current` to the new payload.
old_payload=$(cd -P "$PAPERCLIP_HOME/cli/current" 2>/dev/null && pwd -P || true)
runtimes=$(payload_runtimes "$old_payload")

attempt=1
until "$PAPERCLIPAI" install --ref "$target_sha" --repo "$DEPLOY_REPO" --yes; do
  if [ "$attempt" -ge "$INSTALL_ATTEMPTS" ]; then
    park "install of $target_sha failed after $attempt attempt(s); payload unchanged; waiting for the next push"
  fi
  if [ "$(git rev-parse HEAD)" != "$target_sha" ]; then
    park "install of $target_sha failed; payload unchanged; a newer revision is waiting"
  fi
  attempt=$((attempt + 1))
  log "install failed; attempt $attempt/$INSTALL_ATTEMPTS in ${INSTALL_RETRY_DELAY}s"
  sleep "$INSTALL_RETRY_DELAY"
done

new_sha=$(installed_sha)
if [ "$new_sha" != "$target_sha" ]; then
  park "install finished but install.json records ${new_sha:-nothing}; not restarting"
fi

if [ "$BUILD_RUNNER" != off ] && [ -f "$RUNNER_TOOLCHAIN_FILE" ]; then
  if runner_binary_present; then
    log "payload includes paperclip-runnerd"
  else
    log "warning: payload has no paperclip-runnerd; native Runner agents cannot start until a build with a Rust toolchain is installed"
  fi
fi

restore_runtimes "$runtimes" "$old_payload"

log "payload $target_sha installed; waiting for agent runs to end before restarting $DAEMON_LABEL"
drain_agents "$target_sha"
if healthy && [ "$(running_sha || true)" = "$target_sha" ]; then
  park "deployed $target_sha; $DAEMON_LABEL healthy; waiting for gitmon"
fi
log "restarting $DAEMON_LABEL"
restart_daemon
DRAINING=""
if wait_healthy; then
  park "deployed $target_sha; $DAEMON_LABEL healthy; waiting for gitmon"
fi

log "server not healthy within ${HEALTH_TIMEOUT}s; rolling the payload back"
"$PAPERCLIPAI" update --rollback --yes || log "rollback command failed"
restart_daemon || log "restart after rollback failed"
if wait_healthy; then
  park "ROLLED BACK to $(installed_sha) after a failed deploy of $target_sha; waiting for gitmon"
fi
park "server unhealthy after rollback; manual attention needed"
