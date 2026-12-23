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

test("a worker runs a job another process dispatched, as an instance of its class", async () => {
  const db = await database();
  // Two managers on one database stand for the web server and a `queue:work` process.
  const web = new QueueManager({ driver: new DatabaseQueueDriver({ connection: db }) });
  const worker = new QueueManager({ driver: new DatabaseQueueDriver({ connection: db }) });
  setQueue(web);
  await web.dispatch(new GenerateReport(7));

  worker.registerJob(GenerateReport);
  expect(await worker.work()).toBe(1);
  expect(ran).toEqual(["report-7"]);
  expect(await count(db, "jobs")).toBe(0);
  await db.close();
});

test("a job no process registered goes to failed_jobs with a hint, ready for a retry", async () => {
  const db = await database();
  const web = new QueueManager({ driver: new DatabaseQueueDriver({ connection: db }) });
  const worker = new QueueManager({
    driver: new DatabaseQueueDriver({ connection: db }),
    failed: new DatabaseFailedJobRepository({ connection: db }),
  });
  await web.dispatch(new GenerateReport(1));

  await worker.work();
  const [failed] = await worker.failed!.all();
  expect(failed!.exception).toContain("No handler for job [GenerateReport]. Is its class in app/Jobs");
  expect(await count(db, "jobs")).toBe(0);

  worker.registerJob(GenerateReport);
  expect(await worker.retry(failed!.id)).toBe(true);
  await worker.work();
  expect(ran).toEqual(["report-1"]);
  await db.close();
});

test("a job's static jobName is the name it is stored and found under", async () => {
  const db = await database();
  const web = new QueueManager({ driver: new DatabaseQueueDriver({ connection: db }) });
  await web.dispatch(new NamedJob());
  const row = await db.get<{ payload: string }>("SELECT payload FROM jobs");
  expect(JSON.parse(row!.payload).name).toBe("reports.named");
  expect(jobNameOf(NamedJob)).toBe("reports.named");
  expect(new NamedJob().getName()).toBe("reports.named");

  const worker = new QueueManager({ driver: new DatabaseQueueDriver({ connection: db }) }).registerJob(NamedJob);
  await worker.work();
  expect(ran).toEqual(["named"]);
  await db.close();
});
