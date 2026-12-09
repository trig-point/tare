import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";
import { exampleSchedule } from "./support/workout-schedule.ts";

const day = "2026-01-01";
const movement = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  load: "20 kg",
  sets: 3,
  reps: "8-10",
  rir: "2",
  ...extra,
});
const logged = (
  exercise: string,
  reps: number,
  load: number,
  extra: Record<string, unknown> = {},
) => ({
  exercise,
  set_type: "working",
  reps,
  load,
  load_unit: "kg",
  rir_low: 2,
  rir_high: 2,
  ...extra,
});
const pushSession = (movements: unknown[]) =>
  exampleSchedule({
    sessions: {
      ...exampleSchedule().sessions,
      push_a: { name: "Push A", where: "home", movements },
    },
  });

async function setup(context: TestContext) {
  const users = await twoUsers(context, "fallback");
  const call = async (path: string, body?: unknown) => {
    const response = await users.admin.request(path, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  };
  const read = async () => (await call("/api/workout-schedule")).schedule;
  // Saves a schedule, then logs one finished push_a workout and returns its id.
  const finish = async (
    schedule: unknown,
    sets: unknown[],
    sessionKey = "push_a",
  ) => {
    const stored = await read();
    const saved = await call("/api/workout-schedule", {
      ...(schedule as object),
      updated: stored?.updated,
    });
    assert.equal(saved.status, 200);
    const workout = await call("/api/activities", {
      timing: "date_only",
      day,
      kind: "strength",
      session_key: sessionKey,
      client_id: `guide:${day}:${sessionKey}`,
      sets,
    });
    assert.equal(workout.status, 200);
    return workout.id as number;
  };
  const propose = (id: number) => call("/api/activities/coach/propose", { id });
  const decide = (id: number, decision: string) =>
    call("/api/activities/coach/decision", { id, decision });
  return { ...users, call, read, finish, propose, decide };
}

const loads = (schedule: { sessions: Record<string, unknown> }) =>
  (
    schedule.sessions.push_a as { movements: { name: string; load: string }[] }
  ).movements.map(({ name, load }) => [name, load]);

test("Done path: add, hold and fill; Approve changes only those loads and a repeat is harmless", async (context) => {
  const { finish, propose, decide, read, call } = await setup(context);
  const planned = [
    movement("Example press"),
    movement("Example row", { load: "30 kg" }),
    movement("Example curl", { load: "find in-session", reps: "10-12" }),
  ];
  const id = await finish(pushSession(planned), [
    ...[1, 2, 3].map(() => logged("Example press", 10, 20)),
    ...[1, 2, 3].map(() => logged("Example row", 9, 30)),
    ...[1, 2, 3].map(() => logged("Example curl", 12, 12)),
  ]);
  const before = await read();
  const proposed = await propose(id);
  assert.deepEqual(
    proposed.proposal.lines.map(
      (line: { movement: string; action: string; to: string | null }) => [
        line.movement,
        line.action,
        line.to,
      ],
    ),
    [
      ["Example press", "add", "22.5 kg"],
      ["Example row", "hold", null],
      ["Example curl", "fill", "12 kg"],
    ],
  );
  assert.equal(proposed.proposal.lines[0].rir, 2);
  const shown = await call(`/api/activities/${day}/${day}`);
  assert.equal(shown.workouts[0].proposal.status, "pending");
  assert.deepEqual(await read(), before);

  const approved = await decide(id, "approve");
  assert.equal(approved.proposal.status, "approved");
  const after = await read();
  assert.deepEqual(loads(after), [
    ["Example press", "22.5 kg"],
    ["Example row", "30 kg"],
    ["Example curl", "12 kg"],
  ]);
  const { updated, ...rest } = after;
  const original = structuredClone(before);
  delete original.updated;
  const patched = (rest.sessions.push_a as { movements: { load: string }[] })
    .movements;
  (
    original.sessions.push_a as { movements: { load: string }[] }
  ).movements.forEach((entry, index) => {
    entry.load = patched[index]?.load ?? "";
  });
  assert.deepEqual(rest, original);
  assert.deepEqual(await propose(id), approved);
  assert.deepEqual(await decide(id, "approve"), approved);
  assert.equal((await read()).updated, updated);
});

test("Dismiss leaves the plan alone, and a set write voids a pending proposal", async (context) => {
  const { finish, propose, decide, read, call } = await setup(context);
  const id = await finish(
    pushSession([movement("Example press")]),
    [1, 2, 3].map(() => logged("Example press", 10, 20)),
  );
  const before = await read();
  assert.equal((await propose(id)).proposal.status, "pending");
  const added = await call("/api/activity-sets", {
    session_id: id,
    session_client_id: `guide:${day}:push_a`,
    client_set_id: "extra-set",
    set: { exercise: "Example press", reps: 5, load: 20, load_unit: "kg" },
  });
  assert.equal(added.status, 200);
  assert.equal(
    (await call(`/api/activities/${day}/${day}`)).workouts[0].proposal,
    null,
  );
  assert.equal((await propose(id)).proposal.status, "pending");
  const dismissed = await decide(id, "dismiss");
  assert.equal(dismissed.proposal.status, "dismissed");
  assert.deepEqual(await read(), before);
  assert.deepEqual((await decide(id, "approve")).proposal, dismissed.proposal);
  assert.deepEqual(await read(), before);
});

test("A deload week or session holds every line, and Approve writes nothing", async (context) => {
  for (const [key, extra] of [
    ["push_a", { cycle: { start: "2025-12-04" } }],
    ["push_deload", {}],
  ] as const) {
    const { finish, propose, decide, read } = await setup(context);
    const schedule = pushSession([movement("Example press")]);
    const sessions = schedule.sessions as Record<string, unknown>;
    const id = await finish(
      {
        ...schedule,
        ...extra,
        rotation: [key, "legs_a"],
        sessions: { ...sessions, [key]: sessions.push_a },
        next_session: key,
      },
      [1, 2, 3].map(() => logged("Example press", 10, 20)),
      key,
    );
    const before = await read();
    const { proposal } = await propose(id);
    assert.deepEqual(
      proposal.lines.map((line: { action: string }) => line.action),
      ["hold"],
    );
    assert.equal((await decide(id, "approve")).proposal.status, "approved");
    assert.deepEqual(await read(), before);
  }
});

type Case = [
  planned: Record<string, unknown>,
  sets: unknown[],
  expected: [action: string, to: string | null, reason: RegExp] | null,
];
const hits = (name: string, count: number, reps: number, load: number) =>
  Array.from({ length: count }, () => logged(name, reps, load));

test("Rules by shape: steps, qualifiers, guards, placeholders and unreadable text", async (context) => {
  const { finish, propose } = await setup(context);
  const cases: Case[] = [
    [
      movement("Top reps"),
      [
        ...hits("Top reps", 3, 10, 20),
        logged("Top reps", 3, 20, { set_type: "failure" }),
      ],
      ["add", "22.5 kg", /3 sets hit 10 reps/],
    ],
    [
      movement("Above plan"),
      hits("Above plan", 3, 10, 25),
      ["add", "27.5 kg", /hit 10 reps at 25 kg/],
    ],
    [
      movement("Per hand", { sets: 2, reps: "6-8", load: "40 lb per hand" }),
      Array.from({ length: 2 }, () =>
        logged("Per hand", 8, 40, { load_unit: "lb" }),
      ),
      ["add", "45 lb per hand", /hit 8 reps/],
    ],
    [
      movement("Slash", { sets: 2, reps: "6-8", load: "50 lb/hand" }),
      Array.from({ length: 2 }, () =>
        logged("Slash", 8, 50, { load_unit: "lb" }),
      ),
      ["add", "55 lb/hand", /hit 8 reps/],
    ],
    [
      movement("Far target", { rir: "6" }),
      Array.from({ length: 3 }, () =>
        logged("Far target", 10, 20, { rir_low: 4, rir_high: 4 }),
      ),
      ["hold", null, /below RIR 6/],
    ],
    [
      movement("Cable", { sets: 2, reps: "10", load: "pin 6" }),
      Array.from({ length: 2 }, () =>
        logged("Cable", 10, 6, {
          load_unit: "pin",
          rir_low: null,
          rir_high: null,
        }),
      ),
      ["add", "pin 7", /hit 10 reps/],
    ],
    [movement("Short"), hits("Short", 2, 10, 20), ["hold", null, /2 of 3/]],
    [
      movement("Low rir"),
      [
        ...hits("Low rir", 2, 10, 20),
        logged("Low rir", 10, 20, { rir_low: 1, rir_high: 1 }),
      ],
      ["hold", null, /below RIR 2/],
    ],
    [
      movement("Noted", { note: "Stay light until cleared" }),
      hits("Noted", 3, 10, 20),
      ["hold", null, /Stay light until cleared/],
    ],
    [
      movement("Range", { load: "20-25 kg" }),
      hits("Range", 3, 10, 20),
      ["hold", null, /20-25 kg/],
    ],
    [
      movement("Body", { load: "bodyweight" }),
      hits("Body", 3, 10, 20),
      ["hold", null, /bodyweight/],
    ],
    [
      movement("Pin fill", { sets: 2, load: "pin" }),
      Array.from({ length: 2 }, () =>
        logged("Pin fill", 12, 8, { load_unit: "pin" }),
      ),
      ["fill", "pin 8", /Logged pin 8/],
    ],
    [
      movement("Find", { sets: 1, load: "find in-session 20-25" }),
      [logged("Find", 8, 15, { load_unit: "lb" })],
      ["fill", "15 lb", /Logged 15 lb/],
    ],
    [movement("Unlogged"), [], null],
  ];
  const twice = [movement("Twice"), movement("twice ")];
  const id = await finish(
    pushSession([...cases.map(([planned]) => planned), ...twice]),
    [...cases.flatMap(([, sets]) => sets), logged("Twice", 10, 20)],
  );
  const { proposal } = await propose(id);
  const byName = new Map<
    string,
    { action: string; to: string | null; reason: string }
  >(proposal.lines.map((line: { movement: string }) => [line.movement, line]));
  for (const [planned, , expected] of cases) {
    const line = byName.get(planned.name as string);
    if (expected === null) {
      assert.equal(line, undefined, planned.name as string);
      continue;
    }
    assert.equal(line?.action, expected[0], planned.name as string);
    assert.equal(line?.to, expected[1], planned.name as string);
    assert.match(line?.reason ?? "", expected[2], planned.name as string);
  }
  assert.match(byName.get("Twice")?.reason ?? "", /2 times/);
  assert.equal(proposal.lines.length, cases.length - 1 + 1);
});

test("Approve is refused when a load changed after the proposal", async (context) => {
  const { finish, propose, decide, read, call } = await setup(context);
  const id = await finish(
    pushSession([movement("Example press")]),
    [1, 2, 3].map(() => logged("Example press", 10, 20)),
  );
  assert.equal((await propose(id)).proposal.lines[0].action, "add");
  const current = await read();
  const edited = pushSession([movement("Example press", { load: "25 kg" })]);
  assert.equal(
    (
      await call("/api/workout-schedule", {
        ...edited,
        updated: current.updated,
      })
    ).status,
    200,
  );
  const changed = await read();
  const refused = await decide(id, "approve");
  assert.deepEqual(refused, { status: 409, error: { code: "proposal_stale" } });
  assert.deepEqual(await read(), changed);
  assert.equal((await decide(id, "dismiss")).proposal.status, "dismissed");
});
