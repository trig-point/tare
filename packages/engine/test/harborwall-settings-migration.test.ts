import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { resolveAgentSettings } from "../src/agent/settings.ts";
import { sealSecret } from "../src/auth/secret-envelope.ts";
import { loadConfig } from "../src/config.ts";
import { applyMigrations } from "../src/db.ts";
import { test } from "./support/hang-ceiling.ts";

test("0107 preserves existing agent_settings rows and opens an old own-key envelope", (context) => {
  const database = new Database(":memory:");
  const folder = mkdtempSync(join(tmpdir(), "tare-settings-migration-"));
  context.after(() => database.close());
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const allMigrations = new URL("../migrations/", import.meta.url);
  const migration = "0107_harborwall_settings.sql";
  cpSync(allMigrations, folder, {
    recursive: true,
    filter: (file) => !file.endsWith(migration),
  });
  database.pragma("foreign_keys = ON");
  applyMigrations(database, pathToFileURL(folder + sep));

  const address = "https://model.example.test/v1";
  const apiKey = "invented-old-model-key";
  const secret = Buffer.alloc(32, 7);
  const envelope = JSON.stringify(
    sealSecret(apiKey, secret, (version) =>
      Buffer.from(JSON.stringify([1, "own_key", "api_key", version, address])),
    ),
  );
  database.exec(`
    INSERT INTO users (id, username, timezone, created_at) VALUES
      (1, 'example-a', 'UTC', '2026-01-01T00:00:00.000Z'),
      (2, 'example-b', 'UTC', '2026-01-01T00:00:00.000Z');
  `);
  const insert = database.prepare(
    "INSERT INTO agent_settings VALUES (?, 'own_key', ?, 'example', ?)",
  );
  insert.run(1, address, envelope);
  insert.run(2, address, null);
  const count = () =>
    database
      .prepare("SELECT count(*) AS count FROM agent_settings")
      .pluck()
      .get();
  assert.equal(count(), 2);

  applyMigrations(database, allMigrations);

  assert.equal(count(), 2);
  assert.deepEqual(database.pragma("foreign_key_check"), []);
  const config = loadConfig({
    DATABASE_URL: ":memory:",
    TARE_SECRETS_KEY: secret.toString("base64"),
  });
  assert.equal(
    resolveAgentSettings({ database, config }, 1).model?.apiKey,
    apiKey,
  );
  assert.equal(
    resolveAgentSettings({ database, config }, 2).view.key_status,
    "missing",
  );
  assert.equal(
    database
      .prepare("SELECT api_key_envelope FROM agent_settings WHERE user_id = 1")
      .pluck()
      .get(),
    envelope,
  );
  database
    .prepare(
      "UPDATE agent_settings SET driver = 'harborwall' WHERE user_id = 2",
    )
    .run();
});
