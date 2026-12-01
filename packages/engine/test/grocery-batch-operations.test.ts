import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { acquireGroceryBatchLease } from "../src/grocery/batch-lease.ts";
import { createGroceryService } from "../src/grocery/flow.ts";
import { readGrocery } from "../src/grocery/store.ts";
import { createGroceryClient } from "../src/grocy/grocery.ts";
import * as registry from "../src/operations/index.ts";
import { isGroceryOperation, isPantryOperation } from "../src/pantry/egress.ts";
import { recoverRequests } from "../src/pantry/requests.ts";
import { readBatchLease } from "../src/queries/grocery/read-batch-lease.ts";
import { readConnection } from "../src/queries/pantry/read-connection.ts";
import * as auth from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  createPantryService,
  grocy,
  grocyFetch,
  json,
} from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";
import { twoUsers } from "./support/two-users.ts";

const path = "/api/pantry/groceries/batch";
const newDraft = {
  batch_id: null,
  batch_revision: null,
  line: null,
  line_revision: null,
  fields: {},
};
const ends = ["discard", "cancel", "close"];
const late = <Value extends object>(get: () => Value) =>
  new Proxy({} as Value, { get: (_target, key) => Reflect.get(get(), key) });
const clock = { now: () => new Date("2026-01-01T00:00:00Z") };
const version = ({
  id,
  revision,
}: {
  id: number;
  revision: number | string;
}) => ({
  batch_id: id,
  batch_revision: revision,
});
function error(status: number, code: string) {
  return { status, body: { error: { code } } };
}

type Mode = "access" | "fallback";
async function setup(context: TestContext, mode: Mode, available = true) {
  const identity = mode === "access" ? auth.accessConfig.identity : { mode };
  const config = { ...auth.accessConfig, identity };
  config.grocy = grocy;
  const refreshAll = context.mock.fn();
  const result = await twoUsers(context, mode, {
    config,
    stock: disabledStock,
    homeAssistant: { refreshAll },
    pantry: late(() => pantry),
    grocery: available ? late(() => grocery) : undefined,
  });
  const { database, admin } = result;
  const options = { database, config: grocy, ownerId: admin.user.id, clock };
  const vendor = grocyFetch({});
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient({ ...options, fetch: vendor.fetch }),
    refresh: async () => {},
  });
  const pantry = createPantryService(options);
  refreshAll.mock.resetCalls();
  const request = (suffix = "", body?: unknown) =>
    json(admin, path + suffix, body);
  const draft = async (input = {}) =>
    (await request("/draft", { ...newDraft, ...input })).body.batch;
  return { ...result, config, refreshAll, request, draft, grocery, vendor };
}

for (const mode of ["access", "fallback"] as const)
  test(`batch routes enforce owner and availability in ${mode}`, async (context) => {
    const fixture = await setup(context, mode);
    const unavailable = await setup(context, mode, false);
    const initial = await fixture.draft();
    const removal = { ...version(initial), line: 1, line_revision: 1 };
    assert.deepEqual(
      await json(fixture.member, `${path}/remove`, removal),
      error(404, "grocery_not_found"),
    );
    const denied = await json(fixture.member, path);
    assert.deepEqual(denied, error(404, "grocery_not_found"));
    const missing = await unavailable.request();
    assert.deepEqual(missing, error(503, "pantry_unavailable"));
    for (const action of ends) {
      const batch = action === ends[0] ? initial : await fixture.draft();
      const database = fixture.database;
      database.exec("UPDATE grocery_batch_lines SET restore_hold = 1");
      const state = action === "discard" ? "discarded" : "closed";
      const ended = await fixture.request(`/${action}`, version(batch));
      const body = { batch_id: batch.id, state };
      assert.deepEqual(ended, { status: 200, body });
      const stored = database.prepare(
        "SELECT state FROM grocery_batch_lines WHERE batch_id = ?",
      );
      const expected = action === "discard" ? undefined : "cancelled";
      assert.equal(stored.pluck().get(batch.id), expected);
    }
    assert.equal(fixture.refreshAll.mock.callCount(), 0);
    const read = await fixture.admin.request(path);
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("Cache-Control"), "no-store");
    fixture.config.grocy = null;
    const disabled = await fixture.request();
    assert.deepEqual(disabled, error(503, "pantry_disabled"));
  });

