import { describe, expect, test } from "bun:test";
import { classNameOf, findClassName, onClassNameStamped, stampClassName } from "./index.ts";

describe("classNameOf", () => {
  test("is the class name when nothing else is set", () => {
    class Invoice {}
    expect(classNameOf(Invoice)).toBe("Invoice");
  });

  test("prefers storedName, then the stamped name, then the class name", () => {
    class a {}
    stampClassName(a, "Invoice");
    expect(classNameOf(a)).toBe("Invoice");

    class b {
      static storedName = "billing.invoice";
    }
    stampClassName(b, "Invoice");
    expect(classNameOf(b)).toBe("billing.invoice");
  });

  test("a subclass does not take over its parent's name", () => {
    class Parent {
      static storedName = "parent";
    }
    class Child extends Parent {}
    expect(classNameOf(Child)).toBe("Child");

    class Stamped {}
    stampClassName(Stamped, "Original");
    class Below extends Stamped {}
    expect(classNameOf(Below)).toBe("Below");
  });

  test("an empty storedName is ignored", () => {
    class Invoice {
      static storedName = "";
    }
    expect(classNameOf(Invoice)).toBe("Invoice");
  });

  test("refuses to give an empty name and says what to add", () => {
    const Nameless = (() => class {})();
    expect(findClassName(Nameless)).toBeUndefined();
    expect(() => classNameOf(Nameless)).toThrow("static storedName");
    expect(findClassName(undefined)).toBeUndefined();
  });

  test("tells listeners about stamps until they unsubscribe", () => {
    const heard: string[] = [];
    const stop = onClassNameStamped((_target, name) => heard.push(name));
    stampClassName(class {}, "One");
    stop();
    stampClassName(class {}, "Two");
    expect(heard).toEqual(["One"]);
  });
});
