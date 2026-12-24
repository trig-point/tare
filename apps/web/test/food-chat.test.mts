import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { TestContext } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Children,
  createElement,
  isValidElement,
  type ReactNode,
  useState,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FoodTurnRow } from "../../../packages/engine/src/agent/food-contract.ts";
import { enqueueFoods, type FoodToLog } from "../src/food-api.ts";
import {
  type CardRow,
  canConfirm,
  FoodChat,
  probeFoodChat,
} from "../src/food-chat-api.ts";
import { OutboxReplay } from "../src/outbox-replay.ts";
import { openOutboxStore } from "../src/outbox-store.ts";
import "fake-indexeddb/auto";
import { fixture, person, server, session } from "./outbox-support.mts";
import { test } from "./support.mts";
import "./tsx.mts";

const { FoodChatPanel, FoodChatView } = await import("../src/food-chat.tsx");
const { AddFood } = await import("../src/add-food.tsx");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");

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
      if (init.body) sent.push(JSON.parse(String(init.body)));
      const reply = replies.shift();
      assert.ok(reply, "unexpected turn");
      return reply;
    },
  );
  return sent;
}

async function proposed(context: TestContext, ...rows: FoodTurnRow[]) {
  const sent = turns(context, answer(rows));
  const chat = new FoodChat(person.id);
  await chat.send("I ate example things", true);
  return { chat, sent };
}

async function queue(context: TestContext, clock?: () => Date) {
  const setup = await fixture(context);
  const store = clock
    ? await openOutboxStore({
        name: `clock-${crypto.randomUUID()}`,
        clock,
        persist: async () => true,
      })
    : setup.store;
  if (clock) context.after(() => store.close());
  const replay = setup.replay({ store, online: () => false });
  const log = (items: FoodToLog[]) => enqueueFoods(replay, person, items);
  return { ...setup, store, replay, log };
}

async function view(chat: FoodChat, online = true) {
  return routed(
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
        editDish: async () => {},
        retry: () => {},
        discard: () => {},
        pick: () => {},
        remove: () => {},
        confirm: () => {},
        logMeal: () => {},
        enterManually: () => {},
      }),
    ),
  );
}
async function routed(screen: ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => screen }),
    history: createMemoryHistory(),
  });
  await router.load();
  return renderToStaticMarkup(createElement(RouterProvider, { router }));
}
const confirmButton = (html: string) =>
  html.match(/<button[^>]*>Confirm<\/button>/)?.[0] ?? "";

test("the card shows each row, and an unmatched one gets an empty saved search", async (context) => {
  const { chat } = await proposed(context, found, unmatched, onHand);
  const html = await view(chat);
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
  assert.equal(canConfirm(chat.state(), true), false);
  turns(
    context,
    Response.json({
      rows: [{ ...found, reference: { kind: "source_food", id: 9 } }],
    }),
  );
  await chat.pick(second.id, {
    reference: { kind: "source_food", id: 9 },
    name: "Example bun",
    brand: null,
    serving: "1 bun",
    kcal: null,
    protein_g: null,
  });
  assert.equal(canConfirm(chat.state(), true), true);
  assert.doesNotMatch(confirmButton(await view(chat)), /disabled=""/);
  chat.edit(first.id, { servings: "" });
  assert.equal(canConfirm(chat.state(), true), false);
  chat.remove(first.id);
  assert.equal(canConfirm(chat.state(), true), true);
  chat.remove(second.id);
  assert.equal(canConfirm(chat.state(), true), false);
});

test("a double tap on Confirm queues each row once, under the card's ids and one time", async (context) => {
  const { chat } = await proposed(context, found, { ...found, words: "more" });
  let second = 0;
  const { store, log } = await queue(
    context,
    () => new Date(Date.UTC(2026, 0, 1, 0, 0, second++)),
  );
  const ids = chat.state().rows.map((row) => row.id);
  const taps = await Promise.all([
    chat.confirm(log, true, () => {}),
    chat.confirm(log, true, () => {}),
  ]);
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
  await chat.confirm(log, true, () => {});
  assert.equal((await store.entries(person.id)).length, 1);
  assert.deepEqual(
    chat.state().rows.map((row) => row.words),
    ["the example bowl", "linked bowl"],
  );
  assert.equal(await chat.confirm(log, true, () => {}), null);
});

