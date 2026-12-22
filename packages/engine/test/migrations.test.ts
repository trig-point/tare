import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { applyMigrations, openDatabase } from "../src/db.ts";

const migrations = new URL("../migrations/", import.meta.url);
const nextNumber =
  Math.max(
    ...readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .map((name) => Number(name.split("_")[0])),
  ) + 1;
const pendingName = (suffix: string) =>
  `${String(nextNumber + 1).padStart(4, "0")}_${suffix}`;

function fixture(context: TestContext, persistent = false) {
  const directory = mkdtempSync(join(tmpdir(), "tare-rebuild-"));
  const connection = openDatabase(
    persistent ? join(directory, "race.sqlite") : ":memory:",
  );
  const other = persistent
    ? openDatabase(join(directory, "race.sqlite"))
    : undefined;
  context.after(() => {
    other?.close();
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  });
  cpSync(migrations, directory, { recursive: true });
  writeFileSync(
    join(directory, `${String(nextNumber).padStart(4, "0")}_seed.sql`),
    `
    CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
    INSERT INTO parent VALUES (1, 'Sample');
    INSERT INTO child VALUES (1, 1);
  `,
  );
  const folder = pathToFileURL(directory + sep);
  applyMigrations(connection.database, folder);
  return { database: connection.database, directory, folder, other };
}

const rebuild = `-- tare:rebuild
CREATE TABLE replacement (id INTEGER PRIMARY KEY, label TEXT, added TEXT);
INSERT INTO replacement (id, label) SELECT id, label FROM parent;
DROP TABLE parent;
ALTER TABLE replacement RENAME TO parent;
`;

test("orphaned rebuild rolls back schema, rows and record and restores foreign keys", (context) => {
  const { database, directory, folder } = fixture(context);
  const before = database
    .prepare("SELECT name, sql FROM sqlite_schema ORDER BY name")
    .all();
  writeFileSync(
    join(directory, pendingName("rebuild.sql")),
    `${rebuild}DELETE FROM parent;`,
  );
  assert.throws(
    () => applyMigrations(database, folder),
    new RegExp(`${pendingName("rebuild.sql").replaceAll(".", "\\.")}.*child`),
  );
  assert.deepEqual(
    database.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all(),
    before,
  );
  assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
    { id: 1, label: "Sample" },
  ]);
  assert.deepEqual(database.prepare("SELECT * FROM child").all(), [
    { id: 1, parent_id: 1 },
  ]);
  assert.equal(
    database
      .prepare("SELECT name FROM schema_migrations WHERE name = ?")
      .get(pendingName("rebuild.sql")),
    undefined,
  );
  assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
});

test("clean rebuild preserves populated rows and restores foreign keys", (context) => {
  const { database, directory, folder } = fixture(context);
  writeFileSync(join(directory, pendingName("rebuild.sql")), rebuild);
  applyMigrations(database, folder);
  assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
    { id: 1, label: "Sample", added: null },
  ]);
  assert.deepEqual(database.prepare("SELECT * FROM child").all(), [
    { id: 1, parent_id: 1 },
  ]);
  assert.deepEqual(database.pragma("foreign_key_check"), []);
  assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
  const changes = database.prepare("SELECT total_changes() AS count").get();
  applyMigrations(database, folder);
  assert.deepEqual(
    database.prepare("SELECT total_changes() AS count").get(),
    changes,
  );
});

test("fresh database replays every real migration and second run is a no-op", (context) => {
  const connection = openDatabase(":memory:");
  context.after(connection.close);
  const files = readdirSync(new URL("../migrations/", import.meta.url))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  assert.ok(files.length > 0);
  const recorded = () =>
    connection.database
      .prepare("SELECT name, content_hash FROM schema_migrations ORDER BY name")
      .all() as { name: string; content_hash: string }[];
  const before = recorded();
  assert.deepEqual(
    before.map((row) => row.name),
    files,
  );
  assert.ok(before.every((row) => row.content_hash.length === 64));
  const changes = connection.database
    .prepare("SELECT total_changes() AS count")
    .get();
  applyMigrations(connection.database);
  assert.deepEqual(recorded(), before);
  assert.deepEqual(
    connection.database.prepare("SELECT total_changes() AS count").get(),
    changes,
  );
});

