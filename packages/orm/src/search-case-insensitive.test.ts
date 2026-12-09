/**
 * `search()` ignores letter case on every driver, so "bank" finds "Bank Account"
 * on Postgres (where plain `LIKE` is case-sensitive) as well as on SQLite.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schemaFor } from "@bunyad/database";
import { Model } from "../src/index.ts";
import { testDrivers, type TestDriver } from "./test-drivers.ts";

const drivers: TestDriver[] = await testDrivers();

class SciAccount extends Model {
  static table = "sci_accounts";
  static fillable = ["name", "code"];
  declare id: number;
  declare name: string;
  declare code: string;
}

describe.each(drivers.map((d) => [d.name, d] as const))("search ignores case (%s)", (_name, driver) => {
  const c = driver.connection;

  beforeAll(async () => {
    Model.setConnection(c);
    const schema = schemaFor(c);
    await schema.dropIfExists("sci_accounts");
    await schema.create("sci_accounts", (table) => {
      table.id();
      table.string("name");
      table.string("code");
      table.timestamps();
    });
    await SciAccount.create({ name: "Bank Account", code: "ACC-1010" });
    await SciAccount.create({ name: "Cash in Hand", code: "acc-1000" });
    await SciAccount.create({ name: "Sales", code: "INC-4000" });
  });

  afterAll(async () => {
    Model.setConnection(c);
    await schemaFor(c).dropIfExists("sci_accounts");
  });

  const names = async (columns: string[], term: string): Promise<string[]> => {
    Model.setConnection(c);
    const rows = await SciAccount.search(columns, term).orderBy("name").get();
    return rows.all().map((row) => row.name);
  };

  test("a lower-case term finds a capitalised name", async () => {
    expect(await names(["name", "code"], "bank")).toEqual(["Bank Account"]);
  });

  test("an upper-case term finds a lower-case value", async () => {
    expect(await names(["name", "code"], "ACC-1000")).toEqual(["Cash in Hand"]);
  });

  test("mixed case matches across every listed column", async () => {
    expect(await names(["name", "code"], "aCc")).toEqual(["Bank Account", "Cash in Hand"]);
  });

  test("still combines with other filters as one group", async () => {
    Model.setConnection(c);
    const rows = await SciAccount.where("code", "!=", "ACC-1010")
      .search(["name", "code"], "ACCOUNT")
      .get();
    expect(rows.all()).toEqual([]);
  });
});
