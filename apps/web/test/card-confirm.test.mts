import assert from "node:assert/strict";
import {
  MutationObserver,
  onlineManager,
  QueryClient,
} from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cardPendingRows, todayWithCardConfirms } from "../src/card-confirm.ts";
import { StoredChatClient } from "../src/stored-chat-api.ts";
import {
  acknowledgement,
  fixture,
  json,
  other,
  person,
  session,
} from "./outbox-support.mts";
import { test } from "./support.mts";
import "./tsx.mts";

const { RejectedEntries } = await import("../src/outbox-editor.tsx");
const { confirmationOptions, saveAndConfirm } = await import(
  "../src/stored-chat.tsx"
);

const row = {
  id: "0eaf7279-f5d9-4e20-b98f-9beec622f04e",
  name: "Example meal",
  kcal: 200,
  dish: true,
};
const confirm = {
  chat_id: 1,
  card_revision: 2,
  rows: [row],
  dish_key: crypto.randomUUID(),
  day: "2026-01-01",
};

test("offline confirmation keeps the tap time and skips meals and logged rows", async (context) => {
  const { store, replay } = await fixture(context);
  const instance = replay({ online: () => false });
  const food = {
    id: crypto.randomUUID(),
    words: "Example food",
    reference: null,
    servings: 1,
    food: null,
    on_hand: null,
    logged: false,
  };
  const meal = {
    ...food,
    id: crypto.randomUUID(),
    on_hand: {
      meal_id: 1,
      revision: 1,
      nutrition: "known" as const,
      planned: null,
    },
  };
  const logged = { ...food, id: crypto.randomUUID(), logged: true };
  const snapshot = {
    chat_id: 1,
    history_from: 0,
    messages: [],
    turn: null,
    card_revision: 3,
    card: {
      local_day: "2026-01-01",
      dish_key: crypto.randomUUID(),
      read_only: false,
      rows: [food, meal, logged],
    },
  };
  const tapped = "2026-01-01T12:00:00.000Z";
  onlineManager.setOnline(false);
  context.after(() => onlineManager.setOnline(true));
  const observer = new MutationObserver(
    new QueryClient(),
    confirmationOptions(instance, person),
  );
  await observer.mutate({
    snapshot,
    rowIds: [food.id, meal.id, logged.id],
    eatenAt: tapped,
    kind: "food",
  });
  const [entry] = await store.entries(person.id);
  assert.equal(entry?.body.eaten_at, tapped);
  assert.deepEqual(entry?.body.row_ids, [food.id]);
});

test("a turn waits for its manual card row to leave the outbox", async (context) => {
  const { store, replay } = await fixture(context);
  await store.cacheSession(0, session());
  const rowId = crypto.randomUUID();
  await store.enqueue(
    "intake",
    { name: "Example", kcal: 100, provenance: "estimated" },
    person,
    rowId,
  );
  let online = false;
  const paths: string[] = [];
  const instance = replay({
    online: () => online,
    fetch: async (path, options) => {
      paths.push(String(path));
      return acknowledgement(JSON.parse(String(options?.body)), true);
    },
  });
  assert.equal(await instance.flushCardConfirm(person.id, 1, [rowId]), false);
  online = true;
  assert.equal(await instance.flushCardConfirm(person.id, 1, [rowId]), true);
  assert.deepEqual(paths, ["/api/intake"]);
});

