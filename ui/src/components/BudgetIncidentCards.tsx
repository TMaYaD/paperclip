import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { BudgetIncident } from "@paperclipai/shared";
import { budgetsApi } from "@/api/budgets";
import { invalidateBudgetViews } from "@/lib/budget-views";
import { BudgetIncidentCard } from "./BudgetIncidentCard";

/** Open budget incidents with the controls that resolve them. */
export function BudgetIncidentCards({ companyId, incidents }: { companyId: string; incidents: readonly BudgetIncident[] }) {
  const queryClient = useQueryClient();
  const resolve = useMutation({
    mutationFn: (input: { incidentId: string; action: "keep_paused" | "raise_budget_and_resume"; amount?: number }) =>
      budgetsApi.resolveIncident(companyId, input.incidentId, input),
    onSuccess: () => invalidateBudgetViews(queryClient, companyId),
  });

  return (
    <div className="space-y-3">
      {resolve.error && <p role="alert" className="text-sm text-destructive">Could not update the budget. Check any pending runs or unpriced usage shown on this page, then try again.</p>}
      <div className="grid gap-4 xl:grid-cols-2">
        {incidents.map((incident) => (
          <BudgetIncidentCard
            key={incident.id}
            incident={incident}
            isMutating={resolve.isPending}
            onKeepPaused={() => resolve.mutate({ incidentId: incident.id, action: "keep_paused" })}
            onRaiseAndResume={(amount) => resolve.mutate({ incidentId: incident.id, action: "raise_budget_and_resume", amount })}
          />
        ))}
      </div>
    </div>
  );
}
