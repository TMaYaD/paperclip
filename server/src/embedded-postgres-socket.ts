import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export type EmbeddedPostgresTransport =
  | { socketPath: string }
  | { socketPath: null; reason: "disabled" | "unsupported_platform" | "socket_unavailable" };

/**
 * Finds the Unix socket of the running embedded cluster. Closing TCP loopback
 * connections can deadlock the macOS 12 kernel, and a socket is cheaper anyway.
 * postmaster.pid names the directory the cluster really listens in (line 5), so
 * this never guesses `/tmp`. Any doubt falls back to TCP.
 */
export function resolveEmbeddedPostgresSocket(input: {
  dataDir: string;
  port: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): EmbeddedPostgresTransport {
  const setting = (input.env ?? process.env).PAPERCLIP_EMBEDDED_POSTGRES_SOCKET?.trim().toLowerCase();
  if (setting === "0" || setting === "false") return { socketPath: null, reason: "disabled" };
  if ((input.platform ?? process.platform) === "win32") return { socketPath: null, reason: "unsupported_platform" };
  try {
    const [, , , port, directory] = readFileSync(join(input.dataDir, "postmaster.pid"), "utf8").split("\n");
    if (Number(port) === input.port && directory?.trim()) {
      const socketPath = join(resolve(input.dataDir, directory.trim()), `.s.PGSQL.${input.port}`);
      if (statSync(socketPath).isSocket()) return { socketPath };
    }
  } catch {
    // No pid file or no socket file: use TCP.
  }
  return { socketPath: null, reason: "socket_unavailable" };
}
