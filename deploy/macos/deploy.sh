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
HEALTH_TIMEOUT="${PAPERCLIP_DEPLOY_HEALTH_TIMEOUT:-240}"   # seconds after a restart
INSTALL_ATTEMPTS="${PAPERCLIP_DEPLOY_INSTALL_ATTEMPTS:-3}"
BACKUP_MAX_AGE="${PAPERCLIP_DEPLOY_BACKUP_MAX_AGE_MINUTES:-90}"  # reuse a finished dump this recent; 0 = always dump
BACKUP_MAX_WAIT="${PAPERCLIP_DEPLOY_BACKUP_MAX_WAIT:-7200}"      # seconds to wait for a dump that is already running
INSTALL_RETRY_DELAY="${PAPERCLIP_DEPLOY_INSTALL_RETRY_DELAY:-600}"
WAIT_INTERVAL="${PAPERCLIP_DEPLOY_WAIT_INTERVAL:-10}"      # seconds between checks on a running deploy or build
QUIET_POLL="${PAPERCLIP_DEPLOY_QUIET_POLL:-30}"            # seconds between checks for a quiet window

# gitmon stops this script on every push. The deploy itself therefore runs as a
# worker in its own process group, which that signal does not reach. Only the
# worker has this set: the revision it deploys, whatever the checkout moves to.
WORKER_SHA="${PAPERCLIP_DEPLOY_WORKER_SHA:-}"
unset PAPERCLIP_DEPLOY_WORKER_SHA
WORKER_RECORD="$PAPERCLIP_HOME/cli/.deploy-worker"
BUILDER_RECORD="$PAPERCLIP_HOME/cli/.deploy-builder"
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

# Block until gitmon restarts us. `sleep` runs in the background and we `wait` on
# it so the TERM trap fires promptly instead of after the sleep.
idle() {
  while true; do
    sleep 3600 &
    wait $!
  done
}
trap 'log "stopping on signal"; exit 0' TERM INT

# A process id alone can be reused, for example after a reboot.
process_started() { LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null; }

# Record in file $1 that process $2 works on revision $3.
record_process() {
  mkdir -p "$(dirname "$1")"
  printf '%s\n%s\n%s\n' "$2" "$(process_started "$2")" "$3" > "$1.$$"
  mv -f "$1.$$" "$1"
}

# Print "<process id> <revision>" from record $1; fail if that process is gone.
live_process() {
  local pid="" started="" sha=""
  [ -f "$1" ] || return 1
  { read -r pid; read -r started; read -r sha; } < "$1" 2>/dev/null || true
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -n "$started" ] && [ "$(process_started "$pid" | sed 's/ *$//')" = "$started" ] || return 1
  echo "$pid $sha"
}