test("unmarked migration rolls back the whole file on statement failure", (context) => {
  const { database, directory, folder } = fixture(context);
  writeFileSync(
    join(directory, pendingName("bad.sql")),
    "CREATE TABLE partial (id INTEGER); INSERT INTO parent VALUES (2, 'Other'); INVALID SQL;",
  );
  assert.throws(() => applyMigrations(database, folder), /syntax error/);
  assert.equal(
    database
      .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
      .get("partial"),
    undefined,
  );
  assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
    { id: 1, label: "Sample" },
  ]);
  assert.equal(
    database
      .prepare("SELECT name FROM schema_migrations WHERE name = ?")
      .get(pendingName("bad.sql")),
    undefined,
  );
  assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
});

test("malformed rebuild rolls back and restores foreign keys", (context) => {
  const { database, directory, folder } = fixture(context);
  writeFileSync(
    join(directory, pendingName("bad.sql")),
    `${rebuild}INVALID SQL;`,
  );
  assert.throws(() => applyMigrations(database, folder), /syntax error/);
  assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
    { id: 1, label: "Sample" },
  ]);
  assert.equal(
    database
      .prepare("SELECT name FROM schema_migrations WHERE name = ?")
      .get(pendingName("bad.sql")),
    undefined,
  );
  assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
});

for (const marked of [false, true]) {
  test(`concurrent application is rechecked inside the transaction (rebuild=${marked})`, (context) => {
    const { database, directory, folder, other } = fixture(context, true);
    assert.ok(other);
    writeFileSync(
      join(directory, pendingName("race.sql")),
      marked ? rebuild : "CREATE TABLE raced (id INTEGER);",
    );
    const original = database.transaction.bind(database);
    let interleaved = false;
    context.mock.method(database, "transaction", (callback: () => unknown) => {
      if (!interleaved) {
        interleaved = true;
        applyMigrations(other.database, folder);
      }
      return original(callback);
    });
    assert.doesNotThrow(() => applyMigrations(database, folder));
    assert.equal(interleaved, true);
    assert.deepEqual(
      database
        .prepare("SELECT name FROM schema_migrations WHERE name = ?")
        .all(pendingName("race.sql")),
      [{ name: pendingName("race.sql") }],
    );
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
  });
}

for (const marker of [
  "\uFEFF-- tare:rebuild",
  "-- tare:rebuild\r",
  "  -- tare:rebuild  ",
]) {
  test(`normalized rebuild marker ${JSON.stringify(marker)} preserves rows`, (context) => {
    const { database, directory, folder } = fixture(context);
    writeFileSync(
      join(directory, pendingName("marker.sql")),
      rebuild.replace("-- tare:rebuild", marker),
    );
    assert.doesNotThrow(() => applyMigrations(database, folder));
    assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
      { id: 1, label: "Sample", added: null },
    ]);
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
  });
}

for (const marker of [
  "--tare:rebuild",
  "-- TARE:REBUILD",
  "-- tare:rebuild extra",
]) {
  test(`malformed rebuild marker ${marker} names the file`, (context) => {
    const { database, directory, folder } = fixture(context);
    writeFileSync(
      join(directory, pendingName("marker.sql")),
      `${marker}\nCREATE TABLE skipped_marker (id INTEGER);`,
    );
    assert.throws(
      () => applyMigrations(database, folder),
      new RegExp(
        `Invalid rebuild marker.*${pendingName("marker.sql").replaceAll(".", "\\.")}`,
      ),
    );
    assert.equal(
      database
        .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
        .get("skipped_marker"),
      undefined,
    );
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
  });
}

