// Tests physical-backup.mjs without a PostgreSQL server: the client tools are stand-ins.
// Run with: node --test deploy/macos/physical-backup.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { archive, check, isDue, isRestoreTestDue, prune, restore, segmentAt, testRestore } from "./physical-backup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const segment = (number) => `0000000100000000${number.toString(16).toUpperCase().padStart(8, "0")}`;

function withRoot(body) {
  const root = mkdtempSync(path.join(tmpdir(), "physical-backup-"));
  mkdirSync(path.join(root, "base"));
  mkdirSync(path.join(root, "wal"));
  try { return body(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function addCopy(root, name, firstSegment, bytes = 100) {
  const directory = path.join(root, "base", name);
  mkdirSync(directory);
  const manifest = JSON.stringify({ "WAL-Ranges": [{ Timeline: 1, "Start-LSN": `0/${(firstSegment * 0x1000000 + 0x28).toString(16)}`, "End-LSN": "0/0" }] });
  writeFileSync(path.join(directory, "backup_manifest"), manifest);
  writeFileSync(path.join(directory, "base.tar.zst"), "x".repeat(bytes - manifest.length));
}
const addWal = (root, ...names) => names.forEach((name) => writeFileSync(path.join(root, "wal", `${name}.gz`), "x".repeat(10)));
const kept = (root) => ({ base: readdirSync(path.join(root, "base")).sort(), wal: readdirSync(path.join(root, "wal")).sort().map((name) => name.replace(/\.gz$/, "")) });

test("archives a WAL file once and refuses to replace it with different contents", () => withRoot((root) => {
  const source = path.join(root, "source");
  writeFileSync(source, "first");
  archive(root, source, segment(1));
  archive(root, source, segment(1));
  const stored = path.join(root, "wal", `${segment(1)}.gz`);
  assert.equal(gunzipSync(readFileSync(stored)).toString(), "first");
  assert.equal(statSync(stored).mode & 0o777, 0o600);
  writeFileSync(source, "second");
  assert.throws(() => archive(root, source, segment(1)), /different contents/);
  assert.equal(gunzipSync(readFileSync(stored)).toString(), "first");
  assert.throws(() => archive(root, source, "../escape"), /not a WAL file name/);
  assert.deepEqual(readdirSync(path.join(root, "wal")), [`${segment(1)}.gz`]);
}));

test("names the segment that holds a log position", () => {
  assert.equal(segmentAt(1, "21/4100A2B8"), "000000010000002100000041");
  assert.equal(segmentAt(2, "0/28"), "000000020000000000000000");
});

const NOW = Date.parse("2026-01-20T12:00:00Z");
test("prunes to the copy that covers the start of the window and to the WAL since it", () => withRoot((root) => {
  addCopy(root, "20260110T040000Z", 10);
  addCopy(root, "20260112T040000Z", 20);
  addCopy(root, "20260118T040000Z", 30);
  mkdirSync(path.join(root, "base", ".partial-20260120T040000Z"));
  addWal(root, segment(10), segment(19), `${segment(10)}.00000028.backup`, segment(20), segment(35), "00000002.history");
  assert.equal(prune(root, { retentionDays: 7, maxBytes: 1e9 }, NOW).shortened, false);
  assert.deepEqual(kept(root), {
    base: [".partial-20260120T040000Z", "20260112T040000Z", "20260118T040000Z"],
    wal: [segment(20), segment(35), "00000002.history"],
  });
}));

test("the size limit drops the oldest copies but never the newest one", () => withRoot((root) => {
  addCopy(root, "20260118T040000Z", 10, 1000);
  addCopy(root, "20260119T040000Z", 20, 1000);
  addCopy(root, "20260120T040000Z", 30, 1000);
  addWal(root, segment(10), segment(20), segment(30));
  assert.equal(prune(root, { retentionDays: 7, maxBytes: 2500 }, NOW).shortened, true);
  assert.deepEqual(kept(root), { base: ["20260119T040000Z", "20260120T040000Z"], wal: [segment(20), segment(30)] });
  prune(root, { retentionDays: 7, maxBytes: 1 }, NOW);
  assert.deepEqual(kept(root), { base: ["20260120T040000Z"], wal: [segment(30)] });
}));

test("keeps all WAL while there is no copy yet", () => withRoot((root) => {
  addWal(root, segment(1));
  prune(root, { retentionDays: 7, maxBytes: 1 }, NOW);
  assert.deepEqual(kept(root).wal, [segment(1)]);
}));

test("publishes only a verified copy, keeps the previous one on failure, and does not run twice", () => withRoot((home) => {
  const instance = path.join(home, "instances/default");
  const bin = path.join(home, "bin");
  const data = path.join(instance, "db");
  for (const directory of [data, bin]) mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(instance, "config.json"), JSON.stringify({ database: { embeddedPostgresDataDir: data } }));
  writeFileSync(path.join(data, "postmaster.pid"), `1\n${data}\n0\n5\n`);
  const tool = (name, body) => { writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(bin, name), 0o755); };
  tool("psql", `echo '${data}'`);
  tool("pg_basebackup", `mkdir "$2"; printf '{"WAL-Ranges":[{"Timeline":1,"Start-LSN":"0/28","End-LSN":"0/30"}]}' > "$2/backup_manifest"`);
  tool("pg_verifybackup", "exit 0");
  const run = () => spawnSync(process.execPath, [path.join(here, "physical-backup.mjs"), "run"], {
    encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, PAPERCLIP_HOME: home, PAPERCLIP_PHYSICAL_BACKUP_MIN_FREE_GB: "0.001" },
  });
  const root = path.join(instance, "data/physical-backups");
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const [copy, ...others] = readdirSync(path.join(root, "base"));
  assert.match(copy, /^\d{8}T\d{6}Z$/);
  assert.deepEqual(others, []);
  assert.equal(statSync(root).mode & 0o777, 0o700);

  tool("pg_verifybackup", "echo 'checksum mismatch' >&2; exit 1");
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /checksum mismatch/);
  assert.deepEqual(readdirSync(path.join(root, "base")), [copy]);
  assert.equal(existsSync(path.join(root, ".run.lock")), false);
  assert.match(readFileSync(path.join(root, ".last-failure"), "utf8"), /checksum mismatch/);

  writeFileSync(path.join(root, ".run.lock"), String(process.pid));
  assert.match(run().stderr, /another copy is running/);
}));

