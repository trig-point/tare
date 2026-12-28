import assert from "node:assert/strict";
import {
  defaultParseSearch,
  defaultStringifySearch,
} from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "../src/api.ts";
import { readSearch, recipesPath } from "../src/recipes-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { RecipeResults } = await import("../src/recipes.tsx");

const read = (query: string) => readSearch(defaultParseSearch(query));

test("URL filters become the list_recipes query", () => {
  const search = read("?text=12&kcal_max=600&exclude=peanut,+oats&page=2");
  assert.ok(search);
  assert.equal(
    recipesPath(search),
    "/api/recipes?sort=name&text=12&kcal_max=600&exclude=peanut%2C+oats",
  );
  assert.deepEqual(read(defaultStringifySearch(search)), search);
  const repeated = read("?exclude=peanut&exclude=oats");
  assert.ok(repeated);
  assert.equal(
    recipesPath(repeated),
    "/api/recipes?sort=name&exclude=peanut&exclude=oats",
  );
  for (const query of ["?sort=nonsense", "?text=a&text=b", "?slot={}"])
    assert.equal(read(query), null, query);
});

test("loading, failed, empty and nothing-matches read differently", () => {
  const data = {
    recipes: [],
    left_out: { unknown_nutrition: 1, unknown_ingredient: 0 },
  };
  const html = (props: object) =>
    renderToStaticMarkup(
      createElement(RecipeResults, {
        search: {},
        data: undefined,
        error: null,
        online: true,
        ...props,
      }),
    );
  assert.match(html({}), /Loading/);
  assert.match(html({ error: new ApiError(500) }), /Couldn’t load recipes/);
  assert.match(html({ error: new ApiError(400) }), /Check the filter values/);
  assert.match(html({ data }), /No recipes yet/);
  const none = html({ data, search: { kcal_max: "1" } });
  assert.match(none, /No recipes match these filters/);
  assert.match(none, /nutrition unknown: 1/);
  const stale = html({ data, error: new ApiError(500) });
  assert.match(stale, /Couldn’t load recipes.*No recipes yet/);
});
