import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkpointDb, closeCheckpointDb, closeFileStorageDb, closeLivenessDb, createDb, createOwnedDatabaseListener,
  fileStorageDb, livenessDb, withDedicatedDbConnection, type Db,
} from "./client.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported || process.platform === "win32")("createDb socketPath", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let tcp: Db;
  let db: Db;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("socket-transport-");
    tcp = createDb(temporary.connectionString, { maxConnections: 1 });
    const [row] = await tcp.execute<{ directory: string; port: string }>(
      sql`select split_part(current_setting('unix_socket_directories'), ',', 1) as directory, current_setting('port') as port`);
    db = createDb(temporary.connectionString, { maxConnections: 2, socketPath: `${row.directory.trim()}/.s.PGSQL.${row.port}` });
  }, 90_000);
  afterAll(async () => {
    if (db) {
      await Promise.all([closeLivenessDb(db, 1), closeCheckpointDb(db, 1), closeFileStorageDb(db, 1)]);
      await db.$client.end({ timeout: 1 });
    }
    await tcp?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  const address = async (client: Db) => (await client.execute<{ address: string | null }>(
    sql`select inet_client_addr()::text as address`))[0].address;

  it("keeps TCP without the option", async () => {
    expect(await address(tcp)).not.toBeNull();
  });

  it("connects the owner and every derived client over the socket", async () => {
    expect(await address(db)).toBeNull();
    expect(await address(livenessDb(db))).toBeNull();
    expect(await address(checkpointDb(db))).toBeNull();
    expect(await address(fileStorageDb(db))).toBeNull();
    expect(await withDedicatedDbConnection(db, address)).toBeNull();
  });

  it("listens over the socket", async () => {
    const listener = createOwnedDatabaseListener(db);
    try {
      let receive!: (value: string) => void;
      const received = new Promise<string>(resolve => { receive = resolve; });
      await listener.listen("socket_transport", receive);
      const rows = await tcp.execute<{ client_addr: string | null }>(
        sql`select client_addr::text from pg_stat_activity where datname = current_database() and query ilike 'listen%'`);
      expect(rows.map(row => row.client_addr)).toEqual([null]);
      await db.execute(sql`select pg_notify('socket_transport', 'hello')`);
      expect(await received).toBe("hello");
    } finally {
      await listener.close();
    }
  });
});
