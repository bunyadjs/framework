import { afterEach, expect, test } from "bun:test";
import { stampClassName } from "@bunyad/contracts";
import { HasUuids, Model, clearMorphMap, getMorphedModel, morphMap } from "../src/index.ts";
import { morphTypeFor } from "./relations.ts";

afterEach(() => clearMorphMap());

const nameless = <T extends Function>(cls: T): T => Object.defineProperty(cls, "name", { value: "" });

test("a model's stored type follows the stamped name, and is found by it", () => {
  class q1 extends Model {
    static table = "sn_posts";
  }
  q1.bootIfNotBooted();
  stampClassName(q1, "SnPost");
  expect(morphTypeFor(q1)).toBe("SnPost");
  expect(getMorphedModel("SnPost")).toBe(q1);
  expect(getMorphedModel("q1")).toBeUndefined();
});

test("static storedName is the stored type", () => {
  class SnVideo extends Model {
    static table = "sn_videos";
    static override storedName = "video";
  }
  expect(morphTypeFor(SnVideo)).toBe("video");
  expect(getMorphedModel("video")).toBe(SnVideo);
});

test("@HasUuids() models are filed again under the stamped name, in the same place", () => {
  @HasUuids()
  class q2 extends Model {
    static table = "sn_stocks";
  }
  morphMap({ stock: q2 });
  expect(morphTypeFor(q2)).toBe("q2");
  stampClassName(q2, "SnStock");
  // The first alias of a model is the stored one, before and after the stamp.
  expect(morphTypeFor(q2)).toBe("SnStock");
  expect(Object.keys(morphMap())).toEqual(["SnStock", "stock"]);
  expect(getMorphedModel("stock")).toBe(q2);
});

test("an explicit alias added first keeps winning", () => {
  class q3 extends Model {
    static table = "sn_orders";
  }
  morphMap({ sales_order: q3 });
  stampClassName(q3, "SnOrder");
  expect(morphTypeFor(q3)).toBe("sales_order");
});

test("a model with no name is never stored under an empty one", () => {
  const Model1 = nameless(class extends Model { static override table = "sn_a"; });
  const Model2 = nameless(class extends Model { static override table = "sn_b"; });
  HasUuids()(Model1);
  HasUuids()(Model2);
  expect(() => morphTypeFor(Model1)).toThrow("storedName");
  expect(Object.keys(morphMap())).toEqual([]);

  stampClassName(Model1, "SnA");
  stampClassName(Model2, "SnB");
  expect([morphTypeFor(Model1), morphTypeFor(Model2)]).toEqual(["SnA", "SnB"]);
  expect(getMorphedModel("SnB")).toBe(Model2);
});
