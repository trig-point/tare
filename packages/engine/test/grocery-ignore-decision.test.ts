import assert from "node:assert/strict";
import { decideMappingEvidence } from "../src/grocery/mapping.ts";
import {
  canonical,
  mappingHarness,
  scan,
  storeKey,
} from "./support/grocery-mappings.ts";
import { test } from "./support/hang-ceiling.ts";

test("ignore beats a mapping for the same key and holds with a distinct mapped key", async (context) => {
  const { grocery, userId, complete } = await mappingHarness(context);
  const input = await complete();
  const mapped = grocery.saveMapping(userId, input);
  grocery.ignoreKey(userId, storeKey);
  assert.equal((await grocery.decideLine(userId, [scan])).kind, "ignored");
  grocery.saveMapping(userId, { ...input, key: canonical, barcodeAmount: 1 });
  assert.deepEqual(await grocery.decideLine(userId, [scan, canonical]), {
    kind: "held",
    reason: "ignored_and_mapped",
  });
  grocery.unignoreKey(userId, storeKey);
  assert.deepEqual(await grocery.decideLine(userId, [scan]), mapped);
});

test("line decision holds for each plan input disagreement", async (context) => {
  const { grocery, userId, complete } = await mappingHarness(context);
  const stored = grocery.saveMapping(userId, await complete());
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
      { ...stored, details: { ...stored.details, storeUnit: " PACK " } },
    ]),
    stored,
  );
});

test("line decision holds when an ignore changes during a barcode read", async (context) => {
  const { grocery, userId, complete, hold } = await mappingHarness(context);
  const input = await complete();
  grocery.saveMapping(userId, input);
  grocery.saveMapping(userId, { ...input, key: canonical, barcodeAmount: 1 });
  const paused = hold("/objects/product_barcodes");
  const deciding = grocery.decideLine(userId, [scan, canonical]);
  await paused.reached;
  try {
    grocery.ignoreKey(userId, storeKey);
  } finally {
    paused.release();
  }
  assert.deepEqual(await deciding, {
    kind: "held",
    reason: "stale",
    staleReason: "mapping_changed",
  });
});
