import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { setup } from "./support/prep-batch.ts";

const refused = (status: number, code: string) => ({
  status,
  body: { error: { code } },
});

test("placing a 4-container batch Monday to Thursday links four containers, and a fifth placement is refused and writes nothing", async (context) => {
  const { admin, database, batch, revision } = await setup(context);
  const planned = await batch();
  assert.equal(planned.status, 201);
  const food_id = planned.body.batch.food_id as number;
  const place = (day: string, position: number) =>
    json(admin, "/api/plan/slot", {
      food_id,
      position,
      day,
      week_revision: revision(),
    });
  const items: number[] = [];
  for (const day of ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]) {
    const placed = await place(day, 0);
    assert.equal(placed.status, 201);
    items.push(placed.body.item.id);
  }
  const links = () =>
    database
      .prepare(
        "SELECT planned_item_id FROM prep_containers WHERE user_id = ? ORDER BY number",
      )
      .pluck()
      .all(admin.user.id);
  assert.deepEqual(links(), items);

  const weekRevision = revision();
  const fifth = await json(admin, "/api/plan/slot", {
    food_id,
    position: 1,
    day: "2026-01-05",
    week_revision: weekRevision,
  });
  assert.deepEqual(fifth, refused(409, "batch_fully_placed"));
  assert.equal(
    database.prepare("SELECT COUNT(*) FROM planned_items").pluck().get(),
    4,
  );
  assert.equal(revision(), weekRevision);
  assert.deepEqual(links(), items);
});
