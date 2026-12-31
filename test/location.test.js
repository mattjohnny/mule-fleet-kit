import assert from "node:assert/strict";
import { describe, it as test } from "node:test";

// Unexpected runtime throws (e.g. a mutant skipping typeof/Array guards) are
// wrong answers and must surface as AssertionError so mutation testing counts
// them as assertion-backed kills rather than invalid errors.
function it(name, body) {
  test(name, () => {
    try {
      body();
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      assert.fail(`location helper threw unexpectedly: ${error?.name}: ${error?.message}`);
    }
  });
}

import {
  canonicalLocationKey,
  filterGrantedLocations,
  findLocationGrant,
  hasLocationAccess,
  locationsMatch,
} from "@mule/fleet-kit";

describe("canonicalLocationKey", () => {
  it("matches every worked example and canonicalization rule", () => {
    assert.equal(canonicalLocationKey("hamilton"), "hamilton");
    assert.equal(canonicalLocationKey("HAMILTON"), "hamilton");
    assert.equal(canonicalLocationKey("The Mule — Hamilton"), "hamilton");
    assert.equal(canonicalLocationKey("the-mule-hamilton"), "hamilton");
    assert.equal(canonicalLocationKey("Hamiltón"), "hamilton");
    assert.equal(canonicalLocationKey("Hamilto\u0301n"), "hamilton");
    assert.equal(canonicalLocationKey("The Múle — Hamiltón"), "hamilton");
    assert.equal(canonicalLocationKey("Thé Múle — Hamiltón"), "hamilton");
    assert.equal(canonicalLocationKey("ＨＡＭＩＬＴＯＮ"), "hamilton");
    assert.equal(canonicalLocationKey("St. Catharines"), "stcatharines");
    assert.equal(canonicalLocationKey("stcath"), "stcath");
    assert.equal(canonicalLocationKey("The Mule To Go — Westdale"), "togowestdale");
    assert.equal(canonicalLocationKey("  The   Mule:  Oakville!  "), "oakville");
    assert.equal(canonicalLocationKey("the_mule_milton"), "milton");
  });

  it("preserves every real Portal key with zero aliases", () => {
    for (const key of [
      "burlington",
      "cambridge",
      "guelph",
      "hamilton",
      "london",
      "milton",
      "oakville",
      "stcath",
      "westdale",
      "rapscallion",
      "henrys",
    ]) {
      assert.equal(canonicalLocationKey(key), key);
    }
    assert.equal(canonicalLocationKey("burro"), "burro");
    assert.equal(canonicalLocationKey("Mule Hamilton"), "mulehamilton");
    assert.equal(canonicalLocationKey("Mule To Go — Westdale"), "muletogowestdale");
    assert.equal(canonicalLocationKey("The Mule — The Mule — Hamilton"), "themulehamilton");
    assert.equal(canonicalLocationKey("The Mules"), "themules");
    assert.equal(canonicalLocationKey("The Mulehouse"), "themulehouse");
  });

  it("rejects blank, brand-only, and non-Latin-only strings", () => {
    for (const value of [
      "",
      "   ",
      "\t\r\n",
      "---",
      "...",
      "The Mule",
      "the mule",
      "THE MULE",
      "the mule —",
      "the-mule",
      "the_mule",
      "The Múle",
      "themule",
      "TheMule",
      "mule",
      "MULE",
      "mule —",
      "The Mule — Mule",
      "The Mule — The Mule",
      "The Mule — themule",
      "東京",
      "🔥🔥🔥",
      "москва",
    ]) {
      assert.equal(canonicalLocationKey(value), "", `expected "" for ${JSON.stringify(value)}`);
    }
  });

  it("rejects non-string primitives and boxed String without coercion", () => {
    let coerced = false;
    const coercible = {
      toString() {
        coerced = true;
        return "hamilton";
      },
      valueOf() {
        coerced = true;
        return "hamilton";
      },
    };
    for (const value of [
      null,
      undefined,
      0,
      123,
      Number.NaN,
      true,
      false,
      10n,
      Symbol("hamilton"),
      [],
      ["hamilton"],
      {},
      { key: "hamilton" },
      new String("hamilton"),
      coercible,
    ]) {
      assert.equal(canonicalLocationKey(value), "");
    }
    assert.equal(coerced, false, "canonicalLocationKey must never coerce objects to strings");
  });
});

