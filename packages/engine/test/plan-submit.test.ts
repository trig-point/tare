import assert from "node:assert/strict";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  call,
  passingWeek,
  submit,
  weekRevision,
  weekStart,
} from "./support/submit-week.ts";
import {
  answer,
  approveAnswer,
  questionRow,
  weekRow,
} from "./support/week-approval.ts";

test("a passing submit raises one approve_week question that Approve answers", async (context) => {
  const { admin, database } = await passingWeek(context);
  const revision = await weekRevision(admin);
  const submitted = await submit(admin, revision, weekStart);
  assert.equal(submitted.status, 200);
  assert.equal(submitted.body.submitted, true);
  const week = database
    .prepare(
      "SELECT id, state, revision, submitted_revision, submitted_protein_floor_g, submitted_kcal_ceiling FROM plan_weeks WHERE start_day = ?",
    )
    .get(weekStart) as Record<string, number | string>;
  assert.deepEqual(
    [
      week.state,
      week.revision,
      week.submitted_revision,
      week.submitted_protein_floor_g,
      week.submitted_kcal_ceiling,
    ],
    ["submitted", revision, revision, 150, 2100],
  );
  const questions = database
    .prepare(
      "SELECT id, subject_ref, answer_schema, status FROM questions WHERE kind = 'approve_week'",
    )
    .all() as {
    id: number;
    subject_ref: string;
    answer_schema: string;
    status: string;
  }[];
  assert.equal(questions.length, 1);
  const [question] = questions as [(typeof questions)[number]];
  assert.deepEqual(
    [question.subject_ref, question.status, submitted.body.question_id],
    [String(week.id), "open", question.id],
  );
  assert.deepEqual(JSON.parse(question.answer_schema).revision, revision);
  const approved = await answer(admin, question.id, approveAnswer());
  assert.equal(approved.status, 200);
  assert.equal(weekRow(database, Number(week.id)).state, "approved");
  assert.equal(
    (await call(admin, "GET", `/api/plan/weeks/${weekStart}`)).body.week.state,
    "approved",
  );
});

type Database = Awaited<ReturnType<typeof passingWeek>>["database"];
const snapshot = (database: Database) => ({
  weeks: database.prepare("SELECT * FROM plan_weeks ORDER BY id").all(),
  questions: database
    .prepare(
      "SELECT id, status, answer FROM questions WHERE kind = 'approve_week' ORDER BY id",
    )
    .all(),
});
const failure = (status: number, code: string) => [status, { error: { code } }];
const refusal = async (response: ReturnType<typeof submit>) => {
  const { status, body } = await response;
  return [status, body];
};
const sparePayer = {
  name: "Home",
  daily_cents: null,
  weekdays: ["friday"],
  windows: [{ start: "08:00", end: "20:00" }],
  delivery: "home",
  channels: ["groceries"],
};
const freshFish = (revision: number) => ({
  day: "2026-01-09",
  revision,
  purpose: "groceries",
  payer: "Home",
  window: { start: "08:00", end: "20:00" },
  lines: [
    {
      name: "Fish",
      quantity: "1",
      estimate_cents: 900,
      freshness: "fresh",
      keep_days: 1,
    },
  ],
});

test("a failing week changes nothing, whether only nutrition or only an order fails", async (context) => {
  const { admin, database } = await passingWeek(context);
  const before = snapshot(database);
  const emptyDay = await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-06",
    free: false,
    revision: await weekRevision(admin),
  });
  assert.equal(emptyDay.status, 200);
  const nutritionOnly = snapshot(database);
  const nutrition = await submit(admin, await weekRevision(admin), weekStart);
  assert.deepEqual(
    [nutrition.status, nutrition.body.submitted, nutrition.body.orders],
    [200, false, []],
  );
  assert.equal(nutrition.body.question_id, undefined);
  assert.deepEqual(snapshot(database), nutritionOnly);
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-06",
    free: true,
    revision: await weekRevision(admin),
  });
  await call(admin, "POST", "/api/plan/settings", { payers: [sparePayer] });
  const fish = await call(
    admin,
    "POST",
    "/api/plan/orders",
    freshFish(await weekRevision(admin)),
  );
  assert.equal(fish.status, 201);
  const orderOnly = snapshot(database);
  assert.notDeepEqual(orderOnly, before);
  const order = await submit(admin, await weekRevision(admin), weekStart);
  assert.deepEqual(
    [order.status, order.body.submitted, order.body.orders.length],
    [200, false, 1],
  );
  assert.deepEqual(snapshot(database), orderOnly);
});

