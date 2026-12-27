import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  defaultStringifySearch,
} from "@tanstack/react-router";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { exampleSchedule } from "../../../packages/engine/test/support/workout-schedule.ts";
import { ApiError } from "../src/api.ts";
import { setInput, setRow } from "../src/health-api.ts";
import { scheduledWorkoutKey } from "../src/today-api.ts";
import {
  changeRow,
  closeStaleGuide,
  decideGuide,
  FINISH_PAGE,
  filledSet,
  followSet,
  guideChoices,
  guidePages,
  guideRestAfterSave,
  guideRounds,
  guideTabs,
  isBodyweight,
  lastSessions,
  movementBlocks,
  neckLine,
  newGuideSet,
  openGuideChoice,
  openingPage,
  pageTitle,
  pendingGuideAction,
  prescribedSet,
  proposalCards,
  proposeGuide,
  publishRest,
  readGuideActivity,
  readScheduledWorkout,
  readSelectedWorkout,
  restLength,
  restOnSave,
  restSeconds,
  type SavedWorkout,
  type ScheduledWorkout,
  sameSetValues,
  saveGuideSet,
  sessionLoadUnit,
  setValues,
  standingFailures,
  stepped,
  undoGuideSet,
  withRir,
} from "../src/workout-guide.ts";
import {
  clearPastGuideStates,
  guideNavigation,
  guideSearchKey,
  guideStateKey,
  mergeGuideState,
  readGuideState,
  sessionFromGuideSearch,
  writeGuideState,
} from "../src/workout-guide-state.ts";
import "./tsx.mts";

const { GuideTile, ProposalView, WorkoutGuideEntry } = await import(
  "../src/workout-guide-screen.tsx"
);
const { GuidePicture } = await import("../src/workout-guide-card.tsx");
const { GuideSets } = await import("../src/workout-guide-sets.tsx");
const { GuideFailures, GuideHeader, GuideListRows } = await import(
  "../src/workout-guide-pages.tsx"
);

const card = {
  equipment: null,
  rest_seconds: 45,
  sessions: 0,
  setup: [],
  cues: [],
  mistakes: [],
  safety: [],
  pictures: [],
};
const movement = { name: "Step up", sets: 2, reps: "8", card, last: null };
const workout: ScheduledWorkout = {
  day: "2026-01-05",
  kind: "lift",
  name: "Upper A",
  session: "upper_a",
  rotation_entry: "upper_a",
  training_week: null,
  where: "home",
  alternates: [],
  sessions: [],
  up_next: null,
  last_logged: null,
  movements: [movement],
};
const clientId = "guide:2026-01-05:upper_a";
const activity = { id: 3, client_id: clientId, sets: [] };
const input = setInput(prescribedSet(movement));

test("the planned load opens as a pin, pound or kilogram set", () => {
  for (const [load, expected] of [
    ["pin 10", ["10", "pin"]],
    ["pin10", ["10", "pin"]],
    ["pin 10-12", ["10", "pin"]],
    ["pin, find in-session", ["", "pin"]],
    ["Pin", ["", "pin"]],
    ["pin", ["", "pin"]],
    [" pinned cable ", ["", "pin"]],
    ["10 lb", ["10", "lb"]],
    ["50 lb per hand", ["50", "lb"]],
    ["50 lb/hand", ["50", "lb"]],
    ["20 KG each", ["20", "kg"]],
    ["50 lbs", ["50", "lb"]],
    ["50 lbs per hand", ["50", "lb"]],
    ["20 kgs", ["20", "kg"]],
    ["20 kg each hand", ["20", "kg"]],
    ["50 lb per side", ["50", "lb"]],
    ["pin 4 each", ["4", "pin"]],
    ["pinned 10", ["10", "pin"]],
    ["10", ["10", "kg"]],
  ] as const) {
    const row = prescribedSet({ ...movement, load });
    assert.deepEqual([row.load, row.load_unit], expected, load);
  }
  const session = {
    ...workout,
    movements: ["50 lb per hand", "pin 4", "bodyweight", "30"].map((load) => ({
      ...movement,
      load,
    })),
  };
  const unit = sessionLoadUnit(session, "kg");
  assert.deepEqual(
    session.movements.map((planned) => prescribedSet(planned, unit).load_unit),
    ["lb", "pin", "lb", "lb"],
  );
  assert.equal(sessionLoadUnit({ ...workout, movements: [] }, "kg"), "kg");
  const stored = {
    ...{ set_index: 1, exercise: "Lat pulldown", set_type: "working" },
    ...{ reps: 10, load: 10, load_unit: "pin", load_kg: null },
    ...{ duration_seconds: null, rir_low: null, rir_high: null, notes: null },
    client_set_id: null,
  };
  assert.equal(setRow(stored).load_unit, "pin");
  const blank = { ...stored, load: null, load_unit: null };
  const block = { ...movement, name: stored.exercise };
  const pounds = prescribedSet({ ...block, load: "50 lb/hand" });
  assert.equal(followSet(pounds, blank, 2).load_unit, "lb");
  const warmup = { ...stored, load: 25, load_unit: "kg" as const };
  const working = followSet(pounds, warmup, 1);
  assert.deepEqual([working.load, working.load_unit], ["50", "lb"]);
});

test("unitless sessions use the profile unit and explicit loads take precedence", () => {
  const loads = ["find in-session", "bodyweight", "30", "pin"];
  const session = {
    ...workout,
    movements: loads.map((load) => ({ ...movement, load })),
  };
  const pounds = { ...movement, load: "10 lb" };
  const kilos = { ...movement, load: "10 kgs each hand" };
  assert.equal(sessionLoadUnit({ ...workout, movements: [kilos] }, "lb"), "kg");
  assert.equal(
    sessionLoadUnit({ ...workout, movements: [pounds] }, "kg"),
    "lb",
  );
  const tie = { ...workout, movements: [pounds, kilos] };
  for (const unit of ["lb", "kg"] as const) {
    assert.equal(sessionLoadUnit(session, unit), unit);
    assert.equal(sessionLoadUnit(tie, unit), "kg");
    assert.equal(prescribedSet(pounds, unit).load_unit, "lb");
    assert.equal(prescribedSet(kilos, unit).load_unit, "kg");
  }
});

