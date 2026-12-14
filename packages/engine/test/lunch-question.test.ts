import assert from "node:assert/strict";
import { test } from "./support/hang-ceiling.ts";
import { lunchSetup, wednesday } from "./support/lunch-question.ts";

test("one run at window open raises one question and a second run returns it", async (context) => {
  const lunch = await lunchSetup(context);
  lunch.at("2026-01-07T10:00:00.000Z");
  const first = lunch.tick();
  assert.ok(first);
  assert.equal(first.kind, "order_lunch_today");
  assert.equal(first.subject_ref, wednesday);
  const second = lunch.tick();
  assert.equal(second?.id, first.id);
  assert.deepEqual(
    lunch.questions().map(({ id, status }) => [id, status]),
    [[first.id, "open"]],
  );
});
