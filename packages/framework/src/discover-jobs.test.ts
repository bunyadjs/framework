import { afterAll, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Application } from "@bunyad/core";
import { MemoryQueueDriver, QueueManager, setQueue } from "@bunyad/queue";
import { discoverJobs } from "./discovery.ts";

// Inside the package so the job files can import @bunyad/queue.
const base = resolve(import.meta.dir, "../.tmp-discover-jobs");

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

test("discoverJobs registers every Job class exported from app/Jobs", async () => {
  await rm(base, { recursive: true, force: true });
  await mkdir(join(base, "app/Jobs/Reports"), { recursive: true });
  await Bun.write(
    join(base, "app/Jobs/SendDigest.ts"),
    `import { Job } from "@bunyad/queue";\nexport default class SendDigest extends Job { handle() {} }\n`,
  );
  await Bun.write(
    join(base, "app/Jobs/Reports/BuildReport.ts"),
    `import { Job } from "@bunyad/queue";\nexport class BuildReport extends Job { static jobName = "reports.build"; handle() {} }\nexport const notAJob = 1;\nexport class Helper {}\n`,
  );

  const queue = new QueueManager({ driver: new MemoryQueueDriver() });
  setQueue(queue);
  await discoverJobs(new Application({ basePath: base, config: { app: { port: 0 } } }));

  expect(queue.hasJob("SendDigest")).toBe(true);
  expect(queue.hasJob("reports.build")).toBe(true);
  expect(queue.hasJob("Helper")).toBe(false);
});
