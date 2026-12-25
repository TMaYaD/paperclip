import type {
  CreateResourceLimitInput, ResourceLimit, ResourceQueue, ResourceQueueOrderResult, UpdateResourceLimitInput,
} from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${companyId}/resource-limits`;

export const resourceLimitsApi = {
  list: (companyId: string) => api.get<ResourceLimit[]>(base(companyId)),
  create: (companyId: string, body: CreateResourceLimitInput) => api.post<ResourceLimit>(base(companyId), body),
  update: (companyId: string, key: string, body: UpdateResourceLimitInput) =>
    api.patch<ResourceLimit>(`${base(companyId)}/${encodeURIComponent(key)}`, body),
  queue: (companyId: string, key: string) => api.get<ResourceQueue>(`${base(companyId)}/${encodeURIComponent(key)}/queue`),
  order: (companyId: string, key: string, runIds: string[]) =>
    api.put<ResourceQueueOrderResult>(`${base(companyId)}/${encodeURIComponent(key)}/queue/order`, { runIds }),
};
