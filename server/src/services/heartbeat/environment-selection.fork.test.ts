// Fork regression coverage (TMaYaD/paperclip #77). Upstream pruned
// environment-selection.test.ts; this keeps the reused clean task directory cases.
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agents, companies, createDb, heartbeatRuns, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { environmentService } from "../environments.js";
import { executionWorkspaceService } from "../execution-workspaces.js";
import { instanceSettingsService } from "../instance-settings.js";
import { materializeIsolatedTaskDirectory } from "../isolated-task-directory.js";
import { selectHeartbeatEnvironment, type HeartbeatEnvironmentSelectionInput } from "./environment-selection.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("heartbeat environment selection: later turns on a clean task directory", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "heartbeat-environment-selection-fork-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "environment-selection-fork");
    await mkdir(resolvePaperclipInstanceRoot(), { recursive: true });
    database = await startEmbeddedPostgresTestDatabase("heartbeat-environment-selection-fork-");
    db = createDb(database.connectionString);
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (home) await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Environment selection", issuePrefix: "ENV" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Selecting agent", status: "running", adapterType: "process" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company.id, name: "Project" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, projectId: project.id, title: "Select this environment", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id, scopeKind: "issue", status: "running", runtimeMode: "legacy" }).returning();
    const input: HeartbeatEnvironmentSelectionInput = {
      run, agent,
      task: { issueRef: issue, issueContext: issue, issueId: issue.id, executionProjectId: project.id, workspaceProjectContext: { hasWorkspace: false }, boundSourceWorkspace: null, hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: null, context: { issueId: issue.id } },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "shared_workspace", isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null, issueExecutionWorkspaceSettings: null,
      },
      config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
      services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db), instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: vi.fn(async () => null), findExecutionWorkspaceHolder: vi.fn(async () => null) },
    };
    return { input, issue };
  }

  // A board Retry on a project-free task creates a per-attempt directory and binds the
  // issue to it with only `{ mode: "isolated_workspace" }`. The next ordinary turn must
  // keep that directory's transport instead of deriving git_worktree from the mode.
  async function projectFreeAttempt(strategyType: "project_primary" | "git_worktree" = "project_primary") {
    const { input, issue } = await fixture();
    await db.update(issues).set({ projectId: null }).where(eq(issues.id, issue.id));
    const cwd = await materializeIsolatedTaskDirectory({ companyId: input.agent.companyId, issueId: issue.id, attemptId: input.run.id });
    const saved = await executionWorkspaceService(db).create({ companyId: input.agent.companyId, projectId: null, sourceIssueId: issue.id,
      name: "Clean attempt", mode: "isolated_workspace", strategyType, cwd, providerType: "local_fs" });
    if (!saved) throw new Error("Workspace fixture was not created");
    await db.update(issues).set({ executionWorkspaceId: saved.id, executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "isolated_workspace" } }).where(eq(issues.id, issue.id));
    input.task.issueRef = { ...input.task.issueRef!, executionWorkspaceId: saved.id, executionWorkspacePreference: "reuse_existing" };
    input.task.executionProjectId = null;
    input.task.workspaceProjectContext = null;
    input.policy.requestedExecutionWorkspaceMode = "isolated_workspace";
    input.policy.issueExecutionWorkspaceSettings = { mode: "isolated_workspace" };
    input.config.sourceWorkspaceConfig = { workspaceStrategy: { type: "git_worktree" } };
    return { input, saved };
  }

  it("keeps directory transport when reusing the task's own clean attempt directory", async () => {
    const { input, saved } = await projectFreeAttempt();
    const result = await selectHeartbeatEnvironment(db, input);
    expect(result.reusableExistingExecutionWorkspace?.id).toBe(saved.id);
    // Either the bound task-directory path or the reused-directory flag must keep
    // directory transport; mode alone must not request a git worktree.
    expect(result.useIsolatedTaskDirectory || result.reusesIsolatedTaskDirectory).toBe(true);
  });

  it("honors an explicitly configured Git strategy", async () => {
    const { input } = await projectFreeAttempt();
    input.policy.issueExecutionWorkspaceSettings = { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } };
    const result = await selectHeartbeatEnvironment(db, input);
    expect(result.useIsolatedTaskDirectory).toBe(false);
    expect(result.reusesIsolatedTaskDirectory).toBe(false);
  });

  it("does not treat a Git workspace as a clean task directory", async () => {
    const { input } = await projectFreeAttempt("git_worktree");
    const result = await selectHeartbeatEnvironment(db, input);
    expect(result.useIsolatedTaskDirectory).toBe(false);
    expect(result.reusesIsolatedTaskDirectory).toBe(false);
  });
});