const last = {
  day: "2026-11-30",
  sets: [
    { reps: 12, load: 2, load_unit: "pin" as const },
    { reps: 13, load: 5, load_unit: "pin" as const },
  ],
};

test("only a placeholder load opens from the last logged load and unit", () => {
  for (const load of ["pin, find in-session", "find in-session", "Pin"]) {
    const row = prescribedSet({ ...movement, load, last }, "lb");
    assert.deepEqual([row.load, row.load_unit], ["5", "pin"], load);
  }
  for (const load of ["pin 4", "20 kg"]) {
    const row = prescribedSet({ ...movement, load, last }, "lb");
    assert.deepEqual(
      row,
      prescribedSet({ ...movement, load }, "lb"),
      `${load}`,
    );
  }
  const row = prescribedSet({ ...movement, load: "find in-session" }, "lb");
  assert.deepEqual([row.load, row.load_unit], ["", "lb"]);
});

test("a load naming no unit opens as pin after a newest pin set", () => {
  const newerUnitless = {
    ...last,
    sets: [...last.sets, { reps: 8, load: 20, load_unit: null }],
  };
  for (const [load, history, unit] of [
    ["10-12", last, "pin"],
    ["10-12", newerUnitless, "lb"],
    ["45 lb, pinned cable", last, "lb"],
    ["20 kg (pinned)", last, "kg"],
    ["20 kg or 45 lb", last, "lb"],
  ] as const) {
    const row = prescribedSet({ ...movement, load, last: history }, "lb");
    assert.equal(row.load_unit, unit, load);
  }
});

test("a unit the schedule names stays, and history in another unit does not prefill", () => {
  const kilos = {
    day: "2026-11-30",
    sets: [{ reps: 8, load: 20, load_unit: null }],
  };
  const row = prescribedSet(
    { ...movement, load: "pin, find in-session", last: kilos },
    "kg",
  );
  assert.deepEqual([row.load, row.load_unit], ["", "pin"]);
});

test("a planned range opens at the last load in its unit, else at its low end", () => {
  const pins = { ...movement, last };
  const mixed = {
    ...last,
    sets: [
      { reps: 8, load: 24, load_unit: "kg" as const },
      { reps: 8, load: 50, load_unit: "lb" as const },
    ],
  };
  for (const [planned, expected] of [
    [{ ...pins, load: "pin 10-12" }, ["5", "pin"]],
    [{ ...pins, load: "10-12" }, ["5", "pin"]],
    [{ ...movement, load: "20–25 lb per hand" }, ["20", "lb"]],
    [{ ...pins, load: "20-25 kg" }, ["20", "kg"]],
    [{ ...pins, load: "20 kg or 45 lb" }, ["", "lb"]],
    [{ ...movement, load: "20-25 kg", last: mixed }, ["24", "kg"]],
  ] as const) {
    const row = prescribedSet(planned, "lb");
    assert.deepEqual([row.load, row.load_unit], expected, planned.load);
  }
});

/** A page's set rows as drawn, with nothing failed, open or resting unless given. */
function drawSets(
  page: ReturnType<typeof supersetPage>,
  sets: Map<string, SavedWorkout["sets"]>,
  failed: { kind: "undo"; row: string; id: string } | null = null,
) {
  const nothing = () => {};
  return renderToStaticMarkup(
    createElement(GuideSets, {
      ...{ page, sets, rounds: guideRounds(page, sets), next: undefined },
      ...{ pick: nothing, done: nothing, undo: nothing, retry: nothing },
      ...{ forward: nothing, save: nothing, cancel: nothing, rest: null },
      ...{ fallbackUnit: "kg", saving: false, failed },
      ...{ locked: failed !== null, retryLocked: false },
      changes: {
        ...{ open: null, drafts: {}, closed: null },
        ...{ start: nothing, type: nothing, leave: nothing },
      },
    }),
  );
}

test("a later row keeps the planned range", () => {
  const [page] = guidePages([{ ...movement, load: "20-25 kg" }], []);
  assert.ok(page);
  const html = drawSets(page, new Map());
  assert.match(html, /guide-words">20-25 kg</);
});

test("a load with a number is not a placeholder, whatever else it says", () => {
  const load = "pin 4, find in-session if needed";
  assert.deepEqual(
    prescribedSet({ ...movement, load, last }, "lb"),
    prescribedSet({ ...movement, load }, "lb"),
  );
});

test("Done uses the card rest or 90 seconds", () => {
  for (const [cue, seconds] of [
    [card, 45],
    [null, 90],
  ] as const) {
    assert.equal(restLength({ ...movement, card: cue }), seconds);
    assert.equal(
      restSeconds(1000, () => 2000),
      0,
    );
  }
});

test("Done mints a fresh ID, retries the same add and uses the server response", async (context) => {
  const first = newGuideSet(input);
  const next = newGuideSet(input);
  assert.notEqual(first.id, next.id);
  assert.match(first.id, /^[a-f0-9-]{36}$/);
  const saved = {
    set_index: 1,
    exercise: movement.name,
    set_type: "working",
    reps: 7,
    load: null,
    load_unit: null,
    load_kg: null,
    duration_seconds: null,
    rir_low: null,
    rir_high: null,
    notes: null,
    client_set_id: first.id,
  };
  const calls: unknown[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, options: RequestInit) => {
      assert.equal(path, "/api/activity-sets");
      calls.push(JSON.parse(String(options.body)));
      if (calls.length === 1) throw new Error("Response lost");
      return Response.json({ set: saved, sets: [saved], repeat: true });
    },
  );
  await assert.rejects(saveGuideSet(workout, activity, first), /Response lost/);
  assert.deepEqual(await saveGuideSet(workout, activity, first), {
    activity: { ...activity, sets: [saved] },
    saved: true,
  });
  assert.deepEqual(
    calls,
    Array(2).fill({
      session_id: 3,
      session_client_id: clientId,
      client_set_id: first.id,
      set: input,
    }),
  );
});