test("a rebuild marker on line two keeps ordinary foreign-key enforcement", (context) => {
  const { database, directory, folder } = fixture(context);
  writeFileSync(join(directory, pendingName("marker.sql")), `\n${rebuild}`);
  assert.throws(
    () => applyMigrations(database, folder),
    /FOREIGN KEY constraint failed/,
  );
  assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
    { id: 1, label: "Sample" },
  ]);
  assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
});

test("pending rebuild inside a caller transaction fails naming the file", (context) => {
  const { database, directory, folder } = fixture(context);
  writeFileSync(join(directory, pendingName("nested.sql")), rebuild);
  database.transaction(() => {
    assert.throws(
      () => applyMigrations(database, folder),
      new RegExp(
        `${pendingName("nested.sql").replaceAll(".", "\\.")}.*inside.*transaction`,
      ),
    );
    assert.equal(database.inTransaction, true);
    assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
      { id: 1, label: "Sample" },
    ]);
    assert.equal(
      database
        .prepare("SELECT name FROM schema_migrations WHERE name = ?")
        .get(pendingName("nested.sql")),
      undefined,
    );
    assert.equal(database.pragma("foreign_keys", { simple: true }), 1);
  })();
});

test("clean rebuild restores disabled foreign-key enforcement", (context) => {
  const { database, directory, folder } = fixture(context);
  database.pragma("foreign_keys = OFF");
  writeFileSync(join(directory, pendingName("disabled.sql")), rebuild);
  applyMigrations(database, folder);
  assert.deepEqual(database.prepare("SELECT * FROM parent").all(), [
    { id: 1, label: "Sample", added: null },
  ]);
  assert.equal(database.pragma("foreign_keys", { simple: true }), 0);
});

test("0028 and 0042 keep stored signals, allow water and reject unknown metrics", (context) => {
  const { database, folder } = fixture(context);
  database.exec(`DELETE FROM schema_migrations WHERE name IN ('0028_oura_daily_scores.sql', '0042_water_signal.sql');
    ALTER TABLE oura_connections DROP COLUMN scores_backfilled_at;
    INSERT INTO users (id, username, timezone, created_at) VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO daily_signals VALUES (1, '2026-01-01', 'readiness', 80, 'oura', '2026-01-01T00:00:00.000Z');`);
  applyMigrations(database, folder);
  const insert = database.prepare(
    "INSERT INTO daily_signals VALUES (1, '2026-01-01', ?, 1, 'oura', '2026-01-01T00:00:00.000Z')",
  );
  insert.run("stress_summary");
  insert.run("water");
  assert.throws(() => insert.run("unknown"), /CHECK constraint/);
  assert.deepEqual(
    database.prepare("SELECT * FROM daily_signals ORDER BY metric").raw().all(),
    ["readiness", "stress_summary", "water"].map((metric, index) => [
      ...[1, "2026-01-01", metric, index ? 1 : 80, "oura"],
      "2026-01-01T00:00:00.000Z",
    ]),
  );
});

test("0030 keeps every stored session and its keys", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "tare-0030-"));
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  context.after(() => {
    database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const copy = (upTo: number) => {
    for (const name of readdirSync(migrations).filter(
      (name) => name.endsWith(".sql") && Number(name.split("_")[0]) <= upTo,
    ))
      cpSync(new URL(name, migrations), join(folder, name));
  };
  copy(29);
  applyMigrations(database, pathToFileURL(folder + sep));
  database.exec(`INSERT INTO users (id, username, timezone, created_at) VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO activity_sessions VALUES (7, 1, 'example-client', '2026-01-01T06:00:00.000Z', '2026-01-01', 30, 'run', 210, 'oura', 'example-record', '2026-01-01T07:00:00.000Z');`);
  const sessions = () =>
    database
      .prepare(
        "SELECT id, user_id, client_id, started_at, day, duration_minutes, kind, calories, source, source_record_id, created_at FROM activity_sessions",
      )
      .all();
  const before = sessions();
  copy(30);
  applyMigrations(database, pathToFileURL(folder + sep));
  assert.deepEqual(sessions(), before);
  assert.throws(
    () =>
      database.exec(
        "INSERT INTO activity_sessions (user_id, client_id, started_at, day, duration_minutes, kind, source, created_at) VALUES (1, 'example-client', '2026-01-02T06:00:00.000Z', '2026-01-02', 20, 'walk', 'manual', '2026-01-02T07:00:00.000Z')",
      ),
    /UNIQUE/,
  );
});

