import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApiError } from "../src/api.ts";
import { recipeSearch, recipesPath } from "../src/recipes-api.ts";
import { test } from "./support.mts";
import "./tsx.mts";

const { RecipeResults } = await import("../src/recipes.tsx");

test("URL filters become the list_recipes query", () => {
  const search = recipeSearch.parse({
    text: 12,
    kcal_max: 600,
    exclude: "peanut, , sesame oil",
    sort: "nonsense",
  });
  assert.equal(
    recipesPath(search),
    "/api/recipes?sort=name&text=12&kcal_max=600&exclude=peanut&exclude=sesame+oil",
  );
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
});
