// Tests the deploy.sh helpers. The Rust toolchain ones run against a fake rustup served
// from a local file:// URL. Nothing is downloaded and no real toolchain is
// installed. Run with: node --test deploy/macos/deploy.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
// `pnpm test:deploy-macos` names only this file.
import "./deploy-worker.test.mjs";
import "./physical-backup.test.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const deployScript = readFileSync(path.join(here, "deploy.sh"), "utf8");

// The helpers sit between install_rustup() and the script's main flow; log()
// is defined earlier. Sourcing deploy.sh itself would run a deploy.
function helperSource() {
  const log = deployScript.match(/^log\(\) .*$/m)?.[0];
  const start = deployScript.indexOf("install_rustup() {");
  const end = deployScript.indexOf('\ncd "$REPO_ROOT"');
  assert.ok(log && start > 0 && end > start, "deploy.sh helper markers moved");
  return `${log}\n${deployScript.slice(start, end)}`;
}

const FAKE_RUSTUP_INIT = `#!/bin/sh
echo run >> "$HOME/init-count"
mkdir -p "$CARGO_HOME/bin"
cat > "$CARGO_HOME/bin/rustup" <<'R'
#!/bin/sh
case "$1 $2" in
  "toolchain list") [ -f "$CARGO_HOME/tc" ] && cat "$CARGO_HOME/tc" ;;
  "toolchain install") echo "$3-x86_64-apple-darwin (default)" > "$CARGO_HOME/tc" ;;
esac
R
printf '#!/bin/sh\\necho "cargo fake $RUSTUP_TOOLCHAIN"\\n' > "$CARGO_HOME/bin/cargo"
printf '#!/bin/sh\\necho "rustc fake"\\n' > "$CARGO_HOME/bin/rustc"
chmod +x "$CARGO_HOME/bin/"*
`;

function fixture({ pin = '[toolchain]\nchannel = "1.97.1"\n', digest = "match" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "deploy-test-"));
  for (const triple of ["x86_64-apple-darwin", "aarch64-apple-darwin"]) {
    const dir = path.join(root, "dist", triple);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "rustup-init"), FAKE_RUSTUP_INIT);
    chmodSync(path.join(dir, "rustup-init"), 0o755);
    const sum = digest === "match"
      ? createHash("sha256").update(FAKE_RUSTUP_INIT).digest("hex")
      : "0".repeat(64);
    // Rust publishes "<hash> *./rustup-init".
    writeFileSync(path.join(dir, "rustup-init.sha256"), `${sum} *./rustup-init\n`);
  }
  const toolchainFile = path.join(root, "rust-toolchain.toml");
  if (pin !== null) writeFileSync(toolchainFile, pin);
  mkdirSync(path.join(root, "home"));
  return { root, toolchainFile };
}

function runBash(root, toolchainFile, body) {
  const script = `
set -euo pipefail
export HOME="${root}/home" RUSTUP_HOME="${root}/home/.rustup" CARGO_HOME="${root}/home/.cargo"
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"
RUSTUP_DIST="file://${root}/dist"
RUNNER_TOOLCHAIN_FILE="${toolchainFile}"
PAPERCLIP_HOME="${root}/ph"
node() { "${process.execPath}" "$@"; }
${helperSource()}
${body}
`;
  return spawnSync("bash", ["-c", script], { encoding: "utf8" });
}

