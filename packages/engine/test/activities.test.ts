import assert from "node:assert/strict";
import { mock } from "node:test";
import type { SelectActivitiesResult } from "../src/queries/select-activities.ts";
import { upsertSourceActivity } from "../src/queries/upsert-source-activity.ts";
import {
  activityBodyLimit,
  setCap,
  widestSession,
  widestSet,
} from "../src/signals/activities.ts";
import { countUnknownKinds } from "../src/signals/activity-kinds.ts";
import { mergeWorkouts } from "../src/signals/merged-workouts.ts";
import { cookie, fixture, requestedWith } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

const day = "2026-03-02";
const at = (time: string) => `${day}T${time}:00.000Z`;
const strengthSet = {
  exercise: "Goblet squat",
  reps: 8,
  load: 50,
  load_unit: "lb",
  rir_low: 3,
  rir_high: 4,
};

test("sets, timing, cap, replay, replacement and owner isolation over HTTP", async (context) => {
  const { admin, member, database } = await twoUsers(context, "fallback");
  const send = async (path: string, body?: unknown, method = "POST") => {
    const response = await admin.request(path, {
      method: body === undefined ? "GET" : method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const rows = (table: string) =>
    database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const timed = {
    started_at: at("18:00"),
    duration_minutes: 60,
    kind: "strength",
    client_id: "example-strength",
    sets: [{ ...strengthSet, set_type: "warmup" }, strengthSet, strengthSet],
  };
  const logged = await send("/api/activities", timed);
  assert.equal(logged.status, 200);
  assert.deepEqual(
    logged.body.sets.map(
      ({ client_set_id, ...set }: Record<string, unknown>) => {
        assert.equal(client_set_id, null);
        return Object.values(set).join(" ");
      },
    ),
    ["warmup", "working", "working"].map(
      (type, index) => `${index + 1} Goblet squat ${type} 8 50 lb 22.68  3 4 `,
    ),
  );
  const before = [rows("activity_sessions"), rows("activity_sets")];
  assert.deepEqual(
    await send("/api/activities", { ...timed, sets: [], kind: "walk" }),
    logged,
  );
  assert.deepEqual([rows("activity_sessions"), rows("activity_sets")], before);
  const dateOnly = await send("/api/activities", {
    timing: "date_only",
    day: logged.body.day,
    kind: "strength",
    sets: [strengthSet, strengthSet],
  });
  assert.deepEqual(
    [dateOnly.body.started_at, dateOnly.body.duration_minutes],
    [null, null],
  );
  const range = `/api/activities/${logged.body.day}/${logged.body.day}`;
  assert.deepEqual(
    (await send(range)).body.workouts.map(
      (workout: { id: number }) => workout.id,
    ),
    [logged.body.id, dateOnly.body.id],
  );
  for (const invalid of [
    { timing: "date_only", day, kind: "sauna", started_at: at("07:00") },
    { started_at: at("07:00"), kind: "sauna" },
    {
      ...timed,
      client_id: "rir",
      sets: [{ ...strengthSet, rir_low: 4, rir_high: 3 }],
    },
  ])
    assert.equal((await send("/api/activities", invalid)).status, 400);
  assert.deepEqual(rows("activity_sessions").length, 2);
  const sets = `/api/activities/${logged.body.id}/sets`;
  const replacement = { sets: [{ exercise: "Row", reps: 10 }] };
  const replaced = await send(sets, replacement, "PATCH");
  assert.deepEqual(await send(sets, replacement, "PATCH"), replaced);
  assert.deepEqual(
    replaced.body.sets.map((set: { exercise: string }) => set.exercise),
    ["Row"],
  );
  const stored = rows("activity_sets");
  for (const body of [replacement, { sets: [] }]) {
    const foreign = await member.request(sets, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    assert.equal(foreign.status, 404);
  }
  assert.deepEqual((await (await member.request(range)).json()).workouts, []);
  assert.deepEqual(rows("activity_sets"), stored);
  assert.deepEqual((await send(sets, { sets: [] }, "PATCH")).body.sets, []);
  assert.equal(rows("activity_sets").length, 2);

  upsertSourceActivity(database, {
    user_id: admin.user.id,
    source: "oura",
    source_record_id: "example-workout",
    day: logged.body.day,
    started_at: at("18:05"),
    duration_minutes: 50,
    kind: "strengthTraining",
    calories: 310,
    created_at: at("20:00"),
  });
  const largest = {
    ...widestSession,
    sets: Array.from({ length: 56 }, (_, index) => ({
      ...widestSet,
      client_set_id: `${widestSet.client_set_id.slice(1)}${String.fromCharCode(0x800 + index)}`,
    })),
  };
  assert.equal(setCap, 56);
  assert.ok(Buffer.byteLength(JSON.stringify(largest)) <= activityBodyLimit);
  assert.equal(
    (await send("/api/activities", largest)).body.sets.length,
    setCap,
  );
  assert.deepEqual(
    await send("/api/activities", {
      ...timed,
      client_id: "over",
      sets: Array(setCap + 1).fill({ exercise: "Plank" }),
    }),
    { status: 400, body: { error: { code: "too_many_sets" } } },
  );
  const signals = await send(`/api/signals/${logged.body.day}`);
  assert.deepEqual(
    signals.body.activities.map(
      (workout: { id: number; calories: number; tracker: unknown }) => [
        workout.id,
        workout.calories,
        workout.tracker,
      ],
    ),
    [
      [logged.body.id, 310, { id: 3, source: "oura" }],
      [dateOnly.body.id, null, null],
    ],
  );
});

test("delete_activity removes a logged session with its sets; tracker and foreign sessions stay", async (context) => {
  const { admin, member, database } = await twoUsers(context, "fallback");
  const send = async (
    caller: typeof admin,
    path: string,
    method: string,
    body?: unknown,
  ) => {
    const response = await caller.request(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const rows = () =>
    ["activity_sessions", "activity_sets"].map((table) =>
      database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const log = (client_id: string) =>
    send(admin, "/api/activities", "POST", {
      ...{ started_at: at("18:00"), duration_minutes: 60, kind: "strength" },
      ...{ client_id, sets: [strengthSet, strengthSet, strengthSet] },
    });
  const doomed = (await log("example-doomed")).body;
  const kept = (await log("example-kept")).body;
  const tracker = upsertSourceActivity(database, {
    ...{ user_id: admin.user.id, source: "oura", day: doomed.day },
    ...{ source_record_id: "example-ring", started_at: at("07:00") },
    ...{ duration_minutes: 30, kind: "walk", calories: 120 },
    created_at: at("08:00"),
  });
  const before = rows();
  assert.equal(
    (await send(member, `/api/activities/${doomed.id}`, "DELETE")).status,
    404,
  );
  for (const [path, method, body] of [
    [`/api/activities/${tracker?.id}`, "DELETE"],
    [`/api/activities/${tracker?.id}/sets`, "PATCH", { sets: [strengthSet] }],
  ] as const)
    assert.deepEqual(await send(admin, path, method, body), {
      status: 400,
      body: { error: { code: "tracker_session" } },
    });
  assert.deepEqual(rows(), before);
  assert.deepEqual(
    await send(admin, `/api/activities/${doomed.id}`, "DELETE"),
    { status: 200, body: { deleted: true, id: doomed.id } },
  );
  const [sessions, sets] = rows();
  assert.deepEqual(
    sessions?.map((row) => (row as { id: number }).id),
    [kept.id, tracker?.id],
  );
  assert.deepEqual(sets, before[1]?.slice(3));
});

test("per-set writes preserve other rows, remember Undo, and guard reused session IDs", async (context) => {
  const { app, database, signIn } = fixture(context);
  const headers = { ...requestedWith, Cookie: cookie(await signIn()) };
  const send = async (path: string, body?: unknown, method = "POST") => {
    const response = await app.request(`/api/${path}`, {
      headers,
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const rows = () =>
    database.prepare("SELECT * FROM activity_sets ORDER BY set_index").all();
  const allRows = () => [
    rows(),
    database
      .prepare("SELECT * FROM activity_set_removals ORDER BY client_set_id")
      .all(),
    database.prepare("SELECT * FROM activity_sessions ORDER BY id").all(),
  ];
  const log = (client_id: string, sets: unknown[] = []) =>
    send("activities", {
      timing: "date_only",
      day,
      kind: "strength",
      client_id,
      sets,
    });
  const {
    body: { id },
  } = await log("workout-one", [{ ...strengthSet, client_set_id: "first" }]);
  const identity = { session_id: id, session_client_id: "workout-one" };
  const add = (client_set_id: string) =>
    send("activity-sets", { ...identity, client_set_id, set: strengthSet });
  const remove = (client_set_id: string) =>
    send("activity-sets/remove", { ...identity, client_set_id });
  const [first] = rows();
  const second = await add("second");
  assert.equal(second.status, 200);
  assert.deepEqual(rows().slice(0, 1), [first]);
  const [, secondRow] = rows();
  assert.deepEqual(await add("second"), {
    status: 200,
    body: { ...second.body, repeat: true },
  });
  for (const removed of [true, false])
    assert.deepEqual(await remove("first"), { status: 200, body: { removed } });
  assert.deepEqual(await add("first"), {
    status: 200,
    body: { set: null, removed: true, sets: [second.body.set] },
  });
  assert.deepEqual(rows(), [secondRow]);
  const fresh = await add("fresh");
  assert.equal(fresh.body.set.set_index, 3);
  assert.deepEqual(rows().slice(0, 1), [secondRow]);

  assert.equal((await add("\ufffd")).status, 200);
  const before = allRows();
  for (const [path, set] of [
    ["activity-sets/remove", {}],
    ["activity-sets", { set: strengthSet }],
  ] as const) {
    const body = { ...identity, client_set_id: "second", ...set };
    for (const [invalid, status, code] of [
      [{ session_client_id: "wrong" }, 409, "stale_session"],
      [{ session_id: id + 1 }, 409, "stale_session"],
      [{ session_client_id: undefined }, 400, "invalid_request"],
      [{ client_set_id: "" }, 400, "invalid_request"],
      [{ client_set_id: "\ud800" }, 400, "invalid_request"],
      [{ client_set_id: "x".repeat(41) }, 400, "invalid_request"],
    ] as const)
      assert.deepEqual(await send(path, { ...body, ...invalid }), {
        status,
        body: { error: { code } },
      });
  }
  const discard = (client_id: string) =>
    send("activities/discard", { id, client_id });
  const discarded = (value: boolean) => ({
    status: 200,
    body: { discarded: value },
  });
  assert.deepEqual(await discard("wrong"), discarded(false));
  assert.deepEqual(allRows(), before);

  const sets = ["second", "first", null].map((client_set_id) => ({
    ...strengthSet,
    client_set_id,
  }));
  const replacement = await send(`activities/${id}/sets`, { sets }, "PATCH");
  assert.equal(replacement.status, 200);
  const expectedIds = ["second", "first", null];
  const read = await send(`activities/${day}/${day}`, undefined, "GET");
  const training = await send("training/context", undefined, "GET");
  for (const workout of [
    read.body.workouts[0],
    training.body.recent_sessions[0],
  ]) {
    assert.equal(workout.client_id, identity.session_client_id);
    assert.deepEqual(
      workout.sets.map(
        (set: { client_set_id: string | null }) => set.client_set_id,
      ),
      expectedIds,
    );
  }
  assert.equal((await add("first")).body.repeat, true);
  assert.equal((await add("fresh")).body.removed, true);
  assert.equal(
    (
      await send(
        `activities/${id}/sets`,
        {
          sets: [...sets, ...Array(setCap - sets.length).fill(strengthSet)],
        },
        "PATCH",
      )
    ).status,
    200,
  );
  const atCap = allRows();
  assert.equal((await add("first")).body.repeat, true);
  assert.equal((await add("fresh")).body.removed, true);
  assert.deepEqual(await add("over-cap"), {
    status: 400,
    body: { error: { code: "too_many_sets" } },
  });
  assert.deepEqual(allRows(), atCap);
  assert.deepEqual(await discard(identity.session_client_id), discarded(true));
  assert.deepEqual(await discard(identity.session_client_id), discarded(false));
  assert.deepEqual(allRows(), [[], [], []]);

  assert.equal((await log("workout-one")).body.id, id);
  assert.deepEqual(await remove("fresh"), {
    status: 200,
    body: { removed: false },
  });
  assert.equal((await add("fresh")).body.removed, true);
  assert.equal(
    (await send(`activities/${id}`, undefined, "DELETE")).status,
    200,
  );
  assert.equal((await log("workout-two")).body.id, id);
  assert.deepEqual(await discard(identity.session_client_id), discarded(false));
  const reused = await send("activity-sets", {
    ...identity,
    session_client_id: "workout-two",
    client_set_id: "fresh",
    set: strengthSet,
  });
  assert.equal(reused.body.set.client_set_id, "fresh");
});

const session = (
  id: number,
  source: string,
  kind: string,
  start: string | null,
  minutes: number | null,
): SelectActivitiesResult => ({
  id,
  timing: start === null ? "date_only" : "exact",
  started_at: start === null ? null : at(start),
  day,
  duration_minutes: minutes,
  kind,
  calories: source === "oura" ? 100 + id : null,
  notes: null,
  source,
  client_id: null,
});
const pairs = (sessions: SelectActivitiesResult[]) =>
  mergeWorkouts(sessions, [])
    .map((workout) => `${workout.id}:${workout.tracker?.id ?? "-"}`)
    .join(" ");

test("a pin set is stored without conversion; an unknown unit is refused", async (context) => {
  const { admin, database } = await twoUsers(context, "fallback");
  const log = (load_unit: string) =>
    admin.request("/api/activities", {
      method: "POST",
      body: JSON.stringify({
        ...{ timing: "date_only", day, kind: "strength" },
        sets: [{ ...strengthSet, load_unit }],
      }),
    });
  assert.equal((await log("stone")).status, 400);
  const logged = await (await log("pin")).json();
  assert.partialDeepStrictEqual(logged.sets, [
    { load: 50, load_unit: "pin", load_kg: null },
  ]);
  assert.deepEqual(
    database.prepare("SELECT load_kg, load_unit FROM activity_sets").all(),
    [{ load_kg: 50, load_unit: "pin" }],
  );
});

test("merged workouts pair one-to-one by largest overlap, then earlier start, then lower id", () => {
  const cases: [SelectActivitiesResult[], string][] = [
    [
      [
        session(1, "manual", "strength", "18:00", 60),
        session(2, "oura", "strengthTraining", "17:40", 30),
        session(3, "oura", "weightlifting", "18:10", 40),
      ],
      "1:3 2:-",
    ],
    [
      [
        session(1, "agent", "run", "07:00", 60),
        session(3, "oura", "running", "07:30", 30),
        session(4, "oura", "running", "07:30", 30),
        session(5, "oura", "running", "06:30", 60),
      ],
      "1:5 3:- 4:-",
    ],
    [
      [
        session(1, "manual", "run", "07:00", 30),
        session(3, "oura", "running", "07:00", 30),
        session(2, "oura", "running", "07:00", 30),
      ],
      "1:2 3:-",
    ],
    [
      [
        session(1, "manual", "sauna", "19:00", 20),
        session(2, "oura", "walking", "19:00", 20),
        session(3, "manual", "strength", null, null),
        session(4, "oura", "strengthTraining", "08:00", 45),
        session(5, "manual", "paddleboarding", "10:00", 30),
        session(6, "oura", "paddleboarding", "10:00", 30),
      ],
      "1:- 2:- 3:- 4:- 5:- 6:-",
    ],
  ];
  for (const [sessions, expected] of cases)
    assert.equal(pairs(sessions), expected);
  assert.equal(
    mergeWorkouts([session(6, "oura", "paddleboarding", "10:00", 30)], [])[0]
      ?.category,
    "other",
  );
  for (const [kind, category] of [
    ["lift", "strength"],
    ["cardio", "cardio"],
  ] as const)
    assert.equal(
      mergeWorkouts([session(7, "manual", kind, "10:00", 30)], [])[0]?.category,
      category,
    );
  const logged = { ...session(1, "agent", "run", "07:00", 30), calories: 250 };
  const tracker = {
    ...session(2, "oura", "running", "07:00", 30),
    calories: null,
  };
  assert.equal(mergeWorkouts([logged, tracker], [])[0]?.calories, 250);
});

test("unknown activity names are counted, never named", () => {
  const info = mock.method(console, "info", () => {});
  countUnknownKinds(["strengthTraining", "paddleboarding", "kiteSurf"], "oura");
  countUnknownKinds(["walking"], "oura");
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments),
    [["activity_kind_unknown", "oura", 2]],
  );
  info.mock.restore();
});

test("a saved set changes by id, once, for its owner, and only a real change voids a proposal", async (context) => {
  const { admin, member, database } = await twoUsers(context, "fallback");
  const send = async (path: string, body: object, caller = admin) =>
    (
      await caller.request(`/api/${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      })
    ).json();
  const set = { ...strengthSet, load: 12.345, load_unit: "lb" };
  const sets = ["one", "two"].map((client_set_id) => ({
    ...set,
    client_set_id,
  }));
  const session = {
    timing: "date_only",
    day,
    kind: "strength",
    client_id: "change",
    sets,
  };
  const { id } = await send("activities", session);
  const rows = () =>
    database.prepare("SELECT * FROM activity_sets ORDER BY set_index").all();
  const column = "activity_sessions SET coach_proposal";
  const pend = () =>
    database.prepare(`UPDATE ${column} = '{"status":"pending"}'`).run();
  const pending = () =>
    database
      .prepare("SELECT coach_proposal FROM activity_sessions")
      .pluck()
      .get();
  const identity = {
    session_id: id,
    session_client_id: "change",
    client_set_id: "one",
  };
  const { reps, rir_low, rir_high } = set;
  // The load as the read API shows it, which is not what is stored.
  const shown = {
    ...identity,
    reps,
    load: 12.35,
    load_unit: "lb",
    rir_low,
    rir_high,
  };
  const change = (values: object = {}, caller = admin) =>
    send("activity-sets/update", { ...shown, ...values }, caller);
  const before = rows() as object[];
  pend();
  assert.equal((await change()).repeat, true);
  for (const [values, code, caller] of [
    [{ reps: 3, session_client_id: "old" }, "stale_session", admin],
    [{ reps: 3 }, "stale_session", member],
    [{ reps: 3, client_set_id: "never" }, "not_found", admin],
  ] as const)
    assert.equal((await change(values, caller)).error.code, code);
  assert.deepEqual(rows(), before);
  assert.ok(pending());
  const values = { reps: 3, rir_low: null, rir_high: null };
  assert.equal((await change(values)).repeat, false);
  assert.equal(pending(), null);
  const stored = [
    { ...before[0], ...values, load_kg: 12.35 * 0.45359237 },
    before[1],
  ];
  assert.deepEqual(rows(), stored);
  pend();
  assert.equal((await change(values)).repeat, true);
  assert.ok(pending());
  assert.equal((await send("activity-sets", { ...identity, set })).set.reps, 3);
  assert.deepEqual(rows(), stored);
  await send("activity-sets/remove", identity);
  assert.equal((await change()).removed, true);
});
