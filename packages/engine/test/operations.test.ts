import assert from "node:assert/strict";
import { Hono } from "hono";
import type { AuthEnv } from "../src/auth/middleware.ts";
import { toPublicUser } from "../src/auth/routes.ts";
import { loadConfig } from "../src/config.ts";
import { mountOperations } from "../src/operations/http.ts";
import { agentOperations, operations } from "../src/operations/index.ts";
import {
  defineOperation,
  executeOperation,
  type Operation,
  OperationError,
  type OperationOptions,
} from "../src/operations/registry.ts";
import {
  accessConfig,
  accessFixture,
  assertionHeader,
  cookie,
  dummyHash,
  fixture,
  issuedAt,
  rejection,
  requestedWith,
  signAccessToken,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";

const browser = operations.find(
  (operation) => operation.name === "session_check",
);
assert.ok(browser);
const whoami = agentOperations[0];
assert.ok(whoami);
const fallbackConfig = loadConfig({ DATABASE_URL: ":memory:" });
const dependencies = (database: ReturnType<typeof fixture>["database"]) => ({
  database,
  config: fallbackConfig,
  clock: { now: () => issuedAt },
  dummyHash,
  verifyPassword: async () => false,
  signInLimiter: { waiting: 0 },
});

test("registry constrains public and administrator operations and inventories every app route", (context) => {
  assert.deepEqual(
    operations
      .filter((operation) => operation.name.includes("calendar"))
      .map((operation) => [operation.name, operation.callerClass]),
    [
      ["read_calendar_settings", "browser"],
      ["save_calendar_settings", "browser"],
    ],
  );
  assert.deepEqual(
    agentOperations.map((operation) => operation.name),
    [
      "whoami",
      "oura_backfill",
      "log_food",
      "log_meal_parts",
      "edit_intake",
      "log_weight",
      "edit_weight",
      "delete_intake",
      "delete_weight",
      "today",
      "find_food",
      "list_usual_foods",
      "search_foods",
      "mark_holiday",
      "unmark_holiday",
      "request_day_sign_off",
      "skip_day",
      "add_day_note",
      "list_unsigned_days",
      "read_day",
      "read_daily_goals",
      "weight_history",
      "body_fat_history",
      "save_body_scan",
      "list_body_scans",
      "delete_body_scan",
      "lookup_barcode",
      "search_online",
      "search_food_candidates",
      "add_source_food",
      "list_questions",
      "ask_entry_nutrition",
      "answer_question",
      "log_signal",
      "log_activity",
      "log_habit",
      "delete_habit",
      "read_signals",
      "replace_activity_sets",
      "add_activity_set",
      "update_activity_set",
      "remove_activity_set",
      "discard_activity",
      "delete_activity",
      "read_activities",
      "eat_meal",
      "link_meal_entry",
      "mark_delivery",
      "record_order",
      "list_meals_on_hand",
      "save_profile",
      "read_profile",
      "save_regular_meal",
      "log_regular_meal",
      "import_restaurant_items",
      "list_restaurant_picks",
      "record_restaurant_measurement",
      "promote_restaurant_variant",
      "create_food",
      "edit_food",
      "save_batch_food",
      "attach_food_barcode",
      "save_recipe",
      "list_recipes",
      "set_recipe_method",
      "drop_recipe",
      "restore_recipe",
      "save_day_template",
      "save_slot_shares",
      "save_day_type",
      "set_default_day_type",
      "set_day_type",
      "read_day_plan",
      "plan_slot",
      "planned_item_action",
      "read_plan",
      "next_slot",
      "read_plan_settings",
      "save_plan_settings",
      "start_week",
      "read_plan_week",
      "set_plan_day",
      "add_order_intent",
      "change_order_intent",
      "cancel_order_intent",
      "read_order_intents",
      "report_payment_cards",
      "report_order_cart",
      "list_due_orders",
      "claim_order",
      "report_order_result",
      "check_week",
      "submit_week",
      "read_week_context",
      "plan_batch",
      "mark_batch_bought",
      "mark_batch_prepped",
      "move_container",
      "freeze_container",
      "discard_container",
      "list_pantry",
      "refresh_pantry",
      "reset_pantry_connection",
      "propose_pantry_binding",
      "save_pantry_binding",
      "delete_pantry_binding",
      "list_pantry_recipes",
      "save_recipe_nutrition_link",
      "delete_recipe_nutrition_link",
      "list_pantry_requests",
      "reconcile_pantry_request",
      "pantry_suggestion_context",
      "save_shopping_minimum",
      "refresh_shopping_list",
      "propose_grocery",
      "execute_grocery",
      "adopt_grocery_step",
      "abandon_grocery",
      "read_grocery",
      "record_grocery_order",
      "amend_grocery_order",
      "stage_grocery_setup",
      "list_grocery_order",
      "read_workout_schedule",
      "replace_workout_schedule",
      "today_workout",
      "save_movement",
      "list_movements",
      "get_movement",
      "remove_movement",
      "save_training_place",
      "save_training_machine",
      "save_training_limit",
      "remove_training_place",
      "remove_training_machine",
      "remove_training_limit",
      "get_training_context",
      "list_medications",
      "save_medication",
      "log_dose",
      "skip_dose",
      "undo_dose",
      "snooze_dose",
      "save_hold",
      "delete_hold",
    ],
  );
  assert.deepEqual(
    operations
      .filter((operation) => operation.callerClass === "public")
      .map((operation) => operation.name),
    ["open_sign_in", "sign_in"],
  );
  for (const operation of operations) {
    assert.ok(!operation.admin || operation.callerClass === "browser");
    if (operation.method === "GET") {
      const params = Object.fromEntries(
        [...operation.path.matchAll(/:(\w+)/g)].map((match) => [
          match[1],
          match[1] === "generation"
            ? "1"
            : match[1] === "session"
              ? "example_session"
              : "2026-01-01",
        ]),
      );
      const expected = Object.hasOwn(params, "generation")
        ? { ...params, generation: 1 }
        : params;
      assert.deepEqual(operation.input.parse(params), expected);
    }
    if (operation.method === "POST" || operation.method === "PATCH")
      assert.ok(operation.bodyLimit, `${operation.name} has no body limit`);
  }
  assert.throws(() => defineOperation({ ...browser, callerClass: "public" }));
  assert.throws(() => defineOperation({ ...whoami, admin: true }));
  for (const mode of ["access", "fallback"] as const) {
    const makeSetup = mode === "access" ? accessFixture : fixture;
    const setup = makeSetup(context);
    const infrastructure = [
      "GET /health",
      "POST /api/inbound/email",
      "GET /api/oura/callback",
      "ALL /api/photo/body-scan",
      "ALL /api/photo/estimate",
      "ALL /api/agent/chat",
      "ALL /api/agent/chat/*",
      "GET /api/agent/chat",
      "POST /api/agent/chat/turn",
      "PATCH /api/agent/chat/card",
      "POST /api/agent/chat/card/confirm",
      "POST /api/agent/chat/stop",
      "POST /api/agent/chat/new",
      "DELETE /api/agent/chat",
      "ALL /api/food/agent/rows",
      "ALL /api/food/agent/turn",
      "ALL /api/pantry/groceries/agent/turn",
      "ALL /api/pantry/groceries/batch/photo/label",
      "ALL /api/pantry/groceries/batch/photo/receipt",
      "POST /api/photo/body-scan",
      "POST /api/photo/estimate",
      "POST /api/food/agent/rows",
      "POST /api/food/agent/turn",
      "POST /api/pantry/groceries/agent/turn",
      "POST /api/pantry/groceries/batch/photo/label",
      "POST /api/pantry/groceries/batch/photo/receipt",
      "ALL /api/settings/agent",
      "ALL /api/settings/agent/test",
      "GET /api/settings/agent",
      "PUT /api/settings/agent",
      "DELETE /api/settings/agent",
      "POST /api/settings/agent/test",
      ...(mode === "access" ? ["GET /mcp", "POST /mcp", "DELETE /mcp"] : []),
    ];
    const registryApp = new Hono<AuthEnv>();
    mountOperations(registryApp, operations, {
      ...dependencies(setup.database),
      config: mode === "access" ? accessConfig : fallbackConfig,
    });
    // One entry per handler, so a second handler on a registered route counts.
    const inventory = (app: Hono<AuthEnv>) =>
      app.routes
        .filter((route) => route.method !== "ALL" || route.path !== "/*")
        .map((route) => `${route.method} ${route.path}`)
        .sort();
    const assertInventory = (app: Hono<AuthEnv>) => {
      const handMounted = inventory(app).filter((route) =>
        infrastructure.includes(route),
      );
      assert.deepEqual(
        inventory(app),
        [...inventory(registryApp), ...handMounted].sort(),
      );
      assert.deepEqual([...new Set(handMounted)], [...infrastructure].sort());
    };
    assertInventory(setup.app);
    for (const mountExtra of [
      (app: Hono<AuthEnv>) =>
        app.all("/api/extra", (honoContext) => honoContext.body(null)),
      (app: Hono<AuthEnv>) =>
        app.get("/api/me", (honoContext) => honoContext.body(null)),
    ]) {
      const extra = makeSetup(context);
      mountExtra(extra.app);
      assert.throws(() => assertInventory(extra.app));
    }
    assert.throws(() =>
      mountOperations(
        setup.app,
        [browser, browser],
        dependencies(setup.database),
      ),
    );
    assert.throws(() =>
      mountOperations(
        setup.app,
        [browser, { ...browser, name: "duplicate" }],
        dependencies(setup.database),
      ),
    );
  }
});

test("operation execution controls refresh, combines guards and stops pre-aborted handlers", async (context) => {
  const { database, admin } = fixture(context);
  const config = { ...fallbackConfig, usdaApiKey: "fixture-key" };
  const refreshAll = context.mock.fn();
  const homeAssistant = { refreshAll };
  const deps = { ...dependencies(database), config, homeAssistant };
  const respond: Operation["handler"] = () => ({ status: 204 });
  const handler = context.mock.fn<Operation["handler"]>(respond);
  const operation = { ...whoami, method: "POST", handler } as const;
  const identity = { person: admin, credential: "session" } as const;
  const run = (options?: OperationOptions) =>
    executeOperation(operation, {}, identity, deps, options);
  const unsafeEgress = (value: string) => value === "custom";
  await run({ skipHomeAssistantRefresh: true, unsafeEgress });
  const execution = handler.mock.calls[0]?.arguments[1].execution;
  assert.ok(execution);
  for (const value of ["fixture-key", "custom"])
    assert.equal(execution.unsafeEgress?.(value), true);
  assert.equal(refreshAll.mock.callCount(), 0);
  await run();
  assert.equal(refreshAll.mock.callCount(), 1);
  const aborted = run({ signal: AbortSignal.abort() });
  await assert.rejects(aborted, { name: "AbortError" });
  assert.equal(handler.mock.callCount(), 2);
});

test("executor enforces the caller-class table and rereads administrator roles", async (context) => {
  const setup = fixture(context);
  const deps = dependencies(setup.database);
  const publicOperation = defineOperation({
    ...whoami,
    name: "sign_in",
    method: "POST",
    path: "/api/session",
    modes: ["fallback"],
    callerClass: "public",
    handler: () => ({
      status: 200,
      body: { user: toPublicUser(setup.admin) },
    }),
  });
  const policyOperations: Operation[] = [publicOperation, browser, whoami];
  for (const [credential, allowed] of [
    [undefined, [true, false, false]],
    ["session", [true, true, true]],
    ["access", [true, true, true]],
    ["service", [true, false, true]],
  ] as const) {
    const identity = {
      credential,
      person: credential ? setup.admin : undefined,
    };
    for (const [index, operation] of policyOperations.entries()) {
      if (allowed[index])
        assert.equal(
          (await executeOperation(operation, {}, identity, deps)).status,
          200,
        );
      else
        await assert.rejects(executeOperation(operation, {}, identity, deps), {
          status: credential ? 403 : 401,
        });
    }
  }
  const adminOperation = { ...browser, admin: true };
  setup.database
    .prepare("UPDATE users SET is_admin = 0 WHERE id = ?")
    .run(setup.admin.id);
  await assert.rejects(
    executeOperation(
      adminOperation,
      {},
      { credential: "session", person: setup.admin },
      deps,
    ),
    { status: 403 },
  );
  await assert.rejects(
    executeOperation(
      browser,
      { owner: setup.admin.id },
      { credential: "session", person: setup.admin },
      deps,
    ),
    { code: "invalid_request" },
  );
});

test("HTTP caller classes, input errors and owner scoping preserve existing routes", async (context) => {
  const fallback = fixture(context);
  const access = accessFixture(context);
  const browserHeaders = assertionHeader(await signAccessToken());
  const userResponse = await access.app.request("/api/users", {
    method: "POST",
    headers: { ...browserHeaders, ...requestedWith },
    body: JSON.stringify({
      username: "second-person",
      email: "second@example.com",
    }),
  });
  assert.equal(userResponse.status, 201);
  const { user } = await userResponse.json();
  const mappingResponse = await access.app.request("/api/agent-tokens", {
    method: "POST",
    headers: { ...browserHeaders, ...requestedWith },
    body: JSON.stringify({
      client_id: "example-service",
      user_id: access.admin.id,
      name: "example",
    }),
  });
  assert.equal(mappingResponse.status, 201);
  const { agent_token: mapping } = await mappingResponse.json();
  const serviceHeaders = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-service" }),
  );
  for (const [app, headers, statuses] of [
    [fallback.app, {}, [401, 401]],
    [fallback.app, { Cookie: cookie(await fallback.signIn()) }, [200, 200]],
    [access.app, browserHeaders, [200, 200]],
    [access.app, serviceHeaders, [200, 403]],
  ] as const) {
    for (const [index, path] of ["/api/me", "/api/session"].entries())
      assert.equal(
        (await app.request(path, { headers })).status,
        statuses[index],
      );
  }
  await rejection(
    await access.app.request("/api/users", {
      method: "POST",
      headers: { ...serviceHeaders, ...requestedWith },
      body: JSON.stringify({ username: "denied", email: "denied@example.com" }),
    }),
    403,
    "forbidden",
  );
  assert.equal(
    access.database
      .prepare<[], { count: number }>("SELECT count(*) AS count FROM users")
      .get()?.count,
    2,
  );
  await rejection(
    await access.app.request("/api/users", {
      method: "POST",
      headers: { ...browserHeaders, ...requestedWith },
      body: "{",
    }),
    400,
    "invalid_request",
  );
  const otherHeaders = assertionHeader(
    await signAccessToken({ email: "second@example.com" }),
  );
  await rejection(
    await access.app.request(`/api/agent-tokens/${mapping.id}`, {
      method: "DELETE",
      headers: { ...otherHeaders, ...requestedWith },
      body: JSON.stringify({ user_id: access.admin.id }),
    }),
    404,
    "not_found",
  );
  assert.equal(
    (
      await (
        await access.app.request("/api/agent-tokens", {
          headers: browserHeaders,
        })
      ).json()
    ).agent_tokens.length,
    1,
  );
  assert.notEqual(user.id, access.admin.id);
  await rejection(
    await access.app.request("/api/agent-tokens/unmatched/child", {
      headers: serviceHeaders,
    }),
    403,
    "forbidden",
  );
});