test("0038 numbers earlier local rejections and dates earlier deliveries", (context) => {
  const folder = mkdtempSync(join(tmpdir(), "tare-0038-"));
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  context.after(() => {
    database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const copy = (upTo: number) => {
    for (const name of readdirSync(migrations).filter(
      (name) => name.endsWith(".sql") && Number(name.split("_")[0]) <= upTo,
    ))
      cpSync(new URL(name, migrations), join(folder, name));
  };
  copy(37);
  applyMigrations(database, pathToFileURL(folder + sep));
  const request = (id: string, state: string, attempts: number) =>
    `INSERT INTO pantry_requests (id, user_id, generation, client_id, reference_kind, reference_id, product_id, stock_unit_id, quantity_per_serving, quantity, state, reason, attempt_count, created_at)
      VALUES ('${id}', 1, 1, '${id}', 'food', 1, 7, 2, 0.5, 1, '${state}', ${state === "rejected" ? "'unit_mismatch'" : "NULL"}, ${attempts}, '2026-01-01T00:00:00.000Z');`;
  const delivered = "00000000-0000-4000-8000-000000000001";
  const rejected = "00000000-0000-4000-8000-000000000002";
  database.exec(`INSERT INTO users (id, username, timezone, created_at) VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    ${request(delivered, "delivered", 1)}
    ${request(rejected, "rejected", 0)}
    INSERT INTO pantry_attempts VALUES ('${delivered}', 1, 'token', 'confirmed', NULL, NULL, '[]', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:01.000Z');`);
  copy(38);
  applyMigrations(database, pathToFileURL(folder + sep));
  assert.deepEqual(
    [
      database
        .prepare(
          "SELECT id, attempt_count, resolved_at FROM pantry_requests ORDER BY id",
        )
        .all(),
      database
        .prepare(
          "SELECT request_id, number, kind, finished_at FROM pantry_attempts ORDER BY request_id",
        )
        .all(),
    ],
    [
      [
        {
          id: delivered,
          attempt_count: 1,
          resolved_at: "2026-01-02T00:00:01.000Z",
        },
        { id: rejected, attempt_count: 1, resolved_at: null },
      ],
      [
        {
          request_id: delivered,
          number: 1,
          kind: "network",
          finished_at: "2026-01-02T00:00:01.000Z",
        },
        {
          request_id: rejected,
          number: 1,
          kind: "local_rejection",
          finished_at: null,
        },
      ],
    ],
  );
});

test("0058 keeps every stored set and allows a pin", (context) => {
  const database = new Database(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "tare-pin-"));
  context.after(() => {
    database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  cpSync(migrations, folder, { recursive: true });
  const migration = "0058_activity_set_pin.sql";
  rmSync(join(folder, migration));
  const before = pathToFileURL(folder + sep);
  database.pragma("foreign_keys = ON");
  applyMigrations(database, before);
  database.exec(`
    INSERT INTO users (id, username, timezone, created_at)
      VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO activity_sessions (id, user_id, timing, day, kind, source, created_at)
      VALUES (1, 1, 'date_only', '2026-01-01', 'strength', 'manual', '2026-01-01T00:00:00.000Z');
    INSERT INTO activity_sets VALUES
      (1, 1, 1, 'Row', 'warmup', 10, 20, 'kg', NULL, NULL, NULL, NULL, 'first'),
      (1, 1, 2, 'Squat', 'working', 8, 22.68, 'lb', NULL, 3, 4, 'Slow', NULL),
      (1, 1, 3, 'Plank', 'working', NULL, NULL, NULL, 60, NULL, NULL, NULL, NULL);
  `);
  const sets = () => database.prepare("SELECT * FROM activity_sets").all();
  const stored = sets();
  cpSync(new URL(migration, migrations), join(folder, migration));
  applyMigrations(database, before);
  assert.deepEqual(sets(), stored);
  database.exec(
    "INSERT INTO activity_sets (user_id, session_id, set_index, exercise, load_kg, load_unit) VALUES (1, 1, 4, 'Pulldown', 10, 'pin')",
  );
});

test("0055 tags archived menu history and leaves sign-off and calories intact", (context) => {
  const database = new Database(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "tare-eating-out-"));
  context.after(() => {
    database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  cpSync(migrations, folder, { recursive: true });
  const migration = "0055_eating_out.sql";
  // Later migrations may read 0055's columns, so they run after it as on a real database.
  for (const name of readdirSync(folder))
    if (name >= migration) rmSync(join(folder, name));
  const before = pathToFileURL(folder + sep);
  database.pragma("foreign_keys = ON");
  applyMigrations(database, before);

  const instant = "2026-01-01T00:00:00.000Z";
  database.exec(`
    INSERT INTO users (id, username, timezone, created_at)
      VALUES (1, 'example-person', 'UTC', '${instant}');
    INSERT INTO orders (id, user_id, service, delivery_date, status, created_at)
      VALUES (1, 1, 'Example delivery', '2026-01-01', 'processed', '${instant}');
    INSERT INTO order_meals (id, user_id, order_id, name, quantity, updated_at)
      VALUES (1, 1, 1, 'Example bowl', 1, '${instant}');
    INSERT INTO foods (id, user_id, name, kcal, provenance)
      VALUES (1, 1, 'Example menu', 500, 'label'), (2, 1, 'Example label', 500, 'label'),
        (3, 1, 'Example blank', 500, 'label'), (4, 1, 'Example estimate', 500, 'estimated'),
        (5, 1, 'Example linked', 500, 'label'), (6, 1, 'Example order food', 500, 'label');
    INSERT INTO source_foods (id, source, source_key, name, provenance, fetched_at)
      VALUES (1, 'usda', 'example', 'Example catalog food', 'verified', '${instant}');
    UPDATE foods SET source_food_id = 1 WHERE id = 5;
    UPDATE foods SET service = 'Example delivery', meal_name = 'Example meal' WHERE id = 6;
    INSERT INTO regular_meals (user_id, food_id, restaurant, baseline, archived_at, created_at)
      VALUES (1, 1, 'Example cafe', 'menu', '${instant}', '${instant}'),
        (1, 2, 'Example cafe', 'label', NULL, '${instant}'),
        (1, 3, char(9,32), 'menu', NULL, '${instant}'),
        (1, 4, 'Example cafe', 'estimate', NULL, '${instant}'),
        (1, 5, 'Example cafe', 'menu', NULL, '${instant}'),
        (1, 6, 'Example cafe', 'menu', NULL, '${instant}');
    WITH examples(id, client_id, food_id) AS (
      VALUES (1, 'archived', 1), (2, 'label', 2), (3, 'blank', 3), (4, 'order', 1), (5, 'reused', 1),
        (6, 'meal-part:legacy-log', 4), (7, 'catalog-copy', 5), (8, 'order-food', 6),
        (9, 'meal-part:00000000-0000-4000-8000-000000000001:1', 1)
    )
    INSERT INTO intake_entries (id, user_id, client_id, food_id, servings, eaten_at, day, kcal, provenance, created_at, updated_at)
      SELECT id, 1, client_id, food_id, 1, '${instant}', '2026-01-01', 500, 'label', '${instant}', '${instant}' FROM examples;
    INSERT INTO meal_actions (user_id, mutation_id, order_meal_id, action, intake_entry_id, result, created_at)
      VALUES (1, 'order', 1, 'ate', 4, '{}', '${instant}'),
        (1, 'reused', 1, 'ate', 5, '{}', '2025-12-31T00:00:00.000Z'),
        (1, 'stale-mutation', 1, 'ate', 6, '{}', '${instant}'),
        (1, 'meal-part:legacy-log', 1, 'ate', 7, '{}', '${instant}');
    INSERT INTO meal_receipts (user_id, client_id, part_key, request_hash, part_count, created_at)
      VALUES (1, 'example-parts', '00000000-0000-4000-8000-000000000001', printf('%064d', 0), 1, '${instant}');
    UPDATE days SET signed_off_at = '${instant}';
  `);
  cpSync(migrations, folder, { recursive: true });
  applyMigrations(database, before);

  const snapshot = database
    .prepare(
      "SELECT eating_out, kcal_basis, kcal FROM intake_entries ORDER BY id",
    )
    .raw();
  assert.deepEqual(
    snapshot.all(),
    [1, 0, 0, 0, 1, 1, 0, 0, 0].map((tag) => [tag, "legacy", 500]),
  );
  assert.equal(
    database.prepare("SELECT signed_off_at FROM days").pluck().get(),
    instant,
  );
  const marker = database
    .prepare("SELECT eating_out_started_at FROM install")
    .pluck();
  const activation = String(marker.get());
  assert.equal(new Date(activation).toISOString(), activation);
});
function upgrade(context: TestContext, through: number, file = ":memory:") {
  const folder = mkdtempSync(join(tmpdir(), "tare-grocery-orders-"));
  const path = file === ":memory:" ? file : join(folder, file);
  const database = new Database(path);
  context.after(() => {
    database.close();
    rmSync(folder, { recursive: true, force: true });
  });
  for (const name of readdirSync(migrations).filter(
    (name) => Number(name.split("_")[0]) <= through,
  ))
    cpSync(new URL(name, migrations), join(folder, name));
  applyMigrations(database, pathToFileURL(folder + sep));
  return database;
}

test("0061 adds a null restore cutoff and preserves the existing nonce", (context) => {
  const database = upgrade(context, 60);
  database.exec(
    "UPDATE grocery_restore_nonce SET nonce = 'example-0060-nonce'",
  );
  applyMigrations(database);
  const restore = database.prepare(
    "SELECT nonce, restored_at FROM grocery_restore_nonce",
  );
  assert.deepEqual(restore.get(), {
    nonce: "example-0060-nonce",
    restored_at: null,
  });
});
test("0066 upgrades a file database and preserves the order", (context) => {
  const database = upgrade(context, 65, "upgrade.sqlite");
  database.exec(`
    INSERT INTO users (username, timezone, created_at) VALUES ('example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO grocery_orders (user_id, issuer, source_order_id, payload_hash, created_at, updated_at)
    SELECT id, 'doordash', 'example-order', 'example-hash', created_at, created_at FROM users;
  `);
  applyMigrations(database);
  const row = database.prepare("SELECT source_order_id FROM grocery_orders");
  assert.deepEqual(row.pluck().all(), ["example-order"]);
  const tables = `SELECT name FROM sqlite_schema WHERE name GLOB 'grocery_freeze*'
    AND type = 'table' ORDER BY name`;
  const names = ["_lines", "_plans", "s"].map(
    (suffix) => `grocery_freeze${suffix}`,
  );
  assert.deepEqual(database.prepare(tables).pluck().all(), names);
  assert.deepEqual(database.pragma("foreign_key_check"), []);
});
test("0069 leaves stored foods without a restaurant and rejects a blank one", (context) => {
  const database = upgrade(context, 68);
  database.exec(`
    INSERT INTO users (username, timezone, created_at) VALUES ('example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO foods (user_id, name, provenance) SELECT id, 'Example bowl', 'label' FROM users;
  `);
  applyMigrations(database);
  const restaurants = database.prepare("SELECT restaurant FROM foods").pluck();
  assert.deepEqual(restaurants.all(), [null]);
  const mark = database.prepare("UPDATE foods SET restaurant = ?");
  for (const blank of ["", " Example Grill"])
    assert.throws(() => mark.run(blank), /CHECK constraint failed/);
});

test("0070 keeps saved foods and enforces one food per owner and barcode", (context) => {
  const database = upgrade(context, 69);
  database.exec(`
    INSERT INTO users (id, username, timezone, created_at)
    VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z'),
           (2, 'other-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO foods (user_id, id, name, provenance)
    VALUES (1, 1, 'Example bowl', 'label'), (1, 2, 'Example drink', 'label'),
           (2, 3, 'Example cake', 'label');
  `);
  applyMigrations(database);
  const barcode = "2001234567893";
  const insert = database.prepare(
    "INSERT INTO food_barcodes VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z')",
  );
  insert.run(1, 1, barcode);
  assert.throws(() => insert.run(1, 2, barcode), /UNIQUE constraint failed/);
  assert.throws(
    () => insert.run(2, 2, barcode),
    /FOREIGN KEY constraint failed/,
  );
  insert.run(2, 3, barcode);
  insert.run(1, 1, "0299123456782");
  database.exec("DELETE FROM foods WHERE id = 1");
  assert.deepEqual(
    database.prepare("SELECT user_id FROM food_barcodes").pluck().all(),
    [2],
  );
});

test("0071 gives existing pending stock adds distinct markers", (context) => {
  const database = upgrade(context, 70);
  database.exec(`
    INSERT INTO users (username, timezone, created_at)
    VALUES ('example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO foods (user_id, name, provenance)
    SELECT id, 'Example bowl', 'label' FROM users;
    INSERT INTO grocery_requests (
      user_id, mutation_id, plan_hash, plan, generation, url, username, restore_nonce,
      food_id, food_fingerprint, state, created_at, updated_at
    )
    SELECT user_id, '00000000-0000-4000-8000-00000000000' || suffix,
           hex(zeroblob(32)), '{}', 1, 'https://pantry.example.com', 'example-person', 'fixture',
           id, hex(zeroblob(32)), 'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    FROM foods CROSS JOIN (SELECT 1 AS suffix UNION ALL SELECT 2);
    INSERT INTO grocery_steps (request_id, number, kind, state, updated_at)
    SELECT id, 1, 'stock_add', 'pending', updated_at FROM grocery_requests;
  `);
  applyMigrations(database);
  const markers = database
    .prepare("SELECT stock_marker FROM grocery_steps")
    .pluck()
    .all();
  assert.equal(markers.length, 2);
  for (const marker of markers)
    assert.match(String(marker), /^tare-[0-9a-f-]{36}$/);
  assert.equal(new Set(markers).size, 2);
});

test("0079 keeps stored plan days and settings and enforces the payer link", (context) => {
  const database = upgrade(context, 78);
  database.exec(`
    INSERT INTO users (id, username, timezone, created_at)
    VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO plan_settings (user_id, keep_days) VALUES (1, 6);
    INSERT INTO plan_weeks (id, user_id, start_day, created_at)
    VALUES (1, 1, '2026-01-04', '2026-01-01T00:00:00.000Z');
    INSERT INTO plan_week_days (user_id, week_id, day, free, budget_use)
    VALUES (1, 1, '2026-01-04', 1, 'none'), (1, 1, '2026-01-05', 0, 'lunch'), (1, 1, '2026-01-06', 0, 'toss_up');
  `);
  applyMigrations(database);
  assert.deepEqual(
    database
      .prepare(
        "SELECT day, free, budget_use, lunch_payer_id FROM plan_week_days ORDER BY day",
      )
      .all(),
    [
      { day: "2026-01-04", free: 1, budget_use: "none", lunch_payer_id: null },
      { day: "2026-01-05", free: 0, budget_use: "lunch", lunch_payer_id: null },
      {
        day: "2026-01-06",
        free: 0,
        budget_use: "toss_up",
        lunch_payer_id: null,
      },
    ],
  );
  assert.deepEqual(
    database
      .prepare(
        "SELECT keep_days, overage_cap_cents, auto_order FROM plan_settings",
      )
      .get(),
    { keep_days: 6, overage_cap_cents: 0, auto_order: 0 },
  );
  assert.deepEqual(database.pragma("foreign_key_check"), []);
  assert.throws(
    () =>
      database.exec(
        "UPDATE plan_week_days SET lunch_payer_id = 99, lunch_start_minute = 600, lunch_end_minute = 660, lunch_estimate_cents = 1000 WHERE day = '2026-01-05'",
      ),
    /FOREIGN KEY constraint failed/,
  );
  database.exec("DELETE FROM plan_weeks");
  assert.equal(
    database.prepare("SELECT count(*) FROM plan_week_days").pluck().get(),
    0,
  );
});

test("0091 drops the tip percent and keeps settings, carts and claims", (context) => {
  const database = upgrade(context, 89);
  database.exec(`
    INSERT INTO users (id, username, timezone, created_at)
    VALUES (1, 'example-person', 'UTC', '2026-01-01T00:00:00.000Z');
    INSERT INTO plan_settings (user_id, keep_days, tip_percent) VALUES (1, 6, 18);
    INSERT INTO plan_weeks (id, user_id, start_day, created_at)
    VALUES (1, 1, '2026-01-04', '2026-01-01T00:00:00.000Z');
    INSERT INTO plan_week_days (user_id, week_id, day, free, budget_use)
    VALUES (1, 1, '2026-01-05', 0, 'groceries');
    INSERT INTO plan_payers (id, user_id, name, weekday_mask, delivery, groceries, lunch)
    VALUES (1, 1, 'Work', 62, 'work', 1, 1);
    INSERT INTO plan_order_intents (id, user_id, week_id, purpose, day, payer_id, start_minute, end_minute, estimate_cents, state, created_at)
    VALUES (1, 1, 1, 'groceries', '2026-01-05', 1, 600, 660, 900, 'placing', '2026-01-01T00:00:00.000Z');
    INSERT INTO plan_order_carts (id, user_id, intent_id, subtotal_cents, tip_cents, total_cents, created_at)
    VALUES (1, 1, 1, 900, 100, 1000, '2026-01-01T00:00:00.000Z');
    INSERT INTO plan_order_claims (id, user_id, intent_id, cart_id, mutation_id, payer_label, delivery_label, tip_percent, window_end, claimed_at)
    VALUES (1, 1, 1, 1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Work', 'work', 18, '2026-01-05T11:00:00.000Z', '2026-01-05T10:00:00.000Z');
  `);
  applyMigrations(database);
  const row = (table: string) =>
    database.prepare(`SELECT * FROM ${table}`).get() as Record<string, unknown>;
  assert.equal(row("plan_settings").keep_days, 6);
  assert.equal(row("plan_order_carts").total_cents, 1000);
  assert.equal(row("plan_order_carts").distance_miles, null);
  assert.equal(row("plan_order_claims").payer_label, "Work");
  for (const table of ["plan_settings", "plan_order_claims"])
    assert.equal("tip_percent" in row(table), false);
  assert.deepEqual(database.pragma("foreign_key_check"), []);
});
