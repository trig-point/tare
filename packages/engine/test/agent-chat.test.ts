import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { writeEntry } from "../../../apps/web/src/outbox-http.ts";
import {
  chatSnapshot,
  agentChatPath as path,
} from "../src/agent/chat-contract.ts";
import { agentLimits } from "../src/agent/contract.ts";
import type { AgentDriver, AgentTurnRequest } from "../src/agent/driver.ts";
import type { SentRow } from "../src/agent/food-tools.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db.ts";
import { readGroceryBatch } from "../src/grocery/batch-store.ts";
import { resolveGrocyOwner } from "../src/grocy/config.ts";
import { mealKey } from "../src/meal-nutrition/index.ts";
import { insertMessage } from "../src/queries/agent-chat/insert-message.ts";
import { insertTurn } from "../src/queries/agent-chat/insert-turn.ts";
import { selectToolCall } from "../src/queries/agent-chat/select-tool-call.ts";
import { updateTurnProgress } from "../src/queries/agent-chat/update-turn-progress.ts";
import { countUsers } from "../src/queries/count-users.ts";
import { insertAccount } from "../src/queries/insert-account.ts";
import { insertFood } from "../src/queries/insert-food.ts";
import { insertIntakeEntry } from "../src/queries/insert-intake-entry.ts";
import { insertMealFood } from "../src/queries/insert-meal-food.ts";
import { insertSourceFood } from "../src/queries/insert-source-food.ts";
import { insertOrder } from "../src/queries/orders/insert-order.ts";
import { insertOrderMeal } from "../src/queries/orders/insert-order-meal.ts";
import { selectIntakeByClient } from "../src/queries/select-intake-by-client.ts";
import {
  cookie,
  credentials,
  dummyHash,
  requestedWith,
} from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import {
  createPantryService,
  grocy,
  pantryHarness,
} from "./support/pantry-fake.ts";
import { disabledStock } from "./support/stock.ts";

const now = "2026-01-01T00:00:00.000Z";
const progress = {
  kind: "turn",
  chat: "example-chat",
  turn: "example-turn",
  event: 1,
} as const;
const reply = { status: "ok", reply: "Example reply", limit: null } as const;
const first = "b5a63ee9-f6c1-43b9-83d2-7fb2cbb5dd55";
const other = "fb74350e-6f34-400b-86a6-a93624722973";
const third = "e09e708c-68d9-40f7-a9d1-5ff10be2d28e";
const testKey = "invented-model-placeholder";

function workspace(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "tare-agent-chat-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return (name: string) => join(directory, name);
}

