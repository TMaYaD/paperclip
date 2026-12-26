import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../cli");

/**
 * Bundles the CLI source into one file that plain Node can run. Starting the
 * CLI from source with tsx loads its whole module tree again for every command,
 * so a test that runs many commands spends most of its time on startup.
 */
export async function buildBundledCli(): Promise<{ entry: string; cleanup: () => Promise<void> }> {
  // One level below cli/, like dist/, because the CLI reads ../package.json.
  // Git ignores tmp-* directories.
  const outdir = await mkdtemp(path.join(CLI_DIR, "tmp-bundled-cli-"));
  const cleanup = () => rm(outdir, { recursive: true, force: true });
  try {
    await build({
      absWorkingDir: CLI_DIR,
      entryPoints: { index: "src/index.ts" },
      outdir,
      bundle: true,
      platform: "node",
      target: "node24",
      format: "esm",
      logLevel: "error",
      // Not needed by API client commands: the server and the native Postgres binaries.
      external: ["@paperclipai/server", "@embedded-postgres/*"],
      // Bundled CommonJS packages still call require() for Node built-ins.
      banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { entry: path.join(outdir, "index.js"), cleanup };
}
