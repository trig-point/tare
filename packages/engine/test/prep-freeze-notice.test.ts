import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { lunchAndDinner, setup } from "./support/prep-batch.ts";
import { afterLunch, sweepSetup } from "./support/prep-sweep.ts";

const [thursday, friday] = ["2026-01-08", "2026-01-09"];
const frozen = { action: "frozen" };

/** A Tuesday lunch container that spoils Thursday, with every later lunch through Thursday taken. */
async function stuck(context: Parameters<typeof setup>[0]) {
  const users = await setup(context);
  const sweep = sweepSetup(users, afterLunch);
  const owner = users.admin;
  const lunch = sweep.plant(owner, { day: "2026-01-06", spoilBy: thursday });
  sweep.occupy(owner, thursday, 0);
  return { users, sweep, owner, lunch };
}

const containerRow = (
  users: Awaited<ReturnType<typeof setup>>,
  containerId: number,
) =>
  users.database
    .prepare("SELECT state, spoil_by FROM prep_containers WHERE id = ?")
    .get(containerId) as { state: string; spoil_by: string | null };

const answer = (
  person: Awaited<ReturnType<typeof setup>>["admin"],
  id: number,
  value: object = frozen,
) => json(person, "/api/questions/answer", { id, answer: value });

test("a container with no slot before it spoils gets one notice that names it", async (context) => {
  const { users, sweep, owner, lunch } = await stuck(context);

  await sweep.run();
  const [notice, ...rest] = sweep.notices(owner);
  assert.ok(notice);
  assert.equal(rest.length, 0);
  assert.equal(notice.status, "open");
  assert.equal(notice.subject_ref, String(lunch.containerId));
  assert.match(notice.prompt, /^Freeze .+\? It spoils Thursday\.$/);
  assert.equal(containerRow(users, lunch.containerId).state, "fridge");
});

test("a job retry returns the open notice", async (context) => {
  const { sweep, owner } = await stuck(context);

  await sweep.run();
  const first = sweep.notices(owner);
  assert.equal(first.length, 1);
  await sweep.run();
  assert.deepEqual(sweep.notices(owner), first);
});

test("answering Frozen freezes the container and clears its spoil-by", async (context) => {
  const { users, sweep, owner, lunch } = await stuck(context);
  await sweep.run();
  const [notice] = sweep.notices(owner);
  assert.ok(notice);

  const result = await answer(owner, notice.id);
  assert.equal(result.status, 200);
  assert.deepEqual(containerRow(users, lunch.containerId), {
    state: "frozen",
    spoil_by: null,
  });
  assert.equal(sweep.notices(owner)[0]?.status, "answered");
});

test("a notice closes once the container is placed, and a late Frozen is refused", async (context) => {
  const { users, sweep, owner, lunch } = await stuck(context);
  await sweep.run();
  const [notice] = sweep.notices(owner);
  assert.ok(notice);

  // Friday's lunch is now free and the spoil-by moves out, so the next pass places it.
  sweep.dinners(owner, [thursday, friday]);
  users.database
    .prepare("UPDATE prep_containers SET spoil_by = ? WHERE id = ?")
    .run(friday, lunch.containerId);
  await sweep.run();
  assert.equal(sweep.notices(owner)[0]?.status, "answered");

  const late = await answer(owner, notice.id);
  assert.equal(late.status, 409);
});

test("Frozen on a container that left the fridge is superseded", async (context) => {
  const { users, sweep, owner, lunch } = await stuck(context);
  await sweep.run();
  const [notice] = sweep.notices(owner);
  assert.ok(notice);
  users.database
    .prepare(
      "UPDATE prep_containers SET state = 'frozen', spoil_by = NULL, planned_item_id = NULL WHERE id = ?",
    )
    .run(lunch.containerId);

  const result = await answer(owner, notice.id);
  assert.deepEqual(
    [result.status, result.body.error.code],
    [409, "order_superseded"],
  );
});

test("an expired container that was never frozen gets no notice", async (context) => {
  const users = await setup(context);
  const sweep = sweepSetup(users, afterLunch);
  sweep.plant(users.admin, { day: "2026-01-04", spoilBy: "2026-01-05" });

  await sweep.run();
  assert.deepEqual(sweep.notices(users.admin), []);
});

test("two people get their own notices and cannot answer each other's", async (context) => {
  const { users, sweep, owner, lunch } = await stuck(context);
  await planDay(users.database, users.member, "UTC", lunchAndDinner);
  const theirs = sweep.plant(users.member, {
    day: "2026-01-06",
    spoilBy: thursday,
  });
  sweep.occupy(users.member, thursday, 0);

  await sweep.run();
  const [mine] = sweep.notices(owner);
  const [other] = sweep.notices(users.member);
  assert.ok(mine && other);
  assert.equal(mine.subject_ref, String(lunch.containerId));
  assert.equal(other.subject_ref, String(theirs.containerId));

  const crossed = await answer(users.member, mine.id);
  assert.equal(crossed.status, 404);
  assert.equal(containerRow(users, lunch.containerId).state, "fridge");
  assert.equal((await answer(users.member, other.id)).status, 200);
  assert.equal(containerRow(users, theirs.containerId).state, "frozen");
  assert.equal(containerRow(users, lunch.containerId).state, "fridge");
});
