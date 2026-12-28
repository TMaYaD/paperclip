#!/usr/bin/env node
// Physical backups of an instance's embedded PostgreSQL: a daily full copy plus
// every WAL segment, so the database can be restored to any point in between.
// See "Physical backups" in README.md. Uses only Node built-ins and the
// PostgreSQL client tools, because the monitored checkout has no node_modules.
//
//   physical-backup.mjs enable              archive WAL from the next server restart
//   physical-backup.mjs disable             stop archiving
//   physical-backup.mjs run [--fast]        take, verify and publish a full copy, then prune
//   physical-backup.mjs check               report problems through /api/health
//   physical-backup.mjs tick                run when a copy is due, then check (launchd runs this)
//   physical-backup.mjs restore --to DIR [--time ISO | --restore-point NAME]
//                                           rebuild a data directory; never touches the live one
//   physical-backup.mjs test-restore        restore the newest state to a scratch server and check it
//   physical-backup.mjs archive PATH NAME   store one WAL file (PostgreSQL runs this)
import { spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync,
  statSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { constants, gunzipSync, gzipSync } from "node:zlib";

const SCRIPT = fileURLToPath(import.meta.url);
const SEGMENT_BYTES = 16 * 1024 * 1024;
const GB = 1024 ** 3;
// Segments, timeline history files and backup labels, as PostgreSQL names them.
const WAL_NAME = /^[0-9A-F]{8}(?:[0-9A-F]{16}(?:\.partial|\.[0-9A-F]{8}\.backup)?|\.history)$/;
const HOUR = 3_600_000;
const COPY_NAME = /^\d{8}T\d{6}Z$/;

const log = (message) => console.log(`[${new Date().toISOString()}] physical-backup: ${message}`);

function positive(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!(value > 0)) throw new Error(`${name} must be a positive number`);
  return value;
}

function settings() {
  const home = process.env.PAPERCLIP_HOME || path.join(homedir(), ".paperclip");
  const instance = path.join(home, "instances", process.env.PAPERCLIP_INSTANCE_ID || "default");
  const config = JSON.parse(readFileSync(path.join(instance, "config.json"), "utf8"));
  if (config.database?.mode === "postgres") throw new Error("this instance uses an external database; back it up where it runs");
  return {
    // The server shows this file as a backup failure for as long as it exists.
    alertFile: path.join(instance, "data", "health", "db-backup-to-s3.failure"),
    hour: Number(process.env.PAPERCLIP_PHYSICAL_BACKUP_HOUR || 4),
    root: process.env.PAPERCLIP_PHYSICAL_BACKUP_DIR || path.join(instance, "data", "physical-backups"),
    dataDir: (config.database?.embeddedPostgresDataDir || path.join(instance, "db")).replace(/^~(?=\/|$)/, homedir()),
    retentionDays: positive("PAPERCLIP_PHYSICAL_BACKUP_RETENTION_DAYS", 7),
    maxBytes: positive("PAPERCLIP_PHYSICAL_BACKUP_MAX_GB", 60) * GB,
    minFreeBytes: positive("PAPERCLIP_PHYSICAL_BACKUP_MIN_FREE_GB", 10) * GB,
  };
}

function connection({ dataDir }) {
  // The server moves to another port when its own is taken, so ask its pid file.
  const port = readFileSync(path.join(dataDir, "postmaster.pid"), "utf8").split("\n")[3]?.trim();
  if (!/^\d+$/.test(port ?? "")) throw new Error(`no running PostgreSQL in ${dataDir}`);
  const env = { ...process.env, PGHOST: "127.0.0.1", PGPORT: port, PGUSER: "paperclip", PGPASSWORD: "paperclip", PGDATABASE: "postgres", PGCONNECT_TIMEOUT: "10" };
  const actual = command("psql", ["-XAtc", "SHOW data_directory"], env);
  if (path.resolve(actual) !== path.resolve(dataDir)) throw new Error(`port ${port} serves another data directory: ${actual}`);
  return env;
}

