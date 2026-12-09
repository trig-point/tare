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
    times: ["09:00", "18:00"],
  });
  const dose = (slot_date: string, slot_time: string) =>
    listDoses(database, { medication_id: medication.id }).find(
      (row) => row.slot_date === slot_date && row.slot_time === slot_time,
    )?.id;
  await call(
    "/api/workout-schedule",
    exampleSchedule({
      planned: [
        { date: "2025-12-30", kind: "cardio", label: "Example ride" },
        { date: "2026-01-02", session: "push_b" },
      ],
    }),
  );
  // The last target has a scan range: 50 g meets its low end, not 95% of 60 g.
  for (const [computed_at, protein_g, protein_low_g] of [
    ["2025-12-26T00:00:00.000Z", 200, null],
    ["2025-12-30T00:00:00.000Z", 150, null],
    ["2026-01-03T05:00:00.000Z", 60, 50],
  ] as const)
    insertTargetResult(database, {
      ...{ user_id: admin.user.id, computed_at, kcal: 2000, protein_g },
      ...{ trigger: "weekly", basis: "formula", protein_low_g },
      ...{ lean_scan_day: protein_low_g && "2025-11-20" },
      ...{ tdee_kcal: null, low_kcal: null, high_kcal: null },
    });
  const food = (
    client_id: string,
    nutrients: Record<string, number | string>,
  ) => call("/api/intake", { client_id, name: "Example meal", ...nutrients });
  const activity = (day: string, kind: string) =>
    call("/api/activities", { timing: "date_only", day, kind, sets: [] });
  const signal = (day: string, metric: string, value: number, source: string) =>
    upsertSignal(database, {
      ...{ user_id: admin.user.id, day, metric, value, source },
      updated_at: now.toISOString(),
    });
  // Fourteen days of Oura burn, then a heavy day that earns the 500 kcal cap.
  for (let day = 18; day <= 31; day++)
    signal(`2025-12-${day}`, "active_calories", 300, "oura");
  signal("2026-01-02", "active_calories", 1000, "oura");
  await food("example-over", {
    ...{ kcal: 2100, protein_g: 100 },
    eaten_at: "2025-12-30T12:00:00.000Z",
  });
  // 95% of the 200 g target is 190 g.
  for (const [client_id, protein_g, eaten_at] of [
    ["example-at-threshold", 190, "2025-12-27T12:00:00.000Z"],
    ["example-under-threshold", 189.9, "2025-12-28T12:00:00.000Z"],
  ] as const)
    await food(client_id, { kcal: 1500, protein_g, eaten_at });
  await activity("2025-12-30", "walk");
  signal("2025-12-30", "water", 0, "agent");
  // The member's own entries on a day the admin left empty must not leak.
  for (const [path, body] of [
    ["/api/intake", { client_id: "example-member-meal", name: "Example meal" }],
    ["/api/activities", { timing: "date_only", day: "2025-12-31", sets: [] }],
  ] as const) {
    const extra =
      path === "/api/intake"
        ? { kcal: 1000, protein_g: 200, eaten_at: "2025-12-31T12:00:00.000Z" }
        : { kind: "strength" };
    const response = await member.request(path, {
      method: "POST",
      body: JSON.stringify({ ...body, ...extra }),
    });
    assert.ok(response.status < 300, path);
  }

  now = new Date("2026-01-01T10:00:00.000Z");
  await food("example-one", { kcal: 1800, protein_g: 160 });
  await call("/api/medications/doses/log", {
    dose: dose("2026-01-01", "09:00"),
  });
  signal("2026-01-01", "water", 500, "agent");
  await activity("2026-01-01", "strength");
  now = new Date("2026-01-02T10:00:00.000Z");
  await food("example-two", { kcal: 2500, protein_g: 100 });
  await food("example-two-drink", { kcal: 0 });
  await call("/api/medications/doses/log", {
    dose: dose("2026-01-01", "18:00"),
  });
  await call("/api/medications/doses/skip", {
    dose: dose("2026-01-02", "09:00"),
  });
  now = new Date("2026-01-02T19:00:00.000Z");
  await call("/api/medications/doses/log", {
    dose: dose("2026-01-02", "18:00"),
  });
  await activity("2026-01-02", "walk");
  now = new Date("2026-01-03T10:00:00.000Z");
  await food("example-three", { protein_g: 50 });
  await food("example-three-snack", { kcal: 100 });
  now = new Date("2026-01-04T10:00:00.000Z");
  await call("/api/medications/holds/save", {
    ...{ medication_id: medication.id },
    ...{ from_date: "2026-01-04", to_date: "2026-01-04" },
  });
  await call("/api/medications/save", { id: medication.id, active: false });

  const read = async (person: typeof admin, range: string) => {
    const response = await person.request(`/api/daily-goals/${range}`);
    if (response.status !== 200) return response.status;
    const { days } = await response.json();
    return days.map(
      (day: { day: string; goals: { goal: string; met: boolean }[] }) =>
        `${day.day} ${day.goals.map((goal) => `${goal.goal}=${goal.met}`).join(" ")}`,
    );
  };
  assert.deepEqual(await read(admin, "2025-12-27/2026-01-04"), [
    // Exactly 95% of the 200 g target is met; 0.1 g under is not.
    "2025-12-27 water=false protein=true kcal=true workout=false",
    "2025-12-28 water=false protein=false kcal=true",
    "2025-12-29 water=false protein=false kcal=false workout=false",
    // Over the kcal target and complete protein below it; a zero water row;
    // a walk counts on a planned cardio day.
    "2025-12-30 water=false protein=false kcal=false workout=true",
    // Nothing logged on a cardio day.
    "2025-12-31 water=false protein=false kcal=false workout=false",
    "2026-01-01 water=true medication=true protein=true kcal=true workout=true",
    // The activity bonus lifts the target to 2500; protein short of target with
    // a protein-less entry is unjudged; a walk does not count on a lift day;
    // one dose skipped and one taken misses the medication.
    "2026-01-02 water=false medication=false kcal=true workout=false",
    // The newer target applies; known protein reaches it despite a gap, and
    // calories under target with a kcal-less entry are unjudged.
    "2026-01-03 water=false medication=false protein=true workout=false",
    // Rest day, a held dose that stays held after the medication stops, and no
    // profile for today's live target.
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
