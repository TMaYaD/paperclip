import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { ANTIGRAVITY_CLI_TOKEN_DIR } from "./antigravity-auth.js";
import { antigravityUsageCommandSpec } from "./antigravity-installation.js";
import { retainCatalogCleanup, stageCliTokenFromAcpHome, syncAndCleanCliToken } from "./antigravity-models.js";
import { antigravityPrivateEnvironment, checkAntigravityPrivateHome, retireAntigravityProcess } from "./antigravity-process.js";
import { AntigravityRuntimeUnavailableError } from "./antigravity-runtime-unavailable.js";
import { verifyNativeAcpxInstallation, type VerifiedAcpxCommandLease } from "./installation-integrity.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEADLINE_MS = 30_000;
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max: number) => typeof value === "string" && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : null;

export type AntigravityUsageBucket = {
  id: string;
  name: string;
  /** Google's window name: "5h" and "weekly" today. */
  window: string | null;
  /** Share of the window still available, 0 to 1. */
  remainingFraction: number | null;
  resetTime: string | null;
};

/** One model group: its models share the group's windows. `models` is empty when Google names none. */
export type AntigravityUsageGroup = { name: string; models: string[]; buckets: AntigravityUsageBucket[] };
export type AntigravityUsage = { groups: AntigravityUsageGroup[] };

/**
 * `signed_out`: the CLI has no usable Google sign-in. `invalid_response`: the
 * output was not the usage document. `failed`: anything else. Provider text never
 * leaves this module.
 */
export class AntigravityUsageError extends Error {
  constructor(readonly code: "signed_out" | "invalid_response" | "failed") {
    super(code === "signed_out" ? "Google Antigravity is not signed in for this account."
      : "Could not read Google Antigravity usage for this account.");
    this.name = "AntigravityUsageError";
  }
}

/** The caller must keep its credential home until `retired` resolves, as for model discovery. */
export class AntigravityUsageCleanupError extends Error {
  readonly code = "ANTIGRAVITY_USAGE_CLEANUP_PENDING";
  constructor(readonly retired: Promise<void>, readonly operationError: Error | undefined, readonly cleanupError: Error) {
    super("Antigravity usage reading failed while its process was stopping.");
    this.name = "AntigravityUsageCleanupError";
  }
}

/** "Models within this group: Gemini Helium, Gemini Hydrogen" → the names. */
function groupModels(description: string | null): string[] {
  const listed = description ? /models within this group:\s*(.+)$/i.exec(description)?.[1] : undefined;
  return (listed ?? "").replace(/\.$/, "").split(",").map(name => name.trim()).filter(name => name.length > 0 && name.length <= 120).slice(0, 50);
}

/** Validate the `agy usage --output-format json` document and keep only its quota fields. */
export function parseAntigravityUsage(output: string): AntigravityUsage {
  let document: Record<string, unknown>;
  try { document = record(JSON.parse(output)); } catch { throw new AntigravityUsageError("invalid_response"); }
  const command = record(document.command), data = record(command.data);
  if (document.status !== "SUCCESS" || command.name !== "usage" || !Array.isArray(data.groups) || data.groups.length > 50) {
    throw new AntigravityUsageError("invalid_response");
  }
  const groups = data.groups.map((value): AntigravityUsageGroup => {
    const group = record(value);
    const name = text(group.name, 200);
    if (!name || !Array.isArray(group.buckets) || group.buckets.length > 20) throw new AntigravityUsageError("invalid_response");
    const buckets = group.buckets.map((entry): AntigravityUsageBucket => {
      const bucket = record(entry);
      const id = text(bucket.id, 200), bucketName = text(bucket.name, 200);
      if (!id || !bucketName) throw new AntigravityUsageError("invalid_response");
      const fraction = typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
        ? Math.min(1, Math.max(0, bucket.remaining_fraction)) : null;
      const reset = text(bucket.reset_time, 64);
      return { id, name: bucketName, window: text(bucket.window, 32), remainingFraction: fraction,
        resetTime: reset && Number.isFinite(Date.parse(reset)) ? reset : null };
    });
    return { name, models: groupModels(text(group.description, 2_000)), buckets };
  });
  return { groups };
}

