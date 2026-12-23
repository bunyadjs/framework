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

test("a job whose worker stopped mid-run runs again once retryAfter passes", async () => {
  const db = await database();
  const driver = new DatabaseQueueDriver({ connection: db, retryAfter: 90 });
  const web = new QueueManager({ driver });
  await web.dispatch(Object.assign(new GenerateReport(3), { tries: 2 }));

  // The first worker takes the job and dies without finishing it.
  const start = new Date();
  setSystemTime(start);
  expect((await driver.pop("default"))?.name).toBe("GenerateReport");
  expect(await count(db, "jobs")).toBe(1);
  expect(await driver.pop("default")).toBeUndefined();

  setSystemTime(new Date(start.getTime() + 91_000));
  const worker = new QueueManager({ driver }).registerJob(GenerateReport);
  expect(await worker.work()).toBe(1);
  expect(ran).toEqual(["report-3"]);
  expect(await count(db, "jobs")).toBe(0);
  await db.close();
});

test("a job that keeps killing its worker fails once its tries are used up", async () => {
  const db = await database();
  const driver = new DatabaseQueueDriver({ connection: db, retryAfter: 0 });
  const worker = new QueueManager({
    driver,
    failed: new DatabaseFailedJobRepository({ connection: db }),
  }).registerJob(GenerateReport);
  await worker.dispatch(new GenerateReport(4)); // tries = 1

  await driver.pop("default"); // the run that took the worker down
  await worker.work();
  expect(ran).toEqual([]);
  const [failed] = await worker.failed!.all();
  expect(failed!.exception).toContain("attempted too many times");
  expect(await count(db, "jobs")).toBe(0);
  await db.close();
});

test("two workers popping at the same moment never get the same job", async () => {
  const db = await database();
  // Hold every SELECT until both workers have read, so both see the same row first.
  let reads = 0;
  let release!: () => void;
  const bothRead = new Promise<void>((resolve) => (release = resolve));
  const racing: QueueConnection = {
    run: (sql, params) => db.run(sql, params),
    async get(sql, params) {
      const row = await db.get(sql, params);
      if (sql.trimStart().startsWith("SELECT id")) {
        if (++reads === 2) release();
        await bothRead;
      }
      return row as never;
    },
  };
  const one = new DatabaseQueueDriver({ connection: racing });
  const two = new DatabaseQueueDriver({ connection: racing });
  const payload = (id: string): JobPayload => ({ id, name: "X", data: {}, attempts: 0 });
  await one.push("default", payload("a"));

  const popped = (await Promise.all([one.pop("default"), two.pop("default")])).filter(Boolean);
  expect(popped.map((job) => job!.id)).toEqual(["a"]);
  await db.close();
});

test("a failed job is pushed again until its tries are used, then recorded once", async () => {
  const db = await database();
  let runs = 0;
  class Flaky extends Job {
    override tries = 3;
    handle(): void {
      runs += 1;
      throw new Error("boom");
    }
  }
  const worker = new QueueManager({
    driver: new DatabaseQueueDriver({ connection: db }),
    failed: new DatabaseFailedJobRepository({ connection: db }),
  });
  await worker.dispatch(new Flaky());
  await worker.work("default", 10);
  expect(runs).toBe(3);
  expect((await worker.failed!.all()).length).toBe(1);
  expect(await count(db, "jobs")).toBe(0);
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

test("a timed-out job's signal is aborted, and a job that stops on it lets the worker go on", async () => {
  let aborted = false;
  class Cooperative extends Job {
    override timeout = 0.05;
    async handle(): Promise<void> {
      await new Promise<void>((resolve) => {
        this.signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
    }
  }
  const queue = new QueueManager({ connection: "memory", failed: new MemoryFailedJobRepository() });
  await queue.dispatch(new Cooperative());
  await queue.daemon({ once: true, sleep: 1 });
  expect(aborted).toBe(true);
  expect(queue.stuckJob).toBeUndefined();
});

test("a timed-out job that ignores its signal stops the worker loop", async () => {
  let finish!: () => void;
  class Stubborn extends Job {
    override timeout = 0.05;
    async handle(): Promise<void> {
      await new Promise<void>((resolve) => (finish = resolve));
    }
  }
  const queue = new QueueManager({ connection: "memory", failed: new MemoryFailedJobRepository() });
  await queue.dispatch(new Stubborn());
  await queue.dispatch(new GenerateReport(9));
  const processed = await queue.daemon({ once: true, sleep: 1 });
  expect(queue.stuckJob).toBe("Stubborn");
  expect(processed).toBe(1);
  expect(ran).toEqual([]); // the next job did not start beside the stuck one
  finish();
});
