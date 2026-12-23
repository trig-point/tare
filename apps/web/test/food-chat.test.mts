import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FoodTurnRow } from "../../../packages/engine/src/agent/food-contract.ts";
import { loadConfig } from "../../../packages/engine/src/config.ts";
import { insertFood } from "../../../packages/engine/src/queries/insert-food.ts";
import { twoUsers } from "../../../packages/engine/test/support/two-users.ts";
import { enqueueFoods, type FoodToLog } from "../src/food-api.ts";
import { canConfirm, FoodChat, probeFoodChat } from "../src/food-chat-api.ts";
import { openOutboxStore } from "../src/outbox-store.ts";
import "fake-indexeddb/auto";
import { fixture, person } from "./outbox-support.mts";
import { test } from "./support.mts";
import "./tsx.mts";

const { FoodChatView } = await import("../src/food-chat.tsx");
const { AddFood } = await import("../src/add-food.tsx");

const food = {
  name: "Example oats",
  brand: "Example Mill",
  serving: "40 g",
  kcal: 150,
  eating_out_default: false,
  can_tag_eating_out: true,
};
const found: FoodTurnRow = {
  words: "some oats",
  reference: { kind: "food", id: 5 },
  servings: 2,
  food,
  on_hand: null,
};
const unmatched: FoodTurnRow = {
  words: "a mystery bun",
  reference: null,
  servings: 1,
  food: null,
  on_hand: null,
};
const onHand: FoodTurnRow = {
  words: "the example bowl",
  reference: { kind: "meal", id: 3 },
  servings: 1,
  food: null,
  on_hand: {
    meal_id: 3,
    revision: 1,
    nutrition: "pending",
    planned: null,
  },
};
const answer = (rows: FoodTurnRow[], reply = "") =>
  Response.json({ status: "ok", reply, limit: null, rows });
const failure = () =>
  Response.json(
    { status: "agent_failed", reply: "", limit: null, rows: [] },
    { status: 503 },
  );

type Sent = {
  messages: { role: string; content: string }[];
  rows: unknown[];
};

/** Answers each turn with the next reply and keeps what was sent. */
function turns(
  context: TestContext,
  ...replies: (Response | Promise<Response>)[]
) {
  const sent: Sent[] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (_path: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      const reply = replies.shift();
      assert.ok(reply, "unexpected turn");
      return reply;
    },
  );
  return sent;
}

async function proposed(context: TestContext, ...rows: FoodTurnRow[]) {
  const sent = turns(context, answer(rows));
  const chat = new FoodChat();
  await chat.send("I ate example things", true);
  return { chat, sent };
}

async function queue(context: TestContext) {
  const setup = await fixture(context);
  const replay = setup.replay({ online: () => false });
  const log = (items: FoodToLog[]) => enqueueFoods(replay, person, items);
  return { ...setup, replay, log };
}

function view(chat: FoodChat, online = true) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(FoodChatView, {
        state: chat.state(),
        online,
        search: {
          query: (term) => ({
            queryKey: ["search_foods", 1, term] as const,
            queryFn: async () => [],
            enabled: false,
          }),
          choices: () => [],
        },
        setDraft: () => {},
        send: () => {},
        edit: () => {},
        pick: () => {},
        remove: () => {},
        confirm: () => {},
        enterManually: () => {},
      }),
    ),
  );
}
const confirmButton = (html: string) =>
  html.match(/<button[^>]*>Confirm<\/button>/)?.[0] ?? "";

test("the card shows each row, and an unmatched one gets an empty saved search", async (context) => {
  const { chat } = await proposed(context, found, unmatched, onHand);
  const html = view(chat);
  for (const text of [
    "some oats",
    "Example oats",
    "Example Mill / 40 g",
    "300 kcal",
    "Eating out",
    "a mystery bun",
    "Enter manually",
    "the example bowl",
    "On hand",
    "Logs as now",
  ])
    assert.ok(html.includes(text), text);
  assert.match(html, /type="search"[^>]*value=""/);
  assert.equal(html.match(/type="search"/g)?.length, 1);
  assert.equal(html.match(/>Remove</g)?.length, 3);
  assert.match(confirmButton(html), /disabled=""/);
});

