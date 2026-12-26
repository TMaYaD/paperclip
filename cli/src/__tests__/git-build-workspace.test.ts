import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gitBuildWorkspaceRoot, stampCargoSources, withGitBuildWorkspace } from "../git-build-workspace.js";
import { resolveInstallStorePaths, type InstallStorePaths } from "../install-store.js";

let root: string;
let paths: InstallStorePaths;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "git-build-workspace-")));
  paths = resolveInstallStorePaths({ paperclipHome: path.join(root, "data"), homeDir: path.join(root, "home") });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const write = (file: string, value = "old") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };

it("keeps dependency inodes but removes deleted sources, outputs, build state and source symlinks", async () => {
  let previous = "";
  let inode = 0;
  await withGitBuildWorkspace("owner/repo", paths, async source => {
    previous = source;
    for (const file of ["src/deleted.ts", "dist/deleted.js", "ui/dist/index.html", "server/dist/old.js", "packages/renamed/dist/old.js", "tsconfig.tsbuildinfo"]) write(path.join(source, file));
    write(path.join(source, "node_modules/.pnpm/pkg/index.js"), "dependency");
    write(path.join(source, "server/node_modules/pkg/index.js"), "workspace-local link tree");
    write(path.join(source, "server/provider-assets/copilot/host/distribution/node_modules/vendor/index.js"), "generated asset");
    inode = fs.statSync(path.join(source, "node_modules/.pnpm/pkg/index.js")).ino;
    fs.symlinkSync("dist", path.join(source, "linked-output"));
  });
  await withGitBuildWorkspace("owner/repo", paths, async source => {
    expect(source).toBe(previous);
    expect(fs.statSync(path.join(source, "node_modules/.pnpm/pkg/index.js")).ino).toBe(inode);
    expect(fs.existsSync(path.join(source, "server"))).toBe(false);
    expect(fs.readdirSync(source)).toEqual(["node_modules"]);
  });
});

it("serializes concurrent direct callers and releases the lock after a failure", async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const pending = withGitBuildWorkspace("owner/repo", paths, async () => {
    entered(); await new Promise<void>(resolve => { release = resolve; }); throw new Error("build failed");
  });
  await ready;
  await expect(withGitBuildWorkspace("owner/repo", paths, async () => undefined)).rejects.toThrow("already running");
  release();
  await expect(pending).rejects.toThrow("build failed");
  await withGitBuildWorkspace("owner/repo", paths, async () => undefined);
});

it("quarantines failed generations so late writes cannot poison the next build", async () => {
  let failed = "";
  await expect(withGitBuildWorkspace("owner/repo", paths, async source => {
    failed = source; write(path.join(source, "node_modules/poison")); throw new Error("failed install");
  })).rejects.toThrow("failed install");
  await withGitBuildWorkspace("owner/repo", paths, async source => {
    expect(source).not.toBe(failed);
    write(path.join(failed, "dist/late-compiler-output.js"));
    expect(fs.readdirSync(source)).toEqual([]);
  });
});

it("recovers a real process exit and stale lock using a different absolute directory", async () => {
  const helper = new URL("../git-build-workspace.ts", import.meta.url).href;
  const code = `import fs from 'node:fs'; import {withGitBuildWorkspace} from ${JSON.stringify(helper)};
    await withGitBuildWorkspace('owner/repo', ${JSON.stringify(paths)}, async source => {
      fs.writeFileSync(${JSON.stringify(path.join(root, "interrupted-source"))}, source);
      process.exit(71);
    });`;
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code], { encoding: "utf8" });
  expect(child.status, child.stderr).toBe(71);
  const interrupted = fs.readFileSync(path.join(root, "interrupted-source"), "utf8");
  await withGitBuildWorkspace("owner/repo", paths, async source => { expect(source).not.toBe(interrupted); });
});

