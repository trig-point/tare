import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { openDatabase } from "../src/db.ts";
import { linkingConflicts } from "../src/grocery/batch-lines.ts";
import {
  type Draft,
  fieldsSchema,
  readGroceryBatch,
  storedDraftSchema,
  upsertBatchLine,
} from "../src/grocery/batch-store.ts";
import {
  agentOperations,
  agentOperationsFor,
} from "../src/operations/index.ts";
import {
  configuredEgressPredicate,
  isPantryOperation,
} from "../src/pantry/egress.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import { saveBinding } from "../src/queries/pantry/save-binding.ts";
import { updateBindingStatus } from "../src/queries/pantry/update-binding-status.ts";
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

function fixture(
  context: TestContext,
  existing?: {
    database: ReturnType<typeof openDatabase>["database"];
    userId: number;
    username: string;
  },
) {
  const opened = existing ? undefined : openDatabase(":memory:");
  if (opened) context.after(opened.close);
  const database = existing?.database ?? opened?.database;
  assert.ok(database);
  let instant = new Date("2026-01-02T04:59:00Z");
  const clock = { now: () => instant };
  const userId =
    existing?.userId ??
    Number(
      database
        .prepare(
          "INSERT INTO users (username, timezone, is_admin, created_at) VALUES (?, 'Asia/Tokyo', 0, ?)",
        )
        .run(grocy.username, instant.toISOString()).lastInsertRowid,
    );
  const config = { ...grocy, username: existing?.username ?? grocy.username };
  const owner = { config, userId, clock, timezone: "America/New_York" };
  createPantryService({ database, config, ownerId: userId, clock });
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
    userId,
    advance: () => {
      instant = new Date("2026-01-02T05:00:00Z");
    },
  };
}

