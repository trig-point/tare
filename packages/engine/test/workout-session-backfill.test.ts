import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { applyMigrations, openDatabase } from "../src/db.ts";
import { test } from "./support/hang-ceiling.ts";

test("0072 recovers the session of a guide workout from its client id", (context) => {
  const connection = openDatabase(":memory:");
  context.after(connection.close);
  const { database } = connection;
  const directory = mkdtempSync(join(tmpdir(), "tare-session-key-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(new URL("../migrations/", import.meta.url), directory, {
    recursive: true,
  });
  rmSync(join(directory, "0072_activity_session_key.sql"));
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
  database
    .prepare(
      "INSERT INTO users (id, username, timezone, created_at) VALUES (1, 'example-person', 'UTC', ?)",
    )
    .run(stamp);
  const document = {
    rotation: ["lower_a", "lower_b"],
    sessions: {
      lower_a: { alternates: ["lower_a_home"] },
      lower_a_home: {},
      lower_b: {},
    },
  };
  database
    .prepare(
      "INSERT INTO workout_schedules (user_id, document, updated_at) VALUES (1, ?, ?)",
    )
    .run(JSON.stringify(document), stamp);
  const insert = database.prepare(
    "INSERT INTO activity_sessions (user_id, client_id, timing, day, kind, source, created_at) VALUES (1, ?, 'date_only', ?, 'lift', 'manual', ?)",
  );
  const rows: [string, string][] = [
    ["guide:2026-01-01:lower_a", "2026-01-01"],
    ["guide:2026-01-02:lower_a_home", "2026-01-02"],
    ["guide:2026-01-03:retired_session", "2026-01-03"],
    ["guide:2026-01-05:lower_b", "2026-01-04"],
    ["example-manual", "2026-01-06"],
  ];
  for (const [clientId, day] of rows) insert.run(clientId, day, stamp);
  applyMigrations(database);
  assert.deepEqual(
    database
      .prepare(
        "SELECT client_id, session_key, rotation_entry FROM activity_sessions ORDER BY id",
      )
      .all(),
    [
      {
        client_id: rows[0]?.[0],
        session_key: "lower_a",
        rotation_entry: "lower_a",
      },
      {
        client_id: rows[1]?.[0],
        session_key: "lower_a_home",
        rotation_entry: "lower_a",
      },
      ...rows.slice(2).map(([client_id]) => ({
        client_id,
        session_key: null,
        rotation_entry: null,
      })),
    ],
  );
});