test("a set starts at the planned RIR's low end, capped at 4, and none without one", () => {
  for (const [rir, stored] of [
    ["2", 2],
    ["1-2", 1],
    ["6", 4],
    [undefined, null],
  ] as const) {
    const set: { rir_low?: number | null; rir_high?: number | null } = setInput(
      prescribedSet({ ...movement, rir }),
    );
    assert.deepEqual(
      [set.rir_low ?? null, set.rir_high ?? null],
      [stored, stored],
    );
  }
});

test("a chosen RIR replaces the plan's in the set write", () => {
  const set = setInput(withRir(prescribedSet({ ...movement, rir: "3" }), 2));
  assert.deepEqual([set.rir_low, set.rir_high], [2, 2]);
});

test("Undo removes by the original identity and stale_session closes the guide", async (context) => {
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, options: RequestInit) => {
      assert.equal(path, "/api/activity-sets/remove");
      assert.deepEqual(JSON.parse(String(options.body)), {
        session_id: 3,
        session_client_id: clientId,
        client_set_id: "example-set",
      });
      return Response.json(
        { error: { code: "stale_session" } },
        { status: 409 },
      );
    },
  );
  const close = context.mock.fn();
  await assert.rejects(
    undoGuideSet(workout, activity, "example-set"),
    (error) => closeStaleGuide(error, close),
  );
  assert.equal(close.mock.callCount(), 1);
  assert.equal(closeStaleGuide(new ApiError(409, "other"), close), false);
});

test("readback unlocks the guide after a committed Done or Undo loses its response", () => {
  const set = {
    set_index: 1,
    exercise: movement.name,
    set_type: "working",
    reps: 8,
    load: null,
    load_unit: null,
    load_kg: null,
    duration_seconds: null,
    rir_low: null,
    rir_high: null,
    notes: null,
    client_set_id: "saved-set",
  };
  const saved = { ...activity, sets: [set] };
  for (const [action, before, after] of [
    [{ kind: "done", change: { id: "saved-set" } }, activity, saved],
    [{ kind: "undo", id: "saved-set" }, saved, activity],
  ] as const) {
    assert.equal(pendingGuideAction(action, before), action);
    assert.equal(pendingGuideAction(action, after), null);
  }
});

test("the guide offers each version by where and logs the chosen one", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    admin.request(path, init),
  );
  const { sessions } = exampleSchedule();
  const body = exampleSchedule({
    sessions: {
      ...sessions,
      legs_a: { ...sessions.legs_a, alternates: ["legs_a_home"] },
      legs_a_home: {
        ...sessions.push_a,
        name: "Legs A home",
        movements: [{ name: "Example squat", sets: 2, reps: "10" }],
      },
    },
  });
  const stored = await admin.request("/api/workout-schedule", {
    method: "POST",
    body: JSON.stringify(body),
  });
  assert.equal(stored.status, 200);
  const scheduled = await readScheduledWorkout();
  assert.ok(scheduled);
  assert.deepEqual(guideChoices({ ...scheduled, alternates: [] }), []);
  const client = new QueryClient();
  client.setQueryData(
    [...scheduledWorkoutKey(admin.user.id), scheduled.day],
    scheduled,
  );
  const entry = createElement(WorkoutGuideEntry, {
    person: admin.user.id,
    day: scheduled.day,
    units: "metric",
    online: true,
    refresh: async () => {},
    search: null,
    select: () => {},
  });
  const tile = (markup: string) => [
    /<h2>([^<]*)<\/h2>/.exec(markup)?.[1],
    ...Array.from(
      markup.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g),
      (match) => match[1]?.replace(/<[^>]*>/g, ""),
    ),
  ];
  assert.deepEqual(
    tile(
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client }, entry),
      ),
    ),
    ["Legs A", "example gym Start ›", "home Start ›", "Change workout"],
  );
  assert.equal(await openGuideChoice(scheduled, "legs_a"), scheduled);
  const chosen = await openGuideChoice(scheduled, "legs_a_home");
  const open = createElement(GuideTile, {
    scheduled,
    active: chosen,
    online: true,
    pending: false,
    failed: false,
    open: () => {},
    choose: () => {},
  });
  assert.deepEqual(tile(renderToStaticMarkup(open)), [
    "Legs A",
    "example gym Start ›",
    "home Start ›",
    "Change workout",
  ]);
  const [squat] = chosen.movements;
  assert.ok(squat);
  await saveGuideSet(chosen, null, newGuideSet(setInput(prescribedSet(squat))));
  const saved = await readGuideActivity(chosen);
  const [logged] = (
    await (
      await admin.request(`/api/activities/${chosen.day}/${chosen.day}`)
    ).json()
  ).workouts;
  assert.deepEqual(
    [logged.sets[0]?.exercise, saved?.client_id, logged.notes],
    ["Example squat", `guide:${chosen.day}:legs_a_home`, "Legs A home"],
  );
});

test("a stored superset retains its key and groups with an ungrouped exercise", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", admin.request);
  const post = (path: string, body: unknown) =>
    admin.request(path, { method: "POST", body: JSON.stringify(body) });
  const old = exampleSchedule();
  const stored = await post("/api/workout-schedule", old);
  assert.equal(stored.status, 200);
  const {
    schedule: { updated },
  } = await stored.json();
  const paired = { sets: 1, reps: "8", superset: "example_pair" };
  const movements = [
    { ...paired, name: "Example raise", load: "10 kg" },
    { ...paired, name: "Example row", load: "15 lb" },
    { name: "Example curl", sets: 1, reps: "8" },
  ];
  assert.equal(
    (await post("/api/movements", { name: "Example row", rest_seconds: 45 }))
      .status,
    200,
  );
  assert.equal(
    (
      await post("/api/workout-schedule", {
        ...old,
        updated,
        sessions: {
          ...old.sessions,
          legs_a: { ...old.sessions.legs_a, movements },
        },
      })
    ).status,
    200,
  );
  const scheduled = await readScheduledWorkout();
  assert.ok(scheduled);
  assert.deepEqual(
    scheduled.movements.map(({ superset }) => superset),
    ["example_pair", "example_pair", undefined],
  );
  assert.equal(scheduled.movements[1]?.card?.rest_seconds, 45);
  assert.deepEqual(
    movementBlocks(scheduled.movements).map((block) => block.length),
    [2, 1],
  );
});

