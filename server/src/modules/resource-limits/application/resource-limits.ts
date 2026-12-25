export type ResourceLimitRecord = {
  id: string; companyId: string; key: string; name: string; description: string | null; slots: number;
  prioritiserAgentId: string | null; archivedAt: Date | null; createdAt: Date; updatedAt: Date;
  heldCount: number; waitingCount: number;
};

export type ResourceLimitActor = { agentId: string | null; userId: string | null };
export type CreateResourceLimit = { key: string; name: string; description?: string | null; slots: number; prioritiserAgentId?: string | null };
export type ChangeResourceLimit = { name?: string; description?: string | null; slots?: number;
  prioritiserAgentId?: string | null; archived?: boolean };

/** Storage the commands need. `Tx` is the store's own transaction handle; commands only pass it through. */
export interface ResourceLimitStorePort<Tx> {
  list(companyId: string, options?: { includeArchived?: boolean }): Promise<ResourceLimitRecord[]>;
  findByKey(companyId: string, key: string): Promise<ResourceLimitRecord | null>;
  agentInCompany(companyId: string, agentId: string): Promise<boolean>;
  insert(companyId: string, values: { key: string; name: string; description: string | null; slots: number;
    prioritiserAgentId: string | null; createdByAgentId: string | null; createdByUserId: string | null }): Promise<ResourceLimitRecord | null>;
  update(companyId: string, key: string, change: ChangeResourceLimit,
    beforeWrite: (tx: Tx, effect: { mayAdmit: boolean }) => Promise<void>): Promise<{ before: { slots: number; archivedAt: Date | null } } | null>;
}

export type ResourceLimitResult =
  | { kind: "ok"; resource: ResourceLimitRecord }
  | { kind: "not_found" | "key_taken" | "prioritiser_not_in_company" };

/**
 * Resource limit commands. `notifyDispatch` registers queued-run dispatch in
 * the store's transaction; it is called before a write that can admit waiting
 * runs, so a freed slot is never left without a dispatch.
 */
export function createResourceLimitCommands<Tx>(store: ResourceLimitStorePort<Tx>,
  deps: { notifyDispatch(tx: Tx, companyId: string): Promise<void> }) {
  async function prioritiserAllowed(companyId: string, agentId: string | null | undefined) {
    return !agentId || store.agentInCompany(companyId, agentId);
  }
  return {
    list: (companyId: string, options?: { includeArchived?: boolean }) => store.list(companyId, options),

    async get(companyId: string, key: string): Promise<ResourceLimitResult> {
      const resource = await store.findByKey(companyId, key);
      return resource ? { kind: "ok", resource } : { kind: "not_found" };
    },

    async create(companyId: string, input: CreateResourceLimit, actor: ResourceLimitActor): Promise<ResourceLimitResult> {
      if (!await prioritiserAllowed(companyId, input.prioritiserAgentId)) return { kind: "prioritiser_not_in_company" };
      const resource = await store.insert(companyId, { key: input.key, name: input.name, description: input.description ?? null,
        slots: input.slots, prioritiserAgentId: input.prioritiserAgentId ?? null,
        createdByAgentId: actor.agentId, createdByUserId: actor.agentId ? null : actor.userId });
      return resource ? { kind: "ok", resource } : { kind: "key_taken" };
    },

    async update(companyId: string, key: string, change: ChangeResourceLimit): Promise<ResourceLimitResult> {
      if (!await prioritiserAllowed(companyId, change.prioritiserAgentId)) return { kind: "prioritiser_not_in_company" };
      const written = await store.update(companyId, key, change, async (tx, effect) => {
        if (effect.mayAdmit) await deps.notifyDispatch(tx, companyId);
      });
      if (!written) return { kind: "not_found" };
      const resource = await store.findByKey(companyId, key);
      return resource ? { kind: "ok", resource } : { kind: "not_found" };
    },
  };
}
