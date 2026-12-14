import assert from "node:assert/strict";
import { discardStep } from "../src/prep-api.ts";
import { test } from "./support.mts";

test("Discard asks first and writes only on the second press", () => {
  assert.deepEqual(discardStep("idle", "discard"), {
    step: "asking",
    write: false,
  });
  assert.deepEqual(discardStep("asking", "keep"), {
    step: "idle",
    write: false,
  });
  assert.deepEqual(discardStep("asking", "discard"), {
    step: "idle",
    write: true,
  });
});