test("movementBlocks only joins adjacent movements with a key", () => {
  const pair = { ...movement, superset: "example_pair" };
  assert.deepEqual(
    movementBlocks([movement, movement, pair, pair]).map(
      (block) => block.length,
    ),
    [1, 1, 2],
  );
  const other = { ...movement, superset: "example_other" };
  assert.deepEqual(
    movementBlocks([pair, pair, other, other]).map((block) => block.length),
    [2, 2],
  );
});

function supersetPage(first: number, second: number, solo = false) {
  const lift = (name: string, sets: number, rest_seconds: number) => ({
    ...movement,
    name,
    sets,
    card: { ...card, rest_seconds },
    superset: solo ? undefined : "pair",
  });
  const [page] = guidePages([lift("A", first, 30), lift("B", second, 60)], []);
  assert.ok(page);
  return page;
}
// Saved sets named by exercise, one letter each, in the order logged.
function logged(letters: string) {
  const sets = new Map<string, SavedWorkout["sets"]>();
  for (const [index, exercise] of [...letters].entries()) {
    const saved = setInput({
      ...prescribedSet({ ...movement, name: exercise }),
      reps: "8",
    });
    sets.set(exercise, [
      ...(sets.get(exercise) ?? []),
      {
        ...(saved as SavedWorkout["sets"][number]),
        client_set_id: `id-${index}`,
      },
    ]);
  }
  return sets;
}
const labels = (page: ReturnType<typeof supersetPage>, letters: string) => {
  const rows = guideRounds(page, logged(letters)).flat();
  const label = (row: (typeof rows)[number]) =>
    `${row.exercise}${row.setIndex + 1}`;
  return {
    open: rows.filter((row) => row.state === "open").map(label),
    ready: rows.filter((row) => row.ready && !row.marked).map(label),
  };
};

test("the open row is the first next set in round order, past a finished or blocked partner", () => {
  assert.deepEqual(labels(supersetPage(2, 3), ""), {
    open: ["A1"],
    ready: ["A1", "B1"],
  });
  assert.deepEqual(labels(supersetPage(2, 3), "AABB"), {
    open: ["B3"],
    ready: ["B3"],
  });
  assert.deepEqual(labels(supersetPage(2, 3), "AAB"), {
    open: ["B2"],
    ready: ["B2"],
  });
  assert.deepEqual(labels(supersetPage(3, 2), "AABB").open, ["A3"]);
  // B's sets wait on an earlier page, so only A's can open.
  const [, later] = guidePages(
    [
      { ...movement, name: "B" },
      { ...movement, name: "A", superset: "pair" },
      { ...movement, name: "B", superset: "pair" },
    ],
    [],
  );
  assert.ok(later);
  assert.deepEqual(labels(later, "").open, ["A1"]);
  assert.deepEqual(labels(later, "AA").open, []);
  const twice = guidePages(
    [
      { ...movement, name: "A", superset: "pair" },
      { ...movement, name: "A", superset: "pair" },
    ],
    [],
  )[0];
  assert.ok(twice);
  assert.equal(guideRounds(twice, logged("A")).flat().length, 4);
  assert.deepEqual(labels(twice, "A").ready, ["A2"]);
});

test("a picked or failed row opens in place of the first ready one", () => {
  const page = supersetPage(2, 2);
  const [a1, b1, a2] = guideRounds(page, new Map()).flat();
  const open = (picked: string | null, failed: string | null = null) =>
    guideRounds(page, new Map(), picked, failed)
      .flat()
      .find((row) => row.state === "open")?.key;
  assert.equal(open(b1?.key ?? null), b1?.key);
  assert.equal(open(a2?.key ?? null), a1?.key);
  assert.equal(open(b1?.key ?? null, a2?.key ?? null), a2?.key);
});

test("a save rests when it completes its round or is the round's last exercise", () => {
  const rest = (
    letters: string,
    name: string,
    round: number,
    page = supersetPage(3, 2),
  ) => {
    const rounds = guideRounds(page, logged(letters));
    const row = rounds[round]?.find(({ exercise }) => exercise === name);
    assert.ok(row);
    return restOnSave(rounds, row);
  };
  assert.equal(rest("", "A", 0), null);
  assert.equal(rest("A", "B", 0), 60);
  assert.equal(rest("AB", "A", 1), null);
  assert.equal(rest("ABA", "B", 1), 60);
  assert.equal(rest("ABAB", "A", 2), 30);
  // B first, then A: A completes the round. The same after an undo of A.
  assert.equal(rest("", "B", 0), 60);
  assert.equal(rest("B", "A", 0), 60);
  const solo = supersetPage(2, 1, true);
  assert.equal(rest("", "A", 0, solo), 30);
  const clock = () => 1000;
  assert.equal(
    guideRestAfterSave(true, { kind: "done", rest: 45 }, clock),
    46_000,
  );
  assert.equal(
    guideRestAfterSave(false, { kind: "done", rest: 45 }, clock),
    null,
  );
  assert.equal(
    guideRestAfterSave(true, { kind: "done", rest: null }, clock),
    null,
  );
  assert.equal(guideRestAfterSave(true, { kind: "undo" }, clock), null);
});

