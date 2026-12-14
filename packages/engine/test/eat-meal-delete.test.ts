import assert from "node:assert/strict";
import { writeTransaction } from "../src/db.ts";
import { mealNutritionKinds } from "../src/meal-nutrition/index.ts";
import { createOrder } from "../src/orders/index.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const now = "2026-01-01T12:00:00.000Z";

test("deleting a meal-kit entry returns the meal and a replay cannot eat it again", async (context) => {
  const { database, admin, member, setNow } = await twoUsers(
    context,
    "fallback",
  );
  setNow(now);
  let sequence = 0;
  const makeMeal = async (person: typeof admin, quantity: number) => {
    const order = writeTransaction(database, (scope) =>
      createOrder(
        scope,
        person.user,
        {
          service: `Example service ${sequence++}`,
          delivery_date: "2026-01-01",
          status: "scheduled",
          meals: [{ name: "Example bowl", chef: "Example chef", quantity }],
        },
        mealNutritionKinds,
        now,
      ),
    );
    const [question] = (await (await person.request("/api/questions")).json())
      .questions;
    await person.request("/api/questions/answer", {
      method: "POST",
      body: JSON.stringify({
        id: question.id,
        answer: {
          kcal: 600,
          protein_g: 35,
          carbs_g: 60,
          fat_g: 20,
          source: "Example label",
        },
      }),
    });
    return database
      .prepare("SELECT id FROM order_meals WHERE user_id = ? AND order_id = ?")
      .get(person.user.id, order.id) as { id: number };
  };
  const eat = (person: typeof admin, mealId: number, revision: number) =>
    person.request("/api/meals/eat", {
      method: "POST",
      body: JSON.stringify({
        meal_id: mealId,
        revision,
        action: "ate_three_quarters",
        mutation_id: "example-mutation",
      }),
    });
  const onHand = async (person: typeof admin) =>
    (await (await person.request("/api/meals/on-hand")).json()).meals as {
      id: number;
      quantity: number;
      revision: number;
    }[];
  const actionCount = (userId?: number) =>
    (
      database
        .prepare(
          `SELECT count(*) AS count FROM meal_actions WHERE ${userId === undefined ? "1" : "user_id = ?"}`,
        )
        .get(...(userId === undefined ? [] : [userId])) as { count: number }
    ).count;
  const remove = (person: typeof admin, id: number) =>
    person.request(`/api/intake/${id}`, { method: "DELETE" });

  const meal = await makeMeal(admin, 1);
  const memberMeal = await makeMeal(member, 1);
  const eaten = await (await eat(admin, meal.id, 1)).json();
  const memberEaten = await (await eat(member, memberMeal.id, 1)).json();
  assert.deepEqual(await onHand(admin), []);

  const ordinary = await admin.request("/api/intake", {
    method: "POST",
    body: JSON.stringify({
      client_id: "ordinary",
      name: "Example snack",
      kcal: 80,
    }),
  });
  assert.equal(ordinary.status, 201);
  const before = database.prepare("SELECT * FROM order_meals").all();
  assert.equal(
    (await remove(admin, (await ordinary.json()).entry.id)).status,
    200,
  );
  assert.deepEqual(database.prepare("SELECT * FROM order_meals").all(), before);
  assert.equal(actionCount(), 2);

  assert.equal((await remove(admin, eaten.entry.id)).status, 200);
  const returned = await onHand(admin);
  assert.deepEqual(
    returned.map(({ id, quantity }) => ({ id, quantity })),
    [{ id: meal.id, quantity: 1 }],
  );
  assert.equal(actionCount(admin.user.id), 0);
  assert.deepEqual(
    (await onHand(member)).length,
    0,
    "another person's meal stays eaten",
  );
  assert.equal(memberEaten.meal.quantity, 0);

  const replay = await eat(admin, meal.id, 1);
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { error: { code: "stale_revision" } });
  assert.equal((await onHand(admin))[0]?.quantity, 1);

  const fresh = await admin.request("/api/meals/eat", {
    method: "POST",
    body: JSON.stringify({
      meal_id: meal.id,
      revision: returned[0]?.revision,
      action: "ate",
      mutation_id: "fresh-mutation",
    }),
  });
  assert.equal(fresh.status, 200);
  assert.deepEqual(await onHand(admin), []);
});