test("confirming an edited portion queues the saved revision for food and meals", async (context) => {
  const { store, replay } = await fixture(context);
  const instance = replay({ online: () => false });
  const events: string[] = [];
  for (const kind of ["food", "meal"] as const) {
    const id = crypto.randomUUID();
    const snapshot = {
      chat_id: 1,
      history_from: 0,
      messages: [],
      turn: null,
      card_revision: 8,
      card: {
        local_day: "2026-01-01",
        dish_key: crypto.randomUUID(),
        read_only: false,
        rows: [
          {
            id,
            words: "Example",
            reference: null,
            servings: 0.5,
            food: {
              name: "Example",
              brand: null,
              serving: null,
              kcal: 100,
              eating_out_default: false,
              can_tag_eating_out: false,
            },
            on_hand:
              kind === "meal"
                ? {
                    meal_id: 1,
                    revision: 1,
                    nutrition: "known" as const,
                    planned: null,
                  }
                : null,
            logged: false,
          },
        ],
      },
    };
    const client = new StoredChatClient(
      person.id,
      undefined,
      async (path, options) => {
        assert.equal(path, "/api/agent/chat/card");
        assert.equal(options?.method, "PATCH");
        events.push("patch");
        return Response.json(snapshot);
      },
    );
    await saveAndConfirm(
      () =>
        client.edit({
          chat_id: 1,
          card_revision: 7,
          rows: [{ id, servings: 0.5 }],
        }),
      async (input) => {
        events.push("queue");
        return confirmationOptions(instance, person).mutationFn(input);
      },
      { kind, rowIds: [id], eatenAt: "2026-01-01T12:00:00.000Z" },
    );
    const saved = (await store.entries(person.id)).at(-1);
    assert.equal(saved?.body.card_revision, 8);
    assert.deepEqual(saved?.body.row_ids, [id]);
    assert.equal((saved?.body.rows as { kcal: number }[])[0]?.kcal, 50);
  }
  assert.deepEqual(events, ["patch", "queue", "patch", "queue"]);
  const broken = confirmationOptions(
    {
      enqueueCardConfirm: async () => {
        throw new Error("Storage failed");
      },
    } as unknown as typeof instance,
    person,
  );
  const snapshot = {
    chat_id: 1,
    history_from: 0,
    messages: [],
    turn: null,
    card_revision: 1,
    card: {
      local_day: "2026-01-01",
      dish_key: crypto.randomUUID(),
      read_only: false,
      rows: [
        {
          id: crypto.randomUUID(),
          words: "Example",
          reference: null,
          servings: 1,
          food: null,
          on_hand: null,
          logged: false,
        },
      ],
    },
  };
  const firstRow = snapshot.card.rows[0];
  assert.ok(firstRow);
  await assert.rejects(
    broken.mutationFn({
      snapshot,
      rowIds: [firstRow.id],
      eatenAt: "2026-01-01T12:00:00.000Z",
      kind: "food",
    }),
  );
});

test("a card confirmation waits offline, retries a running turn, and settles once", async (context) => {
  const { store, replay } = await fixture(context);
  let online = false;
  let status = 409;
  const sent: unknown[] = [];
  const instance = replay({
    online: () => online,
    fetch: async (path, options) => {
      assert.equal(path, "/api/agent/chat/card/confirm");
      sent.push(JSON.parse(String(options?.body)));
      return status === 200
        ? json({ chat_id: 1, card: null })
        : json({ error: { code: "turn_active" } }, status);
    },
  });
  const queued = await store.enqueueCardConfirm(confirm, person);
  assert.deepEqual(queued.body.row_ids, [row.id]);
  await store.enqueue("weight", { weight_kg: 70 }, other);
  await instance.wake();
  assert.equal((await store.entries(person.id))[0]?.state, "pending");
  assert.equal(await instance.flushCardConfirm(person.id, 1), false);
  online = true;
  await instance.wake();
  assert.equal((await store.entries(person.id))[0]?.state, "pending");
  status = 503;
  await instance.wake();
  assert.equal((await store.entries(person.id))[0]?.state, "pending");
  status = 200;
  assert.equal(await instance.flushCardConfirm(person.id, 1), true);
  assert.deepEqual(await store.entries(person.id), []);
  assert.equal((await store.entries(other.id)).length, 1);
  assert.deepEqual(sent, [
    {
      chat_id: 1,
      card_revision: 2,
      row_ids: [row.id],
      eaten_at: queued.body.eaten_at,
    },
    {
      chat_id: 1,
      card_revision: 2,
      row_ids: [row.id],
      eaten_at: queued.body.eaten_at,
    },
    {
      chat_id: 1,
      card_revision: 2,
      row_ids: [row.id],
      eaten_at: queued.body.eaten_at,
    },
  ]);
});