test("the open row's reps follow the plan, the set before, last time, then the range", () => {
  const reps = (plan: string, saved = "", last: (number | null)[] = []) => {
    const [page] = guidePages(
      [
        {
          ...movement,
          name: "A",
          reps: plan,
          last: {
            day: "2026-01-01",
            sets: last.map((count) => ({
              reps: count,
              load: null,
              load_unit: null,
            })),
          },
        },
      ],
      [],
    );
    assert.ok(page);
    const sets = logged(saved);
    const row = guideRounds(page, sets)
      .flat()
      .find((candidate) => candidate.state === "open");
    assert.ok(row);
    return filledSet(row, sets.get("A") ?? [], "kg").reps;
  };
  assert.equal(reps("12", "", [9]), "12");
  assert.equal(reps("12", "A"), "8");
  assert.equal(reps("30 s", "A", [9, 9]), "");
  assert.equal(reps("10-15", "A", [9, 9]), "8");
  assert.equal(reps("10-15", "", [9]), "9");
  assert.equal(reps("10-15", "", [null]), "10");
  assert.equal(reps("10\u201315"), "10");
  assert.equal(reps("10-15 each"), "");
  assert.equal(reps("AMRAP"), "");
});

test("a plain bodyweight load is told apart from an added one", () => {
  assert.deepEqual(
    [
      "Bodyweight",
      "BW",
      "bodyweight + 25 lb",
      "find in-session",
      undefined,
    ].map(isBodyweight),
    [true, true, false, false, false],
  );
});

test("a bodyweight set opens with an empty load field", () => {
  const [page] = guidePages([{ ...movement, load: "bodyweight" }], []);
  assert.ok(page);
  const inputs = drawSets(page, new Map()).match(/<input[^>]*>/g) ?? [];
  const field = inputs.find((input) => input.includes('"load, ')) ?? "";
  assert.match(field, /value=""/);
});

test("a step moves a load to the next multiple of its unit's step", () => {
  assert.equal(stepped("2", "lb", 1), "5");
  assert.equal(stepped("5", "lb", 1), "10");
  assert.equal(stepped("7", "lb", -1), "5");
  assert.equal(stepped("2", "lb", -1), "");
  assert.equal(stepped("", "lb", -1), "");
  assert.equal(stepped("50", "lb", -1), "45");
  assert.equal(stepped("", "lb", 1), "5");
  assert.equal(stepped("", "kg", 1), "2.5");
  assert.equal(stepped("6", "kg", 1), "7.5");
  assert.equal(stepped("9", "pin", 1), "10");
  assert.equal(stepped("1", "reps", -1), "0");
  assert.equal(stepped("0", "reps", -1), "0");
  assert.equal(stepped("1000", "lb", 1), "1000");
});

test("restores only the workout named in today's URL", () => {
  const search = guideSearchKey(workout);
  assert.equal(sessionFromGuideSearch(search, workout.day), workout.session);
  assert.equal(sessionFromGuideSearch(search, "2099-01-02"), null);
  assert.equal(sessionFromGuideSearch(null, workout.day), null);
});

test("restores cards and the original rest deadline, then clears finished and past guides", (context) => {
  const entries = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() {
        return entries.size;
      },
      key: (index: number) => [...entries.keys()][index],
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
      removeItem: (key: string) => entries.delete(key),
    },
  });
  context.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  const key = guideStateKey(1, workout);
  const otherPerson = guideStateKey(2, workout);
  const alternate = guideStateKey(1, { ...workout, session: "alternate" });
  assert.equal(readGuideState(key), null);
  entries.set(key, "{");
  assert.equal(readGuideState(key), null);
  const state = { rest: 10_000, page: "two" };
  for (const entry of [key, otherPerson, alternate])
    writeGuideState(entry, state);
  assert.deepEqual(readGuideState(key), state);
  assert.equal(
    restSeconds(readGuideState(key)?.rest ?? -1, () => 6_500),
    4,
  );
  assert.equal(
    restSeconds(readGuideState(key)?.rest ?? -1, () => 10_001),
    0,
  );
  writeGuideState(key, null);
  assert.equal(readGuideState(key), null);
  assert.deepEqual(readGuideState(alternate), state);
  clearPastGuideStates(1, "2099-01-02");
  assert.equal(readGuideState(alternate), null);
  assert.deepEqual(readGuideState(otherPerson), state);
});

test("workout storage can be unavailable", (context) => {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("Storage denied");
    },
  });
  context.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  const key = guideStateKey(1, workout);
  assert.equal(readGuideState(key), null);
  writeGuideState(key, { rest: null });
  writeGuideState(key, null);
  clearPastGuideStates(1, workout.day);
});

test("Back after replacing a workout choice and finishing leaves the guide closed", () => {
  const history = createMemoryHistory();
  const go = (workout: string | null) => {
    const search = Object.fromEntries(
      new URLSearchParams(history.location.search),
    );
    const options = guideNavigation(search, workout);
    const href = `/${defaultStringifySearch(options.search)}`;
    if (options.replace) history.replace(href);
    else history.push(href);
  };
  go("2026-01-05:upper_a");
  go("2026-01-05:upper_a_home");
  go(null);
  assert.equal(history.location.href, "/");
  history.back();
  assert.equal(history.location.href, "/");
});

test("a same-day stale workout is treated as absent without retrying", async (context) => {
  const fetch = context.mock.method(globalThis, "fetch", async () =>
    Response.json(
      { error: { code: "session_not_scheduled" } },
      { status: 400 },
    ),
  );
  const client = new QueryClient();
  context.after(() => client.clear());
  let retryDecisions = 0;
  const selected = await client.fetchQuery({
    queryKey: ["selected-guide", workout.day, "old_session"],
    queryFn: ({ signal }) => readSelectedWorkout(signal, "old_session"),
    retry: () => {
      retryDecisions += 1;
      return false;
    },
  });
  assert.equal(selected, null);
  assert.equal(retryDecisions, 0);
  assert.equal(fetch.mock.callCount(), 1);
});