test("reports what would break a restore, then clears its own report", () => withRoot((root) => {
  const dataDir = path.join(root, "db");
  const queue = path.join(dataDir, "pg_wal/archive_status");
  mkdirSync(queue, { recursive: true });
  const options = { root, dataDir, minFreeBytes: 1, alertFile: path.join(root, "health/alert") };
  const at = (file, hoursAgo) => { const time = new Date(NOW - hoursAgo * 3_600_000); writeFileSync(file, "", { flag: "a" }); utimesSync(file, time, time); };
  const report = () => { check(options, NOW); return existsSync(options.alertFile) ? readFileSync(options.alertFile, "utf8") : ""; };
  assert.equal(report(), "", "not enabled");
  at(path.join(root, ".enabled"), 10);
  assert.equal(report(), "", "the first copy is not late yet");
  at(path.join(root, ".enabled"), 100);
  assert.match(report(), /^Physical backups: there is no full copy\n$/);

  // Segment numbers continue from ...FF to the next ...00.
  addCopy(root, "20260120T040000Z", 0xfe);
  const next = "000000010000000100000000";
  addWal(root, segment(0xfe), segment(0xff), next);
  at(path.join(queue, `${segment(1)}.ready`), 0.1);
  assert.equal(report(), "", "healthy");

  at(path.join(queue, `${segment(1)}.ready`), 1);
  assert.match(report(), /1 files wait, the oldest for 60 minutes/);
  rmSync(path.join(queue, `${segment(1)}.ready`));
  rmSync(path.join(root, "wal", `${segment(0xff)}.gz`));
  assert.match(report(), /1 gap/);
  addWal(root, segment(0xff));
  rmSync(path.join(root, "wal", `${segment(0xfe)}.gz`));
  assert.match(report(), /newest copy needs is not archived/);
  addWal(root, segment(0xfe));
  writeFileSync(path.join(root, ".last-failure"), "disk full");
  assert.match(report(), /last full copy failed: disk full/);
  rmSync(path.join(root, ".last-failure"));
  assert.equal(report(), "");
  const tested = (value) => writeFileSync(path.join(root, ".last-restore-test"), JSON.stringify(value));
  tested({ ok: false, at: "2026-01-20T10:00:00Z", error: "one damaged table", lastPassed: "2026-01-15T10:00:00Z" });
  assert.match(report(), /last test restore failed: one damaged table\n$/);
  tested({ ok: true, at: "2026-01-09T10:00:00Z" });
  assert.match(report(), /no test restore has passed for 11 days/);
  tested({ ok: true, at: "2026-01-19T10:00:00Z" });
  assert.equal(report(), "");

  writeFileSync(options.alertFile, "another tool failed");
  rmSync(queue, { recursive: true });
  assert.equal(report(), "another tool failed");
}));