function command(name, args, env = process.env) {
  const result = spawnSync(name, args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`${name} did not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${name} failed (${result.signal ?? result.status}): ${result.stderr.trim().slice(-2000)}`);
  return result.stdout.trim();
}

const sql = (env, statement) => command("psql", ["-XAtq", "-v", "ON_ERROR_STOP=1", "-c", statement], env);

function syncPath(target) {
  const fd = openSync(target, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Write a private file so that its final name only ever holds complete, synced contents. */
function publishFile(target, contents) {
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.tmp`);
  const fd = openSync(temporary, "w", 0o600);
  try {
    for (let offset = 0; offset < contents.length;) offset += writeSync(fd, contents, offset);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(temporary, target);
  syncPath(path.dirname(target));
}

/**
 * PostgreSQL deletes a segment once this succeeds, and retries it when it fails.
 * It can also repeat a segment that was already stored: that is a success only
 * when the contents are the same.
 */
export function archive(root, source, name) {
  if (!WAL_NAME.test(name)) throw new Error(`not a WAL file name: ${name}`);
  const target = path.join(root, "wal", `${name}.gz`);
  const contents = readFileSync(source);
  if (existsSync(target)) {
    if (gunzipSync(readFileSync(target)).equals(contents)) return;
    throw new Error(`${target} already holds different contents`);
  }
  publishFile(target, gzipSync(contents, { level: constants.Z_BEST_SPEED }));
}

/** The segment that holds a log position such as "21/4100A2B8". */
export function segmentAt(timeline, lsn) {
  const [high, low] = lsn.split("/").map((part) => Number.parseInt(part, 16));
  return [timeline, high, Math.floor(low / SEGMENT_BYTES)].map((part) => part.toString(16).toUpperCase().padStart(8, "0")).join("");
}

function directoryBytes(directory) {
  return readdirSync(directory).reduce((sum, name) => sum + statSync(path.join(directory, name)).size, 0);
}

const copyTime = (name) => Date.parse(name.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));

function readCopies(root) {
  return readdirSync(path.join(root, "base")).filter((name) => COPY_NAME.test(name)).sort().map((name) => {
    const directory = path.join(root, "base", name);
    const range = JSON.parse(readFileSync(path.join(directory, "backup_manifest"), "utf8"))["WAL-Ranges"][0];
    return { name, directory, bytes: directoryBytes(directory), firstSegment: segmentAt(range.Timeline, range["Start-LSN"]) };
  });
}

/**
 * Keep what a restore to any moment in the retention window needs: the copies in
 * it, the newest copy before it, and all WAL since the oldest of those. The size
 * limit shortens the window, but never removes the newest copy or its WAL.
 */
export function prune(root, { retentionDays, maxBytes }, now = Date.now()) {
  const copies = readCopies(root);
  const wal = readdirSync(path.join(root, "wal")).filter((name) => name.endsWith(".gz") && WAL_NAME.test(name.slice(0, -3)))
    .map((name) => ({ name, position: name.includes(".history") ? null : name.slice(8, 24), bytes: statSync(path.join(root, "wal", name)).size }));
  if (!copies.length) return { copies: 0, segments: 0, bytes: 0, shortened: false };
  const start = now - retentionDays * 86_400_000;
  let first = Math.max(0, copies.findLastIndex((copy) => copyTime(copy.name) <= start));
  const unneeded = (index) => (file) => file.position !== null && file.position < copies[index].firstSegment.slice(8);
  const bytesFrom = (index) => copies.slice(index).reduce((sum, copy) => sum + copy.bytes, 0)
    + wal.filter((file) => !unneeded(index)(file)).reduce((sum, file) => sum + file.bytes, 0);
  const wanted = first;
  while (first < copies.length - 1 && bytesFrom(first) > maxBytes) first += 1;
  const segments = wal.filter(unneeded(first));
  // A copy without its WAL is still usable; WAL without its copy is not.
  for (const file of segments) rmSync(path.join(root, "wal", file.name));
  for (const copy of copies.slice(0, first)) rmSync(copy.directory, { recursive: true });
  return { copies: first, segments: segments.length, bytes: bytesFrom(first), shortened: first > wanted };
}

function lock(root, name = ".run.lock") {
  const file = path.join(root, name);
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return () => rmSync(file, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const owner = Number(readFileSync(file, "utf8"));
    try { process.kill(owner, 0); } catch (error) {
      if (error.code === "ESRCH") { rmSync(file, { force: true }); continue; }
    }
    throw new Error(`another ${name === ".run.lock" ? "copy" : "test restore"} is running (pid ${owner})`);
  }
}

function prepare(root) {
  for (const directory of [root, path.join(root, "base"), path.join(root, "wal")]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
  }
}

export function run(options, { fast = false } = {}) {
  const { root } = options;
  prepare(root);
  const unlock = lock(root);
  try {
    const env = connection(options);
    if (existsSync(path.join(root, "physical-backup.mjs"))) installArchiver(root);
    const { bavail, bsize } = statfsSync(root);
    if (bavail * bsize < options.minFreeBytes) {
      throw new Error(`only ${(bavail * bsize / GB).toFixed(1)} GB free; a copy needs ${options.minFreeBytes / GB} GB`);
    }
    const base = path.join(root, "base");
    for (const name of readdirSync(base)) if (name.startsWith(".partial-")) rmSync(path.join(base, name), { recursive: true });
    const started = Date.now();
    const failure = path.join(root, ".last-failure");
    const name = new Date(started).toISOString().replace(/[-:]|\.\d+/g, "");
    const partial = path.join(base, `.partial-${name}`);
    try {
      command("pg_basebackup", ["-D", partial, "-Ft", "-X", "stream", "--compress=client-zstd", `--checkpoint=${fast ? "fast" : "spread"}`], env);
      command("pg_verifybackup", ["--quiet", "--no-parse-wal", partial]);
      for (const file of readdirSync(partial)) syncPath(path.join(partial, file));
      syncPath(partial);
      renameSync(partial, path.join(base, name));
      syncPath(base);
      rmSync(failure, { force: true });
    } catch (error) {
      rmSync(partial, { recursive: true, force: true });
      publishFile(failure, Buffer.from(`${new Date().toISOString()} ${error.message.split("\n")[0]}`));
      throw error;
    }
    const bytes = directoryBytes(path.join(base, name));
    log(`copy ${name} verified: ${(bytes / GB).toFixed(2)} GB in ${Math.round((Date.now() - started) / 1000)}s`);
    const pruned = prune(root, options);
    log(`pruned ${pruned.copies} copies and ${pruned.segments} WAL files; ${(pruned.bytes / GB).toFixed(2)} GB kept`);
    if (pruned.shortened) log(`warning: the size limit keeps less than ${options.retentionDays} days`);
    return name;
  } finally { unlock(); }
}

/**
 * Rebuild a data directory from the newest copy taken before the target, plus the
 * archived WAL up to it. Without a target it replays all archived WAL. With one,
 * PostgreSQL refuses to start when the archive ends before reaching it, so a gap
 * cannot pass for a complete restore.
 */
export function restore({ root, dataDir }, { to, time, restorePoint }) {
  if (!to || !path.isAbsolute(to)) throw new Error("--to must be an absolute path");
  if (time && restorePoint) throw new Error("use --time or --restore-point, not both");
  if (path.resolve(to) === path.resolve(dataDir)) throw new Error("refusing to restore over the live data directory");
  if (existsSync(to) && readdirSync(to).length) throw new Error(`${to} is not empty`);
  if (/['%\\\n]/.test(root + to)) throw new Error("unsupported character in path");
  if (restorePoint && !/^[\w.:-]{1,63}$/.test(restorePoint)) throw new Error("invalid restore point name");
  const target = time ? Date.parse(time) : Infinity;
  if (Number.isNaN(target)) throw new Error(`invalid time: ${time}`);
  // A copy is usable only for moments after it finished.
  const copy = readCopies(root).filter(({ directory }) => statSync(path.join(directory, "backup_manifest")).mtimeMs <= target).at(-1);
  if (!copy) throw new Error(time ? `no full copy was complete by ${time}` : "there is no full copy");
  mkdirSync(path.join(to, "pg_wal"), { recursive: true, mode: 0o700 });
  chmodSync(to, 0o700);
  command("sh", ["-c", 'set -e; zstd -dc "$1/base.tar.zst" | tar -xf - -C "$2"; test -f "$2/PG_VERSION"; tar -xf "$1/pg_wal.tar" -C "$2/pg_wal"', "sh", copy.directory, to]);
  const auto = path.join(to, "postgresql.auto.conf");
  // The restored server must not write into the archive that it came from.
  const kept = readFileSync(auto, "utf8").split("\n").filter((line) => !/^\s*(archive_|recovery_|restore_command)/.test(line)).join("\n");
  // PostgreSQL does not accept the "T...Z" form here.
  const goal = time ? `recovery_target_time = '${new Date(target).toISOString().replace("T", " ").replace("Z", "+00")}'\n` : restorePoint ? `recovery_target_name = '${restorePoint}'\n` : "";
  writeFileSync(auto, `${kept.trimEnd()}\narchive_mode = 'off'\nrestore_command = 'gunzip -c "${path.join(root, "wal")}/%f.gz" > "%p"'\n${goal}recovery_target_action = 'promote'\n`);
  writeFileSync(path.join(to, "recovery.signal"), "");
  log(`restored copy ${copy.name} to ${to}; it replays WAL when a server first starts on it`);
  return copy.name;
}

// Each index that can answer a full count must agree with the table itself, and
// no page may be marked visible while it holds rows that are not. pg_verifybackup
// checks neither.
const TABLES = `SELECT c.oid::regclass FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind = 'r' AND n.nspname !~ '^(pg_|information_schema)' AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid
  JOIN pg_am a ON a.oid = x.relam WHERE i.indrelid = c.oid AND i.indisvalid AND i.indpred IS NULL AND a.amname = 'btree') ORDER BY c.relpages DESC`;

/**
 * The moment that a test restores to, or null until the archive reaches far
 * enough past the newest copy. A commit after the target must exist, or
 * PostgreSQL cannot tell that it was reached.
 */
function restoreTestTarget(root) {
  const newest = readCopies(root).at(-1);
  if (!newest) return null;
  const wal = readdirSync(path.join(root, "wal")).filter((name) => WAL_NAME.test(name.replace(/\.gz$/, "")));
  const target = Math.max(...wal.map((name) => statSync(path.join(root, "wal", name)).mtimeMs)) - 5 * 60_000;
  return target >= statSync(path.join(newest.directory, "backup_manifest")).mtimeMs ? new Date(target) : null;
}

/** Restore to shortly before the newest archived WAL, start it and look for damage. */
export function testRestore(options, now = Date.now()) {
  const { root } = options;
  const newest = readCopies(root).at(-1);
  if (!newest) throw new Error("there is no full copy");
  const time = restoreTestTarget(root);
  // Nothing is wrong with the backups, so do not record a failed test.
  if (!time) throw new Error("too early for a test restore: the archive must reach five minutes past the newest copy");
  const result = path.join(root, ".last-restore-test");
  const scratch = path.join(root, ".restore-test");
  const socket = mkdtempSync(path.join(tmpdir(), "pbr-"));
  const started = Date.now();
  let running = false;
  const unlock = lock(root, ".restore.lock");
  try {
    rmSync(scratch, { recursive: true, force: true });
    const { bavail, bsize } = statfsSync(root);
    const needed = Number(command("sh", ["-c", 'zstd -dc "$1" | wc -c', "sh", path.join(newest.directory, "base.tar.zst")]));
    if (bavail * bsize < needed + options.minFreeBytes) throw new Error(`a test restore needs ${((needed + options.minFreeBytes) / GB).toFixed(1)} GB of free disk space`);
    const copy = restore(options, { to: scratch, time: time.toISOString() });
    appendFileSync(path.join(scratch, "postgresql.auto.conf"), `listen_addresses = ''\nunix_socket_directories = '${socket}'\nport = 5432\nshared_preload_libraries = ''\n`);
    const env = { ...process.env, PGHOST: socket, PGPORT: "5432", PGUSER: "paperclip", PGPASSWORD: "paperclip", PGDATABASE: "postgres" };
    running = true;
    command("pg_ctl", ["-D", scratch, "-w", "-t", "3600", "-l", path.join(scratch, "restore.log"), "start"]);
    const deadline = Date.now() + HOUR;
    while (sql(env, "SELECT pg_is_in_recovery()") !== "f") {
      if (Date.now() > deadline) throw new Error("replay did not finish in an hour");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
    let tables = 0;
    const damaged = [];
    for (const database of sql(env, "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate").split("\n")) {
      const inside = { ...env, PGDATABASE: database };
      sql(inside, "CREATE EXTENSION IF NOT EXISTS pg_visibility");
      for (const table of sql(inside, TABLES).split("\n").filter(Boolean)) {
        const off = (...names) => names.map((name) => `SET enable_${name} = off;`).join("");
        const heap = sql(inside, `${off("indexscan", "indexonlyscan", "bitmapscan")} SELECT count(*) FROM ${table}`);
        const index = sql(inside, `${off("seqscan", "bitmapscan")} SELECT count(*) FROM ${table}`);
        const stale = sql(inside, `SELECT count(*) FROM pg_check_visible('${table.replaceAll("'", "''")}')`);
        tables += 1;
        if (heap !== index || stale !== "0") damaged.push(`${database}.${table} (table ${heap}, index ${index}, stale ${stale})`);
      }
    }
    if (damaged.length) throw new Error(`${damaged.length} damaged tables: ${damaged.slice(0, 5).join(", ")}`);
    publishFile(result, Buffer.from(JSON.stringify({ ok: true, at: new Date(now).toISOString(), copy, restoredTo: time.toISOString(), tables })));
    log(`test restore passed: copy ${copy} to ${time.toISOString()}, ${tables} tables in ${Math.round((Date.now() - started) / 1000)}s`);
  } catch (caught) {
    // The server can accept connections and still stop during replay. Its log says why.
    const serverLog = path.join(scratch, "restore.log");
    const fatal = existsSync(serverLog) && readFileSync(serverLog, "utf8").split("\n").filter((line) => /FATAL|PANIC/.test(line) && !/starting up|not yet accepting/.test(line)).at(-1);
    const error = fatal ? new Error(fatal.replace(/^.*?(FATAL|PANIC): */, "PostgreSQL: ")) : caught;
    const last = readRestoreTest(root);
    publishFile(result, Buffer.from(JSON.stringify({ ok: false, at: new Date(now).toISOString(), error: error.message.split("\n")[0], lastPassed: last?.ok ? last.at : last?.lastPassed })));
    throw error;
  } finally {
    if (running) spawnSync("pg_ctl", ["-D", scratch, "-m", "immediate", "-w", "stop"], { stdio: "ignore" });
    rmSync(scratch, { recursive: true, force: true });
    rmSync(socket, { recursive: true, force: true });
    unlock();
  }
}

