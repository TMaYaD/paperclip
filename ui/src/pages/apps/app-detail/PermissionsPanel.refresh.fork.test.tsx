// @vitest-environment jsdom

// Fork-only coverage (TMaYaD/paperclip #69): upstream pruned the Permissions
// group suite, so the dedicated-agent "Refresh actions" gate is covered here.

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCatalogEntry } from "@paperclipai/shared";
import { ActionsSection } from "./PermissionsPanel";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", issuePrefix: "PAP" } }),
}));

let container: HTMLDivElement | null = null;

afterEach(() => {
  container?.remove();
  container = null;
});

const entry = (id: string, riskLevel: string) =>
  ({ id, toolName: id, title: id, riskLevel, status: "active" }) as unknown as ToolCatalogEntry;

function renderSection(canRefreshActions: boolean) {
  container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ActionsSection
          connectionId="conn-1"
          appName="GitHub"
          readOnly={[]}
          canChange={[entry("write", "write")]}
          quarantined={[]}
          enabledIds={new Set()}
          askFirstIds={new Set()}
          disabled={false}
          refreshPending={false}
          canConfigure
          canRefreshActions={canRefreshActions}
          onSetPermission={vi.fn()}
          onReviewQuarantined={vi.fn()}
          onRefreshActions={vi.fn()}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  return root;
}

describe("Permissions refresh gate (fork)", () => {
  it("hides refresh for a creator who cannot use the agent authorization", () => {
    const root = renderSection(false);
    expect(container!.textContent).not.toContain("Refresh actions");
    expect(container!.textContent).toContain("write");
    flushSync(() => root.unmount());
  });

  it("shows refresh for a connection manager", () => {
    const root = renderSection(true);
    expect(container!.textContent).toContain("Refresh actions");
    flushSync(() => root.unmount());
  });
});
