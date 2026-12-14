import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { applyMigrations } from "../src/db.ts";
import { test } from "./support/hang-ceiling.ts";
import { seedBatch } from "./support/prep-batch.ts";

const stamp = "2026-01-01T00:00:00.000Z";

test("0082 keeps existing containers and skips only open items that hold a batch food", (context) => {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  context.after(() => database.close());
  const directory = mkdtempSync(join(tmpdir(), "tare-container-links-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(new URL("../migrations/", import.meta.url), directory, {
    recursive: true,
  });
  rmSync(join(directory, "0082_prep_container_links.sql"));
  applyMigrations(database, pathToFileURL(directory + sep));

  database
    .prepare(
      "INSERT INTO users (id, username, timezone, created_at) VALUES (1, 'example-person', 'UTC', ?)",
    )
    .run(stamp);
  const { foodId: batchFood } = seedBatch(database, 1, { containers: 2 });
  database
    .prepare("UPDATE prep_containers SET revision = 3 WHERE id = 1")
    .run();
  const soup = Number(
    database
      .prepare(
        "INSERT INTO foods (user_id, name, kcal, provenance) VALUES (1, 'Example soup', 100, 'estimated')",
      )
      .run().lastInsertRowid,
  );
  const item = database.prepare(
    "INSERT INTO planned_items (user_id, day, food_id, servings, state, created_at, updated_at) VALUES (1, '2026-01-05', ?, 1, ?, ?, ?)",
  );
  for (const [foodId, state] of [
    [batchFood, "planned"],
    [batchFood, "eaten"],
    [batchFood, "skipped"],
    [soup, "planned"],
  ] as const)
    item.run(foodId, state, stamp, stamp);

  applyMigrations(database, new URL("../migrations/", import.meta.url));

  assert.deepEqual(
    database
      .prepare(
        "SELECT id, number, state, revision, planned_item_id, spoil_by FROM prep_containers ORDER BY id",
      )
      .raw()
      .all(),
    [
      [1, 1, "planned_prep", 3, null, null],
      [2, 2, "planned_prep", 1, null, null],
    ],
  );
  assert.deepEqual(
    database
      .prepare("SELECT state, revision FROM planned_items ORDER BY id")
      .raw()
      .all(),
    [
      ["skipped", 2],
      ["eaten", 1],
      ["skipped", 1],
      ["planned", 1],
    ],
  );
  assert.deepEqual(database.pragma("foreign_key_check"), []);
  // The new CHECKs hold: a fridge container needs a spoil-by day.
  assert.throws(
    () =>
      database.exec("UPDATE prep_containers SET state = 'fridge' WHERE id = 1"),
    /CHECK constraint failed/,
  );
});