async function setup(
  context: TestContext,
  file: string,
  driver: Partial<AgentDriver>,
  withPantry = false,
) {
  const connection = openDatabase(file);
  if (!countUsers(connection.database)?.count)
    insertAccount(connection.database, {
      username: credentials.username,
      password_hash: "fixture",
      access_email: null,
      timezone: "UTC",
      is_admin: 1,
      created_at: now,
    });
  let nowAt = now;
  let definition: string | null = "fixture";
  const resolveChatDriver = () =>
    definition === null
      ? { kind: "unavailable" as const, status: "agent_key_required" }
      : {
          kind: "available" as const,
          definition,
          driver: {
            history: "local",
            async runTurn() {
              assert.fail("Unexpected turn");
            },
            async settle() {
              assert.fail("Unexpected settlement");
            },
            async stop() {},
            async test() {},
            async deleteChat() {},
            ...driver,
          } satisfies AgentDriver,
        };
  const clock = { now: () => new Date(nowAt) };
  const pantry = withPantry
    ? createPantryService({
        database: connection.database,
        config: grocy,
        ownerId: resolveGrocyOwner(connection.database, grocy),
        clock,
      })
    : undefined;
  const options = {
    database: connection.database,
    config: {
      ...loadConfig({
        DATABASE_URL: file,
        TARE_SESSION_DAYS: "365",
        TARE_AGENT_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
        TARE_AGENT_MODEL: "fixture",
        TARE_AGENT_MODEL_API_KEY: testKey,
      }),
      grocy: withPantry ? grocy : null,
    },
    clock,
    pantry,
    stock: withPantry ? disabledStock : undefined,
    dummyHash,
    verifyPassword: async () => true,
    resolveChatDriver,
  };
  const app = createApp(options);
  const listening = Promise.withResolvers<number>();
  const server = serve(
    { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
    ({ port }) => listening.resolve(port),
  );
  const base = `http://127.0.0.1:${await listening.promise}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      await app.stopAgentChat();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      connection.close();
    }
  };
  context.after(close);
  app.startAgentChat();
  const session = cookie(
    await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { ...requestedWith, Connection: "close" },
      body: JSON.stringify(credentials),
    }),
  );
  const request = (resource: string, init: RequestInit = {}) =>
    fetch(`${base}${resource}`, {
      ...init,
      headers: {
        ...requestedWith,
        Connection: "close",
        Cookie: session,
        "Content-Type": "application/json",
      },
    });
  const call = (suffix = "", init: RequestInit = {}) =>
    request(`${path}${suffix}`, init);
  const read = async (after?: number) => {
    const response = await call(after === undefined ? "" : `?after=${after}`);
    assert.equal(response.status, 200);
    return chatSnapshot.parse(await response.json());
  };
  const start = (
    chat_id: number,
    client_message_id: string,
    text = "Example food",
  ) =>
    call("/turn", {
      method: "POST",
      body: JSON.stringify({ chat_id, client_message_id, text }),
    });
  const change = (suffix: string, body: object, method = "POST") =>
    call(suffix, { method, body: JSON.stringify(body) });
  return {
    read,
    request,
    start,
    change,
    close,
    database: connection.database,
    setNow: (value: string) => {
      nowAt = value;
    },
    setDefinition: (value: string | null) => {
      definition = value;
    },
    cleanup: app.cleanAgentChats,
  };
}

for (const scenario of [
  "second tab",
  "offline replay",
  "retry",
  "outbox retry after a lost response",
  "deleted entry",
  "replays while a turn is running",
  "a fast device clock",
  "an incomplete dish name",
  "an incomplete dish name on both rows",
  "an incomplete dish share",
  "an incomplete dish range",
  "a partial selection of shared dishes",
  "a partial edit and an explicit removal",
  "a returning eating-out edit",
  "an ineligible eating-out edit",
  "an eating-out edit on a meal on hand",
  "the next day after a confirmation",
  "an unconfirmed card past retention",
  "two rows of one meal",
  "a planned item with another row of the same meal",
  "an oversized meal edit",
]) {
  test(`A stored food card handles ${scenario}`, async (context) => {
    const file = workspace(context)("card.db");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const words = "Example food";
    let proposal: SentRow = { words, reference: null, servings: 1 };
    let turns = 0;
    let app = await setup(context, file, {
      history: "remote",
      async runTurn(request, save) {
        turns++;
        await save(progress);
        if (proposal.reference)
          await request.tools.execute(
            "search_foods",
            { name: words },
            {
              callId: "example-search",
              reply: "",
              signal: request.budget.signal,
            },
          );
        await request.tools.execute(
          "propose_entries",
          {
            rows:
              scenario === "a partial selection of shared dishes" &&
              proposal.dish
                ? [
                    proposal,
                    {
                      ...proposal,
                      words: "Another dish",
                      dish: { ...proposal.dish, dish: "Another dish" },
                    },
                  ]
                : scenario === "an incomplete dish name on both rows"
                  ? [proposal, { ...proposal, words: "Another dish" }]
                  : scenario === "a partial edit and an explicit removal" ||
                      (scenario === "deleted entry" && turns === 1)
                    ? [
                        proposal,
                        { words: "Another food", reference: null, servings: 1 },
                      ]
                    : [proposal],
          },
          {
            callId: "example-proposal",
            reply: "",
            signal: request.budget.signal,
          },
        );
        if (turns === 2) {
          entered.resolve();
          await release.promise;
        }
        return reply;
      },
    });
    const nutrients = {
      name: words,
      serving_size: 100,
      serving_unit: "g",
      kcal: 50,
      protein_g: 1,
      carbs_g: 1,
      fat_g: 1,
      fiber_g: null,
      kcal_low: null,
      kcal_high: null,
      provenance: "label" as const,
    };
    app.database.prepare("UPDATE users SET day_start_hour = 4").run();
    const tapped = "2026-01-01T03:59:00.000Z";
    app.setNow(tapped);
    const onHand =
      scenario === "deleted entry" ||
      scenario === "two rows of one meal" ||
      scenario === "a planned item with another row of the same meal" ||
      scenario === "an eating-out edit on a meal on hand" ||
      scenario === "an oversized meal edit";
    if (scenario === "offline replay") {
      const food = insertSourceFood(app.database, {
        ...nutrients,
        source: "usda",
        source_key: "example",
        brand: null,
        fetched_at: tapped,
      });
      assert.ok(food);
      proposal.reference = { kind: "source_food", id: food.id };
    } else if (
      scenario === "retry" ||
      scenario === "outbox retry after a lost response" ||
      scenario === "a partial selection of shared dishes" ||
      scenario.startsWith("an incomplete dish")
    ) {
      proposal = {
        ...proposal,
        servings: null,
        dish: {
          place: "Example restaurant",
          dish: scenario.startsWith("an incomplete dish name") ? null : words,
          low: scenario === "an incomplete dish range" ? null : 100,
          high: scenario === "an incomplete dish range" ? null : 200,
          ate: scenario === "an incomplete dish share" ? null : 1,
          of: 2,
        },
      };
    } else if (!onHand) {
      const food = insertFood(app.database, {
        ...nutrients,
        user_id: 1,
        source: null,
        source_food_id: null,
        restaurant:
          scenario === "a returning eating-out edit"
            ? "Example restaurant"
            : null,
      });
      assert.ok(food);
      proposal.reference = { kind: "food", id: food.id };
    } else {
      const meal = { service: "Example service", name: words, chef: null };
      const order = insertOrder(app.database, {
        user_id: 1,
        service: meal.service,
        delivery_date: "2025-12-31",
        status: "scheduled",
        created_at: tapped,
      });
      assert.ok(order);
      const orderMeal = insertOrderMeal(app.database, {
        ...meal,
        user_id: 1,
        order_id: order.id,
        quantity: 2,
        updated_at: tapped,
      });
      assert.ok(orderMeal);
      const food = insertMealFood(app.database, {
        ...nutrients,
        ...meal,
        user_id: 1,
        source: "Example label",
        serving_size: 1,
        serving_unit: "meal",
        meal_name: words,
        meal_key: mealKey(meal),
      });
      assert.ok(food);
      proposal.reference = { kind: "food", id: food.id };
      if (
        scenario === "two rows of one meal" ||
        scenario === "a planned item with another row of the same meal"
      )
        proposal.servings = 2;
      if (scenario === "a planned item with another row of the same meal") {
        const make = async (resource: string, body: object, status: number) => {
          const response = await app.request(`/api/plan/${resource}`, {
            method: "POST",
            body: JSON.stringify(body),
          });
          const result = await response.json();
          assert.equal(response.status, status, JSON.stringify(result));
          return result;
        };
        const { template } = await make(
          "templates",
          {
            action: "create",
            name: "Example day",
            slots: [
              { name: "Dinner", start_minute: 0, end_minute: 1440, share: 100 },
            ],
          },
          201,
        );
        const { day_type } = await make(
          "day-types",
          {
            action: "create",
            name: "Example type",
            template_id: template.id,
          },
          201,
        );
        await make("day-type", { day_type_id: day_type.id }, 200);
        await make("slot", { position: 0, meal_id: orderMeal.id }, 201);
      }
    }
    const { chat_id } = await app.read();
    assert.equal((await app.start(chat_id, first)).status, 202);
    await finished(app, context.signal);
    const initial = await app.read();
    assert.ok(initial.card, "The proposal was saved as an active card");
    const [row, second] = initial.card.rows;
    assert.ok(row);
    const target = { chat_id, card_revision: initial.card_revision };
    const edit = {
      ...target,
      rows: [
        { id: row.id, words: row.words, reference: row.reference, servings: 2 },
      ],
    };
    const confirm = (revision: number, eaten_at?: string, ids = [row.id]) =>
      app.change("/card/confirm", {
        chat_id,
        card_revision: revision,
        row_ids: ids,
        eaten_at,
      });
    const entries = () =>
      app.database
        .prepare(
          "SELECT id, client_id, day, eaten_at, servings FROM intake_entries",
        )
        .all();
    if (scenario === "outbox retry after a lost response") {
      const queued = {
        seq: 1,
        client_id: first,
        person_id: 1,
        kind: "card_confirm" as const,
        state: "pending" as const,
        revision: 0,
        body: {
          chat_id,
          card_revision: initial.card_revision,
          row_ids: [row.id],
          rows: [{ id: row.id, name: words, kcal: 75, dish: true }],
          dish_key: initial.card.dish_key,
          day: initial.card.local_day,
          eaten_at: tapped,
        },
      };
      let loseResponse = true;
      const fetcher: typeof fetch = async (resource, init) => {
        const response = await app.request(String(resource), init);
        if (loseResponse) {
          loseResponse = false;
          throw new Error("Connection lost");
        }
        return response;
      };
      assert.equal(
        (await writeEntry(queued, { fetch: fetcher })).type,
        "retry",
      );
      assert.equal(entries().length, 1);
      assert.equal(
        (await writeEntry(queued, { fetch: fetcher })).type,
        "card_acknowledged",
      );
      assert.equal(entries().length, 1);
      return;
    }
    const startAnother = async () => {
      assert.equal((await app.start(chat_id, other)).status, 202);
      await entered.promise;
    };
    if (scenario === "replays while a turn is running") {
      assert.equal((await confirm(initial.card_revision)).status, 200);
      await startAnother();
      try {
        assert.equal((await confirm(initial.card_revision)).status, 200);
        assert.equal(entries().length, 1);
      } finally {
        release.resolve();
      }
      return;
    }
    if (scenario === "a fast device clock") {
      assert.equal(
        (await confirm(initial.card_revision, "2026-01-01T04:00:00.000Z"))
          .status,
        200,
      );
      assert.equal((entries()[0] as { eaten_at: string }).eaten_at, tapped);
      return;
    }
    if (scenario.startsWith("an incomplete dish")) {
      const result = await confirm(
        initial.card_revision,
        undefined,
        initial.card.rows.map(({ id }) => id),
      );
      assert.equal(result.status, 400);
      assert.equal((await result.json()).error.code, "card_row_incomplete");
      assert.deepEqual(entries(), []);
      return;
    }
    if (scenario === "a partial selection of shared dishes") {
      assert.ok(row.dish && second?.dish);
      const partial = await confirm(initial.card_revision);
      assert.equal(partial.status, 400);
      assert.equal((await partial.json()).error.code, "card_dishes_together");
      assert.deepEqual(entries(), []);
      assert.equal(
        (await confirm(initial.card_revision, undefined, [row.id, second.id]))
          .status,
        200,
      );
      assert.equal(entries().length, 2);
      return;
    }
    if (scenario === "a partial edit and an explicit removal") {
      assert.ok(second);
      assert.equal((await app.change("/card", edit, "PATCH")).status, 200);
      const afterEdit = await app.read();
      assert.deepEqual(
        afterEdit.card?.rows.map(({ id }) => id),
        [row.id, second.id],
      );
      assert.equal(
        (
          await app.change(
            "/card",
            {
              ...target,
              card_revision: afterEdit.card_revision,
              rows: [],
              remove_row_ids: [second.id],
            },
            "PATCH",
          )
        ).status,
        200,
      );
      assert.deepEqual(
        (await app.read()).card?.rows.map(({ id }) => id),
        [row.id],
      );
      return;
    }
    if (scenario === "a returning eating-out edit") {
      assert.equal(
        (
          await app.change(
            "/card",
            {
              ...edit,
              rows: [{ ...edit.rows[0], eating_out: false }],
            },
            "PATCH",
          )
        ).status,
        200,
      );
      await startAnother();
      release.resolve();
      const afterTurn = await finished(app, context.signal);
      const returned = afterTurn.card?.rows[0];
      assert.ok(returned && returned.id !== row.id);
      assert.equal(returned.eating_out, false);
      assert.equal(
        (await confirm(afterTurn.card_revision, undefined, [returned.id]))
          .status,
        200,
      );
      assert.deepEqual(
        app.database.prepare("SELECT eating_out FROM intake_entries").get(),
        { eating_out: 0 },
      );
      return;
    }
    if (
      scenario === "an ineligible eating-out edit" ||
      scenario === "an eating-out edit on a meal on hand"
    ) {
      assert.ok(row.food);
      if (scenario === "an eating-out edit on a meal on hand")
        assert.ok(row.on_hand);
      else assert.equal(row.food.can_tag_eating_out, false);
      const response = await app.change(
        "/card",
        {
          ...edit,
          rows: [{ ...edit.rows[0], servings: 1, eating_out: true }],
        },
        "PATCH",
      );
      assert.equal(response.status, 400);
      assert.equal(
        (await response.json()).error.code,
        "eating_out_not_allowed",
      );
      assert.equal((await app.read()).card_revision, initial.card_revision);
      return;
    }
    if (scenario === "an unconfirmed card past retention") {
      app.setNow("2026-01-02T04:00:00.000Z");
      assert.equal((await app.read()).card?.read_only, true);
      app.setNow("2026-02-03T04:00:00.000Z");
      await app.cleanup();
      const cleared = await app.read();
      assert.notEqual(cleared.chat_id, chat_id);
      assert.equal(cleared.card, null);
      return;
    }
    if (scenario === "the next day after a confirmation") {
      assert.equal((await confirm(initial.card_revision)).status, 200);
      const logged = await app.read();
      app.setNow("2026-01-01T04:00:00.000Z");
      const nextDay = await app.read(logged.history_from);
      assert.ok(nextDay.history_from > logged.history_from);
      assert.deepEqual(
        nextDay.messages.map(({ role }) => role),
        ["divider"],
      );
      app.setNow("2026-01-02T04:00:00.000Z");
      const idleDay = await app.read(nextDay.history_from);
      assert.deepEqual(idleDay.messages, []);
      assert.equal(idleDay.history_from, nextDay.history_from);
      app.setNow("2026-01-31T04:01:00.000Z");
      app.cleanup();
      const cleared = await app.read();
      assert.notEqual(cleared.chat_id, chat_id);
      assert.equal(cleared.card, null);
      return;
    }
    if (scenario === "an oversized meal edit") {
      assert.ok(row.on_hand);
      const result = await app.change("/card", edit, "PATCH");
      assert.equal(result.status, 400);
      assert.equal(
        (await result.json()).error.code,
        "card_meal_servings_exceeded",
      );
      return;
    }
    if (
      scenario === "two rows of one meal" ||
      scenario === "a planned item with another row of the same meal"
    ) {
      assert.ok(second && row.on_hand && second.on_hand);
      assert.equal(row.on_hand.meal_id, second.on_hand.meal_id);
      const [firstResult, secondResult] = await Promise.all([
        confirm(initial.card_revision),
        confirm(initial.card_revision, undefined, [second.id]),
      ]);
      assert.deepEqual([firstResult.status, secondResult.status], [200, 200]);
      assert.equal(
        (await app.read()).messages.filter(({ role }) => role === "divider")
          .length,
        1,
      );
      assert.deepEqual(
        entries()
          .map((entry) => (entry as { client_id: string }).client_id)
          .sort(),
        [row.id, second.id].sort(),
      );
      assert.deepEqual(
        app.database.prepare("SELECT quantity FROM order_meals").get(),
        { quantity: 0 },
      );
      if (scenario.startsWith("a planned")) {
        assert.ok(row.on_hand.planned);
        assert.deepEqual(
          app.database.prepare("SELECT state FROM planned_items").get(),
          { state: "eaten" },
        );
        assert.deepEqual(
          app.database
            .prepare(
              "SELECT planned_item_id FROM meal_actions WHERE mutation_id = ?",
            )
            .get(row.id),
          { planned_item_id: row.on_hand.planned.id },
        );
      }
      return;
    }
    if (scenario === "second tab") {
      assert.equal((await app.start(chat_id, other)).status, 202);
      await entered.promise;
      try {
        assert.equal((await confirm(initial.card_revision)).status, 409);
        assert.equal((await app.change("/card", edit, "PATCH")).status, 200);
      } finally {
        release.resolve();
      }
      await finished(app, context.signal);
      await app.close();
      app = await setup(context, file, { history: "remote" });
      app.setNow(tapped);
      app.setDefinition("changed");
      const edited = await app.read();
      assert.ok(edited.history_from > initial.history_from);
      assert.equal(edited.card?.rows[0]?.id, row.id);
      assert.equal(edited.card?.rows[0]?.servings, 2);
      assert.equal((await confirm(initial.card_revision)).status, 409);
      assert.deepEqual(entries(), []);
      const confirmations = await Promise.all([
        confirm(edited.card_revision),
        confirm(edited.card_revision),
      ]);
      assert.deepEqual(
        confirmations.map(({ status }) => status),
        [200, 200],
      );
      assert.deepEqual(
        entries().map((entry) => (entry as { servings: number }).servings),
        [2],
      );
      return;
    }
    if (scenario === "offline replay") {
      app.setNow("2026-01-01T04:00:00.000Z");
      const newDay = await app.read();
      assert.equal(newDay.card?.read_only, true);
      assert.equal((await app.change("/card", edit, "PATCH")).status, 409);
      const late = await confirm(initial.card_revision);
      assert.equal(late.status, 409);
      assert.equal((await late.json()).error.code, "card_expired");
      assert.deepEqual(entries(), []);
      assert.equal((await confirm(initial.card_revision, tapped)).status, 200);
      assert.deepEqual((await app.read(newDay.history_from)).messages, []);
      assert.deepEqual(entries(), [
        {
          id: 1,
          client_id: row.id,
          day: "2025-12-31",
          eaten_at: tapped,
          servings: 1,
        },
      ]);
      return;
    }
    assert.equal((await confirm(initial.card_revision)).status, 200);
    const saved = await app.read();
    assert.equal(saved.card?.rows[0]?.logged, true);
    assert.ok(saved.history_from > initial.history_from);
    assert.equal(saved.messages.at(-1)?.role, "divider");
    assert.equal(entries().length, 1);
    if (scenario === "retry") {
      assert.deepEqual(
        app.database.prepare("SELECT client_id FROM meal_receipts").get(),
        { client_id: initial.card.dish_key },
      );
    } else {
      assert.deepEqual(
        app.database.prepare("SELECT mutation_id FROM meal_actions").get(),
        { mutation_id: row.id },
      );
      assert.ok(second);
      await startAnother();
      release.resolve();
      const replaced = await finished(app, context.signal);
      assert.ok(replaced.card?.rows[0]?.id !== row.id);
      assert.equal(
        (await confirm(initial.card_revision, undefined, [second.id])).status,
        409,
      );
      const [entry] = entries() as { id: number }[];
      assert.ok(entry);
      assert.equal(
        (await app.request(`/api/intake/${entry.id}`, { method: "DELETE" }))
          .status,
        200,
      );
      await app.close();
      app = await setup(context, file, { history: "remote" });
      app.setNow(tapped);
    }
    assert.equal((await confirm(initial.card_revision)).status, 200);
    assert.equal(entries().length, scenario === "deleted entry" ? 0 : 1);
    if (scenario === "retry")
      assert.equal((await app.read()).card?.rows[0]?.logged, true);
  });
}

async function finished(
  app: Awaited<ReturnType<typeof setup>>,
  signal: AbortSignal,
) {
  while (true) {
    signal.throwIfAborted();
    const snapshot = await app.read();
    if (snapshot.turn?.state === "finished")
      return { ...snapshot, turn: snapshot.turn };
    await setImmediate(undefined, { signal });
  }
}

test("a manually logged card row stays out of the next turn", async (context) => {
  let turns = 0;
  let nextContext = "";
  const app = await setup(context, workspace(context)("manual.db"), {
    async runTurn(request) {
      turns++;
      if (turns === 1)
        await request.tools.execute(
          "propose_entries",
          { rows: [{ words: "Example food", reference: null, servings: 1 }] },
          { callId: "proposal", reply: "", signal: request.budget.signal },
        );
      else nextContext = request.context;
      return reply;
    },
  });
  const { chat_id } = await app.read();
  assert.equal((await app.start(chat_id, first)).status, 202);
  const initial = await finished(app, context.signal);
  const row = initial.card?.rows[0];
  assert.ok(row);
  assert.equal(
    (
      await app.request("/api/intake", {
        method: "POST",
        body: JSON.stringify({
          client_id: row.id,
          name: "Example food",
          kcal: 100,
          provenance: "estimated",
          eaten_at: now,
        }),
      })
    ).status,
    201,
  );
  assert.equal((await app.read()).card?.rows[0]?.logged, true);
  const otherUser = insertAccount(app.database, {
    username: "example-other",
    password_hash: "fixture",
    access_email: null,
    timezone: "UTC",
    is_admin: 0,
    created_at: now,
  });
  const saved = selectIntakeByClient(app.database, {
    user_id: 1,
    client_id: row.id,
  });
  assert.ok(otherUser && saved);
  assert.ok(
    insertIntakeEntry(app.database, {
      ...saved,
      user_id: otherUser.id,
      food_id: null,
    }),
  );
  assert.equal(
    (await app.request(`/api/intake/${saved.id}`, { method: "DELETE" })).status,
    200,
  );
  assert.equal((await app.read()).card?.rows[0]?.logged, false);
  assert.equal(
    (
      await app.request("/api/intake", {
        method: "POST",
        body: JSON.stringify({
          client_id: row.id,
          name: "Example food",
          kcal: 100,
          provenance: "estimated",
          eaten_at: now,
        }),
      })
    ).status,
    201,
  );
  assert.equal((await app.read()).card?.rows[0]?.logged, true);
  assert.equal(
    (await app.start(chat_id, other, "Another request")).status,
    202,
  );
  await finished(app, context.signal);
  assert.match(nextContext, /^Current rows: \[\]/);
  assert.doesNotMatch(nextContext, /Example food/);
});

test("the stored chat keeps an accepted Harborwall reply when its deadline expires", async (context) => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  context.mock.method(AbortSignal, "timeout", (ms: number) =>
    ms === agentLimits.turnMs ? deadline.signal : timeout(ms),
  );
  const accepted = Promise.withResolvers<void>();
  const app = await setup(context, workspace(context)("chat.db"), {
    history: "remote",
    async runTurn(request, save) {
      await save({ ...progress, reply: reply.reply, endTurnAccepted: true });
      const expired = new Promise<void>((resolve) =>
        request.budget.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      accepted.resolve();
      await expired;
      return reply;
    },
    async settle() {
      return { kind: "unknown" };
    },
  });
  const { chat_id } = await app.read();
  assert.equal((await app.start(chat_id, first)).status, 202);
  await accepted.promise;
  deadline.abort();
  const snapshot = await finished(app, context.signal);
  assert.equal(snapshot.turn.result.status, "ok");
  assert.equal(snapshot.messages.at(-1)?.content, reply.reply);
});

test("a remote failure keeps its status after settlement stops the turn", async (context) => {
  let stopped = false;
  const app = await setup(context, workspace(context)("chat.db"), {
    history: "remote",
    async runTurn(_request, save) {
      await save(progress);
      return { status: "limit_reached", limit: "turn_time", reply: "" };
    },
    async settle() {
      return stopped
        ? {
            kind: "finished",
            progress,
            outcome: { status: "aborted", reply: "", limit: null },
          }
        : { kind: "active", progress };
    },
    async stop() {
      stopped = true;
    },
  });
  const { chat_id } = await app.read();
  assert.equal((await app.start(chat_id, first)).status, 202);
  const snapshot = await finished(app, context.signal);
  assert.equal(snapshot.turn.result.status, "limit_reached");
  assert.equal(stopped, true);
});

test("A disconnected tab gets its reply on return and a second tab cannot start a turn", async (context) => {
  const gate = Promise.withResolvers<void>();
  let runs = 0;
  const app = await setup(context, workspace(context)("chat.db"), {
    async runTurn(request, save) {
      runs++;
      await save(progress);
      await gate.promise;
      assert.equal(request.budget.signal.aborted, false);
      return reply;
    },
  });
  const { chat_id } = await app.read();
  try {
    const started = await app.start(chat_id, first);
    const [retried, conflict] = await Promise.all([
      app.start(chat_id, first),
      app.start(chat_id, other),
    ]);
    assert.equal(started.status, 202);
    assert.equal(retried.status, 202);
    assert.equal((await started.json()).id, (await retried.json()).id);
    assert.equal(conflict.status, 409);
    assert.equal(
      (await app.start(chat_id, first, "Different text")).status,
      409,
    );
  } finally {
    gate.resolve();
  }
  const snapshot = await finished(app, context.signal);
  assert.equal(runs, 1);
  assert.deepEqual(
    snapshot.messages.map(({ content }) => content),
    ["Example food", reply.reply],
  );
  app.setDefinition(null);
  assert.equal((await app.read()).history_from, snapshot.history_from);
  app.setDefinition("fixture");
  const lastId = snapshot.messages.at(-1)?.id;
  assert.ok(lastId);
  assert.deepEqual((await app.read(lastId)).messages, []);
  app.database.prepare("UPDATE users SET day_start_hour = 4").run();
  app.setNow("2026-01-01T03:59:00.000Z");
  const beforeDay = await app.read();
  app.setNow("2026-01-01T04:00:00.000Z");
  const afterDay = await app.read(beforeDay.history_from);
  assert.ok(afterDay.history_from > beforeDay.history_from);
  assert.equal(afterDay.messages.at(-1)?.role, "divider");
  app.setDefinition("changed");
  assert.equal((await app.read()).history_from, afterDay.history_from);
  assert.equal((await app.change("/new", { chat_id })).status, 204);
  assert.equal((await app.read()).history_from, afterDay.history_from);
  for (let day = 2; day <= 30; day++) {
    app.setNow(new Date(Date.UTC(2026, 0, day, 4)).toISOString());
    assert.equal((await app.read()).chat_id, chat_id);
  }
  assert.equal((await app.start(chat_id, other, "Recent food")).status, 202);
  await finished(app, context.signal);
  app.setNow("2026-02-01T04:00:00.000Z");
  await app.read();
  app.cleanup();
  const retained = await app.read();
  assert.equal(retained.chat_id, chat_id);
  assert.equal(retained.history_from, retained.messages.at(-1)?.id);
  assert.deepEqual(
    retained.messages.map(({ content }) => content),
    ["Recent food", reply.reply, ""],
  );
  assert.equal((await app.start(chat_id, first, "Recent retry")).status, 202);
  await finished(app, context.signal);
  assert.equal((await app.change("", { chat_id }, "DELETE")).status, 204);
  const fresh = await app.read();
  assert.notEqual(fresh.chat_id, chat_id);
  assert.deepEqual(fresh.messages, []);
  app.cleanup();
  assert.notEqual((await app.read()).chat_id, fresh.chat_id);
});

test("Startup settles the in-flight snapshot through HTTP without starting another turn", async (context) => {
  const file = workspace(context);
  const saved = Promise.withResolvers<void>();
  const app = await setup(context, file("before.db"), {
    history: "remote",
    async runTurn(request, save) {
      await save(progress);
      const propose = () =>
        request.tools.execute(
          "propose_entries",
          { rows: [{ words: "Example food", reference: null, servings: 1 }] },
          { callId: "fixture-call", reply: "", signal: request.budget.signal },
        );
      assert.deepEqual(await propose(), {
        output: { accepted: true },
        endTurn: true,
      });
      assert.deepEqual(await propose(), {
        output: { accepted: true },
        endTurn: true,
      });
      saved.resolve();
      await new Promise<void>((resolve) =>
        request.budget.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return reply;
    },
    async settle() {
      return { kind: "missing" };
    },
  });
  const { chat_id } = await app.read();
  assert.equal((await app.start(chat_id, first)).status, 202);
  await saved.promise;
  await app.database.backup(file("restart.db"));
  await app.close();
  const gate = Promise.withResolvers<void>();
  let settlements = 0;
  const restarted = await setup(context, file("restart.db"), {
    history: "remote",
    async settle(savedProgress) {
      settlements++;
      assert.deepEqual(savedProgress, progress);
      await gate.promise;
      return { kind: "finished", progress, outcome: reply };
    },
  });
  try {
    assert.equal((await restarted.read()).turn?.state, "settling");
    assert.equal((await restarted.start(chat_id, other)).status, 409);
  } finally {
    gate.resolve();
  }
  assert.equal(
    (await finished(restarted, context.signal)).turn.result.reply,
    reply.reply,
  );
  assert.equal(settlements, 1);
});

test("Stop keeps local history and shutdown aborts the next active turn", async (context) => {
  const startedFirst = Promise.withResolvers<void>();
  const startedAgain =
    Promise.withResolvers<Pick<AgentTurnRequest, "messages" | "context">>();
  const file = workspace(context)("shutdown.db");
  let stops = 0;
  const app = await setup(context, file, {
    async runTurn(request, save) {
      await save(progress);
      if (request.messageId === other) startedAgain.resolve(request);
      else startedFirst.resolve();
      await new Promise<void>((resolve) =>
        request.budget.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return reply;
    },
    async settle() {
      return { kind: "missing" };
    },
    async stop(current) {
      assert.deepEqual(current, progress);
      assert.equal(app.database.open, true);
      if (++stops === 2) await new Promise<never>(() => {});
    },
  });
  const { chat_id } = await app.read();
  const started = await app.start(chat_id, first);
  assert.equal(started.status, 202);
  const { id } = await started.json();
  await startedFirst.promise;
  assert.equal(
    (await app.change("/stop", { chat_id, turn_id: id })).status,
    204,
  );
  const stopped = await finished(app, context.signal);
  assert.equal(stopped.turn.result.status, "aborted");
  assert.equal(stopped.history_from, 0);
  assert.equal((await app.start(chat_id, other, "Another food")).status, 202);
  const next = await startedAgain.promise;
  assert.ok(
    next.context.includes(
      JSON.stringify({ role: "user", content: "Example food" }),
    ),
  );
  assert.deepEqual(
    next.messages.map(({ content }) => content),
    ["Another food"],
  );
  await app.close();
  assert.equal(stops, 2);
  const restarted = await setup(context, file, {});
  const reopened = await restarted.read();
  assert.equal(reopened.turn?.result?.status, "aborted");
  assert.equal(reopened.history_from, 0);
});

test("Requests settle an orphaned remote turn once and preserve a withheld result", async (context) => {
  const gate = Promise.withResolvers<void>();
  let settlements = 0;
  const app = await setup(context, workspace(context)("orphan.db"), {
    history: "remote",
    async runTurn(_request, save) {
      await save(progress);
      return { ...reply, reply: testKey };
    },
    async settle() {
      if (++settlements === 1) {
        await gate.promise;
        return { kind: "missing" };
      }
      return { kind: "finished", progress, outcome: reply };
    },
  });
  const { chat_id } = await app.read();
  const user = insertMessage(app.database, {
    chat_id,
    role: "user",
    content: "Orphaned request",
    created_at: now,
  });
  assert.ok(user);
  insertTurn(app.database, {
    id: user.id,
    chat_id,
    client_message_id: first,
    card_revision: 0,
  });
  updateTurnProgress(
    app.database,
    { progress: JSON.stringify(progress) },
    { id: user.id },
  );
  app.setNow("2026-02-01T00:00:00.000Z");
  app.cleanup();
  try {
    assert.equal((await app.read()).turn?.state, "settling");
    assert.equal((await app.start(chat_id, other)).status, 409);
    assert.equal(settlements, 1);
    assert.equal((await app.read()).turn?.state, "settling");
    assert.equal((await app.start(chat_id, third)).status, 409);
    app.setNow(now);
  } finally {
    gate.resolve();
  }
  const recovered = await finished(app, context.signal);
  assert.equal(recovered.turn.result.status, "agent_incomplete");
  assert.deepEqual(
    recovered.messages.map(({ role }) => role),
    ["user", "divider"],
  );
  assert.equal(settlements, 1);
  assert.equal((await app.start(chat_id, other)).status, 202);
  assert.equal(
    (await finished(app, context.signal)).turn.result.status,
    "agent_failed",
  );
});

test("a stored turn replays a grocery tool call without executing it again", async (context) => {
  const callId = "fixture-grocery-call";
  const outputs: object[] = [];
  const app = await setup(
    context,
    workspace(context)("grocery.db"),
    {
      async runTurn(request, save) {
        await save(progress);
        const toolContext = {
          callId,
          reply: "",
          signal: request.budget.signal,
        };
        outputs.push(
          await request.tools.execute(
            "grocery_add_lines",
            { names: ["Example oat drink"] },
            toolContext,
          ),
        );
        outputs.push(
          await request.tools.execute(
            "grocery_add_lines",
            { names: ["Example oat drink"] },
            toolContext,
          ),
        );
        return reply;
      },
    },
    true,
  );
  const { chat_id } = await app.read();
  const started = await app.start(
    chat_id,
    first,
    "I bought example oat drink.",
  );
  assert.equal(started.status, 202);
  const { id } = await started.json();
  assert.equal((await finished(app, context.signal)).turn.result.status, "ok");
  const expected = { output: { lines: [1], existing: [] }, endTurn: false };
  assert.deepEqual(outputs, [expected, expected]);
  assert.equal(
    selectToolCall(app.database, { turn_id: id, call_id: callId })?.result,
    JSON.stringify(expected),
  );
  const ownerId = resolveGrocyOwner(app.database, grocy);
  assert.ok(ownerId);
  const batch = readGroceryBatch(app.database, {
    config: grocy,
    userId: ownerId,
  }).batch;
  assert.deepEqual(
    batch?.lines.map(({ draft }) => draft.name),
    ["Example oat drink"],
  );
});

test("Chat polling withholds Grocy credentials and private addresses", async (context) => {
  const { admin, database } = await pantryHarness(
    context,
    undefined,
    "fallback",
  );
  const chat = chatSnapshot.parse(await (await admin.request(path)).json());
  let after = 0;
  for (const content of [grocy.apiKey, grocy.url]) {
    const message = insertMessage(database, {
      chat_id: chat.chat_id,
      role: "assistant",
      content,
      created_at: now,
    });
    assert.ok(message);
    const response = await admin.request(`${path}?after=${after}`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: { code: "pantry_response_withheld" },
    });
    after = message.id;
  }
});
