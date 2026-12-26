import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  workoutProvider,
  workoutTopic,
} from "../src/home-assistant/workout.ts";
import { selectInstallId } from "../src/queries/home-assistant/select-install-id.ts";
import {
  readSchedule,
  resolveScheduledDay,
} from "../src/workout/operations.ts";
import {
  scheduleDocument,
  trainingWeekLabel,
} from "../src/workout/schedule.ts";
import { mcpSession } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";
import { exampleSchedule } from "./support/workout-schedule.ts";

async function setup(context: TestContext) {
  const users = await twoUsers(context, "fallback");
  const call = async (path: string, body?: unknown) => {
    const response = await users.admin.request(path, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  };
  return {
    ...users,
    call,
    replace: (body: unknown) => call("/api/workout-schedule", body),
    read: () => call("/api/workout-schedule"),
    today: () => call("/api/workout-schedule/today"),
  };
}

test("replace then read returns the same document, and a stale updated is refused", async (context) => {
  const { replace, read, today, database } = await setup(context);
  assert.deepEqual(await read(), { status: 200, schedule: null });
  assert.deepEqual(await today(), { status: 200, today: null });
  const early = { ...exampleSchedule(), updated: "2026-01-01T00:00:00.000Z" };
  assert.equal((await replace(early)).status, 409);
  const first = await replace({
    ...exampleSchedule(),
    updated_by: "example-coach",
  });
  assert.equal(first.status, 200);
  const { updated, ...stored } = first.schedule;
  assert.deepEqual(
    Object.keys(stored.week),
    Object.keys(exampleSchedule().week),
  );
  assert.deepEqual(stored, {
    ...exampleSchedule(),
    updated_by: "example-coach",
  });
  assert.deepEqual(await read(), { status: 200, schedule: first.schedule });
  const second = await replace({
    ...exampleSchedule({ next_session: "push_b" }),
    updated,
  });
  assert.equal(second.status, 200);
  assert.ok(second.schedule.updated > updated);
  for (const stale of [updated, undefined, "2026-01-01T00:00:00.000Z"])
    assert.deepEqual(await replace({ ...exampleSchedule(), updated: stale }), {
      status: 409,
      error: { code: "schedule_conflict" },
    });
  assert.deepEqual(await read(), { status: 200, schedule: second.schedule });
  assert.equal(
    database.prepare("SELECT count(*) FROM workout_schedules").pluck().get(),
    1,
  );
});

test("today picks the dated entry, else the weekday template and its group", async (context) => {
  const { replace, today, read } = await setup(context);
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    [
      "dated entry over the template",
      {
        planned: [
          { date: "2026-01-01", kind: "rest", label: "Example holiday" },
        ],
      },
      {
        source: "planned",
        kind: "rest",
        name: "Example holiday",
        session: null,
      },
    ],
    [
      "template naming a key",
      {},
      { source: "week", kind: "lift", name: "Legs A", session: "legs_a" },
    ],
    [
      "template key outside rotation",
      { rotation: ["push_a", "push_b"], next_session: null },
      { source: "week", name: "Legs A", session: "legs_a" },
    ],
    [
      "group day takes next_session",
      {
        week: {
          ...exampleSchedule().week,
          thu: { kind: "lift", session: "push" },
        },
        next_session: "push_b",
      },
      { source: "week", name: "Push B", session: "push_b" },
    ],
    [
      "group day with no next_session takes the first rotation entry",
      {
        week: {
          ...exampleSchedule().week,
          thu: { kind: "lift", session: "push" },
        },
        next_session: null,
        rotation: ["legs_a", "push_b", "push_a"],
      },
      { source: "week", name: "Legs A", session: "legs_a" },
    ],
  ];
  for (const [name, overrides, expected] of cases) {
    const updated = (await read()).schedule?.updated;
    assert.equal(
      (await replace({ ...exampleSchedule(overrides), updated })).status,
      200,
      name,
    );
    const { today: entry } = await today();
    assert.equal(entry.day, "2026-01-01", name);
    for (const [key, value] of Object.entries(expected))
      assert.deepEqual(entry[key], value, `${name}: ${key}`);
    assert.equal(entry.movements.length, entry.session ? 1 : 0, name);
  }
});

