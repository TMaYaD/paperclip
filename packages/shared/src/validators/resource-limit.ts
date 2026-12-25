import { z } from "zod";

export const resourceLimitKeySchema = z.string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Resource key must be URL-safe lowercase kebab-case");

/** The resources a run needs, declared on an agent's runtime config or a task's execution policy. */
export const resourceRequirementsSchema = z.array(resourceLimitKeySchema).max(20);

const slotsSchema = z.number().int().min(0).max(10_000);

export const createResourceLimitSchema = z.object({
  key: resourceLimitKeySchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2_000).nullable().optional(),
  slots: slotsSchema,
  prioritiserAgentId: z.string().guid().nullable().optional(),
}).strict();

export const updateResourceLimitSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(2_000).nullable().optional(),
  slots: slotsSchema.optional(),
  prioritiserAgentId: z.string().guid().nullable().optional(),
  archived: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "At least one resource field is required");

export const orderResourceQueueSchema = z.object({
  runIds: z.array(z.string().guid()).max(1_000),
}).strict();

export type CreateResourceLimitInput = z.infer<typeof createResourceLimitSchema>;
export type UpdateResourceLimitInput = z.infer<typeof updateResourceLimitSchema>;
export type OrderResourceQueueInput = z.infer<typeof orderResourceQueueSchema>;
