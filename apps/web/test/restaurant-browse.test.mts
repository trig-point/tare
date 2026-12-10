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
import { test } from "./support.mts";
import "./tsx.mts";

const browse = (change: Partial<BrowseRow> = {}) =>
  ({
    restaurant_id: 1,
    restaurant: "Example Grill",
    item: "Item",
    category: null,
    description: null,
    kcal: 500,
    kcal_low: null,
    kcal_high: null,
    protein_g: 40,
    provenance: "published",
    label: null,
    miles: null,
    ...change,
  }) as BrowseRow;
const names = (rows: BrowseRow[], change: Partial<Filters>) =>
  rows
    .filter((found) => matchesFilters(found, { ...blankFilters, ...change }))
    .map((found) => found.item);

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

test("only an estimated row shows the label and kcal range", () => {
  const range = { kcal_low: 420, kcal_high: 560 };
  assert.deepEqual(
    estimateNote(
      browse({ ...range, provenance: "estimated", label: "Estimate" }),
    ),
    { label: "Estimate", range: "420 to 560" },
  );
  assert.deepEqual(estimateNote(browse(range)), { label: null, range: null });
});

test("the empty catalog message differs from the no-matches message", () => {
  assert.equal(listMessage(0, 0), "No restaurant items imported yet");
  assert.equal(listMessage(3, 0), "No matching items");
  assert.equal(listMessage(3, 2), null);
});

test("each filter keeps only matching rows", () => {
  const rows = [
    browse({ item: "Pho", category: "Soup" }),
    browse({ item: "Bowl", description: "Spicy 100% beef" }),
    browse({ item: "Salad", protein_g: 10, kcal: 200 }),
    browse({ item: "Shake", provenance: "estimated" }),
    browse({ item: "Bare", kcal: null, protein_g: null, provenance: null }),
  ];
  assert.deepEqual(names(rows, { text: " SOUP " }), ["Pho"]);
  assert.deepEqual(names(rows, { text: "100%" }), ["Bowl"]);
  assert.deepEqual(names(rows, { text: ".*" }), []);
  assert.deepEqual(names(rows, { minProtein: "30" }), ["Pho", "Bowl", "Shake"]);
  assert.deepEqual(names(rows, { maxKcal: "300" }), ["Salad"]);
  assert.deepEqual(names(rows, { provenance: "estimated" }), ["Shake"]);
  assert.deepEqual(names(rows, { hideWithoutNutrition: true }), [
    "Pho",
    "Bowl",
    "Salad",
    "Shake",
  ]);
});

test("a place with max miles keeps restaurants saved within that distance", () => {
  const catalog = {
    rows: [
      browse({ restaurant_id: 1, item: "Near" }),
      browse({ restaurant_id: 2, item: "Far" }),
      browse({ restaurant_id: 3, item: "Unsaved" }),
    ],
    distances: [
      { restaurant_id: 1, place: "home", miles: 1 },
      { restaurant_id: 1, place: "office", miles: 9 },
      { restaurant_id: 2, place: "home", miles: 5 },
      { restaurant_id: 3, place: "office", miles: 2 },
    ],
  };
  const within = (change: Partial<Filters>) =>
    names(withMiles(catalog, change.place ?? ""), change);
  assert.deepEqual(within({ place: "home", maxMiles: "2" }), ["Near"]);
  assert.deepEqual(within({ place: "home" }), ["Near", "Far"]);
  assert.deepEqual(within({ maxMiles: "2" }), ["Near", "Far", "Unsaved"]);
  assert.deepEqual(
    withMiles(catalog, "").map((found) => found.miles),
    [1, 5, 2],
  );
});
