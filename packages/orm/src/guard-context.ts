import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Guards that a callback turns on for its own async call chain only
 * (`withoutEvents`, `withoutTouching`, `withoutTimestamps`, eager-load depth).
 *
 * Kept in `AsyncLocalStorage` instead of module variables, so a guard turned on
 * while one request awaits the database does not apply to other requests that
 * run in the meantime. Each guard runs its callback under a copied store with
 * its own field changed; leaving the callback needs no restore step.
 */
export type OrmGuardStore = {
  /** `Model.withoutEvents()` on the base class: every model is muted. */
  readonly allEventsDisabled: boolean;
  /** Model classes whose events are muted. */
  readonly eventsDisabled: ReadonlySet<object> | null;
  /** `withoutTouching`: `null` when touching is on. `models: null` ignores all models. */
  readonly ignoringTouch: { readonly models: ReadonlySet<object> | null } | null;
  /** True while eager loading, so `related()` does not trip lazy-load prevention. */
  readonly insideEagerLoad: boolean;
  /** Model classes run under `withoutTimestamps` (subclasses that inherit the setting too). */
  readonly ignoringTimestamps: ReadonlySet<object> | null;
};

const EMPTY: OrmGuardStore = {
  allEventsDisabled: false,
  eventsDisabled: null,
  ignoringTouch: null,
  insideEagerLoad: false,
  ignoringTimestamps: null,
};

const storage = new AsyncLocalStorage<OrmGuardStore>();

/**
 * Guard callbacks still running in any call chain. Only a fast path: while it is 0
 * no chain can have a guard on, so hot paths (every save, every hydrate) skip the
 * store lookup. The store stays the only source of truth when it is above 0.
 */
let openScopes = 0;

/** Guards active on the current async call chain. */
export function currentOrmGuards(): OrmGuardStore {
  if (openScopes === 0) return EMPTY;
  return storage.getStore() ?? EMPTY;
}

/**
 * Run `callback` with `change` applied to the current guards.
 * Returns the callback's result as is (a value stays a value, a promise a promise).
 */
export function runWithOrmGuards<T>(
  change: Partial<OrmGuardStore>,
  callback: () => T,
): T {
  const store = { ...currentOrmGuards(), ...change };
  openScopes += 1;
  let result: T;
  try {
    result = storage.run(store, callback);
  } catch (error) {
    openScopes -= 1;
    throw error;
  }
  if (result instanceof Promise) {
    return result.finally(() => {
      openScopes -= 1;
    }) as T;
  }
  openScopes -= 1;
  return result;
}
