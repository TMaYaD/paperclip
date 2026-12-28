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
  command("sudo", 'case "$*" in *kickstart*) echo "restarted" >> "$TEST_ROOT/log" ;; esac');
  // The service reports the revision in "running" and is down while "down" exists.
  command("curl", '[ ! -e "$TEST_ROOT/down" ] || exit 7; printf \'{"status":"ok","commit":"%s"}\' "$(cat "$TEST_ROOT/running" 2>/dev/null)"');
  // Agents are busy while "busy" exists.
  command("pgrep", '[ -e "$TEST_ROOT/busy" ] && echo 1');
  // An install blocks until the test creates "<sha>.go"; "<sha>.fail" makes it fail.
  command("paperclipai", `
[ "$1" != update ] || echo rollback >> "$TEST_ROOT/log"
# A drain fails while "no-drain" exists. Runs are active while "busy" exists.
if [ "$1 $2" = "instance drain" ]; then
  [ ! -e "$TEST_ROOT/no-drain" ] || exit 1
  case "$3" in
    start) echo "$5" > "$TEST_ROOT/draining"; echo "drain $5" >> "$TEST_ROOT/drains" ;;
    stop) rm -f "$TEST_ROOT/draining"; echo lifted >> "$TEST_ROOT/drains" ;;
    status)
      draining=false; [ ! -e "$TEST_ROOT/draining" ] || draining=true
      quiescent=true; runs=0; [ ! -e "$TEST_ROOT/busy" ] || { quiescent=false; runs=2; }
      printf '{"draining":%s,"quiescent":%s,"activeRuns":%s}' "$draining" "$quiescent" "$runs" ;;
  esac
  exit 0
fi
[ "$1" = install ] || exit 0
echo "install $3" >> "$TEST_ROOT/log"
while [ ! -e "$TEST_ROOT/$3.go" ]; do sleep 0.1; done
[ ! -e "$TEST_ROOT/$3.fail" ] || exit 1
printf '{"sha":"%s"}' "$3" > "$HOME/.paperclip/cli/install.json"
echo "installed $3" >> "$TEST_ROOT/log"`);
  git("init", "-q");
  const commit = (note = "") => {
    writeFileSync(path.join(repo, "deploy/macos/deploy.sh"), `${deployScript}\n# ${note}\n`);
    writeFileSync(path.join(repo, "note"), note);
    git("add", "-A");
    git("commit", "-qm", note || "first");
    return git("rev-parse", "HEAD");
  };
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return {
    root, cli, commit, lines,
    drains: () => (existsSync(path.join(root, "drains")) ? readFileSync(path.join(root, "drains"), "utf8").trim().split("\n") : []),
    touch: (name, text = "") => writeFileSync(path.join(root, name), text),
    output: () => (existsSync(path.join(root, "output")) ? readFileSync(path.join(root, "output"), "utf8") : ""),
    start(env = {}) {
      const child = spawn("bash", ["-c", 'exec bash "$0" >> "$TEST_ROOT/output" 2>&1', path.join(repo, "deploy/macos/deploy.sh")], {
        detached: true, stdio: "ignore",
        env: {
          HOME: home, TEST_ROOT: root, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
          PAPERCLIPAI_BIN: path.join(bin, "paperclipai"), PAPERCLIP_DEPLOY_REPO: "o/r", PAPERCLIP_DEPLOY_API_BASE: "http://127.0.0.1:1",
          PAPERCLIP_DEPLOY_BUILD_RUNNER: "off", PAPERCLIP_DEPLOY_INSTALL_RETRY_DELAY: "0", PAPERCLIP_DEPLOY_WAIT_INTERVAL: "0.2",
          PAPERCLIP_DEPLOY_QUIET_POLL: "1", PAPERCLIP_DEPLOY_HEALTH_TIMEOUT: "2", ...env,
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
      const record = path.join(cli, ".deploy-worker");
      const [pid, since] = existsSync(record) ? readFileSync(record, "utf8").split("\n") : [];
      // Only a worker's own record names a group that this test may stop.
      if (since && !since.endsWith(" 1970")) groups.push(Number(pid));
      for (const group of groups) {
        try { process.kill(-group, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a new push lets the running deploy finish, then deploys only the newest revision", async () => {
  const run = deployment();
  try {
    const first = run.commit("one");
    let gitmon = run.start();
    await run.until(() => run.lines().includes(`install ${first}`), "the first install");
    await run.stop(gitmon);
    const second = run.commit("two");
    gitmon = run.start();
    await run.until(() => run.output().includes("waiting for it to finish"), "the second deploy to wait");
    await run.stop(gitmon);
    const third = run.commit("three");
    run.start();
    await delay(600);
    assert.deepEqual(run.lines(), [`install ${first}`]);
    for (const sha of [first, second, third]) run.touch(`${sha}.go`);
    await run.until(() => run.lines().filter((line) => line === "restarted").length === 2, "both restarts");
    assert.deepEqual(run.lines(), [
      `install ${first}`, `installed ${first}`, "restarted",
      `install ${third}`, `installed ${third}`, "restarted",
    ]);
  } finally {
    run.cleanup();
  }
});

test("a failing revision is not retried once a newer one is waiting", async () => {
  const run = deployment();
  try {
    const first = run.commit("broken");
    run.touch(`${first}.fail`);
    const gitmon = run.start();
    await run.until(() => run.lines().includes(`install ${first}`), "the first install");
    await run.stop(gitmon);
    const second = run.commit("fixed");
    run.touch(`${second}.go`);
    run.start();
    run.touch(`${first}.go`);
    await run.until(() => run.lines().includes("restarted"), "the restart");
    assert.deepEqual(run.lines(), [`install ${first}`, `install ${second}`, `installed ${second}`, "restarted"]);
  } finally {
    run.cleanup();
  }
});

test("a deploy ends when a crash already restarted the service on the new revision", async () => {
  const run = deployment();
  try {
    run.touch("busy");
    run.touch("running", "a".repeat(40));
    const sha = run.commit("one");
    run.touch(`${sha}.go`);
    run.start();
    await run.until(() => run.output().includes("draining:"), "the wait");
    // A short outage, then the service is back on the revision it ran before.
    run.touch("down");
    await delay(700);
    rmSync(path.join(run.root, "down"));
    await delay(1500);
    assert.doesNotMatch(run.output(), /already restarted|not waiting/);
    run.touch("running", sha);
    await run.until(() => run.output().includes(`deployed ${sha}`), "the end of the deploy");
    assert.deepEqual(run.lines(), [`install ${sha}`, `installed ${sha}`]);
  } finally {
    run.cleanup();
  }
});

test("a service that does not come back is restarted, then rolled back, while agents look busy", async () => {
  const run = deployment();
  try {
    run.touch("busy");
    run.touch("running", "a".repeat(40));
    const sha = run.commit("one");
    run.touch(`${sha}.go`);
    run.start();
    await run.until(() => run.output().includes("draining:"), "the wait");
    run.touch("down");
    await run.until(() => run.lines().includes("rollback"), "the rollback");
    assert.deepEqual(run.lines().slice(0, 4), [`install ${sha}`, `installed ${sha}`, "restarted", "rollback"]);
  } finally {
    run.cleanup();
  }
});

// Installs one revision while agents are busy, up to the wait before the restart.
async function busyDeploy(run, env) {
  run.touch("busy");
  const sha = run.commit("one");
  run.touch(`${sha}.go`);
  run.start(env);
  return sha;
}

test("the restart waits in a drain that expires, and happens once the runs end", async () => {
  const run = deployment();
  try {
    const sha = await busyDeploy(run);
    await run.until(() => run.output().includes("draining:"), "the drain");
    await delay(700);
    assert.deepEqual(run.lines(), [`install ${sha}`, `installed ${sha}`]);
    rmSync(path.join(run.root, "busy"));
    await run.until(() => run.output().includes(`deployed ${sha}`), "the end of the deploy");
    assert.match(run.output(), /drained: no agent runs/);
    // The restart ends the drain, so the script does not lift it.
    assert.deepEqual(run.drains(), ["drain 2400"]);
  } finally {
    run.cleanup();
  }
});

test("the restart happens at the drain deadline even if runs are active", async () => {
  const run = deployment();
  try {
    const sha = await busyDeploy(run, { PAPERCLIP_DEPLOY_DRAIN_MAX_WAIT: "1" });
    await run.until(() => run.output().includes(`deployed ${sha}`), "the end of the deploy");
    assert.match(run.output(), /still active after 1s \(runs=2\); proceeding anyway/);
    assert.ok(run.lines().includes("restarted"));
  } finally {
    run.cleanup();
  }
});

test("stopping the deploy lifts the drain", async () => {
  const run = deployment();
  try {
    await busyDeploy(run);
    await run.until(() => run.output().includes("draining:"), "the drain");
    const worker = Number(readFileSync(path.join(run.cli, ".deploy-worker"), "utf8").split("\n")[0]);
    process.kill(-worker, "SIGTERM");
    await run.until(() => run.drains().includes("lifted"), "the drain to be lifted");
    assert.ok(!run.lines().includes("restarted"));
  } finally {
    run.cleanup();
  }
});

test("without a drain, or once someone stops it, the deploy waits for a quiet window", async () => {
  for (const [name, env] of [["refused", {}], ["off", { PAPERCLIP_DEPLOY_DRAIN_MAX_WAIT: "0" }], ["stopped", {}]]) {
    const run = deployment();
    try {
      if (name === "refused") run.touch("no-drain");
      const sha = await busyDeploy(run, env);
      if (name === "stopped") {
        await run.until(() => run.output().includes("draining:"), "the drain");
        rmSync(path.join(run.root, "draining"));
        await run.until(() => run.output().includes("the drain was stopped"), "the script to notice");
      } else {
        await run.until(() => run.output().includes("waiting for agent runs"), "the wait");
      }
      await delay(700);
      assert.ok(!run.lines().includes("restarted"), name);
      rmSync(path.join(run.root, "busy"));
      await run.until(() => run.output().includes(`deployed ${sha}`), "the end of the deploy");
      assert.match(run.output(), /quiet window: no agent processes/);
      assert.deepEqual(run.drains(), name === "stopped" ? ["drain 2400"] : []);
    } finally {
      run.cleanup();
    }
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
      await run.until(() => run.lines().includes("restarted"), "the restart");
      await run.until(() => !existsSync(path.join(run.cli, ".deploy-worker")), "the record to be removed");
    } finally {
      run.cleanup();
    }
  }
});
