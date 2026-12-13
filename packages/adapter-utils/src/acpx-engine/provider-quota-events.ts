/**
 * Provider subscription-quota windows carried on ACPX runtime status events.
 *
 * ACPX 0.22 (with the Paperclip patch) forwards an ACP update's `_meta` on
 * `status` events unvalidated. Two providers report account quota there:
 *
 * - Claude (`claude-agent-acp`, patched): an SDK `rate_limit_event` becomes a
 *   `usage_update` whose `_meta["_claude/rateLimit"].unifiedWindows` holds the
 *   five-hour and seven-day windows. The patch sends it even before the first
 *   assistant reply, so `used` may be a placeholder `0`.
 * - Codex (`codex-acp`, patched): `account/rateLimits/updated` becomes a
 *   `session_info_update` whose `_meta.codex.rateLimits` holds the windows.
 *
 * `_meta` is producer-controlled, so only the allowlisted window fields are
 * copied; everything else (tokens, account identifiers) is dropped.
 */

export type AcpxProviderQuotaKind = "codex_rate_limits" | "claude_rate_limits";

export type AcpxProviderQuotaEvent = {
  kind: AcpxProviderQuotaKind;
  info: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function claudeWindow(value: unknown) {
  return isRecord(value) ? { utilization: value.utilization, resetsAt: value.resetsAt } : null;
}

function codexWindow(value: unknown) {
  return isRecord(value)
    ? { usedPercent: value.usedPercent, windowDurationMins: value.windowDurationMins, resetsAt: value.resetsAt }
    : null;
}

/** Return the allowlisted quota windows a runtime status event carries, if any. */
export function acpxProviderQuotaEvent(event: unknown): AcpxProviderQuotaEvent | null {
  if (!isRecord(event) || event.type !== "status") return null;
  const meta = isRecord(event._meta) ? event._meta : null;
  if (!meta) return null;
  if (event.tag === "usage_update") {
    const rateLimit = isRecord(meta["_claude/rateLimit"]) ? meta["_claude/rateLimit"] : null;
    const unified = rateLimit && isRecord(rateLimit.unifiedWindows) ? rateLimit.unifiedWindows : null;
    if (!unified) return null;
    return {
      kind: "claude_rate_limits",
      info: { five_hour: claudeWindow(unified.five_hour), seven_day: claudeWindow(unified.seven_day) },
    };
  }
  if (event.tag === "session_info_update") {
    const codex = isRecord(meta.codex) ? meta.codex : null;
    const limits = codex && isRecord(codex.rateLimits) ? codex.rateLimits : null;
    if (!limits) return null;
    return {
      kind: "codex_rate_limits",
      info: { limitId: limits.limitId, primary: codexWindow(limits.primary), secondary: codexWindow(limits.secondary) },
    };
  }
  return null;
}
