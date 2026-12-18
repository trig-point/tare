import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { foldName } from "@tare/nutrition";
import Database from "better-sqlite3";
import { markBackup } from "./queries/pantry/mark-backup.ts";

export function applyMigrations(
  database: Database.Database,
  migrationsFolder = new URL("../migrations/", import.meta.url),
) {
  // Migrations compare names with the same rule log_food uses; SQLite alone has no Unicode case folding.
  database.function("fold_name", { deterministic: true }, (text: unknown) =>
    typeof text === "string" ? foldName(text) : null,
  );
  database.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY NOT NULL, content_hash TEXT NOT NULL)",
  );
  const columns = database.pragma("table_info(schema_migrations)") as {
    name: string;
  }[];
  if (!columns.some((column) => column.name === "content_hash")) {
    database.exec("ALTER TABLE schema_migrations ADD COLUMN content_hash TEXT");
  }
  const entries = readdirSync(migrationsFolder);
  const prefixes = new Set<bigint>();
  for (const name of entries) {
    if (
      (/^\d+/.test(name) || name.endsWith(".sql")) &&
      !/^\d+_.+\.sql$/.test(name)
    )
      throw new Error(`Invalid migration filename: ${name}`);
    if (/^\d+_.+\.sql$/.test(name)) {
      const prefix = name.slice(0, name.indexOf("_"));
      const numericPrefix = BigInt(prefix);
      if (prefixes.has(numericPrefix))
        throw new Error(`Duplicate migration prefix: ${prefix}`);
      prefixes.add(numericPrefix);
    }
  }
  const sqlFiles = entries.filter((name) => name.endsWith(".sql"));
  if (sqlFiles.length === 0) throw new Error("No migrations found");
  const migrations = sqlFiles
    .sort((first, second) =>
      first.localeCompare(second, "en", { numeric: true }),
    )
    .map((name) => {
      const content = readFileSync(new URL(name, migrationsFolder));
      return {
        name,
        content: content.toString("utf8"),
        hash: createHash("sha256").update(content).digest("hex"),
      };
    });
  // Stored hashes prevent edited files from silently changing applied history.
  const recorded = database
    .prepare<[], { name: string; content_hash: string | null }>(
      "SELECT name, content_hash FROM schema_migrations",
    )
    .all();
  for (const migration of recorded) {
    const file = migrations.find((file) => file.name === migration.name);
    if (!file)
      throw new Error(`Applied migration file is missing: ${migration.name}`);
    if (migration.content_hash === null)
      throw new Error(`Applied migration hash is missing: ${migration.name}`);
    if (migration.content_hash !== file.hash)
      throw new Error(`Applied migration content changed: ${migration.name}`);
  }
  const applied = database.prepare(
    "SELECT name FROM schema_migrations WHERE name = ?",
  );
  const record = database.prepare(
    "INSERT INTO schema_migrations (name, content_hash) VALUES (?, ?)",
  );
  for (const { name, content, hash } of migrations) {
    if (applied.get(name)) continue;
    runMigration(
      database,
      name,
      content,
      () => !!applied.get(name),
      () => record.run(name, hash),
    );
  }
}

function runMigration(
  database: Database.Database,
  name: string,
  content: string,
  isApplied: () => boolean,
  record: () => unknown,
) {
  const firstLine = content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/, 1)[0]
    ?.trim();
  const rebuild = firstLine === "-- tare:rebuild";
  if (firstLine?.toLowerCase().includes("tare:rebuild") && !rebuild)
    throw new Error(`Invalid rebuild marker in migration ${name}`);
  if (rebuild && database.inTransaction)
    throw new Error(
      `Cannot run rebuild migration ${name} inside a transaction`,
    );
  const foreignKeys = rebuild
    ? database.pragma("foreign_keys", { simple: true })
    : undefined;
  try {
    if (rebuild) database.pragma("foreign_keys = OFF");
    database.transaction(() => {
      if (isApplied()) return;
      database.exec(content);
      record();
      if (rebuild) {
        const violation = database
          .prepare<[], { table: string }>("PRAGMA foreign_key_check")
          .get();
        if (violation)
          throw new Error(
            `Migration ${name} violates a foreign key in table ${violation.table}`,
          );
      }
    })();
  } finally {
    if (rebuild)
      database.pragma(
        foreignKeys === 1 ? "foreign_keys = ON" : "foreign_keys = OFF",
      );
  }
}

export function openDatabase(databaseUrl: string) {
  if (databaseUrl !== ":memory:") {
    mkdirSync(dirname(databaseUrl), { recursive: true });
  }
  const database = new Database(databaseUrl);
  try {
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 5000");
    applyMigrations(database);
    return { database, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

const scopeBrand: unique symbol = Symbol("writeScope");
export interface WriteScope {
  readonly database: Database.Database;
  readonly [scopeBrand]: true;
}
const liveScopes = new WeakSet<WriteScope>();
const commitQueues = new WeakMap<WriteScope, (() => void)[]>();

/** Runs `callback` once the scope's transaction commits; a throw or rejection calls `onFailure` instead of reaching the writer. */
export function afterCommit(
  scope: WriteScope,
  callback: () => unknown,
  onFailure: () => void,
) {
  scopeDatabase(scope);
  const fail = () => {
    try {
      onFailure();
    } catch {
      // The write already committed; a failing reporter must not fail it.
    }
  };
  commitQueues.get(scope)?.push(() => {
    try {
      const result = callback();
      if (result instanceof Promise) result.catch(fail);
    } catch {
      fail();
    }
  });
}

/** Marks a completed backup copy without migrations, leaving it in DELETE journal mode so the file stands alone. */
export function markBackupCopy(path: string) {
  const copy = new Database(path, { fileMustExist: true });
  try {
    if (copy.pragma("journal_mode = DELETE", { simple: true }) !== "delete")
      throw new Error("Backup copy journal mode unchanged");
    markBackup(copy);
  } finally {
    copy.close();
  }
}

export function scopeDatabase(scope: WriteScope): Database.Database {
  if (!liveScopes.has(scope) || !scope.database.inTransaction)
    throw new Error("Inactive write scope");
  return scope.database;
}

export function writeTransaction<Result>(
  database: Database.Database,
  callback: (scope: WriteScope) => Result,
  options?: { noBusyWait: true },
): Result {
  if (database.inTransaction) throw new Error("Write transaction cannot nest");
  const committed: (() => void)[] = [];
  const transaction = database.transaction(() => {
    const scope: WriteScope = { database, [scopeBrand]: true };
    liveScopes.add(scope);
    commitQueues.set(scope, committed);
    try {
      return callback(scope);
    } finally {
      liveScopes.delete(scope);
    }
  });
  const previousTimeout = options
    ? Number(database.pragma("busy_timeout", { simple: true }))
    : undefined;
  if (options) database.pragma("busy_timeout = 0");
  let result: Result;
  try {
    result = transaction.immediate();
  } finally {
    if (previousTimeout !== undefined)
      database.pragma(`busy_timeout = ${previousTimeout}`);
  }
  for (const run of committed) run();
  return result;
}

import { createHash } from "node:crypto";