test("the finish view and the reopened guide share one proposal that Approve settles", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  context.mock.method(globalThis, "fetch", (path: string, init: RequestInit) =>
    admin.request(path, init),
  );
  const stored = await admin.request("/api/workout-schedule", {
    method: "POST",
    body: JSON.stringify(exampleSchedule()),
  });
  assert.equal(stored.status, 200);
  const scheduled = await readScheduledWorkout();
  const [press] = scheduled?.movements ?? [];
  assert.ok(scheduled && press);
  const topSet = setInput({ ...prescribedSet(press), reps: "10" });
  let saved: SavedWorkout | null = null;
  for (let count = 0; count < 3; count++)
    saved = (await saveGuideSet(scheduled, saved, newGuideSet(topSet)))
      .activity;
  assert.ok(saved);
  const proposal = await proposeGuide(saved);
  assert.equal(proposal?.status, "pending");
  assert.deepEqual((await readGuideActivity(scheduled))?.proposal, proposal);
  const view = (shown: NonNullable<typeof proposal>) =>
    renderToStaticMarkup(
      createElement(ProposalView, {
        proposal: shown,
        busy: false,
        decide: () => {},
      }),
    ).replaceAll("<!-- -->", "");
  assert.ok(proposal);
  assert.match(
    view(proposal).replace(/<[^>]*>/g, ""),
    /UpExample press20 kg → 22\.5 kg/,
  );
  assert.match(view(proposal), /Approve/);
  const settled = await decideGuide(saved, "approve");
  assert.match(view(settled), /Approved/);
  assert.doesNotMatch(view(settled), /<button/);
  assert.equal((await readScheduledWorkout())?.movements[0]?.load, "22.5 kg");
  const later = await saveGuideSet(
    scheduled,
    { ...saved, proposal: settled },
    newGuideSet(topSet),
  );
  assert.equal(later.activity.proposal?.status, "approved");
});

test("rest ends are sent one at a time and a failed send stays quiet", async (context) => {
  const sent: RequestInit[] = [];
  const first = Promise.withResolvers<Response>();
  context.mock.method(
    globalThis,
    "fetch",
    async (_path: string, init: RequestInit) =>
      sent.push(init) === 1
        ? first.promise
        : new Response(null, { status: 204 }),
  );
  const start = publishRest(
    { person: 7, workout: "a", end: 90_000, searchKey: "2026-01-05:upper_a" },
    () => 500,
  );
  let now = 500;
  const next = publishRest(
    { person: 7, workout: "a", end: 200_000 },
    () => now,
  );
  const clear = publishRest({ person: 7, workout: "a", end: null });
  await setImmediate();
  assert.equal(sent.length, 1);
  now = 100_000;
  first.reject(new TypeError("offline"));
  await Promise.all([start, next, clear]);
  assert.deepEqual(
    sent.map(({ body, headers, keepalive, signal }) => [
      body,
      new Headers(headers).get("X-Tare-Person"),
      keepalive,
      signal instanceof AbortSignal,
    ]),
    [
      ['{"seconds":90,"workout":"2026-01-05:upper_a"}', "7", true, true],
      ['{"seconds":100}', "7", true, true],
      ['{"seconds":null}', "7", true, true],
    ],
  );
});

test("a rest clear is dropped only when another workout owns the rest", async (context) => {
  const sent: unknown[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (_path: string, init: RequestInit) => {
      sent.push(init.body);
      return new Response(null, { status: 204 });
    },
  );
  await publishRest({ person: 7, workout: "a", end: null });
  await publishRest({ person: 7, workout: "b", end: 90_000 }, () => 0);
  await publishRest({ person: 7, workout: "a", end: null });
  await publishRest({ person: 7, workout: "b", end: null });
  assert.deepEqual(sent, [
    '{"seconds":null}',
    '{"seconds":90}',
    '{"seconds":null}',
  ]);
});

test("a start whose reply fails leaves no owner, so every clear is sent", async (context) => {
  const sent: unknown[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (_path: string, init: RequestInit) => {
      if (sent.push(init.body) === 2) throw new TypeError("offline");
      return new Response(null, { status: 204 });
    },
  );
  await publishRest({ person: 7, workout: "a", end: 90_000 }, () => 0);
  await publishRest({ person: 7, workout: "b", end: 60_000 }, () => 0);
  await publishRest({ person: 7, workout: "b", end: null });
  await publishRest({ person: 7, workout: "a", end: null });
  assert.deepEqual(sent.slice(2), ['{"seconds":null}', '{"seconds":null}']);
});

const repeated = guidePages(
  [
    movement,
    { ...movement, name: "Row", superset: "pair" },
    { ...movement, name: "Press", superset: "pair" },
    movement,
  ],
  ["Step up", "Step up", "Row", "Step up"].map((exercise, index) => ({
    exercise,
    client_set_id: `set-${index}`,
  })),
);

test("a page counts its own sets of a repeated exercise and a superset", () => {
  assert.deepEqual(
    repeated.map((page) => [pageTitle(page), page.done, page.planned]),
    [
      ["Step up", 2, 2],
      ["Row + Press", 1, 4],
      ["Step up", 1, 2],
      ["Finish", 0, 0],
    ],
  );
  assert.equal(repeated[2]?.key, JSON.stringify(["Step up", 2]));
});

test("the guide opens on the first unfinished page, or Finish", () => {
  assert.equal(openingPage(repeated, false), repeated[1]?.key);
  assert.equal(openingPage(repeated, true), FINISH_PAGE);
  const done = repeated.map((page) => ({ ...page, done: page.planned }));
  assert.equal(openingPage(done, false), FINISH_PAGE);
});

test("a change to the saved guide keeps the other fields", () => {
  const saved = { rest: 5, restTotal: 90, page: "two" };
  assert.deepEqual(mergeGuideState(saved, { rest: 9, restTotal: 45 }), {
    ...saved,
    rest: 9,
    restTotal: 45,
  });
  const started = { ...saved, restRow: "row" };
  assert.equal(mergeGuideState(started, { page: "three" }).restRow, "row");
  assert.equal(mergeGuideState(started, { rest: 9 }).restRow, undefined);
  const cleared = mergeGuideState(saved, { rest: null });
  assert.equal(cleared.page, "two");
  assert.equal(cleared.restTotal, undefined);
});

