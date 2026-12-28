import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BudgetPolicySummary } from "@paperclipai/shared";
import { ArrowUpRight, Coins, DollarSign, ReceiptText } from "lucide-react";
import { budgetsApi } from "../api/budgets";
import { costsApi } from "../api/costs";
import { BudgetIncidentCards } from "../components/BudgetIncidentCards";
import { BudgetPolicyCard } from "../components/BudgetPolicyCard";
import { ConnectionBudgets } from "../components/ConnectionBudgets";
import { CostMetricTile } from "../components/CostMetricTile";
import { PageSkeleton } from "../components/PageSkeleton";
import { ScopedAgentCostNotice } from "../components/ScopedAgentCostNotice";
import { SubscriptionWindowBudgets } from "../components/SubscriptionWindowBudgets";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";
import { invalidateBudgetViews } from "../lib/budget-views";
import { queryKeys } from "../lib/queryKeys";

/** Every budget of the company and the open incidents: Limits, Budgets. */
export function BudgetsPanel({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { data: budgetData, isLoading: budgetLoading, error: budgetError } = useQuery({
    queryKey: queryKeys.budgets.overview(companyId),
    queryFn: () => budgetsApi.overview(companyId),
    refetchInterval: 30_000,
    staleTime: 5_000,
  });

  // Budget editors list every connection and each harness's local credentials.
  const { data: budgetConnectionData } = useQuery({
    queryKey: queryKeys.usageByConnection(companyId),
    queryFn: () => costsApi.byConnection(companyId),
    staleTime: 30_000,
  });

  const refreshBudgets = () => invalidateBudgetViews(queryClient, companyId);

  const policyMutation = useMutation({
    mutationFn: ({ summary, changes }: {
      summary: BudgetPolicySummary;
      changes: Partial<Pick<BudgetPolicySummary, "amount" | "reservationCents" | "unpricedUsagePolicy" | "isActive">>;
    }) => budgetsApi.upsertPolicy(companyId, {
      scopeType: summary.scopeType,
      scopeId: summary.scopeId,
      metric: summary.metric,
      windowKind: summary.windowKind,
      // Connection rules are separate rows; keep the edit on this rule.
      ...(summary.connectionFilter ? { connectionFilter: summary.connectionFilter } : {}),
      ...changes,
    }),
    onSuccess: refreshBudgets,
  });

  const budgetPolicies = budgetData?.policies ?? [];
  const activeBudgetIncidents = budgetData?.activeIncidents ?? [];
  const subscriptionBudgetPolicies = useMemo(
    () => budgetPolicies.filter((policy) => policy.metric === "subscription_percent"),
    [budgetPolicies],
  );
  const budgetPoliciesByScope = useMemo(() => {
    // Connection rules have their own section.
    const billed = budgetPolicies.filter((policy) => policy.metric !== "subscription_percent" && !policy.connectionFilter);
    return {
      company: billed.filter((policy) => policy.scopeType === "company"),
      agent: billed.filter((policy) => policy.scopeType === "agent"),
      project: billed.filter((policy) => policy.scopeType === "project"),
    };
  }, [budgetPolicies]);

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <ScopedAgentCostNotice />
      {budgetError ? (
        <p role="status" className="text-sm text-muted-foreground">
          {budgetData
            ? "Showing the last loaded data. Updates will resume automatically."
            : "Budget data could not be loaded. Please try again shortly."}
        </p>
      ) : null}
      {policyMutation.error && <p role="alert" className="text-sm text-destructive">Could not update the budget policy. Review your settings and try again.</p>}
      {budgetLoading ? (
        <PageSkeleton variant="costs" />
      ) : budgetError && !budgetData ? null : (
        <>
          <Card className="border-border/70 bg-(image:--gradient-extract-2)">
            <CardHeader className="px-5 pt-5 pb-3">
              <CardTitle className="text-base">Budget control plane</CardTitle>
              <CardDescription>
                Hard-stop spend limits for agents and projects, plus per-connection spend and subscription usage limits that hold only the runs on that connection.
              </CardDescription>
            </CardHeader>
            <CardContent className="grid gap-3 px-5 pb-5 pt-0 md:grid-cols-4">
              <CostMetricTile
                label="Active incidents"
                value={String(activeBudgetIncidents.length)}
                subtitle="Open soft or hard threshold crossings"
                icon={ReceiptText}
              />
              <CostMetricTile
                label="Pending approvals"
                value={String(budgetData?.pendingApprovalCount ?? 0)}
                subtitle="Budget override approvals awaiting board action"
                icon={ArrowUpRight}
              />
              <CostMetricTile
                label="Paused agents"
                value={String(budgetData?.pausedAgentCount ?? 0)}
                subtitle="Agent heartbeats blocked by budget"
                icon={Coins}
              />
              <CostMetricTile
                label="Paused projects"
                value={String(budgetData?.pausedProjectCount ?? 0)}
                subtitle="Project execution blocked by budget"
                icon={DollarSign}
              />
            </CardContent>
          </Card>

          {activeBudgetIncidents.length > 0 ? (
            <div className="space-y-3">
              <div>
                <h2 className="text-lg font-semibold">Active incidents</h2>
                <p className="text-sm text-muted-foreground">
                  Raise the budget or keep a hard stop paused. Dismiss a warning when no action is needed.
                </p>
              </div>
              <BudgetIncidentCards companyId={companyId} incidents={activeBudgetIncidents} />
            </div>
          ) : null}

          <SubscriptionWindowBudgets
            policies={subscriptionBudgetPolicies}
            connections={budgetConnectionData ?? []}
            onSave={async (input, policyId) => {
              const data = { ...input, scopeType: "company" as const, scopeId: companyId, metric: "subscription_percent" as const };
              if (policyId) await budgetsApi.updatePolicy(companyId, policyId, data);
              else await budgetsApi.upsertPolicy(companyId, data);
              refreshBudgets();
            }}
            onDelete={async (policyId) => {
              await budgetsApi.deletePolicy(companyId, policyId);
              refreshBudgets();
            }}
            onActiveChange={async (rule, isActive) => {
              // Restate the saved rule so turning it on restores the same limit and window.
              await budgetsApi.updatePolicy(companyId, rule.policyId, {
                scopeType: rule.scopeType, scopeId: rule.scopeId, metric: "subscription_percent", windowKind: rule.windowKind,
                connectionFilter: rule.connectionFilter ?? null, amount: rule.configuredAmount ?? rule.amount,
                progressive: rule.progressive === true, pacePercent: rule.progressive ? rule.pacePercent ?? null : null, isActive,
                modelFilter: rule.modelFilter ?? null,
              });
              refreshBudgets();
            }}
          />

          <ConnectionBudgets
            policies={budgetPolicies}
            connections={budgetConnectionData ?? []}
            onSave={async (input, policyId) => {
              const data = { ...input, scopeType: "company" as const, scopeId: companyId, metric: "billed_cents" as const, windowKind: "calendar_month_utc" as const };
              if (policyId) await budgetsApi.updatePolicy(companyId, policyId, data);
              else await budgetsApi.upsertPolicy(companyId, data);
              refreshBudgets();
            }}
            onDelete={async (policyId) => {
              await budgetsApi.deletePolicy(companyId, policyId);
              refreshBudgets();
            }}
            onActiveChange={async (rule, isActive) => {
              await budgetsApi.updatePolicy(companyId, rule.policyId, {
                scopeType: rule.scopeType, scopeId: rule.scopeId, metric: "billed_cents", windowKind: rule.windowKind,
                connectionFilter: rule.connectionFilter ?? null, amount: rule.configuredAmount ?? rule.amount, isActive,
              });
              refreshBudgets();
            }}
          />

          <div className="space-y-5">
            {(["company", "agent", "project"] as const).map((scopeType) => {
              const rows = budgetPoliciesByScope[scopeType];
              if (rows.length === 0) return null;
              return (
                <section key={scopeType} className="space-y-3">
                  <div>
                    <h2 className="text-lg font-semibold capitalize">{scopeType === "company" ? "organization" : scopeType} budgets</h2>
                    <p className="text-sm text-muted-foreground">
                      {scopeType === "company"
                        ? "Organization-wide monthly policy."
                        : scopeType === "agent"
                          ? "Recurring monthly spend policies for individual agents."
                          : "Lifetime spend policies for execution-bound projects."}
                    </p>
                  </div>
                  <div className="grid gap-4 xl:grid-cols-2">
                    {rows.map((summary) => (
                      <BudgetPolicyCard
                        key={summary.policyId}
                        summary={summary}
                        onReservationChange={(reservationCents) => policyMutation.mutate({ summary, changes: { reservationCents } })}
                        onUnpricedUsagePolicyChange={(unpricedUsagePolicy) => policyMutation.mutate({ summary, changes: { unpricedUsagePolicy } })}
                        onActiveChange={(isActive) => policyMutation.mutate({ summary, changes: { isActive } })}
                        isSaving={policyMutation.isPending}
                        onSave={(amount) =>
                          policyMutation.mutate({ summary, changes: { amount } })}
                      />
                    ))}
                  </div>
                </section>
              );
            })}

            {budgetPolicies.length === 0 ? (
              <Card>
                <CardContent className="px-5 py-8 text-sm text-muted-foreground">
                  No budget policies yet. Set agent and project budgets from their detail pages, or use the existing organization monthly budget control.
                </CardContent>
              </Card>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
