import { describe, expect, it } from "vitest";
import { applicableQuotaWindows, quotaExhaustedOnlyForOtherModels, quotaModelFilterMatchesWindow, quotaModelMatches, quotaModelsLabel, quotaModelsNote } from "./quota-models.js";
import type { QuotaWindow } from "./types/quota.js";

const window = (key: string, usedPercent: number, models?: QuotaWindow["models"]): QuotaWindow =>
  ({ key, label: key, usedPercent, resetsAt: null, valueLabel: null, ...(models ? { models } : {}) });

describe("quotaModelMatches", () => {
  it("treats a window without a model selector as covering every model", () => {
    expect(quotaModelMatches(null, { id: "anything" })).toBe(true);
    expect(quotaModelMatches(undefined, { id: "anything" })).toBe(true);
  });

  it("matches exact ids without regard to case", () => {
    expect(quotaModelMatches({ ids: ["claude-fable-5-2"] }, { id: "Claude-Fable-5-2" })).toBe(true);
    expect(quotaModelMatches({ ids: ["claude-fable-5-2"] }, { id: "claude-fable-5-1" })).toBe(false);
  });

  it("matches a family by its words in the model id", () => {
    expect(quotaModelMatches({ families: ["opus"] }, { id: "claude-opus-5-5" })).toBe(true);
    expect(quotaModelMatches({ families: ["opus"] }, { id: "claude-sonnet-5-5" })).toBe(false);
    expect(quotaModelMatches({ families: ["gemini-4-hydrogen"] }, { id: "gemini-4-hydrogen-high" })).toBe(true);
    expect(quotaModelMatches({ families: ["gemini-4-hydrogen"] }, { id: "gemini-4-neon-high" })).toBe(false);
  });

  it("matches a display name by its words in the label or the id, ignoring versions the name leaves out", () => {
    expect(quotaModelMatches({ names: ["Gemini Hydrogen"] }, { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" })).toBe(true);
    expect(quotaModelMatches({ names: ["Gemini Hydrogen"] }, { id: "gemini-4-hydrogen-high" })).toBe(true);
    expect(quotaModelMatches({ names: ["Gemini Helium", "Gemini Hydrogen"] }, { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" })).toBe(false);
    expect(quotaModelMatches({ names: ["GPT-5.3-Codex-Spark"] }, { id: "gpt-5.3-codex-spark" })).toBe(true);
  });

  it("never matches an empty selector or empty names", () => {
    expect(quotaModelMatches({}, { id: "claude-opus-5-5" })).toBe(false);
    expect(quotaModelMatches({ names: [" "], families: [""] }, { id: "claude-opus-5-5" })).toBe(false);
  });
});

describe("applicableQuotaWindows", () => {
  const windows = [
    window("seven_day", 40),
    window("seven_day", 95, { families: ["opus"] }),
    window("seven_day", 10, { families: ["sonnet"] }),
    window("five_hour", 99),
  ];

  it("returns the account windows plus the windows for the run's model, of the requested length", () => {
    expect(applicableQuotaWindows(windows, "seven_day", { model: { id: "claude-opus-5-5" } }).map(w => w.usedPercent)).toEqual([40, 95]);
    expect(applicableQuotaWindows(windows, "seven_day", { model: { id: "claude-sonnet-5-5" } }).map(w => w.usedPercent)).toEqual([40, 10]);
  });

  it("applies only account windows when the run's model matches no scoped window, or is unknown", () => {
    expect(applicableQuotaWindows(windows, "seven_day", { model: { id: "claude-haiku-5-5" } }).map(w => w.usedPercent)).toEqual([40]);
    expect(applicableQuotaWindows(windows, "seven_day", {}).map(w => w.usedPercent)).toEqual([40]);
  });

  it("applies nothing when the provider reports only scoped windows and none matches", () => {
    const google = [window("five_hour", 100, { names: ["Gemini Helium", "Gemini Hydrogen"] })];
    expect(applicableQuotaWindows(google, "five_hour", { model: { id: "gemini-3.8-flash-low" } })).toEqual([]);
    expect(applicableQuotaWindows(google, "five_hour", { model: { id: "gemini-4-hydrogen-high" } })).toHaveLength(1);
  });

  it("with a model filter and no run model, returns the account windows and the scoped windows for the filter", () => {
    expect(applicableQuotaWindows(windows, "seven_day", { modelFilter: "opus" }).map(w => w.usedPercent)).toEqual([40, 95]);
  });
});

describe("quotaModelFilterMatchesWindow", () => {
  it("relates a rule's model filter to a window's selector in either direction", () => {
    expect(quotaModelFilterMatchesWindow("opus", { families: ["opus"] })).toBe(true);
    expect(quotaModelFilterMatchesWindow("claude-opus-5-5", { families: ["opus"] })).toBe(true);
    expect(quotaModelFilterMatchesWindow("gemini hydrogen", { names: ["Gemini Helium", "Gemini Hydrogen"] })).toBe(true);
    expect(quotaModelFilterMatchesWindow("opus", { families: ["sonnet"] })).toBe(false);
    expect(quotaModelFilterMatchesWindow("opus", null)).toBe(false);
  });
});

describe("quota model labels", () => {
  it("names the models a window covers: names as given, families in title case, ids as given, without repeats", () => {
    expect(quotaModelsLabel({ names: ["Gemini Helium", "Gemini Hydrogen"] })).toBe("Gemini Helium, Gemini Hydrogen");
    expect(quotaModelsLabel({ families: ["opus"] })).toBe("Opus");
    expect(quotaModelsLabel({ families: ["sonnet"], names: ["Sonnet"] })).toBe("Sonnet");
    expect(quotaModelsLabel({ families: ["gemini-4-hydrogen"] })).toBe("Gemini 4 Hydrogen");
    expect(quotaModelsLabel({ ids: ["gpt-5.3-codex-spark"] })).toBe("gpt-5.3-codex-spark");
    expect(quotaModelsLabel(null)).toBeNull();
    expect(quotaModelsLabel({})).toBeNull();
  });

  it("adds a note only when the window's label does not already name its models", () => {
    expect(quotaModelsNote({ label: "Gemini Models · 5-hour limit", models: { names: ["Gemini Helium", "Gemini Hydrogen"] } }))
      .toBe("Applies to Gemini Helium, Gemini Hydrogen");
    expect(quotaModelsNote({ label: "Current week (Opus only)", models: { families: ["opus"] } })).toBeNull();
    expect(quotaModelsNote({ label: "Spark · Weekly limit", models: { names: ["Spark"] } })).toBeNull();
    expect(quotaModelsNote({ label: "Weekly limit" })).toBeNull();
  });
});

describe("quotaExhaustedOnlyForOtherModels", () => {
  const opus = { families: ["opus"] };
  const sonnet = { id: "claude-sonnet-5-5" };

  it("is true when only another model's window is spent and every window for this model has room", () => {
    expect(quotaExhaustedOnlyForOtherModels([window("seven_day", 60), window("seven_day", 100, opus), window("five_hour", 20)], sonnet)).toBe(true);
  });

  it("is false when a window that applies to this model is spent, or nothing is spent", () => {
    expect(quotaExhaustedOnlyForOtherModels([window("seven_day", 100), window("seven_day", 100, opus)], sonnet)).toBe(false);
    expect(quotaExhaustedOnlyForOtherModels([window("seven_day", 60), window("seven_day", 100, opus)], { id: "claude-opus-5-5" })).toBe(false);
    expect(quotaExhaustedOnlyForOtherModels([window("seven_day", 60), window("seven_day", 90, opus)], sonnet)).toBe(false);
  });

  it("is false when the usage of a window that applies to this model is unknown", () => {
    const unknown: QuotaWindow = { key: "five_hour", label: "5h", usedPercent: null, resetsAt: null, valueLabel: null };
    expect(quotaExhaustedOnlyForOtherModels([unknown, window("seven_day", 100, opus)], sonnet)).toBe(false);
  });

  it("ignores windows that are not usage windows (credits, extra usage)", () => {
    const credits: QuotaWindow = { key: "credits", label: "Credits", usedPercent: null, resetsAt: null, valueLabel: "$4 remaining" };
    expect(quotaExhaustedOnlyForOtherModels([credits, window("seven_day", 50), window("seven_day", 100, opus)], sonnet)).toBe(true);
  });
});
