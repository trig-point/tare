import type { Database } from "better-sqlite3";
import { listPrepBatchInputs } from "../../src/queries/prep/list-prep-batch-inputs.ts";

const created = "2026-01-01T00:00:00.000Z";

/** A planned batch owned by `userId` with one stored input per entry, in position order. */
export function seedBatchInputs(
  database: Database,
  userId: number,
  inputs: { food: number; servings: number }[],
) {
  const insert = (sql: string, ...values: unknown[]) =>
    Number(database.prepare(sql).run(...values).lastInsertRowid);
  const count = Number(
    database
      .prepare("SELECT count(*) FROM plan_weeks WHERE user_id = ?")
      .pluck()
      .get(userId),
  );
  const start = new Date(Date.UTC(2026, 0, 4 + count * 7))
    .toISOString()
    .slice(0, 10);
  const week = insert(
    "INSERT INTO plan_weeks (user_id, start_day, created_at) VALUES (?, ?, ?)",
    userId,
    start,
    created,
  );
  const recipe = insert(
    "INSERT INTO recipes (user_id, name, slot, containers, created_at, updated_at) VALUES (?, ?, 'Lunch', 1, ?, ?)",
    userId,
    `Synthetic lunch ${count}`,
    created,
    created,
  );
  const container = insert(
    "INSERT INTO foods (user_id, name, provenance) VALUES (?, ?, 'label')",
    userId,
    `Synthetic container ${count}`,
  );
  const id = insert(
    "INSERT INTO prep_batches (user_id, week_id, recipe_id, recipe_revision, recipe_name, slot, scale, containers, food_id, prep_day, week_revision, mutation_id, request_hash, created_at) VALUES (?, ?, ?, 1, ?, 'Lunch', 1, 1, ?, ?, 1, ?, ?, ?)",
    userId,
    week,
    recipe,
    `Synthetic lunch ${count}`,
    container,
    start,
    crypto.randomUUID(),
    "0".repeat(64),
    created,
  );
  inputs.forEach((input, position) =>
    insert(
      "INSERT INTO prep_batch_inputs (user_id, batch_id, position, food_id, servings, food_name, amount_text) VALUES (?, ?, ?, ?, ?, ?, ?)",
      userId,
      id,
      position,
      input.food,
      input.servings,
      `Input ${position}`,
      `${input.servings} serving`,
    ),
  );
  return {
    id,
    inputs: listPrepBatchInputs(database, { user_id: userId, batch_id: id }),
  };
}