test("batch routes refuse a mapped Access service credential and stay out of agent registries", async (context) => {
  const fixture = await setup(context, "access");
  await auth.mcpSession(context, fixture, fixture.admin.user.id);
  const headers = auth.assertionHeader(
    await auth.signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  for (const action of ["read", "draft", "remove", ...ends]) {
    const suffix = action === "read" ? "" : `/${action}`;
    const input =
      action === "draft"
        ? newDraft
        : { ...version({ id: 1, revision: 1 }), line: 1, line_revision: 1 };
    const response = await fixture.app.request(path + suffix, {
      headers,
      method: suffix ? "POST" : "GET",
      body: suffix ? JSON.stringify(input) : undefined,
    });
    await auth.rejection(response, 403, "forbidden");
    const name =
      action === "remove" ? "remove_grocery_line" : `${action}_grocery_batch`;
    assert.ok(isGroceryOperation(name) && isPantryOperation(name), name);
    const lists = [
      registry.agentOperations,
      registry.agentOperationsFor("access"),
      registry.agentOperationsFor("fallback"),
    ];
    for (const agents of lists)
      assert.ok(agents.every((operation) => operation.name !== name));
  }
});

test("late USDA key withholds read and draft text while preserving the close revision", async (context) => {
  const { config, draft, request, admin } = await setup(context, "fallback");
  const name = "invented-late-vendor-key";
  const batch = await draft({ fields: { name } });
  assert.deepEqual(batch.lines[0].provenance, { name: "browser" });
  const stale = { ...version(batch), batch_revision: 0 };
  const refused = await request("/cancel", stale);
  assert.deepEqual(refused, error(409, "grocery_batch_changed"));
  config.usdaApiKey = name;
  const hidden = { ...batch, withheld: true, lines: [] };
  assert.deepEqual(await request(), { status: 200, body: { batch: hidden } });
  const drafted = await draft(version(batch));
  assert.deepEqual(drafted, { ...hidden, revision: 2 });
  config.usdaApiKey = "withheld";
  const response = await admin.request(path);
  assert.deepEqual([response.status, await response.text()], [503, ""]);
  assert.equal((await request("/close", version(drafted))).status, 200);
});

function seedRequests(database: Awaited<ReturnType<typeof setup>>["database"]) {
  database.exec(`
    UPDATE grocery_batch_lines SET state = 'executing', plan = '{}';
    INSERT INTO foods (user_id, name, provenance) SELECT user_id, 'Example grains', 'estimated' FROM grocery_batches;
    INSERT INTO grocery_batch_request_ids (user_id, mutation_id, batch_id, line_number)
      SELECT user_id, printf('00000000-0000-4000-8000-%012d', number), grocery_batches.id, number
      FROM grocery_batches JOIN grocery_batch_lines ON batch_id = grocery_batches.id;
    INSERT INTO grocery_requests (user_id, mutation_id, plan_hash, plan, generation, url, username, restore_nonce, food_id, food_fingerprint, state, created_at, updated_at)
      SELECT reservations.user_id, mutation_id, printf('%064d', 0), '{}', grocery_batches.generation, pantry_connection.url, pantry_connection.username,
        restore_nonce, foods.id, printf('%064d', 0), 'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      FROM grocery_batch_request_ids reservations JOIN grocery_batches ON grocery_batches.id = reservations.batch_id
      JOIN foods ON foods.user_id = reservations.user_id CROSS JOIN pantry_connection;
    INSERT INTO grocery_steps (request_id, number, kind, state, transaction_id, claim_token, product_id, stock_log_max, updated_at)
      SELECT id, 1, 'stock_add', 'adopted', '123', NULL, NULL, NULL, updated_at FROM grocery_requests WHERE mutation_id LIKE '%001'
      UNION ALL SELECT id, 1, 'stock_add', 'sending', NULL, mutation_id, 7, 0, updated_at FROM grocery_requests WHERE mutation_id LIKE '%002';
  `);
}

test("close rolls back an earlier abandon while sending, then permits a replaced reset after recovery", async (context) => {
  const { database, admin, request, draft } = await setup(context, "fallback");
  const batch = await draft(version(await draft()));
  const userId = admin.user.id;
  const now = Number(clock.now());
  const fence = acquireGroceryBatchLease(database, userId, batch.id, now);
  assert.ok(fence);
  seedRequests(database);
  const first = "00000000-0000-4000-8000-000000000001";
  const second = "00000000-0000-4000-8000-000000000002";
  const decision = { request_mutation_id: first, mutation_id: randomUUID() };
  const abandon = await json(admin, "/api/pantry/groceries/abandon", decision);
  const reset = () =>
    json(admin, "/api/pantry/connection/reset", { replaced: true });
  const read = (id: string) => readGrocery(database, userId, id);
  const close = () => request("/close", version(batch));
  assert.deepEqual(abandon, error(409, "grocery_batch_reserved"));
  assert.deepEqual(await reset(), error(409, "pantry_requests_unresolved"));
  assert.equal(readConnection(database)?.reset_required, 1);
  const requests = () => [read(first), read(second)];
  const lease = () => readBatchLease(database, { ...fence, now });
  const before = [await request(), requests(), lease()];
  assert.deepEqual(before[2], [{ token: fence.token }]);
  assert.deepEqual(await close(), error(409, "grocery_batch_busy"));
  assert.deepEqual([await request(), requests(), lease()], before);
  recoverRequests(database, clock);
  assert.equal((await close()).status, 200);
  assert.equal(read(first)?.steps[0]?.transaction_id, "123");
  assert.equal((await reset()).status, 200);
  assert.equal(readConnection(database)?.generation, 2);
});

test("owner can remove a draft after retrying with the current line revision", async (context) => {
  const fixture = await setup(context, "access");
  const batch = await fixture.draft();
  const removal = { ...version(batch), line: 1, line_revision: 0 };
  assert.deepEqual(
    await fixture.request("/remove", removal),
    error(409, "grocery_batch_changed"),
  );
  const removed = await fixture.request("/remove", {
    ...removal,
    line_revision: batch.lines[0].revision,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.batch.lines, []);
  assert.equal(removed.body.batch.revision, batch.revision + 1);
});

test("restore holds sendable lines before clearing the marker and reconciliation requires evidence", async (context) => {
  const { database, draft, request, grocery, vendor, config } = await setup(
    context,
    "fallback",
  );
  await draft(version(await draft()));
  seedRequests(database);
  for (let number = 3; number <= 6; number++)
    await draft(version((await request()).body.batch));
  database.exec(`
    UPDATE grocery_batch_lines SET state = 'ready' WHERE number = 3;
    UPDATE grocery_batch_lines SET state = 'finished', plan = '{}' WHERE number = 5;
    UPDATE grocery_batch_lines SET state = 'cancelled' WHERE number = 6;
    INSERT INTO grocery_batches (user_id, state, generation, restore_nonce)
      SELECT user_id, 'closed', generation, restore_nonce FROM grocery_batches;
    INSERT INTO grocery_batch_lines (batch_id, number, state)
      SELECT id, 1, 'draft' FROM grocery_batches WHERE state = 'closed';
  `);
  const read = async () => (await request()).body.batch;
  const reconcile = (
    batch: Awaited<ReturnType<typeof read>>,
    line: number,
    evidence = "closure",
    patch = {},
  ) =>
    request("/reconcile", {
      ...version(batch),
      line,
      line_revision: batch.lines[line - 1].revision,
      evidence,
      ...patch,
    });
  const locked = error(409, "grocery_line_locked");
  const busy = error(409, "grocery_batch_busy");
  const stale = error(409, "grocery_batch_changed");
  const closedRevision = database
    .prepare("SELECT revision FROM grocery_batches WHERE state = 'closed'")
    .pluck();
  const closedBefore = closedRevision.get();
  const before = await read();
  assert.deepEqual(await reconcile(before, 4), locked);
  recoverRequests(database, clock);
  assert.deepEqual(await read(), before);
  database.exec("INSERT INTO pantry_backup_marker VALUES (1)");
  recoverRequests(database, clock);
  const held = await read();
  assert.equal(closedRevision.get(), closedBefore);
  recoverRequests(database, clock);
  assert.deepEqual(await read(), held);
  const marker = database.prepare("SELECT id FROM pantry_backup_marker");
  const holds = database.prepare(
    "SELECT restore_hold FROM grocery_batch_lines ORDER BY batch_id, number",
  );
  assert.deepEqual(
    [marker.get(), holds.pluck().all()],
    [undefined, [1, 1, 1, 1, 0, 0, 0]],
  );
  const counter = (revision: string) => Number(revision.split(":")[1]);
  assert.equal(counter(held.revision), before.revision + 1);
  for (const [index, old] of before.lines.entries())
    assert.equal(
      counter(held.lines[index].revision) - old.revision,
      Number(index < 4),
    );
  const removal = {
    ...version(held),
    line: 4,
    line_revision: held.lines[3].revision,
  };
  const edit = { ...removal, fields: {} };
  const changed = await request("/draft", edit);
  assert.deepEqual(changed, error(409, "grocery_connection_changed"));
  database.exec(
    "UPDATE grocery_batches SET restore_nonce = (SELECT nonce FROM grocery_restore_nonce) WHERE state = 'active'",
  );
  const removed = await request("/remove", removal);
  assert.deepEqual(removed, error(409, "grocery_line_locked"));
  const current = await read();
  assert.equal(current.connection, "current");
  const { eligible, restore_hold } = current.lines[3];
  assert.deepEqual([eligible, restore_hold], [false, 1]);
  const inflight = context.mock.method(grocery, "executeInFlight", () => true);
  assert.deepEqual(await reconcile(held, 4), busy);
  inflight.mock.restore();
  assert.deepEqual(await reconcile(held, 1, "purchase_recorded"), busy);
  database.exec(
    "UPDATE grocery_requests SET state = 'binding_pending' WHERE id = 1",
  );
  assert.deepEqual(await reconcile(held, 1, "purchase_recorded"), busy);
  for (const patch of [
    { line: 7 },
    { line_revision: 0 },
    { batch_revision: before.revision },
  ])
    assert.deepEqual(await reconcile(held, 4, "closure", patch), stale);
  assert.equal((await reconcile(held, 4, "retry")).status, 400);
  assert.deepEqual(await reconcile(held, 4, "purchase_recorded"), locked);
  database.exec(
    "UPDATE grocery_requests SET state = 'abandoned' WHERE id = 2; UPDATE grocery_requests SET state = 'completed' WHERE id = 1",
  );
  assert.deepEqual(await reconcile(held, 2), locked);
  database.exec(
    "UPDATE grocery_steps SET state = 'sending', claim_token = 'example-claim' WHERE request_id = 2",
  );
  assert.deepEqual(await reconcile(held, 2), locked);
  database.exec(
    "UPDATE grocery_steps SET kind = 'unit', state = 'confirmed', claim_token = NULL, object_id = 17 WHERE request_id = 2",
  );
  assert.deepEqual(await reconcile(held, 2, "purchase_recorded"), locked);
  assert.deepEqual(await reconcile(held, 1), locked);
  assert.deepEqual(await read(), current);
  const closed = (await reconcile(held, 4)).body.batch;
  const purchased = (await reconcile(closed, 1, "purchase_recorded")).body
    .batch;
  const outcomes = [0, 1, 3].map((index) => {
    const { state, restore_hold } = purchased.lines[index];
    return `${state}:${restore_hold}`;
  });
  assert.deepEqual(outcomes, ["finished:0", "executing:1", "cancelled:0"]);
  for (const index of [0, 3])
    assert.equal(
      counter(purchased.lines[index].revision),
      counter(held.lines[index].revision) + 1,
    );
  assert.equal(counter(purchased.revision), counter(held.revision) + 2);
  config.usdaApiKey = "Fixture pantry oats";
  database
    .prepare("UPDATE grocery_batch_lines SET draft = ? WHERE number = 4")
    .run(JSON.stringify({ name: config.usdaApiKey }));
  const withheld = await reconcile(purchased, 2);
  assert.equal(withheld.status, 200);
  assert.deepEqual(withheld, await request());
  assert.deepEqual(
    [withheld.body.batch.withheld, withheld.body.batch.lines],
    [true, []],
  );
  delete config.usdaApiKey;
  const settled = (await read()).lines[1];
  assert.deepEqual([settled.state, settled.restore_hold], ["cancelled", 0]);
  assert.deepEqual(vendor.calls, []);
});

test("restore rejects revisions from live edits and successive restores of the same backup", async (context) => {
  const { database, draft, request } = await setup(context, "fallback");
  const backup = await draft();
  const input = (batch: typeof backup) => ({
    ...version(batch),
    line: 1,
    line_revision: batch.lines[0].revision,
  });
  const edited = await draft({
    ...input(backup),
    fields: { name: "Example rice" },
  });
  const nonce = database
    .prepare("SELECT nonce FROM grocery_restore_nonce")
    .pluck()
    .get();
  const restore = async () => {
    database
      .prepare("UPDATE grocery_batches SET revision = ?")
      .run(backup.revision);
    database
      .prepare(
        "UPDATE grocery_batch_lines SET revision = ?, draft = '{}', provenance = '{}', restore_hold = 0",
      )
      .run(backup.lines[0].revision);
    database
      .prepare("UPDATE grocery_restore_nonce SET nonce = ?, restored_at = NULL")
      .run(nonce);
    database.exec("INSERT INTO pantry_backup_marker VALUES (1)");
    recoverRequests(database, clock);
    return (await request()).body.batch;
  };
  const restored = await restore();
  const stale = error(409, "grocery_batch_changed");
  assert.deepEqual(await request("/close", version(edited)), stale);
  assert.deepEqual(
    await request("/reconcile", { ...input(edited), evidence: "closure" }),
    stale,
  );
  const again = await restore();
  const earlier = { ...input(restored), evidence: "closure" };
  assert.deepEqual(await request("/reconcile", earlier), stale);
  assert.deepEqual(
    await request("/reconcile", { ...earlier, ...version(again) }),
    stale,
  );
  assert.equal((await request("/close", version(again))).status, 200);
  const fresh = await draft();
  const renamed = await request("/rename", {
    ...input(fresh),
    name: "Example oats",
  });
  assert.equal(renamed.body.batch?.lines[0].draft.name, "Example oats");
});
