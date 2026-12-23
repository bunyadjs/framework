import type { JobPayload, QueueDriver } from "@bunyad/contracts";
import { Crypt } from "@bunyad/common";

/** Minimal DB surface — satisfied by `@bunyad/database` Connection. */
export type QueueConnection = {
  run(sql: string, params?: unknown[]): unknown;
  get<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): T | null | Promise<T | null>;
  all?<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): T[] | Promise<T[]>;
};

export type DatabaseQueueDriverOptions = {
  connection: QueueConnection;
  table?: string;
  /** Encrypt JSON payloads at rest (`Crypt`, requires APP_KEY). */
  encrypt?: boolean;
  /**
   * Seconds a popped job stays reserved before another worker may take it
   * again (default 90). A worker that stops mid-job (deploy, crash, kill)
   * leaves its job reserved, and it runs again once this has passed, so set
   * it longer than your slowest job.
   */
  retryAfter?: number;
};

type JobRow = {
  id: number;
  queue: string;
  payload: string;
  attempts: number;
  reserved_at: number | null;
};

/** Rows an UPDATE changed, from whatever result object the connection returns. */
function changedRows(result: unknown): number {
  if (typeof result === "number") return result;
  if (result == null || typeof result !== "object") return 0;
  const row = result as Record<string, unknown>;
  for (const key of ["affectedRows", "changes", "count", "rowCount"]) {
    if (typeof row[key] === "number") return row[key] as number;
  }
  return 0;
}

/** How many candidate rows `pop` tries before reporting the queue empty. */
const POP_ATTEMPTS = 5;

/**
 * Database queue driver — JSON payloads in a `jobs` table.
 *
 * `pop` reserves a row (sets `reserved_at`, adds one to `attempts`) with a
 * conditional UPDATE, so two workers never take the same row. The row is
 * deleted only when the worker acknowledges the job; a reservation older than
 * `retryAfter` is taken again.
 */
export class DatabaseQueueDriver implements QueueDriver {
  readonly serializes = true;
  readonly #db: QueueConnection;
  readonly #table: string;
  readonly #encrypt: boolean;
  readonly #retryAfter: number;
  readonly #reserved = new WeakMap<JobPayload, number>();

  constructor(options: DatabaseQueueDriverOptions) {
    this.#db = options.connection;
    this.#table = options.table ?? "jobs";
    this.#encrypt = options.encrypt === true;
    this.#retryAfter = Math.max(0, options.retryAfter ?? 90);
  }

  /** The table jobs are stored in. */
  get table(): string {
    return this.#table;
  }

  #encodePayload(payload: JobPayload): string {
    const json = JSON.stringify(payload);
    if (!this.#encrypt) return json;
    return Crypt.encryptString(json);
  }

  #decodePayload(raw: string): JobPayload {
    let json = raw;
    if (this.#encrypt) {
      json = Crypt.decryptString(raw);
    }
    return JSON.parse(json) as JobPayload;
  }

  async push(queue: string, payload: JobPayload): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const availableAt = payload.availableAt ?? now;
    await this.#db.run(
      `INSERT INTO ${this.#table} (queue, payload, attempts, reserved_at, available_at, created_at)
       VALUES (?, ?, ?, NULL, ?, ?)`,
      [queue, this.#encodePayload(payload), payload.attempts, availableAt, now],
    );
  }

  async pop(queue: string): Promise<JobPayload | undefined> {
    for (let i = 0; i < POP_ATTEMPTS; i++) {
      const now = Math.floor(Date.now() / 1000);
      const expired = now - this.#retryAfter;
      const row = await this.#db.get<JobRow>(
        `SELECT id, queue, payload, attempts, reserved_at FROM ${this.#table}
         WHERE queue = ? AND available_at <= ? AND (reserved_at IS NULL OR reserved_at <= ?)
         ORDER BY id ASC LIMIT 1`,
        [queue, now, expired],
      );
      if (!row) return undefined;

      // Only one worker's UPDATE matches the row as it was read; the others
      // change nothing and try the next row.
      const result = await this.#db.run(
        row.reserved_at == null
          ? `UPDATE ${this.#table} SET reserved_at = ?, attempts = attempts + 1
             WHERE id = ? AND reserved_at IS NULL`
          : `UPDATE ${this.#table} SET reserved_at = ?, attempts = attempts + 1
             WHERE id = ? AND reserved_at = ?`,
        row.reserved_at == null ? [now, row.id] : [now, row.id, row.reserved_at],
      );
      if (changedRows(result) !== 1) continue;

      const parsed = this.#decodePayload(row.payload);
      // `attempts` counts runs started before this one, including runs whose
      // worker stopped before finishing.
      parsed.attempts = Number(row.attempts);
      this.#reserved.set(parsed, row.id);
      return parsed;
    }
    return undefined;
  }

  /** Delete the row of a popped job once the worker is done with it. */
  async ack(_queue: string, payload: JobPayload): Promise<void> {
    const id = this.#reserved.get(payload);
    if (id === undefined) return;
    this.#reserved.delete(payload);
    await this.#db.run(`DELETE FROM ${this.#table} WHERE id = ?`, [id]);
  }

  async size(queue: string): Promise<number> {
    const row = await this.#db.get<{ c: number }>(
      `SELECT COUNT(*) as c FROM ${this.#table} WHERE queue = ? AND reserved_at IS NULL`,
      [queue],
    );
    return Number(row?.c ?? 0);
  }
}
