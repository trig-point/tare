import assert from "node:assert/strict";
import { test } from "node:test";
import { renderSteps } from "../src/index.ts";

test("step amounts preserve originals and scale to measurable quantities", () => {
  const cases = [
    { amount: "1/3 cup", multiplier: 1, expected: "1/3 cup" },
    { amount: "2/3 cup", multiplier: 1, expected: "2/3 cup" },
    { amount: "1/8 tsp", multiplier: 1, expected: "1/8 tsp" },
    { amount: "2 g", multiplier: 1, expected: "2 g" },
    { amount: "1.25 lb", multiplier: 1, expected: "1.25 lb" },
    { amount: "1/8 tsp", multiplier: 1.2, expected: "1/8 tsp" },
    { amount: "1/8 tsp cayenne", multiplier: 1.2, expected: "1/8 tsp cayenne" },
    { amount: "1/4 cup dry", multiplier: 1.2, expected: "1/3 cup dry" },
    { amount: "200 g raw", multiplier: 1.222, expected: "245 g raw" },
    { amount: "2 g", multiplier: 1.2, expected: "2 g" },
    { amount: "4 cloves", multiplier: 1.2, expected: "5 cloves" },
    { amount: "2 large eggs", multiplier: 1.2, expected: "2 1/2 large eggs" },
    { amount: "2", multiplier: 1.2, expected: "2" },
    { amount: "1/4 cup", multiplier: 1.2, expected: "1/3 cup" },
    { amount: "1 1/2 cups", multiplier: 1.2, expected: "1 3/4 cups" },
    { amount: "1/2 tbsp", multiplier: 1.2, expected: "1/2 tbsp" },
    { amount: "16 ml", multiplier: 1.2, expected: "19 ml" },
    { amount: "20 g", multiplier: 1.2, expected: "25 g" },
    { amount: "1.25 lb", multiplier: 1.2, expected: "1.5 lb" },
    { amount: "1/100 tsp", multiplier: 1.2, expected: "1/8 tsp" },
  ];
  assert.deepEqual(
    cases.map(
      ({ amount, multiplier }) =>
        renderSteps([`Add {${amount}}.`], multiplier)[0],
    ),
    cases.map(({ expected }) => `Add ${expected}.`),
  );
  assert.deepEqual(renderSteps(["Bake for 20 minutes."], 1.2), [
    "Bake for 20 minutes.",
  ]);
});