test("pending card rows count once in today and remain logged on the card", async (context) => {
  const { store } = await fixture(context);
  const queued = await store.enqueueCardConfirm(confirm, person);
  const today = {
    day: "2026-01-01",
    entries: [],
    totals: { kcal: { total: 100, known_subtotal: 100, complete: true } },
    remaining: { kcal: 500 },
  };
  assert.deepEqual([...cardPendingRows([queued], person.id, 1)], [row.id]);
  assert.equal(
    todayWithCardConfirms(today, [queued], person.id).totals.kcal.total,
    300,
  );
  const saved = {
    ...today,
    entries: [
      { client_id: "meal-part:example:1", meal_client_id: confirm.dish_key },
    ],
  };
  assert.equal(
    todayWithCardConfirms(saved, [queued], person.id).totals.kcal.total,
    100,
  );
  const food = {
    ...queued,
    body: { ...queued.body, rows: [{ ...row, dish: false }] },
  };
  const foodSaved = { ...today, entries: [{ client_id: row.id }] };
  assert.equal(
    todayWithCardConfirms(foodSaved, [food], person.id).totals.kcal.total,
    100,
  );
  assert.equal(
    todayWithCardConfirms(today, [queued], other.id).totals.kcal.total,
    100,
  );
});

test("a refused card confirmation stays in the queue", async (context) => {
  const { store, replay } = await fixture(context);
  await store.enqueueCardConfirm(confirm, person);
  const instance = replay({
    fetch: async () => json({ error: { code: "card_changed" } }, 409),
  });
  await instance.wake();
  const [saved] = await store.entries(person.id);
  assert.equal(saved?.state, "rejected");
  assert.equal(saved?.error_code, "card_changed");
  assert.ok(saved);
  assert.equal(cardPendingRows([saved], person.id, 1).has(row.id), false);
  const markup = renderToStaticMarkup(
    createElement(RejectedEntries, {
      entries: [saved],
      replay: instance,
      units: "metric",
    }),
  );
  assert.match(markup, /Food card changed/);
  assert.match(markup, /Example meal/);
  assert.doesNotMatch(markup, /card_revision|row_ids/);
  for (const [error_code, text] of [
    ["meal_not_due", "Not delivered yet"],
    ["meal_nutrition_pending", "Needs label values"],
  ] as const) {
    const refused = renderToStaticMarkup(
      createElement(RejectedEntries, {
        entries: [{ ...saved, error_code }],
        replay: instance,
        units: "metric",
      }),
    );
    assert.ok(refused.includes(text));
  }
  await instance.wake();
  assert.equal((await store.entries(person.id)).length, 1);
  assert.equal(await instance.flushCardConfirm(person.id, 1), true);
});

test("a running turn leaves its confirmations in order and lets food behind them send", async (context) => {
  const { store, replay, scheduler } = await fixture(context);
  await store.enqueueCardConfirm(confirm, person);
  const secondId = crypto.randomUUID();
  await store.enqueueCardConfirm(
    { ...confirm, rows: [{ ...row, id: secondId }] },
    person,
  );
  await store.enqueue("intake", { name: "Example food", kcal: 100 }, person);
  const paths: string[] = [];
  const confirmedRows: string[] = [];
  let running = true;
  const instance = replay({
    fetch: async (path, options) => {
      paths.push(String(path));
      if (String(path).includes("card/confirm")) {
        confirmedRows.push(JSON.parse(String(options?.body)).row_ids[0]);
        return running
          ? json({ error: { code: "turn_active" } }, 409)
          : json({ chat_id: 1, card: null });
      }
      const body = JSON.parse(String(options?.body));
      return json(
        { created: true, entry: { ...body, user_id: person.id } },
        201,
      );
    },
  });
  await instance.wake();
  assert.deepEqual(paths, ["/api/agent/chat/card/confirm", "/api/intake"]);
  assert.deepEqual(scheduler.delays(), [5000]);
  assert.equal((await store.entries(person.id)).length, 2);
  running = false;
  const drained = Promise.withResolvers<void>();
  const unsubscribe = instance.subscribe((snapshot) => {
    if (snapshot.type === "ready" && snapshot.records.length === 0)
      drained.resolve();
  });
  scheduler.fire();
  await drained.promise;
  unsubscribe();
  assert.deepEqual(confirmedRows, [row.id, row.id, secondId]);
  assert.equal((await store.entries(person.id)).length, 0);
});
