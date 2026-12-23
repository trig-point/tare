import assert from "node:assert/strict";
import { insertAgentToken } from "../src/queries/insert-agent-token.ts";
import { assertionHeader, signAccessToken } from "./auth-support.ts";
import { test } from "./support/hang-ceiling.ts";
import { twoUsers } from "./support/two-users.ts";

type Send = Awaited<ReturnType<typeof twoUsers>>["admin"]["request"];
const day = "2025-12-30";
const call = async (
  request: Send,
  path: string,
  body?: object,
  method = "POST",
) => {
  const response = await request(
    path,
    body && { method, body: JSON.stringify(body) },
  );
  const json = await response.json();
  return { ...json, status: response.status, code: json.error?.code };
};
const log = (request: Send, date: string, client_id = date, kcal = 100.4) =>
  call(request, "/api/intake", {
    client_id,
    name: "Example soup",
    kcal,
    eaten_at: `${date}T12:00:00.000Z`,
  });
const ask = (request: Send, date = day) =>
  call(request, "/api/days/sign-off-request", { day: date });
const reply = (request: Send, id: number, action = "sign_off") =>
  call(request, "/api/questions/answer", { id, answer: { action } });
const open = async (request: Send) =>
  (await call(request, "/api/questions")).questions;

test("an agent asks, asks again, is refused the answer and the owner approves", async (context) => {
  const { admin, database, app } = await twoUsers(context, "access");
  insertAgentToken(database, {
    user_id: admin.user.id,
    client_id: "example-agent",
    name: "Example",
    created_at: "2026-01-01T00:00:00.000Z",
  });
  const token = assertionHeader(
    await signAccessToken({ sub: "", common_name: "example-agent" }),
  );
  const agent: Send = async (path, init = {}) =>
    app.request(path, {
      ...init,
      headers: { ...token, "Content-Type": "application/json" },
    });
  await log(admin.request, day);
  database
    .prepare("UPDATE days SET hunger = 2, fullness = 4, notes = 'Kept'")
    .run();
  const first = await ask(agent);
  assert.equal(first.status, 201);
  assert.deepEqual(await ask(agent), { ...first, status: 200 });
  assert.partialDeepStrictEqual(await open(admin.request), [
    {
      id: first.id,
      prompt: `Sign off ${day}? 1 entry, 100 kcal.`,
      answer_schema: { details: ["Example soup: 100 kcal"] },
    },
  ]);
  assert.equal((await reply(agent, first.id)).code, "person_only");
  const unsigned = await call(admin.request, `/api/days/${day}`);
  assert.equal(unsigned.signed_off_at, null);
  assert.equal((await reply(admin.request, first.id)).status, 200);
  assert.partialDeepStrictEqual(await call(admin.request, `/api/days/${day}`), {
    signed_off_at: "2026-01-01T00:00:00.000Z",
    hunger: 2,
    fullness: 4,
    notes: "Kept",
  });
});

test("requests are refused, declined or closed by a direct sign-off", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  const send = admin.request;
  const refused = async (code: string, date = day) =>
    assert.equal((await ask(send, date)).code, code);
  await refused("day_in_future", "2026-01-02");
  await refused("day_empty");
  await log(send, day);
  const { entry } = await call(send, "/api/intake", {
    client_id: "unknown",
    name: "Example stew",
    protein_g: 6,
    eaten_at: `${day}T13:00:00.000Z`,
  });
  await refused("day_incomplete");
  await call(send, `/api/intake/${entry.id}`, {}, "DELETE");
  const declined = await ask(send);
  assert.equal((await reply(send, declined.id, "not_yet")).status, 200);
  assert.equal((await call(send, `/api/days/${day}`)).signed_off_at, null);
  assert.equal((await ask(send)).status, 201);
  await call(send, "/api/days/sign-off", { day });
  assert.deepEqual(await open(send), []);
  await refused("day_signed_off");
});

test("an intake change voids a request and a tag edit does not", async (context) => {
  const { admin, setNow } = await twoUsers(context, "fallback");
  const send = admin.request;
  const changes = ["create", "edit", "delete", "move", "tag"];
  for (const [index, change] of changes.entries()) {
    const date = `2025-12-2${index}`;
    const { entry } = await log(send, date);
    const { id } = await ask(send, date);
    setNow(`2026-01-01T00:0${index + 1}:00.000Z`);
    const path = `/api/intake/${entry.id}`;
    if (change === "create") await log(send, date, "second");
    if (change === "edit") await call(send, path, { kcal: 200 }, "PATCH");
    if (change === "delete") await call(send, path, {}, "DELETE");
    if (change === "move")
      await call(send, path, { eaten_at: "2025-12-29T12:00:00.000Z" }, "PATCH");
    if (change === "tag") {
      const tagged = await call(send, path, { eating_out: true }, "PATCH");
      assert.equal(tagged.entry.eating_out, 1);
    }
    const code = change === "tag" ? undefined : "order_superseded";
    assert.equal((await reply(send, id)).code, code, change);
    const read = await call(send, `/api/days/${date}`);
    assert.equal(read.signed_off_at === null, change !== "tag", change);
    assert.deepEqual(await open(send), [], change);
  }
});

test("asking again after a change replaces the open request", async (context) => {
  const { admin } = await twoUsers(context, "fallback");
  await log(admin.request, day);
  const { id } = await ask(admin.request);
  await log(admin.request, day, "second");
  const again = await ask(admin.request);
  assert.equal(again.status, 201);
  assert.notEqual(again.id, id);
  const waiting: { id: number }[] = await open(admin.request);
  assert.deepEqual(
    waiting.map((question) => question.id),
    [again.id],
  );
});

test("another person cannot see, answer or reuse a request", async (context) => {
  const { admin, member } = await twoUsers(context, "fallback");
  await log(admin.request, day);
  const { id } = await ask(admin.request);
  assert.deepEqual(await open(member.request), []);
  assert.equal((await reply(member.request, id)).code, "not_found");
  assert.equal((await ask(member.request)).code, "day_empty");
  await log(member.request, day, "theirs");
  const theirs = await ask(member.request);
  assert.equal(theirs.status, 201);
  assert.notEqual(theirs.id, id);
  assert.partialDeepStrictEqual(await open(admin.request), [{ id }]);
  const read = await call(admin.request, `/api/days/${day}`);
  assert.equal(read.signed_off_at, null);
});