describe("locationsMatch", () => {
  it("matches equivalent canonical forms exactly", () => {
    assert.equal(locationsMatch("hamilton", "hamilton"), true);
    assert.equal(locationsMatch("The Mule — Hamilton", "HAMILTON"), true);
    assert.equal(locationsMatch("the-mule-hamilton", "Hamiltón"), true);
    assert.equal(locationsMatch("St. Catharines", "st. catharines"), true);
    assert.equal(locationsMatch("stcath", "STCATH"), true);
    assert.equal(locationsMatch("constructor", "constructor"), true);
  });

  it("rejects containment, prefix, and alias pairs in both directions", () => {
    for (const [a, b] of [
      ["hamilton", "milton"],
      ["milton", "hamilton"],
      ["oakville", "oakville east"],
      ["oakville east", "oakville"],
      ["westdale", "hamilton"],
      ["hamilton", "westdale"],
      ["stcath", "St. Catharines"],
      ["St. Catharines", "stcath"],
      ["westdale", "The Mule To Go — Westdale"],
    ]) {
      assert.equal(locationsMatch(a, b), false, `expected false for (${a}, ${b})`);
    }
  });

  it("never matches empty canonical forms, even with each other", () => {
    for (const [a, b] of [
      ["", ""],
      ["   ", ""],
      ["The Mule", "mule"],
      ["The Mule", "The Mule"],
      ["the-mule", "themule"],
      ["hamilton", ""],
      ["", "hamilton"],
      [null, null],
      [undefined, undefined],
      [new String("hamilton"), "hamilton"],
      ["hamilton", new String("hamilton")],
      ["東京", "東京"],
    ]) {
      assert.equal(locationsMatch(a, b), false);
    }
  });
});

