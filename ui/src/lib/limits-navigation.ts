export type LimitsSection = "budgets" | "concurrency";

export const LIMITS_SECTIONS: ReadonlyArray<{ value: LimitsSection; label: string }> = [
  { value: "budgets", label: "Budgets" },
  { value: "concurrency", label: "Concurrency" },
];

const LAST_SECTION_KEY = "paperclip.limits.section";

export function limitsSectionHref(section: LimitsSection): string {
  return `/limits/${section}`;
}

/** The section `/limits` opens. Storage can be blocked, so it falls back to Budgets. */
export function lastLimitsSection(): LimitsSection {
  try {
    return localStorage.getItem(LAST_SECTION_KEY) === "concurrency" ? "concurrency" : "budgets";
  } catch {
    return "budgets";
  }
}

export function rememberLimitsSection(section: LimitsSection): void {
  try {
    localStorage.setItem(LAST_SECTION_KEY, section);
  } catch {
    // The section stays reachable from its tab.
  }
}
