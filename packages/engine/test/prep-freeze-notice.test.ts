import assert from "node:assert/strict";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { json } from "./support/pantry-fake.ts";
import { planDay } from "./support/plan-day.ts";
import { lunchAndDinner, setup } from "./support/prep-batch.ts";
import { afterLunch, sweepSetup } from "./support/prep-sweep.ts";

const [thursday, friday] = ["2026-01-08", "2026-01-09"];
const frozen = { action: "frozen" };
const afterSpoilBy = "2026-01-09T13:00:00.000Z";

/** A Tuesday lunch container that spoils Thursday, with every later lunch through Thursday taken. */
async function stuck(context: Parameters<typeof setup>[0]) {
  const users = await setup(context);
  const sweep = sweepSetup(users, afterLunch);
  users.setNow(afterLunch);
  const owner = users.admin;
  const lunch = sweep.plant(owner, { day: "2026-01-06", spoilBy: thursday });
  const holder = sweep.occupy(owner, thursday, 0);
  return { users, sweep, owner, lunch, holder };
}

const containerRow = (
  users: Awaited<ReturnType<typeof setup>>,
  containerId: number,
) =>
  users.database
    .prepare("SELECT state, spoil_by FROM prep_containers WHERE id = ?")
    .get(containerId) as { state: string; spoil_by: string | null };

/** Where the container sits and what became of its item. */
const placement = (
  users: Awaited<ReturnType<typeof setup>>,
  containerId: number,
) =>
  users.database
    .prepare(
      "SELECT container.state AS container, container.planned_item_id AS link, item.state AS item FROM prep_containers container LEFT JOIN planned_items item ON item.id = container.planned_item_id WHERE container.id = ?",
    )
    .get(containerId) as {
    container: string;
    link: number | null;
    item: string | null;
  };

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
  assert.equal(notice.prompt, "Freeze Example batch 1 1? It spoils Thursday.");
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

test("Frozen on a container placed after the notice opened is superseded and leaves the placement", async (context) => {
  const { users, sweep, owner, lunch, holder } = await stuck(context);
  await sweep.run();
  const [notice] = sweep.notices(owner);
  assert.ok(notice);
  users.database.prepare("DELETE FROM planned_items WHERE id = ?").run(holder);
  const revision = users.database
    .prepare("SELECT revision FROM prep_containers WHERE id = ?")
    .pluck()
    .get(lunch.containerId);
  const moved = await json(owner, "/api/prep/containers/move", {
    mutation_id: crypto.randomUUID(),
    container_id: lunch.containerId,
    revision,
    day: thursday,
    position: 0,
  });
  assert.equal(moved.status, 200);
  const placed = placement(users, lunch.containerId);

  const result = await answer(owner, notice.id);
  assert.deepEqual(
    [result.status, result.body.error?.code],
    [409, "order_superseded"],
  );
  assert.deepEqual(placement(users, lunch.containerId), placed);
  assert.equal(placed.container, "fridge");
  assert.equal(placed.item, "planned");
});

test("a sweep after the spoil-by day closes the notice", async (context) => {
  const { users, sweep, owner } = await stuck(context);
  await sweep.run();
  sweep.at(afterSpoilBy);
  users.setNow(afterSpoilBy);
  await sweep.run();
  assert.equal(sweep.notices(owner)[0]?.status, "answered");
});

test("Frozen on a container past its spoil-by day is superseded", async (context) => {
  const { users, sweep, owner, lunch } = await stuck(context);
  await sweep.run();
  const [notice] = sweep.notices(owner);
  assert.ok(notice);
  users.setNow(afterSpoilBy);

  const result = await answer(owner, notice.id);
  assert.deepEqual(
    [result.status, result.body.error?.code],
    [409, "order_superseded"],
  );
  assert.equal(containerRow(users, lunch.containerId).state, "fridge");
});

test("an agent credential cannot answer Frozen and the container stays in the fridge", async (context) => {
  const users = await setup(context, "access");
  const sweep = sweepSetup(users, afterLunch);
  const owner = users.admin;
  const lunch = sweep.plant(owner, { day: "2026-01-06", spoilBy: thursday });
  sweep.occupy(owner, thursday, 0);
  await sweep.run();
  const [notice] = sweep.notices(owner);
  assert.ok(notice);
  insertAgentToken(users.database, {
    client_id: "example-freeze-agent",
    user_id: owner.user.id,
    name: "Example",
    created_at: auth.issuedAt.toISOString(),
  });
  const headers = auth.assertionHeader(
    await auth.signAccessToken({
      sub: "",
      common_name: "example-freeze-agent",
    }),
  );

  await auth.rejection(
    await users.app.request("/api/questions/answer", {
      method: "POST",
      headers,
      body: JSON.stringify({ id: notice.id, answer: frozen }),
    }),
    403,
    "person_only",
  );
  assert.equal(containerRow(users, lunch.containerId).state, "fridge");
  assert.equal(sweep.notices(owner)[0]?.status, "open");
});
