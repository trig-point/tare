import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { seedFridge, setup } from "./support/prep-batch.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "./support/submit-week.ts";

const view = (person: Parameters<typeof call>[0], start?: string) =>
  call(person, "GET", `/api/plan/week-view${start ? `/${start}` : ""}`);

test("a failing Thursday returns its totals and reason, and a person with no week is told so", async (context) => {
  const { admin, member } = await passingWeek(context);
  const unfree = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-08",
    free: false,
    revision: await weekRevision(admin),
  });
  assert.equal(unfree.status, 200);
  const { status, body } = await view(admin);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.status, "open_week");
  const thursday = body.check.data.days.find(
    (day: { day: string }) => day.day === "2026-01-08",
  );
  assert.deepEqual(
    [thursday.status, thursday.totals, thursday.reasons],
    ["fail", { kcal: 0, protein_g: 0 }, ["protein_short", "empty_slot"]],
  );
  assert.equal(body.check.data.pass, false);
  const monday = body.day_plans.find(
    (entry: { day: string }) => entry.day === "2026-01-05",
  );
  assert.deepEqual(
    monday.plan.planned_items.map(
      (item: { position: number; servings: number }) => [
        item.position,
        item.servings,
      ],
    ),
    [
      [0, 2],
      [1, 2],
    ],
  );
  assert.equal(body.approval.question, null);
  assert.equal((await view(member)).body.status, "no_open_week");
});

test("a submitted week returns its open approval question", async (context) => {
  const { admin } = await passingWeek(context);
  const submitted = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(submitted.body.submitted, true);
  const { body } = await view(admin, weekStart);
  assert.equal(body.approval.state, "submitted");
  assert.equal(body.approval.question.id, submitted.body.question_id);
});

test("batches read in household measures, containers carry spoil-by and intents carry payer and state", async (context) => {
  const { admin, member, database, batch } = await setup(context);
  const planned = await batch();
  assert.equal(planned.status, 201);
  seedFridge(database, planned.body.batch.container_ids[0], "2026-01-07");
  const payer = {
    name: "Work",
    daily_cents: 2500,
    weekdays: ["monday"],
    windows: [{ start: "10:00", end: "11:30" }],
    delivery: "work",
    channels: ["groceries"],
  };
  assert.equal(
    (await call(admin, "POST", "/api/plan/settings", { payers: [payer] }))
      .status,
    200,
  );
  const added = await call(admin, "POST", "/api/plan/orders", {
    day: "2026-01-05",
    revision: await weekRevision(admin),
    purpose: "groceries",
    payer: "Work",
    window: { start: "10:00", end: "11:30" },
    lines: [
      { name: "Rice", quantity: "1", estimate_cents: 900, freshness: "staple" },
    ],
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const { body } = await view(admin);
  const [first] = body.batches;
  assert.deepEqual(
    first.inputs.map((input: { amount: string }) => input.amount),
    ["900 g", "1 1/4 cup dry"],
  );
  // The fridge container keeps its stored day; the rest count from the prep day.
  assert.deepEqual(
    first.containers.map((container: { state: string; spoil_by: string }) => [
      container.state,
      container.spoil_by,
    ]),
    [
      ["fridge", "2026-01-07"],
      ["planned_prep", "2026-01-08"],
      ["planned_prep", "2026-01-08"],
      ["planned_prep", "2026-01-08"],
    ],
  );
  assert.deepEqual(
    body.order_intents.map((intent: { payer: string; state: string }) => [
      intent.payer,
      intent.state,
    ]),
    [["Work", "unapproved"]],
  );
  // Another person sees neither the week nor its batches.
  assert.equal((await view(member)).body.status, "no_open_week");
  assert.equal((await view(member, "2026-01-04")).status, 404);
});

test("the open weeks list is the person's own", async (context) => {
  const { admin, member } = await passingWeek(context);
  const own = await call(admin, "GET", "/api/plan/open-weeks");
  assert.deepEqual(own.body, {
    weeks: [{ start_day: weekStart, state: "draft" }],
  });
  assert.deepEqual((await call(member, "GET", "/api/plan/open-weeks")).body, {
    weeks: [],
  });
});