it("isolates repository identities, tolerates a corrupt marker, and supports forced clean builds", async () => {
  expect(gitBuildWorkspaceRoot("a-b/c", paths)).not.toBe(gitBuildWorkspaceRoot("a/b-c", paths));
  let previous = "";
  await withGitBuildWorkspace("owner/repo", paths, async source => { previous = source; write(path.join(source, "node_modules/kept")); });
  vi.stubEnv("PAPERCLIP_GIT_INSTALL_CLEAN", "1");
  await withGitBuildWorkspace("owner/repo", paths, async source => { expect(source).not.toBe(previous); expect(fs.readdirSync(source)).toEqual([]); });
  vi.unstubAllEnvs();
  fs.writeFileSync(path.join(gitBuildWorkspaceRoot("owner/repo", paths), "state.json"), "interrupted JSON");
  await withGitBuildWorkspace("owner/repo", paths, async source => { expect(fs.readdirSync(source)).toEqual([]); });
});

it("refuses a symlinked workspace root", async () => {
  const target = path.join(root, "outside"); fs.mkdirSync(target);
  fs.mkdirSync(paths.cliRoot, { recursive: true });
  fs.symlinkSync(target, path.join(paths.cliRoot, "build"));
  await expect(withGitBuildWorkspace("owner/repo", paths, async () => undefined)).rejects.toThrow("unsafe git build workspace");
  expect(fs.readdirSync(target)).toEqual([]);
});

it("prunes only other generations older than 24 hours after a successful build", async () => {
  const repoRoot = gitBuildWorkspaceRoot("owner/repo", paths);
  let current = "";
  await withGitBuildWorkspace("owner/repo", paths, async source => { current = path.dirname(source); });
  const stale = path.join(repoRoot, "work-stale");
  const recent = path.join(repoRoot, "work-recent");
  const unrelated = path.join(repoRoot, "keep-other");
  for (const directory of [stale, recent, unrelated]) write(path.join(directory, "source/node_modules/fixture"));
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const directory of [stale, unrelated, current]) fs.utimesSync(directory, old, old);
  await expect(withGitBuildWorkspace("owner/repo", paths, async () => { throw new Error("failed"); })).rejects.toThrow("failed");
  expect(fs.existsSync(stale)).toBe(true);
  await withGitBuildWorkspace("owner/repo", paths, async source => {
    current = path.dirname(source);
    fs.utimesSync(current, old, old);
    expect(fs.existsSync(stale)).toBe(true);
  });
  expect(fs.existsSync(stale)).toBe(false);
  expect(fs.existsSync(recent)).toBe(true);
  expect(fs.existsSync(unrelated)).toBe(true);
  expect(fs.existsSync(current)).toBe(true);
});

it("keeps compiled Rust crates beside the source across reused builds", async () => {
  let first = "";
  await withGitBuildWorkspace("owner/repo", paths, async (source, workspace) => {
    first = workspace.cargoTargetDir;
    expect(path.relative(source, workspace.cargoTargetDir).startsWith("..")).toBe(true);
    write(path.join(workspace.cargoTargetDir, "release/deps/libserde-1.rlib"), "compiled");
  });
  await withGitBuildWorkspace("owner/repo", paths, async (source, workspace) => {
    expect(workspace.cargoTargetDir).toBe(first);
    expect(fs.readFileSync(path.join(workspace.cargoTargetDir, "release/deps/libserde-1.rlib"), "utf8")).toBe("compiled");
    expect(fs.readdirSync(source)).toEqual([]);
  });
});

it("keeps compiled crates from an interrupted build; cargo locks and fingerprints its own target dir", async () => {
  let failedSource = "";
  let failedTarget = "";
  await expect(withGitBuildWorkspace("owner/repo", paths, async (source, workspace) => {
    failedSource = source;
    failedTarget = workspace.cargoTargetDir;
    write(path.join(workspace.cargoTargetDir, "release/deps/libserde-1.rlib"), "compiled");
    throw new Error("stopping on signal");
  })).rejects.toThrow("stopping on signal");
  await withGitBuildWorkspace("owner/repo", paths, async (source, workspace) => {
    expect(source).not.toBe(failedSource);
    expect(fs.readdirSync(source)).toEqual([]);
    expect(workspace.cargoTargetDir).toBe(failedTarget);
    expect(fs.readFileSync(path.join(workspace.cargoTargetDir, "release/deps/libserde-1.rlib"), "utf8")).toBe("compiled");
  });
});

