import { useEffect } from "react";
import { Gauge } from "lucide-react";
import { EmptyState } from "../components/EmptyState";
import { PageTabBar } from "../components/PageTabBar";
import { Tabs } from "../components/ui/tabs";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { LIMITS_SECTIONS, limitsSectionHref, rememberLimitsSection, type LimitsSection } from "../lib/limits-navigation";
import { useNavigate } from "../lib/router";
import { BudgetsPanel } from "./BudgetsPanel";
import { CompanyResourceLimits } from "./CompanyResourceLimits";

/** What the company may spend (Budgets) and how many runs may share a resource (Concurrency). */
export function Limits({ section }: { section: LimitsSection }) {
  const navigate = useNavigate();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  useEffect(() => {
    rememberLimitsSection(section);
    const current = LIMITS_SECTIONS.find((candidate) => candidate.value === section);
    setBreadcrumbs([{ label: "Limits", href: "/limits" }, { label: current?.label ?? "Budgets" }]);
  }, [section, setBreadcrumbs]);

  if (!selectedCompanyId) {
    return <EmptyState icon={Gauge} message="Select an organization to view its limits." />;
  }

  const openSection = (value: string) => navigate(limitsSectionHref(value as LimitsSection));

  return (
    <div className="min-w-0 max-w-full space-y-6">
      <h1 className="text-3xl font-semibold tracking-tight text-foreground">Limits</h1>
      <Tabs value={section} onValueChange={openSection}>
        <PageTabBar items={LIMITS_SECTIONS} value={section} onValueChange={openSection} align="start" />
      </Tabs>
      {section === "budgets"
        ? <BudgetsPanel key={selectedCompanyId} companyId={selectedCompanyId} />
        : <CompanyResourceLimits key={selectedCompanyId} />}
    </div>
  );
}