test("Confirm waits for every ordinary row and needs one to log", async (context) => {
  const { chat } = await proposed(context, found, unmatched, onHand);
  const [first, second] = chat.state().rows;
  assert.ok(first && second);
  assert.equal(canConfirm(chat.state()), false);
  chat.pick(second.id, {
    reference: { kind: "source_food", id: 9 },
    name: "Example bun",
    brand: null,
    serving: "1 bun",
    kcal: null,
    protein_g: null,
  });
  assert.equal(canConfirm(chat.state()), true);
  assert.doesNotMatch(confirmButton(view(chat)), /disabled=""/);
  chat.edit(first.id, { servings: "" });
  assert.equal(canConfirm(chat.state()), false);
  chat.remove(first.id);
  assert.equal(canConfirm(chat.state()), true);
  chat.remove(second.id);
  assert.equal(canConfirm(chat.state()), false);
});

test("a double tap on Confirm queues each row once, under the card's ids and one time", async (context) => {
  const { chat } = await proposed(context, found, { ...found, words: "more" });
  const { store, log } = await queue(context);
  const ids = chat.state().rows.map((row) => row.id);
  const taps = await Promise.all([chat.confirm(log), chat.confirm(log)]);
  assert.deepEqual(taps, [["Example oats", "Example oats"], null]);
  const entries = await store.entries(person.id);
  assert.deepEqual(
    entries.map((entry) => entry.client_id),
    ids,
  );
  assert.equal(new Set(entries.map((entry) => entry.body.eaten_at)).size, 1);
  assert.deepEqual(chat.state().rows, []);
});

test("an on-hand row is never queued and stays on the card", async (context) => {
  const linked = {
    ...found,
    words: "linked bowl",
    on_hand: { meal_id: 4, revision: 1, nutrition: "known", planned: null },
  } satisfies FoodTurnRow;
  const { chat } = await proposed(context, found, onHand, linked);
  const { store, log } = await queue(context);
  await chat.confirm(log);
  assert.equal((await store.entries(person.id)).length, 1);
  assert.deepEqual(
    chat.state().rows.map((row) => row.words),
    ["the example bowl", "linked bowl"],
  );
  assert.equal(await chat.confirm(log), null);
});

test("a failed queue transaction keeps the card and unlocks it", async (context) => {
  const { chat } = await proposed(context, found);
  assert.equal(
    await chat.confirm(async () => Promise.reject(new Error("quota"))),
    null,
  );
  assert.equal(chat.state().rows.length, 1);
  assert.equal(canConfirm(chat.state()), true);
  assert.match(view(chat), /role="alert">Couldn’t log food/);
});

test("the batch is queued whole or not at all", async (context) => {
  const id = "00000000-0000-4000-8000-000000000001";
  const store = await openOutboxStore({
    name: `batch-${crypto.randomUUID()}`,
    crypto: { randomUUID: () => id, getRandomValues: (array) => array },
    persist: async () => true,
  });
  context.after(() => store.close());
  const items = [{ fields: { servings: 1 } }, { fields: { servings: 2 } }];
  await assert.rejects(store.enqueueAll("intake", items, person));
  assert.deepEqual(await store.entries(person.id), []);
});

test("a follow-up before Confirm sends the edited rows; after it, only rows still waiting", async (context) => {
  const sent = turns(
    context,
    answer([found, onHand], "Two foods"),
    answer([found, onHand]),
    answer([], "Sure"),
  );
  const chat = new FoodChat();
  await chat.send("first", true);
  const [first] = chat.state().rows;
  assert.ok(first);
  chat.edit(first.id, { servings: "3" });
  await chat.send("second", true);
  assert.deepEqual(sent[1]?.rows[0], {
    words: "some oats",
    reference: found.reference,
    servings: 3,
  });
  // A reply that came with rows only is not sent back as an empty message.
  const { log } = await queue(context);
  await chat.confirm(log);
  await chat.send("third", true);
  assert.deepEqual(sent[2], {
    messages: [{ role: "user", content: "third" }],
    rows: [
      { words: "the example bowl", reference: onHand.reference, servings: 1 },
    ],
  });
  assert.equal(chat.state().rows.length, 1, "a text reply keeps the card");
});