it("discards compiled crates on a forced clean build", async () => {
  await withGitBuildWorkspace("owner/repo", paths, async (_source, workspace) => {
    write(path.join(workspace.cargoTargetDir, "release/deps/libserde-1.rlib"), "compiled");
  });
  vi.stubEnv("PAPERCLIP_GIT_INSTALL_CLEAN", "1");
  await withGitBuildWorkspace("owner/repo", paths, async (_source, workspace) => {
    expect(fs.readdirSync(workspace.cargoTargetDir)).toEqual([]);
  });
});

/** Extract like tar does: every file gets the commit's time. */
async function extractAndStamp(contents: Record<string, string>, commitTime: string, stampTime: string): Promise<Record<string, number>> {
  return withGitBuildWorkspace("owner/repo", paths, async (source, workspace) => {
    const crate = path.join(source, "packages/paperclip-runner");
    for (const [name, value] of Object.entries(contents)) {
      write(path.join(crate, name), value);
      fs.utimesSync(path.join(crate, name), new Date(commitTime), new Date(commitTime));
    }
    stampCargoSources(source, workspace.cargoSourceStamps, new Date(stampTime));
    return Object.fromEntries(Object.keys(contents).map(name => [name, fs.statSync(path.join(crate, name)).mtimeMs]));
  });
}
const at = (value: string) => new Date(value).getTime();

it("keeps the time of unchanged Rust inputs and gives changed ones the current time", async () => {
  const first = await extractAndStamp({ "runner/lib.rs": "a", "protocol/schema.json": "{}" }, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
  expect(first).toEqual({ "runner/lib.rs": at("2026-01-02T00:00:00Z"), "protocol/schema.json": at("2026-01-02T00:00:00Z") });
  const second = await extractAndStamp({ "runner/lib.rs": "b", "protocol/schema.json": "{}", "runner/new.rs": "n" }, "2026-01-03T00:00:00Z", "2026-01-04T00:00:00Z");
  expect(second).toEqual({
    "runner/lib.rs": at("2026-01-04T00:00:00Z"),
    "protocol/schema.json": at("2026-01-02T00:00:00Z"),
    "runner/new.rs": at("2026-01-04T00:00:00Z"),
  });
});

it("dates changed Rust inputs after the last build, even when their commit is older or restores earlier content", async () => {
  await extractAndStamp({ "runner/lib.rs": "a" }, "2026-01-01T00:00:00Z", "2026-01-05T00:00:00Z");
  // Committed before the previous build ran: cargo would call its output current.
  const older = await extractAndStamp({ "runner/lib.rs": "b" }, "2026-01-04T00:00:00Z", "2026-01-06T00:00:00Z");
  expect(older["runner/lib.rs"]).toBe(at("2026-01-06T00:00:00Z"));
  const reverted = await extractAndStamp({ "runner/lib.rs": "a" }, "2026-01-01T00:00:00Z", "2026-01-07T00:00:00Z");
  expect(reverted["runner/lib.rs"]).toBe(at("2026-01-07T00:00:00Z"));
});

it("treats every Rust input as changed when the recorded times are unreadable", async () => {
  await extractAndStamp({ "runner/lib.rs": "a" }, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
  fs.writeFileSync(path.join(gitBuildWorkspaceRoot("owner/repo", paths), "cargo-sources.json"), '{"schemaVersion":1,"files":{"packages/paperclip-runner/runner/lib.rs":');
  const stamped = await extractAndStamp({ "runner/lib.rs": "a" }, "2026-01-01T00:00:00Z", "2026-01-03T00:00:00Z");
  expect(stamped["runner/lib.rs"]).toBe(at("2026-01-03T00:00:00Z"));
});