function readRestoreTest(root) {
  const file = path.join(root, ".last-restore-test");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** Weekly after a pass, daily after a failure, and only once WAL follows a copy. */
export function isRestoreTestDue({ root, hour }, now = new Date()) {
  if (!existsSync(enabledMarker(root))) return false;
  const newest = readCopies(root).at(-1);
  if (!newest || now - copyTime(newest.name) < HOUR || !restoreTestTarget(root)) return false;
  const last = readRestoreTest(root);
  if (!last) return true;
  const age = now - Date.parse(last.at);
  return last.ok ? age > 8 * 24 * HOUR || (age > 6.5 * 24 * HOUR && now.getHours() === (hour + 1) % 24) : age > 24 * HOUR;
}

const enabledMarker = (root) => path.join(root, ".enabled");
const position = (segment) => Number.parseInt(segment.slice(8, 16), 16) * 256 + Number.parseInt(segment.slice(16, 24), 16);
const hoursSince = (time, now) => Math.floor((now - time) / HOUR);

/**
 * What would stop or limit a restore, as sentences. It reads only files, so it
 * works while the server restarts, and it never repairs anything.
 */
export function findProblems({ root, dataDir, minFreeBytes }, now = Date.now()) {
  const enabledAt = statSync(enabledMarker(root), { throwIfNoEntry: false })?.mtimeMs;
  if (enabledAt === undefined) return [];
  const problems = [];
  const copies = readCopies(root);
  const newest = copies.at(-1);
  if (!newest) {
    if (hoursSince(enabledAt, now) >= 36) problems.push("there is no full copy");
  } else if (hoursSince(copyTime(newest.name), now) >= 36) {
    problems.push(`the newest full copy is ${hoursSince(copyTime(newest.name), now)} hours old`);
  }
  const failure = path.join(root, ".last-failure");
  if (existsSync(failure)) problems.push(`the last full copy failed: ${readFileSync(failure, "utf8")}`);

  const test = readRestoreTest(root);
  if (test && !test.ok) problems.push(`the last test restore failed: ${test.error}`);
  const passed = Date.parse((test?.ok ? test.at : test?.lastPassed) ?? "") || enabledAt;
  if (hoursSince(passed, now) >= 10 * 24) problems.push(`no test restore has passed for ${Math.floor(hoursSince(passed, now) / 24)} days`);

  // PostgreSQL leaves <segment>.ready until archive_command succeeds.
  const queue = path.join(dataDir, "pg_wal", "archive_status");
  const waiting = readdirSync(queue).filter((name) => name.endsWith(".ready"))
    .flatMap((name) => statSync(path.join(queue, name), { throwIfNoEntry: false })?.mtimeMs ?? []);
  const oldest = Math.min(...waiting);
  if (now - oldest > HOUR / 4) {
    problems.push(`WAL archiving is stuck: ${waiting.length} files wait, the oldest for ${Math.floor((now - oldest) / 60_000)} minutes`);
  }

  const archived = [...new Set(readdirSync(path.join(root, "wal")).filter((name) => /^[0-9A-F]{24}\.gz$/.test(name)).map(position))].sort((a, b) => a - b);
  // Without writes there is no new WAL, so only a copy proves that some must exist.
  if (newest && now - copyTime(newest.name) > HOUR && now - enabledAt > 24 * HOUR && !archived.includes(position(newest.firstSegment))) {
    problems.push("the WAL that the newest copy needs is not archived");
  }
  const gaps = archived.filter((value, index) => index > 0 && value !== archived[index - 1] + 1).length;
  if (gaps) problems.push(`the WAL archive has ${gaps} gap(s): a restore cannot pass the first one from an older copy`);

  const { bavail, bsize } = statfsSync(root);
  if (bavail * bsize < minFreeBytes) problems.push(`only ${(bavail * bsize / GB).toFixed(1)} GB of disk space is free`);
  return problems;
}

export function check(options, now) {
  let problems;
  try { problems = findProblems(options, now); } catch (error) { problems = [`the check failed: ${error.message}`]; }
  const { alertFile } = options;
  const current = existsSync(alertFile) ? readFileSync(alertFile, "utf8") : "";
  const wanted = problems.length ? `Physical backups: ${problems.join("; ").replace(/\s+/g, " ")}\n` : "";
  // The name is one the server already looks for. Another tool may own the file.
  if (current && !current.startsWith("Physical backups: ")) {
    if (wanted) log(`warning: ${alertFile} belongs to another tool; not reported there: ${wanted.trim()}`);
  } else if (wanted) {
    mkdirSync(path.dirname(alertFile), { recursive: true });
    if (wanted !== current) publishFile(alertFile, Buffer.from(wanted));
    log(`warning: ${wanted.trim()}`);
  } else if (current) {
    rmSync(alertFile);
    log("earlier problems are resolved");
  }
  return problems;
}

/** Due once a day from the chosen hour, or at once when a day was missed. */
export function isDue({ root, hour }, now = new Date()) {
  if (!existsSync(enabledMarker(root))) return false;
  const newest = readdirSync(path.join(root, "base")).filter((name) => COPY_NAME.test(name)).sort().at(-1);
  if (!newest) return true;
  const age = now.getTime() - copyTime(newest);
  return age > 26 * HOUR || (age > 12 * HOUR && now.getHours() === hour);
}

function tick(options) {
  let failed;
  try {
    if (isDue(options)) run(options);
    if (isRestoreTestDue(options)) testRestore(options);
  } catch (error) { failed = error; }
  check(options);
  if (failed) throw failed;
}

function archiveCommand(root) {
  // archive finds the backup directory from the place of its own script, so a
  // checkout that moves during a deploy cannot break archiving.
  const parts = [process.execPath, path.join(root, "physical-backup.mjs")];
  for (const part of parts) if (/['"%\\]/.test(part)) throw new Error(`unsupported character in path: ${part}`);
  return `"${parts[0]}" "${parts[1]}" archive "%p" "%f"`;
}

/** PostgreSQL runs a private copy of this script. Replace it only when it differs. */
function installArchiver(root) {
  const target = path.join(root, "physical-backup.mjs");
  const wanted = readFileSync(SCRIPT);
  if (!existsSync(target) || !readFileSync(target).equals(wanted)) publishFile(target, wanted);
}

export function enable(options) {
  const env = connection(options);
  const wanted = archiveCommand(options.root);
  const setting = (name) => sql(env, `SELECT setting FROM pg_settings WHERE name = '${name}'`);
  const [walLevel, segment, mode, current] = ["wal_level", "wal_segment_size", "archive_mode", "archive_command"].map(setting);
  if (walLevel === "minimal") throw new Error("wal_level is minimal");
  if (Number(segment) !== SEGMENT_BYTES) throw new Error(`unsupported wal_segment_size ${segment}`);
  if (mode !== "off" && current && current !== wanted && !current.includes("physical-backup.mjs") && current !== "/usr/bin/true") {
    throw new Error(`archiving is already set up by something else: ${current}`);
  }
  prepare(options.root);
  installArchiver(options.root);
  sql(env, `ALTER SYSTEM SET archive_command = '${wanted}'`);
  sql(env, "ALTER SYSTEM SET archive_timeout = '60s'");
  sql(env, "ALTER SYSTEM SET archive_mode = 'on'");
  sql(env, "SELECT pg_reload_conf()");
  if (!existsSync(enabledMarker(options.root))) publishFile(enabledMarker(options.root), Buffer.from(new Date().toISOString()));
  log(mode === "off" ? "WAL archiving starts when the server next restarts" : "WAL archiving is on");
}

export function disable(options) {
  const env = connection(options);
  // Until the restart that turns archiving off, an empty command would make
  // PostgreSQL keep every segment. This one lets it recycle them.
  sql(env, "ALTER SYSTEM SET archive_command = '/usr/bin/true'");
  sql(env, "ALTER SYSTEM RESET archive_timeout");
  sql(env, "ALTER SYSTEM RESET archive_mode");
  sql(env, "SELECT pg_reload_conf()");
  rmSync(enabledMarker(options.root), { force: true });
  log("WAL archiving stopped; copies already taken stay restorable up to now");
}

function main([action, ...args]) {
  if (action === "archive") return archive(path.dirname(SCRIPT), args[0], args[1]);
  if (action === "run") return run(settings(), { fast: args.includes("--fast") });
  if (action === "test-restore") return testRestore(settings());
  if (action === "restore") {
    const { values } = parseArgs({ args, options: { to: { type: "string" }, time: { type: "string" }, "restore-point": { type: "string" } } });
    return restore(settings(), { to: values.to, time: values.time, restorePoint: values["restore-point"] });
  }
  if (action === "tick") return tick(settings());
  if (action === "check") {
    const problems = check(settings());
    if (!problems.length) log("no problems found");
    process.exitCode = problems.length ? 1 : 0;
    return problems;
  }
  if (action === "enable") return enable(settings());
  if (action === "disable") return disable(settings());
  throw new Error("usage: physical-backup.mjs enable | disable | run [--fast] | check | tick | restore --to DIR [--time ISO | --restore-point NAME] | test-restore | archive PATH NAME");
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  try { main(process.argv.slice(2)); } catch (error) {
    console.error(`[${new Date().toISOString()}] physical-backup: error: ${error.message}`);
    process.exitCode = 1;
  }
}
