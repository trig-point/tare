import assert from "node:assert/strict";
import { insertTargetResult } from "../src/queries/insert-target-result.ts";
import { listDoses } from "../src/queries/medications/list-doses.ts";
import { upsertSignal } from "../src/queries/upsert-signal.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";
import { exampleSchedule } from "./support/workout-schedule.ts";

test("daily goals judge each applied goal from stored data, for the caller only", async (context) => {
  let now = new Date("2026-01-01T08:00:00.000Z");
  const { admin, member, database } = await twoUsers(context, "fallback", {
    clock: { now: () => now },
  });
  const call = async (path: string, body: unknown, method = "POST") => {
    const response = await admin.request(path, {
      method,
      body: JSON.stringify(body),
    });
    assert.ok(response.status < 300, path);
    return response.json();
  };
  await call("/api/me", { timezone: "UTC", day_start_hour: 4 }, "PATCH");
  const { medication } = await call("/api/medications/save", {
    name: "Example Supplement",
    days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    times: ["09:00"],
  });
  const [first, second] = listDoses(database, { medication_id: medication.id });
  assert.ok(first && second);
  await call("/api/workout-schedule", exampleSchedule());
  for (const [computed_at, protein_g] of [
    ["2026-01-01T00:00:00.000Z", 150],
    ["2026-01-03T05:00:00.000Z", 40],
  ] as const)
    insertTargetResult(database, {
      ...{ user_id: admin.user.id, computed_at, kcal: 2000, protein_g },
      ...{ trigger: "weekly", basis: "formula" },
      ...{ tdee_kcal: null, low_kcal: null, high_kcal: null },
    });
  const food = (client_id: string, nutrients: Record<string, number>) =>
    call("/api/intake", { client_id, name: "Example meal", ...nutrients });
  const activity = (day: string, kind: string) =>
    call("/api/activities", { timing: "date_only", day, kind, sets: [] });

  now = new Date("2026-01-01T10:00:00.000Z");
  await food("example-one", { kcal: 1800, protein_g: 160 });
  await call("/api/medications/doses/log", { dose: first.id });
  upsertSignal(database, {
    ...{ user_id: admin.user.id, day: "2026-01-01", metric: "water" },
    ...{ value: 500, source: "agent", updated_at: now.toISOString() },
  });
  await activity("2026-01-01", "strength");
  now = new Date("2026-01-02T10:00:00.000Z");
  await food("example-two", { kcal: 2500, protein_g: 100 });
  await call("/api/medications/doses/skip", { dose: second.id });
  await activity("2026-01-02", "walk");
  now = new Date("2026-01-03T10:00:00.000Z");
  await food("example-three", { protein_g: 50 });
  now = new Date("2026-01-04T10:00:00.000Z");
  await call("/api/medications/holds/save", {
    ...{ medication_id: medication.id },
    ...{ from_date: "2026-01-04", to_date: "2026-01-04" },
  });

  const read = async (person: typeof admin, range: string) => {
    const response = await person.request(`/api/daily-goals/${range}`);
    if (response.status !== 200) return response.status;
    const { days } = await response.json();
    return days.map(
      (day: { day: string; goals: { goal: string; met: boolean }[] }) =>
        `${day.day} ${day.goals.map((goal) => `${goal.goal}=${goal.met}`).join(" ")}`,
    );
  };
  assert.deepEqual(await read(admin, "2025-12-31/2026-01-04"), [
    // Nothing logged on a cardio day.
    "2025-12-31 water=false protein=false kcal=false workout=false",
    "2026-01-01 water=true medication=true protein=true kcal=true workout=true",
    // A walk does not count on a lift day.
    "2026-01-02 water=false medication=false protein=false kcal=false workout=false",
    // The newer target applies; an entry without kcal leaves calories unjudged.
    "2026-01-03 water=false medication=false protein=true workout=false",
    // Rest day, held dose, and no profile for today's live target.
    "2026-01-04 water=false",
  ]);
  const response = await admin.request(
    "/api/daily-goals/2026-01-01/2026-01-01",
  );
  assert.deepEqual((await response.json()).days[0].goals[1], {
    goal: "medication",
    medication_id: medication.id,
    label: "Example Supplement",
    met: true,
  });
  assert.deepEqual(await read(member, "2026-01-01/2026-01-01"), [
    "2026-01-01 water=false medication=true",
  ]);
  assert.equal((await read(admin, "2024-12-01/2026-01-04")).length, 400);
  for (const range of ["2026-01-04/2026-01-05", "2024-11-30/2026-01-04"])
    assert.equal(await read(admin, range), 400, range);
  assert.equal(await read(admin, "2026-01-04/2026-01-03"), 400);
});