test("field ownership is exhaustive and public drafts refuse internal evidence", () => {
  assert.deepEqual(
    Object.keys(storedDraftSchema.shape).sort(),
    [
      "name",
      "amount",
      "purchased_date",
      "best_before_date",
      "quantity_per_serving",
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
      "grocy_product_id",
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
  for (const writer of ["model", "wrapper"] as const)
    assert.throws(() => edit({ writer, evidence: { label } }), {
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
  database.exec("UPDATE grocery_batch_lines SET state = 'ready'");
  assert.equal(read()?.lines[0]?.eligible, false);
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'draft', restore_hold = 1",
  );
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
  for (const off of ["rate_limited", "skipped", "unavailable"] as const) {
    const lookup = {
      result: "no_match",
      sources: { usda: "ok", off },
      rejected: 0,
    } as const;
    assert.ok(
      edit({ evidence: { lookup } }).lines[0]?.blockers.includes(
        "lookup_needs_label",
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
  const needsLabel = { ...lookup, result: "needs_label", rejected: 0 } as const;
  assert.ok(
    edit({ evidence: { lookup: needsLabel } }).lines[0]?.blockers.includes(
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
  const conflicting = edit(
    { fields: { stock_intent: stock("g", "Counter") } },
    2,
  );
  const matched = edit(
    { writer: "wrapper", fields: { grocy_product_id: 7 } },
    2,
  );
  for (const batch of [conflicting, matched])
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
  const initial = edit({
    fields: { stock_intent: stock() },
    evidence: { label },
  });
  assert.deepEqual(initial.lines[0]?.blockers, [
    "amount_needs_confirmation",
    "serving_quantity_needs_confirmation",
    "dates_need_confirmation",
  ]);
  const datesPending = edit({
    fields: {
      amount: 200,
      quantity_per_serving: 100,
      purchased_date: "2026-01-01",
    },
  });
  assert.deepEqual(datesPending.lines[0]?.blockers, [
    "dates_need_confirmation",
  ]);
  assert.equal(
    edit({ fields: { best_before_date: "never" } }).lines[0]?.eligible,
    true,
  );
  assert.deepEqual(
    draft({ writer: "model", fields: { purchased_date: "2026-01-01" } })
      .lines[1]?.provenance,
    { purchased_date: "suggestion" },
  );
  const second = edit({ fields: { best_before_date: "never" } }, 2);
  assert.ok(second.lines[1]?.blockers.includes("dates_need_confirmation"));
  const dates = draft({
    writer: "model",
    fields: { purchased_date: "2026-01-02", best_before_date: "2026-01-01" },
  });
  assert.ok(dates.lines[2]?.blockers.includes("future_purchase_date"));
  const past = edit(
    {
      writer: "model",
      fields: { purchased_date: "2026-01-01", best_before_date: "2025-12-31" },
    },
    3,
  );
  assert.ok(past.lines[2]?.blockers.includes("best_before_purchase"));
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

test("fresh ratios and confirmed units gate stock conversion", (context) => {
  const { draft, edit } = fixture(context);
  draft({ evidence: { label } });
  const kilograms = stock("kg");
  assert.ok(
    edit({ fields: { stock_intent: kilograms } }).lines[0]?.blockers.includes(
      "serving_quantity_needs_confirmation",
    ),
  );
  assert.equal(
    edit({ fields: { quantity_per_serving: 0.1 } }).lines[0]?.eligible,
    true,
  );
  for (const unit of ["box", "ml"]) {
    const stock_confirmation = { amount: 200, unit };
    edit({ fields: { amount: 200, stock_intent: stock(unit) } });
    const confirmed = edit({ evidence: { stock_confirmation } });
    assert.ok(
      confirmed.lines[0]?.blockers.includes("unit_needs_browser_entry"),
    );
    const cleared = edit({ fields: { quantity_per_serving: null } });
    assert.ok(cleared.lines[0]?.blockers.includes("unit_needs_browser_entry"));
    assert.equal(
      edit({ fields: { quantity_per_serving: 1 } }).lines[0]?.eligible,
      true,
    );
    const amountChanged = edit({ fields: { amount: 201 } });
    assert.ok(
      amountChanged.lines[0]?.blockers.includes("unit_needs_browser_entry"),
    );
  }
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
  database.exec(
    "UPDATE grocery_batch_lines SET restore_hold = 1 WHERE number = 2",
  );
  assert.throws(() => edit({ remove: true }, 2), {
    code: "grocery_line_locked",
  });
  database.exec(
    "UPDATE grocery_batch_lines SET restore_hold = 0 WHERE number = 2",
  );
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

const countIntent = stock("piece");
const countLabel = { ...label, serving_unit: "piece" };
const confirmation = { stock_confirmation: { amount: 200, unit: "piece" } };
const pick = { ...label, provenance: "verified", source_food_id: 1 } as const;
const manual = { ...label, provenance: "estimated" } as const;

test("legacy confirmation cannot be cleared by a model amount write", (context) => {
  const { draft, edit, read, database } = fixture(context);
  draft({
    fields: { ...fields, stock_intent: countIntent },
    evidence: { label: countLabel, ...confirmation },
  });
  database.exec(
    "UPDATE grocery_batch_lines SET provenance = json_set(provenance, '$.amount', 'suggestion')",
  );
  const before = read();
  assert.throws(() => edit({ writer: "model", fields: { amount: 300 } }), {
    code: "grocery_field_sticky",
  });
  assert.deepEqual(read(), before);
});

test("confirmation requires browser amount provenance and the matching stock unit", (context) => {
  const { draft, edit, read } = fixture(context);
  draft({ writer: "model", fields: { amount: 200 } });
  const before = edit({
    fields: { stock_intent: countIntent },
    evidence: { label: countLabel },
  });
  assert.throws(() => edit({ evidence: confirmation }), {
    code: "invalid_request",
  });
  assert.deepEqual(read(), before);
  for (const patch of [
    { unit: "box" },
    { amount: 201 },
    { unit_target: { id: 2 } },
  ]) {
    const stock_confirmation = { ...confirmation.stock_confirmation, ...patch };
    assert.throws(
      () => edit({ fields: { amount: 200 }, evidence: { stock_confirmation } }),
      { code: "invalid_request" },
    );
    assert.deepEqual(read(), before);
  }
  assert.ok(
    edit({ fields: { amount: 200 }, evidence: confirmation }).lines[0]?.draft
      .stock_confirmation,
  );
});

test("confirmation expires on unit target or food evidence changes", (context) => {
  const { draft, edit, database, read } = fixture(context);
  draft({
    fields: { ...fields, stock_intent: countIntent },
    evidence: { label: countLabel, ...confirmation },
  });
  database.exec(
    "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.stock_intent.unit.id', 2)",
  );
  assert.ok(
    read()?.lines[0]?.blockers.includes("stock_unit_needs_confirmation"),
  );
  database.exec(
    "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.stock_intent.unit.id', 1)",
  );
  for (const patch of [
    { fields: { stock_intent: { ...countIntent, unit: { id: 2 } } } },
    { evidence: { label: { ...countLabel, serving_size: 50 } } },
    { evidence: { manual_nutrients: manual } },
    { evidence: { picked_source: pick } },
    { fields: { food_id: 123 } },
  ]) {
    edit({ evidence: confirmation });
    assert.equal(edit(patch).lines[0]?.draft.stock_confirmation, undefined);
  }
});

test("a barcode identity change clears item evidence while a name-only edit keeps the label", (context) => {
  const { draft, edit, database, userId } = fixture(context);
  const barcode = { code: "00123456000070", amount: 1 };
  draft({
    fields: {
      ...fields,
      barcode,
      kcal: 150,
      food_id: estimatedFood(database, userId),
    },
  });
  edit({ evidence: { label, raw_name: "Original" } });
  assert.deepEqual(
    edit({ fields: { name: "Typo fixed" } }).lines[0]?.draft.label,
    label,
  );
  assert.deepEqual(
    edit({ fields: { barcode: { ...barcode, code: "123456000070" } } }).lines[0]
      ?.draft.label,
    label,
  );
  edit({ writer: "wrapper", fields: { grocy_product_id: 7 } });
  const nextBarcode = { ...barcode, code: "123456000071" };
  const changed = edit({ fields: { barcode: nextBarcode } }).lines[0];
  assert.deepEqual(changed?.draft, {
    amount: fields.amount,
    best_before_date: fields.best_before_date,
    barcode: nextBarcode,
    name: "Typo fixed",
    kcal: 150,
  });
  assert.equal(changed?.eligible, false);
  edit({ evidence: { manual_nutrients: manual } });
  assert.equal(
    edit({ fields: { barcode } }).lines[0]?.draft.manual_nutrients,
    undefined,
  );
});

test("a single write cannot attach both label and manual evidence", (context) => {
  const { draft, edit, read } = fixture(context);
  const before = draft({ evidence: { label } });
  assert.throws(() => edit({ evidence: { label, manual_nutrients: manual } }), {
    code: "invalid_request",
  });
  assert.deepEqual(read(), before);
});
test("picking replaces a previous label or manual entry", (context) => {
  const { draft, edit } = fixture(context);
  draft();
  for (const evidence of [{ label }, { manual_nutrients: manual }]) {
    edit({ evidence });
    const line = edit({ evidence: { picked_source: pick } }).lines[0];
    assert.deepEqual(
      [
        line?.draft.label,
        line?.draft.manual_nutrients,
        line?.provenance.label,
        line?.provenance.manual_nutrients,
      ],
      Array(4).fill(undefined),
    );
  }
});

test("verified picked zero qualifies and estimated zero blocks", (context) => {
  const { draft, edit } = fixture(context);
  assert.equal(
    draft({ evidence: { picked_source: { ...pick, kcal: 0 } } }).lines[0]
      ?.eligible,
    true,
  );
  assert.ok(
    edit({
      evidence: { manual_nutrients: { ...manual, kcal: 0 } },
    }).lines[0]?.blockers.includes("unverified_zero_kcal"),
  );
});
test("null clears a kcal override so later label evidence can resolve the line", (context) => {
  const { draft, edit } = fixture(context);
  draft({ fields: { ...fields, kcal: 150 } });
  edit({ fields: { kcal: null } });
  assert.equal(edit({ evidence: { label } }).lines[0]?.eligible, true);
});

function estimatedFood(
  database: ReturnType<typeof openDatabase>["database"],
  ownerId: number,
) {
  return Number(
    database
      .prepare(
        "INSERT INTO foods (user_id, name, serving_size, serving_unit, kcal, provenance) VALUES (?, 'Sample', 100, 'g', 40, 'estimated')",
      )
      .run(ownerId).lastInsertRowid,
  );
}

test("owned food is ready, foreign food is withheld, and a bare zero blocks", async (context) => {
  const { database, admin, member } = await twoUsers(context, "access");
  const { draft, edit } = fixture(context, {
    database,
    userId: admin.user.id,
    username: admin.user.username,
  });
  const owned = estimatedFood(database, admin.user.id);
  assert.equal(
    draft({ fields: { ...fields, food_id: owned } }).lines[0]?.eligible,
    true,
  );
  assert.ok(
    edit({ fields: { kcal: 0 } }).lines[0]?.blockers.includes(
      "unverified_zero_kcal",
    ),
  );
  assert.ok(
    edit({
      fields: { food_id: estimatedFood(database, member.user.id) },
    }).lines[0]?.blockers.includes("missing_owned_food"),
  );
  database.prepare("UPDATE foods SET kcal = NULL WHERE id = ?").run(owned);
  const missing = edit({
    fields: { food_id: owned, kcal: 150, quantity_per_serving: 100 },
  }).lines[0];
  assert.deepEqual(missing?.blockers, ["missing_kcal"]);
});

test("a same-generation binding replacement blocks the old draft", (context) => {
  const { database, userId, draft, read, edit } = fixture(context);
  const connection = readConnection(database);
  assert.ok(connection);
  const food_id = estimatedFood(database, userId);
  const binding = randomUUID();
  const params = {
    user_id: userId,
    generation: connection.generation,
    reference_kind: "food",
    reference_id: food_id,
    product_id: 7,
    stock_unit_id: 1,
    quantity_per_serving: 100,
    change_token: binding,
  };
  const stock_intent = { ...stock(), product: { id: 7 }, binding };
  assert.equal(
    draft({
      fields: {
        ...fields,
        food_id,
        stock_intent: { ...stock_intent, binding: null },
      },
    }).lines[0]?.eligible,
    true,
  );
  assert.equal(saveBinding(database, params).changes, 1);
  assert.deepEqual(read()?.lines[0]?.blockers, ["binding_changed"]);
  const fixtureEdit = (intent: Draft["stock_intent"]) =>
    edit({ fields: { stock_intent: intent } }).lines[0];
  for (const product of [{ id: 8 }, { create: { name: "Different product" } }])
    assert.deepEqual(fixtureEdit({ ...stock_intent, product })?.blockers, [
      "binding_changed",
    ]);
  assert.equal(fixtureEdit(stock_intent)?.eligible, true);
  assert.equal(
    updateBindingStatus(database, { status: "unit_mismatch" }, params).changes,
    1,
  );
  assert.deepEqual(read()?.lines[0]?.blockers, ["binding_changed"]);
  assert.equal(
    updateBindingStatus(database, { status: "valid" }, params).changes,
    1,
  );
  assert.equal(
    saveBinding(database, {
      ...params,
      change_token: randomUUID(),
      stock_unit_id: 2,
    }).changes,
    1,
  );
  assert.equal(read()?.connection, "current");
  assert.deepEqual(read()?.lines[0]?.blockers, ["binding_changed"]);
});

test("linked lines report each conflicting stock detail", () => {
  const barcode = { code: "123456000070", amount: 1 };
  const createdUnit = { create: { name: "Pack", name_plural: "Packs" } };
  const base = {
    ...fields,
    best_before_date: "never",
    barcode,
    stock_intent: { ...stock(), unit: createdUnit },
  } satisfies Draft;
  const cases: [string, Draft][] = [
    [
      "product_conflict",
      { stock_intent: { ...base.stock_intent, product: { id: 7 } } },
    ],
    [
      "stock_unit_conflict",
      { stock_intent: { ...base.stock_intent, unit: { id: 2 } } },
    ],
    ["serving_quantity_conflict", { quantity_per_serving: 200 }],
    [
      "barcode_amount_conflict",
      { barcode: { code: "00123456000070", amount: 2 } },
    ],
    [
      "created_unit_conflict",
      {
        stock_intent: {
          ...base.stock_intent,
          unit: { create: { ...createdUnit.create, name_plural: "Boxes" } },
        },
      },
    ],
  ];
  const differentLocation = {
    ...base,
    grocy_product_id: 7,
    stock_intent: stock("g", "Counter"),
  };
  assert.ok(
    linkingConflicts({ ...base, stock_intent: stock() }, [
      differentLocation,
    ]).includes("created_product_location_conflict"),
  );
  assert.deepEqual(linkingConflicts(base, [base]), []);
  for (const [code, change] of cases)
    assert.ok(
      linkingConflicts(base, [{ ...base, ...change }]).includes(code),
      code,
    );
});

test("a request for the browser product blocks readiness even after a wrapper match", (context) => {
  const { database, userId, draft, edit, read } = fixture(context);
  const foodId = estimatedFood(database, userId);
  const stock_intent = { ...stock(), product: { id: 7 } };
  assert.equal(
    draft({ fields: { ...fields, stock_intent }, evidence: { label } }).lines[0]
      ?.eligible,
    true,
  );
  const plan = {
    amount: fields.amount,
    quantity_per_serving: fields.quantity_per_serving,
    best_before_date: "never",
    unit: stock_intent.unit,
    product: stock_intent.product,
    location: stock_intent.location,
    food: { food_id: foodId },
    barcode: null,
    purchased_date: "2026-01-01",
    food_seen: null,
    binding_seen: null,
    overlaps: [],
  };
  database
    .prepare(`
    INSERT INTO grocery_requests (user_id, mutation_id, plan_hash, plan, generation, url, username, restore_nonce, food_id, food_fingerprint, state, created_at, updated_at)
    SELECT batch.user_id, ?, printf('%064d', 0),
      json_set(?, '$.generation', batch.generation, '$.restore_nonce', batch.restore_nonce),
      batch.generation, connection.url, connection.username, batch.restore_nonce, ?, printf('%064d', 0),
      'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    FROM grocery_batches AS batch CROSS JOIN pantry_connection AS connection
  `)
    .run(randomUUID(), JSON.stringify(plan), foodId);
  assert.deepEqual(read()?.lines[0]?.blockers, ["open_request_overlap"]);
  assert.deepEqual(
    edit({ writer: "wrapper", fields: { grocy_product_id: 8 } }).lines[0]
      ?.blockers,
    ["open_request_overlap"],
  );
});

test("an effective serving-basis change expires its ratio", (context) => {
  const { draft, edit, database, userId } = fixture(context);
  const box = { amount: 200, unit: "box" };
  draft();
  assert.equal(edit({ evidence: { label } }).lines[0]?.eligible, true);
  assert.equal(
    edit({ evidence: { manual_nutrients: manual } }).lines[0]?.eligible,
    true,
  );
  assert.equal(
    edit({ evidence: { label: { ...label, kcal: 50 } } }).lines[0]?.eligible,
    true,
  );
  const half = { label: { ...label, serving_size: 50 } };
  const changed = edit({ evidence: half }).lines[0];
  assert.deepEqual(changed?.blockers, ["serving_quantity_needs_confirmation"]);
  assert.equal(changed?.provenance.quantity_per_serving, undefined);
  const stock_intent = stock("box");
  assert.equal(
    edit({
      fields: { stock_intent, quantity_per_serving: 1 },
      evidence: { ...half, stock_confirmation: box },
    }).lines[0]?.eligible,
    true,
  );
  const countChanged = edit({ evidence: { label } }).lines[0];
  assert.equal(countChanged?.draft.stock_confirmation, undefined);
  assert.ok(
    countChanged?.blockers.includes("serving_quantity_needs_confirmation"),
  );
  assert.equal(
    edit({
      fields: { quantity_per_serving: 2 },
      evidence: { ...half, stock_confirmation: box },
    }).lines[0]?.eligible,
    true,
  );
  const owned = estimatedFood(database, userId);
  const other = estimatedFood(database, userId);
  assert.equal(
    edit({
      fields: { ...fields, food_id: owned },
    }).lines[0]?.eligible,
    true,
  );
  const reassigned = edit({ fields: { food_id: other } }).lines[0];
  assert.deepEqual(reassigned?.blockers, [
    "serving_quantity_needs_confirmation",
  ]);
});

test("replacing a barcode requires stock product selection again", (context) => {
  const { draft, edit } = fixture(context);
  const barcode = { code: "123456000070", amount: 1 };
  const stock_intent = { ...stock(), product: { id: 7 } };
  assert.equal(
    draft({ fields: { ...fields, barcode, stock_intent }, evidence: { label } })
      .lines[0]?.eligible,
    true,
  );
  const next = { ...barcode, code: "123456000071" };
  const rescanned = edit({ fields: { barcode: next }, evidence: { label } })
    .lines[0];
  assert.ok(rescanned?.blockers.includes("missing_stock_intent"));
  assert.equal(rescanned?.draft.quantity_per_serving, undefined);
  assert.equal(
    edit({
      fields: {
        barcode,
        stock_intent: { ...stock_intent, product: { id: 8 } },
        quantity_per_serving: 100,
      },
      evidence: { label },
    }).lines[0]?.eligible,
    true,
  );
});

test("new food evidence replaces all prior source fields and provenance", (context) => {
  const { draft, edit, read, database, userId } = fixture(context);
  const food_id = estimatedFood(database, userId);
  const before = draft({ evidence: { label } });
  assert.throws(() => edit({ fields: { food_id }, evidence: { label } }), {
    code: "invalid_request",
  });
  assert.deepEqual(read(), before);
  const patches = [
    ["food_id", { fields: { food_id } }],
    [undefined, { fields: { food_id: null } }],
    ["food_id", { fields: { food_id } }],
    ["label", { evidence: { label } }],
    ["manual_nutrients", { evidence: { manual_nutrients: manual } }],
    ["picked_source", { evidence: { picked_source: pick } }],
    ["label", { fields: { food_id: null }, evidence: { label } }],
  ] as const;
  for (const [key, patch] of patches) {
    const line = edit(patch).lines[0];
    assert.ok(line);
    for (const source of [
      "food_id",
      "label",
      "manual_nutrients",
      "picked_source",
    ] as const) {
      assert.equal(Object.hasOwn(line.draft, source), source === key);
      assert.equal(Object.hasOwn(line.provenance, source), source === key);
    }
  }
  database
    .prepare(`
    UPDATE grocery_batch_lines SET draft = json_set(draft, '$.food_id', ?),
      provenance = json_set(provenance, '$.food_id', 'browser')
  `)
    .run(food_id);
  const legacy = read();
  assert.throws(() => edit({ writer: "model", fields: { name: "Changed" } }), {
    code: "grocery_field_sticky",
    issues: ["label"],
  });
  assert.deepEqual(read(), legacy);
  assert.equal(
    edit({ fields: { name: "Changed" } }).lines[0]?.draft.label,
    undefined,
  );
});

test("model cannot rename a line carrying browser lookup evidence", (context) => {
  const { draft, edit, read } = fixture(context);
  const cases = [
    {
      lookup: {
        result: "needs_label",
        sources: { usda: "ok", off: "ok" },
        rejected: 0,
      },
    },
    { candidates: [{ source: "off", source_food_id: 1, name: "Sample" }] },
    { picked_source: pick },
  ] satisfies NonNullable<Parameters<typeof upsertBatchLine>[1]["evidence"]>[];
  for (const [index, evidence] of cases.entries()) {
    const before = draft({ evidence });
    assert.throws(
      () => edit({ writer: "model", fields: { name: "Changed" } }, index + 1),
      {
        status: 409,
        code: "grocery_field_sticky",
        issues: ["name"],
      },
    );
    assert.deepEqual(read(), before);
  }
});
