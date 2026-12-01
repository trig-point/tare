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
import { configuredEgressPredicate } from "../src/pantry/egress.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import { saveBinding } from "../src/queries/pantry/save-binding.ts";
import { updateBindingStatus } from "../src/queries/pantry/update-binding-status.ts";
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
  const advance = () => {
    instant = new Date("2026-01-02T05:00:00Z");
  };
  return { read, draft, edit, database, userId, advance };
}

test("public drafts refuse internal evidence and fingerprints", () => {
  const ratio_fingerprint = "a".repeat(64);
  for (const fields of [{ label }, { ratio_fingerprint }])
    assert.ok(!fieldsSchema.safeParse(fields).success);
  assert.ok(!storedDraftSchema.safeParse({ ratio_fingerprint: "bad" }).success);
});

test("model cannot set, overwrite, clear or remove browser-owned data", (context) => {
  const { draft, read, edit, database } = fixture(context);
  draft({ fields: {} });
  database.exec(
    "UPDATE grocery_batch_lines SET draft = json_set(draft, '$.food_id', NULL)",
  );
  edit({ writer: "model", fields: { amount: 200 } });
  edit({ writer: "wrapper", fields: { grocy_product_id: 1 } });
  assert.equal(read()?.lines[0]?.draft.food_id, null);
  const confirmed = edit({ fields: { amount: 200 } });
  for (const patch of [
    { writer: "model", fields: { kcal: 10 } },
    { writer: "model", fields: { kcal: null } },
    { writer: "wrapper", fields: { amount: 300 } },
    { writer: "model", remove: true },
    { writer: "model", evidence: { label } },
    { writer: "wrapper", evidence: { label } },
  ] as const)
    assert.throws(() => edit(patch), { code: "invalid_request" });
  for (const amount of [300, null])
    assert.throws(() => edit({ writer: "model", fields: { amount } }), {
      code: "grocery_field_sticky",
    });
  assert.deepEqual(read(), confirmed);
});

test("only current unheld draft state is eligible after evidence resolves ambiguity", (context) => {
  const { draft, edit, read, database } = fixture(context);
  draft();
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
  assert.equal(
    edit({ fields: { quantity_per_serving: 100 }, evidence: { label } })
      .lines[0]?.eligible,
    true,
  );
  for (const sql of [
    "UPDATE grocery_batch_lines SET state = 'ready'",
    "UPDATE grocery_batch_lines SET state = 'draft', restore_hold = 1",
    "UPDATE grocery_batch_lines SET restore_hold = 0; UPDATE grocery_batches SET generation = generation + 1",
  ]) {
    database.exec(sql);
    const line = read()?.lines[0];
    assert.equal(line?.lifecycle, "ready");
    assert.equal(line?.eligible, false);
  }
  assert.throws(() => edit({}), { code: "grocery_connection_changed" });
});

test("a definite miss needs two successful sources and no rejections", (context) => {
  const { draft, edit } = fixture(context);
  const ok = { usda: "ok", off: "ok" } as const;
  const lookup = { result: "no_match", sources: ok, rejected: 0 } as const;
  draft();
  const blocker = (patch: Partial<NonNullable<Draft["lookup"]>>) =>
    edit({ evidence: { lookup: { ...lookup, ...patch } } }).lines[0]?.blockers;
  assert.ok(blocker({})?.includes("lookup_definite_miss"));
  for (const status of [
    "rate_limited",
    "skipped",
    "unavailable",
    "not_called",
  ] as const) {
    assert.ok(
      blocker({ sources: { ...ok, usda: status } })?.includes(
        "lookup_needs_label",
      ),
    );
    assert.ok(
      blocker({ sources: { ...ok, off: status } })?.includes(
        "lookup_needs_label",
      ),
    );
  }
  assert.ok(blocker({ rejected: 1 })?.includes("lookup_needs_label"));
  assert.ok(blocker({ result: "needs_label" })?.includes("lookup_needs_label"));
  assert.equal(
    edit({ fields: { quantity_per_serving: 100 }, evidence: { label } })
      .lines[0]?.eligible,
    true,
  );
});

test("readiness uses verified kcal, rejects estimated zero and permits clearing overrides", (context) => {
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
    edit({
      fields: { quantity_per_serving: 100 },
      evidence: { label: { ...label, kcal: 0 } },
    }).lines[0]?.eligible,
    true,
  );
  assert.deepEqual(edit({ fields: { kcal: 0 } }).lines[0]?.blockers, [
    "unverified_zero_kcal",
  ]);
  const verified = { ...pick, kcal: 0 };
  assert.equal(
    edit({
      fields: { quantity_per_serving: 100, kcal: null },
      evidence: { picked_source: verified },
    }).lines[0]?.eligible,
    true,
  );
  assert.ok(
    edit({
      evidence: { manual_nutrients: { ...manual, kcal: 0 } },
    }).lines[0]?.blockers.includes("unverified_zero_kcal"),
  );
  edit({ fields: { kcal: 150 } });
  const restored = edit({
    fields: { kcal: null, quantity_per_serving: 100 },
    evidence: { label },
  });
  assert.equal(restored.lines[0]?.eligible, true);
});

