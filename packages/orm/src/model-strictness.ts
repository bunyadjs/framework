/**
 * Model strictness + touching guards.
 * @see Model::preventSilentlyDiscardingAttributes
 * @see Model::preventAccessingMissingAttributes
 * @see Model::shouldBeStrict
 * @see Model::withoutTouching
 */

import { currentOrmGuards, runWithOrmGuards } from "./guard-context.ts";

/**
 * Run eager-load work so `related()` inside it does not trip lazy-load prevention.
 * Scoped to this call chain: lazy loads in concurrent requests are still reported.
 */
export function withEagerLoad<T>(callback: () => T): T {
  if (currentOrmGuards().insideEagerLoad) return callback();
  return runWithOrmGuards({ insideEagerLoad: true }, callback);
}

export function isInsideEagerLoad(): boolean {
  return currentOrmGuards().insideEagerLoad;
}

let preventsLazyLoading = false;
let preventsSilentlyDiscardingAttributes = false;
let preventsAccessingMissingAttributes = false;

export class LazyLoadingViolationException extends Error {
  constructor(model: string, relation: string) {
    super(
      `Attempted to lazy load [${relation}] on model [${model}] but lazy loading is disabled.`,
    );
    this.name = "LazyLoadingViolationException";
  }
}

export class MassAssignmentException extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MassAssignmentException";
  }
}

export class MissingAttributeException extends Error {
  constructor(model: string, key: string) {
    super(
      `The attribute [${key}] either does not exist or was not retrieved for model [${model}].`,
    );
    this.name = "MissingAttributeException";
  }
}

export function modelsShouldPreventLazyLoading(): boolean {
  return preventsLazyLoading;
}

export function modelsShouldPreventSilentlyDiscardingAttributes(): boolean {
  return preventsSilentlyDiscardingAttributes;
}

export function modelsShouldPreventAccessingMissingAttributes(): boolean {
  return preventsAccessingMissingAttributes;
}

export function preventLazyLoading(prevent = true): void {
  preventsLazyLoading = prevent;
}

export function preventSilentlyDiscardingAttributes(prevent = true): void {
  preventsSilentlyDiscardingAttributes = prevent;
}

export function preventAccessingMissingAttributes(prevent = true): void {
  preventsAccessingMissingAttributes = prevent;
}

export function shouldBeStrict(should = true): void {
  preventLazyLoading(should);
  preventSilentlyDiscardingAttributes(should);
  preventAccessingMissingAttributes(should);
}

/** Test helper — reset all strictness / touch flags. */
export function resetModelStrictnessForTests(): void {
  preventsLazyLoading = false;
  preventsSilentlyDiscardingAttributes = false;
  preventsAccessingMissingAttributes = false;
}

/**
 * Whether saves of this model class maintain `created_at` / `updated_at`:
 * its `static timestamps` setting, unless `withoutTimestamps` is running on this
 * async call chain for the class or for the ancestor it inherits the setting from.
 */
export function modelUsesTimestamps(modelClass: { timestamps?: boolean }): boolean {
  const ignoring = currentOrmGuards().ignoringTimestamps;
  if (ignoring) {
    let current: object | null = modelClass;
    while (current && current !== Function.prototype) {
      if (ignoring.has(current)) return false;
      // A class that sets its own value is not changed by an ancestor's call.
      if (Object.hasOwn(current, "timestamps")) break;
      current = Object.getPrototypeOf(current) as object | null;
    }
  }
  return modelClass.timestamps !== false;
}

/**
 * Run without maintaining timestamps for `modelClass` and the subclasses that inherit
 * its setting (`Model::withoutTimestamps`). Scoped to this callback's async call chain.
 */
export async function withoutTimestamps<T>(
  modelClass: object,
  callback: () => T | Promise<T>,
): Promise<T> {
  const ignoring = new Set(currentOrmGuards().ignoringTimestamps ?? []);
  ignoring.add(modelClass);
  return await runWithOrmGuards(
    { ignoringTimestamps: ignoring },
    async () => await callback(),
  );
}

export function isIgnoringTouch(modelClass?: object): boolean {
  const ignoring = currentOrmGuards().ignoringTouch;
  if (!ignoring) return false;
  if (!ignoring.models || ignoring.models.size === 0) return true;
  if (!modelClass) return true;
  return ignoring.models.has(modelClass);
}

/**
 * Run without touching parent timestamps (`Model::withoutTouching`).
 * Pass model classes to limit the ignore set; omit to ignore all models.
 */
export async function withoutTouching<T>(
  modelsOrCallback: object[] | (() => T | Promise<T>),
  callback?: () => T | Promise<T>,
): Promise<T> {
  let models: object[] | null = null;
  let cb: () => T | Promise<T>;
  if (typeof modelsOrCallback === "function") {
    cb = modelsOrCallback as () => T | Promise<T>;
  } else {
    models = modelsOrCallback;
    if (!callback) {
      throw new Error("withoutTouching requires a callback.");
    }
    cb = callback;
  }

  // Scoped to this callback's async call chain, so overlapping calls can't
  // restore each other's state and concurrent requests still touch.
  return await runWithOrmGuards(
    {
      ignoringTouch: {
        models: models && models.length > 0 ? new Set(models) : null,
      },
    },
    async () => await cb(),
  );
}
