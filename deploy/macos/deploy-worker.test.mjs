// Runs the whole of deploy.sh against stand-in commands, stopped the way gitmon
// stops it. Nothing is built, installed or restarted.
// Run with: node --test deploy/macos/deploy-worker.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const deployScript = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "deploy.sh"), "utf8");

// `start` and `stop` do what gitmon does: run the script in its own process group and send that group SIGTERM.
function deployment() {
  const root = mkdtempSync(path.join(tmpdir(), "deploy-run-"));
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const cli = path.join(home, ".paperclip/cli");
  const log = path.join(root, "log");
  const started = [];
  for (const directory of [path.join(repo, "deploy/macos"), bin, cli, path.join(home, ".paperclip/instances/default/data/run-logs")]) mkdirSync(directory, { recursive: true });
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const command = (name, body) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  const installed = '$(sed -n \'s/.*"sha":"\\([^"]*\\).*/\\1/p\' "$HOME/.paperclip/cli/install.json")';
  command("sudo", `
case "$*" in *kickstart*) ;; *) exit 0 ;; esac
while [ -e "$TEST_ROOT/hold-restart" ]; do touch "$TEST_ROOT/restarting"; sleep 0.1; done
printf %s "${installed}" > "$TEST_ROOT/running"
echo "restarted ${installed}" >> "$TEST_ROOT/log"`);
  // The service is unhealthy on a revision that has "<sha>.sick".
  command("curl", `
running=$(cat "$TEST_ROOT/running" 2>/dev/null)
[ ! -e "$TEST_ROOT/$running.sick" ] || exit 7
printf '{"status":"ok","commit":"%s"}' "$running"`);
  // Agents are busy while "busy" exists.
  command("pgrep", '[ -e "$TEST_ROOT/busy" ] && echo 1');
  // A build blocks until the test creates "<sha>.go"; "<sha>.fail" makes it fail.
  // Like the installer, switching deletes every payload except the last three.
  command("paperclipai", `
[ ! -e "$TEST_ROOT/old-installer" ] && help=--build-only || help=
case "$*" in
  "install --help") echo "$help"; exit 0 ;;
  db:backup*) echo backup >> "$TEST_ROOT/log"; echo '"backupFile": "dump"'; exit 0 ;;
  "update --rollback"*) cp "$TEST_ROOT/previous.json" "$HOME/.paperclip/cli/install.json"; echo rollback >> "$TEST_ROOT/log"; exit 0 ;;
  install*) ;;
  *) exit 0 ;;
esac
cli="$HOME/.paperclip/cli"
payload="$cli/installs/git/$(printf %.12s "$3")"
if [ ! -d "$payload" ]; then
  echo "build $3" >> "$TEST_ROOT/log"
  # As in a real build, the compilers run in a process group of their own.
  set -m
  (while [ -d "$TEST_ROOT" ] && [ ! -e "$TEST_ROOT/$3.go" ]; do echo x >> "$TEST_ROOT/$3.ticks"; sleep 0.1; done) &
  set +m
  wait $!
  [ ! -e "$TEST_ROOT/$3.fail" ] || exit 1
  mkdir -p "$payload"
  echo "built $3" >> "$TEST_ROOT/log"
fi
case "$*" in *--build-only*) [ -n "$help" ] || exit 2; exit 0 ;; esac
[ ! -e "$cli/install.json" ] || cp "$cli/install.json" "$TEST_ROOT/previous.json"
printf '{"sha":"%s"}' "$3" > "$cli/install.json"
find "$cli/installs/git" -mindepth 1 -maxdepth 1 ! -path "$payload" -exec rm -rf {} +`);
  git("init", "-q");
  const commit = (note = "", { file = "note", script = "" } = {}) => {
    writeFileSync(path.join(repo, "deploy/macos/deploy.sh"), `${deployScript}\n# ${script}\n`);
    writeFileSync(path.join(repo, file), note);
    git("add", "-A");
    git("commit", "-qm", note || "first");
    return git("rev-parse", "HEAD");
  };
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return {
    root, cli, commit, lines,
    touch: (name) => writeFileSync(path.join(root, name), ""),
    remove: (name) => rmSync(path.join(root, name)),
    exists: (name) => existsSync(path.join(root, name)),
    ticks: (sha) => (existsSync(path.join(root, `${sha}.ticks`)) ? readFileSync(path.join(root, `${sha}.ticks`), "utf8").length : 0),
    restarts: () => lines().filter((line) => /^restarted|^rollback/.test(line)),
    output: () => (existsSync(path.join(root, "output")) ? readFileSync(path.join(root, "output"), "utf8") : ""),
    start() {
      const child = spawn("bash", ["-c", 'exec bash "$0" >> "$TEST_ROOT/output" 2>&1', path.join(repo, "deploy/macos/deploy.sh")], {
        detached: true, stdio: "ignore",
        env: {
          HOME: home, TEST_ROOT: root, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
          PAPERCLIPAI_BIN: path.join(bin, "paperclipai"), PAPERCLIP_DEPLOY_REPO: "o/r", PAPERCLIP_DEPLOY_API_BASE: "http://127.0.0.1:1",
          PAPERCLIP_DEPLOY_BUILD_RUNNER: "off", PAPERCLIP_DEPLOY_INSTALL_RETRY_DELAY: "0", PAPERCLIP_DEPLOY_WAIT_INTERVAL: "0.2",
          PAPERCLIP_DEPLOY_QUIET_POLL: "0.2", PAPERCLIP_DEPLOY_HEALTH_TIMEOUT: "1",
        },
      });
      started.push(child);
      return child;
    },
    async stop(child) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      process.kill(-child.pid, "SIGTERM");
      const result = await Promise.race([exited.then(() => "exited"), delay(4000, "still running")]);
      assert.equal(result, "exited", "gitmon kills the group after 5 seconds");
    },
    async until(condition, what) {
      for (let i = 0; i < 200; i += 1) {
        if (condition()) return;
        await delay(100);
      }
      assert.fail(`timed out waiting for ${what}\n${lines().join("\n")}\n${existsSync(path.join(root, "output")) ? readFileSync(path.join(root, "output"), "utf8") : ""}`);
    },
    cleanup() {
      const groups = started.map((child) => child.pid);
      for (const record of [".deploy-worker", ".deploy-builder"].map((name) => path.join(cli, name))) {
        const [pid, since] = existsSync(record) ? readFileSync(record, "utf8").split("\n") : [];
        // Only a worker's own record names a group that this test may stop.
        if (since && !since.endsWith(" 1970")) groups.push(Number(pid));
      }
      for (const group of groups) {
        try { process.kill(-group, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function withDeployment(body) {
  const run = deployment();
  try { await body(run); } finally { run.cleanup(); }
}
// What gitmon does for a push: stop the script, move the checkout, start it again.
async function push(run, gitmon, ...commit) {
  await run.stop(gitmon);
  const sha = run.commit(...commit);
  return [sha, run.start()];
}
const has = (run, line) => () => run.lines().includes(line);

test("pushes during a build become one build of the newest revision", () => withDeployment(async (run) => {
  const first = run.commit("one");
  let gitmon = run.start();
  await run.until(has(run, `build ${first}`), "the first build");
  let second, third;
  [second, gitmon] = await push(run, gitmon, "two");
  await run.until(() => run.output().includes("waiting for it to finish"), "the second run to wait");
  [third, gitmon] = await push(run, gitmon, "three");
  await delay(600);
  assert.deepEqual(run.lines(), [`build ${first}`]);
  for (const sha of [first, second, third]) run.touch(`${sha}.go`);
  await run.until(has(run, `restarted ${third}`), "the last restart");
  assert.deepEqual(run.lines().filter((line) => line.startsWith("build ")), [`build ${first}`, `build ${third}`]);
}));

test("a build that finishes before a quiet window replaces the waiting payload", () => withDeployment(async (run) => {
  run.touch("busy");
  const first = run.commit("one");
  run.touch(`${first}.go`);
  const gitmon = run.start();
  await run.until(() => run.output().includes(`payload ${first} built; waiting`), "the first payload to wait");
  const [second] = await push(run, gitmon, "two");
  await run.until(has(run, `build ${second}`), "the second build to start during the wait");
  run.touch(`${second}.go`);
  await run.until(() => run.output().includes(`payload ${second} built; waiting`), "the second payload to wait");
  assert.deepEqual(run.restarts(), []);
  run.remove("busy");
  await run.until(has(run, `restarted ${second}`), "the restart");
  await run.until(() => run.output().includes("nothing more to deploy"), "the end");
  assert.deepEqual(run.restarts(), [`restarted ${second}`]);
}));

test("a restart pauses the build that runs beside it, then the build goes on", () => withDeployment(async (run) => {
  run.touch("busy");
  run.touch("hold-restart");
  const first = run.commit("one");
  run.touch(`${first}.go`);
  const gitmon = run.start();
  await run.until(() => run.output().includes(`payload ${first} built; waiting`), "the first payload to wait");
  const [second] = await push(run, gitmon, "two");
  await run.until(() => run.ticks(second) > 2, "the second build to make progress");
  run.remove("busy");
  await run.until(() => run.exists("restarting"), "the restart to begin");
  const during = run.ticks(second);
  await delay(700);
  assert.equal(run.ticks(second), during, "the build ran during the restart");
  run.remove("hold-restart");
  await run.until(() => run.ticks(second) > during, "the build to go on");
  run.touch(`${second}.go`);
  await run.until(has(run, `restarted ${second}`), "the second restart");
  assert.deepEqual(run.restarts(), [`restarted ${first}`, `restarted ${second}`]);
  assert.deepEqual(run.lines().filter((line) => line.startsWith("build ")), [`build ${first}`, `build ${second}`]);
}));

test("a rollback returns to the revision that ran before, not to one that never ran", () => withDeployment(async (run) => {
  const first = run.commit("one");
  run.touch(`${first}.go`);
  let gitmon = run.start();
  await run.until(() => run.output().includes("nothing more to deploy"), "the first deploy");
  run.touch("busy");
  let second, third;
  [second, gitmon] = await push(run, gitmon, "two");
  run.touch(`${second}.go`);
  await run.until(() => run.output().includes(`payload ${second} built; waiting`), "the second payload to wait");
  [third, gitmon] = await push(run, gitmon, "three");
  run.touch(`${third}.sick`);
  run.touch(`${third}.go`);
  await run.until(() => run.output().includes(`payload ${third} built; waiting`), "the third payload to wait");
  run.remove("busy");
  await run.until(() => run.output().includes("ROLLED BACK"), "the rollback");
  assert.deepEqual(run.restarts(), [`restarted ${first}`, `restarted ${third}`, "rollback", `restarted ${first}`]);
}));

test("a failed build ahead does not stop the waiting restart", () => withDeployment(async (run) => {
  run.touch("busy");
  const first = run.commit("one");
  run.touch(`${first}.go`);
  const gitmon = run.start();
  await run.until(() => run.output().includes(`payload ${first} built; waiting`), "the first payload to wait");
  const [second] = await push(run, gitmon, "broken");
  run.touch(`${second}.fail`);
  run.touch(`${second}.go`);
  await run.until(() => run.output().includes(`${second} was not built`), "the failure");
  run.remove("busy");
  await run.until(has(run, `restarted ${first}`), "the restart");
}));

test("a push that ships nothing is not built while a payload waits", () => withDeployment(async (run) => {
  run.touch("busy");
  const first = run.commit("one");
  run.touch(`${first}.go`);
  const gitmon = run.start();
  await run.until(() => run.output().includes(`payload ${first} built; waiting`), "the first payload to wait");
  const [second] = await push(run, gitmon, "docs", { file: "AGENTS.md" });
  await run.until(() => run.output().includes(`${second} changes nothing shipped`), "the decision");
  run.remove("busy");
  await run.until(has(run, `restarted ${first}`), "the restart");
  assert.equal(run.lines().includes(`build ${second}`), false);
}));

for (const [name, setUp, change] of [
  ["changes this script", () => {}, { script: "changed" }],
  ["needs an installer that cannot build ahead", (run) => run.touch("old-installer"), {}],
]) {
  test(`a push that ${name} waits for the restart`, () => withDeployment(async (run) => {
    setUp(run);
    run.touch("busy");
    const first = run.commit("one");
    run.touch(`${first}.go`);
    const gitmon = run.start();
    await run.until(() => run.output().includes(`payload ${first} built; waiting`), "the first payload to wait");
    const [second] = await push(run, gitmon, "two", change);
    run.touch(`${second}.go`);
    await delay(1000);
    assert.equal(run.lines().includes(`build ${second}`), false);
    run.remove("busy");
    await run.until(has(run, `restarted ${second}`), "the second restart");
    assert.deepEqual(run.restarts(), [`restarted ${first}`, `restarted ${second}`]);
  }));
}

test("stopping the worker stops its build, and a build left by a killed worker is cleared", () => withDeployment(async (run) => {
  const pid = (name) => Number(readFileSync(path.join(run.cli, name), "utf8").split("\n")[0]);
  const alive = (group) => { try { process.kill(-group, 0); return true; } catch { return false; } };
  const first = run.commit("one");
  let gitmon = run.start();
  await run.until(() => run.ticks(first) > 0, "the first build");
  let builder = pid(".deploy-builder");
  process.kill(-pid(".deploy-worker"), "SIGTERM");
  await run.until(() => !existsSync(path.join(run.cli, ".deploy-worker")), "the worker to end");
  assert.equal(alive(builder), false, "the build outlived its worker");
  const stopped = run.ticks(first);
  await delay(500);
  assert.equal(run.ticks(first), stopped, "a compiler outlived its build");

  let second;
  [second, gitmon] = await push(run, gitmon, "two");
  await run.until(() => run.ticks(second) > 0, "the second build");
  builder = pid(".deploy-builder");
  process.kill(-pid(".deploy-worker"), "SIGKILL");
  const [third] = await push(run, gitmon, "three");
  await run.until(has(run, `build ${third}`), "the third build");
  assert.equal(alive(builder), false);
  const cleared = run.ticks(second);
  await delay(500);
  assert.equal(run.ticks(second), cleared, "a compiler outlived its build");
}));

test("a worker killed during a restart leaves no paused build that blocks the next one", () => withDeployment(async (run) => {
  run.touch("busy");
  run.touch("hold-restart");
  const first = run.commit("one");
  run.touch(`${first}.go`);
  let gitmon = run.start();
  await run.until(() => run.output().includes(`payload ${first} built; waiting`), "the first payload to wait");
  let second;
  [second, gitmon] = await push(run, gitmon, "two");
  await run.until(() => run.ticks(second) > 0, "the second build");
  run.remove("busy");
  await run.until(() => run.exists("restarting"), "the restart to begin");
  process.kill(-Number(readFileSync(path.join(run.cli, ".deploy-worker"), "utf8").split("\n")[0]), "SIGKILL");
  run.remove("hold-restart");
  const [third] = await push(run, gitmon, "three");
  run.touch(`${third}.go`);
  await run.until(has(run, `restarted ${third}`), "the last restart");
  const cleared = run.ticks(second);
  await delay(500);
  assert.equal(run.ticks(second), cleared, "a compiler outlived its build");
}));

test("a failing revision is not retried once a newer one is waiting", async () => {
  const run = deployment();
  try {
    const first = run.commit("broken");
    run.touch(`${first}.fail`);
    const gitmon = run.start();
    await run.until(has(run, `build ${first}`), "the first build");
    await run.stop(gitmon);
    const second = run.commit("fixed");
    run.touch(`${second}.go`);
    run.start();
    run.touch(`${first}.go`);
    await run.until(has(run, `restarted ${second}`), "the restart");
    assert.deepEqual(run.lines(), [`build ${first}`, `build ${second}`, `built ${second}`, "backup", `restarted ${second}`]);
  } finally {
    run.cleanup();
  }
});

test("a record left by a dead or unrelated process does not block a deploy", async () => {
  for (const record of ["999999\nThu Jan  1 00:00:00 1970\n", `${process.pid}\nThu Jan  1 00:00:00 1970\n`, "junk\n", ""]) {
    const run = deployment();
    try {
      const sha = run.commit("one");
      run.touch(`${sha}.go`);
      writeFileSync(path.join(run.cli, ".deploy-worker"), record);
      run.start();
      await run.until(() => run.lines().includes(`restarted ${sha}`), "the restart");
      await run.until(() => !existsSync(path.join(run.cli, ".deploy-worker")), "the record to be removed");
    } finally {
      run.cleanup();
    }
  }
});