test("state saved with the short card toggle keeps its rest and page", (context) => {
  const old = { rest: 5, page: "two", cards: { a: true } };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => JSON.stringify(old) },
  });
  context.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  assert.deepEqual(readGuideState("key"), { rest: 5, page: "two" });
});

test("the header strip ends at the last exercise and widens a superset", () => {
  const html = renderToStaticMarkup(
    createElement(GuideHeader, {
      title: "Upper A",
      name: "Upper A",
      week: null,
      pages: repeated,
      current: repeated[2]?.key ?? "",
      rest: null,
      restTotal: undefined,
    }),
  );
  const sections = (html.match(/<i [^>]*>/g) ?? []).map((section) => [
    section.match(/flex-grow:(\d+)/)?.[1],
    section.includes("data-current"),
  ]);
  const strip = [
    ["1", false],
    ["2", false],
    ["1", true],
  ];
  // The header draws the strip twice: plain, and in the rest fill's colours.
  assert.deepEqual(sections, [...strip, ...strip]);
});

test("the header fills by the rest left and the list marks a failure", (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const header = (rest: number | null, restTotal?: number) =>
    renderToStaticMarkup(
      createElement(GuideHeader, {
        title: "Upper A",
        name: "Upper A",
        week: null,
        pages: repeated,
        current: FINISH_PAGE,
        rest,
        restTotal,
      }),
    );
  assert.match(header(46_000, 90), /--share:0\.5.*role="timer".*0:45/);
  assert.match(header(46_000), /--share:0".*0:45/);
  assert.match(header(1_000, 0), /data-rest="done".*Rest done/);
  const list = renderToStaticMarkup(
    createElement(GuideListRows, {
      pages: repeated,
      index: 1,
      failed: repeated[2]?.key ?? null,
      choose: () => {},
    }),
  );
  assert.equal(list.match(/<li>/g)?.length, 3);
  assert.match(list, /aria-current="true".*Row \+ Press.*Not saved.*1\/2/);
  assert.match(list, /Discard.*Finish/);
});

test("the header says whether the Discard or the proposal failed", () => {
  const lines = (discard: boolean, decide: Error | null) =>
    renderToStaticMarkup(createElement(GuideFailures, { discard, decide }));
  assert.equal(lines(false, null), "");
  assert.match(lines(true, null), /discard workout<\/p>$/);
  assert.match(lines(false, new Error("offline")), />Proposal not saved</);
  assert.match(
    lines(false, new ApiError(409, "proposal_stale")),
    />Plan changed</,
  );
});

test("a failure line ends once the Discard or decision has happened", () => {
  const proposal = { status: "pending" as const, lines: [] };
  const pending = { ...activity, proposal };
  const error = new Error("offline");
  const lost = { isError: true, variables: pending };
  assert.deepEqual(standingFailures(pending, lost, error), {
    discard: true,
    decide: error,
  });
  const approved = {
    ...activity,
    proposal: { ...proposal, status: "approved" as const },
  };
  assert.equal(standingFailures(approved, lost, error).decide, null);
  assert.deepEqual(standingFailures(null, lost, error), {
    discard: false,
    decide: null,
  });
  // A failed read before the confirm step deleted nothing.
  const unread = { isError: true, variables: null };
  assert.equal(standingFailures(null, unread, null).discard, true);
});

test("versions that share a place read differently, the lighter week included", () => {
  const version = (key: string, name: string, where: string) => ({
    key,
    name,
    where,
  });
  const choices = guideChoices({
    day: "2026-01-01",
    kind: "lift",
    name: "Pull A",
    session: "pull_a",
    rotation_entry: null,
    training_week: null,
    where: "example gym",
    alternates: [
      version("pull_a_short", "Pull A short", "example gym"),
      version("pull_a_deload", "Pull A easy", "example gym"),
    ],
    sessions: [],
    up_next: null,
    last_logged: null,
    movements: [],
  });
  assert.deepEqual(
    choices.map(({ label, details }) => [label, ...details]),
    [
      ["example gym", "Pull A"],
      ["example gym", "Pull A short"],
      ["Lighter week", "example gym"],
    ],
  );
});

test("a lighter week with no other version says so on its one start row", () => {
  const markup = renderToStaticMarkup(
    createElement(GuideTile, {
      scheduled: {
        day: "2026-01-01",
        kind: "lift",
        name: "Pull A",
        session: "pull_a_deload",
        rotation_entry: null,
        training_week: null,
        where: "example gym",
        alternates: [],
        sessions: [],
        up_next: null,
        last_logged: null,
        movements: [movement],
      },
      active: null,
      online: true,
      pending: false,
      failed: false,
      open: () => {},
      choose: () => {},
    }),
  );
  assert.match(
    markup.replace(/<[^>]*>/g, ""),
    /Lighter week example gym Start/,
  );
});

const line = (movement: string, action: "add" | "hold" | "fill") => ({
  movement,
  action,
  from: action === "fill" ? "pin" : "20 kg",
  to: action === "hold" ? null : "25 kg",
  reason: "Example reason",
  note: null,
  rir: null,
});

test("the proposal lists added, then filled, then held lines with their loads", () => {
  const cards = proposalCards([
    line("First held", "hold"),
    line("Filled", "fill"),
    line("Added", "add"),
    { ...line("Unloaded", "hold"), from: null },
  ]);
  assert.deepEqual(
    cards.map((card) => [card.movement, card.tag, card.was, card.load]),
    [
      ["Added", "Up", "20 kg", "25 kg"],
      ["Filled", "New", null, "25 kg"],
      ["First held", "Same", null, "20 kg"],
      ["Unloaded", "Same", null, "No load"],
    ],
  );
  const twice = { ...line("Twice", "hold"), from: null };
  assert.equal(
    proposalCards(
      [twice],
      [
        { ...movement, name: "Twice", load: "20 kg" },
        { ...movement, name: "twice ", load: "15 kg" },
      ],
    )[0]?.load,
    "20 kg / 15 kg",
  );
});

test("Dismiss and Approve send their decision", () => {
  const decisions: boolean[] = [];
  const press = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(press);
    const props = (node as { props?: Record<string, unknown> } | null)?.props;
    if (!props) return;
    if (typeof props.onClick === "function") props.onClick();
    press(props.children);
  };
  press(
    ProposalView({
      proposal: { status: "pending", lines: [] },
      busy: false,
      decide: (approve) => decisions.push(approve),
    }),
  );
  assert.deepEqual(decisions, [false, true]);
});

