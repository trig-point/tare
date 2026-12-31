import assert from "node:assert/strict";
import { test } from "node:test";
import { renderSteps } from "../src/index.ts";

test("step amounts scale to measurable quantities", () => {
  assert.deepEqual(
    renderSteps(
      [
        "Add {1 1/2 cups} rice and {2} eggs.",
        "Add {1/8 tsp} salt.",
        "Bake for 20 minutes.",
      ],
      1.2,
    ),
    [
      "Add 1 3/4 cups rice and 2 eggs.",
      "Add 1/4 tsp salt.",
      "Bake for 20 minutes.",
    ],
  );
});