test("rebuilds a data directory from the copy before the target and never touches the live one", () => withRoot((root) => {
  const dataDir = path.join(root, "live");
  const bin = path.join(root, "bin");
  const contents = path.join(root, "contents");
  for (const directory of [dataDir, bin, contents]) mkdirSync(directory);
  writeFileSync(path.join(dataDir, "PG_VERSION"), "18");
  writeFileSync(path.join(bin, "zstd"), '#!/bin/sh\ncat "$2"\n', { mode: 0o755 });
  writeFileSync(path.join(contents, "postgresql.auto.conf"), "archive_mode = 'on'\narchive_command = 'x'\nwork_mem = '8MB'\n");
  const copy = (name, number) => {
    addCopy(root, name, number, 200);
    const directory = path.join(root, "base", name);
    writeFileSync(path.join(contents, "PG_VERSION"), name);
    for (const [archiveName, file] of [["base.tar.zst", "."], ["pg_wal.tar", "PG_VERSION"]]) {
      assert.equal(spawnSync("tar", ["-cf", path.join(directory, archiveName), "-C", contents, file]).status, 0);
    }
    const finished = new Date(Date.parse(`${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)}T04:10:00Z`));
    utimesSync(path.join(directory, "backup_manifest"), finished, finished);
  };
  copy("20260118T040000Z", 10);
  copy("20260119T040000Z", 20);
  const options = { root, dataDir };
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    const to = path.join(root, "restored");
    // Taken while the second copy was still being made, so only the first one can reach it.
    assert.equal(restore(options, { to, time: "2026-01-19T04:05:00Z" }), "20260118T040000Z");
    assert.equal(readFileSync(path.join(to, "PG_VERSION"), "utf8"), "20260118T040000Z");
    const auto = readFileSync(path.join(to, "postgresql.auto.conf"), "utf8");
    assert.match(auto, /recovery_target_time = '2026-01-19 04:05:00\.000\+00'/);
    assert.match(auto, /archive_mode = 'off'/);
    assert.match(auto, /work_mem/);
    assert.doesNotMatch(auto, /archive_command|archive_mode = 'on'/);
    assert.equal(existsSync(path.join(to, "recovery.signal")), true);
    assert.equal(statSync(to).mode & 0o777, 0o700);
    assert.equal(restore(options, { to: path.join(root, "latest") }), "20260119T040000Z");
    assert.throws(() => restore(options, { to }), /not empty/);
    assert.throws(() => restore(options, { to: dataDir }), /live data directory/);
    assert.throws(() => restore(options, { to: path.join(root, "early"), time: "2026-01-01T00:00:00Z" }), /no full copy was complete/);
    assert.equal(existsSync(path.join(root, "early")), false);
  } finally { process.env.PATH = before; }
}));

