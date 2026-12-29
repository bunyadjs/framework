import { AsyncLocalStorage } from "node:async_hooks";

type LocaleScope = { locale: string | undefined };

const storage = new AsyncLocalStorage<LocaleScope>();

/**
 * Run `fn` with a locale of its own: a locale set inside does not reach other requests or jobs.
 * It starts with the locale of the scope around it, so a job run inside a request keeps the request's.
 * The HTTP kernel opens one scope per request and the queue one per job.
 */
export function runWithLocaleScope<T>(fn: () => T): T {
  return storage.run({ locale: storage.getStore()?.locale }, fn);
}

/** The locale set in the current scope, or `undefined` when none was set or there is no scope. */
export function getScopedLocale(): string | undefined {
  return storage.getStore()?.locale;
}

/** Set the locale of the current scope. Returns `false` outside a scope: the caller then changes its default. */
export function setScopedLocale(locale: string): boolean {
  const scope = storage.getStore();
  if (!scope) return false;
  scope.locale = locale;
  return true;
}