describe("findLocationGrant", () => {
  it("returns the matching string or exact object grant when unambiguous", () => {
    assert.equal(findLocationGrant(["hamilton", "milton"], "The Mule — Hamilton"), "hamilton");
    const hamiltonGrant = { key: "The Mule — Hamilton", id: 7 };
    const miltonGrant = { key: "milton", id: 8 };
    assert.equal(findLocationGrant([hamiltonGrant, miltonGrant], "HAMILTON"), hamiltonGrant);

    const nullProtoGrant = Object.assign(Object.create(null), { key: "oakville" });
    assert.equal(findLocationGrant([nullProtoGrant], "Oakville"), nullProtoGrant);
  });

  it("returns 'all' for valid requested keys under top-level 'all' and denies blank/brand-only/non-string keys", () => {
    assert.equal(findLocationGrant("all", "hamilton"), "all");
    assert.equal(findLocationGrant("all", "The Mule — Burlington"), "all");

    for (const bad of [
      "",
      "   ",
      "The Mule",
      "mule",
      "the mule —",
      "The Mule — Mule",
      "東京",
      null,
      undefined,
      123,
      new String("hamilton"),
    ]) {
      assert.equal(findLocationGrant("all", bad), null);
    }
  });

  it("treats 'all' inside a grant array as a normal string entry, never fleet-wide access", () => {
    assert.equal(findLocationGrant(["all"], "hamilton"), null);
    assert.equal(findLocationGrant([{ key: "all" }], "hamilton"), null);
    assert.equal(findLocationGrant(["all"], "all"), "all");
    assert.equal(findLocationGrant(["all"], "The Mule — All"), "all");
    assert.equal(findLocationGrant(["all", "all"], "all"), null);
  });

  it("fails closed on ambiguous multi-matches and duplicate grants while keeping unambiguous siblings", () => {
    assert.equal(
      findLocationGrant([{ key: "hamilton" }, { key: "The Mule — Hamilton" }], "hamilton"),
      null,
    );
    assert.equal(findLocationGrant(["hamilton", "hamilton"], "hamilton"), null);
    assert.equal(
      findLocationGrant(["hamilton", "HAMILTON", "The Mule — Hamilton"], "hamilton"),
      null,
    );
    assert.equal(
      findLocationGrant(["hamilton", { key: "the-mule-hamilton" }], "Hamiltón"),
      null,
    );
    assert.equal(findLocationGrant(["hamilton", "hamilton", "milton"], "hamilton"), null);
    assert.equal(findLocationGrant(["hamilton", "hamilton", "milton"], "milton"), "milton");
  });

  it("ignores blank, brand-only, malformed, inherited-key, and array-expando entries in grants", () => {
    const inheritedKey = Object.create({ key: "hamilton" });
    const arrayWithKey = Object.assign([], { key: "hamilton" });
    const messy = [
      "",
      "   ",
      "The Mule",
      "mule",
      null,
      undefined,
      123,
      true,
      {},
      { key: "" },
      { key: "The Mule" },
      { key: 123 },
      { key: new String("hamilton") },
      ["hamilton"],
      new String("hamilton"),
      inheritedKey,
      arrayWithKey,
    ];
    assert.equal(findLocationGrant(messy, "hamilton"), null);
    assert.equal(findLocationGrant([...messy, "hamilton"], "hamilton"), "hamilton");
    assert.equal(findLocationGrant(["", "The Mule"], ""), null);
    assert.equal(findLocationGrant(["The Mule"], "mule"), null);

    const sparse = [];
    sparse[2] = "burlington";
    assert.equal(findLocationGrant(sparse, "Burlington"), "burlington");
  });

  it("fails closed on malformed runtime grants", () => {
    for (const badGrants of [
      null,
      undefined,
      "",
      "ALL",
      " all ",
      "hamilton",
      new String("all"),
      123,
      true,
      {},
      { 0: "hamilton", length: 1 },
      new Set(["hamilton"]),
    ]) {
      assert.equal(findLocationGrant(badGrants, "hamilton"), null);
    }
    assert.equal(findLocationGrant("h", "h"), null);
    assert.equal(hasLocationAccess({ 0: "hamilton", length: 1 }, "hamilton"), false);
    assert.equal(hasLocationAccess("h", "h"), false);
  });

  it("handles prototype property names safely without collisions", () => {
    assert.equal(findLocationGrant(["constructor", "toString"], "hamilton"), null);
    assert.equal(findLocationGrant(["hamilton"], "constructor"), null);
    assert.equal(findLocationGrant(["hamilton"], "toString"), null);
    assert.equal(findLocationGrant(["hamilton"], "valueOf"), null);
    assert.equal(findLocationGrant(["hamilton"], "__proto__"), null);
    assert.equal(findLocationGrant(["constructor", "toString"], "constructor"), "constructor");
    assert.equal(findLocationGrant(["constructor", "toString"], "toString"), "toString");
  });

  it("never matches by containment, prefix, or alias", () => {
    assert.equal(findLocationGrant(["hamilton"], "milton"), null);
    assert.equal(findLocationGrant(["milton"], "hamilton"), null);
    assert.equal(findLocationGrant(["oakville"], "oakville east"), null);
    assert.equal(findLocationGrant(["westdale"], "hamilton"), null);
    assert.equal(findLocationGrant(["stcath"], "St. Catharines"), null);
  });
});

