#!/usr/bin/env node
// Physical backups of an instance's embedded PostgreSQL: a daily full copy plus
// every WAL segment, so the database can be restored to any point in between.
// See "Physical backups" in README.md. Uses only Node built-ins and the
// PostgreSQL client tools, because the monitored checkout has no node_modules.
//
//   physical-backup.mjs enable              archive WAL from the next server restart
//   physical-backup.mjs disable             stop archiving
//   physical-backup.mjs run [--fast]        take, verify and publish a full copy, then prune
//   physical-backup.mjs archive PATH NAME   store one WAL file (PostgreSQL runs this)
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync,
  statSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants, gunzipSync, gzipSync } from "node:zlib";

const SCRIPT = fileURLToPath(import.meta.url);
const SEGMENT_BYTES = 16 * 1024 * 1024;
const GB = 1024 ** 3;
// Segments, timeline history files and backup labels, as PostgreSQL names them.
const WAL_NAME = /^[0-9A-F]{8}(?:[0-9A-F]{16}(?:\.partial|\.[0-9A-F]{8}\.backup)?|\.history)$/;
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

function lock(root) {
  const file = path.join(root, ".run.lock");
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
    throw new Error(`another copy is running (pid ${owner})`);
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
    const name = new Date(started).toISOString().replace(/[-:]|\.\d+/g, "");
    const partial = path.join(base, `.partial-${name}`);
    try {
      command("pg_basebackup", ["-D", partial, "-Ft", "-X", "stream", "--compress=client-zstd", `--checkpoint=${fast ? "fast" : "spread"}`], env);
      command("pg_verifybackup", ["--quiet", "--no-parse-wal", partial]);
      for (const file of readdirSync(partial)) syncPath(path.join(partial, file));
      syncPath(partial);
      renameSync(partial, path.join(base, name));
      syncPath(base);
    } catch (error) {
      rmSync(partial, { recursive: true, force: true });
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
  log("WAL archiving stopped; copies already taken stay restorable up to now");
}

function main([action, ...args]) {
  if (action === "archive") return archive(path.dirname(SCRIPT), args[0], args[1]);
  if (action === "run") return run(settings(), { fast: args.includes("--fast") });
  if (action === "enable") return enable(settings());
  if (action === "disable") return disable(settings());
  throw new Error("usage: physical-backup.mjs enable | disable | run [--fast] | archive PATH NAME");
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  try { main(process.argv.slice(2)); } catch (error) {
    console.error(`[${new Date().toISOString()}] physical-backup: error: ${error.message}`);
    process.exitCode = 1;
  }
}
