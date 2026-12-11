import { describe, expect, it, vi } from "vitest";
import { describeDatabaseErrorCause, isTransientLockConflict, retryOnTransientLockConflict } from "./database-lock-conflict.js";

// Drizzle reports "Failed query: ..." and keeps the driver error as `cause`.
const wrapped = (code: string, extra: Record<string, unknown> = {}) =>
  new Error("Failed query: insert into \"workspace_operations\" ...", { cause: Object.assign(new Error("pg error"), { code, ...extra }) });

describe("database lock conflicts", () => {
  it.each(["40P01", "40001", "55P03"])("treats %s in the cause chain as a rolled-back lock conflict", code => {
    expect(isTransientLockConflict(wrapped(code))).toBe(true);
  });
  it("does not retry other database errors", () => {
    expect(isTransientLockConflict(wrapped("23505"))).toBe(false);
    expect(isTransientLockConflict(new Error("boom"))).toBe(false);
  });
  it("retries a lock conflict once and then succeeds", async () => {
    const write = vi.fn().mockRejectedValueOnce(wrapped("40P01")).mockResolvedValueOnce("ok");
    await expect(retryOnTransientLockConflict(write)).resolves.toBe("ok");
    expect(write).toHaveBeenCalledTimes(2);
  });
  it("stops after the attempt budget and never retries a non-conflict", async () => {
    const conflict = vi.fn().mockRejectedValue(wrapped("55P03"));
    await expect(retryOnTransientLockConflict(conflict)).rejects.toThrow("Failed query");
    expect(conflict).toHaveBeenCalledTimes(2);
    const unique = vi.fn().mockRejectedValue(wrapped("23505"));
    await expect(retryOnTransientLockConflict(unique, 3)).rejects.toThrow("Failed query");
    expect(unique).toHaveBeenCalledTimes(1);
  });
  it("describes the PostgreSQL cause hidden behind the Drizzle wrapper", () => {
    expect(describeDatabaseErrorCause(wrapped("40P01", { severity: "ERROR", detail: "Process 1 waits for ShareLock", routine: "DeadLockReport" })))
      .toEqual({ code: "40P01", severity: "ERROR", detail: "Process 1 waits for ShareLock", routine: "DeadLockReport", message: "pg error" });
    expect(describeDatabaseErrorCause(new Error("plain"))).toBeNull();
  });
});
