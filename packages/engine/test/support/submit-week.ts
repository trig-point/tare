import type { TestContext } from "node:test";
import { planDay } from "./plan-day.ts";
import { twoUsers } from "./two-users.ts";

type Users = Awaited<ReturnType<typeof twoUsers>>;
export type Person = Users["admin"];

export async function call(
  person: Person,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await person.request(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

export const weekStart = "2026-01-04";

export const weekRevision = async (person: Person) =>
  (await call(person, "GET", `/api/plan/weeks/${weekStart}`)).body.week
    .revision as number;

/** Thursday just after midnight; the week starts Sunday, one day holds two planned plates and the other six are free. */
export async function passingWeek(
  context: TestContext,
  mode: "access" | "fallback" = "fallback",
) {
  const users = await twoUsers(context, mode);
  const { admin, database } = users;
  await planDay(database, admin, "UTC");
  // Access tokens in the fixture expire a minute after midnight on Jan 1.
  users.setNow("2026-01-01T00:00:10.000Z");
  const { lastInsertRowid } = database
    .prepare(
      "INSERT INTO foods (user_id, name, kcal, protein_g, provenance) VALUES (?, 'Example plate', 500, 40, 'label')",
    )
    .run(admin.user.id);
  await call(admin, "POST", "/api/plan/settings", {
    protein_floor_g: 150,
    kcal_ceiling: 2100,
    free_days_per_week: 6,
  });
  await call(admin, "POST", "/api/plan/weeks", { start: weekStart });
  const plate = { food_id: Number(lastInsertRowid), servings: 2 };
  for (const position of [0, 1])
    await call(admin, "POST", "/api/plan/slot", {
      day: "2026-01-05",
      position,
      week_revision: await weekRevision(admin),
      needs_buying: false,
      ...plate,
    });
  for (const day of [
    "2026-01-04",
    "2026-01-06",
    "2026-01-07",
    "2026-01-08",
    "2026-01-09",
    "2026-01-10",
  ])
    await call(admin, "POST", "/api/plan/weeks/day", {
      day,
      free: true,
      revision: await weekRevision(admin),
    });
  return { ...users, plate };
}

export const submit = (person: Person, revision: number, start?: string) =>
  call(person, "POST", "/api/plan/weeks/submit", {
    ...(start === undefined ? {} : { week_start: start }),
    revision,
  });
