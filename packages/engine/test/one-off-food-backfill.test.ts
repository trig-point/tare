import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { applyMigrations, openDatabase } from "../src/db.ts";
import { searchOwnFoods } from "../src/queries/search-own-foods.ts";
import { test } from "./support/hang-ceiling.ts";

test("0089 saves one food per unlinked entry name and links the entries", (context) => {
  const connection = openDatabase(":memory:");
  context.after(connection.close);
  const { database } = connection;
  const directory = mkdtempSync(join(tmpdir(), "tare-one-off-foods-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(new URL("../migrations/", import.meta.url), directory, {
    recursive: true,
  });
  rmSync(join(directory, "0089_backfill_one_off_foods.sql"));
  database.pragma("foreign_keys = OFF");
  for (const { name } of database
    .prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all())
    database.exec(`DROP TABLE "${name.replaceAll('"', '""')}"`);
  database.pragma("foreign_keys = ON");
  applyMigrations(database, pathToFileURL(directory + sep));

  const stamp = "2026-01-01T00:00:00.000Z";
  const addUser = database.prepare(
    "INSERT INTO users (id, username, timezone, created_at) VALUES (?, ?, 'UTC', ?)",
  );
  addUser.run(1, "example-person", stamp);
  addUser.run(2, "example-other", stamp);
  database.exec(
    "INSERT INTO foods (user_id, id, name, serving_size, serving_unit, kcal, provenance) VALUES (1, 10, 'Example Oat Cup', 1, 'cup', 200, 'label'), (2, 11, 'Example Soup Mix', 1, 'cup', 300, 'label')",
  );
  database
    .prepare(
      "INSERT INTO regular_meals (user_id, food_id, restaurant, baseline, archived_at, created_at) VALUES (2, 11, 'Example cafe', 'menu', ?, ?)",
    )
    .run(stamp, stamp);
  database
    .prepare(
      "INSERT INTO source_foods (id, source, source_key, name, provenance, fetched_at) VALUES (20, 'usda', 'example-key', 'Example Rice', 'verified', ?)",
    )
    .run(stamp);
  const addEntry = database.prepare(
    "INSERT INTO intake_entries (user_id, id, client_id, name, source_food_id, servings, eaten_at, day, kcal, protein_g, provenance, packaged_food, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  type Entry = [number, number, string, string, number, number | null, number];
  const entries: Entry[] = [
    [1, 101, "example berry bar", "2026-01-01", 100, null, 0],
    [1, 102, "  Example Berry Bar ", "2026-01-02", 120, null, 1],
    [1, 103, "EXAMPLE OAT CUP", "2026-01-02", 210, null, 0],
    [1, 104, "Example Rice", "2026-01-02", 130, 20, 0],
    [2, 201, "Example Berry Bar", "2026-01-01", 90, null, 0],
    [2, 202, "Example Oat Cup", "2026-01-01", 190, null, 0],
    [2, 203, "example soup mix", "2026-01-01", 80, null, 0],
  ];
  for (const [userId, id, name, day, kcal, sourceFoodId, packaged] of entries)
    addEntry.run(
      ...[userId, id, `example-${id}`, name, sourceFoodId, sourceFoodId && 1],
      ...[`${day}T12:00:00.000Z`, day, kcal, kcal / 10],
      ...[sourceFoodId ? "verified" : "estimated", packaged, stamp, stamp],
    );
  database
    .prepare("UPDATE days SET signed_off_at = ? WHERE user_id = 1")
    .run(stamp);
  const allRows = (table: string) =>
    database.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).raw().all();
  const entriesBefore = allRows("intake_entries");
  const daysBefore = allRows("days");

  applyMigrations(database);

  assert.deepEqual(
    database
      .prepare("SELECT user_id, count(*) FROM foods GROUP BY user_id")
      .raw()
      .all(),
    [
      [1, 2],
      [2, 4],
    ],
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT entry.id, foods.user_id, foods.name, foods.serving_unit, foods.kcal, foods.protein_g, foods.provenance, foods.source FROM intake_entries AS entry LEFT JOIN foods ON foods.id = entry.food_id ORDER BY entry.id",
      )
      .raw()
      .all(),
    [
      [
        101,
        1,
        "Example Berry Bar",
        "serving",
        120,
        12,
        "label",
        "Package label",
      ],
      [
        102,
        1,
        "Example Berry Bar",
        "serving",
        120,
        12,
        "label",
        "Package label",
      ],
      [103, 1, "Example Oat Cup", "cup", 200, null, "label", null],
      [104, null, null, null, null, null, null, null],
      [201, 2, "Example Berry Bar", "serving", 90, 9, "estimated", null],
      [202, 2, "Example Oat Cup", "serving", 190, 19, "estimated", null],
      [203, 2, "example soup mix", "serving", 80, 8, "estimated", null],
    ],
  );
  // Column 3 is food_id, the only entry column the backfill may change.
  const withoutFood = (rows: unknown[]) =>
    rows.map((row) => (row as unknown[]).toSpliced(3, 1));
  assert.deepEqual(
    withoutFood(allRows("intake_entries")),
    withoutFood(entriesBefore),
  );
  assert.deepEqual(allRows("days"), daysBefore);
  const found = searchOwnFoods(database, {
    user_id: 1,
    words: JSON.stringify(["berry"]),
    phrase: "berry",
  });
  assert.deepEqual(
    found.map((food) => food.name),
    ["Example Berry Bar"],
  );
});
