import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schemaFor } from "@bunyad/database";
import { Model } from "../src/index.ts";
import { testDrivers, type TestDriver } from "./test-drivers.ts";

const drivers: TestDriver[] = await testDrivers();

/**
 * A belongsTo `whereHas` becomes an INNER JOIN, and its callback's columns are qualified with the
 * joined table. Columns inside a nested group (`where((inner) => ...)`) must be qualified too:
 * left bare, a column the parent table also has is ambiguous, and so is any column once the same
 * relation is joined twice.
 */
describe.each(drivers.map((d) => [d.name, d] as const))(
  "belongsTo whereHas qualifies columns inside nested groups (%s)",
  (_name, driver) => {
    class Invoice extends Model {
      static table = "nq_invoices";
      static timestamps = false;
      static fillable = ["number", "owner_id", "state"];
      declare id: number;
    }
    class Item extends Model {
      static table = "nq_items";
      static timestamps = false;
      static fillable = ["invoice_id", "name", "owner_id"];
      declare id: number;
      declare name: string;
      invoice() {
        return this.belongsTo(Invoice, "invoice_id");
      }
    }
    const tables = ["nq_items", "nq_invoices"];

    const names = async (query: any) =>
      (await query.get())
        .all()
        .map((row: Item) => row.name)
        .sort();

    beforeAll(async () => {
      Model.setConnection(driver.connection);
      const schema = schemaFor(driver.connection);
      for (const t of tables) await schema.dropIfExists(t);
      await schema.create("nq_invoices", (b) => {
        b.id();
        b.string("number");
        b.integer("owner_id").nullable();
        b.string("state");
      });
      // `owner_id` on both tables: an unqualified one is ambiguous after the join.
      await schema.create("nq_items", (b) => {
        b.id();
        b.integer("invoice_id");
        b.string("name");
        b.integer("owner_id").nullable();
      });
      const a = await Invoice.create({ number: "A", owner_id: 7, state: "open" });
      const b = await Invoice.create({ number: "B", owner_id: null, state: "open" });
      const c = await Invoice.create({ number: "C", owner_id: 8, state: "void" });
      await Item.create({ invoice_id: a.id, name: "on A", owner_id: 8 });
      await Item.create({ invoice_id: b.id, name: "on B", owner_id: 7 });
      await Item.create({ invoice_id: c.id, name: "on C", owner_id: null });
    });

    afterAll(async () => {
      const schema = schemaFor(driver.connection);
      for (const t of tables) await schema.dropIfExists(t);
    });

    test("a nested group's column refers to the joined table", async () => {
      const q = Item.query().whereHas("invoice", (iq: any) => {
        iq.where((inner: any) => {
          inner.where("owner_id", 7).orWhereNull("owner_id");
        });
      });
      expect(await names(q)).toEqual(["on A", "on B"]);
    });

    test("the same relation joined twice, with a nested group on the second", async () => {
      const q = Item.query()
        .whereHas("invoice", (iq: any) => {
          iq.where("state", "!=", "void");
        })
        .whereHas("invoice", (iq: any) => {
          iq.where((inner: any) => {
            inner.where("owner_id", 7).orWhereNull("owner_id");
          });
        });
      expect(await names(q)).toEqual(["on A", "on B"]);
      expect(await q.count()).toBe(2);
    });

    test("groups nested inside groups are qualified as well", async () => {
      const q = Item.query().whereHas("invoice", (iq: any) => {
        iq.where((outer: any) => {
          outer.where((inner: any) => {
            inner.where("owner_id", 8);
          });
        });
      });
      expect(await names(q)).toEqual(["on C"]);
    });
  },
);
