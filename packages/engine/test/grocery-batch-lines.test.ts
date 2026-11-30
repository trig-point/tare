import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { openDatabase } from "../src/db.ts";
import {
  browserOwnedFields,
  fieldsSchema,
  modelWritableFields,
  readGroceryBatch,
  storedDraftSchema,
  upsertBatchLine,
  wrapperWritableFields,
} from "../src/grocery/batch-store.ts";
import {
  agentOperations,
  agentOperationsFor,
} from "../src/operations/index.ts";
import {
  configuredEgressPredicate,
  isPantryOperation,
} from "../src/pantry/egress.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { createPantryService, grocy } from "./support/pantry-fake.ts";
import { twoUsers } from "./support/two-users.ts";

const stock = (unit = "g", location = "Shelf") => ({
  stock_unit: unit,
  unit: { id: 1 },
  location: { create: { name: location } },
  product: { create: { name: "Sample produce" } },
  binding: null,
});
const fields = {
  amount: 200,
  quantity_per_serving: 100,
  best_before_date: "never",
  stock_intent: stock(),
};
const label = {
  name: "Example",
  kcal: 40,
  serving_size: 100,
  serving_unit: "g",
  provenance: "label",
} as const;

function fixture(context: TestContext) {
  const { database, close } = openDatabase(":memory:");
  context.after(close);
  let instant = new Date("2026-01-02T04:59:00Z");
  const clock = { now: () => instant };
  const userId = Number(
    database
      .prepare(
        "INSERT INTO users (username, timezone, is_admin, created_at) VALUES (?, 'Asia/Tokyo', 0, ?)",
      )
      .run(grocy.username, instant.toISOString()).lastInsertRowid,
  );
  const owner = { config: grocy, userId, clock, timezone: "America/New_York" };
  createPantryService({ database, config: grocy, ownerId: userId, clock });
  const read = () => readGroceryBatch(database, owner).batch;
  const unsafeText = configuredEgressPredicate({
    grocy,
    orderModel: null,
    vision: null,
    usdaApiKey: undefined,
  });
  const draft = (
    patch: Partial<Parameters<typeof upsertBatchLine>[1]> = {},
  ) => {
    const batch = read();
    return upsertBatchLine(database, {
      ...owner,
      batchId: batch?.id ?? null,
      batchRevision: batch?.revision ?? null,
      line: null,
      lineRevision: null,
      writer: "browser",
      fields,
      unsafeText,
      ...patch,
    }).batch;
  };
  const edit = (patch: Parameters<typeof draft>[0], number = 1) => {
    const line = read()?.lines.find((entry) => entry.number === number);
    assert.ok(line);
    return draft({
      line: number,
      lineRevision: line.revision,
      fields: {},
      ...patch,
    });
  };
  return {
    read,
    draft,
    edit,
    database,
    advance: () => {
      instant = new Date("2026-01-02T05:00:00Z");
    },
  };
}

test("field ownership is exhaustive and public drafts refuse internal evidence", () => {
  assert.deepEqual(modelWritableFields, [
    "name",
    "amount",
    "purchased_date",
    "best_before_date",
    "quantity_per_serving",
  ]);
  assert.deepEqual(browserOwnedFields, [
    "barcode",
    "barcode_format",
    "food_id",
    "kcal",
    "stock_intent",
    "raw_name",
    "candidates",
    "lookup",
    "picked_source",
    "label",
    "manual_nutrients",
    "stock_confirmation",
  ]);
  assert.deepEqual(wrapperWritableFields, ["grocy_product_id"]);
  assert.deepEqual(
    Object.keys(storedDraftSchema.shape).sort(),
    [
      ...modelWritableFields,
      ...browserOwnedFields,
      ...wrapperWritableFields,
    ].sort(),
  );
  assert.equal(fieldsSchema.safeParse({ label }).success, false);
});

