# Generic macOS deployment with gitmon

This directory contains a reusable deployment script and a launchd configuration
generator. It contains no operator configuration. Keep service-account names,
paths, network addresses, and generated plists outside the Git checkout.

## Configure an installation

1. Install a compatible Node.js runtime, Git, gitmon, and the managed Paperclip CLI.
2. Clone the repository and select the branch to monitor.
3. Copy `config.example.json` to a private directory outside the checkout. Replace
   every placeholder. Set `api_base` to the actual address on which the server
   listens; a server bound to a specific interface may not accept loopback requests.
4. Optionally set `git_exec_path` if the Git installation needs it under launchd.
   `paperclip_home` defaults to `.paperclip` under the configured home directory.
   `daemon_label` defaults to `ing.paperclip.paperclipai`.
5. Render a plist outside the checkout:

   ```sh
   python3 deploy/macos/render-launchd.py /private/config/deployment.json /private/config/ing.paperclip.gitmon.plist
   plutil -lint /private/config/ing.paperclip.gitmon.plist
   ```

   The generator refuses placeholders, relative home/checkout paths, files inside
   the checkout, and overwriting an existing output. It creates the output with
   owner-only permissions. Use a new output filename when updating configuration.
6. Ensure the instance log directory exists. Install the generated plist into
   `/Library/LaunchDaemons/` with root ownership and mode `0644`, then bootstrap it
   with `sudo launchctl bootstrap system /Library/LaunchDaemons/ing.paperclip.gitmon.plist`.
7. The deployment account must be able to perform the script's noninteractive
   service restart commands. Have the system administrator configure narrowly
   scoped permissions for the selected daemon.

Do not commit the rendered plist or the operator JSON. Do not put credentials in
the repository URL or health-check URL. Configure private-repository access in
the account's credential provider and verify the installer's archive-download
authentication separately.

## Deployment behavior

gitmon monitors the selected branch. On an update, `deploy.sh` compares the
checkout revision with the installed payload, makes sure of a recent database backup,
installs the revision, waits for agent runs to finish, and restarts the application.
It checks `/api/health` and restores the previous payload if startup fails.

The install already switches the active payload. A service that crashes or is restarted
during the wait thus comes back on the new revision. The deploy notices this and ends
without a second restart. If the service stays unhealthy for
`PAPERCLIP_DEPLOY_HEALTH_TIMEOUT` seconds, the deploy stops waiting, restarts it, and
restores the previous payload if that fails too.

Payload rollback does not undo database migrations.

Before the restart, `deploy.sh` starts a drain (`paperclipai instance drain start`). New
agent runs then wait in the queue while the running ones finish. When no run is left, or
after 30 minutes (`PAPERCLIP_DEPLOY_DRAIN_MAX_WAIT`, in seconds, at most `85800`), the
service restarts. The restart ends the drain, and the runs that waited start. If the
deploy stops before the restart, it lifts the drain. A drain also expires by itself 10
minutes after the longest wait.

A run that is still active at the limit is interrupted and retried. The retry starts a new
session. It finds the files and commits of the interrupted run, but it repeats work that was
in progress, such as a test run. A longer limit interrupts fewer runs, but it holds all
other agents for longer.

The drain uses the CLI login of the deploy account, which must be an instance admin
(`paperclipai connect`). If the drain cannot start, if somebody stops it
(`paperclipai instance drain stop`), or if the longest wait is `0`, the deploy waits for a
quiet window instead: no agent processes and no run activity for a few minutes.

A revision that changes nothing in the payload is not deployed. `deploy.sh` compares
every file changed since the installed revision with a short list of paths that no
build packages: tests, docs, rules, maps, CI, and this directory. Any other path
deploys, and so does an installed revision that the service is not running yet.
`/api/health` therefore keeps reporting the older revision until the next deploy.
Add a path to `unshipped_path` only if no build step reads or copies it.

For the backup, `deploy.sh` reuses a finished automatic dump that started at most 90
minutes ago (`PAPERCLIP_DEPLOY_BACKUP_MAX_AGE_MINUTES`; `0` always takes a new one).
If the server is writing a dump, the deploy waits for it, for up to two hours
(`PAPERCLIP_DEPLOY_BACKUP_MAX_WAIT`, in seconds). Otherwise it takes its own dump.