test("an unknown, stale, submitted, approved or ended week is refused and its question stays", async (context) => {
  const { admin, database, setNow } = await passingWeek(context);
  const revision = await weekRevision(admin);
  assert.deepEqual(
    await refusal(submit(admin, revision, "2026-02-01")),
    failure(404, "not_found"),
  );
  const stale = snapshot(database);
  assert.deepEqual(
    await refusal(submit(admin, revision + 1, weekStart)),
    failure(409, "stale_revision"),
  );
  assert.deepEqual(snapshot(database), stale);
  // Without week_start the next week is the default.
  const first = await submit(admin, revision);
  assert.deepEqual([first.status, first.body.submitted], [200, true]);
  const open = snapshot(database);
  assert.deepEqual(
    await refusal(submit(admin, revision + 1, weekStart)),
    failure(409, "week_already_submitted"),
  );
  assert.deepEqual(snapshot(database), open);
  assert.equal(
    (await answer(admin, first.body.question_id, approveAnswer())).status,
    200,
  );
  const approved = snapshot(database);
  assert.deepEqual(
    await refusal(submit(admin, revision + 1, weekStart)),
    failure(409, "week_already_approved"),
  );
  assert.deepEqual(snapshot(database), approved);
  setNow("2026-01-12T12:00:00.000Z");
  assert.deepEqual(
    await refusal(submit(admin, revision, weekStart)),
    failure(409, "week_closed"),
  );
});

test("a fractional limit is stored and the check runs inside the write", async (context) => {
  const { admin, database } = await passingWeek(context);
  await call(admin, "POST", "/api/plan/settings", {
    protein_floor_g: 150.5,
    kcal_ceiling: 2100.5,
  });
  const inside: boolean[] = [];
  const prepare = database.prepare.bind(database);
  context.mock.method(database, "prepare", (statement: string) => {
    if (statement.includes("FROM planned_items"))
      inside.push(database.inTransaction);
    return prepare(statement);
  });
  const fractional = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(fractional.body.submitted, true);
  assert.ok(inside.length > 0);
  assert.deepEqual([...new Set(inside)], [true]);
  const stored = () =>
    database
      .prepare(
        "SELECT submitted_protein_floor_g AS protein_floor_g, submitted_kcal_ceiling AS kcal_ceiling FROM plan_weeks",
      )
      .get();
  assert.deepEqual(stored(), { protein_floor_g: 150.5, kcal_ceiling: 2100.5 });
  // A resubmit replaces the question still open from the first submit.
  database.prepare("UPDATE plan_weeks SET state = 'draft'").run();
  const again = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(again.body.submitted, true);
  assert.deepEqual(questionRow(database, fractional.body.question_id), {
    status: "answered",
    answer: null,
  });
  assert.deepEqual(
    database
      .prepare(
        "SELECT id FROM questions WHERE kind = 'approve_week' AND status = 'open'",
      )
      .pluck()
      .all(),
    [again.body.question_id],
  );
});

test("unset limits follow a target a newer body scan refreshes before the write", async (context) => {
  const { admin, database } = await passingWeek(context);
  await call(admin, "POST", "/api/plan/settings", {
    protein_floor_g: null,
    kcal_ceiling: null,
  });
  await call(admin, "POST", "/api/body-scans", {
    day: "2026-01-01",
    method: "dexa",
    total_mass_kg: 80,
    body_fat_pct: 20,
    fat_mass_kg: 16,
    lean_mass_kg: 60,
    bone_mineral_kg: 3,
  });
  // Dropping the refreshed row leaves the stored target older than the scan.
  database.prepare("DELETE FROM target_results WHERE id > 1").run();
  const submitted = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(submitted.body.submitted, true);
  const stored = database
    .prepare(
      "SELECT submitted_protein_floor_g AS protein_floor_g, submitted_kcal_ceiling AS kcal_ceiling FROM plan_weeks",
    )
    .get();
  const checked = await call(admin, "GET", `/api/plan/week-check/${weekStart}`);
  assert.deepEqual(stored, checked.body.limits);
  assert.notDeepEqual(stored, { protein_floor_g: 120, kcal_ceiling: 2000 });
});

test("a missing limit refuses the submit before any write", async (context) => {
  const { admin, database } = await passingWeek(context);
  await call(admin, "POST", "/api/plan/settings", {
    protein_floor_g: null,
    kcal_ceiling: null,
  });
  database.exec("DELETE FROM target_results; DELETE FROM weights");
  const before = snapshot(database);
  assert.deepEqual(
    await refusal(submit(admin, await weekRevision(admin), weekStart)),
    failure(409, "limits_unavailable"),
  );
  assert.deepEqual(snapshot(database), before);
});