test("a failed queue transaction keeps the card and unlocks it", async (context) => {
  const { chat } = await proposed(context, found);
  assert.equal(
    await chat.confirm(
      async () => Promise.reject(new Error("quota")),
      true,
      () => {},
    ),
    null,
  );
  assert.equal(chat.state().rows.length, 1);
  assert.equal(canConfirm(chat.state(), true), true);
  assert.match(await view(chat), /role="alert">Couldn’t log food/);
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
  const chat = new FoodChat(person.id);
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
  await chat.confirm(log, true, () => {});
  await chat.send("third", true);
  assert.deepEqual(sent[2], {
    messages: [{ role: "user", content: "third" }],
    rows: [
      { words: "the example bowl", reference: onHand.reference, servings: 1 },
    ],
  });
  assert.equal(chat.state().rows.length, 1, "a text reply keeps the card");
});

test("a row logged by the manual form starts the history fresh; Remove does not", async (context) => {
  const sent = turns(
    context,
    answer([unmatched, onHand, found], "Three foods"),
    answer([], "Sure"),
    Response.json({
      status: "limit_reached",
      reply: "",
      limit: "tool_calls",
      rows: [],
    }),
    answer([], "Sure"),
  );
  const chat = new FoodChat(person.id);
  await chat.send("a bun and more", true);
  chat.remove(chat.state().rows[2]?.id ?? "");
  await chat.send("thanks", true);
  assert.equal(sent[1]?.messages.length, 3);
  await chat.send("more", true);
  chat.queued(chat.state().rows[0]?.id ?? "");
  await chat.send("and tea", true);
  assert.deepEqual(sent[3], {
    messages: [{ role: "user", content: "and tea" }],
    rows: [
      { words: "the example bowl", reference: onHand.reference, servings: 1 },
    ],
  });
});

test("Continue is not offered once Confirm has started the history fresh", async (context) => {
  turns(
    context,
    answer([found]),
    Response.json({
      status: "limit_reached",
      reply: "",
      limit: "tool_calls",
      rows: [],
    }),
  );
  const chat = new FoodChat(person.id);
  await chat.send("first", true);
  await chat.send("more", true);
  assert.match(await view(chat), />Continue</);
  await chat.confirm(
    async () => {},
    true,
    () => {},
  );
  assert.doesNotMatch(await view(chat), />Continue</);
});

test("a failed turn keeps the card", async (context) => {
  turns(context, answer([found]), failure(), Promise.reject(new Error("down")));
  const chat = new FoodChat(person.id);
  await chat.send("first", true);
  const rows = chat.state().rows;
  for (const text of ["second", "third"]) {
    await chat.send(text, true);
    assert.equal(chat.state().rows, rows);
    assert.equal(chat.state().entries.at(-1)?.text, "Agent failed. Try again");
  }
});

test("rows are locked during a turn and editable after it fails", async (context) => {
  const late = Promise.withResolvers<Response>();
  turns(context, answer([found]), late.promise);
  const chat = new FoodChat(person.id);
  await chat.send("first", true);
  const rows = chat.state().rows;
  const id = rows[0]?.id ?? "";
  const pending = chat.send("second", true);
  chat.edit(id, { servings: "9", eatingOut: true });
  await chat.pick(id, {
    ...food,
    reference: { kind: "food", id: 8 },
    protein_g: 1,
  });
  chat.remove(id);
  assert.equal(chat.state().rows, rows);
  assert.equal(canConfirm(chat.state(), true), false);
  assert.match(await view(chat), /<input[^>]*disabled=""[^>]*value="2"/);
  late.resolve(failure());
  await pending;
  chat.edit(id, { servings: "9" });
  assert.equal(chat.state().rows[0]?.servings, "9");
});

