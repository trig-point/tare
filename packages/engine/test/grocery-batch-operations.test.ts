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
import { createPantryService, grocy, json } from "./support/pantry-fake.ts";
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
const version = ({ id, revision }: { id: number; revision: number }) => ({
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
  const grocery = createGroceryService({
    ...options,
    client: createGroceryClient(options),
    refresh: async () => {},
  });
  const pantry = createPantryService(options);
  refreshAll.mock.resetCalls();
  const request = (suffix = "", body?: unknown) =>
    json(admin, path + suffix, body);
  const draft = async (input = {}) =>
    (await request("/draft", { ...newDraft, ...input })).body.batch;
  return { ...result, config, refreshAll, request, draft };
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
      const state = action === "discard" ? "discarded" : "closed";
      const ended = await fixture.request(`/${action}`, version(batch));
      const body = { batch_id: batch.id, state };
      assert.deepEqual(ended, { status: 200, body });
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

test("close rolls back an earlier abandon while sending, then permits a replaced reset after recovery", async (context) => {
  const { database, admin, request, draft } = await setup(context, "fallback");
  const batch = await draft(version(await draft()));
  const userId = admin.user.id;
  const now = Number(clock.now());
  const fence = acquireGroceryBatchLease(database, userId, batch.id, now);
  assert.ok(fence);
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
