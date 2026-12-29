import { RedisClient } from "bun";
import type { JobPayload, QueueDriver } from "@bunyad/contracts";

export type RedisQueueDriverOptions = {
  url?: string;
  prefix?: string;
  client?: RedisClient;
  /**
   * Seconds a popped job stays reserved before it goes back on the queue
   * (default 90). Set it longer than your slowest job.
   */
  retryAfter?: number;
};

/**
 * Put expired reservations back on the queue, then move the oldest job from
 * the queue into the reserved set, in one step so no worker sees it twice.
 * KEYS: queue list, reserved set. ARGV: reservations at or before this time
 * have expired; now.
 */
const POP_SCRIPT = `
local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
for _, raw in ipairs(expired) do
  redis.call('ZREM', KEYS[2], raw)
  redis.call('RPUSH', KEYS[1], raw)
end
local raw = redis.call('RPOP', KEYS[1])
if not raw then return false end
redis.call('ZADD', KEYS[2], ARGV[2], raw)
return raw
`;

/**
 * Redis list-based queue (`LPUSH` / `RPOP`).
 * Delayed jobs use a sorted set (`ZADD` by `availableAt`) until ready.
 * A popped job waits in a reserved set until the worker acknowledges it, and
 * goes back on the queue if that takes longer than `retryAfter`.
 */
export class RedisQueueDriver implements QueueDriver {
  readonly serializes = true;
  readonly #prefix: string;
  readonly #client: RedisClient;
  readonly #ownsClient: boolean;
  readonly #retryAfter: number;
  readonly #reserved = new WeakMap<JobPayload, string>();

  constructor(options: RedisQueueDriverOptions = {}) {
    this.#prefix = options.prefix ?? "bunyad:queues:";
    this.#retryAfter = Math.max(0, options.retryAfter ?? 90);
    if (options.client) {
      this.#client = options.client;
      this.#ownsClient = false;
    } else {
      this.#client = new RedisClient(options.url);
      this.#ownsClient = true;
    }
  }

  #key(queue: string): string {
    return `${this.#prefix}${queue}`;
  }

  #delayedKey(queue: string): string {
    return `${this.#prefix}${queue}:delayed`;
  }

  #reservedKey(queue: string): string {
    return `${this.#prefix}${queue}:reserved`;
  }

  /** Runs started per job id, so a run whose worker stopped still counts. */
  #runsKey(queue: string): string {
    return `${this.#prefix}${queue}:runs`;
  }

  async push(queue: string, payload: JobPayload): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify(payload);
    if (payload.availableAt !== undefined && payload.availableAt > now) {
      await this.#client.zadd(
        this.#delayedKey(queue),
        payload.availableAt,
        raw,
      );
      return;
    }
    await this.#client.lpush(this.#key(queue), raw);
  }

  async #promoteDelayed(queue: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const ready = (await this.#client.zrangebyscore(
      this.#delayedKey(queue),
      0,
      now,
    )) as string[];
    if (!ready || ready.length === 0) return;

    for (const raw of ready) {
      await this.#client.zrem(this.#delayedKey(queue), raw);
      await this.#client.lpush(this.#key(queue), raw);
    }
  }

  async pop(queue: string): Promise<JobPayload | undefined> {
    await this.#promoteDelayed(queue);
    const now = Math.floor(Date.now() / 1000);
    const raw = (await this.#client.send("EVAL", [
      POP_SCRIPT,
      "2",
      this.#key(queue),
      this.#reservedKey(queue),
      String(now - this.#retryAfter),
      String(now),
    ])) as string | null;
    if (raw == null) return undefined;
    const payload = JSON.parse(raw) as JobPayload;
    const runs = Number(
      await this.#client.send("HINCRBY", [this.#runsKey(queue), payload.id, "1"]),
    );
    payload.attempts += Math.max(0, runs - 1);
    this.#reserved.set(payload, raw);
    return payload;
  }

  /** Drop a popped job's reservation once the worker is done with it. */
  async ack(queue: string, payload: JobPayload): Promise<void> {
    const raw = this.#reserved.get(payload);
    if (raw === undefined) return;
    this.#reserved.delete(payload);
    await this.#client.zrem(this.#reservedKey(queue), raw);
    await this.#client.send("HDEL", [this.#runsKey(queue), payload.id]);
  }

  async size(queue: string): Promise<number> {
    const ready = await this.#client.llen(this.#key(queue));
    const delayed = await this.#client.zcard(this.#delayedKey(queue));
    return ready + delayed;
  }

  close(): void {
    if (this.#ownsClient) this.#client.close();
  }
}