`PAPERCLIP_DEPLOY_REPO` and `PAPERCLIP_DEPLOY_API_BASE` are required. The generated
plist supplies them from the private JSON. Other settings include
`PAPERCLIP_DEPLOY_BUILD_WHEN`, `PAPERCLIP_DEPLOY_QUIET_MINUTES`,
`PAPERCLIP_DEPLOY_QUIET_MAX_WAIT`, `PAPERCLIP_DEPLOY_DRAIN_MAX_WAIT`,
`PAPERCLIP_DEPLOY_HEALTH_TIMEOUT`,
`PAPERCLIP_DEPLOY_INSTALL_ATTEMPTS`, and `PAPERCLIP_DEPLOY_INSTALL_RETRY_DELAY`.

### Pushes during a deploy

gitmon stops `deploy.sh` on every push, but a deploy that has started keeps running
until it ends, including its restart. The next run waits for it and then deploys the
newest revision, so revisions in between are skipped. A failed install is not
retried when a newer revision is waiting. Stopping gitmon does not stop a running
deploy either. To stop one, end its process group:

```sh
kill -TERM -- "-$(head -1 ~/.paperclip/cli/.deploy-worker)"
```

### Native Runner build

The installer compiles `paperclip-runnerd` only when `cargo` is on `PATH`. On a
host without it the payload still builds but ships without the runner, so
Runner-based agents cannot start. Before each install, `deploy.sh` therefore:

1. reads the Rust version from `packages/paperclip-runner/rust-toolchain.toml`
   in the checkout being deployed (no pin, no runner build);
2. installs `rustup` into `~/.rustup` and `~/.cargo` if missing, verifying the
   installer against the SHA-256 that Rust publishes beside it;
3. installs the pinned toolchain if absent and selects it with
   `RUSTUP_TOOLCHAIN` for the installer and its builds. A host that already has
   the toolchain makes no network calls.

This needs a C compiler/linker (the Xcode command line tools) and outbound
HTTPS to `static.rust-lang.org`. It does not edit shell profiles. After the
install it logs whether the payload contains `paperclip-runnerd`.

`PAPERCLIP_DEPLOY_BUILD_RUNNER` (`build_runner` in the private JSON) controls it:

- `auto` (default): provision the toolchain; if that fails, log a warning and
  deploy without the runner.
- `require`: a missing toolchain parks the deploy until the next push, and the
  build fails instead of skipping the runner.
- `off`: never touch Rust.

The first compile is CPU-heavy. Use `build_when: "idle"` to run it in a quiet
window. A new or rebuilt daemon binary is scanned on first launch, so add it
to any prelaunch warm-up your host uses.

### Agent runtimes

`paperclipai runtime setup pi` and `paperclipai runtime setup kimi` install inside
the active payload, so a new payload starts without them. After each install,
`deploy.sh` runs setup again for whichever of the two the previous payload had,
before it restarts the service. It first copies the runtime from the previous payload.
Setup verifies that copy against the new release's pins and uses it if it matches.
If not, the script removes the copy and setup downloads the runtime again. If setup fails,
the script logs a warning and the deploy continues; run the command by hand to
recover. The script never installs a runtime that you have not set up yourself.

### Physical backups

This is optional and off by default. `physical-backup.mjs` adds a daily full copy of
the embedded PostgreSQL server and an archive of its write-ahead log (WAL), so the
database can be restored to any point after the oldest copy. It runs beside the
automatic dumps and does not replace them. A physical copy restores only to the same
major PostgreSQL version.

The host needs `psql`, `pg_basebackup` and `pg_verifybackup` on the configured `path`,
from the same major version as the embedded server and built with zstd. Restores also
need `zstd`, `pg_ctl` and `postgres` there, and the weekly test needs the
`pg_visibility` extension.

1. Turn on WAL archiving. It starts when the server next restarts:

   ```sh
   node deploy/macos/physical-backup.mjs enable
   ```

