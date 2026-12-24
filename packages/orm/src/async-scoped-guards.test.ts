/**
 * `withoutEvents`, `withoutTouching` and eager-load depth apply to the async call chain
 * that turned them on, not to other requests running in the same process meanwhile.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schemaFor } from "@bunyad/database";
import { Model } from "../src/index.ts";
import { modelEventsDisabled, resetModelEventsForTests } from "../src/model-events.ts";
import {
  isIgnoringTouch,
  isInsideEagerLoad,
  modelUsesTimestamps,
  withEagerLoad,
  withoutTouching,
} from "../src/model-strictness.ts";
import { testDrivers, type TestDriver } from "./test-drivers.ts";

const drivers: TestDriver[] = await testDrivers();

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

class AgItem extends Model {
  static table = "ag_items";
  static fillable = ["name", "meta"];
  static incrementing = false;
  static keyType = "string" as const;
  declare id: string;
  declare name: string;
  declare tag: string | null;
  static casts() {
    return { meta: "json" as const };
  }
}

class AgA extends Model {}
class AgB extends Model {}
class AgChild extends AgA {}
class AgOwnSetting extends AgA {
  static timestamps = true;
}
class AgNoTimestamps extends Model {
  static timestamps = false;
}

describe.each(drivers.map((d) => [d.name, d] as const))(
  "post-create re-read does not mute other saves (%s)",
  (_name, driver) => {
    const c = driver.connection;
    beforeAll(async () => {
      Model.setConnection(c);
      const schema = schemaFor(c);
      await schema.dropIfExists("ag_items");
      await schema.create("ag_items", (b) => {
        b.uuid("id").primary();
        b.string("name");
        b.string("tag").nullable();
        b.json("meta").nullable();
        b.timestamps();
      });
    });
    afterAll(async () => {
      resetModelEventsForTests(AgItem);
      await schemaFor(c).dropIfExists("ag_items");
    });

    test("a create started while another create re-reads its row runs its creating hooks", async () => {
      resetModelEventsForTests(AgItem);
      AgItem.creating((m) => {
        const item = m as AgItem;
        if (!item.id) item.id = crypto.randomUUID();
        item.tag = "set-by-hook";
      });
      const retrieved: string[] = [];
      AgItem.retrieved((m) => {
        retrieved.push((m as AgItem).name);
      });

      let second: Promise<unknown> | null = null;
      // Armed once "a" is saved, so the next read is its post-create re-read.
      let armed = false;
      AgItem.created((m) => {
        if ((m as AgItem).name === "a") armed = true;
      });
      const original = AgItem.find;
      const query = AgItem.newQuery;
      const start = () => {
        if (armed && !second) second = Promise.resolve(AgItem.create({ name: "b", meta: { n: 2 } }));
      };
      // Start another create during the first one's re-read, whichever path it takes.
      (AgItem as any).find = function (this: typeof AgItem, ...args: unknown[]) {
        start();
        return (original as any).apply(this, args);
      };
      (AgItem as any).newQuery = function (this: typeof AgItem, ...args: unknown[]) {
        start();
        return (query as any).apply(this, args);
      };
      let first: AgItem;
      try {
        first = (await AgItem.create({ name: "a", meta: { n: 1 } })) as AgItem;
      } finally {
        (AgItem as any).find = original;
        (AgItem as any).newQuery = query;
      }
      expect(second).not.toBeNull();
      const other = (await second!) as AgItem;

      expect(typeof first.id).toBe("string");
      expect(typeof other.id).toBe("string");
      expect(other.id).not.toBe(first.id);
      expect(first.tag).toBe("set-by-hook");
      expect(other.tag).toBe("set-by-hook");
      expect((first as any).meta).toEqual({ n: 1 });
      expect(first.wasRecentlyCreated()).toBe(true);
      // The re-read still does not fire `retrieved` for the new row.
      expect(retrieved).toEqual([]);
      // Ordinary reads still do.
      await AgItem.find(first.id);
      expect(retrieved).toEqual(["a"]);
      resetModelEventsForTests(AgItem);
    });
  },
);

describe.each(drivers.map((d) => [d.name, d] as const))(
  "withoutTimestamps does not reach other saves (%s)",
  (_name, driver) => {
    const c = driver.connection;
    class AgStamp extends Model {
      static table = "ag_stamps";
      static fillable = ["name"];
      declare id: number;
      declare name: string;
      declare created_at: unknown;
      declare updated_at: unknown;
    }
    beforeAll(async () => {
      Model.setConnection(c);
      const schema = schemaFor(c);
      await schema.dropIfExists("ag_stamps");
      await schema.create("ag_stamps", (b) => {
        b.id();
        b.string("name");
        b.timestamps();
      });
    });
    afterAll(async () => {
      await schemaFor(c).dropIfExists("ag_stamps");
    });

    test("a create in a concurrent request keeps its timestamps; the callback's does not", async () => {
      Model.setConnection(c);
      const gate = deferred();
      let quiet: AgStamp | null = null;
      const running = AgStamp.withoutTimestamps(async () => {
        await gate.promise;
        quiet = (await AgStamp.create({ name: "quiet" })) as AgStamp;
      });
      const loud = (await AgStamp.create({ name: "loud" })) as AgStamp;
      gate.resolve();
      await running;
      expect(AgStamp.timestamps).toBe(true);
      expect(loud.created_at).toBeTruthy();
      expect(loud.updated_at).toBeTruthy();
      const quietRow = (await AgStamp.find(quiet!.id)) as AgStamp;
      expect(quietRow.created_at ?? null).toBeNull();
      expect(quietRow.updated_at ?? null).toBeNull();
      // Saving an existing row inside the callback leaves updated_at alone.
      const before = String(loud.updated_at);
      await AgStamp.withoutTimestamps(async () => {
        loud.name = "renamed";
        await loud.save();
      });
      expect(String(loud.updated_at)).toBe(before);
      const after = (await AgStamp.create({ name: "after" })) as AgStamp;
      expect(after.created_at).toBeTruthy();
    });
  },
);

describe("withoutTimestamps is scoped to its async call chain", () => {
  test("off inside the callback, also after awaits; on in a concurrent chain", async () => {
    const gate = deferred();
    const inside: boolean[] = [];
    const running = AgA.withoutTimestamps(async () => {
      inside.push(modelUsesTimestamps(AgA));
      await gate.promise;
      inside.push(modelUsesTimestamps(AgA));
    });
    expect(modelUsesTimestamps(AgA)).toBe(true);
    expect(AgA.timestamps).toBe(true);
    gate.resolve();
    await running;
    expect(inside).toEqual([false, false]);
    expect(modelUsesTimestamps(AgA)).toBe(true);
  });

  test("follows the class's inherited setting, like the static property did", async () => {
    await AgA.withoutTimestamps(async () => {
      expect(modelUsesTimestamps(AgA)).toBe(false);
      expect(modelUsesTimestamps(AgChild)).toBe(false);
      // A subclass that sets its own value is not changed by its parent's call.
      expect(modelUsesTimestamps(AgOwnSetting)).toBe(true);
      expect(modelUsesTimestamps(AgB)).toBe(true);
    });
    await Model.withoutTimestamps(async () => {
      expect(modelUsesTimestamps(AgA)).toBe(false);
      expect(modelUsesTimestamps(AgB)).toBe(false);
    });
    await AgB.withoutTimestamps(async () => {
      expect(modelUsesTimestamps(AgNoTimestamps)).toBe(false);
    });
    expect(modelUsesTimestamps(AgNoTimestamps)).toBe(false);
  });

  test("overlapping calls ending in either order leave timestamps on", async () => {
    const a = deferred();
    const b = deferred();
    const runA = AgA.withoutTimestamps(() => a.promise);
    const runB = AgA.withoutTimestamps(() => b.promise);
    a.resolve();
    await runA;
    b.resolve();
    await runB;
    expect(modelUsesTimestamps(AgA)).toBe(true);
    expect(await AgA.withoutTimestamps(() => 5)).toBe(5);
  });
});

describe("withoutEvents is scoped to its async call chain", () => {
  test("muted inside the callback, also after awaits; not in a concurrent chain", async () => {
    const gate = deferred();
    const inside: boolean[] = [];
    const running = AgA.withoutEvents(async () => {
      inside.push(modelEventsDisabled(AgA));
      await gate.promise;
      inside.push(modelEventsDisabled(AgA));
    });
    // Another "request" running while the callback awaits.
    const concurrent = await (async () => {
      await Promise.resolve();
      return modelEventsDisabled(AgA);
    })();
    expect(concurrent).toBe(false);
    expect(modelEventsDisabled(AgA)).toBe(false);
    gate.resolve();
    await running;
    expect(inside).toEqual([true, true]);
    expect(modelEventsDisabled(AgA)).toBe(false);
  });

  test("a class call mutes only that class; Model.withoutEvents mutes every class inside only", async () => {
    await AgA.withoutEvents(async () => {
      expect(modelEventsDisabled(AgA)).toBe(true);
      expect(modelEventsDisabled(AgB)).toBe(false);
    });
    const gate = deferred();
    const running = Model.withoutEvents(async () => {
      await gate.promise;
      expect(modelEventsDisabled(AgA)).toBe(true);
      expect(modelEventsDisabled(AgB)).toBe(true);
    });
    expect(modelEventsDisabled(AgA)).toBe(false);
    expect(modelEventsDisabled(AgB)).toBe(false);
    gate.resolve();
    await running;
  });

  test("nesting: the outer guard is still on after the inner one ends", async () => {
    await AgA.withoutEvents(async () => {
      await AgB.withoutEvents(async () => {
        await Promise.resolve();
        expect(modelEventsDisabled(AgA)).toBe(true);
        expect(modelEventsDisabled(AgB)).toBe(true);
      });
      expect(modelEventsDisabled(AgA)).toBe(true);
      expect(modelEventsDisabled(AgB)).toBe(false);
      await AgA.withoutEvents(() => undefined);
      expect(modelEventsDisabled(AgA)).toBe(true);
    });
    expect(modelEventsDisabled(AgA)).toBe(false);
  });

  test("a synchronous callback returns its value, and a throw ends the guard", () => {
    expect(AgA.withoutEvents(() => 42)).toBe(42);
    expect(() =>
      AgA.withoutEvents(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(modelEventsDisabled(AgA)).toBe(false);
  });
});

describe("withoutTouching is scoped to its async call chain", () => {
  for (const order of ["first-ends-first", "second-ends-first"] as const) {
    test(`overlapping calls leave touching on afterwards (${order})`, async () => {
      const a = deferred();
      const b = deferred();
      const runA = withoutTouching(async () => {
        await a.promise;
        expect(isIgnoringTouch(AgA)).toBe(true);
      });
      const runB = withoutTouching([AgB], async () => {
        await b.promise;
        expect(isIgnoringTouch(AgB)).toBe(true);
        expect(isIgnoringTouch(AgA)).toBe(false);
      });
      // Not ignoring in a chain outside both calls.
      expect(isIgnoringTouch(AgA)).toBe(false);
      if (order === "first-ends-first") {
        a.resolve();
        await runA;
        b.resolve();
        await runB;
      } else {
        b.resolve();
        await runB;
        a.resolve();
        await runA;
      }
      expect(isIgnoringTouch()).toBe(false);
      expect(isIgnoringTouch(AgA)).toBe(false);
      expect(isIgnoringTouch(AgB)).toBe(false);
    });
  }
});

describe("eager-load depth is scoped to its async call chain", () => {
  test("a concurrent chain is not treated as eager loading", async () => {
    const gate = deferred();
    const running = withEagerLoad(async () => {
      await gate.promise;
      expect(isInsideEagerLoad()).toBe(true);
    });
    expect(isInsideEagerLoad()).toBe(false);
    gate.resolve();
    await running;
    expect(isInsideEagerLoad()).toBe(false);
    expect(withEagerLoad(() => "sync")).toBe("sync");
  });
});
