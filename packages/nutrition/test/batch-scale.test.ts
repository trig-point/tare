import assert from "node:assert/strict";
import { test } from "node:test";
import { type BatchInput, scaleBatch } from "../src/index.ts";

// Made-up recipe from the spec: 4.5 rice servings at 120 kcal and 830 g
// chicken at 200 kcal per 100 g, 2,200 kcal in all.
const rice: BatchInput = { baseAmount: 4.5, step: 0.5, baseKcal: 540 };
const chicken: BatchInput = { baseAmount: 830, step: 5, baseKcal: 1660 };

function kcalPerContainer(
  inputs: readonly BatchInput[],
  containers: number,
  amounts: readonly number[],
): number {
  const total = inputs.reduce(
    (sum, input, index) =>
      sum + (input.baseKcal / input.baseAmount) * (amounts[index] ?? 0),
    0,
  );
  return total / containers;
}

function request(
  inputs: readonly BatchInput[],
  containers: number,
  cap: number,
) {
  return {
    inputs,
    containers,
    cap,
    fits: (amounts: readonly number[]) =>
      kcalPerContainer(inputs, containers, amounts) <= cap,
  };
}

function amountsOf(result: ReturnType<typeof scaleBatch>): readonly number[] {
  assert.ok(result.ok, "expected a fit");
  return result.amounts;
}

test("the spec example scales to 5 servings and 900 g, not the naive 602.5 kcal", () => {
  const amounts = amountsOf(scaleBatch(request([rice, chicken], 4, 600)));
  assert.deepEqual(amounts, [5, 900]);
  assert.equal(kcalPerContainer([rice, chicken], 4, amounts), 600);
  const result = scaleBatch(request([rice, chicken], 4, 600));
  assert.ok(result.ok && result.scale > 1.08 && result.scale < 1.09);
});

test("scales down when the base recipe is over the cap", () => {
  const amounts = amountsOf(scaleBatch(request([rice, chicken], 4, 500)));
  assert.ok(kcalPerContainer([rice, chicken], 4, amounts) <= 500);
  assert.deepEqual(amounts, [4, 760]);
});

test("falls back to one step each when only the floor fits", () => {
  const amounts = amountsOf(scaleBatch(request([rice, chicken], 1, 70)));
  assert.deepEqual(amounts, [0.5, 5]);
});

test("returns no_fit when one step each is over the cap", () => {
  assert.deepEqual(scaleBatch(request([rice, chicken], 1, 69)), {
    ok: false,
    reason: "no_fit",
  });
});

test("accepts a base recipe that sits exactly at the cap", () => {
  const amounts = amountsOf(scaleBatch(request([rice, chicken], 4, 550)));
  assert.deepEqual(amounts, [4.5, 830]);
});

test("does not inflate a zero-kcal input at an exact fit", () => {
  const water: BatchInput = { baseAmount: 1000, step: 1, baseKcal: 0 };
  const inputs = [rice, chicken, water];
  const amounts = amountsOf(scaleBatch(request(inputs, 4, 550)));
  assert.deepEqual(amounts, [4.5, 830, 1000]);
});

test("returns no_fit for a recipe with zero total kcal", () => {
  const water: BatchInput = { baseAmount: 1000, step: 5, baseKcal: 0 };
  assert.deepEqual(scaleBatch(request([water], 4, 600)), {
    ok: false,
    reason: "no_fit",
  });
});

test("every amount is a whole multiple of its step", () => {
  const water: BatchInput = { baseAmount: 1000, step: 5, baseKcal: 0 };
  const inputs = [rice, chicken, water];
  for (const cap of [333, 480, 601]) {
    const amounts = amountsOf(scaleBatch(request(inputs, 3, cap)));
    amounts.forEach((amount, index) => {
      assert.ok(amount >= (inputs[index]?.step ?? Infinity));
      assert.ok(Number.isInteger(amount / (inputs[index]?.step ?? 0)));
    });
  }
});

test("handles 1 and 12 containers", () => {
  for (const containers of [1, 12]) {
    const cap = 2200 / containers;
    const amounts = amountsOf(
      scaleBatch(request([rice, chicken], containers, cap)),
    );
    assert.ok(kcalPerContainer([rice, chicken], containers, amounts) <= cap);
    assert.deepEqual(amounts, [4.5, 830]);
  }
});

test("rejects a non-positive step", () => {
  const broken: BatchInput = { baseAmount: 100, step: 0, baseKcal: 100 };
  assert.throws(() => scaleBatch(request([broken], 2, 100)), RangeError);
});
