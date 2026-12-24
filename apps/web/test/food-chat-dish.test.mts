import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type {
  FoodTurnRow,
  ReadDish,
} from "../../../packages/engine/src/agent/food-contract.ts";
import { canConfirm, FoodChat, foodChatFor } from "../src/food-chat-api.ts";
import { dishPart, sentDish, shownRange } from "../src/food-chat-dish.ts";
import { test } from "./support.mts";

const read: ReadDish = {
  place: "Example Diner",
  dish: "Example noodles",
  low: null,
  high: null,
  ate: 1,
  of: 2,
  origin: null,
  published: null,
  saved: null,
  overwrite: null,
};
const macros = { protein_g: 20, carbs_g: 30, fat_g: 10, fiber_g: null };
const savedDish: ReadDish = {
  ...read,
  low: 400.5,
  high: 600,
  origin: "saved",
  saved: { low: 400.5, high: 600 },
  overwrite: macros,
};
const row = (dish: ReadDish): FoodTurnRow => ({
  words: "shared noodles",
  reference: null,
  servings: null,
  food: null,
  on_hand: null,
  dish,
});
const oats: FoodTurnRow = {
  words: "some oats",
  reference: { kind: "food", id: 5 },
  servings: 1,
  food: {
    name: "Example oats",
    brand: null,
    serving: "40 g",
    kcal: 150,
    eating_out_default: false,
    can_tag_eating_out: true,
  },
  on_hand: null,
};
const answer = (...rows: FoodTurnRow[]) =>
  Response.json({ status: "ok", reply: "", limit: null, rows });
const lookup = (...rows: FoodTurnRow[]) => Response.json({ rows });
const saved = (parts: number) =>
  Response.json({ entries: Array(parts).fill({}) }, { status: 201 });
const refused = (status: number, code: string) =>
  Response.json({ error: { code } }, { status });

let people = 0;
type Reply = Response | Error | Promise<Response>;