test("model cannot set, overwrite, clear or remove browser-owned data", (context) => {
  const { draft, read, edit } = fixture(context);
  const before = draft();
  for (const patch of [{ kcal: 10 }, { kcal: null }]) {
    assert.throws(() => edit({ writer: "model", fields: patch }), {
      code: "invalid_request",
    });
  }
  for (const amount of [300, null])
    assert.throws(() => edit({ writer: "model", fields: { amount } }), {
      code: "grocery_field_sticky",
    });
  assert.throws(() => edit({ writer: "wrapper", fields: { amount: 300 } }), {
    code: "invalid_request",
  });
  assert.throws(() => edit({ writer: "model", remove: true }), {
    code: "invalid_request",
  });
  assert.deepEqual(read(), before);
});

test("old unresolved and ambiguous drafts are ineligible; current unheld ready drafts are eligible", (context) => {
  const { draft, edit, read, database } = fixture(context);
  assert.equal(draft().lines[0]?.eligible, false);
  const candidates = [1, 2].map((source_food_id) => ({
    source: "off" as const,
    source_food_id,
    name: "Sample",
  }));
  const ambiguous = edit({ evidence: { candidates } }).lines[0];
  assert.deepEqual(
    [ambiguous?.lifecycle, ambiguous?.eligible],
    ["ambiguous", false],
  );
  const ready = edit({ evidence: { label } }).lines[0];
  assert.deepEqual([ready?.lifecycle, ready?.eligible], ["ready", true]);
  database.prepare("UPDATE grocery_batch_lines SET restore_hold = 1").run();
  assert.equal(read()?.lines[0]?.eligible, false);
  database.prepare("UPDATE grocery_batch_lines SET restore_hold = 0").run();
  database
    .prepare("UPDATE grocery_batches SET generation = generation + 1")
    .run();
  assert.deepEqual(
    [read()?.lines[0]?.lifecycle, read()?.lines[0]?.eligible],
    ["ready", false],
  );
  assert.throws(() => edit({}), { code: "grocery_connection_changed" });
});

test("only complete lookup coverage with zero rejected records establishes a definite miss", (context) => {
  const { draft, edit } = fixture(context);
  draft();
  for (const usda of [
    "ok",
    "skipped",
    "unavailable",
    "rate_limited",
    "not_called",
  ] as const) {
    const lookup = {
      result: "no_match" as const,
      sources: { usda, off: usda === "not_called" ? usda : ("ok" as const) },
      rejected: 0,
    };
    assert.ok(
      edit({ evidence: { lookup } }).lines[0]?.blockers.includes(
        usda === "ok" ? "lookup_definite_miss" : "lookup_needs_label",
      ),
    );
  }
  const lookup = {
    result: "no_match" as const,
    sources: { usda: "ok" as const, off: "ok" as const },
    rejected: 1,
  };
  assert.ok(
    edit({ evidence: { lookup } }).lines[0]?.blockers.includes(
      "lookup_needs_label",
    ),
  );
  assert.equal(edit({ evidence: { label } }).lines[0]?.eligible, true);
});

test("null source kcal needs evidence; explicit label zero qualifies and bare zero does not", (context) => {
  const { draft, edit } = fixture(context);
  const picked_source = {
    ...label,
    source_food_id: 1,
    kcal: null,
    protein_g: 2,
  };
  assert.deepEqual(draft({ evidence: { picked_source } }).lines[0]?.blockers, [
    "missing_kcal",
  ]);
  assert.equal(
    edit({ evidence: { label: { ...label, kcal: 0 } } }).lines[0]?.eligible,
    true,
  );
  assert.deepEqual(edit({ fields: { kcal: 0 } }).lines[0]?.blockers, [
    "unverified_zero_kcal",
  ]);
});

test("count stock confirmation is tied to the amount and unit", (context) => {
  const { draft, edit } = fixture(context);
  const countLabel = { ...label, serving_unit: "piece" };
  const line = draft({
    fields: { ...fields, stock_intent: stock("piece") },
    evidence: { label: countLabel },
  }).lines[0];
  assert.deepEqual(line?.blockers, ["stock_unit_needs_confirmation"]);
  assert.equal(
    edit({ evidence: { stock_confirmation: { amount: 200, unit: "piece" } } })
      .lines[0]?.eligible,
    true,
  );
  assert.equal(
    edit({ fields: { amount: 201 } }).lines[0]?.draft.stock_confirmation,
    undefined,
  );
});

