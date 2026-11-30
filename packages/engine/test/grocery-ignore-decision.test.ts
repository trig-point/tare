import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markBackupCopy, openDatabase } from "../src/db.ts";
import { decideMappingEvidence } from "../src/grocery/mapping.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import {
  canonical,
  clock,
  mappingHarness,
  raw,
  scan,
  storeKey,
} from "./support/grocery-mappings.ts";
import { test } from "./support/hang-ceiling.ts";

test("line decision checks live mappings, deduplicates aliases and honors ignores", async (context) => {
  const { grocery, userId, complete, status, barcodeReads } =
    await mappingHarness(context);
  const input = await complete();
  const decide = (...keys: Parameters<typeof grocery.decideLine>[1]) =>
    grocery.decideLine(userId, keys);
  await assert.rejects(decide(), { code: "mapping_invalid" });
  await assert.rejects(decide(...Array.from({ length: 9 }, () => scan)), {
    code: "mapping_invalid",
  });
  await assert.rejects(decide({ ...scan, issuer: "" }), {
    code: "mapping_invalid",
  });
  assert.deepEqual(await decide(scan), { kind: "unmapped" });
  const mapped = grocery.saveMapping(userId, input);
  assert.deepEqual(await decide(scan), mapped);
  assert.deepEqual(await decide({ ...scan, packText: "one tin" }), {
    kind: "held",
    reason: "stale",
    staleReason: "pack_changed",
  });
  grocery.ignoreKey(userId, storeKey);
  assert.deepEqual(await decide(scan, scan), { kind: "ignored" });
  grocery.saveMapping(userId, { ...input, key: canonical, barcodeAmount: 1 });
  const formatted = { ...raw, format: "upc_e" } as const;
  barcodeReads.length = 0;
  assert.deepEqual(await decide(scan, canonical, formatted), {
    kind: "held",
    reason: "ignored_and_mapped",
  });
  assert.equal(barcodeReads.length, 4);
  assert.equal(new Set(barcodeReads).size, 4);
  status.failed = true;
  await assert.rejects(decide(canonical), {
    status: 503,
    code: "pantry_read_failed",
  });
});

test("line decision holds for each plan input disagreement", async (context) => {
  const { grocery, userId, complete } = await mappingHarness(context);
  const input = await complete();
  const stored = grocery.saveMapping(userId, {
    ...input,
    storeUnit: "Each Pack",
  });
  const changes = [
    { foodId: 2 },
    { productId: 2 },
    { stockUnitId: 2 },
    { quantityPerServing: 2 },
    { details: { ...stored.details, stockPerUnitMicros: 2 } },
    { details: { ...stored.details, shelfLifeDays: null } },
    { details: { ...stored.details, storeUnit: "case" } },
  ];
  for (const change of changes)
    assert.deepEqual(
      decideMappingEvidence([stored, { ...stored, ...change }]),
      { kind: "held", reason: "keys_disagree" },
      JSON.stringify(change),
    );
  assert.deepEqual(
    decideMappingEvidence([
      stored,
      { ...stored, details: { ...stored.details, storeUnit: " each  pack " } },
    ]),
    stored,
  );
});

test("a real restored file holds stale ignores until the owner ignores again", async (context) => {
  const { database, grocery, onDatabase, userId, complete } =
    await mappingHarness(context);
  const input = await complete();
  const saved = grocery.saveMapping(userId, input);
  grocery.ignoreKey(userId, storeKey);
  const directory = await mkdtemp(join(tmpdir(), "tare-ignore-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "tare.sqlite");
  await database.backup(path);
  markBackupCopy(path);
  const disk = openDatabase(path);
  context.after(disk.close);
  const restored = onDatabase(disk.database);
  assert.deepEqual(await restored.lookupMapping(userId, scan), saved);
  assert.equal((await restored.decideLine(userId, [scan])).kind, "ignored");
  recoverRequests(disk.database, clock);
  assert.deepEqual(await restored.decideLine(userId, [scan]), {
    kind: "held",
    reason: "stale",
    staleReason: "generation_changed",
  });
  restored.ignoreKey(userId, storeKey);
  assert.equal((await restored.decideLine(userId, [scan])).kind, "ignored");
  restored.unignoreKey(userId, storeKey);
  assert.equal(restored.readIgnored(userId, storeKey).kind, "missing");
});