2. Render the job, then install and bootstrap it as in steps 5 and 6 above. It runs
   every 15 minutes, takes the daily copy in the local hour `physical_backup_hour`
   (default `4`, or as soon as it can after a missed day), and checks the backups:

   ```sh
   python3 deploy/macos/render-launchd.py --job physical-backup /private/config/deployment.json /private/config/ing.paperclip.physical-backup.plist
   ```

Files go to `data/physical-backups` in the instance directory, readable only by the
service account: `base/<UTC time>/` for each verified copy and `wal/` for the archive.
They are on the same disk as the database and are not encrypted, so they do not cover
the loss of that disk. They contain the whole server and do not include stored files
or the local secrets key.

PostgreSQL archives at least once a minute while there are writes. It keeps and
retries each WAL file that it cannot archive, which uses disk space until archiving
works again. The server runs a private copy of
the script in the backup directory, so a changing checkout does not affect it. The
daily job updates that copy.

| Variable | Default | Effect |
| --- | --- | --- |
| `PAPERCLIP_PHYSICAL_BACKUP_DIR` | `data/physical-backups` in the instance | Where the files go. Set it for `enable` and `run`. |
| `PAPERCLIP_PHYSICAL_BACKUP_RETENTION_DAYS` | `7` | How far back a restore can reach. |
| `PAPERCLIP_PHYSICAL_BACKUP_MAX_GB` | `60` | Above this, the oldest copies go first. The newest one always stays. |
| `PAPERCLIP_PHYSICAL_BACKUP_MIN_FREE_GB` | `10` | A copy does not start with less free space. |

The job reports problems in `/api/health` as `database_backup_last_failure`, and
removes the report when they are resolved. It reports a full copy that failed or is
older than 36 hours, WAL that waits more than 15 minutes, a gap in the WAL archive, a
test restore that failed or has not passed for 10 days, and low disk space. Run `node deploy/macos/physical-backup.mjs check` to see them. The
report uses `data/health/db-backup-to-s3.failure`, a file name that the server already
looks for. If another tool uses that file, the job only logs the problem. If
`PAPERCLIP_DB_BACKUP_ALERT_FILE` or the dump directory is changed for the server,
check that the server still reads this file.

Once a week the job restores the newest state to a scratch server that accepts no
network connections. In each table it compares the row count of the table with that of
an index and looks for stale visibility maps, then removes the scratch copy. This needs
free space for the whole database. Run it at any time with
`node deploy/macos/physical-backup.mjs test-restore`.

#### Restore the database

`restore` builds a new data directory and never changes the live one. Name the time to
go back to, or leave out `--time` for the newest archived state:

```sh
node deploy/macos/physical-backup.mjs restore --to /path/on/this/disk/db-restored --time 2026-01-31T14:05:00Z
```

1. Stop agents from starting work. To recover to a time close to now, wait until
   PostgreSQL has archived it: this takes up to a minute.
2. Run `restore`. It fails if no full copy was complete by that time.
3. Replay and check the result before you use it. This starts the database without a
   network port. It must reach `accepting connections` and report `f`:

   ```sh
   pg_ctl -D /path/on/this/disk/db-restored -o "-c listen_addresses='' -k /tmp" -l /tmp/restore.log -w -t 3600 start
   PGPASSWORD=paperclip psql -h /tmp -U paperclip -d paperclip -c 'SELECT pg_is_in_recovery(), (SELECT max(updated_at) FROM issues)'
   pg_ctl -D /path/on/this/disk/db-restored -w stop
   ```

   `recovery ended before configured recovery target was reached` means that the archive
   does not hold that time. Choose an earlier one.
4. Stop the Paperclip service and gitmon with `sudo launchctl bootout`. Rename the live
   `db` directory to keep it, and move the restored directory into its place.
5. Bootstrap the Paperclip service, check `/api/health`, then bootstrap gitmon.
6. Run `physical-backup.mjs enable`, restart the service, and take a new full copy with
   `run --fast`. The restored database starts a new timeline and does not archive WAL until then.
7. Keep the old `db` directory until you are sure. Stored files and the secrets key are
   not part of this backup, so they stay as they are now.

