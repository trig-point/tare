import type { Database } from "better-sqlite3";

/** An owned food that a planned batch uses as its per-container food, with the rows that need. */
export function containerFood(database: Database, userId: number): number {
  const created = "2026-01-01T00:00:00.000Z";
  const food = database
    .prepare(
      "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, protein_g, provenance) VALUES (?, 'Synthetic container', 1, 'container', 500, 40, 'estimated')",
    )
    .run(userId).lastInsertRowid;
  const week = database
    .prepare(
      "INSERT INTO plan_weeks (user_id, start_day, created_at) VALUES (?, '2026-01-04', ?)",
    )
    .run(userId, created).lastInsertRowid;
  const recipe = database
    .prepare(
      "INSERT INTO recipes (user_id, name, slot, containers, created_at, updated_at) VALUES (?, 'Synthetic lunch', 'Lunch', 1, ?, ?)",
    )
    .run(userId, created, created).lastInsertRowid;
  database
    .prepare(
      "INSERT INTO prep_batches (user_id, week_id, recipe_id, recipe_revision, recipe_name, slot, scale, containers, food_id, prep_day, week_revision, mutation_id, request_hash, created_at) VALUES (?, ?, ?, 1, 'Synthetic lunch', 'Lunch', 1, 1, ?, '2026-01-04', 1, ?, ?, ?)",
    )
    .run(
      userId,
      week,
      recipe,
      food,
      crypto.randomUUID(),
      "0".repeat(64),
      created,
    );
  return Number(food);
}
