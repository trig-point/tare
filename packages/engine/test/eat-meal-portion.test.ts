import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { orderMeal } from "./support/order-meals.ts";
import { json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { twoUsers } from "./support/two-users.ts";

const now = "2026-01-01T12:00:00.000Z";

test("a portion is logged once, closes its planned item and is returned by delete", async (context) => {
  const { admin, database, setNow } = await twoUsers(context, "fallback");
  setNow(now);
  await planDay(database, admin, "UTC");
  const meal = await orderMeal(database, admin, "2025-12-28", 2, now);
  const { item } = (
    await json(admin, "/api/plan/slot", { position: 0, meal_id: meal })
  ).body;
  const left = () =>
    database
      .prepare("SELECT quantity FROM order_meals WHERE id = ?")
      .pluck()
      .get(meal) as number;
  const whole = database
    .prepare("SELECT kcal FROM foods WHERE name = 'Example bowl'")
    .pluck()
    .get() as number;
  const eat = { meal_id: meal, revision: 1, action: "ate" };
  for (const portion of [0, 1.5])
    assert.equal(
      (
        await json(admin, "/api/meals/eat", {
          ...eat,
          portion,
          mutation_id: "bad",
        })
      ).status,
      400,
    );
  for (const [path, input] of [
    ["/api/meals/eat", { ...eat, mutation_id: "loose" }],
    [
      "/api/plan/items/action",
      {
        item_id: item.id,
        revision: item.revision,
        action: "ate",
        mutation_id: "planned",
      },
    ],
  ] as const) {
    const before = left();
    const sent = { ...input, portion: 0.4 };
    const first = await json(admin, path, sent);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(
      [first.body.entry.servings, first.body.entry.kcal, left()],
      [0.4, whole * 0.4, before - 1],
    );
    assert.equal((await json(admin, path, sent)).status, 200);
    for (const other of [{ ...input, portion: 0.5 }, input])
      assert.deepEqual((await json(admin, path, other)).body, {
        error: { code: "mutation_conflict" },
      });
    assert.equal(left(), before - 1);
    if (path === "/api/plan/items/action")
      assert.equal(first.body.item.state, "eaten");
    const removed = await admin.request(`/api/intake/${first.body.entry.id}`, {
      method: "DELETE",
    });
    assert.equal(removed.status, 200);
    assert.equal(left(), before);
    eat.revision += 2;
  }
});