`node deploy/macos/physical-backup.mjs disable` stops archiving and deletes nothing.

Pause monitoring with `sudo launchctl bootout system/ing.paperclip.gitmon`.
Reload the installed plist after configuration changes. Review the instance's
`gitmon.log` and `gitmon.err.log` for deployment results.

After a repository history rewrite, replace or rebase old clones; do not merge
the old history back into a cleaned branch.

An operator who has verified that an installed payload is unchanged by a history
rewrite can supply `revision_map` in the private configuration. This is an
absolute path to a private JSON object mapping the installed full SHA to its
verified equivalent full SHA. The script logs use of the mapping and avoids an
unnecessary reinstall. It does not change the install manifest. Do not map
revisions with different application behavior. Later commits deploy normally.

Git-ref installs print `[git install] <stage>: <seconds>s` to stdout. The build
uses the checkout's pnpm lockfile and copies its installed production graph
without packing tarballs or running a second npm install. The payload retains
`node_modules/paperclipai/dist/index.js` and `node_modules/@paperclipai/server`,
including the server UI, skills, Runner, and migration assets. Dependency scripts
run during the source install; deployment reuses those host-specific, patched
packages without running the scripts again. Files use copy-on-write clones where
the filesystem supports them. The copier follows installed dependency and peer
links, keeps workspace builds, and applies their published entrypoint metadata.
It does not resolve package ranges. The internal dependency store stays under
the server package so provider integrity checks keep their existing boundary.
Generated provider assets include their nested runtime dependency directories. pnpm 9 deploy still resolves ranges for the
CLI bundle's additional external imports, so it cannot provide this guarantee. Payload links are checked before
activation so deleting the source checkout cannot break the installed service.

The installer compiles the server with `PAPERCLIP_TSC_EMIT_ONLY=1`, as the Docker
image does. This writes the same JavaScript but skips the server's type checks and
declaration files. CI type-checks each pull request. A type error that appears only
after two pull requests merge does not stop an install.

Git builds keep dependency directories in a private per-repository workspace under
`$PAPERCLIP_HOME/cli/build/`. Each install removes all source and generated files
before extracting the requested commit. It retains only the root `node_modules`
directory, including pnpm's virtual store. pnpm recreates workspace-local links.
Nested `node_modules` inside generated provider assets are removed with those
assets, so the next build can materialize a complete verified closure. It never reuses `dist`, UI output,
or TypeScript build state. Dependency installation runs noninteractively, including module recreation when
pnpm detects a configuration change. A per-repository lock also protects direct build
callers; managed install/update activation keeps its existing store lock.

Set `PAPERCLIP_GIT_INSTALL_CLEAN=1` for a fresh build workspace. This applies only
to git builds; an already installed SHA still uses its verified cached payload.
A failed or interrupted build marks its workspace dirty. The next attempt uses a
new directory, so an orphaned compiler cannot write into that attempt. Dirty
`work-*` generations remain quarantined under the repository build folder. After
a successful build, while holding the build lock, the installer removes other
generations with a directory mtime older than 24 hours. It keeps the current
generation and recent failures. A forced clean build
replaces a previously successful workspace.

The native runner's compiled crates live in `cargo-target/` at the repository
build folder, outside every generation, and builds run with `CARGO_TARGET_DIR`
pointing there. A failed or interrupted build keeps them, so an interrupted deploy
does not make the next attempt recompile the runner from
scratch. Cargo locks that directory itself and records a unit only once it is
complete, so a possible orphaned compiler cannot corrupt it. A forced clean build
also empties it. Cargo decides what to recompile from file times, but a source archive
gives every file its commit's time. The installer therefore records a digest and
time for each file under `packages/paperclip-runner` in `cargo-sources.json`.
Unchanged files keep their recorded time and changed files get the current time,
so an install that changes no Rust input does not recompile the runner, and one
that does never ships the previous code because its commit is older than the last build. Runtime/architecture changes also
start a fresh workspace. Published npm installs are unaffected.

Keep pnpm store settings stable across builds. If you customize `store-dir`, use
the operator home's `.npmrc` so nested build commands use the same setting.