test("receipt suggestions and invalid dates block readiness", (context) => {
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
  const confirmed = edit({ fields });
  assert.deepEqual(confirmed.lines[0]?.blockers, ["dates_need_confirmation"]);
  const dated = edit({ fields: { purchased_date: "2026-01-01" } });
  assert.ok(dated.lines[0]?.eligible);
  for (const [purchased_date, best_before_date, blocker] of [
    [undefined, "never", "dates_need_confirmation"],
    ["2026-01-02", "never", "future_purchase_date"],
    ["2026-01-01", "2025-12-31", "best_before_purchase"],
  ]) {
    const batch = draft({
      writer: "model",
      fields: { ...(purchased_date && { purchased_date }), best_before_date },
    });
    assert.ok(batch.lines.at(-1)?.blockers.includes(blocker ?? ""));
  }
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

test("conversion fallback requires both a confirmed unit and a confirmed ratio", (context) => {
  const { draft, edit } = fixture(context);
  const stock_intent = stock("box");
  const stock_confirmation = { amount: 200, unit: "box" };
  const blockers = (patch: Parameters<typeof edit>[0]) =>
    edit(patch).lines[0]?.blockers.includes("unit_needs_browser_entry");
  draft({ fields: { ...fields, stock_intent }, evidence: { label } });
  assert.ok(blockers({}));
  assert.ok(
    blockers({
      fields: { quantity_per_serving: null },
      evidence: { stock_confirmation },
    }),
  );
  assert.ok(edit({ fields: { quantity_per_serving: 1 } }).lines[0]?.eligible);
  assert.ok(blockers({ fields: { amount: 201 } }));
});

test("remove affects one unreserved draft and refuses held lines", (context) => {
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
});

const countIntent = stock("piece");
const countLabel = { ...label, serving_unit: "piece" };
const confirmation = { stock_confirmation: { amount: 200, unit: "piece" } };
const pick = { ...label, provenance: "verified", source_food_id: 1 } as const;
const manual = { ...label, provenance: "estimated" } as const;

test("confirmation requires browser provenance and legacy drafts load unconfirmed", (context) => {
  const { draft, edit, read, database } = fixture(context);
  assert.equal(
    draft({
      fields: { ...fields, stock_intent: countIntent },
      evidence: { label: countLabel, ...confirmation },
    }).lines[0]?.eligible,
    true,
  );
  database.exec(`UPDATE grocery_batch_lines
    SET provenance = json_set(provenance, '$.amount', 'suggestion')`);
  const suggested = read();
  assert.ok(
    suggested?.lines[0]?.blockers.includes("stock_unit_needs_confirmation"),
  );
  assert.throws(() => edit({ writer: "model", fields: { amount: 300 } }), {
    code: "grocery_field_sticky",
  });
  assert.deepEqual(read(), suggested);
  assert.equal(edit({ fields: { amount: 200 } }).lines[0]?.eligible, true);
  database.exec(`UPDATE grocery_batch_lines
    SET draft = json_remove(draft, '$.ratio_fingerprint', '$.stock_fingerprint')`);
  const legacy = read()?.lines[0];
  assert.ok(legacy?.blockers.includes("serving_quantity_needs_confirmation"));
  assert.ok(legacy?.blockers.includes("stock_unit_needs_confirmation"));
});

test("invalid stock confirmations leave the draft unchanged", (context) => {
  const { draft, edit, read } = fixture(context);
  draft({ writer: "model", fields: { amount: 200 } });
  const before = edit({
    fields: { stock_intent: countIntent },
    evidence: { label: countLabel },
  });
  const value = confirmation.stock_confirmation;
  for (const [fields, stock_confirmation] of [
    [{}, value],
    [{ amount: 200 }, { ...value, unit: "box" }],
    [{ amount: 200 }, { ...value, amount: 201 }],
    [{ amount: 200 }, { ...value, unit_target: { id: 2 } }],
  ] as const) {
    assert.throws(() => edit({ fields, evidence: { stock_confirmation } }), {
      code: "invalid_request",
    });
    assert.deepEqual(read(), before);
  }
  const unsafe = { ...countLabel, text: grocy.apiKey };
  assert.throws(() => edit({ evidence: { label: unsafe } }), {
    code: "grocery_text_refused",
  });
  assert.deepEqual(read(), before);
});

test("K1 a rescan requires kcal confirmed for the replacement food", (context) => {
  const { draft, edit, read } = fixture(context);
  const barcode = { code: "00123456000070", amount: 1 };
  const unknown = { ...label, kcal: null, protein_g: 2 };
  draft({
    fields: { ...fields, barcode, purchased_date: "2026-01-01", kcal: 150 },
    evidence: { label: unknown, raw_name: "Original" },
  });
  const equivalent = { ...barcode, code: "123456000070" };
  const renamed = edit({ fields: { name: "Typo fixed", barcode: equivalent } });
  assert.ok(renamed.lines[0]?.eligible);
  edit({ fields: { barcode: { ...barcode, code: "123456000071" } } });
  edit({
    fields: { stock_intent: stock(), quantity_per_serving: 100 },
    evidence: {
      label: { ...unknown, name: "Replacement", serving_size: 30 },
      stock_confirmation: { amount: 200, unit: "g" },
    },
  });
  const changed = read()?.lines[0];
  assert.deepEqual(changed?.blockers, ["missing_kcal"]);
  assert.equal(changed?.eligible, false);
  assert.equal(changed?.draft.amount, 200);
  assert.equal(changed?.draft.purchased_date, "2026-01-01");
});

test("K1 kcal entered on a bare scan follows that scan into its first evidence", (context) => {
  const barcode = { code: "123456000070", amount: 1 };
  const unknown = { ...label, kcal: null, protein_g: 2 };
  const smaller = { ...unknown, serving_size: 50 };
  for (const evidence of [
    { label: smaller },
    { picked_source: { ...smaller, source_food_id: pick.source_food_id } },
    { manual_nutrients: { ...unknown, provenance: manual.provenance } },
  ]) {
    const { draft, edit, read, database } = fixture(context);
    draft({ fields: { barcode, kcal: 150 } });
    const attached = edit({ fields, evidence: { label: unknown } });
    assert.ok(attached.lines[0]?.eligible);
    edit({ fields: { quantity_per_serving: 100 }, evidence });
    assert.deepEqual(read()?.lines[0]?.blockers, ["missing_kcal"]);
    assert.ok(edit({ fields: { kcal: 150 } }).lines[0]?.eligible);
    database.exec(
      "UPDATE grocery_batch_lines SET draft = json_remove(draft, '$.kcal_fingerprint')",
    );
    assert.ok(read()?.lines[0]?.blockers.includes("missing_kcal"));
  }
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

test("only owned food supplies kcal and the serving basis", async (context) => {
  const { database, admin, member } = await twoUsers(context, "access");
  const userId = admin.user.id;
  const { draft, edit } = fixture(context, {
    database,
    userId,
    username: admin.user.username,
  });
  const food_id = estimatedFood(database, userId);
  assert.equal(
    draft({ fields: { ...fields, food_id } }).lines[0]?.eligible,
    true,
  );
  const blockers = (fields: Draft) => edit({ fields }).lines[0]?.blockers;
  assert.ok(blockers({ kcal: 0 })?.includes("unverified_zero_kcal"));
  assert.ok(
    blockers({ food_id: estimatedFood(database, member.user.id) })?.includes(
      "missing_owned_food",
    ),
  );
  database.prepare("UPDATE foods SET kcal = NULL WHERE id = ?").run(food_id);
  assert.deepEqual(
    blockers({ food_id, kcal: 150, quantity_per_serving: 100 }),
    ["missing_kcal"],
  );
});

function boundFood(context: TestContext) {
  const setup = fixture(context);
  const { database, userId } = setup;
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
  return { ...setup, food_id, stock_intent, params };
}

test("only an active line reports a changed binding", (context) => {
  const { database, draft, read, edit, food_id, stock_intent, params } =
    boundFood(context);
  const unbound = { ...stock_intent, binding: null };
  const hasChanged = () =>
    read()?.lines[0]?.blockers.includes("binding_changed");
  const select = (intent: Draft["stock_intent"]) =>
    edit({ fields: { stock_intent: intent, quantity_per_serving: 100 } })
      .lines[0];
  assert.equal(
    draft({ fields: { ...fields, food_id, stock_intent: unbound } }).lines[0]
      ?.eligible,
    true,
  );
  saveBinding(database, params);
  assert.ok(hasChanged());
  for (const product of [{ id: 8 }, { create: { name: "Different" } }])
    assert.ok(
      select({ ...stock_intent, product })?.blockers.includes(
        "binding_changed",
      ),
    );
  assert.equal(select(stock_intent)?.eligible, true);
  updateBindingStatus(database, { status: "unit_mismatch" }, params);
  assert.ok(hasChanged());
  saveBinding(database, { ...params, change_token: randomUUID() });
  assert.ok(hasChanged());
  database.exec(
    "UPDATE grocery_batch_lines SET state = 'finished', plan = '{}'",
  );
  assert.equal(hasChanged(), false);
});

test("linked lines report conflicting stock details", () => {
  const barcode = { code: "123456000070", amount: 1 };
  const unit = { create: { name: "Pack", name_plural: "Packs" } };
  const stock_intent = { ...stock(), unit };
  const base = {
    ...fields,
    best_before_date: "never",
    barcode,
    stock_intent,
  } satisfies Draft;
  const withUnit = (unit: NonNullable<Draft["stock_intent"]>["unit"]) => ({
    stock_intent: { ...stock_intent, unit },
  });
  const cases: [string, Draft][] = [
    [
      "product_conflict",
      { stock_intent: { ...stock_intent, product: { id: 7 } } },
    ],
    ["stock_unit_conflict", withUnit({ id: 2 })],
    ["serving_quantity_conflict", { quantity_per_serving: 200 }],
    [
      "barcode_amount_conflict",
      { barcode: { code: "00123456000070", amount: 2 } },
    ],
    [
      "created_unit_conflict",
      withUnit({ create: { ...unit.create, name_plural: "Boxes" } }),
    ],
    [
      "created_product_location_conflict",
      { stock_intent: { ...stock("g", "Counter"), unit }, grocy_product_id: 7 },
    ],
  ];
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

test("food writes refuse competing sources and replace previous evidence", (context) => {
  const { draft, edit, read, database, userId } = fixture(context);
  const food_id = estimatedFood(database, userId);
  const before = draft({ evidence: { label } });
  for (const patch of [
    { fields: { food_id }, evidence: { label } },
    { evidence: { label, manual_nutrients: manual } },
  ])
    assert.throws(() => edit(patch), { code: "invalid_request" });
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

test("R3-1 a stale ratio cannot confirm a different identity", (context) => {
  const barcode = { code: "123456000070", amount: 1 };
  for (const id of ["R3-1a", "R3-1b", "R3-1c"] as const) {
    const { draft, edit, database, userId } = fixture(context);
    const owned = estimatedFood(database, userId);
    const deleted =
      id === "R3-1a" ? estimatedFood(database, userId) : undefined;
    const food_id = deleted ?? owned;
    assert.ok(
      draft({ fields: { ...fields, barcode, food_id } }).lines[0]?.eligible,
    );
    if (deleted)
      database.prepare("DELETE FROM foods WHERE id = ?").run(deleted);
    const rescanned = { ...barcode, code: "123456000071" };
    const next =
      id === "R3-1a"
        ? { fields: { food_id: owned } }
        : id === "R3-1b"
          ? { evidence: { picked_source: pick } }
          : { fields: { food_id, stock_intent: stock(), barcode: rescanned } };
    assert.deepEqual(
      edit(next).lines[0]?.blockers,
      ["serving_quantity_needs_confirmation"],
      id,
    );
  }
});

test("R3-2 a new barcode cannot inherit count confirmation with identical evidence", (context) => {
  const { draft, edit } = fixture(context);
  const barcode = { code: "123456000070", amount: 1 };
  const count = { ...fields, barcode, stock_intent: countIntent };
  draft({ fields: count, evidence: { label: countLabel, ...confirmation } });
  const changed = edit({
    fields: { ...count, barcode: { ...barcode, code: "123456000071" } },
    evidence: { label: countLabel },
  });
  assert.ok(
    changed.lines[0]?.blockers.includes("stock_unit_needs_confirmation"),
  );
  assert.equal(edit({ evidence: confirmation }).lines[0]?.eligible, true);
});

test("R3-3 current binding token does not authorize another Grocy unit", (context) => {
  const { draft, database, food_id, stock_intent, params } = boundFood(context);
  saveBinding(database, params);
  const wrongUnit = { ...stock_intent, unit: { id: 2 } };
  const line = draft({
    fields: { ...fields, food_id, stock_intent: wrongUnit },
  }).lines[0];
  assert.ok(line?.blockers.includes("binding_changed"));
});

test("a changed amount or binding invalidates a stock confirmation on read", (context) => {
  const { draft, database, edit, read, food_id, stock_intent, params } =
    boundFood(context);
  saveBinding(database, params);
  draft({
    fields: {
      ...fields,
      food_id,
      stock_intent: { ...stock_intent, stock_unit: "piece" },
    },
    evidence: confirmation,
  });
  const blocker = "stock_unit_needs_confirmation";
  assert.ok(!read()?.lines[0]?.blockers.includes(blocker));
  assert.ok(
    edit({ fields: { amount: 201 } }).lines[0]?.blockers.includes(blocker),
  );
  const restored = edit({ fields: { amount: 200 } }).lines[0];
  saveBinding(database, { ...params, change_token: randomUUID() });
  assert.ok(read()?.lines[0]?.blockers.includes(blocker));
  assert.deepEqual(read()?.lines[0]?.draft, restored?.draft);
});