test("a reply for a card cleared meanwhile is dropped", async (context) => {
  const late = Promise.withResolvers<Response>();
  turns(context, answer([unmatched]), late.promise);
  const chat = new FoodChat(person.id);
  await chat.send("first", true);
  const pending = chat.send("second", true);
  chat.queued(chat.state().rows[0]?.id ?? "");
  late.resolve(answer([found], "Here"));
  await pending;
  assert.deepEqual([chat.state().rows, chat.state().entries.length], [[], 2]);
});

test("Send waits for the row's manual form, and a saved row is not sent again", async (context) => {
  const { chat, sent } = await proposed(context, unmatched);
  const send = (formOpen: boolean) => {
    function Driver() {
      const panel = FoodChatPanel({
        chat,
        formOpen,
        online: true,
        search: {} as never,
        log: async () => {},
        logged: () => {},
        mealLogged: () => {},
        mealUnsure: () => {},
        enterManually: () => {},
      });
      (panel.props as { send: (text: string) => void }).send("next");
      return null;
    }
    renderToStaticMarkup(createElement(Driver));
  };
  send(true);
  assert.equal(sent.length, 1);
  chat.queued(chat.state().rows[0]?.id ?? "");
  assert.deepEqual(chat.state().rows, []);
  context.mock.method(
    globalThis,
    "fetch",
    async (_path: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return answer([], "Sure");
    },
  );
  send(false);
  assert.deepEqual(sent[1]?.rows, []);
});

test("offline nothing is sent, the draft and card stay, and the card still confirms", async (context) => {
  const { chat, sent } = await proposed(context, found);
  chat.setDraft("and a coffee");
  await chat.send(chat.state().draft, false);
  assert.equal(sent.length, 1);
  assert.equal(chat.state().draft, "and a coffee");
  const html = await view(chat, false);
  assert.match(html, /Needs a connection/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled=""/);
  assert.doesNotMatch(confirmButton(html), /disabled=""/);
  const { store, log } = await queue(context);
  await chat.confirm(log, false, () => {});
  assert.equal((await store.entries(person.id)).length, 1);
});

test("the probe reads whether a model is configured", async (context) => {
  turns(
    context,
    Response.json({ status: "no_agent_configured" }, { status: 503 }),
    Response.json({ error: { code: "invalid_request" } }, { status: 400 }),
    new Response("", { status: 503 }),
  );
  assert.equal(await probeFoodChat(), false);
  assert.equal(await probeFoodChat(), true);
  await assert.rejects(probeFoodChat());
});

