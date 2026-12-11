import { describe, expect, it } from "vitest";
import {
  createClaudeQuotaObservationStore,
  normalizeClaudeQuotaObservation,
  usesHostClaudeLogin,
} from "../services/claude-quota-observations.js";

const now = new Date("2026-12-11T06:00:00.000Z");
const seconds = (iso: string) => Date.parse(iso) / 1000;
const info = {
  five_hour: { utilization: 0.08, resetsAt: seconds("2026-12-11T10:00:00.000Z") },
  seven_day: { utilization: 0.73, resetsAt: seconds("2026-12-13T10:00:00.000Z") },
};

describe("Claude run quota", () => {
  it("maps utilization fractions to percentages with absolute reset times", () => {
    const result = normalizeClaudeQuotaObservation({ info, observedAt: now.toISOString() }, now);
    expect(result).toMatchObject({ provider: "anthropic", ok: true, observedAt: now.toISOString() });
    expect(result?.windows.map((w) => [w.key, w.usedPercent, w.resetsAt])).toEqual([
      ["five_hour", 8, "2026-12-11T10:00:00.000Z"],
      ["seven_day", 73, "2026-12-13T10:00:00.000Z"],
    ]);
  });

  it("drops windows it cannot pace", () => {
    const observedAt = now.toISOString();
    expect(normalizeClaudeQuotaObservation({ info: { five_hour: { utilization: 0.1 }, seven_day: null }, observedAt }, now)).toBeNull();
    expect(normalizeClaudeQuotaObservation({
      info: { five_hour: { utilization: 0.1, resetsAt: seconds("2026-12-11T05:00:00.000Z") }, seven_day: info.seven_day },
      observedAt,
    }, now)?.windows.map((w) => w.key)).toEqual(["seven_day"]);
  });

  it("stays fresh for the TTL only", () => {
    const store = createClaudeQuotaObservationStore();
    store.observe(normalizeClaudeQuotaObservation({ info, observedAt: now.toISOString() }, now)!);
    expect(store.read(120_000, now.getTime() + 119_000)).not.toBeNull();
    expect(store.read(120_000, now.getTime() + 120_000)).toBeNull();
  });

  it("only credits the host login when nothing overrides it", () => {
    expect(usesHostClaudeLogin({ ANTHROPIC_MODEL: "x" })).toBe(true);
    expect(usesHostClaudeLogin({ CLAUDE_CODE_OAUTH_TOKEN: "t" })).toBe(false);
    expect(usesHostClaudeLogin({ CLAUDE_CONFIG_DIR: "/tmp/other" })).toBe(false);
  });
});
