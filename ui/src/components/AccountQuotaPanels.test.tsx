// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderQuotaResult } from "@paperclipai/shared";
import { AccountQuotaPanels } from "./AccountQuotaPanels";
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("AccountQuotaPanels", () => {
  it("says which models a model window covers, unless its label already does", async () => {
    const accounts: ProviderQuotaResult[] = [
      { provider: "google", ok: true, accountLabel: "Google", windows: [
        { key: "five_hour", label: "Gemini Models · 5-hour limit", usedPercent: 100, resetsAt: null, valueLabel: null,
          models: { names: ["Gemini Helium", "Gemini Hydrogen"] } },
      ] },
      { provider: "anthropic", ok: true, accountLabel: "Claude", windows: [
        { key: "seven_day", label: "Current week (all models)", usedPercent: 40, resetsAt: null, valueLabel: null },
        { key: "seven_day", label: "Current week (Opus only)", usedPercent: 95, resetsAt: null, valueLabel: null, models: { families: ["opus"] } },
        { key: "seven_day", label: "Current week (Sonnet only)", usedPercent: null, resetsAt: null, valueLabel: null, models: { names: ["Sonnet"] } },
      ] },
    ];
    await act(async () => root.render(<AccountQuotaPanels accounts={accounts} />));
    expect(container.textContent).toContain("Applies to Gemini Helium, Gemini Hydrogen");
    expect(container.textContent).not.toContain("Applies to Opus");
    expect(container.textContent).not.toContain("Applies to Sonnet");
    expect(container.textContent?.match(/Applies to/g)).toHaveLength(1);
  });
});