test("a shared created product requires consistent locations", (context) => {
  const { draft, edit } = fixture(context);
  draft({ evidence: { label } });
  assert.ok(
    draft({ evidence: { label } }).lines.every(({ eligible }) => eligible),
  );
  const batch = edit({ fields: { stock_intent: stock("g", "Counter") } }, 2);
  assert.ok(
    batch.lines.every(({ blockers }) =>
      blockers.includes("created_product_location_conflict"),
    ),
  );
});

test("receipt quantities and dates remain suggestions until confirmed", (context) => {
  const { draft, edit } = fixture(context);
  draft({
    writer: "model",
    fields: {
      amount: 200,
      quantity_per_serving: 100,
      purchased_date: "2026-01-01",
      best_before_date: "never",
    },
  });
  assert.equal(
    edit({ fields: { stock_intent: stock() }, evidence: { label } }).lines[0]
      ?.eligible,
    false,
  );
  const datesPending = edit({
    fields: { amount: 200, quantity_per_serving: 100 },
  });
  assert.deepEqual(datesPending.lines[0]?.blockers, [
    "dates_need_confirmation",
  ]);
  assert.equal(
    edit({ fields: { ...fields, purchased_date: "2026-01-01" } }).lines[0]
      ?.eligible,
    true,
  );
});

test("nested evidence containing a configured Grocy key is refused before persistence", (context) => {
  const { draft, edit, read } = fixture(context);
  const before = draft();
  assert.throws(
    () => edit({ evidence: { label: { ...label, text: grocy.apiKey } } }),
    { code: "grocery_text_refused" },
  );
  assert.deepEqual(read(), before);
});

test("effective purchase date follows install midnight and invalid browser dates cannot commit", (context) => {
  const { draft, edit, read, advance } = fixture(context);
  assert.equal(draft().lines[0]?.purchased_date, "2026-01-01");
  assert.throws(() => edit({ fields: { purchased_date: "2026-01-02" } }), {
    code: "invalid_request",
  });
  advance();
  assert.equal(read()?.lines[0]?.purchased_date, "2026-01-02");
  const before = edit({ fields: { purchased_date: "2026-01-02" } });
  assert.throws(() => edit({ fields: { best_before_date: "2026-01-01" } }), {
    code: "invalid_request",
  });
  assert.deepEqual(read(), before);
});

test("automatic conversion is limited to known units in the food dimension", (context) => {
  const { draft, edit } = fixture(context);
  assert.equal(
    draft({
      fields: { ...fields, stock_intent: stock("kg") },
      evidence: { label },
    }).lines[0]?.eligible,
    true,
  );
  for (const unit of ["box", "ml"])
    assert.ok(
      edit({
        fields: { stock_intent: stock(unit) },
      }).lines[0]?.blockers.includes("unit_needs_browser_entry"),
    );
});

test("remove affects one unreserved draft and is absent from agent registries", (context) => {
  const { draft, edit, database, read } = fixture(context);
  draft();
  const before = draft();
  database
    .prepare(
      "INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number) VALUES (1, ?, ?, 1)",
    )
    .run(randomUUID(), before.id);
  assert.throws(() => edit({ remove: true }), { code: "grocery_line_locked" });
  assert.deepEqual(read(), before);
  const after = edit({ remove: true }, 2);
  assert.deepEqual(after.lines, before.lines.slice(0, 1));
  assert.equal(after.revision, before.revision + 1);
  assert.ok(isPantryOperation("remove_grocery_line"));
  for (const operations of [
    agentOperations,
    agentOperationsFor("access"),
    agentOperationsFor("fallback"),
  ])
    assert.ok(!operations.some(({ name }) => name === "remove_grocery_line"));
});

test("the remove route refuses an Access service credential", async (context) => {
  const fixture = await twoUsers(context, "access");
  await auth.mcpSession(context, fixture, fixture.admin.user.id);
  const headers = auth.assertionHeader(
    await auth.signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const response = await fixture.app.request(
    "/api/pantry/groceries/batch/remove",
    {
      headers,
      method: "POST",
      body: JSON.stringify({
        batch_id: 1,
        batch_revision: 1,
        line: 1,
        line_revision: 1,
      }),
    },
  );
  await auth.rejection(response, 403, "forbidden");
});