test("installs rustup and the pinned toolchain, then reuses them offline", () => {
  const { root, toolchainFile } = fixture();
  try {
    const result = runBash(root, toolchainFile, `
ensure_runner_toolchain
echo "toolchain=$RUSTUP_TOOLCHAIN"
ensure_runner_toolchain
`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /toolchain=1\.97\.1/);
    assert.match(result.stdout, /runner toolchain: cargo fake 1\.97\.1/);
    // rustup-init ran exactly once across both calls.
    assert.equal(readFileSync(path.join(root, "home", "init-count"), "utf8").trim().split("\n").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects a rustup installer whose checksum does not match", () => {
  const { root, toolchainFile } = fixture({ digest: "mismatch" });
  try {
    const result = runBash(root, toolchainFile, "ensure_runner_toolchain");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /checksum mismatch/);
    assert.throws(() => readFileSync(path.join(root, "home", "init-count")), /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does nothing when the checkout pins no toolchain", () => {
  const { root, toolchainFile } = fixture({ pin: null });
  try {
    const result = runBash(root, toolchainFile, "ensure_runner_toolchain");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not required/);
    assert.throws(() => readFileSync(path.join(root, "home", "init-count")), /ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fails when the pin has no readable channel", () => {
  const { root, toolchainFile } = fixture({ pin: "[toolchain]\nprofile = \"minimal\"\n" });
  try {
    const result = runBash(root, toolchainFile, "ensure_runner_toolchain");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /cannot read the toolchain channel/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runner_binary_present reports the daemon, a missing daemon, and the skipped marker", () => {
  const { root, toolchainFile } = fixture();
  const bin = path.join(root, "ph/cli/current/node_modules/@paperclipai/server/dist/vendor/paperclip-runner/bin");
  const state = (extra = "") => runBash(root, toolchainFile, `${extra}\nif runner_binary_present "${root}/ph/cli/current"; then echo present; else echo absent; fi`).stdout.trim();
  try {
    assert.equal(state(), "absent");
    mkdirSync(path.join(bin, "darwin-x64"), { recursive: true });
    writeFileSync(path.join(bin, "darwin-x64", "paperclip-runnerd"), "");
    assert.equal(state(), "present");
    writeFileSync(path.join(bin, ".paperclip-runnerd-skipped"), "cargo is not available\n");
    assert.equal(state(), "absent");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sets up again only the payload-local runtimes that the previous payload had", () => {
  const { root, toolchainFile } = fixture();
  const vendor = "node_modules/@paperclipai/server/dist/vendor/paperclip-runner/provider-assets";
  const cli = path.join(root, "paperclipai");
  try {
    mkdirSync(path.join(root, "old", vendor, "pi", "darwin-x64"), { recursive: true });
    // An interrupted setup leaves only private staging, which is not a runtime.
    mkdirSync(path.join(root, "old", vendor, "kimi", ".setup-private-x"), { recursive: true });
    mkdirSync(path.join(root, "bare"), { recursive: true });
    writeFileSync(cli, `#!/bin/sh\necho "$*" >> "${root}/calls"\n`);
    chmodSync(cli, 0o755);
    const result = runBash(root, toolchainFile, `
payload_cli() { "${cli}" "$@"; }
restore_runtimes "$(payload_runtimes "${root}/bare")" "${root}/bare" "${root}/new"
restore_runtimes "$(payload_runtimes "${root}/old")" "${root}/old" "${root}/new"
`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path.join(root, "calls"), "utf8"), `${root}/new runtime setup pi\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed runtime setup warns, tries the next runtime and does not stop the deploy", () => {
  const { root, toolchainFile } = fixture();
  const cli = path.join(root, "paperclipai");
  try {
    writeFileSync(cli, '#!/bin/sh\n[ "$4" != pi ]\n');
    chmodSync(cli, 0o755);
    const result = runBash(root, toolchainFile, `payload_cli() { "${cli}" "$@"; }\nrestore_runtimes "pi\nkimi" "" "${root}/new"\necho continued`);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /warning: pi runtime setup failed/);
    assert.match(result.stdout, /kimi runtime ready/);
    assert.match(result.stdout, /continued/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Runs restore_runtimes with a stand-in for setup, which verifies an existing
// runtime and otherwise installs one, as the real command does.
function reuse({ oldRuntime, setup }) {
  const { root, toolchainFile } = fixture();
  const assets = "node_modules/@paperclipai/server/dist/vendor/paperclip-runner/provider-assets/pi";
  const old = path.join(root, "old", assets, "darwin-x64");
  const fresh = path.join(root, "new", assets, "darwin-x64");
  const cli = path.join(root, "paperclipai");
  mkdirSync(path.join(root, "new"));
  if (oldRuntime) {
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, "runtime.js"), oldRuntime);
    chmodSync(path.join(old, "runtime.js"), 0o500);
    symlinkSync("runtime.js", path.join(old, "link.js"));
    mkdirSync(path.join(path.dirname(old), ".setup-private-x"));
  }
  writeFileSync(cli, `#!/bin/sh
out="${fresh}"
if [ -d "$out" ]; then
  echo verify >> "${root}/calls"
  [ "$(cat "$out/runtime.js")" = pinned ] || exit 1
else
  echo install >> "${root}/calls"
  ${setup ?? 'mkdir -p "$out" && printf pinned > "$out/runtime.js"'}
fi
`);
  chmodSync(cli, 0o755);
  const result = runBash(root, toolchainFile, `payload_cli() { "${cli}" "$@"; }\nrestore_runtimes pi "${root}/old" "${root}/new"\necho continued`);
  const calls = readFileSync(path.join(root, "calls"), "utf8").trim().split("\n");
  return { root, old, fresh, result, calls };
}

test("reuses the previous payload's runtime when setup verifies the copy", () => {
  const { root, old, fresh, result, calls } = reuse({ oldRuntime: "pinned" });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ["verify"]);
    assert.match(result.stdout, /pi runtime ready/);
    assert.equal(statSync(path.join(fresh, "runtime.js")).mode & 0o777, 0o500);
    assert.equal(statSync(path.dirname(fresh)).mode & 0o777, 0o700);
    assert.equal(readlinkSync(path.join(fresh, "link.js")), "runtime.js");
    assert.notEqual(statSync(path.join(fresh, "runtime.js")).ino, statSync(path.join(old, "runtime.js")).ino);
    assert.deepEqual(readdirSync(path.dirname(fresh)), ["darwin-x64"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discards a copied runtime that setup rejects, and installs it again", () => {
  const { root, old, fresh, result, calls } = reuse({ oldRuntime: "an older pin" });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ["verify", "install"]);
    assert.match(result.stdout, /pi runtime ready/);
    assert.equal(readFileSync(path.join(fresh, "runtime.js"), "utf8"), "pinned");
    assert.equal(readFileSync(path.join(old, "runtime.js"), "utf8"), "an older pin");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rejected copy is not left behind when the new install also fails", () => {
  const { root, fresh, result, calls } = reuse({ oldRuntime: "an older pin", setup: "exit 1" });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ["verify", "install"]);
    assert.match(result.stdout, /warning: pi runtime setup failed/);
    assert.match(result.stdout, /continued/);
    assert.equal(existsSync(fresh), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installs the runtime when the previous payload is gone", () => {
  const { root, result, calls } = reuse({});
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ["install"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runs a payload's own CLI with the managed command's Node", () => {
  const { root, toolchainFile } = fixture();
  const entry = path.join(root, "new/node_modules/paperclipai/dist/index.js");
  try {
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, "console.log(process.execPath, process.argv.slice(2).join(' '))");
    writeFileSync(path.join(root, "shim"), `#!/bin/sh\nset -eu\nexec '${process.execPath}' '/elsewhere/index.js' "$@"\n`);
    const result = runBash(root, toolchainFile, `PAPERCLIPAI="${root}/shim"\npayload_cli "${root}/new" runtime setup pi`);
    assert.equal(result.stdout, `${process.execPath} runtime setup pi\n`, result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A repository whose first commit is installed, plus a stand-in for /api/health.
function changedRepo(files, { running = "installed" } = {}) {
  const { root, toolchainFile } = fixture();
  const repo = path.join(root, "repo");
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const put = (file, value) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), value);
  };
  mkdirSync(repo);
  git("init", "-q");
  put("server/src/index.ts", "one");
  put("server/src/moved.ts", "a file that is long enough for git to detect as a rename\n".repeat(5));
  git("add", "-A");
  git("commit", "-qm", "installed");
  const installed = git("rev-parse", "HEAD");
  for (const [file, value] of Object.entries(files)) {
    if (value === null) rmSync(path.join(repo, file));
    else put(file, value);
  }
  git("add", "-A");
  git("commit", "-qm", "change", "--allow-empty");
  const target = git("rev-parse", "HEAD");
  const live = running === "installed" ? installed : running;
  const decide = (from = installed) => runBash(root, toolchainFile, `
cd "${repo}"
curl() { printf '%s' '{"status":"ok","commit":"${live}"}'; }
API_BASE=http://127.0.0.1:1
if payload_unaffected "${from}" "${target}"; then echo skip; else echo deploy; fi
`);
  return { root, decide };
}

function decision(files, options, from) {
  const { root, decide } = changedRepo(files, options);
  try {
    const result = decide(from);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n").at(-1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("skips a deploy whose changes never reach the payload", () => {
  assert.equal(decision({
    "tests/release-smoke/onboarding.ts": "x",
    "doc/DATABASE.md": "x",
    ".github/workflows/pr.yml": "x",
    "deploy/macos/deploy.sh": "x",
    "server/src/__tests__/a.ts": "x",
    "ui/src/pages/Page.test.tsx": "x",
    "packages/adapters/codex-local/src/parse.test.ts": "x",
    "AGENTS.md": "x",
  }), "skip");
});

test("deploys when any changed file is shipped or is not recognised", () => {
  for (const file of [
    "server/src/index.ts",
    "skills/paperclip/SKILL.md",
    "skills/paperclip/tests/case.test.ts",
    "packages/skills-catalog/catalog/a.test.ts",
    "packages/paperclip-runner/runner/crates/core/src/lib.rs",
    "packages/paperclip-runner/protocol/__tests__/fixture.json",
    "server/src/onboarding-assets/README.md",
    "pnpm-lock.yaml",
    "README.md",
    "a-new-directory/file.ts",
    "docs-extra/a.md",
  ]) {
    assert.equal(decision({ "tests/a.ts": "x", [file]: "changed" }), "deploy", file);
  }
});

test("deploys when shipped code is deleted or moved into a test directory", () => {
  assert.equal(decision({ "server/src/index.ts": null }), "deploy");
  const moved = "a file that is long enough for git to detect as a rename\n".repeat(5);
  assert.equal(decision({ "server/src/moved.ts": null, "tests/moved.ts": moved }), "deploy");
});

test("deploys when the installed payload is not running or its revision is unknown", () => {
  const files = { "tests/a.ts": "x" };
  assert.equal(decision(files, { running: "f".repeat(40) }), "deploy");
  assert.equal(decision(files, { running: "" }), "deploy");
  assert.equal(decision(files, {}, "e".repeat(40)), "deploy");
  assert.equal(decision(files, {}, ""), "deploy");
});

// Dumps by minutes since they started and, for one still being written, since its last write.
function backUp(dumps, body = "back_up_database") {
  const { root, toolchainFile } = fixture();
  const dir = path.join(root, "backups");
  const instance = path.join(root, "ph/instances/default");
  mkdirSync(dir);
  mkdirSync(instance, { recursive: true });
  writeFileSync(path.join(instance, "config.json"), JSON.stringify({ database: { backup: { dir } } }));
  const pad = (value) => String(value).padStart(2, "0");
  for (const { started, written = 0, suffixes, size = 1 } of dumps) {
    const at = new Date(Date.now() - started * 60_000);
    const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
    for (const suffix of suffixes) {
      const file = path.join(dir, `paperclip-${stamp}${suffix}`);
      writeFileSync(file, "x".repeat(size));
      const time = new Date(Date.now() - written * 60_000);
      utimesSync(file, time, time);
    }
  }
  try {
    const result = runBash(root, toolchainFile, `
INSTANCE_ROOT="${instance}"
BACKUP_DIR="${dir}"
BACKUP_MAX_AGE=90 BACKUP_MAX_WAIT=2 BACKUP_POLL_SECONDS=1
PAPERCLIPAI=cli
cli() { echo '"backupFile": "new dump"'; }
${body}
`);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const FINISHED = [".sql.gz"];

test("reuses the newest finished dump that started recently", () => {
  const output = backUp([{ started: 80, suffixes: FINISHED }, { started: 40, suffixes: FINISHED }]);
  assert.match(output, /using the recent database backup/);
  assert.doesNotMatch(output, /new dump/);
});

test("takes a new dump when none is recent, finished and non-empty", () => {
  for (const dumps of [
    [],
    // Written recently, but its contents are from when it started.
    [{ started: 100, written: 1, suffixes: FINISHED }],
    [{ started: 30, suffixes: FINISHED, size: 0 }],
    // Dumps that died: one from this release, one from before .partial.
    [{ started: 30, written: 20, suffixes: [".sql.gz.partial"] }],
    [{ started: 30, written: 20, suffixes: [".sql", ".sql.gz"] }],
  ]) {
    const output = backUp(dumps);
    assert.match(output, /new dump/, JSON.stringify(dumps));
    assert.doesNotMatch(output, /using the recent|waiting for/, JSON.stringify(dumps));
  }
  assert.match(backUp([{ started: 10, suffixes: FINISHED }], "BACKUP_MAX_AGE=0\nback_up_database"), /new dump/);
});

test("waits for a running dump and reuses it when it finishes", () => {
  const output = backUp([{ started: 20, suffixes: [".sql.gz.partial"] }], `
sleep() { for file in "$BACKUP_DIR"/*.partial; do mv "$file" "\${file%.partial}"; done; }
back_up_database`);
  assert.match(output, /waiting for the running database backup/);
  assert.match(output, /using the recent database backup .*\.sql\.gz\n/);
  assert.doesNotMatch(output, /new dump/);
});

test("stops waiting for a running dump at the limit", () => {
  for (const suffixes of [[".sql.gz.partial"], [".sql", ".sql.gz"]]) {
    const output = backUp([{ started: 20, suffixes }]);
    assert.match(output, /still running after 2s/);
    assert.match(output, /new dump/);
  }
});