test("a restore test is due weekly after a pass and daily after a failure", () => withRoot((root) => {
  const now = new Date(2026, 0, 20, 5, 30);
  const due = (at = now) => isRestoreTestDue({ root, hour: 4 }, at);
  const last = (days, ok) => writeFileSync(path.join(root, ".last-restore-test"), JSON.stringify({ ok, at: new Date(now - days * 86_400_000).toISOString() }));
  writeFileSync(path.join(root, ".enabled"), "");
  assert.equal(due(), false, "no copy");
  addCopy(root, "20260118T040000Z", 10, 200);
  const at = (file, minutesAgo) => { const time = new Date(now - minutesAgo * 60_000); utimesSync(path.join(root, file), time, time); };
  at("base/20260118T040000Z/backup_manifest", 60);
  // The test restores to five minutes before the newest WAL, which must be after the copy.
  const early = () => {
    assert.equal(due(), false, "no WAL follows the copy yet");
    assert.throws(() => testRestore({ root }), /too early/);
    assert.equal(existsSync(path.join(root, ".last-restore-test")), false, "not a failed test");
  };
  early();
  addWal(root, segment(10));
  at(`wal/${segment(10)}.gz`, 57);
  early();
  at(`wal/${segment(10)}.gz`, 50);
  assert.equal(due(), true, "never tested");
  last(3, true);
  assert.equal(due(), false);
  last(7, true);
  assert.equal(due(), true);
  assert.equal(due(new Date(2026, 0, 20, 9)), false, "outside the hour");
  last(9, true);
  assert.equal(due(new Date(2026, 0, 20, 9)), true, "missed the hour");
  last(0.5, false);
  assert.equal(due(), false);
  last(2, false);
  assert.equal(due(), true);
}));

test("a copy is due once a day in the chosen hour, or at once after a missed day", () => withRoot((root) => {
  const day = (hour, minute = 0, date = 20) => new Date(2026, 0, date, hour, minute);
  const name = (time) => time.toISOString().replace(/[-:]|\.\d+/g, "");
  const due = (now) => isDue({ root, hour: 4 }, now);
  assert.equal(due(day(4)), false, "not enabled");
  writeFileSync(path.join(root, ".enabled"), "");
  assert.equal(due(day(12)), true, "no copy yet");
  mkdirSync(path.join(root, "base", name(day(4, 10, 19))));
  assert.equal(due(day(3, 50)), false);
  assert.equal(due(day(4, 5)), true);
  mkdirSync(path.join(root, "base", name(day(4, 5))));
  assert.equal(due(day(4, 20)), false);
  assert.equal(due(day(7, 0, 21)), true, "missed the hour");
}));

test("renders the job without the deploy settings", () => withRoot((root) => {
  const config = JSON.parse(readFileSync(path.join(here, "config.example.json"), "utf8"));
  const values = { ...config, user: "u", group: "g", home: "/h", checkout: "/c", gitmon_bin: "/g", path: "/bin", repo: "o/r", api_base: "http://h" };
  const render = (extra) => {
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ ...values, ...extra }));
    const output = path.join(root, `${Object.keys(extra).length}.plist`);
    const result = spawnSync("python3", [path.join(here, "render-launchd.py"), "--job", "physical-backup", path.join(root, "config.json"), output], { encoding: "utf8" });
    return { ...result, plist: existsSync(output) ? readFileSync(output, "utf8") : "" };
  };
  const { status, stderr, plist } = render({});
  assert.equal(status, 0, stderr);
  assert.match(plist, /<string>\/c\/deploy\/macos\/physical-backup\.mjs<\/string>\s*<string>tick<\/string>/);
  assert.match(plist, /<key>PAPERCLIP_PHYSICAL_BACKUP_HOUR<\/key>\s*<string>4<\/string>/);
  assert.doesNotMatch(plist, /PAPERCLIP_DEPLOY/);
  assert.notEqual(render({ physical_backup_hour: 24 }).status, 0);
}));
