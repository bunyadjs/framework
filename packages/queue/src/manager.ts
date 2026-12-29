import { runWithLocaleScope } from "@bunyad/common";
import type {
  ChainedJobPayload,
  JobPayload,
  QueueDriver,
} from "@bunyad/contracts";
import type { FailedJobRepository } from "./failed.ts";
import { jobNameOf, SET_JOB_SIGNAL, type Job, type JobClass } from "./job.ts";
import { MemoryQueueDriver } from "./memory-driver.ts";
import { PendingDispatch } from "./pending-dispatch.ts";
import {
  jobSerializesModels,
  restoreJobFields,
  serializeJobFields,
} from "./serializes-models.ts";
import { SyncQueueDriver } from "./sync-driver.ts";
import { isJobInstance, runJob } from "./middleware.ts";
import {
  acquireUniqueJobLock,
  jobImplementsUnique,
  jobUniqueUntilProcessing,
  releaseUniqueJobLock,
} from "./unique.ts";
import { applyQueueRoute, queueRoutes } from "./queue-routes.ts";

/** Runs one job. `signal` is aborted when the job passes its timeout. */
export type JobHandler = (data: unknown, signal: AbortSignal) => void | Promise<void>;

export type QueueConnectionName = "sync" | "memory" | "database" | "redis";

export type QueueManagerOptions = {
  default?: string;
  /** `sync` | `memory` (default sync). Use `driver` for database/redis. */
  connection?: QueueConnectionName;
  driver?: QueueDriver;
  /** Default max attempts when a job does not set `tries`. */
  tries?: number;
  /** Where to record permanently failed jobs. */
  failed?: FailedJobRepository;
};

export type DispatchOptions = {
  chain?: Job[];
  delay?: number;
  batchId?: string;
  onChainFailure?: (error: Error) => void | Promise<void>;
};

type SerializableDriver = QueueDriver & { serializes?: boolean };

type InternalPayload = JobPayload & {
  maxTries?: number;
  timeout?: number;
  backoff?: number | number[];
  retryUntil?: number | null;
  maxExceptions?: number | null;
  /** Count of unhandled exceptions so far (`$maxExceptions`). */
  exceptions?: number;
  onChainFailure?: (error: Error) => void | Promise<void>;
};

function resolveBackoff(
  backoff: number | number[] | undefined,
  attempt: number,
): number {
  if (backoff === undefined) return 0;
  if (Array.isArray(backoff)) {
    if (backoff.length === 0) return 0;
    const idx = Math.min(Math.max(attempt - 1, 0), backoff.length - 1);
    return Number(backoff[idx] ?? 0);
  }
  return Number(backoff) || 0;
}

