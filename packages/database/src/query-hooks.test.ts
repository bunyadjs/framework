import { afterEach, expect, test } from "bun:test";
import {
  connectSqlite,
  DatabaseManager,
  schemaFor,
  setQueryWriteHook,
  withoutQueryWriteHook,
} from "../src/index.ts";

afterEach(() => {
  setQueryWriteHook(null);
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("withoutQueryWriteHook skips only its own async call chain", async () => {
  const connection = connectSqlite();
  await schemaFor(connection).create("notes", (t) => {
    t.id();
    t.string("body");
  });
  const db = new DatabaseManager(connection);
  const seen: string[] = [];
  setQueryWriteHook((event) => {
    seen.push(String(event.values?.body ?? event.op));
  });

  const gate = deferred();
  const skipped = withoutQueryWriteHook(async () => {
    await gate.promise;
    await db.table("notes").insert({ body: "skipped" });
  });
  // Another "request" writes while the skipping callback awaits.
  await db.table("notes").insert({ body: "concurrent" });
  gate.resolve();
  await skipped;
  await db.table("notes").insert({ body: "after" });

  expect(seen).toEqual(["concurrent", "after"]);
  await connection.close();
});

test("withoutQueryWriteHook returns a synchronous result as is and nests", async () => {
  setQueryWriteHook(() => {});
  expect(withoutQueryWriteHook(() => 7)).toBe(7);
  const value = await withoutQueryWriteHook(async () =>
    withoutQueryWriteHook(async () => "inner"),
  );
  expect(value).toBe("inner");
});
