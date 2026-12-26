// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastLimitsSection } from "../lib/limits-navigation";
import { Limits } from "./Limits";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const navigate = vi.hoisted(() => vi.fn());
vi.mock("../lib/router", () => ({ useNavigate: () => navigate }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: true }) }));
vi.mock("./BudgetsPanel", () => ({ BudgetsPanel: () => <p>budgets panel</p> }));
vi.mock("./CompanyResourceLimits", () => ({ CompanyResourceLimits: () => <p>resource limits</p> }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear(); navigate.mockReset();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("Limits", () => {
  it("shows one section at a time, switches by address, and remembers the last one", async () => {
    expect(lastLimitsSection()).toBe("budgets");
    await act(async () => root.render(<Limits section="budgets" />));
    expect(container.textContent).toContain("budgets panel");
    expect(container.textContent).not.toContain("resource limits");

    const select = container.querySelector("select")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "concurrency");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(navigate).toHaveBeenCalledWith("/limits/concurrency");

    await act(async () => root.render(<Limits section="concurrency" />));
    expect(container.textContent).toContain("resource limits");
    expect(lastLimitsSection()).toBe("concurrency");
  });
});
