import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveEmbeddedPostgresSocket } from "./embedded-postgres-socket.js";

const PORT = 54329;

describe.skipIf(process.platform === "win32")("resolveEmbeddedPostgresSocket", () => {
  let dir: string;
  let server: Server | undefined;

  // Unix socket paths are limited to about 104 bytes; os.tmpdir() is long on macOS.
  beforeEach(() => { dir = mkdtempSync("/tmp/pc-pg-"); });
  afterEach(async () => {
    if (server) await new Promise(done => server!.close(done));
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const pidFile = (port = PORT, socketDir = dir) =>
    writeFileSync(join(dir, "postmaster.pid"), `123\n${dir}\n1796250684\n${port}\n${socketDir}\nlocalhost\n`);
  const listen = async () => {
    const socketPath = join(dir, `.s.PGSQL.${PORT}`);
    server = createServer();
    await new Promise<void>(done => server!.listen(socketPath, done));
    return socketPath;
  };
  const select = (env: NodeJS.ProcessEnv = {}, platform?: NodeJS.Platform) =>
    resolveEmbeddedPostgresSocket({ dataDir: dir, port: PORT, env, platform });

  it("uses the socket in the directory the running cluster reports", async () => {
    pidFile();
    const socketPath = await listen();
    expect(select()).toEqual({ socketPath });
    expect(select({ PAPERCLIP_EMBEDDED_POSTGRES_SOCKET: "1" })).toEqual({ socketPath });
  });

  it("falls back to TCP when the socket file is missing", () => {
    pidFile();
    expect(select()).toEqual({ socketPath: null, reason: "socket_unavailable" });
  });

  it("falls back to TCP when the path is not a socket", () => {
    pidFile();
    writeFileSync(join(dir, `.s.PGSQL.${PORT}`), "");
    expect(select()).toEqual({ socketPath: null, reason: "socket_unavailable" });
  });

  it("falls back to TCP without a pid file, a socket directory, or a matching port", async () => {
    await listen();
    expect(select().socketPath).toBeNull();
    pidFile(PORT, "");
    expect(select().socketPath).toBeNull();
    pidFile(PORT + 1);
    expect(select().socketPath).toBeNull();
  });

  it.each(["0", "false", " FALSE "])("honours the opt-out %j", async value => {
    pidFile();
    await listen();
    expect(select({ PAPERCLIP_EMBEDDED_POSTGRES_SOCKET: value })).toEqual({ socketPath: null, reason: "disabled" });
  });

  it("uses TCP on Windows", async () => {
    pidFile();
    await listen();
    expect(select({}, "win32")).toEqual({ socketPath: null, reason: "unsupported_platform" });
  });
});
