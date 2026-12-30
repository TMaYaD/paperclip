import { useState } from "react";
import type { Issue } from "@paperclipai/shared";
import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { resourceLimitsApi } from "../../api/resourceLimits";
import { readExecutionPolicy, withPolicyResources } from "../../lib/issue-execution-policy";
import { queryKeys } from "../../lib/queryKeys";
import { cn } from "../../lib/utils";
import { PropertyPicker } from "./property-picker";

/**
 * The resource limits this task's runs need a slot of. Resources that the
 * agent's run policy adds are not listed: they are not the task's to remove.
 */
export function IssueResourcesRow({ issue, inline, onUpdate }: {
  issue: Pick<Issue, "companyId" | "executionPolicy">;
  inline?: boolean;
  onUpdate: (data: Record<string, unknown>) => void;
}) {
  const [open, setOpen] = useState(false);
  const limits = useQuery({
    queryKey: queryKeys.resourceLimits.list(issue.companyId),
    queryFn: () => resourceLimitsApi.list(issue.companyId),
    enabled: Boolean(issue.companyId),
  });
  const policy = readExecutionPolicy(issue.executionPolicy);
  if (!policy.success) return null;
  const selected = policy.data?.resources ?? [];
  const available = limits.data ?? [];
  const failed = Boolean(limits.error) && !limits.data;
  // A company without resource limits has nothing to choose.
  if (selected.length === 0 && available.length === 0 && !failed) return null;

  const names = new Map(available.map((limit) => [limit.key, limit.name]));
  // A key without an active limit stays listed, so it can still be removed.
  const options = [...available.map((limit) => limit.key), ...selected.filter((key) => !names.has(key))];
  const label = selected.map((key) => names.get(key) ?? key).join(", ");
  const save = (keys: string[]) => onUpdate({ executionPolicy: withPolicyResources(issue.executionPolicy, keys) });
  const optionClass = "flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded hover:bg-accent/50 text-left";

  return (
    <PropertyPicker
      inline={inline}
      label="Resources"
      open={open}
      onOpenChange={setOpen}
      triggerContent={label
        ? <span className="text-sm truncate min-w-0" title={label}>{label}</span>
        : <span className="text-sm text-muted-foreground">None</span>}
      triggerClassName="min-w-0 max-w-full"
      popoverClassName="w-56"
    >
      {failed && <p role="alert" className="px-2 py-1.5 text-xs text-destructive">Resource limits did not load. Reload the page to try again.</p>}
      <div className="max-h-48 overflow-y-auto overscroll-contain">
        <button type="button" aria-pressed={selected.length === 0} className={cn(optionClass, selected.length === 0 && "bg-accent")}
          onClick={() => { if (selected.length > 0) save([]); }}>
          No resources
        </button>
        {options.map((key) => {
          const isSelected = selected.includes(key);
          return (
            <button key={key} type="button" aria-pressed={isSelected} className={cn(optionClass, isSelected && "bg-accent")}
              onClick={() => save(isSelected ? selected.filter((candidate) => candidate !== key) : [...selected, key])}>
              <span className="min-w-0 flex-1 truncate" title={key}>{names.get(key) ?? key}</span>
              {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-foreground" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      <p className="mt-1 border-t border-border px-2 py-1.5 text-xs text-muted-foreground">
        Runs of this task wait for a free slot of each resource. Without one, a waiting run can start sooner.
      </p>
    </PropertyPicker>
  );
}