test("a failed turn keeps the card", async (context) => {
  turns(context, answer([found]), failure(), Promise.reject(new Error("down")));
  const chat = new FoodChat();
  await chat.send("first", true);
  const rows = chat.state().rows;
  for (const text of ["second", "third"]) {
    await chat.send(text, true);
    assert.equal(chat.state().rows, rows);
    assert.equal(chat.state().entries.at(-1)?.text, "Agent failed. Try again");
  }
});

test("Confirm is off during a turn, and a reply for a cleared card is dropped", async (context) => {
  const late = Promise.withResolvers<Response>();
  turns(context, answer([found]), late.promise);
  const chat = new FoodChat();
  await chat.send("first", true);
  const pending = chat.send("second", true);
  assert.equal(canConfirm(chat.state()), false);
  chat.remove(chat.state().rows[0]?.id ?? "");
  late.resolve(answer([found], "Here"));
  await pending;
  assert.deepEqual(chat.state().rows, []);
  assert.deepEqual(
    chat.state().entries.map((entry) => entry.text),
    ["first", "second"],
  );
  assert.equal(chat.state().turn, false);
});

test("offline nothing is sent, the draft and card stay, and the card still confirms", async (context) => {
  const { chat, sent } = await proposed(context, found);
  chat.setDraft("and a coffee");
  await chat.send(chat.state().draft, false);
  assert.equal(sent.length, 1);
  assert.equal(chat.state().draft, "and a coffee");
  const html = view(chat, false);
  assert.match(html, /Needs a connection/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled=""/);
  assert.doesNotMatch(confirmButton(html), /disabled=""/);
  const { store, log } = await queue(context);
  await chat.confirm(log);
  assert.equal((await store.entries(person.id)).length, 1);
});

/** The real turn route, with a model on loopback that proposes one saved food. */
async function engine(context: TestContext, configured: boolean) {
  let foodId = 0;
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls++;
      const call = (name: string, input: object) => ({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: `call-${calls}`,
                  type: "function",
                  function: { name, arguments: JSON.stringify(input) },
                },
              ],
            },
          },
        ],
      });
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify(
          calls === 1
            ? call("search_foods", { name: "oats" })
            : call("propose_entries", {
                rows: [
                  {
                    words: "some oats",
                    reference: { kind: "food", id: foodId },
                    servings: 2,
                  },
                ],
              }),
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  context.after(() => server.closeAllConnections());
  const { port } = server.address() as { port: number };
  const config = loadConfig({
    DATABASE_URL: ":memory:",
    ...(configured
      ? {
          TARE_AGENT_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
          TARE_AGENT_MODEL: "fixture-model",
          TARE_AGENT_MODEL_API_KEY: "invented-agent-placeholder",
        }
      : {}),
  });
  const harness = await twoUsers(context, "fallback", { config });
  foodId = insertFood(harness.database, {
    user_id: harness.admin.user.id,
    name: "Example oats",
    serving_size: 40,
    serving_unit: "g",
    kcal: 150,
    protein_g: 5,
    carbs_g: null,
    fat_g: null,
    fiber_g: null,
    kcal_low: null,
    kcal_high: null,
    provenance: "label",
    source: null,
    source_food_id: null,
    restaurant: null,
  })?.id as number;
  context.mock.method(
    globalThis,
    "fetch",
    (target: string | URL, init: RequestInit) =>
      // The model call goes out for real; only the app's own paths are routed.
      String(target).startsWith("/")
        ? harness.admin.request(String(target), init)
        : real(target, init),
  );
  return harness;
}
const real = globalThis.fetch;

