import assert from "node:assert/strict";
import { createMealButtons } from "../src/home-assistant/meal-buttons.ts";
import { listDayPlannedItems } from "../src/plan/items.ts";
import { test } from "./support/hang-ceiling.ts";
import { planDay } from "./support/plan-day.ts";
import { disabledStock } from "./support/stock.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "./support/submit-week.ts";

test("food proposals count for approval and only bought food joins the day", async (context) => {
  const { database, admin, member, plate, setNow } = await passingWeek(context);
  const day = "2026-01-05";
  const instant = new Date(`${day}T12:00:00.000Z`);
  setNow(instant.toISOString());
  const post = (path: string, input: object) =>
    call(admin, "POST", `/api/plan/${path}`, input);
  const read = (path = "") => call(admin, "GET", `/api/plan${path}`);
  const bought = (undo = false, input: object = {}) =>
    post(`food/bought${undo ? "/undo" : ""}`, {
      week_start: weekStart,
      food_id: plate.food_id,
      ...input,
    });
  assert.deepEqual(
    await post("slot", {
      position: 1,
      food_id: plate.food_id,
      day,
      week_revision: 1,
    }),
    {
      status: 400,
      body: { error: { code: "needs_buying_required" } },
    },
  );
  const initial = (await read()).body.planned_items;
  const [breakfast, dinner] = initial;
  const edit = {
    ...plate,
    position: 1,
    item_id: dinner.id,
    revision: dinner.revision,
  };
  assert.deepEqual(await post("slot", { ...edit, day, week_revision: 1 }), {
    status: 400,
    body: { error: { code: "needs_buying_required" } },
  });
  const proposed = await post("slot", { ...edit, needs_buying: true });
  assert.equal(proposed.status, 200);
  const { item, week_revision } = proposed.body;
  assert.equal(item.purchase, "to_buy");
  assert.equal((await submit(admin, week_revision)).status, 200);

  const { provider } = createMealButtons({
    database,
    clock: { now: () => instant },
    stock: disabledStock,
    publisher: { subscribe() {}, refreshAll() {} },
  });
  const listed = async (visible: boolean) => {
    const { body } = await read();
    const source = listDayPlannedItems(database, {
      user_id: admin.user.id,
      day,
      template_id: item.template_id,
    });
    const ids = visible ? [breakfast.id, item.id] : [breakfast.id];
    assert.deepEqual(
      body.planned_items.map(({ id }: { id: number }) => id),
      ids,
    );
    assert.deepEqual(
      source.map(({ id }) => id),
      ids,
    );
    assert.equal(
      provider(admin.user, { state: "", events: "" }).entities.some(
        ({ key }) => key === `plan_${item.id}_ate`,
      ),
      visible,
    );
  };
  await listed(false);
  const purchases = async () =>
    (await read(`/week-view/${weekStart}`)).body.food_purchases;
  assert.deepEqual(await purchases(), [
    {
      day,
      food_id: plate.food_id,
      name: "Example plate",
      servings: 2,
      purchase: "to_buy",
    },
  ]);
  assert.equal(
    (
      await call(member, "POST", "/api/plan/food/bought", {
        week_start: weekStart,
        food_id: plate.food_id,
      })
    ).status,
    404,
  );
  await planDay(database, member, "UTC");
  assert.equal(
    (await call(member, "POST", "/api/plan/weeks", { start: weekStart }))
      .status,
    201,
  );
  assert.equal(
    (
      await call(member, "POST", "/api/plan/food/bought", {
        week_start: weekStart,
        food_id: plate.food_id,
      })
    ).body.error.code,
    "food_not_found",
  );

  const act = (action: string) =>
    post("items/action", {
      item_id: item.id,
      revision: item.revision,
      action,
      mutation_id: action,
    });
  for (const action of ["ate", "ate_three_quarters"]) {
    assert.deepEqual(await act(action), {
      status: 409,
      body: { error: { code: "food_not_bought" } },
    });
  }
  assert.equal(
    database.prepare("SELECT count(*) FROM meal_actions").pluck().get(),
    0,
  );
  const revision = await weekRevision(admin);
  assert.equal((await bought()).status, 200);
  assert.equal((await purchases())[0].purchase, "bought");
  await listed(true);
  assert.equal(
    (await read()).body.planned_items[1].revision,
    item.revision + 1,
  );
  assert.equal((await bought()).status, 200);
  assert.equal(
    (await read()).body.planned_items[1].revision,
    item.revision + 1,
  );
  assert.equal((await bought(true)).status, 200);
  await listed(false);
  assert.equal((await bought()).status, 200);
  assert.equal(
    (await read()).body.planned_items[1].revision,
    item.revision + 3,
  );
  assert.equal(await weekRevision(admin), revision);
  assert.equal((await bought(true)).status, 200);
  item.revision += 4;
  assert.equal((await act("skip")).body.item.state, "skipped");
  await listed(false);
  assert.deepEqual(await purchases(), []);
  const { body: view } = await read(`/week-view/${weekStart}`);
  const skipped = view.day_plans
    .find((entry: { day: string }) => entry.day === day)
    .plan.planned_items.find((row: { id: number }) => row.id === item.id);
  assert.deepEqual(
    [skipped.state, skipped.purchase, skipped.proposal],
    ["skipped", "to_buy", false],
  );
  setNow("2026-01-11T12:00:00.000Z");
  assert.deepEqual(await bought(), {
    status: 409,
    body: { error: { code: "week_closed" } },
  });
});
