import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "./support.mts";
import "./tsx.mts";

const { RecipeMethod } = await import("../src/recipe-method.tsx");
const render = (props: object) =>
  renderToStaticMarkup(createElement(RecipeMethod, props));

test("steps are numbered and the source opens in a new tab", () => {
  const markup = render({
    source_url: "https://recipes.example.com/rice",
    steps: ["Cook the rice."],
  });
  assert.match(markup, /<ol[^>]*list-decimal[^>]*><li>Cook the rice\./);
  assert.match(markup, /target="_blank" rel="noopener noreferrer"/);
  assert.equal(render({ steps: null, source_url: null }), "");
});

test("recipe amounts display without markers and scaled unmarked steps show a note", () => {
  assert.match(
    render({ steps: ["Add {1 1/2 cups} rice."] }),
    /Add 1 1\/2 cups rice/,
  );
  assert.match(
    render({ steps: ["Stir."], originalSizeSteps: true }),
    /Step amounts are for the original size/,
  );
  assert.doesNotMatch(
    render({ steps: ["Stir."], originalSizeSteps: false }),
    /original size/,
  );
});

test("a changed recipe warns on the prep card", () => {
  assert.match(
    render({ steps: ["Add 1 cup rice."], recipeChanged: true }),
    /The recipe changed after this batch was planned/,
  );
});