test("the probe asks the real route whether a model is configured", async (context) => {
  await engine(context, false);
  assert.equal(await probeFoodChat(), false);
});

test("real turn, Confirm, reload with the queue pending, then one log", async (context) => {
  const { admin, database } = await engine(context, true);
  assert.equal(await probeFoodChat(), true);
  const chat = new FoodChat();
  await chat.send("I ate oats", true);
  const name = `chat-${crypto.randomUUID()}`;
  const open = async (online: boolean) => {
    const store = await openOutboxStore({ name, persist: async () => true });
    const { OutboxReplay } = await import("../src/outbox-replay.ts");
    const replay = new OutboxReplay({
      store,
      online: () => online,
      channel: null,
      events: null,
    });
    context.after(async () => {
      await replay.close();
      store.close();
    });
    return { store, replay };
  };
  const before = await open(false);
  await before.store.cacheSession(0, { user: admin.user, mode: "fallback" });
  await chat.confirm((items) => enqueueFoods(before.replay, admin.user, items));
  // A reload keeps the queue and starts an empty chat.
  const after = await open(true);
  assert.equal(await new FoodChat().confirm(async () => assert.fail()), null);
  await after.replay.wake();
  await after.replay.wake();
  assert.deepEqual(await after.store.entries(admin.user.id), []);
  assert.deepEqual(
    database
      .prepare("SELECT servings, kcal FROM intake_entries WHERE user_id = ?")
      .all(admin.user.id),
    [{ servings: 2, kcal: 300 }],
  );
});

function addFood(online: boolean) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(AddFood, {
        person,
        replay: {} as never,
        online,
      }),
    ),
  );
}

test("Chat opens first only when online and remembered as configured", (context) => {
  let saved: string | null = null;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) =>
        key.startsWith("tare:food-chat-available:") ? saved : null,
      setItem: () => {},
    },
  });
  context.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  const open = (online: boolean) =>
    addFood(online).match(/role="tab" aria-selected="true"[^>]*>([^<]+)</)?.[1];
  assert.equal(open(true), "Search");
  assert.match(addFood(true), />Chat</);
  saved = "true";
  assert.equal(open(true), "Chat");
  assert.equal(open(false), "Search");
  saved = "false";
  assert.equal(open(true), "Search");
  assert.doesNotMatch(addFood(true), />Chat<|aria-label="Food chat"/);
});

test("the manual form opened from a row says one serving and removes that row once queued", (context) => {
  type Props = {
    children?: ReactNode;
    note?: string;
    initialName?: string;
    chat?: FoodChat;
    enterManually?: (row: { id: string; words: string }) => void;
    done?: (name: string) => void;
  };
  function find(tree: ReactNode, name: string): Props | undefined {
    if (!isValidElement<Props>(tree)) return undefined;
    if (typeof tree.type === "function" && tree.type.name === name)
      return tree.props;
    return Children.toArray(tree.props.children)
      .map((child) => find(child, name))
      .find(Boolean);
  }
  const removed: string[] = [];
  context.mock.method(FoodChat.prototype, "remove", (id: string) => {
    removed.push(id);
  });
  let stage = 0;
  function Driver() {
    const tree = AddFood({ person, replay: {} as never, online: true });
    if (stage === 0)
      find(tree, "FoodChatPanel")?.enterManually?.({
        id: "row-a",
        words: "a mystery bun",
      });
    else if (stage === 1) {
      const form = find(tree, "NumbersForm");
      assert.equal(form?.initialName, "a mystery bun");
      assert.equal(form?.note, "Logs one serving");
      assert.deepEqual(removed, []);
      form?.done?.("a mystery bun");
    } else assert.equal(find(tree, "NumbersForm"), undefined);
    stage++;
    return null;
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Driver),
    ),
  );
  assert.deepEqual([stage, removed], [3, ["row-a"]]);
});
