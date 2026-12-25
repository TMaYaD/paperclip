import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  createResourceLimitSchema, orderResourceQueueSchema, resourceLimitKeySchema, updateResourceLimitSchema,
  type ResourceLimit, type ResourceQueue, type ResourceQueueEntry, type ResourceQueueOrderResult,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  createResourceLimits, orderResourceQueue, readResourceQueue,
  type QueueEntryRow, type ResourceLimitRecord, type ResourceLimitResult,
} from "../modules/resource-limits/index.js";
import { logActivity } from "../services/activity-log.js";
import { notifyQueuedRunDispatch } from "../services/run-dispatch-notifications.js";
import { assertBoard, assertBoardOrAgent, assertCompanyAccess, getActorInfo } from "./authz.js";

function present(record: ResourceLimitRecord): ResourceLimit {
  return {
    id: record.id, companyId: record.companyId, key: record.key, name: record.name, description: record.description,
    slots: record.slots, prioritiserAgentId: record.prioritiserAgentId,
    archivedAt: record.archivedAt?.toISOString() ?? null, heldCount: record.heldCount, waitingCount: record.waitingCount,
    createdAt: record.createdAt.toISOString(), updatedAt: record.updatedAt.toISOString(),
  };
}

function presentEntry(entry: QueueEntryRow): ResourceQueueEntry {
  return { ...entry, waitingSince: entry.waitingSince.toISOString(), heldAt: entry.heldAt?.toISOString() ?? null };
}

function resourceOrThrow(result: ResourceLimitResult): ResourceLimitRecord {
  switch (result.kind) {
    case "ok": return result.resource;
    case "not_found": throw notFound("Resource limit not found");
    case "key_taken": throw conflict("A resource limit with this key already exists");
    case "prioritiser_not_in_company": throw unprocessable("The prioritiser must be an agent of this company");
  }
}

function resourceKey(req: Request): string {
  const parsed = resourceLimitKeySchema.safeParse(req.params.key);
  if (!parsed.success) throw notFound("Resource limit not found");
  return parsed.data;
}

/** Limits are company configuration: the board changes them. `assertCompanyAccess` keeps viewers read-only. */
function assertCanManage(req: Request, companyId: string) {
  assertBoard(req);
  assertCompanyAccess(req, companyId);
}

export function resourceLimitRoutes(db: Db) {
  const router = Router();
  const limits = createResourceLimits(db, { notifyDispatch: (tx, companyId) => notifyQueuedRunDispatch(tx, { companyId }) });

  async function record(req: Request, companyId: string, action: string, resource: ResourceLimitRecord, details: Record<string, unknown>) {
    const actor = getActorInfo(req);
    await logActivity(db, { companyId, actorType: actor.actorType, actorId: actor.actorId, agentId: actor.agentId,
      runId: actor.runId, action, entityType: "resource_limit", entityId: resource.id, details: { key: resource.key, ...details } });
  }

  router.get("/companies/:companyId/resource-limits", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoardOrAgent(req);
    assertCompanyAccess(req, companyId);
    const rows = await limits.list(companyId, { includeArchived: req.query.includeArchived === "true" });
    res.json(rows.map(present));
  });

  router.get("/companies/:companyId/resource-limits/:key", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoardOrAgent(req);
    assertCompanyAccess(req, companyId);
    res.json(present(resourceOrThrow(await limits.get(companyId, resourceKey(req)))));
  });

  router.post("/companies/:companyId/resource-limits", validate(createResourceLimitSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCanManage(req, companyId);
    const actor = getActorInfo(req);
    const resource = resourceOrThrow(await limits.create(companyId, req.body,
      { agentId: actor.agentId, userId: actor.actorType === "user" ? actor.actorId : null }));
    await record(req, companyId, "resource_limit.created", resource,
      { slots: resource.slots, prioritiserAgentId: resource.prioritiserAgentId });
    res.status(201).json(present(resource));
  });

  router.patch("/companies/:companyId/resource-limits/:key", validate(updateResourceLimitSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCanManage(req, companyId);
    const resource = resourceOrThrow(await limits.update(companyId, resourceKey(req), req.body));
    await record(req, companyId, "resource_limit.updated", resource, { change: req.body });
    res.json(present(resource));
  });

  router.get("/companies/:companyId/resource-limits/:key/queue", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoardOrAgent(req);
    assertCompanyAccess(req, companyId);
    const queue = await readResourceQueue(db, companyId, resourceKey(req));
    if (!queue) throw notFound("Resource limit not found");
    const body: ResourceQueue = { resource: present(queue.resource), holders: queue.holders.map(presentEntry),
      waiting: queue.waiting.map(presentEntry) };
    res.json(body);
  });

  // The order belongs to the resource's prioritiser agent; the board can always set it.
  router.put("/companies/:companyId/resource-limits/:key/queue/order", validate(orderResourceQueueSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertBoardOrAgent(req);
    assertCompanyAccess(req, companyId);
    const key = resourceKey(req);
    const resource = resourceOrThrow(await limits.get(companyId, key));
    if (req.actor.type === "agent" && req.actor.agentId !== resource.prioritiserAgentId)
      throw forbidden("Only the prioritiser of this resource can order its queue");
    const ordered = await orderResourceQueue(db, { companyId, key, runIds: req.body.runIds }, async (tx, effect) => {
      if (effect.slotFree) await notifyQueuedRunDispatch(tx, { companyId });
    });
    if (!ordered) throw notFound("Resource limit not found");
    await record(req, companyId, "resource_limit.queue_ordered", resource, { ranked: ordered.ranked, skipped: ordered.skipped });
    const body: ResourceQueueOrderResult = { ranked: ordered.ranked, skipped: ordered.skipped };
    res.json(body);
  });

  return router;
}
