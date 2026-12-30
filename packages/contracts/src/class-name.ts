/** A class as the naming helpers see it. */
export type NamedClass = {
  readonly name?: string;
  /** Set this on your class to choose the name it is stored and sent under. */
  storedName?: string;
};

/** Where `bunyad compile` leaves the source name of a class. Shared by every copy of this package. */
const STAMPED_NAME = Symbol.for("bunyad.className");

type ClassNameListener = (target: Function, name: string) => void;

const listeners = new Set<ClassNameListener>();

/**
 * The name a class is stored or sent under (queues, notifications, broadcasts,
 * grants, polymorphic types), or `undefined` when it has none.
 *
 * Looks at the class's own `static storedName`, then the name the compiler
 * stamped on it, then `Class.name`. The first two are never inherited: a
 * subclass is a different class and needs its own name.
 */
export function findClassName(target: unknown): string | undefined {
  if (typeof target !== "function") return undefined;
  if (Object.hasOwn(target, "storedName")) {
    const chosen = (target as NamedClass).storedName;
    if (typeof chosen === "string" && chosen) return chosen;
  }
  if (Object.hasOwn(target, STAMPED_NAME)) {
    return (target as unknown as Record<symbol, string>)[STAMPED_NAME];
  }
  // `static name = …` may hold anything.
  return typeof target.name === "string" && target.name ? target.name : undefined;
}

/** Like {@link findClassName}, but throws instead of letting an empty name be stored. */
export function classNameOf(target: unknown): string {
  const name = findClassName(target);
  if (name !== undefined) return name;
  throw new Error(
    "This class has no name to store it under: it is anonymous, or a build step removed its name. " +
      'Add `static storedName = "…"` to the class.',
  );
}

/**
 * Record the source name of a class, so a bundler that renames classes does
 * not change what is stored. Called by the output of `bunyad compile`.
 */
export function stampClassName(target: unknown, name: string): void {
  if (typeof target !== "function" || !name) return;
  Object.defineProperty(target, STAMPED_NAME, { value: name, configurable: true });
  for (const listener of listeners) listener(target, name);
}

/**
 * Hear about stamped classes. For registries filled by class decorators, which
 * run before the compiled entry can stamp anything.
 */
export function onClassNameStamped(listener: ClassNameListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
