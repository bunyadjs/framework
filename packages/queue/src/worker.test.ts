import { afterEach, expect, setSystemTime, test } from "bun:test";
import { connectSqlite } from "@bunyad/database";
import type { JobPayload } from "@bunyad/contracts";
import {
  DatabaseFailedJobRepository,
  DatabaseQueueDriver,
  Job,
  MemoryFailedJobRepository,
  QueueManager,
  jobNameOf,
  setQueue,
  type QueueConnection,
} from "./index.ts";

const ran: string[] = [];

class GenerateReport extends Job {
  constructor(readonly reportId: number) {
    super();
  }

  label(): string {
    return `report-${this.reportId}`;
  }

  handle(): void {
    if (!(this instanceof GenerateReport)) throw new Error("handle() did not get a GenerateReport");
    ran.push(this.label());
  }
}

class NamedJob extends Job {
  static override jobName = "reports.named";

  handle(): void {
    ran.push("named");
  }
}

async function database() {
  const db = connectSqlite({ path: ":memory:" });
  await db.exec(`CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    queue TEXT NOT NULL,
    payload TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    reserved_at INTEGER,
    available_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  await db.exec(`CREATE TABLE failed_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    queue TEXT NOT NULL,
    payload TEXT NOT NULL,
    exception TEXT NOT NULL,
    failed_at INTEGER NOT NULL
  )`);
  return db;
}

async function count(db: Awaited<ReturnType<typeof database>>, table: string): Promise<number> {
  const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`);
  return Number(row?.c ?? 0);
}

afterEach(() => {
  ran.length = 0;
  setSystemTime();
});

test("a job's static jobName is the name it is stored and found under", async () => {
  const db = await database();
  const web = new QueueManager({ driver: new DatabaseQueueDriver({ connection: db }) });
  await web.dispatch(new NamedJob());
  const row = await db.get<{ payload: string }>("SELECT payload FROM jobs");
  expect(JSON.parse(row!.payload).name).toBe("reports.named");
  expect(jobNameOf(NamedJob)).toBe("reports.named");
  expect(new NamedJob().getName()).toBe("reports.named");

  await web.work();
  expect(ran).toEqual(["named"]);
  await db.close();
});
