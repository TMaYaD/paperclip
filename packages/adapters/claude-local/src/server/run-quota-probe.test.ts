import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseClaudeRunQuota, probeClaudeRunQuota } from "./run-quota-probe.js";

const event = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.5, resetsAt: 1797156000 } } } });

afterEach(() => vi.unstubAllEnvs());

describe("minimal Claude usage probe", () => {
  it("reads the windows from stream-json output", () => {
    expect(parseClaudeRunQuota(`{"type":"system"}\n${event}\n{"type":"result"}`)).toEqual({ seven_day: { utilization: 0.5, resetsAt: 1797156000 } });
    expect(parseClaudeRunQuota('{"type":"result"}')).toBeNull();
  });

  it("runs with only the given token, and keeps the reading from a failed request", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "probe-test-"));
    const seen = path.join(dir, "env.txt");
    const command = path.join(dir, "claude");
    await fs.writeFile(command, `#!/bin/sh\nenv > '${seen}'\necho '${event}'\nexit 1\n`, { mode: 0o755 });
    vi.stubEnv("ANTHROPIC_API_KEY", "host-key");

    expect(await probeClaudeRunQuota("connection-token", { command })).not.toBeNull();

    const env = await fs.readFile(seen, "utf8");
    expect(env).toContain("CLAUDE_CODE_OAUTH_TOKEN=connection-token");
    expect(env).not.toContain("host-key");
    expect(env).not.toContain(`HOME=${os.homedir()}\n`);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
