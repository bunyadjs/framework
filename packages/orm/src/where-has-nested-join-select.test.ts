import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schemaFor } from "@bunyad/database";
import { Model } from "../src/index.ts";
import { testDrivers, type TestDriver } from "./test-drivers.ts";

const drivers: TestDriver[] = await testDrivers();

/**
 * An `orWhereHas` on a belongsTo (or one inside a where group) becomes
 * `fk in (SELECT ownerKey FROM related …)`. When its callback has its own belongsTo
 * `whereHas`, that subquery joins a third table, so the selected owner key must be
 * qualified: a bare `id` is ambiguous once both tables have one.
 */
describe.each(drivers.map((d) => [d.name, d] as const))(
  "whereHas subquery inside a group selects a qualified owner key (%s)",
  (_name, driver) => {
    class Brand extends Model {
      static table = "nj_brands";
      static timestamps = false;
      static fillable = ["kind"];
      declare id: number;
    }
    class Variant extends Model {
      static table = "nj_variants";
      static timestamps = false;
      static fillable = ["brand_id", "code", "label"];
      declare id: number;
      brand() {
        return this.belongsTo(Brand, "brand_id");
      }
    }
    class Shelf extends Model {
      static table = "nj_shelves";
      static timestamps = false;
      static fillable = ["variant_id", "label", "name"];
      declare id: number;
      declare name: string;
      variant() {
        return this.belongsTo(Variant, "variant_id");
      }
    }
    const tables = ["nj_shelves", "nj_variants", "nj_brands"];

    beforeAll(async () => {
      Model.setConnection(driver.connection);
      const schema = schemaFor(driver.connection);
      for (const t of tables) await schema.dropIfExists(t);
      await schema.create("nj_brands", (b) => {
        b.id();
        b.string("kind");
      });
      await schema.create("nj_variants", (b) => {
        b.id();
        b.integer("brand_id");
        b.string("code");
        b.string("label").nullable();
      });
      await schema.create("nj_shelves", (b) => {
        b.id();
        b.integer("variant_id");
        b.string("label").nullable();
        b.string("name");
      });
      const byCode = await Brand.create({ kind: "code" });
      const byLabel = await Brand.create({ kind: "label" });
      const v1 = await Variant.create({ brand_id: byCode.id, code: "8901", label: null });
      const v2 = await Variant.create({ brand_id: byLabel.id, code: "X", label: "8901" });
      const v3 = await Variant.create({ brand_id: byLabel.id, code: "8901", label: "other" });
      await Shelf.create({ variant_id: v1.id, name: "code match" });
      await Shelf.create({ variant_id: v2.id, name: "label match" });
      await Shelf.create({ variant_id: v3.id, name: "no match" });
      await Shelf.create({ variant_id: v3.id, label: "8901", name: "own label" });
    });

    afterAll(async () => {
      const schema = schemaFor(driver.connection);
      for (const t of tables) await schema.dropIfExists(t);
    });

    const search = (term: string) =>
      Shelf.query().where((inner: any) => {
        inner
          .where("label", term)
          .orWhereHas("variant", (vq: any) => {
            vq.where("code", term).whereHas("brand", (bq: any) => {
              bq.where("kind", "code");
            });
          })
          .orWhereHas("variant", (vq: any) => {
            vq.where("label", term).whereHas("brand", (bq: any) => {
              bq.where("kind", "label");
            });
          });
      });

    test("orWhereHas with a nested whereHas runs and matches", async () => {
      const names = (await search("8901").get())
        .all()
        .map((row: Shelf) => row.name)
        .sort();
      expect(names).toEqual(["code match", "label match", "own label"]);
    });

    test("the same query paginates and counts", async () => {
      const page = await search("8901").paginate(20, 1);
      expect(page.total).toBe(3);
    });

    test("a top-level orWhereHas with a nested whereHas runs too", async () => {
      const q = Shelf.query()
        .where("name", "nothing")
        .orWhereHas("variant", (vq: any) => {
          vq.where("code", "X").whereHas("brand", (bq: any) => {
            bq.where("kind", "label");
          });
        });
      const names = (await q.get()).all().map((row: Shelf) => row.name);
      expect(names).toEqual(["label match"]);
    });
  },
);
