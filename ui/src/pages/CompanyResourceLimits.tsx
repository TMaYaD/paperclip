import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ResourceLimit, ResourceQueueEntry } from "@paperclipai/shared";
import { ArrowDown, ArrowUp, Layers, Plus } from "lucide-react";
import { agentsApi } from "../api/agents";
import { resourceLimitsApi } from "../api/resourceLimits";
import { Button } from "../components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { Link } from "../lib/router";
import { queryKeys } from "../lib/queryKeys";
import { issueUrl, relativeTime } from "../lib/utils";

const KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const selectClass = "w-full rounded-md border border-input bg-background px-3 py-2 text-sm";
const errorText = (error: unknown) => (error instanceof Error ? error.message : "The change was not saved. Try again.");

type Draft = { key: string; name: string; slots: string; description: string; prioritiserAgentId: string };
const emptyDraft: Draft = { key: "", name: "", slots: "1", description: "", prioritiserAgentId: "" };

export function CompanyResourceLimits() {
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const companyId = selectedCompanyId ?? "";
  const [editing, setEditing] = useState<ResourceLimit | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [archiving, setArchiving] = useState<ResourceLimit | null>(null);
  const [openQueueKey, setOpenQueueKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBreadcrumbs([
      { label: selectedCompany?.name ?? "Company", href: "/dashboard" },
      { label: "Settings", href: "/company/settings" },
      { label: "Resource limits" },
    ]);
  }, [setBreadcrumbs, selectedCompany?.name]);

  const limits = useQuery({ queryKey: queryKeys.resourceLimits.list(companyId),
    queryFn: () => resourceLimitsApi.list(companyId), enabled: Boolean(companyId) });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId) });
  const agentNames = useMemo(() => new Map((agents.data ?? []).map(agent => [agent.id, agent.name])), [agents.data]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.resourceLimits.list(companyId) });

  const save = useMutation({
    mutationFn: () => {
      const body = { name: draft.name.trim(), slots: Number(draft.slots), description: draft.description.trim() || null,
        prioritiserAgentId: draft.prioritiserAgentId || null };
      return editing && editing !== "new"
        ? resourceLimitsApi.update(companyId, editing.key, body)
        : resourceLimitsApi.create(companyId, { key: draft.key.trim(), ...body });
    },
    onSuccess: async () => { setEditing(null); await refresh(); },
    onError: (failure) => setError(errorText(failure)),
  });
  const archive = useMutation({
    mutationFn: (resource: ResourceLimit) => resourceLimitsApi.update(companyId, resource.key, { archived: true }),
    onSuccess: async () => { setArchiving(null); await refresh(); },
    onError: (failure) => setError(errorText(failure)),
  });

  function openEditor(resource: ResourceLimit | "new") {
    setError(null);
    setDraft(resource === "new" ? emptyDraft : { key: resource.key, name: resource.name, slots: String(resource.slots),
      description: resource.description ?? "", prioritiserAgentId: resource.prioritiserAgentId ?? "" });
    setEditing(resource);
  }

  if (!selectedCompanyId) {
    return (
      <div className="text-sm text-muted-foreground">
        No organization selected. Select an organization from the switcher above.
      </div>
    );
  }

  const isNew = editing === "new";
  const slots = Number(draft.slots);
  const validDraft = draft.name.trim().length > 0 && Number.isInteger(slots) && slots >= 0 && draft.slots.trim() !== ""
    && (!isNew || KEY_PATTERN.test(draft.key.trim()));
  const rows = limits.data ?? [];

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <Layers className="h-5 w-5 text-muted-foreground" />
          <h1 className="text-lg font-semibold">Resource limits</h1>
        </div>
        <Button size="sm" onClick={() => openEditor("new")}><Plus className="size-4" />Add resource</Button>
      </div>
      <p className="text-sm text-muted-foreground">
        A resource limit is something only a few runs can use at once, such as a build machine or a licence seat.
        A run that needs it holds one slot while it runs. When every slot is taken, the run waits in line and starts
        when a slot frees. To make runs use a resource, add its key under Resources in an agent's run policy.
      </p>

      {limits.isError && <p role="alert" className="text-sm text-destructive">Resource limits did not load. Reload the page to try again.</p>}
      <div role="table" aria-label="Resource limits" className="divide-y divide-border rounded-md border border-border">
        {rows.map((resource) => (
          <div role="row" key={resource.id} className="space-y-3 px-5 py-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div role="cell" className="min-w-0 space-y-1">
                <div className="text-sm font-medium">{resource.name}</div>
                <div className="font-mono text-xs text-muted-foreground">{resource.key}</div>
                {resource.description && <div className="text-sm text-muted-foreground">{resource.description}</div>}
              </div>
              <div role="cell" className="text-right">
                <div className="text-2xl font-semibold tabular-nums tracking-tight">
                  {resource.heldCount}<span className="text-sm font-normal text-muted-foreground"> of {resource.slots} in use</span>
                </div>
                <div className="text-xs text-muted-foreground">
                  {resource.waitingCount === 0 ? "No runs waiting" : `${resource.waitingCount} waiting`}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div role="cell" className="text-xs text-muted-foreground">
                {resource.prioritiserAgentId
                  ? `Order set by ${agentNames.get(resource.prioritiserAgentId) ?? "an agent"}`
                  : "Default order: task priority, then arrival"}
              </div>
              <div role="cell" className="flex items-center gap-1">
                <Button variant="ghost" size="sm" aria-expanded={openQueueKey === resource.key}
                  onClick={() => setOpenQueueKey(openQueueKey === resource.key ? null : resource.key)}>
                  {openQueueKey === resource.key ? "Hide queue" : "Show queue"}
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Edit ${resource.name}`} onClick={() => openEditor(resource)}>Edit</Button>
                <Button variant="ghost" size="sm" aria-label={`Archive ${resource.name}`}
                  onClick={() => { setError(null); setArchiving(resource); }}>Archive</Button>
              </div>
            </div>
            {openQueueKey === resource.key && <ResourceQueuePanel companyId={companyId} resourceKey={resource.key} onChanged={refresh} />}
          </div>
        ))}
        {!limits.isLoading && rows.length === 0 && (
          <div role="row"><div role="cell" className="px-5 py-8 text-sm text-muted-foreground">
            No resource limits. Add a resource to cap how many runs use it at once.
          </div></div>
        )}
      </div>

      <Dialog open={editing !== null} onOpenChange={(open) => { if (!open && !save.isPending) setEditing(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{isNew ? "Add resource" : "Edit resource"}</DialogTitle>
            <DialogDescription>Runs that need this resource wait when all its slots are in use.</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); setError(null); save.mutate(); }}>
            <div className="space-y-2">
              <Label htmlFor="resource-limit-name">Name</Label>
              <Input id="resource-limit-name" maxLength={120} placeholder="Build machine" value={draft.name} disabled={save.isPending}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="resource-limit-key">Key</Label>
              <Input id="resource-limit-key" className="font-mono" maxLength={80} placeholder="build-machine" value={draft.key}
                disabled={save.isPending || !isNew} onChange={(event) => setDraft({ ...draft, key: event.target.value })} />
              <p className="text-xs text-muted-foreground">
                {isNew ? "Lowercase letters, numbers and hyphens. Agents and tasks name the resource by this key. It cannot change later."
                  : "The key cannot change."}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="resource-limit-slots">Slots</Label>
              <Input id="resource-limit-slots" type="number" min={0} step={1} value={draft.slots} disabled={save.isPending}
                onChange={(event) => setDraft({ ...draft, slots: event.target.value })} />
              <p className="text-xs text-muted-foreground">How many runs can use the resource at once. 0 holds every run that needs it.</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="resource-limit-prioritiser">Queue order</Label>
              <select id="resource-limit-prioritiser" className={selectClass} value={draft.prioritiserAgentId} disabled={save.isPending}
                onChange={(event) => setDraft({ ...draft, prioritiserAgentId: event.target.value })}>
                <option value="">Default: task priority, then arrival</option>
                {(agents.data ?? []).map(agent => <option key={agent.id} value={agent.id}>Set by {agent.name}</option>)}
              </select>
              <p className="text-xs text-muted-foreground">
                An agent you choose is woken when the line changes and decides which run goes first. The line never waits for it.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="resource-limit-description">Description</Label>
              <Textarea id="resource-limit-description" maxLength={2000} rows={2} value={draft.description} disabled={save.isPending}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
            </div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={save.isPending} onClick={() => setEditing(null)}>Cancel</Button>
              <Button type="submit" disabled={save.isPending || !validDraft}>{save.isPending ? "Saving…" : isNew ? "Add resource" : "Save resource"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={archiving !== null} onOpenChange={(open) => { if (!open && !archive.isPending) setArchiving(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Archive {archiving?.name}?</DialogTitle>
            <DialogDescription>
              Runs stop waiting for this resource and it no longer limits anything.
              {archiving && archiving.waitingCount > 0 ? ` ${archiving.waitingCount} waiting ${archiving.waitingCount === 1 ? "run" : "runs"} can start.` : ""}
              {" "}The key stays reserved.
            </DialogDescription>
          </DialogHeader>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={archive.isPending} onClick={() => setArchiving(null)}>Cancel</Button>
            <Button variant="destructive" disabled={archive.isPending} onClick={() => archiving && archive.mutate(archiving)}>
              {archive.isPending ? "Archiving…" : "Archive resource"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function entryLabel(entry: ResourceQueueEntry) {
  return entry.task ? `${entry.task.identifier ?? "Task"} · ${entry.task.title}` : "Run without a task";
}

/** Who holds the resource and who waits, in the order runs will start. The board can move a waiting run. */
function ResourceQueuePanel({ companyId, resourceKey, onChanged }: { companyId: string; resourceKey: string; onChanged: () => unknown }) {
  const queryClient = useQueryClient();
  const queryKey = queryKeys.resourceLimits.queue(companyId, resourceKey);
  const queue = useQuery({ queryKey, queryFn: () => resourceLimitsApi.queue(companyId, resourceKey) });
  const reorder = useMutation({
    mutationFn: (runIds: string[]) => resourceLimitsApi.order(companyId, resourceKey, runIds),
    onSettled: async () => { await queryClient.invalidateQueries({ queryKey }); await onChanged(); },
  });
  if (queue.isLoading) return <p className="text-xs text-muted-foreground">Loading queue…</p>;
  if (queue.isError || !queue.data) return <p role="alert" className="text-sm text-destructive">The queue did not load. Close and open it to try again.</p>;
  const { holders, waiting } = queue.data;
  const move = (index: number, offset: number) => {
    const runIds = waiting.map(entry => entry.runId);
    const [moved] = runIds.splice(index, 1);
    runIds.splice(index + offset, 0, moved!);
    reorder.mutate(runIds);
  };
  const entryRow = (entry: ResourceQueueEntry, index: number | null) => (
    <li key={entry.runId} className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="truncate text-sm">
          {index !== null && <span className="mr-2 font-mono text-xs text-muted-foreground">{index + 1}</span>}
          {entry.task ? <Link to={issueUrl(entry.task)} className="hover:underline">{entryLabel(entry)}</Link> : entryLabel(entry)}
        </div>
        <div className="text-xs text-muted-foreground">
          {entry.agentName ?? "Agent"}
          {entry.task ? ` · ${entry.task.priority} priority` : ""}
          {index === null ? (entry.heldAt ? ` · started ${relativeTime(entry.heldAt)}` : "") : ` · waiting since ${relativeTime(entry.waitingSince)}`}
        </div>
      </div>
      {index !== null && (
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="icon-sm" disabled={reorder.isPending || index === 0}
            aria-label={`Move ${entryLabel(entry)} up`} onClick={() => move(index, -1)}><ArrowUp className="size-4" /></Button>
          <Button variant="ghost" size="icon-sm" disabled={reorder.isPending || index === waiting.length - 1}
            aria-label={`Move ${entryLabel(entry)} down`} onClick={() => move(index, 1)}><ArrowDown className="size-4" /></Button>
        </div>
      )}
    </li>
  );
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div>
        <h2 className="text-xs font-medium text-muted-foreground">In use</h2>
        {holders.length === 0 ? <p className="py-2 text-sm text-muted-foreground">No run is using this resource.</p>
          : <ul className="divide-y divide-border">{holders.map(entry => entryRow(entry, null))}</ul>}
      </div>
      <div>
        <h2 className="text-xs font-medium text-muted-foreground">Waiting, next to start first</h2>
        {waiting.length === 0 ? <p className="py-2 text-sm text-muted-foreground">No run is waiting.</p>
          : <ul className="divide-y divide-border">{waiting.map((entry, index) => entryRow(entry, index))}</ul>}
      </div>
      {reorder.isError && <p role="alert" className="text-sm text-destructive">The order was not saved. Try again.</p>}
    </div>
  );
}