test("a malformed document or an unoffered session is refused over HTTP and MCP", async (context) => {
  const setup = await twoUsers(context, "access");
  const client = await mcpSession(context, setup, setup.admin.user.id);
  const week = exampleSchedule().week;
  const cases: [string, Record<string, unknown>][] = [
    [
      "unknown planned session",
      { planned: [{ date: "2026-01-02", session: "pull_a" }] },
    ],
    ["unknown rotation session", { rotation: ["pull_a"] }],
    [
      "unknown alternate",
      {
        sessions: {
          ...exampleSchedule().sessions,
          legs_a: {
            ...exampleSchedule().sessions.legs_a,
            alternates: ["pull_a"],
          },
        },
      },
    ],
    ...(
      [
        ["self alternate", ["legs_a"]],
        ["repeated alternate", ["push_a", "push_a"]],
      ] as const
    ).map(([name, alternates]): [string, Record<string, unknown>] => [
      name,
      {
        sessions: {
          ...exampleSchedule().sessions,
          legs_a: { ...exampleSchedule().sessions.legs_a, alternates },
        },
      },
    ]),
    ["bad date", { planned: [{ date: "2026-02-30", session: "push_a" }] }],
    [
      "duplicate date",
      {
        planned: [
          { date: "2026-01-02", session: "push_a" },
          { date: "2026-01-02", session: "push_b" },
        ],
      },
    ],
    ["unknown top-level key", { extra: true }],
    ["one-week cycle", { cycle: { start: "2026-11-15", weeks: 1 } }],
    [
      "near-miss group",
      { week: { ...week, mon: { kind: "lift", session: "pu" } } },
    ],
    ["missing weekday", { week: { ...week, sun: undefined } }],
    [
      "blank label",
      { week: { ...week, fri: { kind: "rest", label: " \t " } } },
    ],
    ["group outside rotation", { rotation: ["legs_a"], next_session: null }],
    ["Windows zone name", { timezone: "Eastern Standard Time" }],
    ["fixed offset zone", { timezone: "+05:30" }],
  ];
  for (const [name, overrides] of cases) {
    const body = exampleSchedule(overrides);
    const response = await setup.admin.request("/api/workout-schedule", {
      method: "POST",
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, name);
    const { error } = await response.json();
    assert.equal(error.code, "invalid_request", name);
    const tool = await client.callTool({
      name: "replace_workout_schedule",
      arguments: body,
    });
    assert.equal(tool.isError, true, name);
    const [content] = tool.content as { text: string }[];
    assert.ok(content?.text.includes(error.issues[0]), name);
  }
  const extra = { name: "Example extra", where: "home", note: "x".repeat(200) };
  const sessions: Record<string, unknown> = { ...exampleSchedule().sessions };
  for (let index = 0; JSON.stringify(sessions).length <= 60_000; index++)
    sessions[`extra_${index}`] = { ...extra, movements: [] };
  const large = await setup.admin.request("/api/workout-schedule", {
    method: "POST",
    body: JSON.stringify(exampleSchedule({ sessions })),
  });
  assert.equal(large.status, 413);
  assert.equal((await large.json()).error.code, "schedule_too_large");
  const read = await client.callTool({
    name: "read_workout_schedule",
    arguments: {},
  });
  assert.deepEqual(read.structuredContent, { schedule: null });
  const unscheduled = await setup.admin.request(
    "/api/workout-schedule/today/legs_a",
  );
  assert.deepEqual(
    [unscheduled.status, (await unscheduled.json()).error?.code],
    [400, "session_not_scheduled"],
  );
  const stored = await client.callTool({
    name: "replace_workout_schedule",
    arguments: exampleSchedule(),
  });
  assert.equal(stored.isError, undefined);
  const today = await client.callTool({ name: "today_workout", arguments: {} });
  assert.equal(
    (today.structuredContent as { today: { name: string } }).today.name,
    "Legs A",
  );
  for (const [key, code] of [
    ["pull_a", "session_not_scheduled"],
    ["Bad-Key", "invalid_request"],
  ]) {
    const response = await setup.admin.request(
      `/api/workout-schedule/today/${key}`,
    );
    assert.equal((await response.json()).error.code, code, key);
  }
});

test("superset keys require at least two consecutive entries within each session", () => {
  const { sessions } = exampleSchedule();
  const base = sessions.legs_a.movements[0];
  assert.ok(base);
  const paired = { ...base, superset: "example_pair" };
  const malformed = { ...paired, superset: "Bad-Key" };
  const pair = [paired, paired];
  for (const [label, overrides] of [
    ["pair", { legs_a: { ...sessions.legs_a, movements: pair } }],
    ["three", { legs_a: { ...sessions.legs_a, movements: [...pair, paired] } }],
    [
      "same key in two sessions",
      {
        legs_a: { ...sessions.legs_a, movements: pair },
        push_a: { ...sessions.push_a, movements: pair },
      },
    ],
  ] as const) {
    assert.equal(
      scheduleDocument.safeParse(
        exampleSchedule({
          sessions: { ...sessions, ...overrides },
        }),
      ).success,
      true,
      label,
    );
  }
  for (const [label, movements, index] of [
    ["lone", [paired], 0],
    ["separated", [paired, base, paired], 2],
    ["malformed", [malformed, malformed], 0],
  ] as const) {
    const result = scheduleDocument.safeParse(
      exampleSchedule({
        sessions: { ...sessions, legs_a: { ...sessions.legs_a, movements } },
      }),
    );
    const issue = result.error?.issues[0];
    assert.ok(issue, label);
    assert.deepEqual(
      issue.path,
      ["sessions", "legs_a", "movements", index, "superset"],
      label,
    );
    if (label !== "malformed") {
      assert.match(issue.message, /session legs_a/, label);
      assert.ok(issue.message.includes(base.name), label);
      assert.ok(issue.message.includes(paired.superset), label);
    }
  }
});

const template = (exampleSchedule().sessions as Record<string, object>).push_a;
const split = (overrides: Record<string, unknown> = {}) => {
  const lift = (session: string) => ({ kind: "lift", session });
  const rest = { kind: "rest", label: "Rest" };
  return exampleSchedule({
    week: {
      ...{ mon: lift("upper"), tue: lift("lower"), wed: rest },
      ...{ thu: lift("lower"), fri: lift("upper"), sat: rest, sun: rest },
    },
    rotation: ["upper_a", "lower_a", "upper_b", "lower_b"],
    next_session: "upper_a",
    planned: [],
    sessions: Object.fromEntries(
      ["upper_a", "upper_b", "lower_a", "lower_b"].map((key) => [
        key,
        template,
      ]),
    ),
    ...overrides,
  });
};

async function history(context: TestContext, overrides = {}) {
  const harness = await setup(context);
  await harness.replace(split(overrides));
  const log = (session_key: string, day: string, extra = {}) =>
    harness.call("/api/activities", {
      ...{ timing: "date_only", kind: "strength", session_key, day },
      ...extra,
    });
  const sessionOn = (day: string) => {
    const userId = harness.admin.user.id;
    const schedule = readSchedule(harness.database, userId);
    assert.ok(schedule);
    return resolveScheduledDay(harness.database, userId, schedule, day).session;
  };
  return { ...harness, log, sessionOn };
}

const press = (set: object) => ({ exercise: "example press", ...set });

test("each movement carries the working sets of the newest earlier session that logged its name", async (context) => {
  const { log, today } = await history(context);
  const older = { reps: 10, load: 20, load_unit: "kg" };
  await log("upper_a", "2025-12-22", { sets: [press(older)] });
  await log("lower_a", "2025-12-29", {
    sets: [
      press({ reps: 5, load: 10, load_unit: "kg", set_type: "warmup" }),
      press({ reps: 12, load: 45, load_unit: "lb" }),
      { exercise: "Other lift", reps: 8, load: 9, load_unit: "kg" },
    ],
  });
  await log("upper_b", "2026-01-01", { sets: [press(older)] });
  const [movement] = (await today()).today.movements;
  assert.deepEqual(movement.last, {
    day: "2025-12-29",
    sets: [{ reps: 12, load: 45, load_unit: "lb" }],
  });
});

test("two sessions on one day: the later-started one supplies the last sets", async (context) => {
  const { call, today } = await history(context);
  const timed = (hour: string, load: number) =>
    call("/api/activities", {
      kind: "strength",
      started_at: `2025-12-29T${hour}:00:00Z`,
      duration_minutes: 30,
      sets: [press({ reps: 8, load, load_unit: "kg" })],
    });
  assert.equal((await timed("15", 30)).status, 200);
  assert.equal((await timed("08", 20)).status, 200);
  assert.equal((await today()).today.movements[0].last.sets[0].load, 30);
});

test("a movement nobody logged has no last sets", async (context) => {
  const { log, today } = await history(context);
  await log("upper_a", "2025-12-29", {
    sets: [{ exercise: "Other lift", reps: 8, load: 9, load_unit: "kg" }],
  });
  assert.equal((await today()).today.movements[0].last, null);
});

// 2026-01-01 is a Thursday: lower days are Tue and Thu, upper days Mon and Fri.
test("a missed lower day shifts the next upper day to lower", async (context) => {
  // Sun Dec 28 upper_a, Mon Dec 29 missed, Tue Dec 30 is an upper day.
  const { log, sessionOn } = await history(context, {
    week: { ...split().week, tue: { kind: "lift", session: "upper" } },
  });
  await log("upper_a", "2025-12-28");
  assert.equal(sessionOn("2025-12-30"), "lower_a");
});

test("consecutive logged lifts advance through the rotation whatever the weekday group", async (context) => {
  const { log, sessionOn } = await history(context);
  await log("upper_a", "2025-12-22");
  assert.equal(sessionOn("2025-12-26"), "lower_a");
  await log("lower_a", "2025-12-26");
  assert.equal(sessionOn("2026-01-01"), "upper_b");
  await log("upper_b", "2026-01-01");
  assert.equal(sessionOn("2026-01-02"), "lower_b");
});

test("a reload mid-workout of an alternate reopens the alternate", async (context) => {
  const sessions = Object.fromEntries(
    ["upper_a", "upper_b", "lower_a", "lower_b", "lower_a_home"].map((key) => [
      key,
      template,
    ]),
  );
  const { log, call, today } = await history(context, {
    next_session: "lower_a",
    sessions: {
      ...sessions,
      lower_a: { ...template, alternates: ["lower_a_home"] },
    },
  });
  assert.equal((await today()).today.session, "lower_a");
  const logged = await log("lower_a_home", "2026-01-01");
  assert.equal(logged.rotation_entry, "lower_a");
  assert.equal((await today()).today.session, "lower_a_home");
  const reopened = await call("/api/workout-schedule/today/lower_a_home");
  assert.deepEqual(
    [reopened.status, reopened.today.session],
    [200, "lower_a_home"],
  );
});

function sensorToday({ database, admin }: Awaited<ReturnType<typeof history>>) {
  const install = selectInstallId(database)?.id ?? "";
  const clock = { now: () => new Date("2026-01-01T06:00:00.000Z") };
  const { state } = workoutProvider(database, clock)(admin.user, {
    state: "state",
    events: "events",
  });
  return JSON.parse(state[workoutTopic(install, admin.user.id)] ?? "null").today
    .session;
}

test("Home Assistant's workout today matches the route after a log", async (context) => {
  const harness = await history(context);
  await harness.log("lower_a", "2026-01-01");
  assert.equal(sensorToday(harness), (await harness.today()).today.session);
  assert.equal(sensorToday(harness), "lower_a");
});

test("a session key needs a strength workout and a scheduled session", async (context) => {
  const { log, database } = await history(context);
  assert.equal(
    (await log("lower_a", "2026-01-01", { kind: "walk" })).status,
    400,
  );
  assert.equal((await log("nope", "2026-01-01")).status, 400);
  assert.equal(
    (await log("upper_a", "2026-01-01", { rotation_entry: "lower_a" })).status,
    400,
  );
  assert.equal(
    database.prepare("SELECT count(*) FROM activity_sessions").pluck().get(),
    0,
  );
});

const homeSessions = (parents: Record<string, string[]>) => ({
  sessions: Object.fromEntries(
    [
      ...["upper_a", "upper_b", "lower_a", "lower_b"],
      ...["lower_home", "lower_a_home", "lower_a_alt"],
    ].map((key) => [key, { ...template, alternates: parents[key] }]),
  ),
});
const sharedHome = homeSessions({
  lower_a: ["lower_home"],
  lower_b: ["lower_home"],
});

test("a shared alternate logged without an entry follows the day it was done on", async (context) => {
  const { log } = await history(context, sharedHome);
  await log("upper_b", "2025-12-30");
  assert.equal(
    (await log("lower_home", "2026-01-01")).rotation_entry,
    "lower_b",
  );
  assert.equal((await log("lower_home", "2026-01-02")).rotation_entry, null);
});

test("today returns the entry the workout was logged with", async (context) => {
  const { log, today } = await history(context, sharedHome);
  await log("lower_home", "2026-01-01", { rotation_entry: "lower_a" });
  assert.equal((await today()).today.rotation_entry, "lower_a");
});

test("the guide's first save of an alternate of a dated session is accepted", async (context) => {
  const { log, call } = await history(context, {
    ...homeSessions({
      lower_a: ["lower_a_home"],
      lower_a_home: ["lower_a_alt"],
    }),
    planned: [{ date: "2026-01-01", session: "lower_a_home" }],
  });
  const opened = await call("/api/workout-schedule/today/lower_a_alt");
  const { rotation_entry } = opened.today;
  const saved = await log("lower_a_alt", "2026-01-01", {
    ...(rotation_entry ? { rotation_entry } : {}),
  });
  assert.deepEqual([saved.status, saved.rotation_entry], [200, "lower_a"]);
});

test("only a changed next_session overrides the logged history", async (context) => {
  const { log, sessionOn, read, replace, database } = await history(
    context,
    sharedHome,
  );
  const save = async (overrides: Record<string, unknown>) => {
    const { schedule } = await read();
    return replace({
      ...split({ ...sharedHome, ...overrides }),
      updated: schedule.updated,
    });
  };
  await log("upper_a", "2025-12-22");
  assert.equal(sessionOn("2026-01-02"), "lower_a");
  await save({ updated_by: "example-coach" });
  assert.equal(sessionOn("2026-01-02"), "lower_a");
  await save({ next_session: "upper_b" });
  assert.equal(sessionOn("2026-01-02"), "upper_b");
  // A workout logged without a rotation entry still ends the override. The
  // fixture clock never moves, so stamp the workout after the save.
  assert.equal((await log("lower_home", "2026-01-02")).rotation_entry, null);
  database
    .prepare(
      "UPDATE activity_sessions SET created_at = ? WHERE rotation_entry IS NULL",
    )
    .run("2026-01-01T01:00:00.000Z");
  assert.equal(sessionOn("2026-01-09"), "lower_a");

  // A lone workout without a rotation entry does not bring the old override back.
  const lone = await history(context, {
    ...sharedHome,
    next_session: "upper_b",
  });
  assert.equal(
    (await lone.log("lower_home", "2026-01-02")).rotation_entry,
    null,
  );
  lone.database
    .prepare("UPDATE activity_sessions SET created_at = ?")
    .run("2026-01-01T01:00:00.000Z");
  assert.equal(lone.sessionOn("2026-01-09"), "upper_a");
});

test("a fixed or dated day reopens the alternate that was logged", async (context) => {
  const harness = await history(context, {
    ...homeSessions({ lower_a: ["lower_a_home"] }),
    week: { ...split().week, thu: { kind: "lift", session: "lower_a" } },
    planned: [{ date: "2025-12-31", session: "lower_a" }],
  });
  assert.equal(harness.sessionOn("2026-01-01"), "lower_a");
  await harness.log("lower_a_home", "2026-01-01");
  await harness.log("lower_a_home", "2025-12-31");
  assert.equal(harness.sessionOn("2025-12-31"), "lower_a_home");
  assert.equal((await harness.today()).today.session, "lower_a_home");
  assert.equal(sensorToday(harness), "lower_a_home");
});

test("the training week counts Sunday to Saturday and repeats after the deload", () => {
  const cycle = { start: "2026-11-15", weeks: 5 };
  assert.deepEqual(
    ["2026-12-08", "2026-12-15", "2026-12-20", "2026-11-14"].map((day) =>
      trainingWeekLabel(cycle, day),
    ),
    ["Week 4 of 5, deload next week", "Deload week", "Week 1 of 5", null],
  );
  assert.equal(trainingWeekLabel(undefined, "2026-12-08"), null);
  // A Wednesday start: the Sunday before it is not yet in the cycle.
  const midweek = { start: "2026-11-18" };
  assert.deepEqual(
    ["2026-11-15", "2026-11-18"].map((day) => trainingWeekLabel(midweek, day)),
    [null, "Week 1 of 5"],
  );
});

test("Today shows the week label from the stored cycle", async (context) => {
  const { replace, today } = await setup(context);
  const cycle = { start: "2025-12-07", weeks: 6 };
  await replace(exampleSchedule({ cycle }));
  assert.equal((await today()).today.training_week, "Week 4 of 6");
});

test("a session picked on a rest day changes nothing until logged, then stays for the day and moves the rotation", async (context) => {
  // 2026-01-01 is a Thursday, made a rest day here.
  const harness = await history(context, {
    week: { ...split().week, thu: { kind: "rest", label: "Rest" } },
  });
  const { log, today, call, sessionOn, member } = harness;
  const theirs = async () => {
    const response = await member.request("/api/workout-schedule/today");
    return (await response.json()).today;
  };
  const stored = await member.request("/api/workout-schedule", {
    method: "POST",
    body: JSON.stringify(split()),
  });
  assert.equal(stored.status, 200);
  await log("upper_a", "2025-12-29");
  const before = (await today()).today;
  assert.deepEqual(
    [before.kind, before.session, before.up_next, before.last_logged],
    ["rest", null, "lower_a", { session: "upper_a", day: "2025-12-29" }],
  );
  assert.equal(before.sessions.length, 4);
  const otherBefore = await theirs();

  const picked = (await call("/api/workout-schedule/today/upper_b")).today;
  assert.deepEqual([picked.kind, picked.session], ["lift", "upper_b"]);
  assert.deepEqual((await today()).today, before);
  assert.deepEqual(await theirs(), otherBefore);

  await log("upper_b", "2026-01-01");
  const after = (await today()).today;
  assert.deepEqual(
    [after.kind, after.session, after.rotation_entry, after.up_next],
    ["lift", "upper_b", "upper_b", "lower_b"],
  );
  assert.equal(sessionOn("2026-01-02"), "lower_b");
  // Goals and Home Assistant keep following the plan.
  assert.equal(sensorToday(harness), null);
  const { days } = await call("/api/daily-goals/2026-01-01/2026-01-01");
  assert.ok(
    !days[0].goals.some(({ goal }: { goal: string }) => goal === "workout"),
  );
  assert.deepEqual(await theirs(), otherBefore);
});

test("an exact-session day reopens a logged session the plan did not offer, over MCP too", async (context) => {
  const users = await twoUsers(context, "access");
  const client = await mcpSession(context, users, users.admin.user.id);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, name);
    return result.structuredContent as { today: { session: string } };
  };
  await call("replace_workout_schedule", exampleSchedule());
  const pick = await call("today_workout", { session: "push_b" });
  assert.equal(pick.today.session, "push_b");
  assert.equal((await call("today_workout", {})).today.session, "legs_a");
  await call("log_activity", {
    ...{ timing: "date_only", kind: "strength", day: "2026-01-01" },
    session_key: "push_b",
  });
  assert.equal((await call("today_workout", {})).today.session, "push_b");
});
