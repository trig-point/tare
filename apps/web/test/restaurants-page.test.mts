import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type CatalogRow, catalogRowSchema } from "../src/restaurants-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { RestaurantBrowser } = await import("../src/restaurants.tsx");

const blank = Object.fromEntries(
  Object.keys(catalogRowSchema.shape).map((key) => [key, null]),
);
// Value score follows the index, so the default sort lists the highest first.
const rows = Array.from({ length: 10_000 }, (_, index) => ({
  ...blank,
  restaurant: `Restaurant ${index}`,
  item_id: index,
  item: `Item ${index}`,
  last_seen: "2026-01-01",
  value_score: index,
})) as CatalogRow[];
const page = (initialPage: number) =>
  renderToStaticMarkup(
    createElement(RestaurantBrowser, {
      catalog: { rows, distances: [] },
      initialPage,
    }),
  );
const bodyRows = (html: string) =>
  (html.split("<tbody>")[1] ?? "").split("<tr").length - 1;

test("a 10,000-row catalog renders 50 rows a page, with the next page behind Next", () => {
  const first = page(0);
  assert.equal(bodyRows(first), 50);
  assert.match(first, /Page 1 of 200/);
  assert.match(first, /Item 9999\b/);
  assert.match(first, /disabled=""[^>]*>Previous/);
  const second = page(1);
  assert.equal(bodyRows(second), 50);
  assert.match(second, /Page 2 of 200/);
  assert.match(second, /Item 9949\b/);
  assert.doesNotMatch(second, /Item 9999\b/);
});

test("the item cell shows a row's savings line", () => {
  const savings_line = "No Mayo saves 250 kcal, half saves 125";
  const row = catalogRowSchema.parse({
    ...rows[0],
    restaurant_id: 1,
    variant: "",
    uses_base_price: false,
    savings_line,
  });
  const html = renderToStaticMarkup(
    createElement(RestaurantBrowser, {
      catalog: { rows: [row], distances: [] },
    }),
  );
  assert.match(html, new RegExp(`Item 0<small[^>]*>${savings_line}</small>`));
});