describe("hasLocationAccess", () => {
  it("matches findLocationGrant(grants, requested) !== null across all cases", () => {
    const cases = [
      ["all", "hamilton", true],
      ["all", "", false],
      ["all", "The Mule", false],
      ["all", null, false],
      [["all"], "hamilton", false],
      [["all"], "all", true],
      [["hamilton", "milton"], "The Mule — Hamilton", true],
      [["hamilton"], "milton", false],
      [["hamilton", "hamilton"], "hamilton", false],
      [["hamilton", "hamilton", "hamilton"], "hamilton", false],
      [[{ key: "hamilton" }, { key: "The Mule — Hamilton" }], "hamilton", false],
      [["hamilton", "hamilton", "milton"], "milton", true],
      [["constructor", "toString"], "hamilton", false],
      [["constructor", "toString"], "constructor", true],
      [null, "hamilton", false],
      ["ALL", "hamilton", false],
      [new String("all"), "hamilton", false],
    ];
    for (const [grants, requested, expected] of cases) {
      assert.equal(hasLocationAccess(grants, requested), expected);
      assert.equal(hasLocationAccess(grants, requested), findLocationGrant(grants, requested) !== null);
    }
  });
});

describe("filterGrantedLocations", () => {
  it("filters string and object LocationGrant items preserving order and returning a new array", () => {
    const items = ["milton", "The Mule — Hamilton", "westdale", "oakville", "HAMILTON", "westdale"];
    // Grants intentionally ordered differently from items to prove input-order preservation.
    const filtered = filterGrantedLocations(["westdale", "hamilton"], items);
    assert.deepEqual(filtered, ["The Mule — Hamilton", "westdale", "HAMILTON", "westdale"]);
    assert.notEqual(filtered, items);

    const a = { key: "hamilton", label: "First" };
    const b = { key: "milton", label: "Second" };
    const c = { key: "The Mule — Hamilton", label: "Third" };
    assert.deepEqual(filterGrantedLocations([{ key: "HAMILTON" }], [a, b, c]), [a, c]);
    assert.deepEqual(filterGrantedLocations(["hamilton"], [a, b, c], undefined), [a, c]);
  });

  it("supports custom getKey callbacks and lets throwing getKey propagate naturally", () => {
    const rows = [
      { id: 1, store: "The Mule — Burlington" },
      { id: 2, store: "The Mule — Milton" },
      { id: 3, store: "" },
      { id: 4, store: "The Mule" },
      { id: 5, store: null },
      { id: 6, store: new String("burlington") },
      { id: 7, store: "burlington" },
    ];
    assert.deepEqual(
      filterGrantedLocations(["burlington"], rows, (row) => row.store),
      [rows[0], rows[6]],
    );
    assert.deepEqual(
      filterGrantedLocations("all", rows, (row) => row.store),
      [rows[0], rows[1], rows[6]],
    );

    assert.throws(
      () =>
        filterGrantedLocations(["hamilton"], [{ id: 1 }], () => {
          throw new Error("boom");
        }),
      /boom/,
    );
  });

  it("excludes blank, brand-only, and malformed items even when grants === 'all'", () => {
    const items = [
      "",
      "   ",
      "The Mule",
      "mule",
      "the mule —",
      "東京",
      null,
      undefined,
      123,
      new String("hamilton"),
      {},
      { key: "" },
      { key: "The Mule" },
      Object.create({ key: "hamilton" }),
      Object.assign([], { key: "hamilton" }),
      "hamilton",
      { key: "The Mule — Oakville" },
    ];
    const kept = filterGrantedLocations("all", items);
    assert.deepEqual(kept, ["hamilton", { key: "The Mule — Oakville" }]);
    assert.notEqual(kept, items);
  });

  it("keeps ambiguous keys poisoned across 2 and 3+ colliding grants while keeping unambiguous siblings", () => {
    assert.deepEqual(
      filterGrantedLocations(
        [{ key: "hamilton" }, { key: "The Mule — Hamilton" }],
        ["hamilton", "The Mule — Hamilton"],
      ),
      [],
    );
    assert.deepEqual(
      filterGrantedLocations(["hamilton", "hamilton"], ["hamilton", "milton"]),
      [],
    );
    // Odd count (3 duplicates) must remain poisoned (never re-inserted after delete).
    assert.deepEqual(
      filterGrantedLocations(
        ["hamilton", "HAMILTON", "The Mule — Hamilton", "milton"],
        ["hamilton", "milton"],
      ),
      ["milton"],
    );
  });

  it("ignores blank/brand-only/malformed grants and never treats ['all'] as wildcard", () => {
    assert.deepEqual(filterGrantedLocations([""], [""]), []);
    assert.deepEqual(filterGrantedLocations(["The Mule"], ["mule"]), []);
    assert.deepEqual(
      filterGrantedLocations(
        ["", "The Mule", null, Object.create({ key: "hamilton" }), Object.assign([], { key: "hamilton" }), "milton"],
        ["", "The Mule", "hamilton", "milton"],
      ),
      ["milton"],
    );
    assert.deepEqual(filterGrantedLocations(["all"], ["hamilton", "milton", "all"]), ["all"]);
  });

  it("uses a Map-backed index immune to prototype property collisions in both directions", () => {
    assert.deepEqual(
      filterGrantedLocations(
        ["hamilton"],
        ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"],
      ),
      [],
    );
    assert.deepEqual(
      filterGrantedLocations(
        ["constructor", "toString"],
        ["hamilton", "constructor", "toString", "valueOf"],
      ),
      ["constructor", "toString"],
    );
    assert.deepEqual(
      filterGrantedLocations(["constructor", "constructor"], ["constructor"]),
      [],
    );
  });

  it("fails closed on malformed runtime grants, items, or non-function getKey", () => {
    for (const badGrants of [
      null,
      undefined,
      "",
      "ALL",
      "hamilton",
      new String("all"),
      123,
      {},
      { 0: "hamilton", length: 1 },
      new Set(["hamilton"]),
    ]) {
      assert.deepEqual(filterGrantedLocations(badGrants, ["hamilton"]), []);
    }
    assert.deepEqual(filterGrantedLocations("h", ["h"]), []);
    for (const badItems of [null, undefined, "hamilton", 123, {}, { 0: "hamilton", length: 1 }]) {
      assert.deepEqual(filterGrantedLocations("all", badItems), []);
      assert.deepEqual(filterGrantedLocations(["hamilton"], badItems), []);
    }
    assert.deepEqual(filterGrantedLocations("all", "h"), []);
    assert.deepEqual(filterGrantedLocations(["h"], "h"), []);
    for (const badGetKey of [null, 123, "key", {}]) {
      assert.deepEqual(filterGrantedLocations("all", ["hamilton"], badGetKey), []);
      assert.deepEqual(filterGrantedLocations(["hamilton"], ["hamilton"], badGetKey), []);
    }
  });

  it("indexes grants once per call (O(G + N), never O(N * G))", () => {
    let grantKeyReads = 0;
    const trackedGrant = {
      get key() {
        grantKeyReads += 1;
        return "hamilton";
      },
    };
    const items = Array.from({ length: 20 }, () => "hamilton");
    const kept = filterGrantedLocations([trackedGrant], items);
    assert.equal(kept.length, 20);
    assert.equal(grantKeyReads, 1, "grants must be indexed once per call, not scanned per item");

    // Large-set correctness across 2,000 grants and 2,000 items.
    const largeGrants = Array.from({ length: 2_000 }, (_, i) => `loc${i}`);
    largeGrants.push("loc0"); // poison loc0
    const largeItems = Array.from({ length: 2_000 }, (_, i) => `loc${i}`);
    const largeKept = filterGrantedLocations(largeGrants, largeItems);
    assert.equal(largeKept.length, 1_999);
    assert.equal(largeKept[0], "loc1");
    assert.equal(largeKept.at(-1), "loc1999");
  });
});
