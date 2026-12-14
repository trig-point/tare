import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { test } from "./support/hang-ceiling.ts";
import {
  day,
  lunchCart,
  memberLunch,
  withIntents,
} from "./support/plan-orders.ts";

interface CheckedDay {
  day: string;
  totals: { kcal: number; protein_g: number } | null;
  lunch_estimated: boolean;
}

function seedItem(
  database: Database,
  userId: number,
  kcal: number | null,
  protein: number | null,
) {
  const stamp = "2026-01-01T00:00:00.000Z";
  const restaurant = database
    .prepare(
      "INSERT INTO restaurants (user_id, source, source_id, name) VALUES (?, 'example', ?, 'Example Grill') RETURNING id",
    )
    .pluck()
    .get(userId, `r${userId}-${kcal}`);
  const item = database
    .prepare(
      "INSERT INTO restaurant_items (user_id, restaurant_id, source_id, name, first_seen, last_seen) VALUES (?, ?, 'i1', 'Chicken bowl', ?, ?) RETURNING id",
    )
    .pluck()
    .get(userId, restaurant, stamp, stamp) as number;
  database
    .prepare(
      "INSERT INTO restaurant_item_variants (user_id, item_id, variant, kcal, protein_g, provenance, nutrition_updated_at) VALUES (?, ?, '', ?, ?, ?, ?)",
    )
    .run(
      userId,
      item,
      kcal,
      protein,
      kcal === null ? null : "published",
      kcal === null ? null : stamp,
    );
  return { restaurant_item_id: item, restaurant_variant: "" };
}

test("a lunch is credited by its restaurant item's known nutrition, else by the slot share", async (context) => {
  const setup = await withIntents(context);
  const { database, admin, member, agent, memberAgent, lunchId } = setup;
  const memberId = await memberLunch(setup);
  // The default template has no lunch slot; the check counts the slot named "lunch".
  database.exec("UPDATE template_slots SET name = 'Lunch' WHERE position = 1");
  setup.setNow("2026-01-05T10:30:00.000Z");
  const lunchDay = async (ask = agent) => {
    const checked = ((await ask("check_week", {})).days as CheckedDay[]).find(
      (candidate) => candidate.day === day,
    ) as CheckedDay;
    return [checked.totals, checked.lunch_estimated];
  };
  const credited = [{ kcal: 600, protein_g: 50 }, false];
  const report = (item: Record<string, unknown>) =>
    agent("report_order_cart", {
      intent_id: lunchId,
      ...lunchCart(item),
    });
  const share = await lunchDay();
  assert.equal(share[1], true);
  assert.notDeepEqual(share, credited);

  await report(seedItem(database, admin.user.id, 600, 50));
  assert.deepEqual(await lunchDay(), credited);
  // The other person's check does not see it.
  assert.deepEqual(await lunchDay(memberAgent), share);

  database
    .prepare("UPDATE plan_order_intents SET state = 'placed' WHERE id = ?")
    .run(lunchId);
  assert.deepEqual(await lunchDay(), credited);
  database
    .prepare(
      "UPDATE plan_order_intents SET state = 'cancelled', cancelled_at = '2026-01-05T10:35:00.000Z' WHERE id = ?",
    )
    .run(lunchId);
  assert.deepEqual(await lunchDay(), share);

  // Protein unknown: the item cannot stand in for the share.
  await memberAgent("report_order_cart", {
    intent_id: memberId,
    ...lunchCart(seedItem(database, member.user.id, 700, null)),
  });
  assert.deepEqual(await lunchDay(memberAgent), share);
});