test("after a reload a pending queue sends each row once", async (context) => {
  const { chat } = await proposed(context, found);
  const { log, replay, open } = await queue(context);
  await chat.confirm(log, true, () => {});
  await replay.close();
  const backend = server();
  context.mock.method(
    globalThis,
    "fetch",
    async (_path: string, init: RequestInit) =>
      backend.reply(JSON.parse(String(init.body))),
  );
  const store = await open();
  const reloaded = new OutboxReplay({
    store,
    lock: null,
    channel: null,
    events: null,
    readSession: async () => ({ type: "person", session: session() }),
  });
  context.after(() => reloaded.close());
  assert.equal(canConfirm(new FoodChat(person.id).state(), true), false);
  await reloaded.wake();
  assert.deepEqual(await store.entries(person.id), []);
  assert.deepEqual(
    [...backend.rows.values()].map((row) => row.servings),
    [2],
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

/** AddFood over a chat the test filled, as the screen would hold after a turn. */
async function addFoodOver(context: TestContext, chat: FoodChat) {
  const url = new URL(
    `../src/add-food.tsx#${crypto.randomUUID()}.tsx`,
    import.meta.url,
  );
  const real = import.meta.resolve("../src/food-chat-api.ts");
  const globals = globalThis as typeof globalThis & { heldChat?: FoodChat };
  globals.heldChat = chat;
  const hooks = registerHooks({
    resolve(specifier, resolution, next) {
      if (
        resolution.parentURL === url.href &&
        specifier === "./food-chat-api.ts"
      ) {
        const source = `export { foodChatProbeQuery, savedFoodChatProbe } from "${real}";
          export function foodChatFor() { return globalThis.heldChat; }`;
        return {
          url: `data:text/javascript,${encodeURIComponent(source)}`,
          shortCircuit: true,
        };
      }
      return next(specifier, resolution);
    },
  });
  context.after(() => {
    hooks.deregister();
    delete globals.heldChat;
  });
  return (await import(url.href)).AddFood as typeof AddFood;
}

type Props = {
  children?: ReactNode;
  note?: string;
  initialName?: string;
  formOpen?: boolean;
  enterManually?: (row: CardRow) => void;
  done?: (name: string) => void;
  close?: () => void;
};
function find(tree: ReactNode, name: string): Props | undefined {
  if (!isValidElement<Props>(tree)) return undefined;
  if (typeof tree.type === "function" && tree.type.name === name)
    return tree.props;
  return Children.toArray(tree.props.children)
    .map((child) => find(child, name))
    .find(Boolean);
}

/** Renders AddFood once per step, each step seeing what the one before did. */
function drive(Screen: typeof AddFood, steps: ((tree: ReactNode) => void)[]) {
  let ran = 0;
  function Driver() {
    const [step, setStep] = useState(0);
    const tree = Screen({ person, replay: {} as never, online: true });
    const run = steps[step];
    if (run) {
      run(tree);
      ran++;
      setStep(step + 1);
    }
    return null;
  }
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(Driver),
    ),
  );
  assert.equal(ran, steps.length);
}

const open = (chat: FoodChat) => (tree: ReactNode) => {
  const row = chat.state().rows[0];
  assert.ok(row);
  find(tree, "FoodChatPanel")?.enterManually?.(row);
};
const formShown = (shown: boolean) => (tree: ReactNode) => {
  assert.equal(find(tree, "NumbersForm") !== undefined, shown);
  assert.equal(find(tree, "FoodChatPanel")?.formOpen, shown);
};

test("the manual form for a row starts unnamed, cancels, and removes it once queued", async (context) => {
  const { chat } = await proposed(context, unmatched);
  drive(await addFoodOver(context, chat), [
    open(chat),
    (tree) => find(tree, "NumbersForm")?.close?.(),
    formShown(false),
    open(chat),
    (tree) => {
      const form = find(tree, "NumbersForm");
      assert.equal(form?.initialName, "");
      assert.equal(form?.note, "Logs one serving (a mystery bun)");
      assert.equal(chat.state().rows.length, 1);
      form?.done?.("Example bun");
    },
    formShown(false),
  ]);
  assert.deepEqual(chat.state().rows, []);
});

test("the manual form closes when its row is given a food or removed", async (context) => {
  for (const change of [
    (chat: FoodChat, id: string) =>
      void chat.pick(id, {
        ...food,
        reference: { kind: "food", id: 8 },
        protein_g: 1,
      }),
    (chat: FoodChat, id: string) => chat.remove(id),
  ]) {
    const { chat } = await proposed(context, unmatched);
    drive(await addFoodOver(context, chat), [
      open(chat),
      formShown(true),
      () => change(chat, chat.state().rows[0]?.id ?? ""),
      formShown(false),
    ]);
  }
});

const bowl = (meal_id: number, planned: number | null = null): FoodTurnRow => ({
  ...found,
  words: `bowl ${meal_id}`,
  servings: 0.5,
  on_hand: {
    meal_id,
    revision: 1,
    nutrition: "known",
    planned: planned === null ? null : { id: planned, revision: 1 },
  },
});

/** Records each meal write and answers with the next reply. */
function writes(context: TestContext, ...replies: Response[]) {
  const sent: [string, Record<string, unknown>][] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, init: RequestInit) => {
      sent.push([path, JSON.parse(String(init.body))]);
      const reply = replies.shift();
      assert.ok(reply, "unexpected write");
      return reply;
    },
  );
  return sent;
}
const written = (id: number) => Response.json({ meal: { id, revision: 2 } });

