// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResourceLimit, ResourceQueueEntry } from "@paperclipai/shared";
import { queueWaitConfigure, queueWaitOf, queueWaitParts } from "../lib/agent-queue-wait";
import { CompanyResourceLimits } from "./CompanyResourceLimits";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), update: vi.fn(), queue: vi.fn(), order: vi.fn() }));
vi.mock("../api/resourceLimits", () => ({ resourceLimitsApi: api }));
vi.mock("../api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([{ id: "agent-1", name: "Queue Keeper" }]) } }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { name: "Acme" } }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../lib/router", () => ({ Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));

const builder: ResourceLimit = {
  id: "resource-1", companyId: "company-1", key: "build-machine", name: "Build machine", description: null, slots: 1,
  prioritiserAgentId: "agent-1", archivedAt: null, heldCount: 1, waitingCount: 2,
  createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z",
};
const entry = (runId: string, state: "held" | "waiting", title: string): ResourceQueueEntry => ({
  runId, state, position: state === "waiting" ? 1 : null, rank: null, waitingSince: "2026-12-25T00:00:00Z",
  heldAt: state === "held" ? "2026-12-25T00:00:00Z" : null, agentId: "agent-2", agentName: "Codie", invocationSource: "assignment",
  wakeReason: null, task: { id: `task-${runId}`, identifier: `ACM-${runId}`, title, priority: "medium", status: "todo", projectId: null, labels: {} },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  Object.values(api).forEach(mock => mock.mockReset());
  api.list.mockResolvedValue([builder]);
  api.queue.mockResolvedValue({ resource: builder, holders: [entry("1", "held", "Ship it")], waiting: [entry("2", "waiting", "First"), entry("3", "waiting", "Second")] });
  api.order.mockResolvedValue({ ranked: ["3", "2"], skipped: [] });
  api.create.mockResolvedValue(builder);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const button = (text: string) => [...document.querySelectorAll("button")].find(b => b.textContent === text || b.getAttribute("aria-label") === text)!;
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><CompanyResourceLimits /></QueryClientProvider>));
  await flush();
}
function type(selector: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("resource limits settings", () => {
  it("shows use and the line of each resource, and lets the board move a waiting run first", async () => {
    await render();
    const row = container.querySelector('[role="row"]')!;
    expect(row.textContent).toContain("1 of 1 in use");
    expect(row.textContent).toContain("2 waiting");
    expect(row.textContent).toContain("Order set by Queue Keeper");
    await act(async () => button("Show queue").click());
    await flush();
    expect(row.textContent).toContain("ACM-1 · Ship it");
    await act(async () => button("Move ACM-3 · Second up").click());
    await flush();
    expect(api.order).toHaveBeenCalledWith("company-1", "build-machine", ["3", "2"]);
  });

  it("creates a resource only with a valid key, and keeps the default order when no agent is chosen", async () => {
    api.list.mockResolvedValue([]);
    await render();
    expect(container.textContent).toContain("No resource limits.");
    await act(async () => button("Add resource").click());
    const save = () => [...document.querySelectorAll<HTMLButtonElement>('button[type="submit"]')][0]!;
    await act(async () => { type("#resource-limit-name", "Licence seat"); type("#resource-limit-key", "Licence Seat"); });
    expect(save().disabled).toBe(true);
    await act(async () => { type("#resource-limit-key", "licence-seat"); type("#resource-limit-slots", "3"); });
    expect(save().disabled).toBe(false);
    await act(async () => document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await flush();
    expect(api.create).toHaveBeenCalledWith("company-1", { key: "licence-seat", name: "Licence seat", slots: 3, description: null, prioritiserAgentId: null });
  });
});

describe("queue wait display", () => {
  it("names the resource a run waits for and links to its limit", () => {
    const resourceQueue = { resourceKey: "build-machine", resourceName: "Build machine", slots: 1, heldCount: 1, position: 2, waitingCount: 3 };
    const wait = queueWaitOf({ cause: "resource_at_capacity", agentQueue: null, resourceQueue })!;
    expect(queueWaitParts(wait)).toEqual(["Waiting for Build machine", "1 slot", "2 of 3 in line"]);
    expect(queueWaitConfigure(wait).href).toBe("/company/settings/resource-limits");
    expect(queueWaitOf({ cause: "agent_at_capacity", agentQueue: null, resourceQueue })).toBeNull();
  });
});
