import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cardPendingRows, todayWithCardConfirms } from "../src/card-confirm.ts";
import { fixture, json, other, person } from "./outbox-support.mts";
import { test } from "./support.mts";
import "./tsx.mts";

const { RejectedEntries } = await import("../src/outbox-editor.tsx");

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
  await instance.wake();
  assert.equal((await store.entries(person.id)).length, 1);
});