test("HTTP output enforcement withholds extra fields and cookie effects and preserves error headers", async (context) => {
  const setup = fixture(context);
  const headers = { ...requestedWith, Cookie: cookie(await setup.signIn()) };
  const original = whoami.handler;
  context.after(() => {
    whoami.handler = original;
  });
  const logged = context.mock.method(console, "error", () => {});
  for (const extra of [{ password_hash: "private-value" }, {}]) {
    whoami.handler = () => ({
      status: 200,
      body: {
        user: {
          ...toPublicUser(setup.admin),
          ...(Object.keys(extra).length === 0
            ? { private_field: "private-value" }
            : {}),
        },
        ...extra,
      },
      effects: { setSessionCookie: "must-not-be-sent" },
    });
    await rejection(
      await setup.app.request("/api/me", { headers }),
      500,
      "internal",
    );
  }
  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments),
    [
      ["operation_output_rejected", "whoami"],
      ["operation_output_rejected", "whoami"],
    ],
  );
  whoami.handler = () => {
    throw new OperationError(503, "busy", { "Retry-After": "1" });
  };
  const response = await setup.app.request("/api/me", { headers });
  await rejection(response, 503, "busy");
  assert.equal(response.headers.get("Retry-After"), "1");
  whoami.handler = () => ({
    status: 204,
    effects: { clearSessionCookie: true },
  });
  const empty = await setup.app.request("/api/me", { headers });
  assert.equal(empty.status, 204);
  assert.equal(await empty.text(), "");
  assert.match(empty.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
});
