// Fork regression coverage (TMaYaD/paperclip #55, #106). Upstream pruned
// legacy-execution-recovery.test.ts; these cases cover fork-only classifier rules.
import { expect, it } from "vitest";
import { LEGACY_DISPOSITION_SUPPRESSION_KEY, isSuppressedLegacyDispositionDispatch, legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

const suppressed = {
  id: "controller-owned-run", runtimeMode: "legacy", status: "cancelled",
  errorCode: "legacy_disposition_repair_suppressed", controllerBootId: "controller-boot",
  executionStage: "dispatching", processPid: null, processGroupId: null, resultJson: null,
  contextSnapshot: { executionRetryAccounting: { version: 1, failureRetries: 2 } },
  runnerProfileJson: { [LEGACY_DISPOSITION_SUPPRESSION_KEY]: {
    version: 1, runId: "controller-owned-run", controllerBootId: "controller-boot",
    providerDispatchStarted: false, reason: "durable_wait",
  } },
};

it("recognizes only server-owned fenced disposition suppression without refunding retry accounting", () => {
  const original = structuredClone(suppressed);
  expect(isSuppressedLegacyDispositionDispatch(suppressed)).toBe(true);
  expect(isSuppressedLegacyDispositionDispatch({ ...suppressed, executionStage: "settled" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation(suppressed)).toBe(false);
  expect(suppressed).toEqual(original);
});

it.each([
  { runnerProfileJson: {} }, { controllerBootId: "foreign-controller" }, { id: "foreign-run" },
  { processPid: 123 }, { processGroupId: 123 }, { executionStage: "executing" },
  { errorCode: "cancelled" }, { status: "failed" },
  { resultJson: { workspaceRestoreFailure: "restore_unsafe_archive" } },
  { runnerProfileJson: { [LEGACY_DISPOSITION_SUPPRESSION_KEY]: { ...suppressed.runnerProfileJson[LEGACY_DISPOSITION_SUPPRESSION_KEY], providerDispatchStarted: true } } },
  { runnerProfileJson: {}, resultJson: { [LEGACY_DISPOSITION_SUPPRESSION_KEY]: suppressed.runnerProfileJson[LEGACY_DISPOSITION_SUPPRESSION_KEY] } },
])("retains UNKNOWN for missing, foreign, provider-provided or unsafe suppression proof: %j", patch => {
  const run = { ...suppressed, ...patch };
  expect(isSuppressedLegacyDispositionDispatch(run)).toBe(false);
  expect(legacyExecutionNeedsReconciliation(run)).toBe(true);
});

it("does not hold a reassignment Stop whose only failure was workspace-finalize bookkeeping", () => {
  const stopCleanupFailure = { phase: "workspace_finalize", message: "deadlock detected", databaseErrorCode: "40P01",
    recordedAt: "2026-12-08T11:17:28.750Z" };
  const run = { runtimeMode: "legacy", status: "cancelled", errorCode: "issue_reassigned",
    resultJson: { reassignmentStopRequested: true, stopCleanupFailure } };
  expect(legacyExecutionNeedsReconciliation(run)).toBe(false);
  // Without the Stop, the warning, or with a failure during execution, the
  // outcome of provider actions stays unknown and keeps its hold.
  expect(legacyExecutionNeedsReconciliation({ ...run, status: "failed" })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...run, errorCode: "cancelled", resultJson: { stopCleanupFailure } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...run, resultJson: { reassignmentStopRequested: true } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...run, resultJson: { reassignmentStopRequested: true,
    stopCleanupFailure: { ...stopCleanupFailure, phase: "execution" } } })).toBe(true);
  expect(legacyExecutionNeedsReconciliation({ ...run, resultJson: { ...run.resultJson,
    workspaceRestoreFailure: "restore_unsafe_archive" } })).toBe(true);
});