# Let a deploy that an earlier run started finish, then deploy the checkout.
supervise() {
  local running target status=0
  if running=$(live_process "$WORKER_RECORD"); then
    log "the deploy of ${running#* } is still running; waiting for it to finish"
    while live_process "$WORKER_RECORD" >/dev/null; do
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

# True in a quiet window, or when the wait that began at $1 (in $SECONDS) is over.
quiet_or_overdue() {
  local procs recent
  read -r procs recent <<<"$(agent_activity)"
  if [ "$procs" = 0 ] && [ "$recent" = 0 ]; then
    log "quiet window: no agent processes, no run activity for ${QUIET_MINUTES}m"
    return 0
  fi
  [ "$QUIET_MAX_WAIT" != 0 ] && [ $((SECONDS - $1)) -ge "$QUIET_MAX_WAIT" ] || return 1
  log "no quiet window within ${QUIET_MAX_WAIT}s (agents=$procs recent_runs=$recent); proceeding anyway"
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

# Where the installer puts the payload of revision $1.
payload_dir() { echo "$PAPERCLIP_HOME/cli/installs/git/$(printf '%.12s' "$1")"; }

# Run the CLI inside the payload at $1, active or not, with the managed command's Node.
payload_cli() {
  local payload="$1" node_bin
  shift
  node_bin=$(sed -n "s/^exec '\([^']*\)' .*/\1/p" "$PAPERCLIPAI" 2>/dev/null || true)
  [ -x "$node_bin" ] || node_bin=$(command -v node)
  PATH="$(dirname "$node_bin"):$PATH" "$node_bin" "$payload/node_modules/paperclipai/dist/index.js" "$@"
}

# The payload at $1 keeps a marker instead of a binary when the build skipped it.
runner_binary_present() {
  local bin="$1/node_modules/@paperclipai/server/dist/vendor/paperclip-runner/bin"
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

# Copy provider $2's runtimes from the payload at $1 into the payload at $3, and
# print each copied directory. Uses copy-on-write clones where the disk has them.
copy_runtime() {
  local from to source target
  from="$(runtime_assets_dir "$1")/$2"
  to="$(runtime_assets_dir "$3")/$2"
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

# Set up each runtime in $1 (whitespace separated) again in the new payload at $3,
# starting from the copy in the previous payload at $2. Setup checks an existing
# runtime against the new release's own pins, so a copy is used only if it still
# matches; otherwise setup installs it again. A failure never blocks a deploy.
restore_runtimes() {
  local provider copies
  for provider in $1; do
    log "setting up the $provider runtime in the new payload"
    copies=""
    [ -z "$2" ] || copies=$(copy_runtime "$2" "$provider" "$3")
    if [ -n "$copies" ]; then
      if payload_cli "$3" runtime setup "$provider"; then
        log "$provider runtime ready (reused from the previous payload)"
        continue
      fi
      log "the previous $provider runtime does not match this release; installing it again"
      discard_copies "$copies"
    fi
    if payload_cli "$3" runtime setup "$provider"; then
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
  [ -n "$1" ] && [ "$(running_sha || true)" = "$1" ] && nothing_shipped_between "$1" "$2"
}

nothing_shipped_between() {
  local files file
  # Without --no-renames, code moved into tests/ would list only its new path.
  files=$(git -c core.quotePath=true diff --name-only --no-renames "$1" "$2" -- 2>/dev/null) || return 1
  while IFS= read -r file; do
    [ -z "$file" ] || unshipped_path "$file" || return 1
  done <<<"$files"
}

# Build revision $1 and prepare its payload. This never touches the database or the
# service, so it can run while an earlier payload waits for its restart.
build_revision() {
  local target_sha="$1" payload old_payload runtimes build_only="" attempt=1 since=$SECONDS
  payload=$(payload_dir "$target_sha")
  if [ "$BUILD_WHEN" = idle ]; then
    log "waiting for a quiet window before building"
    until quiet_or_overdue "$since"; do sleep "$QUIET_POLL"; done
  fi

  # Cold Rust builds are CPU-heavy, so this runs after the quiet window.
  # The checkout can move to a newer revision while this one builds.
  RUNNER_TOOLCHAIN_FILE="$BUILDER_RECORD.toolchain"
  git show "$target_sha:packages/paperclip-runner/rust-toolchain.toml" > "$RUNNER_TOOLCHAIN_FILE" 2>/dev/null || rm -f "$RUNNER_TOOLCHAIN_FILE"
  if [ "$BUILD_RUNNER" != off ]; then
    [ "$BUILD_RUNNER" = require ] && export PAPERCLIP_RUNNER_REQUIRE_BINARY=1
    if ! ensure_runner_toolchain; then
      if [ "$BUILD_RUNNER" = require ]; then
        log "runner toolchain unavailable and PAPERCLIP_DEPLOY_BUILD_RUNNER=require; not building $target_sha"
        exit 1
      fi
      log "warning: continuing without a runner toolchain; the payload will ship without paperclip-runnerd"
    fi
  fi

  # Read before an older installer switches `current` to the new payload.
  old_payload=$(cd -P "$PAPERCLIP_HOME/cli/current" 2>/dev/null && pwd -P || true)
  runtimes=$(payload_runtimes "$old_payload")

  # An installed CLI from before --build-only switches to the payload right away.
  case "$("$PAPERCLIPAI" install --help 2>/dev/null || true)" in *--build-only*) build_only=--build-only ;; esac
  # shellcheck disable=SC2086 # empty means no argument
  until "$PAPERCLIPAI" install --ref "$target_sha" --repo "$DEPLOY_REPO" --yes $build_only; do
    if [ "$attempt" -ge "$INSTALL_ATTEMPTS" ]; then
      log "install of $target_sha failed after $attempt attempt(s)"
      exit 1
    fi
    if [ "$(git rev-parse HEAD)" != "$target_sha" ]; then
      log "install of $target_sha failed; a newer revision is waiting"
      exit 1
    fi
    attempt=$((attempt + 1))
    log "install failed; attempt $attempt/$INSTALL_ATTEMPTS in ${INSTALL_RETRY_DELAY}s"
    sleep "$INSTALL_RETRY_DELAY"
  done
  if [ ! -d "$payload" ]; then
    log "install finished but there is no payload at $payload"
    exit 1
  fi

  if [ "$BUILD_RUNNER" != off ] && [ -f "$RUNNER_TOOLCHAIN_FILE" ]; then
    if runner_binary_present "$payload"; then
      log "payload includes paperclip-runnerd"
    else
      log "warning: payload has no paperclip-runnerd; native Runner agents cannot start until a build with a Rust toolchain is installed"
    fi
  fi
  restore_runtimes "$runtimes" "$old_payload" "$payload"
}

# The build runs in its own process group, which gitmon and the worker do not signal.
start_builder() {
  building="$1"
  set -m
  build_revision "$1" &
  builder_pid=$!
  set +m
  record_process "$BUILDER_RECORD" "$builder_pid" "$1"
}

# Print the process groups of process $1 and everything below it. One group is not
# enough: pnpm runs each package's build, with its compilers, in a group of its own.
process_groups() {
  ps -Ao pid=,ppid=,pgid= | awk -v root="$1" '
    { parent[$1] = $2; group[$1] = $3 }
    END {
      for (pid in parent) {
        up = pid
        while (up != root && up > 1 && (up in parent)) up = parent[up]
        if (up == root) print group[pid]
      }
    }' | sort -un
}
signal_groups() {
  local group
  for group in $2; do kill "-$1" -- "-$group" 2>/dev/null || true; done
}

# Repeat until nothing new shows up: a process can start another before it stops.
pause_builder() {
  local groups="" known="none"
  [ -n "$building" ] || return 0
  while groups=$(process_groups "$builder_pid") && [ "$groups" != "$known" ]; do
    signal_groups STOP "$groups"
    known="$groups"
  done
}
resume_builder() { [ -z "$building" ] || signal_groups CONT "$(process_groups "$builder_pid")"; }

# End a build that this worker, or an earlier one that was killed, left behind.
# A paused build would otherwise hold the installer's build lock forever.
stop_recorded_builder() {
  local pid groups
  if pid=$(live_process "$BUILDER_RECORD"); then
    building="${pid#* }"
    builder_pid="${pid%% *}"
    # Paused, it cannot start anything that the signals below would miss.
    pause_builder
    groups=$(process_groups "$builder_pid")
    signal_groups TERM "$groups"
    signal_groups CONT "$groups"
    sleep 1
    signal_groups KILL "$groups"
  fi
  rm -f "$BUILDER_RECORD" "$BUILDER_RECORD.toolchain"
}

# Set `next` to the revision to build now, or fail. The worker starts with its own
# revision and then follows the checkout, so pushes during a build become one build.
choose_next() {
  local head current_sha
  if [ -z "$considered" ]; then
    head="$WORKER_SHA"
  else
    head=$(git rev-parse HEAD)
    [ "$head" != "$considered" ] && [ "$head" != "$deferred" ] || return 1
    if [ -n "$ready" ]; then
      # Building ahead must leave `current` on the running payload, which is what a
      # rollback returns to. An older installer has already switched it.
      [ "$BUILD_WHEN" = now ] && [ "$(installed_sha)" != "$ready" ] || return 1
    fi
    if ! git diff --quiet "$WORKER_SHA" "$head" -- deploy/macos/deploy.sh; then
      log "$head changes this script; the next deploy builds it"
      deferred="$head"
      return 1
    fi
  fi
  considered="$head"
  log "checkout HEAD $head: $(git log -1 --format=%s "$head" | cut -c1-80)"
  if [ -n "$ready" ]; then
    if nothing_shipped_between "$ready" "$head"; then
      log "$head changes nothing shipped since $ready; nothing to build"
      return 1
    fi
    log "building $head while $ready waits for its restart"
  else
    current_sha=$(installed_sha)
    if [ "$head" = "$current_sha" ]; then
      log "installed payload already at $head"
      return 1
    fi
    if payload_unaffected "$current_sha" "$head"; then
      log "$head changes nothing shipped since installed payload $current_sha; nothing to deploy"
      return 1
    fi
    log "installed payload is ${current_sha:-unknown}; deploying $head"
  fi
  next="$head"
}

# True once the running build has published its payload. It then only has to set up
# runtimes, and activating another payload would delete it.
newer_payload_published() { [ -n "$building" ] && [ -d "$(payload_dir "$building")" ]; }

# Switch to the payload of $ready and restart the service. The caller has paused any build.
activate_ready() {
  local attempt=1
  while [ "$(installed_sha)" != "$ready" ]; do
    # Without its payload this would be a full build, in the middle of the quiet window.
    if [ ! -d "$(payload_dir "$ready")" ] || [ "$attempt" -gt 3 ]; then
      log "could not switch to the payload of $ready; not restarting"
      return 0
    fi
    [ "$attempt" = 1 ] || sleep "$WAIT_INTERVAL"
    attempt=$((attempt + 1))
    "$PAPERCLIPAI" install --ref "$ready" --repo "$DEPLOY_REPO" --yes || true
  done
  log "restarting $DAEMON_LABEL"
  restart_daemon || log "the restart command failed"
  if wait_healthy; then
    log "deployed $ready; $DAEMON_LABEL healthy"
    return 0
  fi
  log "server not healthy within ${HEALTH_TIMEOUT}s; rolling the payload back"
  "$PAPERCLIPAI" update --rollback --yes || log "rollback command failed"
  restart_daemon || log "restart after rollback failed"
  if wait_healthy; then
    log "ROLLED BACK to $(installed_sha) after a failed deploy of $ready"
  else
    log "server unhealthy after rollback; manual attention needed"
  fi
}

cd "$REPO_ROOT"
[ -n "$WORKER_SHA" ] || supervise

stop_recorded_builder
record_process "$WORKER_RECORD" "$$" "$WORKER_SHA"
trap 'stop_recorded_builder; rm -f "$WORKER_RECORD"' EXIT

# A build that was stopped can leave a staging directory behind; the installer
# never reuses one, so clear old ones.
find "$PAPERCLIP_HOME/cli/installs/git" -maxdepth 1 -name '.*.tmp-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true

next=""         # the revision that choose_next picked
considered=""   # the last revision that choose_next decided on
deferred=""     # a revision left to the next worker
building=""     # the revision being built
builder_pid=""
ready=""        # the built revision that waits for a restart
ready_since=0   # when the first payload since the last restart was ready
backed_up=1     # whether $ready has a database backup

# Build and restart independently: while one payload waits for a quiet window, the
# newest revision builds, and replaces the waiting payload if it is ready first.
while true; do
  if [ -n "$building" ] && ! kill -0 "$builder_pid" 2>/dev/null; then
    if wait "$builder_pid"; then
      if [ -n "$ready" ]; then log "$building replaces $ready, which was still waiting"; else ready_since=$SECONDS; fi
      ready="$building"
      backed_up=0
    else
      log "$building was not built"
    fi
    building=""
    rm -f "$BUILDER_RECORD"
  fi
  if [ -z "$building" ] && choose_next; then start_builder "$next"; fi

  if [ -n "$ready" ]; then
    # Here, not in the build: a restart must never cut off a dump.
    if [ "$backed_up" = 0 ]; then
      log "database backup"
      back_up_database
      backed_up=1
      log "payload $ready built; waiting for a quiet window to restart $DAEMON_LABEL"
    fi
    if ! newer_payload_published && quiet_or_overdue "$ready_since"; then
      pause_builder
      if ! newer_payload_published; then
        activate_ready
        ready=""
      fi
      resume_builder
      continue
    fi
    sleep "$QUIET_POLL"
  elif [ -n "$building" ]; then
    sleep "$WAIT_INTERVAL"
  else
    break
  fi
done
log "nothing more to deploy; waiting for gitmon"
