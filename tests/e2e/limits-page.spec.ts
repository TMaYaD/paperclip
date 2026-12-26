import { expect, test } from "@playwright/test";
import { json } from "./agent-chat.shared";

test("Limits holds budgets and resource limits, and the old addresses still open them", async ({ page, request }) => {
  const company = await json(await request.post("/api/companies", { data: { name: "Limits page" } }));
  const root = `/${company.issuePrefix}`;
  try {
    await json(await request.post(`/api/companies/${company.id}/resource-limits`, {
      data: { key: "builder", name: "Build machine", slots: 2 },
    }));
    const budgets = page.getByRole("tab", { name: "Budgets", exact: true });
    const concurrency = page.getByRole("tab", { name: "Concurrency", exact: true });

    await page.goto(`${root}/activity/budgets`);
    await expect(page).toHaveURL(new RegExp(`${root}/limits/budgets$`));
    await expect(page.getByText("Budget control plane")).toBeVisible();
    await concurrency.click();
    await expect(page).toHaveURL(new RegExp(`${root}/limits/concurrency$`));
    await expect(page.getByText("Build machine", { exact: true })).toBeVisible();

    await page.goto(`${root}/limits`);
    await expect(concurrency).toHaveAttribute("aria-selected", "true");
    await page.goto(`${root}/activity/costs?tab=budgets`);
    await expect(budgets).toHaveAttribute("aria-selected", "true");
    await page.goto(`${root}/company/settings/resource-limits`);
    await expect(page).toHaveURL(new RegExp(`${root}/limits/concurrency$`));
  } finally {
    await request.delete(`/api/companies/${company.id}`);
  }
});
