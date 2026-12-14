import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  lunchCart,
  type Requester,
  withIntents,
} from "./support/plan-orders.ts";

const lunchOpensAt = "2026-01-05T10:30:00.000Z";

const openQuestions = (database: Database, intentId: number) =>
  database
    .prepare(
      "SELECT id, kind, prompt, answer_schema FROM questions WHERE subject_ref = ? AND status = 'open' ORDER BY id",
    )
    .all(String(intentId)) as {
    id: number;
    kind: string;
    prompt: string;
    answer_schema: string;
  }[];

const intentState = (database: Database, intentId: number) =>
  (
    database
      .prepare("SELECT state FROM plan_order_intents WHERE id = ?")
      .get(intentId) as { state: string }
  ).state;

const answer = (person: Requester, id: number, action: string) =>
  call(person, "POST", "/api/questions/answer", { id, answer: { action } });

test("a lunch cart that needs confirmation raises one question, and Yes within limits makes it claimable", async (context) => {
  const { database, setNow, agent, admin, lunchId } =
    await withIntents(context);
  setNow(lunchOpensAt);
  const reported = await agent("report_order_cart", {
    intent_id: lunchId,
    ...lunchCart(),
  });
  assert.equal(reported.reason, "needs_confirmation");

  const [question, ...others] = openQuestions(database, lunchId);
  assert.equal(question?.kind, "confirm_order");
  assert.deepEqual(others, []);

  const yes = await answer(admin, question.id, "yes");
  assert.equal(yes.status, 200);
  assert.equal(intentState(database, lunchId), "claimable");
});
