import { describe, expect, it } from "vitest";
import { applicableQuotaWindows } from "@paperclipai/shared";
import { antigravityUsageLimits } from "./antigravity-connection-usage.js";
import { usageToQuotaResult } from "./connection-usage-windows.js";

// The groups `agy usage --json` reported for a signed-in account (2026-12-20), as the runner parses them.
const reported = { groups: [{ name: "Gemini Models", models: ["Gemini Helium", "Gemini Hydrogen"], buckets: [
  { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.4964290261268616, resetTime: "2026-12-26T15:31:29Z" },
  { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0, resetTime: "2026-12-20T01:31:29Z" },
] }] };

describe("Antigravity usage limits", () => {
  it("maps each model group's buckets to model windows of the right length", () => {
    expect(antigravityUsageLimits(reported)).toEqual([
      expect.objectContaining({ id: "Gemini Models.gemini-weekly", label: "Gemini Models · Weekly limit", scope: "group:Gemini Models",
        models: { names: ["Gemini Helium", "Gemini Hydrogen"] }, windowDurationSeconds: 604800, usedPercent: 50.4, remainingPercent: 49.6,
        resetsAt: "2026-12-26T15:31:29Z", limitReached: false }),
      expect.objectContaining({ id: "Gemini Models.gemini-5h", label: "Gemini Models · 5-hour limit", windowDurationSeconds: 18000,
        usedPercent: 100, remainingPercent: 0, limitReached: true }),
    ]);
  });

  it("holds only runs on the group's models once the windows reach the gate", () => {
    const result = usageToQuotaResult({ connectionId: "c", grantId: "g", provider: "google", method: "subscription", status: "ok",
      checkedAt: "2026-12-20T01:00:00Z", source: "antigravity_cli", planType: null, overage: null, limits: antigravityUsageLimits(reported) });
    const session = (id: string) => applicableQuotaWindows(result.windows, "five_hour", { model: { id } }).map(w => w.usedPercent);
    expect(session("gemini-4-hydrogen-high")).toEqual([100]);
    expect(session("gemini-3.8-flash-low")).toEqual([]);
  });

  it("treats a single group that lists no models as the whole account, and unlisted groups among several as matching no run", () => {
    const bucket = { id: "b", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.25, resetTime: null };
    const [single] = antigravityUsageLimits({ groups: [{ name: "All models", models: [], buckets: [bucket] }] });
    expect(single).toMatchObject({ scope: null, usedPercent: 75 });
    expect(single).not.toHaveProperty("models");
    const several = antigravityUsageLimits({ groups: [{ name: "Group A", models: [], buckets: [bucket] }, { name: "Group B", models: [], buckets: [bucket] }] });
    expect(several.map(limit => limit.models)).toEqual([{ names: ["Group A"] }, { names: ["Group B"] }]);
  });

  it("keeps an unknown window name without a length, so no budget rule reads it", () => {
    const [limit] = antigravityUsageLimits({ groups: [{ name: "G", models: ["Gemini Hydrogen"], buckets: [
      { id: "m", name: "Monthly Credits", window: "monthly-credits", remainingFraction: null, resetTime: null }] }] });
    expect(limit).toMatchObject({ label: "G · Monthly Credits", windowDurationSeconds: null, usedPercent: null, limitReached: null });
  });
});
