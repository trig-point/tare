import assert from "node:assert/strict";
import { insertSourceFood } from "../../src/queries/insert-source-food.ts";
import { json } from "./pantry-fake.ts";
import { planDay } from "./plan-day.ts";
import { twoUsers } from "./two-users.ts";

type Setup = Awaited<ReturnType<typeof twoUsers>>;
type Person = Setup["admin"];

export const lunchAndDinner = [
  { name: "Lunch", start_minute: 0, end_minute: 720, share: 30 },
  { name: "Dinner", start_minute: 720, end_minute: 1440, share: 70 },
];

async function createFood(
  person: Person,
  name: string,
  serving_size: number,
  serving_unit: string,
  kcal: number,
  protein_g: number,
) {
  const saved = await json(person, "/api/foods", {
    mutation_id: crypto.randomUUID(),
    name,
    serving_size,
    serving_unit,
    kcal,
    protein_g,
    provenance: "label",
    source: "Example label",
  });
  assert.equal(saved.status, 201);
  return saved.body.food.id as number;
}

/** Gives the person a lunch template, a 2000 kcal ceiling, the week of 2026-01-04 and an approved recipe. */
export async function prepare(users: Setup, person: Person, chicken: number) {
  const { database } = users;
  await planDay(database, person, "UTC", lunchAndDinner);
  assert.equal(
    (await json(person, "/api/plan/settings", { kcal_ceiling: 2000 })).status,
    200,
  );
  assert.equal(
    (await json(person, "/api/plan/weeks", { start: "2026-01-04" })).status,
    201,
  );
  const template = database
    .prepare("SELECT id FROM day_templates WHERE user_id = ?")
    .pluck()
    .get(person.user.id) as number;
  // 4.5 rice servings at 120 kcal plus 830 g chicken at 200 kcal per 100 g: 2200 kcal at base.
  const rice = await createFood(
    person,
    "Example rice",
    0.25,
    "cup dry",
    120,
    2,
  );
  const draft = (name: string) =>
    json(person, "/api/recipes", {
      name,
      slot: "Lunch",
      containers: 4,
      inputs: [
        { source_food_id: chicken, grams: 830, note: "thighs, raw" },
        { food_id: rice, servings: 4.5 },
      ],
    });
  const saved = await draft("Example chicken and rice");
  assert.equal(saved.status, 201);
  const [question] = (await json(person, "/api/questions")).body.questions;
  const answered = await json(person, "/api/questions/answer", {
    id: question.id,
    answer: { action: "approve" },
  });
  assert.equal(answered.status, 200);
  const recipe = saved.body.recipe.id as number;
  const batch = (body: object = {}) =>
    json(person, "/api/plan/batch", {
      mutation_id: crypto.randomUUID(),
      recipe_id: recipe,
      containers: 4,
      template_id: template,
      position: 0,
      week_revision: 1,
      ...body,
    });
  return { person, rice, recipe, template, batch, draft };
}

/** Access tokens expire when the clock moves, so only the MCP test uses access mode and keeps the clock. */
export async function setup(
  context: Parameters<typeof twoUsers>[0],
  mode: "access" | "fallback" = "fallback",
  harness?: Setup,
) {
  const users = harness ?? (await twoUsers(context, mode));
  if (mode === "fallback") users.setNow("2026-01-03T12:00:00.000Z");
  const chicken = insertSourceFood(users.database, {
    source: "usda",
    source_key: "example-chicken",
    brand: null,
    name: "Example chicken",
    serving_size: 100,
    serving_unit: "g",
    kcal: 200,
    protein_g: 24,
    carbs_g: 0,
    fat_g: 8,
    fiber_g: 0,
    provenance: "verified",
    fetched_at: "2026-01-01T12:00:00.000Z",
  });
  assert.ok(chicken);
  const prepared = await prepare(users, users.admin, chicken.id);
  const count = (table: string) =>
    users.database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();
  const written = () =>
    ["foods", "prep_batches", "prep_batch_inputs", "prep_containers"].map(
      count,
    );
  const revision = () =>
    users.database
      .prepare("SELECT revision FROM plan_weeks WHERE user_id = ?")
      .pluck()
      .get(users.admin.user.id);
  return {
    ...users,
    ...prepared,
    chicken: chicken.id,
    count,
    written,
    revision,
  };
}

/** Puts a container in the fridge by SQL, for tests that need one without marking a whole batch prepped. */
export function seedFridge(
  database: Setup["database"],
  containerId: number,
  spoilBy: string,
) {
  database
    .prepare(
      "UPDATE prep_containers SET state = 'fridge', spoil_by = ? WHERE id = ?",
    )
    .run(spoilBy, containerId);
}

/** A batch with one food and plain containers, seeded by SQL where the plan flow cannot reach. */
export function seedBatch(
  database: Setup["database"],
  userId: number,
  options: { name?: string; containers?: number; state?: string } = {},
) {
  const {
    name = "Example seeded",
    containers = 1,
    state = "planned_prep",
  } = options;
  const stamp = "2026-01-01T00:00:00.000Z";
  const id = (sql: string, ...values: unknown[]) =>
    Number(database.prepare(sql).run(...values).lastInsertRowid);
  const foodId = id(
    "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (?, ?, 600, 'estimated')",
    userId,
    `${name} batch`,
  );
  database
    .prepare(
      "INSERT OR IGNORE INTO plan_weeks (user_id, start_day, created_at) VALUES (?, '2026-01-04', ?)",
    )
    .run(userId, stamp);
  const weekId = database
    .prepare(
      "SELECT id FROM plan_weeks WHERE user_id = ? AND start_day = '2026-01-04'",
    )
    .pluck()
    .get(userId);
  const recipeId = id(
    "INSERT INTO recipes (user_id, name, slot, containers, created_at, updated_at) VALUES (?, ?, 'Lunch', ?, ?, ?)",
    userId,
    name,
    containers,
    stamp,
    stamp,
  );
  const batchId = id(
    "INSERT INTO prep_batches (user_id, week_id, recipe_id, recipe_revision, recipe_name, slot, scale, containers, food_id, prep_day, week_revision, mutation_id, request_hash, created_at) VALUES (?, ?, ?, 1, ?, 'Lunch', 1, ?, ?, '2026-01-04', 1, ?, ?, ?)",
    userId,
    weekId,
    recipeId,
    name,
    containers,
    foodId,
    crypto.randomUUID(),
    "d".repeat(64),
    stamp,
  );
  const containerIds = Array.from({ length: containers }, (_, index) =>
    id(
      "INSERT INTO prep_containers (user_id, batch_id, number, state) VALUES (?, ?, ?, ?)",
      userId,
      batchId,
      index + 1,
      state,
    ),
  );
  return { foodId, batchId, containerIds };
}

export async function buyBatch(person: Person, batchId: number) {
  const bought = await json(person, "/api/plan/batch/bought", {
    batch_id: batchId,
    mutation_id: crypto.randomUUID(),
  });
  assert.equal(bought.status, 201);
}