test("a refused meal keeps its row and id, queues nothing and blocks no other row", async (context) => {
  const { chat } = await proposed(context, bowl(1), bowl(2, 7));
  const [first, second] = chat.state().rows;
  assert.ok(first && second);
  const { store, log } = await queue(context);
  assert.equal(await chat.confirm(log, true, () => {}), null);
  const refused = () =>
    Response.json({ error: { code: "meal_out_of_stock" } }, { status: 409 });
  const sent = writes(context, refused(), written(2), written(1));
  assert.equal(await chat.logMeal(first.id, false), null);
  assert.equal(await chat.logMeal(first.id, true), null);
  assert.match(await view(chat), /role="alert">None left/);
  assert.equal(await chat.logMeal(second.id, true), "Example oats");
  assert.deepEqual(
    chat.state().rows.map((row) => row.id),
    [first.id],
  );
  assert.equal(await chat.logMeal(first.id, true), "Example oats");
  const loose = {
    action: "ate",
    portion: 0.5,
    mutation_id: first.id,
    meal_id: 1,
    revision: 1,
  };
  assert.deepEqual(sent, [
    ["/api/meals/eat", loose],
    [
      "/api/plan/items/action",
      {
        action: "ate",
        portion: 0.5,
        mutation_id: second.id,
        item_id: 7,
        revision: 1,
      },
    ],
    ["/api/meals/eat", loose],
  ]);
  assert.deepEqual(await store.entries(person.id), []);
});

test("a portion above 1 cannot be logged, and unknown nutrition links to Questions", async (context) => {
  const { chat } = await proposed(context, bowl(1), onHand);
  const [first] = chat.state().rows;
  assert.ok(first);
  chat.edit(first.id, { servings: "2" });
  const html = await view(chat);
  assert.match(html, /One row per meal/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>Log</);
  assert.match(html, /Needs label values: <a[^>]*href="\/questions"/);
  assert.doesNotMatch(html, /Enter manually/);
});

test("a picked food the server finds on hand is never queued", async (context) => {
  const { chat } = await proposed(context, unmatched);
  const id = chat.state().rows[0]?.id ?? "";
  turns(context, Response.json({ rows: [bowl(4)] }), failure());
  const choice = {
    ...food,
    reference: { kind: "food" as const, id: 5 },
    protein_g: 1,
  };
  await chat.pick(id, choice);
  assert.equal(chat.state().rows[0]?.onHand?.meal_id, 4);
  assert.equal(canConfirm(chat.state(), true), false);
  await chat.pick(id, choice);
  assert.deepEqual(
    [chat.state().rows[0]?.food, chat.state().rows[0]?.refusal],
    [null, "Couldn’t check food"],
  );
});

test("a lost answer holds Send and the row's id until a retry or Remove", async (context) => {
  const { chat } = await proposed(context, bowl(1), bowl(2));
  const [first, second] = chat.state().rows;
  assert.ok(first && second);
  const sent = writes(
    context,
    new Response("lost"),
    written(1),
    Response.json({ error: { code: "meal_not_due" } }, { status: 409 }),
    answer([], "Sure"),
    new Response("", { status: 503 }),
    answer([], "Sure"),
  );
  await chat.logMeal(first.id, true);
  chat.edit(first.id, { servings: "1" });
  await chat.send("and tea", true);
  assert.equal(sent.length, 1);
  const html = await view(chat);
  assert.match(html, /Not confirmed. Tap Log again/);
  assert.match(html, /<button[^>]*type="submit"[^>]*disabled=""/);
  assert.match(html, /<input[^>]*disabled=""[^>]*value="0.5"/);
  assert.equal(await chat.logMeal(first.id, true), "Example oats");
  assert.deepEqual(sent[1], sent[0]);

  await chat.logMeal(second.id, true);
  await chat.send("thanks", true);
  assert.equal(sent.length, 4, "a refused row does not hold Send");
  await chat.logMeal(second.id, true);
  assert.equal(chat.remove(second.id), true);
  await chat.send("more", true);
  assert.deepEqual(sent[5]?.[1], {
    messages: [{ role: "user", content: "more" }],
    rows: [],
  });
});
