import assert from "node:assert/strict";
import { useTable } from "@tanstack/react-table";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type BrowseRow,
  blankFilters,
  columns,
  estimateNote,
  type Filters,
  features,
  listMessage,
  matchesFilters,
  withMiles,
} from "../src/restaurant-browse.ts";
import type { CatalogRow } from "../src/restaurants-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

let nextId = 0;
function row(change: Partial<CatalogRow> = {}): CatalogRow {
  nextId += 1;
  return {
    restaurant_id: 1,
    restaurant: "Example Grill",
    item_id: nextId,
    item: `Item ${nextId}`,
    category: null,
    description: null,
    last_seen: "2026-01-01T00:00:00.000Z",
    variant: "",
    price_cents: 1000,
    uses_base_price: false,
    kcal: 500,
    kcal_low: null,
    kcal_high: null,
    protein_g: 40,
    carbs_g: 30,
    fat_g: 10,
    protein_per_100_kcal: 8,
    protein_per_dollar: 4,
    value_score: 32,
    provenance: "published",
    source_note: "menu",
    label: null,
    ...change,
  };
}
const browse = (change?: Partial<CatalogRow>): BrowseRow => ({
  ...row(change),
  miles: null,
});
const keep = (rows: BrowseRow[], change: Partial<Filters>) =>
  rows.filter((found) => matchesFilters(found, { ...blankFilters, ...change }));

// useTable carries the React bindings the table needs, so the real columns run through it.
function sortedItems(rows: BrowseRow[], id: string, desc: boolean) {
  function Sorted() {
    const table = useTable({
      features,
      columns,
      data: rows,
      state: { sorting: [{ id, desc }] },
    });
    return table
      .getRowModel()
      .rows.map((found) => found.original.item)
      .join(",");
  }
  return renderToStaticMarkup(createElement(Sorted)).split(",");
}

test("sorting by protein per dollar puts rows without it last, both ways", () => {
  const rows = [
    browse({ item: "low", protein_per_dollar: 1 }),
    browse({ item: "none", protein_per_dollar: null }),
    browse({ item: "high", protein_per_dollar: 6 }),
    // 30 g at 15.00 against 14.99: equal when rounded to two decimals.
    browse({ item: "dearer", protein_per_dollar: 30 / 15 }),
    browse({ item: "cheaper", protein_per_dollar: 30 / 14.99 }),
  ];
  assert.deepEqual(sortedItems(rows, "perDollar", false), [
    "low",
    "dearer",
    "cheaper",
    "high",
    "none",
  ]);
  assert.deepEqual(sortedItems(rows, "perDollar", true), [
    "high",
    "cheaper",
    "dearer",
    "low",
    "none",
  ]);
});

test("an estimated row shows the label and kcal range, a published row neither", () => {
  const estimated = browse({
    provenance: "estimated",
    label: "Estimate, worth testing",
    kcal_low: 420,
    kcal_high: 560,
  });
  assert.deepEqual(estimateNote(estimated), {
    label: "Estimate, worth testing",
    range: "420 to 560",
  });
  assert.deepEqual(estimateNote(browse()), { label: null, range: null });
});

test("the empty catalog message differs from the no-matches message", () => {
  assert.equal(listMessage(0, 0), "No restaurant items imported yet");
  assert.equal(listMessage(3, 0), "No matching items");
  assert.equal(listMessage(3, 2), null);
});

test("each filter keeps only matching rows", () => {
  const rows = [
    browse({ restaurant: "Sample Noodles", item: "Pho", category: "Soup" }),
    browse({ item: "Bowl", description: "Spicy 100% beef" }),
    browse({ item: "Salad", protein_g: 10, kcal: 200 }),
    browse({ item: "Shake", provenance: "estimated" }),
    browse({ item: "Bare", kcal: null, protein_g: null, provenance: null }),
  ];
  const names = (change: Partial<Filters>) =>
    keep(rows, change).map((found) => found.item);
  assert.deepEqual(names({ text: " SOUP " }), ["Pho"]);
  assert.deepEqual(names({ text: "100%" }), ["Bowl"]);
  assert.deepEqual(names({ text: ".*" }), []);
  assert.deepEqual(names({ minProtein: "30" }), ["Pho", "Bowl", "Shake"]);
  assert.deepEqual(names({ maxKcal: "300" }), ["Salad"]);
  assert.deepEqual(names({ provenance: "estimated" }), ["Shake"]);
  assert.deepEqual(names({ hideWithoutNutrition: true }), [
    "Pho",
    "Bowl",
    "Salad",
    "Shake",
  ]);
});

test("a place with max miles keeps restaurants saved within that distance", () => {
  const catalog = {
    rows: [
      row({ restaurant_id: 1, item: "Near" }),
      row({ restaurant_id: 2, item: "Far" }),
      row({ restaurant_id: 3, item: "Unsaved" }),
    ],
    distances: [
      { restaurant_id: 1, place: "home", miles: 1 },
      { restaurant_id: 1, place: "office", miles: 9 },
      { restaurant_id: 2, place: "home", miles: 5 },
      { restaurant_id: 3, place: "office", miles: 2 },
    ],
  };
  const names = (change: Partial<Filters>) =>
    keep(withMiles(catalog, change.place ?? ""), change).map(
      (found) => found.item,
    );
  assert.deepEqual(names({ place: "home", maxMiles: "2" }), ["Near"]);
  assert.deepEqual(names({ place: "home" }), ["Near", "Far"]);
  assert.deepEqual(names({ maxMiles: "2" }), ["Near", "Far", "Unsaved"]);
  assert.deepEqual(
    withMiles(catalog, "").map((found) => found.miles),
    [1, 5, 2],
  );
});
