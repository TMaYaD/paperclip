import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "./queryKeys";

/** Refresh every view a budget change can alter: a budget can pause agents and projects. */
export function invalidateBudgetViews(queryClient: QueryClient, companyId: string): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.budgets.overview(companyId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all(companyId) });
}