function resolveRetryUntil(job: Job): number | null {
  const raw = job.retryUntil();
  if (raw instanceof Date) {
    return Math.floor(raw.getTime() / 1000);
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  return null;
}

function jobWorkerOptions(job: Job): {
  timeout: number;
  backoff: number | number[];
  retryUntil: number | null;
  maxExceptions: number | null;
} {
  return {
    timeout: job.timeout,
    backoff: job.backoff,
    retryUntil: resolveRetryUntil(job),
    maxExceptions: job.maxExceptions,
  };
}

/** Thrown when a job runs past its `timeout`. */
export class JobTimeoutError extends Error {
  constructor(readonly job: string, readonly seconds: number) {
    super("Job timed out");
    this.name = "JobTimeoutError";
  }
}

/** How long a timed-out job gets to stop after its signal is aborted. */
const TIMEOUT_GRACE_MS = 1000;

/**
 * Run a job, aborting its signal and rejecting once it passes `timeoutSeconds`.
 * `onStuck` is called when the job keeps running after the abort for longer
 * than the grace period: it ignores the signal and the worker cannot stop it.
 */
async function runWithTimeout(
  run: (signal: AbortSignal) => void | Promise<void>,
  timeoutSeconds: number,
  name: string,
  onStuck: () => void,
): Promise<void> {
  const controller = new AbortController();
  if (!timeoutSeconds || timeoutSeconds <= 0) {
    await run(controller.signal);
    return;
  }
  let settled = false;
  const running = Promise.resolve()
    .then(() => run(controller.signal))
    .finally(() => {
      settled = true;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      running,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new JobTimeoutError(name, timeoutSeconds);
          controller.abort(error);
          reject(error);
        }, timeoutSeconds * 1000);
      }),
    ]);
  } catch (error) {
    if (error instanceof JobTimeoutError) {
      running.catch(() => {});
      await Promise.race([running.catch(() => {}), Bun.sleep(TIMEOUT_GRACE_MS)]);
      if (!settled) onStuck();
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Build a job instance from the plain fields a serializing driver stored, so
 * `handle()` runs with its class's methods, getters and defaults.
 */
function hydrateJob(Class: JobClass, data: unknown): Job {
  let job: Job;
  try {
    job = new (Class as unknown as new () => Job)();
  } catch {
    job = Object.create(Class.prototype) as Job;
  }
  return Object.assign(job, data);
}

function jobPayloadData(job: Job, driverSerializes: boolean): {
  data: unknown;
  serializesModels: boolean;
} {
  const serializesModels = jobSerializesModels(job);
  if (driverSerializes || serializesModels) {
    return {
      data: serializeJobFields(job, serializesModels),
      serializesModels,
    };
  }
  return { data: job, serializesModels: false };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Queue manager: `dispatch(job)`, `push(name, data)`, `work()`, `later()`.
 */
export class QueueManager {
  readonly #handlers = new Map<string, JobHandler>();
  readonly #jobClasses = new Map<string, JobClass>();
  #stuckJob: string | undefined;
  readonly #defaultQueue: string;
  #tries: number;
  #defaultTimeout: number | undefined;
  readonly #failed?: FailedJobRepository;
  readonly driver: QueueDriver;

  constructor(options: QueueManagerOptions = {}) {
    this.#defaultQueue = options.default ?? "default";
    this.#tries = options.tries ?? 1;
    this.#failed = options.failed;

    if (options.driver) {
      this.driver = options.driver;
    } else if (options.connection === "memory") {
      this.driver = new MemoryQueueDriver();
    } else if (
      options.connection === "database" ||
      options.connection === "redis"
    ) {
      throw new Error(
        `Queue connection [${options.connection}] requires an explicit driver instance.`,
      );
    } else {
      this.driver = new SyncQueueDriver((payload) => this.#run(payload));
    }
  }

  get failed(): FailedJobRepository | undefined {
    return this.#failed;
  }

  /** Default max attempts (`queue:work --tries`). */
  get tries(): number {
    return this.#tries;
  }

  set tries(value: number) {
    this.#tries = Math.max(1, Math.trunc(value));
  }

  /** Default job timeout in seconds (`queue:work --timeout`). */
  get defaultTimeout(): number | undefined {
    return this.#defaultTimeout;
  }

  set defaultTimeout(value: number | undefined) {
    this.#defaultTimeout =
      value === undefined ? undefined : Math.max(0, Number(value));
  }

  /** Register a named job handler (for push/work). */
  register(name: string, handler: JobHandler): this {
    this.#handlers.set(name, handler);
    return this;
  }

  /**
   * Register a job class so this process can run it when another process
   * dispatched it (a `queue:work` worker taking jobs the web server queued).
   * Classes in `app/Jobs` are registered at boot; call this for jobs elsewhere.
   */
  registerJob(Class: JobClass): this {
    const name = jobNameOf(Class);
    this.#jobClasses.set(name, Class);
    return this.register(name, async (data) => {
      await runJob(isJobInstance(data) ? data : hydrateJob(Class, data));
    });
  }

  /** Whether a handler or job class is registered under `name`. */
  hasJob(name: string): boolean {
    return this.#handlers.has(name);
  }

  /**
   * Name of a job that ran past its timeout and kept running after its signal
   * was aborted. The worker cannot stop it; `queue:work` exits so a process
   * supervisor starts a clean worker.
   */
  get stuckJob(): string | undefined {
    return this.#stuckJob;
  }

  #ensureJobHandler(job: Job): void {
    if (this.#handlers.has(jobNameOf(job))) return;
    this.registerJob(job.constructor as JobClass);
  }

  #serializeChain(jobs: Job[]): ChainedJobPayload[] {
    const driverSerializes =
      (this.driver as SerializableDriver).serializes === true;
    return jobs.map((job) => {
      this.#ensureJobHandler(job);
      const { data, serializesModels } = jobPayloadData(job, driverSerializes);
      const worker = jobWorkerOptions(job);
      return {
        name: jobNameOf(job),
        data,
        queue: job.queue,
        maxTries: job.tries,
        delay: job.delay > 0 ? job.delay : undefined,
        serializesModels: serializesModels || undefined,
        timeout: worker.timeout,
        backoff: worker.backoff,
        retryUntil: worker.retryUntil,
        maxExceptions: worker.maxExceptions ?? undefined,
      };
    });
  }

  async push(
    name: string,
    data: unknown = {},
    queue = this.#defaultQueue,
    options: {
      attempts?: number;
      maxTries?: number;
      id?: string;
      delay?: number;
      availableAt?: number;
      chain?: ChainedJobPayload[];
      batchId?: string;
      onChainFailure?: (error: Error) => void | Promise<void>;
      serializesModels?: boolean;
      timeout?: number;
      backoff?: number | number[];
      retryUntil?: number | null;
      maxExceptions?: number | null;
      exceptions?: number;
    } = {},
  ): Promise<string> {
    const delaySeconds = options.delay ?? 0;
    const availableAt =
      options.availableAt ??
      (delaySeconds > 0 ? nowSeconds() + delaySeconds : undefined);

    const payload: InternalPayload = {
      id: options.id ?? crypto.randomUUID(),
      name,
      data,
      attempts: options.attempts ?? 0,
      maxTries: options.maxTries,
      availableAt,
      chain: options.chain,
      batchId: options.batchId,
      onChainFailure: options.onChainFailure,
      serializesModels: options.serializesModels,
      timeout: options.timeout,
      backoff: options.backoff,
      retryUntil: options.retryUntil,
      maxExceptions: options.maxExceptions,
      exceptions: options.exceptions,
    };
    await this.driver.push(queue, payload);
    return payload.id;
  }

  /**
   * Dispatch a Job instance.
   * Prefer the top-level `dispatch()` helper for fluent `delay` / `chain`.
   */
  async dispatch(job: Job, options: DispatchOptions = {}): Promise<string> {
    this.#ensureJobHandler(job);
    for (const chained of options.chain ?? []) {
      this.#ensureJobHandler(chained);
    }

    applyQueueRoute(job, queueRoutes());

    // Route to a named connection when configured.
    if (job.connection) {
      const { Queue } = await import("./queue-fake.ts");
      if (Queue.connected(job.connection) && job.connection !== Queue.getDefaultDriver()) {
        const other = Queue.connection(job.connection);
        if (other !== this) {
          const routed = job.connection;
          job.connection = null; // prevent re-entry
          try {
            return await other.dispatch(job, options);
          } finally {
            job.connection = routed;
          }
        }
      }
    }

    if (jobImplementsUnique(job)) {
      const acquired = await acquireUniqueJobLock(job);
      if (!acquired) {
        // Duplicate — do not dispatch.
        return "";
      }
    }

    const driverSerializes =
      (this.driver as SerializableDriver).serializes === true;
    const { data, serializesModels } = jobPayloadData(job, driverSerializes);
    const delay =
      options.delay !== undefined
        ? options.delay
        : job.delay > 0
          ? job.delay
          : undefined;

    const worker = jobWorkerOptions(job);
    return this.push(jobNameOf(job), data, job.queue, {
      maxTries: job.tries,
      delay,
      chain: options.chain ? this.#serializeChain(options.chain) : undefined,
      batchId: options.batchId,
      onChainFailure: options.onChainFailure,
      serializesModels: serializesModels || undefined,
      timeout: worker.timeout,
      backoff: worker.backoff,
      retryUntil: worker.retryUntil,
      maxExceptions: worker.maxExceptions,
    });
  }

  /** Delay a job by the given number of seconds (`Queue::later`). */
  async later(delay: number, job: Job): Promise<string> {
    return this.dispatch(job, { delay });
  }

  /** Process up to `times` jobs from a queue. */
  async work(queue = this.#defaultQueue, times = 1): Promise<number> {
    const { Queue, fireQueueHook } = await import("./queue-fake.ts");
    if (Queue.isPaused(queue)) return 0;

    let ran = 0;
    for (let i = 0; i < times; i++) {
      await fireQueueHook("looping");
      const payload = await this.driver.pop(queue);
      if (!payload) break;
      await fireQueueHook("before", payload);
      try {
        await this.#run(payload, queue);
        await fireQueueHook("after", payload);
      } catch (err) {
        await fireQueueHook("exceptionOccurred", payload, err);
        throw err;
      } finally {
        // Ran, retried (pushed again) or failed: the driver can forget this copy.
        await this.driver.ack?.(queue, payload);
      }
      ran += 1;
    }
    return ran;
  }

  /**
   * Worker loop (`queue:work`).
   * Stops when `signal.aborted` or `once` and the queue is empty.
   */
  async daemon(
    options: {
      queue?: string;
      sleep?: number;
      once?: boolean;
      /** Override default job timeout (seconds) for this worker. */
      timeout?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<number> {
    if (options.timeout !== undefined) {
      this.defaultTimeout = options.timeout;
    }
    const queue = options.queue ?? this.#defaultQueue;
    const sleepMs = options.sleep ?? 1000;
    let total = 0;

    while (!options.signal?.aborted) {
      const ran = await this.work(queue, 1);
      total += ran;
      // A timed-out job is still running; taking more jobs would run beside it.
      if (this.#stuckJob) break;
      if (ran === 0) {
        if (options.once) break;
        await Bun.sleep(sleepMs);
      }
    }
    return total;
  }

  async size(queue = this.#defaultQueue): Promise<number> {
    return this.driver.size(queue);
  }

  /** Re-queue a failed job by uuid. */
  async retry(id: string): Promise<boolean> {
    if (!this.#failed) return false;
    const record = await this.#failed.find(id);
    if (!record) return false;
    const payload = record.payload as InternalPayload;
    await this.push(record.payload.name, record.payload.data, record.queue, {
      id: record.payload.id,
      attempts: 0,
      maxTries: payload.maxTries,
      chain: payload.chain,
      batchId: payload.batchId,
      timeout: payload.timeout,
      backoff: payload.backoff,
      retryUntil: payload.retryUntil,
      maxExceptions: payload.maxExceptions,
    });
    await this.#failed.forget(id);
    return true;
  }

  /** Re-queue all failed jobs. */
  async retryAll(): Promise<number> {
    if (!this.#failed) return 0;
    const all = await this.#failed.all();
    let n = 0;
    for (const job of all) {
      if (await this.retry(job.id)) n += 1;
    }
    return n;
  }

  async #run(payload: JobPayload, queue = this.#defaultQueue): Promise<void> {
    const internal = payload as InternalPayload;

    if (internal.batchId) {
      const { isBatchCancelled, recordBatchJobResult } =
        await import("./bus.ts");
      if (await isBatchCancelled(internal.batchId)) {
        await recordBatchJobResult(internal.batchId, payload.id, null);
        return;
      }
    }

    const handler = this.#handlers.get(payload.name);
    if (!handler) {
      const error = new Error(
        `No handler for job [${payload.name}]. Is its class in app/Jobs, exported, ` +
          `and named [${payload.name}]? Jobs kept elsewhere need Queue.registerJob(JobClass) at boot.`,
      );
      // Keep it for `queue:retry` once the class is deployed.
      if (this.#failed) {
        await this.#failed.store({
          id: payload.id,
          queue,
          payload: { id: payload.id, name: payload.name, data: payload.data, attempts: payload.attempts, chain: internal.chain, batchId: internal.batchId },
          exception: error.stack ?? error.message,
          failedAt: nowSeconds(),
        });
        return;
      }
      throw error;
    }

    const maxTries = internal.maxTries ?? this.#tries;
    // Runs counted before this one whose worker stopped mid-job (the database
    // and redis drivers count those) can already use up every try.
    const interrupted = maxTries > 0 && payload.attempts >= maxTries;
    payload.attempts += 1;

    let data = (await restoreJobFields(
      payload.data,
      payload.serializesModels === true,
    )) as unknown;
    const JobClassForName = this.#jobClasses.get(payload.name);
    if (JobClassForName && !isJobInstance(data)) {
      data = hydrateJob(JobClassForName, data);
    }

    if (isJobInstance(data) && jobImplementsUnique(data) && jobUniqueUntilProcessing(data)) {
      await releaseUniqueJobLock(data);
    }

    /** ShouldBeUnique: release after the job finishes (not on retry/release). */
    const releaseUniqueAfterFinish = async (): Promise<void> => {
      if (
        isJobInstance(data) &&
        jobImplementsUnique(data) &&
        !jobUniqueUntilProcessing(data)
      ) {
        await releaseUniqueJobLock(data);
      }
    };

    const timeoutSeconds =
      isJobInstance(data) && typeof data.timeout === "number"
        ? data.timeout
        : (internal.timeout ?? this.#defaultTimeout ?? 0);
    const backoff =
      isJobInstance(data) && data.backoff !== undefined
        ? data.backoff
        : internal.backoff;
    const retryUntil =
      isJobInstance(data)
        ? resolveRetryUntil(data)
        : (internal.retryUntil ?? null);
    const maxExceptions =
      isJobInstance(data) && data.maxExceptions != null
        ? data.maxExceptions
        : (internal.maxExceptions ?? null);

    const failPermanently = async (error: Error): Promise<void> => {
      const exception = error.stack ?? error.message;
      await releaseUniqueAfterFinish();

      if (internal.onChainFailure) {
        await internal.onChainFailure(error);
      }

      if (internal.batchId) {
        const { recordBatchJobResult } = await import("./bus.ts");
        await recordBatchJobResult(internal.batchId, payload.id, error);
      }

      if (this.#failed) {
        const failedPayload: JobPayload = {
          id: payload.id,
          name: payload.name,
          data: payload.data,
          attempts: payload.attempts,
          chain: internal.chain,
          batchId: internal.batchId,
        };
        await this.#failed.store({
          id: payload.id,
          queue,
          payload: failedPayload,
          exception,
          failedAt: nowSeconds(),
        });
        const { fireQueueHook } = await import("./queue-fake.ts");
        await fireQueueHook("failing", failedPayload, error);
        return;
      }

      throw error;
    };

    if (interrupted) {
      await failPermanently(
        new Error(
          `Job [${payload.name}] has been attempted too many times: a worker stopped while running it.`,
        ),
      );
      return;
    }

    try {
      await runWithTimeout(
        (signal) => {
          if (isJobInstance(data) && typeof data[SET_JOB_SIGNAL] === "function") data[SET_JOB_SIGNAL](signal);
          return runWithLocaleScope(() => handler(data, signal));
        },
        timeoutSeconds,
        payload.name,
        () => {
          this.#stuckJob = payload.name;
        },
      );
      if (isJobInstance(data) && data.isReleased()) {
        // Overlap / rate-limit release: re-queue without consuming an attempt.
        payload.attempts = Math.max(0, payload.attempts - 1);
        await this.driver.push(queue, {
          ...payload,
          maxTries,
          timeout: timeoutSeconds,
          backoff,
          retryUntil,
          maxExceptions,
          availableAt: nowSeconds() + data.releaseDelay(),
        } as InternalPayload);
        return;
      }
      if (isJobInstance(data) && data.isDeleted()) {
        await releaseUniqueAfterFinish();
        return;
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const timedOut = error instanceof JobTimeoutError;
      if (
        timedOut &&
        isJobInstance(data) &&
        data.shouldFailOnTimeout()
      ) {
        await failPermanently(error);
        return;
      }

      const exceptions = (internal.exceptions ?? 0) + 1;
      const pastRetryUntil =
        retryUntil != null && nowSeconds() >= retryUntil;
      const pastMaxExceptions =
        maxExceptions != null && exceptions >= maxExceptions;
      const canRetry =
        payload.attempts < maxTries && !pastRetryUntil && !pastMaxExceptions;

      if (canRetry) {
        const delay = resolveBackoff(backoff, payload.attempts);
        await this.driver.push(queue, {
          ...payload,
          maxTries,
          timeout: timeoutSeconds,
          backoff,
          retryUntil,
          maxExceptions,
          exceptions,
          availableAt: delay > 0 ? nowSeconds() + delay : undefined,
        } as InternalPayload);
        return;
      }

      await failPermanently(error);
      return;
    }

    await releaseUniqueAfterFinish();

    // Success — advance chain / batch.
    if (internal.chain && internal.chain.length > 0) {
      const [next, ...rest] = internal.chain;
      const chained = next as ChainedJobPayload & {
        timeout?: number;
        backoff?: number | number[];
        retryUntil?: number | null;
        maxExceptions?: number | null;
      };
      await this.push(next.name, next.data, next.queue ?? queue, {
        maxTries: next.maxTries,
        delay: next.delay,
        chain: rest.length > 0 ? rest : undefined,
        onChainFailure: internal.onChainFailure,
        serializesModels: next.serializesModels,
        timeout: chained.timeout,
        backoff: chained.backoff,
        retryUntil: chained.retryUntil,
        maxExceptions: chained.maxExceptions,
      });
    }

    if (internal.batchId) {
      const { recordBatchJobResult } = await import("./bus.ts");
      await recordBatchJobResult(internal.batchId, payload.id, null);
    }
  }
}

let defaultQueue: QueueManager | undefined;

export function setQueue(manager: QueueManager): void {
  defaultQueue = manager;
}

export function getQueue(): QueueManager {
  return defaultQueue!;
}

/** `dispatch($job)` — returns a pending builder (thenable). */
export function dispatch(job: Job): PendingDispatch {
  return new PendingDispatch(job);
}
