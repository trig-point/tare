import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { scheduleDocument } from "../src/workout/schedule.ts";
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
      "group day falls back to rotation order",
      {
        week: {
          ...exampleSchedule().week,
          thu: { kind: "lift", session: "push" },
        },
        next_session: "legs_a",
        rotation: ["legs_a", "push_b", "push_a"],
      },
      { source: "week", name: "Push B", session: "push_b" },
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
    ["push_b", "session_not_scheduled"],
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

const lift = (session: string, day = "2026-01-01") => ({
  timing: "date_only",
  day,
  kind: "strength",
  session,
});
const pushDay = {
  week: { ...exampleSchedule().week, thu: { kind: "lift", session: "push" } },
};

test("logging a session moves next_session to the following rotation entry", async (context) => {
  const { replace, call, read } = await setup(context);
  await replace(exampleSchedule({ next_session: "push_a" }));
  assert.equal((await call("/api/activities", lift("legs_a"))).status, 200);
  assert.equal((await read()).schedule.next_session, "push_b");
});

test("a group weekday after Upper A shows Upper B", async (context) => {
  const { replace, call, today } = await setup(context);
  await replace(exampleSchedule({ ...pushDay, next_session: "push_a" }));
  await call("/api/activities", lift("push_a", "2025-12-31"));
  assert.equal((await today()).today.session, "push_b");
});

test("a session logged today stays today's, and a second log neither fails nor moves the rotation", async (context) => {
  const { replace, call, read, today } = await setup(context);
  await replace(exampleSchedule({ ...pushDay, next_session: "push_a" }));
  await call("/api/activities", lift("push_a"));
  const logged = (await read()).schedule;
  assert.equal(logged.next_session, "legs_a");
  assert.equal((await today()).today.session, "push_a");
  assert.equal((await call("/api/workout-schedule/today/push_a")).status, 200);
  await replace({ ...logged, next_session: "push_b" });
  const again = { ...lift("push_a"), client_id: "example-second" };
  assert.equal((await call("/api/activities", again)).status, 200);
  assert.equal((await read()).schedule.next_session, "push_b");
});

test("a done dated override advances from its session", async (context) => {
  const { replace, call, read } = await setup(context);
  const planned = [{ date: "2026-01-01", session: "push_b" }];
  await replace(exampleSchedule({ planned, next_session: "legs_a" }));
  await call("/api/activities", lift("push_b"));
  assert.equal((await read()).schedule.next_session, "push_a");
});

test("deleting the workout leaves the rotation alone", async (context) => {
  const { admin, replace, call, read } = await setup(context);
  await replace(exampleSchedule({ next_session: "push_a" }));
  const { id } = await call("/api/activities", lift("legs_a"));
  const before = (await read()).schedule;
  assert.equal(before.next_session, "push_b");
  await admin.request(`/api/activities/${id}`, { method: "DELETE" });
  assert.deepEqual((await read()).schedule, before);
});

// The guide logs the alternate's own key; an unknown key must save nothing.
test("an alternate advances its rotation entry; an unknown session is refused", async (context) => {
  const { replace, call, read } = await setup(context);
  const { sessions } = exampleSchedule();
  const alternates = ["legs_a_home"];
  await replace(
    exampleSchedule({
      next_session: "push_a",
      sessions: {
        ...sessions,
        legs_a: { ...sessions.legs_a, alternates },
        legs_a_home: sessions.legs_a,
      },
    }),
  );
  assert.equal((await call("/api/activities", lift("nope"))).status, 400);
  await call("/api/activities", lift("legs_a_home"));
  assert.equal((await read()).schedule.next_session, "push_b");
});