test("Change, revise and resubmit keeps the note readable, clears it on resubmit, and the new question approves", async (context) => {
  const { admin, database } = await passingWeek(context);
  const read = async () =>
    (await call(admin, "GET", `/api/plan/weeks/${weekStart}`)).body.week;
  const first = await submit(admin, await weekRevision(admin), weekStart);
  const note = "Swap Tuesday dinner";
  assert.equal(
    (await answer(admin, first.body.question_id, { action: "change", note }))
      .status,
    200,
  );
  const changed = await read();
  assert.deepEqual(
    [changed.state, changed.change_note],
    ["changes_requested", note],
  );
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-04",
    free: true,
    revision: changed.revision,
  });
  assert.equal((await read()).change_note, note);
  const second = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(second.body.submitted, true);
  assert.notEqual(second.body.question_id, first.body.question_id);
  const resubmitted = await read();
  assert.deepEqual(
    [resubmitted.state, resubmitted.change_note],
    ["submitted", null],
  );
  assert.equal(
    (await answer(admin, second.body.question_id, approveAnswer())).status,
    200,
  );
  const approved = await read();
  assert.deepEqual([approved.state, approved.change_note], ["approved", null]);
  assert.deepEqual(
    database
      .prepare("SELECT status FROM questions WHERE kind = 'approve_week'")
      .pluck()
      .all(),
    ["answered", "answered"],
  );
});

test("an agent order write returns a submitted week to draft and replaces its question", async (context) => {
  const { admin, database, app } = await passingWeek(context, "access");
  await call(admin, "POST", "/api/plan/settings", { payers: [sparePayer] });
  await call(admin, "POST", "/api/agent-tokens", {
    client_id: "example-submit-agent",
    user_id: admin.user.id,
    name: "Example agent",
  });
  const headers = auth.assertionHeader(
    await auth.signAccessToken({
      sub: "",
      common_name: "example-submit-agent",
    }),
  );
  const submitted = await submit(admin, await weekRevision(admin), weekStart);
  assert.equal(submitted.body.submitted, true);
  const added = await app.request("/api/plan/orders", {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...freshFish(await weekRevision(admin)),
      lines: [
        {
          name: "Rice",
          quantity: "1",
          estimate_cents: 500,
          freshness: "staple",
        },
      ],
    }),
  });
  assert.equal(added.status, 201);
  const week = database.prepare("SELECT id, state FROM plan_weeks").get() as {
    id: number;
    state: string;
  };
  assert.equal(week.state, "draft");
  assert.deepEqual(questionRow(database, submitted.body.question_id), {
    status: "answered",
    answer: null,
  });
  assert.equal(weekRow(database, week.id).state, "draft");
});

test("submit_week answers through MCP for both outcomes", async (context) => {
  const { admin, app } = await passingWeek(context, "access");
  await call(admin, "POST", "/api/agent-tokens", {
    client_id: "example-submit-mcp",
    user_id: admin.user.id,
    name: "Example agent",
  });
  const headers: Record<string, string> = {
    ...auth.assertionHeader(
      await auth.signAccessToken({
        sub: "",
        common_name: "example-submit-mcp",
      }),
    ),
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  const rpc = async (method: string, params: unknown) => {
    const response = await app.request("/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    const session = response.headers.get("mcp-session-id");
    if (session) headers["mcp-session-id"] = session;
    return JSON.parse((await response.text()).split("data: ").at(-1) ?? "")
      .result;
  };
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "example", version: "1.0.0" },
  });
  const tools = (await rpc("tools/list", {})).tools as {
    name: string;
    outputSchema: { properties: Record<string, unknown> };
  }[];
  const properties = tools.find((tool) => tool.name === "submit_week")
    ?.outputSchema.properties;
  assert.ok(properties);
  for (const key of ["submitted", "question_id", "pass", "limits", "days"])
    assert.ok(key in properties, key);
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-06",
    free: false,
    revision: await weekRevision(admin),
  });
  const refused = await rpc("tools/call", {
    name: "submit_week",
    arguments: { revision: await weekRevision(admin) },
  });
  assert.deepEqual(
    [refused.isError, refused.structuredContent.submitted],
    [undefined, false],
  );
  await call(admin, "POST", "/api/plan/weeks/day", {
    day: "2026-01-06",
    free: true,
    revision: await weekRevision(admin),
  });
  const accepted = await rpc("tools/call", {
    name: "submit_week",
    arguments: { week_start: weekStart, revision: await weekRevision(admin) },
  });
  assert.deepEqual(
    [
      accepted.structuredContent.submitted,
      accepted.structuredContent.week_state,
    ],
    [true, "submitted"],
  );
  assert.equal(typeof accepted.structuredContent.question_id, "number");
});

test("another person's week is not found and their questions stay empty", async (context) => {
  const { admin, member, database } = await passingWeek(context);
  const before = snapshot(database);
  assert.deepEqual(
    await refusal(submit(member, await weekRevision(admin), weekStart)),
    failure(404, "not_found"),
  );
  assert.deepEqual(snapshot(database), before);
  assert.equal((await submit(admin, await weekRevision(admin))).status, 200);
  assert.equal(
    database
      .prepare("SELECT count(*) FROM questions WHERE user_id = ?")
      .pluck()
      .get(member.user.id),
    0,
  );
});