test("an exercise with no card or picture still shows its numbers", () => {
  const [page] = guidePages([{ ...movement, load: "20 kg", card: null }], []);
  assert.ok(page);
  const rounds = guideRounds(
    page,
    new Map([["Step up", logged("A").get("A") ?? []]]),
  );
  const html = renderToStaticMarkup(
    createElement(GuidePicture, { page, rounds }),
  );
  assert.match(html, /Set 2 of 2.*Step up.*2 <i>×<\/i> 8.*20<small> kg/);
  assert.doesNotMatch(html, /<img/);
});

test("the neck line prefers neck or head, and repeated lines come last", () => {
  const safe = (...safety: string[]) => ({
    ...movement,
    card: { ...card, safety },
  });
  const first = safe("Brace the neck", "Plant both feet", "Rest the head");
  const second = safe("Brace the neck", "Soft knees");
  const session = [first, second];
  assert.equal(neckLine(session, [first]), "Rest the head");
  assert.equal(neckLine(session, [second]), "Brace the neck");
  assert.equal(
    neckLine([safe("Soft knees")], [safe("Soft knees")]),
    "Soft knees",
  );
  assert.equal(neckLine(session, [movement]), null);
});

test("a tab with nothing in it is absent, and no card means no tabs", () => {
  const cued = { ...movement, card: { ...card, cues: ["Drive up"] } };
  const keys = (shown: typeof cued) =>
    guideTabs([shown], [shown]).map(({ key }) => key);
  assert.deepEqual(keys(cued), ["cues"]);
  assert.deepEqual(guideTabs([movement], [{ ...movement, card: null }]), []);
});

const savedSet = (id: string, position: number) => ({
  ...{ set_index: position, exercise: "A", set_type: "working", reps: 8 },
  ...{ load: 20, load_unit: "lb" as const, load_kg: 9.07 },
  ...{ duration_seconds: null, rir_low: 1, rir_high: 3, notes: null },
  client_set_id: id,
});

test("a change keeps the rest, its own set and a stored range, and reads back by value", () => {
  assert.equal(
    guideRestAfterSave(true, { kind: "change" }, () => 0),
    undefined,
  );
  const [first, second] = [savedSet("first", 1), savedSet("second", 2)];
  const page = supersetPage(3, 3, true);
  const open = (sets: (typeof first)[]) =>
    guideRounds(page, new Map([["A", sets]]), null, null, "second")
      .flat()
      .filter((row) => row.state === "open")
      .map((row) => [row.setIndex, row.marked?.client_set_id]);
  assert.deepEqual(open([first, second]), [[1, "second"]]);
  assert.deepEqual(open([second]), [[0, "second"]]);

  const values = setValues(changeRow(movement, second, "kg"));
  assert.deepEqual([values.rir_low, values.rir_high], [1, 3]);
  assert.equal(sameSetValues(second, values), true);
  const unloaded = { ...second, load: null, load_unit: null };
  const inKilos = { ...movement, load: "20 kg" };
  assert.equal(changeRow(inKilos, unloaded, "lb").load_unit, "kg");

  const action = {
    ...{ kind: "change" as const, id: "second" },
    values: { ...values, reps: 9 },
  };
  const read = (...sets: (typeof first)[]) =>
    pendingGuideAction(action, { ...activity, sets });
  assert.equal(read(first, second), action);
  assert.equal(read(first, { ...second, reps: 9 }), null);
  assert.equal(read(first), null);
});

test("a saved row with a failed Undo cannot be opened to change it", () => {
  const page = supersetPage(2, 2, true);
  const sets = new Map([["A", [savedSet("first", 1)]]]);
  const failed = { kind: "undo" as const, row: '["A",0]', id: "first" };
  const html = drawSets(page, sets, failed);
  const values = /<button[^>]*class="guide-cells"[^>]*>/.exec(html)?.[0];
  assert.match(values ?? "", /disabled=""/);
});

test("the last session reads as reps @ load, once per exercise that has one", () => {
  const set = { reps: 8, load: 20, load_unit: "kg" as const };
  const planned = { sets: 1, reps: "8", card: null, last: null };
  const press = {
    ...planned,
    name: "Press",
    last: {
      day: "2030-01-02",
      sets: [
        set,
        { reps: null, load: 6, load_unit: "pin" as const },
        { reps: 12, load: null, load_unit: null },
        { reps: null, load: null, load_unit: null },
      ],
    },
  };
  assert.deepEqual(
    lastSessions([
      press,
      { ...planned, name: "Row" },
      { ...planned, name: "Curl", last: { day: "2030-01-02", sets: [] } },
      press,
    ]),
    [
      {
        name: "Press",
        day: "2030-01-02",
        sets: ["8 @ 20 kg", "@ pin 6", "12"],
      },
    ],
  );
});

test("the tile on a rest day names the day and the lift up next, with no start", () => {
  const client = new QueryClient();
  client.setQueryData([...scheduledWorkoutKey(1), workout.day], {
    ...workout,
    kind: "rest",
    name: "Rest",
    session: null,
    rotation_entry: null,
    where: null,
    sessions: [
      { key: "upper_a", name: "Upper A", where: "home", movement_count: 1 },
    ],
    up_next: "upper_a",
    movements: [],
  });
  const entry = createElement(WorkoutGuideEntry, {
    person: 1,
    day: workout.day,
    units: "metric",
    online: true,
    refresh: async () => {},
    search: null,
    select: () => {},
  });
  const markup = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, entry),
  );
  assert.equal(
    markup.replace(/<[^>]*>/g, ""),
    "RestUp next: Upper AChange workout",
  );
});
