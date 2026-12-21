import type { QuotaWindow } from "./types/quota.js";

/**
 * The models a provider quota window covers. Absent (null or undefined) means
 * the whole account. Each provider's own module maps its usage payload to
 * these fields; this module only matches them.
 *
 * - `ids`: exact provider model ids.
 * - `families`: provider family keys, matched by their words in the model id
 *   (`opus`, `gemini-4-hydrogen`).
 * - `names`: display names when the provider gives only names, matched by
 *   their words in the model label or id ("Gemini Hydrogen" matches
 *   "Gemini 4 Hydrogen (High)").
 */
export interface QuotaModelSelector {
  ids?: string[];
  families?: string[];
  names?: string[];
}

/** The model a run uses: its provider model id and, when known, its display label. */
export interface QuotaRunModel {
  id: string;
  label?: string | null;
}

const words = (value: string | null | undefined): string[] =>
  (value ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

const contains = (haystack: string[], needle: string[]) =>
  needle.length > 0 && needle.every(word => haystack.includes(word));

/** Whether a window's model selector covers the run's model. No selector covers every model. */
export function quotaModelMatches(selector: QuotaModelSelector | null | undefined, model: QuotaRunModel): boolean {
  if (!selector) return true;
  const id = model.id.toLowerCase(), idWords = words(model.id), labelWords = words(model.label);
  return (selector.ids ?? []).some(value => value.trim() !== "" && value.toLowerCase() === id)
    || (selector.families ?? []).some(value => contains(idWords, words(value)))
    || (selector.names ?? []).some(value => contains(labelWords, words(value)) || contains(idWords, words(value)));
}

/**
 * Whether a budget rule's model filter and a window's model selector name the
 * same models. A filter can be broader ("opus") or narrower
 * ("claude-opus-5-5") than the selector. An account window has no selector and
 * never matches a filter: a model rule also uses the account windows, which
 * callers add separately.
 */
export function quotaModelFilterMatchesWindow(filter: string, selector: QuotaModelSelector | null | undefined): boolean {
  if (!selector) return false;
  const filterWords = words(filter);
  if (filterWords.length === 0) return false;
  return [...(selector.ids ?? []), ...(selector.families ?? []), ...(selector.names ?? [])].some(value => {
    const valueWords = words(value);
    return contains(filterWords, valueWords) || contains(valueWords, filterWords);
  });
}

/**
 * The windows of one length that apply to a run: every account window, plus the
 * model windows for the run's model. With no run model (a budget summary), a
 * model filter selects the model windows instead. A run whose model matches
 * no model window uses only the account windows, and if the provider reports
 * none, no window applies. The caller lets the tightest window decide.
 */
export function applicableQuotaWindows(
  windows: readonly QuotaWindow[],
  key: string,
  input: { model?: QuotaRunModel | null; modelFilter?: string | null },
): QuotaWindow[] {
  const filter = input.modelFilter?.trim() || null;
  return windows.filter(window => {
    if (window.key !== key) return false;
    if (!window.models) return true;
    if (input.model) return quotaModelMatches(window.models, input.model);
    return filter !== null && quotaModelFilterMatchesWindow(filter, window.models);
  });
}

const titleCase = (value: string) => value.split(/[-_\s]+/).filter(Boolean)
  .map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");

/** The models a window covers, for display ("Opus", "Gemini Helium, Gemini Hydrogen"); null for an account window. */
export function quotaModelsLabel(selector: QuotaModelSelector | null | undefined): string | null {
  if (!selector) return null;
  const seen = new Set<string>(), labels: string[] = [];
  for (const label of [...(selector.names ?? []), ...(selector.families ?? []).map(titleCase), ...(selector.ids ?? [])]) {
    const key = words(label).join(" ");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    labels.push(label.trim());
  }
  return labels.length > 0 ? labels.join(", ") : null;
}

/** "Applies to …" for a model window whose label does not already name its models; null otherwise. */
export function quotaModelsNote(window: { label: string; models?: QuotaModelSelector | null }): string | null {
  const label = quotaModelsLabel(window.models);
  if (!label) return null;
  const labelWords = words(window.label);
  const named = label.split(", ").every(model => contains(labelWords, words(model)));
  return named ? null : `Applies to ${label}`;
}

/** Usage windows a rule or a hold can read: the provider's session, daily, weekly and monthly allowances. */
const USAGE_WINDOW_KEYS = new Set(["five_hour", "one_day", "seven_day", "thirty_day"]);

/**
 * Whether a quota reading shows that only other models' allowances are spent:
 * every usage window that applies to `model` (account windows and its own) has
 * a known usage below 100%, and some model window that does not cover `model`
 * is at or past its limit. A hold placed after a refusal on that other model
 * then need not hold a run on `model`. Unknown usage never releases a hold.
 */
export function quotaExhaustedOnlyForOtherModels(windows: readonly QuotaWindow[], model: QuotaRunModel): boolean {
  const usage = windows.filter(window => window.key != null && USAGE_WINDOW_KEYS.has(window.key));
  const applies = (window: QuotaWindow) => !window.models || quotaModelMatches(window.models, model);
  if (usage.some(window => applies(window) && (window.usedPercent == null || window.usedPercent >= 100))) return false;
  return usage.some(window => !applies(window) && window.usedPercent != null && window.usedPercent >= 100);
}
