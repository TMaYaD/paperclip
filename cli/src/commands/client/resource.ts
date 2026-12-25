import { Command } from "commander";
import {
  addCommonClientOptions,
  apiPath,
  handleCommandError,
  printOutput,
  resolveCommandContext,
  type BaseClientOptions,
} from "./common.js";

interface CompanyOptions extends BaseClientOptions {
  companyId?: string;
  includeArchived?: boolean;
  payloadJson?: string;
  runIds?: string;
}

type Context = ReturnType<typeof resolveCommandContext>;

export function registerResourceCommands(program: Command): void {
  const resource = program.command("resource").description("Resource limits: named resources with a fixed number of run slots");

  add(resource.command("list").description("List resource limits with held and waiting counts")
    .option("--include-archived", "Include archived resource limits"),
  (ctx, opts) => ctx.api.get(`${apiPath`/api/companies/${ctx.companyId}/resource-limits`}${opts.includeArchived ? "?includeArchived=true" : ""}`));

  add(resource.command("get").description("Get one resource limit").argument("<key>", "Resource key"),
    (ctx, _opts, key) => ctx.api.get(apiPath`/api/companies/${ctx.companyId}/resource-limits/${key}`));

  add(resource.command("create").description("Create a resource limit")
    .requiredOption("--payload-json <json>", "JSON payload: key, name, slots, description?, prioritiserAgentId?"),
  (ctx, opts) => ctx.api.post(apiPath`/api/companies/${ctx.companyId}/resource-limits`, JSON.parse(opts.payloadJson ?? "{}")));

  add(resource.command("update").description("Update a resource limit").argument("<key>", "Resource key")
    .requiredOption("--payload-json <json>", "JSON payload: name?, slots?, description?, prioritiserAgentId?, archived?"),
  (ctx, opts, key) => ctx.api.patch(apiPath`/api/companies/${ctx.companyId}/resource-limits/${key}`, JSON.parse(opts.payloadJson ?? "{}")));

  add(resource.command("queue").description("Show the runs that hold and wait for a resource, in admission order")
    .argument("<key>", "Resource key"),
  (ctx, _opts, key) => ctx.api.get(apiPath`/api/companies/${ctx.companyId}/resource-limits/${key}/queue`));

  add(resource.command("order").description("Set the order of the waiting runs (prioritiser agent or board)")
    .argument("<key>", "Resource key")
    .option("--run-ids <ids>", "Comma-separated run IDs, first to start first")
    .option("--payload-json <json>", "JSON payload: { runIds: [...] }"),
  (ctx, opts, key) => ctx.api.put(apiPath`/api/companies/${ctx.companyId}/resource-limits/${key}/queue/order`,
    opts.payloadJson ? JSON.parse(opts.payloadJson) : { runIds: (opts.runIds ?? "").split(",").map(id => id.trim()).filter(Boolean) }));
}

function add(command: Command, run: (ctx: Context, opts: CompanyOptions, key: string) => Promise<unknown>): void {
  addCommonClientOptions(
    command.option("-C, --company-id <id>", "Company ID").action(async (...args: unknown[]) => {
      try {
        const key = typeof args[0] === "string" ? args[0] : "";
        const opts = (typeof args[0] === "string" ? args[1] : args[0]) as CompanyOptions;
        const ctx = resolveCommandContext(opts, { requireCompany: true });
        printOutput(await run(ctx, opts, key), { json: ctx.json });
      } catch (err) {
        handleCommandError(err);
      }
    }),
    { includeCompany: false },
  );
}