/**
 * Read the account's model-group quota with the pinned `agy usage` command.
 * `home` is a private Google credential home (`antigravity-acp/acp_token.json`),
 * as for model discovery. The token is staged where `usage` reads it
 * (`$HOME/.gemini/antigravity-cli`), a refreshed token is saved back, and the
 * process retires before the result or error. No session opens and no prompt is sent.
 */
export async function readAntigravityUsage(home: string, options: { signal?: AbortSignal } = {}): Promise<AntigravityUsage> {
  const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), DEADLINE_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  let lease: VerifiedAcpxCommandLease | undefined, child: ChildProcessWithoutNullStreams | undefined, closed: Promise<void> | undefined;
  let result: AntigravityUsage | undefined, failure: Error | undefined, cleanupError: AntigravityUsageCleanupError | undefined;
  let staged: { canonical: string; cliTokenPath: string } | null = null;
  try {
    signal.throwIfAborted();
    await checkAntigravityPrivateHome(home);
    // The private environment creates HOME (<home>/host-home); `usage` reads $HOME/.gemini.
    const environment = await antigravityPrivateEnvironment(home);
    staged = await stageCliTokenFromAcpHome(home, join(environment.HOME!, ".gemini", ANTIGRAVITY_CLI_TOKEN_DIR));
    if (!staged) throw new AntigravityUsageError("signed_out");
    signal.throwIfAborted();
    let installation;
    try { installation = await verifyNativeAcpxInstallation(antigravityUsageCommandSpec(process.platform, process.arch)); }
    catch { throw new AntigravityRuntimeUnavailableError(); }
    signal.throwIfAborted();
    lease = await installation.openCommand({ signal });
    child = lease.spawn([], { cwd: join(home, "tmp"), stdio: "pipe", detached: process.platform !== "win32", env: environment }) as ChildProcessWithoutNullStreams;
    const peer = child;
    closed = new Promise(resolve => peer.once("close", () => resolve()));
    peer.stdin.end();
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const out: Buffer[] = [], err: Buffer[] = [];
      let outBytes = 0, errBytes = 0;
      const abort = () => reject(new AntigravityUsageError("failed"));
      signal.addEventListener("abort", abort, { once: true });
      peer.stdout.on("data", (chunk: Buffer) => { outBytes += chunk.length; if (outBytes > MAX_OUTPUT_BYTES) reject(new AntigravityUsageError("invalid_response")); else out.push(chunk); });
      peer.stderr.on("data", (chunk: Buffer) => { errBytes += chunk.length; if (errBytes <= 64 * 1024) err.push(chunk); });
      peer.once("error", () => reject(new AntigravityUsageError("failed")));
      peer.once("close", exitCode => {
        signal.removeEventListener("abort", abort);
        resolve({ code: exitCode, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
      });
    });
    if (code !== 0) throw new AntigravityUsageError(/please sign in|not logged in/i.test(stderr) ? "signed_out" : "failed");
    result = parseAntigravityUsage(stdout);
  } catch (error) {
    failure ??= error instanceof AntigravityUsageError || error instanceof AntigravityRuntimeUnavailableError ? error : new AntigravityUsageError("failed");
  } finally {
    let retired = !child || !closed;
    let leaseClosed = !lease;
    try {
      if (!retired) { await retireAntigravityProcess(child!, closed!); retired = true; }
      if (!leaseClosed) { await lease!.close(); leaseClosed = true; }
      await syncAndCleanCliToken(home, staged);
    } catch (error) {
      if (lease || staged) {
        cleanupError = new AntigravityUsageCleanupError(
          retainCatalogCleanup(retired ? undefined : child, retired ? undefined : closed, leaseClosed ? undefined : lease, home, staged),
          failure,
          error instanceof Error ? error : new Error("Antigravity process retirement, command lease release, or credential sync could not be confirmed"),
        );
      } else {
        failure ??= new AntigravityUsageError("failed");
      }
    }
    clearTimeout(timer);
  }
  if (cleanupError) throw cleanupError;
  if (failure || result === undefined) throw failure ?? new AntigravityUsageError("failed");
  return result;
}
