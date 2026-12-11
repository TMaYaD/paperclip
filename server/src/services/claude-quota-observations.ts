import type { ProviderQuotaResult, QuotaWindow } from "@paperclipai/shared";

/** `source` of a usage reading taken from a Claude run rather than the usage endpoint. */
export const CLAUDE_RUN_QUOTA_SOURCE = "claude-run-stream";

/**
 * How long a reading from a run stands in for a usage request. Longer than the
 * polling TTL: it costs nothing while agents run, and when they are idle a new
 * one costs a model request.
 */
export const CLAUDE_RUN_QUOTA_TTL_MS = (() => {
  const configured = Number.parseInt(process.env.PAPERCLIP_CLAUDE_RUN_QUOTA_TTL_MS ?? "", 10);
  return configured > 0 ? configured : 10 * 60_000;
})();

const WINDOWS = [
  { key: "five_hour", label: "Current session" },
  { key: "seven_day", label: "Current week (all models)" },
] as const;

/**
 * Maps the `unifiedWindows` of a Claude `rate_limit_event`. `utilization` is a
 * fraction (1 = the whole window) and `resetsAt` is in Unix seconds. A window
 * without both is left out: it could not be paced or expired.
 */
export function normalizeClaudeQuotaObservation(
  input: { info: Record<string, unknown>; observedAt: string },
  now = new Date(),
): ProviderQuotaResult | null {
  const at = Date.parse(input.observedAt);
  if (!Number.isFinite(at) || at > now.getTime()) return null;
  const windows: QuotaWindow[] = [];
  for (const { key, label } of WINDOWS) {
    const value = input.info[key];
    if (!value || typeof value !== "object") continue;
    const { utilization, resetsAt } = value as Record<string, unknown>;
    if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) continue;
    if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt * 1000 <= now.getTime()) continue;
    windows.push({
      key, label, usedPercent: Math.min(100, Math.round(utilization * 100)),
      resetsAt: new Date(resetsAt * 1000).toISOString(), valueLabel: null, detail: null,
    });
  }
  if (!windows.length) return null;
  return { provider: "anthropic", source: CLAUDE_RUN_QUOTA_SOURCE, ok: true, windows, observedAt: new Date(at).toISOString() };
}

/** Whether a run observation is still young enough to stand in for a usage request. */
export function isFreshClaudeRunQuota(result: ProviderQuotaResult, maxAgeMs: number, now = Date.now()): boolean {
  if (result.source !== CLAUDE_RUN_QUOTA_SOURCE || !result.observedAt) return false;
  if (now - Date.parse(result.observedAt) >= maxAgeMs) return false;
  return !result.windows.some((window) => window.resetsAt && Date.parse(window.resetsAt) <= now);
}

/** Latest reading from a run on the host's own Claude login. */
export function createClaudeQuotaObservationStore() {
  let latest: ProviderQuotaResult | null = null;
  return {
    observe(result: ProviderQuotaResult): void {
      if (latest && Date.parse(latest.observedAt!) >= Date.parse(result.observedAt!)) return;
      latest = result;
    },
    read(maxAgeMs: number, now = Date.now()): ProviderQuotaResult | null {
      return latest && isFreshClaudeRunQuota(latest, maxAgeMs, now) ? latest : null;
    },
  };
}

export const claudeQuotaObservations = createClaudeQuotaObservationStore();

/**
 * Whether a run with no managed AI connection signs in with the same login the
 * server reads usage for. Any credential, endpoint or config-home override means
 * it may be another account.
 */
export function usesHostClaudeLogin(env: Record<string, unknown>): boolean {
  return ![
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL",
    "CLAUDE_CONFIG_DIR", "HOME", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  ].some((key) => Boolean(env[key]));
}
