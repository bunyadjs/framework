/**
 * The database driver on Postgres and the redis driver on a real server, with
 * several workers popping at once. Skipped unless BUNYAD_TEST_POSTGRES_URL
 * (an empty throwaway database) or BUNYAD_TEST_REDIS_URL is set.
 */
import { expect, test } from "bun:test";
import { RedisClient } from "bun";
import type { JobPayload, QueueDriver } from "@bunyad/contracts";
import { connectPostgres } from "@bunyad/database";
import { DatabaseQueueDriver } from "./database-driver.ts";
import { RedisQueueDriver } from "./redis-driver.ts";

const postgresUrl = Bun.env.BUNYAD_TEST_POSTGRES_URL;
const redisUrl = Bun.env.BUNYAD_TEST_REDIS_URL;

const payload = (id: string): JobPayload => ({ id, name: "Live", data: { id }, attempts: 0 });

/** Several workers drain the queue at once; returns every id each one got. */
async function drain(drivers: QueueDriver[]): Promise<string[]> {
  const got: string[] = [];
  await Promise.all(
    drivers.map(async (driver) => {
      for (;;) {
        const job = await driver.pop("default");
        if (!job) return;
        got.push(job.id);
        await driver.ack?.("default", job);
      }
    }),
  );
  return got;
}

test.skipIf(!postgresUrl)("Postgres: concurrent workers take each job exactly once, and a stopped worker's job comes back", async () => {
  const setup = connectPostgres({ url: postgresUrl!, max: 1 });
  await setup.exec("DROP TABLE IF EXISTS queue_live_jobs");
  await setup.exec(`CREATE TABLE queue_live_jobs (
    id BIGSERIAL PRIMARY KEY,
    queue VARCHAR(255) NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    reserved_at INTEGER,
    available_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  const pools = Array.from({ length: 4 }, () => connectPostgres({ url: postgresUrl!, max: 2 }));
  try {
    const drivers = pools.map((connection) => new DatabaseQueueDriver({ connection, table: "queue_live_jobs" }));
    const ids = Array.from({ length: 60 }, (_, i) => `job-${i}`);
    for (const id of ids) await drivers[0]!.push("default", payload(id));

    const got = await drain(drivers);
    expect(got.sort()).toEqual([...ids].sort());
    expect(await drivers[0]!.size("default")).toBe(0);

    const stale = new DatabaseQueueDriver({ connection: pools[0]!, table: "queue_live_jobs", retryAfter: 0 });
    await stale.push("default", payload("crash"));
    const first = await stale.pop("default"); // never acknowledged
    const again = await stale.pop("default");
    expect(first?.attempts).toBe(0);
    expect(again?.id).toBe("crash");
    expect(again?.attempts).toBe(1);
    await stale.ack("default", again!);
    expect(await stale.pop("default")).toBeUndefined();
  } finally {
    await setup.exec("DROP TABLE IF EXISTS queue_live_jobs");
    for (const pool of [setup, ...pools]) await pool.close();
  }
});

test.skipIf(!redisUrl)("Redis: concurrent workers take each job exactly once, and a stopped worker's job comes back", async () => {
  const prefix = `bunyad-test:${crypto.randomUUID()}:`;
  const clients = Array.from({ length: 4 }, () => new RedisClient(redisUrl!));
  try {
    const drivers = clients.map((client) => new RedisQueueDriver({ client, prefix }));
    const ids = Array.from({ length: 60 }, (_, i) => `job-${i}`);
    for (const id of ids) await drivers[0]!.push("default", payload(id));

    const got = await drain(drivers);
    expect(got.sort()).toEqual([...ids].sort());
    expect(await drivers[0]!.size("default")).toBe(0);

    const stale = new RedisQueueDriver({ client: clients[0]!, prefix, retryAfter: 0 });
    await stale.push("default", payload("crash"));
    const first = await stale.pop("default"); // never acknowledged
    expect(first?.attempts).toBe(0);
    await Bun.sleep(1100); // reservations are kept to the second
    const again = await stale.pop("default");
    expect(again?.id).toBe("crash");
    expect(again?.attempts).toBe(1);
    await stale.ack("default", again!);
    await Bun.sleep(1100);
    expect(await stale.pop("default")).toBeUndefined();
  } finally {
    const keys = (await clients[0]!.send("KEYS", [`${prefix}*`])) as string[];
    if (keys.length > 0) await clients[0]!.send("DEL", keys);
    for (const client of clients) client.close();
  }
});
