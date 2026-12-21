import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const setup = vi.hoisted(() => ({ spawn: vi.fn(), close: vi.fn(async () => undefined), verify: vi.fn(), spec: vi.fn((..._args: unknown[]) => ({ pinned: "usage" })) }));
vi.mock("./antigravity-installation.js", () => ({ antigravityNativeDistributionSpec: vi.fn(), antigravityUsageCommandSpec: setup.spec }));
vi.mock("./installation-integrity.js", async original => ({
  ...await original<typeof import("./installation-integrity.js")>(), verifyNativeAcpxInstallation: setup.verify,
}));
import { AntigravityUsageError, readAntigravityUsage } from "./antigravity-usage.js";

// `agy usage --json` as Google's CLI 1.6.1 printed it for a signed-in account (2026-12-20).
const USAGE = {
  conversation_id: "", status: "SUCCESS", response: "Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-26T15:31:29Z\n",
  duration_seconds: 0, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 },
  command: { name: "usage", data: {
    description: "Within each group, models share a weekly limit and a 5-hour limit.",
    groups: [{ name: "Gemini Models", description: "Models within this group: Gemini Helium, Gemini Hydrogen", buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", description: "x", window: "weekly", remaining_fraction: 0.4964290261268616, reset_time: "2026-12-26T15:31:29Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", description: "y", window: "5h", remaining_fraction: 0, reset_time: "2026-12-20T01:31:29Z" },
    ] }],
  } },
};
const CANONICAL = {
  client_id: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com", refresh_token: "staged-refresh",
  token_uri: "https://oauth2.googleapis.com/token",
  scopes: ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/aicode", "openid"],
  auth_method: "consumer",
};

const roots: string[] = [], children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { try { process.kill(-child.pid!, "SIGKILL"); } catch {} }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.clearAllMocks();
});

async function fixture(mode: "success" | "signed-out" | "garbage", options: { credential?: boolean } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paperclip-antigravity-usage-test-"))); roots.push(home);
  if (options.credential !== false) {
    await mkdir(join(home, "antigravity-acp"), { mode: 0o700 });
    await writeFile(join(home, "antigravity-acp", "acp_token.json"), JSON.stringify(CANONICAL), { mode: 0o600 });
  }
  const peer = join(home, "peer.cjs");
  await writeFile(peer, `
const fs = require('node:fs'), path = require('node:path');
const mode = process.argv[2], dir = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
const staged = JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-oauth-token'), 'utf8'));
if (staged.token.refresh_token !== 'staged-refresh') process.exit(3);
if (mode === 'signed-out') { process.stderr.write('Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\\n'); process.exit(1); }
if (mode === 'garbage') { process.stdout.write('not json'); process.exit(0); }
// Like agy 1.6, save the refreshed token to the unified file and leave the staged one as it was.
fs.writeFileSync(path.join(dir, 'antigravity-oauth-token-unified'), JSON.stringify({ token: { access_token: 'fresh', token_type: 'Bearer',
  refresh_token: 'rotated-refresh', expiry: '2099-01-01T00:00:00Z' }, auth_method: 'consumer', unified: false }), { mode: 0o600 });
fs.writeFileSync(path.join(dir, 'antigravity-oauth-token-unified-session'), '', { mode: 0o600 });
process.stdout.write(${JSON.stringify(JSON.stringify(USAGE))});
`);
  setup.verify.mockResolvedValue({ openCommand: async () => ({ spawn: setup.spawn, close: setup.close }) });
  setup.spawn.mockImplementation((_args, spawnOptions) => {
    const child = spawn(process.execPath, [peer, mode], { ...spawnOptions, detached: true }); children.push(child); return child;
  });
  return home;
}

describe("Antigravity account quota (agy usage)", () => {
  it("reads every model group's windows with the pinned usage command, saves a refreshed token, and leaves no token files", async () => {
    const home = await fixture("success");
    const usage = await readAntigravityUsage(home);
    expect(usage.groups).toEqual([{ name: "Gemini Models", models: ["Gemini Helium", "Gemini Hydrogen"], buckets: [
      { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.4964290261268616, resetTime: "2026-12-26T15:31:29Z" },
      { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0, resetTime: "2026-12-20T01:31:29Z" },
    ] }]);
    expect(setup.verify).toHaveBeenCalledWith({ pinned: "usage" });
    // The private environment's HOME, where `agy usage` looks for $HOME/.gemini/antigravity-cli.
    expect(setup.spawn.mock.calls[0]![1].env).toMatchObject({ HOME: join(home, "host-home"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
    expect(JSON.parse(await readFile(join(home, "antigravity-acp", "acp_token.json"), "utf8")).refresh_token).toBe("rotated-refresh");
    for (const name of ["antigravity-oauth-token", "antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"]) {
      await expect(access(join(home, "host-home", ".gemini", "antigravity-cli", name))).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(setup.close).toHaveBeenCalledOnce();
  });

  it("reports a signed-out account by code, without the CLI's own text", async () => {
    const home = await fixture("signed-out");
    const error = await readAntigravityUsage(home).catch(value => value);
    expect(error).toBeInstanceOf(AntigravityUsageError);
    expect(error).toMatchObject({ code: "signed_out" });
    expect(String(error.message)).not.toContain("Launch the CLI");
  });

  it("rejects output that is not the usage document", async () => {
    await expect(readAntigravityUsage(await fixture("garbage"))).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reports a home without a Google sign-in as signed out, without starting the CLI", async () => {
    await expect(readAntigravityUsage(await fixture("success", { credential: false }))).rejects.toMatchObject({ code: "signed_out" });
    expect(setup.spawn).not.toHaveBeenCalled();
  });
});
