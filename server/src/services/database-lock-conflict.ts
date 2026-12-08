/**
 * PostgreSQL errors that abort a whole transaction because of lock contention:
 * deadlock victim (40P01), serialization failure (40001) and lock timeout
 * (55P03). The rolled-back transaction left nothing behind, so the identical
 * write can be retried.
 */
const TRANSIENT_LOCK_CONFLICT_CODES = new Set(["40P01", "40001", "55P03"]);

function causeChain(error: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 4; depth++) {
    chain.push(current as Record<string, unknown>);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export function isTransientLockConflict(error: unknown): boolean {
  return causeChain(error).some(value => typeof value.code === "string" && TRANSIENT_LOCK_CONFLICT_CODES.has(value.code));
}

export async function retryOnTransientLockConflict<T>(write: () => Promise<T>, attempts = 2): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (attempt >= attempts || !isTransientLockConflict(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 25 * attempt));
    }
  }
}

const DATABASE_ERROR_FIELDS = ["code", "severity", "constraint", "table", "column", "routine", "detail", "message"] as const;

/**
 * Drizzle wraps the driver error as `cause` ("Failed query: ..."), and pino's
 * error serializer omits it. Return the PostgreSQL fields of the first error
 * in the chain that carries a SQLSTATE, so a log line can name the real failure.
 */
export function describeDatabaseErrorCause(error: unknown): Partial<Record<(typeof DATABASE_ERROR_FIELDS)[number], string>> | null {
  const source = causeChain(error).find(value => typeof value.code === "string" && /^[0-9A-Z]{5}$/.test(value.code));
  if (!source) return null;
  const described: Partial<Record<(typeof DATABASE_ERROR_FIELDS)[number], string>> = {};
  for (const field of DATABASE_ERROR_FIELDS) {
    if (typeof source[field] === "string" && source[field]) described[field] = source[field] as string;
  }
  return described;
}
