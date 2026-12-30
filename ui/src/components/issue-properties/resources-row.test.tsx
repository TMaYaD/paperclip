// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IssueExecutionPolicy, ResourceLimit } from "@paperclipai/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resourceLimitsApi } from "../../api/resourceLimits";
import { IssueResourcesRow } from "./resources-row";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIMITS = [{ key: "builder", name: "Build machine" }, { key: "licence", name: "Licence seat" }] as ResourceLimit[];
const base: IssueExecutionPolicy = { mode: "normal", commentRequired: true, stages: [] };
let container: HTMLDivElement;
let root: Root | null = null;

async function render(executionPolicy: IssueExecutionPolicy | null, limits: ResourceLimit[] | Error = LIMITS) {
  const list = vi.spyOn(resourceLimitsApi, "list");
  if (limits instanceof Error) list.mockRejectedValue(limits);
  else list.mockResolvedValue(limits);
  const onUpdate = vi.fn();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={client}>
      <IssueResourcesRow inline issue={{ companyId: "company-1", executionPolicy }} onUpdate={onUpdate} />
    </QueryClientProvider>);
  });
  await vi.waitFor(async () => { await act(async () => {}); expect(client.isFetching()).toBe(0); });
  // The query notifies its observers in a later task.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return onUpdate;
}

async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  expect(button, `button "${text}"`).toBeDefined();
  await act(async () => { button!.click(); });
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  vi.restoreAllMocks();
});

describe("IssueResourcesRow", () => {
  it("removes one resource and keeps the rest of the policy", async () => {
    const policy = { ...base, maxReviewRounds: 4, resources: ["builder", "licence"] };
    const onUpdate = await render(policy);
    await click("Build machine, Licence seat");
    await click("Build machine");
    expect(onUpdate).toHaveBeenCalledWith({ executionPolicy: { ...policy, resources: ["licence"] } });
  });

  it("adds a resource to a task without a policy", async () => {
    const onUpdate = await render(null);
    await click("None");
    await click("Licence seat");
    expect(onUpdate).toHaveBeenCalledWith({ executionPolicy: expect.objectContaining({ ...base, resources: ["licence"] }) });
  });

  it("can remove a key that has no active limit", async () => {
    const onUpdate = await render({ ...base, resources: ["retired"] }, []);
    await click("retired");
    await click("No resources");
    expect(onUpdate).toHaveBeenCalledWith({ executionPolicy: expect.objectContaining({ resources: [] }) });
  });

  it("is hidden when the company has no resource limits", async () => {
    await render(null, []);
    expect(container.innerHTML).toBe("");
  });

  it("reports a failed load", async () => {
    await render(null, new Error("offline"));
    await click("None");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("did not load");
  });
});
