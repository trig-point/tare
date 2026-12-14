import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BudgetCart,
  cartAllowance,
  outOfPocket,
  remainingBudget,
  withinLimits,
} from "../src/plan/order-budget.ts";
import type { IntentState } from "../src/plan/order-lifecycle.ts";

const cart = (
  intent_id: number,
  state: IntentState,
  amount_cents: number,
): BudgetCart => ({ intent_id, state, amount_cents });
const verdict = (
  dailyCents: number | null,
  carts: BudgetCart[],
  total: number,
  exceptId: number | null = null,
) => {
  const remaining = remainingBudget(dailyCents, carts, exceptId);
  return [
    remaining,
    outOfPocket(total, remaining),
    withinLimits(total, remaining, cartAllowance(400, null)),
  ];
};

test("a placed $22 order leaves $3, so a $6 cart is within the $4 cap and a $9 cart is not", () => {
  const carts = [cart(1, "placed", 2200)];
  assert.deepEqual(verdict(2500, carts, 600), [300, 300, true]);
  assert.deepEqual(verdict(2500, carts, 900), [300, 600, false]);
});

test("an uncertain checkout holds its budget and other states hold none", () => {
  assert.deepEqual(verdict(2500, [cart(1, "uncertain", 2200)], 900), [
    300,
    600,
    false,
  ]);
  const idle: IntentState[] = [
    "unapproved",
    "approved",
    "awaiting_confirm",
    "claimable",
    "failed",
    "cancelled",
  ];
  assert.equal(
    remainingBudget(
      2500,
      idle.map((state, index) => cart(index + 1, state, 2200)),
      null,
    ),
    2500,
  );
});

test("the remaining budget never drops below zero and leaves out the intent itself", () => {
  assert.deepEqual(verdict(2500, [cart(1, "placed", 3600)], 200), [
    0,
    200,
    true,
  ]);
  assert.equal(
    remainingBudget(
      2500,
      [cart(1, "placing", 2200), cart(2, "placing", 900)],
      2,
    ),
    300,
  );
});

test("an approved out-of-pocket amount raises the allowance and an uncapped payer is always within limits", () => {
  assert.equal(cartAllowance(400, 2100), 2100);
  assert.equal(cartAllowance(400, 100), 400);
  assert.equal(withinLimits(3600, 300, cartAllowance(400, null)), false);
  assert.equal(withinLimits(3600, 300, cartAllowance(400, 3300)), true);
  assert.equal(
    withinLimits(9_999_999, remainingBudget(null, [], null), 0),
    true,
  );
});