async function card(context: TestContext, rows: FoodTurnRow[]) {
  const replies: Reply[] = [answer(...rows)];
  const sent: [string, string][] = [];
  context.mock.method(
    globalThis,
    "fetch",
    async (path: string, init: RequestInit) => {
      sent.push([path, String(init.body)]);
      const reply = replies.shift();
      assert.ok(reply, `unexpected call to ${path}`);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  );
  // A person per card, so a held chat never reaches another test.
  const chat = new FoodChat(++people);
  await chat.send("we shared example things", true);
  const id = () => chat.state().rows.find((item) => item.dish)?.id ?? "";
  const dish = () => chat.state().rows.find((item) => item.dish)?.dish;
  const writes = () =>
    sent.filter(([path]) => path === "/api/intake/meal-parts");
  return { chat, replies, sent, id, dish, writes, person: people };
}

const queued: unknown[] = [];
const log = async (items: unknown[]) => void queued.push(...items);
const refresh = () => {};

test("Confirm waits for every dish value and for a connection", async (context) => {
  const typed: ReadDish = { ...read, low: 100, high: 200, origin: "typed" };
  const complete = await card(context, [row(typed)]);
  assert.equal(canConfirm(complete.chat.state(), true), true);
  assert.equal(canConfirm(complete.chat.state(), false), false);
  for (const missing of ["place", "dish", "low", "high", "ate", "of"]) {
    const { chat } = await card(context, [row({ ...typed, [missing]: null })]);
    assert.equal(canConfirm(chat.state(), true), false, missing);
  }
});

test("a saved range is not sent, and typing over it keeps its macros", async (context) => {
  const { chat, id, dish } = await card(context, [row(savedDish)]);
  const part = () => {
    const current = dish();
    return current && dishPart(current);
  };
  assert.deepEqual(part(), { dish: read.dish, ate: 1, of: 2 });
  await chat.editDish(id(), { low: "400" });
  await chat.editDish(id(), { high: "700" });
  assert.deepEqual(part(), {
    dish: read.dish,
    ate: 1,
    of: 2,
    kcal_low: 400,
    kcal_high: 700,
    source: "Typed by the person",
    protein_g: 20,
    carbs_g: 30,
    fat_g: 10,
  });
});

test("a saved range that cannot be replaced is shown and never sent", async (context) => {
  // A published dish with no calories sits beside the saved estimate.
  const only: ReadDish = { ...savedDish, overwrite: null };
  const { chat, replies, id, dish } = await card(context, [
    row({ ...read, low: 100, high: 200, origin: "typed" }),
  ]);
  replies.push(lookup(row(only)));
  await chat.editDish(id(), { place: "Example Cafe" });
  const current = dish();
  assert.ok(current);
  assert.deepEqual(shownRange(current), { low: "400.5", high: "600" });
  assert.deepEqual(dishPart(current), { dish: read.dish, ate: 1, of: 2 });
  assert.equal(sentDish(current).low, null);
  assert.equal(canConfirm(chat.state(), true), true);
});

test("editing the place looks up again and ignores a stale reply", async (context) => {
  const { chat, replies, id, dish } = await card(context, [row(savedDish)]);
  const late = Promise.withResolvers<Response>();
  replies.push(late.promise, lookup(row({ ...read, place: "Example Cafe" })));
  const stale = chat.editDish(id(), { place: "Example Caf" });
  assert.equal(dish()?.read, null);
  assert.equal(canConfirm(chat.state(), true), false);
  await chat.editDish(id(), { place: "Example Cafe" });
  late.resolve(lookup(row(savedDish)));
  await stale;
  assert.equal(dish()?.read?.saved, null);
});

test("a half-typed range still sends a turn", async (context) => {
  const { chat, replies, sent, id } = await card(context, [row(read)]);
  await chat.editDish(id(), { low: "100" });
  replies.push(answer());
  await chat.send("and tea", true);
  const [, body] = sent.at(-1) ?? ["", "{}"];
  assert.deepEqual(JSON.parse(body).rows[0].dish, {
    place: read.place,
    dish: read.dish,
    low: 100,
    high: null,
    ate: 1,
    of: 2,
  });
});

test("an unconfirmed dish write is retried byte for byte, even after a 401", async (context) => {
  const { chat, replies, id, writes } = await card(context, [row(savedDish)]);
  replies.push(new Error("lost"), refused(401, "unauthorized"), saved(1));
  assert.equal(await chat.confirm(log, true, refresh), null);
  await chat.editDish(id(), { ate: "2" });
  chat.remove(id());
  await chat.send("and tea", true);
  assert.equal(await chat.retryDishes(refresh), null);
  assert.deepEqual(await chat.retryDishes(refresh), [read.dish]);
  const bodies = writes().map(([, body]) => body);
  assert.equal(bodies.length, 3);
  assert.equal(new Set(bodies).size, 1);
  assert.deepEqual(chat.state().rows, []);
});

test("leaving the chat keeps an unconfirmed write for that person only", async (context) => {
  const { chat, replies, person, writes } = await card(context, [
    row(savedDish),
  ]);
  replies.push(new Error("lost"), saved(1));
  await chat.confirm(log, true, refresh);
  assert.notEqual(
    foodChatFor(person + 1000).state().dishWrite,
    chat.state().dishWrite,
  );
  const back = foodChatFor(person);
  assert.deepEqual(await back.retryDishes(refresh), [read.dish]);
  const [first, second] = writes();
  assert.deepEqual(second, first);
  assert.notEqual(foodChatFor(person), back);
});

test("the same dish twice at one place blocks Confirm", async (context) => {
  const twice = row({ ...savedDish, dish: "example NOODLES" });
  const { chat } = await card(context, [row(savedDish), twice]);
  assert.equal(canConfirm(chat.state(), true), false);
  chat.remove(chat.state().rows[1]?.id ?? "");
  assert.equal(canConfirm(chat.state(), true), true);
});

test("typing over one end of a decimal saved range leaves Confirm open", async (context) => {
  const { chat, id } = await card(context, [row(savedDish)]);
  await chat.editDish(id(), { high: "700" });
  assert.equal(chat.state().rows[0]?.dish?.low, "400");
  assert.equal(canConfirm(chat.state(), true), true);
});

test("a refusal that saved nothing gets a new id; a conflict ends the card", async (context) => {
  const { chat, replies, writes } = await card(context, [row(savedDish)]);
  replies.push(
    refused(400, "dish_range_needed"),
    refused(409, "mutation_conflict"),
  );
  await chat.confirm(log, true, refresh);
  await chat.confirm(log, true, refresh);
  const ids = writes().map(([, body]) => JSON.parse(body).client_id);
  assert.equal(new Set(ids).size, 2);
  assert.deepEqual(chat.state().rows, []);
  assert.equal(chat.state().entries.at(-1)?.text, "Already logged");
});

test("on a mixed card a failed dish write never queues the ordinary rows again", async (context) => {
  queued.length = 0;
  const { chat, replies } = await card(context, [oats, row(savedDish)]);
  replies.push(new Response("", { status: 503 }), saved(1));
  assert.deepEqual(await chat.confirm(log, true, refresh), ["Example oats"]);
  assert.equal(chat.state().rows.length, 1);
  assert.equal(await chat.confirm(log, true, refresh), null);
  await chat.retryDishes(refresh);
  assert.equal(queued.length, 1);
});

test("twelve of the longest dishes fit the write's body limit", () => {
  const long = "x".repeat(120);
  const value = {
    place: long,
    dish: long,
    low: "9999",
    high: "10000",
    ate: "1.5",
    of: "2.5",
    typed: true,
    read: { published: null, saved: null, overwrite: macros },
  };
  assert.equal(sentDish(value).dish, long);
  const body = JSON.stringify({
    client_id: crypto.randomUUID(),
    eaten_at: new Date(0).toISOString(),
    restaurant: long,
    parts: Array(12).fill(dishPart(value)),
  });
  assert.ok(Buffer.byteLength(body) <= 8192, String(body.length));
});

const guessed: ReadDish = { ...read, low: 300, high: 500, origin: "guess" };

test("a guess is sent as one until the person edits it", async (context) => {
  const { id, dish, chat } = await card(context, [row(guessed)]);
  const part = () => {
    const current = dish();
    return current && dishPart(current);
  };
  const sent = { dish: read.dish, ate: 1, of: 2, kcal_low: 300 };
  assert.deepEqual(part(), {
    ...sent,
    kcal_high: 500,
    source: "Guess from food chat",
  });
  await chat.editDish(id(), { high: "600" });
  assert.deepEqual(part(), {
    ...sent,
    kcal_high: 600,
    source: "Typed by the person",
  });
});

test("a saved range looked up after a rename replaces a guess", async (context) => {
  const { chat, replies, id, dish } = await card(context, [row(guessed)]);
  replies.push(lookup(row(savedDish)));
  await chat.editDish(id(), { dish: "Example rolls" });
  const current = dish();
  assert.ok(current);
  assert.deepEqual(shownRange(current), { low: "400.5", high: "600" });
  assert.deepEqual(dishPart(current), {
    dish: "Example rolls",
    ate: 1,
    of: 2,
  });
  await chat.editDish(id(), { low: "450" });
  const edited = dish();
  assert.ok(edited);
  assert.deepEqual(shownRange(edited), { low: "450", high: "600" });
});

test("one end typed after a failed lookup starts from the range then shown", async (context) => {
  const { chat, replies, id, dish } = await card(context, [row(guessed)]);
  const unknown: ReadDish = { ...read, published: { kcal: null } };
  replies.push(new Error("lost"), lookup(row(unknown)));
  await chat.editDish(id(), { dish: "Example rolls" });
  await chat.editDish(id(), { ate: "1" });
  await chat.editDish(id(), { low: "450" });
  const current = dish();
  assert.ok(current);
  assert.deepEqual(shownRange(current), { low: "450", high: "" });
  assert.equal(dishPart(current), null);
});

test("a rename back before any edit brings the marked guess back", async (context) => {
  const { chat, replies, id, dish } = await card(context, [row(guessed)]);
  replies.push(lookup(row(savedDish)), lookup(row(read)));
  await chat.editDish(id(), { dish: "Example rolls" });
  await chat.editDish(id(), { dish: read.dish ?? "" });
  const current = dish();
  assert.ok(current);
  assert.deepEqual(shownRange(current), { low: "300", high: "500" });
  assert.equal(current.guess, true);
});
