import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * The smallest Claude Code request that still reports account usage: Haiku, a
 * one-line system prompt, and no tools, MCP servers, settings or skills. About
 * 700 input tokens, against about 30,000 for a default session.
 */
export const CLAUDE_RUN_QUOTA_PROBE_ARGS = [
  "-p", "ok",
  "--model", "haiku",
  "--system-prompt", "Reply ok.",
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--output-format", "stream-json",
  "--verbose",
];

/** The `unifiedWindows` of the first `rate_limit_event` in stream-json output. */
export function parseClaudeRunQuota(stdout: string): Record<string, unknown> | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes('"rate_limit_event"')) continue;
    try {
      const event = JSON.parse(line) as { type?: string; rate_limit_info?: { unifiedWindows?: unknown } };
      const windows = event.rate_limit_info?.unifiedWindows;
      if (event.type === "rate_limit_event" && windows && typeof windows === "object") {
        return windows as Record<string, unknown>;
      }
    } catch {
      // A truncated line from a killed process.
    }
  }
  return null;
}

/**
 * Reads the usage of a subscription token by making one minimal request with it.
 * The process gets an empty home and config directory and an explicit
 * environment, so it can only sign in with this token. Returns null when the
 * request reported no usage.
 */
export async function probeClaudeRunQuota(
  oauthToken: string,
  options: { command?: string; timeoutMs?: number } = {},
): Promise<Record<string, unknown> | null> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-usage-"));
  try {
    const stdout = await new Promise<string>((resolve) => {
      const child = execFile(options.command ?? "claude", CLAUDE_RUN_QUOTA_PROBE_ARGS, {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          USER: process.env.USER,
          HOME: home,
          CLAUDE_CONFIG_DIR: home,
          CLAUDE_CODE_OAUTH_TOKEN: oauthToken,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16",
          MAX_THINKING_TOKENS: "0",
        },
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 1024 * 1024,
        // A request refused at the limit exits non-zero but still reports usage.
      }, (_error, out) => resolve(String(out ?? "")));
      child.stdin?.end();
    });
    return parseClaudeRunQuota(stdout);
  } finally {
    await fs.rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
}
